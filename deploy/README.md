# Memoia deployment

One TypeScript service supports Cloudflare and Docker through separate runtime adapters. Cloudflare uses Supabase/Hyperdrive and Queue/Cron; independent Docker deployment uses its own PostgreSQL/pgvector and a persistent polling worker. Both retain the same API, task identities, leases, checkpoints and business commits. Switching runtime does not roll back database writes.

The build/start entry selects the adapter: Wrangler's `src/index.ts` uses the Cloudflare factory; Docker builds Node artifacts and starts `node-api.js` or `node-worker.js`. Business code does not detect platform globals or branch on a runtime-mode flag. The existing Actions release targets Cloudflare; Docker image publication/remote rollout is a separate, not-yet-added workflow, while local Docker builds use the root Dockerfile.

## Docker: independent PostgreSQL

The root Dockerfile produces a non-root Node 24 image containing the API, maintenance worker, migration CLI and SQL resources. `deploy/compose.yml` runs that image as `api` and `worker`, plus PostgreSQL 17 with pgvector and a persistent volume. PostgreSQL has no published host port; the API defaults to loopback port 8080. No Cloudflare account, Queue, Hyperdrive or Redis is required for this deployment.

Create the private `deploy/docker.env` from `deploy/docker.env.example` and fill the database password, matching URL-encoded `DATABASE_URL`, root `ACCESS_TOKEN` and model credentials. This file is ignored by Git and excluded from builds. Optional provider endpoints and supported `MEMOIA_CONFIG` use the same names and validation as Cloudflare. Do not reuse the example placeholders.

From the repository root, initialize only a new, empty installation:

```sh
docker compose --env-file deploy/docker.env -f deploy/compose.yml build api
docker compose --env-file deploy/docker.env -f deploy/compose.yml up -d postgres
docker compose --env-file deploy/docker.env -f deploy/compose.yml run --rm -e MEMOIA_TRACE_SAME_OWNER=1 api sh -c 'node dist-node/scripts/migrate.js init --target "$DATABASE_URL"'
docker compose --env-file deploy/docker.env -f deploy/compose.yml run --rm api sh -c 'node dist-node/scripts/migrate.js bootstrap --target "$DATABASE_URL"'
docker compose --env-file deploy/docker.env -f deploy/compose.yml up -d api worker
curl --fail http://127.0.0.1:8080/api/healthcheck
```

For an existing installation, preserve its volume, stop and drain both application services, and explicitly run `upgrade` instead of `init`. Use an administrative database identity for migration; a restricted runtime identity needs only the required privileges on `memoia` tables/sequences and the vector extension. Keep initialization credentials out of normal application configuration once setup is complete. No process performs automatic migration or bootstrap. Restore using a compatible TS image and the latest database; never replace later writes with an older snapshot merely to change runtimes.

The worker polls durable PostgreSQL state every five seconds to auto-seal due batches independently, starts due Background tasks asynchronously (capped at `concurrency * 2`, default 8), and runs an independent five-minute `reconcileBackgroundTasks` sweep alongside input and trace cleanup (each with isolated error handling so a cleanup failure never skips sweeping). All three task types run unconditionally in OpenAI Background mode whenever writes and maintenance are enabled; `OPENAI_WEBHOOK_SECRET` is used only to verify `POST /webhooks/openai` signatures. Queue/Cron and polling must not be enabled accidentally as separate installations against diverging databases; intentional shared-database consumers still rely on the same strict Background database fencing.

SIGTERM stops intake and waits for current HTTP work and bounded task slices. Compose gives sixteen minutes before forced termination. An interrupted process resumes through the original task/checkpoint and lease-recovery rules; it does not create another operation or reset retry counts. `restart: unless-stopped` restores processes after crashes or host restarts. Ordinary `compose down` preserves the database volume; remove volumes only when intentionally discarding an installation. Public access requires separately configured HTTPS/authenticated ingress; the template does not change domains, Tunnel or Access settings.

Node packaging and isolated PostgreSQL recovery are covered by local tests. The actual container verification and provider-substitute evidence are reported separately; they do not establish live model quality or Test deployment.

## Cloudflare Workers

Test Worker `memoia-test` 使用 `memoia-maintenance-test` 队列和禁用缓存的 `memoia-db-test` Hyperdrive。Luvel 与 Inspector 的 Test 调用通过各自的 `MEMOIA` Service Binding 到达此 Worker，切换时需同步两处绑定。`https://test-memoia.luvel.app` 是 SDK 的逻辑 origin。Inspector 的站点 `https://test-memoia-inspector.jianify.dev` 继续受 Access 保护，独立 Docker 安装使用可达的 HTTP 地址。

Test CI 使用 Memoia 自身的 Individual Workers Editor、Queues Read 和 Hyperdrive Read（已移除 VPC Service 中转，不再需要 Connectivity Directory Bind）。发布器拒绝配置中的公网路由，并核对远端 workers.dev 和 preview URLs 均关闭；Custom Domains 及各域名路由由资源负责人在发布前后用既有管理权限只读核对。

Memoia 使用 TypeScript Worker。普通 push 不触发发布；Test 仅在明确验收时手动运行 `deploy-test.yml`，并要求所选 SHA 仍是当前 `test` HEAD。Online 使用当前 `release` HEAD 上的 `vMAJOR.MINOR.PATCH` 标签，先运行完整验证并构建固定制品，发布 Job 等待 GitHub `online` Environment 审批，审批后再次确认标签及 HEAD 并校验制品。`MEMOIA_TEST_DEPLOY_ENABLED` 必须为 `true` 才执行 Test 发布。两环境共用组织 Actions Secret `CLOUDFLARE_ACCOUNT_ID`，各自的 GitHub Environment 提供独立的 `CLOUDFLARE_API_TOKEN`。仓库和 Environment 不重复配置 Account ID，以免覆盖组织值。

`deploy-test.yml` 和 `deploy-online.yml` 在核对发布来源后，先串行执行数据库 `upgrade`，成功后才部署 Worker。各自的 GitHub Environment 通过 `DATABASE_URL_POOLER` Secret 仅向迁移步骤提供连接串。GitHub IPv4 Runner 通过 node-postgres（`pg` 8.23.1）连接 Supabase Session Pooler 的 `5432` 端口时，`DATABASE_URL_POOLER` 必须包含 `uselibpqcompat=true&sslmode=require`。仅设置 `sslmode=require` 时，`pg` 会严格校验证书链，导致迁移报错 `self-signed certificate in certificate chain`。迁移使用仅有 `memoia` schema 迁移所需权限的专用角色，例如 `memoia_migrator_test`。首次空库的 `init` 和 `bootstrap` 仍由负责人显式执行，独立 Docker 部署继续手动执行 `upgrade`。工作流分别报告迁移和发布结果，回滚 Worker 版本后，已提交的数据库迁移仍然生效。[Supabase 连接说明](https://supabase.com/docs/guides/database/connecting-to-postgres)

每个环境先发布兼容匿名事件的用量消费者，再运行 Memoia 的 `0012_anonymize_usage_events`。Luvel 用量同步和 Inspector 项目用量页须使用接受 `user_id: null` 的 SDK，Luvel 继续按原明细 ID 去重入账。迁移一提交，仍在运行的旧 Worker 就可能导出匿名记录。
迁移提交后已有用量明细会保留，但旧 Worker 在切换期间或发布失败回退后仍可能漏记删除用户的迟到用量，发布验收须确认新 Worker 已接管用量写入流量。

## 本地验证和推送

分别在 `src/worker`、`sdks/typescript` 和 `src/mcp` 安装 Node 22 与 pnpm 10.34.10 的冻结依赖（`pnpm install --frozen-lockfile`）。常规无容器验证与默认 Test 推送不依赖 Docker、PostgreSQL 客户端工具或真实数据库：

```sh
src/worker/node_modules/.bin/tsx scripts/verify.ts offline
src/worker/node_modules/.bin/tsx scripts/test-push.ts install
src/worker/node_modules/.bin/tsx scripts/test-push.ts push
```

- **常规无容器模式（`scripts/verify.ts offline` / `pnpm verify:offline` / 默认 `scripts/test-push.ts push`）**：运行工具脚本类型检查与测试、Worker 类型检查/离线测试/构建、SDK 校验与测试以及 MCP 检查与测试；隔离并剥离全部数据库/Redis 环境变量，跳过真实 PostgreSQL/Redis 集成测试（输出明确标明未跑实库，不等价于实库通过）。
- **显式完整实库模式（`scripts/verify.ts full` / `pnpm verify` / `scripts/test-push.ts push --full`）**：用于特别重大回归或敏感数据迁移等经负责人判断需要实库验收的场景，启动 Docker 前须明确授权。需要 Docker 及 `pg_dump`/`pg_restore`（位于 PATH 或由 `MEMOIA_TEST_PG_TOOLS` 指定），启动本批独立 pgvector PostgreSQL 和 Redis、初始化测试库并运行全部集成测试；依赖或数据库不可用即失败，取消与失败时仅清理本批已启动容器。

上述检查结果均不是线上部署或真实模型验收。推送要求已安装 `.githooks`、干净工作区且远端 Test 为候选祖先；检查通过且候选未变后，才携同轮校验凭证（区分 `offline`/`full`）执行推送。hook 校验目标 SHA、远端基线与同轮凭证，直接推送 Test 或非快进推送会被拒绝。无需上传平台、数据库或模型凭据。Online 仍由 `.github/workflows/deploy-online.yml` 在云端执行 `scripts/verify.ts full`。

## 资源与发布

Test 的资源清单、首次注册、停写迁移顺序、命令及完整链路通过条件统一见 [Test 切换清单](../docs/guide/typescript-worker-migration.md#test-cutover-checklist)。首次 Worker 注册须先按确认的资源初始化流程完成；现有发布器要求目标及绑定已存在，不承担自动创建，不能通过删检查或手工发布业务候选绕过门禁。

`src/worker/wrangler.jsonc` 声明目标 Worker 和现有 Hyperdrive ID，并关闭 workers.dev 与 preview URLs。发布器核对已有的 Hyperdrive、Queue consumer 和 Cron，缺失或漂移会阻断发布。`MAINTENANCE_QUEUE` 仍为现役绑定，仅承载 `kind: "user"` 30s 防抖封箱提示（到期封箱后直交 Background），不再发送或消费 `flush`/`fact_flush` 旧任务。Test 候选启用写入与维护，资源切换时由负责人协调 Luvel、Inspector 和 Queue 投递。Online 的 Worker 环境配置尚未完成。

对应的 GitHub Environment 提供运行时 Secrets。`ACCESS_TOKEN` 和 `OPENAI_API_KEY` 必填。`OPENAI_BASE_URL`、`OPENAI_WEBHOOK_SECRET`、`EMBEDDING_API_KEY`、`EMBEDDING_BASE_URL`、`MEMOIA_CONFIG`、`ADMIN_URL` 和 `ADMIN_TOKEN` 按需提供。发布器验证 `MEMOIA_CONFIG` 是 JSON 对象，并将本次提供的值写入 `0700` 临时目录中的 `0600` JSON 文件。占位 Worker 可以从空的密钥配置开始。省略可选值时，Wrangler 保留该 Worker 版本已有的同名密钥。`OPENAI_WEBHOOK_SECRET` 仅用于 `POST /webhooks/openai` 验签；缺省时 `/webhooks/openai` fail-closed 返回 503，不影响普通 `/api/*`，也不再切换回退旧 `queue` 模式或关闭五分钟巡检（事实提取、画像维护、事件维护三类任务无条件走 OpenAI Background）。`0016_background_execution` 迁移前须先停止所有旧写入者并排空在途写入。

新增五分钟输入清理和每日用量清理触发器时，资源负责人先按 [Test 切换清单](../docs/guide/typescript-worker-migration.md#test-cutover-checklist) 登记，Actions 会核对实际配置。

`deploy/release.ts` 使用锁定的 Wrangler 4.155.0 执行 `versions upload --no-x-provision --secrets-file`。上传后核对本次提交的每个密钥都在该版本中有唯一的 `secret_text` 绑定，同时核对 Hyperdrive、Queue 和开关。发布器随即清理临时 JSON，再切换 100% 流量并读回活动版本与绑定。Online 的候选 Job 生成与源码和配置绑定的制品，审批后的发布步骤才接收业务密钥，校验制品与 manifest SHA256 并通过 `--no-bundle` 上传。Wrangler 的普通进程环境与本地 env 文件均不承载业务密钥。发布失败后先读回平台实际状态。

Memoia Test 的 HTTP Placement 为 `aws:ap-northeast-1`。`env.test` 声明指向自身的 Service Binding `SELF`（`service: "memoia-test"`，不设 `entrypoint`，命中默认 HTTP `fetch()`），配合专用 Secret `INTERNAL_DISPATCH_SECRET` 将 `*/5 * * * *` Cron 与有效 `kind: "user"` Queue 消息签名转发至不可路由的虚拟地址 `https://memoia-self.internal/_internal/{scheduled,queue}`，同时保留 `0 0 * * *` 每日清理与未知队列消息在原入口处理；`deploy/release.ts` 仅在 `deploy test` 时强校验 `SELF`（无 `entrypoint`）和 `INTERNAL_DISPATCH_SECRET`，回滚至无这两项的历史版本仍可通过。阶段 2 实测前须在 Test GitHub Environment 配置 `INTERNAL_DISPATCH_SECRET`，并以 Cloudflare Observability 两条独立 Invocation 的平台原生 `colo` 为权威依据核对 `internal_dispatch_id` 串联结果。`memoia-test` 已移除 `OPENAI_RELAY` VPC Service 绑定与 `OPENAI_TRANSPORT="vpc"`，所有 OpenAI 调用（Responses、Embeddings、Background、Cancel）均从 `aws:ap-northeast-1` 经原生 `fetch` 直连官方 `https://api.openai.com/v1`（或显式配置的 `OPENAI_BASE_URL` / `EMBEDDING_BASE_URL`）。`deploy/release.ts` 在 `deploy test` 切流前与切流后拒绝配置或远端版本残留 `vpc_services`、`OPENAI_RELAY`、`vpc_service` 或 `OPENAI_TRANSPORT`，而在 `rollback test` 时仍兼容回滚至历史带 `OPENAI_RELAY` + `OPENAI_TRANSPORT="vpc"` 的锚点版本（如 `afbaa062...`）以及更早无 `SELF` 的历史版本（如 `5f6175d7...`）。

## 版本恢复

已明确授权并确认数据库和队列兼容后，使用 `deploy/release.ts rollback test|online <Worker-Version-UUID>` 恢复指定 Worker 版本。恢复前核对当前环境的 Hyperdrive 和 Queue 归属、consumer、Cron 及缓存。目标版本须属于当前 Worker，并使用同一环境的 Hyperdrive 和 Queue，带有 `ACCESS_TOKEN` 和 `OPENAI_API_KEY` 密钥绑定。开关可以保留合法的历史值。切流后再次核对实际活动版本和绑定。数据库结构与数据恢复须另行评估，版本恢复不会撤销数据库变更。
