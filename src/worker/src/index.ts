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
  cleanSingleLine, diagnose, emitStructuredLog, isRecord, observedHttpMethod, read,
  safeUsageValue, safeUuid, withInvocationLogBudget, type SpanHandle,
} from "./telemetry.js";
import { databaseErrorSqlstate, InactiveUserError, purgeExpiredUsage } from "./db.js";
import { SourceError } from "./errors.js";
import { newTrace, parseTraceparent, withAppTrace, type TraceContext } from "./app-trace.js";
import { purgeExpiredTraceSources } from "./trace-store.js";
import {
  formatTraceparent,
  hasInternalDispatchSecret,
  INTERNAL_QUEUE_PATH,
  INTERNAL_SCHEDULED_PATH,
  isInternalPath,
  normalizeCfColo,
  signInternalDispatchRequest,
  verifyInternalDispatchRequest,
  type RequestIngress,
} from "./internal-dispatch.js";

const app = createApp(createCloudflareRuntime);
const SAFE_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

function safeSqlstate(value: unknown): string | null {
  return typeof value === "string" && SAFE_SQLSTATE_PATTERN.test(value) ? value : null;
}

function safeErrorCode(value: unknown, fallback = "internal_error"): string {
  return cleanSingleLine(value, 128) ?? fallback;
}

function cronJob(
  tracing: Tracing | undefined,
  job: string,
  root: TraceContext | undefined,
  run: () => Promise<void>,
  extra: { internal_dispatch_id?: string; ingress?: RequestIngress; cf_colo?: string } = {},
) {
  const appTrace = diagnose(() => newTrace(root ?? null));
  const started = Date.now();
  return inSpan(
    tracing,
    "memoia.cron",
    {
      job,
      ingress: extra.ingress,
      cf_colo: extra.cf_colo,
      internal_dispatch_id: extra.internal_dispatch_id,
      "memoia.app_trace_id": appTrace?.traceId,
      "memoia.app_span_id": appTrace?.spanId,
    },
    async (span) => {
      try {
        await withAppTrace(appTrace ?? null, run);
        emitStructuredLog({
          event: "cron_job_complete",
          job,
          outcome: "ok",
          ...extra,
          app_trace_id: appTrace?.traceId,
          app_span_id: appTrace?.spanId,
          app_parent_span_id: root?.spanId,
          duration_ms: Date.now() - started,
        });
      } catch (error) {
        diagnose(() => emitStructuredLog({
          event: "cron_job_failed",
          job,
          outcome: "error",
          ...extra,
          error_code: error instanceof SourceError ? error.code : "internal_error",
          sqlstate: databaseErrorSqlstate(error),
          trace_id: span?.ids.trace_id ?? null,
          span_id: span?.ids.span_id ?? null,
          app_trace_id: appTrace?.traceId,
          app_span_id: appTrace?.spanId,
          app_parent_span_id: root?.spanId,
          duration_ms: Date.now() - started,
        }, "error"));
        throw error;
      }
    },
  );
}

async function handleInternalDispatch(
  request: Request,
  env: CloudflareRuntimeEnv,
  ctx: ExecutionContext | undefined,
  cfColo: string | undefined,
): Promise<Response> {
  const rawPath = diagnose(() => new URL(request.url).pathname);
  const preliminaryIngress: RequestIngress = rawPath === INTERNAL_SCHEDULED_PATH
    ? "self_cron"
    : rawPath === INTERNAL_QUEUE_PATH
      ? "self_queue"
      : "http";
  const parent = diagnose(() => parseTraceparent(request.headers.get("traceparent"))) ?? null;
  const appTrace = diagnose(() => newTrace(parent)) ?? null;
  const verified = await verifyInternalDispatchRequest(request, env.INTERNAL_DISPATCH_SECRET);
  if (!verified.ok) {
    diagnose(() => emitStructuredLog({
      event: "internal_dispatch_rejected",
      ingress: preliminaryIngress,
      cf_colo: cfColo,
      method: observedHttpMethod(request.method),
      http_status: verified.status,
      outcome: "rejected",
      error_code: verified.errorCode,
      app_trace_id: appTrace?.traceId,
      app_span_id: appTrace?.spanId,
      app_parent_span_id: parent?.spanId,
    }, "error"));
    return Response.json(
      { detail: { code: verified.errorCode, message: verified.message, retryable: false } },
      { status: verified.status },
    );
  }

  const ingress: RequestIngress = verified.path === INTERNAL_SCHEDULED_PATH ? "self_cron" : "self_queue";
  const dispatchId = verified.dispatchId;
  const tracing = diagnose(() => ctx?.tracing);

  return inSpan(
    tracing,
    "memoia.http",
    {
      method: "POST",
      "http.route": verified.path,
      ingress,
      cf_colo: cfColo,
      internal_dispatch_id: dispatchId,
      "memoia.app_trace_id": appTrace?.traceId,
      "memoia.app_span_id": appTrace?.spanId,
      "memoia.app_parent_span_id": parent?.spanId,
    },
    async (httpSpan) => {
      if (verified.path === INTERNAL_SCHEDULED_PATH) {
        const payload = diagnose(() => JSON.parse(verified.rawBody));
        if (
          !isRecord(payload) ||
          payload.cron !== "*/5 * * * *" ||
          typeof payload.scheduledTime !== "number" ||
          !Number.isSafeInteger(payload.scheduledTime) ||
          payload.scheduledTime <= 0
        ) {
          return Response.json(
            { ok: false, internal_dispatch_id: dispatchId, error_code: "invalid_request" },
            { status: 400 },
          );
        }
        if (env.MEMOIA_WRITES_ENABLED === "false") {
          return Response.json(
            { ok: true, skipped: "writes_disabled", internal_dispatch_id: dispatchId },
            { status: 200 },
          );
        }
        let runtime;
        try {
          runtime = createCloudflareRuntime(
            Object.assign(Object.create(env), {
              tracing,
              waitUntil: ctx ? (work: Promise<void>) => ctx.waitUntil(work) : undefined,
            }),
          );
        } catch (error) {
          const errorCode = error instanceof SourceError ? error.code : "internal_error";
          const status = error instanceof SourceError ? error.status : 500;
          diagnose(() => emitStructuredLog({
            event: "cron_initialization_failed",
            outcome: "error",
            ingress,
            cf_colo: cfColo,
            internal_dispatch_id: dispatchId,
            app_trace_id: appTrace?.traceId,
            app_span_id: appTrace?.spanId,
            app_parent_span_id: parent?.spanId,
            trace_id: httpSpan?.ids.trace_id ?? null,
            span_id: httpSpan?.ids.span_id ?? null,
            http_status: status,
            error_code: errorCode,
          }, "error"));
          return Response.json(
            { ok: false, internal_dispatch_id: dispatchId, error_code: errorCode },
            { status },
          );
        }
        const extra = { internal_dispatch_id: dispatchId, ingress, cf_colo: cfColo };
        try {
          // Both jobs borrow the invocation pool. Keep it open and await synchronously until both settle.
          const results = await Promise.allSettled([
            cronJob(runtime.tracing, "reconcile", appTrace ?? undefined, () => reconcile(runtime), extra),
            cronJob(runtime.tracing, "input_cleanup", appTrace ?? undefined, async () => {
              await purgeExpiredInputs(runtime);
              await purgeExpiredTraceSources(runtime.db);
            }, extra),
          ]);
          const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
          if (rejected) {
            const errorCode = rejected.reason instanceof SourceError ? rejected.reason.code : "internal_error";
            diagnose(() => emitStructuredLog({
              event: "self_scheduled_complete",
              outcome: "error",
              ...extra,
              http_status: 500,
              error_code: errorCode,
              app_trace_id: appTrace?.traceId,
              app_span_id: appTrace?.spanId,
              app_parent_span_id: parent?.spanId,
              trace_id: httpSpan?.ids.trace_id ?? null,
              span_id: httpSpan?.ids.span_id ?? null,
            }, "error"));
            return Response.json(
              { ok: false, internal_dispatch_id: dispatchId, error_code: errorCode },
              { status: 500 },
            );
          }
          emitStructuredLog({
            event: "self_scheduled_complete",
            outcome: "ok",
            ...extra,
            http_status: 200,
            app_trace_id: appTrace?.traceId,
            app_span_id: appTrace?.spanId,
            app_parent_span_id: parent?.spanId,
            trace_id: httpSpan?.ids.trace_id ?? null,
            span_id: httpSpan?.ids.span_id ?? null,
          });
          return Response.json(
            { ok: true, internal_dispatch_id: dispatchId },
            { status: 200 },
          );
        } finally {
          await closeRuntime(runtime);
        }
      }

      // INTERNAL_QUEUE_PATH
      const payload = diagnose(() => JSON.parse(verified.rawBody));
      const body = isRecord(payload) ? payload.body : undefined;
      if (
        !isRecord(payload) ||
        typeof payload.messageId !== "string" ||
        payload.messageId.trim().length === 0 ||
        typeof payload.attempts !== "number" ||
        !Number.isSafeInteger(payload.attempts) ||
        payload.attempts < 0 ||
        !isRecord(body) ||
        body.kind !== "user" ||
        typeof body.user_id !== "string" ||
        body.user_id.trim().length === 0 ||
        typeof body.project_id !== "string" ||
        body.project_id.trim().length === 0
      ) {
        return Response.json(
          { action: "retry", delaySeconds: 60, error_code: "invalid_request", internal_dispatch_id: dispatchId },
          { status: 400 },
        );
      }
      const wakeup = body as unknown as Wakeup;
      const attempt = safeUsageValue(isRecord(payload) ? payload.attempts : undefined);
      const operationId = safeUuid(read(body, "operation_id"));
      let runtime;
      try {
        runtime = createCloudflareRuntime(
          Object.assign(Object.create(env), {
            tracing,
            waitUntil: ctx ? (work: Promise<void>) => ctx.waitUntil(work) : undefined,
          }),
        );
      } catch (error) {
        const errorCode = error instanceof SourceError ? error.code : "internal_error";
        diagnose(() => emitStructuredLog({
          event: "self_queue_failed",
          ingress,
          cf_colo: cfColo,
          internal_dispatch_id: dispatchId,
          app_trace_id: appTrace?.traceId,
          app_span_id: appTrace?.spanId,
          app_parent_span_id: parent?.spanId,
          outcome: "retry",
          kind: "user",
          attempt: attempt || null,
          operation_id: operationId,
          http_status: 503,
          error_code: errorCode,
          trace_id: httpSpan?.ids.trace_id ?? null,
          span_id: httpSpan?.ids.span_id ?? null,
        }, "error"));
        return Response.json(
          { action: "retry", delaySeconds: 60, error_code: errorCode, internal_dispatch_id: dispatchId },
          { status: 503 },
        );
      }
      let spanIds: SpanHandle["ids"] | undefined = httpSpan?.ids;
      try {
        await inSpan(
          runtime.tracing,
          "memoia.queue",
          {
            kind: "user",
            ingress,
            cf_colo: cfColo,
            internal_dispatch_id: dispatchId,
          },
          (span) => {
            spanIds = span?.ids ?? spanIds;
            return withAppTrace(appTrace, () => consume(runtime, wakeup));
          },
        );
        emitStructuredLog({
          event: "self_queue_complete",
          ingress,
          cf_colo: cfColo,
          internal_dispatch_id: dispatchId,
          app_trace_id: appTrace?.traceId,
          app_span_id: appTrace?.spanId,
          app_parent_span_id: parent?.spanId,
          http_status: 200,
          outcome: "ack",
          trace_id: spanIds?.trace_id ?? null,
          span_id: spanIds?.span_id ?? null,
        });
        return Response.json(
          { action: "ack", internal_dispatch_id: dispatchId },
          { status: 200 },
        );
      } catch (error) {
        let forgotten = false;
        if (error instanceof InactiveUserError) {
          try {
            forgotten = Boolean(
              (
                await runtime.db.query(
                  "SELECT 1 FROM memoia.memory_user_tombstones WHERE user_id=$1 AND project_id=$2",
                  [wakeup.user_id, wakeup.project_id],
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
                ingress,
                cf_colo: cfColo,
                internal_dispatch_id: dispatchId,
                app_trace_id: appTrace?.traceId,
                app_span_id: appTrace?.spanId,
                app_parent_span_id: parent?.spanId,
              }),
            );
          } catch {}
          return Response.json(
            { action: "ack", reason: "tombstone", internal_dispatch_id: dispatchId },
            { status: 200 },
          );
        }
        const errorCode = error instanceof InactiveUserError
          ? "inactive_user"
          : error instanceof SourceError
            ? error.code
            : "internal_error";
        const sqlstate = databaseErrorSqlstate(error);
        diagnose(() => emitStructuredLog({
          event: "self_queue_failed",
          ingress,
          cf_colo: cfColo,
          internal_dispatch_id: dispatchId,
          app_trace_id: appTrace?.traceId,
          app_span_id: appTrace?.spanId,
          app_parent_span_id: parent?.spanId,
          source_status: "unavailable",
          outcome: "retry",
          kind: "user",
          attempt: attempt || null,
          operation_id: operationId,
          http_status: 503,
          error_code: errorCode,
          sqlstate,
          trace_id: spanIds?.trace_id ?? null,
          span_id: spanIds?.span_id ?? null,
        }, "error"));
        return Response.json(
          { action: "retry", delaySeconds: 60, error_code: errorCode, sqlstate, internal_dispatch_id: dispatchId },
          { status: 503 },
        );
      } finally {
        await closeRuntime(runtime);
      }
    },
  );
}

export default {
  fetch: withInvocationLogBudget((request: Request, env: CloudflareRuntimeEnv, ctx: ExecutionContext) => {
    const cfColo = normalizeCfColo(request);
    if (isInternalPath(request)) {
      return handleInternalDispatch(request, env, ctx, cfColo);
    }
    // Hono routes HEAD through GET. Omit tracing from the probe's runtime and DB pool.
    const path = getPath(request);
    const probe = (request.method === "GET" || request.method === "HEAD") && path === HEALTH_PATH;
    const ingress: RequestIngress = path === "/webhooks/openai" ? "webhook" : "http";
    const tracing = probe ? undefined : diagnose(() => ctx.tracing);
    return inSpan(tracing, "memoia.http", {
      method: observedHttpMethod(request.method),
      ingress,
      cf_colo: cfColo,
    }, async (httpSpan) =>
      app.fetch(request, Object.assign(Object.create(env), {
        tracing,
        waitUntil: (work: Promise<void>) => ctx.waitUntil(work),
        httpSpan,
        cfColo,
        ingress,
      }), ctx),
    );
  }),
  queue: withInvocationLogBudget(async (
    batch: MessageBatch<Wakeup>,
    env: CloudflareRuntimeEnv,
    ctx?: ExecutionContext,
  ) => {
    const tracing = diagnose(() => ctx?.tracing);
    for (const message of batch.messages) {
      const appTrace = diagnose(() => newTrace()) ?? null;
      if (message.body?.kind !== "user") {
        emitStructuredLog({
          event: "unknown_queue_message_ignored",
          app_trace_id: appTrace?.traceId,
          app_span_id: appTrace?.spanId,
        });
        message.ack();
        continue;
      }
      const internalDispatchId = crypto.randomUUID();
      await inSpan(
        tracing,
        "memoia.queue",
        {
          kind: "user",
          internal_dispatch_id: internalDispatchId,
          "memoia.app_trace_id": appTrace?.traceId,
          "memoia.app_span_id": appTrace?.spanId,
        },
        async (span) => {
          const spanIds = span?.ids;
          let httpStatus: number | null = null;
          try {
            if (!env.SELF) {
              throw new SourceError(
                "internal_dispatch_binding_missing",
                "SELF service binding is missing",
                503,
                true,
              );
            }
            if (!hasInternalDispatchSecret(env.INTERNAL_DISPATCH_SECRET)) {
              throw new SourceError(
                "internal_dispatch_secret_missing",
                "Internal dispatch secret is missing",
                503,
                true,
              );
            }
            const signedRequest = await signInternalDispatchRequest({
              path: INTERNAL_QUEUE_PATH,
              dispatchId: internalDispatchId,
              secret: env.INTERNAL_DISPATCH_SECRET,
              body: JSON.stringify({
                messageId: message.id,
                attempts: message.attempts,
                body: message.body,
              }),
              traceparent: formatTraceparent(appTrace),
            });
            const res = await env.SELF.fetch(signedRequest);
            httpStatus = res.status;
            // Fully consume response body before releasing the subrequest.
            const rawText = await res.text();
            const parsed = diagnose(() => JSON.parse(rawText));
            if (res.ok && isRecord(parsed) && parsed.action === "ack") {
              span?.setAttributes({ http_status: res.status, outcome: "ack" });
              emitStructuredLog({
                event: "queue_self_dispatch_complete",
                internal_dispatch_id: internalDispatchId,
                http_status: res.status,
                outcome: "ack",
                ...(parsed.reason === "tombstone" ? { reason: "tombstone" } : {}),
                app_trace_id: appTrace?.traceId,
                app_span_id: appTrace?.spanId,
                trace_id: spanIds?.trace_id ?? null,
                span_id: spanIds?.span_id ?? null,
              });
              message.ack();
              return;
            }
            const errorCode = isRecord(parsed) ? safeErrorCode(parsed.error_code) : "internal_error";
            span?.setStatus({ code: "error" });
            span?.setAttributes({
              http_status: res.status,
              outcome: "retry",
              "error.code": errorCode,
            });
            diagnose(() => {
              const attempt = safeUsageValue(message.attempts);
              emitStructuredLog({
                event: "queue_message_retry",
                app_trace_id: appTrace?.traceId,
                app_span_id: appTrace?.spanId,
                internal_dispatch_id: internalDispatchId,
                source_status: "unavailable",
                outcome: "retry",
                kind: "user",
                attempt: attempt || null,
                operation_id: safeUuid(read(message.body, "operation_id")),
                http_status: res.status,
                error_code: errorCode,
                sqlstate: isRecord(parsed) ? safeSqlstate(parsed.sqlstate) : null,
                trace_id: spanIds?.trace_id ?? null,
                span_id: spanIds?.span_id ?? null,
              }, "error");
            });
            message.retry({ delaySeconds: 60 });
          } catch (error) {
            const errorCode = error instanceof SourceError ? error.code : "internal_error";
            span?.setStatus({ code: "error" });
            span?.setAttributes({
              http_status: httpStatus,
              outcome: "retry",
              "error.code": errorCode,
            });
            diagnose(() => {
              const attempt = safeUsageValue(message.attempts);
              emitStructuredLog({
                event: "queue_message_retry",
                app_trace_id: appTrace?.traceId,
                app_span_id: appTrace?.spanId,
                internal_dispatch_id: internalDispatchId,
                source_status: "unavailable",
                outcome: "retry",
                kind: "user",
                attempt: attempt || null,
                operation_id: safeUuid(read(message.body, "operation_id")),
                http_status: httpStatus,
                error_code: errorCode,
                sqlstate: databaseErrorSqlstate(error),
                trace_id: spanIds?.trace_id ?? null,
                span_id: spanIds?.span_id ?? null,
              }, "error");
            });
            message.retry({ delaySeconds: 60 });
          }
        },
      );
    }
  }),
  scheduled: withInvocationLogBudget(async (
    event: ScheduledController,
    env: CloudflareRuntimeEnv,
    ctx?: ExecutionContext,
  ) => {
    if (env.MEMOIA_WRITES_ENABLED === "false") return;
    const root = diagnose(() => newTrace());
    const schedule = event.cron === "0 0 * * *"
      ? "daily"
      : event.cron === "*/5 * * * *"
        ? "five_minutes"
        : "unknown";
    if (event.cron === "*/5 * * * *") {
      const internalDispatchId = crypto.randomUUID();
      emitStructuredLog({
        event: "cron_triggered",
        app_trace_id: root?.traceId,
        app_span_id: root?.spanId,
        internal_dispatch_id: internalDispatchId,
        schedule,
        scheduled_at_ms: event.scheduledTime,
        triggered_at_ms: Date.now(),
      });
      if (!env.SELF || !hasInternalDispatchSecret(env.INTERNAL_DISPATCH_SECRET)) {
        const errorCode = !env.SELF
          ? "internal_dispatch_binding_missing"
          : "internal_dispatch_secret_missing";
        diagnose(() => emitStructuredLog({
          event: "cron_initialization_failed",
          outcome: "error",
          internal_dispatch_id: internalDispatchId,
          app_trace_id: root?.traceId,
          app_span_id: root?.spanId,
          error_code: errorCode,
        }, "error"));
        throw new SourceError(
          errorCode,
          !env.SELF ? "SELF service binding is missing" : "Internal dispatch secret is missing",
          503,
          true,
        );
      }
      const signedRequest = await signInternalDispatchRequest({
        path: INTERNAL_SCHEDULED_PATH,
        dispatchId: internalDispatchId,
        secret: env.INTERNAL_DISPATCH_SECRET,
        body: JSON.stringify({
          cron: event.cron,
          scheduledTime: event.scheduledTime,
        }),
        traceparent: formatTraceparent(root),
      });
      const res = await env.SELF.fetch(signedRequest);
      // Fully consume response body before releasing the subrequest.
      const rawText = await res.text();
      const parsed = diagnose(() => JSON.parse(rawText));
      const errorCode = isRecord(parsed) ? safeErrorCode(parsed.error_code) : "internal_error";
      emitStructuredLog({
        event: "cron_self_dispatch_complete",
        internal_dispatch_id: internalDispatchId,
        app_trace_id: root?.traceId,
        app_span_id: root?.spanId,
        http_status: res.status,
        outcome: res.ok ? "ok" : "error",
        ...(res.ok ? {} : { error_code: errorCode }),
      }, res.ok ? "info" : "error");
      if (!res.ok) {
        throw new SourceError(
          errorCode,
          `Internal scheduled dispatch failed (${res.status})`,
          res.status >= 500 ? res.status : 500,
          true,
        );
      }
      return;
    }

    emitStructuredLog({
      event: "cron_triggered",
      app_trace_id: root?.traceId,
      app_span_id: root?.spanId,
      schedule,
      scheduled_at_ms: event.scheduledTime,
      triggered_at_ms: Date.now(),
    });
    let runtime;
    try {
      runtime = createCloudflareRuntime(
        Object.assign(Object.create(env), { tracing: diagnose(() => ctx?.tracing) }),
      );
    } catch (error) {
      diagnose(() => emitStructuredLog({
        event: "cron_initialization_failed",
        outcome: "error",
        app_trace_id: root?.traceId,
        app_span_id: root?.spanId,
        error_code: error instanceof SourceError ? error.code : "internal_error",
      }, "error"));
      throw error;
    }
    try {
      if (event.cron === "0 0 * * *") {
        await cronJob(runtime.tracing, "usage_cleanup", root, () => purgeExpiredUsage(runtime.db));
      }
    } finally {
      await closeRuntime(runtime);
    }
  }),
} satisfies ExportedHandler<CloudflareRuntimeEnv, Wakeup>;
