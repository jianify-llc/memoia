import { createRuntime, type Runtime, type RuntimeEnv } from "./runtime.js";

export interface CloudflareRuntimeEnv extends RuntimeEnv {
  waitUntil?: Runtime["waitUntil"];
  HYPERDRIVE?: { connectionString: string };
  MAINTENANCE_QUEUE?: Pick<CloudflareBindings["MAINTENANCE_QUEUE"], "send">;
  SELF?: Pick<Fetcher, "fetch">;
  INTERNAL_DISPATCH_SECRET?: string;
}

/** Cloudflare owns queue bindings; model requests use native fetch directly. */
export function createCloudflareRuntime(
  env: CloudflareRuntimeEnv,
  signal?: AbortSignal,
) {
  const runtime = createRuntime(
    Object.assign(Object.create(env), {
      // Shadow a Node URL on the inherited environment. Workers require Hyperdrive.
      DATABASE_URL: env.HYPERDRIVE?.connectionString,
    }),
    signal,
  );
  const queue = env.MAINTENANCE_QUEUE;
  if (queue)
    runtime.maintenanceWakeup = {
      async send(message, delaySeconds) {
        await queue.send(message, { delaySeconds });
      },
    };
  runtime.waitUntil = env.waitUntil;
  return runtime;
}
