import type { DrizzleDB } from "../../../db/index.js";
import { jsonProjection, type ReadProjectionOptions, type ProjectionReadResult } from "../contracts.js";
import { PROJECTION_KEYS } from "../keys.js";
import { withSnapshotProjectionLock } from "../locks.js";
import type { PublicSeasonsIndexSnapshot } from "../snapshots.js";
import { activePublicProjectionStore } from "../store/active.js";
import { computeProjectionEtag, isValidProjectionSlug } from "../store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "../store/json.js";
import { buildPublicSeasonsIndexSnapshot } from "./build.js";

export function isSeasonsIndexSnapshot(value: unknown): value is PublicSeasonsIndexSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schemaVersion === 1 && Array.isArray(record.seasons);
}

export async function tryReadPublicSeasonsIndexFromStore(
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicSeasonsIndexSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  return tryStoreGetJson(store, PROJECTION_KEYS.seasonsIndex, isSeasonsIndexSnapshot);
}

export async function readPublicSeasonsIndexSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicSeasonsIndexSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const cached = await tryReadPublicSeasonsIndexFromStore({ store });
  if (cached) {
    return jsonProjection(cached, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const buildAndPersist = async (readDb: DrizzleDB) => {
    if (store.backend !== "disabled") {
      // Recheck under the "season-bundle" lock so a queued index miss does not
      // evict canonical bundles that a preceding writer just rebuilt and published.
      const existing = await tryReadPublicSeasonsIndexFromStore({ store });
      if (existing) {
        const body = JSON.stringify(existing);
        return { snapshot: existing, body, etag: computeProjectionEtag(body) };
      }
    }
    const snapshot = await buildPublicSeasonsIndexSnapshot(readDb, now);
    const body = JSON.stringify(snapshot);
    const etag = computeProjectionEtag(body);
    if (store.backend === "disabled") {
      return { snapshot, body, etag };
    }
    // When seasons/index.json is missing, any pre-existing by-slug or default
    // bundles in storage are unvalidated. Purge them under the "season-bundle"
    // lock BEFORE publishing the refreshed index so index read-through can never
    // reattach to stale dashboards.
    const unvalidatedKeys = new Set<string>([PROJECTION_KEYS.seasonsDefaultBundle]);
    for (const season of snapshot.seasons) {
      if (isValidProjectionSlug(season.slug)) {
        unvalidatedKeys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
        unvalidatedKeys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
      }
    }
    const deleteResults = await Promise.allSettled(
      [...unvalidatedKeys].map((key) => store.delete(key)),
    );
    if (deleteResults.every((result) => result.status === "fulfilled")) {
      await tryStorePutJson(store, PROJECTION_KEYS.seasonsIndex, snapshot);
    }
    return { snapshot, body, etag };
  };
  const { snapshot, body, etag } = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "season-bundle", (tx) =>
        buildAndPersist(tx as unknown as DrizzleDB),
      )
    : await buildAndPersist(db);
  return {
    data: snapshot,
    body,
    etag,
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}
