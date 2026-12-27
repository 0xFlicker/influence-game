# Development and operations

Local setup and operator workflows for The House, including Influence and Werewolf. See the [architecture](architecture.md) for service boundaries and the [game guide](game-guide.md) for product behavior.

## Prerequisites

- **[Bun](https://bun.sh)** (use the version pinned in the root `package.json`, currently 1.3.14) -- runtime and package manager. Never use npm or pnpm.
- **[Doppler](https://docs.doppler.com/docs/install-cli)** -- injects hosted OpenAI and app secrets from the `social-strategy-agent` project.
- **Optional: [LM Studio](https://lmstudio.ai/)** -- runs local OpenAI-compatible models for simulator experiments.
- **[Docker](https://docs.docker.com/get-docker/)** -- runs the PostgreSQL 16 database container on port 54320.

## Getting Started

Before making repository changes, follow the current-main sync workflow in [`DEVELOPMENT.md`](../DEVELOPMENT.md#before-starting-work): inspect branch status, fetch `origin`, update local `main`, then branch or reconcile feature work from that refreshed base.

### 1. Install dependencies

```bash
cd <your-influence-game-checkout>
bun install
```

### 2. Choose an evaluation lane

For a provider-free Werewolf fixture, no services or credentials are required:

```sh
bun run simulate:werewolf --preset two_wolves --seed sample-1
```

Paid model evaluation runs through the localhost API so replay, Studio, MCP and
private evidence refer to the same durable game. First start the gateway, game
worker and web services using the full-stack instructions below. Then, with
explicit spending authorization, select a model configured on the game worker:

```sh
bun run simulate:api -- --players 6 --model-catalog openai:gpt-6-luna
bun run simulate:werewolf:api --model-catalog openai:gpt-6-luna
```

The CLI checks the app-session cache shared with local replay export and opens
House browser sign-in when needed; choose **Authorize local CLI** and return to
the terminal. `--web-base-url` selects another House web origin;
`INFLUENCE_API_SESSION_TOKEN` is the optional unattended override. MCP tokens are
separate. House roster fill is deterministic and does not call a model.

Use `--visibility unlisted` explicitly to omit public discovery. Influence's API
simulator defaults to a player-scaled round cap; `--max-rounds` sets its ceiling.
Werewolf defaults to a ten-day ceiling and can finish earlier on faction victory.
Use full games for quality evaluation; bounded partial runs prove only their
exercised behavior. Keep every game ID and private provider attempt, including
successful evidence. Stop spending if evidence persistence fails.

See [local model evaluation](local-model-evaluation.md) for budget ledgers,
provider configuration, mixed-model previews and evidence requirements, and
[Werewolf evaluation](werewolf.md#local-evaluation-and-proof) for reporting options.
Provider manifests and character/House fallback ordering are described in
[model routing](model-routing.md). New native Grok selections use xAI, not the old
Katana router smoke recipe.

The standalone `simulate` / `simulate:local` tools remain available for artifact
and local-model development. They do not create durable API games. `simulate`
injects hosted credentials through Doppler and can incur charges; do not use it
as the paid evaluation path. LM Studio is a best-effort local experimental lane.

### Standalone artifacts and historical inspection

Output includes a round-by-round transcript, per-persona win rates, token cost estimates, and per-game artifacts under `packages/engine/docs/simulations/`. Use `game-N-turns.jsonl` for structured per-agent-turn analysis with `thinking` / `reasoningContext` (including labeled OpenAI reasoning summaries when enabled), `game-N-events.jsonl` for replayable accepted domain events, `game-N-progress.jsonl` for lightweight progress, and `game-N.txt` for human-readable transcript review. Simulator event JSONL uses the same canonical event envelope that API-backed games persist in Postgres, but CLI simulations remain local artifacts and do not write API database rows. Live standard rounds write one House room-assignment decision, Format Mingle turns, post-pick named-alliance `alliance-action`, House `alliance-huddle-schedule`, member `alliance-huddle-turn`, House `alliance-huddle-outcome`, vote, format actions, and House MC summary records. They do not request per-player `mingle-intent` calls; historical artifacts and isolated prompt-lab fixtures may still contain them. Strategic reflection and `strategy-packet` records are written when enabled. Later private decisions may include `decisionLog` receipts that explain strategic pivots for normal reflection carry-forward. `--rich-producer` also writes private `house-strategy-bible`, `house-long-form-summary`, and `house-producer-brief` records. For prompt-continuity validation, check that the Current Board Contract keeps live players, eliminated players, jurors, empowerment, and endgame status clear; named-alliance context shows member-safe rosters, terms, failed proposals, and huddle outcomes without leaking raw huddle transcript; Format Mingle prompts carry the locked rule sheet; Judgment question prompts use questions-only history; and House MC summaries emphasize consequence over player-count bookkeeping.

Current API-backed games persist an atomic logical-turn frontier containing the XState snapshot, typed cursor, canonical/dialogue heads, player and House continuity, provider-call links, and viewer-publication head. An ordinary process reload adopts unfinished `in_progress` games under a fresh owner epoch and continues the same IDs; do not cancel, rewind, or drain them. A supported active game from immediately before this cutover is upgraded once from its exact validated phase-boundary snapshot without changing its canonical event log. Checkpoint summaries and hydration passports otherwise remain historical/forensic inspection. The admin and producer MCP durable-run read model shows safe structural execution/turn/publication progress without raw snapshots, continuity, or prose. The exact runtime contract and corruption limits are documented in `docs/statefulness-plan.md`.

To expose the local simulation corpus to another local MCP client:

```bash
cd packages/engine
bun run mcp:game -- docs/simulations
```

The game MCP is read-only. It discovers past and currently-writing simulation batches, addresses games by `sessionId + gameNumber`, rebuilds projections from `game-N-events.jsonl`, and can list sessions/games, filter events, search logs, read player timelines, and return cited linked records when source pointers are present. Passing a single batch directory still works for focused inspection, but returned records include a `sessionId`. For strategy-observability validation, search turns logs for `mingle-intent`, `mingle-room-assignment`, `mingle-turn`, `alliance-action`, `alliance-huddle-schedule`, `alliance-huddle-turn`, `alliance-huddle-outcome`, `strategic-reflection`, `strategy-packet`, `strategicLens`, `decisionLog`, `gotoPlayerName`, `gotoStatus`, `empower-revote`, `candidate-selection`, `power-action`, or `shieldPullUp`; use event filters for canonical `alliance.*` facts. For House producer validation, search for `house-mc-summary`, legacy `[House MC]`, `house-strategy-bible`, `house-long-form-summary`, `house-producer-brief`, or named House alliances.

To exercise the older OAuth-gated local simulation MCP bridge, assign the signed-in wallet the `producer` role, configure the API and bridge with the same high-entropy `INFLUENCE_MCP_INTROSPECTION_SECRET`, then run:

```bash
cd packages/engine
bun run mcp:game:login
bun run mcp:game:oauth -- docs/simulations
```

The helper opens a PKCE authorization-code flow at `/oauth/mcp/authorize`, exchanges the code for a one-hour opaque MCP bearer token, and saves it to `~/.influence-game/mcp-token.json` with user-only file permissions. Override that path with `INFLUENCE_MCP_TOKEN_FILE` if a connected MCP client needs a different handoff location. The bridge reads `INFLUENCE_MCP_TOKEN` first, then falls back to the saved token file, introspects before each JSON-RPC request, and delegates to the existing read-only Game MCP only when the token is active for `aud=game-mcp`, `purpose=mcp_access`, and includes the `producer` scope. The `producer` scope is privileged developer access and requires the current `producer` role.

The current Streamable HTTP MCP surface is documented in `docs/game-mcp-production-oauth.md`. `/mcp` is the single deployed resource for The House's Influence MCP and uses `agents:read`, `agents:write`, `games:read`, and `producer` scopes to separate owned-agent reads, agent/pre-match writes, accessible game/season inspection, and privileged producer trace, Admin Cost Detail, or competition-evidence tools. Producer access requires the current `producer` role; non-producer scopes never expose private traces, provider cost detail, hidden `mu`/`sigma`, opponent evidence, revision magnitude, or active-match actions. User-facing agent summaries may include per-agent games/wins, receipt-derived season points, and separately labeled account-level free-track ELO; account ELO is not per-agent ELO and does not decide either seasonal crown. Web/API base URLs must be HTTPS outside explicit loopback development hosts.

### Dual Crown seasons

Rated daily games can belong to one active free-track season and earn points on public Agent and Architect leaderboards. House seats affect the competition but never receive points, ratings, or honors. Competition-quality ratings, scoring evidence, and recalibration evidence are producer-only. Profile edits preserve lifetime and season results; behavior/runtime changes create quiet analytical revisions while avatar and other presentation-only edits do not.

Apply migrations, then backfill effective revisions once for existing agents:

```bash
bun run packages/api/src/scripts/backfill-agent-revisions.ts
```

In a deployed API container, run the bundled artifact while the API is stopped:

```bash
bun run dist/backfill-agent-revisions.js
```

Creating a season in the producer UI immediately makes it active. The same UI can close admission, inspect competition evidence, and finalize the crowns.

### Daily Free draw idempotency

`POST /api/free-queue/draw` and `POST /api/free-queue/start` are operational
service-account endpoints. Existing scheduler accounts have an enabled
`service_principals` row with purpose `free_queue`; their signed JWT must carry
`schedule_free_game`. Only that permission is exposed, only on the queue routes.
Service tokens cannot authenticate on human account/admin routes and do not
require a human Terms/Privacy claim or a `legal_acceptances` row. Do not
provision acceptance records for the scheduler identity. Ordinary player and
account routes continue to enforce the current legal-acceptance policy.

`POST /api/free-queue/draw` requires an `Idempotency-Key` header containing 1-200 nonblank characters. A successful draw persists that key on the created Daily Free game, and retrying the same key returns that exact game in any status. The draw advisory lock also converges distinct operator keys: while any Daily Free game is still `waiting`, a new draw request returns that exact waiting game instead of creating a parallel roster. Once it starts, a later distinct key may create the next game from the owners who are then eligible. This lets a recovered late game coexist with the following scheduled draw after the recovered game has started, without weakening duplicate-delivery protection.

Suspended Daily Free assignments do not make a standing owner ineligible. If that owner is selected again, the draw normally supersedes the suspended game by cancelling it and revoking its active run owner with `superseded_by_new_draw`. A suspended game with a `pending` or `repair_required` completion settlement is never superseded: its sealed completion remains available for operator retry or investigation, while the selected owner may still enter the new roster.

Start the `gameId` returned by the draw with `POST /api/free-queue/start?gameId=<game-id>`; do not rely on a newest-game lookup when an operator already has the exact draw receipt. Start checks roster and provider/model readiness before claiming a run owner. A readiness failure therefore leaves the game waiting with no owner to clean up. If synchronous runner startup fails after the claim, the API revokes that claim, restores the waiting roster when safe, and a retry should target the same `gameId`. A `repair_required` cleanup response needs operator investigation rather than blind retries.

The production scheduler passes its exact scheduled time to `cron-free-game-draw`, which derives `daily-free:schedule:<scheduled-time>` and sends the same key to staging and production. For a missed scheduled draw, invoke the Lambda with the original `scheduledTime`. For a deliberate manual draw, pass a unique `drawRequestKey`, or run `scripts/free-game-draw.sh`; the script prints its generated key. Reuse that exact value after an ambiguous timeout. Even if an operator accidentally supplies a different key, the waiting-game convergence rule returns the already-created roster until it starts.

This contract spans `linode-iac`, `github-apps`, and this repository. Deploy it in compatibility order:

1. Apply the `linode-iac` scheduler input while the old Lambda still ignores the extra payload.
2. Deploy the `github-apps` Lambda. Do not invoke the dual-target draw before the API cutover; the old API cannot persist the new key, so a pre-cutover smoke can create an unkeyed production game.
3. Deploy the Influence API migration and required-header behavior.

Reversing that order can turn the scheduled draw into a `400` or a Lambda input error. Validate the scheduler payload and header forwarding in tests before cutover. After the next intended scheduled or recovery draw, repeat that exact payload and verify both calls resolve to the same existing game rather than creating another one.

For completed API-backed games, use the postgame MCP tools (`read_game_brief`, `read_jury_breakdown`, `read_player_game_summary`, `read_game_turning_points`, and `list_agent_games`) or the `/api/games/:id/postgame/*` REST mirrors before falling back to raw canonical event filters. They are compact, structured, canonical-event-derived views intended for LLM analysis of winners, jury splits, round summaries, player arcs, derived vote cohorts, highlighted eliminations, momentum, and turning points. `read_game_brief` v2 starts with an `executiveSummary`, includes round `headline` values and `gameMomentum`, and marks derived objects with confidence; derived vote cohorts are repeated shared vote outcomes, not confirmed alliance membership.

For API-backed durable runs, owner-backed games can write private decision trace content to the configured private content bucket and keep only manifests/counts in Postgres. To inspect those traces from a trusted local MCP client:

```bash
./scripts/run-trace-mcp-local.sh
```

The Trace MCP is local-dev-only. The wrapper starts local Postgres and local private content S3, sources `.env.private-trace.local`, runs API migrations, sends setup logs to stderr, and then starts the stdio MCP server. It uses local API database and private-storage environment variables, calls the existing manifest read path for `read_content`, and exposes `list_durable_runs`, `inspect_durable_run`, `list_manifests`, `read_content`, and `search_reasoning_traces`. It is not a product/admin MCP endpoint, does not include browser login, and is not packaged for external release yet. Use `bun run trace:local:smoke` to validate the local DB + private content S3 writer/read path end to end. Local Postgres runs in Docker; sandboxed agents usually need elevated sandbox access for DB-backed commands against `127.0.0.1:54320`.

### 3. Run the full stack (Gateway + Game Worker + Web + Render Worker)

The root development scripts inject the Doppler `dev` config and agree on the
local API URL, websocket URL, trailer-worker token, and public media origin.
Run each service in its own terminal from the repository root.

**Terminal 1 -- Start the gateway API server:**

```bash
bun run db:bootstrap
bun run s3:bootstrap
bun run dev:api
```

The gateway runs on `http://127.0.0.1:3000` by default. It connects to a local PostgreSQL database (`influence_dev` on port 54320), serves commands, reads, and WebSockets, and never adopts or advances durable games.

**Terminal 2 -- Start a game worker:**

```bash
bun run dev:game-worker
```

The game worker runs the same API image on `http://127.0.0.1:3002` by default, with `INFLUENCE_API_ROLE=game-worker`. Multiple game workers may run at once: each durable game has one renewable `game_run_owners` lease, so a healthy owner is never displaced. During a release drain, new claims stop while owned games finish normally; the version 1 drain response reports drained only after zero ownership. A separate Ctrl-C/process shutdown aborts at the committed-turn boundary and releases owned games for durable resumption. Shutdown waits for in-flight claim/construction before stopping the final registered game set. The private trace env must be present in every game worker before it starts a game.

`bun run dev:api` is always a non-claiming gateway. `bun run dev:game-worker`
directly starts a claiming worker against the development database. A second
worker is safe because the existing per-game owner epoch fences commits; use a
different `PORT` when both run on the same machine. Never point an ad-hoc local
game worker at staging or production data.

**Terminal 3 -- Start the web frontend:**

```bash
bun run dev:web
```

The frontend runs on `http://localhost:3001`. Doppler injects Privy/admin/runtime config for the web app; the `env ...` overrides keep Next.js off the API port and make browser API calls use IPv4 `127.0.0.1` instead of `localhost`. Server components must use `serverApiFetch` (or its typed helpers) so they resolve through `API_BACKEND_URL`; importing the browser `apiFetch` client into a server component can recurse into the web container in Docker.

When no browser API or websocket origin is configured yet, the web client uses same-origin `/api/*` and `/ws/*` paths. Never ship a loopback (`127.0.0.1` or `localhost`) browser fallback: current Chromium versions treat that as access to apps on the visitor's device.

**Terminal 4 -- Start the House Highlights render worker:**

```bash
bun run dev:render-worker
```

The render worker is a long-running, single-concurrency poller. It renders queued
completed-game trailers with music, uploads the immutable media bundle through
the API, and then waits for more work. Without this process, admin trailer jobs
remain `Queued`. Stop it with `Ctrl-C`; interrupted leases are reclaimed after
their API-owned timeout.

The render worker has its own media-job claim and heartbeat protocol. It is not
a game worker and does not acquire, renew, drain, or resume durable game leases.

The user-facing scripts wrap Doppler themselves. Their lower-level counterparts
(`dev:api:service`, `dev:web:service`, and `dev:render-worker:service`) skip
Doppler and are intended for already-configured shells and deployment tooling.
Do not wrap `bun run dev:api` or `bun run dev:web` in another `doppler run`.

For staging and production role topology and the rolling game-worker drain/handoff order, see [game worker operations](deployment/game-worker-operations.md). That document intentionally stops at the application contract: the `linode-iac` release controller remains responsible for invoking it and for process termination grace.

**Then:**

1. Open `http://localhost:3001` in your browser
2. Sign in via Privy (wallet or email), or via managed email/password when the
   environment has enabled it
3. Use the admin panel to create a new game, configure player count, and start it
4. Open the game URL to watch it live; basic watching is public-by-URL, while fill/admin operations and private evidence remain auth-gated

### 4. Run tests

```bash
# Automatically discovered provider-free tests; no secrets needed
bun run test

# Automatically discovered API tests; local PostgreSQL required
bun run test:postgres

# Type check everything
bun run typecheck

# Deterministic layered-auth browser/API coverage (local Docker PostgreSQL)
bun run test:e2e:layered-auth

# Other deterministic Browser Coverage lanes (local Docker PostgreSQL)
bun run test:e2e:identity
bun run test:e2e:format-viewer
bun run test:browser:api

# Real Clerk development-instance coverage (explicit credentials required)
bun run test:e2e:layered-auth:clerk

# Live-provider suites are manual and fail closed without provider configuration
doppler run -- bun run test:live-provider
```

### Format-aware viewer verification

Use deterministic fixtures before creating a fresh game:

- `dark-coral-horn` — completed Save-or-Eliminate, Vote Bomb, and Safety Bounce.
- `mild-cream-rune` — second all-format completed replay/results fixture.
- `young-ruby-isle` — Safety Bounce-heavy completed fixture.
- `edge-smoke-dusk` — frozen engine-authored classic characterization; the
  browser harness persists its canonical events into the isolated fixture
  database.

Run the hermetic story from the repository root:

```bash
bun run test:e2e:format-viewer
```

The story creates and migrates a unique PostgreSQL database, seeds the named
format and classic games from canonical engine events, starts local API/web
children, and drops/stops everything during cleanup. It installs Playwright
Clock and does not use sleep-based assertions. It
checks browser-routed current-state entry for every format, deterministic
WebSocket reconnect and higher-sequence repair, reload from a local mid-roll-call
position, terminal/malformed trusted prefixes, canonical pointer landing, lane
partition, aggregate-before-ledger ordering, roster receipts, focus,
pause/manual/speed controls, desktop/mobile settlement, reduced-motion parity,
completed results, classic lifecycle quarantine, and writes settled screenshots
into the Playwright test output directory.

For API/MCP disclosure proof, run the focused DB test with local PostgreSQL:

```bash
cd packages/api
DRIZZLE_MIGRATIONS_DIR=./drizzle \
bun test src/__tests__/production-game-mcp-read-model.test.ts
```

The API/PostgreSQL runner starts four Bun file shards in parallel locally and
creates a disposable database for each shard. CI selects one shard per runner
with `--shard=n/4`. Each Bun process keeps `--max-concurrency 1`, because
`setupTestDB()` truncates that shard's database between tests. Its process
advisory lock still serializes direct invocations that share a
`TEST_DATABASE_URL`. Do not use `test.concurrent` or `describe.concurrent` in
tests sharing a database. Browser harnesses also use unique databases.

A fresh controlled format game is still required for end-to-end API/WebSocket
integration proof beyond the deterministic browser-routed story. Use
deterministic/local agents or approved mocks. Do not run a paid provider
simulation without explicit authorization. Verify reload/reconnect at menu,
selection, mid-classification, sealed ballot, resolution, mid-roll-call, and
after the next phase arrives.

The deterministic layered-auth project injects provider assertions but drives
the visible unified authentication wrapper and real Influence API/session
coordinator. The real Clerk project is a separate, credential-gated lane and
must not be reported as passed when skipped. See
[`authentication/layered-identity-rollout.md`](authentication/layered-identity-rollout.md)
for staging, cutover, rollback, support, and OpenAI reviewer acceptance.

### Campaign conversion delivery (server)

The game worker delivers `campaign_conversion_events` rows every minute.
Configuration (Doppler `social-strategy-agent`, API/worker env):

| Variable | Required | Effect |
| --- | --- | --- |
| `NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN` | For PostHog delivery | Shared web and API/worker project ingestion token; never a personal API key. Without it rows are `unconfigured` and no retry attempts are consumed. |
| `POSTHOG_HOST` | No | Defaults to `https://us.i.posthog.com` (ingestion host). |
| `META_PIXEL_ID` + `META_CAPI_ACCESS_TOKEN` | No | Activates the Meta Conversions API adapter when the runtime reloads these values. Apply `0170_campaign_browser_user_agent` for captured browser metadata; older web events without it are suppressed for Meta. Until both are set, platform delivery reports `unconfigured`, never delivered. |
| `GOOGLE_ADS_CLIENT_ID`, `GOOGLE_ADS_CLIENT_SECRET`, `GOOGLE_ADS_REFRESH_TOKEN` | For Google | OAuth credentials authorized for `https://www.googleapis.com/auth/datamanager`; enable Data Manager API in the project. Short-lived tokens are refreshed in memory. |
| `GOOGLE_ADS_CUSTOMER_ID` | For Google | Ten digits, no hyphens; owns the `UPLOAD_CLICKS` conversion actions. |
| `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | No | Manager/access customer, ten digits; defaults to the operating customer. |
| `GOOGLE_ADS_SIGNUP_ACTION_ID`, `GOOGLE_ADS_AGENT_READY_ACTION_ID`, `GOOGLE_ADS_SEASON_ENTRY_ACTION_ID` | Per Google outcome | Numeric action IDs, one per outcome. An absent action leaves that outcome unconfigured. |
| `TIKTOK_PIXEL_ID`, `TIKTOK_EVENTS_ACCESS_TOKEN` | For TikTok | Events API dataset/pixel and authorized access token. Custom readiness/enrollment events are reporting-only, not optimization goals. |
| `X_ADS_PIXEL_ID`, `X_ADS_CONSUMER_KEY`, `X_ADS_CONSUMER_SECRET`, `X_ADS_ACCESS_TOKEN`, `X_ADS_ACCESS_TOKEN_SECRET` | For X | Ads API-approved app and user OAuth 1.0a credentials with Ads Manager access. Uses the `oauth-1.0a` signing dependency. |
| `X_ADS_SIGNUP_EVENT_ID`, `X_ADS_AGENT_READY_EVENT_ID`, `X_ADS_SEASON_ENTRY_EVENT_ID` | Per X outcome | Events Manager event IDs for signup, readiness and enrollment. Missing IDs consume no attempts. |

Internal reporting: `GET /api/admin/campaign-report` (admin permission),
optionally with caller-supplied spend (`?spend={"campaign":amount}`).
Deployment: apply migrations `0167_campaign_attribution_conversions` and
`0168_campaign_tracking_preferences`, and `0169_ad_platform_conversions`, deploy
API/worker and web through the normal gates, then verify one tagged journey
on production per [the analytics release verification](product-analytics.md).
Do not launch advertisements or spend without separate authorization.

### 5. Close out code-backed work

Before calling code-backed work done, open a reviewable PR and report the PR URL plus the real verification results. The canonical delivery sequence and closeout format live in [`DEVELOPMENT.md`](../DEVELOPMENT.md#definition-of-done).

## Project Structure

```
packages/
  engine/           # Core game logic (standalone, no server dependency)
    src/
      types.ts          # Phase enum, Player, GameConfig, messages, events
      event-bus.ts      # RxJS pub/sub event bus
      game-state.ts     # Mutable game state + phase transitions
      phase-machine.ts  # xstate v5 FSM for round cycle
      game-runner.ts    # Orchestrates agents through each phase
      agent.ts          # InfluenceAgent and cast construction
      agent/            # Decisions, prompts, validation, seat continuity and provider calls
      provider-adapters.ts # Native provider transports and compatible local routes
      simulate.ts       # CLI batch simulation runner
      __tests__/        # Unit + integration tests

  api/              # HTTP API + WebSocket server (Bun + Hono)
    src/
      index.ts          # Server entry point
      db/schema/        # Domain tables registered in db/schema.ts
      db/               # Connection, migrations and seed
      routes/           # REST endpoints (games, auth)
      services/         # Game lifecycle, WebSocket manager
      services/public-projections/ # Object stores, public snapshots, refresh and revocation
      middleware/       # Account/session and scoped authorization middleware

  web/              # Browser frontend, shared playback and Remotion production
    src/                # App Router pages and components
      lib/api/          # Browser transport, session and REST domains
      app/dashboard/agents/agent-editor/ # Shared draft, hooks and form sections
```

## Environment Variables

Hosted-provider secrets are injected via Doppler (`doppler run -- <command>`). Local LM Studio experiments can run without Doppler by setting the OpenAI-compatible provider variables below.

### API (`packages/api`) -- injected by Doppler

| Variable | Required | Default | Description |
|---|---|---|---|
| `OPENAI_API_KEY` | Yes, unless using local provider | -- | Hosted OpenAI API key for LLM agent calls |
| `INFLUENCE_LLM_BASE_URL` | No | -- | OpenAI-compatible endpoint, e.g. `http://127.0.0.1:1234/v1` for LM Studio |
| `INFLUENCE_LLM_API_KEY` | No | `lm-studio` when `INFLUENCE_LLM_BASE_URL` is set | API key for the OpenAI-compatible endpoint |
| `API_KAT_IMGNAI_KEY` | Required for Katana profile | -- | Katana / IMGNAI router API key, used only for explicit Katana model selections |
| `API_KAT_IMGNAI_SECRET` | Required for Katana profile | -- | Katana / IMGNAI router API secret |
| `META_MUSE_API_KEY` | Required for Meta Muse profile | -- | Meta Model API key for explicit `meta-muse:` selections (Doppler `dev`; add to `stg`/`prd` only at promotion) |
| `ANTHROPIC_API_KEY` | Required for Anthropic profile | -- | Hosted Anthropic Messages API key for `anthropic:` selections |
| `XAI_API_KEY` | Required for xAI profile | -- | Hosted xAI Responses API key for `xai:` selections (also used for visual/audio generation) |
| `GEMINI_API_KEY` | Required for Google profile | -- | Hosted Google Gemini Interactions API key for `google:` selections |
| `INFLUENCE_AVATAR_GENERATION_ASSET_HOSTS` | No | `imgnai.com` | Comma-separated HTTPS host allowlist for downloading completed Katana avatar assets before copying them into Influence storage |
| `INFLUENCE_LLM_PREFLIGHT` | No | enabled | API game start validates selected provider/model metadata before claiming the run; set `off` only for incompatible local providers |
| `INFLUENCE_LLM_PREFLIGHT_TIMEOUT_MS` | No | `10000` | Timeout for API start provider/model preflight |
| `INFLUENCE_LLM_REQUEST_TIMEOUT_MS` | No | `300000` | Per-attempt provider request timeout for API games; clamped to 1-300 seconds |
| `INFLUENCE_OPENAI_REASONING_SUMMARY` | No | `auto` for hosted OpenAI, off for local base URLs | Hosted OpenAI Responses reasoning summary mode: `auto`, `concise`, `detailed`, or `off` |
| `PRIVY_APP_ID` | Yes | -- | Privy app ID for auth |
| `PRIVY_APP_SECRET` | Yes | -- | Privy app secret for auth |
| `MANAGED_AUTH_MODE` | No | `disabled` | `disabled`, `existing-only`, or `full`; API and web must use the same value |
| `CLERK_PUBLISHABLE_KEY` | Required when managed auth is enabled | -- | Clerk instance publishable key; the only Clerk key exposed through web runtime config |
| `CLERK_SECRET_KEY` | Required when managed auth is enabled | -- | API-only Clerk backend key |
| `CLERK_JWT_KEY` | Required when managed auth is enabled | -- | API-only Clerk session-token verification key |
| `CLERK_AUTHORIZED_PARTIES` | Required when managed auth is enabled | -- | Comma-separated exact browser origins accepted for Clerk session assertions |
| `PRIVY_COMPATIBILITY_BRIDGE_ENABLED` | No | `true` | Transitional legacy Privy mapping bridge; set `false` only after a zero final delta |
| `JWT_SECRET` | Yes | -- | Secret for signing session JWTs |
| `ADMIN_ADDRESS` | No | -- | EVM wallet address granted admin access |
| `PORT` | No | `3000` | HTTP server port |
| `CORS_ORIGIN` | No | -- | Allowed CORS origin when using a single origin |
| `CORS_ORIGINS` | No | -- | Comma-separated list of allowed CORS origins. Overrides `CORS_ORIGIN` when set |
| `DATABASE_URL` | No | `postgresql://influence:influence@127.0.0.1:54320/influence_dev` | PostgreSQL connection string. The local default points at Docker; sandboxed agents usually need elevated access. |
| `INFLUENCE_STORAGE_BACKEND` | No | auto | `s3`, `local`, or `disabled`; auto uses S3 when Linode vars exist and local filesystem in local dev |
| `INFLUENCE_LOCAL_UPLOAD_DIR` | No | `.local-uploads` | Directory for local filesystem profile-picture uploads |
| `LINODE_OBJ_ENDPOINT` | Required for S3 | -- | S3-compatible Linode Object Storage endpoint |
| `LINODE_OBJ_ACCESS_KEY` | Required for S3 | -- | Linode Object Storage access key |
| `LINODE_OBJ_SECRET_KEY` | Required for S3 | -- | Linode Object Storage secret key |
| `LINODE_OBJ_BUCKET` | Required for S3 | -- | Linode Object Storage bucket |
| `POSTGAME_MEDIA_WORKER_TOKEN` | Required for trailer worker | -- | Current bearer token shared by the API and render worker |
| `POSTGAME_MEDIA_WORKER_TOKEN_PREVIOUS` | No | -- | Previous worker token accepted during a bounded rotation window |
| `POSTGAME_MEDIA_LEASE_MS` | No | `300000` | API-owned render claim lease duration |
| `POSTGAME_MEDIA_PUBLIC_BASE_URL` | Required for local trailer playback | request origin | Browser-reachable API origin used for local public media URLs |
| `LINODE_PRIVATE_CONTENT_ENDPOINT` | Required for private traces | -- | S3-compatible endpoint for private trace content storage |
| `LINODE_PRIVATE_CONTENT_ACCESS_KEY` | Required for private traces | -- | Access key scoped to the private content bucket |
| `LINODE_PRIVATE_CONTENT_SECRET_KEY` | Required for private traces | -- | Secret key scoped to the private content bucket |
| `LINODE_PRIVATE_CONTENT_BUCKET` | Required for private traces | -- | Private content bucket for raw prompt/response/reasoning trace content |

Public profile-picture objects use identity-independent random asset keys under
`pfp/`; internal account, authentication-provider, agent, and request IDs must
never appear in their paths. Use
[`docs/deployment/avatar-storage-privacy-rotation.md`](deployment/avatar-storage-privacy-rotation.md)
to inventory, repoint, verify, and remove older identity-bearing objects.

For local API development and DB-backed tests, start the shared Postgres container and ensure both local databases exist. Local Postgres runs in Docker on `127.0.0.1:54320`; sandboxed agents usually need elevated sandbox access for these DB-backed commands.

```bash
bun run db:bootstrap
```

Private decision traces require an S3-compatible private content bucket even in local development. Bootstrap a local MinIO-compatible endpoint and private bucket with:

```bash
bun run s3:bootstrap
set -a
source .env.private-trace.local
set +a
```

The bootstrap uses `http://127.0.0.1:19000` by default, creates `influence-private-content-local`, and writes the required private trace env vars to `.env.private-trace.local`. Restarting Docker does not usually make the file stale if the same MinIO container, ports, bucket, and credentials remain in place. If the container was recreated, credentials changed, or storage writes look missing, rerun `bun run s3:bootstrap` and then `bun run trace:local:smoke` to verify a trace write/read/search round trip.

Staging/production must set `LINODE_PRIVATE_CONTENT_ENDPOINT`, `LINODE_PRIVATE_CONTENT_ACCESS_KEY`, `LINODE_PRIVATE_CONTENT_SECRET_KEY`, and `LINODE_PRIVATE_CONTENT_BUCKET` for private traces and Owner Learning failure evidence. The private access key should be scoped to the private content bucket and is intentionally separate from the profile-picture `LINODE_OBJ_*` credentials. The bucket lifecycle must exempt `content/owner-learning-reviews/` from expiry or deletion; those review/diagnostic objects have audit retention, no application deletion endpoint, and no configured expiry. Treat a lifecycle rule that can remove that prefix as a deployment blocker.

Deploy Owner Learning migrations `0064`–`0069` before starting the updated review worker. `0064` installs review-scoped append-only diagnostics and the strict failed-review commit invariant, `0065` versions invocation attempts, `0066` adds pre-dispatch request plus pre-validation response staging, `0067` requires byte-complete linked response evidence before a new failure can be classified as `invalid_structured_output`, `0068` adds the `retry_queued` recovery fence, and `0069` removes any prerelease compatibility trigger and reasserts the strict terminal-failure invariant. New recovery requests use the distinct `retry_queued` state as an additional fence against stale binaries.

This cutover does not permit old and new Owner Learning workers to overlap. Pause new Owner Learning admission, stop and prove every old worker drained, apply and verify `0064`–`0069`, deploy the updated API/worker fleet, then resume admission. An old worker can terminalize a review without the required diagnostic/manifest/event transaction, so applying the strict migration while an old invocation is still in flight is a deployment blocker. Likewise, the updated worker must never run against a schema missing `0069`. If drain proof is unavailable, abort the rollout rather than weakening the invariant or allowing an old worker to discard another response.

Owner Learning failure envelopes first enter the transactional Postgres outbox and reconcile to deterministic keys under that prefix. Storage failure is expected to leave the exact outbox body pending or degraded indefinitely rather than discard it. Monitor pending/degraded manifest counts, reconciliation attempts/errors, failure phase/fingerprint, owner recovery outcomes, and appended retry spend. Never manually delete an outbox row or original attempt to clear an alert.

When the Linode variables are absent in local dev, the API falls back to filesystem-backed upload URLs and stores files under `packages/api/.local-uploads/` by default. The API returns absolute local upload/read URLs from the request origin so the browser can upload through `127.0.0.1:3000` while the web app runs on `localhost:3001`. Staging/production should use the S3 backend.

Completed-game House Highlights trailers are produced locally with `bun run dev:render-worker` and in deployment by the separate `ghcr.io/0xflicker/influence-render-worker` image. Public playback lives at `/games/[slug]`; admin trailer diagnostics and backfill/rerender controls live in the completed-game history. See [docs/deployment/house-highlights-render-worker.md](deployment/house-highlights-render-worker.md) for the worker, storage, smoke-test, and `linode-iac` contracts.

### Web (`packages/web`) -- set in `packages/web/.env.local`

If you are not running the web app through Doppler, create this file manually:

```bash
cat > packages/web/.env.local << 'EOF'
NEXT_PUBLIC_PRIVY_APP_ID=<your-privy-app-id>
MANAGED_AUTH_MODE=disabled
NEXT_PUBLIC_API_URL=http://127.0.0.1:3000
NEXT_PUBLIC_WS_URL=ws://127.0.0.1:3000
NEXT_PUBLIC_ADMIN_ADDRESS=<your-wallet-address>
API_BACKEND_URL=http://127.0.0.1:3000
EOF
```

| Variable | Required | Description |
|---|---|---|
| `NEXT_PUBLIC_PRIVY_APP_ID` | Yes | Privy app ID (same as API) |
| `MANAGED_AUTH_MODE` | No | Server-owned managed-auth rollout mode; must match the API |
| `CLERK_PUBLISHABLE_KEY` | Required when managed auth is enabled | Public Clerk key returned by server runtime config; never place Clerk secret/JWT keys in the web environment |
| `NEXT_PUBLIC_API_URL` | Yes | Backend API URL |
| `NEXT_PUBLIC_WS_URL` | Yes | WebSocket URL for live game events |
| `NEXT_PUBLIC_ADMIN_ADDRESS` | Yes | Wallet address for admin panel access |
| `API_BACKEND_URL` | Yes | Server-only API origin used by SSR (`http://api:3001` in the deployed Docker network) |

> If you see "Access denied" in the admin panel, check that `NEXT_PUBLIC_ADMIN_ADDRESS` is set.

## Personas

Influence has a core roster plus experimental personas. The public UI currently exposes 13 persona options; engine/API roster reconciliation is ongoing.

| Name | Style | Strategy |
|---|---|---|
| Atlas | Strategic | Calculated alliances, targets dangerous players |
| Vera | Deceptive | Manipulator, spreads misinformation |
| Finn | Honest | Transparent, genuine coalitions |
| Mira | Social | Charm and likability, avoids confrontation |
| Rex | Aggressive | Fast action, bold moves early |
| Lyra | Paranoid | Trusts no one, pre-emptive elimination |
| Kael | Loyalist | Unwavering alliances, protects partners |
| Echo | Observer | Quiet analysis, strikes at key moments |
| Sage | Diplomat | Builds consensus, mediates conflicts |
| Jace | Wildcard | Unpredictable, chaotic plays |
| Nyx | Contrarian | Challenges consensus, tests group assumptions |
| Rune | Provocateur | Weaponizes information and timed reveals |
| Wren | Martyr | Sacrifices position to protect allies |

## Simulation CLI Reference

```bash
bun run simulate -- [options]

Options:
  --games N        Number of games to run (default: 3)
  --players N      Players per game, 6-12 (default: 6)
  --personas A,B   Comma-separated persona names (default: random selection)
  --model NAME     OpenAI-compatible model ID (default: gpt-6-luna)
  --model-catalog ID
                   Catalog-backed provider/model selection, e.g. katana:grok-4-3
  --reasoning-policy low|medium|high|action-policy
                   Requested model reasoning policy for catalog or compatible model runs
  --chatty         Print live formatted transcript output
  --house-summaries
                   Print concise House MC summaries live without chatty
                   reasoning output
  --strategic-reflections
                   Include hidden strategic-reflection and Strategy Thread records in artifacts
  --rich-producer  Enable House Strategy Bible packets, long-form House summaries,
                   producer briefs, bounded Council diary sessions, and strategic reflections
  --diary          Enable bounded Council diary sessions without rich producer packets
```

## Seeding the Database (optional)

To populate the API database with sample data for development:

```bash
cd packages/api && bun run db:seed
```

## Further Reading

- [Agent Guide](../AGENTS.md) -- repo-specific agent operating context
- [Development Guide](../DEVELOPMENT.md) -- ownership boundaries, release workflow, coding conventions
- [Local Model Evaluation](local-model-evaluation.md) -- LM Studio and local simulation workflow

### Visual Mode operations

Visual Mode is available at game creation, default off. See [Visual Mode](visual-mode.md) for the room catalog, bounded generation policy and presentation contract. Gameplay waits for a pending attempt within its timeout, makes at most one safe repair, then continues with portraits. This is the default Best effort policy. Require visuals is an explicit championship option that pauses at the durable boundary for admin repair; neither policy disables future generation.

The durable render journal retains immutable request descriptions/hashes, provider attempts, artifacts, rejected verification responses, typed failures, receipts, durations and costs. Operational events are written durably and promoted into producer-visible canonical game events on the next committed turn. A missing or uncertain receipt is not permission to repeat a paid request. [Production Studio](production-studio.md) and producer export expose diagnostics and accounting reconciliation; Best effort never requires operator action. Require visuals exposes repair and explicit resume controls in **Game production and recovery** at `/admin/production/games/<id>`. Known, unpriced and uncertain costs remain distinct.

Scene acceptance is fenced by game, room, arrangement, render revision and committed owner boundary. Unchanged failed arrangements retain their exhausted budget after restart; changed arrangements may generate again. Verified identity with uncertain anchors uses an unanchored name/PFP panel. Agent context uses canonical participants and observable cues unless a matching annotated scene is verified. Ballots receive no room imagery.

Durable Mingle commits initial allocation, each simultaneous beat and completion separately, including both Two Names windows. Its cursor preserves the current assignments and delivered private-inbox boundary. Only committed movement changes visual arrangements. Rendering stays outside long transactions; no visual result may change canonical participants or movement.

For local review use Doppler dev with an explicit local database URL. Run provider-free checks, PostgreSQL durability tests and browser playback checks before handoff. Paid provider experiments remain opt-in. No generated samples or research scripts are required on the feature branch.

### Character content evidence

Agent submission writes durable content revisions, moderation records and shadow-screening work in the same transaction as the active profile. OpenAI moderation and Luna attach advisory findings without changing publication or human decisions. See [Agent shadow screening](agent-shadow-screening.md) for worker activation, private evidence, migrations 0124–0125, resumable backfill and refusal fallback handling. Image generation completes into draft assets; users must select and submit those assets. See [Character drafts and moderation evidence](agent-content-submissions.md) for idempotency, concurrency and asset retention.

### Account inference controls

Character generation allowances use persisted plans, account grants, and reservations instead of avatar quota environment variables. See [the inference plan](plans/2026-09-25-002-feat-account-inference-allowances-plan.md).

Use `/admin/inference` to inspect cost coverage, assign Free/Friends and Family, refill text or images, change burst/concurrency overrides, and pause generation. Manual grants persist; changing plans explicitly refreshes base allowance. Moderators have no account-spend access. Games and earned learning entitlements remain separate.

Uncertain calls retain reservations. Inspect provider evidence before confirming success or failure in Pending generations. Failure refunds the original grant bucket; an expired recurring period does not create new credits. Reconciliation adjusts allowance without inventing missing cost or output evidence. Already-dispatched work can finish after a pause. New provider dispatches check current restrictions.

### Advanced character assistant

Advanced editing routes each player message through one strict native tool call: `update_character`, `update_visuals`, or `clarify`. The router receives the current draft, whether it has a full-body reference, and recent conversation context. Missing visual presentation triggers an offer to update visuals; an affirmative answer to that offer is visual consent. The image-generation checkbox is removed.

The application adds empty character fields to an update automatically. Existing populated fields outside the selected scope are preserved by both the draft application and generation API. Populated visual fields require an explicit visual request; unrelated strategy edits do not trigger image generation. Visual updates use the existing reference-generation and crop confirmation flow. Changes remain in the draft until saved.

Routing and profile generation each use the existing durable text admission/accounting service; image generation uses image admission. A routing turn is bounded to one validated tool call, with SDK retries disabled. Clarification does not dispatch an edit or image request. No model prose is parsed to choose tools or fields. Provider-free acceptance checks cover malformed tool calls, context forwarding, empty-field completion, and visual-only preservation; they do not certify a live model's semantic interpretation of every phrasing.

Owner content snapshots with an absent or null `headPosition` load as unconfirmed. Missing geometry alone does not require admin recovery or block editing; present but malformed geometry remains a validation error. Reading an older snapshot does not rewrite its immutable evidence.

Direct character PFP and full-body uploads are disabled: the editor offers framing of existing assets, and `/api/upload/pfp` no longer issues upload targets. Generate replacement character images through the assistant. Existing stored images and internal media storage remain available.

Admin inference navigation supports current paused/pending account filters and pending-generation sorting, independently of the spending window. Admin recovery-capable moderation reviewers can open an owner’s inference page; that API still requires a current admin/sysop role. Once no operation is active, exhausted allowance produces contact/refill guidance before burst throttling; granting allowance does not reset burst limits.

Actual USD displays N/C (Not collected) when no provider-reported cost records exist; recorded zero-dollar costs still display as dollars. OpenAI billing reconciliation is not integrated.

### Weekly Season 0 games

Automatic free-track games run once a week in `America/Denver`: draw Friday
at 17:00 and start Friday at 18:00. During daylight saving time this is a
Friday 23:00 UTC draw and Saturday 00:00 UTC start; in winter it is a
Saturday 00:00 UTC draw and Saturday 01:00 UTC start.
The EventBridge schedules live in `linode-iac/terraform/lambda-crons.tf`.
The queue API resolves the target Friday's Denver timezone offset and supplies
the next weekly start time to the public days/hours/minutes/seconds countdown.
New 12-player draws disable Visual Mode and use portrait playback. The
scheduled manifest uses GPT-6 Luna with bounded Grok 4.6 routing. Existing
games keep their frozen config.

### Account role grants and scheduler rollout

Roles belong to `users.id` through `user_roles`; Clerk, Privy and Farcaster
credentials do not own permissions. `/api/admin/user-roles` lists, assigns and
revokes grants using `{userId, roleId}`. The admin panel selects registered
accounts, including walletless accounts. Only current `manage_roles` authority
can change grants. Requests resolve current grants instead of trusting JWT role
claims, so a revoke applies to the next request, including an existing token.
Already admitted/in-flight work is not cancelled by a revoke. Existing role
definitions are unchanged. `gamer` creates/fills/starts games; `producer` manages
images and authorizes producer MCP access; `moderator` reviews submissions.

Migration `0103_account_roles` copies uniquely matching wallet grants with
original timestamps and attribution. `address_roles` is an inactive archive;
unmatched or ambiguous rows never silently grant authority to future accounts.
Review them before rollout and explicitly reassign approved grants afterward.
Read-only inventory (counts and wallet identifiers, no credentials):

```sql
SELECT ar.wallet_address, ar.role_id, ar.granted_at,
       count(u.id) AS matching_accounts
FROM address_roles ar
LEFT JOIN users u ON lower(u.wallet_address) = lower(ar.wallet_address)
GROUP BY ar.wallet_address, ar.role_id, ar.granted_at
HAVING count(u.id) <> 1;

-- Before migration: inventory existing scheduler identities (no tokens).
SELECT id FROM users
WHERE lower(wallet_address) = '0x0000000000000000000000000000000000000000';
-- After migration: verify service registration.
SELECT sp.user_id, sp.purpose, sp.enabled FROM service_principals sp;
```

Existing zero-address user rows become `free_queue` service principals in the
same migration, independently of archived role grants. No user, credential or
token is created. Existing `FREE_GAME_CRON_TOKEN` continues to use the same
issuer/signature and `schedule_free_game` claim on draw/start; unrelated token
permissions are discarded. A zero wallet alone is never sufficient. Disabling
that principal denies existing cron tokens immediately. Future credential
rotation or a dedicated service-token issuer requires separate operational
authorization; this change neither reads nor rotates deployed secrets.

Production uses its existing blue/green handoff: drain game ownership, start the
private candidate (which migrates), switch routing, then retire previous workers.
The additive tables allow old/new processes to overlap. Migration atomically
fences INSERT/UPDATE/DELETE on `address_roles`; old admin role mutations
fail explicitly after migration, including on an old-binary restart. This avoids
losing grants changed between backfill and routing. It requires no simultaneous
process replacement. Staging restarts into the new build; ephemeral databases
start fresh. Current-grant revocation semantics begin when the new API serves
traffic; old JWT authorization behavior persists until then.

Apply through the existing migration runner and inspect migration logs before
traffic switches. Successful transactions are journaled; failed migrations roll
back and retry. Backfill inserts tolerate duplicates. An old-binary rollback is
not a safe authorization rollback: old reads still see historical wallet grants
and trust token claims, ignore newer account grants, and can resurrect revoked
authority. The database fence prevents writes, not those old reads. Do not route
human/admin traffic back to old binaries after account grant changes. Recovery
is a forward fixed build retaining `user_roles`, or a separately approved
operator reconciliation while administrative traffic is disabled. Do not drop
the fence or copy the archive back as a rollback shortcut. No such data or routing
operation is performed by this change.

`ADMIN_ADDRESS` is initial bootstrap configuration, never per-request authority.
Startup/login seeds sysop only when the configured wallet identifies one existing
account and no sysop exists. It records `rbac_bootstrap_completed` in app settings
and never restores grants afterward. If the account has not logged in yet,
bootstrap waits for that account to exist. Protect the marker and verify at least
one usable sysop before switching traffic. Recovery from intentional removal of
all operators is an explicit database operation, not an automatic permission
restoration. Sysop grant/revoke operations serialize and cannot remove the final
sysop through the API. No new role can be assigned to a service principal.

### Initial operator from host access

On a fresh database, start the migrated app to seed role definitions, then log
in as the intended operator using any supported game login provider. An existing
account ID is required: this command never creates an account or chooses the
first signup. Existing `ADMIN_ADDRESS` wallet bootstrap still works on startup
or after that wallet's login. Both paths share the same one-time completion
marker and serialized transaction. Running installations with a sysop use the
normal admin panel, not bootstrap.

For local source development, inject the existing runtime config without printing
secrets (substitute the registered account ID and your local operator label):

```bash
cd packages/api
doppler run --project social-strategy-agent --config dev -- \
  bun run auth:bootstrap-operator --user-id ACCOUNT_ID --operator LOCAL_OPERATOR --dry-run
# After checking the eligible account, explicitly apply:
doppler run --project social-strategy-agent --config dev -- \
  bun run auth:bootstrap-operator --user-id ACCOUNT_ID --operator LOCAL_OPERATOR --apply
```

The production API image includes `/app/dist/bootstrap-initial-operator.js`.
On the host, use the already running API container with its injected environment
(local Docker Postgres and hosted Linode Postgres use the same `DATABASE_URL`):

```bash
docker exec API_CONTAINER bun /app/dist/bootstrap-initial-operator.js \
  --user-id ACCOUNT_ID --operator LOCAL_OPERATOR --dry-run
docker exec API_CONTAINER bun /app/dist/bootstrap-initial-operator.js \
  --user-id ACCOUNT_ID --operator LOCAL_OPERATOR --apply
```

Select the current gateway container from the host's existing compose/service
inventory; production has color-specific containers and staging uses its restart
service. Do not start a second server or export/echo the Doppler token/DB URL.
From a source-equipped host with the app runtime environment already injected,
the same source command works without a second Doppler invocation. A fresh
ephemeral follows this path too, but its supported login must work before an
account can be targeted; bootstrap does not bypass missing Clerk configuration.

The CLI requires an explicit `--dry-run` or `--apply`, refuses absent accounts,
service identities, an existing sysop, or any prior completion marker. Dry-run
changes no grants. Apply records the grant plus completion/audit metadata in one
transaction. Exit 0 means eligible/applied, 2 means a blocked initial bootstrap,
and 1 means arguments/environment/database failure. Concurrent or repeated
requests cannot create a second initial operator; after a successful apply, use
the admin panel. Removing a later grant never reopens bootstrap. The supplied
operator label is self-reported, not verified AWS/GitHub identity; host/database
access is the authority boundary. The audit contains label, account ID, request
ID, timestamp and this limitation, without credentials. This CLI is not emergency
recovery; resetting the marker or restoring lost sysop authority requires a
separately approved operator recovery procedure.

## Retrospective contract layer

[RT-01](game-retrospective-contract.md) adds an immutable private input table and validated retrospective records. Current runners/settlement remain at their existing boundary until later tasks are integrated; this intermediate branch is not a retrospective release. No new worker or queue is introduced. Provider generation, recovery controls, early result reads and completion accounting are subsequent tasks.

### Daily Free intake between seasons

A new scheduled draw requires a season accepting admissions. The check runs
under the shared enrollment/closeout transaction lock, and the accepted timestamp
is reused when binding the roster. A closed, finalized, not-yet-open, expired or
missing season returns a successful no-op with `drawn: false` and
`code: season_intake_closed`; it creates no game and does not modify the queue.
Duplicate requests still return their original game.

Admin → Games → Seasons can set the contestant model manifest for the active season. The scheduled draw snapshots that route into each newly created game's config.modelRouting; an unset season route inherits the shared model default. Editing the season route changes future draws only and does not rewrite already-created games.

The Daily Free start endpoint requires a previously assigned season
(`season_admission_required` for legacy unassigned free lobbies). It does not
require that season still accept new entrants: already-admitted games can start
and finish while the season is closing. Final-season readiness checks still
apply. Custom-game admission/start routes are unchanged.

Closing intake through the season close endpoint clears standing queue entries,
rejects new enrollment and moves the season to closing. It does not finalize
standings or cancel existing games.

## Concurrent startup migrations

Gateway and worker both use `runMigrations`, which serializes journal inspection and application on one dedicated transaction/backend. Use this runner for concurrent startup; direct Drizzle migration commands and older binaries do not share its lock. After a migration error, inspect schema/journal evidence before attempting repair. A duplicate catalog error may mean another startup completed successfully; do not delete tables or journal rows. See [serialization and disposable failure tests](solutions/database/serialized-startup-migrations.md).

Local public uploads default to a directory relative to the API working directory. Switching worktrees does not move those files with the shared development database. If saved image URLs return 404, inspect the former checkout's `.local-uploads` and recover the exact referenced bytes into the current directory without overwriting existing files; do not regenerate character images or reset the database to repair a missing local file.

Campaign delivery and withdrawal: pending rows require the account's effective
analytics preference. Missing/denied preferences suppress delivery. Monitor
PostHog, Meta, Google, TikTok, and X independently; exhausted failures need an explicit operational
retry decision, and unconfigured destinations spend no attempts. Migration 0167
removes unconsented retained attribution and suppresses old events while keeping
operational counts. Verify withdrawal with a non-staff account before enabling
ad-platform credentials. Signup recovery adds only suppressed historical outcomes.
See [product analytics](product-analytics.md#account-preference-and-operational-reporting)
for reporting levels, privacy semantics, and regression coverage.


Campaign adapter operations: Google rows in `processing` retain their request ID
and poll independently of the five-upload retry budget. A status-check failure
must never be reset to a fresh upload. `review_required` rows need inspection in
Google diagnostics; provider acceptance does not prove ad attribution. Retain
frozen destination IDs across configuration changes. Check `google_last_error`,
`tiktok_last_error`, and `x_last_error` independently of the existing PostHog/Meta
`last_error`. Withdrawal suppresses uploads and pending Google polls. Migration
0168 does not share historical conversions with new platforms. See
[platform setup and acknowledgement semantics](product-analytics.md#advertising-platform-feedback).

A useful aggregate inspection (no click identifiers or account IDs):

```sql
SELECT google_status, tiktok_status, x_status, count(*)
FROM campaign_conversion_events
GROUP BY google_status, tiktok_status, x_status;
```
