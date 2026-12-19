import { and, asc, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import {
  buildCompletedGameResultsSummary,
  LEGACY_FORMAT_MANIFEST,
  resolveFormatManifest,
  resolveGameKernel,
  type CanonicalGameEvent,
  type LaunchFormatId,
} from "@influence/engine";
import { replayWerewolf, type WerewolfEvent, type WerewolfPlayer } from "@influence/engine/werewolf";
import { replayWerewolfForResults } from "@influence/engine/werewolf/results";
import type { WerewolfResultPlayer } from "@influence/engine/werewolf/results-contract";
import { schema, type DrizzleDB } from "../db/index.js";
import type { GameStatus } from "../db/schema.js";
import { ordinaryGameFilter, storedGameVisibility } from "./game-visibility.js";
import { loadGameEvalSeatsMap, type EvalSeatIdentity } from "./eval-seat-identity.js";
import {
  ledgerCostSourceFor,
  microusdToUsd,
  parseLegacyTokenUsageSummary,
  type GameTotalCostSource,
} from "./provider-cost-accounting.js";

export const EXPORT_PRODUCER_EVAL_DEFAULT_LIMIT = 25;
export const EXPORT_PRODUCER_EVAL_MAX_LIMIT = 50;
/** Keep responses safely below the 256 KB MCP ceiling after JSON-RPC framing. */
export const EXPORT_PRODUCER_EVAL_MAX_BYTES = 240 * 1024;

const ALLOWED_GAME_KINDS = new Set(["influence", "werewolf"]);
const ALLOWED_STATUSES = new Set<GameStatus>([
  "waiting",
  "in_progress",
  "suspended",
  "completed",
  "cancelled",
]);

export interface ExportProducerEvalDatasetFilters {
  gameKind: "influence" | "werewolf" | null;
  seasonId: string | null;
  status: GameStatus | null;
  createdAfter: string | null;
  createdBefore: string | null;
  includeSeasonReceipts: boolean;
}

export interface ExportProducerEvalDatasetInput {
  cursor?: string;
  limit: number;
  filters: ExportProducerEvalDatasetFilters;
}

export interface EvalDatasetSeat extends EvalSeatIdentity {
  placement: number | null;
  outcome: "winner" | "finalist" | "eliminated" | "alive" | "unknown";
  won: boolean | null;
  eliminatedRound: number | null;
  role: string | null;
  faction: string | null;
}

export interface EvalDatasetGameCost {
  totalCostMicrousd: number;
  totalCostUsd: number;
  actualCostMicrousd: number;
  estimatedCostMicrousd: number;
  costSource: GameTotalCostSource;
  callCount: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
}

export interface EvalDatasetSeasonReceipt {
  agentProfileId: string;
  eligibilityStatus: "eligible" | "ineligible";
  placement: number | null;
  lobbySize: number;
  basePoints: number;
  fieldBonus: number;
  totalPoints: number;
  accountRatingDelta: number | null;
  earnedAt: string;
}

export interface EvalDatasetGameWinner {
  id: string | null;
  name: string | null;
  faction?: string | null;
  winnerIds?: string[];
}

export interface EvalDatasetGame {
  id: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  gameKernel: "classic" | "format" | null;
  status: GameStatus;
  visibility: "public" | "unlisted" | "hidden";
  seasonId: string | null;
  trackType: string;
  formatManifest: LaunchFormatId[] | null;
  castSize: number;
  roundsPlayed: number | null;
  createdAt: string;
  completedAt: string | null;
  winner: EvalDatasetGameWinner | null;
  cost: EvalDatasetGameCost;
  seats: EvalDatasetSeat[];
  seasonReceipts?: EvalDatasetSeasonReceipt[];
}

export interface ExportProducerEvalDatasetResult {
  schemaVersion: 1;
  games: EvalDatasetGame[];
  nextCursor: string | null;
  hasMore: boolean;
  pageCount: number;
  filters: ExportProducerEvalDatasetFilters;
}

interface EvalExportCursorPayload {
  version: 1;
  createdAtTs: string;
  id: string;
  filters: ExportProducerEvalDatasetFilters;
}

function optionalTrimmedString(
  args: Record<string, unknown>,
  key: string,
  maxLength = 512,
): string | null {
  const value = args[key];
  if (value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(`${key} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${key} must be a non-empty string`);
  }
  if (trimmed.length > maxLength) {
    throw new Error(`${key} exceeds maximum length`);
  }
  return trimmed;
}

function optionalTimestampIso(args: Record<string, unknown>, key: string): string | null {
  const raw = optionalTrimmedString(args, key, 128);
  if (raw === null) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${key} must be a valid ISO-8601 timestamp`);
  }
  return new Date(parsed).toISOString();
}

export function parseExportProducerEvalDatasetInput(
  rawArgs: Record<string, unknown>,
): ExportProducerEvalDatasetInput {
  const allowedKeys = new Set([
    "cursor",
    "limit",
    "gameKind",
    "seasonId",
    "status",
    "createdAfter",
    "createdBefore",
    "includeSeasonReceipts",
  ]);
  for (const key of Object.keys(rawArgs)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unsupported argument: ${key}`);
    }
  }

  let limit = EXPORT_PRODUCER_EVAL_DEFAULT_LIMIT;
  if (rawArgs.limit !== undefined) {
    if (
      typeof rawArgs.limit !== "number"
      || !Number.isInteger(rawArgs.limit)
      || rawArgs.limit < 1
      || rawArgs.limit > EXPORT_PRODUCER_EVAL_MAX_LIMIT
    ) {
      throw new Error(
        `limit must be an integer between 1 and ${EXPORT_PRODUCER_EVAL_MAX_LIMIT}`,
      );
    }
    limit = rawArgs.limit;
  }

  const cursor = optionalTrimmedString(rawArgs, "cursor", 4096) ?? undefined;

  const gameKindRaw = optionalTrimmedString(rawArgs, "gameKind", 32);
  if (gameKindRaw !== null && !ALLOWED_GAME_KINDS.has(gameKindRaw)) {
    throw new Error("gameKind must be 'influence' or 'werewolf'");
  }
  const gameKind = gameKindRaw as "influence" | "werewolf" | null;

  const seasonId = optionalTrimmedString(rawArgs, "seasonId", 128);

  const statusRaw = optionalTrimmedString(rawArgs, "status", 32);
  if (statusRaw !== null && !ALLOWED_STATUSES.has(statusRaw as GameStatus)) {
    throw new Error(
      "status must be one of waiting, in_progress, suspended, completed, or cancelled",
    );
  }
  const status = statusRaw as GameStatus | null;

  const createdAfter = optionalTimestampIso(rawArgs, "createdAfter");
  const createdBefore = optionalTimestampIso(rawArgs, "createdBefore");
  if (createdAfter && createdBefore && Date.parse(createdAfter) > Date.parse(createdBefore)) {
    throw new Error("createdAfter must not be later than createdBefore");
  }

  let includeSeasonReceipts = false;
  if (rawArgs.includeSeasonReceipts !== undefined) {
    if (typeof rawArgs.includeSeasonReceipts !== "boolean") {
      throw new Error("includeSeasonReceipts must be a boolean");
    }
    includeSeasonReceipts = rawArgs.includeSeasonReceipts;
  }

  return {
    ...(cursor ? { cursor } : {}),
    limit,
    filters: {
      gameKind,
      seasonId,
      status,
      createdAfter,
      createdBefore,
      includeSeasonReceipts,
    },
  };
}

export function encodeEvalExportCursor(payload: EvalExportCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function invalidCursorError(): Error {
  return new Error("Invalid or mismatched cursor; restart this traversal");
}

export function decodeEvalExportCursor(
  token: string,
  expectedFilters: ExportProducerEvalDatasetFilters,
): EvalExportCursorPayload {
  if (token.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(token)) {
    throw invalidCursorError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw invalidCursorError();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalidCursorError();
  }
  const value = parsed as Record<string, unknown>;
  if (
    value.version !== 1
    || typeof value.createdAtTs !== "string"
    || !Number.isFinite(Date.parse(value.createdAtTs))
    || typeof value.id !== "string"
    || value.id.trim().length === 0
    || !value.filters
    || typeof value.filters !== "object"
    || Array.isArray(value.filters)
  ) {
    throw invalidCursorError();
  }
  const f = value.filters as Record<string, unknown>;
  if (
    f.gameKind !== expectedFilters.gameKind
    || f.seasonId !== expectedFilters.seasonId
    || f.status !== expectedFilters.status
    || f.createdAfter !== expectedFilters.createdAfter
    || f.createdBefore !== expectedFilters.createdBefore
    || f.includeSeasonReceipts !== expectedFilters.includeSeasonReceipts
  ) {
    throw invalidCursorError();
  }
  return {
    version: 1,
    createdAtTs: value.createdAtTs,
    id: value.id,
    filters: expectedFilters,
  };
}

function parseConfigObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore corrupt legacy config JSON.
  }
  return {};
}

function resolveVisibility(game: { hiddenAt: string | null; config: string }): "public" | "unlisted" | "hidden" {
  if (game.hiddenAt) return "hidden";
  try {
    return storedGameVisibility(game.config);
  } catch {
    return "unlisted";
  }
}

function resolveEvalFormatManifest(
  gameKind: "influence" | "werewolf",
  gameKernel: "classic" | "format" | null,
  config: Record<string, unknown>,
): LaunchFormatId[] | null {
  if (gameKind !== "influence") return null;
  if (config.formatManifest !== undefined) {
    try {
      return resolveFormatManifest(config.formatManifest);
    } catch {
      return null;
    }
  }
  if (gameKernel === "format") {
    return resolveFormatManifest(LEGACY_FORMAT_MANIFEST);
  }
  return null;
}

interface InfluenceGameOutcomeSummary {
  gameKernel: "classic" | "format";
  roundsPlayed: number | null;
  winner: EvalDatasetGameWinner | null;
  seatOutcomes: Map<
    string,
    {
      placement: number | null;
      outcome: EvalDatasetSeat["outcome"];
      won: boolean | null;
      eliminatedRound: number | null;
    }
  >;
}

function deriveInfluenceOutcome(
  game: {
    status: GameStatus;
    gameKernel: "classic" | "format" | null;
  },
  events: readonly CanonicalGameEvent[],
  legacyResult: { winnerId: string | null; roundsPlayed: number } | undefined,
  seatNamesById: ReadonlyMap<string, string>,
): InfluenceGameOutcomeSummary {
  const resolvedKernel = resolveGameKernel({ stored: game.gameKernel, events }).kernel;
  const seatOutcomes = new Map<
    string,
    {
      placement: number | null;
      outcome: EvalDatasetSeat["outcome"];
      won: boolean | null;
      eliminatedRound: number | null;
    }
  >();

  if (events.length > 0 && game.status === "completed") {
    try {
      const winnerName = legacyResult?.winnerId
        ? seatNamesById.get(legacyResult.winnerId) ?? legacyResult.winnerId
        : null;
      const summary = buildCompletedGameResultsSummary({
        events,
        gameKernel: resolvedKernel,
        terminalResult: legacyResult
          ? {
            winnerId: legacyResult.winnerId,
            winnerName,
            roundsPlayed: legacyResult.roundsPlayed,
          }
          : undefined,
      });
      const eliminatedRoundById = new Map<string, number>();
      for (const entry of summary.eliminationOrder) {
        if (!eliminatedRoundById.has(entry.player.id)) {
          eliminatedRoundById.set(entry.player.id, entry.round);
        }
      }
      for (const player of summary.players) {
        seatOutcomes.set(player.id, {
          placement: player.placement,
          outcome: player.status,
          won: player.status === "winner",
          eliminatedRound: eliminatedRoundById.get(player.id) ?? null,
        });
      }
      const winner = summary.summary.winner
        ? { id: summary.summary.winner.id, name: summary.summary.winner.name }
        : null;
      const roundsPlayed = summary.summary.roundsPlayed > 0
        ? summary.summary.roundsPlayed
        : legacyResult?.roundsPlayed ?? null;
      return {
        gameKernel: resolvedKernel,
        roundsPlayed,
        winner,
        seatOutcomes,
      };
    } catch {
      // Fall through to legacy game_results fallback if canonical replay fails.
    }
  }

  if (legacyResult) {
    const winnerId = legacyResult.winnerId;
    const winner = winnerId
      ? { id: winnerId, name: seatNamesById.get(winnerId) ?? winnerId }
      : null;
    if (winnerId) {
      seatOutcomes.set(winnerId, {
        placement: 1,
        outcome: "winner",
        won: true,
        eliminatedRound: null,
      });
    }
    return {
      gameKernel: resolvedKernel,
      roundsPlayed: legacyResult.roundsPlayed,
      winner,
      seatOutcomes,
    };
  }

  const maxEventRound = events.reduce((max, event) => Math.max(max, event.round ?? 0), 0);
  return {
    gameKernel: resolvedKernel,
    roundsPlayed: maxEventRound > 0 ? maxEventRound : null,
    winner: null,
    seatOutcomes,
  };
}

interface WerewolfGameOutcomeSummary {
  roundsPlayed: number | null;
  winner: EvalDatasetGameWinner | null;
  seatOutcomes: Map<
    string,
    {
      outcome: EvalDatasetSeat["outcome"];
      won: boolean | null;
      eliminatedRound: number | null;
      role: string | null;
      faction: string | null;
    }
  >;
}

function deriveWerewolfOutcome(events: readonly WerewolfEvent[]): WerewolfGameOutcomeSummary {
  const seatOutcomes = new Map<
    string,
    {
      outcome: EvalDatasetSeat["outcome"];
      won: boolean | null;
      eliminatedRound: number | null;
      role: string | null;
      faction: string | null;
    }
  >();

  if (events.length === 0) {
    return { roundsPlayed: null, winner: null, seatOutcomes };
  }

  try {
    const projected = replayWerewolfForResults(events, { kind: "summary" });
    const state = projected?.state ?? null;
    if (!projected || !state) {
      return { roundsPlayed: null, winner: null, seatOutcomes };
    }
    const outcome = state.outcome;
    const players: readonly WerewolfResultPlayer[] = projected.players;
    for (const player of players) {
      seatOutcomes.set(player.id, {
        outcome: outcome
          ? (player.won ? "winner" : player.alive ? "alive" : "eliminated")
          : (player.alive ? "alive" : "eliminated"),
        won: outcome ? player.won : null,
        eliminatedRound: player.elimination?.day ?? null,
        role: player.role,
        faction: player.faction,
      });
    }
    return {
      roundsPlayed: state.day,
      winner: outcome
        ? {
          id: null,
          name: null,
          faction: outcome.faction,
          winnerIds: [...outcome.winnerIds],
        }
        : null,
      seatOutcomes,
    };
  } catch {
    try {
      const state = replayWerewolf(events);
      const aliveSet = new Set(state.aliveIds);
      for (const player of state.players) {
        const role = state.roles[player.id] ?? null;
        const faction = role === "werewolf" ? "wolves" : role ? "village" : null;
        seatOutcomes.set(player.id, {
          outcome: aliveSet.has(player.id) ? "alive" : "eliminated",
          won: null,
          eliminatedRound: null,
          role,
          faction,
        });
      }
      return {
        roundsPlayed: state.day,
        winner: null,
        seatOutcomes,
      };
    } catch {
      return { roundsPlayed: null, winner: null, seatOutcomes };
    }
  }
}

function fitGamesToByteBudget(
  candidates: readonly EvalDatasetGame[],
  rowMeta: ReadonlyArray<{ id: string; createdAtTs: string }>,
  hasMoreFromQuery: boolean,
  filters: ExportProducerEvalDatasetFilters,
): ExportProducerEvalDatasetResult {
  if (candidates.length === 0) {
    return {
      schemaVersion: 1,
      games: [],
      nextCursor: null,
      hasMore: false,
      pageCount: 0,
      filters,
    };
  }

  for (let count = candidates.length; count >= 1; count--) {
    const games = candidates.slice(0, count);
    const hasMore = hasMoreFromQuery || count < candidates.length;
    const lastRow = rowMeta[count - 1]!;
    const nextCursor = hasMore
      ? encodeEvalExportCursor({
        version: 1,
        createdAtTs: lastRow.createdAtTs,
        id: lastRow.id,
        filters,
      })
      : null;
    const payload: ExportProducerEvalDatasetResult = {
      schemaVersion: 1,
      games,
      nextCursor,
      hasMore,
      pageCount: games.length,
      filters,
    };
    if (
      count === 1
      || Buffer.byteLength(JSON.stringify(payload), "utf8") <= EXPORT_PRODUCER_EVAL_MAX_BYTES
    ) {
      return payload;
    }
  }

  throw new Error("Unable to fit eval dataset page within byte budget");
}

export async function exportProducerEvalDataset(
  db: DrizzleDB,
  rawArgs: Record<string, unknown> = {},
): Promise<ExportProducerEvalDatasetResult> {
  const input = parseExportProducerEvalDatasetInput(rawArgs);
  const { filters } = input;
  const decodedCursor = input.cursor
    ? decodeEvalExportCursor(input.cursor, filters)
    : null;

  let resolvedSeasonId = filters.seasonId;
  if (filters.seasonId) {
    const [season] = await db
      .select({ id: schema.seasons.id })
      .from(schema.seasons)
      .where(
        or(
          eq(schema.seasons.id, filters.seasonId),
          eq(schema.seasons.slug, filters.seasonId),
        ),
      )
      .limit(1);
    if (season) {
      resolvedSeasonId = season.id;
    }
  }

  // Always enforce the ordinary Influence + Werewolf boundary BEFORE pagination.
  const conditions: SQL[] = [ordinaryGameFilter()];
  if (filters.gameKind) {
    conditions.push(eq(schema.games.gameKind, filters.gameKind));
  }
  if (resolvedSeasonId) {
    conditions.push(eq(schema.games.seasonId, resolvedSeasonId));
  }
  if (filters.status) {
    conditions.push(eq(schema.games.status, filters.status));
  }
  if (filters.createdAfter) {
    conditions.push(
      sql`(${schema.games.createdAt}::timestamptz) >= ${filters.createdAfter}::timestamptz`,
    );
  }
  if (filters.createdBefore) {
    conditions.push(
      sql`(${schema.games.createdAt}::timestamptz) <= ${filters.createdBefore}::timestamptz`,
    );
  }
  if (decodedCursor) {
    conditions.push(
      sql`((${schema.games.createdAt}::timestamptz) < ${decodedCursor.createdAtTs}::timestamptz OR ((${schema.games.createdAt}::timestamptz) = ${decodedCursor.createdAtTs}::timestamptz AND ${schema.games.id} < ${decodedCursor.id}))`,
    );
  }

  const fetchedRows = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      gameKind: schema.games.gameKind,
      gameKernel: schema.games.gameKernel,
      status: schema.games.status,
      trackType: schema.games.trackType,
      seasonId: schema.games.seasonId,
      config: schema.games.config,
      hiddenAt: schema.games.hiddenAt,
      createdAt: schema.games.createdAt,
      endedAt: schema.games.endedAt,
      createdAtTs: sql<string>`to_char((${schema.games.createdAt}::timestamptz) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(schema.games)
    .where(and(...conditions))
    .orderBy(sql`(${schema.games.createdAt}::timestamptz) DESC`, desc(schema.games.id))
    .limit(input.limit + 1);

  const hasMoreFromQuery = fetchedRows.length > input.limit;
  const pageRows = fetchedRows.slice(0, input.limit);
  if (pageRows.length === 0) {
    return {
      schemaVersion: 1,
      games: [],
      nextCursor: null,
      hasMore: false,
      pageCount: 0,
      filters,
    };
  }

  const pageGameIds = pageRows.map((row) => row.id);
  const influenceIds = pageRows
    .filter((row) => row.gameKind === "influence")
    .map((row) => row.id);
  const werewolfIds = pageRows
    .filter((row) => row.gameKind === "werewolf")
    .map((row) => row.id);

  const [
    rollupRows,
    legacyResultRows,
    influenceEventRows,
    werewolfEventRows,
    receiptRows,
  ] = await Promise.all([
    db
      .select()
      .from(schema.gameCostRollups)
      .where(
        and(
          eq(schema.gameCostRollups.rollupScope, "game"),
          inArray(schema.gameCostRollups.gameId, pageGameIds),
        ),
      ),
    influenceIds.length > 0
      ? db
        .select({
          gameId: schema.gameResults.gameId,
          winnerId: schema.gameResults.winnerId,
          roundsPlayed: schema.gameResults.roundsPlayed,
          tokenUsage: schema.gameResults.tokenUsage,
          finishedAt: schema.gameResults.finishedAt,
        })
        .from(schema.gameResults)
        .where(inArray(schema.gameResults.gameId, influenceIds))
      : Promise.resolve([]),
    influenceIds.length > 0
      ? db
        .select({
          gameId: schema.gameEvents.gameId,
          envelope: schema.gameEvents.envelope,
        })
        .from(schema.gameEvents)
        .where(inArray(schema.gameEvents.gameId, influenceIds))
        .orderBy(asc(schema.gameEvents.sequence))
      : Promise.resolve([]),
    werewolfIds.length > 0
      ? db
        .select({
          gameId: schema.werewolfEvents.gameId,
          event: schema.werewolfEvents.event,
        })
        .from(schema.werewolfEvents)
        .where(inArray(schema.werewolfEvents.gameId, werewolfIds))
        .orderBy(asc(schema.werewolfEvents.sequence))
      : Promise.resolve([]),
    filters.includeSeasonReceipts
      ? db
        .select({
          gameId: schema.competitionReceipts.gameId,
          agentProfileId: schema.competitionReceipts.agentProfileId,
          eligibilityStatus: schema.competitionReceipts.eligibilityStatus,
          placement: schema.competitionReceipts.placement,
          lobbySize: schema.competitionReceipts.lobbySize,
          basePoints: schema.competitionReceipts.basePoints,
          fieldBonus: schema.competitionReceipts.fieldBonus,
          totalPoints: schema.competitionReceipts.totalPoints,
          accountRatingDelta: schema.competitionReceipts.accountRatingDelta,
          earnedAt: schema.competitionReceipts.earnedAt,
        })
        .from(schema.competitionReceipts)
        .where(inArray(schema.competitionReceipts.gameId, pageGameIds))
        .orderBy(
          asc(schema.competitionReceipts.placement),
          asc(schema.competitionReceipts.agentProfileId),
        )
      : Promise.resolve([]),
  ]);

  const rollupByGameId = new Map(rollupRows.map((row) => [row.gameId, row]));
  const unrolledGameIds = pageGameIds.filter((id) => !rollupByGameId.has(id));

  const werewolfEventsByGameId = new Map<string, WerewolfEvent[]>();
  const werewolfStartedPlayersByGameId = new Map<string, readonly WerewolfPlayer[]>();
  for (const row of werewolfEventRows) {
    const list = werewolfEventsByGameId.get(row.gameId) ?? [];
    list.push(row.event);
    werewolfEventsByGameId.set(row.gameId, list);
    if (row.event.type === "werewolf.started") {
      werewolfStartedPlayersByGameId.set(row.gameId, row.event.payload.players);
    }
  }

  const [unrolledSpendAggregates, evalSeatsByGameId] = await Promise.all([
    unrolledGameIds.length > 0
      ? db
        .select({
          gameId: schema.gameProviderSpendEntries.gameId,
          callCount: sql<number>`count(*)::int`,
          unpricedCallCount: sql<number>`count(*) FILTER (WHERE ${schema.gameProviderSpendEntries.costSource} = 'unavailable')::int`,
          promptTokens: sql<number>`coalesce(sum(${schema.gameProviderSpendEntries.promptTokens}), 0)::bigint`,
          cachedTokens: sql<number>`coalesce(sum(${schema.gameProviderSpendEntries.cachedTokens}), 0)::bigint`,
          completionTokens: sql<number>`coalesce(sum(${schema.gameProviderSpendEntries.completionTokens}), 0)::bigint`,
          reasoningTokens: sql<number>`coalesce(sum(${schema.gameProviderSpendEntries.reasoningTokens}), 0)::bigint`,
          totalTokens: sql<number>`coalesce(sum(${schema.gameProviderSpendEntries.totalTokens}), 0)::bigint`,
          actualCostMicrousd: sql<number>`coalesce(sum(${schema.gameProviderSpendEntries.actualCostMicrousd}), 0)::bigint`,
          estimatedCostMicrousd: sql<number>`coalesce(sum(${schema.gameProviderSpendEntries.estimatedCostMicrousd}), 0)::bigint`,
        })
        .from(schema.gameProviderSpendEntries)
        .where(inArray(schema.gameProviderSpendEntries.gameId, unrolledGameIds))
        .groupBy(schema.gameProviderSpendEntries.gameId)
      : Promise.resolve([]),
    loadGameEvalSeatsMap(
      db,
      pageRows.map((row) => ({
        id: row.id,
        gameKind: row.gameKind === "werewolf" ? "werewolf" : "influence",
        config: row.config,
      })),
      {
        werewolfStartedPlayersByGameId,
        includeSpendInReport: false,
      },
    ),
  ]);

  const unrolledSpendByGameId = new Map(
    unrolledSpendAggregates.map((row) => [
      row.gameId,
      {
        callCount: Number(row.callCount),
        unpricedCallCount: Number(row.unpricedCallCount),
        promptTokens: Number(row.promptTokens),
        cachedTokens: Number(row.cachedTokens),
        completionTokens: Number(row.completionTokens),
        reasoningTokens: Number(row.reasoningTokens),
        totalTokens: Number(row.totalTokens),
        actualCostMicrousd: Number(row.actualCostMicrousd),
        estimatedCostMicrousd: Number(row.estimatedCostMicrousd),
      },
    ]),
  );

  const legacyResultByGameId = new Map(legacyResultRows.map((row) => [row.gameId, row]));

  const influenceEventsByGameId = new Map<string, CanonicalGameEvent[]>();
  for (const row of influenceEventRows) {
    const list = influenceEventsByGameId.get(row.gameId) ?? [];
    list.push(row.envelope as unknown as CanonicalGameEvent);
    influenceEventsByGameId.set(row.gameId, list);
  }

  const receiptsByGameId = new Map<string, EvalDatasetSeasonReceipt[]>();
  for (const row of receiptRows) {
    const list = receiptsByGameId.get(row.gameId) ?? [];
    list.push({
      agentProfileId: row.agentProfileId,
      eligibilityStatus: row.eligibilityStatus,
      placement: row.placement,
      lobbySize: row.lobbySize,
      basePoints: row.basePoints,
      fieldBonus: row.fieldBonus,
      totalPoints: row.totalPoints,
      accountRatingDelta: row.accountRatingDelta,
      earnedAt: row.earnedAt,
    });
    receiptsByGameId.set(row.gameId, list);
  }

  const candidateGames: EvalDatasetGame[] = pageRows.map((row) => {
    const gameKind: "influence" | "werewolf" = row.gameKind === "werewolf" ? "werewolf" : "influence";
    const config = parseConfigObject(row.config);
    const loadedSeats = evalSeatsByGameId.get(row.id)?.seats ?? [];
    const seatNamesById = new Map(loadedSeats.map((seat) => [seat.id, seat.name]));

    let gameKernel: "classic" | "format" | null = null;
    let roundsPlayed: number | null = null;
    let winner: EvalDatasetGameWinner | null = null;
    let seats: EvalDatasetSeat[];

    if (gameKind === "werewolf") {
      const wwOutcome = deriveWerewolfOutcome(werewolfEventsByGameId.get(row.id) ?? []);
      roundsPlayed = wwOutcome.roundsPlayed;
      winner = wwOutcome.winner;
      seats = loadedSeats.map((seat) => {
        const sOutcome = wwOutcome.seatOutcomes.get(seat.id);
        return {
          id: seat.id,
          name: seat.name,
          seatOrder: seat.seatOrder,
          agentTier: seat.agentTier,
          isBareArchetype: seat.isBareArchetype,
          agentProfileId: seat.agentProfileId,
          ownerHandle: seat.ownerHandle,
          personaKey: seat.personaKey,
          backstorySource: seat.backstorySource,
          placement: null,
          outcome: sOutcome?.outcome ?? (row.status === "waiting" ? "alive" : "unknown"),
          won: sOutcome?.won ?? null,
          eliminatedRound: sOutcome?.eliminatedRound ?? null,
          role: sOutcome?.role ?? null,
          faction: sOutcome?.faction ?? null,
          requestedModelId: seat.requestedModelId,
          actualPrimaryModel: seat.actualPrimaryModel,
          totalCalls: seat.totalCalls,
          fallbackCalls: seat.fallbackCalls,
          fallbackRate: seat.fallbackRate,
          fallbackPure: seat.fallbackPure,
        };
      });
    } else {
      const legacyResult = legacyResultByGameId.get(row.id);
      const infOutcome = deriveInfluenceOutcome(
        { status: row.status, gameKernel: row.gameKernel },
        influenceEventsByGameId.get(row.id) ?? [],
        legacyResult,
        seatNamesById,
      );
      gameKernel = infOutcome.gameKernel;
      roundsPlayed = infOutcome.roundsPlayed;
      winner = infOutcome.winner;
      seats = loadedSeats.map((seat) => {
        const sOutcome = infOutcome.seatOutcomes.get(seat.id);
        return {
          id: seat.id,
          name: seat.name,
          seatOrder: seat.seatOrder,
          agentTier: seat.agentTier,
          isBareArchetype: seat.isBareArchetype,
          agentProfileId: seat.agentProfileId,
          ownerHandle: seat.ownerHandle,
          personaKey: seat.personaKey,
          backstorySource: seat.backstorySource,
          placement: sOutcome?.placement ?? null,
          outcome: sOutcome?.outcome ?? (row.status === "waiting" ? "alive" : "unknown"),
          won: sOutcome?.won ?? (winner ? winner.id === seat.id : null),
          eliminatedRound: sOutcome?.eliminatedRound ?? null,
          role: null,
          faction: null,
          requestedModelId: seat.requestedModelId,
          actualPrimaryModel: seat.actualPrimaryModel,
          totalCalls: seat.totalCalls,
          fallbackCalls: seat.fallbackCalls,
          fallbackRate: seat.fallbackRate,
          fallbackPure: seat.fallbackPure,
        };
      });
    }

    const rollup = rollupByGameId.get(row.id);
    const unrolled = unrolledSpendByGameId.get(row.id);
    const ledger = rollup ?? unrolled;
    let cost: EvalDatasetGameCost;
    if (ledger && ledger.callCount > 0) {
      const totalCostMicrousd = ledger.actualCostMicrousd + ledger.estimatedCostMicrousd;
      cost = {
        totalCostMicrousd,
        totalCostUsd: microusdToUsd(totalCostMicrousd),
        actualCostMicrousd: ledger.actualCostMicrousd,
        estimatedCostMicrousd: ledger.estimatedCostMicrousd,
        costSource: ledgerCostSourceFor(ledger),
        callCount: ledger.callCount,
        promptTokens: ledger.promptTokens,
        cachedTokens: ledger.cachedTokens,
        completionTokens: ledger.completionTokens,
        reasoningTokens: ledger.reasoningTokens,
        totalTokens: ledger.totalTokens,
      };
    } else {
      const legacyResult = legacyResultByGameId.get(row.id);
      const legacyCost = parseLegacyTokenUsageSummary(
        legacyResult?.tokenUsage,
        legacyResult?.finishedAt,
      );
      if (legacyCost) {
        cost = {
          totalCostMicrousd: legacyCost.estimatedCostMicrousd,
          totalCostUsd: legacyCost.estimatedCostUsd,
          actualCostMicrousd: 0,
          estimatedCostMicrousd: 0,
          costSource: "legacy_token_usage",
          callCount: 0,
          promptTokens: legacyCost.promptTokens,
          cachedTokens: legacyCost.cachedTokens,
          completionTokens: legacyCost.completionTokens,
          reasoningTokens: legacyCost.reasoningTokens,
          totalTokens: legacyCost.totalTokens,
        };
      } else {
        cost = {
          totalCostMicrousd: 0,
          totalCostUsd: 0,
          actualCostMicrousd: 0,
          estimatedCostMicrousd: 0,
          costSource: "none",
          callCount: 0,
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
        };
      }
    }

    const gameItem: EvalDatasetGame = {
      id: row.id,
      slug: row.slug,
      gameKind,
      gameKernel,
      status: row.status,
      visibility: resolveVisibility(row),
      seasonId: row.seasonId,
      trackType: row.trackType,
      formatManifest: resolveEvalFormatManifest(gameKind, gameKernel, config),
      castSize: seats.length,
      roundsPlayed,
      createdAt: row.createdAt,
      completedAt: row.endedAt,
      winner,
      cost,
      seats,
      ...(filters.includeSeasonReceipts
        ? { seasonReceipts: receiptsByGameId.get(row.id) ?? [] }
        : {}),
    };
    return gameItem;
  });

  return fitGamesToByteBudget(
    candidateGames,
    pageRows.map((row) => ({ id: row.id, createdAtTs: row.createdAtTs })),
    hasMoreFromQuery,
    filters,
  );
}
