import { test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { traceAccess } from "../scripts/trace-access";

function fixture(version: string, member: boolean, usable: boolean, globalRead = false, elevated = false) {
  const queries: string[] = [];
  const parameters: unknown[][] = [];
  const db = { query: async (sql: string, params: unknown[] = []) => {
    queries.push(sql);
    parameters.push(params);
    if (sql.includes("current_user AS actor")) return { rows: [{ actor: "owner", owner: "owner", parent_owner: "owner", rls: true, forced: false }] };
    if (sql.includes("r.rolcanlogin")) return { rows: [{ rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, memberships: false }] };
    if (sql.includes("aclexplode")) return { rows: [] };
    if (sql.includes("FROM pg_policies")) return { rows: [
      { policyname: "trace_service_delete", cmd: "DELETE", roles: ["runtime"], qual: "true", with_check: null },
      { policyname: "trace_service_insert", cmd: "INSERT", roles: ["runtime"], qual: null, with_check: "true" },
      { policyname: "trace_service_read", cmd: "SELECT", roles: ["runtime"], qual: "true", with_check: null },
    ] };
    if (sql.startsWith("SELECT rolname,rolbypassrls FROM pg_roles")) return { rows: [{ rolname: "other" }] };
    if (sql === "SHOW server_version_num") return { rows: [{ server_version_num: version }] };
    if (sql === "SELECT pg_has_role($1,$2,'MEMBER') AS member") return { rows: [{ member }] };
    if (sql.includes("pg_roles intermediate")) return { rows: [{ usable }] };
    if (sql.includes("'pg_read_all_data'")) return { rows: [{ usable: globalRead }] };
    if (sql.includes("AS elevated")) return { rows: [{ elevated }] };
    if (sql.includes("AS extra")) return { rows: [{ extra: false }] };
    if (sql.startsWith("SELECT has_table_privilege")) return { rows: [Object.fromEntries(Array.from({ length: Number(version) >= 170000 ? 8 : 7 }, (_, i) => [`p${i}`, i === 0 && globalRead]))] };
    throw new Error(`Unexpected SQL: ${sql}`);
  } } as unknown as pg.Client;
  return { run: () => traceAccess(db, false, { MEMOIA_TRACE_RUNTIME_ROLE: "runtime", MAINTENANCE_ENABLED: "false", MEMOIA_WRITES_ENABLED: "false", OPENAI_API_KEY: "fixture", ACCESS_TOKEN: "fixture", OPENAI_TRANSPORT: "direct" }), queries, parameters };
}

test("role audit permits admin-only membership on PG17 but checks all reachable roles", async () => {
  const safe = fixture("170000", true, false);
  await safe.run();
  assert.ok(safe.queries.some((sql) => sql.includes("pg_roles intermediate") && sql.includes("'SET'") && sql.includes("'USAGE'")));
  const usable = fixture("170000", true, true);
  await assert.rejects(usable.run(), /Another login can assume/);
  const unrelated = fixture("170000", false, false);
  await unrelated.run();
  assert.ok(!unrelated.queries.some((sql) => sql.includes("pg_roles intermediate")));
});

test("PG15 conservatively rejects membership without querying unsupported SET", async () => {
  const old = fixture("150000", true, false);
  await assert.rejects(old.run(), /Another login can assume/);
  assert.ok(!old.queries.some((sql) => sql.includes("pg_roles intermediate")));
  await fixture("150000", false, false).run();
});


test("only effective global readers pass and their reachable roles are checked for writes", async () => {
  await fixture("170000", false, false, true, false).run();
  await assert.rejects(fixture("170000", false, false, true, true).run(), /Login can assume/);
  await assert.rejects(fixture("170000", false, false, false, true).run(), /Login can assume/);
});

test("PG15 checks reachable role access", async () => {
  const safe = fixture("150000", false, false, false, false);
  await safe.run();
  assert.ok(safe.queries.some((sql) => sql.includes("AS elevated") && sql.includes("'MEMBER'")));
  const elevated = fixture("150000", false, false, false, true);
  await assert.rejects(elevated.run(), /Login can assume/);
  assert.ok(elevated.queries.some((sql) => sql.includes("AS elevated") && sql.includes("'MEMBER'")));
});

test("reachable roles use SET from PG16 and MAINTAIN from PG17", async () => {
  for (const [version, expectedCount] of [["150000", 7], ["160000", 7], ["170000", 8], ["180000", 8]] as const) {
    const safe = fixture(version, false, false);
    await safe.run();
    const effectiveIndex = safe.queries.findIndex((sql) => sql.startsWith("SELECT has_table_privilege"));
    assert.notEqual(effectiveIndex, -1);
    assert.equal(safe.parameters[effectiveIndex].length, expectedCount + 2);
    assert.equal(safe.parameters[effectiveIndex].includes("MAINTAIN"), expectedCount === 8);
    assert.ok(safe.queries.some((sql) => sql.includes("AS elevated") && sql.includes(version === "150000" ? "'MEMBER'" : "'SET'")));
    await assert.rejects(fixture(version, false, false, false, true).run(), /Login can assume/);
  }
});
