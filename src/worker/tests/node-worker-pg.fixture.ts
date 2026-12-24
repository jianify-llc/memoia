import { test } from "node:test";
import assert from "node:assert/strict";
import { Database, DatabaseUnavailableError } from "../src/db";
import {
  MaintenanceContext,
  flush,
  pollMaintenance,
  type Claim,
} from "../src/maintenance";
import { reconcileBackgroundTasks } from "../src/background-runtime";
import { createUser } from "../src/management";
import { startMaintenanceWorker } from "../src/maintenance-worker";
import { maintenanceTasks } from "../src/maintenance-task";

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
const projectId = `node_worker_${crypto.randomUUID()}`;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  throw new Error(`Unexpected outbound fetch in node-worker-pg test: ${url}`);
};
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
  kind: "noop" | "added" = "noop",
) {
  const messageId = crypto.randomUUID(),
    blobId = crypto.randomUUID(),
    factId = crypto.randomUUID();
  await db.query(
    "INSERT INTO memoia.memory_messages(user_id,project_id,source_id,message_id,content_hash,role,occurred_at) VALUES($1,$2,'s',$3,repeat('a',64),'user',now())",
    [scope.userId, projectId, messageId],
  );
  await db.query(
    `INSERT INTO memoia.memory_blobs(id,user_id,project_id,source_id,message_ids,status,fact_completed_at,fact_changes) VALUES($3,$1,$2,'s',$4::jsonb,'active',now()-interval '3 minutes',$5::jsonb)`,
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
  if (kind === "added")
    await db.query(
      `INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at) VALUES($3,$1,$2,$4,'fact',$5::jsonb,now())`,
      [scope.userId, projectId, factId, blobId, JSON.stringify([[messageId]])],
    );
  return blobId;
}
const task = (id: string) =>
  db.transaction((tx) => maintenanceTasks.readInTx(tx, id));
const response = (metadata?: Record<string, unknown>) =>
  Response.json({
    id: `resp_${crypto.randomUUID()}`,
    object: "response",
    created_at: 1,
    status: "completed",
    error: null,
    incomplete_details: null,
    model: "gpt-6-luna",
    ...(metadata ? { metadata } : {}),
    output: [
      {
        type: "message",
        id: "msg",
        role: "assistant",
        content: [{ type: "output_text", text: "Done", annotations: [] }],
        status: "completed",
      },
    ],
    usage: {
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  });
const billingId = crypto.randomUUID();
try {
  await db.query(
    "INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,'local','active')",
    [crypto.randomUUID(), projectId],
  );
  await db.query(
    "INSERT INTO memoia.billings(id,usage_left) VALUES($1,100000)",
    [billingId],
  );
  await db.query(
    "INSERT INTO memoia.project_billings(project_id,billing_id) VALUES($1,$2)",
    [projectId, billingId],
  );
  await test("Node automatically seals a due noop into Background and executes without model calls", async () => {
    const scope = await user();
    const blob = await batch(scope);
    globalThis.fetch = async () => {
      throw Error("unexpected model call");
    };
    await pollMaintenance(runtime);
    const { rows: [op] } = await db.query(
      "SELECT id FROM memoia.memory_operations WHERE user_id=$1 AND project_id=$2 AND kind='flush'",
      [scope.userId, projectId],
    );
    assert.ok(op);
    const result = await task(op.id);
    assert.equal(result?.status, "succeeded");
    assert.deepEqual(result?.result?.blob_ids, [blob]);
  });
  await test("Node Background sweep honors next_run_at", async () => {
    const ready = await user(),
      delayed = await user();
    await batch(ready);
    await batch(delayed);
    const a = await flush(manualRuntime, ready, "ready"),
      b = await flush(manualRuntime, delayed, "delayed");
    await db.query(
      "UPDATE memoia.queue_tasks SET next_run_at=clock_timestamp()+interval '1 hour' WHERE id=$1",
      [b.operation_id],
    );
    assert.equal((await task(a.operation_id))?.status, "pending");
    assert.equal((await task(b.operation_id))?.status, "pending");
    await reconcileBackgroundTasks(runtime, 10);
    const aAfterFirst = await task(a.operation_id);
    assert.equal(aAfterFirst?.status, "succeeded");
    assert.equal(aAfterFirst?.runAttempts, 1);
    assert.equal((await task(b.operation_id))?.status, "pending");
    await db.query(
      "UPDATE memoia.queue_tasks SET next_run_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [b.operation_id],
    );
    await reconcileBackgroundTasks(runtime, 10);
    assert.equal((await task(b.operation_id))?.status, "succeeded");
    assert.equal((await task(a.operation_id))?.runAttempts, aAfterFirst?.runAttempts);
  });
  await test("Background owner check rejects stale writer after lease takeover", async () => {
    const a = await user();
    await batch(a);
    const a1 = await flush(manualRuntime, a, "one");
    const claimed = await db.transaction((tx) =>
      maintenanceTasks.claimBackgroundStartInTx(tx, a1.operation_id, { leaseMs: 180_000 }),
    );
    assert.ok(claimed?.leaseId);
    const row = (
      await db.query("SELECT * FROM memoia.memory_operations WHERE id=$1", [
        a1.operation_id,
      ])
    ).rows[0];
    const claim: Claim = {
      ...a,
      id: row.id,
      owner: claimed.leaseId,
      blobIds: row.request.blob_ids,
      changes: [],
    };
    const context = new MaintenanceContext(
      runtime,
      claim,
      async () => {},
      undefined,
      undefined,
      undefined,
      { leaseId: claimed.leaseId, runAttempt: claimed.runAttempts },
    );
    await context.prepare();
    const successor = crypto.randomUUID();
    await db.query(
      "UPDATE memoia.queue_tasks SET lease_id=$2,run_attempts=run_attempts+1 WHERE id=$1",
      [a1.operation_id, successor],
    );
    await assert.rejects(context.commit(), /no longer owns/i);
    assert.equal((await task(a1.operation_id))?.leaseId, successor);
    await db.query(
      "UPDATE memoia.queue_tasks SET next_run_at=clock_timestamp()+interval '1 day' WHERE id=$1",
      [a1.operation_id],
    );
  });
  await test("stopping drains an in-flight task without making it fail", async () => {
    const scope = await user();
    await batch(scope, "added");
    const op = await flush(manualRuntime, scope, "drain");
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const storedResponses = new Map<string, Record<string, unknown>>();
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (method === "GET") {
        const match = /\/v1\/responses\/([^/]+)$/.exec(url);
        if (match && storedResponses.has(match[1]!)) {
          return Response.json(storedResponses.get(match[1]!));
        }
        return Response.json({ error: { message: "Not found" } }, { status: 404 });
      }
      const rawBody = typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "{}";
      const reqBody = JSON.parse(rawBody) as { metadata?: Record<string, unknown> };
      entered();
      await gate;
      const res = response(reqBody.metadata);
      const body = (await res.clone().json()) as { id: string };
      storedResponses.set(body.id, body);
      return res;
    };
    const worker = startMaintenanceWorker(runtime.env, db, {
      concurrency: 1,
      pollIntervalMs: 20,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        waiting,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(Error("model was not reached")),
            5000,
          );
        }),
      ]);
      assert.equal(await worker.stop(20), false);
      const inFlight = await task(op.operation_id);
      assert.equal(inFlight?.status, "running");
      assert.equal(inFlight?.failureCount, 0);
      release();
      assert.equal(await worker.stop(5000), true);
      const afterSubmit = await task(op.operation_id);
      assert.equal(afterSubmit?.status, "model_running");
      assert.equal(afterSubmit?.failureCount, 0);
      await db.query(
        "UPDATE memoia.queue_tasks SET next_run_at=clock_timestamp() WHERE id=$1 AND status='model_running'",
        [op.operation_id],
      );
      await reconcileBackgroundTasks(runtime, 10);
      assert.equal((await task(op.operation_id))?.status, "succeeded");
    } finally {
      if (timer) clearTimeout(timer);
      release();
      await worker.stop(5000);
    }
  });
  await test("input cleanup failure does not starve ready tasks", async (t) => {
    const scope = await user();
    await batch(scope);
    const op = await flush(manualRuntime, scope, "cleanup-contention");
    assert.equal((await task(op.operation_id))?.status, "pending");
    const statement = db.query.bind(db);
    let cleanupAttempts = 0;
    let usageCleanupAttempts = 0;
    t.mock.method(db, "query", async (...args: Parameters<Database["query"]>) => {
      if (args[2] === "purge_expired_inputs") {
        cleanupAttempts++;
        throw new Error("local cleanup failure");
      }
      if (args[0].includes("DELETE FROM memoia.usage_counters")) usageCleanupAttempts++;
      return statement(...args);
    });
    const worker = startMaintenanceWorker(runtime.env, db, {
      pollIntervalMs: 20,
    });
    try {
      const deadline = Date.now() + 5000;
      while (
        (await task(op.operation_id))?.status !== "succeeded" &&
        Date.now() < deadline
      )
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal((await task(op.operation_id))?.status, "succeeded");
      assert.equal(cleanupAttempts, 1);
      assert.equal(usageCleanupAttempts, 1);
    } finally {
      assert.equal(await worker.stop(5000), true);
    }
  });
  await test("paused Node polling never touches the database", async () => {
    const paused = {
      ...runtime,
      db: {
        query: async () => {
          throw Error("unexpected database access");
        },
      } as unknown as Database,
      env: { ...runtime.env, MEMOIA_WRITES_ENABLED: "false" },
    };
    await pollMaintenance(paused);
  });
} finally {
  globalThis.fetch = originalFetch;
  await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [
    projectId,
  ]);
  await db.query("DELETE FROM memoia.billings WHERE id=$1", [billingId]);
  await db.close();
}
