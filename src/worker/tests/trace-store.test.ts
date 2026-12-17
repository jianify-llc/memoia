import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { attachTraceBatch, recoverFactTrace, recoverMaintenanceTrace } from "../src/trace-store.js";
import type { Database, Sql } from "../src/db.js";

const binding = { taskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", generation: "origin:0",
  sourceRef: "a", traceId: "11111111111111111111111111111111", spanId: "1111111111111111", traceFlags: "00" as const };

test("trace writes use one savepoint and one batched insertion", async () => {
  const statements: string[] = [];
  const tx = { async query(sql: string) { statements.push(sql); return { rows: [{ added: 2 }], rowCount: 1 }; } } as unknown as Sql;
  await attachTraceBatch(tx, [binding, { ...binding, sourceRef: "b" }]);
  assert.equal(statements.length, 3);
  assert.equal(statements[0], "SAVEPOINT memoia_trace_batch");
  assert.match(statements[1], /INSERT INTO "memoia"\."task_trace_sources"/);
  assert.equal(statements[2], "RELEASE SAVEPOINT memoia_trace_batch");
});

test("Fact source recovery requires the actual complete manifest", async () => {
  const source = { source_ref: "A", trace_id: binding.traceId,
    parent_span_id: binding.spanId, trace_flags: "00" };
  const tx = (rows: any[]) => ({ async queryTrace() { return { rows: rows.map((row) => ({...row,
    total: row.manifest?.length, accounted: row.manifest?.length })), rowCount: rows.length }; } }) as unknown as Database;
  const partial = await recoverFactTrace(tx([{ ...source, manifest: ["A", "B"], expected: ["A", "B"] }]), binding.taskId, "user", "project");
  assert.equal(partial.kind, "root"); assert.equal(partial.complete, false);
  assert.equal(partial.links.length, 1);
  const complete = await recoverFactTrace(tx([{ ...source, manifest: ["A"], expected: ["A"] }]), binding.taskId, "user", "project");
  assert.equal(complete.kind, "parent"); assert.equal(complete.complete, true);
  const missing = await recoverFactTrace(tx([{ manifest: ["A"], expected: ["A"] }]), binding.taskId, "user", "project");
  assert.equal(missing.kind, "root"); assert.equal(missing.complete, false);
});

test("maintenance recovery follows only remaining changes and detects missing contributors", async () => {
  const x = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", y = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const a = "cccccccc-cccc-4ccc-8ccc-cccccccccccc", b = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const row = (fact: string, input: string, count: number, digit: string) => ({ task_id: binding.taskId,
    generation: "maint:0", source_ref: `3:${fact}:${input}:${count}`,
    trace_id: digit.repeat(32), parent_span_id: digit.repeat(16), trace_flags: "00" });
  const rows = [row(x, a, 2, "1"), row(x, b, 2, "2"), row(y, b, 1, "2")];
  const tx = (values: unknown[]) => ({ async queryTrace() { return { rows: values, rowCount: values.length }; } }) as unknown as Database;
  const yOnly = await recoverMaintenanceTrace(tx(rows), binding.taskId, [{ kind: "added", version: 3, fact_id: y }]);
  assert.equal(yOnly.kind, "parent"); assert.equal(yOnly.parent?.traceId, "2".repeat(32));
  assert.deepEqual(yOnly.snapshotRefs, [`3:${y}:${b}:1`]);
  const missing = await recoverMaintenanceTrace(tx([rows[0]]), binding.taskId, [{ kind: "added", version: 3, fact_id: x }]);
  assert.equal(missing.kind, "root"); assert.equal(missing.complete, false);
  assert.equal(missing.links.length, 1);
  const unknownRow = { ...rows[0], source_ref: `3:${x}:${a}:?` };
  const unknown = await recoverMaintenanceTrace(tx([unknownRow]), binding.taskId, [{ kind: "added", version: 3, fact_id: x }]);
  assert.equal(unknown.complete, false); assert.equal(unknown.links.length, 1);
  const none = await recoverMaintenanceTrace(tx(rows), binding.taskId, [{ kind: "noop", version: 3 }]);
  assert.equal(none.kind, "root"); assert.equal(none.complete, false); assert.equal(none.links.length, 0);
});

test("a changed Fact input between pre-claim read and recovery does not adopt the new generation", async () => {
  const db = { async queryTrace() { return { rows: [{ revision:"1", manifest:["B"], expected:["B:1"],
    source_ref:"B:1", trace_id:binding.traceId, parent_span_id:binding.spanId, trace_flags:"00" }] }; } } as unknown as Database;
  const result = await recoverFactTrace(db,binding.taskId,"u","p",{revision:"0",appendIds:["A","B"]});
  assert.equal(result.complete,false); assert.equal(result.reason,"input_changed");
  assert.equal(result.snapshotGeneration,undefined); assert.deepEqual(result.links,[]);
});

test("source reads time out to an incomplete root", async (t) => {
  t.mock.method(console, "error", () => {});
  const db = { async queryTrace() { throw new Error("timeout"); } } as unknown as Database;
  const result = await recoverFactTrace(db, binding.taskId, "user", "project");
  assert.deepEqual(result, { kind: "root", parent: null, links: [], complete: false, reason: "source_read_failed" });
});

test("recoverable trace errors roll back only the savepoint; connection errors propagate", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const code of ["42501", "08006"]) {
    const statements: string[] = [];
    const error = Object.assign(new pg.DatabaseError("private", 0, "error"), { code });
    const tx = { async query(sql: string) { statements.push(sql); if (sql.includes("INSERT INTO")) throw error;
      return { rows: [], rowCount: 0 }; } } as unknown as Sql;
    if (code === "42501") {
      await attachTraceBatch(tx, [binding]);
      assert.deepEqual(statements.slice(2), ["ROLLBACK TO SAVEPOINT memoia_trace_batch", "RELEASE SAVEPOINT memoia_trace_batch"]);
    } else {
      await assert.rejects(attachTraceBatch(tx, [binding]), (actual) => actual === error);
      assert.equal(statements.length, 2);
    }
  }
});
