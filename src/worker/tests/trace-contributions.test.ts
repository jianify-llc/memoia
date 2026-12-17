import { test } from "node:test";
import assert from "node:assert/strict";
import { addEvidenceContributors, collectFactContributions } from "../src/trace-contributions.js";

test("deduplicated Facts retain every contributing append and preserve first-wins outputs", () => {
  const result = collectFactContributions([
    { id: "A", maintenance_effort: "low", prepared: {
      facts: [{ id: "X", value: "same" }, { id: "discard", value: "same" }], vectors: [1, 9],
    } },
    { id: "B", maintenance_effort: "high", prepared: {
      facts: [{ id: "other-X", value: "same" }, { id: "Y", value: "different" }], vectors: [2, 3],
    } },
  ], (fact) => fact.value, () => {});
  assert.deepEqual(result.facts.map((f) => f.id), ["X", "Y"]);
  assert.deepEqual(result.vectors, [1, 3]);
  assert.equal(result.efforts.get("X"), "low");
  assert.equal(result.efforts.get("Y"), "high");
  assert.deepEqual([...result.sources.get("X")!], ["A", "B"]);
  assert.deepEqual([...result.sources.get("Y")!], ["B"]);
});

test("shared evidence adds its owner but unrelated inputs do not contribute", () => {
  const rows = [{ id: "B", maintenance_effort: null, prepared: { facts: [
    { id: "X", value: "x", support_groups: [["A-message", "B-message"]] },
    { id: "Y", value: "y", support_groups: [["B-message"]] },
  ], vectors: [null, null] } }];
  const result = collectFactContributions(rows, (fact) => fact.value, () => {});
  const expected = addEvidenceContributors(result.facts, result.sources,
    new Map([["A-message", "A"], ["B-message", "B"], ["C-message", "C"]]));
  assert.deepEqual(result.sources.get("X"), new Set(["A", "B"]));
  assert.deepEqual(result.sources.get("Y"), new Set(["B"]));
  assert.equal(expected.get("X"), 2); assert.equal(expected.get("Y"), 1);
  const partial = collectFactContributions(rows, (fact) => fact.value, () => {});
  const incomplete = addEvidenceContributors(partial.facts, partial.sources, new Map([["B-message", "B"]]));
  assert.deepEqual(partial.sources.get("X"), new Set(["B"]));
  assert.equal(incomplete.get("X"), null);
});

test("budget is checked for every input, including empty inputs", () => {
  let checks = 0;
  assert.throws(() => collectFactContributions([
    { id: "A", maintenance_effort: null, prepared: { facts: [], vectors: [] } },
    { id: "B", maintenance_effort: null, prepared: { facts: [], vectors: [] } },
  ], () => "", () => { if (++checks === 2) throw new Error("budget"); }), /budget/);
});
