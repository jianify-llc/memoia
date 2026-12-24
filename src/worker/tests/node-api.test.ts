import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { startNodeApi } from "../src/node-api.js";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test("shutdown waits for handler even after the client disconnects", async () => {
  const started = gate(),
    finish = gate();
  const api = startNodeApi(
    async () => {
      started.release();
      await finish.promise;
      return new Response("ok");
    },
    0,
    "127.0.0.1",
  );
  await once(api.server, "listening");
  const address = api.server.address();
  assert.ok(address && typeof address !== "string");
  const req = request({ host: "127.0.0.1", port: address.port });
  req.on("error", () => {});
  req.end();
  await started.promise;
  req.destroy();
  let stopped = false;
  const stop = api.stop(1000).then((ok) => {
    stopped = true;
    return ok;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(stopped, false);
  finish.release();
  assert.equal(await stop, true);
});

test("shutdown times out when a handler does not finish", async () => {
  const started = gate(),
    finish = gate();
  const api = startNodeApi(
    async () => {
      started.release();
      await finish.promise;
      return new Response("ok");
    },
    0,
    "127.0.0.1",
  );
  await once(api.server, "listening");
  const address = api.server.address();
  assert.ok(address && typeof address !== "string");
  const req = request({ host: "127.0.0.1", port: address.port });
  req.on("error", () => {});
  req.end();
  await started.promise;
  assert.equal(await api.stop(30), false);
  finish.release();
});

test("Node environment requires credentials without exposing their values", async () => {
  const { readNodeEnv } = await import("../src/node-env.js");
  const values = {
    DATABASE_URL: "postgres://example",
    ACCESS_TOKEN: "example-token",
    OPENAI_API_KEY: "example-key",
  };
  assert.throws(
    () => readNodeEnv({ ...values, ACCESS_TOKEN: "" }),
    /ACCESS_TOKEN is required/,
  );
  const env = readNodeEnv(values);
  assert.equal(env.MAINTENANCE_ENABLED, "true");
  assert.equal(env.MEMOIA_WRITES_ENABLED, "true");
  assert.equal(
    readNodeEnv({ ...values, MEMOIA_WRITES_ENABLED: "false" })
      .MEMOIA_WRITES_ENABLED,
    "false",
  );
  for (const name of ["MEMOIA_WRITES_ENABLED", "MAINTENANCE_ENABLED"] as const) {
    for (const valid of ["true", "false"]) {
      assert.equal(readNodeEnv({ ...values, [name]: valid })[name], valid);
    }
    for (const invalid of ["", "TRUE", " false", "flase", "1"]) {
      assert.throws(() => readNodeEnv({ ...values, [name]: invalid }), new RegExp(`${name} must be true or false`));
    }
  }
});

test("Node adapter serves the shared API with the same correlation and error logs", async (t) => {
  const { createApp } = await import("../src/http.js");
  const { createRuntime } = await import("../src/runtime.js");
  const { createNodeDatabase, readNodeEnv } = await import(
    "../src/node-env.js"
  );
  const env = readNodeEnv({
    DATABASE_URL: "postgres://unused",
    ACCESS_TOKEN: "test-token",
    OPENAI_API_KEY: "test-key",
  });
  const database = createNodeDatabase(env);
  const { DatabaseError } = await import("pg").then(({ default: pg }) => pg);
  const dbError = new DatabaseError("node-pg-message-canary", 0, "error");
  Object.assign(dbError, { code: "XX000", detail: "node-pg-detail-canary", hint: "node-pg-hint-canary" });
  t.mock.method(database, "query", async () => { throw dbError; });
  const logs: Array<{ level: string; raw: string }> = [];
  for (const level of ["info", "warn", "error"] as const)
    t.mock.method(console, level, (raw: string) => logs.push({ level, raw }));
  const app = createApp((bindings, signal) =>
    createRuntime(bindings, signal, database),
  );
  const api = startNodeApi((req) => app.fetch(req, env), 0, "127.0.0.1");
  try {
    await once(api.server, "listening");
    const address = api.server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const url = `${base}/api/project/identity`;
    const denied = await fetch(url, { headers: { "X-Request-Id": "anonymous-canary" } });
    assert.equal(denied.status, 401);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "error");
    assert.equal(JSON.parse(logs[0].raw).error_code, "unauthorized");
    assert.doesNotMatch(logs.shift()!.raw, /canary/);
    assert.match(denied.headers.get("X-Request-Id") ?? "", /^[0-9a-f-]{36}$/);
    const headers = { Authorization: "Bearer test-token", "X-Request-Id": "node:123" };
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Request-Id"), "node:123");
    assert.deepEqual(await response.json(), { project_id: "__root__" });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, "info");
    assert.equal(JSON.parse(logs[0].raw).event, "http_request_complete");
    logs.length = 0;
    const failed = await fetch(`${base}/api/users?search=node-query-canary`, { headers });
    assert.equal(failed.status, 500);
    assert.equal(failed.headers.get("X-Request-Id"), "node:123");
    assert.deepEqual(await failed.json(), { detail: { code: "internal_error", message: "Service unavailable", retryable: true } });
    assert.equal(logs.length, 1);
    assert.equal(logs[0]?.level, "error");
    assert.doesNotMatch(logs[0]!.raw, /canary|test-token/);
    const { duration_ms: duration, app_trace_id: trace, app_span_id: span, app_trace_flags: flags, occurred_at_ms: observedAt, ...event } = JSON.parse(logs[0]!.raw);
    assert.ok(Number.isInteger(duration) && duration >= 0);
    assert.match(trace, /^[0-9a-f]{32}$/);
    assert.match(span, /^[0-9a-f]{16}$/);
    assert.equal(flags, "00");
    assert.equal(typeof observedAt, "number");
    assert.deepEqual(event, {
      event: "http_request_error", request_id: "node:123", ingress: "http", trace_id: null, span_id: null,
      method: "GET", route: "/api/users", http_status: 500, outcome: "http_error", error_code: "internal_error",
      error_name: "DatabaseError", sqlstate: "XX000",
    });
  } finally {
    assert.equal(await api.stop(1000), true);
    await database.close();
  }
});

test("startup on an occupied port exits with an error", async () => {
  const { createServer } = await import("node:net");
  const { spawn } = await import("node:child_process");
  const listener = createServer();
  listener.listen(0, "0.0.0.0");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  try {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "src/node-api.ts"],
      {
        env: {
          PATH: process.env.PATH,
          PORT: String(address.port),
          DATABASE_URL: "postgres://unused",
          ACCESS_TOKEN: "test-token",
          OPENAI_API_KEY: "test-key",
          OPENAI_TRANSPORT: "direct",
          MAINTENANCE_ENABLED: "true",
          MEMOIA_WRITES_ENABLED: "true",
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (part: string) => {
      stderr += part;
    });
    const [code] = await once(child, "exit");
    assert.equal(code, 1);
    assert.match(stderr, /HTTP server failed/);
    assert.doesNotMatch(stderr, /test-token|test-key/);
  } finally {
    listener.close();
    await once(listener, "close");
  }
});
