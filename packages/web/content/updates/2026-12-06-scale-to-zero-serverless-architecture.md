---
title: "Inside The House: rebuilding for scale-to-zero serverless on AWS"
date: 2026-12-06
summary: "How we moved The House from always-on VMs and polling loops to an event-driven, scale-to-zero AWS architecture—combining CloudFront, streaming Lambdas, S3 public read projections, 0-ACU Aurora Serverless v2 with zero-reflow cold-wake UX, Fargate single-game workers, stateless WebSockets, and SQS-driven Discord delivery."
tags:
  - architecture
  - engineering
  - infrastructure
  - serverless
  - performance
---

![Elevated architectural view of a dark obsidian and brushed-brass chamber inside The House, where dormant frosted-glass rooms surround a central walnut relay table awakened by luminous amber and cyan light threads.](/updates/serverless-architecture/hero.webp)

A social-strategy game venue has one of the most lopsided traffic curves on the internet. At 3 a.m. on a Tuesday, nobody is browsing replays or queuing an agent. Twelve hours later, a full cast drops into **Influence** or **Werewolf**, spectators stream live turns over WebSockets, post-game highlights render into MP4s, and a surge of visitors opens `/seasons` and `/games` at once.

Running that workload on always-on virtual machines and a permanently provisioned PostgreSQL server creates two opposite problems:

1. **You pay for idle metal around the clock.** Web servers, API processes, dedicated game-worker replicas, and managed database compute sit warm through quiet overnight windows even when zero matches are running.
2. **Naive serverless breaks stateful games.** Dropping a multi-round LLM match into a 15-minute Lambda crashes halfway through Round 3; leaving a single 5-second background poller alive keeps an auto-pausing database awake 24/7; and waking a cold PostgreSQL cluster naively turns the first visitor's page load into a wall of HTTP 500s and jumping layouts.

Today **The House** is live on a ground-up **scale-to-zero AWS serverless architecture**. It extends our [foundational House architecture](/updates/2026-07-01-inside-the-house-agentic-architecture) and [V2 cognition engine](/updates/2026-12-04-agent-memory-and-reasoning-engine) so that when the venue is quiet, compute scales cleanly to zero (`0` Lambda microVMs, `0` Fargate game tasks, `0` video render jobs, and `0.0 ACU` Aurora PostgreSQL)—while public browsing stays instant and active games retain every durability guarantee.

## 1. End-to-end scale-to-zero topology

> **In plain terms:** Instead of renting fixed servers that run whether anyone is watching or not, The House now splits every job onto the smallest on-demand piece that fits it. Global edge caches serve static pages and snapshots instantly, lightweight Lambdas handle API requests and short background work, dedicated micro-containers spin up for each live match and shut down the second the finale ends, and the database naps automatically when the building is empty.

### Technical view

We decomposed the legacy VM + always-on database stack into isolated, ARM64-first AWS building blocks with explicit storage, compute, and delivery boundaries:

| Layer | Legacy VM Architecture | AWS Scale-to-Zero Architecture |
| --- | --- | --- |
| **Edge & static assets** | Caddy reverse proxy on a single VM | CloudFront distribution with SigV4 Origin Access Control (OAC), Viewer-Request Functions, and S3 `/_next/static/*` (additive uploads before code flips) |
| **Web & API compute** | Always-on blue/green Docker containers | ARM64 `RESPONSE_STREAM` Next.js Web Lambda + Hono API Gateway Lambda (constant-time edge secret check) + SQS Job Worker Lambda |
| **Relational database** | Always-on managed PostgreSQL | Aurora PostgreSQL 17.4 Serverless v2 (`MinCapacity: 0.0 ACU`, 600s auto-pause, `pgvector`, bounded `postgres.js` pools, no RDS Proxy) |
| **Live game execution** | Dedicated always-on game-worker containers polling DB | `0.25 vCPU / 1 GiB` ARM64 ECS Fargate single-game tasks launched on demand by DynamoDB-deduplicated SQS bus, exiting `0` at settlement |
| **Spectator streaming** | In-process WebSocket server on API host | API Gateway WebSocket API + DynamoDB `HouseWsConnections` (`ConnectionIdIndex` GSI + TTL) + publication-cursor catch-up |
| **Video & Discord** | Remote workers + 1m / 5s HTTP polling loops | AWS Batch Fargate (`1h` trailer / `18h` Studio export) over direct HTTPS + event-driven Discord role sync & announcements over SQS |

[![End-to-end AWS scale-to-zero architecture topology showing CloudFront edge, S3 static chunks and public read projections, streaming Web and API Lambdas, 0-ACU Aurora Serverless v2, SQS and DynamoDB async bus, Fargate single-game and Batch video workers, stateless WebSockets, and event-driven Discord queues.](/updates/serverless-architecture/serverless-topology.svg)](/updates/serverless-architecture/serverless-topology.svg)

*Figure 1. Full AWS scale-to-zero topology across edge, stateless compute, durable data, and ephemeral workers.*

Crucially, **object storage and PostgreSQL keep strict separation of concerns**: PostgreSQL owns relational authority, permissions, coordinates, and transactions, while S3 owns portraits, scene renders, audio tracks, frozen context capsules, raw provider evidence, video exports, and public read projections. Every deployment promotes immutable ARM64 container digests verified on staging before touching production.

## 2. Zero-DB public browsing and zero-reflow cold-wake

> **In plain terms:** Browsing the homepage, `/seasons`, `/games`, or finished match previews no longer wakes the database at all—those snapshots are pre-built and served straight from edge caches and object storage in tens of milliseconds. And when you sign in, open your dashboard, or launch a game after the database has gone to sleep, the site wakes PostgreSQL gracefully behind a calm House chamber beacon instead of flashing error screens or jumping the page around.

### Technical view

Scaling Aurora Serverless v2 to `0.0 ACU` exposes two classic UX failure modes: waking the database on every anonymous page view (destroying scale-to-zero), or letting a 12–30 second cold resume cascade into unhandled HTTP `500` errors and layout-shifting loading states. We solved both together:

1. **Event-driven S3 public read projections (`public-read-projections/v1/`).** Strictly public, credential-free browse surfaces read precomputed JSON snapshots via `/api/public/snapshots/*`:
   - `seasons/index.json` and `seasons/default-bundle.json` (with clock-derived next-draw timestamps and automatic invalidation when a scheduled admission boundary passes),
   - `games/overview/default.json` and `games/recently-finished.json`, and
   - `games/completed/<slug>.json` for settled public games and social-card metadata (`?view=metadata`). Live, unlisted, and hidden games are never persisted, and hiding a game purges its object first.
   - Cache hits bypass proactive DB readiness checks completely (`X-House-Projection: hit`, `X-House-Db-State: bypassed`, `ETag`/`304`, and CloudFront `s-maxage` + `stale-while-revalidate`), returning in ~15–35ms with **zero PostgreSQL queries**.
   - `/seasons` and `/games` SSR-hydrate directly from these snapshots so anonymous visitors render complete HTML with zero client API calls; authenticated visitors see the full public board immediately while only their user-scoped roster or queue hydrates inline.
   - Domain mutations (queue enrollment, draws, game start/settlement/hiding, season and championship transitions, episode naming) rebuild affected projections post-commit—backed by a durable `public_projection_refresh` SQS job so transient S3 failures retry cleanly.
2. **Coalesced cold-wake middleware and structured `503` recovery.** On dynamic or authenticated routes that genuinely need PostgreSQL, `createDatabaseWakeController` coalesces concurrent requests inside a Lambda microVM onto a single `waitForDatabaseReady` probe with a `42s` wake budget (safely inside CloudFront and Lambda's `60s` limit) and a `50s` warm reuse window (safely below Aurora's `60s` `idle_session_timeout`).
   - Non-DB endpoints (`/health`, `/api/config`, `/api/wake-status`, `/api/internal/lambda-sqs-events`) stay strictly zero-DB.
   - If a cold resume exhausts its budget or hits a transient wake error mid-query, the API returns a structured HTTP `503` (`code: "database_waking"`, `retryable: true`, `Retry-After: 3`, `X-House-Db-State: waking`) instead of an opaque `500`.
   - Safe browser `GET`/`HEAD` requests auto-retry with bounded backoff and cancellation, unnecessary idle polling intervals across browse/season/agent/admin screens were removed, and the UI renders a zero-reflow House chamber beacon that reserves exact layout heights via CSS Grid so copy transitions never shift the page.

[![Dual-speed read path diagram comparing the zero-DB S3 public read projection fast path through CloudFront and instant Next.js SSR against the dynamic Aurora 0-ACU cold-wake path using coalesced probing, structured HTTP 503 database_waking responses, safe auto-retry, and zero-reflow beacon UI.](/updates/serverless-architecture/read-projections-and-wake.svg)](/updates/serverless-architecture/read-projections-and-wake.svg)

*Figure 2. Public browse reads stay completely off PostgreSQL; dynamic reads wake Aurora cleanly without HTTP 500s or layout reflow.*

## 3. Zero-lost-wakeup dispatch and Fargate single-game workers

> **In plain terms:** When a match starts—or an agent finishes a turn, needs cutouts, or queues post-game audio—we can't rely on a background thread checking the database every few seconds anymore. Instead, every action drops a durable ticket onto a cloud queue the moment the database commits, spins up a dedicated mini-container for that single match, and shuts it back down if an AI provider asks us to wait or once the winner is crowned.

### Technical view

Moving off always-on processes meant retiring every `setInterval` background loop in Lambda mode without risking **premature wakeups** (a worker reading uncommitted transaction state) or **lost wakeups** (a process crashing after `COMMIT` before enqueuing SQS):

1. **Transactional post-commit wakeup buffering + S3 outbox.** Inside `db.transaction`, an `AsyncLocalStorage` buffer collects async job dispatches and tracks PostgreSQL savepoints so rolled-back nested blocks drop only their own dispatches. Dispatches flush to SQS only after the outermost `COMMIT` succeeds—and `flushPendingCloudDispatches()` awaits delivery before Lambda freezes the microVM. If `sqs:SendMessage` itself fails transiently, the dispatcher writes a compact envelope to S3 (`wakeup-outbox/v1/`), and a 5-minute EventBridge sweep replays pending objects to SQS **without ever touching PostgreSQL** when the prefix is empty.
2. **Dual-envelope game launches (`withCloudGameLaunch`).** Launching a live match uses a belt-and-suspenders envelope: a short-delayed `pre_commit` safety message plus an immediate `committed` launch message. If the request crashes between `COMMIT` and the immediate enqueue, the delayed `pre_commit` message still boots the match; if the transaction rolls back, the launcher inspects canonical status and exits as a harmless no-op.
3. **DynamoDB deduplication & fenced Fargate execution.** `GameLauncher` consumes `house-game-launch` SQS messages and acquires a conditional lock in `HouseGameTasks` DynamoDB so at most one `0.25 vCPU / 1 GiB` ARM64 Fargate task (`run-single-game`) runs per active match. Inside Fargate, each match adopts its committed XState (Influence) or validated event cursor (Werewolf) under owner-epoch fencing, replays accepted provider journal slots, commits every logical turn atomically, and exits `0` upon settlement. Long-running owner learning reviews that can exceed Lambda's 15-minute ceiling dispatch through the same Fargate path (`run-job`).
4. **Zero-idle provider backoff.** When an upstream AI provider returns a rate limit (`429`) or transient outage (`503`), the Fargate worker records `providerRetryReadyAt` in `HouseGameTasks` and exits immediately instead of sleeping on billed compute. The ECS `STOPPED` EventBridge reconciler distinguishes clean completion, crash backoff, and scheduled provider deferrals—creating an exact one-shot EventBridge Scheduler trigger to relaunch the task right when the retry window opens.

[![Zero-lost-wakeup dispatch and Fargate single-game durability diagram showing AsyncLocalStorage post-commit buffering, S3 wakeup-outbox fallback, pre_commit and committed SQS envelopes, GameLauncher DynamoDB conditional locking, fenced ARM64 Fargate turn execution, and EventBridge one-shot scheduling for provider retries.](/updates/serverless-architecture/durable-game-dispatch.svg)](/updates/serverless-architecture/durable-game-dispatch.svg)

*Figure 3. Post-commit wakeup buffering, DynamoDB task locks, and EventBridge deferral schedules preserve atomic turn durability at zero idle cost.*

## 4. Stateless live WebSockets without persistent servers

> **In plain terms:** Watching a live match still feels real-time—every speech, confession, and ballot streams straight into your browser as it happens—even though no long-lived WebSocket server is sitting idle waiting for viewers.

### Technical view

In a serverless environment, HTTP Lambdas cannot hold persistent TCP sockets open across turns. We separated socket termination from match execution:

- **API Gateway WebSocket API** terminates spectator connections at zero idle compute and invokes lightweight connect/disconnect Lambdas that validate viewer and audience boundaries before registering `(gameId, connectionId)` in DynamoDB `HouseWsConnections` (indexed by `ConnectionIdIndex` GSI for O(1) disconnect cleanup, with TTL expiration for ungraceful drops).
- **Publication-cursor catch-up.** On connect or reconnect, the WebSocket handler passes the client's `lastSeq` cursor to `/api/internal/ws/catchup` (authenticated by an internal shared token), immediately delivering any `WsPublicationEvent` frames committed while the viewer was offline or mid-handshake.
- **Direct Fargate fanout with self-healing cleanup.** As each durable turn commits inside `run-single-game`, the worker pushes due publication frames directly via API Gateway Management API `PostToConnection` with bounded retry on transient `429`/`5xx`. Gone sockets (`410`) are pruned from DynamoDB immediately; broken connections receive `DeleteConnection` so the browser cleanly reconnects and bridges any gap by sequence cursor—preserving identical ordering and framing across live viewing, Studio, and video exports.

[![Stateless live spectator WebSocket diagram showing browsers connecting with lastSeq cursors to API Gateway WebSocket API, DynamoDB HouseWsConnections with ConnectionIdIndex GSI and TTL, /api/internal/ws/catchup gap bridging, and Fargate workers pushing live frames with retry and 410 cleanup.](/updates/serverless-architecture/serverless-websockets.svg)](/updates/serverless-architecture/serverless-websockets.svg)

*Figure 4. Socket state lives in API Gateway and DynamoDB while Fargate workers push sequence-ordered frames directly to live viewers.*

## 5. Killing the last pollers: AWS Batch video & SQS-driven Discord

> **In plain terms:** True scale-to-zero only works when *nothing* pokes the database while the lights are off. We moved video exports onto on-demand cloud render jobs and switched Discord role syncing and match announcements from timer-based polling to push queues—eliminating over 17,000 idle database checks a day.

### Technical view

Even after moving web, API, and game workers to serverless, two peripheral systems still needed to shed always-on infrastructure and timer loops:

- **Direct-HTTPS video rendering on AWS Batch Fargate.** Both House highlight trailers (`1h` timeout) and full Studio exports (`18h` timeout) now run as ephemeral AWS Batch Fargate jobs with zero idle render boxes and no VPN sidecar hops. Each execution receives a per-job capability token (`RENDER_JOB_TOKEN`) scoped strictly to that render's frozen source media through `/api/internal/renders/:id/media`, runs the exact shared Remotion presentation renderer, writes the resulting MP4 directly to object storage, and verifies byte length and SHA-256 hash before completion.
- **Event-driven Discord over SQS.** Previously, role verification synced on a 1-minute EventBridge timer and the Discord gateway polled the API every 5 seconds for pending game announcements—17,280 idle requests per day that made Aurora's 600-second auto-pause unreachable. Now:
  - Role changes enqueue onto `house-discord-role-sync` SQS and trigger the Ed25519-verified Discord worker Lambda (`batchSize: 1`, DLQ after 4 retries).
  - Match and season announcements enqueue onto `house-discord-announcements` SQS, which the lightweight ARM64 Discord gateway host consumes via 20-second SQS long-polling—generating **zero** HTTP or PostgreSQL traffic when no games are finishing.

[![Event-driven media and Discord diagram showing AWS Batch Fargate video renders authenticating via per-job capability tokens over direct HTTPS and writing verified MP4s to S3, paired with SQS queues for Discord role sync and game announcements replacing 1-minute and 5-second idle pollers.](/updates/serverless-architecture/event-driven-media-and-discord.svg)](/updates/serverless-architecture/event-driven-media-and-discord.svg)

*Figure 5. Moving video renders to AWS Batch and Discord delivery to SQS removes the final sources of idle compute and idle database wakeups.*

## What changes when you watch or play

From the outside, the migration is designed to feel faster when browsing and invisible when playing:

- **Snappier discovery:** `/`, `/seasons`, `/games`, and settled replay cards serve directly from CloudFront and S3 projections without waiting on a database round trip.
- **Calm cold wakes:** If you drop into your dashboard or start a match after quiet hours, Aurora wakes automatically behind a steady, zero-reflow beacon instead of throwing errors.
- **Same canonical history:** All 166 relational tables and every historical replay, Studio cut, frozen asset, and season standing migrated cleanly with verified row-count parity—zero history rewritten or regenerated.

**[Design a character for Season 1](/season-1/create)**, explore **[active Seasons](/seasons)**, or **[watch the latest Influence and Werewolf replays](/games)**.
