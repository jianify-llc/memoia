import { getPath } from "hono/utils/url";
import { SourceError } from "./errors.js";
import { diagnose } from "./telemetry.js";
import type { TraceContext } from "./app-trace.js";

export const INTERNAL_DISPATCH_HOST = "memoia-self.internal";
export const INTERNAL_DISPATCH_ORIGIN = `https://${INTERNAL_DISPATCH_HOST}`;
export const INTERNAL_PREFIX = "/_internal/";
export const INTERNAL_SCHEDULED_PATH = "/_internal/scheduled";
export const INTERNAL_QUEUE_PATH = "/_internal/queue";

export const INTERNAL_TS_HEADER = "X-Memoia-Internal-Ts";
export const INTERNAL_DISPATCH_ID_HEADER = "X-Memoia-Internal-Dispatch-Id";
export const INTERNAL_SIG_HEADER = "X-Memoia-Internal-Sig";

export const INTERNAL_MAX_SKEW_MS = 60_000;
export const INTERNAL_MAX_BODY_BYTES = 64 * 1024;

export type InternalDispatchPath =
  | typeof INTERNAL_SCHEDULED_PATH
  | typeof INTERNAL_QUEUE_PATH;

export type RequestIngress = "http" | "webhook" | "self_cron" | "self_queue";

const DISPATCH_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const STRICT_INT_PATTERN = /^\d+$/;
const LOWER_HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const CF_COLO_PATTERN = /^[A-Z]{3}$/;
const RAW_URL_PARTS_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/;

const textEncoder = new TextEncoder();
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function safeDecode(value: string): string {
  let current = value;
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }
  return current;
}

function matchesInternalPrefix(candidate: string): boolean {
  const normalized = candidate.toLowerCase().replaceAll("\\", "/").replace(/\/+/g, "/");
  return normalized === "/_internal" || normalized.startsWith("/_internal/");
}

function extractRawUrlParts(rawUrl: string): {
  scheme: string;
  authority: string;
  path: string;
} | null {
  const match = RAW_URL_PARTS_PATTERN.exec(rawUrl);
  if (!match) return null;
  return {
    scheme: match[1]!.toLowerCase(),
    authority: match[2]!,
    path: match[3] || "/",
  };
}

export function isInternalPath(request: Request): boolean {
  const rawParts = extractRawUrlParts(request.url);
  if (rawParts) {
    if (matchesInternalPrefix(rawParts.path)) return true;
    if (matchesInternalPrefix(safeDecode(rawParts.path))) return true;
  }
  const pathname = diagnose(() => new URL(request.url).pathname);
  if (pathname && (matchesInternalPrefix(pathname) || matchesInternalPrefix(safeDecode(pathname)))) {
    return true;
  }
  const honoPath = diagnose(() => getPath(request));
  if (honoPath && (matchesInternalPrefix(honoPath) || matchesInternalPrefix(safeDecode(honoPath)))) {
    return true;
  }
  return false;
}

export function normalizeCfColo(request: Request): string | undefined {
  const raw = diagnose(() => (request as { cf?: { colo?: unknown } }).cf?.colo);
  return typeof raw === "string" && CF_COLO_PATTERN.test(raw) ? raw : undefined;
}

export function formatTraceparent(
  trace: TraceContext | null | undefined,
): string | undefined {
  if (!trace) return undefined;
  return `00-${trace.traceId}-${trace.spanId}-${trace.traceFlags}`;
}

export function hasInternalDispatchSecret(secret: string | undefined): secret is string {
  return typeof secret === "string" && secret.trim().length > 0;
}

function bytesToHex(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(hex.length / 2);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function concatCanonicalBytes(
  prefix: string,
  bodyBytes: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const prefixBytes = textEncoder.encode(prefix);
  const buffer = new ArrayBuffer(prefixBytes.byteLength + bodyBytes.byteLength);
  const merged = new Uint8Array(buffer);
  merged.set(prefixBytes, 0);
  merged.set(bodyBytes, prefixBytes.byteLength);
  return merged;
}

function canonicalPrefix(
  ts: string,
  dispatchId: string,
  method: string,
  pathname: string,
): string {
  return `${ts}\n${dispatchId}\n${method}\n${pathname}\n`;
}

async function importHmacKey(
  secret: string,
  usage: "sign" | "verify",
): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

async function readBoundedBodyBytes(
  request: Request,
  maxBytes = INTERNAL_MAX_BODY_BYTES,
): Promise<{ ok: true; bodyBytes: Uint8Array } | { ok: false; status: 413 | 400 }> {
  const reader = request.body?.getReader();
  if (!reader) return { ok: true, bodyBytes: new Uint8Array(0) };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413 };
      }
      chunks.push(part.value);
    }
  } catch {
    return { ok: false, status: 400 };
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bodyBytes: merged };
}

export async function signInternalDispatchRequest(params: {
  path: InternalDispatchPath;
  dispatchId: string;
  secret: string | undefined;
  body: string;
  traceparent?: string;
  nowMs?: number;
}): Promise<Request> {
  if (!hasInternalDispatchSecret(params.secret)) {
    throw new SourceError(
      "internal_dispatch_secret_missing",
      "Internal dispatch secret is missing",
      503,
      true,
    );
  }
  if (!DISPATCH_ID_PATTERN.test(params.dispatchId)) {
    throw new SourceError(
      "invalid_request",
      "Invalid internal dispatch identifier",
      422,
      false,
    );
  }
  const ts = String(Math.trunc(params.nowMs ?? Date.now()));
  const bodyBytes = textEncoder.encode(params.body);
  const key = await importHmacKey(params.secret, "sign");
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    concatCanonicalBytes(
      canonicalPrefix(ts, params.dispatchId, "POST", params.path),
      bodyBytes,
    ),
  );
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    [INTERNAL_TS_HEADER]: ts,
    [INTERNAL_DISPATCH_ID_HEADER]: params.dispatchId,
    [INTERNAL_SIG_HEADER]: bytesToHex(signature),
  };
  if (params.traceparent) headers.traceparent = params.traceparent;
  return new Request(`${INTERNAL_DISPATCH_ORIGIN}${params.path}`, {
    method: "POST",
    headers,
    body: bodyBytes,
  });
}

export type VerifyInternalDispatchResult =
  | {
      ok: true;
      path: InternalDispatchPath;
      dispatchId: string;
      rawBody: string;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 413 | 503;
      errorCode: string;
      message: string;
    };

export async function verifyInternalDispatchRequest(
  request: Request,
  secret: string | undefined,
  nowMs = Date.now(),
): Promise<VerifyInternalDispatchResult> {
  // Layer 2: strict HTTPS origin (no HTTP, no explicit/non-default port), POST, and exact path without variants.
  const rawParts = extractRawUrlParts(request.url);
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return {
      ok: false,
      status: 404,
      errorCode: "not_found",
      message: "Not found",
    };
  }
  if (
    !rawParts ||
    request.method !== "POST" ||
    rawParts.scheme !== "https" ||
    rawParts.authority.toLowerCase() !== INTERNAL_DISPATCH_HOST ||
    url.origin !== INTERNAL_DISPATCH_ORIGIN ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    rawParts.path !== url.pathname ||
    (url.pathname !== INTERNAL_SCHEDULED_PATH && url.pathname !== INTERNAL_QUEUE_PATH)
  ) {
    return {
      ok: false,
      status: 404,
      errorCode: "not_found",
      message: "Not found",
    };
  }

  // Layer 3: reject requests carrying external client IP or any Authorization credential header.
  if (
    request.headers.has("cf-connecting-ip") ||
    request.headers.has("authorization")
  ) {
    return {
      ok: false,
      status: 403,
      errorCode: "internal_dispatch_forbidden",
      message: "Forbidden",
    };
  }

  // Layer 4: dedicated HMAC-SHA256 secret and bounded timestamp/signature check via Web Crypto verify.
  if (!hasInternalDispatchSecret(secret)) {
    return {
      ok: false,
      status: 503,
      errorCode: "internal_dispatch_secret_missing",
      message: "Internal dispatch secret is missing",
    };
  }

  const ts = request.headers.get(INTERNAL_TS_HEADER);
  const dispatchId = request.headers.get(INTERNAL_DISPATCH_ID_HEADER);
  const sig = request.headers.get(INTERNAL_SIG_HEADER);
  if (
    !ts ||
    !dispatchId ||
    !sig ||
    !STRICT_INT_PATTERN.test(ts) ||
    !DISPATCH_ID_PATTERN.test(dispatchId) ||
    !LOWER_HEX_SHA256_PATTERN.test(sig)
  ) {
    return {
      ok: false,
      status: 403,
      errorCode: "internal_dispatch_unauthorized",
      message: "Forbidden",
    };
  }
  const tsMs = Number(ts);
  if (!Number.isSafeInteger(tsMs) || Math.abs(nowMs - tsMs) > INTERNAL_MAX_SKEW_MS) {
    return {
      ok: false,
      status: 403,
      errorCode: "internal_dispatch_expired",
      message: "Forbidden",
    };
  }

  const body = await readBoundedBodyBytes(request, INTERNAL_MAX_BODY_BYTES);
  if (!body.ok) {
    return {
      ok: false,
      status: body.status,
      errorCode: body.status === 413 ? "body_too_large" : "invalid_request",
      message: body.status === 413 ? "Request body exceeds 64 KiB" : "Invalid request body",
    };
  }

  const key = await importHmacKey(secret, "verify");
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    hexToBytes(sig),
    concatCanonicalBytes(
      canonicalPrefix(ts, dispatchId, request.method, url.pathname),
      body.bodyBytes,
    ),
  );
  if (!valid) {
    return {
      ok: false,
      status: 403,
      errorCode: "internal_dispatch_invalid_signature",
      message: "Forbidden",
    };
  }

  let rawBody: string;
  try {
    rawBody = strictUtf8Decoder.decode(body.bodyBytes);
  } catch {
    return {
      ok: false,
      status: 400,
      errorCode: "invalid_request",
      message: "Invalid UTF-8 request body",
    };
  }

  return {
    ok: true,
    path: url.pathname,
    dispatchId,
    rawBody,
  };
}
