# Historical upstream benchmark data

The retained datasets and published results document upstream Memobase experiments. Their former runtime scripts are retired in this TypeScript-only branch. They do not establish current Memoia model quality, performance or API compatibility. Current deterministic contract tests live in `src/worker/tests`; real-provider evaluation uses explicitly authorized calls with frozen cases and first results retained.

## Removed full results

The two retired full result files were removed from the current tree. Restore either from commit `6ecbf8c9c1786aefae2f3e0a38c61151b1844b53` with `git show <commit>:<path> > <path>` (create the parent directory first). SHA-256 checksums:

| Path | Bytes | SHA-256 |
| --- | ---: | --- |
| `docs/experiments/locomo-benchmark/fixture/memobase/results_0503_3000.json` | 35,733,220 | `774d84d3bdaa4569ca2a3d73a86819c4e5d826d7622516e9a3a785f098a7230a` |
| `docs/experiments/locomo-benchmark/fixture/memobase/results_0710_3000.json` | 37,068,656 | `d9b821c866530f210e5353641850e4d9822a57c4c9f7e62ec55816555b44ab27` |
