import {
  runSlice,
  TaskLeaseLost,
  TaskYield,
} from "@jianify/legato";
import { pythonHash } from "./canonical.js";
import {
  assertActive,
  LeaseLostError,
  type Sql,
  type UserScope,
} from "./db.js";
import { ExpiredAppendInputs, SourceError } from "./errors.js";
import { commitFactFlush, getOperation, prepareFactAppend, publicOperation } from "./facts.js";
import { dispatch } from "./maintenance.js";
import { claimTask, factFlushRetryPolicy, inputWithdrawn, maintenanceTasks, projectFlush, projectOperation, taskHeartbeat } from "./maintenance-task.js";
import { getConfig } from "./models.js";
import { withUsageTag, type Runtime, type Wakeup } from "./runtime.js";
import { emitStructuredLog } from "./telemetry.js";
import { recoverFactTrace, taskTraces, withTraceSavepoint } from "./trace-store.js";
import { newTrace, withAppTrace } from "./app-trace.js";
import { diagnose } from "./telemetry.js";
import { parseUsageTag } from "./usage.js";

const MAX_FLUSH_APPENDS = 32;

type FlushInput = { idempotency_key: string; append_operation_ids: string[]; usage_tag?: string | null };

function rejectWithdrawn(rows: { error_code?: string }[]) {
  if (rows.some((row) => row.error_code === inputWithdrawn.code))
    throw new SourceError(inputWithdrawn.code, "A withdrawn append cannot be sealed", 409);
}

export async function flushBlob(
  runtime: Runtime,
  scope: UserScope,
  blobId: string,
  input: FlushInput,
) {
  const appendIds = input.append_operation_ids
    .map((id) => id.toLowerCase())
    .sort();
  if (!appendIds.length || appendIds.length > MAX_FLUSH_APPENDS ||
      new Set(appendIds).size !== appendIds.length)
    throw new SourceError(
      "invalid_input",
      `Provide 1 to ${MAX_FLUSH_APPENDS} distinct append operation IDs`,
      422,
    );
  const usageTag = parseUsageTag(input.usage_tag);
  const hash = await pythonHash({
    blob_id: blobId,
    append_operation_ids: appendIds,
  });
  const readExisting = async (sql: Sql) => {
    const existing = (
      await sql.query(
        "SELECT * FROM memoia.memory_operations WHERE user_id=$1 AND project_id=$2 AND idempotency_key=$3",
        [scope.userId, scope.projectId, input.idempotency_key],
      )
    ).rows[0];
    if (!existing) return null;
    if (existing.kind !== "fact_flush" || existing.request_hash !== hash)
      throw new SourceError("idempotency_conflict", "Flush key identifies a different range", 409);
    return projectOperation(sql, { ...existing, external_id: blobId });
  };
  const row = await runtime.db.transaction(async (tx) => {
    const existing = await readExisting(tx);
    if (existing) return existing;
    const staged = await tx.query(
      `SELECT a.id,a.fact_flush_id,a.status,a.generation,a.error->>'code' AS error_code,b.id AS internal_id,b.source_id
         FROM memoia.memory_operations a JOIN memoia.memory_blobs b ON b.id=a.blob_id
        WHERE a.user_id=$1 AND a.project_id=$2 AND b.external_id=$3 AND a.kind='append'
          AND a.id=ANY($4::uuid[]) ORDER BY a.created_at,a.id`,
      [scope.userId, scope.projectId, blobId, appendIds],
    );
    if (
      staged.rowCount !== appendIds.length ||
      staged.rows.some(
        (a) => a.fact_flush_id || a.error_code === inputWithdrawn.code || !["staged", "failed"].includes(a.status),
      )
    ) {
      // A concurrent seal can even be withdrawn between the two READ COMMITTED
      // snapshots. Its original key still identifies the canceled task.
      const concurrent = await readExisting(tx);
      if (concurrent) return concurrent;
      if (staged.rowCount === appendIds.length) rejectWithdrawn(staged.rows);
      throw new SourceError(
        "invalid_fact_flush",
        "Append receipt does not belong to this available Blob range",
        409,
      );
    }
    const blob = staged.rows[0];
    const id = crypto.randomUUID();
    const row = (
      await tx.query(
        `INSERT INTO memoia.memory_operations
        (id,user_id,project_id,idempotency_key,kind,request_hash,request,source_id,blob_id,status)
       VALUES ($1,$2,$3,$4,'fact_flush',$5,$6::jsonb,$7,$8,'processing') RETURNING *`,
        [
          id,
          scope.userId,
          scope.projectId,
          input.idempotency_key,
          hash,
          JSON.stringify({
            append_operation_ids: appendIds,
            ...(usageTag ? { usage_tag: usageTag } : {}),
          }),
          blob.source_id,
          blob.internal_id,
        ],
      )
    ).rows[0];
    const assigned = await tx.query(
      `UPDATE memoia.memory_operations a
       SET fact_flush_id=$1,status=CASE WHEN status='staged' THEN 'processing' ELSE status END
       FROM unnest($2::uuid[],$3::bigint[]) AS picked(id,generation)
       WHERE a.id=picked.id AND a.generation IS NOT DISTINCT FROM picked.generation
         AND fact_flush_id IS NULL AND status IN ('staged','failed')
         AND input_expires_at>clock_timestamp()`,
      [id, staged.rows.map((a) => a.id), staged.rows.map((a) => a.generation)],
    );
    if (assigned.rowCount !== appendIds.length) {
      // A withdrawal can remove the whole append or leave a newer staged input.
      const latest = await tx.query(
        `SELECT id,error->>'code' AS error_code,status,fact_flush_id,generation,
                (input_expires_at IS NULL OR input_expires_at<=clock_timestamp()) AS expired
           FROM memoia.memory_operations WHERE id=ANY($1::uuid[]) ORDER BY id`,
        [appendIds],
      );
      rejectWithdrawn(latest.rows);
      const expired = latest.rows.filter((a) => a.expired);
      if (expired.length) throw new ExpiredAppendInputs(expired.map((a) => a.id));
      // Our own partial assignments roll back with this transaction. Every other
      // member must still be free and changed before the caller can recheck.
      const previous = new Map(staged.rows.map((a) => [a.id, a.generation]));
      const missed = latest.rows.filter((a) => a.fact_flush_id !== id);
      if (latest.rowCount === appendIds.length && missed.length && missed.every((a) =>
        a.fact_flush_id === null && a.status === "staged" && a.generation !== previous.get(a.id),
      ))
        throw new SourceError("write_conflict", "Append input changed before the Fact flush was accepted", 409, true);
      throw new SourceError("invalid_fact_flush", "Append receipt already belongs to a flush", 409);
    }
    const task = await maintenanceTasks.createInTx(tx, {
      id,
      requestKey: id,
      businessKey: id,
      executionMode: runtime.env.OPENAI_WEBHOOK_SECRET?.trim() ? "background" : "queue",
      type: "fact_flush",
      userId: scope.userId,
      bizParams: {
        project_id: scope.projectId,
        blob_id: blob.internal_id,
        ...(usageTag ? { usage_tag: usageTag } : {}),
      },
    });
    if (!task)
      throw new SourceError("fact_flush_in_progress", "The Blob already has an active Fact flush", 409, true);
    await withTraceSavepoint(tx, async () => {
      const sources = await taskTraces.readMany(tx, appendIds.map((taskId) => ({ taskId, generation: "origin:0" })));
      const generations = new Map(staged.rows.map((append) => [append.id, append.generation == null ? "null" : String(append.generation)]));
      if (sources.length) await taskTraces.attachInTx(tx, sources.map((source) => ({
        taskId: id, generation: "fact:0", sourceRef: `${source.taskId}:${generations.get(source.taskId)}`,
        traceId: source.traceId, spanId: source.spanId, traceFlags: source.traceFlags,
      })));
    });
    return projectFlush({ ...row, external_id: blobId }, task);
  }).catch(async (error) => {
    if ((error as { constraint?: string }).constraint === "memory_operations_user_id_project_id_idempotency_key_key") {
      const existing = await readExisting(runtime.db);
      if (existing) return existing;
      throw new SourceError("idempotency_conflict", "Flush key identifies a different range", 409);
    }
    throw error;
  });
  if (row.status === "processing") {
    if (row.execution_mode === "background") {
      const { startBackgroundTask } = await import("./background-runtime.js");
      await startBackgroundTask(runtime, row.id).catch(() => {
        emitStructuredLog({ event: "background_start_deferred", operation_id: row.id }, "error");
      });
      return publicOperation(await projectOperation(runtime.db, row));
    }
    await dispatch(runtime, row);
  }
  return publicOperation(row);
}

export async function retryFactFlush(runtime: Runtime, scope: UserScope, id: string) {
  const result = await runtime.db.transaction(async (tx) => {
    const { rows: [op] } = await tx.query(
      `SELECT id,blob_id,kind,user_id,project_id,request FROM memoia.memory_operations
       WHERE id=$1 AND user_id=$2 AND project_id=$3 AND kind='fact_flush'`,
      [id, scope.userId, scope.projectId],
    );
    if (!op) throw new SourceError("operation_not_found", "Operation not found", 404);
    const task = await maintenanceTasks.readInTx(tx, id);
    if (!task || task.resultCode === inputWithdrawn.code ||
        !["failed", "manual"].includes(task.status) || task.lastFailure?.retryable !== true) return op;
    const { rows: [range] } = await tx.query(
      `SELECT bool_or(input_expires_at IS NULL OR input_expires_at<=clock_timestamp()) AS expired,
              bool_or(status='failed' AND error->>'retryable' IS DISTINCT FROM 'true') AS rejected
         FROM memoia.memory_operations WHERE fact_flush_id=$1`,
      [id],
    );
    if (range?.expired || range?.rejected) return op;

    const valid = await tx.query(
      `UPDATE memoia.memory_operations SET status='processing',generation=coalesce(generation,0)+1,
         attempts=CASE WHEN status='failed' THEN 0 ELSE attempts END,
         error=CASE WHEN status='failed' THEN NULL ELSE error END,
         available_at=CASE WHEN status='failed' THEN NULL ELSE available_at END
       WHERE fact_flush_id=$1 AND input_expires_at>clock_timestamp()
         AND NOT (status='failed' AND error->>'retryable' IS DISTINCT FROM 'true')
       RETURNING id,generation,jsonb_array_length(coalesce(request->'messages','[]'::jsonb)) AS input_count`,
      [id],
    );
    if (valid.rowCount !== op.request.append_operation_ids.length) throw new TaskLeaseLost();
    // Messages shared with a subsequently committed range may have been processed
    // while this range was failed. Recompute only when that input set can have changed.
    await tx.query(
      `UPDATE memoia.memory_operations SET request=request-'fact_draft'-'fact_review_candidate'-'fact_prepared'
        WHERE fact_flush_id=$1 AND EXISTS (
          SELECT 1 FROM memoia.memory_operations a
          CROSS JOIN LATERAL jsonb_array_elements(a.request->'messages') input
          JOIN memoia.memory_messages m ON m.user_id=a.user_id AND m.project_id=a.project_id
            AND m.source_id=a.source_id AND m.message_id=input->>'message_id' AND m.processed
          WHERE a.fact_flush_id=$1
        )`,
      [id],
    );
    if (!(await maintenanceTasks.recoverInTx(tx, id))) throw new TaskLeaseLost();
    await withTraceSavepoint(tx, async () => {
      const contributors = valid.rows.filter((row) => row.input_count > 0);
      const sources = await taskTraces.readMany(tx, contributors.map((row) => ({ taskId: row.id, generation: "origin:0" })));
      const generations = new Map(contributors.map((row) => [row.id, String(row.generation)]));
      if (sources.length) await taskTraces.attachInTx(tx, sources.map((source) => ({
        taskId: id, generation: `fact:${op.request.input_revision ?? "0"}`,
        sourceRef: `${source.taskId}:${generations.get(source.taskId)}`,
        traceId: source.traceId, spanId: source.spanId, traceFlags: source.traceFlags,
      })));
    });
    return op;
  }).catch((error) => {
    if ((error as { constraint?: string }).constraint === "uq_memoia_active_fact_blob")
      throw new SourceError("fact_flush_in_progress", "The Blob already has an active Fact flush", 409, true);
    if (error instanceof TaskLeaseLost) return null;
    throw error;
  });
  const receipt = await getOperation(runtime, scope, { operationId: id });
  if (result && receipt.status === "processing") {
    if ((await maintenanceTasks.readInTx(runtime.db, id))?.executionMode === "background") {
      const { startBackgroundTask } = await import("./background-runtime.js");
      await startBackgroundTask(runtime, id).catch(() => {
        emitStructuredLog({ event: "background_start_deferred", operation_id: id }, "error");
      });
      return getOperation(runtime, scope, { operationId: id });
    }
    await dispatch(runtime, result);
  }
  return receipt;
}

// The sweeper clears a payload without changing the lease. Any member could
// have contributed to the in-memory draft, including a different append's text.
class FactRangeChanged extends Error {}

function startFactRequest(runtime: Runtime, id: string, owner: string, appendIds: string[], revision: string): NonNullable<Runtime["checkModelRequest"]> {
  return async () => {
    const before = performance.now();
    const { rows } = await runtime.db.query(
      `SELECT a.id,a.status,coalesce(f.request->>'input_revision','0') AS input_revision,
              extract(epoch FROM (a.input_expires_at-clock_timestamp()))*1000 AS remaining_ms
         FROM memoia.queue_tasks t
         JOIN memoia.memory_operations f ON f.id=t.id
         LEFT JOIN memoia.memory_operations a ON a.fact_flush_id=t.id
        WHERE t.id=$1 AND t.execution_mode='queue' AND t.lease_id=$2
        ORDER BY a.id`,
      [id, owner],
    );
    if (!rows.length) throw new TaskLeaseLost();
    // Charge the whole round trip against the DB's remaining lifetime. This
    // also covers a delayed positive reply without comparing two wall clocks.
    if (rows.length !== appendIds.length || rows.some((row, index) =>
      row.id !== appendIds[index] || row.status !== "processing" || row.input_revision !== revision,
    )) throw new FactRangeChanged();
    const remaining = Math.min(...rows.map((row) => Number(row.remaining_ms)));
    if (!(remaining > performance.now() - before)) throw new FactRangeChanged();
    return true;
  };
}

export async function consumeFactFlush(
  runtime: Runtime,
  message: Extract<Wakeup, { kind: "fact_flush" }>,
) {
  const id = message.operation_id;
  const scope = { userId: message.user_id, projectId: message.project_id };
  const { rows: [record] } = await runtime.db.query(
    "SELECT request FROM memoia.memory_operations WHERE id=$1 AND user_id=$2 AND project_id=$3 AND kind='fact_flush'",
    [id, scope.userId, scope.projectId],
  );
  if (!record) {
    await assertActive(runtime.db, scope);
    return;
  }
  const claimed = await claimTask(runtime.db, id, "fact_flush");
  if (!claimed?.leaseId || !claimed.startedAt || !claimed.leaseExpiresAt) return;
  const attemptId = diagnose(() => crypto.randomUUID());
  emitStructuredLog({ event: "task_claimed", operation_id: id, kind: "fact_flush", source_status: "unavailable",
    attempt: claimed.runAttempts, attempt_id: attemptId, occurred_at_ms: Date.now() });
  const { leaseId: owner, startedAt, leaseExpiresAt } = claimed;
  const appendIds = record.request.append_operation_ids as string[];
  const restored = await recoverFactTrace(runtime.db, id, scope.userId, scope.projectId,
    { revision: String(record.request.input_revision ?? "0"), appendIds });
  const appTrace = diagnose(() => newTrace(restored.parent)) ?? null;
  emitStructuredLog({ event: "task_trace_restored", operation_id: id, source_status: restored.complete ? "complete" : "incomplete",
    app_trace_id: appTrace?.traceId, app_span_id: appTrace?.spanId, attempt_id: attemptId, link_count: restored.links.length,
    snapshot_generation: restored.snapshotGeneration, snapshot_refs: restored.snapshotRefs,
    snapshot_ref_count: restored.snapshotRefs?.length, reason: restored.reason,
    occurred_at_ms: Date.now() });
  const { db } = runtime;
  await withAppTrace(appTrace, () => runSlice({
      startedAt,
      leaseExpiresAt,
      signal: runtime.signal,
      ...taskHeartbeat(db, id, owner),
      execute: async (budget) => {
        try {
          const slice = withUsageTag({ ...runtime, deadline: Infinity }, claimed.bizParams?.usage_tag);
          // Each slice shares one project configuration across its appends and model calls.
          let configRead: ReturnType<typeof getConfig> | undefined;
          const readConfig = () =>
            (configRead ??= getConfig(slice, scope.projectId));
          const ready = await runtime.db.query<{ id: string }>(
            `SELECT a.id FROM memoia.memory_operations a JOIN memoia.memory_operations o ON o.id=a.fact_flush_id
              WHERE a.fact_flush_id=$1 AND a.status='processing'
                AND a.input_expires_at>clock_timestamp()
                AND NOT EXISTS (
                  SELECT 1 FROM memoia.memory_operations f WHERE f.fact_flush_id=$1
                    AND (f.status='failed' OR f.input_expires_at IS NULL OR f.input_expires_at<=clock_timestamp())
                )
                AND (a.available_at IS NULL OR a.available_at<=clock_timestamp())
                AND a.request->'fact_prepared'->>'input_revision' IS DISTINCT FROM coalesce(o.request->>'input_revision','0')
              ORDER BY a.available_at NULLS FIRST,a.created_at,a.id`,
            [id],
          );
          for (const { id: appendId } of ready.rows) {
            budget.assertCanStartWork();
            const stop = await prepareFactAppend(
              slice,
              scope,
              id,
              owner,
              appendId,
              budget,
              readConfig,
              (revision) => startFactRequest(slice, id, owner, appendIds, revision),
            ).catch((error) => {
              // Reuse the original range settlement below, including permanent
              // rejection codes and input_required. Never retry an expired draft.
              if (error instanceof FactRangeChanged) return true;
              throw error;
            });
            if (stop) break;
          }
          // The normal path checks ownership and inputs in the publication transaction.
          const { rows } = await db.query(
            `SELECT a.id,a.blob_id,a.status,a.error,a.request->'fact_prepared' AS prepared,
                    a.request->>'maintenance_reasoning_effort' AS maintenance_effort,
                    (a.input_expires_at IS NULL OR a.input_expires_at<=clock_timestamp()) AS expired,
                    (a.request->'fact_prepared'->>'input_revision'=coalesce(o.request->>'input_revision','0')) AS ready,
                    least(coalesce(a.available_at,clock_timestamp()),a.input_expires_at) AS next_run_at
               FROM memoia.memory_operations a JOIN memoia.memory_operations o ON o.id=a.fact_flush_id
              WHERE a.fact_flush_id=$1 ORDER BY a.created_at,a.id`,
            [id],
          );
          if (
            rows.length !== appendIds.length ||
            rows.map((row) => row.id).sort().some((id, i) => id !== appendIds[i])
          )
            throw new SourceError(
              "fact_flush_manifest_mismatch",
              "The sealed append list changed",
              409,
            );
          const failures = rows.filter(
            (row) => row.status === "failed" || row.expired,
          );
          const waiting = rows.filter((row) => !row.ready);
          if (!failures.length && !waiting.length) {
            await commitFactFlush(slice, scope, id, owner, budget, rows.map((row) => ({
              id: row.id, blob_id: row.blob_id, prepared: row.prepared,
              maintenance_effort: row.maintenance_effort,
            })), (factCount) => emitStructuredLog({ event: "fact_flush_committed", operation_id: id,
              outcome: "completed", source_status: restored.complete ? "complete" : "incomplete", attempt: claimed.runAttempts, attempt_id: attemptId,
              committed_generation: `fact:${rows[0].prepared.input_revision}`, result_fact_count: factCount,
              occurred_at_ms: Date.now() }));
            return;
          }
          // Missing input or explicit rejection takes precedence over recoverable failure.
          const failed =
            failures.find(
              (row) => row.expired || row.error?.retryable !== true,
            ) ?? failures[0];
          if (failed) {
            // Permanent rejection clears the payload as well as its expiry.
            const expired =
              failed.expired &&
              !(failed.status === "failed" && failed.error?.retryable === false);
            const task = await maintenanceTasks.failInTx(
              db,
              id,
              owner,
              {
                code: expired
                  ? "input_required"
                  : (failed.error?.code ?? "fact_flush_failed"),
                retryable: !expired && failed.error?.retryable === true,
                manual: true,
              },
              factFlushRetryPolicy,
            );
            if (!task) throw new TaskLeaseLost();
            emitStructuredLog({ event: "task_attempt_settled", operation_id: id, attempt_id: attemptId,
              attempt: claimed.runAttempts, outcome: task.status, occurred_at_ms: Date.now() });
          } else {
            const next = Math.min(
              ...waiting.map((row) => new Date(row.next_run_at).getTime()),
            );
            const yielded = await maintenanceTasks.yieldInTx(db, id, owner, null, new Date(next));
            if (!yielded) throw new TaskLeaseLost();
            emitStructuredLog({ event: "task_attempt_settled", operation_id: id, attempt_id: attemptId,
              attempt: claimed.runAttempts, outcome: yielded.status, occurred_at_ms: Date.now() });
          }
        } catch (error) {
          if (runtime.signal?.aborted) throw runtime.signal.reason;
          if (error instanceof TaskYield || error instanceof TaskLeaseLost) {
            emitStructuredLog({ event: "task_attempt_stopped", operation_id: id, attempt_id: attemptId,
              attempt: claimed.runAttempts, outcome: error instanceof TaskLeaseLost ? "lease_lost" : "slice_stopped",
              occurred_at_ms: Date.now() });
            return;
          }
          if (error instanceof LeaseLostError) {
            const yielded = await maintenanceTasks.yieldInTx(db, id, owner, null);
            emitStructuredLog({ event: "task_attempt_settled", operation_id: id, attempt_id: attemptId,
              attempt: claimed.runAttempts, outcome: yielded?.status ?? "unconfirmed", occurred_at_ms: Date.now() });
            return;
          }
          const failed = await maintenanceTasks.failInTx(
            db, id, owner,
            {
              code: error instanceof SourceError ? error.code : "fact_flush_failed",
              retryable:
                !(error instanceof SourceError) ||
                error.code !== "fact_flush_manifest_mismatch",
              ...(error instanceof SourceError &&
              error.code === "fact_provider_quota_exhausted"
                ? { manual: true }
                : {}),
            },
            factFlushRetryPolicy,
          );
          emitStructuredLog({ event: "task_attempt_settled", operation_id: id,
            attempt_id: attemptId, attempt: claimed.runAttempts, outcome: failed?.status ?? "unconfirmed", occurred_at_ms: Date.now() });
        }
      },
    }));
}
