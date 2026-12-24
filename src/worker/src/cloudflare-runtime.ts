import { createRuntime, usesOpenAIBaseUrl, type Runtime, type RuntimeEnv } from "./runtime.js";
import { SourceError } from "./errors.js";
import { isValidResponseId } from "./openai-background.js";

export interface CloudflareRuntimeEnv extends RuntimeEnv {
  waitUntil?: Runtime["waitUntil"];
  HYPERDRIVE?: { connectionString: string };
  MAINTENANCE_QUEUE?: Pick<CloudflareBindings["MAINTENANCE_QUEUE"], "send">;
  OPENAI_TRANSPORT?: string;
  OPENAI_RELAY?: Pick<CloudflareBindings["OPENAI_RELAY"], "fetch">;
  SELF?: Pick<Fetcher, "fetch">;
  INTERNAL_DISPATCH_SECRET?: string;
}

/** Cloudflare owns queue and relay bindings; the model client receives a fetch function. */
export function createCloudflareRuntime(
  env: CloudflareRuntimeEnv,
  signal?: AbortSignal,
) {
  const relay = env.OPENAI_RELAY;
  const usesRelay = env.OPENAI_TRANSPORT === "vpc";
  if (env.OPENAI_TRANSPORT !== undefined && (!usesRelay || !relay))
    throw new SourceError(
      "model_configuration_rejected",
      "OpenAI relay binding is invalid",
      503,
    );
  if (usesRelay && !usesOpenAIBaseUrl(env.OPENAI_BASE_URL))
    throw new SourceError(
      "model_configuration_rejected",
      "OpenAI relay requires the OpenAI API base URL",
      503,
    );
  const runtime = createRuntime(
    Object.assign(Object.create(env), {
      // Shadow a Node URL on the inherited environment. Workers require Hyperdrive.
      DATABASE_URL: env.HYPERDRIVE?.connectionString,
    }),
    signal,
  );
  if (usesRelay && relay) {
    runtime.modelFetch = async (input, init) => {
      const rawInput =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      // Reject encoded slashes/dots or literal traversal segments before URL normalization.
      if (/(?:^|\/)\.\.(?:\/|$|\?|#)|%2e%2e|%2f|%5c|\\/i.test(rawInput)) {
        throw new SourceError(
          "model_configuration_rejected",
          "OpenAI relay request is not allowed",
          503,
        );
      }
      const request = new Request(input instanceof URL ? input.href : input, {
        ...init,
        redirect: "manual",
      });
      const url = new URL(request.url);
      const segments = url.pathname.split("/");
      // Exact allowlist: POST /v1/responses, POST /v1/embeddings,
      // GET /v1/responses/<valid_resp_id>, POST /v1/responses/<valid_resp_id>/cancel.
      const allowedRequest =
        (request.method === "POST" &&
          (url.pathname === "/v1/responses" || url.pathname === "/v1/embeddings")) ||
        (request.method === "GET" &&
          segments.length === 4 &&
          segments[1] === "v1" &&
          segments[2] === "responses" &&
          isValidResponseId(segments[3])) ||
        (request.method === "POST" &&
          segments.length === 5 &&
          segments[1] === "v1" &&
          segments[2] === "responses" &&
          isValidResponseId(segments[3]) &&
          segments[4] === "cancel");
      if (
        url.origin !== "https://api.openai.com" ||
        url.username ||
        url.password ||
        !allowedRequest
      )
        throw new SourceError(
          "model_configuration_rejected",
          "OpenAI relay request is not allowed",
          503,
        );
      // The VPC binding selects the destination. Preserve the request stream and signal.
      return relay.fetch(
        new Request(
          `http://openai-relay.internal${url.pathname}${url.search}`,
          request,
        ),
      );
    };
  }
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
