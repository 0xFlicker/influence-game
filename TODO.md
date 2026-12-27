# The House to-do list

Use this list to choose active work across Influence, Werewolf, Puzzler, Studio, and operations. Update the matching row when a change lands. Detailed technical seams and watchlist notes live in [docs/refactor-queue.md](docs/refactor-queue.md); closed historical items (`R1`–`R38`, storage/serverless cutovers, and earlier audits) are preserved in Git history.

Reviewed December 27, 2026 against `main`, deployed AWS stacks, and recent feature launches.

## Ready to work on

- [ ] **Centralize web auth-session subscriptions and split `api.ts` transport (W4).** Promoted from watchlist: 19 production web files manually wire `window.addEventListener("auth:session-ready" | "auth:expired")` while `packages/web/src/lib/api.ts` (5,276 lines) still dispatches raw `CustomEvent`s outside `auth-session-coordinator.ts`. Route emissions through the coordinator, expose one burst-safe typed hook, and split core auth/wake transport from domain REST clients. [Refactor queue](docs/refactor-queue.md#w4-shared-auth-session-event-adapter)
- [ ] **Remove retired legacy Puzzler renderer and exporter files (Puzzler Milestone 4.4 cleanup).** Puzzler now renders through unified `HouseReplay` (`PuzzlerStage`, `audio-source.ts`, `production-render-order.ts`), but legacy standalone files (`packages/web/src/lib/replay-export/puzzler.ts`, `packages/web/src/scripts/export-puzzler.ts`, `packages/api/src/services/puzzler/renderer-build.ts`, `load-renderer.ts`, `trusted-scene-renderer-entry.ts`, `puzzler-movie.tsx`) remain in the tree. [Refactor queue](docs/refactor-queue.md#puzzler-legacy-renderer-and-exporter-retirement)
- [ ] **Monetization Phase 3: scene-level replay upgrades and downloadable MP4 clips.** Whole-game Voice Audio and Illustrated Visuals shipped December 23 (`production-upgrade.ts`). Add scoped scene/beat-range quoting, AWS Batch MP4 rendering on the fast R37 pipeline, and user-authorized presigned MP4 downloads. [Monetization plan](docs/plans/2026-12-11-001-feat-monetization-stripe-credits-plan.md#phase-3--scene-level-visual--audio-production--mp4-download-high-margin-viral-sink) · [Refactor queue](docs/refactor-queue.md#monetization-phase-3-scene-level-upgrades-and-mp4-downloads)
- [ ] **Post-auth and post-checkout intention return flow (W16, narrow scope).** Preserve allowlisted return paths/intents across sign-in and Stripe Checkout (`packages/api/src/routes/billing.ts` currently returns statically to `/billing?checkout=success|canceled`) so users land back in the replay upgrade or custom game lobby they initiated. [Refactor queue](docs/refactor-queue.md#w16-stateful-application-intention-urls)

## Verify or finish rollout

Only open rollout checks are listed here.

- [ ] **Verify native `us-west-1` weekly free-game EventBridge Scheduler run and retire legacy `us-east-1` Terraform crons.** On December 27, 2026, legacy `us-east-1` schedules (`house-free-game-draw`, `house-free-game-start`) were disabled via reviewed Terraform apply (`falsefloor/infra#74`, run `52151228141`) and `HouseCompute-prod` switched to `FreeGameScheduleState=ENABLED` (run `52151400272`). Remaining: confirm the next Friday 17:00/18:00 `America/Denver` run in `/house/compute/prod/job-worker` CloudWatch Logs, flip the CDK parameter default to `ENABLED`, and execute operator-authorized retirement of `terraform-house-crons`, `/house/crons/PROD_GAME_TOKEN`, and the legacy `schedule_free_game` service principal JWT. [Refactor queue](docs/refactor-queue.md#weekly-free-game-eventbridge-scheduler-cutover)

## Ideas awaiting a decision or evidence

| Candidate | When to reconsider |
| --- | --- |
| Werewolf closed / semi-closed role setup visibility (W19) | Pair with expanding the 5-role Werewolf catalog (`werewolf`, `villager`, `seer`, `doctor`, `hunter`) when ready for the next flagship Werewolf release. [Role setup watchlist](docs/refactor-queue.md#w19-werewolf-open-vs-closed--semi-closed-role-setup-visibility) |
| Monolith decomposition (`agent.ts`, `agent-form.tsx`, projections, W17) | Split `packages/engine/src/agent.ts` (6.6k LOC), `agent-form.tsx` (5.3k LOC), and `public-read-projections.ts` (4k LOC) opportunistically when touching those surfaces rather than via big-bang rewrites. [Format & agent audit](docs/refactor-queue.md#w17-extract-format-decision-surfaces-from-influenceagent) |
| MCP-link measurement | Revisit if distinguishing initial account link from later MCP conversions would change an attribution decision. [Analytics contract](docs/product-analytics.md) |
| Simulation package extraction (R19) | The engine owns the simulator and exposes explicit subpaths. Revisit when a consumer is blocked by that arrangement. [Package audit](docs/refactor-queue.md#r19-extract-a-lightweight-simulation-package-above-the-engine) |
| Alliance rule experiments (W6–W10, W12) | Use observed game evidence for excessive huddle time, repeated appearances, stale membership, or unclear trial expiry before choosing a rule change. [Alliance watchlist](docs/refactor-queue.md#w6-alliance-huddle-short-mode-compression) |
| Serverless scaling, summary repair, and interrupted replays (D1, W1, W3) | Reopen individually for measured AWS Lambda/Aurora/Fargate contention, stale game-list summaries (piggyback `W1` on the existing daily `09:05 UTC` `house.watch-state-flush` window), or user demand for interrupted public replays. [Engineering watchlist](docs/refactor-queue.md#future--watchlist) |
| Media retention, chapters, and presentation polish (W14, W15, reveal framing) | Revisit for measurable S3 version storage cost, viewer chapter/transcript demand, or a product decision on richer thinking lighting and individual reveal decoration. [Media watchlist](docs/refactor-queue.md#w14-postgame-media-version-retention) · [Journey audit](docs/audits/2026-10-05-house-journey-parity.md) |
