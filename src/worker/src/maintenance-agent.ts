/** Agents SDK owns tool execution; the adapter preserves one native Responses chain per attempt. */
import { setTimeout as sleep } from "node:timers/promises";
import {
  Agent,
  Runner,
  ToolCallError,
  retryPolicies,
  tool,
  type ModelRequest,
  type ModelSettings,
} from "@openai/agents-core";
import { OpenAIResponsesModel } from "@openai/agents-openai";
import OpenAI from "openai";
import {
  SliceBudget,
  TaskYield,
  TaskLeaseLost,
} from "@jianify/legato";
import { z } from "zod";
import instructions from "../prompts/maintenance.md";
import {
  diagnose,
  emitStructuredLog,
  summarizePromptCacheDiagnostics,
  type PromptCacheDiagnosticsSummary,
} from "./observability.js";
import {
  emitResponsesObservationLog,
  provider,
  recordUsage,
  errorUsage,
  isProviderQuotaError,
  observeResponsesCall,
  observeResponsesRequest,
  resolveOpenAITransport,
  supportsPromptCache,
  type ResponsesDiagnostics,
} from "./models.js";
import { SourceError } from "./errors.js";
import {
  type Collection,
  type MaintenanceContext,
  type Mutation,
} from "./maintenance.js";

export async function maintenancePromptHash(): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(instructions),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function retryAfterMs(error: unknown): number {
  if (!(error instanceof OpenAI.APIError)) return 0;
  const header = error.headers?.get("retry-after")?.trim();
  if (!header) return 0;
  const seconds = Number(header);
  const delay = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
}

export class References {
  private ids: Record<Collection, Map<string, string>> = {
    facts: new Map(),
    profiles: new Map(),
    events: new Map(),
  };
  private refs: Record<Collection, Map<string, string>> = {
    facts: new Map(),
    profiles: new Map(),
    events: new Map(),
  };
  snapshot(): Record<Collection, string[]> {
    return {
      facts: [...this.ids.facts.keys()],
      profiles: [...this.ids.profiles.keys()],
      events: [...this.ids.events.keys()],
    };
  }
  static restore(snapshot: Record<Collection, string[]>): References {
    const result = new References();
    for (const kind of ["facts", "profiles", "events"] as const) {
      if (!Array.isArray(snapshot[kind])) throw new Error("Invalid references");
      for (const id of snapshot[kind]) {
        if (typeof id !== "string" || !id || result.ids[kind].has(id))
          throw new Error("Invalid references");
        result.encode(kind, id);
      }
    }
    return result;
  }
  encode(kind: Collection, id: string): string {
    const found = this.ids[kind].get(id);
    if (found) return found;
    const ref = `${kind[0]}${this.ids[kind].size + 1}`;
    this.ids[kind].set(id, ref);
    this.refs[kind].set(ref, id);
    return ref;
  }
  decode(kind: Collection, ref: string): string {
    const id = this.refs[kind].get(ref);
    if (!id)
      throw new SourceError(
        "maintenance_reference_invalid",
        "Use the references returned in this execution",
        502,
      );
    return id;
  }
  entry(
    kind: Collection,
    item: Record<string, unknown>,
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {
      ...item,
      id: this.encode(kind, String(item.id)),
    };
    for (const field of ["fact_ids", "invalid_fact_ids"])
      if (Array.isArray(result[field]))
        result[field] = (result[field] as string[]).map((id) =>
          this.encode("facts", id),
        );
    if (Array.isArray(result.evidence))
      result.evidence = result.evidence.map((f) => this.entry("facts", f));
    return result;
  }
  progress(value: Record<string, unknown>): Record<string, unknown> {
    const result = { ...value };
    if (value.remaining_review)
      result.remaining_review = Object.fromEntries(
        Object.entries(value.remaining_review).map(([kind, v]) => {
          const group = v as { count: number; ids: string[] };
          return [
            kind,
            {
              ...group,
              ids: group.ids.map((id) => this.encode(kind as Collection, id)),
            },
          ];
        }),
      );
    return result;
  }
  changes(page: {
    items: unknown[];
    next_cursor: string | null;
    remaining_review: unknown;
  }) {
    return this.progress({
      ...page,
      items: page.items.map((raw) => {
        const c = raw as Record<string, unknown>;
        return {
          ...c,
          ...(c.fact_id
            ? { fact_id: this.encode("facts", String(c.fact_id)) }
            : {}),
          current_fact: c.current_fact
            ? this.entry("facts", c.current_fact as Record<string, unknown>)
            : null,
        };
      }),
    });
  }
}
export class MaintenanceModel extends OpenAIResponsesModel {
  private previous: OpenAI.Responses.Response | null = null;
  private requests = 0;
  constructor(
    client: OpenAI,
    readonly context: MaintenanceContext,
    readonly continuation?: {
      budget: SliceBudget;
      resume?: { parentId: string; callIds: string[] };
      boundary: (value: {
        parentId: string;
        callIds: string[];
        input: unknown[];
      }) => Promise<void>;
    },
  ) {
    super(client, context.config.llm_model);
    if (continuation?.resume) {
      this.previous = {
        id: continuation.resume.parentId,
        output: continuation.resume.callIds.map((call_id) => ({
          type: "function_call",
          call_id,
        })),
      } as OpenAI.Responses.Response;
    }
  }
  protected override _buildResponsesCreateRequest(
    request: ModelRequest,
    stream: boolean,
  ) {
    const built = super._buildResponsesCreateRequest(request, stream);
    const body = built.requestData;
    // This SDK lacks Python's automatic parent continuation. Only the last call's native results are sent.
    body.instructions = instructions;
    delete body.prompt_cache_key;
    const cacheEnabled = supportsPromptCache(
      this.context.runtime,
      this.context.config.llm_model,
    );
    if (cacheEnabled)
      body.prompt_cache_options = {
        mode: "implicit",
        ttl: "30m",
        ...(body.previous_response_id
          ? { comparison_response_id: body.previous_response_id }
          : {}),
      };
    if (cacheEnabled && !body.previous_response_id)
      body.input = [
        {
          role: "developer",
          content: [
            {
              type: "input_text",
              text: "---",
              prompt_cache_breakpoint: { mode: "explicit", ttl: "12h" },
            },
          ],
        },
        ...(body.input ?? []),
      ];
    observeResponsesRequest(request, body);
    return built;
  }
  protected override async _fetchResponse(
    request: ModelRequest,
    stream: false,
  ): Promise<OpenAI.Responses.Response> {
    this.context.active();
    let next = request;
    if (this.previous) {
      const calls = this.previous.output.filter(
        (v) => v.type === "function_call",
      );
      const ids = new Set(calls.map((c) => c.call_id));
      const input = (
        typeof request.input === "string" ? [] : request.input
      ).filter(
        (item) => item.type === "function_call_result" && ids.has(item.callId),
      );
      if (
        ids.size !== calls.length ||
        input.length !== ids.size ||
        new Set(
          input.map((item) =>
            item.type === "function_call_result" ? item.callId : null,
          ),
        ).size !== ids.size
      )
        throw new SourceError(
          "maintenance_tool_results_incomplete",
          "Native tool results are incomplete",
          502,
        );
      if (this.continuation) {
        await this.continuation.boundary({
          parentId: this.previous.id,
          callIds: [...ids],
          input,
        });
        if (this.continuation.budget.shouldYield()) throw new TaskYield();
      }
      next = { ...request, input, previousResponseId: this.previous.id };
    }
    const budget = this.continuation?.budget;
    let attemptIndex = 0;
    for (const tier of ["flex", "default"] as const) {
      this.context.active();
      const timeout = budget?.requestTimeout(600_000, 0);
      const requestTimeout =
        timeout === undefined ? undefined : AbortSignal.timeout(timeout);
      const signals = [next.signal, budget?.signal, requestTimeout].filter(
        (signal): signal is AbortSignal => signal !== undefined,
      );
      const signal = signals.length ? AbortSignal.any(signals) : undefined;
      const started = Date.now();
      const requestNumber = ++this.requests;
      const diagnostics: ResponsesDiagnostics = {
        kind: "agent_loop",
        transport: resolveOpenAITransport(this.context.runtime),
        project_id: this.context.claim.projectId,
        operation_id: this.context.claim.id,
        request_number: requestNumber,
        attempt: ++attemptIndex,
        timeout_ms: timeout ?? 600_000,
        timeout_kind:
          timeout !== undefined
            ? "client_budget_abort_signal"
            : "sdk_client_timeout",
        requestTimedOut: () => requestTimeout?.aborted === true,
        signal,
      };
      try {
        const attempt = {
          ...next,
          signal,
          modelSettings: {
            ...next.modelSettings,
            providerData: {
              ...next.modelSettings.providerData,
              service_tier: tier,
            },
          },
        };
        const response = await observeResponsesCall(
          this.context.runtime.tracing,
          attempt,
          diagnostics,
          () => super._fetchResponse(attempt, false),
        );
        recordCacheDiagnostics(
          diagnostics.response?.prompt_cache_diagnostics ??
            diagnose(() =>
              summarizePromptCacheDiagnostics(response.prompt_cache_diagnostics),
            ) ??
            null,
          this.context.claim.id,
          requestNumber,
          diagnostics.provider_call_id ?? null,
          diagnostics.snapshot?.outcome ?? "unknown",
        );
        await recordUsage(
          this.context.runtime,
          this.context.claim.projectId,
          response.usage,
          "agent_loop",
          {
            model: response.model,
            service_tier: response.service_tier,
            requested_service_tier: tier,
            userId: this.context.claim.userId,
            requestedModel: this.context.config.llm_model,
          },
          diagnostics,
        );
        if (
          response.status !== "completed" ||
          response.error ||
          response.incomplete_details
        ) {
          if (
            tier === "flex" &&
            response.status === "failed" &&
            !response.output.length &&
            ["server_error", "rate_limit_exceeded"].includes(
              response.error?.code ?? "",
            )
          ) {
            continue;
          }
          throw new SourceError(
            "maintenance_model_incomplete",
            "Maintenance response did not complete",
            502,
            true,
          );
        }
        for (const item of response.output) {
          if (
            item.type === "reasoning" ||
            item.type === "function_call" ||
            item.type === "compaction"
          )
            continue;
          if (
            item.type !== "message" ||
            item.status !== "completed" ||
            item.content.some((c) => c.type !== "output_text")
          )
            throw new SourceError(
              "maintenance_model_invalid",
              "Unexpected maintenance output",
              502,
            );
        }
        this.context.active();
        this.previous = response;
        emitStructuredLog({
          event: "maintenance_response", provider_call_id: diagnostics.provider_call_id ?? null,
          trace_id: diagnostics.snapshot?.trace_id ?? null, span_id: diagnostics.snapshot?.span_id ?? null,
          operation_id: this.context.claim.id, tier, elapsed_ms: Date.now() - started,
          outcome: "ok", tool_names: diagnostics.response?.function_call_names ?? null,
        });
        return response;
      } catch (error) {
        if (error instanceof OpenAI.APIError) {
          await recordUsage(
            this.context.runtime,
            this.context.claim.projectId,
            errorUsage(error),
            "agent_loop",
            {
              userId: this.context.claim.userId,
              requestedModel: this.context.config.llm_model,
              requested_service_tier: tier,
            },
            diagnostics,
          );
        } else {
          // Pure observation log for non-APIError failures (e.g. HTTP 200 invalid JSON, build/network errors); metering stays unchanged.
          emitResponsesObservationLog(
            this.context.runtime,
            this.context.claim.projectId,
            diagnostics,
            {
              requestedModel: this.context.config.llm_model,
              requested_service_tier: tier,
            },
          );
        }
        budget?.assertActive();
        next.signal?.throwIfAborted();
        const requestTimedOut =
          requestTimeout?.aborted === true &&
          error instanceof OpenAI.APIUserAbortError;
        const retryAt = Date.now() + retryAfterMs(error);
        if (
          error instanceof OpenAI.APIError &&
          [400, 404].includes(error.status ?? 0) &&
          error.code === "previous_response_not_found"
        )
          throw new SourceError(
            "maintenance_parent_unavailable",
            "Response parent is unavailable; recover original Operation",
            503,
            true,
          );
        if (this.context.runtime.signal?.aborted)
          throw new SourceError(
            "maintenance_timeout",
            "Maintenance attempt was interrupted",
            503,
            true,
          );
        const transient =
          requestTimedOut ||
          error instanceof OpenAI.APIConnectionError ||
          (error instanceof OpenAI.APIError &&
            !isProviderQuotaError(error) &&
            error.headers?.get("x-should-retry")?.toLowerCase() !== "false" &&
            ([408, 429].includes(error.status ?? 0) ||
              (error.status ?? 0) >= 500 ||
              ((error.status ?? 0) === 400 &&
                (error.param === "service_tier" ||
                  error.code === "conversation_locked"))));
        if (transient && budget?.shouldYield()) throw new TaskYield();
        if (tier === "flex" && transient) {
          const wait = Math.max(0, retryAt - Date.now());
          // The provider's Flex wait must fit in this slice. Otherwise try Standard immediately.
          if (budget && wait > 0 && !budget.shouldYield(wait)) {
            budget.assertCanStartWork();
            try {
              await sleep(wait, undefined, { signal: budget.signal });
            } catch (error) {
              budget.assertActive();
              throw error;
            }
          }
          continue;
        }
        if (requestTimedOut || error instanceof OpenAI.APIError)
          throw new SourceError(
            "model_unavailable",
            "Maintenance provider request failed",
            503,
            transient,
          );
        throw error;
      }
    }
    throw new SourceError(
      "model_unavailable",
      "Maintenance provider request failed",
      503,
      true,
    );
  }
}
function recordCacheDiagnostics(
  diagnostic: PromptCacheDiagnosticsSummary | null,
  operationId: string,
  request: number,
  providerCallId: string | null,
  outcome: string,
) {
  // Provider diagnostics and the logging sink never determine completion or retry.
  if (!diagnostic || diagnostic.type === null) return;
  const { extra, ...details } = diagnostic;
  emitStructuredLog({
    event: "llm_cache_diagnostic",
    provider_call_id: providerCallId,
    kind: "agent_loop",
    operation_id: operationId,
    request,
    outcome,
    ...details,
    ...(extra ? { extra } : {}),
  });
}
const ref = z.string().min(1).max(128);
const decision = z
  .object({
    action: z.enum(["keep", "remove"]).describe(
      "Use keep only for unchanged non-review_required entries; use remove to explicitly delete unsupported entries.",
    ),
    id: ref.describe("Existing run-local ref (e.g. p1, e1); never a UUID."),
  })
  .strict();
const support = z.array(ref).min(1).max(100).describe(
  "Current valid run-local Fact refs (e.g. f1, f2) supporting this entry; never UUIDs or message IDs.",
);
const providerRetry = retryPolicies.providerSuggested();
const profile = z
  .object({
    action: z.literal("upsert"),
    id: ref.nullable().optional().describe(
      "Existing run-local Profile ref (e.g. p1) to update, or null to create.",
    ),
    content: z.string().min(1).max(8000),
    topic: z.string().min(1).max(128),
    sub_topic: z.string().min(1).max(256),
    fact_ids: support,
  })
  .strict();
const event = z
  .object({
    action: z.literal("upsert"),
    id: ref.nullable().optional().describe(
      "Existing run-local Event ref (e.g. e1) to update, or null to create.",
    ),
    content: z.string().min(1).max(16000),
    title: z.string().max(500).nullable().optional(),
    summary: z.string().max(4000).nullable().optional(),
    keywords: z.string().max(1000).nullable().optional(),
    event_time: z.string().max(1000).nullable().optional().describe(
      "Prose description of when the experience happened based on Fact times; null when unknown.",
    ),
    location: z.string().max(1000).nullable().optional().describe(
      "Fact-supported location; null when unsupported.",
    ),
    interpretation: z.string().max(4000).nullable().optional().describe(
      "Grounded, clearly inferential note only when illuminating; otherwise null.",
    ),
    event_tags: z
      .array(z.object({ tag: z.string(), value: z.string() }))
      .max(50)
      .optional(),
    fact_ids: support,
  })
  .strict();
function xml(name: string, value: unknown): string {
  return `<${name} source="memoia">${JSON.stringify(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</${name}>`;
}
export type MaintenanceContinuation = {
  budget: SliceBudget;
  referenceTime: {
    current_date: string;
    time_zone: string;
    time_zone_source: string;
  };
  resume?: {
    parentId: string;
    callIds: string[];
    input: unknown[];
    refs: Record<Collection, string[]>;
  };
  save: (checkpoint: {
    phase: "agent_running" | "agent_completed";
    state: ReturnType<MaintenanceContext["snapshot"]>;
    refs: Record<Collection, string[]>;
    referenceTime: MaintenanceContinuation["referenceTime"];
    parentId?: string;
    callIds?: string[];
    input?: unknown[];
  }) => Promise<void>;
};
export async function runMaintenance(
  context: MaintenanceContext,
  continuation?: MaintenanceContinuation,
): Promise<void> {
  continuation?.budget.assertCanStartWork();
  const refs = continuation?.resume
    ? References.restore(continuation.resume.refs)
    : new References();
  const first = continuation?.resume
    ? null
    : refs.changes(await context.readChanges());
  const read = tool({
    name: "read_memory",
    description:
      "Read complete entries by references, or query a literal name/topic/phrase in the selected user collection. No ids/query means only this batch's linked entries. Pages include current support when budget allows; follow next_cursor. Required decisions withhold old prose: rebuild from current support or remove.",
    parameters: z.object({
      collection: z.enum(["facts", "profiles", "events"]),
      ids: z.array(ref).max(200).nullable(),
      cursor: ref.nullable(),
      query: z.string().max(500).nullable(),
      limit: z.number().int().min(1).max(200),
    }),
    errorFunction: null,
    execute: async (args) => {
      continuation?.budget.assertCanFinishRound();
      const page = await context.read(
        args.collection,
        args.ids?.map((r) => refs.decode(args.collection, r)) ?? null,
        args.cursor ? refs.decode(args.collection, args.cursor) : null,
        args.query,
        args.limit,
      );
      return refs.progress({
        ...page,
        items: page.items.map((item) => refs.entry(args.collection, item)),
        next_cursor: page.next_cursor
          ? refs.encode(args.collection, page.next_cursor)
          : null,
      });
    },
  });
  const changes = tool({
    name: "read_changes",
    description:
      "Read only the remaining fixed Fact change pages. First page is already supplied; follow its next_cursor.",
    parameters: z.object({
      cursor: z.string().nullable(),
      limit: z.number().int().min(1).max(200),
    }),
    errorFunction: null,
    execute: async (args) => {
      continuation?.budget.assertCanFinishRound();
      return refs.changes(await context.readChanges(args.cursor, args.limit));
    },
  });
  const search = tool({
    name: "search_memory",
    description:
      "Search this user's current Facts by meaning and words, with linked Profiles and Events. Use results already read; this ranked search does not replace mandatory complete reads.",
    parameters: z.object({
      query: z.string().min(1).max(500),
      limit: z.number().int().min(1).max(20),
    }),
    errorFunction: null,
    execute: async (args) => {
      continuation?.budget.assertCanFinishRound();
      const { search: query } = await import("./retrieval.js");
      const hits = await query({ ...context.runtime, signal: context.workSignal }, context.claim, {
        query: args.query,
        limit: args.limit,
        max_token_size: 8192,
      }, true, context.finishRound);
      const output: Record<string, unknown> = {};
      for (const kind of ["facts", "profiles", "events"] as const) {
        const ids = (hits[kind] ?? []).map((r: { id: string }) => r.id);
        output[kind] = ids.length
          ? (await context.read(kind, ids, null, null, args.limit)).items.map(
              (i) => refs.entry(kind, i),
            )
          : [];
      }
      return refs.progress({
        ...output,
        remaining_review: context.remaining(),
      });
    },
  });
  function stage(kind: "profiles" | "events") {
    return tool({
      name: kind === "profiles" ? "stage_profile" : "stage_event",
      description: `Save proposed ${kind} in this execution. Use upsert with complete current supporting Fact references; keep requires the full target and valid original support read; remove marks the target for deletion when the plan is published. Errors must be resolved before completion.`,
      parameters: z.object({
        changes: z
          .array(
            kind === "profiles"
              ? z.union([profile, decision])
              : z.union([event, decision]),
          )
          .min(1)
          .max(100),
      }),
      errorFunction: null,
      execute: async (args) => {
        const decoded: Mutation[] = args.changes.map((c) => ({
          ...c,
          id: c.id ? refs.decode(kind, c.id) : null,
          ...("fact_ids" in c
            ? { fact_ids: c.fact_ids.map((f) => refs.decode("facts", f)) }
            : {}),
        }));
        const result = await context.stage(kind, decoded);
        return refs.progress({
          ...result,
          ids: result.ids.map((id) => refs.encode(kind, id)),
          ...(result.error
            ? {
                error: {
                  ...result.error,
                  unread_fact_ids: result.error.unread_fact_ids.map((id) =>
                    refs.encode("facts", id),
                  ),
                  invalid_fact_ids: result.error.invalid_fact_ids.map((id) =>
                    refs.encode("facts", id),
                  ),
                },
              }
            : {}),
        });
      },
    });
  }
  const model = new MaintenanceModel(
    provider(context.runtime, undefined, 600_000),
    context,
    continuation && {
      budget: continuation.budget,
      resume: continuation.resume,
      boundary: async (value) =>
        continuation.save({
          phase: "agent_running",
          state: context.snapshot(),
          refs: refs.snapshot(),
          referenceTime: continuation.referenceTime,
          ...value,
        }),
    },
  );
  const agent = new Agent({
    name: "Memoia memory maintenance",
    instructions,
    model,
    tools: [changes, read, search, stage("profiles"), stage("events")],
    modelSettings: {
      parallelToolCalls: true,
      maxTokens: 32768,
      store: true,
      truncation: "disabled",
      reasoning: {
        effort:
          context.effortOverride ??
          (context.config.reasoning_effort as NonNullable<
            ModelSettings["reasoning"]
          >["effort"]),
        mode: "standard",
      },
      text: { verbosity: "low" },
      contextManagement: [{ type: "compaction", compactThreshold: 256000 }],
      retry: {
        maxRetries: 1,
        policy: async (context) => {
          const { error } = context;
          if (error instanceof TaskYield || error instanceof TaskLeaseLost) return false;
          if (error instanceof SourceError) {
            if (error.code !== "model_unavailable" || !error.retryable) return false;
            const delay = context.providerAdvice?.retryAfterMs ?? context.normalized.retryAfterMs ?? 0;
            if (continuation?.budget.shouldYield(delay)) return false;
          }
          const decision = await providerRetry(context);
          if (decision === true || (typeof decision === "object" && decision.retry)) {
            continuation?.budget.assertCanStartWork();
          }
          return decision;
        },
      },
    },
  });
  const reference_time = continuation?.referenceTime ?? {
    current_date: new Intl.DateTimeFormat("en-CA", {
      timeZone: context.config.use_timezone ?? "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date()),
    time_zone: context.config.use_timezone ?? "UTC",
    time_zone_source: "service_default",
  };
  const input = continuation?.resume?.input ?? [
    {
      role: "user" as const,
      content: xml("project_context", {
        profile_topics: context.config.profile_topics,
        event_tag_definitions: context.config.event_tag_definitions,
        language: context.config.language,
        reference_time,
      }),
    },
    {
      role: "user" as const,
      content: xml("maintenance_batch", {
        change_count: context.claim.changes.length,
        ...first,
      }),
    },
  ];
  try {
    await new Runner({
      tracingDisabled: true,
      traceIncludeSensitiveData: false,
      toolExecution: { maxFunctionToolConcurrency: 4 },
    }).run(agent, input as never, {
      maxTurns: null,
      signal: context.runtime.signal,
    });
    if (continuation)
      await continuation.save({
        phase: "agent_completed",
        state: context.snapshot(),
        refs: refs.snapshot(),
        referenceTime: continuation.referenceTime,
      });
  } catch (error) {
    // Preserve the original domain/SQL failure for the Operation's retry policy.
    throw error instanceof ToolCallError ? error.error : error;
  }
}
