/**
 * OpenAI Background execution protocol helpers shared by Fact extraction and
 * Profile/Event maintenance. Does not alter Legato or create a second task table;
 * persistence transitions plug in through BackgroundTaskPort (Legato 0.1.1-mvp.20 contract).
 */
import OpenAI from "openai";
import { TaskLeaseLost, TaskYield } from "@jianify/legato";
import { z } from "zod";
import { SourceError } from "./errors.js";
import { getOpenAIClientTransport, isProviderQuotaError } from "./models.js";
import { emitStructuredLog } from "./telemetry.js";

export const OPENAI_WEBHOOK_TOLERANCE_SECONDS = 300;
export const BACKGROUND_MAX_LEASE_MS = 900_000;
export const BACKGROUND_SHORT_RETENTION_CHECK_MS = 240_000; // 4 min (for pre-upgrade in-flight store:false responses)
export const BACKGROUND_STANDARD_CHECK_MS = 300_000; // 5 min cron window
export const BACKGROUND_WEBHOOK_CALLBACK_LEASE_MS = 25_000; // Safe margin inside Workers 30s waitUntil window
export const MAX_HANDLED_WEBHOOK_IDS = 64;

/** Case-insensitive extraction and normalization of `webhook-id` header. Blank/missing -> null. */
export function normalizeWebhookId(
  headers: Headers | Record<string, string | undefined>,
): string | null {
  let raw: string | null | undefined;
  if (headers instanceof Headers) {
    raw = headers.get("webhook-id");
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === "webhook-id") {
        raw = value;
        break;
      }
    }
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Returns deduplicated, trimmed handled webhook IDs bounded to the newest 64 (FIFO). */
export function extractHandledWebhookIds(
  executionState: Record<string, unknown> | null,
): string[] {
  const raw = executionState?.handledWebhookIds;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > MAX_HANDLED_WEBHOOK_IDS
    ? out.slice(out.length - MAX_HANDLED_WEBHOOK_IDS)
    : out;
}

export function hasHandledWebhookId(
  executionState: Record<string, unknown> | null,
  webhookId: string | null | undefined,
): boolean {
  if (typeof webhookId !== "string") return false;
  const normalized = webhookId.trim();
  if (!normalized) return false;
  return extractHandledWebhookIds(executionState).includes(normalized);
}

/** Appends a non-blank webhook ID once, evicting oldest entries past 64 (FIFO). */
export function withHandledWebhookId(
  executionState: Record<string, unknown> | null,
  webhookId: string | null | undefined,
): Record<string, unknown> {
  const base = executionState ?? {};
  const normalized = typeof webhookId === "string" ? webhookId.trim() : "";
  if (!normalized) return { ...base };
  const existing = extractHandledWebhookIds(base);
  if (existing.includes(normalized)) {
    return { ...base, handledWebhookIds: existing };
  }
  const next = [...existing, normalized];
  const bounded = next.length > MAX_HANDLED_WEBHOOK_IDS
    ? next.slice(next.length - MAX_HANDLED_WEBHOOK_IDS)
    : next;
  return { ...base, handledWebhookIds: bounded };
}

/** Carries over existing `handledWebhookIds` when constructing a replacement checkpoint object. */
export function preserveHandledWebhookIds(
  source: Record<string, unknown> | null | undefined,
  target: Record<string, unknown>,
): Record<string, unknown> {
  const ids = extractHandledWebhookIds(source ?? null);
  return ids.length ? { ...target, handledWebhookIds: ids } : target;
}

/** Strict single-segment OpenAI response ID (no slashes, traversal, whitespace, or extra segments). */
const RESPONSE_ID_PATTERN = /^resp_[A-Za-z0-9_-]{1,128}$/;

export function isValidResponseId(value: unknown): value is string {
  return typeof value === "string" && RESPONSE_ID_PATTERN.test(value);
}

/** Opaque non-PII correlation ID passed in OpenAI metadata.memoia_call_id. */
export const CORRELATION_METADATA_KEY = "memoia_call_id";
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

export function newCorrelationId(): string {
  return crypto.randomUUID();
}

export function isValidCorrelationId(value: unknown): value is string {
  return typeof value === "string" && CORRELATION_ID_PATTERN.test(value);
}

export const backgroundTurnPhaseSchema = z.enum([
  "prepared",
  "submitting",
  "awaiting_response",
  "processing_response",
  "unknown_submit",
]);
export type BackgroundTurnPhase = z.infer<typeof backgroundTurnPhaseSchema>;

export const backgroundTurnStateSchema = z.object({
  phase: backgroundTurnPhaseSchema,
  turnId: z.string().min(1).max(64),
  correlationId: z.string().regex(CORRELATION_ID_PATTERN),
  kind: z.enum(["fact_extraction", "agent_loop"]),
  requestedModel: z.string().min(1).max(128),
  requestedServiceTier: z.enum(["flex", "default"]),
  requestNumber: z.number().int().positive(),
  attempt: z.number().int().positive(),
  store: z.boolean(),
  inputRevision: z.string().min(1).max(64).optional(),
  appendId: z.string().uuid().optional(),
  appendGeneration: z.string().nullable().optional(),
  responseId: z.string().regex(RESPONSE_ID_PATTERN).optional(),
  previousResponseId: z.string().regex(RESPONSE_ID_PATTERN).optional(),
  submittedAt: z.string().optional(),
  nextCheckAt: z.string().optional(),
  /** Tracks whether a Flex-to-Standard fallback has already been consumed for this logical turn. */
  flexFallbackUsed: z.boolean().optional(),
});
export type BackgroundTurnState = z.infer<typeof backgroundTurnStateSchema>;

export type BackgroundOwner = {
  leaseId: string;
  runAttempt: number;
};

export type BackgroundTaskSnapshot = {
  id: string;
  type: "fact_flush" | "maintenance_flush";
  userId: string;
  projectId: string;
  executionMode: "background";
  status: "pending" | "queued" | "running" | "model_running" | "retry_wait" | "succeeded" | "failed" | "manual";
  runAttempts: number;
  failureCount: number;
  leaseId: string | null;
  leaseExpiresAt: Date | null;
  nextRunAt: Date;
  executionState: Record<string, unknown> | null;
  bizParams?: Record<string, unknown> | null;
};

export type ClaimResponseResult =
  | { task: BackgroundTaskSnapshot; owner: BackgroundOwner; duplicate?: false }
  | { duplicate: true };

/**
 * Persistence port matching the @jianify/legato 0.1.1-mvp.20 contract.
 */
export interface BackgroundTaskPort {
  readTask(id: string): Promise<BackgroundTaskSnapshot | null>;
  claimStart(id: string, leaseMs: number, initialTurn: BackgroundTurnState): Promise<{ task: BackgroundTaskSnapshot; owner: BackgroundOwner } | null>;
  reclaimExpiredStart(id: string, oldOwner: BackgroundOwner, leaseMs: number): Promise<{ task: BackgroundTaskSnapshot; owner: BackgroundOwner } | null>;
  markSubmitting(id: string, owner: BackgroundOwner, previousState: Record<string, unknown> | null, nextTurn: BackgroundTurnState): Promise<BackgroundTaskSnapshot | null>;
  isUserForgotten(task: BackgroundTaskSnapshot): Promise<boolean>;
  awaitResponse(
    task: BackgroundTaskSnapshot,
    owner: BackgroundOwner,
    params: {
      responseId: string;
      nextRunAt: Date;
      executionState?: { previous: Record<string, unknown> | null; next: Record<string, unknown> };
    },
  ): Promise<BackgroundTaskSnapshot | null>;
  claimResponse(
    id: string,
    responseId: string,
    leaseMs: number,
    options?: { webhookId?: string | null },
  ): Promise<ClaimResponseResult | null>;
  /** Advances next_run_at while staying in model_running when a polled response is still queued/in_progress. */
  deferCheck?(id: string, responseId: string, nextRunAt: Date): Promise<boolean>;
  /** Immediately expires a running lease (preserving lease_id/run_attempts/execution_state) so Cron can reclaim prepared turns. */
  yieldExpiredLease?(id: string, owner: BackgroundOwner): Promise<boolean>;
  /** Records a known responseId as non-authoritative reconciliation evidence matching exact correlationId. */
  recordPendingBindEvidence?(task: BackgroundTaskSnapshot, correlationId: string, responseId: string): Promise<boolean>;
  /** Atomically persists pendingBindResponseId and parks the task in manual(background_bind_failed). */
  persistBindFailedAtomic?(
    task: BackgroundTaskSnapshot,
    owner: BackgroundOwner,
    awaitingTurn: BackgroundTurnState,
    responseId: string,
  ): Promise<BackgroundTaskSnapshot | null>;
  /** Atomically persists pendingSyncErrorUsage (sanitized numeric usage + fallback flag) and parks in manual. */
  persistUsageUnrecordedAtomic?(
    id: string,
    owner: BackgroundOwner,
    submittingTurn: BackgroundTurnState,
    pendingUsage: Record<string, unknown>,
  ): Promise<BackgroundTaskSnapshot | null>;
  /** Promotes a manual or expired-temp running task holding pendingBindResponseId into model_running using Legato .20 methods. */
  bindPendingResponse?(
    id: string,
    responseId: string,
    nextRunAt: Date,
  ): Promise<BackgroundTaskSnapshot | null>;
  /** Clears withdrawnPendingReconcile after an explicit 4xx rejection proves the in-flight POST was not accepted. */
  settleWithdrawRejected?(id: string, correlationId: string): Promise<boolean>;
  /** Marks a best-effort cancel attempt complete for a pendingBindResponseId so Cron does not loop. */
  markPendingCancelAttempted?(id: string, responseId: string): Promise<boolean>;
  /** Atomically clears pendingSyncErrorUsage after idempotent usage backfill and optionally promotes to pending. */
  reconcilePendingSyncUsage?(
    id: string,
    correlationId: string,
    nextState: Record<string, unknown> | null,
  ): Promise<BackgroundTaskSnapshot | null>;
  assertOwned(id: string, owner: BackgroundOwner): Promise<boolean>;
  saveCheckpoint(
    id: string,
    owner: BackgroundOwner,
    previous: Record<string, unknown> | null,
    next: Record<string, unknown>,
  ): Promise<BackgroundTaskSnapshot | null>;
  complete(
    id: string,
    owner: BackgroundOwner,
    completion: { resultCode: string; result?: Record<string, unknown> | null; executionState?: Record<string, unknown> | null },
  ): Promise<BackgroundTaskSnapshot | null>;
  fail(
    id: string,
    owner: BackgroundOwner,
    failure: { code: string; retryable: boolean; manual?: boolean; retryAt?: Date },
    options?: {
      clearExecutionState?: boolean;
      known?: { type: "fact_flush" | "maintenance_flush"; executionState: Record<string, unknown> | null };
    },
  ): Promise<BackgroundTaskSnapshot | null>;
  cancel(id: string, resultCode: string): Promise<BackgroundTaskSnapshot | null>;
  lookupByResponseId(responseId: string): Promise<{
    task: BackgroundTaskSnapshot;
    operationProjectId: string;
    operationUserId: string;
    projectActive: boolean;
    userForgotten: boolean;
  } | null>;
}

export const TERMINAL_WEBHOOK_EVENTS = new Set([
  "response.completed",
  "response.failed",
  "response.incomplete",
  "response.cancelled",
] as const);

export type TerminalWebhookEvent = {
  eventId: string;
  eventType: "response.completed" | "response.failed" | "response.incomplete" | "response.cancelled";
  responseId: string;
  createdAt: number;
};

/**
 * Verifies raw request body against OPENAI_WEBHOOK_SECRET using the OpenAI SDK
 * WebCrypto verifier (300s default tolerance). Fail-closed when secret is missing.
 */
export async function verifyOpenAIWebhook(
  rawBody: string,
  headers: Headers | Record<string, string | undefined>,
  secret: string | undefined,
  toleranceSeconds = OPENAI_WEBHOOK_TOLERANCE_SECONDS,
): Promise<
  | { kind: "accepted"; event: TerminalWebhookEvent }
  | { kind: "ignored"; eventType: string }
> {
  if (!secret || !secret.trim()) {
    throw new SourceError(
      "webhook_secret_missing",
      "Webhook verification secret is not configured",
      503,
      false,
    );
  }
  const client = new OpenAI({ apiKey: "webhook-verify-only", webhookSecret: secret.trim() });
  let parsed: Record<string, unknown>;
  try {
    parsed = (await client.webhooks.unwrap(
      rawBody,
      headers as never,
      secret.trim(),
      toleranceSeconds,
    )) as unknown as Record<string, unknown>;
  } catch {
    throw new SourceError(
      "webhook_signature_invalid",
      "Webhook signature verification failed",
      401,
      false,
    );
  }
  const eventType = typeof parsed?.type === "string" ? parsed.type : "";
  if (!TERMINAL_WEBHOOK_EVENTS.has(eventType as TerminalWebhookEvent["eventType"])) {
    return { kind: "ignored", eventType };
  }
  const data = parsed?.data as Record<string, unknown> | undefined;
  const responseId = data?.id;
  if (!isValidResponseId(responseId)) {
    throw new SourceError(
      "webhook_payload_invalid",
      "Webhook response identifier is invalid",
      400,
      false,
    );
  }
  const eventId = typeof parsed.id === "string" && parsed.id.length <= 128 ? parsed.id : "";
  const createdAt = typeof parsed.created_at === "number" && Number.isFinite(parsed.created_at)
    ? parsed.created_at
    : 0;
  return {
    kind: "accepted",
    event: {
      eventId,
      eventType: eventType as TerminalWebhookEvent["eventType"],
      responseId,
      createdAt,
    },
  };
}

/**
 * Cross-checks the actual retrieved OpenAI response against the persisted turn
 * correlation ID and expected response ID. Never treats task-row self-comparison
 * as tenant proof.
 */
export function verifyResponseOwnership(
  response: Pick<OpenAI.Responses.Response, "id" | "metadata">,
  expected: { responseId: string; correlationId: string },
): boolean {
  if (!isValidResponseId(expected.responseId) || !isValidCorrelationId(expected.correlationId)) {
    return false;
  }
  if (response.id !== expected.responseId) return false;
  const meta = response.metadata;
  if (!meta || typeof meta !== "object") return false;
  return meta[CORRELATION_METADATA_KEY] === expected.correlationId;
}

/**
 * Single shared Flex -> Standard fallback qualification used by BOTH synchronous
 * submit failures and asynchronous terminal responses (response.failed / incomplete).
 */
export function canFallbackFromFlexToStandard(
  tier: "flex" | "default",
  input:
    | { source: "sync_error"; error: unknown; requestSent: boolean; timedOut: boolean }
    | { source: "async_response"; response: Pick<OpenAI.Responses.Response, "status" | "error" | "output"> },
  options: { flexFallbackUsed?: boolean; budgetExhausted?: boolean } = {},
): { fallback: boolean; skipSameTierRetry: boolean; reason: string } {
  if (tier !== "flex") {
    return { fallback: false, skipSameTierRetry: true, reason: "already_standard" };
  }
  if (options.flexFallbackUsed) {
    return { fallback: false, skipSameTierRetry: true, reason: "fallback_already_used" };
  }
  if (options.budgetExhausted) {
    return { fallback: false, skipSameTierRetry: false, reason: "budget_exhausted" };
  }

  if (input.source === "sync_error") {
    const { error, requestSent, timedOut } = input;
    if (!requestSent) {
      return { fallback: false, skipSameTierRetry: false, reason: "not_sent" };
    }
    if (isProviderQuotaError(error)) {
      return { fallback: false, skipSameTierRetry: true, reason: "quota_exhausted" };
    }
    if (!(error instanceof OpenAI.APIError)) {
      return { fallback: false, skipSameTierRetry: false, reason: "unknown_error" };
    }
    const skipSameTierRetry = error.headers?.get("x-should-retry")?.toLowerCase() === "false";
    const status = error.status ?? 0;
    const isTransient =
      timedOut ||
      error instanceof OpenAI.APIConnectionError ||
      [408, 429, 500, 502, 503, 504].includes(status) ||
      (status === 400 && error.code === "conversation_locked");
    if (!isTransient) {
      return { fallback: false, skipSameTierRetry: true, reason: `non_transient_status_${status}` };
    }
    return { fallback: true, skipSameTierRetry, reason: "transient_sync_error" };
  }

  const { response } = input;
  const outputLen = Array.isArray(response.output) ? response.output.length : 0;
  const code = response.error?.code ?? "";
  if (
    response.status === "failed" &&
    outputLen === 0 &&
    ["server_error", "rate_limit_exceeded"].includes(code)
  ) {
    return { fallback: true, skipSameTierRetry: true, reason: `async_${code}` };
  }
  return { fallback: false, skipSameTierRetry: true, reason: `async_non_fallback_${response.status ?? "unknown"}` };
}

export function computeBackgroundCheckAt(store: boolean, nowMs = Date.now()): Date {
  const interval = store ? BACKGROUND_STANDARD_CHECK_MS : BACKGROUND_SHORT_RETENTION_CHECK_MS;
  return new Date(nowMs + interval);
}

export function extractTurnState(executionState: Record<string, unknown> | null): BackgroundTurnState | null {
  if (!executionState || !("backgroundTurn" in executionState)) return null;
  const parsed = backgroundTurnStateSchema.safeParse(executionState.backgroundTurn);
  return parsed.success ? parsed.data : null;
}

export function withTurnState(
  executionState: Record<string, unknown> | null,
  turn: BackgroundTurnState,
): Record<string, unknown> {
  return { ...(executionState ?? {}), backgroundTurn: turn };
}

/**
 * Decides how to handle a 404 / response_not_found when retrieving a Background response.
 * Never blindly resubmits: checks persisted progress first, then policy, budget, expiry,
 * revision stability, and side-effect safety.
 */
export function decideMissingResponseRecovery(params: {
  alreadyPersisted: boolean;
  policyRetryable: boolean;
  failureCount: number;
  failureLimit: number | null;
  inputExpired: boolean;
  revisionMatches: boolean;
  safeToReplay: boolean;
}): "already_completed" | "retry_turn" | "input_expired" | "manual_review" {
  if (params.alreadyPersisted) return "already_completed";
  if (params.inputExpired) return "input_expired";
  if (!params.revisionMatches || !params.safeToReplay || !params.policyRetryable) {
    return "manual_review";
  }
  if (params.failureLimit !== null && params.failureCount + 1 >= params.failureLimit) {
    return "manual_review";
  }
  return "retry_turn";
}

/**
 * Decides what to do when a previous submission phase is missing or stuck in `submitting`
 * (including a crash before the HTTP bytes left the process). Never auto-resends!
 */
export function decideSubmitPhaseAction(
  turn: BackgroundTurnState | null,
): "proceed_submit" | "await_existing" | "reconcile_unknown" {
  if (!turn) return "reconcile_unknown";
  if (turn.phase === "prepared") return "proceed_submit";
  if (turn.phase === "awaiting_response" && turn.responseId) return "await_existing";
  // "submitting", "unknown_submit", "processing_response", or missing responseId: never auto-resend.
  return "reconcile_unknown";
}

/** Controlled observability wrapper for Background SDK calls; never logs response IDs, bodies, or credentials. */
async function observeBackgroundCall<T>(
  meta: {
    client: object;
    operation: "responses.create" | "responses.retrieve" | "responses.cancel";
    routeTemplate: "/v1/responses" | "/v1/responses/:id" | "/v1/responses/:id/cancel";
    operationId?: string;
    projectId?: string;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = performance.now();
  const providerCallId = crypto.randomUUID();
  const transport = getOpenAIClientTransport(meta.client) ?? null;
  try {
    const value = await fn();
    emitStructuredLog({
      event: "provider.call",
      provider_call_id: providerCallId,
      provider: "openai",
      kind: "responses_background",
      operation: meta.operation,
      transport,
      http_method: meta.operation === "responses.retrieve" ? "GET" : "POST",
      route_template: meta.routeTemplate,
      project_id: meta.projectId ?? null,
      operation_id: meta.operationId ?? null,
      http_status: 200,
      duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      outcome: "ok",
    });
    return value;
  } catch (error) {
    const status = error instanceof OpenAI.APIError ? (error.status ?? null) : null;
    const errorCode =
      error instanceof OpenAI.APIError
        ? (typeof error.code === "string" ? error.code : `http_${status ?? "unknown"}`)
        : error instanceof Error
          ? error.name
          : "unknown_error";
    emitStructuredLog({
      event: "provider.call",
      provider_call_id: providerCallId,
      provider: "openai",
      kind: "responses_background",
      operation: meta.operation,
      transport,
      http_method: meta.operation === "responses.retrieve" ? "GET" : "POST",
      route_template: meta.routeTemplate,
      project_id: meta.projectId ?? null,
      operation_id: meta.operationId ?? null,
      http_status: status,
      error_code: errorCode,
      duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      outcome: "error",
    }, "error");
    throw error;
  }
}

export function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof OpenAI.APIError)) return false;
  if (error.code === "response_not_found") return true;
  if (error.status !== 404) return false;
  // Require explicit response-missing semantics; reject "Project not found", "Model not found", HTML 404, etc.
  const msg = String(error.message ?? "").toLowerCase();
  const isInvalidReq = error.type === "invalid_request_error";
  return isInvalidReq && /\bresponse\b/.test(msg) && /\bnot found\b/.test(msg);
}

function isTerminalResponse(response: OpenAI.Responses.Response, responseId: string) {
  return response.id === responseId && (
    response.status === "cancelled" || response.status === "completed" ||
    response.status === "failed" || response.status === "incomplete"
  );
}

/** Post-commit best-effort cancel; never throws and never blocks local withdrawal or forgetting. */
export async function cancelResponseBestEffort(
  client: Pick<OpenAI, "responses">,
  responseId: string | null | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!isValidResponseId(responseId)) return false;
  try {
    const response = await observeBackgroundCall(
      { client, operation: "responses.cancel", routeTemplate: "/v1/responses/:id/cancel" },
      () => client.responses.cancel(responseId, signal ? { signal } : undefined),
    );
    return isTerminalResponse(response, responseId);
  } catch {
    return false;
  }
}

/** A cancel can race completion or lose its reply. A failed GET (including 404) proves nothing. */
export async function cancelAndConfirmTerminal(client: Pick<OpenAI, "responses">, responseId: string) {
  if (!isValidResponseId(responseId)) return false;
  if (await cancelResponseBestEffort(client, responseId, AbortSignal.timeout(5_000))) return true;
  try {
    const response = await observeBackgroundCall(
      { client, operation: "responses.retrieve", routeTemplate: "/v1/responses/:id" },
      () => client.responses.retrieve(responseId, { maxRetries: 0, signal: AbortSignal.timeout(5_000) }),
    );
    return isTerminalResponse(response, responseId);
  } catch {
    return false;
  }
}

export function clampBackgroundLeaseMs(requestedMs: number): number {
  if (!Number.isFinite(requestedMs) || requestedMs <= 0) return BACKGROUND_WEBHOOK_CALLBACK_LEASE_MS;
  return Math.min(Math.floor(requestedMs), BACKGROUND_MAX_LEASE_MS);
}

export type BackgroundSubmitOutcome =
  | { kind: "submitted"; responseId: string; task: BackgroundTaskSnapshot; turn: BackgroundTurnState }
  | { kind: "already_in_flight"; reason: "not_prepared" | "cas_conflict" | "unknown_submit" }
  | { kind: "bind_failed"; responseId: string; turn: BackgroundTurnState; error: unknown }
  | { kind: "sync_usage_unrecorded"; turn: BackgroundTurnState; error: unknown }
  | { kind: "unknown_submit"; turn: BackgroundTurnState; error: unknown }
  | { kind: "sync_fallback_needed"; turn: BackgroundTurnState; error: unknown; skipSameTierRetry: boolean }
  | { kind: "sync_failed"; turn: BackgroundTurnState; error: unknown };

/**
 * Two-phase Background submission:
 * 1) Only current owner may conditionally transition `phase: "prepared"` -> `"submitting"`.
 * 2) External POST /v1/responses runs strictly AFTER that DB commit, with maxRetries=0.
 * 3) On confirmed responseId, binds via awaitBackgroundResponseInTx; retries bind on transient DB error
 *    and re-reads on CAS conflict WITHOUT re-sending.
 * 4) Uncertain submit outcomes stay in `unknown_submit` / manual review without blind resend.
 */
export async function submitBackgroundTurn(params: {
  port: BackgroundTaskPort;
  client: Pick<OpenAI, "responses">;
  taskId: string;
  owner: BackgroundOwner;
  executionState: Record<string, unknown> | null;
  buildRequest: (turn: BackgroundTurnState) => OpenAI.Responses.ResponseCreateParamsNonStreaming;
  onSyncErrorUsage?: (error: InstanceType<typeof OpenAI.APIError>, turn: BackgroundTurnState) => Promise<void>;
  extractUsage?: (error: unknown) => unknown;
  bindRetries?: number;
  waitUntil?: (work: Promise<void>) => void;
}): Promise<BackgroundSubmitOutcome> {
  const { port, client, taskId, owner, executionState, buildRequest } = params;
  const turn = extractTurnState(executionState);
  const action = decideSubmitPhaseAction(turn);
  if (action !== "proceed_submit" || !turn) {
    return {
      kind: "already_in_flight",
      reason: action === "reconcile_unknown" ? "unknown_submit" : "not_prepared",
    };
  }

  // Decision e7263: every NEW Fact extraction Background physical submit uses explicit store:true,
  // including when resuming an old pre-upgrade prepared checkpoint that recorded store:false.
  const effectiveStore = turn.kind === "fact_extraction" ? true : turn.store;
  const submittingTurn: BackgroundTurnState = {
    ...turn,
    store: effectiveStore,
    phase: "submitting",
    submittedAt: new Date().toISOString(),
  };
  const marked = await port.markSubmitting(
    taskId,
    owner,
    executionState,
    submittingTurn,
  );
  if (!marked) {
    // Lost prepared race or ownership; another owner won or state changed. Do NOT send!
    return { kind: "already_in_flight", reason: "cas_conflict" };
  }

  const body = buildRequest(submittingTurn);
  const outbound: OpenAI.Responses.ResponseCreateParamsNonStreaming = {
    ...body,
    background: true,
    store: submittingTurn.store,
    metadata: {
      ...(body.metadata ?? {}),
      [CORRELATION_METADATA_KEY]: submittingTurn.correlationId,
    },
  };

  let response: OpenAI.Responses.Response;
  try {
    response = await observeBackgroundCall(
      { client, operation: "responses.create", routeTemplate: "/v1/responses", operationId: taskId },
      () => client.responses.create(outbound, { maxRetries: 0 }),
    );
  } catch (error) {
    const decision = canFallbackFromFlexToStandard(
      submittingTurn.requestedServiceTier,
      { source: "sync_error", error, requestSent: true, timedOut: error instanceof OpenAI.APIConnectionTimeoutError },
      { flexFallbackUsed: submittingTurn.flexFallbackUsed },
    );
    // Network/timeout/unknown outcomes may already have been accepted server-side.
    // Only explicit HTTP status errors prove OpenAI rejected the request before creating a response.
    const confirmedNotAccepted =
      error instanceof OpenAI.APIError &&
      typeof error.status === "number" &&
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 408;

    if (error instanceof OpenAI.APIError && params.onSyncErrorUsage) {
      try {
        await params.onSyncErrorUsage(error, submittingTurn);
      } catch (usageError) {
        // Never swallow sync error usage persistence failure or silently rotate correlationId!
        const numericUsage = params.extractUsage ? (params.extractUsage(error) ?? null) : null;
        const pendingUsage: Record<string, unknown> = {
          correlationId: submittingTurn.correlationId,
          kind: submittingTurn.kind,
          model: submittingTurn.requestedModel,
          serviceTier: submittingTurn.requestedServiceTier,
          usage: numericUsage,
          fallbackToStandard: confirmedNotAccepted && decision.fallback,
          occurredAt: new Date().toISOString(),
        };
        if (port.persistUsageUnrecordedAtomic) {
          await port.persistUsageUnrecordedAtomic(taskId, owner, submittingTurn, pendingUsage).catch(() => null);
        } else {
          const nextState: Record<string, unknown> = {
            ...withTurnState(executionState, { ...submittingTurn, phase: "unknown_submit" }),
            pendingSyncErrorUsage: pendingUsage,
          };
          await port.saveCheckpoint(
            taskId,
            owner,
            withTurnState(executionState, submittingTurn),
            nextState,
          ).catch(() => null);
          await port.fail(taskId, owner, {
            code: "background_usage_unrecorded",
            retryable: false,
            manual: true,
          }).catch(() => null);
        }
        return { kind: "sync_usage_unrecorded", turn: submittingTurn, error: usageError };
      }
    }

    if (!confirmedNotAccepted) {
      const unknownTurn: BackgroundTurnState = { ...submittingTurn, phase: "unknown_submit" };
      await port.saveCheckpoint(
        taskId,
        owner,
        withTurnState(executionState, submittingTurn),
        withTurnState(executionState, unknownTurn),
      ).catch(() => null);
      await port.fail(taskId, owner, {
        code: "background_submit_unknown",
        retryable: false,
        manual: true,
      }).catch(() => null);
      return { kind: "unknown_submit", turn: unknownTurn, error };
    }
    // If segment A was withdrawn while this POST was in flight, explicit 4xx proves it was NOT accepted:
    // unblock the legal remaining segment instead of staying stuck in background_submit_unknown.
    const withdrawSettled = await port.settleWithdrawRejected?.(taskId, submittingTurn.correlationId).catch(() => false);
    if (withdrawSettled) {
      return { kind: "already_in_flight", reason: "cas_conflict" };
    }
    if (decision.fallback) {
      return {
        kind: "sync_fallback_needed",
        turn: submittingTurn,
        error,
        skipSameTierRetry: decision.skipSameTierRetry,
      };
    }
    return { kind: "sync_failed", turn: submittingTurn, error };
  }

  if (!isValidResponseId(response?.id)) {
    const unknownTurn: BackgroundTurnState = { ...submittingTurn, phase: "unknown_submit" };
    await port.saveCheckpoint(
      taskId,
      owner,
      withTurnState(executionState, submittingTurn),
      withTurnState(executionState, unknownTurn),
    ).catch(() => null);
    await port.fail(taskId, owner, {
      code: "background_submit_unknown",
      retryable: false,
      manual: true,
    }).catch(() => null);
    return { kind: "unknown_submit", turn: unknownTurn, error: new Error("Missing valid response ID") };
  }

  const responseId = response.id;
  if (responseId === owner.leaseId) {
    // Legato .20 forbids handing off to the same response ID.
    return { kind: "already_in_flight", reason: "cas_conflict" };
  }
  const nextRunAt = computeBackgroundCheckAt(submittingTurn.store);
  const awaitingTurn: BackgroundTurnState = {
    ...submittingTurn,
    phase: "awaiting_response",
    responseId,
    nextCheckAt: nextRunAt.toISOString(),
  };
  const nextState = withTurnState(executionState, awaitingTurn);
  const maxBindRetries = params.bindRetries ?? 2;
  let lastError: unknown;
  let casConflict = false;

  for (let attempt = 0; attempt <= maxBindRetries; attempt++) {
    try {
      const bound = await port.awaitResponse(marked, owner, {
        responseId,
        nextRunAt,
        executionState: {
          previous: withTurnState(executionState, submittingTurn),
          next: nextState,
        },
      });
      if (bound) {
        return { kind: "submitted", responseId, task: bound, turn: awaitingTurn };
      }
      // CAS conflict (e.g. slow success past lease expiry): re-read without re-sending or overwriting a newer turn.
      const latest = await port.readTask(taskId);
      if (latest && latest.leaseId === responseId && latest.status === "model_running") {
        return { kind: "submitted", responseId, task: latest, turn: awaitingTurn };
      }
      if (latest?.leaseId === responseId || latest?.executionState?.pendingBindResponseId === responseId) {
        return { kind: "already_in_flight", reason: "cas_conflict" };
      }
      casConflict = true;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  const pending = await port.recordPendingBindEvidence?.(marked, submittingTurn.correlationId, responseId).catch(() => false);
  const parked = !casConflict && await port.persistBindFailedAtomic?.(marked, owner, awaitingTurn, responseId).catch(() => null);
  if (!pending && !parked) {
    await cancelIfForgotten(port, marked, client, responseId, params.waitUntil);
  }
  return casConflict
    ? { kind: "already_in_flight", reason: "cas_conflict" }
    : { kind: "bind_failed", responseId, turn: awaitingTurn, error: lastError };
}

// A lost lease or a missing task alone says nothing about permanent forgetting.
// Finish the standalone read before the invocation closes its pool. Only HTTP runs detached.
async function cancelIfForgotten(
  port: BackgroundTaskPort,
  task: BackgroundTaskSnapshot,
  client: Pick<OpenAI, "responses">,
  responseId: string,
  waitUntil?: (work: Promise<void>) => void,
) {
  if (!await port.isUserForgotten(task).catch(() => false)) return;
  const work = cancelResponseBestEffort(client, responseId, AbortSignal.timeout(5_000)).then(() => {});
  waitUntil?.(work);
}

export type WakeupHandlerResult = {
  outcome:
    | "ignored"
    | "ack_duplicate"
    | "still_in_progress"
    | "rejected_mismatch"
    | "rejected_tenant"
    | "processed"
    | "recovered_missing"
    | "settled_retry_wait"
    | "settled_failed"
    | "lease_lost"
    | "manual_review";
};

export type TerminalFailureClassification = {
  code: string;
  retryable: boolean;
  manual?: boolean;
  clearExecutionState?: boolean;
};

function defaultClassifyTerminalError(
  error: unknown,
  task: BackgroundTaskSnapshot,
): TerminalFailureClassification {
  if (error instanceof SourceError) {
    return {
      code: error.code,
      retryable: error.retryable,
      clearExecutionState: error.code === "maintenance_read_conflict",
    };
  }
  return {
    code: task.type === "fact_flush" ? "fact_flush_failed" : "maintenance_failed",
    retryable: true,
  };
}

export type BackgroundAttemptTrigger = "start" | "response_callback" | "reclaim";

export type BackgroundAttemptHandle = {
  attemptId: string;
  attempt: number;
  ensureRestored: (reason: "missing_source" | "input_changed" | "source_read_failed") => void;
  finish: (outcome: string) => void;
  stop: (outcome: "lease_lost" | "stopped" | "error") => void;
};

/**
 * Shared terminal response processing for both verified Webhook delivery and
 * 5-minute Cron reconciliation. Verifies trusted tenant state + retrieved response
 * metadata.memoia_call_id before invoking domain handling.
 */
export async function processBackgroundResponse(params: {
  port: BackgroundTaskPort;
  client: Pick<OpenAI, "responses">;
  taskId: string;
  responseId: string;
  leaseMs: number;
  /** Normalized `webhook-id` from a verified webhook; `null` for 5-minute reconcile or blank header. */
  webhookId?: string | null;
  /** True only when invoked from a verified terminal Webhook event. */
  verifiedTerminal?: boolean;
  expectedTenant: { projectId: string; userId: string; projectActive: boolean; userForgotten: boolean };
  /** Re-reads authoritative tenant/project/tombstone state after slow external GET before applying writes. */
  refreshTenant?: () => Promise<{ projectId: string; userId: string; projectActive: boolean; userForgotten: boolean } | null>;
  classifyTerminalError?: (error: unknown, task: BackgroundTaskSnapshot) => TerminalFailureClassification;
  onClaimed?: (ctx: { task: BackgroundTaskSnapshot; owner: BackgroundOwner; trigger: "response_callback" | "reclaim" }) => BackgroundAttemptHandle;
  onPreparedOwner?: (ctx: { task: BackgroundTaskSnapshot; owner: BackgroundOwner; turn: BackgroundTurnState; attempt?: BackgroundAttemptHandle }) => Promise<void>;
  onTerminalResponse: (ctx: {
    task: BackgroundTaskSnapshot;
    owner: BackgroundOwner;
    turn: BackgroundTurnState;
    response: OpenAI.Responses.Response;
    attempt?: BackgroundAttemptHandle;
  }) => Promise<void>;
  onMissingResponse: (ctx: {
    task: BackgroundTaskSnapshot;
    owner: BackgroundOwner;
    turn: BackgroundTurnState;
    error: unknown;
    attempt?: BackgroundAttemptHandle;
  }) => Promise<"already_completed" | "retry_turn" | "input_expired" | "manual_review">;
}): Promise<WakeupHandlerResult> {
  const { port, client, taskId, responseId, expectedTenant } = params;
  if (!isValidResponseId(responseId)) return { outcome: "ignored" };
  if (expectedTenant.userForgotten) {
    await cancelResponseBestEffort(client, responseId);
    return { outcome: "rejected_tenant" };
  }
  if (!expectedTenant.projectActive) {
    // Project suspended: pause polling without cancelling the response so resume can proceed later.
    await port.deferCheck?.(taskId, responseId, new Date(Date.now() + BACKGROUND_STANDARD_CHECK_MS));
    return { outcome: "still_in_progress" };
  }

  // Retrieve first (outside DB tx) when invoked from polling on `model_running` so
  // `claimBackgroundResponseInTx` is called ONLY for verified terminal responses (or 404).
  const initialTask = params.verifiedTerminal ? null : await port.readTask(taskId);
  let preRetrieved: OpenAI.Responses.Response | undefined;
  let preMissingError: unknown;
  if (initialTask?.status === "model_running" && initialTask.leaseId === responseId) {
    try {
      const probed = await observeBackgroundCall(
        { client, operation: "responses.retrieve", routeTemplate: "/v1/responses/:id", operationId: taskId, projectId: expectedTenant.projectId },
        () => client.responses.retrieve(responseId, { maxRetries: 0 }),
      );
      if (probed.status === "queued" || probed.status === "in_progress") {
        await port.deferCheck?.(taskId, responseId, computeBackgroundCheckAt(extractTurnState(initialTask.executionState)?.store ?? false));
        return { outcome: "still_in_progress" };
      }
      preRetrieved = probed;
    } catch (error) {
      if (!isNotFoundError(error)) {
        // Rotate failing responses so 50 persistent 503s never starve healthy tasks behind them.
        await port.deferCheck?.(taskId, responseId, new Date(Date.now() + BACKGROUND_STANDARD_CHECK_MS)).catch(() => false);
        throw error;
      }
      preMissingError = error;
    }
  }

  const normalizedWebhookId =
    typeof params.webhookId === "string" && params.webhookId.trim()
      ? params.webhookId.trim()
      : null;
  const claimed = await port.claimResponse(
    taskId,
    responseId,
    clampBackgroundLeaseMs(params.leaseMs),
    { webhookId: normalizedWebhookId },
  );
  if (!claimed) {
    return { outcome: "ack_duplicate" };
  }
  if (claimed.duplicate) {
    return { outcome: "ignored" };
  }

  const { task, owner } = claimed;
  const trigger: "response_callback" | "reclaim" = params.verifiedTerminal ? "response_callback" : "reclaim";
  const attempt = params.onClaimed?.({ task, owner, trigger });
  const finishFailed = (failed: BackgroundTaskSnapshot | null) => {
    attempt?.ensureRestored("missing_source");
    if (failed) attempt?.finish(failed.status);
    else attempt?.stop("lease_lost");
  };
  if (
    task.executionMode !== "background" ||
    task.projectId !== expectedTenant.projectId ||
    task.userId !== expectedTenant.userId ||
    task.leaseId !== responseId
  ) {
    attempt?.ensureRestored("missing_source");
    attempt?.stop("lease_lost");
    await cancelResponseBestEffort(client, responseId);
    return { outcome: "rejected_tenant" };
  }

  const turn = extractTurnState(task.executionState);
  if (!turn || !isValidCorrelationId(turn.correlationId)) {
    const failed = await port.fail(
      task.id,
      owner,
      {
        code: "background_turn_missing",
        retryable: false,
        manual: true,
      },
      { known: { type: task.type, executionState: task.executionState } },
    );
    finishFailed(failed);
    return { outcome: failed ? "manual_review" : "lease_lost" };
  }

  // Post-claim authoritative phase & responseId check (shared by BOTH Webhook and Cron):
  // never re-retrieve an earlier responseId against a newer prepared/submitting turn.
  if (turn.phase === "submitting" || turn.phase === "unknown_submit") {
    const failed = await port.fail(
      task.id,
      owner,
      {
        code: "background_submit_unknown",
        retryable: false,
        manual: true,
      },
      { known: { type: task.type, executionState: task.executionState } },
    );
    finishFailed(failed);
    return { outcome: failed ? "manual_review" : "lease_lost" };
  }
  if (turn.phase === "prepared") {
    if (params.onPreparedOwner) {
      await params.onPreparedOwner({ task, owner, turn, attempt });
      return { outcome: "processed" };
    }
    // Race guard: never leave an expired prepared turn extended for 90s by a late R1 webhook.
    await port.yieldExpiredLease?.(task.id, owner);
    attempt?.ensureRestored("missing_source");
    attempt?.stop("stopped");
    return { outcome: "ack_duplicate" };
  }
  if (turn.responseId && turn.responseId !== responseId) {
    attempt?.ensureRestored("missing_source");
    attempt?.finish("ignored");
    return { outcome: "ignored" };
  }

  const settleOwnedFailure = async (error: unknown): Promise<WakeupHandlerResult> => {
    if (error instanceof TaskYield || error instanceof TaskLeaseLost) {
      attempt?.ensureRestored("missing_source");
      attempt?.stop(error instanceof TaskLeaseLost ? "lease_lost" : "stopped");
      return { outcome: "lease_lost" };
    }
    const latest = await port.readTask(task.id);
    if (
      !latest ||
      latest.status !== "running" ||
      latest.leaseId !== owner.leaseId ||
      latest.runAttempts !== owner.runAttempt
    ) {
      attempt?.ensureRestored("missing_source");
      attempt?.stop("lease_lost");
      return { outcome: "lease_lost" };
    }
    const latestTurn = extractTurnState(latest.executionState);
    if (latestTurn?.phase === "submitting" || latestTurn?.phase === "unknown_submit") {
      const parked = await port.fail(
        task.id,
        owner,
        {
          code: "background_submit_unknown",
          retryable: false,
          manual: true,
        },
        { known: { type: latest.type, executionState: latest.executionState } },
      );
      finishFailed(parked);
      return { outcome: parked ? "manual_review" : "lease_lost" };
    }
    const classified = (params.classifyTerminalError ?? defaultClassifyTerminalError)(error, latest);
    const failed = await port.fail(
      task.id,
      owner,
      {
        code: classified.code,
        retryable: classified.retryable,
        ...(classified.manual ? { manual: true } : {}),
      },
      classified.clearExecutionState
        ? { clearExecutionState: true }
        : { known: { type: latest.type, executionState: latest.executionState } },
    );
    finishFailed(failed);
    if (!failed) return { outcome: "lease_lost" };
    if (failed.status === "retry_wait") return { outcome: "settled_retry_wait" };
    if (failed.status === "manual") return { outcome: "manual_review" };
    return { outcome: "settled_failed" };
  };

  let response: OpenAI.Responses.Response;
  try {
    if (preMissingError) throw preMissingError;
    response =
      preRetrieved ??
      (await observeBackgroundCall(
        { client, operation: "responses.retrieve", routeTemplate: "/v1/responses/:id", operationId: task.id, projectId: expectedTenant.projectId },
        () => client.responses.retrieve(responseId, { maxRetries: 0 }),
      ));
  } catch (error) {
    if (isNotFoundError(error)) {
      try {
        const action = await params.onMissingResponse({ task, owner, turn, error, attempt });
        if (action === "manual_review") {
          const failed = await port.fail(
            task.id,
            owner,
            {
              code: "background_response_expired",
              retryable: false,
              manual: true,
            },
            { known: { type: task.type, executionState: task.executionState } },
          );
          finishFailed(failed);
          return { outcome: failed ? "manual_review" : "lease_lost" };
        }
        if (action === "input_expired") {
          const failed = await port.fail(
            task.id,
            owner,
            {
              code: "input_required",
              retryable: false,
            },
            { known: { type: task.type, executionState: task.executionState } },
          );
          finishFailed(failed);
          return { outcome: failed ? "recovered_missing" : "lease_lost" };
        }
        return { outcome: "recovered_missing" };
      } catch (missingError) {
        return settleOwnedFailure(missingError);
      }
    }
    attempt?.ensureRestored("missing_source");
    attempt?.stop("error");
    // Transient retrieve failure: defer check so failing ID rotates behind healthy tasks.
    await port.deferCheck?.(task.id, responseId, new Date(Date.now() + BACKGROUND_STANDARD_CHECK_MS)).catch(() => false);
    throw error;
  }

  // Re-check authoritative tenant/project/tombstone state after external GET completes.
  if (params.refreshTenant) {
    const fresh = await params.refreshTenant();
    if (!fresh) {
      attempt?.ensureRestored("missing_source");
      attempt?.finish("ignored");
      return { outcome: "ignored" };
    }
    if (fresh.userForgotten || fresh.projectId !== task.projectId || fresh.userId !== task.userId) {
      attempt?.ensureRestored("missing_source");
      attempt?.stop("lease_lost");
      await cancelResponseBestEffort(client, responseId);
      return { outcome: "rejected_tenant" };
    }
    if (!fresh.projectActive) {
      await port.yieldExpiredLease?.(task.id, owner);
      attempt?.ensureRestored("missing_source");
      attempt?.stop("stopped");
      return { outcome: "still_in_progress" };
    }
  }

  if (!verifyResponseOwnership(response, { responseId, correlationId: turn.correlationId })) {
    // Validly signed or retrieved response does not belong to this exact turn. Never apply or bill!
    const failed = await port.fail(
      task.id,
      owner,
      {
        code: "background_response_mismatch",
        retryable: false,
        manual: true,
      },
      { known: { type: task.type, executionState: task.executionState } },
    );
    finishFailed(failed);
    return { outcome: failed ? "rejected_mismatch" : "lease_lost" };
  }

  if (response.status === "queued" || response.status === "in_progress") {
    // Non-terminal response reached after claim: defer without calling awaitBackgroundResponseInTx
    // with the same response ID (Legato .20 forbids same-ID handoff).
    const nextRunAt = computeBackgroundCheckAt(turn.store);
    await port.saveCheckpoint(
      task.id,
      owner,
      task.executionState,
      withTurnState(task.executionState, { ...turn, nextCheckAt: nextRunAt.toISOString() }),
    );
    await port.deferCheck?.(task.id, responseId, nextRunAt);
    attempt?.ensureRestored("missing_source");
    attempt?.finish("still_in_progress");
    return { outcome: "still_in_progress" };
  }

  try {
    await params.onTerminalResponse({ task, owner, turn, response, attempt });
    return { outcome: "processed" };
  } catch (error) {
    return settleOwnedFailure(error);
  }
}

/**
 * Handles an incoming verified webhook event after raw-body signature verification.
 * Looks up the task row by responseId, cross-checks trusted operation/project/user
 * records, and delegates to processBackgroundResponse.
 */
export async function handleBackgroundWebhook(params: {
  port: BackgroundTaskPort;
  client: Pick<OpenAI, "responses">;
  rawBody: string;
  headers: Headers | Record<string, string | undefined>;
  webhookSecret: string | undefined;
  toleranceSeconds?: number;
  leaseMs?: number;
  afterVerify?: () => void | Promise<void>;
  classifyTerminalError?: Parameters<typeof processBackgroundResponse>[0]["classifyTerminalError"];
  onClaimed?: Parameters<typeof processBackgroundResponse>[0]["onClaimed"];
  onBindHandoff?: (ctx: { task: BackgroundTaskSnapshot; owner: BackgroundOwner; trigger: "response_callback" | "reclaim" }) => void;
  onTerminalResponse: Parameters<typeof processBackgroundResponse>[0]["onTerminalResponse"];
  onMissingResponse: Parameters<typeof processBackgroundResponse>[0]["onMissingResponse"];
}): Promise<WakeupHandlerResult> {
  const verified = await verifyOpenAIWebhook(
    params.rawBody,
    params.headers,
    params.webhookSecret,
    params.toleranceSeconds,
  );
  if (verified.kind === "ignored") {
    return { outcome: "ignored" };
  }
  await params.afterVerify?.();
  const webhookId = normalizeWebhookId(params.headers);
  const { responseId } = verified.event;
  const found = await params.port.lookupByResponseId(responseId);
  if (!found) {
    // Forgotten user, canceled task, superseded turn, or unrelated webhook event: ACK 200.
    return { outcome: "ignored" };
  }
  const { task, operationProjectId, operationUserId, projectActive, userForgotten } = found;
  if (
    task.executionMode !== "background" ||
    task.projectId !== operationProjectId ||
    task.userId !== operationUserId
  ) {
    return { outcome: "rejected_tenant" };
  }
  let effectiveTask = task;
  if (task.leaseId !== responseId) {
    const state = task.executionState as Record<string, unknown> | null;
    if (
      state?.pendingBindResponseId !== responseId ||
      state?.withdrawnPendingReconcile === true ||
      state?.inputExpired === true
    ) {
      return { outcome: "rejected_tenant" };
    }
    if (!projectActive || userForgotten) {
      if (userForgotten) await cancelResponseBestEffort(params.client, responseId);
      return userForgotten ? { outcome: "rejected_tenant" } : { outcome: "still_in_progress" };
    }
    const storeFlag = extractTurnState(task.executionState)?.store ?? false;
    const bound = await params.port.bindPendingResponse?.(
      task.id,
      responseId,
      computeBackgroundCheckAt(storeFlag),
    );
    if (!bound) return { outcome: "ack_duplicate" };
    if (bound.runAttempts !== task.runAttempts) {
      params.onBindHandoff?.({
        task: bound,
        owner: { leaseId: responseId, runAttempt: bound.runAttempts },
        trigger: "response_callback",
      });
    }
    effectiveTask = bound;
  }
  // Never claim or extend a lease when the task has already advanced to the next `prepared` turn.
  if (extractTurnState(effectiveTask.executionState)?.phase === "prepared") {
    // Preserve priority of suspended/forgotten business rejections over dedup.
    if (projectActive && !userForgotten && webhookId && hasHandledWebhookId(effectiveTask.executionState, webhookId)) {
      return { outcome: "ignored" };
    }
    return { outcome: "ack_duplicate" };
  }
  return processBackgroundResponse({
    port: params.port,
    client: params.client,
    taskId: effectiveTask.id,
    responseId,
    leaseMs: params.leaseMs ?? BACKGROUND_WEBHOOK_CALLBACK_LEASE_MS,
    webhookId,
    verifiedTerminal: true,
    expectedTenant: {
      projectId: operationProjectId,
      userId: operationUserId,
      projectActive,
      userForgotten,
    },
    refreshTenant: async () => {
      const latest = await params.port.lookupByResponseId(responseId);
      if (!latest) return null;
      return {
        projectId: latest.operationProjectId,
        userId: latest.operationUserId,
        projectActive: latest.projectActive,
        userForgotten: latest.userForgotten,
      };
    },
    classifyTerminalError: params.classifyTerminalError,
    onClaimed: params.onClaimed,
    onTerminalResponse: params.onTerminalResponse,
    onMissingResponse: params.onMissingResponse,
  });
}

/**
 * 5-minute Cron reconciliation for a single Background task:
 * - If `running` expired with a temporary (non-`resp_`) lease: uses reclaimExpiredStart
 *   (NOT claimResponse or claimStart!). Only explicit `prepared` may re-enter submit.
 *   `submitting` / missing phase stays unknown without auto-resend.
 * - If `model_running` (due) or expired `running` holding a `resp_` ID: retrieves and
 *   processes via processBackgroundResponse.
 */
export async function reconcileBackgroundTask(params: {
  port: BackgroundTaskPort;
  client: Pick<OpenAI, "responses">;
  task: BackgroundTaskSnapshot;
  leaseMs: number;
  expectedTenant: { projectId: string; userId: string; projectActive: boolean; userForgotten: boolean };
  refreshTenant?: () => Promise<{ projectId: string; userId: string; projectActive: boolean; userForgotten: boolean } | null>;
  classifyTerminalError?: Parameters<typeof processBackgroundResponse>[0]["classifyTerminalError"];
  onClaimed?: Parameters<typeof processBackgroundResponse>[0]["onClaimed"];
  onPreparedOwner: (ctx: { task: BackgroundTaskSnapshot; owner: BackgroundOwner; turn: BackgroundTurnState; attempt?: BackgroundAttemptHandle }) => Promise<void>;
  onTerminalResponse: Parameters<typeof processBackgroundResponse>[0]["onTerminalResponse"];
  onMissingResponse: Parameters<typeof processBackgroundResponse>[0]["onMissingResponse"];
}): Promise<WakeupHandlerResult> {
  const { port, task, leaseMs } = params;
  if (task.executionMode !== "background" || !task.leaseId) {
    return { outcome: "ignored" };
  }

  if (isValidResponseId(task.leaseId) && (task.status === "model_running" || task.status === "running")) {
    // If a `running` slice expired while holding a prior response ID, inspect the turn phase first!
    // Never re-retrieve/re-execute an already-processed response or blindly re-send a `submitting` turn.
    if (task.status === "running") {
      const turn = extractTurnState(task.executionState);
      if (turn && (turn.phase === "submitting" || turn.phase === "unknown_submit")) {
        const reclaimed = await port.claimResponse(task.id, task.leaseId, clampBackgroundLeaseMs(leaseMs), {
          webhookId: null,
        });
        if (!reclaimed || reclaimed.duplicate) return { outcome: "ack_duplicate" };
        const attempt = params.onClaimed?.({ task: reclaimed.task, owner: reclaimed.owner, trigger: "reclaim" });
        const failed = await port.fail(
          reclaimed.task.id,
          reclaimed.owner,
          {
            code: "background_submit_unknown",
            retryable: false,
            manual: true,
          },
          { known: { type: reclaimed.task.type, executionState: reclaimed.task.executionState } },
        );
        attempt?.ensureRestored("missing_source");
        if (failed) attempt?.finish(failed.status);
        else attempt?.stop("lease_lost");
        return { outcome: failed ? "manual_review" : "lease_lost" };
      }
      if (turn && turn.phase === "prepared") {
        const reclaimed = await port.claimResponse(task.id, task.leaseId, clampBackgroundLeaseMs(leaseMs), {
          webhookId: null,
        });
        if (!reclaimed || reclaimed.duplicate) return { outcome: "ack_duplicate" };
        const attempt = params.onClaimed?.({ task: reclaimed.task, owner: reclaimed.owner, trigger: "reclaim" });
        await params.onPreparedOwner({ task: reclaimed.task, owner: reclaimed.owner, turn, attempt });
        return { outcome: "processed" };
      }
    }
    return processBackgroundResponse({
      port,
      client: params.client,
      taskId: task.id,
      responseId: task.leaseId,
      leaseMs,
      webhookId: null,
      expectedTenant: params.expectedTenant,
      refreshTenant: params.refreshTenant,
      classifyTerminalError: params.classifyTerminalError,
      onClaimed: params.onClaimed,
      onPreparedOwner: params.onPreparedOwner,
      onTerminalResponse: params.onTerminalResponse,
      onMissingResponse: params.onMissingResponse,
    });
  }

  // Initial temporary lease expired while running (non-response leaseId):
  if (task.status === "running" && !isValidResponseId(task.leaseId)) {
    if (!params.expectedTenant.projectActive || params.expectedTenant.userForgotten) {
      return { outcome: "ignored" };
    }
    const reclaimed = await port.reclaimExpiredStart(
      task.id,
      { leaseId: task.leaseId, runAttempt: task.runAttempts },
      clampBackgroundLeaseMs(leaseMs),
    );
    if (!reclaimed) return { outcome: "ack_duplicate" };
    const attempt = params.onClaimed?.({ task: reclaimed.task, owner: reclaimed.owner, trigger: "reclaim" });
    const turn = extractTurnState(reclaimed.task.executionState);
    if (decideSubmitPhaseAction(turn) !== "proceed_submit" || !turn) {
      // Submitting crash (before or after send) or missing phase: zero automatic resend.
      const failed = await port.fail(
        reclaimed.task.id,
        reclaimed.owner,
        {
          code: "background_submit_unknown",
          retryable: false,
          manual: true,
        },
        { known: { type: reclaimed.task.type, executionState: reclaimed.task.executionState } },
      );
      attempt?.ensureRestored("missing_source");
      if (failed) attempt?.finish(failed.status);
      else attempt?.stop("lease_lost");
      return { outcome: failed ? "manual_review" : "lease_lost" };
    }
    await params.onPreparedOwner({ task: reclaimed.task, owner: reclaimed.owner, turn, attempt });
    return { outcome: "processed" };
  }

  return { outcome: "ignored" };
}
