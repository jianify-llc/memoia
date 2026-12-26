import type { Runtime } from "./runtime";
import { USAGE_HISTORY_DAYS, type Sql, type UserScope } from "./db";
import { SourceError } from "./errors";
import { languageSetting } from "./config";
import { emitStructuredLog } from "./telemetry";
import { type SourceObservation, sourceObservations } from "./temporal";
import { embeddings, countBudgetTokens, getConfig as getModelConfig, type DirectQueryTarget } from "./models";
import { encode as encodePlainTokens, decode as decodePlainTokens } from "gpt-tokenizer/encoding/o200k_base";
import { parse as parseYaml } from "yaml";
import { TaskLeaseLost, TaskYield } from "@jianify/legato";

type Query = {
  query?: string | null;
  ids?: string[];
  exclude_ids?: string[];
  limit?: number;
  max_token_size?: number;
  source_ids?: string[];
  recorded_after?: string | null;
  recorded_before?: string | null;
  event_after?: string | null;
  event_before?: string | null;
  created_after?: string | null;
  created_before?: string | null;
  fact_ids?: string[];
  topic?: string | null;
  sub_topic?: string | null;
  navigation?: {
    excludeEventIds: string[];
    excludeProfileIds: string[];
    excludeProfileTopics: string[];
    includeEvents: boolean;
  };
};
const params = (scope: UserScope) => [scope.userId, scope.projectId];
const MAX_QUERY_CANDIDATES = 500;
const limit = (input: Query) => input.limit ?? 10;
const budget = (input: Query) => input.max_token_size ?? 8192;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validIds = (ids: unknown): string[] =>
  Array.isArray(ids)
    ? ids
        .filter((id): id is string => typeof id === "string" && uuid.test(id))
        .map((id) => id.toLowerCase())
    : [];
function fits(value: unknown, max: number): boolean {
  return countBudgetTokens(JSON.stringify(value)) <= max;
}
async function complete(
  runtime: Runtime,
  scope: UserScope,
  field: "facts" | "events" | "profiles",
  input: Query,
  load: (tx: Sql, page: Array<{ id: string; score: number }>) => Promise<any[]>,
) {
  const result: Record<string, any[]> = { [field]: [] };
  if (!fits(result, budget(input)))
    throw new SourceError(
      "query_budget_too_small",
      "Query budget cannot fit an empty result",
      422,
      false,
    );
  // Each ranker gets its own window. Bound direct reads only after combining both scores.
  const ranking = (await rank(runtime, scope, field, input)).slice(0, MAX_QUERY_CANDIDATES);
  if (!ranking.length) return result;
  const tx = runtime.db;
  for (let start = 0; start < ranking.length; start += 20) {
    const entries = await load(tx, ranking.slice(start, start + 20));
    for (const item of entries) {
      if (fits({ [field]: [...result[field], item] }, budget(input)))
        result[field].push(item);
      if (result[field].length >= limit(input)) return result;
    }
  }
  return result;
}
export async function pendingFactChanges(
  tx: Sql,
  scope: UserScope,
  ids: string[] | null,
): Promise<Set<string>> {
  if (ids?.length === 0) return new Set();
  const r = await tx.query(
    `SELECT DISTINCT x.value->>'fact_id' AS id FROM memoia.memory_blobs b
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(b.fact_changes,'[]'::jsonb)) x(value)
    WHERE b.user_id=$1 AND b.project_id=$2 AND b.fact_completed_at IS NOT NULL
      AND (b.flush_operation_id IS NULL OR NOT EXISTS (SELECT 1 FROM memoia.memory_operations o JOIN memoia.queue_tasks t ON t.id=o.id WHERE o.id=b.flush_operation_id AND o.user_id=$1 AND o.project_id=$2 AND o.kind='flush' AND t.status='succeeded'))
      AND x.value->>'kind' IN ('updated','evidence','deleted') AND ($3::text[] IS NULL OR x.value->>'fact_id'=ANY($3::text[]))
    UNION SELECT DISTINCT x.value->>'fact_id' FROM memoia.memory_operations o LEFT JOIN memoia.queue_tasks t ON t.id=o.id
    CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.request->'legacy_changes','[]'::jsonb)) x(value)
    WHERE o.user_id=$1 AND o.project_id=$2 AND o.kind='flush' AND t.status IS DISTINCT FROM 'succeeded'
      AND x.value->>'kind' IN ('updated','evidence','deleted') AND ($3::text[] IS NULL OR x.value->>'fact_id'=ANY($3::text[]))
    ${ids === null ? 'LIMIT 1' : ''}`,
    [...params(scope), ids],
  );
  return new Set(r.rows.map((row) => row.id));
}
// Vectors stay in PostgreSQL for ranking. Direct and linked facts expose the same evidence.
const detailColumns = {
  facts: `f.id,f.blob_id,f.content,f.topic,f.sub_topic,f.subject,f.reporter,f.certainty,
    f.revision,f.created_at,f.updated_at,f.support_groups,f.fact_time,f.occurred_at,
    b.source_id,b.external_id`,
  events: "e.id,e.event_data,e.created_at,e.updated_at",
  profiles: "p.*",
};

async function factRows(tx: Sql, scope: UserScope, ids: string[]) {
  if (!ids.length) return [];
  return (
    await tx.query(
      `SELECT ${detailColumns.facts} FROM memoia.memory_facts f JOIN memoia.memory_blobs b
    ON b.id=f.blob_id AND b.user_id=f.user_id AND b.project_id=f.project_id
    WHERE f.user_id=$1 AND f.project_id=$2 AND f.id=ANY($3::uuid[])`,
      [...params(scope), ids],
    )
  ).rows;
}
async function evidence(tx: Sql, scope: UserScope, rows: any[]) {
  const bySource = new Map<string, Set<string>>();
  for (const row of rows) {
    const ids = bySource.get(row.source_id) ?? new Set<string>();
    for (const group of row.support_groups ?? [])
      for (const id of group) ids.add(id);
    bySource.set(row.source_id, ids);
  }
  const observations = new Map<string, Map<string, SourceObservation>>();
  const pairs = [...bySource].flatMap(([source, ids]) => [...ids].map((id) => ({ source, id })));
  if (pairs.length) {
    const { rows } = await tx.query<SourceObservation & { source_id: string }>(
      `SELECT m.source_id,m.message_id,m.occurred_at,m.time_zone
       FROM unnest($3::text[],$4::text[]) AS wanted(source_id,message_id)
       JOIN memoia.memory_messages m USING (source_id,message_id)
       WHERE m.user_id=$1 AND m.project_id=$2 AND NOT m.deleted`,
      [...params(scope), pairs.map(({ source }) => source), pairs.map(({ id }) => id)],
    );
    for (const row of rows) {
      let source = observations.get(row.source_id);
      if (!source) {
        source = new Map();
        observations.set(row.source_id, source);
      }
      source.set(row.message_id, row);
    }
  }
  return new Map(
    rows.map((row) => [
      row.id,
      {
        fact_id: row.id,
        blob_id: row.external_id ?? row.blob_id,
        content: row.content,
        topic: row.topic,
        sub_topic: row.sub_topic,
        subject: row.subject,
        reporter: row.reporter,
        certainty: row.certainty,
        revision: Number(row.revision),
        created_at: row.created_at,
        updated_at: row.updated_at,
        support_groups: row.support_groups,
        fact_time: row.fact_time,
        source_messages: sourceObservations(
          row.support_groups,
          observations.get(row.source_id),
        ),
      },
    ]),
  );
}
function pool(
  kind: "facts" | "events" | "profiles",
  scope: UserScope,
  input: Query,
) {
  const v: any[] = [...params(scope)];
  const add = (x: any) => {
    v.push(x);
    return `$${v.length}`;
  };
  const alias = kind === "facts" ? "f" : kind === "events" ? "e" : "p";
  const clauses = [`${alias}.user_id=$1`, `${alias}.project_id=$2`];
  if (input.ids?.length)
    clauses.push(`${alias}.id=ANY(${add(input.ids)}::uuid[])`);
  if (input.exclude_ids?.length)
    clauses.push(`NOT (${alias}.id=ANY(${add(input.exclude_ids)}::uuid[]))`);
  const temporal = (column: string, start: any, end: any) => {
    if (start) clauses.push(`${column}>=${add(start)}`);
    if (end) clauses.push(`${column}<=${add(end)}`);
  };
  if (kind === "facts") {
    if (input.source_ids?.length)
      clauses.push(`b.source_id=ANY(${add(input.source_ids)}::text[])`);
    if (input.navigation) {
      const n = input.navigation;
      const profiles = `EXISTS (SELECT 1 FROM memoia.user_profiles np WHERE np.user_id=f.user_id AND np.project_id=f.project_id AND NOT (np.id=ANY(${add(n.excludeProfileIds)}::uuid[])) AND (np.attributes->>'topic' IS NULL OR NOT (np.attributes->>'topic'=ANY(${add(n.excludeProfileTopics)}::text[]))) AND np.attributes->'fact_ids' @> jsonb_build_array(f.id::text))`;
      const events = n.includeEvents
        ? ` OR EXISTS (SELECT 1 FROM memoia.memory_event_facts ne JOIN memoia.user_events ee ON ee.id=ne.event_id AND ee.user_id=ne.user_id AND ee.project_id=ne.project_id WHERE ne.user_id=f.user_id AND ne.project_id=f.project_id AND ne.fact_id=f.id AND NOT (ee.id=ANY(${add(n.excludeEventIds)}::uuid[])))`
        : "";
      clauses.push(`(${profiles}${events})`);
    }
    temporal("f.occurred_at", input.recorded_after, input.recorded_before);
    if (input.event_after)
      clauses.push(`f.fact_time->>'end'>=${add(input.event_after)}`);
    if (input.event_before)
      clauses.push(`f.fact_time->>'start'<=${add(input.event_before)}`);
  } else if (kind === "events") {
    temporal("e.created_at", input.created_after, input.created_before);
    if (input.fact_ids?.length || input.event_after || input.event_before) {
      const sub = [
        "ef.event_id=e.id",
        "ef.user_id=e.user_id",
        "ef.project_id=e.project_id",
        `NOT EXISTS (
        SELECT 1 FROM memoia.memory_blobs pb CROSS JOIN LATERAL jsonb_array_elements(COALESCE(pb.fact_changes,'[]'::jsonb)) pc(value)
        WHERE pb.user_id=f.user_id AND pb.project_id=f.project_id AND pb.fact_completed_at IS NOT NULL
          AND (pb.flush_operation_id IS NULL OR NOT EXISTS (SELECT 1 FROM memoia.memory_operations po JOIN memoia.queue_tasks pt ON pt.id=po.id WHERE po.id=pb.flush_operation_id AND po.user_id=f.user_id AND po.project_id=f.project_id AND po.kind='flush' AND pt.status='succeeded'))
          AND pc.value->>'kind' IN ('updated','evidence','deleted') AND pc.value->>'fact_id'=f.id::text)`,
        `NOT EXISTS (
        SELECT 1 FROM memoia.memory_operations po LEFT JOIN memoia.queue_tasks pt ON pt.id=po.id CROSS JOIN LATERAL jsonb_array_elements(COALESCE(po.request->'legacy_changes','[]'::jsonb)) pc(value)
        WHERE po.user_id=f.user_id AND po.project_id=f.project_id AND po.kind='flush' AND pt.status IS DISTINCT FROM 'succeeded'
          AND pc.value->>'kind' IN ('updated','evidence','deleted') AND pc.value->>'fact_id'=f.id::text)`,
      ];
      if (input.fact_ids?.length)
        sub.push(`f.id=ANY(${add(input.fact_ids)}::uuid[])`);
      if (input.event_after)
        sub.push(`f.fact_time->>'end'>=${add(input.event_after)}`);
      if (input.event_before)
        sub.push(`f.fact_time->>'start'<=${add(input.event_before)}`);
      clauses.push(
        `EXISTS (SELECT 1 FROM memoia.memory_event_facts ef JOIN memoia.memory_facts f ON f.id=ef.fact_id AND f.user_id=ef.user_id AND f.project_id=ef.project_id WHERE ${sub.join(" AND ")})`,
      );
    }
  } else {
    if (input.topic != null)
      clauses.push(`p.attributes->>'topic'=${add(input.topic)}`);
    if (input.sub_topic != null)
      clauses.push(`p.attributes->>'sub_topic'=${add(input.sub_topic)}`);
  }
  const from =
    kind === "facts"
      ? "memoia.memory_facts f JOIN memoia.memory_blobs b ON b.id=f.blob_id AND b.user_id=f.user_id AND b.project_id=f.project_id"
      : kind === "events"
        ? "memoia.user_events e"
        : "memoia.user_profiles p";
  const text =
    kind === "facts"
      ? "COALESCE(f.search_text,f.content)"
      : kind === "events"
        ? "concat_ws(' ',e.event_data->>'title',e.event_data->>'summary',e.event_data->>'keywords',e.event_data->>'content',e.event_data->>'event_tip')"
        : "concat_ws(' ',p.content,p.attributes->>'topic',p.attributes->>'sub_topic')";
  const timestamp =
    kind === "facts"
      ? "f.occurred_at"
      : kind === "events"
        ? "e.created_at"
        : "p.updated_at";
  return { v, alias, from, where: clauses.join(" AND "), text, timestamp };
}
async function queryVector(
  runtime: Runtime,
  scope: UserScope,
  query: string,
  options: {
    target?: DirectQueryTarget;
    allowLexicalFallback?: boolean;
    beforeRequest?: () => void;
  } = {},
): Promise<string | null> {
  function degraded(reason: "disabled" | "timeout" | "upstream_error" | "config_rejected") {
    emitStructuredLog({ event: "retrieval_vector_degraded", reason, project_id: scope.projectId }, "warn");
    return null;
  }
  const config = await getModelConfig(runtime, scope.projectId);
  if (!config.enable_event_embedding) return degraded("disabled");
  const timer = AbortSignal.timeout(8000);
  try {
    const signal = runtime.signal
      ? AbortSignal.any([runtime.signal, timer])
      : timer;
    const [embedding] = await embeddings(
      { ...runtime, signal },
      scope.projectId,
      [query],
      "query",
      scope.userId,
      config,
      options.beforeRequest,
      options.target,
    );
    return embedding ? `[${embedding.join(",")}]` : null;
  } catch (error: any) {
    if (error instanceof TaskYield || error instanceof TaskLeaseLost) throw error;
    if (runtime.signal?.aborted) throw error;
    if (options.allowLexicalFallback && error instanceof SourceError &&
        error.code === "embedding_configuration_rejected") return degraded("config_rejected");
    const status = error?.status;
    if (
      (error instanceof SourceError &&
        !error.retryable) ||
      (typeof status === "number" &&
        status >= 400 &&
        status < 500 &&
        status !== 429)
    )
      throw new SourceError(
        "query_configuration",
        "Query provider configuration rejected",
        422,
        false,
      );
    const timedOut = timer.aborted || Date.now() >= runtime.deadline || error?.name === "TimeoutError";
    return degraded(timedOut ? "timeout" : "upstream_error");
  }
}
async function semanticRank(
  db: Runtime["db"],
  embedding: string | null,
  column: string,
  values: unknown[],
  statement: (distance: string) => string,
) {
  if (!embedding) return [];
  const schema = await db.vectorSchema();
  const distance = `${column} OPERATOR(${schema}.<=>) $${values.length + 1}::${schema}.vector`;
  return (await db.query(statement(distance), [...values, embedding])).rows;
}

function rankingCap(count: number) {
  return Math.min(MAX_QUERY_CANDIDATES, Math.max(50, count * 5));
}

async function rank(
  runtime: Runtime,
  scope: UserScope,
  kind: "facts" | "events" | "profiles",
  input: Query,
  sharedVector?: Promise<string | null>,
  cap = rankingCap(limit(input)),
) {
  const base = pool(kind, scope, input);
  if (!input.query) {
    const r = await runtime.db.query(
      `SELECT ${base.alias}.id FROM ${base.from} WHERE ${base.where} ORDER BY ${base.timestamp} DESC,${base.alias}.id LIMIT ${cap}`,
      base.v,
    );
    return r.rows.map((row) => ({ id: row.id, score: 0 }));
  }
  const lexical = runtime.db.query(
    `SELECT ${base.alias}.id FROM ${base.from} WHERE ${base.where}
    AND (to_tsvector('simple',${base.text}) @@ websearch_to_tsquery('simple',$${base.v.length + 1}) OR position(lower($${base.v.length + 1}) in lower(${base.text}))>0)
    ORDER BY ts_rank_cd(to_tsvector('simple',${base.text}),websearch_to_tsquery('simple',$${base.v.length + 1})) DESC,${base.alias}.id LIMIT ${cap}`,
    [...base.v, input.query],
  );
  const [lex, embedding] = await Promise.all([
    lexical,
    kind === "profiles" ? null : sharedVector ??
      queryVector(runtime, scope, input.query, { target: { kind, ids: input.ids } }),
  ]);
  const sem = await semanticRank(
    runtime.db,
    embedding,
    `${base.alias}.embedding`,
    base.v,
    (distance) => `SELECT ${base.alias}.id FROM ${base.from} WHERE ${base.where}
      AND ${base.alias}.embedding IS NOT NULL AND 1-(${distance}) > 0.2
      ORDER BY ${distance},${base.alias}.id LIMIT ${cap}`,
  );
  const scores = new Map<string, number>();
  for (const rows of [lex.rows, sem])
    rows.forEach((row, i) =>
      scores.set(row.id, (scores.get(row.id) ?? 0) + 1 / (61 + i)),
    );
  return [...scores]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
async function hydrateFacts(tx: Sql, scope: UserScope, ids: string[]) {
  const rows = await factRows(tx, scope, ids);
  const proof = await evidence(tx, scope, rows);
  return new Map(
    rows.map((row) => [row.id, { row, proof: proof.get(row.id) }]),
  );
}
function factEntry(row: any, proof: any, score: number) {
  return {
    id: row.id,
    content: row.content,
    source_id: row.source_id,
    blob_id: proof.blob_id,
    score,
    occurred_at: row.occurred_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    evidence: proof,
  };
}
async function selectedRows(
  tx: Sql,
  scope: UserScope,
  kind: "facts" | "events" | "profiles",
  input: Query,
  ids: string[],
) {
  if (!ids.length) return [];
  const b = pool(kind, scope, input);
  return (
    await tx.query(
      `SELECT ${detailColumns[kind]} FROM ${b.from} WHERE ${b.where} AND ${b.alias}.id=ANY($${b.v.length + 1}::uuid[])`,
      [...b.v, ids],
    )
  ).rows;
}
async function views(tx: Sql, scope: UserScope, rows: any[]) {
  if (!rows.length) return [];
  const edges = (
    await tx.query(
      `SELECT event_id,fact_id FROM memoia.memory_event_facts WHERE user_id=$1 AND project_id=$2 AND event_id=ANY($3::uuid[]) ORDER BY fact_id`,
      [...params(scope), rows.map((row) => row.id)],
    )
  ).rows;
  const ids = [...new Set(edges.map((edge) => edge.fact_id))];
  const [pendingIds, hydrated] = await Promise.all([
    pendingFactChanges(tx, scope, ids),
    hydrateFacts(tx, scope, ids),
  ]);
  const factsByEvent = new Map<string, NonNullable<ReturnType<typeof hydrated.get>>[]>();
  for (const { event_id, fact_id } of edges) {
    if (pendingIds.has(fact_id)) continue;
    const fact = hydrated.get(fact_id);
    if (!fact) continue;
    const facts = factsByEvent.get(event_id) ?? [];
    facts.push(fact);
    factsByEvent.set(event_id, facts);
  }
  return rows.map((row) => {
    const raw = row.event_data ?? {};
    const data: Record<string, unknown> = {};
    for (const key of [
      "title",
      "summary",
      "keywords",
      "event_time",
      "location",
      "content",
      "interpretation",
      "source_id",
      "blob_id",
      "profile_delta",
      "event_tip",
      "event_tags",
    ])
      data[key] = raw[key] ?? null;
    if (Array.isArray(data.profile_delta))
      data.profile_delta = data.profile_delta.map((item: any) => ({
        content: item.content,
        attributes: item.attributes,
      }));
    if (Array.isArray(data.event_tags))
      data.event_tags = data.event_tags.map((item: any) => ({
        tag: item.tag,
        value: item.value,
      }));
    const selected = factsByEvent.get(row.id) ?? [];
    const sources = new Set(selected.map((fact) => fact.row.source_id).filter(Boolean));
    return {
      row,
      eventData: Object.assign(data, {
        evidence: selected.map((fact) => fact.proof),
        fact_ids: selected.map((fact) => fact.row.id),
      }),
      sourceId: sources.size === 1 ? [...sources][0] : null,
    };
  });
}
async function profileEntries(
  tx: Sql,
  scope: UserScope,
  rows: any[],
  scores: Map<string, number>,
) {
  const ids = [
    ...new Set(rows.flatMap((row) => validIds(row.attributes?.fact_ids))),
  ];
  const [blocked, facts] = await Promise.all([
    pendingFactChanges(tx, scope, ids),
    factRows(tx, scope, ids),
  ]);
  const byId = new Map(facts.map((row) => [row.id, row]));
  return rows.map((row) => {
    const attrs = row.attributes ?? {};
    const factIds = validIds(attrs.fact_ids)
      .filter((id) => !blocked.has(id) && byId.has(id))
      .sort();
    return {
      id: row.id,
      content: row.content,
      topic: attrs.topic ?? "",
      sub_topic: attrs.sub_topic ?? "",
      fact_ids: factIds,
      source_ids: [
        ...new Set(factIds.map((id) => byId.get(id)!.source_id)),
      ].sort(),
      score: scores.get(row.id) ?? 0,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  });
}
export async function queryFacts(
  runtime: Runtime,
  scope: UserScope,
  input: Query,
) {
  return complete(runtime, scope, "facts", input, async (tx, page) => {
    const rows = await selectedRows(
      tx,
      scope,
      "facts",
      input,
      page.map((x) => x.id),
    );
    const proof = await evidence(tx, scope, rows);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return page.flatMap(({ id, score }) =>
      byId.has(id) ? [factEntry(byId.get(id), proof.get(id), score)] : [],
    );
  });
}
export async function queryEvents(
  runtime: Runtime,
  scope: UserScope,
  input: Query,
) {
  return complete(runtime, scope, "events", input, async (tx, page) => {
    const rows = await selectedRows(
      tx,
      scope,
      "events",
      input,
      page.map((x) => x.id),
    );
    const data = await views(tx, scope, rows);
    const byId = new Map(data.map((view) => [view.row.id, view]));
    const entries = page.flatMap(({ id, score }) => {
      const view = byId.get(id);
      if (!view) return [];
      const { row, eventData } = view;
      if (input.fact_ids?.length || input.event_after || input.event_before) {
        const refs = eventData.fact_ids;
        if (
          input.fact_ids?.length &&
          !refs.some((x) => input.fact_ids!.includes(x))
        )
          return [];
        if (
          (input.event_after || input.event_before) &&
          !eventData.evidence.some(
            (p: any) =>
              p.fact_time &&
              (!input.event_after ||
                p.fact_time.end >= input.event_after) &&
              (!input.event_before ||
                p.fact_time.start <= input.event_before) &&
              (!input.fact_ids?.length ||
                input.fact_ids.includes(p.fact_id)),
          )
        )
          return [];
      }
      return [
        {
          id,
          score,
          event_data: eventData,
          created_at: row.created_at,
          updated_at: row.updated_at,
        },
      ];
    });
    return entries;
  });
}
export type ProfileBatchQueryGroup = {
  key: string;
  topics?: string[] | null;
  sub_topics?: string[] | null;
  exclude_ids?: string[];
  limit?: number;
  max_token_size?: number;
};
export type ProfileBatchQuery = {
  queries: ProfileBatchQueryGroup[];
};
export type ProfileBatchItem = {
  id: string;
  topic: string;
  sub_topic: string;
  content: string;
  updated_at: string;
  truncated?: true;
};
export type ProfileBatchResponse = {
  results: Array<{ key: string; profiles: ProfileBatchItem[] }>;
};

const plainTextEncodeOptions = { disallowedSpecial: new Set<string>() };
const graphemeSegmenter = new Intl.Segmenter("und", { granularity: "grapheme" });

function floorGrapheme(segments: Intl.Segments, rawEnd: number, length: number): number {
  if (rawEnd <= 0) return 0;
  if (rawEnd >= length) return length;
  return segments.containing(rawEnd)?.index ?? rawEnd;
}

function nextGrapheme(segments: Intl.Segments, pos: number, length: number): number {
  if (pos >= length) return length;
  const hit = segments.containing(pos);
  return hit ? hit.index + hit.segment.length : length;
}

function minValidPrefixEnd(text: string, segments: Intl.Segments): number | null {
  const firstNonSpace = text.search(/\S/);
  return firstNonSpace < 0 ? null : nextGrapheme(segments, firstNonSpace, text.length);
}

function unescapeJsonPrefix(escapedPrefix: string): string {
  let safe = escapedPrefix;
  let trailingSlashes = 0;
  for (let i = safe.length - 1; i >= 0 && safe.charCodeAt(i) === 92; i--) trailingSlashes++;
  if (trailingSlashes % 2 === 1) safe = safe.slice(0, -1);
  else {
    const partialUnicode = /(^|[^\\])(\\\\)*(\\u[0-9a-fA-F]{0,3})$/.exec(safe);
    if (partialUnicode) safe = safe.slice(0, safe.length - partialUnicode[3].length);
  }
  try {
    return JSON.parse(`"${safe}"`) as string;
  } catch {
    return "";
  }
}

type EncodedContent = {
  exact: boolean;
  rawLen: number;
  escaped: string;
  hasEscapes: boolean;
  ids: number[];
};

function encodeContentUpTo(
  text: string,
  segments: Intl.Segments,
  cap: number,
  previous?: EncodedContent,
): EncodedContent {
  const tokenTarget = cap + 4;
  if (previous && (previous.exact || previous.ids.length >= tokenTarget)) return previous;
  let len = Math.min(text.length, Math.max(512, tokenTarget * 2, previous ? previous.rawLen + 256 : 0));
  if (len < text.length) {
    const snapped = floorGrapheme(segments, len, text.length);
    len = snapped > 0 ? snapped : nextGrapheme(segments, 0, text.length);
  }
  while (true) {
    const rawSlice = len >= text.length ? text : text.slice(0, len);
    const escaped = JSON.stringify(rawSlice).slice(1, -1);
    const ids = encodePlainTokens(escaped, plainTextEncodeOptions);
    const exact = len >= text.length;
    if (exact || ids.length >= tokenTarget) {
      return { exact, rawLen: len, escaped, hasEscapes: escaped !== rawSlice, ids };
    }
    const scaled = Math.ceil(len * (tokenTarget / Math.max(1, ids.length)) * 1.15);
    const grown = Math.min(text.length, Math.max(len + 256, Math.min(len * 2, scaled)));
    const next = floorGrapheme(segments, grown, text.length);
    len = next > len ? next : text.length;
  }
}

function tokenCountToLen(
  text: string,
  segments: Intl.Segments,
  encoded: EncodedContent,
  k: number,
  minLen: number,
  maxLen: number,
): number {
  let kk = Math.min(encoded.ids.length, Math.max(0, k));
  let decoded = "";
  // Step back at most 3 tokens for split multi-byte UTF-8 sequences (strictly O(1) bounded).
  for (let back = 0; back < 4 && kk > 0; back++, kk--) {
    const candidate = decodePlainTokens(encoded.ids.slice(0, kk));
    if (encoded.escaped.startsWith(candidate)) {
      decoded = candidate;
      break;
    }
  }
  const rawLen = encoded.hasEscapes ? unescapeJsonPrefix(decoded).length : decoded.length;
  const clamped = Math.min(maxLen, rawLen);
  const snapped = floorGrapheme(segments, clamped, text.length);
  return Math.max(minLen, snapped);
}

function fitPrefixByTokens(
  text: string,
  segments: Intl.Segments,
  encoded: EncodedContent,
  startLen: number,
  maxLen: number,
  startTokenCount: number,
  extraTokens: number,
  targetGroupTokens: number,
  evalGroupTokens: (len: number) => number,
): number {
  if (startLen >= maxLen) return startLen;

  const evalCache = new Map<number, number>();
  const measureLen = (len: number): number => {
    let t = evalCache.get(len);
    if (t === undefined) {
      t = evalGroupTokens(len);
      evalCache.set(len, t);
    }
    return t;
  };

  let bestLen = startLen;
  let bestTokens = targetGroupTokens - extraTokens;
  let k = Math.min(encoded.ids.length, Math.max(1, startTokenCount + extraTokens));
  let kLo = 0;
  let kHi = encoded.ids.length + 1;

  // Step 1: Jump directly via the cached token sequence, adjusting in a small bounded number of steps.
  for (let step = 0; step < 6; step++) {
    const len = tokenCountToLen(text, segments, encoded, k, startLen, maxLen);
    if (len <= bestLen && k <= kLo) break;
    const tokens = measureLen(len);
    if (tokens <= targetGroupTokens) {
      if (len > bestLen) {
        bestLen = len;
        bestTokens = tokens;
      }
      kLo = Math.max(kLo, k);
      const gap = targetGroupTokens - tokens;
      if (gap <= 0 || k >= encoded.ids.length || len >= maxLen) break;
      const nextK = Math.min(encoded.ids.length, kHi - 1, k + gap);
      if (nextK <= k) break;
      k = nextK;
    } else {
      kHi = Math.min(kHi, k);
      const overshoot = tokens - targetGroupTokens;
      const nextK = Math.max(kLo, k - overshoot);
      if (nextK >= k) {
        if (k - 1 <= kLo) break;
        k = Math.floor((kLo + k) / 2);
      } else {
        k = nextK;
      }
    }
  }

  // Step 2: Bounded token-index binary search only when a real overshoot bracketed [kLo, kHi]
  // and spare budget still remains (never probe above kLo once exact target is already reached).
  for (
    let iter = 0;
    iter < 6 && kHi <= encoded.ids.length && kLo + 1 < kHi && bestTokens < targetGroupTokens && bestLen < maxLen;
    iter++
  ) {
    const mid = Math.floor((kLo + kHi) / 2);
    const len = tokenCountToLen(text, segments, encoded, mid, startLen, maxLen);
    if (len <= bestLen) {
      kLo = mid;
      continue;
    }
    const tokens = measureLen(len);
    if (tokens <= targetGroupTokens) {
      bestLen = len;
      bestTokens = tokens;
      kLo = mid;
    } else {
      kHi = mid;
    }
  }

  // Step 3: Local boundary adjustment (strictly bounded) for BPE merges across the closing JSON quote
  // (e.g. "information" + " " merging with `"` at the exact same token count) without scanning huge strings.
  if (bestLen < maxLen) {
    const nextEnd = nextGrapheme(segments, bestLen, text.length);
    if (nextEnd > bestLen && nextEnd <= maxLen) {
      const nextGraphemeText = text.slice(bestLen, nextEnd);
      if (bestTokens < targetGroupTokens || /^[\s.,;:!?'"()\[\]{}\-_/]$/.test(nextGraphemeText)) {
        const t = measureLen(nextEnd);
        if (t <= targetGroupTokens) {
          bestLen = nextEnd;
          bestTokens = t;
        }
      }
    }
    if (bestTokens < targetGroupTokens && kLo + 1 <= encoded.ids.length) {
      const nextTokLen = tokenCountToLen(text, segments, encoded, kLo + 1, startLen, maxLen);
      if (nextTokLen > bestLen && measureLen(nextTokLen) <= targetGroupTokens) {
        bestLen = nextTokLen;
      }
    }
  }

  return bestLen;
}

function replaceAt<T>(items: T[], index: number, value: T): T[] {
  const copy = items.slice();
  copy[index] = value;
  return copy;
}

function packBatchGroup(
  groupKey: string,
  candidates: ProfileBatchItem[],
  groupLimit: number,
  groupBudget: number,
): ProfileBatchItem[] {
  if (!candidates.length) return [];
  const emptyTokens = countBudgetTokens(JSON.stringify({ key: groupKey, profiles: [] }));
  if (emptyTokens >= groupBudget) return [];

  const segmentsById = new Map<string, Intl.Segments>();
  const contentById = new Map<string, EncodedContent>();
  const metaTokensById = new Map<string, number>();

  const getSegments = (item: ProfileBatchItem) => {
    let seg = segmentsById.get(item.id);
    if (!seg) {
      seg = graphemeSegmenter.segment(item.content);
      segmentsById.set(item.id, seg);
    }
    return seg;
  };
  const getMetaTokens = (item: ProfileBatchItem) => {
    let meta = metaTokensById.get(item.id);
    if (meta === undefined) {
      meta = countBudgetTokens(JSON.stringify({ ...item, content: "" }));
      metaTokensById.set(item.id, meta);
    }
    return meta;
  };
  const getEncodedContent = (item: ProfileBatchItem, cap: number): EncodedContent => {
    const encoded = encodeContentUpTo(item.content, getSegments(item), cap, contentById.get(item.id));
    contentById.set(item.id, encoded);
    return encoded;
  };
  const estimateItem = (item: ProfileBatchItem, cap: number) => {
    const meta = getMetaTokens(item);
    const encoded = getEncodedContent(item, Math.max(0, cap - meta));
    return { exact: encoded.exact, tokens: meta + encoded.ids.length };
  };

  // 1. Fast path: all top min(limit, candidates) fit verbatim without tokenizing huge tails.
  const top = candidates.slice(0, groupLimit);
  let fastSum = 0;
  let fastOk = true;
  for (const item of top) {
    const m = estimateItem(item, groupBudget);
    if (!m.exact || m.tokens > groupBudget) {
      fastOk = false;
      break;
    }
    fastSum += m.tokens;
  }
  if (
    fastOk &&
    emptyTokens + fastSum <= groupBudget + top.length * 2 &&
    fits({ key: groupKey, profiles: top }, groupBudget)
  )
    return top;

  // 2. Reserve minimum valid non-whitespace entry per candidate in priority order (up to limit).
  type ActiveEntry = {
    candidate: ProfileBatchItem;
    segments: Intl.Segments;
    maxTruncLen: number;
    minTokens: number;
  };
  const active: ActiveEntry[] = [];
  const profiles: ProfileBatchItem[] = [];
  for (const candidate of candidates) {
    if (active.length >= groupLimit) break;
    const segments = getSegments(candidate);
    const minEnd = minValidPrefixEnd(candidate.content, segments);
    const maxTruncLen = floorGrapheme(segments, candidate.content.length - 1, candidate.content.length);
    const canTruncate = minEnd !== null && minEnd <= maxTruncLen;
    let minEntry: ProfileBatchItem = canTruncate
      ? { ...candidate, content: candidate.content.slice(0, minEnd), truncated: true }
      : candidate;
    if (canTruncate && candidate.content.length <= 64) {
      if (countBudgetTokens(JSON.stringify(candidate)) <= countBudgetTokens(JSON.stringify(minEntry)))
        minEntry = candidate;
    }
    if (!canTruncate) {
      const m = estimateItem(candidate, groupBudget);
      if (!m.exact || m.tokens > groupBudget) continue;
    }
    const minTokens = countBudgetTokens(JSON.stringify(minEntry));
    if (emptyTokens + minTokens > groupBudget + 4) continue;
    const next = [...profiles, minEntry];
    if (fits({ key: groupKey, profiles: next }, groupBudget)) {
      active.push({ candidate, segments, maxTruncLen, minTokens });
      profiles.push(minEntry);
    }
  }
  if (!active.length) return [];

  // 3. Promote complete items from shortest to longest while keeping original order.
  let currentGroupTokens = countBudgetTokens(JSON.stringify({ key: groupKey, profiles }));
  const promotable = active
    .map((entry, idx) => ({ idx, measured: estimateItem(entry.candidate, groupBudget) }))
    .filter(({ idx, measured }) => profiles[idx].truncated === true && measured.exact && measured.tokens <= groupBudget)
    .sort((a, b) => a.measured.tokens - b.measured.tokens || a.idx - b.idx);
  for (const { idx, measured } of promotable) {
    if (currentGroupTokens + (measured.tokens - active[idx].minTokens) > groupBudget + 8) continue;
    const withFull = replaceAt(profiles, idx, active[idx].candidate);
    const nextTokens = countBudgetTokens(JSON.stringify({ key: groupKey, profiles: withFull }));
    if (nextTokens <= groupBudget) {
      profiles[idx] = active[idx].candidate;
      currentGroupTokens = nextTokens;
    }
  }

  // 4. Share remaining budget fairly across still-truncated items via cached token sequences.
  const truncatedIndices = active
    .map((_, idx) => idx)
    .filter((idx) => profiles[idx].truncated === true);
  for (let pos = 0; pos < truncatedIndices.length; pos++) {
    const idx = truncatedIndices[pos];
    const entry = active[idx];
    const remainingSlots = truncatedIndices.length - pos;
    const currentTokens = countBudgetTokens(JSON.stringify({ key: groupKey, profiles }));
    const extra = Math.max(0, groupBudget - currentTokens);
    const share = Math.floor(extra / remainingSlots) + (extra % remainingSlots > 0 ? 1 : 0);
    const target = Math.min(groupBudget, currentTokens + share);
    const startLen = profiles[idx].content.length;
    const startContentTokens = countBudgetTokens(JSON.stringify(profiles[idx].content).slice(1, -1));
    const encoded = getEncodedContent(entry.candidate, startContentTokens + share);
    const bestLen = fitPrefixByTokens(
      entry.candidate.content,
      entry.segments,
      encoded,
      startLen,
      entry.maxTruncLen,
      startContentTokens,
      share,
      target,
      (len) =>
        countBudgetTokens(
          JSON.stringify({
            key: groupKey,
            profiles: replaceAt(profiles, idx, {
              ...entry.candidate,
              content: entry.candidate.content.slice(0, len),
              truncated: true,
            }),
          }),
        ),
    );
    profiles[idx] = {
      ...entry.candidate,
      content: entry.candidate.content.slice(0, bestLen),
      truncated: true,
    };
  }

  return profiles;
}
export async function queryProfilesBatch(
  runtime: Runtime,
  scope: UserScope,
  input: ProfileBatchQuery,
): Promise<ProfileBatchResponse> {
  const queries = input.queries;
  const defaultBudget = Math.floor(8192 / queries.length);
  const seenKeys = new Set<string>();
  let totalBudget = 0;
  const groups = queries.map((group) => {
    if (seenKeys.has(group.key))
      throw new SourceError("invalid_request", "Duplicate batch query key", 422, false);
    seenKeys.add(group.key);
    const topics = group.topics == null ? null : [...new Set(group.topics)];
    const subTopics = group.sub_topics == null ? null : [...new Set(group.sub_topics)];
    if (!topics?.length && !subTopics?.length)
      throw new SourceError("invalid_request", "At least one topic or sub_topic filter is required", 422, false);
    const groupLimit = group.limit ?? 10;
    const groupBudget = group.max_token_size ?? defaultBudget;
    totalBudget += groupBudget;
    const excludeIds = group.exclude_ids?.length
      ? [...new Set(group.exclude_ids.map((id) => id.toLowerCase()))]
      : null;
    return {
      key: group.key,
      topics,
      subTopics,
      excludeIds,
      limit: groupLimit,
      cap: rankingCap(groupLimit),
      budget: groupBudget,
    };
  });
  if (totalBudget > 10_000)
    throw new SourceError("invalid_request", "Total batch token budget exceeds 10000", 422, false);
  for (const group of groups) {
    if (!fits({ key: group.key, profiles: [] }, group.budget))
      throw new SourceError(
        "query_budget_too_small",
        "Query budget cannot fit an empty result",
        422,
        false,
      );
  }
  const values: unknown[] = [...params(scope)];
  const add = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };
  const candidateBranches: string[] = [];
  const groupRows: string[] = [];
  for (const [idx, group] of groups.entries()) {
    const capParam = add(group.cap);
    const topicsParam = add(group.topics);
    const subTopicsParam = add(group.subTopics);
    const excludeParam = add(group.excludeIds);
    const predicates: string[] = [];
    if (group.topics) predicates.push(`p.attributes->>'topic'=ANY(${topicsParam}::text[])`);
    if (group.subTopics) predicates.push(`p.attributes->>'sub_topic'=ANY(${subTopicsParam}::text[])`);
    if (group.excludeIds) predicates.push(`NOT (p.id=ANY(${excludeParam}::uuid[]))`);
    candidateBranches.push(`(${predicates.join(" AND ")})`);
    groupRows.push(
      `(${idx},${capParam}::int,${topicsParam}::text[],${subTopicsParam}::text[],${excludeParam}::uuid[])`,
    );
  }
  const rows = (
    await runtime.db.query<{
      idx: number;
      id: string;
      topic: string;
      sub_topic: string;
      content: string;
      updated_at: string | Date;
    }>(
      `WITH candidates AS MATERIALIZED (
        SELECT p.id,COALESCE(p.attributes->>'topic','') AS topic,COALESCE(p.attributes->>'sub_topic','') AS sub_topic,p.content,p.updated_at
        FROM memoia.user_profiles p
        WHERE p.user_id=$1 AND p.project_id=$2 AND (${candidateBranches.join(" OR ")})
      ), groups AS (
        SELECT * FROM (VALUES ${groupRows.join(",")}) AS g(idx,cap,topics,sub_topics,exclude_ids)
      ), ranked AS (
        SELECT g.idx,c.id,c.topic,c.sub_topic,c.content,c.updated_at,ROW_NUMBER() OVER (PARTITION BY g.idx ORDER BY c.updated_at DESC,c.id ASC) AS rn,g.cap
        FROM groups g JOIN candidates c
          ON (g.topics IS NULL OR c.topic=ANY(g.topics))
         AND (g.sub_topics IS NULL OR c.sub_topic=ANY(g.sub_topics))
         AND (g.exclude_ids IS NULL OR NOT (c.id=ANY(g.exclude_ids)))
      )
      SELECT idx,id,topic,sub_topic,content,updated_at
      FROM ranked
      WHERE rn<=cap
      ORDER BY idx ASC,updated_at DESC,id ASC`,
      values,
    )
  ).rows;
  const byGroup: ProfileBatchItem[][] = groups.map(() => []);
  for (const row of rows) {
    const bucket = byGroup[Number(row.idx)];
    if (!bucket) continue;
    bucket.push({
      id: row.id,
      topic: row.topic,
      sub_topic: row.sub_topic,
      content: row.content,
      updated_at:
        row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : String(row.updated_at),
    });
  }
  return {
    results: groups.map((group, idx) => ({
      key: group.key,
      profiles: packBatchGroup(group.key, byGroup[idx], group.limit, group.budget),
    })),
  };
}
export async function queryProfiles(
  runtime: Runtime,
  scope: UserScope,
  input: Query,
) {
  return complete(runtime, scope, "profiles", input, async (tx, page) => {
    const rows = await selectedRows(
      tx,
      scope,
      "profiles",
      input,
      page.map((x) => x.id),
    );
    const scores = new Map(page.map((x) => [x.id, x.score]));
    const entries = await profileEntries(tx, scope, rows, scores);
    const byId = new Map(entries.map((row) => [row.id, row]));
    return page.flatMap(({ id }) => (byId.has(id) ? [byId.get(id)] : []));
  });
}
export async function getProfiles(runtime: Runtime, scope: UserScope) {
  const tx = runtime.db;
  const rows = (
    await tx.query(
      "SELECT * FROM memoia.user_profiles WHERE user_id=$1 AND project_id=$2",
      [...params(scope)],
    )
  ).rows;
  return {
    profiles: (await profileRecords(tx, scope, rows)).sort(
      (a, b) =>
        a.topic.localeCompare(b.topic) ||
        a.sub_topic.localeCompare(b.sub_topic) ||
        a.id.localeCompare(b.id),
    ),
  };
}
async function profileRecords(tx: Sql, scope: UserScope, rows: any[]) {
  const entries = await profileEntries(tx, scope, rows, new Map());
  const sourceById = new Map(rows.map((row) => [row.id, row.attributes]));
  return entries.map(({ score, fact_ids, ...row }) => {
    const attrs = sourceById.get(row.id);
    return attrs && !Object.hasOwn(attrs, "fact_ids")
      ? { ...row, source_ids: attrs.source_ids ?? [] }
      : row;
  });
}
export async function getProfile(runtime: Runtime, scope: UserScope, id: string) {
  const rows = await selectedRows(runtime.db, scope, "profiles", {}, [id]);
  if (!rows.length) throw new SourceError("not_found", "Profile not found", 404, false);
  return (await profileRecords(runtime.db, scope, rows))[0];
}
export async function getEvents(
  runtime: Runtime,
  scope: UserScope,
  count: number,
  days: number,
) {
  const tx = runtime.db;
  const rows = (
    await tx.query(
      `SELECT ${detailColumns.events} FROM memoia.user_events e WHERE user_id=$1 AND project_id=$2 AND created_at>now()-($3 * interval '1 day') ORDER BY created_at DESC,id LIMIT $4`,
      [...params(scope), days, count],
    )
  ).rows;
  return { events: await eventRecords(tx, scope, rows) };
}
async function eventRecords(tx: Sql, scope: UserScope, rows: any[]) {
  const data = await views(tx, scope, rows);
  return data.map(({ row, eventData: { fact_ids, ...eventData } }) => {
    return {
      id: row.id,
      event_data: eventData,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  });
}
export async function getEvent(runtime: Runtime, scope: UserScope, id: string) {
  const rows = await selectedRows(runtime.db, scope, "events", {}, [id]);
  if (!rows.length) throw new SourceError("not_found", "Event not found", 404, false);
  return (await eventRecords(runtime.db, scope, rows))[0];
}
type Search = {
  query: string;
  limit?: number;
  max_token_size?: number;
  exclude_fact_ids?: string[];
  exclude_event_ids?: string[];
  exclude_profile_ids?: string[];
  exclude_profile_topics?: string[];
  include_events?: boolean;
  event_max_tokens?: number | null;
};
export async function search(
  runtime: Runtime,
  scope: UserScope,
  input: Search,
  allowLexicalFallback = false,
  beforeRequest?: () => void,
) {
  const count = input.limit ?? 10,
    max = input.max_token_size ?? 8192,
    excludedFacts = input.exclude_fact_ids ?? [],
    excludedEvents = input.exclude_event_ids ?? [],
    excludedProfiles = input.exclude_profile_ids ?? [],
    excludedTopics = input.exclude_profile_topics ?? [];
  const bundle: { facts: any[]; events: any[]; profiles: any[] } = {
    facts: [],
    events: [],
    profiles: [],
  };
  if (!fits(bundle, max))
    throw new SourceError("search_rejected", "Search request rejected", 422, false);
  const candidateLimit = rankingCap(count);
  // Fuse the established ranking windows before limiting the rows we hydrate.
  const rankWindow = rankingCap(candidateLimit);
  const query: Query = {
    query: input.query,
    exclude_ids: excludedFacts,
  };
  const nav: Query = {
    query: input.query,
    ids: excludedFacts,
    navigation: {
      excludeEventIds: excludedEvents,
      excludeProfileIds: excludedProfiles,
      excludeProfileTopics: excludedTopics,
      includeEvents: input.include_events !== false,
    },
  };
  const vector = queryVector(runtime, scope, input.query, { allowLexicalFallback, beforeRequest });
  const [unseen, seen] = await Promise.all([
    rank(runtime, scope, "facts", query, vector, rankWindow),
    excludedFacts.length
      ? rank(runtime, scope, "facts", nav, vector, rankWindow)
      : Promise.resolve([]),
  ]);
  if (!unseen.length && !seen.length) return bundle;
  const tx = runtime.db;
  const hydrated = await hydrateFacts(
    tx,
    scope,
    [...unseen.slice(0, candidateLimit), ...seen.slice(0, candidateLimit)].map((x) => x.id),
  );
  const selectedScores = new Map<string, number>();
  for (const entry of unseen) {
    const found = hydrated.get(entry.id);
    if (!found) continue;
    const next = factEntry(found.row, found.proof, entry.score);
    if (
      bundle.facts.length < count &&
      fits({ ...bundle, facts: [...bundle.facts, next] }, max)
    ) {
      bundle.facts.push(next);
      selectedScores.set(entry.id, entry.score);
    }
  }
  for (const entry of seen)
    if (hydrated.has(entry.id)) selectedScores.set(entry.id, entry.score);
  const ids = [...selectedScores.keys()];
  const scores = ids.map((id) => selectedScores.get(id)!);
  const [profileRows, eventRows] = await Promise.all([
    ids.length
      ? tx
          .query(
            `SELECT p.* FROM memoia.user_profiles p
            CROSS JOIN LATERAL (SELECT max(s.score) AS score FROM unnest($5::text[], $6::float8[]) AS s(id,score)
              WHERE p.attributes->'fact_ids' @> jsonb_build_array(s.id)) matched
            WHERE p.user_id=$1 AND p.project_id=$2 AND NOT(p.id=ANY($3::uuid[]))
              AND (p.attributes->>'topic' IS NULL OR NOT(p.attributes->>'topic'=ANY($4::text[]))) AND matched.score IS NOT NULL
            ORDER BY matched.score DESC,p.id LIMIT $7`,
            [
              ...params(scope),
              excludedProfiles,
              excludedTopics,
              ids,
              scores,
              candidateLimit,
            ],
          )
          .then(({ rows }) => rows)
      : [],
    input.include_events !== false && ids.length
      ? tx
          .query(
            `SELECT ${detailColumns.events} FROM memoia.user_events e JOIN (
              SELECT ef.event_id,max(s.score) AS score FROM memoia.memory_event_facts ef
              JOIN unnest($4::uuid[], $5::float8[]) AS s(id,score) ON s.id=ef.fact_id
              WHERE ef.user_id=$1 AND ef.project_id=$2 AND NOT(ef.event_id=ANY($3::uuid[]))
              GROUP BY ef.event_id
          ) matched ON matched.event_id=e.id
          WHERE e.user_id=$1 AND e.project_id=$2
          ORDER BY matched.score DESC,e.id LIMIT $6`,
          [...params(scope), excludedEvents, ids, scores, candidateLimit],
          )
          .then(({ rows }) => rows)
      : [],
  ]);
  const profileCandidates = await profileEntries(tx, scope, profileRows, new Map());
  const eventViews = await views(tx, scope, eventRows);
  const associated: any[] = [];
  for (const p of profileCandidates) {
    const matched = p.fact_ids.filter((id) => selectedScores.has(id));
    if (!matched.length) continue;
    p.score = Math.max(...matched.map((id) => selectedScores.get(id)!));
    associated.push({ kind: "profiles", value: p });
  }
  for (const { row, eventData: v, sourceId } of eventViews) {
    const refs = v.fact_ids.filter((id) => selectedScores.has(id));
    if (!refs.length) continue;
    const blobs = new Set(v.evidence.map((p: any) => p.blob_id));
    associated.push({
      kind: "events",
      value: {
        id: row.id,
        content: v.content || v.event_tip || "",
        title: v.title ?? null,
        summary: v.summary ?? null,
        keywords: v.keywords ?? null,
        event_time: v.event_time ?? null,
        location: v.location ?? null,
        interpretation: v.interpretation ?? null,
        fact_ids: v.fact_ids,
        source_id: sourceId,
        blob_id: blobs.size === 1 ? [...blobs][0] : null,
        score: Math.max(...refs.map((id) => selectedScores.get(id)!)),
        occurred_at: row.created_at,
        evidence: v.evidence,
      },
    });
  }
  associated.sort(
    (a, b) =>
      b.value.score - a.value.score ||
      a.kind.localeCompare(b.kind) ||
      a.value.id.localeCompare(b.value.id),
  );
  let eventTokens = 0;
  for (const candidate of associated) {
    const list = bundle[candidate.kind as "events" | "profiles"];
    const size = countBudgetTokens(JSON.stringify(candidate.value));
    if (
      list.length >= count ||
      (candidate.kind === "events" &&
        input.event_max_tokens != null &&
        eventTokens + size > input.event_max_tokens)
    )
      continue;
    if (
      fits({ ...bundle, [candidate.kind]: [...list, candidate.value] }, max)
    ) {
      list.push(candidate.value);
      if (candidate.kind === "events") eventTokens += size;
    }
  }
  return bundle;
}
async function contextRanking(
  runtime: Runtime,
  scope: UserScope,
  query: string,
) {
  const docs = `(SELECT id,'fact' AS kind,COALESCE(search_text,content) AS text,embedding FROM memoia.memory_facts WHERE user_id=$1 AND project_id=$2
    UNION ALL SELECT id,'event' AS kind,COALESCE(event_data->>'event_tip','') AS text,embedding FROM memoia.user_events
    WHERE user_id=$1 AND project_id=$2 AND event_data->>'blob_id' IS NULL AND NOT(event_data ? 'memoia_v2')) d`;
  const lexical = runtime.db.query(
    `SELECT id,kind FROM ${docs} WHERE to_tsvector('simple',text) @@ websearch_to_tsquery('simple',$3) OR position(lower($3) in lower(text))>0
    ORDER BY ts_rank_cd(to_tsvector('simple',text),websearch_to_tsquery('simple',$3)) DESC,id LIMIT 250`,
    [...params(scope), query],
  );
  const [lex, embedding] = await Promise.all([lexical, queryVector(runtime, scope, query)]);
  const sem = await semanticRank(
    runtime.db,
    embedding,
    "embedding",
    params(scope),
    (distance) => `SELECT id,kind FROM ${docs} WHERE embedding IS NOT NULL
      AND 1-(${distance})>0.2 ORDER BY ${distance},id LIMIT 250`,
  );
  const scores = new Map<string, { id: string; kind: string; score: number }>();
  for (const ranking of [lex.rows, sem])
    ranking.forEach((row, i) => {
      const key = `${row.kind}:${row.id}`;
      const old = scores.get(key);
      scores.set(key, {
        id: row.id,
        kind: row.kind,
        score: (old?.score ?? 0) + 1 / (61 + i),
      });
    });
  return [...scores.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.id.localeCompare(b.id) ||
        a.kind.localeCompare(b.kind),
    )
    .slice(0, 50);
}
function contextEntry(row: any, proof: any) {
  const details = {
    fact_time: row.fact_time ?? null,
    source_messages: proof.source_messages,
    source_id: row.source_id,
    blob_id: proof.blob_id,
    fact_id: row.id,
    created_at:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : (row.created_at ?? null),
    updated_at:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : (row.updated_at ?? null),
  };
  return `${row.content}\n[Time evidence (fact_time=null means unknown): ${JSON.stringify(details)}]`;
}
export async function context(
  runtime: Runtime,
  scope: UserScope,
  input: { query?: string | null; max_token_size?: number },
) {
  let factsRank: Array<{ id: string; score: number }>;
  let legacy: Array<{ id: string; score: number }>;
  if (input.query) {
    const ranking = await contextRanking(runtime, scope, input.query);
    factsRank = ranking.filter((x) => x.kind === "fact");
    legacy = ranking.filter((x) => x.kind === "event");
  } else {
    const [facts, events] = await Promise.all([
      runtime.db.query(
        `SELECT id,occurred_at AS at FROM memoia.memory_facts WHERE user_id=$1 AND project_id=$2 AND occurred_at>=now()-interval '360 days' ORDER BY occurred_at DESC,id LIMIT 100`,
        params(scope),
      ),
      runtime.db.query(
        `SELECT id,created_at AS at FROM memoia.user_events WHERE user_id=$1 AND project_id=$2 AND created_at>=now()-interval '360 days' AND event_data->>'blob_id' IS NULL AND NOT(event_data ? 'memoia_v2') ORDER BY created_at DESC,id LIMIT 100`,
        params(scope),
      ),
    ]);
    const sorted: Array<{ id: string; at: Date; kind: string }> = [
      ...facts.rows.map((row) => ({ id: row.id, at: row.at, kind: "fact" })),
      ...events.rows.map((row) => ({ id: row.id, at: row.at, kind: "event" })),
    ]
      .sort(
        (a, b) =>
          new Date(b.at).getTime() - new Date(a.at).getTime() ||
          a.id.localeCompare(b.id),
      )
      .slice(0, 100);
    legacy = sorted
      .filter((row) => row.kind === "event")
      .map((row) => ({ id: row.id, score: 1000 - sorted.indexOf(row) }));
    factsRank = sorted
      .filter((row) => row.kind === "fact")
      .map((row) => ({ id: row.id, score: 1000 - sorted.indexOf(row) }));
  }
  if (!factsRank.length && !legacy.length) return { context: "", entries: [] };
  const tx = runtime.db;
  const facts = await hydrateFacts(
    tx,
    scope,
    factsRank.map((x) => x.id),
  );
  const events = legacy.length
    ? (
        await tx.query(
          `SELECT id,event_data FROM memoia.user_events WHERE user_id=$1 AND project_id=$2 AND id=ANY($3::uuid[]) AND event_data->>'blob_id' IS NULL AND NOT(event_data ? 'memoia_v2')`,
          [...params(scope), legacy.map((x) => x.id)],
        )
      ).rows
    : [];
  const eventMap = new Map(
    events.map((row) => [row.id, row.event_data?.event_tip ?? ""]),
  );
  const candidates = [
    ...factsRank.flatMap((x) => {
      const found = facts.get(x.id);
      return found
        ? [{ ...x, entry: contextEntry(found.row, found.proof) }]
        : [];
    }),
    ...legacy.flatMap((x) =>
      eventMap.has(x.id) ? [{ ...x, entry: eventMap.get(x.id) }] : [],
    ),
  ].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const entries: string[] = [];
  for (const item of candidates) {
    const next = [...entries, item.entry].join("\n\n");
    if (item.entry && countBudgetTokens(next) <= (input.max_token_size ?? 8192))
      entries.push(item.entry);
  }
  return { context: entries.join("\n\n"), entries };
}
export async function getConfig(runtime: Runtime, projectId: string) {
  const r = await runtime.db.query(
    "SELECT profile_config FROM memoia.projects WHERE project_id=$1",
    [projectId],
  );
  if (!r.rowCount)
    throw new SourceError("project_not_found", "Project not found", 404, false);
  return { profile_config: r.rows[0].profile_config ?? "" };
}
export async function updateConfig(
  runtime: Runtime,
  projectId: string,
  body: { profile_config: string },
) {
  let config: any;
  try {
    config = parseYaml(body.profile_config);
  } catch {
    throw new SourceError(
      "invalid_config",
      "Invalid project configuration",
      400,
      false,
    );
  }
  const allowed = [
    "language",
    "llm_model",
    "reasoning_effort",
    "fact_llm_model",
    "fact_reasoning_effort",
    "fact_temperature",
    "additional_user_profiles",
    "overwrite_user_profiles",
    "event_tags",
  ];
  if (
    body.profile_config.length > 65535 ||
    (config != null &&
      (typeof config !== "object" ||
        Array.isArray(config) ||
        Object.keys(config).some((k) => !allowed.includes(k))))
  )
    throw new SourceError(
      "invalid_config",
      "Invalid project configuration",
      400,
      false,
    );
  config = config ?? {};
  const validSubTopic = (v: any) =>
    typeof v === "string" ||
    (v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof v.name === "string" &&
      Object.keys(v).every((k) =>
        ["name", "description", "update_description"].includes(k),
      ) &&
      (v.description == null || typeof v.description === "string") &&
      (v.update_description == null ||
        typeof v.update_description === "string"));
  const validTopic = (v: any) =>
    v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    typeof v.topic === "string" &&
    Object.keys(v).every((k) =>
      ["topic", "description", "sub_topics"].includes(k),
    ) &&
    (v.sub_topics === undefined ||
      (Array.isArray(v.sub_topics) && v.sub_topics.every(validSubTopic)));
  if (
    !languageSetting.safeParse(config.language).success ||
    ["llm_model", "fact_llm_model"].some(
      (k) =>
        config[k] != null &&
        (typeof config[k] !== "string" || !config[k].trim()),
    ) ||
    ["reasoning_effort", "fact_reasoning_effort"].some(
      (k) =>
        config[k] != null &&
        !["none", "minimal", "low", "medium", "high", "xhigh"].includes(
          config[k],
        ),
    ) ||
    (config.fact_temperature != null &&
      (typeof config.fact_temperature !== "number" ||
        !Number.isFinite(config.fact_temperature) ||
        config.fact_temperature < 0 ||
        config.fact_temperature > 2)) ||
    ["additional_user_profiles", "overwrite_user_profiles"].some(
      (k) =>
        config[k] != null &&
        (!Array.isArray(config[k]) || !config[k].every(validTopic)),
    )
  )
    throw new SourceError(
      "invalid_config",
      "Invalid project configuration",
      400,
      false,
    );
  const r = await runtime.db.query(
    "UPDATE memoia.projects SET profile_config=$2 WHERE project_id=$1 RETURNING project_id",
    [projectId, body.profile_config],
  );
  if (!r.rowCount)
    throw new SourceError("project_not_found", "Project not found", 404, false);
}
export async function getUsage(
  runtime: Runtime,
  projectId: string,
  days: number,
) {
  const r = await runtime.db.query(
    `SELECT (current_date - n)::text AS date,
    COALESCE(sum(c.value) FILTER(WHERE c.name='insert_blob_request'),0)::text AS total_insert,
    COALESCE(sum(c.value) FILTER(WHERE c.name='insert_blob_success_request'),0)::text AS total_success_insert,
    COALESCE(sum(c.value) FILTER(WHERE c.name='llm_input_tokens'),0)::text AS total_input_token,
    COALESCE(sum(c.value) FILTER(WHERE c.name='llm_output_tokens'),0)::text AS total_output_token,
    COALESCE(sum(c.value) FILTER(WHERE c.name='llm_usage_unknown'),0)=0 AS usage_complete
    FROM generate_series(0,$2::int-1) n LEFT JOIN memoia.usage_counters c ON c.project_id=$1
      AND c.period_type='day' AND c.period_start=current_date-n AND c.expires_at>now()
    GROUP BY n ORDER BY n`,
    [projectId, Math.min(days, USAGE_HISTORY_DAYS)],
  );
  return {
    usages: r.rows.map((row) => ({
      ...row,
      total_insert: Number(row.total_insert),
      total_success_insert: Number(row.total_success_insert),
      total_input_token: Number(row.total_input_token),
      total_output_token: Number(row.total_output_token),
    })),
  };
}
