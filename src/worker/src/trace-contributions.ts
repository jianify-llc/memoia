/** Preserve the input identities while applying the same first-wins Fact deduplication. */
export function collectFactContributions<F extends { id: string }, V, E>(
  rows: readonly { id: string; prepared: { facts: F[]; vectors: V[] }; maintenance_effort: E | null }[],
  keyOf: (fact: F) => string,
  assertActive: () => void,
) {
  const selected: F[] = [];
  const vectors: (V | null)[] = [];
  const efforts = new Map<string, E>();
  const sources = new Map<string, Set<string>>();
  const byKey = new Map<string, F>();
  for (const row of rows) {
    assertActive();
    for (const [index, fact] of row.prepared.facts.entries()) {
      const key = keyOf(fact);
      let chosen = byKey.get(key);
      if (!chosen) {
        chosen = fact;
        byKey.set(key, chosen);
        selected.push(chosen);
        vectors.push(row.prepared.vectors[index] ?? null);
        if (row.maintenance_effort !== null) efforts.set(chosen.id, row.maintenance_effort);
        sources.set(chosen.id, new Set());
      }
      sources.get(chosen.id)!.add(row.id);
    }
  }
  return { facts: selected, vectors, efforts, sources };
}

/** Evidence lookup uses the same deduplicated pending-input ownership as extraction. */
export function addEvidenceContributors(
  facts: readonly { id: string; support_groups: string[][] }[],
  sources: Map<string, Set<string>>,
  owners: ReadonlyMap<string, string>,
) {
  const expectedCounts = new Map<string, number | null>();
  for (const fact of facts) {
    const contributors = sources.get(fact.id)!;
    const missing = new Set<string>();
    for (const id of fact.support_groups.flat()) {
      const owner = owners.get(id);
      if (owner) contributors.add(owner); else missing.add(id);
    }
    expectedCounts.set(fact.id, missing.size ? null : contributors.size);
  }
  return expectedCounts;
}
