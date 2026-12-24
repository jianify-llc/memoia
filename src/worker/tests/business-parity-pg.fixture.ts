import { test } from "node:test";
import assert from "node:assert/strict";
import type { QueryResultRow } from "pg";
import { randomUUID } from "node:crypto";
import { Database } from "../src/db";
import {
  queryFacts,
  queryEvents,
  queryProfiles,
  queryProfilesBatch,
  search,
  context,
} from "../src/retrieval";
import { countTokens } from "../src/models";
import { forgetUser, getHistory, stageImport } from "../src/facts";
import { createUser } from "../src/management";
import { flushBlob } from "../src/fact-flush";
import { flush } from "../src/maintenance";
import { startBackgroundTask } from "../src/background-runtime";
import worker from "../src/index";

const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
const projectId = `parity_${randomUUID()}`,
  otherProject = `parity_${randomUUID()}`;
const userId = randomUUID(),
  otherUser = randomUUID();
const runtime = {
  db,
  env: {
    OPENAI_API_KEY: "local",
    OPENAI_BASE_URL: "https://provider.invalid/v1",
    MAINTENANCE_ENABLED: "true",
    MEMOIA_CONFIG: '{"enable_event_embedding":false}',
  },
  deadline: Date.now() + 120000,
};
const manualRuntime = {
  ...runtime,
  env: { ...runtime.env, MAINTENANCE_ENABLED: "false" },
};
const scope = { userId, projectId };
async function createRows(user: string, project: string) {
  const fact = randomUUID(),
    blob = randomUUID(),
    event = randomUUID(),
    profile = randomUUID();
  await db.query(
    "INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')",
    [user, project],
  );
  await db.query(
    "INSERT INTO memoia.memory_messages(user_id,project_id,source_id,message_id,content_hash,role,occurred_at) VALUES($1,$2,'s','m',repeat('a',64),'user',now())",
    [user, project],
  );
  await db.query(
    "INSERT INTO memoia.memory_blobs(id,user_id,project_id,source_id,message_ids,status) VALUES($3,$1,$2,'s','[\"m\"]','active')",
    [user, project, blob],
  );
  await db.query(
    "INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at) VALUES($3,$1,$2,$4,'hiking','[[\"m\"]]',now())",
    [user, project, fact, blob],
  );
  await db.query(
    "INSERT INTO memoia.user_events(id,user_id,project_id,event_data) VALUES($3,$1,$2,$4::jsonb)",
    [user, project, event, JSON.stringify({ title: "hiking" })],
  );
  await db.query(
    "INSERT INTO memoia.user_profiles(id,user_id,project_id,content,attributes) VALUES($3,$1,$2,'hiking',$4::jsonb)",
    [
      user,
      project,
      profile,
      JSON.stringify({
        topic: "hobby",
        sub_topic: "outdoor",
        fact_ids: [fact],
      }),
    ],
  );
  return { fact, blob, event, profile };
}
try {
  for (const project of [projectId, otherProject])
    await db.query(
      "INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,'local','active')",
      [randomUUID(), project],
    );
  for (const [user, project] of [
    [userId, projectId],
    [otherUser, projectId],
    [userId, otherProject],
  ])
    await db.query("INSERT INTO memoia.users(id,project_id) VALUES($1,$2)", [
      user,
      project,
    ]);
  const own = await createRows(userId, projectId);
  await createRows(otherUser, projectId);
  await createRows(userId, otherProject);
  await test("real PostgreSQL scopes facts, events and profiles by user/project and excludes IDs before limiting", async () => {
    const inputs = [
      { kind: "facts", id: own.fact, run: queryFacts },
      { kind: "events", id: own.event, run: queryEvents },
      { kind: "profiles", id: own.profile, run: queryProfiles },
    ] as const;
    for (const { kind, id, run } of inputs) {
      const result = await run(runtime, scope, { limit: 1 });
      assert.deepEqual(
        result[kind].map((row: { id: string }) => row.id),
        [id],
        kind,
      );
      const excluded = await run(runtime, scope, {
        limit: 1,
        exclude_ids: [id],
      });
      assert.deepEqual(
        excluded[kind],
        [],
        `${kind}: exclusion must not return other scopes`,
      );
    }
  });
  await test("real PostgreSQL queryProfilesBatch executes combined exact filters, overlapping groups, exclusions, and isolation", async () => {
    const prefId = randomUUID(),
      detailId = randomUUID();
    await db.query(
      `INSERT INTO memoia.user_profiles(id,user_id,project_id,content,attributes,updated_at) VALUES
        ($1,$3,$4,'prefers concise answers',$5::jsonb,now() - interval '1 day'),
        ($2,$3,$4,'indoor bouldering',$6::jsonb,now() + interval '1 second')`,
      [
        prefId,
        detailId,
        userId,
        projectId,
        JSON.stringify({ topic: "interests_hobbies", sub_topic: "interaction_preferences" }),
        JSON.stringify({ topic: "hobby", sub_topic: "indoor" }),
      ],
    );
    try {
      const batch = await queryProfilesBatch(runtime, scope, {
        queries: [
          {
            key: "combined",
            topics: ["hobby", "interests_hobbies"],
            sub_topics: ["outdoor", "interaction_preferences"],
          },
          {
            key: "overlap_excluded",
            topics: ["hobby"],
            exclude_ids: [own.profile.toUpperCase()],
          },
          { key: "overlap_all", topics: ["hobby"] },
          { key: "empty", sub_topics: ["nonexistent"] },
        ],
      });
      assert.deepEqual(
        batch.results.map((g) => g.key),
        ["combined", "overlap_excluded", "overlap_all", "empty"],
      );
      assert.deepEqual(
        batch.results[0].profiles.map((p) => p.id),
        [own.profile, prefId],
      );
      assert.deepEqual(
        batch.results[1].profiles.map((p) => p.id),
        [detailId],
      );
      assert.deepEqual(
        batch.results[2].profiles.map((p) => p.id),
        [detailId, own.profile],
      );
      assert.deepEqual(batch.results[3].profiles, []);
      for (const group of batch.results) {
        for (const item of group.profiles) {
          assert.deepEqual(Object.keys(item).sort(), [
            "content",
            "id",
            "sub_topic",
            "topic",
            "updated_at",
          ]);
        }
      }
    } finally {
      await db.query("DELETE FROM memoia.user_profiles WHERE id = ANY($1::uuid[])", [
        [prefId, detailId],
      ]);
    }
  });
  await test("search and context default budgets retain a complete entry above the old limits", async () => {
    const large = "hiking ".repeat(2400).trim();
    assert.ok(countTokens(large) > 2000 && countTokens(large) < 3000);
    await db.query(
      "UPDATE memoia.memory_facts SET content=$2::text,search_text=$2::text WHERE id=$1",
      [own.fact, large],
    );
    try {
      const found = await search(runtime, scope, {
        query: "hiking",
        include_events: false,
      });
      const result = found.facts.find((f) => f.id === own.fact);
      assert.ok(
        countTokens(JSON.stringify(found)) > 4000,
        "search full bundle exceeds old limit",
      );
      assert.ok(result?.content === large, "search preserves entire fact");
      const contextual = await context(runtime, scope, {});
      assert.ok(
        contextual.entries.some((entry) => entry.includes(large)),
        "context preserves entire fact",
      );
      const small = await context(runtime, scope, { max_token_size: 500 });
      assert.ok(small.entries.every((entry) => !entry.includes(large)));
    } finally {
      await db.query(
        "UPDATE memoia.memory_facts SET content='hiking',search_text=NULL WHERE id=$1",
        [own.fact],
      );
    }
  });
  await test("history removes only entries whose supporting fact is no longer valid", async () => {
    const invalid = {
      id: randomUUID(),
      content: "removed",
      topic: "hobby",
      sub_topic: "one",
      fact_ids: [own.fact],
      _impact_fact_ids: [own.fact],
    };
    const independent = {
      id: randomUUID(),
      content: "unaffected",
      topic: "hobby",
      sub_topic: "two",
      fact_ids: [],
      _impact_fact_ids: [],
    };
    await db.query(
      "INSERT INTO memoia.memory_profile_revisions(id,user_id,project_id,profiles,added,removed) VALUES($1,$2,$3,$4::jsonb,$4::jsonb,$4::jsonb)",
      [randomUUID(), userId, projectId, JSON.stringify([invalid, independent])],
    );
    assert.equal(
      ((await getHistory(runtime, scope))[0].profiles as unknown[]).length,
      2,
    );
    await db.query("DELETE FROM memoia.memory_facts WHERE id=$1", [own.fact]);
    const history = (await getHistory(runtime, scope))[0];
    for (const field of ["profiles", "added", "removed"] as const)
      assert.deepEqual(
        (history[field] as any[]).map((row) => row.content),
        ["unaffected"],
      );
  });
  await test("forget during an in-flight extraction fences late model output", async () => {
    const concurrent = { userId: randomUUID(), projectId };
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      started();
      await gate;
      return Response.json({
        id: "resp_forget", status: "completed", model: "gpt-6-luna",
        output: [{
          id: "fc_forget", call_id: "call_forget", type: "function_call",
          status: "completed", name: "finish_facts",
          arguments: JSON.stringify({ candidate: { messages: [{
            message_id: "m", facts: [{
              content: "private fact", subject: "user", reporter: "user",
              certainty: "asserted", fact_time: null, any_of: [{ all_of: ["m"] }],
            }],
          }] } }),
        }],
      });
    };
    try {
      const staged = await stageImport(runtime, concurrent, {
        idempotency_key: "race",
        source_id: "race",
        messages: [
          {
            message_id: "m",
            role: "user",
            content: "private fact",
            occurred_at: "2024-01-01T00:00:00Z",
          },
        ],
      });
      const sealed = await flushBlob(manualRuntime, concurrent, "race", {
        idempotency_key: "seal",
        append_operation_ids: [staged.operation_id],
      });
      const pending = startBackgroundTask(runtime, sealed.operation_id);
      await entered;
      await forgetUser(runtime, concurrent);
      release();
      await pending;
      assert.equal((await db.query(
        "SELECT 1 FROM memoia.queue_tasks WHERE id=$1", [sealed.operation_id],
      )).rowCount, 0);
      for (const table of [
        "memory_facts",
        "memory_blobs",
        "user_profiles",
        "user_events",
      ])
        assert.equal(
          (
            await db.query(
              `SELECT 1 FROM memoia.${table} WHERE user_id=$1 AND project_id=$2`,
              [concurrent.userId, projectId],
            )
          ).rowCount,
          0,
          table,
        );
      assert.equal(
        (
          await db.query(
            "SELECT 1 FROM memoia.memory_user_tombstones WHERE user_id=$1 AND project_id=$2",
            [concurrent.userId, projectId],
          )
        ).rowCount,
        1,
      );
    } finally {
      release();
      globalThis.fetch = previousFetch;
    }
  });
  await test("forget during an in-flight maintenance model fences its late plan", async () => {
    const current = { userId: randomUUID(), projectId };
    await db.query("INSERT INTO memoia.users(id,project_id) VALUES($1,$2)", [
      current.userId,
      projectId,
    ]);
    const rows = await createRows(current.userId, projectId);
    await db.query(
      "UPDATE memoia.memory_blobs SET fact_completed_at=now(),fact_changes=$2::jsonb WHERE id=$1",
      [
        rows.blob,
        JSON.stringify([{ kind: "added", fact_id: rows.fact, version: 1 }]),
      ],
    );
    const op = await flush(manualRuntime, current, "inflight");
    let started!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      started();
      await gate;
      return Response.json({
        id: "resp_local",
        object: "response",
        created_at: 1,
        status: "completed",
        error: null,
        incomplete_details: null,
        model: "local",
        output: [
          {
            type: "message",
            id: "msg",
            role: "assistant",
            content: [{ type: "output_text", text: "Done", annotations: [] }],
            status: "completed",
          },
        ],
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      });
    };
    try {
      const pending = startBackgroundTask(runtime, op.operation_id);
      const settled = pending.then(
        () => "resolved",
        () => "rejected",
      );
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          entered,
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("model not reached")),
              5000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
      await forgetUser(runtime, current);
      release();
      await settled;
      for (const table of [
        "memory_facts",
        "memory_blobs",
        "user_profiles",
        "user_events",
      ])
        assert.equal(
          (
            await db.query(
              `SELECT 1 FROM memoia.${table} WHERE user_id=$1 AND project_id=$2`,
              [current.userId, projectId],
            )
          ).rowCount,
          0,
          table,
        );
      assert.equal(
        (
          await db.query(
            "SELECT 1 FROM memoia.memory_user_tombstones WHERE user_id=$1 AND project_id=$2",
            [current.userId, projectId],
          )
        ).rowCount,
        1,
      );
    } finally {
      release();
      globalThis.fetch = previousFetch;
    }
  });
  await test("forgetting reserves an absent user identity before a concurrent create", async () => {
    const absent = { projectId, userId: randomUUID() };
    let reserved!: () => void, release!: () => void;
    const reached = new Promise<void>((resolve) => { reserved = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tx = db.transaction.bind(db);
    db.transaction = (fn, options) => tx((sql) => fn({
      query: async <T extends QueryResultRow>(statement: string, args?: unknown[]) => {
        const result = await sql.query<T>(statement, args);
        if (statement.startsWith("INSERT INTO memoia.users")) {
          reserved();
          await gate;
        }
        return result;
      },
    }), options);
    const forgotten = forgetUser(runtime, absent);
    try {
      await reached;
      const late = createUser(db, projectId, { id: absent.userId }).catch((error) => error);
      try {
        let pending = false;
        for (let attempt = 0; attempt < 40 && !pending; attempt++) {
          pending = !!(await db.query(
            `SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
             AND wait_event_type='Lock' AND query LIKE 'INSERT INTO memoia.users (id,project_id,additional_fields)%'`,
          )).rowCount;
          if (!pending) await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.ok(pending, "create must be waiting on the same identity key");
      } finally {
        release();
      }
      await forgotten;
      assert.equal((await late).code, "user_forgotten");
      assert.equal((await db.query(
        "SELECT id FROM memoia.users WHERE id=$1 AND project_id=$2",
        [absent.userId, absent.projectId],
      )).rowCount, 0);
    } finally {
      release();
      await forgotten;
      db.transaction = tx;
    }
  });
  await test("forgotten identity cannot be recreated by delayed flush or later import", async () => {
    const op = await flush(runtime, scope, "before-forget");
    await forgetUser(runtime, scope);
    await startBackgroundTask(runtime, op.operation_id);
    await assert.rejects(
      stageImport(runtime, scope, {
        idempotency_key: "late",
        source_id: "late",
        messages: [
          {
            message_id: "m",
            role: "user",
            content: "private",
            occurred_at: "2024-01-01T00:00:00Z",
          },
        ],
      }),
      (e: any) => e.code === "user_forgotten",
    );
    let acks = 0,
      retries = 0;
    const queueEnv = {
      ...runtime.env,
      HYPERDRIVE: { connectionString: process.env.MEMOIA_TEST_DATABASE_URL! },
      INTERNAL_DISPATCH_SECRET: "fixture-internal-dispatch-secret",
      SELF: {
        fetch: (request: Request) => worker.fetch(request, queueEnv, {} as ExecutionContext),
      },
    };
    const wakeup = {
      kind: "user" as const,
      user_id: userId,
      project_id: projectId,
    };
    const deliver = async (body: unknown) =>
      worker.queue(
        {
          messages: [{ id: "msg-parity-fixture", attempts: 1, body, ack: () => acks++, retry: () => retries++ }],
        } as unknown as MessageBatch<typeof wakeup>,
        queueEnv,
      );
    await deliver(wakeup);
    assert.equal(acks, 1, "stale user wakeup acknowledges cleanly");
    assert.equal(retries, 0);
    await deliver({ kind: "unknown" });
    assert.equal(acks, 2, "unknown queue message acknowledges cleanly to avoid poison pill");
    assert.equal(retries, 0);
    for (const table of [
      "users",
      "memory_facts",
      "memory_blobs",
      "user_profiles",
      "user_events",
    ]) {
      const rows = await db.query(
        `SELECT 1 FROM memoia.${table} WHERE ${table === "users" ? "id" : "user_id"}=$1 AND project_id=$2`,
        [userId, projectId],
      );
      assert.equal(rows.rowCount, 0, table);
    }
    assert.equal(
      (
        await db.query(
          "SELECT 1 FROM memoia.users WHERE id=$1 AND project_id=$2",
          [userId, otherProject],
        )
      ).rowCount,
      1,
    );
  });
} finally {
  for (const project of [projectId, otherProject])
    await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [
      project,
    ]);
  await db.close();
}
