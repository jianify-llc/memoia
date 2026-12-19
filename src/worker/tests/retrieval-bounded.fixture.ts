import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Database } from "../src/db";
import { deleteMessages, getBlob, getSource, stageImport } from "../src/facts";
import { addEvent, deleteEvent, updateEvent } from "../src/management";
import { countBudgetTokens } from "../src/models";
import { context, getEvent, getEvents, queryEvents, queryFacts, search } from "../src/retrieval";
import type { Runtime } from "../src/runtime";

const id = (n: number) =>
  `00000000-0000-0000-0000-${n.toString(16).padStart(12, "0")}`;

test("direct retrieval scopes vector eligibility, usage and detail pages to the queried records", async (t) => {
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
  const projectId = `direct_${randomUUID()}`, otherProject = `direct_${randomUUID()}`;
  const userId = randomUUID(), otherUser = randomUUID();
  const scope = { userId, projectId };
  const embedding = Array(1536).fill(0.01);
  const vector = JSON.stringify(embedding);
  const sent = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ data: [{ index: 0, embedding }], usage: { total_tokens: 7 } }),
  );
  const checks: Array<{ sql: string; values: unknown[] }> = [];
  const pages: string[][] = [];
  const runtime = {
    db: {
      async query(sql: string, values: unknown[] = []) {
        if (sql.startsWith("SELECT") && sql.includes("FROM memoia.users")) checks.push({ sql, values });
        const result = await db.query(sql, values);
        // Inspect columns on the wire before the response mapper can discard anything.
        const fields = result.fields.map((f) => f.name);
        assert.ok(!fields.includes("embedding"));
        const ids = values.at(-1);
        if (fields.includes("event_data") && Array.isArray(ids)) pages.push(ids);
        return result;
      },
      vectorSchema: db.vectorSchema.bind(db),
      transaction: () => assert.fail("direct retrieval must use standalone statements"),
    },
    env: {
      EMBEDDING_API_KEY: "fixture", EMBEDDING_BASE_URL: "https://fixture.invalid/v1",
      MEMOIA_CONFIG: '{"embedding_provider":"jina"}',
    },
    deadline: Date.now() + 60_000,
  } as unknown as Runtime;

  const verifyUsage = async (count: number) => {
    assert.equal(sent.mock.callCount(), count);
    const events = await db.query(
      "SELECT user_id,usage FROM memoia.usage_events WHERE project_id=$1", [projectId],
    );
    assert.equal(events.rows.length, count);
    for (const row of events.rows) {
      assert.equal(row.user_id, userId);
      assert.equal(row.usage.kind, "embedding");
      assert.equal(row.usage.input_tokens, 7);
    }
  };
  const explainLastCheck = async (scenario: string) => {
    const { sql, values } = checks.at(-1)!;
    assert.match(sql, /EXISTS[\s\S]+embedding IS NOT NULL/);
    const result = await db.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, values);
    const plan = result.rows[0]["QUERY PLAN"][0].Plan;
    // Scan choice depends on the size and statistics of the isolated database.
    const scans: unknown[] = [];
    const visit = (node: any) => {
      if (node["Relation Name"] || node["Index Name"]) scans.push({
        relation: node["Relation Name"], scan: node["Node Type"], index: node["Index Name"],
        rows: node["Actual Rows"], filtered: node["Rows Removed by Filter"],
        hits: node["Shared Hit Blocks"], reads: node["Shared Read Blocks"],
      });
      for (const child of node.Plans ?? []) visit(child);
    };
    visit(plan);
    t.diagnostic(JSON.stringify({ scenario, scans }));
  };
  const seedFact = async (user: string, project: string, value: string | null) => {
    const blob = randomUUID(), fact = randomUUID();
    await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')", [user, project]);
    await db.query(`INSERT INTO memoia.memory_messages(user_id,project_id,source_id,message_id,content_hash,role,occurred_at)
      VALUES($1,$2,'s','m',repeat('a',64),'user',now())`, [user, project]);
    await db.query(`INSERT INTO memoia.memory_blobs(id,user_id,project_id,source_id,message_ids,status)
      VALUES($3,$1,$2,'s','["m"]','active')`, [user, project, blob]);
    await db.query(`INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at,embedding)
      VALUES($4,$1,$2,$3,'coffee','[["m"]]',now(),$5)`, [user, project, blob, fact, value]);
    return fact;
  };

  try {
    await db.query(`INSERT INTO memoia.projects(id,project_id,project_secret,status)
      VALUES($1,$2,'local','active'),($3,$4,'local','active')`, [randomUUID(), projectId, randomUUID(), otherProject]);
    await db.query("INSERT INTO memoia.users(id,project_id) VALUES($1,$2),($3,$2),($1,$4)",
      [userId, projectId, otherUser, otherProject]);
    const input = { query: "coffee" };
    assert.deepEqual((await queryFacts(runtime, scope, input)).facts, []);
    assert.deepEqual((await queryEvents(runtime, scope, input)).events, []);
    await verifyUsage(0);
    for (const [user, project] of [[otherUser, projectId], [userId, otherProject]]) {
      await seedFact(user, project, vector);
      await db.query(`INSERT INTO memoia.user_events(id,user_id,project_id,event_data,embedding)
        VALUES($1,$2,$3,'{"title":"coffee"}',$4)`, [randomUUID(), user, project, vector]);
    }
    const fact = await seedFact(userId, projectId, null);
    assert.deepEqual((await queryFacts(runtime, scope, input)).facts.map((f) => f.id), [fact]);
    await explainLastCheck("only other users or projects have fact vectors");
    assert.deepEqual((await queryEvents(runtime, scope, input)).events, []);
    await verifyUsage(0);
    await db.query("UPDATE memoia.memory_facts SET embedding=$1 WHERE id=$2", [vector, fact]);
    assert.deepEqual((await queryFacts(runtime, scope, { query: "espresso" })).facts.map((f) => f.id), [fact]);
    await verifyUsage(1);

    const prefix = randomUUID().slice(0, 24);
    const event = (n: number) => prefix + String(n).padStart(12, "0");
    await db.query(`INSERT INTO memoia.user_events(id,user_id,project_id,event_data)
      SELECT ($3::text || lpad(n::text,12,'0'))::uuid,$1,$2,
        jsonb_build_object('title', CASE WHEN n<500 THEN 'coffee' ELSE 'tea' END,
          'summary', CASE WHEN n IN (250,749) THEN 'short' ELSE repeat('large ',600) END)
      FROM generate_series(0,999) n`, [userId, projectId, prefix]);
    assert.deepEqual((await queryEvents(runtime, scope, { ...input, limit: 1 })).events.map((e) => e.id), [event(0)]);
    await explainLastCheck("1000 lexical events, only facts have vectors");
    await verifyUsage(1);
    await db.query("UPDATE memoia.memory_facts SET embedding=NULL WHERE id=$1", [fact]);
    await db.query("UPDATE memoia.user_events SET embedding=$1 WHERE user_id=$2 AND project_id=$3 AND id>=$4",
      [vector, userId, projectId, event(500)]);
    assert.deepEqual((await queryFacts(runtime, scope, input)).facts.map((f) => f.id), [fact]);
    const exact = await queryEvents(runtime, scope, { ...input, ids: [event(250)] });
    assert.deepEqual(exact.events.map((e) => e.id), [event(250)]);
    await explainLastCheck("one lexical ID among events with vectors");
    await verifyUsage(1);

    // Each ranker returns 500 disjoint IDs. Equal scores interleave by ID.
    // Only positions 500 (semantic) and 501 (lexical) fit the budget.
    pages.length = 0;
    const result = await queryEvents(runtime, scope, { ...input, ids: [], limit: 100, max_token_size: 512 });
    assert.deepEqual(result.events.map((e) => e.id), [event(749)]);
    assert.equal(pages.length, 25);
    assert.equal(pages.flat().length, 500);
    assert.equal(pages.at(-1)?.at(-1), event(749));
    assert.equal(pages.flat().includes(event(250)), false);
    assert.equal(checks.length, 9);
    await explainLastCheck("500 lexical and 500 semantic events");
    await verifyUsage(2);
    // Listing recent events needs their display fields, never their ranking vectors.
    assert.equal((await getEvents(runtime, scope, 1, 7)).events.length, 1);
  } finally {
    await db.query("DELETE FROM memoia.projects WHERE project_id IN ($1,$2)", [projectId, otherProject]);
    await db.close();
  }
});

test("swimming: keep corrections, people and negation distinct; a tight budget can lose the correction", async (t) => {
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
  const projectId = `swim_${randomUUID()}`, userId = randomUUID(), blob = randomUUID();
  const scope = { userId, projectId };
  const runtime: Runtime = {
    db, deadline: Date.now() + 30_000,
    env: { OPENAI_API_KEY: "", MEMOIA_CONFIG: '{"enable_event_embedding":false}' },
  };
  const sources = Array.from({ length: 12 }, (_, i) => `m${String(i + 1).padStart(2, "0")}`);
  const samples = [
    { text: "我的游泳课从周二改到周四了。", who: "user", day: "2026-12-17", messages: sources },
    { text: "朋友小安周二学游泳。", who: "小安", day: "2026-12-15", messages: ["friend"] },
    { text: "以前我每周二下班去游泳。", who: "user", day: "2026-12-08", messages: ["past"] },
    { text: "我周末不去游泳，打算去图书馆。", who: "user", day: "2026-12-19", messages: ["weekend"] },
  ].map((row, i) => ({ ...row, fact: randomUUID(), event: randomUUID(),
    recorded: new Date(`2026-12-${18 - i}T02:00:00Z`) }));
  const [correction, friend, past, negative] = samples;
  try {
    await db.query("INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,'local','active')",
      [randomUUID(), projectId]);
    await db.query("INSERT INTO memoia.users(id,project_id) VALUES($1,$2)", [userId, projectId]);
    await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'chat')",
      [userId, projectId]);
    await db.query(`INSERT INTO memoia.memory_blobs(id,user_id,project_id,source_id,external_id,message_ids,status)
      VALUES($1,$2,$3,'chat','chat',$4::jsonb,'active')`,
      [blob, userId, projectId, JSON.stringify(samples.flatMap((r) => r.messages))]);
    for (const row of samples) {
      await db.query(`INSERT INTO memoia.memory_messages(user_id,project_id,source_id,message_id,content_hash,role,occurred_at,time_zone)
        SELECT $1,$2,'chat',m,repeat('a',64),'user',$3,'Asia/Shanghai' FROM unnest($4::text[]) AS messages(m)`,
        [userId, projectId, row.recorded, row.messages]);
      const time = { start: row.day, end: row.day, precision: "day",
        evidence: [{ message_id: row.messages[0], expression: row.day }] };
      await db.query(`INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,subject,reporter,certainty,
        topic,sub_topic,support_groups,fact_time,occurred_at,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,'user','asserted','interests_hobbies','swimming',$7::jsonb,$8::jsonb,$9,$9,$9)`,
        [row.fact, userId, projectId, blob, row.text, row.who, JSON.stringify([row.messages]), JSON.stringify(time), row.recorded]);
      await db.query(`INSERT INTO memoia.user_events(id,user_id,project_id,event_data,created_at,updated_at)
        VALUES($1,$2,$3,$4::jsonb,$5,$5)`,
        [row.event, userId, projectId, JSON.stringify({ title: "游泳", summary: row.text }), row.recorded]);
      await db.query("INSERT INTO memoia.memory_event_facts(user_id,project_id,event_id,fact_id) VALUES($1,$2,$3,$4)",
        [userId, projectId, row.event, row.fact]);
    }

    const exact = { query: "改到周四", limit: 1 };
    const fullFact = await queryFacts(runtime, scope, exact);
    const fullEvent = await queryEvents(runtime, scope, exact);
    assert.deepEqual(fullFact.facts.map((f) => f.id), [correction.fact]);
    assert.deepEqual(fullEvent.events.map((e) => e.id), [correction.event]);
    assert.equal(fullFact.facts[0].source_id, "chat");
    assert.equal(fullFact.facts[0].blob_id, "chat");
    assert.deepEqual(fullFact.facts[0].occurred_at, correction.recorded);
    const { evidence } = fullFact.facts[0];
    assert.deepEqual(evidence, {
      fact_id: correction.fact, blob_id: "chat", content: correction.text, topic: "interests_hobbies", sub_topic: "swimming",
      subject: "user", reporter: "user", certainty: "asserted", revision: 1,
      created_at: correction.recorded, updated_at: correction.recorded, support_groups: [sources],
      fact_time: { start: correction.day, end: correction.day, precision: "day",
        evidence: [{ message_id: sources[0], expression: correction.day }] },
      source_messages: sources.map((message_id) => ({
        message_id, recorded_at: correction.recorded.toISOString(), time_zone: "Asia/Shanghai",
      })),
    });
    assert.deepEqual(fullEvent.events[0].created_at, correction.recorded);
    assert.deepEqual(fullEvent.events[0].updated_at, correction.recorded);
    assert.deepEqual(fullEvent.events[0].event_data.fact_ids, [correction.fact]);
    assert.deepEqual(fullEvent.events[0].event_data.evidence, [evidence]);
    assert.equal(fullEvent.events[0].event_data.summary, correction.text);

    // This is a recall loss, not a successful answer: even limit=1 cannot fit
    // the correction at 512. A recency query can then surface the friend's class.
    for (const result of [fullFact, fullEvent]) {
      const tokens = countBudgetTokens(JSON.stringify(result));
      t.diagnostic(`12-message correction (${Object.keys(result)[0]}): ${tokens} tokens`);
      assert.ok(tokens > 512 && tokens <= 1024);
    }
    assert.deepEqual(await queryFacts(runtime, scope, { ...exact, max_token_size: 1024 }), fullFact);
    assert.deepEqual(await queryEvents(runtime, scope, { ...exact, max_token_size: 1024 }), fullEvent);
    assert.deepEqual(await queryFacts(runtime, scope, { ...exact, max_token_size: 512 }), { facts: [] });
    assert.deepEqual(await queryEvents(runtime, scope, { ...exact, max_token_size: 512 }), { events: [] });
    for (const [max_token_size, expected] of [[512, friend], [1024, correction]] as const) {
      const budget = { limit: 1, max_token_size };
      const { facts } = await queryFacts(runtime, scope, budget);
      const { events } = await queryEvents(runtime, scope, budget);
      assert.deepEqual(facts.map((f) => [f.id, f.evidence.subject]), [[expected.fact, expected.who]]);
      assert.deepEqual(events.map((e) => e.id), [expected.event]);
      assert.deepEqual(events[0].event_data.evidence, [facts[0].evidence]);
    }

    const tuesday = await queryFacts(runtime, scope, { query: "周二", event_before: friend.day });
    assert.deepEqual(tuesday.facts.map((f) => [f.content, f.evidence.subject]).sort(),
      [[friend.text, friend.who], [past.text, past.who]].sort());
    const weekend = await queryEvents(runtime, scope, { query: "不去游泳" });
    assert.deepEqual(weekend.events.map((e) => e.event_data.summary), [negative.text]);
    const dated = await queryEvents(runtime, scope, {
      query: "游泳", event_after: friend.day, event_before: correction.day, exclude_ids: [friend.event],
    });
    assert.deepEqual(dated.events.map((e) => e.id), [correction.event]);
    const recent = await queryFacts(runtime, scope, {
      recorded_after: friend.recorded.toISOString(), exclude_ids: [friend.fact],
    });
    assert.deepEqual(recent.facts.map((f) => f.id), [correction.fact]);

    const withdrawal = await deleteMessages(runtime, scope, "chat", {
      idempotency_key: "withdraw-correction", message_ids: [sources[0]], allow_model_calls: false,
    });
    assert.equal(withdrawal.status, "completed");
    assert.deepEqual(await queryFacts(runtime, scope, exact), { facts: [] });
    assert.deepEqual(await queryEvents(runtime, scope, exact), { events: [] });
    const kept = await queryEvents(runtime, scope, { fact_ids: [friend.fact] });
    assert.deepEqual(kept.events.map((e) => e.id), [friend.event]);
  } finally {
    await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [projectId]);
    await db.close();
  }
});

test("search ranks and bounds associated candidates before loading evidence", async (t) => {
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
  const projectId = `bounded_${randomUUID()}`,
    userId = randomUUID(),
    blob = randomUUID();
  const strong = id(1),
    weak = id(2),
    late = id(2000),
    excludedEvent = id(100),
    excludedProfile = id(101);
  const reads: Array<{ sql: string; values: unknown[]; count: number; ms: number; fields: string[] }> = [];
  let profileReadPending = false;
  let eventReadOverlapped = false;
  let activeReads = 0;
  let peakReads = 0;
  const tracked = (tx: any) => ({
    query: async (sql: string, values: unknown[] = []) => {
      const profileRead = sql.startsWith("SELECT p.* FROM memoia.user_profiles p");
      if (profileRead) profileReadPending = true;
      if (sql.includes("FROM memoia.user_events e JOIN ("))
        eventReadOverlapped = profileReadPending;
      peakReads = Math.max(peakReads, ++activeReads);
      try {
        const start = performance.now();
        const result = await tx.query(sql, values);
        const fields = result.fields.map((f: { name: string }) => f.name);
        reads.push({ sql, values, count: result.rows.length, ms: performance.now() - start, fields });
        return result;
      } finally {
        activeReads--;
        if (profileRead) profileReadPending = false;
      }
    },
  });
  const runtime = {
    db: {
      ...tracked(db),
      transaction: () => assert.fail("retrieval must use standalone SQL"),
    },
    env: { MEMOIA_CONFIG: '{"enable_event_embedding":false}' },
  } as any;
  try {
    await db.query(
      "INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,'local','active')",
      [randomUUID(), projectId],
    );
    await db.query("INSERT INTO memoia.users(id,project_id) VALUES($1,$2)", [
      userId,
      projectId,
    ]);
    const otherBlob = randomUUID();
    await db.query(
      "INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s'),($1,$2,'other')",
      [userId, projectId],
    );
    await db.query(
      "INSERT INTO memoia.memory_messages(user_id,project_id,source_id,message_id,content_hash,role,occurred_at) VALUES($1,$2,'s','m',repeat('a',64),'user','2026-01-01'),($1,$2,'other','m',repeat('a',64),'user','2026-02-01')",
      [userId, projectId],
    );
    await db.query(
      "INSERT INTO memoia.memory_blobs(id,user_id,project_id,source_id,message_ids,status,external_id) VALUES($3,$1,$2,'s','[\"m\"]','active','s'),($4,$1,$2,'other','[\"m\"]','active',NULL)",
      [userId, projectId, blob, otherBlob],
    );
    await db.query(
      "INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at) VALUES($3,$1,$2,$4,'hiking','[[\"m\"]]',now()),($5,$1,$2,$6,'hiking','[[\"m\"]]',now())",
      [userId, projectId, strong, blob, weak, otherBlob],
    );
    await db.query(
      "INSERT INTO memoia.user_events(id,user_id,project_id,event_data) SELECT ('00000000-0000-0000-0000-' || lpad(to_hex(n),12,'0'))::uuid,$1,$2,'{\"title\":\"event\",\"memoia_v2\":true}'::jsonb FROM generate_series(100,1099) n",
      [userId, projectId],
    );
    await db.query(
      'INSERT INTO memoia.user_events(id,user_id,project_id,event_data) VALUES($3,$1,$2,\'{"title":"strong","memoia_v2":true}\')',
      [userId, projectId, late],
    );
    await db.query(
      "INSERT INTO memoia.memory_event_facts(user_id,project_id,event_id,fact_id) SELECT $1::uuid,$2::varchar,id,CASE WHEN id=$3::uuid THEN $4::uuid ELSE $5::uuid END FROM memoia.user_events WHERE user_id=$1::uuid AND project_id=$2::varchar",
      [userId, projectId, late, strong, weak],
    );
    await db.query(
      "INSERT INTO memoia.user_profiles(id,user_id,project_id,content,attributes) SELECT ('00000000-0000-0000-0000-' || lpad(to_hex(n+3000),12,'0'))::uuid,$1,$2,'profile',jsonb_build_object('topic',CASE WHEN n=0 THEN 'excluded' ELSE 'ok' END,'fact_ids',jsonb_build_array($3::text)) FROM generate_series(0,99) n",
      [userId, projectId, weak],
    );
    await db.query(
      "INSERT INTO memoia.user_profiles(id,user_id,project_id,content,attributes) VALUES($3,$1,$2,'strong',jsonb_build_object('topic','ok','fact_ids',jsonb_build_array($4::text))),($5,$1,$2,'excluded',jsonb_build_object('topic','ok','fact_ids',jsonb_build_array($4::text)))",
      [userId, projectId, id(4000), strong, excludedProfile],
    );
    const result = await search(
      runtime,
      { userId, projectId },
      {
        query: "hiking",
        limit: 10,
        max_token_size: 8192,
        exclude_event_ids: [excludedEvent],
        exclude_profile_ids: [excludedProfile],
        exclude_profile_topics: ["excluded"],
      },
    );
    assert.equal(result.facts.length, 2);
    assert.deepEqual(result.facts.map((entry) => entry.evidence.source_messages[0].recorded_at.slice(0, 10)), ["2026-01-01", "2026-02-01"]);
    const evidenceReads = reads.filter(({ sql }) => sql.includes("JOIN memoia.memory_messages"));
    assert.ok(evidenceReads.some(({ count }) => count === 2), "one evidence read covers both Sources");
    assert.equal(result.events.length, 10);
    assert.equal(result.profiles.length, 10);
    assert.equal(result.events[0].id, late);
    assert.equal(result.events[0].source_id, "s");
    assert.equal(
      result.events.find((event) => event.id !== late)?.source_id,
      "other",
    );
    assert.equal(result.profiles[0].id, id(4000));
    assert.ok(result.events.every((x) => x.id !== excludedEvent));
    assert.ok(
      result.profiles.every(
        (x) => x.id !== excludedProfile && x.topic !== "excluded",
      ),
    );
    const events = reads.find((x) =>
      x.sql.includes("FROM memoia.user_events e JOIN ("),
    )!;
    const profiles = reads.find(
      (x) =>
        x.sql.includes("SELECT p.* FROM memoia.user_profiles p") &&
        x.sql.includes("matched.score"),
    )!;
    assert.equal(events.count, 50);
    assert.ok(!events.fields.includes("embedding"), "associated events must not return vectors");
    assert.equal(profiles.count, 50);
    assert.equal(eventReadOverlapped, true);
    assert.ok(peakReads <= 3, `search issued ${peakReads} concurrent database reads`);
    assert.deepEqual(events.values.slice(0, 2), [userId, projectId]);
    assert.deepEqual(profiles.values.slice(0, 2), [userId, projectId]);
    const edges = reads.find((x) =>
      x.sql.startsWith("SELECT event_id,fact_id"),
    )!;
    assert.equal((edges.values[2] as string[]).length, 50);
    const factReads = reads.filter(({ fields }) => fields.includes("support_groups"));
    assert.equal(factReads.length, 3);
    assert.ok(factReads.every(({ fields }) => !fields.includes("embedding")));

    const queried = await queryFacts(runtime, { userId, projectId }, { query: "hiking" });
    const publicIds = [["s", "s"], [otherBlob, otherBlob]];
    assert.deepEqual(result.facts.map((fact) => [fact.blob_id, fact.evidence.blob_id]), publicIds);
    assert.deepEqual(queried.facts.map((fact) => [fact.blob_id, fact.evidence.blob_id]), publicIds);
    const recalledContext = await context(runtime, { userId, projectId }, {});
    assert.ok(recalledContext.context.includes('"blob_id":"s"'));
    assert.ok(recalledContext.context.includes(`"blob_id":"${otherBlob}"`));
    assert.ok(!recalledContext.context.includes(`"blob_id":"${blob}"`));

    const source = await getSource(runtime, { userId, projectId }, "other");
    assert.deepEqual(source.evidence[0]?.source_messages, [
      { message_id: "m", recorded_at: "2026-02-01T00:00:00.000000Z", time_zone: null },
    ]);

    const scope = { userId, projectId };
    assert.equal((await getBlob(runtime, scope, otherBlob)).source_id, "other");
    const staged = await stageImport(
      { ...runtime, db, deadline: Date.now() + 30_000 },
      scope,
      {
        source_id: otherBlob,
        idempotency_key: "colliding-session",
        messages: [{
          message_id: "new-message",
          role: "user",
          content: "New session",
          occurred_at: "2026-03-01T00:00:00Z",
        }],
      },
    );
    assert.equal(staged.blob_id, otherBlob);
    const readStart = reads.length;
    assert.equal((await getBlob(runtime, scope, staged.blob_id)).source_id, otherBlob);
    assert.equal(reads[readStart]?.count, 1, "only the selected session reaches projection");

    const coordinates = Array(1536).fill(0.01);
    const vector = JSON.stringify(coordinates);
    await db.query(
      "INSERT INTO memoia.memory_event_facts(user_id,project_id,event_id,fact_id) VALUES($1,$2,$3,$4)",
      [userId, projectId, late, weak],
    );
    await db.query("UPDATE memoia.memory_facts SET embedding=$1 WHERE id=$2 AND project_id=$3", [vector, strong, projectId]);
    const embeddingCall = t.mock.method(globalThis, "fetch", async () => Response.json({
      data: [{ index: 0, embedding: coordinates }],
    }));
    const vectorRuntime = {
      ...runtime,
      env: { OPENAI_API_KEY: "fixture-only" },
      deadline: Date.now() + 30_000,
      db: {
        ...tracked(db),
        vectorSchema: db.vectorSchema.bind(db),
        transaction: () => assert.fail("semantic retrieval must use standalone SQL"),
      },
    };
    const queryStart = embeddingCall.mock.callCount();
    const query = "no lexical matches for this query";
    const { id: independent } = await addEvent(vectorRuntime, scope, { content: query });
    reads.length = 0;
    const semantic = await search(vectorRuntime, scope, { query });
    assert.equal(semantic.facts[0]?.id, strong);
    assert.ok(semantic.events.every((event) => event.id !== independent));
    const eventReads = reads.filter(({ sql }) => sql.includes("memoia.user_events"));
    assert.equal(eventReads.length, 1);
    assert.match(eventReads[0]!.sql, /memoia\.memory_event_facts/);
    assert.equal(
      semantic.events.find((event) => event.id === late)?.source_id,
      null,
    );
    await db.query("UPDATE memoia.memory_facts SET search_text='周末徒步' WHERE id=$1", [strong]);
    await db.query(
      `INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at)
       SELECT ('00000000-0000-0000-0000-' || lpad(to_hex(n),12,'0'))::uuid,$1,$2,$3,'周末徒步','[["m"]]',now()
       FROM generate_series(5000,5159) n`,
      [userId, projectId, blob],
    );
    reads.length = 0;
    const chinese = await search(vectorRuntime, scope, { query: "周末徒步" });
    assert.equal(chinese.facts[0]?.id, strong);
    const navigation = await search(vectorRuntime, scope, {
      query: "周末徒步", exclude_fact_ids: [strong],
    });
    assert.ok(navigation.facts.every(({ id }) => id !== strong));
    assert.ok(navigation.events.some(({ id }) => id === late));
    assert.ok(navigation.profiles.some((item) => item.id === id(4000)));
    const rankedFacts = reads.filter(({ sql }) => sql.startsWith("SELECT f.id "));
    assert.equal(rankedFacts.length, 6);
    assert.ok(rankedFacts.every(({ sql }) => sql.endsWith("LIMIT 250")));
    t.diagnostic(JSON.stringify({
      factCandidateRows: rankedFacts.map(({ count }) => count),
      factRankingSqlMs: Math.round(rankedFacts.reduce((sum, read) => sum + read.ms, 0) * 100) / 100,
    }));
    const recalled = await context(vectorRuntime, scope, { query });
    assert.ok(recalled.entries.some((entry) => entry.includes("hiking")));
    assert.ok(!recalled.entries.includes(query));
    assert.equal(embeddingCall.mock.callCount() - queryStart, 5); // one Event embedding, four searches
    // Each individual rank puts this Fact 51st; its combined score is highest.
    await db.query("UPDATE memoia.memory_facts SET embedding=NULL WHERE id=$1", [strong]);
    const fusedWinner = id(6200);
    const almost = JSON.stringify(coordinates.map((value, i) => i === 0 ? -value : value));
    await db.query(
      `INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at)
       SELECT ('00000000-0000-0000-0000-' || lpad(to_hex(n),12,'0'))::uuid,$1,$2,$3,
         CASE WHEN n<6050 THEN 'fusionneedle' ELSE 'semantic alternative' END,'[["m"]]',now()
       FROM generate_series(6000,6099) n`,
      [userId, projectId, blob],
    );
    await db.query(
      "UPDATE memoia.memory_facts SET embedding=$1 WHERE user_id=$2 AND project_id=$3 AND id BETWEEN $4 AND $5",
      [vector, userId, projectId, id(6050), id(6099)],
    );
    await db.query(
      `INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at,embedding)
       VALUES($1,$2,$3,$4,'fusionneedle','[["m"]]',now(),$5)`,
      [fusedWinner, userId, projectId, blob, almost],
    );
    const overlap = await search(vectorRuntime, scope, { query: "fusionneedle" });
    assert.equal(overlap.facts[0]?.id, fusedWinner);
    embeddingCall.mock.mockImplementation(async () => Response.json({
      data: [{ index: 0, embedding: Array(768).fill(0.01) }],
    }));
    await assert.rejects(search(vectorRuntime, scope, { query: "hiking" }), {
      code: "query_configuration", status: 422,
    });
    embeddingCall.mock.mockImplementation(async () => Response.json({
      data: [{ index: 0, embedding: coordinates }],
    }));
    const recent = await getEvents(vectorRuntime, scope, 1, 7);
    assert.equal(recent.events[0]?.id, independent);
    assert.equal(recent.events[0]?.event_data.content, query);
    assert.equal("fact_ids" in recent.events[0]!.event_data, false);
    await updateEvent(vectorRuntime, scope, independent, { content: "Updated independently" });
    assert.equal((await getEvent(vectorRuntime, scope, independent)).event_data.content, "Updated independently");
    await deleteEvent(db, scope, independent);
    await assert.rejects(getEvent(vectorRuntime, scope, independent), { code: "not_found" });
    assert.equal((await search(vectorRuntime, scope, { query: "fusionneedle" })).facts[0]?.id, fusedWinner);
  } finally {
    await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [
      projectId,
    ]);
    await db.close();
  }
});
