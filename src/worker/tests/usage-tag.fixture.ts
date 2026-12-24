import assert from "node:assert/strict";
import test from "node:test";
import type { QueryResultRow } from "pg";
import { createApp } from "../src/http";
import { flushBlob } from "../src/fact-flush";
import { flush } from "../src/maintenance";
import { embeddings, recordUsage, recordUsageOnce } from "../src/models";
import { handleFactTerminalResponse, createInitialFactTurn } from "../src/fact-background";
import { handleMaintenanceTerminalResponse, createInitialMaintenanceTurn } from "../src/maintenance-background";
import { MaintenanceContext } from "../src/maintenance";
import { References } from "../src/maintenance-agent";
import { createRuntime, withUsageTag, type Runtime } from "../src/runtime";
import { listUsageEvents, normalizeUsageTag, parseUsageTag } from "../src/usage";
import { reconcileBackgroundTasks } from "../src/background-runtime";
import { Database } from "../src/db";
import { SourceError } from "../src/errors";
import type { ModelConfig } from "../src/models";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const BLOB_UUID = "33333333-3333-4333-8333-333333333333";
const SOURCE_UUID = "44444444-4444-4444-8444-444444444444";
const APPEND_ID = "55555555-5555-4555-8555-555555555555";
const TASK_ID = "66666666-6666-4666-8666-666666666666";
const SECRET = `sk-${PROJECT_ID}-localonly`;

const sampleConfig: ModelConfig = {
  llm_model: "gpt-6-luna",
  reasoning_effort: "high",
  fact_llm_model: "gpt-6.1-terra",
  fact_reasoning_effort: "none",
  fact_temperature: 0.2,
  language: "en",
  use_timezone: "UTC",
  embedding_provider: "openai",
  embedding_model: "text-embedding-3-large",
  embedding_dim: 1536,
  embedding_batch_size: 64,
  embedding_max_token_size: 8192,
  enable_event_embedding: true,
  profile_topics: [],
  event_tag_definitions: [],
} as unknown as ModelConfig;

function makeMockDb(
  handler: (sql: string, values?: unknown[]) => { rows?: QueryResultRow[]; rowCount?: number } | Promise<{ rows?: QueryResultRow[]; rowCount?: number }>,
) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  const db: {
    query<T extends QueryResultRow>(sql: string, values?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
    transaction<T>(fn: (tx: typeof db) => Promise<T>): Promise<T>;
    close(): Promise<void>;
  } = {
    async query<T extends QueryResultRow>(sql: string, values?: unknown[]) {
      calls.push({ sql, values });
      const res = await handler(sql, values);
      const rows = (res.rows ?? []) as T[];
      return { rows, rowCount: res.rowCount ?? rows.length };
    },
    async transaction<T>(fn: (tx: typeof db) => Promise<T>): Promise<T> {
      return fn(db);
    },
    async close() {},
  };
  return { db: db as unknown as Database, calls };
}

function makeRuntime(db: Database, envOverrides: Record<string, string | undefined> = {}): Runtime {
  return {
    db,
    ownsDatabase: false,
    env: {
      OPENAI_API_KEY: "sk-test-key",
      MAINTENANCE_ENABLED: "false",
      ...envOverrides,
    },
    deadline: Date.now() + 60_000,
  };
}

test("parseUsageTag and normalizeUsageTag enforce ^[a-z0-9_-]{1,32}$", () => {
  assert.equal(parseUsageTag(undefined), undefined);
  assert.equal(parseUsageTag(null), undefined);
  assert.equal(parseUsageTag("a"), "a");
  assert.equal(parseUsageTag("backfill"), "backfill");
  assert.equal(parseUsageTag("hist_import-2026"), "hist_import-2026");
  assert.equal(parseUsageTag("a".repeat(32)), "a".repeat(32));

  for (const invalid of ["", "Backfill", "a b", "a/b", "a.b", "a".repeat(33), 123, {}]) {
    assert.equal(normalizeUsageTag(invalid), undefined);
    assert.throws(
      () => parseUsageTag(invalid),
      (error: unknown) => error instanceof SourceError && error.status === 422 && error.code === "invalid_input",
    );
  }
});

test("HTTP validators reject malformed usage_tag with 422 on both flush endpoints", async () => {
  const { db, calls } = makeMockDb((sql) => {
    if (sql.includes("FROM memoia.projects")) {
      return {
        rows: [{
          project_id: PROJECT_ID,
          project_secret: SECRET,
          status: "active",
          key_id: null,
          scopes: ["read", "write", "admin"],
        }],
      };
    }
    return { rows: [] };
  });
  const app = createApp((env, signal) => createRuntime(env, signal, db));
  const headers = {
    Authorization: `Bearer ${SECRET}`,
    "Content-Type": "application/json",
  };
  for (const badTag of ["", "UPPER", "has space", "bad/tag", "a".repeat(33), 42]) {
    const r1 = await app.request(
      `/api/users/${USER_ID}/blobs/flush?blob_id=sess-1`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotency_key: "ff:bad",
          append_operation_ids: [APPEND_ID],
          usage_tag: badTag,
        }),
      },
      { OPENAI_API_KEY: "fixture" },
    );
    assert.equal(r1.status, 422, `blobs/flush should reject ${JSON.stringify(badTag)}`);
    const r2 = await app.request(
      `/api/users/${USER_ID}/flush`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotency_key: "mf:bad",
          usage_tag: badTag,
        }),
      },
      { OPENAI_API_KEY: "fixture" },
    );
    assert.equal(r2.status, 422, `flush should reject ${JSON.stringify(badTag)}`);
  }
  assert.equal(
    calls.filter((c) => c.sql.includes("memoia.memory_operations")).length,
    0,
  );
});

test("flushBlob persists usage_tag in request and biz_params, and excludes it from request_hash", async () => {
  const operations = new Map<string, QueryResultRow>();
  const tasks = new Map<string, QueryResultRow>();
  const { db } = makeMockDb((sql, values = []) => {
    if (sql.includes("SELECT * FROM memoia.memory_operations WHERE user_id=$1 AND project_id=$2 AND idempotency_key=$3")) {
      const existing = [...operations.values()].find((o) => o.idempotency_key === values[2]);
      return { rows: existing ? [existing] : [] };
    }
    if (sql.includes("FROM memoia.memory_operations a JOIN memoia.memory_blobs b")) {
      return {
        rows: [{
          id: APPEND_ID,
          fact_flush_id: null,
          status: "staged",
          generation: 0,
          error_code: null,
          internal_id: BLOB_UUID,
          source_id: SOURCE_UUID,
        }],
      };
    }
    if (sql.includes("INSERT INTO memoia.memory_operations")) {
      const row = {
        id: values[0] as string,
        user_id: values[1],
        project_id: values[2],
        idempotency_key: values[3],
        kind: "fact_flush",
        request_hash: values[4],
        request: JSON.parse(String(values[5])),
        source_id: values[6],
        blob_id: values[7],
        external_id: "sess-1",
        status: "processing",
        result: null,
        error: null,
      };
      operations.set(row.id, row);
      return { rows: [row] };
    }
    if (sql.includes("UPDATE memoia.memory_operations a") && sql.includes("SET fact_flush_id=$1")) {
      return { rows: [{ id: APPEND_ID }], rowCount: 1 };
    }
    if (sql.includes("queue_tasks") && sql.includes("INSERT INTO")) {
      const row = {
        id: (values[11] ?? values[0]) as string,
        request_key: values[0],
        business_key: values[1],
        execution_mode: values[2],
        type: values[3],
        biz_params: JSON.parse(String(values[4])),
        user_id: values[5],
        operation_id: values[6],
        execution_state: values[7] ? JSON.parse(String(values[7])) : null,
        status: "pending",
        run_attempts: 0,
        failure_count: 0,
        result_code: null,
        result: null,
        last_failure: null,
        lease_id: null,
        lease_expires_at: null,
        next_run_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      };
      tasks.set(row.id, row);
      return { rows: [row] };
    }
    if (sql.includes("FROM memoia.memory_operations o") && sql.includes("JOIN memoia.queue_tasks")) {
      const op = operations.get(values[0] as string) ?? [...operations.values()][0];
      const task = op ? tasks.get(op.id) : undefined;
      return {
        rows: op && task
          ? [{
              ...op,
              task_status: task.status,
              task_result: task.result,
              task_result_code: task.result_code,
              task_last_failure: null,
              task_execution_mode: task.execution_mode,
              lease_owner: null,
              lease_until: null,
              attempts: 0,
              available_at: null,
            }]
          : [],
      };
    }
    return { rows: [], rowCount: 0 };
  });

  const runtime = makeRuntime(db);
  const scope = { userId: USER_ID, projectId: PROJECT_ID };
  const first = await flushBlob(runtime, scope, "sess-1", {
    idempotency_key: "ff:tag-test",
    append_operation_ids: [APPEND_ID],
    usage_tag: "backfill",
  });
  const storedOp = operations.get(first.operation_id)!;
  const storedTask = tasks.get(first.operation_id)!;
  assert.equal(storedOp.request.usage_tag, "backfill");
  assert.equal(storedTask.biz_params.usage_tag, "backfill");

  // Replaying with a different tag, null, or omitted must NOT trigger 409 idempotency_conflict
  for (const variant of [{ usage_tag: "other" }, { usage_tag: null }, {}]) {
    const replay = await flushBlob(runtime, scope, "sess-1", {
      idempotency_key: "ff:tag-test",
      append_operation_ids: [APPEND_ID],
      ...variant,
    });
    assert.equal(replay.operation_id, first.operation_id);
  }
  // Original tag remains intact
  assert.equal(operations.get(first.operation_id)!.request.usage_tag, "backfill");
  assert.equal(tasks.get(first.operation_id)!.biz_params.usage_tag, "backfill");

  // Untagged flush omits usage_tag cleanly
  const untagged = await flushBlob(runtime, scope, "sess-1", {
    idempotency_key: "ff:no-tag",
    append_operation_ids: [APPEND_ID],
    usage_tag: null,
  });
  assert.equal(Object.hasOwn(operations.get(untagged.operation_id)!.request, "usage_tag"), false);
  assert.equal(Object.hasOwn(tasks.get(untagged.operation_id)!.biz_params, "usage_tag"), false);
});

test("flush/seal inherits usage_tag from sealed fact_flush changes and lets explicit tag override", async () => {
  const scenarios = [
    {
      name: "inherits backfill across mixed tagged and untagged changes",
      key: "mf:inherit",
      explicitTag: undefined as string | null | undefined,
      blobs: [{
        id: BLOB_UUID,
        external_id: "sess-1",
        row_version: "100",
        maintenance_effort: null,
        efforts: null,
        usage_tags: { "2": "backfill" },
        paged: true,
        fact_changes: [
          { kind: "added", fact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", version: 2 },
          { kind: "added", fact_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", version: 3 },
        ],
      }],
      expectedTag: "backfill",
    },
    {
      name: "explicit tag overrides inherited fact_flush tag",
      key: "mf:override",
      explicitTag: "manual_run",
      blobs: [{
        id: BLOB_UUID,
        external_id: "sess-1",
        row_version: "101",
        maintenance_effort: null,
        efforts: null,
        usage_tags: { "2": "backfill" },
        paged: true,
        fact_changes: [
          { kind: "added", fact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", version: 2 },
        ],
      }],
      expectedTag: "manual_run",
    },
    {
      name: "all-untagged batch omits usage_tag",
      key: "mf:none",
      explicitTag: null,
      blobs: [{
        id: BLOB_UUID,
        external_id: "sess-1",
        row_version: "102",
        maintenance_effort: null,
        efforts: null,
        usage_tags: null,
        paged: true,
        fact_changes: [
          { kind: "added", fact_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", version: 2 },
        ],
      }],
      expectedTag: undefined,
    },
    {
      name: "noop change does not inherit tag",
      key: "mf:noop",
      explicitTag: undefined,
      blobs: [{
        id: BLOB_UUID,
        external_id: "sess-1",
        row_version: "103",
        maintenance_effort: null,
        efforts: null,
        usage_tags: { "2": "backfill" },
        paged: true,
        fact_changes: [
          { kind: "noop", version: 2 },
        ],
      }],
      expectedTag: undefined,
    },
  ];

  for (const sc of scenarios) {
    const operations = new Map<string, QueryResultRow>();
    const tasks = new Map<string, QueryResultRow>();
    const { db, calls } = makeMockDb((sql, values = []) => {
      if (sql.includes("SELECT * FROM memoia.memory_operations WHERE user_id=$1 AND project_id=$2 AND idempotency_key=$3")) {
        const existing = [...operations.values()].find((o) => o.idempotency_key === values[2]);
        return { rows: existing ? [existing] : [] };
      }
      if (sql.includes("FROM memoia.memory_blobs b") && sql.includes("prior.usage_tags")) {
        return { rows: sc.blobs };
      }
      if (sql.includes("FROM memoia.memory_facts")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO memoia.memory_operations")) {
        const row = {
          id: values[2] as string,
          user_id: values[0],
          project_id: values[1],
          idempotency_key: values[3],
          kind: "flush",
          request_hash: values[4],
          request: JSON.parse(String(values[5])),
          status: values[6],
          result: values[7] ? JSON.parse(String(values[7])) : null,
          error: values[8] ? JSON.parse(String(values[8])) : null,
          attempts: 0,
          available_at: null,
        };
        operations.set(row.id, row);
        return { rows: [row] };
      }
      if (sql.includes("queue_tasks") && sql.includes("INSERT INTO")) {
        const row = {
          id: (values[11] ?? values[0]) as string,
          request_key: values[0],
          business_key: values[1],
          execution_mode: values[2],
          type: values[3],
          biz_params: JSON.parse(String(values[4])),
          user_id: values[5],
          operation_id: values[6],
          execution_state: values[7] ? JSON.parse(String(values[7])) : null,
          status: "pending",
          run_attempts: 0,
          failure_count: 0,
          result_code: null,
          result: null,
          last_failure: null,
          lease_id: null,
          lease_expires_at: null,
          next_run_at: new Date(),
          created_at: new Date(),
          updated_at: new Date(),
        };
        tasks.set(row.id, row);
        return { rows: [row] };
      }
      if (sql.includes("UPDATE memoia.memory_blobs b")) {
        return { rows: [], rowCount: sc.blobs.length };
      }
      if (sql.includes("FROM memoia.memory_operations o") && sql.includes("JOIN memoia.queue_tasks")) {
        const op = operations.get(values[0] as string) ?? [...operations.values()][0];
        const task = op ? tasks.get(op.id) : undefined;
        return {
          rows: op && task
            ? [{
                ...op,
                task_status: task.status,
                task_result: task.result,
                task_result_code: task.result_code,
                task_last_failure: null,
                task_execution_mode: task.execution_mode,
                lease_owner: null,
                lease_until: null,
                attempts: 0,
                available_at: null,
              }]
            : [],
        };
      }
      return { rows: [], rowCount: 0 };
    });

    const runtime = makeRuntime(db);
    const scope = { userId: USER_ID, projectId: PROJECT_ID };
    const created = await flush(runtime, scope, sc.key, sc.explicitTag);
    const op = operations.get(created.operation_id)!;
    const task = tasks.get(created.operation_id)!;

    assert.ok(
      calls.some((c) => c.sql.includes("prior.usage_tags") && c.sql.includes("page.all_versions")),
      `${sc.name}: seal query must join usage_tags using all_versions`,
    );
    if (sc.expectedTag === undefined) {
      assert.equal(Object.hasOwn(op.request, "usage_tag"), false, `${sc.name}: op.request should omit usage_tag`);
      assert.equal(Object.hasOwn(task.biz_params, "usage_tag"), false, `${sc.name}: biz_params should omit usage_tag`);
    } else {
      assert.equal(op.request.usage_tag, sc.expectedTag, `${sc.name}: op.request.usage_tag mismatch`);
      assert.equal(task.biz_params.usage_tag, sc.expectedTag, `${sc.name}: biz_params.usage_tag mismatch`);
    }

    // Replaying with a different tag reuses the original receipt with no 409 conflict
    const replay = await flush(runtime, scope, sc.key, "different_tag");
    assert.equal(replay.operation_id, created.operation_id, `${sc.name}: replay must return same operation`);
    assert.equal(op.request.usage_tag, sc.expectedTag, `${sc.name}: replay must not mutate original tag`);
  }
});

test("recordUsage, recordUsageOnce, and embeddings attach usage_tag only when set", async () => {
  const insertedUsages: Record<string, unknown>[] = [];
  const { db } = makeMockDb((sql, values = []) => {
    if (sql.includes("INSERT INTO memoia.usage_events")) {
      insertedUsages.push(JSON.parse(String(values[3])));
      return { rows: [{ id: values[4] }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO memoia.usages") || sql.includes("memoia.billings")) {
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const baseRuntime = makeRuntime(db);
  const taggedRuntime = withUsageTag(baseRuntime, "backfill");

  await recordUsage(taggedRuntime, PROJECT_ID, { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, "fact_extraction", {
    userId: USER_ID,
    model: "gpt-6.1-terra",
  });
  await recordUsage(baseRuntime, PROJECT_ID, { input_tokens: 10, output_tokens: 5, total_tokens: 15 }, "agent_loop", {
    userId: USER_ID,
    model: "gpt-6-luna",
  });
  await recordUsageOnce(taggedRuntime, PROJECT_ID, "dedup-tagged-1", { input_tokens: 20, output_tokens: 4, total_tokens: 24 }, "agent_loop", {
    userId: USER_ID,
    model: "gpt-6-luna",
  });
  await recordUsageOnce(taggedRuntime, PROJECT_ID, "dedup-override-1", { input_tokens: 20, output_tokens: 4, total_tokens: 24 }, "fact_extraction", {
    userId: USER_ID,
    model: "gpt-6.1-terra",
    usageTag: "manual_override",
  });
  await recordUsageOnce(baseRuntime, PROJECT_ID, "dedup-plain-1", { input_tokens: 20, output_tokens: 4, total_tokens: 24 }, "fact_extraction", {
    userId: USER_ID,
    model: "gpt-6.1-terra",
  });

  const vec = Array.from({ length: 1536 }, () => 0.01);
  const embedFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: vec }],
        model: "text-embedding-3-large",
        usage: { prompt_tokens: 12, total_tokens: 12 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  await embeddings({ ...taggedRuntime, modelFetch: embedFetch }, PROJECT_ID, ["hello"], "document", USER_ID, sampleConfig);
  await embeddings({ ...baseRuntime, modelFetch: embedFetch }, PROJECT_ID, ["world"], "document", USER_ID, sampleConfig);

  assert.equal(insertedUsages.length, 7);
  assert.equal(insertedUsages[0].usage_tag, "backfill");
  assert.equal(Object.hasOwn(insertedUsages[1], "usage_tag"), false);
  assert.equal(insertedUsages[2].usage_tag, "backfill");
  assert.equal(insertedUsages[3].usage_tag, "manual_override");
  assert.equal(Object.hasOwn(insertedUsages[4], "usage_tag"), false);
  assert.equal(insertedUsages[5].kind, "embedding");
  assert.equal(insertedUsages[5].usage_tag, "backfill");
  assert.equal(insertedUsages[6].kind, "embedding");
  assert.equal(Object.hasOwn(insertedUsages[6], "usage_tag"), false);
});

test("listUsageEvents passes through usage_tag when present, omits when absent, and strips external_debit", async () => {
  const { db } = makeMockDb(() => ({
    rows: [
      {
        id: "77777777-7777-4777-8777-777777777771",
        user_id: USER_ID,
        recorded_at: new Date("2026-12-24T00:00:01.000Z"),
        occurred_at: new Date("2026-12-24T00:00:00.000Z"),
        first_recorded_at: new Date("2026-12-24T00:00:01.000Z"),
        usage: {
          kind: "fact_extraction",
          provider: "openai",
          model: "gpt-6.1-terra",
          service_tier: "default",
          input_tokens: 100,
          output_tokens: 20,
          usage_tag: "backfill",
          external_debit: { state: "ok", request_id: "secret", total_usage: 120, request_sent: true, http_status: 200, updated_at: "2026-12-24T00:00:01.000Z" },
        },
      },
      {
        id: "77777777-7777-4777-8777-777777777772",
        user_id: null,
        recorded_at: new Date("2026-12-24T00:00:02.000Z"),
        occurred_at: new Date("2026-12-24T00:00:01.000Z"),
        first_recorded_at: new Date("2026-12-24T00:00:01.000Z"),
        usage: {
          kind: "embedding",
          provider: "openai",
          model: "text-embedding-3-large",
          service_tier: null,
          input_tokens: 8,
          output_tokens: 0,
        },
      },
    ],
  }));

  const page = await listUsageEvents(makeRuntime(db), PROJECT_ID, "2026-12-24", 10);
  assert.equal(page.events.length, 2);
  assert.equal(page.events[0].usage_tag, "backfill");
  assert.equal(Object.hasOwn(page.events[0], "external_debit"), false);
  assert.equal(Object.hasOwn(page.events[1], "usage_tag"), false);
});

test("Background fact/maintenance terminal handlers and pendingSyncErrorUsage reconciliation propagate usage_tag", async () => {
  const insertedUsages: Record<string, unknown>[] = [];
  const { db } = makeMockDb((sql, values = []) => {
    if (sql.includes("INSERT INTO memoia.usage_events")) {
      insertedUsages.push(JSON.parse(String(values[3])));
      return { rows: [{ id: values[4] }], rowCount: 1 };
    }
    if (sql.includes("FROM memoia.queue_tasks t") && sql.includes("DISTINCT ON")) {
      return { rows: [] };
    }
    if (sql.includes("FROM memoia.queue_tasks t") && sql.includes("JOIN memoia.memory_operations o")) {
      return {
        rows: [{
          id: TASK_ID,
          status: "manual",
          lease_id: null,
          project_status: "active",
          forgotten: false,
        }],
      };
    }
    if (sql.includes("p.status AS project_status")) {
      return {
        rows: [{
          project_id: PROJECT_ID,
          user_id: USER_ID,
          project_status: "active",
          forgotten: false,
        }],
      };
    }
    if (sql.includes("queue_tasks") && sql.includes("WHERE t.id=$1")) {
      return {
        rows: [{
          id: TASK_ID,
          request_key: TASK_ID,
          business_key: TASK_ID,
          execution_mode: "background",
          type: "fact_flush",
          biz_params: { project_id: PROJECT_ID, usage_tag: "backfill" },
          user_id: USER_ID,
          operation_id: null,
          status: "manual",
          run_attempts: 1,
          failure_count: 1,
          result_code: "background_usage_unrecorded",
          result: null,
          last_failure: null,
          lease_id: null,
          lease_expires_at: null,
          next_run_at: new Date(),
          created_at: new Date(),
          updated_at: new Date(),
          execution_state: {
            pendingSyncErrorUsage: {
              correlationId: "corr-1",
              kind: "fact_extraction",
              model: "gpt-6.1-terra",
              serviceTier: "flex",
              usage: { input_tokens: 7, output_tokens: 0, total_tokens: 7 },
              fallbackToStandard: false,
            },
          },
        }],
      };
    }
    if (sql.includes("UPDATE memoia.queue_tasks")) {
      return { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 1 };
  });

  const taggedRuntime = withUsageTag(makeRuntime(db, { OPENAI_WEBHOOK_SECRET: "whsec_test" }), "backfill");

  const factTurn = createInitialFactTurn({
    config: sampleConfig,
    appendId: APPEND_ID,
    inputRevision: "0",
    appendGeneration: "0",
  });
  await handleFactTerminalResponse({
    runtime: taggedRuntime,
    scope: { userId: USER_ID, projectId: PROJECT_ID },
    config: sampleConfig,
    turn: factTurn,
    response: {
      id: "resp_fact_1",
      model: "gpt-6.1-terra",
      service_tier: "flex",
      status: "completed",
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
    } as never,
    currentRevision: "0",
    currentAppendGeneration: "0",
    messages: [],
    evidenceMessages: [],
    draft: null,
    saveDraft: async () => {},
    searchMessages: async () => ({ messages: [], next_offset: null }),
  });

  const maintTurn = createInitialMaintenanceTurn({ config: sampleConfig });
  const dummyContext = Object.assign(
    new MaintenanceContext(
      taggedRuntime,
      { userId: USER_ID, projectId: PROJECT_ID, id: TASK_ID, owner: "resp_maint_1", blobIds: [], changes: [] },
      () => {},
    ),
    { config: sampleConfig },
  );
  await handleMaintenanceTerminalResponse({
    runtime: taggedRuntime,
    context: dummyContext,
    refs: new References(),
    turn: maintTurn,
    response: {
      id: "resp_maint_1",
      model: "gpt-6-luna",
      service_tier: "default",
      status: "completed",
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 30, output_tokens: 10, total_tokens: 40 },
    } as never,
  });

  // Also test reconcileBackgroundTasks pendingSyncErrorUsage pulls usage_tag from task.bizParams
  await reconcileBackgroundTasks(
    makeRuntime(db, { MAINTENANCE_ENABLED: "true", OPENAI_WEBHOOK_SECRET: "whsec_test" }),
    10,
  );

  assert.equal(insertedUsages.length, 3);
  assert.equal(insertedUsages[0].kind, "fact_extraction");
  assert.equal(insertedUsages[0].usage_tag, "backfill");
  assert.equal(insertedUsages[1].kind, "agent_loop");
  assert.equal(insertedUsages[1].usage_tag, "backfill");
  assert.equal(insertedUsages[2].kind, "fact_extraction");
  assert.equal(insertedUsages[2].usage_tag, "backfill");
});
