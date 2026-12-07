import { test } from "node:test";
import assert from "node:assert/strict";
import { SliceBudget } from "@jianify/legato";
import { Database } from "../src/db";
import { runFactAgent } from "../src/fact-agent";
import { MaintenanceContext } from "../src/maintenance";
import { runMaintenance } from "../src/maintenance-agent";

test("maintenance counts top-level numeric usage from actual SDK error responses", async () => {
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
    oldInfo = console.info;
  const logs: string[] = [];
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return Response.json(
      {
        error: { message: "sensitive-response", code: "upstream_error" },
        usage: { input_tokens: 17, output_tokens: 3, total_tokens: 20 },
      },
      { status: 503 },
    );
  };
  console.info = (value?: unknown) => {
    logs.push(String(value));
  };
  try {
    await assert.rejects(
      runMaintenance(context),
      (error: any) => error.code === "model_unavailable",
    );
    assert.equal(requests, 4);
    const counters = calls
      .filter((c) => c.sql.includes("INSERT INTO memoia.usage_counters"))
      .map((c) => [c.values[1], c.values[2]]);
    assert.deepEqual(
      counters,
      Array.from({ length: requests }, () => [
        ["llm_input_tokens", "llm_output_tokens"],
        [17, 3],
      ]),
    );
    assert.equal(
      calls.filter((c) => c.sql.includes("UPDATE memoia.billings")).length,
      requests,
    );
    const metered = calls.filter((c) =>
      c.sql.includes("INSERT INTO memoia.usage_events"),
    );
    assert.equal(metered.length, requests);
    assert.ok(metered.every((c) => c.values[1] === context.claim.userId));
    assert.ok(
      metered.every((c) => JSON.parse(String(c.values[3])).input_tokens === 17),
    );
    const recorded = logs
      .map((s) => JSON.parse(s))
      .filter((v) => v.event === "model_usage");
    assert.equal(recorded.length, requests);
    assert.ok(recorded.every((v) => v.total_tokens === 20));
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
    console.info = oldInfo;
    await db.close();
  }
});

test("malformed maintenance usage stops before tools, fallback or commit", async () => {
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

test("model_usage logs requested and echoed reasoning effort for fact and maintenance requests", async () => {
  const db = new Database("postgresql://unused:unused@127.0.0.1:1/unused");
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query: Database["query"] = async (sql, values = []) => {
    calls.push({ sql, values });
    return {
      rows: (sql.startsWith("SELECT profile_config")
        ? [{ profile_config: null }]
        : []) as never,
      rowCount: 1,
      command: "",
      oid: 0,
      fields: [],
    };
  };
  db.query = query;
  db.transaction = async (fn) => fn({ query });
  const runtime = {
    db,
    env: { OPENAI_API_KEY: "local-only" },
    deadline: Date.now() + 60000,
    operationId: "op-effort",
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
  const oldInfo = console.info;
  const logs: string[] = [];
  const sentEfforts: unknown[] = [];
  console.info = (value?: unknown) => {
    logs.push(String(value));
  };
  let factCalls = 0;
  try {
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      sentEfforts.push(body.reasoning?.effort ?? null);
      return Response.json({
        id: "resp_maint",
        object: "response",
        status: "completed",
        model: "gpt-6-luna",
        service_tier: "flex",
        reasoning: { effort: "low", summary: "private-maint-summary" },
        output: [
          {
            type: "message",
            id: "msg_maint",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Done", annotations: [] }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      });
    };
    await runMaintenance(context);

    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      sentEfforts.push(body.reasoning?.effort ?? null);
      if (++factCalls === 1) {
        return Response.json(
          {
            error: { code: "server_error", message: "private-error-text" },
            usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
          },
          { status: 503 },
        );
      }
      return Response.json({
        id: "resp_fact",
        object: "response",
        status: "completed",
        model: "gpt-6.1-terra",
        service_tier: "default",
        reasoning: { effort: "medium", summary: "private-fact-summary" },
        output: [
          {
            id: "fc_fact",
            call_id: "call_fact",
            type: "function_call",
            status: "completed",
            name: "finish_facts",
            arguments: JSON.stringify({
              candidate: { messages: [{ message_id: "m1", facts: [] }] },
            }),
          },
        ],
        usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
      });
    };
    const budget = new SliceBudget(Date.now(), undefined, undefined, undefined, undefined, true);
    await runFactAgent(
      runtime,
      scope,
      [{ message_id: "m1", role: "user", content: "hi", occurred_at: "2026-12-07T00:00:00Z" }],
      budget,
      null,
      async () => {},
    );

    assert.deepEqual(sentEfforts, ["low", "medium", "medium"]);
    const usageLogs = logs
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.event === "model_usage");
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
          requested_reasoning_effort: "medium",
          reasoning_effort: null,
        },
        {
          kind: "fact_extraction",
          requested_service_tier: "default",
          service_tier: "default",
          requested_reasoning_effort: "medium",
          reasoning_effort: "medium",
        },
      ],
    );
    const joined = logs.join("");
    assert.equal(joined.includes("private-maint-summary"), false);
    assert.equal(joined.includes("private-fact-summary"), false);
    assert.equal(joined.includes("private-error-text"), false);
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
  } finally {
    globalThis.fetch = oldFetch;
    console.info = oldInfo;
    await db.close();
  }
});
