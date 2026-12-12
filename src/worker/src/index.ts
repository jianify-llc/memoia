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
  diagnose, emitStructuredLog, observedHttpMethod, read, safeProjectId, safeUsageValue, safeUuid,
  withInvocationLogBudget, type SpanHandle,
} from "./telemetry.js";
import { databaseErrorSqlstate, InactiveUserError, purgeExpiredUsage } from "./db.js";
import { SourceError } from "./errors.js";

const app = createApp(createCloudflareRuntime);

function cronJob(tracing: Tracing | undefined, job: string, run: () => Promise<void>) {
  return inSpan(tracing, "memoia.cron", { job }, async (span) => {
    try {
      await run();
    } catch (error) {
      diagnose(() => emitStructuredLog({
        event: "cron_job_failed", job, outcome: "error",
        error_code: error instanceof SourceError ? error.code : "internal_error",
        sqlstate: databaseErrorSqlstate(error),
        trace_id: span?.ids.trace_id ?? null, span_id: span?.ids.span_id ?? null,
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
      const runtime = createCloudflareRuntime(
        Object.assign(Object.create(env), {
          tracing: diagnose(() => ctx?.tracing),
          waitUntil: ctx ? (work: Promise<void>) => ctx.waitUntil(work) : undefined,
        }),
      );
      let kind = "unknown";
      let spanIds: SpanHandle["ids"] | undefined;
      try {
        kind =
          ["user", "flush", "fact_flush"].includes(message.body.kind)
            ? message.body.kind
            : "unknown";
        await inSpan(runtime.tracing, "memoia.queue", { kind }, (span) => {
          spanIds = span?.ids;
          return consume(runtime, message.body);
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
            outcome: "retry",
            kind,
            attempt: attempt || null,
            project_id: safeProjectId(message.body?.project_id),
            user_id: safeUuid(message.body?.user_id),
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
    let runtime;
    try {
      runtime = createCloudflareRuntime(
        Object.assign(Object.create(env), { tracing: diagnose(() => ctx?.tracing) }),
      );
    } catch (error) {
      diagnose(() => emitStructuredLog({
        event: "cron_initialization_failed", outcome: "error",
        error_code: error instanceof SourceError ? error.code : "internal_error",
      }, "error"));
      throw error;
    }
    try {
      if (event.cron === "0 0 * * *") {
        await cronJob(runtime.tracing, "usage_cleanup", () => purgeExpiredUsage(runtime.db));
      } else if (event.cron === "*/5 * * * *") {
        // Both jobs borrow the invocation pool. Keep it open until both have settled.
        const results = await Promise.allSettled([
          cronJob(runtime.tracing, "reconcile", () => reconcile(runtime)),
          cronJob(runtime.tracing, "input_cleanup", () => purgeExpiredInputs(runtime)),
        ]);
        for (const result of results)
          if (result.status === "rejected") throw result.reason;
      }
    } finally {
      await closeRuntime(runtime);
    }
  }),
} satisfies ExportedHandler<CloudflareRuntimeEnv, Wakeup>;
