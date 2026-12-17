import { test } from "node:test";
import assert from "node:assert/strict";
import { SliceBudget } from "@jianify/legato";
import pg from "pg";
import { Database } from "../src/db.js";
import { withAppTrace } from "../src/app-trace.js";
import { stageImport, commitFactFlush, deleteMessages } from "../src/facts.js";
import { flushBlob, retryFactFlush } from "../src/fact-flush.js";
import { createUser } from "../src/management.js";
import { claimTask, maintenanceTasks } from "../src/maintenance-task.js";
import { flush as flushMaintenance, MaintenanceContext } from "../src/maintenance.js";
import { purgeExpiredTraceSources, recoverFactTrace, recoverMaintenanceTrace } from "../src/trace-store.js";
import { findInboundTraceEvidence, findTraceEvidence, projectTraceTimeline } from "../src/trace-query.js";
import { createApp } from "../src/http.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "../src/index.js";
import type { Runtime } from "../src/runtime.js";
const evidenceDirectory = process.env.MEMOIA_TRACE_EVIDENCE_DIR ?? mkdtempSync(join(tmpdir(), "memoia306-evidence-"));
const evidenceFile = (name: string) => join(evidenceDirectory, name);

test("real transactions bind actual A+B to X and only B to Y before notification", async () => {
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
  const queryCounts: number[] = [];
  let processedOwners: Array<{ append_id: string; message_id: string }> = [];
  let failTrace = false;
  const originalTransaction = db.transaction.bind(db);
  db.transaction = (async (work: any, options: any) => {
    let count = 0;
    try { return await originalTransaction((tx) => work({ ...tx, query: async (...args: any[]) => {
      count++;
      if (failTrace && String(args[0]).startsWith("WITH inserted AS")) {
        failTrace = false;
        return tx.query("SELECT 1/0");
      }
      const statement = String(args[0]);
      const compare = statement.includes("RETURNING inputs.append_id,target.message_id");
      const traceInsert = statement.startsWith("WITH inserted AS");
      const lockSql = `SELECT c.relname,l.mode FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE l.pid=pg_backend_pid() AND n.nspname='memoia'
        AND c.relname IN ('memory_operations','task_trace_sources') AND l.granted ORDER BY c.relname,l.mode`;
      const beforeLocks = traceInsert ? (await tx.query(lockSql)).rows : [];
      let baselineRows = 0, baselineMs = 0;
      if (compare) {
        await tx.query("SAVEPOINT synthetic_comparison");
        const started = performance.now();
        const baseline = await tx.query(statement.replace("RETURNING inputs.append_id,target.message_id", ""), args[1]);
        baselineMs = performance.now() - started; baselineRows = baseline.rowCount ?? 0;
        await tx.query("ROLLBACK TO SAVEPOINT synthetic_comparison");
        await tx.query("RELEASE SAVEPOINT synthetic_comparison");
      }
      const started = performance.now();
      const result = await (tx.query as any)(...args);
      if (traceInsert) console.info(JSON.stringify({ event: "synthetic_relation_locks", before: beforeLocks,
        after: (await tx.query(lockSql)).rows }));
      if (compare) {
        processedOwners = result.rows;
        assert.equal(result.rowCount, baselineRows);
        console.info(JSON.stringify({ event: "synthetic_update_comparison", baseline_rows: baselineRows,
          returning_rows: result.rows.length, baseline_ms: baselineMs, returning_ms: performance.now() - started }));
      }
      return result;
    } }), options); } finally { queryCounts.push(count); }
  }) as typeof db.transaction;
  const projectId = `trace_${crypto.randomUUID()}`;
  const otherProjectId = `other_${crypto.randomUUID()}`;
  const scope = { projectId, userId: crypto.randomUUID() };
  const delivered: Array<{ operationId: string; sourceCount: number; elapsedMs: number }> = [];
  let dispatchStarted = 0;
  const runtime: Runtime = { db, env: { OPENAI_API_KEY: "unused", MAINTENANCE_ENABLED: "true" },
    deadline: Date.now() + 180_000,
    maintenanceWakeup: { async send(message) {
      if (message.kind === "user") return;
      const result = await db.query("SELECT count(*)::int AS n FROM memoia.task_trace_sources WHERE task_id=$1", [message.operation_id]);
      delivered.push({ operationId: message.operation_id, sourceCount: result.rows[0].n,
        elapsedMs: performance.now() - dispatchStarted });
    } },
  };
  try {
    await db.query("INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,$3,'active')",
      [crypto.randomUUID(), projectId, `sk-${projectId}-fixture`]);
    await createUser(db, projectId, { id: scope.userId });
    await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')", [scope.userId, projectId]);
    const app = (digit: string) => ({ traceId: digit.repeat(32), spanId: digit.repeat(16), traceFlags: "00" as const });
    const staged = [];
    for (const [name, digit] of [["A", "1"], ["B", "2"], ["C", "3"]]) {
      const receipt = await withAppTrace(app(digit), () => stageImport(runtime, scope, {
        source_id: "s", idempotency_key: `stage-${name}`,
        messages: [ ...(name === "B" ? [{ message_id: "A", role: "user" as const, content: "A", occurred_at: "2026-11-19T10:00:00Z" }] : []),
          { message_id: name, role: "user", content: name, occurred_at: "2026-11-19T10:00:00Z" } ],
      }));
      staged.push(receipt.operation_id);
    }
    const tracedStageQueries = queryCounts.slice();
    const control = await stageImport(runtime, scope, { source_id: "s", idempotency_key: "stage-control",
      messages: [{ message_id: "Z", role: "user", content: "Z", occurred_at: "2026-11-19T10:00:00Z" }] });
    const baselineStageQueries = queryCounts.at(-1)!;
    console.info(JSON.stringify({ event: "synthetic_sql_counts", baseline_stage: baselineStageQueries,
      traced_stage: tracedStageQueries }));
    assert.ok(tracedStageQueries.every((n) => n === baselineStageQueries + 3));
    dispatchStarted = performance.now();
    const flush = await flushBlob(runtime, scope, "s", { idempotency_key: "seal", append_operation_ids: staged });
    assert.equal(delivered.length, 1); assert.equal(delivered[0].operationId, flush.operation_id);
    assert.equal(delivered[0].sourceCount, 3);
    console.info(JSON.stringify({ event: "synthetic_first_dispatch", elapsed_ms: delivered[0].elapsedMs, source_count: 3 }));
    const claimed = await claimTask(db, flush.operation_id, "fact_flush");
    assert.ok(claimed?.leaseId);
    const initial = await recoverFactTrace(db, flush.operation_id, scope.userId, scope.projectId);
    assert.equal(initial.kind, "root"); assert.equal(initial.complete, true); assert.equal(initial.links.length, 3);
    await db.query("UPDATE memoia.memory_operations SET generation=coalesce(generation,0)+1 WHERE id=$1", [staged[0]]);
    const changedGeneration = await recoverFactTrace(db, flush.operation_id, scope.userId, scope.projectId);
    assert.equal(changedGeneration.kind, "root"); assert.equal(changedGeneration.complete, false);
    await db.query("UPDATE memoia.memory_operations SET generation=NULL WHERE id=$1", [staged[0]]);
    const x = crypto.randomUUID(), y = crypto.randomUUID();
    const fact = (id: string, content: string, support_groups: string[][]) => ({ id, content, support_groups,
      subject: "user", reporter: "user", certainty: "asserted" as const, fact_time: null, occurred_at: "2026-11-19T10:00:00Z" });
    const prepared = [
      { input_revision: "0", facts: [], vectors: [] },
      { input_revision: "0", facts: [fact(x, "X", [["A", "B"]]), fact(y, "Y", [["B"]])], vectors: [null, null] },
      { input_revision: "0", facts: [], vectors: [] },
    ];
    for (let i = 0; i < staged.length; i++) await db.query(
      "UPDATE memoia.memory_operations SET request=jsonb_set(request,'{fact_prepared}',$2::jsonb) WHERE id=$1",
      [staged[i], JSON.stringify(prepared[i])]);
    const rows = (await db.query("SELECT id,blob_id,request->'fact_prepared' AS prepared FROM memoia.memory_operations WHERE id=ANY($1::uuid[])", [staged])).rows;
    const byId = new Map(rows.map((row) => [row.id, row]));
    const budget = new SliceBudget(Date.now());
    await commitFactFlush(runtime, scope, flush.operation_id, claimed.leaseId, budget,
      staged.map((id) => ({ ...byId.get(id)!, maintenance_effort: null })) as any);
    assert.deepEqual(new Map(processedOwners.map((row) => [row.message_id, row.append_id])),
      new Map([["A", staged[0]], ["B", staged[1]], ["C", staged[2]]]));
    const sources = await db.query("SELECT generation,source_ref FROM memoia.task_trace_sources WHERE task_id=$1 AND generation LIKE 'chg:%'", [flush.operation_id]);
    const xRows = sources.rows.filter((row) => row.generation.endsWith(`:${x}`));
    const yRows = sources.rows.filter((row) => row.generation.endsWith(`:${y}`));
    assert.deepEqual(new Set(xRows.map((row) => row.source_ref)), new Set(staged.slice(0, 2).map((id) => `${id}:2`)));
    assert.deepEqual(yRows.map((row) => row.source_ref), [`${staged[1]}:1`]);
    const otherSameProject = crypto.randomUUID(), otherProjectUser = crypto.randomUUID();
    await createUser(db, projectId, { id: otherSameProject });
    await db.query("INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,$3,'active')",
      [crypto.randomUUID(), otherProjectId, "synthetic"]);
    await createUser(db, otherProjectId, { id: otherProjectUser });
    for (const [project, user] of [[projectId, otherSameProject], [otherProjectId, otherProjectUser]]) {
      const otherId = crypto.randomUUID();
      await db.query(`INSERT INTO memoia.memory_operations(id,user_id,project_id,idempotency_key,kind,request_hash,request,status)
        VALUES($1,$2,$3,$4,'flush',repeat('a',64),'{}'::jsonb,'processing')`, [otherId, user, project, otherId]);
      await db.query(`INSERT INTO memoia.task_trace_sources(task_id,generation,source_ref,trace_id,parent_span_id,trace_flags)
        VALUES($1,$2,$3,$4,$5,'00')`, [otherId, xRows[0].generation, `${otherId}:1`, "2".repeat(32), "2".repeat(16)]);
    }
    const scoped = await db.query(`SELECT t.task_id FROM memoia.task_trace_sources t JOIN memoia.memory_operations o ON o.id=t.task_id
      WHERE o.user_id=$1 AND o.project_id=$2 AND t.generation LIKE 'chg:%' AND t.generation=ANY($3::text[])`,
      [scope.userId, projectId, [xRows[0].generation]]);
    assert.equal(scoped.rows.length, 2);
    assert.ok(scoped.rows.every((row) => row.task_id === flush.operation_id));
    const scopedTrace = await db.query(`SELECT t.task_id FROM memoia.task_trace_sources t JOIN memoia.memory_operations o ON o.id=t.task_id
      WHERE o.user_id=$1 AND o.project_id=$2 AND t.generation LIKE 'chg:%'
        AND t.generation=ANY($3::text[]) AND t.trace_id=$4`,
      [scope.userId, projectId, [xRows[0].generation], "2".repeat(32)]);
    assert.equal(scopedTrace.rows.length, 1);
    assert.equal(scopedTrace.rows[0].task_id, flush.operation_id);
    const metadata = await db.query(`SELECT c.relrowsecurity, c.relacl::text AS acl,
      (SELECT count(*)::int FROM pg_policies WHERE schemaname='memoia' AND tablename='task_trace_sources') AS policies
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='memoia' AND c.relname='task_trace_sources'`);
    assert.equal(metadata.rows[0].relrowsecurity, true); assert.equal(metadata.rows[0].policies, 0);
    console.info(JSON.stringify({ event: "synthetic_table_security", ...metadata.rows[0] }));
    const restricted = (name: string) => { const url = new URL(process.env.MEMOIA_TEST_DATABASE_URL!); url.username = name;
      return new pg.Client({ connectionString: url.toString() }); };
    const denied = restricted("memoia306_denied"), rls = restricted("memoia306_rls");
    try {
      await denied.connect(); await rls.connect();
      await assert.rejects(denied.query("SELECT * FROM memoia.task_trace_sources"), (error: any) => error.code === "42501");
      assert.equal((await rls.query("SELECT count(*)::int AS n FROM memoia.task_trace_sources")).rows[0].n, 0);
      await assert.rejects(rls.query(`INSERT INTO memoia.task_trace_sources(task_id,generation,source_ref,trace_id,parent_span_id,trace_flags)
        VALUES($1,'x','x',$2,$3,'00')`, [flush.operation_id, "2".repeat(32), "2".repeat(16)]), (error: any) => error.code === "42501");
      assert.equal((await rls.query("UPDATE memoia.task_trace_sources SET generation='x'")).rowCount, 0);
      assert.equal((await rls.query("DELETE FROM memoia.task_trace_sources")).rowCount, 0);
    } finally { await denied.end(); await rls.end(); }
    const version = Number(xRows[0].generation.split(":")[2]);
    const forcedChanges = [ ...Array.from({ length: 99 }, () => ({ kind: "noop", version })),
      { kind: "added", version, fact_id: x }, { kind: "added", version, fact_id: y } ];
    await db.query("UPDATE memoia.memory_blobs SET fact_changes=$2::jsonb WHERE id=$1",
      [byId.get(staged[0])!.blob_id, JSON.stringify(forcedChanges)]);
    const firstPage = await flushMaintenance(runtime, scope, "page-1");
    const secondPage = await flushMaintenance(runtime, scope, "page-2");
    const pageSources = await db.query("SELECT task_id,trace_id FROM memoia.task_trace_sources WHERE task_id=ANY($1::uuid[]) AND generation='maint:0'",
      [[firstPage.operation_id, secondPage.operation_id]]);
    assert.deepEqual(new Set(pageSources.rows.filter((row) => row.task_id === firstPage.operation_id).map((row) => row.trace_id)),
      new Set(["1".repeat(32), "2".repeat(32)]));
    assert.deepEqual(pageSources.rows.filter((row) => row.task_id === secondPage.operation_id).map((row) => row.trace_id), ["2".repeat(32)]);
    const restoredPage = await recoverMaintenanceTrace(db, secondPage.operation_id, [{ kind: "added", version, fact_id: y }]);
    assert.equal(restoredPage.kind, "parent");
    assert.equal(restoredPage.parent?.traceId, "2".repeat(32));
    const lookupA = await findTraceEvidence(db, scope, "1".repeat(32), "1".repeat(16));
    const lookupB = await findTraceEvidence(db, scope, "2".repeat(32), "2".repeat(16));
    assert.equal(lookupA.truncated, false); assert.equal(lookupB.truncated, false);
    assert.ok(lookupA.rows.some((row) => row.task_id === flush.operation_id && row.task_status === "succeeded" &&
      row.run_attempts >= 1 && row.first_started_at && row.finished_at && row.result_code === "COMPLETED" && row.result_fact_count === 2));
    assert.ok(lookupA.rows.some((row) => row.task_id === firstPage.operation_id && row.generation === "maint:0"));
    assert.ok(!lookupA.rows.some((row) => row.task_id === secondPage.operation_id));
    assert.ok(lookupB.rows.some((row) => row.task_id === secondPage.operation_id && row.generation === "maint:0"));
    const lookupOther = await findTraceEvidence(db, { projectId, userId: otherSameProject }, "2".repeat(32), "2".repeat(16));
    assert.ok(lookupOther.rows.length > 0);
    assert.ok(lookupOther.rows.every((row) => row.task_id !== flush.operation_id));
    await db.query("DELETE FROM memoia.task_trace_sources WHERE task_id=$1 AND trace_id=$2", [firstPage.operation_id, "1".repeat(32)]);
    const missingContributor = await recoverMaintenanceTrace(db, firstPage.operation_id, [{ kind: "added", version, fact_id: x }]);
    assert.equal(missingContributor.kind, "root"); assert.equal(missingContributor.complete, false);
    assert.equal(missingContributor.links.length, 1);
    await db.query("UPDATE memoia.task_trace_sources SET source_ref=regexp_replace(source_ref,':2$',':?') WHERE task_id=$1", [firstPage.operation_id]);
    const unknownContributor = await recoverMaintenanceTrace(db, firstPage.operation_id, [{ kind: "added", version, fact_id: x }]);
    assert.equal(unknownContributor.kind, "root"); assert.equal(unknownContributor.complete, false);
    assert.equal(unknownContributor.links.length, 1);
    const maintenanceClaim = await claimTask(db, firstPage.operation_id, "maintenance_flush");
    assert.ok(maintenanceClaim?.leaseId);
    assert.ok(await maintenanceTasks.completeInTx(db, firstPage.operation_id, maintenanceClaim.leaseId,
      { resultCode: "COMPLETED", result: {} }));
    const completedMaintenance = await findTraceEvidence(db, scope, "2".repeat(32), "2".repeat(16));
    assert.ok(completedMaintenance.rows.some((row) => row.task_id === firstPage.operation_id &&
      row.task_status === "succeeded" && row.result_code === "COMPLETED" && row.run_attempts === 1));
    assert.ok(completedMaintenance.rows.some((row) => row.task_id === secondPage.operation_id &&
      ["pending", "queued"].includes(row.task_status)));
    await db.query("UPDATE memoia.queue_tasks SET finished_at=clock_timestamp()-interval '31 days' WHERE id=$1", [firstPage.operation_id]);
    const unsealed = await withAppTrace(app("8"), () => stageImport(runtime, scope, { source_id: "s",
      idempotency_key: "unsealed", messages: [{ message_id: "U", role: "user", content: "U", occurred_at: "2026-11-19T10:00:00Z" }] }));
    await db.query("UPDATE memoia.task_trace_sources SET created_at=clock_timestamp()-interval '31 days' WHERE task_id=ANY($1::uuid[])",
      [[firstPage.operation_id, unsealed.operation_id, ...staged]]);
    await purgeExpiredTraceSources(db);
    const afterCleanup = await db.query("SELECT task_id FROM memoia.task_trace_sources WHERE task_id=ANY($1::uuid[])",
      [[firstPage.operation_id, secondPage.operation_id, flush.operation_id, unsealed.operation_id, ...staged]]);
    assert.equal(afterCleanup.rows.filter((row) => row.task_id === firstPage.operation_id).length, 0);
    assert.equal(afterCleanup.rows.filter((row) => row.task_id === secondPage.operation_id).length, 1);
    assert.ok(afterCleanup.rows.some((row) => row.task_id === flush.operation_id));
    assert.ok(afterCleanup.rows.some((row) => row.task_id === unsealed.operation_id));
    assert.ok(staged.every((id) => afterCleanup.rows.some((row) => row.task_id === id)));
    const controlFlush = await flushBlob(runtime, scope, "s", {
      idempotency_key: "seal-control", append_operation_ids: [control.operation_id],
    });
    const secondClaim = await claimTask(db, controlFlush.operation_id, "fact_flush");
    assert.ok(secondClaim?.leaseId);
    const policy = { limit: null, delays: [5] };
    const failure = { code: "synthetic", retryable: true };
    const owner = { leaseId: secondClaim.leaseId, type: "fact_flush", userId: scope.userId, timeoutCode: "timeout" };
    assert.equal(await maintenanceTasks.revokeInTx(db, controlFlush.operation_id, failure, policy,
      { ...owner, type: "other" }), null);
    assert.equal(await maintenanceTasks.revokeInTx(db, controlFlush.operation_id, failure, policy,
      { ...owner, expectedCheckpoint: { mismatch: true } }), null);
    await db.query("UPDATE memoia.queue_tasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [controlFlush.operation_id]);
    assert.ok(await maintenanceTasks.renewInTx(db, controlFlush.operation_id, secondClaim.leaseId, 180_000));
    await db.query("UPDATE memoia.queue_tasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [controlFlush.operation_id]);
    assert.ok(await maintenanceTasks.reclaimExpiredInTx(db, controlFlush.operation_id, secondClaim.leaseId));
    assert.equal(await maintenanceTasks.saveCheckpointInTx(db, controlFlush.operation_id, secondClaim.leaseId, null, { stale: true }), null);
    assert.equal(await maintenanceTasks.revokeInTx(db, controlFlush.operation_id, failure, policy, owner), null);
    await db.query(`INSERT INTO memoia.task_trace_sources(task_id,generation,source_ref,trace_id,parent_span_id,trace_flags)
      VALUES($1::uuid,'origin:0',$1::uuid::text,$2,$3,'00')`, [control.operation_id, "9".repeat(32), "9".repeat(16)]);
    const resumed = await claimTask(db, controlFlush.operation_id, "fact_flush");
    assert.ok(resumed?.leaseId);
    const failed = await maintenanceTasks.failInTx(db, controlFlush.operation_id, resumed.leaseId,
      { code: "synthetic_retryable", retryable: true }, { limit: 1, delays: [5] });
    assert.equal(failed?.status, "failed");
    await withAppTrace(app("7"), () => retryFactFlush(runtime, scope, controlFlush.operation_id));
    const rebound = await db.query("SELECT source_ref,trace_id FROM memoia.task_trace_sources WHERE task_id=$1 AND generation='fact:0'", [controlFlush.operation_id]);
    assert.ok(rebound.rows.some((row) => row.source_ref === `${control.operation_id}:1` && row.trace_id === "9".repeat(32)));
    assert.ok(rebound.rows.every((row) => row.trace_id !== "7".repeat(32)));
    const withdrawalScope = { projectId, userId: crypto.randomUUID() };
    await createUser(db, projectId, { id: withdrawalScope.userId });
    await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')", [withdrawalScope.userId, projectId]);
    const withdrawalAppends: string[] = [];
    for (const [digit, messages] of [["a", ["w1", "w2"]], ["b", ["w3"]]] as const) {
      const stagedWithdrawal = await withAppTrace(app(digit), () => stageImport(runtime, withdrawalScope, {
        source_id: "s", idempotency_key: `withdraw-${digit}`,
        messages: messages.map((message_id) => ({ message_id, role: "user" as const, content: message_id,
          occurred_at: "2026-11-19T10:00:00Z" })),
      }));
      withdrawalAppends.push(stagedWithdrawal.operation_id);
    }
    const withdrawalFlush = await flushBlob(runtime, withdrawalScope, "s", {
      idempotency_key: "withdraw-seal", append_operation_ids: withdrawalAppends,
    });
    await withAppTrace(app("c"), () => deleteMessages(runtime, withdrawalScope, "s", {
      idempotency_key: "withdraw-one", message_ids: ["w1"], allow_model_calls: true,
    }));
    const afterWithdrawal = await recoverFactTrace(db, withdrawalFlush.operation_id, withdrawalScope.userId, projectId);
    assert.equal(afterWithdrawal.complete, true);
    assert.equal(afterWithdrawal.kind, "root");
    assert.deepEqual(new Set(afterWithdrawal.links.map((link) => link.traceId)), new Set(["a".repeat(32), "b".repeat(32)]));
    const sameInput = { source_id: "s", idempotency_key: "parallel", messages: [
      { message_id: "D", role: "user" as const, content: "D", occurred_at: "2026-11-19T10:00:00Z" },
    ] };
    const concurrent = await Promise.all(["3", "4"].map((digit) => withAppTrace(app(digit),
      () => stageImport(runtime, scope, sameInput))));
    assert.equal(concurrent[0].operation_id, concurrent[1].operation_id);
    const duplicateSources = await db.query("SELECT trace_id FROM memoia.task_trace_sources WHERE task_id=$1 AND generation='origin:0'",
      [concurrent[0].operation_id]);
    assert.equal(duplicateSources.rows.length, 1);
    assert.ok(["3".repeat(32), "4".repeat(32)].includes(duplicateSources.rows[0].trace_id));
    failTrace = true;
    const degraded = await withAppTrace(app("5"), () => stageImport(runtime, scope, { source_id: "s",
      idempotency_key: "trace-write-failure", messages: [
        { message_id: "E", role: "user", content: "E", occurred_at: "2026-11-19T10:00:00Z" },
      ] }));
    assert.equal(degraded.status, "staged");
    const lost = await db.query("SELECT count(*)::int AS n FROM memoia.task_trace_sources WHERE task_id=$1", [degraded.operation_id]);
    assert.equal(lost.rows[0].n, 0);
  } finally {
    await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [otherProjectId]);
    await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [projectId]);
    await db.close();
  }
});

test("inbound trace and parent pair yields an authorized synthetic projection", async (t) => {
  const logs: Record<string, unknown>[] = [];
  t.mock.method(console, "info", (line: string) => { try { logs.push(JSON.parse(line)); } catch {} });
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
  const projectId = `pair_${crypto.randomUUID()}`;
  const scope = { projectId, userId: crypto.randomUUID() }, other = { projectId, userId: crypto.randomUUID() };
  const runtime: Runtime = { db, ownsDatabase: false, env: { OPENAI_API_KEY: "unused", ACCESS_TOKEN: "fixture-root", MAINTENANCE_ENABLED: "true" },
    deadline: Date.now() + 180_000 };
  const app = createApp(() => runtime), transport = "e".repeat(32);
  const pa = "1".repeat(16), pb = "2".repeat(16), retryParent = "3".repeat(16);
  const upstream = [{ traceId: "a".repeat(32), inputRef: "ref-a", parent: pa },
    { traceId: "b".repeat(32), inputRef: "ref-b", parent: pb }];
  try {
    await db.query("INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,$3,'active')",
      [crypto.randomUUID(), projectId, `sk-${projectId}-fixture`]);
    for (const user of [scope.userId, other.userId]) {
      await createUser(db, projectId, { id: user });
      await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')", [user, projectId]);
    }
    const stage = async (target: typeof scope, key: string, parent: string, messageId: string) => {
      const response = await app.fetch(new Request(`https://fixture.invalid/api/users/${target.userId}/blobs`, {
        method: "POST", headers: { Authorization: `Bearer sk-${projectId}-fixture`, "Content-Type": "application/json",
          traceparent: `00-${transport}-${parent}-00` },
        body: JSON.stringify({ source_id: "s", idempotency_key: key,
          messages: [{ message_id: messageId, role: "user", content: messageId, occurred_at: "2026-11-19T10:00:00Z" }] }),
      }), runtime.env);
      assert.equal(response.status, 202);
      return await response.json() as { operation_id: string };
    };
    const a = await stage(scope, "a", pa, "A"), b = await stage(scope, "b", pb, "B");
    await stage(other, "other", pa, "OTHER");
    assert.equal((await stage(scope, "a", retryParent, "A")).operation_id, a.operation_id);
    const sealed = await flushBlob(runtime, scope, "s", { idempotency_key: "pair", append_operation_ids: [a.operation_id, b.operation_id] });
    const wakeup = { kind: "fact_flush" as const, operation_id: sealed.operation_id, user_id: scope.userId, project_id: projectId };
    const queueEnv = { ...runtime.env, HYPERDRIVE: { connectionString: process.env.MEMOIA_TEST_DATABASE_URL! } };
    const queue = (attempts: number) => worker.queue({ messages: [{ body: wakeup, attempts, ack() {}, retry() { assert.fail("unexpected retry"); } }] } as any, queueEnv);
    const originalQuery = Database.prototype.query;
    let failedOnce = false;
    const injected = t.mock.method(Database.prototype, "query", async function(this: Database, sql: string, values?: unknown[], operation?: string) {
      if (!failedOnce && sql.includes("SELECT a.id FROM memoia.memory_operations a JOIN memoia.memory_operations o ON o.id=a.fact_flush_id")) {
        failedOnce = true; throw new Error("synthetic execution failure");
      }
      return originalQuery.call(this, sql, values, operation as any);
    } as typeof Database.prototype.query);
    try { await queue(1); } finally { injected.mock.restore(); }
    assert.equal(failedOnce, true);
    assert.equal((await maintenanceTasks.readInTx(db, sealed.operation_id))?.status, "retry_wait");
    const x = crypto.randomUUID(), y = crypto.randomUUID();
    const fact = (id: string, content: string, support_groups: string[][]) => ({ id, content, support_groups,
      subject: "user", reporter: "user", certainty: "asserted" as const, fact_time: null, occurred_at: "2026-11-19T10:00:00Z" });
    const inputs = [{ input_revision: "0", facts: [], vectors: [] },
      { input_revision: "0", facts: [fact(x, "X", [["A", "B"]]), fact(y, "Y", [["B"]])], vectors: [null, null] }];
    const ids = [a.operation_id, b.operation_id];
    for (let i = 0; i < ids.length; i++) await db.query("UPDATE memoia.memory_operations SET request=jsonb_set(request,'{fact_prepared}',$2::jsonb) WHERE id=$1", [ids[i], JSON.stringify(inputs[i])]);
    const prepared = (await db.query("SELECT id,blob_id,request->'fact_prepared' AS prepared FROM memoia.memory_operations WHERE id=ANY($1::uuid[])", [ids])).rows;
    const byId = new Map(prepared.map((row) => [row.id, row]));
    await db.query("UPDATE memoia.queue_tasks SET next_run_at=clock_timestamp() WHERE id=$1", [sealed.operation_id]);
    await queue(2);
    assert.equal((await maintenanceTasks.readInTx(db, sealed.operation_id))?.status, "succeeded");
    const realClaims = logs.filter((event) => event.event === "task_claimed" && event.operation_id === sealed.operation_id);
    assert.equal(realClaims.length, 2);
    assert.notEqual(realClaims[0].attempt_id, realClaims[1].attempt_id);
    assert.equal(logs.filter((event) => event.event === "task_attempt_settled" && event.operation_id === sealed.operation_id && event.outcome === "retry_wait").length, 1);
    assert.equal(logs.filter((event) => event.event === "fact_flush_committed" && event.operation_id === sealed.operation_id).length, 1);
    const version = Number((await db.query("SELECT result->>'memory_version' AS v FROM memoia.queue_tasks WHERE id=$1", [sealed.operation_id])).rows[0].v);
    await db.query("UPDATE memoia.memory_blobs SET fact_changes=$2::jsonb WHERE id=$1", [byId.get(ids[0])!.blob_id,
      JSON.stringify([...Array.from({ length: 99 }, () => ({ kind: "noop", version })),
        { kind: "added", version, fact_id: x }, { kind: "added", version, fact_id: y }])]);
    const pageX = await flushMaintenance(runtime, scope, "page-x"), pageY = await flushMaintenance(runtime, scope, "page-y");
    const foundA = await findInboundTraceEvidence(db, scope, logs, transport, pa);
    const foundB = await findInboundTraceEvidence(db, scope, logs, transport, pb);
    assert.equal(foundA.length, 1); assert.equal(foundB.length, 1);
    assert.ok(foundA[0].rows.some((row) => row.task_id === pageX.operation_id));
    assert.ok(!foundA[0].rows.some((row) => row.task_id === pageY.operation_id));
    assert.ok(foundB[0].rows.some((row) => row.task_id === pageY.operation_id));
    assert.equal((await findInboundTraceEvidence(db, scope, logs, transport, retryParent)).length, 0);
    assert.equal((await findInboundTraceEvidence(db, other, logs, transport, pb)).length, 0);
    const projection = await projectTraceTimeline(db, scope, { environment: "test", userId: "acct-a",
      transportTraceId: transport, logs,
      sources: upstream.map((source) => ({ traceId: source.traceId, inputRef: source.inputRef, parentSpanId: source.parent })),
      duplicateRequests: [{ traceId: upstream[0].traceId, inputRef: upstream[0].inputRef, parentSpanId: retryParent }],
    });
    const claims = projection.filter((event) => event.type === "claim" && event.taskId === sealed.operation_id);
    assert.equal(claims.length, 2);
    assert.notEqual(claims[0].attemptId, claims[1].attemptId);
    for (const claim of claims) {
      const realClaim = logs.find((event) => event.event === "task_claimed" && event.attempt_id === claim.attemptId);
      const realExecution = logs.find((event) => event.event === "task_trace_restored" && event.attempt_id === claim.attemptId);
      assert.ok(realClaim); assert.ok(realExecution);
      assert.equal(claim.traceId, realClaim.app_trace_id);
      assert.equal(claim.appSpanId, realClaim.app_span_id);
      assert.ok(projection.some((event) => event.outcome === "trace_restored" && event.attemptId === claim.attemptId &&
        event.traceId === realExecution.app_trace_id && event.appSpanId === realExecution.app_span_id));
      assert.equal(claim.sources.length, 2);
      assert.equal(claim.executionGeneration, "fact:0");
    }
    const receipt = projection.find((event) => event.type === "receipt" && event.taskId === sealed.operation_id);
    const retry = projection.find((event) => event.type === "task" && event.outcome === "retry_wait");
    assert.ok(receipt && retry);
    assert.ok(receipt.step > claims[1].step && retry.step > claims[0].step && retry.step < claims[1].step);
    assert.ok(projection.some((event) => event.type === "memoia" && event.parentSpanId === retryParent && event.operationId === a.operation_id));
    const retryEvent = projection.find((event) => event.type === "memoia" && event.parentSpanId === retryParent)!;
    const retryGap = projection.find((event) => event.type === "gap" && event.reason === "missing_source")!;
    assert.equal(retryEvent.http_status, 202);
    assert.equal(retryGap.parentSpanId, retryParent); assert.equal(retryGap.appSpanId, retryEvent.appSpanId);
    assert.equal(retryGap.operationId, retryEvent.operationId);
    assert.ok(projection.some((event) => event.type === "task" && event.taskId === pageY.operation_id &&
      ["pending", "queued"].includes(event.status) && event.outcome === "status_observed"));
    assert.ok(projection.filter((event) => event.outcome === "source_link").every((event) => event.status === undefined));
    const missingClaimLogs = logs.filter((event) => event !== realClaims[0]);
    const missingClaimProjection = await projectTraceTimeline(db, scope, { environment: "test", userId: "acct-a",
      transportTraceId: transport, logs: missingClaimLogs,
      sources: upstream.map((source) => ({ traceId: source.traceId, inputRef: source.inputRef, parentSpanId: source.parent })) });
    assert.equal(missingClaimProjection.filter((event) => event.type === "claim" && event.taskId === sealed.operation_id).length, 1);
    assert.ok(missingClaimProjection.some((event) => event.type === "gap" && event.taskId === sealed.operation_id && event.reason === "missing_claim_log"));
    const snapshot = (await db.query(`SELECT id,status,run_attempts,first_started_at,finished_at,result_code,
      jsonb_array_length(result->'fact_ids') AS fact_count FROM memoia.queue_tasks WHERE id=$1`, [sealed.operation_id])).rows[0];
    const attemptEvents = logs.filter((row) => row.operation_id === sealed.operation_id &&
      ["task_claimed", "task_trace_restored", "task_attempt_settled", "fact_flush_committed"].includes(String(row.event)))
      .map((row) => Object.fromEntries(["event", "operation_id", "attempt_id", "attempt", "app_trace_id", "app_span_id",
        "source_status", "link_count", "snapshot_generation", "snapshot_refs", "snapshot_ref_count", "committed_generation", "result_fact_count", "reason", "outcome", "occurred_at_ms"].filter((key) => row[key] !== undefined).map((key) => [key, row[key]])));
    writeFileSync(evidenceFile("memoia306-synthetic-attempts-v3.json"), JSON.stringify({ events: attemptEvents, persisted: snapshot }, null, 2) + "\n");
    const inbound = logs.filter((row) => row.event === "http_request_complete" && row.app_trace_id === transport)
      .map((row) => ({ event: row.event, app_trace_id: row.app_trace_id, app_span_id: row.app_span_id,
        app_parent_span_id: row.app_parent_span_id, operation_id: row.operation_id, http_status: row.http_status }));
    writeFileSync(evidenceFile("memoia306-synthetic-inbound-v3.json"), JSON.stringify(inbound, null, 2) + "\n");
    writeFileSync(evidenceFile("memoia306-synthetic-projection-v3.json"), JSON.stringify(projection, null, 2) + "\n");
    let modelCalls=0, withdrawnBeforeSettlement=false;
    const fetchMock=t.mock.method(globalThis,"fetch",async()=>{
      modelCalls++;
      const output=modelCalls===1 ? [{id:`fc_${crypto.randomUUID()}`,call_id:`call_${crypto.randomUUID()}`,type:"function_call",status:"completed",name:"read_changes",arguments:JSON.stringify({cursor:null,limit:100})}]
        : [{type:"message",id:"msg",role:"assistant",content:[{type:"output_text",text:"Done",annotations:[]}],status:"completed"}];
      return Response.json({id:`resp_${crypto.randomUUID()}`,object:"response",status:"completed",model:"gpt-6-luna",output,
        usage:{input_tokens:1,output_tokens:1,total_tokens:2,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}});
    });
    const originalCommit=MaintenanceContext.prototype.commit;
    const commitMock=t.mock.method(MaintenanceContext.prototype,"commit",async function(this:MaintenanceContext,resuming?:boolean){
      if(!withdrawnBeforeSettlement){withdrawnBeforeSettlement=true;
        await deleteMessages(runtime,scope,"s",{idempotency_key:"withdraw-before-maintenance-commit",message_ids:["B"],allow_model_calls:false});}
      return originalCommit.call(this,resuming);
    });
    try {
      const body={kind:"flush",operation_id:pageY.operation_id,user_id:scope.userId,project_id:projectId};
      await worker.queue({messages:[{body,attempts:1,ack(){},retry(){assert.fail("unexpected retry");}}]} as any,queueEnv);
    } finally {fetchMock.mock.restore();commitMock.mock.restore();}
    assert.equal(withdrawnBeforeSettlement,true); assert.equal(modelCalls,2);
    process.stdout.write(JSON.stringify({event:"synthetic_maintenance_commit_race",events:logs.filter(event=>event.operation_id===pageY.operation_id)
      .map(event=>({event:event.event,outcome:event.outcome,source_status:event.source_status,attempt:event.attempt}))})+"\n");
    assert.ok(logs.some(event=>event.event==="task_attempt_settled" && event.operation_id===pageY.operation_id && event.outcome==="unconfirmed"));
    assert.ok(!logs.some(event=>event.event==="maintenance_commit" && event.operation_id===pageY.operation_id));
    assert.notEqual((await maintenanceTasks.readInTx(db,pageY.operation_id))?.status,"succeeded");
    const raceEvents=logs.filter(event=>event.operation_id===pageY.operation_id &&
      typeof event.event === "string" && ["task_claimed","task_trace_restored","task_attempt_settled","maintenance_commit"].includes(event.event));
    writeFileSync(evidenceFile("memoia306-maintenance-withdrawal-events.json"),JSON.stringify(raceEvents,null,2)+"\n");
  } finally {
    await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [projectId]);
    await db.close();
  }
});

test("withdrawal changes the verified members of the next execution", async (t) => {
  const logs: Record<string, any>[] = [];
  t.mock.method(console, "info", (line: string) => { try { logs.push(JSON.parse(line)); } catch {} });
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
  const projectId = `rev_${crypto.randomUUID()}`, scope = { projectId, userId: crypto.randomUUID() };
  const runtime: Runtime = { db, ownsDatabase: false, env: { OPENAI_API_KEY: "unused", ACCESS_TOKEN: "fixture-root", MAINTENANCE_ENABLED: "true" }, deadline: Date.now()+180_000 };
  const app = createApp(() => runtime), transport = "e".repeat(32), parents = ["1".repeat(16),"2".repeat(16)];
  try {
    await db.query("INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,$3,'active')", [crypto.randomUUID(),projectId,`sk-${projectId}-fixture`]);
    await createUser(db, projectId, {id:scope.userId});
    await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')",[scope.userId,projectId]);
    const stage = async (name:string,i:number) => {
      const response = await app.fetch(new Request(`https://fixture.invalid/api/users/${scope.userId}/blobs`, {method:"POST",
        headers:{Authorization:`Bearer sk-${projectId}-fixture`,"Content-Type":"application/json",traceparent:`00-${transport}-${parents[i]}-00`},
        body:JSON.stringify({source_id:"s",idempotency_key:name,messages:[{message_id:name,role:"user",content:name,occurred_at:"2026-11-19T10:00:00Z"},
          ...(name==="B"?[{message_id:"C",role:"user",content:"C",occurred_at:"2026-11-19T10:00:00Z"}]:[])]})}),runtime.env);
      assert.equal(response.status,202); return (await response.json() as any).operation_id as string;
    };
    const a=await stage("A",0), b=await stage("B",1);
    const sealed=await flushBlob(runtime,scope,"s",{idempotency_key:"seal",append_operation_ids:[a,b]});
    const wakeup={kind:"fact_flush" as const,operation_id:sealed.operation_id,user_id:scope.userId,project_id:projectId};
    const queueEnv={...runtime.env,HYPERDRIVE:{connectionString:process.env.MEMOIA_TEST_DATABASE_URL!}};
    const queue=(attempts:number)=>worker.queue({messages:[{body:wakeup,attempts,ack(){},retry(){assert.fail("unexpected retry");}}]} as any,queueEnv);
    const original=Database.prototype.query; let injected=false;
    const mock=t.mock.method(Database.prototype,"query",async function(this:Database,sql:string,values?:unknown[],operation?:string){
      if(!injected && sql.includes("SELECT a.id FROM memoia.memory_operations a JOIN memoia.memory_operations o ON o.id=a.fact_flush_id")) {injected=true;throw new Error("synthetic retry");}
      return original.call(this,sql,values,operation as any);
    } as typeof Database.prototype.query);
    try { await queue(1); } finally { mock.mock.restore(); }
    assert.equal(injected,true); assert.equal((await maintenanceTasks.readInTx(db,sealed.operation_id))?.status,"retry_wait");
    await deleteMessages(runtime,scope,"s",{idempotency_key:"withdraw",message_ids:["A"],allow_model_calls:true});
    const newSources=await db.query("SELECT source_ref,trace_id,parent_span_id,trace_flags FROM memoia.task_trace_sources WHERE task_id=$1 AND generation='fact:1'",[sealed.operation_id]);
    assert.equal(newSources.rows.length,1); assert.ok(newSources.rows[0].source_ref.startsWith(`${b}:`));
    await db.query("DELETE FROM memoia.task_trace_sources WHERE task_id=$1 AND generation='fact:1'",[sealed.operation_id]);
    const missing=await recoverFactTrace(db,sealed.operation_id,scope.userId,projectId,{revision:"1",appendIds:[a,b]});
    assert.equal(missing.complete,false); assert.equal(missing.kind,"root");
    const saved=newSources.rows[0];
    await db.query(`INSERT INTO memoia.task_trace_sources(task_id,generation,source_ref,trace_id,parent_span_id,trace_flags)
      VALUES($1,'fact:1',$2,$3,$4,$5)`,[sealed.operation_id,saved.source_ref,saved.trace_id,saved.parent_span_id,saved.trace_flags]);
    const withdrawnMarker=`synthetic_withdrawn_${crypto.randomUUID().replaceAll("-","")}`;
    const remainingMarker=`synthetic_remaining_${crypto.randomUUID().replaceAll("-","")}`;
    const fact={id:crypto.randomUUID(),content:withdrawnMarker,support_groups:[["B"]],subject:"user",reporter:"user",certainty:"asserted",fact_time:null,occurred_at:"2026-11-19T10:00:00Z"};
    const remainingFact={...fact,id:crypto.randomUUID(),content:remainingMarker,support_groups:[["C"]]};
    for(const [id,input] of [[a,{input_revision:"1",facts:[],vectors:[]}],[b,{input_revision:"1",facts:[fact,remainingFact],vectors:[null,null]}]] as const)
      await db.query("UPDATE memoia.memory_operations SET request=jsonb_set(request,'{fact_prepared}',$2::jsonb) WHERE id=$1",[id,JSON.stringify(input)]);
    await db.query("UPDATE memoia.queue_tasks SET next_run_at=clock_timestamp() WHERE id=$1",[sealed.operation_id]);
    await queue(2);
    const state=await maintenanceTasks.readInTx(db,sealed.operation_id); assert.equal(state?.status,"succeeded");
    const sources=parents.map((parentSpanId,i)=>({traceId:(i?"b":"a").repeat(32),inputRef:i?"B":"A",parentSpanId}));
    const options={environment:"test",userId:"acct-a",transportTraceId:transport,sources,logs};
    const projection=await projectTraceTimeline(db,scope,options);
    const claims=projection.filter((event)=>event.type==="claim" && event.taskId===sealed.operation_id);
    assert.equal(claims.length,2);
    assert.deepEqual(claims.map(event=>event.executionGeneration),["fact:0","fact:1"]);
    assert.deepEqual(claims.map(event=>event.sources.map((source:any)=>source.inputRef)),[["A","B"],["B"]]);
    const secondRestored=logs.find(event=>event.event==="task_trace_restored" && event.attempt_id===claims[1].attemptId);
    assert.ok(secondRestored); assert.equal(secondRestored.source_status,"complete");
    assert.ok(!projection.some(event=>event.type==="gap" && event.attemptId===claims[1].attemptId && event.reason==="missing_source"));
    assert.ok(projection.some(event=>event.type==="receipt" && event.attemptId===claims[1].attemptId && event.sources.every((source:any)=>source.inputRef==="B")));
    const aOnly=await projectTraceTimeline(db,scope,{...options,sources:[sources[0]]});
    assert.ok(!aOnly.some(event=>event.type==="claim" && event.attemptId===claims[1].attemptId));
    assert.ok(!aOnly.some(event=>event.type==="receipt" && event.attemptId===claims[1].attemptId));
    writeFileSync(evidenceFile("memoia306-withdrawal-export.json"),JSON.stringify({scope,options},null,2)+"\n");
    writeFileSync(evidenceFile("memoia306-withdrawal-projection.json"),JSON.stringify(projection,null,2)+"\n");
    const { execFileSync } = await import("node:child_process");
    for (let i=0;i<2;i++) {
      const path=evidenceFile(`memoia306-withdrawal-${i ? "b" : "a"}-export.json`);
      writeFileSync(path,JSON.stringify({scope,options:{...options,sources:[sources[i]]}},null,2)+"\n");
      const command=process.env.MEMOIA_TEST_TRACE_CLI ? [process.env.MEMOIA_TEST_TRACE_CLI] : ["--import","tsx","scripts/trace-timeline.ts"];
      const output=execFileSync(process.execPath,[...command,"--authorized-export",path],
        {encoding:"utf8",env:{...process.env,MEMOIA_TRACE_READONLY_DSN:process.env.MEMOIA_TEST_DATABASE_URL}});
      const actual=JSON.parse(output);
      assert.equal(actual.filter((event:any)=>event.type==="claim" && event.taskId===sealed.operation_id).length,i ? 2 : 1);
      assert.equal(actual.some((event:any)=>event.type==="receipt" && event.attemptId===claims[1].attemptId),i===1);
      writeFileSync(evidenceFile(`memoia306-withdrawal-${i ? "b" : "a"}-cli.json`),output);
    }
    const attemptOne=claims[0].attemptId, attemptTwo=claims[1].attemptId;
    const cases: Record<string,(row:Record<string,any>)=>Record<string,any>|null> = {
      source_read_failed: row=>row.event==="task_trace_restored"&&row.attempt_id===attemptTwo ? {...row,snapshot_generation:undefined,snapshot_refs:undefined,snapshot_ref_count:undefined,source_status:"incomplete",reason:"source_read_failed"} : row,
      input_changed: row=>row.event==="task_trace_restored"&&row.attempt_id===attemptTwo ? {...row,snapshot_generation:undefined,snapshot_refs:undefined,snapshot_ref_count:undefined,source_status:"incomplete",reason:"input_changed"} : row,
      missing_restore: row=>row.event==="task_trace_restored"&&row.attempt_id===attemptTwo ? null : row,
      empty_incomplete: row=>row.event==="task_trace_restored"&&row.attempt_id===attemptTwo ? {...row,snapshot_refs:[],snapshot_ref_count:0,source_status:"incomplete"} : row,
      missing_refs: row=>row.event==="task_trace_restored"&&row.attempt_id===attemptTwo ? {...row,snapshot_refs:undefined} : row,
      missing_claim: row=>row.event==="task_claimed"&&row.attempt_id===attemptOne ? null : row,
      missing_excluded_claim: row=>row.event==="task_claimed"&&row.attempt_id===attemptTwo ? null : row,
      missing_attempt: row=>row.attempt_id===attemptTwo ? null : row,
    };
    for(const [scenario,mutate] of Object.entries(cases)) for(const selection of ["a","b","both"] as const) {
      const selected=selection==="both"?sources:[sources[selection==="a"?0:1]];
      const scenarioLogs=logs.map(mutate).filter((row):row is Record<string,any>=>row!==null);
      const input=evidenceFile(`${scenario}-${selection}-input.json`), output=evidenceFile(`${scenario}-${selection}-output.json`);
      writeFileSync(input,JSON.stringify({scope,options:{...options,sources:selected,logs:scenarioLogs}},null,2)+"\n");
      const command=process.env.MEMOIA_TEST_TRACE_CLI ? [process.env.MEMOIA_TEST_TRACE_CLI] : ["--import","tsx","scripts/trace-timeline.ts"];
      const raw=execFileSync(process.execPath,[...command,"--authorized-export",input],{encoding:"utf8",env:{...process.env,MEMOIA_TRACE_READONLY_DSN:process.env.MEMOIA_TEST_DATABASE_URL}});
      const items=JSON.parse(raw); assert.ok(items.every((event:any)=>event.step===undefined));
      if(selection==="a") assert.ok(!items.some((event:any)=>event.attemptId===attemptTwo));
      if(selection==="a"&&scenario==="missing_excluded_claim") assert.ok(!items.some((event:any)=>event.reason==="missing_claim_log"));
      if(selection==="b"&&scenario==="missing_claim") {
        const gap=items.find((event:any)=>event.reason==="missing_claim_log");
        assert.equal(gap?.observedClaims,1); assert.equal(gap?.recordedAttempts,2);
      }
      if(scenario==="missing_attempt") for(const gap of items.filter((event:any)=>event.reason==="missing_claim_log"))
        assert.deepEqual(Object.keys(gap).sort(),["environment","project","reason","traceId","type","userId"]);
      writeFileSync(output,raw);
    }
    await db.query(`INSERT INTO memoia.task_trace_sources(task_id,generation,source_ref,trace_id,parent_span_id,trace_flags)
      SELECT task_id,'fact:page' || lpad(n::text,3,'0'),'synthetic',trace_id,parent_span_id,trace_flags
      FROM memoia.task_trace_sources CROSS JOIN generate_series(0,104) n WHERE task_id=$1 AND generation='origin:0'`,[a]);
    const paged=await findInboundTraceEvidence(db,scope,logs,transport,parents[0]);
    assert.equal(paged.length,1); assert.ok(paged[0].rows.length>=106);
    assert.ok(paged[0].rows.some(row=>row.task_id===a && row.generation==='origin:0'));
    const page=await flushMaintenance(runtime,scope,"withdrawal-maintenance");
    assert.ok((await db.query("SELECT 1 FROM memoia.task_trace_sources WHERE task_id=$1 AND generation='maint:0'",[page.operation_id])).rowCount);
    await deleteMessages(runtime,scope,"s",{idempotency_key:"withdraw-b",message_ids:["B"],allow_model_calls:true});
    const actualPage=await db.query(`SELECT fact_changes FROM memoia.memory_blobs
      WHERE user_id=$1 AND project_id=$2 AND flush_operation_id=$3 AND external_id IS NULL
      UNION ALL SELECT COALESCE(request->'legacy_changes','[]'::jsonb) FROM memoia.memory_operations
      WHERE user_id=$1 AND project_id=$2 AND id=$3`,[scope.userId,projectId,page.operation_id]);
    const expectedPage=await recoverMaintenanceTrace(db,page.operation_id,actualPage.rows.flatMap(row=>row.fact_changes));
    let providerCalls=0; const modelEvidence: {phase:string;hasBody:boolean;oldContent:boolean;remainingContent:boolean;deletedFactId:boolean}[]=[];
    const toolEvidence: {withdrawnReference:boolean;withdrawnCurrentMissing:boolean;oldContent:boolean;remainingContent:boolean}[]=[];
    const readChanges=MaintenanceContext.prototype.readChanges;
    const readMock=t.mock.method(MaintenanceContext.prototype,"readChanges",async function(this:MaintenanceContext,...args:Parameters<typeof readChanges>){
      const output=await readChanges.apply(this,args), items=output.items as any[];
      const withdrawn=items.find(item=>item.fact_id===fact.id);
      toolEvidence.push({withdrawnReference:!!withdrawn,withdrawnCurrentMissing:!!withdrawn&&withdrawn.current_fact===null,
        oldContent:JSON.stringify(output).includes(withdrawnMarker),remainingContent:JSON.stringify(output).includes(remainingMarker)});
      return output;
    });
    const fetchMock=t.mock.method(globalThis,"fetch",async(input: RequestInfo | URL,init?: RequestInit)=>{
      providerCalls++;
      const body=typeof init?.body==="string" ? init.body : input instanceof Request ? await input.clone().text() : "";
      modelEvidence.push({phase:providerCalls===1?"initial_request":"after_tool_result",hasBody:body.length>0,
        oldContent:body.includes(withdrawnMarker),remainingContent:body.includes(remainingMarker),deletedFactId:body.includes(fact.id)});
      const output=providerCalls===1 ? [{id:`fc_${crypto.randomUUID()}`,call_id:`call_${crypto.randomUUID()}`,type:"function_call",status:"completed",name:"read_changes",arguments:JSON.stringify({cursor:null,limit:100})}]
        : [{type:"message",id:"msg",role:"assistant",content:[{type:"output_text",text:"Done",annotations:[]}],status:"completed"}];
      return Response.json({id:`resp_${crypto.randomUUID()}`,object:"response",status:"completed",model:"gpt-6-luna",output,
        usage:{input_tokens:1,output_tokens:1,total_tokens:2,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}});
    });
    try {
      const body={kind:"flush",operation_id:page.operation_id,user_id:scope.userId,project_id:projectId};
      await worker.queue({messages:[{body,attempts:1,ack(){},retry(){assert.fail("unexpected retry");}}]} as any,queueEnv);
    } finally {fetchMock.mock.restore();readMock.mock.restore();}
    assert.ok(providerCalls<=2);
    process.stdout.write(JSON.stringify({event:"synthetic_maintenance_withdrawal_observation",selected_deleted_fact:actualPage.rows.some(row=>row.fact_changes.some((change:any)=>change.fact_id===fact.id)),
      model_attempts:providerCalls,checks:modelEvidence,tool:toolEvidence})+"\n");
    assert.equal(modelEvidence.length,2); assert.ok(modelEvidence.every(item=>item.hasBody && !item.oldContent && item.remainingContent));
    assert.ok(toolEvidence.length>0 && toolEvidence.every(item=>item.withdrawnReference && item.withdrawnCurrentMissing && !item.oldContent && item.remainingContent));
    const pageRestore=logs.find(event=>event.event==="task_trace_restored" && event.operation_id===page.operation_id);
    assert.ok(pageRestore); assert.deepEqual(pageRestore.snapshot_refs,expectedPage.snapshotRefs);
    const pageCommit=logs.find(event=>event.event==="maintenance_commit" && event.operation_id===page.operation_id);
    assert.ok(pageCommit); assert.equal(pageCommit.publication_status,"no_changes");
    const afterPage=await projectTraceTimeline(db,scope,{...options,sources:[sources[1]]});
    assert.equal(afterPage.some(event=>event.taskId===page.operation_id && event.type==="claim"), (expectedPage.snapshotRefs?.length ?? 0)>0);
    const partialScope={projectId,userId:crypto.randomUUID()};
    await createUser(db,projectId,{id:partialScope.userId});
    await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')",[partialScope.userId,projectId]);
    const partialIds:string[]=[];
    for(const [digit,messages] of [["a",["A1","A2"]],["b",["B1"]]] as const) {
      const staged=await withAppTrace({traceId:digit.repeat(32),spanId:digit.repeat(16),traceFlags:"00"},()=>stageImport(runtime,partialScope,
        {source_id:"s",idempotency_key:`partial-${digit}`,messages:messages.map(message_id=>({message_id,role:"user" as const,content:message_id,occurred_at:"2026-11-19T10:00:00Z"}))}));
      partialIds.push(staged.operation_id);
    }
    const partialFlush=await flushBlob(runtime,partialScope,"s",{idempotency_key:"partial",append_operation_ids:partialIds});
    await deleteMessages(runtime,partialScope,"s",{idempotency_key:"partial-delete",message_ids:["A1"],allow_model_calls:true});
    const partialRows=await db.query("SELECT source_ref FROM memoia.task_trace_sources WHERE task_id=$1 AND generation='fact:1'",[partialFlush.operation_id]);
    assert.equal(partialRows.rows.length,2); assert.ok(partialIds.every(id=>partialRows.rows.some(row=>row.source_ref.startsWith(`${id}:`))));
    const partialRecovery=await recoverFactTrace(db,partialFlush.operation_id,partialScope.userId,projectId,{revision:"1",appendIds:partialIds});
    assert.equal(partialRecovery.complete,true); assert.equal(partialRecovery.snapshotRefs?.length,2);
  } finally { await db.query("DELETE FROM memoia.projects WHERE project_id=$1",[projectId]); await db.close(); }
});

for (const phase of ["before_recovery", "before_commit"] as const) test(`withdrawal ${phase} never attributes a changed execution to the old snapshot`, async (t) => {
  const logs: Record<string, any>[]=[];
  t.mock.method(console,"info",(line:string)=>{try{logs.push(JSON.parse(line));}catch{}});
  const db=new Database(process.env.MEMOIA_TEST_DATABASE_URL!), projectId=`race_${crypto.randomUUID()}`;
  const scope={projectId,userId:crypto.randomUUID()};
  const runtime:Runtime={db,ownsDatabase:false,env:{OPENAI_API_KEY:"unused",MAINTENANCE_ENABLED:"true"},deadline:Date.now()+180_000};
  try {
    await db.query("INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,$3,'active')",[crypto.randomUUID(),projectId,`sk-${projectId}-fixture`]);
    await createUser(db,projectId,{id:scope.userId});
    await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')",[scope.userId,projectId]);
    const ids:string[]=[];
    for(const digit of ["a","b"]) {
      const result=await withAppTrace({traceId:digit.repeat(32),spanId:digit.repeat(16),traceFlags:"00"},()=>stageImport(runtime,scope,
        {source_id:"s",idempotency_key:digit,messages:[{message_id:digit,role:"user",content:digit,occurred_at:"2026-11-19T10:00:00Z"}]}));
      ids.push(result.operation_id);
    }
    const sealed=await flushBlob(runtime,scope,"s",{idempotency_key:"seal",append_operation_ids:ids});
    for(const id of ids) await db.query("UPDATE memoia.memory_operations SET request=jsonb_set(request,'{fact_prepared}',$2::jsonb) WHERE id=$1",
      [id,JSON.stringify({input_revision:"0",facts:[],vectors:[]})]);
    const withdraw=()=>deleteMessages(runtime,scope,"s",{idempotency_key:"race-delete",message_ids:["a"],allow_model_calls:true});
    let changed=false;
    const originalTrace=Database.prototype.queryTrace, originalQuery=Database.prototype.query;
    const traceMock=t.mock.method(Database.prototype,"queryTrace",async function(this:Database,sql:string,values?:unknown[],timeoutMs?:number){
      if(phase==="before_recovery" && !changed && sql.includes("append_operation_ids")) {changed=true; await withdraw();}
      return originalTrace.call(this,sql,values,timeoutMs);
    } as typeof Database.prototype.queryTrace);
    const queryMock=t.mock.method(Database.prototype,"query",async function(this:Database,sql:string,values?:unknown[],operation?:string){
      if(phase==="before_recovery" && changed && sql.includes("SELECT a.id FROM memoia.memory_operations a JOIN memoia.memory_operations o ON o.id=a.fact_flush_id"))
        throw new Error("synthetic stop before model");
      const result=await originalQuery.call(this,sql,values,operation as any);
      if(phase==="before_commit" && !changed && sql.includes("SELECT a.id,a.blob_id,a.status,a.error")) {changed=true; await withdraw();}
      return result;
    } as typeof Database.prototype.query);
    try {
      const body={kind:"fact_flush",operation_id:sealed.operation_id,user_id:scope.userId,project_id:projectId};
      await worker.queue({messages:[{body,attempts:1,ack(){},retry(){assert.fail("unexpected retry");}}]} as any,
        {...runtime.env,HYPERDRIVE:{connectionString:process.env.MEMOIA_TEST_DATABASE_URL!}});
    } finally {traceMock.mock.restore();queryMock.mock.restore();}
    assert.equal(changed,true);
    const restore=logs.find(event=>event.event==="task_trace_restored"&&event.operation_id===sealed.operation_id);
    assert.ok(restore);
    if(phase==="before_recovery") {assert.equal(restore.reason,"input_changed");assert.equal(restore.snapshot_generation,undefined);}
    else {assert.equal(restore.snapshot_generation,"fact:0");assert.ok(logs.some(event=>event.event==="task_attempt_stopped"&&event.operation_id===sealed.operation_id));}
    assert.ok(!logs.some(event=>event.event==="fact_flush_committed"&&event.operation_id===sealed.operation_id));
    assert.notEqual((await maintenanceTasks.readInTx(db,sealed.operation_id))?.status,"succeeded");
  } finally {await db.query("DELETE FROM memoia.projects WHERE project_id=$1",[projectId]);await db.close();}
});

test("actual recovery reads release the pool during bounded lock waits", async () => {
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!, { maxConnections: 1 });
  const observer = new pg.Client({ connectionString: process.env.MEMOIA_TEST_DATABASE_URL! });
  const locker = new pg.Client({ connectionString: process.env.MEMOIA_TEST_DATABASE_URL! });
  await observer.connect(); await locker.connect();
  const projectId = `trace_lock_${crypto.randomUUID()}`;
  const scope = { projectId, userId: crypto.randomUUID() };
  const original = db.queryTrace.bind(db);
  try {
    const timeouts = (await db.query("SELECT current_setting('statement_timeout') AS statement_timeout, current_setting('lock_timeout') AS lock_timeout")).rows[0];
    assert.equal(timeouts.statement_timeout, "30s"); assert.equal(timeouts.lock_timeout, "5s");
    await db.query("INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,$3,'active')", [crypto.randomUUID(), projectId, "synthetic"]);
    await createUser(db, projectId, { id: scope.userId });
    await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')", [scope.userId, projectId]);
    const runtime: Runtime = { db, env: { OPENAI_API_KEY: "unused", MAINTENANCE_ENABLED: "true" },
      deadline: Date.now() + 30_000, maintenanceWakeup: { async send() {} } };
    const staged = await stageImport(runtime, scope, { source_id: "s", idempotency_key: "lock",
      messages: [{ message_id: "m", role: "user", content: "synthetic", occurred_at: "2026-11-19T10:00:00Z" }] });
    const sealed = await flushBlob(runtime, scope, "s", { idempotency_key: "seal", append_operation_ids: [staged.operation_id] });
    const before = (await observer.query("SELECT id,status,run_attempts FROM memoia.queue_tasks WHERE id=$1", [sealed.operation_id])).rows;
    assert.equal(before.length, 1);
    for (const kind of ["fact", "maintenance"] as const) {
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE memoia.task_trace_sources IN ACCESS EXCLUSIVE MODE");
      const marker = `memoia306_lock_${kind}_${crypto.randomUUID().replaceAll("-", "")}`;
      db.queryTrace = ((sql: string, values?: unknown[]) => original(`${sql} /*${marker}*/`, values, 200)) as typeof db.queryTrace;
      const started = performance.now();
      const recovery = kind === "fact" ? recoverFactTrace(db, sealed.operation_id, scope.userId, scope.projectId)
        : recoverMaintenanceTrace(db, sealed.operation_id, [{ kind: "added", version: 1, fact_id: sealed.operation_id }]);
      let waiting = false;
      for (let i = 0; i < 40 && !waiting; i++) {
        waiting = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock' AND position($1 in query)>0", [marker])).rowCount === 1;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(waiting, true);
      assert.equal((await recovery).complete, false);
      const returnedAt = performance.now();
      const pool = (db as any).pool;
      assert.equal(pool.totalCount, 0); assert.equal(pool.idleCount, 0);
      db.queryTrace = original;
      const business = await db.query("SELECT status,run_attempts FROM memoia.queue_tasks WHERE id=$1", [sealed.operation_id]);
      const businessAt = performance.now();
      assert.deepEqual(business.rows[0], { status: before[0].status, run_attempts: before[0].run_attempts });
      const activeBeforeUnlock = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND position($1 in query)>0", [marker])).rowCount === 1;
      await locker.query("ROLLBACK");
      const unlockAt = performance.now();
      let active = true;
      for (let i = 0; i < 200 && active; i++) {
        active = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND position($1 in query)>0", [marker])).rowCount !== 0;
        if (active) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(active, false);
      console.info(JSON.stringify({ event: "synthetic_trace_lock_wait", kind, return_ms: returnedAt-started,
        business_ms: businessAt-started, unlock_ms: unlockAt-started, server_gone_ms: performance.now()-started,
        active_before_unlock: activeBeforeUnlock, pool_clients_at_return: 0, retries: before[0].run_attempts }));
    }
    assert.deepEqual((await observer.query("SELECT id,status,run_attempts FROM memoia.queue_tasks WHERE id=$1", [sealed.operation_id])).rows, before);
    await locker.query("BEGIN");
    await locker.query("LOCK TABLE memoia.task_trace_sources IN ACCESS EXCLUSIVE MODE");
    const marker = `memoia306_natural_lock_${crypto.randomUUID().replaceAll("-", "")}`;
    const safety = setTimeout(() => { void locker.query("ROLLBACK").catch(() => {}); }, 8_000);
    try {
      db.queryTrace = ((sql: string, values?: unknown[]) => original(`${sql} /*${marker}*/`, values, 200)) as typeof db.queryTrace;
      const started = performance.now();
      const recovery = recoverFactTrace(db, sealed.operation_id, scope.userId, scope.projectId);
      let waiting = false;
      for (let i = 0; i < 40 && !waiting; i++) {
        waiting = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND wait_event_type='Lock' AND position($1 in query)>0", [marker])).rowCount === 1;
        if (!waiting) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(waiting, true);
      assert.equal((await recovery).complete, false);
      const returnedAt = performance.now();
      const pool = (db as any).pool;
      assert.equal(pool.totalCount, 0); assert.equal(pool.idleCount, 0);
      db.queryTrace = original;
      assert.deepEqual((await db.query("SELECT status,run_attempts FROM memoia.queue_tasks WHERE id=$1", [sealed.operation_id])).rows[0],
        { status: before[0].status, run_attempts: before[0].run_attempts });
      const businessAt = performance.now();
      let active = true;
      for (let i = 0; i < 700 && active; i++) {
        active = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND position($1 in query)>0", [marker])).rowCount !== 0;
        if (active) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const goneAt = performance.now();
      assert.equal(active, false); assert.ok(goneAt - started < 7_000);
      await locker.query("ROLLBACK");
      console.info(JSON.stringify({ event: "synthetic_trace_natural_lock", timeouts, return_ms: returnedAt-started,
        business_ms: businessAt-started, server_gone_ms: goneAt-started, unlock_ms: performance.now()-started,
        pool_clients_at_return: 0, retries: before[0].run_attempts }));
    } finally { clearTimeout(safety); await locker.query("ROLLBACK").catch(() => {}); }
    const slowMarker = `memoia306_natural_slow_${crypto.randomUUID().replaceAll("-", "")}`;
    db.queryTrace = ((..._args: any[]) => original(`SELECT pg_sleep(2) /*${slowMarker}*/`, [], 200)) as typeof db.queryTrace;
    const slowStarted = performance.now();
    const slow = recoverFactTrace(db, sealed.operation_id, scope.userId, scope.projectId);
    let slowSeen = false;
    for (let i = 0; i < 40 && !slowSeen; i++) {
      slowSeen = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND position($1 in query)>0", [slowMarker])).rowCount === 1;
      if (!slowSeen) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(slowSeen, true); assert.equal((await slow).complete, false);
    const slowReturn = performance.now();
    assert.equal((db as any).pool.totalCount, 0); db.queryTrace = original;
    await db.query("SELECT 1");
    const slowBusiness = performance.now();
    let slowActive = true;
    for (let i = 0; i < 400 && slowActive; i++) {
      slowActive = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND position($1 in query)>0", [slowMarker])).rowCount !== 0;
      if (slowActive) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(slowActive, false);
    console.info(JSON.stringify({ event: "synthetic_trace_natural_slow", return_ms: slowReturn-slowStarted,
      business_ms: slowBusiness-slowStarted, server_gone_ms: performance.now()-slowStarted }));
    assert.deepEqual((await observer.query("SELECT id,status,run_attempts FROM memoia.queue_tasks WHERE id=$1", [sealed.operation_id])).rows, before);
  } finally {
    await locker.query("ROLLBACK").catch(() => {});
    db.queryTrace = original;
    await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [projectId]);
    await db.close(); await locker.end(); await observer.end();
  }
});

test("both timed-out recovery reads destroy their own active PostgreSQL session", async () => {
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!, { maxConnections: 1 });
  const observer = new pg.Client({ connectionString: process.env.MEMOIA_TEST_DATABASE_URL! });
  await observer.connect();
  const original = db.queryTrace.bind(db);
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  try {
    const before = (await observer.query("SELECT id,run_attempts FROM memoia.queue_tasks ORDER BY id")).rows;
    for (const kind of ["fact", "maintenance"] as const) {
      const marker = `memoia306_trace_timeout_${kind}`;
      db.queryTrace = ((..._args: any[]) => original(`SELECT pg_sleep(2) /*${marker}*/`, [], 200)) as typeof db.queryTrace;
      const started = performance.now();
      const recovery = kind === "fact" ? recoverFactTrace(db, id, "u", "p")
        : recoverMaintenanceTrace(db, id, [{ kind: "added", version: 1, fact_id: id }]);
      let observed = false;
      for (let i = 0; i < 40 && !observed; i++) {
        observed = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND position($1 in query)>0", [marker])).rowCount === 1;
        if (!observed) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(observed, true, "the test must first observe the active trace statement");
      assert.equal((await recovery).complete, false);
      const returnedAt = performance.now();
      const pool = (db as any).pool;
      assert.equal(pool.totalCount, 0); assert.equal(pool.idleCount, 0);
      db.queryTrace = original;
      const modelStub = async () => assert.equal((await db.query("SELECT 1 AS value")).rows[0].value, 1);
      await modelStub();
      let active = true;
      for (let i = 0; i < 100 && active; i++) {
        active = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND position($1 in query)>0", [marker])).rowCount !== 0;
        if (active) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const terminatedAt = performance.now();
      assert.equal(active, false, "the server statement must stop after destroying the connection");
      console.info(JSON.stringify({ event: "synthetic_trace_timeout", kind,
        return_ms: returnedAt - started, server_gone_ms: terminatedAt - started,
        checked_out_at_return: 0, idle_at_return: 0 }));
    }
    assert.deepEqual((await observer.query("SELECT id,run_attempts FROM memoia.queue_tasks ORDER BY id")).rows, before);
  } finally { db.queryTrace = original; await db.close(); await observer.end(); }
});
