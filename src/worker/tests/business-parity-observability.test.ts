import test from "node:test";
import assert from "node:assert/strict";
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from "openai";
import { classifyCallError, inSpan, summarizeUsage } from "../src/observability";
import { emitStructuredLog, withInvocationLogBudget } from "../src/telemetry";
import { SourceError } from "../src/errors";
import type { ResponsesDiagnostics } from "../src/models";
import type { Runtime } from "../src/runtime";

test("SDK timeout, cancellation, network error and HTTP status retain distinct outcomes", () => {
  const sent = { requestSent: true };
  assert.equal(classifyCallError(new APIConnectionTimeoutError(), sent), "timeout");
  for (const requestSent of [false, true]) {
    assert.equal(classifyCallError(new APIUserAbortError(), { requestSent }), "aborted");
  }
  assert.equal(classifyCallError(new APIUserAbortError(), { ...sent, requestTimedOut: true }), "timeout");
  const controller = new AbortController();
  const reason = new Error("fixture cancellation");
  controller.abort(reason);
  assert.equal(classifyCallError(reason, { requestSent: false, signal: controller.signal }), "aborted");
  assert.equal(classifyCallError(new APIConnectionError({}), sent), "network_error");
  assert.equal(classifyCallError(APIError.generate(503, {}, undefined, new Headers()), sent), "http_error");
});

test("a received SDK 503 wins when the deadline expires during its error body", async () => {
  const { observeResponsesCall, observeResponsesRequest, provider } = await import("../src/models");
  const deadline = new AbortController();
  const diagnostics: ResponsesDiagnostics = {
    kind: "fact_extraction",
    requestTimedOut: () => deadline.signal.aborted,
  };
  let calls = 0;
  let originalError: unknown;
  const client = provider({
    env: { OPENAI_API_KEY: "local-only" },
    deadline: Date.now() + 30_000,
  } as Runtime, async () => {
    calls++;
    return new class extends Response {
      override async text() {
        deadline.abort(new DOMException("fixture deadline", "TimeoutError"));
        return super.text();
      }
    }('{"error":{"message":"fixture unavailable"}}', { status: 503 });
  });
  const request = {};
  const body = { model: "fixture", input: "local fixture" };
  await assert.rejects(observeResponsesCall(undefined, request, diagnostics, async () => {
    observeResponsesRequest(request, body);
    return client.responses.create(body, { signal: deadline.signal }).catch((error: unknown) => {
      originalError = error;
      throw error;
    });
  }), (error) => error === originalError && error instanceof APIError && error.status === 503);
  assert.equal(calls, 1);
  assert.equal(deadline.signal.aborted, true);
  assert.equal(diagnostics.snapshot?.outcome, "http_error");
  assert.equal(diagnostics.snapshot?.http_status, 503);
});

test("Span usage paths preserve the canonical value and escape literal dots", async () => {
  let attributes: Record<string, unknown> = {};
  const tracing = {
    enterSpan: (_name: string, work: (span: unknown) => unknown) => work({
      setAttributes: (fields: Record<string, unknown>) => { attributes = fields; },
    }),
  } as unknown as Tracing;
  await inSpan(tracing, "memoia.model", {}, async (span) => {
    span?.setAttributes(summarizeUsage({
      input_tokens_details: { cached_tokens: 2 }, "input_tokens_details.cached_tokens": 7,
    }));
  });
  assert.equal(attributes["usage.input_tokens_details.cached_tokens"], 2);
  assert.equal(attributes["usage.input_tokens_details\\.cached_tokens"], 7);
  await inSpan(tracing, "memoia.model", {}, async (span) => {
    span?.setAttributes({ usage_extra: { input_tokens_details: { cached_tokens: 7 } },
      input_tokens_details: { cached_tokens: 2 } });
  });
  assert.equal(attributes["usage.input_tokens_details.cached_tokens"], 2);
  assert.equal(attributes.span_fields_omitted, true);
});

test("model log fragments share the model Span IDs and tolerate missing or broken context", async (t) => {
  const { observeResponsesCall, emitResponsesObservationLog } = await import("../src/models");
  const traceId = "0123456789abcdef0123456789abcdef", spanId = "1234567890abcdef";
  const logs: Array<Record<string, unknown>> = [];
  t.mock.method(console, "info", (raw: unknown) => logs.push(JSON.parse(String(raw))));
  const response = { id: "resp_traced", status: "completed", output: [], ...Object.fromEntries(
    Array.from({ length: 100 }, (_, i) => [`extension_${i}`, "v".repeat(200)]),
  ) };
  for (const [spanContext, known] of [
    [() => ({ traceId, spanId }), true], [undefined, false],
    [() => { throw new Error("fixture tracing error"); }, false],
    [() => ({ traceId: "0".repeat(32), spanId: "0".repeat(16) }), false],
  ] as const) {
    const tracing = {
      enterSpan: (_name: string, work: (span: unknown) => unknown) => work({ spanContext, setAttributes() {} }),
    } as unknown as Tracing;
    const diagnostics = { kind: "fact_extraction" } as const;
    const returned = await observeResponsesCall(tracing, {}, diagnostics, async () => response as never);
    assert.equal(returned, response);
    emitResponsesObservationLog({ operationId: "op-trace" } as Runtime, "p", diagnostics);
    const parts = logs.splice(0);
    assert.ok(parts.length > 1);
    assert.deepEqual(parts.map(({ trace_id, span_id, part_index }) => [trace_id, span_id, part_index]),
      parts.map((_, i) => [known ? traceId : null, known ? spanId : null, i + 1]));
  }
});

test("invocation log budget skips whole snapshots, emits one summary, and resets across invocations", async (t) => {
  const lines: string[] = [];
  for (const level of ["info", "error"] as const)
    t.mock.method(console, level, (raw: string) => lines.push(raw));
  const fields = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`field_${i}`, "界".repeat(75)]));
  const run = withInvocationLogBudget(async () => {
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
      emitStructuredLog({ event: "provider.call", provider_call_id: `call-${i}`, outcome: "ok", ...fields });
    }
  });
  await run();
  const initial = lines.splice(0);
  assert.ok(initial.reduce((bytes, line) => bytes + Buffer.byteLength(line) + 1, 0) <= 192 * 1024);
  const events = initial.map((line) => JSON.parse(line));
  const summaries = events.filter((event) => event.log_budget_exhausted);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].event, "provider.call");
  assert.equal(summaries[0].outcome, "ok");
  assert.ok(summaries[0].dropped_bytes > 16_384);
  assert.ok(!events.some((event) => event.part_index && event.provider_call_id === summaries[0].provider_call_id));
  const written = events.filter((event) => event.part_index);
  assert.ok(written.length > 0);
  for (const id of new Set(written.map((event) => event.provider_call_id))) {
    const parts = written.filter((event) => event.provider_call_id === id);
    assert.ok(parts.every((event) => event.part_count === parts.length));
  }
  await run();
  assert.deepEqual(lines, initial);
  let nested: unknown = 1;
  for (let i = 0; i < 6000; i++) nested = { nested };
  emitStructuredLog({ event: "deep", nested });
  assert.deepEqual(JSON.parse(lines.at(-1)!), { event: "deep", truncated_for_log_budget: true });
});

test("provider errors, per-user usage and billing failures survive an exhausted model log budget", async (t) => {
  const { recordUsage } = await import("../src/models");
  const logs: Record<string, unknown>[] = [];
  let bytes = 0;
  for (const level of ["info", "error"] as const) {
    t.mock.method(console, level, (line: string) => {
      bytes += Buffer.byteLength(line) + 1;
      logs.push({ ...JSON.parse(line), level });
    });
  }
  const failures: string[] = [];
  const runtime = {
    env: { OPENAI_API_KEY: "local-only" },
    db: {
      query: async (sql: string) => {
        const table = /memoia\.(usage_events|billings)/.exec(sql)?.[1];
        if (table) {
          failures.push(table);
          throw new Error(`fixture ${table} write failed`);
        }
        return { rows: [], rowCount: 1 };
      },
    },
  } as unknown as Runtime;

  await withInvocationLogBudget(async () => {
    for (const size of [16_000, 1000, 64, 0]) {
      const snapshot = { event: "provider.call", fields: "x".repeat(size) };
      let count: number;
      do {
        count = logs.length;
        emitStructuredLog(snapshot);
      } while (logs.length > count);
    }
    const infoDrops = logs.filter((l) => l.log_budget_exhausted);
    logs.length = 0;
    const receipt = {
      event: "provider.call", provider_call_id: "wide-failure", trace_id: "123abc", span_id: "def456",
      operation_id: "operation-1", provider: "openai", operation: "responses.create", attempt: 2,
      outcome: "http_error", http_status: 503, provider_error_code: "server_error", error_code: "model_unavailable",
    };
    const wide = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`ext_${i}`, "界".repeat(75)]));
    emitStructuredLog({ ...receipt, ...wide }, "error");
    assert.deepEqual(logs.splice(0), [{ ...receipt, level: "error", truncated_for_log_budget: true }]);
    assert.deepEqual(infoDrops.map((l) => l.dropped_level), ["info"]);
    emitStructuredLog({ event: "provider.call", outcome: "timeout" }, "error");
    await recordUsage(runtime, "project", { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      "fact_extraction", { userId: "user" });
    assert.deepEqual(logs.splice(0).map((log) => log.event), ["provider.call", "model_usage_event_failed", "billing_debit_failed"]);
    for (let i = 0; i < 100; i++)
      emitStructuredLog({ ...receipt, provider_call_id: `failure-${i}`, detail: "x".repeat(4000) }, "error");
    const dropped = logs.filter((l) => l.log_budget_exhausted);
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0].dropped_level, "error");
    assert.equal(dropped[0].level, "error");
    assert.equal(dropped[0].outcome, "http_error");
    assert.ok(bytes <= 192 * 1024);
  })();
  assert.deepEqual(failures, ["usage_events", "billings"]);
});

test("spans preserve results and report only controlled error codes", async () => {
  const attributes: Record<string, unknown> = {};
  const span = {
    setAttributes(values: object) {
      Object.assign(attributes, values);
    },
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
    },
    setStatus(value: unknown) {
      attributes.status = value;
    },
  };
  const tracing = {
    enterSpan(_name: string, fn: (span: unknown) => unknown) {
      return fn(span);
    },
  } as unknown as Tracing;
  assert.equal(
    await inSpan(tracing, "model", { kind: "agent_loop" }, async () => 7),
    7,
  );
  const failure = new SourceError(
    "model_unavailable",
    "sensitive provider content",
    503,
  );
  await assert.rejects(
    inSpan(tracing, "model", {}, async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.equal(attributes["error.code"], "model_unavailable");
  assert.ok(!JSON.stringify(attributes).includes("sensitive"));
});

test("tracing failures never replay work or hide business failures", async () => {
  let calls = 0;
  const unavailable = {
    enterSpan() {
      throw new Error("tracer");
    },
  } as unknown as Tracing;
  assert.equal(await inSpan(unavailable, "test", {}, async () => ++calls), 1);
  const brokenAnnotations = {
    enterSpan(_name: string, fn: (span: unknown) => unknown) {
      return fn({
        setAttributes() {
          throw new Error("tracer");
        },
        setStatus() {
          throw new Error("tracer");
        },
      });
    },
  } as unknown as Tracing;
  const failure = new Error("business");
  assert.equal(
    await inSpan(brokenAnnotations, "test", {}, async (span) => {
      span?.setAttributes({ result: 3 });
      return ++calls;
    }),
    2,
  );
  await assert.rejects(
    inSpan(brokenAnnotations, "test", {}, async () => {
      calls++;
      throw failure;
    }),
    (error) => error === failure,
  );
  assert.equal(calls, 3);
});

test("model spans retain only safe OpenAI rejection metadata", async () => {
  const run = async (error: APIError, name = "memoia.model") => {
    const attributes: Record<string, unknown> = {};
    const tracing = {
      enterSpan(_name: string, fn: (span: unknown) => unknown) {
        return fn({
          setAttributes(values: object) {
            Object.assign(attributes, values);
          },
          setAttribute(key: string, value: unknown) {
            attributes[key] = value;
          },
          setStatus() {},
        });
      },
    } as unknown as Tracing;
    let calls = 0;
    await assert.rejects(
      inSpan(tracing, name, {}, async () => {
        calls++;
        throw error;
      }),
      (value) => value === error,
    );
    assert.equal(calls, 1);
    return attributes;
  };
  const denied = APIError.generate(
    403,
    {
      error: {
        code: "unsupported_country_region_territory",
        type: "request_forbidden",
        message: "fixture user content and provider body",
        param: "fixture request input",
      },
    },
    undefined,
    new Headers({
      "x-request-id": "req_Fixture403",
      "set-cookie": "sk-private",
    }),
  );
  assert.deepEqual(await run(denied), {
    "error.code": "internal_error",
    http_status: 403,
    provider_error_code: "unsupported_country_region_territory",
    provider_error_type: "request_forbidden",
    upstream_request_id: "req_Fixture403",
    outcome: "http_error",
  });
  assert.deepEqual(await run(denied, "memoia.http"), {
    "error.code": "internal_error",
    outcome: "http_error",
  });
  const gatewayUuid = "550e8400-e29b-41d4-a716-446655440000";
  const compat = APIError.generate(
    429,
    {
      error: {
        code: "MODEL_OVERLOADED.v2",
        type: "gateway-rate-limit\n",
        message: "sensitive error body canary",
        param: "sensitive input param canary",
      },
    },
    undefined,
    new Headers({
      "x-request-id": gatewayUuid,
      "cf-ray": "9123456789abcdef-NRT",
      "retry-after": "3",
      "set-cookie": "session=secret-cookie-canary",
    }),
  );
  const compatAttrs = await run(compat);
  assert.deepEqual(compatAttrs, {
    "error.code": "internal_error",
    http_status: 429,
    provider_error_code: "MODEL_OVERLOADED.v2",
    provider_error_type: "gateway-rate-limit",
    upstream_request_id: gatewayUuid,
    upstream_cf_ray: "9123456789abcdef-NRT",
    retry_after_ms: 3000,
    outcome: "http_error",
  });
  assert.ok(!("upstream.request_id" in compatAttrs));
  assert.ok(!("upstream.error.code" in compatAttrs));
  assert.ok(!("upstream.error.type" in compatAttrs));
  assert.ok(!("upstream.status" in compatAttrs));
  const serializedCompat = JSON.stringify(compatAttrs);
  assert.ok(!serializedCompat.includes("sensitive"));
  assert.ok(!serializedCompat.includes("secret-cookie-canary"));
});

test("usage logs correlate the operation without changing project aggregates", async () => {
  const { recordUsage } = await import("../src/models");
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const db = {
    query: async (sql: string, values: unknown[]) => {
      statements.push({ sql, values });
      return { rows: [], rowCount: 1 };
    },
  };
  const logs: string[] = [];
  const oldInfo = console.info;
  console.info = (value) => logs.push(String(value));
  try {
    await recordUsage(
      {
        db: db as never,
        env: { OPENAI_API_KEY: "local" },
        deadline: Date.now() + 1000,
        operationId: "operation-1",
      },
      "project-1",
      { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      "agent_loop",
    );
  } finally {
    console.info = oldInfo;
  }
  assert.equal(JSON.parse(logs[0]).operation_id, "operation-1");
  assert.ok(statements.some(({ sql }) => sql.includes("usage_counters")));
  assert.ok(statements.every(({ values }) => !values.includes("operation-1")));
});

test("HTTP spans classify returned 5xx even when the handler resolves normally", async () => {
  for (const code of [200, 503]) {
    const attrs: Record<string, unknown> = {};
    const tracing = {
      enterSpan(_name: string, callback: (span: unknown) => Promise<unknown>) {
        return callback({
          setAttributes(values: object) {
            Object.assign(attrs, values);
          },
          setAttribute(key: string, value: unknown) {
            attrs[key] = value;
          },
          setStatus(value: unknown) {
            attrs.status = value;
          },
        });
      },
    } as unknown as Tracing;
    const response = new Response(null, { status: code });
    assert.equal(
      await inSpan(tracing, "memoia.http", {}, async () => response),
      response,
    );
    assert.equal(attrs["http.response.status_code"], code);
    assert.deepEqual(
      attrs.status,
      code === 503 ? { code: "error" } : undefined,
    );
  }
});

test("embedding spans cover physical OpenAI, Jina and Ollama requests without retaining input or vectors", async (t) => {
  const { embeddings } = await import("../src/models");
  const logs: unknown[][] = [];
  for (const method of ["info", "log", "warn", "error", "debug"] as const)
    t.mock.method(console, method, (...args: unknown[]) => logs.push(args));

  const spans: Array<{ name: string; attributes: Record<string, unknown> }> =
    [];
  const tracing = {
    enterSpan<T>(name: string, work: (span: unknown) => T): T {
      const attributes = {};
      spans.push({ name, attributes });
      return work({
        setAttributes: (values: object) => Object.assign(attributes, values),
      });
    },
  } as unknown as Tracing;
  const text = "canary-embedding-input-测试";
  const vector = Array(1536).fill(0.15364729);
  let physical = 0;
  let provider: "openai" | "jina" | "ollama" = "openai";
  let model = "";
  const fetcher: typeof fetch = async (_input, init) => {
    physical++;
    assert.deepEqual(JSON.parse(String(init?.body)).input, [text]);
    const body =
      provider === "ollama"
        ? {
            model,
            embeddings: [vector],
            prompt_eval_count: 9,
            total_duration: 12_345_678,
            load_duration: 1_500_000,
          }
        : {
            object: "list",
            model,
            data: [{ index: 0, embedding: vector }],
            usage: { prompt_tokens: 9, total_tokens: 9, extra_embed_tokens: 2 },
          };
    return Response.json(body, {
      headers: {
        "x-request-id":
          provider === "openai"
            ? "req_EmbeddingFixture"
            : "550e8400-e29b-41d4-a716-446655440001",
        "cf-ray": "8abcdef012345678-SJC",
      },
    });
  };
  t.mock.method(globalThis, "fetch", fetcher);
  for (const [name, requested, expectedTransport] of [
    ["openai", "text-embedding-3-large", "openai_direct"],
    ["jina", "jina-embeddings-v4", "jina_compatible"],
    ["ollama", "nomic-embed-text:latest", "ollama_http"],
  ] as const) {
    provider = name;
    model = requested;
    const runtime: Runtime = {
      db: {
        query: async (sql: string) => ({
          rows: sql.startsWith("SELECT profile_config")
            ? [{ profile_config: null }]
            : [],
          rowCount: 1,
        }),
      } as unknown as Runtime["db"],
      env: {
        OPENAI_API_KEY: "local-only-secret-key",
        EMBEDDING_API_KEY: "embed-secret-key-canary",
        ...(provider === "openai"
          ? {}
          : { EMBEDDING_BASE_URL: "https://embedding.invalid" }),
        MEMOIA_CONFIG: JSON.stringify({
          embedding_provider: provider,
          embedding_model: requested,
        }),
      },
      modelFetch: fetcher,
      deadline: Date.now() + 30000,
      operationId: "embedding-operation",
      tracing,
    };
    assert.deepEqual(await embeddings(runtime, "project", [text], "query"), [
      vector,
    ]);
    const span = spans.at(-1)!;
    assert.equal(logs.length, 0);
    assert.equal(span.attributes.span_fields_omitted, undefined);
    assert.equal(span.name, "memoia.model");
    assert.equal(typeof span.attributes.provider_call_id, "string");
    assert.equal(typeof span.attributes.duration_ms, "number");
    const expectedCommon: Record<string, unknown> = {
      kind: "embedding",
      operation: "embeddings.create",
      provider,
      transport: expectedTransport,
      http_method: "POST",
      route_template: provider === "ollama" ? "/api/embed" : "/v1/embeddings",
      phase: "query",
      project_id: "project",
      operation_id: "embedding-operation",
      batch_index: 0,
      batch_count: 1,
      attempt: 1,
      request_sent: true,
      http_status: 200,
      outcome: "ok",
      requested_model: requested,
      input_type: "string_array",
      input_count: 1,
      input_total_chars: text.length,
      input_total_bytes: Buffer.byteLength(text, "utf8"),
      requested_dimensions: 1536,
      model,
      output_vector_count: 1,
      output_dimensions: 1536,
      output_dimensions_min: 1536,
      output_dimensions_max: 1536,
      usage_known: true,
      input_tokens: 9,
      upstream_request_id:
        provider === "openai"
          ? "req_EmbeddingFixture"
          : "550e8400-e29b-41d4-a716-446655440001",
      upstream_cf_ray: "8abcdef012345678-SJC",
    };
    for (const [key, value] of Object.entries(expectedCommon)) {
      assert.equal(span.attributes[key], value, `${provider} span ${key}`);
    }
    if (provider === "openai") {
      assert.equal(span.attributes.encoding_format, "float");
      assert.equal(span.attributes.has_user, false);
      assert.equal(span.attributes.prompt_tokens, 9);
      assert.equal(span.attributes.total_tokens, 9);
      assert.equal(span.attributes["usage.extra_embed_tokens"], 2);
      assert.equal(span.attributes.task, undefined);
    } else if (provider === "jina") {
      assert.equal(span.attributes.task, "retrieval.query");
      assert.equal(span.attributes.truncate, true);
      assert.equal(span.attributes.normalized, undefined);
      assert.equal(span.attributes.late_chunking, undefined);
      assert.equal(span.attributes.embedding_type, undefined);
      assert.equal(span.attributes.total_tokens, 9);
    } else {
      assert.equal(span.attributes.truncate, true);
      assert.equal(span.attributes.prompt_eval_count, 9);
      assert.equal(span.attributes.total_duration_ns, 12_345_678);
      assert.equal(span.attributes.load_duration_ns, 1_500_000);
      assert.equal(span.attributes.keep_alive, undefined);
      assert.equal(span.attributes.options, undefined);
    }
    assert.ok(!("upstream.request_id" in span.attributes));
  }
  assert.equal(physical, 3);
  assert.equal(spans.length, 3);
  assert.equal(new Set(spans.map((s) => s.attributes.provider_call_id)).size, 3);
  const observed = JSON.stringify({ logs, spans });
  assert.ok(!observed.includes(text));
  assert.ok(!observed.includes(String(vector[0])));
  assert.ok(!observed.includes("embed-secret-key-canary"));
  assert.ok(!observed.includes("local-only-secret-key"));
  assert.ok(!observed.includes("embedding.invalid"));
});

test("Jina and Ollama failure spans close before failure metering and keep HTTP status and UUID request ID", async (t) => {
  const { embeddings } = await import("../src/models");
  for (const [providerName, status, mode] of [
    ["jina", 429, "http"],
    ["ollama", 503, "http"],
    ["jina", 200, "invalid-json"],
  ] as const) {
    const timeline: string[] = [];
    const logs: Array<Record<string, unknown>> = [];
    const spans: Array<{ name: string; attributes: Record<string, unknown>; status?: unknown }> = [];
    t.mock.method(console, "error", (raw: unknown) => {
      logs.push(JSON.parse(String(raw)));
    });
    const tracing = {
      enterSpan<T>(name: string, work: (span: unknown) => Promise<T>): Promise<T> {
        const entry: (typeof spans)[number] = { name, attributes: {} };
        spans.push(entry);
        timeline.push("span-start");
        return Promise.resolve(
          work({
            setAttributes: (values: object) => Object.assign(entry.attributes, values),
            setAttribute: (k: string, v: unknown) => {
              entry.attributes[k] = v;
            },
            setStatus: (s: unknown) => {
              entry.status = s;
            },
          }),
        ).finally(() => {
          timeline.push("span-end");
        });
      },
    } as unknown as Tracing;
    const reqId = `gw-${providerName}-550e8400-e29b-41d4-a716-446655440009`;
    t.mock.method(globalThis, "fetch", async () => {
      timeline.push("fetch");
      return mode === "invalid-json"
        ? new Response("{not-json-private-body", {
            status: 200,
            headers: { "content-type": "application/json", "x-request-id": reqId },
          })
        : new Response("private upstream error", {
            status,
            headers: { "x-request-id": reqId, "retry-after-ms": "250" },
          });
    });
    const runtime: Runtime = {
      db: {
        query: async (sql: string) => {
          if (sql.includes("INSERT INTO memoia.usage_events")) {
            await new Promise((r) => setTimeout(r, 15));
            timeline.push("usage-write");
          }
          return {
            rows: sql.startsWith("SELECT profile_config")
              ? [{ profile_config: null }]
              : [],
            rowCount: 1,
          };
        },
      } as unknown as Runtime["db"],
      env: {
        OPENAI_API_KEY: "k",
        EMBEDDING_API_KEY: "k",
        EMBEDDING_BASE_URL: "https://embed.invalid",
        MEMOIA_CONFIG: JSON.stringify({
          embedding_provider: providerName,
          embedding_model:
            providerName === "jina" ? "jina-embeddings-v4" : "nomic-embed-text:latest",
        }),
      },
      deadline: Date.now() + 30_000,
      operationId: "op-fail",
      tracing,
    };
    await assert.rejects(
      embeddings(runtime, "proj-1", ["hello"], "document", crypto.randomUUID()),
      (e: any) =>
        e.code ===
        (mode === "invalid-json"
          ? "embedding_configuration_rejected"
          : "embedding_unavailable"),
    );
    assert.deepEqual(timeline, ["span-start", "fetch", "span-end", "usage-write"]);
    assert.equal(spans.length, 1);
    assert.equal(spans[0].attributes.http_status, status);
    assert.equal(spans[0].attributes.upstream_request_id, reqId);
    assert.equal(
      spans[0].attributes.outcome,
      mode === "invalid-json" ? "parse_error" : "http_error",
    );
    assert.equal(spans[0].attributes.project_id, "proj-1");
    assert.deepEqual(spans[0].status, { code: "error" });
    const usageLog = logs.find((l) => l.event === "provider.call")!;
    assert.equal(usageLog.provider_call_id, spans[0].attributes.provider_call_id);
    assert.equal(usageLog.http_status, status);
    assert.equal(usageLog.upstream_request_id, reqId);
    assert.equal(usageLog.project_id, "proj-1");
    assert.equal(
      usageLog.outcome,
      mode === "invalid-json" ? "parse_error" : "http_error",
    );
    if (mode === "http") assert.equal(usageLog.retry_after_ms, 250);
    assert.ok(!JSON.stringify({ logs, spans }).includes("private"));
  }
});

test("HTTP 200 embedding vector shape failure emits correlated validation_error without extending model span", async (t) => {
  const { embeddings } = await import("../src/models");
  const logs: Array<Record<string, unknown>> = [];
  t.mock.method(console, "error", (raw: unknown) => {
    logs.push(JSON.parse(String(raw)));
  });
  const badVector = [0.99112233, 0.44556677];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      model: "jina-embeddings-v4",
      data: [{ index: 0, embedding: badVector }],
      usage: { total_tokens: 4 },
    }),
  );
  const runtime: Runtime = {
    db: {
      query: async (sql: string) => ({
        rows: sql.startsWith("SELECT profile_config")
          ? [{ profile_config: null }]
          : [],
        rowCount: 1,
      }),
    } as unknown as Runtime["db"],
    env: {
      OPENAI_API_KEY: "k",
      EMBEDDING_API_KEY: "k",
      MEMOIA_CONFIG: JSON.stringify({
        embedding_provider: "jina",
        embedding_model: "jina-embeddings-v4",
      }),
    },
    deadline: Date.now() + 30_000,
    operationId: "op-val",
  };
  await assert.rejects(
    embeddings(runtime, "proj-v", ["hello"], "query"),
    (e: any) => e.code === "embedding_configuration_rejected",
  );
  assert.equal(logs.length, 1);
  const [valLog] = logs;
  assert.equal(valLog.event, "provider.call");
  assert.equal(valLog.http_status, 200);
  assert.equal(valLog.transport_outcome, "ok");
  assert.equal(valLog.transport, "jina_direct");
  assert.equal(typeof valLog.provider_call_id, "string");
  assert.equal(valLog.outcome, "validation_error");
  assert.equal(valLog.validation_reason, "dimension_mismatch");
  assert.equal(valLog.output_dimensions, 2);
  assert.equal(valLog.project_id, "proj-v");
  assert.ok(!JSON.stringify(logs).includes("0.99112233"));
});

test("model diagnostic parsing and logger failures preserve response identity and metering", async (t) => {
  const { observeResponsesCall, observeResponsesRequest, recordUsage } =
    await import("../src/models");
  const statements: string[] = [];
  const runtime: Runtime = {
    db: {
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [], rowCount: 1 };
      },
    } as unknown as Runtime["db"],
    env: { OPENAI_API_KEY: "local-only" },
    deadline: Date.now() + 1000,
  };
  t.mock.method(console, "info", () => {
    throw new Error("diagnostic logger");
  });
  const tracing = {
    enterSpan<T>(_name: string, work: (span: unknown) => T): T {
      return work({
        setAttributes() {
          throw new Error("tracer");
        },
      });
    },
  } as unknown as Tracing;
  const request = {};
  const diagnostics = { kind: "fact_extraction" } as const;
  const response = {
    status: "completed",
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
    get output() {
      throw new Error("diagnostic parser");
    },
  } as unknown as Awaited<ReturnType<typeof observeResponsesCall>>;
  let modelCalls = 0;
  const userId = crypto.randomUUID();
  const value = await observeResponsesCall(
    tracing,
    request,
    diagnostics,
    async () => {
      modelCalls++;
      observeResponsesRequest(request, { model: "fixture" });
      return response;
    },
  );
  assert.equal(value, response);
  assert.equal(
    (diagnostics as { response?: { function_call_names: unknown } }).response
      ?.function_call_names,
    null,
  );
  await recordUsage(
    runtime,
    "project",
    value.usage,
    "fact_extraction",
    { userId, requestedModel: "fixture", model: "fixture" },
    diagnostics,
  );
  assert.equal(modelCalls, 1);
  assert.equal(
    statements.filter((sql) => sql.includes("INSERT INTO memoia.usage_events"))
      .length,
    1,
  );
  assert.equal(
    statements.filter((sql) => sql.includes("usage_counters")).length,
    1,
  );
  assert.equal(
    statements.filter((sql) => sql.includes("UPDATE memoia.billings")).length,
    1,
  );
});

test("a provider error in a returned Responses payload marks the span and preserves the payload", async () => {
  const { observeResponsesCall } = await import("../src/models");
  const attributes: Record<string, unknown> = {};
  let status: unknown;
  const tracing = {
    enterSpan<T>(_name: string, work: (span: unknown) => T): T {
      return work({
        setAttributes: (values: object) => Object.assign(attributes, values),
        setStatus: (value: unknown) => {
          status = value;
        },
      });
    },
  } as unknown as Tracing;
  const response = {
    status: "completed",
    error: { code: "server_error", message: "canary-provider-response-error" },
    _request_id: "req_bad\n",
    usage: {
      input_tokens: 3,
      output_tokens: 1,
      total_tokens: 4,
      output_tokens_details: { reasoning_tokens: 2 },
    },
    output: [],
  } as unknown as Awaited<ReturnType<typeof observeResponsesCall>>;
  assert.equal(
    await observeResponsesCall(
      tracing,
      {},
      { kind: "agent_loop" },
      async () => response,
    ),
    response,
  );
  assert.deepEqual(status, { code: "error" });
  assert.equal(attributes.outcome, "provider_error");
  assert.equal(attributes.provider_error_code, "server_error");
  assert.equal(attributes.reasoning_tokens, 2);
  assert.ok(!("non_reasoning_output_tokens" in attributes));
  assert.ok(!("function_call_names" in attributes));
  assert.equal(attributes.upstream_request_id, "req_bad");
  assert.ok(!JSON.stringify(attributes).includes("\n"));
  assert.ok(
    !JSON.stringify(attributes).includes("canary-provider-response-error"),
  );
});

test("bounded UTF-8 measurement distinguishes empty strings, malformed fields, and scan budget overflow", async () => {
  const { summarizeResponsesCall, utf8ByteLength, ScanBudget } = await import(
    "../src/observability"
  );
  const sample = "ascii-é-聊天-😀";
  assert.equal(utf8ByteLength(sample), Buffer.byteLength(sample, "utf8"));
  const lone = "a\ud800b\udfffc";
  assert.equal(
    utf8ByteLength(lone),
    new TextEncoder().encode(lone).byteLength,
  );
  const tight = new ScanBudget(4);
  assert.equal(tight.measureUtf8("abcd"), 4);
  assert.equal(tight.truncated, false);
  assert.equal(tight.measureUtf8("x"), null);
  assert.equal(tight.truncated, true);

  const emptySummary = summarizeResponsesCall(
    {
      status: "completed",
      output: [
        { type: "function_call", name: "custom_tool", arguments: "" },
        {
          type: "message",
          status: "completed",
          content: [
            { type: "output_text", text: "" },
            { type: "refusal", refusal: "" },
          ],
        },
        { type: "reasoning", summary: [] },
      ],
    } as never,
    { kind: "agent_loop" },
  );
  assert.equal(emptySummary.function_arguments_bytes, 0);
  assert.equal(emptySummary.output_text_bytes, 0);
  assert.equal(emptySummary.refusal_bytes, 0);
  assert.equal(emptySummary.reasoning_encrypted_bytes, 0);
  assert.deepEqual(emptySummary.function_call_names, ["custom_tool"]);

  const malformedSummary = summarizeResponsesCall(
    {
      status: "completed",
      output: [
        { type: "function_call", name: "custom_tool", arguments: 123 },
        {
          type: "message",
          content: [{ type: "output_text" }, { type: "refusal", refusal: null }],
        },
        { type: "compaction", encrypted_content: null },
        { type: "reasoning", encrypted_content: 42 },
      ],
    } as never,
    { kind: "agent_loop" },
  );
  assert.equal(malformedSummary.function_arguments_bytes, null);
  assert.equal(malformedSummary.output_text_bytes, null);
  assert.equal(malformedSummary.refusal_bytes, null);
  assert.equal(malformedSummary.compaction_encrypted_bytes, null);
  assert.equal(malformedSummary.reasoning_encrypted_bytes, null);

  const huge = "x".repeat(1_048_600);
  const overBudget = summarizeResponsesCall(
    {
      status: "completed",
      output: [{ type: "function_call", name: "t", arguments: huge }],
    } as never,
    { kind: "fact_extraction" },
  );
  assert.equal(overBudget.function_arguments_bytes, null);
  assert.equal(overBudget.byte_scan_truncated, true);
});

test("unknown top-level fields keep short scalars verbatim and summarize long strings, arrays and nested objects", async () => {
  const { summarizeResponsesRequest, summarizeResponsesCall } = await import(
    "../src/observability"
  );
  const longText = "canary-long-".repeat(30);
  const multilineText = "line1-canary\nline2-canary";
  const reqSummary = summarizeResponsesRequest({
    model: "gpt-6.5-preview-2027-01-01",
    input: "hello",
    custom_flag: true,
    custom_ratio: 0.75,
    custom_tag: "canary-short-tag-ok",
    prompt_version: "2026-12-07",
    prompt_cache_extension: true,
    custom_long: longText,
    custom_multiline: multilineText,
    custom_list: Array(130).fill("private-array-value"),
    custom_obj: { k1: "hidden", k2: "hidden2" },
    raw_prompt: "secret-prompt-text",
    prompt: "secret-inline-prompt",
    system_prompt: "secret-system-prompt",
    user_prompt: "secret-user-prompt",
    instructions: "secret-instructions",
    headers: { authorization: "secret-raw-headers" },
    previous_response_id: "resp_parent",
    prompt_cache_options: { comparison_response_id: "resp_compare" },
  } as never);
  assert.equal(reqSummary.requested_model, "gpt-6.5-preview-2027-01-01");
  assert.equal(reqSummary.previous_response_id, "resp_parent");
  assert.equal(reqSummary.has_previous_response_id, true);
  assert.equal(reqSummary.comparison_response_id, "resp_compare");
  assert.equal(reqSummary.has_comparison_response_id, true);
  assert.deepEqual(reqSummary.request_extra, {
    custom_flag: true,
    custom_ratio: 0.75,
    custom_tag: "canary-short-tag-ok",
    prompt_version: "2026-12-07",
    prompt_cache_extension: true,
    custom_long: { type: "string", utf8_bytes: Buffer.byteLength(longText) },
    custom_multiline: {
      type: "string",
      utf8_bytes: Buffer.byteLength(multilineText),
      multiline: true,
    },
    custom_list: { type: "array", item_count: 130 },
    custom_obj: { type: "object", key_count: 2 },
  });
  const resSummary = summarizeResponsesCall(
    {
      id: "resp_future_01",
      model: "gpt-6.5-preview-2027-01-01",
      status: "completed",
      output: [],
      output_text: "must-never-leak-output-text",
      provider_region: "ap-northeast-1",
      cache_score: 42,
      experimental_body: longText,
      api_key_echo: "sk-must-be-stripped",
    } as never,
    { kind: "agent_loop" },
  );
  assert.equal(resSummary.response_id, "resp_future_01");
  assert.equal(resSummary.has_response_id, true);
  assert.equal(resSummary.model, "gpt-6.5-preview-2027-01-01");
  assert.deepEqual(resSummary.response_extra, {
    provider_region: "ap-northeast-1",
    cache_score: 42,
    experimental_body: {
      type: "string",
      utf8_bytes: Buffer.byteLength(longText),
    },
  });
  const serialized = JSON.stringify({ reqSummary, resSummary });
  assert.ok(!serialized.includes("canary-long-"));
  assert.ok(!serialized.includes("line1-canary"));
  assert.ok(!serialized.includes("hidden"));
  assert.ok(!serialized.includes("private-array-value"));
  for (const canary of ["secret-prompt-text", "secret-inline-prompt", "secret-system-prompt",
    "secret-user-prompt", "secret-instructions", "secret-raw-headers"]) assert.ok(!serialized.includes(canary));
  assert.ok(!serialized.includes("must-never-leak-output-text"));
  assert.ok(!serialized.includes("sk-must-be-stripped"));
});

test("build failure before network records request_sent=false and outcome=build_error", async () => {
  const { observeResponsesCall } = await import("../src/models");
  const attributes: Record<string, unknown> = {};
  const tracing = {
    enterSpan<T>(_name: string, work: (span: unknown) => T): T {
      return work({
        setAttributes: (values: object) => Object.assign(attributes, values),
        setAttribute: (k: string, v: unknown) => {
          attributes[k] = v;
        },
        setStatus() {},
      });
    },
  } as unknown as Tracing;
  const boom = new Error("request build boom");
  const diagnostics: { kind: "fact_extraction"; snapshot?: any } = {
    kind: "fact_extraction",
  };
  await assert.rejects(
    observeResponsesCall(tracing, {}, diagnostics, async () => {
      throw boom;
    }),
    (e) => e === boom,
  );
  assert.equal(attributes.request_sent, false);
  assert.equal(attributes.outcome, "build_error");
  assert.equal(diagnostics.snapshot?.request_sent, false);
  assert.equal(diagnostics.snapshot?.outcome, "build_error");
});

test("resolveOpenAITransport distinguishes direct, compatible, and cloudflare_relay without leaking URLs", async () => {
  const { resolveOpenAITransport } = await import("../src/models");
  const base = { db: {} as Runtime["db"], deadline: Date.now() + 1000 };
  assert.equal(
    resolveOpenAITransport({ ...base, env: { OPENAI_API_KEY: "k" } }),
    "openai_direct",
  );
  assert.equal(
    resolveOpenAITransport({
      ...base,
      env: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "https://gw.invalid/v1" },
    }),
    "openai_compatible",
  );
  assert.equal(
    resolveOpenAITransport({
      ...base,
      modelFetch: fetch,
      env: { OPENAI_API_KEY: "k", OPENAI_TRANSPORT: "vpc" } as Runtime["env"],
    }),
    "cloudflare_relay",
  );
});

test("structured format schema and prompt_cache_key stay stripped while echoed gateway controls and optional embedding params project verbatim", async (t) => {
  const {
    summarizeResponsesRequest,
    summarizeResponsesCall,
    summarizeEmbeddingRequest,
    emitStructuredLog,
  } = await import("../src/observability");
  const req = summarizeResponsesRequest({
    model: "gpt-6.5-preview-2027-01-01",
    input: "hi",
    store: false,
    prompt_cache_key: "canary-cache-key-secret",
    user: "canary-user-id",
    safety_identifier: "canary-safety-identifier",
    metadata: { request: "canary-request-metadata" },
    tool_choice: { type: "function", name: "finish_facts" },
    text: {
      verbosity: "low",
      format: {
        type: "json_schema",
        name: "fact_result",
        strict: true,
        description: "canary-schema-desc",
        schema: { type: "object", properties: { secret: { type: "string" } } },
      },
    },
    tools: [
      {
        type: "function",
        name: "finish_facts",
        strict: true,
        description: "canary-tool-desc",
        parameters: { type: "object", properties: { canaryProp: { type: "string" } } },
      },
    ],
  } as never);
  assert.equal(req.has_prompt_cache_key, true);
  assert.equal(req.has_user, true);
  assert.equal(req.has_safety_identifier, true);
  assert.deepEqual(req.tool_choice, { type: "function", name: "finish_facts" });
  assert.equal(req.requested_text_format_type, "json_schema");
  assert.equal(req.requested_text_format_name, "fact_result");
  assert.equal(req.requested_text_format_strict, true);
  assert.deepEqual(req.tool_names, ["finish_facts"]);
  assert.equal(req.strict_tool_count, 1);

  const res = summarizeResponsesCall(
    {
      id: "resp_gw_echo",
      status: "completed",
      model: "compat/model-v2:latest",
      store: true,
      context_management: [{ type: "compaction", compact_threshold: 128000 }],
      tool_choice: { type: "function", name: "finish_facts" },
      output: [],
      moderation: { private_value: "canary-moderation" },
      billing: "canary-billing-details",
    } as never,
    { kind: "agent_loop" },
  );
  assert.equal(res.response_store, true);
  assert.deepEqual(res.response_context_management_types, ["compaction"]);
  assert.equal(res.response_compact_threshold, 128000);
  assert.deepEqual(res.response_tool_choice, {
    type: "function",
    name: "finish_facts",
  });

  const jina = summarizeEmbeddingRequest(
    "jina",
    {
      model: "jina-embeddings-v4",
      task: "retrieval.passage",
      dimensions: 1536,
      embedding_type: "float",
      late_chunking: true,
      normalized: true,
      truncate: true,
    },
    ["abc"],
  );
  assert.equal(jina.embedding_type, "float");
  assert.equal(jina.late_chunking, true);
  assert.equal(jina.normalized, true);

  const ollama = summarizeEmbeddingRequest(
    "ollama",
    {
      model: "nomic-embed-text:latest",
      truncate: true,
      dimensions: 1536,
      keep_alive: "5m",
      options: { num_ctx: 4096, temperature: 0 },
    },
    ["abc"],
  );
  assert.equal(ollama.keep_alive, "5m");
  assert.deepEqual(ollama.options, { num_ctx: 4096, temperature: 0 });

  const serialized = JSON.stringify({ req, res });
  for (const canary of [
    "canary-cache-key-secret",
    "canary-user-id",
    "canary-safety-identifier",
    "canary-request-metadata",
    "canary-moderation",
    "canary-billing-details",
    "canary-schema-desc",
    "canary-tool-desc",
    "canaryProp",
  ]) {
    assert.ok(!serialized.includes(canary), canary);
  }

  // Verify >16 KiB log payloads split with part_index / part_count and preserve all keys.
  const chunks: Array<Record<string, unknown>> = [];
  t.mock.method(console, "info", (raw: unknown) => {
    assert.ok(Buffer.byteLength(String(raw), "utf8") <= 16384);
    chunks.push(JSON.parse(String(raw)));
  });
  const wide: Record<string, unknown> = {
    event: "provider.call",
    provider_call_id: "call-wide-1",
    kind: "agent_loop",
    project_id: "p",
    operation_id: "op",
    outcome: "ok",
  };
  for (let i = 0; i < 120; i++) wide[`field_${i}`] = "v".repeat(200);
  const details = Object.fromEntries(
    Array.from({ length: 1000 }, (_, i) => [`future_nested_usage_${i}`, i]),
  );
  wide.usage_extra = { deep_details: { next_details: details } };
  const spanValues: Record<string, unknown> = {};
  const tracing = {
    enterSpan: (_name: string, work: (span: object) => unknown) => work({
      setAttributes: (values: object) => Object.assign(spanValues, values),
    }),
  } as unknown as Tracing;
  await inSpan(tracing, "memoia.model", {}, async (span) => {
    span?.setAttributes({ ...wide, ["k".repeat(129)]: true, over_value: "😀".repeat(65), empty: "" });
  });
  assert.equal(spanValues.provider_call_id, wide.provider_call_id);
  assert.equal(spanValues.outcome, "ok");
  assert.equal(spanValues.span_fields_omitted, true);
  assert.ok(Object.keys(spanValues).length <= 64);
  assert.ok(Buffer.byteLength(JSON.stringify(spanValues)) <= 8192);
  for (const [key, value] of Object.entries(spanValues)) {
    assert.ok(Buffer.byteLength(key) <= 128);
    if (typeof value === "string") assert.ok(value.length > 0 && Buffer.byteLength(value) <= 256);
  }
  emitStructuredLog(wide);
  assert.ok(chunks.length >= 2);
  const merged: Record<string, unknown> = {};
  const mergedDetails: Record<string, unknown> = {};
  for (const [idx, chunk] of chunks.entries()) {
    assert.equal(chunk.part_index, idx + 1);
    assert.equal(chunk.part_count, chunks.length);
    assert.equal(chunk.provider_call_id, "call-wide-1");
    assert.equal(chunk.outcome, "ok");
    const fragment = chunk.usage_extra as {
      deep_details?: { next_details?: Record<string, number> };
    } | undefined;
    Object.assign(mergedDetails, fragment?.deep_details?.next_details);
    Object.assign(merged, chunk);
  }
  for (let i = 0; i < 120; i++) assert.equal(merged[`field_${i}`], "v".repeat(200));
  assert.deepEqual(mergedDetails, details);
});

test("embedding logs follow the final Span attribute count and encoded byte budget", async (t) => {
  const { embeddings } = await import("../src/models");
  const logs: Record<string, unknown>[] = [];
  const spans: Record<string, unknown>[] = [];
  t.mock.method(console, "info", (raw: string) => logs.push(JSON.parse(raw)));
  const tracing = {
    enterSpan: (_name: string, work: (span: unknown) => unknown) => work({
      setAttributes: (values: Record<string, unknown>) => spans.push(values),
    }),
  } as unknown as Tracing;
  let extra: Record<string, unknown> = {};
  const runtime = {
    db: { query: async () => ({ rows: [{ profile_config: null }] }) },
    env: { OPENAI_API_KEY: "secret-canary" },
    deadline: Date.now() + 30_000,
    tracing,
    modelFetch: async () => Response.json({
      ...extra, data: [{ index: 0, embedding: Array(1536).fill(0.123456789) }],
      usage: { prompt_tokens: 7, total_tokens: 7, future_tokens: 0 },
    }),
  } as unknown as Runtime;
  const run = async (fields: Record<string, unknown>) => {
    extra = fields;
    await embeddings(runtime, "p", ["private-canary"], "document");
    return spans.at(-1)!;
  };
  const spare = 64 - Object.keys(await run({})).length;
  const additions = (count: number, value: unknown) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`field_${i}`, value]));
  const exact = await run(additions(spare, false));
  assert.equal(Object.keys(exact).length, 64);
  assert.equal(exact.span_fields_omitted, undefined);
  assert.equal(logs.length, 0);
  const bytes = additions(16, '"'.repeat(256));
  assert.ok(Object.keys(bytes).length <= spare);
  for (const fields of [additions(spare + 1, 0), bytes, { ["界".repeat(44)]: true }]) {
    const span = await run(fields);
    assert.equal(span.span_fields_omitted, true);
    assert.equal(logs.length, 1);
    const log = logs.pop()!;
    assert.equal(log.event, "provider.call");
    assert.equal(log.span_fields_omitted, true);
    assert.equal(log.provider_call_id, span.provider_call_id);
    assert.deepEqual(log.response_extra, fields);
    assert.deepEqual(log.usage_extra, { future_tokens: 0 });
    assert.equal(log.requested_dimensions, 1536);
    assert.ok(!/canary|0\.123456789/.test(JSON.stringify({ log, span })));
  }
  const errors: Record<string, unknown>[] = [];
  t.mock.method(console, "error", (raw: string) => errors.push(JSON.parse(raw)));
  runtime.tracing = {
    enterSpan: (_name: string, work: (span: unknown) => unknown) => work({
      setAttributes() { throw new Error("private-canary"); },
    }),
  } as unknown as Tracing;
  extra = {};
  const result = await embeddings(runtime, "p", ["private-canary"], "query");
  assert.equal(result[0].length, 1536);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].span_capture_failed, true);
  assert.equal(errors[0].outcome, "ok");
  assert.ok(!JSON.stringify(errors).includes("canary"));
});
