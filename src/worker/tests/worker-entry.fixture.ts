import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import pg from "pg";
import worker from "../src/index";
import { Database, DatabaseUnavailableError } from "../src/db";
import { consume, pollMaintenance, reconcile } from "../src/maintenance";
import { startMaintenanceWorker } from "../src/maintenance-worker";

const selfSecret = "fixture-internal-dispatch-secret";
type TestEnv = {
  OPENAI_API_KEY: string;
  MAINTENANCE_ENABLED: string;
  HYPERDRIVE?: { connectionString: string };
  MEMOIA_CONFIG?: string;
  MEMOIA_HEALTHCHECK_DB_TRACE?: string;
  INTERNAL_DISPATCH_SECRET: string;
  SELF: { fetch: (request: Request) => Promise<Response> };
};
const withSelf = (base: Omit<TestEnv, "INTERNAL_DISPATCH_SECRET" | "SELF"> & Partial<Pick<TestEnv, "INTERNAL_DISPATCH_SECRET" | "SELF">>, innerCtx?: ExecutionContext): TestEnv => {
  const next: Record<string, unknown> = { INTERNAL_DISPATCH_SECRET: selfSecret };
  Object.defineProperties(next, Object.getOwnPropertyDescriptors(base));
  next.SELF = {
    fetch: (request: Request) => Promise.resolve(worker.fetch(request, next as TestEnv, innerCtx ?? ({} as ExecutionContext))),
  };
  return next as TestEnv;
};
const env: TestEnv = withSelf({
  OPENAI_API_KEY: "unused",
  MAINTENANCE_ENABLED: "true",
  HYPERDRIVE: { connectionString: "postgres://unused" },
});
const schedule = (cron: string) => ({ cron, scheduledTime: 1700000000000 }) as ScheduledController;

function observe(t: TestContext) {
  const logs: Record<string, unknown>[] = [];
  for (const level of ["info", "log", "debug", "warn", "error"] as const)
    t.mock.method(console, level, (raw: string) => logs.push({ ...JSON.parse(raw), level }));
  const spans: Record<string, unknown>[] = [];
  const active: Record<string, unknown> = {};
  const ctx = {
    tracing: {
      getActiveSpan: () => ({ setAttributes: (values: object) => Object.assign(active, values) }),
      enterSpan(name: string, work: (span: unknown) => unknown) {
        const attrs: Record<string, unknown> = { name };
        spans.push(attrs);
        return work({
          setAttributes: (fields: object) => Object.assign(attrs, fields),
          setStatus: ({ code }: { code: string }) => { attrs.status = code; },
          spanContext: () => ({ traceId: "123abc", spanId: "def456" }),
        });
      },
    },
  } as unknown as ExecutionContext;
  return { ctx, logs, spans, active };
}

test("write pause also stops Queue and Cron mutation before opening a database", async () => {
  const env = {
    OPENAI_API_KEY: "unused",
    MEMOIA_WRITES_ENABLED: "false",
    MAINTENANCE_ENABLED: "true",
  };
  const paused = {
    db: {
      query: async () => {
        throw Error("must not query while writes are paused");
      },
    } as unknown as Database,
    env,
    deadline: Date.now() + 60000,
  };
  await consume(paused, {
    kind: "user",
    project_id: "unused",
    user_id: crypto.randomUUID(),
  });
  await reconcile(paused);
  await worker.scheduled(schedule("*/5 * * * *"), env);
});

test("five-minute Cron runs both jobs, daily Cron only expires usage", async (t) => {
  const statements: string[] = [];
  t.mock.method(Database.prototype, "query", async (sql: string, _values?: unknown[], operation?: string) => {
    statements.push(operation === "purge_expired_inputs" ? operation : sql.split(/\s+/, 3).join(" "));
    return { rows: [] };
  });
  t.mock.method(Database.prototype, "transaction", async () => {
    assert.fail("idle Cron should not open a transaction");
  });
  const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assert.deepEqual(config.env.test.triggers.crons, ["*/5 * * * *", "0 0 * * *"]);
  await worker.scheduled(schedule("* * * * *"), env);
  assert.deepEqual(statements, []);
  await worker.scheduled(schedule("*/5 * * * *"), env);
  assert.deepEqual(statements.splice(0).sort(), [
    "DELETE FROM memoia.task_trace_sources",
    "SELECT id, status,",
    "SELECT t.id, t.status,",
    "SELECT user_id,project_id FROM",
    "purge_expired_inputs",
  ]);
  await worker.scheduled(schedule("*/5 * * * *"), withSelf({ ...env, MAINTENANCE_ENABLED: "false" }));
  assert.deepEqual(statements.splice(0), ["purge_expired_inputs", "DELETE FROM memoia.task_trace_sources"]);
  await worker.scheduled(schedule("0 0 * * *"), env);
  assert.deepEqual(statements, ["DELETE FROM memoia.usage_counters"]);
});

for (const [entry, scan] of [["Node", pollMaintenance], ["Cron", reconcile]] as const) {
  test(`${entry} defers only PostgreSQL lock timeouts on individual maintenance candidates`, async (t) => {
    const { logs } = observe(t);
    const locked = Object.assign(new pg.DatabaseError("private lock detail", 0, "error"), { code: "55P03" });
    const due = { user_id: crypto.randomUUID(), project_id: "private" };
    let candidates = [due];
    let failure: Error = locked;
    let disconnectOnRollback = false;
    const steps: string[] = [];
    const releases: boolean[] = [];
    t.mock.method(pg.Pool.prototype, "connect", async () => Object.assign(new EventEmitter(), {
      release(discard: boolean) { releases.push(discard); },
      async query(sql: string) {
        if (sql.startsWith("SELECT user_id,project_id")) return { rows: candidates };
        if (sql.startsWith("SELECT t.id, t.status,") || sql.startsWith("SELECT id, status,")) { steps.push("reconcile_bg"); return { rows: [] }; }
        else if (sql === "BEGIN" || sql === "ROLLBACK") {
          steps.push(sql);
          if (sql === "ROLLBACK" && disconnectOnRollback)
            throw Object.assign(new Error("private disconnect"), { code: "ECONNRESET" });
        } else {
          steps.push("seal");
          throw failure;
        }
        return { rows: [] };
      },
    }));
    const db = new Database("postgres://unused");
    t.after(() => db.close());
    const runtime = { db, env, deadline: Date.now() + 60_000 };
    await scan(runtime);
    assert.deepEqual(steps, entry === "Cron" ? ["BEGIN", "seal", "ROLLBACK", "reconcile_bg", "reconcile_bg"] : ["BEGIN", "seal", "ROLLBACK"]);
    assert.deepEqual(releases, entry === "Cron" ? [false, false, false, false] : [false, false]);
    assert.deepEqual(logs.splice(0), [{
      event: "maintenance_candidate_deferred", operation: "seal", outcome: "deferred", sqlstate: "55P03", level: "error",
    }]);

    for (const error of [
      Object.assign(new pg.DatabaseError("deadlock", 0, "error"), { code: "40P01" }),
      new DatabaseUnavailableError(locked),
      Object.assign(new Error("not a PostgreSQL error"), { code: "55P03" }),
    ]) {
      steps.length = 0;
      failure = error;
      await assert.rejects(scan(runtime), (caught) => caught === error);
      if (entry === "Cron") assert.deepEqual(steps, ["BEGIN", "seal", "ROLLBACK", "reconcile_bg", "reconcile_bg"]);
    }
    const query = t.mock.method(db, "query", async (sql: string) => {
      if (sql.startsWith("SELECT t.id, t.status,") || sql.startsWith("SELECT id, status,")) {
        steps.push("reconcile_bg");
        return { rows: [] };
      }
      throw locked;
    });
    steps.length = 0;
    await assert.rejects(scan(runtime), (error) => error === locked);
    if (entry === "Cron") assert.deepEqual(steps, ["reconcile_bg", "reconcile_bg"]);
    query.mock.restore();
    assert.deepEqual(logs, []);

    candidates = [due];
    failure = locked;
    disconnectOnRollback = true;
    steps.length = releases.length = 0;
    await assert.rejects(scan(runtime), (error) =>
      error instanceof DatabaseUnavailableError && error.sqlstate === "55P03" &&
      error.code === "database_unavailable" && error.status === 503 && error.retryable);
    assert.deepEqual(steps, entry === "Cron" ? ["BEGIN", "seal", "ROLLBACK", "reconcile_bg", "reconcile_bg"] : ["BEGIN", "seal", "ROLLBACK"]);
    assert.deepEqual(releases, entry === "Cron" ? [false, true, false, false] : [false, true]);
    assert.deepEqual(logs, []);
  });
}

test("Cron initialization logs one safe error before any job and propagates the original failure", async (t) => {
  const { ctx, logs, spans } = observe(t);
  const original = new Error("private-binding-error");
  for (const [bindings, code] of [
    [withSelf({ ...env, HYPERDRIVE: undefined }, ctx), "database_unavailable"],
    [withSelf({ ...env, MEMOIA_CONFIG: '{"private-key":"private-value"}' }, ctx), "service_configuration_invalid"],
    [withSelf({ ...env, get HYPERDRIVE(): never { throw original; } }, ctx), "internal_error"],
  ] as const) {
    await assert.rejects(worker.scheduled(schedule("*/5 * * * *"), bindings, ctx), { code });
    const trigger = logs.find((entry) => entry.event === "cron_triggered");
    const failure = logs.find((entry) => entry.event === "cron_initialization_failed");
    const dispatch = logs.find((entry) => entry.event === "cron_self_dispatch_complete");
    logs.length = 0;
    assert.ok(trigger);
    assert.ok(failure);
    assert.ok(dispatch);
    assert.match(String(trigger.app_trace_id), /^[0-9a-f]{32}$/);
    assert.equal(failure.level, "error");
    assert.equal(failure.outcome, "error");
    assert.equal(failure.error_code, code);
    assert.equal(failure.app_trace_id, trigger.app_trace_id);
    assert.equal(failure.internal_dispatch_id, trigger.internal_dispatch_id);
    assert.equal(dispatch.internal_dispatch_id, trigger.internal_dispatch_id);
    assert.equal(dispatch.outcome, "error");
    assert.equal(spans.filter((s) => s.name === "memoia.cron").length, 0);
  }
});

for (const failed of ["reconcile", "input_cleanup", "both"]) {
  test(`Cron settles both jobs before closing the pool on failure (${failed})`, async (t) => {
    const { ctx, logs, spans } = observe(t);
    const started: string[] = [];
    const errors = { reconcile: new Error("private-reconcile"), input_cleanup: new Error("private-cleanup") };
    const timeline: string[] = [];
    t.mock.method(Database.prototype, "close", async () => { timeline.push("closed"); });
    t.mock.method(Database.prototype, "query", async (sql: string, _values?: unknown[], operation?: string) => {
      if (sql.startsWith("SELECT t.id, t.status,") || sql.startsWith("SELECT id, status,")) return { rows: [] };
      if (sql.startsWith("DELETE FROM memoia.task_trace_sources")) return { rows: [] };
      const job = operation === "purge_expired_inputs" ? "input_cleanup" : "reconcile";
      started.push(job);
      if (failed === job || failed === "both") throw errors[job];
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(started.length, 2);
      timeline.push(job);
      return { rows: [] };
    });
    await assert.rejects(worker.scheduled(schedule("*/5 * * * *"), withSelf(env, ctx), ctx),
      { code: "internal_error" });
    assert.deepEqual(started.sort(), ["input_cleanup", "reconcile"]);
    assert.deepEqual(timeline, [...started.filter((job) => job !== failed && failed !== "both"), "closed"]);
    assert.equal(spans.filter((s) => s.name === "memoia.cron").length, 2);
    assert.equal(logs.filter((entry) => entry.event === "cron_triggered").length, 1);
    assert.equal(logs.filter((entry) => entry.event === "cron_job_failed").length, failed === "both" ? 2 : 1);
    assert.equal(logs.filter((entry) => entry.event === "cron_job_complete").length, failed === "both" ? 0 : 1);
    for (const job of started) {
      const span = spans.find((s) => s.job === job);
      assert.equal(span?.name, "memoia.cron");
      const error = failed === job || failed === "both";
      assert.equal(span?.outcome, error ? "error" : "ok");
      if (error) {
        assert.equal(span?.status, "error");
        assert.equal(logs.find((l) => l.job === job)?.event, "cron_job_failed");
      }
    }
    assert.ok(!JSON.stringify({ logs, spans }).includes("private"));
  });
}

test("Worker probe success stays silent, while checkout, statement and timeout failures are visible", async (t) => {
  const { ctx, logs, spans, active } = observe(t);
  const queries: string[] = [];
  let phase = "ok";
  const limit = Object.assign(new pg.DatabaseError("private-role", 0, "error"), { code: "53300" });
  t.mock.method(pg.Pool.prototype, "connect", async () => {
    if (phase === "checkout") throw limit;
    return Object.assign(new EventEmitter(), {
      release() {},
      async query(sql: string) {
        queries.push(sql);
        if (phase === "query") throw limit;
        if (phase === "timeout") throw new Error("Query read timeout private-host");
        return { rows: [{ pid: 123, started_at_ms: 123456 }] };
      },
    });
  });
  const probe = (method = "GET", trace = "false") => worker.fetch(
    new Request("https://worker.invalid/api/healthcheck?private=query", { method }),
    { ...env, MEMOIA_HEALTHCHECK_DB_TRACE: trace }, ctx,
  );
  const healthy = await probe();
  assert.equal(healthy.status, 200);
  assert.deepEqual(await healthy.json(), { status: "ok" });
  assert.ok(healthy.headers.get("x-request-id"));
  assert.equal((await probe("HEAD")).status, 200);
  assert.deepEqual(active, {});
  assert.equal((await probe("GET", "true")).status, 200);
  assert.deepEqual(active, { "memoia.db.backend_pid": 123, "memoia.db.backend_started_at_ms": 123456 });
  assert.deepEqual(queries.slice(0, 2), ["SELECT 1", "SELECT 1"]);
  assert.match(queries[2], /pg_backend_pid/);
  assert.equal(queries.length, 3);
  assert.deepEqual({ spans, logs }, { spans: [], logs: [] });

  for (phase of ["checkout", "query", "timeout"]) {
    const response = await probe();
    assert.equal(response.status, 503);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, "http_request_error");
    assert.equal(logs[0].level, "error");
    assert.equal(logs[0].error_code, "database_unavailable");
    assert.equal(logs[0].request_id, response.headers.get("x-request-id"));
    assert.equal(logs[0].sqlstate, phase === "timeout" ? null : "53300");
    assert.equal(logs[0].span_id, null);
    assert.equal(logs[0].route, "/api/healthcheck");
    assert.equal(logs[0].http_status, 503);
    assert.equal(typeof logs[0].duration_ms, "number");
    assert.equal(spans.length, 0);
    assert.ok(!/private|SELECT 1/.test(JSON.stringify({ logs, spans, response: await response.json() })));
    spans.length = logs.length = 0;
  }
  const missing = await worker.fetch(new Request("https://worker.invalid/api/healthcheck"),
    { OPENAI_API_KEY: "unused" }, ctx);
  assert.equal(missing.status, 503);
  assert.equal(logs[0].error_code, "database_unavailable");
  assert.equal(logs[0].level, "error");
  const invalid = await worker.fetch(new Request("https://worker.invalid/api/healthcheck", {
    headers: { "X-Memoia-Deadline-Ms": "private" },
  }), env, ctx);
  assert.equal(invalid.status, 422);
  assert.equal(logs[1].error_code, "invalid_request");
  assert.equal(logs[1].level, "error");
  assert.equal(spans.length, 0);
  const other = await worker.fetch(new Request("https://worker.invalid/api/project/identity"), env, ctx);
  assert.equal(other.status, 401);
  assert.deepEqual(spans.map((s) => s.name), ["memoia.http"]);
});

for (const failingJob of ["input_cleanup", "trace_cleanup"] as const) {
  test(`Node worker still runs reconcileBackgroundTasks when ${failingJob} throws`, async (t) => {
    const { logs } = observe(t);
    let backgroundScans = 0;
    let usageScans = 0;
    const db = {
      async query(sql: string, _values?: unknown[], operation?: string) {
        if (operation === "purge_expired_inputs") {
          if (failingJob === "input_cleanup") throw new Error("simulated input cleanup error");
          return { rows: [] };
        }
        if (sql.includes("DELETE FROM memoia.task_trace_sources")) {
          if (failingJob === "trace_cleanup") throw new Error("simulated trace cleanup error");
          return { rows: [] };
        }
        if (sql.includes("DELETE FROM memoia.usage_counters")) {
          usageScans++;
          return { rows: [] };
        }
        if (sql.includes("FROM memoia.queue_tasks t")) {
          backgroundScans++;
          return { rows: [] };
        }
        return { rows: [] };
      },
      async close() {},
    } as unknown as Database;
    const worker = startMaintenanceWorker(
      { OPENAI_API_KEY: "unused", MAINTENANCE_ENABLED: "true" },
      db,
      { pollIntervalMs: 10_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(await worker.stop(5_000), true);
    assert.equal(backgroundScans, 2);
    assert.equal(usageScans, 1);
    const expectedEvent = failingJob === "input_cleanup" ? "maintenance_cleanup_failed" : "task_trace_cleanup_incomplete";
    assert.ok(logs.some((entry) => entry.event === expectedEvent && (failingJob !== "input_cleanup" || entry.job === failingJob)));
    if (failingJob === "input_cleanup") {
      assert.ok(!logs.some((entry) => entry.event === "maintenance_cleanup_complete" && entry.job === "input_cleanup"));
    }
  });
}
