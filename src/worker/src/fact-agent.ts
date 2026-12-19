import { setTimeout as wait } from "node:timers/promises";
import {
  Agent,
  ModelBehaviorError,
  ModelRefusalError,
  Runner,
  ToolCallError,
  tool,
  type ModelRequest,
} from "@openai/agents-core";
import { OpenAIResponsesModel } from "@openai/agents-openai";
import { type SliceBudget, TaskLeaseLost, TaskYield } from "@jianify/legato";
import OpenAI from "openai";
import { z } from "zod";
import instructions from "../prompts/fact_extraction.md";
import { pythonJson } from "./canonical.js";
import type { UserScope } from "./db.js";
import { SourceError } from "./errors.js";
import { extractionSchema, localDate } from "./extraction.js";
import {
  errorUsage,
  getConfig,
  isProviderQuotaError,
  observeResponsesCall,
  unsentResponsesAbort,
  rethrowDispatchError,
  observeResponsesRequest,
  provider,
  recordUsage,
  resolveOpenAITransport,
  supportsPromptCache,
  type ResponsesDiagnostics,
} from "./models.js";
import type { Runtime } from "./runtime.js";
import {
  normalizeExtraction,
  type Fact,
  type SourceMessage,
} from "./temporal.js";

type Bucket = { message_id: string; facts: unknown[] };
export type Draft = { messages: Bucket[] };
export const FACT_EVIDENCE_ID_LIMIT = 50;
type Config = Awaited<ReturnType<typeof getConfig>>;
const rules = instructions.trim();

function withLocalRecordedDate(message: SourceMessage) {
  return {
    ...message,
    local_recorded_date: message.time_zone
      ? localDate(message.occurred_at, message.time_zone)
      : null,
  };
}

class FactSoftYield extends TaskYield {}

class FactModel extends OpenAIResponsesModel {
  completedRequest = false;
  private requests = 0;
  constructor(
    readonly runtime: Runtime,
    readonly scope: UserScope,
    readonly modelId: string,
    readonly messageCount: number,
    readonly budget: SliceBudget,
    readonly assertRoundCurrent: () => void,
  ) {
    super(provider(runtime, undefined, 600_000), modelId);
  }

  protected override _buildResponsesCreateRequest(
    request: ModelRequest,
    stream: boolean,
  ) {
    const built = super._buildResponsesCreateRequest(request, stream);
    const body = built.requestData;
    delete body.prompt_cache_key;
    body.input = (body.input ?? []).map((item: Record<string, unknown>) =>
      item.role === "system" ? { ...item, role: "developer" } : item,
    );
    if (supportsPromptCache(this.runtime, this.modelId)) {
      body.prompt_cache_options = { mode: "implicit", ttl: "30m" };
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
        ...body.input,
      ];
    }
    observeResponsesRequest(request, body);
    return built;
  }

  protected override async _fetchResponse(
    request: ModelRequest,
    stream: false,
  ) {
    let waitedForFlex = false;
    let tier: "flex" | "default" = "flex";
    let attemptIndex = 0;
    while (true) {
      this.budget.assertCanFinishRound();
      this.assertRoundCurrent();
      if (this.budget.shouldYield()) throw new FactSoftYield();
      const remaining = this.budget.requestTimeout(600_000);
      const deadline = AbortSignal.timeout(remaining);
      const signal = AbortSignal.any(
        [request.signal, this.budget.signal, deadline].filter((s): s is AbortSignal => !!s),
      );
      let response: OpenAI.Responses.Response;
      const diagnostics: ResponsesDiagnostics = {
        kind: "fact_extraction",
        transport: resolveOpenAITransport(this.runtime),
        project_id: this.scope.projectId,
        operation_id: this.runtime.operationId,
        request_number: ++this.requests,
        attempt: ++attemptIndex,
        request_message_count: this.messageCount,
        timeout_ms: remaining,
        timeout_kind: "client_budget_abort_signal",
        requestTimedOut: () => deadline.aborted,
        signal,
      };
      const attempt = {
        ...request,
        signal,
        modelSettings: {
          ...request.modelSettings,
          timeoutMs: remaining,
          providerData: {
            include: ["reasoning.encrypted_content"],
            service_tier: tier,
          },
        },
      };
      try {
        response = await observeResponsesCall(
          this.runtime.tracing,
          attempt,
          diagnostics,
          () => super._fetchResponse(attempt, stream),
        );
      } catch (error) {
        rethrowDispatchError(error);
        if (!unsentResponsesAbort(error, this.runtime, diagnostics)) await recordUsage(
          this.runtime,
          this.scope.projectId,
          errorUsage(error),
          "fact_extraction",
          {
            userId: this.scope.userId,
            requestedModel: this.modelId,
            requested_service_tier: tier,
          },
          diagnostics,
        );
        if (isProviderQuotaError(error))
          throw new SourceError(
            "fact_provider_quota_exhausted",
            "Fact provider quota is exhausted",
            503,
            true,
          );
        this.budget.assertActive();
        request.signal?.throwIfAborted();
        // As with document embeddings, skip another request in this attempt.
        // The original operation keeps its staged input and normal recovery delay.
        const noImmediateRetry = error instanceof OpenAI.APIError &&
          error.headers?.get("x-should-retry")?.toLowerCase() === "false";
        // A local timeout can also occur while validating the lease, before fetch.
        // Only a transport attempt can qualify for a second tier.
        if (
          tier === "flex" && !noImmediateRetry && diagnostics.capture?.sentAt !== undefined &&
          error instanceof OpenAI.APIError &&
          ([408, 429, 500, 502, 503, 504].includes(error.status ?? 0) ||
            error instanceof OpenAI.APIConnectionError ||
            (deadline.aborted && error instanceof OpenAI.APIUserAbortError))
        ) {
          const header = error.headers?.get("retry-after");
          const retryAfterMs = header ? Number(header) * 1000 : NaN;
          if (
            !waitedForFlex &&
            Number.isFinite(retryAfterMs) &&
            retryAfterMs > 0 &&
            !this.budget.shouldYield(retryAfterMs)
          ) {
            this.budget.assertCanStartWork();
            waitedForFlex = true;
            await wait(retryAfterMs, undefined, { signal: this.budget.signal });
          } else {
            tier = "default";
          }
          continue;
        }
        if (error instanceof OpenAI.APIError) {
          if (error.status === 413 || error.code === "context_length_exceeded")
            throw new SourceError(
              "fact_model_input_rejected",
              "Provider rejected this Blob input",
              422,
            );
          // An ambiguous rejection may concern fixed model or tool settings; keep all Blob inputs recoverable.
          if ([400, 401, 403, 404, 422].includes(error.status ?? 0))
            throw new SourceError(
              "model_configuration_rejected",
              "Fact provider rejected request settings or credentials",
              503,
            );
        }
        if (!noImmediateRetry && this.budget.shouldYield()) throw new FactSoftYield();
        if (error instanceof OpenAI.APIError) {
          throw new SourceError(
            "fact_model_unavailable",
            "Fact model request failed",
            503,
            true,
          );
        }
        throw error;
      }
      await recordUsage(
        this.runtime,
        this.scope.projectId,
        response.usage,
        "fact_extraction",
        {
          model: response.model,
          service_tier: response.service_tier,
          requested_service_tier: tier,
          userId: this.scope.userId,
          requestedModel: this.modelId,
        },
        diagnostics,
      );
      if (
        response.status === "incomplete" &&
        response.incomplete_details?.reason === "max_output_tokens"
      ) {
        throw new SourceError(
          "fact_output_limit",
          "Fact extraction reached the provider output limit",
          502,
          true,
        );
      }
      if (
        response.status === "completed" &&
        !response.error &&
        !response.incomplete_details
      ) {
        this.completedRequest = true;
        return response;
      }
      if (
        tier === "flex" &&
        response.status === "failed" &&
        !response.output.length &&
        ["server_error", "rate_limit_exceeded"].includes(
          response.error?.code ?? "",
        )
      ) {
        tier = "default";
        continue;
      }
      throw new SourceError(
        "invalid_model_output",
        "Fact extraction did not complete",
        502,
        true,
      );
    }
  }
}

export async function runFactAgent(
  runtime: Runtime,
  scope: UserScope,
  messages: SourceMessage[],
  budget: SliceBudget,
  previous: Draft | null,
  saveDraft: (draft: Draft, evidenceIds: string[]) => Promise<void>,
  context?: {
    search: (args: {
      ids: string[] | null;
      query: string | null;
      offset: number;
    }) => Promise<{ messages: SourceMessage[]; next_offset: number | null }>;
    previousEvidence: SourceMessage[];
    readConfig?: () => Promise<Config>;
  },
): Promise<Fact[]> {
  if (!messages.some((message) => message.role === "user")) return [];
  const config = await (context?.readConfig?.() ??
    getConfig(runtime, scope.projectId));
  const model = config.fact_llm_model ?? config.llm_model;
  const effort = config.fact_reasoning_effort ?? config.reasoning_effort;
  const draft = new Map(
    previous?.messages.map((bucket) => [bucket.message_id, bucket]),
  );
  const users = new Set(
    messages
      .filter((message) => message.role === "user")
      .map((message) => message.message_id),
  );
  const snapshot = () => ({ messages: [...draft.values()] });
  const evidence = new Map(
    [...messages, ...(context?.previousEvidence ?? [])].map((m) => [
      m.message_id,
      m,
    ]),
  );
  const schema = {
    ...extractionSchema,
    type: "object",
    additionalProperties: false,
  } as const;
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
  } as const;
  const examine = (input: Draft, requireFullCoverage = true) => {
    try {
      return {
        facts: normalizeExtraction(input, messages, requireFullCoverage, [
          ...evidence.values(),
        ]),
      };
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      return { issue: error.message };
    }
  };
  const hasProgress = () => [...draft.values()].some((bucket) => {
    const current = examine({ messages: [bucket] }, false).facts;
    if (!current) return false;
    const old = previous?.messages.find((item) => item.message_id === bucket.message_id);
    const prior = old && examine({ messages: [old] }, false).facts;
    if (!prior) return true;
    const normalized = (facts: Fact[]) => facts.map((fact) => pythonJson({
      ...fact,
      support_groups: fact.support_groups.map((group) => [...group].sort()).map(pythonJson).sort(),
    })).sort();
    return pythonJson(normalized(prior)) !== pythonJson(normalized(current));
  });
  let finished: Fact[] | undefined;
  let roundInterrupted = false;
  const inRound = async <T>(work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof TaskYield || error instanceof TaskLeaseLost)) throw error;
      roundInterrupted = true;
      return { issue: "Source input or execution lease is no longer current" };
    }
  };
  const modelAdapter = new FactModel(
    runtime,
    scope,
    model,
    messages.length,
    budget,
    () => {
      if (roundInterrupted) throw new TaskYield();
    },
  );
  const agent = new Agent({
    name: "Memoia Fact extraction",
    instructions: rules,
    model: modelAdapter,
    tools: [
      tool({
        name: "read_messages",
        description:
          "Read the original messages in this Blob by ID or literal text.",
        parameters: z.object({
          ids: z.array(z.string()).max(FACT_EVIDENCE_ID_LIMIT).nullable(),
          query: z.string().max(300).nullable(),
          offset: z.number().int().min(0),
        }),
        errorFunction: null,
        execute: async ({ ids, query, offset }) => inRound(async () => {
          budget.assertCanFinishRound();
          if (context) {
            const result = await context.search({ ids, query, offset });
            for (const message of result.messages)
              evidence.set(message.message_id, message);
            return {
              ...result,
              messages: result.messages.map(withLocalRecordedDate),
            };
          }
          const matches = messages.filter(
            (m) =>
              (!ids || ids.includes(m.message_id)) &&
              (!query ||
                m.content.toLowerCase().includes(query.toLowerCase()) ||
                (m.visual_description ?? "")
                  .toLowerCase()
                  .includes(query.toLowerCase())),
          );
          return {
            messages: matches.slice(offset, offset + 10).map(withLocalRecordedDate),
            next_offset: offset + 10 < matches.length ? offset + 10 : null,
          };
        }),
      }),
      tool({
        name: "stage_facts",
        description:
          "Replace individual user message draft buckets. Empty facts clears that bucket.",
        parameters: schema,
        errorFunction: null,
        execute: async (raw) => inRound(async () => {
          const input = raw as Draft;
          if (
            !Array.isArray(input?.messages) ||
            input.messages.some((bucket) => !users.has(bucket.message_id)) ||
            new Set(input.messages.map((bucket) => bucket.message_id)).size !==
              input.messages.length
          )
            return { issue: "Use distinct user message IDs from this Blob" };
          const next = new Map(draft);
          for (const bucket of input.messages)
            next.set(bucket.message_id, bucket);
          await saveDraft({ messages: [...next.values()] }, [
            ...evidence.keys(),
          ]);
          for (const bucket of input.messages)
            draft.set(bucket.message_id, bucket);
          return { staged: input.messages.map((bucket) => bucket.message_id) };
        }),
      }),
      tool({
        name: "check_facts",
        description:
          "Return the draft, missing user message IDs and any issue found with coverage, evidence links or event times.",
        parameters: z.object({}),
        errorFunction: null,
        execute: async () => inRound(async () => {
          budget.assertCanFinishRound();
          return {
            draft: snapshot(),
            missing: [...users].filter((id) => !draft.has(id)),
            issue: examine(snapshot()).issue ?? null,
          };
        }),
      }),
      tool({
        name: "finish_facts",
        description:
          'Call with {"candidate": <MessageExtraction>} to submit the complete messages array with every initial user message bucket and all required fields, or {"candidate": null} to confirm your staged draft.',
        parameters: { ...finishSchema, required: ["candidate"] },
        errorFunction: null,
        execute: async (raw) => {
          const { candidate } = raw as { candidate: Draft | null };
          const checked = examine(candidate ?? snapshot());
          if (!checked.facts) return { issue: checked.issue };
          finished = checked.facts;
          return { accepted: true };
        },
      }),
    ],
    toolUseBehavior: (_context, results) =>
      finished !== undefined &&
      results.some(
        (result) =>
          result.type === "function_output" &&
          result.tool.name === "finish_facts",
      )
        ? {
            isFinalOutput: true,
            isInterrupted: undefined,
            finalOutput: "accepted",
          }
        : { isFinalOutput: false, isInterrupted: undefined },
    modelSettings: {
      store: false,
      parallelToolCalls: false,
      toolChoice: "required",
      maxTokens: config.source_output_reserve_tokens,
      reasoning: { effort: effort as "high", mode: "standard" },
      text: { verbosity: "low" },
      ...(effort === "none" && config.fact_temperature != null
        ? { temperature: config.fact_temperature }
        : {}),
    },
    resetToolChoice: false,
  });
  const material = messages.map(withLocalRecordedDate);
  const source = JSON.stringify({ messages: material, draft: previous })
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  try {
    await new Runner({
      tracingDisabled: true,
      traceIncludeSensitiveData: false,
    }).run(
      agent,
      [
        {
          role: "user",
          content: `<source_material>${source}</source_material>`,
        },
      ],
      { signal: runtime.signal, maxTurns: null, reasoningItemIdPolicy: "omit" },
    );
  } catch (caught) {
    const error = caught instanceof ToolCallError ? caught.error : caught;
    if (error instanceof FactSoftYield && modelAdapter.completedRequest && !hasProgress()) {
      budget.assertCanFinishRound();
      throw new SourceError(
        "fact_no_progress",
        "Fact model made no durable progress before yielding",
        503,
        true,
      );
    }
    if (
      error instanceof ModelBehaviorError ||
      error instanceof ModelRefusalError
    )
      throw new SourceError(
        "invalid_model_output",
        "Fact model did not return an accepted draft",
        502,
        true,
      );
    throw error;
  }
  if (!finished)
    throw new SourceError(
      "invalid_model_output",
      "Fact draft was not accepted",
      502,
      true,
    );
  return finished;
}
