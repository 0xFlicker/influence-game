import { type HouseGameKind, isOrdinaryGameKind } from "@influence/engine/game-availability";
import { isUuidShapedPublicIdentity } from "../../../lib/public-player-identity.js";
import { storedGameVisibility } from "../../game-visibility.js";
import { GAME_PROJECTION_KEYS } from "../keys.js";
import { isValidProjectionSlug, type PublicProjectionStore } from "../store/contract.js";
import { tryStoreGetJson } from "../store/json.js";

export interface GameProjectionSource {
  id: string;
  slug: string;
  gameKind: string;
  status: string;
  hiddenAt: string | null;
  config: string;
}

type IndexKind = "completed" | "idle";

interface GamePointer {
  schemaVersion: 1;
  gameId: string;
  slug: string;
  gameKind: HouseGameKind;
  status?: "waiting" | "cancelled";
}

export function gameIndexKey(kind: IndexKind, gameId: string): string {
  return kind === "completed"
    ? GAME_PROJECTION_KEYS.completedGameIdIndex(gameId)
    : GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId);
}

export function isGamePointer(value: unknown, kind: IndexKind, gameId: string): value is GamePointer {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const pointer = value as Record<string, unknown>;
  return (
    pointer.schemaVersion === 1
    && typeof pointer.gameId === "string"
    && pointer.gameId.toLowerCase() === gameId.toLowerCase()
    && typeof pointer.slug === "string"
    && isValidProjectionSlug(pointer.slug)
    && isOrdinaryGameKind(pointer.gameKind)
    && (kind === "completed"
      ? pointer.status === undefined
      : pointer.status === "waiting" || pointer.status === "cancelled")
  );
}

/** A read can miss. Revocation must distinguish an unreadable pointer from an absent one. */
export async function resolveGameSlugFromStore(
  store: PublicProjectionStore,
  idOrSlug: string,
  kind: IndexKind,
): Promise<{ slug: string; gameId?: string; gameKind?: HouseGameKind } | null> {
  const value = idOrSlug.trim();
  if (!isUuidShapedPublicIdentity(value)) return isValidProjectionSlug(value) ? { slug: value } : null;
  return tryStoreGetJson(store, gameIndexKey(kind, value), (entry): entry is GamePointer =>
    isGamePointer(entry, kind, value),
  );
}

/** Called under the game lock. Only UUIDs have a separate lookup key. */
export async function writeGameIdIndex(
  store: PublicProjectionStore,
  game: GameProjectionSource,
): Promise<boolean> {
  if (
    store.backend === "disabled"
    || !isValidProjectionSlug(game.slug)
    || !isOrdinaryGameKind(game.gameKind)
    || game.hiddenAt
    || storedGameVisibility(game.config) !== "public"
    || (game.status !== "completed" && game.status !== "waiting" && game.status !== "cancelled")
  ) return false;
  if (!isUuidShapedPublicIdentity(game.id)) return true;

  const key = gameIndexKey(game.status === "completed" ? "completed" : "idle", game.id);
  const pointer: GamePointer = {
    schemaVersion: 1,
    gameId: game.id,
    slug: game.slug,
    gameKind: game.gameKind,
    ...(game.status !== "completed" && { status: game.status }),
  };
  await store.put(key, JSON.stringify(pointer));
  return true;
}

export interface GameProjectionWriteOptions {
  /** Workers retry failures. Live requests can still serve the database result. */
  strictWrite?: boolean;
  /** Track only documents whose publication finished successfully. */
  onWritten?: (keys: readonly string[]) => void;
}

/**
 * Verify the ID lookup before publishing anything by slug. A failed upload may
 * leave a lookup with no document, which reads as a miss. The reverse would make
 * an ID-only hide unable to revoke a public document after its row is deleted.
 * Hold the game lock until every alias has settled, including on partial failure.
 */
export async function publishGameProjection(
  store: PublicProjectionStore,
  game: GameProjectionSource,
  key: string | readonly string[],
  snapshot: unknown,
  options: GameProjectionWriteOptions = {},
): Promise<boolean> {
  const keys = typeof key === "string" ? [key] : key;
  const body = JSON.stringify(snapshot);
  try {
    if (!await writeGameIdIndex(store, game)) return false;
    const writes = await Promise.allSettled(keys.map(async (alias) => store.put(alias, body)));
    const failure = writes.find((write) => write.status === "rejected");
    if (failure) throw failure.reason;
  } catch (error) {
    if (options.strictWrite) throw error;
    console.warn("[public-projections] Game cache write failed; serving live response", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
  options.onWritten?.(keys);
  return true;
}
