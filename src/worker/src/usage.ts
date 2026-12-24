import {
  type Database,
  isDatabaseTransportError,
  type UserScope,
} from "./db.js";
import { SourceError } from "./errors.js";
import type { Runtime } from "./runtime.js";

export type ExternalDebitRecord = {
  state: "pending_send" | "ok" | "unsent" | "needs_reconciliation";
  request_id: string;
  total_usage: number;
  request_sent: boolean;
  http_status: number | null;
  updated_at: string;
};

export const USAGE_TAG_PATTERN = /^[a-z0-9_-]{1,32}$/;

export function normalizeUsageTag(value: unknown): string | undefined {
  return typeof value === "string" && USAGE_TAG_PATTERN.test(value)
    ? value
    : undefined;
}

export function parseUsageTag(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !USAGE_TAG_PATTERN.test(value)) {
    throw new SourceError("invalid_input", "Invalid usage_tag", 422);
  }
  return value;
}

type MeteredUsage = {
  kind: "fact_extraction" | "agent_loop" | "embedding";
  provider: "openai" | "jina" | "ollama";
  model: string | null;
  service_tier: string | null;
  usage_valid?: boolean;
  usage_tag?: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens?: number | null;
  cache_write_tokens?: number | null;
  cache_write_30m_tokens?: number | null;
  cache_write_12h_tokens?: number | null;
  external_debit?: ExternalDebitRecord;
};

type UsageEventRow = {
  id: string;
  user_id: string | null;
  recorded_at: Date;
  occurred_at: Date;
  usage: MeteredUsage;
};

/** Deterministic, PII-free UUID derived from an opaque call/response key for durable billing dedup. */
export async function usageEventIdForCall(dedupKey: string): Promise<string> {
  if (!dedupKey || dedupKey.length > 256) {
    throw new RangeError("Invalid billing deduplication key");
  }
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`memoia.usage.dedup:${dedupKey}`),
    ),
  );
  // Set RFC 4122 version (5) and variant (10xx) bits for a valid UUID string.
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function writeUsageEvent(
  db: Pick<Database, "query">,
  scope: UserScope,
  occurredAt: Date,
  usage: MeteredUsage,
  explicitId?: string,
): Promise<{ inserted: boolean; id: string }> {
  const id = explicitId ?? crypto.randomUUID();
  const values = [
    scope.projectId,
    scope.userId,
    occurredAt,
    JSON.stringify(usage),
    id,
  ];
  // Lock the project before the optional user so concurrent deletion either
  // anonymizes this receipt or leaves it anonymous at insertion.
  const statement = `INSERT INTO memoia.usage_events (project_id, user_id, occurred_at, usage, id)
     SELECT project_id,
       (SELECT id FROM memoia.users WHERE project_id=$1 AND id=$2 FOR KEY SHARE),
       $3, $4, $5
     FROM (SELECT project_id FROM memoia.projects WHERE project_id=$1 FOR KEY SHARE) AS project
     ON CONFLICT (id) DO NOTHING
     RETURNING id`;
  try {
    const result = await db.query(statement, values);
    return { inserted: (result.rowCount ?? 0) > 0, id };
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code !== "database_unavailable" && !isDatabaseTransportError(error))
      throw error;
    // A disconnected COMMIT can already have written this receipt.
    const result = await db.query(statement, values);
    return { inserted: (result.rowCount ?? 0) > 0, id };
  }
}

export async function listUsageEvents(
  runtime: Runtime,
  projectId: string,
  date: string,
  limit: number,
  userId?: string,
  after?: { time: string; id: string },
) {
  const start = new Date(`${date}T00:00:00Z`);
  const end = new Date(start.getTime() + 86_400_000);
  const params: unknown[] = [projectId, start, end, limit + 1];
  let scope = "project_id=$1";
  if (userId) {
    params.push(userId);
    scope += ` AND user_id=$${params.length}`;
  }
  let where = `${scope} AND recorded_at >= $2 AND recorded_at < $3`;
  if (after) {
    const count = params.length;
    params.push(after.time, after.id);
    where += ` AND (recorded_at, id) > ($${count + 1}, $${count + 2})`;
  }
  const page = `SELECT id, user_id, recorded_at, occurred_at, usage FROM memoia.usage_events
     WHERE ${where} ORDER BY recorded_at, id LIMIT $4`;
  // The left join keeps the scope's first date available even when this day is empty.
  const result = await runtime.db.query<
    (UsageEventRow | { id: null }) & { first_recorded_at?: Date | null }
  >(
    after
      ? page
      : `SELECT page.*,
          (SELECT recorded_at FROM memoia.usage_events
           WHERE ${scope} ORDER BY recorded_at LIMIT 1) AS first_recorded_at
         FROM (SELECT 1) AS anchor LEFT JOIN (${page}) AS page ON true
         ORDER BY page.recorded_at, page.id`,
    params,
  );
  const rows = result.rows.filter(
    (row): row is UsageEventRow => row.id !== null,
  );
  const events = rows.slice(0, limit);
  const last = events.at(-1);
  return {
    project_id: projectId,
    ...(!after
      ? {
          first_recorded_date:
            result.rows[0]?.first_recorded_at?.toISOString().slice(0, 10) ??
            null,
        }
      : {}),
    events: events.map(({ id, user_id, occurred_at, usage }) => {
      const { external_debit: _internalDebit, ...publicUsage } = usage;
      return {
        id,
        user_id,
        occurred_at: occurred_at.toISOString(),
        ...publicUsage,
      };
    }),
    next_cursor:
      rows.length > limit && last
        ? `${last.recorded_at.toISOString()}/${last.id}`
        : null,
  };
}
