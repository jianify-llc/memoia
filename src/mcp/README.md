# Memoia MCP adapter

Optional TypeScript adapter for `save_memory`, `resume_save_memory`, `get_import_result`, `get_user_profiles` and `search_memories`, using the public Memoia SDK. It is a local integration client, separate from the Cloudflare Worker.

Install dependencies for both packages with `pnpm install --frozen-lockfile`. The adapter links to the SDK in this checkout. Build the SDK with `pnpm build` in `sdks/typescript` before starting the adapter. Supply `MEMOIA_API_URL`, `MEMOIA_PROJECT_TOKEN` and the UUID `MEMOIA_USER_ID` explicitly; no environment file is loaded automatically. Run `pnpm start` for localhost-only SSE (`/sse`, `/messages`), or `TRANSPORT=stdio pnpm start` for stdio. Stdout is reserved for the MCP protocol.

The operator owns the fixed user and project credential. Tools cannot select another user. `save_memory` stages the input and submits a flush for that append using `mcp-flush:${idempotency_key}`. Keep the original key, text, source and timestamp. An unknown append response can be resolved with `get_import_result` by the exact original key or by replaying `save_memory` with the identical input; a receipt found by key does not prove a different input matches it.

For an existing append, `resume_save_memory` takes its original key, reads its receipt, and submits the same append ID and Blob ID to the original flush key. It explicitly retries that flush only when its receipt reports failed and retryable. Unknown flush responses can be inspected by exact flush key or ID, or resumed again. Results and errors expose the original key, phase and known IDs; no background recovery is started. Inspect the completed flush's Blob result before treating Facts as saved. Automatic maintenance updates Profile/Event separately.

## License

Jianify-authored portions of this adapter are licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](../../LICENSE) (`LicenseRef-MITNC-1.0`, source-available, not OSI Open Source, excludes Anthropic, PBC; does not prohibit commercial use). Inherited upstream Memobase portions remain under [Apache License 2.0](../../LICENSES/Apache-2.0-Memobase.txt). See [NOTICE](../../NOTICE) for scope and attribution.
