import { enabledGameKinds, isOrdinaryGameKind } from "@influence/engine/game-availability";
import { and, inArray, eq, isNotNull, asc, desc, sql } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../db/index.js";
import { readPublicGamesPage } from "../../routes/public-games-page.js";
import { readEpisodePresentations } from "../episode-presentation.js";
import { publicGameFilter } from "../game-visibility.js";
import {
  type PublicHomepageScenesSnapshot,
  isHomepageScenesSnapshot,
  buildPublicHomepageScenesSnapshot,
} from "../homepage-scenes.js";
import { type PublicSeasonIdentity, listPublicSeasons } from "../season-read-model.js";
import { jsonProjection, type ReadProjectionOptions, type ProjectionReadResult } from "./contracts.js";
import { isPublicGamesOverviewStaleForActiveInfluence } from "./games/freshness.js";
import { isGamesOverviewSnapshot } from "./games/page-validation.js";
import { PROJECTION_KEYS } from "./keys.js";
import { withSnapshotProjectionLock } from "./locks.js";
import type { PublicGamesOverviewSnapshot, PublicRecentlyFinishedSnapshot } from "./snapshots.js";
import { activePublicProjectionStore } from "./store/active.js";
import { computeProjectionEtag } from "./store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "./store/json.js";

/**
 * Computes the exact default `/games` overview shelf query strings matching
 * `packages/web/src/app/games/paged-overview-queries.ts`.
 */
export function defaultOverviewShelfQueries(seasons: PublicSeasonIdentity[]): string[] {
  const active = seasons.find((season) => season.status === "active");
  const enabled = enabledGameKinds();
  const influence = enabled.includes("influence");
  const werewolf = enabled.includes("werewolf");
  const common = { status: "nonwaiting", category: "all", limit: "8" };
  const queries: string[] = [];
  const add = (filters: Record<string, string>) => {
    queries.push(new URLSearchParams({ ...common, ...filters }).toString());
  };
  add({ kind: "all", status: "waiting", collection: "all" });
  if (influence && active) {
    add({ kind: "influence", collection: "season", season: active.id });
  }
  if (werewolf) {
    add({ kind: "werewolf", collection: "all" });
  }
  if (influence) {
    add({
      kind: "influence",
      collection: "all",
      ...(active ? { excludeSeason: active.id } : {}),
    });
  }
  return queries;
}

export async function buildPublicGamesOverviewSnapshot(
  db: Pick<DrizzleDB, "select" | "transaction">,
  options: { now?: Date; preloadedSeasons?: PublicSeasonIdentity[] } = {},
): Promise<PublicGamesOverviewSnapshot> {
  const now = options.now ?? new Date();
  const seasons = options.preloadedSeasons ?? (await listPublicSeasons(db));
  const queries = defaultOverviewShelfQueries(seasons);
  const entries = await Promise.all(
    queries.map(async (query) => [query, await readPublicGamesPage(db, new URLSearchParams(query))] as const),
  );
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    seasons,
    pages: Object.fromEntries(entries),
  };
}

export async function buildPublicRecentlyFinishedSnapshot(
  db: Pick<DrizzleDB, "select" | "selectDistinctOn">,
  now = new Date(),
): Promise<PublicRecentlyFinishedSnapshot> {
  const kinds = enabledGameKinds();
  if (!kinds.length) {
    return { schemaVersion: 1, generatedAt: now.toISOString(), games: [] };
  }
  const rows = await db
    .selectDistinctOn([schema.games.gameKind], {
      id: schema.games.id,
      slug: schema.games.slug,
      gameKind: schema.games.gameKind,
      status: schema.games.status,
      seasonId: schema.games.seasonId,
      endedAt: schema.games.endedAt,
    })
    .from(schema.games)
    .where(
      and(
        inArray(schema.games.gameKind, kinds),
        eq(schema.games.status, "completed"),
        isNotNull(schema.games.endedAt),
        publicGameFilter(),
      ),
    )
    .orderBy(
      asc(schema.games.gameKind),
      desc(sql`${schema.games.endedAt}::timestamptz`),
      asc(schema.games.id),
    );
  const episodes = await readEpisodePresentations(db, rows);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    games: rows.flatMap((game) => {
      const episode = episodes.get(game.id);
      if (!episode || !isOrdinaryGameKind(game.gameKind)) return [];
      return [{
        id: game.id,
        slug: game.slug,
        gameKind: game.gameKind,
        completedAt: game.endedAt,
        title: episode.title,
        cast: episode.cast.slice(0, 4).map((member) => ({
          id: member.id,
          name: member.name,
          avatarUrl: member.avatarUrl ?? null,
          personaKey: member.personaKey ?? null,
        })),
      }];
    }),
  };
}

function isRecentlyFinishedSnapshot(value: unknown): value is PublicRecentlyFinishedSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schemaVersion === 1 && Array.isArray(record.games)
    && record.games.every((game) => isOrdinaryGameKind(game?.gameKind));
}

export async function readPublicGamesOverviewSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicGamesOverviewSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const now = options.now?.() ?? new Date();
  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.gamesOverviewDefault,
    isGamesOverviewSnapshot,
  );
  if (cached && !isPublicGamesOverviewStaleForActiveInfluence(cached, now.getTime())) {
    return jsonProjection(cached, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const buildAndPersist = async (readDb: Pick<DrizzleDB, "select" | "transaction">) => {
    const snapshot = await buildPublicGamesOverviewSnapshot(readDb, {
      now,
    });
    const { body, etag } = await tryStorePutJson(
      store,
      PROJECTION_KEYS.gamesOverviewDefault,
      snapshot,
    );
    return { snapshot, body, etag };
  };
  const { snapshot, body, etag } = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "games-overview", buildAndPersist)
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

export async function readPublicRecentlyFinishedSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicRecentlyFinishedSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.gamesRecentlyFinished,
    isRecentlyFinishedSnapshot,
  );
  if (cached) {
    return jsonProjection(cached, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const buildAndPersist = async (readDb: Pick<DrizzleDB, "select" | "selectDistinctOn">) => {
    const snapshot = await buildPublicRecentlyFinishedSnapshot(readDb, options.now?.() ?? new Date());
    const { body, etag } = await tryStorePutJson(
      store,
      PROJECTION_KEYS.gamesRecentlyFinished,
      snapshot,
    );
    return { snapshot, body, etag };
  };
  const { snapshot, body, etag } = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "games-recently-finished", buildAndPersist)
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

export async function readPublicHomepageScenesSnapshot(
  db: DrizzleDB,
  options: ReadProjectionOptions = {},
): Promise<ProjectionReadResult<PublicHomepageScenesSnapshot>> {
  const store = options.store ?? activePublicProjectionStore();
  const cached = await tryStoreGetJson(
    store,
    PROJECTION_KEYS.homepageScenes,
    isHomepageScenesSnapshot,
  );
  if (cached) {
    return jsonProjection(cached, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const buildAndPersist = async (readDb: Pick<DrizzleDB, "select" | "selectDistinctOn" | "transaction">): Promise<{
    snapshot: PublicHomepageScenesSnapshot;
    body: string;
    etag: string;
    source: "hit" | "miss";
  }> => {
    const rechecked = await tryStoreGetJson(
      store,
      PROJECTION_KEYS.homepageScenes,
      isHomepageScenesSnapshot,
    );
    if (rechecked) {
      const body = JSON.stringify(rechecked);
      return {
        snapshot: rechecked,
        body,
        etag: computeProjectionEtag(body),
        source: "hit",
      };
    }
    const snapshot = await buildPublicHomepageScenesSnapshot(readDb, options.now?.() ?? new Date());
    const { body, etag } = await tryStorePutJson(
      store,
      PROJECTION_KEYS.homepageScenes,
      snapshot,
    );
    return { snapshot, body, etag, source: "miss" };
  };
  const { snapshot, body, etag, source } = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "homepage-scenes", buildAndPersist)
    : await buildAndPersist(db);
  return {
    data: snapshot,
    body,
    etag,
    source,
    dbState,
    cacheablePublic: true,
  };
}
