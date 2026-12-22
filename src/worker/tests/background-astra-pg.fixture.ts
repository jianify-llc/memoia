/**
 * Targeted fault regression suite covering Astra review groups 2-12 + 0015->0016
 * legacy `maintenance_flush` upgrade on isolated PostgreSQL 17 with synthetic data.
 *
 * All external OpenAI calls are mocked via globalThis.fetch; no real keys, paid
 * calls, or acceptance resources are used.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import OpenAI from "openai";
import { Database } from "../src/db.js";
import { createApp } from "../src/http.js";
import { reconcileBackgroundTasks, startBackgroundTask } from "../src/background-runtime.js";
import { canFallbackFromFlexToStandard, isNotFoundError, submitBackgroundTurn } from "../src/openai-background.js";
import { handleMaintenanceTerminalResponse } from "../src/maintenance-background.js";
import { createLegatoBackgroundPort, maintenanceTasks } from "../src/maintenance-task.js";
import { MaintenanceContext } from "../src/maintenance.js";
import { References } from "../src/maintenance-agent.js";
import { recordUsageOnce } from "../src/models.js";
import { createRuntime, type Runtime, type RuntimeEnv } from "../src/runtime.js";
import { startMaintenanceWorker } from "../src/maintenance-worker.js";
import { deleteMessages, purgeExpiredInputs } from "../src/facts.js";

const dbUrl = process.env.MEMOIA_TEST_DATABASE_URL!;
const TEST_SECRET_RAW = Buffer.from("memoia-astra-secret-32bytes-xxxx").toString("base64");
const TEST_WEBHOOK_SECRET = `whsec_${TEST_SECRET_RAW}`;
const ROOT_TOKEN = "root-synthetic-astra-token";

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

const zeroHash = "0".repeat(64);

async function insertFlushOp(db: { query: (sql: string, values?: unknown[]) => Promise<unknown> }, id: string, projectId: string, userId: string, request: unknown = { blob_ids: [] }) {
  await db.query(
    `INSERT INTO memoia.memory_operations(id, project_id, user_id, idempotency_key, kind, request_hash, status, request)
     VALUES ($1,$2,$3,$4,'flush',$5,'processing',$6::jsonb)`,
    [id, projectId, userId, `ik_${id}`, zeroHash, JSON.stringify(request)],
  );
}

async function insertBlob(db: Database, id: string, projectId: string, userId: string, sourceId: string, messageIds: string[] = [], factChanges: unknown[] = []) {
  await db.query(
    `INSERT INTO memoia.memory_sources(user_id, project_id, source_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    [userId, projectId, sourceId],
  );
  await db.query(
    `INSERT INTO memoia.memory_blobs(id, project_id, user_id, status, source_id, message_ids, fact_changes)
     VALUES ($1,$2,$3,'active',$4,$5::jsonb,$6::jsonb)`,
    [id, projectId, userId, sourceId, JSON.stringify(messageIds), JSON.stringify(factChanges)],
  );
}

async function insertFact(db: Database, id: string, projectId: string, userId: string, blobId: string, content: string, supportGroups: string[][] = [[]]) {
  await db.query(
    `INSERT INTO memoia.memory_facts(id, project_id, user_id, blob_id, content, support_groups, occurred_at, revision)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,'2026-01-01T00:00:00Z',1)`,
    [id, projectId, userId, blobId, content, JSON.stringify(supportGroups)],
  );
}

async function insertMessage(db: Database, projectId: string, userId: string, sourceId: string, messageId: string, processed = true) {
  await db.query(
    `INSERT INTO memoia.memory_messages(project_id, user_id, source_id, message_id, content_hash, role, occurred_at, processed, deleted)
     VALUES ($1,$2,$3,$4,$5,'user','2026-01-01T00:00:00Z',$6,false)`,
    [projectId, userId, sourceId, messageId, zeroHash, processed],
  );
}

async function insertFactFlushAndImport(
  db: Database,
  params: {
    flushId: string;
    appendId: string;
    blobId: string;
    projectId: string;
    userId: string;
    sourceId: string;
    expired: boolean;
    messages: unknown[];
  },
) {
  await insertBlob(db, params.blobId, params.projectId, params.userId, params.sourceId);
  await db.query(
    `INSERT INTO memoia.memory_operations(id, project_id, user_id, idempotency_key, kind, request_hash, status, source_id, blob_id, request)
     VALUES ($1,$2,$3,$4,'fact_flush',$5,'processing',$6,$7,$8::jsonb)`,
    [
      params.flushId,
      params.projectId,
      params.userId,
      `ik_${params.flushId}`,
      zeroHash,
      params.sourceId,
      params.blobId,
      JSON.stringify({ input_revision: "1", append_operation_ids: [params.appendId] }),
    ],
  );
  await db.query(
    `INSERT INTO memoia.memory_operations(id, project_id, user_id, idempotency_key, kind, request_hash, status, source_id, blob_id, fact_flush_id, input_expires_at, request)
     VALUES ($1,$2,$3,$4,'import',$5,'processing',$6,$7,$8,clock_timestamp() + ($9::int * interval '1 minute'),$10::jsonb)`,
    [
      params.appendId,
      params.projectId,
      params.userId,
      `ik_${params.appendId}`,
      zeroHash,
      params.sourceId,
      params.blobId,
      params.flushId,
      params.expired ? -1 : 30,
      JSON.stringify({ messages: params.messages }),
    ],
  );
}

async function withTempDatabase(fn: (connStr: string, db: Database) => Promise<void>) {
  const dbName = `memoia_astra_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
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

function makeEnv(connStr: string, overrides: Partial<RuntimeEnv> = {}): RuntimeEnv {
  return {
    DATABASE_URL: connStr,
    OPENAI_API_KEY: "sk-synthetic-astra-test-key",
    OPENAI_BASE_URL: "https://mock-openai.local/v1",
    OPENAI_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    MEMOIA_CONFIG: TEST_MEMOIA_CONFIG,
    MAINTENANCE_ENABLED: "true",
    MEMOIA_WRITES_ENABLED: "true",
    ROOT_TOKEN,
    ...overrides,
  } as RuntimeEnv;
}

function makeRuntime(connStr: string, db: Database, overrides: Partial<RuntimeEnv> = {}) {
  const waitUntilTasks: Promise<unknown>[] = [];
  const runtime: Runtime = {
    ...createRuntime(makeEnv(connStr, overrides), undefined, db),
    waitUntil: (p: Promise<unknown>) => {
      waitUntilTasks.push(p);
    },
  };
  return { runtime, waitUntilTasks };
}

async function seedProjectUser(db: Database, projectId: string, userId: string, status = "active") {
  const billingId = crypto.randomUUID();
  const secret = `sec_${crypto.randomUUID().replace(/-/g, "")}`;
  const existsProj = await db.query(`SELECT 1 FROM memoia.projects WHERE project_id=$1`, [projectId]);
  if (!existsProj.rowCount) {
    await db.query(
      `INSERT INTO memoia.projects (id, project_id, project_secret, status) VALUES ($1,$2,$3,$4)`,
      [crypto.randomUUID(), projectId, secret, status],
    );
    await db.query(`INSERT INTO memoia.billings (id, usage_left) VALUES ($1,$2)`, [billingId, 100000]);
    await db.query(`INSERT INTO memoia.project_billings (project_id, billing_id) VALUES ($1,$2)`, [projectId, billingId]);
  }
  await db.query(
    `INSERT INTO memoia.users (id, project_id, additional_fields) VALUES ($1,$2,'{}'::jsonb)`,
    [userId, projectId],
  );
  await db.query(
    `INSERT INTO memoia.memory_user_states (project_id, user_id, version) VALUES ($1,$2,1)`,
    [projectId, userId],
  );
  return { secret };
}

function createFakeOpenAI() {
  let seq = 0;
  const created: Array<{ id: string; body: any }> = [];
  const retrieved: string[] = [];
  const cancelled: string[] = [];
  const embeddingsCalls: Array<{ input: string[] }> = [];
  const responses = new Map<string, any>();
  let custom: ((method: string, url: URL, body: any) => Response | null | Promise<Response | null>) | null = null;

  const fetcher: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const body: Record<string, any> | null =
      req.method === "POST" && !url.pathname.endsWith("/cancel")
        ? ((await req.json().catch(() => ({}))) as Record<string, any>)
        : null;
    if (custom) {
      const res = await custom(req.method, url, body);
      if (res) return res;
    }
    if (req.method === "POST" && url.pathname.endsWith("/embeddings")) {
      const inputs = Array.isArray(body?.input) ? body.input : [String(body?.input ?? "")];
      embeddingsCalls.push({ input: inputs });
      return Response.json({
        object: "list",
        data: inputs.map((_: unknown, index: number) => ({ object: "embedding", index, embedding: unitVector(1536) })),
        model: "text-embedding-3-large",
        usage: { prompt_tokens: 4 * inputs.length, total_tokens: 4 * inputs.length },
      });
    }
    if (req.method === "POST" && url.pathname.endsWith("/responses")) {
      const id = `resp_astra_${++seq}`;
      created.push({ id, body });
      const resp = {
        id,
        object: "response",
        status: "in_progress",
        model: body?.model ?? "gpt-6-luna",
        service_tier: body?.service_tier ?? "flex",
        metadata: body?.metadata ?? {},
        output: [],
      };
      responses.set(id, resp);
      return Response.json(resp);
    }
    const cancelMatch = url.pathname.match(/\/responses\/([^/]+)\/cancel$/);
    if (req.method === "POST" && cancelMatch) {
      cancelled.push(cancelMatch[1]);
      return Response.json({ id: cancelMatch[1], status: "cancelled" });
    }
    const getMatch = url.pathname.match(/\/responses\/([^/]+)$/);
    if (req.method === "GET" && getMatch) {
      const id = getMatch[1];
      retrieved.push(id);
      const found = responses.get(id);
      if (!found) {
        return Response.json(
          { error: { message: `Response with id '${id}' not found`, type: "invalid_request_error", code: "response_not_found" } },
          { status: 404 },
        );
      }
      return Response.json(found);
    }
    return new Response("Not Found", { status: 404 });
  };

  return {
    fetcher,
    created,
    retrieved,
    cancelled,
    embeddingsCalls,
    responses,
    setHandler(fn: typeof custom) {
      custom = fn;
    },
    reset() {
      created.length = 0;
      retrieved.length = 0;
      cancelled.length = 0;
      embeddingsCalls.length = 0;
      custom = null;
    },
  };
}

test("Astra 2-12: comprehensive isolated PG17 fault regressions", async () => {
  const realFetch = globalThis.fetch;
  const fake = createFakeOpenAI();
  globalThis.fetch = fake.fetcher;

  try {
    await withTempDatabase(async (connStr, db) => {
      const projectId = `proj_${crypto.randomUUID().slice(0, 8)}`;
      const userId = crypto.randomUUID();
      await seedProjectUser(db, projectId, userId);
      const { runtime: rt } = makeRuntime(connStr, db);

      // --- Group 7 & 8 unit checks (SDK unwraps top-level `error` object) ---
      assert.equal(
        isNotFoundError(new OpenAI.NotFoundError(404, { message: "<!doctype html>404 page" } as any, "html", new Headers())),
        false,
        "Generic HTML 404 must NOT be classified as response_not_found",
      );
      assert.equal(
        isNotFoundError(new OpenAI.NotFoundError(404, { message: "Response not found", type: "invalid_request_error", code: "response_not_found" } as any, "missing", new Headers())),
        true,
        "Genuine response_not_found must be classified as missing",
      );
      const tierError = new OpenAI.BadRequestError(
        400,
        { message: "invalid service_tier", param: "service_tier", type: "invalid_request_error" } as any,
        "bad tier",
        new Headers(),
      );
      assert.equal(
        canFallbackFromFlexToStandard("flex", { source: "sync_error", error: tierError, requestSent: true, timedOut: false }, { flexFallbackUsed: false }).fallback,
        false,
        "HTTP 400 param=service_tier must NOT trigger Flex->Standard fallback",
      );

      // --- Group 12: malformed usage replay still throws ---
      const dedupKey = `openai_response:resp_malformed_${crypto.randomUUID()}`;
      await assert.rejects(() =>
        recordUsageOnce(rt, projectId, dedupKey, { input_tokens: -1, output_tokens: 5, total_tokens: 4 }, "agent_loop", {
          model: "gpt-6-luna",
          userId,
        }),
      );
      await assert.rejects(
        () =>
          recordUsageOnce(rt, projectId, dedupKey, { input_tokens: -1, output_tokens: 5, total_tokens: 4 }, "agent_loop", {
            model: "gpt-6-luna",
            userId,
          }),
        "Replaying malformed usage must still throw instead of silently passing",
      );

      // --- Group 11: strict Zod validation on maintenance stage_profile / stage_event ---
      const ctx11 = new MaintenanceContext(
        rt,
        { projectId, userId, id: crypto.randomUUID(), owner: "lease_1", blobIds: [], changes: [], initialVersion: "1" },
        () => {},
      );
      await ctx11.prepare();
      const refs11 = new References();
      const badToolResp = {
        id: "resp_bad_tool",
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "default",
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        output: [
          {
            type: "function_call",
            call_id: "c_extra",
            name: "stage_profile",
            arguments: JSON.stringify({
              changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: "likes hiking", fact_ids: [], extra_illegal: true }],
            }),
          },
          {
            type: "function_call",
            call_id: "c_badjson",
            name: "stage_event",
            arguments: "{bad-json",
          },
        ],
      } as unknown as OpenAI.Responses.Response;
      const toolResult11 = await handleMaintenanceTerminalResponse({
        runtime: rt,
        context: ctx11,
        refs: refs11,
        turn: {
          phase: "awaiting_response",
          turnId: crypto.randomUUID(),
          correlationId: crypto.randomUUID(),
          kind: "agent_loop",
          requestedModel: "gpt-6-luna",
          requestedServiceTier: "default",
          requestNumber: 1,
          attempt: 1,
          store: true,
          flexFallbackUsed: false,
        },
        response: badToolResp,
      });
      assert.equal(toolResult11.kind, "failed", "Invalid tool payload must fail instead of publishing stale staged state");
      assert.equal(toolResult11.code, "invalid_model_output");
      assert.equal(toolResult11.retryable, false);
      assert.equal(ctx11.staged.profiles.size, 0, "Invalid stage_profile must NOT stage");
      assert.equal(ctx11.staged.events.size, 0, "Invalid stage_event must NOT stage");

      // --- Group 5: expired fact_flush settled cleanly & wipes execution_state ---
      const expiredFlushId = crypto.randomUUID();
      const expiredAppendId = crypto.randomUUID();
      const expiredBlobId = crypto.randomUUID();
      await insertFactFlushAndImport(db, {
        flushId: expiredFlushId,
        appendId: expiredAppendId,
        blobId: expiredBlobId,
        projectId,
        userId,
        sourceId: "src_exp",
        expired: true,
        messages: [],
      });
      await maintenanceTasks.createInTx(db, {
        id: expiredFlushId,
        requestKey: expiredFlushId,
        businessKey: expiredFlushId,
        type: "fact_flush",
        userId,
        executionMode: "background",
        bizParams: { project_id: projectId },
        executionState: { factToolOutputs: [{ name: "read_messages", output: "raw_secret_text_should_be_wiped" }] },
      });
      await startBackgroundTask(rt, expiredFlushId);
      const { rows: [expTask] } = await db.query(
        `SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`,
        [expiredFlushId],
      );
      assert.equal(expTask.status, "failed");
      assert.equal(expTask.result_code, "input_required");
      assert.deepEqual(expTask.execution_state, {}, "Expired fact_flush must wipe lingering tool output text");

      // --- Group 5b: purgeExpiredInputs wipes unowned fact_flush execution_state ---
      const purgeFlushId = crypto.randomUUID();
      const purgeAppendId = crypto.randomUUID();
      const purgeBlobId = crypto.randomUUID();
      await insertFactFlushAndImport(db, {
        flushId: purgeFlushId,
        appendId: purgeAppendId,
        blobId: purgeBlobId,
        projectId,
        userId,
        sourceId: "src_prg",
        expired: true,
        messages: [{ message_id: "m1", role: "user", content: "secret" }],
      });
      await maintenanceTasks.createInTx(db, {
        id: purgeFlushId,
        requestKey: purgeFlushId,
        businessKey: purgeFlushId,
        type: "fact_flush",
        userId,
        executionMode: "background",
        bizParams: { project_id: projectId },
        executionState: { factToolOutputs: [{ name: "read_messages", output: "secret_purge_text" }] },
      });
      await purgeExpiredInputs(rt);
      const { rows: [prgTask] } = await db.query(
        `SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`,
        [purgeFlushId],
      );
      assert.equal(prgTask.status, "failed");
      assert.equal(prgTask.result_code, "input_required");
      assert.equal(prgTask.execution_state, null, "purgeExpiredInputs must clear execution_state");

      // --- Group 9: MEMOIA_WRITES_ENABLED=false rejects valid webhook 503, bad sig 401 ---
      fake.reset();
      const { runtime: rtDisabled } = makeRuntime(connStr, db, { MEMOIA_WRITES_ENABLED: "false" });
      const appDisabled = createApp(() => rtDisabled);
      const whBody = JSON.stringify({ id: "evt_1", type: "response.completed", data: { id: "resp_disabled_1" } });
      const badRes = await appDisabled.request("/webhooks/openai", {
        method: "POST",
        headers: { "content-type": "application/json", "webhook-id": "bad", "webhook-timestamp": "1", "webhook-signature": "v1,bad" },
        body: whBody,
      });
      assert.equal(badRes.status, 401, "Invalid webhook signature must still return 401 when writes disabled");
      const goodRes = await appDisabled.request("/webhooks/openai", {
        method: "POST",
        headers: signWebhook(whBody),
        body: whBody,
      });
      assert.equal(goodRes.status, 503, "Valid webhook must return 503 writes_disabled");
      const goodJson = (await goodRes.json()) as any;
      assert.equal(goodJson.detail?.code ?? goodJson.error?.code ?? goodJson.code, "writes_disabled");
      assert.equal(fake.created.length, 0);
      assert.equal(fake.retrieved.length, 0);

      // --- Group 6: same-ID phase gating (prepared vs submitting) on duplicate webhook ---
      fake.reset();
      const phaseTaskId = crypto.randomUUID();
      const phaseRespId = `resp_phase_${crypto.randomUUID().slice(0, 8)}`;
      const phaseCorr = crypto.randomUUID();
      await insertFlushOp(db, phaseTaskId, projectId, userId);
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, run_attempts, lease_id, started_at, lease_expires_at, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','running',1,$3,clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '1 minute',clock_timestamp()-interval '1 minute',$4::jsonb,$5::jsonb)`,
        [
          phaseTaskId,
          userId,
          phaseRespId,
          JSON.stringify({ project_id: projectId }),
          JSON.stringify({
            backgroundTurn: {
              phase: "prepared",
              turnId: crypto.randomUUID(),
              correlationId: phaseCorr,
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
      const app6 = createApp(() => rt);
      const wh6 = JSON.stringify({ id: "evt_6", type: "response.completed", data: { id: phaseRespId } });
      const res6a = await app6.request("/webhooks/openai", { method: "POST", headers: signWebhook(wh6), body: wh6 });
      assert.equal(res6a.status, 200);
      assert.equal(((await res6a.json()) as any).outcome, "ack_duplicate");
      assert.equal(fake.created.length, 0, "Webhook on prepared phase must NOT send POST");
      assert.equal(fake.retrieved.length, 0, "Webhook on prepared phase must NOT retrieve old response");

      await db.query(
        `UPDATE memoia.queue_tasks
            SET status='running', lease_expires_at=clock_timestamp()-interval '1 minute',
                execution_state=jsonb_set(execution_state,'{backgroundTurn,phase}','"submitting"'::jsonb)
          WHERE id=$1`,
        [phaseTaskId],
      );
      const res6b = await app6.request("/webhooks/openai", { method: "POST", headers: signWebhook(wh6), body: wh6 });
      assert.equal(res6b.status, 200);
      assert.equal(((await res6b.json()) as any).outcome, "manual_review");
      const { rows: [t6] } = await db.query(`SELECT status, result_code FROM memoia.queue_tasks WHERE id=$1`, [phaseTaskId]);
      assert.equal(t6.status, "manual");
      assert.equal(t6.result_code, "background_submit_unknown");
      assert.equal(fake.created.length, 0, "submitting phase must NEVER auto-resend");

      // --- Group 2: partial publish `agent_completed` recovery (no re-POST, no duplicate Event) ---
      fake.reset();
      const userP2 = crypto.randomUUID();
      await seedProjectUser(db, projectId, userP2);
      const p2FactId = crypto.randomUUID();
      const p2BlobId = crypto.randomUUID();
      await insertBlob(db, p2BlobId, projectId, userP2, "src_p2");
      await insertFact(db, p2FactId, projectId, userP2, p2BlobId, "User ran a marathon");
      const p2TaskId = crypto.randomUUID();
      await insertFlushOp(db, p2TaskId, projectId, userP2, {
        blob_ids: [],
        legacy_changes: [
          { kind: "fact_added", fact_id: p2FactId, version: 1 },
        ],
      });
      await maintenanceTasks.createInTx(db, {
        id: p2TaskId,
        requestKey: p2TaskId,
        businessKey: p2TaskId,
        type: "maintenance_flush",
        userId: userP2,
        executionMode: "background",
        bizParams: { project_id: projectId },
      });
      await startBackgroundTask(rt, p2TaskId);
      assert.equal(fake.created.length, 1);
      const turn1Corr = fake.created[0].body.metadata.memoia_call_id;
      const turn1RespId = fake.created[0].id;
      fake.responses.set(turn1RespId, {
        id: turn1RespId,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: turn1Corr },
        usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
        output: [
          {
            type: "function_call",
            call_id: "call_prof_2",
            name: "stage_profile",
            arguments: JSON.stringify({
              changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: "Runs marathons", fact_ids: ["f1"] }],
            }),
          },
          {
            type: "function_call",
            call_id: "call_evt_2",
            name: "stage_event",
            arguments: JSON.stringify({
              changes: [{ action: "upsert", id: null, content: "Completed a marathon", fact_ids: ["f1"] }],
            }),
          },
        ],
      });
      const whP2a = JSON.stringify({ id: "evt_p2a", type: "response.completed", data: { id: turn1RespId } });
      await app6.request("/webhooks/openai", { method: "POST", headers: signWebhook(whP2a), body: whP2a });
      assert.equal(fake.created.length, 2, "Turn 2 should have been submitted after staging profile+event");
      const turn2RespId = fake.created[1].id;
      const turn2Corr = fake.created[1].body.metadata.memoia_call_id;
      await db.query(`
        CREATE SEQUENCE IF NOT EXISTS memoia.seq_fail_profile_once START 1;
        CREATE OR REPLACE FUNCTION memoia.fail_profile_once() RETURNS trigger AS $$
        BEGIN
          IF NEW.user_id = '${userP2}' AND nextval('memoia.seq_fail_profile_once') = 1 THEN
            RAISE EXCEPTION 'simulated transient profile write failure' USING ERRCODE = '40001';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fail_profile_once BEFORE INSERT ON memoia.user_profiles
          FOR EACH ROW EXECUTE FUNCTION memoia.fail_profile_once();
      `);
      fake.responses.set(turn2RespId, {
        id: turn2RespId,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: turn2Corr },
        usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
        output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
      });
      const whP2b = JSON.stringify({ id: "evt_p2b", type: "response.completed", data: { id: turn2RespId } });
      await app6.request("/webhooks/openai", { method: "POST", headers: signWebhook(whP2b), body: whP2b });
      const { rows: [p2AfterFail] } = await db.query(
        `SELECT status, execution_state FROM memoia.queue_tasks WHERE id=$1`,
        [p2TaskId],
      );
      assert.equal(p2AfterFail.status, "retry_wait", "Partial publish failure must enter retry_wait");
      assert.equal(p2AfterFail.execution_state?.maintenance?.phase, "agent_completed", "agent_completed checkpoint must survive partial failure");
      const postsBeforeResume = fake.created.length;
      await db.query(`UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1`, [p2TaskId]);
      await reconcileBackgroundTasks(rt, 10);
      assert.equal(fake.created.length, postsBeforeResume, "Partial publish resume must NOT re-call OpenAI POST /responses");
      const { rows: [p2Done] } = await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [p2TaskId]);
      assert.equal(p2Done.status, "succeeded");
      const { rows: p2Profiles } = await db.query(`SELECT id FROM memoia.user_profiles WHERE project_id=$1 AND user_id=$2`, [projectId, userP2]);
      const { rows: p2Events } = await db.query(`SELECT id FROM memoia.user_events WHERE project_id=$1 AND user_id=$2`, [projectId, userP2]);
      assert.equal(p2Profiles.length, 1, "Profile must be published on resume");
      assert.equal(p2Events.length, 1, "Event must NOT be duplicated on resume");

      // --- Group 10: Cron fairness (busy user with 50 pending does NOT starve active B or pending C) ---
      fake.reset();
      const userA = crypto.randomUUID();
      const userB = crypto.randomUUID();
      const userC = crypto.randomUUID();
      for (const u of [userA, userB, userC]) await seedProjectUser(db, projectId, u);
      const busyActiveId = crypto.randomUUID();
      await insertFlushOp(db, busyActiveId, projectId, userA);
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running','resp_busy_a',clock_timestamp()+interval '1 hour',$3::jsonb,'{}'::jsonb)`,
        [busyActiveId, userA, JSON.stringify({ project_id: projectId })],
      );
      for (let i = 0; i < 50; i++) {
        const pid = crypto.randomUUID();
        await insertFlushOp(db, pid, projectId, userA);
        await db.query(
          `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, next_run_at, biz_params)
           VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','pending',clock_timestamp()-interval '10 minutes'+$3*interval '1 millisecond',$4::jsonb)`,
          [pid, userA, i, JSON.stringify({ project_id: projectId })],
        );
      }
      const activeB = crypto.randomUUID();
      const respB = `resp_fair_b_${crypto.randomUUID().slice(0, 6)}`;
      const corrB = crypto.randomUUID();
      await insertFlushOp(db, activeB, projectId, userB);
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running',$3,clock_timestamp()-interval '1 minute',$4::jsonb,$5::jsonb)`,
        [
          activeB,
          userB,
          respB,
          JSON.stringify({ project_id: projectId }),
          JSON.stringify({
            backgroundTurn: {
              phase: "awaiting_response",
              turnId: crypto.randomUUID(),
              correlationId: corrB,
              kind: "agent_loop",
              requestedModel: "gpt-6-luna",
              requestedServiceTier: "flex",
              requestNumber: 1,
              attempt: 1,
              store: true,
              responseId: respB,
              flexFallbackUsed: false,
            },
          }),
        ],
      );
      const pendingC = crypto.randomUUID();
      await insertFlushOp(db, pendingC, projectId, userC);
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, next_run_at, biz_params)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','pending',clock_timestamp()-interval '1 second',$3::jsonb)`,
        [pendingC, userC, JSON.stringify({ project_id: projectId })],
      );
      fake.responses.set(respB, {
        id: respB,
        object: "response",
        status: "in_progress",
        metadata: { memoia_call_id: corrB },
        output: [],
      });
      await reconcileBackgroundTasks(rt, 5);
      assert.ok(fake.retrieved.includes(respB), "Active task for User B must be checked immediately despite 50 pending tasks for User A");
      const { rows: [tC] } = await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [pendingC]);
      assert.equal(tC.status, "succeeded", "No-op pending task for User C must run immediately despite User A's 50 older pending tasks");

      // --- Group 9b: suspended project skipped & active model_running NOT cancelled ---
      const suspProj = `proj_susp_${crypto.randomUUID().slice(0, 6)}`;
      const suspUser = crypto.randomUUID();
      await seedProjectUser(db, suspProj, suspUser, "suspended");
      const suspPending = crypto.randomUUID();
      const suspActive = crypto.randomUUID();
      await insertFlushOp(db, suspPending, suspProj, suspUser);
      await db.query(`INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, next_run_at, biz_params) VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','pending',clock_timestamp()-interval '1 minute',$3::jsonb)`, [suspPending, suspUser, JSON.stringify({ project_id: suspProj })]);
      await insertFlushOp(db, suspActive, suspProj, suspUser);
      await db.query(`INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state) VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running','resp_susp_1',clock_timestamp()-interval '1 minute',$3::jsonb,'{}'::jsonb)`, [suspActive, suspUser, JSON.stringify({ project_id: suspProj })]);
      await reconcileBackgroundTasks(rt, 10);
      const { rows: [spRow] } = await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [suspPending]);
      const { rows: [saRow] } = await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [suspActive]);
      assert.equal(spRow.status, "pending", "Suspended project pending task must be skipped");
      assert.equal(saRow.status, "model_running", "Suspended project model_running task must NOT be cancelled");
      assert.equal(fake.cancelled.length, 0);

      // --- Group 8 & 12: effortOverride + sync 429 usage metering + firstBatchInput on Flex->Standard fallback ---
      fake.reset();
      fake.setHandler((method, url) => {
        if (method === "POST" && url.pathname.endsWith("/responses") && fake.created.length === 0) {
          fake.created.push({ id: "sync_429", body: {} });
          return Response.json(
            { error: { message: "rate limit", type: "rate_limit_error" }, usage: { input_tokens: 12, output_tokens: 0, total_tokens: 12 } },
            { status: 429 },
          );
        }
        return null;
      });
      const effortUser = crypto.randomUUID();
      await seedProjectUser(db, projectId, effortUser);
      const effBlob = crypto.randomUUID();
      await insertBlob(db, effBlob, projectId, effortUser, "src_eff");
      const effortFactId = crypto.randomUUID();
      await insertFact(db, effortFactId, projectId, effortUser, effBlob, "User collects vinyl records");
      const effortFlush = crypto.randomUUID();
      await insertFlushOp(db, effortFlush, projectId, effortUser, {
        blob_ids: [],
        legacy_changes: [{ kind: "fact_added", fact_id: effortFactId, version: 1 }],
      });
      await maintenanceTasks.createInTx(db, {
        id: effortFlush,
        requestKey: effortFlush,
        businessKey: effortFlush,
        type: "maintenance_flush",
        userId: effortUser,
        executionMode: "background",
        bizParams: { project_id: projectId, reasoning_effort: "low" },
      });
      await startBackgroundTask(rt, effortFlush);
      assert.ok(fake.created.length >= 2, "Fallback after sync 429 should submit standard tier");
      const fallbackReq = fake.created[1].body;
      assert.equal(fallbackReq.reasoning?.effort, "low", "bizParams.reasoning_effort override must be forwarded");
      assert.equal(fallbackReq.service_tier, "default", "Should fallback to standard default tier");
      assert.match(JSON.stringify(fallbackReq.input), /vinyl records/, "firstBatchInput must be preserved on fallback");
      const { rows: usage8 } = await db.query(
        `SELECT usage->>'kind' AS kind, usage->>'input_tokens' AS input_tokens, usage->>'output_tokens' AS output_tokens FROM memoia.usage_events WHERE project_id=$1 AND user_id=$2`,
        [projectId, effortUser],
      );
      assert.equal(usage8.length, 1, "Sync 429 numeric usage must be recorded once");
      assert.equal(Number(usage8[0].input_tokens), 12);
      assert.equal(Number(usage8[0].output_tokens), 0);

      // --- Group 12: bind_failed retains pendingBindResponseId without auto-resending ---
      fake.reset();
      const bindUser = crypto.randomUUID();
      await seedProjectUser(db, projectId, bindUser);
      const bindTaskId = crypto.randomUUID();
      await insertFlushOp(db, bindTaskId, projectId, bindUser);
      await maintenanceTasks.createInTx(db, {
        id: bindTaskId,
        requestKey: bindTaskId,
        businessKey: bindTaskId,
        type: "maintenance_flush",
        userId: bindUser,
        executionMode: "background",
        bizParams: { project_id: projectId },
      });
      const realPort = createLegatoBackgroundPort(db);
      const bindTurn = {
        phase: "prepared" as const,
        turnId: crypto.randomUUID(),
        correlationId: crypto.randomUUID(),
        kind: "agent_loop" as const,
        requestedModel: "gpt-6-luna",
        requestedServiceTier: "flex" as const,
        requestNumber: 1,
        attempt: 1,
        store: true,
        flexFallbackUsed: false,
      };
      const startedBind = await realPort.claimStart(bindTaskId, 60_000, bindTurn);
      assert.ok(startedBind);
      const bindClient = new OpenAI({ apiKey: "sk-fake", baseURL: "https://mock-openai.local/v1", fetch: fake.fetcher });
      const failingPort = {
        ...realPort,
        async awaitResponse() {
          throw new Error("simulated DB outage during bind");
        },
      };
      const bindOutcome = await submitBackgroundTurn({
        port: failingPort,
        client: bindClient,
        taskId: bindTaskId,
        owner: startedBind.owner,
        executionState: startedBind.task.executionState,
        bindRetries: 0,
        buildRequest: () => ({ model: "gpt-6-luna", input: [] }),
      });
      assert.equal(bindOutcome.kind, "bind_failed");
      const { responseId: _r, nextCheckAt: _n, ...subBase } = bindOutcome.turn;
      await realPort.saveCheckpoint(
        bindTaskId,
        startedBind.owner,
        { backgroundTurn: { ...subBase, phase: "submitting" } },
        { backgroundTurn: bindOutcome.turn, pendingBindResponseId: bindOutcome.responseId },
      );
      await realPort.fail(bindTaskId, startedBind.owner, { code: "background_bind_failed", retryable: false, manual: true });
      const { rows: [bfRow] } = await db.query(`SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`, [bindTaskId]);
      assert.equal(bfRow.status, "manual");
      assert.equal(bfRow.result_code, "background_bind_failed");
      assert.equal(bfRow.execution_state.pendingBindResponseId, bindOutcome.responseId);
      assert.equal(fake.created.length, 1, "bind_failed must NOT resend POST /responses");

      // --- Group 3: deleteMessages(allow=false) non-blocking cancel ---
      fake.reset();
      const wUser = crypto.randomUUID();
      await seedProjectUser(db, projectId, wUser);
      const wSrc = "src_w";
      const wBlobId = crypto.randomUUID();
      await insertBlob(db, wBlobId, projectId, wUser, wSrc, ["wm1"]);
      await insertMessage(db, projectId, wUser, wSrc, "wm1", true);
      const wFactId = crypto.randomUUID();
      await insertFact(db, wFactId, projectId, wUser, wBlobId, "likes tea", [["wm1"]]);
      const wTaskId = crypto.randomUUID();
      const wRespId = `resp_cancel_${crypto.randomUUID().slice(0, 8)}`;
      await insertFlushOp(db, wTaskId, projectId, wUser);
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running',$3,clock_timestamp()+interval '5 minutes',$4::jsonb,$5::jsonb)`,
        [wTaskId, wUser, wRespId, JSON.stringify({ project_id: projectId }), JSON.stringify({ maintenance: { refs: { facts: [wFactId], profiles: [], events: [] } } })],
      );
      let cancelStarted = false;
      fake.setHandler(async (method, url) => {
        if (method === "POST" && url.pathname.endsWith("/cancel")) {
          cancelStarted = true;
          await new Promise((r) => setTimeout(r, 800));
          return Response.json({ id: wRespId, status: "cancelled" });
        }
        return null;
      });
      const { runtime: rtW, waitUntilTasks: waitW } = makeRuntime(connStr, db);
      const t0 = Date.now();
      await deleteMessages(rtW, { projectId, userId: wUser }, wSrc, {
        message_ids: ["wm1"],
        idempotency_key: `del_${crypto.randomUUID().slice(0, 8)}`,
        allow_model_calls: false,
      });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 600, `deleteMessages must not block on slow external cancel (took ${elapsed}ms)`);
      await Promise.all(waitW);
      assert.equal(cancelStarted, true, "External cancel must run in waitUntil/background");
      const { rows: [wtRow] } = await db.query(`SELECT status, result_code FROM memoia.queue_tasks WHERE id=$1`, [wTaskId]);
      assert.equal(wtRow.status, "failed");
      assert.equal(wtRow.result_code, "input_withdrawn");

      // --- Group 3b: mixed maintenance batch A+B withdraws A only -> resets to pending (does NOT cancel!) ---
      const mixUser = crypto.randomUUID();
      await seedProjectUser(db, projectId, mixUser);
      const mixBlob = crypto.randomUUID();
      await insertBlob(db, mixBlob, projectId, mixUser, "src_mix", ["mm1", "mm2"]);
      await insertMessage(db, projectId, mixUser, "src_mix", "mm1", true);
      await insertMessage(db, projectId, mixUser, "src_mix", "mm2", true);
      const factA = crypto.randomUUID();
      const factB = crypto.randomUUID();
      await insertFact(db, factA, projectId, mixUser, mixBlob, "likes A", [["mm1"]]);
      await insertFact(db, factB, projectId, mixUser, mixBlob, "likes B", [["mm2"]]);
      const mixFlush = crypto.randomUUID();
      await insertFlushOp(db, mixFlush, projectId, mixUser, {
        blob_ids: [],
        legacy_changes: [
          { kind: "fact_added", fact_id: factA, version: 1 },
          { kind: "fact_added", fact_id: factB, version: 1 },
        ],
      });
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running','resp_mix_1',clock_timestamp()+interval '5 minutes',$3::jsonb,$4::jsonb)`,
        [mixFlush, mixUser, JSON.stringify({ project_id: projectId }), JSON.stringify({ maintenance: { refs: { facts: [factA], profiles: [], events: [] } } })],
      );
      fake.reset();
      await deleteMessages(rtW, { projectId, userId: mixUser }, "src_mix", {
        message_ids: ["mm1"],
        idempotency_key: `delmix_${crypto.randomUUID().slice(0, 8)}`,
        allow_model_calls: false,
      });
      const { rows: [mixRow] } = await db.query(`SELECT status, lease_id, execution_state FROM memoia.queue_tasks WHERE id=$1`, [mixFlush]);
      assert.equal(mixRow.status, "pending", "Mixed batch withdrawal must reset to pending (not cancel remaining fact B)");
      assert.equal(mixRow.lease_id, null);
      assert.equal(mixRow.execution_state, null);

      // --- Group 10c: startMaintenanceWorker slow Background GET does NOT block Queue loop ---
      fake.reset();
      fake.setHandler(async (method, url) => {
        if (method === "GET" && url.pathname.includes("resp_slow_sweep")) {
          await new Promise((r) => setTimeout(r, 250));
          return Response.json({ id: "resp_slow_sweep", status: "in_progress", metadata: { memoia_call_id: "mc_slow" }, output: [] });
        }
        return null;
      });
      const slowUser = crypto.randomUUID();
      await seedProjectUser(db, projectId, slowUser);
      const slowTaskId = crypto.randomUUID();
      await insertFlushOp(db, slowTaskId, projectId, slowUser);
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running','resp_slow_sweep',clock_timestamp()-interval '1 minute',$3::jsonb,'{}'::jsonb)`,
        [slowTaskId, slowUser, JSON.stringify({ project_id: projectId })],
      );
      const worker = startMaintenanceWorker(makeEnv(connStr), db, { pollIntervalMs: 30, concurrency: 2 });
      await new Promise((r) => setTimeout(r, 120));
      const tStop = Date.now();
      await worker.stop();
      assert.ok(Date.now() - tStop < 2000, "Worker stop must await background sweep cleanly and finish quickly");
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("Legacy 0015 -> 0016 upgrade preserves pending maintenance_flush in queue mode", async () => {
  const dbName = `memoia_upg_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const adminUrl = new URL(dbUrl);
  adminUrl.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();

  const testUrl = new URL(dbUrl);
  testUrl.pathname = `/${dbName}`;
  const pool = new pg.Pool({ connectionString: testUrl.toString(), max: 4 });
  try {
    const migDir = fileURLToPath(new URL("../migrations", import.meta.url));
    const files = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (file >= "0016") break;
      await pool.query(readFileSync(join(migDir, file), "utf8"));
    }
    const proj = `proj_upg_${crypto.randomUUID().slice(0, 6)}`;
    const usr = crypto.randomUUID();
    const opId = crypto.randomUUID();
    await pool.query(`INSERT INTO memoia.projects(id, project_id, project_secret, status) VALUES ($1,$2,$3,'active')`, [crypto.randomUUID(), proj, `sec_${crypto.randomUUID().replace(/-/g, "")}`]);
    await pool.query(`INSERT INTO memoia.users(id, project_id, additional_fields) VALUES ($1,$2,'{}'::jsonb)`, [usr, proj]);
    await insertFlushOp(pool, opId, proj, usr);
    await pool.query(
      `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, status, biz_params)
       VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'pending',$3::jsonb)`,
      [opId, usr, JSON.stringify({ project_id: proj })],
    );
    for (const file of files) {
      if (file < "0016") continue;
      await pool.query(readFileSync(join(migDir, file), "utf8"));
    }
    const { rows: [row] } = await pool.query(
      `SELECT execution_mode, status, lease_id FROM memoia.queue_tasks WHERE id=$1`,
      [opId],
    );
    assert.equal(row.execution_mode, "queue");
    assert.equal(row.status, "pending");
    const db = new Database(testUrl.toString());
    try {
      const claimed = await maintenanceTasks.claimInTx(db, opId, { type: "maintenance_flush", leaseMs: 60_000, limit: 4 });
      assert.ok(claimed?.leaseId, "Upgraded legacy pending maintenance_flush must remain claimable in queue mode");
      const completed = await maintenanceTasks.completeInTx(db, opId, claimed.leaseId!, { resultCode: "COMPLETED", result: {}, executionState: null });
      assert.equal(completed?.status, "succeeded");
    } finally {
      await db.close();
    }
  } finally {
    await pool.end().catch(() => {});
    const clean = new pg.Client({ connectionString: adminUrl.toString() });
    await clean.connect();
    await clean.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await clean.end();
  }
});
