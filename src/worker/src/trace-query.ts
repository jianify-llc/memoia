import type { Sql, UserScope } from "./db.js";

/** Caller must authorize the project and user before using this diagnostic. */
export async function findTraceEvidence(sql: Sql, scope: UserScope, traceId: string, appSpanId: string,
  cursor?: { taskId: string; generation: string; sourceRef: string; parentSpanId: string }) {
  if (!/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId)) throw new TypeError("Invalid trace ID");
  if (!/^[0-9a-f]{16}$/.test(appSpanId) || /^0+$/.test(appSpanId)) throw new TypeError("Invalid span ID");
  const rows: Record<string, any>[] = [];
  let after = cursor;
  let more = false;
  for (let page = 0; page < 10; page++) {
  const result = await sql.query(`SELECT t.task_id,t.generation,t.source_ref,t.parent_span_id,t.trace_flags,t.created_at,
      o.kind,o.status AS operation_status,
      CASE WHEN o.kind='fact_flush' THEN 'fact:' || coalesce(o.request->>'input_revision','0') END AS current_generation,
      q.status AS task_status,q.run_attempts,q.first_started_at,q.finished_at,q.result_code,
      CASE WHEN jsonb_typeof(q.result->'fact_ids')='array' THEN jsonb_array_length(q.result->'fact_ids') END AS result_fact_count
    FROM memoia.task_trace_sources t JOIN memoia.memory_operations o ON o.id=t.task_id
    LEFT JOIN memoia.queue_tasks q ON q.id=o.id
    WHERE o.user_id=$1 AND o.project_id=$2 AND t.trace_id=$3 AND t.parent_span_id=$4
    AND ($5::uuid IS NULL OR (t.task_id,t.generation,t.source_ref,t.parent_span_id) > ($5::uuid,$6::text,$7::text,$8::text))
    ORDER BY t.task_id,t.generation,t.source_ref,t.parent_span_id LIMIT 101`,
  [scope.userId, scope.projectId, traceId, appSpanId, after?.taskId ?? null, after?.generation ?? null,
    after?.sourceRef ?? null, after?.parentSpanId ?? null]);
  const batch = result.rows.slice(0, 100); rows.push(...batch);
  more = result.rows.length > 100;
  if (!more || !batch.length) break;
  const last = batch[batch.length - 1];
  after = { taskId: last.task_id, generation: last.generation, sourceRef: last.source_ref, parentSpanId: last.parent_span_id };
  }
  return { rows, truncated: more, nextCursor: more ? after : undefined };
}

/** Match an authorized exported inbound receipt using both W3C IDs. */
export async function findInboundTraceEvidence(sql: Sql, scope: UserScope,
  logs: readonly Record<string, unknown>[], traceId: string, parentSpanId: string,
  cursor?: { taskId: string; generation: string; sourceRef: string; parentSpanId: string }) {
  if (!/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId) ||
      !/^[0-9a-f]{16}$/.test(parentSpanId) || /^0+$/.test(parentSpanId))
    throw new TypeError("Invalid inbound trace context");
  if (logs.length > 100) throw new RangeError("Inbound log batch exceeds 100 records");
  const results = [];
  for (const log of logs) {
    if (log.event !== "http_request_complete" || log.app_trace_id !== traceId ||
        log.app_parent_span_id !== parentSpanId || typeof log.app_span_id !== "string" ||
        !/^[0-9a-f]{16}$/.test(log.app_span_id) || /^0+$/.test(log.app_span_id) ||
        typeof log.operation_id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(log.operation_id)) continue;
    const origin = await sql.query(`SELECT 1 FROM memoia.task_trace_sources t JOIN memoia.memory_operations o ON o.id=t.task_id
      WHERE o.user_id=$1 AND o.project_id=$2 AND t.trace_id=$3 AND t.parent_span_id=$4
        AND t.task_id=$5 AND t.generation='origin:0' LIMIT 1`,
      [scope.userId, scope.projectId, traceId, log.app_span_id, log.operation_id]);
    if (!origin.rows.length) continue;
    const evidence = await findTraceEvidence(sql, scope, traceId, log.app_span_id, cursor);
    if (origin.rows.length)
      results.push({ appSpanId: log.app_span_id, operationId: log.operation_id, ...evidence });
  }
  return results;
}

export type UpstreamEvidence = { traceId: string; inputRef: string; parentSpanId: string };

/** A split snapshot is usable only when every numbered fragment and the original count survived. */
function restoredSnapshot(logs: readonly Record<string, unknown>[], taskId: string, attemptId: string): Record<string, any> | undefined {
  const parts = logs.filter((item) => item.event === "task_trace_restored" && item.operation_id === taskId && item.attempt_id === attemptId);
  if (!parts.length || parts.some((part) => part.truncated_for_log_budget)) return;
  let merged: Record<string, any>;
  if (parts.length === 1 && parts[0].part_count === undefined) merged = { ...parts[0] };
  else {
    const count = parts[0].part_count;
    if (!Number.isSafeInteger(count) || (count as number) < 1 || count !== parts.length || count as number > 128 ||
        parts.some((part) => part.part_count !== count || !Number.isSafeInteger(part.part_index))) return;
    const sorted = [...parts].sort((a,b) => Number(a.part_index)-Number(b.part_index));
    if (sorted.some((part,i) => part.part_index !== i+1)) return;
    merged = {};
    for (const part of sorted) for (const [key,value] of Object.entries(part)) {
      if (key === "part_count" || key === "part_index") continue;
      if (key === "snapshot_refs") {
        if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) return;
        merged[key] = [...(merged[key] ?? []), ...value];
      } else if (!(key in merged)) merged[key] = value;
      else if (JSON.stringify(merged[key]) !== JSON.stringify(value)) return;
    }
  }
  if (typeof merged.snapshot_generation !== "string" || !Array.isArray(merged.snapshot_refs) ||
      !merged.snapshot_refs.every((ref: unknown) => typeof ref === "string") ||
      !Number.isSafeInteger(merged.snapshot_ref_count) || merged.snapshot_ref_count !== merged.snapshot_refs.length ||
      !["complete","incomplete"].includes(merged.source_status)) return;
  return merged;
}

/** Build a scoped offline projection from authenticated exports and actual task logs. */
export async function projectTraceTimeline(sql: Sql, scope: UserScope, options: {
  environment: string; userId: string; transportTraceId: string;
  sources: readonly UpstreamEvidence[]; logs: readonly Record<string, unknown>[];
  cursors?: Record<string, { taskId: string; generation: string; sourceRef: string; parentSpanId: string }>;
  duplicateRequests?: readonly { traceId: string; inputRef: string; parentSpanId: string }[];
}): Promise<Array<Record<string, any>>> {
  const base = { environment: options.environment, userId: options.userId, project: "memoia" };
  const events: Record<string, unknown>[] = [];
  const causalPhases = new WeakMap<object, number>();
  const gaps = new Set<string>();
  const genericGap = (traceId: string, reason: string) => {
    const key = `${traceId}:${reason}`;
    if (!gaps.has(key)) { gaps.add(key); events.push({ ...base, type: "gap", traceId, reason }); }
  };
  const tasks = new Map<string, { sources: { traceId: string; inputRef: string }[]; generations: Set<string>;
    status: unknown; resultCode: unknown; factCount: unknown; runAttempts: unknown; kind: unknown; currentGeneration: unknown }>();
  const origins = new Map<string, string>();
  const truncatedSources = new Set<string>();
  const rows = new Map<string, { row: Record<string, any>; sources: { traceId: string; inputRef: string }[] }>();
  const addSource = (list: { traceId: string; inputRef: string }[], source: { traceId: string; inputRef: string }) => {
    if (!list.some((item) => item.traceId === source.traceId && item.inputRef === source.inputRef)) list.push(source);
  };
  for (const source of options.sources) {
    const matches = await findInboundTraceEvidence(sql, scope, options.logs, options.transportTraceId, source.parentSpanId,
      options.cursors?.[source.parentSpanId]);
    for (const match of matches) {
      const contributor = { traceId: source.traceId, inputRef: source.inputRef };
      if (match.truncated) {
        truncatedSources.add(`${source.traceId}:${source.inputRef}`);
        events.push({ ...base, type: "gap", traceId: source.traceId, reason: "truncated",
          nextCursor: match.nextCursor, appSpanId: match.appSpanId, sources: [contributor] });
      }
      origins.set(`${source.traceId}:${source.inputRef}`, match.operationId);
      const receipt = options.logs.find((log) => log.event === "http_request_complete" && log.operation_id === match.operationId &&
        log.app_trace_id === options.transportTraceId && log.app_parent_span_id === source.parentSpanId && log.app_span_id === match.appSpanId);
      if (receipt) events.push({ ...base, type: "memoia", traceId: options.transportTraceId,
        parentSpanId: source.parentSpanId, appSpanId: match.appSpanId, operationId: match.operationId,
        http_status: receipt.http_status, occurredAt: receipt.occurred_at_ms, sources: [contributor] });
      for (const row of match.rows) {
        if (row.generation === "origin:0") continue;
        const task = tasks.get(row.task_id) ?? { sources: [], generations: new Set<string>(),
          status: row.task_status, resultCode: row.result_code, factCount: row.result_fact_count, runAttempts: row.run_attempts,
          kind: row.kind, currentGeneration: row.current_generation };
        addSource(task.sources, contributor); task.generations.add(row.generation); tasks.set(row.task_id, task);
        const key = `${row.task_id}|${row.generation}|${row.source_ref}`;
        const item = rows.get(key) ?? { row, sources: [] };
        addSource(item.sources, contributor); rows.set(key, item);
      }
    }
  }
  for (const { row, sources } of rows.values()) events.push({ ...base, type: "task", traceId: options.transportTraceId,
    operationId: row.task_id, taskId: row.task_id, generation: row.generation, outcome: "source_link",
    occurredAt: row.created_at, sources });
  const observedAt = Date.now();
  for (const [taskId, task] of tasks) if (task.status != null) {
    const currentSources: { traceId: string; inputRef: string }[] = [];
    const latestClaim = options.logs.find((event) => event.event === "task_claimed" && event.operation_id === taskId &&
      event.attempt === task.runAttempts && typeof event.attempt_id === "string");
    const latestSnapshot = typeof latestClaim?.attempt_id === "string" ? restoredSnapshot(options.logs, taskId, latestClaim.attempt_id) : undefined;
    const currentRefs = latestSnapshot?.snapshot_refs;
    for (const { row, sources } of rows.values()) if (row.task_id === taskId &&
      (task.kind === "fact_flush" ? row.generation === task.currentGeneration && latestSnapshot?.snapshot_generation === row.generation &&
        Array.isArray(currentRefs) && currentRefs.includes(row.source_ref) : task.runAttempts === 0 && row.generation === "maint:0"))
      for (const source of sources) addSource(currentSources, source);
    if (currentSources.length) events.push({ ...base, type: "task", traceId: options.transportTraceId,
      operationId: taskId, taskId, outcome: "status_observed", status: task.status, occurredAt: observedAt, sources: currentSources });
  }
  const seenAttemptEvents = new Set<string>();
  for (const raw of options.logs) {
    if (typeof raw.operation_id !== "string" || typeof raw.attempt_id !== "string") continue;
    const restored = restoredSnapshot(options.logs, raw.operation_id, raw.attempt_id);
    if (raw.event === "task_trace_restored") {
      const first = options.logs.find((item) => item.event === "task_trace_restored" && item.operation_id === raw.operation_id && item.attempt_id === raw.attempt_id);
      if (raw !== first || !restored) continue;
    }
    const log = raw.event === "task_trace_restored" ? restored! : raw;
    if (typeof log.occurred_at_ms !== "number") continue;
    const task = tasks.get(log.operation_id);
    if (!task) continue;
    const generation = restored?.snapshot_generation;
    const refs = restored?.snapshot_refs;
    const verified = typeof generation === "string" && Array.isArray(refs) && refs.every((ref) => typeof ref === "string");
    const attemptSources: { traceId: string; inputRef: string }[] = [];
    if (verified) for (const { row, sources } of rows.values()) {
      if (row.task_id === log.operation_id && row.generation === generation && refs.includes(row.source_ref))
        for (const source of sources) addSource(attemptSources, source);
    }
    if (verified && refs.length > 0 && !attemptSources.length && restored?.source_status === "complete") continue;
    if (!verified) {
      const rawReason = options.logs.find((item) => item.event === "task_trace_restored" && item.operation_id === log.operation_id && item.attempt_id === log.attempt_id)?.reason;
      const reason = rawReason === "source_read_failed" || rawReason === "input_changed" ? rawReason : "missing_execution_snapshot";
      if (log.event === "task_claimed") for (const source of task.sources) genericGap(source.traceId, reason);
      continue;
    }
    if (!attemptSources.length) { if (log.event === "task_claimed") for (const source of task.sources) genericGap(source.traceId, "missing_source"); continue; }
    const traceId = log.app_trace_id;
    const spanId = log.app_span_id;
    if (typeof traceId !== "string" || typeof spanId !== "string") continue;
    const actualLog = log.event === "task_trace_restored" ? restored! : log;
    const attemptNumbers = new Set(options.logs.filter((event) => event.operation_id === log.operation_id &&
      event.attempt_id === log.attempt_id && Number.isSafeInteger(event.attempt)).map((event) => event.attempt));
    const attempt = attemptNumbers.size === 1 ? [...attemptNumbers][0] : undefined;
    const fields = { ...base, traceId: actualLog.app_trace_id, appSpanId: actualLog.app_span_id, operationId: log.operation_id,
      taskId: log.operation_id, executionGeneration: generation, attempt, attemptId: log.attempt_id,
      occurredAt: actualLog.occurred_at_ms, sources: attemptSources };
    const eventKey = `${log.event}:${log.operation_id}:${log.attempt_id}`;
    if (seenAttemptEvents.has(eventKey)) continue;
    seenAttemptEvents.add(eventKey);
    if (log.event === "task_claimed") events.push({ ...fields, type: "claim" });
    else if (log.event === "task_trace_restored") {
      events.push({ ...fields, type: "task", outcome: "trace_restored", sourceStatus: restored!.source_status, linkCount: restored!.link_count });
      if (restored!.source_status !== "complete") for (const source of attemptSources) genericGap(source.traceId,
        typeof restored!.reason === "string" ? restored!.reason : "missing_source");
    }
    else if (log.event === "task_attempt_settled" || log.event === "task_attempt_stopped") {
      const event = { ...fields, type: "task", outcome: log.outcome };
      causalPhases.set(event, 2); events.push(event);
    }
    else if (log.event === "fact_flush_committed" && log.committed_generation === generation)
      events.push({ ...fields, type: "receipt", outcome: log.outcome, resultFactCount: log.result_fact_count });
    else if (log.event === "fact_flush_committed")
      events.push({ ...fields, type: "gap", reason: "committed_generation_changed" });
    else if (log.event === "maintenance_commit") {
      events.push({ ...fields, type: "task", outcome: "settled", status: "succeeded", publicationStatus: log.publication_status });
      if (log.publication_status !== "no_changes" && log.publication_status !== "previously_published")
        events.push({ ...fields, type: "gap", reason: "missing_committed_members" });
    }
  }
  for (const duplicate of options.duplicateRequests ?? []) {
    const original = origins.get(`${duplicate.traceId}:${duplicate.inputRef}`);
    const log = options.logs.find((item) => item.event === "http_request_complete" && item.app_trace_id === options.transportTraceId &&
      item.app_parent_span_id === duplicate.parentSpanId && item.operation_id === original);
    if (original && log && typeof log.app_span_id === "string") {
      events.push({ ...base, type: "memoia", traceId: options.transportTraceId, parentSpanId: duplicate.parentSpanId,
        appSpanId: log.app_span_id, operationId: original, http_status: log.http_status, occurredAt: log.occurred_at_ms,
        sources: [{ traceId: duplicate.traceId, inputRef: duplicate.inputRef }] });
      events.push({ ...base, type: "gap", traceId: duplicate.traceId, reason: "missing_source",
        parentSpanId: duplicate.parentSpanId, appSpanId: log.app_span_id, operationId: original,
        occurredAt: log.occurred_at_ms, sources: [{ traceId: duplicate.traceId, inputRef: duplicate.inputRef }] });
    }
  }
  for (const [taskId, task] of tasks) {
    if (!Number.isSafeInteger(task.runAttempts) || (task.runAttempts as number) < 1) continue;
    for (const source of task.sources) {
      const attempts = new Map<number, string>(); const claimIds = new Set<string>(); let valid = true;
      for (const event of options.logs) {
        if (event.operation_id !== taskId || typeof event.attempt_id !== "string" ||
            !["task_claimed","task_attempt_settled","task_attempt_stopped","fact_flush_committed","maintenance_commit"].includes(String(event.event))) continue;
        if (!Number.isSafeInteger(event.attempt) || (event.attempt as number) < 1 || (event.attempt as number) > (task.runAttempts as number)) { valid=false; continue; }
        const number=event.attempt as number, id=event.attempt_id;
        if (attempts.has(number) && attempts.get(number)!==id || [...attempts].some(([n, value]) => n!==number && value===id)) valid=false;
        attempts.set(number,id);
        if (event.event === "task_claimed") claimIds.add(id);
      }
      const known = !truncatedSources.has(`${source.traceId}:${source.inputRef}`) && valid && attempts.size === task.runAttempts &&
        [...attempts.values()].every((id) => {
          const snapshot = restoredSnapshot(options.logs,taskId,id);
          return snapshot?.source_status === "complete" && snapshot.snapshot_refs.length > 0;
        });
      const includesSource = (id: string) => {
        const snap = restoredSnapshot(options.logs,taskId,id);
        return !!snap && [...rows.values()].some(({row,sources}) => row.task_id===taskId &&
          row.generation===snap.snapshot_generation && snap.snapshot_refs.includes(row.source_ref) &&
          sources.some((item)=>item.traceId===source.traceId && item.inputRef===source.inputRef));
      };
      const sourceMissing = [...attempts.values()].filter((id) => !claimIds.has(id) && includesSource(id));
      const covered = known && [...attempts.values()].every(includesSource);
      if (covered && sourceMissing.length) events.push({ ...base, type:"gap", traceId:source.traceId,
        reason:"missing_claim_log", taskId, observedClaims:claimIds.size, recordedAttempts:task.runAttempts, sources:[source] });
      else if ((known && sourceMissing.length) || (!known && claimIds.size < (task.runAttempts as number)))
        genericGap(source.traceId,"missing_claim_log");
    }
  }
  const phase = (event: Record<string, unknown>) => event.type === "claim" ? 0 : event.outcome === "trace_restored" ? 1
    : causalPhases.get(event) ?? (event.type === "receipt" || event.outcome === "settled" ? 2 : event.outcome === "status_observed" ? 3 : undefined);
  events.sort((a, b) => {
    const at = new Date((a.occurredAt ?? a.timestamp) as string | number).getTime();
    const bt = new Date((b.occurredAt ?? b.timestamp) as string | number).getTime();
    if (Number.isFinite(at) !== Number.isFinite(bt)) return Number.isFinite(at) ? -1 : 1;
    if (Number.isFinite(at) && at !== bt) return at - bt;
    if (a.taskId && a.taskId === b.taskId) {
      if ((a.outcome === "status_observed") !== (b.outcome === "status_observed")) return a.outcome === "status_observed" ? 1 : -1;
      if (typeof a.attempt === "number" && typeof b.attempt === "number" && a.attempt !== b.attempt) return a.attempt-b.attempt;
      const ap=phase(a), bp=phase(b);
      if (a.attemptId && a.attemptId === b.attemptId && ap !== undefined && bp !== undefined) return ap-bp;
    }
    return 0;
  });
  return events;
}
