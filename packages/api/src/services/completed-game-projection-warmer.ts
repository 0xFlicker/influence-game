/**
 * Shared single-game S3 projection warmer used by BOTH:
 *   1. Automatic `game_completed` / targeted `game_changed` transitions (while Aurora is already warm), and
 *   2. `scripts/backfill-public-projections.ts` (bulk historical backfill).
 *
 * Keeping one implementation guarantees zero drift between live game completion
 * and offline backfills.
 */

import { and, eq, inArray } from "drizzle-orm";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { ProductionAudience } from "@influence/engine/production-moments";
import { schema, type DrizzleDB } from "../db/index.js";
import { isCompletedGameAudioSettled } from "./audio-frontier.js";
import { readGameCardCutoutSourceSignatures } from "./game-card-cutout.js";
import {
  readEpisodeCast,
  readEpisodePresentations,
  readEpisodePreview,
  type EpisodePresentation,
} from "./episode-presentation.js";
import { getGameWatchReplayFrames } from "./game-watch-state.js";
import { readGamePresentation } from "./game-presentation.js";
import { readHouseCuts } from "./house-cut-publication.js";
import { HouseInspectionError } from "./house-game-access.js";
import { readHouseGameResults } from "./house-game-results.js";
import { readHouseGameRetrospective } from "./house-game-retrospective.js";
import { getPostgameHighlights } from "./postgame-highlights.js";
import { getPublicPostgameMedia } from "./postgame-media.js";
import { buildCompletedGameAlliancesPlaybackProjection } from "./public-alliance-read-model.js";
import {
  buildCompletedWatchIntelligencePlaybackProjection,
  evaluateCompletedWatchIntelligenceProjection,
} from "./public-watch-intelligence.js";
import { readWerewolfLiveView } from "./werewolf-games.js";
import { readWerewolfLobby } from "./werewolf-lobbies.js";
import { resolveTrustedBundledPersonaFile } from "./visual-game-assets.js";
import {
  buildCompletedWerewolfMediaProjection,
  buildCompletedWerewolfPresentationProjection,
  buildCompletedWerewolfWatchPositionsProjection,
  buildCompletedWerewolfWatchProjection,
  parseCachedWerewolfCharacterRef,
  resolvePublicWerewolfCharacter,
} from "./werewolf-presentation.js";
import { buildCompletedWerewolfDecisionsProjection } from "./werewolf-decisions.js";
import { buildCompletedWerewolfThinkingProjection } from "./werewolf-thinking.js";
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
  buildAndWriteCompletedGameViewProjection,
  buildPublicGameEntryMetadata,
  mergeCompletedGameViewMapProjection,
  PROJECTION_KEYS,
  readCompletedGameViewProjection,
  writeCompletedGameViewProjection,
  type CompletedGameViewName,
  type PublicProjectionStore,
} from "./public-read-projections.js";
import {
  buildAndWritePublicNonCompletedGameViewToStore,
  isCacheableCompletedEpisodePreview,
  isCacheableCompletedGameResults,
  isCacheableCompletedPostgameMediaStatus,
  isCacheableIdlePublicNonCompletedGame,
  mergePublicNonCompletedCardPortraitsToStore,
  purgePublicNonCompletedGameProjections,
  readPublicNonCompletedCardPortraitsFromStore,
  withGameProjectionLock,
  writeCompletedGameIdIndexToStore,
  writePublicNonCompletedGameEntryToStore,
} from "./public-game-projections.js";
import { storeImage, type StoredPayload } from "./payload-storage.js";

export type WarmableGameRow = typeof schema.games.$inferSelect;
export type PreloadedEpisodeCast = Awaited<ReturnType<typeof readEpisodeCast>> extends Map<string, infer T>
  ? T
  : never;

export interface CompletedGameWarmCounts {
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
}

export function createEmptyCompletedGameWarmCounts(): CompletedGameWarmCounts {
  return {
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
  };
}

export function addCompletedGameWarmCounts(
  target: CompletedGameWarmCounts,
  delta: CompletedGameWarmCounts,
): void {
  for (const key of Object.keys(delta) as Array<keyof CompletedGameWarmCounts>) {
    target[key] += delta[key];
  }
}

export interface WarmCompletedGameOptions {
  store: PublicProjectionStore;
  preloadedEpisode?: EpisodePresentation;
  preloadedCast?: PreloadedEpisodeCast;
  /** When true, caller already wrote completed game entry + id-index under lock. */
  skipEntryWrite?: boolean;
  /** When true (live `game_completed` path), isolate per-view errors so core refreshes still succeed. */
  bestEffort?: boolean;
}

export async function warmCompletedGameProjections(
  db: DrizzleDB,
  game: WarmableGameRow,
  options: WarmCompletedGameOptions,
): Promise<CompletedGameWarmCounts> {
  const counts = createEmptyCompletedGameWarmCounts();
  const { store } = options;
  if (store.backend === "disabled" || game.status !== "completed" || Boolean(game.hiddenAt) || !isOrdinaryGameKind(game.gameKind)) {
    return counts;
  }
  const storeOptions = { store };
  const runStep = async (label: string, fn: () => Promise<void>) => {
    if (!options.bestEffort) {
      await fn();
      return;
    }
    try {
      await fn();
    } catch (error) {
      console.warn(
        `[public-projections] Best-effort view warm failed for ${game.slug}/${label}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  if (!options.skipEntryWrite) {
    const entryWritten = await withGameProjectionLock(db, game.id, async (tx) => {
      const entry = await buildPublicGameEntryMetadata(tx, game.id);
      if (!entry || !entry.isCompletedPublic) return false;
      await Promise.all([
        store.put(PROJECTION_KEYS.completedGameEntry(entry.snapshot.slug), JSON.stringify(entry.snapshot)),
        writeCompletedGameIdIndexToStore(store, entry.gameRow),
        purgePublicNonCompletedGameProjections(store, {
          gameId: entry.gameRow.id,
          gameSlug: entry.snapshot.slug,
          bestEffort: true,
        }),
      ]);
      return true;
    });
    if (entryWritten) {
      counts.entriesWritten += 1;
    }
  }

  const visualArtifactIdsToWarm = new Set<string>();

  if (game.gameKind === "influence") {
    await runStep("detail", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "detail",
        async (readDb) => {
          const built = await buildInfluenceGameDetailProjection(readDb, game);
          if (built.shouldCache) counts.detailsWritten += 1;
          return built;
        },
        storeOptions,
      );
    });

    await runStep("alliances", async () => {
      const builtAlliances = await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "alliances-playback",
        async (readDb) => {
          const built = await buildCompletedGameAlliancesPlaybackProjection(readDb, game.id);
          if (built.shouldCache) counts.alliancesWritten += 1;
          return built;
        },
        storeOptions,
      );
      if (builtAlliances) {
        await writeCompletedGameViewProjection(
          db,
          game,
          "alliances",
          builtAlliances.unfilteredResult,
          storeOptions,
        );
      }
    });

    await runStep("watch-intelligence", async () => {
      const builtIntel = await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "watch-intelligence-playback",
        async (readDb) => {
          const built = await buildCompletedWatchIntelligencePlaybackProjection(readDb, game.id);
          if (built.shouldCache) counts.watchIntelligenceWritten += 1;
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
    });

    await runStep("transcript", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "transcript",
        async (readDb) => {
          const built = await buildCompletedInfluenceTranscriptProjection(readDb, game);
          if (built.shouldCache) counts.transcriptsWritten += 1;
          return built;
        },
        storeOptions,
      );
    });

    await runStep("presentation", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "presentation",
        async (readDb) => {
          const built = await readGamePresentation(readDb, game.id, 0);
          const shouldCache = await isCompletedGameAudioSettled(readDb, game);
          if (shouldCache) counts.presentationsWritten += 1;
          return { payload: built, shouldCache };
        },
        storeOptions,
      );
    });

    await runStep("highlights", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "highlights",
        async (readDb) => {
          const built = await getPostgameHighlights(readDb, game.id);
          const shouldCache = built.ok || built.status === "unavailable";
          if (shouldCache) counts.highlightsWritten += 1;
          return { payload: built, shouldCache };
        },
        storeOptions,
      );
    });

    await runStep("postgame-analysis", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "postgame-analysis",
        async (readDb) => {
          const built = await buildCompletedPostgameAnalysisProjection(readDb, game.id);
          if (built.shouldCache) counts.postgameAnalysisWritten += 1;
          return built;
        },
        storeOptions,
      );
    });

    for (const presentationOnly of [false, true] as const) {
      const frameView: CompletedGameViewName = presentationOnly
        ? "replay-frames-presentation"
        : "replay-frames-full";
      await runStep(frameView, async () => {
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
            if (shouldCache) counts.replayFramesWritten += 1;
            return { payload: built, shouldCache };
          },
          storeOptions,
        );
      });
    }

    await runStep("visual", async () => {
      const builtVisual = await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "visual",
        async (readDb) => {
          const built = await buildCompletedInfluenceVisualProjection(readDb, game);
          counts.visualsWritten += 1;
          return { payload: built, shouldCache: true };
        },
        storeOptions,
      );
      if (builtVisual) {
        for (const artifactId of collectInfluenceVisualArtifactIds(builtVisual)) {
          visualArtifactIdsToWarm.add(artifactId);
        }
      }
    });
  }

  await runStep("season-receipts", async () => {
    await buildAndWriteCompletedGameViewProjection(
      db,
      game,
      "season-receipts",
      async (readDb) => {
        const built = await buildCompletedSeasonReceiptsProjection(readDb, game);
        if (built.shouldCache) counts.seasonReceiptsWritten += 1;
        return built;
      },
      storeOptions,
    );
  });

  await runStep("results", async () => {
    await buildAndWriteCompletedGameViewProjection(
      db,
      game,
      "results",
      async (readDb) => {
        const built = await readHouseGameResults(readDb, game.id);
        const shouldCache = isCacheableCompletedGameResults(
          built as { ok: boolean; status?: string; retrospective?: { status?: string } },
        );
        if (shouldCache) counts.resultsWritten += 1;
        return { payload: built, shouldCache };
      },
      storeOptions,
    );
  });

  await runStep("retrospective", async () => {
    try {
      const retro = await readHouseGameRetrospective(db, { gameIdOrSlug: game.id });
      if (
        retro.pollCursor === null
        && (retro.progress.status === "completed" || retro.progress.status === "unavailable")
      ) {
        await writeCompletedGameViewProjection(db, game, "retrospective", retro, storeOptions);
        counts.retrospectivesWritten += 1;
      }
    } catch (error) {
      if (!(error instanceof HouseInspectionError)) throw error;
    }
  });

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
    await runStep(view, async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        view,
        async (readDb) => {
          const built = await buildCompletedGameAudioViewProjection(readDb, game, spec.audience, spec.thinking);
          if (built.shouldCache) counts.audioViewsWritten += 1;
          return built;
        },
        storeOptions,
      );
    });
  }

  await runStep("media", async () => {
    await buildAndWriteCompletedGameViewProjection(
      db,
      game,
      "media",
      async (readDb) => {
        const built = await getPublicPostgameMedia(readDb, game.id);
        const shouldCache = isCacheableCompletedPostgameMediaStatus(built.status);
        if (shouldCache) counts.mediaWritten += 1;
        return { payload: built, shouldCache };
      },
      storeOptions,
    );
  });

  await runStep("assets", async () => {
    await buildAndWriteCompletedGameViewProjection(
      db,
      game,
      "assets",
      async (readDb) => {
        const built = await buildCompletedGameAssetsProjection(readDb, game.id);
        counts.assetsWritten += 1;
        return { payload: built, shouldCache: true };
      },
      storeOptions,
    );
  });

  await runStep("episode", async () => {
    await buildAndWriteCompletedGameViewProjection(
      db,
      game,
      "episode",
      async (readDb) => {
        const built = await readEpisodePreview(readDb, game);
        const shouldCache = isCacheableCompletedEpisodePreview(built);
        if (shouldCache) counts.episodesWritten += 1;
        return { payload: built, shouldCache };
      },
      storeOptions,
    );
  });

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
    await runStep(spec.view, async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        spec.view,
        async (readDb) => {
          const built = await readHouseCuts(readDb, game.id, spec.audience);
          const shouldCache = Boolean(built && built.status !== "pending");
          if (shouldCache) counts.cutsWritten += 1;
          return { payload: built, shouldCache, additionalViews: spec.aliases };
        },
        storeOptions,
      );
    });
  }

  if (game.gameKind === "werewolf") {
    await runStep("werewolf-lobby", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "werewolf-lobby",
        async (readDb) => {
          const lobby = await readWerewolfLobby(readDb, game.id);
          counts.werewolfLobbiesWritten += 1;
          return { payload: lobby, shouldCache: true };
        },
        storeOptions,
      );
    });

    for (const audience of ["mystery", "omniscient"] as const) {
      const viewName: CompletedGameViewName =
        audience === "omniscient" ? "werewolf-view-omniscient" : "werewolf-view-mystery";
      if (game.startedAt) {
        await runStep(viewName, async () => {
          await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            viewName,
            async (readDb) => {
              if (!(await isCompletedGameAudioSettled(readDb, game))) {
                return { payload: null, shouldCache: false };
              }
              const { view, voteProgress } = await readWerewolfLiveView(readDb, game.id, audience, false, game.config);
              counts.werewolfViewsWritten += 1;
              return {
                payload: { slug: game.slug, status: game.status, latestCursor: view.cursor, view, voteProgress },
                shouldCache: true,
              };
            },
            storeOptions,
          );
        });

        const presView: CompletedGameViewName =
          audience === "omniscient"
            ? "werewolf-presentation-omniscient"
            : "werewolf-presentation-mystery";
        await runStep(presView, async () => {
          await buildAndWriteCompletedGameViewProjection(
            db,
            game,
            presView,
            async (readDb) => {
              const built = await buildCompletedWerewolfPresentationProjection(readDb, game.id, audience);
              if (built.shouldCache) counts.werewolfPresentationsWritten += 1;
              return built;
            },
            storeOptions,
          );
        });
      }

      const watchView: CompletedGameViewName =
        audience === "omniscient" ? "werewolf-watch-omniscient" : "werewolf-watch-mystery";
      await runStep(watchView, async () => {
        await buildAndWriteCompletedGameViewProjection(
          db,
          game,
          watchView,
          async (readDb) => {
            const built = await buildCompletedWerewolfWatchProjection(readDb, game.id, audience);
            if (built.shouldCache) counts.werewolfWatchWritten += 1;
            return built;
          },
          storeOptions,
        );
      });

      const decisionsView: CompletedGameViewName =
        audience === "omniscient" ? "werewolf-decisions-omniscient" : "werewolf-decisions-mystery";
      await runStep(decisionsView, async () => {
        await buildAndWriteCompletedGameViewProjection(
          db,
          game,
          decisionsView,
          async (readDb) => {
            const built = await buildCompletedWerewolfDecisionsProjection(readDb, game.id, audience);
            if (built.shouldCache) counts.werewolfDecisionsWritten += 1;
            return built;
          },
          storeOptions,
        );
      });
    }

    await runStep("werewolf-media", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "werewolf-media",
        async (readDb) => {
          const built = await buildCompletedWerewolfMediaProjection(readDb, game.id);
          if (built.shouldCache) counts.werewolfMediaWritten += 1;
          return built;
        },
        storeOptions,
      );
    });

    await runStep("werewolf-watch-positions", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "werewolf-watch-positions",
        async (readDb) => {
          const built = await buildCompletedWerewolfWatchPositionsProjection(readDb, game.id);
          if (built.shouldCache) counts.werewolfWatchPositionsWritten += 1;
          return built;
        },
        storeOptions,
      );
    });

    await runStep("werewolf-thinking-omniscient", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "werewolf-thinking-omniscient",
        async (readDb) => {
          const built = await buildCompletedWerewolfThinkingProjection(readDb, game.id);
          if (built.shouldCache) counts.werewolfThinkingWritten += 1;
          return built;
        },
        storeOptions,
      );
    });
  }

  const [episode, gameCast] = await Promise.all([
    options.preloadedEpisode
      ? Promise.resolve(options.preloadedEpisode)
      : readEpisodePresentations(db, [game]).then((m) => m.get(game.id)),
    options.preloadedCast
      ? Promise.resolve(options.preloadedCast)
      : readEpisodeCast(db, [game]).then((m) => m.get(game.id) ?? []),
  ]);

  const openingCast = gameCast.slice(0, 4);
  if (openingCast.length > 0) {
    await runStep("card-portraits", async () => {
      const openingCastById = new Map(openingCast.map((member) => [member.id, member]));
      const openingIds = openingCast.map((member) => member.id);
      const [originalSeatRows, originalCutoutSigById] = await Promise.all([
        game.gameKind === "influence"
          ? db
              .select({ id: schema.gamePlayers.id, persona: schema.gamePlayers.persona })
              .from(schema.gamePlayers)
              .where(
                and(
                  eq(schema.gamePlayers.gameId, game.id),
                  inArray(schema.gamePlayers.id, openingIds),
                ),
              )
          : Promise.resolve([]),
        readGameCardCutoutSourceSignatures(db, game, openingIds),
      ]);
      const originalSeatPersonaById = new Map(originalSeatRows.map((row) => [row.id, row.persona]));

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
            const freshCast = ((await readEpisodeCast(tx, [game])).get(game.id) ?? []).slice(0, 4);
            const freshCastById = new Map(freshCast.map((m) => [m.id, m]));
            const hasCutoutEntry = Object.keys(nextEntries).some((key) => key.startsWith("cutout:"));
            const [freshSeatRows, freshCutoutSigById] = hasCutoutEntry
              ? await Promise.all([
                  game.gameKind === "influence"
                    ? tx
                        .select({ id: schema.gamePlayers.id, persona: schema.gamePlayers.persona })
                        .from(schema.gamePlayers)
                        .where(
                          and(
                            eq(schema.gamePlayers.gameId, game.id),
                            inArray(schema.gamePlayers.id, openingIds),
                          ),
                        )
                    : Promise.resolve([]),
                  readGameCardCutoutSourceSignatures(tx, game, openingIds),
                ])
              : [[], new Map<string, string>()];
            const freshSeatPersonaById = new Map(freshSeatRows.map((row) => [row.id, row.persona]));

            for (const [key, value] of Object.entries(nextEntries)) {
              if (Object.hasOwn(merged, key)) {
                if (merged[key] !== null || value === null) continue;
              }
              const sep = key.indexOf(":");
              const kind = key.slice(0, sep) as "portrait" | "cutout";
              const memberId = key.slice(sep + 1);
              const originalMember = openingCastById.get(memberId);
              const freshMember = freshCastById.get(memberId);
              if (
                !originalMember
                || !freshMember
                || freshMember.name !== originalMember.name
                || freshMember.avatarUrl !== originalMember.avatarUrl
                || freshMember.personaKey !== originalMember.personaKey
              ) {
                continue;
              }
              if (kind === "cutout") {
                const originalSig = originalCutoutSigById.get(memberId);
                const freshSig = freshCutoutSigById.get(memberId);
                if (originalSig === undefined || freshSig !== originalSig) {
                  continue;
                }
                if (game.gameKind === "influence") {
                  const originalPersona = originalSeatPersonaById.get(memberId);
                  const freshPersona = freshSeatPersonaById.get(memberId);
                  if (originalPersona === undefined || freshPersona !== originalPersona) {
                    continue;
                  }
                }
              }
              if (value === null) {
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
        if (written) counts.cardPortraitMaps += 1;
      }
    });
  }

  const werewolfCast =
    game.gameKind === "werewolf"
      ? (episode?.cast.length ? episode.cast : gameCast)
      : [];
  if (werewolfCast.length > 0) {
    await runStep("werewolf-characters", async () => {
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
                  const parsedExisting = parseCachedWerewolfCharacterRef(current[imageKind]);
                  const existingBundled =
                    parsedExisting.status === "valid"
                    && "kind" in parsedExisting.ref
                    && parsedExisting.ref.kind === "bundled"
                      ? parsedExisting.ref
                      : null;
                  const existingBundledTrusted = existingBundled
                    ? await resolveTrustedBundledPersonaFile(existingBundled.file, imageKind)
                    : null;
                  const valueIsBundled =
                    value !== null
                    && typeof value === "object"
                    && "kind" in value
                    && (value as { kind?: unknown }).kind === "bundled"
                    && "file" in value
                    && typeof (value as { file?: unknown }).file === "string";
                  const needsBundledHeal =
                    existingBundled !== null
                    && (
                      existingBundled.file.startsWith("file://")
                      || existingBundledTrusted?.status === "untrusted"
                      || !valueIsBundled
                      || existingBundled.file !== (value as { file: string }).file
                    );
                  if (parsedExisting.status !== "malformed" && !needsBundledHeal && (parsedExisting.status !== "negative" || value === null)) continue;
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
        if (written) counts.werewolfCharMaps += 1;
      }
    });
  }

  if (game.gameKind === "influence") {
    await runStep("visual-artifacts", async () => {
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
          .where(
            and(
              eq(schema.visualArtifacts.gameId, game.id),
              inArray(schema.visualArtifacts.id, [...visualArtifactIdsToWarm]),
            ),
          );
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
          counts.visualArtifactMaps += 1;
          if (coverArtifactId && artifactPointers[coverArtifactId]) {
            counts.coverArtifacts += 1;
          }
        }
      }
    });
  }

  return counts;
}

/**
 * Rebuilds ONLY the requested subset of completed-game S3 views in place
 * (used by targeted postgame `game_changed` refreshes from trailer, episode,
 * house-cut, retrospective, and asset workers) so immutable replay views
 * (`transcript`, `presentation`, `visual`, `replay-frames-*`, etc.) remain hot.
 */
export async function warmTargetedCompletedGameViews(
  db: DrizzleDB,
  game: WarmableGameRow,
  views: readonly CompletedGameViewName[],
  options: { store: PublicProjectionStore; bestEffort?: boolean },
): Promise<string[]> {
  const { store } = options;
  if (store.backend === "disabled" || game.status !== "completed" || Boolean(game.hiddenAt) || !isOrdinaryGameKind(game.gameKind)) {
    return [];
  }
  const viewSet = new Set(views);
  const storeOptions = { store };
  const updated: string[] = [];

  const runView = async (label: string, fn: () => Promise<void>) => {
    if (!options.bestEffort) {
      await fn();
      return;
    }
    try {
      await fn();
    } catch (error) {
      console.warn(
        `[public-projections] Best-effort targeted view warm failed for ${game.slug}/${label}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  if (viewSet.has("media")) {
    await runView("media", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "media",
        async (readDb) => {
          const built = await getPublicPostgameMedia(readDb, game.id);
          const shouldCache = isCacheableCompletedPostgameMediaStatus(built.status);
          if (shouldCache) updated.push(PROJECTION_KEYS.completedGameView(game.slug, "media"));
          return { payload: built, shouldCache };
        },
        storeOptions,
      );
    });
  }

  if (viewSet.has("episode")) {
    await runView("episode", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "episode",
        async (readDb) => {
          const built = await readEpisodePreview(readDb, game);
          const shouldCache = isCacheableCompletedEpisodePreview(built);
          if (shouldCache) updated.push(PROJECTION_KEYS.completedGameView(game.slug, "episode"));
          return { payload: built, shouldCache };
        },
        storeOptions,
      );
    });
  }

  if (viewSet.has("detail") && game.gameKind === "influence") {
    await runView("detail", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "detail",
        async (readDb) => {
          const built = await buildInfluenceGameDetailProjection(readDb, game);
          if (built.shouldCache) updated.push(PROJECTION_KEYS.completedGameView(game.slug, "detail"));
          return built;
        },
        storeOptions,
      );
    });
  }

  if (viewSet.has("postgame-analysis") && game.gameKind === "influence") {
    await runView("postgame-analysis", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "postgame-analysis",
        async (readDb) => {
          const built = await buildCompletedPostgameAnalysisProjection(readDb, game.id);
          if (built.shouldCache) {
            updated.push(PROJECTION_KEYS.completedGameView(game.slug, "postgame-analysis"));
          }
          return built;
        },
        storeOptions,
      );
    });
  }

  if (viewSet.has("werewolf-lobby") && game.gameKind === "werewolf") {
    await runView("werewolf-lobby", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "werewolf-lobby",
        async (readDb) => {
          const lobby = await readWerewolfLobby(readDb, game.id);
          updated.push(PROJECTION_KEYS.completedGameView(game.slug, "werewolf-lobby"));
          return { payload: lobby, shouldCache: true };
        },
        storeOptions,
      );
    });
  }

  if (viewSet.has("assets")) {
    await runView("assets", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "assets",
        async (readDb) => {
          const built = await buildCompletedGameAssetsProjection(readDb, game.id);
          updated.push(PROJECTION_KEYS.completedGameView(game.slug, "assets"));
          return { payload: built, shouldCache: true };
        },
        storeOptions,
      );
    });
  }

  if (
    viewSet.has("cuts-default")
    || viewSet.has("cuts-public")
    || viewSet.has("cuts-mystery")
    || viewSet.has("cuts-omniscient")
  ) {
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
      if (!viewSet.has(spec.view) && !spec.aliases.some((a) => viewSet.has(a))) continue;
      await runView(spec.view, async () => {
        await buildAndWriteCompletedGameViewProjection(
          db,
          game,
          spec.view,
          async (readDb) => {
            const built = await readHouseCuts(readDb, game.id, spec.audience);
            const shouldCache = Boolean(built && built.status !== "pending");
            if (shouldCache) {
              updated.push(PROJECTION_KEYS.completedGameView(game.slug, spec.view));
              for (const alias of spec.aliases) {
                updated.push(PROJECTION_KEYS.completedGameView(game.slug, alias));
              }
            }
            return { payload: built, shouldCache, additionalViews: spec.aliases };
          },
          storeOptions,
        );
      });
    }
  }

  if (viewSet.has("results")) {
    await runView("results", async () => {
      await buildAndWriteCompletedGameViewProjection(
        db,
        game,
        "results",
        async (readDb) => {
          const built = await readHouseGameResults(readDb, game.id);
          const shouldCache = isCacheableCompletedGameResults(
            built as { ok: boolean; status?: string; retrospective?: { status?: string } },
          );
          if (shouldCache) updated.push(PROJECTION_KEYS.completedGameView(game.slug, "results"));
          return { payload: built, shouldCache };
        },
        storeOptions,
      );
    });
  }

  if (viewSet.has("retrospective")) {
    await runView("retrospective", async () => {
      try {
        const retro = await readHouseGameRetrospective(db, { gameIdOrSlug: game.id });
        if (
          retro.pollCursor === null
          && (retro.progress.status === "completed" || retro.progress.status === "unavailable")
        ) {
          await writeCompletedGameViewProjection(db, game, "retrospective", retro, storeOptions);
          updated.push(PROJECTION_KEYS.completedGameView(game.slug, "retrospective"));
        }
      } catch (error) {
        if (!(error instanceof HouseInspectionError)) throw error;
      }
    });
  }

  return updated;
}

/**
 * Warms the dedicated `games/public-entries/*` S3 projections (entry metadata,
 * UUID pointer, page view (`werewolf-lobby` or `detail`), and opening-cast card
 * portraits) for an idle public non-completed game (`status === "waiting" | "cancelled"`).
 */
export async function warmIdlePublicNonCompletedGameProjections(
  db: DrizzleDB,
  game: WarmableGameRow,
  options: {
    store: PublicProjectionStore;
    preloadedCast?: PreloadedEpisodeCast;
    skipEntryWrite?: boolean;
    skipCardPortraits?: boolean;
    bestEffort?: boolean;
  },
): Promise<{ entryWritten: boolean; viewWritten: boolean; cardPortraitMapWritten: boolean }> {
  const { store } = options;
  if (store.backend === "disabled" || !isCacheableIdlePublicNonCompletedGame(game)) {
    return { entryWritten: false, viewWritten: false, cardPortraitMapWritten: false };
  }

  const runStep = async (label: string, fn: () => Promise<void>) => {
    if (!options.bestEffort) {
      await fn();
      return;
    }
    try {
      await fn();
    } catch (error) {
      console.warn(
        `[public-projections] Best-effort idle warm step "${label}" failed for ${game.slug}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  let entryWritten = false;
  if (!options.skipEntryWrite) {
    await runStep("entry", async () => {
      entryWritten = await withGameProjectionLock(db, game.id, async (tx) => {
        const entry = await buildPublicGameEntryMetadata(tx, game.id);
        if (!entry || !entry.isIdlePublicNonCompleted) return false;
        return writePublicNonCompletedGameEntryToStore(store, entry.snapshot, entry.gameRow);
      });
    });
  }

  let viewWritten = false;
  if (game.gameKind === "werewolf") {
    await runStep("werewolf-lobby", async () => {
      await buildAndWritePublicNonCompletedGameViewToStore(
        db,
        store,
        game,
        "werewolf-lobby",
        async (readDb, freshGame) => {
          const lobby = await readWerewolfLobby(readDb, freshGame.id);
          const shouldCache =
            !lobby.episode
            || (lobby.episode.status !== "queued" && lobby.episode.status !== "generating");
          return { payload: lobby, shouldCache };
        },
        {
          onWritten: () => {
            viewWritten = true;
          },
        },
      );
    });
  } else if (game.gameKind === "influence") {
    await runStep("detail", async () => {
      await buildAndWritePublicNonCompletedGameViewToStore(
        db,
        store,
        game,
        "detail",
        (readDb, freshGame) => buildInfluenceGameDetailProjection(readDb, freshGame),
        {
          onWritten: () => {
            viewWritten = true;
          },
        },
      );
    });
  }

  let cardPortraitMapWritten = false;
  if (!options.skipCardPortraits) {
    await runStep("card-portraits", async () => {
      const gameCast = options.preloadedCast ?? ((await readEpisodeCast(db, [game])).get(game.id) ?? []);
      const openingCast = gameCast.slice(0, 4);
      if (openingCast.length === 0) return;
      const openingCastById = new Map(openingCast.map((member) => [member.id, member]));
      const openingIds = openingCast.map((member) => member.id);
      const [originalSeatRows, originalArtSigById] = await Promise.all([
        game.gameKind === "influence"
          ? db
              .select({ id: schema.gamePlayers.id, persona: schema.gamePlayers.persona })
              .from(schema.gamePlayers)
              .where(
                and(
                  eq(schema.gamePlayers.gameId, game.id),
                  inArray(schema.gamePlayers.id, openingIds),
                ),
              )
          : Promise.resolve([]),
        readGameCardCutoutSourceSignatures(db, game, openingIds),
      ]);
      const originalSeatPersonaById = new Map(originalSeatRows.map((row) => [row.id, row.persona]));

      const existingEnvelope = await readPublicNonCompletedCardPortraitsFromStore<
        Record<string, StoredPayload<Buffer> | null>
      >(store, game.slug);
      const existingPayload = existingEnvelope?.payload ?? {};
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
        cardPortraitMapWritten = await mergePublicNonCompletedCardPortraitsToStore<StoredPayload<Buffer> | null>(
          db,
          store,
          game,
          async (existing, tx) => {
            const [freshGame] = await tx
              .select({
                id: schema.games.id,
                slug: schema.games.slug,
                seasonId: schema.games.seasonId,
                gameKind: schema.games.gameKind,
                status: schema.games.status,
              })
              .from(schema.games)
              .where(eq(schema.games.id, game.id))
              .limit(1);
            if (!freshGame || freshGame.status !== game.status) {
              return null;
            }
            let changed = false;
            const merged: Record<string, StoredPayload<Buffer> | null> = { ...existing };
            const freshCast = ((await readEpisodeCast(tx, [freshGame])).get(game.id) ?? []).slice(0, 4);
            const freshCastById = new Map(freshCast.map((member) => [member.id, member]));
            const hasCutoutEntry = Object.keys(nextEntries).some((key) => key.startsWith("cutout:"));
            const [freshSeatRows, freshArtSigById] = hasCutoutEntry
              ? await Promise.all([
                  game.gameKind === "influence"
                    ? tx
                        .select({ id: schema.gamePlayers.id, persona: schema.gamePlayers.persona })
                        .from(schema.gamePlayers)
                        .where(
                          and(
                            eq(schema.gamePlayers.gameId, game.id),
                            inArray(schema.gamePlayers.id, openingIds),
                          ),
                        )
                    : Promise.resolve([]),
                  readGameCardCutoutSourceSignatures(tx, freshGame, openingIds),
                ])
              : [[], new Map<string, string>()];
            const freshSeatPersonaById = new Map(freshSeatRows.map((row) => [row.id, row.persona]));

            for (const [key, value] of Object.entries(nextEntries)) {
              if (Object.hasOwn(merged, key)) {
                if (merged[key] !== null || value === null) continue;
              }
              const sep = key.indexOf(":");
              const kind = key.slice(0, sep) as "portrait" | "cutout";
              const memberId = key.slice(sep + 1);
              const originalMember = openingCastById.get(memberId);
              const freshMember = freshCastById.get(memberId);
              if (
                !originalMember
                || !freshMember
                || freshMember.name !== originalMember.name
                || freshMember.avatarUrl !== originalMember.avatarUrl
                || freshMember.personaKey !== originalMember.personaKey
              ) {
                continue;
              }
              if (kind === "cutout") {
                const originalSig = originalArtSigById.get(memberId);
                const freshSig = freshArtSigById.get(memberId);
                if (originalSig === undefined || freshSig !== originalSig) {
                  continue;
                }
                if (game.gameKind === "influence") {
                  const originalPersona = originalSeatPersonaById.get(memberId);
                  const freshPersona = freshSeatPersonaById.get(memberId);
                  if (originalPersona === undefined || freshPersona !== originalPersona) {
                    continue;
                  }
                }
              }
              if (value === null) {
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
        );
      }
    });
  }

  return { entryWritten, viewWritten, cardPortraitMapWritten };
}
