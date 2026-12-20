/**
 * Zero-wake S3-backed read fast paths for strictly public MCP tools.
 *
 * Every function in this module is purely read-only against the configured
 * `PublicProjectionStore` (`public-read-projections/v1/`). It NEVER imports or
 * touches PostgreSQL and NEVER wakes a paused 0-ACU Aurora Serverless v2 cluster.
 *
 * Strict parity & fail-closed contract:
 *   - Only public, caller-independent reads whose S3 projection already carries
 *     exact canonical field and ordering parity are eligible here:
 *       1. `list_games` (`collection: "public"` or omitted) and resource
 *          `influence-game://deployed/games` -> `games/catalog.json`
 *       2. `list_seasons` -> `seasons/index.json`
 *       3. `read_season_standings` -> `seasons/by-slug/<slug>.json` (+ `seasons/index.json` for ID lookup)
 *       4. `read_season_game_receipts` -> `games/completed-views/<slug>/season-receipts.json`
 *          (+ `seasons/by-slug/<slug>.json` & `seasons/receipt-totals/<slug>.json` for non-finalized seasons)
 *       5. `read_player_profile` -> `players/by-id/<publicId>.json` (+ handle pointer & season freshness)
 *       6. `read_game_results` -> `games/completed-views/<slug>/results.json`
 *       7. `read_game_cuts` -> `games/completed-views/<slug>/cuts-*.json`
 *       8. `read_game_retrospective` (default page: no cursor, default limit 10) ->
 *          `games/completed-views/<slug>/retrospective.json`
 *       9. `watch_game_replay` (featured mode via `games/catalog.json`; completed public
 *          game mode via `games/catalog.json` + `games/completed/<slug>.json` + `cuts-*`)
 *      10. Producer-only (`auth.authProfile === "producer"`) completed public Influence
 *          postgame reads (`read_game_brief`, `read_jury_breakdown`,
 *          `read_player_game_summary`, `read_game_turning_points`) ->
 *          `games/completed-views/<slug>/postgame-analysis.json` (+ `detail.json` for brief).
 *          Subject callers (`authProfile === "subject"`) ALWAYS fall through to PostgreSQL
 *          so `resolveMatchAccessContext` (creator / participating seat owner) is enforced.
 *
 *   - Everything else — `list_games` with `collection: "mine" | "producer"`,
 *     `read_game`, `read_game_thinking`, `read_game_audio`, unlisted/hidden/live/waiting
 *     games, subject-scoped match reads, owned-agent/queue/learning/moderation/producer
 *     management tools, and ANY projection miss or stale snapshot — returns `null` /
 *     `{ hit: false }` so the server transparently invokes `ensureDatabaseReady()` and
 *     falls back to the canonical PostgreSQL path.
 */

import { toGameMcpFormatSurface } from "@influence/engine";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { HouseCutsResponse } from "@influence/engine/house-cuts/publication";
import type { GameMcpAuthContext } from "./auth.js";
import type {
  ProductionGameMcpPlayerGameSummaryOptions,
  ProductionGameMcpPostgameOptions,
} from "./read-model.js";
import type { CompletedPostgameAnalysisProjection } from "../routes/games.js";
import type { CompletedSeasonReceiptsProjection } from "../routes/seasons.js";
import {
  HouseInspectionError,
  normalizeGameTitle,
  type ListHouseGamesInput,
} from "../services/house-game-access.js";
import { formatHouseInspectionResults } from "../services/house-game-inspection.js";
import type { readHouseGameResults } from "../services/house-game-results.js";
import type {
  RetrospectiveReadInput,
  readHouseGameRetrospective,
} from "../services/house-game-retrospective.js";
import { buildCompactPostgameBrief } from "../services/postgame-analysis.js";
import type { PublicPlayerProfileEnvelope } from "../services/public-player-profile.js";
import {
  activePublicProjectionStore,
  isSeasonBundleExpiredByAdmissionBoundary,
  isValidProjectionSlug,
  readCompletedGameEntryMetadataProjection,
  readCompletedGameViewProjection,
  slicePublicGamesCatalogForHouseList,
  tryReadPublicGamesCatalogProjectionZeroDb,
  tryReadPublicPlayerProfileProjectionZeroDb,
  tryReadPublicSeasonBundleFromStore,
  tryReadPublicSeasonsIndexFromStore,
  tryReadSeasonReceiptTotalsFromStore,
  type CompletedGameViewName,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import type {
  PublicGameCompetitionReceipt,
  PublicSeasonDashboard,
  PublicSeasonIdentity,
} from "../services/season-read-model.js";

export interface ZeroWakeMcpReadOptions {
  store?: PublicProjectionStore;
  now?: () => Date;
}

export interface WatchGameReplayArgs {
  gameIdOrSlug?: string;
  audience?: string;
  cutId?: string;
  sequence?: number;
  cursor?: number;
  step?: number;
  cue?: string;
  thinking?: boolean;
}

export interface WatchGameReplayResolvedGame {
  id: string;
  slug: string;
  title: string;
  gameKind: "influence" | "werewolf";
  status: string;
  visibility: string;
}

export interface WatchGameReplayRecentGame {
  slug: string;
  title: string;
  gameKind: "influence" | "werewolf";
  status: string;
}

export interface WatchGameReplayToolResponse {
  structuredContent: unknown;
  content: Array<{ type: "text"; text: string }>;
}

function resolveStore(options: ZeroWakeMcpReadOptions): PublicProjectionStore {
  return options.store ?? activePublicProjectionStore();
}

function resolveNowMs(options: ZeroWakeMcpReadOptions): number {
  return (options.now?.() ?? new Date()).getTime();
}

/**
 * PostgreSQL lookups for season and game identifiers use exact case-sensitive
 * equality without trimming. Decline S3 fast paths when a raw identifier has
 * leading/trailing whitespace so warm hits and cold misses behave identically.
 */
function isExactIdentifier(value: string): boolean {
  return value.length > 0 && value.trim() === value;
}

async function readExactCompletedGameView<T>(
  store: PublicProjectionStore,
  gameIdOrSlug: string,
  view: CompletedGameViewName,
) {
  if (!isExactIdentifier(gameIdOrSlug)) return null;
  const cached = await readCompletedGameViewProjection<T>(gameIdOrSlug, view, { store });
  if (!cached) return null;
  if (cached.slug !== gameIdOrSlug && cached.gameId !== gameIdOrSlug) return null;
  return cached;
}

async function readExactCompletedGameEntryMetadata(
  store: PublicProjectionStore,
  gameIdOrSlug: string,
) {
  if (!isExactIdentifier(gameIdOrSlug)) return null;
  const entry = await readCompletedGameEntryMetadataProjection(gameIdOrSlug, { store });
  if (!entry) return null;
  if (entry.slug !== gameIdOrSlug && entry.id !== gameIdOrSlug) return null;
  return entry;
}

export async function tryZeroWakeListPublicGames(
  input: ListHouseGamesInput,
  options: ZeroWakeMcpReadOptions = {},
): Promise<NonNullable<ReturnType<typeof slicePublicGamesCatalogForHouseList>> | null> {
  const collection = input.collection ?? "public";
  if (collection !== "public") return null;

  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  const trimmedSeasonId = input.seasonId !== undefined ? input.seasonId.trim() : null;
  const [catalog, seasonsIndex] = await Promise.all([
    tryReadPublicGamesCatalogProjectionZeroDb({
      store,
      now: options.now,
    }),
    trimmedSeasonId && trimmedSeasonId.length > 0
      ? tryReadPublicSeasonsIndexFromStore({ store })
      : Promise.resolve(null),
  ]);
  if (!catalog) return null;

  let resolvedSeasonId: string | null = null;
  if (trimmedSeasonId && trimmedSeasonId.length > 0) {
    const matched = seasonsIndex?.seasons.find(
      (season) => season.id === trimmedSeasonId || season.slug === trimmedSeasonId,
    );
    if (!matched) return null;
    resolvedSeasonId = matched.id;
  }

  return slicePublicGamesCatalogForHouseList(catalog, input, {
    resolvedSeasonId,
    trimmedSeasonId,
  });
}

export async function tryZeroWakeListSeasons(
  options: ZeroWakeMcpReadOptions = {},
): Promise<{ schemaVersion: 1; seasons: PublicSeasonIdentity[] } | null> {
  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  const index = await tryReadPublicSeasonsIndexFromStore({ store });
  if (!index) return null;

  return { schemaVersion: 1, seasons: index.seasons };
}

export async function tryZeroWakeReadSeasonStandings(
  seasonIdOrSlug: string,
  options: ZeroWakeMcpReadOptions = {},
): Promise<PublicSeasonDashboard | null> {
  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  if (!isExactIdentifier(seasonIdOrSlug)) return null;
  const param = seasonIdOrSlug;

  const nowMs = resolveNowMs(options);
  const extractMatchingDashboard = (
    bundle: Awaited<ReturnType<typeof tryReadPublicSeasonBundleFromStore>>,
  ): PublicSeasonDashboard | null => {
    if (!bundle || isSeasonBundleExpiredByAdmissionBoundary(bundle, nowMs) || !bundle.dashboard) {
      return null;
    }
    if (bundle.dashboard.season.slug !== param && bundle.dashboard.season.id !== param) {
      return null;
    }
    const { enrollment: _enrollment, ...dashboard } = bundle.dashboard;
    return dashboard;
  };

  if (isValidProjectionSlug(param)) {
    const direct = await tryReadPublicSeasonBundleFromStore(param, { store });
    const dashboard = extractMatchingDashboard(direct);
    if (dashboard) return dashboard;
  }

  const index = await tryReadPublicSeasonsIndexFromStore({ store });
  const matched = index?.seasons.find(
    (season) => season.id === param || season.slug === param,
  );
  if (matched && matched.slug !== param && isValidProjectionSlug(matched.slug)) {
    const bySlug = await tryReadPublicSeasonBundleFromStore(matched.slug, { store });
    const dashboard = extractMatchingDashboard(bySlug);
    if (dashboard) return dashboard;
  }

  return null;
}

export async function tryZeroWakeReadSeasonGameReceipts(
  seasonIdOrSlug: string,
  gameIdOrSlug: string,
  options: ZeroWakeMcpReadOptions = {},
): Promise<{
  schemaVersion: 2;
  season: PublicSeasonIdentity;
  receipts: PublicGameCompetitionReceipt[];
} | null> {
  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  if (!isExactIdentifier(seasonIdOrSlug) || !isExactIdentifier(gameIdOrSlug)) return null;
  const seasonParam = seasonIdOrSlug;
  const gameParam = gameIdOrSlug;

  const cached = await readExactCompletedGameView<CompletedSeasonReceiptsProjection>(
    store,
    gameParam,
    "season-receipts",
  );
  if (!cached) return null;

  if (cached.payload === null) {
    throw new Error("Season or game not found");
  }
  const matchesSeason =
    cached.payload.seasonId === seasonParam || cached.payload.seasonSlug === seasonParam;
  if (!matchesSeason) {
    throw new Error("Season or game not found");
  }

  if (cached.payload.data.season.finalizedAt) {
    return { schemaVersion: 2, ...cached.payload.data };
  }

  if (isValidProjectionSlug(cached.payload.seasonSlug)) {
    const [bundle, receiptTotals] = await Promise.all([
      tryReadPublicSeasonBundleFromStore(cached.payload.seasonSlug, { store }),
      tryReadSeasonReceiptTotalsFromStore(cached.payload.seasonSlug, { store }),
    ]);
    const nowMs = resolveNowMs(options);
    if (
      bundle
      && !isSeasonBundleExpiredByAdmissionBoundary(bundle, nowMs)
      && bundle.dashboard?.season.id === cached.payload.seasonId
      && receiptTotals?.seasonId === cached.payload.seasonId
    ) {
      const refreshedReceipts = cached.payload.data.receipts.map((receipt) => ({
        ...receipt,
        seasonTotalPoints: receiptTotals.totalsByAgent[receipt.agentId] ?? 0,
      }));
      return {
        schemaVersion: 2,
        season: bundle.dashboard.season,
        receipts: refreshedReceipts,
      };
    }
  }

  return null;
}

export async function tryZeroWakeReadPlayerProfile(
  identifier: string,
  options: ZeroWakeMcpReadOptions = {},
): Promise<PublicPlayerProfileEnvelope | null> {
  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  const result = await tryReadPublicPlayerProfileProjectionZeroDb(identifier, "all", { store });
  if (result.status === "hit" || result.status === "invalid_identifier") {
    return result.envelope;
  }
  return null;
}

export async function tryZeroWakeReadGameResults(
  gameIdOrSlug: string,
  options: ZeroWakeMcpReadOptions = {},
): Promise<ReturnType<typeof formatHouseInspectionResults> | null> {
  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  const cached = await readExactCompletedGameView<Awaited<ReturnType<typeof readHouseGameResults>>>(
    store,
    gameIdOrSlug,
    "results",
  );
  if (!cached) return null;

  return formatHouseInspectionResults(cached.payload);
}

export async function tryZeroWakeReadGameCuts(
  gameIdOrSlug: string,
  audience: string | undefined,
  options: ZeroWakeMcpReadOptions = {},
): Promise<{ hit: true; value: HouseCutsResponse | null } | { hit: false }> {
  const store = resolveStore(options);
  if (store.backend === "disabled") return { hit: false };
  if (!isExactIdentifier(gameIdOrSlug)) return { hit: false };

  const viewName: CompletedGameViewName | null =
    audience === undefined
      ? "cuts-default"
      : audience === "public"
        ? "cuts-public"
        : audience === "mystery"
          ? "cuts-mystery"
          : audience === "omniscient"
            ? "cuts-omniscient"
            : null;

  if (viewName) {
    const cached = await readExactCompletedGameView<HouseCutsResponse>(
      store,
      gameIdOrSlug,
      viewName,
    );
    if (cached) {
      return { hit: true, value: cached.payload };
    }
  }

  const cachedEntry = await readExactCompletedGameEntryMetadata(store, gameIdOrSlug);
  if (cachedEntry) {
    const invalidAudienceForKind =
      cachedEntry.gameKind === "influence"
        ? audience !== undefined && audience !== "public"
        : audience !== undefined && audience !== "mystery" && audience !== "omniscient";
    if (invalidAudienceForKind) {
      return { hit: true, value: null };
    }

    const aliasView: CompletedGameViewName | null =
      cachedEntry.gameKind === "influence"
        ? viewName === "cuts-public"
          ? "cuts-default"
          : viewName === "cuts-default"
            ? "cuts-public"
            : null
        : viewName === "cuts-mystery"
          ? "cuts-default"
          : viewName === "cuts-default"
            ? "cuts-mystery"
            : null;

    if (aliasView) {
      const cachedAlias = await readCompletedGameViewProjection<HouseCutsResponse>(
        cachedEntry.slug,
        aliasView,
        { store },
      );
      if (cachedAlias) {
        return { hit: true, value: cachedAlias.payload };
      }
    }
  }

  return { hit: false };
}

export async function tryZeroWakeReadGameRetrospective(
  input: RetrospectiveReadInput,
  options: ZeroWakeMcpReadOptions = {},
): Promise<Awaited<ReturnType<typeof readHouseGameRetrospective>> | null> {
  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  const isDefaultQuery = input.cursor === undefined && (input.limit === undefined || input.limit === 10);
  if (!isDefaultQuery) return null;

  const cached = await readExactCompletedGameView<Awaited<ReturnType<typeof readHouseGameRetrospective>>>(
    store,
    input.gameIdOrSlug,
    "retrospective",
  );
  if (!cached) return null;

  if (input.gameKind && cached.gameKind !== input.gameKind) {
    throw new HouseInspectionError(
      "unsupported_game_kind",
      "Requested game kind does not match this game",
    );
  }

  return cached.payload;
}

export function buildWatchGameReplayRecentGames(
  games: ReadonlyArray<{
    slug: string;
    title?: string;
    gameKind: string;
    status: string;
  }>,
): WatchGameReplayRecentGame[] {
  return games
    .filter(
      (game): game is { slug: string; title?: string; gameKind: "influence" | "werewolf"; status: string } =>
        isOrdinaryGameKind(game.gameKind) && game.status !== "waiting",
    )
    .slice(0, 8)
    .map((game) => ({
      slug: game.slug,
      title: game.title ?? game.slug,
      gameKind: game.gameKind,
      status: game.status,
    }));
}

export function buildWatchGameReplayFeaturedResponse(
  webOrigin: string,
  recentGames: WatchGameReplayRecentGame[],
): WatchGameReplayToolResponse {
  const embedUrl = `${webOrigin}/embed/mcp/featured`;
  const canonicalUrl = `${webOrigin}/games`;
  const payload = {
    mode: "featured" as const,
    webOrigin,
    embedUrl,
    canonicalUrl,
    cuts: [],
    recentGames,
  };
  return {
    structuredContent: payload,
    content: [{
      type: "text",
      text: `Featured House replays ready (${recentGames.length} recent matches). Browse on The House: ${canonicalUrl}`,
    }],
  };
}

export function buildWatchGameReplayGameResponse(params: {
  webOrigin: string;
  resolvedGame: WatchGameReplayResolvedGame;
  args: WatchGameReplayArgs;
  cuts: Array<{ id: string; title: string; angle?: string }>;
  recentGames: WatchGameReplayRecentGame[];
}): WatchGameReplayToolResponse {
  const { webOrigin, resolvedGame, args, cuts, recentGames } = params;
  const audience =
    resolvedGame.gameKind === "werewolf"
      ? (args.audience === "omniscient" ? "omniscient" : "mystery")
      : "public";

  const embedParams = new URLSearchParams();
  if (resolvedGame.gameKind === "werewolf") {
    embedParams.set("audience", audience);
    if (args.cursor !== undefined) embedParams.set("cursor", String(args.cursor));
    if (args.step !== undefined) embedParams.set("step", String(args.step));
  } else if (args.sequence !== undefined) {
    embedParams.set("sequence", String(args.sequence));
  } else if (args.step !== undefined) {
    embedParams.set("step", String(args.step));
  }
  if (args.cutId) embedParams.set("cut", args.cutId);
  if (args.cue) embedParams.set("cue", args.cue);
  if (args.thinking !== undefined) embedParams.set("thinking", args.thinking ? "1" : "0");

  const encodedSlug = encodeURIComponent(resolvedGame.slug);
  const querySuffix = embedParams.toString() ? `?${embedParams.toString()}` : "";
  const embedUrl = `${webOrigin}/embed/mcp/games/${encodedSlug}/replay${querySuffix}`;
  const canonicalUrl =
    resolvedGame.gameKind === "werewolf"
      ? `${webOrigin}/games/${encodedSlug}/replay?audience=${audience}${args.cursor !== undefined ? `&cursor=${args.cursor}` : ""}${args.cue ? `&cue=${encodeURIComponent(args.cue)}` : ""}`
      : `${webOrigin}/games/${encodedSlug}/replay${args.sequence !== undefined ? `/${args.sequence}` : ""}${args.cue ? `?cue=${encodeURIComponent(args.cue)}` : ""}`;

  if (resolvedGame.status === "waiting") {
    const payload = {
      mode: "unavailable" as const,
      webOrigin,
      embedUrl,
      canonicalUrl: `${webOrigin}/games/${encodedSlug}`,
      message: `Match "${resolvedGame.title}" has not started yet.`,
      game: resolvedGame,
      audience,
      cuts: [],
      recentGames,
    };
    return {
      structuredContent: payload,
      content: [{ type: "text", text: `${payload.message} ${payload.canonicalUrl}` }],
    };
  }

  const payload = {
    mode: "game" as const,
    webOrigin,
    embedUrl,
    canonicalUrl,
    game: resolvedGame,
    audience,
    ...(args.cutId ? { activeCutId: args.cutId } : {}),
    cuts,
    recentGames,
  };

  return {
    structuredContent: payload,
    content: [{
      type: "text",
      text: `Replay ready for ${resolvedGame.title}${resolvedGame.title !== resolvedGame.slug ? ` (${resolvedGame.slug})` : ""} (${resolvedGame.gameKind}, ${resolvedGame.status}). Watch on The House: ${canonicalUrl}`,
    }],
  };
}

export async function tryZeroWakeWatchGameReplay(
  args: WatchGameReplayArgs,
  webOrigin: string,
  options: ZeroWakeMcpReadOptions = {},
): Promise<WatchGameReplayToolResponse | null> {
  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  const catalogList = await tryZeroWakeListPublicGames({ limit: 8, collection: "public" }, options);
  if (!catalogList) return null;

  const recentGames = buildWatchGameReplayRecentGames(catalogList.games);
  if (!args.gameIdOrSlug) {
    return buildWatchGameReplayFeaturedResponse(webOrigin, recentGames);
  }

  const entry = await readExactCompletedGameEntryMetadata(store, args.gameIdOrSlug);
  if (!entry) return null;

  const audience =
    entry.gameKind === "werewolf"
      ? (args.audience === "omniscient" ? "omniscient" : "mystery")
      : "public";

  const cutsRead = await tryZeroWakeReadGameCuts(entry.slug, audience, options);
  if (!cutsRead.hit) return null;

  const cuts = (cutsRead.value?.publication?.cuts ?? []).map((cut) => ({
    id: cut.id,
    title: cut.title,
    ...(cut.angle ? { angle: cut.angle } : {}),
  }));

  return buildWatchGameReplayGameResponse({
    webOrigin,
    resolvedGame: {
      id: entry.id,
      slug: entry.slug,
      title: normalizeGameTitle(entry.title) ?? entry.slug,
      gameKind: entry.gameKind,
      status: entry.status,
      visibility: entry.visibility,
    },
    args,
    cuts,
    recentGames,
  });
}

async function readProducerInfluencePostgameProjection(
  authProfile: GameMcpAuthContext["authProfile"],
  gameIdOrSlug: string,
  options: ZeroWakeMcpReadOptions,
): Promise<CompletedPostgameAnalysisProjection | null> {
  // Subject (`games:read`) callers MUST go through Postgres `resolveMatchAccessContext`
  // (creator or participating seat owner only), even for completed public games.
  if (authProfile !== "producer") return null;
  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  const cached = await readExactCompletedGameView<CompletedPostgameAnalysisProjection>(
    store,
    gameIdOrSlug,
    "postgame-analysis",
  );
  if (!cached || cached.gameKind !== "influence") return null;
  return cached.payload;
}

export async function tryZeroWakeProducerGameBrief(
  authProfile: GameMcpAuthContext["authProfile"],
  input: ProductionGameMcpPostgameOptions,
  options: ZeroWakeMcpReadOptions = {},
) {
  if (authProfile !== "producer") return null;
  const store = resolveStore(options);
  if (store.backend === "disabled") return null;

  const [postgameCached, detailCached] = await Promise.all([
    readExactCompletedGameView<CompletedPostgameAnalysisProjection>(
      store,
      input.gameIdOrSlug,
      "postgame-analysis",
    ),
    readExactCompletedGameView<Record<string, unknown>>(
      store,
      input.gameIdOrSlug,
      "detail",
    ),
  ]);
  if (!postgameCached || postgameCached.gameKind !== "influence") return null;
  if (!postgameCached.payload.ok) return postgameCached.payload;

  if (!detailCached || detailCached.gameKind !== "influence") return null;
  const detailPayload = detailCached.payload;
  const gameKernel = detailPayload?.gameKernel;
  const gameKernelSource = detailPayload?.gameKernelSource;
  if (
    (gameKernel !== "classic" && gameKernel !== "format")
    || (gameKernelSource !== "stored" && gameKernelSource !== "inferred")
  ) {
    return null;
  }

  const analysis = input.includeEvidence
    ? postgameCached.payload.withEvidence
    : postgameCached.payload.standard;
  const postgame = toGameMcpFormatSurface(
    buildCompactPostgameBrief(analysis, input.detailLevel ?? "standard"),
  );
  return {
    schemaVersion: 2 as const,
    ok: true as const,
    game: {
      ...postgameCached.payload.game,
      gameKernel,
      gameKernelSource,
    },
    postgame: {
      ...postgame,
      schemaVersion: 3 as const,
    },
  };
}

export async function tryZeroWakeProducerJuryBreakdown(
  authProfile: GameMcpAuthContext["authProfile"],
  input: ProductionGameMcpPostgameOptions,
  options: ZeroWakeMcpReadOptions = {},
) {
  const payload = await readProducerInfluencePostgameProjection(
    authProfile,
    input.gameIdOrSlug,
    options,
  );
  if (!payload) return null;
  if (!payload.ok) return payload;
  const analysis = input.includeEvidence ? payload.withEvidence : payload.standard;
  return {
    ok: true as const,
    schemaVersion: 1 as const,
    game: payload.game,
    jury: analysis.jury,
  };
}

export async function tryZeroWakeProducerPlayerGameSummary(
  authProfile: GameMcpAuthContext["authProfile"],
  input: ProductionGameMcpPlayerGameSummaryOptions,
  options: ZeroWakeMcpReadOptions = {},
) {
  const payload = await readProducerInfluencePostgameProjection(
    authProfile,
    input.gameIdOrSlug,
    options,
  );
  if (!payload) return null;
  if (!payload.ok) return payload;
  const analysis = input.includeEvidence ? payload.withEvidence : payload.standard;
  const normalized = input.player.trim().toLowerCase();
  const player = analysis.playerSummaries.find(
    (entry) =>
      entry.player.id === input.player
      || entry.player.name.trim().toLowerCase() === normalized,
  );
  if (!player) {
    return {
      ok: false as const,
      status: "player_not_found" as const,
      error: `Player not found in postgame analysis: ${input.player}`,
    };
  }
  return {
    ...toGameMcpFormatSurface({
      ok: true as const,
      schemaVersion: 1 as const,
      game: payload.game,
      player,
    }),
    schemaVersion: 2 as const,
  };
}

export async function tryZeroWakeProducerGameTurningPoints(
  authProfile: GameMcpAuthContext["authProfile"],
  input: ProductionGameMcpPostgameOptions,
  options: ZeroWakeMcpReadOptions = {},
) {
  const payload = await readProducerInfluencePostgameProjection(
    authProfile,
    input.gameIdOrSlug,
    options,
  );
  if (!payload) return null;
  if (!payload.ok) return payload;
  const analysis = input.includeEvidence ? payload.withEvidence : payload.standard;
  return {
    ...toGameMcpFormatSurface({
      ok: true as const,
      schemaVersion: 1 as const,
      game: payload.game,
      turningPoints: analysis.turningPoints,
      diagnostics: analysis.diagnostics,
    }),
    schemaVersion: 2 as const,
  };
}
