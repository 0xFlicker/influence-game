import type { StripeMode } from "../../../db/billing-schema.js";
import type { DrizzleDB } from "../../../db/index.js";
import { isValidPublicAgentId } from "../../public-agent-profile.js";
import { defaultCanonicalCollectionSpecs } from "../games/collections.js";
import { PROJECTION_KEYS } from "../keys.js";
import { withSnapshotProjectionLock } from "../locks.js";
import { normalizePublicPlayerUuid, normalizePublicPlayerHandleKey } from "../profiles/identity.js";
import { tryReadPublicSeasonsIndexFromStore } from "../seasons/index-snapshot.js";
import { activePublicProjectionStore } from "../store/active.js";
import { type PublicProjectionStore, isValidProjectionSlug } from "../store/contract.js";
import type { PublicProjectionTransition } from "./context.js";
import { invalidateChangedGame, invalidateFinalGame } from "./invalidate-games.js";
import { invalidateAgent, invalidatePlayer } from "./invalidate-profiles.js";
import { invalidateSeason, invalidateChampionship } from "./invalidate-seasons.js";

async function invalidateStaleKeysAfterFailure(
  db: DrizzleDB,
  store: PublicProjectionStore,
  transition: PublicProjectionTransition,
): Promise<void> {
  if (store.backend === "disabled") return;
  const keys = new Set<string>();
  const addAgentKeys = (agentId: string | null | undefined) => {
    if (!agentId || !isValidPublicAgentId(agentId)) return;
    keys.add(PROJECTION_KEYS.agentProfileById(agentId));
    keys.add(PROJECTION_KEYS.agentArtworkById(agentId));
  };
  const addPlayerPublicId = (publicId: string | null | undefined) => {
    const normalized = normalizePublicPlayerUuid(publicId);
    if (normalized) {
      keys.add(PROJECTION_KEYS.playerProfileByPublicId(normalized));
      keys.add(PROJECTION_KEYS.playerHistoryByPublicId(normalized));
    }
  };
  const addPlayerHandle = (handle: string | null | undefined) => {
    const normalized = normalizePublicPlayerHandleKey(handle);
    if (normalized) keys.add(PROJECTION_KEYS.playerHandlePointer(normalized));
  };
  const ctx = { db, store, keys, addAgentKeys, addPlayerPublicId, addPlayerHandle };
  switch (transition.kind) {
    case "game_card_portraits_warm":
      // This additive warm does not make any existing portrait stale.
      return;
    case "billing_catalog_changed": {
      const modes: readonly StripeMode[] = transition.stripeMode
        ? [transition.stripeMode]
        : ["test", "live"];
      for (const mode of modes) {
        keys.add(PROJECTION_KEYS.billingCatalog(mode));
      }
      break;
    }
    case "game_live_summary_changed":
      keys.add(PROJECTION_KEYS.gamesOverviewDefault);
      keys.add(PROJECTION_KEYS.gamesCatalog);
      for (const spec of defaultCanonicalCollectionSpecs([])) {
        keys.add(PROJECTION_KEYS.gamesCollection(spec.key));
      }
      if (transition.seasonId && isValidProjectionSlug(transition.seasonId)) {
        keys.add(PROJECTION_KEYS.gamesCollection(`season-influence-${transition.seasonId}`));
      }
      break;
    case "game_changed":
      await invalidateChangedGame(ctx, transition);
      break;
    case "game_hidden":
    case "game_completed":
      await invalidateFinalGame(ctx, transition);
      break;
    case "season_changed":
      await invalidateSeason(ctx, transition);
      break;
    case "championship_changed":
      await invalidateChampionship(ctx, transition);
      break;
    case "agent_profile_updated":
    case "agent_visibility_changed":
      await invalidateAgent(ctx, transition);
      break;
    case "player_profile_updated":
    case "player_visibility_changed":
      await invalidatePlayer(ctx, transition);
      break;
    case "queue_changed":
    case "award_definitions_changed":
    case "auth_settings_changed":
    case "all":
      return;
    default:
      throw new Error(`Unknown public projection transition: ${String(transition satisfies never)}`);
  }
  await deleteStaleKeys(db, store, keys);
}

async function deleteStaleKeys(db: DrizzleDB, store: PublicProjectionStore, keys: Set<string>) {
  if (keys.size === 0) return;
  // Wait for older cache fills before revoking the snapshots that advertise a game.
  for (const [key, lock] of [
    [PROJECTION_KEYS.homepageScenes, "homepage-scenes"],
    [PROJECTION_KEYS.postgameTrailersIndex, "postgame-trailers-index"],
  ] as const) {
    if (!keys.delete(key)) continue;
    try {
      await withSnapshotProjectionLock(db, lock, () => store.delete(key));
    } catch (error) {
      // If PostgreSQL is unavailable, still drop the disposable trailer listing below.
      // The durable retry will serialize with any older writer before rebuilding it.
      if (key === PROJECTION_KEYS.postgameTrailersIndex) keys.add(key);
      console.warn("[public-projections] Snapshot invalidation failed before retry", {
        key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const seasonLockedKeys = [...keys].filter(
    (key) =>
      key === PROJECTION_KEYS.seasonsIndex
      || key === PROJECTION_KEYS.seasonsDefaultBundle
      || key.startsWith("seasons/by-slug/")
      || key.startsWith("seasons/receipt-totals/"),
  );
  for (const key of seasonLockedKeys) {
    keys.delete(key);
  }
  if (seasonLockedKeys.length > 0) {
    try {
      await withSnapshotProjectionLock(db, "season-bundle", async () => {
        const lockedDeleteSet = new Set(seasonLockedKeys);
        let requestedIndexDelete = false;
        let deletedIndex = false;
        if (lockedDeleteSet.has(PROJECTION_KEYS.seasonsIndex)) {
          requestedIndexDelete = true;
          try {
            const cachedIndex = await tryReadPublicSeasonsIndexFromStore({ store });
            for (const season of cachedIndex?.seasons ?? []) {
              if (isValidProjectionSlug(season.slug)) {
                lockedDeleteSet.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
                lockedDeleteSet.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
              }
            }
          } catch {
            // Best-effort index read under lock; still delete all collected season keys below.
          }
          // Delete seasons/index.json first so concurrent readers immediately
          // observe a freshness-gate miss even while sibling bundle deletes run.
          const [indexDeleteResult] = await Promise.allSettled([
            store.delete(PROJECTION_KEYS.seasonsIndex),
          ]);
          lockedDeleteSet.delete(PROJECTION_KEYS.seasonsIndex);
          deletedIndex = indexDeleteResult?.status === "fulfilled";
        }
        let siblingDeleteRejected = false;
        if (lockedDeleteSet.size > 0) {
          const deleteResults = await Promise.allSettled(
            [...lockedDeleteSet].map((key) => store.delete(key)),
          );
          siblingDeleteRejected = deleteResults.some((result) => result.status === "rejected");
        }
        if (!deletedIndex && (requestedIndexDelete || siblingDeleteRejected)) {
          // Either the initial seasons/index.json deletion failed transiently or a
          // targeted bundle/receipt-totals deletion failed; retry deleting
          // seasons/index.json under the same lock so stale objects cannot stay authorized.
          await Promise.allSettled([store.delete(PROJECTION_KEYS.seasonsIndex)]);
        }
      });
    } catch {
      // Do not perform an unlocked deletion that could race a pre-mutation season writer;
      // the durable public_projection_refresh retry will cleanly refresh under lock.
    }
  }
  if (keys.size === 0) return;
  await Promise.allSettled([...keys].map((key) => store.delete(key)));
}

/**
 * Best-effort invalidation of stale public projection keys after a failed
 * refresh attempt. Never throws and never enqueues a new SQS message, so SQS
 * retry consumers (`public_projection_refresh`) can purge stale visibility keys
 * before rethrowing to SQS's bounded `maxReceiveCount` / DLQ redrive policy.
 */
export async function invalidateStalePublicProjectionsAfterFailure(
  db: DrizzleDB,
  transition: PublicProjectionTransition,
  options: { store?: PublicProjectionStore } = {},
): Promise<void> {
  try {
    const store = options.store ?? activePublicProjectionStore();
    await invalidateStaleKeysAfterFailure(db, store, transition);
  } catch (error) {
    // Cleanup must neither suppress post-commit dispatch nor mask the worker's original error.
    console.warn("[public-projections] Failed to invalidate stale snapshots during retry", {
      kind: transition.kind,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
