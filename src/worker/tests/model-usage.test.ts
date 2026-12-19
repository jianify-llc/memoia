import test from "node:test";
import assert from "node:assert/strict";
import {
  provider,
  errorUsage,
  recordUsage,
  embeddings,
} from "../src/models";
import type { Runtime } from "../src/runtime";

function fixture() {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    return {
      rows: sql.startsWith("SELECT profile_config")
        ? [{ profile_config: "" }]
        : sql.startsWith("SELECT 1 FROM memoia.users")
          ? [{ exists: 1 }]
          : [],
      rowCount: 1,
    };
  };
  const db = {
    query,
    transaction: async (
      fn: (tx: { query: typeof query }) => Promise<unknown>,
    ) => fn({ query }),
  };
  const runtime: Runtime = {
    db: db as unknown as Runtime["db"],
    env: { OPENAI_API_KEY: "local-only" },
    deadline: Date.now() + 30000,
  };
  return { runtime, calls };
}
const body = {
  error: { message: "private-provider-text", code: "upstream_error" },
  usage: {
    input_tokens: 17,
    output_tokens: 3,
    total_tokens: 20,
    input_tokens_details: {
      cached_tokens: 4,
      cache_write_tokens: 5,
      cache_write_tokens_details: {
        ttl_30m_tokens: 2,
        ttl_12h_tokens: 3,
        secret: "never-log",
      },
    },
  },
};
const failingFetch: typeof fetch = async () =>
  Response.json(body, { status: 503 });
function counters(calls: Array<{ sql: string; values: unknown[] }>) {
  return calls
    .filter((c) => c.sql.includes("INSERT INTO memoia.usage_counters"))
    .flatMap((c) =>
      (c.values[1] as string[]).map((name, index) => [
        name,
        (c.values[2] as number[])[index],
      ]),
    );
}

test("numeric SDK error usage is recorded and billed without provider text", async () => {
  const { runtime, calls } = fixture();
  const oldInfo = console.info;
  const logs: string[] = [];
  console.info = (value?: unknown) => {
    logs.push(String(value));
  };
  try {
    const client = provider(runtime, failingFetch);
    let rejection: unknown;
    try {
      await client.responses.create({ model: "test", input: "query" });
    } catch (error) {
      rejection = error;
    }
    assert.ok(rejection);
    await recordUsage(runtime, "p", errorUsage(rejection), "fact_extraction");
    assert.deepEqual(counters(calls), [
      ["llm_input_tokens", 17],
      ["llm_output_tokens", 3],
    ]);
    assert.deepEqual(
      calls.find((call) => call.sql.includes("UPDATE memoia.billings"))?.values,
      ["p", 20],
    );
    const usage = JSON.parse(logs[0]);
    assert.equal(usage.total_tokens, 20);
    assert.equal(usage.cache_write_30m_tokens, 2);
    assert.equal(usage.cache_write_12h_tokens, 3);
    assert.equal(usage.reasoning_effort, null);
    assert.equal(usage.requested_reasoning_effort, null);
    assert.equal(logs.join("").includes("private-provider-text"), false);
    assert.equal(logs.join("").includes("never-log"), false);
  } finally {
    console.info = oldInfo;
  }
});

test("shared maintenance SDK client and OpenAI embedding expose only numeric error usage", async () => {
  const { runtime } = fixture();
  let apiError: unknown;
  try {
    await provider(runtime, failingFetch).responses.create({
      model: "test",
      input: "query",
    });
  } catch (error) {
    apiError = error;
  }
  assert.ok(apiError);
  const usage = errorUsage(apiError) as Record<string, unknown>;
  assert.equal(usage.input_tokens, 17);
  assert.equal(usage.output_tokens, 3);
  assert.equal(usage.total_tokens, 20);
  assert.equal(JSON.stringify(usage).includes("private-provider-text"), false);
  assert.equal(JSON.stringify(usage).includes("never-log"), false);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = failingFetch;
  try {
    let embeddingError: unknown;
    try {
      await embeddings(runtime, "p", ["query"], "query");
    } catch (error) {
      embeddingError = error;
    }
    assert.equal(
      (errorUsage(embeddingError) as Record<string, unknown>).total_tokens,
      20,
    );
  } finally {
    globalThis.fetch = oldFetch;
  }
});
for (const kind of ["fact_extraction", "agent_loop"]) {
  test(`${kind} flags inconsistent cache usage without changing counts or billing`, async (t) => {
    t.mock.method(console, "info", () => {});
    for (const [cached, write, short, long, valid] of [
      [null, null, null, null, true],
      [0, 0, null, null, true],
      [12, 5, 0, 5, true],
      [4, 5, 2, 1, false],
      [4, 5, null, null, false],
      [4, 5, 5, null, false],
      [4, null, 2, 3, false],
      [13, 5, 2, 3, false],
      [18, null, null, null, false],
    ] as const) {
      const { runtime, calls } = fixture();
      const usage = {
        input_tokens: 17, output_tokens: 3, total_tokens: 20,
        input_tokens_details: {
          cached_tokens: cached, cache_write_tokens: write,
          cache_write_tokens_details: { ttl_30m_tokens: short, ttl_12h_tokens: long },
        },
      };
      await recordUsage(runtime, "p", usage, kind, { userId: "u" });
      const events = calls.filter((c) => c.sql.includes("INSERT INTO memoia.usage_events"));
      assert.equal(events.length, 1);
      const event = JSON.parse(String(events[0].values[3]));
      assert.equal(event.usage_valid, valid, JSON.stringify(usage));
      assert.deepEqual(
        [event.input_tokens, event.output_tokens, event.cached_tokens, event.cache_write_tokens,
          event.cache_write_30m_tokens, event.cache_write_12h_tokens],
        [17, 3, cached, write, short, long],
      );
      assert.deepEqual(counters(calls), [["llm_input_tokens", 17], ["llm_output_tokens", 3]]);
      assert.deepEqual(calls.filter((c) => c.sql.includes("UPDATE memoia.billings")).map((c) => c.values), [["p", 20]]);
    }
  });
}

test("Fact usage distinguishes missing totals from invalid totals without failing extraction", async (t) => {
  t.mock.method(console, "info", () => {});
  for (const [usage, valid] of [
    [null, true],
    [{ input_tokens: 17, output_tokens: 3 }, true],
    [{ input_tokens: 17, output_tokens: 3, total_tokens: 21 }, false],
    [errorUsage({ usage: { input_tokens: -1, output_tokens: 3, total_tokens: 2 } }), false],
  ] as const) {
    const { runtime, calls } = fixture();
    await recordUsage(runtime, "p", usage, "fact_extraction", { userId: "u" });
    const events = calls.filter((c) => c.sql.includes("INSERT INTO memoia.usage_events"));
    assert.equal(events.length, 1);
    const event = JSON.parse(String(events[0].values[3]));
    assert.equal(event.usage_valid, valid, JSON.stringify(usage));
    assert.deepEqual([event.input_tokens, event.output_tokens], [null, null]);
    assert.deepEqual(counters(calls), [["llm_usage_unknown", 1]]);
    assert.equal(calls.some((c) => c.sql.includes("UPDATE memoia.billings")), false);
  }
});

test("incomplete, inconsistent and invalid counts never become known or billed", async () => {
  const oldInfo = console.info;
  const cases = [
    {
      usage: { input_tokens: 17, output_tokens: 3 },
      reported: [17, 3, null],
    },
    {
      usage: { input_tokens: 17, output_tokens: 3, total_tokens: 21 },
      reported: [17, 3, 21],
    },
    {
      usage: { input_tokens: -1, output_tokens: 3, total_tokens: 2 },
      reported: [null, 3, 2],
    },
    {
      usage: { input_tokens: 17, output_tokens: 3, total_tokens: "20" },
      reported: [17, 3, null],
    },
  ];
  try {
    for (const { usage, reported } of cases) {
      const { runtime, calls } = fixture();
      const logs: Array<Record<string, unknown>> = [];
      console.info = (raw?: unknown) => logs.push(JSON.parse(String(raw)));
      await recordUsage(runtime, "p", usage, "test");
      assert.deepEqual(counters(calls), [["llm_usage_unknown", 1]]);
      assert.equal(
        calls.some((c) => c.sql.includes("UPDATE memoia.billings")),
        false,
      );
      const entry = logs[0];
      assert.equal(entry.usage_known, true);
      assert.equal(entry.usage_complete, false);
      assert.equal(entry.input_tokens, null);
      assert.equal(entry.output_tokens, null);
      assert.equal(entry.total_tokens, null);
      assert.deepEqual(
        [
          entry.reported_input_tokens,
          entry.reported_output_tokens,
          entry.reported_total_tokens,
        ],
        reported,
      );
    }
  } finally {
    console.info = oldInfo;
  }
});

test("external billing uses ADMIN_TOKEN and never replays model or counters on rejection", async () => {
  const oldFetch = globalThis.fetch,
    oldError = console.error,
    oldInfo = console.info;
  try {
    for (const mode of [
      "ok",
      "business-error",
      "http-error",
      "wrong-status",
      "invalid-json",
    ] as const) {
      const { runtime, calls } = fixture();
      const spans: Array<{
        name: string;
        attributes: Record<string, unknown>;
        status?: unknown;
      }> = [];
      runtime.tracing = {
        enterSpan<T>(name: string, work: (span: unknown) => T): T {
          const entry: (typeof spans)[number] = { name, attributes: {} };
          spans.push(entry);
          return work({
            setAttributes: (values: object) =>
              Object.assign(entry.attributes, values),
            setAttribute: (k: string, v: unknown) => {
              entry.attributes[k] = v;
            },
            setStatus: (s: unknown) => {
              entry.status = s;
            },
          });
        },
      } as unknown as Tracing;
      runtime.env.ADMIN_URL = "https://billing.invalid";
      runtime.env.ADMIN_TOKEN = "synthetic-local-token";
      let billingCalls = 0,
        authCorrect = false,
        sentRequestId = "";
      const infos: Array<Record<string, unknown>> = [];
      for (const level of ["info", "error"] as const)
        console[level] = (value?: unknown) => { infos.push({ ...JSON.parse(String(value)), level }); };
      globalThis.fetch = async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (new URL(req.url).host === "billing.invalid") {
          billingCalls++;
          authCorrect =
            req.headers.get("authorization") === "Bearer synthetic-local-token";
          sentRequestId = req.headers.get("x-request-id") ?? "";
          assert.equal(req.method, "PUT");
          assert.deepEqual(await req.json(), { usage: 20 });
          if (mode === "business-error")
            return Response.json({
              errno: 17,
              message: "private admin response",
            });
          if (mode === "http-error")
            return Response.json({ errno: 0 }, { status: 503 });
          if (mode === "wrong-status")
            return Response.json({ errno: 0 }, { status: 201 });
          if (mode === "invalid-json")
            return new Response("private admin response", { status: 200 });
          return Response.json({ errno: 0, data: null });
        }
        throw new Error("Unexpected request outside external billing");
      };
      await recordUsage(runtime, "p", body.usage, "fact_extraction");
      assert.equal(authCorrect, true);
      assert.equal(billingCalls, 1);
      assert.deepEqual(counters(calls), [
        ["llm_input_tokens", 17],
        ["llm_output_tokens", 3],
      ]);
      assert.equal(
        calls.some((c) => c.sql.includes("UPDATE memoia.billings")),
        false,
      );
      assert.equal(infos.filter((e) => e.level === "error").length, mode === "ok" ? 0 : 1);
      assert.equal(spans.length, 1);
      const span = spans[0];
      const billingLog = infos.find((e) => e.event === "provider.call" && e.operation === "billing_debit")!;
      assert.equal(billingLog.level, mode === "ok" ? "info" : "error");
      assert.equal(span.name, "memoia.billing");
      assert.equal(span.attributes.provider, "admin_billing");
      assert.equal(span.attributes.operation, "billing_debit");
      assert.equal(span.attributes.http_method, "PUT");
      assert.equal(
        span.attributes.route_template,
        "/api/v1/billing/project/:project_id",
      );
      assert.equal(typeof span.attributes.duration_ms, "number");
      assert.equal(
        billingLog.provider_call_id,
        span.attributes.provider_call_id,
      );
      const expectedStatus =
        mode === "http-error" ? 503 : mode === "wrong-status" ? 201 : 200;
      const expectedOutcome =
        mode === "ok"
          ? "ok"
          : mode === "business-error"
            ? "business_error"
            : mode === "invalid-json"
              ? "parse_error"
              : "http_error";
      assert.equal(span.attributes.http_status, expectedStatus);
      assert.equal(billingLog.http_status, expectedStatus);
      assert.equal(span.attributes.outcome, expectedOutcome);
      assert.equal(billingLog.outcome, expectedOutcome);
      if (mode === "ok") {
        assert.equal(span.attributes.errno, 0);
        assert.equal(span.status, undefined);
      } else {
        assert.deepEqual(span.status, { code: "error" });
        if (mode === "business-error") assert.equal(span.attributes.errno, 17);
        else assert.equal(billingLog.errno, null);
      }
      const leaked = JSON.stringify({ infos, spans });
      assert.equal(leaked.includes("synthetic-local-token"), false);
      assert.equal(leaked.includes("private admin response"), false);
      assert.equal(leaked.includes("billing.invalid"), false);
      assert.equal(sentRequestId.length > 0 && leaked.includes(sentRequestId), false);
      assert.equal(leaked.includes('"usage":20'), false);
    }
  } finally {
    globalThis.fetch = oldFetch;
    console.error = oldError;
    console.info = oldInfo;
  }
});

test("document embedding meters a failed physical response before retrying", async (t) => {
  const { runtime, calls } = fixture();
  const logs: Array<Record<string, unknown>> = [];
  const spans: Array<Record<string, unknown>> = [];
  for (const level of ["info", "error"] as const)
    t.mock.method(console, level, (raw: string) => logs.push({ ...JSON.parse(raw), level }));
  runtime.tracing = {
    enterSpan<T>(_name: string, work: (span: unknown) => T): T {
      const attrs: Record<string, unknown> = {};
      spans.push(attrs);
      return work({
        setAttributes: (values: object) => Object.assign(attrs, values),
        setAttribute: (k: string, v: unknown) => {
          attrs[k] = v;
        },
        setStatus() {},
      });
    },
  } as unknown as Tracing;
  let requests = 0;
  let overflow = false;
  runtime.modelFetch = async () =>
    ++requests % 2 === 1
      ? Response.json(
          { error: { code: "temporary" }, usage: { prompt_tokens: 7 } },
          {
            status: 503,
            headers: { "retry-after-ms": "1", "x-request-id": "req_Embed503" },
          },
        )
      : Response.json({
          data: [{ index: 0, embedding: Array(1536).fill(0.1) }],
          model: "text-embedding-3-large",
          usage: { prompt_tokens: 9, total_tokens: 9 },
          ...(overflow && { ["x".repeat(129)]: 42 }),
        });
  await embeddings(runtime, "p", ["document"], "document", crypto.randomUUID());
  assert.equal(requests, 2);
  const events = calls.filter((c) =>
    c.sql.includes("INSERT INTO memoia.usage_events"),
  );
  assert.deepEqual(
    events.map((c) => JSON.parse(String(c.values[3])).input_tokens),
    [7, 9],
  );
  assert.notEqual(events[0].values[4], events[1].values[4]);
  const usageLogs = logs.filter((l) => l.event === "provider.call");
  assert.equal(usageLogs.length, 2);
  assert.deepEqual(usageLogs.map((l) => l.level), ["error", "info"]);
  assert.equal(usageLogs[0].project_id, "p");
  assert.equal(usageLogs[0].batch_index, 0);
  assert.equal(usageLogs[0].batch_count, 1);
  assert.equal(usageLogs[0].attempt, 1);
  assert.equal(usageLogs[0].http_status, 503);
  assert.equal(usageLogs[0].outcome, "http_error");
  assert.equal(usageLogs[0].prompt_tokens, 7);
  assert.equal(usageLogs[0].input_tokens, 7);
  assert.equal(usageLogs[0].usage_known, true);
  assert.equal(usageLogs[0].upstream_request_id, "req_Embed503");
  assert.equal(spans[0].prompt_tokens, 7);
  assert.equal(spans[0].input_tokens, 7);
  assert.equal(usageLogs[1].batch_index, 0);
  assert.equal(usageLogs[1].attempt, 2);
  assert.equal(usageLogs[1].http_status, 200);
  assert.equal(usageLogs[1].outcome, "ok");
  assert.equal(usageLogs[1].prompt_tokens, 9);
  assert.equal(usageLogs[1].total_tokens, 9);
  assert.notEqual(usageLogs[0].provider_call_id, usageLogs[1].provider_call_id);
  assert.equal(usageLogs[1].span_fields_omitted, undefined);
  overflow = true;
  logs.length = 0;
  await embeddings(runtime, "p", ["document"], "document", crypto.randomUUID());
  assert.equal(requests, 4);
  assert.deepEqual(logs.map((l) => [l.level, l.attempt]), [["error", 1], ["info", 2]]);
  assert.equal(logs[1].span_fields_omitted, true);
  assert.deepEqual(logs[1].response_extra, { ["x".repeat(129)]: 42 });
});

test("query embeddings return while known usage waits for the database", async () => {
  const { runtime } = fixture();
  runtime.retrievalUsageWrites = [];
  runtime.modelFetch = async () =>
    Response.json({
      data: [{ index: 0, embedding: Array(1536).fill(0.1) }],
      model: "text-embedding-3-small",
      usage: { prompt_tokens: 7 },
    });
  const statement = runtime.db.query.bind(runtime.db);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtime.db.query = async (...args) => {
    if (args[0].includes("INSERT INTO memoia.usage_events")) await pending;
    return statement(...args);
  };
  try {
    const output = embeddings(
      runtime,
      "p",
      ["query"],
      "query",
      crypto.randomUUID(),
    );
    assert.equal(runtime.retrievalUsageWrites.length, 1);
    assert.deepEqual(await output, [Array(1536).fill(0.1)]);
  } finally {
    release();
    await Promise.all(runtime.retrievalUsageWrites);
  }
});
