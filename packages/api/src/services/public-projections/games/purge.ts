import { eq, and, inArray } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { isUuidShapedPublicIdentity } from "../../../lib/public-player-identity.js";
import { GAME_PROJECTION_KEYS, PROJECTION_KEYS } from "../keys.js";
import { withGameProjectionLock } from "../locks.js";
import { type PublicProjectionStore, isValidProjectionSlug } from "../store/contract.js";
import { gameIndexKey, isGamePointer } from "./id-index.js";
import {
  PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES,
  IDENTITY_BEARING_COMPLETED_GAME_VIEWS,
  type CompletedGameViewName,
  COMPLETED_GAME_VIEW_NAMES,
} from "./views.js";

/** Attempt every deletion. Only recovery paths may tolerate individual failures. */
async function deleteProjectionKeys(
  store: PublicProjectionStore,
  keys: readonly string[],
  bestEffort = false,
): Promise<string[]> {
  const results = await Promise.allSettled(keys.map((key) => store.delete(key)));
  const deleted: string[] = [];
  const failures: Array<{ key: string; reason: unknown }> = [];
  results.forEach((result, index) => {
    const key = keys[index]!;
    if (result.status === "fulfilled") deleted.push(key);
    else failures.push({ key, reason: result.reason });
  });
  const first = failures[0];
  if (first) {
    const detail = first.reason instanceof Error ? first.reason.message : String(first.reason);
    const message = `Failed to delete ${failures.length} game projection key(s) (first: ${first.key}: ${detail})`;
    if (!bestEffort) throw new Error(message, { cause: first.reason });
    console.warn("[public-projections] " + message, { backend: store.backend });
  }
  return deleted;
}

interface GamePurgeTarget {
  gameId?: string | null;
  gameSlug?: string | null;
  bestEffort?: boolean;
}

/** A delayed hide may have only an ID, with no row left in PostgreSQL. */
async function resolvePurgeTarget(
  store: PublicProjectionStore,
  target: GamePurgeTarget,
  kind: "completed" | "idle",
) {
  const gameId = target.gameId?.trim();
  const slug = target.gameSlug?.trim();
  const indexKey = gameId && isUuidShapedPublicIdentity(gameId)
    ? gameIndexKey(kind, gameId)
    : undefined;
  if (slug && isValidProjectionSlug(slug)) return { slug, indexKey };
  if (!gameId || !indexKey) return null;

  try {
    const stored = await store.get(indexKey);
    if (!stored) return null;
    const pointer: unknown = JSON.parse(stored.body);
    if (!isGamePointer(pointer, kind, gameId)) {
      throw new Error(`Invalid game projection pointer at ${indexKey}`);
    }
    return { slug: pointer.slug, indexKey };
  } catch (error) {
    if (!target.bestEffort) throw error;
    console.warn("[public-projections] Retaining unreadable game pointer for retry", {
      indexKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Keep the only route from an ID to its slug until every dependent key is gone. */
async function deleteGameDocuments(
  store: PublicProjectionStore,
  keys: readonly string[],
  indexKey: string | undefined,
  bestEffort?: boolean,
): Promise<string[]> {
  const deleted = await deleteProjectionKeys(store, keys, bestEffort);
  if (indexKey && deleted.length === keys.length) {
    deleted.push(...await deleteProjectionKeys(store, [indexKey], bestEffort));
  }
  return deleted;
}

export async function purgePublicNonCompletedGameProjections(
  store: PublicProjectionStore,
  target: GamePurgeTarget & { portraitsOnly?: boolean; viewsOnly?: boolean },
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  const resolved = await resolvePurgeTarget(store, target, "idle");
  if (!resolved) return [];
  const { slug, indexKey } = resolved;
  const keys = [GAME_PROJECTION_KEYS.publicNonCompletedGameCardPortraits(slug)];
  if (!target.portraitsOnly) {
    for (const view of PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES) {
      keys.push(GAME_PROJECTION_KEYS.publicNonCompletedGameView(slug, view));
    }
  }
  const removeEntry = !target.portraitsOnly && !target.viewsOnly;
  if (removeEntry) keys.push(GAME_PROJECTION_KEYS.publicNonCompletedGameEntry(slug));
  return deleteGameDocuments(store, keys, removeEntry ? indexKey : undefined, target.bestEffort);
}

/**
 * Purges identity-bearing completed-game views (`detail`, replay frames,
 * presentation, Werewolf views/lobby) for every completed game — and any
 * cached public non-completed (`waiting`/`cancelled`) entry/portraits — in
 * which any of the given agent profiles participated. Serializes each game's
 * purge under `withGameProjectionLock` so concurrent cache-miss readers cannot
 * re-persist deleted-account owner identities or stale profile metadata.
 */
export async function purgeCompletedGameIdentityViewsForAgents(
  db: DrizzleDB,
  store: PublicProjectionStore,
  agentIds: readonly string[],
  options: { bestEffort?: boolean; excludeCardPortraits?: boolean } = {},
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  const uniqueAgentIds = [...new Set(agentIds.filter(Boolean))];
  if (uniqueAgentIds.length === 0) return [];

  const [influenceGames, werewolfGames] = await Promise.all([
    db
      .selectDistinct({ id: schema.games.id, slug: schema.games.slug, status: schema.games.status })
      .from(schema.gamePlayers)
      .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
      .where(
        and(
          inArray(schema.gamePlayers.agentProfileId, uniqueAgentIds),
          inArray(schema.games.status, ["completed", "waiting", "cancelled"]),
        ),
      ),
    db
      .selectDistinct({ id: schema.games.id, slug: schema.games.slug, status: schema.games.status })
      .from(schema.werewolfLobbySeats)
      .innerJoin(schema.games, eq(schema.werewolfLobbySeats.gameId, schema.games.id))
      .where(
        and(
          inArray(schema.werewolfLobbySeats.agentProfileId, uniqueAgentIds),
          inArray(schema.games.status, ["completed", "waiting", "cancelled"]),
        ),
      ),
  ]);

  const byGameId = new Map<string, { slug: string; status: string }>();
  for (const row of [...influenceGames, ...werewolfGames]) {
    if (row.id && row.slug && isValidProjectionSlug(row.slug)) {
      byGameId.set(row.id, { slug: row.slug, status: row.status });
    }
  }
  const sortedGames = [...byGameId.entries()].sort(([a], [b]) => a.localeCompare(b));
  const deleted: string[] = [];

  const completedIdentityViews = options.excludeCardPortraits
    ? IDENTITY_BEARING_COMPLETED_GAME_VIEWS.filter((view) => view !== "card-portraits")
    : IDENTITY_BEARING_COMPLETED_GAME_VIEWS;

  for (const [gameId, { slug, status }] of sortedGames) {
    const keys =
      status === "completed"
        ? completedIdentityViews.map((view) =>
            GAME_PROJECTION_KEYS.completedGameView(slug, view),
          )
        : [
            GAME_PROJECTION_KEYS.publicNonCompletedGameEntry(slug),
            ...(options.excludeCardPortraits
              ? []
              : [GAME_PROJECTION_KEYS.publicNonCompletedGameCardPortraits(slug)]),
            ...PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES.map((view) =>
              GAME_PROJECTION_KEYS.publicNonCompletedGameView(slug, view),
            ),
          ];
    // Keep the lookup for a later ID-only hide if the portraits survive this update.
    const indexKey =
      status !== "completed" && !options.excludeCardPortraits && isUuidShapedPublicIdentity(gameId)
        ? GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId)
        : undefined;
    const deleteForGame = async () => {
      deleted.push(...await deleteGameDocuments(store, keys, indexKey, options.bestEffort));
    };
    if (options.bestEffort) {
      await deleteForGame();
    } else {
      await withGameProjectionLock(db, gameId, deleteForGame);
    }
  }
  return deleted;
}

/**
 * Purges idle public non-completed (`waiting`/`cancelled`) page views
 * (`detail`, `werewolf-lobby`) for the given games, serialized under each
 * game's per-game projection lock so concurrent cache-miss writes cannot
 * resurrect stale season/championship/model metadata.
 */
export async function purgePublicNonCompletedGameViewsForGames(
  db: DrizzleDB,
  store: PublicProjectionStore,
  games: readonly { id: string; slug: string }[],
  options: { bestEffort?: boolean } = {},
): Promise<string[]> {
  if (store.backend === "disabled" || games.length === 0) return [];
  const byId = new Map<string, string>();
  for (const game of games) {
    if (game.id && game.slug && isValidProjectionSlug(game.slug)) {
      byId.set(game.id, game.slug);
    }
  }
  const sorted = [...byId.entries()].sort(([a], [b]) => a.localeCompare(b));
  const deleted: string[] = [];
  for (const [gameId, slug] of sorted) {
    const deleteForGame = async () => {
      const removed = await purgePublicNonCompletedGameProjections(store, {
        gameId,
        gameSlug: slug,
        viewsOnly: true,
        bestEffort: options.bestEffort,
      });
      deleted.push(...removed);
    };
    if (options.bestEffort) {
      await deleteForGame();
    } else {
      await withGameProjectionLock(db, gameId, deleteForGame);
    }
  }
  return deleted;
}

export async function purgeCompletedGameViewProjections(
  store: PublicProjectionStore,
  target: GamePurgeTarget & {
    includeEntry?: boolean;
    views?: readonly CompletedGameViewName[];
  },
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  const resolved = await resolvePurgeTarget(store, target, "completed");
  if (!resolved) return [];
  const { slug, indexKey } = resolved;
  const views = new Set(target.views?.length ? target.views : COMPLETED_GAME_VIEW_NAMES);
  const keys: string[] = [];
  if (target.includeEntry) keys.push(PROJECTION_KEYS.completedGameEntry(slug));
  for (const view of views) keys.push(GAME_PROJECTION_KEYS.completedGameView(slug, view));
  // A partial purge must leave the ID pointing to any surviving entry or view.
  const removeIndex = target.includeEntry && COMPLETED_GAME_VIEW_NAMES.every((view) => views.has(view));
  return deleteGameDocuments(store, keys, removeIndex ? indexKey : undefined, target.bestEffort);
}
