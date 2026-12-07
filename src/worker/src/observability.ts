import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai";
import {
  cleanSingleLine, CONTROL_CHARS, diagnose, errorFields, inSpan, isRecord, LINE_BREAKS,
  MAX_STRING_BYTES, modelLabel, read, safeFiniteNumber, safeHttpStatus, safeUsageValue, ScanBudget, transportResult,
  upstreamRequestId, type SpanAttribute, type SpanHandle, type TransportCapture,
} from "./telemetry.js";
export {
  diagnose, emitStructuredLog, inSpan, markSent, modelLabel, responseHeaders,
  safeFiniteNumber, safeUsageValue, ScanBudget, transportResult, utf8ByteLength,
  type TransportCapture,
} from "./telemetry.js";

export type CallOutcome =
  | "ok"
  | "incomplete"
  | "provider_error"
  | "http_error"
  | "parse_error"
  | "network_error"
  | "timeout"
  | "aborted"
  | "validation_error"
  | "build_error"
  | "business_error"
  | "error"
  | "unknown";

export type ResponsesKind = "fact_extraction" | "agent_loop";
export type EmbeddingProvider = "openai" | "jina" | "ollama";
export type EmbeddingPhase = "query" | "document";
export type ModelTransport =
  | "openai_direct"
  | "openai_compatible"
  | "cloudflare_relay"
  | "jina_direct"
  | "jina_compatible"
  | "ollama_http"
  | "admin_http";
export type TimeoutKind =
  | "client_budget_abort_signal"
  | "client_abort_signal"
  | "sdk_client_timeout";

const FORBIDDEN_UNKNOWN_KEY =
  /^(?:prompt|raw_prompt|system_prompt|user_prompt|instructions|encrypted_content|headers|stack|cause|sql)$|(?:^|_)(?:api_key|apikey|secret|password|passwd|authorization|cookie|set_cookie|bearer|jwt|otp|signature|private_key|access_token|refresh_token|id_token)(?:$|_)/i;
const CONTENT_KEYS = new Set(
  `input output input_text output_text messages content arguments refusal summary_text
   metadata moderation billing prompt_cache_key user safety_identifier conversation data
   embeddings embedding vector image_url image audio audio_url input_audio file file_url
   file_data url server_url base_url endpoint_url query filter filters description schema parameters`.trim().split(/\s+/),
);
const normalizedKey = (key: string) => key.replace(CONTROL_CHARS, "").trim().toLowerCase().replaceAll("-", "_");

export function classifyCallError(
  error: unknown,
  options: {
    requestSent: boolean;
    requestTimedOut?: boolean;
    signal?: AbortSignal;
    httpStatus?: number | null;
  },
): CallOutcome {
  if (error instanceof APIConnectionTimeoutError) return "timeout";
  if (error instanceof APIUserAbortError) return options.requestTimedOut ? "timeout" : "aborted";
  if (error instanceof APIConnectionError) return "network_error";
  if (error instanceof APIError && safeHttpStatus(error.status) !== null) return "http_error";
  const name = read(error, "name");
  if (options.requestTimedOut || name === "TimeoutError") return "timeout";
  if (name === "AbortError" || (options.signal?.aborted && error === options.signal.reason)) return "aborted";
  if (!options.requestSent) return "build_error";
  if (error instanceof SyntaxError) return "parse_error";
  if (options.httpStatus != null && (options.httpStatus < 200 || options.httpStatus >= 300)) {
    return "http_error";
  }
  return "network_error";
}

export function classifyResponsesOutcome(
  status: string | null,
  hasError: boolean,
  hasIncompleteDetails: boolean,
): CallOutcome {
  if (status === "completed" && !hasError && !hasIncompleteDetails) return "ok";
  if (status === "cancelled") return "aborted";
  if (hasError || status === "failed") return "provider_error";
  return "incomplete";
}


export function observeModelCall<T>(
  tracing: Tracing | undefined,
  capture: TransportCapture,
  work: () => Promise<T>,
  onResult: (result: {
    value: T | null;
    error: unknown;
    apiError: APIError | null;
    transport: ReturnType<typeof transportResult>;
    outcome: CallOutcome;
  }, span?: SpanHandle) => void,
  timedOut?: () => boolean,
  signal?: AbortSignal,
) {
  return inSpan(tracing, "memoia.model", {}, async (span) => {
    const started = performance.now();
    const finish = (value: T | null, failed: boolean, error?: unknown) => diagnose(() => {
      const apiError = error instanceof APIError ? error : null;
      const transport = transportResult(capture, started, !failed, apiError);
      const outcome = failed ? classifyCallError(error, {
        requestSent: transport.request_sent, httpStatus: transport.http_status,
        requestTimedOut: diagnose(() => timedOut?.()), signal,
      }) : "ok";
      onResult({ value, error, apiError, transport, outcome }, span);
    });
    try {
      const value = await work();
      finish(value, false);
      return value;
    } catch (error) {
      finish(null, true, error);
      throw error;
    }
  });
}

export function summarizeCacheUsage(usage: unknown) {
  const data = isRecord(usage) ? usage : null;
  const details = isRecord(data?.input_tokens_details)
    ? data.input_tokens_details
    : null;
  const writes = isRecord(details?.cache_write_tokens_details)
    ? details.cache_write_tokens_details
    : null;
  return {
    cached_tokens: safeUsageValue(details?.cached_tokens),
    cache_write_tokens: safeUsageValue(details?.cache_write_tokens),
    cache_write_30m_tokens: safeUsageValue(writes?.ttl_30m_tokens),
    cache_write_12h_tokens: safeUsageValue(writes?.ttl_12h_tokens),
  };
}


type NumericUsageTree = { [key: string]: number | NumericUsageTree };
function extractNumericUsage(value: unknown) {
  const budget = new ScanBudget();
  const visit = (source: unknown, depth: number): NumericUsageTree | null => {
    if (!isRecord(source)) return null;
    const entries: Array<[string, number | NumericUsageTree]> = [];
    if (!diagnose(() => {
      for (const key in source) {
        if (!Object.hasOwn(source, key)) continue;
        if (!budget.visit(depth)) break;
        if (FORBIDDEN_UNKNOWN_KEY.test(normalizedKey(key))) continue;
        const child = diagnose(() => ({ value: source[key] }));
        if (!child) { budget.fieldsTruncated = true; continue; }
        const metric = safeUsageValue(child.value) ?? visit(child.value, depth + 1);
        if (metric !== null) entries.push([key, metric]);
      }
      return true;
    })) budget.fieldsTruncated = true;
    return entries.length ? Object.fromEntries(entries) : null;
  };
  const tree = visit(value, 1);
  return { tree, usage_fields_truncated: budget.fieldsTruncated };
}

export function summarizeUsage(value: unknown) {
  const { tree, usage_fields_truncated } = extractNumericUsage(value);
  const { input_tokens, output_tokens, total_tokens, input_tokens_details, output_tokens_details, ...extra } = tree ?? {};
  const input = safeUsageValue(read(value, "input_tokens") ?? read(value, "prompt_tokens"));
  const output = safeUsageValue(read(value, "output_tokens")), total = safeUsageValue(read(value, "total_tokens"));
  const complete = read(value, "invalid_token_usage") !== true &&
    input !== null && output !== null && total === input + output;
  const details = read(value, "output_tokens_details");
  const reasoning = safeUsageValue(read(details, "reasoning_tokens"));
  const explicit = safeUsageValue(read(details, "non_reasoning_output_tokens")) ??
    safeUsageValue(read(value, "non_reasoning_output_tokens"));
  const derived = reasoning !== null && output !== null && reasoning <= output ? output - reasoning : null;
  return {
    usage_known: tree !== null || input !== null || output !== null || total !== null,
    usage_complete: complete, usage_fields_truncated,
    input_tokens: complete ? input : null, output_tokens: complete ? output : null,
    total_tokens: complete ? total : null,
    reported_input_tokens: input, reported_output_tokens: output, reported_total_tokens: total,
    reasoning_tokens: reasoning, non_reasoning_output_tokens: explicit ?? derived,
    non_reasoning_output_tokens_source: explicit !== null ? "reported" : derived !== null ? "derived" : null,
    ...summarizeCacheUsage(value),
    input_tokens_details: input_tokens_details ?? null,
    output_tokens_details: output_tokens_details ?? null,
    usage_extra: Object.keys(extra).length ? extra : null,
  };
}


type Fields = Record<string, unknown>;
type SafeValue = SpanAttribute | null | Record<string, SpanAttribute | null>;
type SafeFields = Record<string, SafeValue>;

// Known containers are opened only at protocol-defined positions. Everything
// else passes through this projector, which never opens unknown objects.
function safeValue(value: unknown, budget: ScanBudget): SafeValue {
  if (typeof value === "string") {
    const utf8_bytes = budget.measureUtf8(value);
    if (utf8_bytes === null || utf8_bytes > MAX_STRING_BYTES) return { type: "string", utf8_bytes };
    if (LINE_BREAKS.test(value)) return { type: "string", utf8_bytes, multiline: true };
    return value.replace(CONTROL_CHARS, " ");
  }
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return { type: "array", item_count: value.length };
  if (isRecord(value)) {
    let count = 0;
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      if (!budget.visit(2)) return { type: "object", key_count: null };
      count++;
    }
    return { type: "object", key_count: count };
  }
  return safeFiniteNumber(value);
}

function project(source: unknown, budget: ScanBudget, aliases = "", handled = "") {
  const known: SafeFields = Object.create(null);
  const extra: SafeFields = Object.create(null);
  const routes = new Map(aliases.match(/\S+/g)?.map((entry): [string, string] => {
    const [key, alias = key] = entry.split(":");
    known[alias] = null;
    return [key, alias];
  }));
  const excluded = new Set(handled.match(/\S+/g));
  for (const [key, alias] of routes) known[alias] = diagnose(() => safeValue(read(source, key), budget)) ?? null;
  if (isRecord(source) && !diagnose(() => {
    for (const key in source) {
      if (!Object.hasOwn(source, key)) continue;
      if (!budget.visit(1)) break;
      const lower = normalizedKey(key);
      if (routes.has(key) || excluded.has(lower) || CONTENT_KEYS.has(lower) || FORBIDDEN_UNKNOWN_KEY.test(lower)) continue;
      const value = diagnose(() => ({ value: safeValue(source[key], budget) }));
      if (value) extra[key.replace(CONTROL_CHARS, " ")] = value.value;
      else budget.fieldsTruncated = true;
    }
    return true;
  })) {
    budget.fieldsTruncated = true;
  }
  const extras = Object.values(extra);
  return {
    known, extra: extras.length ? { ...extra } : null,
    truncated: budget.fieldsTruncated || extras.some((value) => isRecord(value) && value.type === "string" && value.utf8_bytes === null),
  };
}

export function summarizeRequestQuery(url: string) {
  const params = new URL(url).searchParams;
  const budget = new ScanBudget();
  const controls = ["api-version", "version", "alt"].flatMap((key) => {
    const values = params.getAll(key);
    if (!values.length) return [];
    const captured = values.slice(0, 64).map((value) => safeValue(value, budget));
    if (values.length > captured.length) budget.truncated = true;
    return [[key, captured.length === 1 ? captured[0] : captured]];
  });
  return {
    request_query: controls.length ? Object.fromEntries(controls) : null,
    request_query_param_count: params.size,
    request_query_scan_truncated: budget.truncated,
  };
}

const hasString = (value: unknown) => typeof value === "string" && value.length > 0;
const present = (body: unknown) => ({
  has_prompt_cache_key: hasString(read(body, "prompt_cache_key")),
  has_user: hasString(read(body, "user")),
  has_safety_identifier: hasString(read(body, "safety_identifier")),
});
const label = (body: unknown, key: string) => cleanSingleLine(read(body, key), MAX_STRING_BYTES);
const list = (body: unknown, key: string) => {
  const value = read(body, key);
  return Array.isArray(value) ? value : null;
};
const labels = (values: unknown[] | null) =>
  values?.slice(0, 64).map((value) => cleanSingleLine(value)).filter((value) => value !== null) ?? null;
const counts = (): Record<string, number> => Object.create(null);
const increment = (map: Record<string, number>, key: string) => {
  map[key] = (map[key] ?? 0) + 1;
};
const addBytes = (total: number | null, value: number | null) =>
  total === null || value === null ? null : total + value;

/** Measures text inside known content containers without encoding or logging it. */
function contentStringBytes(value: unknown, budget: ScanBudget, depth = 1): number | null {
  if (!budget.visit(depth)) { budget.truncated = true; return null; }
  if (typeof value === "string") return budget.measureUtf8(value);
  let bytes = 0;
  if (typeof value !== "object" || value === null) return bytes;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const size = contentStringBytes((value as Fields)[key], budget, depth + 1);
    if (size === null) return null;
    bytes += size;
  }
  return bytes;
}

export function summarizePromptCacheDiagnostics(value: unknown, budget = new ScanBudget()) {
  const { extra } = project(value, budget, "", "type reason comparison_reusable_tokens cache_missed_tokens");
  const result = {
    type: label(value, "type"), reason: label(value, "reason"),
    comparison_reusable_tokens: safeUsageValue(read(value, "comparison_reusable_tokens")),
    cache_missed_tokens: safeUsageValue(read(value, "cache_missed_tokens")), extra,
  };
  return Object.values(result).some((field) => field !== null) ? result : null;
}
export type PromptCacheDiagnosticsSummary = NonNullable<ReturnType<typeof summarizePromptCacheDiagnostics>>;

function cacheOptions(value: unknown, budget: ScanBudget) {
  if (!isRecord(value)) return null;
  const id = label(value, "comparison_response_id");
  return {
    mode: label(value, "mode"), ttl: label(value, "ttl"),
    comparison_response_id: id, has_comparison_response_id: id !== null,
    extra: project(value, budget, "", "mode ttl comparison_response_id").extra,
  };
}

function toolChoice(value: unknown, budget: ScanBudget) {
  if (!isRecord(value)) return cleanSingleLine(value);
  const projected = project(value, budget, "", "tools");
  const tools = list(value, "tools");
  return { ...projected.extra, ...(tools ? { tool_count: tools.length } : {}) };
}

function responseControls(body: unknown, budget: ScanBudget, request: boolean) {
  const reasoning = read(body, "reasoning");
  const text = read(body, "text");
  const format = read(text, "format");
  const context = list(body, "context_management");
  // reason/format are protocol containers, with schema and descriptions stripped by project().
  const reasoningFields = project(reasoning, budget, "effort mode summary context", "generate_summary");
  const formatFields = project(format, budget, "type name strict");
  const textFields = project(text, budget, "verbosity", "format");
  const fields = {
    ...Object.fromEntries(Object.entries(reasoningFields.known).map(([key, value]) => [
      "reasoning_" + key, key === "summary" ? value ?? label(reasoning, "generate_summary") : value,
    ])),
    reasoning_extra: reasoningFields.extra,
    text_verbosity: textFields.known.verbosity,
    text_format_type: formatFields.known.type,
    text_format_name: formatFields.known.name,
    text_format_strict: formatFields.known.strict,
    text_extra: textFields.extra,
    text_format_extra: formatFields.extra,
  };
  return {
    ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [request ? "requested_" + key : key, value])),
    [request ? "requested_context_management_types" : "response_context_management_types"]:
      labels(context?.map((entry) => read(entry, "type")) ?? null),
    [request ? "requested_compact_threshold" : "response_compact_threshold"]:
      context?.map((entry) => safeUsageValue(read(entry, "compact_threshold"))).find((value) => value !== null) ?? null,
    [request ? "requested_context_management_extra" : "response_context_management_extra"]:
      context?.map((entry) => project(entry, budget, "", "type compact_threshold").extra).filter(Boolean) ?? null,
  };
}

function inputStructure(body: unknown, budget: ScanBudget) {
  const roles = counts(), types = counts(), parts = counts(), ttl = counts();
  let breakpoints = 0;
  const breakpoint = (item: unknown) => {
    const value = read(item, "prompt_cache_breakpoint");
    if (isRecord(value)) {
      increment(ttl, label(value, "ttl") ?? "inherited");
      breakpoints++;
    }
  };
  const contentBytes = (value: unknown) => {
    if (!Array.isArray(value)) return budget.measureUtf8(value);
    let bytes: number | null = 0;
    for (const part of value) {
      breakpoint(part);
      const type = read(part, "type");
      const contentType = cleanSingleLine(type);
      if (contentType) increment(parts, contentType);
      const text = read(part, "text");
      if (!isRecord(part) || type === "input_text" || type === "output_text" || text !== undefined)
        bytes = addBytes(bytes, budget.measureUtf8(text));
      else if (type === "refusal") bytes = addBytes(bytes, budget.measureUtf8(read(part, "refusal")));
      else if (type === "input_image" || type === "input_audio" || type === "input_file")
        bytes = addBytes(bytes, contentStringBytes(
          read(part, "image_url") ?? read(part, "input_audio") ?? read(part, "file_data") ?? read(part, "file_url"),
          budget,
        ));
    }
    return bytes;
  };
  const input = read(body, "input"), instructions = read(body, "instructions");
  const count = typeof input === "string" ? 1 : Array.isArray(input) ? input.length : null;
  let inputBytes = typeof input === "string" ? budget.measureUtf8(input) : count === null ? null : 0;
  if (typeof input === "string") increment(types, "text");
  if (Array.isArray(input)) for (const item of input) {
    const role = label(item, "role");
    const type = label(item, "type") ?? (role ? "message" : "unknown");
    increment(types, type);
    if (role) increment(roles, role);
    breakpoint(item);
    if (!isRecord(item)) inputBytes = null;
    if (type === "message") inputBytes = addBytes(inputBytes, contentBytes(read(item, "content")));
    if (type === "function_call") inputBytes = addBytes(inputBytes, budget.measureUtf8(read(item, "arguments")));
    if (type === "function_call_output") inputBytes = addBytes(inputBytes, contentBytes(read(item, "output")));
    const encrypted = read(item, "encrypted_content");
    if (type === "compaction" || (type === "reasoning" && encrypted != null))
      inputBytes = addBytes(inputBytes, budget.measureUtf8(encrypted));
    if (type === "reasoning") for (const part of list(item, "summary") ?? [])
      inputBytes = addBytes(inputBytes, budget.measureUtf8(read(part, "text")));
  }
  let instructionsBytes = budget.measureUtf8(instructions);
  if (Array.isArray(instructions)) {
    instructionsBytes = 0;
    for (const item of instructions) {
      breakpoint(item);
      instructionsBytes = addBytes(instructionsBytes, contentBytes(read(item, "content")));
    }
  }
  return {
    input_item_count: count, input_roles: count === null ? null : roles,
    input_item_types: count === null ? null : types, input_content_bytes: inputBytes,
    input_content_types: count === null ? null : parts,
    has_instructions: hasString(instructions) || (Array.isArray(instructions) && instructions.length > 0),
    instructions_bytes: instructionsBytes,
    prompt_cache_breakpoint_count: count !== null || breakpoints ? breakpoints : null,
    prompt_cache_breakpoints_by_ttl: count !== null || breakpoints ? ttl : null,
  };
}

function toolStructure(body: unknown, budget: ScanBudget) {
  const tools = list(body, "tools"), types = counts();
  for (const tool of tools ?? []) increment(types, label(tool, "type") ?? "unknown");
  return {
    tool_count: tools?.length ?? null,
    strict_tool_count: tools?.filter((tool) => read(tool, "strict") === true).length ?? null,
    tool_names: labels(tools?.map((tool) => read(tool, "name")) ?? null),
    tool_types: tools ? types : null, tool_choice: toolChoice(read(body, "tool_choice"), budget),
    tools_extra: tools?.map((tool) => project(tool, budget, "", "type name strict function tools").extra).filter(Boolean) ?? null,
  };
}

const RESPONSE_CONTAINERS = "reasoning text context_management tool_choice tools include prompt_cache_options prompt_cache_diagnostics";
const REQUEST_FIELDS = `
  service_tier:requested_service_tier max_output_tokens:requested_max_output_tokens
  temperature:requested_temperature top_p:requested_top_p parallel_tool_calls:requested_parallel_tool_calls
  max_tool_calls:requested_max_tool_calls truncation:requested_truncation stream:requested_stream
  background:requested_background top_logprobs:requested_top_logprobs
  prompt_cache_retention:requested_prompt_cache_retention store
`;
const RESPONSE_FIELDS = `
  object:response_object previous_response_id:response_previous_response_id service_tier
  parallel_tool_calls:response_parallel_tool_calls temperature top_p max_output_tokens:reported_max_output_tokens
  max_tool_calls top_logprobs truncation background stream prompt_cache_retention created_at completed_at
  store:response_store
`;

export function summarizeResponsesRequest(body: unknown) {
  const budget = new ScanBudget();
  const input = inputStructure(body, budget);
  const tools = toolStructure(body, budget);
  const options = cacheOptions(read(body, "prompt_cache_options"), budget);
  const previous = label(body, "previous_response_id");
  const controls = responseControls(body, budget, true);
  const { known, extra, truncated } = project(body, budget, REQUEST_FIELDS,
    RESPONSE_CONTAINERS + " model previous_response_id comparison_response_id");
  const comparison = options?.comparison_response_id ?? label(body, "comparison_response_id");
  return Object.assign({} as Fields, {
    ...known, ...controls, ...input, ...tools, ...present(body),
    requested_model: label(body, "model"), requested_include: labels(list(body, "include")),
    requested_prompt_cache_mode: options?.mode ?? null, requested_prompt_cache_ttl: options?.ttl ?? null,
    requested_prompt_cache_options_extra: options?.extra ?? null,
    previous_response_id: previous, has_previous_response_id: previous !== null,
    comparison_response_id: comparison, has_comparison_response_id: comparison !== null,
    request_byte_scan_truncated: budget.truncated, request_extra: extra, request_extra_truncated: truncated,
  });
}

const OUTPUT_COUNT_FIELDS = {
  message: "message_item_count", output_text: "output_text_count", refusal: "refusal_count",
  function_call: "function_call_count", reasoning: "reasoning_item_count", reasoning_summary: "reasoning_summary_count",
  compaction: "compaction_item_count", native_action: "native_action_count", other: "other_output_item_count",
};
const OUTPUT_BYTES = ["output_text", "refusal", "function_arguments", "reasoning_encrypted",
  "reasoning_summary", "compaction_encrypted", "native_action"];
const NATIVE_ACTION = /^(?:(?!function_call(?:_output)?$).+_call(?:_output)?|mcp_list_tools|mcp_approval_request)$/;

function outputStructure(output: unknown[] | null, budget: ScanBudget) {
  const types = counts(), statuses = counts(), native = counts(), count = counts();
  const bytes: Record<string, number | null> = Object.fromEntries(OUTPUT_BYTES.map((key) => [key, 0]));
  const add = (key: string, value: unknown) => { bytes[key] = addBytes(bytes[key], budget.measureUtf8(value)); };
  const names = new Set<string>();
  for (const item of output ?? []) {
    const type = label(item, "type") ?? "unknown";
    const status = label(item, "status");
    increment(types, type);
    if (status) increment(statuses, status);
    switch (type) {
      case "message": {
        increment(count, type);
        const parts = list(item, "content");
        if (!parts) bytes.output_text = bytes.refusal = null;
        for (const part of parts ?? []) {
          const kind = read(part, "type");
          if (kind === "output_text" || kind === "refusal") {
            increment(count, kind);
            add(kind, read(part, kind === "output_text" ? "text" : kind));
          } else if (!isRecord(part)) bytes.output_text = bytes.refusal = null;
        }
        break;
      }
      case "function_call": {
        increment(count, type);
        const name = label(item, "name");
        if (name && names.size < 64) names.add(name);
        add("function_arguments", read(item, "arguments"));
        break;
      }
      case "reasoning": {
        increment(count, type);
        const encrypted = read(item, "encrypted_content"), summary = read(item, "summary");
        if (encrypted != null) add("reasoning_encrypted", encrypted);
        if (summary != null && !Array.isArray(summary)) bytes.reasoning_summary = null;
        if (Array.isArray(summary)) for (const part of summary) {
          increment(count, "reasoning_summary");
          add("reasoning_summary", read(part, "text"));
        }
        break;
      }
      case "compaction":
        increment(count, type);
        add("compaction_encrypted", read(item, "encrypted_content"));
        break;
      default:
        if (NATIVE_ACTION.test(type)) {
          increment(count, "native_action");
          increment(native, type);
          for (const key of ["action", "arguments", "input", "output", "query", "queries", "result"]) {
            bytes.native_action = addBytes(bytes.native_action, contentStringBytes(read(item, key), budget));
          }
        } else increment(count, "other");
    }
  }
  return {
    ...Object.fromEntries(Object.entries(OUTPUT_COUNT_FIELDS).map(([type, key]) => [key, output ? count[type] ?? 0 : null])),
    ...Object.fromEntries(OUTPUT_BYTES.map((key) => [key + "_bytes", output ? bytes[key] : null])),
    message_bytes: output ? addBytes(bytes.output_text, bytes.refusal) : null,
    output_item_count: output?.length ?? null, output_item_types: output ? types : null,
    output_item_statuses: output ? statuses : null, function_call_names: output ? [...names] : null,
    native_action_types: output ? native : null,
  };
}

type ErrorObservation = { errorUsage?: unknown; apiError?: APIError | null };
function providerResponse(body: unknown, options: ErrorObservation, budget: ScanBudget) {
  const error = read(body, "error") ?? options.apiError?.error;
  return {
    model: label(body, "model"),
    ...errorFields(error, options.apiError),
    provider_error_extra: project(error, budget, "", "code type message param usage").extra,
    upstream_request_id: label(body, "_request_id") ?? upstreamRequestId(options.apiError?.requestID),
  };
}

export function summarizeResponsesCall(body: unknown, options: ErrorObservation & { kind: ResponsesKind }) {
  const budget = new ScanBudget();
  const output = diagnose(() => outputStructure(list(body, "output"), budget)) ?? outputStructure(null, budget);
  const { known, extra, truncated } = project(body, budget, RESPONSE_FIELDS,
    RESPONSE_CONTAINERS + " model id status incomplete_details error usage _request_id comparison_response_id");
  const optionsSummary = cacheOptions(read(body, "prompt_cache_options"), budget);
  const responseId = label(body, "id"), previous = label(body, "previous_response_id");
  const comparison = optionsSummary?.comparison_response_id ?? label(body, "comparison_response_id");
  const diagnostics = summarizePromptCacheDiagnostics(read(body, "prompt_cache_diagnostics"), budget);
  const toolSummary = toolStructure(body, budget);
  return Object.assign({} as Fields, {
    ...known, ...responseControls(body, budget, false), ...providerResponse(body, options, budget),
    ...Object.fromEntries(Object.entries(present(body)).map(([key, value]) => ["response_" + key, value])),
    ...Object.fromEntries(Object.entries(toolSummary).map(([key, value]) => ["response_" + key, value])),
    ...output, ...summarizeUsage(read(body, "usage") ?? options.errorUsage),
    response_id: responseId, has_response_id: responseId !== null,
    response_previous_response_id: previous, response_has_previous_response_id: previous !== null,
    response_comparison_response_id: comparison, response_has_comparison_response_id: comparison !== null,
    response_status: label(body, "status"), incomplete_reason: label(read(body, "incomplete_details"), "reason"),
    incomplete_details_extra: project(read(body, "incomplete_details"), budget, "", "reason").extra,
    prompt_cache_options: optionsSummary, prompt_cache_diagnostics: diagnostics,
    response_include: labels(list(body, "include")), response_extra: extra,
    response_extra_truncated: truncated || budget.fieldsTruncated, byte_scan_truncated: budget.truncated,
  });
}

export function summarizeEmbeddingRequest(_provider: EmbeddingProvider, body: unknown, input: readonly string[]) {
  const budget = new ScanBudget();
  let chars = 0, bytes: number | null = 0;
  for (const text of input) {
    chars += text.length;
    bytes = addBytes(bytes, budget.measureUtf8(text));
  }
  const options = project(read(body, "options"), budget).extra;
  const { known, extra, truncated } = project(body, budget,
    "dimensions:requested_dimensions encoding_format task embedding_type late_chunking normalized truncate keep_alive", "model options");
  return Object.assign({} as Fields, {
    ...known, ...present(body), requested_model: label(body, "model"), input_type: "string_array",
    input_count: input.length, input_total_chars: chars, input_total_bytes: bytes, options,
    request_extra: extra, request_extra_truncated: truncated, request_byte_scan_truncated: budget.truncated,
  });
}

export function summarizeEmbeddingResponse(provider: EmbeddingProvider, body: unknown, options: ErrorObservation = {}) {
  const budget = new ScanBudget();
  const rows = list(body, provider === "ollama" ? "embeddings" : "data");
  let first: number | null = null, min: number | null = null, max: number | null = null;
  let minIndex: number | null = null, maxIndex: number | null = null;
  for (const row of rows ?? []) {
    const vector = provider === "ollama" ? row : read(row, "embedding");
    if (Array.isArray(vector)) {
      first ??= vector.length;
      min = Math.min(min ?? vector.length, vector.length);
      max = Math.max(max ?? vector.length, vector.length);
    }
    const index = safeUsageValue(read(row, "index"));
    if (index !== null) {
      minIndex = Math.min(minIndex ?? index, index);
      maxIndex = Math.max(maxIndex ?? index, index);
    }
  }
  const rawUsage = read(body, "usage") ?? options.errorUsage;
  const { tree, usage_fields_truncated } = extractNumericUsage(rawUsage);
  const { prompt_tokens, total_tokens, ...extraUsage } = tree ?? {};
  const prompt = safeUsageValue(read(rawUsage, "prompt_tokens")), total = safeUsageValue(read(rawUsage, "total_tokens"));
  const promptEval = safeUsageValue(read(body, "prompt_eval_count"));
  const { known, extra, truncated } = project(body, budget,
    "object:response_object total_duration:total_duration_ns load_duration:load_duration_ns",
    "model usage prompt_eval_count error _request_id");
  return {
    ...known, ...providerResponse(body, options, budget),
    output_vector_count: rows?.length ?? null, output_dimensions: first,
    output_dimensions_min: min, output_dimensions_max: max, output_index_min: minIndex, output_index_max: maxIndex,
    usage_known: tree !== null || prompt !== null || total !== null || promptEval !== null,
    usage_fields_truncated, prompt_tokens: prompt, total_tokens: total,
    input_tokens: provider === "ollama" ? promptEval : provider === "jina" ? total : prompt ?? safeUsageValue(read(rawUsage, "input_tokens")) ?? total,
    prompt_eval_count: promptEval, usage_extra: Object.keys(extraUsage).length ? extraUsage : null,
    response_extra: extra, response_extra_truncated: truncated, byte_scan_truncated: budget.truncated,
  };
}


export function summarizeModelMetadata(
  metadata:
    | {
        requestedModel?: string | null;
        model?: string | null;
        service_tier?: string | null;
        requested_service_tier?: string | null;
        reasoning_effort?: string | null;
        requested_reasoning_effort?: string | null;
      }
    | undefined,
) {
  return {
    requested_model: modelLabel(metadata?.requestedModel),
    model: modelLabel(metadata?.model),
    service_tier: cleanSingleLine(metadata?.service_tier),
    requested_service_tier: cleanSingleLine(
      metadata?.requested_service_tier,
    ),
    reasoning_effort: cleanSingleLine(
      metadata?.reasoning_effort,
    ),
    requested_reasoning_effort: cleanSingleLine(
      metadata?.requested_reasoning_effort,
    ),
  };
}
