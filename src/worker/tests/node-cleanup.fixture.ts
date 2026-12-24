import { test } from "node:test";
import assert from "node:assert/strict";
import { startMaintenanceWorker } from "../src/maintenance-worker";
import type { Database } from "../src/db";

test("independent cleanup preserves five-minute retries and daily success", async () => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  let inputs = 0;
  let usage = 0;
  const db = {
    async query(sql: string, _args?: unknown, operation?: string) {
      if (operation === "purge_expired_inputs") {
        inputs++;
        throw Error("input cleanup failed");
      }
      if (sql.includes("DELETE FROM memoia.usage_counters")) {
        usage++;
        if (usage === 1) throw Error("usage cleanup failed");
      }
      return { rows: [] };
    },
  } as unknown as Database;
  const worker = startMaintenanceWorker(
    { OPENAI_API_KEY: "local", MAINTENANCE_ENABLED: "false" },
    db,
    { pollIntervalMs: 10 },
  );
  async function waitFor(predicate: () => boolean) {
    const deadline = originalNow() + 2000;
    while (!predicate() && originalNow() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(predicate(), "cleanup did not run");
  }
  try {
    await waitFor(() => usage === 1);
    now += 5 * 60_000;
    await waitFor(() => usage === 2);
    now += 5 * 60_000;
    await waitFor(() => inputs === 3);
    assert.equal(usage, 2);
    now += 24 * 60 * 60_000;
    await waitFor(() => usage === 3);
    assert.equal(inputs, 4);
  } finally {
    await worker.stop(2000);
    Date.now = originalNow;
  }
});
