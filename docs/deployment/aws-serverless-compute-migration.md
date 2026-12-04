# AWS Scale-to-Zero Compute & Database Architecture

The House runs in AWS account `978355607658` (`us-west-1`, with `us-east-1` for CloudFront ACM certificates and `terraform-house-crons`). When no games are running and no spectators are connected, app, worker, WebSocket, and database compute scale to zero (`0` Lambda microVMs, `0` ECS Fargate tasks, `0.0 ACU` Aurora Serverless v2).

## Stack Topology (`falsefloor/infra`)

| Stack | Region | Purpose |
| --- | --- | --- |
| `HouseNetwork` | `us-west-1` | Dual-AZ VPC (`10.42.0.0/16`), free S3 & DynamoDB Gateway Endpoints, `1..1` ARM64 `t4g.nano` outbound NAT ASG, isolated `staging`/`prod` Security Groups |
| `HouseDatabase-{staging\|prod}` | `us-west-1` | Aurora PostgreSQL 17.4 Serverless v2 (`MinCapacity=0`, `MaxCapacity=2/4`, `SecondsUntilAutoPause=600`, no RDS Proxy) |
| `HouseAsyncBus-{staging\|prod}` | `us-west-1` | `house-game-launch` & `house-async-jobs` SQS + DLQs, `HouseGameTasks` DynamoDB idempotency table, `GameLauncher` & `GameTaskStopped` Lambdas, one-shot EventBridge Scheduler group |
| `HouseComputeImages` | `us-west-1` | Immutable ECR repositories (`house-api`, `house-api-lambda`, `house-web-lambda`) |
| `HouseCompute-{staging\|prod}` | `us-west-1` | `HouseApiGateway` & `HouseJobWorker` (`maxConcurrency=2/5`) & `HouseWeb` (`RESPONSE_STREAM` + CloudFront Lambda OAC) Lambdas, `HouseWsApi` + `HouseWsConnections` DynamoDB, and `0.25 vCPU / 1 GiB` ARM64 Fargate `HouseGameWorker` & `HouseMigrate` task definitions |
| `HouseEdgeCertificate-{staging\|prod}` | `us-east-1` | DNS-validated ACM certificates (`staging.thehouse.game` for staging; `thehouse.game`, `www.thehouse.game`, `next.thehouse.game` for prod; `0xflick.com` retired) |
| `HouseEdge-{staging\|prod}` | `us-west-1` | CloudFront distribution, S3 `/_next/static/*` OAC bucket, and Viewer-Request CloudFront Functions (`staging_gate` bot shield on staging; `www` redirect + maintenance banner on prod) |

## Application Entrypoints (`Dockerfile.api` & `Dockerfile.web`)

1. **`dist/index.js` (`Dockerfile.api --target=lambda`)**:
   - Loads `/house/app/{env}/runtime-json-*` Standard `SecureString` chunks via `HOUSE_SSM_ENV_PATH` (`ssm-env-bootstrap.ts`), stripping any static `AWS_*` / `LINODE_*` / `DOPPLER_*` keys so IAM execution role credentials remain authoritative.
   - Skips boot-time `runMigrations()` and `setInterval` background loops when `HOUSE_RUNTIME_PLATFORM=aws-lambda`, bounding `postgres.js` pools (`max=3`, `idle_timeout=20s`) and retrying transient `57P03` Aurora wake errors (`waitForDatabaseReady`).
   - Serves HTTP requests on `HouseApiGateway` (verified via constant-time `X-House-Edge-Secret`) and SQS async job batches on `HouseJobWorker` via `AWS_LWA_PASS_THROUGH_PATH=/api/internal/lambda-sqs-events` (`{ batchItemFailures }`).
2. **`dist/deploy-migrate.js` (`Dockerfile.api --target=runtime`)**:
   - One-shot ECS Fargate pre-cutover task running Drizzle migrations + `seedRBAC` after waking Aurora if paused.
3. **`dist/run-single-game.js` (`Dockerfile.api --target=runtime`)**:
   - Single-game ECS Fargate worker (`GAME_ID=<uuid>`). Claims/resumes durable execution for that exact game, pushes newly due `WsPublicationEvent` frames to `HouseWsConnections` via API Gateway `PostToConnection` (draining staggered closing beats before exit), enqueues postgame `house_cut` + `discord_announcement` jobs, and exits `0`.
4. **`dist/run-job.js` (`Dockerfile.api --target=runtime`)**:
   - Standalone ECS Fargate runner for long-running background jobs (`JOB_KIND=owner_learning_review`) that can exceed AWS Lambda's 15-minute limit under OpenAI Flex processing.
5. **`dist/restore-database-from-s3.js` (`Dockerfile.api --target=runtime`)**:
   - In-VPC one-shot ECS Fargate database cutover runner (`house-db-restore-{env}`). Streams a temporary SSE-encrypted `pg_dump --format=custom` archive + `manifest.json` from `falsefloor-house-{env}-data-978355607658/_db-cutover/<runId>/`, verifies SHA-256 and byte length before touching the target cluster, restores `public` + `drizzle` via PostgreSQL 17 `pg_restore`, applies branch Drizzle migrations + `seedRBAC`, verifies exact per-table row counts against the source manifest, and deletes the temporary S3 dump objects.

## Operator Shortcuts

- **Open Gated Staging in Browser**: `bun staging:open` (or `bun staging:open /games`) reads `/house/compute/staging/secrets/staging-gate-token` from AWS SSM (`falsefloor-agents`) and opens `https://staging.thehouse.game` with the 30-day `HttpOnly` `house_staging_gate` cookie without echoing the token to stdout.
- **Database Cutover (`Linode -> S3 -> Fargate Aurora`)**:
  - Staging: `bun run db:cutover:staging`
  - Production: `bun run db:cutover:prod --confirm-prod`

## Cutover Sequence

1. **Secrets Sync**: Run `python3 scripts/sync-house-app-ssm.py --environment staging` (and `--environment prod` before prod rehearsal) from `falsefloor/infra` to sync Doppler `social-strategy-agent` secrets into free AWS SSM Standard `SecureString` chunks.
2. **Staging First (`https://staging.thehouse.game`)**:
   - Deploy `HouseNetwork`, `HouseDatabase-staging`, `HouseAsyncBus-staging`, `HouseComputeImages`, `HouseEdgeCertificate-staging`, `HouseCompute-staging`, and `HouseEdge-staging`.
   - Run `bun run db:cutover:staging` to copy `influence_staging` into `house-aurora-staging` with verified row parity, run Playwright E2E with `HOUSE_STAGING_GATE_TOKEN`, run a live Influence + Werewolf smoke game, and verify `ServerlessDatabaseCapacity == 0.0` in CloudWatch after 15 minutes of zero traffic.
3. **Production Rehearsal (`https://next.thehouse.game`) & Cutover (`https://thehouse.game`)**:
   - Deploy `HouseDatabase-prod`, `HouseAsyncBus-prod`, `HouseEdgeCertificate-prod`, `HouseCompute-prod`, and `HouseEdge-prod`, pointing `next.thehouse.game` at `HouseEdge-prod`.
   - Enable maintenance mode (`MaintenanceMode=1` / Cloudflare maintenance rule), stop Linode writers after active games drain, run `bun run db:cutover:prod --confirm-prod` to copy `influence_prod` into `HouseDatabase-prod` with verified row parity, verify `https://next.thehouse.game`, and switch `thehouse.game` + `www.thehouse.game` DNS to `HouseEdge-prod`.
