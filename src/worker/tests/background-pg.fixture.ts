/**
 * Real isolated PostgreSQL verification against Memoia's REAL migration 0016 and
 * REAL @jianify/legato@0.1.1-mvp.19 methods via the single `maintenanceTasks` instance
 * (`finishAfterHeartbeatExpiry: true`).
 *
 * Covers:
 * 1. Real 0016 constraints & active unique indexes covering `model_running`
 * 2. Same `TaskRepository` instance (`finishAfterHeartbeatExpiry: true`): Background
 *    strictly loses ownership after lease expiry
 * 3. `claimBackgroundStartInTx` + `prepared` checkpoint in same TX, `reclaimExpiredBackgroundInTx`
 *    for expired temporary lease (keeps lease_id/checkpoint, bumps run_attempts)
 * 4. `awaitBackgroundResponseInTx` forbids same-ID handoff (`RangeError`)
 * 5. Two-connection `prepared` takeover race (exactly one wins) & `submitting` crash zero auto-resend
 * 6. Same-ID expired takeover: old owner cannot write, settle, or swap response ID
 * 7. Legacy `execution_mode = 'queue'` coexistence & regression
 * 8. Durable cross-turn/crash billing dedup (`recordUsageOnce`) + `forgetUser` anonymization/cascade
 * 9. Withdrawal (`cancelInTx` on `model_running`)
 * 10. Real observable DB results for Fact extraction (`memory_facts`), Profile (`user_profiles` +
 *     `memory_profile_revisions`), and Event (`user_events` + `memory_event_facts`)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { TaskLeaseLost } from "@jianify/legato";
import { Database } from "../src/db.js";
import { forgetUser } from "../src/facts.js";
import { recordUsageOnce } from "../src/models.js";
import {
  createLegatoBackgroundPort,
  maintenanceTasks,
  publishBackgroundTaskResult,
} from "../src/maintenance-task.js";
import { createInitialFactTurn } from "../src/fact-background.js";
import { withTurnState, type BackgroundTurnState } from "../src/openai-background.js";
import type { ModelConfig } from "../src/models.js";
import type { Runtime } from "../src/runtime.js";

const dbUrl = process.env.MEMOIA_TEST_DATABASE_URL;

function syntheticConfig(): ModelConfig {
  return {
    llm_model: "gpt-6-luna",
    reasoning_effort: "high",
    fact_llm_model: "gpt-6.1-terra",
    fact_reasoning_effort: "none",
    fact_temperature: 0.2,
    language: "zh",
    use_timezone: "UTC",
    embedding_provider: "openai",
    embedding_model: "text-embedding-3-large",
    embedding_dim: 1536,
    embedding_batch_size: 64,
    embedding_max_token_size: 8192,
    enable_event_embedding: true,
    profile_topics: [{ topic: "interests_hobbies", description: null, sub_topics: [{ name: "overview" }] }],
    event_tag_definitions: [],
    source_max_input_tokens: 16384,
    source_context_window_tokens: 131072,
    source_output_reserve_tokens: 32768,
  };
}

async function seedProjectUser(client: pg.Client, projectId: string, userId: string, usageLeft = 10000) {
  const billingId = crypto.randomUUID();
  await client.query(
    "INSERT INTO memoia.projects (id, project_id, project_secret, status) VALUES ($1,$2,'synthetic','active')",
    [crypto.randomUUID(), projectId],
  );
  await client.query("INSERT INTO memoia.billings (id, usage_left) VALUES ($1,$2)", [billingId, usageLeft]);
  await client.query(
    "INSERT INTO memoia.project_billings (project_id, billing_id) VALUES ($1,$2)",
    [projectId, billingId],
  );
  await client.query(
    "INSERT INTO memoia.users (id, project_id, additional_fields) VALUES ($1,$2,'{}'::jsonb)",
    [userId, projectId],
  );
}

async function seedOperation(
  client: pg.Client,
  id: string,
  projectId: string,
  userId: string,
  kind: "flush" | "fact_flush",
  sourceId?: string,
  blobId?: string,
) {
  if (kind === "fact_flush") {
    const sid = sourceId ?? `src_${id.slice(0, 8)}`;
    const bid = blobId ?? crypto.randomUUID();
    await client.query(
      "INSERT INTO memoia.memory_sources (user_id, project_id, source_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [userId, projectId, sid],
    );
    await client.query(
      "INSERT INTO memoia.memory_blobs (id, user_id, project_id, source_id, kind, message_ids, status, external_id) VALUES ($1,$2,$3,$4,'import','[\"m1\"]'::jsonb,'active',$4) ON CONFLICT DO NOTHING",
      [bid, userId, projectId, sid],
    );
    await client.query(
      `INSERT INTO memoia.memory_operations (id,user_id,project_id,idempotency_key,kind,request_hash,request,source_id,blob_id,status)
       VALUES ($1,$2,$3,$4,'fact_flush',repeat('a',64),'{}'::jsonb,$5,$6,'processing')`,
      [id, userId, projectId, `key_${id}`, sid, bid],
    );
    return { sourceId: sid, blobId: bid };
  }
  await client.query(
    `INSERT INTO memoia.memory_operations (id,user_id,project_id,idempotency_key,kind,request_hash,request,status)
     VALUES ($1,$2,$3,$4,'flush',repeat('b',64),'{}'::jsonb,'processing')`,
    [id, userId, projectId, `key_${id}`],
  );
  return { sourceId: null, blobId: null };
}

test(
  "isolated PostgreSQL validates Legato .20 contract, migration 0016, fencing, pause/cancel timing, billing dedup, and observable results",
  { skip: !dbUrl },
  async () => {
    const admin = new pg.Client({ connectionString: dbUrl });
    await admin.connect();
    const db = new Database(dbUrl!, { maxConnections: 6 });
    const port = createLegatoBackgroundPort(db);
    const runtime: Runtime = {
      db,
      ownsDatabase: false,
      env: { OPENAI_API_KEY: "" },
      deadline: Date.now() + 60_000,
    };

    const projectId = `bg19_${crypto.randomUUID().slice(0, 8)}`;
    const userId = crypto.randomUUID();
    const user2 = crypto.randomUUID();
    await seedProjectUser(admin, projectId, userId, 1000);
    await admin.query(
      "INSERT INTO memoia.users (id, project_id, additional_fields) VALUES ($1,$2,'{}'::jsonb)",
      [user2, projectId],
    );

    try {
      // 1. Durable cross-turn / crash-safe billing dedup (concurrent duplicate callbacks bill once).
      const dedupKey = `openai_response:resp_dedup_${crypto.randomUUID().slice(0, 8)}`;
      const usageResults = await Promise.all([
        recordUsageOnce(runtime, projectId, dedupKey, { input_tokens: 100, output_tokens: 25, total_tokens: 125 }, "fact_extraction", { model: "gpt-6.1-terra", service_tier: "flex", userId }),
        recordUsageOnce(runtime, projectId, dedupKey, { input_tokens: 100, output_tokens: 25, total_tokens: 125 }, "fact_extraction", { model: "gpt-6.1-terra", service_tier: "flex", userId }),
        recordUsageOnce(runtime, projectId, dedupKey, { input_tokens: 100, output_tokens: 25, total_tokens: 125 }, "fact_extraction", { model: "gpt-6.1-terra", service_tier: "flex", userId }),
      ]);
      assert.equal(usageResults.filter((r) => r.recorded).length, 1);
      const { rows: [billing] } = await admin.query(
        "SELECT b.usage_left FROM memoia.billings b JOIN memoia.project_billings pb ON pb.billing_id=b.id WHERE pb.project_id=$1",
        [projectId],
      );
      assert.equal(billing.usage_left, 875);

      // 2. Real Legato .19 create + claimStart + prepared checkpoint + reclaimExpiredStart.
      const factTaskId = crypto.randomUUID();
      const { sourceId, blobId } = await seedOperation(admin, factTaskId, projectId, userId, "fact_flush");
      const created = await maintenanceTasks.createInTx(db, {
        id: factTaskId,
        requestKey: factTaskId,
        businessKey: factTaskId,
        executionMode: "background",
        type: "fact_flush",
        userId,
        bizParams: { project_id: projectId, blob_id: blobId },
      });
      assert.equal(created?.executionMode, "background");

      const initTurn = createInitialFactTurn({
        config: syntheticConfig(),
        appendId: crypto.randomUUID(),
        inputRevision: "0",
        appendGeneration: "1",
      });
      const started = await port.claimStart(factTaskId, 60_000, initTurn);
      assert.ok(started);
      assert.equal(started.task.status, "running");
      assert.equal(started.task.runAttempts, 1);
      assert.equal((started.task.executionState?.backgroundTurn as BackgroundTurnState).phase, "prepared");

      // Same-ID handoff MUST throw RangeError (Legato .19 rule).
      await assert.rejects(
        port.awaitResponse(factTaskId, started.owner, {
          responseId: started.owner.leaseId,
          nextRunAt: new Date(Date.now() + 240_000),
        }),
        RangeError,
      );

      // Same TaskRepository instance has finishAfterHeartbeatExpiry:true,
      // yet Background MUST strictly reject expired lease!
      await admin.query(
        "UPDATE memoia.queue_tasks SET lease_expires_at=clock_timestamp()-interval '5 seconds' WHERE id=$1",
        [factTaskId],
      );
      assert.equal(await port.assertOwned(factTaskId, started.owner), false);
      assert.equal(
        await port.saveCheckpoint(factTaskId, started.owner, started.task.executionState, withTurnState(started.task.executionState, { ...initTurn, phase: "submitting" })),
        null,
      );
      assert.equal(
        await port.complete(factTaskId, started.owner, { resultCode: "COMPLETED", result: {} }),
        null,
      );
      await assert.rejects(
        publishBackgroundTaskResult(db, factTaskId, started.owner, async () => {}),
        TaskLeaseLost,
      );

      // Expired temporary lease reclaimed via reclaimExpiredBackgroundInTx: preserves lease_id & checkpoint, bumps runAttempts.
      const reclaimed = await port.reclaimExpiredStart(factTaskId, started.owner, 60_000);
      assert.ok(reclaimed);
      assert.equal(reclaimed.owner.leaseId, started.owner.leaseId);
      assert.equal(reclaimed.owner.runAttempt, 2);
      assert.equal((reclaimed.task.executionState?.backgroundTurn as BackgroundTurnState).phase, "prepared");

      // Two-connection `prepared` -> `submitting` race: exactly ONE wins!
      const submittingTurn: BackgroundTurnState = { ...initTurn, phase: "submitting", submittedAt: new Date().toISOString() };
      const [m1, m2] = await Promise.all([
        port.markSubmitting(factTaskId, reclaimed.owner, reclaimed.task.executionState, submittingTurn),
        port.markSubmitting(factTaskId, reclaimed.owner, reclaimed.task.executionState, submittingTurn),
      ]);
      assert.equal([m1, m2].filter(Boolean).length, 1);
      const marked = (m1 ?? m2)!;

      // Hand off to model_running with a confirmed OpenAI Response ID.
      const resp1 = "resp_real_pg_1";
      const handedOff = await port.awaitResponse(factTaskId, reclaimed.owner, {
        responseId: resp1,
        nextRunAt: new Date(Date.now() + 240_000),
        executionState: {
          previous: marked.executionState,
          next: withTurnState(marked.executionState, { ...submittingTurn, phase: "awaiting_response", responseId: resp1 }),
        },
      });
      assert.ok(handedOff);
      assert.equal(handedOff.status, "model_running");
      assert.equal(handedOff.leaseId, resp1);
      assert.equal(handedOff.leaseExpiresAt, null);

      // Constraint: uq_memoia_active_fact_blob blocks a second active fact_flush while model_running.
      // Legato createInTx uses ON CONFLICT DO NOTHING, returning null on unique index hit.
      const dupFact = crypto.randomUUID();
      await seedOperation(admin, dupFact, projectId, userId, "fact_flush", sourceId!, blobId!);
      assert.equal(
        await maintenanceTasks.createInTx(db, {
          id: dupFact,
          requestKey: dupFact,
          businessKey: dupFact,
          executionMode: "background",
          type: "fact_flush",
          userId,
          bizParams: { project_id: projectId, blob_id: blobId },
        }),
        null,
      );

      // Claim terminal response keeping resp1, expire it, Worker B takes over keeping resp1 (runAttempt 3 -> 4).
      const workerA = await port.claimResponse(factTaskId, resp1, 30_000);
      assert.ok(workerA && !workerA.duplicate);
      assert.equal(workerA.owner.leaseId, resp1);
      assert.equal(workerA.owner.runAttempt, 3);
      // Duplicate claim while active returns null.
      assert.equal(await port.claimResponse(factTaskId, resp1, 30_000), null);

      await admin.query(
        "UPDATE memoia.queue_tasks SET lease_expires_at=clock_timestamp()-interval '5 seconds' WHERE id=$1",
        [factTaskId],
      );
      const workerB = await port.claimResponse(factTaskId, resp1, 30_000);
      assert.ok(workerB && !workerB.duplicate);
      assert.equal(workerB.owner.leaseId, resp1);
      assert.equal(workerB.owner.runAttempt, 4);

      // Old owner A cannot assert, checkpoint, complete, fail, or swap response ID!
      assert.equal(await port.assertOwned(factTaskId, workerA.owner), false);
      assert.equal(await port.complete(factTaskId, workerA.owner, { resultCode: "COMPLETED", result: {} }), null);
      assert.equal(await port.fail(factTaskId, workerA.owner, { code: "x", retryable: true }), null);
      assert.equal(
        await port.awaitResponse(factTaskId, workerA.owner, {
          responseId: "resp_stale_swap",
          nextRunAt: new Date(Date.now() + 240_000),
        }),
        null,
      );

      // Worker B writes real observable Fact result and completes atomically.
      const factId = crypto.randomUUID();
      await publishBackgroundTaskResult(db, factTaskId, workerB.owner, async (tx) => {
        await tx.query(
          `INSERT INTO memoia.memory_facts (id,user_id,project_id,blob_id,content,subject,reporter,certainty,support_groups,occurred_at)
           VALUES ($1,$2,$3,$4,'用户喜欢喝乌龙茶。','user','user','asserted','[["m1"]]'::jsonb,clock_timestamp())`,
          [factId, userId, projectId, blobId],
        );
      });
      const completedFact = await port.complete(factTaskId, workerB.owner, {
        resultCode: "COMPLETED",
        result: { fact_ids: [factId] },
        executionState: null,
      });
      assert.equal(completedFact?.status, "succeeded");
      const { rows: factRows } = await admin.query("SELECT content FROM memoia.memory_facts WHERE id=$1", [factId]);
      assert.equal(factRows[0]?.content, "用户喜欢喝乌龙茶。");

      // 3. Shared maintenance_flush produces observable Profile + history AND Event + event_facts link!
      const maintId = crypto.randomUUID();
      await seedOperation(admin, maintId, projectId, userId, "flush");
      await maintenanceTasks.createInTx(db, {
        id: maintId,
        requestKey: maintId,
        businessKey: maintId,
        executionMode: "background",
        type: "maintenance_flush",
        userId,
        bizParams: { project_id: projectId },
      });
      const maintStart = await port.claimStart(maintId, 60_000, { ...initTurn, kind: "agent_loop", store: true });
      assert.ok(maintStart);
      const profileId = crypto.randomUUID();
      const eventId = crypto.randomUUID();
      await publishBackgroundTaskResult(db, maintId, maintStart.owner, async (tx) => {
        await tx.query(
          `INSERT INTO memoia.user_profiles (id,user_id,project_id,content,attributes)
           VALUES ($1,$2,$3,'喜欢乌龙茶。',$4::jsonb)`,
          [profileId, userId, projectId, JSON.stringify({ topic: "interests_hobbies", sub_topic: "overview", fact_ids: [factId], memoia_v2: true })],
        );
        await tx.query(
          `INSERT INTO memoia.memory_profile_revisions (id,user_id,project_id,operation_id,profiles,added,removed)
           VALUES ($1,$2,$3,$4,'[]'::jsonb,'[]'::jsonb,'[]'::jsonb)`,
          [crypto.randomUUID(), userId, projectId, maintId],
        );
        await tx.query(
          `INSERT INTO memoia.user_events (id,user_id,project_id,event_data)
           VALUES ($1,$2,$3,$4::jsonb)`,
          [eventId, userId, projectId, JSON.stringify({ content: "周末喝了乌龙茶。", fact_ids: [factId], memoia_v2: true })],
        );
        await tx.query(
          `INSERT INTO memoia.memory_event_facts (event_id,fact_id,user_id,project_id) VALUES ($1,$2,$3,$4)`,
          [eventId, factId, userId, projectId],
        );
      });
      const maintDone = await port.complete(maintId, maintStart.owner, {
        resultCode: "COMPLETED",
        result: { profile_ids: [profileId], event_ids: [eventId] },
        executionState: null,
      });
      assert.equal(maintDone?.status, "succeeded");
      assert.equal((await admin.query("SELECT id FROM memoia.user_profiles WHERE id=$1", [profileId])).rowCount, 1);
      assert.equal((await admin.query("SELECT id FROM memoia.memory_profile_revisions WHERE operation_id=$1", [maintId])).rowCount, 1);
      assert.equal((await admin.query("SELECT id FROM memoia.user_events WHERE id=$1", [eventId])).rowCount, 1);
      assert.equal((await admin.query("SELECT event_id FROM memoia.memory_event_facts WHERE event_id=$1", [eventId])).rowCount, 1);

      // 4. Active model_running cancellation (withdrawal) clears lease so late webhook finds nothing.
      const cancelId = crypto.randomUUID();
      await seedOperation(admin, cancelId, projectId, userId, "flush");
      await maintenanceTasks.createInTx(db, {
        id: cancelId,
        requestKey: cancelId,
        businessKey: cancelId,
        executionMode: "background",
        type: "maintenance_flush",
        userId,
        bizParams: { project_id: projectId },
      });
      const cStart = (await port.claimStart(cancelId, 60_000, { ...initTurn, kind: "agent_loop", store: true }))!;
      await port.awaitResponse(cancelId, cStart.owner, {
        responseId: "resp_to_cancel",
        nextRunAt: new Date(Date.now() + 300_000),
      });
      // Active unique index blocks a second overlapping model_running task for same scope.
      const blockedId = crypto.randomUUID();
      await seedOperation(admin, blockedId, projectId, userId, "flush");
      await maintenanceTasks.createInTx(db, {
        id: blockedId,
        requestKey: blockedId,
        businessKey: blockedId,
        executionMode: "background",
        type: "maintenance_flush",
        userId,
        bizParams: { project_id: projectId },
      });
      await assert.rejects(
        port.claimStart(blockedId, 60_000, { ...initTurn, kind: "agent_loop", store: true }),
        (err: { code?: string }) => err.code === "23505",
      );
      await port.cancel(cancelId, "input_withdrawn");
      assert.equal(await port.lookupByResponseId("resp_to_cancel"), null);

      // 5. Legacy execution_mode='queue' task continues working normally via the SAME maintenanceTasks instance!
      const qTaskId = crypto.randomUUID();
      await seedOperation(admin, qTaskId, projectId, user2, "flush");
      const qCreated = await maintenanceTasks.createInTx(db, {
        id: qTaskId,
        requestKey: qTaskId,
        businessKey: qTaskId,
        type: "maintenance_flush",
        userId: user2,
        bizParams: { project_id: projectId },
      });
      assert.equal(qCreated?.executionMode, "queue");
      const qClaimed = await maintenanceTasks.claimInTx(db, qTaskId, { type: "maintenance_flush", leaseMs: 60_000 });
      assert.ok(qClaimed?.leaseId);
      const qDone = await maintenanceTasks.completeInTx(db, qTaskId, qClaimed.leaseId, { resultCode: "COMPLETED", result: {} });
      assert.equal(qDone?.status, "succeeded");

      // 6. forgetUser cascades queue_tasks (late webhook lookup returns null) and anonymizes
      // usage_events while retaining deterministic dedup ID!
      await forgetUser(runtime, { projectId, userId });
      assert.equal(await port.lookupByResponseId("resp_to_cancel"), null);
      const replay = await recordUsageOnce(
        runtime,
        projectId,
        dedupKey,
        { input_tokens: 100, output_tokens: 25, total_tokens: 125 },
        "fact_extraction",
        { model: "gpt-6.1-terra", service_tier: "flex", userId },
      );
      assert.equal(replay.recorded, false);
      const { rows: [ev] } = await admin.query("SELECT user_id FROM memoia.usage_events WHERE id=$1", [replay.eventId]);
      assert.equal(ev.user_id, null);

      // 7. Legato .20 pause/cancel timing & 14-min cap separation:
      // (a) stopForMigrationInTx returns null on active model_running (preserves resp_ & checkpoint).
      const migModelId = crypto.randomUUID();
      await seedOperation(admin, migModelId, projectId, user2, "flush");
      await maintenanceTasks.createInTx(db, {
        id: migModelId,
        requestKey: migModelId,
        businessKey: migModelId,
        executionMode: "background",
        type: "maintenance_flush",
        userId: user2,
        bizParams: { project_id: projectId },
      });
      const migStart = await maintenanceTasks.claimBackgroundStartInTx(db, migModelId, { leaseMs: 60_000 });
      assert.ok(migStart?.leaseId);
      const migAwait = await maintenanceTasks.awaitBackgroundResponseInTx(
        db,
        migModelId,
        { leaseId: migStart!.leaseId!, runAttempt: migStart!.runAttempts },
        {
          responseId: "resp_mig_keep",
          nextRunAt: new Date(Date.now() + 300_000),
          executionState: { previous: null, next: { backgroundTurn: { phase: "waiting" } } },
        },
      );
      assert.equal(migAwait?.status, "model_running");
      assert.equal(await maintenanceTasks.stopForMigrationInTx(db, migModelId), null);
      const migStill = await maintenanceTasks.readInTx(db, migModelId);
      assert.equal(migStill?.leaseId, "resp_mig_keep");
      assert.equal(migStill?.status, "model_running");

      // (b) stopForMigrationInTx on background running with started_at > 14min ago but unexpired lease returns null
      //     (14-minute HARD_SLICE_MS applies ONLY to queue mode, not background).
      const user3 = crypto.randomUUID();
      const user4 = crypto.randomUUID();
      const user5 = crypto.randomUUID();
      await admin.query(
        "INSERT INTO memoia.users (id, project_id, additional_fields) VALUES ($1,$4,'{}'::jsonb),($2,$4,'{}'::jsonb),($3,$4,'{}'::jsonb)",
        [user3, user4, user5, projectId],
      );
      const bgLongId = crypto.randomUUID();
      await seedOperation(admin, bgLongId, projectId, user3, "flush");
      await maintenanceTasks.createInTx(db, {
        id: bgLongId,
        requestKey: bgLongId,
        businessKey: bgLongId,
        executionMode: "background",
        type: "maintenance_flush",
        userId: user3,
        bizParams: { project_id: projectId },
      });
      const bgLongStart = await maintenanceTasks.claimBackgroundStartInTx(db, bgLongId, { leaseMs: 60_000 });
      assert.ok(bgLongStart?.leaseId);
      await admin.query(
        "UPDATE memoia.queue_tasks SET started_at = clock_timestamp() - interval '15 minutes', lease_expires_at = clock_timestamp() + interval '5 minutes' WHERE id=$1",
        [bgLongId],
      );
      const strictRepo = new (await import("@jianify/legato")).TaskRepository("memoia", "uuid", { finishAfterHeartbeatExpiry: false });
      assert.equal(await strictRepo.stopForMigrationInTx(db, bgLongId), null);

      // (c) cancelInTx on an expired background running slice caps execution_ms at lease_expires_at - started_at (~10s),
      //     NOT including idle post-expiry wait (~120s).
      const cancelTimingId = crypto.randomUUID();
      await seedOperation(admin, cancelTimingId, projectId, user4, "flush");
      await maintenanceTasks.createInTx(db, {
        id: cancelTimingId,
        requestKey: cancelTimingId,
        businessKey: cancelTimingId,
        executionMode: "background",
        type: "maintenance_flush",
        userId: user4,
        bizParams: { project_id: projectId },
      });
      await maintenanceTasks.claimBackgroundStartInTx(db, cancelTimingId, { leaseMs: 60_000 });
      await admin.query(
        `UPDATE memoia.queue_tasks
            SET started_at = clock_timestamp() - interval '130 seconds',
                lease_expires_at = clock_timestamp() - interval '120 seconds',
                execution_ms = 0
          WHERE id=$1`,
        [cancelTimingId],
      );
      const cancelledTimed = await maintenanceTasks.cancelInTx(db, cancelTimingId, "input_withdrawn");
      assert.equal(cancelledTimed?.status, "failed");
      assert.ok(
        (cancelledTimed?.executionMs ?? 999_999) >= 8_000 && (cancelledTimed?.executionMs ?? 999_999) <= 15_000,
        `expected capped background executionMs ~10000ms, got ${cancelledTimed?.executionMs}`,
      );

      // (d) stopForMigrationInTx on an expired background running slice preserves accurate capped execution_ms
      //     and transitions to manual / TASK_MIGRATION_PAUSED.
      const migExpiredId = crypto.randomUUID();
      await seedOperation(admin, migExpiredId, projectId, user5, "flush");
      await maintenanceTasks.createInTx(db, {
        id: migExpiredId,
        requestKey: migExpiredId,
        businessKey: migExpiredId,
        executionMode: "background",
        type: "maintenance_flush",
        userId: user5,
        bizParams: { project_id: projectId },
      });
      await maintenanceTasks.claimBackgroundStartInTx(db, migExpiredId, { leaseMs: 60_000 });
      await admin.query(
        `UPDATE memoia.queue_tasks
            SET started_at = clock_timestamp() - interval '140 seconds',
                lease_expires_at = clock_timestamp() - interval '120 seconds',
                execution_ms = 0,
                execution_state = '{"backgroundTurn":{"phase":"submitting"}}'::jsonb
          WHERE id=$1`,
        [migExpiredId],
      );
      const paused = await maintenanceTasks.stopForMigrationInTx(db, migExpiredId);
      assert.equal(paused?.status, "manual");
      assert.equal(paused?.resultCode, "TASK_MIGRATION_PAUSED");
      assert.ok(
        (paused?.executionMs ?? 999_999) >= 18_000 && (paused?.executionMs ?? 999_999) <= 25_000,
        `expected capped pause executionMs ~20000ms, got ${paused?.executionMs}`,
      );

      // (e) Real PostgreSQL dual-connection FOR NO KEY UPDATE lock wait + cross-round handledWebhookIds ([W1, W2]).
      // Pending execution in Docker-authorized isolated PostgreSQL environment.
      const whTaskId = crypto.randomUUID();
      await seedOperation(admin, whTaskId, projectId, user4, "flush");
      await maintenanceTasks.createInTx(db, {
        id: whTaskId,
        requestKey: whTaskId,
        businessKey: whTaskId,
        executionMode: "background",
        type: "maintenance_flush",
        userId: user4,
        bizParams: { project_id: projectId },
      });
      const whResp1 = "resp_pg_wh_r1";
      const whResp2 = "resp_pg_wh_r2";
      const whStart = await port.claimStart(whTaskId, 60_000, {
        phase: "prepared",
        turnId: crypto.randomUUID(),
        correlationId: crypto.randomUUID(),
        kind: "agent_loop",
        requestedModel: "gpt-6-luna",
        requestedServiceTier: "flex",
        requestNumber: 1,
        attempt: 1,
        store: true,
      });
      assert.ok(whStart);
      const whAwaiting1 = await port.awaitResponse(whTaskId, whStart.owner, {
        responseId: whResp1,
        nextRunAt: new Date(Date.now() + 240_000),
      });
      assert.ok(whAwaiting1);

      const db2 = new Database(dbUrl!, { maxConnections: 2 });
      const holder = new pg.Client({ connectionString: dbUrl! });
      try {
        await holder.connect();
        await holder.query("BEGIN");
        const lockedHolder = await maintenanceTasks.claimBackgroundResponseInTx(holder, whTaskId, whResp1, { leaseMs: 30_000 });
        assert.ok(lockedHolder?.leaseId);
        const holderOwner = { leaseId: lockedHolder.leaseId, runAttempt: lockedHolder.runAttempts };
        const holderSaved = await maintenanceTasks.saveBackgroundCheckpointInTx(
          holder,
          whTaskId,
          holderOwner,
          lockedHolder.executionState,
          { ...(lockedHolder.executionState ?? {}), handledWebhookIds: ["wh_pg_w1"] },
        );
        assert.ok(holderSaved);

        // Concurrent waiter blocks on FOR NO KEY UPDATE until holder commits, then sees ["wh_pg_w1"] and returns duplicate.
        const { rows: [holderPidRow] } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        const holderPid = holderPidRow.pid;
        const port2 = createLegatoBackgroundPort(db2);
        const waiterPromise = port2.claimResponse(whTaskId, whResp1, 30_000, { webhookId: "wh_pg_w1" });
        const lockDeadline = Date.now() + 3_000;
        let waiterBlocked = false;
        while (Date.now() < lockDeadline) {
          const { rows } = await admin.query<{ pid: number }>(
            `SELECT a.pid
               FROM pg_stat_activity a
              WHERE a.datname = current_database()
                AND $1 = ANY(pg_blocking_pids(a.pid))`,
            [holderPid],
          );
          if (rows.length > 0) {
            waiterBlocked = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(waiterBlocked, true, "expected second connection to block on holder row lock before COMMIT");
        await holder.query("COMMIT");
        const waiterRes = await waiterPromise;
        assert.deepEqual(waiterRes, { duplicate: true });

        const { rows: [afterRace] } = await admin.query<{ run_attempts: number; ids: unknown }>(
          `SELECT run_attempts, execution_state->'handledWebhookIds' AS ids FROM memoia.queue_tasks WHERE id=$1`,
          [whTaskId],
        );
        assert.equal(Number(afterRace.run_attempts), Number(lockedHolder.runAttempts));
        assert.deepEqual(afterRace.ids, ["wh_pg_w1"]);

        // Transition R1 -> R2 while retaining handledWebhookIds, then claim R2 with W2 and verify raw [W1, W2].
        const whAwaiting2 = await port.awaitResponse(whTaskId, holderOwner, {
          responseId: whResp2,
          nextRunAt: new Date(Date.now() + 240_000),
          executionState: {
            previous: holderSaved.executionState,
            next: { ...(holderSaved.executionState ?? {}) },
          },
        });
        assert.ok(whAwaiting2);
        const claimR2 = await port2.claimResponse(whTaskId, whResp2, 30_000, { webhookId: "wh_pg_w2" });
        assert.ok(claimR2 && !claimR2.duplicate);
        const { rows: [afterR2] } = await admin.query<{ ids: unknown }>(
          `SELECT execution_state->'handledWebhookIds' AS ids FROM memoia.queue_tasks WHERE id=$1`,
          [whTaskId],
        );
        assert.deepEqual(afterR2.ids, ["wh_pg_w1", "wh_pg_w2"]);

        // Terminal completion clears execution_state and reclaims handledWebhookIds.
        const whDone = await port2.complete(whTaskId, claimR2.owner, { resultCode: "COMPLETED", result: {}, executionState: null });
        assert.equal(whDone?.status, "succeeded");
        const { rows: [afterDone] } = await admin.query<{ execution_state: unknown }>(
          `SELECT execution_state FROM memoia.queue_tasks WHERE id=$1`,
          [whTaskId],
        );
        assert.equal(afterDone.execution_state, null);
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        await holder.end().catch(() => {});
        await db2.close();
      }
    } finally {
      await admin.query("DELETE FROM memoia.projects WHERE project_id=$1", [projectId]).catch(() => {});
      await db.close();
      await admin.end();
    }
  },
);
