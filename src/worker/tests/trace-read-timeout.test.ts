import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import pg from "pg";
import { Database, DatabaseUnavailableError } from "../src/db.js";
import { recoverFactTrace, recoverMaintenanceTrace } from "../src/trace-store.js";

function gate<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function client(query: () => Promise<unknown>, releases: boolean[]) {
  return Object.assign(new EventEmitter(), { query, release(destroy?: boolean) { releases.push(destroy === true); } });
}

test("late trace checkout is returned without executing SQL", async (t) => {
  const late = gate<any>(), releases: boolean[] = [];
  let calls = 0;
  t.mock.method(pg.Pool.prototype, "connect", (() => late.promise) as any);
  const db = new Database("postgres://unused");
  try {
    await assert.rejects(db.queryTrace("SELECT 1", [], 20), DatabaseUnavailableError);
    assert.deepEqual(releases, []);
    late.resolve(client(async () => { calls++; return { rows: [] }; }, releases));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(releases, [false]); assert.equal(calls, 0);
  } finally { await db.close(); }
});

test("late checkout failure is handled after the deadline", async (t) => {
  const late = gate<any>();
  t.mock.method(pg.Pool.prototype, "connect", (() => late.promise) as any);
  const db = new Database("postgres://unused");
  try {
    await assert.rejects(db.queryTrace("SELECT 1", [], 20), DatabaseUnavailableError);
    late.reject(new Error("late synthetic failure"));
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally { await db.close(); }
});

for (const kind of ["fact", "maintenance"] as const) test(`${kind} recovery destroys a timed-out query before model work`, async (t) => {
  t.mock.method(console, "error", () => {});
  const pending = gate<any>(), releases: boolean[] = [];
  t.mock.method(pg.Pool.prototype, "connect", (async () => client(() => pending.promise, releases)) as any);
  const db = new Database("postgres://unused");
  try {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const result = kind === "fact" ? await recoverFactTrace(db, id, "u", "p")
      : await recoverMaintenanceTrace(db, id, [{ kind: "added", version: 1, fact_id: id }]);
    assert.equal(result.complete, false); assert.deepEqual(releases, [true]);
    const modelStub = () => assert.deepEqual(releases, [true]);
    modelStub();
    pending.resolve({ rows: [], rowCount: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(releases, [true]);
  } finally { pending.resolve({ rows: [], rowCount: 0 }); await db.close(); }
});

for (const kind of ["fact", "maintenance"] as const) test(`${kind} recovery releases a successful read`, async (t) => {
  const releases: boolean[] = [];
  t.mock.method(pg.Pool.prototype, "connect", (async () => client(async () => ({ rows: [], rowCount: 0 }), releases)) as any);
  const db = new Database("postgres://unused");
  try {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const result = kind === "fact" ? await recoverFactTrace(db, id, "u", "p")
      : await recoverMaintenanceTrace(db, id, [{ kind: "added", version: 1, fact_id: id }]);
    assert.equal(result.complete, false);
    assert.deepEqual(releases, [false]);
  } finally { await db.close(); }
});

test("successful trace read returns and releases its connection once", async (t) => {
  const releases: boolean[] = [];
  t.mock.method(pg.Pool.prototype, "connect", (async () => client(async () => ({ rows: [{ n: 1 }], rowCount: 1 }), releases)) as any);
  const db = new Database("postgres://unused");
  try {
    const result = await db.queryTrace("SELECT 1", [], 200);
    assert.equal(result.rows[0].n, 1); assert.deepEqual(releases, [false]);
  } finally { await db.close(); }
});
