/** HTTP, Queue and Cron invoke the same domain functions with invocation-owned resources. */
import { getPath } from "hono/utils/url";
import { createApp, HEALTH_PATH } from "./http.js";
import { closeRuntime, type Wakeup } from "./runtime.js";
import {
  createCloudflareRuntime,
  type CloudflareRuntimeEnv,
} from "./cloudflare-runtime.js";
import { consume, reconcile } from "./maintenance.js";
import { purgeExpiredInputs } from "./facts.js";
import { inSpan } from "./observability.js";
import {
  diagnose, emitStructuredLog, observedHttpMethod, read, safeUsageValue, safeUuid,
  withInvocationLogBudget, type SpanHandle,
} from "./telemetry.js";
import { databaseErrorSqlstate, InactiveUserError, purgeExpiredUsage } from "./db.js";
import { SourceError } from "./errors.js";
import { newTrace, withAppTrace, type TraceContext } from "./app-trace.js";
import { purgeExpiredTraceSources } from "./trace-store.js";

const app = createApp(createCloudflareRuntime);

function cronJob(tracing: Tracing | undefined, job: string, root: TraceContext | undefined, run: () => Promise<void>) {
  const app = diagnose(() => newTrace(root ?? null));
  const started = Date.now();
  return inSpan(tracing, "memoia.cron", { job, "memoia.app_trace_id": app?.traceId, "memoia.app_span_id": app?.spanId }, async (span) => {
    try {
      await withAppTrace(app ?? null, run);
      emitStructuredLog({ event: "cron_job_complete", job, outcome: "ok", app_trace_id: app?.traceId,
        app_span_id: app?.spanId, app_parent_span_id: root?.spanId, duration_ms: Date.now() - started });
    } catch (error) {
      diagnose(() => emitStructuredLog({
        event: "cron_job_failed", job, outcome: "error",
        error_code: error instanceof SourceError ? error.code : "internal_error",
        sqlstate: databaseErrorSqlstate(error),
        trace_id: span?.ids.trace_id ?? null, span_id: span?.ids.span_id ?? null,
        app_trace_id: app?.traceId, app_span_id: app?.spanId, app_parent_span_id: root?.spanId,
        duration_ms: Date.now() - started,
      }, "error"));
      throw error;
    }
  });
}

export default {
  fetch: withInvocationLogBudget((request: Request, env: CloudflareRuntimeEnv, ctx: ExecutionContext) => {
    // Hono routes HEAD through GET. Omit tracing from the probe's runtime and DB pool.
    const probe = (request.method === "GET" || request.method === "HEAD") && getPath(request) === HEALTH_PATH;
    const tracing = probe ? undefined : diagnose(() => ctx.tracing);
    return inSpan(tracing, "memoia.http", { method: observedHttpMethod(request.method) }, async (httpSpan) =>
      app.fetch(request, Object.assign(Object.create(env), {
        tracing,
        waitUntil: (work: Promise<void>) => ctx.waitUntil(work),
        httpSpan,
      }), ctx),
    );
  }),
  queue: withInvocationLogBudget(async (
    batch: MessageBatch<Wakeup>,
    env: CloudflareRuntimeEnv,
    ctx?: ExecutionContext,
  ) => {
    for (const message of batch.messages) {
      const appTrace = diagnose(() => newTrace()) ?? null;
      const runtime = createCloudflareRuntime(
        Object.assign(Object.create(env), {
          tracing: diagnose(() => ctx?.tracing),
          waitUntil: ctx ? (work: Promise<void>) => ctx.waitUntil(work) : undefined,
        }),
      );
      let kind = "unknown";
      let spanIds: SpanHandle["ids"] | undefined;
      try {
        kind = message.body?.kind === "user" ? "user" : "unknown";
        if (message.body?.kind !== "user") {
          emitStructuredLog({
            event: "unknown_queue_message_ignored",
            app_trace_id: appTrace?.traceId,
            app_span_id: appTrace?.spanId,
          });
          message.ack();
          continue;
        }
        await inSpan(runtime.tracing, "memoia.queue", { kind }, (span) => {
          spanIds = span?.ids;
          return withAppTrace(appTrace, () => consume(runtime, message.body));
        });
        message.ack();
      } catch (error) {
        let forgotten = false;
        if (error instanceof InactiveUserError) {
          try {
            forgotten = Boolean(
              (
                await runtime.db.query(
                  "SELECT 1 FROM memoia.memory_user_tombstones WHERE user_id=$1 AND project_id=$2",
                  [message.body.user_id, message.body.project_id],
                )
              ).rowCount,
            );
          } catch {}
        }
        if (forgotten) {
          try {
            console.info(
              JSON.stringify({
                event: "maintenance_wakeup",
                status: "forgotten",
              }),
            );
          } catch {}
          message.ack();
          continue;
        }
        diagnose(() => {
          const attempt = safeUsageValue(message.attempts);
          emitStructuredLog({
            event: "queue_message_retry",
            app_trace_id: appTrace?.traceId, app_span_id: appTrace?.spanId, source_status: "unavailable",
            outcome: "retry",
            kind,
            attempt: attempt || null,
            operation_id: safeUuid(read(message.body, "operation_id")),
            error_code: error instanceof SourceError ? error.code : "internal_error",
            sqlstate: databaseErrorSqlstate(error),
            trace_id: spanIds?.trace_id ?? null,
            span_id: spanIds?.span_id ?? null,
          }, "error");
        });
        message.retry({ delaySeconds: 60 });
      } finally {
        await closeRuntime(runtime);
      }
    }
  }),
  scheduled: withInvocationLogBudget(async (
    event: ScheduledController,
    env: CloudflareRuntimeEnv,
    ctx?: ExecutionContext,
  ) => {
    if (env.MEMOIA_WRITES_ENABLED === "false") return;
    const root = diagnose(() => newTrace());
    emitStructuredLog({ event: "cron_triggered", app_trace_id: root?.traceId, app_span_id: root?.spanId,
      schedule: event.cron === "0 0 * * *" ? "daily" : event.cron === "*/5 * * * *" ? "five_minutes" : "unknown",
      scheduled_at_ms: event.scheduledTime, triggered_at_ms: Date.now() });
    let runtime;
    try {
      runtime = createCloudflareRuntime(
        Object.assign(Object.create(env), { tracing: diagnose(() => ctx?.tracing) }),
      );
    } catch (error) {
      diagnose(() => emitStructuredLog({
        event: "cron_initialization_failed", outcome: "error",
        app_trace_id: root?.traceId, app_span_id: root?.spanId,
        error_code: error instanceof SourceError ? error.code : "internal_error",
      }, "error"));
      throw error;
    }
    try {
      if (event.cron === "0 0 * * *") {
        await cronJob(runtime.tracing, "usage_cleanup", root, () => purgeExpiredUsage(runtime.db));
      } else if (event.cron === "*/5 * * * *") {
        // Both jobs borrow the invocation pool. Keep it open until both have settled.
        const results = await Promise.allSettled([
          cronJob(runtime.tracing, "reconcile", root, () => reconcile(runtime)),
          cronJob(runtime.tracing, "input_cleanup", root, async () => {
            await purgeExpiredInputs(runtime);
            await purgeExpiredTraceSources(runtime.db);
          }),
        ]);
        for (const result of results)
          if (result.status === "rejected") throw result.reason;
      }
    } finally {
      await closeRuntime(runtime);
    }
  }),
} satisfies ExportedHandler<CloudflareRuntimeEnv, Wakeup>;
