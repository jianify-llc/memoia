import { test } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../src/db.js";
import { withAppTrace } from "../src/app-trace.js";
import { stageImport } from "../src/facts.js";
import { createUser } from "../src/management.js";
import type { Runtime } from "../src/runtime.js";

test("unconfigured RLS loses trace while preserving the business transaction", async (t) => {
  const errors: Record<string, unknown>[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(JSON.parse(line)));
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
  const projectId = `rls_${crypto.randomUUID()}`, userId = crypto.randomUUID();
  const runtime = { db, env: { OPENAI_API_KEY: "unused" }, deadline: Date.now() + 60_000 } as Runtime;
  try {
    await db.query("INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,$3,'active')", [crypto.randomUUID(), projectId, "synthetic"]);
    await createUser(db, projectId, { id: userId });
    await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'s')", [userId, projectId]);
    const receipt = await withAppTrace({ traceId: "a".repeat(32), spanId: "a".repeat(16), traceFlags: "00" }, () =>
      stageImport(runtime, { projectId, userId }, { source_id: "s", idempotency_key: "rls",
        messages: [{ message_id: "m", role: "user", content: "synthetic", occurred_at: "2026-11-19T10:00:00Z" }] }));
    assert.equal(receipt.status, "staged");
    assert.equal((await db.query("SELECT count(*)::int AS n FROM memoia.memory_operations WHERE id=$1", [receipt.operation_id])).rows[0].n, 1);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM memoia.task_trace_sources WHERE task_id=$1", [receipt.operation_id])).rows[0].n, 0);
    assert.equal(errors.filter((event) => event.event === "task_trace_write_incomplete" && event.sqlstate === "42501").length, 1);
  } finally {
    await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [projectId]);
    await db.close();
  }
});
