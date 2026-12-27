import { type HouseGameKind, isOrdinaryGameKind } from "@influence/engine/game-availability";
import { eq } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { storedGameVisibility, isViewerGame } from "../../game-visibility.js";
import { GAME_PROJECTION_KEYS, PROJECTION_KEYS } from "../keys.js";
import { withGameProjectionLock } from "../locks.js";
import type { PublicGameEntryMetadataSnapshot } from "../snapshots.js";
import { isValidProjectionSlug, type PublicProjectionStore } from "../store/contract.js";
import { readJsonForMerge, tryStoreGetJson } from "../store/json.js";
import {
  type GameProjectionSource,
  type GameProjectionWriteOptions,
  publishGameProjection,
  resolveGameSlugFromStore,
  writeGameIdIndex,
} from "./id-index.js";
import type { CompletedGameViewName } from "./views.js";

export interface CompletedGameViewEnvelope<T = unknown> {
  schemaVersion: 1;
  generatedAt: string;
  gameId: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  status: "completed";
  visibility: "public";
  payload: T;
}

function isCompletedGameViewEnvelope(value: unknown): value is CompletedGameViewEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.gameId === "string"
    && typeof r.slug === "string"
    && isOrdinaryGameKind(r.gameKind)
    && r.status === "completed"
    && r.visibility === "public"
    && "payload" in r
  );
}

export async function resolveCompletedGameSlugFromStore(
  store: PublicProjectionStore,
  idOrSlug: string,
): Promise<{ slug: string; gameKind?: HouseGameKind; gameId?: string } | null> {
  return resolveGameSlugFromStore(store, idOrSlug, "completed");
}

export interface CompletedGameEntryIdentity {
  id: string;
  slug: string;
  gameKind: HouseGameKind;
  status: "completed";
  visibility: "public";
}

function isCompletedGameEntryIdentity(value: unknown): value is PublicGameEntryMetadataSnapshot & CompletedGameEntryIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.id === "string"
    && typeof r.slug === "string"
    && isValidProjectionSlug(r.slug)
    && isOrdinaryGameKind(r.gameKind)
    && r.status === "completed"
    && r.visibility === "public"
  );
}

/**
 * Reads the lightweight completed public game identity (`id`, `slug`, `gameKind`)
 * from S3 without waking PostgreSQL. Useful for short-circuiting wrong-kind or
 * wrong-audience requests (e.g. Werewolf slug hit on `/api/games/:id` or
 * incompatible `/cuts?audience=...`) without falling back to the database.
 */
export async function readCompletedGameEntryMetadataFromStore(
  store: PublicProjectionStore,
  idOrSlug: string,
): Promise<(PublicGameEntryMetadataSnapshot & CompletedGameEntryIdentity) | null> {
  if (store.backend === "disabled") return null;
  const resolved = await resolveCompletedGameSlugFromStore(store, idOrSlug);
  if (!resolved) return null;
  const entry = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.completedGameEntry(resolved.slug),
    isCompletedGameEntryIdentity,
  );
  if (!entry || entry.slug !== resolved.slug) return null;
  if (resolved.gameId && (entry.id !== resolved.gameId || entry.gameKind !== resolved.gameKind)) return null;
  return entry;
}

export async function readCompletedGameViewFromStore<T>(
  store: PublicProjectionStore,
  idOrSlug: string,
  view: CompletedGameViewName,
): Promise<CompletedGameViewEnvelope<T> | null> {
  if (store.backend === "disabled") return null;
  const resolved = await resolveCompletedGameSlugFromStore(store, idOrSlug);
  if (!resolved) return null;
  const envelope = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.completedGameView(resolved.slug, view),
    isCompletedGameViewEnvelope,
  );
  if (!envelope || envelope.slug !== resolved.slug) return null;
  if (resolved.gameId && (envelope.gameId !== resolved.gameId || envelope.gameKind !== resolved.gameKind)) return null;
  return envelope as CompletedGameViewEnvelope<T>;
}

export async function writeCompletedGameIdIndexToStore(
  store: PublicProjectionStore,
  game: GameProjectionSource,
): Promise<void> {
  if (game.status === "completed") await writeGameIdIndex(store, game);
}

export async function writeCompletedGameViewToStore<T>(
  db: DrizzleDB,
  store: PublicProjectionStore,
  game: GameProjectionSource,
  view: CompletedGameViewName,
  payload: T,
  now = new Date(),
  options: GameProjectionWriteOptions = {},
): Promise<boolean> {
  if (store.backend === "disabled") return false;
  if (
    game.status !== "completed"
    || !isOrdinaryGameKind(game.gameKind)
    || Boolean(game.hiddenAt)
    || storedGameVisibility(game.config) !== "public"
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
      || fresh.status !== "completed"
      || Boolean(fresh.hiddenAt)
      || storedGameVisibility(fresh.config) !== "public"
      || !isValidProjectionSlug(fresh.slug)
      || !isOrdinaryGameKind(fresh.gameKind)
    ) {
      return false;
    }
    const envelope: CompletedGameViewEnvelope<T> = {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      gameId: fresh.id,
      slug: fresh.slug,
      gameKind: fresh.gameKind,
      status: "completed",
      visibility: "public",
      payload,
    };
    return publishGameProjection(store, fresh, GAME_PROJECTION_KEYS.completedGameView(fresh.slug, view), envelope, options);
  });
}

/**
 * Atomically merges entries into a map-valued completed-game view projection
 * (such as `werewolf-characters`, `card-portraits`, or `visual-artifacts`)
 * inside the per-game advisory lock (`withGameProjectionLock`), re-reading the
 * latest S3 snapshot after acquiring the lock so concurrent cache-miss requests
 * for sibling players/artifacts never clobber one another.
 */
export async function mergeCompletedGameViewMapToStore<V>(
  db: DrizzleDB,
  store: PublicProjectionStore,
  game: GameProjectionSource,
  view: CompletedGameViewName,
  mergeEntries: (
    existing: Record<string, V>,
    tx: DrizzleDB,
  ) => Record<string, V> | null | Promise<Record<string, V> | null>,
  now = new Date(),
  options: GameProjectionWriteOptions = {},
): Promise<boolean> {
  if (store.backend === "disabled") return false;
  if (
    game.status !== "completed"
    || !isOrdinaryGameKind(game.gameKind)
    || Boolean(game.hiddenAt)
    || storedGameVisibility(game.config) !== "public"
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
      || fresh.status !== "completed"
      || Boolean(fresh.hiddenAt)
      || storedGameVisibility(fresh.config) !== "public"
      || !isValidProjectionSlug(fresh.slug)
      || !isOrdinaryGameKind(fresh.gameKind)
    ) {
      return false;
    }
    const viewKey = GAME_PROJECTION_KEYS.completedGameView(fresh.slug, view);
    const read = await readJsonForMerge(store, viewKey, isCompletedGameViewEnvelope, options.strictWrite);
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
    const envelope: CompletedGameViewEnvelope<Record<string, V>> = {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      gameId: fresh.id,
      slug: fresh.slug,
      gameKind: fresh.gameKind,
      status: "completed",
      visibility: "public",
      payload: merged,
    };
    return publishGameProjection(store, fresh, viewKey, envelope, options);
  });
}

/**
 * Serializes a completed-game view cache-miss build + S3 persistence under the
 * per-game advisory lock (`withGameProjectionLock`).
 *
 * Ordinary S3 cache hits bypass PostgreSQL entirely and never call this helper.
 * Building the payload inside the per-game advisory lock guarantees that neither
 * a concurrent hide (`game_hidden`), nor a replacement visual/audio/cut/episode/
 * media publication (`game_changed`), nor an account/agent visibility change
 * (`player_visibility_changed`, `agent_visibility_changed`) can be overwritten
 * by an older precomputed payload.
 */
export async function buildAndWriteCompletedGameViewToStore<T>(
  db: DrizzleDB,
  store: PublicProjectionStore,
  game: GameProjectionSource,
  view: CompletedGameViewName,
  build: (tx: DrizzleDB) => Promise<{ payload: T; shouldCache?: boolean; additionalViews?: readonly CompletedGameViewName[] }>,
  now = new Date(),
  options: GameProjectionWriteOptions = {},
): Promise<T> {
  if (
    store.backend === "disabled"
    || game.status !== "completed"
    || !isOrdinaryGameKind(game.gameKind)
    || Boolean(game.hiddenAt)
    || storedGameVisibility(game.config) !== "public"
    || !isValidProjectionSlug(game.slug)
  ) {
    const built = await build(db);
    return built.payload;
  }

  return withGameProjectionLock(db, game.id, async (tx) => {
    const txDb = tx as unknown as DrizzleDB;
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
    const built = await build(txDb);
    if (
      built.shouldCache === false
      || !fresh
      || !isViewerGame(fresh)
      || fresh.status !== "completed"
      || Boolean(fresh.hiddenAt)
      || storedGameVisibility(fresh.config) !== "public"
      || !isValidProjectionSlug(fresh.slug)
      || !isOrdinaryGameKind(fresh.gameKind)
    ) {
      return built.payload;
    }
    const envelope: CompletedGameViewEnvelope<T> = {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      gameId: fresh.id,
      slug: fresh.slug,
      gameKind: fresh.gameKind,
      status: "completed",
      visibility: "public",
      payload: built.payload,
    };
    const targetViews = new Set<CompletedGameViewName>([view, ...(built.additionalViews ?? [])]);
    const keys = [...targetViews].map((name) => GAME_PROJECTION_KEYS.completedGameView(fresh.slug, name));
    await publishGameProjection(store, fresh, keys, envelope, options);
    return built.payload;
  });
}

/**
 * Settled public postgame media statuses safe to cache in S3.
 *
 * `waiting_inputs` is idle until an input (audio/visual/cut) changes — and every
 * transition out of `waiting_inputs` in `postgame-media-coordinator` /
 * `postgame-media-worker` fires a targeted `game_changed` refresh under
 * `withGameProjectionLock`, so caching `waiting_inputs` cannot pin stale state
 * while preventing ancient/ineligible completed games from waking Aurora.
 */
export function isCacheableCompletedPostgameMediaStatus(status: string): boolean {
  return (
    status === "ready"
    || status === "failed"
    || status === "waiting_music"
    || status === "waiting_inputs"
    || status === "not_requested"
  );
}

export function isCacheableCompletedEpisodePreview(preview: {
  episode: { status: string };
  media: { status: string };
}): boolean {
  return (
    preview.episode.status !== "queued"
    && preview.episode.status !== "generating"
    && isCacheableCompletedPostgameMediaStatus(preview.media.status)
  );
}

export function isCacheableCompletedGameResults(result: {
  ok: boolean;
  status?: string;
  retrospective?: { status?: string };
}): boolean {
  if (result.ok) {
    const retroStatus = result.retrospective?.status;
    return (
      !retroStatus
      || retroStatus === "completed"
      || retroStatus === "unavailable"
      || retroStatus === "not_applicable"
    );
  }
  return result.status === "unavailable";
}
