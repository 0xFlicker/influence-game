import { PROFILE_PROJECTION_KEYS } from "../keys.js";
import type { PublicProjectionStore } from "../store/contract.js";
import { tryStoreGetJson } from "../store/json.js";
import { isPublicPlayerHandlePointer } from "./validation.js";

export async function deleteStoreKeyBestEffort(
  store: PublicProjectionStore,
  key: string,
): Promise<void> {
  if (store.backend === "disabled") return;
  try {
    await store.delete(key);
  } catch (error) {
    console.warn("[public-projections] Stale profile pointer cleanup failed", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function deleteHandlePointerIfOwned(
  store: PublicProjectionStore,
  handle: string,
  expectedPublicId: string | null,
  del: (key: string) => Promise<void>,
): Promise<void> {
  const handleKey = PROFILE_PROJECTION_KEYS.playerHandlePointer(handle);
  if (expectedPublicId) {
    const existing = await tryStoreGetJson(store, handleKey, isPublicPlayerHandlePointer);
    if (existing && existing.publicId !== expectedPublicId) {
      return;
    }
  }
  await del(handleKey);
}

/** The source pointer controls visibility. A failed derivative sweep must not block live reads. */
export async function purgeArtworkCacheBestEffort(
  store: PublicProjectionStore,
  agentId: string,
): Promise<number> {
  if (store.backend === "disabled" || !store.deletePrefix) return 0;
  const prefix = PROFILE_PROJECTION_KEYS.agentArtworkCachePrefix(agentId);
  try {
    return await store.deletePrefix(prefix);
  } catch (error) {
    console.warn("[public-projections] Artwork derivative cache purge failed", {
      prefix,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}
