import { isOrdinaryGameKind, type HouseGameKind } from "@influence/engine/game-availability";
import { eq } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { storedGameVisibility, isViewerGame } from "../../game-visibility.js";
import { GAME_PROJECTION_KEYS } from "../keys.js";
import { withGameProjectionLock } from "../locks.js";
import type { PublicGameEntryMetadataSnapshot } from "../snapshots.js";
import { isValidProjectionSlug, type PublicProjectionStore } from "../store/contract.js";
import { readJsonForMerge, tryStoreGetJson } from "../store/json.js";
import {
  type GameProjectionSource,
  type GameProjectionWriteOptions,
  publishGameProjection,
  resolveGameSlugFromStore,
} from "./id-index.js";
import type { PublicNonCompletedGameViewName } from "./views.js";

export function isCacheableIdlePublicNonCompletedGame(game: {
  status: string;
  hiddenAt: string | null;
  config: string;
  gameKind?: string;
}): boolean {
  return (
    (game.status === "waiting" || game.status === "cancelled")
    && !game.hiddenAt
    && storedGameVisibility(game.config) === "public"
    && (!game.gameKind || isOrdinaryGameKind(game.gameKind))
  );
}

export interface PublicNonCompletedCardPortraitsEnvelope<T> {
  schemaVersion: 1;
  generatedAt: string;
  gameId: string;
  slug: string;
  gameKind: HouseGameKind;
  status: "waiting" | "cancelled";
  visibility: "public";
  payload: T;
}

export interface PublicNonCompletedGameViewEnvelope<T> {
  schemaVersion: 1;
  generatedAt: string;
  gameId: string;
  slug: string;
  gameKind: HouseGameKind;
  status: "waiting" | "cancelled";
  visibility: "public";
  view: PublicNonCompletedGameViewName;
  payload: T;
}

function isPublicNonCompletedGameEntrySnapshot(value: unknown): value is PublicGameEntryMetadataSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.generatedAt === "string"
    && typeof r.id === "string"
    && typeof r.slug === "string"
    && isValidProjectionSlug(r.slug)
    && isOrdinaryGameKind(r.gameKind)
    && (r.status === "waiting" || r.status === "cancelled")
    && r.visibility === "public"
    && typeof r.title === "string"
    && typeof r.description === "string"
    && (r.coverUrl === null || typeof r.coverUrl === "string")
    && (
      r.cast === undefined
      || (Array.isArray(r.cast)
        && r.cast.every(
          (item) =>
            Boolean(item)
            && typeof item === "object"
            && typeof (item as Record<string, unknown>).id === "string"
            && typeof (item as Record<string, unknown>).name === "string",
        ))
    )
  );
}

function isPublicNonCompletedCardPortraitsEnvelope(
  value: unknown,
): value is PublicNonCompletedCardPortraitsEnvelope<unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.generatedAt === "string"
    && typeof r.gameId === "string"
    && typeof r.slug === "string"
    && isValidProjectionSlug(r.slug)
    && isOrdinaryGameKind(r.gameKind)
    && (r.status === "waiting" || r.status === "cancelled")
    && r.visibility === "public"
    && "payload" in r
  );
}

function isPublicNonCompletedGameViewEnvelope(expectedView: PublicNonCompletedGameViewName) {
  return (value: unknown): value is PublicNonCompletedGameViewEnvelope<unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const r = value as Record<string, unknown>;
    return (
      r.schemaVersion === 1
      && typeof r.generatedAt === "string"
      && typeof r.gameId === "string"
      && typeof r.slug === "string"
      && isValidProjectionSlug(r.slug)
      && isOrdinaryGameKind(r.gameKind)
      && (r.status === "waiting" || r.status === "cancelled")
      && r.visibility === "public"
      && r.view === expectedView
      && "payload" in r
    );
  };
}

export async function readPublicNonCompletedGameEntryFromStore(
  store: PublicProjectionStore,
  idOrSlug: string,
): Promise<PublicGameEntryMetadataSnapshot | null> {
  const resolved = await resolveGameSlugFromStore(store, idOrSlug, "idle");
  if (!resolved) return null;
  const snapshot = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.publicNonCompletedGameEntry(resolved.slug),
    isPublicNonCompletedGameEntrySnapshot,
  );
  if (!snapshot || snapshot.slug !== resolved.slug) return null;
  if (resolved.gameId && (snapshot.id !== resolved.gameId || snapshot.gameKind !== resolved.gameKind)) return null;
  return snapshot;
}

export async function writePublicNonCompletedGameEntryToStore(
  store: PublicProjectionStore,
  snapshot: PublicGameEntryMetadataSnapshot,
  game: GameProjectionSource,
  options: GameProjectionWriteOptions = {},
): Promise<boolean> {
  if (
    store.backend === "disabled"
    || !isCacheableIdlePublicNonCompletedGame(game)
    || !isOrdinaryGameKind(game.gameKind)
    || !isValidProjectionSlug(game.slug)
    || (game.status !== "waiting" && game.status !== "cancelled")
  ) {
    return false;
  }
  return publishGameProjection(store, game, GAME_PROJECTION_KEYS.publicNonCompletedGameEntry(game.slug), snapshot, options);
}

export async function readPublicNonCompletedCardPortraitsFromStore<T>(
  store: PublicProjectionStore,
  idOrSlug: string,
): Promise<PublicNonCompletedCardPortraitsEnvelope<T> | null> {
  const resolved = await resolveGameSlugFromStore(store, idOrSlug, "idle");
  if (!resolved) return null;
  const envelope = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.publicNonCompletedGameCardPortraits(resolved.slug),
    isPublicNonCompletedCardPortraitsEnvelope,
  );
  if (!envelope || envelope.slug !== resolved.slug) return null;
  if (resolved.gameId && (envelope.gameId !== resolved.gameId || envelope.gameKind !== resolved.gameKind)) return null;
  return envelope as PublicNonCompletedCardPortraitsEnvelope<T>;
}

export async function readPublicNonCompletedGameViewFromStore<T>(
  store: PublicProjectionStore,
  idOrSlug: string,
  view: PublicNonCompletedGameViewName,
): Promise<PublicNonCompletedGameViewEnvelope<T> | null> {
  const resolved = await resolveGameSlugFromStore(store, idOrSlug, "idle");
  if (!resolved) return null;
  const envelope = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.publicNonCompletedGameView(resolved.slug, view),
    isPublicNonCompletedGameViewEnvelope(view),
  );
  if (!envelope || envelope.slug !== resolved.slug) return null;
  if (resolved.gameId && (envelope.gameId !== resolved.gameId || envelope.gameKind !== resolved.gameKind)) return null;
  return envelope as PublicNonCompletedGameViewEnvelope<T>;
}

/**
 * Serializes building and persisting an idle public non-completed (`waiting` or
 * `cancelled`) page view (`detail` or `werewolf-lobby`) under the per-game
 * projection lock, re-reading the fresh game row inside the lock so concurrent
 * joins, leaves, starts, hides, or cancellations cannot be overwritten by stale
 * data. Never writes to `games/completed/*`.
 */
export async function buildAndWritePublicNonCompletedGameViewToStore<T>(
  db: DrizzleDB,
  store: PublicProjectionStore,
  game: typeof schema.games.$inferSelect,
  view: PublicNonCompletedGameViewName,
  build: (
    tx: DrizzleDB,
    freshGame: typeof schema.games.$inferSelect,
  ) => Promise<{ payload: T; shouldCache?: boolean }>,
  options: GameProjectionWriteOptions & { now?: Date } = {},
): Promise<T> {
  const now = options.now ?? new Date();
  if (
    store.backend === "disabled"
    || !isCacheableIdlePublicNonCompletedGame(game)
    || !isValidProjectionSlug(game.slug)
  ) {
    const built = await build(db, game);
    return built.payload;
  }

  return withGameProjectionLock(db, game.id, async (tx) => {
    const txDb = tx as unknown as DrizzleDB;
    const [fresh] = await tx
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, game.id))
      .limit(1);
    const built = await build(txDb, fresh ?? game);
    if (
      built.shouldCache === false
      || !fresh
      || !isViewerGame(fresh)
      || !isCacheableIdlePublicNonCompletedGame(fresh)
      || !isOrdinaryGameKind(fresh.gameKind)
      || !isValidProjectionSlug(fresh.slug)
      || (fresh.status !== "waiting" && fresh.status !== "cancelled")
    ) {
      return built.payload;
    }
    const envelope: PublicNonCompletedGameViewEnvelope<T> = {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      gameId: fresh.id,
      slug: fresh.slug,
      gameKind: fresh.gameKind,
      status: fresh.status,
      visibility: "public",
      view,
      payload: built.payload,
    };
    const key = GAME_PROJECTION_KEYS.publicNonCompletedGameView(fresh.slug, view);
    await publishGameProjection(store, fresh, key, envelope, options);
    return built.payload;
  });
}

export async function mergePublicNonCompletedCardPortraitsToStore<V>(
  db: DrizzleDB,
  store: PublicProjectionStore,
  game: GameProjectionSource,
  mergeEntries: (
    existing: Record<string, V>,
    tx: DrizzleDB,
  ) => Record<string, V> | null | Promise<Record<string, V> | null>,
  now = new Date(),
  options: GameProjectionWriteOptions = {},
): Promise<boolean> {
  if (
    store.backend === "disabled"
    || !isCacheableIdlePublicNonCompletedGame(game)
    || !isValidProjectionSlug(game.slug)
  ) {
    return false;
  }
  return withGameProjectionLock(db, game.id, async (tx) => {
    const [fresh] = await tx
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        gameKind: schema.games.gameKind,
        status: schema.games.status,
        hiddenAt: schema.games.hiddenAt,
        config: schema.games.config,
      })
      .from(schema.games)
      .where(eq(schema.games.id, game.id))
      .limit(1);
    if (
      !fresh
      || !isViewerGame(fresh)
      || !isCacheableIdlePublicNonCompletedGame(fresh)
      || !isOrdinaryGameKind(fresh.gameKind)
      || !isValidProjectionSlug(fresh.slug)
      || (fresh.status !== "waiting" && fresh.status !== "cancelled")
    ) {
      return false;
    }
    const portraitsKey = GAME_PROJECTION_KEYS.publicNonCompletedGameCardPortraits(fresh.slug);
    const read = await readJsonForMerge(store, portraitsKey, isPublicNonCompletedCardPortraitsEnvelope, options.strictWrite);
    if (!read.canMerge) return false;
    const { current } = read;
    const existing: Record<string, V> =
      current
      && current.gameId === fresh.id
      && current.payload
      && typeof current.payload === "object"
      && !Array.isArray(current.payload)
        ? (current.payload as Record<string, V>)
        : {};
    const merged = await mergeEntries(existing, tx as unknown as DrizzleDB);
    if (merged === null) {
      return false;
    }
    const envelope: PublicNonCompletedCardPortraitsEnvelope<Record<string, V>> = {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      gameId: fresh.id,
      slug: fresh.slug,
      gameKind: fresh.gameKind,
      status: fresh.status,
      visibility: "public",
      payload: merged,
    };
    return publishGameProjection(store, fresh, portraitsKey, envelope, options);
  });
}
