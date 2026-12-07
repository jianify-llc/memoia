/** HTTP, Queue and Cron invoke the same domain functions with invocation-owned resources. */
import { createApp } from "./http.js";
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
export default {
  fetch: withInvocationLogBudget((request: Request, env: CloudflareRuntimeEnv, ctx: ExecutionContext) => {
    const tracing = diagnose(() => ctx.tracing);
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
          }, "warn");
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
    const runtime = createCloudflareRuntime(
      Object.assign(Object.create(env), { tracing: ctx?.tracing }),
    );
    try {
      if (event.cron === "0 0 * * *") {
        await inSpan(
          runtime.tracing,
          "memoia.cron",
          { job: "usage_cleanup" },
          () => purgeExpiredUsage(runtime.db),
        );
      } else if (event.cron === "*/5 * * * *") {
        await inSpan(
          runtime.tracing,
          "memoia.cron",
          { job: "input_cleanup" },
          () => purgeExpiredInputs(runtime),
        );
      } else {
        await inSpan(runtime.tracing, "memoia.cron", { job: "reconcile" }, () =>
          reconcile(runtime),
        );
      }
    } finally {
      await closeRuntime(runtime);
    }
  }),
} satisfies ExportedHandler<CloudflareRuntimeEnv, Wakeup>;
