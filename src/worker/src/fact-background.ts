/**
 * Single-turn OpenAI Background adapter for Fact extraction (`fact_flush`).
 * Explicitly sets `store: true` (decision e7263: standard retention >= 30 days),
 * keeps NO `previous_response_id`, 12h explicit + 30m implicit caching, Flex-first
 * with unified sync/async fallback eligibility, tool replay from DB checkpoints,
 * `input_revision` withdrawal fencing, and durable cross-turn billing dedup.
 */
import type OpenAI from "openai";
import instructions from "../prompts/fact_extraction.md";
import { extractionSchema, localDate } from "./extraction.js";
import type { UserScope } from "./db.js";
import { SourceError } from "./errors.js";
import {
  recordUsageOnce,
  supportsPromptCache,
  type ModelConfig,
} from "./models.js";
import {
  canFallbackFromFlexToStandard,
  newCorrelationId,
  type BackgroundTurnState,
} from "./openai-background.js";
import type { Runtime } from "./runtime.js";
import {
  normalizeExtraction,
  type Fact,
  type SourceMessage,
} from "./temporal.js";
import type { Draft } from "./fact-agent.js";

const FACT_RULES = instructions.trim();

function withLocalRecordedDate(message: SourceMessage) {
  return {
    ...message,
    local_recorded_date: message.time_zone
      ? localDate(message.occurred_at, message.time_zone)
      : null,
  };
}

export function createInitialFactTurn(params: {
  config: ModelConfig;
  appendId: string;
  inputRevision: string;
  appendGeneration: string | null;
  tier?: "flex" | "default";
  requestNumber?: number;
  attempt?: number;
  flexFallbackUsed?: boolean;
}): BackgroundTurnState {
  const model = params.config.fact_llm_model ?? params.config.llm_model;
  return {
    phase: "prepared",
    turnId: crypto.randomUUID(),
    correlationId: newCorrelationId(),
    kind: "fact_extraction",
    requestedModel: model,
    requestedServiceTier: params.tier ?? "flex",
    requestNumber: params.requestNumber ?? 1,
    attempt: params.attempt ?? 1,
    store: true,
    inputRevision: params.inputRevision,
    appendId: params.appendId,
    appendGeneration: params.appendGeneration,
    flexFallbackUsed: params.flexFallbackUsed ?? false,
  };
}

function factToolDefinitions(): OpenAI.Responses.Tool[] {
  const schema = {
    ...extractionSchema,
    type: "object",
    additionalProperties: false,
  };
  const finishSchema = {
    type: "object",
    additionalProperties: false,
    $defs: schema.$defs,
    required: ["candidate"],
    properties: {
      candidate: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: schema.properties,
            required: schema.required,
          },
          { type: "null" },
        ],
      },
    },
  };
  return [
    {
      type: "function",
      name: "read_messages",
      description: "Read the original messages in this Blob by ID or literal text.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["ids", "query", "offset"],
        properties: {
          ids: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] },
          query: { anyOf: [{ type: "string" }, { type: "null" }] },
          offset: { type: "integer", minimum: 0 },
        },
      },
    },
    {
      type: "function",
      name: "stage_facts",
      description: "Replace individual user message draft buckets. Empty facts clears that bucket.",
      strict: true,
      parameters: schema as Record<string, unknown>,
    },
    {
      type: "function",
      name: "check_facts",
      description: "Return the draft, missing user message IDs and any issue found with coverage, evidence links or event times.",
      strict: true,
      parameters: { type: "object", additionalProperties: false, properties: {}, required: [] },
    },
    {
      type: "function",
      name: "finish_facts",
      description: "Submit the complete messages array or null to confirm your staged draft.",
      strict: true,
      parameters: finishSchema as Record<string, unknown>,
    },
  ];
}

/**
 * Builds one outbound OpenAI Responses request for Fact extraction in Background mode.
 * Always emits `store: true`, `background: true`, and NO `previous_response_id`.
 */
export function buildFactBackgroundRequest(params: {
  runtime: Runtime;
  config: ModelConfig;
  turn: BackgroundTurnState;
  messages: SourceMessage[];
  draft: Draft | null;
  priorToolOutputs?: Array<{ name: string; output: unknown }>;
}): OpenAI.Responses.ResponseCreateParamsNonStreaming {
  const { runtime, config, turn, messages, draft, priorToolOutputs } = params;
  const effort = config.fact_reasoning_effort ?? config.reasoning_effort;
  const material = messages.map(withLocalRecordedDate);
  const source = JSON.stringify({
    messages: material,
    draft,
    ...(priorToolOutputs?.length ? { tool_results: priorToolOutputs } : {}),
  })
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

  const cacheEnabled = supportsPromptCache(runtime, turn.requestedModel);
  const input: OpenAI.Responses.ResponseInput = [];
  if (cacheEnabled) {
    input.push({
      role: "developer",
      content: [
        {
          type: "input_text",
          text: "---",
          prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" },
        } as unknown as OpenAI.Responses.ResponseInputText,
      ],
    });
  }
  input.push({
    role: "user",
    content: `<source_material>${source}</source_material>`,
  });

  return {
    model: turn.requestedModel,
    instructions: FACT_RULES,
    input,
    tools: factToolDefinitions(),
    tool_choice: "required",
    parallel_tool_calls: false,
    max_output_tokens: config.source_output_reserve_tokens,
    store: true,
    background: true,
    service_tier: turn.requestedServiceTier,
    include: ["reasoning.encrypted_content"],
    reasoning: { effort: effort as "high", mode: "standard" } as OpenAI.Responses.ResponseCreateParamsNonStreaming["reasoning"],
    text: { verbosity: "low" } as OpenAI.Responses.ResponseCreateParamsNonStreaming["text"],
    ...(effort === "none" && config.fact_temperature != null
      ? { temperature: config.fact_temperature }
      : {}),
    ...(cacheEnabled
      ? ({ prompt_cache_options: { mode: "implicit", ttl: "30m" } } as Record<string, unknown>)
      : {}),
  };
}

export type FactTurnExecutionResult =
  | { kind: "stale_input" }
  | { kind: "accepted"; facts: Fact[]; billingRecorded: boolean }
  | { kind: "continue"; nextTurn: BackgroundTurnState; draft: Draft | null; evidenceIds: string[]; toolOutputs: Array<{ name: string; output: unknown }>; billingRecorded: boolean }
  | { kind: "fallback_standard"; nextTurn: BackgroundTurnState; billingRecorded: boolean }
  | { kind: "output_limit"; billingRecorded: boolean }
  | { kind: "failed"; code: string; retryable: boolean; billingRecorded: boolean };

/**
 * Processes one verified terminal Fact Background response:
 * - Verifies `input_revision` / `appendId` / `appendGeneration` before mutating or billing.
 * - Reconciles usage via `recordUsageOnce` keyed by response ID (durable cross-turn dedup).
 * - Checks unified Flex -> Standard async fallback eligibility on empty failed response.
 * - Executes tool calls locally in one bounded step, saving draft progress before returning.
 */
export async function handleFactTerminalResponse(params: {
  runtime: Runtime;
  scope: UserScope;
  config: ModelConfig;
  turn: BackgroundTurnState;
  response: OpenAI.Responses.Response;
  currentRevision: string;
  currentAppendGeneration: string | null;
  messages: SourceMessage[];
  evidenceMessages: SourceMessage[];
  draft: Draft | null;
  saveDraft: (draft: Draft, evidenceIds: string[]) => Promise<void>;
  searchMessages: (args: {
    ids: string[] | null;
    query: string | null;
    offset: number;
  }) => Promise<{ messages: SourceMessage[]; next_offset: number | null }>;
}): Promise<FactTurnExecutionResult> {
  const { runtime, scope, config, turn, response } = params;

  // Discard stale responses after withdrawal bumped input_revision or append generation.
  if (
    turn.inputRevision !== params.currentRevision ||
    (turn.appendGeneration ?? null) !== (params.currentAppendGeneration ?? null)
  ) {
    return { kind: "stale_input" };
  }

  // Record usage idempotently by physical response ID across turns & crash recovery.
  const usageResult = await recordUsageOnce(
    runtime,
    scope.projectId,
    `openai_response:${response.id}`,
    response.usage,
    "fact_extraction",
    {
      model: response.model,
      service_tier: response.service_tier,
      userId: scope.userId,
      requestedModel: turn.requestedModel,
    },
  );

  if (
    response.status === "incomplete" &&
    response.incomplete_details?.reason === "max_output_tokens"
  ) {
    return { kind: "output_limit", billingRecorded: usageResult.recorded };
  }

  if (response.status !== "completed" || response.error || response.incomplete_details) {
    const fallback = canFallbackFromFlexToStandard(
      turn.requestedServiceTier,
      { source: "async_response", response },
      { flexFallbackUsed: turn.flexFallbackUsed },
    );
    if (fallback.fallback) {
      return {
        kind: "fallback_standard",
        billingRecorded: usageResult.recorded,
        nextTurn: createInitialFactTurn({
          config,
          appendId: turn.appendId ?? "",
          inputRevision: turn.inputRevision ?? params.currentRevision,
          appendGeneration: turn.appendGeneration ?? null,
          tier: "default",
          requestNumber: turn.requestNumber,
          attempt: turn.attempt + 1,
          flexFallbackUsed: true,
        }),
      };
    }
    return {
      kind: "failed",
      code: "invalid_model_output",
      retryable: true,
      billingRecorded: usageResult.recorded,
    };
  }

  const users = new Set(
    params.messages.filter((m) => m.role === "user").map((m) => m.message_id),
  );
  const draftMap = new Map(params.draft?.messages.map((b) => [b.message_id, b]));
  const evidenceMap = new Map(
    [...params.messages, ...params.evidenceMessages].map((m) => [m.message_id, m]),
  );
  const snapshot = (): Draft => ({ messages: [...draftMap.values()] });
  const examine = (input: Draft, requireFullCoverage = true) => {
    try {
      return {
        facts: normalizeExtraction(input, params.messages, requireFullCoverage, [
          ...evidenceMap.values(),
        ]),
      };
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      return { issue: error.message };
    }
  };

  const calls = (response.output ?? []).filter(
    (item): item is OpenAI.Responses.ResponseFunctionToolCall => item.type === "function_call",
  );
  if (!calls.length) {
    return {
      kind: "failed",
      code: "invalid_model_output",
      retryable: true,
      billingRecorded: usageResult.recorded,
    };
  }

  const toolOutputs: Array<{ name: string; output: unknown }> = [];
  let accepted: Fact[] | undefined;

  for (const call of calls) {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.arguments || "{}");
    } catch {
      toolOutputs.push({ name: call.name, output: { issue: "Invalid JSON arguments" } });
      continue;
    }

    if (call.name === "read_messages") {
      const result = await params.searchMessages({
        ids: (args.ids as string[] | null) ?? null,
        query: (args.query as string | null) ?? null,
        offset: typeof args.offset === "number" ? args.offset : 0,
      });
      for (const msg of result.messages) evidenceMap.set(msg.message_id, msg);
      toolOutputs.push({
        name: call.name,
        output: {
          ...result,
          messages: result.messages.map(withLocalRecordedDate),
        },
      });
    } else if (call.name === "stage_facts") {
      const input = args as unknown as Draft;
      if (
        !Array.isArray(input?.messages) ||
        input.messages.some((b) => !users.has(b.message_id)) ||
        new Set(input.messages.map((b) => b.message_id)).size !== input.messages.length
      ) {
        toolOutputs.push({
          name: call.name,
          output: { issue: "Use distinct user message IDs from this Blob" },
        });
        continue;
      }
      const nextMap = new Map(draftMap);
      for (const bucket of input.messages) nextMap.set(bucket.message_id, bucket);
      const nextDraft = { messages: [...nextMap.values()] };
      await params.saveDraft(nextDraft, [...evidenceMap.keys()]);
      for (const bucket of input.messages) draftMap.set(bucket.message_id, bucket);
      toolOutputs.push({
        name: call.name,
        output: { staged: input.messages.map((b) => b.message_id) },
      });
    } else if (call.name === "check_facts") {
      const checked = examine(snapshot());
      toolOutputs.push({
        name: call.name,
        output: {
          draft: snapshot(),
          missing: [...users].filter((id) => !draftMap.has(id)),
          issue: checked.issue ?? null,
        },
      });
    } else if (call.name === "finish_facts") {
      const candidate = (args.candidate as Draft | null) ?? null;
      const checked = examine(candidate ?? snapshot());
      if (!checked.facts) {
        toolOutputs.push({ name: call.name, output: { issue: checked.issue } });
      } else {
        accepted = checked.facts;
        toolOutputs.push({ name: call.name, output: { accepted: true } });
      }
    } else {
      toolOutputs.push({ name: call.name, output: { issue: "Unknown tool" } });
    }
  }

  if (accepted !== undefined) {
    return { kind: "accepted", facts: accepted, billingRecorded: usageResult.recorded };
  }

  return {
    kind: "continue",
    draft: snapshot(),
    evidenceIds: [...evidenceMap.keys()],
    toolOutputs,
    billingRecorded: usageResult.recorded,
    nextTurn: createInitialFactTurn({
      config,
      appendId: turn.appendId ?? "",
      inputRevision: turn.inputRevision ?? params.currentRevision,
      appendGeneration: turn.appendGeneration ?? null,
      tier: "flex",
      requestNumber: turn.requestNumber + 1,
      attempt: 1,
      flexFallbackUsed: false,
    }),
  };
}
