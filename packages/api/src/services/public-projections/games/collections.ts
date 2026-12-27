import { enabledGameKinds } from "@influence/engine/game-availability";
import { eq } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { type PublicGamesPageResult, readPublicGamesPage } from "../../../routes/public-games-page.js";
import type { PublicSeasonIdentity } from "../../season-read-model.js";
import { jsonProjection, type ProjectionStoreReadOptions, type ProjectionReadResult } from "../contracts.js";
import { GAME_PROJECTION_KEYS, PROJECTION_KEYS } from "../keys.js";
import { withSnapshotProjectionLock } from "../locks.js";
import { type PublicProjectionStore, isValidProjectionSlug } from "../store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "../store/json.js";
import { slicePublicGamesCatalogForPage } from "./catalog-pages.js";
import { tryReadPublicGamesCatalogFromStore, buildPublicGamesCatalogSnapshot } from "./catalog.js";
import { isPublicGamesPageStaleForActiveInfluence } from "./freshness.js";
import { isGamesOverviewSnapshot, isGamesCollectionSnapshot } from "./page-validation.js";

// ---------------------------------------------------------------------------
// Canonical Public Games Collection First Pages
// ---------------------------------------------------------------------------

export interface PublicGamesCollectionSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  collectionKey: string;
  page: PublicGamesPageResult;
}

const SUPPORTED_PAGE_FIELDS = new Set([
  "kind",
  "status",
  "collection",
  "season",
  "category",
  "excludeSeason",
  "limit",
  "cursor",
]);

/**
 * Maps canonical cursor-less `/api/public-games/page` queries (every
 * crawlable `/games/*` collection URL) to a bounded S3 collection key.
 */
export function canonicalPublicGamesCollectionKey(searchParams: URLSearchParams): string | null {
  for (const key of searchParams.keys()) {
    if (!SUPPORTED_PAGE_FIELDS.has(key) || searchParams.getAll(key).length !== 1) return null;
  }
  if (searchParams.has("cursor") || searchParams.has("excludeSeason")) return null;

  const kind = searchParams.get("kind") ?? "all";
  const status = searchParams.get("status") ?? "all";
  const collection = searchParams.get("collection") ?? "all";
  const season = searchParams.get("season");
  const category = searchParams.get("category") ?? "all";
  const limit = searchParams.get("limit") ?? "20";

  if (limit !== "20") return null;

  const enabled = enabledGameKinds();
  const influenceEnabled = enabled.includes("influence");
  const werewolfEnabled = enabled.includes("werewolf");

  if (collection === "public" && !season && status === "all" && category === "all") {
    if (kind === "influence" && influenceEnabled) return "public-influence";
  }
  if (collection === "all" && !season && status === "waiting" && category === "all") {
    if (kind === "all") return "open-all";
    if (kind === "influence" && influenceEnabled) return "open-influence";
    if (kind === "werewolf" && werewolfEnabled) return "open-werewolf";
  }
  if (collection === "all" && !season && status === "all" && category === "all") {
    if (kind === "influence" && influenceEnabled) return "type-influence";
    if (kind === "werewolf" && werewolfEnabled) return "type-werewolf";
    if (kind === "all") return "all-default";
  }
  if (
    collection === "season"
    && season
    && isValidProjectionSlug(season)
    && status === "all"
    && category === "all"
    && kind === "influence"
    && influenceEnabled
  ) {
    return `season-influence-${season}`;
  }

  return null;
}

export function defaultCanonicalCollectionSpecs(
  seasons: readonly PublicSeasonIdentity[],
): Array<{ key: string; params: URLSearchParams }> {
  const enabled = enabledGameKinds();
  const specs: Array<{ key: string; params: URLSearchParams }> = [
    {
      key: "open-all",
      params: new URLSearchParams({
        kind: "all",
        collection: "all",
        status: "waiting",
        category: "all",
        limit: "20",
      }),
    },
    {
      key: "all-default",
      params: new URLSearchParams({
        kind: "all",
        collection: "all",
        status: "all",
        category: "all",
        limit: "20",
      }),
    },
  ];
  if (enabled.includes("influence")) {
    specs.push(
      {
        key: "public-influence",
        params: new URLSearchParams({
          kind: "influence",
          collection: "public",
          status: "all",
          category: "all",
          limit: "20",
        }),
      },
      {
        key: "open-influence",
        params: new URLSearchParams({
          kind: "influence",
          collection: "all",
          status: "waiting",
          category: "all",
          limit: "20",
        }),
      },
      {
        key: "type-influence",
        params: new URLSearchParams({
          kind: "influence",
          collection: "all",
          status: "all",
          category: "all",
          limit: "20",
        }),
      },
    );
    for (const season of seasons) {
      if (isValidProjectionSlug(season.id)) {
        specs.push({
          key: `season-influence-${season.id}`,
          params: new URLSearchParams({
            kind: "influence",
            collection: "season",
            season: season.id,
            status: "all",
            category: "all",
            limit: "20",
          }),
        });
      }
    }
  }
  if (enabled.includes("werewolf")) {
    specs.push(
      {
        key: "open-werewolf",
        params: new URLSearchParams({
          kind: "werewolf",
          collection: "all",
          status: "waiting",
          category: "all",
          limit: "20",
        }),
      },
      {
        key: "type-werewolf",
        params: new URLSearchParams({
          kind: "werewolf",
          collection: "all",
          status: "all",
          category: "all",
          limit: "20",
        }),
      },
    );
  }
  return specs;
}

export async function refreshPublicGamesCollectionSnapshots(
  db: DrizzleDB,
  store: PublicProjectionStore,
  seasons: readonly PublicSeasonIdentity[],
  now = new Date(),
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  const specs = defaultCanonicalCollectionSpecs(seasons);
  const updated: string[] = [];
  await Promise.all(
    specs.map(async ({ key, params }) => {
      const storageKey = GAME_PROJECTION_KEYS.gamesCollection(key);
      await withSnapshotProjectionLock(db, `collection:${key}`, async (tx) => {
        const page = await readPublicGamesPage(tx as unknown as DrizzleDB, params);
        const snapshot: PublicGamesCollectionSnapshot = {
          schemaVersion: 1,
          generatedAt: now.toISOString(),
          collectionKey: key,
          page,
        };
        await store.put(storageKey, JSON.stringify(snapshot));
      });
      updated.push(storageKey);
    }),
  );
  return updated;
}

function normalizedOverviewLookupKey(searchParams: URLSearchParams): string | null {
  if (searchParams.has("cursor")) return null;
  const limit = searchParams.get("limit");
  if (limit !== "8") return null;
  const status = searchParams.get("status") ?? "nonwaiting";
  const category = searchParams.get("category") ?? "all";
  const kind = searchParams.get("kind") ?? "all";
  const collection = searchParams.get("collection") ?? "all";
  const season = searchParams.get("season");
  const excludeSeason = searchParams.get("excludeSeason");
  const rebuilt = new URLSearchParams({
    status,
    category,
    limit: "8",
    kind,
    collection,
  });
  if (season) rebuilt.set("season", season);
  if (excludeSeason) rebuilt.set("excludeSeason", excludeSeason);
  return rebuilt.toString();
}

export async function readPublicGamesPageSnapshot(
  db: DrizzleDB,
  searchParams: URLSearchParams,
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicGamesPageResult>> {
  const { store } = options;
  const nowMs = (options.now?.() ?? new Date()).getTime();

  // 1. Check whether this matches one of the pre-built `/games` overview shelves.
  const overviewLookup = normalizedOverviewLookupKey(searchParams);
  if (overviewLookup) {
    const overview = await tryStoreGetJson(store, PROJECTION_KEYS.gamesOverviewDefault, isGamesOverviewSnapshot);
    const matched = overview?.pages[overviewLookup];
    if (matched && !isPublicGamesPageStaleForActiveInfluence(overview?.generatedAt, matched, nowMs)) {
      return jsonProjection(matched, { source: "hit", dbState: "bypassed", cacheablePublic: true });
    }
  }

  // 2. Check whether this matches a canonical cursor-less collection page.
  const collectionKey = canonicalPublicGamesCollectionKey(searchParams);
  if (collectionKey) {
    const cached = await tryStoreGetJson(
      store,
      GAME_PROJECTION_KEYS.gamesCollection(collectionKey),
      isGamesCollectionSnapshot,
    );
    if (cached && !isPublicGamesPageStaleForActiveInfluence(cached.generatedAt, cached.page, nowMs)) {
      return jsonProjection(cached.page, { source: "hit", dbState: "bypassed", cacheablePublic: true });
    }
  }

  // 3. Check the unified S3 public games catalog (serves ANY filter, status, limit, or cursor page with 0 DB queries!).
  const catalog = await tryReadPublicGamesCatalogFromStore(store, nowMs);
  if (catalog) {
    const page = slicePublicGamesCatalogForPage(catalog, searchParams);
    return jsonProjection(page, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }

  // 4. Cache miss: wake DB once, query PostgreSQL, and populate collection or catalog cache.
  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  if (collectionKey && store.backend !== "disabled") {
    return withSnapshotProjectionLock(db, `collection:${collectionKey}`, async (tx) => {
      const page = await readPublicGamesPage(tx as unknown as DrizzleDB, searchParams);
      let persistCollectionKey: string | null = collectionKey;
      if (persistCollectionKey.startsWith("season-influence-")) {
        const requestedSeasonId = searchParams.get("season")?.trim();
        if (!requestedSeasonId) {
          persistCollectionKey = null;
        } else {
          const [existingSeason] = await tx
            .select({ id: schema.seasons.id })
            .from(schema.seasons)
            .where(eq(schema.seasons.id, requestedSeasonId))
            .limit(1);
          if (!existingSeason) {
            persistCollectionKey = null;
          }
        }
      }
      if (persistCollectionKey) {
        const snapshot: PublicGamesCollectionSnapshot = {
          schemaVersion: 1,
          generatedAt: (options.now?.() ?? new Date()).toISOString(),
          collectionKey: persistCollectionKey,
          page,
        };
        await tryStorePutJson(
          store,
          GAME_PROJECTION_KEYS.gamesCollection(persistCollectionKey),
          snapshot,
        );
      }
      return jsonProjection(page, { source: "miss", dbState, cacheablePublic: Boolean(persistCollectionKey) });
    });
  }

  if (store.backend !== "disabled") {
    const now = options.now?.() ?? new Date();
    const catalog = await withSnapshotProjectionLock(db, "games-catalog", async (tx) => {
      const snapshot = await buildPublicGamesCatalogSnapshot(tx as unknown as DrizzleDB, now);
      await tryStorePutJson(store, GAME_PROJECTION_KEYS.gamesCatalog, snapshot);
      return snapshot;
    });
    const page = slicePublicGamesCatalogForPage(catalog, searchParams);
    return jsonProjection(page, { source: "miss", dbState, cacheablePublic: true });
  }

  const page = await readPublicGamesPage(db, searchParams);
  return jsonProjection(page, { source: "miss", dbState, cacheablePublic: false });
}
