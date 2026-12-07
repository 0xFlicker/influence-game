# AWS Scale-to-Zero Compute & Database Architecture

The House runs in AWS account `978355607658` (`us-west-1`, with `us-east-1` for CloudFront ACM certificates and `terraform-house-crons`). When no games are running and no spectators are connected, app, worker, WebSocket, and database compute scale to zero (`0` Lambda microVMs, `0` ECS Fargate tasks, `0.0 ACU` Aurora Serverless v2).

## Stack Topology (`falsefloor/infra`)

| Stack | Region | Purpose |
| --- | --- | --- |
| `HouseNetwork` | `us-west-1` | Dual-AZ VPC (`10.42.0.0/16`), free S3 & DynamoDB Gateway Endpoints, `1..1` ARM64 `t4g.nano` outbound NAT ASG, isolated `staging`/`prod` Security Groups |
| `HouseDatabase-{staging\|prod}` | `us-west-1` | Aurora PostgreSQL 17.4 Serverless v2 (`MinCapacity=0`, `MaxCapacity=2/4`, `SecondsUntilAutoPause=600`, `idle_session_timeout=60000`, `idle_in_transaction_session_timeout=60000`, no RDS Proxy) |
| `HouseAsyncBus-{staging\|prod}` | `us-west-1` | `house-game-launch` & `house-async-jobs` (`visibilityTimeout=32m`) SQS + DLQs, `HouseGameTasks` DynamoDB idempotency table, `GameLauncher` & `GameTaskStopped` Lambdas, one-shot EventBridge Scheduler group |
| `HouseComputeImages` | `us-west-1` | Immutable ECR repositories (`house-api`, `house-api-lambda`, `house-web-lambda`) with `prod-*` lifecycle protection ahead of `sha-*` candidate retention |
| `HouseComputeDeployIam` | `us-west-1` | Least-privilege GitHub OIDC deploy roles (`HouseComputeStagingDeployRole` scoped to `staging` / `main` and `HouseComputeProdPromoteRole` scoped to `environment:house-prod`) |
| `HouseCompute-{staging\|prod}` | `us-west-1` | `HouseApiGateway` (bounded concurrency) & `HouseJobWorker` (`maxConcurrency=2/5`) & `HouseWeb` (`RESPONSE_STREAM` + CloudFront Lambda OAC) Lambdas, `HouseWsApi` + `HouseWsConnections` DynamoDB, and `0.25 vCPU / 1 GiB` ARM64 Fargate `HouseGameWorker`, `HouseMigrate`, & `HouseDbRestore` task definitions |
| `HouseEdgeCertificate-{staging\|prod}` | `us-east-1` | DNS-validated ACM certificates (`staging.thehouse.game` for staging; `thehouse.game`, `www.thehouse.game`, `next.thehouse.game` for prod; `0xflick.com` retired) |
| `HouseEdge-{staging\|prod}` | `us-west-1` | CloudFront distribution, retained S3 `/_next/static/*` OAC bucket, and Viewer-Request CloudFront Functions (`staging_gate` bot shield on staging; `www` redirect + maintenance banner on prod) |

## Application Entrypoints (`Dockerfile.api` & `Dockerfile.web`)

1. **`dist/index.js` (`Dockerfile.api --target=lambda`)**:
   - Atomically loads `/house/app/{env}/active-generation` -> `/house/app/{env}/generations/{generation}/runtime-json-*` Standard `SecureString` chunks via `HOUSE_SSM_ENV_PATH` (`ssm-env-bootstrap.ts`, with backwards-compatible fallback to `/house/app/{env}/runtime-json-*`), stripping any static `AWS_*` / `LINODE_*` / `DOPPLER_*` keys so IAM execution role credentials remain authoritative.
   - Skips boot-time `runMigrations()` and `setInterval` background loops when `HOUSE_RUNTIME_PLATFORM=aws-lambda`, bounding `postgres.js` pools (`max=2`, `idle_timeout=20s`), setting `Bun.serve({ idleTimeout: 60 })` to match CloudFront/Lambda's 60s timeout, and coordinating HTTP DB-backed requests through `database-wake` middleware (`waitForDatabaseReady` with 42s wake budget, 50s warm reuse window, zero-DB bypasses for `/health`, `/api/health`, `/api/config`, `/api/wake-status`, `/`, `OPTIONS`, and `/api/internal/lambda-sqs-events`, and deferred DB wake for `/api/public/snapshots/*`, `/api/game-entries/:slug/card?view=metadata`, `/api/public/agents/:id{,/card,/art}`, and `/api/players/:id`). Exhausted or mid-request transient Aurora wake errors return structured HTTP `503` (`code: "database_waking"`, `retryable: true`, `Retry-After: 3`) rather than HTTP `500`, and safe browser `GET`/`HEAD` requests retry automatically.
   - Serves strictly public, credential-free read projections from S3 (`HOUSE_DATA_BUCKET` under `public-read-projections/v1/` behind the pluggable `PublicProjectionStore` interface in `packages/api/src/services/public-read-projections.ts` and `packages/api/src/services/public-profile-projections.ts`):
     - `GET /api/public/snapshots/seasons` (`seasons/index.json`)
     - `GET /api/public/snapshots/seasons/bundle` (`seasons/default-bundle.json` and `seasons/by-slug/<slug>.json`, with fresh clock-derived `nextDrawAt`/`nextGameTime` and automatic invalidation when a scheduled admission boundary passes)
     - `GET /api/public/snapshots/games/overview` (`games/overview/default.json`)
     - `GET /api/public/snapshots/games/recently-finished` (`games/recently-finished.json`)
     - `GET /api/public/snapshots/games/:idOrSlug/entry` and `GET /api/game-entries/:idOrSlug/card?view=metadata` (`games/completed/<slug>.json` for settled public games only; live/unlisted/hidden games are never persisted and hidden games are purged immediately)
     - `GET /api/public/agents/:id`, `GET /api/public/agents/:id/card`, `GET /api/public/agents/:id/art`, and `GET /api/public/snapshots/agents/:id` (`agents/by-id/<agentId>.json` plus internal-only `agents/art-sources/by-id/<agentId>.json` validated by closed-object allowlists; private strategy prompts, drafts, owner-only fields, internal user IDs, raw `fullBodyReferenceUrl`, and unlisted/hidden games are strictly excluded; served with `no-store` / `private, no-store` so visibility revocation takes effect immediately)
     - `GET /api/players/:identifier` and `GET /api/public/snapshots/players/:identifier` (`players/by-id/<publicId>.json` keyed by stable lowercase `publicId`, plus verified handle alias pointer `players/by-handle/<normalizedHandle>.json` -> `{ publicId }` and automatic invalidation when `seasons/index.json` rolls over; deep history pagination at `/api/players/:identifier/history` remains DB-backed)
     - Cache hits return in ~15-35ms with **0 PostgreSQL queries** (`X-House-Projection: hit`, `X-House-Db-State: bypassed`, with `ETag`/`304` on cacheable discovery snapshots and `no-store` on revocable profile snapshots), leaving Aurora paused at `0.0 ACU`. Domain mutations (queue join/leave, draw/start, game create/start/stop/complete/hide/unhide/retry/import, season create/close/finalize/award reconcile, championship transitions & award changes, episode naming, user profile updates, published agent creates/updates/screening/moderation/cutouts, agent archive/restore, and self/admin account deletion) rebuild affected projections post-commit (flushed before Lambda freeze and Fargate exit, plus durable `public_projection_refresh` SQS retry support). Visibility-revoking transitions purge affected profile, handle, and artwork snapshots first so stale public data never exposes a hidden profile.
   - Serves HTTP requests on `HouseApiGateway` (`INFLUENCE_API_ROLE=gateway`, verified via constant-time `X-House-Edge-Secret`) and SQS async job batches exclusively on `HouseJobWorker` (`INFLUENCE_API_ROLE=job-worker`, `AWS_LWA_PASS_THROUGH_PATH=/api/internal/lambda-sqs-events`).
2. **`HouseWeb` (`Dockerfile.web`, Next.js standalone + Lambda Web Adapter)**:
   - `(site)/layout.tsx` resolves `WEB_BASE_URL` before falling back to `headers()`, keeping static marketing/legal/update pages statically cacheable.
   - `/seasons` (`(site)/seasons/page.tsx`) SSR-hydrates `initialBundle` from `/api/public/snapshots/seasons/bundle` (2.5s SSR budget so an empty cache + cold DB hands off cleanly to the client cold-start UI): anonymous visitors render complete HTML with zero client API calls and zero DB queries; authenticated visitors see the full public season immediately while only their user-scoped roster/queue hydrates in the background with an inline `<HouseWakeNotice />`.
   - `/games` (`PagedGamesInitial`) hydrates all default shelves in one `/api/public/snapshots/games/overview` read (falling back to streaming per-shelf reads if unavailable), and `/` (`RecentlyFinished`) reads `/api/public/snapshots/games/recently-finished` anonymously.
   - `/agents/[id]` and `/profile/[id]` (plus their social `/card-image` routes and agent artwork delivery) read from S3-backed public profile projections with deferred DB wake, and `OwnerAgentActions` short-circuits signed-in non-owners using `profile.owner.publicId` so ordinary profile views never wake Aurora.
   - Unnecessary idle background polling intervals are removed across browsing/season/agent/admin surfaces, and DB-backed pages render a first-class cold-start wake state when Aurora resumes from `0.0 ACU`.
3. **`dist/deploy-migrate.js` (`Dockerfile.api --target=runtime`)**:
   - One-shot ECS Fargate pre-cutover task pinned to the incoming `house-api@$API_DIGEST` image **before** `HouseCompute-*` flips live Lambda functions. Wakes Aurora if paused, applies Drizzle migrations, builds and verifies `CONCURRENTLY` public browse indexes (`ensurePublicBrowseIndexes` + `checkPublicBrowseIndexes`), and runs `seedRBAC`.
4. **`dist/run-single-game.js` (`Dockerfile.api --target=runtime`)**:
   - Single-game ECS Fargate worker (`GAME_ID=<uuid>`). Claims/resumes durable execution for that exact game, records `providerRetryReadyAt` in `HouseGameTasks` on deferred provider backoffs, pushes newly due `WsPublicationEvent` frames to `HouseWsConnections` via API Gateway `PostToConnection`, enqueues postgame `house_cut` + `discord_announcement` jobs, refreshes S3 public read projections on completion, flushes pending cloud dispatches, and exits `0`.
5. **`dist/run-job.js` (`Dockerfile.api --target=runtime`)**:
   - Standalone ECS Fargate runner for long-running background jobs (`JOB_KIND=owner_learning_review`) that can exceed AWS Lambda's 15-minute limit under OpenAI Flex processing.
6. **`dist/restore-database-from-s3.js` (`Dockerfile.api --target=runtime`)**:
   - In-VPC one-shot ECS Fargate database cutover runner (`house-db-restore-{env}`). Streams a temporary SSE-encrypted `pg_dump --format=custom --serializable-deferrable` archive + `manifest.json` from `falsefloor-house-{env}-data-978355607658/_db-cutover/<runId>/`, verifies SHA-256 and byte length, fails closed if any user table contains live rows unless `ALLOW_NONEMPTY_RESTORE=true`, restores `public` + `drizzle` via PostgreSQL 17 `pg_restore` (`PGPASSWORD` passed via child process env), applies branch Drizzle migrations + `ensurePublicBrowseIndexes` + `checkPublicBrowseIndexes` + `seedRBAC`, verifies exact per-table row counts via `psql -Atqc` JSON queries, and deletes the temporary S3 dump objects.

## Hardened OIDC CI/CD Pipeline (`falsefloor/infra` & `influence-game`)

- **Staging (`house-compute-staging-deploy.yml`)**:
  - Triggered via `workflow_dispatch` (or automatically from `influence-game` `staging-release.yml` when `HOUSE_STAGING_DEPLOY_TARGET=aws`) using `HouseComputeStagingDeployRole`.
  - Uses `docker/setup-qemu-action@v3` + Buildx to build `linux/arm64` images idempotently (reusing existing `sha-<candidate_sha>` ECR manifests on workflow retries).
  - Uploads `/_next/static/*` chunks additively (never `--delete`) to `WebStaticBucket` **before** updating `WebFunction`, and runs `deploy-migrate` on a task definition pinned to `house-api@$API_DIGEST` **before** updating `HouseCompute-staging`.
  - Reads edge, WebSocket, and staging-gate secrets directly from AWS SSM (`/house/compute/staging/secrets/*` with `::add-mask::`) and applies CloudFormation ChangeSets via `0600` parameter files so secrets never appear in CLI `--parameters` argv.
  - Playwright E2E (`playwright.config.ts` & `e2e-staging.yml`) pre-seeds `house_staging_gate` as a domain-scoped `HttpOnly` cookie on `staging.thehouse.game` (`storageState`, never global `extraHTTPHeaders`) and disables/excludes `trace.zip` and HARs on CI.
- **Production (`house-compute-prod-promote.yml`)**:
  - Assumes `HouseComputeProdPromoteRole` (`environment: house-prod`), verifies staging `sha-<candidate_sha>` ECR provenance against the requested digests, and tags immutable `prod-sha-<candidate_sha>` manifests (protected by ECR lifecycle rules).
  - Optionally enables CloudFront `MaintenanceMode=1` (`maintenance_during_migration=true`) before running `deploy-migrate` (`house-api@$API_DIGEST`) and syncing `/_next/static/*`, then updates `HouseCompute-prod` and `HouseEdge-prod`.

## Operator Shortcuts

- **Atomic Runtime Secrets Sync**: `python3 scripts/sync-house-app-ssm.py --environment staging` (or `--environment prod`) writes encrypted `SecureString` chunks under `/house/app/{env}/generations/{generation}/runtime-json-{i}`, verifies readback, atomically updates `/house/app/{env}/active-generation`, updates legacy `/house/app/{env}/runtime-json-{i}`, and prunes stale generations beyond the active + 2 most recent prior generations.
- **Open Gated Staging in Browser**: `bun staging:open` (or `bun staging:open /games`) reads `/house/compute/staging/secrets/staging-gate-token` from AWS SSM (`falsefloor-agents`) and opens `https://staging.thehouse.game` with the 30-day `SameSite=Lax` `house_staging_gate` cookie without echoing the token to stdout.
- **Database Cutover (`Linode -> S3 -> Fargate Aurora`)**:
  - Staging live rehearsal: `bun run db:cutover:staging -- --allow-live-rehearsal --allow-nonempty-target`
  - Stopped-writer Staging: `bun run db:cutover:staging`
  - Stopped-writer Production: `bun run db:cutover:prod -- --confirm-prod` (verifies zero active non-idle writers and zero tuple mutations before `pg_dump --serializable-deferrable`, then polls `ecs describe-tasks` for up to 60 minutes until `lastStatus === "STOPPED"` and `exitCode === 0` before deleting temporary S3 dump objects).

## Cutover Sequence

1. **Secrets Sync**: Run `python3 scripts/sync-house-app-ssm.py --environment staging` (and `--environment prod` before prod rehearsal) from `falsefloor/infra` to sync Doppler `social-strategy-agent` secrets into atomic AWS SSM Standard `SecureString` generations.
2. **Staging First (`https://staging.thehouse.game`)**:
   - Deploy `HouseNetwork`, `HouseDatabase-staging`, `HouseAsyncBus-staging`, `HouseComputeImages`, `HouseComputeDeployIam`, `HouseEdgeCertificate-staging`, `HouseCompute-staging`, and `HouseEdge-staging`.
   - Run `bun run db:cutover:staging` to copy `influence_staging` into `house-aurora-staging` with verified row parity and `CONCURRENTLY` browse indexes, run Playwright E2E with `HOUSE_STAGING_GATE_TOKEN`, run a live Influence + Werewolf smoke game, and verify `ServerlessDatabaseCapacity == 0.0` in CloudWatch after 15 minutes of zero traffic.
3. **Production Rehearsal (`https://next.thehouse.game`) & Cutover (`https://thehouse.game`)**:
   - Deploy `HouseDatabase-prod`, `HouseAsyncBus-prod`, `HouseEdgeCertificate-prod`, `HouseCompute-prod`, and `HouseEdge-prod`, pointing `next.thehouse.game` at `HouseEdge-prod`.
   - Enable maintenance mode (`MaintenanceMode=1` / Cloudflare maintenance rule), stop Linode writers after active games drain, run `bun run db:cutover:prod -- --confirm-prod` to copy `influence_prod` into `HouseDatabase-prod` with verified row parity and browse indexes, verify `https://next.thehouse.game`, and switch `thehouse.game` + `www.thehouse.game` DNS to `HouseEdge-prod`.
