/** Provider requests share fixed prompts and numerical usage; no model text enters logs. */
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
  inSpan, markSent, modelLabel, observeModelCall, responseHeaders,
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
import { writeUsageEvent } from "./usage.js";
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

export const countTokens = (text: string): number => encode(text).length;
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
const clientCaptures = new WeakMap<OpenAI, TransportCapture>();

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
    if (capture) markSent(capture, init?.body);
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
  return new UsageOpenAI({
    apiKey: runtime.env.OPENAI_API_KEY,
    baseURL: runtime.env.OPENAI_BASE_URL,
    defaultHeaders: base.llm_openai_default_header ?? undefined,
    defaultQuery: base.llm_openai_default_query ?? undefined,
    maxRetries: 0,
    timeout: Math.max(1, Math.min(timeoutMs, runtime.deadline - Date.now())),
    fetch: fetcher,
  });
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
};

const requestObservers = new WeakMap<object, (body: object) => void>();
export function observeResponsesRequest(request: object, body: object) {
  diagnose(() => requestObservers.get(request)?.(body));
}

function responsesContext(diagnostics: ResponsesDiagnostics) {
  const { kind, provider_call_id, transport, project_id, operation_id, request_number,
    attempt, request_message_count, timeout_ms, timeout_kind } = diagnostics;
  return {
    event: "model_usage", provider: "openai", operation: "responses.create",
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
      span?.setAttributes(diagnostics.snapshot);
    }, diagnostics.requestTimedOut, diagnostics.signal);
  } finally {
    requestObservers.delete(request);
    if (observedBody) bodyCaptures.delete(observedBody);
  }
}

export function emitResponsesObservationLog(
  runtime: Runtime,
  projectId: string,
  diagnostics: ResponsesDiagnostics,
  metadata?: ModelMetadata,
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
    emitStructuredLog({
      ...fields, ...missing,
      project_id: fields.project_id ?? projectId,
      operation_id: fields.operation_id ?? runtime.operationId ?? null,
    });
  });
}

async function emitExternalBillingDebit(runtime: Runtime, projectId: string, totalUsage: number, operationId: string | null) {
  const timeout = 10_000;
  const attrs = {
    provider_call_id: crypto.randomUUID(), provider: "admin_billing",
    operation: "billing_debit", transport: "admin_http", http_method: "PUT",
    route_template: "/api/v1/billing/project/:project_id", project_id: projectId,
    operation_id: operationId, timeout_ms: timeout, timeout_kind: "client_abort_signal",
  };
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
        const response = await fetch(endpoint, {
          method: "PUT", signal, body,
          headers: {
            Authorization: `Bearer ${runtime.env.ADMIN_TOKEN ?? ""}`,
            "Content-Type": "application/json",
            "X-Request-ID": crypto.randomUUID(),
          },
        });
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
        const snapshot = { event: "external_billing", ...attrs, ...transportResult(capture, started, false), errno, outcome,
          trace_id: span?.ids.trace_id ?? null, span_id: span?.ids.span_id ?? null };
        if (outcome !== "ok") span?.setStatus({ code: "error" });
        span?.setAttributes(snapshot);
        emitStructuredLog(snapshot);
      }
    });
  } catch {
    emitStructuredLog({ event: "billing_debit_failed", project_id: projectId, outcome: "error" }, "warn");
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
  },
  diagnostics?: ResponsesDiagnostics,
): Promise<void> {
  const occurredAt = new Date();
  const data = usage as Record<string, unknown> | null;
  const input = data?.input_tokens;
  const output = data?.output_tokens;
  const total = data?.total_tokens;
  const malformed =
    kind === "agent_loop" &&
    (data?.invalid_token_usage === true || invalidTokenUsage(data));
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
  if (diagnostics) {
    emitResponsesObservationLog(runtime, projectId, diagnostics, providerMetadata);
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
      trace_id: null, span_id: null,
    }));
  }
  const userId = providerMetadata?.userId;
  if (userId && (kind === "fact_extraction" || kind === "agent_loop")) {
    try {
      await writeUsageEvent(runtime.db, { projectId, userId }, occurredAt, {
        kind,
        provider: "openai",
        model:
          providerMetadata.model ?? providerMetadata.requestedModel ?? null,
        service_tier: providerMetadata.service_tier ?? null,
        usage_valid: !malformed && !invalidCache,
        input_tokens: complete ? Number(input) : null,
        output_tokens: complete ? Number(output) : null,
        ...details,
      });
    } catch {
      // Per-user export and the established project billing have independent write paths.
      emitStructuredLog({ event: "model_usage_event_failed", kind, project_id: projectId, outcome: "error" }, "warn");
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
          emitStructuredLog({ event: "billing_debit_failed", project_id: projectId, outcome: "error" }, "warn");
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
  if (kind === "agent_loop" && output != null && Number(output) > 32768)
    throw new SourceError(
      "maintenance_completion_length",
      "Provider exceeded the single-response output budget",
      502,
    );
}
function vectorValidationReason(
  rows: unknown,
  count: number,
  dimensions: number,
  indexed: boolean,
): string {
  if (!Array.isArray(rows)) return "rows_not_array";
  if (rows.length !== count) return "count_mismatch";
  let vectors: unknown[];
  if (indexed) {
    const ordered: unknown[] = Array(count);
    const indices = new Set<number>();
    for (const item of rows) {
      if (!item || typeof item !== "object") return "invalid_row_item";
      const row = item as { index?: unknown; embedding?: unknown };
      if (
        !Number.isSafeInteger(row.index) ||
        Number(row.index) < 0 ||
        Number(row.index) >= count
      )
        return "invalid_index";
      if (indices.has(Number(row.index))) return "duplicate_index";
      indices.add(Number(row.index));
      ordered[Number(row.index)] = row.embedding;
    }
    vectors = ordered;
  } else vectors = rows;
  for (const v of vectors) {
    if (!Array.isArray(v)) return "vector_not_array";
    if (v.length !== dimensions) return "dimension_mismatch";
    if (v.some((x) => typeof x !== "number" || !Number.isFinite(x)))
      return "non_finite_value";
  }
  return "invalid_response";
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
function validatedVectors(
  rows: unknown,
  count: number,
  dimensions: number,
  indexed: boolean,
): number[][] {
  if (!Array.isArray(rows) || rows.length !== count)
    return embeddingConfigError();
  let vectors: unknown[];
  if (indexed) {
    const ordered: unknown[] = Array(count);
    const indices = new Set<number>();
    for (const item of rows) {
      if (!item || typeof item !== "object") return embeddingConfigError();
      const row = item as { index?: unknown; embedding?: unknown };
      if (
        !Number.isSafeInteger(row.index) ||
        Number(row.index) < 0 ||
        Number(row.index) >= count ||
        indices.has(Number(row.index))
      )
        return embeddingConfigError();
      indices.add(Number(row.index));
      ordered[Number(row.index)] = row.embedding;
    }
    vectors = ordered;
  } else vectors = rows;
  for (const v of vectors)
    if (
      !Array.isArray(v) ||
      v.length !== dimensions ||
      v.some((x) => typeof x !== "number" || !Number.isFinite(x))
    )
      return embeddingConfigError();
  return vectors as number[][];
}
/** One bounded input is sent per batch; query requests are never automatically retried. */
export async function embeddings(
  runtime: Runtime,
  projectId: string,
  texts: string[],
  phase: EmbeddingPhase = "document",
  userId?: string,
  config?: ModelConfig,
  beforeRequest?: () => void,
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
): Promise<number[][]> {
  if (!texts.length) return [];
  const config = resolvedConfig ?? (await getConfig(runtime, projectId));
  if (phase === "query" && userId) {
    if (!config.enable_event_embedding) return [];
    // Empty accounts have no vectors to match and cannot own a billable embedding.
    const account = await runtime.db.query(
      "SELECT 1 FROM memoia.users WHERE project_id=$1 AND id=$2",
      [projectId, userId],
    );
    if (!account.rows.length) return [];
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
        // Failure accounting stays outside the provider span.
        await meter(null);
        throw error;
      }
    }
    await meter(result.tokens, result.model);
    try {
      vectors.push(
        ...validatedVectors(
          result.rows,
          slice.length,
          config.embedding_dim,
          providerName !== "ollama",
        ),
      );
    } catch (error) {
      diagnose(() => {
        const snapshot = result.snapshot;
        emitStructuredLog({
          event: "embedding_validation_failed",
          provider_call_id: result.providerCallId,
          kind: "embedding",
          provider: providerName,
          transport,
          phase,
          project_id: projectId,
          operation_id: runtime.operationId ?? null,
          batch_index: batchIndex,
          batch_count: batchCount,
          attempt: snapshot?.attempt ?? 1,
          requested_model: modelLabel(config.embedding_model),
          model: snapshot?.model ?? modelLabel(result.model),
          http_status: snapshot?.http_status ?? null,
          outcome: "validation_error",
          trace_id: snapshot?.trace_id ?? null,
          span_id: snapshot?.span_id ?? null,
          validation_reason: vectorValidationReason(
            result.rows,
            slice.length,
            config.embedding_dim,
            providerName !== "ollama",
          ),
          error_code:
            error instanceof SourceError
              ? error.code
              : "embedding_configuration_rejected",
          input_count: slice.length,
          requested_dimensions: safeUsageValue(config.embedding_dim),
          output_vector_count: snapshot?.output_vector_count ?? null,
          output_dimensions: snapshot?.output_dimensions ?? null,
        });
      });
      throw error;
    }
  }
  try {
    await addUsage(runtime.db, projectId, {
      embedding_tokens: countTokens(texts.join("\n")),
    });
  } catch {
    emitStructuredLog({ event: "embedding_usage_record_failed", project_id: projectId, outcome: "error" }, "warn");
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
    const { outcome, transport } = result;
    snapshot = {
      ...request, ...response, ...transport, provider_call_id: providerCallId,
      event: "model_usage", provider: ctx.provider, kind: "embedding", operation: "embeddings.create",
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
    span?.setAttributes(snapshot);
    emitStructuredLog(snapshot);
  }, ctx.requestTimedOut, ctx.signal);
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
    fetch: usesOpenAIBaseUrl(base) ? runtime.modelFetch : undefined,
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
        payload, capture, signal, requestTimedOut: () => deadlineSignal?.aborted === true,
      }, () => client.embeddings.create(payload, { signal }));
      return {
        rows: value?.data,
        tokens: value?.usage?.prompt_tokens ?? value?.usage?.total_tokens,
        model: value?.model, providerCallId, snapshot,
      };
    } catch (error) {
      const usage = errorUsage(error);
      await meterFailure(usage?.input_tokens);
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
        signal, requestTimedOut: () => timeoutSignal.aborted,
      },
      async () => {
        const endpoint = new URL(path, `${base.replace(/\/+$/, "")}/`);
        const encoded = JSON.stringify(payload);
        markSent(capture, encoded);
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: encoded,
          signal,
        });
        Object.assign(capture, responseHeaders(response.status, response.headers));
        if (response.status !== 200) {
          throw embeddingError(response.status);
        }
        return response.json();
      },
    );
  } catch (error) {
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
  try {
    await writeUsageEvent(runtime.db, scope, new Date(), {
      kind: "embedding",
      provider,
      model,
      service_tier: null,
      input_tokens: safeUsageValue(input),
      output_tokens: 0,
    });
  } catch {
    emitStructuredLog({ event: "embedding_usage_event_failed", project_id: scope.projectId, outcome: "error" }, "warn");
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
