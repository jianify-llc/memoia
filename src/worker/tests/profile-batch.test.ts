import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../src/http";
import { DatabaseUnavailableError } from "../src/db";
import { countBudgetTokens } from "../src/models";
import { queryProfilesBatch } from "../src/retrieval";
import type { Runtime } from "../src/runtime";
import { MemoiaClient } from "../../../sdks/typescript/src/index";
import defaultTopics from "../src/default-topics.json";

const DEFAULT_12_TOPICS = defaultTopics.zh.map((entry) => entry.topic);
const userId = "11111111-1111-4111-8111-111111111111";
const otherUserId = "22222222-2222-4222-8222-222222222222";
const projectId = "proj-alpha";
const otherProjectId = "proj-beta";

const uuid = (n: number) =>
  `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;

type StoredProfile = {
  id: string;
  user_id: string;
  project_id: string;
  content: string;
  attributes: {
    topic?: string;
    sub_topic?: string;
    fact_ids?: string[];
    source_ids?: string[];
    _impact_fact_ids?: string[];
  };
  created_at: string;
  updated_at: string;
};

type ApiKeyRecord = {
  project_id: string;
  scopes: Array<"read" | "write" | "admin">;
  token_hash: string;
};

async function sha256Hex(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function make600ByteOverview(topic: string, index: number): string {
  const base = `维度${index + 1}（${topic}）：用户长期保持清晰边界与稳健节奏，注重长期复利与自主掌控，面对变化倾向先梳理现实约束再分步推进。`;
  let text = base;
  let step = 1;
  while (Buffer.byteLength(text, "utf8") < 560) {
    text += `补充模式${step}：日常决策重视可靠依据、可预期协作与留白空间。`;
    step++;
  }
  while (Buffer.byteLength(text, "utf8") > 610) {
    text = text.slice(0, -1);
  }
  const bytes = Buffer.byteLength(text, "utf8");
  assert.ok(bytes >= 560 && bytes <= 610, `expected ~600 UTF-8 bytes, got ${bytes}`);
  return text;
}

function make1KiBPreferences(): string {
  const base =
    "互动偏好：默认用自然、平实的中文直接给结论和理由，不铺垫客套，也不要为了顺着说而附和；发现方向或前提有漏洞时直接摆事实与代价。";
  let text = base;
  let step = 1;
  while (Buffer.byteLength(text, "utf8") < 980) {
    text += `细节${step}：技术取舍优先给出明确首选、替代后果与最省力的验证方式，少用空泛安慰与模板化追问。`;
    step++;
  }
  while (Buffer.byteLength(text, "utf8") > 1050) {
    text = text.slice(0, -1);
  }
  const bytes = Buffer.byteLength(text, "utf8");
  assert.ok(bytes >= 980 && bytes <= 1050, `expected ~1KiB UTF-8 bytes, got ${bytes}`);
  return text;
}

type BatchGroupArgs = {
  idx: number;
  cap: number;
  topics: string[] | null;
  subTopics: string[] | null;
  excludeIds: string[] | null;
};

function matchesGroup(row: StoredProfile, g: BatchGroupArgs): boolean {
  const topic = row.attributes.topic ?? "";
  const subTopic = row.attributes.sub_topic ?? "";
  return (
    (g.topics === null || g.topics.includes(topic)) &&
    (g.subTopics === null || g.subTopics.includes(subTopic)) &&
    (g.excludeIds === null || !g.excludeIds.includes(row.id))
  );
}

/**
 * Minimal offline SQL stub covering queryProfilesBatch, queryProfiles, and API-key lookup.
 * Real PostgreSQL execution of the batch SQL is covered in business-parity-pg.fixture.ts.
 */
function createOfflineHarness(options: {
  profiles: StoredProfile[];
  apiKeys?: Map<string, ApiKeyRecord>;
  pendingFactIds?: Set<string>;
  factsById?: Map<string, { id: string; source_id: string }>;
  failDbWith?: Error;
  env?: Record<string, string>;
}) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const profileQueries: Array<{ sql: string; values: unknown[] }> = [];
  const transactions = { count: 0 };

  const runQuery = async (sql: string, values: unknown[] = []) => {
    queries.push({ sql, values });

    if (sql.includes("FROM memoia.project_api_keys")) {
      const key = options.apiKeys?.get(String(values[0] ?? ""));
      return { rows: key ? [key] : [] };
    }

    if (options.failDbWith) throw options.failDbWith;

    if (sql.includes("WITH candidates AS MATERIALIZED") && sql.includes("memoia.user_profiles")) {
      profileQueries.push({ sql, values });
      const [qUserId, qProjectId, ...groupArgs] = values;
      assert.equal(groupArgs.length % 4, 0, "Each group binds (cap, topics, sub_topics, exclude_ids)");
      const groups: BatchGroupArgs[] = Array.from({ length: groupArgs.length / 4 }, (_, idx) => ({
        idx,
        cap: groupArgs[idx * 4] as number,
        topics: groupArgs[idx * 4 + 1] as string[] | null,
        subTopics: groupArgs[idx * 4 + 2] as string[] | null,
        excludeIds: groupArgs[idx * 4 + 3] as string[] | null,
      }));
      const scoped = options.profiles
        .filter((row) => row.user_id === qUserId && row.project_id === qProjectId)
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
      const rows = groups.flatMap((g) =>
        scoped
          .filter((row) => matchesGroup(row, g))
          .slice(0, g.cap)
          .map((row) => ({
            idx: g.idx,
            id: row.id,
            topic: row.attributes.topic ?? "",
            sub_topic: row.attributes.sub_topic ?? "",
            content: row.content,
            updated_at: row.updated_at,
          })),
      );
      return { rows };
    }

    // 2. Existing queryProfiles ranking SQL
    if (sql.startsWith("SELECT p.id FROM memoia.user_profiles p")) {
      profileQueries.push({ sql, values });
      const [qUserId, qProjectId] = values as [string, string];
      const excludeMatch = /NOT \(p\.id=ANY\(\$(\d+)::uuid\[\]\)\)/.exec(sql);
      const topicMatch = /p\.attributes->>'topic'=\$(\d+)/.exec(sql);
      const subTopicMatch = /p\.attributes->>'sub_topic'=\$(\d+)/.exec(sql);
      const excluded = excludeMatch ? new Set(values[Number(excludeMatch[1]) - 1] as string[]) : new Set<string>();
      const topic = topicMatch ? (values[Number(topicMatch[1]) - 1] as string) : null;
      const subTopic = subTopicMatch ? (values[Number(subTopicMatch[1]) - 1] as string) : null;
      const rows = options.profiles
        .filter((row) => {
          if (row.user_id !== qUserId || row.project_id !== qProjectId) return false;
          if (excluded.has(row.id)) return false;
          if (topic !== null && row.attributes.topic !== topic) return false;
          if (subTopic !== null && row.attributes.sub_topic !== subTopic) return false;
          return true;
        })
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
        .map((row) => ({ id: row.id }));
      return { rows };
    }

  // Also verify single-profile retrieval (getProfile) returns unmodified original content.
  if (sql.startsWith("SELECT p.* FROM memoia.user_profiles p")) {
      profileQueries.push({ sql, values });
      const [qUserId, qProjectId] = values as [string, string];
      const ids = new Set(values.at(-1) as string[]);
      return {
        rows: options.profiles.filter(
          (row) => row.user_id === qUserId && row.project_id === qProjectId && ids.has(row.id),
        ),
      };
    }

    // 4. Existing queryProfiles evidence queries
    if (sql.startsWith("SELECT DISTINCT x.value")) {
      const requested = values[2] as string[] | null;
      const pending = [...(options.pendingFactIds ?? [])].filter(
        (id) => requested === null || requested.includes(id),
      );
      return { rows: pending.map((id) => ({ id })) };
    }
    if (sql.includes("FROM memoia.memory_facts f")) {
      const ids = values[2] as string[];
      const rows = ids
        .map((id) => options.factsById?.get(id))
        .filter((row): row is { id: string; source_id: string } => Boolean(row));
      return { rows };
    }

    throw new Error(`Unexpected SQL in offline test: ${sql}`);
  };

  const runtime = {
    env: { ...(options.env ?? {}) },
    deadline: Date.now() + 30_000,
    db: {
      query: runQuery,
      transaction: async (fn: any) => {
        transactions.count++;
        return fn({ query: runQuery });
      },
      close: async () => {},
    },
  } as unknown as Runtime;

  const app = createApp(() => runtime);
  return { app, runtime, queries, profileQueries, transactions };
}

test("OpenAPI 422 contract for profiles/batch uses RequestValidationError", () => {
  const contract = JSON.parse(
    readFileSync(new URL("../../../openapi.json", import.meta.url), "utf8"),
  );
  assert.equal(
    contract.paths["/api/users/{user_id}/profiles/batch"].post.responses["422"].content[
      "application/json"
    ].schema.$ref,
    "#/components/schemas/RequestValidationError",
  );
});

test("Luvel offline acceptance: 12 ~600B overviews + older preference + details/legacy/many-evidences, plus excluded detail follow-up", async () => {
  const readKeyId = "12345678-1234-4234-8234-1234567890ab";
  const readToken = `mka_${readKeyId.replace(/-/g, "")}_readsecret`;
  const readKeyHash = await sha256Hex(readToken);

  const validFacts = Array.from({ length: 120 }, (_, i) => uuid(5000 + i));
  const pendingFactId = uuid(9999);
  const factsById = new Map(
    validFacts.map((id, i) => [id, { id, source_id: `src-${i % 5}` }]),
  );

  const overviewByTopic = new Map<string, { id: string; content: string; updated_at: string }>();
  const profiles: StoredProfile[] = [];

  // 12 default-topic overviews (~600 UTF-8 bytes each), carrying many valid fact_ids.
  for (let i = 0; i < DEFAULT_12_TOPICS.length; i++) {
    const topic = DEFAULT_12_TOPICS[i];
    const id = uuid(100 + i);
    const content = make600ByteOverview(topic, i);
    const updated_at = `2026-10-10T10:${String(i).padStart(2, "0")}:00.000Z`;
    overviewByTopic.set(topic, { id, content, updated_at });
    profiles.push({
      id,
      user_id: userId,
      project_id: projectId,
      content,
      attributes: {
        topic,
        sub_topic: "overview",
        fact_ids: validFacts.slice(0, 20),
        source_ids: ["src-0", "src-1"],
        _impact_fact_ids: validFacts.slice(0, 20),
      },
      created_at: "2026-09-01T00:00:00.000Z",
      updated_at,
    });
  }

  // Mark one overview as having only a pending-changed fact to verify real visibility semantics
  // (default-mode withdrawal keeps profile readable until maintenance completes).
  profiles[0].attributes.fact_ids = [pendingFactId];

  // Older ~1KiB interaction_preferences profile (earlier than all overviews and details).
  const prefId = uuid(200);
  const prefContent = make1KiBPreferences();
  profiles.push({
    id: prefId,
    user_id: userId,
    project_id: projectId,
    content: prefContent,
    attributes: {
      topic: "interests_hobbies",
      sub_topic: "interaction_preferences",
      fact_ids: validFacts.slice(0, 25),
      source_ids: ["src-0", "src-2"],
    },
    created_at: "2025-01-01T00:00:00.000Z",
    updated_at: "2025-06-01T00:00:00.000Z",
  });

  // Unrelated same-dimension details (newer than preference and some overviews).
  const detailPhotographyId = uuid(301);
  const detailCoffeeId = uuid(302);
  profiles.push(
    {
      id: detailPhotographyId,
      user_id: userId,
      project_id: projectId,
      content: "长期用 35mm 定焦扫街，偏爱雨后夜景和胶片色调。",
      attributes: {
        topic: "interests_hobbies",
        sub_topic: "street_photography",
        fact_ids: [validFacts[0]],
      },
      created_at: "2026-10-09T00:00:00.000Z",
      updated_at: "2026-10-11T09:00:00.000Z",
    },
    {
      id: detailCoffeeId,
      user_id: userId,
      project_id: projectId,
      content: "每天早上喝手冲浅烘咖啡时会同步列出当天三件核心任务。",
      attributes: {
        topic: "daily_routine",
        sub_topic: "morning_coffee_ritual",
        fact_ids: [validFacts[1]],
      },
      created_at: "2026-10-09T00:00:00.000Z",
      updated_at: "2026-10-11T08:00:00.000Z",
    },
  );

  // Legacy topics (must NOT be mixed into Luvel's 12-topic overview batch).
  profiles.push(
    {
      id: uuid(401),
      user_id: userId,
      project_id: projectId,
      content: "Legacy basic_info overview that must not enter the 12-topic group.",
      attributes: { topic: "basic_info", sub_topic: "overview", fact_ids: [validFacts[2]] },
      created_at: "2026-10-11T12:00:00.000Z",
      updated_at: "2026-10-11T12:00:00.000Z",
    },
    {
      id: uuid(402),
      user_id: userId,
      project_id: projectId,
      content: "Legacy work overview.",
      attributes: { topic: "work", sub_topic: "overview", fact_ids: [validFacts[3]] },
      created_at: "2026-10-11T12:01:00.000Z",
      updated_at: "2026-10-11T12:01:00.000Z",
    },
  );

  // Cross-user and cross-project isolation fixtures with identical topics/sub_topics.
  profiles.push(
    {
      id: uuid(501),
      user_id: otherUserId,
      project_id: projectId,
      content: "OTHER USER overview must never leak.",
      attributes: { topic: "daily_routine", sub_topic: "overview", fact_ids: [validFacts[0]] },
      created_at: "2026-10-12T00:00:00.000Z",
      updated_at: "2026-10-12T00:00:00.000Z",
    },
    {
      id: uuid(502),
      user_id: userId,
      project_id: otherProjectId,
      content: "OTHER PROJECT preference must never leak.",
      attributes: {
        topic: "interests_hobbies",
        sub_topic: "interaction_preferences",
        fact_ids: [validFacts[0]],
      },
      created_at: "2026-10-12T00:00:00.000Z",
      updated_at: "2026-10-12T00:00:00.000Z",
    },
  );

  const harness = createOfflineHarness({
    profiles,
    apiKeys: new Map([
      [readKeyId, { project_id: projectId, scopes: ["read"], token_hash: readKeyHash }],
    ]),
    pendingFactIds: new Set([pendingFactId]),
    factsById,
    env: { MEMOIA_WRITES_ENABLED: "false" },
  });

  let httpCalls = 0;
  const sdk = new MemoiaClient({
    baseUrl: "https://memoia.invalid",
    apiKey: readToken,
    fetch: async (input, init) => {
      httpCalls++;
      return harness.app.request(String(input), init, harness.runtime.env);
    },
  });

  const luvelInput = {
    queries: [
      {
        key: "overviews",
        topics: DEFAULT_12_TOPICS,
        sub_topics: ["overview"],
        limit: 24,
        max_token_size: 6000,
      },
      {
        key: "interaction_preferences",
        topics: ["interests_hobbies"],
        sub_topics: ["interaction_preferences"],
        limit: 10,
        max_token_size: 2000,
      },
    ],
  };

  const first = await sdk.queryProfilesBatch(userId, luvelInput);

  // Single HTTP call, single profile SQL query, zero transactions, zero evidence table queries.
  assert.equal(httpCalls, 1);
  assert.equal(harness.profileQueries.length, 1);
  assert.equal(harness.transactions.count, 0);
  assert.equal(
    harness.queries.some((q) =>
      /memory_facts|memory_blobs|memory_operations|queue_tasks|memory_messages|user_events/i.test(
        q.sql,
      ),
    ),
    false,
  );
  assert.equal(
    harness.queries.some((q) => /FOR UPDATE|FOR SHARE|BEGIN|COMMIT/i.test(q.sql)),
    false,
  );

  // Exact group order and complete verbatim return of all 12 overviews + older preference.
  assert.deepEqual(
    first.results.map((r) => r.key),
    ["overviews", "interaction_preferences"],
  );
  const [overviewsGroup, prefGroup] = first.results;
  assert.equal(overviewsGroup.profiles.length, 12);
  assert.equal(prefGroup.profiles.length, 1);
  assert.equal(prefGroup.profiles[0].id, prefId);
  assert.equal(prefGroup.profiles[0].content, prefContent);

  // Verify exact order (updated_at DESC, id ASC), exact verbatim content, and strict 5 fields.
  const expectedOverviewOrder = [...DEFAULT_12_TOPICS].reverse();
  assert.deepEqual(
    overviewsGroup.profiles.map((p) => p.topic),
    expectedOverviewOrder,
  );
  for (const item of [...overviewsGroup.profiles, ...prefGroup.profiles]) {
    assert.deepEqual(Object.keys(item).sort(), [
      "content",
      "id",
      "sub_topic",
      "topic",
      "updated_at",
    ]);
    if (item.sub_topic === "overview") {
      const expected = overviewByTopic.get(item.topic)!;
      assert.equal(item.id, expected.id);
      assert.equal(item.content, expected.content);
      assert.equal(item.updated_at, expected.updated_at);
    }
  }
  assert.ok(countBudgetTokens(JSON.stringify(overviewsGroup)) <= 6000);
  assert.ok(countBudgetTokens(JSON.stringify(prefGroup)) <= 2000);

  // Adding 100+ valid evidence fact_ids must NOT crowd out any entry or alter response size.
  for (const row of profiles) {
    row.attributes.fact_ids = [...validFacts];
  }
  const second = await sdk.queryProfilesBatch(userId, luvelInput);
  assert.deepEqual(second, first);
  assert.equal(httpCalls, 2);
  assert.equal(harness.profileQueries.length, 2);

  // Follow-up queryProfiles excluding loaded background IDs still retrieves same-dimension details.
  const loadedIds = [
    ...overviewsGroup.profiles.map((p) => p.id),
    ...prefGroup.profiles.map((p) => p.id),
  ];
  const hobbiesDetails = await sdk.queryProfiles(userId, {
    topic: "interests_hobbies",
    exclude_ids: loadedIds,
  });
  assert.deepEqual(
    hobbiesDetails.profiles.map((p) => p.id),
    [detailPhotographyId],
  );
  assert.equal(
    hobbiesDetails.profiles[0].content,
    "长期用 35mm 定焦扫街，偏爱雨后夜景和胶片色调。",
  );

  const routineDetails = await sdk.queryProfiles(userId, {
    topic: "daily_routine",
    exclude_ids: loadedIds,
  });
  assert.deepEqual(
    routineDetails.profiles.map((p) => p.id),
    [detailCoffeeId],
  );

  // Now replace the newest (first) overview with a huge body that fits ALONE in 6000 tokens
  // (~4200 tokens) yet would crowd out the other 11 normal overviews if given the whole budget.
  const newestTopic = expectedOverviewOrder[0];
  const newestRow = profiles.find(
    (p) => p.user_id === userId && p.project_id === projectId && p.attributes.topic === newestTopic && p.attributes.sub_topic === "overview",
  )!;
  const hugeOverviewText =
    `超长首条概览（${newestTopic}）：记录用户在近期处境与多条工作主线上的连续背景与决策偏好。`.repeat(145);
  const hugeTokensAlone = countBudgetTokens(
    JSON.stringify({
      key: "overviews",
      profiles: [{
        id: newestRow.id,
        topic: newestTopic,
        sub_topic: "overview",
        content: hugeOverviewText,
        updated_at: newestRow.updated_at,
      }],
    }),
  );
  assert.ok(
    hugeTokensAlone > 3500 && hugeTokensAlone < 5800,
    `expected huge first item to fit alone in 6000 tokens, got ${hugeTokensAlone}`,
  );
  newestRow.content = hugeOverviewText;

  const crowded = await sdk.queryProfilesBatch(userId, luvelInput);
  assert.deepEqual(crowded.results.map((r) => r.key), ["overviews", "interaction_preferences"]);
  const [crowdedOverviews, crowdedPrefs] = crowded.results;
  assert.equal(crowdedOverviews.profiles.length, 12);
  assert.deepEqual(crowdedOverviews.profiles.map((p) => p.topic), expectedOverviewOrder);
  // First item is truncated to a non-empty verbatim prefix with truncated: true and no ellipsis.
  const truncatedFirst = crowdedOverviews.profiles[0];
  assert.equal(truncatedFirst.id, newestRow.id);
  assert.equal(truncatedFirst.truncated, true);
  assert.ok(truncatedFirst.content.length > 0 && truncatedFirst.content.length < hugeOverviewText.length);
  assert.ok(hugeOverviewText.startsWith(truncatedFirst.content));
  assert.ok(!truncatedFirst.content.endsWith("...") && !truncatedFirst.content.endsWith("…"));
  // Remaining 11 normal overviews AND ~1KiB preference remain complete with strictly 5 fields.
  for (const item of crowdedOverviews.profiles.slice(1)) {
    assert.deepEqual(Object.keys(item).sort(), ["content", "id", "sub_topic", "topic", "updated_at"]);
    assert.equal(item.content, overviewByTopic.get(item.topic)!.content);
  }
  assert.equal(crowdedPrefs.profiles.length, 1);
  assert.deepEqual(Object.keys(crowdedPrefs.profiles[0]).sort(), ["content", "id", "sub_topic", "topic", "updated_at"]);
  assert.equal(crowdedPrefs.profiles[0].content, prefContent);
  assert.ok(countBudgetTokens(JSON.stringify(crowdedOverviews)) <= 6000);
  assert.ok(countBudgetTokens(JSON.stringify(crowdedPrefs)) <= 2000);

  // Full unmodified original text remains readable via getProfile(userId, id), and details remain queryable.
  const fullOriginal = await sdk.getProfile(userId, newestRow.id);
  assert.equal(fullOriginal.content, hugeOverviewText);
  const detailsAfterTruncate = await sdk.queryProfiles(userId, {
    topic: "interests_hobbies",
    exclude_ids: [
      ...crowdedOverviews.profiles.map((p) => p.id),
      ...crowdedPrefs.profiles.map((p) => p.id),
    ],
  });
  assert.deepEqual(detailsAfterTruncate.profiles.map((p) => p.id), [detailPhotographyId]);
});

test("per-group candidate cap prevents crowding out older groups, allows multi-group matches, and honors per-group exclude_ids", async () => {
  const profiles: StoredProfile[] = [];
  // 600 recent entries in group 0 (far exceeding global 500 cap if a global cap existed).
  for (let i = 0; i < 600; i++) {
    profiles.push({
      id: uuid(1000 + i),
      user_id: userId,
      project_id: projectId,
      content: `Recent detail ${i}`,
      attributes: { topic: "career_work", sub_topic: "detail" },
      created_at: "2026-10-01T00:00:00.000Z",
      updated_at: `2026-10-10T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
    });
  }
  // 1 very old preference in group 1.
  const oldPrefId = uuid(2000);
  profiles.push({
    id: oldPrefId,
    user_id: userId,
    project_id: projectId,
    content: "Old preference that must survive 600 newer rows in another group.",
    attributes: { topic: "interests_hobbies", sub_topic: "interaction_preferences" },
    created_at: "2024-01-01T00:00:00.000Z",
    updated_at: "2024-01-01T00:00:00.000Z",
  });
  // Shared profile matching both a topic-only group and a sub_topic-only group.
  const sharedId = uuid(2001);
  profiles.push({
    id: sharedId,
    user_id: userId,
    project_id: projectId,
    content: "Shared overview matched by two independent groups.",
    attributes: { topic: "daily_routine", sub_topic: "overview" },
    created_at: "2025-05-01T00:00:00.000Z",
    updated_at: "2025-05-01T00:00:00.000Z",
  });

  const harness = createOfflineHarness({ profiles });
  const res = await queryProfilesBatch(harness.runtime, { userId, projectId }, {
    queries: [
      { key: "crowded", topics: ["career_work"], sub_topics: ["detail"], limit: 5, max_token_size: 2000 },
      { key: "old_pref", topics: ["interests_hobbies"], sub_topics: ["interaction_preferences"], limit: 5, max_token_size: 1000 },
      { key: "shared_excluded", topics: ["daily_routine"], exclude_ids: [sharedId.toUpperCase()], limit: 5, max_token_size: 1000 },
      { key: "shared_included", sub_topics: ["overview"], limit: 5, max_token_size: 1000 },
      { key: "empty_group", topics: ["nonexistent_topic"], limit: 5, max_token_size: 1000 },
    ],
  });

  assert.equal(harness.profileQueries.length, 1);
  assert.match(harness.profileQueries[0].sql, /PARTITION BY g\.idx ORDER BY c\.updated_at DESC,c\.id ASC/);
  assert.match(harness.profileQueries[0].sql, /WHERE rn<=cap/);

  assert.deepEqual(
    res.results.map((r) => r.key),
    ["crowded", "old_pref", "shared_excluded", "shared_included", "empty_group"],
  );
  assert.equal(res.results[0].profiles.length, 5);
  assert.deepEqual(res.results[1].profiles.map((p) => p.id), [oldPrefId]);
  assert.deepEqual(res.results[2].profiles, []);
  assert.deepEqual(res.results[3].profiles.map((p) => p.id), [sharedId]);
  assert.deepEqual(res.results[4].profiles, []);

  // Without exclude_ids, the same row independently matches both groups.
  const overlap = await queryProfilesBatch(harness.runtime, { userId, projectId }, {
    queries: [
      { key: "by_topic", topics: ["daily_routine"] },
      { key: "by_sub", sub_topics: ["overview"] },
    ],
  });
  assert.deepEqual(overlap.results[0].profiles.map((p) => p.id), [sharedId]);
  assert.deepEqual(overlap.results[1].profiles.map((p) => p.id), [sharedId]);
});

test("ordering tie-breaks by id ASC, tight budgets truncate fairly or omit when minimum cannot fit, and multiple huge items share remaining budget", async () => {
  const idA = "00000000-0000-4000-8000-00000000000a";
  const idB = "00000000-0000-4000-8000-00000000000b";
  const idHuge1 = "00000000-0000-4000-8000-000000000001";
  const idShort1 = "00000000-0000-4000-8000-000000000002";
  const idHuge2 = "00000000-0000-4000-8000-000000000003";
  const idShort2 = "00000000-0000-4000-8000-000000000004";
  const idLongMeta = "00000000-0000-4000-8000-000000000005";
  const idShortMeta = "00000000-0000-4000-8000-000000000006";
  const sameTime = "2026-10-05T12:00:00.000Z";
  const hugeText1 = "First oversized profile body with distinct details. ".repeat(140);
  const hugeText2 = "Second oversized profile body with distinct details. ".repeat(140);

  const profiles: StoredProfile[] = [
    {
      id: idB,
      user_id: userId,
      project_id: projectId,
      content: "Tie B",
      attributes: { topic: "education", sub_topic: "overview" },
      created_at: sameTime,
      updated_at: sameTime,
    },
    {
      id: idA,
      user_id: userId,
      project_id: projectId,
      content: "Tie A",
      attributes: { topic: "education", sub_topic: "overview" },
      created_at: sameTime,
      updated_at: sameTime,
    },
    {
      id: idHuge1,
      user_id: userId,
      project_id: projectId,
      content: hugeText1,
      attributes: { topic: "career_work", sub_topic: "overview" },
      created_at: "2026-10-06T00:00:00.000Z",
      updated_at: "2026-10-06T04:00:00.000Z",
    },
    {
      id: idShort1,
      user_id: userId,
      project_id: projectId,
      content: "Short entry 1 kept verbatim.",
      attributes: { topic: "career_work", sub_topic: "overview" },
      created_at: "2026-10-04T00:00:00.000Z",
      updated_at: "2026-10-06T03:00:00.000Z",
    },
    {
      id: idHuge2,
      user_id: userId,
      project_id: projectId,
      content: hugeText2,
      attributes: { topic: "career_work", sub_topic: "overview" },
      created_at: "2026-10-04T00:00:00.000Z",
      updated_at: "2026-10-06T02:00:00.000Z",
    },
    {
      id: idShort2,
      user_id: userId,
      project_id: projectId,
      content: "Short entry 2 kept verbatim.",
      attributes: { topic: "career_work", sub_topic: "overview" },
      created_at: "2026-10-04T00:00:00.000Z",
      updated_at: "2026-10-06T01:00:00.000Z",
    },
    {
      id: idLongMeta,
      user_id: userId,
      project_id: projectId,
      content: "Cannot fit because metadata alone exceeds tiny budget.",
      attributes: { topic: "tight_meta", sub_topic: "sub_".repeat(55) },
      created_at: "2026-10-07T00:00:00.000Z",
      updated_at: "2026-10-07T02:00:00.000Z",
    },
    {
      id: idShortMeta,
      user_id: userId,
      project_id: projectId,
      content: "Short metadata fits.",
      attributes: { topic: "tight_meta", sub_topic: "ok" },
      created_at: "2026-10-07T00:00:00.000Z",
      updated_at: "2026-10-07T01:00:00.000Z",
    },
  ];

  const harness = createOfflineHarness({ profiles });
  const res = await queryProfilesBatch(harness.runtime, { userId, projectId }, {
    queries: [
      { key: "multi_huge", topics: ["career_work"], sub_topics: ["overview"], limit: 4, max_token_size: 420 },
      { key: "ties", topics: ["education"], sub_topics: ["overview"], limit: 1, max_token_size: 500 },
      { key: "ties_both", topics: ["education"], sub_topics: ["overview"], limit: 5, max_token_size: 500 },
      // Budget fits empty group + short metadata item, but cannot fit long metadata item even minimally.
      { key: "omit_unfit", topics: ["tight_meta"], max_token_size: 70 },
      // Budget fits empty group only (~9 tokens), cannot fit even one item minimally -> returns [] (never empty content shell).
      { key: "tiny_empty", topics: ["tight_meta"], max_token_size: 18 },
    ],
  });

  // Multiple huge items share remaining budget fairly while short items stay complete in original order.
  const multi = res.results[0];
  assert.deepEqual(multi.profiles.map((p) => p.id), [idHuge1, idShort1, idHuge2, idShort2]);
  assert.equal(multi.profiles[0].truncated, true);
  assert.ok(hugeText1.startsWith(multi.profiles[0].content) && multi.profiles[0].content.length > 20);
  assert.equal(multi.profiles[1].content, "Short entry 1 kept verbatim.");
  assert.equal("truncated" in multi.profiles[1], false);
  assert.equal(multi.profiles[2].truncated, true);
  assert.ok(hugeText2.startsWith(multi.profiles[2].content) && multi.profiles[2].content.length > 20);
  assert.equal(multi.profiles[3].content, "Short entry 2 kept verbatim.");
  assert.equal("truncated" in multi.profiles[3], false);
  assert.ok(countBudgetTokens(JSON.stringify(multi)) <= 420);

  // Limit=1 respects id ASC tie-break; limit=5 returns both in id ASC order.
  assert.deepEqual(res.results[1].profiles.map((p) => p.id), [idA]);
  assert.deepEqual(res.results[2].profiles.map((p) => p.id), [idA, idB]);

  // Item whose metadata + min prefix doesn't fit is omitted; subsequent fitting item is returned.
  assert.deepEqual(res.results[3].profiles.map((p) => p.id), [idShortMeta]);
  assert.ok(countBudgetTokens(JSON.stringify(res.results[3])) <= 70);

  // Tiny budget fitting only empty group omits all items cleanly without empty content shells.
  assert.deepEqual(res.results[4], { key: "tiny_empty", profiles: [] });
  assert.ok(countBudgetTokens(JSON.stringify(res.results[4])) <= 18);
});

test("HTTP boundary enforces 401/403/503 and strict 422 validation errors before reading profiles", async () => {
  const readKeyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const readToken = `mka_${readKeyId.replace(/-/g, "")}_r`;
  const writeKeyId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const writeToken = `mka_${writeKeyId.replace(/-/g, "")}_w`;

  const apiKeys = new Map<string, ApiKeyRecord>([
    [readKeyId, { project_id: projectId, scopes: ["read"], token_hash: await sha256Hex(readToken) }],
    [writeKeyId, { project_id: projectId, scopes: ["write"], token_hash: await sha256Hex(writeToken) }],
  ]);

  const harness = createOfflineHarness({ profiles: [], apiKeys });
  const postBatch = (token: string | null, rawBody: string, pathUser = userId) =>
    harness.app.request(
      `/api/users/${pathUser}/profiles/batch`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: rawBody,
      },
      harness.runtime.env,
    );

  const bodyJson = (res: Response) => res.json() as Promise<{ detail: { code: string; message: string; retryable: boolean } }>;

  // 401 unauthenticated
  const unauth = await postBatch(null, JSON.stringify({ queries: [{ key: "a", topics: ["daily_routine"] }] }));
  assert.equal(unauth.status, 401);
  assert.equal((await bodyJson(unauth)).detail.code, "unauthorized");

  // 403 write-only key lacks read scope
  const forbidden = await postBatch(writeToken, JSON.stringify({ queries: [{ key: "a", topics: ["daily_routine"] }] }));
  assert.equal(forbidden.status, 403);
  assert.equal((await bodyJson(forbidden)).detail.code, "scope_required");

  // 422 invalid_request cases (direct HTTP bypassing SDK)
  const invalidPayloads = [
    "{not json",
    JSON.stringify({ queries: [] }),
    JSON.stringify({ queries: [{ key: "a", topics: ["daily_routine"] }], extra: true }),
    JSON.stringify({ queries: [{ key: "a", topics: ["daily_routine"], query: "coffee" }] }),
    JSON.stringify({ queries: [{ key: "dup", topics: ["daily_routine"] }, { key: "dup", sub_topics: ["overview"] }] }),
    JSON.stringify({ queries: [{ key: "none" }] }),
    JSON.stringify({ queries: [{ key: "nulls", topics: null, sub_topics: null }] }),
    JSON.stringify({ queries: [{ key: "a", topics: ["daily_routine"], max_token_size: 6000 }, { key: "b", sub_topics: ["overview"] }] }),
    JSON.stringify({ queries: [{ key: "a", topics: ["daily_routine"], max_token_size: 5000 }, { key: "b", sub_topics: ["overview"], max_token_size: 5001 }] }),
  ];
  for (const payload of invalidPayloads) {
    const res = await postBatch(readToken, payload);
    assert.equal(res.status, 422, payload);
    assert.equal((await bodyJson(res)).detail.code, "invalid_request", payload);
  }

  // 422 query_budget_too_small before touching profiles table
  const tinyBudget = await postBatch(
    readToken,
    JSON.stringify({
      queries: [
        { key: "ok", topics: ["daily_routine"], max_token_size: 500 },
        { key: "impossible_budget_key", sub_topics: ["overview"], max_token_size: 1 },
      ],
    }),
  );
  assert.equal(tinyBudget.status, 422);
  assert.equal((await bodyJson(tinyBudget)).detail.code, "query_budget_too_small");
  assert.equal(harness.profileQueries.length, 0);

  // Valid request for user with zero profiles returns empty profiles array in order
  const emptyUser = await postBatch(
    readToken,
    JSON.stringify({
      queries: [
        { key: "first", topics: ["daily_routine"], sub_topics: ["overview"] },
        { key: "second", topics: ["interests_hobbies"], sub_topics: ["interaction_preferences"] },
      ],
    }),
  );
  assert.equal(emptyUser.status, 200);
  assert.deepEqual(await emptyUser.json(), {
    results: [
      { key: "first", profiles: [] },
      { key: "second", profiles: [] },
    ],
  });
  assert.equal(harness.profileQueries.length, 1);

  // 503 database_unavailable (retryable: true) must NOT be disguised as empty results
  const unavailableHarness = createOfflineHarness({
    profiles: [],
    apiKeys,
    failDbWith: new DatabaseUnavailableError(),
  });
  const unavailable = await unavailableHarness.app.request(
    `/api/users/${userId}/profiles/batch`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${readToken}`,
      },
      body: JSON.stringify({ queries: [{ key: "a", topics: ["daily_routine"] }] }),
    },
    unavailableHarness.runtime.env,
  );
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), {
    detail: {
      code: "database_unavailable",
      message: "Database temporarily unavailable",
      retryable: true,
    },
  });

  // OpenAPI unicode code-point length (64 non-BMP chars = 128 UTF-16 units) is accepted; 65 is 422 before DB read.
  const unicodeHarness = createOfflineHarness({ profiles: [], apiKeys });
  const key64 = "😀".repeat(64);
  const key65 = "😀".repeat(65);
  const ok64 = await unicodeHarness.app.request(
    `/api/users/${userId}/profiles/batch`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${readToken}`,
      },
      body: JSON.stringify({ queries: [{ key: key64, topics: ["daily_routine"] }] }),
    },
    unicodeHarness.runtime.env,
  );
  assert.equal(ok64.status, 200);
  assert.deepEqual(await ok64.json(), { results: [{ key: key64, profiles: [] }] });
  assert.equal(unicodeHarness.profileQueries.length, 1);

  const bad65 = await unicodeHarness.app.request(
    `/api/users/${userId}/profiles/batch`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${readToken}`,
      },
      body: JSON.stringify({ queries: [{ key: key65, topics: ["daily_routine"] }] }),
    },
    unicodeHarness.runtime.env,
  );
  assert.equal(bad65.status, 422);
  assert.equal((await bodyJson(bad65)).detail.code, "invalid_request");
  assert.equal(unicodeHarness.profileQueries.length, 1);
});

test("literal special tokens (<|endoftext|>) in keys and profile contents count as plain text without 500 or rewriting", async () => {
  const readKeyId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const readToken = `mka_${readKeyId.replace(/-/g, "")}_special`;
  const apiKeys = new Map<string, ApiKeyRecord>([
    [readKeyId, { project_id: projectId, scopes: ["read"], token_hash: await sha256Hex(readToken) }],
  ]);

  const hugeSpecialId = uuid(701);
  const shortSpecialId = uuid(702);
  const otherGroupId = uuid(703);
  const detailSpecialId = uuid(704);
  const shortSpecialContent = "User discussed literal <|endoftext|> and <|endofprompt|> delimiters.";
  const otherGroupContent = "Normal preference with literal <|endoftext|> note.";
  const detailSpecialContent = "Same-dimension detail mentioning <|endoftext|> handling.";

  const hugeSpecialContent = "Oversized <|endoftext|> block. ".repeat(80);
  const unicodeRichContent = "序幕😀👨‍👩‍👧‍👦cafe\u0301中文".repeat(60);
  const escapedContent = "\"quote\"\\slash\nline\t\u0000end|".repeat(80);
  const unicodeId = uuid(705);
  const escapedId = uuid(706);

  const profiles: StoredProfile[] = [
    {
      id: hugeSpecialId,
      user_id: userId,
      project_id: projectId,
      content: hugeSpecialContent,
      attributes: { topic: "career_work", sub_topic: "overview" },
      created_at: "2026-10-08T00:00:00.000Z",
      updated_at: "2026-10-08T00:00:00.000Z",
    },
    {
      id: shortSpecialId,
      user_id: userId,
      project_id: projectId,
      content: shortSpecialContent,
      attributes: { topic: "career_work", sub_topic: "overview" },
      created_at: "2026-10-07T00:00:00.000Z",
      updated_at: "2026-10-07T00:00:00.000Z",
    },
    {
      id: otherGroupId,
      user_id: userId,
      project_id: projectId,
      content: otherGroupContent,
      attributes: { topic: "interests_hobbies", sub_topic: "interaction_preferences" },
      created_at: "2026-10-06T00:00:00.000Z",
      updated_at: "2026-10-06T00:00:00.000Z",
    },
    {
      id: detailSpecialId,
      user_id: userId,
      project_id: projectId,
      content: detailSpecialContent,
      attributes: { topic: "career_work", sub_topic: "tokenizer_notes" },
      created_at: "2026-10-05T00:00:00.000Z",
      updated_at: "2026-10-05T00:00:00.000Z",
    },
    {
      id: unicodeId,
      user_id: userId,
      project_id: projectId,
      content: unicodeRichContent,
      attributes: { topic: "unicode_test", sub_topic: "overview" },
      created_at: "2026-10-05T00:00:00.000Z",
      updated_at: "2026-10-05T00:00:00.000Z",
    },
    {
      id: escapedId,
      user_id: userId,
      project_id: projectId,
      content: escapedContent,
      attributes: { topic: "escape_test", sub_topic: "overview" },
      created_at: "2026-10-05T00:00:00.000Z",
      updated_at: "2026-10-05T00:00:00.000Z",
    },
  ];

  const harness = createOfflineHarness({ profiles, apiKeys });
  const sdk = new MemoiaClient({
    baseUrl: "https://memoia.invalid",
    apiKey: readToken,
    fetch: async (input, init) => harness.app.request(String(input), init, harness.runtime.env),
  });

  const specialKey = "key:<|endoftext|>";
  const res = await sdk.queryProfilesBatch(userId, {
    queries: [
      { key: specialKey, topics: ["career_work"], sub_topics: ["overview"], max_token_size: 180 },
      { key: "prefs", topics: ["interests_hobbies"], sub_topics: ["interaction_preferences"], max_token_size: 500 },
      { key: "unicode", topics: ["unicode_test"], sub_topics: ["overview"], max_token_size: 95 },
      { key: "escaped", topics: ["escape_test"], sub_topics: ["overview"], max_token_size: 95 },
    ],
  });

  assert.deepEqual(res.results.map((r) => r.key), [specialKey, "prefs", "unicode", "escaped"]);
  // Oversized <|endoftext|> entry is truncated verbatim with truncated: true while shorter <|endoftext|> entry stays complete.
  assert.deepEqual(res.results[0].profiles.map((p) => p.id), [hugeSpecialId, shortSpecialId]);
  assert.equal(res.results[0].profiles[0].truncated, true);
  assert.ok(hugeSpecialContent.startsWith(res.results[0].profiles[0].content));
  assert.ok(res.results[0].profiles[0].content.length > 0 && res.results[0].profiles[0].content.length < hugeSpecialContent.length);
  assert.equal(res.results[0].profiles[1].content, shortSpecialContent);
  assert.equal("truncated" in res.results[0].profiles[1], false);
  assert.ok(countBudgetTokens(JSON.stringify(res.results[0])) <= 180);

  // Other group remains completely usable and returns verbatim <|endoftext|> content.
  assert.deepEqual(res.results[1].profiles.map((p) => p.id), [otherGroupId]);
  assert.equal(res.results[1].profiles[0].content, otherGroupContent);

  // Unicode truncation never splits surrogate pairs, ZWJ emoji, or combining marks.
  const uItem = res.results[2].profiles[0];
  assert.equal(uItem.id, unicodeId);
  assert.equal(uItem.truncated, true);
  assert.ok(unicodeRichContent.startsWith(uItem.content) && uItem.content.length > 0 && uItem.content.length < unicodeRichContent.length);
  assert.equal(
    /[\uD800-\uDFFF]/.test(uItem.content.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "")),
    false,
    "truncated Unicode prefix must have no lone surrogates",
  );
  // Check grapheme boundary alignment: remaining suffix must not start with a combining mark, ZWJ, or VS.
  const nextCharAfterCut = unicodeRichContent.slice(uItem.content.length);
  assert.equal(/^[\u0300-\u036f\u200d\ufe0e\ufe0f]/.test(nextCharAfterCut), false);
  assert.ok(countBudgetTokens(JSON.stringify(res.results[2])) <= 95);

  // Escaping-heavy JSON content fits strictly within actual serialized token budget.
  const eItem = res.results[3].profiles[0];
  assert.equal(eItem.id, escapedId);
  assert.equal(eItem.truncated, true);
  assert.ok(escapedContent.startsWith(eItem.content) && eItem.content.length > 0 && eItem.content.length < escapedContent.length);
  assert.ok(countBudgetTokens(JSON.stringify(res.results[3])) <= 95);

  // Follow-up queryProfiles excluding loaded overviews still retrieves same-dimension <|endoftext|> detail.
  const detailRes = await sdk.queryProfiles(userId, {
    topic: "career_work",
    exclude_ids: [hugeSpecialId, shortSpecialId],
  });
  assert.deepEqual(detailRes.profiles.map((p) => p.id), [detailSpecialId]);
  assert.equal(detailRes.profiles[0].content, detailSpecialContent);
});

test("prefix truncation regressions: short-first promotion, BPE non-monotonicity, >64-unit grapheme, and non-whitespace minimum", async () => {
  const id1 = "00000000-0000-4000-8000-000000000001";
  const id2 = "00000000-0000-4000-8000-000000000002";
  const ts = "2026-10-05T12:00:00.000Z";
  const make = (id: string, content: string, updatedAt = ts): StoredProfile => ({
    id,
    user_id: userId,
    project_id: projectId,
    content,
    attributes: { topic: "career_work", sub_topic: "overview" },
    created_at: updatedAt,
    updated_at: updatedAt,
  });

  // 1. Short-first promotion after reserving minimums: budget=148 keeps short item complete + 14-char prefix of huge first item.
  const huge1 = "超长正文".repeat(400);
  const short2 = "喜欢言简意赅的回答，说清理由，先给结论再展开。";
  const r1 = await queryProfilesBatch(
    createOfflineHarness({ profiles: [make(id1, huge1), make(id2, short2)] }).runtime,
    { userId, projectId },
    { queries: [{ key: "k", topics: ["career_work"], sub_topics: ["overview"], max_token_size: 148 }] },
  );
  assert.deepEqual(r1.results[0].profiles.map((p) => p.id), [id1, id2]);
  assert.equal(r1.results[0].profiles[0].truncated, true);
  assert.ok(huge1.startsWith(r1.results[0].profiles[0].content));
  assert.ok(r1.results[0].profiles[0].content.length >= 14);
  assert.equal(r1.results[0].profiles[1].content, short2);
  assert.equal("truncated" in r1.results[0].profiles[1], false);
  assert.ok(countBudgetTokens(JSON.stringify(r1.results[0])) <= 148);

  // 2. BPE non-monotonicity: budget=67 extends past "info" to full "information " (same 67 tokens).
  const infoText = "information technology and communication. ".repeat(20);
  const r2 = await queryProfilesBatch(
    createOfflineHarness({ profiles: [make(id1, infoText)] }).runtime,
    { userId, projectId },
    { queries: [{ key: "k", topics: ["career_work"], sub_topics: ["overview"], max_token_size: 67 }] },
  );
  assert.equal(r2.results[0].profiles.length, 1);
  assert.equal(r2.results[0].profiles[0].truncated, true);
  assert.equal(r2.results[0].profiles[0].content, "information ");
  assert.equal(countBudgetTokens(JSON.stringify(r2.results[0])), 67);

  // 3. First grapheme > 64 UTF-16 units ("a" + 99 combining marks = 100 units, needs 166 tokens > 130): omit instead of slicing grapheme.
  const longGraphemeText = "a" + "\u0301".repeat(99) + "文".repeat(260);
  const r3 = await queryProfilesBatch(
    createOfflineHarness({ profiles: [make(id1, longGraphemeText), make(id2, "正常条目")] }).runtime,
    { userId, projectId },
    { queries: [{ key: "k", topics: ["career_work"], sub_topics: ["overview"], max_token_size: 130 }] },
  );
  assert.deepEqual(r3.results[0].profiles.map((p) => p.id), [id2]);
  assert.equal(r3.results[0].profiles[0].content, "正常条目");
  assert.equal("truncated" in r3.results[0].profiles[0], false);
  assert.ok(countBudgetTokens(JSON.stringify(r3.results[0])) <= 130);

  // 4. Leading whitespace: never emit whitespace-only prefix; omit when only spaces fit, preserve leading spaces when valid prefix fits.
  const spacedLong = " \n\t".repeat(40) + "保留前导空白的正文".repeat(100);
  const onlySpacesTokens = countBudgetTokens(
    JSON.stringify({
      key: "k",
      profiles: [{ id: id1, topic: "career_work", sub_topic: "overview", content: " \n\t".repeat(40), updated_at: ts, truncated: true }],
    }),
  );
  const withFirstCharTokens = countBudgetTokens(
    JSON.stringify({
      key: "k",
      profiles: [{ id: id1, topic: "career_work", sub_topic: "overview", content: " \n\t".repeat(40) + "保", updated_at: ts, truncated: true }],
    }),
  );
  assert.ok(withFirstCharTokens > onlySpacesTokens);
  // Budget fits spaces + metadata only, NOT first non-whitespace grapheme -> omit id1 and keep id2.
  const r4Omit = await queryProfilesBatch(
    createOfflineHarness({ profiles: [make(id1, spacedLong), make(id2, "后续条目")] }).runtime,
    { userId, projectId },
    { queries: [{ key: "k", topics: ["career_work"], sub_topics: ["overview"], max_token_size: onlySpacesTokens }] },
  );
  assert.deepEqual(r4Omit.results[0].profiles.map((p) => p.id), [id2]);
  assert.equal(r4Omit.results[0].profiles[0].content, "后续条目");

  // Budget fits leading whitespace + non-whitespace prefix -> preserves original leading whitespace verbatim.
  const r4Keep = await queryProfilesBatch(
    createOfflineHarness({ profiles: [make(id1, spacedLong)] }).runtime,
    { userId, projectId },
    { queries: [{ key: "k", topics: ["career_work"], sub_topics: ["overview"], max_token_size: withFirstCharTokens + 15 }] },
  );
  assert.equal(r4Keep.results[0].profiles.length, 1);
  assert.equal(r4Keep.results[0].profiles[0].truncated, true);
  assert.ok(r4Keep.results[0].profiles[0].content.startsWith(" \n\t".repeat(40) + "保"));
  assert.ok(spacedLong.startsWith(r4Keep.results[0].profiles[0].content));
  assert.ok(r4Keep.results[0].profiles[0].content.trim().length > 0);
  assert.ok(countBudgetTokens(JSON.stringify(r4Keep.results[0])) <= withFirstCharTokens + 15);

  // 5. Large contiguous CJK first item ("信息".repeat(4000)) + 11 normal items in 6000-token group:
  // keeps all 11 normal items complete and maximizes first item's verbatim prefix strictly within 6000 tokens.
  const cjkLong = "信息".repeat(4000);
  const cjkShort = "喜欢简洁的回答。".repeat(25);
  const cjkRows = Array.from({ length: 12 }, (_, i) => ({
    id: `11111111-1111-4111-8111-${String(i + 1).padStart(12, "0")}`,
    user_id: userId,
    project_id: projectId,
    content: i === 0 ? cjkLong : cjkShort,
    attributes: { topic: "career_work", sub_topic: "overview" },
    created_at: "2026-11-11T00:00:00.000Z",
    updated_at: "2026-11-11T00:00:00.000Z",
  }));
  const r5 = await queryProfilesBatch(
    createOfflineHarness({ profiles: cjkRows }).runtime,
    { userId, projectId },
    { queries: [{ key: "a", topics: ["career_work"], limit: 24, max_token_size: 6000 }] },
  );
  assert.equal(r5.results[0].profiles.length, 12);
  assert.equal(r5.results[0].profiles[0].truncated, true);
  assert.ok(cjkLong.startsWith(r5.results[0].profiles[0].content));
  assert.ok(r5.results[0].profiles[0].content.length >= 7000 && r5.results[0].profiles[0].content.length < cjkLong.length);
  for (const item of r5.results[0].profiles.slice(1)) {
    assert.equal(item.content, cjkShort);
    assert.equal("truncated" in item, false);
  }
  assert.ok(countBudgetTokens(JSON.stringify(r5.results[0])) <= 6000);
});
