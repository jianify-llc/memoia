# Memoia backend test coverage

Use this guide to select tests for Memoia's current API, storage and runtime behavior. PostgreSQL fixtures require an isolated test database. Live-provider and production behavior require separate evidence.

| Behavior | Test suites | Remaining validation |
| --- | --- | --- |
| Source review, quality and extraction | `extraction-validation`, `business-parity-evidence`, `business-parity-quality`, `embedding`, `model-config`, `model-usage`, `facts-integration` | Three fixed examples with negative grading checks cover correction, uncertainty and small talk. Full corpus and live-model quality remain unverified. |
| Source identity, incremental import, pagination, evidence, corrections and deletion | `facts-integration`, `facts-temporal`, `facts-canonical`, `source-scale`, `business-parity-evidence` | The suite exercises core atomicity and evidence boundaries. Coverage of additional race orderings, pagination and temporal scenarios is partial. |
| Permanent forgetting and user ownership | `facts-integration`, `business-parity-pg`, `database-lease`, `http-integration`, `http-auth`, `http-routes` | PostgreSQL tests cover forgetting during extraction and maintenance with a delayed local provider, stale queue wakeup and project isolation. Other race orderings remain unverified. |
| Retrieval, ranking, search scope and budget | `retrieval-query`, `retrieval-budget`, `retrieval-bounded`, `business-parity-pg`, `http-query-routes` | PostgreSQL tests check all three query types for cross-user/project and excluded-ID boundaries, plus default budgets. Live embedding ranking and additional bundle exclusion combinations remain unverified. |
| Maintenance, flush, read pages and impact | `maintenance-agent`, `maintenance-integration`, `maintenance-recovery`, `maintenance-consistency`, `model-usage-maintenance` | The suite exercises checkpoint recovery, ownership, no-op, replay and uncertain commits. Process recovery has its own suite below. |
| Configuration, profile/topic and storage | `service-config`, `model-config`, `maintenance-integration`, `facts-integration`, `business-parity-pg` | History checks affected evidence is removed from all three revision fields while unrelated entries remain. Per-topic retrieval and additional history cases remain unverified. |
| HTTP, SQL and database | `http-routes`, `http-auth`, `http-integration`, `database-lease`, `database-timeout` | The suites use local HTTP and database boundaries. Network and platform behavior require deployed tests. |
| Schema and data transfer | `database-migration`, `database-migration-recovery`, `database-migration-transfer`, `database-migration-upgrade`, `facts-integration` | Coverage applies to the tested upgrade paths and database fixtures. Production data needs its own preflight and readback. |
| Numeric model usage and safe diagnostics | `model-usage`, `model-usage-maintenance`, `embedding`, `business-parity-observability` | Provider billing and remote trace correlation require separate verification. |

Suite names refer to `src/worker/tests/<name>.test.ts`. PostgreSQL tests need the required local database. Consult the run report for the result on a specific candidate.

`facts-integration` covers a 1,000-message already-processed import using batch identity reads, fixed input expiry and configurable cleanup. `retrieval-bounded` ranks and caps more than 1,000 associated entries in SQL before evidence hydration. `service-config` checks shared service configuration, supported null values and errors that omit configuration values.

Node adapter tests cover real HTTP authentication, shutdown and port conflicts (`node-api`), packaging of both executors and migration resources (`node-build`), database pool ownership (`runtime-lifecycle`), PostgreSQL polling, notification reservations, user exclusivity, checkpoint continuation and in-flight drain (`node-worker-pg`), and worker process recovery (`node-worker-process`). `maintenance-recovery` exercises the shared slice, lease and unknown-commit behavior.
