/** Workers own invocation pools; Node injects its process pool. Model waits hold no SQL transaction. */
import { Database, type Sql } from "./db.js";
import { SourceError } from "./errors.js";
import { readServiceConfig } from "./config.js";
import { normalizeUsageTag } from "./usage.js";

export type Wakeup =
  | { kind: "user"; user_id: string; project_id: string }
  | {
      kind: "flush";
      operation_id: string;
      user_id: string;
      project_id: string;
    }
  | {
      kind: "fact_flush";
      operation_id: string;
      user_id: string;
      project_id: string;
    };
export interface MaintenanceWakeup {
  send(message: Wakeup, delaySeconds: number): Promise<void>;
}
export interface RuntimeEnv
  extends Partial<
    Pick<CloudflareBindings, "MAINTENANCE_ENABLED" | "MEMOIA_WRITES_ENABLED">
  > {
  DATABASE_URL?: string;
  OPENAI_API_KEY: string;
  OPENAI_BASE_URL?: string;
  OPENAI_WEBHOOK_SECRET?: string;
  EMBEDDING_API_KEY?: string;
  EMBEDDING_BASE_URL?: string;
  ACCESS_TOKEN?: string;
  PROJECT_ID?: string;
  ADMIN_URL?: string;
  ADMIN_TOKEN?: string;
  MEMOIA_CONFIG?: string;
  MEMOIA_HEALTHCHECK_DB_TRACE?: string;
  tracing?: Tracing;
}
export interface Runtime {
  db: Database;
  ownsDatabase?: boolean;
  maintenanceWakeup?: MaintenanceWakeup;
  waitUntil?: (work: Promise<void>) => void;
  /** Optional asynchronous background starter used by Node worker auto-seal so slow POSTs never stall Queue polling. */
  scheduleBackgroundStart?: (taskId: string) => void;
  modelFetch?: typeof fetch;
  // Check the prepared request before releasing the database connection.
  startModelRequest?: (tx: Sql) => Promise<boolean>;
  // Read-only checks own their database query and finish after its connection returns.
  checkModelRequest?: () => Promise<boolean>;
  env: RuntimeEnv;
  deadline: number;
  signal?: AbortSignal;
  tracing?: Tracing;
  operationId?: string;
  usageTag?: string;
  retrievalUsageWrites?: Promise<void>[];
  /** Optional handler invoked by POST /webhooks/openai after raw-body signature verification. */
  backgroundWebhook?: (params: {
    rawBody: string;
    headers: Headers;
    webhookSecret: string | undefined;
  }) => Promise<{ status: number; body: Record<string, unknown> }>;
}
export function usesOpenAIBaseUrl(base: string | undefined): boolean {
  if (base === undefined) return true;
  try {
    const href = new URL(base).href;
    return (
      href === "https://api.openai.com/v1" ||
      href === "https://api.openai.com/v1/"
    );
  } catch {
    return false;
  }
}
export function createRuntime(
  env: RuntimeEnv,
  signal?: AbortSignal,
  database?: Database,
): Runtime {
  readServiceConfig(env.MEMOIA_CONFIG);
  let db = database;
  if (!db) {
    const connection = env.DATABASE_URL;
    if (!connection)
      throw new SourceError(
        "database_unavailable",
        "Database binding is missing",
        503,
        true,
      );
    db = new Database(connection, { tracing: env.tracing });
  }
  return {
    db,
    ownsDatabase: !database,
    env,
    signal,
    tracing: env.tracing,
    deadline: Date.now() + 780_000,
  };
}
export async function closeRuntime(runtime: Runtime): Promise<void> {
  if (runtime.ownsDatabase !== false) await runtime.db.close();
}
export function withUsageTag(runtime: Runtime, usageTag: unknown): Runtime {
  const normalized = normalizeUsageTag(usageTag);
  return normalized ? { ...runtime, usageTag: normalized } : runtime;
}
export function assertRunning(runtime: Runtime, reserveMs = 0): void {
  if (runtime.signal?.aborted || Date.now() + reserveMs >= runtime.deadline)
    throw new SourceError(
      "execution_deadline",
      "Execution no longer has a valid time budget",
      503,
      true,
    );
}
