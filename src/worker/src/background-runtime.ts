/**
 * Shared production orchestrator for OpenAI Background execution across
 * Fact extraction (`fact_flush`) and Profile/Event maintenance (`maintenance_flush`).
 *
 * Used identically by:
 * - Immediate direct submission after `flushBlob`, `flush`, `retryFactFlush`, `retryFlush`, and auto-seal
 * - Default `POST /webhooks/openai` handler (after raw-body signature verification)
 * - 5-minute Cron reconciliation (`reconcile`) and Node worker 5-minute background sweep
 *
 * All three task types unconditionally execute in Background mode; legacy Queue fallback is removed.
 */
import OpenAI from "openai";
import { SliceBudget, TaskLeaseLost, TaskYield, type BackgroundOwner, type Json } from "@jianify/legato";
import { commitFactFlush } from "./facts.js";
import type { Draft } from "./fact-agent.js";
import {
  buildFactBackgroundRequest,
  createInitialFactTurn,
  handleFactTerminalResponse,
} from "./fact-background.js";
import {
  buildMaintenanceBackgroundRequest,
  createInitialMaintenanceTurn,
  handleMaintenanceTerminalResponse,
} from "./maintenance-background.js";
import { MaintenanceContext, type Change, type Claim, type Collection } from "./maintenance.js";
import { maintenancePromptHash, References } from "./maintenance-agent.js";
import {
  createLegatoBackgroundPort,
  maintenanceRetryPolicy,
  maintenanceTasks,
  publishBackgroundTaskResult,
  settleWithdrawCancelled,
  startLeasedRequest,
} from "./maintenance-task.js";
import {
  embeddings,
  errorUsage,
  getConfig,
  isProviderQuotaError,
  provider,
  recordUsageOnce,
  type ModelConfig,
} from "./models.js";
import {
  BACKGROUND_MAX_LEASE_MS,
  BACKGROUND_WEBHOOK_CALLBACK_LEASE_MS,
  cancelAndConfirmTerminal,
  cancelResponseBestEffort,
  clampBackgroundLeaseMs,
  decideMissingResponseRecovery,
  extractTurnState,
  handleBackgroundWebhook,
  isValidResponseId,
  preserveHandledWebhookIds,
  reconcileBackgroundTask,
  submitBackgroundTurn,
  withTurnState,
  type BackgroundAttemptHandle,
  type BackgroundAttemptTrigger,
  type BackgroundTaskPort,
  type BackgroundTaskSnapshot,
  type BackgroundTurnState,
  type TerminalFailureClassification,
  type WakeupHandlerResult,
} from "./openai-background.js";
import { isRetryableDatabaseError, LeaseLostError } from "./db.js";
import { newTrace, withAppTrace, type TraceContext } from "./app-trace.js";
import { SourceError } from "./errors.js";
import { withUsageTag, type Runtime } from "./runtime.js";
import { diagnose, emitStructuredLog } from "./telemetry.js";
import { recoverFactTrace, recoverMaintenanceTrace } from "./trace-store.js";
import {
  evidenceTime,
  renderSearchFact,
  validateFacts,
  type ExtractedFact,
  type SourceMessage,
} from "./temporal.js";

const DEFAULT_START_LEASE_MS = 180_000;
const DEFAULT_RECONCILE_LEASE_MS = 180_000;
const MAINTENANCE_CHECKPOINT_VERSION = 1;
const FACT_MISSING_RESPONSE_LIMIT = 4;

function backgroundEnabled(runtime: Runtime): boolean {
  return (
    runtime.env.MEMOIA_WRITES_ENABLED !== "false" &&
    runtime.env.MAINTENANCE_ENABLED === "true"
  );
}

type BackgroundAttemptTrace = {
  taskId: string;
  taskType: "fact_flush" | "maintenance_flush";
  attempt: number;
  attemptId: string;
  trigger: BackgroundAttemptTrigger;
  appTrace: TraceContext | null;
  sourceStatus: "complete" | "incomplete" | "unavailable";
  committedGeneration?: string;
  claimedEmitted: boolean;
  restoredEmitted: boolean;
  committed: boolean;
  finishedEmitted: boolean;
  stoppedEmitted: boolean;
  lostLease: boolean;
  outcome: string;
};

const attemptTraceByHandle = new WeakMap<BackgroundAttemptHandle, BackgroundAttemptTrace>();

function backgroundAttemptId(taskId: string, runAttempt: number): string {
  return `${taskId}:${runAttempt}`;
}

function createAttemptTrace(
  task: Pick<BackgroundTaskSnapshot, "id" | "type">,
  owner: BackgroundOwner,
  trigger: BackgroundAttemptTrigger,
): BackgroundAttemptTrace {
  return {
    taskId: task.id,
    taskType: task.type,
    attempt: owner.runAttempt,
    attemptId: backgroundAttemptId(task.id, owner.runAttempt),
    trigger,
    appTrace: diagnose(() => newTrace()) ?? null,
    sourceStatus: "unavailable",
    claimedEmitted: false,
    restoredEmitted: false,
    committed: false,
    finishedEmitted: false,
    stoppedEmitted: false,
    lostLease: false,
    outcome: "settled",
  };
}

function registerClaimedAttempt(ctx: {
  task: BackgroundTaskSnapshot;
  owner: BackgroundOwner;
  trigger: "response_callback" | "reclaim";
}): BackgroundAttemptHandle {
  const attempt = createAttemptTrace(ctx.task, ctx.owner, ctx.trigger);
  emitAttemptClaimed(attempt);
  const handle: BackgroundAttemptHandle = {
    attemptId: attempt.attemptId,
    attempt: attempt.attempt,
    ensureRestored: (reason) => emitDegradedRestored(attempt, reason),
    finish: (outcome) => {
      attempt.outcome = outcome;
      emitAttemptFinished(attempt);
    },
    stop: (outcome) => {
      if (outcome === "lease_lost") {
        attempt.lostLease = true;
        emitAttemptStopped(attempt, new TaskLeaseLost());
      } else if (outcome === "stopped") {
        emitAttemptStopped(attempt, new TaskYield());
      } else {
        emitAttemptStopped(attempt, new Error("background_attempt_error"));
      }
    },
  };
  attemptTraceByHandle.set(handle, attempt);
  return handle;
}

function resolveAttemptTrace(
  task: Pick<BackgroundTaskSnapshot, "id" | "type">,
  owner: BackgroundOwner,
  trigger: BackgroundAttemptTrigger,
  handle?: BackgroundAttemptHandle,
): BackgroundAttemptTrace {
  return (handle && attemptTraceByHandle.get(handle)) ?? createAttemptTrace(task, owner, trigger);
}

function emitBindHandoffAttempt(ctx: {
  task: BackgroundTaskSnapshot;
  owner: BackgroundOwner;
  trigger: "response_callback" | "reclaim";
}) {
  const attempt = createAttemptTrace(ctx.task, ctx.owner, ctx.trigger);
  emitAttemptClaimed(attempt);
  emitDegradedRestored(attempt, "missing_source");
  attempt.outcome = "awaiting_response";
  emitAttemptFinished(attempt);
}

function recordFailOutcome(
  attempt: BackgroundAttemptTrace,
  failed: BackgroundTaskSnapshot | null,
) {
  if (!failed) {
    attempt.outcome = "lease_lost";
    attempt.lostLease = true;
    return;
  }
  attempt.outcome = failed.status;
}

function emitDegradedRestored(
  attempt: BackgroundAttemptTrace,
  reason: "missing_source" | "input_changed" | "source_read_failed",
) {
  if (attempt.restoredEmitted) return;
  attempt.restoredEmitted = true;
  attempt.sourceStatus = "incomplete";
  emitAttemptClaimed(attempt);
  emitStructuredLog({
    event: "task_trace_restored",
    operation_id: attempt.taskId,
    attempt: attempt.attempt,
    attempt_id: attempt.attemptId,
    source_status: "incomplete",
    app_trace_id: attempt.appTrace?.traceId,
    app_span_id: attempt.appTrace?.spanId,
    link_count: 0,
    reason,
    occurred_at_ms: Date.now(),
  });
}

function emitAttemptClaimed(attempt: BackgroundAttemptTrace) {
  if (attempt.claimedEmitted) return;
  attempt.claimedEmitted = true;
  emitStructuredLog({
    event: "task_claimed",
    operation_id: attempt.taskId,
    kind: attempt.taskType,
    mode: "background",
    trigger: attempt.trigger,
    source_status: "unavailable",
    attempt: attempt.attempt,
    attempt_id: attempt.attemptId,
    app_trace_id: attempt.appTrace?.traceId,
    app_span_id: attempt.appTrace?.spanId,
    occurred_at_ms: Date.now(),
  });
}

function emitAttemptRestored(
  attempt: BackgroundAttemptTrace,
  restored: {
    complete: boolean;
    parent: TraceContext | null;
    links: readonly unknown[];
    snapshotGeneration?: string;
    snapshotRefs?: string[];
    reason?: string;
  },
) {
  if (attempt.restoredEmitted) return;
  attempt.restoredEmitted = true;
  attempt.appTrace = diagnose(() => newTrace(restored.parent)) ?? attempt.appTrace;
  attempt.sourceStatus = restored.complete ? "complete" : "incomplete";
  attempt.committedGeneration = restored.snapshotGeneration;
  emitAttemptClaimed(attempt);
  emitStructuredLog({
    event: "task_trace_restored",
    operation_id: attempt.taskId,
    attempt: attempt.attempt,
    attempt_id: attempt.attemptId,
    source_status: attempt.sourceStatus,
    app_trace_id: attempt.appTrace?.traceId,
    app_span_id: attempt.appTrace?.spanId,
    link_count: restored.links.length,
    snapshot_generation: restored.snapshotGeneration,
    snapshot_refs: restored.snapshotRefs,
    snapshot_ref_count: restored.snapshotRefs?.length,
    reason: restored.reason,
    occurred_at_ms: Date.now(),
  });
}

async function restoreFactAttemptTrace(
  runtime: Runtime,
  task: BackgroundTaskSnapshot,
  attempt: BackgroundAttemptTrace,
  input?: { revision: string; appendIds: string[] },
) {
  if (attempt.restoredEmitted) return;
  const restored = await recoverFactTrace(
    runtime.db,
    task.id,
    task.userId,
    task.projectId,
    input,
  );
  emitAttemptRestored(attempt, restored);
}

async function restoreMaintenanceAttemptTrace(
  runtime: Runtime,
  task: BackgroundTaskSnapshot,
  attempt: BackgroundAttemptTrace,
  changes: readonly { kind: string; version?: number; fact_id?: string }[],
) {
  if (attempt.restoredEmitted) return;
  const restored = await recoverMaintenanceTrace(runtime.db, task.id, changes);
  emitAttemptRestored(attempt, restored);
}

function emitFactCommitted(
  attempt: BackgroundAttemptTrace,
  inputRevision: string,
  factCount: number,
) {
  attempt.committed = true;
  attempt.outcome = "completed";
  emitStructuredLog({
    event: "fact_flush_committed",
    operation_id: attempt.taskId,
    outcome: "completed",
    mode: "background",
    source_status: attempt.sourceStatus,
    attempt: attempt.attempt,
    attempt_id: attempt.attemptId,
    committed_generation: `fact:${inputRevision}`,
    result_fact_count: factCount,
    app_trace_id: attempt.appTrace?.traceId,
    app_span_id: attempt.appTrace?.spanId,
    occurred_at_ms: Date.now(),
  });
}

function emitMaintenanceCommitted(
  attempt: BackgroundAttemptTrace,
  publicationStatus: string,
) {
  attempt.committed = true;
  attempt.outcome = "succeeded";
  emitStructuredLog({
    event: "maintenance_commit",
    operation_id: attempt.taskId,
    status: "succeeded",
    mode: "background",
    publication_status: publicationStatus,
    attempt: attempt.attempt,
    attempt_id: attempt.attemptId,
    app_trace_id: attempt.appTrace?.traceId,
    app_span_id: attempt.appTrace?.spanId,
    occurred_at_ms: Date.now(),
  });
}

function emitAttemptFinished(attempt: BackgroundAttemptTrace) {
  if (attempt.committed || attempt.finishedEmitted || attempt.stoppedEmitted) return;
  if (attempt.lostLease) {
    emitAttemptStopped(attempt, new TaskLeaseLost());
    return;
  }
  attempt.finishedEmitted = true;
  emitAttemptClaimed(attempt);
  emitDegradedRestored(attempt, "missing_source");
  emitStructuredLog({
    event: "task_attempt_settled",
    operation_id: attempt.taskId,
    attempt: attempt.attempt,
    attempt_id: attempt.attemptId,
    outcome: attempt.outcome,
    mode: "background",
    app_trace_id: attempt.appTrace?.traceId,
    app_span_id: attempt.appTrace?.spanId,
    occurred_at_ms: Date.now(),
  });
}

function emitAttemptStopped(attempt: BackgroundAttemptTrace, error: unknown) {
  if (attempt.committed || attempt.finishedEmitted || attempt.stoppedEmitted) return;
  attempt.stoppedEmitted = true;
  emitAttemptClaimed(attempt);
  emitDegradedRestored(attempt, "missing_source");
  emitStructuredLog({
    event: "task_attempt_stopped",
    operation_id: attempt.taskId,
    attempt: attempt.attempt,
    attempt_id: attempt.attemptId,
    outcome:
      error instanceof TaskLeaseLost
        ? "lease_lost"
        : error instanceof TaskYield
          ? "stopped"
          : "error",
    mode: "background",
    app_trace_id: attempt.appTrace?.traceId,
    app_span_id: attempt.appTrace?.spanId,
    occurred_at_ms: Date.now(),
  });
}

function backgroundBudget(leaseExpiresAt: Date | null, signal?: AbortSignal): SliceBudget {
  const remaining = leaseExpiresAt
    ? Math.max(1_000, leaseExpiresAt.getTime() - Date.now())
    : BACKGROUND_MAX_LEASE_MS;
  const startedAt = Date.now() - Math.max(0, 12 * 60_000 - remaining);
  return new SliceBudget(startedAt, signal, Date.now, undefined, undefined, false);
}

function pendingInputsSql() {
  return `WITH inputs AS (
    SELECT DISTINCT ON (m.message_id) a.id AS append_id,a.created_at,a.user_id,a.project_id,a.source_id,
      m.message_id,input.message,input.position
    FROM memoia.memory_operations a
    CROSS JOIN LATERAL jsonb_array_elements(a.request->'messages') WITH ORDINALITY AS input(message, position)
    JOIN memoia.memory_messages m ON m.user_id=a.user_id AND m.project_id=a.project_id
      AND m.source_id=a.source_id AND m.message_id=input.message->>'message_id'
    WHERE a.fact_flush_id=$1 AND a.status='processing' AND a.input_expires_at>clock_timestamp()
      AND NOT m.deleted AND NOT m.processed
    ORDER BY m.message_id,a.created_at,a.id,input.position
  )`;
}

type FactAppendRow = {
  id: string;
  blob_id: string;
  generation: string | null;
  status: string;
  expired: boolean;
  ready: boolean;
  input_revision: string;
  draft: { input_revision: string; draft: Draft; evidenceIds: string[] } | null;
  reviewed: { input_revision: string; facts: ExtractedFact[]; embedding?: { key: string; vectors: number[][] } } | null;
  prepared: { input_revision: string; facts: ExtractedFact[]; vectors: (number[] | null)[] } | null;
  maintenance_effort: string | null;
  messages: SourceMessage[] | null;
  error: { code?: string; retryable?: boolean } | null;
};

async function loadFactFlushState(db: Runtime["db"], flushId: string, appendId?: string) {
  const { rows: [flush] } = await db.query<{
    id: string;
    user_id: string;
    project_id: string;
    input_revision: string;
    append_operation_ids: string[];
  }>(
    `SELECT id, user_id, project_id,
            coalesce(request->>'input_revision','0') AS input_revision,
            request->'append_operation_ids' AS append_operation_ids
       FROM memoia.memory_operations
      WHERE id=$1 AND kind='fact_flush'`,
    [flushId],
  );
  if (!flush) return null;

  const { rows } = await db.query<FactAppendRow>(
    `SELECT a.id, a.blob_id, a.generation::text AS generation, a.status, a.error,
            (a.input_expires_at IS NULL OR a.input_expires_at<=clock_timestamp()) AS expired,
            (a.request->'fact_prepared'->>'input_revision'=coalesce(f.request->>'input_revision','0')) AS ready,
            coalesce(f.request->>'input_revision','0') AS input_revision,
            a.request->'fact_draft' AS draft,
            a.request->'fact_review_candidate' AS reviewed,
            a.request->'fact_prepared' AS prepared,
            a.request->>'maintenance_reasoning_effort' AS maintenance_effort,
            CASE WHEN ($2::uuid IS NULL OR a.id=$2::uuid)
              THEN ARRAY(${pendingInputsSql()} SELECT message FROM inputs WHERE append_id=a.id ORDER BY position)
            END AS messages
       FROM memoia.memory_operations a
       JOIN memoia.memory_operations f ON f.id=a.fact_flush_id
      WHERE a.fact_flush_id=$1
      ORDER BY a.created_at, a.id`,
    [flushId, appendId ?? null],
  );
  return { flush, appends: rows };
}

async function saveFactAppendField(
  db: Runtime["db"],
  flushId: string,
  owner: BackgroundOwner,
  scope: { userId: string; projectId: string },
  appendId: string,
  inputRevision: string,
  generation: string | null,
  key: string,
  value: object,
) {
  const res = await publishBackgroundTaskResult(db, flushId, owner, (tx) =>
    tx.query(
      `UPDATE memoia.memory_operations o
          SET request=jsonb_set(o.request, ARRAY[$6::text], $7::jsonb),
              error=NULL, available_at=NULL
         FROM memoia.memory_operations f
        WHERE f.id=$3 AND f.user_id=$2 AND f.project_id=$1
          AND o.id=$4 AND o.fact_flush_id=f.id AND o.user_id=$2 AND o.project_id=$1
          AND o.status='processing' AND o.input_expires_at>clock_timestamp()
          AND coalesce(f.request->>'input_revision','0')=$5
          AND o.generation IS NOT DISTINCT FROM $8::bigint`,
      [
        scope.projectId,
        scope.userId,
        flushId,
        appendId,
        inputRevision,
        key,
        JSON.stringify({ ...value, input_revision: inputRevision }),
        generation,
      ],
    ),
  );
  if (!res.rowCount) throw new TaskLeaseLost();
}

type FactSendCheckResult = "ok" | "lease_lost" | "suspended" | "expired" | "revision_changed";

async function assertFactFlushSendAllowed(
  db: Runtime["db"],
  taskId: string,
  owner: BackgroundOwner,
  appendId: string,
  inputRevision: string,
  generation: string | null,
): Promise<FactSendCheckResult> {
  const before = performance.now();
  const { rows } = await db.query<{
    owned: boolean;
    tenant_active: boolean;
    current_revision: string;
    member_id: string | null;
    member_status: string | null;
    member_generation: string | null;
    remaining_ms: string | number | null;
  }>(
    `SELECT
       (t.id IS NOT NULL
        AND t.execution_mode = 'background'
        AND t.status = 'running'
        AND t.lease_id = $2
        AND t.run_attempts = $3
        AND t.lease_expires_at > clock_timestamp()) AS owned,
       (p.status <> 'suspended'
        AND NOT EXISTS (
          SELECT 1 FROM memoia.memory_user_tombstones mt
          WHERE mt.project_id = f.project_id AND mt.user_id = f.user_id
        )) AS tenant_active,
       coalesce(f.request->>'input_revision', '0') AS current_revision,
       a.id AS member_id,
       a.status AS member_status,
       a.generation::text AS member_generation,
       extract(epoch FROM (a.input_expires_at - clock_timestamp())) * 1000 AS remaining_ms
     FROM memoia.memory_operations f
     JOIN memoia.projects p ON p.project_id = f.project_id
     LEFT JOIN memoia.queue_tasks t ON t.id = f.id
     LEFT JOIN memoia.memory_operations a ON a.fact_flush_id = f.id
     WHERE f.id = $1 AND f.kind = 'fact_flush'`,
    [taskId, owner.leaseId, owner.runAttempt],
  );
  if (!rows.length || !rows[0].owned) return "lease_lost";
  if (!rows[0].tenant_active) return "suspended";
  if (rows[0].current_revision !== inputRevision) return "revision_changed";
  const elapsed = performance.now() - before;
  let targetFound = false;
  for (const row of rows) {
    if (!row.member_id) return "expired";
    if (row.member_status !== "processing") return "expired";
    const remaining = row.remaining_ms == null ? -1 : Number(row.remaining_ms);
    if (!(remaining > elapsed)) return "expired";
    if (row.member_id === appendId) {
      targetFound = true;
      if ((row.member_generation ?? null) !== (generation ?? null)) return "revision_changed";
    }
  }
  return targetFound ? "ok" : "revision_changed";
}

function throwForFactSendCheck(result: Exclude<FactSendCheckResult, "ok">): never {
  if (result === "lease_lost") throw new TaskLeaseLost();
  if (result === "suspended") throw new TaskYield();
  if (result === "expired") throw new SourceError("input_required", "Input expired", 409, false);
  throw new SourceError("input_revision_changed", "Input revision changed", 409, true);
}

async function persistBindFailed(
  port: BackgroundTaskPort,
  taskId: string,
  owner: BackgroundOwner,
  state: Json | null,
  turn: BackgroundTurnState,
  responseId: string,
) {
  await port.persistBindFailedAtomic?.(taskId, owner, state, turn, responseId).catch(() => null);
}

function classifyFactSyncError(error: unknown): { code: string; retryable: boolean; manual?: boolean } {
  if (isProviderQuotaError(error)) {
    return { code: "fact_provider_quota_exhausted", retryable: true, manual: true };
  }
  if (error instanceof SourceError) {
    return { code: error.code, retryable: error.retryable };
  }
  if (error instanceof OpenAI.APIError) {
    if (error.status === 413 || error.code === "context_length_exceeded") {
      return { code: "fact_model_input_rejected", retryable: false };
    }
    if ([400, 401, 403, 404, 422].includes(error.status ?? 0)) {
      return { code: "model_configuration_rejected", retryable: true };
    }
    return { code: "fact_model_unavailable", retryable: true };
  }
  return { code: "fact_model_unavailable", retryable: false, manual: true };
}

async function prepareAndCommitFactAppend(params: {
  runtime: Runtime;
  port: BackgroundTaskPort;
  client: OpenAI;
  task: BackgroundTaskSnapshot;
  owner: BackgroundOwner;
  config: ModelConfig;
  appendId: string;
  inputRevision: string;
  generation: string | null;
  extracted: ExtractedFact[];
  priorEmbedding?: { key: string; vectors: number[][] };
  preparedVectors?: (number[] | null)[];
  attemptTrace: BackgroundAttemptTrace;
}) {
  const { runtime, port, client, task, owner, config, appendId, inputRevision, generation, extracted, attemptTrace } = params;
  const scope = { userId: task.userId, projectId: task.projectId };
  let vectors: (number[] | null)[] = params.preparedVectors ?? extracted.map(() => null);
  if (!params.preparedVectors && extracted.length && config.enable_event_embedding) {
    const key = JSON.stringify([config.embedding_provider, config.embedding_model, config.embedding_dim]);
    const prior = params.priorEmbedding?.key === key && params.priorEmbedding.vectors.length <= extracted.length
      ? params.priorEmbedding.vectors
      : [];
    const generated = [...prior];
    while (generated.length < extracted.length) {
      const checkSend = async () => {
        const status = await assertFactFlushSendAllowed(
          runtime.db,
          task.id,
          owner,
          appendId,
          inputRevision,
          generation,
        );
        if (status !== "ok") throwForFactSendCheck(status);
        return true;
      };
      const batch = extracted.slice(generated.length, generated.length + config.embedding_batch_size);
      const batchVectors = await embeddings(
        { ...runtime, operationId: appendId, checkModelRequest: checkSend },
        scope.projectId,
        batch.map((f) => renderSearchFact(f.content, f.fact_time)),
        "document",
        scope.userId,
        config,
      );
      generated.push(...batchVectors);
      await saveFactAppendField(
        runtime.db,
        task.id,
        owner,
        scope,
        appendId,
        inputRevision,
        generation,
        "fact_review_candidate",
        { facts: extracted, embedding: { key, vectors: generated } },
      );
    }
    vectors = generated;
  }
  if (!params.preparedVectors) {
    await saveFactAppendField(
      runtime.db,
      task.id,
      owner,
      scope,
      appendId,
      inputRevision,
      generation,
      "fact_prepared",
      { facts: extracted, vectors },
    );
  }

  // Check if all appends in this flush are now prepared for commit.
  const loaded = await loadFactFlushState(runtime.db, task.id);
  if (!loaded) return;
  const failures = loaded.appends.filter((a) => a.status === "failed" || a.expired);
  if (failures.length) {
    const expired = failures.some((a) => a.expired);
    const retryable = !expired && failures[0].error?.retryable === true;
    const failed = await port.fail(
      task.id,
      owner,
      {
        code: expired ? "input_required" : (failures[0].error?.code ?? "fact_flush_failed"),
        retryable,
        manual: true,
      },
      expired
        ? { clearExecutionState: true, known: { type: task.type, executionState: task.executionState } }
        : { known: { type: task.type, executionState: task.executionState } },
    );
    recordFailOutcome(attemptTrace, failed);
    return;
  }
  const waiting = loaded.appends.filter((a) => !a.ready);
  if (waiting.length) {
    // Immediately advance to the next append in the same flush.
    const next = waiting[0];
    const nextTurn = createInitialFactTurn({
      config,
      appendId: next.id,
      inputRevision: next.input_revision,
      appendGeneration: next.generation,
    });
    const saved = await port.saveCheckpoint(
      task.id,
      owner,
      task.executionState,
      preserveHandledWebhookIds(task.executionState, { backgroundTurn: nextTurn }),
    );
    if (!saved) {
      attemptTrace.outcome = "lease_lost";
      return;
    }
    await submitFactTurnForOwner({
      runtime,
      port,
      client,
      task: saved,
      owner,
      turn: nextTurn,
      config,
      append: next,
      attemptTrace,
    });
    return;
  }

  const budget = backgroundBudget(task.leaseExpiresAt, runtime.signal);
  await commitFactFlush(
    runtime,
    scope,
    task.id,
    owner,
    budget,
    loaded.appends.map((a) => ({
      id: a.id,
      blob_id: a.blob_id,
      prepared: a.prepared!,
      maintenance_effort: a.maintenance_effort as never,
    })),
    (factCount) => emitFactCommitted(attemptTrace, loaded.flush.input_revision, factCount),
  );
}

async function submitFactTurnForOwner(params: {
  runtime: Runtime;
  port: BackgroundTaskPort;
  client: OpenAI;
  task: BackgroundTaskSnapshot;
  owner: BackgroundOwner;
  turn: BackgroundTurnState;
  config: ModelConfig;
  append?: FactAppendRow;
  toolOutputs?: Array<{ name: string; output: unknown }>;
  attemptTrace: BackgroundAttemptTrace;
}) {
  const { runtime, port, client, task, owner, config, attemptTrace } = params;
  let turn = params.turn;
  const loaded = params.append
    ? null
    : await loadFactFlushState(runtime.db, task.id, turn.appendId);
  const append =
    params.append ??
    loaded?.appends.find((a) => a.id === turn.appendId) ??
    loaded?.appends.find((a) => !a.ready);
  if (!append) return;

  if (append.expired) {
    const failed = await port.fail(
      task.id,
      owner,
      { code: "input_required", retryable: false },
      { known: { type: task.type, executionState: task.executionState } },
    );
    recordFailOutcome(attemptTrace, failed);
    return;
  }

  const messages = append.messages ?? [];
  if (!messages.some((m) => m.role === "user")) {
    await prepareAndCommitFactAppend({
      runtime,
      port,
      client,
      task,
      owner,
      config,
      appendId: append.id,
      inputRevision: append.input_revision,
      generation: append.generation,
      extracted: [],
      attemptTrace,
    });
    return;
  }

  const draft =
    append.draft?.input_revision === append.input_revision
      ? append.draft.draft
      : null;
  let state = task.executionState;

  while (true) {
    const sendAllowed = await assertFactFlushSendAllowed(
      runtime.db,
      task.id,
      owner,
      append.id,
      append.input_revision,
      append.generation,
    );
    if (sendAllowed === "lease_lost" || sendAllowed === "suspended") {
      attemptTrace.outcome = sendAllowed === "lease_lost" ? "lease_lost" : "stopped";
      return;
    }
    if (sendAllowed !== "ok") {
      const failed = await port.fail(
        task.id,
        owner,
        sendAllowed === "revision_changed"
          ? { code: "input_revision_changed", retryable: true }
          : { code: "input_required", retryable: false },
        { clearExecutionState: true, known: { type: task.type, executionState: state } },
      );
      recordFailOutcome(attemptTrace, failed);
      return;
    }

    const outcome = await submitBackgroundTurn({
      port,
      client,
      taskId: task.id,
      owner,
      executionState: state,
      extractUsage: errorUsage,
      onSyncErrorUsage: async (error, activeTurn) => {
        const usage = errorUsage(error);
        if (!usage) return;
        await recordUsageOnce(
          { ...runtime, operationId: append.id },
          task.projectId,
          `openai_sync_error:${activeTurn.correlationId}`,
          usage,
          "fact_extraction",
          {
            model: activeTurn.requestedModel,
            service_tier: activeTurn.requestedServiceTier,
            userId: task.userId,
            requestedModel: activeTurn.requestedModel,
          },
        );
      },
      buildRequest: (activeTurn) =>
        buildFactBackgroundRequest({
          runtime,
          config,
          turn: activeTurn,
          messages,
          draft,
          priorToolOutputs: params.toolOutputs,
        }),
    });
    if (outcome.kind === "sync_usage_unrecorded") {
      attemptTrace.outcome = "manual";
      return;
    }
    if (outcome.kind === "bind_failed") {
      await persistBindFailed(port, task.id, owner, state, outcome.turn, outcome.responseId);
      attemptTrace.outcome = "manual";
      return;
    }
    if (outcome.kind === "sync_fallback_needed") {
      turn = createInitialFactTurn({
        config,
        appendId: append.id,
        inputRevision: append.input_revision,
        appendGeneration: append.generation,
        tier: "default",
        requestNumber: turn.requestNumber,
        attempt: turn.attempt + 1,
        flexFallbackUsed: true,
      });
      const nextState = withTurnState(state, turn);
      const saved = await port.saveCheckpoint(
        task.id,
        owner,
        withTurnState(state, outcome.turn),
        nextState,
      );
      if (!saved) {
        attemptTrace.outcome = "lease_lost";
        return;
      }
      state = saved.executionState;
      continue;
    }
    if (outcome.kind === "sync_failed") {
      const classified = classifyFactSyncError(outcome.error);
      const failed = await port.fail(task.id, owner, classified, { known: { type: task.type, executionState: state } });
      recordFailOutcome(attemptTrace, failed);
      return;
    }
    attemptTrace.outcome = outcome.kind === "submitted" ? "awaiting_response" : "unconfirmed";
    return;
  }
}

async function digestJson(value: unknown): Promise<string> {
  const result = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(value)),
  );
  return Array.from(new Uint8Array(result), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function prepareMaintenanceContextForBackground(
  runtime: Runtime,
  task: BackgroundTaskSnapshot,
  owner: BackgroundOwner,
  options?: { requireFreshOnStaleCheckpoint?: boolean },
) {
  const scope = { userId: task.userId, projectId: task.projectId };
  const { rows: [op] } = await runtime.db.query<{
    blob_ids: string[];
    version: string;
  }>(
    `SELECT o.request->'blob_ids' AS blob_ids, COALESCE(s.version,0)::text AS version
       FROM memoia.memory_operations o
       LEFT JOIN memoia.memory_user_states s ON s.user_id=o.user_id AND s.project_id=o.project_id
      WHERE o.id=$1 AND o.user_id=$2 AND o.project_id=$3 AND o.kind='flush'`,
    [task.id, scope.userId, scope.projectId],
  );
  if (!op) return null;

  const batches = await runtime.db.query(
    `SELECT fact_changes, fact_completed_at, id FROM memoia.memory_blobs
       WHERE user_id=$1 AND project_id=$2 AND flush_operation_id=$3 AND external_id IS NULL
     UNION ALL SELECT COALESCE(request->'legacy_changes','[]'::jsonb), NULL, id
       FROM memoia.memory_operations WHERE user_id=$1 AND project_id=$2 AND id=$3
     ORDER BY fact_completed_at NULLS LAST, id`,
    [scope.userId, scope.projectId, task.id],
  );
  const changes: Change[] = batches.rows.flatMap((b) => b.fact_changes);
  const claim: Claim = {
    ...scope,
    id: task.id,
    owner: owner.leaseId,
    blobIds: op.blob_ids ?? [],
    changes,
    initialVersion: op.version,
    ...(task.bizParams ? { task: { bizParams: task.bizParams } as never } : {}),
  };
  const budget = backgroundBudget(task.leaseExpiresAt, runtime.signal);
  const sliceRuntime: Runtime = {
    ...runtime,
    operationId: task.id,
    startModelRequest: startLeasedRequest(task.id, owner, (tx) => context.checkModelInput(tx)),
  };
  const makeContext = async () => {
    const ctx = new MaintenanceContext(
      sliceRuntime,
      claim,
      () => budget.assertActive(),
      () => budget.assertActive(),
      runtime.signal,
      () => budget.assertActive(),
      owner,
    );
    await ctx.prepare();
    return ctx;
  };
  let context = await makeContext();
  const prompt = await maintenancePromptHash();
  const identity = await digestJson({
    version: MAINTENANCE_CHECKPOINT_VERSION,
    inputProtocolVersion: 4,
    prompt,
    config: context.config,
    effortOverride: context.effortOverride ?? null,
    provider: {
      modelBaseUrl: runtime.env.OPENAI_BASE_URL ?? null,
      embeddingBaseUrl: runtime.env.EMBEDDING_BASE_URL ?? null,
      configuration: runtime.env.MEMOIA_CONFIG ?? null,
    },
    blobIds: claim.blobIds,
    changes: claim.changes,
  });

  const savedMaint = task.executionState?.maintenance as
    | {
        identity?: string;
        phase?: "active" | "agent_completed";
        refs?: Record<Collection, string[]>;
        state?: unknown;
        firstBatchInput?: Record<string, unknown>;
        toolOutputs?: Array<{ call_id: string; output: string }>;
        previousResponseId?: string;
      }
    | undefined;

  let refs = new References();
  let toolOutputs: Array<{ call_id: string; output: string }> | undefined;
  let firstBatchInput: Record<string, unknown> | undefined;
  let restored = false;
  let agentCompleted = false;
  let checkpointInvalidated = false;

  if (savedMaint && savedMaint.identity !== identity) {
    checkpointInvalidated = true;
  } else if (savedMaint?.identity === identity && savedMaint.refs && savedMaint.state) {
    try {
      const requiredBefore = {
        profiles: new Set(context.required.profiles),
        events: new Set(context.required.events),
      };
      const isPublishing = savedMaint.phase === "agent_completed";
      context.restore(savedMaint.state);
      const valid = await context.validateRestored(requiredBefore, isPublishing);
      if (valid) {
        refs = References.restore(savedMaint.refs);
        toolOutputs = savedMaint.toolOutputs;
        firstBatchInput = savedMaint.firstBatchInput;
        agentCompleted = isPublishing;
        restored = true;
      } else {
        checkpointInvalidated = true;
      }
    } catch {
      checkpointInvalidated = true;
      restored = false;
    }
  }

  if (!restored && checkpointInvalidated) {
    if (options?.requireFreshOnStaleCheckpoint) {
      return {
        kind: "stale_checkpoint" as const,
        config: context.config,
      };
    }
    // Never reuse a MaintenanceContext mutated by a failed restore attempt.
    context = await makeContext();
  }

  if (!restored) {
    const timezone = context.config.use_timezone ?? "UTC";
    const reference_time = {
      current_date: new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date()),
      time_zone: timezone,
      time_zone_source: "service_default",
    };
    const first = refs.changes(await context.readChanges());
    firstBatchInput = {
      reference_time,
      change_count: claim.changes.length,
      ...first,
    };
  }

  return { kind: "ready" as const, context, refs, identity, firstBatchInput, toolOutputs, restored, agentCompleted, checkpointInvalidated };
}

async function submitMaintenanceTurnForOwner(params: {
  runtime: Runtime;
  port: BackgroundTaskPort;
  client: OpenAI;
  task: BackgroundTaskSnapshot;
  owner: BackgroundOwner;
  turn: BackgroundTurnState;
  prepared: Extract<NonNullable<Awaited<ReturnType<typeof prepareMaintenanceContextForBackground>>>, { kind: "ready" }>;
  attemptTrace: BackgroundAttemptTrace;
}) {
  const { runtime, port, client, task, owner, prepared, attemptTrace } = params;
  let turn = params.turn;
  let state = task.executionState;
  let activePrepared = prepared;
  let rebuiltOnce = false;

  while (true) {
    const inputValid = await publishBackgroundTaskResult(runtime.db, task.id, owner, (tx) =>
      activePrepared.context.checkModelInput(tx),
    );
    if (!inputValid) {
      throw new SourceError("maintenance_read_conflict", "Related memory changed", 409, true);
    }
    const outcome = await submitBackgroundTurn({
      port,
      client,
      taskId: task.id,
      owner,
      executionState: state,
      extractUsage: errorUsage,
      onSyncErrorUsage: async (error, activeTurn) => {
        const usage = errorUsage(error);
        if (!usage) return;
        await recordUsageOnce(
          { ...runtime, operationId: task.id },
          task.projectId,
          `openai_sync_error:${activeTurn.correlationId}`,
          usage,
          "agent_loop",
          {
            model: activeTurn.requestedModel,
            service_tier: activeTurn.requestedServiceTier,
            userId: task.userId,
            requestedModel: activeTurn.requestedModel,
          },
        );
      },
      buildRequest: (activeTurn) =>
        buildMaintenanceBackgroundRequest({
          runtime,
          config: activePrepared.context.config,
          turn: activeTurn,
          effortOverride: activePrepared.context.effortOverride,
          firstBatchInput: activePrepared.firstBatchInput,
          toolOutputs: activePrepared.toolOutputs,
        }),
    });
    if (outcome.kind === "sync_usage_unrecorded") {
      attemptTrace.outcome = "manual";
      return;
    }
    if (outcome.kind === "bind_failed") {
      await persistBindFailed(port, task.id, owner, state, outcome.turn, outcome.responseId);
      attemptTrace.outcome = "manual";
      return;
    }
    if (outcome.kind === "sync_fallback_needed") {
      turn = createInitialMaintenanceTurn({
        config: activePrepared.context.config,
        previousResponseId: turn.previousResponseId,
        tier: "default",
        requestNumber: turn.requestNumber,
        attempt: turn.attempt + 1,
        flexFallbackUsed: true,
      });
      const nextState = withTurnState(state, turn);
      const saved = await port.saveCheckpoint(
        task.id,
        owner,
        withTurnState(state, outcome.turn),
        nextState,
      );
      if (!saved) {
        attemptTrace.outcome = "lease_lost";
        return;
      }
      state = saved.executionState;
      continue;
    }
    if (outcome.kind === "sync_failed") {
      if (
        !rebuiltOnce &&
        turn.previousResponseId &&
        outcome.error instanceof OpenAI.APIError &&
        [400, 404].includes(outcome.error.status ?? 0) &&
        outcome.error.code === "previous_response_not_found"
      ) {
        rebuiltOnce = true;
        const rebuilt = await prepareMaintenanceContextForBackground(
          runtime,
          { ...task, executionState: null },
          owner,
        );
        if (!rebuilt || rebuilt.kind !== "ready") return;
        const freshTurn = createInitialMaintenanceTurn({ config: rebuilt.context.config });
        const saved = await port.saveCheckpoint(
          task.id,
          owner,
          withTurnState(state, outcome.turn),
          preserveHandledWebhookIds(state, {
            backgroundTurn: freshTurn,
            maintenance: {
              identity: rebuilt.identity,
              refs: rebuilt.refs.snapshot(),
              state: rebuilt.context.snapshot(),
              ...(rebuilt.firstBatchInput ? { firstBatchInput: rebuilt.firstBatchInput } : {}),
            },
          }),
        );
        if (!saved) {
          attemptTrace.outcome = "lease_lost";
          return;
        }
        state = saved.executionState;
        turn = freshTurn;
        activePrepared = rebuilt;
        continue;
      }
      if (isProviderQuotaError(outcome.error)) {
        const failed = await port.fail(
          task.id,
          owner,
          {
            code: "provider_quota_exhausted",
            retryable: true,
            manual: true,
          },
          { known: { type: task.type, executionState: state } },
        );
        recordFailOutcome(attemptTrace, failed);
        return;
      }
      const code =
        outcome.error instanceof SourceError
          ? outcome.error.code
          : "model_unavailable";
      const retryable =
        outcome.error instanceof OpenAI.APIError &&
        [400, 401, 403, 404, 422].includes(outcome.error.status ?? 0);
      const failed = await port.fail(
        task.id,
        owner,
        { code, retryable, manual: !retryable },
        { known: { type: task.type, executionState: state } },
      );
      recordFailOutcome(attemptTrace, failed);
      return;
    }
    attemptTrace.outcome = outcome.kind === "submitted" ? "awaiting_response" : "unconfirmed";
    return;
  }
}

async function executePreparedOwner(
  baseRuntime: Runtime,
  port: BackgroundTaskPort,
  client: OpenAI,
  task: BackgroundTaskSnapshot,
  owner: BackgroundOwner,
  turn: BackgroundTurnState,
  attemptTrace: BackgroundAttemptTrace,
  prefetchedFact?: {
    loaded: NonNullable<Awaited<ReturnType<typeof loadFactFlushState>>>;
    config: ModelConfig;
    append: FactAppendRow;
  },
) {
  const runtime = withUsageTag(baseRuntime, task.bizParams?.usage_tag);
  if (task.type === "fact_flush") {
    const loaded = prefetchedFact?.loaded ?? (await loadFactFlushState(runtime.db, task.id));
    await restoreFactAttemptTrace(
      runtime,
      task,
      attemptTrace,
      loaded
        ? {
            revision: loaded.flush.input_revision,
            appendIds: loaded.flush.append_operation_ids,
          }
        : undefined,
    );
    return withAppTrace(attemptTrace.appTrace, async () => {
      if (loaded?.appends.some((a) => a.expired)) {
        const failed = await port.fail(
          task.id,
          owner,
          { code: "input_required", retryable: false },
          { clearExecutionState: true, known: { type: task.type, executionState: task.executionState } },
        );
        recordFailOutcome(attemptTrace, failed);
        return;
      }
      const allReady =
        Boolean(loaded?.appends.length) &&
        loaded!.appends.every((a) => a.ready && a.prepared && a.status === "processing");
      if (loaded && allReady) {
        const budget = backgroundBudget(task.leaseExpiresAt, runtime.signal);
        await commitFactFlush(
          runtime,
          { userId: task.userId, projectId: task.projectId },
          task.id,
          owner,
          budget,
          loaded.appends.map((a) => ({
            id: a.id,
            blob_id: a.blob_id,
            prepared: a.prepared!,
            maintenance_effort: a.maintenance_effort as never,
          })),
          (factCount) => emitFactCommitted(attemptTrace, loaded.flush.input_revision, factCount),
        );
        return;
      }
      const config = prefetchedFact?.config ?? (await getConfig(runtime, task.projectId));
      const targetAppend =
        prefetchedFact?.append ?? loaded?.appends.find((a) => a.id === turn.appendId);
      if (targetAppend && targetAppend.reviewed?.input_revision === targetAppend.input_revision) {
        await prepareAndCommitFactAppend({
          runtime,
          port,
          client,
          task,
          owner,
          config,
          appendId: targetAppend.id,
          inputRevision: targetAppend.input_revision,
          generation: targetAppend.generation,
          extracted: targetAppend.reviewed.facts,
          priorEmbedding: targetAppend.reviewed.embedding,
          attemptTrace,
        });
        return;
      }
      const savedOutputs = task.executionState?.factToolOutputs as
        | Array<{ name: string; output: unknown }>
        | undefined;
      await submitFactTurnForOwner({
        runtime,
        port,
        client,
        task,
        owner,
        turn,
        config,
        ...(targetAppend ? { append: targetAppend } : {}),
        toolOutputs: savedOutputs,
        attemptTrace,
      });
    });
  }

  const prepared = await prepareMaintenanceContextForBackground(runtime, task, owner);
  if (!prepared || prepared.kind !== "ready") {
    emitDegradedRestored(attemptTrace, prepared?.kind === "stale_checkpoint" ? "input_changed" : "missing_source");
    return;
  }
  await restoreMaintenanceAttemptTrace(runtime, task, attemptTrace, prepared.context.claim.changes);
  return withAppTrace(attemptTrace.appTrace, async () => {
    if (prepared.agentCompleted) {
      await prepared.context.commit(true);
      emitMaintenanceCommitted(attemptTrace, prepared.context.publicationStatus());
      return;
    }
    if (!prepared.context.claim.changes.some((c) => c.kind !== "noop")) {
      await prepared.context.commit(false);
      emitMaintenanceCommitted(attemptTrace, prepared.context.publicationStatus());
      return;
    }
    let currentTask = task;
    let activeTurn = turn;
    if (!prepared.restored) {
      if (prepared.checkpointInvalidated || activeTurn.previousResponseId) {
        activeTurn = createInitialMaintenanceTurn({ config: prepared.context.config });
      }
      const saved = await port.saveCheckpoint(task.id, owner, task.executionState, {
        ...withTurnState(task.executionState, activeTurn),
        maintenance: {
          identity: prepared.identity,
          refs: prepared.refs.snapshot(),
          state: prepared.context.snapshot(),
          ...(prepared.firstBatchInput ? { firstBatchInput: prepared.firstBatchInput } : {}),
        },
      });
      if (!saved) {
        attemptTrace.outcome = "lease_lost";
        return;
      }
      currentTask = saved;
    }
    await submitMaintenanceTurnForOwner({
      runtime,
      port,
      client,
      task: currentTask,
      owner,
      turn: activeTurn,
      prepared,
      attemptTrace,
    });
  });
}

async function handleTerminal(
  baseRuntime: Runtime,
  port: BackgroundTaskPort,
  client: OpenAI,
  ctx: {
    task: BackgroundTaskSnapshot;
    owner: BackgroundOwner;
    turn: BackgroundTurnState;
    response: OpenAI.Responses.Response;
    attempt?: BackgroundAttemptHandle;
  },
  trigger: BackgroundAttemptTrigger,
) {
  const { task, owner, turn, response, attempt } = ctx;
  const runtime = withUsageTag(baseRuntime, task.bizParams?.usage_tag);
  const scope = { userId: task.userId, projectId: task.projectId };
  const attemptTrace = resolveAttemptTrace(task, owner, trigger, attempt);

  try {
    await handleTerminalInner(runtime, port, client, scope, task, owner, turn, response, attemptTrace);
    emitAttemptFinished(attemptTrace);
  } catch (error) {
    emitAttemptStopped(attemptTrace, error);
    throw error;
  }
}

async function handleTerminalInner(
  runtime: Runtime,
  port: BackgroundTaskPort,
  client: OpenAI,
  scope: { userId: string; projectId: string },
  task: BackgroundTaskSnapshot,
  owner: BackgroundOwner,
  turn: BackgroundTurnState,
  response: OpenAI.Responses.Response,
  attemptTrace: BackgroundAttemptTrace,
) {
  if (task.type === "fact_flush") {
    if (task.executionState?.inputExpired === true) {
      await restoreFactAttemptTrace(runtime, task, attemptTrace);
      await cancelResponseBestEffort(client, response.id);
      const failed = await port.fail(
        task.id,
        owner,
        { code: "input_required", retryable: false },
        { clearExecutionState: true, known: { type: task.type, executionState: task.executionState } },
      );
      recordFailOutcome(attemptTrace, failed);
      return;
    }
    const loaded = await loadFactFlushState(runtime.db, task.id, turn.appendId);
    await restoreFactAttemptTrace(
      runtime,
      task,
      attemptTrace,
      loaded
        ? {
            revision: loaded.flush.input_revision,
            appendIds: loaded.flush.append_operation_ids,
          }
        : undefined,
    );
    const append = loaded?.appends.find((a) => a.id === turn.appendId);
    if (!loaded || !append) {
      const failed = await port.fail(task.id, owner, { code: "fact_flush_manifest_mismatch", retryable: false }, { known: { type: task.type, executionState: task.executionState } });
      recordFailOutcome(attemptTrace, failed);
      return;
    }
    const config = await getConfig(runtime, scope.projectId);
    const currentDraft =
      append.draft?.input_revision === append.input_revision ? append.draft.draft : null;
    const prevEvidenceIds =
      append.draft?.input_revision === append.input_revision ? append.draft.evidenceIds : [];
    const evidenceMessages = prevEvidenceIds.length
      ? (
          await runtime.db.query<{ message: SourceMessage }>(
            `${pendingInputsSql()} SELECT message FROM inputs WHERE message_id=ANY($2::text[])`,
            [task.id, prevEvidenceIds],
          )
        ).rows.map((r) => r.message)
      : [];

    const result = await handleFactTerminalResponse({
      runtime: { ...runtime, operationId: append.id },
      scope,
      config,
      turn,
      response,
      currentRevision: append.input_revision,
      currentAppendGeneration: append.generation,
      messages: append.messages ?? [],
      evidenceMessages,
      draft: currentDraft,
      saveDraft: (nextDraft, evidenceIds) =>
        saveFactAppendField(
          runtime.db,
          task.id,
          owner,
          scope,
          append.id,
          append.input_revision,
          append.generation,
          "fact_draft",
          { draft: nextDraft, evidenceIds },
        ),
      searchMessages: async ({ ids, query, offset }) => {
        const { rows: [page] } = await runtime.db.query<{ messages: SourceMessage[] }>(
          `SELECT ARRAY(${pendingInputsSql()} SELECT message FROM inputs
             WHERE ($2::text[] IS NULL OR message_id=ANY($2))
               AND ($3::text IS NULL OR strpos(lower(message->>'content'),lower($3))>0
                    OR strpos(lower(message->>'visual_description'),lower($3))>0)
             ORDER BY created_at, append_id, position LIMIT 11 OFFSET $4) AS messages`,
          [task.id, ids, query, offset],
        );
        const list = page?.messages ?? [];
        return {
          messages: list.slice(0, 10),
          next_offset: list.length === 11 ? offset + 10 : null,
        };
      },
    });

    if (result.kind === "stale_input") {
      const hasActive = loaded.appends.some((a) => !a.expired && a.status === "processing");
      if (hasActive) {
        const failed = await port.fail(
          task.id,
          owner,
          { code: "input_revision_changed", retryable: true },
          { clearExecutionState: true },
        );
        recordFailOutcome(attemptTrace, failed);
      } else {
        await port.cancel(task.id, "input_withdrawn");
        attemptTrace.outcome = "cancelled";
      }
      return;
    }
    if (result.kind === "output_limit") {
      const failed = await port.fail(
        task.id,
        owner,
        { code: "fact_output_limit", retryable: true, manual: true },
        { known: { type: task.type, executionState: task.executionState } },
      );
      recordFailOutcome(attemptTrace, failed);
      return;
    }
    if (result.kind === "failed") {
      const retryable =
        result.code === "invalid_model_output"
          ? result.retryable && task.failureCount + 1 < maintenanceRetryPolicy.limit
          : result.retryable;
      const failed = await port.fail(
        task.id,
        owner,
        { code: result.code, retryable },
        { known: { type: task.type, executionState: task.executionState } },
      );
      recordFailOutcome(attemptTrace, failed);
      return;
    }
    if (result.kind === "fallback_standard") {
      const nextState = withTurnState(task.executionState, result.nextTurn);
      const saved = await port.saveCheckpoint(task.id, owner, task.executionState, nextState);
      if (!saved) {
        attemptTrace.outcome = "lease_lost";
        return;
      }
      const savedToolOutputs = task.executionState?.factToolOutputs as
        | Array<{ name: string; output: unknown }>
        | undefined;
      await withAppTrace(attemptTrace.appTrace, () => submitFactTurnForOwner({
        runtime,
        port,
        client,
        task: saved,
        owner,
        turn: result.nextTurn,
        config,
        append,
        toolOutputs: savedToolOutputs,
        attemptTrace,
      }));
      return;
    }
    if (result.kind === "continue") {
      // Persist read_messages evidence IDs even when stage_facts was not invoked this turn.
      if (result.evidenceIds.length) {
        await saveFactAppendField(
          runtime.db,
          task.id,
          owner,
          scope,
          append.id,
          append.input_revision,
          append.generation,
          "fact_draft",
          {
            draft: result.draft ?? currentDraft ?? { messages: [] },
            evidenceIds: result.evidenceIds,
          },
        );
      }
      const nextState: Json = {
        ...withTurnState(task.executionState, result.nextTurn),
        factToolOutputs: result.toolOutputs,
      };
      const saved = await port.saveCheckpoint(task.id, owner, task.executionState, nextState);
      if (!saved) {
        attemptTrace.outcome = "lease_lost";
        return;
      }
      await withAppTrace(attemptTrace.appTrace, () => submitFactTurnForOwner({
        runtime,
        port,
        client,
        task: saved,
        owner,
        turn: result.nextTurn,
        config,
        append: {
          ...append,
          draft: result.draft
            ? { input_revision: append.input_revision, draft: result.draft, evidenceIds: result.evidenceIds }
            : append.draft,
        },
        toolOutputs: result.toolOutputs,
        attemptTrace,
      }));
      return;
    }

    // accepted -> reuse already-prepared/reviewed append before regenerating UUIDs and overwriting.
    if (append.ready && append.prepared) {
      await withAppTrace(attemptTrace.appTrace, () => prepareAndCommitFactAppend({
        runtime,
        port,
        client,
        task,
        owner,
        config,
        appendId: append.id,
        inputRevision: append.input_revision,
        generation: append.generation,
        extracted: append.prepared!.facts,
        preparedVectors: append.prepared!.vectors,
        attemptTrace,
      }));
      return;
    }
    if (append.reviewed?.input_revision === append.input_revision) {
      await withAppTrace(attemptTrace.appTrace, () => prepareAndCommitFactAppend({
        runtime,
        port,
        client,
        task,
        owner,
        config,
        appendId: append.id,
        inputRevision: append.input_revision,
        generation: append.generation,
        extracted: append.reviewed!.facts,
        priorEmbedding: append.reviewed!.embedding,
        attemptTrace,
      }));
      return;
    }
    // accepted -> validate with DB evidence, persist review candidate, embed, commit!
    const allIds = [...new Set(result.facts.flatMap((f) => f.support_groups.flat()))];
    const evidence = allIds.length
      ? (
          await runtime.db.query<{ message: SourceMessage }>(
            `${pendingInputsSql()} SELECT message FROM inputs WHERE message_id=ANY($2::text[])`,
            [task.id, allIds],
          )
        ).rows.map((r) => r.message)
      : [];
    const extracted = validateFacts({ facts: result.facts }, evidence).map((f) => ({
      ...f,
      id: crypto.randomUUID(),
      occurred_at: evidenceTime(f.support_groups, evidence),
    }));
    await saveFactAppendField(
      runtime.db,
      task.id,
      owner,
      scope,
      append.id,
      append.input_revision,
      append.generation,
      "fact_review_candidate",
      { facts: extracted },
    );
    await withAppTrace(attemptTrace.appTrace, () => prepareAndCommitFactAppend({
      runtime,
      port,
      client,
      task,
      owner,
      config,
      appendId: append.id,
      inputRevision: append.input_revision,
      generation: append.generation,
      extracted,
      attemptTrace,
    }));
    return;
  }

  // Shared Profile + Event maintenance (`maintenance_flush`).
  const prepared = await prepareMaintenanceContextForBackground(runtime, task, owner, {
    requireFreshOnStaleCheckpoint: true,
  });
  if (!prepared) {
    emitDegradedRestored(attemptTrace, "missing_source");
    return;
  }
  if (prepared.kind === "stale_checkpoint") {
    emitDegradedRestored(attemptTrace, "input_changed");
    // Preserve already-incurred usage once (deterministic eventId) before settling the conflict.
    await recordUsageOnce(
      { ...runtime, operationId: task.id },
      task.projectId,
      `openai_response:${response.id}`,
      response.usage,
      "agent_loop",
      {
        model: response.model,
        service_tier: response.service_tier,
        userId: task.userId,
        requestedModel: turn.requestedModel,
      },
    );
    throw new SourceError("maintenance_read_conflict", "Related memory changed", 409, true);
  }
  await restoreMaintenanceAttemptTrace(runtime, task, attemptTrace, prepared.context.claim.changes);
  if (prepared.agentCompleted) {
    await withAppTrace(attemptTrace.appTrace, () => prepared.context.commit(true));
    emitMaintenanceCommitted(attemptTrace, prepared.context.publicationStatus());
    return;
  }
  const result = await withAppTrace(attemptTrace.appTrace, () => handleMaintenanceTerminalResponse({
    runtime: { ...runtime, operationId: task.id },
    context: prepared.context,
    refs: prepared.refs,
    turn,
    response,
  }));

  if (result.kind === "failed") {
    const failed = await port.fail(
      task.id,
      owner,
      { code: result.code, retryable: result.retryable },
      { known: { type: task.type, executionState: task.executionState } },
    );
    recordFailOutcome(attemptTrace, failed);
    return;
  }
  if (result.kind === "fallback_standard") {
    const nextState = withTurnState(task.executionState, result.nextTurn);
    const saved = await port.saveCheckpoint(task.id, owner, task.executionState, nextState);
    if (!saved) {
      attemptTrace.outcome = "lease_lost";
      return;
    }
    await withAppTrace(attemptTrace.appTrace, () => submitMaintenanceTurnForOwner({ runtime, port, client, task: saved, owner, turn: result.nextTurn, prepared, attemptTrace }));
    return;
  }
  if (result.kind === "rebuild_chain") {
    const freshTurn = createInitialMaintenanceTurn({ config: prepared.context.config });
    const rebuilt = await prepareMaintenanceContextForBackground(runtime, { ...task, executionState: null }, owner);
    if (!rebuilt || rebuilt.kind !== "ready") return;
    const saved = await port.saveCheckpoint(
      task.id,
      owner,
      task.executionState,
      preserveHandledWebhookIds(task.executionState, {
        backgroundTurn: freshTurn,
        maintenance: {
          identity: rebuilt.identity,
          refs: rebuilt.refs.snapshot(),
          state: rebuilt.context.snapshot(),
          ...(rebuilt.firstBatchInput ? { firstBatchInput: rebuilt.firstBatchInput } : {}),
        },
      }),
    );
    if (!saved) {
      attemptTrace.outcome = "lease_lost";
      return;
    }
    await withAppTrace(attemptTrace.appTrace, () => submitMaintenanceTurnForOwner({ runtime, port, client, task: saved, owner, turn: freshTurn, prepared: rebuilt, attemptTrace }));
    return;
  }
  if (result.kind === "continue") {
    const nextState: Json = {
      ...withTurnState(task.executionState, result.nextTurn),
      maintenance: {
        identity: prepared.identity,
        refs: result.refs,
        state: result.state,
        toolOutputs: result.toolOutputs,
        previousResponseId: result.parentId,
        ...(prepared.firstBatchInput ? { firstBatchInput: prepared.firstBatchInput } : {}),
      },
    };
    const saved = await runtime.db.transaction(async (tx) => {
      const parent = await tx.query(
        "SELECT 1 FROM memoia.users WHERE id=$1 AND project_id=$2 FOR KEY SHARE",
        [scope.userId, scope.projectId],
      );
      if (!parent.rowCount) throw new TaskLeaseLost();
      let { rows: [current] } = await tx.query(
        "SELECT version FROM memoia.memory_user_states WHERE user_id=$1 AND project_id=$2 FOR SHARE",
        [scope.userId, scope.projectId],
      );
      if (!current) {
        const initialized = await tx.query(
          `INSERT INTO memoia.memory_user_states AS state(user_id,project_id,version)
           VALUES ($1,$2,0) ON CONFLICT (user_id,project_id)
           DO UPDATE SET version=state.version RETURNING version`,
          [scope.userId, scope.projectId],
        );
        current = initialized.rows[0];
      }
      if (!(await prepared.context.checkModelInput(tx, current.version))) {
        throw new SourceError("maintenance_read_conflict", "Related memory changed", 409, true);
      }
      return maintenanceTasks.saveBackgroundCheckpointInTx(
        tx,
        task.id,
        owner,
        task.executionState,
        nextState,
      );
    });
    if (!saved) {
      attemptTrace.outcome = "lease_lost";
      return;
    }
    await withAppTrace(attemptTrace.appTrace, () => submitMaintenanceTurnForOwner({
      runtime,
      port,
      client,
      task: { ...task, executionState: nextState, runAttempts: saved.runAttempts },
      owner,
      turn: result.nextTurn,
      prepared: { ...prepared, firstBatchInput: undefined, toolOutputs: result.toolOutputs, restored: true },
      attemptTrace,
    }));
    return;
  }

  // Persist `agent_completed` before publishing so partial commit failures resume without re-calling OpenAI.
  const preCommit = await port.saveCheckpoint(task.id, owner, task.executionState, {
    ...withTurnState(task.executionState, turn),
    maintenance: {
      identity: prepared.identity,
      phase: "agent_completed",
      refs: prepared.refs.snapshot(),
      state: prepared.context.snapshot(),
    },
  });
  if (!preCommit) {
    attemptTrace.outcome = "lease_lost";
    return;
  }

  // Completed -> publish Profiles/Events with strict Background ownership check and complete task!
  await withAppTrace(attemptTrace.appTrace, () => prepared.context.commit(false));
  emitMaintenanceCommitted(attemptTrace, prepared.context.publicationStatus());
}

async function handleMissing(
  baseRuntime: Runtime,
  port: BackgroundTaskPort,
  client: OpenAI,
  ctx: {
    task: BackgroundTaskSnapshot;
    owner: BackgroundOwner;
    turn: BackgroundTurnState;
    attempt?: BackgroundAttemptHandle;
  },
  trigger: BackgroundAttemptTrigger,
): Promise<"already_completed" | "retry_turn" | "input_expired" | "manual_review"> {
  const { task, owner, turn, attempt } = ctx;
  const runtime = withUsageTag(baseRuntime, task.bizParams?.usage_tag);
  const attemptTrace = resolveAttemptTrace(task, owner, trigger, attempt);
  try {
    const decision = await handleMissingInner(runtime, port, client, task, owner, turn, attemptTrace);
    const callerWillFail = Boolean(attempt) && (decision === "manual_review" || decision === "input_expired");
    if (!callerWillFail) {
      if (!attemptTrace.lostLease && !attemptTrace.committed) {
        attemptTrace.outcome = attemptTrace.outcome === "settled" ? decision : attemptTrace.outcome;
      }
      emitAttemptFinished(attemptTrace);
    }
    return decision;
  } catch (error) {
    emitAttemptStopped(attemptTrace, error);
    throw error;
  }
}

async function handleMissingInner(
  runtime: Runtime,
  port: BackgroundTaskPort,
  client: OpenAI,
  task: BackgroundTaskSnapshot,
  owner: BackgroundOwner,
  turn: BackgroundTurnState,
  attemptTrace: BackgroundAttemptTrace,
): Promise<"already_completed" | "retry_turn" | "input_expired" | "manual_review"> {
  if (task.type === "fact_flush") {
    const loaded = await loadFactFlushState(runtime.db, task.id, turn.appendId);
    await restoreFactAttemptTrace(
      runtime,
      task,
      attemptTrace,
      loaded
        ? {
            revision: loaded.flush.input_revision,
            appendIds: loaded.flush.append_operation_ids,
          }
        : undefined,
    );
    const append = loaded?.appends.find((a) => a.id === turn.appendId);
    if (!loaded || !append) return "manual_review";
    if (append.ready && append.prepared) {
      const config = await getConfig(runtime, task.projectId);
      await withAppTrace(attemptTrace.appTrace, () => prepareAndCommitFactAppend({
        runtime,
        port,
        client,
        task,
        owner,
        config,
        appendId: append.id,
        inputRevision: append.input_revision,
        generation: append.generation,
        extracted: append.prepared!.facts,
        preparedVectors: append.prepared!.vectors,
        attemptTrace,
      }));
      return "already_completed";
    }
    if (append.reviewed?.input_revision === append.input_revision) {
      const config = await getConfig(runtime, task.projectId);
      await withAppTrace(attemptTrace.appTrace, () => prepareAndCommitFactAppend({
        runtime,
        port,
        client,
        task,
        owner,
        config,
        appendId: append.id,
        inputRevision: append.input_revision,
        generation: append.generation,
        extracted: append.reviewed!.facts,
        priorEmbedding: append.reviewed!.embedding,
        attemptTrace,
      }));
      return "already_completed";
    }
    const decision = decideMissingResponseRecovery({
      alreadyPersisted: false,
      policyRetryable: true,
      failureCount: task.failureCount,
      failureLimit: FACT_MISSING_RESPONSE_LIMIT,
      inputExpired: append.expired,
      revisionMatches: turn.inputRevision === append.input_revision,
      safeToReplay: true,
    });
    if (decision === "retry_turn") {
      const failed = await port.fail(
        task.id,
        owner,
        { code: "background_response_expired", retryable: true },
        { clearExecutionState: true },
      );
      recordFailOutcome(attemptTrace, failed);
      return "retry_turn";
    }
    return decision;
  }

  const savedMaint = task.executionState?.maintenance as { phase?: string } | undefined;
  if (savedMaint?.phase === "agent_completed") {
    const prepared = await prepareMaintenanceContextForBackground(runtime, task, owner);
    if (prepared?.kind === "ready" && prepared.agentCompleted) {
      await restoreMaintenanceAttemptTrace(runtime, task, attemptTrace, prepared.context.claim.changes);
      await withAppTrace(attemptTrace.appTrace, () => prepared.context.commit(true));
      emitMaintenanceCommitted(attemptTrace, prepared.context.publicationStatus());
      return "already_completed";
    }
  }

  emitDegradedRestored(attemptTrace, "missing_source");
  return decideMissingResponseRecovery({
    alreadyPersisted: false,
    policyRetryable: true,
    failureCount: task.failureCount,
    failureLimit: maintenanceRetryPolicy.limit,
    inputExpired: false,
    revisionMatches: true,
    safeToReplay: false, // Maintenance requires explicit rebuild review when response vanishes unexpectedly.
  });
}

/**
 * Immediately claims and submits a newly created or explicitly recovered Background task.
 * Does NOT wait for 5-minute Cron or Queue.
 */
export async function startBackgroundTask(runtime: Runtime, taskId: string): Promise<void> {
  if (!backgroundEnabled(runtime)) return;
  const port = createLegatoBackgroundPort(runtime.db);
  const task = await port.readTask(taskId);
  if (!task || !["pending", "retry_wait"].includes(task.status)) return;

  const { rows: [gate] } = await runtime.db.query<{
    project_status: string;
    forgotten: boolean;
  }>(
    `SELECT p.status AS project_status,
            EXISTS (
              SELECT 1 FROM memoia.memory_user_tombstones mt
              WHERE mt.project_id = o.project_id AND mt.user_id = o.user_id
            ) AS forgotten
       FROM memoia.memory_operations o
       JOIN memoia.projects p ON p.project_id = o.project_id
      WHERE o.id = $1`,
    [taskId],
  );
  if (!gate || gate.project_status === "suspended" || gate.forgotten) return;

  let initialTurn: BackgroundTurnState;
  let resumeReviewedFact: FactAppendRow | null = null;
  let prefetchedFact:
    | {
        loaded: NonNullable<Awaited<ReturnType<typeof loadFactFlushState>>>;
        config: ModelConfig;
        append: FactAppendRow;
      }
    | undefined;
  if (task.type === "fact_flush") {
    const loaded = await loadFactFlushState(runtime.db, taskId);
    const hasExpired = Boolean(loaded?.appends.some((a) => a.expired));
    const firstPending = hasExpired
      ? undefined
      : loaded?.appends.find((a) => !a.ready && !a.expired && a.status === "processing");
    if (!loaded || !firstPending) {
      if (loaded) {
        const config = await getConfig(runtime, task.projectId);
        const allReady =
          !hasExpired &&
          loaded.appends.length > 0 &&
          loaded.appends.every((a) => a.ready && a.prepared && !a.expired && a.status === "processing");
        const placeholder = createInitialFactTurn({
          config,
          appendId: loaded.appends[0]?.id ?? taskId,
          inputRevision: loaded.flush.input_revision,
          appendGeneration: null,
        });
        const claimed = await port.claimStart(taskId, DEFAULT_START_LEASE_MS, placeholder);
        if (claimed) {
          const attemptTrace = createAttemptTrace(claimed.task, claimed.owner, "start");
          try {
            await restoreFactAttemptTrace(runtime, claimed.task, attemptTrace, {
              revision: loaded.flush.input_revision,
              appendIds: loaded.flush.append_operation_ids,
            });
            if (allReady) {
              const budget = backgroundBudget(claimed.task.leaseExpiresAt, runtime.signal);
              await withAppTrace(attemptTrace.appTrace, () => commitFactFlush(
                runtime,
                { userId: claimed.task.userId, projectId: claimed.task.projectId },
                taskId,
                claimed.owner,
                budget,
                loaded.appends.map((a) => ({
                  id: a.id,
                  blob_id: a.blob_id,
                  prepared: a.prepared!,
                  maintenance_effort: a.maintenance_effort as never,
                })),
                (factCount) => emitFactCommitted(attemptTrace, loaded.flush.input_revision, factCount),
              ));
            } else {
              const failed = await port.fail(
                taskId,
                claimed.owner,
                { code: "input_required", retryable: false },
                { clearExecutionState: true },
              );
              recordFailOutcome(attemptTrace, failed);
            }
            emitAttemptFinished(attemptTrace);
          } catch (error) {
            emitAttemptStopped(attemptTrace, error);
            throw error;
          }
        }
      }
      return;
    }
    if (firstPending.reviewed?.input_revision === firstPending.input_revision) {
      resumeReviewedFact = firstPending;
    }
    const config = await getConfig(runtime, task.projectId);
    prefetchedFact = { loaded, config, append: firstPending };
    const savedTurn = extractTurnState(task.executionState);
    initialTurn =
      savedTurn?.phase === "prepared" &&
      savedTurn.flexFallbackUsed &&
      savedTurn.appendId === firstPending.id &&
      savedTurn.inputRevision === firstPending.input_revision
        ? savedTurn
        : createInitialFactTurn({
            config,
            appendId: firstPending.id,
            inputRevision: firstPending.input_revision,
            appendGeneration: firstPending.generation,
          });
  } else {
    const config = await getConfig(runtime, task.projectId);
    const savedTurn = extractTurnState(task.executionState);
    initialTurn =
      savedTurn?.phase === "prepared" && savedTurn.flexFallbackUsed
        ? savedTurn
        : createInitialMaintenanceTurn({ config });
  }

  const started = await port.claimStart(taskId, DEFAULT_START_LEASE_MS, initialTurn);
  if (!started) return;
  const taskRuntime = withUsageTag(runtime, started.task.bizParams?.usage_tag);
  const client = provider(taskRuntime);
  const attemptTrace = createAttemptTrace(started.task, started.owner, "start");
  try {
    if (resumeReviewedFact?.reviewed) {
      await restoreFactAttemptTrace(
        taskRuntime,
        started.task,
        attemptTrace,
        prefetchedFact
          ? {
              revision: prefetchedFact.loaded.flush.input_revision,
              appendIds: prefetchedFact.loaded.flush.append_operation_ids,
            }
          : undefined,
      );
      const config = prefetchedFact?.config ?? (await getConfig(taskRuntime, task.projectId));
      await withAppTrace(attemptTrace.appTrace, () => prepareAndCommitFactAppend({
        runtime: taskRuntime,
        port,
        client,
        task: started.task,
        owner: started.owner,
        config,
        appendId: resumeReviewedFact!.id,
        inputRevision: resumeReviewedFact!.input_revision,
        generation: resumeReviewedFact!.generation,
        extracted: resumeReviewedFact!.reviewed!.facts,
        priorEmbedding: resumeReviewedFact!.reviewed!.embedding,
        attemptTrace,
      }));
      emitAttemptFinished(attemptTrace);
      return;
    }
    await executePreparedOwner(
      taskRuntime,
      port,
      client,
      started.task,
      started.owner,
      initialTurn,
      attemptTrace,
      prefetchedFact,
    );
    emitAttemptFinished(attemptTrace);
  } catch (error) {
    emitAttemptStopped(attemptTrace, error);
    if (error instanceof TaskYield || error instanceof TaskLeaseLost) return;
    const latest = await port.readTask(taskId).catch(() => null);
    if (
      !latest ||
      latest.status !== "running" ||
      latest.leaseId !== started.owner.leaseId ||
      latest.runAttempts !== started.owner.runAttempt
    ) {
      return;
    }
    const latestTurn = extractTurnState(latest.executionState);
    if (latestTurn?.phase === "submitting" || latestTurn?.phase === "unknown_submit") {
      await port.fail(
        taskId,
        started.owner,
        {
          code: "background_submit_unknown",
          retryable: false,
          manual: true,
        },
        { known: { type: latest.type, executionState: latest.executionState } },
      ).catch(() => null);
      return;
    }
    const classified = classifyBackgroundTerminalError(error, latest);
    await port.fail(
      taskId,
      started.owner,
      {
        code: classified.code,
        retryable: classified.retryable,
        ...(classified.manual ? { manual: true } : {}),
      },
      classified.clearExecutionState
        ? { clearExecutionState: true }
        : { known: { type: latest.type, executionState: latest.executionState } },
    ).catch(() => null);
  }
}

function classifyBackgroundTerminalError(
  error: unknown,
  task: BackgroundTaskSnapshot,
): TerminalFailureClassification {
  if (error instanceof LeaseLostError) {
    return {
      code: task.type === "fact_flush" ? "fact_flush_failed" : "maintenance_writer_busy",
      retryable: true,
    };
  }
  if (error instanceof SourceError) {
    return {
      code: error.code,
      retryable: error.retryable,
      ...(task.type === "fact_flush" && error.code === "fact_provider_quota_exhausted"
        ? { manual: true }
        : {}),
      clearExecutionState:
        task.type === "maintenance_flush" && error.code === "maintenance_read_conflict",
    };
  }
  return {
    code: task.type === "fact_flush" ? "fact_flush_failed" : "maintenance_failed",
    retryable: isRetryableDatabaseError(error),
  };
}

/**
 * Default production handler for `POST /webhooks/openai`.
 * Verifies raw body with OPENAI_WEBHOOK_SECRET (300s tolerance), validates trusted
 * tenant & turn correlationId, executes tools/continuation/settlement via the shared path.
 */
export async function handleDefaultBackgroundWebhook(
  runtime: Runtime,
  rawBody: string,
  headers: Headers,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const port = createLegatoBackgroundPort(runtime.db);
  const client = provider(runtime);
  const result: WakeupHandlerResult = await handleBackgroundWebhook({
    port,
    client,
    rawBody,
    headers,
    webhookSecret: runtime.env.OPENAI_WEBHOOK_SECRET,
    leaseMs: BACKGROUND_WEBHOOK_CALLBACK_LEASE_MS,
    afterVerify: () => {
      if (runtime.env.MEMOIA_WRITES_ENABLED === "false") {
        throw new SourceError("writes_disabled", "Writes are disabled", 503, true);
      }
    },
    classifyTerminalError: classifyBackgroundTerminalError,
    onClaimed: registerClaimedAttempt,
    onBindHandoff: emitBindHandoffAttempt,
    onTerminalResponse: (ctx) => handleTerminal(runtime, port, client, ctx, "response_callback"),
    onMissingResponse: (ctx) => handleMissing(runtime, port, client, ctx, "response_callback"),
  });
  return { status: 200, body: { accepted: true, outcome: result.outcome } };
}

/**
 * 5-minute Cron & Node worker sweep for Background tasks:
 * - Priority 1: Due `model_running` or expired `running` (including forgotten users for cancellation)
 * - Priority 2: Due `pending` / `retry_wait` with per-(project, user, kind) fairness and busy-user exclusion
 */
export async function reconcileBackgroundTasks(runtime: Runtime, limit = 50): Promise<void> {
  if (!backgroundEnabled(runtime)) return;
  type ReconcileRow = {
    id: string;
    status: string;
    lease_id: string | null;
    project_status: string;
    forgotten: boolean;
  };
  const { rows: activeRows } = await runtime.db.query<ReconcileRow>(
    `SELECT t.id, t.status, t.lease_id, p.status AS project_status,
            EXISTS (
              SELECT 1 FROM memoia.memory_user_tombstones mt
              WHERE mt.project_id = o.project_id AND mt.user_id = o.user_id
            ) AS forgotten
       FROM memoia.queue_tasks t
       JOIN memoia.memory_operations o ON o.id = t.id
       JOIN memoia.projects p ON p.project_id = o.project_id
      WHERE t.execution_mode = 'background'
        AND (
          (t.status = 'running' AND t.lease_expires_at <= clock_timestamp())
          OR (t.status = 'model_running' AND t.next_run_at <= clock_timestamp())
          OR (
            t.status = 'manual'
            AND t.lease_id IS NULL
            AND (
              (t.execution_state->>'pendingBindResponseId' LIKE 'resp_%')
              OR (t.result_code = 'background_usage_unrecorded' AND t.execution_state ? 'pendingSyncErrorUsage')
            )
          )
          OR (
            t.status = 'failed'
            AND (
              (t.result_code = 'input_required' AND t.execution_state->>'inputExpired' = 'true')
              OR (t.result_code = 'input_withdrawn' AND t.execution_state->>'withdrawnCancelOnly' = 'true')
            )
            AND t.execution_state->>'pendingBindResponseId' LIKE 'resp_%'
            AND NOT (t.execution_state ? 'cancelRequestedAt')
          )
        )
        AND (
          p.status <> 'suspended'
          OR EXISTS (
            SELECT 1 FROM memoia.memory_user_tombstones mt
            WHERE mt.project_id = o.project_id AND mt.user_id = o.user_id
          )
        )
      ORDER BY t.next_run_at, t.id
      LIMIT $1`,
    [limit],
  );
  const remaining = Math.max(0, limit - activeRows.length);
  const pendingRows = remaining
    ? (
        await runtime.db.query<ReconcileRow>(
          `SELECT id, status, lease_id, project_status, forgotten FROM (
             SELECT DISTINCT ON (o.project_id, o.user_id, o.kind)
                    t.id, t.status, t.lease_id, p.status AS project_status,
                    false AS forgotten, t.next_run_at
               FROM memoia.queue_tasks t
               JOIN memoia.memory_operations o ON o.id = t.id
               JOIN memoia.projects p ON p.project_id = o.project_id
              WHERE t.execution_mode = 'background'
                AND t.status IN ('pending', 'retry_wait')
                AND t.next_run_at <= clock_timestamp()
                AND p.status <> 'suspended'
                AND NOT EXISTS (
                  SELECT 1 FROM memoia.memory_user_tombstones mt
                  WHERE mt.project_id = o.project_id AND mt.user_id = o.user_id
                )
                AND NOT EXISTS (
                  SELECT 1 FROM memoia.queue_tasks active
                  JOIN memoia.memory_operations ao ON ao.id = active.id
                  WHERE ao.project_id = o.project_id
                    AND ao.user_id = o.user_id
                    AND ao.kind = o.kind
                    AND active.status IN ('running', 'model_running')
                )
              ORDER BY o.project_id, o.user_id, o.kind, t.next_run_at, t.id
           ) fair
           ORDER BY next_run_at, id
           LIMIT $1`,
          [remaining],
        )
      ).rows
    : [];
  const rows = [...activeRows, ...pendingRows];
  if (!rows.length) return;

  const port = createLegatoBackgroundPort(runtime.db);
  const client = provider(runtime);
  const readLiveTenant = async (taskId: string) => {
    const { rows: [live] } = await runtime.db.query<{
      project_id: string;
      user_id: string;
      project_status: string;
      forgotten: boolean;
    }>(
      `SELECT o.project_id, o.user_id, p.status AS project_status,
              EXISTS (
                SELECT 1 FROM memoia.memory_user_tombstones mt
                WHERE mt.project_id = o.project_id AND mt.user_id = o.user_id
              ) AS forgotten
         FROM memoia.memory_operations o
         JOIN memoia.projects p ON p.project_id = o.project_id
        WHERE o.id = $1`,
      [taskId],
    );
    if (!live) return null;
    return {
      projectId: live.project_id,
      userId: live.user_id,
      projectActive: live.project_status !== "suspended",
      userForgotten: Boolean(live.forgotten),
    };
  };

  for (const row of rows) {
    try {
      const liveTenant = await readLiveTenant(row.id);
      if (!liveTenant) continue;
      if (row.status === "pending" || row.status === "retry_wait") {
        if (!liveTenant.projectActive || liveTenant.userForgotten) continue;
        await startBackgroundTask(runtime, row.id);
        continue;
      }
      if (!liveTenant.projectActive && !liveTenant.userForgotten) continue;
      let task = await port.readTask(row.id);
      if (!task) continue;

      const state = task.executionState as Record<string, unknown> | null;
      // 1) Reconcile pending sync error usage idempotently BEFORE resuming Standard fallback.
      if (
        task.status === "manual" &&
        state?.pendingSyncErrorUsage &&
        typeof state.pendingSyncErrorUsage === "object"
      ) {
        if (!liveTenant.projectActive || liveTenant.userForgotten) continue;
        const pending = state.pendingSyncErrorUsage as {
          correlationId?: string;
          kind?: "fact_extraction" | "agent_loop";
          model?: string;
          serviceTier?: string;
          usage?: unknown;
          fallbackToStandard?: boolean;
        };
        if (pending.correlationId && pending.kind && pending.usage != null) {
          await recordUsageOnce(
            withUsageTag({ ...runtime, operationId: task.id }, task.bizParams?.usage_tag),
            liveTenant.projectId,
            `openai_sync_error:${pending.correlationId}`,
            pending.usage,
            pending.kind,
            {
              model: pending.model ?? null,
              service_tier: pending.serviceTier ?? null,
              userId: liveTenant.userId,
              requestedModel: pending.model,
            },
          );
          let nextState: Record<string, unknown> | null = null;
          if (pending.fallbackToStandard) {
            const turn = extractTurnState(state);
            const { pendingSyncErrorUsage: _drop, ...rest } = state;
            if (turn) {
              const config = await getConfig(runtime, liveTenant.projectId);
              const nextTurn =
                task.type === "fact_flush"
                  ? createInitialFactTurn({
                      config,
                      appendId: turn.appendId ?? task.id,
                      inputRevision: turn.inputRevision ?? "0",
                      appendGeneration: turn.appendGeneration ?? null,
                      tier: "default",
                      requestNumber: turn.requestNumber,
                      attempt: turn.attempt + 1,
                      flexFallbackUsed: true,
                    })
                  : createInitialMaintenanceTurn({
                      config,
                      previousResponseId: turn.previousResponseId,
                      tier: "default",
                      requestNumber: turn.requestNumber,
                      attempt: turn.attempt + 1,
                      flexFallbackUsed: true,
                    });
              nextState = withTurnState(rest, nextTurn);
            }
          }
          const reconciled = await port.reconcilePendingSyncUsage?.(task.id, pending.correlationId, nextState);
          if (reconciled?.status === "pending") {
            await startBackgroundTask(runtime, task.id);
          }
        }
        continue;
      }

      // 2) Handle pendingBindResponseId recorded after slow success, bind failure, or expiry.
      const pendingResp =
        typeof state?.pendingBindResponseId === "string" && isValidResponseId(state.pendingBindResponseId)
          ? state.pendingBindResponseId
          : null;
      if (pendingResp && task.leaseId !== pendingResp) {
        if (task.status === "manual" && state?.withdrawnPendingReconcile === true && !liveTenant.userForgotten) {
          if (await cancelAndConfirmTerminal(client, pendingResp)) {
            await settleWithdrawCancelled(runtime.db, task.id, pendingResp);
          }
          continue;
        }
        if (state?.inputExpired === true || liveTenant.userForgotten || task.status === "failed") {
          await cancelResponseBestEffort(client, pendingResp);
          await port.markPendingCancelAttempted?.(task.id, pendingResp);
          continue;
        }
        if (!liveTenant.projectActive) continue;
        const beforeBindAttempts = task.runAttempts;
        const bound = await port.bindPendingResponse?.(
          task.id,
          pendingResp,
          new Date(),
        );
        if (!bound) continue;
        if (bound.runAttempts !== beforeBindAttempts) {
          emitBindHandoffAttempt({
            task: bound,
            owner: { leaseId: pendingResp, runAttempt: bound.runAttempts },
            trigger: "reclaim",
          });
        }
        task = bound;
      }

      if (task.status === "manual" || task.status === "failed") continue;

      await reconcileBackgroundTask({
        port,
        client,
        task,
        leaseMs: clampBackgroundLeaseMs(DEFAULT_RECONCILE_LEASE_MS),
        expectedTenant: liveTenant,
        refreshTenant: () => readLiveTenant(row.id),
        classifyTerminalError: classifyBackgroundTerminalError,
        onClaimed: registerClaimedAttempt,
        onPreparedOwner: async (ctx) => {
          const attemptTrace = resolveAttemptTrace(ctx.task, ctx.owner, "reclaim", ctx.attempt);
          try {
            await executePreparedOwner(runtime, port, client, ctx.task, ctx.owner, ctx.turn, attemptTrace);
            emitAttemptFinished(attemptTrace);
          } catch (error) {
            emitAttemptStopped(attemptTrace, error);
            throw error;
          }
        },
        onTerminalResponse: (ctx) => handleTerminal(runtime, port, client, ctx, "reclaim"),
        onMissingResponse: (ctx) => handleMissing(runtime, port, client, ctx, "reclaim"),
      });
    } catch (error) {
      if (error instanceof TaskYield || error instanceof TaskLeaseLost) continue;
      emitStructuredLog(
        {
          event: "background_reconcile_failed",
          operation_id: row.id,
          error_code: error instanceof SourceError ? error.code : "internal_error",
          outcome: "error",
        },
        "error",
      );
    }
  }
}

export { maintenanceTasks };
