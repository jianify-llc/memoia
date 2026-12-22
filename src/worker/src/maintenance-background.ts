/**
 * Shared single-turn OpenAI Background adapter for Profile AND Event maintenance
 * (`maintenance_flush`). Preserves `store: true`, `previous_response_id` chain,
 * `context_management` compaction (256000), `truncation: "disabled"`, 12h
 * explicit breakpoints on new/rebuilt chains, 30m implicit caching with
 * `comparison_response_id`, Flex-first with unified sync/async fallback
 * eligibility, and durable cross-turn billing deduplication (`recordUsageOnce`).
 */
import type OpenAI from "openai";
import { z } from "zod";
import instructions from "../prompts/maintenance.md";
import { SourceError } from "./errors.js";
import type { Collection, MaintenanceContext, Mutation } from "./maintenance.js";
import { References } from "./maintenance-agent.js";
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

const toolRefSchema = z.string().min(1).max(128);
const toolDecisionSchema = z.object({
  action: z.enum(["keep", "remove"]),
  id: toolRefSchema,
}).strict();
const toolSupportSchema = z.array(toolRefSchema).min(1).max(100);
const toolProfileUpsertSchema = z.object({
  action: z.literal("upsert"),
  id: toolRefSchema.nullable().optional(),
  content: z.string().min(1).max(8000),
  topic: z.string().min(1).max(128),
  sub_topic: z.string().min(1).max(256),
  fact_ids: toolSupportSchema,
}).strict();
const toolEventUpsertSchema = z.object({
  action: z.literal("upsert"),
  id: toolRefSchema.nullable().optional(),
  content: z.string().min(1).max(16000),
  title: z.string().max(500).nullable().optional(),
  summary: z.string().max(4000).nullable().optional(),
  keywords: z.string().max(1000).nullable().optional(),
  event_time: z.string().max(1000).nullable().optional(),
  location: z.string().max(1000).nullable().optional(),
  interpretation: z.string().max(4000).nullable().optional(),
  event_tags: z.array(z.object({ tag: z.string(), value: z.string() }).strict()).max(50).optional(),
  fact_ids: toolSupportSchema,
}).strict();
const stageProfileArgsSchema = z.object({
  changes: z.array(z.union([toolProfileUpsertSchema, toolDecisionSchema])).min(1).max(100),
}).strict();
const stageEventArgsSchema = z.object({
  changes: z.array(z.union([toolEventUpsertSchema, toolDecisionSchema])).min(1).max(100),
}).strict();

function xml(name: string, value: unknown): string {
  return `<${name} source="memoia">${JSON.stringify(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</${name}>`;
}

export function createInitialMaintenanceTurn(params: {
  config: ModelConfig;
  previousResponseId?: string;
  tier?: "flex" | "default";
  requestNumber?: number;
  attempt?: number;
  flexFallbackUsed?: boolean;
}): BackgroundTurnState {
  return {
    phase: "prepared",
    turnId: crypto.randomUUID(),
    correlationId: newCorrelationId(),
    kind: "agent_loop",
    requestedModel: params.config.llm_model,
    requestedServiceTier: params.tier ?? "flex",
    requestNumber: params.requestNumber ?? 1,
    attempt: params.attempt ?? 1,
    store: true,
    previousResponseId: params.previousResponseId,
    flexFallbackUsed: params.flexFallbackUsed ?? false,
  };
}

function maintenanceToolDefinitions(): OpenAI.Responses.Tool[] {
  const ref = { type: "string", minLength: 1, maxLength: 128 };
  const support = {
    type: "array",
    items: ref,
    minItems: 1,
    maxItems: 100,
    description: "Current valid run-local Fact refs (e.g. f1, f2); never UUIDs.",
  };
  const decision = {
    type: "object",
    additionalProperties: false,
    required: ["action", "id"],
    properties: {
      action: { type: "string", enum: ["keep", "remove"] },
      id: ref,
    },
  };
  const profileUpsert = {
    type: "object",
    additionalProperties: false,
    required: ["action", "content", "topic", "sub_topic", "fact_ids"],
    properties: {
      action: { type: "string", const: "upsert" },
      id: { anyOf: [ref, { type: "null" }] },
      content: { type: "string", minLength: 1, maxLength: 8000 },
      topic: { type: "string", minLength: 1, maxLength: 128 },
      sub_topic: { type: "string", minLength: 1, maxLength: 256 },
      fact_ids: support,
    },
  };
  const eventUpsert = {
    type: "object",
    additionalProperties: false,
    required: ["action", "content", "fact_ids"],
    properties: {
      action: { type: "string", const: "upsert" },
      id: { anyOf: [ref, { type: "null" }] },
      content: { type: "string", minLength: 1, maxLength: 16000 },
      title: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] },
      summary: { anyOf: [{ type: "string", maxLength: 4000 }, { type: "null" }] },
      keywords: { anyOf: [{ type: "string", maxLength: 1000 }, { type: "null" }] },
      event_time: { anyOf: [{ type: "string", maxLength: 1000 }, { type: "null" }] },
      location: { anyOf: [{ type: "string", maxLength: 1000 }, { type: "null" }] },
      interpretation: { anyOf: [{ type: "string", maxLength: 4000 }, { type: "null" }] },
      event_tags: {
        type: "array",
        maxItems: 50,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["tag", "value"],
          properties: { tag: { type: "string" }, value: { type: "string" } },
        },
      },
      fact_ids: support,
    },
  };
  return [
    {
      type: "function",
      name: "read_changes",
      description: "Read remaining fixed Fact change pages.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["cursor", "limit"],
        properties: {
          cursor: { anyOf: [{ type: "string" }, { type: "null" }] },
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
      },
    },
    {
      type: "function",
      name: "read_memory",
      description: "Read complete entries by refs or literal query.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["collection", "ids", "cursor", "query", "limit"],
        properties: {
          collection: { type: "string", enum: ["facts", "profiles", "events"] },
          ids: { anyOf: [{ type: "array", items: ref, maxItems: 200 }, { type: "null" }] },
          cursor: { anyOf: [ref, { type: "null" }] },
          query: { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] },
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
      },
    },
    {
      type: "function",
      name: "search_memory",
      description: "Search current Facts by meaning and words, with linked Profiles and Events.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["query", "limit"],
        properties: {
          query: { type: "string", minLength: 1, maxLength: 500 },
          limit: { type: "integer", minimum: 1, maximum: 20 },
        },
      },
    },
    {
      type: "function",
      name: "stage_profile",
      description: "Save proposed profiles in this execution.",
      strict: false,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["changes"],
        properties: {
          changes: { type: "array", minItems: 1, maxItems: 100, items: { anyOf: [profileUpsert, decision] } },
        },
      },
    },
    {
      type: "function",
      name: "stage_event",
      description: "Save proposed events in this execution.",
      strict: false,
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["changes"],
        properties: {
          changes: { type: "array", minItems: 1, maxItems: 100, items: { anyOf: [eventUpsert, decision] } },
        },
      },
    },
  ];
}

/**
 * Builds one outbound OpenAI Responses request for shared Profile/Event maintenance.
 * Preserves `store: true`, `previous_response_id`, compaction (256000), truncation disabled,
 * 12h explicit breakpoints on new/rebuilt chains, and 30m implicit caching.
 */
export function buildMaintenanceBackgroundRequest(params: {
  runtime: Runtime;
  config: ModelConfig;
  turn: BackgroundTurnState;
  effortOverride?: string;
  firstBatchInput?: Record<string, unknown>;
  toolOutputs?: Array<{ call_id: string; output: string }>;
}): OpenAI.Responses.ResponseCreateParamsNonStreaming {
  const { runtime, config, turn } = params;
  const cacheEnabled = supportsPromptCache(runtime, turn.requestedModel);
  const input: OpenAI.Responses.ResponseInput = [];

  if (turn.previousResponseId) {
    for (const item of params.toolOutputs ?? []) {
      input.push({
        type: "function_call_output",
        call_id: item.call_id,
        output: item.output,
      });
    }
  } else {
    const projectContext = xml("project_context", {
      profile_topics: config.profile_topics,
      event_tag_definitions: config.event_tag_definitions,
      language: config.language,
    });
    input.push({
      role: "developer",
      content: cacheEnabled
        ? [
            {
              type: "input_text",
              text: "---",
              prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" },
            } as unknown as OpenAI.Responses.ResponseInputText,
            {
              type: "input_text",
              text: projectContext,
              prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" },
            } as unknown as OpenAI.Responses.ResponseInputText,
          ]
        : [{ type: "input_text", text: projectContext }],
    });
    input.push({
      role: "user",
      content: xml("maintenance_batch", params.firstBatchInput ?? {}),
    });
  }

  return {
    model: turn.requestedModel,
    instructions,
    input,
    ...(turn.previousResponseId ? { previous_response_id: turn.previousResponseId } : {}),
    tools: maintenanceToolDefinitions(),
    parallel_tool_calls: true,
    max_output_tokens: 32768,
    store: true,
    background: true,
    truncation: "disabled",
    service_tier: turn.requestedServiceTier,
    reasoning: {
      effort: (params.effortOverride ?? config.reasoning_effort) as "high",
      mode: "standard",
    } as OpenAI.Responses.ResponseCreateParamsNonStreaming["reasoning"],
    text: { verbosity: "low" } as OpenAI.Responses.ResponseCreateParamsNonStreaming["text"],
    context_management: [
      { type: "compaction", compact_threshold: 256000 },
    ] as OpenAI.Responses.ResponseCreateParamsNonStreaming["context_management"],
    ...(cacheEnabled
      ? ({
          prompt_cache_options: {
            mode: "implicit",
            ttl: "30m",
            ...(turn.previousResponseId
              ? { comparison_response_id: turn.previousResponseId }
              : {}),
          },
        } as Record<string, unknown>)
      : {}),
  };
}

export type MaintenanceTurnExecutionResult =
  | {
      kind: "continue";
      nextTurn: BackgroundTurnState;
      parentId: string;
      callIds: string[];
      toolOutputs: Array<{ call_id: string; output: string }>;
      refs: Record<Collection, string[]>;
      state: ReturnType<MaintenanceContext["snapshot"]>;
      billingRecorded: boolean;
    }
  | {
      kind: "completed";
      refs: Record<Collection, string[]>;
      state: ReturnType<MaintenanceContext["snapshot"]>;
      billingRecorded: boolean;
    }
  | { kind: "fallback_standard"; nextTurn: BackgroundTurnState; billingRecorded: boolean }
  | { kind: "rebuild_chain"; billingRecorded: boolean }
  | { kind: "failed"; code: string; retryable: boolean; billingRecorded: boolean };

/**
 * Executes one verified terminal Maintenance Background response for both Profiles and Events.
 * Reconciles usage once per physical response ID, handles async Flex -> Standard fallback,
 * executes function tool calls against MaintenanceContext, and prepares the next turn or publish.
 */
export async function handleMaintenanceTerminalResponse(params: {
  runtime: Runtime;
  context: MaintenanceContext;
  refs: References;
  turn: BackgroundTurnState;
  response: OpenAI.Responses.Response;
}): Promise<MaintenanceTurnExecutionResult> {
  const { runtime, context, refs, turn, response } = params;

  const usageResult = await recordUsageOnce(
    runtime,
    context.claim.projectId,
    `openai_response:${response.id}`,
    response.usage,
    "agent_loop",
    {
      model: response.model,
      service_tier: response.service_tier,
      userId: context.claim.userId,
      requestedModel: turn.requestedModel,
    },
  );

  if (response.status !== "completed" || response.error || response.incomplete_details) {
    if ((response.error?.code as string | undefined) === "previous_response_not_found") {
      return { kind: "rebuild_chain", billingRecorded: usageResult.recorded };
    }
    const fallback = canFallbackFromFlexToStandard(
      turn.requestedServiceTier,
      { source: "async_response", response },
      { flexFallbackUsed: turn.flexFallbackUsed },
    );
    if (fallback.fallback) {
      return {
        kind: "fallback_standard",
        billingRecorded: usageResult.recorded,
        nextTurn: createInitialMaintenanceTurn({
          config: context.config,
          previousResponseId: turn.previousResponseId,
          tier: "default",
          requestNumber: turn.requestNumber,
          attempt: turn.attempt + 1,
          flexFallbackUsed: true,
        }),
      };
    }
    return {
      kind: "failed",
      code: "maintenance_model_incomplete",
      retryable: true,
      billingRecorded: usageResult.recorded,
    };
  }

  for (const item of response.output ?? []) {
    if (item.type === "reasoning" || item.type === "function_call" || item.type === "compaction") {
      continue;
    }
    if (
      item.type !== "message" ||
      item.status !== "completed" ||
      item.content.some((c) => c.type !== "output_text")
    ) {
      return {
        kind: "failed",
        code: "maintenance_model_invalid",
        retryable: false,
        billingRecorded: usageResult.recorded,
      };
    }
  }

  const calls = (response.output ?? []).filter(
    (item): item is OpenAI.Responses.ResponseFunctionToolCall => item.type === "function_call",
  );
  if (!calls.length) {
    return {
      kind: "completed",
      refs: refs.snapshot(),
      state: context.snapshot(),
      billingRecorded: usageResult.recorded,
    };
  }

  const toolOutputs: Array<{ call_id: string; output: string }> = [];
  for (const call of calls) {
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(call.arguments || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          kind: "failed",
          code: "invalid_model_output",
          retryable: false,
          billingRecorded: usageResult.recorded,
        };
      }
      args = parsed as Record<string, unknown>;
    } catch {
      return {
        kind: "failed",
        code: "invalid_model_output",
        retryable: false,
        billingRecorded: usageResult.recorded,
      };
    }
    let result: unknown;
    if (call.name === "read_changes") {
      result = refs.changes(await context.readChanges(
        typeof args.cursor === "string" ? args.cursor : null,
        typeof args.limit === "number" ? args.limit : 100,
      ));
    } else if (call.name === "read_memory") {
      const collection = args.collection as Collection;
      if (!["facts", "profiles", "events"].includes(collection)) {
        return {
          kind: "failed",
          code: "invalid_model_output",
          retryable: false,
          billingRecorded: usageResult.recorded,
        };
      }
      let decodedIds: string[] | null;
      let decodedCursor: string | null;
      try {
        decodedIds = Array.isArray(args.ids) ? args.ids.map((r: string) => refs.decode(collection, r)) : null;
        decodedCursor = typeof args.cursor === "string" ? refs.decode(collection, args.cursor) : null;
      } catch (err) {
        return {
          kind: "failed",
          code: err instanceof SourceError ? err.code : "maintenance_reference_invalid",
          retryable: false,
          billingRecorded: usageResult.recorded,
        };
      }
      const page = await context.read(
        collection,
        decodedIds,
        decodedCursor,
        typeof args.query === "string" ? args.query : null,
        typeof args.limit === "number" ? args.limit : 100,
      );
      result = refs.progress({
        ...page,
        items: page.items.map((item) => refs.entry(collection, item)),
        next_cursor: page.next_cursor ? refs.encode(collection, page.next_cursor) : null,
      });
    } else if (call.name === "search_memory") {
      const { search: query } = await import("./retrieval.js");
      const hits = await query(
        { ...context.runtime, signal: context.workSignal },
        context.claim,
        { query: String(args.query ?? ""), limit: typeof args.limit === "number" ? args.limit : 10, max_token_size: 8192 },
        true,
        context.finishRound,
      );
      const output: Record<string, unknown> = {};
      for (const kind of ["facts", "profiles", "events"] as const) {
        const ids = (hits[kind] ?? []).map((r: { id: string }) => r.id);
        output[kind] = ids.length
          ? (await context.read(kind, ids, null, null, typeof args.limit === "number" ? args.limit : 10)).items.map((i) =>
              refs.entry(kind, i),
            )
          : [];
      }
      result = refs.progress({ ...output, remaining_review: context.remaining() });
    } else if (call.name === "stage_profile" || call.name === "stage_event") {
      const kind = call.name === "stage_profile" ? "profiles" : "events";
      const schema = kind === "profiles" ? stageProfileArgsSchema : stageEventArgsSchema;
      const checked = schema.safeParse(args);
      if (!checked.success) {
        return {
          kind: "failed",
          code: "invalid_model_output",
          retryable: false,
          billingRecorded: usageResult.recorded,
        };
      }
      const decoded: Mutation[] = [];
      let refError: string | null = null;
      for (const c of checked.data.changes as Record<string, unknown>[]) {
        try {
          decoded.push({
            ...(c as Mutation),
            id: typeof c.id === "string" ? refs.decode(kind, c.id) : null,
            ...(Array.isArray(c.fact_ids)
              ? { fact_ids: c.fact_ids.map((f: string) => refs.decode("facts", f)) }
              : {}),
          });
        } catch (err) {
          refError = err instanceof SourceError ? err.code : "maintenance_reference_invalid";
          break;
        }
      }
      if (refError) {
        return {
          kind: "failed",
          code: refError,
          retryable: false,
          billingRecorded: usageResult.recorded,
        };
      }
      const staged = await context.stage(kind, decoded);
      result = refs.progress({
        ...staged,
        ids: staged.ids.map((id) => refs.encode(kind, id)),
        ...(staged.error
          ? {
              error: {
                ...staged.error,
                unread_fact_ids: staged.error.unread_fact_ids.map((id) =>
                  refs.encode("facts", id),
                ),
                invalid_fact_ids: staged.error.invalid_fact_ids.map((id) =>
                  refs.encode("facts", id),
                ),
              },
            }
          : {}),
      });
    } else {
      throw new SourceError("maintenance_reference_invalid", "Unknown maintenance tool", 502);
    }
    toolOutputs.push({ call_id: call.call_id, output: JSON.stringify(result) });
  }

  return {
    kind: "continue",
    parentId: response.id,
    callIds: calls.map((c) => c.call_id),
    toolOutputs,
    refs: refs.snapshot(),
    state: context.snapshot(),
    billingRecorded: usageResult.recorded,
    nextTurn: createInitialMaintenanceTurn({
      config: context.config,
      previousResponseId: response.id,
      tier: "flex",
      requestNumber: turn.requestNumber + 1,
      attempt: 1,
      flexFallbackUsed: false,
    }),
  };
}
