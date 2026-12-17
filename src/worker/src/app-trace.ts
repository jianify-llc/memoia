import { AsyncLocalStorage } from "node:async_hooks";
import { parseTraceparent, type TraceContext } from "@jianify/legato/trace";

export { parseTraceparent, type TraceContext };

function randomId(bytes: number): string {
  const value = new Uint8Array(bytes);
  do { crypto.getRandomValues(value); } while (value.every((byte) => byte === 0));
  return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newTrace(parent: TraceContext | null = null): TraceContext {
  return { traceId: parent?.traceId ?? randomId(16), spanId: randomId(8), traceFlags: parent?.traceFlags ?? "00" };
}

const current = new AsyncLocalStorage<TraceContext | null>();
export function withAppTrace<T>(trace: TraceContext | null, work: () => T): T {
  return current.run(trace, work);
}
export function currentAppTrace(): TraceContext | null {
  return current.getStore() ?? null;
}
