import { TaskLeaseLost, TaskRepository, type BackgroundOwner, type TaskRecord } from "@jianify/legato";
import type { QueryResultRow } from "pg";
import { lockIdentityShared, type Database, type Sql } from "./db.js";
import type { BackgroundTaskPort, BackgroundTaskSnapshot, BackgroundTurnState } from "./openai-background.js";
import { hasHandledWebhookId, withHandledWebhookId, withTurnState } from "./openai-background.js";

export const maintenanceTasks = new TaskRepository<string>("memoia", "uuid");
export const inputWithdrawn = { code: "input_withdrawn", retryable: false } as const;

// Domain revocation has no live owner. Keep the same failure shape as Legato's executor.
function failureHistorySql(code: "background_submit_unknown" | "input_revision_changed", retryable: boolean) {
  return `fail_reasons || jsonb_build_array(jsonb_build_object(
    'failedAt', to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'runAttempt', run_attempts, 'phase', 'execution', 'resultCode', '${code}',
    'diagnostics', '[]'::jsonb, 'retryable', ${retryable}))`;
}

export const submitUnknownFailureSql = failureHistorySql("background_submit_unknown", false);

// A continuation can still own the previous response lease while the next POST is in flight.
export const unconfirmedSubmitSql = `(
  coalesce(execution_state#>>'{backgroundTurn,phase}', '') IN ('submitting','unknown_submit')
  OR coalesce(execution_state, '{}'::jsonb) ? 'pendingBindResponseId'
)`;

export const remainingMaintenanceSql = `EXISTS (
  SELECT 1 FROM memoia.memory_blobs b
  WHERE b.flush_operation_id=$1 AND jsonb_array_length(coalesce(b.fact_changes,'[]'::jsonb))>0
) OR EXISTS (
  SELECT 1 FROM memoia.memory_operations o
  WHERE o.id=$1 AND jsonb_array_length(coalesce(o.request->'legacy_changes','[]'::jsonb))>0
)`;

/** Confirmed terminal response only. Release the old checkpoint, never start another POST from Cron. */
export async function settleWithdrawCancelled(db: Sql, id: string, responseId: string) {
  await db.query(
    `UPDATE memoia.queue_tasks t
        SET execution_state=NULL,
            status=CASE WHEN remaining.has_work THEN 'manual' ELSE 'failed' END,
            result_code=CASE WHEN remaining.has_work THEN 'input_revision_changed' ELSE 'input_withdrawn' END,
            fail_reasons=CASE WHEN remaining.has_work THEN ${failureHistorySql("input_revision_changed", true)}
                              ELSE t.fail_reasons END,
            finished_at=CASE WHEN NOT remaining.has_work THEN clock_timestamp() END,
            updated_at=clock_timestamp()
       FROM (
         SELECT CASE WHEN q.type='fact_flush' THEN EXISTS (
           SELECT 1 FROM memoia.memory_operations a
           WHERE a.fact_flush_id=$1 AND a.status='processing' AND a.input_expires_at>clock_timestamp()
             AND jsonb_array_length(a.request->'messages')>0
         ) ELSE (${remainingMaintenanceSql}) END AS has_work
         FROM memoia.queue_tasks q WHERE q.id=$1
       ) remaining
      WHERE t.id=$1 AND t.execution_mode='background' AND t.status='manual'
        AND t.result_code='background_submit_unknown' AND t.lease_id IS NULL
        AND t.execution_state->>'withdrawnPendingReconcile'='true'
        AND t.execution_state->>'pendingBindResponseId'=$2`,
    [id, responseId],
  );
}

// Check Background ownership for each physical provider attempt.
export function startLeasedRequest(
  id: string, owner: BackgroundOwner, validate?: (tx: Sql) => Promise<boolean>,
) {
  return async (tx: Sql) => {
    if (validate && !(await validate(tx))) {
      await maintenanceTasks.assertBackgroundOwnedInTx(tx, id, owner, true);
      return false;
    }
    await maintenanceTasks.assertBackgroundOwnedInTx(tx, id, owner, true);
    return true;
  };
}

/** Background writes strictly verify execution_mode, lease_id, run_attempts, and DB lease expiry. */
export function publishBackgroundTaskResult<T>(
  db: Database, id: string, owner: BackgroundOwner, write: (tx: Sql) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    const result = await write(tx);
    await maintenanceTasks.assertBackgroundOwnedInTx(tx, id, owner, true);
    return result;
  });
}

function toBackgroundSnapshot(row: TaskRecord<string>): BackgroundTaskSnapshot | null {
  if (row.executionMode !== "background") return null;
  const projectId =
    row.bizParams && typeof row.bizParams.project_id === "string"
      ? row.bizParams.project_id
      : "";
  if (!row.userId || !projectId) return null;
  return {
    id: row.id,
    type: row.type === "fact_flush" ? "fact_flush" : "maintenance_flush",
    userId: row.userId,
    projectId,
    executionMode: "background",
    status: row.status,
    runAttempts: row.runAttempts,
    failureCount: row.failureCount,
    leaseId: row.leaseId,
    leaseExpiresAt: row.leaseExpiresAt,
    nextRunAt: row.nextRunAt,
    executionState: row.executionState,
    bizParams:
      row.bizParams && typeof row.bizParams === "object" && !Array.isArray(row.bizParams)
        ? (row.bizParams as Record<string, unknown>)
        : null,
  };
}

/**
 * Single TaskRepository-backed adapter implementing BackgroundTaskPort over
 * @jianify/legato 0.1.1-mvp.20. Reuses `maintenanceTasks` so Background strict
 * expiry enforcement runs directly in PostgreSQL.
 */
export function createLegatoBackgroundPort(db: Database): BackgroundTaskPort {
  const policyFor = (type: "fact_flush" | "maintenance_flush") =>
    type === "fact_flush" ? factFlushRetryPolicy : maintenanceRetryPolicy;

  return {
    async readTask(id) {
      const row = await maintenanceTasks.readInTx(db, id);
      return row ? toBackgroundSnapshot(row) : null;
    },
    async claimStart(id, requestedLeaseMs, initialTurn: BackgroundTurnState) {
      return db.transaction(async (tx) => {
        const claimed = await maintenanceTasks.claimBackgroundStartInTx(tx, id, { leaseMs: requestedLeaseMs });
        if (!claimed?.leaseId) return null;
        const owner: BackgroundOwner = { leaseId: claimed.leaseId, runAttempt: claimed.runAttempts };
        const nextState = withTurnState(claimed.executionState, initialTurn);
        const saved = await maintenanceTasks.saveBackgroundCheckpointInTx(
          tx, id, owner, claimed.executionState, nextState,
        );
        if (!saved) return null;
        const snap = toBackgroundSnapshot(saved);
        return snap ? { task: snap, owner } : null;
      });
    },
    async reclaimExpiredStart(id, oldOwner, requestedLeaseMs) {
      const reclaimed = await maintenanceTasks.reclaimExpiredBackgroundInTx(db, id, oldOwner, {
        leaseMs: requestedLeaseMs,
      });
      if (!reclaimed?.leaseId) return null;
      const snap = toBackgroundSnapshot(reclaimed);
      return snap ? { task: snap, owner: { leaseId: reclaimed.leaseId, runAttempt: reclaimed.runAttempts } } : null;
    },
    async markSubmitting(id, owner, previousState, nextTurn) {
      // Single conditional UPDATE: saveBackgroundCheckpointInTx enforces execution_mode,
      // owner (lease_id + run_attempts), unexpired DB lease, and full previousState CAS.
      const prevTurn = (previousState?.backgroundTurn as BackgroundTurnState | undefined)?.phase;
      if (prevTurn !== "prepared") return null;
      const saved = await maintenanceTasks.saveBackgroundCheckpointInTx(
        db, id, owner, previousState, withTurnState(previousState, nextTurn),
      );
      return saved ? toBackgroundSnapshot(saved) : null;
    },
    async isUserForgotten({ projectId, userId }) {
      const result = await db.query(
        "SELECT 1 FROM memoia.memory_user_tombstones WHERE project_id=$1 AND user_id=$2",
        [projectId, userId],
      );
      return result.rowCount === 1;
    },
    async awaitResponse(task, owner, params) {
      return db.transaction(async (tx) => {
        // Serialize first publication with forgetUser before touching the task row.
        await lockIdentityShared(tx, task);
        const handedOff = await maintenanceTasks.awaitBackgroundResponseInTx(tx, task.id, owner, params);
        return handedOff ? toBackgroundSnapshot(handedOff) : null;
      });
    },
    async claimResponse(id, responseId, requestedLeaseMs, options) {
      const webhookId =
        typeof options?.webhookId === "string" && options.webhookId.trim()
          ? options.webhookId.trim()
          : null;
      if (webhookId === null) {
        const claimed = await maintenanceTasks.claimBackgroundResponseInTx(db, id, responseId, {
          leaseMs: requestedLeaseMs,
        });
        if (!claimed?.leaseId) return null;
        const snap = toBackgroundSnapshot(claimed);
        return snap ? { task: snap, owner: { leaseId: claimed.leaseId, runAttempt: claimed.runAttempts } } : null;
      }

      return db.transaction(async (tx) => {
        const { rows: [locked] } = await tx.query<{
          execution_state: Record<string, unknown> | null;
        }>(
          `SELECT execution_state
             FROM memoia.queue_tasks
            WHERE id = $1
              AND execution_mode = 'background'
              AND lease_id = $2
            FOR NO KEY UPDATE`,
          [id, responseId],
        );
        if (!locked) return null;
        if (hasHandledWebhookId(locked.execution_state, webhookId)) {
          return { duplicate: true as const };
        }
        const claimed = await maintenanceTasks.claimBackgroundResponseInTx(tx, id, responseId, {
          leaseMs: requestedLeaseMs,
        });
        if (!claimed?.leaseId) return null;
        const owner: BackgroundOwner = { leaseId: claimed.leaseId, runAttempt: claimed.runAttempts };
        const nextState = withHandledWebhookId(claimed.executionState, webhookId);
        const saved = await maintenanceTasks.saveBackgroundCheckpointInTx(
          tx,
          id,
          owner,
          claimed.executionState,
          nextState,
        );
        if (!saved) {
          throw new Error("Failed to persist handledWebhookIds during background response claim");
        }
        const snap = toBackgroundSnapshot(saved);
        if (!snap) {
          throw new Error("Failed to snapshot claimed background task");
        }
        return { task: snap, owner };
      });
    },
    async deferCheck(id, responseId, nextRunAt) {
      const res = await db.query(
        `UPDATE memoia.queue_tasks SET next_run_at=$3, updated_at=clock_timestamp()
         WHERE id=$1 AND execution_mode='background' AND status='model_running' AND lease_id=$2`,
        [id, responseId, nextRunAt],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async yieldExpiredLease(id, owner) {
      const res = await db.query(
        `UPDATE memoia.queue_tasks
            SET lease_expires_at = clock_timestamp() - interval '1 millisecond',
                updated_at = clock_timestamp()
          WHERE id=$1 AND execution_mode='background' AND status='running'
            AND lease_id=$2 AND run_attempts=$3 AND lease_expires_at > clock_timestamp()`,
        [id, owner.leaseId, owner.runAttempt],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async assertOwned(id, owner) {
      try {
        await maintenanceTasks.assertBackgroundOwnedInTx(db, id, owner, false);
        return true;
      } catch (error) {
        if (error instanceof TaskLeaseLost) return false;
        throw error;
      }
    },
    async saveCheckpoint(id, owner, previous, next) {
      const saved = await maintenanceTasks.saveBackgroundCheckpointInTx(db, id, owner, previous, next);
      return saved ? toBackgroundSnapshot(saved) : null;
    },
    async complete(id, owner, completion) {
      const done = await maintenanceTasks.completeBackgroundInTx(db, id, owner, completion);
      return done ? toBackgroundSnapshot(done) : null;
    },
    async fail(id, owner, failure, options) {
      if (options?.known && !options.clearExecutionState) {
        const failed = await maintenanceTasks.failBackgroundInTx(
          db,
          id,
          owner,
          failure,
          policyFor(options.known.type),
        );
        return failed ? toBackgroundSnapshot(failed) : null;
      }
      if (options?.known && options.clearExecutionState) {
        const failed = await maintenanceTasks.failBackgroundInTx(
          db,
          id,
          owner,
          failure,
          policyFor(options.known.type),
          { checkpoint: { previous: options.known.executionState, next: {} } },
        );
        return failed ? toBackgroundSnapshot(failed) : null;
      }
      return db.transaction(async (tx) => {
        const current = await maintenanceTasks.readInTx(tx, id, true);
        if (!current) return null;
        const type = current.type === "fact_flush" ? "fact_flush" : "maintenance_flush";
        const failed = await maintenanceTasks.failBackgroundInTx(
          tx,
          id,
          owner,
          failure,
          policyFor(type),
          options?.clearExecutionState
            ? { checkpoint: { previous: current.executionState, next: {} } }
            : undefined,
        );
        return failed ? toBackgroundSnapshot(failed) : null;
      });
    },
    async recordPendingBindEvidence(task, correlationId, responseId) {
      return db.transaction(async (tx) => {
        await lockIdentityShared(tx, task);
        // Strictly non-authoritative evidence update: never grants lease ownership or changes status/run_attempts.
        const res = await tx.query(
          `UPDATE memoia.queue_tasks
              SET execution_state = jsonb_set(coalesce(execution_state, '{}'::jsonb), '{pendingBindResponseId}', to_jsonb($3::text)),
                  updated_at = clock_timestamp()
            WHERE id = $1
              AND execution_mode = 'background'
              AND status <> 'succeeded'
              AND execution_state->'backgroundTurn'->>'correlationId' = $2`,
          [task.id, correlationId, responseId],
        );
        return (res.rowCount ?? 0) > 0;
      });
    },
    async persistBindFailedAtomic(task, owner, awaitingTurn, responseId) {
      return db.transaction(async (tx) => {
        await lockIdentityShared(tx, task);
        const { id } = task;
        const current = await maintenanceTasks.readInTx(tx, id, true);
        if (!current || current.executionMode !== "background") return null;
        const currentTurn = current.executionState?.backgroundTurn as BackgroundTurnState | undefined;
        if (currentTurn?.correlationId !== awaitingTurn.correlationId) return null;
        const type = current.type === "fact_flush" ? "fact_flush" : "maintenance_flush";
        const next: Record<string, unknown> = {
          ...withTurnState(current.executionState, awaitingTurn),
          pendingBindResponseId: responseId,
        };
        const failed = await maintenanceTasks.failBackgroundInTx(
          tx,
          id,
          owner,
          { code: "background_bind_failed", retryable: false, manual: true },
          policyFor(type),
          { checkpoint: { previous: current.executionState, next } },
        );
        return failed ? toBackgroundSnapshot(failed) : null;
      });
    },
    async persistUsageUnrecordedAtomic(id, owner, submittingTurn, pendingUsage) {
      return db.transaction(async (tx) => {
        const current = await maintenanceTasks.readInTx(tx, id, true);
        if (!current || current.executionMode !== "background") return null;
        const currentTurn = current.executionState?.backgroundTurn as BackgroundTurnState | undefined;
        if (currentTurn?.correlationId !== submittingTurn.correlationId) return null;
        const type = current.type === "fact_flush" ? "fact_flush" : "maintenance_flush";
        const next: Record<string, unknown> = {
          ...withTurnState(current.executionState, { ...submittingTurn, phase: "unknown_submit" }),
          pendingSyncErrorUsage: pendingUsage,
        };
        const failed = await maintenanceTasks.failBackgroundInTx(
          tx,
          id,
          owner,
          { code: "background_usage_unrecorded", retryable: false, manual: true },
          policyFor(type),
          { checkpoint: { previous: current.executionState, next } },
        );
        return failed ? toBackgroundSnapshot(failed) : null;
      });
    },
    async bindPendingResponse(id, responseId, nextRunAt) {
      return db.transaction(async (tx) => {
        const current = await maintenanceTasks.readInTx(tx, id, true);
        if (!current || current.executionMode !== "background") return null;
        if (current.status === "model_running" && current.leaseId === responseId) {
          return toBackgroundSnapshot(current);
        }
        const state = current.executionState as Record<string, unknown> | null;
        if (!state || state.pendingBindResponseId !== responseId) return null;
        if (state.withdrawnPendingReconcile === true || state.inputExpired === true) return null;
        const turn = state.backgroundTurn as BackgroundTurnState | undefined;
        if (!turn?.correlationId) return null;

        let owner: BackgroundOwner | null = null;
        if (current.status === "manual" && current.leaseId === null) {
          const recovered = await maintenanceTasks.recoverInTx(tx, id, {
            status: current.status,
            runAttempts: current.runAttempts,
          });
          if (!recovered) return null;
          const started = await maintenanceTasks.claimBackgroundStartInTx(tx, id, { leaseMs: 60_000 });
          if (!started?.leaseId) return null;
          owner = { leaseId: started.leaseId, runAttempt: started.runAttempts };
        } else if (current.status === "running" && current.leaseId && !current.leaseId.startsWith("resp_")) {
          const reclaimed = await maintenanceTasks.reclaimExpiredBackgroundInTx(
            tx,
            id,
            { leaseId: current.leaseId, runAttempt: current.runAttempts },
            { leaseMs: 60_000 },
          );
          if (!reclaimed?.leaseId) return null;
          owner = { leaseId: reclaimed.leaseId, runAttempt: reclaimed.runAttempts };
        } else {
          return null;
        }
        if (owner.leaseId === responseId) return null;

        const { pendingBindResponseId: _p, ...rest } = state;
        const awaitingTurn: BackgroundTurnState = {
          ...turn,
          phase: "awaiting_response",
          responseId,
          nextCheckAt: nextRunAt.toISOString(),
        };
        const nextState = withTurnState(rest, awaitingTurn);
        const bound = await maintenanceTasks.awaitBackgroundResponseInTx(tx, id, owner, {
          responseId,
          nextRunAt,
          executionState: {
            previous: current.executionState,
            next: nextState,
          },
        });
        return bound ? toBackgroundSnapshot(bound) : null;
      });
    },
    async settleWithdrawRejected(id, correlationId) {
      return db.transaction(async (tx) => {
        const current = await maintenanceTasks.readInTx(tx, id, true);
        if (!current || current.executionMode !== "background") return false;
        if (current.status !== "manual" || current.leaseId !== null) return false;
        if (current.resultCode !== "background_submit_unknown") return false;
        const state = current.executionState as Record<string, unknown> | null;
        if (!state || state.withdrawnPendingReconcile !== true) return false;
        const turn = state.backgroundTurn as BackgroundTurnState | undefined;
        if (turn?.correlationId !== correlationId) return false;

        if (current.type === "fact_flush") {
          const { rows: [alive] } = await tx.query<{ count: string }>(
            `SELECT count(*)::text AS count
               FROM memoia.memory_operations
              WHERE fact_flush_id = $1 AND status = 'processing' AND input_expires_at > clock_timestamp()`,
            [id],
          );
          if (Number(alive?.count ?? 0) === 0) {
            await maintenanceTasks.cancelInTx(tx, id, inputWithdrawn.code);
            return true;
          }
        }
        const { rows: [clock] } = await tx.query<{ now: Date }>(
          "SELECT date_trunc('milliseconds', clock_timestamp()) AS now",
        );
        const decided = await maintenanceTasks.decideInTx(
          tx,
          id,
          { status: current.status, runAttempts: current.runAttempts },
          {
            status: "pending",
            resultCode: "input_revision_changed",
            executionState: null,
            nextRunAt: clock.now,
          },
        );
        return Boolean(decided);
      });
    },
    async markPendingCancelAttempted(id, responseId) {
      const res = await db.query(
        `UPDATE memoia.queue_tasks
            SET execution_state = CASE WHEN execution_state->>'withdrawnCancelOnly'='true' THEN NULL
                  ELSE jsonb_set(execution_state - 'pendingBindResponseId',
                    '{cancelRequestedAt}', to_jsonb(clock_timestamp()::text))
                END,
                updated_at = clock_timestamp()
          WHERE id = $1
            AND execution_mode = 'background'
            AND execution_state->>'pendingBindResponseId' = $2`,
        [id, responseId],
      );
      return (res.rowCount ?? 0) > 0;
    },
    async reconcilePendingSyncUsage(id, correlationId, nextState) {
      return db.transaction(async (tx) => {
        const current = await maintenanceTasks.readInTx(tx, id, true);
        if (!current || current.executionMode !== "background") return null;
        if (current.status !== "manual" || current.leaseId !== null) return null;
        if (current.resultCode !== "background_usage_unrecorded") return null;
        const state = current.executionState as Record<string, unknown> | null;
        const pending = state?.pendingSyncErrorUsage as { correlationId?: string } | undefined;
        if (!pending || pending.correlationId !== correlationId) return null;
        if (nextState) {
          const { rows: [clock] } = await tx.query<{ now: Date }>(
            "SELECT date_trunc('milliseconds', clock_timestamp()) AS now",
          );
          const decided = await maintenanceTasks.decideInTx(
            tx,
            id,
            { status: current.status, runAttempts: current.runAttempts },
            {
              status: "pending",
              resultCode: "background_usage_reconciled",
              executionState: nextState,
              nextRunAt: clock.now,
            },
          );
          return decided ? toBackgroundSnapshot(decided) : null;
        }
        const { pendingSyncErrorUsage: _drop, ...cleaned } = state ?? {};
        const updated = await maintenanceTasks.decideInTx(
          tx,
          id,
          { status: current.status, runAttempts: current.runAttempts },
          {
            status: "manual",
            resultCode: "background_usage_reconciled",
            executionState: cleaned,
          },
        );
        return updated ? toBackgroundSnapshot(updated) : null;
      });
    },
    async cancel(id, resultCode) {
      const canceled = await maintenanceTasks.cancelInTx(db, id, resultCode);
      return canceled ? toBackgroundSnapshot(canceled) : null;
    },
    async lookupByResponseId(responseId) {
      const { rows: [row] } = await db.query<{
        id: string;
        operation_project_id: string;
        operation_user_id: string;
        project_status: string;
        forgotten: boolean;
      }>(
        `SELECT t.id, o.project_id AS operation_project_id, o.user_id AS operation_user_id,
                p.status AS project_status,
                EXISTS (
                  SELECT 1 FROM memoia.memory_user_tombstones mt
                  WHERE mt.project_id = o.project_id AND mt.user_id = o.user_id
                ) AS forgotten
           FROM memoia.queue_tasks t
           JOIN memoia.memory_operations o ON o.id = t.id
           JOIN memoia.projects p ON p.project_id = o.project_id
          WHERE t.execution_mode = 'background'
            AND (
              (t.status IN ('model_running', 'running') AND t.lease_id = $1)
              OR (
                t.status IN ('manual', 'running')
                AND t.execution_state->>'pendingBindResponseId' = $1
                AND coalesce((t.execution_state->>'withdrawnPendingReconcile')::boolean, false) = false
                AND coalesce((t.execution_state->>'inputExpired')::boolean, false) = false
              )
            )
          ORDER BY (t.lease_id = $1) DESC
          LIMIT 1`,
        [responseId],
      );
      if (!row) return null;
      const task = await maintenanceTasks.readInTx(db, row.id);
      const snap = task ? toBackgroundSnapshot(task) : null;
      if (!snap) return null;
      return {
        task: snap,
        operationProjectId: row.operation_project_id,
        operationUserId: row.operation_user_id,
        projectActive: row.project_status !== "suspended",
        userForgotten: Boolean(row.forgotten),
      };
    },
  };
}

export const maintenanceRetryPolicy = {
  limit: 4,
  delays: [5, 15, 60],
} as const;

// Fact input expiry belongs to each Blob. The group still has to run and publish their receipts.
export const factFlushRetryPolicy = {
  limit: null,
  delays: maintenanceRetryPolicy.delays,
} as const;

/** Operation is the public identity; task state is the sole execution truth. */
export function projectFlush(
  row: QueryResultRow,
  task: Pick<TaskRecord<string>, "status" | "result" | "resultCode" | "lastFailure" | "runAttempts" | "leaseId" | "leaseExpiresAt" | "nextRunAt" | "executionMode">,
): QueryResultRow {
  const stored = task.status === "succeeded" ? task.result : row.result;
  const result =
    row.kind === "flush" && stored && row.request?.public_blob_ids
      ? { ...stored, blob_ids: row.request.public_blob_ids }
      : stored;
  const status =
    task.status === "succeeded"
      ? "completed"
      : task.status === "failed" || task.status === "manual"
        ? "failed"
        : "processing";
  // Older manual rows can have a missing or unrelated retryable last failure.
  const failure = task.resultCode === inputWithdrawn.code || task.resultCode === "input_required" ||
      task.resultCode === "background_submit_unknown"
    ? { resultCode: task.resultCode, retryable: false }
    : task.lastFailure;
  return {
    ...row,
    status,
    task_status: task.status,
    execution_mode: task.executionMode,
    attempts: task.runAttempts,
    lease_owner: task.leaseId,
    lease_until: task.leaseExpiresAt,
    available_at: task.nextRunAt,
    result,
    error:
      task.status !== "retry_wait" &&
      task.status !== "failed" &&
      task.status !== "manual"
        ? null
        : failure &&
            typeof failure.resultCode === "string" &&
            typeof failure.retryable === "boolean"
          ? { code: failure.resultCode, retryable: failure.retryable }
          : row.error,
  };
}

// Keep receipt metadata in one snapshot, without loading message bodies or checkpoint state.
export const operationReceiptQuery = `
  SELECT o.id,o.kind,o.status,o.source_id,o.blob_id,o.result,o.error,b.external_id,
    CASE WHEN o.kind='flush' THEN
      jsonb_build_object('public_blob_ids',o.request->'public_blob_ids','blob_ids',o.request->'blob_ids')
    END AS request,
    t.status AS task_status,t.execution_mode AS task_execution_mode,t.result AS task_result,t.result_code AS task_result_code,
    jsonb_build_object('resultCode',t.fail_reasons->-1->'resultCode','retryable',t.fail_reasons->-1->'retryable') AS task_last_failure,
    t.run_attempts AS task_attempts,t.lease_id AS task_lease_id,
    t.lease_expires_at AS task_lease_until,t.next_run_at AS task_next_run_at,
    CASE WHEN o.kind='fact_flush' AND t.status IN ('failed','manual') THEN EXISTS (
      SELECT 1 FROM memoia.memory_operations a WHERE a.fact_flush_id=o.id
        AND (a.input_expires_at IS NULL OR a.input_expires_at<=clock_timestamp())
    ) ELSE false END AS task_input_expired
  FROM memoia.memory_operations o
  LEFT JOIN memoia.memory_blobs b ON b.id=o.blob_id AND b.user_id=o.user_id AND b.project_id=o.project_id
  LEFT JOIN memoia.queue_tasks t ON t.id=o.id AND o.kind IN ('flush','fact_flush')`;

export function projectReceipt(row: QueryResultRow): QueryResultRow {
  if (row.kind !== "flush" && row.kind !== "fact_flush") return row;
  if (row.task_status == null) throw new Error("Flush execution task is missing");
  const projected = projectFlush(row, {
    status: row.task_status,
    executionMode: row.task_execution_mode ?? "background",
    resultCode: row.task_result_code,
    result: row.task_result,
    lastFailure: row.task_last_failure,
    runAttempts: Number(row.task_attempts),
    leaseId: row.task_lease_id,
    leaseExpiresAt: row.task_lease_until,
    nextRunAt: row.task_next_run_at,
  });
  if (row.task_input_expired && projected.error?.retryable === true)
    projected.error = { code: "input_required", retryable: false };
  return projected;
}

export async function projectOperation(
  tx: Sql,
  row: QueryResultRow,
): Promise<QueryResultRow> {
  if (row.kind !== "flush" && row.kind !== "fact_flush") return row;
  const { rows: [receipt] } = await tx.query(
    operationReceiptQuery + " WHERE o.id=$1 AND o.user_id=$2 AND o.project_id=$3",
    [row.id, row.user_id, row.project_id],
  );
  if (!receipt) throw new Error("Flush operation is missing");
  return { ...row, ...projectReceipt(receipt), request: row.request };
}
