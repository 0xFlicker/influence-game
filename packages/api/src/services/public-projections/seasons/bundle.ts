import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { DrizzleDB } from "../../../db/index.js";
import { jsonProjection, type ReadProjectionOptions, type ProjectionReadResult } from "../contracts.js";
import { PROJECTION_KEYS } from "../keys.js";
import { withSnapshotProjectionLock } from "../locks.js";
import type { PublicSeasonBundleSnapshot, PublicSeasonsIndexSnapshot } from "../snapshots.js";
import { activePublicProjectionStore } from "../store/active.js";
import {
  isValidProjectionSlug,
  type PublicProjectionStore,
} from "../store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "../store/json.js";
import {
  isSeasonBundleExpiredByAdmissionBoundary,
  applyFreshSeasonBundleClock,
  buildPublicSeasonBundleSnapshot,
} from "./build.js";
import { tryReadPublicSeasonsIndexFromStore } from "./index-snapshot.js";
import { buildSeasonReceiptTotalsSnapshot } from "./receipts.js";

function isSeasonBundleSnapshot(value: unknown): value is PublicSeasonBundleSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === 2
    && Array.isArray(record.seasons)
    && Array.isArray(record.games)
    && record.games.every((game) => isOrdinaryGameKind(game?.gameKind))
    && (
      record.gamesNextCursor === undefined
      || record.gamesNextCursor === null
      || typeof record.gamesNextCursor === "string"
    )
    && Array.isArray(record.championships)
    && Boolean(record.publicQueue && typeof record.publicQueue === "object")
  );
}

export async function tryReadPublicSeasonBundleFromStore(
  seasonSlug: string,
  options: Pick<ReadProjectionOptions, "store"> = {},
): Promise<PublicSeasonBundleSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled" || !isValidProjectionSlug(seasonSlug)) return null;
  // Validate seasons/index.json BEFORE reading the by-slug bundle so concurrent
  // index republication can never validate bundle bytes captured before purge.
  const seasonsIndex = await tryReadPublicSeasonsIndexFromStore({ store });
  if (!seasonsIndex || !seasonsIndex.seasons.some((season) => season.slug === seasonSlug)) {
    return null;
  }
  const cached = await store.get(PROJECTION_KEYS.seasonBundleBySlug(seasonSlug));
  if (!cached) return null;
  try {
    const parsed: unknown = JSON.parse(cached.body);
    return isSeasonBundleSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Resolves a public season bundle from S3 by either slug OR UUID without
 * waking PostgreSQL. Reads and validates `seasons/index.json` BEFORE reading
 * `seasons/by-slug/<slug>.json` so a concurrent index rebuild can never
 * validate stale bundle bytes fetched prior to purge.
 */
export async function tryReadPublicSeasonBundleByIdOrSlugFromStore(
  idOrSlug: string,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<PublicSeasonBundleSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") return null;
  const trimmed = idOrSlug.trim();
  if (!trimmed) return null;
  const now = options.now?.() ?? new Date();

  const seasonsIndex = await tryReadPublicSeasonsIndexFromStore({ store });
  if (!seasonsIndex) return null;
  const matched = seasonsIndex.seasons.find(
    (season) => season.id === trimmed || season.slug === trimmed,
  );
  if (!matched || !isValidProjectionSlug(matched.slug)) return null;

  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.seasonBundleBySlug(matched.slug),
    isSeasonBundleSnapshot,
  );
  if (!cached || isSeasonBundleExpiredByAdmissionBoundary(cached, now.getTime())) {
    return null;
  }
  const resolved = applyFreshSeasonBundleClock(cached, now);
  if (
    resolved.dashboard
    && (resolved.dashboard.season.id === trimmed || resolved.dashboard.season.slug === trimmed)
  ) {
    return resolved;
  }
  return null;
}

export async function readPublicSeasonBundleSnapshot(
  db: DrizzleDB,
  requestedSlug?: string | null,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicSeasonBundleSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const now = options.now?.() ?? new Date();
  const trimmedSlug = requestedSlug?.trim() || null;

  const hitResult = (
    cached: PublicSeasonBundleSnapshot,
  ): ProjectionReadResult<PublicSeasonBundleSnapshot> => {
    const fresh = applyFreshSeasonBundleClock(cached, now);
    return jsonProjection(fresh, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  };

  const readValidBundle = async (key: string): Promise<PublicSeasonBundleSnapshot | null> => {
    const cached = await tryStoreGetJson(store, key, isSeasonBundleSnapshot);
    if (!cached || isSeasonBundleExpiredByAdmissionBoundary(cached, now.getTime())) {
      return null;
    }
    return cached;
  };

  // Validate seasons/index.json BEFORE fetching either default or by-slug
  // bundles so a concurrent index rebuild can never validate pre-purge bytes.
  const seasonsIndex = await tryReadPublicSeasonsIndexFromStore({ store });
  if (seasonsIndex) {
    if (!trimmedSlug) {
      const cached = await readValidBundle(PROJECTION_KEYS.seasonsDefaultBundle);
      if (cached) return hitResult(cached);
    } else {
      const matched = seasonsIndex.seasons.find(
        (season) => season.id === trimmedSlug || season.slug === trimmedSlug,
      );
      if (matched) {
        if (isValidProjectionSlug(matched.slug)) {
          const cached = await readValidBundle(PROJECTION_KEYS.seasonBundleBySlug(matched.slug));
          if (cached) return hitResult(cached);
        }
      } else {
        const cachedDefault = await readValidBundle(PROJECTION_KEYS.seasonsDefaultBundle);
        if (cachedDefault) return hitResult(cachedDefault);
      }
    }
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const built = await buildAndPersistPublicSeasonBundleSnapshot(db, trimmedSlug, store, now);

  return jsonProjection(built.snapshot, { source: "miss", dbState, cacheablePublic: true });
}

async function buildAndPersistPublicSeasonBundleSnapshot(
  db: DrizzleDB,
  trimmedSlug: string | null,
  store: PublicProjectionStore,
  now: Date,
) {
  const buildAndPersist = async (readDb: DrizzleDB) => {
    const built = await buildPublicSeasonBundleSnapshot(readDb, trimmedSlug, { now });
    const selectedSlug = built.snapshot.selectedSlug;
    const shouldWriteSelectedSlug = Boolean(
      selectedSlug
      && (built.matchedRequestedSlug || built.isDefaultSeason || !trimmedSlug)
      && isValidProjectionSlug(selectedSlug),
    );
    const receiptTotals =
      shouldWriteSelectedSlug && built.snapshot.dashboard?.season.id && selectedSlug
        ? await buildSeasonReceiptTotalsSnapshot(
            readDb,
            built.snapshot.dashboard.season.id,
            selectedSlug,
            now,
          )
        : null;

    if (store.backend === "disabled") return built;

    // Start storage mutations only after all fallible database reads finish so no
    // in-flight write can outlive the "season-bundle" advisory lock on query error.
    // Always purge target canonical keys before replacing them, and if
    // seasons/index.json was absent, purge all other unvalidated season bundles
    // BEFORE publishing the refreshed index so neither concurrent readers nor
    // cross-season lookups can observe stale dashboards.
    const selectedSlugKey =
      shouldWriteSelectedSlug && selectedSlug
        ? PROJECTION_KEYS.seasonBundleBySlug(selectedSlug)
        : null;
    const receiptTotalsKey =
      shouldWriteSelectedSlug && selectedSlug
        ? PROJECTION_KEYS.seasonReceiptTotalsBySlug(selectedSlug)
        : null;
    const bundleBody = JSON.stringify(built.snapshot);

    const hadSeasonsIndex = (await tryReadPublicSeasonsIndexFromStore({ store })) !== null;
    const targetPreDeleteKeys = new Set<string>();
    if (selectedSlugKey) targetPreDeleteKeys.add(selectedSlugKey);
    if (receiptTotalsKey) targetPreDeleteKeys.add(receiptTotalsKey);
    if (built.isDefaultSeason) targetPreDeleteKeys.add(PROJECTION_KEYS.seasonsDefaultBundle);

    const otherUnvalidatedKeys = new Set<string>();
    if (!hadSeasonsIndex) {
      if (!built.isDefaultSeason) {
        otherUnvalidatedKeys.add(PROJECTION_KEYS.seasonsDefaultBundle);
      }
      for (const season of built.snapshot.seasons) {
        if (!isValidProjectionSlug(season.slug)) continue;
        const slugKey = PROJECTION_KEYS.seasonBundleBySlug(season.slug);
        if (!targetPreDeleteKeys.has(slugKey)) otherUnvalidatedKeys.add(slugKey);
        const totalsKey = PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug);
        if (!targetPreDeleteKeys.has(totalsKey)) otherUnvalidatedKeys.add(totalsKey);
      }
    }

    const targetDeleteStatus = new Map<string, boolean>();
    if (targetPreDeleteKeys.size > 0) {
      const targetKeys = [...targetPreDeleteKeys];
      const targetDeleteResults = await Promise.allSettled(
        targetKeys.map((key) => store.delete(key)),
      );
      for (let i = 0; i < targetKeys.length; i += 1) {
        targetDeleteStatus.set(targetKeys[i]!, targetDeleteResults[i]!.status === "fulfilled");
      }
    }
    let canonicalWriteSucceeded = true;
    if (otherUnvalidatedKeys.size > 0) {
      const otherDeleteResults = await Promise.allSettled(
        [...otherUnvalidatedKeys].map((key) => store.delete(key)),
      );
      if (!otherDeleteResults.every((result) => result.status === "fulfilled")) {
        canonicalWriteSucceeded = false;
      }
    }

    if (selectedSlugKey) {
      try {
        await store.put(selectedSlugKey, bundleBody);
      } catch {
        canonicalWriteSucceeded = false;
        await Promise.allSettled([
          store.delete(selectedSlugKey),
          ...(receiptTotalsKey ? [store.delete(receiptTotalsKey)] : []),
        ]);
      }
    }
    if (built.isDefaultSeason) {
      if (canonicalWriteSucceeded) {
        try {
          await store.put(PROJECTION_KEYS.seasonsDefaultBundle, bundleBody);
        } catch {
          canonicalWriteSucceeded = false;
          await Promise.allSettled([store.delete(PROJECTION_KEYS.seasonsDefaultBundle)]);
        }
      } else {
        await Promise.allSettled([store.delete(PROJECTION_KEYS.seasonsDefaultBundle)]);
      }
    }
    if (receiptTotalsKey && canonicalWriteSucceeded) {
      if (receiptTotals) {
        try {
          await store.put(receiptTotalsKey, JSON.stringify(receiptTotals));
        } catch {
          const preDeleteSucceeded = targetDeleteStatus.get(receiptTotalsKey) === true;
          const cleanupDeleteResults = await Promise.allSettled([store.delete(receiptTotalsKey)]);
          const cleanupDeleteSucceeded = cleanupDeleteResults[0]?.status === "fulfilled";
          if (!preDeleteSucceeded && !cleanupDeleteSucceeded) {
            // Stale receipt totals could not be overwritten or confirmed deleted;
            // withhold seasons/index.json so stale points cannot become readable.
            canonicalWriteSucceeded = false;
          }
        }
      } else if (targetDeleteStatus.get(receiptTotalsKey) !== true) {
        const cleanupDeleteResults = await Promise.allSettled([store.delete(receiptTotalsKey)]);
        if (cleanupDeleteResults[0]?.status !== "fulfilled") {
          canonicalWriteSucceeded = false;
        }
      }
    }
    if (canonicalWriteSucceeded) {
      await tryStorePutJson(store, PROJECTION_KEYS.seasonsIndex, {
        schemaVersion: 1,
        generatedAt: now.toISOString(),
        seasons: built.snapshot.seasons,
      } satisfies PublicSeasonsIndexSnapshot);
    } else {
      await Promise.allSettled([store.delete(PROJECTION_KEYS.seasonsIndex)]);
    }
    return built;
  };
  return store.backend !== "disabled"
    ? withSnapshotProjectionLock(db, "season-bundle", (tx) =>
        buildAndPersist(tx as unknown as DrizzleDB),
      )
    : buildAndPersist(db);
}

/**
 * Unconditionally rebuilds and persists a season's canonical slug bundle and
 * `seasons/index.json` under the `"season-bundle"` lock without short-circuiting
 * on any pre-existing cached slug bundle. Used on UUID dashboard and first-page
 * games misses so a missing index can never expose a stale by-slug bundle on
 * subsequent requests.
 */
export async function refreshPublicSeasonBundleSnapshot(
  db: DrizzleDB,
  requestedSlug: string | null,
  options: Pick<ReadProjectionOptions, "store" | "now"> = {},
): Promise<PublicSeasonBundleSnapshot | null> {
  const store = options.store ?? activePublicProjectionStore();
  if (store.backend === "disabled") return null;
  const now = options.now?.() ?? new Date();
  const trimmedSlug = requestedSlug?.trim() ? requestedSlug.trim() : null;
  const built = await buildAndPersistPublicSeasonBundleSnapshot(db, trimmedSlug, store, now);
  return built.snapshot;
}
