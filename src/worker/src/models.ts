/** Provider requests share fixed prompts and numerical usage; no model text enters logs. */
import { TaskLeaseLost } from "@jianify/legato";
import OpenAI, { type APIError } from "openai";
import { setTimeout as delay } from "node:timers/promises";
import { addUsage, debitBilling, type Sql, type UserScope } from "./db.js";
import defaultTopics from "./default-topics.json";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import { parse } from "yaml";
import { assertRunning, usesOpenAIBaseUrl, type Runtime } from "./runtime.js";
import { SourceError } from "./errors.js";
import {
  classifyCallError, classifyResponsesOutcome, diagnose, emitStructuredLog,
  inSpan, markSent, observeModelCall, responseHeaders,
  safeFiniteNumber, safeUsageValue, transportResult,
  summarizeCacheUsage, summarizeEmbeddingRequest, summarizeEmbeddingResponse, summarizeRequestQuery,
  summarizeModelMetadata, summarizeResponsesCall, summarizeResponsesRequest, summarizeUsage,
  type CallOutcome, type EmbeddingPhase, type ModelTransport, type TransportCapture,
  type ResponsesKind, type TimeoutKind,
} from "./observability.js";
import { isRecord, read } from "./telemetry.js";
import {
  EMBEDDING_DIMENSIONS,
  JINA_EMBEDDING_MODEL,
  readServiceConfig,
} from "./config.js";
import { normalizeUsageTag, usageEventIdForCall, writeUsageEvent } from "./usage.js";
import type { components } from "../../../sdks/typescript/src/generated/openapi";

const quotaErrors = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "usage_limit_exceeded",
]);

export function isProviderQuotaError(error: unknown): boolean {
  return error instanceof OpenAI.APIError &&
    (quotaErrors.has(error.code ?? "") || quotaErrors.has(error.type ?? ""));
}

const plainTextEncodeOptions = { disallowedSpecial: new Set<string>() };
export const countTokens = (text: string): number => encode(text).length;
export const countBudgetTokens = (text: string): number =>
  encode(text, plainTextEncodeOptions).length;
export function eventIndexText(event: Partial<Pick<
  components["schemas"]["EventData"],
  "title" | "summary" | "keywords" | "event_time" | "location" | "content"
>>): string {
  return [event.title, event.summary, event.keywords, event.event_time, event.location, event.content]
    .filter(Boolean)
    .join("\n");
}
export interface ModelConfig {
  llm_model: string;
  reasoning_effort: string;
  language: string;
  use_timezone?: string;
  fact_llm_model?: string;
  fact_reasoning_effort?: string;
  fact_temperature?: number | null;
  embedding_provider: "openai" | "jina" | "ollama";
  embedding_model: string;
  embedding_dim: number;
  embedding_batch_size: number;
  embedding_max_token_size: number;
  enable_event_embedding: boolean;
  profile_topics: Array<{
    topic: string;
    description?: string | null;
    sub_topics?: unknown[];
  }>;
  event_tag_definitions: unknown[];
  source_max_input_tokens: number;
  source_context_window_tokens: number;
  source_output_reserve_tokens: number;
}
export async function getConfig(
  runtime: Runtime,
  projectId: string,
  sql: Sql = runtime.db,
): Promise<ModelConfig> {
  return (await getConfigSnapshot(runtime, projectId, sql)).config;
}

export async function getConfigSnapshot(
  runtime: Runtime,
  projectId: string,
  sql: Sql = runtime.db,
): Promise<{ config: ModelConfig; stored: string | null }> {
  const base = readServiceConfig(runtime.env.MEMOIA_CONFIG);
  const row = await sql.query<{ profile_config: string | null }>(
    "SELECT profile_config FROM memoia.projects WHERE project_id=$1",
    [projectId],
  );
  if (!row.rows.length)
    throw new SourceError("project_not_found", "Project was not found", 404);
  const stored = row.rows[0].profile_config;
  const config =
    typeof stored === "string" ? (parse(stored) ?? {}) : (stored ?? {});
  const language =
    (config.language === "en" || config.language === "zh"
      ? config.language
      : null) ??
    base.language ??
    "en";
  const effective: ModelConfig = {
    llm_model: config.llm_model ?? base.best_llm_model ?? "gpt-6-luna",
    reasoning_effort:
      config.reasoning_effort ?? base.llm_reasoning_effort ?? "high",
    fact_llm_model: config.fact_llm_model ?? "gpt-6.1-terra",
    fact_reasoning_effort: config.fact_reasoning_effort ?? "none",
    fact_temperature: config.fact_temperature === undefined ? 0.2 : config.fact_temperature,
    language,
    use_timezone: base.use_timezone ?? "UTC",
    embedding_provider: base.embedding_provider ?? "openai",
    embedding_model:
      base.embedding_model ??
      (base.embedding_provider === "jina"
        ? JINA_EMBEDDING_MODEL
        : "text-embedding-3-large"),
    embedding_dim: EMBEDDING_DIMENSIONS,
    embedding_batch_size: base.embedding_batch_size ?? 64,
    embedding_max_token_size: base.embedding_max_token_size ?? 8192,
    enable_event_embedding: base.enable_event_embedding ?? true,
    profile_topics: resolveTopics(base, config, language),
    event_tag_definitions: config.event_tags ?? base.event_tags ?? [],
    source_max_input_tokens: base.source_max_input_tokens ?? 16384,
    source_context_window_tokens: base.source_context_window_tokens ?? 131072,
    source_output_reserve_tokens: base.source_output_reserve_tokens ?? 32768,
  };
  return { config: effective, stored };
}
function resolveTopics(
  base: Record<string, any>,
  config: Record<string, any>,
  language: string,
): ModelConfig["profile_topics"] {
  const defaults = language === "en" ? defaultTopics.en : defaultTopics.zh;
  const topics = base.overwrite_user_profiles ?? [
    ...defaults,
    ...(base.additional_user_profiles ?? []),
  ];
  const selected = config.overwrite_user_profiles?.length
    ? config.overwrite_user_profiles
    : config.additional_user_profiles?.length
      ? [...topics, ...config.additional_user_profiles]
      : topics;
  const normalize = (value: string) =>
    value.toLowerCase().trim().replace(/ /g, "_");
  return selected.map(
    (topic: {
      topic: string;
      description?: string | null;
      sub_topics?: Array<
        | string
        | {
            name: string;
            description?: string | null;
            update_description?: string | null;
          }
      >;
    }) => ({
      topic: normalize(topic.topic),
      description: topic.description ?? null,
      sub_topics: (topic.sub_topics ?? []).map((sub) => ({
        name: normalize(typeof sub === "string" ? sub : sub.name),
        description: typeof sub === "string" ? null : (sub.description ?? null),
        update_description:
          typeof sub === "string" ? null : (sub.update_description ?? null),
      })),
    }),
  );
}
const capturedErrorUsage = new WeakMap<object, Record<string, unknown>>();


const bodyCaptures = new WeakMap<object, TransportCapture>();
const initCaptures = new WeakMap<RequestInit, TransportCapture>();
const signalCaptures = new WeakMap<AbortSignal, TransportCapture>();
const clientCaptures = new WeakMap<OpenAI, TransportCapture>();
const clientTransports = new WeakMap<object, ReturnType<typeof resolveOpenAITransport>>();

export function getOpenAIClientTransport(
  client: object,
): ReturnType<typeof resolveOpenAITransport> | undefined {
  return clientTransports.get(client);
}

export function resolveOpenAITransport(
  runtime: Runtime,
  baseUrl: string | undefined = runtime.env.OPENAI_BASE_URL,
): "cloudflare_relay" | "openai_direct" | "openai_compatible" {
  if (!usesOpenAIBaseUrl(baseUrl)) return "openai_compatible";
  const transport = (runtime.env as { OPENAI_TRANSPORT?: unknown })
    .OPENAI_TRANSPORT;
  if (transport === "vpc" && runtime.modelFetch) return "cloudflare_relay";
  return "openai_direct";
}

function resolveEmbeddingTransport(
  runtime: Runtime,
  providerName: ModelConfig["embedding_provider"],
  baseUrl: string | undefined,
): ModelTransport {
  if (providerName === "openai") return resolveOpenAITransport(runtime, baseUrl);
  if (providerName === "ollama") return "ollama_http";
  if (!baseUrl) return "jina_direct";
  try {
    const href = new URL(baseUrl).href;
    return href === "https://api.jina.ai/v1" ||
      href === "https://api.jina.ai/v1/"
      ? "jina_direct"
      : "jina_compatible";
  } catch {
    return "jina_compatible";
  }
}

// OpenAI wraps errors from fetch. Keep pre-dispatch failures out of provider
// usage, retry and tier fallback, and preserve the queue's original error.
class DispatchError extends Error {}
export function rethrowDispatchError(error: unknown) {
  const failure = error instanceof OpenAI.APIConnectionError ? error.cause : error;
  if (failure instanceof DispatchError) throw failure.cause;
}

async function dispatchModelRequest(
  runtime: Runtime, send: () => Promise<Response>, capture: TransportCapture | undefined, body: unknown,
  sdkTimeoutSignal?: AbortSignal,
) {
  const guard = runtime.startModelRequest;
  const check = runtime.checkModelRequest;
  if (guard || check) {
    try {
      const valid = check ? await check() : await runtime.db.transaction(guard!);
      if (!valid) throw new TaskLeaseLost();
    } catch (cause) {
      throw new DispatchError("Model dispatch failed", { cause });
    }
  }
  let pending: Promise<Response>;
  try {
    pending = send();
  } catch (cause) {
    // Let the SDK recognize its own expired fetch timer as a timeout.
    if (sdkTimeoutSignal?.aborted && !runtime.signal?.aborted && cause === sdkTimeoutSignal.reason)
      throw cause;
    throw new DispatchError("Model dispatch failed", { cause });
  }
  const sentAt = performance.now();
  if (capture) {
    // Scan the encoded body outside the transaction, retaining the handoff time.
    markSent(capture, body);
    capture.sentAt = sentAt;
  }
  return pending;
}

// Run after the SDK has finished preparing each physical request. Both native
// fetch and the VPC binding adapter hand off synchronously before their first await.
function modelFetch(runtime: Runtime, transport: typeof fetch = fetch, sdkTimeout = false): typeof fetch {
  return (url, init) => {
    const capture = init?.signal ? signalCaptures.get(init.signal) : undefined;
    // Encode the relay request before the final check. Its adapter forwards the stream.
    const relay = (runtime.startModelRequest || runtime.checkModelRequest) && transport === runtime.modelFetch &&
      resolveOpenAITransport(runtime) === "cloudflare_relay"
      ? new Request(url, init) : undefined;
    return dispatchModelRequest(runtime, () => {
      init?.signal?.throwIfAborted();
      return relay ? transport(relay) : transport(url, init);
    }, capture, init?.body, sdkTimeout ? init?.signal ?? undefined : undefined);
  };
}

/** Captures error-body numeric usage and transport metadata on the existing SDK path. */
class UsageOpenAI extends OpenAI {
  protected override async prepareRequest(
    request: RequestInit,
    context: { url: string; options: { body?: unknown } },
  ): Promise<void> {
    await super.prepareRequest(request, context as never);
    diagnose(() => {
      const body = context.options.body;
      const capture =
        (body && typeof body === "object"
          ? bodyCaptures.get(body)
          : undefined) ?? clientCaptures.get(this);
      if (capture) {
        initCaptures.set(request, capture);
        Object.assign(capture, summarizeRequestQuery(context.url));
      }
    });
  }

  override async fetchWithTimeout(
    url: RequestInfo,
    init: RequestInit | undefined,
    ms: number,
    controller: AbortController,
  ): Promise<Response> {
    const capture = diagnose(
      () =>
        (init ? initCaptures.get(init) : undefined) ?? clientCaptures.get(this),
    );
    if (capture) signalCaptures.set(controller.signal, capture);
    const response = await super.fetchWithTimeout(url, init, ms, controller);
    if (capture) Object.assign(capture, responseHeaders(response.status, response.headers));
    return response;
  }

  protected override makeStatusError(
    status: number,
    error: object,
    message: string | undefined,
    headers: Headers,
  ) {
    const result = super.makeStatusError(status, error, message, headers);
    const usage = diagnose(() => rawErrorUsage(error));
    if (usage) capturedErrorUsage.set(result, usage);
    return result;
  }
}
export function provider(
  runtime: Runtime,
  fetcher: typeof fetch = runtime.modelFetch ?? fetch,
  timeoutMs = 120_000,
): OpenAI {
  assertRunning(runtime);
  if (!runtime.env.OPENAI_API_KEY)
    throw new SourceError(
      "model_configuration_rejected",
      "Provider credentials are missing",
      503,
    );
  const base = readServiceConfig(runtime.env.MEMOIA_CONFIG);
  const client = new UsageOpenAI({
    apiKey: runtime.env.OPENAI_API_KEY,
    baseURL: runtime.env.OPENAI_BASE_URL,
    defaultHeaders: base.llm_openai_default_header ?? undefined,
    defaultQuery: base.llm_openai_default_query ?? undefined,
    maxRetries: 0,
    timeout: Math.max(1, Math.min(timeoutMs, runtime.deadline - Date.now())),
    fetch: modelFetch(runtime, fetcher),
  });
  clientTransports.set(client, resolveOpenAITransport(runtime));
  return client;
}
export function supportsPromptCache(runtime: Runtime, model: string): boolean {
  const base = readServiceConfig(runtime.env.MEMOIA_CONFIG);
  if (
    !/^gpt-(?:5\.6|6(?:\.1)?)(?:-(?:luna|sol|astra|terra))?(?:-\d{4}-\d{2}-\d{2})?$/.test(
      model,
    ) ||
    base.llm_prompt_cache_options === false
  )
    return false;
  if (!runtime.env.OPENAI_BASE_URL) return true;
  try {
    const url = new URL(runtime.env.OPENAI_BASE_URL);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return false;
    return (
      base.llm_prompt_cache_options === true ||
      (url.protocol === "https:" &&
        url.hostname === "api.openai.com" &&
        (!url.port || url.port === "443") &&
        url.pathname.replace(/\/+$/, "") === "/v1")
    );
  } catch {
    return false;
  }
}

type ModelMetadata = Parameters<typeof summarizeModelMetadata>[0];

export type ResponsesDiagnostics = {
  kind: ResponsesKind;
  provider_call_id?: string;
  transport?: ModelTransport;
  project_id?: string;
  operation_id?: string;
  request_number?: number;
  attempt?: number;
  request_message_count?: number;
  timeout_ms?: number;
  timeout_kind?: TimeoutKind;
  requestTimedOut?: () => boolean;
  signal?: AbortSignal;
  response?: ReturnType<typeof summarizeResponsesCall>;
  snapshot?: Record<string, unknown> & { outcome: CallOutcome };
  logged?: boolean;
  capture?: TransportCapture;
};

const requestObservers = new WeakMap<object, (body: object) => void>();
export function observeResponsesRequest(request: object, body: object) {
  diagnose(() => requestObservers.get(request)?.(body));
}

function responsesContext(diagnostics: ResponsesDiagnostics) {
  const { kind, provider_call_id, transport, project_id, operation_id, request_number,
    attempt, request_message_count, timeout_ms, timeout_kind } = diagnostics;
  return {
    provider: "openai", operation: "responses.create",
    http_method: "POST", route_template: "/v1/responses", kind, provider_call_id,
    transport: transport ?? "openai_direct", project_id: project_id ?? null, operation_id: operation_id ?? null,
    request_number: request_number ?? null, attempt: attempt ?? null,
    ...(kind === "fact_extraction" ? { request_message_count: request_message_count ?? null } : {}),
    timeout_ms: safeUsageValue(Math.round(timeout_ms ?? NaN)), timeout_kind: timeout_kind ?? null,
  };
}

export async function observeResponsesCall(
  tracing: Tracing | undefined,
  request: object,
  diagnostics: ResponsesDiagnostics,
  work: () => Promise<OpenAI.Responses.Response>,
) {
  diagnostics.provider_call_id = crypto.randomUUID();
  const capture: TransportCapture = {};
  diagnostics.capture = capture;
  let observedBody: object | undefined;
  let requestSummary: ReturnType<typeof summarizeResponsesRequest> | undefined;
  requestObservers.set(request, (body) => {
    observedBody = body;
    bodyCaptures.set(body, capture);
    requestSummary = summarizeResponsesRequest(body);
  });
  try {
    return await observeModelCall(tracing, capture, work, (result, span) => {
      const { value, apiError, transport } = result;
      const response = summarizeResponsesCall(value, {
        kind: diagnostics.kind, apiError, errorUsage: rawErrorUsage(apiError),
      });
      const outcome = result.outcome !== "ok" ? result.outcome : classifyResponsesOutcome(
        response.response_status,
        Boolean(diagnose(() => value?.error)),
        Boolean(diagnose(() => value?.incomplete_details)),
      );
      diagnostics.response = response;
      diagnostics.snapshot = {
        ...responsesContext(diagnostics), ...transport, ...requestSummary, ...response, outcome,
        trace_id: span?.ids.trace_id ?? null, span_id: span?.ids.span_id ?? null,
        upstream_request_id: transport.upstream_request_id ?? response.upstream_request_id,
        byte_scan_truncated: Boolean(transport.byte_scan_truncated || transport.request_query_scan_truncated ||
          requestSummary?.request_byte_scan_truncated || response.byte_scan_truncated),
      };
      if (outcome !== "ok") span?.setStatus({ code: "error" });
      span?.setProviderCall(diagnostics.snapshot);
    }, diagnostics.requestTimedOut, diagnostics.signal);
  } finally {
    requestObservers.delete(request);
    if (observedBody) bodyCaptures.delete(observedBody);
  }
}

export function unsentResponsesAbort(error: unknown, runtime: Runtime, diagnostics: ResponsesDiagnostics): boolean {
  if (!(error instanceof OpenAI.APIUserAbortError) || !diagnostics.signal?.aborted ||
      !diagnostics.capture || diagnostics.capture.sentAt !== undefined) return false;
  emitResponsesObservationLog(runtime, diagnostics.project_id ?? "", diagnostics);
  if (!diagnostics.requestTimedOut?.()) throw diagnostics.signal.reason;
  return true;
}

// Each physical attempt gets at most one supplemental snapshot, even if reasons overlap.
function logProviderCall(
  runtime: Runtime,
  snapshot: Record<string, unknown>,
  critical?: "usage_reconciliation" | "billing_debit",
) {
  diagnose(() => {
    const failed = snapshot.outcome !== "ok" || snapshot.error_code || snapshot.span_capture_failed;
    const retry = typeof snapshot.attempt === "number" && snapshot.attempt > 1;
    if (failed || critical || retry || snapshot.span_fields_omitted || !runtime.tracing)
      emitStructuredLog({ ...snapshot, event: "provider.call" }, failed ? "error" : "info");
  });
}

export function emitResponsesObservationLog(
  runtime: Runtime,
  projectId: string,
  diagnostics: ResponsesDiagnostics,
  metadata?: ModelMetadata,
  validationError?: string,
): void {
  diagnose(() => {
    if (diagnostics.logged) return;
    diagnostics.logged = true;
    const fields = diagnostics.snapshot ?? {
      ...responsesContext(diagnostics), outcome: "unknown", request_sent: false, ...summarizeUsage(null),
      trace_id: null, span_id: null,
    };
    const fallback = summarizeModelMetadata(metadata);
    const missing = Object.fromEntries(Object.entries(fallback).filter(([key]) => fields[key] == null));
    logProviderCall(runtime, {
      ...fields, ...missing,
      ...(validationError && { error_code: validationError }),
      project_id: fields.project_id ?? projectId,
      operation_id: fields.operation_id ?? runtime.operationId ?? null,
    }, "usage_reconciliation");
  });
}

export type ExternalDebitOutcome = {
  outcome: "not_applicable" | "ok" | "unsent" | "unconfirmed" | "failed";
  requestSent: boolean;
  httpStatus: number | null;
  requestId: string | null;
};

async function emitExternalBillingDebit(
  runtime: Runtime,
  projectId: string,
  totalUsage: number,
  operationId: string | null,
  deterministicRequestId?: string,
): Promise<ExternalDebitOutcome> {
  const timeout = 10_000;
  const requestId = deterministicRequestId ?? crypto.randomUUID();
  const attrs = {
    provider_call_id: crypto.randomUUID(), provider: "admin_billing",
    operation: "billing_debit", transport: "admin_http", http_method: "PUT",
    route_template: "/api/v1/billing/project/:project_id", project_id: projectId,
    operation_id: operationId, timeout_ms: timeout, timeout_kind: "client_abort_signal",
  };
  let snapshot: Record<string, unknown> | undefined;
  let requestSent = false;
  let httpStatus: number | null = null;
  try {
    await inSpan(runtime.tracing, "memoia.billing", attrs, async (span) => {
      const capture: TransportCapture = {};
      const started = performance.now();
      let signal: AbortSignal | undefined;
      let errno: number | null = null;
      let outcome: CallOutcome = "error";
      try {
        const endpoint = new URL(`/api/v1/billing/project/${encodeURIComponent(projectId)}`, runtime.env.ADMIN_URL);
        signal = AbortSignal.timeout(timeout);
        const body = JSON.stringify({ usage: totalUsage });
        markSent(capture, body);
        requestSent = true;
        const response = await fetch(endpoint, {
          method: "PUT", signal, body,
          headers: {
            Authorization: `Bearer ${runtime.env.ADMIN_TOKEN ?? ""}`,
            "Content-Type": "application/json",
            "X-Request-ID": requestId,
          },
        });
        httpStatus = response.status;
        Object.assign(capture, responseHeaders(response.status, response.headers));
        outcome = "http_error";
        if (response.status === 200) {
          outcome = "error";
          const result = await response.json() as { errno?: unknown } | null;
          errno = safeFiniteNumber(result?.errno);
          outcome = errno === 0 ? "ok" : "business_error";
        }
        if (outcome !== "ok") throw new Error("External billing failed");
      } catch (error) {
        if (outcome === "error") outcome = classifyCallError(error, {
          requestSent: capture.sentAt !== undefined, httpStatus: capture.http_status, requestTimedOut: signal?.aborted,
        });
        throw error;
      } finally {
        snapshot = { ...attrs, ...transportResult(capture, started, false), errno, outcome,
          trace_id: span?.ids.trace_id ?? null, span_id: span?.ids.span_id ?? null };
        if (outcome !== "ok") span?.setStatus({ code: "error" });
        span?.setProviderCall(snapshot);
      }
    });
    if (snapshot) logProviderCall(runtime, snapshot, "billing_debit");
    return { outcome: "ok", requestSent: true, httpStatus, requestId };
  } catch {
    const debitState = !requestSent
      ? "unsent"
      : httpStatus === null || httpStatus >= 500 || httpStatus === 408
        ? "unconfirmed"
        : "failed";
    logProviderCall(runtime, {
      ...attrs, outcome: "error", ...snapshot, error_code: "billing_debit_failed",
      debit_state: debitState, request_sent: requestSent,
    });
    return { outcome: debitState, requestSent, httpStatus, requestId };
  }
}

export async function recordUsage(
  runtime: Runtime,
  projectId: string,
  usage: unknown,
  kind: string,
  providerMetadata?: {
    model?: string | null;
    service_tier?: string | null;
    requested_service_tier?: string | null;
    reasoning_effort?: string | null;
    requested_reasoning_effort?: string | null;
    userId?: string;
    requestedModel?: string;
    usageTag?: string | null;
  },
  diagnostics?: ResponsesDiagnostics,
): Promise<void> {
  const occurredAt = new Date();
  const data = usage as Record<string, unknown> | null;
  const input = data?.input_tokens;
  const output = data?.output_tokens;
  const total = data?.total_tokens;
  // Both event kinds report invalid counts. Only maintenance treats them as a task error.
  const invalidTokens = data?.invalid_token_usage === true || invalidTokenUsage(data);
  const malformed = kind === "agent_loop" && invalidTokens;
  const invalidCache =
    data?.invalid_cache_usage === true || invalidCacheUsage(data);
  const complete =
    !malformed &&
    Number.isSafeInteger(input) &&
    Number.isSafeInteger(output) &&
    Number.isSafeInteger(total) &&
    Number(input) >= 0 &&
    Number(output) >= 0 &&
    Number(total) >= 0 &&
    Number(total) === Number(input) + Number(output);
  const details = summarizeCacheUsage(usage);
  const tooLong = !malformed && kind === "agent_loop" && output != null && Number(output) > 32768;
  const validationError = malformed ? "maintenance_usage_invalid" : tooLong ? "maintenance_completion_length" : undefined;
  if (diagnostics) {
    emitResponsesObservationLog(runtime, projectId, diagnostics, providerMetadata, validationError);
  } else {
    diagnose(() => emitStructuredLog({
      event: "model_usage",
      kind,
      project_id: projectId,
      operation_id: runtime.operationId ?? null,
      outcome: "unknown",
      ...(kind === "agent_loop" ? { request_number: null } : {}),
      ...(kind === "fact_extraction" ? { request_message_count: null } : {}),
      ...summarizeModelMetadata(providerMetadata),
      ...summarizeUsage(usage),
      error_code: validationError,
      trace_id: null, span_id: null,
    }, validationError ? "error" : "info"));
  }
  const userId = providerMetadata?.userId;
  const usageTag = normalizeUsageTag(providerMetadata?.usageTag ?? runtime.usageTag);
  if (userId && (kind === "fact_extraction" || kind === "agent_loop")) {
    try {
      await writeUsageEvent(runtime.db, { projectId, userId }, occurredAt, {
        kind,
        provider: "openai",
        model:
          providerMetadata.model ?? providerMetadata.requestedModel ?? null,
        service_tier: providerMetadata.service_tier ?? null,
        usage_valid: !invalidTokens && !invalidCache && consistentCacheUsage(safeUsageValue(input), details),
        ...(usageTag ? { usage_tag: usageTag } : {}),
        input_tokens: complete ? Number(input) : null,
        output_tokens: complete ? Number(output) : null,
        ...details,
      });
    } catch {
      // Per-user export and the established project billing have independent write paths.
      emitStructuredLog({ event: "model_usage_event_failed", kind, project_id: projectId, outcome: "error" }, "error");
    }
  }
  try {
    if (!complete) {
      await addUsage(runtime.db, projectId, { llm_usage_unknown: 1 });
    } else {
      await addUsage(runtime.db, projectId, {
        llm_input_tokens: Number(input),
        llm_output_tokens: Number(output),
      });
      if (!runtime.env.ADMIN_URL) {
        try {
          await debitBilling(runtime.db, projectId, Number(input), Number(output));
        } catch {
          emitStructuredLog({ event: "billing_debit_failed", project_id: projectId, outcome: "error" }, "error");
        }
      }
      if (runtime.env.ADMIN_URL) {
        await emitExternalBillingDebit(
          runtime,
          projectId,
          Number(input) + Number(output),
          diagnostics?.operation_id ?? runtime.operationId ?? null,
        );
      }
    }
  } catch {
    emitStructuredLog({ event: "usage_record_failed", kind, project_id: projectId, outcome: "error" }, "error");
  }
  if (malformed)
    throw new SourceError(
      "maintenance_usage_invalid",
      "Provider returned invalid token usage",
      502,
    );
  if (tooLong)
    throw new SourceError(
      "maintenance_completion_length",
      "Provider exceeded the single-response output budget",
      502,
    );
}

/**
 * Durable cross-turn, crash-safe usage & billing recorder for Background responses.
 * Uses a deterministic, PII-free UUID in `memoia.usage_events.id` so duplicate
 * webhooks, expired takeovers, or overwritten checkpoints never double-bill.
 * When no external ADMIN_URL is configured, the dedup row, counters, and local
 * billing debit commit atomically in one short transaction.
 */
export async function recordUsageOnce(
  runtime: Runtime,
  projectId: string,
  dedupKey: string,
  usage: unknown,
  kind: "fact_extraction" | "agent_loop",
  providerMetadata: {
    model?: string | null;
    service_tier?: string | null;
    userId: string;
    requestedModel?: string;
    usageTag?: string | null;
  },
): Promise<{ recorded: boolean; eventId: string; externalDebit: ExternalDebitOutcome }> {
  const occurredAt = new Date();
  const data = usage as Record<string, unknown> | null;
  const input = data?.input_tokens;
  const output = data?.output_tokens;
  const total = data?.total_tokens;
  const invalidTokens = data?.invalid_token_usage === true || invalidTokenUsage(data);
  const malformed = kind === "agent_loop" && invalidTokens;
  const invalidCache = data?.invalid_cache_usage === true || invalidCacheUsage(data);
  const complete =
    !malformed &&
    Number.isSafeInteger(input) &&
    Number.isSafeInteger(output) &&
    Number.isSafeInteger(total) &&
    Number(input) >= 0 &&
    Number(output) >= 0 &&
    Number(total) >= 0 &&
    Number(total) === Number(input) + Number(output);
  const details = summarizeCacheUsage(usage);
  const tooLong = !malformed && kind === "agent_loop" && output != null && Number(output) > 32768;
  const eventId = await usageEventIdForCall(dedupKey);
  const usageTag = normalizeUsageTag(providerMetadata.usageTag ?? runtime.usageTag);
  const meterPayload = {
    kind,
    provider: "openai" as const,
    model: providerMetadata.model ?? providerMetadata.requestedModel ?? null,
    service_tier: providerMetadata.service_tier ?? null,
    usage_valid: !invalidTokens && !invalidCache && consistentCacheUsage(safeUsageValue(input), details),
    ...(usageTag ? { usage_tag: usageTag } : {}),
    input_tokens: complete ? Number(input) : null,
    output_tokens: complete ? Number(output) : null,
    ...details,
  };

  let inserted = false;
  let externalDebit: ExternalDebitOutcome = { outcome: "not_applicable", requestSent: false, httpStatus: null, requestId: null };
  const totalUsage = complete ? Number(input) + Number(output) : 0;
  if (!runtime.env.ADMIN_URL) {
    inserted = await runtime.db.transaction(async (tx) => {
      const receipt = await writeUsageEvent(
        tx,
        { projectId, userId: providerMetadata.userId },
        occurredAt,
        meterPayload,
        eventId,
      );
      if (!receipt.inserted) return false;
      if (!complete) {
        await addUsage(tx, projectId, { llm_usage_unknown: 1 });
      } else {
        await addUsage(tx, projectId, {
          llm_input_tokens: Number(input),
          llm_output_tokens: Number(output),
        });
        await debitBilling(tx, projectId, Number(input), Number(output));
      }
      return true;
    });
  } else {
    const initialDebit = complete
      ? {
          state: "pending_send" as const,
          request_id: eventId,
          total_usage: totalUsage,
          request_sent: false,
          http_status: null,
          updated_at: occurredAt.toISOString(),
        }
      : undefined;
    inserted = await runtime.db.transaction(async (tx) => {
      const receipt = await writeUsageEvent(
        tx,
        { projectId, userId: providerMetadata.userId },
        occurredAt,
        initialDebit ? { ...meterPayload, external_debit: initialDebit } : meterPayload,
        eventId,
      );
      if (!receipt.inserted) return false;
      if (!complete) {
        await addUsage(tx, projectId, { llm_usage_unknown: 1 });
      } else {
        await addUsage(tx, projectId, {
          llm_input_tokens: Number(input),
          llm_output_tokens: Number(output),
        });
      }
      return true;
    });
    if (inserted && complete) {
      externalDebit = await emitExternalBillingDebit(
        runtime,
        projectId,
        totalUsage,
        runtime.operationId ?? null,
        eventId,
      );
      const nextState =
        externalDebit.outcome === "ok"
          ? "ok"
          : externalDebit.outcome === "unsent"
            ? "unsent"
            : "needs_reconciliation";
      try {
        await runtime.db.query(
          `UPDATE memoia.usage_events
              SET usage = jsonb_set(usage, '{external_debit}', $2::jsonb)
            WHERE id = $1`,
          [
            eventId,
            JSON.stringify({
              state: nextState,
              request_id: eventId,
              total_usage: totalUsage,
              request_sent: externalDebit.requestSent,
              http_status: externalDebit.httpStatus,
              updated_at: new Date().toISOString(),
            }),
          ],
        );
      } catch {
        // Leave pending_send in place: unknown state must never be auto-resent.
        logProviderCall(runtime, {
          provider: "admin_billing",
          operation: "billing_debit_state_persist",
          outcome: "error",
          provider_call_id: crypto.randomUUID(),
          project_id: projectId,
          error_code: "billing_debit_state_persist_failed",
        });
      }
    }
  }

  // Validate malformed usage / output overrun regardless of `inserted` so replay never hides an invalid response.
  if (malformed) {
    throw new SourceError(
      "maintenance_usage_invalid",
      "Provider returned invalid token usage",
      502,
    );
  }
  if (tooLong) {
    throw new SourceError(
      "maintenance_completion_length",
      "Provider exceeded the single-response output budget",
      502,
    );
  }
  return { recorded: inserted, eventId, externalDebit };
}
function validatedVectors(
  rows: unknown,
  count: number,
  dimensions: number,
  indexed: boolean,
): number[][] | string {
  if (!Array.isArray(rows)) return "rows_not_array";
  if (rows.length !== count) return "count_mismatch";
  let vectors: unknown[];
  if (indexed) {
    const ordered: unknown[] = Array(count);
    const indices = new Set<number>();
    for (const item of rows) {
      if (!item || typeof item !== "object") return "invalid_row_item";
      const { index, embedding } = item as { index?: unknown; embedding?: unknown };
      if (
        typeof index !== "number" || !Number.isSafeInteger(index) ||
        index < 0 || index >= count
      )
        return "invalid_index";
      if (indices.has(index)) return "duplicate_index";
      indices.add(index);
      ordered[index] = embedding;
    }
    vectors = ordered;
  } else vectors = rows;
  for (const v of vectors) {
    if (!Array.isArray(v)) return "vector_not_array";
    if (v.length !== dimensions) return "dimension_mismatch";
    if (v.some((x) => typeof x !== "number" || !Number.isFinite(x)))
      return "non_finite_value";
  }
  return vectors as number[][];
}
function embeddingError(status?: number): SourceError {
  const rejected =
    status !== undefined && [400, 401, 403, 404, 422].includes(status);
  return new SourceError(
    rejected ? "embedding_configuration_rejected" : "embedding_unavailable",
    rejected
      ? "Embedding configuration or credentials were rejected"
      : "Embedding generation failed",
    503,
    !rejected,
  );
}
function embeddingConfigError(): never {
  throw new SourceError(
    "embedding_configuration_rejected",
    "Embedding configuration or response is invalid",
    503,
    false,
  );
}
export type DirectQueryTarget = { kind: "facts" | "events"; ids?: string[] };

/** One bounded input is sent per batch; query requests are never automatically retried. */
export async function embeddings(
  runtime: Runtime,
  projectId: string,
  texts: string[],
  phase: EmbeddingPhase = "document",
  userId?: string,
  config?: ModelConfig,
  beforeRequest?: () => void,
  target?: DirectQueryTarget,
): Promise<number[][]> {
  const usageWrites: Promise<void>[] | undefined =
    phase === "query" && runtime.retrievalUsageWrites ? [] : undefined;
  const vectors = embed(
    runtime,
    projectId,
    texts,
    phase,
    userId,
    usageWrites,
    config,
    beforeRequest,
    target,
  );
  if (usageWrites) {
    // Register at launch because a parallel search query can already fail before usage arrives.
    const drain = async () => {
      await Promise.allSettled(usageWrites);
    };
    runtime.retrievalUsageWrites?.push(vectors.then(drain, drain));
  }
  return vectors;
}

async function embed(
  runtime: Runtime,
  projectId: string,
  texts: string[],
  phase: EmbeddingPhase,
  userId?: string,
  usageWrites?: Promise<void>[],
  resolvedConfig?: ModelConfig,
  beforeRequest?: () => void,
  target?: DirectQueryTarget,
): Promise<number[][]> {
  if (!texts.length) return [];
  const config = resolvedConfig ?? (await getConfig(runtime, projectId));
  let hasVectors = true;
  if (phase === "query" && userId) {
    if (!config.enable_event_embedding) return [];
    // Keep exact-ID reads bounded even if most of the user's rows have no vector.
    const ids = target?.ids?.length ? target.ids : undefined;
    const table = target?.kind === "facts" ? "memory_facts" : "user_events";
    const account = await runtime.db.query<{ has_vectors: boolean }>(
      target
        ? `SELECT EXISTS (
             SELECT 1 FROM memoia.${table} WHERE user_id=$2 AND project_id=$1
               ${ids ? "AND id=ANY($3::uuid[])" : ""} AND embedding IS NOT NULL
           ) AS has_vectors FROM memoia.users WHERE project_id=$1 AND id=$2`
        : "SELECT 1 FROM memoia.users WHERE project_id=$1 AND id=$2",
      ids ? [projectId, userId, ids] : [projectId, userId],
    );
    if (!account.rows.length) return [];
    if (target) hasVectors = account.rows[0].has_vectors;
  }

  if (texts.some((text) => countTokens(text) > config.embedding_max_token_size))
    throw new SourceError(
      "embedding_input_too_long",
      "Text exceeds embedding input limit",
      413,
      false,
    );
  const providerName = config.embedding_provider;
  const embeddingKey = runtime.env.EMBEDDING_API_KEY;
  const key =
    embeddingKey ??
    (providerName === "openai" ? runtime.env.OPENAI_API_KEY : undefined);
  const base =
    runtime.env.EMBEDDING_BASE_URL ??
    (embeddingKey == null && providerName === "openai"
      ? runtime.env.OPENAI_BASE_URL
      : undefined) ??
    (providerName === "jina" ? "https://api.jina.ai/v1" : undefined);
  if (!key || (providerName === "ollama" && !base)) embeddingConfigError();
  if (base) {
    try {
      const url = new URL(base);
      if (!["http:", "https:"].includes(url.protocol)) embeddingConfigError();
    } catch {
      embeddingConfigError();
    }
  }
  // Preserve local input and configuration errors even on lexical-only results.
  if (!hasVectors) {
    assertRunning(runtime);
    return [];
  }
  const scope = userId ? { projectId, userId } : undefined;
  const meter = (input: unknown, model = config.embedding_model) => {
    const write = recordEmbeddingUsage(
      runtime,
      scope,
      providerName,
      model,
      input,
    );
    // HTTP retrieval can return its vectors while the invocation drains its accounting writes.
    if (usageWrites) {
      usageWrites.push(write);
      return;
    }
    return write;
  };
  const transport = resolveEmbeddingTransport(runtime, providerName, base);
  const batchCount = Math.ceil(texts.length / config.embedding_batch_size);
  const vectors: number[][] = [];
  for (
    let offset = 0, batchIndex = 0;
    offset < texts.length;
    offset += config.embedding_batch_size, batchIndex++
  ) {
    assertRunning(runtime, 1000);
    const slice = texts.slice(offset, offset + config.embedding_batch_size);
    const batch = { runtime, projectId, config, provider: providerName, transport,
      phase, batchIndex, batchCount, input: slice, key, base };
    let result: EmbeddingBatch;
    if (providerName === "openai") {
      result = await openAIEmbeddingBatch(batch, meter, beforeRequest);
    } else {
      beforeRequest?.();
      try {
        result = await httpEmbeddingBatch(batch, base!);
      } catch (error) {
        rethrowDispatchError(error);
        // Failure accounting stays outside the provider span.
        await meter(null);
        throw error;
      }
    }
    await meter(result.tokens, result.model);
    const validated = validatedVectors(
      result.rows,
      slice.length,
      config.embedding_dim,
      providerName !== "ollama",
    );
    // Vector validation runs after the physical Span and metering. Decide once,
    // including for a 200 with invalid vectors or a retry that also overflowed.
    const snapshot = result.snapshot;
    if (typeof validated === "string") {
      logProviderCall(runtime, {
        ...snapshot,
        provider_call_id: result.providerCallId,
        kind: "embedding", provider: providerName, phase, project_id: projectId,
        transport_outcome: "ok", outcome: "validation_error",
        validation_reason: validated, error_code: "embedding_configuration_rejected",
      });
      embeddingConfigError();
    }
    if (snapshot) logProviderCall(runtime, snapshot);
    vectors.push(...validated);
  }
  try {
    await addUsage(runtime.db, projectId, {
      embedding_tokens: countTokens(texts.join("\n")),
    });
  } catch {
    emitStructuredLog({ event: "embedding_usage_record_failed", project_id: projectId, outcome: "error" }, "error");
  }
  return vectors;
}


type EmbeddingAttempt = ReturnType<typeof summarizeEmbeddingResponse> & Record<string, unknown> & {
  provider_call_id: string;
  http_status: number | null;
  attempt: number;
};
type EmbeddingBatch = {
  rows: unknown;
  tokens: unknown;
  model?: string;
  providerCallId: string;
  snapshot?: EmbeddingAttempt;
};
type MeterEmbeddingFailure = (tokens: unknown) => Promise<void> | undefined;

type EmbeddingBatchContext = {
  runtime: Runtime;
  projectId: string;
  config: ModelConfig;
  provider: ModelConfig["embedding_provider"];
  transport: ModelTransport;
  phase: EmbeddingPhase;
  batchIndex: number;
  batchCount: number;
  input: string[];
  key: string;
  base: string | undefined;
};

type EmbeddingCallContext = EmbeddingBatchContext & {
  routeTemplate: "/v1/embeddings" | "/api/embed";
  attempt: number;
  timeoutMs: number;
  timeoutKind: TimeoutKind;
  payload: object;
  capture: TransportCapture;
  requestTimedOut?: () => boolean;
  signal?: AbortSignal;
};

async function observeEmbeddingCall<T>(
  ctx: EmbeddingCallContext,
  work: () => Promise<T>,
) {
  const providerCallId = crypto.randomUUID();
  const request = diagnose(() => summarizeEmbeddingRequest(ctx.provider, ctx.payload, ctx.input));
  let snapshot: EmbeddingAttempt | undefined;
  const value = await observeModelCall(ctx.runtime.tracing, ctx.capture, work, (result, span) => {
    const response = summarizeEmbeddingResponse(ctx.provider, result.value, {
      errorUsage: rawErrorUsage(result.apiError),
      apiError: result.apiError,
    });
    const { transport } = result;
    const outcome = result.outcome === "build_error" && ctx.signal?.aborted &&
      result.error instanceof DispatchError && result.error.cause === ctx.signal.reason
      ? "aborted" : result.outcome;
    snapshot = {
      ...request, ...response, ...transport, provider_call_id: providerCallId,
      provider: ctx.provider, kind: "embedding", operation: "embeddings.create",
      transport: ctx.transport, http_method: "POST", route_template: ctx.routeTemplate,
      phase: ctx.phase, project_id: ctx.projectId, operation_id: ctx.runtime.operationId ?? null,
      batch_index: ctx.batchIndex, batch_count: ctx.batchCount, attempt: ctx.attempt,
      timeout_ms: safeUsageValue(Math.round(ctx.timeoutMs)), timeout_kind: ctx.timeoutKind, outcome,
      trace_id: span?.ids.trace_id ?? null, span_id: span?.ids.span_id ?? null,
      upstream_request_id: transport.upstream_request_id ?? response.upstream_request_id,
      byte_scan_truncated: Boolean(transport.byte_scan_truncated || transport.request_query_scan_truncated ||
        request?.request_byte_scan_truncated || response.byte_scan_truncated),
    };
    if (outcome !== "ok") span?.setStatus({ code: "error" });
    if (span) span.setProviderCall(snapshot);
    else if (ctx.runtime.tracing) snapshot.span_capture_failed = true;
  }, ctx.requestTimedOut, ctx.signal).catch((error) => {
    if (snapshot) logProviderCall(ctx.runtime, snapshot);
    throw error;
  });
  return { value, providerCallId, snapshot };
}

async function openAIEmbeddingBatch(
  batch: EmbeddingBatchContext,
  meterFailure: MeterEmbeddingFailure,
  beforeRequest?: () => void,
): Promise<EmbeddingBatch> {
  const { runtime, config, key, base, phase, input } = batch;
  const timeoutMs = Math.max(1, Math.min(10_000, runtime.deadline - Date.now()));
  const client = new UsageOpenAI({
    apiKey: key,
    baseURL: base,
    fetch: modelFetch(runtime, usesOpenAIBaseUrl(base) ? runtime.modelFetch : undefined, true),
    maxRetries: 0,
    timeout: timeoutMs,
  });
  let deadlineSignal: AbortSignal | undefined;
  let signal = runtime.signal;
  if (Number.isFinite(runtime.deadline)) {
    deadlineSignal = AbortSignal.timeout(
      Math.max(1, runtime.deadline - Date.now()),
    );
    signal = signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal;
  }
  for (let attempt = 0; ; attempt++) {
    beforeRequest?.();
    const payload: OpenAI.Embeddings.EmbeddingCreateParams = {
      model: config.embedding_model,
      input,
      encoding_format: "float",
      dimensions: config.embedding_dim,
    };
    const capture: TransportCapture = {};
    clientCaptures.set(client, capture);
    try {
      const { value, providerCallId, snapshot } = await observeEmbeddingCall({
        ...batch, routeTemplate: "/v1/embeddings", attempt: attempt + 1,
        timeoutMs, timeoutKind: deadlineSignal ? "client_abort_signal" : "sdk_client_timeout",
        payload, capture, signal, requestTimedOut: () => deadlineSignal?.aborted === true ||
          (runtime.signal?.aborted === true && read(runtime.signal.reason, "name") === "TimeoutError"),
      }, () => client.embeddings.create(payload, { signal }));
      return {
        rows: value?.data,
        tokens: value?.usage?.prompt_tokens ?? value?.usage?.total_tokens,
        model: value?.model, providerCallId, snapshot,
      };
    } catch (error) {
      rethrowDispatchError(error);
      if (capture.sentAt !== undefined) {
        const usage = errorUsage(error);
        await meterFailure(usage?.input_tokens);
      }
      if (runtime.signal?.aborted) {
        if (read(runtime.signal.reason, "name") === "TimeoutError") throw embeddingError();
        throw runtime.signal.reason;
      }
      if (error instanceof SyntaxError) embeddingConfigError();
      const retry =
        phase === "document" &&
        attempt < 2 &&
        !signal?.aborted &&
        embeddingRetryDelay(error, attempt);
      if (
        typeof retry === "number" &&
        retry < runtime.deadline - Date.now()
      ) {
        beforeRequest?.();
        await delay(retry, undefined, { signal }).catch(() => undefined);
        if (!signal?.aborted) continue;
      }
      const failure = embeddingError(
        error instanceof OpenAI.APIError ? error.status : undefined,
      );
      const raw = rawErrorUsage(error);
      if (raw) capturedErrorUsage.set(failure, raw);
      throw failure;
    } finally {
      clientCaptures.delete(client);
    }
  }
}

async function httpEmbeddingBatch(batch: EmbeddingBatchContext, base: string): Promise<EmbeddingBatch> {
  const { runtime, provider: providerName, config, phase, input, key } = batch;
  const path = providerName === "jina" ? "embeddings" : "api/embed";
  const routeTemplate: "/v1/embeddings" | "/api/embed" =
    providerName === "jina" ? "/v1/embeddings" : "/api/embed";
  const payload: Record<string, unknown> = {
    model: config.embedding_model,
    input,
    truncate: true,
    dimensions: config.embedding_dim,
    ...(providerName === "jina"
      ? {
          task: phase === "query" ? "retrieval.query" : "retrieval.passage",
        }
      : {}),
  };
  const timeout = Math.max(
    1,
    Math.min(10_000, runtime.deadline - Date.now()),
  );
  const timeoutSignal = AbortSignal.timeout(timeout);
  const signal = runtime.signal
    ? AbortSignal.any([runtime.signal, timeoutSignal])
    : timeoutSignal;
  const capture: TransportCapture = {};

  let observed: {
    value: unknown;
    providerCallId: string;
    snapshot?: EmbeddingAttempt;
  };
  try {
    observed = await observeEmbeddingCall(
      {
        ...batch, routeTemplate, attempt: 1,
        timeoutMs: timeout, timeoutKind: "client_abort_signal", payload, capture,
        signal, requestTimedOut: () => timeoutSignal.aborted ||
          (runtime.signal?.aborted === true && read(runtime.signal.reason, "name") === "TimeoutError"),
      },
      async () => {
        const endpoint = new URL(path, `${base.replace(/\/+$/, "")}/`);
        const encoded = JSON.stringify(payload);
        const init = {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: encoded,
          signal,
        };
        const response = await dispatchModelRequest(runtime, () => {
          signal.throwIfAborted();
          return fetch(endpoint, init);
        }, capture, encoded);
        Object.assign(capture, responseHeaders(response.status, response.headers));
        if (response.status !== 200) {
          throw embeddingError(response.status);
        }
        return response.json();
      },
    );
  } catch (error) {
    if (error instanceof DispatchError) {
      if (signal.aborted && error.cause === signal.reason &&
          (!runtime.signal?.aborted || read(runtime.signal.reason, "name") === "TimeoutError"))
        throw new DispatchError("Model dispatch timed out", { cause: embeddingError() });
      throw error;
    }
    if (runtime.signal?.aborted) {
      if (read(runtime.signal.reason, "name") === "TimeoutError") throw embeddingError();
      throw runtime.signal.reason;
    }
    if (error instanceof SourceError) throw error;
    if (error instanceof SyntaxError) embeddingConfigError();
    throw embeddingError();
  }

  const output = observed.value as {
    data?: unknown;
    embeddings?: unknown;
    usage?: { total_tokens?: unknown };
    prompt_eval_count?: unknown;
    model?: unknown;
  } | null;
  return {
    rows: providerName === "jina" ? output?.data : output?.embeddings,
    tokens:
      providerName === "jina"
        ? output?.usage?.total_tokens
        : output?.prompt_eval_count,
    model: typeof output?.model === "string" ? output.model : undefined,
    providerCallId: observed.providerCallId,
    snapshot: observed.snapshot,
  };
}

function embeddingRetryDelay(error: unknown, attempt: number): number | false {
  if (!(error instanceof OpenAI.APIError)) return false;
  const advised = error.headers?.get("x-should-retry");
  if (advised === "false") return false;
  const status = error.status;
  if (
    advised !== "true" &&
    status !== undefined &&
    ![408, 409, 429].includes(status) &&
    status < 500
  )
    return false;
  const ms = error.headers?.get("retry-after-ms");
  const after = error.headers?.get("retry-after");
  const waitMs = ms ? Number(ms) : NaN;
  const wait = after
    ? Number.isFinite(Number(after))
      ? Number(after) * 1000
      : Date.parse(after) - Date.now()
    : NaN;
  if (waitMs >= 0 && waitMs <= 60_000) return waitMs;
  if (wait >= 0 && wait <= 60_000) return wait;
  return 500 * 2 ** attempt * (1 - Math.random() * 0.25);
}

async function recordEmbeddingUsage(
  runtime: Runtime,
  scope: UserScope | undefined,
  provider: ModelConfig["embedding_provider"],
  model: string,
  input: unknown,
): Promise<void> {
  if (!scope) return;
  const usageTag = normalizeUsageTag(runtime.usageTag);
  try {
    await writeUsageEvent(runtime.db, scope, new Date(), {
      kind: "embedding",
      provider,
      model,
      service_tier: null,
      ...(usageTag ? { usage_tag: usageTag } : {}),
      input_tokens: safeUsageValue(input),
      output_tokens: 0,
    });
  } catch {
    emitStructuredLog({ event: "embedding_usage_event_failed", project_id: scope.projectId, outcome: "error" }, "error");
  }
}

function rawErrorUsage(error: unknown) {
  if (!error || typeof error !== "object") return null;
  const captured = capturedErrorUsage.get(error);
  if (captured) return captured;
  for (const candidate of [error, read(error, "error"), read(error, "body")]) {
    const usage = read(candidate, "usage");
    if (isRecord(usage)) return usage;
  }
  return null;
}
export function errorUsage(error: unknown) {
  const raw = rawErrorUsage(error);
  if (!raw) return null;
  return diagnose(() => {
    const cache = summarizeCacheUsage(raw);
    return {
      invalid_token_usage: invalidTokenUsage(raw), invalid_cache_usage: invalidCacheUsage(raw),
      input_tokens: safeUsageValue(raw.input_tokens ?? raw.prompt_tokens),
      output_tokens: safeUsageValue(raw.output_tokens), total_tokens: safeUsageValue(raw.total_tokens),
      input_tokens_details: { cached_tokens: cache.cached_tokens, cache_write_tokens: cache.cache_write_tokens,
        cache_write_tokens_details: { ttl_30m_tokens: cache.cache_write_30m_tokens, ttl_12h_tokens: cache.cache_write_12h_tokens } },
    };
  }) ?? null;
}

function invalidTokenUsage(data: Record<string, unknown> | null): boolean {
  const values = [data?.input_tokens, data?.output_tokens, data?.total_tokens];
  if (values.some((value) => value != null && safeUsageValue(value) === null))
    return true;
  return (
    values.every((value) => value != null) &&
    Number(values[2]) !== Number(values[0]) + Number(values[1])
  );
}

function invalidCacheUsage(data: Record<string, unknown> | null): boolean {
  const details = data?.input_tokens_details as Record<string, unknown> | null;
  const writes = details?.cache_write_tokens_details as Record<
    string,
    unknown
  > | null;
  return [
    details?.cached_tokens,
    details?.cache_write_tokens,
    writes?.ttl_30m_tokens,
    writes?.ttl_12h_tokens,
  ].some((value) => value != null && safeUsageValue(value) === null);
}

function consistentCacheUsage(input: number | null, cache: ReturnType<typeof summarizeCacheUsage>) {
  const write = cache.cache_write_tokens ?? 0;
  if (input !== null && (cache.cached_tokens ?? 0) + write > input) return false;
  const short = cache.cache_write_30m_tokens;
  const long = cache.cache_write_12h_tokens;
  if (short === null && long === null) return write === 0;
  return short !== null && long !== null && short + long === write;
}
