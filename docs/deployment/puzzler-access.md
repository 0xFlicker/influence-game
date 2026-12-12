# Puzzler operator access and mixed game discovery

A sysop can assign **Puzzlemaster** through the existing account role editor. It grants only `manage_competitions`. Admin and sysop also receive this permission through the standard RBAC seed. Producer alone does not grant it. Access uses the current House account in each installation. There is no per-service flag to set.

`GET /api/admin/puzzler/access` returns `{"allowed":true}` for a permitted account. The response is private and uncached. Grant and revoke the role on a test account and repeat the request in the same session to verify the change. A signed-out request should return 401 and a signed-in player without the permission should receive 403. The response establishes account eligibility only. Every Puzzler operation must check the current permission independently.

## Deployment order

1. Deploy the mixed-game readers from #509 and run the normal RBAC seed before enabling the first writer. Keep #509 or newer as the rollback floor.
2. Verify ordinary Games, Watch and MCP `list_games` with the existing Influence and Werewolf records. Check the public, owned and Producer collections. Even an operator must use dedicated Puzzler surfaces for restricted data.
3. Before deploying any writer for a new game kind, verify that the serving and rollback builds both filter unsupported kinds. Keep the compatible readers deployed once a third kind exists. A mixed catalog is exercised in disposable PostgreSQL tests.
4. If an environment already contains projections from an earlier writer, retire that writer and inspect the target with `bun run packages/api/src/scripts/backfill-public-projections.ts --only=core,games,media,profiles,shares --dry-run`. Review the restricted count. For an authorized refresh, rerun without `--dry-run` or a limit. Check for failures and invalidate affected web and CDN caches, including old share and card responses. Verify warm reads by ID and slug.

## Build a game from a prompt

Use **Create game** in the [operator library](http://localhost:3001/admin/puzzler) or its [staging counterpart](https://staging.thehouse.game/admin/puzzler). Describe the strategy, information differences and win condition. Choose 2–12 seats, a room, a ranking or exact top/bottom selection and one to three submissions. Codex can edit and test many times before each submission. **Build game** starts paid authoring. It creates no match and sends no contestant profiles. Choose the cast and start play separately after review.

The worker uses GPT-6.1 Terra at medium reasoning effort for design, independent test writing and implementation. All three stages respect the model lifecycle. The OpenAI project used by the game worker needs access to Responses and [managed Codex sessions](https://developers.openai.com/api/docs/guides/agents-api/overview). Use the existing provider credential. ZIP import remains independent of authoring.

1. The designer proposes rules and an exact interface. A separate Responses call writes acceptance cases from the design and commission. Design and review each allow two attempts, including malformed replies and interrupted calls. A review objection stops the build before implementation.
2. The worker provisions an [OpenAI-hosted sandbox](https://developers.openai.com/api/docs/guides/agents-api/environments/openai-hosted) with networking disabled and gives Codex the design, worked examples, one selected background and a scoped development kit. Codex writes source files, runs scenarios and can inspect rendered previews. The worker downloads the current submission, recompiles it independently and checks it against the sealed cases. A failed check sends a diagnostic back into the same session with its files and history intact. Only a passing submission is installed.
3. Follow **My builds** or cancel outstanding work. Cancelling stops further steps. A request already sent can still incur a charge. **Edit and retry** starts a separate build. For an ambiguous submission, **Retry same request** reuses the original build ID.
4. Inspect the rules, export source if desired and choose **Set up playtest**. The first successful provider-backed playtest is still required for release.
5. To change a saved game, select its version and choose **Revise rules**. The designer works from its stored design, the reviewer gets its earlier cases and the implementer starts from its stored source. Compare rule text and added, changed or removed checks before spending on the new version. Existing matches stay on the previous version. Presentation-only publishing is separate future work.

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

The server assigns **p1 through pN** in seating order. Model decisions, recipients, gameplay, fixtures, inventories and results use these IDs directly. Select agent profiles and models in order. The match API accepts only `agentProfileId` and `model` on a seat. In a source archive, update any literal fixture IDs to the same convention before packing. The package receives the actual roster on initialization.

### Spending and time

Both **Build budget · USD** and **Model budget · USD** are optional. Blank leaves spending uncapped for that operation. Enter a positive amount for a soft threshold. The worker counts reported charges or estimates from returned usage, including reasoning, before admitting the next request. The last admitted call can cross the threshold. Unpriced attempts remain separate. A build and a playtest have independent totals. Use a model budget when trying an unfamiliar plugin on staging.

The worker gives Codex the remaining optional build allowance in whole cents rounded up, using [session spend control](https://developers.openai.com/api/docs/guides/agents-api/sessions/manage). The displayed estimate uses returned token usage and the cumulative reported spend when available. Hosted sandbox fees can be separate. The implementation session has 30 minutes across submissions and worker replacements. Cancelling a running build shows **Stopping Codex** until the worker reconciles the turn. Dispatched work may still be billed.

A live match also has a 60-minute execution window starting at launch, including queue time and worker handoffs. Expiry pauses play and cancels an outstanding request. Only an operator can grant another hour with **Resume match**. Resuming retains the match, accepted turns, retry history and cumulative spend. A spent budget cannot be reset by resuming. Choose a new allowance on a new playtest if needed. These operational limits never set a clock for contestant speech or mingling.

## First staging playtest

1. Sign in to [Puzzler on staging](https://staging.thehouse.game/admin/puzzler) with a permitted House account. Check the active environment before spending. Night Ferry needs three distinct eligible agents from that account. Publish them on staging first if needed.
2. Choose **Import plugin ZIP** and open the locked archive. The library tracks the named installation job and selects the candidate when it is ready. Uploading the same source again reuses that installation. Keep the archive outside this repository.
3. Choose **Check rules**. The worker runs the package's frozen examples against its operations and checks replay, scoring and observations. This creates no game and calls no model. The first playtest uses the checked outcome.
4. Pick one agent and one configured model per seat. Models can repeat. Optionally enter a model budget and choose **Start playtest**.
5. Open **Watch accepted play**. Use **Refresh accepted play** during the match to load new moments. You can return through **Recorded matches** to watch, inspect results or resume an interrupted run with its original allowance. Record the staging game ID, completion status, cost and Watch URL. Check the opening conversation, cargo commitments, landing reveal and final ranking. Confirm that the same URL gives a signed-out browser no access.
6. Review the first successful playtest under the current rules check. **Release game version** appears on that recording only. The library uses completion time to choose the first game with accepted model decisions and a complete result for the checked outcome. Release makes the version available for additional operator games in the current environment. Releasing grants no public access. Removing a permission blocks subsequent operator requests and leaves accepted work recoverable.

### Portable source and promotion

Use **Export plugin ZIP** to download the original editable archive. An operator can unpack it for review in a separate Git repository. The source folder contains three entry points for rules, context and presentation, with additional modules under `source/`. The brief, design, catalog, independent fixtures and entry map live at the archive root. After editing, use the destination checkout to create a new lock and ZIP.

```sh
bun run puzzler:pack /path/to/night-ferry /path/to/night-ferry.puzzler.zip
```

The lock binds the file inventory, SDK, compiler, component library and approved background. Import the ZIP through the target library and repeat the checks and a real playtest there. Install, release and game IDs are local to each environment. The ZIP carries no agent identities, API keys, recordings, approvals or provider evidence from the installation. Production promotion is a separate operator action.

### Execution and recovery

The API records the operator request and stores its input in the private payload bucket. The existing House game-launch SQS queue carries `house.fargate-job.v1` with kind `puzzler_build` for creation or revision, or `puzzler_portable_package` for import and checks. The named Fargate task claims only that job. Design and review reserve one attempt per call. A missing receipt on takeover consumes that attempt and remains unpriced. Implementation persists the idle Codex session ID before any input, then reserves each submission with a stable idempotency key. On takeover, the worker reads turns after the last accepted cursor and reconnects or retries the same event. No new submission starts after the original deadline. The worker requests workspace deletion on termination. The idle expiry is 45 minutes. Checkpoints allow redelivery, and normal local development uses the existing game execution worker. Match launches use the standard exact-game queue. No Docker daemon, new user session, Git checkout or per-service rollout switch is required in AWS.

When a worker stops before dispatch, it releases the unused reservation. Once dispatch starts, cancellation or loss of the worker consumes a retry even if the provider returns no usage. A replacement worker resumes within the remaining allowance. Recorded charges remain separate from attempts with unavailable costs. Completed tool lookups are part of the same decision's context and can be compacted on overflow. The original receipts remain intact.

The build packages the trusted scene renderer, six room backgrounds, host SDK, rules checker and QuickJS WebAssembly runtime. The compiler checks source syntax and allowed imports, then validates concrete operation contracts. It does not perform a full TypeScript semantic check. Each operation runs with a fresh guest heap, a two-second execution ceiling, 32 MiB memory and no host filesystem or network APIs. Conversation allowances remain turn- and content-based. The browser consumes typed scenes and a pinned House renderer. Provider evidence stays on the processing side.

PostgreSQL tracks immutable versions, job leases, model receipts, events, result and object references. Private storage holds source, bundles, inputs, evidence and replay data. The worker prepares Watch after completion. A cold read rebuilds bounded pages from accepted events and returns HTTP 202 while more remain. The combined perspective contains contestant-visible information at each moment. Source and Selected cut require separate Studio access.

Migrations 0193–0205 retain the existing development migration hashes. The serialized migrator recognizes the historical receipt timestamps and verifies the hashes before correcting their positions. 0198 adds an artifact kind. 0205 enforces one install per source and one rules job per source and game version. 0206 binds older checks to the exact ready install and blocks a missing version. Unverifiable receipts or missing install identities stop migration for investigation. No database wipe or replay migration is required.

### Verification

Run `bun run check`, `bun run test` and `bun run test:postgres`. To include an external ZIP in the disposable PostgreSQL suite, supply its absolute path as `PUZZLER_TEST_ZIP` to the test runner. The suite captures queue sends, exercises authoring, repair and revision with isolated provider responses, and checks interruption and spend on the match path. Scripted matches and simulated providers belong exclusively to isolated tests. Use real providers for the staging playtest.
