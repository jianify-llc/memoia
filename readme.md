# Memoia

Memoia is a memory service that turns application messages into searchable Facts and maintains derived Profiles and Events. It keeps source evidence with the memory, so an application can find and manage what it remembers.

<p align="center">
  <img src="assets/readme/memoia.svg" width="720" alt="Illustrative example: the message I enjoy cycling and reading could yield the Fact Enjoys cycling, linked back to supporting message ID preference-1. This is not a recorded result.">
</p>

[Get started](#get-started) · [How it works](#how-it-works) · [Documentation](#documentation) · [Contributing](#contributing) · [License](#license)

## Get started

This example sends one synthetic message and, for a fresh append, starts Fact extraction. You need a running Memoia service, a project credential, and a user already created in that project. The service also needs its configured database and model provider; extraction can incur provider charges. See [deployment](deploy/README.md) for setup.

From a checkout, with Node.js 22 and pnpm 10.34.10 installed:

```sh
pnpm --dir sdks/typescript \
  install --frozen-lockfile
pnpm --dir sdks/typescript build
pnpm --dir src/worker \
  install --frozen-lockfile
```

Set these environment variables for the example: `MEMOIA_API_URL` (the service origin, without `/api`), `MEMOIA_PROJECT_TOKEN`, `MEMOIA_USER_ID`, `MEMOIA_SOURCE_ID`, `MEMOIA_OPERATION_KEY`, and `MEMOIA_MESSAGE_TIME` (an ISO 8601 timestamp). Choose a source ID and operation key for this example and keep them, the message ID, and timestamp stable when recovering the same request. Supply the credential securely in your environment.

```sh
src/worker/node_modules/.bin/tsx \
  examples/quickstart.ts
```

The example prints an operation ID and status. A fresh `staged` append confirms only that temporary input was accepted. If the append has a Blob ID and is `staged` or `processing`, the example submits a Fact flush and prints **the flush receipt**. Otherwise it prints **the original append/import receipt**. Look up the printed ID and check its `kind` before treating it as a flush. In this example, a `fact_flush` receipt tracks extraction and is the one to use for the completed-flush search below.

<details>
<summary>Check the returned operation and search</summary>

Set `MEMOIA_OPERATION_ID` to the printed ID. Run this from the checkout root; repeat it while a Fact flush is processing. If the kind is not `fact_flush`, follow that original append/import receipt and its recovery guidance; the search below runs only for a completed Fact flush.

```sh
# Set MEMOIA_OPERATION_ID first.
node --input-type=module <<'JS'
const sdk = await import(
  './sdks/typescript/dist/index.js'
);
const {
  MEMOIA_API_URL: baseUrl,
  MEMOIA_PROJECT_TOKEN: apiKey,
  MEMOIA_USER_ID: userId,
  MEMOIA_OPERATION_ID: operationId,
} = process.env;
const client =
  new sdk.MemoiaClient({
    baseUrl, apiKey,
  });
const operation =
  await client.getOperation(
    userId, operationId,
  );
console.log(
  operation.kind, operation.status,
);
if (operation.status === 'failed') {
  console.log(operation.error);
}
if (
  operation.kind === 'fact_flush' &&
  operation.status === 'completed'
) {
  const memories =
    await client.search(
      userId, 'cycling',
    );
  console.log(
    'Facts:', memories.facts.length,
  );
}
JS
```

</details>

Search results depend on the configured model and the extracted Facts. Profile and Event maintenance runs separately after Fact changes, so those results may arrive later. The append uses `MEMOIA_OPERATION_KEY`; the flush uses that key prefixed with `extract:`. If a write's outcome is unknown, look up that operation by its own idempotency key before recovering it; see the [SDK recovery guide](sdks/typescript/README.md#recover-original-operations).

## How it works

1. **Append messages.** The caller supplies a `source_id` for the session and a `message_id` for each message. The service returns a `blob_id` for the session Blob; its value equals `source_id`. Each `message_id` identifies a message within that source. An append returns an operation receipt for staged input.
2. **Extract Facts.** A Fact flush fixes the append operation IDs to process. The background task stores Facts and indexes, clears temporary input and completes the receipt together. Later appends can be flushed separately. Unfinished input expires after seven days by default.
3. **Maintain and retrieve.** A separate background task maintains Profiles and Events from committed Fact changes. Search returns Facts, Events and Profiles as separate collections; source evidence connects Facts to their supporting messages.

Deleting a message removes its Fact contribution. Derived Profile and Event text can remain visible until maintenance succeeds. Permanent user forgetting blocks subsequent reads and late writes. The [API reference](docs/api.md) describes these behaviors and recovery in detail.

Memoia runs on Cloudflare Workers with Hyperdrive, Queue and Cron, or in Docker with a Node API, a persistent worker and PostgreSQL/pgvector. Clients can use a Cloudflare Service Binding or authenticated HTTP. Both runtimes use the same API and task model: Cloudflare Queue wakes tasks, while the Docker worker polls PostgreSQL. Leases, checkpoints and retries allow interrupted tasks to resume. PostgreSQL stores memory and task state; Redis is only used when importing historical usage counters during migration.

## Documentation

- [API reference and evidence contracts](docs/api.md) · [OpenAPI specification](openapi.json)
- [TypeScript SDK](sdks/typescript/README.md) · [Runnable example](examples/README.md) · [MCP adapter](src/mcp/README.md)
- [Deployment](deploy/README.md) · [Development and configuration](docs/development.md)
- [Migration and recovery](docs/guide/typescript-worker-migration.md) · [Behavioral test coverage](docs/guide/ts-contract-coverage.md)

Local contract and database tests cover the behaviors described in the project documentation. Real-provider behavior and deployed endpoints require validation in the target environment.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and verification. Contributions should preserve the public API contracts and include appropriate tests.

## License

Jianify-authored portions of Memoia are licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) (`LicenseRef-MITNC-1.0`), Copyright (c) 2026 Jianify. `MITNC-1.0` is a **source-available** license (not OSI Open Source or FSF Free Software) that excludes Anthropic, PBC and does not prohibit commercial use.

Inherited upstream [Memobase](https://github.com/memodb-io/memobase) portions remain under the [Apache License 2.0](LICENSES/Apache-2.0-Memobase.txt) (`Copyright 2024 Memobase`). Third-party components retain their original licenses. See [NOTICE](NOTICE) for file-level scope and attribution details. This change does not relicense upstream or third-party material, revoke prior Apache-2.0 grants, or offer a dual-license choice over Jianify-authored `MITNC-1.0` portions.
