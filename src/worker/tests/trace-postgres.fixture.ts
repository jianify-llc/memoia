import { randomBytes } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { SliceBudget } from "@jianify/legato";
import pg from "pg";
import { Database } from "../src/db.js";
import { withAppTrace } from "../src/app-trace.js";
import { stageImport, commitFactFlush, deleteMessages } from "../src/facts.js";
import { flushBlob, retryFactFlush } from "../src/fact-flush.js";
import { createUser } from "../src/management.js";
import { maintenanceTasks } from "../src/maintenance-task.js";
import { flush as flushMaintenance } from "../src/maintenance.js";
import { purgeExpiredTraceSources, recoverFactTrace, recoverMaintenanceTrace } from "../src/trace-store.js";
import { findTraceEvidence } from "../src/trace-query.js";
import type { Runtime } from "../src/runtime.js";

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
  const runtime: Runtime = { db, env: { OPENAI_API_KEY: "unused", OPENAI_BASE_URL: "https://provider.invalid/v1", MAINTENANCE_ENABLED: "false" },
    deadline: Date.now() + 180_000,
    maintenanceWakeup: { async send() {} },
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
    const traceCount = await db.query("SELECT count(*)::int AS n FROM memoia.task_trace_sources WHERE task_id=$1", [flush.operation_id]);
    delivered.push({ operationId: flush.operation_id, sourceCount: traceCount.rows[0].n,
      elapsedMs: performance.now() - dispatchStarted });
    console.info(JSON.stringify({ event: "synthetic_first_dispatch", elapsed_ms: delivered[0].elapsedMs, source_count: traceCount.rows[0].n }));
    const claimed = await maintenanceTasks.claimBackgroundStartInTx(db, flush.operation_id, { leaseMs: 180_000 });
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
    await commitFactFlush(runtime, scope, flush.operation_id,
      { leaseId: claimed.leaseId, runAttempt: claimed.runAttempts }, budget,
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
    const baseUrl = new URL(process.env.MEMOIA_TEST_DATABASE_URL!);
    const roleSuffix = randomBytes(6).toString("hex");
    const deniedRole = `memoia306_denied_${roleSuffix}`;
    const rlsRole = `memoia306_rls_${roleSuffix}`;
    const testRolePassword = randomBytes(18).toString("base64url");
    const restricted = (name: string) => {
      const url = new URL(baseUrl.toString());
      url.username = name;
      url.password = testRolePassword;
      return new pg.Client({ connectionString: url.toString() });
    };
    const createdRoles: Array<{ name: string; granted: boolean }> = [];
    const createEphemeralRole = async (name: string, grants: string[]) => {
      const existing = await db.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [name]);
      if (existing.rowCount) {
        throw new Error(`Refusing to alter pre-existing database role: ${name}`);
      }
      const quotedPwd = `'${testRolePassword.replaceAll("'", "''")}'`;
      await db.query(`CREATE ROLE "${name}" LOGIN PASSWORD ${quotedPwd}`);
      const record = { name, granted: false };
      createdRoles.push(record);
      if (grants.length) {
        record.granted = true;
        for (const stmt of grants) await db.query(stmt);
      }
    };
    const denied = restricted(deniedRole), rls = restricted(rlsRole);
    let primaryError: unknown;
    try {
      await createEphemeralRole(deniedRole, []);
      await createEphemeralRole(rlsRole, [
        `GRANT USAGE ON SCHEMA memoia TO "${rlsRole}"`,
        `GRANT SELECT, INSERT, UPDATE, DELETE ON memoia.task_trace_sources TO "${rlsRole}"`,
      ]);
      await denied.connect(); await rls.connect();
      await assert.rejects(denied.query("SELECT * FROM memoia.task_trace_sources"), (error: any) => error.code === "42501");
      assert.equal((await rls.query("SELECT count(*)::int AS n FROM memoia.task_trace_sources")).rows[0].n, 0);
      await assert.rejects(rls.query(`INSERT INTO memoia.task_trace_sources(task_id,generation,source_ref,trace_id,parent_span_id,trace_flags)
        VALUES($1,'x','x',$2,$3,'00')`, [flush.operation_id, "2".repeat(32), "2".repeat(16)]), (error: any) => error.code === "42501");
      assert.equal((await rls.query("UPDATE memoia.task_trace_sources SET generation='x'")).rowCount, 0);
      assert.equal((await rls.query("DELETE FROM memoia.task_trace_sources")).rowCount, 0);
    } catch (error) {
      primaryError = error;
    } finally {
      const cleanupErrors: unknown[] = [];
      for (const client of [denied, rls]) {
        await client.end().catch((error) => cleanupErrors.push(error));
      }
      for (const role of createdRoles) {
        try {
          if (role.granted) {
            await db.query(`REVOKE ALL ON memoia.task_trace_sources FROM "${role.name}"`);
            await db.query(`REVOKE ALL ON SCHEMA memoia FROM "${role.name}"`);
          }
          await db.query(`DROP ROLE "${role.name}"`);
          const remaining = await db.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [role.name]);
          if (remaining.rowCount) {
            throw new Error(`Ephemeral role still exists after drop: ${role.name}`);
          }
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (primaryError && cleanupErrors.length) {
        throw new AggregateError([primaryError, ...cleanupErrors], "Role ACL test and cleanup both failed");
      }
      if (primaryError) throw primaryError;
      if (cleanupErrors.length) {
        throw new AggregateError(cleanupErrors, "Failed to revoke/drop ephemeral test roles");
      }
    }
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
    const maintenanceClaim = await maintenanceTasks.claimBackgroundStartInTx(db, firstPage.operation_id, { leaseMs: 180_000 });
    assert.ok(maintenanceClaim?.leaseId);
    assert.ok(await maintenanceTasks.completeBackgroundInTx(db, firstPage.operation_id,
      { leaseId: maintenanceClaim.leaseId, runAttempt: maintenanceClaim.runAttempts },
      { resultCode: "COMPLETED", result: {} }));
    const completedMaintenance = await findTraceEvidence(db, scope, "2".repeat(32), "2".repeat(16));
    assert.ok(completedMaintenance.rows.some((row) => row.task_id === firstPage.operation_id &&
      row.task_status === "succeeded" && row.result_code === "COMPLETED" && row.run_attempts === 1));
    assert.ok(completedMaintenance.rows.some((row) => row.task_id === secondPage.operation_id &&
      row.task_status === "pending"));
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
    const secondClaim = await maintenanceTasks.claimBackgroundStartInTx(db, controlFlush.operation_id, { leaseMs: 180_000 });
    assert.ok(secondClaim?.leaseId);
    const secondOwner = { leaseId: secondClaim.leaseId, runAttempt: secondClaim.runAttempts };
    const policy = { limit: null, delays: [5] };
    const failure = { code: "synthetic", retryable: true };
    await db.query("UPDATE memoia.queue_tasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [controlFlush.operation_id]);
    assert.ok(await maintenanceTasks.reclaimExpiredBackgroundInTx(db, controlFlush.operation_id, secondOwner, { leaseMs: 180_000 }));
    assert.equal(await maintenanceTasks.saveBackgroundCheckpointInTx(db, controlFlush.operation_id, secondOwner, null, { stale: true }), null);
    await db.query(`INSERT INTO memoia.task_trace_sources(task_id,generation,source_ref,trace_id,parent_span_id,trace_flags)
      VALUES($1::uuid,'origin:0',$1::uuid::text,$2,$3,'00')`, [control.operation_id, "9".repeat(32), "9".repeat(16)]);
    const resumed = await maintenanceTasks.readInTx(db, controlFlush.operation_id);
    assert.ok(resumed?.leaseId);
    const resumedOwner = { leaseId: resumed.leaseId, runAttempt: resumed.runAttempts };
    const failed = await maintenanceTasks.failBackgroundInTx(db, controlFlush.operation_id, resumedOwner,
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
    const runtime: Runtime = { db, env: { OPENAI_API_KEY: "unused", OPENAI_BASE_URL: "https://provider.invalid/v1", MAINTENANCE_ENABLED: "false" },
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
      db.queryTrace = ((sql: string, values?: unknown[]) => original(`/*${marker}*/ ${sql}`, values, 200)) as typeof db.queryTrace;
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
      db.queryTrace = ((sql: string, values?: unknown[]) => original(`/*${marker}*/ ${sql}`, values, 200)) as typeof db.queryTrace;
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
      for (let i = 0; i < 400 && active; i++) {
        active = (await observer.query("SELECT 1 FROM pg_stat_activity WHERE pid<>pg_backend_pid() AND state='active' AND position($1 in query)>0", [marker])).rowCount !== 0;
        if (active) await new Promise((resolve) => setTimeout(resolve, 10));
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
