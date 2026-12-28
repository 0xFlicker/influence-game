# Development Guide

## Required presentation parity gate

Before changing a beat, scene, camera, caption, timing or audio treatment, follow
[the viewer–Studio–video parity checklist](docs/presentation-parity.md). The same
branch must cover the viewer, Studio Source/Selected cut and freshly prepared
exports, with targeted regressions and a fresh rendered/encoded comparison.
Shared component imports or a viewer-only screenshot do not establish parity.
Report any missing consumer/proof as incomplete, and document bundle refresh steps.

**Scrollable containers inside the player are banned** in viewer, Studio preview
and export. Fit/reflow content or paginate it on the shared clock; do not introduce
scrollbars, hidden/scripted scrolling, clipped required text or unreadable type.

For direct Grok game routing, see [native xAI](docs/native-xai.md). Both gateway
and game worker need `XAI_API_KEY`. Migration 0141 preserves model generations
and frozen history; paid native gameplay qualification remains outstanding.

For direct Claude game routing, see [native Anthropic](docs/native-anthropic.md).
Gateway and game-worker environments use `ANTHROPIC_API_KEY` from Doppler. Paid
Haiku evaluations run through localhost API games with retained evidence and a
shared `anthropicUsd` spending ceiling; they are excluded from required tests.

Retrospectives remain speech-only. The prompt distinguishes beliefs and information available during play from facts revealed after the game, and invites one or two concrete moments rather than a mandatory success/failure recap. Werewolf speakers receive a named canonical reference for their own ballots and night choices, starting role/faction, known pack members, and investigations available before elimination. Death-night checks remain in the revealed account but are excluded from usable in-game knowledge. Fallback actions are marked unavailable; dialogue and earlier final statements cannot establish facts or motives. No private thinking, rationale, or event-reference output is requested. Existing frozen game accounts and accepted speeches are unchanged. The retrospective also receives a named postgame summary of winners, survivors, actual night/day eliminations, and vote tallies/abstentions. It checks earlier final statements against these canonical facts. Winners can include dead teammates. Knowledge differences remain explicit without supplying stock before-and-after phrases; the output remains speech-only.

Werewolf decision prompts name the acting player, identify elimination targets and previous ballots by both ID and name, and distinguish an elimination vote from endorsement. Strategic coaching is selected by assigned role: village roles receive village objectives plus their role advice; wolves receive pack objectives and deception guidance. Shared vote instructions contain mechanics, not faction-specific strategic examples. Public dialogue discloses whatever it says: claiming a personal investigation implies a Seer claim, even without naming the role. Useful contributions can interpret existing arguments or change a vote without adding new facts. Gameplay decisions allow 8,192 completion tokens for native reasoning plus the structured response; the 320-byte speech and existing private-thinking limits remain separate. Replay omits technical discussion-byte readouts; no replacement progress display is introduced.

Werewolf replay skips discussion passes even with **Show thinking** enabled. Pass decisions and their thinking remain saved for debugging through API/MCP; contestants cannot see passes or scheduler metadata.

Paid Werewolf evaluation runs through the localhost API (`bun run simulate:werewolf:api`), with the app and worker lifecycle under local operator control. Always save structured thinking and all available native provider reasoning, requests, responses, retries and usage. API evidence lives in private object storage; PostgreSQL owns references and integrity metadata. Successful responses and rate limits must retain raw evidence too. See [evaluation setup and aggregate budget configuration](docs/local-model-evaluation.md#werewolf-evaluation). Preserve earlier runs; do not truncate artifacts or silently continue after a local evidence-write failure.

Retrospectives run inside the existing game engine and worker. Use [runtime and recovery guidance](docs/game-retrospective-runtime.md) for the new final boundary. A deterministic local artifact trial is `bun run simulate:werewolf --max-days 1 --out /tmp/werewolf-retrospective --chatty --transcript`; `--out` is a fresh session directory. The local MCP server dispatches by `session.json` game identity and supports `read_game_retrospective` for both games and `read_werewolf_history` for explicit audience traversal. Reads never generate. Preserve exact types without `as any` and call House methods directly.

This document covers development practices for the Influence game prototype and how the Founding Engineer and Lead Game Designer collaborate concurrently.

## Werewolf development

Use `/games/new?game=werewolf` for the shared creator: 6–8 seats, 1–2 wolves, optional Seer/Doctor, model routes, reasoning, archetypes and automatic Visual Mode. Starting the saved lobby freezes the setup and fills unclaimed seats. The root `/werewolf` page is removed; `/games` owns discovery. `NEXT_PUBLIC_ENABLED_GAMES=influence,werewolf` controls enabled creation/discovery in the API runtime and web build. Public match entry uses `/games/:slug`; the former `/werewolf/:slug` route is removed.

With Visual Mode on, the worker prepares public village and private pack scenes using the shared renderer before speech. Initial accepted scenes automatically publish; Mystery retains its pack-image isolation. Production still handles completed-game corrections. Required tests use injected image fixtures and make no paid calls. Rules pages render repository Markdown directly; see `docs/werewolf.md#automatic-visuals-and-public-integration`.


The public Werewolf route now uses the shared House player in `packages/web/src/components/watch/`. Influence policy remains in `influence-presentation-director.ts`; Werewolf window loading/presentation remains under `components/games/werewolf/`. The shared scheduler does not import either game's rules. The browser DTO is `@influence/engine/werewolf/watch-contract`; server projection is `@influence/engine/werewolf/watch`. Do not import the server projector into a client component: it pulls in rules/provider dependencies. See the [implementation evidence](docs/reviews/2026-10-01-shared-house-watch-player-implementation.md) for checks and proof boundaries. No new migration, inference call or gameplay version is required for playback.

Werewolf now requests private `thinking` on every model turn, including speech and passes. In the viewer select **Omniscient → Show thinking**; Mystery never receives it. The API provider journal preserves speech thinking across recovery without adding it to gameplay history or agent observations. Sealed decisions appear only after resolution. Restart gateway and worker for new turns to use the contract; older conversations cannot gain uncaptured thinking. No migration is needed. Native provider reasoning traces remain separate diagnostics.


Fresh games use Werewolf rules v9. Each day has one shared discussion allowance (400 UTF-8 bytes per living player, 320 bytes per contribution) and one public sequential ballot. Turn offers are fair but do not guarantee everyone speaks. Directed recipients receive up to three handoffs; the final speaker redirects or passes. Each living player votes once in seeded order and sees earlier choices and messages. Elimination requires a strict majority of all living players; otherwise the day ends without elimination. Abstentions are legal; there is no plurality, runoff, or return to discussion. The ten-day maximum is a ceiling, and normal faction wins end games sooner.

Two wolves make combined speech-and-target proposals for up to three back-and-forth exchanges, stopping early when they agree. One wolf chooses directly. Mystery sees public conversation, ballots, and outcomes; Omniscient can also see roles and pack proposals. Historical v7/v8 games keep their original thread and sealed-ballot rules. See [current and versioned rules](docs/werewolf.md).

The API CLI reads existing games without inference via `--game ID_OR_SLUG`. For provider-free testing, run `bun run simulate:werewolf --preset two_wolves --seed sample-1`. Model-backed local evaluation requires explicit `--model-catalog`; keep `--chatty` and canonical logs private. Approved standalone models support `--budget-usd 15 --budget-ledger /tmp/werewolf-v9-budget.json`; reuse the same ledger and cap across runs. The $15 aggregate ceiling controls; 20–30 whole games is only a planning estimate. Use full seeded games with the ten-day ceiling, not one-day or truncated runs as quality evidence. API inference is not covered by the standalone ledger. No paid v9 quality results are claimed. Required checks: `bun run test`, `bun run test:postgres`, and `bun run check`. Preserve exact schemas, no `as any`, and direct House calls.

Werewolf administration lives at `/admin/werewolf`, with current DB permission checks and completed-game production through shared media jobs. See the [action matrix and private publication contract](docs/werewolf.md#admin-and-production-workspace). Browser coverage uses isolated databases and dynamically assigned API/web ports; fixture renderers make no paid calls.

## Before Starting Work

Every code or documentation change starts from current upstream state. Do this before editing files, branching, or continuing feature work:

1. Inspect the current branch and worktree:
   ```bash
   git status --short --branch
   ```
2. Fetch upstream state:
   ```bash
   git fetch origin --prune
   ```
3. Update local `main` from remote:
   ```bash
   git switch main
   git pull --ff-only origin main
   ```
4. Start new work from the refreshed `main`:
   ```bash
   git switch -c <type>/<issue>-<short-description>
   ```

When continuing an existing feature branch, still update local `main` first. If any relevant PR has merged since the branch was created or last touched, reconcile the branch with latest `main` before proceeding:

```bash
git switch <feature-branch>
git merge main
```

Use `git rebase main` only when the branch is private and rewriting its history will not disrupt another agent. Do not start from stale local state after a PR merge.

## Ownership Boundaries

Two agents work on this codebase with distinct, non-overlapping domains:

### Founding Engineer owns:
- Core game loop (`game-runner.ts`, `phase-machine.ts`, `game-state.ts`, `event-bus.ts`)
- Type definitions (`types.ts`)
- Test infrastructure (`game-engine.test.ts`, `mock-agent.ts`)
- Dependency management (`package.json`, `tsconfig.json`, `bunfig.toml`)
- Integration test scaffolding (`full-game.test.ts`)
- Fundamental rule enforcement (vote tallying, shield mechanics, elimination logic)

### Lead Game Designer owns:
- Personality prompt text in [the personality module](packages/engine/src/agent/prompts/personalities.ts)
- The default [House cast](packages/engine/src/house-personas.ts) used by `createAgentCast()`
- Simulation analysis and balance reports (stored in `docs/simulations/`)
- Proposals for new game mechanics and persona archetypes
- Design documents and player agent flow specs

### Shared / coordination required:
- Adding new personality types (LGD designs, FE implements interface changes)
- New `GameConfig` parameters (LGD proposes values, FE decides implementation)
- Phase timing adjustments (LGD proposes, FE lands)
- Changes to `PhaseContext` fields that affect what agents can see

## Conflict Avoidance

Use the [module guide](docs/solutions/architecture-patterns/influence-module-guide.md)
to find the owner of a change before editing a shared entry point.

1. LGD owns the personality descriptions and hints in [prompts](packages/engine/src/agent/prompts/personalities.ts).
2. FE owns the [phase decisions](packages/engine/src/agent/decisions/), [provider calls](packages/engine/src/agent/provider.ts) and runner contract.
3. When in doubt, coordinate in GitHub or in the relevant planning/design doc before editing.

If `types.ts` needs new fields, the FE makes those changes. LGD should never edit `types.ts` directly — instead open an issue describing what new data you need in `PhaseContext` or elsewhere.

## Change Proposal Process

### For LGD proposing game mechanic changes:
1. Run at least one simulation with the existing code to establish a baseline.
2. Document the finding in `docs/simulations/YYYY-MM-DD-analysis.md`.
3. Open a GitHub issue or planning doc describing the proposed change, attach the analysis.
4. **Changes to the core game loop require board approval** before shipping. The FE will not implement core-loop changes without an approved issue.
5. Personality prompt changes and simulation parameter tuning do not require board approval. The LGD can PR those directly.

### For FE making engine changes:
1. Check `docs/simulations/` for any recent LGD analyses that might be affected.
2. If a change alters `PhaseContext`, `IAgent` interface, or `GameConfig` shape, note it in the active issue/PR or update the relevant docs so simulations can be adjusted.
3. Unit tests in `game-engine.test.ts` must pass before any merge.

## Testing

### Test lanes

The file location and suffix own each test. `bun run test:classification` fails when a new test has no lane.

| Lane | Ownership | Command | Automatic CI? |
|------|-----------|---------|---------------|
| Provider-free | ordinary engine, web, protocol, and root-script tests | `bun run test` | Required |
| API / PostgreSQL | every ordinary non-E2E API test | `bun run test:postgres` | Required |
| Browser Coverage | `packages/api/src/e2e/*.e2e.test.ts` plus explicitly classified deterministic Playwright specs | commands below | Visible, non-required |
| Live provider | `*.live-provider.test.ts` | `doppler run -- bun run test:live-provider` or explicitly configured local provider | Never automatic |
| External smoke | `*.external-smoke.test.ts` | `bun run test:external-smoke` with explicit service configuration | Never automatic |
| Real Clerk / staging | explicitly selected Playwright project or staging workflow | commands below | Opt-in / release-only |

Required jobs do not receive provider, Clerk, staging, or external-service credentials. A missing credential is not a passing live-provider test: opt-in suites fail closed when invoked without their configuration.

### Context evaluation levels

Choose the smallest evaluation that can reject the product decision:

- deterministic Recall Plan and prompt-scenario fixtures for budgets, authorization, stable rendering, and replay mechanics;
- the private [real-thread context evaluator](docs/prompt-thread-context-evaluation.md) for one authorized durable situation, isolated context-policy revisions, provider/cache accounting, and blind human preference;
- a bounded full-game simulation for cross-phase integration, strategy, pacing, and watchability.

These are cumulative evidence, not substitutes. Real-thread source validation, tests, status, and report assembly make no provider calls. Curator and panel dispatch require separate immutable approvals; implementation agents must not spend either budget without explicit operator approval.

The evaluator's `strategic-probe` also makes zero provider calls. It compares selection direction for the two real Mingle-intent contexts only and includes content-free rank, score, current-round/target-speaker, serialized-cost, and terminal-reason diagnostics; it does not prove that a model uses the selected evidence or changes behavior. See [the full evaluator contract](docs/prompt-thread-context-evaluation.md).

### Running Tests

```bash
# Classification plus all automatically discovered provider-free tests
bun run test

# All automatically discovered API tests (requires PostgreSQL on port 54320)
bun run db:bootstrap
bun run test:postgres

# Reproduce one of the four PostgreSQL CI shards (choose 1, 2, 3, or 4)
bun run test:postgres --shard=1/4

# Deterministic Browser Coverage lanes (isolated databases and child processes)
bun run test:e2e:identity
bun run test:e2e:layered-auth
bun run test:e2e:format-viewer
bun run test:browser:api

# Reproduce one of the three API browser CI jobs (choose 1, 2, or 3)
bun run test:browser:api --shard=1/3

# Manual suites; configure the named dependency before invoking
doppler run -- bun run test:live-provider
bun run test:external-smoke
bun run test:e2e:layered-auth:clerk
```

**Important:** use the repository scripts, not raw root `bun test`. The scripts select the correct Bun config and ensure paid/external suites cannot be discovered by a required lane.

The provider-free job installs full FFmpeg from the signed Ubuntu archive so
the replay tests can identify extensionless images. The PostgreSQL jobs use
the lockfile-pinned Remotion `ffmpeg` and `ffprobe` binaries for their audio
fixtures. Local test runs need full FFmpeg on `PATH` for the media fixtures.

Required PostgreSQL CI uses four Bun file shards, each on an independent runner
with its own PostgreSQL service. `bun run test:postgres` launches the four file
shards in parallel locally and creates one disposable database per shard. CI
passes `--shard=n/4` so each runner creates a database for only its shard. Each
Bun process keeps `--max-concurrency 1`; tests that truncate a database remain
sequential within that process. The process advisory lock still protects direct
test runs that share one `TEST_DATABASE_URL`. Do not add `test.concurrent` or
`describe.concurrent` to tests sharing a database.
If overriding `TEST_DATABASE_URL`, point it at a loopback PostgreSQL server and
use a database name ending in `_test`; the runner derives its connection and
credentials from that URL but leaves the named database untouched.
Each test file must initialize and restore its own environment fixtures; shard
assignment must not rely on another file setting authentication secrets or state.

The required check remains `API / PostgreSQL tests`. It waits for every shard
with fail-fast disabled, then fails unless their combined result is `success`,
including when a shard failed, was cancelled, or was skipped. Release manifests
still depend on this aggregate; branch protection does not need to change.

### E2E Tests

E2E tests live in two places and require more infrastructure:

| Test | Runner | Dependencies | Command |
|------|--------|--------------|---------|
| `e2e/smoke.spec.ts` | Playwright | Qualified staging candidate | `bun run test:e2e:staging` (workflow only) |
| `e2e/layered-authentication.spec.ts` (deterministic) | Playwright | Docker PostgreSQL; starts isolated API/web; injected provider adapters | `bun run test:e2e:layered-auth` |
| `e2e/layered-authentication.spec.ts` (real Clerk) | Playwright + `@clerk/testing` | Disposable DB, Clerk development instance credentials, configured development web/API | `bun run test:e2e:layered-auth:clerk` |
| `e2e/public-player-identity.spec.ts` | Playwright | PostgreSQL; isolated API/web | `bun run test:e2e:identity` |
| `e2e/format-aware-game-viewer.spec.ts` | Playwright | PostgreSQL; seeded canonical fixtures; isolated API/web | `bun run test:e2e:format-viewer` |
| `packages/api/src/e2e/*.e2e.test.ts` | Bun + Puppeteer | PostgreSQL; one isolated DB per file | `bun run test:browser:api` |
| `packages/api/src/e2e/game-flow.live-provider.test.ts` | Bun + Puppeteer | PostgreSQL + configured provider | `doppler run -- bun run test:live-provider` |

Browser Coverage runs with zero retries. API/web output is drained into bounded logs and CI uploads Playwright/Puppeteer evidence only on failure. Every harness owns a uniquely named database, terminates its child processes, and drops that database in cleanup.

Historical Werewolf browser fixtures create the game, rewrite its frozen version, and claim its execution lease in one transaction. This keeps the background recovery worker from adopting the fixture during setup. Replay interaction stories dismiss the optional analytics notice before exercising mobile player controls.

The authenticated browser harness checks web readiness through the existing `/health` rewrite to the isolated API. This checks the web listener and backend connection within the bounded startup deadline without requiring a cold homepage compilation to finish inside a short polling request. Browser stories still navigate and assert their actual pages.

The pre-show Create flow allows 30 seconds for cold route compilation while asserting the exact agent-creation URL and destination content on desktop and mobile.

API browser CI uses Bun's deterministic file sharding across three jobs, each with its own runner and PostgreSQL service. Each job keeps the existing `--max-concurrency 1` runner; do not run shards concurrently in the same checkout because the web harnesses share Next's build directory. The matrix disables fail-fast so every shard can finish and report its own failure evidence. The unsharded command still discovers the full suite, including new `.e2e.test.ts` files.

### Staging release E2E contract

The `E2E Staging Tests` workflow receives the immutable candidate identity, verifies that the deployed source commit is in the trusted `main` history, and checks out that exact commit. Its Ubuntu 24.04 runner supplies the system libraries for Playwright's lockfile-pinned Chromium headless shell. The smoke tests require `/api/health` to report the candidate commit before and after every serial test. They navigate the homepage at `https://influence-staging.tail8a79ed.ts.net` with normal browser headers, check the title, and fail closed on an identity mismatch, non-HTML response, or blank/missing title.

On failure, the workflow uploads Playwright traces, screenshots, and a bounded `homepage-failure-evidence.json` file containing final URL, status, redacted response headers, title, and a SHA-256 body fingerprint. Staging traces exclude DOM snapshots and source files, and the workflow never uploads the raw page body. A passing staging deploy is not a release certificate until the deployment workflow has separately adopted the E2E result after the required stability proof.

The deterministic layered-auth project drives the visible unified wrapper plus
the real Influence API/session coordinator, but its Clerk and Privy assertions
are injected. The real Clerk project requires `+clerk_test` addresses, the
development verification code `424242`, backend teardown, and
`CLERK_E2E_DISPOSABLE_ENVIRONMENT=1`. A skipped real-provider project is
unverified, not green. The complete cutover and hosted reviewer gates live in
[`docs/authentication/layered-identity-rollout.md`](docs/authentication/layered-identity-rollout.md).

### Full Test Audit

See `docs/test-audit.md` for the current ownership and CI matrix.

### Testing Contract

Rules:
- New game mechanics require new unit tests in `game-engine.test.ts`.
- New personas require a mock-game smoke test or a note in the PR explaining why one wasn't added.
- Never merge code that breaks `bun run test`.
- Provider-free integration tests such as `full-game.test.ts` are deterministic and must not be treated as flaky. Only manual `*.live-provider.test.ts` outcomes may vary with provider behavior, and those suites are never required CI.

## Adding a New Persona

The LGD owns persona design. The process:

1. LGD writes the personality description, name, and strategic prompt.
2. LGD tests the persona with a cast fixture in a branch.
3. LGD posts a simulation result showing the persona's behavior.
4. FE reviews the personality and cast changes and merges if they pass tests.

Coordinate with FE to extend the `Personality` union and its typed prompt maps
in [personalities.ts](packages/engine/src/agent/prompts/personalities.ts).
Supply an opening prompt, endgame hints, jury criteria and diary guidance.
Check [identity assembly](packages/engine/src/agent/prompts/identity.ts) and
the [House cast](packages/engine/src/house-personas.ts) before running the tests
in the [agent guide](packages/engine/src/agent/README.md).

## Simulation Storage

LGD stores simulation output and analyses here:

```
docs/
  simulations/
    YYYY-MM-DD-<topic>.md    # Analysis report
    YYYY-MM-DD-<topic>.json  # Raw transcript (optional)
```

Format for analysis reports:

```markdown
# Simulation: <title>
**Date:** YYYY-MM-DD
**Runs:** N games
**Config:** maxRounds=N, cast=[...]

## Findings
...

## Recommendations
...
```

The FE references these when making engine changes to avoid regressing known good behavior.

## Extending the Game

### Adding a new Phase
1. Add the phase to the `Phase` enum in `types.ts`.
2. Update `phase-machine.ts` with new state and transitions.
3. Add a phase handler method in `game-runner.ts`.
4. Add the corresponding `IAgent` method to the interface and `GameRunner`.
5. Implement in `InfluenceAgent` and `MockAgent`.
6. Add unit tests in `game-engine.test.ts`.

**This is FE work.** LGD can propose the design in an issue but should not implement phase additions.

### Adding a new Config Field
1. Add to `GameConfig` in `types.ts`.
2. Wire it into `GameRunner` constructor and relevant phase handlers.
3. Update `GameState` if it affects state transitions.
4. Document the default value and valid range in this file and `README.md`.

### Adding a new GameEvent
1. Add to the `GameEventType` enum in `types.ts`.
2. Emit via `GameEventBus.emitEvent()` in the appropriate runner phase.
3. If agents need to react to the event, update `IAgent` with a new handler method.

## Code Style

- TypeScript strict mode is enabled. No `any` without a comment explaining why.
- No `console.log` in source files (use the event bus / transcript for logging).
- `console.log` in tests is fine for debugging output.
- Async/await throughout — no raw Promise chains.
- Bun runtime only. No Node-specific APIs unless they're available in Bun.

## Definition of Done

For code-backed work, "done" means the change is ready for board review in a pull request. Branch-only work is not a finished deliverable.

Required delivery sequence:

1. Run the required checks and record the real result:
   - `bun install --frozen-lockfile`
   - `bun run typecheck`
   - `bun run lint`
   - `bun run test`
   - `bun run test:postgres`
2. Fix failures before moving on.
3. Commit the change.
4. Push the branch.
5. Open a reviewable PR.
6. Close out the task with the PR link plus an honest summary of what passed, what was not run, and any remaining risk.

Use this closeout format in the PR description or final task summary:

```md
## Ready for Review

- PR: <url>
- Branch: <branch-name>
- Verification:
  - `bun install --frozen-lockfile` — passed / failed / not run
  - `bun run typecheck` — passed / failed / not run
  - `bun run lint` — passed / failed / not run
  - `bun run test` — passed / failed / not run
  - `bun run test:postgres` — passed / failed / not run
- Not run: none / <why>
- Remaining risk: none / <details>
```

Closeout rules:

- Feature work is not done until there is a reviewable PR link for board review.
- Draft PRs count as progress for `in_progress` or `in_review`, not as `done`.
- If work is intentionally partial, leave the task open and state exactly what remains.
- If work is blocked, mark the task `blocked` with the blocker, impact, and owner needed to unblock it.
- Documentation-only or non-code tasks may close without a PR only when no repository change is required. The closeout must say why a PR is not applicable.

## Git Practices

- One logical change per commit.
- Commit message format: `<type>: <short summary>` (e.g., `feat: add protect power action`, `fix: shield expiry off-by-one`, `test: add council tiebreak coverage`).
- Branch off `main`, merge back to `main` via PR.
- Do not commit `node_modules/`, `.env`, or any secrets.

## Release Workflow

### Version Scheme

Semantic versioning: `v0.MINOR.PATCH` (pre-1.0 development stage).

- **MINOR bump** (0.1.0 → 0.2.0): New features, game mechanic changes, interface changes
- **PATCH bump** (0.1.0 → 0.1.1): Bug fixes, personality tuning, config adjustments

Version is tracked in two places that must stay in sync:
- `package.json` `version` field
- Git annotated tags

### Workspace Isolation

Both agents share the project directory. To allow parallel work on different versions:

- **Founding Engineer** works in the active project checkout (on `main` or feature branches)
- **Lead Game Designer** tests in a separate sibling worktree at a tagged release

This ensures the Engineer can continue development while the Designer tests a stable release.

### Release Process (Founding Engineer)

When a set of changes is ready for testing:

1. Ensure all tests pass: `bun test src/__tests__/game-engine.test.ts`
2. Commit all changes with descriptive messages
3. Update `version` in `package.json` to the new version
4. Commit the version bump: `release: v0.X.Y`
5. Create an annotated tag:
   ```bash
   git tag -a v0.X.Y -m "v0.X.Y: <summary of changes>"
   ```
6. Push with tags: `git push origin main --tags`
7. Post release notes:
   - Always record notes in the relevant PR, GitHub issue, or release handoff:
   ```markdown
   ## Released v0.X.Y
   - Change 1
   - Change 2
   ```
   - **If the ship is player-visible or builder-visible** (rules feel, watch UX, seasons, MCP/agent contracts, or other public product surfaces), also add a public **Updates** post under `packages/web/content/updates/`:
     - One markdown file per post: `YYYY-MM-DD-short-slug.md`
     - Frontmatter: `title`, `date` (ISO `YYYY-MM-DD`), `summary`, `tags` (string array)
     - Recommended tags (soft set): `watch`, `play`, `rules`, `mcp`, `seasons`, `product`
     - Free markdown body; public-safe only (no producer-only diagnostics)
     - Optional `draft: true` keeps a post out of the public list until ready
     - Notes go live with the **web** deploy that includes the content (not API-only deploys)
   - Pure internal refactors may omit a public Updates post

### Picking Up a Release (Lead Game Designer)

To test a specific release:

1. From the active project checkout, create a worktree at the tag:
   ```bash
   git fetch --tags
   git worktree add ../influence-game-test v0.X.Y
   ```
2. Install dependencies in the worktree:
   ```bash
   cd ../influence-game-test && bun install
   ```
3. Run the deterministic suites:
   ```bash
   bun run test
   bun run test:postgres
   ```
4. Write analysis referencing the version in the filename:
   ```
   docs/simulations/v0.X.Y-<topic>.md
   ```
5. Record the test report in the relevant PR, GitHub issue, or simulation analysis:
   ```markdown
   ## Tested v0.X.Y
   - Finding 1
   - Finding 2
   ```
6. When done, clean up:
   ```bash
   cd ../influence-game && git worktree remove ../influence-game-test
   ```

If a worktree already exists and needs updating to a new version:
```bash
cd ../influence-game-test && git fetch --tags && git checkout v0.X.Y && bun install
```

### Version Referencing in Communication

Release and test communication should reference specific versions:

- **Releases**: "Released v0.2.0" with bullet points of changes
- **Test reports**: "Tested v0.2.0" with findings and recommendations
- **Bug reports**: "Found in v0.2.0: description"
- **Fix references**: "Fixed in v0.2.1: description"

### Future: QA Integration

When a QA agent is added:

- QA gets a dedicated sibling worktree for release-candidate testing
- Release candidates use `-rc` suffix: `v0.3.0-rc.1`
- QA tests release candidates and signs off before the final tag
- Flow: Engineer tags `rc` → QA tests → QA approves → Engineer tags final release

## Environment

Hosted-provider secrets are injected via Doppler. Local LM Studio experiments can run through the OpenAI-compatible provider settings in `docs/local-model-evaluation.md`. Never hardcode API keys.

### OPERATOR-ONLY Format-Kernel Proof

Real-model format proof is a post-handoff operator gate. **Implementing agents must not run or wait on these commands.** Start from the reported branch and HEAD with a clean worktree, choose one recipe, and keep every run capped at two rounds.

Hosted OpenAI requires Doppler access to `social-strategy-agent/dev`. The dev config may contain an LM Studio base URL; `--model-catalog openai:gpt-5-mini` forces the hosted provider path.

```bash
cd packages/engine
doppler run --project social-strategy-agent --config dev -- \
  bun run simulate -- \
  --games 1 --players 8 --max-rounds 2 --chatty \
  --model-catalog openai:gpt-5-mini --flex --llm-timeout-sec 900
```

Hosted OpenAI game runs use Flex by default, including durable API-backed
games. Use `--standard` or `--no-flex` for the normal auto lane. Non-OpenAI
providers are unaffected. The simulator retries Flex
resource-unavailable 429s with exponential backoff and switches the retry to
`service_tier: "auto"` after the third 429 for that request; the next request
probes Flex again. Use a longer LLM request timeout because Flex responses can
take longer. Flex summaries include the tier-aware run estimate (Flex responses
at Flex rates, visible auto/default fallbacks at standard rates) followed by
one familiar all-model comparison table. Flex-supported OpenAI rows use Flex
rates; unsupported OpenAI rows and Grok retain standard rates. A 429
resource-unavailable retry is not charged.

For local proof, load the chosen model in LM Studio and serve its OpenAI-compatible endpoint on `127.0.0.1:1234`.

```bash
cd packages/engine
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- \
  --games 1 --players 8 --max-rounds 2 --chatty \
  --model <lm-studio-model-id> --llm-timeout-sec 300
```

Inspect the new `packages/engine/docs/simulations/batch-*/summary.md`, `game-1.txt`, and `game-1-turns.jsonl`. New games omit the optional manifest by default and freeze all seven formats: Save-or-Exit, The Short List, Safety Bounce, Highest Count, Even Votes, Restricted History, and Two Names. Record provider/model, batch path, and pass/fail for: `FORMAT MENU` → `FORMAT LOCKED` → `FORMAT RESOLVE` on two-card rounds; no standard-round Power/Council elimination; exercised format decisions have useful thinking and `decisionSource: "llm"`; each exited player has exactly one post-commit `elimination-message` turn whose sealed-format disclosure contains counts without voter names; no exercised action has `decisionSource: "fallback"`; agents apply the locked rules; and at least two formats produce distinct coalition scripts. Two Names proof requires at least five living players and must show canonical nominations, Override decline or atomic use-plus-replacement, one or two keyed Mingles as appropriate, two plea outcomes, only eligible ordinary ballots, and an Empowered tie-break only on an exact tie. Random two-card rounds do not prove catalog coverage: append `--formats <canonical-id>` for a separate bounded one-format run when a round-1-eligible card needs proof. A fallback fails proof: inspect `fallbackReason` and the matching `agent_turn`. Whole-game timeout is off by default. Canonical simulation IDs remain durable event authority; provider and MCP surfaces use their current product vocabulary.

For Save-or-Exit, check whether agents count one ballot per contestant in Mingle, alliance terms, huddles, and ballot reasoning. In a plan with reciprocal SAVEs, count an EXIT only if it comes from a different voter.

The fuller checklist and triage live in `docs/local-model-evaluation.md`. For Judgment and Tribunal, use `--chatty` plus the saved turns to check whether the spoken question or accusation directly addresses its structured recipient.

```bash
# Simulator validation uses repo scripts, which inject Doppler dev secrets explicitly:
bun run simulate -- --games 1 --players 6 --model gpt-6-luna

# Local LM Studio validation bypasses Doppler:
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- --games 1 --players 6 --model <lm-studio-model-id>

# Durable API-backed local model validation creates/fills/starts a real API game:
bun run simulate:api -- --provider lm-studio --model <lm-studio-model-id> --players 6
bun run simulate:api -- --provider katana --model deepseek-v4-flash --players 6
# Defaults to a short player-scaled smoke cap (6 players -> 7 rounds); pass --max-rounds to override.
# Each alliance window makes one House proposer-selection call for ceil(alive / 4) access seats,
# preferring players underrepresented in active alliances. Only the engine-finalized seats receive
# proposer calls; invitee response/counter calls remain demand-driven. Agents choose only legal actions
# for their opportunity, while the engine owns proposal/version IDs and maps amendment handles.
# Structured cognition (`posture`, `tacticalNote`, `beliefUpdates`) updates only when stances or immediate plans change.
# Strict schemas use JSON null (or `beliefUpdates: []`), never the string "null"; the engine normalizes exact `"null"` at nullable positions.

# Chatty mode (live colored transcript with agent thinking + native reasoningContext / labeled provider summaries on Mingle turns, alliance actions, huddle turns, votes, format picks/ballots/pointers/tiebreaks, legacy classic actions, and endgame decisions):
# When reviewing Lobby and empower turns, check that players expect the empowered player to choose
# alone and understand that an empower ballot carries no conditions.
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- --games 1 --players 8 --model <lm-studio-model-id> \
    --chatty --game-timeout-sec 7200 --llm-timeout-sec 300

# House summaries only (live House MC summaries without chatty reasoning output):
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- --games 1 --players 8 --model <lm-studio-model-id> \
    --game-timeout-sec 7200 --llm-timeout-sec 300
    # (operator action feed + House MC are on by default; add --chatty for thinking/reasoning)

# Cognition & diary-observability validation exercises post-round diary calls alongside belief/tactical continuity:
# Simulations consume only the final persisted Agent Profile Strategy. Unsaved editor drafts and
# Owner Learning diff presentation do not enter model context.
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- --games 1 --players 8 --model <lm-studio-model-id> \
    --chatty --diary --game-timeout-sec 7200 --llm-timeout-sec 300

# Rich producer validation adds private House long-form narration over the same
# narrative notebook plus diary and legacy Council compatibility:
INFLUENCE_LLM_BASE_URL=http://127.0.0.1:1234/v1 \
  bun run simulate:local -- --games 1 --players 8 --model <lm-studio-model-id> \
    --chatty --rich-producer --game-timeout-sec 7200 --llm-timeout-sec 300
```

Simulation batches are written under `packages/engine/docs/simulations/`. Use `game-N-turns.jsonl` for structured per-agent-turn analysis, `game-N-events.jsonl` for canonical accepted domain events that replay into a projection, `game-N-progress.jsonl` for lightweight live progress, `game-N.json` for the full transcript/result bundle (producer artifact; not a safe Recall Plan promotion input), `game-N.txt` for human-readable transcript review, `game-N-prompt-reuse.json` for structural prompt-prefix reuse (hashes/counts only), and `game-N-recall-plan.json` for the **safe structural Recall Plan receipt aggregate** used to evaluate selective context recall (prompt-class counts, protected/hot/history token estimates, lane/source-class counts, actor-authorized event boundary — never dialogue, names, entry IDs, prompts, thinking, or reasoning). Simulator event JSONL uses the same canonical event envelope that API-backed games persist in Postgres, but pure CLI simulations remain local artifacts and do not write API database rows. Live standard rounds use one House room-assignment call, one private `alliance-proposer-selection` House call/turn per alliance window, and no per-player Mingle-intent calls. The proposer-selection artifact records the exact `ceil(alive / 4)` access set, underrepresentation preference, rationale, and deterministic repair notes; it is producer evidence, not a canonical alliance event. Only finalized players receive proposer calls, while invited responses and counters are created on demand through the unchanged consent/activation transaction. Decision-relevant Mingle rooms with a trusted or official ally carry a proposal/commitment receipt or a concrete no-proposal reason. Named huddle turns persist member target/action/commitment/contingency/confidence/dissent facts; the later outcome carries those typed atoms while optional House interpretation remains private presentation. Eligible decision turns carry structured cognition (`cognitionCandidate` / `cognitionResult`) and optional intra-turn seat-tool (`toolExchangeHistory`) metadata; format decisions also carry `decisionSource` and nullable `fallbackReason`. Null `posture` / `tacticalNote` and empty `beliefUpdates: []` leave the belief ledger unchanged. For a validation run, report `cognitionCandidate` update counts, `toolExchangeHistory` usage by tool, and output tokens by action family, then review usefulness without treating alliance prose as obligation. Reasoning, belief notes, and tool lookups are diagnostic evidence, never canonical fact. Legacy/classic `candidate-selection`, `power-action`, and Council records remain readable when that historical lane is deliberately exercised, but are not expected standard-round actions. Rich producer mode adds House-authored long-form copy over the same private narrative notebook. Diary questions and Judgment turns remain actor-scoped and never receive that notebook or House summaries.

House MC summaries run at meaningful actor-coordinate phase cadence. One exact-schema provider call returns nullable House-authored public copy and a nullable whole-snapshot notebook replacement. Accepted public bytes are shown unchanged; reducers, projections, results, replay, Recall Plans, and AI contestant prompts never inspect that prose for facts. The summary and matching notebook are checkpointed before viewer delivery. Simulation `houseSummaryCadence` instrumentation reports boundary outcomes, provider calls/usage, per-coordinate totals, pending-delta disposition, and call/token reconciliation. `--no-house-summaries` disables the whole cadence. See [House narrative evaluation](docs/local-model-evaluation.md#house-narrative-evaluation).

Format ballot visibility has three deliberately separate lanes. Sanitized operator transports (`filter_events` and `read_round_facts.format.acceptedBallots`) expose accepted voter-to-target mappings immediately after durable record. Participating-agent prompt context remains restricted to the knowledge allowed by the active format rules and must not ingest that operator ledger. The browser may buffer the same sanitized mappings until resolution, then present `ballotPresentation.rollCall` through Tally → Roll Call choreography; this is presentation pacing, not a second authority or confidentiality boundary.

Agent prompts are compiled from a server-owned **Recall Plan** (protected Board Contract + structured `PlayerBeliefLedger` + `sceneTacticalNotes` + completed-round digests + historical authorized typed huddle fact atoms and recent attended huddle dialogue; hot active-room speech; hybrid BM25 + Gemini `halfvec(256)` cosine + RRF historical public/actor-owned Mingle/attended huddle dialogue only for `strategic_decision`). Ordinary speech has no historical archive lane. A protected overflow retains a bounded 1,200-character strategic archive reserve without truncating protected truth. Ranking rejects candidates with zero lexical overlap and no semantic vector admission (`>= 0.22`), then applies bounded preference for the current round and living speakers prioritized by board roles or `primary_target` / `trusted_ally` belief stances. Historical Mingle eligibility is fail-closed on modern `speakerPlayerId`/`audiencePlayerIds` (legacy display-name-only rows do not upgrade into private recall). Official huddle outcomes authorize via immutable `participantPlayerIds` (recoverable on hydrate only from matching completed-session speakers); payload-v1 summary prose is discarded as factual continuity and projects `facts: []`. The ≥50% late-game input-context reduction gate, including relevant-history survival under protected overflow, is proven offline by `packages/engine/src/__tests__/context-recall-evaluation.test.ts` and `packages/engine/src/__tests__/context-recall-plan.test.ts` against a frozen corpus — no paid LLM simulation is required. Responses calls use a stable hashed game-and-actor cache key; GPT-5.6+ uses the current 30-minute cache policy and older models keep their provider default. Provider cache rates are optimization telemetry, not recall proof. See `docs/reasoning-transcript-observability.md` § Selective Context Recall and `CONCEPTS.md` (Recall Plan).

For local MCP queries across past and current simulations, run `cd packages/engine && bun run mcp:game -- docs/simulations`. The MCP is read-only, scans the corpus on demand, and requires `sessionId + gameNumber` for game-specific projection/timeline queries. Tool results include MCP `resourceUri` values for full artifacts; use `resources/read` with those URIs for events, turns, progress, transcript, or game JSON instead of treating `sourcePath` as repo-root-relative. Use `search_logs` over `sources: ["turns"]` for `mingle-room-assignment`, `mingle-turn`, `alliance-proposer-selection`, alliance records, `format-pick`, `format-ballot`, `bounce-pointer`, `format-tiebreak`, `decisionSource`, `fallbackReason`, `cognitionCandidate`, `cognitionResult`, `toolExchangeHistory`, or movement receipts. Search `mingle-intent`, legacy `strategyCandidate` / `strategyDelta`, `candidate-selection`, `power-action`, and `shieldPullUp` only for isolated, legacy, or classic batches. Use canonical events rather than reasoning prose for accepted game facts.

For OAuth-gated local simulation MCP validation, first give the signed-in wallet the `mcp` role and set the same high-entropy `INFLUENCE_MCP_INTROSPECTION_SECRET` for the API and local bridge. With the API on `http://127.0.0.1:3000` and web on `http://localhost:3001`, run `cd packages/engine && bun run mcp:game:login`, approve `scope=mcp` in the browser, then launch the bridge with `bun run mcp:game:oauth -- docs/simulations`. The helper saves the one-hour token to `~/.influence-game/mcp-token.json` with user-only file permissions; override with `INFLUENCE_MCP_TOKEN_FILE` for connected MCP clients. The bridge reads `INFLUENCE_MCP_TOKEN` first and then the saved token file. The token has no refresh token; rerun the helper and restart the MCP client/bridge after expiry. `scope=mcp` is global access to wired MCP surfaces. Do not describe it as per-user private-trace, per-agent, or per-game authorization.

The current Streamable HTTP MCP is documented in `docs/game-mcp-production-oauth.md`. `/mcp` is one eligibility-filtered, scope-enforced resource: `games:read` covers accessible game and public season reads plus owner match tools (`read_match_manifest`, `read_match_transcript`, `read_owned_match_cognition`, `read_owned_match_narrative`); `agents:read` covers owned-agent, owner season-analysis, and export reads; `agents:write` adds pre-match agent/queue mutations; `producer` adds global private traces, hidden competition diagnostics, and `read_producer_match_narrative`. Owner match tools stay on `games:read` only (no producer-role silent widen of private lanes), use owner-unified Mingle/huddle visibility for participating seats, and keep owned cognition/narrative on explicit `subject_owner` policy. Producer narrative is a separate tool under `producer` with full product dialogue + all seats’ thinking/strategy — never a silent widen of the owner tool. Eligible descriptors may be listed before the current token holds their scopes so a host can request incremental consent, but every invocation still requires the actual grant, active client envelope, current role, ownership, and domain authorization. Player-safe tools must not expose `mu`, `sigma`, opponent distributions, expected outcomes, revision magnitude, or recalibration evidence. Account free-track ELO remains player-level and separately labeled; Agent/Architect standings derive only from public competition receipts.

### Dual Crown rollout and operations

Season tables are additive and existing completed games remain career history only. Do not fabricate historical receipts or hidden rating history. Before creating the first season in each environment:

1. Stop API/game execution, apply migrations, and run `bun run dist/backfill-agent-revisions.js` in the deployed API container with that environment's `DATABASE_URL` (use `bun run packages/api/src/scripts/backfill-agent-revisions.ts` from a source checkout).
2. Create a season through the `manage_seasons` admin surface. Creation makes it active immediately.
3. Use producer diagnostics to inspect assigned games, unsettled owned seats, pregame rating snapshots, rating events, revision evidence, and scoring evidence when needed.
4. Closing stops new admission but already-assigned games keep their season. Finalization fails while assigned games are non-terminal or owned seats lack receipts.

To stop new games from entering a season, close admission. Season scoring remains experimental and may change while Season 0 is running; producer evidence records what happened without turning the current scoring code into a player-facing promise.

For API-backed House games, start with `list_games` or `read_game({gameIdOrSlug, view:"replay"})`; known Unlisted slugs are readable on an authenticated spectator connection without ownership. `read_game_results` is the explicit shared ending read. Werewolf thinking requires a separate Omniscient read; Influence thinking preserves its existing public eligibility. See [House MCP contracts](docs/game-mcp-production-oauth.md#house-replay-contracts) for paging, schemas and examples. The local simulation-artifact MCP is a separate Influence development surface.

For completed Influence games that the subject may inspect, `read_game_brief` remains the specialized analytical read. Its v2 postgame payload starts with a deterministic `executiveSummary`, includes round `headline` values, rule-based `highlightedEliminations`, enriched `derivedVoteCohorts`, sparse `gameMomentum`, jury narrative/supporter splits, and player `overallGameShape`. These fields are deterministic projections over canonical events and completed result rows; do not backfill them from transcript prose, cognitive artifacts, private traces, or hidden reasoning. If the canonical facts are missing or ambiguous, return an empty list, `null`, low confidence, or diagnostics instead of inferring a story.

For API-backed durable runs, use `./scripts/run-trace-mcp-local.sh` from a trusted local environment. This local Trace MCP reads Postgres durable-run state and private trace manifests, then opens raw trace content only through the explicit `read_content` tool. The wrapper bootstraps local Postgres and local private content S3, sources `.env.private-trace.local`, runs API migrations, sends setup logs to stderr, and then starts the stdio MCP server. It relies on the same local DB/private-storage env as the API (`DATABASE_URL`, `LINODE_PRIVATE_CONTENT_ENDPOINT`, `LINODE_PRIVATE_CONTENT_ACCESS_KEY`, `LINODE_PRIVATE_CONTENT_SECRET_KEY`, `LINODE_PRIVATE_CONTENT_BUCKET`) and persists a dedicated `INFLUENCE_TRACE_MCP_CURSOR_SECRET` in the ignored local env file so an unexpired manifest cursor survives a server reconnect. The cursor secret is local tooling state, not a production JWT secret. The Trace MCP is deliberately not a production/admin MCP surface. Use `bun run trace:local:smoke` for a one-command local Postgres + private content S3 writer/read/search validation. Local Postgres runs in Docker; sandboxed agents usually need elevated sandbox access for DB-backed commands against `127.0.0.1:54320`. Keep browser login, releasable packaging, cross-run trace search, and web UI affordances out until those are designed as their own slice.

Accepted-action correlation is forward-only for API-backed runs. Direct model-authored alliance, vote/revote, format, Safety Bounce, Power, Council, endgame, and jury actions may carry the fresh receipt returned by that exact call; accepted writers do not use `getLastPrivateDecisionId()`. Speech, reflection, intent, pass, rejection, timeout, unavailable-method, House fallback, materially repaired, derived, and legacy records remain intentionally unlinked. The API stamps relational trace/cognition/prompt-reuse sidecars only after durable append assigns the final sequence, never rewrites raw trace objects, and never rolls back a valid game action because observability degraded.

For production-style diagnosis, use `inspect_durable_run` first, then `list_trace_manifests`, `read_producer_match_narrative`, and producer `filter_events` to reconcile the trusted sequence and minimal citation. Read bounded raw content last with `read_trace_content({ manifestId, gameId, maxBytes })`. Prompt-reuse totals and first-break math are unchanged: the watermark advances through linked accepted sequences, while `coverage: "partial"` remains honest when expected unlinked calls exist. Canonical events remain board authority; private traces explain decisions, owner citations are cognition-gated `{seq,type}`, and public/player/watch/transcript/results responses never expose decision IDs or source pointers. See `docs/reasoning-transcript-observability.md` for the full action inventory and linkage-count semantics.

Provider failures use a separate private evidence type. Admin and sysop can open **Provider failures** from the affected game in Admin history; the panel distinguishes recovered, terminal, degraded, and aggregate rate-limit states and lazy-loads exact sanitized non-429 evidence in bounded chunks. Producer MCP callers use `list_trace_manifests({ gameIdOrSlug, evidenceType: "provider_attempt_failure" })`, then `read_trace_content({ manifestId, gameId, evidenceType: "provider_attempt_failure", offsetBytes, maxBytes })`. Both reads require producer OAuth scope plus current producer role; raw responses are untrusted data, audited, no-store, and unavailable to public/player/owner-only surfaces. Provider Health is a separate Admin control: a successful **Test provider and resume** probe may close a current breaker; MCP exposes health read-only and has no mutation tool.

`InfluenceAgent` and the House build provider-neutral model invocations selected from the per-game model catalog. The retry/budget coordinator selects one sealed manifest entry, then that entry's native adapter compiles and dispatches the invocation. Hosted OpenAI models that support Responses always use the Responses API, including when Katana fallbacks are present; Katana uses its native `/v1/chat/completions` contract. Adding, removing, or reordering fallbacks cannot change another entry's endpoint, reasoning, structured-output format, token limit, service tier, or response decoding. Unsupported essential capabilities skip only the incompatible entry without downgrading the invocation. Hosted OpenAI uses `OPENAI_API_KEY`; local OpenAI-compatible servers use `INFLUENCE_LLM_BASE_URL` with LM Studio; Katana / IMGNAI uses `API_KAT_IMGNAI_KEY` plus `API_KAT_IMGNAI_SECRET` only when a game or simulator run explicitly selects a Katana catalog entry. Meta Muse uses `META_MUSE_API_KEY` only when a run explicitly selects a `meta-muse:` catalog entry; its adapter dispatches the Meta Responses endpoint with strict JSON Schema in `text.format`. The `muse-spark-1.3-contributor` entry is roughly 95% cheaper because Meta may train on its prompts and completions; that use is disclosed in the Privacy Policy, and sensitive or personal information must never be sent to it. API game start preflights the selected provider/model before claiming the durable run owner; set `INFLUENCE_LLM_PREFLIGHT=off` only for local OpenAI-compatible servers that can generate normally but do not implement model metadata retrieval. Hosted OpenAI agent prompts request Responses API reasoning summaries by default with `INFLUENCE_OPENAI_REASONING_SUMMARY=auto`; accepted values are `auto`, `concise`, `detailed`, and `off`, with `INFLUENCE_LLM_REASONING_SUMMARY` accepted as an alias. Local base URLs stay on Chat Completions compatibility paths and do not request hosted OpenAI reasoning summaries.

New games seal an ordered provider manifest. Each entry uses `catalogId` and `reasoningPolicy`; fallbacks require bounded `maxCallsPerGame`. GPT-6 Luna remains the primary baseline; the shared fallback is native `xai:grok-4.6` (24 calls). Mutable Katana Grok choices migrate at the same generation; frozen games keep their original routes. Native xAI entries remain evaluation candidates pending paid qualification. See [native xAI](docs/native-xai.md) and the dated historical Katana results in `docs/local-model-evaluation.md`.

Influence's `--chatty` output also retains `house-alliance-introductions`: one direct, journaled House author batch after alliance conversations and before the next decision. Check the accepted teaser against the forthcoming conversation and its pre-decision context. Playback moves the saved copy before its exact speech anchor; complete-phase live delivery holds it with the conversations. It is viewer-only, excluded from contestant prompts and owner transcript pages. Keep direct House calls and no `as any`; see [narration evaluation](docs/local-model-evaluation.md#house-narrative-evaluation).

Create an API-backed simulation with the same ordered fallback shape using data-only CLI arguments:

```bash
bun run simulate:api -- \
  --provider-entry openai:gpt-6-luna,reasoning=action-policy \
  --provider-entry xai:grok-4.5,reasoning=action-policy,max-calls=12 \
  --provider-entry katana:glm-5-2,reasoning=action-policy,max-calls=24
```

The manifest is frozen at creation and checkpoint recovery uses that exact order. A request-specific refusal may advance to the next entry; the next logical call begins at primary again unless its durable health state or remaining budget disallows it.

The operational outcomes are intentionally distinct:

- An `invalid_prompt` response keeps its exact sanitized request/response evidence, advances to the next permitted manifest entry for that call, and starts the following logical call at primary again.
- If every permitted entry is exhausted or disallowed, optional speech is omitted and required actions use the phase's deterministic legal fallback. The engine never emits synthetic `[No response]` dialogue.
- A systemic authentication/configuration failure, or a threshold of service/transport failures, opens durable provider health and pauses new Daily claims; running games continue through their permitted manifest or engine behavior. Rate limits do not open the V1 breaker.
- After correcting the provider, an admin or sysop uses **Test provider and resume**. One fenced live probe runs; success closes the current breaker revision and resumes eligible Daily admission, while failure leaves it open with new private evidence. Producer MCP can inspect this state but cannot mutate it.
- If the process crashes after a remote dispatch whose result was not durably accepted, recovery retries with a new attempt ordinal. This can repeat a billable inference; owner, budget, accepted-result, and canonical-event fences still allow only one gameplay effect. The system does not claim exactly-once remote inference.

All new game decisions use native JSON Schema responses: OpenAI/Muse Responses `text.format`, or Katana/local Chat Completions `response_format`. There are no single-function tool requests or tool-choice settings. The shared decoder first parses the entire answer, then may unwrap one complete JSON object or array from fences or surrounding text. The result must satisfy the exact schema and semantic validator inside the provider-attempt boundary. It never repairs syntax, selects among multiple containers, or searches inside a malformed container. Native reasoning is saved separately and never substitutes for a decision. Plain prose, broken or ambiguous wrapped JSON, schema wrapper objects, tool calls, and missing or extra fields remain typed failures; original raw responses stay unchanged in evidence. Bounded retries preserve every attempt, including feedback-informed shortening with the original rejected message and exact size limits. Structured decisions have an 8192-token completion floor; public-message calls retain their existing floor and retry policy. House allocation and scheduling validate coverage, budgets, partitions, identities, and session limits before acceptance. Only typed provider exhaustion reaches phase-owned repair; engine/schema defects propagate. LM Studio remains best-effort experimentation. Completed-game player/Studio compatibility is retained; deployment drains games, and in-progress upgrade continuity is outside this migration.

### Environment Strategy

Three Doppler configs exist under the `social-strategy-agent` project:

| Config | Purpose | Database | API Port | Web Port | Network |
|--------|---------|----------|----------|----------|---------|
| `dev` | Active development | PostgreSQL (`influence_dev` on port 54320) | 3000 | 3001 | localhost |
| `stg` | Staging QA, updates from `main` | PostgreSQL (`influence_dev` via staging config) | 4000 | 4001 | Tailnet only (100.100.251.4) |
| `prd` | Production, manual approval | PostgreSQL (dedicated instance) | TBD | TBD | Public |

**Agents use the `dev` config** for local hosted-provider development. Staging receives updates from `main`; production requires manual approval. Do not run experiments directly against staging unless the task explicitly asks for staging QA.

The root `simulate` script passes `--project social-strategy-agent --config dev` to Doppler so hosted-provider validation does not depend on a per-checkout Doppler setup file. Hosted-provider tests are excluded from every required test command; when a task explicitly requires paid validation, run `doppler run -- bun run test:live-provider` from a trusted environment. Run hosted simulator batches from the repo root with:

```bash
bun run simulate -- --games 2 --players 8 --personas Atlas,Vera,Finn,Mira,Rex,Lyra,Kael,Echo --model gpt-6-luna
```

Native Grok evaluation uses the localhost API. See [native xAI](docs/native-xai.md)
for the budget prerequisites; the obsolete file-only Katana smoke was removed.

Run the local browser stack with explicit Doppler dev config:

```bash
bun run s3:bootstrap
bun run dev:api
bun run dev:web
bun run dev:render-worker
```

Run those `dev:*` commands in separate terminals. They wrap Doppler's
`social-strategy-agent/dev` config themselves and share the local trailer token,
API origin, and filesystem upload directory. `dev:gateway` (also `dev:api`) is a non-claiming
gateway. `bun run dev:game-worker` directly starts a claiming worker on port
3002 against the same development database; use `PORT=3003` for another worker
on the same machine and stop workers with Ctrl-C. Per-game owner leases prevent
two workers from committing the same game. The render worker has no listening
port; it polls the API and is required for admin trailer jobs to advance beyond
`Queued`. Use the corresponding `*:service` scripts only when the shell or
container already supplies its environment.

The private trace env has to be loaded into the API process before a game starts. If the API was already running, restart it after sourcing `.env.private-trace.local`; the trace writer is best-effort and gameplay can complete without private trace manifests when these vars are missing.

The web command is Doppler-wrapped because runtime config such as Privy, admin address, API URL, and websocket URL may come from the shared dev config. The API URL uses `127.0.0.1` rather than `localhost` so Chrome does not resolve the API to IPv6 `[::1]` and accidentally hit another local dev server.

The local render worker also picks up Studio exports. In **Selected cut → Export**,
choose **Render video**; use **Production → Render jobs** to check it later and
download the verified output. No render container is needed. The worker finishes
one attempt before polling again and gives ready trailers priority. Set
`REMOTION_BROWSER_EXECUTABLE` to an installed Chromium/Chrome executable if it is
not already configured, for example on macOS:

```sh
REMOTION_BROWSER_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" bun run dev:render-worker
```

Native export discovery requires the development/local policy, a loopback API,
the existing local worker credential and the matching source digest. The API
derives local job capabilities from its development session secret; no extra
render secret or AWS credentials are needed. Only the exact execution capability
reaches the shared assigned worker. Queued work cannot silently move to changed
renderer source: order a new export after such an edit. Staging/production cannot
use this discovery endpoint and retain their existing target/image admission.

### Local Upload Storage

For storage shared across worktrees, use [persistent localhost MinIO](docs/deployment/persistent-local-storage.md). Once adopted, `bun run s3:bootstrap` checks/starts the recorded service and `dev:gateway` / `dev:game-worker` automatically load its private shared configuration. Existing local upload files are copied with verification and retained; a coordinated restart plus final delta import is required for already-running processes.


AWS migration preparation is opt-in and documented in [AWS object storage compatibility](docs/deployment/aws-object-storage-preparation.md). Leave the provider unset for current Linode/MinIO behavior; activation requires the complete data/reference and cutover gates in that guide. Existing local data is not implicitly copied to AWS.

Profile-picture uploads use Linode Object Storage when `LINODE_OBJ_ENDPOINT`, `LINODE_OBJ_ACCESS_KEY`, `LINODE_OBJ_SECRET_KEY`, and `LINODE_OBJ_BUCKET` are present. In local dev, if those vars are absent, the API automatically uses a filesystem-backed upload endpoint instead and writes files under `packages/api/.local-uploads/` by default. Local upload and read URLs are returned as absolute API-origin URLs so the browser does not resolve them against the separate web dev server origin.

Useful overrides:

```bash
INFLUENCE_STORAGE_BACKEND=local      # force local filesystem uploads
INFLUENCE_STORAGE_BACKEND=s3         # require Linode/S3 vars
INFLUENCE_STORAGE_BACKEND=disabled   # disable uploads
INFLUENCE_LOCAL_UPLOAD_DIR=/tmp/influence-uploads
```

Worktrees sharing the same development database must also share the directory
containing its existing local uploads. Set `INFLUENCE_LOCAL_UPLOAD_DIR` to that
directory for both API roles; changing worktrees does not copy those files.

### Local Private Content S3

Raw private decision traces do not use the filesystem upload fallback. Local validation needs an S3-compatible private content bucket so the same writer/read model path can exercise `PutObject`, `HeadObject`, and `GetObject`.

```bash
bun run s3:bootstrap
set -a
source .env.private-trace.local
set +a
```

Defaults:

```bash
LINODE_PRIVATE_CONTENT_ENDPOINT=http://127.0.0.1:19000
LINODE_PRIVATE_CONTENT_ACCESS_KEY=influence
LINODE_PRIVATE_CONTENT_SECRET_KEY=influence-private
LINODE_PRIVATE_CONTENT_BUCKET=influence-private-content-local
```

The script starts a Docker MinIO container, creates the private bucket, and writes `.env.private-trace.local`. Restarting Docker does not usually require updating that file if the same MinIO container, ports, bucket, and credentials are still present. If the container was recreated, credentials changed, or trace manifests are missing after a run, rerun `bun run s3:bootstrap`, restart the API with the env sourced, and run `bun run trace:local:smoke` to verify write/read/search through the real storage adapter. Keep `LINODE_PRIVATE_CONTENT_BUCKET` separate from `LINODE_OBJ_BUCKET`; the writer rejects the public/profile bucket for raw trace content. Staging/production must set `LINODE_PRIVATE_CONTENT_ENDPOINT`, `LINODE_PRIVATE_CONTENT_ACCESS_KEY`, `LINODE_PRIVATE_CONTENT_SECRET_KEY`, and `LINODE_PRIVATE_CONTENT_BUCKET`; the private content key should be scoped to that bucket rather than reusing the profile-picture upload key.

For Codex or another MCP client, configure the command as the wrapper script directly so setup output stays on stderr and the MCP JSON-RPC stream stays clean:

```json
{
  "command": "/Users/user/Development/influence-game/scripts/run-trace-mcp-local.sh"
}
```

### Staging Deployment

Staging deploys are automated via the CI/CD pipeline:

1. Push to `main` → CI passes (typecheck, lint, test)
2. Docker images built and pushed to GHCR (`ghcr.io/0xflicker/influence-{api,web,render-worker}`)
3. Cross-repo trigger fires `deploy-staging.yml` in the `linode-iac` repo
4. Docker Compose deploys to the staging host

To manually trigger a staging deploy, use the `deploy-staging` skill or trigger the `deploy-staging.yml` workflow in linode-iac.

House Highlights postgame media adds a third, single-concurrency service. The API owns jobs, leases, storage credentials, and publication state; the render worker owns Remotion/Chromium/ffmpeg work only. Build, local smoke, health, temp-space, object-delivery, admin backfill, and concrete Compose handoff instructions are in `docs/deployment/house-highlights-render-worker.md`. Do not place `LINODE_OBJ_*` credentials in the worker container.

**Board access URL:** `https://influence-staging.tail8a79ed.ts.net/`

### Port Allocation

| Service | Dev | Staging |
|---------|-----|---------|
| API (Hono) | 3000 | 4000 |
| Web (Next.js) | 3001 | 4001 |
| Render worker | No port | No port |

The API respects `PORT` and `HOST` env vars (set in Doppler per environment). In dev, `HOST` defaults to `0.0.0.0`. In staging, `HOST=100.100.251.4` restricts access to the tailnet.

### Database Strategy

**Current:** PostgreSQL 16 via Drizzle ORM + `postgres.js` driver. The database runs in a Docker container on port 54320; sandboxed agents usually need elevated sandbox access for DB-backed commands against `127.0.0.1:54320`.

**Dev database:** `influence_dev` on `127.0.0.1:54320`, owned by the `influence` user. Default connection string: `postgresql://influence:influence@127.0.0.1:54320/influence_dev`. Override with `DATABASE_URL` env var. If a sandboxed command reports `ECONNREFUSED`, rerun with elevated sandbox access before assuming the Docker database is down.

Set a persistent local `ACCOUNT_EMAIL_HMAC_KEY` before running migrations. Generate it once with `openssl rand -base64 32` and keep it in your local environment. For an existing plaintext-era database, stop all clients and follow the [email cutover runbook](docs/authentication/signup-admission.md#email-migration).

**Test database:** `influence_test` on the same instance, same credentials. Used by test suites to avoid polluting dev data.

**Staging database:** Uses the same PostgreSQL instance with staging-specific config via Doppler. Migrations run automatically during deployment.

**Watch-state summary backfill:** The `game_watch_state_summaries` migration runs during deploy, but existing-game summary population is an explicit one-off command. After an API image containing the bundled backfill script has deployed, run it from the target host so it uses that environment's Compose env file:

```bash
ssh root@influence-staging 'cd /opt/influence && docker compose run --rm --no-deps api bun run dist/backfill-game-watch-state-summaries.js'
ssh root@influence-prod 'cd /opt/influence && docker compose run --rm --no-deps api bun run dist/backfill-game-watch-state-summaries.js'
```

Use `--force` at the end of the same command only for a full repair refresh.

**Critical:** Use only the Influence database/schema for this app. If an old `paperclip` database exists on a shared local PostgreSQL instance, treat it as historical external data and do not create Influence tables there.

### Statefulness Risk

Current API games execute as atomic durable logical turns. The gateway is non-claiming: only a dedicated game worker may acquire or renew a per-game owner epoch and continue an unfinished `in_progress` game from its committed XState snapshot and typed cursor. Scratch canonical events, transcript rows, player continuity, House summary/notebook state, and viewer publications commit together; accepted provider values can replay without repeating an accepted game effect. Do not cancel, rewind, or force-expire a healthy active game for an ordinary gateway reload. A supported pre-logical-turn game is cut over once from its exact validated checkpoint without changing its canonical event log.

Checkpoint capsules and hydration passports remain forensic data for historical runs. They are not selected by current runtime startup. Historical gameplay without logical-turn authority and corrupt/contradictory durable rows are not automatically repaired. Multiple game workers are supported through per-game owner epochs; they may run distinct games concurrently but never share one game. Treat `docs/deployment/game-worker-operations.md` as the runtime operating contract.

## Pre-Commit Checklist

Before EVERY commit, agents MUST run:

```bash
bun install --frozen-lockfile  # Lockfile must be in sync with package.json
bun run typecheck              # Must pass
bun run lint                   # Must pass
bun run test                   # All unit/mock tests must pass (0 failures)
```

**Use `bun run test`, not `bun test`.** The raw `bun test` command picks up integration tests that require PostgreSQL and will fail without a database.

If any check fails, fix it before committing. No exceptions.

## Pre-Release Checklist

Before creating a version tag:

1. All pre-commit checks pass
2. Both required test lanes pass: `bun run test` and `bun run test:postgres`
3. All package.json `version` fields are synced to the new version
4. Commit message: `release: vX.Y.Z`
5. Annotated tag: `git tag -a vX.Y.Z -m "vX.Y.Z: <summary>"`
6. Push: `git push origin main --tags`
7. Deploy to staging: push triggers automated deploy via CI/CD pipeline
8. Record release notes in the relevant PR, issue, or release handoff; if the ship is player- or builder-visible, also add a public Updates post under `packages/web/content/updates/` (see Release Process step 7)

## Release Cadence

Releases are cut when a meaningful set of changes lands — not on a fixed schedule. The process:

```
Development → Tests Pass → Version Bump → Tag → Push → Deploy Staging → Board Tests
```

- **MINOR** releases (0.7.0): new features, mechanic changes, interface changes
- **PATCH** releases (0.6.1): bug fixes, personality tuning, config tweaks
- Board tests against staging on the tailnet. If issues are found, agents fix → new patch → redeploy.

### Editorial game assets

Use the existing local MinIO bootstrap and `LINODE_PRIVATE_CONTENT_*` settings for game image uploads. `bun run game-assets login --api http://127.0.0.1:3000 --web http://127.0.0.1:3001` requests scoped browser OAuth for a current producer/sysop. Asset `visibility` is `public`/`spoiler` presentation metadata; roles govern writes, and public-game reads work anonymously. Assets never use the filesystem upload fallback. The [game-assets guide](docs/game-assets.md) documents the CLI, metadata, receipts, explicit MinIO smoke, and results-only placement; the [operator review](docs/deployment/game-assets-operator-review.md) covers ephemeral/staging acceptance.

### Shared player thinking and entry modes

Werewolf replay links select an audience (`?audience=mystery` or `?audience=omniscient`); the player can also switch in place. Omniscient can toggle captured thinking without navigation. The House player settings beside fullscreen provide readable shortcuts and **Thinking first / Speech first** timing for both Influence and Werewolf. The overlay uses the shared director clock, exact speaker/contribution evidence, and no model calls. Uncaptured turns stay without a thought bubble; Mystery cannot load thinking. Strategy Lens remains available for reading eligible evidence.

### House integration verification

Game identity resolves through optional-auth `/api/game-entries/:idOrSlug` before dispatching. Use the existing client/server transports. Public games do not need login. New game modules reuse `components/games/`, `components/casting/` and `components/watch/`; see [third-game guidance](docs/solutions/architecture-patterns/house-game-entry-and-replay-moments.md).

Run the Werewolf Puppeteer suite and Influence Playwright suite sequentially; they share `.next/e2e`. Keep temporary DB cleanup in `finally`, passing the database URL, and never repair development migration history to make tests pass. [Implementation evidence](docs/reviews/2026-10-02-house-game-entry-implementation.md) records the exact checks.

### Game creation and playback pacing

Creation-time Speed-run/Live and phase timing presets have been removed. API simulations no longer accept `--viewer-mode` or `--timing-preset`; use `--max-rounds` for the Influence game-length limit. Werewolf retains its maximum-day limit. Playback speed, thinking visibility and thinking order belong to the existing House player settings. These preferences do not change model reasoning or execution speed.


### House game visibility

Influence and Werewolf share **Public** (listed; anyone can watch) and **Unlisted** (absent from public discovery; anyone with the link can watch). Public is the default. Both support anonymous casting/replay/media reads; joining and operator actions retain their existing permissions. All API simulation launchers (`simulate:api`, `simulate:werewolf:api`, and `simulate:models`) default to public. Unlisted creation requires the explicit `--visibility unlisted` CLI flag; `INFLUENCE_API_SIM_VISIBILITY` no longer overrides this default. Completion preserves the selection. Unlisted pages use `noindex`; links can still be forwarded.

Private game visibility has been removed. Hidden is a separate moderation control that blocks normal viewer routes and subsequent stream delivery. Audience/cursor/publication rules, raw evidence, owner learning and production permissions are unchanged. Retired or invalid stored visibility is rejected rather than silently made public. No operator database rows are automatically converted.

## Local full-replay video export

Use `bun run replay:export -- <slug> --output ./exports/game.mp4` to render a completed Influence or Werewolf game locally through the fullscreen content stages. See [local replay export](docs/local-replay-export.md) for audience rules, offline bundles, adjustable presentation timing, prerecorded speech, and verification boundaries. This does not invoke providers or publish media.

Werewolf v13 gives each wolf three nighttime turns total for target agreement and
next-day planning. Agreement locks the target while speech may continue; only two
consecutive passes after that lock can end talk early. Use the deterministic
`werewolf-v13.test.ts` engine/API/export regressions and the
[pack render proof](docs/presentation-parity.md#werewolf-v13-pack-strategy-proof).
Paid strategy evaluation stays opt-in through the localhost API simulator, retaining
game IDs and complete private evidence. Keep direct House calls and no `as any`.

## Retrospective contracts

The [RT-01 contract](docs/game-retrospective-contract.md), migration `0115_game_retrospective_inputs`, [RT-02 context compilers](docs/game-retrospective-context.md) and [RT-03 strict invocations](docs/game-retrospective-invocation.md) establish retrospective records, complete frozen context, speaker ordering and mandatory final-statement methods. [RT-04](docs/game-retrospective-runtime.md) connects Influence to durable initialization, one committed speech per turn and final completion. RT-05 connects Werewolf through its own validated post-outcome slots. MCP inspection/recovery, replay, Studio/export and local simulation artifacts also include the retrospective. Run the provider-free suite, PostgreSQL suite and `bun run check`; keep model/provider trials opt-in. Focused proof: `bun test packages/engine/src/__tests__/retrospective-context.test.ts packages/engine/src/__tests__/retrospective-invocation.test.ts`. Invocation tests mock native count/generation HTTP, preserve exact priors and verify replay without transport. Whole-roster initialization must use verified capacity for every sealed model. Use `setupTestDB()` for DB fixtures, preserve exact types without `as any`, and call House methods directly when adding future orchestration.

## Product analytics

The House uses PostHog for browser acquisition, agent creation and match-entry
funnels, and shared-player watch time. Paid-campaign attribution (validated
`utm_*`, click IDs, landing/onboarding variants, starter identities) is
retained first-party and on the account record; authoritative conversions are
server events in `campaign_conversion_events` across web, API and MCP. See
[the analytics event contract and release verification](docs/product-analytics.md).
Local and staging traffic do not enter the production project. Server
conversion delivery reads `POSTHOG_PROJECT_TOKEN` (server-side, distinct
from the public browser token); the prepared Meta adapter stays inactive
until `META_PIXEL_ID` and `META_CAPI_ACCESS_TOKEN` are configured.


Influence Lobby, Mingle and private alliance huddles now use bounded open conversations (320 UTF-8 bytes per speech, 400 per participant). Two ordinary room rounds have one simultaneous movement checkpoint. Passes stay in private evidence and are skipped by playback; spoken huddles use the normal Show thinking toggle. Full-game evaluation uses `bun run simulate:api -- --players 6 --games 1 --model-catalog meta-muse:muse-ember-1.1 --visibility unlisted` against localhost, with explicit spend authorization and the API-side evaluation ledger. See [local evaluation](docs/local-model-evaluation.md) and [observability](docs/reasoning-transcript-observability.md) for preserved provider evidence and participant-only recall. Keep direct House calls and exact types; no `as any`.

Agent submissions also enqueue private AI shadow screening. The game-worker uses OpenAI moderation and Luna without delaying publication or changing human decisions. Run `bun run --cwd packages/api backfill:agent-screenings --limit 100` to inspect a backfill page; add `--apply` to capture/enqueue it. See [the screening runbook](docs/agent-shadow-screening.md) for migration, pagination and evidence recovery.

## Character model routing

The shared resolver is `packages/engine/src/game-model-routing.ts`. New games store `config.modelRouting`; enrollment snapshots the requested preference and atomic start seals actor runtimes. Use the same API services from web and MCP. House text work must use its injected route and coordinator; never introduce direct House provider calls or `as any` casts.

Explicit preferences precede the entire contestant route, including the default model, with duplicates removed. `defaultModelMaxFallbackCalls` controls the default's shared fallback allowance (24 by default); primary calls and House allowances remain separate. Retryable `Retry-After` responses trigger immediate failover and durable model-scoped cooldowns. Migration `0130_provider_route_cooldowns` adds the health reason/event values. Apply normal migrations before running the updated API; never rewrite a stopped game's sealed routes or context hashes to adopt these defaults.

Use `bun run simulate:models ... --preview` for an offline assignment check and `--report <game-id>` to save the admin routing report from the localhost API. Actual simulation dispatch remains opt-in and paid. See [model routing](docs/model-routing.md), [evaluation examples](docs/local-model-evaluation.md), and the [cutover mapping](docs/deployment/game-model-routing-cutover.md). Required checks remain `bun run test`, `bun run test:postgres`, and `bun run check`.

Claude selections for new games use native Haiku, Sonnet or Opus 5.5, Fable 5.1 or Fable 5.2.
Migration `0140_native_claude_selections` upgrades mutable preferences and waiting
games; frozen games and private provider evidence retain their original routes.
See [native Anthropic](docs/native-anthropic.md) for cutover details.


### Provider availability recovery

Use `bun run simulate:api -- --help` for the localhost API evaluation options; keep the API game ID and inspect private attempt evidence alongside `--chatty` output. Hosted OpenAI Flex capacity fails over to explicit standard (`default`) on the same model; standard can cost more. If all permitted routes are unavailable, the API delays the same turn and eventually suspends instead of inventing decisions. Deterministic coverage uses `bun run test`, `bun run test:postgres`, and `bun run check`; these do not authorize paid probes. Preserve all sanitized attempts, requested/actual tier, usage and native reasoning. No `as any` or direct House calls. See [model routing](docs/model-routing.md).

Safety Bounce viewer regression checks: run `bun test ./packages/web/src/__tests__/safety-bounce-presentation.test.ts`, then `bun run test:e2e:format-viewer`. Catalog additions require a shared fixture and explicit canonical/viewer event ownership. Verify actual speech text, thinking-before-speech and target-after-speech, not just a nonempty renderer. Preserve old game fixtures. Use Bun, no `as any`, and direct House calls.

### Provider images and timeouts

API generation uses a 300-second default (`INFLUENCE_LLM_REQUEST_TIMEOUT_MS`, capped at 300000). Gameplay image requests use expiring signed URLs from the private bucket; contexts and evidence use stable content-hash references. Local paid API evaluation requires HTTPS object storage reachable by the provider. Image upload/integrity failures stop dispatch; do not substitute public assets or drop evidence. Inspect timeout source and transport timings in private attempt evidence. Historical evidence is unchanged. Preserve direct House calls and typed contracts without `as any`.
