/**
 * End-to-end verification through Memoia's REAL default entrypoints:
 * - `createApp` HTTP API (`blobs`, `blobs/flush`, `flush`, `operations/:id`,
 *   `sources/messages/by-id`, `DELETE /api/users/:id`, and `POST /webhooks/openai`)
 * - `reconcile(runtime)` (same function invoked by Cloudflare 5-minute Cron)
 * - ZERO injected fake business handlers, ZERO manual final-table inserts.
 * Only external HTTP (OpenAI `/v1/responses*`, `/v1/embeddings`, and `ADMIN_URL`)
 * is simulated.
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
import { reconcile } from "../src/maintenance.js";
import { maintenanceTasks } from "../src/maintenance-task.js";
import { createRuntime, type Runtime, type RuntimeEnv } from "../src/runtime.js";
import { recordUsageOnce } from "../src/models.js";

const dbUrl = process.env.MEMOIA_TEST_DATABASE_URL;
const TEST_SECRET_RAW = Buffer.from("memoia-e2e-webhook-secret-32byte").toString("base64");
const TEST_WEBHOOK_SECRET = `whsec_${TEST_SECRET_RAW}`;
const ROOT_TOKEN = "root-synthetic-e2e-token";

const TEST_MEMOIA_CONFIG = JSON.stringify({
  best_llm_model: "gpt-6-luna",
  llm_reasoning_effort: "high",
  language: "zh",
  use_timezone: "UTC",
  embedding_provider: "openai",
  embedding_model: "text-embedding-3-large",
  embedding_dim: 1536,
  embedding_batch_size: 64,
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

function signWebhook(body: string, opts?: { secret?: string; timestamp?: number }) {
  const secretRaw = (opts?.secret ?? TEST_WEBHOOK_SECRET).replace(/^whsec_/, "");
  const timestamp = String(opts?.timestamp ?? Math.floor(Date.now() / 1000));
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

type CreatedCall = {
  id: string;
  body: Record<string, any>;
  response: Record<string, any>;
};

function createFakeOpenAI() {
  let seq = 0;
  const byId = new Map<string, Record<string, any>>();
  const created: CreatedCall[] = [];
  const cancelled: string[] = [];
  const retrieved: string[] = [];
  const queue: Array<(req: Record<string, any>, id: string) => Record<string, any>> = [];
  const overrideRetrieve = new Map<string, () => Response>();

  const fetcher: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);

    if (req.method === "POST" && url.pathname.endsWith("/embeddings")) {
      const payload = (await req.json()) as { input: string | string[] };
      const inputs = Array.isArray(payload.input) ? payload.input : [payload.input];
      return Response.json({
        object: "list",
        data: inputs.map((_, index) => ({
          object: "embedding",
          index,
          embedding: unitVector(1536),
        })),
        model: "text-embedding-3-large",
        usage: { prompt_tokens: 4 * inputs.length, total_tokens: 4 * inputs.length },
      });
    }

    if (req.method === "POST" && url.pathname.endsWith("/responses")) {
      const body = (await req.json()) as Record<string, any>;
      const id = `resp_e2e_${++seq}`;
      const producer = queue.shift();
      const response = producer
        ? producer(body, id)
        : {
            id,
            object: "response",
            status: "queued",
            model: body.model,
            service_tier: body.service_tier ?? "default",
            metadata: body.metadata ?? {},
            output: [],
            usage: null,
          };
      // Ensure response.id matches assigned id and echo correlation metadata unless producer overrode it.
      if (!response.id) response.id = id;
      if (response.metadata === undefined) response.metadata = body.metadata ?? {};
      byId.set(response.id, response);
      created.push({ id: response.id, body, response });
      // Return queued response on create (true async Background lifecycle).
      return Response.json({
        id: response.id,
        object: "response",
        status: "queued",
        model: body.model,
        service_tier: body.service_tier ?? "default",
        metadata: response.metadata,
        output: [],
        usage: null,
      });
    }

    const cancelMatch = /\/responses\/(resp_[^/]+)\/cancel$/.exec(url.pathname);
    if (req.method === "POST" && cancelMatch) {
      const id = cancelMatch[1];
      cancelled.push(id);
      const existing = byId.get(id);
      if (existing) existing.status = "cancelled";
      return Response.json(existing ?? { id, object: "response", status: "cancelled" });
    }

    const getMatch = /\/responses\/(resp_[^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && getMatch) {
      const id = getMatch[1];
      retrieved.push(id);
      const custom = overrideRetrieve.get(id);
      if (custom) return custom();
      const existing = byId.get(id);
      if (!existing) {
        return Response.json({ error: { message: "Not found", type: "invalid_request_error" } }, { status: 404 });
      }
      return Response.json(existing);
    }

    throw new Error(`Unexpected fake OpenAI request: ${req.method} ${url.pathname}`);
  };

  return {
    fetcher,
    created,
    byId,
    cancelled,
    retrieved,
    queue,
    overrideRetrieve,
    reset() {
      created.length = 0;
      cancelled.length = 0;
      retrieved.length = 0;
      queue.length = 0;
      overrideRetrieve.clear();
    },
  };
}

async function seedProjectUser(client: pg.Client, projectId: string, projectSecret: string, userId: string, usageLeft = 100000) {
  const billingId = crypto.randomUUID();
  await client.query(
    "INSERT INTO memoia.projects (id, project_id, project_secret, status) VALUES ($1,$2,$3,'active')",
    [crypto.randomUUID(), projectId, projectSecret],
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

test(
  "default HTTP + reconcile entrypoints execute Fact, Profile, Event Background flows, counterexamples, ADMIN_URL faults, and Queue regression",
  { skip: !dbUrl },
  async () => {
    const dbName = `memoia_e2e_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const adminUrl = new URL(dbUrl!);
    adminUrl.pathname = "/postgres";
    const bootstrap = new pg.Client({ connectionString: adminUrl.toString() });
    await bootstrap.connect();
    await bootstrap.query(`CREATE DATABASE "${dbName}"`);
    await bootstrap.end();

    const isolatedUrlObj = new URL(dbUrl!);
    isolatedUrlObj.pathname = `/${dbName}`;
    const isolatedUrl = isolatedUrlObj.toString();
    const setupPool = new pg.Pool({ connectionString: isolatedUrl, max: 4 });
    const migDir = fileURLToPath(new URL("../migrations", import.meta.url));
    const migFiles = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of migFiles) {
      await setupPool.query(readFileSync(join(migDir, file), "utf8"));
    }
    await setupPool.end();

    const admin = new pg.Client({ connectionString: isolatedUrl });
    await admin.connect();
    const db = new Database(isolatedUrl);
    const fake = createFakeOpenAI();
    const projectId = crypto.randomUUID();
    const projectSecret = `sk-${projectId}-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const userId = crypto.randomUUID();
    const authHeaders = {
      Authorization: `Bearer ${projectSecret}`,
      "Content-Type": "application/json",
    };

    const baseEnv: RuntimeEnv = {
      ACCESS_TOKEN: ROOT_TOKEN,
      DATABASE_URL: isolatedUrl,
      OPENAI_API_KEY: "sk-synthetic-e2e",
      OPENAI_BASE_URL: "https://api.openai.com/v1",
      EMBEDDING_API_KEY: "sk-synthetic-embed",
      EMBEDDING_BASE_URL: "https://api.openai.com/v1",
      OPENAI_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      MAINTENANCE_ENABLED: "true",
      MEMOIA_WRITES_ENABLED: "true",
      MEMOIA_CONFIG: TEST_MEMOIA_CONFIG,
    };

    // Real default createApp — NO backgroundWebhook injection!
    const makeRuntime = (env: RuntimeEnv, signal?: AbortSignal): Runtime => {
      const rt = createRuntime(env, signal, db);
      rt.modelFetch = fake.fetcher;
      return rt;
    };
    const app = createApp(makeRuntime);

    const postWebhook = async (responseId: string, eventType = "response.completed", env = baseEnv) => {
      const body = JSON.stringify({
        id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
        object: "event",
        created_at: Math.floor(Date.now() / 1000),
        type: eventType,
        data: { id: responseId },
      });
      return app.request(
        "http://memoia.example/webhooks/openai",
        { method: "POST", body, headers: signWebhook(body) },
        env,
      );
    };

    try {
      await seedProjectUser(admin, projectId, projectSecret, userId);

      // ──────────────────────────────────────────────────────────────
      // 1. Missing secret & invalid signature fail closed; /api/* unaffected
      // ──────────────────────────────────────────────────────────────
      const noSecretEnv = { ...baseEnv, OPENAI_WEBHOOK_SECRET: undefined };
      const missingRes = await app.request(
        "http://memoia.example/webhooks/openai",
        { method: "POST", body: "{}" },
        noSecretEnv,
      );
      assert.equal(missingRes.status, 503);
      assert.equal(((await missingRes.json()) as { detail?: { code?: string } }).detail?.code, "webhook_secret_missing");

      const apiOk = await app.request(
        "http://memoia.example/api/project/identity",
        { headers: { Authorization: `Bearer ${ROOT_TOKEN}` } },
        noSecretEnv,
      );
      assert.equal(apiOk.status, 200);

      const badSigRes = await app.request(
        "http://memoia.example/webhooks/openai",
        {
          method: "POST",
          body: JSON.stringify({ id: "evt_bad", type: "response.completed", created_at: Math.floor(Date.now() / 1000), data: { id: "resp_bad_1" } }),
          headers: { "webhook-id": "m1", "webhook-timestamp": String(Math.floor(Date.now() / 1000)), "webhook-signature": "v1,bad" },
        },
        baseEnv,
      );
      assert.equal(badSigRes.status, 401);

      // ──────────────────────────────────────────────────────────────
      // 2. Fact extraction normal flow: immediate direct submit (store:true, no previous_response_id)
      //    + multi-turn tools (stage_facts -> finish_facts) + signed webhook
      //    + duplicate webhook ACK without double billing
      // ──────────────────────────────────────────────────────────────
      fake.reset();
      fake.queue.push(
        // Turn 1: stage_facts tool call
        (req, id) => ({
          id,
          object: "response",
          status: "completed",
          model: req.model,
          service_tier: "flex",
          metadata: req.metadata,
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          output: [{
            type: "function_call",
            call_id: "call_fact_stage_1",
            name: "stage_facts",
            arguments: JSON.stringify({
              messages: [{
                message_id: "m1",
                facts: [{
                  content: "用户喜欢喝龙井绿茶。",
                  subject: "user",
                  reporter: "user",
                  certainty: "asserted",
                  any_of: [{ all_of: ["m1"] }],
                  fact_time: null,
                }],
              }],
            }),
          }],
        }),
        // Turn 2: finish_facts
        (req, id) => ({
          id,
          object: "response",
          status: "completed",
          model: req.model,
          service_tier: "flex",
          metadata: req.metadata,
          usage: { input_tokens: 80, output_tokens: 15, total_tokens: 95 },
          output: [{
            type: "function_call",
            call_id: "call_fact_finish_1",
            name: "finish_facts",
            arguments: JSON.stringify({
              candidate: {
                messages: [{
                  message_id: "m1",
                  facts: [{
                    content: "用户喜欢喝龙井绿茶。",
                    subject: "user",
                    reporter: "user",
                    certainty: "asserted",
                    any_of: [{ all_of: ["m1"] }],
                    fact_time: null,
                  }],
                }],
              },
            }),
          }],
        }),
      );

      const blobRes = await app.request(
        `http://memoia.example/api/users/${userId}/blobs`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: "e2e-append-1",
            source_id: "conv_1",
            messages: [
              { message_id: "m1", role: "user", content: "我平时最喜欢喝龙井绿茶。", occurred_at: "2026-12-20T08:00:00Z" },
            ],
          }),
        },
        baseEnv,
      );
      assert.equal(blobRes.status, 202);
      const blobJson = (await blobRes.json()) as { operation_id: string; blob_id: string };
      assert.ok(blobJson.operation_id);
      assert.ok(blobJson.blob_id);

      const factFlushRes = await app.request(
        `http://memoia.example/api/users/${userId}/blobs/flush?blob_id=${encodeURIComponent(blobJson.blob_id)}`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: "e2e-fact-flush-1",
            append_operation_ids: [blobJson.operation_id],
          }),
        },
        baseEnv,
      );
      assert.equal(factFlushRes.status, 202);
      const factFlushJson = (await factFlushRes.json()) as { operation_id: string; status: string };
      const factFlushId = factFlushJson.operation_id;

      // Immediately submitted straight to OpenAI Background — did NOT wait for Cron or Queue!
      assert.equal(fake.created.length, 1, "Fact flush must submit immediately on creation");
      assert.equal(fake.created[0].body.background, true);
      assert.equal(fake.created[0].body.store, true);
      assert.equal(fake.created[0].body.previous_response_id, undefined);
      assert.ok(fake.created[0].body.metadata?.memoia_call_id);
      const respFact1 = fake.created[0].id;

      const afterCreateTask = (await admin.query("SELECT execution_mode, status, lease_id FROM memoia.queue_tasks WHERE id=$1", [factFlushId])).rows[0];
      assert.equal(afterCreateTask.execution_mode, "background");
      assert.equal(afterCreateTask.status, "model_running");
      assert.equal(afterCreateTask.lease_id, respFact1);

      // Deliver validly signed webhook for Turn 1 -> executes stage_facts -> immediately submits Turn 2!
      const whFact1 = await postWebhook(respFact1);
      assert.equal(whFact1.status, 200);
      assert.equal(fake.created.length, 2, "Turn 2 must submit immediately after stage_facts tool call");
      assert.equal(fake.created[1].body.store, true);
      assert.equal(fake.created[1].body.previous_response_id, undefined);
      const respFact2 = fake.created[1].id;

      // Deliver validly signed webhook for Turn 2 -> finish_facts -> embed -> commit memory_facts!
      const whFact2 = await postWebhook(respFact2);
      assert.equal(whFact2.status, 200);

      // Duplicate/late webhook replay -> 200 ACK, zero double billing or extra facts.
      const whFact2Dup = await postWebhook(respFact2);
      assert.equal(whFact2Dup.status, 200);

      const factRows = (await admin.query("SELECT content FROM memoia.memory_facts WHERE user_id=$1 AND project_id=$2", [userId, projectId])).rows;
      assert.equal(factRows.length, 1);
      assert.equal(factRows[0].content, "用户喜欢喝龙井绿茶。");

      const factReceiptRes = await app.request(
        `http://memoia.example/api/users/${userId}/operations/${factFlushId}`,
        { headers: authHeaders },
        baseEnv,
      );
      assert.equal(factReceiptRes.status, 200);
      const factReceiptText = await factReceiptRes.text();
      assert.equal(JSON.parse(factReceiptText).status, "completed");
      assert.ok(!factReceiptText.includes("resp_e2e_"), "Public receipt must not leak internal response IDs");

      const usageFact = (await admin.query("SELECT count(*)::int AS n FROM memoia.usage_events WHERE project_id=$1 AND user_id=$2 AND usage->>'kind'='fact_extraction'", [projectId, userId])).rows[0].n;
      const usageEmbed = (await admin.query("SELECT count(*)::int AS n FROM memoia.usage_events WHERE project_id=$1 AND user_id=$2 AND usage->>'kind'='embedding'", [projectId, userId])).rows[0].n;
      assert.equal(usageFact, 2, "Expected exactly 1 fact_extraction usage_event per model turn (no double billing on replay)");
      assert.equal(usageEmbed, 1, "Expected exactly 1 embedding usage_event for the committed fact");

      // ──────────────────────────────────────────────────────────────
      // 3. Shared Maintenance (Profile + Event) normal flow: immediate direct submit
      //    (store:true + compaction 256000) + multi-turn tools + signed webhook
      // ──────────────────────────────────────────────────────────────
      fake.reset();
      fake.queue.push(
        (req, id) => ({
          id,
          object: "response",
          status: "completed",
          model: req.model,
          service_tier: "flex",
          metadata: req.metadata,
          usage: { input_tokens: 150, output_tokens: 40, total_tokens: 190 },
          output: [
            {
              type: "function_call",
              call_id: "call_prof_1",
              name: "stage_profile",
              arguments: JSON.stringify({
                changes: [{
                  action: "upsert",
                  id: null,
                  topic: "interests_hobbies",
                  sub_topic: "overview",
                  content: "喜欢喝龙井绿茶。",
                  fact_ids: ["f1"],
                }],
              }),
            },
            {
              type: "function_call",
              call_id: "call_evt_1",
              name: "stage_event",
              arguments: JSON.stringify({
                changes: [{
                  action: "upsert",
                  id: null,
                  content: "用户提到了平时喜欢喝龙井绿茶。",
                  fact_ids: ["f1"],
                }],
              }),
            },
          ],
        }),
        (req, id) => ({
          id,
          object: "response",
          status: "completed",
          model: req.model,
          service_tier: "flex",
          metadata: req.metadata,
          usage: { input_tokens: 120, output_tokens: 20, total_tokens: 140 },
          output: [{
            type: "message",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: "Completed." }],
          }],
        }),
      );

      const maintFlushRes = await app.request(
        `http://memoia.example/api/users/${userId}/flush`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ idempotency_key: "e2e-maint-flush-1" }),
        },
        baseEnv,
      );
      assert.equal(maintFlushRes.status, 202);
      const maintFlushId = ((await maintFlushRes.json()) as { operation_id: string }).operation_id;

      // Immediately submitted straight to OpenAI Background with store:true + compaction(256000)!
      assert.equal(fake.created.length, 1, "Maintenance flush must submit immediately on creation");
      assert.equal(fake.created[0].body.background, true);
      assert.equal(fake.created[0].body.store, true);
      assert.equal(fake.created[0].body.truncation, "disabled");
      assert.deepEqual(fake.created[0].body.context_management, [{ type: "compaction", compact_threshold: 256000 }]);
      const respMaint1 = fake.created[0].id;

      // Deliver Turn 1 signed webhook -> stages profile + event -> submits Turn 2 with previous_response_id!
      const whMaint1 = await postWebhook(respMaint1);
      assert.equal(whMaint1.status, 200);
      assert.equal(fake.created.length, 2);
      assert.equal(fake.created[1].body.previous_response_id, respMaint1);
      assert.equal(fake.created[1].body.input.length, 2);
      const respMaint2 = fake.created[1].id;

      // Deliver Turn 2 signed webhook -> publishes Profile + Event + Revisions + Event-Fact links!
      const whMaint2 = await postWebhook(respMaint2);
      assert.equal(whMaint2.status, 200);

      const profRows = (await admin.query("SELECT attributes->>'topic' AS topic, content FROM memoia.user_profiles WHERE user_id=$1 AND project_id=$2", [userId, projectId])).rows;
      const revRows = (await admin.query("SELECT id FROM memoia.memory_profile_revisions WHERE user_id=$1 AND project_id=$2", [userId, projectId])).rows;
      const evtRows = (await admin.query("SELECT id, event_data->>'event_tip' AS tip FROM memoia.user_events WHERE user_id=$1 AND project_id=$2", [userId, projectId])).rows;
      const efRows = (await admin.query("SELECT fact_id FROM memoia.memory_event_facts WHERE user_id=$1 AND project_id=$2", [userId, projectId])).rows;
      assert.equal(profRows.length, 1, `toolOutputs=${JSON.stringify(fake.created[1]?.body?.input)} maint=${JSON.stringify(await admin.query("SELECT status, result, error FROM memoia.memory_operations WHERE id=$1", [maintFlushId]).then(r=>r.rows[0]))}`);
      assert.equal(profRows[0].topic, "interests_hobbies");
      assert.equal(revRows.length, 1);
      assert.equal(evtRows.length, 1);
      assert.equal(efRows.length, 1);

      const maintReceiptRes = await app.request(
        `http://memoia.example/api/users/${userId}/operations/${maintFlushId}`,
        { headers: authHeaders },
        baseEnv,
      );
      assert.equal(maintReceiptRes.status, 200);
      const maintReceiptText = await maintReceiptRes.text();
      assert.equal(JSON.parse(maintReceiptText).status, "completed");
      assert.ok(!maintReceiptText.includes("resp_e2e_"), "Public maintenance receipt must not leak response ID");

      // ──────────────────────────────────────────────────────────────
      // 4. Missed-webhook recovery via REAL reconcile(runtime) for BOTH
      //    Fact AND Maintenance (plus Flex -> Standard async fallback!)
      // ──────────────────────────────────────────────────────────────
      fake.reset();
      fake.queue.push(
        // Turn 1: Flex async server_error with empty output -> must fall back to Standard (default)!
        (req, id) => ({
          id,
          object: "response",
          status: "failed",
          model: req.model,
          service_tier: "flex",
          metadata: req.metadata,
          output: [],
          usage: null,
          error: { code: "server_error", message: "flex transient" },
        }),
        // Turn 2: Standard succeeds with finish_facts
        (req, id) => ({
          id,
          object: "response",
          status: "completed",
          model: req.model,
          service_tier: "default",
          metadata: req.metadata,
          usage: { input_tokens: 70, output_tokens: 10, total_tokens: 80 },
          output: [{
            type: "function_call",
            call_id: "call_fact_miss_1",
            name: "finish_facts",
            arguments: JSON.stringify({
              candidate: {
                messages: [{
                  message_id: "m2",
                  facts: [{
                    content: "用户周末经常去爬山。",
                    subject: "user",
                    reporter: "user",
                    certainty: "asserted",
                    any_of: [{ all_of: ["m2"] }],
                    fact_time: null,
                  }],
                }],
              },
            }),
          }],
        }),
      );

      const b2 = await app.request(
        `http://memoia.example/api/users/${userId}/blobs`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: "e2e-append-2",
            source_id: "conv_1",
            messages: [
              { message_id: "m2", role: "user", content: "我周末经常去爬山。", occurred_at: "2026-12-21T08:00:00Z" },
            ],
          }),
        },
        baseEnv,
      );
      const b2Json = (await b2.json()) as { operation_id: string; blob_id: string };
      const f2 = await app.request(
        `http://memoia.example/api/users/${userId}/blobs/flush?blob_id=${encodeURIComponent(b2Json.blob_id)}`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ idempotency_key: "e2e-fact-flush-2", append_operation_ids: [b2Json.operation_id] }),
        },
        baseEnv,
      );
      const f2Id = ((await f2.json()) as { operation_id: string }).operation_id;
      assert.equal(fake.created[0].body.service_tier, "flex");

      // Webhook is LOST — advance next_run_at and run real reconcile(runtime)!
      await admin.query("UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1", [f2Id]);
      await reconcile(makeRuntime(baseEnv));
      assert.equal(fake.created.length, 2, "Async Flex failure must fall back immediately to Standard");
      assert.equal(fake.created[1].body.service_tier, "default");

      // Second webhook also lost -> reconcile recovers it too!
      await admin.query("UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1", [f2Id]);
      await reconcile(makeRuntime(baseEnv));
      const f2Receipt = await app.request(
        `http://memoia.example/api/users/${userId}/operations/${f2Id}`,
        { headers: authHeaders },
        baseEnv,
      );
      assert.equal(((await f2Receipt.json()) as { status: string }).status, "completed");

      // Maintenance missed webhook recovery via real reconcile(runtime)
      fake.reset();
      fake.queue.push((req, id) => ({
        id,
        object: "response",
        status: "completed",
        model: req.model,
        service_tier: "flex",
        metadata: req.metadata,
        usage: { input_tokens: 90, output_tokens: 15, total_tokens: 105 },
        output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
      }));
      const m2 = await app.request(
        `http://memoia.example/api/users/${userId}/flush`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({ idempotency_key: "e2e-maint-flush-2" }) },
        baseEnv,
      );
      const m2Id = ((await m2.json()) as { operation_id: string }).operation_id;
      await admin.query("UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1", [m2Id]);
      await reconcile(makeRuntime(baseEnv));
      const m2Receipt = await app.request(
        `http://memoia.example/api/users/${userId}/operations/${m2Id}`,
        { headers: authHeaders },
        baseEnv,
      );
      assert.equal(((await m2Receipt.json()) as { status: string }).status, "completed");

      // ──────────────────────────────────────────────────────────────
      // 5. Valid signature with mismatched metadata.memoia_call_id MUST reject & NOT bill
      //    + 404 recovery + submitting crash zero auto-resend + prepared race once-only
      // ──────────────────────────────────────────────────────────────
      fake.reset();
      fake.queue.push((req, id) => ({
        id,
        object: "response",
        status: "completed",
        model: req.model,
        service_tier: "flex",
        metadata: { memoia_call_id: "00000000-0000-4000-8000-00000000dead" }, // tampered!
        usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
        output: [],
      }));
      const b3 = await app.request(
        `http://memoia.example/api/users/${userId}/blobs`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: "e2e-append-3",
            source_id: "conv_1",
            messages: [{ message_id: "m3", role: "user", content: "今天天气不错。", occurred_at: "2026-12-22T01:00:00Z" }],
          }),
        },
        baseEnv,
      );
      const b3Json = (await b3.json()) as { operation_id: string; blob_id: string };
      const f3 = await app.request(
        `http://memoia.example/api/users/${userId}/blobs/flush?blob_id=${encodeURIComponent(b3Json.blob_id)}`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ idempotency_key: "e2e-fact-flush-3", append_operation_ids: [b3Json.operation_id] }),
        },
        baseEnv,
      );
      const f3Id = ((await f3.json()) as { operation_id: string }).operation_id;
      const respMismatch = fake.created[0].id;
      const usageBeforeMismatch = (await admin.query("SELECT count(*)::int AS n FROM memoia.usage_events WHERE project_id=$1", [projectId])).rows[0].n;
      const mismatchRes = await postWebhook(respMismatch);
      assert.equal(mismatchRes.status, 200);
      assert.equal(((await mismatchRes.json()) as { outcome?: string }).outcome, "rejected_mismatch");
      const usageAfterMismatch = (await admin.query("SELECT count(*)::int AS n FROM memoia.usage_events WHERE project_id=$1", [projectId])).rows[0].n;
      assert.equal(usageAfterMismatch, usageBeforeMismatch, "Mismatched correlationId must not bill");
      const mismatchTask = (await admin.query("SELECT status, result_code FROM memoia.queue_tasks WHERE id=$1", [f3Id])).rows[0];
      assert.equal(mismatchTask.status, "manual", "Mismatched correlationId must quarantine task to manual");

      // 404 recovery on a separate task -> retries cleanly within budget and completes!
      fake.reset();
      const b3b = await app.request(
        `http://memoia.example/api/users/${userId}/blobs`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: "e2e-append-3b",
            source_id: "conv_1",
            messages: [{ message_id: "m3b", role: "user", content: "测试 404 恢复。", occurred_at: "2026-12-22T01:30:00Z" }],
          }),
        },
        baseEnv,
      );
      const b3bJson = (await b3b.json()) as { operation_id: string; blob_id: string };
      const f3b = await app.request(
        `http://memoia.example/api/users/${userId}/blobs/flush?blob_id=${encodeURIComponent(b3bJson.blob_id)}`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ idempotency_key: "e2e-fact-flush-3b", append_operation_ids: [b3bJson.operation_id] }),
        },
        baseEnv,
      );
      const f3bId = ((await f3b.json()) as { operation_id: string }).operation_id;
      const resp404 = fake.created[0].id;
      fake.overrideRetrieve.set(resp404, () =>
        Response.json({ error: { message: "Response not found", type: "invalid_request_error", code: "response_not_found" } }, { status: 404 }),
      );
      fake.queue.push((req, id) => ({
        id,
        object: "response",
        status: "completed",
        model: req.model,
        service_tier: "flex",
        metadata: req.metadata,
        usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
        output: [{
          type: "function_call",
          call_id: "call_fact_404_ok",
          name: "finish_facts",
          arguments: JSON.stringify({ candidate: { messages: [{ message_id: "m3b", facts: [] }] } }),
        }],
      }));
      await admin.query("UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1", [f3bId]);
      await reconcile(makeRuntime(baseEnv));
      // Item 7: Fact 404 enters bounded retry_wait (failure_count increments) before next attempt.
      await admin.query("UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1", [f3bId]);
      await reconcile(makeRuntime(baseEnv));
      const resp404Retry = fake.created[1].id;
      assert.notEqual(resp404Retry, resp404);
      await postWebhook(resp404Retry);
      const f3bReceipt = await app.request(
        `http://memoia.example/api/users/${userId}/operations/${f3bId}`,
        { headers: authHeaders },
        baseEnv,
      );
      assert.equal(((await f3bReceipt.json()) as { status: string }).status, "completed");

      // Submitting crash (expired running lease in submitting phase) -> ZERO auto-resend, parks in manual!
      fake.reset();
      const b4 = await app.request(
        `http://memoia.example/api/users/${userId}/blobs`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: "e2e-append-4",
            source_id: "conv_1",
            messages: [{ message_id: "m4", role: "user", content: "准备测试崩溃恢复。", occurred_at: "2026-12-22T02:00:00Z" }],
          }),
        },
        baseEnv,
      );
      const b4Json = (await b4.json()) as { operation_id: string; blob_id: string };
      const f4 = await app.request(
        `http://memoia.example/api/users/${userId}/blobs/flush?blob_id=${encodeURIComponent(b4Json.blob_id)}`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ idempotency_key: "e2e-fact-flush-4", append_operation_ids: [b4Json.operation_id] }),
        },
        baseEnv,
      );
      const f4Id = ((await f4.json()) as { operation_id: string }).operation_id;
      // Simulate expired running slice that crashed in `submitting` phase while holding its resp_ ID.
      await admin.query(
        `UPDATE memoia.queue_tasks
            SET status='running',
                started_at = clock_timestamp() - interval '20 seconds',
                lease_expires_at = clock_timestamp() - interval '10 seconds',
                execution_state = jsonb_set(execution_state, '{backgroundTurn,phase}', '"submitting"'::jsonb)
          WHERE id=$1`,
        [f4Id],
      );
      const createsBeforeCrashReconcile = fake.created.length;
      await reconcile(makeRuntime(baseEnv));
      assert.equal(fake.created.length, createsBeforeCrashReconcile, "submitting crash must never auto-resend");
      const crashedTask = (await admin.query("SELECT status, result_code FROM memoia.queue_tasks WHERE id=$1", [f4Id])).rows[0];
      assert.equal(crashedTask.status, "manual");
      assert.equal(crashedTask.result_code, "background_submit_unknown");

      // ──────────────────────────────────────────────────────────────
      // 6. Withdrawal (allow_model_calls: false) cancels active Background task
      //    & fires external cancel outside DB tx; forgetUser cascades & anonymizes
      // ──────────────────────────────────────────────────────────────
      fake.reset();
      const b5 = await app.request(
        `http://memoia.example/api/users/${userId}/blobs`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: "e2e-append-5",
            source_id: "conv_withdraw",
            messages: [{ message_id: "mw1", role: "user", content: "这条消息稍后会撤回。", occurred_at: "2026-12-22T03:00:00Z" }],
          }),
        },
        baseEnv,
      );
      const b5Json = (await b5.json()) as { operation_id: string; blob_id: string };
      const f5 = await app.request(
        `http://memoia.example/api/users/${userId}/blobs/flush?blob_id=${encodeURIComponent(b5Json.blob_id)}`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ idempotency_key: "e2e-fact-flush-5", append_operation_ids: [b5Json.operation_id] }),
        },
        baseEnv,
      );
      const f5Id = ((await f5.json()) as { operation_id: string }).operation_id;
      const respWithdraw = fake.created[0].id;

      const delRes = await app.request(
        `http://memoia.example/api/users/${userId}/sources/messages/by-id?source_id=conv_withdraw`,
        {
          method: "DELETE",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: "e2e-withdraw-1",
            message_ids: ["mw1"],
            allow_model_calls: false,
          }),
        },
        baseEnv,
      );
      assert.equal(delRes.status, 200);
      for (let i = 0; i < 50 && !fake.cancelled.includes(respWithdraw); i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(fake.cancelled.includes(respWithdraw), "Withdrawal must cancel external OpenAI response asynchronously");
      assert.equal((await admin.query("SELECT status FROM memoia.queue_tasks WHERE id=$1", [f5Id])).rows[0].status, "failed");

      // Forget user -> tombstone + cascades + anonymizes usage_events.
      const forgetRes = await app.request(
        `http://memoia.example/api/users/${userId}`,
        { method: "DELETE", headers: authHeaders },
        baseEnv,
      );
      assert.equal(forgetRes.status, 200);
      const tombstone = (await admin.query("SELECT count(*)::int AS n FROM memoia.memory_user_tombstones WHERE project_id=$1 AND user_id=$2", [projectId, userId])).rows[0].n;
      assert.equal(tombstone, 1);
      const lingeringFacts = (await admin.query("SELECT count(*)::int AS n FROM memoia.memory_facts WHERE project_id=$1 AND user_id=$2", [projectId, userId])).rows[0].n;
      assert.equal(lingeringFacts, 0);
      const unanonymized = (await admin.query("SELECT count(*)::int AS n FROM memoia.usage_events WHERE project_id=$1 AND user_id=$2", [projectId, userId])).rows[0].n;
      assert.equal(unanonymized, 0);

      // ──────────────────────────────────────────────────────────────
      // 7. Optional ADMIN_URL external billing debit recovery (non-deduplicating fake upstream):
      //    - unsent (pre-send failure) vs needs_reconciliation (debited, response lost)
      //    - pending_send (crash before confirming) never auto-resends on replay
      //    - public /api/project/usage/events does NOT leak internal external_debit
      // ──────────────────────────────────────────────────────────────
      const origFetch = globalThis.fetch;
      const adminUser = crypto.randomUUID();
      await admin.query("INSERT INTO memoia.users (id, project_id, additional_fields) VALUES ($1,$2,'{}'::jsonb)", [adminUser, projectId]);
      try {
        // Non-deduplicating upstream simulator: every received PUT increments requests AND debits!
        let upstreamRequests = 0;
        let upstreamDebits = 0;
        const putIds: string[] = [];
        globalThis.fetch = async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith("https://admin.e2e.invalid")) {
            upstreamRequests++;
            upstreamDebits++;
            putIds.push(new Headers(init?.headers).get("X-Request-ID") ?? "");
            throw new TypeError("connection dropped after upstream debit");
          }
          return origFetch(input, init);
        };

        // Case A: clearly unsent (invalid ADMIN_URL fails before fetch) -> 0 upstream requests, 0 debits,
        // durable external_debit.state = 'unsent'; replay finds original row and does NOT auto-resend.
        const rtInvalidAdmin = makeRuntime({ ...baseEnv, ADMIN_URL: "not-a-valid-url", ADMIN_TOKEN: "tok" });
        const unsent = await recordUsageOnce(
          rtInvalidAdmin,
          projectId,
          "e2e_admin_unsent",
          { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          "fact_extraction",
          { model: "gpt-6.1-terra", userId: adminUser },
        );
        const unsentReplay = await recordUsageOnce(
          makeRuntime({ ...baseEnv, ADMIN_URL: "https://admin.e2e.invalid", ADMIN_TOKEN: "tok" }),
          projectId,
          "e2e_admin_unsent",
          { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          "fact_extraction",
          { model: "gpt-6.1-terra", userId: adminUser },
        );
        assert.equal(unsent.recorded, true);
        assert.equal(unsent.externalDebit.outcome, "unsent");
        assert.equal(unsent.externalDebit.requestSent, false);
        assert.equal(unsentReplay.recorded, false);
        assert.equal(upstreamRequests, 0);
        assert.equal(upstreamDebits, 0);
        const unsentRow = (await admin.query("SELECT usage->'external_debit' AS d FROM memoia.usage_events WHERE id=$1", [unsent.eventId])).rows[0].d;
        assert.equal(unsentRow.state, "unsent");
        assert.equal(unsentRow.request_id, unsent.eventId);
        assert.equal(unsentRow.request_sent, false);

        // Case B: sent, upstream debited, response lost -> durable state = 'needs_reconciliation',
        // replay finds original row and does NOT re-call non-deduplicating upstream (requests=1, debits=1).
        const rtUnconf = makeRuntime({ ...baseEnv, ADMIN_URL: "https://admin.e2e.invalid", ADMIN_TOKEN: "tok" });
        const unconf1 = await recordUsageOnce(
          rtUnconf,
          projectId,
          "e2e_admin_unconf",
          { input_tokens: 25, output_tokens: 15, total_tokens: 40 },
          "agent_loop",
          { model: "gpt-6-luna", userId: adminUser },
        );
        const unconf2 = await recordUsageOnce(
          rtUnconf,
          projectId,
          "e2e_admin_unconf",
          { input_tokens: 25, output_tokens: 15, total_tokens: 40 },
          "agent_loop",
          { model: "gpt-6-luna", userId: adminUser },
        );
        assert.equal(unconf1.externalDebit.outcome, "unconfirmed");
        assert.equal(unconf1.externalDebit.requestSent, true);
        assert.deepEqual(putIds, [unconf1.eventId]);
        assert.equal(unconf2.recorded, false);
        assert.equal(upstreamRequests, 1);
        assert.equal(upstreamDebits, 1);
        const unconfRow = (await admin.query("SELECT usage->'external_debit' AS d FROM memoia.usage_events WHERE id=$1", [unconf1.eventId])).rows[0].d;
        assert.equal(unconfRow.state, "needs_reconciliation");
        assert.equal(unconfRow.request_id, unconf1.eventId);
        assert.equal(unconfRow.request_sent, true);

        // Case C: crash while stuck in pending_send -> replay must NOT auto-resend (unknown treated as needs reconciliation).
        const { usageEventIdForCall } = await import("../src/usage.js");
        const crashedEventId = await usageEventIdForCall("e2e_admin_pending_crash");
        await admin.query(
          `INSERT INTO memoia.usage_events (id, project_id, user_id, occurred_at, usage)
           VALUES ($1,$2,$3,clock_timestamp(),$4::jsonb)`,
          [
            crashedEventId,
            projectId,
            adminUser,
            JSON.stringify({
              kind: "agent_loop",
              provider: "openai",
              model: "gpt-6-luna",
              service_tier: "flex",
              input_tokens: 12,
              output_tokens: 3,
              external_debit: {
                state: "pending_send",
                request_id: crashedEventId,
                total_usage: 15,
                request_sent: false,
                http_status: null,
                updated_at: new Date().toISOString(),
              },
            }),
          ],
        );
        const crashReplay = await recordUsageOnce(
          rtUnconf,
          projectId,
          "e2e_admin_pending_crash",
          { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
          "agent_loop",
          { model: "gpt-6-luna", userId: adminUser },
        );
        assert.equal(crashReplay.recorded, false);
        assert.equal(upstreamRequests, 1, "pending_send must never auto-resend on replay");
        assert.equal(upstreamDebits, 1);

        // Public /api/project/usage/events must strip internal external_debit field.
        const today = new Date().toISOString().slice(0, 10);
        const usageApiRes = await app.request(
          `http://memoia.example/api/project/usage/events?date=${today}&limit=50`,
          { headers: authHeaders },
          baseEnv,
        );
        assert.equal(usageApiRes.status, 200);
        const usageApiText = await usageApiRes.text();
        assert.ok(!usageApiText.includes("external_debit"), "Public usage API must not expose internal external_debit");
      } finally {
        globalThis.fetch = origFetch;
      }

      // ──────────────────────────────────────────────────────────────
      // 8. Legacy `execution_mode = 'queue'` coexistence & regression
      // ──────────────────────────────────────────────────────────────
      fake.reset();
      const qUser = crypto.randomUUID();
      await admin.query("INSERT INTO memoia.users (id, project_id, additional_fields) VALUES ($1,$2,'{}'::jsonb)", [qUser, projectId]);
      const qb = await app.request(
        `http://memoia.example/api/users/${qUser}/blobs`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: "e2e-queue-append-1",
            source_id: "conv_queue",
            messages: [{ message_id: "mq1", role: "user", content: "普通 Queue 回归消息。", occurred_at: "2026-12-22T04:00:00Z" }],
          }),
        },
        noSecretEnv,
      );
      const qbJson = (await qb.json()) as { operation_id: string; blob_id: string };
      const qf = await app.request(
        `http://memoia.example/api/users/${qUser}/blobs/flush?blob_id=${encodeURIComponent(qbJson.blob_id)}`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ idempotency_key: "e2e-queue-flush-1", append_operation_ids: [qbJson.operation_id] }),
        },
        noSecretEnv,
      );
      const qfId = ((await qf.json()) as { operation_id: string }).operation_id;
      assert.equal(fake.created.length, 0, "Legacy queue mode must not direct-submit to Background");
      const qRow = (await admin.query("SELECT execution_mode, status FROM memoia.queue_tasks WHERE id=$1", [qfId])).rows[0];
      assert.equal(qRow.execution_mode, "queue");
      assert.equal(qRow.status, "pending");

      const claimed = await maintenanceTasks.claimInTx(db, qfId, { type: "fact_flush" });
      assert.ok(claimed?.leaseId);
      const completed = await maintenanceTasks.completeInTx(db, qfId, claimed!.leaseId!, { resultCode: "COMPLETED" });
      assert.equal(completed?.status, "succeeded");
    } finally {
      await db.close().catch(() => {});
      await admin.end().catch(() => {});
      const cleanup = new pg.Client({ connectionString: adminUrl.toString() });
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await cleanup.end();
    }
  },
);
