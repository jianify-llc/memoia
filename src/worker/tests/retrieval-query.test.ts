import { test } from "node:test";
import assert from "node:assert/strict";
import { context, queryEvents, queryFacts, search } from "../src/retrieval";
import type { Runtime } from "../src/runtime";

const userId = "00000000-0000-0000-0000-000000000001";
const factId = "00000000-0000-0000-0000-000000000002";
const blobId = "00000000-0000-0000-0000-000000000003";

test("vector fallback warns once per search without exposing queries or credentials", async (t) => {
  const scope = { userId, projectId: "alpha" };
  const input = { query: "private-query-서울", exclude_fact_ids: [factId] };
  const logs: string[] = [];
  t.mock.method(console, "warn", (line: string) => logs.push(line));
  const query = async (sql: string) => {
    if (sql.startsWith("SELECT profile_config")) return { rows: [{ profile_config: null }] };
    if (sql.includes("FROM memoia.users")) return { rows: [{}] };
    return { rows: [] };
  };
  const env = {
    OPENAI_API_KEY: "",
    EMBEDDING_API_KEY: "private-key", EMBEDDING_BASE_URL: "https://fixture.invalid/v1",
    MEMOIA_CONFIG: '{"embedding_provider":"jina"}',
  };
  const runtime = { env, db: { query }, deadline: Date.now() + 30_000 } as unknown as Runtime;
  const sent = t.mock.method(globalThis, "fetch", async () => new Response(input.query, { status: 503 }));
  const empty = { facts: [], events: [], profiles: [] };
  assert.deepEqual(await search({ ...runtime, env: {
    ...env, MEMOIA_CONFIG: '{"enable_event_embedding":false}',
  } }, scope, input), empty);
  assert.equal(sent.mock.callCount(), 0);
  assert.deepEqual(await search(runtime, scope, input), empty);
  sent.mock.mockImplementation(async () => new Response(null, { status: 401 }));
  await assert.rejects(search(runtime, scope, input), { code: "query_configuration", status: 422 });
  assert.deepEqual(await search(runtime, scope, input, true), empty);
  const timer = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 8000 ? timer.signal : timeout(ms));
  sent.mock.mockImplementation(async () => {
    timer.abort(new DOMException(input.query, "TimeoutError"));
    throw timer.signal.reason;
  });
  assert.deepEqual(await search(runtime, scope, input), empty);
  assert.deepEqual(logs.map(line => JSON.parse(line)),
    ["disabled", "upstream_error", "config_rejected", "timeout"].map(reason => ({
      event: "retrieval_vector_degraded", reason, project_id: "alpha",
    })));
});

test("direct retrieval checks the target's vectors in the account read and meters only sent requests", async (t) => {
  const scope = { userId, projectId: "alpha" };
  const checks: Array<{ sql: string; values: unknown[] }> = [];
  const usage: Array<{ kind: string; input_tokens: number | null }> = [];
  let counters = 0, semanticReads = 0;
  let available = false;
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith("SELECT profile_config")) return { rows: [{ profile_config: null }] };
    if (sql.startsWith("SELECT") && sql.includes("FROM memoia.users")) {
      checks.push({ sql, values });
      return { rows: [{ has_vectors: available }] };
    }
    if (sql.startsWith("INSERT INTO memoia.usage_events")) {
      usage.push(JSON.parse(String(values[3])));
      return { rows: [] };
    }
    if (sql.startsWith("INSERT INTO memoia.usage_counters")) {
      counters++;
      return { rows: [] };
    }
    if (sql.includes("OPERATOR")) semanticReads++;
    if (sql.startsWith("SELECT e.id FROM")) return { rows: [{ id: factId }] };
    if (sql.includes("FROM memoia.user_events e")) return { rows: [{ id: factId, event_data: { title: "coffee" } }] };
    if (sql.startsWith("SELECT event_id,fact_id") || sql.startsWith("SELECT f.id") ||
        sql.startsWith("SELECT id,kind")) return { rows: [] };
    throw new Error(sql);
  };
  const env = {
    OPENAI_API_KEY: "",
    EMBEDDING_API_KEY: "fixture", EMBEDDING_BASE_URL: "https://fixture.invalid/v1",
    MEMOIA_CONFIG: '{"embedding_provider":"jina"}',
  };
  const runtime = {
    db: { query, vectorSchema: async () => "public" }, env, deadline: Date.now() + 30_000,
  } as unknown as Runtime;
  const sent = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ index: 0, embedding: Array(1536).fill(0.1) }], usage: { total_tokens: 7 } }),
  );
  const input = { query: "coffee" };
  assert.deepEqual((await queryFacts(runtime, scope, input)).facts, []);
  const lexical = await queryEvents(runtime, scope, input);
  assert.equal(lexical.events[0].event_data.title, "coffee");
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(usage.length, 0);
  assert.equal(counters, 0);
  assert.equal(semanticReads, 0);
  assert.equal(checks.length, 2);
  for (const [i, table] of ["memory_facts", "user_events"].entries()) {
    const check = checks[i];
    assert.deepEqual(check.values, [scope.projectId, userId]);
    assert.ok(check.sql.includes(`FROM memoia.${table}`));
    assert.match(check.sql, /EXISTS[\s\S]+user_id=\$2 AND project_id=\$1[\s\S]+embedding IS NOT NULL/);
    assert.doesNotMatch(check.sql, /content|search_text|event_data|FOR UPDATE/);
  }
  await queryEvents(runtime, scope, { ...input, ids: [factId] });
  assert.deepEqual(checks.at(-1)?.values, [scope.projectId, userId, [factId]]);
  assert.ok(checks.at(-1)?.sql.includes("id=ANY($3::uuid[])"));

  // Missing vectors must not hide a bad local configuration on an existing account.
  const rejected = { code: "query_configuration", status: 422 };
  await assert.rejects(queryEvents({ ...runtime, env: { ...env, EMBEDDING_API_KEY: "" } }, scope, input), rejected);
  await assert.rejects(queryEvents({ ...runtime, env: {
    ...env, MEMOIA_CONFIG: '{"embedding_provider":"jina","embedding_max_token_size":1}',
  } }, scope, { query: "too many tokens" }), rejected);
  await assert.rejects(queryEvents({ ...runtime, signal: AbortSignal.abort() }, scope, input),
    { code: "execution_deadline" });
  assert.equal(sent.mock.callCount(), 0);

  available = true;
  await queryFacts(runtime, scope, input);
  assert.equal(semanticReads, 1);
  assert.equal(counters, 1);
  sent.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  assert.deepEqual(await queryEvents(runtime, scope, input), lexical);
  sent.mock.mockImplementation(async () => new Response(null, { status: 401 }));
  await assert.rejects(queryEvents(runtime, scope, input), rejected);
  assert.equal(sent.mock.callCount(), 3);
  assert.deepEqual(usage.map((row) => [row.kind, row.input_tokens]),
    [["embedding", 7], ["embedding", null], ["embedding", null]]);
  assert.equal(counters, 1);

  // Mixed search still shares one embedding across its two pools. Context
  // can also use legacy events, so neither route should probe a single type.
  available = false;
  sent.mock.mockImplementation(async () =>
    Response.json({ data: [{ index: 0, embedding: Array(1536).fill(0.1) }] }),
  );
  const beforeRequest = t.mock.fn();
  await search(runtime, scope, { ...input, exclude_fact_ids: [factId] }, true, beforeRequest);
  assert.equal(beforeRequest.mock.callCount(), 1);
  assert.equal(sent.mock.callCount(), 4);
  await context(runtime, scope, input);
  assert.equal(sent.mock.callCount(), 5);
  assert.equal(semanticReads, 4);
  for (const { sql } of checks.slice(-2)) assert.doesNotMatch(sql, /EXISTS/);
});

test("fact query scopes both ranking and evidence to one project and honors exclusion before ranking", async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    if (sql.startsWith("SET TRANSACTION")) return { rows: [] };
    if (sql.startsWith("SELECT f.id FROM")) return { rows: [{ id: factId }] };
    if (sql.includes("FROM memoia.memory_facts f"))
      return {
        rows: [
          {
            id: factId,
            blob_id: blobId,
            source_id: "source",
            content: "fact",
            support_groups: [["m1"]],
            topic: null,
            sub_topic: null,
            subject: "user",
            reporter: "user",
            certainty: "asserted",
            revision: "1",
            fact_time: null,
            occurred_at: "2026-01-01T00:00:00Z",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ],
      };
    if (sql.includes("JOIN memoia.memory_messages"))
      return {
        rows: [
          {
            source_id: "source",
            message_id: "m1",
            occurred_at: "2026-01-01T00:00:00Z",
            time_zone: null,
          },
        ],
      };
    throw new Error(sql);
  };
  const runtime = {
    db: { query, transaction: async (fn: any) => fn({ query }) },
  } as unknown as Runtime;
  const result = await queryFacts(
    runtime,
    { userId, projectId: "alpha" },
    { exclude_ids: ["00000000-0000-0000-0000-000000000004"], limit: 10 },
  );
  assert.equal(result.facts.length, 1);
  assert.equal(result.facts[0].evidence.source_messages[0].message_id, "m1");
  const rank = calls.find((c) => c.sql.startsWith("SELECT f.id FROM"))!;
  assert.match(rank.sql, /NOT \(f\.id=ANY/);
  assert.deepEqual(rank.values.slice(0, 2), [userId, "alpha"]);
  const evidence = calls.find((c) =>
    c.sql.includes("JOIN memoia.memory_messages"),
  )!;
  assert.deepEqual(evidence.values, [userId, "alpha", ["source"], ["m1"]]);
  assert.match(evidence.sql, /AND NOT m\.deleted/);
});

test("search without events skips Event reads", async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values });
    if (sql.startsWith("SET TRANSACTION")) return { rows: [] };
    if (sql.startsWith("SELECT profile_config"))
      return { rows: [{ profile_config: null }] };
    if (sql.startsWith("SELECT f.id FROM")) return { rows: [{ id: factId }] };
    if (sql.includes("FROM memoia.memory_facts f"))
      return {
        rows: [
          {
            id: factId,
            blob_id: blobId,
            source_id: "source",
            content: "fact",
            support_groups: [["m1"]],
            topic: null,
            sub_topic: null,
            subject: "user",
            reporter: "user",
            certainty: "asserted",
            revision: "1",
            fact_time: null,
            occurred_at: "2026-01-01T00:00:00Z",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ],
      };
    if (sql.includes("JOIN memoia.memory_messages"))
      return {
        rows: [
          {
            source_id: "source",
            message_id: "m1",
            occurred_at: "2026-01-01T00:00:00Z",
            time_zone: null,
          },
        ],
      };
    if (sql.includes("FROM memoia.user_profiles p")) return { rows: [] };
    throw new Error(sql);
  };
  const runtime = {
    env: { MEMOIA_CONFIG: '{"enable_event_embedding":false}' },
    db: { query, transaction: async (fn: any) => fn({ query }) },
  } as unknown as Runtime;
  const result = await search(
    runtime,
    { userId, projectId: "alpha" },
    { query: "fact", include_events: false },
  );
  assert.equal(result.facts.length, 1);
  assert.deepEqual(result.events, []);
  assert.equal(
    calls.some((c) => c.sql.includes("memoia.user_events")),
    false,
  );
  assert.equal(
    calls.some((c) => c.sql.includes("memoia.memory_event_facts")),
    false,
  );
});

test("search rejects an impossible token budget before reads or embedding", async () => {
  const runtime = {
    db: { query: () => assert.fail("search started database work") },
  } as unknown as Runtime;
  await assert.rejects(
    search(runtime, { userId, projectId: "alpha" }, { query: "fact", max_token_size: 1 }),
    { code: "search_rejected", status: 422 },
  );
});

test("pending fact changes are not presented as current profile proof", async () => {
  const { queryProfiles } = await import("../src/retrieval");
  const profileId = "00000000-0000-0000-0000-000000000005";
  const query = async (sql: string) => {
    if (sql.startsWith("SET TRANSACTION")) return { rows: [] };
    if (sql.startsWith("SELECT p.id")) return { rows: [{ id: profileId }] };
    if (sql.startsWith("SELECT p.*"))
      return {
        rows: [
          {
            id: profileId,
            content: "old profile",
            attributes: { topic: "t", sub_topic: "s", fact_ids: [factId] },
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ],
      };
    if (sql.startsWith("SELECT DISTINCT x.value"))
      return { rows: [{ id: factId }] };
    if (sql.includes("FROM memoia.memory_facts f"))
      return { rows: [{ id: factId, source_id: "source" }] };
    throw new Error(sql);
  };
  const runtime = {
    db: { query, transaction: async (fn: any) => fn({ query }) },
  } as unknown as Runtime;
  const result = await queryProfiles(
    runtime,
    { userId, projectId: "alpha" },
    {},
  );
  assert.equal(result.profiles[0].content, "old profile");
  assert.deepEqual(result.profiles[0].fact_ids, []);
  assert.deepEqual(result.profiles[0].source_ids, []);
});
