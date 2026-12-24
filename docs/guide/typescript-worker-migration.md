# TypeScript Worker migration

This guide describes the Cloudflare TypeScript runtime and coordinated Test database migration. Independent Node/Docker deployment uses the same service and its own PostgreSQL/pgvector; see [Docker setup](../../deploy/README.md#docker-independent-postgresql). Local checks do not authorize or prove a Test cutover.

## Ownership and execution

Memoia remains an independent repository. Jianify-authored portions are licensed under MITNC-1.0 (`LicenseRef-MITNC-1.0`, source-available, excluding Anthropic, PBC), and inherited upstream Memobase portions remain under Apache-2.0; see `NOTICE`. Its Test Worker is `memoia-test`. Memoia owns the `memoia` schema and `memoia.__drizzle_migrations`. User UUID values are shared, without cross-schema foreign keys or automatic account cascades.

Luvel appends messages through the SDK and Service Binding. The Session ID identifies its Blob. After the Session ends, a flush fixes the unprocessed range and registers a Fact task. Luvel follows the original receipt, polling every five minutes while it is pending. A committed append acknowledges staging only. It does not acknowledge Fact extraction.

Fact extraction and unified Profile/Event maintenance execute unconditionally in OpenAI Background mode (`execution_mode = 'background'`). `memoia-maintenance-test` (`MAINTENANCE_QUEUE`) carries only `kind: "user"` 30-second debounce sealing hints; unknown message shapes are logged and acknowledged without running legacy tasks. Legato owns execution state in `memoia.queue_tasks`; Operations and Blobs retain domain receipts and batch membership. A batch becomes eligible 30 seconds after the latest Fact completes or 120 seconds after the first, whichever comes first. If a debounce hint is missed, the next five-minute reconciliation scan seals it and sweeps pending, retry-wait, expired, and `model_running` Background tasks. Model waits run asynchronously outside SQL transactions, and `OPENAI_WEBHOOK_SECRET` controls only `POST /webhooks/openai` signature verification.

Each Background attempt uses strict PostgreSQL fencing (`execution_mode = 'background'`, `status = 'running'`, `lease_id`, `run_attempts`, and unexpired `lease_expires_at`). There is no background heartbeat or lease renewal during model waits. When an unconfirmed submission or expired start lease is encountered, the five-minute sweep reclaims expired temporary leases via `reclaimExpiredBackgroundInTx` (or takes over terminal responses via `claimBackgroundResponseInTx`) without auto-resending unknown submissions. Profile/Event writes commit independently with version checks, and successful writes are retained when a later step fails. Legato confirms final task ownership. Fact publication commits its facts, index and receipt together.

## Configuration and readiness

`wrangler.jsonc` records the approved Test resource bindings, including the nonsecret Hyperdrive ID. The current Test candidate sets `MEMOIA_WRITES_ENABLED` and `MAINTENANCE_ENABLED` to `true`. If a separate data migration requires a write pause, disabling writes blocks new Queue/Cron mutations, including input cleanup. Existing invocations still need to drain. Shared resource creation, role grants, binding activation, routing and deployment require separate cutover approval.

| Binding/config | Source and purpose |
| --- | --- |
| `HYPERDRIVE` | `memoia-db-test`, using a Memoia-specific database role against Luvel Test Supabase with query caching disabled. |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | Current completion credentials and endpoint; copied only through authorized secret/config maintenance. |
| `EMBEDDING_API_KEY`, `EMBEDDING_BASE_URL` | Optional independent embedding connection, preserving OpenAI/Jina/Ollama behavior. |
| `ACCESS_TOKEN` | Existing root administration credential; not a public frontend value. Project keys remain in PostgreSQL. |
| `ADMIN_URL`, `ADMIN_TOKEN` | Optional existing external billing endpoint and its Bearer secret; preserve these field names during migration. Store the token as a secret. |
| `MEMOIA_CONFIG` | Optional JSON object with model, reasoning, embedding, budget and topic settings, including supported gateway headers/query. The release workflow supplies it as a secret when set. |
| `MAINTENANCE_QUEUE` | Carries `kind: "user"` 30-second debounce sealing hints only; due batches are sealed and submitted directly to OpenAI Background. |

Project model, reasoning, Fact overrides, language, topics and tags remain in project configuration. Prompt files are imported from the Worker prompt source; fixed instructions are sent every round. Public 12h and implicit 30m boundaries use the existing model/endpoint capability gate. Native `previous_response_id` carries tool continuations; no Session or persistent local model-history table is added.

The shared provider preserves `llm_openai_default_header` and `llm_openai_default_query`, which can contain gateway credentials. Topic and Subtopic names retain their existing normalization. SDK tool errors retain their original domain/SQL retry classification. A `conversation_locked` response retries the same parent/input in Standard within existing limits; persistent locks defer the original flush. Safe cache diagnostics log only allowlisted categories, reasons and numeric counts, independently of completion and usage accounting.

One strict service-config parser is shared by invocation initialization, model selection, provider construction, cache capability checks and temporary-input retention. Valid nullable legacy settings remain supported; retired keys must be removed or mapped to their documented bindings instead of being silently ignored. The chosen default is `text-embedding-3-large / 1536`, matching the target vector columns. Preserve the source's actual model and dimension, including explicit overrides: changing the default does not convert existing vectors, and equal dimensions do not make different models interchangeable. Project identity remains part of authentication and data ownership.

The compatibility date is pinned to `2026-10-30`, the supported maximum of the locked local workerd binary. Future updates require the same runtime tests; setting a newer unsupported date does not validate newer behavior.

Database calls use a bounded connection wait, client query timeout and short transaction deadline; timed-out or broken connections are discarded, including when rollback or pool shutdown cannot complete. Temporary transport failures are retryable, while permanent SQL and business failures keep their original classification. The database layer never replays a statement or transaction. If a COMMIT response is lost, its outcome is unknown: maintenance locks and reads the original Task receipt before recording failure, and an already successful Task cannot be overwritten. Recovery retains the same Operation and checkpoint; it does not repeat completed model work or create a replacement receipt. Other callers must resolve uncertain writes using their own original receipt.

Cloudflare Test Inspector keeps its authenticated public website and reaches Memoia through the `MEMOIA` Service Binding. The SDK supplies the request URL internally. A standalone Docker Inspector uses reachable HTTP transport. Inspector and Luvel must select the same database/project after cutover; existing pages and optional Playground behavior are unchanged.

## Test cutover checklist

This checklist prepares a Test-only cutover; it does not authorize commits, shared migrations, resource changes or deployment. The release owner coordinates Memoia and Luvel; platform resources and permissions follow the existing human/Agent operating boundary. Do not touch Online or unrelated workspace changes.

### Resources and inputs

| Item | Required state before activation |
| --- | --- |
| Source | Record the actual source database/schema, Alembic revision (`0015_event_time` or `0016_source_cascade`), retained table inventory, Redis installation ID, effective model/configuration and unresolved Operations. Extra source tables are not implicitly covered by the copy tool. |
| Luvel Test Supabase | Record the actual project reference and database target. Memoia owns only `memoia`; preserve Luvel tables, extensions and migration ledger. Check the vector extension version/namespace without moving it. |
| Database roles | A migration identity owns Memoia DDL/ledger; a dedicated runtime identity has schema usage and required DML/extension permissions only. Do not expose `memoia` to the Data API or grant frontend `anon`/`authenticated` access. Budget Luvel and Memoia connections together. |
| Hyperdrive | Use `memoia-db-test` with the runtime role and query caching disabled. `env.test.hyperdrive` records its ID for binding `HYPERDRIVE`. |
| Worker | `memoia-test`, with `workers.dev` and preview URLs disabled and both Test enablement flags set to `true` in the release candidate. Test callers use Service Binding. Inspector keeps its Access-protected URL. |
| Queue and Cron | `memoia-maintenance-test` uses producer binding `MAINTENANCE_QUEUE` and one consumer owned by `memoia-test`, with batch size 1, concurrency 4 and 3 retries. The resource owner controls Queue delivery. Schedule `*/5 * * * *` for both reconciliation and expired inputs, and `0 0 * * *` (UTC) for expired usage. The publisher verifies consumer and Cron settings. |
| Secrets/configuration | Set `DATABASE_URL_POOLER`, `ACCESS_TOKEN`, `OPENAI_API_KEY` and applicable optional values in GitHub `test` Environment Secrets. See the [deployment guide](../../deploy/README.md#cloudflare-workers) for the key list. Keep project keys and project configuration in PostgreSQL. |
| Test callers | Luvel Server and Inspector both target `memoia-test` through their `MEMOIA` Service Bindings and select the same project. `MEMOIA_PROJECT_TOKEN` selects Luvel's project. `MEMOIA_API_URL` supplies its HTTP origin when no Service Binding is configured. A configured Binding is the only transport path for that invocation. |
| Actions | Set `MEMOIA_TEST_DEPLOY_ENABLED=true` as an available repository or organization variable. Use the shared organization `CLOUDFLARE_ACCOUNT_ID` and the `test` Environment's `CLOUDFLARE_API_TOKEN`. Luvel publication credentials need read access to the target Worker's metadata. |

The resource owner registers a placeholder Worker and configures its bindings, Queue consumer and Cron before running `deploy-test.yml`. [The publisher](../../deploy/release.ts) verifies these resources and supplies runtime secrets with the first business version. The deploy step writes a temporary `0600` JSON file for `versions upload --secrets-file`, verifies the uploaded secret bindings, and removes the file. Online uses the same upload process after GitHub Environment approval. The Online candidate build has no runtime secrets.

`deploy-test.yml` and `deploy-online.yml` run `upgrade` in the deployment job after checking the release source and before deploying the Worker. Only the migration step receives the `DATABASE_URL_POOLER` GitHub Environment Secret. From the IPv4 runner, use the Supabase Session Pooler on port `5432` with TLS and a dedicated role limited to the privileges needed to migrate the `memoia` schema, such as `memoia_migrator_test`. Run `init` and `bootstrap` explicitly for a fresh installation. Independent Docker upgrades remain manual. The workflows report migration and deployment outcomes separately. Worker rollback leaves committed migrations in place.

### Execution order and completion checks

When replacing the Test Worker and Queue while keeping the existing database, coordinate pausing and draining the old writers with Luvel and Inspector, then publish `memoia-test` once with both flags enabled. Update both callers' Service Bindings and resume Queue delivery through the approved cutover. Use the database migration steps below when moving data to a different database.

For an explicitly approved fresh Test installation, use `init` and `bootstrap`, create new scoped project keys, and verify that all callers select that project. Skip historical copy and usage transfer; keep the old environment intact until normal-chain acceptance. After checking the target schema/project, restricted runtime role, Hyperdrive, Queue and absence of pending or unknown work, publish the enabled candidate once through normal Actions. There is no need to publish disabled business code first. Verify internal health and the protected Inspector before resuming callers. Old Luvel receipts and external IDs do not demonstrate memory coverage in the new project. Pause callers during their coordinated target/key switch, and do not start a global backfill as part of initialization. The sequence below covers the separate data-preserving cutover.

| Step | Action | Completion evidence |
| --- | --- | --- |
| 1. Freeze candidates | Freeze Memoia/Legato/SDK and Luvel source/package identities, OpenAPI and effective configuration. Verify Luvel's pending task migrations against its actual Test ledger before choosing its release; local numbering alone is insufficient. Reuse matching local evidence and run required checks for changed scope. | Candidate/package hashes, local test results, exact target identities, migration list and the agreed old-service pause/drain procedure. |
| 2. Prepare closed target | Complete resource preparation above. Initialize an empty Memoia target once. Do not `bootstrap` a data-copy target. Publish the disabled Memoia candidate through `deploy-test.yml` from current `test` HEAD. The workflow upgrades the initialized target before deploying. | Successful migration summary, actual active version, both flags `false`, correct disabled-cache Hyperdrive, Queue/Cron and restricted database permissions. Health alone does not verify schema/data. |
| 3. Pause and drain source | Using the agreed existing maintenance controls, stop new Luvel/Inspector/other-client memory writes and old maintenance claims; let in-flight requests, models and SQL finish, then stop the old writers. Do not detach domains, discard tasks or change unrelated Cron/Queues. | No executing source writer/transaction and no flush owner. `copy` rejects even an expired non-null owner; unresolved ownership must be investigated, not cleared by blanket SQL. Preserve unowned pending/unknown work and original identities. |
| 4. Preserve source state | At the same quiescent point preserve actual source PostgreSQL and Redis recovery material, counts, receipts and original input expiry. Confirm the source model/1536 compatibility before copying. | Restricted recovery files and a source inventory. `snapshot.ts` only exports `memoia`; if the source is `public` or another schema, use the separately agreed manual backup covering that actual source. Do not claim the Memoia-only archive covered it. |
| 5. Copy memory | One operator runs `copy` into the initialized but data-empty target. The source stays quiescent. The source role must have full read access to the copied rows and columns. The tool verifies types, counts, digests and constraints and creates Legato tasks within one target transaction. The content check distinguishes SQL `NULL` from a JSONB `null` value. | Confirm COMMIT and target records/receipts, not only per-table `verified` output, which occurs before COMMIT. Other Luvel schemas and ledgers remain unchanged. |
| 6. Transfer usage | After copying projects, run `usage-transfer.ts` into empty `usage_counters`. Preserve separate day/month buckets, bigint values and absolute expiries; compare the output file with committed target counters. | Required current-month counters are present and match. Missing/expired/unknown values block acceptance; do not substitute zero. A JSON file alone is not proof of SQL commit. |
| 7. Read-only acceptance | Keep both flags `false`. Verify copied project/user identities, Facts, Profile/Event, evidence, original Operations, Blobs, tombstones and task states using non-generating reads. Verify auth and write rejection. Take a target `memoia` snapshot after usage transfer and before enabling writes. | Memoia reads match the copied target/project. Actual Luvel and Inspector Service Binding readback follows their switch in step 8, before caller writes resume; do not point them at the empty target earlier. Search can call embedding, so any paid search is part of the separately agreed model acceptance. |
| 8. Activate | After read-only acceptance, publish a frozen candidate with both flags explicitly `true`, then deploy the compatible Luvel Server and switch Inspector's Service Binding through their authorized paths. Keep affected callers paused until they reach the same target. Read back actual versions/bindings/flags before resuming new memory writes. | No old writer remains. Opening writes also enables Cron's expired-input cleanup; `MAINTENANCE_ENABLED=false` alone does not pause that cleanup. Inspect legitimate retained backlog and its expected cost before enabling maintenance. |
| 9. Normal-chain acceptance | Run the fixed normal sample below once. Only then retire the old service/Redis and keep the agreed recovery materials. | Original identities and first results demonstrate the chain; a deployed Worker, empty physical Queue or completed old receipt is not acceptance. |

The new Worker's flags do not pause the old deployment. A closed consumer may acknowledge notifications; PostgreSQL tasks/Blobs and reconciliation remain the recovery source. Configure enablement in the published candidate and verify actual values; a dashboard-only edit can drift from the next upload. Each Actions invocation must still target current `test` HEAD, including the later enablement candidate.

Commands below run from the Memoia repository root **only after execution is authorized**, with explicitly supplied task-specific connection variables and shell tracing disabled. They are examples of the checked CLI, not automatic environment discovery:

```sh
# Fresh target only; for an initialized target replace init with upgrade.
src/worker/node_modules/.bin/tsx src/worker/scripts/migrate.ts init --target "$MEMOIA_MIGRATION_TARGET_URL"
src/worker/node_modules/.bin/tsx src/worker/scripts/migrate.ts copy --source "$MEMOIA_MIGRATION_SOURCE_URL" --source-schema "$MEMOIA_MIGRATION_SOURCE_SCHEMA" --target "$MEMOIA_MIGRATION_TARGET_URL" --source-quiesced
src/worker/node_modules/.bin/tsx src/worker/scripts/usage-transfer.ts --redis-url "$MEMOIA_MIGRATION_REDIS_URL" --database-url "$MEMOIA_MIGRATION_TARGET_URL" --installation-id "$MEMOIA_MIGRATION_INSTALLATION_ID" --file "$MEMOIA_MIGRATION_USAGE_FILE" --source-quiesced
src/worker/node_modules/.bin/tsx src/worker/scripts/snapshot.ts export --source "$MEMOIA_MIGRATION_TARGET_URL" --file "$MEMOIA_MIGRATION_TARGET_ARCHIVE"
```

`bootstrap` is only for a fresh installation with no copied users/projects. These tools do not read application `.env`; connection strings, archives and model keys must not enter CI artifacts or public logs. Run only one copy/transfer process for the target.

### Normal-chain acceptance

Use a separately authorized dedicated Test account with current memory entitlements. Do not reuse a cleaned account or change thresholds, timezone, Cron or Gift to force the sample through. Freeze expected semantics and source/message identities before generation; use normal chat and the actual compression trigger, waiting for natural day-end when required.

1. **Luvel compression:** retain the original compression Task, fixed message IDs, encrypted summary/watermark result, `memory_store_logs` and provider import Task. Summary, watermark and memory intent must agree; a summary alone is insufficient.
2. **Asynchronous Fact import:** confirm the append receipts and session Blob, seal the selected append IDs, and follow the original Fact flush through its completed receipt. Verify message identities, Fact evidence and indexes, and that completion erases temporary input. Use the original receipt after a lost response. Historical synchronous receipts remain readable, and retry does not restart their retired executor.
3. **Automatic flush:** observe normal 30-second quiet/120-second sealing, Queue delivery and the same flush Task/Operation. Newly completed Blobs remain for the next sealed batch. Query running/unknown handles instead of starting duplicate flushes.
4. **Derived update and retrieval:** confirm the same user's Profile/Event commit together, complete supported content and consistent Fact relationships, then check normal `facts`/`events`/`profiles` responses and ID exclusions from Luvel and Inspector. Record actual model/tier, usage/cache counts, elapsed time and controlled Task/Operation trace IDs.
5. **Correction/deletion:** if included in the approved sample, correct one Fact in Inspector and delete one original Luvel message through normal APIs. Confirm original receipts, immediate Fact/evidence effects and subsequent flush updates; independently supported and unrelated content remains. Do not inject invalid IDs, alter tool results or manufacture failures in shared Test.
6. **Cleanup:** the account owner performs normal sample/account deletion; confirm Memoia forgetting/tombstones and no remaining runnable writes for that identity. Preserve minimal audit evidence; do not directly clear tables or another account's memories.

Short normal samples do not prove a real twelve-minute yield, lease takeover, Flex fallback, cache hit or 256K compaction. Report only observed cases; retain local deterministic recovery evidence separately. No repeated paid runs to obtain a passing result, and no full backfill of unrelated users.

## Recovery

Stop and drain TS ingress and consumers before switching to an earlier compatible TypeScript release. It must support the same latest database schema and task state; preserve original receipts and unknown outcomes. Never restore an older snapshot over new writes. Archives restore only into an empty memoia schema for isolated recovery or verification; they are not a rollback of a live target. Before restoring, provision a compatible vector extension in the same namespace used by the archive and check the restore role's schema/type permissions; the archive contains only `memoia` and does not install external extensions. Restore checks the archive table of contents and rejects unsupported or non-memoia entries. Only restore trusted archives made by this tool, using a role restricted to Memoia DDL: table-of-contents filtering cannot prove that SQL inside a function or trigger has no external side effects.

| Interrupted step | Check before retry |
| --- | --- |
| `init` / `upgrade` | `init` is not idempotent. Inspect the real schema/ledger; once initialized, use `upgrade`. Unknown COMMIT must be resolved from the ledger before another attempt. |
| `copy` | It is one target transaction, not a concurrency lock. Retry only after confirming it did not commit, retained target tables remain empty and the source is still quiescent. Never replay a successful copy or clear unknown state to make it pass. |
| Usage transfer | The 0600 JSON is written before SQL commit. Read target counters first; retry only into empty counters with a new file path and still-quiescent source. There is no CLI for restoring counters from that JSON. |
| Snapshot | Export to a new path. Prepare an isolated empty `memoia` schema and the archive's vector extension. A rejected restore rolls back its data and objects. The empty schema created before restore may remain. Verify the target state before retrying. Complete the [trace access checks](#trace-access-after-snapshot-restore) before resuming the Worker. |
| Publish / rollback | Read the actual active version, bindings and enablement first; a command failure does not prove that no switch occurred. Historical version flags may be `true`, so rollback alone does not establish a write pause. |

After target writes begin, only a compatible TS release may use that same latest database. Do not point callers back to the stale source. If this first TS release has no compatible accepted predecessor, keep the affected path paused and fix forward rather than inventing an instant rollback.

Copy accepts sources at Alembic revisions 0015_event_time and 0016_source_cascade. The source revision check reads the original schema. The target uses its Drizzle migration ledger and verifies the columns and contents of the retained tables. The source Alembic marker, buffer zones, general Blobs and user statuses are excluded from the transfer. Resolve any remaining business data in those source tables before cutover. Copy validates the retained data against the target constraints without modifying the source.

### Trace access after snapshot restore

Keep the destination offline. A snapshot restored with `snapshot.ts restore` retains trace rows and row-level security. It omits source role grants and the three source-specific trace policies. Provision ordinary destination privileges, including schema usage, separately.

For a snapshot that includes migration 0015, verify the Worker login for the destination. Run the following as the table owner.

- With a separate login, set `MEMOIA_TRACE_RUNTIME_ROLE` to the verified login and leave `MEMOIA_TRACE_SAME_OWNER` unset. Run `migrate.ts upgrade --target-env MEMOIA_MIGRATION_TARGET_URL --restore-trace-access` once. This uses the existing migration transaction to grant trace SELECT, INSERT and DELETE and recreate the three policies. It refuses existing policies.
- With a shared owner in an isolated environment, set only `MEMOIA_TRACE_SAME_OWNER=1`. For a snapshot older than 0015, use the normal upgrade with the destination identity. The migration creates access when it first installs the table.

Run `migrate.ts upgrade --target-env MEMOIA_MIGRATION_TARGET_URL` to audit the result and verify access with the destination login. If the access step fails, the restored data remains in place. Inspect the role and policies before retrying the access step. Keep the Worker offline until verification passes.

## Verification evidence

Local checks include real PostgreSQL migration/constraint/lease tests, current API validators, simulated provider failures, final Agents SDK HTTP requests, and a built workerd Worker using a real Service Binding and local Hyperdrive bridge. The standalone SDK and Luvel adapter have their own tests. None of these asserts a real-provider cache hit, model quality improvement, actual 256K compaction or shared Test deployment.

Migration checks use `MEMOIA_TEST_ADMIN_DATABASE_URL` for an isolated PostgreSQL administrator with database and role creation permissions and access to the vector extension. Set `MEMOIA_TEST_DATABASE_URL` for the regular database integration suite and use an isolated local Redis only for usage-transfer verification. A skipped check is not acceptance.

Run the [full local gate](../../deploy/README.md#本地验证和推送) for the frozen candidate as required; database cases need explicit isolated targets. [.github/workflows/verify.yml](../../.github/workflows/verify.yml) checks Worker types/build and SDK generation/build/types without publication; it does not run the full local PostgreSQL/Redis/business suite. [deploy-test.yml](../../.github/workflows/deploy-test.yml) upgrades the initialized Test database and publishes the current `test` HEAD when authorized. Run the normal-chain acceptance checks separately.

The migration CLI applies `0010_qualify_memory_checks` in sequence when upgrading an older ledger. It qualifies the legacy trigger functions retired by `0013_simplify_memory_triggers`.
