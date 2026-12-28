import { type PublicProjectionStore, computeProjectionEtag } from "./contract.js";

/** Invalid or missing documents are misses. Storage failures must abort merges and purges. */
export async function storeGetJsonStrict<T>(
  store: PublicProjectionStore,
  key: string,
  validate: (parsed: unknown) => parsed is T,
): Promise<T | null> {
  if (store.backend === "disabled") return null;
  const entry = await store.get(key);
  if (!entry) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.body);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
  return validate(parsed) ? parsed : null;
}

/** A failed GET cannot authorize replacing a map whose existing slots are unknown. */
export async function readJsonForMerge<T>(
  store: PublicProjectionStore,
  key: string,
  validate: (parsed: unknown) => parsed is T,
  strictWrite = false,
): Promise<{ canMerge: true; current: T | null } | { canMerge: false }> {
  try {
    return { canMerge: true, current: await storeGetJsonStrict(store, key, validate) };
  } catch (error) {
    if (strictWrite) throw error;
    console.warn("[public-projections] Snapshot read failed; skipping cache merge", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return { canMerge: false };
  }
}

/** Read-through only. The caller can rebuild from the database on a failed GET. */
export async function tryStoreGetJson<T>(
  store: PublicProjectionStore,
  key: string,
  validate: (parsed: unknown) => parsed is T,
): Promise<T | null> {
  try {
    return await storeGetJsonStrict(store, key, validate);
  } catch (error) {
    console.warn("[public-projections] Snapshot read failed; falling back to database", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Live responses may survive a failed cache fill. Transition writers use store.put directly. */
export async function tryStorePutJson(
  store: PublicProjectionStore,
  key: string,
  payload: unknown,
): Promise<{ body: string; etag: string }> {
  const body = JSON.stringify(payload);
  if (store.backend !== "disabled") {
    try {
      const { etag } = await store.put(key, body);
      return { body, etag };
    } catch (error) {
      console.warn("[public-projections] Snapshot write failed; continuing with live response", {
        key,
        backend: store.backend,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { body, etag: computeProjectionEtag(body) };
}
