import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import OpenAI from "openai";
import {
  BACKGROUND_MAX_LEASE_MS,
  BACKGROUND_SHORT_RETENTION_CHECK_MS,
  CORRELATION_METADATA_KEY,
  MAX_HANDLED_WEBHOOK_IDS,
  canFallbackFromFlexToStandard,
  computeBackgroundCheckAt,
  decideMissingResponseRecovery,
  decideSubmitPhaseAction,
  extractHandledWebhookIds,
  handleBackgroundWebhook,
  hasHandledWebhookId,
  isValidResponseId,
  normalizeWebhookId,
  preserveHandledWebhookIds,
  reconcileBackgroundTask,
  submitBackgroundTurn,
  verifyOpenAIWebhook,
  verifyResponseOwnership,
  withHandledWebhookId,
  withTurnState,
  type BackgroundOwner,
  type BackgroundTaskPort,
  type BackgroundTaskSnapshot,
  type BackgroundTurnState,
} from "../src/openai-background.js";
import { createLegatoBackgroundPort } from "../src/maintenance-task.js";
import { handleDefaultBackgroundWebhook } from "../src/background-runtime.js";
import {
  buildFactBackgroundRequest,
  createInitialFactTurn,
  handleFactTerminalResponse,
} from "../src/fact-background.js";
import {
  buildMaintenanceBackgroundRequest,
  createInitialMaintenanceTurn,
  handleMaintenanceTerminalResponse,
} from "../src/maintenance-background.js";
import { createCloudflareRuntime } from "../src/cloudflare-runtime.js";
import { createApp } from "../src/http.js";
import { createRuntime, type Runtime } from "../src/runtime.js";
import { progress } from "../src/maintenance.js";
import { References } from "../src/maintenance-agent.js";
import { recordUsageOnce, type ModelConfig } from "../src/models.js";

const TEST_SECRET_RAW = Buffer.from("memoia-synthetic-webhook-secret-32b").toString("base64");
const TEST_WEBHOOK_SECRET = `whsec_${TEST_SECRET_RAW}`;

function signWebhook(body: string, opts?: { secret?: string; timestamp?: number; webhookId?: string }) {
  const secretRaw = (opts?.secret ?? TEST_WEBHOOK_SECRET).replace(/^whsec_/, "");
  const timestamp = String(opts?.timestamp ?? Math.floor(Date.now() / 1000));
  const webhookId = opts?.webhookId ?? `msg_${crypto.randomUUID().replace(/-/g, "")}`;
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

function fixtureConfig(): ModelConfig {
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

function mockDbForUsage() {
  const seen = new Set<string>();
  const usageRows: unknown[] = [];
  let counters = 0;
  let debits = 0;
  const query = async (sql: string, values?: unknown[]) => {
    if (sql.includes("INSERT INTO memoia.usage_events")) {
      const id = String(values?.[4]);
      if (seen.has(id)) return { rows: [], rowCount: 0 };
      seen.add(id);
      usageRows.push({ id, usage: values?.[3] });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO memoia.usage_counters")) {
      counters++;
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE memoia.billings")) {
      debits++;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  return {
    seen,
    usageRows,
    get counters() { return counters; },
    get debits() { return debits; },
    db: {
      query,
      transaction: async <T>(fn: (tx: { query: typeof query }) => Promise<T>) => fn({ query }),
      close: async () => {},
    },
  };
}

function memoryPort(initial: BackgroundTaskSnapshot): BackgroundTaskPort & {
  task: BackgroundTaskSnapshot;
  failures: Array<{ code: string; retryable: boolean; manual?: boolean }>;
  cancels: string[];
  projectActive: boolean;
  userForgotten: boolean;
} {
  let task: BackgroundTaskSnapshot = { ...initial };
  const failures: Array<{ code: string; retryable: boolean; manual?: boolean }> = [];
  const cancels: string[] = [];
  const port = {
    get task() { return task; },
    set task(v) { task = v; },
    failures,
    cancels,
    projectActive: true,
    userForgotten: false,
    async readTask(id: string) { return id === task.id ? { ...task } : null; },
    async claimStart(id: string, leaseMs: number, initialTurn: BackgroundTurnState) {
      if (id !== task.id || !["pending", "retry_wait"].includes(task.status)) return null;
      const leaseId = crypto.randomUUID();
      task = {
        ...task,
        status: "running",
        leaseId,
        leaseExpiresAt: new Date(Date.now() + leaseMs),
        runAttempts: task.runAttempts + 1,
        executionState: withTurnState(task.executionState, initialTurn),
      };
      return { task: { ...task }, owner: { leaseId, runAttempt: task.runAttempts } };
    },
    async reclaimExpiredStart(id: string, oldOwner: BackgroundOwner, leaseMs: number) {
      if (
        id !== task.id ||
        task.status !== "running" ||
        task.leaseId !== oldOwner.leaseId ||
        task.runAttempts !== oldOwner.runAttempt ||
        isValidResponseId(task.leaseId) ||
        !task.leaseExpiresAt ||
        task.leaseExpiresAt.getTime() > Date.now()
      ) return null;
      task = {
        ...task,
        runAttempts: task.runAttempts + 1,
        leaseExpiresAt: new Date(Date.now() + leaseMs),
      };
      return { task: { ...task }, owner: { leaseId: task.leaseId!, runAttempt: task.runAttempts } };
    },
    async markSubmitting(id: string, owner: BackgroundOwner, _prev: Record<string, unknown> | null, nextTurn: BackgroundTurnState) {
      if (
        id !== task.id ||
        task.status !== "running" ||
        task.leaseId !== owner.leaseId ||
        task.runAttempts !== owner.runAttempt ||
        !task.leaseExpiresAt ||
        task.leaseExpiresAt.getTime() <= Date.now()
      ) return null;
      const curPhase = (task.executionState?.backgroundTurn as BackgroundTurnState | undefined)?.phase;
      if (curPhase !== "prepared") return null;
      task = { ...task, executionState: withTurnState(task.executionState, nextTurn) };
      return { ...task };
    },
    async awaitResponse(
      id: string,
      owner: BackgroundOwner,
      params: { responseId: string; nextRunAt: Date; executionState?: { previous: Record<string, unknown> | null; next: Record<string, unknown> } },
    ) {
      if (
        id !== task.id ||
        task.status !== "running" ||
        task.leaseId !== owner.leaseId ||
        task.runAttempts !== owner.runAttempt
      ) return null;
      task = {
        ...task,
        status: "model_running",
        leaseId: params.responseId,
        leaseExpiresAt: null,
        nextRunAt: params.nextRunAt,
        executionState: params.executionState ? params.executionState.next : task.executionState,
      };
      return { ...task };
    },
    async claimResponse(id: string, responseId: string, leaseMs: number, options?: { webhookId?: string | null }) {
      if (id !== task.id || task.leaseId !== responseId) return null;
      const webhookId =
        typeof options?.webhookId === "string" && options.webhookId.trim()
          ? options.webhookId.trim()
          : null;
      if (webhookId && hasHandledWebhookId(task.executionState, webhookId)) {
        return { duplicate: true as const };
      }
      const expiredRunning =
        task.status === "running" &&
        task.leaseExpiresAt !== null &&
        task.leaseExpiresAt.getTime() <= Date.now();
      if (task.status !== "model_running" && !expiredRunning) return null;
      task = {
        ...task,
        status: "running",
        leaseExpiresAt: new Date(Date.now() + leaseMs),
        runAttempts: task.runAttempts + 1,
        executionState: webhookId
          ? withHandledWebhookId(task.executionState, webhookId)
          : task.executionState,
      };
      return { task: { ...task }, owner: { leaseId: responseId, runAttempt: task.runAttempts } };
    },
    async assertOwned(id: string, owner: BackgroundOwner) {
      return (
        id === task.id &&
        task.status === "running" &&
        task.leaseId === owner.leaseId &&
        task.runAttempts === owner.runAttempt &&
        task.leaseExpiresAt !== null &&
        task.leaseExpiresAt.getTime() > Date.now()
      );
    },
    async saveCheckpoint(id: string, owner: BackgroundOwner, _prev: Record<string, unknown> | null, next: Record<string, unknown>) {
      if (!(await port.assertOwned(id, owner))) return null;
      task = { ...task, executionState: next };
      return { ...task };
    },
    async complete(id: string, owner: BackgroundOwner, completion: { resultCode: string; result?: Record<string, unknown> | null; executionState?: Record<string, unknown> | null }) {
      if (!(await port.assertOwned(id, owner))) return null;
      task = {
        ...task,
        status: "succeeded",
        leaseId: null,
        leaseExpiresAt: null,
        executionState: completion.executionState ?? null,
      };
      return { ...task };
    },
    async fail(id: string, owner: BackgroundOwner, failure: { code: string; retryable: boolean; manual?: boolean }) {
      if (!(await port.assertOwned(id, owner))) return null;
      failures.push(failure);
      task = {
        ...task,
        status: failure.manual ? "manual" : failure.retryable ? "retry_wait" : "failed",
        leaseId: null,
        leaseExpiresAt: null,
      };
      return { ...task };
    },
    async cancel(id: string, _code: string) {
      if (id !== task.id) return null;
      cancels.push(id);
      task = { ...task, status: "failed", leaseId: null, leaseExpiresAt: null, executionState: null };
      return { ...task };
    },
    async lookupByResponseId(responseId: string) {
      if (task.leaseId !== responseId) return null;
      return {
        task: { ...task },
        operationProjectId: task.projectId,
        operationUserId: task.userId,
        projectActive: port.projectActive,
        userForgotten: port.userForgotten,
      };
    },
  };
  return port;
}

test("isValidResponseId accepts only strict single-segment OpenAI response IDs", () => {
  assert.equal(isValidResponseId("resp_abc123_XYZ-9"), true);
  assert.equal(isValidResponseId("resp_"), false);
  assert.equal(isValidResponseId("resp_a/cancel"), false);
  assert.equal(isValidResponseId("resp_a/../b"), false);
  assert.equal(isValidResponseId("resp_a?x=1"), false);
  assert.equal(isValidResponseId("550e8400-e29b-41d4-a716-446655440000"), false);
  assert.equal(isValidResponseId(""), false);
});

test("verifyOpenAIWebhook enforces raw body signature, 300s tolerance, and fail-closed secret", async () => {
  const payload = JSON.stringify({
    id: "evt_1",
    object: "event",
    created_at: Math.floor(Date.now() / 1000),
    type: "response.completed",
    data: { id: "resp_valid_1" },
  });

  await assert.rejects(
    verifyOpenAIWebhook(payload, signWebhook(payload), undefined),
    (err: { code?: string; status?: number }) => err.code === "webhook_secret_missing" && err.status === 503,
  );

  const ok = await verifyOpenAIWebhook(payload, signWebhook(payload), TEST_WEBHOOK_SECRET);
  assert.equal(ok.kind, "accepted");
  if (ok.kind === "accepted") assert.equal(ok.event.responseId, "resp_valid_1");

  // Tampered raw body (even whitespace change) fails verification.
  await assert.rejects(
    verifyOpenAIWebhook(payload + " ", signWebhook(payload), TEST_WEBHOOK_SECRET),
    (err: { code?: string; status?: number }) => err.code === "webhook_signature_invalid" && err.status === 401,
  );

  // Wrong secret fails verification.
  const wrongSecret = `whsec_${Buffer.from("another-secret-bytes-32-bytes-xx").toString("base64")}`;
  await assert.rejects(
    verifyOpenAIWebhook(payload, signWebhook(payload, { secret: wrongSecret }), TEST_WEBHOOK_SECRET),
    (err: { code?: string; status?: number }) => err.code === "webhook_signature_invalid" && err.status === 401,
  );

  // Expired timestamp (>300s) and future timestamp (>300s) both fail.
  const nowSec = Math.floor(Date.now() / 1000);
  await assert.rejects(
    verifyOpenAIWebhook(payload, signWebhook(payload, { timestamp: nowSec - 301 }), TEST_WEBHOOK_SECRET),
    (err: { code?: string }) => err.code === "webhook_signature_invalid",
  );
  await assert.rejects(
    verifyOpenAIWebhook(payload, signWebhook(payload, { timestamp: nowSec + 301 }), TEST_WEBHOOK_SECRET),
    (err: { code?: string }) => err.code === "webhook_signature_invalid",
  );

  // Non-terminal event ignored cleanly.
  const ignoredBody = JSON.stringify({ id: "evt_2", type: "batch.completed", created_at: nowSec, data: { id: "batch_1" } });
  const ignored = await verifyOpenAIWebhook(ignoredBody, signWebhook(ignoredBody), TEST_WEBHOOK_SECRET);
  assert.deepEqual(ignored, { kind: "ignored", eventType: "batch.completed" });

  // Invalid response ID rejected.
  const badIdBody = JSON.stringify({ id: "evt_3", type: "response.completed", created_at: nowSec, data: { id: "../bad" } });
  await assert.rejects(
    verifyOpenAIWebhook(badIdBody, signWebhook(badIdBody), TEST_WEBHOOK_SECRET),
    (err: { code?: string; status?: number }) => err.code === "webhook_payload_invalid" && err.status === 400,
  );
});

test("POST /webhooks/openai is outside /api/* auth and missing secret does not affect /api/*", async () => {
  const app = createApp((env, signal) =>
    createRuntime({ ...env, DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused" }, signal),
  );
  const env = { OPENAI_API_KEY: "unused", ACCESS_TOKEN: "root-secret" };

  // Missing webhook secret fails closed with 503.
  const missing = await app.request("http://memoia.example/webhooks/openai", {
    method: "POST",
    body: "{}",
  }, env);
  assert.equal(missing.status, 503);

  // Ordinary /api/* still works normally without OPENAI_WEBHOOK_SECRET.
  const api = await app.request("http://memoia.example/api/project/identity", {
    headers: { Authorization: "Bearer root-secret" },
  }, env);
  assert.equal(api.status, 200);
  assert.deepEqual(await api.json(), { project_id: "__root__" });

  // With secret set, invalid signature returns 401; valid signature invokes the
  // default background handler instead of returning the old background_webhook_unavailable stub.
  const envWithSecret = { ...env, OPENAI_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET };
  const badSig = await app.request("http://memoia.example/webhooks/openai", {
    method: "POST",
    body: JSON.stringify({ id: "e1", type: "response.completed", created_at: Math.floor(Date.now() / 1000), data: { id: "resp_1" } }),
    headers: { "webhook-id": "m1", "webhook-timestamp": String(Math.floor(Date.now() / 1000)), "webhook-signature": "v1,invalid" },
  }, envWithSecret);
  assert.equal(badSig.status, 401);

  const validBody = JSON.stringify({ id: "e2", type: "response.completed", created_at: Math.floor(Date.now() / 1000), data: { id: "resp_ok_1" } });
  const wired = await app.request("http://memoia.example/webhooks/openai", {
    method: "POST",
    body: validBody,
    headers: signWebhook(validBody),
  }, envWithSecret);
  const wiredBody = await wired.json() as { code?: string };
  assert.notEqual(wiredBody.code, "background_webhook_unavailable");
});

test("recordUsageOnce tracks ADMIN_URL unsent and sent-unconfirmed fault windows with deterministic X-Request-ID", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1) Invalid ADMIN_URL -> fails before fetch -> unsent (requestSent=false).
    const unsentDb = mockDbForUsage();
    const unsent = await recordUsageOnce(
      {
        db: unsentDb.db as never,
        env: { OPENAI_API_KEY: "unused", ADMIN_URL: "not-a-valid-url", ADMIN_TOKEN: "tok" },
        deadline: Date.now() + 60_000,
      },
      "p1",
      "resp_unsent_1",
      { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      "fact_extraction",
      { model: "gpt-6.1-terra", userId: crypto.randomUUID() },
    );
    assert.equal(unsent.recorded, true);
    assert.equal(unsent.externalDebit.outcome, "unsent");
    assert.equal(unsent.externalDebit.requestSent, false);
    assert.equal(unsent.externalDebit.requestId, unsent.eventId);

    // 2) Upstream receives request and drops connection -> unconfirmed (requestSent=true),
    // deterministic X-Request-ID === eventId, and replay does NOT blind-resend PUT.
    const unconfirmedDb = mockDbForUsage();
    const seenHeaders: string[] = [];
    globalThis.fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push(headers.get("X-Request-ID") ?? "");
      throw new TypeError("socket hang up after server debit");
    };
    const userId = crypto.randomUUID();
    const rt: Runtime = {
      db: unconfirmedDb.db as never,
      env: { OPENAI_API_KEY: "unused", ADMIN_URL: "https://admin.example.invalid", ADMIN_TOKEN: "tok" },
      deadline: Date.now() + 60_000,
    };
    const first = await recordUsageOnce(
      rt,
      "p1",
      "resp_unconf_1",
      { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
      "agent_loop",
      { model: "gpt-6-luna", userId },
    );
    const replay = await recordUsageOnce(
      rt,
      "p1",
      "resp_unconf_1",
      { input_tokens: 20, output_tokens: 10, total_tokens: 30 },
      "agent_loop",
      { model: "gpt-6-luna", userId },
    );
    assert.equal(first.recorded, true);
    assert.equal(first.externalDebit.outcome, "unconfirmed");
    assert.equal(first.externalDebit.requestSent, true);
    assert.deepEqual(seenHeaders, [first.eventId]);
    assert.equal(replay.recorded, false);
    assert.equal(replay.externalDebit.outcome, "not_applicable");
    assert.equal(seenHeaders.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Cloudflare Relay allows exact GET/cancel for a single valid response ID only", async () => {
  const seen: string[] = [];
  const runtime = createCloudflareRuntime({
    OPENAI_API_KEY: "unused",
    OPENAI_BASE_URL: "https://api.openai.com/v1",
    OPENAI_TRANSPORT: "vpc",
    HYPERDRIVE: { connectionString: "postgres://unused:unused@127.0.0.1:1/unused" },
    OPENAI_RELAY: {
      fetch: async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input);
        seen.push(`${req.method} ${new URL(req.url).pathname}`);
        return Response.json({ id: "resp_ok_1" });
      },
    } as never,
  });

  assert.ok(runtime.modelFetch);
  await runtime.modelFetch!("https://api.openai.com/v1/responses", { method: "POST", body: "{}" });
  await runtime.modelFetch!("https://api.openai.com/v1/embeddings", { method: "POST", body: "{}" });
  await runtime.modelFetch!("https://api.openai.com/v1/responses/resp_abc123", { method: "GET" });
  await runtime.modelFetch!("https://api.openai.com/v1/responses/resp_abc123/cancel", { method: "POST" });
  assert.deepEqual(seen, [
    "POST /v1/responses",
    "POST /v1/embeddings",
    "GET /v1/responses/resp_abc123",
    "POST /v1/responses/resp_abc123/cancel",
  ]);

  // Reject disallowed methods, invalid IDs, extra segments, and traversal.
  for (const [method, url] of [
    ["DELETE", "https://api.openai.com/v1/responses/resp_abc123"],
    ["GET", "https://api.openai.com/v1/responses"],
    ["GET", "https://api.openai.com/v1/responses/not_a_resp_id"],
    ["GET", "https://api.openai.com/v1/responses/resp_abc123/cancel"],
    ["POST", "https://api.openai.com/v1/responses/resp_abc123/extra"],
    ["GET", "https://api.openai.com/v1/responses/resp_abc123/items"],
    ["POST", "https://api.openai.com/v1/responses/../embeddings"],
  ] as const) {
    await assert.rejects(
      runtime.modelFetch!(url, { method }),
      (err: { code?: string }) => err.code === "model_configuration_rejected",
      `Expected reject for ${method} ${url}`,
    );
  }
});

test("validly signed but mismatched response metadata is rejected and never billed", async () => {
  const turn = createInitialFactTurn({
    config: fixtureConfig(),
    appendId: crypto.randomUUID(),
    inputRevision: "1",
    appendGeneration: "1",
  });
  const port = memoryPort({
    id: crypto.randomUUID(),
    type: "fact_flush",
    userId: crypto.randomUUID(),
    projectId: "proj_a",
    executionMode: "background",
    status: "model_running",
    runAttempts: 1,
    failureCount: 0,
    leaseId: "resp_shared_99",
    leaseExpiresAt: null,
    nextRunAt: computeBackgroundCheckAt(false),
    executionState: withTurnState(null, { ...turn, phase: "awaiting_response", responseId: "resp_shared_99" }),
  });

  let billed = false;
  const body = JSON.stringify({
    id: "evt_mismatch",
    type: "response.completed",
    created_at: Math.floor(Date.now() / 1000),
    data: { id: "resp_shared_99" },
  });

  const result = await handleBackgroundWebhook({
    port,
    client: {
      responses: {
        retrieve: async () => ({
          id: "resp_shared_99",
          status: "completed",
          metadata: { [CORRELATION_METADATA_KEY]: "00000000-0000-0000-0000-wrongcallid" },
          output: [],
        }),
        cancel: async () => ({}),
      } as never,
    },
    rawBody: body,
    headers: signWebhook(body),
    webhookSecret: TEST_WEBHOOK_SECRET,
    onTerminalResponse: async () => { billed = true; },
    onMissingResponse: async () => "manual_review",
  });

  assert.equal(result.outcome, "rejected_mismatch");
  assert.equal(billed, false);
  assert.equal(port.task.status, "manual");
  assert.equal(port.failures[0]?.code, "background_response_mismatch");
  assert.equal(verifyResponseOwnership({ id: "resp_shared_99", metadata: { memoia_call_id: turn.correlationId } }, { responseId: "resp_shared_99", correlationId: turn.correlationId }), true);
});

test("prepared takeover race sends only once; submitting crash and missing phase never auto-resend", async () => {
  const baseTurn = createInitialFactTurn({
    config: fixtureConfig(),
    appendId: crypto.randomUUID(),
    inputRevision: "0",
    appendGeneration: "1",
  });
  const port = memoryPort({
    id: crypto.randomUUID(),
    type: "fact_flush",
    userId: crypto.randomUUID(),
    projectId: "proj_1",
    executionMode: "background",
    status: "pending",
    runAttempts: 0,
    failureCount: 0,
    leaseId: null,
    leaseExpiresAt: null,
    nextRunAt: new Date(),
    executionState: null,
  });

  const start = await port.claimStart(port.task.id, 60_000, baseTurn);
  assert.ok(start);
  let sends = 0;
  const fakeClient = {
    responses: {
      create: async (body: { metadata?: Record<string, string>; store?: boolean; background?: boolean }) => {
        sends++;
        assert.equal(body.background, true);
        assert.equal(body.store, true);
        assert.equal(body.metadata?.[CORRELATION_METADATA_KEY], baseTurn.correlationId);
        return { id: "resp_created_1", status: "queued" };
      },
      retrieve: async () => { throw new Error("unexpected"); },
      cancel: async () => ({}),
    } as never,
  };

  const [r1, r2] = await Promise.all([
    submitBackgroundTurn({
      port,
      client: fakeClient,
      taskId: port.task.id,
      owner: start.owner,
      executionState: start.task.executionState,
      buildRequest: () => ({ model: "gpt-6.1-terra", input: [] }),
    }),
    submitBackgroundTurn({
      port,
      client: fakeClient,
      taskId: port.task.id,
      owner: start.owner,
      executionState: start.task.executionState,
      buildRequest: () => ({ model: "gpt-6.1-terra", input: [] }),
    }),
  ]);
  assert.equal(sends, 1);
  assert.equal([r1, r2].filter((r) => r.kind === "submitted").length, 1);
  assert.equal([r1, r2].filter((r) => r.kind === "already_in_flight").length, 1);

  // Submitting crash (expired temporary lease) -> reclaimExpiredStart -> zero auto-resend!
  assert.equal(decideSubmitPhaseAction({ ...baseTurn, phase: "submitting" }), "reconcile_unknown");
  assert.equal(decideSubmitPhaseAction(null), "reconcile_unknown");

  // Legacy pre-upgrade prepared checkpoint with store:false MUST normalize to store:true on new physical submit.
  const legacyFactTurn = { ...baseTurn, store: false, turnId: crypto.randomUUID(), correlationId: crypto.randomUUID() };
  const legacyPort = memoryPort({
    id: crypto.randomUUID(),
    type: "fact_flush",
    userId: crypto.randomUUID(),
    projectId: "proj_legacy_ckpt",
    executionMode: "background",
    status: "pending",
    runAttempts: 0,
    failureCount: 0,
    leaseId: null,
    leaseExpiresAt: null,
    nextRunAt: new Date(),
    executionState: null,
  });
  const legacyStart = await legacyPort.claimStart(legacyPort.task.id, 60_000, legacyFactTurn);
  assert.ok(legacyStart);
  let legacyStoreSent: boolean | undefined;
  let legacyPrevId: unknown = "unset";
  const legacyClient = {
    responses: {
      create: async (body: { store?: boolean; previous_response_id?: string }) => {
        legacyStoreSent = body.store;
        legacyPrevId = body.previous_response_id;
        return { id: "resp_legacy_norm_1", status: "queued" };
      },
      retrieve: async () => { throw new Error("unexpected"); },
      cancel: async () => ({}),
    } as never,
  };
  const legacyRes = await submitBackgroundTurn({
    port: legacyPort,
    client: legacyClient,
    taskId: legacyPort.task.id,
    owner: legacyStart.owner,
    executionState: legacyStart.task.executionState,
    buildRequest: (t) => ({ model: "gpt-6.1-terra", input: [], store: t.store }),
  });
  assert.equal(legacyRes.kind, "submitted");
  assert.equal(legacyStoreSent, true, "Old prepared fact_extraction checkpoint with store:false must submit store:true");
  assert.equal(legacyPrevId, undefined, "Fact Background must still omit previous_response_id");
  const tempLease = crypto.randomUUID();
  port.task = {
    id: crypto.randomUUID(),
    type: "fact_flush",
    userId: crypto.randomUUID(),
    projectId: "proj_1",
    executionMode: "background",
    status: "running",
    runAttempts: 1,
    failureCount: 0,
    leaseId: tempLease,
    leaseExpiresAt: new Date(Date.now() - 10_000),
    nextRunAt: new Date(),
    executionState: withTurnState(null, { ...baseTurn, phase: "submitting" }),
  };
  let resent = 0;
  const reclaimed = await reconcileBackgroundTask({
    port,
    client: fakeClient,
    task: port.task,
    leaseMs: BACKGROUND_MAX_LEASE_MS,
    expectedTenant: { projectId: "proj_1", userId: port.task.userId, projectActive: true, userForgotten: false },
    onPreparedOwner: async () => { resent++; },
    onTerminalResponse: async () => {},
    onMissingResponse: async () => "manual_review",
  });
  assert.equal(resent, 0);
  assert.equal(reclaimed.outcome, "manual_review");
  assert.equal(port.failures.at(-1)?.code, "background_submit_unknown");
  // Temporary leaseId cannot be claimed as a Response ID!
  assert.equal(await port.claimResponse(port.task.id, tempLease, 60_000), null);
});

test("unknown submit network error never resends; bind failure retries binding same responseId", async () => {
  const turn = createInitialFactTurn({
    config: fixtureConfig(),
    appendId: crypto.randomUUID(),
    inputRevision: "0",
    appendGeneration: "1",
  });
  const port = memoryPort({
    id: crypto.randomUUID(),
    type: "fact_flush",
    userId: crypto.randomUUID(),
    projectId: "proj_1",
    executionMode: "background",
    status: "pending",
    runAttempts: 0,
    failureCount: 0,
    leaseId: null,
    leaseExpiresAt: null,
    nextRunAt: new Date(),
    executionState: null,
  });
  const start = (await port.claimStart(port.task.id, 60_000, turn))!;

  let calls = 0;
  const unknown = await submitBackgroundTurn({
    port,
    client: {
      responses: {
        create: async () => {
          calls++;
          throw new OpenAI.APIConnectionTimeoutError({ message: "timeout" });
        },
      } as never,
    },
    taskId: port.task.id,
    owner: start.owner,
    executionState: start.task.executionState,
    buildRequest: () => ({ model: "gpt-6.1-terra", input: [] }),
  });
  assert.equal(calls, 1);
  assert.equal(unknown.kind, "unknown_submit");
  assert.equal(port.task.status, "manual");

  // Bind DB failure retries binding the SAME responseId without re-calling create.
  const port2 = memoryPort({
    ...port.task,
    id: crypto.randomUUID(),
    status: "pending",
    runAttempts: 0,
    leaseId: null,
    leaseExpiresAt: null,
    executionState: null,
  });
  const origAwait = port2.awaitResponse.bind(port2);
  let awaitAttempts = 0;
  port2.awaitResponse = async (...args) => {
    awaitAttempts++;
    if (awaitAttempts === 1) throw new Error("transient DB error");
    return origAwait(...args);
  };
  const start2 = (await port2.claimStart(port2.task.id, 60_000, turn))!;
  let createCount = 0;
  const bound = await submitBackgroundTurn({
    port: port2,
    client: {
      responses: {
        create: async () => {
          createCount++;
          return { id: "resp_bind_retry", status: "queued" };
        },
      } as never,
    },
    taskId: port2.task.id,
    owner: start2.owner,
    executionState: start2.task.executionState,
    buildRequest: () => ({ model: "gpt-6.1-terra", input: [] }),
  });
  assert.equal(createCount, 1);
  assert.equal(awaitAttempts, 2);
  assert.equal(bound.kind, "submitted");
  assert.equal(port2.task.leaseId, "resp_bind_retry");
  assert.equal(port2.task.status, "model_running");
});

test("Flex -> Standard parity covers sync and async failures while blocking quota, auth, and unknown errors", () => {
  const err429NoRetry = new OpenAI.APIError(
    429,
    { error: { code: "rate_limit_exceeded", message: "busy" } },
    "busy",
    new Headers({ "x-should-retry": "false" }),
  );
  const d1 = canFallbackFromFlexToStandard("flex", { source: "sync_error", error: err429NoRetry, requestSent: true, timedOut: false });
  assert.equal(d1.fallback, true);
  assert.equal(d1.skipSameTierRetry, true);

  const quotaErr = new OpenAI.APIError(429, { code: "insufficient_quota", message: "quota" }, "quota", new Headers());
  assert.equal(canFallbackFromFlexToStandard("flex", { source: "sync_error", error: quotaErr, requestSent: true, timedOut: false }).fallback, false);

  const authErr = new OpenAI.APIError(401, { code: "invalid_api_key", message: "auth" }, "auth", new Headers());
  assert.equal(canFallbackFromFlexToStandard("flex", { source: "sync_error", error: authErr, requestSent: true, timedOut: false }).fallback, false);

  const asyncTransient = canFallbackFromFlexToStandard("flex", {
    source: "async_response",
    response: { status: "failed", output: [], error: { code: "server_error", message: "boom" } } as never,
  });
  assert.equal(asyncTransient.fallback, true);

  // Already used fallback, non-empty output, or unknown status must NOT fall back.
  assert.equal(
    canFallbackFromFlexToStandard(
      "flex",
      { source: "async_response", response: { status: "failed", output: [], error: { code: "server_error", message: "boom" } } as never },
      { flexFallbackUsed: true },
    ).fallback,
    false,
  );
  assert.equal(
    canFallbackFromFlexToStandard("flex", {
      source: "async_response",
      response: { status: "failed", output: [{ type: "message" }], error: { code: "server_error", message: "boom" } } as never,
    }).fallback,
    false,
  );
  assert.equal(
    canFallbackFromFlexToStandard("flex", {
      source: "async_response",
      response: { status: "incomplete", output: [], error: null } as never,
    }).fallback,
    false,
  );
});

test("404 missing response recovery checks persisted progress, expiry, revision, and budget", () => {
  assert.equal(decideMissingResponseRecovery({ alreadyPersisted: true, policyRetryable: false, failureCount: 9, failureLimit: 4, inputExpired: true, revisionMatches: false, safeToReplay: false }), "already_completed");
  assert.equal(decideMissingResponseRecovery({ alreadyPersisted: false, policyRetryable: true, failureCount: 0, failureLimit: 4, inputExpired: true, revisionMatches: true, safeToReplay: true }), "input_expired");
  assert.equal(decideMissingResponseRecovery({ alreadyPersisted: false, policyRetryable: true, failureCount: 0, failureLimit: 4, inputExpired: false, revisionMatches: false, safeToReplay: true }), "manual_review");
  assert.equal(decideMissingResponseRecovery({ alreadyPersisted: false, policyRetryable: true, failureCount: 3, failureLimit: 4, inputExpired: false, revisionMatches: true, safeToReplay: true }), "manual_review");
  assert.equal(decideMissingResponseRecovery({ alreadyPersisted: false, policyRetryable: true, failureCount: 1, failureLimit: 4, inputExpired: false, revisionMatches: true, safeToReplay: true }), "retry_turn");

  // Short-retention check interval is earlier than OpenAI's ~10 min store:false temp window.
  const now = Date.now();
  assert.equal(computeBackgroundCheckAt(false, now).getTime() - now, BACKGROUND_SHORT_RETENTION_CHECK_MS);
  assert.ok(BACKGROUND_SHORT_RETENTION_CHECK_MS < 10 * 60_000);
});

test("Fact Background adapter keeps store:true without previous_response_id, executes tools, fences stale revisions, and deduplicates billing", async () => {
  const config = fixtureConfig();
  const mockDb = mockDbForUsage();
  const runtime: Runtime = {
    db: mockDb.db as never,
    env: { OPENAI_API_KEY: "unused" },
    deadline: Date.now() + 60_000,
  };
  const turn = createInitialFactTurn({
    config,
    appendId: crypto.randomUUID(),
    inputRevision: "2",
    appendGeneration: "5",
  });
  const req = buildFactBackgroundRequest({
    runtime,
    config,
    turn,
    messages: [{ message_id: "m1", role: "user", content: "I like tea.", occurred_at: "2026-12-20T01:00:00Z" }],
    draft: null,
  });
  assert.equal(req.store, true);
  assert.equal(req.background, true);
  assert.equal(req.previous_response_id, undefined);
  assert.equal(req.service_tier, "flex");

  // Stale revision discards response without mutating or billing.
  const stale = await handleFactTerminalResponse({
    runtime,
    scope: { projectId: "p1", userId: crypto.randomUUID() },
    config,
    turn,
    response: { id: "resp_fact_stale", status: "completed", model: "gpt-6.1-terra", service_tier: "flex", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, output: [] } as never,
    currentRevision: "3",
    currentAppendGeneration: "5",
    messages: [],
    evidenceMessages: [],
    draft: null,
    saveDraft: async () => { throw new Error("must not write draft"); },
    searchMessages: async () => ({ messages: [], next_offset: null }),
  });
  assert.equal(stale.kind, "stale_input");
  assert.equal(mockDb.usageRows.length, 0);

  // Valid finish_facts call accepts extraction and bills exactly once across replay.
  const validResponse = {
    id: "resp_fact_1",
    status: "completed",
    model: "gpt-6.1-terra",
    service_tier: "flex",
    usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    output: [{
      type: "function_call",
      call_id: "call_1",
      name: "finish_facts",
      arguments: JSON.stringify({
        candidate: {
          messages: [{
            message_id: "m1",
            facts: [{
              content: "用户喜欢喝茶。",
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
  } as never;
  const userId = crypto.randomUUID();
  const r1 = await handleFactTerminalResponse({
    runtime,
    scope: { projectId: "p1", userId },
    config,
    turn,
    response: validResponse,
    currentRevision: "2",
    currentAppendGeneration: "5",
    messages: [{ message_id: "m1", role: "user", content: "I like tea.", occurred_at: "2026-12-20T01:00:00Z" }],
    evidenceMessages: [],
    draft: null,
    saveDraft: async () => {},
    searchMessages: async () => ({ messages: [], next_offset: null }),
  });
  const r2 = await handleFactTerminalResponse({
    runtime,
    scope: { projectId: "p1", userId },
    config,
    turn,
    response: validResponse,
    currentRevision: "2",
    currentAppendGeneration: "5",
    messages: [{ message_id: "m1", role: "user", content: "I like tea.", occurred_at: "2026-12-20T01:00:00Z" }],
    evidenceMessages: [],
    draft: null,
    saveDraft: async () => {},
    searchMessages: async () => ({ messages: [], next_offset: null }),
  });
  assert.equal(r1.kind, "accepted");
  assert.equal(r1.billingRecorded, true);
  assert.equal(r2.kind, "accepted");
  assert.equal(r2.billingRecorded, false);
  assert.equal(mockDb.usageRows.length, 1);
  assert.equal(mockDb.counters, 1);
  assert.equal(mockDb.debits, 1);
});

test("Shared Maintenance Background adapter preserves store:true chain and handles Profile + Event tools", async () => {
  const config = fixtureConfig();
  const mockDb = mockDbForUsage();
  const runtime: Runtime = {
    db: mockDb.db as never,
    env: { OPENAI_API_KEY: "unused" },
    deadline: Date.now() + 60_000,
  };
  const firstTurn = createInitialMaintenanceTurn({ config });
  const req = buildMaintenanceBackgroundRequest({
    runtime,
    config,
    turn: firstTurn,
    firstBatchInput: { change_count: 1, items: [] },
  });
  assert.equal(req.store, true);
  assert.equal(req.background, true);
  assert.equal(req.previous_response_id, undefined);
  assert.equal(req.truncation, "disabled");
  assert.deepEqual(req.context_management, [{ type: "compaction", compact_threshold: 256000 }]);

  const chainedReq = buildMaintenanceBackgroundRequest({
    runtime,
    config,
    turn: createInitialMaintenanceTurn({ config, previousResponseId: "resp_prev_1" }),
    toolOutputs: [{ call_id: "c1", output: "{}" }],
  });
  assert.equal(chainedReq.previous_response_id, "resp_prev_1");
  assert.equal((chainedReq.input as unknown[]).length, 1);

  const refs = new References();
  const factRef = refs.encode("facts", "11111111-1111-4111-8111-111111111111");
  const stagedCalls: Array<{ kind: string; count: number }> = [];
  const fakeContext = {
    runtime,
    config,
    claim: { id: "op-1", projectId: "p1", userId: crypto.randomUUID(), owner: "resp_m1", blobIds: [], changes: [] },
    workSignal: undefined,
    finishRound: () => {},
    snapshot: () => ({ reads: { facts: [], profiles: [], events: [] }, staged: { profiles: [], events: [] }, required: { profiles: [], events: [] }, derivedReads: { profiles: [], events: [] }, seen: [], unresolved: [] }),
    remaining: () => ({ profiles: { count: 0, ids: [] }, events: { count: 0, ids: [] } }),
    stage: async (kind: "profiles" | "events", changes: unknown[]) => {
      stagedCalls.push({ kind, count: changes.length });
      return { staged: true, ids: ["22222222-2222-4222-8222-222222222222"], remaining_review: {} };
    },
  };

  const result = await handleMaintenanceTerminalResponse({
    runtime,
    context: fakeContext as never,
    refs,
    turn: firstTurn,
    response: {
      id: "resp_maint_1",
      status: "completed",
      model: "gpt-6-luna",
      service_tier: "flex",
      usage: { input_tokens: 50, output_tokens: 15, total_tokens: 65 },
      output: [
        {
          type: "function_call",
          call_id: "call_prof",
          name: "stage_profile",
          arguments: JSON.stringify({
            changes: [{ action: "upsert", id: null, topic: "interests_hobbies", sub_topic: "overview", content: "喜欢喝茶。", fact_ids: [factRef] }],
          }),
        },
        {
          type: "function_call",
          call_id: "call_evt",
          name: "stage_event",
          arguments: JSON.stringify({
            changes: [{ action: "upsert", id: null, content: "周末喝了绿茶。", fact_ids: [factRef] }],
          }),
        },
      ],
    } as never,
  });
  assert.equal(result.kind, "continue");
  if (result.kind === "continue") {
    assert.equal(result.nextTurn.previousResponseId, "resp_maint_1");
    assert.equal(result.toolOutputs.length, 2);
  }
  assert.deepEqual(stagedCalls, [
    { kind: "profiles", count: 1 },
    { kind: "events", count: 1 },
  ]);

  // previous_response_not_found requests clean chain rebuild.
  const rebuild = await handleMaintenanceTerminalResponse({
    runtime,
    context: fakeContext as never,
    refs,
    turn: createInitialMaintenanceTurn({ config, previousResponseId: "resp_gone" }),
    response: {
      id: "resp_maint_2",
      status: "failed",
      model: "gpt-6-luna",
      service_tier: "flex",
      usage: null,
      output: [],
      error: { code: "previous_response_not_found", message: "missing" },
    } as never,
  });
  assert.equal(rebuild.kind, "rebuild_chain");

  // Public progress() projects model_running as "running" without leaking lease_owner.
  const proj = progress({
    id: "op-1",
    status: "processing",
    task_status: "model_running",
    lease_owner: "resp_secret_internal",
    lease_until: null,
    attempts: 1,
    available_at: new Date().toISOString(),
    error: null,
    request: { public_blob_ids: ["b1"] },
  });
  assert.equal(proj.status, "running");
  assert.equal("lease_owner" in proj, false);
  assert.equal(JSON.stringify(proj).includes("resp_secret_internal"), false);
});

// --- Item 425 / 423: execution_state.handledWebhookIds bounded dedup tests ---

type SimTaskRow = {
  id: string;
  request_key: string;
  business_key: string;
  execution_mode: "queue" | "background";
  type: "fact_flush" | "maintenance_flush";
  user_id: string;
  operation_id: number | null;
  biz_params: Record<string, unknown>;
  status: BackgroundTaskSnapshot["status"];
  run_attempts: number;
  execution_ms: number;
  first_started_at: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  created_at: Date;
  updated_at: Date;
  lease_id: string | null;
  lease_expires_at: Date | null;
  next_run_at: Date;
  expires_at: Date | null;
  execution_state: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  result_code: string | null;
  fail_reasons: Array<Record<string, unknown>>;
  dispatch_attempts: number;
  dispatch_failures: number;
  next_dispatch_at: Date | null;
  last_dispatch_attempt_at: Date | null;
  last_failed_run_attempt: number | null;
  last_failed_at: Date | null;
  attention_entered_at: Date | null;
  retry_of_task_id: string | null;
};

function cloneRow(row: SimTaskRow): SimTaskRow {
  return {
    ...row,
    biz_params: structuredClone(row.biz_params),
    execution_state: row.execution_state == null ? null : structuredClone(row.execution_state),
    result: row.result == null ? null : structuredClone(row.result),
    fail_reasons: structuredClone(row.fail_reasons),
    first_started_at: row.first_started_at ? new Date(row.first_started_at) : null,
    started_at: row.started_at ? new Date(row.started_at) : null,
    finished_at: row.finished_at ? new Date(row.finished_at) : null,
    created_at: new Date(row.created_at),
    updated_at: new Date(row.updated_at),
    lease_expires_at: row.lease_expires_at ? new Date(row.lease_expires_at) : null,
    next_run_at: new Date(row.next_run_at),
    expires_at: row.expires_at ? new Date(row.expires_at) : null,
    next_dispatch_at: row.next_dispatch_at ? new Date(row.next_dispatch_at) : null,
    last_dispatch_attempt_at: row.last_dispatch_attempt_at ? new Date(row.last_dispatch_attempt_at) : null,
    last_failed_at: row.last_failed_at ? new Date(row.last_failed_at) : null,
    attention_entered_at: row.attention_entered_at ? new Date(row.attention_entered_at) : null,
  };
}

/**
 * Simulates PostgreSQL READ COMMITTED + FOR NO KEY UPDATE row locking and atomic
 * BEGIN/COMMIT/ROLLBACK for the exact SQL statements issued by createLegatoBackgroundPort.
 */
function createTransactionalSimDb(initial: {
  task: SimTaskRow;
  projectActive?: boolean;
  userForgotten?: boolean;
}) {
  let committed = cloneRow(initial.task);
  let lockChain: Promise<void> = Promise.resolve();
  const state = {
    projectActive: initial.projectActive ?? true,
    userForgotten: initial.userForgotten ?? false,
    failNextCheckpointSave: false,
    txCount: 0,
    rollbackCount: 0,
    preReadLockCount: 0,
    preReadNoLockCount: 0,
    checkpointSaveCount: 0,
    lastCheckpointWriteState: null as Record<string, unknown> | null,
  };

  function decodeProjected(row: SimTaskRow) {
    return {
      ...cloneRow(row),
      failure_count: 0,
      last_failure: row.fail_reasons.at(-1) ?? null,
    };
  }

  function execOnRow(
    getRow: () => SimTaskRow,
    setRow: (next: SimTaskRow) => void,
    acquireLock: () => Promise<void>,
    sql: string,
    values: unknown[] = [],
  ) {
    const run = async () => {
      const normalized = sql.replace(/\s+/g, " ").trim();
      const now = new Date();

      if (normalized.includes("FROM memoia.queue_tasks t JOIN memoia.memory_operations o")) {
        const respId = String(values[0]);
        const cur = getRow();
        const matchLease =
          cur.execution_mode === "background" &&
          (cur.status === "model_running" || cur.status === "running") &&
          cur.lease_id === respId;
        const matchPending =
          cur.execution_mode === "background" &&
          (cur.status === "manual" || cur.status === "running") &&
          cur.execution_state?.pendingBindResponseId === respId &&
          cur.execution_state?.withdrawnPendingReconcile !== true &&
          cur.execution_state?.inputExpired !== true;
        if (!matchLease && !matchPending) return { rows: [], rowCount: 0 };
        return {
          rows: [{
            id: cur.id,
            operation_project_id: String(cur.biz_params.project_id),
            operation_user_id: cur.user_id,
            project_status: state.projectActive ? "active" : "suspended",
            forgotten: state.userForgotten,
          }],
          rowCount: 1,
        };
      }

      if (normalized.startsWith("SELECT execution_state FROM memoia.queue_tasks")) {
        const hasRowLock =
          normalized.includes("FOR NO KEY UPDATE") || normalized.includes("FOR UPDATE");
        if (hasRowLock) {
          state.preReadLockCount++;
          await acquireLock();
        } else {
          state.preReadNoLockCount++;
        }
        const [id, leaseId] = values as [string, string];
        const cur = getRow();
        if (cur.id !== id || cur.execution_mode !== "background" || cur.lease_id !== leaseId) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [{
            execution_state: structuredClone(cur.execution_state),
          }],
          rowCount: 1,
        };
      }

      if (normalized.startsWith("SELECT") && normalized.includes('FROM "memoia"."queue_tasks" t WHERE t.id=$1')) {
        if (normalized.includes("FOR UPDATE")) await acquireLock();
        const id = String(values[0]);
        const cur = getRow();
        if (cur.id !== id) return { rows: [], rowCount: 0 };
        return { rows: [decodeProjected(cur)], rowCount: 1 };
      }

      if (normalized.includes("SET status='running', lease_expires_at=") && normalized.includes("run_attempts=run_attempts+1")) {
        await acquireLock();
        const [id, leaseId, leaseMs, expectedType, expectedRunAttempt] = values as [
          string,
          string,
          number,
          string | null,
          number | undefined,
        ];
        const cur = getRow();
        const byAttempt = expectedRunAttempt !== undefined;
        if (cur.id !== id || cur.execution_mode !== "background" || cur.lease_id !== leaseId) {
          return { rows: [], rowCount: 0 };
        }
        if (expectedType && cur.type !== expectedType) return { rows: [], rowCount: 0 };
        const expiredRunning =
          cur.status === "running" &&
          cur.lease_expires_at !== null &&
          cur.lease_expires_at.getTime() <= now.getTime();
        const eligible = byAttempt
          ? cur.status === "running" && cur.run_attempts === expectedRunAttempt && expiredRunning
          : cur.status === "model_running" || expiredRunning;
        if (!eligible) return { rows: [], rowCount: 0 };
        const next: SimTaskRow = {
          ...cur,
          status: "running",
          lease_expires_at: new Date(now.getTime() + leaseMs),
          first_started_at: cur.run_attempts === 0 ? now : cur.first_started_at,
          started_at: now,
          run_attempts: cur.run_attempts + 1,
          next_dispatch_at: null,
          updated_at: now,
        };
        setRow(next);
        return { rows: [decodeProjected(next)], rowCount: 1 };
      }

      if (normalized.includes("SET execution_state=$5::jsonb,updated_at=")) {
        await acquireLock();
        if (state.failNextCheckpointSave) {
          state.failNextCheckpointSave = false;
          throw new Error("simulated checkpoint write failure");
        }
        const [id, leaseId, runAttempt, prevJson, nextJson] = values as [
          string,
          string,
          number,
          string | null,
          string | null,
        ];
        const cur = getRow();
        const unexpired = cur.lease_expires_at !== null && cur.lease_expires_at.getTime() > now.getTime();
        if (
          cur.id !== id ||
          cur.execution_mode !== "background" ||
          cur.status !== "running" ||
          cur.lease_id !== leaseId ||
          cur.run_attempts !== runAttempt ||
          !unexpired
        ) {
          return { rows: [], rowCount: 0 };
        }
        const prevObj = prevJson == null ? null : JSON.parse(prevJson);
        if (JSON.stringify(cur.execution_state) !== JSON.stringify(prevObj)) {
          return { rows: [], rowCount: 0 };
        }
        const nextObj = nextJson == null ? null : JSON.parse(nextJson);
        state.checkpointSaveCount++;
        state.lastCheckpointWriteState = structuredClone(nextObj);
        const next: SimTaskRow = { ...cur, execution_state: nextObj, updated_at: now };
        setRow(next);
        return { rows: [decodeProjected(next)], rowCount: 1 };
      }

      if (normalized.includes("SET status='succeeded'")) {
        await acquireLock();
        const [id, leaseId, runAttempt, resultJson, resultCode, hasState, stateJson] = values as [
          string,
          string,
          number,
          string,
          string,
          boolean,
          string | null,
        ];
        const cur = getRow();
        const unexpired = cur.lease_expires_at !== null && cur.lease_expires_at.getTime() > now.getTime();
        if (
          cur.id !== id ||
          cur.execution_mode !== "background" ||
          cur.status !== "running" ||
          cur.lease_id !== leaseId ||
          cur.run_attempts !== runAttempt ||
          !unexpired
        ) {
          return { rows: [], rowCount: 0 };
        }
        const next: SimTaskRow = {
          ...cur,
          status: "succeeded",
          result: JSON.parse(resultJson),
          result_code: resultCode,
          execution_state: hasState ? (stateJson == null ? null : JSON.parse(stateJson)) : cur.execution_state,
          lease_id: null,
          lease_expires_at: null,
          started_at: null,
          finished_at: now,
          updated_at: now,
        };
        setRow(next);
        return { rows: [decodeProjected(next)], rowCount: 1 };
      }

      if (normalized.includes("fail_reasons=fail_reasons||jsonb_build_array")) {
        await acquireLock();
        const [id, leaseId, runAttempt, code, retryable, , , , manual] = values as [
          string,
          string,
          number,
          string,
          boolean,
          number | null,
          number[],
          Date | null,
          boolean,
        ];
        const cur = getRow();
        const unexpired = cur.lease_expires_at !== null && cur.lease_expires_at.getTime() > now.getTime();
        if (
          cur.id !== id ||
          cur.execution_mode !== "background" ||
          cur.status !== "running" ||
          cur.lease_id !== leaseId ||
          cur.run_attempts !== runAttempt ||
          !unexpired
        ) {
          return { rows: [], rowCount: 0 };
        }
        const clearsState = normalized.includes("execution_state=$16::jsonb");
        const nextStateJson = clearsState ? (values[15] as string | null) : undefined;
        const next: SimTaskRow = {
          ...cur,
          status: manual ? "manual" : retryable ? "retry_wait" : "failed",
          result_code: code,
          execution_state:
            nextStateJson !== undefined
              ? nextStateJson == null
                ? null
                : JSON.parse(nextStateJson)
              : cur.execution_state,
          lease_id: null,
          lease_expires_at: null,
          started_at: null,
          finished_at: manual || retryable ? null : now,
          fail_reasons: [...cur.fail_reasons, { resultCode: code, retryable, runAttempt }],
          updated_at: now,
        };
        setRow(next);
        return { rows: [decodeProjected(next)], rowCount: 1 };
      }

      if (normalized.startsWith("UPDATE memoia.queue_tasks SET lease_expires_at = clock_timestamp() - interval '1 millisecond'")) {
        await acquireLock();
        const [id, leaseId, runAttempt] = values as [string, string, number];
        const cur = getRow();
        const unexpired = cur.lease_expires_at !== null && cur.lease_expires_at.getTime() > now.getTime();
        if (
          cur.id !== id ||
          cur.execution_mode !== "background" ||
          cur.status !== "running" ||
          cur.lease_id !== leaseId ||
          cur.run_attempts !== runAttempt ||
          !unexpired
        ) {
          return { rows: [], rowCount: 0 };
        }
        setRow({ ...cur, lease_expires_at: new Date(now.getTime() - 1000), updated_at: now });
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("'{pendingBindResponseId}'")) {
        await acquireLock();
        const [id, corrId, respId] = values as [string, string, string];
        const cur = getRow();
        const turn = cur.execution_state?.backgroundTurn as BackgroundTurnState | undefined;
        if (cur.id !== id || cur.execution_mode !== "background" || cur.status === "succeeded" || turn?.correlationId !== corrId) {
          return { rows: [], rowCount: 0 };
        }
        setRow({
          ...cur,
          execution_state: { ...(cur.execution_state ?? {}), pendingBindResponseId: respId },
          updated_at: now,
        });
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("SET execution_state=NULL") && normalized.includes("WHERE id=$1 RETURNING")) {
        await acquireLock();
        const [id, resultCode] = values as [string, string];
        const cur = getRow();
        if (cur.id !== id) return { rows: [], rowCount: 0 };
        const next: SimTaskRow = {
          ...cur,
          execution_state: null,
          status: cur.status === "succeeded" ? "succeeded" : "failed",
          result_code: cur.status === "succeeded" ? cur.result_code : resultCode,
          lease_id: null,
          lease_expires_at: null,
          started_at: null,
          finished_at: now,
          updated_at: now,
        };
        setRow(next);
        return { rows: [decodeProjected(next)], rowCount: 1 };
      }

      throw new Error(`Unhandled sim SQL: ${normalized}`);
    };
    return run();
  }

  return {
    state,
    getRow: () => cloneRow(committed),
    setRow: (updater: (row: SimTaskRow) => SimTaskRow) => {
      committed = updater(cloneRow(committed));
    },
    db: {
      query: async (sql: string, values?: unknown[]) => {
        let release!: () => void;
        let locked = false;
        const acquire = async () => {
          if (locked) return;
          const prev = lockChain;
          lockChain = new Promise<void>((res) => { release = res; });
          await prev;
          locked = true;
        };
        try {
          return await execOnRow(
            () => committed,
            (next) => { committed = next; },
            acquire,
            sql,
            values,
          );
        } finally {
          if (locked) release();
        }
      },
      transaction: async <T>(fn: (tx: { query: (sql: string, values?: unknown[]) => Promise<unknown> }) => Promise<T>): Promise<T> => {
        state.txCount++;
        let release!: () => void;
        let locked = false;
        let working = cloneRow(committed);
        const acquire = async () => {
          if (locked) return;
          const prev = lockChain;
          lockChain = new Promise<void>((res) => { release = res; });
          await prev;
          locked = true;
          // READ COMMITTED: after waiting on the row lock, re-read latest committed tuple.
          working = cloneRow(committed);
        };
        const tx = {
          query: (sql: string, values?: unknown[]) =>
            execOnRow(
              () => working,
              (next) => { working = next; },
              acquire,
              sql,
              values,
            ),
        };
        try {
          const result = await fn(tx);
          committed = working;
          return result;
        } catch (error) {
          state.rollbackCount++;
          throw error;
        } finally {
          if (locked) release();
        }
      },
      close: async () => {},
    },
  };
}

function makeSimTaskRow(overrides?: Partial<SimTaskRow>): SimTaskRow {
  const now = new Date();
  const taskId = overrides?.id ?? crypto.randomUUID();
  const userId = overrides?.user_id ?? crypto.randomUUID();
  const corrId = crypto.randomUUID();
  const respId = overrides?.lease_id ?? "resp_dedup_1";
  return {
    id: taskId,
    request_key: taskId,
    business_key: taskId,
    execution_mode: "background",
    type: "fact_flush",
    user_id: userId,
    operation_id: null,
    biz_params: { project_id: "proj-dedup", blob_id: crypto.randomUUID() },
    status: "model_running",
    run_attempts: 1,
    execution_ms: 0,
    first_started_at: now,
    started_at: null,
    finished_at: null,
    created_at: now,
    updated_at: now,
    lease_id: respId,
    lease_expires_at: null,
    next_run_at: now,
    expires_at: null,
    execution_state: {
      backgroundTurn: {
        phase: "awaiting_response",
        turnId: crypto.randomUUID(),
        correlationId: corrId,
        kind: "fact_extraction",
        requestedModel: "gpt-6.1-terra",
        requestedServiceTier: "flex",
        requestNumber: 1,
        attempt: 1,
        store: true,
        responseId: respId,
      },
    },
    result: null,
    result_code: null,
    fail_reasons: [],
    dispatch_attempts: 0,
    dispatch_failures: 0,
    next_dispatch_at: null,
    last_dispatch_attempt_at: null,
    last_failed_run_attempt: null,
    last_failed_at: null,
    attention_entered_at: null,
    retry_of_task_id: null,
    ...overrides,
  };
}

test("normalizeWebhookId handles case-insensitivity and ignores missing/blank headers", () => {
  assert.equal(normalizeWebhookId(new Headers({ "Webhook-Id": "  msg_abc  " })), "msg_abc");
  assert.equal(normalizeWebhookId({ "WEBHOOK-ID": "msg_upper" }), "msg_upper");
  assert.equal(normalizeWebhookId({ "webhook-id": "   " }), null);
  assert.equal(normalizeWebhookId({ "webhook-id": "" }), null);
  assert.equal(normalizeWebhookId({}), null);
  assert.equal(normalizeWebhookId(new Headers()), null);

  assert.deepEqual(withHandledWebhookId(null, "   "), {});
  assert.deepEqual(withHandledWebhookId(null, ""), {});
  assert.equal(hasHandledWebhookId({ handledWebhookIds: [""] }, ""), false);
  assert.equal(hasHandledWebhookId({ handledWebhookIds: ["msg_1"] }, "   "), false);
});

test("handledWebhookIds enforces 64-entry FIFO cap in raw persisted state without duplicates", async () => {
  // Drive real createLegatoBackgroundPort writes across 65 distinct webhook IDs
  // and inspect the raw SQL write payload + raw persisted execution_state directly.
  const taskRow = makeSimTaskRow({ lease_id: "resp_fifo_1" });
  const sim = createTransactionalSimDb({ task: taskRow });
  const port = createLegatoBackgroundPort(sim.db as never);
  for (let i = 1; i <= 65; i++) {
    const claimed = await port.claimResponse(taskRow.id, "resp_fifo_1", 30_000, { webhookId: `msg_${i}` });
    assert.ok(claimed && !claimed.duplicate, `claim ${i} should succeed`);
    // Expire the running lease via real yieldExpiredLease so the next delivery can claim.
    assert.equal(await port.yieldExpiredLease!(taskRow.id, claimed.owner), true);
  }
  const expected = Array.from({ length: 64 }, (_, idx) => `msg_${idx + 2}`);
  const rawWritten = sim.state.lastCheckpointWriteState?.handledWebhookIds;
  const rawPersisted = sim.getRow().execution_state?.handledWebhookIds;
  assert.ok(Array.isArray(rawWritten));
  assert.equal(rawWritten.length, 64);
  assert.deepEqual(rawWritten, expected);
  assert.ok(Array.isArray(rawPersisted));
  assert.equal(rawPersisted.length, 64);
  assert.deepEqual(rawPersisted, expected);

  // Re-delivering an already-present ID returns duplicate and performs zero checkpoint writes.
  const savesBefore = sim.state.checkpointSaveCount;
  const dupRes = await port.claimResponse(taskRow.id, "resp_fifo_1", 30_000, { webhookId: "msg_65" });
  assert.deepEqual(dupRes, { duplicate: true });
  assert.equal(sim.state.checkpointSaveCount, savesBefore);
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, expected);
});

test("handledWebhookIds: prepared turn returns ignored for handled W, ack_duplicate for new W2, and preserves business rejection priority", async () => {
  const taskRow = makeSimTaskRow({ lease_id: "resp_prep_1" });
  const sim = createTransactionalSimDb({ task: taskRow });
  const port = createLegatoBackgroundPort(sim.db as never);
  let retrieveCalls = 0;
  let terminalCalls = 0;
  const client = {
    responses: {
      retrieve: async () => {
        retrieveCalls++;
        return { id: "resp_prep_1", status: "completed", metadata: {}, output: [] };
      },
      cancel: async () => ({}),
    },
  } as unknown as Pick<OpenAI, "responses">;

  const payload = JSON.stringify({
    id: "evt_prep_1",
    type: "response.completed",
    data: { id: "resp_prep_1" },
  });
  const app = createApp(() => ({
    db: sim.db as never,
    env: { OPENAI_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET, OPENAI_API_KEY: "unused" },
    deadline: Date.now() + 30_000,
    backgroundWebhook: async ({ rawBody, headers, webhookSecret }) => {
      const result = await handleBackgroundWebhook({
        port,
        client,
        rawBody,
        headers,
        webhookSecret,
        onTerminalResponse: async () => {
          terminalCalls++;
        },
        onMissingResponse: async () => "manual_review",
      });
      return { status: 200, body: { accepted: true, outcome: result.outcome } };
    },
  }));

  // 1) R1 claimed with W1 = msg_prep_w1.
  const firstClaim = await port.claimResponse(taskRow.id, "resp_prep_1", 30_000, { webhookId: "msg_prep_w1" });
  assert.ok(firstClaim && !firstClaim.duplicate);

  // 2) Advance next turn to `prepared` (no responseId yet; lease_id remains resp_prep_1).
  const nextTurn: BackgroundTurnState = {
    phase: "prepared",
    turnId: crypto.randomUUID(),
    correlationId: crypto.randomUUID(),
    kind: "fact_extraction",
    requestedModel: "gpt-6.1-terra",
    requestedServiceTier: "flex",
    requestNumber: 2,
    attempt: 1,
    store: true,
  };
  const savedPrep = await port.saveCheckpoint(
    taskRow.id,
    firstClaim.owner,
    firstClaim.task.executionState,
    withTurnState(firstClaim.task.executionState, nextTurn),
  );
  assert.ok(savedPrep);
  const attemptsBefore = sim.getRow().run_attempts;

  // 3) Redeliver handled W1 -> HTTP 200 + outcome "ignored", zero side effects.
  const resW1 = await app.request("/webhooks/openai", {
    method: "POST",
    headers: signWebhook(payload, { webhookId: "msg_prep_w1" }),
    body: payload,
  });
  assert.equal(resW1.status, 200);
  assert.equal(((await resW1.json()) as { outcome: string }).outcome, "ignored");
  assert.equal(sim.getRow().run_attempts, attemptsBefore);
  assert.equal(sim.getRow().lease_id, "resp_prep_1");
  assert.equal(retrieveCalls, 0);
  assert.equal(terminalCalls, 0);

  // 4) Deliver different W2 -> HTTP 200 + outcome "ack_duplicate", W2 not persisted.
  const resW2 = await app.request("/webhooks/openai", {
    method: "POST",
    headers: signWebhook(payload, { webhookId: "msg_prep_w2" }),
    body: payload,
  });
  assert.equal(resW2.status, 200);
  assert.equal(((await resW2.json()) as { outcome: string }).outcome, "ack_duplicate");
  assert.equal(sim.getRow().run_attempts, attemptsBefore);
  assert.equal(sim.getRow().lease_id, "resp_prep_1");
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["msg_prep_w1"]);
  assert.equal(retrieveCalls, 0);
  assert.equal(terminalCalls, 0);

  // 5) On same-leaseId `prepared`, suspended project / forgotten flag keep baseline `ack_duplicate`
  // (never returning dedup `ignored`), with zero reclaim or external calls.
  sim.state.projectActive = false;
  const resSuspended = await app.request("/webhooks/openai", {
    method: "POST",
    headers: signWebhook(payload, { webhookId: "msg_prep_w1" }),
    body: payload,
  });
  assert.equal(resSuspended.status, 200);
  assert.equal(((await resSuspended.json()) as { outcome: string }).outcome, "ack_duplicate");
  assert.equal(sim.getRow().run_attempts, attemptsBefore);
  assert.equal(sim.getRow().lease_id, "resp_prep_1");
  assert.equal(retrieveCalls, 0);
  assert.equal(terminalCalls, 0);
  sim.state.projectActive = true;
  sim.state.userForgotten = true;
  const resForgotten = await app.request("/webhooks/openai", {
    method: "POST",
    headers: signWebhook(payload, { webhookId: "msg_prep_w1" }),
    body: payload,
  });
  assert.equal(resForgotten.status, 200);
  assert.equal(((await resForgotten.json()) as { outcome: string }).outcome, "ack_duplicate");
  assert.equal(sim.getRow().run_attempts, attemptsBefore);
  assert.equal(sim.getRow().lease_id, "resp_prep_1");
  assert.equal(retrieveCalls, 0);
  assert.equal(terminalCalls, 0);
});

test("handledWebhookIds: real two-append production path (R1 -> next append -> R2) preserves raw [W1, W2]", async () => {
  // Drives the real handleDefaultBackgroundWebhook -> prepareAndCommitFactAppend replacement branch
  // (background-runtime.ts) so dropping preserveHandledWebhookIds fails this test immediately.
  const taskId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const append1Id = crypto.randomUUID();
  const append2Id = crypto.randomUUID();
  const blob1Id = crypto.randomUUID();
  const blob2Id = crypto.randomUUID();
  const corr1 = crypto.randomUUID();
  const now = new Date();
  const sim = createTransactionalSimDb({
    task: makeSimTaskRow({
      id: taskId,
      user_id: userId,
      lease_id: "resp_r1",
      execution_state: {
        backgroundTurn: {
          phase: "awaiting_response",
          turnId: crypto.randomUUID(),
          correlationId: corr1,
          kind: "fact_extraction",
          requestedModel: "gpt-6.1-terra",
          requestedServiceTier: "flex",
          requestNumber: 1,
          attempt: 1,
          store: true,
          appendId: append1Id,
          inputRevision: "1",
          appendGeneration: "1",
          responseId: "resp_r1",
        },
      },
    }),
  });

  const appendRows = [
    {
      id: append1Id,
      blob_id: blob1Id,
      generation: "1",
      status: "processing",
      error: null,
      expired: false,
      ready: true,
      input_revision: "1",
      draft: null,
      reviewed: null,
      prepared: { input_revision: "1", facts: [], vectors: [] },
      maintenance_effort: null,
      messages: [{ message_id: "m1", role: "user", content: "First append.", occurred_at: "2026-12-20T01:00:00Z" }],
    },
    {
      id: append2Id,
      blob_id: blob2Id,
      generation: "1",
      status: "processing",
      error: null,
      expired: false,
      ready: false,
      input_revision: "1",
      draft: null,
      reviewed: null,
      prepared: null,
      maintenance_effort: null,
      messages: [{ message_id: "m2", role: "user", content: "Second append.", occurred_at: "2026-12-20T02:00:00Z" }],
    },
  ];

  const handleDomainQuery = async (sql: string, values: unknown[] = []) => {
    const norm = sql.replace(/\s+/g, " ").trim();
    if (norm.includes("FROM memoia.memory_operations") && norm.includes("kind='fact_flush'")) {
      return {
        rows: [{
          id: taskId,
          user_id: userId,
          project_id: "proj-dedup",
          input_revision: "1",
          append_operation_ids: [append1Id, append2Id],
        }],
        rowCount: 1,
      };
    }
    if (norm.includes("FROM memoia.memory_operations a JOIN memoia.memory_operations f")) {
      return { rows: appendRows, rowCount: appendRows.length };
    }
    if (norm.includes("SELECT profile_config FROM memoia.projects")) {
      return { rows: [{ profile_config: null }], rowCount: 1 };
    }
    if (norm.includes("AS owned") && norm.includes("FROM memoia.memory_operations f")) {
      return {
        rows: [{
          owned: true,
          tenant_active: true,
          current_revision: "1",
          member_id: append2Id,
          member_status: "processing",
          member_generation: "1",
          remaining_ms: 60_000,
        }],
        rowCount: 1,
      };
    }
    if (
      norm.includes("INSERT INTO memoia.usage_events") ||
      norm.includes("INSERT INTO memoia.usage_counters") ||
      norm.includes("UPDATE memoia.billings")
    ) {
      return { rows: [{ id: String(values?.[4] ?? "evt") }], rowCount: 1 };
    }
    if (norm.includes("SET status='model_running',lease_id=$4")) {
      const [id, leaseId, runAttempt, respId, nextRunAt, , , nextStateJson] = values as [
        string, string, number, string, Date, unknown, unknown, string,
      ];
      const cur = sim.getRow();
      assert.equal(cur.id, id);
      assert.equal(cur.lease_id, leaseId);
      assert.equal(cur.run_attempts, runAttempt);
      const next: SimTaskRow = {
        ...cur,
        status: "model_running",
        lease_id: respId,
        lease_expires_at: null,
        started_at: null,
        next_run_at: nextRunAt,
        execution_state: JSON.parse(nextStateJson),
        updated_at: now,
      };
      sim.setRow(() => next);
      return { rows: [{ ...next, failure_count: 0, last_failure: null }], rowCount: 1 };
    }
    return null;
  };

  const wrappedDb = {
    query: async (sql: string, values?: unknown[]) => {
      const handled = await handleDomainQuery(sql, values);
      return handled ?? sim.db.query(sql, values);
    },
    transaction: async <T>(fn: (tx: { query: (sql: string, values?: unknown[]) => Promise<unknown> }) => Promise<T>): Promise<T> =>
      sim.db.transaction(async (tx) => {
        const wrappedTx = {
          query: async (sql: string, values?: unknown[]) => {
            const handled = await handleDomainQuery(sql, values);
            return handled ?? tx.query(sql, values);
          },
        };
        return fn(wrappedTx);
      }),
    close: async () => {},
  };

  let createdCorr2: string | undefined;
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.endsWith("/v1/responses/resp_r1") && method === "GET") {
      return new Response(JSON.stringify({
        id: "resp_r1",
        status: "completed",
        model: "gpt-6.1-terra",
        service_tier: "flex",
        metadata: { [CORRELATION_METADATA_KEY]: corr1 },
        output: [{
          type: "function_call",
          call_id: "call_finish_r1",
          name: "finish_facts",
          arguments: JSON.stringify({
            candidate: {
              messages: [{
                message_id: "m1",
                facts: [],
              }],
            },
          }),
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/v1/responses") && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}"));
      createdCorr2 = body.metadata?.[CORRELATION_METADATA_KEY];
      return new Response(JSON.stringify({
        id: "resp_r2",
        status: "queued",
        model: "gpt-6.1-terra",
        service_tier: "flex",
        metadata: { [CORRELATION_METADATA_KEY]: createdCorr2 },
        output: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/v1/responses/resp_r2") && method === "GET") {
      // Return incomplete terminal output so handleTerminal calls non-clearing port.fail
      // instead of clearing execution_state via commitFactFlush.
      return new Response(JSON.stringify({
        id: "resp_r2",
        status: "incomplete",
        model: "gpt-6.1-terra",
        service_tier: "flex",
        metadata: { [CORRELATION_METADATA_KEY]: createdCorr2 },
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const rt: Runtime = {
    db: wrappedDb as never,
    env: { OPENAI_API_KEY: "sk-fake", OPENAI_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET },
    deadline: Date.now() + 30_000,
    modelFetch: fakeFetch,
  };

  // Turn 1 (R1) claimed by W1 -> advances to append2 -> submits & binds R2.
  const wh1Body = JSON.stringify({ id: "evt_r1", type: "response.completed", data: { id: "resp_r1" } });
  const r1 = await handleDefaultBackgroundWebhook(rt, wh1Body, new Headers(signWebhook(wh1Body, { webhookId: "wh_r1_w1" })));
  assert.equal(r1.status, 200);
  assert.equal(r1.body.outcome, "processed");
  assert.equal(sim.getRow().lease_id, "resp_r2");
  assert.equal(sim.getRow().status, "model_running");
  assert.ok(createdCorr2);
  // Raw persisted array after the production replacement checkpoint MUST still contain W1!
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["wh_r1_w1"]);

  // Turn 2 (R2) claimed by W2 -> non-clearing failure parks in manual preserving raw [W1, W2].
  const wh2Body = JSON.stringify({ id: "evt_r2", type: "response.incomplete", data: { id: "resp_r2" } });
  const r2 = await handleDefaultBackgroundWebhook(rt, wh2Body, new Headers(signWebhook(wh2Body, { webhookId: "wh_r2_w2" })));
  assert.equal(r2.status, 200);
  assert.equal(r2.body.outcome, "processed");
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["wh_r1_w1", "wh_r2_w2"]);
});

test("handledWebhookIds: duplicate HTTP webhook returns 200 ignored, concurrent race admits only one, and rollback leaves state clean", async () => {
  const sim = createTransactionalSimDb({ task: makeSimTaskRow({ lease_id: "resp_race_1" }) });
  const corrId = (sim.getRow().execution_state!.backgroundTurn as BackgroundTurnState).correlationId;
  const port = createLegatoBackgroundPort(sim.db as never);
  let retrieveCalls = 0;
  let terminalCalls = 0;
  const client = {
    responses: {
      retrieve: async (id: string) => {
        retrieveCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return {
          id,
          status: "completed",
          metadata: { [CORRELATION_METADATA_KEY]: corrId },
          output: [],
        };
      },
      cancel: async () => ({}),
    },
  } as unknown as Pick<OpenAI, "responses">;

  const payload = JSON.stringify({
    id: "evt_race_1",
    type: "response.completed",
    data: { id: "resp_race_1" },
  });
  const app = createApp(() => ({
    db: sim.db as never,
    env: { OPENAI_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET, OPENAI_API_KEY: "unused" },
    deadline: Date.now() + 30_000,
    backgroundWebhook: async ({ rawBody, headers, webhookSecret }) => {
      const result = await handleBackgroundWebhook({
        port,
        client,
        rawBody,
        headers,
        webhookSecret,
        onTerminalResponse: async () => {
          terminalCalls++;
        },
        onMissingResponse: async () => "manual_review",
      });
      return { status: 200, body: { accepted: true, outcome: result.outcome } };
    },
  }));

  // 1) Concurrent duplicate webhook-id delivery: row lock serializes -> exactly 1 processed, 1 ignored.
  const headersA = signWebhook(payload, { webhookId: "msg_race_dup" });
  const headersB = {
    "Webhook-Id": headersA["webhook-id"],
    "webhook-timestamp": headersA["webhook-timestamp"],
    "webhook-signature": headersA["webhook-signature"],
    "content-type": headersA["content-type"],
  };
  const [resA, resB] = await Promise.all([
    app.request("/webhooks/openai", { method: "POST", headers: headersA, body: payload }),
    app.request("/webhooks/openai", { method: "POST", headers: headersB, body: payload }),
  ]);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const outcomes = [
    ((await resA.json()) as { outcome: string }).outcome,
    ((await resB.json()) as { outcome: string }).outcome,
  ].sort();
  assert.deepEqual(outcomes, ["ignored", "processed"]);
  assert.equal(sim.getRow().run_attempts, 2);
  assert.equal(retrieveCalls, 1);
  assert.equal(terminalCalls, 1);
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["msg_race_dup"]);
  // Verify the pre-read SQL actually carried FOR NO KEY UPDATE / FOR UPDATE row lock.
  assert.ok(sim.state.preReadLockCount >= 2, "expected pre-read row lock on concurrent webhook claims");
  assert.equal(sim.state.preReadNoLockCount, 0, "pre-read must never run without row lock");

  // 2a) Real yieldExpiredLease path: running lease expires, same webhook-id redelivery is blocked (200 ignored),
  // while 5-minute reconcile (webhookId: null) recovers cleanly!
  const yielded = await port.yieldExpiredLease!(
    sim.getRow().id,
    { leaseId: "resp_race_1", runAttempt: sim.getRow().run_attempts },
  );
  assert.equal(yielded, true);
  const redeliveryYielded = await app.request("/webhooks/openai", {
    method: "POST",
    headers: signWebhook(payload, { webhookId: "msg_race_dup" }),
    body: payload,
  });
  assert.equal(redeliveryYielded.status, 200);
  assert.equal(((await redeliveryYielded.json()) as { outcome: string }).outcome, "ignored");
  assert.equal(sim.getRow().run_attempts, 2);
  assert.equal(retrieveCalls, 1);
  assert.equal(terminalCalls, 1);

  const reconciledAfterYield = await reconcileBackgroundTask({
    port,
    client,
    task: (await port.readTask(sim.getRow().id))!,
    leaseMs: 60_000,
    expectedTenant: {
      projectId: "proj-dedup",
      userId: sim.getRow().user_id,
      projectActive: true,
      userForgotten: false,
    },
    onPreparedOwner: async () => {},
    onTerminalResponse: async () => {
      terminalCalls++;
    },
    onMissingResponse: async () => "manual_review",
  });
  assert.equal(reconciledAfterYield.outcome, "processed");
  assert.equal(sim.getRow().run_attempts, 3);
  assert.equal(retrieveCalls, 2);
  assert.equal(terminalCalls, 2);

  // 2b) Sequential redelivery when task is back in model_running: same webhook-id still blocked (200 ignored),
  // while 5-minute reconcile (webhookId: null) recovers cleanly!
  sim.setRow((row) => ({ ...row, status: "model_running", lease_expires_at: null, started_at: null }));
  const redelivery = await app.request("/webhooks/openai", {
    method: "POST",
    headers: signWebhook(payload, { webhookId: "msg_race_dup" }),
    body: payload,
  });
  assert.equal(redelivery.status, 200);
  assert.equal(((await redelivery.json()) as { outcome: string }).outcome, "ignored");
  assert.equal(sim.getRow().run_attempts, 3);
  assert.equal(retrieveCalls, 2);
  assert.equal(terminalCalls, 2);

  const reconciled = await reconcileBackgroundTask({
    port,
    client,
    task: (await port.readTask(sim.getRow().id))!,
    leaseMs: 60_000,
    expectedTenant: {
      projectId: "proj-dedup",
      userId: sim.getRow().user_id,
      projectActive: true,
      userForgotten: false,
    },
    onPreparedOwner: async () => {},
    onTerminalResponse: async () => {
      terminalCalls++;
    },
    onMissingResponse: async () => "manual_review",
  });
  assert.equal(reconciled.outcome, "processed");
  assert.equal(sim.getRow().run_attempts, 4);
  assert.equal(retrieveCalls, 3);
  assert.equal(terminalCalls, 3);

  // 3) Mid-transaction checkpoint write failure rolls back claim atomically.
  const simRollback = createTransactionalSimDb({ task: makeSimTaskRow({ lease_id: "resp_rollback" }) });
  const rollbackPort = createLegatoBackgroundPort(simRollback.db as never);
  simRollback.state.failNextCheckpointSave = true;
  await assert.rejects(
    rollbackPort.claimResponse(simRollback.getRow().id, "resp_rollback", 30_000, { webhookId: "msg_rb" }),
    /simulated checkpoint write failure/,
  );
  assert.equal(simRollback.state.rollbackCount, 1);
  assert.equal(simRollback.getRow().status, "model_running");
  assert.equal(simRollback.getRow().run_attempts, 1);
  assert.equal(simRollback.getRow().execution_state?.handledWebhookIds, undefined);
});

test("handledWebhookIds: non-accepted deliveries never record, lifecycle transitions preserve, and terminal cleanup reclaims", async () => {
  const taskRow = makeSimTaskRow({ lease_id: "resp_life_1" });
  const sim = createTransactionalSimDb({ task: taskRow });
  const port = createLegatoBackgroundPort(sim.db as never);
  const corrId = (taskRow.execution_state!.backgroundTurn as BackgroundTurnState).correlationId;

  // Invalid signature must not read/write handledWebhookIds.
  const body = JSON.stringify({ id: "evt_l1", type: "response.completed", data: { id: "resp_life_1" } });
  await assert.rejects(
    handleBackgroundWebhook({
      port,
      client: { responses: { retrieve: async () => ({}), cancel: async () => ({}) } } as never,
      rawBody: body,
      headers: { "webhook-id": "msg_bad_sig", "webhook-timestamp": String(Math.floor(Date.now() / 1000)), "webhook-signature": "v1,bad" },
      webhookSecret: TEST_WEBHOOK_SECRET,
      onTerminalResponse: async () => {},
      onMissingResponse: async () => "manual_review",
    }),
    (err: { code?: string }) => err.code === "webhook_signature_invalid",
  );
  assert.equal(sim.getRow().execution_state?.handledWebhookIds, undefined);

  // Mismatched response_id must not write handledWebhookIds.
  assert.equal(await port.claimResponse(taskRow.id, "resp_other", 30_000, { webhookId: "msg_mismatch" }), null);
  assert.equal(sim.getRow().execution_state?.handledWebhookIds, undefined);

  // First valid claim records msg_1.
  const claim1 = await port.claimResponse(taskRow.id, "resp_life_1", 30_000, { webhookId: "msg_1" });
  assert.ok(claim1 && !claim1.duplicate);
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["msg_1"]);

  // Active running task rejects a DIFFERENT webhookId without poisoning handledWebhookIds.
  assert.equal(await port.claimResponse(taskRow.id, "resp_life_1", 30_000, { webhookId: "msg_active_other" }), null);
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["msg_1"]);

  // recordPendingBindEvidence preserves handledWebhookIds.
  assert.equal(await port.recordPendingBindEvidence!(taskRow.id, corrId, "resp_pending_2"), true);
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["msg_1"]);

  // yieldExpiredLease preserves handledWebhookIds.
  assert.equal(await port.yieldExpiredLease!(taskRow.id, claim1.owner), true);
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["msg_1"]);

  // Expired lease takeover with a new webhook-id appends msg_2 while retaining msg_1.
  const claim2 = await port.claimResponse(taskRow.id, "resp_life_1", 30_000, { webhookId: "msg_2" });
  assert.ok(claim2 && !claim2.duplicate);
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["msg_1", "msg_2"]);

  // Non-clearing port.fail preserves handledWebhookIds across retry_wait.
  const failed = await port.fail(
    taskRow.id,
    claim2.owner,
    { code: "fact_model_unavailable", retryable: true },
    { known: { type: "fact_flush", executionState: claim2.task.executionState } },
  );
  assert.equal(failed?.status, "retry_wait");
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["msg_1", "msg_2"]);

  // Terminal completion clears execution_state and naturally reclaims handledWebhookIds.
  sim.setRow((r) => ({ ...r, status: "model_running", lease_id: "resp_life_1", lease_expires_at: null }));
  const claim3 = await port.claimResponse(taskRow.id, "resp_life_1", 30_000, { webhookId: "msg_3" });
  assert.ok(claim3 && !claim3.duplicate);
  assert.deepEqual(sim.getRow().execution_state?.handledWebhookIds, ["msg_1", "msg_2", "msg_3"]);
  // Claiming on a terminal task after complete must return null and leave execution_state null.
  const done = await port.complete(taskRow.id, claim3.owner, { resultCode: "COMPLETED", result: {}, executionState: null });
  assert.equal(done?.status, "succeeded");
  assert.equal(sim.getRow().execution_state, null);
  assert.equal(await port.claimResponse(taskRow.id, "resp_life_1", 30_000, { webhookId: "msg_after_done" }), null);
  assert.equal(sim.getRow().execution_state, null);
});
