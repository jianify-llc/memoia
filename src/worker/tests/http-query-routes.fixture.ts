import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../src/http.js";
import { MemoiaClient } from "../../../sdks/typescript/src/client.js";
import { serve } from "@hono/node-server";
import type { Runtime } from "../src/runtime.js";
import worker from "../src/index.js";
import pg from "pg";
import { Database, DatabaseUnavailableError, InactiveUserError, LeaseLostError } from "../src/db.js";
import { SourceError } from "../src/errors.js";
import { pythonHash } from "../src/canonical.js";
import { readServiceConfig } from "../src/config.js";
import { getConfigSnapshot } from "../src/models.js";
import topics from "../src/default-topics.json";

const user = "12345678-1234-1234-1234-123456789abc";
const append = "abcdefab-cdef-abcd-efab-cdefabcdefab";

test("query identifiers reach the scoped handlers intact through Node HTTP", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const token = "mka_123456781234123412341234567890ab_secret";
  const tokenHash = Array.from(new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(token),
  )), (n) => n.toString(16).padStart(2, "0")).join("");
  let scopes = ["read", "write"];
  type MockDb = {
    query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number }>;
    transaction<T>(fn: (tx: MockDb) => Promise<T>): Promise<T>;
    close(): Promise<void>;
  };
  const db: MockDb = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (sql.includes("project_api_keys"))
        return { rows: [{ project_id: "alpha", scopes, token_hash: tokenHash }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    async transaction<T>(fn: (tx: MockDb) => Promise<T>): Promise<T> { return fn(db); },
    async close() {},
  };
  const env = {};
  const runtime = { env, db } as unknown as Runtime;
  const app = createApp(() => runtime);
  const server = serve({ fetch: (request) => app.fetch(request, env), port: 0, hostname: "127.0.0.1" });
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/users/${user}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const body = JSON.stringify({ idempotency_key: "flush-key", append_operation_ids: [append] });
    for (const value of [".", "..", "a ?#%+中"]) {
      queries.length = 0;
      const get = await fetch(`${base}/operations/by-key?${new URLSearchParams({ idempotency_key: value })}`, { headers });
      assert.equal(get.status, 404, JSON.stringify({ value, queries }));
      assert.equal((await get.json() as any).detail.code, "operation_not_found");
      const lookup = queries.find(({ sql }) => sql.includes("o.idempotency_key=$3"));
      assert.deepEqual(lookup?.params, [user, "alpha", value]);

      queries.length = 0;
      const post = await fetch(`${base}/blobs/flush?${new URLSearchParams({ blob_id: value })}`, { method: "POST", headers, body });
      assert.equal(post.status, 409);
      assert.equal((await post.json() as any).detail.code, "invalid_fact_flush");
      const staged = queries.find(({ sql }) => sql.includes("b.external_id=$3"));
      assert.deepEqual(staged?.params, [user, "alpha", value, [append]]);
    }
    const deletion = JSON.stringify({ idempotency_key: "delete-key", message_ids: ["1"] });
    for (const value of [".", "..", "normal:source"]) {
      const id = new URLSearchParams({ source_id: value });
      queries.length = 0;
      assert.equal((await fetch(`${base}/sources/detail/by-id?${id}&limit=7`, { headers })).status, 404);
      assert.deepEqual(queries.find(({ sql }) => sql.includes("SELECT source_id,legacy,created_at") && sql.includes("source_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      assert.equal((await fetch(`${base}/blobs/detail/by-id?${new URLSearchParams({ blob_id: value })}`, { headers })).status, 404);
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.external_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      await fetch(`${base}/sources/messages/by-id?${id}`, { method: "DELETE", headers, body: deletion });
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.source_id=$3 AND b.message_ids"))?.params, [user, "alpha", value, ["1"]]);
    }
    const sdk = new MemoiaClient({ baseUrl: `http://127.0.0.1:${address.port}`, apiKey: token, maxAttempts: 1 });
    for (const value of [".", "..", "normal:source"]) {
      queries.length = 0;
      await assert.rejects(sdk.getSource(user, value, undefined, { limit: 7 }));
      assert.deepEqual(queries.find(({ sql }) => sql.includes("SELECT source_id,legacy,created_at") && sql.includes("source_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      await assert.rejects(sdk.getBlob(user, value));
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.external_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      await assert.rejects(sdk.deleteMessages(user, value, { idempotency_key: "delete-key", message_ids: ["1"] }));
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.source_id=$3 AND b.message_ids"))?.params, [user, "alpha", value, ["1"]]);
    }
    for (const value of ["normal:source", "by-id"]) {
      const encoded = encodeURIComponent(value);
      queries.length = 0;
      assert.equal((await fetch(`${base}/sources/${encoded}`, { headers })).status, 404);
      assert.deepEqual(queries.find(({ sql }) => sql.includes("SELECT source_id,legacy,created_at") && sql.includes("source_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      assert.equal((await fetch(`${base}/blobs/${encoded}`, { headers })).status, 404);
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.external_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      await fetch(`${base}/sources/${encoded}/messages`, { method: "DELETE", headers, body: deletion });
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.source_id=$3 AND b.message_ids"))?.params, [user, "alpha", value, ["1"]]);
    }
    queries.length = 0;
    const slashKey = "fact/flush";
    const lookup = await fetch(`${base}/operations/by-key?${new URLSearchParams({ idempotency_key: slashKey })}`, { headers });
    assert.equal(lookup.status, 404);
    assert.deepEqual(queries.find(({ sql }) => sql.includes("o.idempotency_key=$3"))?.params, [user, "alpha", slashKey]);

    queries.length = 0;
    const pathIdentifier = "existing:source";
    const encoded = encodeURIComponent(pathIdentifier);
    assert.equal((await fetch(`${base}/operations/by-key/${encoded}`, { headers })).status, 404);
    assert.deepEqual(queries.find(({ sql }) => sql.includes("o.idempotency_key=$3"))?.params, [user, "alpha", pathIdentifier]);
    assert.equal((await fetch(`${base}/blobs/${encoded}/flush`, { method: "POST", headers, body })).status, 409);
    assert.deepEqual(queries.find(({ sql }) => sql.includes("b.external_id=$3"))?.params, [user, "alpha", pathIdentifier, [append]]);

    for (const [path, init] of [
      ["/sources/detail/by-id", { headers }],
      ["/blobs/detail/by-id", { headers }],
      ["/sources/messages/by-id", { method: "DELETE", headers, body: deletion }],
      ["/operations/by-key", { headers }],
      ["/blobs/flush", { method: "POST", headers, body }],
    ] as const) {
      queries.length = 0;
      const invalid = await fetch(base + path, init);
      assert.equal(invalid.status, 422);
      assert.deepEqual(await invalid.json(), {
        detail: { code: "invalid_request", message: "Request validation failed", retryable: false },
      });
      assert.equal(queries.filter(({ sql }) => !sql.includes("project_api_keys")).length, 0);
      queries.length = 0;
      assert.equal((await fetch(base + path, { ...init, headers: {} })).status, 401);
      assert.equal(queries.length, 0);
    }
    scopes = ["read"];
    queries.length = 0;
    assert.equal((await fetch(`${base}/sources/messages/by-id?source_id=.`, { method: "DELETE", headers, body: deletion })).status, 403);
    assert.equal((await fetch(`${base}/blobs/flush?blob_id=.`, { method: "POST", headers, body })).status, 403);
    assert.equal(queries.filter(({ sql }) => !sql.includes("project_api_keys")).length, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

const traceId = "0123456789abcdef0123456789abcdef";
const spanId = "1234567890abcdef";
const rootToken = "synthetic-root-bearer-canary";
const projectToken = "sk-project_slug-secret";
test("service and PATCH accept the same languages and resolve stored YAML without rewriting it", async () => {
  let stored = "reasoning_effort: high";
  let writes = 0;
  const runtime = {
    env: { MEMOIA_CONFIG: '{"language":"pt-br"}' },
    ownsDatabase: false,
    db: {
      async query(sql: string, params: string[]) {
        if (sql.includes("SELECT project_id,project_secret"))
          return { rows: [{ project_id: "project_slug", project_secret: projectToken }] };
        assert.equal(params[0], "project_slug");
        if (sql.startsWith("UPDATE memoia.projects")) {
          writes++;
          stored = params[1];
          return { rowCount: 1 };
        }
        assert.ok(sql.startsWith("SELECT profile_config"));
        return { rows: [{ profile_config: stored }], rowCount: 1 };
      },
    },
  } as unknown as Runtime;
  const app = createApp(() => runtime);
  const patch = (profile_config: string) => app.request("/api/project/config", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${projectToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ profile_config }),
  }, runtime.env);
  const get = () => app.request("/api/project/config", {
    headers: { Authorization: `Bearer ${projectToken}` },
  }, runtime.env);
  const snapshot = () => getConfigSnapshot(runtime, "project_slug");
  assert.equal((await getConfigSnapshot({ ...runtime, env: { ...runtime.env, MEMOIA_CONFIG: "{}" } }, "project_slug")).config.language, "en");
  assert.equal((await snapshot()).config.language, "pt-BR");
  const canonical = ["en", "zh", "zh-Hant", "es", "fr", "de", "it", "pt-PT", "pt-BR",
    "nl", "pl", "sv", "da", "nb", "fi", "ja", "ko"];
  const aliases = {
    "zh-Hans": "zh", "zh-CN": "zh", "zh-SG": "zh", "zh-TW": "zh-Hant",
    "zh-HK": "zh-Hant", "zh-MO": "zh-Hant", "zh-hant": "zh-Hant",
    "pt-br": "pt-BR", "pt-pt": "pt-PT", "ZH-hAnS": "zh", JA: "ja",
  };
  for (const [language, expected] of [...canonical.map(tag => [tag, tag]), ...Object.entries(aliases)]) {
    assert.equal(readServiceConfig(JSON.stringify({ language })).language, expected);
    const yaml = `language: ${language} # keep comments`;
    assert.equal((await patch(yaml)).status, 204, language);
    const result = await snapshot();
    assert.equal(result.stored, yaml);
    assert.equal(result.config.language, expected);
    assert.deepEqual(result.config.profile_topics.map(({ topic, description }) => ({ topic, description })),
      (expected === "zh" ? topics.zh : topics.en).map(({ topic, description }) => ({ topic, description })));
  }
  assert.deepEqual(await (await get()).json(), { profile_config: stored });
  const validWrites = writes;
  for (const language of ["unknown", "pt", "zh_US", "en-US", "", null, 42, ["fr"]]) {
    const json = JSON.stringify({ language });
    assert.throws(() => readServiceConfig(json), { code: "service_configuration_invalid", status: 503 });
    const response = await patch(json);
    assert.equal(response.status, 400, json);
    assert.equal((await response.json() as any).detail.code, "invalid_config");
    stored = json;
    await assert.rejects(snapshot, { code: "invalid_config", status: 400 });
    const read = await get();
    assert.equal(read.status, 400, json);
    assert.equal((await read.json() as any).detail.code, "invalid_config");
  }
  assert.equal(writes, validWrites);
});

const env = {
  ACCESS_TOKEN: rootToken,
  OPENAI_API_KEY: "unused",
  MAINTENANCE_ENABLED: "true",
  HYPERDRIVE: { connectionString: "postgres://unused" },
  INTERNAL_DISPATCH_SECRET: "fixture-internal-dispatch-secret",
  SELF: {
    fetch: (request: Request) => worker.fetch(request, env, {} as ExecutionContext),
  },
};

function captureTracing() {
  const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
  const tracing = {
    enterSpan<T>(name: string, work: (span: unknown) => T): T {
      const attributes = {};
      spans.push({ name, attributes });
      return work({ spanContext: () => ({ traceId, spanId }), setAttributes: (fields: object) => Object.assign(attributes, fields), setStatus() {} });
    },
  };
  return { spans, ctx: { tracing } as unknown as ExecutionContext };
}

test("Worker HTTP correlates safe fields, preserves responses and isolates telemetry failures", async (t) => {
  const logs: Array<{ level: string; raw: string }> = [];
  for (const level of ["info", "warn", "error"] as const)
    t.mock.method(console, level, (raw: string) => logs.push({ level, raw }));
  const { spans, ctx } = captureTracing();
  const pgError = new pg.DatabaseError("pg-message-canary", 0, "error");
  Object.assign(pgError, { code: "XX123", detail: "pg-detail-canary", hint: "pg-hint-canary", stack: "pg-stack-canary" });
  const appendInput = {
    idempotency_key: "stage-canary", source_id: "fixture-source", metadata: {},
    messages: [{ message_id: "m1", role: "user", content: "synthetic", occurred_at: "2026-01-01T12:00:00Z" }],
  };
  const requestHash = await pythonHash({ kind: "append", request: appendInput });
  const readToken = "mka_123456781234123412341234567890ab_read-fixture";
  const tokenHash = Array.from(new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(readToken),
  )), (n) => n.toString(16).padStart(2, "0")).join("");
  let failure: Error | undefined;
  let queries = 0;
  t.mock.method(Database.prototype, "query", async (sql: string, params?: unknown[]) => {
    queries++;
    if (sql.includes("SELECT project_id,project_secret"))
      return { rows: [{ project_id: "project_slug", project_secret: projectToken }] };
    if (sql.includes("project_api_keys"))
      return { rows: [{ project_id: "project_slug", scopes: ["read"], token_hash: tokenHash }] };
    if (sql.includes("request_hash FROM memoia.memory_operations"))
      return { rows: [{ id: append, kind: "append", status: "staged", request_hash: requestHash }] };
    if (sql.includes("o.idempotency_key=$3") && params?.[2] === appendInput.idempotency_key)
      return { rows: [{ id: append, kind: "append", status: "staged", source_id: appendInput.source_id, external_id: "fixture-blob", result: null, error: null }] };
    if (failure) throw failure;
    return { rows: [], rowCount: 0 };
  });
  const upstreamId = "Luvel:123_abc.0";
  const serverId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const observedResponse = (response: Response) => {
    const attrs = spans.at(-1)?.attributes;
    assert.ok(attrs);
    assert.equal(spans.at(-1)?.name, "memoia.http");
    assert.equal(attrs["memoia.request_id"], response.headers.get("X-Request-Id"));
    assert.equal(attrs["http.response.status_code"], response.status);
    return { response, attrs };
  };
  const request = async (path: string, token?: string, id = upstreamId, method = "GET", body?: string) => {
    const response = await worker.fetch(new Request(`https://fixture.example${path}`, {
      method, body, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "X-Request-Id": id },
    }), env, ctx);
    return observedResponse(response);
  };
  const root = await request("/api/project/identity", rootToken);
  assert.equal(root.response.status, 200);
  assert.deepEqual(await root.response.json(), { project_id: "__root__" });
  assert.equal(root.attrs["memoia.project_id"], "__root__");
  assert.equal(root.attrs["memoia.request_id"], upstreamId);
  assert.equal(root.attrs.outcome, "ok");
  const project = await request("/api/project/identity", projectToken);
  assert.equal(project.attrs["memoia.project_id"], "project_slug");
  const brokenHeader = new Request("https://fixture.example/api/project/identity", {
    headers: { Authorization: `Bearer ${rootToken}`, "X-Request-Id": upstreamId },
  });
  const readHeader = brokenHeader.headers.get.bind(brokenHeader.headers);
  t.mock.method(brokenHeader.headers, "get", (name: string) => {
    if (name.toLowerCase() === "x-request-id") throw new Error("request ID header unavailable");
    return readHeader(name);
  });
  const fallback = observedResponse(await worker.fetch(brokenHeader, env, ctx));
  assert.equal(fallback.response.status, 200);
  assert.deepEqual(await fallback.response.json(), { project_id: "__root__" });
  assert.match(String(fallback.attrs["memoia.request_id"]), serverId);
  for (const id of ["upstream value", "a".repeat(65)]) {
    const invalid = await request("/api/project/identity", projectToken, id);
    assert.match(String(invalid.attrs["memoia.request_id"]), serverId);
  }
  const beforeProbe = spans.length;
  const health = await worker.fetch(new Request("https://fixture.example/api/healthcheck", {
    headers: { Authorization: `Bearer ${projectToken}`, "X-Request-Id": upstreamId },
  }), env, ctx);
  assert.equal(health.status, 200);
  assert.match(String(health.headers.get("X-Request-Id")), serverId);
  assert.equal(spans.length, beforeProbe);
  assert.equal(logs.length, 5);
  assert.ok(logs.every(({ level, raw }) => level === "info" && JSON.parse(raw).event === "http_request_complete"));
  logs.length = 0;
  const head = await request("/api/project/identity", projectToken, upstreamId, "HEAD");
  assert.equal(head.response.status, 200);
  assert.equal(head.attrs.method, "HEAD");
  assert.equal(head.attrs["http.route"], "/api/project/identity");
  const userPath = `/api/users/${user}`;
  const staged = await request(`${userPath}/blobs`, projectToken, upstreamId, "POST", JSON.stringify(appendInput));
  assert.equal(staged.response.status, 202);
  assert.equal(staged.attrs["memoia.operation_id"], append);
  assert.equal((await staged.response.json() as any).operation_id, append);
  for (const path of [
    `${userPath}/operations/by-key?idempotency_key=${appendInput.idempotency_key}`,
    `${userPath}/operations/by-key/${appendInput.idempotency_key}`,
  ]) {
    const { response, attrs } = await request(path, projectToken);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      operation_id: append, kind: "append", status: "staged", source_id: appendInput.source_id,
      blob_id: "fixture-blob", result: null, error: null, flush: null,
    });
    assert.equal(attrs["memoia.operation_id"], append);
  }
  for (const [path, token, method, status, code, route] of [
    [userPath, "unauthorized-bearer-canary", "GET", 401, "unauthorized", "/api/users/:user_id"],
    ["/api/users", readToken, "POST", 403, "scope_required", "/api/users"],
    ["/api/projects/other_project/keys", projectToken, "GET", 403, "forbidden", "/api/projects/:project_id/keys"],
    ["/api/project/identity", undefined, "OPTIONS", 401, "unauthorized", "unknown"],
    ["/outside/path-canary", undefined, "GET", 404, "not_found", "unknown"],
    ["/api/unmatched", projectToken, "GET", 404, "not_found", "unknown"],
    ["/api/users/bad-user-canary", rootToken, "GET", 422, "invalid_request", "/api/users/:user_id"],
  ] as const) {
    const beforeError: number = logs.length;
    const id = status === 401 || !token ? "anonymous-header-canary" : upstreamId;
    const { response, attrs } = await request(path, token, id, method);
    assert.equal(response.status, status);
    assert.equal(attrs["http.route"], route);
    assert.equal(attrs.outcome, "rejected");
    assert.equal(attrs["error.code"], code);
    assert.equal(attrs["memoia.user_id"], undefined);
    if (status === 422) assert.equal(attrs["memoia.request_id"], upstreamId);
    else assert.match(String(attrs["memoia.request_id"]), serverId);
    assert.equal(logs.length, beforeError + 1);
    assert.equal(logs.at(-1)?.level, "error");
    assert.equal(JSON.parse(logs.at(-1)!.raw).error_code, code);
  }
  assert.doesNotMatch(JSON.stringify(logs), /canary|bearer|project_slug-secret/);
  logs.length = 0;

  failure = pgError;
  const search = await request("/api/users?search=email-canary%40example.com&limit=7&offset=0&order_by=event_count&order_desc=false&unknown=unknown-query-canary", projectToken);
  assert.equal(search.response.status, 500);
  assert.deepEqual(await search.response.json(), { detail: { code: "internal_error", message: "Service unavailable", retryable: true } });
  assert.equal(search.attrs["error.code"], "internal_error");
  assert.equal(search.attrs.outcome, "http_error");
  assert.equal(search.attrs["memoia.request_id"], upstreamId);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.level, "error");
  const { app_trace_id: requestTrace, app_span_id: requestSpan, app_trace_flags: flags, occurred_at_ms: observedAt, ...errorLog } = JSON.parse(logs[0]!.raw);
  assert.match(requestTrace, /^[0-9a-f]{32}$/);
  assert.match(requestSpan, /^[0-9a-f]{16}$/);
  assert.equal(flags, "00");
  assert.equal(typeof observedAt, "number");
  assert.deepEqual({ ...errorLog, duration_ms: 0 }, {
    event: "http_request_error", request_id: upstreamId, ingress: "http", trace_id: traceId, span_id: spanId,
    method: "GET", route: "/api/users", http_status: 500, outcome: "http_error", error_code: "internal_error",
    error_name: "DatabaseError", sqlstate: "XX123", duration_ms: 0,
  });
  for (const [path, key, route] of [
    [`${userPath}/operations/by-key?idempotency_key=key-canary`, "has_idempotency_key", "/api/users/:user_id/operations/by-key"],
    [`${userPath}/sources/detail/by-id?source_id=source-canary&message_offset=3&blob_offset=0&evidence_offset=2`, "has_source_id", "/api/users/:user_id/sources/detail/by-id"],
    [`${userPath}/blobs/detail/by-id?blob_id=blob-canary`, "has_blob_id", "/api/users/:user_id/blobs/detail/by-id"],
    [`/api/project/usage/events?date=2026-01-01&user_id=${user}&cursor=2026-01-01T00%3A00%3A00.000Z%2F${append}`, "has_cursor", "/api/project/usage/events"],
  ] as const) {
    const { response, attrs } = await request(path, projectToken);
    assert.equal(response.status, 500);
    assert.equal(attrs[key], undefined);
    assert.equal(attrs["http.route"], route);
    const log = JSON.parse(logs.at(-1)!.raw);
    assert.equal(log[key], undefined);
    if (key === "has_source_id") {
      assert.equal(attrs.message_offset, undefined);
      assert.equal(attrs.blob_offset, undefined);
      assert.equal(attrs.evidence_offset, undefined);
    }
    if (key === "has_cursor") {
      assert.equal(log.date, undefined);
      assert.equal(log.query_user_id, undefined);
      assert.equal(log.cursor, undefined);
    }
  }
  const op = await request(`${userPath}/operations/${append}`, projectToken);
  assert.equal(op.attrs["memoia.operation_id"], append);
  assert.equal(op.attrs["memoia.user_id"], undefined);
  const blob = await request(`${userPath}/blobs/detail/by-id?blob_id=${append}`, projectToken);
  assert.equal(blob.attrs.blob_id, undefined);
  assert.equal(blob.attrs.has_blob_id, undefined);
  const legacy = await request(`${userPath}/operations/by-key/legacy-path-canary`, projectToken);
  assert.equal(legacy.attrs["http.route"], "/api/users/:user_id/operations/by-key/:key");
  assert.doesNotMatch(JSON.stringify({ logs, spans }), /pg-(?:message|detail|hint|stack)-canary|email-canary|unknown-query-canary|(?:blob|source|key|path|bad-user)-canary|legacy-path-canary|bearer-canary|anonymous-header-canary|project_slug-secret|2026-01-01T00/);

  failure = new DatabaseUnavailableError(Object.assign(pgError, { code: "53300" }));
  assert.equal((await request(userPath, rootToken)).response.status, 503);
  assert.equal(JSON.parse(logs.at(-1)!.raw).sqlstate, "53300");
  for (const [err, code, status] of [
    [new LeaseLostError(), "lease_lost", 409],
    [new SourceError("write_conflict", "conflict", 409), "write_conflict", 409],
    [new SourceError("rate_limited", "limited", 429), "rate_limited", 429],
    [new SourceError("request_timeout", "timeout", 408), "request_timeout", 408],
  ] as const) {
    failure = err;
    const before: number = logs.length;
    const { response, attrs } = await request(userPath, rootToken);
    assert.equal(response.status, status);
    assert.equal(attrs.outcome, "rejected");
    assert.equal(attrs["error.code"], code);
    assert.equal(attrs["memoia.request_id"], upstreamId);
    assert.equal(logs.length, before + 1);
    assert.equal(logs.at(-1)?.level, "error");
    const log = JSON.parse(logs.at(-1)!.raw);
    assert.equal(log.error_code, code);
    assert.equal(log.request_id, attrs["memoia.request_id"]);
  }

  t.mock.method(console, "error", () => { throw new Error("log annotation broken"); });
  const brokenContext = { tracing: { enterSpan(_name: string, work: (span: unknown) => unknown) {
    return work({ spanContext() { throw new Error("context unavailable"); }, setAttributes() { throw new Error("span annotation broken"); } });
  } } } as unknown as ExecutionContext;
  const before = queries;
  const response = await worker.fetch(new Request(`https://fixture.example${userPath}`, {
    headers: { Authorization: `Bearer ${rootToken}`, "X-Request-Id": upstreamId },
  }), env, brokenContext);
  assert.equal(response.status, 408);
  assert.equal(response.headers.get("X-Request-Id"), upstreamId);
  assert.equal((await response.json() as any).detail.code, "request_timeout");
  assert.equal(queries, before + 1);
});

test("Worker Queue logs an error immediately before retry and skips forgotten ACK", async (t) => {
  const errors: string[] = [];
  const seen: string[] = [];
  t.mock.method(console, "error", (raw: string) => {
    errors.push(raw);
    if (JSON.parse(raw).event === "queue_message_retry") seen.push("error");
  });
  t.mock.method(console, "info", () => {});
  const { ctx } = captureTracing();
  const pgError = new pg.DatabaseError("pg-queue-canary", 0, "error");
  Object.assign(pgError, { code: "40001", detail: "pg-detail-canary" });
  let failure: Error = pgError;
  t.mock.method(Database.prototype, "query", async (sql: string) => {
    if (sql.includes("FROM memoia.memory_user_tombstones")) return { rows: [{}], rowCount: 1 };
    throw failure;
  });
  const run = (body: object, attempts: number) => worker.queue({ messages: [{
    id: "msg-queue-fixture", body, attempts, ack() { seen.push("ack"); },
    retry(options: unknown) { assert.deepEqual(options, { delaySeconds: 60 }); seen.push("retry"); },
  }] } as unknown as Parameters<typeof worker.queue>[0], env, ctx);
  const wakeup = { kind: "user", user_id: user, project_id: "project_slug" };
  await run(wakeup, 3);
  assert.deepEqual(seen.splice(0), ["error", "retry"]);
  const retryLogs = () => errors.map((raw) => JSON.parse(raw)).filter((entry) => entry.event === "queue_message_retry");
  const { app_trace_id: queueTrace, app_span_id: queueSpan, internal_dispatch_id: dispatchId, ...queueLog } = retryLogs()[0]!;
  assert.match(queueTrace, /^[0-9a-f]{32}$/);
  assert.match(queueSpan, /^[0-9a-f]{16}$/);
  assert.match(dispatchId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(queueLog, {
    event: "queue_message_retry", source_status: "unavailable", outcome: "retry", kind: "user", attempt: 3,
    operation_id: null, http_status: 503, error_code: "internal_error",
    sqlstate: "40001", trace_id: traceId, span_id: spanId,
  });
  failure = new SourceError("database_unavailable", "queue-source-canary", 503);
  await run(wakeup, 0);
  assert.deepEqual(seen.splice(0), ["error", "retry"]);
  const log = retryLogs()[1]!;
  assert.equal(log.operation_id, null);
  assert.equal(log.attempt, null);
  assert.equal(log.error_code, "database_unavailable");
  assert.doesNotMatch(errors.join("\n"), /canary/);

  await run({ kind: "unknown", operation_id: append }, 0);
  assert.deepEqual(seen.splice(0), ["ack"]);

  failure = new InactiveUserError();
  await run(wakeup, 4);
  assert.deepEqual(seen, ["ack"]);
  assert.equal(retryLogs().length, 2);
});
