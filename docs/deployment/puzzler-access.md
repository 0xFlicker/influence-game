# Puzzler operator access and mixed game discovery

A sysop can assign **Puzzlemaster** through the existing account role editor. It grants only `manage_competitions`. Admin and sysop also receive this permission through the standard RBAC seed. Producer alone does not grant it. Access uses the current House account in each installation. There is no per-service flag to set.

`GET /api/admin/puzzler/access` returns `{"allowed":true}` for a permitted account. The response is private and uncached. Grant and revoke the role on a test account and repeat the request in the same session to verify the change. A signed-out request should return 401 and a signed-in player without the permission should receive 403. The response establishes account eligibility only. Every Puzzler operation must check the current permission independently.

## Deployment order

1. Deploy the mixed-game readers from #509 and run the normal RBAC seed before enabling the first writer. Keep #509 or newer as the rollback floor.
2. Verify ordinary Games, Watch and MCP `list_games` with the existing Influence and Werewolf records. Check the public, owned and Producer collections. Even an operator must use dedicated Puzzler surfaces for restricted data.
3. Before deploying any writer for a new game kind, verify that the serving and rollback builds both filter unsupported kinds. Keep the compatible readers deployed once a third kind exists. A mixed catalog is exercised in disposable PostgreSQL tests.
4. If an environment already contains projections from an earlier writer, retire that writer and inspect the target with `bun run packages/api/src/scripts/backfill-public-projections.ts --only=core,games,media,profiles,shares --dry-run`. Review the restricted count. For an authorized refresh, rerun without `--dry-run` or a limit. Check for failures and invalidate affected web and CDN caches, including old share and card responses. Verify warm reads by ID and slug.

## First staging playtest

1. Sign in to [Puzzler on staging](https://staging.thehouse.game/admin/puzzler) with a permitted House account. Check the active environment before spending. Night Ferry needs three distinct eligible agents from that account. Publish them on staging first if needed.
2. Choose **Import plugin ZIP** and open the locked archive. The library tracks the named installation job and selects the candidate when it is ready. Uploading the same source again reuses that installation. Keep the archive outside this repository.
3. Choose **Check rules**. The worker runs the package's frozen examples against its operations and checks replay, scoring and observations. This creates no game and calls no model. The first playtest uses the checked outcome.
4. Pick one agent and one configured model per seat. Models can repeat. Set **Model budget · USD** and choose **Start playtest**. The budget is a soft threshold for the entire game. Reported or estimated charges count toward it, including reasoning. The last request can take spending over it.
5. Open **Watch accepted play**. Use **Refresh accepted play** during the match to load new moments. You can return through **Recorded matches** to watch, inspect results or resume an interrupted run with its original allowance. Record the staging game ID, completion status, cost and Watch URL. Check the opening conversation, cargo commitments, landing reveal and final ranking. Confirm that the same URL gives a signed-out browser no access.
6. Review the first successful playtest under the current rules check. **Release game version** appears on that recording only. The library uses completion time to choose the first game with accepted model decisions and a complete result for the checked outcome. Release makes the version available for additional operator games in the current environment. Releasing grants no public access. Removing a permission blocks subsequent operator requests and leaves accepted work recoverable.

### Portable source and promotion

Use **Export plugin ZIP** to download the original editable archive. An operator can unpack it for review in a separate Git repository. The source folder contains three entry points for rules, context and presentation, with additional modules under `source/`. The brief, design, catalog, independent fixtures and entry map live at the archive root. After editing, use the destination checkout to create a new lock and ZIP.

```sh
bun run puzzler:pack /path/to/night-ferry /path/to/night-ferry.puzzler.zip
```

The lock binds the file inventory, SDK, compiler, component library and approved background. Import the ZIP through the target library and repeat the checks and a real playtest there. Install, release and game IDs are local to each environment. The ZIP carries no agent identities, API keys, recordings, approvals or provider evidence from the installation. Production promotion is a separate operator action.

### Execution and recovery

The API records a package job and stores the archive in the private payload bucket. The existing House game-launch SQS queue carries `house.fargate-job.v1` with kind `puzzler_portable_package`. The named Fargate task claims only that job. Checkpoints allow redelivery, and normal local development uses the existing game execution worker. Match launches use the standard exact-game queue. No Docker daemon, new user session, Git checkout or per-service rollout switch is required in AWS.

When a worker stops before dispatch, it releases the unused reservation. Once dispatch starts, cancellation or loss of the worker consumes a retry even if the provider returns no usage. A replacement worker resumes within the remaining allowance. Recorded charges remain separate from attempts with unavailable costs. Completed tool lookups are part of the same decision's context and can be compacted on overflow. The original receipts remain intact.

The build packages the trusted scene renderer, six room backgrounds, host SDK, rules checker and QuickJS WebAssembly runtime. The compiler checks source syntax and allowed imports, then validates concrete operation contracts. It does not perform a full TypeScript semantic check. Each operation runs with a fresh guest heap, a two-second execution ceiling, 32 MiB memory and no host filesystem or network APIs. Conversation allowances remain turn- and content-based. The browser consumes typed scenes and a pinned House renderer. Provider evidence stays on the processing side.

PostgreSQL tracks immutable versions, job leases, model receipts, events, result and object references. Private storage holds source, bundles, inputs, evidence and replay data. The worker prepares Watch after completion. A cold read rebuilds bounded pages from accepted events and returns HTTP 202 while more remain. The combined perspective contains contestant-visible information at each moment. Source and Selected cut require separate Studio access.

Migrations 0193–0205 retain the existing development migration hashes. The serialized migrator recognizes the historical receipt timestamps and verifies the hashes before correcting their positions. 0198 adds an artifact kind. 0205 enforces one install per source and one rules job per source and game version. 0206 binds older checks to the exact ready install and blocks a missing version. Unverifiable receipts or missing install identities stop migration for investigation. No database wipe or replay migration is required.

### Verification

Run `bun run check`, `bun run test` and `bun run test:postgres`. To include an external ZIP in the disposable PostgreSQL suite, supply its absolute path as `PUZZLER_TEST_ZIP` to the test runner. That test captures queue sends and stops at match admission. Scripted matches and simulated providers belong exclusively to isolated tests. Use real providers for the staging playtest.
