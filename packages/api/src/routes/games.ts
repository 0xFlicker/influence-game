import {CURRENT_INFLUENCE_GAME_SCHEMA_VERSION} from "@influence/engine/influence-game-schema";
import {readHistoricalHouseResults} from "../services/house-result-association.js";
import { CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION } from "@influence/engine/influence-decision-speech";
import { houseFullBodyUrl, housePortraitUrl } from "@influence/engine/house-character-art";
import { audioReadySequence, isCompletedGameAudioSettled } from "../services/audio-frontier.js";
import { readGamePresentation, sliceCompletedGamePresentation } from "../services/game-presentation.js";
import { allianceSessionPresentation } from "@influence/engine/alliance-introductions";
import { CURRENT_EMPOWER_REVOTE_VERSION, resolveEmpowerRevoteVersion } from "@influence/engine/empower-revote-rules";
import { creationModelRouting, GameModelRoutingError, stripSeatModelOverrideFromConfig } from "../services/game-model-routing.js";
import { DEFAULT_CONVERSATION_POLICY } from "@influence/engine";
import { isSpectatorHuddleSpeech } from "@influence/engine";
import { HistoryPageUnavailable, parseHistoryCursor, readHouseParticipation, readHouseParticipationPage } from "../services/house-participation.js";
import { forecastRetrospectiveBudget } from "@influence/engine/retrospective-budget";
import { createGameResultsRoutes } from "./game-results.js";
import { indexFormalSpeech, isLabeledFormalSpeechRow } from "../services/formal-speech-presentation.js";
import { getPersistedGameEvents } from "../services/game-event-read-model.js";
import { getPersistedGameProjection } from "../services/game-projection-read-model.js";
import { enabledGameKinds } from "@influence/engine/game-availability";
import { createEpisodeRoutes } from "./episodes.js";
import { readEpisodePresentations } from "../services/episode-presentation.js";
import { readGamesMediaProductionFlags } from "../services/production-upgrade.js";
import { purgeGameMemoryIndex } from "../services/game-memory-index.js";
import {
  FrontierSeatBillingError,
  isValidAuthorizedFrontierCredits,
  MAX_AUTHORIZED_FRONTIER_CREDITS,
  parseCustomHostBilling,
  refundFrontierSeatOnLeaveInTransaction,
  refundFrontierSeatsOnGameCancelled,
} from "../services/frontier-seat-billing.js";
import { userHasAnyRole } from "../db/rbac.js";
import { registerWatchableGameBestEffort } from "../services/watch-tracking.js";
import {
  DEFAULT_VISUAL_IMAGE_MODEL,
  parseVisualFallbackImageModelId,
  parseVisualFallbackTrigger,
  parseVisualImageModelId,
  resolveVisualFallbackConfig,
  resolveVisualImageModelId,
} from "@influence/engine/visual-mode";
import { publicErrorInfo } from "../services/public-library-summaries.js";
import {
  applyDiaryHighlightPublicationToTranscriptRows,
  readLatestDiaryHighlightPublication,
} from "../services/diary-highlight-publications.js";
/**
 * Game REST API routes.
 *
 * Hono routes for the full game lifecycle:
 *   POST   /api/games           — create a new game
 *   GET    /api/games           — list games (with status filter)
 *   GET    /api/games/:id       — get game details
 *   POST   /api/games/:id/join  — join a game with an owned saved agent
 *   DELETE /api/games/:id/seats/:playerId — operator removal from a waiting cast
 *   POST   /api/games/:id/start — start a game (min players met)
 *   POST   /api/games/:id/stop  — stop / cancel a running game
 *   PATCH  /api/games/:id/hide — admin soft-delete (hide from public lists)
 *   PATCH  /api/games/:id/unhide — admin restore hidden game
 *   GET    /api/games/:id/alliances — public named-alliance facts
 *   GET    /api/games/:id/transcript — full transcript export
 *   GET    /api/games/:id/replay-watch-frames — trusted structured replay/catch-up frames
 */

import { createVisualRoutes } from "./visual.js";
import { Hono, type Context } from "hono";
import { eq, asc, or, and, ne, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import type { DrizzleDB } from "../db/index.js";
import { isTransientDatabaseWakeError, schema } from "../db/index.js";
import type { GameStatus } from "../db/schema.js";
import {
  requireAuth,
  requirePermission,
  requireRole,
  type AuthEnv,
} from "../middleware/auth.js";
import {
  DATABASE_STATE_HEADER,
  databaseWakingResponse,
  isUnauthenticatedCredentialRequiredRequest,
} from "../middleware/database-wake.js";
import {
  MUTABLE_PUBLIC_CACHE_CONTROL,
  PROJECTION_HEADER,
  REPLAY_PUBLIC_CACHE_CONTROL,
  respondWithPublicJson,
} from "../lib/public-projection-http.js";
import {
  abortGame,
  validateGameStartReadiness,
} from "../services/game-lifecycle.js";
import {
  requestGameStart,
} from "../services/game-ownership.js";
import {
  currentCaptureVersionFields,
  initialGameTranscriptStateValues,
} from "../services/transcript-capture.js";
import {
  getRedactedKernelHealth,
} from "../services/game-kernel-health.js";
import {
  buildGameWatchState,
  getGameWatchReplayFrames,
  sliceCompletedReplayWatchFrames,
} from "../services/game-watch-state.js";
import {
  buildCompletedGameAlliancesPlaybackProjection,
  evaluateCompletedGameAlliancesProjection,
  getPublicGameAlliances,
  type CompletedGameAlliancesPlaybackProjection,
} from "../services/public-alliance-read-model.js";
import {
  buildAndWriteCompletedGameViewProjection,
  buildAndWritePublicNonCompletedGameViewProjection,
  isCacheableIdlePublicNonCompletedGame,
  readCompletedGameEntryMetadataProjection,
  readCompletedGameViewProjection,
  readPublicGamesCatalogProjection,
  readPublicNonCompletedGameEntryProjection,
  readPublicNonCompletedGameViewProjection,
  readPublicHomepageScenesSnapshot,
  readPublicRecentlyFinishedSnapshot,
  refreshPublicProjectionsBestEffort,
  slicePublicGamesCatalogForInfluenceList,
  writeCompletedGameViewProjection,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import {
  buildCompactPostgameBrief,
  getPostgameAnalysis,
  getPostgameJuryBreakdown,
  getPostgamePlayerSummary,
  getPostgameTurningPoints,
  type PostgameReadStatus,
} from "../services/postgame-analysis.js";
import { getPostgameHighlights } from "../services/postgame-highlights.js";
import {
  tryRefreshGameWatchStateSummary,
} from "../services/game-watch-state-summary.js";
import { broadcastRaw } from "../services/ws-manager.js";
import { isChampionshipGame } from "../services/championship-launch.js";
import {
  admitOwnedSeatInTransaction,
  lockWaitingGameForRosterWrite,
  OwnedSeatProjectionError,
} from "../services/owned-seat-projection.js";
import { getPublicGameCompetitionReceipts } from "../services/season-read-model.js";
import { generateUniqueSlug } from "../lib/slug.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { modelLabelFromConfig } from "../lib/model-label.js";
import { gameOwnerClaimErrorBody } from "../lib/game-owner-claim-response.js";
import {
  getGameCompletionSettlementState,
} from "../services/game-completion-settlement.js";
import {
  LEGACY_FORMAT_MANIFEST,
  MAX_NEW_GAME_PLAYERS,
  MAX_NEW_GAME_ROUNDS,
  MIN_NEW_GAME_PLAYERS,
  MIN_NEW_GAME_ROUNDS,
  getHousePersonaDetails,
  getHousePortraitGender,
  pickHouseCast,
  HouseCastCapacityError,
  resolveFormatManifest,
  resolveProviderManifestFromGameConfig,
} from "@influence/engine";
import type { Personality } from "@influence/engine";

import { parseGameVisibility } from "@influence/engine/game-visibility";
import { isViewerGame, storedGameVisibility } from "../services/game-visibility.js";

// ---------------------------------------------------------------------------
// Factory — creates a Hono sub-app with injected DB
// ---------------------------------------------------------------------------

export async function buildInfluenceGameDetailProjection(
  readDb: DrizzleDB,
  game: typeof schema.games.$inferSelect,
) {
  const config = JSON.parse(game.config);
  const formatManifest = resolveFormatManifest(
    config.formatManifest ?? LEGACY_FORMAT_MANIFEST,
  );
  const resultPromise = readDb
    .select()
    .from(schema.gameResults)
    .where(eq(schema.gameResults.gameId, game.id));
  const [
    completionSettlementState,
    result,
    watchState,
    competition,
    episodeMap,
    castLocked,
    kernelHealth,
    mediaProductionByGameId,
  ] = await Promise.all([
    getGameCompletionSettlementState(readDb, game.id),
    resultPromise,
    buildGameWatchState(readDb, game, undefined, {
      terminalResult: resultPromise.then((rows) => rows[0] ? { winnerId: rows[0].winnerId, roundsPlayed: rows[0].roundsPlayed } : null),
    }),
    game.seasonId
      ? getPublicGameCompetitionReceipts(readDb, game.seasonId, game.id, game)
      : Promise.resolve(null),
    readEpisodePresentations(readDb, [game]),
    game.status === "waiting"
      ? (game.startedAt ? Promise.resolve(true) : isChampionshipGame(readDb, game.id))
      : Promise.resolve(false),
    getRedactedKernelHealth(readDb, game.id),
    readGamesMediaProductionFlags(readDb, [game]),
  ]);

  const episode = episodeMap.get(game.id);
  const mediaProduction = mediaProductionByGameId.get(game.id);
  const detail = {
    episode,
    ...(mediaProduction ? { mediaProduction } : {}),
    id: game.id,
    slug: game.slug,
    status: game.status,
    gameKernel: watchState.gameKernel,
    gameKernelSource: watchState.gameKernelSource,
    gameKernelDiagnostics: watchState.gameKernelDiagnostics,
    currentRound: watchState.currentRound,
    maxRounds: config.maxRounds ?? 10,
    currentPhase: watchState.currentPhase,
    playerCount: game.maxPlayers,
    players: watchState.players.map((player) => ({
      id: player.id,
      name: player.name,
      persona: player.persona,
      ...(player.personaKey && { personaKey: player.personaKey }),
      status: player.status,
      shielded: player.shielded,
      ...(player.pressureStatus && { pressureStatus: player.pressureStatus }),
      ...(player.exposeScore !== undefined && { exposeScore: player.exposeScore }),
      ...(player.avatarUrl && { avatarUrl: player.avatarUrl }),
      currentAgent: player.currentAgent,
      ...(player.modelPreference && { modelPreference: player.modelPreference }),
    })),
    modelLabel: modelLabelFromConfig(config),
    visibility: config.visibility ?? "public",
    audioMode: config.audioMode === true,
    visualMode: config.visualMode === true,
    visualFailurePolicy: config.visualFailurePolicy === "require_visuals" ? "require_visuals" : "best_effort",
    visualImageModel: resolveVisualImageModelId(config.visualImageModel),
    visualFallbackImageModel: resolveVisualFallbackConfig(config).model,
    visualFallbackTrigger: resolveVisualFallbackConfig(config).trigger,
    visualPaused: game.status === "suspended" && Boolean(config.visualPause),
    formatManifest,
    empowerRevoteVersion: resolveEmpowerRevoteVersion(config.empowerRevoteVersion),
    gameSchemaVersion: config.gameSchemaVersion ?? 1,
    seasonId: game.seasonId ?? undefined,
    trackType: game.trackType,
    hasCustomHost:
      game.trackType === "custom" &&
      Boolean(
        config &&
          typeof config === "object" &&
          !Array.isArray(config) &&
          parseCustomHostBilling(config as Record<string, unknown>),
      ),
    season: competition
      ? {
          id: competition.season.id,
          slug: competition.season.slug,
          name: competition.season.name,
        }
      : undefined,
    rated: Boolean(game.seasonId),
    ...(game.status === "waiting" && { castLocked }),
    competitionReceipts: competition?.receipts ?? [],
    winner: watchState.winner?.name,
    tokenUsage: result[0]?.tokenUsage ? JSON.parse(result[0].tokenUsage) : undefined,
    errorInfo: publicErrorInfo(game.status, config, completionSettlementState),
    kernelHealth,
    watchState,
    createdAt: game.createdAt,
    startedAt: game.startedAt ?? undefined,
    completedAt: game.endedAt ?? undefined,
  };
  const shouldCache = !episode || (episode.status !== "queued" && episode.status !== "generating");
  if (game.status === "in_progress" || game.status === "suspended") {
    await registerWatchableGameBestEffort(game.id, "influence");
  }
  return { payload: detail, shouldCache };
}

export interface GameRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

function isDeferredPublicGameGetRoute(method: string, path: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  if (path === "/api/games" || path === "/api/games/recently-finished" || path === "/api/homepage/scenes") return true;
  if (/^\/api\/games\/[^/]+$/.test(path)) return true;
  if (/^\/api\/games\/[^/]+\/(alliances|postgame\/(brief|jury|turning-points|highlights)|visual|transcript|presentation|replay-watch-frames|watch-intelligence)$/.test(path)) return true;
  if (/^\/api\/games\/[^/]+\/postgame\/players\/[^/]+\/summary$/.test(path)) return true;
  if (/^\/api\/games\/[^/]+\/visual\/artifacts\/[^/]+$/.test(path)) return true;
  return false;
}

export type CompletedPostgameAnalysisProjection =
  | {
      ok: true;
      game: Extract<Awaited<ReturnType<typeof getPostgameAnalysis>>, { ok: true }>["game"];
      standard: Extract<Awaited<ReturnType<typeof getPostgameAnalysis>>, { ok: true }>["analysis"];
      withEvidence: Extract<Awaited<ReturnType<typeof getPostgameAnalysis>>, { ok: true }>["analysis"];
    }
  | {
      ok: false;
      status: "unavailable";
      error: string;
    };

export async function buildCompletedPostgameAnalysisProjection(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
): Promise<{ payload: CompletedPostgameAnalysisProjection | null; shouldCache: boolean }> {
  const standard = await getPostgameAnalysis(db, gameId, { includeEvidence: false });
  if (!standard.ok) {
    if (standard.status === "unavailable") {
      return {
        payload: { ok: false, status: "unavailable", error: standard.error },
        shouldCache: true,
      };
    }
    return { payload: null, shouldCache: false };
  }
  const withEvidence = await getPostgameAnalysis(db, gameId, { includeEvidence: true });
  if (!withEvidence.ok) {
    return { payload: null, shouldCache: false };
  }
  return {
    payload: {
      ok: true,
      game: standard.game,
      standard: standard.analysis,
      withEvidence: withEvidence.analysis,
    },
    shouldCache: true,
  };
}

export function createGameRoutes(db: DrizzleDB, options: GameRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
  const storeOptions = options.store ? { store: options.store } : {};
  const readOptions = {
    ...(options.ensureDatabaseReady ? { ensureDatabaseReady: options.ensureDatabaseReady } : {}),
    ...(options.store ? { store: options.store } : {}),
  };
  app.route("/", createGameResultsRoutes(db, options));
  app.route("/", createEpisodeRoutes(db, options));

  // Influence endpoints must never interpret another game through its defaults.
  // Skip the eager DB lookup for static collection routes and S3-backed deferred
  // public GET routes (which enforce identical visibility and gameKind guards
  // against the projection on hit or against Postgres on miss).
  app.use("/api/games/*", async (c, next) => {
    if (
      isDeferredPublicGameGetRoute(c.req.method, c.req.path)
      || isUnauthenticatedCredentialRequiredRequest(c)
    ) {
      await next();
      return;
    }
    const id = decodeURIComponent(c.req.path.split("/")[3] ?? "");
    const [game] = id ? await db.select({ id: schema.games.id, config: schema.games.config, hiddenAt: schema.games.hiddenAt, gameKind: schema.games.gameKind }).from(schema.games).where(or(eq(schema.games.id, id), eq(schema.games.slug, id))) : [];
    if (game && game.gameKind !== "influence" && game.gameKind !== "werewolf") return c.json({ error: "Game not found" }, 404);
    if (game && (c.req.method === "GET" || /\/(join|fill|start)$/.test(c.req.path)) && !isViewerGame(game)) return c.json({ error: "Game not found" }, 404);
    if (game?.gameKind === "werewolf") return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(id)}` }, 409);
    await next();
  });

  // -------------------------------------------------------------------------
  // POST /api/games — create a new game
  // -------------------------------------------------------------------------

  app.post("/api/games", requireAuth(db), requirePermission("create_game"), async (c) => {
    if (!enabledGameKinds().includes("influence")) return c.json({ error: "Influence creation is unavailable." }, 403);
    const body = await parseJsonBody(c, "POST /api/games");
    if (!body) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (body.gameKind !== undefined && body.gameKind !== "influence") return c.json({ error: "Create Werewolf games through /api/werewolf" }, 400);

    if (body.modelTier !== undefined || body.modelCatalogId !== undefined) return c.json({ error: "Invalid model selection" }, 400);
    const {
      playerCount,
      personaPool,
      fillStrategy,
      maxRounds,
      visibility,
      formatManifest,
      audioMode = false,
      visualMode = false,
      visualFailurePolicy = "best_effort",
      visualImageModel,
      visualFallbackImageModel,
      visualFallbackTrigger,
    } = body;

    if (
      playerCount !== undefined
      && (
        !Number.isInteger(playerCount)
        || playerCount < MIN_NEW_GAME_PLAYERS
        || playerCount > MAX_NEW_GAME_PLAYERS
      )
    ) {
      return c.json({
        error: `playerCount must be an integer between ${MIN_NEW_GAME_PLAYERS} and ${MAX_NEW_GAME_PLAYERS}`,
      }, 400);
    }
    if (
      maxRounds !== undefined
      && maxRounds !== "auto"
      && (
        typeof maxRounds !== "number"
        || !Number.isInteger(maxRounds)
        || maxRounds < MIN_NEW_GAME_ROUNDS
        || maxRounds > MAX_NEW_GAME_ROUNDS
      )
    ) {
      return c.json({
        error: `maxRounds must be "auto" or an integer between ${MIN_NEW_GAME_ROUNDS} and ${MAX_NEW_GAME_ROUNDS}`,
      }, 400);
    }

    try { parseGameVisibility(visibility); } catch { return c.json({ error: "Game visibility must be public or unlisted" }, 400); }
    if (!["best_effort", "require_visuals"].includes(visualFailurePolicy)) return c.json({ error: "Invalid visualFailurePolicy" }, 400);
    if (typeof audioMode !== "boolean") return c.json({ error: "audioMode must be a boolean" }, 400);
    if (typeof visualMode !== "boolean") return c.json({ error: "visualMode must be a boolean" }, 400);
    let parsedVisualImageModel;
    try { parsedVisualImageModel = parseVisualImageModelId(visualImageModel); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "Invalid visualImageModel" }, 400); }
    let parsedVisualFallbackImageModel;
    let parsedVisualFallbackTrigger;
    try {
      parsedVisualFallbackImageModel = parseVisualFallbackImageModelId(
        visualFallbackImageModel,
        parsedVisualImageModel ?? DEFAULT_VISUAL_IMAGE_MODEL,
      );
      parsedVisualFallbackTrigger = parseVisualFallbackTrigger(visualFallbackTrigger);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "Invalid visual fallback configuration" }, 400);
    }
    const minPlayers = MIN_NEW_GAME_PLAYERS;
    const maxPlayers = playerCount ?? MAX_NEW_GAME_PLAYERS;

    // Build GameConfig (engine-compatible)
    const computedMaxRounds =
      maxRounds === "auto" || maxRounds === undefined
        ? Math.max(10, (maxPlayers - 4) + 3 + 2)
        : maxRounds;

    let modelRouting;
    try { modelRouting = await creationModelRouting(db, c.get("user")!.id, body); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : "Invalid model settings" }, error instanceof GameModelRoutingError ? error.status : 400); }
    const frozenProviderManifest = modelRouting.defaultManifest;

    let frozenFormatManifest;
    try {
      frozenFormatManifest = resolveFormatManifest(formatManifest);
    } catch (error) {
      return c.json({
        error: error instanceof Error ? error.message : "Invalid format manifest",
      }, 400);
    }

    const config = {
      conversationPolicy: { ...DEFAULT_CONVERSATION_POLICY },
      maxRounds: computedMaxRounds,
      minPlayers,
      maxPlayers,
      modelRouting,
      serviceTier: body.serviceTier ?? "flex",
      retrospectiveForecast: forecastRetrospectiveBudget("influence", maxPlayers, frozenProviderManifest),
      personaPool: personaPool ?? [],
      fillStrategy: fillStrategy ?? "balanced",
      visibility: parseGameVisibility(visibility),
      slotType: "all_ai",
      audioMode,
      visualMode,
      visualFailurePolicy,
      ...(parsedVisualImageModel ? { visualImageModel: parsedVisualImageModel } : {}),
      ...(parsedVisualFallbackImageModel ? { visualFallbackImageModel: parsedVisualFallbackImageModel } : {}),
      ...(parsedVisualFallbackTrigger ? { visualFallbackTrigger: parsedVisualFallbackTrigger } : {}),
      formatManifest: frozenFormatManifest,
      empowerRevoteVersion: CURRENT_EMPOWER_REVOTE_VERSION,
      decisionContractVersion: CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION,
      gameSchemaVersion: CURRENT_INFLUENCE_GAME_SCHEMA_VERSION,
    };

    const gameId = randomUUID();

    const slug = await generateUniqueSlug(async (s) => {
      const existing = await db.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.slug, s));
      return existing.length > 0;
    });

    const user = c.get("user");
    await db.transaction(async (tx) => {
      await tx.insert(schema.games)
        .values({
          id: gameId,
          slug,
          config: JSON.stringify(config),
          status: "waiting",
          ...currentCaptureVersionFields(),
          minPlayers,
          maxPlayers,
          createdById: user?.id ?? null,
        });
      await tx.insert(schema.gameTranscriptStates).values(
        initialGameTranscriptStateValues(gameId),
      );
    });
    await tryRefreshGameWatchStateSummary(db, gameId, "game_created");
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_changed",
      gameId,
      gameSlug: slug,
    });

    return c.json({ id: gameId, slug }, 201);
  });

  // -------------------------------------------------------------------------
  // GET /api/games — list games (with optional status filter)
  // -------------------------------------------------------------------------

  // A bounded, spoiler-free homepage selection, ordered by completion rather than creation.
  app.get("/api/games/recently-finished", async (c) => {
    try {
      const result = await readPublicRecentlyFinishedSnapshot(db, readOptions);
      return respondWithPublicJson(c, result.data.games, {
        source: result.source,
        dbState: result.dbState,
        cacheablePublic: result.cacheablePublic,
        cacheControl: MUTABLE_PUBLIC_CACHE_CONTROL,
      });
    } catch (error) {
      c.header("Cache-Control", "private, no-store");
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // Environment-specific homepage broadcast scenes derived from ready House Cuts (0 DB queries on S3 hit).
  // Require ETag revalidation on every request so hidden games disappear immediately without stale intermediary cache.
  app.get("/api/homepage/scenes", async (c) => {
    try {
      const result = await readPublicHomepageScenesSnapshot(db, readOptions);
      return respondWithPublicJson(c, result.data, {
        source: result.source,
        dbState: result.dbState,
        cacheablePublic: result.cacheablePublic,
        cacheControl: "public, no-cache, must-revalidate",
      });
    } catch (error) {
      c.header("Cache-Control", "private, no-store");
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  const listPublicGames = async (c: Context<AuthEnv>, preview: boolean) => {
    if (!enabledGameKinds().includes("influence")) {
      c.header("Cache-Control", preview ? MUTABLE_PUBLIC_CACHE_CONTROL : "private, no-store");
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return c.json([]);
    }
    const statusParam = c.req.query("status");
    const rawLimit = preview ? c.req.query("limit") ?? "6" : undefined;
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (rawLimit !== undefined && (!/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit! < 1 || limit! > 20)) {
      c.header("Cache-Control", "private, no-store");
      return c.json({ error: "limit must be an integer from 1 to 20" }, 400);
    }

    const statuses = statusParam ? statusParam.split(",").map((s) => s.trim()) as GameStatus[] : undefined;
    try {
      const catalog = await readPublicGamesCatalogProjection(db, readOptions);
      const summaries = slicePublicGamesCatalogForInfluenceList(catalog.data, { statuses, limit });
      if (preview) {
        return respondWithPublicJson(c, summaries, {
          source: catalog.source,
          dbState: catalog.dbState,
          cacheablePublic: catalog.cacheablePublic,
          cacheControl: MUTABLE_PUBLIC_CACHE_CONTROL,
        });
      }
      c.header("Cache-Control", "private, no-store");
      c.header(PROJECTION_HEADER, catalog.source);
      c.header(DATABASE_STATE_HEADER, catalog.dbState);
      return c.json(summaries);
    } catch (error) {
      c.header("Cache-Control", "private, no-store");
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  };
  // A separate route preserves the old list endpoint's ignored query params.
  app.get("/api/public-games/preview", (c) => listPublicGames(c, true));
  app.get("/api/games", (c) => listPublicGames(c, false));

  // -------------------------------------------------------------------------
  // GET /api/games/:id — get game details
  // -------------------------------------------------------------------------

  app.get("/api/games/:id", async (c) => {
    const idOrSlug = c.req.param("id");
    c.header("Cache-Control", "private, no-store");

    try {
      const cached =
        (await readCompletedGameViewProjection<Record<string, unknown>>(
          idOrSlug,
          "detail",
          storeOptions,
        ))
        ?? (await readPublicNonCompletedGameViewProjection<Record<string, unknown>>(
          idOrSlug,
          "detail",
          storeOptions,
        ));
      if (cached) {
        if (cached.gameKind === "werewolf") {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
        }
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json(cached.payload);
      }

      const cachedEntry =
        (await readCompletedGameEntryMetadataProjection(idOrSlug, storeOptions))
        ?? (await readPublicNonCompletedGameEntryProjection(idOrSlug, storeOptions));
      if (cachedEntry?.gameKind === "werewolf") {
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
      }

      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);

      // Support lookup by UUID or human-readable slug
      const game = (await db
        .select()
        .from(schema.games)
        .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug))))[0];

      if (!game || !isViewerGame(game)) {
        return c.json({ error: "Game not found" }, 404);
      }
      if (game.gameKind === "werewolf") {
        return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
      }

      const detail = game.status === "completed"
        ? await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            "detail",
            (readDb) => buildInfluenceGameDetailProjection(readDb, game),
            storeOptions,
          )
        : isCacheableIdlePublicNonCompletedGame(game)
          ? await buildAndWritePublicNonCompletedGameViewProjection(
              db,
              game,
              "detail",
              (readDb, freshGame) => buildInfluenceGameDetailProjection(readDb, freshGame),
              storeOptions,
            )
          : (await buildInfluenceGameDetailProjection(db, game)).payload;

      return c.json(detail);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/games/:id/join — join a game with an owned saved agent
  // -------------------------------------------------------------------------

  app.post("/api/games/:id/join", requireAuth(db), async (c) => {
    const gameId = c.req.param("id");

    const game = (await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, gameId)))[0];

    if (!game) {
      return c.json({ error: "Game not found" }, 404);
    }

    const currentPlayers = await db
      .select()
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId));

    const body = await parseJsonBody(c, "POST /api/games/:id/join");
    if (!body) {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const { agentProfileId, acceptedMaxFrontierCredits, useDefaultModel } = body;
    if (typeof agentProfileId !== "string" || !agentProfileId.trim()) {
      return c.json({ error: "agentProfileId is required" }, 400);
    }
    let validatedMaxFrontierCredits: number | undefined;
    if (acceptedMaxFrontierCredits !== undefined) {
      if (!isValidAuthorizedFrontierCredits(acceptedMaxFrontierCredits)) {
        return c.json(
          {
            error: `acceptedMaxFrontierCredits must be an integer between 0 and ${MAX_AUTHORIZED_FRONTIER_CREDITS}`,
          },
          400,
        );
      }
      validatedMaxFrontierCredits = acceptedMaxFrontierCredits;
    }
    let validatedUseDefaultModel: boolean | undefined;
    if (useDefaultModel !== undefined) {
      if (typeof useDefaultModel !== "boolean") {
        return c.json({ error: "useDefaultModel must be a boolean" }, 400);
      }
      validatedUseDefaultModel = useDefaultModel;
    }

    const joinUser = c.get("user");

    const existingSeat = currentPlayers.find((player) => (
      player.userId === joinUser.id && player.agentProfileId === agentProfileId
    ));
    if (existingSeat) return c.json({ playerId: existingSeat.id }, 200);

    if (game.status !== "waiting") {
      return c.json({ error: "Game is not accepting players" }, 400);
    }

    const profile = (await db
      .select()
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, agentProfileId)))[0];

    if (!profile) {
      return c.json({ error: "Agent profile not found" }, 404);
    }

    if (profile.userId !== joinUser?.id) {
      return c.json({ error: "Agent profile does not belong to you" }, 403);
    }

    if (currentPlayers.length >= game.maxPlayers) {
      return c.json({ error: "Game is full" }, 400);
    }

    // -----------------------------------------------------------------------
    // Reject if name collides with an existing player in this game
    // -----------------------------------------------------------------------
    const normalizedJoinName = profile.name.trim().toLowerCase();
    const nameCollision = currentPlayers.some((p) => {
      const persona = JSON.parse(p.persona) as { name: string };
      return persona.name.trim().toLowerCase() === normalizedJoinName;
    });
    if (nameCollision) {
      return c.json({ error: "A player with that name already exists in this game" }, 409);
    }

    const playerId = randomUUID();

    let admitted;
    try {
      admitted = await db.transaction(async (tx) => {
        return admitOwnedSeatInTransaction(tx, {
          gameId,
          userId: joinUser!.id,
          agentProfileId: profile.id,
          playerId,
          overrides: { temperature: 0.9 },
          ...(validatedMaxFrontierCredits !== undefined
            ? { acceptedMaxFrontierCredits: validatedMaxFrontierCredits }
            : {}),
          ...(validatedUseDefaultModel !== undefined
            ? { useDefaultModel: validatedUseDefaultModel }
            : {}),
        });
      });
    } catch (error) {
      if (error instanceof FrontierSeatBillingError) {
        return c.json(
          {
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
            ...(error.details ?? {}),
          },
          error.status,
        );
      }
      if (error instanceof OwnedSeatProjectionError) {
        if (error.reason === "owner_seat_limit") {
          return c.json({ error: error.message, code: error.reason }, 403);
        }
        if (error.reason === "full_body_required" || error.reason === "portrait_crop_required") {
          return c.json({ error: error.message, code: error.reason }, 409);
        }
        return c.json({ error: error.message }, error.code === "rated_roster_invalid" ? 409 : 400);
      }
      throw error;
    }
    if (!admitted.replayed) {
      await tryRefreshGameWatchStateSummary(db, gameId, "player_joined");
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId,
        gameSlug: admitted.game.slug,
        seasonId: admitted.game.seasonId,
      });
    }

    return c.json({ playerId: admitted.seat.id }, admitted.replayed ? 200 : 201);
  });

  app.delete("/api/games/:id/seats/:playerId", requireAuth(db), async (c) => {
    const gameId = c.req.param("id");
    const playerId = c.req.param("playerId");
    const userId = c.get("user")!.id;
    try {
      const outcome = await db.transaction(async (tx) => {
        const game = await lockWaitingGameForRosterWrite(tx, gameId);
        if (game.gameKind !== "influence" || !isViewerGame(game)) return "game_not_found";
        if (await isChampionshipGame(tx, game.id)) return "cast_locked";
        const [seat] = await tx
          .select({
            id: schema.gamePlayers.id,
            userId: schema.gamePlayers.userId,
          })
          .from(schema.gamePlayers)
          .where(and(eq(schema.gamePlayers.gameId, game.id), eq(schema.gamePlayers.id, playerId)));
        if (!seat) return "seat_not_found";
        const isOperator = await userHasAnyRole(tx, userId, ["admin", "sysop", "producer"]);
        if (seat.userId !== userId && !isOperator) {
          return "forbidden";
        }
        await tx.delete(schema.gamePlayers)
          .where(and(eq(schema.gamePlayers.gameId, game.id), eq(schema.gamePlayers.id, playerId)));
        const cleanedConfig = stripSeatModelOverrideFromConfig(game.config, seat.id);
        if (cleanedConfig !== null) {
          await tx
            .update(schema.games)
            .set({ config: cleanedConfig })
            .where(eq(schema.games.id, game.id));
        }
        await refundFrontierSeatOnLeaveInTransaction(tx, {
          gameId: game.id,
          seatId: seat.id,
          reason: seat.userId === userId ? "left_waiting_lobby" : "removed_from_waiting_lobby",
        });
        return "removed";
      });
      if (outcome === "game_not_found") return c.json({ error: "Game not found" }, 404);
      if (outcome === "seat_not_found") return c.json({ error: "Cast member not found" }, 404);
      if (outcome === "forbidden") return c.json({ error: "You can only remove your own agent." }, 403);
      if (outcome === "cast_locked") return c.json({ error: "The championship cast is locked." }, 409);
    } catch (error) {
      if (error instanceof OwnedSeatProjectionError) {
        return c.json({ error: error.message }, error.reason === "game_not_found" ? 404 : 409);
      }
      throw error;
    }
    await tryRefreshGameWatchStateSummary(db, gameId, "player_removed");
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId });
    return c.json({ removed: true });
  });

  // -------------------------------------------------------------------------
  // POST /api/games/:id/fill — fill remaining slots with AI players
  // -------------------------------------------------------------------------

  app.post("/api/games/:id/fill", requireAuth(db), requirePermission("fill_game"), async (c) => {
    const gameId = c.req.param("id");

    const game = (await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, gameId)))[0];

    if (!game) {
      return c.json({ error: "Game not found" }, 404);
    }

    if (game.status !== "waiting") {
      return c.json({ error: "Game is not in waiting status" }, 400);
    }

    const existingPlayers = await db
      .select()
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId));

    const slotsToFill = game.maxPlayers - existingPlayers.length;
    if (slotsToFill <= 0) {
      return c.json({ error: "Game is already full" }, 400);
    }

    const config = JSON.parse(game.config);
    const resolvedModelSelection = resolveProviderManifestFromGameConfig(config)[0]!;


    // Create final House players synchronously from deterministic archetypes.
    const addedPlayers: Array<{ id: string; name: string; archetype: string }> = [];
    let totalPlayers = existingPlayers.length;

    try {
      await db.transaction(async (tx) => {
        const lockedGame = await lockWaitingGameForRosterWrite(tx, gameId);
        const currentPlayers = await tx
          .select()
          .from(schema.gamePlayers)
          .where(eq(schema.gamePlayers.gameId, gameId));
        const actualSlots = lockedGame.maxPlayers - currentPlayers.length;
        const currentPersonas = currentPlayers.map((player) => (
          JSON.parse(player.persona) as {
            name: string;
            personaKey?: Personality;
            personality?: Personality;
          }
        ));
        const existingNames = currentPersonas.map((persona) => persona.name);
        const existingArchetypes = currentPersonas.map((persona) => {
          return persona.personaKey ?? persona.personality ?? "strategic";
        });
        const cast = pickHouseCast(actualSlots, { excludeNames: existingNames, excludeArchetypes: existingArchetypes });

        const rowsToInsert: Array<typeof schema.gamePlayers.$inferInsert> = [];
        for (let i = 0; i < actualSlots; i++) {
          const { name, personality: archetype } = cast[i]!;
          const defaults = getHousePersonaDetails(archetype);

          const playerId = randomUUID();
          const persona = {
            name,
            gender: getHousePortraitGender(name, archetype),
            avatarUrl: housePortraitUrl(name, archetype),
            fullBodyReferenceUrl: houseFullBodyUrl(name, archetype),
            personality: archetype,
            strategyHints: defaults.strategyHints,
            personaKey: archetype,
            personalityBlurb: defaults.personalityBlurb,
          };

          const agentCfg = {
            ...(!config.modelRouting && { model: resolvedModelSelection.modelId }),
            temperature: 0.9,
          };

          rowsToInsert.push({
            id: playerId,
            gameId,
            userId: null,
            persona: JSON.stringify(persona),
            agentConfig: JSON.stringify(agentCfg),
          });

          addedPlayers.push({ id: playerId, name, archetype });
        }
        if (rowsToInsert.length > 0) {
          await tx.insert(schema.gamePlayers).values(rowsToInsert);
        }
        totalPlayers = currentPlayers.length + addedPlayers.length;
      });
    } catch (error) {
      if (error instanceof HouseCastCapacityError) return c.json({ error: error.message }, 409);
      if (error instanceof OwnedSeatProjectionError) {
        return c.json({ error: error.message }, 409);
      }
      throw error;
    }

    if (addedPlayers.length === 0) {
      return c.json({ error: "Game is already full" }, 400);
    }

    await tryRefreshGameWatchStateSummary(db, gameId, "players_filled");
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_changed",
      gameId,
      gameSlug: game.slug,
      seasonId: game.seasonId,
    });

    return c.json({
      filled: addedPlayers.length,
      totalPlayers,
      maxPlayers: game.maxPlayers,
      players: addedPlayers,
    });
  });

  // -------------------------------------------------------------------------
  // POST /api/games/:id/start — start a game (min players met)
  // -------------------------------------------------------------------------

  app.post("/api/games/:id/start", requireAuth(db), requirePermission("start_game"), requireRole("gamer", "admin", "sysop"), async (c) => {
    const gameId = c.req.param("id");

    const game = (await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, gameId)))[0];

    if (!game) {
      return c.json({ error: "Game not found" }, 404);
    }

    if (game.status !== "waiting") {
      return c.json({ error: "Game can only be started from waiting status" }, 400);
    }

    const currentPlayers = await db
      .select()
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId));

    if (currentPlayers.length < game.minPlayers) {
      return c.json(
        {
          error: `Not enough players. Need at least ${game.minPlayers}, have ${currentPlayers.length}`,
        },
        400,
      );
    }

    const readiness = await validateGameStartReadiness(db, gameId);
    if (readiness.error) {
      return c.json({
        error: readiness.error,
        ...(readiness.code && { code: readiness.code }),
        ...(readiness.retryable !== undefined && { retryable: readiness.retryable }),
      }, readiness.code === "deployment_admission_closed"
        || readiness.code === "provider_admission_closed"
        ? 409
        : readiness.code === "deployment_admission_unavailable"
          || readiness.code === "provider_admission_unavailable"
          ? 503
          : 500);
    }

    const requested = await requestGameStart(db, gameId);
    if (!requested.ok) return c.json(gameOwnerClaimErrorBody(requested), requested.statusCode);
    await tryRefreshGameWatchStateSummary(db, gameId, "game_start_requested");
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_changed",
      gameId,
      gameSlug: game.slug,
      seasonId: game.seasonId,
    });
    await registerWatchableGameBestEffort(gameId, "influence");

    return c.json({ status: "in_progress", players: currentPlayers.length });
  });

  // -------------------------------------------------------------------------
  // POST /api/games/:id/stop — stop / cancel a running game
  // -------------------------------------------------------------------------

  app.post("/api/games/:id/stop", requireAuth(db), requirePermission("stop_game"), async (c) => {
    const gameId = c.req.param("id");
    const cancellation = await db.transaction(async (tx) => {
      // Capture uses this same game-row mutex before sealing completion. The
      // winner of the race is therefore unambiguous: cancel first, or seal
      // first and reject cancellation forever.
      const game = (await tx.select({ status: schema.games.status })
        .from(schema.games)
        .where(eq(schema.games.id, gameId))
        .for("update"))[0];
      if (!game) return { outcome: "not_found" as const };
      if (game.status !== "in_progress" && game.status !== "waiting" && game.status !== "suspended") {
        return { outcome: "invalid_state" as const, status: game.status };
      }

      const sealed = (await tx.select({ state: schema.gameCompletionSettlements.state })
        .from(schema.gameCompletionSettlements)
        .where(eq(schema.gameCompletionSettlements.gameId, gameId))
        .limit(1))[0];
      if (sealed) return { outcome: "sealed" as const, state: sealed.state };

      const persisted = await getPersistedGameEvents(tx, gameId);
      if (persisted.status === "invalid") return { outcome: "invalid_history" as const };
      const projection = getPersistedGameProjection(persisted);
      if (projection.status === "failed") return { outcome: "invalid_history" as const };
      if (projection.summary?.retrospective.outcome) {
        await tx.update(schema.gameRunOwners).set({ status: "revoked", revokedAt: new Date().toISOString(), kernelHealth: "suspended", failureReason: "retrospective_paused" })
          .where(and(eq(schema.gameRunOwners.gameId, gameId), eq(schema.gameRunOwners.status, "active")));
        await tx.update(schema.games).set({ status: "suspended" }).where(eq(schema.games.id, gameId));
        return { outcome: "paused" as const };
      }

      const wasSuspended = game.status === "suspended";
      const reasonCode = wasSuspended ? "admin_void" : "admin_stop";
      const endedAt = new Date().toISOString();
      await tx.update(schema.gameRunOwners)
        .set({
          status: "revoked",
          revokedAt: endedAt,
          kernelHealth: "suspended",
          failureReason: reasonCode,
        })
        .where(and(
          eq(schema.gameRunOwners.gameId, gameId),
          eq(schema.gameRunOwners.status, "active"),
        ));
      await tx.update(schema.games)
        .set({ status: "cancelled", endedAt })
        .where(eq(schema.games.id, gameId));
      await refundFrontierSeatsOnGameCancelled(tx, { gameId, reason: reasonCode });
      await purgeGameMemoryIndex(tx, gameId);
      return { outcome: "cancelled" as const, wasSuspended, reasonCode };
    });

    if (cancellation.outcome === "not_found") {
      return c.json({ error: "Game not found" }, 404);
    }
    if (cancellation.outcome === "invalid_state") {
      return c.json({ error: "Game is not running, waiting, or suspended" }, 400);
    }
    if (cancellation.outcome === "sealed") {
      return c.json({
        error: "A sealed completion cannot be stopped or voided.",
        code: "completion_settlement_sealed",
      }, 409);
    }
    if (cancellation.outcome === "invalid_history") return c.json({ error: "Canonical history needs repair before changing execution." }, 409);
    if (cancellation.outcome === "paused") {
      abortGame(gameId);
      await tryRefreshGameWatchStateSummary(db, gameId, "retrospective_paused");
      await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId });
      broadcastRaw(gameId, { type: "game_status", gameId, status: "suspended", terminal: false, reasonCode: "retrospective_paused", message: "Retrospective paused. The competitive result is unchanged." });
      return c.json({ status: "suspended", reasonCode: "retrospective_paused" });
    }

    const { wasSuspended, reasonCode } = cancellation;

    abortGame(gameId);
    await tryRefreshGameWatchStateSummary(db, gameId, "game_cancelled");
    await refreshPublicProjectionsBestEffort(db, { kind: "game_changed", gameId });

    broadcastRaw(gameId, {
      type: "game_status",
      gameId,
      status: "cancelled",
      terminal: true,
      reasonCode,
      message: wasSuspended ? "Game voided by an administrator." : "Game cancelled.",
    });

    return c.json({ status: "cancelled" });
  });

  // -------------------------------------------------------------------------
  // PATCH /api/games/:id/hide — admin soft-delete a game
  // -------------------------------------------------------------------------

  app.patch("/api/games/:id/hide", requireAuth(db), requirePermission("hide_game"), async (c) => {
    const gameId = c.req.param("id");

    const game = (await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, gameId)))[0];

    if (!game) {
      return c.json({ error: "Game not found" }, 404);
    }

    if (game.hiddenAt) {
      return c.json({ error: "Game is already hidden" }, 400);
    }

    const hiddenAt = new Date().toISOString();
    await db.update(schema.games)
      .set({ hiddenAt })
      .where(eq(schema.games.id, gameId));
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_hidden",
      gameId,
      gameSlug: game.slug,
      seasonId: game.seasonId,
    });
    const { syncUsersShellStateForGameBestEffort } = await import("../services/shell-state-sync.js");
    await syncUsersShellStateForGameBestEffort(db, gameId, {
      nextActions: true,
      ownerLearning: true,
      productionTasks: true,
    });

    return c.json({ id: gameId, hiddenAt });
  });

  // -------------------------------------------------------------------------
  // PATCH /api/games/:id/unhide — admin restore a hidden game
  // -------------------------------------------------------------------------

  app.patch("/api/games/:id/unhide", requireAuth(db), requirePermission("hide_game"), async (c) => {
    const gameId = c.req.param("id");

    const game = (await db
      .select()
      .from(schema.games)
      .where(eq(schema.games.id, gameId)))[0];

    if (!game) {
      return c.json({ error: "Game not found" }, 404);
    }

    if (!game.hiddenAt) {
      return c.json({ error: "Game is not hidden" }, 400);
    }

    await db.update(schema.games)
      .set({ hiddenAt: null })
      .where(eq(schema.games.id, gameId));
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_changed",
      gameId,
      gameSlug: game.slug,
      seasonId: game.seasonId,
    });
    const { syncUsersShellStateForGameBestEffort } = await import("../services/shell-state-sync.js");
    await syncUsersShellStateForGameBestEffort(db, gameId, {
      nextActions: true,
      ownerLearning: true,
      productionTasks: true,
    });

    return c.json({ id: gameId, hiddenAt: null });
  });

  // -------------------------------------------------------------------------
  // GET /api/player/games — authenticated player's game history
  // -------------------------------------------------------------------------

  app.get("/api/player/games", requireAuth(db), async (c) => {
    const user = c.get("user");

    return c.json(await readHouseParticipation(db, user.id));
  });

  app.get("/api/player/games-page", requireAuth(db), async (c) => {
    const rawLimit = c.req.query("limit") ?? "20";
    const limit = Number(rawLimit);
    const rawCursor = c.req.query("cursor");
    const cursor = rawCursor === undefined ? null : parseHistoryCursor(rawCursor);
    const gameKind = c.req.query("game") ?? "all";
    if ((gameKind !== "all" && gameKind !== "influence" && gameKind !== "werewolf") || !/^\d+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 || (rawCursor !== undefined && !cursor) || (cursor && cursor.gameKind !== gameKind)) return c.json({ error: "Invalid history page" }, 400);
    c.header("Cache-Control", "private, no-store");
    try { return c.json(await readHouseParticipationPage(db, c.get("user").id, limit, cursor, gameKind)); }
    catch (error) {
      if (error instanceof HistoryPageUnavailable) return c.json({ error: "Game history is temporarily unavailable." }, 503);
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/games/:id/alliances — public named-alliance facts
  // -------------------------------------------------------------------------

  app.get("/api/games/:id/alliances", async (c) => {
    const idOrSlug = c.req.param("id");
    const raw = c.req.query("throughEventSequence"), rawTranscript = c.req.query("throughTranscriptSequence");
    for (const value of [raw, rawTranscript]) if (value !== undefined && (value.trim() === "" || !Number.isSafeInteger(Number(value)) || Number(value) < 0)) return c.json({error:"Invalid replay cutoff"},400);
    const cutoff = raw === undefined ? undefined : { throughEventSequence: Number(raw), throughTranscriptSequence: Number(rawTranscript ?? 0) };
    c.header("Cache-Control", "private, no-store");
    try {
      const cachedPlayback = await readCompletedGameViewProjection<CompletedGameAlliancesPlaybackProjection>(
        idOrSlug,
        "alliances-playback",
        storeOptions,
      );
      if (cachedPlayback) {
        if (cachedPlayback.gameKind === "werewolf") {
          return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
        }
        if (cachedPlayback.payload?.unfilteredResult) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json(evaluateCompletedGameAlliancesProjection(cachedPlayback.payload, cutoff));
        }
      }
      if (!cutoff) {
        const cached = await readCompletedGameViewProjection<Awaited<ReturnType<typeof getPublicGameAlliances>>>(
          idOrSlug,
          "alliances",
          storeOptions,
        );
        if (cached) {
          if (cached.gameKind === "werewolf") {
            return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
          }
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json(cached.payload);
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const [game] = await db
        .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
        .from(schema.games)
        .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)));
      if (!game || !isViewerGame(game)) return c.json({ error: "Game not found" }, 404);
      if (game.gameKind === "werewolf") return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);

      if (game.status === "completed") {
        const built = await buildAndWriteCompletedGameViewProjection(
          db,
          game,
          "alliances-playback",
          async (readDb) => buildCompletedGameAlliancesPlaybackProjection(readDb, game.id),
          storeOptions,
        );
        if (built) {
          if (!cutoff) {
            await writeCompletedGameViewProjection(db, game, "alliances", built.unfilteredResult, storeOptions);
          }
          return c.json(evaluateCompletedGameAlliancesProjection(built, cutoff));
        }
      }

      const result = await getPublicGameAlliances(db, idOrSlug, cutoff);

      if (!result.ok) {
        return c.json({ error: result.error }, 404);
      }

      return c.json(result);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  const loadOrProjectPostgameAnalysis = async (
    c: Context<AuthEnv>,
    idOrSlug: string,
  ): Promise<
    | { kind: "response"; response: Response }
    | { kind: "cached"; data: CompletedPostgameAnalysisProjection }
    | { kind: "live" }
  > => {
    const cached = await readCompletedGameViewProjection<CompletedPostgameAnalysisProjection>(
      idOrSlug,
      "postgame-analysis",
      storeOptions,
    );
    if (cached) {
      if (cached.gameKind === "werewolf") {
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return {
          kind: "response",
          response: c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409),
        };
      }
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return { kind: "cached", data: cached.payload };
    }
    const cachedEntry = await readCompletedGameEntryMetadataProjection(idOrSlug, storeOptions);
    if (cachedEntry?.gameKind === "werewolf") {
      c.header(PROJECTION_HEADER, "hit");
      c.header(DATABASE_STATE_HEADER, "bypassed");
      return {
        kind: "response",
        response: c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409),
      };
    }
    const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
    c.header(PROJECTION_HEADER, "miss");
    c.header(DATABASE_STATE_HEADER, dbState);
    const [game] = await db
      .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
      .from(schema.games)
      .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))
      .limit(1);
    if (!game || !isViewerGame(game)) {
      return { kind: "response", response: c.json({ error: "Game not found" }, 404) };
    }
    if (game.gameKind === "werewolf") {
      return {
        kind: "response",
        response: c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409),
      };
    }
    if (game.status === "completed") {
      const built = await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "postgame-analysis",
        (readDb) => buildCompletedPostgameAnalysisProjection(readDb, game.id),
        storeOptions,
      );
      if (built) return { kind: "cached", data: built };
    }
    return { kind: "live" };
  };

  // -------------------------------------------------------------------------
  // GET /api/games/:id/postgame/brief — compact postgame analysis
  // -------------------------------------------------------------------------

  app.get("/api/games/:id/postgame/brief", async (c) => {
    const idOrSlug = c.req.param("id");
    const detailLevelValue = c.req.query("detailLevel");
    const detailLevel = parsePostgameDetailLevel(detailLevelValue);
    if (detailLevelValue !== undefined && detailLevel === undefined) {
      return invalidPostgameDetailLevelResponse(c);
    }
    const includeEvidence = c.req.query("includeEvidence") === "true";
    try {
      const loaded = await loadOrProjectPostgameAnalysis(c, idOrSlug);
      if (loaded.kind === "response") return loaded.response;
      if (loaded.kind === "cached") {
        if (!loaded.data.ok) return postgameErrorResponse(c, loaded.data);
        const analysis = includeEvidence ? loaded.data.withEvidence : loaded.data.standard;
        return c.json({
          schemaVersion: 1,
          ok: true,
          game: loaded.data.game,
          postgame: buildCompactPostgameBrief(analysis, detailLevel ?? "standard"),
        });
      }
      const result = await getPostgameAnalysis(db, idOrSlug, {
        detailLevel,
        includeEvidence,
      });

      if (!result.ok) return postgameErrorResponse(c, result);

      return c.json({
        schemaVersion: 1,
        ok: true,
        game: result.game,
        postgame: buildCompactPostgameBrief(result.analysis, detailLevel ?? "standard"),
      });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/games/:id/postgame/jury — purpose-built jury breakdown
  // -------------------------------------------------------------------------

  app.get("/api/games/:id/postgame/jury", async (c) => {
    const unsupportedDetailLevel = unsupportedPostgameDetailLevelResponse(c);
    if (unsupportedDetailLevel) return unsupportedDetailLevel;
    const idOrSlug = c.req.param("id");
    const includeEvidence = c.req.query("includeEvidence") === "true";
    try {
      const loaded = await loadOrProjectPostgameAnalysis(c, idOrSlug);
      if (loaded.kind === "response") return loaded.response;
      if (loaded.kind === "cached") {
        if (!loaded.data.ok) return postgameErrorResponse(c, loaded.data);
        const analysis = includeEvidence ? loaded.data.withEvidence : loaded.data.standard;
        return c.json({
          ok: true,
          schemaVersion: 1,
          game: loaded.data.game,
          jury: analysis.jury,
        });
      }
      const result = await getPostgameJuryBreakdown(db, idOrSlug, { includeEvidence });
      if (!result.ok) return postgameErrorResponse(c, result);
      return c.json(result);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/games/:id/postgame/players/:player/summary — one-player arc
  // -------------------------------------------------------------------------

  app.get("/api/games/:id/postgame/players/:player/summary", async (c) => {
    const unsupportedDetailLevel = unsupportedPostgameDetailLevelResponse(c);
    if (unsupportedDetailLevel) return unsupportedDetailLevel;
    const idOrSlug = c.req.param("id");
    const playerQuery = c.req.param("player");
    const includeEvidence = c.req.query("includeEvidence") === "true";
    try {
      const loaded = await loadOrProjectPostgameAnalysis(c, idOrSlug);
      if (loaded.kind === "response") return loaded.response;
      if (loaded.kind === "cached") {
        if (!loaded.data.ok) return postgameErrorResponse(c, loaded.data);
        const analysis = includeEvidence ? loaded.data.withEvidence : loaded.data.standard;
        const normalized = playerQuery.trim().toLowerCase();
        const player = analysis.playerSummaries.find(
          (entry) => entry.player.id === playerQuery || entry.player.name.trim().toLowerCase() === normalized,
        );
        if (!player) {
          return postgameErrorResponse(c, {
            status: "player_not_found",
            error: `Player not found in postgame analysis: ${playerQuery}`,
          });
        }
        return c.json({
          ok: true,
          schemaVersion: 1,
          game: loaded.data.game,
          player,
        });
      }
      const result = await getPostgamePlayerSummary(db, idOrSlug, playerQuery, { includeEvidence });
      if (!result.ok) return postgameErrorResponse(c, result);
      return c.json(result);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/games/:id/postgame/turning-points — deterministic turning points
  // -------------------------------------------------------------------------

  app.get("/api/games/:id/postgame/turning-points", async (c) => {
    const unsupportedDetailLevel = unsupportedPostgameDetailLevelResponse(c);
    if (unsupportedDetailLevel) return unsupportedDetailLevel;
    const idOrSlug = c.req.param("id");
    const includeEvidence = c.req.query("includeEvidence") === "true";
    try {
      const loaded = await loadOrProjectPostgameAnalysis(c, idOrSlug);
      if (loaded.kind === "response") return loaded.response;
      if (loaded.kind === "cached") {
        if (!loaded.data.ok) return postgameErrorResponse(c, loaded.data);
        const analysis = includeEvidence ? loaded.data.withEvidence : loaded.data.standard;
        return c.json({
          ok: true,
          schemaVersion: 1,
          game: loaded.data.game,
          turningPoints: analysis.turningPoints,
          diagnostics: analysis.diagnostics,
        });
      }
      const result = await getPostgameTurningPoints(db, idOrSlug, { includeEvidence });
      if (!result.ok) return postgameErrorResponse(c, result);
      return c.json(result);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/games/:id/postgame/highlights — public House Highlights artifact
  // -------------------------------------------------------------------------

  app.get("/api/games/:id/postgame/highlights", async (c) => {
    const unsupportedDetailLevel = unsupportedPostgameDetailLevelResponse(c);
    if (unsupportedDetailLevel) return unsupportedDetailLevel;
    const idOrSlug = c.req.param("id");
    try {
      const cached = await readCompletedGameViewProjection<Awaited<ReturnType<typeof getPostgameHighlights>>>(
        idOrSlug,
        "highlights",
        storeOptions,
      );
      if (cached) {
        if (cached.gameKind === "werewolf") {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
        }
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        if (!cached.payload.ok) return postgameErrorResponse(c, cached.payload);
        return c.json(cached.payload);
      }

      const cachedEntry = await readCompletedGameEntryMetadataProjection(idOrSlug, storeOptions);
      if (cachedEntry?.gameKind === "werewolf") {
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const [game] = await db
        .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
        .from(schema.games)
        .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)));
      if (!game || !isViewerGame(game)) return c.json({ error: "Game not found" }, 404);
      if (game.gameKind === "werewolf") return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);

      const result = await getPostgameHighlights(db, idOrSlug);
      if (game.status === "completed" && (result.ok || result.status === "unavailable")) {
        await writeCompletedGameViewProjection(db, game, "highlights", result, storeOptions);
      }
      if (!result.ok) return postgameErrorResponse(c, result);
      return c.json(result);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/games/:id/transcript — full transcript export
  // -------------------------------------------------------------------------

  app.get("/api/games/:id/transcript", async (c) => {
    const rawLimit = c.req.query("limit"), rawOffset = c.req.query("offset");
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
      || !Number.isSafeInteger(offset) || offset < 0 || rawOffset !== undefined && limit === undefined) {
      return c.json({error: "Use limit 1–256 and a nonnegative offset for transcript pages"}, 400);
    }
    const idOrSlug = c.req.param("id");
    const isFullUnpaged = limit === undefined && offset === 0;

    try {
      if (isFullUnpaged) {
        const cached = await readCompletedGameViewProjection<unknown[]>(
          idOrSlug,
          "transcript",
          storeOptions,
        );
        if (cached) {
          if (cached.gameKind === "werewolf") {
            return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
          }
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json(cached.payload);
        }
      }

      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);

      const game = (await db
        .select()
        .from(schema.games)
        .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug))))[0];

      if (!game || !isViewerGame(game)) {
        return c.json({ error: "Game not found" }, 404);
      }
      if (game.gameKind === "werewolf") {
        return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
      }

      if (game.status !== "completed" && game.status !== "cancelled") {
        return c.json({ error: "Transcript is only available after replay is public" }, 403);
      }

      const entries = await readPublicInfluenceTranscriptEntries(db, game, { limit, offset });

      if (
        isFullUnpaged
        && game.status === "completed"
        && (await isCompletedGameAudioSettled(db, game))
      ) {
        await writeCompletedGameViewProjection(db, game, "transcript", entries, storeOptions);
      }

      return c.json(entries);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/games/:id/replay-watch-frames — trusted replay or live catch-up frames
  // -------------------------------------------------------------------------

  app.get("/api/games/:id/presentation", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const afterSequence = Number(c.req.query("afterSequence") ?? 0);
    if (![afterSequence].every(value => Number.isSafeInteger(value) && value >= 0)) return c.json({ error: "Invalid presentation cursor" }, 400);
    const compact = c.req.query("compact") === "1";
    const formatPresentation = <T extends NonNullable<Awaited<ReturnType<typeof readGamePresentation>>>>(payload: T): T => {
      if (!compact || payload.frames.length === 0 || payload.watchState.players.length === 0) return payload;
      const staticPlayerIds = new Set(payload.watchState.players.map((player) => player.id));
      return {
        ...payload,
        frames: payload.frames.map((frame) => ({
          ...frame,
          players: frame.players.map((player) => {
            if (!staticPlayerIds.has(player.id)) return player;
            return {
              id: player.id,
              name: player.name,
              status: player.status,
              shielded: player.shielded,
              ...(player.pressureStatus !== undefined && { pressureStatus: player.pressureStatus }),
              ...(player.exposeScore !== undefined && { exposeScore: player.exposeScore }),
            } as typeof player;
          }),
        })),
      };
    };
    const idOrSlug = c.req.param("id");
    try {
      const cached = await readCompletedGameViewProjection<Awaited<ReturnType<typeof readGamePresentation>>>(
        idOrSlug,
        "presentation",
        storeOptions,
      );
      if (cached) {
        if (cached.gameKind === "werewolf") {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
        }
        if (cached.payload === null) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          return c.json({ error: "Game presentation not found" }, 404);
        }
        const sliced = sliceCompletedGamePresentation(cached.payload, afterSequence);
        if (sliced !== null) {
          c.header(PROJECTION_HEADER, "hit");
          c.header(DATABASE_STATE_HEADER, "bypassed");
          c.header("Cache-Control", REPLAY_PUBLIC_CACHE_CONTROL);
          return c.json(formatPresentation(sliced));
        }
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const [game] = await db
        .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
        .from(schema.games)
        .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)));
      if (!game || !isViewerGame(game)) return c.json({ error: "Game presentation not found" }, 404);
      if (game.gameKind === "werewolf") return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);

      let settledCacheable = false;
      const isPublicCompletedGame =
        game.status === "completed"
        && !game.hiddenAt
        && storedGameVisibility(game.config) === "public";
      let result: Awaited<ReturnType<typeof readGamePresentation>>;
      if (isPublicCompletedGame) {
        const fullPresentation = await buildAndWriteCompletedGameViewProjection(
          db,
          game,
          "presentation",
          async (readDb) => {
            const [freshGame] = await readDb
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
            if (!freshGame || !isViewerGame(freshGame)) {
              settledCacheable = false;
              return { payload: null, shouldCache: false };
            }
            const freshIsPublicCompleted =
              freshGame.status === "completed"
              && !freshGame.hiddenAt
              && storedGameVisibility(freshGame.config) === "public";
            const built = await readGamePresentation(readDb, idOrSlug, 0);
            const audioSettled = freshIsPublicCompleted
              ? await isCompletedGameAudioSettled(readDb, freshGame)
              : false;
            const shouldCache =
              freshIsPublicCompleted && audioSettled && (built === null || built.finished);
            settledCacheable =
              freshIsPublicCompleted && Boolean(built && built.finished) && audioSettled;
            return { payload: built, shouldCache };
          },
          storeOptions,
        );
        if (!fullPresentation) {
          result = null;
        } else {
          const sliced = sliceCompletedGamePresentation(fullPresentation, afterSequence);
          result = sliced ?? (afterSequence === 0 ? fullPresentation : await readGamePresentation(db, idOrSlug, afterSequence));
        }
      } else {
        result = await readGamePresentation(db, idOrSlug, afterSequence);
      }
      if (!result) return c.json({ error: "Game presentation not found" }, 404);
      if (settledCacheable) c.header("Cache-Control", REPLAY_PUBLIC_CACHE_CONTROL);
      return c.json(formatPresentation(result));
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  app.get("/api/games/:id/replay-watch-frames", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const idOrSlug = c.req.param("id");
    const rawLimit = c.req.query("limit");
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)) return c.json({error: "limit must be an integer from 1 to 256"}, 400);
    const afterSequenceParam = c.req.query("afterSequence");
    const presentationOnlyParam = c.req.query("presentationOnly");
    const compact = c.req.query("compact") === "1";
    const formatReplayWatchFrames = <T extends NonNullable<Awaited<ReturnType<typeof getGameWatchReplayFrames>>>>(frames: T): T => {
      if (!compact || frames.length <= 1 || frames[0]!.players.length === 0) return frames;
      const staticPlayerIds = new Set(frames[0]!.players.map((player) => player.id));
      return frames.map((frame, index) => {
        if (index === 0) return frame;
        return {
          ...frame,
          players: frame.players.map((player) => {
            if (!staticPlayerIds.has(player.id)) return player;
            return {
              id: player.id,
              name: player.name,
              status: player.status,
              shielded: player.shielded,
              ...(player.pressureStatus !== undefined && { pressureStatus: player.pressureStatus }),
              ...(player.exposeScore !== undefined && { exposeScore: player.exposeScore }),
            } as typeof player;
          }),
        };
      }) as T;
    };
    const afterSequence = afterSequenceParam === undefined
      ? 0
      : Number(afterSequenceParam);
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      return c.json({ error: "afterSequence must be a non-negative integer" }, 400);
    }
    if (
      presentationOnlyParam !== undefined
      && presentationOnlyParam !== "true"
      && presentationOnlyParam !== "false"
    ) {
      return c.json({ error: "presentationOnly must be true or false" }, 400);
    }

    const presentationOnly = presentationOnlyParam === "true";
    const viewName = presentationOnly ? "replay-frames-presentation" : "replay-frames-full";

    try {
      const cached = await readCompletedGameViewProjection<NonNullable<Awaited<ReturnType<typeof getGameWatchReplayFrames>>>>(
        idOrSlug,
        viewName,
        storeOptions,
      );
      if (cached) {
        c.header(PROJECTION_HEADER, "hit");
        c.header(DATABASE_STATE_HEADER, "bypassed");
        if (cached.gameKind === "werewolf") {
          return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);
        }
        c.header("Cache-Control", REPLAY_PUBLIC_CACHE_CONTROL);
        const sliced = sliceCompletedReplayWatchFrames(cached.payload, { afterSequence, limit });
        return c.json(formatReplayWatchFrames(sliced));
      }
      const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      const [game] = await db
        .select({ id: schema.games.id, slug: schema.games.slug, gameKind: schema.games.gameKind, status: schema.games.status, hiddenAt: schema.games.hiddenAt, config: schema.games.config })
        .from(schema.games)
        .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)));
      if (!game || !isViewerGame(game)) return c.json({ error: "Game not found" }, 404);
      if (game.gameKind === "werewolf") return c.json({ error: "Use the Werewolf game endpoint", href: `/api/werewolf/${encodeURIComponent(idOrSlug)}` }, 409);

      let settledCacheable = false;
      const isPublicCompletedGame =
        game.status === "completed"
        && !game.hiddenAt
        && storedGameVisibility(game.config) === "public";
      let frames: Awaited<ReturnType<typeof getGameWatchReplayFrames>>;
      if (isPublicCompletedGame) {
        const fullFrames = await buildAndWriteCompletedGameViewProjection(
          db,
          game,
          viewName,
          async (readDb) => {
            const [freshGame] = await readDb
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
            if (!freshGame || !isViewerGame(freshGame)) {
              settledCacheable = false;
              return { payload: null, shouldCache: false };
            }
            const freshIsPublicCompleted =
              freshGame.status === "completed"
              && !freshGame.hiddenAt
              && storedGameVisibility(freshGame.config) === "public";
            const built = await getGameWatchReplayFrames(readDb, idOrSlug, {
              afterSequence: 0,
              presentationOnly,
            });
            if (!built) {
              settledCacheable = false;
              return { payload: null, shouldCache: false };
            }
            const audioSettled = freshIsPublicCompleted
              ? await isCompletedGameAudioSettled(readDb, freshGame)
              : false;
            const shouldCache = freshIsPublicCompleted && audioSettled;
            settledCacheable = shouldCache;
            return { payload: built, shouldCache };
          },
          storeOptions,
        );
        frames = fullFrames
          ? sliceCompletedReplayWatchFrames(fullFrames, { afterSequence, limit })
          : null;
      } else {
        frames = await getGameWatchReplayFrames(db, idOrSlug, {
          afterSequence,
          presentationOnly,
          limit,
        });
      }
      if (!frames) return c.json({ error: "Game not found" }, 404);
      if (settledCacheable) c.header("Cache-Control", REPLAY_PUBLIC_CACHE_CONTROL);
      return c.json(formatReplayWatchFrames(frames));
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  app.route("/", createVisualRoutes(db, options));
  return app;
}

async function readPublicInfluenceTranscriptEntries(
  readDb: DrizzleDB,
  game: Pick<typeof schema.games.$inferSelect, "id" | "config">,
  pagination: { limit?: number; offset?: number } = {},
) {
  const gameId = game.id;
  const { limit, offset = 0 } = pagination;
  const [players, audioReady, latestDiaryPublication] = await Promise.all([
    readDb
      .select()
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, gameId)),
    audioReadySequence(readDb, gameId, game.config),
    readLatestDiaryHighlightPublication(readDb, gameId),
  ]);

  const playerNameMap = new Map<string, string>();
  for (const p of players) {
    const persona = JSON.parse(p.persona);
    const name = persona.name as string | undefined;
    if (name) {
      playerNameMap.set(p.id, name);
      playerNameMap.set(name, name);
    }
  }

  const query = readDb
    .select()
    .from(schema.transcripts)
    .where(and(
      eq(schema.transcripts.gameId, gameId),
      audioReady === null ? undefined : sql`${schema.transcripts.firstDurableEventSequence} <= ${audioReady}`,
      // Filter before pagination so private/legacy huddle rows cannot end a page early.
      or(ne(schema.transcripts.scope, "huddle"), and(
        eq(schema.transcripts.dialogueKind, "huddle_speech"),
        sql`${schema.transcripts.text} ~ '[^[:space:]]'`,
        sql`length(${schema.transcripts.safeContext}->>'sessionId') > 0`,
        sql`(${schema.transcripts.safeContext}->'sessionAudiencePlayerIds') @> jsonb_build_array(${schema.transcripts.speakerPlayerId})`,
      )),
    ))
    .orderBy(asc(schema.transcripts.timestamp), asc(schema.transcripts.id));
  const rawRows = await (limit === undefined || latestDiaryPublication ? query : query.limit(limit).offset(offset));
  const overlaidRows = latestDiaryPublication
    ? applyDiaryHighlightPublicationToTranscriptRows(rawRows, latestDiaryPublication, playerNameMap)
    : rawRows;
  const rows = limit !== undefined && latestDiaryPublication
    ? overlaidRows.slice(offset, offset + limit)
    : overlaidRows;

  const parseJsonOrNull = (value: string | null): Record<string, unknown> | null => {
    if (!value) return null;
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  const needsHistory = rows.some(row => row.safeContext?.sessionId && !row.safeContext.allianceName || isLabeledFormalSpeechRow(row));
  const [historicalResults, history] = await Promise.all([
    readHistoricalHouseResults(readDb, gameId, rows.filter(row => !row.safeContext?.houseResult)),
    needsHistory ? getPersistedGameEvents(readDb, gameId) : Promise.resolve(null),
  ]);
  const acceptedEvents = history?.status === "complete" ? history.events.map(event => event.envelope) : [];
  const formalSpeech = indexFormalSpeech(acceptedEvents);
  return rows.filter(row => row.scope !== "huddle" || isSpectatorHuddleSpeech({ ...row, dialogueContext: row.safeContext })).map((row) => {
    const roomMetadata = parseJsonOrNull(row.roomMetadata);
    return {
      id: row.id,
      entrySequence: row.entrySequence ?? undefined,
      dialogueKind: row.dialogueKind,
      allianceIntroduction: row.safeContext?.allianceIntroduction,
      ...(row.safeContext?.diaryHighlight && { diaryHighlight: row.safeContext.diaryHighlight }),
      allianceSession: allianceSessionPresentation(row.safeContext, acceptedEvents, row.firstDurableEventSequence ?? undefined),
      firstDurableEventSequence: row.firstDurableEventSequence,
      speakerPlayerId: row.safeContext?.anonymous ? null : row.speakerPlayerId,
      anonymous: row.safeContext?.anonymous === true,
      presentationPurpose: row.safeContext?.presentationPurpose,
      acceptedBallot: row.safeContext?.acceptedBallot,
      houseResult: row.safeContext?.houseResult ?? historicalResults.get(row.id),
      decisionSpeech: row.safeContext?.decisionSpeech,
      formalSpeech: formalSpeech(row),
      visualScene: row.safeContext?.visualScene,
      gameId: row.gameId,
      round: row.round,
      phase: row.phase,
      fromPlayerId: row.safeContext?.anonymous ? null : row.fromPlayerId,
      fromPlayerName: !row.safeContext?.anonymous && row.fromPlayerId ? (playerNameMap.get(row.fromPlayerId) ?? null) : null,
      scope: row.scope,
      toPlayerIds: row.toPlayerIds ? JSON.parse(row.toPlayerIds) : null,
      ...(row.roomId != null && { roomId: row.roomId }),
      ...(roomMetadata && { roomMetadata }),
      text: row.text,
      thinking: row.thinking,
      timestamp: row.timestamp,
    };
  });
}

/** Shared builder for completed public Influence transcript projections (live miss & backfill). */
export async function buildCompletedInfluenceTranscriptProjection(
  readDb: DrizzleDB,
  game: Pick<typeof schema.games.$inferSelect, "id" | "gameKind" | "status" | "config">,
): Promise<{ payload: Awaited<ReturnType<typeof readPublicInfluenceTranscriptEntries>>; shouldCache: boolean }> {
  const entries = await readPublicInfluenceTranscriptEntries(readDb, game);
  const shouldCache = game.status === "completed" && (await isCompletedGameAudioSettled(readDb, game));
  return { payload: entries, shouldCache };
}

function parsePostgameDetailLevel(value: string | undefined): "brief" | "standard" | "full" | undefined {
  return value === "brief" || value === "standard" || value === "full"
    ? value
    : undefined;
}

function invalidPostgameDetailLevelResponse(c: Context<AuthEnv>) {
  return c.json({
    error: "detailLevel must be one of: brief, standard, full.",
    status: "invalid_detail_level",
  }, 400);
}

function unsupportedPostgameDetailLevelResponse(c: Context<AuthEnv>) {
  return c.req.query("detailLevel") === undefined
    ? null
    : c.json({
        error: "detailLevel is only supported by the postgame brief endpoint.",
        status: "unsupported_detail_level",
      }, 400);
}

function postgameErrorResponse(
  c: Context<AuthEnv>,
  result: { status: PostgameReadStatus; error: string },
) {
  if (
    result.status === "not_found" ||
    result.status === "player_not_found" ||
    result.status === "agent_not_found"
  ) {
    return c.json({ error: result.error, status: result.status }, 404);
  }
  return c.json({ error: result.error, status: result.status }, 409);
}
