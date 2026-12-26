import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import OpenAI from "openai";
import pg, { type QueryResultRow } from "pg";
import { SliceBudget, TaskLeaseLost, TaskYield } from "@jianify/legato";
import { MemoiaClient } from "../../../sdks/typescript/src/index";
import { pythonHash } from "../src/canonical";
import { createCloudflareRuntime } from "../src/cloudflare-runtime";
import { runFactAgent } from "../src/fact-agent";
import { commitFactFlush, deleteMessages, forgetUser, getHistory, getOperation, purgeExpiredInputs, retryOperation } from "../src/facts";
import { createApp } from "../src/http";
import { consume, MaintenanceContext, pollMaintenance, reconcile } from "../src/maintenance";
import { runMaintenance } from "../src/maintenance-agent";
import { createLegatoBackgroundPort, maintenanceTasks, startLeasedRequest } from "../src/maintenance-task";
import { ScanBudget } from "../src/observability";
import { reconcileBackgroundTasks } from "../src/background-runtime";
import { cancelAndConfirmTerminal, submitBackgroundTurn } from "../src/openai-background";
import { embeddings, getConfig, provider } from "../src/models";
import { getEvents, getProfiles, search } from "../src/retrieval";
import type { Runtime } from "../src/runtime";

const scope = { userId: crypto.randomUUID(), projectId: "offline" };
const source = "chat:1";
const deletion = { idempotency_key: "withdraw", message_ids: ["A"] };
const local = { ...deletion, allow_model_calls: false };
const recorded = "2026-02-01T00:00:00Z";
const survivor = { id: crypto.randomUUID(), content: "Survivor", support_groups: [["A"], ["B"]],
  fact_time: { evidence: [{ message_id: "A" }], start: "2026-01-01", end: "2026-01-01", precision: "day" },
  search_text: "Survivor with old date" };
const unchanged = { ...survivor, id: crypto.randomUUID(), fact_time: null, search_text: "Survivor" };
const joint = { ...survivor, id: crypto.randomUUID(), support_groups: [["A", "B"]] };
const oldFlush = crypto.randomUUID(), page = crypto.randomUUID(), fixed = crypto.randomUUID();
const appendId = crypto.randomUUID();
const independent = { id: crypto.randomUUID(), revision: "1", content: "Independent memory" };
const oldOwner = { leaseId: "old", runAttempt: 1 };
const activeOwner = { leaseId: "active", runAttempt: 1 };
const revokedOwner = { leaseId: "revoked", runAttempt: 1 };
const withdrawn = { code: "input_withdrawn", retryable: false };

// Replace both I/O boundaries before invoking the SDK, HTTP handlers or task consumers.
// SQL is observed here, not executed. Concurrency and SQL semantics require PostgreSQL.
function harness(t: TestContext, facts = [survivor, unchanged, joint]) {
  const sent = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const wakeups: unknown[] = [];
  const statements: { sql: string; args: any[]; inTx: boolean }[] = [];
  const state = {
    inTx: false, version: 1, receipt: null as any, retracted: [] as any[],
    changes: [] as any[], oldLease: false, rejected: false, forgotten: false,
  };
  const rows = (...rows: any[]) => ({ rows, rowCount: rows.length });
  const query = async (sql: string, args: any[] = []) => {
    statements.push({ sql, args, inTx: state.inTx });
    if (sql.includes("project_secret FROM")) return rows({ project_id: scope.projectId, project_secret: "sk-offline-local" });
    if (sql.startsWith("SELECT id,kind,status,source_id")) return state.receipt ? rows(state.receipt) : rows();
    if (sql.startsWith("SELECT version FROM")) return state.version < 0 ? rows() : rows({ version: String(state.version) });
    if (sql.startsWith("INSERT INTO memoia.memory_user_states AS state")) {
      state.version = 0;
      return rows({ version: "0" });
    }
    if (sql.startsWith("SELECT f.id,f.content,f.support_groups")) return rows(...facts);
    if (sql.startsWith("SELECT message_id,occurred_at")) return rows(
      { message_id: "A", occurred_at: "2026-02-02T00:00:00Z" }, { message_id: "B", occurred_at: recorded });
    if (sql.startsWith("INSERT INTO memoia.memory_user_states")) return rows({ version: ++state.version });
    if (sql.startsWith("UPDATE memoia.memory_operations o") && sql.includes("RETURNING o.id, o.fact_flush_id"))
      return rows(...state.retracted);
    if (sql.startsWith("DELETE FROM memoia.user_profiles")) return rows({ id: "p" });
    if (sql.startsWith("DELETE FROM memoia.user_events")) return rows({ id: "e" });
    if (sql.startsWith("UPDATE memoia.user_profiles") || sql.startsWith("UPDATE memoia.user_events")) return rows();
    if (sql.startsWith("UPDATE memoia.memory_blobs b SET fact_changes")) return rows({ flush_operation_id: fixed });
    if (sql.includes("RETURNING id") && sql.includes("'{legacy_changes}'")) return rows({ id: page });
    if (sql.includes("AS pending_response_id")) return rows();
    if (sql.includes("UPDATE memoia.queue_tasks") && sql.includes("RETURNING id,lease_id"))
      return rows({ id: page, lease_id: "revoked", status: "model_running", unconfirmed_submit: false });
    if (sql.includes("AS has_work")) return rows({ has_work: false });
    if (sql.includes("UPDATE memoia.queue_tasks") && sql.includes("execution_mode='background'")) return rows();
    if (sql.startsWith("WITH legato_locked AS MATERIALIZED") || sql.includes("FROM memoia.queue_tasks t"))
      return state.oldLease ? rows({ id: args[0], request_key: String(args[0]), business_key: String(args[0]),
        execution_mode: "background", type: "maintenance_flush", user_id: scope.userId, operation_id: null,
        biz_params: { project_id: scope.projectId }, status: "running", run_attempts: Number(args[2] ?? 1),
        execution_ms: 0, first_started_at: new Date(), started_at: new Date(), finished_at: null,
        created_at: new Date(), updated_at: new Date(), lease_id: String(args[1] ?? "old"),
        lease_expires_at: new Date(Date.now() + 180_000), next_run_at: new Date(), expires_at: null,
        execution_state: null, result: null, result_code: null, fail_reasons: [], last_failed_run_attempt: null,
        last_failed_at: null, attention_entered_at: null, dispatch_attempts: 0, dispatch_failures: 0,
        next_dispatch_at: null, last_dispatch_attempt_at: null }) : rows();
    if (sql.startsWith("SELECT id,profiles,added,removed")) return rows({
      id: "history", profiles: [{ content: "unknown" }, { fact_ids: [facts[0]?.id], _impact_fact_ids: [facts[0]?.id] }], added: [], removed: [],
    });
    if (sql.startsWith("INSERT INTO memoia.memory_operations AS old")) {
      state.receipt = { id: args[0], request_hash: args[5], status: "completed", source_id: args[7],
        kind: "retract", blob_id: args[8], result: JSON.parse(args[9]), error: null };
      return rows(state.receipt);
    }
    if (sql.startsWith("SELECT * FROM memoia.user_profiles")) return rows({ id: "old-p", content: "unknown", attributes: {} });
    if (sql.includes("FROM memoia.user_events e WHERE") && sql.includes("interval '1 day'")) return rows({ id: "old-e", event_data: { content: "unknown" } });
    if (sql.startsWith("SELECT event_id,fact_id") || sql.startsWith("WITH expired AS") ||
        sql.includes("SELECT DISTINCT ON (o.project_id") || sql.includes("AS due\n")) return rows();
    if (sql.startsWith("SELECT profile_config")) return rows({ profile_config: null });
    if (sql.startsWith("SELECT o.id,o.request->'blob_ids'")) return rows({ id: args[2], blob_ids: ["blob"], version: "1" });
    if (sql.startsWith("SELECT fact_changes,fact_completed_at")) return rows({ fact_changes: state.changes });
    if (sql.startsWith("SELECT 1 FROM memoia.queue_tasks")) return state.oldLease ? rows({}) : rows();
    if (sql.startsWith("SELECT t.id, t.status,") || sql.startsWith("SELECT id, status,")) return rows();
    if (sql.startsWith("SELECT user_id,project_id")) return rows();
    if (sql.startsWith("SELECT 1 FROM memoia.memory_sources")) return rows({});
    if (sql.startsWith("SELECT id,blob_id,content,subject") || sql.startsWith("SELECT id,revision AS version"))
      return args[2].includes(independent.id) ? rows({ ...independent, version: "1" }) : rows();
    if (sql.startsWith("SELECT id,version,attributes AS data")) return rows();
    if (sql.startsWith("SELECT request FROM memoia.memory_operations")) return rows({ request: {} });
    if (sql.startsWith("SELECT kind FROM memoia.memory_operations")) return rows({ kind: "fact_flush" });
    if (sql.startsWith("SELECT id,blob_id,kind") || sql.startsWith("SELECT * FROM memoia.memory_operations"))
      return rows({ id: oldFlush, kind: "fact_flush", request_hash: await pythonHash({ blob_id: source, append_operation_ids: [appendId] }) });
    if (sql.includes("AS task_result_code")) return rows({ id: oldFlush, kind: "fact_flush", source_id: source, external_id: source,
      result: null, task_status: "failed", task_result_code: withdrawn.code, task_last_failure: { resultCode: "old", retryable: true } });
    if (sql.startsWith("UPDATE memoia.memory_operations a SET status='completed'")) return rows();
    if (sql.startsWith("SELECT 1 FROM memoia.users WHERE") && state.forgotten) return rows();
    if (sql.startsWith("INSERT INTO memoia.users") && state.forgotten) throw Object.assign(new Error(), { code: "23503" });
    if (sql.includes("FROM memoia.memory_user_tombstones")) return rows({});
    if (sql.startsWith("DELETE FROM memoia.users")) state.forgotten = true;
    if (sql.startsWith("SELECT ") && !sql.includes("FOR ") && !sql.includes("pg_advisory")) throw new Error(sql);
    return rows({});
  };
  const db = {
    query,
    async transaction<T>(work: (db: unknown) => Promise<T>) {
      state.inTx = true;
      try { return await work({ query: db.query }); }
      catch (e) { state.rejected = true; throw e; }
      finally { state.inTx = false; }
    },
  };
  const runtime: Runtime = {
    db: db as unknown as Runtime["db"], ownsDatabase: false,
    env: { OPENAI_API_KEY: "offline", OPENAI_BASE_URL: "https://model.invalid/v1", MAINTENANCE_ENABLED: "true",
      EMBEDDING_API_KEY: "offline", EMBEDDING_BASE_URL: "https://vector.invalid/v1",
      MEMOIA_CONFIG: JSON.stringify({ embedding_provider: "jina" }) },
    deadline: Date.now() + 60_000,
    maintenanceWakeup: { async send(value) { wakeups.push(value); } },
  };
  const app = createApp(() => runtime);
  const api = new MemoiaClient({ baseUrl: "https://memoia.invalid", apiKey: "sk-offline-local",
    fetch: async (url, init) => app.request(String(url), init, runtime.env) });
  const revoke = async () => { state.oldLease = false; return {}; };
  const cancel = t.mock.method(maintenanceTasks, "cancelInTx", revoke);
  const find = (part: string) => statements.filter((s) => s.sql.includes(part));
  return { runtime, api, state, sent, wakeups, find, statements, cancel };
}

test("SDK → HTTP withdrawal keeps independent evidence, clears stale vectors and prunes only proven links", async (t) => {
  const h = harness(t);
  const receipt = await h.api.deleteMessages(scope.userId, source, local);
  assert.equal(receipt.status, "completed");
  assert.equal(receipt.source_id, source);
  assert.equal(h.state.receipt.request_hash, await pythonHash({ kind: "retract", request: { source_id: source, ...deletion } }));
  assert.deepEqual(h.find("DELETE FROM memoia.memory_messages")[0].args, [scope.userId, scope.projectId, source, ["A"]]);
  assert.deepEqual(h.find("DELETE FROM memoia.memory_facts")[0].args[2], [joint.id]);
  assert.deepEqual(h.find("SET support_groups").map((s) => s.args), [
    [survivor.id, '[["B"]]', recorded, "null", "Survivor", true, null],
    [unchanged.id, '[["B"]]', recorded, "null", "Survivor", false, null],
  ]);
  const derived = h.find("DELETE FROM memoia.user_");
  assert.equal(derived.length, 2);
  for (const { sql, args } of derived) {
    assert.doesNotMatch(sql, /_impact_fact_ids|_fact_revisions/);
    assert.match(sql, /'fact_ids'/);
    assert.deepEqual(args[2], [survivor.id, unchanged.id, joint.id]);
  }
  assert.match(derived[1].sql, /memory_event_facts/);
  assert.ok(h.statements.indexOf(derived[1]) < h.statements.indexOf(h.find("DELETE FROM memoia.memory_facts")[0]));
  assert.deepEqual(JSON.parse(h.find("SET profiles=")[0].args[1]), [{ content: "unknown" }]);
  assert.equal((await getProfiles(h.runtime, scope)).profiles[0].content, "unknown");
  assert.equal((await getEvents(h.runtime, scope, 2, 3)).events[0].event_data.content, "unknown");
  assert.ok(h.statements.filter((s) => !s.sql.startsWith("SELECT")).every((s) => s.inTx));
  assert.equal(h.find("SET fact_completed_at=CASE").length, 0);
  assert.equal(h.find("SET fact_changes=").length, 1);
  assert.deepEqual(h.find("UPDATE memoia.queue_tasks")[0].args.slice(3), [[fixed, page], ["p"], ["e"]]);
  assert.deepEqual(h.cancel.mock.calls[0].arguments.slice(1), [page, "input_withdrawn"]);
  for (const input of [local, deletion, { ...deletion, allow_model_calls: true }])
    assert.deepEqual(await h.api.deleteMessages(scope.userId, source, input), receipt);
  await assert.rejects(deleteMessages(h.runtime, scope, source, { ...local, message_ids: ["B"] }), { code: "idempotency_conflict" });
  assert.equal(h.find("INSERT INTO memoia.memory_operations AS old").length, 1);
  await consume(h.runtime, { kind: "user", user_id: scope.userId, project_id: scope.projectId });
  await reconcile(h.runtime);
  await pollMaintenance(h.runtime);
  assert.equal(h.find("SELECT user_id,project_id").length, 2);
  assert.deepEqual(h.wakeups, []);
  assert.equal(h.sent.mock.callCount(), 0);
});

test("profiles, events and history supported by B survive when A was in the same read set", async (t) => {
  const h = harness(t, [joint]);
  const a = joint.id, b = independent.id;
  const impact = { _impact_fact_ids: [a, b], _fact_revisions: { [a]: "1", [b]: "1" } };
  const shared = [
    { id: "direct", content: "from A", fact_ids: [a], ...impact },
    { id: "kept", content: "from B", fact_ids: [b], ...impact },
    { id: "unknown", content: "legacy" },
  ];
  const history = { id: "revision", profiles: shared, added: shared, removed: shared };
  let profiles = shared, events = [...shared,
    { id: "proof", content: "explicit evidence", evidence: [{ fact_id: a }] },
    { id: "edge", content: "edge to A" },
  ];
  const original = h.runtime.db.query;
  const rows = (...rows: unknown[]) => ({ rows, rowCount: rows.length });
  t.mock.method(h.runtime.db, "query", async (sql: string, args: unknown[] = []) => {
    if (sql.startsWith("SELECT id,profiles,added,removed") || sql.startsWith("SELECT * FROM memoia.memory_profile_revisions"))
      return rows(history);
    if (sql.startsWith("UPDATE memoia.memory_profile_revisions")) {
      [history.profiles, history.added, history.removed] = args.slice(1, 4).map((v) => JSON.parse(String(v)));
      return rows({});
    }
    if (sql.startsWith("DELETE FROM memoia.user_")) {
      assert.doesNotMatch(sql, /_impact_fact_ids|_fact_revisions/);
      assert.match(sql, /'fact_ids'/);
      assert.deepEqual(args, [scope.userId, scope.projectId, [a]]);
      if (sql.includes("user_profiles")) {
        profiles = profiles.filter((p) => p.id !== "direct");
        return rows({ id: "direct" });
      }
      assert.match(sql, /'evidence'/);
      assert.match(sql, /memory_event_facts/);
      events = events.filter((e) => ["kept", "unknown"].includes(e.id));
      return rows({ id: "direct" }, { id: "edge" }, { id: "proof" });
    }
    if (sql.startsWith("UPDATE memoia.user_profiles") || sql.startsWith("UPDATE memoia.user_events")) {
      assert.match(sql, /version=version\+1/);
      assert.match(sql, /_impact_fact_ids'\) - \$3::text\[\]/);
      if (sql.includes("user_profiles")) assert.match(sql, /_fact_revisions'\) - \$3::text\[\]/);
      assert.deepEqual(args, [scope.userId, scope.projectId, [a]]);
      return rows({ id: "kept" });
    }
    if (sql.startsWith("SELECT * FROM memoia.user_profiles"))
      return rows(...profiles.map((p) => ({ ...p, attributes: p })));
    if (sql.includes("FROM memoia.user_events e WHERE") && sql.includes("interval '1 day'"))
      return rows(...events.map((e) => ({ id: e.id, event_data: e })));
    if (sql.startsWith("SELECT event_id,fact_id")) return rows({ event_id: "kept", fact_id: b });
    if (sql.startsWith("SELECT DISTINCT x.value")) return rows();
    if (sql.includes("FROM memoia.memory_facts f") || sql.startsWith("SELECT id::text AS id,revision"))
      return rows({ ...independent, source_id: source, support_groups: [] });
    return original(sql, args);
  });
  await deleteMessages(h.runtime, scope, source, local);
  const visible = await getProfiles(h.runtime, scope);
  assert.deepEqual(visible.profiles.map((p) => p.content), ["from B", "legacy"]);
  assert.deepEqual(visible.profiles[0].source_ids, [source]);
  const current = await getEvents(h.runtime, scope, 10, 30);
  assert.deepEqual(current.events.map((e) => e.event_data.content), ["from B", "legacy"]);
  assert.deepEqual(current.events[0].event_data.evidence.map((e) => e?.fact_id), [b]);
  const [revision] = await getHistory(h.runtime, scope);
  for (const field of ["profiles", "added", "removed"] as const) {
    assert.deepEqual(revision[field], [{ id: "kept", content: "from B", fact_ids: [b] }]);
    assert.ok(history[field].some((entry) => entry.id === "unknown"));
    assert.ok(!history[field].some((entry) => entry.id === "direct"));
  }
  const invalidated = h.find("UPDATE memoia.queue_tasks")[0].args;
  assert.ok(invalidated[4].includes("kept") && invalidated[5].includes("kept"));
  assert.equal(h.sent.mock.callCount(), 0);
  assert.deepEqual(h.wakeups, []);
});

test("last support disappears without a model even when no Fact survives", async (t) => {
  const h = harness(t, [joint]);
  await deleteMessages(h.runtime, scope, source, local);
  assert.equal(h.find("SET support_groups").length, 0);
  assert.deepEqual(h.find("DELETE FROM memoia.memory_facts")[0].args[2], [joint.id]);
  assert.equal(h.sent.mock.callCount(), 0);
  assert.deepEqual(h.wakeups, []);
});

test("omitting the flag keeps synchronous vector refresh and one maintenance notification", async (t) => {
  const h = harness(t);
  h.sent.mock.mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: Array(1536).fill(0.1) }] }));
  const receipt = await h.api.deleteMessages(scope.userId, source, deletion);
  assert.deepEqual(await h.api.deleteMessages(scope.userId, source, local), receipt);
  assert.equal(h.sent.mock.callCount(), 1);
  assert.equal(h.wakeups.length, 1);
  assert.equal(h.find("SET fact_completed_at=CASE").length, 1);
  assert.ok(h.find("SET support_groups")[0].args[6]);
  assert.equal(h.find("DELETE FROM memoia.user_").length, 0);
});

for (const action of ["forget", "withdraw"] as const) {
  test(`${action} cancels pending and bound IDs once after commit without creating models or embeddings`, async (t) => {
    const h = harness(t, []);
    const scheduled: Promise<unknown>[] = [];
    h.runtime.waitUntil = (work) => { scheduled.push(work); };
    h.state.retracted = [{ id: appendId, fact_flush_id: oldFlush, empty: true }];
    const query = h.runtime.db.query;
    t.mock.method(h.runtime.db, "query", async (sql: string, args: unknown[]) => {
      if (sql.includes("AS pending_response_id")) {
        assert.match(sql, /pendingBindResponseId/);
        const rows = action === "forget"
          ? [{ lease_id: "resp_bound", pending_response_id: "resp_pending" },
             { lease_id: null, pending_response_id: "resp_pending" }]
          : [{ lease_id: null, pending_response_id: "resp_pending" }];
        return { rowCount: rows.length, rows };
      }
      return query(sql, args);
    });
    const calls: string[] = [];
    h.sent.mock.mockImplementation(async (url, init) => {
      calls.push(`${init?.method} ${new URL(String(url)).pathname} inTx=${h.state.inTx}`);
      return Response.json({ status: "cancelled" });
    });
    if (action === "forget") await forgetUser(h.runtime, scope);
    else await deleteMessages(h.runtime, scope, source, local);
    await Promise.all(scheduled);
    assert.deepEqual(calls.sort(), [
      ...(action === "forget" ? ["POST /v1/responses/resp_bound/cancel inTx=false"] : []),
      "POST /v1/responses/resp_pending/cancel inTx=false",
    ]);
    assert.deepEqual(h.wakeups, []);
  });
}

for (const mode of ["local", "local-continuation", "revised"] as const) {
  const allow = mode === "revised";
  test(`late POST after withdrawal (${mode}) only cancels, blocks unknown retry and discards stale content`, async (t) => {
    const h = harness(t, []);
    h.state.retracted = [{ id: appendId, fact_flush_id: oldFlush, empty: true }];
    const correlationId = crypto.randomUUID();
    const turn = { phase: "prepared", turnId: crypto.randomUUID(), correlationId, kind: "fact_extraction",
      requestedModel: "gpt-6-luna", requestedServiceTier: "flex", requestNumber: 1, attempt: 1, store: true };
    const task = {
      id: oldFlush, type: "fact_flush", userId: scope.userId, bizParams: { project_id: scope.projectId },
      executionMode: "background", status: "running", runAttempts: 1, leaseId: "old" as string | null,
      resultCode: "", lastFailure: { resultCode: "old_error", retryable: true },
      executionState: { backgroundTurn: turn, factToolOutputs: ["withdrawn"] } as any,
    };
    const query = h.runtime.db.query;
    const rows = (...rows: unknown[]) => ({ rows, rowCount: rows.length });
    const recover = t.mock.method(maintenanceTasks, "recoverInTx", async () => {
      task.status = "pending";
      return task;
    });
    t.mock.method(maintenanceTasks, "readInTx", async () => task);
    h.cancel.mock.mockImplementation(async () => {
      Object.assign(task, { status: "failed", resultCode: withdrawn.code, leaseId: null, executionState: null });
      return {};
    });
    t.mock.method(h.runtime.db, "query", async (sql: string, args: any[] = []) => {
      if (sql.includes("AS pending_response_id")) return rows({ correlation_id: correlationId,
        lease_id: mode === "local-continuation" ? "resp_previous" : null });
      if (sql.startsWith("SELECT id,blob_id,kind")) return rows({ id: oldFlush, kind: "fact_flush",
        request: { input_revision: "2", append_operation_ids: [appendId] } });
      if (sql.includes("AS rejected")) return rows({ expired: false, rejected: false });
      if (sql.startsWith("UPDATE memoia.memory_operations SET status='processing'"))
        return rows({ id: appendId, generation: 3, input_count: 1 });
      if (sql.startsWith("SELECT p.status AS project_status")) return rows({ project_status: "active" });
      if (sql.includes("AS append_operation_ids")) return rows({ id: oldFlush, input_revision: "2", append_operation_ids: [appendId] });
      if (sql.includes("AS reviewed")) return rows({ id: appendId, generation: "3", status: "processing", input_revision: "2",
        messages: [{ message_id: "B", role: "user", content: "surviving-B", occurred_at: recorded }] });
      if (sql.includes("AS tenant_active")) return rows({ owned: true, tenant_active: true, current_revision: "2",
        member_id: appendId, member_status: "processing", member_generation: "3", remaining_ms: 60_000 });
      if (sql.includes("withdrawnCancelOnly") && sql.includes("jsonb_build_object('correlationId'")) {
        task.executionState = { backgroundTurn: { correlationId: args[1] }, withdrawnCancelOnly: true };
        return rows({});
      }
      if (sql.includes("AS unconfirmed_submit") && sql.includes("WITH target")) {
        assert.match(sql, /fail_reasons/);
        Object.assign(task, { status: "manual", resultCode: "background_submit_unknown", leaseId: null,
          executionState: { backgroundTurn: task.executionState.backgroundTurn, withdrawnPendingReconcile: true } });
        return rows({ lease_id: "old" });
      }
      if (sql.includes("'{pendingBindResponseId}'")) {
        if (args[1] !== task.executionState?.backgroundTurn?.correlationId) return rows();
        task.executionState.pendingBindResponseId = args[2];
        return rows({});
      }
      if (sql.includes("AS task_result_code")) return rows({ id: oldFlush, kind: "fact_flush",
        task_status: task.status, task_result_code: task.resultCode, task_last_failure: task.lastFailure });
      if (sql.startsWith("SELECT t.id, t.status,")) {
        if (!task.executionState?.pendingBindResponseId || (!allow && !sql.includes("withdrawnCancelOnly"))) return rows();
        return rows({ id: oldFlush, status: task.status });
      }
      if (sql.startsWith("SELECT o.project_id, o.user_id")) return rows({ project_id: scope.projectId, user_id: scope.userId, project_status: "active" });
      if (sql.includes("UPDATE memoia.queue_tasks") && sql.includes("pendingBindResponseId") && args[1] === "resp_late") {
        assert.equal(task.executionState.pendingBindResponseId, args[1]);
        if (allow) {
          assert.match(sql, /input_revision_changed/);
          task.resultCode = "input_revision_changed";
          task.lastFailure = { resultCode: task.resultCode, retryable: true };
        }
        task.executionState = null;
        return rows({});
      }
      return query(sql, args);
    });
    const calls: string[] = [];
    const gate = pause(), started = pause();
    const created: any[] = [];
    t.after(gate.resume);
    let confirmed = false;
    h.sent.mock.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(`${init?.method} ${path}`);
      if (path === "/v1/responses") {
        created.push(JSON.parse(String(init?.body)));
        if (created.length > 1) return Response.json({ id: "resp_fresh", status: "in_progress" });
        started.resume();
        await gate.waiting;
        return Response.json({ id: "resp_late", status: "in_progress" });
      }
      return Response.json({ id: "resp_late", status: confirmed ? "cancelled" : "in_progress" });
    });
    const port = createLegatoBackgroundPort(h.runtime.db);
    port.markSubmitting = async (_id, _owner, _prev, next) => {
      task.executionState.backgroundTurn = next;
      return port.readTask(oldFlush);
    };
    port.awaitResponse = async () => null;
    const submit = submitBackgroundTurn({ port, taskId: oldFlush, owner: oldOwner,
      client: provider(h.runtime), executionState: task.executionState, buildRequest: () => ({ model: "gpt-6-luna", input: [] }) });
    await started.waiting;
    const cancels: Promise<unknown>[] = [];
    h.runtime.waitUntil = (work) => { cancels.push(work); };
    await deleteMessages(h.runtime, scope, source, { ...deletion, allow_model_calls: allow });
    await Promise.all(cancels);
    if (!allow) assert.deepEqual(task.executionState, { backgroundTurn: { correlationId }, withdrawnCancelOnly: true });
    const expected = allow ? { code: "background_submit_unknown", retryable: false } : withdrawn;
    const receipt = () => getOperation(h.runtime, scope, { operationId: oldFlush });
    assert.deepEqual((await receipt()).error, expected);
    assert.deepEqual((await retryOperation(h.runtime, scope, oldFlush)).error, expected);
    assert.equal(recover.mock.callCount(), 0);
    gate.resume();
    assert.equal((await submit).kind, "already_in_flight");
    assert.equal(task.executionState.pendingBindResponseId, "resp_late");
    if (allow) {
      await reconcileBackgroundTasks(h.runtime);
      assert.deepEqual((await retryOperation(h.runtime, scope, oldFlush)).error, expected);
      assert.equal(task.executionState.pendingBindResponseId, "resp_late");
    }
    confirmed = true;
    await reconcileBackgroundTasks(h.runtime);
    await reconcileBackgroundTasks(h.runtime);
    assert.deepEqual((await receipt()).error, allow ? { code: "input_revision_changed", retryable: true } : withdrawn);
    assert.equal(recover.mock.callCount(), 0);
    assert.deepEqual(calls.filter(c => c.startsWith("POST")), [
      "POST /v1/responses", ...(mode === "local-continuation" ? ["POST /v1/responses/resp_previous/cancel"] : []),
      ...(allow ? ["POST /v1/responses/resp_late/cancel"] : []), "POST /v1/responses/resp_late/cancel",
    ]);
    assert.equal(h.find("INSERT INTO memoia.memory_facts").length, 0);
    assert.equal(h.find("INSERT INTO memoia.usage_events").length, 0);
    assert.deepEqual(h.wakeups, []);
    if (!allow) return;
    t.mock.method(maintenanceTasks, "claimBackgroundStartInTx", async () =>
      Object.assign(task, { status: "running", leaseId: "fresh", runAttempts: 2, leaseExpiresAt: new Date(Date.now() + 60_000) }));
    t.mock.method(maintenanceTasks, "saveBackgroundCheckpointInTx", async (...args: Parameters<typeof maintenanceTasks.saveBackgroundCheckpointInTx>) =>
      Object.assign(task, { executionState: args[4] }));
    t.mock.method(maintenanceTasks, "awaitBackgroundResponseInTx", async (...args: Parameters<typeof maintenanceTasks.awaitBackgroundResponseInTx>) =>
      Object.assign(task, { status: "model_running", leaseId: args[3].responseId, executionState: args[3].executionState?.next }));
    await retryOperation(h.runtime, scope, oldFlush);
    await retryOperation(h.runtime, scope, oldFlush);
    assert.equal(recover.mock.callCount(), 1);
    assert.equal(task.leaseId, "resp_fresh");
    assert.equal(created.length, 2);
    assert.notEqual(created[1].metadata.memoia_call_id, correlationId);
    assert.match(JSON.stringify(created[1].input), /surviving-B/);
    assert.doesNotMatch(JSON.stringify(created[1].input), /withdrawn/);
  });
}

test("maintenance manual unknown refuses retries even with missing or stale failure history", async (t) => {
  const h = harness(t, []);
  const query = h.runtime.db.query;
  t.mock.method(h.runtime.db, "query", async (sql: string, args: any[]) => {
    if (sql.startsWith("SELECT kind FROM") || sql.startsWith("SELECT * FROM memoia.memory_operations"))
      return { rows: [{ id: page, kind: "flush" }], rowCount: 1 };
    return query(sql, args);
  });
  const recover = t.mock.method(maintenanceTasks, "recoverInTx", async () => null);
  for (const lastFailure of [null, { resultCode: "old", retryable: true }]) {
    t.mock.method(maintenanceTasks, "readInTx", async () => ({
      status: "manual", resultCode: "background_submit_unknown", lastFailure,
    }));
    const receipt = await retryOperation(h.runtime, scope, page);
    assert.deepEqual(receipt.error, { code: "background_submit_unknown", retryable: false });
  }
  assert.equal(recover.mock.callCount(), 0);
  assert.equal(h.sent.mock.callCount(), 0);
});

test("cancel races completion: only the same terminal response confirms settlement", async (t) => {
  const h = harness(t, []);
  let id = "resp_other";
  h.sent.mock.mockImplementation(async (_url, init) => init?.method === "POST"
    ? Response.json({ error: { message: "already finished" } }, { status: 400 })
    : Response.json({ id, status: "completed" }));
  const client = provider(h.runtime);
  assert.equal(await cancelAndConfirmTerminal(client, "resp_late"), false);
  id = "resp_late";
  assert.equal(await cancelAndConfirmTerminal(client, "resp_late"), true);
});

test("unsealed B stays staged; a sealed withdrawal releases survivors and permanently rejects the old ticket", async (t) => {
  const h = harness(t, []);
  h.state.retracted = [{ id: "unsealed", empty: false }, { id: appendId, fact_flush_id: oldFlush, empty: true },
    { id: "b", fact_flush_id: oldFlush, empty: false }];
  await deleteMessages(h.runtime, scope, source, local);
  const [release] = h.find("SET fact_flush_id=NULL");
  assert.match(h.find("RETURNING o.id, o.fact_flush_id")[0].sql, /generation=coalesce\(o.generation,0\)\+1/);
  assert.deepEqual(release.args, [[oldFlush], [appendId], JSON.stringify(withdrawn)]);
  assert.match(release.sql, /ELSE 'staged'/);
  assert.match(release.sql, /'fact_draft'-'fact_review_candidate'-'fact_prepared'/);
  assert.match(release.sql, /THEN input_expires_at END/);
  assert.deepEqual(h.cancel.mock.calls.map((call) => call.arguments.slice(1)), [[oldFlush, withdrawn.code]]);
  t.mock.method(maintenanceTasks, "readInTx", async () => ({
    status: "failed", resultCode: withdrawn.code, lastFailure: { retryable: true },
  }));
  const recover = t.mock.method(maintenanceTasks, "recoverInTx", async () => null);
  const retry = await h.api.retryOperation(scope.userId, oldFlush);
  const replay = await h.api.flushBlob(scope.userId, source, { append_operation_ids: [appendId], idempotency_key: "old" });
  assert.equal(retry.status, "failed");
  assert.deepEqual(retry.error, withdrawn);
  assert.deepEqual(replay.error, withdrawn);
  assert.deepEqual(await h.api.getOperation(scope.userId, oldFlush), replay);
  assert.equal(recover.mock.callCount(), 0);
  assert.deepEqual(h.wakeups, []);
  assert.equal(h.sent.mock.callCount(), 0);
});

for (const scenario of ["same range", "different range", "different blob", "different kind", "different key", "insert race",
  "withdrawn same range", "withdrawn different range"] as const) {
  test(`a concurrent seal after the first key lookup preserves the SDK outcome (${scenario})`, async (t) => {
    const h = harness(t, []);
    h.runtime.maintenanceWakeup = undefined;
    const original = h.runtime.db.query;
    const rows = (...rows: unknown[]) => ({ rows, rowCount: rows.length });
    const canceled = scenario.startsWith("withdrawn");
    const hash = await pythonHash({
      blob_id: scenario === "different blob" ? "another" : source,
      append_operation_ids: scenario.endsWith("different range") ? [appendId, crypto.randomUUID()].sort() : [appendId],
    });
    let committed = false;
    t.mock.method(h.runtime.db, "query", async (sql: string, args: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM memoia.memory_operations")) {
        assert.match(sql, /user_id=\$1 AND project_id=\$2 AND idempotency_key=\$3/);
        assert.deepEqual(args, [scope.userId, scope.projectId, "seal"]);
        if (!committed || scenario === "different key") return rows();
        return rows({ id: oldFlush, user_id: scope.userId, project_id: scope.projectId,
          kind: scenario === "different kind" ? "append" : "fact_flush", request_hash: hash });
      }
      if (sql.includes("a.generation") && sql.includes("b.external_id=$3")) {
        if (scenario === "insert race")
          return rows({ id: appendId, fact_flush_id: null, status: "staged", internal_id: "blob", source_id: source });
        committed = true;
        if (canceled) return rows({ id: appendId, fact_flush_id: null, status: "failed", error_code: withdrawn.code });
        return rows({ id: appendId, fact_flush_id: oldFlush, status: "processing" });
      }
      if (scenario === "insert race" && sql.startsWith("INSERT INTO memoia.memory_operations")) {
        committed = true;
        throw Object.assign(new Error("duplicate key"), {
          constraint: "memory_operations_user_id_project_id_idempotency_key_key",
        });
      }
      if (sql.includes("AS task_result_code")) {
        assert.deepEqual(args, [oldFlush, scope.userId, scope.projectId]);
        return rows({ id: oldFlush, kind: "fact_flush", task_status: canceled ? "failed" : "pending",
          task_result_code: canceled ? withdrawn.code : null,
          source_id: source, external_id: source, result: null });
      }
      return original(sql, args);
    });
    const request = h.api.flushBlob(scope.userId, source, { idempotency_key: "seal", append_operation_ids: [appendId] });
    if (scenario === "same range" || scenario === "insert race" || scenario === "withdrawn same range") {
      const receipt = await request;
      assert.equal(receipt.operation_id, oldFlush);
      assert.equal(receipt.status, canceled ? "failed" : "processing");
      assert.deepEqual(receipt.error, canceled ? withdrawn : null);
      if (scenario === "insert race") assert.equal(h.state.rejected, true);
    } else {
      await assert.rejects(request, {
        code: scenario === "different key" ? "invalid_fact_flush" : "idempotency_conflict",
        status: 409, retryable: false, outcome: "rejected",
      });
    }
    assert.equal(committed, true);
    assert.equal(h.sent.mock.callCount(), 0);
  });
}

for (const phase of ["before read", "assignment race", "expired only"] as const) {
  test(`new seal distinguishes withdrawn A from expiry (${phase})`, async (t) => {
    const h = harness(t, []);
    const b = crypto.randomUUID(), expired = crypto.randomUUID();
    const ids = phase === "before read" ? [appendId, b] : [appendId, b, expired];
    const rows = (...rows: unknown[]) => ({ rows, rowCount: rows.length });
    const original = h.runtime.db.query;
    let assignments = 0, rereads = 0;
    t.mock.method(h.runtime.db, "query", async (sql: string, args: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM memoia.memory_operations")) return rows();
      if (sql.includes("a.generation") && sql.includes("b.external_id=$3")) {
        assert.match(sql, /error->>'code' AS error_code/);
        return rows(...ids.map((id) => ({
          id, status: id === appendId && phase === "before read" ? "failed" : "staged",
          error_code: id === appendId && phase === "before read" ? withdrawn.code : null,
          internal_id: "blob", source_id: source, generation: 1,
        })));
      }
      if (sql.startsWith("INSERT INTO memoia.memory_operations")) return rows({ id: "new" });
      if (sql.includes("SET fact_flush_id=$1")) { assignments++; return rows({ id: b }); }
      if (sql.includes("WHERE id=ANY($1::uuid[])")) {
        assert.match(sql, /error->>'code' AS error_code/);
        rereads++;
        return rows({ id: b, expired: false }, { id: expired, expired: true }, {
          id: appendId, expired: phase === "assignment race",
          error_code: phase === "assignment race" ? withdrawn.code : null,
        });
      }
      return original(sql, args);
    });
    await assert.rejects(h.api.flushBlob(scope.userId, source, {
      append_operation_ids: ids, idempotency_key: "new",
    }), {
      code: phase === "expired only" ? "expired_append_inputs" : "input_withdrawn",
      status: 409, retryable: false, outcome: "rejected",
      expiredAppendOperationIds: phase === "expired only" ? [expired] : undefined,
    });
    assert.equal(assignments, phase === "before read" ? 0 : 1);
    assert.equal(rereads, assignments);
    assert.equal(h.state.rejected, true);
    assert.equal(h.sent.mock.callCount(), 0);
    assert.deepEqual(h.wakeups, []);
  });
}

for (const phase of ["trimmed", "partly assigned", "occupied", "mixed owners", "unchanged"] as const) {
  test(`seal rechecks generation after deleting A from an A+B append (${phase})`, async (t) => {
    const h = harness(t, []);
    const other = crypto.randomUUID();
    const ids = phase === "partly assigned" || phase === "mixed owners" ? [appendId, other] : [appendId];
    const original = h.runtime.db.query;
    const rows = (...rows: unknown[]) => ({ rows, rowCount: rows.length });
    let assignments = 0, rereads = 0;
    let flush: unknown;
    t.mock.method(h.runtime.db, "query", async (sql: string, args: unknown[] = []) => {
      if (sql.startsWith("SELECT * FROM memoia.memory_operations")) return rows();
      if (sql.includes("a.generation") && sql.includes("b.external_id=$3"))
        return rows(...ids.map((id) => ({ id, generation: null, status: "staged", fact_flush_id: null,
          internal_id: "blob", source_id: source })));
      if (sql.startsWith("INSERT INTO memoia.memory_operations")) return rows({ id: args[0] });
      if (sql.includes("SET fact_flush_id=$1")) {
        assignments++;
        assert.match(sql, /a.generation IS NOT DISTINCT FROM picked.generation/);
        assert.deepEqual(args.slice(1), [ids, ids.map(() => null)]);
        flush = args[0];
        return phase === "partly assigned" ? rows({ id: other }) : rows();
      }
      if (sql.includes("WHERE id=ANY($1::uuid[])")) {
        rereads++;
        assert.match(sql, /generation/);
        assert.match(sql, /fact_flush_id/);
        assert.match(sql, /input_expires_at<=clock_timestamp\(\)/);
        return rows(...ids.map((id) => {
          const owner = id === other ? (phase === "partly assigned" ? flush : oldFlush)
            : phase === "occupied" ? oldFlush : null;
          return { id, expired: false, generation: id === other || phase === "unchanged" ? null : "1",
            status: owner ? "processing" : "staged", fact_flush_id: owner };
        }));
      }
      return original(sql, args);
    });
    const retryable = phase === "trimmed" || phase === "partly assigned";
    await assert.rejects(h.api.flushBlob(scope.userId, source, {
      append_operation_ids: ids, idempotency_key: "new",
    }), {
      code: retryable ? "write_conflict" : "invalid_fact_flush",
      status: 409, retryable, outcome: "rejected", expiredAppendOperationIds: undefined,
    });
    assert.equal(assignments, 1);
    assert.equal(rereads, 1);
    assert.equal(h.state.rejected, true);
    assert.equal(h.sent.mock.callCount(), 0);
    assert.deepEqual(h.wakeups, []);
  });
}

test("a revoked worker cannot start another extraction, maintenance or embedding attempt or commit old Facts", async (t) => {
  const h = harness(t);
  const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(oldFlush, oldOwner) };
  const budget = new SliceBudget(Date.now(), undefined);
  await assert.rejects(runFactAgent(runtime, scope, [{ message_id: "A", occurred_at: recorded, role: "user", content: "private" }],
    budget, null, async () => {}), TaskLeaseLost);
  const context = new MaintenanceContext(runtime, { ...scope, id: page, owner: "old", blobIds: [], changes: [] }, () => {});
  await context.prepare();
  await assert.rejects(runMaintenance(context), TaskLeaseLost);
  for (const provider of ["openai", "jina", "ollama"] as const)
    await assert.rejects(embeddings(runtime, scope.projectId, ["private"], "document", scope.userId,
      { ...await getConfig(runtime, scope.projectId), embedding_provider: provider }), TaskLeaseLost);
  await assert.rejects(commitFactFlush(runtime, scope, oldFlush, oldOwner, budget, [{
    id: "a", blob_id: "blob", maintenance_effort: null, prepared: { input_revision: "0", facts: [], vectors: [] },
  }]), TaskYield);
  assert.equal(h.state.rejected, true);
  assert.equal(h.sent.mock.callCount(), 0);
  assert.deepEqual(h.wakeups, []);
});

test("an independent tool read overlapping withdrawal is checked before it can be sent", async (t) => {
  const h = harness(t);
  h.state.oldLease = true;
  const context = new MaintenanceContext(h.runtime, { ...scope, id: page, owner: "active",
    initialVersion: "1", blobIds: [], changes: [] }, () => {});
  context.reads.facts.set(joint.id, "1");
  const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(page, activeOwner, (tx) => context.checkModelInput(tx)) };
  assert.ok(await h.runtime.db.transaction((tx) => context.checkModelInput(tx)));
  h.state.version++;
  assert.equal(await h.runtime.db.transaction((tx) => runtime.startModelRequest!(tx)), false);
  assert.equal(h.sent.mock.callCount(), 0);
});

test("a legacy maintenance read uses version zero before checking the lease", async (t) => {
  const h = harness(t);
  h.state.version = -1;
  h.state.oldLease = true;
  const context = new MaintenanceContext(h.runtime, { ...scope, id: fixed, owner: "active",
    initialVersion: "0", blobIds: [], changes: [] }, () => {});
  const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(fixed, activeOwner, (tx) => context.checkModelInput(tx)) };
  h.sent.mock.mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: Array(1536).fill(0.1) }] }));
  await embeddings(runtime, scope.projectId, ["independent"], "document", scope.userId);
  const [version] = h.find("SELECT version FROM memoia.memory_user_states");
  const [lease] = h.find("WITH legato_locked AS MATERIALIZED");
  assert.ok(version.inTx && lease.inTx && h.statements.indexOf(version) < h.statements.indexOf(lease));
  assert.equal(h.state.version, -1);
  assert.equal(h.sent.mock.callCount(), 1);
});

test("a staged removal cannot excuse a withdrawn profile at dispatch", async (t) => {
  const h = harness(t);
  const context = new MaintenanceContext(h.runtime, { ...scope, id: fixed, owner: "active",
    initialVersion: "1", blobIds: [], changes: [] }, () => {});
  context.reads.profiles.set("p", "1");
  context.staged.profiles.set("p", { id: "p", action: "remove" });
  await deleteMessages(h.runtime, scope, source, local);
  // Another batch read the profile before saving a checkpoint, so its lease survived.
  h.state.oldLease = true;
  const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(fixed, activeOwner, (tx) => context.checkModelInput(tx)) };
  await assert.rejects(embeddings(runtime, scope.projectId, ["private"], "document", scope.userId), TaskLeaseLost);
  assert.equal(h.sent.mock.callCount(), 0);
});

test("a withdrawal during a provider failure stops the next tier and the next vector batch", async (t) => {
  const h = harness(t);
  const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(oldFlush, oldOwner) };
  h.state.oldLease = true;
  const context = new MaintenanceContext(runtime, { ...scope, id: page, owner: "old", blobIds: [], changes: [] }, () => {});
  await context.prepare();
  h.sent.mock.mockImplementation(async () => {
    h.state.oldLease = false;
    return Response.json({ error: { message: "unavailable" } }, { status: 503 });
  });
  await assert.rejects(runMaintenance(context), TaskLeaseLost);
  assert.equal(h.sent.mock.callCount(), 1);
  h.state.oldLease = true;
  h.sent.mock.mockImplementation(async () => {
    h.state.oldLease = false;
    return Response.json({ data: [{ index: 0, embedding: Array(1536).fill(0.1) }] });
  });
  await assert.rejects(embeddings(runtime, scope.projectId, ["first", "second"], "document", scope.userId,
    { ...context.config, embedding_batch_size: 1 }), TaskLeaseLost);
  assert.equal(h.sent.mock.callCount(), 2);
});

for (const kind of ["fact", "maintenance"] as const) {
  for (const phase of ["before send", "after send", "fallback before send"] as const) {
    test(`${kind} Responses preserve lease loss and account only dispatched attempts: ${phase}`, async (t) => {
      const h = harness(t, []);
      h.state.oldLease = true;
      h.state.retracted = [{ id: appendId, fact_flush_id: oldFlush, empty: true }];
      const controller = new AbortController(), lost = new TaskLeaseLost();
      const budget = new SliceBudget(Date.now(), controller.signal);
      const selected = pause(), deliver = pause(), sent = pause();
      let checks = 0, calls = 0;
      const leased = startLeasedRequest(oldFlush, oldOwner);
      h.runtime.startModelRequest = async (tx) => {
        checks++;
        if ((phase === "before send" && checks === 1) || (phase === "fallback before send" && checks === 2)) {
          selected.resume();
          await deliver.waiting;
        }
        return leased(tx);
      };
      const observed: { request_sent: boolean; outcome: string }[] = [];
      for (const level of ["info", "error"] as const) t.mock.method(console, level, (line: string) => {
        const log = JSON.parse(line);
        if (log.event === "provider.call" && (log.kind === "fact_extraction" || log.kind === "agent_loop")) observed.push(log);
      });
      h.sent.mock.mockImplementation(async (_url, init) => {
        calls++;
        if (phase === "fallback before send") return Response.json({ error: { message: "unavailable" } }, { status: 503 });
        const signal = init?.signal;
        assert.ok(signal);
        sent.resume();
        return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      });
      const context = new MaintenanceContext(h.runtime, { ...scope, id: page, owner: "old", blobIds: [], changes: [] },
        () => budget.assertActive(), () => budget.assertCanStartWork(), budget.signal, () => budget.assertCanFinishRound());
      await context.prepare();
      const work = kind === "fact"
        ? runFactAgent(h.runtime, scope, [{ message_id: "A", occurred_at: recorded, role: "user", content: "private" }],
            budget, null, async () => {})
        : runMaintenance(context, { budget, referenceTime: { current_date: "2026-01-01", time_zone: "UTC", time_zone_source: "service_default" }, save: async () => {} });
      const stopped = assert.rejects(work, (error) => error === lost);
      await (phase === "after send" ? sent.waiting : selected.waiting);
      await deleteMessages(h.runtime, scope, source, local);
      controller.abort(lost);
      deliver.resume();
      await stopped;
      const expectedSent = phase === "before send" ? 0 : 1;
      assert.equal(calls, expectedSent);
      const usage = h.find("INSERT INTO memoia.usage_events").filter((item) => ["fact_extraction", "agent_loop"].includes(JSON.parse(item.args[3]).kind));
      const unknown = h.find("INSERT INTO memoia.usage_counters").filter((item) => item.args[1].includes("llm_usage_unknown"));
      assert.equal(usage.length, expectedSent);
      assert.equal(unknown.length, expectedSent);
      assert.deepEqual(observed.map(({ request_sent }) => request_sent), phase === "fallback before send" ? [true, false] : [expectedSent === 1]);
      assert.equal(observed.at(-1)?.outcome, "aborted");
      // A fresh lease can process surviving input without inheriting the old attempt's sent state.
      h.state.oldLease = true;
      h.runtime.startModelRequest = startLeasedRequest(oldFlush, { leaseId: "fresh", runAttempt: 1 });
      const fresh = new SliceBudget(Date.now(), new AbortController().signal);
      h.sent.mock.mockImplementation(async () => kind === "fact" ? Response.json({
        id: "resp_survivor", status: "completed", model: "gpt-6.1-terra",
        output: [{ id: "fc_survivor", call_id: "call_survivor", type: "function_call", status: "completed",
          name: "finish_facts", arguments: JSON.stringify({ candidate: { messages: [{ message_id: "B", facts: [] }] } }) }],
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      }) : Response.json({
        id: "resp_survivor", status: "completed", model: "gpt-6-luna",
        output: [{ type: "message", id: "msg_survivor", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "Done", annotations: [] }] }],
        usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      }));
      if (kind === "fact") {
        assert.deepEqual(await runFactAgent(h.runtime, scope, [{ message_id: "B", occurred_at: recorded,
          role: "user", content: "surviving" }], fresh, null, async () => {}), []);
      } else {
        const recovered = new MaintenanceContext(h.runtime, { ...scope, id: page, owner: "fresh", blobIds: [], changes: [] },
          () => fresh.assertActive(), () => fresh.assertCanStartWork(), fresh.signal, () => fresh.assertCanFinishRound());
        await recovered.prepare();
        await runMaintenance(recovered, { budget: fresh,
          referenceTime: { current_date: "2026-01-01", time_zone: "UTC", time_zone_source: "service_default" }, save: async () => {} });
      }
      assert.equal(h.sent.mock.callCount(), expectedSent + 1);
      assert.equal(h.find("INSERT INTO memoia.usage_events").filter((item) => ["fact_extraction", "agent_loop"].includes(JSON.parse(item.args[3]).kind)).length, expectedSent + 1);
      assert.equal(h.find("INSERT INTO memoia.usage_counters").filter((item) => item.args[1].includes("llm_usage_unknown")).length, expectedSent);
    });
  }
}

for (const provider of ["jina", "ollama"] as const) {
  for (const phase of ["before send", "after send"] as const) {
  test(`${provider} search timeout ${phase} reports timeout rather than cancellation`, async (t) => {
    const h = harness(t);
    h.runtime.deadline = Infinity;
    h.runtime.env.MEMOIA_CONFIG = JSON.stringify({ embedding_provider: provider });
    const timer = new AbortController(), selected = pause(), deliver = pause(), sent = pause();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 8000 ? timer.signal : timeout(ms));
    const query = h.runtime.db.query;
    t.mock.method(h.runtime.db, "query", async (sql: string, args: unknown[] = []) => {
      if (sql.startsWith("SELECT 1 FROM memoia.users WHERE project_id=")) return { rows: [{}], rowCount: 1 };
      if (sql.includes("websearch_to_tsquery")) return { rows: [], rowCount: 0 };
      return query(sql, args);
    });
    const observed: { request_sent: boolean; outcome: string }[] = [];
    t.mock.method(console, "error", (line: string) => {
      const log = JSON.parse(line);
      if (log.event === "provider.call" && log.kind === "embedding") observed.push(log);
    });
    h.runtime.startModelRequest = async () => {
      if (phase === "before send") { selected.resume(); await deliver.waiting; }
      return true;
    };
    h.sent.mock.mockImplementation(async (_url, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      sent.resume();
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const running = search(h.runtime, scope, { query: "offline" }, true);
    await (phase === "before send" ? selected.waiting : sent.waiting);
    timer.abort(new DOMException("search deadline", "TimeoutError"));
    deliver.resume();
    assert.deepEqual(await running, { facts: [], events: [], profiles: [] });
    assert.equal(h.sent.mock.callCount(), phase === "before send" ? 0 : 1);
    assert.equal(h.find("INSERT INTO memoia.usage_events").length, phase === "before send" ? 0 : 1);
    assert.deepEqual(observed.map(({ request_sent, outcome }) => ({ request_sent, outcome })),
      [{ request_sent: phase === "after send", outcome: "timeout" }]);
  });
  }
}

for (const kind of ["fact", "maintenance"] as const) {
  test(`${kind} unsent local Responses timeout keeps the existing recovery policy`, async (t) => {
    const h = harness(t, []);
    h.state.oldLease = true;
    const controller = new AbortController(), timer = new AbortController();
    const budget = new SliceBudget(Date.now(), controller.signal);
    const selected = pause(), deliver = pause();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let used = false, checks = 0;
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      if (!used && ms > 60_000) { used = true; return timer.signal; }
      return timeout(ms);
    });
    h.runtime.startModelRequest = async () => {
      if (++checks === 1) { selected.resume(); await deliver.waiting; }
      return true;
    };
    const observed: { request_sent: boolean; outcome: string }[] = [];
    for (const level of ["info", "error"] as const) t.mock.method(console, level, (line: string) => {
      const log = JSON.parse(line);
      if (log.event === "provider.call" && (log.kind === "fact_extraction" || log.kind === "agent_loop")) observed.push(log);
    });
    h.sent.mock.mockImplementation(async () => Response.json({
      id: "resp_after_timeout", status: "completed", model: "gpt-6-luna",
      output: [{ type: "message", id: "msg", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Done", annotations: [] }] }],
      usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
    }));
    const context = new MaintenanceContext(h.runtime, { ...scope, id: page, owner: "old", blobIds: [], changes: [] },
      () => budget.assertActive(), () => budget.assertCanStartWork(), budget.signal, () => budget.assertCanFinishRound());
    await context.prepare();
    const work = kind === "fact" ? runFactAgent(h.runtime, scope,
      [{ message_id: "A", occurred_at: recorded, role: "user", content: "private" }], budget, null, async () => {})
      : runMaintenance(context, { budget, referenceTime: { current_date: "2026-01-01", time_zone: "UTC", time_zone_source: "service_default" }, save: async () => {} });
    const result = kind === "fact" ? assert.rejects(work, { code: "fact_model_unavailable", retryable: true }) : work;
    await selected.waiting;
    timer.abort(new DOMException("deadline", "TimeoutError"));
    deliver.resume();
    await result;
    const expectedSent = kind === "fact" ? 0 : 1;
    assert.equal(h.sent.mock.callCount(), expectedSent);
    assert.equal(h.find("INSERT INTO memoia.usage_events").filter((item) => ["fact_extraction", "agent_loop"].includes(JSON.parse(item.args[3]).kind)).length, expectedSent);
    assert.deepEqual(observed.map(({ request_sent, outcome }) => ({ request_sent, outcome })), kind === "fact"
      ? [{ request_sent: false, outcome: "timeout" }]
      : [{ request_sent: false, outcome: "timeout" }, { request_sent: true, outcome: "ok" }]);
  });
}

function pause() {
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => { resume = resolve; });
  return { waiting, resume };
}

test("vector transport starts only after the checked-out connection is released", async (t) => {
  const h = harness(t);
  h.state.oldLease = true;
  let checkedOut = false;
  const original = h.runtime.db.transaction.bind(h.runtime.db);
  t.mock.method(h.runtime.db, "transaction", async (work: Parameters<typeof original>[0]) => {
    checkedOut = true;
    try { return await original(work); } finally { checkedOut = false; }
  });
  const observed: boolean[] = [];
  h.sent.mock.mockImplementation(async () => {
    observed.push(checkedOut);
    return Response.json({ data: [{ index: 0, embedding: Array(1536).fill(0.1) }] });
  });
  const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(oldFlush, oldOwner) };
  await embeddings(runtime, scope.projectId, ["private"], "document", scope.userId);
  assert.deepEqual(observed, [false]);
});

for (const outcome of ["success", "failure"] as const) {
  test(`transport waits for connection release and ${outcome === "failure" ? "does not send when release fails" : "sends after release"}`, async (t) => {
    const h = harness(t);
    h.state.oldLease = true;
    const checked = pause(), release = pause();
    const original = h.runtime.db.transaction.bind(h.runtime.db);
    const failure = new Error("release failed");
    t.mock.method(h.runtime.db, "transaction", async (work: Parameters<typeof original>[0]) => {
      const result = await original(work);
      checked.resume();
      await release.waiting;
      if (outcome === "failure") throw failure;
      return result;
    });
    h.sent.mock.mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: Array(1536).fill(0.1) }] }));
    const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(oldFlush, oldOwner) };
    const request = embeddings(runtime, scope.projectId, ["private"], "document", scope.userId);
    const finished = outcome === "failure" ? assert.rejects(request, failure) : request;
    await checked.waiting;
    assert.equal(h.sent.mock.callCount(), 0);
    release.resume();
    await finished;
    assert.equal(h.sent.mock.callCount(), outcome === "success" ? 1 : 0);
  });
}

test("withdrawal after the final check allows that attempt and blocks its retry", async (t) => {
  const h = harness(t);
  h.state.oldLease = true;
  const original = h.runtime.db.transaction.bind(h.runtime.db);
  let checks = 0;
  t.mock.method(h.runtime.db, "transaction", async (work: Parameters<typeof original>[0]) => {
    const result = await original(work);
    if (++checks === 1) h.state.oldLease = false;
    return result;
  });
  h.sent.mock.mockImplementation(async () => Response.json({ error: { message: "unavailable" } },
    { status: 503, headers: { "retry-after-ms": "0" } }));
  const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(oldFlush, oldOwner) };
  const config = { ...await getConfig(runtime, scope.projectId), embedding_provider: "openai" as const };
  await assert.rejects(embeddings(runtime, scope.projectId, ["private"], "document", scope.userId, config), TaskLeaseLost);
  assert.equal(h.sent.mock.callCount(), 1);
  assert.equal(checks, 1);
  assert.equal(h.find("WITH legato_locked AS MATERIALIZED").length, 2);
});

for (const provider of ["openai", "jina", "ollama"] as const) {
  test(`dispatch timing and unsent telemetry for ${provider}`, async (t) => {
    const h = harness(t);
    const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(oldFlush, oldOwner) };
    const config = { ...await getConfig(runtime, scope.projectId), embedding_provider: provider };
    const send = () => embeddings(runtime, scope.projectId, ["private"], "document", scope.userId, config);
    const attempts: boolean[] = [];
    t.mock.method(console, "error", (line: string) => {
      const log = JSON.parse(line);
      if (log.event === "provider.call" && log.request_sent !== undefined) attempts.push(log.request_sent);
    });
    const measure = ScanBudget.prototype.measureUtf8;
    let lockedScans = 0, scans = 0;
    t.mock.method(ScanBudget.prototype, "measureUtf8", function (this: ScanBudget, value: unknown) {
      scans++;
      if (h.state.inTx) lockedScans++;
      return measure.call(this, value);
    });
    await assert.rejects(send(), TaskLeaseLost);
    assert.equal(h.sent.mock.callCount(), 0);
    h.state.oldLease = true;
    h.sent.mock.mockImplementation(() => { throw new Error("synchronous handoff rejected"); });
    await assert.rejects(send());
    h.sent.mock.mockImplementation(async () => new Response(null, { status: 400 }));
    await assert.rejects(send());
    assert.equal(h.sent.mock.callCount(), 2);
    assert.deepEqual(attempts, [false, false, true]);
    assert.ok(scans > 0);
    assert.equal(lockedScans, 0);
  });
}

test("an abort during the final SQL check never starts the vector request", async (t) => {
  const h = harness(t);
  const controller = new AbortController();
  h.state.oldLease = true;
  h.runtime.signal = controller.signal;
  const leased = startLeasedRequest(oldFlush, oldOwner);
  h.runtime.startModelRequest = async (tx) => {
    const valid = await leased(tx);
    controller.abort();
    return valid;
  };
  await assert.rejects(embeddings(h.runtime, scope.projectId, ["private"], "document", scope.userId));
  assert.ok(controller.signal.aborted);
  assert.equal(h.sent.mock.callCount(), 0);
});

test("maintenance search timing out inside the OpenAI final check records no unsent usage", async (t) => {
  const h = harness(t);
  h.runtime.deadline = Infinity;
  h.runtime.env.MEMOIA_CONFIG = JSON.stringify({ embedding_provider: "openai" });
  const timer = new AbortController(), selected = pause(), deliver = pause();
  const observed: { request_sent: boolean; outcome: string }[] = [];
  t.mock.method(console, "error", (line: string) => {
    const log = JSON.parse(line);
    if (log.event === "provider.call" && log.kind === "embedding") observed.push(log);
  });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 8000 ? timer.signal : timeout(ms));
  const query = h.runtime.db.query;
  t.mock.method(h.runtime.db, "query", async (sql: string, args: unknown[] = []) => {
    if (sql.startsWith("SELECT 1 FROM memoia.users WHERE project_id=")) return { rows: [{}], rowCount: 1 };
    if (sql.includes("websearch_to_tsquery")) return { rows: [], rowCount: 0 };
    return query(sql, args);
  });
  h.runtime.startModelRequest = async () => { selected.resume(); await deliver.waiting; return true; };
  const running = search(h.runtime, scope, { query: "offline" }, true);
  await selected.waiting;
  timer.abort(new DOMException("search deadline", "TimeoutError"));
  deliver.resume();
  assert.deepEqual(await running, { facts: [], events: [], profiles: [] });
  assert.equal(h.sent.mock.callCount(), 0);
  assert.equal(h.find("INSERT INTO memoia.usage_events").length, 0);
  assert.deepEqual(observed.map(({ request_sent, outcome }) => ({ request_sent, outcome })),
    [{ request_sent: false, outcome: "timeout" }]);
});

test("a local direct-vector timeout during final check is retryable and not metered", async (t) => {
  const h = harness(t);
  h.runtime.deadline = Infinity;
  const timer = new AbortController();
  const observed: { request_sent: boolean; outcome: string }[] = [];
  t.mock.method(console, "error", (line: string) => {
    const log = JSON.parse(line);
    if (log.event === "provider.call" && log.kind === "embedding") observed.push(log);
  });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 10_000 ? timer.signal : timeout(ms));
  h.runtime.startModelRequest = async () => {
    timer.abort(new DOMException("vector deadline", "TimeoutError"));
    return true;
  };
  await assert.rejects(embeddings(h.runtime, scope.projectId, ["private"], "document", scope.userId),
    { code: "embedding_unavailable", retryable: true });
  assert.equal(h.sent.mock.callCount(), 0);
  assert.equal(h.find("INSERT INTO memoia.usage_events").length, 0);
  assert.deepEqual(observed.map(({ request_sent, outcome }) => ({ request_sent, outcome })),
    [{ request_sent: false, outcome: "timeout" }]);
});

test("OpenAI SDK local timeout during final check is retryable and not metered", async (t) => {
  const h = harness(t);
  h.runtime.deadline = Infinity;
  h.runtime.env.MEMOIA_CONFIG = JSON.stringify({ embedding_provider: "openai" });
  const selected = pause(), deliver = pause();
  const observed: { request_sent: boolean; outcome: string }[] = [];
  t.mock.method(console, "error", (line: string) => {
    const log = JSON.parse(line);
    if (log.event === "provider.call" && log.kind === "embedding") observed.push(log);
  });
  const schedule = globalThis.setTimeout;
  let fire: (() => void) | undefined;
  t.mock.method(globalThis, "setTimeout", ((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (ms !== 10_000) return schedule(callback, ms, ...args);
    const handle = schedule(() => {}, ms);
    clearTimeout(handle);
    fire = () => callback(...args);
    return handle;
  }) as typeof setTimeout);
  const query = h.runtime.db.query;
  t.mock.method(h.runtime.db, "query", async (sql: string, args: unknown[] = []) => {
    if (sql.startsWith("SELECT 1 FROM memoia.users WHERE project_id=")) return { rows: [{}], rowCount: 1 };
    return query(sql, args);
  });
  h.runtime.startModelRequest = async () => { selected.resume(); await deliver.waiting; return true; };
  const request = embeddings(h.runtime, scope.projectId, ["private"], "query", scope.userId);
  const stopped = assert.rejects(request, { code: "embedding_unavailable", retryable: true });
  await selected.waiting;
  assert.ok(fire);
  fire();
  deliver.resume();
  await stopped;
  assert.equal(h.sent.mock.callCount(), 0);
  assert.equal(h.find("INSERT INTO memoia.usage_events").length, 0);
  assert.deepEqual(observed.map(({ request_sent, outcome }) => ({ request_sent, outcome })),
    [{ request_sent: false, outcome: "timeout" }]);
});

for (const provider of ["openai", "jina"] as const) {
  test(`${provider} sent-vector timeout is retryable and records the one physical attempt`, async (t) => {
    const h = harness(t);
    h.runtime.deadline = provider === "openai" ? Date.now() + 60_000 : Infinity;
    h.runtime.env.MEMOIA_CONFIG = JSON.stringify({ embedding_provider: provider });
    const timer = new AbortController(), sent = pause();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms: number) =>
      (provider === "jina" ? ms === 10_000 : ms > 50_000 && ms <= 60_000) ? timer.signal : timeout(ms));
    const observed: { request_sent: boolean; outcome: string }[] = [];
    t.mock.method(console, "error", (line: string) => {
      const log = JSON.parse(line);
      if (log.event === "provider.call" && log.kind === "embedding") observed.push(log);
    });
    h.sent.mock.mockImplementation(async (_url, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      sent.resume();
      return new Promise<Response>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const request = embeddings(h.runtime, scope.projectId, ["private"], "document", scope.userId);
    const stopped = assert.rejects(request, { code: "embedding_unavailable", retryable: true });
    await sent.waiting;
    timer.abort(new DOMException("vector deadline", "TimeoutError"));
    await stopped;
    assert.equal(h.sent.mock.callCount(), 1);
    assert.equal(h.find("INSERT INTO memoia.usage_events").length, 1);
    assert.deepEqual(observed.map(({ request_sent, outcome }) => ({ request_sent, outcome })),
      [{ request_sent: true, outcome: "timeout" }]);
  });
}

test("OpenAI retry counts its sent 503 but not the following timed-out unsent attempt", async (t) => {
  const h = harness(t);
  h.runtime.deadline = Infinity;
  h.runtime.env.MEMOIA_CONFIG = JSON.stringify({ embedding_provider: "openai" });
  const controller = new AbortController();
  h.runtime.signal = controller.signal;
  let checks = 0;
  h.runtime.startModelRequest = async () => {
    if (++checks === 2) controller.abort(new DOMException("deadline", "TimeoutError"));
    return true;
  };
  const observed: { request_sent: boolean; outcome: string }[] = [];
  t.mock.method(console, "error", (line: string) => {
    const log = JSON.parse(line);
    if (log.event === "provider.call" && log.kind === "embedding") observed.push(log);
  });
  h.sent.mock.mockImplementation(async () => Response.json({ error: { message: "unavailable" } },
    { status: 503, headers: { "retry-after-ms": "0" } }));
  await assert.rejects(embeddings(h.runtime, scope.projectId, ["private"], "document", scope.userId),
    { code: "embedding_unavailable", retryable: true });
  assert.equal(checks, 2);
  assert.equal(h.sent.mock.callCount(), 1);
  assert.equal(h.find("INSERT INTO memoia.usage_events").length, 1);
  assert.deepEqual(observed.map(({ request_sent, outcome }) => ({ request_sent, outcome })), [
    { request_sent: true, outcome: "http_error" }, { request_sent: false, outcome: "timeout" },
  ]);
});

for (const provider of ["openai", "jina", "ollama"] as const) {
  for (const phase of ["before send", "after send"] as const) {
    test(`${provider} preserves task cancellation ${phase}`, async (t) => {
      const h = harness(t);
      h.runtime.deadline = Infinity;
      h.runtime.env.MEMOIA_CONFIG = JSON.stringify({ embedding_provider: provider });
      const controller = new AbortController(), sent = pause();
      const lost = new TaskLeaseLost();
      const observed: { request_sent: boolean; outcome: string }[] = [];
      t.mock.method(console, "error", (line: string) => {
        const log = JSON.parse(line);
        if (log.event === "provider.call" && log.kind === "embedding") observed.push(log);
      });
      h.runtime.signal = controller.signal;
      h.runtime.startModelRequest = async () => {
        if (phase === "before send") controller.abort(lost);
        return true;
      };
      h.sent.mock.mockImplementation(async (_url, init) => {
        const signal = init?.signal;
        assert.ok(signal);
        sent.resume();
        return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      });
      const request = embeddings(h.runtime, scope.projectId, ["private"], "document", scope.userId);
      const stopped = assert.rejects(request, (error) => error === lost);
      if (phase === "after send") { await sent.waiting; controller.abort(lost); }
      await stopped;
      assert.equal(h.sent.mock.callCount(), phase === "before send" ? 0 : 1);
      assert.equal(h.find("INSERT INTO memoia.usage_events").length, phase === "before send" ? 0 : 1);
      assert.deepEqual(observed.map(({ request_sent, outcome }) => ({ request_sent, outcome })),
        [{ request_sent: phase === "after send", outcome: "aborted" }]);
    });
  }
}

test("a delayed positive lease reply cannot dispatch after its transaction timed out", async (t) => {
  const h = harness(t);
  h.state.oldLease = true;
  h.state.retracted = [{ id: appendId, fact_flush_id: oldFlush, empty: true }];
  const selected = pause(), deliver = pause(), expired = pause(), finished = pause();
  const original = h.runtime.db.transaction;
  const deadline = new Error("Database deadline");
  t.mock.method(h.runtime.db, "transaction", async (work: Parameters<typeof original>[0]) => {
    const pending = work({ async query<T extends QueryResultRow>(sql: string, args?: unknown[]) {
      const result = await h.runtime.db.query<T>(sql, args);
      assert.equal(result.rowCount, 1);
      assert.match(sql, /queue_tasks/);
      selected.resume();
      await deliver.waiting;
      return result;
    } }).finally(finished.resume);
    return Promise.race([pending, expired.waiting.then(() => { throw deadline; })]);
  });
  const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(oldFlush, oldOwner) };
  const stopped = assert.rejects(embeddings(runtime, scope.projectId, ["private"], "document", scope.userId), deadline);
  await selected.waiting;
  expired.resume();
  await stopped;
  h.runtime.db.transaction = original;
  await deleteMessages(h.runtime, scope, source, local);
  deliver.resume();
  await finished.waiting;
  assert.equal(h.sent.mock.callCount(), 0);
});

function pauseSDK(t: TestContext) {
  const entered = pause(), release = pause();
  const sdk = OpenAI.prototype as unknown as { prepareRequest: () => Promise<void> };
  t.mock.method(sdk, "prepareRequest", async () => {
    entered.resume();
    await release.waiting;
  });
  return { preparing: entered.waiting, resume: release.resume };
}

// Keep pure runFactAgent retry/fallback tests; sealedRange legacy Queue consumer tests were removed.
for (const failure of [408, 429, 500, 502, 503, 504, "connection", "timeout", "retry-after", "no Flex retry"] as const) {
  test(`Fact retries a sent Flex request with the same input and a fresh check: ${failure}`, async (t) => {
    const h = harness(t, []);
    const check = t.mock.fn(async () => true);
    const timer = new AbortController();
    if (failure === "timeout") {
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      t.mock.method(AbortSignal, "timeout", (ms: number) =>
        ms === 600_000 && !timer.signal.aborted ? timer.signal : timeout(ms));
    }
    const requests: Array<{ service_tier: string; input: unknown }> = [];
    h.sent.mock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      if (body.service_tier === "flex") {
        if (failure === "connection")
          throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
        if (failure === "timeout") {
          timer.abort(new DOMException("deadline", "TimeoutError"));
          throw init?.signal?.reason;
        }
        if (failure === "no Flex retry")
          return Response.json({ error: { message: "busy" } },
            { status: 503, headers: { "x-should-retry": "False", "retry-after": "0.001" } });
        return Response.json({ error: { message: "busy" } }, failure === "retry-after"
          ? { status: 503, headers: { "retry-after": "0.001" } } : { status: failure });
      }
      return Response.json({
        id: "resp_done", status: "completed", model: "gpt-6.1-terra",
        output: [{ type: "function_call", id: "fc", call_id: "c", status: "completed", name: "finish_facts",
          arguments: JSON.stringify({ candidate: { messages: [{ message_id: "A", facts: [] }] } }) }],
      });
    });
    const result = await runFactAgent({ ...h.runtime, checkModelRequest: check }, scope,
      [{ message_id: "A", occurred_at: recorded, role: "user", content: "test" }],
      new SliceBudget(Date.now(), undefined), null, async () => {});
    assert.deepEqual(result, []);
    assert.deepEqual(requests.map((r) => r.service_tier),
      failure === "retry-after" ? ["flex", "flex", "default"] : ["flex", "default"]);
    for (const request of requests) assert.deepEqual(request.input, requests[0].input);
    assert.equal(check.mock.callCount(), requests.length);
    assert.equal(h.find("INSERT INTO memoia.usage_events").length, requests.length);
  });
}

test("canceling a sent Fact request while metering its 502 prevents fallback", async (t) => {
  const h = harness(t, []);
  const controller = new AbortController(), reason = new Error("canceled");
  const query = h.runtime.db.query;
  t.mock.method(h.runtime.db, "query", async (sql: string, args: unknown[]) => {
    if (sql.includes("INSERT INTO memoia.usage_events")) controller.abort(reason);
    return query(sql, args);
  });
  h.sent.mock.mockImplementation(async () => Response.json({ error: { message: "busy" } }, { status: 502 }));
  await assert.rejects(runFactAgent({ ...h.runtime, signal: controller.signal }, scope,
    [{ message_id: "A", occurred_at: recorded, role: "user", content: "test" }],
    new SliceBudget(Date.now(), undefined), null, async () => {}), (error) => error === reason);
  assert.equal(h.sent.mock.callCount(), 1);
  assert.equal(h.find("INSERT INTO memoia.usage_events").length, 1);
});

for (const scenario of ["veto Standard", "Standard outage", "out of time", "auth", "quota"] as const) {
  test(`Fact stops the current round without extra paid attempts: ${scenario}`, async (t) => {
    const h = harness(t, []);
    let now = Date.now();
    const budget = new SliceBudget(now, undefined, () => now, undefined, undefined, true);
    const tiers: string[] = [];
    h.sent.mock.mockImplementation(async (_url, init) => {
      const tier = JSON.parse(String(init?.body)).service_tier;
      tiers.push(tier);
      if (scenario === "out of time" || (scenario === "veto Standard" && tier === "default"))
        now = budget.softDeadlineAt;
      if (scenario === "quota") return Response.json({ error: { code: "insufficient_quota" } }, { status: 429 });
      if (scenario === "auth") return Response.json({ error: { code: "invalid_api_key" } }, { status: 401 });
      if (scenario === "veto Standard" && tier === "default")
        return Response.json({ error: { message: "stop" } },
          { status: 503, headers: { "x-should-retry": "False", "retry-after": "0.001" } });
      return Response.json({ error: { message: "busy" } }, { status: 502 });
    });
    const request = runFactAgent(h.runtime, scope,
      [{ message_id: "A", occurred_at: recorded, role: "user", content: "test" }], budget, null, async () => {});
    if (scenario === "out of time") await assert.rejects(request, TaskYield);
    else await assert.rejects(request, {
      code: scenario === "auth" ? "model_configuration_rejected"
        : scenario === "quota" ? "fact_provider_quota_exhausted" : "fact_model_unavailable",
      retryable: scenario !== "auth",
    });
    assert.deepEqual(tiers, scenario === "veto Standard" || scenario === "Standard outage" ? ["flex", "default"] : ["flex"]);
    assert.equal(h.find("INSERT INTO memoia.usage_events").length, tiers.length);
  });
}

for (const kind of ["fact", "maintenance", "embedding"] as const) {
  test(`withdrawal while SDK prepares ${kind} stops the actual transport`, async (t) => {
    const h = harness(t);
    h.state.oldLease = true;
    h.state.retracted = [{ id: appendId, fact_flush_id: oldFlush, empty: false }];
    const sdk = pauseSDK(t);
    const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(oldFlush, oldOwner) };
    const context = new MaintenanceContext(runtime, {
      ...scope, id: page, owner: "revoked", initialVersion: "1", blobIds: [], changes: [],
    }, () => {});
    await context.prepare();
    if (kind === "maintenance")
      runtime.startModelRequest = startLeasedRequest(page, revokedOwner, (tx) => context.checkModelInput(tx));
    const work = kind === "fact"
      ? runFactAgent(runtime, scope, [{ message_id: "A", occurred_at: recorded, role: "user", content: "private" }],
          new SliceBudget(Date.now(), undefined), null, async () => {})
      : kind === "maintenance" ? runMaintenance(context)
      : embeddings(runtime, scope.projectId, ["private"], "document", scope.userId,
          { ...context.config, embedding_provider: "openai" });
    const stopped = assert.rejects(work, TaskLeaseLost);
    await sdk.preparing;
    assert.equal(h.state.inTx, false);
    assert.equal(h.find("WITH legato_locked AS MATERIALIZED").length, 0);
    assert.equal((await deleteMessages(h.runtime, scope, source, local)).status, "completed");
    sdk.resume();
    await stopped;
    const [check] = h.find("WITH legato_locked AS MATERIALIZED");
    assert.ok(check.inTx);
    assert.equal(h.sent.mock.callCount(), 0);
    assert.deepEqual(h.wakeups, []);
  });
}

test("direct Cloudflare runtime sends after releasing the lease check and stops on revocation", async (t) => {
  const h = harness(t);
  h.state.oldLease = true;
  h.state.retracted = [{ id: appendId, fact_flush_id: oldFlush, empty: false }];
  t.mock.method(pg, "Pool", class { on() {} });
  const directFetch = t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(request.url, "https://api.openai.com/v1/embeddings");
    assert.equal(h.state.inTx, false);
    assert.deepEqual((await request.json() as { input: string[] }).input, ["private"]);
    return Response.json({ data: [{ index: 0, embedding: Array(1536).fill(0.1) }] });
  });
  const runtime = createCloudflareRuntime({
    HYPERDRIVE: { connectionString: "offline" }, OPENAI_API_KEY: "offline",
  });
  assert.equal(runtime.modelFetch, undefined);
  runtime.db = h.runtime.db;
  runtime.startModelRequest = startLeasedRequest(oldFlush, oldOwner);
  const send = () => embeddings(runtime, scope.projectId, ["private"], "document", scope.userId);
  await send();
  await deleteMessages(h.runtime, scope, source, local);
  await assert.rejects(send(), TaskLeaseLost);
  assert.equal(directFetch.mock.callCount(), 1);
  assert.equal(h.sent.mock.callCount(), 0);
});

test("a same-key model-free receipt wins while a true request is preparing its vector", async (t) => {
  const h = harness(t);
  h.runtime.env.MEMOIA_CONFIG = JSON.stringify({ embedding_provider: "openai" });
  const sdk = pauseSDK(t);
  const earlier = deleteMessages(h.runtime, scope, source, { ...deletion, allow_model_calls: true });
  await sdk.preparing;
  const receipt = await deleteMessages(h.runtime, scope, source, local);
  sdk.resume();
  assert.deepEqual(await earlier, receipt);
  assert.equal(h.find("INSERT INTO memoia.memory_operations AS old").length, 1);
  assert.equal(h.sent.mock.callCount(), 0);
  assert.deepEqual(h.wakeups, []);
});

test("deletion can commit before an already dispatched vector returns and prevents its retry", async (t) => {
  const h = harness(t);
  h.runtime.env.MEMOIA_CONFIG = JSON.stringify({ embedding_provider: "openai" });
  const handedOff = pause(), respond = pause();
  h.sent.mock.mockImplementation(async () => {
    assert.equal(h.state.inTx, false);
    assert.ok(h.find("FROM memoia.memory_sources").length);
    handedOff.resume();
    await respond.waiting;
    return Response.json({ error: { message: "unavailable" } }, { status: 503, headers: { "retry-after-ms": "0" } });
  });
  const earlier = deleteMessages(h.runtime, scope, source, deletion);
  await handedOff.waiting;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.state.inTx, false);
  const receipt = await deleteMessages(h.runtime, scope, source, local);
  respond.resume();
  assert.deepEqual(await earlier, receipt);
  assert.equal(h.sent.mock.callCount(), 1);
  assert.equal(h.find("SELECT 1 FROM memoia.memory_sources").filter((s) => !s.sql.includes("FOR ")).length, 2);
  assert.deepEqual(h.wakeups, []);
});

test("a terminal provider error after a same-key withdrawal returns the winning receipt", async (t) => {
  const h = harness(t);
  const handedOff = pause(), respond = pause();
  h.sent.mock.mockImplementation(async () => {
    handedOff.resume();
    await respond.waiting;
    return new Response(null, { status: 403 });
  });
  const earlier = deleteMessages(h.runtime, scope, source, deletion);
  await handedOff.waiting;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const receipt = await deleteMessages(h.runtime, scope, source, local);
  respond.resume();
  assert.deepEqual(await earlier, receipt);
  assert.equal(h.sent.mock.callCount(), 1);
  assert.deepEqual(h.wakeups, []);
});

test("a dispatched extraction releases the lease row before a 503 and cannot send its fallback", async (t) => {
  const h = harness(t);
  h.state.oldLease = true;
  h.state.retracted = [{ id: appendId, fact_flush_id: oldFlush, empty: true }];
  const runtime = { ...h.runtime, startModelRequest: startLeasedRequest(oldFlush, oldOwner) };
  const handedOff = pause(), respond = pause();
  h.sent.mock.mockImplementation(async () => {
    assert.equal(h.state.inTx, false);
    assert.match(h.statements.at(-1)!.sql, /queue_tasks/);
    handedOff.resume();
    await respond.waiting;
    return Response.json({ error: { message: "unavailable" } }, { status: 503 });
  });
  const stopped = assert.rejects(runFactAgent(runtime, scope, [
    { message_id: "A", occurred_at: recorded, role: "user", content: "private" },
  ], new SliceBudget(Date.now(), undefined), null, async () => {}), TaskLeaseLost);
  await handedOff.waiting;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.state.inTx, false);
  await deleteMessages(h.runtime, scope, source, local);
  respond.resume();
  await stopped;
  assert.equal(h.find("WITH legato_locked AS MATERIALIZED").length, 2);
  assert.equal(h.sent.mock.callCount(), 1);
});

test("permanent forgetting still wins over a later local withdrawal", async (t) => {
  const h = harness(t, []);
  await forgetUser(h.runtime, scope);
  await assert.rejects(deleteMessages(h.runtime, scope, source, local), { code: "user_forgotten" });
  assert.equal(h.state.receipt, null);
  assert.equal(h.sent.mock.callCount(), 0);
});
