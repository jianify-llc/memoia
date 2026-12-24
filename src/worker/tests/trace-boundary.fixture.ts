import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { Database } from "../src/db.js";
import { startMaintenanceWorker } from "../src/maintenance-worker.js";
import { createApp } from "../src/http.js";
import type { Runtime } from "../src/runtime.js";
import pg from "pg";

const env = {
  OPENAI_API_KEY: "unused",
  ACCESS_TOKEN: "fixture-token",
  MAINTENANCE_ENABLED: "true",
  HYPERDRIVE: { connectionString: "postgres://unused" },
  INTERNAL_DISPATCH_SECRET: "fixture-internal-dispatch-secret",
  SELF: { fetch: (request: Request) => worker.fetch(request, env, ctx) },
};
const trace = "1234567890abcdef1234567890abcdef";
const parent = "1234567890abcdef";
const ctx = { tracing: undefined, waitUntil() {} } as unknown as ExecutionContext;

test("Node shared app preserves HTTP correlation and sanitization in memory", async (t) => {
  const logs: Record<string, any>[] = [];
  for (const level of ["info", "error"] as const)
    t.mock.method(console, level, (line: string) => logs.push({ level, ...JSON.parse(line) }));
  const error = Object.assign(new pg.DatabaseError("private-error", 0, "error"), { code: "XX000" });
  const runtime = { db: { async query() { throw error; } }, env: { ACCESS_TOKEN: "fixture-token" },
    ownsDatabase: false, deadline: Date.now() + 60_000 } as unknown as Runtime;
  const app = createApp(() => runtime);
  const request = (path: string, headers: Record<string, string>) => app.fetch(new Request(`https://invalid.example${path}`, { headers }), runtime.env);
  const denied = await request("/api/project/identity", { "X-Request-Id": "anonymous-private" });
  assert.equal(denied.status, 401); assert.equal(logs.length, 1); assert.equal(logs[0].error_code, "unauthorized");
  assert.notEqual(denied.headers.get("X-Request-Id"), "anonymous-private");
  logs.length = 0;
  const headers = { Authorization: "Bearer fixture-token", "X-Request-Id": "node:123" };
  const success = await request("/api/project/identity", headers);
  assert.equal(success.status, 200); assert.equal(success.headers.get("X-Request-Id"), "node:123");
  assert.equal(logs.length, 1); assert.equal(logs[0].event, "http_request_complete");
  logs.length = 0;
  const failure = await request("/api/users?search=private-query", headers);
  assert.equal(failure.status, 500); assert.equal(failure.headers.get("X-Request-Id"), "node:123");
  assert.equal(logs.length, 1); assert.equal(logs[0].event, "http_request_error");
  assert.equal(logs[0].route, "/api/users"); assert.equal(logs[0].sqlstate, "XX000");
  assert.equal(logs[0].trace_id, null); assert.equal(logs[0].span_id, null);
  assert.doesNotMatch(JSON.stringify(logs), /private|fixture-token/);
});

test("in-memory HTTP retains parent without a platform span and keeps health silent", async (t) => {
  const logs: Record<string, any>[] = [];
  for (const level of ["info", "error"] as const)
    t.mock.method(console, level, (line: string) => logs.push({ level, ...JSON.parse(line) }));
  t.mock.method(Database.prototype, "query", async () => ({ rows: [{ one: 1 }], rowCount: 1 }));
  t.mock.method(Database.prototype, "close", async () => {});
  const request = (path: string, headers: Record<string, string> = {}) => worker.fetch(
    new Request(`https://invalid.example${path}`, { headers }), env, ctx);
  assert.equal((await request("/api/healthcheck?private=hidden")).status, 200);
  assert.equal(logs.length, 0);
  const [a, b] = await Promise.all(["01", "00"].map((flag) => request("/api/project/identity?secret=hidden", {
    Authorization: "Bearer fixture-token", traceparent: `00-${trace}-${parent}-${flag}`, "cf-ray": "abc-XYZ",
  })));
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(logs.length, 2);
  for (const log of logs) {
    assert.equal(log.event, "http_request_complete"); assert.equal(log.route, "/api/project/identity");
    assert.equal(log.app_trace_id, trace); assert.equal(log.app_parent_span_id, parent);
    assert.match(log.app_span_id, /^[0-9a-f]{16}$/); assert.equal(log.cf_ray, "abc-XYZ");
    assert.equal(log.trace_id, null); assert.equal(log.span_id, null);
    assert.equal(log.http_status, 200); assert.equal(typeof log.duration_ms, "number");
  }
  assert.notEqual(logs[0].app_span_id, logs[1].app_span_id);
  assert.deepEqual(new Set(logs.map((log) => log.app_trace_flags)), new Set(["00", "01"]));
  logs.length = 0;
  assert.equal((await request("/api/project/identity?secret=hidden", { traceparent: "bad", "X-Request-Id": "private" })).status, 401);
  assert.equal(logs.length, 1); assert.equal(logs[0].event, "http_request_error");
  assert.equal(logs[0].error_code, "unauthorized"); assert.equal(logs[0].app_parent_span_id, undefined);
  assert.doesNotMatch(JSON.stringify(logs), /fixture-token|secret|hidden|private|traceparent/);
});

test("repeated scheduled triggers and subjobs have distinct IDs without a platform span", async (t) => {
  const logs: Record<string, any>[] = [];
  for (const level of ["info", "error"] as const)
    t.mock.method(console, level, (line: string) => logs.push(JSON.parse(line)));
  t.mock.method(Database.prototype, "query", async () => ({ rows: [], rowCount: 0 }));
  t.mock.method(Database.prototype, "close", async () => {});
  const event = { cron: "*/5 * * * *", scheduledTime: 1234 } as ScheduledController;
  await worker.scheduled(event, env, ctx); await worker.scheduled(event, env, ctx);
  const roots = logs.filter((l) => l.event === "cron_triggered");
  const innerCompletes = logs.filter((l) => l.event === "self_scheduled_complete");
  const jobs = logs.filter((l) => l.event === "cron_job_complete");
  assert.equal(roots.length, 2); assert.equal(innerCompletes.length, 2); assert.equal(jobs.length, 4);
  assert.notEqual(roots[0].app_trace_id, roots[1].app_trace_id);
  for (const root of roots) {
    assert.equal(root.scheduled_at_ms, 1234);
    const inner = innerCompletes.find((e) => e.internal_dispatch_id === root.internal_dispatch_id);
    assert.ok(inner);
    assert.match(inner.app_span_id, /^[0-9a-f]{16}$/);
    const children = jobs.filter((j) => j.app_trace_id === root.app_trace_id);
    assert.deepEqual(new Set(children.map((j) => j.job)), new Set(["reconcile", "input_cleanup"]));
    assert.notEqual(children[0].app_span_id, children[1].app_span_id);
    assert.ok(children.every((j) => j.internal_dispatch_id === root.internal_dispatch_id));
    assert.ok(children.every((j) => typeof j.app_parent_span_id === "string" && j.app_parent_span_id.length > 0 && j.app_parent_span_id === inner.app_span_id));
  }
});

test("queue retry records an independent context and does not claim execution", async (t) => {
  const logs: Record<string, any>[] = [];
  t.mock.method(console, "error", (line: string) => logs.push(JSON.parse(line)));
  t.mock.method(Database.prototype, "query", async () => { throw new Error("private"); });
  t.mock.method(Database.prototype, "close", async () => {});
  let retries = 0, acks = 0;
  const message = { id: "msg-1", body: { kind: "user", user_id: "private", project_id: "private" }, attempts: 2,
    ack() { acks++; }, retry() { retries++; } };
  await worker.queue({ messages: [message] } as unknown as MessageBatch<any>, env, ctx);
  assert.equal(retries, 1); assert.equal(acks, 0);
  const outer = logs.filter((l) => l.event === "queue_message_retry");
  assert.equal(outer.length, 1);
  assert.equal(outer[0].source_status, "unavailable");
  assert.match(outer[0].app_trace_id, /^[0-9a-f]{32}$/);
  assert.equal(outer[0].attempt, 2); assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test("duplicate queue notifications keep separate contexts and never leak identity", async (t) => {
  const logs: Record<string, any>[] = [];
  t.mock.method(console, "error", (line: string) => logs.push(JSON.parse(line)));
  t.mock.method(Database.prototype, "query", async () => { throw new Error("private"); });
  t.mock.method(Database.prototype, "close", async () => {});
  const body = { kind: "user", user_id: "private", project_id: "private" };
  let messageSeq = 0;
  const message = () => ({ id: `msg-${++messageSeq}`, body, attempts: 3, ack() { assert.fail("unexpected ack"); }, retry() {} });
  await worker.queue({ messages: [message(), message()] } as unknown as MessageBatch<any>, env, ctx);
  const outer = logs.filter((l) => l.event === "queue_message_retry");
  assert.equal(outer.length, 2);
  assert.notEqual(outer[0].app_trace_id, outer[1].app_trace_id);
  for (const log of outer) {
    assert.equal(log.event, "queue_message_retry");
    assert.equal(log.operation_id, null);
    assert.equal(log.source_status, "unavailable");
    assert.equal(log.attempt, 3);
  }
  assert.doesNotMatch(JSON.stringify(logs), /private/);
});

test("Node periodic cleanup uses independent contexts and empty polls stay silent", async (t) => {
  const logs: Record<string, any>[] = [];
  for (const level of ["info", "error"] as const)
    t.mock.method(console, level, (line: string) => logs.push(JSON.parse(line)));
  let polls = 0;
  let finished!: () => void;
  const twoPolls = new Promise<void>((resolve) => { finished = resolve; });
  const database = { async query(sql: string) {
    if (sql.startsWith("SELECT user_id,project_id")) {
      polls++;
      if (polls === 2) finished();
    }
    return { rows: [], rowCount: 0 };
  } } as unknown as Database;
  const worker = startMaintenanceWorker({ OPENAI_API_KEY: "unused", MAINTENANCE_ENABLED: "true" }, database,
    { pollIntervalMs: 1 });
  try { await twoPolls; } finally { assert.equal(await worker.stop(1000), true); }
  const cleanup = logs.filter((entry) => entry.event === "maintenance_cleanup_complete");
  assert.equal(cleanup.length, 2);
  assert.deepEqual(new Set(cleanup.map((entry) => entry.job)), new Set(["input_cleanup", "usage_cleanup"]));
  assert.notEqual(cleanup[0].app_trace_id, cleanup[1].app_trace_id);
  assert.ok(cleanup.every((entry) => entry.scheduled_at_ms === null && typeof entry.triggered_at_ms === "number"));
  assert.equal(logs.filter((entry) => entry.event === "maintenance_poll_selected").length, 0);
  assert.equal(logs.filter((entry) => entry.event === "maintenance_poll_failed").length, 0);
});
