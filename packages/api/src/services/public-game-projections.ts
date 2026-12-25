/**
 * Event-driven public read projections for collection pages, championships,
 * global leaderboard, award definitions, share links, and completed public
 * game views.
 *
 * Strictly public, credential-free documents only. Live, waiting, suspended,
 * cancelled, unlisted, and hidden games are NEVER persisted to completed-game
 * keys. Visibility transitions (`game_hidden`, unpublish, account deletion)
 * purge affected keys immediately before any downstream refresh.
 */

import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { isLaunchFormatId, type LaunchFormatId } from "@influence/engine";
import { enabledGameKinds, isOrdinaryGameKind, type HouseGameKind } from "@influence/engine/game-availability";
import {
  parseHouseShareTarget,
  SHARE_CODE_PATTERN,
} from "@influence/engine/house-share-target";
import { schema, type DrizzleDB } from "../db/index.js";
import type { StripeMode } from "../db/billing-schema.js";
import type { GameStatus, TrackType } from "../db/schema.js";
import { isInviteRequired } from "../lib/invite-codes.js";
import { isUuidShapedPublicIdentity } from "../lib/public-player-identity.js";
import {
  readSignupBucketState,
  type SignupBucketState,
} from "./signup-admission.js";
import {
  InvalidPublicGamesQueryError,
  parsePublicGamesPageQuery,
  readPublicGamesPage,
  type PublicGamesPageItem,
  type PublicGamesPageResult,
} from "../routes/public-games-page.js";
import {
  decodePublicGamesCursor,
  encodePublicGamesCursor,
} from "./public-games-page.js";
import {
  readPublicInfluenceSummaries,
  readPublicWerewolfSummaries,
} from "./public-library-summaries.js";
import { publicAwardDefinitions } from "./awards.js";
import { readChampionship } from "./championships.js";
import {
  gameCreatedAtCursorSelectSql,
  isValidCanonicalUtcMicrosTimestamp,
} from "./game-timestamp-filter.js";
import { isViewerGame, publicGameFilter, storedGameVisibility } from "./game-visibility.js";
import {
  decodeHouseCatalogCursor,
  encodeHouseCatalogCursor,
  houseGameIdentity,
  HouseInspectionError,
  normalizeFormatIdFilter,
  parseIsoTimestampFilter,
  parseJsonObjectConfig,
  readHouseGameTitles,
  resolveInfluenceFormatManifestsInBatches,
  resolveHouseGameModelLabel,
  resolveHouseGamePlayerCount,
  VALID_GAME_STATUSES,
  VALID_TRACK_TYPES,
  VALID_VISIBILITIES,
  type HouseCatalogCursorBinding,
  type HouseCatalogGame,
  type ListHouseGamesInput,
} from "./house-game-access.js";
import {
  createOpenTicket,
  readSignupCampaignSharePath,
  validateShareTarget,
} from "./house-share-links.js";
import {
  isPublicPrivatePayloadPointer,
  publicAgentImagePointerKey,
} from "./public-agent-artwork.js";
import {
  publicPlayerDisplayName,
  publicPlayerLinkIdentity,
} from "./public-player-identity.js";
import {
  normalizePublicPlayerHandleKey,
  normalizePublicPlayerUuid,
  PROFILE_PROJECTION_KEYS,
} from "./public-profile-projections.js";
import type {
  ProjectionReadResult,
  PublicChampionshipSnapshot,
  PublicGameEntryMetadataSnapshot,
  PublicGamesOverviewSnapshot,
  PublicProjectionStore,
} from "./public-read-projections.js";
import type { PublicSeasonIdentity } from "./season-read-model.js";

const VALID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const VALID_COLLECTION_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

export const COMPLETED_GAME_VIEW_NAMES = [
  "detail",
  "results",
  "episode",
  "cuts-default",
  "cuts-public",
  "cuts-mystery",
  "cuts-omniscient",
  "highlights",
  "postgame-analysis",
  "season-receipts",
  "media",
  "alliances",
  "alliances-playback",
  "retrospective",
  "visual",
  "transcript",
  "presentation",
  "replay-frames-full",
  "replay-frames-presentation",
  "watch-intelligence",
  "watch-intelligence-playback",
  "card-portraits",
  "audio-public-off",
  "audio-public-on",
  "audio-mystery-off",
  "audio-omniscient-off",
  "audio-omniscient-on",
  "werewolf-lobby",
  "werewolf-view-mystery",
  "werewolf-view-omniscient",
  "werewolf-watch-mystery",
  "werewolf-watch-omniscient",
  "werewolf-presentation-mystery",
  "werewolf-presentation-omniscient",
  "werewolf-media",
  "werewolf-watch-positions",
  "werewolf-thinking-omniscient",
  "werewolf-decisions-mystery",
  "werewolf-decisions-omniscient",
  "werewolf-characters",
  "visual-artifacts",
  "assets",
] as const;

export const IDENTITY_BEARING_COMPLETED_GAME_VIEWS = [
  "detail",
  "season-receipts",
  "alliances-playback",
  "watch-intelligence-playback",
  "card-portraits",
  "replay-frames-full",
  "replay-frames-presentation",
  "presentation",
  "werewolf-lobby",
  "werewolf-view-mystery",
  "werewolf-view-omniscient",
  "werewolf-watch-mystery",
  "werewolf-watch-omniscient",
  "werewolf-presentation-mystery",
  "werewolf-presentation-omniscient",
] as const satisfies readonly CompletedGameViewName[];

export type CompletedGameViewName = (typeof COMPLETED_GAME_VIEW_NAMES)[number];

/** Completed-game views that embed episode title, description, or cover metadata. */
export const EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS = [
  "episode",
  "detail",
  "postgame-analysis",
  "results",
  "werewolf-lobby",
] as const satisfies readonly CompletedGameViewName[];

/** Idle public non-completed (`waiting`/`cancelled`) page views cached under `games/public-entries/*`. */
export const PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES = [
  "detail",
  "werewolf-lobby",
] as const;

export type PublicNonCompletedGameViewName = (typeof PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES)[number];

export const GAME_PROJECTION_KEYS = {
  gamesCatalog: "games/catalog.json",
  gamesCollection: (collectionKey: string) => `games/collections/${collectionKey}.json`,
  completedGameIdIndex: (gameId: string) => `games/completed-id-index/${gameId.toLowerCase()}.json`,
  completedGameView: (slug: string, view: CompletedGameViewName) =>
    `games/completed-views/${slug}/${view}.json`,
  publicNonCompletedGameEntry: (slug: string) => `games/public-entries/by-slug/${slug}.json`,
  publicNonCompletedGameIdIndex: (gameId: string) => `games/public-entries/by-id/${gameId.toLowerCase()}.json`,
  publicNonCompletedGameCardPortraits: (slug: string) => `games/public-entries/portraits/${slug}.json`,
  publicNonCompletedGameView: (slug: string, view: PublicNonCompletedGameViewName) =>
    `games/public-entries/${view}/${slug}.json`,
  championshipBySlug: (slug: string) => `championships/by-slug/${slug}.json`,
  leaderboardGlobal: "leaderboard/global.json",
  awardDefinitions: "awards/definitions.json",
  billingCatalog: (mode: StripeMode) => `billing/catalog-${mode}.json`,
  authSignupBucket: "auth/signup-bucket.json",
  authInviteRequired: "auth/invite-required.json",
  occupiedAgentNames: "agents/occupied-names.json",
  shareLinkByCode: (code: string) => `share-links/by-code/${code}.json`,
  publicAgentImageByHash: publicAgentImagePointerKey,
  voiceSample: (version: string, voice: string) => `voice-samples/${version}/${voice}.json`,
} as const;

const GAMES_OVERVIEW_DEFAULT_KEY = "games/overview/default.json";
const COMPLETED_GAME_ENTRY_KEY = (slug: string) => `games/completed/${slug}.json`;

function isSafeSlug(value: string): boolean {
  return VALID_SLUG_RE.test(value) && !value.includes("..");
}

function computeEtag(body: string): string {
  const hash = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 32);
  return `"${hash}"`;
}

async function storeGetJson<T>(
  store: PublicProjectionStore,
  key: string,
  validate: (parsed: unknown) => parsed is T,
): Promise<T | null> {
  if (store.backend === "disabled") return null;
  try {
    const entry = await store.get(key);
    if (!entry) return null;
    const parsed: unknown = JSON.parse(entry.body);
    return validate(parsed) ? parsed : null;
  } catch (error) {
    console.warn("[public-game-projections] Snapshot read failed; falling back to database", {
      key,
      backend: store.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function storeGetJsonStrict<T>(
  store: PublicProjectionStore,
  key: string,
  validate: (parsed: unknown) => parsed is T,
): Promise<T | null> {
  if (store.backend === "disabled") return null;
  const entry = await store.get(key);
  if (!entry) return null;
  try {
    const parsed: unknown = JSON.parse(entry.body);
    return validate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function storePutJson(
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
      console.warn("[public-game-projections] Snapshot write failed; continuing with live response", {
        key,
        backend: store.backend,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { body, etag: computeEtag(body) };
}

type GameProjectionTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

/**
 * Serializes PostgreSQL-backed completed-game projection backfills and
 * visibility/change purges for a single game across processes and Lambdas.
 *
 * Ordinary S3 cache hits never enter this lock and never touch PostgreSQL.
 * Cache-miss writers and `game_hidden` / `game_changed` purges share this
 * lock and recheck committed visibility inside the transaction so an
 * overlapping cache-miss read can never resurrect a hidden game's projections.
 */
export async function withGameProjectionLock<T>(
  db: DrizzleDB,
  gameId: string,
  fn: (tx: GameProjectionTx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('public-game-projection'), hashtext(${gameId}))`,
    );
    return fn(tx);
  });
}

async function withChampionshipProjectionLock<T>(
  db: DrizzleDB,
  eventId: string,
  fn: (tx: GameProjectionTx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('public-championship-projection'), hashtext(${eventId}))`,
    );
    return fn(tx);
  });
}

/**
 * Serializes PostgreSQL-backed aggregate/collection snapshot builds and S3
 * writes with transition refreshes (`game_hidden`, `game_completed`,
 * `player_visibility_changed`, etc.) per logical snapshot key.
 *
 * Ordinary S3 cache hits never enter this lock and never touch PostgreSQL.
 * Cache-miss backfills and transition refreshes both read PostgreSQL and write
 * S3 inside the same advisory lock so an older reader that started before a
 * hide committed can never overwrite the refreshed snapshot with hidden data.
 */
export async function withSnapshotProjectionLock<T>(
  db: DrizzleDB,
  snapshotLockKey: string,
  fn: (tx: GameProjectionTx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('public-snapshot-projection'), hashtext(${snapshotLockKey}))`,
    );
    return fn(tx);
  });
}

export interface GameProjectionReadOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  now?: () => Date;
  store: PublicProjectionStore;
}

// ---------------------------------------------------------------------------
// 1. Canonical Public Games Collection First Pages
// ---------------------------------------------------------------------------

export interface PublicGamesCollectionSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  collectionKey: string;
  page: PublicGamesPageResult;
}

// A page containing a retired kind must be rebuilt as a whole. Removing its rows
// after pagination would return the wrong limits and continuation cursor.
function isPublicSummary(kind: unknown, summary: unknown): boolean {
  return isOrdinaryGameKind(kind)
    && summary !== null && typeof summary === "object"
    && (!("gameKind" in summary) || summary.gameKind === kind);
}

function isPublicGamesPage(page: unknown): page is PublicGamesPageResult {
  return page !== null && typeof page === "object" && "items" in page
    && Array.isArray(page.items)
    && page.items.every((item) => isPublicSummary(item?.kind, item?.game));
}

function isGamesCollectionSnapshot(value: unknown): value is PublicGamesCollectionSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.collectionKey === "string"
    && isPublicGamesPage(r.page)
  );
}

export function isGamesOverviewSnapshot(value: unknown): value is PublicGamesOverviewSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && Array.isArray(r.seasons)
    && r.pages !== null && typeof r.pages === "object" && !Array.isArray(r.pages)
    && Object.entries(r.pages).every(([query, page]) => {
      const kind = new URLSearchParams(query).get("kind");
      return (kind === "all" || isOrdinaryGameKind(kind)) && isPublicGamesPage(page);
    })
  );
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
    && VALID_COLLECTION_KEY_RE.test(season)
    && !season.includes("..")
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
      if (VALID_COLLECTION_KEY_RE.test(season.id) && !season.id.includes("..")) {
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

function compareAscC(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNullableIsoDesc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a > b ? -1 : 1;
}

function stripEpisodeNumber<T extends { episode?: { episodeNumber?: number | null } }>(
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

export function slicePublicGamesCatalogForPage(
  catalog: PublicGamesCatalogSnapshot,
  searchParams: URLSearchParams,
): PublicGamesPageResult {
  let request: ReturnType<typeof parsePublicGamesPageQuery>;
  let position: ReturnType<typeof decodePublicGamesCursor>;
  try {
    request = parsePublicGamesPageQuery(searchParams);
    position = request.cursor ? decodePublicGamesCursor(request.filter, request.cursor) : null;
    if (request.cursor && !position) throw new Error("Invalid cursor");
  } catch {
    throw new InvalidPublicGamesQueryError();
  }
  const { filter, limit: budget } = request;
  const kinds = new Set(
    enabledGameKinds().filter((kind) => filter.kind === "all" || filter.kind === kind),
  );
  if (kinds.size === 0) return { items: [], nextCursor: null };

  const matched: PublicCatalogEntry[] = [];
  for (const entry of catalog.entries) {
    if (!kinds.has(entry.kind)) continue;
    if (filter.status === "nonwaiting") {
      if (entry.status === "waiting") continue;
    } else if (filter.status !== "all" && entry.status !== filter.status) {
      continue;
    }
    if (filter.collection === "public") {
      if (entry.kind !== "werewolf" && entry.seasonId !== null) continue;
    } else if (filter.collection === "season") {
      if (entry.kind !== "influence" || entry.seasonId !== filter.season) continue;
    }
    if (filter.category === "free") {
      if (entry.kind !== "influence" || entry.seasonId !== null || entry.trackType !== "free") continue;
    } else if (filter.category === "custom") {
      if (
        entry.kind !== "werewolf"
        && !(entry.kind === "influence" && entry.seasonId === null && entry.trackType === "custom")
      ) {
        continue;
      }
    } else if (filter.category.startsWith("season:")) {
      if (entry.kind !== "influence" || entry.seasonId !== filter.category.slice(7)) continue;
    }
    if (filter.excludeSeason && entry.seasonId === filter.excludeSeason) continue;

    if (position) {
      // Exact tuple comparison matching `(rank, sort, id COLLATE "C") < (pos.rank, pos.sort, pos.id)`
      let isStrictlyBefore = false;
      if (entry.rank !== position.rank) {
        isStrictlyBefore = entry.rank < position.rank;
      } else {
        const timeCmp = compareNullableIsoDesc(entry.sortTime, position.time);
        if (timeCmp !== 0) {
          // compareNullableIsoDesc > 0 means entry.sortTime < position.time
          isStrictlyBefore = timeCmp > 0;
        } else {
          isStrictlyBefore = compareAscC(entry.id, position.id) < 0;
        }
      }
      if (!isStrictlyBefore) continue;
    }

    matched.push(entry);
    if (matched.length > budget) break;
  }

  const pageEntries = matched.slice(0, budget);
  const items: PublicGamesPageItem[] = pageEntries.map((entry) =>
    entry.kind === "werewolf"
      ? {
          kind: "werewolf",
          game: stripEpisodeNumber(entry.summary as PublicWerewolfListSummary, false),
        }
      : {
          kind: "influence",
          game: stripEpisodeNumber(entry.summary as PublicInfluenceListSummary, true),
        },
  );
  const last = pageEntries.at(-1);
  const nextCursor = last && matched.length > budget
    ? encodePublicGamesCursor(filter, { rank: last.rank, time: last.sortTime, id: last.id })
    : null;
  return { items, nextCursor };
}

export function slicePublicGamesCatalogForInfluenceList(
  catalog: PublicGamesCatalogSnapshot,
  options: { statuses?: readonly GameStatus[]; limit?: number } = {},
): PublicInfluenceListSummary[] {
  if (!enabledGameKinds().includes("influence")) return [];
  const statusSet = options.statuses ? new Set<string>(options.statuses) : null;
  const filtered = catalog.entries.filter(
    (entry) => entry.kind === "influence" && (!statusSet || statusSet.has(entry.status)),
  );
  if (options.limit !== undefined) {
    const sorted = [...filtered].sort((a, b) => {
      const timeCmp = compareNullableIsoDesc(a.createdSortTime, b.createdSortTime);
      if (timeCmp !== 0) return timeCmp;
      return compareAscC(b.id, a.id);
    });
    return sorted
      .slice(0, options.limit)
      .map((entry) => stripEpisodeNumber(entry.summary as PublicInfluenceListSummary, false));
  }
  return filtered.map((entry) => entry.summary as PublicInfluenceListSummary);
}

export function slicePublicGamesCatalogForWerewolfList(
  catalog: PublicGamesCatalogSnapshot,
  options: { limit?: number } = {},
): PublicWerewolfListSummary[] {
  if (!enabledGameKinds().includes("werewolf")) return [];
  const filtered = catalog.entries.filter((entry) => entry.kind === "werewolf");
  const sorted = [...filtered].sort((a, b) => compareAscC(b.rawCreatedAt, a.rawCreatedAt));
  const sliced = options.limit !== undefined ? sorted.slice(0, options.limit) : sorted;
  return sliced.map((entry) => entry.summary as PublicWerewolfListSummary);
}

function isPublicCatalogHouseMetadata(value: unknown): value is PublicCatalogHouseMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const validTitle = r.title === null || typeof r.title === "string";
  const validManifest =
    r.formatManifest === null
    || (
      Array.isArray(r.formatManifest)
      && r.formatManifest.every((id) => typeof id === "string" && isLaunchFormatId(id))
    );
  const validModelLabel = r.modelLabel === null || typeof r.modelLabel === "string";
  const validPlayerCount = typeof r.playerCount === "number" && Number.isFinite(r.playerCount);
  const validCreatedAtTs =
    r.createdAtTs === null
    || (typeof r.createdAtTs === "string" && isValidCanonicalUtcMicrosTimestamp(r.createdAtTs));
  return validTitle && validManifest && validModelLabel && validPlayerCount && validCreatedAtTs;
}

function compareUtf8BytesDesc(a: string, b: string): number {
  return Buffer.compare(Buffer.from(b, "utf8"), Buffer.from(a, "utf8"));
}

/**
 * Slices the S3 public games catalog with exact canonical field, filter,
 * ordering, and cursor-pagination parity to `listHouseGames(db, { collection: "public", ... })`.
 *
 * Returns `null` if any catalog entry lacks `houseCatalog` metadata (for example,
 * a pre-deploy snapshot) so callers fall back transparently to PostgreSQL.
 */
export function slicePublicGamesCatalogForHouseList(
  catalog: PublicGamesCatalogSnapshot,
  input: ListHouseGamesInput = {},
  options: { resolvedSeasonId?: string | null; trimmedSeasonId?: string | null } = {},
): {
  schemaVersion: 2;
  collection: "public";
  games: HouseCatalogGame[];
  nextCursor: string | null;
} | null {
  const collection = input.collection ?? "public";
  if (collection !== "public") return null;

  const limit = input.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new HouseInspectionError("invalid_input", "Limit must be between 1 and 100");
  }
  if (input.gameKind !== undefined && !isOrdinaryGameKind(input.gameKind)) {
    throw new HouseInspectionError("invalid_input", "Unsupported gameKind");
  }
  if (input.status !== undefined && !VALID_GAME_STATUSES.has(input.status)) {
    throw new HouseInspectionError("invalid_input", "Unsupported status");
  }
  if (input.trackType !== undefined && !VALID_TRACK_TYPES.has(input.trackType)) {
    throw new HouseInspectionError("invalid_input", "Unsupported trackType");
  }
  if (input.visibility !== undefined && !VALID_VISIBILITIES.has(input.visibility)) {
    throw new HouseInspectionError("invalid_input", "Unsupported visibility");
  }
  if (input.visibility !== undefined && input.visibility !== "public") {
    throw new HouseInspectionError(
      "not_accessible",
      "Non-public visibility filters are not accessible in the public collection",
    );
  }

  const normalizedFormatId =
    input.formatId !== undefined ? normalizeFormatIdFilter(input.formatId) : null;
  const parsedCreatedAfter =
    input.createdAfter !== undefined
      ? parseIsoTimestampFilter(input.createdAfter, "createdAfter")
      : null;
  const parsedCreatedBefore =
    input.createdBefore !== undefined
      ? parseIsoTimestampFilter(input.createdBefore, "createdBefore")
      : null;
  if (
    parsedCreatedAfter !== null
    && parsedCreatedBefore !== null
    && parsedCreatedAfter.epochMicros > parsedCreatedBefore.epochMicros
  ) {
    throw new HouseInspectionError(
      "invalid_input",
      "createdAfter must not be later than createdBefore",
    );
  }
  const normalizedCreatedAfter = parsedCreatedAfter?.isoUtcMicros ?? null;
  const normalizedCreatedBefore = parsedCreatedBefore?.isoUtcMicros ?? null;

  if (input.seasonId !== undefined && input.seasonId.trim().length === 0) {
    throw new HouseInspectionError("invalid_input", "seasonId cannot be blank");
  }

  const trimmedSeasonId = options.trimmedSeasonId ?? null;
  const resolvedSeasonId = options.resolvedSeasonId ?? null;

  const binding: HouseCatalogCursorBinding = {
    collection: "public",
    gameKind: input.gameKind ?? null,
    status: input.status ?? null,
    seasonId: resolvedSeasonId ?? trimmedSeasonId,
    trackType: input.trackType ?? null,
    formatId: normalizedFormatId,
    visibility: input.visibility ?? null,
    createdAfter: normalizedCreatedAfter,
    createdBefore: normalizedCreatedBefore,
  };

  const seek = input.cursor !== undefined ? decodeHouseCatalogCursor(input.cursor, binding) : null;

  if (
    catalog.houseCatalogComplete !== true
    || !catalog.entries.every(
      (entry) =>
        isPublicCatalogHouseMetadata(entry.houseCatalog)
        && VALID_GAME_STATUSES.has(entry.status as GameStatus)
        && VALID_TRACK_TYPES.has(entry.trackType as TrackType),
    )
  ) {
    return null;
  }

  if (input.gameKind === "werewolf" && normalizedFormatId !== null) {
    return { schemaVersion: 2 as const, collection: "public" as const, games: [], nextCursor: null };
  }

  const filtered = catalog.entries.filter((entry) => {
    const meta = entry.houseCatalog!;
    if (!isOrdinaryGameKind(entry.kind)) return false;
    if (input.gameKind && entry.kind !== input.gameKind) return false;
    if (normalizedFormatId) {
      if (entry.kind !== "influence") return false;
      if (!meta.formatManifest || !meta.formatManifest.includes(normalizedFormatId)) return false;
    }
    if (input.status && entry.status !== input.status) return false;
    if (resolvedSeasonId && entry.seasonId !== resolvedSeasonId) return false;
    if (input.trackType && entry.trackType !== input.trackType) return false;
    if (normalizedCreatedAfter !== null) {
      if (meta.createdAtTs === null || meta.createdAtTs < normalizedCreatedAfter) return false;
    }
    if (normalizedCreatedBefore !== null) {
      if (meta.createdAtTs === null || meta.createdAtTs > normalizedCreatedBefore) return false;
    }
    return true;
  });

  const sorted = [...filtered].sort((a, b) => {
    const createdCmp = compareNullableIsoDesc(
      a.houseCatalog!.createdAtTs,
      b.houseCatalog!.createdAtTs,
    );
    if (createdCmp !== 0) return createdCmp;
    return compareUtf8BytesDesc(a.id, b.id);
  });

  const afterSeek = seek
    ? sorted.filter((entry) => {
        const createdCmp = compareNullableIsoDesc(
          entry.houseCatalog!.createdAtTs,
          seek.createdAtTs,
        );
        if (createdCmp !== 0) return createdCmp > 0;
        return compareUtf8BytesDesc(entry.id, seek.id) > 0;
      })
    : sorted;

  const hasMore = afterSeek.length > limit;
  const selected = afterSeek.slice(0, limit);
  const games: HouseCatalogGame[] = selected.map((entry) => {
    const meta = entry.houseCatalog!;
    return {
      ...houseGameIdentity(
        {
          id: entry.id,
          slug: entry.summary.slug,
          gameKind: entry.kind,
          status: entry.status as GameStatus,
          createdAt: entry.rawCreatedAt,
        },
        meta.title,
      ),
      visibility: "public" as const,
      trackType: entry.trackType as TrackType,
      seasonId: entry.seasonId ?? null,
      formatManifest: meta.formatManifest,
      modelLabel: meta.modelLabel,
      playerCount: meta.playerCount,
    };
  });

  const lastEntry = selected.at(-1);
  const nextCursor =
    hasMore && lastEntry
      ? encodeHouseCatalogCursor({
          v: 1,
          createdAtTs: lastEntry.houseCatalog!.createdAtTs,
          id: lastEntry.id,
          ...binding,
        })
      : null;

  return { schemaVersion: 2 as const, collection: "public" as const, games, nextCursor };
}

export async function tryReadPublicGamesCatalogFromStore(
  store: PublicProjectionStore,
  nowMs = Date.now(),
): Promise<PublicGamesCatalogSnapshot | null> {
  if (store.backend === "disabled") return null;
  const cached = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.gamesCatalog,
    isPublicGamesCatalogSnapshot,
  );
  if (!cached || isPublicGamesCatalogStaleForActiveInfluence(cached, nowMs)) {
    return null;
  }
  return cached;
}

export const ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS = 15_000;

function isGeneratedAtOlderThan(generatedAt: string | undefined, nowMs: number, maxAgeMs: number): boolean {
  if (!generatedAt) return true;
  const generatedMs = Date.parse(generatedAt);
  if (!Number.isFinite(generatedMs)) return true;
  return nowMs - generatedMs >= maxAgeMs;
}

export function isPublicGamesCatalogStaleForActiveInfluence(
  catalog: PublicGamesCatalogSnapshot,
  nowMs: number,
): boolean {
  const hasActiveInfluence = catalog.entries.some(
    (entry) => entry.kind === "influence" && entry.status === "in_progress",
  );
  if (!hasActiveInfluence) return false;
  return isGeneratedAtOlderThan(catalog.generatedAt, nowMs, ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS);
}

export function isPublicGamesPageStaleForActiveInfluence(
  generatedAt: string | undefined,
  page: PublicGamesPageResult,
  nowMs: number,
): boolean {
  const hasActiveInfluence = page.items.some(
    (item) => item.kind === "influence" && item.game.status === "in_progress",
  );
  if (!hasActiveInfluence) return false;
  return isGeneratedAtOlderThan(generatedAt, nowMs, ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS);
}

export function isPublicGamesOverviewStaleForActiveInfluence(
  overview: PublicGamesOverviewSnapshot,
  nowMs: number,
): boolean {
  const hasActiveInfluence = Object.values(overview.pages).some((page) =>
    page.items.some((item) => item.kind === "influence" && item.game.status === "in_progress"),
  );
  if (!hasActiveInfluence) return false;
  return isGeneratedAtOlderThan(overview.generatedAt, nowMs, ACTIVE_INFLUENCE_SUMMARY_MAX_AGE_MS);
}

export async function readPublicGamesCatalogSnapshot(
  db: DrizzleDB,
  options: GameProjectionReadOptions,
): Promise<ProjectionReadResult<PublicGamesCatalogSnapshot>> {
  const { store } = options;
  const now = options.now?.() ?? new Date();
  const cached = await tryReadPublicGamesCatalogFromStore(store, now.getTime());
  if (cached) {
    const body = JSON.stringify(cached);
    return {
      data: cached,
      body,
      etag: computeEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const built = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "games-catalog", async (tx) => {
        const snapshot = await buildPublicGamesCatalogSnapshot(tx as unknown as DrizzleDB, now);
        await storePutJson(store, GAME_PROJECTION_KEYS.gamesCatalog, snapshot);
        return snapshot;
      })
    : await buildPublicGamesCatalogSnapshot(db, now);
  const body = JSON.stringify(built);
  return {
    data: built,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: store.backend !== "disabled",
  };
}

export async function refreshPublicGamesCatalogSnapshot(
  db: DrizzleDB,
  store: PublicProjectionStore,
  now = new Date(),
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  await withSnapshotProjectionLock(db, "games-catalog", async (tx) => {
    const snapshot = await buildPublicGamesCatalogSnapshot(tx as unknown as DrizzleDB, now);
    await storePutJson(store, GAME_PROJECTION_KEYS.gamesCatalog, snapshot);
  });
  return [GAME_PROJECTION_KEYS.gamesCatalog];
}

export async function readPublicGamesPageSnapshot(
  db: DrizzleDB,
  searchParams: URLSearchParams,
  options: GameProjectionReadOptions,
): Promise<ProjectionReadResult<PublicGamesPageResult>> {
  const { store } = options;
  const nowMs = (options.now?.() ?? new Date()).getTime();

  // 1. Check whether this matches one of the pre-built `/games` overview shelves.
  const overviewLookup = normalizedOverviewLookupKey(searchParams);
  if (overviewLookup) {
    const overview = await storeGetJson(store, GAMES_OVERVIEW_DEFAULT_KEY, isGamesOverviewSnapshot);
    const matched = overview?.pages[overviewLookup];
    if (matched && !isPublicGamesPageStaleForActiveInfluence(overview?.generatedAt, matched, nowMs)) {
      const body = JSON.stringify(matched);
      return {
        data: matched,
        body,
        etag: computeEtag(body),
        source: "hit",
        dbState: "bypassed",
        cacheablePublic: true,
      };
    }
  }

  // 2. Check whether this matches a canonical cursor-less collection page.
  const collectionKey = canonicalPublicGamesCollectionKey(searchParams);
  if (collectionKey) {
    const cached = await storeGetJson(
      store,
      GAME_PROJECTION_KEYS.gamesCollection(collectionKey),
      isGamesCollectionSnapshot,
    );
    if (cached && !isPublicGamesPageStaleForActiveInfluence(cached.generatedAt, cached.page, nowMs)) {
      const body = JSON.stringify(cached.page);
      return {
        data: cached.page,
        body,
        etag: computeEtag(body),
        source: "hit",
        dbState: "bypassed",
        cacheablePublic: true,
      };
    }
  }

  // 3. Check the unified S3 public games catalog (serves ANY filter, status, limit, or cursor page with 0 DB queries!).
  const catalog = await tryReadPublicGamesCatalogFromStore(store, nowMs);
  if (catalog) {
    const page = slicePublicGamesCatalogForPage(catalog, searchParams);
    const body = JSON.stringify(page);
    return {
      data: page,
      body,
      etag: computeEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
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
        await storePutJson(
          store,
          GAME_PROJECTION_KEYS.gamesCollection(persistCollectionKey),
          snapshot,
        );
      }
      const body = JSON.stringify(page);
      return {
        data: page,
        body,
        etag: computeEtag(body),
        source: "miss" as const,
        dbState,
        cacheablePublic: Boolean(persistCollectionKey),
      };
    });
  }

  if (store.backend !== "disabled") {
    const now = options.now?.() ?? new Date();
    const catalog = await withSnapshotProjectionLock(db, "games-catalog", async (tx) => {
      const snapshot = await buildPublicGamesCatalogSnapshot(tx as unknown as DrizzleDB, now);
      await storePutJson(store, GAME_PROJECTION_KEYS.gamesCatalog, snapshot);
      return snapshot;
    });
    const page = slicePublicGamesCatalogForPage(catalog, searchParams);
    const body = JSON.stringify(page);
    return {
      data: page,
      body,
      etag: computeEtag(body),
      source: "miss",
      dbState,
      cacheablePublic: true,
    };
  }

  const page = await readPublicGamesPage(db, searchParams);
  const body = JSON.stringify(page);
  return {
    data: page,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: false,
  };
}

// ---------------------------------------------------------------------------
// 2. Public Championship Projections (`championships/by-slug/<slug>.json`)
// ---------------------------------------------------------------------------

export interface PublicChampionshipDocumentSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  slug: string;
  event: PublicChampionshipSnapshot;
}

function isChampionshipDocumentSnapshot(value: unknown): value is PublicChampionshipDocumentSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.slug === "string"
    && Boolean(r.event && typeof r.event === "object" && !Array.isArray(r.event))
  );
}

export async function readPublicChampionshipSnapshot(
  db: DrizzleDB,
  slugOrId: string,
  options: GameProjectionReadOptions,
): Promise<ProjectionReadResult<PublicChampionshipSnapshot> | null> {
  const { store } = options;
  const trimmed = slugOrId.trim();
  if (isSafeSlug(trimmed)) {
    const cached = await storeGetJson(
      store,
      GAME_PROJECTION_KEYS.championshipBySlug(trimmed),
      isChampionshipDocumentSnapshot,
    );
    if (cached) {
      const body = JSON.stringify(cached.event);
      return {
        data: cached.event,
        body,
        etag: computeEtag(body),
        source: "hit",
        dbState: "bypassed",
        cacheablePublic: true,
      };
    }
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  let event = await readChampionship(db, trimmed);
  if (!event) return null;

  if (store.backend !== "disabled" && isSafeSlug(event.slug)) {
    const lockedEvent = await withChampionshipProjectionLock(db, event.id, async (tx) => {
      const [fresh] = await tx
        .select({ slug: schema.championshipEvents.slug, published: schema.championshipEvents.published })
        .from(schema.championshipEvents)
        .where(eq(schema.championshipEvents.id, event!.id))
        .limit(1);
      if (!fresh?.published || !isSafeSlug(fresh.slug)) return null;
      const freshEvent = await readChampionship(tx as unknown as DrizzleDB, fresh.slug);
      if (!freshEvent) return null;
      const doc: PublicChampionshipDocumentSnapshot = {
        schemaVersion: 1,
        generatedAt: now.toISOString(),
        slug: fresh.slug,
        event: freshEvent,
      };
      await storePutJson(store, GAME_PROJECTION_KEYS.championshipBySlug(fresh.slug), doc);
      return freshEvent;
    });
    if (lockedEvent) event = lockedEvent;
  }
  const body = JSON.stringify(event);
  return {
    data: event,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}

export async function refreshPublicChampionshipSnapshots(
  db: DrizzleDB,
  store: PublicProjectionStore,
  options: { now?: Date; eventId?: string | null } = {},
): Promise<{ updatedKeys: string[]; deletedKeys: string[] }> {
  if (store.backend === "disabled") return { updatedKeys: [], deletedKeys: [] };
  const now = options.now ?? new Date();
  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];

  const allEvents = await db
    .select({
      id: schema.championshipEvents.id,
      slug: schema.championshipEvents.slug,
      published: schema.championshipEvents.published,
    })
    .from(schema.championshipEvents);

  for (const row of allEvents) {
    if (!isSafeSlug(row.slug)) continue;
    const key = GAME_PROJECTION_KEYS.championshipBySlug(row.slug);
    await withChampionshipProjectionLock(db, row.id, async (tx) => {
      const [fresh] = await tx
        .select({ slug: schema.championshipEvents.slug, published: schema.championshipEvents.published })
        .from(schema.championshipEvents)
        .where(eq(schema.championshipEvents.id, row.id))
        .limit(1);
      if (!fresh?.published) {
        await store.delete(key);
        deletedKeys.push(key);
        return;
      }
      const event = await readChampionship(tx as unknown as DrizzleDB, fresh.slug);
      if (event) {
        const doc: PublicChampionshipDocumentSnapshot = {
          schemaVersion: 1,
          generatedAt: now.toISOString(),
          slug: fresh.slug,
          event,
        };
        await store.put(GAME_PROJECTION_KEYS.championshipBySlug(fresh.slug), JSON.stringify(doc));
        updatedKeys.push(GAME_PROJECTION_KEYS.championshipBySlug(fresh.slug));
      } else {
        await store.delete(key);
        deletedKeys.push(key);
      }
    });
  }
  return { updatedKeys, deletedKeys };
}

// ---------------------------------------------------------------------------
// 3. Global Leaderboard & Award Definitions
// ---------------------------------------------------------------------------

export interface PublicLeaderboardEntry {
  rank: number;
  player: ReturnType<typeof publicPlayerLinkIdentity>;
  displayName: string;
  rating: number;
  gamesPlayed: number;
  gamesWon: number;
  winRate: number;
  peakRating: number;
}

export interface PublicLeaderboardSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  entries: PublicLeaderboardEntry[];
}

function isLeaderboardSnapshot(value: unknown): value is PublicLeaderboardSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.schemaVersion === 1 && Array.isArray(r.entries);
}

export async function buildPublicLeaderboardSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<PublicLeaderboardSnapshot> {
  const rows = await db
    .select({
      id: schema.users.id,
      publicId: schema.users.publicId,
      handle: schema.users.handle,
      displayName: schema.users.displayName,
      walletAddress: schema.users.walletAddress,
      rating: schema.users.rating,
      gamesPlayed: schema.users.gamesPlayed,
      gamesWon: schema.users.gamesWon,
      peakRating: schema.users.peakRating,
    })
    .from(schema.users)
    .where(sql`${schema.users.deletedAt} IS NULL`)
    .orderBy(desc(schema.users.rating))
    .limit(100);

  const entries: PublicLeaderboardEntry[] = rows
    .filter((row) => row.gamesPlayed > 0)
    .map((r, i) => ({
      rank: i + 1,
      player: publicPlayerLinkIdentity(r),
      displayName: publicPlayerDisplayName(r),
      rating: r.rating,
      gamesPlayed: r.gamesPlayed,
      gamesWon: r.gamesWon,
      winRate: r.gamesPlayed > 0 ? r.gamesWon / r.gamesPlayed : 0,
      peakRating: r.peakRating,
    }));

  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    entries,
  };
}

export async function readPublicLeaderboardSnapshot(
  db: DrizzleDB,
  options: GameProjectionReadOptions,
): Promise<ProjectionReadResult<PublicLeaderboardEntry[]>> {
  const { store } = options;
  const cached = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.leaderboardGlobal,
    isLeaderboardSnapshot,
  );
  if (cached) {
    const body = JSON.stringify(cached.entries);
    return {
      data: cached.entries,
      body,
      etag: computeEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  if (store.backend !== "disabled") {
    return withSnapshotProjectionLock(db, "leaderboard-global", async (tx) => {
      const snapshot = await buildPublicLeaderboardSnapshot(
        tx as unknown as DrizzleDB,
        options.now?.() ?? new Date(),
      );
      await storePutJson(store, GAME_PROJECTION_KEYS.leaderboardGlobal, snapshot);
      const body = JSON.stringify(snapshot.entries);
      return {
        data: snapshot.entries,
        body,
        etag: computeEtag(body),
        source: "miss" as const,
        dbState,
        cacheablePublic: true,
      };
    });
  }
  const snapshot = await buildPublicLeaderboardSnapshot(db, options.now?.() ?? new Date());
  const body = JSON.stringify(snapshot.entries);
  return {
    data: snapshot.entries,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}

export interface PublicAwardDefinitionsSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  definitions: Awaited<ReturnType<typeof publicAwardDefinitions>>;
}

function isAwardDefinitionsSnapshot(value: unknown): value is PublicAwardDefinitionsSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.schemaVersion === 1 && Array.isArray(r.definitions);
}

export async function buildPublicAwardDefinitionsSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<PublicAwardDefinitionsSnapshot> {
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    definitions: await publicAwardDefinitions(db),
  };
}

export async function readPublicAwardDefinitionsSnapshot(
  db: DrizzleDB,
  options: GameProjectionReadOptions,
): Promise<ProjectionReadResult<{ definitions: PublicAwardDefinitionsSnapshot["definitions"] }>> {
  const { store } = options;
  const cached = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.awardDefinitions,
    isAwardDefinitionsSnapshot,
  );
  if (cached) {
    const data = { definitions: cached.definitions };
    const body = JSON.stringify(data);
    return {
      data,
      body,
      etag: computeEtag(body),
      source: "hit",
      dbState: "bypassed",
      cacheablePublic: true,
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const snapshot = await buildPublicAwardDefinitionsSnapshot(db, options.now?.() ?? new Date());
  await storePutJson(store, GAME_PROJECTION_KEYS.awardDefinitions, snapshot);
  const data = { definitions: snapshot.definitions };
  const body = JSON.stringify(data);
  return {
    data,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: true,
  };
}

// ---------------------------------------------------------------------------
// 4. Completed Public Game View Projections (`games/completed-views/<slug>/<view>.json`)
// ---------------------------------------------------------------------------

interface CompletedGameIdPointer {
  schemaVersion: 1;
  gameId: string;
  slug: string;
  gameKind: HouseGameKind;
}

function isCompletedGameIdPointer(value: unknown): value is CompletedGameIdPointer {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.gameId === "string"
    && typeof r.slug === "string"
    && isSafeSlug(r.slug)
    && isOrdinaryGameKind(r.gameKind)
  );
}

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
  const trimmed = idOrSlug.trim();
  if (!trimmed) return null;
  if (isUuidShapedPublicIdentity(trimmed)) {
    const pointer = await storeGetJson(
      store,
      GAME_PROJECTION_KEYS.completedGameIdIndex(trimmed),
      isCompletedGameIdPointer,
    );
    return pointer?.gameId.toLowerCase() === trimmed.toLowerCase() ? pointer : null;
  }
  return isSafeSlug(trimmed) ? { slug: trimmed } : null;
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
    && isSafeSlug(r.slug)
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
  const entry = await storeGetJson(
    store,
    COMPLETED_GAME_ENTRY_KEY(resolved.slug),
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
  const envelope = await storeGetJson(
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
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
): Promise<void> {
  if (store.backend === "disabled") return;
  if (
    game.status !== "completed"
    || !isOrdinaryGameKind(game.gameKind)
    || Boolean(game.hiddenAt)
    || storedGameVisibility(game.config) !== "public"
    || !isSafeSlug(game.slug)
    || !isUuidShapedPublicIdentity(game.id)
  ) {
    return;
  }
  const pointer: CompletedGameIdPointer = {
    schemaVersion: 1,
    gameId: game.id,
    slug: game.slug,
    gameKind: game.gameKind,
  };
  await storePutJson(store, GAME_PROJECTION_KEYS.completedGameIdIndex(game.id), pointer);
}

export async function writeCompletedGameViewToStore<T>(
  db: DrizzleDB,
  store: PublicProjectionStore,
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
  view: CompletedGameViewName,
  payload: T,
  now = new Date(),
): Promise<boolean> {
  if (store.backend === "disabled") return false;
  if (
    game.status !== "completed"
    || !isOrdinaryGameKind(game.gameKind)
    || Boolean(game.hiddenAt)
    || storedGameVisibility(game.config) !== "public"
    || !isSafeSlug(game.slug)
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
      || !isSafeSlug(fresh.slug)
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
    await Promise.all([
      storePutJson(store, GAME_PROJECTION_KEYS.completedGameView(fresh.slug, view), envelope),
      writeCompletedGameIdIndexToStore(store, fresh),
    ]);
    return true;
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
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
  view: CompletedGameViewName,
  mergeEntries: (
    existing: Record<string, V>,
    tx: DrizzleDB,
  ) => Record<string, V> | null | Promise<Record<string, V> | null>,
  now = new Date(),
  options: { strictWrite?: boolean } = {},
): Promise<boolean> {
  if (store.backend === "disabled") return false;
  if (
    game.status !== "completed"
    || !isOrdinaryGameKind(game.gameKind)
    || Boolean(game.hiddenAt)
    || storedGameVisibility(game.config) !== "public"
    || !isSafeSlug(game.slug)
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
      || !isSafeSlug(fresh.slug)
      || !isOrdinaryGameKind(fresh.gameKind)
    ) {
      return false;
    }
    const viewKey = GAME_PROJECTION_KEYS.completedGameView(fresh.slug, view);
    const current = options.strictWrite
      ? await storeGetJsonStrict(store, viewKey, isCompletedGameViewEnvelope)
      : await storeGetJson(store, viewKey, isCompletedGameViewEnvelope);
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
    if (options.strictWrite) {
      await store.put(viewKey, JSON.stringify(envelope));
      await writeCompletedGameIdIndexToStore(store, fresh);
    } else {
      await Promise.all([
        storePutJson(store, viewKey, envelope),
        writeCompletedGameIdIndexToStore(store, fresh),
      ]);
    }
    return true;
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
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
  view: CompletedGameViewName,
  build: (tx: DrizzleDB) => Promise<{ payload: T; shouldCache?: boolean; additionalViews?: readonly CompletedGameViewName[] }>,
  now = new Date(),
): Promise<T> {
  if (
    store.backend === "disabled"
    || game.status !== "completed"
    || !isOrdinaryGameKind(game.gameKind)
    || Boolean(game.hiddenAt)
    || storedGameVisibility(game.config) !== "public"
    || !isSafeSlug(game.slug)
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
      || !isSafeSlug(fresh.slug)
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
    await Promise.all([
      ...[...targetViews].map((targetView) =>
        storePutJson(store, GAME_PROJECTION_KEYS.completedGameView(fresh.slug, targetView), envelope),
      ),
      writeCompletedGameIdIndexToStore(store, fresh),
    ]);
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

interface PublicNonCompletedGameIdPointer {
  schemaVersion: 1;
  gameId: string;
  slug: string;
  gameKind: HouseGameKind;
  status: "waiting" | "cancelled";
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

function isPublicNonCompletedGameIdPointer(value: unknown): value is PublicNonCompletedGameIdPointer {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.gameId === "string"
    && typeof r.slug === "string"
    && isSafeSlug(r.slug)
    && isOrdinaryGameKind(r.gameKind)
    && (r.status === "waiting" || r.status === "cancelled")
  );
}

function isPublicNonCompletedGameEntrySnapshot(value: unknown): value is PublicGameEntryMetadataSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.generatedAt === "string"
    && typeof r.id === "string"
    && typeof r.slug === "string"
    && isSafeSlug(r.slug)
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
    && isSafeSlug(r.slug)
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
      && isSafeSlug(r.slug)
      && isOrdinaryGameKind(r.gameKind)
      && (r.status === "waiting" || r.status === "cancelled")
      && r.visibility === "public"
      && r.view === expectedView
      && "payload" in r
    );
  };
}

async function resolvePublicNonCompletedSlugFromStore(
  store: PublicProjectionStore,
  idOrSlug: string,
): Promise<{ slug: string; gameId?: string } | null> {
  if (store.backend === "disabled") return null;
  const trimmed = idOrSlug.trim();
  if (!trimmed) return null;
  if (isUuidShapedPublicIdentity(trimmed)) {
    const pointer = await storeGetJson(
      store,
      GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(trimmed),
      isPublicNonCompletedGameIdPointer,
    );
    if (pointer) return { slug: pointer.slug, gameId: pointer.gameId };
    return null;
  }
  return isSafeSlug(trimmed) ? { slug: trimmed } : null;
}

export async function readPublicNonCompletedGameEntryFromStore(
  store: PublicProjectionStore,
  idOrSlug: string,
): Promise<PublicGameEntryMetadataSnapshot | null> {
  const resolved = await resolvePublicNonCompletedSlugFromStore(store, idOrSlug);
  if (!resolved) return null;
  const snapshot = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.publicNonCompletedGameEntry(resolved.slug),
    isPublicNonCompletedGameEntrySnapshot,
  );
  if (!snapshot) return null;
  if (resolved.gameId && snapshot.id !== resolved.gameId) return null;
  return snapshot;
}

export async function writePublicNonCompletedGameEntryToStore(
  store: PublicProjectionStore,
  snapshot: PublicGameEntryMetadataSnapshot,
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
): Promise<boolean> {
  if (
    store.backend === "disabled"
    || !isCacheableIdlePublicNonCompletedGame(game)
    || !isOrdinaryGameKind(game.gameKind)
    || !isSafeSlug(game.slug)
    || (game.status !== "waiting" && game.status !== "cancelled")
  ) {
    return false;
  }
  const pointer: PublicNonCompletedGameIdPointer = {
    schemaVersion: 1,
    gameId: game.id,
    slug: game.slug,
    gameKind: game.gameKind,
    status: game.status,
  };
  await Promise.all([
    storePutJson(store, GAME_PROJECTION_KEYS.publicNonCompletedGameEntry(game.slug), snapshot),
    isUuidShapedPublicIdentity(game.id)
      ? storePutJson(store, GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(game.id), pointer)
      : Promise.resolve(),
  ]);
  return true;
}

export async function readPublicNonCompletedCardPortraitsFromStore<T>(
  store: PublicProjectionStore,
  idOrSlug: string,
): Promise<PublicNonCompletedCardPortraitsEnvelope<T> | null> {
  const resolved = await resolvePublicNonCompletedSlugFromStore(store, idOrSlug);
  if (!resolved) return null;
  const envelope = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.publicNonCompletedGameCardPortraits(resolved.slug),
    isPublicNonCompletedCardPortraitsEnvelope,
  );
  if (!envelope) return null;
  if (resolved.gameId && envelope.gameId !== resolved.gameId) return null;
  return envelope as PublicNonCompletedCardPortraitsEnvelope<T>;
}

export async function readPublicNonCompletedGameViewFromStore<T>(
  store: PublicProjectionStore,
  idOrSlug: string,
  view: PublicNonCompletedGameViewName,
): Promise<PublicNonCompletedGameViewEnvelope<T> | null> {
  const resolved = await resolvePublicNonCompletedSlugFromStore(store, idOrSlug);
  if (!resolved) return null;
  const envelope = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.publicNonCompletedGameView(resolved.slug, view),
    isPublicNonCompletedGameViewEnvelope(view),
  );
  if (!envelope) return null;
  if (resolved.gameId && envelope.gameId !== resolved.gameId) return null;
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
  options: { now?: Date; onWritten?: () => void } = {},
): Promise<T> {
  const now = options.now ?? new Date();
  if (
    store.backend === "disabled"
    || !isCacheableIdlePublicNonCompletedGame(game)
    || !isSafeSlug(game.slug)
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
      || !isSafeSlug(fresh.slug)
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
    const pointer: PublicNonCompletedGameIdPointer = {
      schemaVersion: 1,
      gameId: fresh.id,
      slug: fresh.slug,
      gameKind: fresh.gameKind,
      status: fresh.status,
    };
    await Promise.all([
      storePutJson(store, GAME_PROJECTION_KEYS.publicNonCompletedGameView(fresh.slug, view), envelope),
      isUuidShapedPublicIdentity(fresh.id)
        ? storePutJson(store, GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(fresh.id), pointer)
        : Promise.resolve(),
    ]);
    options.onWritten?.();
    return built.payload;
  });
}

export async function mergePublicNonCompletedCardPortraitsToStore<V>(
  db: DrizzleDB,
  store: PublicProjectionStore,
  game: { id: string; slug: string; gameKind: string; status: string; hiddenAt: string | null; config: string },
  mergeEntries: (
    existing: Record<string, V>,
    tx: DrizzleDB,
  ) => Record<string, V> | null | Promise<Record<string, V> | null>,
  now = new Date(),
  options: { strictWrite?: boolean } = {},
): Promise<boolean> {
  if (
    store.backend === "disabled"
    || !isCacheableIdlePublicNonCompletedGame(game)
    || !isSafeSlug(game.slug)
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
      || !isSafeSlug(fresh.slug)
      || (fresh.status !== "waiting" && fresh.status !== "cancelled")
    ) {
      return false;
    }
    const portraitsKey = GAME_PROJECTION_KEYS.publicNonCompletedGameCardPortraits(fresh.slug);
    const current = options.strictWrite
      ? await storeGetJsonStrict(store, portraitsKey, isPublicNonCompletedCardPortraitsEnvelope)
      : await storeGetJson(store, portraitsKey, isPublicNonCompletedCardPortraitsEnvelope);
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
    const pointer: PublicNonCompletedGameIdPointer = {
      schemaVersion: 1,
      gameId: fresh.id,
      slug: fresh.slug,
      gameKind: fresh.gameKind,
      status: fresh.status,
    };
    if (options.strictWrite) {
      await store.put(portraitsKey, JSON.stringify(envelope));
      if (isUuidShapedPublicIdentity(fresh.id)) {
        await storePutJson(store, GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(fresh.id), pointer);
      }
    } else {
      await Promise.all([
        storePutJson(store, portraitsKey, envelope),
        isUuidShapedPublicIdentity(fresh.id)
          ? storePutJson(store, GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(fresh.id), pointer)
          : Promise.resolve(),
      ]);
    }
    return true;
  });
}

export async function purgePublicNonCompletedGameProjections(
  store: PublicProjectionStore,
  target: {
    gameId?: string | null;
    gameSlug?: string | null;
    portraitsOnly?: boolean;
    viewsOnly?: boolean;
    bestEffort?: boolean;
  },
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  const keys = new Set<string>();
  const slug = target.gameSlug?.trim();
  const gameId = target.gameId?.trim();

  const addSlugKeys = (s: string) => {
    keys.add(GAME_PROJECTION_KEYS.publicNonCompletedGameCardPortraits(s));
    if (!target.portraitsOnly) {
      for (const view of PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES) {
        keys.add(GAME_PROJECTION_KEYS.publicNonCompletedGameView(s, view));
      }
    }
    if (!target.portraitsOnly && !target.viewsOnly) {
      keys.add(GAME_PROJECTION_KEYS.publicNonCompletedGameEntry(s));
    }
  };

  if (slug && isSafeSlug(slug)) {
    addSlugKeys(slug);
  }
  if (gameId && isUuidShapedPublicIdentity(gameId)) {
    if (!slug) {
      const pointer = await storeGetJson(
        store,
        GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId),
        isPublicNonCompletedGameIdPointer,
      );
      if (pointer?.slug && isSafeSlug(pointer.slug)) {
        addSlugKeys(pointer.slug);
      }
    }
    if (!target.portraitsOnly && !target.viewsOnly) {
      keys.add(GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId));
    }
  }

  if (keys.size === 0) return [];
  const keyList = [...keys];
  const results = await Promise.allSettled(keyList.map((key) => store.delete(key)));
  const deleted: string[] = [];
  const failures: Array<{ key: string; reason: unknown }> = [];
  for (let i = 0; i < keyList.length; i += 1) {
    const res = results[i]!;
    if (res.status === "fulfilled") {
      deleted.push(keyList[i]!);
    } else {
      failures.push({ key: keyList[i]!, reason: res.reason });
    }
  }
  if (failures.length > 0 && !target.bestEffort) {
    const first = failures[0]!;
    const detail = first.reason instanceof Error ? first.reason.message : String(first.reason);
    throw new Error(
      `Failed to delete ${failures.length} public non-completed game projection key(s) (first: ${first.key}: ${detail})`,
      { cause: first.reason },
    );
  }
  return deleted;
}

/**
 * Purges identity-bearing completed-game views (`detail`, replay frames,
 * presentation, Werewolf views/lobby) for every completed game — and any
 * cached public non-completed (`waiting`/`cancelled`) entry/portraits — in
 * which any of the given agent profiles participated. Serializes each game's
 * purge under `withGameProjectionLock` so concurrent cache-miss readers cannot
 * re-persist deleted-account owner identities or stale profile metadata.
 */
export async function purgeCompletedGameIdentityViewsForAgents(
  db: DrizzleDB,
  store: PublicProjectionStore,
  agentIds: readonly string[],
  options: { bestEffort?: boolean; excludeCardPortraits?: boolean } = {},
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  const uniqueAgentIds = [...new Set(agentIds.filter(Boolean))];
  if (uniqueAgentIds.length === 0) return [];

  const [influenceGames, werewolfGames] = await Promise.all([
    db
      .selectDistinct({ id: schema.games.id, slug: schema.games.slug, status: schema.games.status })
      .from(schema.gamePlayers)
      .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
      .where(
        and(
          inArray(schema.gamePlayers.agentProfileId, uniqueAgentIds),
          inArray(schema.games.status, ["completed", "waiting", "cancelled"]),
        ),
      ),
    db
      .selectDistinct({ id: schema.games.id, slug: schema.games.slug, status: schema.games.status })
      .from(schema.werewolfLobbySeats)
      .innerJoin(schema.games, eq(schema.werewolfLobbySeats.gameId, schema.games.id))
      .where(
        and(
          inArray(schema.werewolfLobbySeats.agentProfileId, uniqueAgentIds),
          inArray(schema.games.status, ["completed", "waiting", "cancelled"]),
        ),
      ),
  ]);

  const byGameId = new Map<string, { slug: string; status: string }>();
  for (const row of [...influenceGames, ...werewolfGames]) {
    if (row.id && row.slug && isSafeSlug(row.slug)) {
      byGameId.set(row.id, { slug: row.slug, status: row.status });
    }
  }
  const sortedGames = [...byGameId.entries()].sort(([a], [b]) => a.localeCompare(b));
  const deleted: string[] = [];

  const completedIdentityViews = options.excludeCardPortraits
    ? IDENTITY_BEARING_COMPLETED_GAME_VIEWS.filter((view) => view !== "card-portraits")
    : IDENTITY_BEARING_COMPLETED_GAME_VIEWS;

  for (const [gameId, { slug, status }] of sortedGames) {
    const keys =
      status === "completed"
        ? completedIdentityViews.map((view) =>
            GAME_PROJECTION_KEYS.completedGameView(slug, view),
          )
        : [
            GAME_PROJECTION_KEYS.publicNonCompletedGameEntry(slug),
            ...(options.excludeCardPortraits
              ? []
              : [GAME_PROJECTION_KEYS.publicNonCompletedGameCardPortraits(slug)]),
            ...PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES.map((view) =>
              GAME_PROJECTION_KEYS.publicNonCompletedGameView(slug, view),
            ),
            ...(isUuidShapedPublicIdentity(gameId)
              ? [GAME_PROJECTION_KEYS.publicNonCompletedGameIdIndex(gameId)]
              : []),
          ];
    const deleteForGame = async () => {
      const results = await Promise.allSettled(keys.map((key) => store.delete(key)));
      const failures: Array<{ key: string; reason: unknown }> = [];
      for (let i = 0; i < keys.length; i += 1) {
        const res = results[i]!;
        if (res.status === "fulfilled") {
          deleted.push(keys[i]!);
        } else {
          failures.push({ key: keys[i]!, reason: res.reason });
        }
      }
      if (failures.length > 0 && !options.bestEffort) {
        const first = failures[0]!;
        const detail = first.reason instanceof Error ? first.reason.message : String(first.reason);
        throw new Error(
          `Failed to delete ${failures.length} identity-bearing game view key(s) (first: ${first.key}: ${detail})`,
          { cause: first.reason },
        );
      }
    };
    if (options.bestEffort) {
      await deleteForGame();
    } else {
      await withGameProjectionLock(db, gameId, deleteForGame);
    }
  }
  return deleted;
}

/**
 * Purges idle public non-completed (`waiting`/`cancelled`) page views
 * (`detail`, `werewolf-lobby`) for the given games, serialized under each
 * game's per-game projection lock so concurrent cache-miss writes cannot
 * resurrect stale season/championship/model metadata.
 */
export async function purgePublicNonCompletedGameViewsForGames(
  db: DrizzleDB,
  store: PublicProjectionStore,
  games: readonly { id: string; slug: string }[],
  options: { bestEffort?: boolean } = {},
): Promise<string[]> {
  if (store.backend === "disabled" || games.length === 0) return [];
  const byId = new Map<string, string>();
  for (const game of games) {
    if (game.id && game.slug && isSafeSlug(game.slug)) {
      byId.set(game.id, game.slug);
    }
  }
  const sorted = [...byId.entries()].sort(([a], [b]) => a.localeCompare(b));
  const deleted: string[] = [];
  for (const [gameId, slug] of sorted) {
    const deleteForGame = async () => {
      const removed = await purgePublicNonCompletedGameProjections(store, {
        gameId,
        gameSlug: slug,
        viewsOnly: true,
        bestEffort: options.bestEffort,
      });
      deleted.push(...removed);
    };
    if (options.bestEffort) {
      await deleteForGame();
    } else {
      await withGameProjectionLock(db, gameId, deleteForGame);
    }
  }
  return deleted;
}

export async function purgeCompletedGameViewProjections(
  store: PublicProjectionStore,
  target: {
    gameId?: string | null;
    gameSlug?: string | null;
    includeEntry?: boolean;
    views?: readonly CompletedGameViewName[];
    bestEffort?: boolean;
  },
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  const keys = new Set<string>();
  const slug = target.gameSlug?.trim();
  const gameId = target.gameId?.trim();
  const targetedViews = target.views && target.views.length > 0 ? target.views : null;
  const viewsToDelete: readonly CompletedGameViewName[] = targetedViews ?? COMPLETED_GAME_VIEW_NAMES;

  if (slug && isSafeSlug(slug)) {
    if (target.includeEntry) {
      keys.add(COMPLETED_GAME_ENTRY_KEY(slug));
    }
    for (const view of viewsToDelete) {
      keys.add(GAME_PROJECTION_KEYS.completedGameView(slug, view));
    }
  }
  if (gameId && isUuidShapedPublicIdentity(gameId)) {
    // Also check if an existing id-index points to a slug we didn't know yet.
    if (!slug) {
      let pointer: CompletedGameIdPointer | null = null;
      if (target.bestEffort) {
        pointer = await storeGetJson(
          store,
          GAME_PROJECTION_KEYS.completedGameIdIndex(gameId),
          isCompletedGameIdPointer,
        );
      } else {
        const entry = await store.get(GAME_PROJECTION_KEYS.completedGameIdIndex(gameId));
        if (entry) {
          try {
            const parsed: unknown = JSON.parse(entry.body);
            if (isCompletedGameIdPointer(parsed)) {
              pointer = parsed;
            }
          } catch {
            // Corrupt pointer body; still remove the pointer key below.
          }
        }
      }
      if (pointer?.slug && isSafeSlug(pointer.slug)) {
        if (target.includeEntry) {
          keys.add(COMPLETED_GAME_ENTRY_KEY(pointer.slug));
        }
        for (const view of viewsToDelete) {
          keys.add(GAME_PROJECTION_KEYS.completedGameView(pointer.slug, view));
        }
      }
    }
    if (!targetedViews || target.includeEntry) {
      keys.add(GAME_PROJECTION_KEYS.completedGameIdIndex(gameId));
    }
  }

  if (keys.size === 0) return [];
  const keyList = [...keys];
  const results = await Promise.allSettled(keyList.map((key) => store.delete(key)));
  const deleted: string[] = [];
  const failures: Array<{ key: string; reason: unknown }> = [];
  for (let i = 0; i < keyList.length; i += 1) {
    const res = results[i]!;
    if (res.status === "fulfilled") {
      deleted.push(keyList[i]!);
    } else {
      failures.push({ key: keyList[i]!, reason: res.reason });
    }
  }
  if (failures.length > 0 && !target.bestEffort) {
    const first = failures[0]!;
    const detail = first.reason instanceof Error ? first.reason.message : String(first.reason);
    throw new Error(
      `Failed to delete ${failures.length} completed-game projection key(s) (first: ${first.key}: ${detail})`,
      { cause: first.reason },
    );
  }
  return deleted;
}

// ---------------------------------------------------------------------------
// 5. Public Share Link Resolution Projection (`share-links/by-code/<code>.json`)
// ---------------------------------------------------------------------------

interface StoredShareLinkProjection {
  schemaVersion: 1;
  generatedAt: string;
  code: string;
  path: string;
  hasOwner: boolean;
  signupCampaign?: true;
  targetKind: "static" | "signup_campaign" | "game" | "agent" | "profile";
  targetIdentifier?: string;
}

function isStoredShareLinkProjection(value: unknown): value is StoredShareLinkProjection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.code === "string"
    && SHARE_CODE_PATTERN.test(r.code)
    && typeof r.path === "string"
    && typeof r.hasOwner === "boolean"
    && (
      r.targetKind === "static"
      || r.targetKind === "signup_campaign"
      || r.targetKind === "game"
      || r.targetKind === "agent"
      || r.targetKind === "profile"
    )
  );
}

async function isShareTargetStillCachedInStore(
  store: PublicProjectionStore,
  cached: StoredShareLinkProjection,
): Promise<boolean> {
  if (cached.targetKind === "static" || cached.targetKind === "signup_campaign") {
    return true;
  }
  const id = cached.targetIdentifier?.trim();
  if (!id) return false;
  if (cached.targetKind === "game") {
    return Boolean(await readCompletedGameEntryMetadataFromStore(store, id));
  }
  if (cached.targetKind === "agent") {
    if (!isUuidShapedPublicIdentity(id)) return false;
    return Boolean(await store.get(PROFILE_PROJECTION_KEYS.agentProfileById(id)));
  }
  if (cached.targetKind === "profile") {
    const uuidId = normalizePublicPlayerUuid(id);
    if (uuidId) {
      return Boolean(await store.get(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(uuidId)));
    }
    const handleKey = normalizePublicPlayerHandleKey(id);
    if (handleKey) {
      const pointer = await store.get(PROFILE_PROJECTION_KEYS.playerHandlePointer(handleKey));
      if (!pointer) return false;
      try {
        const parsed = JSON.parse(pointer.body) as { publicId?: string };
        const targetPublicId = normalizePublicPlayerUuid(parsed?.publicId);
        return Boolean(
          targetPublicId
          && await store.get(PROFILE_PROJECTION_KEYS.playerProfileByPublicId(targetPublicId)),
        );
      } catch {
        return false;
      }
    }
  }
  return false;
}

export async function readPublicShareLinkSnapshot(
  db: DrizzleDB,
  code: string,
  options: GameProjectionReadOptions & { issueOpenTicket?: boolean },
): Promise<{
  link: { code: string; path: string; signupCampaign?: true; openTicket?: string } | null;
  source: "hit" | "miss";
  dbState: "bypassed" | "warm" | "woken";
}> {
  const { store, issueOpenTicket = true } = options;
  if (!SHARE_CODE_PATTERN.test(code)) {
    return { link: null, source: "miss", dbState: "bypassed" };
  }

  const cached = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.shareLinkByCode(code),
    isStoredShareLinkProjection,
  );
  if (cached && await isShareTargetStillCachedInStore(store, cached)) {
    if (cached.signupCampaign) {
      return {
        link: { code: cached.code, path: cached.path, signupCampaign: true as const },
        source: "hit",
        dbState: "bypassed",
      };
    }
    return {
      link: {
        code: cached.code,
        path: cached.path,
        ...(issueOpenTicket && cached.hasOwner ? { openTicket: createOpenTicket(cached.code) } : {}),
      },
      source: "hit",
      dbState: "bypassed",
    };
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const [row] = await db
    .select()
    .from(schema.houseShareLinks)
    .where(eq(schema.houseShareLinks.code, code))
    .limit(1);
  if (!row) {
    if (cached) await store.delete(GAME_PROJECTION_KEYS.shareLinkByCode(code));
    return { link: null, source: "miss", dbState };
  }

  const campaign = readSignupCampaignSharePath(row.path);
  if (campaign) {
    const doc: StoredShareLinkProjection = {
      schemaVersion: 1,
      generatedAt: (options.now?.() ?? new Date()).toISOString(),
      code: row.code,
      path: campaign.landing,
      hasOwner: false,
      signupCampaign: true,
      targetKind: "signup_campaign",
    };
    await storePutJson(store, GAME_PROJECTION_KEYS.shareLinkByCode(code), doc);
    return {
      link: { code: row.code, path: campaign.landing, signupCampaign: true as const },
      source: "miss",
      dbState,
    };
  }

  const target = parseHouseShareTarget(row.path);
  if (!await validateShareTarget(db, target)) {
    if (cached) await store.delete(GAME_PROJECTION_KEYS.shareLinkByCode(code));
    return { link: null, source: "miss", dbState };
  }

  // Persist share link projection only when its target is safely public and
  // either static, completed-public game, public agent, or public profile.
  let canCache = target.kind !== "game";
  let targetIdentifier = target.identifier;
  if (target.kind === "game" && target.identifier) {
    const [game] = await db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        gameKind: schema.games.gameKind,
        status: schema.games.status,
        hiddenAt: schema.games.hiddenAt,
        config: schema.games.config,
      })
      .from(schema.games)
      .where(or(eq(schema.games.id, target.identifier), eq(schema.games.slug, target.identifier)))
      .limit(1);
    if (
      game
      && isViewerGame(game)
      && game.status === "completed"
      && !game.hiddenAt
      && storedGameVisibility(game.config) === "public"
      && isSafeSlug(game.slug)
    ) {
      canCache = true;
      targetIdentifier = game.slug;
    }
  }

  if (canCache) {
    const doc: StoredShareLinkProjection = {
      schemaVersion: 1,
      generatedAt: (options.now?.() ?? new Date()).toISOString(),
      code: row.code,
      path: row.path,
      hasOwner: Boolean(row.ownerId),
      targetKind:
        target.kind === "game" || target.kind === "agent" || target.kind === "profile"
          ? target.kind
          : "static",
      ...(targetIdentifier ? { targetIdentifier } : {}),
    };
    await storePutJson(store, GAME_PROJECTION_KEYS.shareLinkByCode(code), doc);
  }

  return {
    link: {
      code: row.code,
      path: row.path,
      ...(issueOpenTicket && row.ownerId ? { openTicket: createOpenTicket(row.code) } : {}),
    },
    source: "miss",
    dbState,
  };
}

// ---------------------------------------------------------------------------
// 6. Immutable / Public Media Source Pointers (Agent Images, Voice Samples)
// ---------------------------------------------------------------------------

export interface StoredPayloadPointerDoc {
  schemaVersion: 1;
  generatedAt: string;
  payload: {
    storage: "private-payload-v1";
    key: string;
    codec: "binary" | "json-gzip" | "text-gzip";
    sha256: string;
    byteLength: number;
    storedSha256: string;
    storedByteLength: number;
  };
}

function isStoredPayloadPointerDoc(value: unknown): value is StoredPayloadPointerDoc {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.schemaVersion === 1 && isPublicPrivatePayloadPointer(r.payload);
}

const VALID_ASSET_HASH_RE = /^[a-f0-9]{64}$/i;
const VALID_VOICE_SEGMENT_RE = /^[a-z0-9._-]{1,64}$/i;

export async function readPublicAgentImagePointerFromStore(
  store: PublicProjectionStore,
  hash: string,
): Promise<StoredPayloadPointerDoc["payload"] | null> {
  if (store.backend === "disabled" || !VALID_ASSET_HASH_RE.test(hash)) return null;
  const cached = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.publicAgentImageByHash(hash),
    isStoredPayloadPointerDoc,
  );
  return cached?.payload ?? null;
}

export async function writePublicAgentImagePointerToStore(
  store: PublicProjectionStore,
  hash: string,
  payload: StoredPayloadPointerDoc["payload"],
  now = new Date(),
): Promise<void> {
  if (store.backend === "disabled" || !VALID_ASSET_HASH_RE.test(hash)) return;
  await storePutJson(store, GAME_PROJECTION_KEYS.publicAgentImageByHash(hash), {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    payload,
  } satisfies StoredPayloadPointerDoc);
}

export async function deletePublicAgentImagePointerFromStore(
  store: PublicProjectionStore,
  hash: string,
): Promise<void> {
  if (store.backend === "disabled" || !VALID_ASSET_HASH_RE.test(hash)) return;
  await store.delete(GAME_PROJECTION_KEYS.publicAgentImageByHash(hash));
}

export async function readVoiceSamplePointerFromStore(
  store: PublicProjectionStore,
  version: string,
  voice: string,
): Promise<StoredPayloadPointerDoc["payload"] | null> {
  if (
    store.backend === "disabled"
    || !VALID_VOICE_SEGMENT_RE.test(version)
    || !VALID_VOICE_SEGMENT_RE.test(voice)
  ) {
    return null;
  }
  const cached = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.voiceSample(version, voice),
    isStoredPayloadPointerDoc,
  );
  return cached?.payload ?? null;
}

export async function writeVoiceSamplePointerToStore(
  store: PublicProjectionStore,
  version: string,
  voice: string,
  payload: StoredPayloadPointerDoc["payload"],
  now = new Date(),
): Promise<void> {
  if (
    store.backend === "disabled"
    || !VALID_VOICE_SEGMENT_RE.test(version)
    || !VALID_VOICE_SEGMENT_RE.test(voice)
  ) {
    return;
  }
  await storePutJson(store, GAME_PROJECTION_KEYS.voiceSample(version, voice), {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    payload,
  } satisfies StoredPayloadPointerDoc);
}

// ---------------------------------------------------------------------------
// 7. Public Auth Settings Projections (`auth/signup-bucket.json`, `auth/invite-required.json`)
// ---------------------------------------------------------------------------

export interface PublicSignupBucketSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  bucket: SignupBucketState;
}

export interface PublicInviteRequiredSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  required: boolean;
}

function isPublicSignupBucketSnapshot(value: unknown): value is PublicSignupBucketSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  const b = r.bucket as Record<string, unknown> | undefined;
  return (
    r.schemaVersion === 1
    && typeof r.generatedAt === "string"
    && Boolean(b && typeof b === "object" && !Array.isArray(b))
    && typeof b!.rate === "number"
    && typeof b!.balance === "string"
    && typeof b!.updatedMs === "string"
  );
}

function isPublicInviteRequiredSnapshot(value: unknown): value is PublicInviteRequiredSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r.schemaVersion === 1
    && typeof r.generatedAt === "string"
    && typeof r.required === "boolean"
  );
}

export async function buildPublicSignupBucketSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<PublicSignupBucketSnapshot> {
  const bucket = await readSignupBucketState(db);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    bucket,
  };
}

export async function buildPublicInviteRequiredSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<PublicInviteRequiredSnapshot> {
  const required = await isInviteRequired(db);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    required,
  };
}

export async function readPublicSignupBucketSnapshot(
  db: DrizzleDB,
  options: GameProjectionReadOptions,
): Promise<ProjectionReadResult<PublicSignupBucketSnapshot>> {
  const { store } = options;
  if (store.backend !== "disabled") {
    const cached = await storeGetJson(
      store,
      GAME_PROJECTION_KEYS.authSignupBucket,
      isPublicSignupBucketSnapshot,
    );
    if (cached) {
      const body = JSON.stringify(cached);
      return {
        data: cached,
        body,
        etag: computeEtag(body),
        source: "hit",
        dbState: "bypassed",
        cacheablePublic: false,
      };
    }
  }
  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const built = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "auth-signup-bucket", async (tx) => {
        const snapshot = await buildPublicSignupBucketSnapshot(tx as unknown as DrizzleDB, now);
        await storePutJson(store, GAME_PROJECTION_KEYS.authSignupBucket, snapshot);
        return snapshot;
      })
    : await buildPublicSignupBucketSnapshot(db, now);
  const body = JSON.stringify(built);
  return {
    data: built,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: false,
  };
}

export interface OccupiedAgentNamesSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  names: string[];
}

export function isOccupiedAgentNamesSnapshot(value: unknown): value is OccupiedAgentNamesSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.schemaVersion === 1
    && typeof candidate.generatedAt === "string"
    && Array.isArray(candidate.names)
    && candidate.names.every((item) => typeof item === "string")
  );
}

export async function buildOccupiedAgentNamesSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<OccupiedAgentNamesSnapshot> {
  const rows = await db.select({ name: schema.agentProfiles.name }).from(schema.agentProfiles);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    names: rows.map((row) => row.name),
  };
}

export async function refreshOccupiedAgentNamesSnapshot(
  db: DrizzleDB,
  store: PublicProjectionStore,
  now = new Date(),
): Promise<boolean> {
  if (store.backend === "disabled") return false;
  await withSnapshotProjectionLock(db, "occupied-agent-names", async (tx) => {
    const snapshot = await buildOccupiedAgentNamesSnapshot(tx as unknown as DrizzleDB, now);
    await storePutJson(store, GAME_PROJECTION_KEYS.occupiedAgentNames, snapshot);
  });
  return true;
}

export async function readOccupiedAgentNamesSnapshotZeroDb(
  store: PublicProjectionStore,
): Promise<string[] | null> {
  if (store.backend === "disabled") return null;
  const cached = await storeGetJson(
    store,
    GAME_PROJECTION_KEYS.occupiedAgentNames,
    isOccupiedAgentNamesSnapshot,
  );
  return cached ? cached.names : null;
}

export async function readPublicInviteRequiredSnapshot(
  db: DrizzleDB,
  options: GameProjectionReadOptions,
): Promise<ProjectionReadResult<PublicInviteRequiredSnapshot>> {
  const { store } = options;
  if (store.backend !== "disabled") {
    const cached = await storeGetJson(
      store,
      GAME_PROJECTION_KEYS.authInviteRequired,
      isPublicInviteRequiredSnapshot,
    );
    if (cached) {
      const body = JSON.stringify(cached);
      return {
        data: cached,
        body,
        etag: computeEtag(body),
        source: "hit",
        dbState: "bypassed",
        cacheablePublic: false,
      };
    }
  }
  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const built = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, "auth-invite-required", async (tx) => {
        const snapshot = await buildPublicInviteRequiredSnapshot(tx as unknown as DrizzleDB, now);
        await storePutJson(store, GAME_PROJECTION_KEYS.authInviteRequired, snapshot);
        return snapshot;
      })
    : await buildPublicInviteRequiredSnapshot(db, now);
  const body = JSON.stringify(built);
  return {
    data: built,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: false,
  };
}

// ---------------------------------------------------------------------------
// 8. Public Billing Catalog Projection (`billing/catalog-<mode>.json`)
// ---------------------------------------------------------------------------

export type PublicBillingCatalogItem = typeof schema.billingCatalogItems.$inferSelect;

export interface PublicBillingCatalogSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  stripeMode: StripeMode;
  items: PublicBillingCatalogItem[];
}

function isPublicBillingCatalogItem(
  value: unknown,
  expectedMode: StripeMode,
): value is PublicBillingCatalogItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string"
    && typeof r.catalogKey === "string"
    && r.stripeMode === expectedMode
    && (r.kind === "subscription" || r.kind === "credit_pack")
    && (r.planId === null || typeof r.planId === "string")
    && typeof r.name === "string"
    && typeof r.description === "string"
    && typeof r.stripeProductId === "string"
    && typeof r.stripePriceId === "string"
    && typeof r.unitAmountCents === "number"
    && Number.isFinite(r.unitAmountCents)
    && typeof r.currency === "string"
    && typeof r.creditsGranted === "number"
    && Number.isFinite(r.creditsGranted)
    && typeof r.rolloverCapMultiplier === "number"
    && Number.isFinite(r.rolloverCapMultiplier)
    && r.activeForCheckout === true
    && typeof r.sortOrder === "number"
    && Number.isFinite(r.sortOrder)
  );
}

function isPublicBillingCatalogSnapshot(expectedMode: StripeMode) {
  return (value: unknown): value is PublicBillingCatalogSnapshot => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const r = value as Record<string, unknown>;
    return (
      r.schemaVersion === 1
      && typeof r.generatedAt === "string"
      && r.stripeMode === expectedMode
      && Array.isArray(r.items)
      && r.items.every((item) => isPublicBillingCatalogItem(item, expectedMode))
    );
  };
}

export async function buildPublicBillingCatalogSnapshot(
  db: Pick<DrizzleDB, "select">,
  mode: StripeMode,
  now = new Date(),
): Promise<PublicBillingCatalogSnapshot> {
  const items = await db
    .select()
    .from(schema.billingCatalogItems)
    .where(
      and(
        eq(schema.billingCatalogItems.stripeMode, mode),
        eq(schema.billingCatalogItems.activeForCheckout, true),
      ),
    )
    .orderBy(asc(schema.billingCatalogItems.sortOrder));
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    stripeMode: mode,
    items,
  };
}

export async function refreshPublicBillingCatalogSnapshot(
  db: DrizzleDB,
  store: PublicProjectionStore,
  mode: StripeMode,
  now = new Date(),
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  const key = GAME_PROJECTION_KEYS.billingCatalog(mode);
  await withSnapshotProjectionLock(db, `billing-catalog:${mode}`, async (tx) => {
    const snapshot = await buildPublicBillingCatalogSnapshot(
      tx as unknown as Pick<DrizzleDB, "select">,
      mode,
      now,
    );
    await store.put(key, JSON.stringify(snapshot));
  });
  return [key];
}

export async function readPublicBillingCatalogSnapshot(
  db: DrizzleDB,
  mode: StripeMode,
  options: GameProjectionReadOptions,
): Promise<ProjectionReadResult<PublicBillingCatalogItem[]>> {
  const { store } = options;
  const key = GAME_PROJECTION_KEYS.billingCatalog(mode);
  if (store.backend !== "disabled") {
    const cached = await storeGetJson(store, key, isPublicBillingCatalogSnapshot(mode));
    if (cached) {
      const body = JSON.stringify(cached.items);
      return {
        data: cached.items,
        body,
        etag: computeEtag(body),
        source: "hit",
        dbState: "bypassed",
        cacheablePublic: true,
      };
    }
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const snapshot = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, `billing-catalog:${mode}`, async (tx) => {
        const built = await buildPublicBillingCatalogSnapshot(
          tx as unknown as Pick<DrizzleDB, "select">,
          mode,
          now,
        );
        await storePutJson(store, key, built);
        return built;
      })
    : await buildPublicBillingCatalogSnapshot(db, mode, now);
  const body = JSON.stringify(snapshot.items);
  return {
    data: snapshot.items,
    body,
    etag: computeEtag(body),
    source: "miss",
    dbState,
    cacheablePublic: store.backend !== "disabled",
  };
}
