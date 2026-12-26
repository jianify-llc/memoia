import { AsyncLocalStorage } from "node:async_hooks";
import { APIError } from "openai";
import pg from "pg";
import { SourceError } from "./errors.js";
import { currentAppTrace } from "./app-trace.js";

export type SpanAttribute = string | number | boolean;
export type SpanAttributes = Record<string, SpanAttribute | null | undefined>;
export type SpanHandle = {
  ids: { trace_id: string | null; span_id: string | null };
  setAttributes(attributes: Record<string, unknown>): void;
  setProviderCall(fields: Record<string, unknown>): void;
  setStatus(status: Pick<TracingSpanStatus, "code">): void;
};

const MAX_IDENTIFIER_BYTES = 128;
export const MAX_STRING_BYTES = 256;
const MAX_LOG_BYTES = 16_384;
const INVOCATION_LOG_BYTES = 192 * 1024;
const LOG_SUMMARY_BYTES = 512;
const BILLING_LOG_BYTES = 8 * 1024;
const ERROR_LOG_BYTES = MAX_LOG_BYTES;
const COMPLETION_LOG_BYTES = 2048;
const BILLING_FAILURE_EVENTS = new Set(["model_usage_event_failed", "billing_debit_failed", "usage_record_failed"]);
const invocationLog = new AsyncLocalStorage<{
  remaining: number;
  errorRemaining: number;
  billingRemaining: number;
  completionRemaining: number;
  exhausted: { info: boolean; error: boolean };
}>();
export function withInvocationLogBudget<A extends unknown[], T>(work: (...args: A) => T) {
  return (...args: A): T => invocationLog.run(
    {
      remaining: INVOCATION_LOG_BYTES - 2 * LOG_SUMMARY_BYTES - BILLING_LOG_BYTES - ERROR_LOG_BYTES - COMPLETION_LOG_BYTES,
      errorRemaining: ERROR_LOG_BYTES,
      billingRemaining: BILLING_LOG_BYTES,
      completionRemaining: COMPLETION_LOG_BYTES,
      exhausted: { info: false, error: false },
    }, work, ...args,
  );
}
export const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/g;
export const LINE_BREAKS = /[\r\n\u2028\u2029]/;

export function diagnose<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const read = (source: unknown, key: string): unknown =>
  isRecord(source) ? diagnose(() => source[key]) : undefined;

function utf8Prefix(value: string, limit: number) {
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    const width = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : char.length === 2 ? 4 : 3;
    if (bytes + width > limit) break;
    bytes += width;
    end += char.length;
  }
  return { bytes, end };
}

export const utf8ByteLength = (value: string) => utf8Prefix(value, Infinity).bytes;
export const truncateUtf8 = (value: string, maxBytes: number) =>
  value.slice(0, utf8Prefix(value, maxBytes).end);

export class ScanBudget {
  truncated = false;
  fieldsTruncated = false;
  private nodes = 256;
  constructor(private remaining = 1_048_576) {}
  visit(depth: number) {
    if (--this.nodes >= 0 && depth <= 6) return true;
    this.fieldsTruncated = true;
    return false;
  }
  measureUtf8(value: unknown): number | null {
    if (typeof value !== "string") return null;
    if (value.length > this.remaining) {
      this.remaining = 0;
      this.truncated = true;
      return null;
    }
    this.remaining -= value.length;
    return utf8ByteLength(value);
  }
}

export function cleanSingleLine(value: unknown, maxBytes = MAX_IDENTIFIER_BYTES) {
  return typeof value === "string"
    ? truncateUtf8(value, maxBytes).replace(LINE_BREAKS_GLOBAL, " ").replace(CONTROL_CHARS, " ").trim() || null
    : null;
}
const LINE_BREAKS_GLOBAL = new RegExp(LINE_BREAKS.source, "g");
export const modelLabel = cleanSingleLine;
export const upstreamRequestId = cleanSingleLine;
export const safeFiniteNumber = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
export const safeUsageValue = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
export const safeHttpStatus = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
export const observedHttpMethod = (method: string) =>
  ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method) ? method : "other";
export const safeUuid = (value: unknown) =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : null;
export function safeProjectId(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return null;
  const slug = cleanSingleLine(value, 64);
  return slug && /^(?:__root__|[a-zA-Z0-9][a-zA-Z0-9_-]*)$/.test(slug) ? slug : null;
}
export function postgresSqlstate(error: unknown) {
  const code = error instanceof pg.DatabaseError ? error.code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

function parseContentLength(
  header: string | null | undefined,
): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return safeUsageValue(parsed);
}

function parseRetryAfterMs(
  headers: Pick<Headers, "get"> | null | undefined,
): number | null {
  if (!headers) return null;
  const msHeader = headers.get("retry-after-ms")?.trim();
  if (msHeader) {
    const ms = Number(msHeader);
    if (Number.isFinite(ms) && ms >= 0) return Math.round(ms);
  }
  const after = headers.get("retry-after")?.trim();
  if (!after) return null;
  const seconds = Number(after);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const at = Date.parse(after);
  if (Number.isFinite(at)) return Math.max(0, Math.round(at - Date.now()));
  return null;
}

/** Reads already-encoded binary body byte size without serializing or reading streams. */

function readBinaryBodyBytes(body: unknown): number | null {
  if (typeof body === "string") return new ScanBudget().measureUtf8(body);
  if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) return body.byteLength;
  return body instanceof Blob ? body.size : null;
}

export function errorFields(body: unknown, apiError?: APIError | null) {
  return {
    provider_error_code: cleanSingleLine(read(body, "code") ?? apiError?.code),
    provider_error_type: cleanSingleLine(read(body, "type") ?? apiError?.type),
  };
}

type HeaderObservation = ReturnType<typeof responseHeaders>;
export type TransportCapture = Partial<HeaderObservation> & {
  sentAt?: number;
  request_body_bytes?: number | null;
  byte_scan_truncated?: boolean;
  request_query?: Record<string, unknown> | null;
  request_query_param_count?: number;
  request_query_scan_truncated?: boolean;
};
export function responseHeaders(status: unknown, headers: Headers | undefined, requestId?: string | null) {
  return {
    http_status: safeHttpStatus(status),
    upstream_request_id: upstreamRequestId(requestId ?? diagnose(() => headers?.get("x-request-id"))),
    upstream_cf_ray: cleanSingleLine(diagnose(() => headers?.get("cf-ray"))),
    retry_after_ms: diagnose(() => parseRetryAfterMs(headers)) ?? null,
    response_content_length: parseContentLength(diagnose(() => headers?.get("content-length"))),
  };
}

export function markSent(capture: TransportCapture, body: unknown) {
  capture.request_body_bytes = diagnose(() => readBinaryBodyBytes(body)) ?? null;
  capture.byte_scan_truncated = typeof body === "string" && capture.request_body_bytes === null;
  capture.sentAt = performance.now();
}

export function transportResult(capture: TransportCapture, startedAt: number, received: boolean, error?: APIError | null) {
  const { sentAt, request_body_bytes, ...headers } = capture;
  return {
    ...responseHeaders(error?.status, error?.headers, error?.requestID), ...headers,
    request_sent: received || sentAt !== undefined || typeof error?.status === "number",
    request_body_bytes: request_body_bytes ?? null,
    response_body_bytes: null,
    duration_ms: Math.max(0, Math.round(performance.now() - (sentAt ?? startedAt))),
  };
}

const PRIORITY_SPAN_KEYS = `
  provider_call_id provider operation transport kind ingress cf_colo internal_dispatch_id
  project_id operation_id request_number
  attempt request_sent http_status duration_ms outcome response_status incomplete_reason
  request_query.api-version request_query.version request_query.alt
  provider_error_code provider_error_type upstream_request_id upstream_cf_ray response_id
  previous_response_id comparison_response_id response_previous_response_id
  requested_model model usage_known usage_complete input_tokens output_tokens total_tokens
  reported_input_tokens reported_output_tokens reported_total_tokens prompt_tokens
  reasoning_tokens non_reasoning_output_tokens non_reasoning_output_tokens_source
  cached_tokens cache_write_tokens cache_write_30m_tokens cache_write_12h_tokens
  requested_service_tier service_tier requested_reasoning_effort reasoning_effort
  requested_reasoning_mode requested_max_output_tokens reported_max_output_tokens
  request_message_count store tool_choice input_item_count tool_count has_previous_response_id
  has_comparison_response_id function_call_count function_call_names compaction_item_count
  compaction_encrypted_bytes other_output_item_count byte_scan_truncated error.code
  prompt_cache_diagnostics.type prompt_cache_diagnostics.reason
  prompt_cache_diagnostics.comparison_reusable_tokens prompt_cache_diagnostics.cache_missed_tokens
`.trim().split(/\s+/);
const SPAN_PATHS: Record<string, string> = {
  input_tokens_details: "usage.input_tokens_details",
  output_tokens_details: "usage.output_tokens_details",
  usage_extra: "usage",
  "http.route": "http.route",
  "http.response.status_code": "http.response.status_code",
  "memoia.request_id": "memoia.request_id",
  "memoia.project_id": "memoia.project_id",
  "memoia.user_id": "memoia.user_id",
  "memoia.operation_id": "memoia.operation_id",
  "db.response.status_code": "db.response.status_code",
  "error.code": "error.code",
};
const escapeSpanKey = (key: string) => key.replaceAll("\\", "\\\\").replaceAll(".", "\\.");
const REPORTED_TOTALS = new Set(["reported_input_tokens", "reported_output_tokens", "reported_total_tokens"]);
const OMITTED = "span_fields_omitted";

function spanBytes([key, value]: [string, SpanAttribute]) {
  return utf8ByteLength(JSON.stringify(key)) + utf8ByteLength(JSON.stringify(value)) + 8;
}

function packSpanAttributes(snapshot: Record<string, unknown>, initial: SpanAttributes) {
  const fields = new Map<string, SpanAttribute>();
  let omitted = false;
  let nodes = MAX_LOG_NODES;
  const visit = (value: unknown, path: string, depth = 1): void => {
    if (--nodes < 0 || depth > MAX_LOG_DEPTH || path.length > 128) { omitted = true; return; }
    if (isRecord(value)) {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        visit(value[key], path + "." + escapeSpanKey(key), depth + 1);
        if (nodes < 0) break;
      }
      return;
    }
    if (Array.isArray(value)) {
      if (!value.length) return;
      if (!boundedLogShape(value)) { omitted = true; return; }
      value = path === "function_call_names" ? value.join(",") : JSON.stringify(value);
    }
    if (value === "" || (typeof value !== "string" && typeof value !== "boolean" &&
      safeFiniteNumber(value) === null)) return;
    if (fields.has(path) || utf8ByteLength(path) > 128 ||
      (typeof value === "string" && utf8Prefix(value, MAX_STRING_BYTES).end !== value.length)) {
      omitted = true;
    } else {
      fields.set(path, value as SpanAttribute);
    }
  };

  for (const key in snapshot) {
    if (key !== "usage_extra" && key !== "event" && key !== OMITTED && !(snapshot.usage_complete && REPORTED_TOTALS.has(key))) {
      const path = Object.hasOwn(SPAN_PATHS, key) ? SPAN_PATHS[key]
        : Object.hasOwn(initial, key) ? key : escapeSpanKey(key);
      visit(snapshot[key], path);
      if (nodes < 0) break;
    }
  }
  visit(snapshot.usage_extra, "usage");
  const prioritized: Array<[string, SpanAttribute]> = [];
  for (const key of PRIORITY_SPAN_KEYS) {
    const value = fields.get(key);
    if (value !== undefined) prioritized.push([key, value]);
    fields.delete(key);
  }
  const remaining = [...fields].sort(([left], [right]) => Number(right.startsWith("usage.")) -
    Number(left.startsWith("usage.")));
  const entries = prioritized.concat(remaining);
  const out: Array<[string, SpanAttribute]> = [];
  let bytes = 0;
  for (const [index, entry] of entries.entries()) {
    const reserve = omitted || index + 1 < entries.length;
    const size = spanBytes(entry);
    if (out.length < (reserve ? 63 : 64) && bytes + size <= 8192 - (reserve ? spanBytes([OMITTED, true]) : 0)) {
      out.push(entry);
      bytes += size;
    } else {
      omitted = true;
    }
  }
  if (omitted) out.push([OMITTED, true]);
  return Object.fromEntries(out);
}

type LogFields = Record<string, unknown>;
const jsonBytes = (value: unknown) => utf8ByteLength(JSON.stringify(value) ?? "null");
const MAX_LOG_NODES = 2048;
const MAX_LOG_DEPTH = 10;

function boundedLogShape(payload: unknown) {
  let nodes = MAX_LOG_NODES, chars = INVOCATION_LOG_BYTES;
  const visit = (value: unknown, depth: number): boolean => {
    if (--nodes < 0 || depth > MAX_LOG_DEPTH) return false;
    if (typeof value === "string") return (chars -= value.length) >= 0;
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value)) {
      if (value.length > nodes) return false;
      for (const item of value) if (!visit(item, depth + 1)) return false;
    } else if (isRecord(value)) {
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if ((chars -= key.length) < 0 || !visit(value[key], depth + 1)) return false;
      }
    }
    return true;
  };
  return visit(payload, 0);
}

function* splitLogValue(value: unknown, limit: number): Generator<unknown> {
  if (jsonBytes(value) <= limit) yield value;
  else if (isRecord(value)) yield* splitLogFields(value, limit);
  else if (Array.isArray(value) && value.length > 1) {
    const middle = Math.ceil(value.length / 2);
    yield* splitLogValue(value.slice(0, middle), limit);
    yield* splitLogValue(value.slice(middle), limit);
  } else {
    yield { truncated_for_log_budget: true };
  }
}

/** Keep top-level groups intact when possible. Readers merge object fragments
 * by path and concatenate array fragments in part_index order. */
function* splitLogFields(fields: LogFields, limit: number): Generator<LogFields> {
  let part: LogFields = Object.create(null);
  let bytes = 2;
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const keyBytes = jsonBytes(key) + 1;
    for (const fragment of splitLogValue(value, limit - keyBytes - 2)) {
      const size = keyBytes + jsonBytes(fragment);
      if (bytes + size + 1 > limit || Object.hasOwn(part, key)) {
        if (bytes > 2) yield part;
        part = Object.create(null);
        bytes = 2;
      }
      if (bytes + size > limit) {
        yield { truncated_for_log_budget: true };
      } else {
        part[key] = fragment;
        bytes += size + (bytes > 2 ? 1 : 0);
      }
    }
  }
  if (bytes > 2) yield part;
}

// Only projected scalars can enter the compact receipt. Never copy nested payloads.
function compactError(payload: LogFields) {
  const fields: LogFields = { truncated_for_log_budget: true };
  for (const key of [
    "event", "kind", "ingress", "cf_colo", "internal_dispatch_id", "provider_call_id", "request_id", "project_id", "operation_id", "trace_id", "span_id", "app_trace_id", "app_span_id", "app_parent_span_id", "app_trace_flags", "attempt_id", "cf_ray", "method", "route",
    "provider", "operation", "job", "outcome", "error_code", "provider_error_code", "provider_error_type", "sqlstate",
  ]) {
    if (Object.hasOwn(payload, key)) fields[key] = cleanSingleLine(payload[key], key.endsWith("_code") ? 128 : 64);
  }
  if (Object.hasOwn(payload, "attempt")) fields.attempt = safeUsageValue(payload.attempt);
  if (Object.hasOwn(payload, "http_status")) fields.http_status = safeHttpStatus(payload.http_status);
  if (Object.hasOwn(payload, "duration_ms")) fields.duration_ms = safeUsageValue(payload.duration_ms);
  if (Object.hasOwn(payload, "occurred_at_ms")) fields.occurred_at_ms = safeUsageValue(payload.occurred_at_ms);
  return fields;
}

export function emitStructuredLog(
  payload: Record<string, unknown>,
  level: "info" | "warn" | "error" = "info",
): void {
  diagnose(() => {
    const context = currentAppTrace();
    if (context) payload = { app_trace_id: context.traceId, app_span_id: context.spanId,
      app_trace_flags: context.traceFlags, ...payload };
    const header = Object.fromEntries(
      ["event", "provider_call_id", "kind", "project_id", "operation_id", "attempt_id", "outcome", "trace_id", "span_id", "app_trace_id", "app_span_id", "app_parent_span_id"]
        .filter((key) => Object.hasOwn(payload, key)).map((key) => [key, payload[key]]),
    );
    const line = JSON.stringify(boundedLogShape(payload) ? payload
      : level === "error" ? compactError(payload) : { ...header, truncated_for_log_budget: true });
    let lines = [line];
    if (utf8ByteLength(line) > MAX_LOG_BYTES) {
      const groups = Object.fromEntries(Object.entries(payload).filter(([key]) => !Object.hasOwn(header, key)));
      const parts = [...splitLogFields(groups, MAX_LOG_BYTES - jsonBytes(header) - 64)];
      lines = parts.map((fields, index) => JSON.stringify({ ...header, ...fields, part_index: index + 1, part_count: parts.length }));
    }
    const budget = invocationLog.getStore();
    if (budget) {
      const fullBytes = lines.reduce((sum, line) => sum + utf8ByteLength(line) + 1, 0);
      let bytes = fullBytes;
      let allowance: "remaining" | "billingRemaining" | "errorRemaining" | "completionRemaining" = "remaining";
      if ((payload.event === "http_request_complete" || payload.event === "http_request_error") && bytes > budget.remaining) {
        const compact = JSON.stringify(compactError(payload));
        lines = [compact]; bytes = utf8ByteLength(compact) + 1;
        allowance = "completionRemaining";
      }
      if (level === "error" && allowance === "remaining" && bytes > budget.remaining) {
        const billing = payload.operation === "billing_debit" ||
          (typeof header.event === "string" && BILLING_FAILURE_EVENTS.has(header.event));
        allowance = billing ? "billingRemaining" : "errorRemaining";
        if (bytes > budget[allowance]) {
          const compact = JSON.stringify(compactError(payload));
          lines = [compact];
          bytes = utf8ByteLength(compact) + 1;
          if (bytes <= budget.remaining) allowance = "remaining";
        }
      }
      if (bytes > budget[allowance]) {
        const bucket = level === "error" ? "error" : "info";
        if (!budget.exhausted[bucket]) {
          budget.exhausted[bucket] = true;
          console[level](JSON.stringify({
            log_budget_exhausted: true, dropped_level: level, event: cleanSingleLine(header.event, 64),
            provider_call_id: cleanSingleLine(header.provider_call_id, 64),
            outcome: cleanSingleLine(header.outcome, 32), dropped_bytes: fullBytes,
          }));
        }
        return;
      }
      budget[allowance] -= bytes;
    }
    for (const line of lines) console[level](line);
  });
}

export async function inSpan<T>(
  tracing: Tracing | undefined,
  name: string,
  attributes: SpanAttributes,
  work: (span?: SpanHandle) => Promise<T>,
): Promise<T> {
  if (!tracing) return work();
  let result: Promise<T> | undefined;
  try {
    await tracing.enterSpan(name, (span) => result ??= (async () => {
      const snapshot: Record<string, unknown> = { ...attributes };
      let providerCall: Record<string, unknown> | undefined;
      const validId = (id: unknown) => typeof id === "string" && /^[a-f\d]+$/i.test(id) && !/^0+$/.test(id) ? id : null;
      const handle: SpanHandle = {
        ids: diagnose(() => {
          const context = span.spanContext?.();
          return { trace_id: validId(read(context, "traceId")), span_id: validId(read(context, "spanId")) };
        }) ?? { trace_id: null, span_id: null },
        setAttributes: (fields) => { Object.assign(snapshot, fields); },
        setProviderCall(fields) {
          providerCall = fields;
          Object.assign(snapshot, fields);
        },
        setStatus: (status) => { diagnose(() => span.setStatus(status)); },
      };
      try {
        const value = await work(handle);
        if (name === "memoia.http" && value instanceof Response) {
          snapshot["http.response.status_code"] = value.status;
          if (value.status >= 500) {
            handle.setStatus({ code: "error" });
            snapshot.outcome ??= "http_error";
          } else if (value.status >= 400) {
            snapshot.outcome ??= "rejected";
          }
        }
        snapshot.outcome ??= "ok";
        return value;
      } catch (error) {
        handle.setStatus({ code: "error" });
        snapshot["error.code"] = error instanceof SourceError ? error.code : "internal_error";
        diagnose(() => {
          if (name === "memoia.model" && snapshot.outcome == null && error instanceof APIError) {
            Object.assign(snapshot, {
              ...errorFields(null, error),
              http_status: safeHttpStatus(error.status),
              upstream_request_id: upstreamRequestId(error.requestID ?? error.headers?.get("x-request-id")),
              upstream_cf_ray: cleanSingleLine(error.headers?.get("cf-ray")),
              retry_after_ms: parseRetryAfterMs(error.headers),
            });
          }
          if (name === "memoia.db.acquire" || name === "memoia.db.query") {
            snapshot["db.response.status_code"] = postgresSqlstate(error);
          }
        });
        snapshot.outcome ??= error instanceof APIError ? "http_error" : "error";
        throw error;
      } finally {
        const written = diagnose(() => {
          const packed = packSpanAttributes(snapshot, attributes);
          // Use the actual final projection, including error attributes added above.
          if (providerCall && packed[OMITTED]) providerCall[OMITTED] = true;
          span.setAttributes(packed);
          return true;
        });
        if (!written && providerCall) providerCall.span_capture_failed = true;
      }
    })());
  } catch {}
  return result ?? work();
}
