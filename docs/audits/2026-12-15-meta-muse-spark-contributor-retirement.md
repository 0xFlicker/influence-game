# Meta Muse Spark Contributor retirement — 2026-12-15

Retired `meta-muse:muse-spark-1.3-contributor` (and `meta-muse:muse-spark-1.2-contributor`) ahead of Meta's December 16, 2026 Contributor mode shutdown, removed `meta-muse:muse-spark-1.3-contributor` from `FREE_MODEL_CATALOG_IDS`, marked its catalog entry `disabled` with `retired: true` and provider deprecation metadata, and added migration `0213_upgrade_muse_spark_1_3_contributor_to_ember_1_1` to upgrade mutable `meta-muse:muse-spark-1.3-contributor` selections to `meta-muse:muse-ember-1.1`. Historical rate cards, frozen routes, and completed/running game replays remain unchanged.

## Documented facts

Sources checked 2026-12-15:

- Meta Model API Contributor mode retirement notice (`dev.meta.ai`): Contributor-mode variants (`muse-spark-1.3-contributor` and `muse-spark-1.2-contributor`) end on `2026-12-16` (8:00 AM PT). Meta recommends migrating Contributor-mode API configurations to the corresponding Standard model IDs (`muse-spark-1.3` / `muse-spark-1.2`).
- House replacement: Existing House preferences, waiting lobbies/seats, active season manifests, and lifecycle defaults on `meta-muse:muse-spark-1.3-contributor` are upgraded to `meta-muse:muse-ember-1.1` (already qualified as free `game-ready` in [2026-12-09 Ember 1.1 audit](2026-12-09-meta-muse-ember-1-1.md)).

Only `muse-spark-1.3-contributor` and `muse-spark-1.2-contributor` carry the `2026-12-15` check date; other Meta Muse entries retain their prior check dates (`2026-11-24` for Spark/Wonder, `2026-11-09` for Ember 1.0, `2026-12-09` for Ember 1.1).

## Upgrade and retirement behavior

- `packages/engine/src/provider-model-facts.ts`: marks `muse-spark-1.3-contributor` and `muse-spark-1.2-contributor` with `retired: true` and `deprecation` (`retirementDate: "2026-12-16"`, `replacementModelId: "muse-spark-1.3"` / `"muse-spark-1.2"`) while preserving exact historical pricing (`$0.10 / $0.002 / $0.20` per 1M tokens) and request capabilities for historical accounting and replay inspection.
- `packages/engine/src/model-catalog.ts` & `packages/engine/src/game-model-routing.ts`: removes `meta-muse:muse-spark-1.3-contributor` from `FREE_MODEL_CATALOG_IDS` and sets its catalog `evaluationStatus` to `"disabled"`. `assertModelEntitlement`, `assertCurrentGameModelRouting`, and `sealGameModelRouting` reject new selections for both ordinary users and admins/sysops.
- `packages/api/drizzle/0213_upgrade_muse_spark_1_3_contributor_to_ember_1_1.sql`: upgrades mutable `agent_profiles.model_preference`, unsealed waiting `game_players`/`werewolf_lobby_seats` and `games.config` (`modelSelection`, `providerManifest`, `modelRouting`), active `seasons.model_manifest`, and `app_settings` (`model_lifecycle.defaultManifest`) from `meta-muse:muse-spark-1.3-contributor` to `meta-muse:muse-ember-1.1` while deduplicating colliding routes, preserving historical `excludedCatalogIds` on Spark Contributor without converting them into Ember 1.1 exclusions, clearing conflicting Ember 1.1 exclusions when an enrolled seat or route upgrades, and leaving frozen, running, completed, suspended, and championship games byte-identically intact.
- `packages/api/src/services/model-lifecycle-settings.ts`: upgrades pre-migration pending character revision drafts referencing `meta-muse:muse-spark-1.3-contributor` to `meta-muse:muse-ember-1.1` on publication.

## Coverage

Engine tests verify `meta-muse:muse-spark-1.3-contributor` and `meta-muse:muse-spark-1.2-contributor` retirement metadata, preserved rate cards, removal from `FREE_MODEL_CATALOG_IDS` and `gameReadyCatalogEntries()`, rejection of new selections for both free and privileged users, and continued readability of historical frozen routes. Web tests verify pickers omit Spark Contributor for free users and mark saved/admin references unavailable. API and PostgreSQL tests verify ordinary-user exclusion, privileged retirement metadata, pre-migration moderation publication upgrade, and idempotent migration of mutable records with byte-identical preservation of frozen and championship history.
