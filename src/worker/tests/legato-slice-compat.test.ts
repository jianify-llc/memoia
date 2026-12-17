import { test } from "node:test";
import assert from "node:assert/strict";
import { HARD_SLICE_MS, runSlice, TaskTimeout, TaskYield } from "@jianify/legato";

test("strict slices revoke once at the hard deadline before executing", async () => {
  let timedOut = 0, called = 0;
  await assert.rejects(runSlice({ startedAt: new Date(Date.now() - HARD_SLICE_MS - 1),
    leaseExpiresAt: new Date(Date.now() + 60_000), renew: async () => null,
    onTimeout: async () => { timedOut++; }, execute: async () => { called++; } }), TaskTimeout);
  assert.equal(timedOut, 1);
  assert.equal(called, 0);
});

test("cooperative slices allow checkpoint completion but reject new work after the soft deadline", async () => {
  let finished = false;
  await runSlice({ startedAt: new Date(Date.now() - HARD_SLICE_MS - 1),
    leaseExpiresAt: new Date(Date.now() - 1), finishAfterHeartbeatExpiry: true,
    renew: async () => null, execute: async (budget) => {
      budget.assertCanFinishRound(); finished = true;
      assert.throws(() => budget.assertCanStartWork(), TaskYield);
    } });
  assert.equal(finished, true);
});
