import { purgeExpiredUsage, type Database } from "./db.js";
import { purgeExpiredInputs } from "./facts.js";
import { pollMaintenance } from "./maintenance.js";
import { createRuntime, type RuntimeEnv } from "./runtime.js";
import { newTrace, withAppTrace } from "./app-trace.js";
import { diagnose, emitStructuredLog } from "./telemetry.js";
import { purgeExpiredTraceSources } from "./trace-store.js";

/** PostgreSQL owns execution state; this set only bounds background work started by this process. */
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
  const activeBackgroundStarts = new Set<Promise<void>>();
  let activeBackgroundSweep: Promise<void> | undefined;
  let stopping = false;
  let wake: (() => void) | undefined;
  let nextCleanup = 0;
  let nextUsageCleanup = 0;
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
          let inputCleanupOk = false;
          let traceCleanupOk = false;
          try {
            await purgeExpiredInputs(runtime);
            inputCleanupOk = true;
          } catch {
            emitStructuredLog({ event: "maintenance_cleanup_failed", job: "input_cleanup",
              app_trace_id: cleanupTrace?.traceId, app_span_id: cleanupTrace?.spanId,
              scheduled_at_ms: cleanupScheduledAt, triggered_at_ms: cleanupTriggeredAt }, "error");
          }
          try {
            await purgeExpiredTraceSources(database);
            traceCleanupOk = true;
          } catch {
            emitStructuredLog({ event: "maintenance_cleanup_failed", job: "trace_cleanup",
              app_trace_id: cleanupTrace?.traceId, app_span_id: cleanupTrace?.spanId,
              scheduled_at_ms: cleanupScheduledAt, triggered_at_ms: cleanupTriggeredAt }, "error");
          }
          if (inputCleanupOk && traceCleanupOk) {
            emitStructuredLog({ event: "maintenance_cleanup_complete", job: "input_cleanup",
              app_trace_id: cleanupTrace?.traceId, app_span_id: cleanupTrace?.spanId, outcome: "ok",
              scheduled_at_ms: cleanupScheduledAt, triggered_at_ms: cleanupTriggeredAt });
          }
          if (!activeBackgroundSweep) {
            // Run Background sweep independently so cleanup failures or slow provider GETs never block sweeping.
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
        await withAppTrace(pollTrace, () => pollMaintenance(pollRuntime));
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
