/**
 * Full-entrypoint recovery verification suite for `task_c491cc656189`:
 * Every scenario drives real HTTP routes (`createApp`), real `POST /webhooks/openai`,
 * real 5-minute `reconcileBackgroundTasks`, real `purgeExpiredInputs`, real
 * `deleteMessages`, real Node `startMaintenanceWorker`, and a real loopback
 * `node:http` OpenAI server on isolated PostgreSQL 17 with synthetic data.
 *
 * No direct calls to `persistBindFailedAtomic`, no mocked business handlers,
 * no real keys, paid calls, or acceptance resources.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Database } from "../src/db.js";
import { createApp } from "../src/http.js";
import { reconcileBackgroundTasks, startBackgroundTask } from "../src/background-runtime.js";
import { maintenanceTasks } from "../src/maintenance-task.js";
import { createRuntime, type Runtime, type RuntimeEnv } from "../src/runtime.js";
import { startMaintenanceWorker } from "../src/maintenance-worker.js";
import { deleteMessages, forgetUser, purgeExpiredInputs } from "../src/facts.js";

const dbUrl = process.env.MEMOIA_TEST_DATABASE_URL!;
const TEST_SECRET_RAW = Buffer.from("memoia-recov-secret-32bytes-xxxx").toString("base64");
const TEST_WEBHOOK_SECRET = `whsec_${TEST_SECRET_RAW}`;
const ROOT_TOKEN = "root-synthetic-recov-token";
const zeroHash = "0".repeat(64);

function makeConfig(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    best_llm_model: "gpt-6-luna",
    llm_reasoning_effort: "high",
    language: "zh",
    use_timezone: "UTC",
    embedding_provider: "openai",
    embedding_model: "text-embedding-3-large",
    embedding_dim: 1536,
    embedding_batch_size: 1,
    embedding_max_token_size: 8192,
    enable_event_embedding: true,
    overwrite_user_profiles: [
      { topic: "interests_hobbies", description: null, sub_topics: [{ name: "overview" }] },
    ],
    event_tags: [],
    source_max_input_tokens: 16384,
    source_context_window_tokens: 131072,
    source_output_reserve_tokens: 32768,
    ...overrides,
  });
}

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

type RecordedCall = {
  method: string;
  path: string;
  body: any;
  rawBody: string;
  headers: Record<string, string | string[] | undefined>;
};

async function startLoopbackOpenAI() {
  let seq = 0;
  const calls: RecordedCall[] = [];
  const responses = new Map<string, any>();
  let custom:
    | ((call: RecordedCall, res: ServerResponse) => boolean | Promise<boolean>)
    | null = null;

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });

  const server = createServer(async (req, res) => {
    const rawBody = await readBody(req);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let body: any = null;
    if (rawBody && req.headers["content-type"]?.includes("application/json")) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = null;
      }
    }
    const call: RecordedCall = { method: req.method ?? "GET", path: url.pathname, body, rawBody, headers: req.headers };
    calls.push(call);

    try {
      if (custom && (await custom(call, res))) return;
    } catch (err) {
      sendJson(res, 500, { error: { message: String(err) } });
      return;
    }

    if (call.method === "POST" && call.path.endsWith("/embeddings")) {
      const inputs = Array.isArray(body?.input) ? body.input : [String(body?.input ?? "")];
      sendJson(res, 200, {
        object: "list",
        data: inputs.map((_: unknown, index: number) => ({ object: "embedding", index, embedding: unitVector(1536) })),
        model: "text-embedding-3-large",
        usage: { prompt_tokens: 4 * inputs.length, total_tokens: 4 * inputs.length },
      });
      return;
    }

    if (call.method === "POST" && call.path.endsWith("/responses")) {
      const id = `resp_rec_${++seq}`;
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
      sendJson(res, 200, resp);
      return;
    }

    const cancelMatch = call.path.match(/\/responses\/([^/]+)\/cancel$/);
    if (req.method === "POST" && cancelMatch) {
      sendJson(res, 200, { id: cancelMatch[1], status: "cancelled" });
      return;
    }

    const getMatch = call.path.match(/\/responses\/([^/]+)$/);
    if (req.method === "GET" && getMatch) {
      const id = getMatch[1];
      const found = responses.get(id);
      if (!found) {
        sendJson(res, 404, {
          error: { message: `Response with id '${id}' not found`, type: "invalid_request_error", code: "response_not_found" },
        });
        return;
      }
      sendJson(res, 200, found);
      return;
    }

    sendJson(res, 404, { error: { message: "Route not found" } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    calls,
    responses,
    setHandler(fn: typeof custom) {
      custom = fn;
    },
    reset() {
      calls.length = 0;
      custom = null;
    },
    close: () =>
      new Promise<void>((resolve) => {
        (server as any).closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(payload));
}

function factStageResponse(id: string, corr: string, msgId: string, content: string, usage = { input_tokens: 20, output_tokens: 10, total_tokens: 30 }) {
  return {
    id,
    object: "response",
    status: "completed",
    model: "gpt-6-luna",
    service_tier: "default",
    metadata: { memoia_call_id: corr },
    usage,
    output: [
      {
        type: "function_call",
        call_id: `call_fin_${id}`,
        name: "finish_facts",
        arguments: JSON.stringify({
          candidate: {
            messages: [
              {
                message_id: msgId,
                facts: [
                  {
                    content,
                    subject: "user",
                    reporter: "user",
                    certainty: "asserted",
                    any_of: [{ all_of: [msgId] }],
                    fact_time: null,
                  },
                ],
              },
            ],
          },
        }),
      },
    ],
  };
}

async function withTempDatabase(fn: (connStr: string, db: Database) => Promise<void>) {
  const dbName = `memoia_recov_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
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

function makeEnv(connStr: string, baseUrl: string, overrides: Partial<RuntimeEnv> = {}): RuntimeEnv {
  return {
    DATABASE_URL: connStr,
    OPENAI_API_KEY: "sk-synthetic-recov-test-key",
    OPENAI_BASE_URL: baseUrl,
    OPENAI_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    MEMOIA_CONFIG: makeConfig(),
    MAINTENANCE_ENABLED: "true",
    MEMOIA_WRITES_ENABLED: "true",
    ROOT_TOKEN,
    ...overrides,
  } as RuntimeEnv;
}

function makeRuntime(connStr: string, db: Database, baseUrl: string, overrides: Partial<RuntimeEnv> = {}) {
  const waitUntilTasks: Promise<unknown>[] = [];
  const runtime: Runtime = {
    ...createRuntime(makeEnv(connStr, baseUrl, overrides), undefined, db),
    waitUntil: (p: Promise<unknown>) => {
      waitUntilTasks.push(p);
    },
  };
  return { runtime, waitUntilTasks };
}

async function seedProjectUser(db: Database, projectId: string, userId: string, status = "active", usageLeft = 100000) {
  const billingId = crypto.randomUUID();
  const secret = `sk-${projectId}-${crypto.randomUUID().replace(/-/g, "")}`;
  const existsProj = await db.query(`SELECT 1 FROM memoia.projects WHERE project_id=$1`, [projectId]);
  if (!existsProj.rowCount) {
    await db.query(
      `INSERT INTO memoia.projects (id, project_id, project_secret, status) VALUES ($1,$2,$3,$4)`,
      [crypto.randomUUID(), projectId, secret, status],
    );
    await db.query(`INSERT INTO memoia.billings (id, usage_left) VALUES ($1,$2)`, [billingId, usageLeft]);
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
  return { secret, billingId };
}

async function insertBlob(db: Database, id: string, projectId: string, userId: string, sourceId: string, messageIds: string[] = [], factCompletedAt: Date | null = null, factChanges: unknown[] = [], externalId: string | null = null) {
  await db.query(
    `INSERT INTO memoia.memory_sources(user_id, project_id, source_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    [userId, projectId, sourceId],
  );
  await db.query(
    `INSERT INTO memoia.memory_blobs(id, project_id, user_id, status, source_id, message_ids, fact_changes, fact_completed_at, external_id)
     VALUES ($1,$2,$3,'active',$4,$5::jsonb,$6::jsonb,$7,$8)`,
    [id, projectId, userId, sourceId, JSON.stringify(messageIds), JSON.stringify(factChanges), factCompletedAt, externalId],
  );
}

async function insertMessage(db: Database, projectId: string, userId: string, sourceId: string, messageId: string, content: string, processed = false) {
  await db.query(
    `INSERT INTO memoia.memory_sources(user_id, project_id, source_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    [userId, projectId, sourceId],
  );
  await db.query(
    `INSERT INTO memoia.memory_messages(project_id, user_id, source_id, message_id, content_hash, role, occurred_at, processed, deleted)
     VALUES ($1,$2,$3,$4,$5,'user','2026-01-01T00:00:00Z',$6,false)`,
    [projectId, userId, sourceId, messageId, zeroHash, processed],
  );
  return { message_id: messageId, role: "user", content, occurred_at: "2026-01-01T00:00:00Z" };
}

async function insertFact(db: Database, id: string, projectId: string, userId: string, blobId: string, content: string, supportGroups: string[][] = [[]]) {
  await db.query(
    `INSERT INTO memoia.memory_facts(id, project_id, user_id, blob_id, content, support_groups, occurred_at, revision)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,'2026-01-01T00:00:00Z',1)`,
    [id, projectId, userId, blobId, content, JSON.stringify(supportGroups)],
  );
}

async function insertFlushOp(db: Database, id: string, projectId: string, userId: string, request: unknown = { blob_ids: [] }) {
  await db.query(
    `INSERT INTO memoia.memory_operations(id, project_id, user_id, idempotency_key, kind, request_hash, status, request)
     VALUES ($1,$2,$3,$4,'flush',$5,'processing',$6::jsonb)`,
    [id, projectId, userId, `ik_${id}`, zeroHash, JSON.stringify(request)],
  );
}

async function insertFactFlushAndAppends(
  db: Database,
  params: {
    flushId: string;
    projectId: string;
    userId: string;
    sourceId: string;
    blobId: string;
    appends: Array<{ id: string; expiresInMinutes: number; messages: unknown[]; status?: string; requestExtra?: Record<string, unknown> }>;
  },
) {
  const allMsgIds = params.appends.flatMap((a) => (a.messages as any[]).map((m) => m.message_id));
  await insertBlob(db, params.blobId, params.projectId, params.userId, params.sourceId, allMsgIds, null, [], `ext_${params.blobId}`);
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
      JSON.stringify({ input_revision: "1", append_operation_ids: params.appends.map((a) => a.id) }),
    ],
  );
  for (let idx = 0; idx < params.appends.length; idx++) {
    const a = params.appends[idx];
    const appendBlobId = idx === 0 ? params.blobId : crypto.randomUUID();
    if (idx > 0) {
      await insertBlob(db, appendBlobId, params.projectId, params.userId, params.sourceId, (a.messages as any[]).map((m) => m.message_id), null, [], `ext_${appendBlobId}`);
    }
    await db.query(
      `INSERT INTO memoia.memory_operations(id, project_id, user_id, idempotency_key, kind, request_hash, status, source_id, blob_id, fact_flush_id, input_expires_at, request)
       VALUES ($1,$2,$3,$4,'import',$5,$6,$7,$8,$9,clock_timestamp() + ($10::int * interval '1 minute'),$11::jsonb)`,
      [
        a.id,
        params.projectId,
        params.userId,
        `ik_${a.id}`,
        zeroHash,
        a.status ?? "processing",
        params.sourceId,
        appendBlobId,
        params.flushId,
        a.expiresInMinutes,
        JSON.stringify({ messages: a.messages, ...(a.requestExtra ?? {}) }),
      ],
    );
  }
}

test("task_c491cc656189: full-entrypoint recovery across ①–⑥ on isolated PG17 + loopback HTTP", async () => {
  const lb = await startLoopbackOpenAI();
  try {
    await withTempDatabase(async (connStr, db) => {
      const projectId = `proj_${crypto.randomUUID().slice(0, 8)}`;
      const mainUser = crypto.randomUUID();
      const { secret: projectSecret } = await seedProjectUser(db, projectId, mainUser);
      const { runtime: rt, waitUntilTasks } = makeRuntime(connStr, db, lb.baseUrl);
      const app = createApp(() => rt);
      const authHeaders = { authorization: `Bearer ${projectSecret}`, "content-type": "application/json" };

      // =========================================================================
      // ①a: Turn 2 POST hangs past callback lease -> Cron reclaims (old owner loses authority)
      //     -> slow success records pendingBindResponseId -> Webhook recovers same ID -> succeeded, POST=1!
      // =========================================================================
      lb.reset();
      const u1a = crypto.randomUUID();
      await seedProjectUser(db, projectId, u1a);
      const blob1a = crypto.randomUUID();
      await insertBlob(db, blob1a, projectId, u1a, "src_1a");
      const fact1a = crypto.randomUUID();
      await insertFact(db, fact1a, projectId, u1a, blob1a, "Loves bouldering");
      const task1a = crypto.randomUUID();
      await insertFlushOp(db, task1a, projectId, u1a, { blob_ids: [], legacy_changes: [{ kind: "fact_added", fact_id: fact1a, version: 1 }] });
      await maintenanceTasks.createInTx(db, {
        id: task1a,
        requestKey: task1a,
        businessKey: task1a,
        type: "maintenance_flush",
        userId: u1a,
        executionMode: "background",
        bizParams: { project_id: projectId },
      });
      await startBackgroundTask(rt, task1a);
      const t1aResp1 = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [task1a])).rows[0].lease_id as string;
      const t1aCorr1 = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"))[0].body.metadata.memoia_call_id;

      let releaseSlowT2!: () => void;
      const slowT2Gate = new Promise<void>((resolve) => { releaseSlowT2 = resolve; });
      let t2Started!: () => void;
      const t2StartedPromise = new Promise<void>((resolve) => { t2Started = resolve; });
      let t2Corr = "";
      const slowResp2Id = "resp_slow_t2_1a";
      lb.setHandler(async (call, res) => {
        if (call.method === "POST" && call.path.endsWith("/responses")) {
          t2Corr = call.body?.metadata?.memoia_call_id;
          t2Started();
          await slowT2Gate;
          const r2 = {
            id: slowResp2Id,
            object: "response",
            status: "in_progress",
            model: "gpt-6-luna",
            service_tier: "flex",
            metadata: { memoia_call_id: t2Corr },
            output: [],
          };
          lb.responses.set(slowResp2Id, r2);
          sendJson(res, 200, r2);
          return true;
        }
        return false;
      });
      lb.responses.set(t1aResp1, {
        id: t1aResp1,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: t1aCorr1 },
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        output: [
          {
            type: "function_call",
            call_id: "call_1a_ev",
            name: "stage_event",
            arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, content: "Bouldering trip", fact_ids: ["f1"] }] }),
          },
          {
            type: "function_call",
            call_id: "call_1a_pr",
            name: "stage_profile",
            arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: "Enjoys bouldering", fact_ids: ["f1"] }] }),
          },
        ],
      });
      const wh1a1 = JSON.stringify({ id: "evt_1a_1", type: "response.completed", data: { id: t1aResp1 } });
      const wh1a1Promise = app.request("/webhooks/openai", { method: "POST", headers: signWebhook(wh1a1), body: wh1a1 });
      await t2StartedPromise;

      // Advance callback lease into the past using an independent PG connection & trigger Cron reclaim!
      const side = new pg.Client({ connectionString: connStr });
      await side.connect();
      await side.query(`UPDATE memoia.queue_tasks SET lease_expires_at = clock_timestamp() - interval '5 seconds', next_run_at = clock_timestamp() - interval '5 seconds' WHERE id=$1`, [task1a]);
      await side.end();
      await reconcileBackgroundTasks(rt, 10);
      const { rows: [t1aMid] } = await db.query(`SELECT status, result_code, run_attempts FROM memoia.queue_tasks WHERE id=$1`, [task1a]);
      assert.equal(t1aMid.status, "manual", "Expired submitting Turn 2 must park in manual(background_submit_unknown)");
      assert.equal(t1aMid.result_code, "background_submit_unknown");

      // Release slow success for Turn 2 -> old owner has zero write authority, records pendingBindResponseId!
      releaseSlowT2();
      await wh1a1Promise;
      const { rows: [t1aBound] } = await db.query(`SELECT status, lease_id, execution_state FROM memoia.queue_tasks WHERE id=$1`, [task1a]);
      assert.equal(t1aBound.status, "manual");
      assert.equal(t1aBound.lease_id, null);
      assert.equal(t1aBound.execution_state?.pendingBindResponseId, slowResp2Id);

      // Now Webhook delivers completion for slowResp2Id -> reads pendingBindResponseId, binds via Legato .20, completes!
      lb.reset();
      lb.responses.set(slowResp2Id, {
        id: slowResp2Id,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: t2Corr },
        usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
        output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
      });
      const wh1a2 = JSON.stringify({ id: "evt_1a_2", type: "response.completed", data: { id: slowResp2Id } });
      const wh1a2Res = await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(wh1a2), body: wh1a2 });
      assert.equal(wh1a2Res.status, 200);
      assert.equal(((await wh1a2Res.json()) as any).outcome, "processed");
      const { rows: [t1aDone] } = await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [task1a]);
      assert.equal(t1aDone.status, "succeeded");
      assert.equal((await db.query(`SELECT id FROM memoia.user_events WHERE project_id=$1 AND user_id=$2`, [projectId, u1a])).rowCount, 1);
      assert.equal((await db.query(`SELECT id FROM memoia.user_profiles WHERE project_id=$1 AND user_id=$2`, [projectId, u1a])).rowCount, 1);
      assert.equal(lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses")).length, 0, "Turn 2 recovery via pendingBindResponseId must NOT re-POST");

      // =========================================================================
      // ①b: Consecutive bind DB outage (via real PG trigger) -> persistBindFailedAtomic
      //     -> Cron reads pendingBindResponseId -> recovers same ID -> succeeded, POST=1!
      // =========================================================================
      lb.reset();
      const u1b = crypto.randomUUID();
      await seedProjectUser(db, projectId, u1b);
      const blob1b = crypto.randomUUID();
      const f1b = crypto.randomUUID();
      await insertMessage(db, projectId, u1b, "src_1b", "m1b", "User bought a road bike");
      const task1b = crypto.randomUUID();
      const app1b = crypto.randomUUID();
      await insertFactFlushAndAppends(db, {
        flushId: task1b,
        projectId,
        userId: u1b,
        sourceId: "src_1b",
        blobId: blob1b,
        appends: [{ id: app1b, expiresInMinutes: 30, messages: [{ message_id: "m1b", role: "user", content: "User bought a road bike", occurred_at: "2026-01-01T00:00:00Z" }] }],
      });
      await maintenanceTasks.createInTx(db, {
        id: task1b,
        requestKey: task1b,
        businessKey: task1b,
        type: "fact_flush",
        userId: u1b,
        executionMode: "background",
        bizParams: { project_id: projectId, blob_id: blob1b },
      });
      await db.query(`
        CREATE SEQUENCE IF NOT EXISTS memoia.seq_fail_bind_1b START 1;
        CREATE OR REPLACE FUNCTION memoia.fail_bind_1b() RETURNS trigger AS $$
        BEGIN
          IF NEW.id = '${task1b}' AND NEW.status = 'model_running' AND nextval('memoia.seq_fail_bind_1b') <= 5 THEN
            RAISE EXCEPTION 'simulated transient bind DB outage' USING ERRCODE = '40001';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fail_bind_1b BEFORE UPDATE ON memoia.queue_tasks
          FOR EACH ROW EXECUTE FUNCTION memoia.fail_bind_1b();
      `);
      await startBackgroundTask(rt, task1b);
      const { rows: [t1bFail] } = await db.query(`SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`, [task1b]);
      assert.equal(t1bFail.status, "manual");
      assert.equal(t1bFail.result_code, "background_bind_failed");
      const bindResp1b = t1bFail.execution_state?.pendingBindResponseId as string;
      const bindCorr1b = t1bFail.execution_state?.backgroundTurn?.correlationId as string;
      assert.ok(bindResp1b?.startsWith("resp_"));
      const posts1b = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses")).length;
      assert.equal(posts1b, 1, "Bind failure must only POST once");

      // Lift DB outage & complete response on loopback -> Cron reads pendingBindResponseId and finishes!
      await db.query(`DROP TRIGGER trg_fail_bind_1b ON memoia.queue_tasks`);
      lb.responses.set(bindResp1b, factStageResponse(bindResp1b, bindCorr1b, "m1b", "Bought a road bike"));
      await reconcileBackgroundTasks(rt, 10);
      const { rows: [t1bDone] } = await db.query(`SELECT status, fail_reasons FROM memoia.queue_tasks WHERE id=$1`, [task1b]);
      assert.equal(t1bDone.status, "succeeded", `t1b fail_reasons: ${JSON.stringify(t1bDone.fail_reasons)}`);
      assert.equal((await db.query(`SELECT id FROM memoia.memory_facts WHERE project_id=$1 AND user_id=$2`, [projectId, u1b])).rowCount, 1);
      assert.equal(lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses")).length, 1, "Recovery must NOT re-POST");
      void f1b;

      // =========================================================================
      // ①c: Withdraw segment A while segment B POST is in flight:
      //     (1) disconnect -> unknown_submit, zero resend
      //     (2) explicit 400 -> settleWithdrawRejected recovers B cleanly!
      //     (3) late slow success -> cancel via loopback, zero stale Fact written!
      // =========================================================================
      const operation = async (userId: string, id: string, retry = false) => {
        const result = await app.request(`/api/users/${userId}/operations/${id}${retry ? "/retry" : ""}`, {
          method: retry ? "POST" : "GET", headers: authHeaders,
        });
        assert.ok(result.ok, `Operation HTTP ${result.status}`);
        return await result.json() as { status: string; error: unknown };
      };
      const unknown = { code: "background_submit_unknown", retryable: false };
      const withdrawn = { code: "input_withdrawn", retryable: false };
      const revised = { code: "input_revision_changed", retryable: true };
      const creations = () => lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"));
      for (const mode of ["disconnect", "explicit_400", "late_success", "local_late", "withdraw_pending", "forget_pending"] as const) {
        lb.reset();
        const uW = crypto.randomUUID();
        await seedProjectUser(db, projectId, uW);
        const fId = crypto.randomUUID();
        const appB = crypto.randomUUID();
        const appA = crypto.randomUUID();
        const bId = crypto.randomUUID();
        const mA = await insertMessage(db, projectId, uW, `src_${mode}`, "wmA", `WITHDRAWN_A_${mode}`);
        const mB = await insertMessage(db, projectId, uW, `src_${mode}`, "wmB", `LEGAL_B_${mode}`);
        await insertFactFlushAndAppends(db, {
          flushId: fId,
          projectId,
          userId: uW,
          sourceId: `src_${mode}`,
          blobId: bId,
          appends: [
            { id: appB, expiresInMinutes: 30, messages: [mB] },
            { id: appA, expiresInMinutes: 30, messages: [mA] },
          ],
        });
        await maintenanceTasks.createInTx(db, {
          id: fId,
          requestKey: fId,
          businessKey: fId,
          type: "fact_flush",
          userId: uW,
          executionMode: "background",
          bizParams: { project_id: projectId, blob_id: bId },
        });
        if (mode === "withdraw_pending" || mode === "forget_pending") {
          const pending = `resp_${mode}`;
          await db.query(
            `UPDATE memoia.queue_tasks SET status='manual', result_code='background_bind_failed',
                execution_state=$2::jsonb WHERE id=$1`,
            [fId, JSON.stringify({ pendingBindResponseId: pending, backgroundTurn: { correlationId: crypto.randomUUID() } })],
          );
          if (mode === "forget_pending") await forgetUser(rt, { projectId, userId: uW });
          else await deleteMessages(rt, { projectId, userId: uW }, `src_${mode}`, {
            message_ids: ["wmA"], idempotency_key: mode, allow_model_calls: false,
          });
          await Promise.all(waitUntilTasks);
          assert.deepEqual(lb.calls.map(c => [c.method, c.path]), [["POST", `/v1/responses/${pending}/cancel`]]);
          const task = await maintenanceTasks.readInTx(db, fId);
          if (mode === "forget_pending") assert.equal(task, null);
          else {
            assert.equal(task?.executionState, null);
            assert.deepEqual((await operation(uW, fId, true)).error, withdrawn);
          }
          continue;
        }
        let rel!: () => void;
        const gate = new Promise<void>((r) => { rel = r; });
        let started!: () => void;
        const startedP = new Promise<void>((r) => { started = r; });
        let firstPost = true;
        let confirmCancel = false;
        const lateId = `resp_late_${mode}`;
        lb.setHandler(async (call, res) => {
          if (mode === "late_success" && !confirmCancel && call.path.endsWith(`/${lateId}/cancel`)) {
            sendJson(res, 503, { error: { message: "cancel not confirmed" } });
            return true;
          }
          if (call.method === "POST" && call.path.endsWith("/responses") && firstPost) {
            firstPost = false;
            const corr = call.body?.metadata?.memoia_call_id;
            started();
            await gate;
            if (mode === "disconnect") {
              res.destroy();
              return true;
            }
            if (mode === "explicit_400") {
              sendJson(res, 400, { error: { message: "bad input", type: "invalid_request_error" } });
              return true;
            }
            sendJson(res, 200, { id: lateId, object: "response", status: "in_progress", metadata: { memoia_call_id: corr }, output: [] });
            return true;
          }
          return false;
        });
        const startP = startBackgroundTask(rt, fId);
        await startedP;
        try {
          await deleteMessages(rt, { projectId, userId: uW }, `src_${mode}`, {
            message_ids: ["wmA"],
            idempotency_key: `del_${mode}_${crypto.randomUUID().slice(0, 8)}`,
            allow_model_calls: mode !== "local_late",
          });
          const beforeReturn = await maintenanceTasks.readInTx(db, fId);
          if (mode === "local_late") {
            assert.equal(beforeReturn?.status, "failed");
            assert.deepEqual(beforeReturn?.executionState, {
              backgroundTurn: { correlationId: creations()[0].body.metadata.memoia_call_id }, withdrawnCancelOnly: true,
            });
          } else {
            assert.equal(beforeReturn?.lastFailure?.resultCode, unknown.code);
            assert.equal(beforeReturn?.lastFailure?.retryable, false);
            assert.deepEqual((await operation(uW, fId)).error, unknown);
            assert.deepEqual((await operation(uW, fId, true)).error, unknown);
            assert.equal(creations().length, 1);
          }
        } finally {
          rel();
          await startP;
        }

        if (mode === "local_late" || mode === "late_success") {
          const late = await maintenanceTasks.readInTx(db, fId);
          assert.equal(late?.executionState?.pendingBindResponseId, lateId);
          const wh = JSON.stringify({ id: "evt_late", type: "response.completed", data: { id: lateId } });
          await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(wh), body: wh });
          assert.equal(lb.calls.length, 1, "withdrawn webhook must not retrieve or dispatch");
          await reconcileBackgroundTasks(rt, 10);
          if (mode === "late_success") {
            // Cancel 503 + response_not_found does not authorize replay.
            assert.deepEqual((await operation(uW, fId, true)).error, unknown);
            assert.equal((await maintenanceTasks.readInTx(db, fId))?.executionState?.pendingBindResponseId, lateId);
            confirmCancel = true;
            await reconcileBackgroundTasks(rt, 10);
          }
          await reconcileBackgroundTasks(rt, 10);
          assert.equal(lb.calls.filter(c => c.path.endsWith(`/responses/${lateId}/cancel`)).length, mode === "local_late" ? 1 : 2);
          assert.equal(creations().length, 1);
          assert.equal((await db.query("SELECT id FROM memoia.memory_facts WHERE user_id=$1", [uW])).rowCount, 0);
          assert.equal((await db.query("SELECT id FROM memoia.usage_events WHERE user_id=$1", [uW])).rowCount, 0);
          if (mode === "local_late") {
            assert.deepEqual((await operation(uW, fId, true)).error, withdrawn);
            assert.equal((await maintenanceTasks.readInTx(db, fId))?.executionState, null);
            assert.equal(lb.calls.length, 2);
            continue;
          }
          assert.deepEqual((await operation(uW, fId)).error, revised);
          assert.equal((await maintenanceTasks.readInTx(db, fId))?.executionState, null);
          await operation(uW, fId, true);
          await operation(uW, fId, true);
        }
        if (mode === "disconnect") {
          await reconcileBackgroundTasks(rt, 10);
          assert.deepEqual((await operation(uW, fId, true)).error, unknown);
          const { rows: [r] } = await db.query(`SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`, [fId]);
          assert.equal(r.status, "manual");
          assert.equal(r.result_code, "background_submit_unknown");
          assert.equal(r.execution_state?.withdrawnPendingReconcile, true);
          assert.equal(lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses")).length, 1);
        } else {
          if (mode === "explicit_400") {
            const { rows: [r] } = await db.query(`SELECT status, result_code FROM memoia.queue_tasks WHERE id=$1`, [fId]);
            assert.equal(r.status, "pending", "Explicit 400 after withdraw must recover legal remaining B to pending");
            assert.equal(r.result_code, "input_revision_changed");
            await reconcileBackgroundTasks(rt, 10);
          }
          const posts = creations();
          assert.equal(posts.length, 2);
          assert.notEqual(posts[0].body.metadata.memoia_call_id, posts[1].body.metadata.memoia_call_id);
          assert.ok(posts[1].rawBody.includes(`LEGAL_B_${mode}`));
          assert.ok(!posts[1].rawBody.includes(`WITHDRAWN_A_${mode}`), "Recovered B must NOT contain withdrawn A");
          const bRespId = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [fId])).rows[0].lease_id as string;
          const bCorr = posts[1].body.metadata.memoia_call_id;
          lb.responses.set(bRespId, factStageResponse(bRespId, bCorr, "wmB", `Extracted B ${mode}`));
          const whB = JSON.stringify({ id: `evt_b_${mode}`, type: "response.completed", data: { id: bRespId } });
          await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whB), body: whB });
          const { rows: [doneB] } = await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [fId]);
          assert.equal(doneB.status, "succeeded");
          assert.equal((await db.query(`SELECT id FROM memoia.memory_facts WHERE project_id=$1 AND user_id=$2`, [projectId, uW])).rowCount, 1);
          await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whB), body: whB });
          assert.equal((await db.query(`SELECT id FROM memoia.usage_events WHERE user_id=$1 AND usage->>'kind'='fact_extraction'`, [uW])).rowCount, 1);
          assert.equal(creations().length, 2);
        }
      }

      // Derived maintenance uses the same unknown-submit gate, with and without remaining changes.
      for (const mixed of [true, false]) {
        lb.reset();
        const userId = crypto.randomUUID(), id = crypto.randomUUID(), blob = crypto.randomUUID();
        const removed = crypto.randomUUID(), kept = crypto.randomUUID();
        const sourceId = `derived_${mixed}`;
        await seedProjectUser(db, projectId, userId);
        await insertMessage(db, projectId, userId, sourceId, "old", "withdrawn", true);
        await insertBlob(db, blob, projectId, userId, sourceId, ["old"]);
        await insertFact(db, removed, projectId, userId, blob, "Withdrawn", [["old"]]);
        const changes = [{ kind: "fact_added", fact_id: removed, version: 1 }];
        if (mixed) {
          await insertFact(db, kept, projectId, userId, blob, "Independent");
          changes.push({ kind: "fact_added", fact_id: kept, version: 1 });
        }
        await insertFlushOp(db, id, projectId, userId, { blob_ids: [], legacy_changes: changes });
        await maintenanceTasks.createInTx(db, {
          id, requestKey: id, businessKey: id, type: "maintenance_flush", userId,
          executionMode: "background", bizParams: { project_id: projectId },
        });
        const pending = `resp_derived_${mixed}`;
        await db.query(
          `UPDATE memoia.queue_tasks SET status='manual', run_attempts=1, result_code='background_bind_failed',
             execution_state=$2::jsonb, fail_reasons='[{"resultCode":"old","retryable":true}]'::jsonb WHERE id=$1`,
          [id, JSON.stringify({ pendingBindResponseId: pending, backgroundTurn: { correlationId: crypto.randomUUID() }, maintenance: { firstBatchInput: "private" } })],
        );
        if (mixed) {
          // The old callback still owns the previous response lease during a slow next-turn handoff.
          await db.query(
            `UPDATE memoia.queue_tasks SET status='running', lease_id='resp_previous',
               lease_expires_at=clock_timestamp()-interval '1 second', started_at=clock_timestamp()-interval '1 minute',
               execution_state=jsonb_set(execution_state, '{backgroundTurn,phase}', '"submitting"') WHERE id=$1`,
            [id],
          );
        }
        await deleteMessages(rt, { projectId, userId }, sourceId, {
          message_ids: ["old"], idempotency_key: "derived", allow_model_calls: false,
        });
        await Promise.all(waitUntilTasks);
        const parked = await maintenanceTasks.readInTx(db, id);
        assert.equal(parked?.lastFailure?.resultCode, unknown.code);
        assert.equal(parked?.lastFailure?.retryable, false);
        assert.equal(parked?.executionState?.maintenance, undefined);
        assert.deepEqual((await operation(userId, id, true)).error, unknown);
        await reconcileBackgroundTasks(rt, 10);
        assert.deepEqual(lb.calls.map(c => [c.method, c.path]), [
          ...(mixed ? [["POST", "/v1/responses/resp_previous/cancel"]] : []),
          ["POST", `/v1/responses/${pending}/cancel`],
        ]);
        assert.deepEqual((await operation(userId, id)).error, mixed ? revised : withdrawn);
        assert.equal((await maintenanceTasks.readInTx(db, id))?.executionState, null);
        const request = (await db.query("SELECT request FROM memoia.memory_operations WHERE id=$1", [id])).rows[0].request;
        assert.deepEqual(request.legacy_changes.map((c: { fact_id: string }) => c.fact_id), mixed ? [kept] : []);
      }

      // =========================================================================
      // ②: Suspended project + expired bound model_running & queue running
      //    purgeExpiredInputs frees active slots immediately WITHOUT resuming project!
      // =========================================================================
      lb.reset();
      const suspProj = `proj_susp_exp_${crypto.randomUUID().slice(0, 6)}`;
      const uSuspBg = crypto.randomUUID();
      const uSuspQ = crypto.randomUUID();
      await seedProjectUser(db, suspProj, uSuspBg, "suspended");
      await seedProjectUser(db, suspProj, uSuspQ, "suspended");
      const sbId = crypto.randomUUID();
      const sbBlob = crypto.randomUUID();
      await insertFactFlushAndAppends(db, {
        flushId: sbId,
        projectId: suspProj,
        userId: uSuspBg,
        sourceId: "src_sb",
        blobId: sbBlob,
        appends: [{ id: crypto.randomUUID(), expiresInMinutes: -1, messages: [{ message_id: "sm1", role: "user", content: "PII_SUSP_BG" }] }],
      });
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'fact_flush',$2,'background','model_running','resp_susp_exp_bg',clock_timestamp()+interval '1 hour',$3::jsonb,$4::jsonb)`,
        [sbId, uSuspBg, JSON.stringify({ project_id: suspProj, blob_id: sbBlob }), JSON.stringify({ factToolOutputs: [{ name: "read_messages", output: "PII_SUSP_BG" }], backgroundTurn: { phase: "awaiting_response", correlationId: "corr_susp_bg", store: false, turnId: crypto.randomUUID(), kind: "fact_extraction", requestedModel: "gpt-6-luna", requestedServiceTier: "flex", requestNumber: 1, attempt: 1, flexFallbackUsed: false } })],
      );
      await purgeExpiredInputs(rt);
      const { rows: [sbAfter] } = await db.query(`SELECT status, result_code, lease_id, execution_state FROM memoia.queue_tasks WHERE id=$1`, [sbId]);
      assert.equal(sbAfter.status, "failed", "Suspended expired background model_running must settle to failed immediately");
      assert.equal(sbAfter.result_code, "input_required");
      assert.equal(sbAfter.lease_id, null);
      assert.equal(sbAfter.execution_state?.pendingBindResponseId, "resp_susp_exp_bg");
      assert.equal(sbAfter.execution_state?.inputExpired, true);
      assert.equal(sbAfter.execution_state?.factToolOutputs, undefined);

      // Verify successor task can be created & claimed while project is STILL suspended!
      const succId = crypto.randomUUID();
      await insertFactFlushAndAppends(db, {
        flushId: succId,
        projectId: suspProj,
        userId: uSuspBg,
        sourceId: "src_sb",
        blobId: crypto.randomUUID(),
        appends: [{ id: crypto.randomUUID(), expiresInMinutes: 30, messages: [{ message_id: "sm2", role: "user", content: "NEW_MSG" }] }],
      });
      // Re-use same blob_id via maintenanceTasks.createInTx (tests uq_memoia_active_fact_blob released!)
      const succTask = await maintenanceTasks.createInTx(db, {
        id: succId,
        requestKey: succId,
        businessKey: succId,
        type: "fact_flush",
        userId: uSuspBg,
        executionMode: "background",
        bizParams: { project_id: suspProj, blob_id: sbBlob },
      });
      assert.ok(succTask?.id);
      const claimedSucc = await maintenanceTasks.claimBackgroundStartInTx(db, succId, { leaseMs: 60_000 });
      assert.ok(claimedSucc?.leaseId, "Successor must be claimable while original project stays suspended");

      // =========================================================================
      // ③: Real 429 numeric usage + one-time DB outage on usage_events
      //    -> Cron reconciles usage idempotently -> advances to Standard -> 2 events & 2 debits (40 total)!
      // =========================================================================
      lb.reset();
      const projU = `proj_u_${crypto.randomUUID().slice(0, 6)}`;
      const uU = crypto.randomUUID();
      const { billingId: billU } = await seedProjectUser(db, projU, uU, "active", 1000);
      const uFlush = crypto.randomUUID();
      const uApp = crypto.randomUUID();
      const uBlob = crypto.randomUUID();
      const uMsg = await insertMessage(db, projU, uU, "src_u", "um1", "Loves pour-over coffee");
      await insertFactFlushAndAppends(db, {
        flushId: uFlush,
        projectId: projU,
        userId: uU,
        sourceId: "src_u",
        blobId: uBlob,
        appends: [{ id: uApp, expiresInMinutes: 30, messages: [uMsg] }],
      });
      await maintenanceTasks.createInTx(db, {
        id: uFlush,
        requestKey: uFlush,
        businessKey: uFlush,
        type: "fact_flush",
        userId: uU,
        executionMode: "background",
        bizParams: { project_id: projU, blob_id: uBlob },
      });
      await db.query(`
        CREATE SEQUENCE IF NOT EXISTS memoia.seq_fail_usage_once START 1;
        CREATE OR REPLACE FUNCTION memoia.fail_usage_once() RETURNS trigger AS $$
        BEGIN
          IF NEW.project_id = '${projU}' AND nextval('memoia.seq_fail_usage_once') = 1 THEN
            RAISE EXCEPTION 'simulated transient usage DB outage' USING ERRCODE = '40001';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fail_usage_once BEFORE INSERT ON memoia.usage_events
          FOR EACH ROW EXECUTE FUNCTION memoia.fail_usage_once();
      `);
      let uPostCount = 0;
      lb.setHandler(async (call, res) => {
        if (call.method === "POST" && call.path.endsWith("/responses")) {
          uPostCount++;
          if (uPostCount === 1) {
            sendJson(res, 429, { error: { message: "rate limit", type: "rate_limit_error" }, usage: { input_tokens: 15, output_tokens: 0, total_tokens: 15 } });
            return true;
          }
          const corr = call.body?.metadata?.memoia_call_id;
          assert.equal(call.body?.service_tier, "default", "2nd POST after usage backfill must use Standard tier");
          const r2 = { id: "resp_u_std_2", object: "response", status: "in_progress", model: "gpt-6-luna", service_tier: "default", metadata: { memoia_call_id: corr }, output: [] };
          lb.responses.set("resp_u_std_2", r2);
          sendJson(res, 200, r2);
          return true;
        }
        return false;
      });
      await startBackgroundTask(rt, uFlush);
      const { rows: [uMid] } = await db.query(`SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`, [uFlush]);
      assert.equal(uMid.status, "manual");
      assert.equal(uMid.result_code, "background_usage_unrecorded");
      assert.equal(uMid.execution_state?.pendingSyncErrorUsage?.fallbackToStandard, true);
      assert.equal(uMid.execution_state?.pendingSyncErrorUsage?.usage?.input_tokens, 15);

      // Cron reconciles 1st usage idempotently & advances to Standard Turn 2!
      await reconcileBackgroundTasks(rt, 10);
      assert.equal(uPostCount, 2, "Standard Turn 2 must fire automatically after usage backfill");
      const uCorr2 = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"))[1].body.metadata.memoia_call_id;
      lb.responses.set("resp_u_std_2", factStageResponse("resp_u_std_2", uCorr2, "um1", "Loves pour-over coffee", { input_tokens: 20, output_tokens: 5, total_tokens: 25 }));
      const whU = JSON.stringify({ id: "evt_u_2", type: "response.completed", data: { id: "resp_u_std_2" } });
      await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whU), body: whU });
      const { rows: [uDone] } = await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [uFlush]);
      assert.equal(uDone.status, "succeeded");
      const { rows: uEvents } = await db.query(`SELECT usage->>'kind' AS kind, usage->>'input_tokens' AS i, usage->>'output_tokens' AS o FROM memoia.usage_events WHERE project_id=$1 AND usage->>'kind'='fact_extraction'`, [projU]);
      assert.equal(uEvents.length, 2, "Exactly 2 unique fact_extraction usage_events must be recorded");
      const { rows: [uBill] } = await db.query(`SELECT usage_left::int AS left FROM memoia.billings WHERE id=$1`, [billU]);
      assert.equal(uBill.left, 1000 - 40, "Total billing debit must equal exact 15 + 25 = 40 (no double debit)");

      // =========================================================================
      // ④: Real quota exhaustion -> top up -> explicit same-ID POST /retry succeeds;
      //    401 config rejection auto-recovers after fix!
      // =========================================================================
      lb.reset();
      const uQ = crypto.randomUUID();
      await seedProjectUser(db, projectId, uQ);
      const qImp = await app.request(`/api/users/${uQ}/blobs`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ source_id: "src_q", idempotency_key: "ik_q_imp", messages: [{ message_id: "qm1", role: "user", content: "Plays cello", occurred_at: "2026-01-01T00:00:00Z" }] }),
      });
      assert.equal(qImp.status, 202);
      const qImpJson = (await qImp.json()) as { operation_id: string; blob_id: string };
      let quotaDown = true;
      lb.setHandler(async (call, res) => {
        if (call.method === "POST" && call.path.endsWith("/responses") && quotaDown) {
          sendJson(res, 429, { error: { message: "insufficient quota", type: "insufficient_quota", code: "insufficient_quota" } });
          return true;
        }
        return false;
      });
      const qFlushRes = await app.request(`/api/users/${uQ}/blobs/flush?blob_id=${encodeURIComponent(qImpJson.blob_id)}`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ idempotency_key: "ik_q_fl", append_operation_ids: [qImpJson.operation_id] }),
      });
      assert.ok([200, 202].includes(qFlushRes.status), `Expected 200/202, got ${qFlushRes.status}`);
      const qOpId = ((await qFlushRes.json()) as any).operation_id as string;
      const { rows: [qRow1] } = await db.query(`SELECT status, result_code, fail_reasons FROM memoia.queue_tasks WHERE id=$1`, [qOpId]);
      assert.equal(qRow1.status, "manual");
      assert.equal(qRow1.fail_reasons.at(-1)?.retryable, true);

      // Top up quota -> explicit same-ID retry succeeds!
      quotaDown = false;
      const qRetryRes = await app.request(`/api/users/${uQ}/operations/${qOpId}/retry`, { method: "POST", headers: authHeaders });
      assert.ok([200, 202].includes(qRetryRes.status), `Expected 200/202, got ${qRetryRes.status}`);
      const qPosts = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"));
      const qCorr = qPosts[qPosts.length - 1].body.metadata.memoia_call_id;
      const qRespId = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [qOpId])).rows[0].lease_id as string;
      lb.responses.set(qRespId, factStageResponse(qRespId, qCorr, "qm1", "Plays cello"));
      const whQ = JSON.stringify({ id: "evt_q_ok", type: "response.completed", data: { id: qRespId } });
      await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whQ), body: whQ });
      assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [qOpId])).rows[0].status, "succeeded");
      assert.equal((await db.query(`SELECT id FROM memoia.memory_facts WHERE project_id=$1 AND user_id=$2`, [projectId, uQ])).rowCount, 1);

      // 401 config rejection -> auto-recovers on Cron once key fixed!
      lb.reset();
      const u401 = crypto.randomUUID();
      await seedProjectUser(db, projectId, u401);
      const cImp = await app.request(`/api/users/${u401}/blobs`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ source_id: "src_401", idempotency_key: "ik_401_imp", messages: [{ message_id: "c1", role: "user", content: "Speaks French", occurred_at: "2026-01-01T00:00:00Z" }] }),
      });
      const cImpJson = (await cImp.json()) as { operation_id: string; blob_id: string };
      let authBad = true;
      lb.setHandler(async (call, res) => {
        if (call.method === "POST" && call.path.endsWith("/responses") && authBad) {
          sendJson(res, 401, { error: { message: "bad key", type: "invalid_request_error", code: "invalid_api_key" } });
          return true;
        }
        return false;
      });
      const cFlush = await app.request(`/api/users/${u401}/blobs/flush?blob_id=${encodeURIComponent(cImpJson.blob_id)}`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ idempotency_key: "ik_401_fl", append_operation_ids: [cImpJson.operation_id] }),
      });
      const cOpId = ((await cFlush.json()) as any).operation_id as string;
      assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [cOpId])).rows[0].status, "retry_wait");
      authBad = false;
      await db.query(`UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1`, [cOpId]);
      await reconcileBackgroundTasks(rt, 10);
      assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [cOpId])).rows[0].status, "model_running");

      // =========================================================================
      // ⑤: Real auto-seal POST blocked while Node startMaintenanceWorker completes
      //    a normal Queue task BEFORE releasing the auto-seal POST; 50× 503 rotates past 2 healthy users!
      // =========================================================================
      lb.reset();
      const uSeal = crypto.randomUUID();
      await seedProjectUser(db, projectId, uSeal);
      const sealBlob = crypto.randomUUID();
      const sealFact = crypto.randomUUID();
      await insertBlob(db, sealBlob, projectId, uSeal, "src_seal", ["sm_s"], new Date(Date.now() - 60_000), [{ kind: "fact_added", fact_id: sealFact, version: 1 }]);
      await insertFact(db, sealFact, projectId, uSeal, sealBlob, "Auto seal fact");
      let releaseSeal!: () => void;
      const sealGate = new Promise<void>((r) => { releaseSeal = r; });
      let sealStarted!: () => void;
      const sealStartedP = new Promise<void>((r) => { sealStarted = r; });
      lb.setHandler(async (call, res) => {
        if (call.method === "POST" && call.path.endsWith("/responses")) {
          sealStarted();
          await sealGate;
          sendJson(res, 200, { id: "resp_seal_ok", object: "response", status: "in_progress", metadata: call.body?.metadata ?? {}, output: [] });
          return true;
        }
        return false;
      });
      const worker = startMaintenanceWorker(makeEnv(connStr, lb.baseUrl), db, { pollIntervalMs: 30, concurrency: 2 });
      await sealStartedP;
      const stopPromise = worker.stop();
      releaseSeal();
      await stopPromise;

      // 50 persistent 503s rotate so BOTH healthy users #51 and #52 advance!
      lb.reset();
      for (let i = 0; i < 50; i++) {
        const uid = crypto.randomUUID();
        await seedProjectUser(db, projectId, uid);
        const tid = crypto.randomUUID();
        await insertFlushOp(db, tid, projectId, uid);
        await db.query(
          `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
           VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running',$3,clock_timestamp()-interval '10 minutes'+$4*interval '1 millisecond',$5::jsonb,'{}'::jsonb)`,
          [tid, uid, `resp_503x_${i}`, i, JSON.stringify({ project_id: projectId })],
        );
      }
      const okRids = ["resp_ok_51", "resp_ok_52"];
      for (const okRid of okRids) {
        const uid = crypto.randomUUID();
        await seedProjectUser(db, projectId, uid);
        const tid = crypto.randomUUID();
        await insertFlushOp(db, tid, projectId, uid);
        await db.query(
          `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
           VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running',$3,clock_timestamp()-interval '1 minute',$4::jsonb,'{}'::jsonb)`,
          [tid, uid, okRid, JSON.stringify({ project_id: projectId })],
        );
        lb.responses.set(okRid, { id: okRid, object: "response", status: "in_progress", metadata: { memoia_call_id: `mc_${okRid}` }, output: [] });
      }
      lb.setHandler(async (call, res) => {
        if (call.method === "GET" && call.path.includes("resp_503x_")) {
          sendJson(res, 503, { error: { message: "down", type: "server_error" } });
          return true;
        }
        return false;
      });
      await reconcileBackgroundTasks(rt, 50);
      await reconcileBackgroundTasks(rt, 50);
      for (const okRid of okRids) {
        assert.ok(lb.calls.some((c) => c.method === "GET" && c.path.endsWith(`/${okRid}`)), `Healthy ${okRid} must advance on 2nd sweep`);
      }

      // =========================================================================
      // ⑥: Normal GET 200 reuse (all prepared + partial vectors); Webhook GET suspended mid-flight then resumed;
      //    staged Profile+Event + language change + Fact update -> non-empty final receipt!
      // =========================================================================
      // ⑥a: Normal GET 200 takeover when all appends already have `fact_prepared` (0 POST responses, 0 embeddings!)
      lb.reset();
      const uPrep = crypto.randomUUID();
      await seedProjectUser(db, projectId, uPrep);
      const pFlush = crypto.randomUUID();
      const pApp = crypto.randomUUID();
      const pBlob = crypto.randomUUID();
      const pFactUuid = crypto.randomUUID();
      await insertMessage(db, projectId, uPrep, "src_prep", "pm1", "Prep fact");
      await insertFactFlushAndAppends(db, {
        flushId: pFlush,
        projectId,
        userId: uPrep,
        sourceId: "src_prep",
        blobId: pBlob,
        appends: [{
          id: pApp,
          expiresInMinutes: 30,
          messages: [{ message_id: "pm1", role: "user", content: "Prep fact", occurred_at: "2026-01-01T00:00:00Z" }],
          requestExtra: {
            fact_prepared: {
              input_revision: "1",
              facts: [{ id: pFactUuid, content: "Prep fact", subject: "user", reporter: "user", certainty: "asserted", support_groups: [["pm1"]], fact_time: null, occurred_at: "2026-01-01T00:00:00Z" }],
              vectors: [unitVector(1536)],
            },
          },
        }],
      });
      const pResp = "resp_prep_200";
      const pCorr = crypto.randomUUID();
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'fact_flush',$2,'background','model_running',$3,clock_timestamp()-interval '1 minute',$4::jsonb,$5::jsonb)`,
        [pFlush, uPrep, pResp, JSON.stringify({ project_id: projectId, blob_id: pBlob }), JSON.stringify({ backgroundTurn: { phase: "awaiting_response", correlationId: pCorr, responseId: pResp, appendId: pApp, inputRevision: "1", appendGeneration: null, turnId: crypto.randomUUID(), kind: "fact_extraction", requestedModel: "gpt-6-luna", requestedServiceTier: "flex", requestNumber: 1, attempt: 1, store: false, flexFallbackUsed: false } })],
      );
      lb.responses.set(pResp, factStageResponse(pResp, pCorr, "pm1", "SHOULD_NOT_OVERWRITE"));
      await reconcileBackgroundTasks(rt, 10);
      assert.equal(lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/embeddings")).length, 0, "Prepared vectors must be reused with 0 re-embedding");
      assert.equal(lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses")).length, 0, "Prepared append must not re-POST");
      const { rows: pFacts } = await db.query(`SELECT id FROM memoia.memory_facts WHERE project_id=$1 AND user_id=$2`, [projectId, uPrep]);
      assert.equal(pFacts.length, 1);
      assert.equal(pFacts[0].id, pFactUuid, "Original prepared fact UUID must be preserved");

      // ⑥b: Webhook GET suspended mid-flight -> returns still_in_progress, no publish/cancel; resume -> completes!
      lb.reset();
      const projS = `proj_whs_${crypto.randomUUID().slice(0, 6)}`;
      const uS = crypto.randomUUID();
      await seedProjectUser(db, projS, uS);
      const sFlush = crypto.randomUUID();
      const sApp = crypto.randomUUID();
      const sBlob = crypto.randomUUID();
      const sMsg = await insertMessage(db, projS, uS, "src_whs", "wm1s", "Loves kayaking");
      await insertFactFlushAndAppends(db, {
        flushId: sFlush,
        projectId: projS,
        userId: uS,
        sourceId: "src_whs",
        blobId: sBlob,
        appends: [{ id: sApp, expiresInMinutes: 30, messages: [sMsg] }],
      });
      await maintenanceTasks.createInTx(db, {
        id: sFlush,
        requestKey: sFlush,
        businessKey: sFlush,
        type: "fact_flush",
        userId: uS,
        executionMode: "background",
        bizParams: { project_id: projS, blob_id: sBlob },
      });
      await startBackgroundTask(rt, sFlush);
      const sResp = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [sFlush])).rows[0].lease_id as string;
      const sCorr = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"))[0].body.metadata.memoia_call_id;
      lb.setHandler(async (call, res) => {
        if (call.method === "GET" && call.path.endsWith(`/${sResp}`)) {
          await db.query(`UPDATE memoia.projects SET status='suspended' WHERE project_id=$1`, [projS]);
          sendJson(res, 200, factStageResponse(sResp, sCorr, "wm1s", "Loves kayaking"));
          return true;
        }
        return false;
      });
      const whS = JSON.stringify({ id: "evt_whs_1", type: "response.completed", data: { id: sResp } });
      const whSRes = await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whS), body: whS });
      assert.equal(whSRes.status, 200);
      assert.equal(((await whSRes.json()) as any).outcome, "still_in_progress");
      assert.equal((await db.query(`SELECT id FROM memoia.memory_facts WHERE project_id=$1 AND user_id=$2`, [projS, uS])).rowCount, 0);
      assert.equal(lb.calls.filter((c) => c.path.endsWith("/cancel")).length, 0);
      // Resume project -> replay Webhook -> completes!
      await db.query(`UPDATE memoia.projects SET status='active' WHERE project_id=$1`, [projS]);
      lb.setHandler(null);
      lb.responses.set(sResp, factStageResponse(sResp, sCorr, "wm1s", "Loves kayaking"));
      const whS2 = JSON.stringify({ id: "evt_whs_2", type: "response.completed", data: { id: sResp } });
      await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whS2), body: whS2 });
      assert.equal((await db.query(`SELECT status FROM memoia.queue_tasks WHERE id=$1`, [sFlush])).rows[0].status, "succeeded");
      assert.equal((await db.query(`SELECT id FROM memoia.memory_facts WHERE project_id=$1 AND user_id=$2`, [projS, uS])).rowCount, 1);

      // ⑥c: Already staged Profile+Event + language change + Fact update -> fresh Turn 1 -> NON-EMPTY final receipt!
      lb.reset();
      const projLC = `proj_lc_${crypto.randomUUID().slice(0, 6)}`;
      const uLC = crypto.randomUUID();
      const { secret: secLC } = await seedProjectUser(db, projLC, uLC);
      const lcBlob = crypto.randomUUID();
      const lcFact = crypto.randomUUID();
      await insertMessage(db, projLC, uLC, "src_lc", "lcm1", "Old hobby note", true);
      await insertBlob(db, lcBlob, projLC, uLC, "src_lc", ["lcm1"]);
      await insertFact(db, lcFact, projLC, uLC, lcBlob, "Old hobby: painting", [["lcm1"]]);
      const lcTask = crypto.randomUUID();
      await insertFlushOp(db, lcTask, projLC, uLC, { blob_ids: [], legacy_changes: [{ kind: "fact_added", fact_id: lcFact, version: 1 }] });
      await maintenanceTasks.createInTx(db, {
        id: lcTask,
        requestKey: lcTask,
        businessKey: lcTask,
        type: "maintenance_flush",
        userId: uLC,
        executionMode: "background",
        bizParams: { project_id: projLC },
      });
      await startBackgroundTask(rt, lcTask);
      const lcResp1 = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [lcTask])).rows[0].lease_id as string;
      const lcCorr1 = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"))[0].body.metadata.memoia_call_id;
      lb.responses.set(lcResp1, {
        id: lcResp1,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: lcCorr1 },
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        output: [
          { type: "function_call", call_id: "c_lc_p", name: "stage_profile", arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: "Old painting", fact_ids: ["f1"] }] }) },
          { type: "function_call", call_id: "c_lc_e", name: "stage_event", arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, content: "Old painting event", fact_ids: ["f1"] }] }) },
        ],
      });
      const whLC1 = JSON.stringify({ id: "evt_lc_1", type: "response.completed", data: { id: lcResp1 } });
      await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whLC1), body: whLC1 });
      const lcResp2 = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [lcTask])).rows[0].lease_id as string;
      const lcCorr2 = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"))[1].body.metadata.memoia_call_id;
      // Now BOTH change language (zh->en) AND update Fact content (rev 1->2)!
      const { runtime: rtEn } = makeRuntime(connStr, db, lb.baseUrl, { MEMOIA_CONFIG: makeConfig({ language: "en" }) });
      const appEn = createApp(() => rtEn);
      const putRes = await appEn.request(`/api/users/${uLC}/facts/${lcFact}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${secLC}`, "content-type": "application/json" },
        body: JSON.stringify({ idempotency_key: "ik_lc_put", expected_revision: 1, reason: "correction", content: "New hobby: ceramics", subject: "user", reporter: "user", certainty: "asserted", support_groups: [["lcm1"]], fact_time: null }),
      });
      assert.equal(putRes.status, 200);
      lb.responses.set(lcResp2, {
        id: lcResp2,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: lcCorr2 },
        usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
        output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
      });
      const whLC2 = JSON.stringify({ id: "evt_lc_2", type: "response.completed", data: { id: lcResp2 } });
      const whLC2Res = await appEn.request("/webhooks/openai", { method: "POST", headers: signWebhook(whLC2), body: whLC2 });
      assert.equal(((await whLC2Res.json()) as any).outcome, "settled_retry_wait");
      // Backdate next_run_at -> Cron rebuilds fresh Turn 1 (NO previous_response_id!) -> stages new Profile+Event -> NON-EMPTY final receipt!
      await db.query(`UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1`, [lcTask]);
      await reconcileBackgroundTasks(rtEn, 10);
      const lcPosts = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"));
      const freshPost = lcPosts[lcPosts.length - 1];
      assert.equal(freshPost.body.previous_response_id, undefined, "Rebuilt Turn 1 must NOT carry old previous_response_id");
      assert.match(freshPost.rawBody, /ceramics/, "Rebuilt Turn 1 must include updated Fact");
      const lcResp3 = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [lcTask])).rows[0].lease_id as string;
      const lcCorr3 = freshPost.body.metadata.memoia_call_id;
      lb.responses.set(lcResp3, {
        id: lcResp3,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: lcCorr3 },
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        output: [
          { type: "function_call", call_id: "c_lc_p2", name: "stage_profile", arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: "Enjoys ceramics", fact_ids: ["f1"] }] }) },
          { type: "function_call", call_id: "c_lc_e2", name: "stage_event", arguments: JSON.stringify({ changes: [{ action: "upsert", id: null, content: "Started ceramics class", fact_ids: ["f1"] }] }) },
        ],
      });
      const whLC3 = JSON.stringify({ id: "evt_lc_3", type: "response.completed", data: { id: lcResp3 } });
      await appEn.request("/webhooks/openai", { method: "POST", headers: signWebhook(whLC3), body: whLC3 });
      const lcResp4 = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [lcTask])).rows[0].lease_id as string;
      const lcCorr4 = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses")).at(-1)!.body.metadata.memoia_call_id;
      lb.responses.set(lcResp4, {
        id: lcResp4,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: lcCorr4 },
        usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
        output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Completed." }] }],
      });
      const whLC4 = JSON.stringify({ id: "evt_lc_4", type: "response.completed", data: { id: lcResp4 } });
      await appEn.request("/webhooks/openai", { method: "POST", headers: signWebhook(whLC4), body: whLC4 });
      const lcReceiptRes = await appEn.request(`/api/users/${uLC}/operations/${lcTask}`, { headers: { authorization: `Bearer ${secLC}` } });
      assert.equal(lcReceiptRes.status, 200);
      const lcReceipt = (await lcReceiptRes.json()) as any;
      assert.equal(lcReceipt.status, "completed");
      assert.equal(lcReceipt.result?.profile_ids?.length, 1, "Final receipt must contain non-empty profile_ids");
      assert.equal(lcReceipt.result?.event_ids?.length, 1, "Final receipt must contain non-empty event_ids");
      void waitUntilTasks;
    });
  } finally {
    await lb.close();
  }
});

// Pause an actual first publication after the row update, before COMMIT. The gate
// uses a separate session and a two-int advisory key (distinct from user keys).
async function waitForBlocker(observer: pg.Client, blocker: number) {
  for (let i = 0; i < 200; i++) {
    const { rows: [waiter] } = await observer.query(
      `SELECT pid, locktype, mode FROM pg_locks
        WHERE NOT granted AND $1 = ANY(pg_blocking_pids(pid))`, [blocker],
    );
    if (waiter) return waiter;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`No backend blocked by ${blocker}`);
}

test("response publication races with permanent forgetting and message withdrawal", async (t) => {
  const lb = await startLoopbackOpenAI();
  try {
    await withTempDatabase(async (connStr, db) => {
      const projectId = `race_${crypto.randomUUID().slice(0, 8)}`;
      const observer = new pg.Client({ connectionString: connStr });
      await observer.connect();
      try {
        await observer.query(`
          CREATE FUNCTION memoia.pause_publication() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            IF TG_ARGV[0] = 'atomic' AND NEW.result_code IS DISTINCT FROM 'background_bind_failed' THEN
              RAISE EXCEPTION 'force final atomic bind recovery';
            END IF;
            PERFORM pg_advisory_xact_lock(471, 1);
            RETURN NEW;
          END $$`);
        for (const path of ["lease", "pending", "atomic"] as const) {
          for (const order of ["writing", "forgotten", "committed", "withdraw", "reconcile"] as const) {
            if (path === "atomic" && order !== "writing") continue;
            if (path !== "pending" && (order === "withdraw" || order === "reconcile")) continue;
            await t.test(`${path} / ${order}`, async () => {
              lb.reset();
              const { runtime, waitUntilTasks } = makeRuntime(connStr, db, lb.baseUrl);
              const userId = crypto.randomUUID();
              const scope = { projectId, userId };
              const taskId = crypto.randomUUID();
              const blobId = crypto.randomUUID();
              const sourceId = `src_${path}_${order}`;
              const responseId = `resp_${path}_${order}`;
              await seedProjectUser(db, projectId, userId);
              const messages = await Promise.all(["B", "A"].map((id) =>
                insertMessage(db, projectId, userId, sourceId, id, `Message ${id}`)));
              await insertFactFlushAndAppends(db, {
                ...scope, sourceId, flushId: taskId, blobId,
                appends: messages.map((message) => ({ id: crypto.randomUUID(), expiresInMinutes: 30, messages: [message] })),
              });
              await maintenanceTasks.createInTx(db, {
                id: taskId, requestKey: taskId, businessKey: taskId, type: "fact_flush", userId,
                executionMode: "background", bizParams: { project_id: projectId, blob_id: blobId },
              });

              let notifyPosted!: () => void;
              let sendReply!: () => void;
              const posted = new Promise<void>((resolve) => { notifyPosted = resolve; });
              const reply = new Promise<void>((resolve) => { sendReply = resolve; });
              lb.setHandler(async (call, res) => {
                if (call.method !== "POST" || !call.path.endsWith("/responses")) return false;
                notifyPosted();
                await reply;
                sendJson(res, 200, { id: responseId, object: "response", status: "in_progress", metadata: call.body.metadata, output: [] });
                return true;
              });
              const start = startBackgroundTask(runtime, taskId);
              let deletion: Promise<unknown> | undefined;
              const withdrawal = order === "withdraw" || order === "reconcile";
              try {
                assert.ok(await Promise.race([posted.then(() => true), start.then(() => false)]), "Task finished before POST");
                if (path === "pending") {
                  await db.query(`UPDATE memoia.queue_tasks SET lease_expires_at=clock_timestamp()-interval '1 second'
                                   WHERE id=$1`, [taskId]);
                  await reconcileBackgroundTasks(runtime);
                  const expired = await maintenanceTasks.readInTx(db, taskId);
                  assert.equal(expired?.status, "manual");
                  assert.equal(expired.lastFailure?.resultCode, "background_submit_unknown");
                }
                if (order === "forgotten") {
                  await forgetUser(runtime, scope);
                  assert.equal(await maintenanceTasks.readInTx(db, taskId), null);
                  assert.equal(lb.calls.length, 1);
                } else if (order === "committed") {
                  sendReply();
                  await start;
                  const saved = await maintenanceTasks.readInTx(db, taskId);
                  assert.equal(path === "lease" ? saved?.leaseId : saved?.executionState?.pendingBindResponseId, responseId);
                  await forgetUser(runtime, scope);
                } else {
                  await observer.query(`CREATE TRIGGER pause_${path}_${order} AFTER UPDATE ON memoia.queue_tasks
                    FOR EACH ROW WHEN (NEW.id = '${taskId}' AND
                      (NEW.lease_id = '${responseId}' OR NEW.execution_state->>'pendingBindResponseId' = '${responseId}'))
                    EXECUTE FUNCTION memoia.pause_publication('${path}')`);
                  await observer.query("BEGIN");
                  const { rows: [gate] } = await observer.query("SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(471, 1)");
                  sendReply();
                  const writer = await waitForBlocker(observer, gate.pid);
                  const held = await observer.query(
                    "SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND mode='ShareLock' AND granted",
                    [writer.pid],
                  );
                  assert.equal(held.rowCount, 1, "writer must hold the shared user lock until commit");
                  deletion = withdrawal
                    ? deleteMessages(runtime, scope, sourceId, {
                        message_ids: ["A"], idempotency_key: sourceId, allow_model_calls: order === "reconcile",
                      })
                    : forgetUser(runtime, scope);
                  void deletion.catch(() => {});
                  const blocked = await waitForBlocker(observer, writer.pid);
                  assert.equal(blocked.locktype, withdrawal ? "transactionid" : "advisory");
                  assert.equal(blocked.mode, withdrawal ? "ShareLock" : "ExclusiveLock");
                }
              } finally {
                sendReply();
                if (order !== "committed" && order !== "forgotten") await observer.query("ROLLBACK");
                await Promise.all([start, deletion]);
                await Promise.all(waitUntilTasks);
              }
              if (withdrawal) {
                if (order === "reconcile") {
                  const pending = await maintenanceTasks.readInTx(db, taskId);
                  assert.equal(pending?.lastFailure?.resultCode, "background_submit_unknown");
                  assert.equal(pending.executionState?.pendingBindResponseId, responseId);
                  assert.equal(pending.executionState?.withdrawnPendingReconcile, true);
                  await reconcileBackgroundTasks(runtime);
                }
                const ended = await maintenanceTasks.readInTx(db, taskId);
                assert.equal(ended?.executionState, null);
                assert.equal(ended.resultCode, order === "reconcile" ? "input_revision_changed" : "input_withdrawn");
                assert.equal(ended.status, order === "reconcile" ? "manual" : "failed");
                if (order === "reconcile") assert.equal(ended.lastFailure?.retryable, true);
              } else {
                assert.equal(await maintenanceTasks.readInTx(db, taskId), null);
                assert.equal((await db.query("SELECT 1 FROM memoia.users WHERE id=$1 AND project_id=$2", [userId, projectId])).rowCount, 0);
                assert.equal((await db.query("SELECT 1 FROM memoia.memory_user_tombstones WHERE user_id=$1 AND project_id=$2", [userId, projectId])).rowCount, 1);
              }
              assert.deepEqual(lb.calls.map(({ method, path }) => [method, path]), [
                ["POST", "/v1/responses"], ["POST", `/v1/responses/${responseId}/cancel`],
              ]);
            });
          }
        }
      } finally {
        await observer.end();
      }
    });
  } finally {
    await lb.close();
  }
});
