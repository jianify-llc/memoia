/**
 * Real isolated PostgreSQL checks for unique recovery, receipt,
 * idempotency, capacity, and withdrawal invariants under pure Background mode.
 *
 * Legacy Queue claim/heartbeat/dispatch/reclaim/slice tests were removed;
 * Background lifecycle, takeover, 2PC, webhook dedup, Flex fallback,
 * expiry, and billing dedup are covered by `background-*-pg.fixture.ts` and
 * `background-execution.fixture.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { QueryResultRow } from "pg";
import { SliceBudget, TaskLeaseLost, TaskYield } from "@jianify/legato";
import { Database, type Sql } from "../src/db";
import { startBackgroundTask } from "../src/background-runtime";
import { consume, flush, getStatus, MaintenanceContext, reconcile } from "../src/maintenance";
import { createUser } from "../src/management";
import { createApp } from "../src/http";
import { createCloudflareRuntime } from "../src/cloudflare-runtime";
import { SourceError } from "../src/errors";
import {
  commitFactFlush,
  deleteMessages,
  forgetUser,
  getOperation,
  listOperations,
  purgeExpiredInputs,
  stageImport,
} from "../src/facts";
import { flushBlob } from "../src/fact-flush";
import { maintenanceTasks, projectOperation } from "../src/maintenance-task";

const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
const runtime = {
  db,
  env: {
    OPENAI_API_KEY: "local-mock",
    OPENAI_BASE_URL: "https://provider.invalid/v1",
    MAINTENANCE_ENABLED: "true",
    MEMOIA_CONFIG: JSON.stringify({ enable_event_embedding: false }),
  },
  deadline: Date.now() + 180_000,
};
const manualRuntime = {
  ...runtime,
  env: { ...runtime.env, MAINTENANCE_ENABLED: "false" },
};
const projectId = `recovery_${crypto.randomUUID()}`;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`Unexpected outbound fetch in maintenance-recovery test: ${url}`);
};

async function operationState(id: string) {
  const row = (
    await db.query("SELECT * FROM memoia.memory_operations WHERE id=$1", [id])
  ).rows[0];
  return projectOperation(db, row);
}

async function user() {
  const scope = { projectId, userId: crypto.randomUUID() };
  await createUser(db, projectId, { id: scope.userId });
  await db.query(
    "INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')",
    [scope.userId, projectId],
  );
  return scope;
}

async function batch(
  scope: { userId: string; projectId: string },
  kind: "noop" | "added",
) {
  const messageId = crypto.randomUUID();
  const blobId = crypto.randomUUID();
  const factId = crypto.randomUUID();
  await db.query(
    "INSERT INTO memoia.memory_messages(user_id,project_id,source_id,message_id,content_hash,role,occurred_at) VALUES($1,$2,'s',$3,repeat('a',64),'user',now())",
    [scope.userId, projectId, messageId],
  );
  await db.query(
    `INSERT INTO memoia.memory_blobs(id,user_id,project_id,source_id,message_ids,status,fact_completed_at,fact_changes)
     VALUES($3,$1,$2,'s',$4::jsonb,'active',now()-interval '3 minutes',$5::jsonb)`,
    [
      scope.userId,
      projectId,
      blobId,
      JSON.stringify([messageId]),
      JSON.stringify([
        kind === "noop"
          ? { kind: "noop", version: 1 }
          : { kind: "added", fact_id: factId, version: 1 },
      ]),
    ],
  );
  if (kind === "added") {
    await db.query(
      `INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at)
       VALUES($3,$1,$2,$4,'fact',$5::jsonb,now())`,
      [scope.userId, projectId, factId, blobId, JSON.stringify([[messageId]])],
    );
  }
  return blobId;
}

const sourceMessage = (id: string) => ({
  message_id: id,
  role: "user" as const,
  content: `I like tea (${id}).`,
  occurred_at: "2026-11-12T00:00:00Z",
});

try {
  await db.query(
    "INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,$3,'active')",
    [crypto.randomUUID(), projectId, `sk-${projectId}-local`],
  );

  await test("a deletion receipt returns while its user debounce hint is unconfirmed and Cron can seal it", async () => {
    const scope = await user();
    const blobId = await batch(scope, "added");
    const {
      rows: [{ message_id: messageId }],
    } = await db.query(
      "SELECT message_id FROM memoia.memory_messages WHERE user_id=$1 AND project_id=$2",
      [scope.userId, scope.projectId],
    );
    const pending: Promise<unknown>[] = [];
    let rejectDelivery!: (error: Error) => void;
    const delivery = new Promise<never>((_, reject) => {
      rejectDelivery = reject;
    });
    const sent: unknown[] = [];
    const env = {
      ...runtime.env,
      HYPERDRIVE: { connectionString: process.env.MEMOIA_TEST_DATABASE_URL! },
      waitUntil(work: Promise<unknown>) {
        pending.push(work);
      },
      MAINTENANCE_QUEUE: {
        send(message: unknown, options: unknown) {
          sent.push([message, options]);
          return delivery;
        },
      },
    };
    const request = new Request(
      `https://local.test/api/users/${scope.userId}/sources/s/messages`,
      {
        method: "DELETE",
        headers: {
          Authorization: `Bearer sk-${projectId}-local`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          idempotency_key: "retract",
          message_ids: [messageId],
        }),
      },
    );
    const response = createApp(createCloudflareRuntime).fetch(request, env);
    try {
      const result = await Promise.race([
        response,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("HTTP is still waiting for the Queue")),
            3000,
          );
          timer.unref();
        }),
      ]);
      assert.equal(result.status, 200);
      const receipt = (await result.json()) as {
        operation_id: string;
        status: string;
      };
      assert.equal(receipt.status, "completed");
      assert.equal(
        (
          await getOperation(runtime, scope, {
            operationId: receipt.operation_id,
          })
        ).status,
        "completed",
      );
      assert.equal(pending.length, 1);
      assert.deepEqual(sent, [
        [
          { kind: "user", user_id: scope.userId, project_id: projectId },
          { delaySeconds: 30 },
        ],
      ]);
      rejectDelivery(new Error("Queue unavailable"));
      await Promise.all(pending);
      await db.query(
        "UPDATE memoia.memory_blobs SET fact_completed_at=clock_timestamp()-interval '31 seconds' WHERE user_id=$1 AND project_id=$2",
        [scope.userId, projectId],
      );
      await reconcile(runtime);
      const { flushes } = await getStatus(runtime, scope);
      assert.equal(flushes.length, 1);
      assert.ok(
        (await operationState(flushes[0].operation_id)).request.blob_ids.includes(blobId),
      );
    } finally {
      void delivery.catch(() => {});
      rejectDelivery(new Error("Test finished"));
      await Promise.resolve(response).catch(() => {});
      await Promise.allSettled(pending);
    }
  });

  await test("two automatic user wakeups that both see due work register only one flush", async (t) => {
    const scope = await user();
    const blob = await batch(scope, "added");
    await db.query(
      "UPDATE memoia.memory_blobs SET fact_completed_at=clock_timestamp()-interval '31 seconds' WHERE id=$1",
      [blob],
    );
    let bothRead!: () => void;
    const bothSawDue = new Promise<void>((resolve) => {
      bothRead = resolve;
    });
    const query = db.query.bind(db);
    let dueReads = 0;
    t.mock.method(db, "query", async (sql: string, values: unknown[]) => {
      const result = await query(sql, values);
      if (sql.includes(" AS due") && values[0] === scope.userId) {
        assert.ok(result.rows[0].due);
        if (++dueReads === 2) bothRead();
        await bothSawDue;
      }
      return result;
    });
    const wakeup = {
      kind: "user" as const,
      user_id: scope.userId,
      project_id: projectId,
    };
    await Promise.all([consume(runtime, wakeup), consume(runtime, wakeup)]);
    assert.equal((await getStatus(runtime, scope)).flushes.length, 1);
  });

  await test("HTTP retry preserves a terminal maintenance capacity receipt", async () => {
    const scope = await user();
    const blob = await batch(scope, "noop");
    await db.query(
      "UPDATE memoia.memory_blobs SET fact_changes=$2::jsonb WHERE id=$1",
      [blob, JSON.stringify([{ kind: "noop", version: 1, content: "x".repeat(262144) }])],
    );
    const app = createApp(() => ({ ...runtime, ownsDatabase: false }));
    const request = (path: string, body?: unknown) =>
      app.request(
        path,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer sk-${projectId}-local`,
            "Content-Type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        runtime.env,
      );
    const first = await request(`/api/users/${scope.userId}/flush`, {
      idempotency_key: "capacity",
    });
    assert.equal(first.status, 200);
    const original = (await first.json()) as { operation_id: string; error: unknown };
    assert.deepEqual(original.error, {
      code: "maintenance_capacity",
      retryable: false,
    });
    const before = await maintenanceTasks.readInTx(db, original.operation_id);
    const retried = await request(
      `/api/users/${scope.userId}/operations/${original.operation_id}/retry`,
    );
    assert.equal(retried.status, 200);
    assert.deepEqual(await retried.json(), original);
    assert.deepEqual(await maintenanceTasks.readInTx(db, original.operation_id), before);
  });

  await test("HTTP retry observes a terminal failure committed while waiting for its task", async () => {
    const scope = await user();
    await batch(scope, "noop");
    const op = await flush(manualRuntime, scope, "retry-race");
    const first = await maintenanceTasks.claimBackgroundStartInTx(db, op.operation_id, {
      leaseMs: 180_000,
    });
    assert.ok(first?.leaseId);
    assert.equal(
      (
        await maintenanceTasks.failBackgroundInTx(
          db,
          op.operation_id,
          { leaseId: first.leaseId, runAttempt: first.runAttempts },
          { code: "model_unavailable", retryable: true },
          { limit: 1, delays: [0] },
        )
      )?.status,
      "failed",
    );
    const app = createApp(() => ({ ...runtime, ownsDatabase: false }));
    const retry = async () =>
      app.request(
        `/api/users/${scope.userId}/operations/${op.operation_id}/retry`,
        {
          method: "POST",
          headers: { Authorization: `Bearer sk-${projectId}-local` },
        },
        runtime.env,
      );
    let racing: Promise<Response> | undefined;
    try {
      await db.transaction(async (tx) => {
        const holder = (await tx.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        assert.ok(await maintenanceTasks.recoverInTx(tx, op.operation_id));
        const second = await maintenanceTasks.claimBackgroundStartInTx(tx, op.operation_id, {
          leaseMs: 180_000,
        });
        assert.ok(second?.leaseId);
        assert.equal(
          (
            await maintenanceTasks.failBackgroundInTx(
              tx,
              op.operation_id,
              { leaseId: second.leaseId, runAttempt: second.runAttempts },
              { code: "model_unavailable", retryable: false },
              { limit: 1, delays: [0] },
            )
          )?.status,
          "failed",
        );
        racing = retry();
        let waiting = false;
        for (let i = 0; i < 100 && !waiting; i++) {
          const blocked = await db.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))",
            [holder],
          );
          waiting = blocked.rowCount !== 0;
          if (!waiting) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.ok(waiting, "retry must wait for the task holder");
      });
    } finally {
      if (racing) await racing;
    }
    assert.ok(racing);
    const result = await racing;
    assert.equal(result.status, 200);
    assert.deepEqual(((await result.json()) as { error: unknown }).error, {
      code: "model_unavailable",
      retryable: false,
    });
    assert.equal((await maintenanceTasks.readInTx(db, op.operation_id))?.status, "failed");
  });

  await test("receipt reads join Legato state in one query and leave payloads in PostgreSQL", async (t) => {
    const scope = await user();
    await batch(scope, "noop");
    const first = await flush(runtime, scope, "page-one");
    await batch(scope, "noop");
    await flush(runtime, scope, "page-two");
    await db.query(
      `UPDATE memoia.queue_tasks SET execution_state='{"checkpoint":"private"}' WHERE id=$1`,
      [first.operation_id],
    );
    const appended = await stageImport(runtime, scope, {
      source_id: "s",
      idempotency_key: "private-input",
      messages: [sourceMessage("private")],
    });
    const statement = db.query.bind(db);
    const reads: string[] = [];
    t.mock.method(
      db,
      "query",
      async (...args: Parameters<Database["query"]>) => {
        const result = await statement(...args);
        if (args[0].includes("LEFT JOIN memoia.queue_tasks")) {
          reads.push(args[0]);
          for (const row of result.rows) {
            assert.equal(row.request?.messages, undefined);
            assert.equal(row.execution_state, undefined);
            assert.equal(row.task_execution_state, undefined);
          }
        }
        return result;
      },
    );
    assert.equal((await getStatus(runtime, scope)).flushes.length, 2);
    assert.equal((await listOperations(runtime, scope)).length, 3);
    assert.deepEqual(
      await getOperation(runtime, scope, { key: "private-input" }),
      appended,
    );
    assert.equal(reads.length, 3);
  });

  await test("receipt already read with its Task stays consistent across permanent forgetting", async (t) => {
    const scope = await user();
    await batch(scope, "noop");
    const receipt = await flush(runtime, scope, "forget-during-read");
    const statement = db.query.bind(db);
    let forgotten = false;
    t.mock.method(
      db,
      "query",
      async (...args: Parameters<Database["query"]>) => {
        const result = await statement(...args);
        if (!forgotten && args[1]?.[2] === receipt.operation_id) {
          forgotten = true;
          await forgetUser(runtime, scope);
        }
        return result;
      },
    );
    assert.deepEqual(
      await getOperation(runtime, scope, { operationId: receipt.operation_id }),
      receipt,
    );
    assert.ok(forgotten);
    await assert.rejects(
      getOperation(runtime, scope, { operationId: receipt.operation_id }),
      (error) => error instanceof SourceError && error.status === 404,
    );
  });

  for (const { sameRange, withdraw } of [
    { sameRange: true, withdraw: false },
    { sameRange: false, withdraw: false },
    { sameRange: true, withdraw: true },
    { sameRange: false, withdraw: true },
  ]) {
    await test(
      `a concurrent same-key Fact seal ${sameRange ? "replays one task" : "rejects an overlapping range"}${withdraw ? " after withdrawal" : ""}`,
      async (t) => {
        const scope = await user();
        const ids: string[] = [];
        for (const id of ["first", "second"]) {
          const append = await stageImport(runtime, scope, {
            source_id: "s",
            idempotency_key: `stage-${id}`,
            messages: [sourceMessage(id)],
          });
          ids.push(append.operation_id);
        }
        const input = { idempotency_key: "seal", append_operation_ids: ids };
        const racingDb = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
        const transaction = racingDb.transaction.bind(racingDb);
        let winner: Awaited<ReturnType<typeof flushBlob>> | undefined;
        t.mock.method(racingDb, "transaction", ((run, options) =>
          transaction(
            (tx) =>
              run({
                query: async <T extends QueryResultRow>(
                  sql: string,
                  values?: unknown[],
                ) => {
                  const result = await tx.query<T>(sql, values);
                  if (!winner && sql.includes("idempotency_key=$3")) {
                    assert.equal(result.rowCount, 0);
                    winner = await flushBlob(manualRuntime, scope, "s", input);
                    if (withdraw) {
                      await deleteMessages(runtime, scope, "s", {
                        idempotency_key: "withdraw-first",
                        message_ids: ["first"],
                        allow_model_calls: false,
                      });
                      winner = await getOperation(runtime, scope, {
                        operationId: winner.operation_id,
                      });
                    }
                  }
                  return result;
                },
              }),
            options,
          )) as typeof db.transaction);
        try {
          const racing = flushBlob({ ...manualRuntime, db: racingDb }, scope, "s", {
            ...input,
            append_operation_ids: sameRange ? [...ids].reverse() : [ids[0]],
          });
          if (sameRange) assert.deepEqual(await racing, winner);
          else
            await assert.rejects(racing, {
              code: "idempotency_conflict",
              status: 409,
            });
          assert.ok(winner);
          assert.equal(winner.status, withdraw ? "failed" : "processing");
          if (withdraw) {
            assert.deepEqual(winner.error, {
              code: "input_withdrawn",
              retryable: false,
            });
            await assert.rejects(
              flushBlob(manualRuntime, scope, "s", { ...input, idempotency_key: "new" }),
              { code: "input_withdrawn", status: 409, retryable: false },
            );
            assert.equal((await operationState(ids[1])).status, "staged");
          }
          const tasks = await db.query(
            "SELECT id, execution_mode FROM memoia.queue_tasks WHERE user_id=$1 AND biz_params->>'project_id'=$2 AND type='fact_flush'",
            [scope.userId, scope.projectId],
          );
          assert.deepEqual(tasks.rows, [
            { id: winner.operation_id, execution_mode: "background" },
          ]);
          const assigned = await db.query(
            "SELECT id FROM memoia.memory_operations WHERE fact_flush_id=$1 AND kind='append' ORDER BY id",
            [winner.operation_id],
          );
          assert.deepEqual(
            assigned.rows.map((row) => row.id),
            withdraw ? [] : [...ids].sort(),
          );
        } finally {
          await racingDb.close();
        }
      },
    );
  }

  await test("expired unsealed append is named without taking ownership of its healthy sibling", async () => {
    const scope = await user();
    const append = (id: string) =>
      stageImport(runtime, scope, {
        source_id: "s",
        idempotency_key: id,
        messages: [sourceMessage(id)],
      });
    const old = await append("old");
    const current = await append("current");
    await db.query(
      "UPDATE memoia.memory_operations SET input_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [old.operation_id],
    );
    await purgeExpiredInputs(runtime);
    await assert.rejects(
      flushBlob(manualRuntime, scope, "s", {
        idempotency_key: "combined",
        append_operation_ids: [old.operation_id, current.operation_id],
      }),
      { code: "expired_append_inputs", appendOperationIds: [old.operation_id] },
    );
    assert.equal((await operationState(current.operation_id)).fact_flush_id, null);
    const valid = await flushBlob(manualRuntime, scope, "s", {
      idempotency_key: "current-only",
      append_operation_ids: [current.operation_id],
    });
    const task = await maintenanceTasks.readInTx(db, valid.operation_id);
    assert.equal(task?.executionMode, "background");
  });

  await test("Fact commit rolls back when input expires after its Fact inserts (Background owner)", async (t) => {
    const scope = await user();
    const staged = await stageImport(runtime, scope, {
      source_id: "s",
      idempotency_key: "expiring-bg",
      messages: [sourceMessage("expiring-bg")],
    });
    const flushOp = await flushBlob(manualRuntime, scope, "s", {
      idempotency_key: "seal-expiring-bg",
      append_operation_ids: [staged.operation_id],
    });
    const internalBlobId = (await operationState(staged.operation_id)).blob_id as string;
    const claimed = await maintenanceTasks.claimBackgroundStartInTx(db, flushOp.operation_id, {
      leaseMs: 180_000,
    });
    assert.ok(claimed?.leaseId);
    const owner = { leaseId: claimed.leaseId, runAttempt: claimed.runAttempts };
    const factPrepared = {
      input_revision: "0",
      facts: [{
        id: crypto.randomUUID(),
        content: "Likes tea",
        subject: "user",
        reporter: "user",
        certainty: "asserted" as const,
        support_groups: [["expiring-bg"]],
        fact_time: null,
        occurred_at: "2026-11-12T00:00:00Z",
      }],
      vectors: [null],
    };
    await db.query(
      `UPDATE memoia.memory_operations
          SET request = jsonb_set(request, '{fact_prepared}', $2::jsonb)
        WHERE id=$1`,
      [staged.operation_id, JSON.stringify(factPrepared)],
    );
    const expiryDb = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
    let expired = false;
    const originalTx = db.transaction.bind(db);
    t.mock.method(db, "transaction", ((run, options) =>
      originalTx((tx) =>
        run({
          query: async <T extends QueryResultRow>(sql: string, values?: unknown[]) => {
            const result = await tx.query<T>(sql, values);
            if (
              !expired &&
              sql.trimStart().startsWith("INSERT INTO memoia.memory_facts") &&
              values?.includes(internalBlobId)
            ) {
              expired = true;
              await expiryDb.query(
                "UPDATE memoia.memory_operations SET input_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
                [staged.operation_id],
              );
              await purgeExpiredInputs({ ...manualRuntime, db: expiryDb });
            }
            return result;
          },
        }),
      options)) as typeof db.transaction);
    try {
      const budget = new SliceBudget(Date.now(), undefined, Date.now, undefined, undefined, false);
      await assert.rejects(
        commitFactFlush(
          manualRuntime,
          scope,
          flushOp.operation_id,
          owner,
          budget,
          [{
            id: staged.operation_id,
            blob_id: internalBlobId,
            prepared: factPrepared,
            maintenance_effort: null,
          }],
        ),
        (err) => err instanceof TaskYield,
      );
      assert.equal(expired, true);
      assert.equal(
        (await db.query("SELECT 1 FROM memoia.memory_facts WHERE blob_id=$1", [internalBlobId])).rowCount,
        0,
      );
      assert.equal(
        (await db.query(
          "SELECT processed FROM memoia.memory_messages WHERE user_id=$1 AND project_id=$2 AND source_id='s' AND message_id='expiring-bg'",
          [scope.userId, scope.projectId],
        )).rows[0]?.processed,
        false,
      );
      assert.equal(
        (await db.query("SELECT fact_completed_at FROM memoia.memory_blobs WHERE id=$1", [internalBlobId])).rows[0]?.fact_completed_at,
        null,
      );
      const failedAppend = await operationState(staged.operation_id);
      assert.equal(failedAppend.status, "failed");
      assert.equal(failedAppend.error.code, "input_required");
      assert.equal(failedAppend.request.messages, undefined);
      const failedTask = await maintenanceTasks.readInTx(db, flushOp.operation_id);
      assert.equal(failedTask?.status, "failed");
      assert.equal(failedTask?.resultCode, "input_required");
    } finally {
      await expiryDb.close();
    }
  });

  async function seedDerivedFact(
    scope: { userId: string; projectId: string },
    msgId: string,
    content: string,
  ) {
    const blobId = crypto.randomUUID();
    const factId = crypto.randomUUID();
    await db.query(
      "INSERT INTO memoia.memory_messages(user_id,project_id,source_id,message_id,content_hash,role,occurred_at,processed) VALUES($1,$2,'s',$3,repeat('a',64),'user',now(),true)",
      [scope.userId, scope.projectId, msgId],
    );
    await db.query(
      `INSERT INTO memoia.memory_blobs(id,user_id,project_id,source_id,message_ids,status,fact_completed_at,fact_changes)
       VALUES($3,$1,$2,'s',$4::jsonb,'active',now()-interval '3 minutes',$5::jsonb)`,
      [
        scope.userId,
        scope.projectId,
        blobId,
        JSON.stringify([msgId]),
        JSON.stringify([{ kind: "added", fact_id: factId, version: 1 }]),
      ],
    );
    await db.query(
      `INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at)
       VALUES($3,$1,$2,$4,$5,$6::jsonb,now())`,
      [scope.userId, scope.projectId, factId, blobId, content, JSON.stringify([[msgId]])],
    );
    await db.query(
      "INSERT INTO memoia.memory_user_states (user_id,project_id,version) VALUES ($1,$2,1) ON CONFLICT (user_id,project_id) DO NOTHING",
      [scope.userId, scope.projectId],
    );
    return { blobId, factId };
  }

  for (const kind of ["event", "profile"] as const) {
    await test(`a withdrawal committed after a ${kind} statement began prevents stale publication (Background owner)`, async (t) => {
      const scope = await user();
      const { blobId, factId } = await seedDerivedFact(scope, `withdrawn-${kind}`, "Went to a library");
      const op = await flush(manualRuntime, scope, `derive-${kind}`);
      const claimed = await maintenanceTasks.claimBackgroundStartInTx(db, op.operation_id, { leaseMs: 180_000 });
      assert.ok(claimed?.leaseId);
      const owner = { leaseId: claimed.leaseId, runAttempt: claimed.runAttempts };
      const budget = new SliceBudget(Date.now(), undefined, Date.now, undefined, undefined, false);
      const ctx = new MaintenanceContext(
        manualRuntime,
        {
          ...scope,
          id: op.operation_id,
          owner: owner.leaseId,
          blobIds: [blobId],
          changes: [{ kind: "added", fact_id: factId, version: 1 }],
          initialVersion: "1",
        },
        () => budget.assertActive(),
        () => budget.assertActive(),
        undefined,
        () => budget.assertActive(),
        owner,
      );
      await ctx.prepare();
      await ctx.readChanges();
      if (kind === "event") {
        await ctx.stage("events", [{ action: "upsert", content: "Went to the library on 2025-01-01", fact_ids: [factId] }]);
      } else {
        await ctx.stage("profiles", [{ action: "upsert", content: "Enjoys library visits", topic: "interests_hobbies", sub_topic: "reading", fact_ids: [factId] }]);
      }
      const table = kind === "event" ? "user_events" : "user_profiles";
      const withdrawDb = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
      const withdrawTx = withdrawDb.transaction.bind(withdrawDb);
      let held!: (pid: number) => void;
      const holding = new Promise<number>((resolve) => { held = resolve; });
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let versionWrites = 0;
      let publicationBlocked = false;
      t.mock.method(withdrawDb, "transaction", (async (fn, options) =>
        withdrawTx(async (tx) => {
          let advanced = false;
          const res = await fn({
            query: (async (sql, values) => {
              const row = await tx.query(sql, values);
              if (sql.includes("INSERT INTO memoia.memory_user_states") && sql.includes("SET version=old.version+1") && row.rowCount === 1) {
                advanced = true;
                versionWrites++;
              }
              return row;
            }) as Sql["query"],
          });
          if (advanced) {
            held((await tx.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
            await released;
          }
          return res;
        }, options)) as typeof withdrawDb.transaction);
      let withdrawing: ReturnType<typeof deleteMessages> | undefined;
      const originalWriteTx = db.transaction.bind(db);
      t.mock.method(db, "transaction", ((fn, options) =>
        originalWriteTx((tx) =>
          fn({
            query: (async (sql, values) => {
              if (!sql.includes(`INSERT INTO memoia.${table}`) || withdrawing) return tx.query(sql, values);
              withdrawing = deleteMessages({ ...manualRuntime, db: withdrawDb }, scope, "s", {
                idempotency_key: `withdraw-${kind}`,
                message_ids: [`withdrawn-${kind}`],
              });
              const blocker = await Promise.race([holding, withdrawing.then(() => null)]);
              assert.ok(blocker, "Withdrawal committed without pausing at its version write");
              const writer = (await tx.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
              const writing = tx.query(sql, values);
              try {
                for (let i = 0; i < 60; i++) {
                  const wait = await db.query("SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS blocked", [blocker, writer]);
                  if (wait.rows[0].blocked) {
                    publicationBlocked = true;
                    break;
                  }
                  await new Promise((resolve) => setTimeout(resolve, 10));
                }
              } finally {
                release();
                await writing.catch(() => undefined);
              }
              return writing;
            }) as Sql["query"],
          }),
        options)) as typeof db.transaction);
      try {
        await assert.rejects(ctx.commit(false), (err: any) => err?.code === "maintenance_read_conflict");
        assert.equal(versionWrites, 1);
        assert.ok(publicationBlocked, `${table} publication did not wait on the withdrawal transaction`);
        assert.equal((await withdrawing)?.status, "completed");
        assert.equal((await db.query(`SELECT id FROM memoia.${table} WHERE user_id=$1 AND project_id=$2`, [scope.userId, scope.projectId])).rowCount, 0);
        if (kind === "profile") {
          assert.equal((await db.query("SELECT id FROM memoia.memory_profile_revisions WHERE user_id=$1 AND project_id=$2", [scope.userId, scope.projectId])).rowCount, 0);
        }
      } finally {
        release();
        await withdrawing?.catch(() => undefined);
        await withdrawDb.close();
      }
    });
  }

  for (const kind of ["profile", "event"] as const) {
    await test(`permanent forgetting completes during ${kind} publication (Background owner)`, async (t) => {
      const scope = await user();
      const { blobId, factId } = await seedDerivedFact(scope, `forget-${kind}`, "Went to a library");
      const op = await flush(manualRuntime, scope, `forget-during-${kind}`);
      const claimed = await maintenanceTasks.claimBackgroundStartInTx(db, op.operation_id, { leaseMs: 180_000 });
      assert.ok(claimed?.leaseId);
      const owner = { leaseId: claimed.leaseId, runAttempt: claimed.runAttempts };
      const budget = new SliceBudget(Date.now(), undefined, Date.now, undefined, undefined, false);
      const ctx = new MaintenanceContext(
        manualRuntime,
        {
          ...scope,
          id: op.operation_id,
          owner: owner.leaseId,
          blobIds: [blobId],
          changes: [{ kind: "added", fact_id: factId, version: 1 }],
          initialVersion: "1",
        },
        () => budget.assertActive(),
        () => budget.assertActive(),
        undefined,
        () => budget.assertActive(),
        owner,
      );
      await ctx.prepare();
      await ctx.readChanges();
      if (kind === "event") {
        await ctx.stage("events", [{ action: "upsert", content: "Visited a library", fact_ids: [factId] }]);
      } else {
        await ctx.stage("profiles", [{ action: "upsert", content: "Enjoys library visits", topic: "interests_hobbies", sub_topic: "reading", fact_ids: [factId] }]);
      }
      const suffix = crypto.randomUUID().replaceAll("-", "");
      const func = `memoia.test_pause_${suffix}`;
      const trigger = `test_pause_${suffix}`;
      const gateKey = Math.floor(Math.random() * 1000000000) + 1000000000;
      const gateDb = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
      const forgetDb = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const gateLocked = new Promise<void>((resolve) => { locked = resolve; });
      let gate: Promise<void> | undefined;
      let forgetting: ReturnType<typeof forgetUser> | undefined;
      const table = kind === "profile" ? "user_profiles" : "user_events";
      const waitFor = async (condition: () => Promise<boolean>, message: string) => {
        for (let i = 0; i < 200; i++) {
          if (await condition()) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.fail(message);
      };
      try {
        await db.query(`CREATE FUNCTION ${func}() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(${gateKey}); RETURN NEW; END $$`);
        await db.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON memoia.memory_user_states
          FOR EACH ROW WHEN (OLD.user_id = '${scope.userId}'::uuid) EXECUTE FUNCTION ${func}()`);
        gate = gateDb.transaction(async (tx) => {
          await tx.query("SELECT pg_advisory_xact_lock($1)", [gateKey]);
          locked();
          await released;
        });
        await gateLocked;
        const query = db.query.bind(db);
        const originalWriteTx = db.transaction.bind(db);
        t.mock.method(db, "transaction", ((fn, options) =>
          originalWriteTx((tx) =>
            fn({
              query: (async (sql, values) => {
                if (sql.includes(`INSERT INTO memoia.${table}`) && !forgetting) {
                  const publishing = tx.query(sql, values);
                  try {
                    await waitFor(async () => Boolean((await query(
                      "SELECT 1 FROM pg_stat_activity WHERE wait_event='advisory' AND query LIKE '%current_facts AS%'",
                    )).rowCount), "publication did not reach the state update");
                    forgetting = forgetUser({ ...manualRuntime, db: forgetDb }, scope);
                    void forgetting.catch(() => undefined);
                    await waitFor(async () => Boolean((await query(
                      "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'DELETE FROM memoia.users%'",
                    )).rowCount), "forgetting did not reach the concurrent deletion");
                  } finally {
                    release();
                    await gate;
                  }
                  return publishing;
                }
                return tx.query(sql, values);
              }) as typeof tx.query,
            }),
          options)) as typeof db.transaction);
        try {
          await ctx.commit(false);
        } catch (error) {
          if (!(error instanceof TaskLeaseLost)) throw error;
        }
        assert.ok(forgetting, "permanent forgetting was started during publication");
        assert.deepEqual(await forgetting, { user_id: scope.userId, forgotten: true });
        for (const tname of ["users", "user_profiles", "user_events", "memory_profile_revisions"])
          assert.equal((await db.query(`SELECT 1 FROM memoia.${tname} WHERE ${tname === "users" ? "id" : "user_id"}=$1 AND project_id=$2`, [scope.userId, scope.projectId])).rowCount, 0);
        assert.equal((await db.query("SELECT 1 FROM memoia.memory_user_tombstones WHERE user_id=$1 AND project_id=$2", [scope.userId, scope.projectId])).rowCount, 1);
      } finally {
        release();
        await gate?.catch(() => undefined);
        await forgetting?.catch(() => undefined);
        await db.query(`DROP TRIGGER IF EXISTS ${trigger} ON memoia.memory_user_states`).catch(() => undefined);
        await db.query(`DROP FUNCTION IF EXISTS ${func}()`).catch(() => undefined);
        await gateDb.close();
        await forgetDb.close();
      }
    });
  }

  await test("withdrawal committed after fact prefetch and before claim sends zero stale request and remaining input proceeds", async (t) => {
    const scope = await user();
    const appendA = await stageImport(manualRuntime, scope, {
      source_id: "s",
      idempotency_key: "prefetch-a",
      messages: [sourceMessage("prefetch-a")],
    });
    const appendB = await stageImport(manualRuntime, scope, {
      source_id: "s",
      idempotency_key: "prefetch-b",
      messages: [sourceMessage("prefetch-b")],
    });
    const sealed = await flushBlob(manualRuntime, scope, "s", {
      idempotency_key: "prefetch-seal",
      append_operation_ids: [appendA.operation_id, appendB.operation_id],
    });
    const withdrawDb = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
    let withdrew = false;
    const sentBodies: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/v1/responses")) {
        sentBodies.push(String(init?.body ?? ""));
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        const corr = parsed?.metadata?.memoia_call_id;
        return new Response(JSON.stringify({ id: `resp_prefetch_${sentBodies.length}`, object: "response", status: "queued", output: [], metadata: { memoia_call_id: corr } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch in prefetch withdrawal test: ${url}`);
    };
    const origTx = db.transaction.bind(db);
    t.mock.method(db, "transaction", ((fn, options) =>
      origTx(async (tx) => {
        if (!withdrew) {
          withdrew = true;
          await deleteMessages({ ...manualRuntime, db: withdrawDb }, scope, "s", {
            idempotency_key: "withdraw-prefetch-a",
            message_ids: ["prefetch-a"],
            allow_model_calls: true,
          });
        }
        return fn(tx);
      }, options)) as typeof db.transaction);
    try {
      await startBackgroundTask(runtime, sealed.operation_id);
      assert.equal(withdrew, true);
      assert.equal(sentBodies.length, 0, "stale prefetched input must not send a model request");
      const afterFirst = await maintenanceTasks.readInTx(db, sealed.operation_id);
      assert.equal(afterFirst?.status, "retry_wait");
      assert.equal(afterFirst?.resultCode, "input_revision_changed");
      await db.query(
        "UPDATE memoia.queue_tasks SET next_run_at=clock_timestamp()-interval '1 second' WHERE id=$1",
        [sealed.operation_id],
      );
      await startBackgroundTask(runtime, sealed.operation_id);
      assert.equal(sentBodies.length, 1, "remaining input B must proceed on next round");
      assert.ok(!sentBodies[0].includes("prefetch-a"), "withdrawn input A must not appear in next round");
      assert.ok(sentBodies[0].includes("prefetch-b"), "remaining input B must appear in next round");
    } finally {
      globalThis.fetch = origFetch;
      await withdrawDb.close();
    }
  });
} finally {
  globalThis.fetch = originalFetch;
  await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [
    projectId,
  ]);
  await db.close();
}
