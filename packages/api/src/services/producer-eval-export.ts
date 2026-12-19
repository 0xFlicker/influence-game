import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import {
  buildCompletedGameResultsSummary,
  formatManifestFromCanonicalEvents,
  LEGACY_FORMAT_MANIFEST,
  Phase,
  resolveFormatManifest,
  resolveGameKernel,
  retrospectiveProgress,
  type CanonicalGameEvent,
  type LaunchFormatId,
} from "@influence/engine";
import type { WerewolfEvent, WerewolfPlayer } from "@influence/engine/werewolf";
import { replayWerewolfForResults } from "@influence/engine/werewolf/results";
import type { WerewolfResultPlayer } from "@influence/engine/werewolf/results-contract";
import { schema, type DrizzleDB } from "../db/index.js";
import type { GameStatus } from "../db/schema.js";
import { getPersistedGameEventsByGameIds, type PersistedGameEventsRead } from "./game-event-read-model.js";
import { replayPersistedGameProjection } from "./game-projection-read-model.js";
import { ordinaryGameFilter } from "./game-visibility.js";
import {
  gameCreatedAtCursorSelectSql,
  gameCreatedAtSeekSql,
  gameCreatedAtSortSql,
  isValidCanonicalUtcMicrosTimestamp,
  parseStrictIsoTimestampFilter,
  safeGameCreatedAtTsSql,
} from "./game-timestamp-filter.js";
import { HouseInspectionError, houseGameVisibility } from "./house-game-access.js";
import {
  extractInfluenceRosterPlayers,
  loadGameEvalSeatsMap,
  type EvalSeatIdentity,
  type InfluenceRosterPlayer,
} from "./eval-seat-identity.js";
import {
  ledgerCostSourceFor,
  microusdToUsd,
  parseLegacyTokenUsageSummary,
  type GameTotalCostSource,
} from "./provider-cost-accounting.js";

export const EXPORT_PRODUCER_EVAL_DEFAULT_LIMIT = 25;
export const EXPORT_PRODUCER_EVAL_MAX_LIMIT = 50;
/** Hard 256 KiB MCP JSON-RPC response ceiling. */
export const EXPORT_PRODUCER_EVAL_MAX_BYTES = 256 * 1024;
/** Safety headroom for JSON-RPC id / transport framing when using the default 256 KiB ceiling. */
const EXPORT_PRODUCER_EVAL_ENVELOPE_HEADROOM_BYTES = 2048;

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
  createdAtTs: string | null;
  id: string;
  filters: ExportProducerEvalDatasetFilters;
}

export interface ExportProducerEvalDatasetOptions {
  /** Override the hard serialized MCP JSON-RPC response byte ceiling (defaults to 256 KiB). */
  maxResponseBytes?: number;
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

function optionalTimestampIso(
  args: Record<string, unknown>,
  key: string,
): { isoUtcMicros: string; epochMicros: bigint } | null {
  const raw = optionalTrimmedString(args, key, 128);
  if (raw === null) return null;
  const parsed = parseStrictIsoTimestampFilter(raw);
  if (!parsed) {
    throw new Error(`${key} must be a valid ISO-8601 timestamp`);
  }
  return parsed;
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

  const createdAfterParsed = optionalTimestampIso(rawArgs, "createdAfter");
  const createdBeforeParsed = optionalTimestampIso(rawArgs, "createdBefore");
  if (
    createdAfterParsed
    && createdBeforeParsed
    && createdAfterParsed.epochMicros > createdBeforeParsed.epochMicros
  ) {
    throw new Error("createdAfter must not be later than createdBefore");
  }
  const createdAfter = createdAfterParsed?.isoUtcMicros ?? null;
  const createdBefore = createdBeforeParsed?.isoUtcMicros ?? null;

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
  const validCreatedAtTs =
    value.createdAtTs === null
    || (typeof value.createdAtTs === "string" && isValidCanonicalUtcMicrosTimestamp(value.createdAtTs));
  if (
    value.version !== 1
    || !validCreatedAtTs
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
    createdAtTs: value.createdAtTs as string | null,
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

function resolveEvalFormatManifest(input: {
  gameKind: "influence" | "werewolf";
  gameKernel: "classic" | "format" | null;
  status: GameStatus;
  persistedEventsStatus: PersistedGameEventsRead["status"] | null;
  canonicalEvents: readonly CanonicalGameEvent[] | null;
  config: Record<string, unknown>;
}): LaunchFormatId[] | null {
  if (input.gameKind !== "influence" || input.gameKernel === "classic") return null;
  if (
    input.canonicalEvents
    && input.canonicalEvents.some((event) => event.type === "game.roster_initialized")
  ) {
    try {
      return formatManifestFromCanonicalEvents(input.canonicalEvents);
    } catch {
      return null;
    }
  }
  if (input.persistedEventsStatus === "invalid") {
    return null;
  }
  if (input.status === "waiting" || input.persistedEventsStatus === "empty") {
    if (input.config.formatManifest !== undefined) {
      try {
        return resolveFormatManifest(input.config.formatManifest);
      } catch {
        return null;
      }
    }
    if (input.gameKernel === "format") {
      return resolveFormatManifest(LEGACY_FORMAT_MANIFEST);
    }
  }
  return null;
}

interface InfluenceGameOutcomeSummary {
  gameKernel: "classic" | "format";
  roundsPlayed: number | null;
  winner: EvalDatasetGameWinner | null;
  canonicalEvents: readonly CanonicalGameEvent[] | null;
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
  persistedEvents: PersistedGameEventsRead | undefined,
  legacyResult: { winnerId: string | null; roundsPlayed: number } | undefined,
  seatNamesById: ReadonlyMap<string, string>,
): InfluenceGameOutcomeSummary {
  const seatOutcomes = new Map<
    string,
    {
      placement: number | null;
      outcome: EvalDatasetSeat["outcome"];
      won: boolean | null;
      eliminatedRound: number | null;
    }
  >();

  // Corrupt or inconsistent canonical event logs must never fall back to legacy game_results.
  if (persistedEvents?.status === "invalid") {
    return {
      gameKernel: resolveGameKernel({ stored: game.gameKernel, events: [] }).kernel,
      roundsPlayed: null,
      winner: null,
      canonicalEvents: null,
      seatOutcomes,
    };
  }

  if (persistedEvents && persistedEvents.status === "complete") {
    const events = persistedEvents.events.map((entry) => entry.envelope);
    const resolvedKernel = resolveGameKernel({ stored: game.gameKernel, events }).kernel;
    const replayed = replayPersistedGameProjection(persistedEvents, {
      collectRoundSnapshots: false,
    });
    if (replayed.status === "failed") {
      return {
        gameKernel: resolvedKernel,
        roundsPlayed: null,
        winner: null,
        canonicalEvents: null,
        seatOutcomes,
      };
    }

    if (game.status === "completed") {
      const canonical = replayed.projection;
      if (!canonical?.retrospectiveOutcomeSource) {
        return {
          gameKernel: resolvedKernel,
          roundsPlayed: null,
          winner: null,
          canonicalEvents: events,
          seatOutcomes,
        };
      }
      const enteredRetrospective =
        Boolean(canonical.retrospective)
        || events.some((event) => event.phase === Phase.RETROSPECTIVE);
      const retrospective = retrospectiveProgress(
        canonical.retrospectiveOutcomeSource,
        canonical.retrospective,
        canonical.playerOrder.length,
        !enteredRetrospective,
      );
      if (
        enteredRetrospective
        && (retrospective.status !== "completed" || canonical.phase !== Phase.END)
      ) {
        return {
          gameKernel: resolvedKernel,
          roundsPlayed: null,
          winner: null,
          canonicalEvents: events,
          seatOutcomes,
        };
      }
      try {
        const summary = buildCompletedGameResultsSummary({
          events,
          eventLogStatus: persistedEvents.status,
          projectionStatus: replayed.status,
          gameKernel: resolvedKernel,
          validatedReplay: replayed.roundReplay ?? undefined,
        });
        if (summary.availability.status === "unavailable") {
          return {
            gameKernel: resolvedKernel,
            roundsPlayed: null,
            winner: null,
            canonicalEvents: events,
            seatOutcomes,
          };
        }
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
          canonicalEvents: events,
          seatOutcomes,
        };
      } catch {
        return {
          gameKernel: resolvedKernel,
          roundsPlayed: null,
          winner: null,
          canonicalEvents: events,
          seatOutcomes,
        };
      }
    }

    const maxEventRound = events.reduce((max, event) => Math.max(max, event.round ?? 0), 0);
    return {
      gameKernel: resolvedKernel,
      roundsPlayed: maxEventRound > 0 ? maxEventRound : null,
      winner: null,
      canonicalEvents: events,
      seatOutcomes,
    };
  }

  // Only genuinely absent historical pre-event-log games may fall back to legacy game_results.
  const resolvedKernel = resolveGameKernel({ stored: game.gameKernel, events: [] }).kernel;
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
      canonicalEvents: null,
      seatOutcomes,
    };
  }

  return {
    gameKernel: resolvedKernel,
    roundsPlayed: null,
    winner: null,
    canonicalEvents: null,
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

function deriveWerewolfOutcome(
  events: readonly WerewolfEvent[] | null,
): WerewolfGameOutcomeSummary {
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

  if (!events || events.length === 0) {
    return { roundsPlayed: null, winner: null, seatOutcomes };
  }

  try {
    const projected = replayWerewolfForResults(events, { kind: "summary" });
    const state = projected?.state ?? null;
    if (!projected || !state) {
      return { roundsPlayed: null, winner: null, seatOutcomes };
    }
    const outcome = state.outcome;
    if (outcome) {
      const players: readonly WerewolfResultPlayer[] = projected.players;
      for (const player of players) {
        seatOutcomes.set(player.id, {
          outcome: player.won ? "winner" : player.alive ? "alive" : "eliminated",
          won: player.won,
          eliminatedRound: player.elimination?.day ?? null,
          role: player.role,
          faction: player.faction,
        });
      }
      return {
        roundsPlayed: state.day,
        winner: {
          id: null,
          name: null,
          faction: outcome.faction,
          winnerIds: [...outcome.winnerIds],
        },
        seatOutcomes,
      };
    }

    // Nonterminal Werewolf games (in_progress, suspended, cancelled): derive roles,
    // factions, alive/eliminated status, and elimination rounds from validated replay state.
    const eliminatedRoundById = new Map<string, number>();
    for (const round of projected.rounds) {
      if (round.eliminatedId && !eliminatedRoundById.has(round.eliminatedId)) {
        eliminatedRoundById.set(round.eliminatedId, round.day);
      }
      if (round.snipeKilledId && !eliminatedRoundById.has(round.snipeKilledId)) {
        eliminatedRoundById.set(round.snipeKilledId, round.day);
      }
    }
    const aliveSet = new Set(state.aliveIds);
    for (const player of state.players) {
      const role = state.roles[player.id] ?? null;
      const faction = role === "werewolf" ? "wolves" : role ? "village" : null;
      seatOutcomes.set(player.id, {
        outcome: aliveSet.has(player.id) ? "alive" : "eliminated",
        won: null,
        eliminatedRound: eliminatedRoundById.get(player.id) ?? null,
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

/**
 * Measure the full serialized MCP JSON-RPC response size matching server.ts compactContent,
 * including both structuredContent and the compact text content block plus JSON-RPC framing.
 */
export function estimateExportMcpResponseBytes(
  payload: ExportProducerEvalDatasetResult,
): number {
  const compactText = JSON.stringify(payload);
  return Buffer.byteLength(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "00000000-0000-0000-0000-000000000000",
      result: {
        structuredContent: payload,
        content: [{ type: "text", text: compactText }],
      },
    }),
    "utf8",
  );
}

function fitGamesToByteBudget(
  candidates: readonly EvalDatasetGame[],
  rowMeta: ReadonlyArray<{ id: string; createdAtTs: string | null }>,
  hasMoreFromQuery: boolean,
  filters: ExportProducerEvalDatasetFilters,
  maxResponseBytes: number,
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

  const effectiveLimit = maxResponseBytes === EXPORT_PRODUCER_EVAL_MAX_BYTES
    ? EXPORT_PRODUCER_EVAL_MAX_BYTES - EXPORT_PRODUCER_EVAL_ENVELOPE_HEADROOM_BYTES
    : maxResponseBytes;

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
    if (estimateExportMcpResponseBytes(payload) <= effectiveLimit) {
      return payload;
    }
  }

  const offending = candidates[0]!;
  throw new HouseInspectionError(
    "entry_too_large",
    `Single game '${offending.slug}' (${offending.id}) exceeds the ${maxResponseBytes}-byte MCP response ceiling`,
  );
}

export async function exportProducerEvalDataset(
  db: DrizzleDB,
  rawArgs: Record<string, unknown> = {},
  options: ExportProducerEvalDatasetOptions = {},
): Promise<ExportProducerEvalDatasetResult> {
  const maxResponseBytes = options.maxResponseBytes ?? EXPORT_PRODUCER_EVAL_MAX_BYTES;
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

  const safeCreatedAtTs = safeGameCreatedAtTsSql(schema.games.createdAt);
  const sortCreatedAtTs = gameCreatedAtSortSql(schema.games.createdAt);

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
    conditions.push(sql`${safeCreatedAtTs} >= ${filters.createdAfter}::timestamptz`);
  }
  if (filters.createdBefore) {
    conditions.push(sql`${safeCreatedAtTs} <= ${filters.createdBefore}::timestamptz`);
  }
  if (decodedCursor) {
    conditions.push(
      gameCreatedAtSeekSql(schema.games.createdAt, schema.games.id, {
        createdAtTs: decodedCursor.createdAtTs,
        id: decodedCursor.id,
      }),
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
      createdAtTs: gameCreatedAtCursorSelectSql(schema.games.createdAt),
    })
    .from(schema.games)
    .where(and(...conditions))
    .orderBy(sql`${sortCreatedAtTs} DESC`, sql`${schema.games.id} COLLATE "C" DESC`)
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
    persistedInfluenceEventsByGameId,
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
      ? getPersistedGameEventsByGameIds(db, influenceIds)
      : Promise.resolve(new Map<string, PersistedGameEventsRead>()),
    werewolfIds.length > 0
      ? db
        .select({
          gameId: schema.werewolfEvents.gameId,
          sequence: schema.werewolfEvents.sequence,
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

  const werewolfEventsByGameId = new Map<string, WerewolfEvent[] | null>();
  const werewolfStartedPlayersByGameId = new Map<string, readonly WerewolfPlayer[]>();
  for (const row of werewolfEventRows) {
    const existing = werewolfEventsByGameId.get(row.gameId);
    if (existing === null) continue;
    if (row.event.gameId !== row.gameId || row.sequence !== row.event.sequence) {
      werewolfEventsByGameId.set(row.gameId, null);
      werewolfStartedPlayersByGameId.delete(row.gameId);
      continue;
    }
    const list = existing ?? [];
    list.push(row.event);
    werewolfEventsByGameId.set(row.gameId, list);
    if (row.event.type === "werewolf.started") {
      werewolfStartedPlayersByGameId.set(row.gameId, row.event.payload.players);
    }
  }

  const influenceRosterPlayersByGameId = new Map<string, readonly InfluenceRosterPlayer[]>();
  for (const [gameId, persisted] of persistedInfluenceEventsByGameId) {
    if (persisted.events.length === 0) continue;
    const roster = extractInfluenceRosterPlayers(persisted.events.map((entry) => entry.envelope));
    if (roster) {
      influenceRosterPlayersByGameId.set(gameId, roster);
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
        status: row.status,
      })),
      {
        werewolfStartedPlayersByGameId,
        influenceRosterPlayersByGameId,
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
    let canonicalInfluenceEvents: readonly CanonicalGameEvent[] | null = null;
    let persistedInfluenceStatus: PersistedGameEventsRead["status"] | null = null;
    let seats: EvalDatasetSeat[];

    if (gameKind === "werewolf") {
      const wwEvents = werewolfEventsByGameId.has(row.id)
        ? werewolfEventsByGameId.get(row.id)!
        : [];
      const wwOutcome = deriveWerewolfOutcome(wwEvents);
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
      const persisted = persistedInfluenceEventsByGameId.get(row.id);
      persistedInfluenceStatus = persisted?.status ?? "empty";
      const infOutcome = deriveInfluenceOutcome(
        { status: row.status, gameKernel: row.gameKernel },
        persisted,
        legacyResult,
        seatNamesById,
      );
      gameKernel = infOutcome.gameKernel;
      roundsPlayed = infOutcome.roundsPlayed;
      winner = infOutcome.winner;
      canonicalInfluenceEvents = infOutcome.canonicalEvents;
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
      visibility: houseGameVisibility(row),
      seasonId: row.seasonId,
      trackType: row.trackType,
      formatManifest: resolveEvalFormatManifest({
        gameKind,
        gameKernel,
        status: row.status,
        persistedEventsStatus: persistedInfluenceStatus,
        canonicalEvents: canonicalInfluenceEvents,
        config,
      }),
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
    maxResponseBytes,
  );
}
