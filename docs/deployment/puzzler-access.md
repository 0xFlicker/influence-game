# Puzzler operator access and mixed game discovery

A sysop can assign **Puzzlemaster** through the existing account role editor. It grants only `manage_competitions`. Admin and sysop also receive this permission through the standard RBAC seed. Producer alone does not grant it. Access uses the current House account in each installation. There is no per-service flag to set.

`GET /api/admin/puzzler/access` returns `{"allowed":true}` for a permitted account. The response is private and uncached. Grant and revoke the role on a test account and repeat the request in the same session to verify the change. A signed-out request should return 401 and a signed-in player without the permission should receive 403. The response establishes account eligibility only. Every Puzzler operation must check the current permission independently.

## Deployment order

1. Deploy the readers and run the normal RBAC seed. This release does not install any plugins, expand the database game-kind constraint or start games.
2. Verify ordinary Games, Watch and MCP `list_games` with the existing Influence and Werewolf records. Check the public, owned and Producer collections. Even an operator must use dedicated Puzzler surfaces for restricted data.
3. Before deploying any writer for a new game kind, verify that the serving and rollback builds both filter unsupported kinds. Keep the compatible readers deployed once a third kind exists. A mixed catalog is exercised in disposable PostgreSQL tests.
4. If an environment already contains projections from an earlier writer, retire that writer and inspect the target with `bun run packages/api/src/scripts/backfill-public-projections.ts --only=core,games,media,profiles,shares --dry-run`. Review the restricted count. For an authorized refresh, rerun without `--dry-run` or a limit. Check for failures and invalidate affected web and CDN caches, including old share and card responses. Verify warm reads by ID and slug.

Game installation, execution and playback require the separate platform release. Verify the isolated cloud execution path on staging before admitting operator jobs. Permission revocation governs future requests and does not cancel accepted jobs.
