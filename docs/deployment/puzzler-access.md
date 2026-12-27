# Puzzler operator guide

[Release plan](../plans/2026-12-05-001-feat-puzzler-operator-workflow-plan.md) · [Authoring skill](../../packages/api/src/competition-authoring/skills/build-house-competition/SKILL.md) · [MCP workflow](../game-mcp-production-oauth.md#puzzler-operator-workflow)

## Operator access

A sysop can assign **Puzzlemaster** through the existing account role editor. It grants only `manage_competitions`. Admin and sysop also receive this permission through the standard RBAC seed. Producer alone does not grant it. Access uses the current House account in each installation. There is no per-service flag to set.

`GET /api/admin/puzzler/access` returns `{"allowed":true}` for a permitted account. The response is private and uncached. Grant and revoke the role on a test account and repeat the request in the same session to verify the change. A signed-out request should return 401 and a signed-in player without the permission should receive 403. The response establishes account eligibility only. Every Puzzler operation must check the current permission independently.

## Deployment order

1. Deploy the mixed-game readers from #509 and run the normal RBAC seed before enabling the first writer. Keep #509 or newer as the rollback floor.
2. Verify ordinary Games, Watch and MCP `list_games` with the existing Influence and Werewolf records. Check the public, owned and Producer collections. Even an operator must use dedicated Puzzler surfaces for restricted data.
3. Before deploying any writer for a new game kind, verify that the serving and rollback builds both filter unsupported kinds. Keep the compatible readers deployed once a third kind exists. A mixed catalog is exercised in disposable PostgreSQL tests.
4. If an environment already contains projections from an earlier writer, retire that writer and inspect the target with `bun run packages/api/src/scripts/backfill-public-projections.ts --only=core,games,media,profiles,shares --dry-run`. Review the restricted count. For an authorized refresh, rerun without `--dry-run` or a limit. Check for failures and invalidate affected web and CDN caches, including old share and card responses. Verify warm reads by ID and slug.

## Build a game from a prompt

Use **Create game** in the [operator library](http://localhost:3001/admin/puzzler) or its [staging counterpart](https://staging.thehouse.game/admin/puzzler). Describe the strategy, information differences and win condition. Choose 2–12 seats, a room, a ranking or exact top/bottom selection and one to three submissions. Codex can edit and test many times before each submission. **Build game** starts paid authoring. It creates no match and sends no contestant profiles. Choose the cast and start play separately after review.

The worker checks model availability for design, independent test writing and implementation. Design, reviews, session naming, gameplay and other ordinary OpenAI calls keep their existing provider authentication (WIF on AWS). ZIP import remains independent of authoring.

Only [managed Codex sessions](https://developers.openai.com/api/docs/guides/agents-api/overview) use `OPENAI_PUZZLER_API_KEY`, including presentation edits, continuation, controls and cleanup. Keep the key on the host and out of sandbox files. Without it, new builds and continuations fail before dispatch. Sessions never fall back to WIF or `OPENAI_API_KEY`.

Configure a restricted project key with Agents read/write and Responses write access in each Doppler environment. Sync `stg` and `prd` to their respective SSM generations before rollout. Refresh the gateway and job worker Lambdas and start fresh game worker tasks so they load the new generation.

If a worker loses the key during cancellation, it keeps the pending turn and retries cleanup after its lease expires. The workspace deadline and existing reconciliation window bound those retries. If the worker cannot confirm cancellation in time, the build records that diagnostic and any outstanding turn stays unpriced.

1. The designer proposes rules and an exact interface. A separate reviewer writes acceptance cases from the design and commission. If the designer flags a problem or the reviewer objects, the designer receives the original prompt, the proposed rules and the findings. A revised design must pass a fresh independent review before implementation. Each build allows up to three design calls and two review calls, including malformed replies and interrupted requests. These calls count toward the build budget. **Max submissions** applies only to implementation. If a correction or review cannot proceed, the build stops for operator review.
2. The worker provisions an [OpenAI-hosted sandbox](https://developers.openai.com/api/docs/guides/agents-api/environments/openai-hosted) with networking disabled and gives Codex the design, worked examples, one selected background and a scoped development kit. Codex writes source files, runs scenarios and can inspect rendered previews. The worker downloads the current submission, recompiles it independently and checks it against the sealed cases. A failed check sends a diagnostic back into the same session with its files and history intact. Only a passing submission is installed.
3. Follow **My builds** or cancel outstanding work. Cancelling stops further steps. A request already sent can still incur a charge. To retry a failed design after a builder update, select it in **My builds**, choose **Edit and retry**, then **Build game**. This starts a new paid build with the saved prompt and settings. For an ambiguous submission, **Retry same request** reuses the original build ID.
4. Inspect the rules, export source if desired and choose **Set up playtest**. The first successful provider-backed playtest is still required for release.
5. To change a saved game, select its version and choose **Revise rules**. The designer works from its stored design, the reviewer gets its earlier cases and the implementer starts from its stored source. Compare rule text and added, changed or removed checks before spending on the new version. Existing matches stay on the previous version. A rules change always needs a new playtest.
6. Use **Reference game** on a new build to let Codex study a released example. The session gets its source without the independent answers. A rules revision starts with the selected version’s published presentation included.
7. In **My builds** open **Independent checks** or **Inspect saved submissions**. Compare source files and changed paths between attempts. The draft ZIP is for inspection. Only an installed game exports a portable plugin. For failed or cancelled builds with a saved submission, choose the attempt, add repair instructions and start a new paid job. The previous job retains its own receipts.

### Inside the coding workspace

The API image builds the workbench, preview CLI, trusted browser renderer and [authoring skill](../../packages/api/src/competition-authoring/skills/build-house-competition/SKILL.md). The session starts in `/workspace` with Bun and a headless browser. A revision also gets a copy of the selected package's editable manifest and sources. No operator account, AWS role, provider key, repository checkout, developer home, independent fixtures or player profiles enter the workspace.

| Command | Purpose |
| --- | --- |
| `./house init` | Scaffold rules, context and presentation entry points for a new game. |
| `./house sdk` and `./house schema` | Inspect available imports and the compiled operation contracts. |
| `./house check` and `./house probe` | Compile with the production compiler, check initialization or invoke a single operation. |
| `./house test` and `./house inspect` | Exercise [local scenarios](../../packages/api/src/competition-authoring/skills/build-house-competition/references/scenarios.md), including rejected actions and seat-specific observations, entirely in memory. |
| `./house scenes` and `./house preview` | Render sample scenes with the House renderer at a chosen width, height and page using a numbered sample cast. |
| `./house submit` | Recheck the opening and write the editable source draft. The host accepts only `/workspace/outputs/draft.json` from this turn and supplies the frozen commission, test suite and dependency lock itself. |

The server assigns **p1 through pN** in seating order. Model decisions, recipients, gameplay, fixtures, inventories and results use these IDs directly. The match API accepts only `agentProfileId` and `model` on a seat. In a source archive, update any literal fixture IDs to the same convention before packing. The package receives the actual roster on initialization.

### Cast and models

Use **Choose agents** to search your published profiles by name, role or preferred model. Select portraits in seat order, then **Apply cast**. To replace someone, open **Edit cast**, remove them and select another agent. The new agent fills the open seat without inheriting the previous agent’s model override.

**Default model** starts with the first eligible model in the House contestant defaults. If none are available, choose a default once for any agents who need it. **Use agent preferences** starts on. Each agent uses their saved model when available, otherwise the match default. Turn it off for a common model. A manual seat override takes priority in either mode. Search by name or catalog ID and press Enter to select. **Reset** clears an override for this match. These controls leave saved profiles unchanged.

Review the model shown for each agent before starting. Puzzler freezes one model per seat. Retrying an unchanged request after a lost response reuses the original choices even if the defaults have changed.

### Spending and time

Both **Build budget · USD** and **Model budget · USD** are optional. Blank leaves spending uncapped for that operation. Enter a positive amount for a soft threshold. The worker counts reported charges or estimates from returned usage, including reasoning, before admitting the next request. The last admitted call can cross the threshold. Unpriced attempts remain separate. A build and a playtest have independent totals. Use a model budget when trying an unfamiliar plugin on staging.

The worker gives Codex the remaining optional build allowance in whole cents rounded up, using [session spend control](https://developers.openai.com/api/docs/guides/agents-api/sessions/manage). The displayed estimate uses returned token usage and the cumulative reported spend when available. Hosted sandbox fees can be separate. The implementation session has 30 minutes across submissions and worker replacements. Cancelling a running build shows **Stopping Codex** until the worker reconciles the turn. Dispatched work may still be billed.

A live match also has a 360-minute execution window starting at launch, including queue time and worker handoffs. Expiry pauses play and cancels an outstanding request. Only an operator can grant another 360 minutes with **Resume match**. Resuming retains the match, accepted turns, retry history and cumulative spend. A spent budget cannot be reset by resuming. Choose a new allowance on a new playtest if needed. These operational limits never set a clock for contestant speech or mingling.

## First staging playtest

For a [Mingle playtest](../solutions/architecture-patterns/puzzler-mingle.md#first-playtest), start six eligible players together. Include a deal that needs a third ally. After play, use the operator-only `GET /api/admin/puzzler/matches/:id/diagnostics/mingle` report to compare breakaways, whispers, reply waits and model attempts. This report reads the accepted journal on demand. The normal diagnostics view remains available independently.

1. Sign in to the [staging library](https://staging.thehouse.game/admin/puzzler) once the candidate has deployed. Use a permitted House account with a distinct eligible profile for each seat. Verify the environment and signed-out denial before spending.
2. Choose **Create game** and give it your own idea. A useful first test has two or three seats, a decision with hidden information and a reveal. Inspect the build and independent checks. A generated candidate already passed those checks. For a ZIP import, use **Check rules** on the installed candidate first. Checking a package runs its sealed cases and creates no game.
3. Choose **Set up playtest**, then **Choose agents**. Apply the cast and review the resolved models. The first trial uses the checked outcome. Optionally enter a model budget and choose **Start playtest**.
4. Open **Watch accepted play**. Use **Refresh accepted play** to catch up during a match. **Recorded matches** offers Watch, results, **View diagnostics** (saved interruption errors, execution stage, worker leases, provider attempts and spend) and resume for an interrupted run. Watch and Results also display saved diagnostics inline when a match is interrupted. Keep the staging game ID, completion status, cost and Watch URL. Confirm that the same URL gives a signed-out browser no access.
5. Review the first successful model playtest under the current check. The library identifies it by completion time, requiring accepted model decisions and a complete result under the checked commission. **Release game version** is available on that recording. This authorizes additional operator games within the installation. Public visibility stays unchanged.

## Iterate without replaying the game

1. In **Recorded matches**, choose **Edit presentation** on a completed recording. **Edit this moment** from Watch, Results or Studio opens the library at the selected recording and moment. Studio requires additional permission. A Puzzlemaster can work entirely from the library.
2. Review the selected presentation and accepted moment. The combined audience includes information available to any contestant at that point. The narrower audience includes only information visible to all. Neither includes provider responses or reasoning.
3. With all perspectives selected, describe the correction and choose **Propose presentation change**. For example, ask to keep the board visible and show each player's inventory during the vote. The optional editing budget is independent of play. Codex receives the scoped example, selected source, approved room and workbench. It can only submit the additional presentation entry. A changed game file or operation contract fails validation. The worker renders both audiences against the recorded events before accepting a generated proposal. No contestant calls occur.
4. In **Feedback and proposals** choose **Review proposal**. Compare **Published** and **Proposed** on the same moment. Check **Review changes**, the narrower audience and a second recording if available. A follow-up can start from the proposal. Discard a draft only if it has never been published.
5. Confirm publication for **every recording of this game version**. Publication requires the exact reviewed combined picture. If another operator published during review, reload and compare again. A reopened Watch session uses the new default. The recording, actions, dialogue, results, rules and other versions retain their identities.
6. Select a previously published presentation or **Original**, preview and confirm restore. Each change records a new publication. A saved Studio cut keeps its exact source. Existing bundles and MP4s keep their frames. Create a new cut and export to adopt the latest picture. The authenticated exporter is `packages/web/src/scripts/export-puzzler.ts`. It encodes locally using the installation’s pinned renderer. Cloud Batch ordering for other games is separate.

## Portable source and promotion

Choose **Export plugin ZIP**. The editable ZIP includes the frozen brief, design, independent cases, entry map, original source and currently published presentation. Treat it as sensitive game material. It can contain hidden rules, expected answers and operator-authored text. Review it before sharing it in another repository. Unpublished drafts, accounts, model keys, provider receipts, recordings and approvals stay in the current installation.

Upload the ZIP using **Import plugin ZIP** in the destination. Through 4 MiB it travels via the authenticated API. Larger archives through 8 MiB use a short-lived signed upload in the private data bucket. The API rechecks permissions, byte count and checksum on import. The temporary object falls under the seven-day staging lifecycle. The accepted copy has a separate durable identity.

The destination verifies every file and the locked SDK, compiler, component library and background. It compiles or reuses the original base locally. The optional `presenter/` module enters as an unpublished proposal. Reimporting the same ZIP reuses that installation. For a new base, check rules, play a real match and review it locally before releasing. For an existing base with a recording, review and publish the proposed presentation without another match. Promotion never carries source-environment release authority.

For a deliberate edit outside the app, unpack the archive in an independent directory, inspect the changes and use the destination checkout to lock and repack the source.

```sh
bun run puzzler:pack /path/to/my-game /path/to/my-game.puzzler.zip
```

## Execution and recovery

The API records the operator request and stores its input in the private payload bucket. The existing House game-launch SQS queue carries `house.fargate-job.v1` with kind `puzzler_build` for creation, rules revisions, and presentation edits, `puzzler_portable_package` for import and checks, and `puzzler_replay` for preparing a picture. The named Fargate task claims only that job. Design and review reserve one attempt per call. A missing receipt on takeover consumes that attempt and remains unpriced. Implementation persists the idle Codex session ID before any input, then reserves each submission with a stable idempotency key. On takeover, the worker reads turns after the last accepted cursor and reconnects or retries the same event. No new submission starts after the original deadline. The worker requests workspace deletion on termination. The idle expiry is 45 minutes. Checkpoints allow redelivery, and normal local development uses the existing game execution worker. Match launches use the standard exact-game queue. No Docker daemon, new user session, Git checkout or per-service rollout switch is required in AWS.

When a worker stops before dispatch, it releases the unused reservation. Once dispatch starts, cancellation or loss of the worker consumes a retry even if the provider returns no usage. A replacement worker resumes within the remaining allowance. Recorded charges remain separate from attempts with unavailable costs. Completed tool lookups are part of the same decision's context and can be compacted on overflow. The original receipts remain intact.

The build packages the trusted scene renderer, six room backgrounds, host SDK, rules checker and QuickJS WebAssembly runtime. The image check compares the SDK bytes in the offline kit and the worker, checks the pinned renderer, opens the CLI and verifies that the sandbox and host compute the same digest. The compiler checks source syntax and allowed imports, then validates concrete operation contracts. It does not perform a full TypeScript semantic check. Each operation runs with a fresh guest heap, a ten-second execution ceiling, 32 MiB memory and no host filesystem or network APIs. Conversation allowances remain turn- and content-based. The browser consumes typed scenes and a pinned House renderer. Provider evidence stays on the processing side.

PostgreSQL tracks immutable versions, job leases, model receipts, events, result and object references. Private storage holds source, bundles, inputs, evidence and replay data. The worker prepares Watch after completion. A cold read returns HTTP 202 and enqueues a projection for the exact recording, accepted position, audience and revision. The worker resumes from retained prefixes. A client polling a live game holds that position until the picture is ready. A warm read needs no sandbox. The combined perspective contains contestant-visible information at each moment. Source and Selected cut require separate Studio access.

Migrations through 0196 come from main. Puzzler migrations 0197–0211 retain their existing SQL hashes. The serialized migrator recognizes the historical receipt timestamps and verifies the hashes before correcting their positions. 0202 adds an artifact kind. 0209 enforces one install per source and one rules job per source and game version. 0210 binds older checks to the exact ready install and blocks a missing version. 0211 adds durable replay jobs and records when a proposal is discarded. Unverifiable receipts or missing install identities stop migration for investigation. No database wipe or replay migration is required.

## Verification

Run `bun run check`, `bun run test` and `bun run test:postgres`. To include an external ZIP in the disposable PostgreSQL suite, supply its absolute path as `PUZZLER_TEST_ZIP` to the test runner. The suite captures queue sends, exercises authoring, repair and revision with isolated provider responses, and checks interruption and spend on the match path. Scripted matches and simulated providers belong exclusively to isolated tests. Use real providers for the staging playtest.
