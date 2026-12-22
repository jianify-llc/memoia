import { purgeExpiredUsage, type Database } from "./db.js";
import { purgeExpiredInputs } from "./facts.js";
import { consume, pollMaintenance } from "./maintenance.js";
import { createRuntime, type RuntimeEnv, type Wakeup } from "./runtime.js";
import { newTrace, withAppTrace } from "./app-trace.js";
import { diagnose, emitStructuredLog, safeUuid, withInvocationLogBudget } from "./telemetry.js";
import { purgeExpiredTraceSources } from "./trace-store.js";

/** PostgreSQL owns execution state; this set only bounds work in the current process. */
export function startMaintenanceWorker(
  env: RuntimeEnv,
  database: Database,
  options: { concurrency?: number; pollIntervalMs?: number } = {},
) {
  const concurrency = options.concurrency ?? 4;
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 100)
    throw new Error("Invalid maintenance concurrency");
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1)
    throw new Error("Invalid maintenance poll interval");
  const active = new Set<Promise<void>>();
  const activeBackgroundStarts = new Set<Promise<void>>();
  let activeBackgroundSweep: Promise<void> | undefined;
  let stopping = false;
  let wake: (() => void) | undefined;
  let nextCleanup = 0;
  let nextUsageCleanup = 0;
  const execute = withInvocationLogBudget(async (message: Wakeup) => {
    const appTrace = diagnose(() => newTrace()) ?? null;
    try {
      await withAppTrace(appTrace, () => consume(createRuntime(env, undefined, database), message));
    } catch {
      // Preserve the original database state on an unknown result; the normal lease recovery owns retry.
      emitStructuredLog({
          event: "maintenance_execution_unconfirmed",
          app_trace_id: appTrace?.traceId, app_span_id: appTrace?.spanId, source_status: "unavailable",
          operation_id:
            message.kind === "flush" || message.kind === "fact_flush" ? safeUuid(message.operation_id) : undefined,
        }, "error");
    }
  });
  const loop = (async () => {
    while (!stopping) {
      const pollTrace = diagnose(() => newTrace()) ?? null;
      try {
        const runtime = createRuntime(env, undefined, database);
        if (
          env.MEMOIA_WRITES_ENABLED !== "false" &&
          Date.now() >= nextCleanup
        ) {
          const cleanupScheduledAt = nextCleanup || null;
          const cleanupTriggeredAt = Date.now();
          nextCleanup = Date.now() + 5 * 60_000;
          const cleanupTrace = diagnose(() => newTrace());
          try {
            await purgeExpiredInputs(runtime);
            await purgeExpiredTraceSources(database);
            if (env.OPENAI_WEBHOOK_SECRET?.trim() && !activeBackgroundSweep) {
              // Run Background sweep independently so slow provider GETs never block 5s Queue polling.
              const sweepRuntime = createRuntime(env, undefined, database);
              activeBackgroundSweep = (async () => {
                try {
                  const { reconcileBackgroundTasks } = await import("./background-runtime.js");
                  await reconcileBackgroundTasks(sweepRuntime);
                } catch {
                  emitStructuredLog({ event: "background_sweep_failed",
                    app_trace_id: cleanupTrace?.traceId, app_span_id: cleanupTrace?.spanId }, "error");
                } finally {
                  activeBackgroundSweep = undefined;
                }
              })();
            }
            emitStructuredLog({ event: "maintenance_cleanup_complete", job: "input_cleanup",
              app_trace_id: cleanupTrace?.traceId, app_span_id: cleanupTrace?.spanId, outcome: "ok",
              scheduled_at_ms: cleanupScheduledAt, triggered_at_ms: cleanupTriggeredAt });
          } catch {
            emitStructuredLog({ event: "maintenance_cleanup_failed", app_trace_id: cleanupTrace?.traceId,
              app_span_id: cleanupTrace?.spanId, scheduled_at_ms: cleanupScheduledAt,
              triggered_at_ms: cleanupTriggeredAt }, "error");
          }
          if (Date.now() >= nextUsageCleanup) {
            const usageScheduledAt = nextUsageCleanup || null;
            const usageTriggeredAt = Date.now();
            const usageTrace = diagnose(() => newTrace());
            try {
              await purgeExpiredUsage(database);
              nextUsageCleanup = Date.now() + 24 * 60 * 60_000;
              emitStructuredLog({ event: "maintenance_cleanup_complete", job: "usage_cleanup",
                app_trace_id: usageTrace?.traceId, app_span_id: usageTrace?.spanId, outcome: "ok",
                scheduled_at_ms: usageScheduledAt, triggered_at_ms: usageTriggeredAt });
            } catch {
              emitStructuredLog({ event: "maintenance_usage_cleanup_failed", app_trace_id: usageTrace?.traceId,
                app_span_id: usageTrace?.spanId, scheduled_at_ms: usageScheduledAt,
                triggered_at_ms: usageTriggeredAt }, "error");
            }
          }
        }
        const pollRuntime = createRuntime(env, undefined, database);
        pollRuntime.scheduleBackgroundStart = (taskId: string) => {
          if (stopping || activeBackgroundStarts.size >= concurrency * 2) return;
          const run = (async () => {
            try {
              const { startBackgroundTask } = await import("./background-runtime.js");
              await startBackgroundTask(createRuntime(env, undefined, database), taskId);
            } catch {
              emitStructuredLog({ event: "background_start_deferred", operation_id: taskId }, "error");
            }
          })();
          activeBackgroundStarts.add(run);
          void run.finally(() => activeBackgroundStarts.delete(run));
        };
        const ready = await withAppTrace(pollTrace, () => pollMaintenance(pollRuntime, concurrency - active.size));
        if (ready.length) {
          emitStructuredLog({ event: "maintenance_poll_selected", app_trace_id: pollTrace?.traceId,
            app_span_id: pollTrace?.spanId, selected_count: ready.length });
        }
        for (const message of ready) {
          if (stopping) break;
          const task = execute(message);
          active.add(task);
          void task.finally(() => active.delete(task));
        }
      } catch {
        emitStructuredLog({ event: "maintenance_poll_failed", app_trace_id: pollTrace?.traceId,
          app_span_id: pollTrace?.spanId }, "error");
      }
      if (stopping) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, pollIntervalMs);
        function done() {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        }
        wake = done;
      });
    }
    await Promise.allSettled([
      ...active,
      ...activeBackgroundStarts,
      ...(activeBackgroundSweep ? [activeBackgroundSweep] : []),
    ]);
  })();
  return {
    stop(timeoutMs = 15 * 60_000): Promise<boolean> {
      stopping = true;
      wake?.();
      return new Promise<boolean>((resolve, reject) => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        loop.then(
          () => {
            clearTimeout(timer);
            resolve(true);
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
    },
  };
}
