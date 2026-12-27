import type { LaunchFormatId } from "@influence/engine";
import { type HouseGameKind, isOrdinaryGameKind } from "@influence/engine/game-availability";
import { sql } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { gameCreatedAtCursorSelectSql } from "../../game-timestamp-filter.js";
import { publicGameFilter } from "../../game-visibility.js";
import {
  readHouseGameTitles,
  resolveInfluenceFormatManifestsInBatches,
  parseJsonObjectConfig,
  resolveHouseGameModelLabel,
  resolveHouseGamePlayerCount,
} from "../../house-game-access.js";
import {
  readPublicInfluenceSummaries,
  readPublicWerewolfSummaries,
} from "../../public-library-summaries.js";
import { jsonProjection, type ProjectionStoreReadOptions, type ProjectionReadResult } from "../contracts.js";
import { GAME_PROJECTION_KEYS } from "../keys.js";
import { withSnapshotProjectionLock } from "../locks.js";
import { type PublicProjectionStore } from "../store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "../store/json.js";
import { isPublicGamesCatalogStaleForActiveInfluence } from "./freshness.js";
import { isPublicSummary } from "./page-validation.js";

// ---------------------------------------------------------------------------
// 1b. Public Games Catalog Projection (`games/catalog.json`)
// ---------------------------------------------------------------------------

export type PublicInfluenceListSummary = Awaited<ReturnType<typeof readPublicInfluenceSummaries>>[number];

export type PublicWerewolfListSummary = Awaited<ReturnType<typeof readPublicWerewolfSummaries>>[number];

export interface PublicCatalogHouseMetadata {
  title: string | null;
  formatManifest: LaunchFormatId[] | null;
  modelLabel: string | null;
  playerCount: number;
  createdAtTs: string | null;
}

export interface PublicCatalogEntry {
  kind: HouseGameKind;
  id: string;
  status: string;
  seasonId: string | null;
  trackType: string | null;
  rank: number;
  sortTime: string | null;
  createdSortTime: string | null;
  rawCreatedAt: string;
  houseCatalog?: PublicCatalogHouseMetadata;
  summary: PublicInfluenceListSummary | PublicWerewolfListSummary;
}

export interface PublicGamesCatalogSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  /**
   * True when every ordinary public game row in the repeatable-read snapshot
   * produced a catalog entry with canonical `houseCatalog` metadata. False or
   * omitted causes MCP `list_games` to fall back to PostgreSQL so a skipped
   * library summary can never silently omit a game from catalog listings.
   */
  houseCatalogComplete?: boolean;
  entries: PublicCatalogEntry[];
}

function isPublicGamesCatalogSnapshot(value: unknown): value is PublicGamesCatalogSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.schemaVersion === 1
    && typeof r.generatedAt === "string"
    && (r.houseCatalogComplete === undefined || typeof r.houseCatalogComplete === "boolean")
    && Array.isArray(r.entries)
    && r.entries.every((entry) => isPublicSummary(entry?.kind, entry?.summary));
}

export function compareAscC(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareNullableIsoDesc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a > b ? -1 : 1;
}

export function stripEpisodeNumber<T extends { episode?: { episodeNumber?: number | null } }>(
  summary: T,
  stripKernelHealth = false,
): T {
  const next = { ...summary } as Record<string, unknown>;
  if (stripKernelHealth && "kernelHealth" in next) {
    delete next.kernelHealth;
  }
  if (summary.episode && typeof summary.episode === "object") {
    next.episode = { ...summary.episode, episodeNumber: null };
  }
  return next as T;
}

export async function buildPublicGamesCatalogSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<PublicGamesCatalogSnapshot> {
  const g = schema.games;
  const rawTime = sql`public.public_game_sort_time(CASE ${g.status} WHEN 'completed' THEN ${g.endedAt} ELSE ${g.createdAt} END)`;
  const rank = sql<number>`CASE ${g.status} WHEN 'waiting' THEN 0 WHEN 'in_progress' THEN -1 WHEN 'suspended' THEN -2 WHEN 'completed' THEN -3 ELSE -4 END`;
  const sort = sql`coalesce(${rawTime},'-infinity'::timestamptz)`;
  const createdTime = sql`CASE
    WHEN ${g.createdAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}'
      AND pg_input_is_valid(${g.createdAt}, 'timestamp with time zone')
    THEN ${g.createdAt}::timestamptz ELSE NULL END`;
  const houseCreatedAtTs = gameCreatedAtCursorSelectSql(g.createdAt);

  const { entries, houseCatalogComplete } = await db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
    const rows = await tx
      .select({
        game: g,
        rank,
        sortTime: sql<string | null>`CASE WHEN ${rawTime} IS NULL THEN NULL ELSE to_char(${rawTime} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`,
        createdSortTime: sql<string | null>`CASE WHEN ${createdTime} IS NULL THEN NULL ELSE to_char(${createdTime} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END`,
        houseCreatedAtTs,
      })
      .from(g)
      .where(publicGameFilter())
      .orderBy(sql`${rank} DESC`, sql`${sort} DESC`, sql`${g.id} COLLATE "C" DESC`);

    const influenceGames = rows
      .filter((row) => row.game.gameKind === "influence")
      .map((row) => row.game);
    const werewolfGames = rows
      .filter((row) => row.game.gameKind === "werewolf")
      .map((row) => ({
        id: row.game.id,
        slug: row.game.slug,
        status: row.game.status,
        gameKind: row.game.gameKind,
        seasonId: row.game.seasonId,
        config: row.game.config,
        createdAt: row.game.createdAt,
        endedAt: row.game.endedAt,
        playerCount: row.game.maxPlayers,
      }));

    const [influenceSummaries, werewolfSummaries, houseTitles, influenceFormatManifests] = await Promise.all([
      readPublicInfluenceSummaries(tx, influenceGames, {
        includeEpisodeNumbers: true,
        includeKernelHealth: true,
      }),
      readPublicWerewolfSummaries(tx, werewolfGames, { includeEpisodeNumbers: true }),
      readHouseGameTitles(tx, rows.map((row) => row.game.id)),
      resolveInfluenceFormatManifestsInBatches(tx, influenceGames),
    ]);

    const summaryById = new Map<string, PublicCatalogEntry["summary"]>([
      ...influenceSummaries.map((item) => [item.id, item] as const),
      ...werewolfSummaries.map((item) => [item.id, item] as const),
    ]);

    const built: PublicCatalogEntry[] = [];
    let complete = true;
    for (const row of rows) {
      if (!isOrdinaryGameKind(row.game.gameKind)) continue;
      const summary = summaryById.get(row.game.id);
      if (!summary) {
        complete = false;
        continue;
      }
      const parsedConfig = parseJsonObjectConfig(row.game.config);
      built.push({
        kind: row.game.gameKind,
        id: row.game.id,
        status: row.game.status,
        seasonId: row.game.seasonId ?? null,
        trackType: row.game.trackType ?? null,
        rank: Number(row.rank),
        sortTime: row.sortTime,
        createdSortTime: row.createdSortTime,
        rawCreatedAt: row.game.createdAt,
        houseCatalog: {
          title: houseTitles.get(row.game.id) ?? null,
          formatManifest: influenceFormatManifests.get(row.game.id) ?? null,
          modelLabel: resolveHouseGameModelLabel(parsedConfig),
          playerCount: resolveHouseGamePlayerCount(row.game, parsedConfig),
          createdAtTs: row.houseCreatedAtTs,
        },
        summary,
      });
    }
    return { entries: built, houseCatalogComplete: complete };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });

  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    houseCatalogComplete,
    entries,
  };
}

export async function tryReadPublicGamesCatalogFromStore(
  store: PublicProjectionStore,
  nowMs = Date.now(),
): Promise<PublicGamesCatalogSnapshot | null> {
  if (store.backend === "disabled") return null;
  const cached = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.gamesCatalog,
    isPublicGamesCatalogSnapshot,
  );
  if (!cached || isPublicGamesCatalogStaleForActiveInfluence(cached, nowMs)) {
    return null;
  }
  return cached;
}

export async function readPublicGamesCatalogSnapshot(
  db: DrizzleDB,
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicGamesCatalogSnapshot>> {
  const { store } = options;
  const now = options.now?.() ?? new Date();
  const cached = await tryReadPublicGamesCatalogFromStore(store, now.getTime());
  if (cached) {
    return jsonProjection(cached, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const built = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "games-catalog", async (tx) => {
        const snapshot = await buildPublicGamesCatalogSnapshot(tx as unknown as DrizzleDB, now);
        await tryStorePutJson(store, GAME_PROJECTION_KEYS.gamesCatalog, snapshot);
        return snapshot;
      })
    : await buildPublicGamesCatalogSnapshot(db, now);
  return jsonProjection(built, { source: "miss", dbState, cacheablePublic: store.backend !== "disabled" });
}

export async function refreshPublicGamesCatalogSnapshot(
  db: DrizzleDB,
  store: PublicProjectionStore,
  now = new Date(),
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  await withSnapshotProjectionLock(db, "games-catalog", async (tx) => {
    const snapshot = await buildPublicGamesCatalogSnapshot(tx as unknown as DrizzleDB, now);
    await store.put(GAME_PROJECTION_KEYS.gamesCatalog, JSON.stringify(snapshot));
  });
  return [GAME_PROJECTION_KEYS.gamesCatalog];
}
