import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import {
  canonicalFormatIdForSurface,
  isLaunchFormatId,
  LEGACY_FORMAT_MANIFEST,
  resolveFormatManifest,
  type LaunchFormatId,
} from "@influence/engine";
import { gameHref } from "@influence/engine/game-links";
import { isOrdinaryGameKind, type HouseGameKind } from "@influence/engine/game-availability";
import { schema, type DrizzleDB } from "../db/index.js";
import type { GameStatus, TrackType } from "../db/schema.js";
import { modelLabelFromConfig } from "../lib/model-label.js";
import { isViewerGame, ordinaryGameFilter, publicGameFilter, storedGameVisibility } from "./game-visibility.js";
import { resolveSubjectGameAccessClaims } from "./match-access-context.js";

export type HouseReadDB = Pick<DrizzleDB, "select">;
export type HouseGame = typeof schema.games.$inferSelect;
export type HouseCollection = "public" | "mine" | "producer";
export type HouseGameVisibility = "public" | "unlisted" | "hidden";

const VALID_GAME_STATUSES = new Set<GameStatus>([
  "waiting",
  "in_progress",
  "completed",
  "cancelled",
  "suspended",
]);
const VALID_TRACK_TYPES = new Set<TrackType>(["custom", "free"]);
const VALID_VISIBILITIES = new Set<HouseGameVisibility>(["public", "unlisted", "hidden"]);
const VALID_COLLECTIONS = new Set<HouseCollection>(["public", "mine", "producer"]);
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:\d{2}))?$/;

export interface ListHouseGamesInput {
  collection?: HouseCollection;
  gameKind?: HouseGameKind;
  limit?: number;
  cursor?: string;
  status?: GameStatus;
  seasonId?: string;
  trackType?: TrackType;
  formatId?: string;
  visibility?: HouseGameVisibility;
  createdAfter?: string;
  createdBefore?: string;
}

export interface HouseCatalogGame {
  id: string;
  slug: string;
  title?: string;
  gameKind: HouseGameKind;
  status: GameStatus;
  createdAt: string;
  href: string;
  visibility: HouseGameVisibility;
  trackType: TrackType;
  seasonId: string | null;
  formatManifest: LaunchFormatId[] | null;
  modelLabel: string | null;
  playerCount: number;
  winner?: string | null;
}

interface HouseCatalogCursorBinding {
  collection: HouseCollection;
  gameKind: HouseGameKind | null;
  status: GameStatus | null;
  seasonId: string | null;
  trackType: TrackType | null;
  formatId: LaunchFormatId | null;
  visibility: HouseGameVisibility | null;
  createdAfter: string | null;
  createdBefore: string | null;
}

interface HouseCatalogCursor extends HouseCatalogCursorBinding {
  v: 1;
  createdAt: string;
  id: string;
}

const CATALOG_CURSOR_KEYS = [
  "v",
  "createdAt",
  "id",
  "collection",
  "gameKind",
  "status",
  "seasonId",
  "trackType",
  "formatId",
  "visibility",
  "createdAfter",
  "createdBefore",
].sort().join();

export class HouseInspectionError extends Error {
  constructor(
    public readonly code:
      | "not_accessible"
      | "invalid_input"
      | "invalid_cursor"
      | "unsupported_game_kind"
      | "not_started"
      | "not_completed"
      | "unavailable"
      | "entry_too_large"
      | "conflict"
      | "admission_closed",
    message: string,
  ) {
    super(message);
  }
}

export function houseGameVisibility(
  game: Pick<HouseGame, "config" | "hiddenAt">,
): HouseGameVisibility {
  if (game.hiddenAt) return "hidden";
  try {
    return storedGameVisibility(game.config);
  } catch {
    return "hidden";
  }
}

function parseJsonObjectConfig(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function resolveHouseGameFormatManifest(
  game: Pick<HouseGame, "gameKind" | "gameKernel">,
  parsedConfig: Record<string, unknown> | null,
): LaunchFormatId[] | null {
  if (game.gameKind !== "influence" || !parsedConfig) return null;
  if (parsedConfig.formatManifest !== undefined) {
    try {
      return resolveFormatManifest(parsedConfig.formatManifest);
    } catch {
      return null;
    }
  }
  if (game.gameKernel === "classic") return null;
  return resolveFormatManifest(LEGACY_FORMAT_MANIFEST);
}

function resolveHouseGameModelLabel(parsedConfig: Record<string, unknown> | null): string | null {
  if (!parsedConfig) return null;
  try {
    return modelLabelFromConfig(parsedConfig);
  } catch {
    return null;
  }
}

function resolveHouseGamePlayerCount(
  game: Pick<HouseGame, "maxPlayers">,
  parsedConfig: Record<string, unknown> | null,
): number {
  if (typeof game.maxPlayers === "number" && Number.isFinite(game.maxPlayers)) {
    return game.maxPlayers;
  }
  const configMax = parsedConfig?.maxPlayers;
  if (typeof configMax === "number" && Number.isFinite(configMax)) {
    return configMax;
  }
  return 0;
}

function parseIsoTimestampFilter(value: string, fieldName: "createdAfter" | "createdBefore"): string {
  const trimmed = value.trim();
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) {
    throw new HouseInspectionError(
      "invalid_input",
      `${fieldName} must be a valid ISO-8601 timestamp`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    throw new HouseInspectionError(
      "invalid_input",
      `${fieldName} must be a valid ISO-8601 timestamp`,
    );
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    const tz = match[8]!;
    if (hour > 23 || minute > 59 || second > 59) {
      throw new HouseInspectionError(
        "invalid_input",
        `${fieldName} must be a valid ISO-8601 timestamp`,
      );
    }
    if (tz !== "Z") {
      const tzHour = Number(tz.slice(1, 3));
      const tzMinute = Number(tz.slice(4, 6));
      if (tzHour > 23 || tzMinute > 59) {
        throw new HouseInspectionError(
          "invalid_input",
          `${fieldName} must be a valid ISO-8601 timestamp`,
        );
      }
    }
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    throw new HouseInspectionError(
      "invalid_input",
      `${fieldName} must be a valid ISO-8601 timestamp`,
    );
  }
  return new Date(parsedMs).toISOString();
}

function normalizeFormatIdFilter(value: string): LaunchFormatId {
  const trimmed = value.trim();
  if (isLaunchFormatId(trimmed)) return trimmed;
  const canonical = canonicalFormatIdForSurface(trimmed);
  if (canonical) return canonical;
  throw new HouseInspectionError("invalid_input", `Unsupported formatId: ${value}`);
}

function encodeHouseCatalogCursor(cursor: HouseCatalogCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function invalidCatalogCursor(): never {
  throw new HouseInspectionError(
    "invalid_cursor",
    "Invalid or mismatched list_games cursor; restart pagination",
  );
}

function decodeHouseCatalogCursor(
  token: string,
  binding: HouseCatalogCursorBinding,
): { createdAt: string; id: string } {
  if (token.length === 0 || token.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(token)) {
    return invalidCatalogCursor();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    return invalidCatalogCursor();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return invalidCatalogCursor();
  }
  const value = parsed as Record<string, unknown>;
  if (
    Object.keys(value).sort().join() !== CATALOG_CURSOR_KEYS ||
    value.v !== 1 ||
    typeof value.createdAt !== "string" ||
    value.createdAt.length === 0 ||
    typeof value.id !== "string" ||
    value.id.length === 0
  ) {
    return invalidCatalogCursor();
  }
  for (const key of [
    "collection",
    "gameKind",
    "status",
    "seasonId",
    "trackType",
    "formatId",
    "visibility",
    "createdAfter",
    "createdBefore",
  ] as const) {
    if (value[key] !== binding[key]) {
      return invalidCatalogCursor();
    }
  }
  return { createdAt: value.createdAt, id: value.id };
}

async function readProducerGameWinners(
  db: HouseReadDB,
  games: readonly HouseGame[],
): Promise<Map<string, string | null>> {
  const winners = new Map<string, string | null>();
  const completedInfluenceIds = games
    .filter((game) => game.gameKind === "influence" && game.status === "completed")
    .map((game) => game.id);
  const completedWerewolfIds = games
    .filter((game) => game.gameKind === "werewolf" && game.status === "completed")
    .map((game) => game.id);

  if (completedInfluenceIds.length > 0) {
    const resultRows = await db
      .select({
        gameId: schema.gameResults.gameId,
        winnerPersona: schema.gamePlayers.persona,
      })
      .from(schema.gameResults)
      .leftJoin(schema.gamePlayers, eq(schema.gameResults.winnerId, schema.gamePlayers.id))
      .where(inArray(schema.gameResults.gameId, completedInfluenceIds));

    for (const row of resultRows) {
      if (!row.winnerPersona) continue;
      const persona = parseJsonObjectConfig(row.winnerPersona);
      if (typeof persona?.name === "string" && persona.name.trim().length > 0) {
        winners.set(row.gameId, persona.name.trim());
      }
    }

    const missingInfluenceIds = completedInfluenceIds.filter((id) => !winners.has(id));
    if (missingInfluenceIds.length > 0) {
      const summaryRows = await db
        .select({
          gameId: schema.gameWatchStateSummaries.gameId,
          winnerName: schema.gameWatchStateSummaries.winnerName,
        })
        .from(schema.gameWatchStateSummaries)
        .where(inArray(schema.gameWatchStateSummaries.gameId, missingInfluenceIds));
      for (const row of summaryRows) {
        if (typeof row.winnerName === "string" && row.winnerName.trim().length > 0) {
          winners.set(row.gameId, row.winnerName.trim());
        }
      }
    }
  }

  if (completedWerewolfIds.length > 0) {
    const completedRows = await db
      .select({
        gameId: schema.werewolfEvents.gameId,
        event: schema.werewolfEvents.event,
      })
      .from(schema.werewolfEvents)
      .where(
        and(
          inArray(schema.werewolfEvents.gameId, completedWerewolfIds),
          sql`${schema.werewolfEvents.event}->>'type' = 'werewolf.completed'`,
        ),
      );
    for (const row of completedRows) {
      if (
        row.event?.type === "werewolf.completed" &&
        typeof row.event.payload?.faction === "string" &&
        row.event.payload.faction.trim().length > 0
      ) {
        winners.set(row.gameId, row.event.payload.faction.trim());
      }
    }
  }

  return winners;
}
export async function resolveHouseSpectatorGame(
  db: HouseReadDB,
  idOrSlug: string,
): Promise<HouseGame & { gameKind: HouseGameKind }> {
  const [game] = await db
    .select()
    .from(schema.games)
    .where(and(ordinaryGameFilter(), or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug))))
    .limit(1);
  if (!game || !isOrdinaryGameKind(game.gameKind) || !isViewerGame(game))
    throw new HouseInspectionError("not_accessible", "Game is unavailable");
  return { ...game, gameKind: game.gameKind };
}
export function normalizeGameTitle(title?: string | null): string | undefined {
  if (typeof title !== "string") return undefined;
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
export async function readHouseGameTitles(
  db: HouseReadDB,
  gameIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(gameIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({
      gameId: schema.gameEpisodePresentations.gameId,
      title: schema.gameEpisodePresentations.title,
    })
    .from(schema.gameEpisodePresentations)
    .where(inArray(schema.gameEpisodePresentations.gameId, uniqueIds));
  const titles = new Map<string, string>();
  for (const row of rows) {
    const normalized = normalizeGameTitle(row.title);
    if (normalized) titles.set(row.gameId, normalized);
  }
  return titles;
}
export function houseGameIdentity(
  game: Pick<HouseGame, "id" | "slug" | "gameKind" | "status" | "createdAt">,
  title?: string | null,
) {
  if (!isOrdinaryGameKind(game.gameKind))
    throw new HouseInspectionError("not_accessible", "Game is unavailable");
  const normalizedTitle = normalizeGameTitle(title);
  return {
    id: game.id,
    slug: game.slug,
    ...(normalizedTitle ? { title: normalizedTitle } : {}),
    gameKind: game.gameKind,
    status: game.status,
    createdAt: game.createdAt,
    href: gameHref(game.slug),
  };
}
/** Both admission seats and the frozen started roster establish Werewolf ownership. */
export async function houseOwnedGameIds(
  db: HouseReadDB,
  userId: string,
  includeCreated = true,
): Promise<Set<string>> {
  const claims = await resolveSubjectGameAccessClaims(db, userId);
  const gameIds = includeCreated ? claims.gameIds : claims.joinedGameIds;
  const profiles = await db
    .select({ id: schema.agentProfiles.id })
    .from(schema.agentProfiles)
    .where(eq(schema.agentProfiles.userId, userId));
  const owned = new Set(profiles.map((p) => p.id));
  const seats = await db.select().from(schema.werewolfLobbySeats);
  for (const seat of seats)
    if (seat.agentProfileId && owned.has(seat.agentProfileId)) gameIds.add(seat.gameId);
  const starts = await db
    .select()
    .from(schema.werewolfEvents)
    .where(eq(schema.werewolfEvents.sequence, 1));
  for (const row of starts)
    if (
      row.event?.type === "werewolf.started" &&
      Array.isArray(row.event.payload?.players) &&
      row.event.payload.players.some(
        (p) =>
          p &&
          typeof p.agentProfileId === "string" &&
          owned.has(p.agentProfileId),
      )
    )
      gameIds.add(row.gameId);
  return gameIds;
}
/** Filter eligibility before a shared, deterministic limit. No event reads for public discovery. */
export async function listHouseGames(
  db: HouseReadDB,
  input: ListHouseGamesInput,
  access: { userId: string; producer: boolean },
): Promise<{
  schemaVersion: 2;
  collection: HouseCollection;
  games: HouseCatalogGame[];
  nextCursor: string | null;
}> {
  const collection = input.collection ?? "public";
  if (!VALID_COLLECTIONS.has(collection)) {
    throw new HouseInspectionError("invalid_input", "Unsupported collection");
  }
  const limit = input.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new HouseInspectionError(
      "invalid_input",
      "Limit must be between 1 and 100",
    );
  }
  if (collection === "producer" && !access.producer) {
    throw new HouseInspectionError(
      "not_accessible",
      "Producer collection requires producer access",
    );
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
  if (collection === "public" && input.visibility !== undefined && input.visibility !== "public") {
    throw new HouseInspectionError(
      "not_accessible",
      "Non-public visibility filters are not accessible in the public collection",
    );
  }
  if (collection === "mine" && input.visibility === "hidden") {
    throw new HouseInspectionError(
      "not_accessible",
      "Hidden visibility filter is not accessible in the mine collection",
    );
  }

  const normalizedFormatId =
    input.formatId !== undefined ? normalizeFormatIdFilter(input.formatId) : null;
  const normalizedCreatedAfter =
    input.createdAfter !== undefined
      ? parseIsoTimestampFilter(input.createdAfter, "createdAfter")
      : null;
  const normalizedCreatedBefore =
    input.createdBefore !== undefined
      ? parseIsoTimestampFilter(input.createdBefore, "createdBefore")
      : null;

  let trimmedSeasonId: string | null = null;
  let resolvedSeasonId: string | null = null;
  if (input.seasonId !== undefined) {
    trimmedSeasonId = input.seasonId.trim();
    if (trimmedSeasonId.length === 0) {
      throw new HouseInspectionError("invalid_input", "seasonId cannot be blank");
    }
    const [season] = await db
      .select({ id: schema.seasons.id })
      .from(schema.seasons)
      .where(
        or(
          eq(schema.seasons.id, trimmedSeasonId),
          eq(schema.seasons.slug, trimmedSeasonId),
        ),
      )
      .limit(1);
    resolvedSeasonId = season?.id ?? null;
  }

  const binding: HouseCatalogCursorBinding = {
    collection,
    gameKind: input.gameKind ?? null,
    status: input.status ?? null,
    seasonId: resolvedSeasonId ?? trimmedSeasonId,
    trackType: input.trackType ?? null,
    formatId: normalizedFormatId,
    visibility: input.visibility ?? null,
    createdAfter: normalizedCreatedAfter,
    createdBefore: normalizedCreatedBefore,
  };

  let seek: { createdAt: string; id: string } | null = null;
  if (input.cursor !== undefined) {
    seek = decodeHouseCatalogCursor(input.cursor, binding);
    if (trimmedSeasonId !== null && resolvedSeasonId === null) {
      invalidCatalogCursor();
    }
  }

  if (trimmedSeasonId !== null && resolvedSeasonId === null) {
    return { schemaVersion: 2 as const, collection, games: [], nextCursor: null };
  }
  if (input.gameKind === "werewolf" && normalizedFormatId !== null) {
    return { schemaVersion: 2 as const, collection, games: [], nextCursor: null };
  }

  const owned =
    collection === "mine" ? await houseOwnedGameIds(db, access.userId) : null;
  if (owned !== null && owned.size === 0) {
    return { schemaVersion: 2 as const, collection, games: [], nextCursor: null };
  }

  const basePredicates: Array<SQL | undefined> = [
    collection === "public" ? publicGameFilter() : ordinaryGameFilter(),
    collection === "mine" ? isNull(schema.games.hiddenAt) : undefined,
    owned ? inArray(schema.games.id, [...owned]) : undefined,
    input.gameKind ? eq(schema.games.gameKind, input.gameKind) : undefined,
    normalizedFormatId ? eq(schema.games.gameKind, "influence") : undefined,
    input.status ? eq(schema.games.status, input.status) : undefined,
    resolvedSeasonId ? eq(schema.games.seasonId, resolvedSeasonId) : undefined,
    input.trackType ? eq(schema.games.trackType, input.trackType) : undefined,
  ];

  if (input.visibility === "public") {
    basePredicates.push(
      isNull(schema.games.hiddenAt),
      sql`public.public_game_is_public(${schema.games.config})`,
    );
  } else if (input.visibility === "hidden") {
    basePredicates.push(isNotNull(schema.games.hiddenAt));
  } else if (input.visibility === "unlisted") {
    basePredicates.push(
      isNull(schema.games.hiddenAt),
      sql`NOT public.public_game_is_public(${schema.games.config})`,
    );
  }

  if (normalizedCreatedAfter !== null || normalizedCreatedBefore !== null) {
    const createdAtTs = sql`COALESCE(
      public.public_game_sort_time(${schema.games.createdAt}),
      CASE
        WHEN ${schema.games.createdAt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        THEN (${schema.games.createdAt} || 'T00:00:00Z')::timestamptz
      END
    )`;
    if (normalizedCreatedAfter !== null) {
      basePredicates.push(sql`${createdAtTs} >= ${normalizedCreatedAfter}::timestamptz`);
    }
    if (normalizedCreatedBefore !== null) {
      basePredicates.push(sql`${createdAtTs} <= ${normalizedCreatedBefore}::timestamptz`);
    }
  }

  const needsPostFilter =
    collection === "mine" ||
    input.visibility === "unlisted" ||
    normalizedFormatId !== null;

  const matchesPostFilter = (row: HouseGame): boolean => {
    // Owner visibility includes Unlisted and still excludes hidden or malformed rows.
    if (collection === "mine" && !isViewerGame(row)) return false;
    if (input.visibility === "unlisted" && houseGameVisibility(row) !== "unlisted") {
      return false;
    }
    if (normalizedFormatId !== null) {
      const manifest = resolveHouseGameFormatManifest(row, parseJsonObjectConfig(row.config));
      if (!manifest || !manifest.includes(normalizedFormatId)) return false;
    }
    return true;
  };

  const matched: HouseGame[] = [];
  if (!needsPostFilter) {
    const seekPredicate = seek
      ? or(
          lt(schema.games.createdAt, seek.createdAt),
          and(eq(schema.games.createdAt, seek.createdAt), lt(schema.games.id, seek.id)),
        )
      : undefined;
    const rows = await db
      .select()
      .from(schema.games)
      .where(and(...basePredicates, seekPredicate))
      .orderBy(desc(schema.games.createdAt), desc(schema.games.id))
      .limit(limit + 1);
    matched.push(...rows);
  } else {
    const batchSize = Math.max(limit + 1, 100);
    let batchSeek = seek;
    while (matched.length <= limit) {
      const seekPredicate = batchSeek
        ? or(
            lt(schema.games.createdAt, batchSeek.createdAt),
            and(
              eq(schema.games.createdAt, batchSeek.createdAt),
              lt(schema.games.id, batchSeek.id),
            ),
          )
        : undefined;
      const batch = await db
        .select()
        .from(schema.games)
        .where(and(...basePredicates, seekPredicate))
        .orderBy(desc(schema.games.createdAt), desc(schema.games.id))
        .limit(batchSize);
      for (const row of batch) {
        if (matchesPostFilter(row)) {
          matched.push(row);
          if (matched.length > limit) break;
        }
      }
      if (batch.length < batchSize) break;
      const lastBatchRow = batch[batch.length - 1]!;
      batchSeek = { createdAt: lastBatchRow.createdAt, id: lastBatchRow.id };
    }
  }

  const hasMore = matched.length > limit;
  const selected = matched.slice(0, limit);
  const selectedIds = selected.map((game) => game.id);
  const [titles, winners] = await Promise.all([
    readHouseGameTitles(db, selectedIds),
    collection === "producer"
      ? readProducerGameWinners(db, selected)
      : Promise.resolve(null),
  ]);

  const games: HouseCatalogGame[] = selected.map((game) => {
    const parsedConfig = parseJsonObjectConfig(game.config);
    return {
      ...houseGameIdentity(game, titles.get(game.id)),
      visibility: houseGameVisibility(game),
      trackType: game.trackType,
      seasonId: game.seasonId ?? null,
      formatManifest: resolveHouseGameFormatManifest(game, parsedConfig),
      modelLabel: resolveHouseGameModelLabel(parsedConfig),
      playerCount: resolveHouseGamePlayerCount(game, parsedConfig),
      ...(collection === "producer" ? { winner: winners?.get(game.id) ?? null } : {}),
    };
  });

  const last = selected.at(-1);
  const nextCursor =
    hasMore && last
      ? encodeHouseCatalogCursor({
          v: 1,
          createdAt: last.createdAt,
          id: last.id,
          ...binding,
        })
      : null;

  return { schemaVersion: 2 as const, collection, games, nextCursor };
}
