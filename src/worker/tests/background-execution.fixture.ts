import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import OpenAI from "openai";
import {
  BACKGROUND_MAX_LEASE_MS,
  BACKGROUND_SHORT_RETENTION_CHECK_MS,
  CORRELATION_METADATA_KEY,
  canFallbackFromFlexToStandard,
  computeBackgroundCheckAt,
  decideMissingResponseRecovery,
  decideSubmitPhaseAction,
  handleBackgroundWebhook,
  isValidResponseId,
  reconcileBackgroundTask,
  submitBackgroundTurn,
  verifyOpenAIWebhook,
  verifyResponseOwnership,
  withTurnState,
  type BackgroundOwner,
  type BackgroundTaskPort,
  type BackgroundTaskSnapshot,
  type BackgroundTurnState,
} from "../src/openai-background.js";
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
    async claimResponse(id: string, responseId: string, leaseMs: number) {
      if (id !== task.id || task.leaseId !== responseId) return null;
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
