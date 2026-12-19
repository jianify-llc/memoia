import { test } from "node:test";
import assert from "node:assert/strict";
import { SliceBudget } from "@jianify/legato";
import type OpenAI from "openai";
import { Database } from "../src/db";
import { runFactAgent } from "../src/fact-agent";
import { extractionSchema } from "../src/extraction";
import { consumeFactFlush, retryFactFlush } from "../src/fact-flush";
import { MaintenanceContext } from "../src/maintenance";
import { runMaintenance } from "../src/maintenance-agent";

function usageDatabase(profile: string | null = null) {
  const db = new Database("postgresql://unused:unused@127.0.0.1:1/unused");
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query: Database["query"] = async (sql, values = []) => {
    calls.push({ sql, values });
    const rows = sql.startsWith("SELECT profile_config") ? [{ profile_config: profile }] : [];
    return { rows: rows as never, rowCount: 1, command: "", oid: 0, fields: [] };
  };
  db.query = query;
  db.transaction = async (work) => work({ query });
  return { db, calls };
}

function captureSpans() {
  const spans: Array<{ name: string; attributes: Record<string, unknown>; status?: unknown }> = [];
  const tracing = {
    enterSpan<T>(name: string, work: (span: unknown) => T): T {
      const span: (typeof spans)[number] = { name, attributes: {} };
      spans.push(span);
      return work({
        setAttributes: (attributes: object) => Object.assign(span.attributes, attributes),
        setAttribute: (key: string, value: unknown) => { span.attributes[key] = value; },
        setStatus: (status: unknown) => { span.status = status; },
      });
    },
  } as unknown as Tracing;
  return { spans, tracing };
}

test("deep 503 SDK usage preserves project counters, per-user metering, and debits", async () => {
  const db = new Database("postgresql://unused:unused@127.0.0.1:1/unused");
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query: Database["query"] = async (sql, values = []) => {
    calls.push({ sql, values });
    return { rows: [], rowCount: 1, command: "", oid: 0, fields: [] };
  };
  db.query = query;
  db.transaction = async (fn) => fn({ query });
  const runtime = {
    db,
    env: { OPENAI_API_KEY: "local-only" },
    deadline: Date.now() + 60000,
  };
  const claim = {
    userId: crypto.randomUUID(),
    projectId: "p",
    id: crypto.randomUUID(),
    owner: crypto.randomUUID(),
    generation: "1",
    attempts: 1,
    blobIds: [],
    changes: [],
  };
  const context = new MaintenanceContext(runtime, claim, async () => {});
  context.config = {
    llm_model: "gpt-6-luna",
    reasoning_effort: "high",
    language: "en",
    embedding_provider: "openai",
    embedding_model: "text-embedding-3-small",
    embedding_dim: 1536,
    embedding_batch_size: 64,
    embedding_max_token_size: 8192,
    enable_event_embedding: false,
    profile_topics: [],
    event_tag_definitions: [],
    source_max_input_tokens: 16384,
    source_context_window_tokens: 131072,
    source_output_reserve_tokens: 32768,
  };
  context.readChanges = async () => ({
    items: [],
    next_cursor: null,
    remaining_review: context.remaining(),
  });
  const oldFetch = globalThis.fetch,
    oldError = console.error;
  const logs: string[] = [];
  const tiers: string[] = [];
  globalThis.fetch = async (_input, init) => {
    tiers.push(JSON.parse(String(init?.body)).service_tier);
    const deepUsage = '{"nested":'.repeat(6000) + '1' + '}'.repeat(6000);
    return new Response(`{"error":{"message":"sensitive-response","code":"upstream_error"},
      "usage":{"extension":${deepUsage},"input_tokens":19,"output_tokens":5,"total_tokens":24,
      "future_tokens":4,"input_tokens_details":{"cached_tokens":2,"cache_write_tokens":3,
      "cache_write_tokens_details":{"ttl_30m_tokens":1,"ttl_12h_tokens":2}}}}`,
      { status: 503, headers: { "content-type": "application/json" } });
  };
  console.error = (value?: unknown) => {
    logs.push(String(value));
  };
  try {
    await assert.rejects(
      runMaintenance(context),
      (error: any) => error.code === "model_unavailable",
    );
    assert.deepEqual(tiers, ["flex", "default"]);
    const requests = tiers.length;
    const counters = calls
      .filter((c) => c.sql.includes("INSERT INTO memoia.usage_counters"))
      .map((c) => [c.values[1], c.values[2]]);
    assert.deepEqual(
      counters,
      Array.from({ length: requests }, () => [
        ["llm_input_tokens", "llm_output_tokens"],
        [19, 5],
      ]),
    );
    const debits = calls.filter((c) => c.sql.includes("UPDATE memoia.billings"));
    assert.deepEqual(debits.map((c) => c.values), Array.from({ length: requests }, () => ["p", 24]));
    const metered = calls.filter((c) =>
      c.sql.includes("INSERT INTO memoia.usage_events"),
    );
    assert.equal(metered.length, requests);
    assert.ok(metered.every((c) => c.values[1] === context.claim.userId));
    for (const row of metered) {
      const usage = JSON.parse(String(row.values[3]));
      assert.deepEqual([usage.input_tokens, usage.output_tokens], [19, 5]);
      assert.deepEqual([usage.cached_tokens, usage.cache_write_tokens,
        usage.cache_write_30m_tokens, usage.cache_write_12h_tokens], [2, 3, 1, 2]);
    }
    const recorded = logs
      .map((s) => JSON.parse(s))
      .filter((v) => v.event === "provider.call");
    assert.equal(recorded.length, requests);
    assert.ok(recorded.every((v) => v.total_tokens === 24 && v.usage_fields_truncated && v.usage_extra.future_tokens === 4));
    assert.ok(
      recorded.every(
        (v) =>
          v.requested_reasoning_effort === "high" &&
          v.reasoning_effort === null,
      ),
    );
    assert.equal(logs.join("").includes("sensitive-response"), false);
  } finally {
    globalThis.fetch = oldFetch;
    console.error = oldError;
    await db.close();
  }
});

test("malformed maintenance usage stops before tools, fallback or commit", async (t) => {
  const errors: Record<string, unknown>[] = [];
  t.mock.method(console, "error", (raw: string) => errors.push(JSON.parse(raw)));
  const oldFetch = globalThis.fetch;
  try {
    for (const status of [200, 503])
      for (const usage of [
        { input_tokens: 10, output_tokens: 5, total_tokens: 1 },
        { input_tokens: -1, output_tokens: 5, total_tokens: 4 },
        { input_tokens: "10", output_tokens: 5, total_tokens: 15 },
        { output_tokens: 32769 },
      ]) {
        const db = new Database(
          "postgresql://unused:unused@127.0.0.1:1/unused",
        );
        const calls: Array<{ sql: string; values: unknown[] }> = [];
        let requests = 0;
        const query: Database["query"] = async (sql, values = []) => {
          calls.push({ sql, values });
          return {
            rows: [],
            rowCount: 1,
            command: "INSERT",
            oid: 0,
            fields: [],
          };
        };
        db.query = query;
        db.transaction = async (fn) => fn({ query });
        const context = new MaintenanceContext(
          {
            db,
            env: { OPENAI_API_KEY: "local-only" },
            deadline: Date.now() + 60000,
          },
          {
            userId: crypto.randomUUID(),
            projectId: "p",
            id: crypto.randomUUID(),
            owner: crypto.randomUUID(),
            blobIds: [],
            changes: [],
          },
          async () => {},
        );
        context.config = {
          llm_model: "gpt-6-luna",
          reasoning_effort: "high",
          language: "en",
          embedding_provider: "openai",
          embedding_model: "text-embedding-3-small",
          embedding_dim: 1536,
          embedding_batch_size: 64,
          embedding_max_token_size: 8192,
          enable_event_embedding: false,
          profile_topics: [],
          event_tag_definitions: [],
          source_max_input_tokens: 16384,
          source_context_window_tokens: 131072,
          source_output_reserve_tokens: 32768,
        };
        context.readChanges = async () => ({
          items: [],
          next_cursor: null,
          remaining_review: context.remaining(),
        });
        globalThis.fetch = async () => {
          requests++;
          return Response.json(
            status === 200
              ? {
                  id: "resp_local",
                  object: "response",
                  status: "completed",
                  model: "gpt-6-luna",
                  output: [],
                  usage,
                }
              : { error: { code: "server_error" }, usage },
            { status },
          );
        };
        try {
          await assert.rejects(
            runMaintenance(context),
            (error: any) =>
              error.code ===
              (usage.output_tokens > 32768
                ? "maintenance_completion_length"
                : "maintenance_usage_invalid"),
          );
          assert.equal(
            requests,
            1,
            "malformed usage cannot trigger standard fallback or SDK retry",
          );
          assert.deepEqual(
            calls
              .filter(({ sql }) => sql.includes("INSERT INTO memoia.usage_counters"))
              .map(({ values }) => [values[1], values[2]]),
            [[["llm_usage_unknown"], [1]]],
          );
          assert.equal(errors.length, 1);
          const [receipt] = errors.splice(0);
          assert.equal(receipt.event, "provider.call");
          assert.equal(receipt.error_code, usage.output_tokens > 32768
            ? "maintenance_completion_length" : "maintenance_usage_invalid");
          assert.equal(calls.length, 2, "only the usage detail and unknown counter are written");
          assert.ok(calls.every(({ sql }) => sql.includes("INSERT INTO memoia.usage_")));
        } finally {
          await db.close();
        }
      }
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("physical Fact and maintenance attempts report safe request and response summaries", async (t) => {
  const { db, calls } = usageDatabase();
  const { spans, tracing } = captureSpans();
  const query = {
    "api-version": "2026-10-01", "session-token": "tok-123", sig: "sig-456",
    q: "private-search", "api-key": "key-789", prompt_version: "private-prompt-version", custom: "private-custom",
  };
  const runtime = {
    db,
    env: {
      OPENAI_API_KEY: "local-only",
      OPENAI_BASE_URL: "https://gateway.invalid/v1",
      MEMOIA_CONFIG: JSON.stringify({
        llm_openai_default_query: query,
      }),
    },
    deadline: Date.now() + 60000,
    operationId: "op-effort",
    tracing,
  };
  const scope = { userId: crypto.randomUUID(), projectId: "p" };
  const context = new MaintenanceContext(
    runtime,
    {
      ...scope,
      id: "op-effort",
      owner: crypto.randomUUID(),
      blobIds: [],
      changes: [],
      task: { bizParams: { reasoning_effort: "low" } } as never,
    },
    async () => {},
  );
  context.config = {
    llm_model: "gpt-6-luna",
    reasoning_effort: "high",
    language: "en",
    embedding_provider: "openai",
    embedding_model: "text-embedding-3-large",
    embedding_dim: 1536,
    embedding_batch_size: 64,
    embedding_max_token_size: 8192,
    enable_event_embedding: false,
    profile_topics: [],
    event_tag_definitions: [],
    source_max_input_tokens: 16384,
    source_context_window_tokens: 131072,
    source_output_reserve_tokens: 32768,
  };
  context.readChanges = async () => ({
    items: [],
    next_cursor: null,
    remaining_review: context.remaining(),
  });
  const oldFetch = globalThis.fetch;
  const logs: unknown[][] = [];
  for (const method of ["info", "log", "warn", "error", "debug"] as const)
    t.mock.method(console, method, (...args: unknown[]) => logs.push(args));
  const sent: OpenAI.Responses.ResponseCreateParams[] = [];
  const canaries = {
    message: "canary-message-聊天",
    messageId: "msg_canary_fixture",
    prompt: "canary-prompt-说明",
    arguments: "canary-arguments-工具",
    encrypted: "canary-encrypted-密文",
    summary: "canary-reasoning-摘要",
    output: "canary-output-正文",
    refusal: "canary-refusal-拒绝",
    searchQuery: "canary-web-search-query",
    error: "canary-provider-error-原文",
    apiKey: "sk-canary-local-only-secret",
  };
  runtime.env.OPENAI_API_KEY = canaries.apiKey;
  const args = JSON.stringify({
    candidate: { messages: [{ message_id: canaries.messageId, facts: [] }] },
  });
  const outputTokensDetails = { reasoning_tokens: 1 };
  const facts = [
    {
      message_id: canaries.messageId,
      role: "user" as const,
      content: canaries.message,
      occurred_at: "2026-12-07T00:00:00Z",
    },
  ];
  const finish = {
    id: "fc_fact",
    call_id: "call_fact",
    type: "function_call",
    status: "completed",
    name: "finish_facts",
    arguments: args,
  };
  const runFacts = () =>
    runFactAgent(
      runtime,
      scope,
      facts,
      new SliceBudget(
        Date.now(),
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      ),
      null,
      async () => {},
    );
  let factCalls = 0;
  try {
    globalThis.fetch = async (url, init) => {
      const params = new URL(String(url)).searchParams;
      for (const [key, value] of Object.entries(query)) assert.equal(params.get(key), value);
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      return Response.json(
        {
          id: "resp_maint",
          object: "response",
          status: "completed",
          model: "gpt-6-luna",
          service_tier: "flex",
          instructions: canaries.prompt,
          reasoning: { effort: "low", mode: "standard", summary: "concise", context: "all_turns" },
          parallel_tool_calls: true,
          tool_choice: "auto",
          temperature: 1,
          top_p: 0.95,
          max_output_tokens: 32768,
          max_tool_calls: 16,
          top_logprobs: 0,
          text: { verbosity: "low", format: { type: "text" } },
          truncation: "disabled",
          background: false,
          prompt_cache_retention: "24h",
          created_at: 1796600000,
          completed_at: 1796600005,
          prompt_cache_options: { mode: "implicit", ttl: "30m" },
          prompt_cache_diagnostics: { type: "cache_hit" },
          output: [
            {
              type: "reasoning",
              id: "rs_maint",
              summary: [{ type: "summary_text", text: canaries.summary }],
              encrypted_content: canaries.encrypted,
            },
            {
              type: "message",
              id: "msg_maint",
              role: "assistant",
              status: "completed",
              content: [
                { type: "output_text", text: canaries.output, annotations: [] },
              ],
            },
          ],
          usage: {
            input_tokens: 10,
            output_tokens: 2,
            total_tokens: 12,
            input_tokens_details: { cached_tokens: 4, audio_tokens: 3 },
            output_tokens_details: { reasoning_tokens: 1, web_search_tokens: 2 },
            future_billable_tokens: 5,
          },
        },
        {
          headers: {
            "x-request-id": "550e8400-e29b-41d4-a716-446655440077",
            "cf-ray": "9876543210fedcba-NRT",
            "content-length": "512",
          },
        },
      );
    };
    await runMaintenance(context);

    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      if (++factCalls === 1) {
        return Response.json(
          {
            error: {
              code: "server_error",
              type: "gateway-temporary-fault",
              message: canaries.error,
            },
            usage: {
              input_tokens: 5,
              output_tokens: 1,
              total_tokens: 6,
              output_tokens_details: outputTokensDetails,
            },
          },
          { status: 503, headers: { "x-request-id": "req_FixtureFactError" } },
        );
      }
      return Response.json(
        {
          id: "resp_fact",
          object: "response",
          status: "completed",
          model: "gpt-6.5-preview-2027-01-01",
          service_tier: "default",
          reasoning: { effort: "none", summary: "auto" },
          max_output_tokens: 32768,
          prompt_cache_diagnostics: {
            type: "cache_miss",
            reason: "service_tier_changed",
            comparison_reusable_tokens: 8,
            cache_missed_tokens: 4,
          },
          output: [finish],
          usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
        },
        { headers: { "x-request-id": "req_FixtureFactDone" } },
      );
    };
    assert.deepEqual(await runFacts(), []);

    assert.deepEqual(
      sent.map((body) => body.reasoning?.effort),
      ["low", "none", "none"],
    );
    for (const body of sent.slice(1)) {
      assert.equal(body.model, "gpt-6.1-terra");
      assert.equal(body.temperature, 0.2);
      assert.equal(body.max_output_tokens, 32768);
    }
    const usage = () =>
      logs
        .flatMap(([line]) =>
          typeof line === "string" && line.startsWith("{")
            ? [JSON.parse(line)]
            : [],
        )
        .filter((entry) => entry.event === "provider.call");
    const usageLogs = usage();
    assert.deepEqual(
      usageLogs.map((entry) => ({
        kind: entry.kind,
        requested_service_tier: entry.requested_service_tier,
        service_tier: entry.service_tier,
        requested_reasoning_effort: entry.requested_reasoning_effort,
        reasoning_effort: entry.reasoning_effort,
      })),
      [
        {
          kind: "agent_loop",
          requested_service_tier: "flex",
          service_tier: "flex",
          requested_reasoning_effort: "low",
          reasoning_effort: "low",
        },
        {
          kind: "fact_extraction",
          requested_service_tier: "flex",
          service_tier: null,
          requested_reasoning_effort: "none",
          reasoning_effort: null,
        },
        {
          kind: "fact_extraction",
          requested_service_tier: "default",
          service_tier: "default",
          requested_reasoning_effort: "none",
          reasoning_effort: "none",
        },
      ],
    );
    assert.deepEqual(
      spans.map(({ name }) => name),
      Array(3).fill("memoia.model"),
    );
    for (const [index, { attributes }] of spans.entries()) {
      const body = sent[index];
      assert.ok(
        Object.keys(attributes).length <= 64,
        `span ${index} exceeded 64 attrs (${Object.keys(attributes).length})`,
      );
      for (const [key, expected] of Object.entries({
        provider: "openai",
        operation: "responses.create",
        transport: "openai_compatible",
        requested_model: body.model,
        requested_service_tier: body.service_tier,
        requested_reasoning_effort: body.reasoning?.effort,
        requested_reasoning_mode: body.reasoning?.mode,
        requested_max_output_tokens: body.max_output_tokens,
        input_item_count: Array.isArray(body.input)
          ? body.input.length
          : undefined,
        tool_count: body.tools?.length,
        store: body.store,
        has_previous_response_id: false,
        operation_id: "op-effort",
        project_id: "p",
        request_sent: true,
      })) {
        assert.equal(attributes[key], expected, `span ${index} ${key}`);
        assert.equal(usageLogs[index][key], expected, `log ${index} ${key}`);
      }
      assert.equal(
        usageLogs[index].provider_call_id,
        attributes.provider_call_id,
      );
      if (index > 0) {
        assert.equal(attributes.requested_temperature, 0.2);
        assert.equal(usageLogs[index].requested_temperature, 0.2);
      }
      assert.ok(!("upstream.request_id" in attributes));
      assert.ok(!("upstream.error.code" in attributes));
      assert.ok(!("upstream.error.type" in attributes));
      assert.ok(!("upstream.status" in attributes));
    }
    assert.equal(spans[0].attributes.request_number, 1);
    assert.equal(spans[0].attributes.http_status, 200);
    assert.equal(spans[0].attributes.outcome, "ok");
    assert.equal(spans[0].attributes.response_id, "resp_maint");
    assert.equal(
      spans[0].attributes.upstream_request_id,
      "550e8400-e29b-41d4-a716-446655440077",
    );
    assert.equal(spans[0].attributes.upstream_cf_ray, "9876543210fedcba-NRT");
    assert.equal(spans[0].attributes["usage.input_tokens_details.audio_tokens"], 3);
    assert.equal(spans[0].attributes["usage.output_tokens_details.web_search_tokens"], 2);
    assert.equal(spans[0].attributes["usage.future_billable_tokens"], 5);
    assert.equal(spans[0].attributes.non_reasoning_output_tokens, 1);
    assert.equal(spans[0].attributes.non_reasoning_output_tokens_source, "derived");
    assert.equal(spans[0].attributes["prompt_cache_diagnostics.type"], "cache_hit");
    assert.equal(spans[0].attributes.span_fields_omitted, true);
    assert.equal(usageLogs[0].span_fields_omitted, true);
    assert.ok(!("function_call_names" in spans[0].attributes));
    assert.deepEqual(usageLogs[0].function_call_names, []);
    assert.equal(usageLogs[0].output_text_bytes, Buffer.byteLength(canaries.output));
    assert.equal(usageLogs[0].reasoning_summary_count, 1);
    assert.equal(usageLogs[0].reasoning_summary_bytes, Buffer.byteLength(canaries.summary));
    assert.equal(usageLogs[0].reasoning_summary, "concise");
    assert.equal(usageLogs[0].reasoning_context, "all_turns");
    assert.equal(usageLogs[0].response_parallel_tool_calls, true);
    assert.equal(usageLogs[0].response_tool_choice, "auto");
    assert.equal(usageLogs[0].temperature, 1);
    assert.equal(usageLogs[0].top_p, 0.95);
    assert.equal(usageLogs[0].max_tool_calls, 16);
    assert.equal(usageLogs[0].top_logprobs, 0);
    assert.equal(usageLogs[0].text_verbosity, "low");
    assert.equal(usageLogs[0].text_format_type, "text");
    assert.equal(usageLogs[0].truncation, "disabled");
    assert.equal(usageLogs[0].background, false);
    assert.equal(usageLogs[0].prompt_cache_retention, "24h");
    assert.equal(usageLogs[0].created_at, 1796600000);
    assert.equal(usageLogs[0].completed_at, 1796600005);
    assert.equal(usageLogs[0].response_store, null);
    assert.equal(usageLogs[0].response_content_length, 512);
    assert.equal(usageLogs[0].response_body_bytes, null);
    assert.equal(usageLogs[0].request_body_bytes, Buffer.byteLength(JSON.stringify(sent[0])));
    assert.equal(usageLogs[0].timeout_kind, "sdk_client_timeout");
    assert.deepEqual(usageLogs[0].request_query, { "api-version": query["api-version"] });
    assert.equal(usageLogs[0].request_query_param_count, Object.keys(query).length);
    assert.equal(spans[0].attributes["request_query.api-version"], query["api-version"]);
    assert.deepEqual(usageLogs[0].prompt_cache_options, {
      mode: "implicit",
      ttl: "30m",
      has_comparison_response_id: false,
      comparison_response_id: null,
      extra: null,
    });
    assert.equal(spans[1].attributes.http_status, 503);
    assert.equal(spans[1].attributes.outcome, "http_error");
    assert.equal(spans[1].attributes.provider_error_code, "server_error");
    assert.equal(
      spans[1].attributes.provider_error_type,
      "gateway-temporary-fault",
    );
    assert.equal(
      spans[1].attributes.upstream_request_id,
      "req_FixtureFactError",
    );
    assert.deepEqual(spans[1].status, { code: "error" });
    assert.equal(spans[1].attributes.reasoning_tokens, 1);
    assert.equal(usageLogs[1].reasoning_tokens, 1);
    assert.equal(usageLogs[1].non_reasoning_output_tokens, 0);
    assert.equal(usageLogs[1].non_reasoning_output_tokens_source, "derived");
    assert.equal(usageLogs[1].timeout_kind, "client_budget_abort_signal");
    assert.equal(typeof usageLogs[1].timeout_ms, "number");
    assert.equal(spans[2].attributes.request_message_count, 1);
    assert.equal(spans[2].attributes.model, "gpt-6.5-preview-2027-01-01");
    assert.equal(usageLogs[2].model, "gpt-6.5-preview-2027-01-01");
    assert.equal(spans[2].attributes.response_id, "resp_fact");
    assert.equal(spans[2].attributes.tool_choice, "required");
    assert.equal(spans[2].attributes.response_status, "completed");
    assert.equal(spans[2].attributes.reported_max_output_tokens, 32768);
    assert.equal(
      spans[2].attributes.upstream_request_id,
      "req_FixtureFactDone",
    );
    assert.equal(spans[2].attributes.function_call_names, "finish_facts");
    assert.deepEqual(usageLogs[2].function_call_names, ["finish_facts"]);
    assert.deepEqual(usageLogs[2].requested_include, [
      "reasoning.encrypted_content",
    ]);
    assert.deepEqual(usageLogs[2].tool_names, [
      "read_messages",
      "stage_facts",
      "check_facts",
      "finish_facts",
    ]);
    assert.equal(usageLogs[2].requested_parallel_tool_calls, false);
    assert.equal(usageLogs[2].requested_stream, false);
    const finishTool = sent[2].tools?.find((tool) => tool.type === "function" && tool.name === "finish_facts");
    assert.ok(finishTool?.type === "function");
    assert.match(finishTool.description ?? "", /\{"candidate": <MessageExtraction>\}/);
    assert.match(finishTool.description ?? "", /\{"candidate": null\}/);
    assert.equal(finishTool.strict, true);
    assert.deepEqual(finishTool.parameters, {
      type: "object", additionalProperties: false, $defs: extractionSchema.$defs,
      required: ["candidate"],
      properties: { candidate: { anyOf: [{
        type: "object", additionalProperties: false,
        properties: extractionSchema.properties, required: extractionSchema.required,
      }, { type: "null" }] } },
    });
    assert.deepEqual(usageLogs[2].prompt_cache_diagnostics, {
      type: "cache_miss",
      reason: "service_tier_changed",
      comparison_reusable_tokens: 8,
      cache_missed_tokens: 4,
      extra: null,
    });
    assert.equal(
      spans[2].attributes["prompt_cache_diagnostics.type"],
      "cache_miss",
    );
    assert.equal(
      spans[2].attributes["prompt_cache_diagnostics.reason"],
      "service_tier_changed",
    );
    assert.equal(usageLogs[2].reasoning_tokens, null);
    assert.equal(usageLogs[2].non_reasoning_output_tokens, null);
    assert.ok(!("reasoning_tokens" in spans[2].attributes));
    assert.ok(!("non_reasoning_output_tokens" in spans[2].attributes));
    const usageEvents = calls
      .filter((c) => c.sql.includes("INSERT INTO memoia.usage_events"))
      .map((c) => JSON.parse(String(c.values[3])));
    assert.equal(usageEvents.length, 3);
    assert.ok(
      usageEvents.every(
        (event) =>
          !("reasoning_effort" in event) &&
          !("requested_reasoning_effort" in event),
      ),
    );

    let incompleteReason = "max_output_tokens";
    globalThis.fetch = async () => {
      factCalls++;
      return Response.json({
        id: "resp_fact_incomplete",
        object: "response",
        status: "incomplete",
        incomplete_details: { reason: incompleteReason },
        model: "gpt-6.1-terra",
        output: [
          { ...finish, name: "future_custom_tool", arguments: canaries.arguments },
          {
            type: "message",
            id: "msg_refusal",
            role: "assistant",
            status: "incomplete",
            content: [{ type: "refusal", refusal: canaries.refusal }],
          },
          {
            type: "web_search_call",
            id: "ws_1",
            status: "completed",
            action: { type: "search", query: canaries.searchQuery },
          },
          {
            type: "reasoning",
            id: "rs_fixture",
            encrypted_content: canaries.encrypted,
            summary: [{ type: "summary_text", text: canaries.summary }],
          },
          { type: "future_item", id: canaries.messageId },
        ],
        usage: {
          input_tokens: 7,
          output_tokens: 3,
          total_tokens: 10,
          output_tokens_details: outputTokensDetails,
          input_tokens_details: {
            cached_tokens: 2,
            cache_write_tokens: 3,
            cache_write_tokens_details: {
              ttl_30m_tokens: 1,
              ttl_12h_tokens: 2,
              ttl_24h_tokens: 4,
            },
          },
        },
      });
    };
    await assert.rejects(runFacts(), (error: unknown) => {
      assert.deepEqual(
        calls.filter(({ sql }) => sql.includes("INSERT INTO memoia.usage_counters"))
          .at(-1)?.values.slice(1, 3),
        [["llm_input_tokens", "llm_output_tokens"], [7, 3]],
      );
      assert.match(String(error), /output limit/);
      assert.equal((error as { code: string }).code, "fact_output_limit");
      assert.equal((error as { retryable: boolean }).retryable, true);
      return true;
    });
    assert.equal(factCalls, 3);
    assert.equal(spans.length, 4);
    assert.deepEqual(spans[3].status, { code: "error" });
    const incomplete = usage()[3];
    for (const [key, expected] of Object.entries({
      http_status: 200,
      outcome: "incomplete",
      response_id: "resp_fact_incomplete",
      response_status: "incomplete",
      incomplete_reason: "max_output_tokens",
      reasoning_tokens: 1,
      non_reasoning_output_tokens: 2,
      non_reasoning_output_tokens_source: "derived",
      function_call_count: 1,
      function_arguments_bytes: Buffer.byteLength(canaries.arguments),
      message_item_count: 1,
      refusal_count: 1,
      refusal_bytes: Buffer.byteLength(canaries.refusal),
      native_action_count: 1,
      reasoning_item_count: 1,
      reasoning_encrypted_bytes: Buffer.byteLength(canaries.encrypted),
      other_output_item_count: 1,
      cached_tokens: 2,
      cache_write_tokens: 3,
      cache_write_30m_tokens: 1,
      cache_write_12h_tokens: 2,
    })) {
      assert.equal(incomplete[key], expected, `log ${key}`);
      if (key in spans[3].attributes) {
        assert.equal(spans[3].attributes[key], expected, `span ${key}`);
      }
    }
    assert.equal(
      spans[3].attributes[
        "usage.input_tokens_details.cache_write_tokens_details.ttl_24h_tokens"
      ],
      4,
    );
    assert.deepEqual(incomplete.native_action_types, { web_search_call: 1 });
    assert.deepEqual(incomplete.output_item_types, {
      function_call: 1,
      message: 1,
      web_search_call: 1,
      reasoning: 1,
      future_item: 1,
    });
    assert.deepEqual(incomplete.output_item_statuses, {
      completed: 2,
      incomplete: 1,
    });
    assert.deepEqual(incomplete.function_call_names, ["future_custom_tool"]);
    incompleteReason = "content_filter";
    await assert.rejects(runFacts(), { code: "invalid_model_output", retryable: true });
    const observed = JSON.stringify({ logs, spans });
    for (const [key, value] of Object.entries(query))
      if (key !== "api-version") assert.ok(!observed.includes(value), key);
    for (const value of Object.values(canaries))
      assert.ok(!observed.includes(value), value);
    const prompt = sent[0].instructions;
    assert.ok(prompt && prompt.length > 100);
    const promptLine = prompt.split("\n").find((line) => line.length > 30);
    assert.ok(promptLine);
    assert.ok(!observed.includes(promptLine.slice(0, 30)));
  } finally {
    globalThis.fetch = oldFetch;
    await db.close();
  }
});

test("Fact flush stops at an output-limited append and recovers the same overlapping range", async (t) => {
  const db = new Database("postgresql://unused:unused@127.0.0.1:1/unused");
  t.after(() => db.close());
  const logs: Array<Record<string, unknown>> = [];
  t.mock.method(console, "info", (value: unknown) => { logs.push(JSON.parse(String(value))); });
  const scope = { userId: crypto.randomUUID(), projectId: "p" };
  const id = crypto.randomUUID(), appendId = crypto.randomUUID(), laterId = crypto.randomUUID(), owner = crypto.randomUUID();
  const operation = {
    id, kind: "fact_flush", user_id: scope.userId, project_id: scope.projectId,
    request: { append_operation_ids: [appendId, laterId].sort(), input_revision: "0" },
  };
  const messages = [{
    message_id: "msg_stoploss", role: "user", content: "My trip is on Friday.",
    occurred_at: "2026-12-07T00:00:00Z",
  }];
  const draft = { messages: [{ message_id: messages[0].message_id, facts: [] }] };
  const request = { messages, fact_draft: { input_revision: "0", draft, evidenceIds: [] } };
  const inputExpires = new Date(Date.now() + 86_400_000);
  const append = {
    id: appendId, fact_flush_id: id, status: "processing", error: null as { code: string; retryable: boolean } | null,
    attempts: 0, generation: 0, available_at: null as Date | null, input_expires_at: inputExpires,
    request: request as { messages: typeof messages; fact_draft?: typeof request.fact_draft; fact_prepared?: unknown },
  };
  const laterMessage = { ...messages[0], message_id: "msg_later", content: "I return on Monday." };
  const later = { ...append, id: laterId, request: { messages: [...messages, laterMessage] } as typeof append.request };
  const appends = [append, later];
  const task = {
    id, status: "pending", run_attempts: 0, lease_id: null as string | null,
    started_at: new Date(), lease_expires_at: new Date(Date.now() + 180_000),
    last_failure: null as { resultCode: string; retryable: boolean } | null,
    next_run_at: new Date(), last_dispatch_attempt_at: null,
  };
  const counters: unknown[][] = [];
  const queued: unknown[] = [];
  const rangeChecks: { id: string; status: string; input_revision: string; remaining_ms: number | null }[][] = [];
  const traceCalls: { sql: string; values: unknown[] }[] = [];
  const queryErrors: unknown[] = [];
  const sourceFor = (sourceId: string) => sourceId === appendId
    ? { traceId: "1".repeat(32), spanId: "2".repeat(16) }
    : { traceId: "3".repeat(32), spanId: "4".repeat(16) };
  const traceReadSql = `SELECT t.task_id,t.generation,t.source_ref,t.trace_id,t.parent_span_id,t.trace_flags
       FROM "memoia"."task_trace_sources" t JOIN (
         SELECT DISTINCT task_id,generation COLLATE "C" AS generation
         FROM jsonb_to_recordset($1::jsonb) AS r(task_id uuid,generation text)
       ) k USING (task_id,generation)`;
  const traceWriteSql = `WITH inserted AS (
       INSERT INTO "memoia"."task_trace_sources"
         (task_id,generation,source_ref,trace_id,parent_span_id,trace_flags)
       SELECT task_id,generation,source_ref,trace_id,parent_span_id,trace_flags
       FROM jsonb_to_recordset($1::jsonb) AS r(task_id uuid,generation text,
         source_ref text,trace_id text,parent_span_id text,trace_flags text)
       ORDER BY task_id,generation COLLATE "C",source_ref COLLATE "C",
         trace_id COLLATE "C",parent_span_id COLLATE "C",trace_flags
       ON CONFLICT DO NOTHING RETURNING 1
       ) SELECT count(*)::int AS added FROM inserted`;
  const queryImpl: Database["query"] = async (sql, values = []) => {
    let rows: unknown[] = [];
    let rowCount = 1;
    if (sql.startsWith("SELECT request FROM")) rows = [operation];
    else if (sql.includes("SET status='running'")) {
      assert.equal(values[0], id);
      if (values[3] && (values[3] as string[]).includes(task.status)) {
        task.lease_id = owner;
        task.status = "running";
        task.run_attempts++;
        rows = [task];
      }
    } else if (sql.startsWith("SELECT a.id,a.status,coalesce(f.request->>'input_revision','0') AS input_revision,")) {
      assert.equal(sql, `SELECT a.id,a.status,coalesce(f.request->>'input_revision','0') AS input_revision,
              extract(epoch FROM (a.input_expires_at-clock_timestamp()))*1000 AS remaining_ms
         FROM memoia.queue_tasks t
         JOIN memoia.memory_operations f ON f.id=t.id
         LEFT JOIN memoia.memory_operations a ON a.fact_flush_id=t.id
        WHERE t.id=$1 AND t.lease_id=$2
        ORDER BY a.id`);
      assert.deepEqual(values, [id, owner]);
      if (task.id === values[0] && task.lease_id === values[1] && operation.id === task.id) {
        const members = appends.filter((item) => item.fact_flush_id === task.id)
          .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
          .map((item) => ({ id: item.id, status: item.status,
            input_revision: operation.request.input_revision ?? "0",
            remaining_ms: item.input_expires_at ? item.input_expires_at.getTime() - Date.now() : null }));
        rows = members.length ? members : [{ id: null, status: null,
          input_revision: operation.request.input_revision ?? "0", remaining_ms: null }];
        rangeChecks.push(members);
      }
      rowCount = rows.length;
    } else if (sql.includes("SELECT a.id FROM")) rows = appends.map(({ id }) => ({ id }));
    else if (sql.startsWith("WITH append AS")) {
      const current = appends.find(({ id }) => id === values[1])!;
      // Simulate pendingInputs assigning a shared message to the first active append.
      const earlierIds = new Set(appends.slice(0, appends.indexOf(current))
        .filter((item) => item.status === "processing").flatMap((item) => item.request.messages.map((message) => message.message_id)));
      rows = [{ attempts: current.attempts, generation: current.generation, input_revision: operation.request.input_revision,
        reviewed: null, draft: current.request.fact_draft,
        messages: current.request.messages.filter((message) => !earlierIds.has(message.message_id)) }];
    }
    else if (sql.startsWith("SELECT profile_config")) rows = [{ profile_config: null }];
    else if (sql.includes("INSERT INTO memoia.usage_counters")) counters.push(values.slice(1, 3));
    else if (sql.includes("INSERT INTO memoia.usage_events") || sql.includes("UPDATE memoia.billings")) {}
    else if (sql.includes("UPDATE memoia.memory_operations o SET attempts=$6")) {
      const current = appends.find(({ id }) => id === values[3])!;
      assert.deepEqual(values.slice(5, 8), [1, false, null]);
      assert.equal(values[9], true);
      assert.equal(values[10], null, "an output-limited response has no new vectors");
      assert.match(sql, /WHEN \$10 THEN o\.request/);
      assert.match(sql, /input_expires_at=CASE WHEN \$10 THEN o\.input_expires_at END/);
      current.status = values[6] ? "processing" : "failed";
      current.attempts = Number(values[5]);
      current.error = JSON.parse(String(values[8]));
    } else if (sql.includes("SET request=jsonb_set")) {
      assert.equal(values[3], appendId);
      assert.equal(values[7], append.generation);
      if (values[5] === "fact_prepared") append.request.fact_prepared = JSON.parse(String(values[6]));
    } else if (sql.startsWith("UPDATE memoia.queue_tasks SET updated_at")) {
      assert.deepEqual(values, [id, owner]);
    } else if (sql.includes("SELECT a.id,a.blob_id,a.status")) {
      rows = appends.map((item) => ({ ...item, expired: false, ready: Boolean(item.request.fact_prepared) }));
    } else if (sql.includes("SET\n      status=CASE WHEN $8 THEN 'manual'")) {
      assert.deepEqual(values.slice(0, 8), [id, owner, "fact_output_limit", true, null, [5, 15, 60], null, true]);
      task.last_failure = { resultCode: String(values[2]), retryable: Boolean(values[3]) };
      task.status = values[7] ? "manual" : "retry_wait";
      task.lease_id = null;
      rows = [task];
    } else if (sql.startsWith("SELECT id,blob_id,kind")) rows = [operation];
    else if (sql.startsWith("SELECT t.id,") && sql.includes('"queue_tasks"')) rows = [task];
    else if (sql.includes("SELECT bool_or(input_expires_at")) {
      assert.deepEqual(values, [id]);
      rows = [{ expired: !append.input_expires_at, rejected: append.error?.retryable !== true }];
    } else if (sql.includes("SET status='processing',generation=")) {
      assert.deepEqual(values, [id]);
      for (const item of appends) {
        item.status = "processing";
        item.attempts = 0;
        item.error = null;
        item.generation++;
      }
      rowCount = appends.length;
      rows = appends.map((item) => ({ id: item.id, generation: item.generation, input_count: item.request.messages.length }));
    } else if (sql.includes("SET request=request-'fact_draft'")) {
      // The simulated input is still unprocessed, so the draft is usable on recovery.
      rowCount = 0;
    } else if (sql.includes("SET status='pending',finished_at=NULL")) {
      assert.deepEqual(values, [id]);
      traceCalls.push({ sql: "recover", values: [...values] });
      task.status = "pending";
      task.last_failure = null;
      rows = [task];
    } else if (sql === "SAVEPOINT memoia_trace_batch" || sql === "RELEASE SAVEPOINT memoia_trace_batch" ||
      sql === "ROLLBACK TO SAVEPOINT memoia_trace_batch") {
      traceCalls.push({ sql, values: [...values] });
    } else if (sql === traceReadSql) {
      traceCalls.push({ sql: "read", values: [...values] });
      rows = appends.map((item) => ({ task_id: item.id, generation: "origin:0", source_ref: item.id,
        trace_id: sourceFor(item.id).traceId, parent_span_id: sourceFor(item.id).spanId, trace_flags: "01" }));
      rowCount = rows.length;
    } else if (sql === traceWriteSql) {
      traceCalls.push({ sql: "write", values: [...values] });
      rows = [{ added: appends.length }];
    } else if (sql.includes("SET status='queued',dispatch_attempts=")) {
      assert.deepEqual(values, [id, null]);
      task.status = "queued";
      rows = [task];
    } else if (sql.includes("AS task_input_expired")) {
      rows = [{ ...operation, task_status: task.status, task_last_failure: task.last_failure, task_input_expired: false }];
    } else assert.fail(`Unexpected SQL: ${sql}`);
    return { rows: rows as never, rowCount, command: "", oid: 0, fields: [] };
  };
  const query: Database["query"] = async (sql, values = []) => {
    try { return await queryImpl(sql, values); }
    catch (error) { queryErrors.push(error); throw error; }
  };
  db.query = query;
  const traceReads: unknown[][] = [];
  db.queryTrace = async (sql, values = []) => {
    try {
      assert.ok(sql.startsWith("SELECT o.request->'append_operation_ids' AS manifest, inputs.expected, inputs.total, inputs.accounted,"));
      assert.ok(sql.includes("WHERE o.id=$1 AND o.user_id=$2 AND o.project_id=$3 AND o.kind='fact_flush'"));
      traceReads.push([...values]);
      const expected = appends.map((item) => `${item.id}:${item.generation}`);
      const rows = appends.map((item) => ({ manifest: operation.request.append_operation_ids,
        expected, total: appends.length, accounted: appends.length, revision: operation.request.input_revision,
        source_ref: `${item.id}:${item.generation}`, trace_id: sourceFor(item.id).traceId, parent_span_id: sourceFor(item.id).spanId, trace_flags: "01" }));
      return { rows: rows as never, rowCount: rows.length, command: "", oid: 0, fields: [] };
    } catch (error) { queryErrors.push(error); throw error; }
  };
  db.transaction = async (work) => work({ query });
  const inputs: string[] = [];
  const runtime = {
    db,
    env: { OPENAI_API_KEY: "fixture-only", MAINTENANCE_ENABLED: "true" },
    deadline: Infinity,
    maintenanceWakeup: { send: async (message: unknown) => { queued.push(message); } },
    modelFetch: (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const input = JSON.stringify(body.input);
      inputs.push(input);
      if (inputs.length === 2 && task.run_attempts === 2) {
        return Response.json({ id: "resp_recovered", status: "completed",
          output: [{ type: "function_call", id: "fc_recovered", call_id: "call_recovered", status: "completed",
            name: "finish_facts", arguments: JSON.stringify({ candidate: null }) }],
          usage: { input_tokens: 21, output_tokens: 4, total_tokens: 25 } });
      }
      return Response.json({
        id: "resp_truncated", status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
        output: [], usage: { input_tokens: 21, output_tokens: 32_768, total_tokens: 32_789 },
      });
    }) as typeof fetch,
  };
  const wakeup = { kind: "fact_flush", operation_id: id, user_id: scope.userId, project_id: scope.projectId } as const;
  await consumeFactFlush(runtime, wakeup);
  assert.equal(traceReads.length, 1);
  assert.equal(append.status, "failed");
  assert.equal(append.available_at, null);
  assert.deepEqual(append.error, { code: "fact_output_limit", retryable: true });
  assert.ok(append.request === request);
  assert.equal(append.input_expires_at, inputExpires);
  assert.equal(later.status, "processing");
  assert.equal(task.status, "manual");
  await consumeFactFlush(runtime, wakeup);
  assert.equal(traceReads.length, 1);
  assert.equal(inputs.length, 1);
  assert.ok(inputs[0].includes("msg_stoploss") && !inputs[0].includes("msg_later"));
  assert.deepEqual(counters, [[["llm_input_tokens", "llm_output_tokens"], [21, 32_768]]]);
  const recovered = await retryFactFlush(runtime, scope, id);
  assert.equal(recovered.operation_id, id);
  assert.equal(recovered.status, "processing");
  assert.deepEqual(queued, [wakeup]);
  assert.deepEqual(queryErrors, []);
  assert.deepEqual(traceCalls.map(({ sql }) => sql), ["recover", "SAVEPOINT memoia_trace_batch", "read", "write", "RELEASE SAVEPOINT memoia_trace_batch"]);
  assert.deepEqual(traceCalls[0].values, [id]);
  assert.deepEqual(traceCalls[1].values, []);
  assert.deepEqual(traceCalls[4].values, []);
  assert.deepEqual(JSON.parse(String(traceCalls[2].values[0])), appends.map((item) => ({ task_id: item.id, generation: "origin:0" })));
  assert.equal(traceCalls[2].values.length, 1);
  assert.deepEqual(JSON.parse(String(traceCalls[3].values[0])), appends.map((item) => ({
    task_id: id, generation: "fact:0", source_ref: `${item.id}:1`, trace_id: sourceFor(item.id).traceId, parent_span_id: sourceFor(item.id).spanId, trace_flags: "01",
  })));
  assert.equal(traceCalls[3].values.length, 1);
  assert.equal(append.request.fact_draft?.draft, draft);
  await consumeFactFlush(runtime, wakeup);
  assert.equal(inputs.length, 3);
  assert.equal(inputs[1], inputs[0]);
  assert.ok(inputs[2].includes("msg_later") && !inputs[2].includes("msg_stoploss"));
  assert.ok(append.request.fact_prepared);
  assert.equal(later.error?.code, "fact_output_limit");
  assert.deepEqual(queryErrors, []);
  assert.deepEqual(traceReads, [[id, scope.userId, scope.projectId], [id, scope.userId, scope.projectId]]);
  const restored = logs.filter((entry) => entry.event === "task_trace_restored");
  assert.equal(restored.length, 2);
  for (const [index, entry] of restored.entries()) {
    assert.equal(entry.source_status, "complete");
    assert.equal(entry.link_count, 2);
    assert.equal(entry.snapshot_generation, "fact:0");
    assert.equal(entry.snapshot_ref_count, 2);
    assert.deepEqual(entry.snapshot_refs, appends.map((item) => `${item.id}:${index}`));
  }
  assert.equal(rangeChecks.length, 3);
  for (const check of rangeChecks) {
    assert.deepEqual(check.map(({ id }) => id), operation.request.append_operation_ids);
    assert.ok(check.every((member) => member.status === "processing" &&
      member.input_revision === operation.request.input_revision && member.remaining_ms !== null && member.remaining_ms > 0));
  }
});

test("HTTP 200 invalid JSON produces both span and observation log without changing maintenance metering", async (t) => {
  const { db, calls } = usageDatabase();
  const { spans, tracing } = captureSpans();
  const logs: Array<Record<string, unknown>> = [];
  t.mock.method(console, "error", (raw: unknown) => {
    logs.push(JSON.parse(String(raw)));
  });
  const runtime = {
    db,
    env: { OPENAI_API_KEY: "local-only" },
    deadline: Date.now() + 60_000,
    operationId: "op-bad-json",
    tracing,
  };
  const scope = { userId: crypto.randomUUID(), projectId: "p-json" };
  const context = new MaintenanceContext(
    runtime,
    {
      ...scope,
      id: "op-bad-json",
      owner: crypto.randomUUID(),
      blobIds: [],
      changes: [],
    },
    async () => {},
  );
  context.config = {
    llm_model: "gpt-6-luna",
    reasoning_effort: "high",
    language: "en",
    embedding_provider: "openai",
    embedding_model: "text-embedding-3-large",
    embedding_dim: 1536,
    embedding_batch_size: 64,
    embedding_max_token_size: 8192,
    enable_event_embedding: false,
    profile_topics: [],
    event_tag_definitions: [],
    source_max_input_tokens: 16384,
    source_context_window_tokens: 131072,
    source_output_reserve_tokens: 32768,
  };
  context.readChanges = async () => ({
    items: [],
    next_cursor: null,
    remaining_review: context.remaining(),
  });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response("{invalid-json-private-body", {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-request-id": "gw-json-550e8400-e29b-41d4-a716-446655440088",
      },
    });
  try {
    await assert.rejects(runMaintenance(context), SyntaxError);
    assert.equal(
      calls.filter((c) => c.sql.includes("INSERT INTO memoia.usage_")).length,
      0,
      "maintenance recordUsage trigger stays unchanged for non-APIError SyntaxError",
    );
    assert.equal(spans.length, 1);
    assert.equal(spans[0].attributes.http_status, 200);
    assert.equal(spans[0].attributes.request_sent, true);
    assert.equal(spans[0].attributes.outcome, "parse_error");
    assert.equal(
      spans[0].attributes.upstream_request_id,
      "gw-json-550e8400-e29b-41d4-a716-446655440088",
    );
    assert.deepEqual(spans[0].status, { code: "error" });
    const maintLogs = logs.filter((l) => l.event === "provider.call");
    assert.equal(maintLogs.length, 1);
    assert.equal(
      maintLogs[0].provider_call_id,
      spans[0].attributes.provider_call_id,
    );
    assert.equal(maintLogs[0].http_status, 200);
    assert.equal(maintLogs[0].outcome, "parse_error");
    assert.equal(maintLogs[0].usage_known, false);

    // Fact path also emits both Span and log on HTTP 200 invalid JSON.
    await assert.rejects(
      runFactAgent(
        runtime,
        scope,
        [
          {
            message_id: "m1",
            role: "user",
            content: "hello",
            occurred_at: "2026-12-07T00:00:00Z",
          },
        ],
        new SliceBudget(
          Date.now(),
          undefined,
          undefined,
          undefined,
          undefined,
          true,
        ),
        null,
        async () => {},
      ),
      SyntaxError,
    );
    assert.equal(spans.length, 2);
    assert.equal(spans[1].attributes.http_status, 200);
    assert.equal(spans[1].attributes.outcome, "parse_error");
    const allUsageLogs = logs.filter((l) => l.event === "provider.call");
    assert.equal(allUsageLogs.length, 2);
    assert.equal(
      allUsageLogs[1].provider_call_id,
      spans[1].attributes.provider_call_id,
    );
    assert.notEqual(
      allUsageLogs[0].provider_call_id,
      allUsageLogs[1].provider_call_id,
    );
    assert.ok(!JSON.stringify({ logs, spans }).includes("private-body"));
  } finally {
    globalThis.fetch = oldFetch;
    await db.close();
  }
});

const factTemperatureCases = [
  { name: "medium omits the default temperature", profile: "fact_reasoning_effort: medium", effort: "medium" },
  ...["minimal", "low", "medium", "high", "xhigh"].map((effort) => ({
    name: `${effort} omits an explicitly configured temperature`,
    profile: `fact_reasoning_effort: ${effort}\nfact_temperature: 0.6`,
    effort,
  })),
  { name: "zero is sent unchanged", profile: "fact_temperature: 0", effort: "none", temperature: 0 },
  {
    name: "YAML null omits the temperature",
    profile: "fact_reasoning_effort: none\nfact_temperature: null",
    effort: "none",
  },
  {
    name: "none sends the configured temperature",
    profile: "fact_reasoning_effort: none\nfact_temperature: 0.6",
    effort: "none",
    temperature: 0.6,
  },
  { name: "the upper endpoint is sent unchanged", profile: "fact_temperature: 2", effort: "none", temperature: 2 },
];

for (const { name, profile, effort, temperature } of factTemperatureCases) {
  test(`Fact Responses request: ${name}`, async (t) => {
    const { db } = usageDatabase(profile);
    t.after(() => db.close());
    t.mock.method(console, "info", () => {});
    const sent: OpenAI.Responses.ResponseCreateParams[] = [];
    t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({
        id: "resp_fact_temperature",
        object: "response",
        status: "completed",
        model: "gpt-6.1-terra",
        service_tier: "flex",
        output: [{
          id: "fc_fact_temperature",
          call_id: "call_fact_temperature",
          type: "function_call",
          status: "completed",
          name: "finish_facts",
          arguments: JSON.stringify({ candidate: { messages: [{ message_id: "m1", facts: [] }] } }),
        }],
        usage: { input_tokens: 6, output_tokens: 4, total_tokens: 10 },
      });
    });
    const result = await runFactAgent(
      {
        db,
        env: { OPENAI_API_KEY: "local-only", OPENAI_BASE_URL: "https://model.invalid/v1" },
        deadline: Date.now() + 60_000,
      },
      { userId: crypto.randomUUID(), projectId: "p" },
      [{ message_id: "m1", role: "user", content: "hello", occurred_at: "2026-12-07T00:00:00Z" }],
      new SliceBudget(Date.now(), undefined, undefined, undefined, undefined, true),
      null,
      async () => {},
    );
    assert.deepEqual(result, []);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].reasoning?.effort, effort);
    assert.equal(Object.hasOwn(sent[0], "temperature"), temperature !== undefined);
    assert.equal(sent[0].temperature, temperature);
  });
}

test("Fact and maintenance entrypoints preserve per-user metering when logger and tracer throw", async (t) => {
  const { db, calls } = usageDatabase(JSON.stringify({ fact_reasoning_effort: "none", fact_temperature: 0.2 }));
  const brokenTracing = {
    enterSpan<T>(_name: string, work: (span: unknown) => T): T {
      return work({
        setAttributes() {
          throw new Error("tracer attr boom");
        },
        setAttribute() {
          throw new Error("tracer attr boom");
        },
        setStatus() {
          throw new Error("tracer status boom");
        },
      });
    },
  } as unknown as Tracing;
  t.mock.method(console, "info", () => {
    throw new Error("logger boom");
  });
  const scope = { userId: crypto.randomUUID(), projectId: "p-iso" };
  const runtime = {
    db,
    env: { OPENAI_API_KEY: "local-only" },
    deadline: Date.now() + 60_000,
    operationId: "op-iso",
    tracing: brokenTracing,
  };
  const context = new MaintenanceContext(
    runtime,
    {
      ...scope,
      id: "op-iso",
      owner: crypto.randomUUID(),
      blobIds: [],
      changes: [],
    },
    async () => {},
  );
  context.config = {
    llm_model: "gpt-6-luna",
    reasoning_effort: "high",
    language: "en",
    embedding_provider: "openai",
    embedding_model: "text-embedding-3-large",
    embedding_dim: 1536,
    embedding_batch_size: 64,
    embedding_max_token_size: 8192,
    enable_event_embedding: false,
    profile_topics: [],
    event_tag_definitions: [],
    source_max_input_tokens: 16384,
    source_context_window_tokens: 131072,
    source_output_reserve_tokens: 32768,
  };
  context.readChanges = async () => ({
    items: [],
    next_cursor: null,
    remaining_review: context.remaining(),
  });
  const oldFetch = globalThis.fetch;
  let fetchCount = 0;
  try {
    globalThis.fetch = async () => {
      fetchCount++;
      return Response.json({
        id: "resp_iso_maint",
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        prompt_cache_diagnostics: { type: "cache_hit" },
        output: [
          {
            type: "message",
            id: "msg_iso",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "ok", annotations: [] }],
          },
        ],
        usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
      });
    };
    await runMaintenance(context);

    globalThis.fetch = async (_input, init) => {
      fetchCount++;
      const reqBody = JSON.parse(String(init?.body));
      assert.equal(reqBody.temperature, 0.2);
      return Response.json({
        id: "resp_iso_fact",
        object: "response",
        status: "completed",
        model: "gpt-6.1-terra",
        service_tier: "flex",
        output: [
          {
            id: "fc_iso",
            call_id: "call_iso",
            type: "function_call",
            status: "completed",
            name: "finish_facts",
            arguments: JSON.stringify({
              candidate: { messages: [{ message_id: "m1", facts: [] }] },
            }),
          },
        ],
        usage: { input_tokens: 6, output_tokens: 4, total_tokens: 10 },
      });
    };
    assert.deepEqual(
      await runFactAgent(
        runtime,
        scope,
        [
          {
            message_id: "m1",
            role: "user",
            content: "hello",
            occurred_at: "2026-12-07T00:00:00Z",
          },
        ],
        new SliceBudget(
          Date.now(),
          undefined,
          undefined,
          undefined,
          undefined,
          true,
        ),
        null,
        async () => {},
      ),
      [],
    );
    assert.equal(fetchCount, 2);
    const userEvents = calls.filter((c) =>
      c.sql.includes("INSERT INTO memoia.usage_events"),
    );
    assert.equal(userEvents.length, 2);
    assert.ok(userEvents.every((c) => c.values[1] === scope.userId));
    assert.equal(
      calls.filter((c) => c.sql.includes("INSERT INTO memoia.usage_counters"))
        .length,
      2,
    );
    assert.equal(
      calls.filter((c) => c.sql.includes("UPDATE memoia.billings")).length,
      2,
    );
  } finally {
    globalThis.fetch = oldFetch;
    await db.close();
  }
});
