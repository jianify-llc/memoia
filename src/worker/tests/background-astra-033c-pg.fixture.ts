/**
 * Targeted fault regression suite verifying every paragraph of
 * `413-memoia-astra-033c-final.md` on isolated PostgreSQL 17 with a REAL
 * loopback `node:http` OpenAI receiver, REAL `createApp` routes, REAL two-connection
 * PG barriers, REAL Cron reconciliation (`reconcileBackgroundTasks`), and REAL
 * Node `startMaintenanceWorker`.
 *
 * Uses synthetic data only; never touches external networks, real keys, or
 * acceptance resources.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import OpenAI from "openai";
import { Database } from "../src/db.js";
import { createApp } from "../src/http.js";
import { reconcileBackgroundTasks, startBackgroundTask } from "../src/background-runtime.js";
import { isNotFoundError, submitBackgroundTurn } from "../src/openai-background.js";
import { createLegatoBackgroundPort, maintenanceTasks } from "../src/maintenance-task.js";
import { createRuntime, type Runtime, type RuntimeEnv } from "../src/runtime.js";
import { startMaintenanceWorker } from "../src/maintenance-worker.js";
import { deleteMessages, purgeExpiredInputs } from "../src/facts.js";
import { MaintenanceContext } from "../src/maintenance.js";
import { References } from "../src/maintenance-agent.js";

const dbUrl = process.env.MEMOIA_TEST_DATABASE_URL!;
const TEST_SECRET_RAW = Buffer.from("memoia-033c-secret-32bytes-xxxxx").toString("base64");
const TEST_WEBHOOK_SECRET = `whsec_${TEST_SECRET_RAW}`;
const ROOT_TOKEN = "root-synthetic-033c-token";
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
  atMs: number;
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
    const call: RecordedCall = {
      method: req.method ?? "GET",
      path: url.pathname,
      body,
      rawBody,
      headers: req.headers,
      atMs: Date.now(),
    };
    calls.push(call);

    try {
      if (custom && (await custom(call, res))) return;
    } catch (err) {
      sendJson(res, 500, { error: { message: String(err) } });
      return;
    }

    if (call.method === "POST" && call.path.endsWith("/embeddings")) {
      const inputs = Array.isArray(body?.input) ? body.input : [String(body?.input ?? "")];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: inputs.map((_: unknown, index: number) => ({
            object: "embedding",
            index,
            embedding: unitVector(1536),
          })),
          model: "text-embedding-3-large",
          usage: { prompt_tokens: 4 * inputs.length, total_tokens: 4 * inputs.length },
        }),
      );
      return;
    }

    if (call.method === "POST" && call.path.endsWith("/responses")) {
      const id = `resp_lb_${++seq}`;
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
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(resp));
      return;
    }

    const cancelMatch = call.path.match(/\/responses\/([^/]+)\/cancel$/);
    if (call.method === "POST" && cancelMatch) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: cancelMatch[1], status: "cancelled" }));
      return;
    }

    const getMatch = call.path.match(/\/responses\/([^/]+)$/);
    if (call.method === "GET" && getMatch) {
      const id = getMatch[1];
      const found = responses.get(id);
      if (!found) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: `Response with id '${id}' not found`,
              type: "invalid_request_error",
              code: "response_not_found",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(found));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Route not found" } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  return {
    baseUrl,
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

async function withTempDatabase(fn: (connStr: string, db: Database) => Promise<void>) {
  const dbName = `memoia_033c_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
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
    OPENAI_API_KEY: "sk-synthetic-033c-test-key",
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

async function seedProjectUser(db: Database, projectId: string, userId: string, status = "active") {
  const billingId = crypto.randomUUID();
  const secret = `sk-${projectId}-${crypto.randomUUID().replace(/-/g, "")}`;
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

async function insertBlob(db: Database, id: string, projectId: string, userId: string, sourceId: string, messageIds: string[] = []) {
  await db.query(
    `INSERT INTO memoia.memory_sources(user_id, project_id, source_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
    [userId, projectId, sourceId],
  );
  await db.query(
    `INSERT INTO memoia.memory_blobs(id, project_id, user_id, status, source_id, message_ids, fact_changes)
     VALUES ($1,$2,$3,'active',$4,$5::jsonb,'[]'::jsonb)`,
    [id, projectId, userId, sourceId, JSON.stringify(messageIds)],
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
  await insertBlob(db, params.blobId, params.projectId, params.userId, params.sourceId, allMsgIds);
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
      const msgIds = (a.messages as any[]).map((m) => m.message_id);
      await insertBlob(db, appendBlobId, params.projectId, params.userId, params.sourceId, msgIds);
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

function captureStructuredLogs() {
  const lines: string[] = [];
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  const origWrite = process.stdout.write.bind(process.stdout);
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.info = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore() {
      console.log = origLog;
      console.info = origInfo;
      console.warn = origWarn;
      console.error = origError;
      void origWrite;
    },
  };
}

test("Astra 033c final review: loopback HTTP + dual-conn PG + real entrypoints", async () => {
  const lb = await startLoopbackOpenAI();
  try {
    await withTempDatabase(async (connStr, db) => {
      const projectId = `proj_${crypto.randomUUID().slice(0, 8)}`;
      const mainUser = crypto.randomUUID();
      const { secret: projectSecret } = await seedProjectUser(db, projectId, mainUser);
      const { runtime: rt, waitUntilTasks } = makeRuntime(connStr, db, lb.baseUrl);
      const app = createApp(() => rt);
      const authHeaders = {
        authorization: `Bearer ${projectSecret}`,
        "content-type": "application/json",
      };

      // --- 0. Tighten isNotFoundError (reject Project/Model not found) ---
      assert.equal(
        isNotFoundError(new OpenAI.NotFoundError(404, { message: "Project not found", type: "invalid_request_error" } as any, "project", new Headers())),
        false,
        "404 'Project not found' must NOT be treated as response_not_found",
      );
      assert.equal(
        isNotFoundError(new OpenAI.NotFoundError(404, { message: "Model not found", type: "invalid_request_error" } as any, "model", new Headers())),
        false,
        "404 'Model not found' must NOT be treated as response_not_found",
      );
      assert.equal(
        isNotFoundError(new OpenAI.NotFoundError(404, { message: "Response with id 'resp_1' not found", type: "invalid_request_error" } as any, "resp", new Headers())),
        true,
        "404 invalid_request_error with response not found must match",
      );

      // --- 1. Embedding 429/503 Retry-After backoff re-checks withdrawal/owner before 2nd physical send ---
      lb.reset();
      const uEmb = crypto.randomUUID();
      await seedProjectUser(db, projectId, uEmb);
      const embFlush = crypto.randomUUID();
      const embAppend = crypto.randomUUID();
      const embBlob = crypto.randomUUID();
      const embMsg = await insertMessage(db, projectId, uEmb, "src_emb", "em1", "SECRET_EMBED_TEXT_DO_NOT_RESEND");
      await insertFactFlushAndAppends(db, {
        flushId: embFlush,
        projectId,
        userId: uEmb,
        sourceId: "src_emb",
        blobId: embBlob,
        appends: [
          {
            id: embAppend,
            expiresInMinutes: 30,
            messages: [embMsg],
            requestExtra: {
              fact_review_candidate: {
                input_revision: "1",
                facts: [
                  {
                    id: crypto.randomUUID(),
                    content: "SECRET_EMBED_TEXT_DO_NOT_RESEND",
                    subject: "user",
                    reporter: "user",
                    certainty: "asserted",
                    support_groups: [["em1"]],
                    fact_time: null,
                    occurred_at: "2026-01-01T00:00:00Z",
                  },
                ],
              },
            },
          },
        ],
      });
      await maintenanceTasks.createInTx(db, {
        id: embFlush,
        requestKey: embFlush,
        businessKey: embFlush,
        type: "fact_flush",
        userId: uEmb,
        executionMode: "background",
        bizParams: { project_id: projectId, blob_id: embBlob },
      });
      let embAttempts = 0;
      lb.setHandler(async (call, res) => {
        if (call.method === "POST" && call.path.endsWith("/embeddings")) {
          embAttempts++;
          if (embAttempts === 1) {
            // Withdraw the message during Retry-After backoff via real deleteMessages!
            await deleteMessages(rt, { projectId, userId: uEmb }, "src_emb", {
              message_ids: ["em1"],
              idempotency_key: `del_emb_${crypto.randomUUID().slice(0, 8)}`,
              allow_model_calls: false,
            });
            sendJson(res, 503, { error: { message: "transient", type: "server_error" } }, { "retry-after": "1" });
            return true;
          }
        }
        return false;
      });
      await startBackgroundTask(rt, embFlush);
      assert.equal(embAttempts, 1, "2nd physical embedding attempt must NOT be sent after withdrawal during 503 Retry-After");

      // --- 2. Fact B reads Fact A (earlier TTL); A expires before B's prepared turn sends ---
      lb.reset();
      const uExpAB = crypto.randomUUID();
      await seedProjectUser(db, projectId, uExpAB);
      const abFlush = crypto.randomUUID();
      const appA = crypto.randomUUID();
      const appB = crypto.randomUUID();
      const abBlob = crypto.randomUUID();
      const msgA = await insertMessage(db, projectId, uExpAB, "src_ab", "ma1", "CONFIDENTIAL_EXPIRED_A_TEXT");
      const msgB = await insertMessage(db, projectId, uExpAB, "src_ab", "mb1", "ACTIVE_B_TEXT");
      await insertFactFlushAndAppends(db, {
        flushId: abFlush,
        projectId,
        userId: uExpAB,
        sourceId: "src_ab",
        blobId: abBlob,
        appends: [
          { id: appA, expiresInMinutes: -1, messages: [msgA] },
          { id: appB, expiresInMinutes: 30, messages: [msgB] },
        ],
      });
      await maintenanceTasks.createInTx(db, {
        id: abFlush,
        requestKey: abFlush,
        businessKey: abFlush,
        type: "fact_flush",
        userId: uExpAB,
        executionMode: "background",
        bizParams: { project_id: projectId, blob_id: abBlob },
        executionState: {
          factToolOutputs: [{ name: "read_messages", output: { messages: [msgA] } }],
          backgroundTurn: {
            phase: "prepared",
            turnId: crypto.randomUUID(),
            correlationId: crypto.randomUUID(),
            kind: "fact_extraction",
            requestedModel: "gpt-6-luna",
            requestedServiceTier: "flex",
            requestNumber: 2,
            attempt: 1,
            store: false,
            inputRevision: "1",
            appendId: appB,
            appendGeneration: null,
            flexFallbackUsed: false,
          },
        },
      });
      await db.query(
        `UPDATE memoia.queue_tasks SET status='running', run_attempts=1, lease_id='tmp_ab_1', started_at=clock_timestamp()-interval '2 minutes', lease_expires_at=clock_timestamp()-interval '1 minute', next_run_at=clock_timestamp()-interval '1 minute' WHERE id=$1`,
        [abFlush],
      );
      await reconcileBackgroundTasks(rt, 10);
      assert.equal(lb.calls.filter((c) => c.path.endsWith("/responses")).length, 0, "B's prepared turn must NOT send A's expired text");
      const { rows: [abRow] } = await db.query(`SELECT status, result_code FROM memoia.queue_tasks WHERE id=$1`, [abFlush]);
      assert.equal(abRow.status, "failed");
      assert.equal(abRow.result_code, "input_required");

      // --- 3. Real two-connection barrier: cross-page withdrawal between version SELECT and saveBackgroundCheckpointInTx ---
      lb.reset();
      const uRace = crypto.randomUUID();
      await seedProjectUser(db, projectId, uRace);
      const rBlob = crypto.randomUUID();
      await insertMessage(db, projectId, uRace, "src_race", "rm1", "RACE_MSG_A", true);
      await insertBlob(db, rBlob, projectId, uRace, "src_race", ["rm1"]);
      const rFactA = crypto.randomUUID();
      await insertFact(db, rFactA, projectId, uRace, rBlob, "SECRET_RACE_FACT_A", [["rm1"]]);
      const rTask = crypto.randomUUID();
      await insertFlushOp(db, rTask, projectId, uRace, {
        blob_ids: [],
        legacy_changes: [{ kind: "fact_added", fact_id: rFactA, version: 1 }],
      });
      await maintenanceTasks.createInTx(db, {
        id: rTask,
        requestKey: rTask,
        businessKey: rTask,
        type: "maintenance_flush",
        userId: uRace,
        executionMode: "background",
        bizParams: { project_id: projectId },
      });
      await startBackgroundTask(rt, rTask);
      const racePost = lb.calls.find((c) => c.method === "POST" && c.path.endsWith("/responses"));
      assert.ok(racePost);
      const raceResp1 = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [rTask])).rows[0].lease_id as string;
      const raceCorr1 = racePost.body.metadata.memoia_call_id;

      // Two-connection lock barrier: Conn A holds FOR UPDATE on memory_user_states after bumping version=2,
      // forcing the checkpoint save tx in handleTerminal (Conn B) to block on memory_user_states FOR SHARE
      // until Conn A commits withdrawal!
      const connA = new pg.Client({ connectionString: connStr });
      await connA.connect();
      await connA.query("BEGIN");
      await connA.query(`SELECT 1 FROM memoia.users WHERE id=$1 AND project_id=$2 FOR KEY SHARE`, [uRace, projectId]);
      await connA.query(`UPDATE memoia.memory_user_states SET version = version + 1 WHERE user_id=$1 AND project_id=$2`, [uRace, projectId]);
      await connA.query(`DELETE FROM memoia.memory_facts WHERE id=$1`, [rFactA]);

      lb.responses.set(raceResp1, {
        id: raceResp1,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: raceCorr1 },
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        output: [
          {
            type: "function_call",
            call_id: "call_race_read",
            name: "read_memory",
            arguments: JSON.stringify({ collection: "facts", ids: ["f1"], cursor: null, query: null, limit: 10 }),
          },
        ],
      });
      const whRace = JSON.stringify({ id: "evt_race_1", type: "response.completed", data: { id: raceResp1 } });
      const webhookPromise = app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whRace), body: whRace });
      // Give webhook time to hit the memory_user_states FOR SHARE lock behind Conn A.
      await new Promise((r) => setTimeout(r, 150));
      await connA.query("COMMIT");
      await connA.end();
      const whRaceRes = await webhookPromise;
      assert.equal(whRaceRes.status, 200);
      assert.equal(((await whRaceRes.json()) as any).outcome, "settled_retry_wait");
      const { rows: [rAfter] } = await db.query(`SELECT status, execution_state, fail_reasons FROM memoia.queue_tasks WHERE id=$1`, [rTask]);
      assert.equal(rAfter.status, "retry_wait");
      assert.deepEqual(rAfter.execution_state, {}, "Conflict must clear old checkpoint text and parent chain");
      assert.equal(rAfter.fail_reasons.at(-1)?.resultCode, "maintenance_read_conflict");
      assert.equal(lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses")).length, 1, "No Turn 2 sent with old parent chain");

      // --- 4. POST accepted & hanging while withdrawing another segment A -> manual(background_submit_unknown), correlationId retained, slow success attaches pendingBindResponseId ---
      lb.reset();
      const uHang = crypto.randomUUID();
      await seedProjectUser(db, projectId, uHang);
      const hangFlush = crypto.randomUUID();
      const hangAppA = crypto.randomUUID();
      const hangAppB = crypto.randomUUID();
      const hangBlob = crypto.randomUUID();
      const hMsgA = await insertMessage(db, projectId, uHang, "src_hang", "hmA", "HANG_SECRET_A");
      const hMsgB = await insertMessage(db, projectId, uHang, "src_hang", "hmB", "HANG_ACTIVE_B");
      await insertFactFlushAndAppends(db, {
        flushId: hangFlush,
        projectId,
        userId: uHang,
        sourceId: "src_hang",
        blobId: hangBlob,
        appends: [
          { id: hangAppB, expiresInMinutes: 30, messages: [hMsgB] },
          { id: hangAppA, expiresInMinutes: 30, messages: [hMsgA] },
        ],
      });
      await maintenanceTasks.createInTx(db, {
        id: hangFlush,
        requestKey: hangFlush,
        businessKey: hangFlush,
        type: "fact_flush",
        userId: uHang,
        executionMode: "background",
        bizParams: { project_id: projectId, blob_id: hangBlob },
      });
      let releaseHang!: () => void;
      const hangGate = new Promise<void>((resolve) => {
        releaseHang = resolve;
      });
      let hangStarted!: () => void;
      const hangStartedPromise = new Promise<void>((resolve) => {
        hangStarted = resolve;
      });
      let hangCorr = "";
      lb.setHandler(async (call, res) => {
        if (call.method === "POST" && call.path.endsWith("/responses")) {
          hangCorr = call.body?.metadata?.memoia_call_id;
          hangStarted();
          await hangGate;
          sendJson(res, 200, {
            id: "resp_slow_hang_b",
            object: "response",
            status: "in_progress",
            model: "gpt-6-luna",
            service_tier: "flex",
            metadata: { memoia_call_id: hangCorr },
            output: [],
          });
          return true;
        }
        return false;
      });
      const startHangPromise = startBackgroundTask(rt, hangFlush);
      await hangStartedPromise;
      // Withdraw segment A while B's POST is hanging in flight!
      try {
        await deleteMessages(rt, { projectId, userId: uHang }, "src_hang", {
          message_ids: ["hmA"],
          idempotency_key: `del_hang_${crypto.randomUUID().slice(0, 8)}`,
          allow_model_calls: true,
        });
      } catch (e) {
        releaseHang();
        await startHangPromise.catch(() => {});
        throw e;
      }
      const { rows: [hangMid] } = await db.query(`SELECT status, result_code, execution_state, lease_id FROM memoia.queue_tasks WHERE id=$1`, [hangFlush]);
      assert.equal(hangMid.status, "manual", "Unconfirmed submitting withdraw must park in manual");
      assert.equal(hangMid.result_code, "background_submit_unknown");
      assert.equal(hangMid.lease_id, null);
      assert.equal(hangMid.execution_state?.backgroundTurn?.correlationId, hangCorr, "correlationId must survive scrub for reconciliation");
      assert.equal(hangMid.execution_state?.withdrawnPendingReconcile, true);
      assert.equal(hangMid.execution_state?.factToolOutputs, undefined, "PII tool outputs must be scrubbed");

      // Release slow success -> must record pendingBindResponseId without granting write authority or resending!
      releaseHang();
      await startHangPromise;
      const { rows: [hangEnd] } = await db.query(`SELECT status, result_code, lease_id, execution_state FROM memoia.queue_tasks WHERE id=$1`, [hangFlush]);
      assert.equal(hangEnd.status, "manual", "Late slow success must NOT regain active status");
      assert.equal(hangEnd.lease_id, null, "Late slow success must NOT regain lease ownership");
      assert.equal(hangEnd.execution_state?.pendingBindResponseId, "resp_slow_hang_b", "Known response ID must be recorded by correlationId");
      assert.equal(lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses")).length, 1, "B must NEVER be resent with new correlationId");

      // --- 5. persistBindFailedAtomic (atomic single tx, never loses pendingBindResponseId) ---
      lb.reset();
      const uBind = crypto.randomUUID();
      await seedProjectUser(db, projectId, uBind);
      const bindTask = crypto.randomUUID();
      await insertFlushOp(db, bindTask, projectId, uBind);
      await maintenanceTasks.createInTx(db, {
        id: bindTask,
        requestKey: bindTask,
        businessKey: bindTask,
        type: "maintenance_flush",
        userId: uBind,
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
      const startedBind = await realPort.claimStart(bindTask, 60_000, bindTurn);
      assert.ok(startedBind);
      const bindClient = new OpenAI({ apiKey: "sk-fake", baseURL: lb.baseUrl });
      const failBindPort = {
        ...realPort,
        async awaitResponse() {
          throw new Error("simulated DB outage during bind");
        },
      };
      const bindOut = await submitBackgroundTurn({
        port: failBindPort,
        client: bindClient,
        taskId: bindTask,
        owner: startedBind.owner,
        executionState: startedBind.task.executionState,
        bindRetries: 0,
        buildRequest: () => ({ model: "gpt-6-luna", input: [] }),
      });
      assert.equal(bindOut.kind, "bind_failed");
      const persisted = await realPort.persistBindFailedAtomic!(bindTask, startedBind.owner, startedBind.task.executionState, bindOut.turn, bindOut.responseId);
      assert.ok(persisted);
      const { rows: [bRow] } = await db.query(`SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`, [bindTask]);
      assert.equal(bRow.status, "manual");
      assert.equal(bRow.result_code, "background_bind_failed");
      assert.equal(bRow.execution_state.pendingBindResponseId, bindOut.responseId);

      // --- 6. purgeExpiredInputs across queue & background + by-key / by-id public receipts ---
      lb.reset();
      const uPurge = crypto.randomUUID();
      await seedProjectUser(db, projectId, uPurge);
      const cases = [
        { name: "bg_pending", mode: "background" as const, status: "pending", leaseId: null, phase: null },
        { name: "bg_retry_wait", mode: "background" as const, status: "retry_wait", leaseId: null, phase: null },
        { name: "bg_manual", mode: "background" as const, status: "manual", leaseId: null, phase: null },
        { name: "q_pending", mode: "queue" as const, status: "pending", leaseId: null, phase: null },
        { name: "q_queued", mode: "queue" as const, status: "queued", leaseId: null, phase: null },
        { name: "bg_model_running", mode: "background" as const, status: "model_running", leaseId: "resp_prg_mr", phase: "awaiting_response" },
      ];
      const createdPurge: Array<{ name: string; flushId: string; key: string; mode: string; status: string }> = [];
      for (const tc of cases) {
        const fid = crypto.randomUUID();
        const aid = crypto.randomUUID();
        const bid = crypto.randomUUID();
        const key = `ik_${fid}`;
        await insertFactFlushAndAppends(db, {
          flushId: fid,
          projectId,
          userId: uPurge,
          sourceId: `src_${tc.name}`,
          blobId: bid,
          appends: [{ id: aid, expiresInMinutes: -1, messages: [{ message_id: "pm1", role: "user", content: "PURGE_SECRET" }] }],
        });
        await db.query(
          `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, lease_expires_at, next_run_at, biz_params, execution_state)
           VALUES ($1::uuid,$1::text,$1::text,'fact_flush',$2,$3,$4,$5,$6,clock_timestamp()+interval '1 hour',$7::jsonb,$8::jsonb)`,
          [
            fid,
            uPurge,
            tc.mode,
            tc.status,
            tc.leaseId,
            null,
            JSON.stringify({ project_id: projectId, blob_id: bid }),
            JSON.stringify({
              factToolOutputs: [{ name: "read_messages", output: "PURGE_SECRET" }],
              ...(tc.phase ? { backgroundTurn: { phase: tc.phase, correlationId: `corr_${tc.name}`, store: false, turnId: crypto.randomUUID(), kind: "fact_extraction", requestedModel: "gpt-6-luna", requestedServiceTier: "flex", requestNumber: 1, attempt: 1, flexFallbackUsed: false } } : {}),
            }),
          ],
        );
        createdPurge.push({ name: tc.name, flushId: fid, key, mode: tc.mode, status: tc.status });
      }
      await purgeExpiredInputs(rt);
      for (const tc of createdPurge) {
        const { rows: [pt] } = await db.query(`SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`, [tc.flushId]);
        if (tc.status === "model_running") {
          assert.equal(pt.execution_state?.inputExpired, true, `${tc.name} must preserve inputExpired marker`);
          assert.equal(pt.execution_state?.factToolOutputs, undefined, `${tc.name} must scrub PII`);
          assert.equal(pt.execution_state?.backgroundTurn?.correlationId, `corr_${tc.name}`, `${tc.name} must preserve correlationId`);
        } else {
          assert.equal(pt.status, "failed", `${tc.name} must settle to failed`);
          assert.equal(pt.result_code, "input_required", `${tc.name} must set input_required`);
          assert.equal(pt.execution_state, null, `${tc.name} must wipe execution_state`);
          const byId = await app.request(`/api/users/${uPurge}/operations/${tc.flushId}`, { headers: authHeaders });
          assert.equal(byId.status, 200);
          const idBody = (await byId.json()) as any;
          assert.equal(idBody.error?.code, "input_required", `${tc.name} by-id receipt must project input_required`);
          const byKey = await app.request(`/api/users/${uPurge}/operations/by-key?idempotency_key=${encodeURIComponent(tc.key)}`, { headers: authHeaders });
          assert.equal(byKey.status, 200);
          const keyBody = (await byKey.json()) as any;
          assert.equal(keyBody.error?.code, "input_required", `${tc.name} by-key receipt must project input_required`);
        }
      }

      // --- 7. Mid-flight project suspension (during task A slow GET in Cron) ---
      lb.reset();
      const projA = `proj_ma_${crypto.randomUUID().slice(0, 6)}`;
      const projB = `proj_mb_${crypto.randomUUID().slice(0, 6)}`;
      const uA = crypto.randomUUID();
      const uB = crypto.randomUUID();
      await seedProjectUser(db, projA, uA);
      await seedProjectUser(db, projB, uB);
      const tA = crypto.randomUUID();
      const tB = crypto.randomUUID();
      await insertFlushOp(db, tA, projA, uA);
      await insertFlushOp(db, tB, projB, uB);
      const respA = `resp_ma_${crypto.randomUUID().slice(0, 6)}`;
      const respB = `resp_mb_${crypto.randomUUID().slice(0, 6)}`;
      const corrA = crypto.randomUUID();
      const corrB = crypto.randomUUID();
      for (const [tid, uid, pid, rid, corr] of [
        [tA, uA, projA, respA, corrA],
        [tB, uB, projB, respB, corrB],
      ]) {
        await db.query(
          `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
           VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running',$3,clock_timestamp()-interval '2 minutes',$4::jsonb,$5::jsonb)`,
          [tid, uid, rid, JSON.stringify({ project_id: pid }), JSON.stringify({ backgroundTurn: { phase: "awaiting_response", correlationId: corr, responseId: rid, turnId: crypto.randomUUID(), kind: "agent_loop", requestedModel: "gpt-6-luna", requestedServiceTier: "flex", requestNumber: 1, attempt: 1, store: true, flexFallbackUsed: false } })],
        );
      }
      let suspendedB = false;
      lb.setHandler(async (call, res) => {
        if (call.method === "GET" && call.path.endsWith(`/${respA}`)) {
          suspendedB = true;
          await db.query(`UPDATE memoia.projects SET status='suspended' WHERE project_id=$1`, [projB]);
          sendJson(res, 200, { id: respA, object: "response", status: "in_progress", metadata: { memoia_call_id: corrA }, output: [] });
          return true;
        }
        return false;
      });
      await reconcileBackgroundTasks(rt, 10);
      assert.equal(suspendedB, true);
      assert.equal(lb.calls.filter((c) => c.path.endsWith(`/${respB}`)).length, 0, "Project B suspended mid-Cron must NOT be retrieved");

      // --- 8. Mid-flight language config change discards old checkpoint, bills once, restarts Turn 1 ---
      lb.reset();
      const projCfg = `proj_cfg_${crypto.randomUUID().slice(0, 6)}`;
      const uCfg = crypto.randomUUID();
      await seedProjectUser(db, projCfg, uCfg);
      const cfgBlob = crypto.randomUUID();
      await insertBlob(db, cfgBlob, projCfg, uCfg, "src_cfg");
      const cfgFact = crypto.randomUUID();
      await insertFact(db, cfgFact, projCfg, uCfg, cfgBlob, "Likes chess");
      const cfgTask = crypto.randomUUID();
      await insertFlushOp(db, cfgTask, projCfg, uCfg, {
        blob_ids: [],
        legacy_changes: [{ kind: "fact_added", fact_id: cfgFact, version: 1 }],
      });
      await maintenanceTasks.createInTx(db, {
        id: cfgTask,
        requestKey: cfgTask,
        businessKey: cfgTask,
        type: "maintenance_flush",
        userId: uCfg,
        executionMode: "background",
        bizParams: { project_id: projCfg },
      });
      await startBackgroundTask(rt, cfgTask);
      const cfgResp1 = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [cfgTask])).rows[0].lease_id as string;
      const cfgCorr1 = lb.calls.find((c) => c.method === "POST" && c.path.endsWith("/responses"))!.body.metadata.memoia_call_id;
      // Now change language from zh -> en before Webhook delivers Turn 1 completion!
      const { runtime: rtEn } = makeRuntime(connStr, db, lb.baseUrl, { MEMOIA_CONFIG: makeConfig({ language: "en" }) });
      const appEn = createApp(() => rtEn);
      lb.responses.set(cfgResp1, {
        id: cfgResp1,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: cfgCorr1 },
        usage: { input_tokens: 33, output_tokens: 7, total_tokens: 40 },
        output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Done." }] }],
      });
      const whCfg = JSON.stringify({ id: "evt_cfg_1", type: "response.completed", data: { id: cfgResp1 } });
      const whCfgRes = await appEn.request("/webhooks/openai", { method: "POST", headers: signWebhook(whCfg), body: whCfg });
      assert.equal(whCfgRes.status, 200);
      assert.equal(((await whCfgRes.json()) as any).outcome, "settled_retry_wait", "Config change must invalidate checkpoint instead of empty succeeded");
      const { rows: [cfgAfter] } = await db.query(`SELECT status, fail_reasons FROM memoia.queue_tasks WHERE id=$1`, [cfgTask]);
      assert.equal(cfgAfter.status, "retry_wait");
      assert.equal(cfgAfter.fail_reasons.at(-1)?.resultCode, "maintenance_read_conflict");
      const { rows: cfgUsage } = await db.query(`SELECT count(*)::int AS cnt FROM memoia.usage_events WHERE project_id=$1`, [projCfg]);
      assert.equal(cfgUsage[0].cnt, 1, "Discarded old response must still be billed once");

      // --- 9. Sync error usage failure parks manual(background_usage_unrecorded) without rotating correlationId ---
      lb.reset();
      const uUsage = crypto.randomUUID();
      await seedProjectUser(db, projectId, uUsage);
      const uTask = crypto.randomUUID();
      await insertFlushOp(db, uUsage, projectId, uUsage).catch(() => {});
      await insertFlushOp(db, uTask, projectId, uUsage);
      await maintenanceTasks.createInTx(db, {
        id: uTask,
        requestKey: uTask,
        businessKey: uTask,
        type: "maintenance_flush",
        userId: uUsage,
        executionMode: "background",
        bizParams: { project_id: projectId },
      });
      const uPort = createLegatoBackgroundPort(db);
      const uCorr = crypto.randomUUID();
      const uStart = await uPort.claimStart(uTask, 60_000, {
        phase: "prepared",
        turnId: crypto.randomUUID(),
        correlationId: uCorr,
        kind: "agent_loop",
        requestedModel: "gpt-6-luna",
        requestedServiceTier: "flex",
        requestNumber: 1,
        attempt: 1,
        store: true,
        flexFallbackUsed: false,
      });
      assert.ok(uStart);
      lb.setHandler(async (call, res) => {
        if (call.method === "POST" && call.path.endsWith("/responses")) {
          sendJson(res, 429, { error: { message: "rate limit", type: "rate_limit_error" }, usage: { input_tokens: 15, output_tokens: 0, total_tokens: 15 } });
          return true;
        }
        return false;
      });
      const uOut = await submitBackgroundTurn({
        port: uPort,
        client: new OpenAI({ apiKey: "sk-fake", baseURL: lb.baseUrl }),
        taskId: uTask,
        owner: uStart.owner,
        executionState: uStart.task.executionState,
        onSyncErrorUsage: async () => {
          throw new Error("simulated usage DB outage");
        },
        buildRequest: () => ({ model: "gpt-6-luna", input: [] }),
      });
      assert.equal(uOut.kind, "sync_usage_unrecorded");
      const { rows: [uRow] } = await db.query(`SELECT status, result_code, execution_state FROM memoia.queue_tasks WHERE id=$1`, [uTask]);
      assert.equal(uRow.status, "manual");
      assert.equal(uRow.result_code, "background_usage_unrecorded");
      assert.equal(uRow.execution_state?.pendingSyncErrorUsage?.correlationId, uCorr);
      assert.equal(lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses")).length, 1, "Must NOT silently fall back and rotate correlationId when sync usage write fails");

      // --- 10. Maintenance bad ref (`f999`) after Turn 1 staged e1 fails instead of publishing e1 ---
      lb.reset();
      const uBadRef = crypto.randomUUID();
      await seedProjectUser(db, projectId, uBadRef);
      const brBlob = crypto.randomUUID();
      await insertBlob(db, brBlob, projectId, uBadRef, "src_br");
      const brFact = crypto.randomUUID();
      await insertFact(db, brFact, projectId, uBadRef, brBlob, "Visited Kyoto");
      const brTask = crypto.randomUUID();
      await insertFlushOp(db, brTask, projectId, uBadRef, {
        blob_ids: [],
        legacy_changes: [{ kind: "fact_added", fact_id: brFact, version: 1 }],
      });
      await maintenanceTasks.createInTx(db, {
        id: brTask,
        requestKey: brTask,
        businessKey: brTask,
        type: "maintenance_flush",
        userId: uBadRef,
        executionMode: "background",
        bizParams: { project_id: projectId },
      });
      await startBackgroundTask(rt, brTask);
      const brResp1 = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [brTask])).rows[0].lease_id as string;
      const brCorr1 = lb.calls.find((c) => c.method === "POST" && c.path.endsWith("/responses"))!.body.metadata.memoia_call_id;
      lb.responses.set(brResp1, {
        id: brResp1,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: brCorr1 },
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        output: [
          {
            type: "function_call",
            call_id: "call_ok_e1",
            name: "stage_event",
            arguments: JSON.stringify({
              changes: [{ action: "upsert", id: null, content: "Trip to Kyoto", fact_ids: ["f1"] }],
            }),
          },
        ],
      });
      const whBr1 = JSON.stringify({ id: "evt_br1", type: "response.completed", data: { id: brResp1 } });
      await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whBr1), body: whBr1 });
      const brResp2 = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [brTask])).rows[0].lease_id as string;
      const brCorr2 = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"))[1].body.metadata.memoia_call_id;
      lb.responses.set(brResp2, {
        id: brResp2,
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        metadata: { memoia_call_id: brCorr2 },
        usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
        output: [
          {
            type: "function_call",
            call_id: "call_bad_f999",
            name: "stage_event",
            arguments: JSON.stringify({
              changes: [{ action: "upsert", id: null, content: "Bogus", fact_ids: ["f999"] }],
            }),
          },
        ],
      });
      const whBr2 = JSON.stringify({ id: "evt_br2", type: "response.completed", data: { id: brResp2 } });
      await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whBr2), body: whBr2 });
      const { rows: [brFinal] } = await db.query(`SELECT status, fail_reasons FROM memoia.queue_tasks WHERE id=$1`, [brTask]);
      assert.equal(brFinal.status, "failed", "Bad ref must terminate task as failed instead of publishing Turn 1 e1");
      assert.equal(brFinal.fail_reasons.at(-1)?.resultCode, "maintenance_reference_invalid");
      const { rows: brEvents } = await db.query(`SELECT id FROM memoia.user_events WHERE project_id=$1 AND user_id=$2`, [projectId, uBadRef]);
      assert.equal(brEvents.length, 0, "Stale Turn 1 event e1 must NOT be published");

      // --- 11. Fact 4x consecutive no-tool invalid_model_output terminates cleanly ---
      lb.reset();
      const uNoTool = crypto.randomUUID();
      await seedProjectUser(db, projectId, uNoTool);
      const ntFlush = crypto.randomUUID();
      const ntApp = crypto.randomUUID();
      const ntBlob = crypto.randomUUID();
      const ntMsg = await insertMessage(db, projectId, uNoTool, "src_nt", "nm1", "User drinks oolong tea");
      await insertFactFlushAndAppends(db, {
        flushId: ntFlush,
        projectId,
        userId: uNoTool,
        sourceId: "src_nt",
        blobId: ntBlob,
        appends: [{ id: ntApp, expiresInMinutes: 30, messages: [ntMsg] }],
      });
      await maintenanceTasks.createInTx(db, {
        id: ntFlush,
        requestKey: ntFlush,
        businessKey: ntFlush,
        type: "fact_flush",
        userId: uNoTool,
        executionMode: "background",
        bizParams: { project_id: projectId, blob_id: ntBlob },
      });
      for (let i = 0; i < 4; i++) {
        if (i === 0) await startBackgroundTask(rt, ntFlush);
        else {
          await db.query(`UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 second' WHERE id=$1`, [ntFlush]);
          await reconcileBackgroundTasks(rt, 10);
        }
        const ntResp = (await db.query(`SELECT lease_id FROM memoia.queue_tasks WHERE id=$1`, [ntFlush])).rows[0].lease_id as string;
        const posts = lb.calls.filter((c) => c.method === "POST" && c.path.endsWith("/responses"));
        const ntCorr = posts[posts.length - 1].body.metadata.memoia_call_id;
        lb.responses.set(ntResp, {
          id: ntResp,
          object: "response",
          status: "completed",
          model: "gpt-6-luna",
          service_tier: "flex",
          metadata: { memoia_call_id: ntCorr },
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "no tool" }] }],
        });
        const whNt = JSON.stringify({ id: `evt_nt_${i}`, type: "response.completed", data: { id: ntResp } });
        await app.request("/webhooks/openai", { method: "POST", headers: signWebhook(whNt), body: whNt });
      }
      const { rows: [ntRow] } = await db.query(`SELECT status, fail_reasons FROM memoia.queue_tasks WHERE id=$1`, [ntFlush]);
      assert.equal(ntRow.status, "failed", "Fact must stop retrying after 4 consecutive no-tool invalid_model_output");
      assert.equal(ntRow.fail_reasons.at(-1)?.resultCode, "invalid_model_output");
      assert.equal(ntRow.fail_reasons.at(-1)?.retryable, false);

      // --- 12. Controlled provider.call logs on create/retrieve/cancel (no responseId/body/secret) ---
      lb.reset();
      const cap = captureStructuredLogs();
      try {
        const uLog = crypto.randomUUID();
        await seedProjectUser(db, projectId, uLog);
        const logTask = crypto.randomUUID();
        await insertFlushOp(db, logTask, projectId, uLog);
        await maintenanceTasks.createInTx(db, {
          id: logTask,
          requestKey: logTask,
          businessKey: logTask,
          type: "maintenance_flush",
          userId: uLog,
          executionMode: "background",
          bizParams: { project_id: projectId },
        });
        const logPort = createLegatoBackgroundPort(db);
        const logCorr = crypto.randomUUID();
        const logStart = await logPort.claimStart(logTask, 60_000, {
          phase: "prepared",
          turnId: crypto.randomUUID(),
          correlationId: logCorr,
          kind: "agent_loop",
          requestedModel: "gpt-6-luna",
          requestedServiceTier: "flex",
          requestNumber: 1,
          attempt: 1,
          store: true,
          flexFallbackUsed: false,
        });
        const logOut = await submitBackgroundTurn({
          port: logPort,
          client: new OpenAI({ apiKey: "sk-fake", baseURL: lb.baseUrl }),
          taskId: logTask,
          owner: logStart!.owner,
          executionState: logStart!.task.executionState,
          buildRequest: () => ({ model: "gpt-6-luna", input: [{ role: "user", content: "SUPER_SECRET_BODY_VALUE" }] }),
        });
        assert.equal(logOut.kind, "submitted");
        const secretRespId = logOut.responseId;
        lb.responses.set(secretRespId, {
          id: secretRespId,
          object: "response",
          status: "in_progress",
          metadata: { memoia_call_id: logCorr },
          output: [],
        });
        await db.query(`UPDATE memoia.queue_tasks SET next_run_at = clock_timestamp() - interval '1 minute' WHERE id=$1`, [logTask]);
        await reconcileBackgroundTasks(rt, 10);
        // Trigger cancel log via forget/deleteMessages
        const uLogW = crypto.randomUUID();
        await seedProjectUser(db, projectId, uLogW);
        await insertMessage(db, projectId, uLogW, "src_lw", "lm1", "SECRET_CANCEL_TEXT", true);
        const lwBlob = crypto.randomUUID();
        await insertBlob(db, lwBlob, projectId, uLogW, "src_lw", ["lm1"]);
        const lwFact = crypto.randomUUID();
        await insertFact(db, lwFact, projectId, uLogW, lwBlob, "cancel me", [["lm1"]]);
        const lwTask = crypto.randomUUID();
        await insertFlushOp(db, lwTask, projectId, uLogW);
        await db.query(
          `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
           VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running',$3,clock_timestamp()+interval '5 minutes',$4::jsonb,$5::jsonb)`,
          [lwTask, uLogW, "resp_secret_cancel_xyz", JSON.stringify({ project_id: projectId }), JSON.stringify({ maintenance: { refs: { facts: [lwFact], profiles: [], events: [] } } })],
        );
        await deleteMessages(rt, { projectId, userId: uLogW }, "src_lw", {
          message_ids: ["lm1"],
          idempotency_key: `del_lw_${crypto.randomUUID().slice(0, 8)}`,
          allow_model_calls: false,
        });
        await Promise.all(waitUntilTasks);
        const providerLogs = cap.lines
          .filter((l) => l.includes('"provider.call"'))
          .map((l) => JSON.parse(l));
        assert.ok(providerLogs.some((p) => p.operation === "responses.create"), "Must emit provider.call for create");
        assert.ok(providerLogs.some((p) => p.operation === "responses.retrieve"), "Must emit provider.call for retrieve");
        assert.ok(providerLogs.some((p) => p.operation === "responses.cancel"), "Must emit provider.call for cancel");
        for (const p of providerLogs) {
          assert.ok(p.provider_call_id, "Must include random provider_call_id");
          assert.ok(p.route_template, "Must include route_template");
          assert.equal(typeof p.duration_ms, "number");
          const raw = JSON.stringify(p);
          assert.ok(!raw.includes(secretRespId), "provider.call log must NOT expose responseId");
          assert.ok(!raw.includes("resp_secret_cancel_xyz"), "provider.call log must NOT expose cancel responseId");
          assert.ok(!raw.includes("SUPER_SECRET_BODY_VALUE"), "provider.call log must NOT expose body");
          assert.ok(!raw.includes("sk-synthetic"), "provider.call log must NOT expose API key");
        }
      } finally {
        cap.restore();
      }

      // --- 13. 50 persistent GET 503s rotate (deferCheck) behind healthy user ---
      lb.reset();
      const errIds: string[] = [];
      for (let i = 0; i < 50; i++) {
        const uid = crypto.randomUUID();
        await seedProjectUser(db, projectId, uid);
        const tid = crypto.randomUUID();
        const rid = `resp_503_${i}`;
        errIds.push(rid);
        await insertFlushOp(db, tid, projectId, uid);
        await db.query(
          `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
           VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running',$3,clock_timestamp()-interval '10 minutes'+$4*interval '1 millisecond',$5::jsonb,'{}'::jsonb)`,
          [tid, uid, rid, i, JSON.stringify({ project_id: projectId })],
        );
      }
      const okUid = crypto.randomUUID();
      await seedProjectUser(db, projectId, okUid);
      const okTid = crypto.randomUUID();
      const okRid = "resp_healthy_51";
      await insertFlushOp(db, okTid, projectId, okUid);
      await db.query(
        `INSERT INTO memoia.queue_tasks(id, request_key, business_key, type, user_id, execution_mode, status, lease_id, next_run_at, biz_params, execution_state)
         VALUES ($1::uuid,$1::text,$1::text,'maintenance_flush',$2,'background','model_running',$3,clock_timestamp()-interval '1 minute',$4::jsonb,'{}'::jsonb)`,
        [okTid, okUid, okRid, JSON.stringify({ project_id: projectId })],
      );
      lb.responses.set(okRid, { id: okRid, object: "response", status: "in_progress", metadata: { memoia_call_id: "mc_ok" }, output: [] });
      lb.setHandler(async (call, res) => {
        if (call.method === "GET" && call.path.includes("resp_503_")) {
          sendJson(res, 503, { error: { message: "down", type: "server_error" } });
          return true;
        }
        return false;
      });
      await reconcileBackgroundTasks(rt, 50);
      await reconcileBackgroundTasks(rt, 50);
      assert.ok(
        lb.calls.some((c) => c.method === "GET" && c.path.endsWith(`/${okRid}`)),
        "Healthy task #51 must be reached on 2nd sweep after 50 persistent 503s deferred via deferCheck",
      );

      // --- 14. Node worker stop() waits cleanly when auto-seal background start runs asynchronously ---
      const worker = startMaintenanceWorker(makeEnv(connStr, lb.baseUrl), db, { pollIntervalMs: 30, concurrency: 1 });
      await new Promise((r) => setTimeout(r, 80));
      await worker.stop();
    });
  } finally {
    await lb.close();
  }
});
