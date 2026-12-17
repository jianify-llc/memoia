import { TaskTraceRepository, resolve, type TraceBinding, type TraceResolution } from "@jianify/legato/trace";
import { databaseErrorSqlstate, isDatabaseTransportError, type Database, type Sql } from "./db.js";
import { emitStructuredLog } from "./telemetry.js";

export const taskTraces = new TaskTraceRepository<string>("memoia", "uuid");

/** The caller already owns the business transaction; connection failures remain business failures. */
export async function withTraceSavepoint(tx: Sql, work: () => Promise<void>) {
  await tx.query("SAVEPOINT memoia_trace_batch");
  try {
    await work();
  } catch (error) {
    const state = databaseErrorSqlstate(error);
    if (isDatabaseTransportError(error) || (state && !/^(22|23|42)/.test(state))) throw error;
    await tx.query("ROLLBACK TO SAVEPOINT memoia_trace_batch");
    await tx.query("RELEASE SAVEPOINT memoia_trace_batch");
    emitStructuredLog({ event: "task_trace_write_incomplete", outcome: "incomplete", sqlstate: state }, "error");
    return;
  }
  await tx.query("RELEASE SAVEPOINT memoia_trace_batch");
}

export async function attachTraceBatch(tx: Sql, bindings: readonly TraceBinding<string>[]) {
  if (!bindings.length) return;
  await withTraceSavepoint(tx, () => taskTraces.attachInTx(tx, bindings).then(() => {}));
}

/** Read the current manifest and its sources from the same snapshot after claim. */
type TraceRead = TraceResolution & { snapshotGeneration?: string; snapshotRefs?: string[]; reason?: string };
export async function recoverFactTrace(sql: Database, taskId: string, userId: string, projectId: string,
  input?: { revision: string; appendIds: string[] }): Promise<TraceRead> {
  try {
    const result = await sql.queryTrace(`SELECT o.request->'append_operation_ids' AS manifest, inputs.expected, inputs.total, inputs.accounted,
          coalesce(o.request->>'input_revision','0') AS revision,
          t.source_ref,t.trace_id,t.parent_span_id,t.trace_flags
        FROM memoia.memory_operations o LEFT JOIN memoia.task_trace_sources t
          ON t.task_id=o.id AND t.generation=('fact:' || coalesce(o.request->>'input_revision','0'))
        LEFT JOIN LATERAL (
          SELECT jsonb_agg(a.id::text || ':' || coalesce(a.generation::text,'null'))
            FILTER (WHERE a.status='processing' AND a.input_expires_at>clock_timestamp()
              AND jsonb_array_length(coalesce(a.request->'messages','[]'::jsonb))>0) AS expected,
            count(*)::int AS total,
            count(*) FILTER (WHERE a.status='processing' AND a.input_expires_at>clock_timestamp())::int AS accounted
          FROM memoia.memory_operations a
          WHERE a.fact_flush_id=o.id AND a.id::text IN
            (SELECT jsonb_array_elements_text(o.request->'append_operation_ids'))
        ) inputs ON true
        WHERE o.id=$1 AND o.user_id=$2 AND o.project_id=$3 AND o.kind='fact_flush'`, [taskId, userId, projectId]);
    const expected = result.rows[0]?.expected;
    const manifest = result.rows[0]?.manifest;
    const revision = result.rows[0]?.revision;
    if (input && (revision !== input.revision || !Array.isArray(manifest) ||
        JSON.stringify([...manifest].sort()) !== JSON.stringify([...input.appendIds].sort())))
      return { kind: "root", parent: null, links: [], complete: false, reason: "input_changed" };
    const snapshotGeneration = typeof revision === "string" && /^\d+$/.test(revision) ? `fact:${revision}` : undefined;
    const snapshotRefs = result.rows.map((row) => row.source_ref).filter((ref): ref is string =>
      typeof ref === "string" && Array.isArray(expected) && expected.includes(ref));
    if (!Array.isArray(expected) || !Array.isArray(manifest) || result.rows[0]?.total !== manifest.length ||
        result.rows[0]?.accounted !== manifest.length ||
        !expected.every((value) => typeof value === "string")) {
      const known = resolve(result.rows.filter((row) => snapshotRefs.includes(row.source_ref)).map((row) => ({
        sourceRef: row.source_ref, traceId: row.trace_id, spanId: row.parent_span_id, traceFlags: row.trace_flags,
      })));
      return { kind: "root", parent: null, links: known.links, complete: false, snapshotGeneration, snapshotRefs, reason: "missing_source" };
    }
    return { ...resolve(result.rows.map((row) => ({ sourceRef: row.source_ref, traceId: row.trace_id,
      spanId: row.parent_span_id, traceFlags: row.trace_flags })), expected), snapshotGeneration, snapshotRefs };
  } catch {
    emitStructuredLog({ event: "task_trace_read_incomplete", operation_id: taskId, outcome: "incomplete" }, "error");
    return { kind: "root", parent: null, links: [], complete: false, reason: "source_read_failed" };
  }
}

/** Match sources only to changes still present after any concurrent withdrawal. */
export async function recoverMaintenanceTrace(sql: Database, taskId: string,
  changes: readonly { kind: string; version?: number; fact_id?: string }[]): Promise<TraceRead> {
  try {
    const rows = await taskTraces.readMany({ query: (text, values) => sql.queryTrace(text, values) }, [{ taskId, generation: "maint:0" }]);
    const keys = new Set<string>();
    let complete = changes.length > 0;
    for (const change of changes) {
      if (change.kind === "noop" || !change.fact_id || !Number.isSafeInteger(change.version) || (change.version ?? -1) < 0) {
        complete = false;
      } else keys.add(`${change.version}:${change.fact_id.toLowerCase()}`);
    }
    const groups = new Map<string, { counts: Set<number>; sources: Set<string> }>();
    const matched = rows.filter((row) => {
      const parts = /^(\d+):([0-9a-f-]{36}):([0-9a-f-]{36}):(\d+|\?)$/i.exec(row.sourceRef);
      if (!parts) return false;
      const key = `${parts[1]}:${parts[2].toLowerCase()}`;
      if (!keys.has(key)) return false;
      const group = groups.get(key) ?? { counts: new Set<number>(), sources: new Set<string>() };
      group.counts.add(parts[4] === "?" ? 0 : Number(parts[4])); group.sources.add(parts[3].toLowerCase()); groups.set(key, group);
      return true;
    });
    for (const key of keys) {
      const group = groups.get(key);
      const expected = group && [...group.counts][0];
      if (!group || group.counts.size !== 1 || !expected || expected > 32 || group.sources.size !== expected)
        complete = false;
    }
    const result = resolve(matched, complete ? matched.map((row) => row.sourceRef) : undefined);
    const snapshotRefs = matched.map((row) => row.sourceRef);
    return complete ? { ...result, snapshotGeneration: "maint:0", snapshotRefs }
      : { kind: "root", parent: null, links: result.links, complete: false, snapshotGeneration: "maint:0", snapshotRefs, reason: "missing_source" };
  } catch {
    emitStructuredLog({ event: "task_trace_read_incomplete", operation_id: taskId, outcome: "incomplete" }, "error");
    return { kind: "root", parent: null, links: [], complete: false, reason: "source_read_failed" };
  }
}

/** Retain active and downstream-dependent inputs, even when their source is old. */
export async function purgeExpiredTraceSources(sql: Sql): Promise<void> {
  try {
    const result = await sql.query(`DELETE FROM memoia.task_trace_sources WHERE ctid IN (
      SELECT t.ctid FROM memoia.task_trace_sources t
      JOIN memoia.memory_operations o ON o.id=t.task_id
      LEFT JOIN memoia.queue_tasks q ON q.id=CASE WHEN o.kind='append' THEN o.fact_flush_id ELSE o.id END
      WHERE t.created_at < clock_timestamp()-interval '30 days'
        AND ((o.kind='flush' AND q.status='succeeded' AND q.finished_at < clock_timestamp()-interval '30 days')
          OR (o.kind IN ('append','fact_flush','correct','retract')
            AND (o.kind='fact_flush' OR o.status='completed')
            AND (o.kind IN ('correct','retract') OR (q.status='succeeded' AND q.finished_at < clock_timestamp()-interval '30 days'))
            AND o.blob_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM memoia.memory_blobs b WHERE b.id=o.blob_id
              AND b.fact_completed_at IS NOT NULL AND b.flush_operation_id IS NULL
              AND jsonb_array_length(b.fact_changes)>0)
            AND NOT EXISTS (SELECT 1 FROM memoia.memory_operations a LEFT JOIN memoia.queue_tasks aq ON aq.id=a.id
              WHERE a.user_id=o.user_id AND a.project_id=o.project_id AND a.blob_id=o.blob_id
                AND ((a.kind='append' AND (a.status<>'completed' OR a.fact_flush_id IS NULL))
                  OR (a.kind='fact_flush' AND (aq.status IS DISTINCT FROM 'succeeded'
                    OR aq.finished_at IS NULL OR aq.finished_at>=clock_timestamp()-interval '30 days'))))
            AND NOT EXISTS (SELECT 1 FROM memoia.memory_operations m LEFT JOIN memoia.queue_tasks mq ON mq.id=m.id
              WHERE m.user_id=o.user_id AND m.project_id=o.project_id AND m.kind='flush'
                AND m.request->'blob_ids' ? o.blob_id::text
                AND (mq.status IS DISTINCT FROM 'succeeded' OR mq.finished_at IS NULL
                  OR mq.finished_at>=clock_timestamp()-interval '30 days'))))
      ORDER BY t.created_at,t.task_id LIMIT 1000
    )`);
    if (result.rowCount) emitStructuredLog({ event: "task_trace_cleanup", removed: result.rowCount });
  } catch {
    emitStructuredLog({ event: "task_trace_cleanup_incomplete", outcome: "incomplete" }, "error");
  }
}
