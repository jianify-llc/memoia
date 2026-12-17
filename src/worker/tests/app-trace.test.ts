import { test } from "node:test";
import assert from "node:assert/strict";
import { currentAppTrace, newTrace, parseTraceparent, withAppTrace } from "../src/app-trace.js";
import { emitStructuredLog, withInvocationLogBudget } from "../src/telemetry.js";

const traceId = "1234567890abcdef1234567890abcdef";
const parentId = "1234567890abcdef";

test("strict traceparent accepts only version 00 and flags 00 or 01", () => {
  for (const flag of ["00", "01"] as const)
    assert.deepEqual(parseTraceparent(`00-${traceId}-${parentId}-${flag}`),
      { traceId, spanId: parentId, traceFlags: flag });
  for (const value of [null, 123, "", `00-${traceId}-${parentId}-02`,
    `01-${traceId}-${parentId}-00`, `00-${"0".repeat(32)}-${parentId}-00`,
    `00-${traceId}-${"0".repeat(16)}-00`, `00-${traceId}-${parentId}-00, 00-${traceId}-${parentId}-00`,
    `00-${traceId}-${parentId}-00-extra`, `00-${traceId.toUpperCase()}-${parentId}-00`])
    assert.equal(parseTraceparent(value), null);
});

test("parallel and repeated work has isolated application identifiers without sampling", async () => {
  const parent = parseTraceparent(`00-${traceId}-${parentId}-00`)!;
  const roots = [newTrace(), newTrace()];
  assert.notEqual(roots[0].traceId, roots[1].traceId);
  const children = [newTrace(parent), newTrace(parent)];
  assert.equal(children[0].traceId, traceId);
  assert.notEqual(children[0].spanId, parentId);
  assert.notEqual(children[0].spanId, children[1].spanId);
  await Promise.all(children.map((context) => withAppTrace(context, async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(currentAppTrace(), context);
  })));
  assert.equal(currentAppTrace(), null);
});

test("failed log transport never changes the business result", () => {
  const previous = console.info;
  console.info = () => { throw new Error("private"); };
  try {
    const result = withInvocationLogBudget(() => withAppTrace(newTrace(), () => {
      emitStructuredLog({ event: "synthetic_complete", outcome: "ok" });
      return 42;
    }))();
    assert.equal(result, 42);
  } finally { console.info = previous; }
});

test("completion keeps correlation and status after the invocation log budget is exhausted", () => {
  const previous = console.info;
  const logs: Record<string, unknown>[] = [];
  console.info = (line: string) => logs.push(JSON.parse(line));
  try {
    withInvocationLogBudget(() => {
      for (let i = 0; i < 100; i++) emitStructuredLog({ event: "noise", message: "a".repeat(8000) });
      emitStructuredLog({ event: "http_request_complete", app_trace_id: traceId, app_span_id: parentId,
        request_id: "request-1", route: "/api/example", method: "GET", http_status: 200,
        duration_ms: 17, outcome: "ok" });
    })();
    const complete = logs.filter((entry) => entry.event === "http_request_complete");
    assert.equal(complete.length, 1);
    for (const [key, value] of Object.entries({ app_trace_id: traceId, app_span_id: parentId,
      request_id: "request-1", route: "/api/example", method: "GET", http_status: 200,
      duration_ms: 17, outcome: "ok" })) assert.equal(complete[0][key], value);
  } finally { console.info = previous; }
});
