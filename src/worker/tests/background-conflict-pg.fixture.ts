/**
 * Regression suite reproducing Terra's EXTRA maintenance conflict failure:
 * - Fact extracted at revision 1
 * - Maintenance Turn 1 stages Profile + Event referencing Fact f1 (rev 1)
 * - PUT /api/users/:uid/facts/:fact_id updates Fact to revision 2
 * - Final signed webhook OR missed-webhook reconcile hits maintenance_read_conflict
 *
 * Verifies:
 * 1. Webhook-first conflict settles cleanly to retry_wait (lease_id=NULL, cleared stale checkpoint),
 *    returns 200 settled_retry_wait (never 409 stuck running), preserves Fact rev 2, publishes no
 *    stale Profile/Event, records usage once per physical response, ignores duplicate/late webhook,
 *    does NOT spin across 3 consecutive reconcile cycles, and retries cleanly against rev 2.
 * 2. Missed-webhook Cron-first conflict settles identically; late webhook returns ignored.
 * 3. Exhausted conflict budget (limit=4) settles to terminal failed (lease_id=NULL), stops spinning,
 *    and unblocks the next maintenance flush batch.
 * 4. Commit-time conflict (Fact bumped right between validateRestored and commit) also settles cleanly.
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
import { createRuntime, type Runtime, type RuntimeEnv } from "../src/runtime.js";

const dbUrl = process.env.MEMOIA_TEST_DATABASE_URL;
const TEST_SECRET_RAW = Buffer.from("memoia-conflict-secret-32bytes-x").toString("base64");
const TEST_WEBHOOK_SECRET = `whsec_${TEST_SECRET_RAW}`;
const ROOT_TOKEN = "root-synthetic-conflict-token";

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

function createFakeOpenAI() {
  let seq = 0;
  const byId = new Map<string, Record<string, any>>();
  const created: Array<{ id: string; body: Record<string, any> }> = [];
  const retrieved: string[] = [];
  const queue: Array<(req: Record<string, any>, id: string) => Record<string, any>> = [];

  const fetcher: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);

    if (req.method === "POST" && url.pathname.endsWith("/embeddings")) {
      const payload = (await req.json()) as { input: string | string[] };
      const inputs = Array.isArray(payload.input) ? payload.input : [payload.input];
      return Response.json({
        object: "list",
        data: inputs.map((_, index) => ({ object: "embedding", index, embedding: unitVector(1536) })),
        model: "text-embedding-3-large",
        usage: { prompt_tokens: 4 * inputs.length, total_tokens: 4 * inputs.length },
      });
    }

    if (req.method === "POST" && url.pathname.endsWith("/responses")) {
      const body = (await req.json()) as Record<string, any>;
      const id = `resp_conf_${++seq}`;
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
      response.id = id;
      response.metadata = body.metadata ?? {};
      byId.set(id, response);
      created.push({ id, body });
      return Response.json({
        id,
        object: "response",
        status: "queued",
        model: body.model,
        service_tier: body.service_tier ?? "default",
        metadata: response.metadata,
        output: [],
        usage: null,
      });
    }

    const getMatch = /\/responses\/(resp_[^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && getMatch) {
      const id = getMatch[1];
      retrieved.push(id);
      const existing = byId.get(id);
      if (!existing) {
        return Response.json({ error: { message: "Not found" } }, { status: 404 });
      }
      return Response.json(existing);
    }

    throw new Error(`Unexpected fake OpenAI request: ${req.method} ${url.pathname}`);
  };

  return { fetcher, created, retrieved, queue, reset() { created.length = 0; retrieved.length = 0; queue.length = 0; } };
}

async function seedProjectUser(client: pg.Client, projectId: string, secret: string, userId: string) {
  const billingId = crypto.randomUUID();
  await client.query(
    "INSERT INTO memoia.projects (id, project_id, project_secret, status) VALUES ($1,$2,$3,'active')",
    [crypto.randomUUID(), projectId, secret],
  );
  await client.query("INSERT INTO memoia.billings (id, usage_left) VALUES ($1,$2)", [billingId, 100000]);
  await client.query("INSERT INTO memoia.project_billings (project_id, billing_id) VALUES ($1,$2)", [projectId, billingId]);
  await client.query("INSERT INTO memoia.users (id, project_id, additional_fields) VALUES ($1,$2,'{}'::jsonb)", [userId, projectId]);
}

function stageBothResponse(profileText: string, eventText: string) {
  return (req: Record<string, any>, id: string) => ({
    id,
    object: "response",
    status: "completed",
    model: req.model,
    service_tier: "flex",
    metadata: req.metadata,
    usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
    output: [
      {
        type: "function_call",
        call_id: `call_p_${id}`,
        name: "stage_profile",
        arguments: JSON.stringify({
          changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: profileText, fact_ids: ["f1"] }],
        }),
      },
      {
        type: "function_call",
        call_id: `call_e_${id}`,
        name: "stage_event",
        arguments: JSON.stringify({
          changes: [{ action: "upsert", id: null, content: eventText, fact_ids: ["f1"] }],
        }),
      },
    ],
  });
}

function doneMessageResponse(text = "Done.") {
  return (req: Record<string, any>, id: string) => ({
    id,
    object: "response",
    status: "completed",
    model: req.model,
    service_tier: "flex",
    metadata: req.metadata,
    usage: { input_tokens: 80, output_tokens: 15, total_tokens: 95 },
    output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text }] }],
  });
}

test(
  "maintenance_read_conflict settles cleanly across webhook-first, cron-first, budget exhaustion, and commit-time conflict",
  { skip: !dbUrl },
  async () => {
    const dbName = `memoia_conf_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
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
    const authHeaders = { Authorization: `Bearer ${projectSecret}`, "Content-Type": "application/json" };

    const env: RuntimeEnv = {
      ACCESS_TOKEN: ROOT_TOKEN,
      DATABASE_URL: isolatedUrl,
      OPENAI_API_KEY: "sk-synthetic-conflict",
      OPENAI_BASE_URL: "https://api.openai.com/v1",
      EMBEDDING_API_KEY: "sk-synthetic-embed",
      EMBEDDING_BASE_URL: "https://api.openai.com/v1",
      OPENAI_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      MAINTENANCE_ENABLED: "true",
      MEMOIA_WRITES_ENABLED: "true",
      MEMOIA_CONFIG: TEST_MEMOIA_CONFIG,
    };

    const makeRuntime = (bindings: RuntimeEnv, signal?: AbortSignal): Runtime => {
      const rt = createRuntime(bindings, signal, db);
      rt.modelFetch = fake.fetcher;
      return rt;
    };
    const app = createApp(makeRuntime);

    const postWebhook = async (responseId: string) => {
      const body = JSON.stringify({
        id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
        object: "event",
        created_at: Math.floor(Date.now() / 1000),
        type: "response.completed",
        data: { id: responseId },
      });
      return app.request("http://memoia.example/webhooks/openai", { method: "POST", body, headers: signWebhook(body) }, env);
    };

    const extractOneFact = async (userId: string, suffix: string, content: string, msgText: string) => {
      fake.queue.push((req, id) => ({
        id,
        object: "response",
        status: "completed",
        model: req.model,
        service_tier: "flex",
        metadata: req.metadata,
        usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
        output: [{
          type: "function_call",
          call_id: `call_ff_${id}`,
          name: "finish_facts",
          arguments: JSON.stringify({
            candidate: {
              messages: [{
                message_id: `m_${suffix}`,
                facts: [{ content, subject: "user", reporter: "user", certainty: "asserted", any_of: [{ all_of: [`m_${suffix}`] }], fact_time: null }],
              }],
            },
          }),
        }],
      }));
      const b = await app.request(
        `http://memoia.example/api/users/${userId}/blobs`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: `conf-app-${suffix}`,
            source_id: `src_${suffix}`,
            messages: [{ message_id: `m_${suffix}`, role: "user", content: msgText, occurred_at: "2026-12-20T08:00:00Z" }],
          }),
        },
        env,
      );
      assert.equal(b.status, 202);
      const bJson = (await b.json()) as { operation_id: string; blob_id: string };
      const f = await app.request(
        `http://memoia.example/api/users/${userId}/blobs/flush?blob_id=${encodeURIComponent(bJson.blob_id)}`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({ idempotency_key: `conf-ff-${suffix}`, append_operation_ids: [bJson.operation_id] }) },
        env,
      );
      assert.equal(f.status, 202);
      const wh = await postWebhook(fake.created.at(-1)!.id);
      assert.equal(wh.status, 200);
      const factRow = (await admin.query("SELECT id, revision FROM memoia.memory_facts WHERE user_id=$1 AND project_id=$2 ORDER BY created_at DESC LIMIT 1", [userId, projectId])).rows[0];
      assert.ok(factRow);
      assert.equal(String(factRow.revision), "1");
      return factRow.id as string;
    };

    const correctFact = (userId: string, factId: string, suffix: string, content: string) =>
      app.request(
        `http://memoia.example/api/users/${userId}/facts/${factId}`,
        {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            idempotency_key: `conf-put-${suffix}`,
            expected_revision: 1,
            reason: "synthetic user correction",
            content,
            subject: "user",
            reporter: "user",
            certainty: "asserted",
            support_groups: [[`m_${suffix}`]],
            fact_time: null,
          }),
        },
        env,
      );

    try {
      const u1 = crypto.randomUUID();
      const u2 = crypto.randomUUID();
      const u3 = crypto.randomUUID();
      await seedProjectUser(admin, projectId, projectSecret, u1);
      await admin.query("INSERT INTO memoia.users (id, project_id, additional_fields) VALUES ($1,$3,'{}'::jsonb),($2,$3,'{}'::jsonb)", [u2, u3, projectId]);

      // ──────────────────────────────────────────────────────────────────
      // Scenario 1: Webhook-first maintenance_read_conflict (exact Terra repro)
      // ──────────────────────────────────────────────────────────────────
      const factId1 = await extractOneFact(u1, "u1", "用户喜欢喝绿茶。", "我喜欢喝绿茶。");
      fake.reset();
      fake.queue.push(
        stageBothResponse("喜欢喝绿茶。", "用户提到喜欢喝绿茶。"),
        doneMessageResponse(),
      );

      const m1Res = await app.request(
        `http://memoia.example/api/users/${u1}/flush`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({ idempotency_key: "conf-m1" }) },
        env,
      );
      assert.equal(m1Res.status, 202);
      const m1Id = ((await m1Res.json()) as { operation_id: string }).operation_id;
      const resp1 = fake.created[0].id;

      // Turn 1 stages Profile + Event referencing Fact f1 (rev 1) and submits Turn 2.
      const wh1 = await postWebhook(resp1);
      assert.equal(wh1.status, 200);
      const resp2 = fake.created[1].id;

      // PUT /api/users/:uid/facts/:fact_id corrects Fact f1 -> revision 2!
      const putRes = await correctFact(u1, factId1, "u1", "用户喜欢喝岩茶。");
      assert.equal(putRes.status, 200);
      assert.equal((await admin.query("SELECT revision, content FROM memoia.memory_facts WHERE id=$1", [factId1])).rows[0].revision.toString(), "2");

      // Final signed webhook for resp2 arrives -> MUST settle cleanly to retry_wait (NOT 409 stuck running!)
      const wh2 = await postWebhook(resp2);
      assert.equal(wh2.status, 200);
      const wh2Json = (await wh2.json()) as { accepted: boolean; outcome: string };
      assert.equal(wh2Json.accepted, true);
      assert.equal(wh2Json.outcome, "settled_retry_wait");

      const afterConflict = (await admin.query(
        "SELECT status, lease_id, result_code, run_attempts, execution_state, fail_reasons FROM memoia.queue_tasks WHERE id=$1",
        [m1Id],
      )).rows[0];
      assert.equal(afterConflict.status, "retry_wait");
      assert.equal(afterConflict.lease_id, null);
      assert.equal(afterConflict.result_code, "maintenance_read_conflict");
      assert.deepEqual(afterConflict.execution_state, {});
      assert.equal(afterConflict.fail_reasons.at(-1).resultCode, "maintenance_read_conflict");

      // Fact stays at rev 2, zero stale Profile or Event published!
      assert.equal((await admin.query("SELECT content FROM memoia.memory_facts WHERE id=$1", [factId1])).rows[0].content, "用户喜欢喝岩茶。");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM memoia.user_profiles WHERE user_id=$1", [u1])).rows[0].n, 0);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM memoia.user_events WHERE user_id=$1", [u1])).rows[0].n, 0);

      // Usage recorded exactly ONCE for Turn 1 + ONCE for Turn 2 (preserving incurred cost).
      const usageAfterConflict = (await admin.query("SELECT count(*)::int AS n FROM memoia.usage_events WHERE user_id=$1 AND usage->>'kind'='agent_loop'", [u1])).rows[0].n;
      assert.equal(usageAfterConflict, 2);

      // Duplicate/late webhook for resp2 returns ignored with zero extra calls or billing!
      const retrievedBeforeDup = fake.retrieved.length;
      const wh2Dup = await postWebhook(resp2);
      assert.equal(wh2Dup.status, 200);
      assert.equal(((await wh2Dup.json()) as { outcome: string }).outcome, "ignored");
      assert.equal(fake.retrieved.length, retrievedBeforeDup);
      assert.equal(fake.created.length, 2);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM memoia.usage_events WHERE user_id=$1 AND usage->>'kind'='agent_loop'", [u1])).rows[0].n, 2);

      // 3 consecutive reconcile cycles during retry_wait backoff MUST NOT spin!
      const attemptsBeforeSpin = afterConflict.run_attempts;
      for (let i = 0; i < 3; i++) {
        await reconcile(makeRuntime(env));
      }
      const afterSpin = (await admin.query("SELECT status, run_attempts, lease_id FROM memoia.queue_tasks WHERE id=$1", [m1Id])).rows[0];
      assert.equal(afterSpin.status, "retry_wait");
      assert.equal(afterSpin.run_attempts, attemptsBeforeSpin, "Must not spin while in retry_wait backoff");
      assert.equal(afterSpin.lease_id, null);

      // Bounded retry fires once due -> rebuilds cleanly against revision 2 and completes!
      fake.queue.push(
        stageBothResponse("喜欢喝岩茶。", "用户更正为喜欢喝岩茶。"),
        doneMessageResponse("Updated for rev 2."),
      );
      await admin.query("UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1", [m1Id]);
      await reconcile(makeRuntime(env));
      const retryResp1 = fake.created[2].id;
      await postWebhook(retryResp1);
      const retryResp2 = fake.created[3].id;
      await postWebhook(retryResp2);

      const m1Receipt = await app.request(`http://memoia.example/api/users/${u1}/operations/${m1Id}`, { headers: authHeaders }, env);
      assert.equal(((await m1Receipt.json()) as { status: string }).status, "completed");
      const prof = (await admin.query("SELECT content FROM memoia.user_profiles WHERE user_id=$1", [u1])).rows;
      const evt = (await admin.query("SELECT event_data->>'event_tip' AS tip FROM memoia.user_events WHERE user_id=$1", [u1])).rows;
      assert.equal(prof.length, 1);
      assert.equal(prof[0].content, "喜欢喝岩茶。");
      assert.equal(evt.length, 1);
      assert.equal(evt[0].tip, "用户更正为喜欢喝岩茶。");

      // ──────────────────────────────────────────────────────────────────
      // Scenario 2: Missed-webhook Cron-first conflict settles identically
      // ──────────────────────────────────────────────────────────────────
      const factId2 = await extractOneFact(u2, "u2", "用户住在北京。", "我住在北京。");
      fake.reset();
      fake.queue.push(
        stageBothResponse("住在北京。", "用户住在上海之前住在北京。"),
        doneMessageResponse(),
      );
      const m2Res = await app.request(
        `http://memoia.example/api/users/${u2}/flush`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({ idempotency_key: "conf-m2" }) },
        env,
      );
      const m2Id = ((await m2Res.json()) as { operation_id: string }).operation_id;
      await postWebhook(fake.created[0].id);
      const m2Resp2 = fake.created[1].id;
      const put2 = await correctFact(u2, factId2, "u2", "用户住在上海。");
      assert.equal(put2.status, 200);

      // Webhook dropped -> Cron reconcile retrieves m2Resp2 and settles retry_wait!
      await admin.query("UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1", [m2Id]);
      await reconcile(makeRuntime(env));
      const m2After = (await admin.query("SELECT status, lease_id, result_code, run_attempts FROM memoia.queue_tasks WHERE id=$1", [m2Id])).rows[0];
      assert.equal(m2After.status, "retry_wait");
      assert.equal(m2After.lease_id, null);
      assert.equal(m2After.result_code, "maintenance_read_conflict");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM memoia.user_profiles WHERE user_id=$1", [u2])).rows[0].n, 0);

      // Late webhook for m2Resp2 returns ignored, zero extra billing; 3 reconcile cycles do not spin.
      const lateM2 = await postWebhook(m2Resp2);
      assert.equal(lateM2.status, 200);
      assert.equal(((await lateM2.json()) as { outcome: string }).outcome, "ignored");
      for (let i = 0; i < 3; i++) await reconcile(makeRuntime(env));
      assert.equal((await admin.query("SELECT run_attempts FROM memoia.queue_tasks WHERE id=$1", [m2Id])).rows[0].run_attempts, m2After.run_attempts);
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM memoia.usage_events WHERE user_id=$1 AND usage->>'kind'='agent_loop'", [u2])).rows[0].n, 2);

      // ──────────────────────────────────────────────────────────────────
      // Scenario 3: Exhausted budget (limit=4) -> terminal failed, unblocks next batch
      // ──────────────────────────────────────────────────────────────────
      const factId3 = await extractOneFact(u3, "u3", "用户喜欢跑步。", "我喜欢跑步。");
      fake.reset();
      fake.queue.push(
        stageBothResponse("喜欢跑步。", "用户提到喜欢跑步。"),
        doneMessageResponse(),
      );
      const m3Res = await app.request(
        `http://memoia.example/api/users/${u3}/flush`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({ idempotency_key: "conf-m3" }) },
        env,
      );
      const m3Id = ((await m3Res.json()) as { operation_id: string }).operation_id;
      await postWebhook(fake.created[0].id);
      const m3Resp2 = fake.created[1].id;
      // Seed 3 prior execution failures so the next conflict hits maintenanceRetryPolicy.limit = 4.
      await admin.query(
        `UPDATE memoia.queue_tasks
            SET fail_reasons = '[
              {"failedAt":"2026-12-21T00:00:00.000Z","runAttempt":101,"phase":"execution","resultCode":"maintenance_read_conflict","diagnostics":[],"retryable":true},
              {"failedAt":"2026-12-21T00:05:00.000Z","runAttempt":102,"phase":"execution","resultCode":"maintenance_read_conflict","diagnostics":[],"retryable":true},
              {"failedAt":"2026-12-21T00:20:00.000Z","runAttempt":103,"phase":"execution","resultCode":"maintenance_read_conflict","diagnostics":[],"retryable":true}
            ]'::jsonb
          WHERE id=$1`,
        [m3Id],
      );
      const put3 = await correctFact(u3, factId3, "u3", "用户喜欢游泳。");
      assert.equal(put3.status, 200);
      const wh3 = await postWebhook(m3Resp2);
      assert.equal(wh3.status, 200);
      assert.equal(((await wh3.json()) as { outcome: string }).outcome, "settled_failed");
      const m3Final = (await admin.query("SELECT status, lease_id, result_code, run_attempts FROM memoia.queue_tasks WHERE id=$1", [m3Id])).rows[0];
      assert.equal(m3Final.status, "failed");
      assert.equal(m3Final.lease_id, null);
      assert.equal(m3Final.result_code, "maintenance_read_conflict");
      // Repeated reconcile runs do not touch terminal failed task.
      for (let i = 0; i < 3; i++) await reconcile(makeRuntime(env));
      assert.equal((await admin.query("SELECT run_attempts FROM memoia.queue_tasks WHERE id=$1", [m3Id])).rows[0].run_attempts, m3Final.run_attempts);

      // Next batch for u3 immediately progresses and completes!
      fake.queue.push(
        stageBothResponse("喜欢游泳。", "用户现在喜欢游泳。"),
        doneMessageResponse(),
      );
      const m4Res = await app.request(
        `http://memoia.example/api/users/${u3}/flush`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({ idempotency_key: "conf-m4-next" }) },
        env,
      );
      assert.equal(m4Res.status, 202);
      const m4Id = ((await m4Res.json()) as { operation_id: string }).operation_id;
      await postWebhook(fake.created[2].id);
      await postWebhook(fake.created[3].id);
      const m4Receipt = await app.request(`http://memoia.example/api/users/${u3}/operations/${m4Id}`, { headers: authHeaders }, env);
      assert.equal(((await m4Receipt.json()) as { status: string }).status, "completed");
      assert.equal((await admin.query("SELECT content FROM memoia.user_profiles WHERE user_id=$1", [u3])).rows[0].content, "喜欢游泳。");

      // ──────────────────────────────────────────────────────────────────
      // Scenario 4: Commit-time conflict (Fact bumped right AFTER validateRestored)
      // ──────────────────────────────────────────────────────────────────
      const u4 = crypto.randomUUID();
      await admin.query("INSERT INTO memoia.users (id, project_id, additional_fields) VALUES ($1,$2,'{}'::jsonb)", [u4, projectId]);
      const factId4 = await extractOneFact(u4, "u4", "用户养了一只猫。", "我养了一只猫。");
      fake.reset();
      fake.queue.push(
        stageBothResponse("养了一只猫。", "用户提到养猫。"),
        doneMessageResponse(),
      );
      const m5Res = await app.request(
        `http://memoia.example/api/users/${u4}/flush`,
        { method: "POST", headers: authHeaders, body: JSON.stringify({ idempotency_key: "conf-m5-commit" }) },
        env,
      );
      const m5Id = ((await m5Res.json()) as { operation_id: string }).operation_id;
      await postWebhook(fake.created[0].id);
      const m5Resp2 = fake.created[1].id;

      // Wrap db.query on a single reconcile invocation to bump fact revision right when
      // handleMaintenanceTerminalResponse records usage (AFTER validateRestored already succeeded!).
      let bumped = false;
      const racingDb = Object.create(db) as Database;
      racingDb.query = (async (sql: string, params?: unknown[]) => {
        const res = await db.query(sql, params);
        if (!bumped && sql.includes("INSERT INTO memoia.usage_events")) {
          bumped = true;
          await admin.query("UPDATE memoia.memory_facts SET revision = 2, content = '用户养了两只猫。' WHERE id=$1", [factId4]);
        }
        return res;
      }) as typeof db.query;
      racingDb.transaction = (async (fn) => db.transaction(fn)) as typeof db.transaction;
      await admin.query("UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1", [m5Id]);
      const racingRt = createRuntime(env, undefined, racingDb);
      racingRt.modelFetch = fake.fetcher;
      await reconcile(racingRt);
      assert.equal(bumped, true);
      const m5After = (await admin.query("SELECT status, lease_id, result_code FROM memoia.queue_tasks WHERE id=$1", [m5Id])).rows[0];
      assert.equal(m5After.status, "retry_wait");
      assert.equal(m5After.lease_id, null);
      assert.equal(m5After.result_code, "maintenance_read_conflict");
      assert.equal((await admin.query("SELECT count(*)::int AS n FROM memoia.user_profiles WHERE user_id=$1", [u4])).rows[0].n, 0);
      assert.equal((await admin.query("SELECT content FROM memoia.memory_facts WHERE id=$1", [factId4])).rows[0].content, "用户养了两只猫。");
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
