import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import worker from "../src/index.js";
import { Database, InactiveUserError } from "../src/db.js";
import {
  INTERNAL_DISPATCH_ID_HEADER,
  INTERNAL_MAX_BODY_BYTES,
  INTERNAL_QUEUE_PATH,
  INTERNAL_SCHEDULED_PATH,
  INTERNAL_SIG_HEADER,
  INTERNAL_TS_HEADER,
  normalizeCfColo,
  signInternalDispatchRequest,
  verifyInternalDispatchRequest,
} from "../src/internal-dispatch.js";
import { emitStructuredLog, inSpan, withInvocationLogBudget } from "../src/telemetry.js";
import { createCloudflareRuntime } from "../src/cloudflare-runtime.js";
import { provider } from "../src/models.js";
import { cancelResponseBestEffort } from "../src/openai-background.js";

const SECRET = "synthetic-internal-dispatch-secret-value";
const ACCESS_TOKEN = "synthetic-root-access-token";
const USER_ID = "12345678-1234-1234-1234-123456789abc";

function captureLogs(t: TestContext) {
  const logs: Array<{ level: string; data: Record<string, unknown> }> = [];
  for (const level of ["info", "error"] as const) {
    t.mock.method(console, level, (raw: string) => {
      logs.push({ level, data: JSON.parse(raw) });
    });
  }
  return logs;
}

function makeCtx() {
  const spans: Array<{ name: string; attributes: Record<string, unknown>; status?: string }> = [];
  const ctx = {
    waitUntil() {},
    tracing: {
      enterSpan<T>(name: string, work: (span: unknown) => T): T {
        const entry: { name: string; attributes: Record<string, unknown>; status?: string } = {
          name,
          attributes: {},
        };
        spans.push(entry);
        return work({
          spanContext: () => ({
            traceId: "0123456789abcdef0123456789abcdef",
            spanId: "1234567890abcdef",
          }),
          setAttributes: (fields: object) => Object.assign(entry.attributes, fields),
          setStatus: ({ code }: { code: string }) => { entry.status = code; },
        });
      },
    },
  } as unknown as ExecutionContext;
  return { ctx, spans };
}

function makeEnv(overrides: Record<string, unknown> = {}) {
  const env: Record<string, unknown> = {
    OPENAI_API_KEY: "unused",
    ACCESS_TOKEN,
    MAINTENANCE_ENABLED: "true",
    MEMOIA_WRITES_ENABLED: "true",
    HYPERDRIVE: { connectionString: "postgres://unused" },
    INTERNAL_DISPATCH_SECRET: SECRET,
    ...overrides,
  };
  if (!("SELF" in overrides)) {
    env.SELF = {
      fetch: (request: Request) => worker.fetch(request, env as never, makeCtx().ctx),
    };
  }
  return env as unknown as Parameters<typeof worker.fetch>[1];
}

function controlledJsonStream(json: string) {
  const encoder = new TextEncoder();
  const mid = Math.max(1, Math.floor(json.length / 2));
  const firstChunk = encoder.encode(json.slice(0, mid));
  const lastChunk = encoder.encode(json.slice(mid));
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
      ctrl.enqueue(firstChunk);
    },
  });
  return {
    stream,
    release() {
      controller.enqueue(lastChunk);
      controller.close();
    },
    failTail(error: Error) {
      controller.error(error);
    },
  };
}

function workerModules(directory: string) {
  return [
    { type: "ESModule" as const, path: path.join(directory, "index.js") },
    ...readdirSync(directory)
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .map((f) => ({ type: "Text" as const, path: path.join(directory, f) })),
  ];
}

test("scheduled */5 forwards signed SELF.fetch, holds until final stream chunk, and propagates tail errors", async (t) => {
  const logs = captureLogs(t);
  const { ctx } = makeCtx();
  t.mock.method(Database.prototype, "query", async () => ({ rows: [], rowCount: 0 }));
  t.mock.method(Database.prototype, "close", async () => {});

  let capturedRequest: Request | undefined;
  let heldStream: ReturnType<typeof controlledJsonStream> | undefined;
  const env = makeEnv({
    MAINTENANCE_ENABLED: "false",
    SELF: {
      async fetch(request: Request) {
        capturedRequest = request;
        const innerBody = await request.text();
        const innerRequest = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: innerBody,
        });
        Object.defineProperty(innerRequest, "cf", { value: { colo: "NRT" } });
        const innerRes = await worker.fetch(innerRequest, env, ctx);
        const text = await innerRes.text();
        heldStream = controlledJsonStream(text);
        return new Response(heldStream.stream, {
          status: innerRes.status,
          headers: innerRes.headers,
        });
      },
    },
  });

  let scheduledSettled = false;
  const pendingScheduled = worker
    .scheduled({ cron: "*/5 * * * *", scheduledTime: 1700000000000 } as ScheduledController, env, ctx)
    .then(() => { scheduledSettled = true; });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(heldStream, "expected controllable response stream to be created");
  assert.equal(scheduledSettled, false, "scheduled() must not settle before final chunk is consumed");

  heldStream.release();
  await pendingScheduled;
  assert.equal(scheduledSettled, true);

  assert.ok(capturedRequest);
  assert.equal(capturedRequest.url, `https://memoia-self.internal${INTERNAL_SCHEDULED_PATH}`);
  assert.match(capturedRequest.headers.get("traceparent") ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);

  const triggered = logs.find((l) => l.data.event === "cron_triggered")?.data;
  const innerComplete = logs.find((l) => l.data.event === "self_scheduled_complete")?.data;
  const outerComplete = logs.find((l) => l.data.event === "cron_self_dispatch_complete")?.data;
  assert.ok(triggered && innerComplete && outerComplete);
  assert.equal(innerComplete.internal_dispatch_id, triggered.internal_dispatch_id);
  assert.equal(outerComplete.internal_dispatch_id, triggered.internal_dispatch_id);
  assert.equal(innerComplete.app_trace_id, triggered.app_trace_id);
  assert.equal(innerComplete.app_parent_span_id, triggered.app_span_id);
  assert.notEqual(innerComplete.app_span_id, triggered.app_span_id);
  assert.equal(innerComplete.ingress, "self_cron");
  assert.equal(innerComplete.cf_colo, "NRT");
  assert.equal(outerComplete.http_status, 200);

  // Tail-stream error while reading response body propagates as failure.
  const failingStream = controlledJsonStream(JSON.stringify({ ok: true }));
  const failPromise = worker.scheduled(
    { cron: "*/5 * * * *", scheduledTime: 1700000000001 } as ScheduledController,
    makeEnv({
      SELF: {
        async fetch() {
          setTimeout(() => failingStream.failTail(new Error("tail read failed")), 15);
          return new Response(failingStream.stream, { status: 200, headers: { "Content-Type": "application/json" } });
        },
      },
    }),
    ctx,
  );
  await assert.rejects(failPromise, /tail read failed/);

  // Non-200 inner response also propagates failure.
  await assert.rejects(
    worker.scheduled(
      { cron: "*/5 * * * *", scheduledTime: 1700000000002 } as ScheduledController,
      makeEnv({
        SELF: {
          async fetch() {
            return Response.json({ ok: false, error_code: "cron_failed" }, { status: 500 });
          },
        },
      }),
      ctx,
    ),
    { code: "cron_failed" },
  );
});

test("scheduled short-circuits writes disabled, keeps daily cron local, and fails closed when SELF or secret missing", async (t) => {
  const logs = captureLogs(t);
  const { ctx } = makeCtx();
  let selfCalls = 0;
  const countingSelf = {
    async fetch() {
      selfCalls++;
      return Response.json({ ok: true });
    },
  };
  const queries: string[] = [];
  t.mock.method(Database.prototype, "query", async (sql: string) => {
    queries.push(sql);
    return { rows: [], rowCount: 0 };
  });
  t.mock.method(Database.prototype, "close", async () => {});

  await worker.scheduled(
    { cron: "*/5 * * * *", scheduledTime: 1 } as ScheduledController,
    makeEnv({ MEMOIA_WRITES_ENABLED: "false", SELF: countingSelf }),
    ctx,
  );
  assert.equal(selfCalls, 0);
  assert.equal(queries.length, 0);

  await worker.scheduled(
    { cron: "0 0 * * *", scheduledTime: 2 } as ScheduledController,
    makeEnv({ SELF: undefined, INTERNAL_DISPATCH_SECRET: undefined }),
    ctx,
  );
  assert.equal(selfCalls, 0);
  assert.deepEqual(queries, ["DELETE FROM memoia.usage_counters WHERE expires_at<=clock_timestamp()"]);

  await assert.rejects(
    worker.scheduled(
      { cron: "*/5 * * * *", scheduledTime: 3 } as ScheduledController,
      makeEnv({ SELF: undefined }),
      ctx,
    ),
    { code: "internal_dispatch_binding_missing" },
  );

  await assert.rejects(
    worker.scheduled(
      { cron: "*/5 * * * *", scheduledTime: 4 } as ScheduledController,
      makeEnv({ INTERNAL_DISPATCH_SECRET: "   ", SELF: countingSelf }),
      ctx,
    ),
    { code: "internal_dispatch_secret_missing" },
  );
  assert.equal(selfCalls, 0);
  assert.ok(logs.some((l) => l.data.error_code === "internal_dispatch_secret_missing"));
});

test("queue holds ACK until final stream chunk, handles tail error, and sets accurate outer memoia.queue spans", async (t) => {
  const logs = captureLogs(t);
  let mode: "ok" | "tombstone" | "inactive_no_tombstone" = "ok";
  t.mock.method(Database.prototype, "query", async (sql: string) => {
    if (sql.includes("FROM memoia.memory_user_tombstones")) {
      return { rows: mode === "tombstone" ? [{}] : [], rowCount: mode === "tombstone" ? 1 : 0 };
    }
    if (mode !== "ok") throw new InactiveUserError();
    return { rows: [], rowCount: 0 };
  });
  t.mock.method(Database.prototype, "close", async () => {});

  const runOne = async (body: unknown, env = makeEnv()) => {
    const { ctx, spans } = makeCtx();
    const actions: Array<{ kind: "ack" | "retry"; options?: unknown }> = [];
    await worker.queue(
      {
        messages: [{
          id: "msg-1",
          attempts: 1,
          body,
          ack() { actions.push({ kind: "ack" }); },
          retry(options?: unknown) { actions.push({ kind: "retry", options }); },
        }],
      } as unknown as MessageBatch<never>,
      env,
      ctx,
    );
    return { actions, spans };
  };

  // Unknown message acked locally without SELF or secret.
  const unknownRes = await runOne(
    { kind: "unknown" },
    makeEnv({ SELF: undefined, INTERNAL_DISPATCH_SECRET: undefined }),
  );
  assert.deepEqual(unknownRes.actions, [{ kind: "ack" }]);
  assert.ok(logs.some((l) => l.data.event === "unknown_queue_message_ignored"));

  // Controllable stream: queue() must not call ack() before final chunk is consumed.
  const heldQueueStream = controlledJsonStream(JSON.stringify({ action: "ack" }));
  const heldActions: Array<{ kind: "ack" | "retry" }> = [];
  const heldCtx = makeCtx().ctx;
  const heldPromise = worker.queue(
    {
      messages: [{
        id: "msg-held",
        attempts: 1,
        body: { kind: "user", user_id: USER_ID, project_id: "proj" },
        ack() { heldActions.push({ kind: "ack" }); },
        retry() { heldActions.push({ kind: "retry" }); },
      }],
    } as unknown as MessageBatch<never>,
    makeEnv({
      SELF: {
        async fetch() {
          return new Response(heldQueueStream.stream, { status: 200, headers: { "Content-Type": "application/json" } });
        },
      },
    }),
    heldCtx,
  );
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(heldActions.length, 0, "queue() must not ACK before final chunk is consumed");
  heldQueueStream.release();
  await heldPromise;
  assert.deepEqual(heldActions, [{ kind: "ack" }]);

  // Tail-stream failure triggers retry(60), never ack().
  const failingQueueStream = controlledJsonStream(JSON.stringify({ action: "ack" }));
  const tailFailRes = await runOne(
    { kind: "user", user_id: USER_ID, project_id: "proj" },
    makeEnv({
      SELF: {
        async fetch() {
          setTimeout(() => failingQueueStream.failTail(new Error("tail stream error")), 15);
          return new Response(failingQueueStream.stream, { status: 200, headers: { "Content-Type": "application/json" } });
        },
      },
    }),
  );
  assert.deepEqual(tailFailRes.actions, [{ kind: "retry", options: { delaySeconds: 60 } }]);
  const tailOuterSpan = tailFailRes.spans.find((s) => s.name === "memoia.queue");
  assert.equal(tailOuterSpan?.status, "error");
  assert.equal(tailOuterSpan?.attributes.outcome, "retry");
  assert.equal(tailOuterSpan?.attributes.http_status, 200);
  assert.match(String(tailOuterSpan?.attributes["memoia.app_trace_id"]), /^[0-9a-f]{32}$/);
  assert.match(String(tailOuterSpan?.attributes["memoia.app_span_id"]), /^[0-9a-f]{16}$/);

  // Valid kind:user ACK sets outer memoia.queue span outcome="ack" and non-error status.
  mode = "ok";
  const okRes = await runOne({ kind: "user", user_id: USER_ID, project_id: "proj" });
  assert.deepEqual(okRes.actions, [{ kind: "ack" }]);
  const okOuterSpan = okRes.spans.find((s) => s.name === "memoia.queue");
  assert.equal(okOuterSpan?.status, undefined);
  assert.equal(okOuterSpan?.attributes.outcome, "ack");
  assert.equal(okOuterSpan?.attributes.http_status, 200);
  assert.match(String(okOuterSpan?.attributes["memoia.app_trace_id"]), /^[0-9a-f]{32}$/);
  assert.match(String(okOuterSpan?.attributes["memoia.app_span_id"]), /^[0-9a-f]{16}$/);

  // 503 retry response sets outer memoia.queue span status="error", outcome="retry", http_status=503.
  const retry503Res = await runOne(
    { kind: "user", user_id: USER_ID, project_id: "proj" },
    makeEnv({
      SELF: {
        async fetch() {
          return Response.json({ action: "retry", delaySeconds: 60, error_code: "database_unavailable" }, { status: 503 });
        },
      },
    }),
  );
  assert.deepEqual(retry503Res.actions, [{ kind: "retry", options: { delaySeconds: 60 } }]);
  const retryOuterSpan = retry503Res.spans.find((s) => s.name === "memoia.queue");
  assert.equal(retryOuterSpan?.status, "error");
  assert.equal(retryOuterSpan?.attributes.outcome, "retry");
  assert.equal(retryOuterSpan?.attributes.http_status, 503);
  assert.equal(retryOuterSpan?.attributes["error.code"], "database_unavailable");
  assert.match(String(retryOuterSpan?.attributes["memoia.app_trace_id"]), /^[0-9a-f]{32}$/);
  assert.match(String(retryOuterSpan?.attributes["memoia.app_span_id"]), /^[0-9a-f]{16}$/);

  // Exception retry sets outer memoia.queue span status="error", outcome="retry", http_status=null.
  const exceptionRes = await runOne(
    { kind: "user", user_id: USER_ID, project_id: "proj" },
    makeEnv({
      SELF: {
        async fetch() {
          throw new Error("network down");
        },
      },
    }),
  );
  assert.deepEqual(exceptionRes.actions, [{ kind: "retry", options: { delaySeconds: 60 } }]);
  const exOuterSpan = exceptionRes.spans.find((s) => s.name === "memoia.queue");
  assert.equal(exOuterSpan?.status, "error");
  assert.equal(exOuterSpan?.attributes.outcome, "retry");
  assert.equal(exOuterSpan?.attributes.http_status, undefined);
  assert.equal(exOuterSpan?.attributes["error.code"], "internal_error");

  // InactiveUserError tombstone acks cleanly; missing tombstone retries 60s.
  mode = "tombstone";
  assert.deepEqual((await runOne({ kind: "user", user_id: USER_ID, project_id: "proj" })).actions, [{ kind: "ack" }]);
  mode = "inactive_no_tombstone";
  assert.deepEqual((await runOne({ kind: "user", user_id: USER_ID, project_id: "proj" })).actions, [
    { kind: "retry", options: { delaySeconds: 60 } },
  ]);

  // Malformed 200 body retries with 60s delay.
  for (const responseFactory of [
    () => Response.json({ action: "ack" }, { status: 503 }),
    () => new Response("not-json", { status: 200 }),
    () => Response.json({ action: "retry", delaySeconds: 60 }, { status: 200 }),
  ]) {
    assert.deepEqual(
      (await runOne(
        { kind: "user", user_id: USER_ID, project_id: "proj" },
        makeEnv({ SELF: { fetch: async () => responseFactory() } }),
      )).actions,
      [{ kind: "retry", options: { delaySeconds: 60 } }],
    );
  }

  // Missing SELF / blank secret retries (never silent skip or ack).
  assert.deepEqual(
    (await runOne({ kind: "user", user_id: USER_ID, project_id: "proj" }, makeEnv({ SELF: undefined }))).actions,
    [{ kind: "retry", options: { delaySeconds: 60 } }],
  );
  assert.deepEqual(
    (await runOne(
      { kind: "user", user_id: USER_ID, project_id: "proj" },
      makeEnv({ INTERNAL_DISPATCH_SECRET: "  " }),
    )).actions,
    [{ kind: "retry", options: { delaySeconds: 60 } }],
  );
});

test("internal path variants never fall into Hono and never emit X-Request-Id or http_request_error", async (t) => {
  const logs = captureLogs(t);
  const { ctx } = makeCtx();
  const env = makeEnv();

  for (const variantUrl of [
    `https://test-memoia.jianify.dev${INTERNAL_SCHEDULED_PATH}`,
    "https://memoia-self.internal//_internal/queue",
    "https://memoia-self.internal/_internal%2Fqueue",
    "https://memoia-self.internal/_INTERNAL/queue",
    `http://memoia-self.internal${INTERNAL_SCHEDULED_PATH}`,
    `https://memoia-self.internal:8443${INTERNAL_SCHEDULED_PATH}`,
  ]) {
    const res = await worker.fetch(new Request(variantUrl, { method: "POST", body: "{}" }), env, ctx);
    assert.equal(res.status, 404, variantUrl);
    assert.equal(res.headers.get("X-Request-Id"), null, `must not pass through Hono: ${variantUrl}`);
  }
  assert.ok(!logs.some((l) => l.data.event === "http_request_error"));
  assert.ok(logs.every((l) => l.data.event === "internal_dispatch_rejected"));
});

test("Miniflare/workerd built bundle enforces 4-layer anti-forgery, origin, Authorization ban, UTF-8, and strict JSON schemas", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "memoia-self-fetch-"));
  let mf: Miniflare | undefined;
  let mfNoSecret: Miniflare | undefined;
  let mfWritesDisabled: Miniflare | undefined;
  try {
    execFileSync(
      path.resolve("node_modules/.bin/tsx"),
      ["scripts/build.ts", "--env", "test", "--outdir", directory],
      { stdio: "pipe" },
    );
    const modules = workerModules(directory);
    mf = new Miniflare(convertV4MiniflareOptions({
      workers: [{
        name: "memoia-test",
        modules,
        modulesRoot: directory,
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        hyperdrives: { HYPERDRIVE: "postgres://fixture:fixture@127.0.0.1:1/fixture" },
        bindings: {
          OPENAI_API_KEY: "unused",
          ACCESS_TOKEN,
          MAINTENANCE_ENABLED: "true",
          MEMOIA_WRITES_ENABLED: "true",
          INTERNAL_DISPATCH_SECRET: SECRET,
        },
        serviceBindings: { SELF: "memoia-test" },
      }],
    }));

    const workerHandle = await mf.getWorker("memoia-test");
    const call = (url: string, init?: { method?: string; headers?: Headers | Record<string, string>; body?: string }) => {
      const headers = init?.headers instanceof Headers
        ? Object.fromEntries(init.headers.entries())
        : init?.headers;
      return workerHandle.fetch(url, init ? { ...init, headers } : undefined);
    };
    const payload = JSON.stringify({ cron: "*/5 * * * *", scheduledTime: Date.now() });

    // Layer 2: public host, path variants, HTTP scheme, non-default/explicit port, wrong method, query string -> 404 without X-Request-Id.
    for (const [url, method] of [
      [`https://test-memoia.jianify.dev${INTERNAL_SCHEDULED_PATH}`, "POST"],
      ["https://memoia-self.internal//_internal/queue", "POST"],
      ["https://memoia-self.internal/_internal%2Fqueue", "POST"],
      ["https://memoia-self.internal/_INTERNAL/queue", "POST"],
      [`http://memoia-self.internal${INTERNAL_SCHEDULED_PATH}`, "POST"],
      [`https://memoia-self.internal:8443${INTERNAL_SCHEDULED_PATH}`, "POST"],
      [`https://memoia-self.internal${INTERNAL_SCHEDULED_PATH}`, "GET"],
      ["https://memoia-self.internal/_internal/other", "POST"],
      [`https://memoia-self.internal${INTERNAL_SCHEDULED_PATH}?probe=1`, "POST"],
    ] as const) {
      const res = await call(url, method === "GET" ? { method } : { method, body: payload });
      assert.equal(res.status, 404, `${method} ${url}`);
      assert.equal(res.headers.get("X-Request-Id"), null, `unexpected Hono X-Request-Id on ${url}`);
    }

    // Layer 3: cf-connecting-ip OR ANY Authorization header -> 403 even with a valid HMAC signature.
    const validForExternalCheck = await signInternalDispatchRequest({
      path: INTERNAL_SCHEDULED_PATH,
      dispatchId: crypto.randomUUID(),
      secret: SECRET,
      body: payload,
    });
    const externalHeaders = new Headers(validForExternalCheck.headers);
    externalHeaders.set("cf-connecting-ip", "203.0.113.10");
    assert.equal(
      (await call(validForExternalCheck.url, { method: "POST", headers: externalHeaders, body: payload })).status,
      403,
    );

    for (const auth of [
      `Bearer ${ACCESS_TOKEN}`,
      "Bearer mka_123456781234123412341234567890ab_secret",
      "Bearer sk-proj-secret",
    ]) {
      // Unsigned with Authorization -> 403.
      const unsignedRes = await call(`https://memoia-self.internal${INTERNAL_SCHEDULED_PATH}`, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: payload,
      });
      assert.equal(unsignedRes.status, 403, `expected 403 unsigned for ${auth}`);
      assert.equal(unsignedRes.headers.get("X-Request-Id"), null);

      // Valid HMAC signature WITH Authorization -> still 403.
      const signed = await signInternalDispatchRequest({
        path: INTERNAL_SCHEDULED_PATH,
        dispatchId: crypto.randomUUID(),
        secret: SECRET,
        body: payload,
      });
      const signedHeaders = new Headers(signed.headers);
      signedHeaders.set("Authorization", auth);
      const signedRes = await call(signed.url, { method: "POST", headers: signedHeaders, body: payload });
      assert.equal(signedRes.status, 403, `expected 403 signed+auth for ${auth}`);
      assert.equal(signedRes.headers.get("X-Request-Id"), null);
    }

    // Wrong signature and expired timestamp -> 403.
    const wrongSig = await signInternalDispatchRequest({
      path: INTERNAL_SCHEDULED_PATH,
      dispatchId: crypto.randomUUID(),
      secret: SECRET,
      body: payload,
    });
    const wrongSigHeaders = new Headers(wrongSig.headers);
    wrongSigHeaders.set(INTERNAL_SIG_HEADER, "0".repeat(64));
    assert.equal(
      (await call(wrongSig.url, { method: "POST", headers: wrongSigHeaders, body: payload })).status,
      403,
    );

    const expired = await signInternalDispatchRequest({
      path: INTERNAL_SCHEDULED_PATH,
      dispatchId: crypto.randomUUID(),
      secret: SECRET,
      body: payload,
      nowMs: Date.now() - 61_000,
    });
    assert.equal((await call(expired.url, { method: "POST", headers: expired.headers, body: payload })).status, 403);

    // Oversized body (> 64 KiB) with valid signature -> 413.
    const oversized = JSON.stringify({ pad: "a".repeat(INTERNAL_MAX_BODY_BYTES + 16) });
    const oversizedReq = await signInternalDispatchRequest({
      path: INTERNAL_QUEUE_PATH,
      dispatchId: crypto.randomUUID(),
      secret: SECRET,
      body: oversized,
    });
    assert.equal(
      (await call(oversizedReq.url, { method: "POST", headers: oversizedReq.headers, body: oversized })).status,
      413,
    );

    // Invalid UTF-8 raw bytes signed with valid HMAC -> 400 (strict fatal UTF-8 decoder after verify).
    {
      const ts = String(Date.now());
      const dispatchId = crypto.randomUUID();
      const badBytes = new Uint8Array([0xff, 0xfe, 0x80]);
      const prefix = new TextEncoder().encode(`${ts}\n${dispatchId}\nPOST\n${INTERNAL_QUEUE_PATH}\n`);
      const canonical = new Uint8Array(prefix.byteLength + badBytes.byteLength);
      canonical.set(prefix, 0);
      canonical.set(badBytes, prefix.byteLength);
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(SECRET),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sig = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, canonical)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const verified = await verifyInternalDispatchRequest(
        new Request(`https://memoia-self.internal${INTERNAL_QUEUE_PATH}`, {
          method: "POST",
          headers: {
            [INTERNAL_TS_HEADER]: ts,
            [INTERNAL_DISPATCH_ID_HEADER]: dispatchId,
            [INTERNAL_SIG_HEADER]: sig,
          },
          body: badBytes,
        }),
        SECRET,
      );
      assert.equal(verified.ok, false);
      if (!verified.ok) assert.equal(verified.status, 400);
    }

    // Strict JSON payload checks on /_internal/scheduled (with and without cf-ray).
    for (const badCronBody of [
      JSON.stringify({ cron: "0 0 * * *", scheduledTime: Date.now() }),
      JSON.stringify({ cron: "*/5 * * * *", scheduledTime: "bad" }),
      JSON.stringify({ cron: "*/5 * * * *", scheduledTime: -1 }),
      JSON.stringify({ cron: "*/5 * * * *", scheduledTime: 1.5 }),
      JSON.stringify({ cron: "*/5 * * * *" }),
    ]) {
      const signed = await signInternalDispatchRequest({
        path: INTERNAL_SCHEDULED_PATH,
        dispatchId: crypto.randomUUID(),
        secret: SECRET,
        body: badCronBody,
      });
      const res = await call(signed.url, { method: "POST", headers: signed.headers, body: badCronBody });
      assert.equal(res.status, 400, `expected 400 for ${badCronBody}`);
    }
    const validWithRay = await signInternalDispatchRequest({
      path: INTERNAL_SCHEDULED_PATH,
      dispatchId: crypto.randomUUID(),
      secret: SECRET,
      body: JSON.stringify({ cron: "*/5 * * * *", scheduledTime: "bad" }),
    });
    const rayHeaders = new Headers(validWithRay.headers);
    rayHeaders.set("cf-ray", "abcdef123456-NRT");
    assert.equal(
      (await call(validWithRay.url, {
        method: "POST",
        headers: rayHeaders,
        body: JSON.stringify({ cron: "*/5 * * * *", scheduledTime: "bad" }),
      })).status,
      400,
    );

    // Strict JSON payload checks on /_internal/queue (even when writes are disabled!).
    mfWritesDisabled = new Miniflare(convertV4MiniflareOptions({
      workers: [{
        name: "memoia-test",
        modules,
        modulesRoot: directory,
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        hyperdrives: { HYPERDRIVE: "postgres://fixture:fixture@127.0.0.1:1/fixture" },
        bindings: {
          OPENAI_API_KEY: "unused",
          ACCESS_TOKEN,
          MAINTENANCE_ENABLED: "true",
          MEMOIA_WRITES_ENABLED: "false",
          INTERNAL_DISPATCH_SECRET: SECRET,
        },
        serviceBindings: { SELF: "memoia-test" },
      }],
    }));
    const disabledHandle = await mfWritesDisabled.getWorker("memoia-test");
    for (const badQueueBody of [
      JSON.stringify({ messageId: "m1", attempts: 1, body: { kind: "unknown" } }),
      JSON.stringify({ messageId: "m1", attempts: 1, body: { kind: "user", user_id: "", project_id: "proj" } }),
      JSON.stringify({ messageId: "m1", attempts: 1, body: { kind: "user", user_id: USER_ID, project_id: "   " } }),
      JSON.stringify({ messageId: "   ", attempts: 1, body: { kind: "user", user_id: USER_ID, project_id: "proj" } }),
      JSON.stringify({ attempts: 1, body: { kind: "user", user_id: USER_ID, project_id: "proj" } }),
      JSON.stringify({ messageId: "m1", attempts: -1, body: { kind: "user", user_id: USER_ID, project_id: "proj" } }),
      JSON.stringify({ messageId: "m1", attempts: 1.5, body: { kind: "user", user_id: USER_ID, project_id: "proj" } }),
      JSON.stringify({ messageId: "m1", body: { kind: "user", user_id: USER_ID, project_id: "proj" } }),
    ]) {
      const signed = await signInternalDispatchRequest({
        path: INTERNAL_QUEUE_PATH,
        dispatchId: crypto.randomUUID(),
        secret: SECRET,
        body: badQueueBody,
      });
      const res = await disabledHandle.fetch(signed.url, {
        method: "POST",
        headers: Object.fromEntries(signed.headers.entries()),
        body: badQueueBody,
      });
      assert.equal(res.status, 400, `expected 400 for ${badQueueBody}`);
    }

    // Missing INTERNAL_DISPATCH_SECRET -> 503 internal_dispatch_secret_missing.
    mfNoSecret = new Miniflare(convertV4MiniflareOptions({
      workers: [{
        name: "memoia-test",
        modules,
        modulesRoot: directory,
        compatibilityDate: "2026-10-30",
        compatibilityFlags: ["nodejs_compat"],
        hyperdrives: { HYPERDRIVE: "postgres://fixture:fixture@127.0.0.1:1/fixture" },
        bindings: {
          OPENAI_API_KEY: "unused",
          ACCESS_TOKEN,
          MAINTENANCE_ENABLED: "true",
          MEMOIA_WRITES_ENABLED: "true",
        },
        serviceBindings: { SELF: "memoia-test" },
      }],
    }));
    const noSecretWorker = await mfNoSecret.getWorker("memoia-test");
    const noSecretRes = await noSecretWorker.fetch(`https://memoia-self.internal${INTERNAL_SCHEDULED_PATH}`, {
      method: "POST",
      body: payload,
    });
    assert.equal(noSecretRes.status, 503);
    assert.equal(((await noSecretRes.json()) as { detail: { code: string } }).detail.code, "internal_dispatch_secret_missing");
  } finally {
    await mfWritesDisabled?.dispose();
    await mfNoSecret?.dispose();
    await mf?.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("observability retains cf_colo, ingress, internal_dispatch_id, sanitizes invalid colo, and reports background transport", async (t) => {
  const logs = captureLogs(t);

  for (const [raw, expected] of [
    ["NRT", "NRT"],
    ["SJC", "SJC"],
    ["nrt", undefined],
    ["NRTT", undefined],
    ["123", undefined],
    ["NRT\nX", undefined],
    [undefined, undefined],
  ] as const) {
    const req = new Request("https://memoia-self.internal/test");
    if (raw !== undefined) Object.defineProperty(req, "cf", { value: { colo: raw } });
    assert.equal(normalizeCfColo(req), expected);
  }

  let packed: Record<string, unknown> = {};
  const tracing = {
    enterSpan<T>(_name: string, work: (span: unknown) => T): T {
      return work({
        spanContext: () => ({ traceId: "1", spanId: "2" }),
        setAttributes: (attrs: Record<string, unknown>) => { packed = attrs; },
        setStatus() {},
      });
    },
  } as unknown as Tracing;
  const noisy = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`zzz_extra_${i}`, `v${i}`]));
  await inSpan(tracing, "memoia.http", {
    ...noisy,
    ingress: "self_cron",
    cf_colo: "NRT",
    internal_dispatch_id: "dispatch-123",
  }, async () => {});
  assert.equal(packed.ingress, "self_cron");
  assert.equal(packed.cf_colo, "NRT");
  assert.equal(packed.internal_dispatch_id, "dispatch-123");

  withInvocationLogBudget(() => {
    for (let i = 0; i < 40; i++) emitStructuredLog({ event: "noise", msg: "x".repeat(8000) });
    emitStructuredLog({
      event: "self_queue_failed",
      ingress: "self_queue",
      cf_colo: "HND",
      internal_dispatch_id: "dispatch-456",
      error_code: "internal_error",
      pad1: "y".repeat(6000),
      pad2: "y".repeat(6000),
      pad3: "y".repeat(6000),
      pad4: "y".repeat(6000),
    }, "error");
  })();
  const compact = logs.find((l) => l.data.event === "self_queue_failed")?.data;
  assert.ok(compact);
  assert.equal(compact.truncated_for_log_budget, true);
  assert.equal(compact.ingress, "self_queue");
  assert.equal(compact.cf_colo, "HND");
  assert.equal(compact.internal_dispatch_id, "dispatch-456");

  const relayRuntime = createCloudflareRuntime({
    OPENAI_API_KEY: "unused",
    OPENAI_TRANSPORT: "vpc",
    OPENAI_BASE_URL: "https://api.openai.com/v1",
    HYPERDRIVE: { connectionString: "postgres://unused" },
    OPENAI_RELAY: {
      fetch: async () => Response.json({ id: "resp_12345678", status: "cancelled" }),
    },
  });
  const directRuntime = createCloudflareRuntime({
    OPENAI_API_KEY: "unused",
    OPENAI_BASE_URL: "https://api.openai.com/v1",
    HYPERDRIVE: { connectionString: "postgres://unused" },
  });
  const relayClient = provider(relayRuntime);
  const directClient = provider(directRuntime, async () => Response.json({ id: "resp_12345678", status: "cancelled" }));
  logs.length = 0;
  assert.equal(await cancelResponseBestEffort(relayClient, "resp_12345678"), true);
  assert.equal(await cancelResponseBestEffort(directClient, "resp_12345678"), true);
  await relayRuntime.db.close();
  await directRuntime.db.close();
  const providerLogs = logs.filter((l) => l.data.event === "provider.call").map((l) => l.data);
  assert.equal(providerLogs.length, 2);
  assert.equal(providerLogs[0]!.transport, "cloudflare_relay");
  assert.equal(providerLogs[1]!.transport, "openai_direct");
  assert.ok(!providerLogs.some((l) => l.transport === "openai_sdk"));
});
