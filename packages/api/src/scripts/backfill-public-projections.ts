/**
 * Backfill / warm S3 public read projections for existing public seasons,
 * collections, championships, leaderboard, award definitions, completed public
 * games (entries, UUID indexes, opening-cast Werewolf character pointers, and
 * cover visual artifact pointers), public agent images, voice samples, share
 * links, eligible public agents, and public players. The games pass also
 * invalidates completed entries and views for non-catalog game kinds.
 *
 * Usage:
 *   bun run packages/api/src/scripts/backfill-public-projections.ts
 *   bun run packages/api/src/scripts/backfill-public-projections.ts --dry-run
 *   bun run packages/api/src/scripts/backfill-public-projections.ts --only=core,games,media,profiles,shares
 *   bun run packages/api/src/scripts/backfill-public-projections.ts --limit=100
 */

import { and, asc, eq, inArray, isNull, not } from "drizzle-orm";
import type { ProductionAudience } from "@influence/engine/production-moments";
import { PLAYER_VOICES } from "@influence/engine/voice-catalog";
import { voiceSampleId } from "../services/voice-samples.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import { createDB, schema, type DrizzleDB } from "../db/index.js";
import { isCompletedGameAudioSettled } from "../services/audio-frontier.js";
import { ordinaryGameFilter, publicGameFilter } from "../services/game-visibility.js";
import { readEpisodeCast, readEpisodePresentations, readEpisodePreview } from "../services/episode-presentation.js";
import { getGameWatchReplayFrames } from "../services/game-watch-state.js";
import { readGamePresentation } from "../services/game-presentation.js";
import { readHouseCuts } from "../services/house-cut-publication.js";
import { HouseInspectionError } from "../services/house-game-access.js";
import { readHouseGameResults } from "../services/house-game-results.js";
import { readHouseGameRetrospective } from "../services/house-game-retrospective.js";
import { getPostgameHighlights } from "../services/postgame-highlights.js";
import { getPublicPostgameMedia } from "../services/postgame-media.js";
import { buildCompletedGameAlliancesPlaybackProjection } from "../services/public-alliance-read-model.js";
import {
  buildCompletedWatchIntelligencePlaybackProjection,
  evaluateCompletedWatchIntelligenceProjection,
} from "../services/public-watch-intelligence.js";
import { readWerewolfLiveView } from "../services/werewolf-games.js";
import { readWerewolfLobby } from "../services/werewolf-lobbies.js";
import {
  buildCompletedWerewolfMediaProjection,
  buildCompletedWerewolfPresentationProjection,
  buildCompletedWerewolfWatchPositionsProjection,
  buildCompletedWerewolfWatchProjection,
  resolvePublicWerewolfCharacter,
} from "../services/werewolf-presentation.js";
import { buildCompletedWerewolfDecisionsProjection } from "../services/werewolf-decisions.js";
import { buildCompletedWerewolfThinkingProjection } from "../services/werewolf-thinking.js";
import { audioViewName, buildCompletedGameAudioViewProjection } from "../routes/audio.js";
import {
  buildCompletedInfluenceTranscriptProjection,
  buildCompletedPostgameAnalysisProjection,
  buildInfluenceGameDetailProjection,
} from "../routes/games.js";
import { buildCompletedSeasonReceiptsProjection } from "../routes/seasons.js";
import { buildCompletedGameAssetsProjection } from "../routes/game-assets.js";
import { renderGameCardPortraitPng } from "../routes/game-entries.js";
import {
  buildCompletedInfluenceVisualProjection,
  collectInfluenceVisualArtifactIds,
} from "../routes/visual.js";
import {
  activePublicProjectionStore,
  backfillPublicAgentArtworkSourceInStore,
  buildAndWriteCompletedGameViewProjection,
  buildPublicGameEntryMetadata,
  mergeCompletedGameViewMapProjection,
  PROJECTION_KEYS,
  readCompletedGameViewProjection,
  readPublicShareLinkProjection,
  refreshPublicProjectionsForTransition,
  writeCompletedGameViewProjection,
  writePublicAgentImagePointer,
  writeVoiceSamplePointer,
  type CompletedGameViewName,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import {
  purgeCompletedGameViewProjections,
  withGameProjectionLock,
  writeCompletedGameIdIndexToStore,
} from "../services/public-game-projections.js";
import {
  refreshAgentProfileProjection,
  refreshPlayerProfileProjection,
} from "../services/public-profile-projections.js";
import { storeImage, type StoredPayload } from "../services/payload-storage.js";

type BackfillSection = "core" | "games" | "media" | "profiles" | "shares";
const ALL_SECTIONS: readonly BackfillSection[] = ["core", "games", "media", "profiles", "shares"];

interface ParsedArgs {
  dryRun: boolean;
  sections: Set<BackfillSection>;
  limit?: number;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let dryRun = false;
  let sections = new Set<BackfillSection>(ALL_SECTIONS);
  let limit: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg.startsWith("--only=")) {
      const requested = arg
        .slice("--only=".length)
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      const next = new Set<BackfillSection>();
      for (const item of requested) {
        if (!ALL_SECTIONS.includes(item as BackfillSection)) {
          throw new Error(`Unknown --only section "${item}". Valid: ${ALL_SECTIONS.join(", ")}`);
        }
        next.add(item as BackfillSection);
      }
      if (next.size === 0) throw new Error("--only must specify at least one section");
      sections = next;
      continue;
    }
    if (arg.startsWith("--limit=")) {
      const parsed = Number.parseInt(arg.slice("--limit=".length), 10);
      if (!Number.isFinite(parsed) || parsed < 1) throw new Error(`Invalid --limit value: ${arg}`);
      limit = parsed;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { dryRun, sections, ...(limit !== undefined ? { limit } : {}) };
}

export interface BackfillPublicProjectionsSummary {
  dryRun: boolean;
  sections: BackfillSection[];
  core: { updatedKeys: number; deletedKeys: number };
  games: {
    examined: number;
    restricted: number;
    entriesWritten: number;
    detailsWritten: number;
    resultsWritten: number;
    alliancesWritten: number;
    watchIntelligenceWritten: number;
    transcriptsWritten: number;
    presentationsWritten: number;
    highlightsWritten: number;
    postgameAnalysisWritten: number;
    seasonReceiptsWritten: number;
    replayFramesWritten: number;
    visualsWritten: number;
    retrospectivesWritten: number;
    audioViewsWritten: number;
    mediaWritten: number;
    assetsWritten: number;
    episodesWritten: number;
    cutsWritten: number;
    werewolfLobbiesWritten: number;
    werewolfViewsWritten: number;
    werewolfPresentationsWritten: number;
    werewolfWatchWritten: number;
    werewolfMediaWritten: number;
    werewolfWatchPositionsWritten: number;
    werewolfThinkingWritten: number;
    werewolfDecisionsWritten: number;
    werewolfCharMaps: number;
    cardPortraitMaps: number;
    coverArtifacts: number;
    visualArtifactMaps: number;
    failed: number;
  };
  media: { agentImages: number; voiceSamples: number; failed: number };
  shares: { examined: number; warmed: number; failed: number };
  profiles: { agentsExamined: number; agentsWarmed: number; playersExamined: number; playersWarmed: number; failed: number };
}

export async function runBackfillPublicProjections(
  db: DrizzleDB,
  options: {
    dryRun?: boolean;
    sections?: Set<BackfillSection>;
    limit?: number;
    store?: PublicProjectionStore;
  } = {},
): Promise<BackfillPublicProjectionsSummary> {
  const dryRun = options.dryRun ?? false;
  const sections = options.sections ?? new Set<BackfillSection>(ALL_SECTIONS);
  const store = options.store ?? activePublicProjectionStore();
  const storeOptions = { store };

  const summary: BackfillPublicProjectionsSummary = {
    dryRun,
    sections: [...sections],
    core: { updatedKeys: 0, deletedKeys: 0 },
    games: {
      examined: 0,
      restricted: 0,
      entriesWritten: 0,
      detailsWritten: 0,
      resultsWritten: 0,
      alliancesWritten: 0,
      watchIntelligenceWritten: 0,
      transcriptsWritten: 0,
      presentationsWritten: 0,
      highlightsWritten: 0,
      postgameAnalysisWritten: 0,
      seasonReceiptsWritten: 0,
      replayFramesWritten: 0,
      visualsWritten: 0,
      retrospectivesWritten: 0,
      audioViewsWritten: 0,
      mediaWritten: 0,
      assetsWritten: 0,
      episodesWritten: 0,
      cutsWritten: 0,
      werewolfLobbiesWritten: 0,
      werewolfViewsWritten: 0,
      werewolfPresentationsWritten: 0,
      werewolfWatchWritten: 0,
      werewolfMediaWritten: 0,
      werewolfWatchPositionsWritten: 0,
      werewolfThinkingWritten: 0,
      werewolfDecisionsWritten: 0,
      werewolfCharMaps: 0,
      cardPortraitMaps: 0,
      coverArtifacts: 0,
      visualArtifactMaps: 0,
      failed: 0,
    },
    media: { agentImages: 0, voiceSamples: 0, failed: 0 },
    shares: { examined: 0, warmed: 0, failed: 0 },
    profiles: { agentsExamined: 0, agentsWarmed: 0, playersExamined: 0, playersWarmed: 0, failed: 0 },
  };

  // 1. Core discovery, seasons, collections, championships, leaderboard, award definitions
  if (sections.has("core")) {
    if (!dryRun) {
      const result = await refreshPublicProjectionsForTransition(db, { kind: "all" }, storeOptions);
      summary.core.updatedKeys = result.updatedKeys.length;
      summary.core.deletedKeys = result.deletedKeys.length;
    }
  }

  // 2. Completed public games: entry cards + UUID index + settled public views & media pointers
  if (sections.has("games")) {
    // A former public writer may already have cached these rows. Purge by
    // canonical ID and slug even when the old pointer is no longer readable.
    const restrictedQuery = db
      .select({ id: schema.games.id, slug: schema.games.slug })
      .from(schema.games)
      .where(not(ordinaryGameFilter()))
      .orderBy(asc(schema.games.id));
    const restricted = options.limit ? await restrictedQuery.limit(options.limit) : await restrictedQuery;
    summary.games.restricted = restricted.length;
    if (!dryRun) {
      for (const game of restricted) {
        await withGameProjectionLock(db, game.id, () =>
          purgeCompletedGameViewProjections(store, { gameId: game.id, gameSlug: game.slug, includeEntry: true }),
        );
      }
    }
    const query = db
      .select()
      .from(schema.games)
      .where(and(eq(schema.games.status, "completed"), publicGameFilter()))
      .orderBy(asc(schema.games.createdAt), asc(schema.games.id));
    const completedGames = options.limit ? await query.limit(options.limit) : await query;
    summary.games.examined = completedGames.length;

    if (!dryRun && completedGames.length > 0) {
      const [episodes, castByGame] = await Promise.all([
        readEpisodePresentations(db, completedGames),
        readEpisodeCast(db, completedGames),
      ]);
      for (const game of completedGames) {
        try {
          const entryWritten = await withGameProjectionLock(db, game.id, async (tx) => {
            const entry = await buildPublicGameEntryMetadata(tx, game.id);
            if (!entry || !entry.isCompletedPublic) return false;
            await Promise.all([
              store.put(PROJECTION_KEYS.completedGameEntry(entry.snapshot.slug), JSON.stringify(entry.snapshot)),
              writeCompletedGameIdIndexToStore(store, entry.gameRow),
            ]);
            return true;
          });
          if (entryWritten) {
            summary.games.entriesWritten += 1;
          }

          const visualArtifactIdsToWarm = new Set<string>();

          if (game.gameKind === "influence") {
            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "detail",
              async (readDb) => {
                const built = await buildInfluenceGameDetailProjection(readDb, game);
                if (built.shouldCache) summary.games.detailsWritten += 1;
                return built;
              },
              storeOptions,
            );

            const builtAlliances = await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "alliances-playback",
              async (readDb) => {
                const built = await buildCompletedGameAlliancesPlaybackProjection(readDb, game.id);
                if (built.shouldCache) summary.games.alliancesWritten += 1;
                return built;
              },
              storeOptions,
            );
            if (builtAlliances) {
              await writeCompletedGameViewProjection(db, game, "alliances", builtAlliances.unfilteredResult, storeOptions);
            }

            const builtIntel = await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "watch-intelligence-playback",
              async (readDb) => {
                const built = await buildCompletedWatchIntelligencePlaybackProjection(readDb, game.id);
                if (built.shouldCache) summary.games.watchIntelligenceWritten += 1;
                return built;
              },
              storeOptions,
            );
            if (builtIntel) {
              await writeCompletedGameViewProjection(
                db,
                game,
                "watch-intelligence",
                evaluateCompletedWatchIntelligenceProjection(builtIntel),
                storeOptions,
              );
            }

            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "transcript",
              async (readDb) => {
                const built = await buildCompletedInfluenceTranscriptProjection(readDb, game);
                if (built.shouldCache) summary.games.transcriptsWritten += 1;
                return built;
              },
              storeOptions,
            );

            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "presentation",
              async (readDb) => {
                const built = await readGamePresentation(readDb, game.id, 0);
                const shouldCache = await isCompletedGameAudioSettled(readDb, game);
                if (shouldCache) summary.games.presentationsWritten += 1;
                return { payload: built, shouldCache };
              },
              storeOptions,
            );

            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "highlights",
              async (readDb) => {
                const built = await getPostgameHighlights(readDb, game.id);
                const shouldCache = built.ok || built.status === "unavailable";
                if (shouldCache) summary.games.highlightsWritten += 1;
                return { payload: built, shouldCache };
              },
              storeOptions,
            );

            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "postgame-analysis",
              async (readDb) => {
                const built = await buildCompletedPostgameAnalysisProjection(readDb, game.id);
                if (built.shouldCache) summary.games.postgameAnalysisWritten += 1;
                return built;
              },
              storeOptions,
            );

            for (const presentationOnly of [false, true] as const) {
              const frameView: CompletedGameViewName = presentationOnly
                ? "replay-frames-presentation"
                : "replay-frames-full";
              await buildAndWriteCompletedGameViewProjection(
                db,
                game,
                frameView,
                async (readDb) => {
                  const built = await getGameWatchReplayFrames(readDb, game.id, {
                    afterSequence: 0,
                    presentationOnly,
                  });
                  if (!built) return { payload: null, shouldCache: false };
                  const shouldCache = await isCompletedGameAudioSettled(readDb, game);
                  if (shouldCache) summary.games.replayFramesWritten += 1;
                  return { payload: built, shouldCache };
                },
                storeOptions,
              );
            }

            const builtVisual = await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "visual",
              async (readDb) => {
                const built = await buildCompletedInfluenceVisualProjection(readDb, game);
                summary.games.visualsWritten += 1;
                return { payload: built, shouldCache: true };
              },
              storeOptions,
            );
            if (builtVisual) {
              for (const artifactId of collectInfluenceVisualArtifactIds(builtVisual)) {
                visualArtifactIdsToWarm.add(artifactId);
              }
            }
          }

          await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            "season-receipts",
            async (readDb) => {
              const built = await buildCompletedSeasonReceiptsProjection(readDb, game);
              if (built.shouldCache) summary.games.seasonReceiptsWritten += 1;
              return built;
            },
            storeOptions,
          );

          await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            "results",
            async (readDb) => {
              const built = await readHouseGameResults(readDb, game.id);
              const retroStatus = (built as { retrospective?: { status?: string } }).retrospective?.status;
              const shouldCache =
                built.ok
                && (!retroStatus || retroStatus === "completed" || retroStatus === "unavailable" || retroStatus === "not_applicable");
              if (shouldCache) summary.games.resultsWritten += 1;
              return { payload: built, shouldCache };
            },
            storeOptions,
          );

          try {
            const retro = await readHouseGameRetrospective(db, { gameIdOrSlug: game.id });
            if (
              retro.pollCursor === null
              && (retro.progress.status === "completed" || retro.progress.status === "unavailable")
            ) {
              await writeCompletedGameViewProjection(db, game, "retrospective", retro, storeOptions);
              summary.games.retrospectivesWritten += 1;
            }
          } catch (error) {
            if (!(error instanceof HouseInspectionError)) throw error;
          }

          const audioSpecs: Array<{ audience: ProductionAudience; thinking: boolean }> =
            game.gameKind === "werewolf"
              ? [
                  { audience: "mystery", thinking: false },
                  { audience: "omniscient", thinking: false },
                  { audience: "omniscient", thinking: true },
                ]
              : [
                  { audience: "public", thinking: false },
                  { audience: "public", thinking: true },
                ];
          for (const spec of audioSpecs) {
            const view = audioViewName(spec.audience, spec.thinking);
            if (!view) continue;
            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              view,
              async (readDb) => {
                const built = await buildCompletedGameAudioViewProjection(readDb, game, spec.audience, spec.thinking);
                if (built.shouldCache) summary.games.audioViewsWritten += 1;
                return built;
              },
              storeOptions,
            );
          }

          await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            "media",
            async (readDb) => {
              const built = await getPublicPostgameMedia(readDb, game.id);
              const shouldCache =
                built.status === "ready"
                || built.status === "failed"
                || built.status === "waiting_music"
                || built.status === "not_requested";
              if (shouldCache) summary.games.mediaWritten += 1;
              return { payload: built, shouldCache };
            },
            storeOptions,
          );

          await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            "assets",
            async (readDb) => {
              const built = await buildCompletedGameAssetsProjection(readDb, game.id);
              summary.games.assetsWritten += 1;
              return { payload: built, shouldCache: true };
            },
            storeOptions,
          );

          await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            "episode",
            async (readDb) => {
              const built = await readEpisodePreview(readDb, game);
              const shouldCache =
                built.episode.status !== "queued"
                && built.episode.status !== "generating"
                && (
                  built.media.status === "ready"
                  || built.media.status === "failed"
                  || built.media.status === "waiting_music"
                  || built.media.status === "not_requested"
                );
              if (shouldCache) summary.games.episodesWritten += 1;
              return { payload: built, shouldCache };
            },
            storeOptions,
          );

          const cutSpecs: Array<{
            audience: string | undefined;
            view: CompletedGameViewName;
            aliases: CompletedGameViewName[];
          }> = game.gameKind === "werewolf"
            ? [
                { audience: "mystery", view: "cuts-default", aliases: ["cuts-mystery"] },
                { audience: "omniscient", view: "cuts-omniscient", aliases: [] },
              ]
            : [{ audience: "public", view: "cuts-default", aliases: ["cuts-public"] }];
          for (const spec of cutSpecs) {
            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              spec.view,
              async (readDb) => {
                const built = await readHouseCuts(readDb, game.id, spec.audience);
                const shouldCache = Boolean(built && built.status !== "pending");
                if (shouldCache) summary.games.cutsWritten += 1;
                return { payload: built, shouldCache, additionalViews: spec.aliases };
              },
              storeOptions,
            );
          }

          if (game.gameKind === "werewolf") {
            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "werewolf-lobby",
              async (readDb) => {
                const lobby = await readWerewolfLobby(readDb, game.id);
                summary.games.werewolfLobbiesWritten += 1;
                return { payload: lobby, shouldCache: true };
              },
              storeOptions,
            );

            for (const audience of ["mystery", "omniscient"] as const) {
              const viewName: CompletedGameViewName =
                audience === "omniscient" ? "werewolf-view-omniscient" : "werewolf-view-mystery";
              if (game.startedAt) {
                await buildAndWriteCompletedGameViewProjection(
                  db,
                  game,
                  viewName,
                  async (readDb) => {
                    if (!(await isCompletedGameAudioSettled(readDb, game))) {
                      return { payload: null, shouldCache: false };
                    }
                    const { view, voteProgress } = await readWerewolfLiveView(readDb, game.id, audience, false, game.config);
                    summary.games.werewolfViewsWritten += 1;
                    return {
                      payload: { slug: game.slug, status: game.status, latestCursor: view.cursor, view, voteProgress },
                      shouldCache: true,
                    };
                  },
                  storeOptions,
                );

                const presView: CompletedGameViewName =
                  audience === "omniscient"
                    ? "werewolf-presentation-omniscient"
                    : "werewolf-presentation-mystery";
                await buildAndWriteCompletedGameViewProjection(
                  db,
                  game,
                  presView,
                  async (readDb) => {
                    const built = await buildCompletedWerewolfPresentationProjection(readDb, game.id, audience);
                    if (built.shouldCache) summary.games.werewolfPresentationsWritten += 1;
                    return built;
                  },
                  storeOptions,
                );
              }

              const watchView: CompletedGameViewName =
                audience === "omniscient" ? "werewolf-watch-omniscient" : "werewolf-watch-mystery";
              await buildAndWriteCompletedGameViewProjection(
                db,
                game,
                watchView,
                async (readDb) => {
                  const built = await buildCompletedWerewolfWatchProjection(readDb, game.id, audience);
                  if (built.shouldCache) summary.games.werewolfWatchWritten += 1;
                  return built;
                },
                storeOptions,
              );

              const decisionsView: CompletedGameViewName =
                audience === "omniscient" ? "werewolf-decisions-omniscient" : "werewolf-decisions-mystery";
              await buildAndWriteCompletedGameViewProjection(
                db,
                game,
                decisionsView,
                async (readDb) => {
                  const built = await buildCompletedWerewolfDecisionsProjection(readDb, game.id, audience);
                  if (built.shouldCache) summary.games.werewolfDecisionsWritten += 1;
                  return built;
                },
                storeOptions,
              );
            }

            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "werewolf-media",
              async (readDb) => {
                const built = await buildCompletedWerewolfMediaProjection(readDb, game.id);
                if (built.shouldCache) summary.games.werewolfMediaWritten += 1;
                return built;
              },
              storeOptions,
            );

            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "werewolf-watch-positions",
              async (readDb) => {
                const built = await buildCompletedWerewolfWatchPositionsProjection(readDb, game.id);
                if (built.shouldCache) summary.games.werewolfWatchPositionsWritten += 1;
                return built;
              },
              storeOptions,
            );

            await buildAndWriteCompletedGameViewProjection(
              db,
              game,
              "werewolf-thinking-omniscient",
              async (readDb) => {
                const built = await buildCompletedWerewolfThinkingProjection(readDb, game.id);
                if (built.shouldCache) summary.games.werewolfThinkingWritten += 1;
                return built;
              },
              storeOptions,
            );
          }

          const openingCast = (castByGame.get(game.id) ?? []).slice(0, 4);
          if (openingCast.length > 0) {
            const existingCardPortraits = await readCompletedGameViewProjection<Record<string, StoredPayload<Buffer> | null>>(
              game.slug,
              "card-portraits",
              storeOptions,
            );
            const existingPayload = existingCardPortraits?.payload ?? {};
            const nextEntries: Record<string, StoredPayload<Buffer> | null> = {};
            for (const member of openingCast) {
              for (const kind of ["portrait", "cutout"] as const) {
                const portraitKey = `${kind}:${member.id}`;
                if (Object.hasOwn(existingPayload, portraitKey)) continue;
                try {
                  const png = await renderGameCardPortraitPng(db, game, member, kind);
                  nextEntries[portraitKey] = png ? await storeImage(png) : null;
                } catch {
                  // Transient asset read error: leave uncached instead of pinning a false 404.
                }
              }
            }
            if (Object.keys(nextEntries).length > 0) {
              const written = await mergeCompletedGameViewMapProjection<StoredPayload<Buffer> | null>(
                db,
                game,
                "card-portraits",
                async (existing, tx) => {
                  let changed = false;
                  const merged: Record<string, StoredPayload<Buffer> | null> = { ...existing };
                  let freshCastById: Map<string, (typeof openingCast)[number]> | null = null;
                  for (const [key, value] of Object.entries(nextEntries)) {
                    if (Object.hasOwn(merged, key)) {
                      // Never clobber an existing positive entry with null.
                      if (merged[key] !== null || value === null) continue;
                    }
                    if (value === null) {
                      const sep = key.indexOf(":");
                      const kind = key.slice(0, sep) as "portrait" | "cutout";
                      const memberId = key.slice(sep + 1);
                      if (!freshCastById) {
                        const cast = ((await readEpisodeCast(tx, [game])).get(game.id) ?? []).slice(0, 4);
                        freshCastById = new Map(cast.map((m) => [m.id, m]));
                      }
                      const freshMember = freshCastById.get(memberId);
                      if (!freshMember) continue;
                      try {
                        if (await renderGameCardPortraitPng(tx, game, freshMember, kind)) continue;
                      } catch {
                        continue;
                      }
                    }
                    merged[key] = value;
                    changed = true;
                  }
                  return changed ? merged : null;
                },
                storeOptions,
              );
              if (written) summary.games.cardPortraitMaps += 1;
            }
          }

          const episode = episodes.get(game.id);
          const werewolfCast =
            game.gameKind === "werewolf"
              ? (episode?.cast.length ? episode.cast : (castByGame.get(game.id) ?? []))
              : [];
          if (werewolfCast.length > 0) {
            const charMap: Record<string, { portrait?: unknown; body?: unknown }> = {};
            for (const member of werewolfCast) {
              const entry: { portrait?: unknown; body?: unknown } = {};
              for (const imageKind of ["portrait", "body"] as const) {
                try {
                  const resolved = await resolvePublicWerewolfCharacter(db, game.id, member.id, imageKind);
                  entry[imageKind] = resolved ?? null;
                } catch {
                  // Transient asset read error: leave uncached instead of pinning a false 404.
                }
              }
              if (Object.keys(entry).length > 0) {
                charMap[member.id] = entry;
              }
            }
            if (Object.keys(charMap).length > 0) {
              const written = await mergeCompletedGameViewMapProjection<{ portrait?: unknown; body?: unknown }>(
                db,
                game,
                "werewolf-characters",
                async (existing, tx) => {
                  let changed = false;
                  const merged: Record<string, { portrait?: unknown; body?: unknown }> = { ...existing };
                  for (const [memberId, nextEntry] of Object.entries(charMap)) {
                    const current = { ...(merged[memberId] ?? {}) };
                    let memberChanged = false;
                    for (const imageKind of ["portrait", "body"] as const) {
                      if (!Object.hasOwn(nextEntry, imageKind)) continue;
                      const value = nextEntry[imageKind];
                      if (Object.hasOwn(current, imageKind)) {
                        // Never clobber an existing positive entry with null.
                        if (current[imageKind] !== null || value === null) continue;
                      }
                      if (value === null) {
                        try {
                          if (await resolvePublicWerewolfCharacter(tx, game.id, memberId, imageKind)) continue;
                        } catch {
                          continue;
                        }
                      }
                      current[imageKind] = value;
                      memberChanged = true;
                    }
                    if (memberChanged) {
                      merged[memberId] = current;
                      changed = true;
                    }
                  }
                  return changed ? merged : null;
                },
                storeOptions,
              );
              if (written) summary.games.werewolfCharMaps += 1;
            }
          }

          if (game.gameKind === "influence") {
            const coverMatch = episode?.coverUrl
              ? /^\/api\/games\/([^/]+)\/visual\/artifacts\/([^/?#]+)$/.exec(episode.coverUrl)
              : null;
            const coverArtifactId = coverMatch?.[2];
            if (coverArtifactId) {
              visualArtifactIdsToWarm.add(coverArtifactId);
            }
            if (visualArtifactIdsToWarm.size > 0) {
              const rawArtifacts = await db
                .select({ id: schema.visualArtifacts.id, image: schema.visualArtifacts.image })
                .from(schema.visualArtifacts)
                .where(and(eq(schema.visualArtifacts.gameId, game.id), inArray(schema.visualArtifacts.id, [...visualArtifactIdsToWarm])));
              const artifactPointers: Record<string, StoredPayload<Buffer>> = {};
              for (const rawArtifact of rawArtifacts) {
                if (
                  rawArtifact.image
                  && typeof rawArtifact.image === "object"
                  && "storage" in rawArtifact.image
                  && rawArtifact.image.storage === "private-payload-v1"
                ) {
                  artifactPointers[rawArtifact.id] = rawArtifact.image as StoredPayload<Buffer>;
                }
              }
              if (Object.keys(artifactPointers).length > 0) {
                await mergeCompletedGameViewMapProjection<StoredPayload<Buffer>>(
                  db,
                  game,
                  "visual-artifacts",
                  (existing) => ({ ...existing, ...artifactPointers }),
                  storeOptions,
                );
                summary.games.visualArtifactMaps += 1;
                if (coverArtifactId && artifactPointers[coverArtifactId]) {
                  summary.games.coverArtifacts += 1;
                }
              }
            }
          }
        } catch (error) {
          summary.games.failed += 1;
          console.warn(`[backfill-public-projections] Game ${game.slug} failed:`, error);
        }
      }
    }
  }

  // 3. Public agent images & voice samples
  if (sections.has("media")) {
    const assetQuery = db
      .select({ hash: schema.agentContentAssets.hash, bytes: schema.agentContentAssets.bytes })
      .from(schema.agentContentAssets)
      .where(eq(schema.agentContentAssets.isPublic, true));
    const publicAssets = options.limit ? await assetQuery.limit(options.limit) : await assetQuery;
    if (!dryRun) {
      for (const asset of publicAssets) {
        try {
          if (asset.bytes && typeof asset.bytes === "object" && "storage" in asset.bytes && asset.bytes.storage === "private-payload-v1") {
            await writePublicAgentImagePointer(asset.hash, asset.bytes, storeOptions);
            summary.media.agentImages += 1;
          }
        } catch (error) {
          summary.media.failed += 1;
          console.warn(`[backfill-public-projections] Agent image ${asset.hash} failed:`, error);
        }
      }
    } else {
      summary.media.agentImages = publicAssets.length;
    }

    const sampleRows = await db
      .select({ id: schema.voiceSamples.id, status: schema.voiceSamples.status, audio: schema.voiceSamples.audio })
      .from(schema.voiceSamples)
      .where(eq(schema.voiceSamples.status, "ready"));
    const voiceBySampleId = new Map(
      PLAYER_VOICES.map((voice) => [voiceSampleId(voice.id), voice]),
    );
    for (const sample of sampleRows) {
      const voice = voiceBySampleId.get(sample.id);
      if (!voice) continue;
      if (dryRun) {
        summary.media.voiceSamples += 1;
        continue;
      }
      try {
        if (sample.audio && typeof sample.audio === "object" && "storage" in sample.audio && sample.audio.storage === "private-payload-v1") {
          await writeVoiceSamplePointer(voice.auditionVersion, voice.id, sample.audio, storeOptions);
          summary.media.voiceSamples += 1;
        }
      } catch (error) {
        summary.media.failed += 1;
        console.warn(`[backfill-public-projections] Voice sample ${sample.id} failed:`, error);
      }
    }
  }

  // 4. Share links
  if (sections.has("shares")) {
    const shareQuery = db
      .select({ code: schema.houseShareLinks.code })
      .from(schema.houseShareLinks);
    const links = options.limit ? await shareQuery.limit(options.limit) : await shareQuery;
    summary.shares.examined = links.length;
    if (!dryRun) {
      for (const link of links) {
        try {
          const result = await readPublicShareLinkProjection(db, link.code, storeOptions);
          if (result.link) summary.shares.warmed += 1;
        } catch (error) {
          summary.shares.failed += 1;
          console.warn(`[backfill-public-projections] Share link ${link.code} failed:`, error);
        }
      }
    }
  }

  // 5. Public agents (profile + artwork sources) and public players (by ID + handle pointer)
  if (sections.has("profiles")) {
    const agentQuery = db
      .select({ id: schema.agentProfiles.id })
      .from(schema.agentProfiles)
      .where(isNull(schema.agentProfiles.archivedAt));
    const agents = options.limit ? await agentQuery.limit(options.limit) : await agentQuery;
    summary.profiles.agentsExamined = agents.length;
    const now = new Date();
    if (!dryRun) {
      for (const agent of agents) {
        try {
          const outcome = await refreshAgentProfileProjection(db, store, agent.id, now);
          if (outcome.updatedKeys.length > 0) {
            await backfillPublicAgentArtworkSourceInStore(db, agent.id, storeOptions);
            summary.profiles.agentsWarmed += 1;
          }
        } catch (error) {
          summary.profiles.failed += 1;
          console.warn(`[backfill-public-projections] Agent ${agent.id} failed:`, error);
        }
      }
    }

    const userQuery = db
      .select({ id: schema.users.id, publicId: schema.users.publicId })
      .from(schema.users)
      .where(isNull(schema.users.deletedAt));
    const users = options.limit ? await userQuery.limit(options.limit) : await userQuery;
    summary.profiles.playersExamined = users.length;
    if (!dryRun) {
      for (const user of users) {
        try {
          const outcome = await refreshPlayerProfileProjection(
            db,
            store,
            { userId: user.id, userPublicId: user.publicId },
            now,
          );
          if (outcome.updatedKeys.length > 0) summary.profiles.playersWarmed += 1;
        } catch (error) {
          summary.profiles.failed += 1;
          console.warn(`[backfill-public-projections] Player ${user.publicId} failed:`, error);
        }
      }
    }
  }

  return summary;
}

if (import.meta.main) {
  await loadSsmEnvironmentIfConfigured();
  const args = parseArgs(process.argv.slice(2));
  const db = createDB();
  const summary = await runBackfillPublicProjections(db, args);
  console.log(JSON.stringify(summary, null, 2));
  const totalFailed =
    summary.games.failed
    + summary.media.failed
    + summary.shares.failed
    + summary.profiles.failed;
  process.exit(totalFailed > 0 ? 1 : 0);
}
