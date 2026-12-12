import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  buildCompletedGameResults,
  buildPostgameAnalysisProjection,
  type PostgameAnalysisDetailLevel,
  type PostgameAnalysisProjection,
  type PostgameJuryBreakdown,
  type PostgameDerivedVoteCohort,
  type PostgamePlayerGameSummary,
  type PostgameRoundSummary,
  type PostgameTurningPoint,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { ordinaryGameFilter } from "./game-visibility.js";
import type { GameStatus } from "../db/schema.js";
import {
  getPersistedGameEvents,
  getPersistedGameEventsByGameIds,
  type PersistedGameEventsRead,
} from "./game-event-read-model.js";
import { replayPersistedGameProjection } from "./game-projection-read-model.js";
import { normalizeGameTitle, readHouseGameTitles } from "./house-game-access.js";

const DEFAULT_AGENT_GAME_LIMIT = 20;
const MAX_AGENT_GAME_LIMIT = 100;

type PostgameDB = Pick<DrizzleDB, "select">;

export type PostgameReadStatus =
  | "not_found"
  | "not_completed"
  | "unavailable"
  | "player_not_found"
  | "agent_not_found"
  | "agent_ambiguous";

export interface PostgameGameReadOptions {
  detailLevel?: PostgameAnalysisDetailLevel;
  includeEvidence?: boolean;
  preloaded?: {
    game?: GameRow;
    players?: Array<Pick<PlayerRow, "id" | "persona">>;
    terminalResult?: ResultRow | null;
    persistedEvents?: PersistedGameEventsRead;
  };
}

export interface PostgameGameMetadata {
  id: string;
  slug?: string;
  title?: string;
  status: GameStatus;
  trackType: string;
  startedAt?: string;
  endedAt?: string;
  playerCount: number;
  roundCount: number;
  /** Match spine when known (classic | format). */
  gameKernel?: "classic" | "format";
  gameKernelSource?: "stored" | "inferred";
}

export type PostgameGameAnalysisResult =
  | {
      ok: true;
      schemaVersion: 1;
      game: PostgameGameMetadata;
      analysis: PostgameAnalysisProjection;
    }
  | {
      ok: false;
      status: Exclude<PostgameReadStatus, "player_not_found" | "agent_not_found">;
      error: string;
    };

export type PostgameJuryBreakdownResult =
  | {
      ok: true;
      schemaVersion: 1;
      game: PostgameGameMetadata;
      jury: PostgameJuryBreakdown;
    }
  | {
      ok: false;
      status: Exclude<PostgameReadStatus, "player_not_found" | "agent_not_found">;
      error: string;
    };

export type PostgamePlayerSummaryResult =
  | {
      ok: true;
      schemaVersion: 1;
      game: PostgameGameMetadata;
      player: PostgamePlayerGameSummary;
    }
  | {
      ok: false;
      status: PostgameReadStatus;
      error: string;
    };

export type PostgameTurningPointsResult =
  | {
      ok: true;
      schemaVersion: 1;
      game: PostgameGameMetadata;
      turningPoints: PostgameTurningPoint[];
      diagnostics: PostgameAnalysisProjection["diagnostics"];
    }
  | {
      ok: false;
      status: Exclude<PostgameReadStatus, "player_not_found" | "agent_not_found">;
      error: string;
    };

export interface ListAgentGamesInput {
  agentId?: string;
  agentName?: string;
  limit?: number;
  visibleGameIds?: readonly string[] | null;
}

export type PostgameAgentGameRow = {
  gameId: string;
  slug?: string;
  title?: string;
  status: GameStatus;
  trackType: string;
  startedAt?: string;
  endedAt?: string;
  placement: number | null;
  survivedToEnd: boolean;
  won: boolean;
  eliminatedRound: number | null;
  winnerName?: string;
  finalistNames: string[];
  finalJuryVoteTotal?: number;
  juryVotesReceived?: number;
  ratingDelta?: number | null;
  diagnostics: Array<{ code: string; severity: "info" | "warning" | "error"; message: string }>;
};

export type PostgameAgentGamesResult =
  | {
      ok: true;
      schemaVersion: 1;
      agent: {
        id?: string;
        name: string;
      };
      games: PostgameAgentGameRow[];
      diagnostics: Array<{ code: string; severity: "info" | "warning" | "error"; message: string }>;
    }
  | {
      ok: false;
      status: "agent_not_found" | "agent_ambiguous";
      error: string;
      resolutionCandidates?: Array<{
        id: string;
        name: string;
        gameCount: number;
        latestGameId: string;
        latestSlug?: string;
      }>;
    };

type GameRow = Pick<
  typeof schema.games.$inferSelect,
  "id" | "slug" | "status" | "trackType" | "startedAt" | "endedAt"
> & {
  episodeTitle?: string | null;
};
type PlayerRow = Pick<
  typeof schema.gamePlayers.$inferSelect,
  "id" | "gameId" | "userId" | "agentProfileId" | "persona"
> & {
  agentProfileName: string | null;
  gameSlug: string | null;
};
type ResultRow = Pick<typeof schema.gameResults.$inferSelect, "winnerId" | "roundsPlayed">;

export async function getPostgameAnalysis(
  db: PostgameDB,
  idOrSlug: string,
  options: PostgameGameReadOptions = {},
): Promise<PostgameGameAnalysisResult> {
  const loaded = await loadPostgameAnalysis(db, idOrSlug, options);
  if (!loaded.ok) return loaded;
  return {
    ok: true,
    schemaVersion: 1,
    game: loaded.game,
    analysis: loaded.analysis,
  };
}

export async function getPostgameJuryBreakdown(
  db: PostgameDB,
  idOrSlug: string,
  options: PostgameGameReadOptions = {},
): Promise<PostgameJuryBreakdownResult> {
  const loaded = await loadPostgameAnalysis(db, idOrSlug, options);
  if (!loaded.ok) return loaded;
  return {
    ok: true,
    schemaVersion: 1,
    game: loaded.game,
    jury: loaded.analysis.jury,
  };
}

export async function getPostgamePlayerSummary(
  db: PostgameDB,
  idOrSlug: string,
  playerQuery: string,
  options: PostgameGameReadOptions = {},
): Promise<PostgamePlayerSummaryResult> {
  const loaded = await loadPostgameAnalysis(db, idOrSlug, options);
  if (!loaded.ok) return loaded;
  const normalized = normalize(playerQuery);
  const player = loaded.analysis.playerSummaries.find((entry) =>
    entry.player.id === playerQuery || normalize(entry.player.name) === normalized
  );
  if (!player) {
    return {
      ok: false,
      status: "player_not_found",
      error: `Player not found in postgame analysis: ${playerQuery}`,
    };
  }
  return {
    ok: true,
    schemaVersion: 1,
    game: loaded.game,
    player,
  };
}

export async function getPostgameTurningPoints(
  db: PostgameDB,
  idOrSlug: string,
  options: PostgameGameReadOptions = {},
): Promise<PostgameTurningPointsResult> {
  const loaded = await loadPostgameAnalysis(db, idOrSlug, options);
  if (!loaded.ok) return loaded;
  return {
    ok: true,
    schemaVersion: 1,
    game: loaded.game,
    turningPoints: loaded.analysis.turningPoints,
    diagnostics: loaded.analysis.diagnostics,
  };
}

export async function listPostgameAgentGames(
  db: PostgameDB,
  input: ListAgentGamesInput,
): Promise<PostgameAgentGamesResult> {
  const limit = clamp(input.limit ?? DEFAULT_AGENT_GAME_LIMIT, 1, MAX_AGENT_GAME_LIMIT);
  const matches = await loadAgentGameCandidates(db, { ...input, limit });

  if (matches.length === 0) {
    return {
      ok: false,
      status: "agent_not_found",
      error: "No completed games were found for that agent.",
    };
  }
  const resolutionCandidates = agentResolutionCandidates(matches);
  if (!input.agentId && resolutionCandidates.length > 1) {
    return {
      ok: false,
      status: "agent_ambiguous",
      error: "Multiple visible agents matched that name. Call again with agentId.",
      resolutionCandidates,
    };
  }

  const diagnostics: Array<{ code: string; severity: "info" | "warning" | "error"; message: string }> = [];
  const gameIds = [...new Set(matches.map((match) => match.gameId))];
  const [receiptRows, gameRows, playerRows, resultRows, eventsByGameId] = gameIds.length === 0
    ? [[], [], [], [], new Map<string, PersistedGameEventsRead>()]
    : await Promise.all([
        db.select({
          gameId: schema.competitionReceipts.gameId,
          agentProfileId: schema.competitionReceipts.agentProfileId,
          accountRatingDelta: schema.competitionReceipts.accountRatingDelta,
        }).from(schema.competitionReceipts)
          .where(inArray(schema.competitionReceipts.gameId, gameIds)),
        db.select({
          id: schema.games.id,
          slug: schema.games.slug,
          status: schema.games.status,
          trackType: schema.games.trackType,
          startedAt: schema.games.startedAt,
          endedAt: schema.games.endedAt,
          episodeTitle: schema.gameEpisodePresentations.title,
        }).from(schema.games)
          .leftJoin(
            schema.gameEpisodePresentations,
            eq(schema.gameEpisodePresentations.gameId, schema.games.id),
          )
          .where(inArray(schema.games.id, gameIds)),
        db.select({
          id: schema.gamePlayers.id,
          gameId: schema.gamePlayers.gameId,
          persona: schema.gamePlayers.persona,
        }).from(schema.gamePlayers).where(inArray(schema.gamePlayers.gameId, gameIds)),
        db.select({
          gameId: schema.gameResults.gameId,
          winnerId: schema.gameResults.winnerId,
          roundsPlayed: schema.gameResults.roundsPlayed,
        }).from(schema.gameResults).where(inArray(schema.gameResults.gameId, gameIds)),
        getPersistedGameEventsByGameIds(db, gameIds),
      ]);
  const ratingDeltaByGameAgent = new Map(receiptRows.map((receipt) => [
    `${receipt.gameId}:${receipt.agentProfileId}`,
    receipt.accountRatingDelta,
  ]));
  const gameById = new Map(gameRows.map((game) => [game.id, game]));
  const playersByGameId = new Map<string, Array<Pick<PlayerRow, "id" | "persona">>>();
  for (const player of playerRows) {
    const group = playersByGameId.get(player.gameId);
    if (group) group.push(player);
    else playersByGameId.set(player.gameId, [player]);
  }
  const resultByGameId = new Map<string, ResultRow>();
  for (const row of resultRows) {
    if (!resultByGameId.has(row.gameId)) {
      resultByGameId.set(row.gameId, { winnerId: row.winnerId, roundsPlayed: row.roundsPlayed });
    }
  }
  const analysisByGameId = new Map<string, PostgameGameAnalysisResult>();
  const games: PostgameAgentGameRow[] = [];
  for (const row of matches) {
    let analysis = analysisByGameId.get(row.gameId);
    if (!analysis) {
      const preloadedGame = gameById.get(row.gameId);
      analysis = await getPostgameAnalysis(db, row.gameId, preloadedGame ? {
        preloaded: {
          game: preloadedGame,
          players: playersByGameId.get(row.gameId) ?? [],
          terminalResult: resultByGameId.get(row.gameId) ?? null,
          persistedEvents: eventsByGameId.get(row.gameId),
        },
      } : {});
      analysisByGameId.set(row.gameId, analysis);
    }
    if (!analysis.ok) {
      diagnostics.push({
        code: `postgame_${analysis.status}`,
        severity: analysis.status === "unavailable" ? "warning" : "info",
        message: analysis.error,
      });
      continue;
    }
    const player = analysis.analysis.playerSummaries.find((entry) => entry.player.id === row.id);
    if (!player) continue;
    const ratingDelta = row.agentProfileId
      ? ratingDeltaByGameAgent.get(`${row.gameId}:${row.agentProfileId}`)
      : undefined;
    const finalVote = analysis.analysis.summary.finalVote;
    const juryVotesReceived = finalVote.voteCounts.find((entry) => entry.player.id === row.id)?.votes;
    games.push({
      gameId: analysis.game.id,
      ...(analysis.game.slug && { slug: analysis.game.slug }),
      ...(analysis.game.title && { title: analysis.game.title }),
      status: analysis.game.status,
      trackType: analysis.game.trackType,
      ...(analysis.game.startedAt && { startedAt: analysis.game.startedAt }),
      ...(analysis.game.endedAt && { endedAt: analysis.game.endedAt }),
      placement: player.placement,
      survivedToEnd: player.status === "winner" || player.status === "finalist",
      won: player.won,
      eliminatedRound: player.eliminatedRound,
      ...(analysis.analysis.summary.winner?.name && { winnerName: analysis.analysis.summary.winner.name }),
      finalistNames: analysis.analysis.summary.finalists.map((finalist) => finalist.name),
      ...(finalVote.status === "available" && { finalJuryVoteTotal: finalVote.totalVotes }),
      ...(juryVotesReceived !== undefined && { juryVotesReceived }),
      ...(ratingDelta !== undefined && { ratingDelta }),
      diagnostics: analysis.analysis.diagnostics,
    });
  }

  if (games.some((game) => game.ratingDelta === undefined || game.ratingDelta === null)) {
    diagnostics.push({
      code: "rating_delta_unavailable",
      severity: "info",
      message: "Account rating delta is unavailable for legacy, unrated, or ineligible games.",
    });
  }

  const first = matches[0];
  const firstPersona = first ? parsePersona(first.persona) : {};
  return {
    ok: true,
    schemaVersion: 1,
    agent: {
      ...(first?.agentProfileId && { id: first.agentProfileId }),
      name: input.agentName ?? firstPersona.name ?? first?.agentProfileName ?? input.agentId ?? "Unknown Agent",
    },
    games,
    diagnostics,
  };
}

export function buildCompactPostgameBrief(
  analysis: PostgameAnalysisProjection,
  detailLevel: PostgameAnalysisDetailLevel,
) {
  const compatibilityDiagnostics = [{
    code: "postgame_v1_aliases_present",
    severity: "info" as const,
    message: "Deprecated aliases majorEliminations and nonWinnerSupporters are present for temporary v1 compatibility.",
  }];
  return {
    schemaVersion: 2 as const,
    source: analysis.source,
    availability: analysis.availability,
    executiveSummary: analysis.executiveSummary,
    summary: analysis.summary,
    derivedVoteCohorts: analysis.derivedVoteCohorts,
    gameMomentum: analysis.gameMomentum,
    allianceSummary: analysis.allianceSummary,
    roundSummaries: analysis.roundSummaries.map((round) => buildCompactPostgameRoundSummary(round, detailLevel)),
    jury: {
      status: analysis.jury.status,
      finalists: analysis.jury.finalists,
      winner: analysis.jury.winner,
      finalVote: analysis.jury.finalVote,
      juryNarrative: analysis.jury.juryNarrative,
      winnerSupporters: analysis.jury.winnerSupporters,
      runnerUpSupporters: analysis.jury.runnerUpSupporters,
      narrativeHints: analysis.jury.narrativeHints,
      nonWinnerSupporters: analysis.jury.nonWinnerSupporters,
      ...(analysis.jury.evidence ? { evidence: analysis.jury.evidence } : {}),
    },
    turningPoints: analysis.turningPoints,
    diagnostics: [...analysis.diagnostics, ...compatibilityDiagnostics],
    ...(detailLevel === "full" ? { playerSummaries: analysis.playerSummaries } : {}),
  };
}

export function buildCompactPostgameRoundSummary(
  round: PostgameRoundSummary,
  detailLevel: PostgameAnalysisDetailLevel,
) {
  return {
    round: round.round,
    phase: round.phase,
    headline: round.headline,
    empowered: round.empowered,
    empowerVoteCounts: round.empowerVoteCounts,
    exposeLeaders: round.exposeLeaders,
    powerAction: round.powerAction,
    shieldGranted: round.shieldGranted,
    councilCandidates: round.councilCandidates,
    eliminated: round.eliminated,
    majorityCohort: detailLevel === "brief"
      ? {
          basis: round.majorityCohort.basis,
          target: round.majorityCohort.target,
          votes: round.majorityCohort.votes,
          confidence: round.majorityCohort.confidence,
        }
      : round.majorityCohort,
    keyRiskMoments: round.keyRiskMoments,
    allianceActivity: round.allianceActivity,
    diagnostics: round.diagnostics,
    ...(round.evidence ? { evidence: round.evidence } : {}),
  };
}

export function buildPostgameDerivedVoteCohorts(analysis: PostgameAnalysisProjection): PostgameDerivedVoteCohort[] {
  return analysis.derivedVoteCohorts;
}

async function loadPostgameAnalysis(
  db: PostgameDB,
  idOrSlug: string,
  options: PostgameGameReadOptions,
): Promise<PostgameGameAnalysisResult> {
  const game = options.preloaded?.game ?? await loadGame(db, idOrSlug);
  if (!game) {
    return { ok: false, status: "not_found", error: "Game not found" };
  }
  if (game.status !== "completed") {
    return {
      ok: false,
      status: "not_completed",
      error: "Postgame analysis is only available for completed games.",
    };
  }

  const [players, terminalResult, persistedEvents, resolvedTitle] = await Promise.all([
    options.preloaded?.players !== undefined ? Promise.resolve(options.preloaded.players) : loadPlayers(db, game.id),
    options.preloaded?.terminalResult !== undefined ? Promise.resolve(options.preloaded.terminalResult) : loadTerminalResult(db, game.id),
    options.preloaded?.persistedEvents !== undefined ? Promise.resolve(options.preloaded.persistedEvents) : getPersistedGameEvents(db, game.id),
    game.episodeTitle !== undefined
      ? Promise.resolve(normalizeGameTitle(game.episodeTitle))
      : readHouseGameTitles(db, [game.id]).then((titles) => titles.get(game.id)),
  ]);
  const persistedProjection = replayPersistedGameProjection(persistedEvents, { collectRoundSnapshots: true });
  const playerNames = playerNameMap(players);
  const events = persistedEvents.events.map((event) => event.envelope);
  const completedResults = buildCompletedGameResults({
    events,
    eventLogStatus: persistedEvents.status,
    projectionStatus: persistedProjection.status,
    validatedReplay: persistedProjection.roundReplay ?? undefined,
    terminalResult: terminalResult
      ? {
          winnerId: terminalResult.winnerId,
          winnerName: terminalResult.winnerId ? playerNames.get(terminalResult.winnerId) ?? terminalResult.winnerId : null,
          roundsPlayed: terminalResult.roundsPlayed,
        }
      : null,
  });

  if (completedResults.availability.status === "unavailable") {
    return {
      ok: false,
      status: "unavailable",
      error: "Postgame analysis is not available for this game.",
    };
  }

  const analysis = buildPostgameAnalysisProjection({
    completedResults,
    events,
    includeEvidence: options.includeEvidence,
  });

  return {
    ok: true,
    schemaVersion: 1,
    game: {
      id: game.id,
      ...(game.slug && { slug: game.slug }),
      ...(resolvedTitle && { title: resolvedTitle }),
      status: game.status,
      trackType: game.trackType,
      ...(game.startedAt && { startedAt: game.startedAt }),
      ...(game.endedAt && { endedAt: game.endedAt }),
      playerCount: analysis.summary.playerCount,
      roundCount: analysis.summary.roundCount,
    },
    analysis,
  };
}

async function loadGame(db: PostgameDB, idOrSlug: string): Promise<GameRow | null> {
  return (await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      status: schema.games.status,
      trackType: schema.games.trackType,
      startedAt: schema.games.startedAt,
      endedAt: schema.games.endedAt,
      episodeTitle: schema.gameEpisodePresentations.title,
    })
    .from(schema.games)
    .leftJoin(
      schema.gameEpisodePresentations,
      eq(schema.gameEpisodePresentations.gameId, schema.games.id),
    )
    .where(and(ordinaryGameFilter(), or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug))))
    .limit(1))[0] ?? null;
}

async function loadPlayers(db: PostgameDB, gameId: string): Promise<Array<Pick<PlayerRow, "id" | "persona">>> {
  return db
    .select({
      id: schema.gamePlayers.id,
      persona: schema.gamePlayers.persona,
    })
    .from(schema.gamePlayers)
    .where(eq(schema.gamePlayers.gameId, gameId));
}

async function loadTerminalResult(db: PostgameDB, gameId: string): Promise<ResultRow | null> {
  return (await db
    .select({
      winnerId: schema.gameResults.winnerId,
      roundsPlayed: schema.gameResults.roundsPlayed,
    })
    .from(schema.gameResults)
    .where(eq(schema.gameResults.gameId, gameId))
    .limit(1))[0] ?? null;
}

async function loadAgentGameCandidates(
  db: PostgameDB,
  input: ListAgentGamesInput & { limit: number },
): Promise<PlayerRow[]> {
  const visibleGameIds = input.visibleGameIds;
  if (visibleGameIds && visibleGameIds.length === 0) return [];
  const conditions = [
    eq(schema.games.gameKind, "influence"),
      eq(schema.games.status, "completed"),
    ...(visibleGameIds ? [inArray(schema.games.id, [...visibleGameIds])] : []),
  ];
  if (input.agentId) {
    conditions.push(or(
      eq(schema.gamePlayers.id, input.agentId),
      eq(schema.gamePlayers.agentProfileId, input.agentId),
    )!);
  } else if (input.agentName) {
    conditions.push(eq(schema.agentProfiles.name, input.agentName.trim()));
  }

  const rows = await db
    .select({
      id: schema.gamePlayers.id,
      gameId: schema.gamePlayers.gameId,
      userId: schema.gamePlayers.userId,
      agentProfileId: schema.gamePlayers.agentProfileId,
      persona: schema.gamePlayers.persona,
      agentProfileName: schema.agentProfiles.name,
      gameSlug: schema.games.slug,
    })
    .from(schema.gamePlayers)
    .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
    .leftJoin(schema.agentProfiles, eq(schema.gamePlayers.agentProfileId, schema.agentProfiles.id))
    .where(and(...conditions))
    .orderBy(desc(schema.games.endedAt), desc(schema.games.createdAt))
    .limit(input.limit);

  if (rows.length > 0 || !input.agentName || input.agentId) return rows;

  return db
    .select({
      id: schema.gamePlayers.id,
      gameId: schema.gamePlayers.gameId,
      userId: schema.gamePlayers.userId,
      agentProfileId: schema.gamePlayers.agentProfileId,
      persona: schema.gamePlayers.persona,
      agentProfileName: schema.agentProfiles.name,
      gameSlug: schema.games.slug,
    })
    .from(schema.gamePlayers)
    .innerJoin(schema.games, eq(schema.gamePlayers.gameId, schema.games.id))
    .leftJoin(schema.agentProfiles, eq(schema.gamePlayers.agentProfileId, schema.agentProfiles.id))
    .where(and(
      eq(schema.games.gameKind, "influence"),
      eq(schema.games.status, "completed"),
      ...(visibleGameIds ? [inArray(schema.games.id, [...visibleGameIds])] : []),
      sql`lower((${schema.gamePlayers.persona})::jsonb ->> 'name') = ${normalize(input.agentName)}`,
    ))
    .orderBy(desc(schema.games.endedAt), desc(schema.games.createdAt))
    .limit(input.limit);
}

function agentResolutionCandidates(rows: readonly PlayerRow[]): Array<{
  id: string;
  name: string;
  gameCount: number;
  latestGameId: string;
  latestSlug?: string;
}> {
  const candidates = new Map<string, {
    id: string;
    name: string;
    gameIds: Set<string>;
    latestGameId: string;
    latestSlug?: string;
  }>();
  for (const row of rows) {
    const persona = parsePersona(row.persona);
    const id = row.agentProfileId ?? row.id;
    const name = row.agentProfileName ?? persona.name ?? id;
    const current = candidates.get(id) ?? {
      id,
      name,
      gameIds: new Set<string>(),
      latestGameId: row.gameId,
      ...(row.gameSlug && { latestSlug: row.gameSlug }),
    };
    current.gameIds.add(row.gameId);
    candidates.set(id, current);
  }
  return Array.from(candidates.values()).map((candidate) => ({
    id: candidate.id,
    name: candidate.name,
    gameCount: candidate.gameIds.size,
    latestGameId: candidate.latestGameId,
    ...(candidate.latestSlug && { latestSlug: candidate.latestSlug }),
  }));
}

function playerNameMap(players: ReadonlyArray<Pick<PlayerRow, "id" | "persona">>): Map<string, string> {
  const names = new Map<string, string>();
  for (const player of players) {
    const persona = parsePersona(player.persona);
    names.set(player.id, persona.name ?? player.id);
  }
  return names;
}

function parsePersona(value: string): { name?: string } {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (isRecord(parsed) && typeof parsed.name === "string") return { name: parsed.name };
  } catch {
    // Fall through to unknown identity.
  }
  return {};
}

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(Math.floor(value), max));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
