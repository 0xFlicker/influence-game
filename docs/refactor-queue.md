# Influence Refactor Queue

Use [The House to-do list](../TODO.md) for current work across the product. This file tracks concrete seams, promotion triggers, and validation paths for open refactors and watchlist items.

> **History note (2026-12-27):** Closed historical entries—including `R1`–`R38`, `W2`, `W5`, `W11`, `W18`, the October PostgreSQL-to-S3 storage migration, context-overflow adaptation, shared presentation-time scrubber, account RBAC `address_roles` removal, and PR 163 follow-ups—were pruned from this active queue on December 27, 2026. Their complete closure receipts remain preserved in Git history.

Status legend:

- `ready`: good candidate for near-term execution.
- `implementation_complete/operator_rollout_pending`: code and automated proof landed; an explicit operator rollout or teardown step remains.
- `future`: coherent watchlist item; keep parked until its promotion trigger fires.

---

## Active & Ready Backlog

### W13. Postgame media scale-out and runtime portability

- Status: `implementation_complete/operator_rollout_pending` (updated 2026-12-27).
- Completed:
  - Application-side retirement landed in `influence-game` (removed `"existing"` targets, `"tailnet"` networking, `POSTGAME_MEDIA_WAKE_URL` wake loops, remote direct-ECS claim/control admission, and the legacy staging ECS proof harness while preserving local development rendering, AWS Batch dispatch, and read-only historical receipts).
  - Infrastructure teardown landed in `falsefloor/infra` (removed `HouseRender-{prod,staging}`, `HouseRender{Prod,Staging}IamBootstrap`, and `HouseRender{Prod,Staging}WakeBinding` definitions, workflows, handlers, and IAM proposals while retaining `HouseRenderPrerequisites*`, ECR repositories, `HouseCutouts-prod`, and Batch stacks).
  - `falsefloor/infra#74` (2026-12-27) trimmed the retired `house-render-{staging,prod}` ECS cluster and `HouseRender-{staging,prod}` stack read permissions from `infra/house-ecr-retention.ts` (`HouseImageRetention`), after `0xFlicker/linode-iac` disabled its direct-ECS retention workflows (PR #110).
- Remaining operator step: with an active AWS SSO admin session, run `aws cloudformation delete-stack` for the retired direct-ECS stacks (`HouseRender-staging`, `HouseRender-prod`, `HouseRenderStagingIamBootstrap`, `HouseRenderProdIamBootstrap`, `HouseRenderStagingWakeBinding`, `HouseRenderProdWakeBinding` — verify exact live stack names first) and deploy the pruned `HouseEcrRetention` stack. Keep `HouseRenderPrerequisites*`, ECR repositories, `HouseCutouts-prod`, and `HouseRenderBatch-*` intact. See [production Batch release notes](deployment/batch-render-production.md).

### Weekly free-game EventBridge Scheduler cutover

- Status: `implementation_complete/operator_rollout_pending` (cut over 2026-12-27; awaiting first Friday verification and legacy retirement).
- Completed:
  - Native `us-west-1` EventBridge Scheduler rules (`FreeGameDrawRule` / `FreeGameStartRule` invoking `house-job-worker-prod` via `/api/internal/lambda-sqs-events` with zero JWT or SSM secret) landed in `influence-game` and `falsefloor/infra`.
  - On 2026-12-27, `falsefloor/infra#74` disabled both legacy `us-east-1` Terraform schedules (`house-free-game-draw`, `house-free-game-start`) via reviewed apply run `52151228141`, and `HouseCompute-prod` switched to `FreeGameScheduleState=ENABLED` (run `52151400272`).
- Remaining operator steps (see `falsefloor/infra/docs/free-game-scheduler-cutover.md`):
  1. Confirm the next Friday 17:00 / 18:00 `America/Denver` draw/start executes cleanly in `/house/compute/prod/job-worker` CloudWatch Logs.
  2. Flip the `FreeGameScheduleState` CDK parameter default in `falsefloor/infra` to `ENABLED`.
  3. Execute separately authorized operator Terraform retirement of `terraform-house-crons` (including `/house/crons/PROD_GAME_TOKEN` and `/house/crons/PROD_API_URL`) and revoke the legacy `schedule_free_game` service principal JWT.

### W4. Shared auth-session event adapter

- Status: `ready` (promoted 2026-12-27).
- Sources: [auth-session-coordinator.ts](../packages/web/src/lib/auth-session-coordinator.ts), [use-auth.ts](../packages/web/src/hooks/use-auth.ts), [api.ts](../packages/web/src/lib/api.ts).
- Signal: W4 hit its promotion trigger during the December feature wave. Nineteen production web files now manually attach `window.addEventListener("auth:session-ready" | "auth:expired")`—including recent monetization, upgrade, watch-progress, CTA-rail, and Agent Brain surfaces (`production-upgrade-modal.tsx`, `use-can-upgrade-media.ts`, `house-next-action-provider.tsx`, `watch-progress.ts`, `watch-progress-context.tsx`, `agent-memory-notebook.tsx`, `house-access-landing.tsx`)—while `packages/web/src/lib/api.ts` (5,276 lines) still dispatches raw `CustomEvent`s independently of `auth-session-coordinator.ts`. Recent regression fixes (`zero-wake-shell-web.test.tsx` F-017 burst guard, `monetization-review-fixes.test.tsx` owner-drift/stale-balance checks) confirm this duplication causes real stale-state and redundant Aurora-wake bugs.
- Concrete seam: route `api.ts` token/expiry transitions through `auth-session-coordinator.ts`, expose a single typed subscription/generation hook from `use-auth.ts` (with built-in owner-drift and burst-safe handling), migrate the 19 ad-hoc listeners, and split core auth/wake HTTP transport out of `packages/web/src/lib/api.ts` from domain REST clients.
- Validation path: existing auth/session, zero-wake shell, watch-tracking, and monetization UI suites pass with zero direct `window.addEventListener("auth:...")` callers left outside the coordinator/adapter boundary.

### Puzzler legacy renderer and exporter retirement

- Status: `ready` (added 2026-12-27 from [Puzzler House presentation plan](plans/2026-12-15-001-feat-puzzler-house-presentation-and-reasoning-plan.md#44-retire-legacy-puzzler-renderer--clean-up-single-staging-game)).
- Signal: `HouseReplay` ([index.tsx](../packages/web/src/remotion/house-replay/index.tsx), [frame.tsx](../packages/web/src/remotion/house-replay/frame.tsx)), `PuzzlerStage`, `audio-source.ts`, and `production-render-order.ts` already own Puzzler playback and Cloud Batch rendering, but the legacy standalone renderer/exporter files slated for deletion in Milestone 4.4 remain in the tree.
- Concrete seam: remove [puzzler.ts](../packages/web/src/lib/replay-export/puzzler.ts), [export-puzzler.ts](../packages/web/src/scripts/export-puzzler.ts), [renderer-build.ts](../packages/api/src/services/puzzler/renderer-build.ts), [load-renderer.ts](../packages/web/src/components/games/puzzler/load-renderer.ts), [trusted-scene-renderer-entry.ts](../packages/web/src/components/games/puzzler/trusted-scene-renderer-entry.ts), and [puzzler-movie.tsx](../packages/web/src/components/games/puzzler/puzzler-movie.tsx), updating any remaining test/preview imports (e.g., `preview.ts`, `puzzler-access.test.tsx`).
- Validation path: `bun run check`, `bun run test`, and `bun run test:postgres` pass with Puzzler playback, Studio preview, and Batch export routing exclusively through `HouseReplay`.

### Monetization Phase 3: scene-level upgrades and MP4 downloads

- Status: `ready` (added 2026-12-27 from [monetization plan](plans/2026-12-11-001-feat-monetization-stripe-credits-plan.md#phase-3--scene-level-visual--audio-production--mp4-download-high-margin-viral-sink)).
- Signal: The December 23 Game Master Pass & House Credits launch shipped whole-game Voice Audio and Illustrated Visuals upgrades in [production-upgrade.ts](../packages/api/src/services/production-upgrade.ts) and [production-upgrade-modal.tsx](../packages/web/src/components/billing/production-upgrade-modal.tsx), while scene/beat-range clip upgrades and user-facing downloadable MP4 exports remain unbuilt. R37's fast AWS Batch render startup makes affordable, shareable single-scene MP4 clips practical.
- Concrete seam: extend `production-upgrade.ts`, `production-render-order.ts`, and `ProductionUpgradeModal` to select a scene or beat range on a completed Influence/Werewolf game, compute an exact upfront credit quote, reuse Studio's `Selected cut` + Batch H.264/audio render pipeline, and serve user-authorized presigned MP4 downloads with automatic credit refunds on exhausted failure.
- Validation path: Postgres credit reservation/refund/isolation tests, Viewer ↔ Studio ↔ Export parity on scoped cuts, and authenticated MP4 download boundary tests.

### W16. Stateful application-intention URLs

- Status: `ready` (narrow promotion 2026-12-27).
- Sources: [billing.ts](../packages/api/src/routes/billing.ts), [agent-management-navigation.ts](../packages/web/src/app/dashboard/agents/agent-management-navigation.ts), [get-mcp/page.tsx](../packages/web/src/app/(site)/get-mcp/page.tsx).
- Signal: Paid funnels are now live, yet only `/dashboard/agents/[id]/edit` and `/get-mcp` handle `returnTo`, while `/api/billing/checkout/*` redirects statically to `/billing?checkout=success|canceled`. Signed-out clicks on "Upgrade Replay", "Host Custom Game", or "Buy Credits" drop the user's in-progress game or lobby context.
- Concrete seam: define a small allowlisted return-path + safe-intent contract (strictly same-origin allowlisted paths and typed intent IDs—never arbitrary serialized payloads, tokens, or secrets) shared across sign-in and Stripe Checkout `successUrl`/`cancelUrl`.
- Validation path: reject open redirects and tampered return parameters; prove signed-out replay upgrade and custom-game checkout flows return to the originating page/dialog cleanly after auth and Stripe Checkout.

---

## Future / Watchlist

### R19. Extract a lightweight simulation package above the engine

- Status: `future` (audited 2026-11-25). The engine exposes explicit subpaths, but still owns the simulation CLI, artifact writing, and local simulation MCP.
- Promotion trigger: a consumer needs a browser-safe import it cannot use today, or a concrete simulator change requires the split.
- Sources: [package.json](../packages/engine/package.json), [simulate.ts](../packages/engine/src/simulate.ts), [index.ts](../packages/engine/src/index.ts).

### Dramatic thinking presentation

- Status: `future` (polish only). Thinking-only close-up, soft face isolation, thought fade, and return before speech are shipped across the shared player and exporter (`thinking-timing.ts`, `thinking-focus.tsx`; Mystery remains excluded).
- Promotion trigger: a product decision to add WebGL-backed lighting on top of the existing sampled focus progress.

### D1. Serverless scaling, concurrency, and cold-start resilience

- Status: `future` (updated 2026-12-27 to reflect shipped AWS scale-to-zero architecture).
- Current state: Production runs fully scale-to-zero on AWS (`HouseApiGateway` / `HouseJobWorker` / `HouseWeb` Lambdas, single-game ARM64 Fargate `HouseGameWorker` tasks, `HouseWsApi` + `HouseWsConnections` / `HouseRateLimits` DynamoDB, Aurora PostgreSQL 17.4 Serverless v2 `MinCapacity=0`, and S3 public read projections; see [aws-serverless-compute-migration.md](deployment/aws-serverless-compute-migration.md)). The retired Linode single-worker topology is gone.
- Remaining scope: high-concurrency load/failover rehearsal across simultaneous Fargate game workers, Lambda cold-start/Aurora wake thundering herds, and WebSocket fan-out under traffic spikes.
- Promotion trigger: measured capacity pressure, wake-latency regressions, or concurrency ceiling hits in production.

### W1. GameWatchState summary repair scheduling

- Status: `future` (annotated 2026-12-27).
- Sources: [game-watch-state-summary.ts](../packages/api/src/services/game-watch-state-summary.ts), [lambda-sqs-events.ts](../packages/api/src/routes/lambda-sqs-events.ts).
- Signal: the durable summary table, refresh service, route batch read, lifecycle refresh, and explicit backfill CLI (`backfillGameWatchStateSummaries`) exist. List reads detect missing/schema-stale rows, but not current-schema rows behind the durable event head if a lifecycle refresh failed.
- Promotion trigger: stale game-list rows become visible in production.
- Suggested slice if promoted: piggyback a bounded drift check onto the existing single daily `09:05 UTC` Aurora maintenance sweep (`house.watch-state-flush` in `lambda-sqs-events.ts`) so repair adds zero extra Aurora wakeups while preserving "list route is not a replay worker."

### W3. Interrupted-game public replay materialization

- Status: `future`
- Sources: [statefulness-plan.md](statefulness-plan.md#L159-L171).
- Signal: supported checkpoints persist sanitized transcript replay and resume seeds in-memory transcript from them, but public transcript rows materialize only at terminal completion (or legacy non-owner failure). An unrecoverable interrupted game can lack a public partial replay.
- Promotion trigger: users need public replay access for suspended or unrecoverable games rather than only resumed-to-completion games.

### W6. Alliance huddle short-mode compression

- Status: `future`
- Signal: preserve House-scheduled huddles as the floor that lets an alliance coordinate (proposer gating via R22 already cut alliance-opportunity spend ~62%).
- Promotion trigger: post-R22 games show huddle windows themselves dominate token spend or make large-cast games drag.

### W7. Cross-alliance membership and appearance guardrails

- Status: `future`
- Signal: each alliance is capped at two huddle sessions and House huddle selection acts as a soft attention filter, while overlapping alliances remain uncapped.
- Promotion trigger: agents join too many overlapping alliances to reason coherently or repeated huddle appearances crowd out other scheduled alliances. Evaluate soft caps/fatigue penalties before hard membership caps.

### W8. Universal-alliance resolution phase

- Status: `future`
- Signal: v1 automatically closes any alliance containing all alive players before huddle eligibility and lets agents handle fallout in Mingle I.
- Promotion trigger: automatic closure feels too abrupt in transcripts or agents fail to convert universal alliances into playable coalitions.

### W9. Alliance-aware private vote reveal

- Status: `future`
- Signal: current rules keep votes public to drive post-vote Mingle pressure.
- Promotion trigger: public vote visibility makes alliances too deterministic or reduces betrayal/fallout drama.

### W10. Post-vote alliance fracture and reaffirmation window

- Status: `future`
- Signal: v1 keeps alliance mutation inside Mingle I; post-vote Mingle and pre-Council huddles surface betrayal socially without formally mutating alliance status before Council.
- Promotion trigger: Council huddles repeatedly operate on stale active alliances after obvious public betrayals.

### W12. Structured trial-alliance expiry

- Status: `future`
- Signal: v1 trial alliance timeboxes are textual/social rather than machine-enforced.
- Promotion trigger: trial alliances routinely persist past their stated boundary or agents use vague timeboxes that make active status misleading.

### W14. Postgame media version retention

- Status: `future`
- Signal: S3 lifecycle rules in `falsefloor/infra/infra/house-storage-stack.ts` already expire `game-assets-staging/` (7d) and `public-read-projections/v1/agents/art-cache/` (30d), while immutable published trailer versions are retained indefinitely.
- Promotion trigger: S3 storage cost or producer confusion from retained prior trailer versions becomes measurable.

### W15. Trailer chapters and transcript panels

- Status: `future`
- Signal: cue metadata and VTT captions exist while the public player uses native playback and captions only.
- Promotion trigger: viewers need chapter navigation or a visible transcript for longer trailers.

### W17. Extract format decision surfaces from InfluenceAgent

- Status: `future` (updated 2026-12-27).
- Signal: Vote Bomb, Majority Elimination, Even Votes, and Restricted History share a sealed-ballot runner, and Two Names shares target-decision helpers, while Format selection, Save or Eliminate, and Safety Bounce still keep distinct code in [agent.ts](../packages/engine/src/agent.ts). More broadly, `agent.ts` has grown to 6,656 lines (`InfluenceAgent` alone is ~4,912 lines), alongside large single files in [agent-form.tsx](../packages/web/src/app/dashboard/agents/agent-form.tsx) (5,320 lines) and [public-read-projections.ts](../packages/api/src/services/public-read-projections.ts) (4,040 lines).
- Promotion trigger: adding a new Influence format, modifying Agent Brain/continuity hooks in `agent.ts`, or doing feature work inside `agent-form.tsx` / public projections—extract cohesive domain modules opportunistically rather than via a big-bang rewrite.

### W19. Werewolf open vs. closed / semi-closed role setup visibility

- Status: `future` (added 2026-12-03).
- Sources: [agent.ts](../packages/engine/src/werewolf/agent.ts), [observation.ts](../packages/engine/src/werewolf/observation.ts), [types.ts](../packages/engine/src/werewolf/types.ts), [docs/werewolf.md](werewolf.md).
- Signal: Werewolf matches currently run as an **Open Setup** across five roles (`werewolf`, `villager`, `seer`, `doctor`, `hunter`) where Block A tells every seat exact rolled counts and disabled roles. **Closed / Semi-Closed Setups**—revealing the candidate pool (and optionally starting wolf count / parity rules) without exact village power-role counts—give wolves meaningful bluffing headroom and enlarge village deduction space.
- Concrete seam: add a frozen `roleSetupVisibility: "open" | "closed"` (or `"semi_closed"`) field on `WerewolfConfig`, surfaced at `/games/new` and `werewolf-lobbies.ts` / `werewolf-games.ts`, version-gating `observeWerewolf` so existing durable `werewolf_turns.observationHash` rows remain unchanged while redacting exact rolled/disabled village counts from prompts, `WerewolfSeatToolBridge`, and Mystery views before `werewolf.completed`.
- Promotion trigger: expanding the Werewolf role pool beyond Seer/Doctor/Hunter, or open-setup games making wolf fake-claims too mechanically constrained by counterclaim arithmetic.
