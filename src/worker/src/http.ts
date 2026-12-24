import { Hono, type Context } from "hono";
import { matchedRoutes } from "hono/route";
import pg from "pg";
import type { Runtime, RuntimeEnv } from "./runtime";
import { closeRuntime } from "./runtime";
import { ExpiredAppendInputs, SourceError } from "./errors";
import { databaseErrorSqlstate, InactiveUserError, LeaseLostError } from "./db";
import { authenticate, allows, requiredScope, type Principal } from "./auth";
import * as management from "./management";
import * as retrieval from "./retrieval";
import { parseImportMetadata } from "./canonical";
import { listUsageEvents } from "./usage";
import { newTrace, parseTraceparent, withAppTrace, type TraceContext } from "./app-trace";
import {
  diagnose, emitStructuredLog, observedHttpMethod, safeProjectId, safeUsageValue, safeUuid, withInvocationLogBudget,
  type SpanAttributes, type SpanHandle,
} from "./telemetry";
import type { RequestIngress } from "./internal-dispatch";
// Generated from the checked-in OpenAPI contract, shared with the SDK.
// @ts-ignore standalone generated JavaScript
import * as generated from "../../../sdks/typescript/src/generated/validators.js";

const factApi = () => import("./facts");
const maintenanceApi = () => import("./maintenance");

type Env = {
  Bindings: RuntimeEnv & {
    httpSpan?: SpanHandle;
    cfColo?: string;
    ingress?: RequestIngress;
  };
  Variables: {
    runtime: Runtime;
    principal: Principal;
    requestBody: string;
    requestObservation: {
      serverId: string;
      upstreamId?: string;
      query: SpanAttributes;
      userId?: string;
      operationId?: string;
      errorCode?: string;
      appTrace?: TraceContext;
      parentSpanId?: string;
      ray?: string;
      cfColo?: string;
      ingress: RequestIngress;
    };
  };
};
type C = any;
export const HEALTH_PATH = "/api/healthcheck";
type Validator = (value: unknown) => boolean;
const validators = generated as unknown as Record<string, Validator>;
const invalid = (): never => {
  throw new SourceError(
    "invalid_request",
    "Request validation failed",
    422,
    false,
  );
};
function check(name: string, value: unknown): any {
  const validator = validators[`validate${name}`];
  if (!validator || !validator(value)) invalid();
  return value;
}
function pathUuid(c: C, name: string): string {
  const value = safeUuid(c.req.param(name)) ?? invalid();
  const observation = c.get("requestObservation");
  if (name === "user_id") observation.userId = value;
  if (name === "operation_id") observation.operationId = value;
  return value;
}
function scope(c: C) {
  return {
    userId: pathUuid(c, "user_id"),
    projectId: c.get("principal").projectId,
  };
}
async function readRequestBody(request: Request): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  if (reader)
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 2 * 1024 * 1024) {
          await reader.cancel().catch(() => {});
          throw new SourceError(
            "body_too_large",
            "Request body exceeds 2 MiB",
            413,
            false,
          );
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
  const buffer = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(buffer);
}
function body(c: C, name: string): any {
  const rawText = c.get("requestBody") ?? "";
  let value: any;
  try {
    value = JSON.parse(rawText);
  } catch {
    return invalid();
  }
  check(name, value);
  if (name === "Import")
    try {
      value.metadata = parseImportMetadata(rawText);
    } catch {
      return invalid();
    }
  for (const key of [
    "ids",
    "exclude_ids",
    "fact_ids",
    "exclude_fact_ids",
    "exclude_event_ids",
    "exclude_profile_ids",
  ])
    if (Array.isArray(value[key]))
      value[key] = value[key].map((id: string) => id.toLowerCase());
  for (const [a, b] of [
    ["recorded_after", "recorded_before"],
    ["created_after", "created_before"],
    ["event_after", "event_before"],
  ])
    if (
      value[a] != null &&
      value[b] != null &&
      (a.startsWith("event_")
        ? value[a] > value[b]
        : Date.parse(value[a]) > Date.parse(value[b]))
    )
      invalid();
  return value;
}
function page(c: C, defaults: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const raw = c.req.query(key);
    const n = raw === undefined ? fallback : Number(raw);
    if (
      !Number.isInteger(n) ||
      n <
        (key === "limit" || key === "last_days" || key === "time_range_in_days"
          ? 1
          : 0) ||
      (key === "limit" && n > 100) ||
      (key === "last_days" && n > 365) ||
      (key === "time_range_in_days" && n > 36500)
    )
      invalid();
    out[key] = n;
    if (raw !== undefined) c.get("requestObservation").query[key] = safeUsageValue(n);
  }
  return out;
}
function queryIdentifier(c: C, key: "blob_id" | "source_id" | "idempotency_key", value: string) {
  const query = c.get("requestObservation").query;
  const id = safeUuid(value);
  if (id) query[key] = id;
  else query[`has_${key}`] = true;
  return value;
}
function receipt(c: C, result: any) {
  const id = diagnose(() => safeUuid(result.operation_id ?? result.id));
  if (id) c.get("requestObservation").operationId = id;
  return c.json(
    result,
    ["processing", "staged"].includes(result.status) ? 202 : 200,
  );
}

function errorResponse(error: Error, c: Context<Env>) {
  let detail: { code: string; message: string; retryable: boolean; append_operation_ids?: string[] };
  let status: number;
  if (error instanceof SourceError) {
    detail = {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error instanceof ExpiredAppendInputs && {
        append_operation_ids: error.appendOperationIds,
      }),
    };
    status = error.status;
  } else if (error instanceof LeaseLostError) {
    detail = { code: "lease_lost", message: "User memory is being modified", retryable: true };
    status = 409;
  } else if (error instanceof InactiveUserError) {
    detail = { code: "user_not_found", message: "User not found", retryable: false };
    status = 404;
  } else {
    detail = { code: "internal_error", message: "Service unavailable", retryable: true };
    status = 500;
  }
  c.get("requestObservation").errorCode = detail.code;
  return c.json({ detail }, status as any);
}

function responseRequestId(c: Context<Env>, route: string): string {
  const { serverId, upstreamId } = c.get("requestObservation");
  const status = c.res.status;
  if (c.get("principal") && c.req.method !== "OPTIONS" && route !== "unknown" && status !== 401 && status !== 403)
    return upstreamId ?? serverId;
  return serverId;
}

function observeResponse(c: Context<Env>, route: string, requestId: string, startedAt: number | undefined) {
  const observation = c.get("requestObservation");
  const status = c.res.status;
  const outcome = status >= 500 ? "http_error" : status >= 400 ? "rejected" : "ok";
  const errorCode = observation.errorCode ??
    (status === 404 ? "not_found" : status >= 400 ? `http_${status}` : undefined);
  const projectId = safeProjectId(c.get("principal")?.projectId);
  const span = c.env?.httpSpan;
  diagnose(() => span?.setAttributes({
    "http.route": route,
    "http.response.status_code": status,
    "memoia.request_id": requestId,
    "memoia.app_trace_id": observation.appTrace?.traceId,
    "memoia.app_span_id": observation.appTrace?.spanId,
    "memoia.app_parent_span_id": observation.parentSpanId,
    "memoia.project_id": projectId,
    "memoia.operation_id": observation.operationId,
    cf_colo: observation.cfColo,
    ingress: observation.ingress,
    "error.code": errorCode,
    outcome,
  }));

  const error = c.error;
  const errorName = error instanceof pg.DatabaseError ? "DatabaseError"
    : error instanceof SourceError ? "SourceError"
    : error instanceof LeaseLostError ? "LeaseLostError"
    : error instanceof TypeError ? "TypeError"
    : error ? "Error" : null;
  emitStructuredLog({
    event: status >= 400 ? "http_request_error" : "http_request_complete",
    occurred_at_ms: Date.now(),
    request_id: requestId,
    app_trace_id: observation.appTrace?.traceId,
    app_span_id: observation.appTrace?.spanId,
    app_parent_span_id: observation.parentSpanId,
    app_trace_flags: observation.appTrace?.traceFlags,
    cf_ray: observation.ray,
    cf_colo: observation.cfColo,
    ingress: observation.ingress,
    trace_id: span?.ids.trace_id ?? null,
    span_id: span?.ids.span_id ?? null,
    method: observedHttpMethod(c.req.method),
    route,
    http_status: status,
    outcome,
    error_code: errorCode,
    error_name: errorName,
    sqlstate: databaseErrorSqlstate(error),
    duration_ms: startedAt === undefined ? null : Math.max(0, Math.round(performance.now() - startedAt)),
    operation_id: observation.operationId,
  }, status >= 400 ? "error" : "info");
}

export function createApp(
  createRuntime: (env: RuntimeEnv, signal?: AbortSignal) => Runtime,
) {
  const app = new Hono<Env>();
  app.onError(errorResponse);
  app.use((c, next) => withInvocationLogBudget(async () => {
    const startedAt = diagnose(() => performance.now());
    const parent = diagnose(() => parseTraceparent(c.req.raw.headers.get("traceparent"))) ?? null;
    const ray = diagnose(() => c.req.raw.headers.get("cf-ray"));
    c.set("requestObservation", {
      serverId: crypto.randomUUID(), query: {}, appTrace: diagnose(() => newTrace(parent)),
      parentSpanId: parent?.spanId,
      ray: ray && /^[a-zA-Z0-9-]{1,64}$/.test(ray) ? ray : undefined,
      cfColo: c.env?.cfColo,
      ingress: c.env?.ingress ?? (c.req.path === "/webhooks/openai" ? "webhook" : "http"),
    });
    try {
      await withAppTrace(c.get("requestObservation").appTrace ?? null, next);
    } catch (error) {
      // Hono sends Error instances to onError and rethrows other thrown values.
      c.error = error instanceof Error ? error : new Error();
      c.res = errorResponse(c.error, c);
    }
    const route = diagnose(() => matchedRoutes(c).find(
      ({ method, path }) => method !== "ALL" && !path.includes("*"),
    )?.path) ?? "unknown";
    const requestId = responseRequestId(c, route);
    c.header("X-Request-Id", requestId);
    if (c.req.path === HEALTH_PATH && c.res.status === 200) return;
    diagnose(() => observeResponse(c, route, requestId, startedAt));
  })());
  // Independent of /api/* Bearer auth: verifies raw body against OPENAI_WEBHOOK_SECRET.
  app.post("/webhooks/openai", async (c) => {
    const rawBody = await readRequestBody(c.req.raw);
    const runtime = createRuntime(c.env, c.req.raw.signal);
    try {
      const secret = runtime.env.OPENAI_WEBHOOK_SECRET;
      if (runtime.backgroundWebhook) {
        const result = await runtime.backgroundWebhook({
          rawBody,
          headers: c.req.raw.headers,
          webhookSecret: secret,
        });
        return c.json(result.body, result.status as any);
      }
      const { handleDefaultBackgroundWebhook } = await import("./background-runtime.js");
      const result = await handleDefaultBackgroundWebhook(runtime, rawBody, c.req.raw.headers);
      return c.json(result.body, result.status as any);
    } finally {
      await closeRuntime(runtime);
    }
  });
  app.use("/api/*", async (c, next) => {
    const runtime = createRuntime(c.env, c.req.raw.signal);
    if (runtime.waitUntil) runtime.retrievalUsageWrites = [];
    try {
      const deadlineHeader = c.req.header("X-Memoia-Deadline-Ms");
      if (deadlineHeader !== undefined) {
        const value = Number(deadlineHeader);
        if (!Number.isSafeInteger(value) || value <= 0)
          throw new SourceError(
            "invalid_request",
            "Invalid execution deadline",
            422,
            false,
          );
        runtime.deadline = Math.min(runtime.deadline, Date.now() + value);
      }
      c.set("runtime", runtime);
      if (c.req.path !== HEALTH_PATH) {
        const principal = await authenticate(
          runtime.db,
          c.req.header("Authorization") ?? null,
          runtime.env.ACCESS_TOKEN,
        );
        if (!principal)
          throw new SourceError("unauthorized", "Unauthorized", 401, false);
        c.set("principal", principal);
        c.get("requestObservation").upstreamId = diagnose(() => {
          const id = c.req.header("X-Request-Id");
          return id && /^[A-Za-z0-9._:-]{1,64}$/.test(id) ? id : undefined;
        });
        if (!allows(principal, requiredScope(c.req.method, c.req.path)))
          throw new SourceError(
            "scope_required",
            "API key lacks required scope",
            403,
            false,
          );
        if (
          runtime.env.MEMOIA_WRITES_ENABLED === "false" &&
          requiredScope(c.req.method, c.req.path) !== "read"
        )
          throw new SourceError(
            "maintenance_mode",
            "Memory writes are paused for coordinated maintenance",
            503,
            true,
          );
      }
      if (
        ["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method) &&
        c.req.raw.body
      ) {
        c.set("requestBody", await readRequestBody(c.req.raw));
      }
      await next();
    } finally {
      const usageWrites = runtime.retrievalUsageWrites;
      if (usageWrites?.length && runtime.waitUntil) {
        // The response no longer needs this connection pool. Finish known usage before closing it.
        runtime.waitUntil(
          Promise.allSettled(usageWrites).then(() => closeRuntime(runtime)),
        );
      } else {
        await closeRuntime(runtime);
      }
    }
  });
  const runtime = (c: C): Runtime => c.get("runtime");
  const principal = (c: C): Principal => c.get("principal");
  app.get(HEALTH_PATH, async (c) => {
    const { db, env, tracing } = runtime(c);
    // The optional Test diagnostic annotates an existing trace without opening a Span.
    const diagnosticTrace = env.MEMOIA_HEALTHCHECK_DB_TRACE === "true"
      ? tracing ?? diagnose(() => (c.executionCtx as ExecutionContext).tracing) : undefined;
    if (diagnosticTrace) {
      const {
        rows: [backend],
      } = await db.query<{
        pid: number;
        started_at_ms: number;
      }>(
        `SELECT pg_backend_pid() AS pid,
                (EXTRACT(EPOCH FROM backend_start) * 1000)::double precision AS started_at_ms
           FROM pg_catalog.pg_stat_activity
          WHERE pid = pg_backend_pid()`,
        undefined,
        "healthcheck",
      );
      if (backend) {
        try {
          diagnosticTrace.getActiveSpan()?.setAttributes({
            "memoia.db.backend_pid": backend.pid,
            "memoia.db.backend_started_at_ms": Math.trunc(
              backend.started_at_ms,
            ),
          });
        } catch {}
      }
    } else {
      await db.query("SELECT 1", undefined, "healthcheck");
    }
    return c.json({ status: "ok" });
  });
  app.get("/api/project/identity", (c) =>
    c.json({ project_id: principal(c).projectId }),
  );
  app.get("/api/projects", async (c) => {
    const p = page(c, { limit: 50, offset: 0 });
    return c.json(
      await management.listProjects(
        runtime(c).db,
        principal(c),
        p.limit,
        p.offset,
      ),
    );
  });
  app.post("/api/projects", async (c) =>
    c.json(
      await management.createProject(
        runtime(c).db,
        principal(c),
        body(c, "ProjectCreate").project_id,
      ),
      201,
    ),
  );
  app.patch("/api/projects/:project_id", async (c) =>
    c.json(
      await management.updateProject(
        runtime(c).db,
        principal(c),
        c.req.param("project_id"),
        body(c, "ProjectUpdate").status,
      ),
    ),
  );
  app.get("/api/projects/:project_id/keys", async (c) => {
    const p = page(c, { limit: 50, offset: 0 });
    return c.json(
      await management.listKeys(
        runtime(c).db,
        principal(c),
        c.req.param("project_id"),
        p.limit,
        p.offset,
      ),
    );
  });
  app.post("/api/projects/:project_id/keys", async (c) =>
    c.json(
      await management.createKey(
        runtime(c).db,
        principal(c),
        c.req.param("project_id"),
        body(c, "KeyCreate"),
      ),
      201,
    ),
  );
  app.delete("/api/projects/:project_id/keys/:key_id", async (c) => {
    await management.revokeKey(
      runtime(c).db,
      principal(c),
      c.req.param("project_id"),
      pathUuid(c, "key_id"),
    );
    return c.body(null, 204);
  });
  app.post("/api/projects/:project_id/legacy-token/rotate", async (c) =>
    c.json(
      await management.rotateLegacyToken(
        runtime(c).db,
        principal(c),
        c.req.param("project_id"),
      ),
    ),
  );
  app.post("/api/users", async (c) =>
    c.json(
      await management.createUser(
        runtime(c).db,
        principal(c).projectId,
        body(c, "UserInput"),
      ),
      201,
    ),
  );
  app.get("/api/users", async (c) => {
    const p = page(c, { limit: 10, offset: 0 });
    const search = c.req.query("search");
    const orderBy = c.req.query("order_by") ?? "updated_at";
    const desc = c.req.query("order_desc") ?? "true";
    const query = c.get("requestObservation").query;
    query.has_search = search !== undefined;
    if (
      (search?.length ?? 0) > 256 ||
      !["updated_at", "profile_count", "event_count"].includes(orderBy) ||
      !["true", "false"].includes(desc)
    )
      invalid();
    query.order_by = orderBy;
    query.order_desc = desc === "true";
    return c.json(
      await management.listUsers(runtime(c).db, principal(c).projectId, {
        search: search ?? "",
        orderBy: orderBy as any,
        descending: desc === "true",
        limit: p.limit,
        offset: p.offset,
      }),
    );
  });
  app.get("/api/users/:user_id", async (c) =>
    c.json(await management.getUser(runtime(c).db, scope(c))),
  );
  app.delete("/api/users/:user_id", async (c) =>
    c.json(await (await factApi()).forgetUser(runtime(c), scope(c))),
  );
  app.post("/api/users/:user_id/blobs", async (c) =>
    receipt(
      c,
      await (
        await factApi()
      ).stageImport(runtime(c), scope(c), body(c, "Import")),
    ),
  );
  const flushFactBlob = async (c: C, blobId: string) =>
    receipt(c, await (await import("./fact-flush.js")).flushBlob(
      runtime(c), scope(c), blobId, body(c, "FactFlushInput"),
    ));
  app.post("/api/users/:user_id/blobs/flush", (c) =>
    flushFactBlob(c, queryIdentifier(c, "blob_id", check("FactFlushQuery", c.req.query()).blob_id)),
  );
  app.post("/api/users/:user_id/blobs/:blob_id/flush", (c) =>
    flushFactBlob(c, c.req.param("blob_id")),
  );
  app.get("/api/users/:user_id/operations", async (c) => {
    const p = page(c, { limit: 50, offset: 0 });
    return c.json({
      operations: await (
        await factApi()
      ).listOperations(runtime(c), scope(c), p.limit, p.offset),
    });
  });
  const operationByKey = async (c: C, key: string) => {
    const result = await (await factApi()).getOperation(runtime(c), scope(c), { key });
    const id = safeUuid(result.operation_id);
    if (id) c.get("requestObservation").operationId = id;
    return c.json(result);
  };
  app.get("/api/users/:user_id/operations/by-key", (c) =>
    operationByKey(c, queryIdentifier(c, "idempotency_key", check("OperationKeyQuery", c.req.query()).idempotency_key)),
  );
  app.get("/api/users/:user_id/operations/by-key/:key", (c) =>
    operationByKey(c, c.req.param("key")),
  );
  app.get("/api/users/:user_id/operations/:operation_id", async (c) =>
    c.json(
      await (
        await factApi()
      ).getOperation(runtime(c), scope(c), {
        operationId: pathUuid(c, "operation_id"),
      }),
    ),
  );
  app.post("/api/users/:user_id/operations/:operation_id/retry", async (c) =>
    receipt(
      c,
      await (
        await factApi()
      ).retryOperation(runtime(c), scope(c), pathUuid(c, "operation_id")),
    ),
  );
  app.get("/api/users/:user_id/maintenance", async (c) =>
    c.json(await (await maintenanceApi()).getStatus(runtime(c), scope(c))),
  );
  app.post("/api/users/:user_id/flush", async (c) => {
    const input = body(c, "FlushInput");
    return receipt(
      c,
      await (
        await maintenanceApi()
      ).flush(
        runtime(c),
        scope(c),
        input.idempotency_key,
        input.usage_tag,
      ),
    );
  });
  app.get("/api/users/:user_id/sources", async (c) => {
    const p = page(c, { limit: 50, offset: 0 });
    return c.json({
      sources: await (
        await factApi()
      ).listSources(runtime(c), scope(c), p.limit, p.offset),
    });
  });
  const sourceDetail = async (c: C, sourceId: string) => {
    const p = page(c, {
      limit: 50,
      message_offset: 0,
      blob_offset: 0,
      evidence_offset: 0,
    });
    return c.json(await (await factApi()).getSource(runtime(c), scope(c), sourceId, {
      limit: p.limit,
      messageOffset: p.message_offset,
      blobOffset: p.blob_offset,
      evidenceOffset: p.evidence_offset,
    }));
  };
  const sourceQueryId = (c: C) => queryIdentifier(c, "source_id",
    check("SourceIdQuery", { source_id: c.req.query("source_id") }).source_id);
  app.get("/api/users/:user_id/sources/detail/by-id", (c) => sourceDetail(c, sourceQueryId(c)));
  app.get("/api/users/:user_id/sources/:source_id", (c) => sourceDetail(c, c.req.param("source_id")));
  const removeMessages = async (c: C, sourceId: string) =>
    receipt(c, await (await factApi()).deleteMessages(runtime(c), scope(c), sourceId, body(c, "MessageDeletion")));
  app.delete("/api/users/:user_id/sources/messages/by-id", (c) => removeMessages(c, sourceQueryId(c)));
  app.delete("/api/users/:user_id/sources/:source_id/messages", (c) => removeMessages(c, c.req.param("source_id")));
  const blobDetail = async (c: C, blobId: string) =>
    c.json(await (await factApi()).getBlob(runtime(c), scope(c), blobId));
  app.get("/api/users/:user_id/blobs/detail/by-id", (c) =>
    blobDetail(c, queryIdentifier(c, "blob_id", check("BlobIdQuery", c.req.query()).blob_id)));
  app.get("/api/users/:user_id/blobs/:blob_id", (c) => blobDetail(c, c.req.param("blob_id")));
  app.put("/api/users/:user_id/facts/:fact_id", async (c) =>
    receipt(
      c,
      await (
        await factApi()
      ).updateFact(
        runtime(c),
        scope(c),
        pathUuid(c, "fact_id"),
        body(c, "UpdateFact"),
      ),
    ),
  );
  app.delete("/api/users/:user_id/facts/:fact_id", async (c) =>
    receipt(
      c,
      await (
        await factApi()
      ).deleteFact(
        runtime(c),
        scope(c),
        pathUuid(c, "fact_id"),
        body(c, "DeleteFact"),
      ),
    ),
  );
  app.get("/api/users/:user_id/history", async (c) => {
    const p = page(c, { limit: 50, offset: 0 });
    return c.json({
      entries: await (
        await factApi()
      ).getHistory(runtime(c), scope(c), p.limit, p.offset),
    });
  });
  app.get("/api/users/:user_id/profiles", async (c) =>
    c.json(await retrieval.getProfiles(runtime(c), scope(c))),
  );
  app.post("/api/users/:user_id/profiles", async (c) =>
    c.json(
      await management.addProfile(
        runtime(c).db,
        scope(c),
        body(c, "ProfileInput"),
      ),
      201,
    ),
  );
  app.get("/api/users/:user_id/profiles/:profile_id", async (c) =>
    c.json(await retrieval.getProfile(runtime(c), scope(c), pathUuid(c, "profile_id"))),
  );
  app.patch("/api/users/:user_id/profiles/:profile_id", async (c) => {
    await management.updateProfile(
      runtime(c).db,
      scope(c),
      pathUuid(c, "profile_id"),
      body(c, "ProfileInput"),
    );
    return c.body(null, 204);
  });
  app.delete("/api/users/:user_id/profiles/:profile_id", async (c) => {
    await management.deleteProfile(
      runtime(c).db,
      scope(c),
      pathUuid(c, "profile_id"),
    );
    return c.body(null, 204);
  });
  app.get("/api/users/:user_id/events", async (c) => {
    const p = page(c, { limit: 10, time_range_in_days: 360 });
    return c.json(
      await retrieval.getEvents(
        runtime(c),
        scope(c),
        p.limit,
        p.time_range_in_days,
      ),
    );
  });
  app.post("/api/users/:user_id/events", async (c) =>
    c.json(await management.addEvent(runtime(c), scope(c), body(c, "EventInput")), 201),
  );
  app.get("/api/users/:user_id/events/:event_id", async (c) =>
    c.json(await retrieval.getEvent(runtime(c), scope(c), pathUuid(c, "event_id"))),
  );
  app.patch("/api/users/:user_id/events/:event_id", async (c) => {
    await management.updateEvent(runtime(c), scope(c), pathUuid(c, "event_id"), body(c, "EventPatch"));
    return c.body(null, 204);
  });
  app.delete("/api/users/:user_id/events/:event_id", async (c) => {
    await management.deleteEvent(
      runtime(c).db,
      scope(c),
      pathUuid(c, "event_id"),
    );
    return c.body(null, 204);
  });
  app.post("/api/users/:user_id/facts/query", async (c) =>
    c.json(
      await retrieval.queryFacts(
        runtime(c),
        scope(c),
        body(c, "FactQuery"),
      ),
    ),
  );
  app.post("/api/users/:user_id/events/query", async (c) =>
    c.json(
      await retrieval.queryEvents(
        runtime(c),
        scope(c),
        body(c, "EventQuery"),
      ),
    ),
  );
  app.post("/api/users/:user_id/profiles/query", async (c) =>
    c.json(
      await retrieval.queryProfiles(
        runtime(c),
        scope(c),
        body(c, "ProfileQuery"),
      ),
    ),
  );
  app.post("/api/users/:user_id/profiles/batch", async (c) =>
    c.json(
      await retrieval.queryProfilesBatch(
        runtime(c),
        scope(c),
        body(c, "ProfileBatchQuery"),
      ),
    ),
  );
  app.post("/api/users/:user_id/search", async (c) =>
    c.json(
      await retrieval.search(
        runtime(c),
        scope(c),
        body(c, "SearchInput"),
      ),
    ),
  );
  app.post("/api/users/:user_id/context", async (c) =>
    c.json(
      await retrieval.context(
        runtime(c),
        scope(c),
        body(c, "ContextInput"),
      ),
    ),
  );
  app.get("/api/project/config", async (c) =>
    c.json(await retrieval.getConfig(runtime(c), principal(c).projectId)),
  );
  app.patch("/api/project/config", async (c) => {
    await retrieval.updateConfig(
      runtime(c),
      principal(c).projectId,
      body(c, "Config"),
    );
    return c.body(null, 204);
  });
  app.get("/api/project/usage", async (c) => {
    const p = page(c, { last_days: 7 });
    return c.json(
      await retrieval.getUsage(runtime(c), principal(c).projectId, p.last_days),
    );
  });
  app.get("/api/project/usage/events", async (c) => {
    const limit = page(c, { limit: 100 }).limit;
    const date = c.req.query("date");
    const userId = c.req.query("user_id");
    const cursor = c.req.query("cursor");
    const query = c.get("requestObservation").query;
    query.has_cursor = cursor !== undefined;
    check("UsageEventsQuery", { date, limit, user_id: userId, cursor });
    const [time, id, extra] = cursor?.split("/") ?? [];
    if (
      cursor &&
      (!time ||
        !id ||
        extra !== undefined ||
        !safeUuid(id) ||
        !Number.isFinite(Date.parse(time)) ||
        new Date(time).toISOString() !== time ||
        !time.startsWith(`${date}T`))
    )
      invalid();
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) query.date = date;
    query.query_user_id = safeUuid(userId);
    return c.json(
      await listUsageEvents(
        runtime(c),
        principal(c).projectId,
        date!,
        limit,
        userId?.toLowerCase(),
        time && id ? { time, id } : undefined,
      ),
    );
  });
  return app;
}
