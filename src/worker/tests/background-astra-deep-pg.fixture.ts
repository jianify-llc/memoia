/**
 * Deep isolated PG17 fault regressions for task_84fe2de162e1:
 *   1. Dual-append keep-one / withdraw-one (allow=true), embedding batch-1/batch-2
 *      pause with withdrawal, forgetUser, and same-ID takeover, cross-segment
 *      read_messages across turns (without stage_facts) isolated from unsealed 3rd append.
 *   2. Cross-batch maintenance reads Fact A -> withdraw A BEFORE checkpoint save
 *      (checkModelInput fence) and AFTER save (withdrawDerived), mixed-page B actual
 *      completion, partial input expiry with existing tool text checking BOTH tables.
 *   3. Late R1 webhook on expired prepared Turn 2 (must NOT bump run_attempts or extend
 *      lease, Cron immediately advances Turn 2; also test racing yieldExpiredLease),
 *      submitting unbound zero auto-resend, bounded consecutive 404 exhaustion, and
 *      embedding batch 2 failure reusing batch 1 prefix on retry without re-POSTing.
 *   4. Partial publish (`agent_completed`, Event written, Profile missing) + 404 recovery,
 *      all-written-not-completed recovery (Event/Vector/Revision/Receipt once), suspended
 *      project on already-prepared task -> resume on active, and Item 12 controlled call
 *      log + known `pendingBindResponseId` reconciliation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Database } from "../src/db.js";
import { createApp } from "../src/http.js";
import { reconcileBackgroundTasks, startBackgroundTask } from "../src/background-runtime.js";
import { createLegatoBackgroundPort, maintenanceTasks } from "../src/maintenance-task.js";
import { processBackgroundResponse } from "../src/openai-background.js";
import { deleteMessages, forgetUser, purgeExpiredInputs } from "../src/facts.js";
import { recordUsageOnce } from "../src/models.js";
import { createRuntime, type Runtime, type RuntimeEnv } from "../src/runtime.js";
import OpenAI from "openai";

const dbUrl = process.env.MEMOIA_TEST_DATABASE_URL!;
const TEST_SECRET_RAW = Buffer.from("memoia-deep-secret-32bytes-xxxxx").toString("base64");
const TEST_WEBHOOK_SECRET = `whsec_${TEST_SECRET_RAW}`;
const ROOT_TOKEN = "root-synthetic-deep-token";

const TEST_MEMOIA_CONFIG = JSON.stringify({
  best_llm_model: "gpt-6-luna",
  llm_reasoning_effort: "high",
  language: "zh",
  use_timezone: "UTC",
  embedding_provider: "openai",
  embedding_model: "text-embedding-3-large",
  embedding_dim: 1536,
  embedding_batch_size: 2,
  embedding_max_token_size: 8192,
  enable_event_embedding: true,
  overwrite_user_profiles: [
    { topic: "interests_hobbies", description: null, sub_topics: [{ name: "overview" }] },
  ],
  event_tags: [],
  source_max_input_tokens: 16384,
  source_context_window_tokens: 131072,
  source_output_reserve_tokens: 32768,
});

function signWebhook(body: string) {
  const secretRaw = TEST_WEBHOOK_SECRET.replace(/^whsec_/, "");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const webhookId = `msg_${crypto.randomUUID().replace(/-/g, "")}`;
  const sig = createHmac("sha256", Buffer.from(secretRaw, "base64"))
    .update(`${webhookId}.${timestamp}.${body}`)
    .digest("base64");
  return {
    "webhook-id": webhookId,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${sig}`,
    "content-type": "application/json",
  };
}

function unitVector(dim = 1536): number[] {
  const v = new Array<number>(dim).fill(0);
  v[0] = 1;
  return v;
}

async function withTempDatabase(fn: (connStr: string, db: Database) => Promise<void>) {
  const dbName = `memoia_deep_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const adminUrl = new URL(dbUrl);
  adminUrl.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();

  const testUrl = new URL(dbUrl);
  testUrl.pathname = `/${dbName}`;
  const connStr = testUrl.toString();
  const setupPool = new pg.Pool({ connectionString: connStr, max: 4 });
  const migDir = fileURLToPath(new URL("../migrations", import.meta.url));
  const files = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
  for (const file of files) {
    await setupPool.query(readFileSync(join(migDir, file), "utf8"));
  }
  await setupPool.end();

  const db = new Database(connStr);
  try {
    await fn(connStr, db);
  } finally {
    await db.close().catch(() => {});
    const clean = new pg.Client({ connectionString: adminUrl.toString() });
    await clean.connect();
    await clean.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await clean.end();
  }
}

async function seedProject(db: Database, projectId: string, secret: string) {
  const billingId = crypto.randomUUID();
  await db.query(
    `INSERT INTO memoia.projects(id, project_id, project_secret, status) VALUES ($1,$2,$3,'active')`,
    [crypto.randomUUID(), projectId, secret],
  );
  await db.query(`INSERT INTO memoia.billings(id, usage_left) VALUES ($1,1000000)`, [billingId]);
  await db.query(`INSERT INTO memoia.project_billings(project_id, billing_id) VALUES ($1,$2)`, [projectId, billingId]);
}

async function seedUser(db: Database, projectId: string, userId: string) {
  await db.query(
    `INSERT INTO memoia.users(id, project_id, additional_fields) VALUES ($1,$2,'{}'::jsonb)`,
    [userId, projectId],
  );
  await db.query(
    `INSERT INTO memoia.memory_user_states(project_id, user_id, version) VALUES ($1,$2,1) ON CONFLICT DO NOTHING`,
    [projectId, userId],
  );
}

function makeFakeOpenAI() {
  let seq = 0;
  const created: Array<{ id: string; body: Record<string, any> }> = [];
  const retrieved: string[] = [];
  const cancelled: string[] = [];
  const embeddingBatches: string[][] = [];
  const responses = new Map<string, Record<string, any>>();
  const queue: Array<(body: Record<string, any>, id: string) => Record<string, any>> = [];
  let onEmbedding: ((inputs: string[], index: number) => Response | null | Promise<Response | null>) | null = null;
  let onRetrieve: ((id: string) => Response | null | Promise<Response | null>) | null = null;

  const fetcher: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const body: Record<string, any> =
      req.method === "POST" && !url.pathname.endsWith("/cancel")
        ? ((await req.json().catch(() => ({}))) as Record<string, any>)
        : {};

    if (req.method === "POST" && url.pathname.endsWith("/embeddings")) {
      const inputs = Array.isArray(body.input) ? body.input.map(String) : [String(body.input ?? "")];
      const idx = embeddingBatches.length;
      embeddingBatches.push(inputs);
      if (onEmbedding) {
        const custom = await onEmbedding(inputs, idx);
        if (custom) return custom;
      }
      return Response.json({
        object: "list",
        data: inputs.map((_, index) => ({ object: "embedding", index, embedding: unitVector(1536) })),
        model: "text-embedding-3-large",
        usage: { prompt_tokens: 4 * inputs.length, total_tokens: 4 * inputs.length },
      });
    }

    if (req.method === "POST" && url.pathname.endsWith("/responses")) {
      const id = `resp_deep_${++seq}`;
      const producer = queue.shift();
      const resp = producer
        ? producer(body, id)
        : {
            id,
            object: "response",
            status: "queued",
            model: body.model ?? "gpt-6-luna",
            service_tier: body.service_tier ?? "flex",
            metadata: body.metadata ?? {},
            output: [],
            usage: null,
          };
      if (!resp.id) resp.id = id;
      if (resp.metadata === undefined) resp.metadata = body.metadata ?? {};
      responses.set(resp.id, resp);
      created.push({ id: resp.id, body });
      return Response.json({
        id: resp.id,
        object: "response",
        status: "queued",
        model: body.model ?? "gpt-6-luna",
        service_tier: body.service_tier ?? "flex",
        metadata: resp.metadata,
        output: [],
        usage: null,
      });
    }

    const cancelMatch = /\/responses\/([^/]+)\/cancel$/.exec(url.pathname);
    if (req.method === "POST" && cancelMatch) {
      cancelled.push(cancelMatch[1]);
      return Response.json({ id: cancelMatch[1], status: "cancelled" });
    }

    const getMatch = /\/responses\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && getMatch) {
      const id = getMatch[1];
      retrieved.push(id);
      if (onRetrieve) {
        const custom = await onRetrieve(id);
        if (custom) return custom;
      }
      const existing = responses.get(id);
      if (!existing) {
        return Response.json(
          { error: { message: `Response '${id}' not found`, type: "invalid_request_error", code: "response_not_found" } },
          { status: 404 },
        );
      }
      return Response.json(existing);
    }

    return Response.json({ error: { message: "unexpected route" } }, { status: 404 });
  };

  return {
    fetcher,
    created,
    retrieved,
    cancelled,
    embeddingBatches,
    responses,
    queue,
    setOnEmbedding(fn: typeof onEmbedding) {
      onEmbedding = fn;
    },
    setOnRetrieve(fn: typeof onRetrieve) {
      onRetrieve = fn;
    },
    reset() {
      created.length = 0;
      retrieved.length = 0;
      cancelled.length = 0;
      embeddingBatches.length = 0;
      queue.length = 0;
      onEmbedding = null;
      onRetrieve = null;
    },
  };
}

function makeEnv(connStr: string, overrides: Partial<RuntimeEnv> = {}): RuntimeEnv {
  return {
    ACCESS_TOKEN: ROOT_TOKEN,
    DATABASE_URL: connStr,
    OPENAI_API_KEY: "sk-synthetic-deep-test",
    OPENAI_BASE_URL: "https://api.openai.com/v1",
    EMBEDDING_API_KEY: "sk-synthetic-deep-embed",
    EMBEDDING_BASE_URL: "https://api.openai.com/v1",
    OPENAI_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    MEMOIA_CONFIG: TEST_MEMOIA_CONFIG,
    MAINTENANCE_ENABLED: "true",
    MEMOIA_WRITES_ENABLED: "true",
    ...overrides,
  };
}

function waitForCancel(cancelled: string[], id: string) {
  return (async () => {
    for (let i = 0; i < 60 && !cancelled.includes(id); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  })();
}

function finishFactsResp(req: Record<string, any>, id: string, callId: string, messages: unknown[]) {
  return {
    id,
    object: "response",
    status: "completed",
    model: req.model,
    service_tier: req.service_tier ?? "flex",
    metadata: req.metadata,
    usage: { input_tokens: 60, output_tokens: 15, total_tokens: 75 },
    output: [
      {
        type: "function_call",
        call_id: callId,
        name: "finish_facts",
        arguments: JSON.stringify({ candidate: { messages } }),
      },
    ],
  };
}

function factItem(content: string, msgId: string) {
  return {
    content,
    subject: "user",
    reporter: "user",
    certainty: "asserted",
    any_of: [{ all_of: [msgId] }],
    fact_time: null,
  };
}

test("task_84fe2de162e1 Group ①: dual append keep/withdraw, embedding barriers, cross-segment read_messages", async () => {
  const realFetch = globalThis.fetch;
  const fake = makeFakeOpenAI();
  globalThis.fetch = fake.fetcher;

  try {
    await withTempDatabase(async (connStr, db) => {
      const env = makeEnv(connStr);
      const projectId = `proj_d1_${crypto.randomUUID().slice(0, 6)}`;
      const secret = `sk-${projectId}-deepsec`;
      await seedProject(db, projectId, secret);
      const headers = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" };
      const makeRt = () => createRuntime(env, undefined, db);
      const app = createApp((e, s) => createRuntime(e, s, db));

      const postWh = async (responseId: string) => {
        const body = JSON.stringify({
          id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
          type: "response.completed",
          data: { id: responseId },
        });
        return app.request("http://memoia.example/webhooks/openai", { method: "POST", headers: signWebhook(body), body }, env);
      };

      // --- ①a: Dual append keep-one / withdraw-one (allow_model_calls: true) ---
      const u1a = crypto.randomUUID();
      await seedUser(db, projectId, u1a);
      const b1 = await (await app.request(`http://memoia.example/api/users/${u1a}/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotency_key: "d1a-a1",
          source_id: "s1a",
          messages: [{ message_id: "m1_secret", role: "user", content: "WITHDRAWN_ALPHA_TOKEN", occurred_at: "2026-12-20T01:00:00Z" }],
        }),
      }, env)).json() as { operation_id: string; blob_id: string };
      const b2 = await (await app.request(`http://memoia.example/api/users/${u1a}/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotency_key: "d1a-a2",
          source_id: "s1a",
          messages: [{ message_id: "m2_keep", role: "user", content: "用户喜欢古典吉他。", occurred_at: "2026-12-20T02:00:00Z" }],
        }),
      }, env)).json() as { operation_id: string; blob_id: string };
      const f1a = await (await app.request(`http://memoia.example/api/users/${u1a}/blobs/flush?blob_id=${b1.blob_id}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ idempotency_key: "d1a-flush", append_operation_ids: [b1.operation_id, b2.operation_id] }),
      }, env)).json() as { operation_id: string };
      const staleResp1a = fake.created[0].id;

      // Withdraw m1_secret with allow_model_calls: true -> cancels stale resp, clears state, resets pending!
      await deleteMessages(makeRt(), { projectId, userId: u1a }, "s1a", {
        idempotency_key: "d1a-del",
        message_ids: ["m1_secret"],
        allow_model_calls: true,
      });
      await waitForCancel(fake.cancelled, staleResp1a);
      assert.ok(fake.cancelled.includes(staleResp1a), "Withdrawing m1 must cancel stale response");
      const row1a = (await db.query(`SELECT status, lease_id, execution_state FROM memoia.queue_tasks WHERE id=$1`, [f1a.operation_id])).rows[0];
      assert.equal(row1a.status, "pending");
      assert.equal(row1a.lease_id, null);
      assert.equal(row1a.execution_state, null);

      fake.reset();
      fake.queue.push(
        (req, id) => finishFactsResp(req, id, "c_keep", [{ message_id: "m2_keep", facts: [factItem("用户喜欢古典吉他。", "m2_keep")] }]),
      );
      await reconcileBackgroundTasks(makeRt(), 10);
      assert.equal(fake.created.length, 1);
      assert.ok(!JSON.stringify(fake.created[0].body).includes("WITHDRAWN_ALPHA_TOKEN"), "Subsequent outbound must NOT contain withdrawn text");
      const wh1a = await postWh(fake.created[0].id);
      assert.equal(wh1a.status, 200);
      const facts1a = (await db.query(`SELECT content FROM memoia.memory_facts WHERE user_id=$1 AND project_id=$2`, [u1a, projectId])).rows;
      assert.equal(facts1a.length, 1);
      assert.equal(facts1a[0].content, "用户喜欢古典吉他。");

      // --- ①b: Embedding batch-1 / batch-2 barriers (withdraw, forgetUser, takeover) ---
      const runEmbedBarrierTest = async (mode: "withdraw" | "forget" | "takeover") => {
        fake.reset();
        const u = crypto.randomUUID();
        await seedUser(db, projectId, u);
        const b = await (await app.request(`http://memoia.example/api/users/${u}/blobs`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            idempotency_key: `emb-${mode}`,
            source_id: `s_${mode}`,
            messages: [{ message_id: "em1", role: "user", content: "我有三条需要向量化的事实。", occurred_at: "2026-12-20T03:00:00Z" }],
          }),
        }, env)).json() as { operation_id: string; blob_id: string };
        const f = await (await app.request(`http://memoia.example/api/users/${u}/blobs/flush?blob_id=${b.blob_id}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: `emb-f-${mode}`, append_operation_ids: [b.operation_id] }),
        }, env)).json() as { operation_id: string };
        const respId = fake.created[0].id;
        fake.responses.set(respId, finishFactsResp(fake.created[0].body, respId, `c_emb_${mode}`, [
          {
            message_id: "em1",
            facts: [
              factItem("事实一：用户喜欢跑步。", "em1"),
              factItem("事实二：用户喜欢游泳。", "em1"),
              factItem("事实三：用户喜欢骑行。", "em1"),
            ],
          },
        ]));

        fake.setOnEmbedding(async (_inputs, idx) => {
          if (idx === 0) {
            if (mode === "withdraw") {
              await deleteMessages(makeRt(), { projectId, userId: u }, `s_${mode}`, {
                idempotency_key: `emb-del-${mode}`,
                message_ids: ["em1"],
                allow_model_calls: false,
              });
            } else if (mode === "forget") {
              await forgetUser(makeRt(), { projectId, userId: u });
            } else {
              // Expire current lease & reclaim with same responseId so owner 1 loses ownership!
              await db.query(
                `UPDATE memoia.queue_tasks SET lease_expires_at = clock_timestamp() - interval '1 minute' WHERE id=$1`,
                [f.operation_id],
              );
              const taken = await maintenanceTasks.claimBackgroundResponseInTx(db, f.operation_id, respId, { leaseMs: 60_000 });
              assert.ok(taken, "Takeover must succeed once lease expired");
            }
          }
          return null;
        });

        await postWh(respId);
        assert.equal(fake.embeddingBatches.length, 1, `[${mode}] Batch 2 embedding must NOT be sent after barrier`);
        const factCount = (await db.query(`SELECT count(*)::int AS n FROM memoia.memory_facts WHERE user_id=$1 AND project_id=$2`, [u, projectId])).rows[0].n;
        assert.equal(factCount, 0, `[${mode}] Zero stale facts must be committed`);
        if (mode === "forget") {
          const tomb = (await db.query(`SELECT count(*)::int AS n FROM memoia.memory_user_tombstones WHERE user_id=$1 AND project_id=$2`, [u, projectId])).rows[0].n;
          assert.equal(tomb, 1);
        }
      };
      await runEmbedBarrierTest("withdraw");
      await runEmbedBarrierTest("forget");
      await runEmbedBarrierTest("takeover");

      // --- ①c: Cross-segment read_messages across turns (no stage_facts on Turn 1) + isolated from unsealed 3rd append ---
      fake.reset();
      const u1c = crypto.randomUUID();
      await seedUser(db, projectId, u1c);
      const c1 = await (await app.request(`http://memoia.example/api/users/${u1c}/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotency_key: "c1-a1",
          source_id: "s1c",
          messages: [{ message_id: "seg1_m1", role: "user", content: "跨段证据：我养了一只叫土豆的柯基。", occurred_at: "2026-12-20T04:00:00Z" }],
        }),
      }, env)).json() as { operation_id: string; blob_id: string };
      const c2 = await (await app.request(`http://memoia.example/api/users/${u1c}/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotency_key: "c1-a2",
          source_id: "s1c",
          messages: [{ message_id: "seg2_m1", role: "user", content: "前面提到过我的狗。", occurred_at: "2026-12-20T04:05:00Z" }],
        }),
      }, env)).json() as { operation_id: string; blob_id: string };
      // Unsealed 3rd append (NOT in append_operation_ids!)
      await app.request(`http://memoia.example/api/users/${u1c}/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotency_key: "c1-a3-unsealed",
          source_id: "s1c",
          messages: [{ message_id: "seg3_unsealed", role: "user", content: "UNSEALED_THIRD_SEGMENT_SECRET", occurred_at: "2026-12-20T04:10:00Z" }],
        }),
      }, env);

      // Flush c1 & c2 only!
      fake.queue.push(
        // Append 1 Turn 1: calls read_messages for seg2_m1 (cross-segment!) AND probes seg3_unsealed (must be empty!)
        (req, id) => ({
          id,
          object: "response",
          status: "completed",
          model: req.model,
          service_tier: "flex",
          metadata: req.metadata,
          usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
          output: [
            {
              type: "function_call",
              call_id: "rm_cross",
              name: "read_messages",
              arguments: JSON.stringify({ ids: ["seg2_m1", "seg3_unsealed"], query: null, offset: 0 }),
            },
          ],
        }),
        // Append 1 Turn 2: finishes referencing seg1_m1
        (req, id) => finishFactsResp(req, id, "fin_c1", [{ message_id: "seg1_m1", facts: [factItem("用户养了一只叫土豆的柯基。", "seg1_m1")] }]),
        // Append 2 Turn 1: finishes cleanly
        (req, id) => finishFactsResp(req, id, "fin_c2", [{ message_id: "seg2_m1", facts: [] }]),
      );
      await app.request(`http://memoia.example/api/users/${u1c}/blobs/flush?blob_id=${c1.blob_id}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ idempotency_key: "c1-flush", append_operation_ids: [c1.operation_id, c2.operation_id] }),
      }, env);
      await postWh(fake.created[0].id);
      assert.equal(fake.created.length, 2, "Turn 2 should submit with read_messages output");
      const turn2Input = JSON.stringify(fake.created[1].body.input);
      assert.ok(turn2Input.includes("前面提到过我的狗"), "Cross-segment read_messages must resolve seg2_m1 from append 2");
      assert.ok(!turn2Input.includes("UNSEALED_THIRD_SEGMENT_SECRET"), "Unsealed 3rd segment must NOT be readable");
      // Verify evidenceIds persisted in fact_draft even though stage_facts was NOT called!
      const draftRow = (await db.query(`SELECT request->'fact_draft'->'evidenceIds' AS ids FROM memoia.memory_operations WHERE id=$1`, [c1.operation_id])).rows[0];
      assert.ok(Array.isArray(draftRow.ids) && draftRow.ids.includes("seg2_m1"), "evidenceIds must persist across turns without stage_facts");
      await postWh(fake.created[1].id);
      await postWh(fake.created[2].id);
      const facts1c = (await db.query(`SELECT content FROM memoia.memory_facts WHERE user_id=$1 AND project_id=$2`, [u1c, projectId])).rows;
      assert.equal(facts1c.length, 1);
      assert.equal(facts1c[0].content, "用户养了一只叫土豆的柯基。");
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("task_84fe2de162e1 Group ②: cross-batch withdrawal before/after save, mixed-page B completes, partial expiry", async () => {
  const realFetch = globalThis.fetch;
  const fake = makeFakeOpenAI();
  globalThis.fetch = fake.fetcher;

  try {
    await withTempDatabase(async (connStr, db) => {
      const env = makeEnv(connStr);
      const projectId = `proj_d2_${crypto.randomUUID().slice(0, 6)}`;
      const secret = `sk-${projectId}-deepsec`;
      await seedProject(db, projectId, secret);
      const headers = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" };
      const makeRt = () => createRuntime(env, undefined, db);
      const app = createApp((e, s) => createRuntime(e, s, db));

      const postWh = async (responseId: string) => {
        const body = JSON.stringify({
          id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
          type: "response.completed",
          data: { id: responseId },
        });
        return app.request("http://memoia.example/webhooks/openai", { method: "POST", headers: signWebhook(body), body }, env);
      };

      const extractFact = async (u: string, src: string, msgId: string, text: string, factText: string) => {
        fake.queue.push((req, id) => finishFactsResp(req, id, `c_${msgId}`, [{ message_id: msgId, facts: [factItem(factText, msgId)] }]));
        const b = await (await app.request(`http://memoia.example/api/users/${u}/blobs`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: `b_${msgId}`, source_id: src, messages: [{ message_id: msgId, role: "user", content: text, occurred_at: "2026-12-20T05:00:00Z" }] }),
        }, env)).json() as { operation_id: string; blob_id: string };
        await app.request(`http://memoia.example/api/users/${u}/blobs/flush?blob_id=${b.blob_id}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: `f_${msgId}`, append_operation_ids: [b.operation_id] }),
        }, env);
        await postWh(fake.created[fake.created.length - 1].id);
        return b.blob_id;
      };

      // --- ②a1: Cross-batch withdrawal BEFORE checkpoint save (checkModelInput fence) ---
      const u2a = crypto.randomUUID();
      await seedUser(db, projectId, u2a);
      await extractFact(u2a, "sA", "msgA", "我住在成都。", "用户住在成都。");
      const factAId = (await db.query(`SELECT id FROM memoia.memory_facts WHERE user_id=$1`, [u2a])).rows[0].id as string;
      await extractFact(u2a, "sB", "msgB", "我喜欢喝茶。", "用户喜欢喝茶。");

      fake.reset();
      const origTx = db.transaction.bind(db);
      let withdrewBeforeSave = false;
      const racingDb = new Database(connStr);
      racingDb.transaction = (async (fn: any) => {
        if (!withdrewBeforeSave) {
          // Intercept right when handleTerminal opens tx for continue checkpoint check!
          const callStack = new Error().stack ?? "";
          if (callStack.includes("handleTerminal")) {
            withdrewBeforeSave = true;
            await deleteMessages(makeRt(), { projectId, userId: u2a }, "sA", {
              idempotency_key: "del_sA_before_save",
              message_ids: ["msgA"],
              allow_model_calls: false,
            });
          }
        }
        return origTx(fn);
      }) as typeof db.transaction;

      const racingApp = createApp((e, s) => createRuntime(e, s, racingDb));
      // Flush maintenance batch covering both facts (or Fact B reading Fact A)
      const mfRes = await (await app.request(`http://memoia.example/api/users/${u2a}/flush`, {
        method: "POST",
        headers,
        body: JSON.stringify({ idempotency_key: "mf_before_save" }),
      }, env)).json() as { operation_id: string };
      const t1Id = fake.created[0].id;
      fake.responses.set(t1Id, {
        id: t1Id,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: fake.created[0].body.metadata,
        usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
        output: [
          { type: "function_call", call_id: "rm_a", name: "read_memory", arguments: JSON.stringify({ collection: "facts", ids: null, cursor: null, query: null, limit: 10 }) },
        ],
      });
      const whBody2a = JSON.stringify({ id: "evt_2a_before", type: "response.completed", data: { id: t1Id } });
      await racingApp.request("http://memoia.example/webhooks/openai", { method: "POST", headers: signWebhook(whBody2a), body: whBody2a }, env);
      await racingDb.close();
      assert.equal(withdrewBeforeSave, true, "Race hook must fire before saveCheckpoint");
      assert.equal(fake.created.length, 1, "Must NOT submit Turn 2 with stale Fact A tool output or parent chain");
      const m2aRow = (await db.query(`SELECT status, lease_id, execution_state, result_code FROM memoia.queue_tasks WHERE id=$1`, [mfRes.operation_id])).rows[0];
      assert.ok(
        m2aRow.status === "pending" || m2aRow.status === "retry_wait",
        `Expected pending or retry_wait after before-save withdrawal, got ${m2aRow.status}`,
      );
      assert.equal(m2aRow.lease_id, null);
      assert.ok(m2aRow.execution_state == null || Object.keys(m2aRow.execution_state).length === 0);
      assert.ok(factAId);

      // --- ②b: Mixed page (Fact A + Fact B) -> withdraw A -> B ACTUALLY COMPLETES! ---
      fake.reset();
      const u2b = crypto.randomUUID();
      await seedUser(db, projectId, u2b);
      await extractFact(u2b, "mixA", "ma1", "我喜欢滑板。", "用户喜欢滑板。");
      await extractFact(u2b, "mixB", "mb1", "我喜欢烘焙。", "用户喜欢烘焙。");
      fake.reset();
      const mixFlush = await (await app.request(`http://memoia.example/api/users/${u2b}/flush`, {
        method: "POST",
        headers,
        body: JSON.stringify({ idempotency_key: "mix_flush_2b" }),
      }, env)).json() as { operation_id: string };
      const mixR1 = fake.created[0].id;

      // Withdraw Fact A -> task resets to pending (keeps Fact B!)
      await deleteMessages(makeRt(), { projectId, userId: u2b }, "mixA", {
        idempotency_key: "mix_del_a",
        message_ids: ["ma1"],
        allow_model_calls: false,
      });
      await waitForCancel(fake.cancelled, mixR1);
      assert.ok(fake.cancelled.includes(mixR1));

      // Now reconcile runs the remaining Fact B and ACTUALLY completes with Profile for B only!
      fake.reset();
      fake.queue.push(
        (req, id) => ({
          id,
          object: "response",
          status: "completed",
          model: req.model,
          service_tier: "flex",
          metadata: req.metadata,
          usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
          output: [{
            type: "function_call",
            call_id: "st_b",
            name: "stage_profile",
            arguments: JSON.stringify({
              changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: "喜欢烘焙", fact_ids: ["f1"] }],
            }),
          }],
        }),
        (req, id) => ({
          id,
          object: "response",
          status: "completed",
          model: req.model,
          service_tier: "flex",
          metadata: req.metadata,
          usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 },
          output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
        }),
      );
      await db.query(`UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() + interval '1 hour' WHERE id=$1`, [mfRes.operation_id]);
      await reconcileBackgroundTasks(makeRt(), 10);
      assert.equal(fake.created.length, 1);
      assert.ok(!JSON.stringify(fake.created[0].body).includes("滑板"), "Outbound must NOT include withdrawn Fact A");
      await postWh(fake.created[0].id);
      await postWh(fake.created[1].id);
      const mixDone = (await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [mixFlush.operation_id])).rows[0];
      assert.equal(mixDone.status, "succeeded");
      const mixProfiles = (await db.query(`SELECT content FROM memoia.user_profiles WHERE user_id=$1 AND project_id=$2`, [u2b, projectId])).rows;
      assert.equal(mixProfiles.length, 1);
      assert.equal(mixProfiles[0].content, "喜欢烘焙");

      // --- ②c: Partial input expiry with existing tool text (checks BOTH tables!) ---
      const testPartialExpiry = async (viaPurge: boolean) => {
        fake.reset();
        const u = crypto.randomUUID();
        await seedUser(db, projectId, u);
        const a1 = await (await app.request(`http://memoia.example/api/users/${u}/blobs`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: `pe1_${viaPurge}`, source_id: `spe_${viaPurge}`, messages: [{ message_id: "pm1", role: "user", content: "EXPIRED_RAW_TEXT", occurred_at: "2026-12-20T06:00:00Z" }] }),
        }, env)).json() as { operation_id: string; blob_id: string };
        const a2 = await (await app.request(`http://memoia.example/api/users/${u}/blobs`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: `pe2_${viaPurge}`, source_id: `spe_${viaPurge}`, messages: [{ message_id: "pm2", role: "user", content: "STILL_VALID_SECOND_APPEND", occurred_at: "2026-12-20T06:05:00Z" }] }),
        }, env)).json() as { operation_id: string; blob_id: string };
        // Disable background start briefly by calling flush without webhook secret -> switch to background + expire append 1!
        const noSecApp = createApp((e, s) => createRuntime({ ...e, OPENAI_WEBHOOK_SECRET: undefined }, s, db));
        const pf = await (await noSecApp.request(`http://memoia.example/api/users/${u}/blobs/flush?blob_id=${a1.blob_id}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: `pf_${viaPurge}`, append_operation_ids: [a1.operation_id, a2.operation_id] }),
        }, { ...env, OPENAI_WEBHOOK_SECRET: undefined })).json() as { operation_id: string };
        await db.query(
          `UPDATE memoia.queue_tasks SET execution_mode='background', execution_state=$2::jsonb WHERE id=$1`,
          [pf.operation_id, JSON.stringify({ factToolOutputs: [{ name: "read_messages", output: "SENSITIVE_TOOL_OUTPUT_PARTIAL_EXPIRY" }] })],
        );
        await db.query(
          `UPDATE memoia.memory_operations SET input_expires_at = clock_timestamp() - interval '1 minute' WHERE id=$1`,
          [a1.operation_id],
        );
        if (viaPurge) {
          await purgeExpiredInputs(makeRt());
          const op1 = (await db.query(`SELECT status, error, request FROM memoia.memory_operations WHERE id=$1`, [a1.operation_id])).rows[0];
          assert.equal(op1.status, "failed");
          assert.equal(op1.error.code, "input_required");
          assert.ok(!JSON.stringify(op1.request).includes("EXPIRED_RAW_TEXT"));
          const qt = (await db.query(`SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`, [pf.operation_id])).rows[0];
          assert.equal(qt.status, "failed");
          assert.equal(qt.result_code, "input_required");
          assert.equal(qt.execution_state, null, "purgeExpiredInputs must erase execution_state tool text on partial expiry");
        } else {
          await startBackgroundTask(makeRt(), pf.operation_id);
          assert.equal(fake.created.length, 0, "Partial expiry must NOT submit append 2 to OpenAI");
          const qt = (await db.query(`SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`, [pf.operation_id])).rows[0];
          assert.equal(qt.status, "failed");
          assert.equal(qt.result_code, "input_required");
          assert.ok(!JSON.stringify(qt.execution_state).includes("SENSITIVE_TOOL_OUTPUT_PARTIAL_EXPIRY"), "startBackgroundTask must wipe tool text on partial expiry");
        }
      };
      await testPartialExpiry(false);
      await testPartialExpiry(true);
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("task_84fe2de162e1 Group ③ & ④: late R1 on prepared, bounded 404, embedding prefix reuse, partial/full publish resume, suspended prepared, Item 12 logs", async () => {
  const realFetch = globalThis.fetch;
  const fake = makeFakeOpenAI();
  globalThis.fetch = fake.fetcher;

  try {
    await withTempDatabase(async (connStr, db) => {
      const env = makeEnv(connStr);
      const projectId = `proj_d3_${crypto.randomUUID().slice(0, 6)}`;
      const secret = `sk-${projectId}-deepsec`;
      await seedProject(db, projectId, secret);
      const headers = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" };
      const makeRt = () => createRuntime(env, undefined, db);
      const app = createApp((e, s) => createRuntime(e, s, db));

      const postWh = async (responseId: string) => {
        const body = JSON.stringify({
          id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
          type: "response.completed",
          data: { id: responseId },
        });
        return app.request("http://memoia.example/webhooks/openai", { method: "POST", headers: signWebhook(body), body }, env);
      };

      // --- ③a: Late R1 webhook on expired `prepared` Turn 2 must NOT bump run_attempts or extend lease! ---
      const u3a = crypto.randomUUID();
      await seedUser(db, projectId, u3a);
      const t3a = crypto.randomUUID();
      const resp3a = `resp_prep_${crypto.randomUUID().slice(0, 8)}`;
      await db.query(
        `INSERT INTO memoia.memory_operations(id, project_id, user_id, idempotency_key, kind, request_hash, status, request)
         VALUES ($1,$2,$3,$4,'flush',$5,'processing','{"blob_ids":[]}'::jsonb)`,
        [t3a, projectId, u3a, `ik_${t3a}`, "0".repeat(64)],
      );
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, run_attempts, lease_id, started_at, lease_expires_at, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','running',2,$3,clock_timestamp()-interval '5 minutes',clock_timestamp()-interval '1 minute',clock_timestamp()-interval '1 minute',$4::jsonb,$5::jsonb)`,
        [
          t3a,
          u3a,
          resp3a,
          JSON.stringify({ project_id: projectId }),
          JSON.stringify({
            backgroundTurn: {
              phase: "prepared",
              turnId: crypto.randomUUID(),
              correlationId: crypto.randomUUID(),
              kind: "agent_loop",
              requestedModel: "gpt-6-luna",
              requestedServiceTier: "flex",
              requestNumber: 2,
              attempt: 1,
              store: true,
              flexFallbackUsed: false,
            },
          }),
        ],
      );
      const before3a = (await db.query(`SELECT run_attempts, lease_expires_at FROM memoia.queue_tasks WHERE id=$1`, [t3a])).rows[0];
      const wh3a = await postWh(resp3a);
      assert.equal(wh3a.status, 200);
      assert.equal(((await wh3a.json()) as any).outcome, "ack_duplicate");
      const after3a = (await db.query(`SELECT run_attempts, lease_expires_at, (lease_expires_at <= clock_timestamp()) AS still_expired FROM memoia.queue_tasks WHERE id=$1`, [t3a])).rows[0];
      assert.equal(Number(after3a.run_attempts), Number(before3a.run_attempts), "Late R1 on prepared must NOT bump run_attempts");
      assert.equal(after3a.still_expired, true, "Late R1 on prepared must NOT extend lease_expires_at");

      // Also verify the racing yieldExpiredLease path inside processBackgroundResponse directly!
      const realPort = createLegatoBackgroundPort(db);
      const raceClient = new OpenAI({ apiKey: "sk-fake", baseURL: "https://api.openai.com/v1", fetch: fake.fetcher });
      const raceOutcome = await processBackgroundResponse({
        port: realPort,
        client: raceClient,
        taskId: t3a,
        responseId: resp3a,
        leaseMs: 90_000,
        verifiedTerminal: true,
        expectedTenant: { projectId, userId: u3a, projectActive: true, userForgotten: false },
        onTerminalResponse: async () => {},
        onMissingResponse: async () => "manual_review",
      });
      assert.equal(raceOutcome.outcome, "ack_duplicate");
      const afterRace = (await db.query(`SELECT (lease_expires_at <= clock_timestamp()) AS expired_now FROM memoia.queue_tasks WHERE id=$1`, [t3a])).rows[0];
      assert.equal(afterRace.expired_now, true, "Race yieldExpiredLease must keep lease immediately expired for Cron");

      // Cron immediately reclaims and advances the prepared no-op task to succeeded!
      await reconcileBackgroundTasks(makeRt(), 10);
      assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [t3a])).rows[0].status, "succeeded");

      // --- ③c: Consecutive genuine 404 failures bounded by FACT_MISSING_RESPONSE_LIMIT = 4 ---
      fake.reset();
      const u3c = crypto.randomUUID();
      await seedUser(db, projectId, u3c);
      const b3c = await (await app.request(`http://memoia.example/api/users/${u3c}/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ idempotency_key: "404-bound", source_id: "s3c", messages: [{ message_id: "m3c", role: "user", content: "持续404测试。", occurred_at: "2026-12-20T07:00:00Z" }] }),
      }, env)).json() as { operation_id: string; blob_id: string };
      const f3c = await (await app.request(`http://memoia.example/api/users/${u3c}/blobs/flush?blob_id=${b3c.blob_id}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ idempotency_key: "404-bound-f", append_operation_ids: [b3c.operation_id] }),
      }, env)).json() as { operation_id: string };
      fake.setOnRetrieve(() =>
        Response.json({ error: { message: "Response not found", type: "invalid_request_error", code: "response_not_found" } }, { status: 404 }),
      );
      for (let i = 0; i < 10; i++) {
        const cur = (await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [f3c.operation_id])).rows[0];
        if (cur.status === "manual" || cur.status === "failed") break;
        await db.query(`UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1`, [f3c.operation_id]);
        await reconcileBackgroundTasks(makeRt(), 10);
      }
      const final3c = (await db.query(`SELECT status, result_code, jsonb_array_length(coalesce(fail_reasons,'[]'::jsonb)) AS failure_count FROM memoia.queue_tasks WHERE id=$1`, [f3c.operation_id])).rows[0];
      assert.equal(final3c.status, "manual", "Consecutive 404s must stop at terminal manual review");
      assert.equal(final3c.result_code, "background_response_expired");
      assert.ok(Number(final3c.failure_count) <= 4, "404 retries must stay within finite budget");

      // --- ③d: Embedding batch 2 fails -> retry reuses batch 1 prefix with ZERO re-POST to /responses ---
      fake.reset();
      const u3d = crypto.randomUUID();
      await seedUser(db, projectId, u3d);
      const b3d = await (await app.request(`http://memoia.example/api/users/${u3d}/blobs`, {
        method: "POST",
        headers,
        body: JSON.stringify({ idempotency_key: "emb-prefix", source_id: "s3d", messages: [{ message_id: "m3d", role: "user", content: "三条事实测前缀复用。", occurred_at: "2026-12-20T08:00:00Z" }] }),
      }, env)).json() as { operation_id: string; blob_id: string };
      const f3d = await (await app.request(`http://memoia.example/api/users/${u3d}/blobs/flush?blob_id=${b3d.blob_id}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ idempotency_key: "emb-prefix-f", append_operation_ids: [b3d.operation_id] }),
      }, env)).json() as { operation_id: string };
      const resp3d = fake.created[0].id;
      fake.responses.set(resp3d, finishFactsResp(fake.created[0].body, resp3d, "c_pref", [
        {
          message_id: "m3d",
          facts: [factItem("一：用户喜欢爵士乐。", "m3d"), factItem("二：用户喜欢蓝调。", "m3d"), factItem("三：用户喜欢摇滚。", "m3d")],
        },
      ]));
      let failedBatch2Once = false;
      fake.setOnEmbedding((_inputs, idx) => {
        if (idx === 1 && !failedBatch2Once) {
          failedBatch2Once = true;
          return Response.json({ error: { message: "transient embed outage" } }, { status: 503, headers: { "x-should-retry": "false" } });
        }
        return null;
      });
      await postWh(resp3d);
      assert.equal(fake.embeddingBatches.length, 2, "First pass runs batch 1 (2 items) and fails batch 2 (1 item)");
      assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [f3d.operation_id])).rows[0].status, "retry_wait");

      const postsBeforeRetry = fake.created.length;
      fake.embeddingBatches.length = 0;
      await db.query(`UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1`, [f3d.operation_id]);
      await reconcileBackgroundTasks(makeRt(), 10);
      assert.equal(fake.created.length, postsBeforeRetry, "Retry after embedding failure must NOT re-POST /responses");
      assert.equal(fake.embeddingBatches.length, 1, "Retry must call ONLY 1 embedding batch for the remaining fact");
      assert.equal(fake.embeddingBatches[0].length, 1, "Batch 1 prefix (2 vectors) must be reused!");
      assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [f3d.operation_id])).rows[0].status, "succeeded");
      assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.memory_facts WHERE user_id=$1`, [u3d])).rows[0].n, 3);

      // --- ④a & ④b: Partial publish (`agent_completed`) + 404 recovery & all-written-not-completed ---
      const runAgentCompletedResume = async (allWritten: boolean) => {
        fake.reset();
        const u = crypto.randomUUID();
        await seedUser(db, projectId, u);
        fake.queue.push((req, id) => finishFactsResp(req, id, `c4_${allWritten}`, [{ message_id: "m4", facts: [factItem("用户周末去露营。", "m4")] }]));
        const b = await (await app.request(`http://memoia.example/api/users/${u}/blobs`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: `b4_${allWritten}`, source_id: `s4_${allWritten}`, messages: [{ message_id: "m4", role: "user", content: "我周末去露营。", occurred_at: "2026-12-20T09:00:00Z" }] }),
        }, env)).json() as { operation_id: string; blob_id: string };
        await app.request(`http://memoia.example/api/users/${u}/blobs/flush?blob_id=${b.blob_id}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: `f4_${allWritten}`, append_operation_ids: [b.operation_id] }),
        }, env);
        await postWh(fake.created[0].id);

        fake.reset();
        fake.queue.push(
          (req, id) => ({
            id,
            object: "response",
            status: "completed",
            model: req.model,
            service_tier: "flex",
            metadata: req.metadata,
            usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
            output: [
              { type: "function_call", call_id: "cp4", name: "stage_profile", arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: "喜欢露营", fact_ids: ["f1"] }] }) },
              { type: "function_call", call_id: "ce4", name: "stage_event", arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, content: "周末去露营", fact_ids: ["f1"] }] }) },
            ],
          }),
          (req, id) => ({
            id,
            object: "response",
            status: "completed",
            model: req.model,
            service_tier: "flex",
            metadata: req.metadata,
            usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 },
            output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
          }),
        );
        const mf = await (await app.request(`http://memoia.example/api/users/${u}/flush`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: `mf4_${allWritten}` }),
        }, env)).json() as { operation_id: string };
        await postWh(fake.created[0].id);
        const t2Id = fake.created[1].id;

        if (!allWritten) {
          // Fail Profile insert once via non-transactional sequence so Event commits!
          await db.query(`
            CREATE SEQUENCE IF NOT EXISTS memoia.seq_fail_p4 START 1;
            CREATE OR REPLACE FUNCTION memoia.fail_p4_once() RETURNS trigger AS $$
            BEGIN
              IF NEW.user_id = '${u}' AND nextval('memoia.seq_fail_p4') = 1 THEN
                RAISE EXCEPTION 'transient profile write error' USING ERRCODE = '40001';
              END IF;
              RETURN NEW;
            END;
            $$ LANGUAGE plpgsql;
            CREATE TRIGGER trg_fail_p4_once BEFORE INSERT ON memoia.user_profiles
              FOR EACH ROW EXECUTE FUNCTION memoia.fail_p4_once();
          `);
          await postWh(t2Id);
          assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [mf.operation_id])).rows[0].status, "retry_wait");
          // Simulate expired response returning 404 while resuming agent_completed!
          await db.query(
            `UPDATE memoia.queue_tasks SET status='model_running', lease_id=$2, lease_expires_at=NULL, next_run_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
            [mf.operation_id, t2Id],
          );
          fake.responses.delete(t2Id);
        } else {
          // Complete normally but roll status back to model_running with agent_completed snapshot
          const savedCtx = (await db.query(`SELECT execution_state FROM memoia.queue_tasks WHERE id=$1`, [mf.operation_id])).rows[0];
          await postWh(t2Id);
          assert.ok(savedCtx);
          // Re-verify all-written-before-complete via a fresh agent_completed snapshot
          await db.query(`UPDATE memoia.queue_tasks SET status='retry_wait', lease_id=NULL, lease_expires_at=NULL, next_run_at=clock_timestamp()-interval '1 second', execution_state=$2::jsonb WHERE id=$1`, [
            mf.operation_id,
            JSON.stringify({ maintenance: { ...(await db.query(`SELECT execution_state FROM memoia.queue_tasks WHERE id=$1`, [mf.operation_id])).rows[0].execution_state?.maintenance, phase: "agent_completed" } }),
          ]);
        }

        const postsBefore = fake.created.length;
        await reconcileBackgroundTasks(makeRt(), 10);
        assert.equal(fake.created.length, postsBefore, `[allWritten=${allWritten}] Must NOT re-POST OpenAI`);
        assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [mf.operation_id])).rows[0].status, "succeeded");
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.user_events WHERE user_id=$1`, [u])).rows[0].n, 1);
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.user_profiles WHERE user_id=$1`, [u])).rows[0].n, 1);
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.memory_profile_revisions WHERE user_id=$1`, [u])).rows[0].n, 1);
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.memory_event_facts WHERE user_id=$1`, [u])).rows[0].n, 1);
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.memory_operations WHERE id=$1 AND kind='flush'`, [mf.operation_id])).rows[0].n, 1);
      };
      await runAgentCompletedResume(false);

      // --- ④b direct check: all written (`Event` + `Profile` published) before `completeBackgroundInTx` ---
      {
        fake.reset();
        const u4b = crypto.randomUUID();
        await seedUser(db, projectId, u4b);
        fake.queue.push((req, id) => finishFactsResp(req, id, "c4b_f", [{ message_id: "m4b", facts: [factItem("用户喜欢攀岩。", "m4b")] }]));
        const b4b = await (await app.request(`http://memoia.example/api/users/${u4b}/blobs`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: "b4b", source_id: "s4b", messages: [{ message_id: "m4b", role: "user", content: "我喜欢攀岩。", occurred_at: "2026-12-20T09:30:00Z" }] }),
        }, env)).json() as { operation_id: string; blob_id: string };
        await app.request(`http://memoia.example/api/users/${u4b}/blobs/flush?blob_id=${b4b.blob_id}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: "f4b", append_operation_ids: [b4b.operation_id] }),
        }, env);
        await postWh(fake.created[0].id);
        fake.reset();
        fake.queue.push(
          (req, id) => ({
            id,
            object: "response",
            status: "completed",
            model: req.model,
            service_tier: "flex",
            metadata: req.metadata,
            usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
            output: [
              { type: "function_call", call_id: "cp4b", name: "stage_profile", arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: "喜欢攀岩", fact_ids: ["f1"] }] }) },
              { type: "function_call", call_id: "ce4b", name: "stage_event", arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, content: "去攀岩", fact_ids: ["f1"] }] }) },
            ],
          }),
          (req, id) => ({
            id,
            object: "response",
            status: "completed",
            model: req.model,
            service_tier: "flex",
            metadata: req.metadata,
            usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 },
            output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
          }),
        );
        const mf4b = await (await app.request(`http://memoia.example/api/users/${u4b}/flush`, {
          method: "POST",
          headers,
          body: JSON.stringify({ idempotency_key: "mf4b" }),
        }, env)).json() as { operation_id: string };
        await postWh(fake.created[0].id);
        const t2b = fake.created[1].id;

        // Intercept completeBackgroundInTx via racing DB error once AFTER both Event & Profile committed!
        const origComplete = maintenanceTasks.completeBackgroundInTx.bind(maintenanceTasks);
        let failedCompleteOnce = false;
        (maintenanceTasks as any).completeBackgroundInTx = async (...args: any[]) => {
          if (!failedCompleteOnce && args[1] === mf4b.operation_id) {
            failedCompleteOnce = true;
            const err: any = new Error("simulated crash before task completion");
            err.code = "40001";
            throw err;
          }
          return (origComplete as any)(...args);
        };
        try {
          await postWh(t2b);
        } finally {
          (maintenanceTasks as any).completeBackgroundInTx = origComplete;
        }
        assert.equal(failedCompleteOnce, true);
        assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [mf4b.operation_id])).rows[0].status, "retry_wait");
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.user_events WHERE user_id=$1`, [u4b])).rows[0].n, 1);
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.user_profiles WHERE user_id=$1`, [u4b])).rows[0].n, 1);

        const postsBefore4b = fake.created.length;
        await db.query(`UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1`, [mf4b.operation_id]);
        await reconcileBackgroundTasks(makeRt(), 10);
        assert.equal(fake.created.length, postsBefore4b, "All-written-not-completed must NOT re-POST");
        assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [mf4b.operation_id])).rows[0].status, "succeeded");
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.user_events WHERE user_id=$1`, [u4b])).rows[0].n, 1);
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.user_profiles WHERE user_id=$1`, [u4b])).rows[0].n, 1);
        assert.equal((await db.query(`SELECT count(*)::int AS n FROM memoia.memory_profile_revisions WHERE user_id=$1`, [u4b])).rows[0].n, 1);
      }

      // --- ④c: Suspended project pauses already-`prepared` task, resumes once active! ---
      fake.reset();
      const sProj = `proj_sp_${crypto.randomUUID().slice(0, 6)}`;
      const sUser = crypto.randomUUID();
      await seedProject(db, sProj, `sk-${sProj}-sec`);
      await seedUser(db, sProj, sUser);
      const spTask = crypto.randomUUID();
      await db.query(
        `INSERT INTO memoia.memory_operations(id, project_id, user_id, idempotency_key, kind, request_hash, status, request)
         VALUES ($1,$2,$3,$4,'flush',$5,'processing','{"blob_ids":[]}'::jsonb)`,
        [spTask, sProj, sUser, `ik_${spTask}`, "0".repeat(64)],
      );
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, run_attempts, lease_id, started_at, lease_expires_at, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','running',1,'temp_lease_sp',clock_timestamp()-interval '5 minutes',clock_timestamp()-interval '1 minute',clock_timestamp()-interval '1 minute',$3::jsonb,$4::jsonb)`,
        [spTask, sUser, JSON.stringify({ project_id: sProj }), JSON.stringify({
          backgroundTurn: { phase: "prepared", turnId: crypto.randomUUID(), correlationId: crypto.randomUUID(), kind: "agent_loop", requestedModel: "gpt-6-luna", requestedServiceTier: "flex", requestNumber: 1, attempt: 1, store: true, flexFallbackUsed: false },
        })],
      );
      await db.query(`UPDATE memoia.projects SET status='suspended' WHERE project_id=$1`, [sProj]);
      await reconcileBackgroundTasks(makeRt(), 10);
      assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [spTask])).rows[0].status, "running", "Suspended project prepared task must NOT be reclaimed");
      assert.equal(fake.created.length, 0);

      await db.query(`UPDATE memoia.projects SET status='active' WHERE project_id=$1`, [sProj]);
      await reconcileBackgroundTasks(makeRt(), 10);
      assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [spTask])).rows[0].status, "succeeded", "Restored active project prepared task must complete");

      // --- ④d: Item 12 controlled call log check (random provider_call_id, never leaks eventId or responseId!) ---
      const logs: string[] = [];
      const origErr = console.error;
      const origLog = console.log;
      console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
      try {
        const u12 = crypto.randomUUID();
        await seedUser(db, projectId, u12);
        const rtAdmin = createRuntime({ ...env, ADMIN_URL: "not-a-valid-url", ADMIN_TOKEN: "tok-synthetic" }, undefined, db);
        const res12 = await recordUsageOnce(
          rtAdmin,
          projectId,
          `openai_response:resp_secret_12_test`,
          { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          "agent_loop",
          { model: "gpt-6-luna", userId: u12 },
        );
        assert.equal(res12.externalDebit.outcome, "unsent");
        const callLog = logs.find((l) => l.includes('"event":"provider.call"') && l.includes('"provider":"admin_billing"'));
        assert.ok(callLog, "Controlled provider.call log must be emitted");
        const parsedLog = JSON.parse(callLog);
        assert.match(parsedLog.provider_call_id, /^[0-9a-f-]{36}$/);
        assert.notEqual(parsedLog.provider_call_id, res12.eventId, "provider_call_id must NOT reuse eventId / X-Request-ID");
        assert.ok(!callLog.includes("resp_secret_12_test"), "Logs must NOT leak OpenAI response ID");
      } finally {
        console.error = origErr;
        console.log = origLog;
      }
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});
