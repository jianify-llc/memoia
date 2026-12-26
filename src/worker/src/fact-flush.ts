import { TaskLeaseLost } from "@jianify/legato";
import { pythonHash } from "./canonical.js";
import { type Sql, type UserScope } from "./db.js";
import { ExpiredAppendInputs, SourceError } from "./errors.js";
import { getOperation, publicOperation } from "./facts.js";
import { inputWithdrawn, maintenanceTasks, projectFlush, projectOperation } from "./maintenance-task.js";
import { type Runtime } from "./runtime.js";
import { emitStructuredLog } from "./telemetry.js";
import { taskTraces, withTraceSavepoint } from "./trace-store.js";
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
      executionMode: "background",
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
    const { startBackgroundTask } = await import("./background-runtime.js");
    await startBackgroundTask(runtime, row.id).catch(() => {
      emitStructuredLog({ event: "background_start_deferred", operation_id: row.id }, "error");
    });
    return publicOperation(await projectOperation(runtime.db, row));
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
    if (!task || task.resultCode === inputWithdrawn.code || task.resultCode === "background_submit_unknown" ||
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
    if (!(await maintenanceTasks.recoverInTx(tx, id, task))) throw new TaskLeaseLost();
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
    const { startBackgroundTask } = await import("./background-runtime.js");
    await startBackgroundTask(runtime, id).catch(() => {
      emitStructuredLog({ event: "background_start_deferred", operation_id: id }, "error");
    });
    return getOperation(runtime, scope, { operationId: id });
  }
  return receipt;
}
