import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db/index.js";

export interface LegacyPuzzlerGameInventoryItem {
  gameId: string;
  slug: string;
  status: string;
  createdAt: string;
  versionDigest: string | null;
  competitionId: string | null;
  competitionSlug: string | null;
  competitionTitle: string | null;
  matchStatus: string | null;
  eventHead: number | null;
}

export interface LegacyPuzzlerRetireScope {
  gameIds?: readonly string[];
  createdBefore?: string;
  allLegacyPuzzler?: boolean;
  pruneEmptyCompetitions?: boolean;
}

export interface LegacyPuzzlerRetireOptions extends LegacyPuzzlerRetireScope {
  apply: boolean;
  expectedGames?: number;
}

export interface LegacyPuzzlerRetireSummary {
  ok: true;
  applied: boolean;
  dryRun: boolean;
  scope: {
    gameIds: string[];
    createdBefore: string | null;
    allLegacyPuzzler: boolean;
    pruneEmptyCompetitions: boolean;
  };
  matchedGames: LegacyPuzzlerGameInventoryItem[];
  allPuzzlerGameCount: number;
  retiredGameIds: string[];
  prunedVersionDigests: string[];
  prunedCompetitionIds: string[];
}

export class LegacyPuzzlerRetireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyPuzzlerRetireError";
  }
}

function normalizeGameIds(gameIds?: readonly string[]): string[] {
  if (!gameIds || gameIds.length === 0) return [];
  const normalized = new Set<string>();
  for (const raw of gameIds) {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new LegacyPuzzlerRetireError("--game-id requires a non-empty game ID");
    }
    normalized.add(trimmed);
  }
  return Array.from(normalized);
}

function normalizeCreatedBefore(createdBefore?: string): string | null {
  if (createdBefore === undefined) return null;
  const trimmed = createdBefore.trim();
  const parsedMs = Date.parse(trimmed);
  if (!trimmed || !Number.isFinite(parsedMs)) {
    throw new LegacyPuzzlerRetireError("--created-before must be a valid ISO-8601 timestamp");
  }
  return new Date(parsedMs).toISOString();
}

async function listPuzzlerInventory(
  db: Pick<DrizzleDB, "select">,
  filter?: { gameIds?: string[]; createdBefore?: string | null },
): Promise<LegacyPuzzlerGameInventoryItem[]> {
  const predicates = [eq(schema.games.gameKind, "puzzler")];
  if (filter?.gameIds && filter.gameIds.length > 0) {
    predicates.push(inArray(schema.games.id, filter.gameIds));
  }
  if (filter?.createdBefore) {
    predicates.push(lt(schema.games.createdAt, filter.createdBefore));
  }

  const rows = await db
    .select({
      gameId: schema.games.id,
      slug: schema.games.slug,
      status: schema.games.status,
      createdAt: schema.games.createdAt,
      versionDigest: schema.puzzlerMatches.versionDigest,
      matchStatus: schema.puzzlerMatches.status,
      eventHead: schema.puzzlerMatches.head,
      competitionId: schema.competitions.id,
      competitionSlug: schema.competitions.slug,
      competitionTitle: schema.competitions.title,
    })
    .from(schema.games)
    .leftJoin(schema.puzzlerMatches, eq(schema.puzzlerMatches.gameId, schema.games.id))
    .leftJoin(
      schema.competitionVersions,
      eq(schema.competitionVersions.digest, schema.puzzlerMatches.versionDigest),
    )
    .leftJoin(
      schema.competitions,
      eq(schema.competitions.id, schema.competitionVersions.competitionId),
    )
    .where(and(...predicates))
    .orderBy(asc(schema.games.createdAt), asc(schema.games.id));

  return rows.map((row) => ({
    gameId: row.gameId,
    slug: row.slug,
    status: row.status,
    createdAt: row.createdAt,
    versionDigest: row.versionDigest ?? null,
    competitionId: row.competitionId ?? null,
    competitionSlug: row.competitionSlug ?? null,
    competitionTitle: row.competitionTitle ?? null,
    matchStatus: row.matchStatus ?? null,
    eventHead: row.eventHead ?? null,
  }));
}

/**
 * Inspect or retire explicitly scoped legacy Puzzler matches (`game_kind = 'puzzler'` only).
 *
 * - Never touches Influence or Werewolf rows (and fails closed if a requested `--game-id`
 *   belongs to another game kind).
 * - Never deletes anything unless `apply: true`, an explicit scope (`gameIds`, `createdBefore`,
 *   or `allLegacyPuzzler`) is supplied, and `expectedGames` matches the exact target inventory
 *   inside the transaction.
 * - Preserves unrelated Puzzler competitions/versions/matches; only prunes competitions/versions
 *   when `pruneEmptyCompetitions` (or `allLegacyPuzzler`) is requested and zero surviving matches
 *   reference them.
 */
export async function retireLegacyPuzzlerMatches(
  db: DrizzleDB,
  options: LegacyPuzzlerRetireOptions,
): Promise<LegacyPuzzlerRetireSummary> {
  const gameIds = normalizeGameIds(options.gameIds);
  const createdBefore = normalizeCreatedBefore(options.createdBefore);
  const allLegacyPuzzler = options.allLegacyPuzzler === true;
  const pruneEmptyCompetitions = options.pruneEmptyCompetitions === true || allLegacyPuzzler;
  const hasExplicitScope = gameIds.length > 0 || createdBefore !== null || allLegacyPuzzler;

  if (options.apply) {
    if (!hasExplicitScope) {
      throw new LegacyPuzzlerRetireError(
        "Refusing --apply without an explicit scope (--game-id, --created-before, or --all-legacy-puzzler)",
      );
    }
    if (
      options.expectedGames === undefined
      || !Number.isSafeInteger(options.expectedGames)
      || options.expectedGames < 0
    ) {
      throw new LegacyPuzzlerRetireError(
        "Refusing --apply without --expected-games=<N> matching the reviewed --dry-run inventory",
      );
    }
  }

  return db.transaction(async (tx) => {
    if (gameIds.length > 0) {
      const nonPuzzlerRows = await tx
        .select({ id: schema.games.id, gameKind: schema.games.gameKind })
        .from(schema.games)
        .where(and(inArray(schema.games.id, gameIds), sql`${schema.games.gameKind} <> 'puzzler'`));
      if (nonPuzzlerRows.length > 0) {
        const list = nonPuzzlerRows.map((row) => `${row.id} (${row.gameKind})`).join(", ");
        throw new LegacyPuzzlerRetireError(
          `Refusing to target non-Puzzler games: ${list}`,
        );
      }
    }

    const allPuzzler = await listPuzzlerInventory(tx);
    const matchedGames = hasExplicitScope
      ? await listPuzzlerInventory(tx, {
          gameIds: gameIds.length > 0 ? gameIds : undefined,
          createdBefore,
        })
      : allPuzzler;

    const scopeSummary = {
      gameIds,
      createdBefore,
      allLegacyPuzzler,
      pruneEmptyCompetitions,
    };

    if (!options.apply) {
      return {
        ok: true,
        applied: false,
        dryRun: true,
        scope: scopeSummary,
        matchedGames,
        allPuzzlerGameCount: allPuzzler.length,
        retiredGameIds: [],
        prunedVersionDigests: [],
        prunedCompetitionIds: [],
      };
    }

    if (matchedGames.length !== options.expectedGames) {
      throw new LegacyPuzzlerRetireError(
        `Inventory mismatch: expected ${options.expectedGames} Puzzler game(s), found ${matchedGames.length} (${matchedGames.map((g) => g.gameId).join(", ") || "none"}). Run --dry-run first and verify the target inventory.`,
      );
    }

    const targetGameIds = matchedGames.map((row) => row.gameId);
    const candidateVersionDigests = new Set<string>(
      matchedGames.map((row) => row.versionDigest).filter((digest): digest is string => Boolean(digest)),
    );

    if (targetGameIds.length > 0) {
      const targetTracks = await tx
        .select({ id: schema.gameAudioTracks.id })
        .from(schema.gameAudioTracks)
        .where(inArray(schema.gameAudioTracks.gameId, targetGameIds));
      const targetTrackIds = targetTracks.map((row) => row.id);

      if (targetTrackIds.length > 0) {
        await tx
          .update(schema.gameAudioClips)
          .set({ activeVersionId: null })
          .where(inArray(schema.gameAudioClips.trackId, targetTrackIds));
      }
      await tx
        .update(schema.gameAudioTracks)
        .set({ predecessorId: null })
        .where(inArray(schema.gameAudioTracks.gameId, targetGameIds));
      await tx
        .delete(schema.audioClipRetakeJobs)
        .where(inArray(schema.audioClipRetakeJobs.gameId, targetGameIds));
      await tx
        .delete(schema.gameAudioTracks)
        .where(inArray(schema.gameAudioTracks.gameId, targetGameIds));

      // Clear trial build references to targeted games before deleting matches/games.
      await tx
        .update(schema.competitionBuilds)
        .set({ trialGameId: null })
        .where(inArray(schema.competitionBuilds.trialGameId, targetGameIds));

      await tx
        .delete(schema.puzzlerPackageJobs)
        .where(inArray(schema.puzzlerPackageJobs.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerPresentationFeedback)
        .where(inArray(schema.puzzlerPresentationFeedback.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerReplayJobs)
        .where(inArray(schema.puzzlerReplayJobs.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerPresenterSources)
        .where(inArray(schema.puzzlerPresenterSources.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerPresentationSources)
        .where(inArray(schema.puzzlerPresentationSources.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerPresentationPublications)
        .where(inArray(schema.puzzlerPresentationPublications.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerPresentationRevisions)
        .where(inArray(schema.puzzlerPresentationRevisions.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerResultMembers)
        .where(inArray(schema.puzzlerResultMembers.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerResults)
        .where(inArray(schema.puzzlerResults.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerQueries)
        .where(inArray(schema.puzzlerQueries.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerTurns)
        .where(inArray(schema.puzzlerTurns.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerFailures)
        .where(inArray(schema.puzzlerFailures.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerEvents)
        .where(inArray(schema.puzzlerEvents.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerSeats)
        .where(inArray(schema.puzzlerSeats.gameId, targetGameIds));
      await tx
        .delete(schema.puzzlerMatches)
        .where(inArray(schema.puzzlerMatches.gameId, targetGameIds));

      const targetAttempts = await tx
        .select({ id: schema.providerCallAttempts.id })
        .from(schema.providerCallAttempts)
        .where(inArray(schema.providerCallAttempts.gameId, targetGameIds));
      const targetAttemptIds = targetAttempts.map((row) => row.id);
      if (targetAttemptIds.length > 0) {
        await tx
          .update(schema.providerHealthStates)
          .set({ lastAttemptId: null })
          .where(inArray(schema.providerHealthStates.lastAttemptId, targetAttemptIds));
        await tx
          .update(schema.providerHealthEvents)
          .set({ attemptId: null })
          .where(inArray(schema.providerHealthEvents.attemptId, targetAttemptIds));
      }

      await tx
        .delete(schema.providerAttemptEvidenceOutbox)
        .where(inArray(schema.providerAttemptEvidenceOutbox.gameId, targetGameIds));
      await tx
        .delete(schema.providerCallAttempts)
        .where(inArray(schema.providerCallAttempts.gameId, targetGameIds));
      await tx
        .delete(schema.providerLogicalCalls)
        .where(inArray(schema.providerLogicalCalls.gameId, targetGameIds));
      await tx
        .delete(schema.gameProviderSpendEntries)
        .where(inArray(schema.gameProviderSpendEntries.gameId, targetGameIds));
      await tx
        .delete(schema.gameEvidenceManifestReads)
        .where(inArray(schema.gameEvidenceManifestReads.gameId, targetGameIds));
      await tx
        .delete(schema.gameEvidenceManifests)
        .where(inArray(schema.gameEvidenceManifests.gameId, targetGameIds));
      await tx
        .delete(schema.gameCognitiveArtifactReads)
        .where(inArray(schema.gameCognitiveArtifactReads.gameId, targetGameIds));
      await tx
        .delete(schema.gameCognitiveArtifacts)
        .where(inArray(schema.gameCognitiveArtifacts.gameId, targetGameIds));
      await tx
        .delete(schema.gamePromptReuseAppliedSources)
        .where(inArray(schema.gamePromptReuseAppliedSources.gameId, targetGameIds));
      await tx
        .delete(schema.gamePromptReuseRollups)
        .where(inArray(schema.gamePromptReuseRollups.gameId, targetGameIds));
      await tx
        .delete(schema.gameCostReconciliations)
        .where(inArray(schema.gameCostReconciliations.gameId, targetGameIds));
      await tx
        .delete(schema.gameCostAccountingAuditEvents)
        .where(inArray(schema.gameCostAccountingAuditEvents.gameId, targetGameIds));
      await tx
        .delete(schema.gameCostRollups)
        .where(inArray(schema.gameCostRollups.gameId, targetGameIds));
      await tx
        .delete(schema.renderJobs)
        .where(inArray(schema.renderJobs.gameId, targetGameIds));
      await tx
        .delete(schema.houseCutJobs)
        .where(inArray(schema.houseCutJobs.gameId, targetGameIds));
      await tx
        .delete(schema.productionMomentAnnotations)
        .where(inArray(schema.productionMomentAnnotations.gameId, targetGameIds));
      await tx
        .delete(schema.gameDiaryHighlightPublications)
        .where(inArray(schema.gameDiaryHighlightPublications.gameId, targetGameIds));
      await tx
        .delete(schema.gamePostgameMediaAuditEvents)
        .where(inArray(schema.gamePostgameMediaAuditEvents.gameId, targetGameIds));
      await tx
        .delete(schema.gamePostgameMedia)
        .where(inArray(schema.gamePostgameMedia.gameId, targetGameIds));
      await tx
        .delete(schema.visualMediaPublications)
        .where(inArray(schema.visualMediaPublications.gameId, targetGameIds));
      await tx
        .delete(schema.visualMediaVersions)
        .where(inArray(schema.visualMediaVersions.gameId, targetGameIds));
      await tx
        .delete(schema.visualMediaRequests)
        .where(inArray(schema.visualMediaRequests.gameId, targetGameIds));
      await tx
        .delete(schema.visualRepairJobs)
        .where(inArray(schema.visualRepairJobs.gameId, targetGameIds));
      await tx
        .delete(schema.visualScenes)
        .where(inArray(schema.visualScenes.gameId, targetGameIds));
      await tx
        .delete(schema.gameAssetOperations)
        .where(inArray(schema.gameAssetOperations.gameId, targetGameIds));
      await tx
        .delete(schema.gameAssets)
        .where(inArray(schema.gameAssets.gameId, targetGameIds));
      await tx
        .delete(schema.gamePublications)
        .where(inArray(schema.gamePublications.gameId, targetGameIds));
      await tx
        .delete(schema.gameTurns)
        .where(inArray(schema.gameTurns.gameId, targetGameIds));
      await tx
        .delete(schema.gameExecutionStates)
        .where(inArray(schema.gameExecutionStates.gameId, targetGameIds));
      await tx
        .delete(schema.gameTranscriptStates)
        .where(inArray(schema.gameTranscriptStates.gameId, targetGameIds));
      await tx
        .delete(schema.gameCompletionSettlementAttempts)
        .where(inArray(schema.gameCompletionSettlementAttempts.gameId, targetGameIds));
      await tx
        .delete(schema.gameCompletionSettlements)
        .where(inArray(schema.gameCompletionSettlements.gameId, targetGameIds));
      await tx
        .delete(schema.gameCheckpoints)
        .where(inArray(schema.gameCheckpoints.gameId, targetGameIds));
      await tx
        .delete(schema.gameEvents)
        .where(inArray(schema.gameEvents.gameId, targetGameIds));
      await tx
        .delete(schema.gameWatchStateSummaries)
        .where(inArray(schema.gameWatchStateSummaries.gameId, targetGameIds));
      await tx
        .delete(schema.gamePlayers)
        .where(inArray(schema.gamePlayers.gameId, targetGameIds));
      await tx
        .delete(schema.transcripts)
        .where(inArray(schema.transcripts.gameId, targetGameIds));
      await tx
        .delete(schema.gameResults)
        .where(inArray(schema.gameResults.gameId, targetGameIds));
      await tx
        .delete(schema.agentMemories)
        .where(inArray(schema.agentMemories.gameId, targetGameIds));
      await tx
        .delete(schema.gameRunOwners)
        .where(inArray(schema.gameRunOwners.gameId, targetGameIds));
      await tx
        .update(schema.creditHolds)
        .set({ gameId: null })
        .where(inArray(schema.creditHolds.gameId, targetGameIds));
      await tx
        .update(schema.notificationDeliveries)
        .set({ gameId: null })
        .where(inArray(schema.notificationDeliveries.gameId, targetGameIds));
      await tx
        .delete(schema.games)
        .where(and(inArray(schema.games.id, targetGameIds), eq(schema.games.gameKind, "puzzler")));
    }

    const prunedVersionDigests: string[] = [];
    const prunedCompetitionIds: string[] = [];

    if (pruneEmptyCompetitions) {
      if (allLegacyPuzzler) {
        const allVersions = await tx
          .select({ digest: schema.competitionVersions.digest })
          .from(schema.competitionVersions);
        for (const row of allVersions) {
          candidateVersionDigests.add(row.digest);
        }
      }

      const candidateList = Array.from(candidateVersionDigests);
      if (candidateList.length > 0) {
        const survivingMatches = await tx
          .select({ versionDigest: schema.puzzlerMatches.versionDigest })
          .from(schema.puzzlerMatches)
          .where(inArray(schema.puzzlerMatches.versionDigest, candidateList));
        const inUseDigests = new Set(survivingMatches.map((row) => row.versionDigest));
        const orphanDigests = candidateList.filter((digest) => !inUseDigests.has(digest));

        if (orphanDigests.length > 0) {
          const orphanVersionRows = await tx
            .select({
              digest: schema.competitionVersions.digest,
              competitionId: schema.competitionVersions.competitionId,
            })
            .from(schema.competitionVersions)
            .where(inArray(schema.competitionVersions.digest, orphanDigests));

          const orphanBuildRows = await tx
            .select({ id: schema.competitionBuilds.id })
            .from(schema.competitionBuilds)
            .where(inArray(schema.competitionBuilds.versionDigest, orphanDigests));
          const orphanBuildIds = orphanBuildRows.map((row) => row.id);
          if (orphanBuildIds.length > 0) {
            await tx
              .delete(schema.competitionBuildEvents)
              .where(inArray(schema.competitionBuildEvents.buildId, orphanBuildIds));
            await tx
              .delete(schema.competitionBuilds)
              .where(inArray(schema.competitionBuilds.id, orphanBuildIds));
          }
          await tx
            .delete(schema.puzzlerPackageJobs)
            .where(inArray(schema.puzzlerPackageJobs.versionDigest, orphanDigests));
          await tx
            .delete(schema.puzzlerPresentationFeedback)
            .where(inArray(schema.puzzlerPresentationFeedback.versionDigest, orphanDigests));
          await tx
            .delete(schema.puzzlerReplayJobs)
            .where(inArray(schema.puzzlerReplayJobs.versionDigest, orphanDigests));
          await tx
            .delete(schema.puzzlerVersionPublications)
            .where(inArray(schema.puzzlerVersionPublications.versionDigest, orphanDigests));
          await tx
            .delete(schema.puzzlerVersionPresenters)
            .where(inArray(schema.puzzlerVersionPresenters.versionDigest, orphanDigests));
          await tx
            .delete(schema.competitionPackageOperations)
            .where(inArray(schema.competitionPackageOperations.versionDigest, orphanDigests));
          await tx
            .delete(schema.competitionVersions)
            .where(inArray(schema.competitionVersions.digest, orphanDigests));

          prunedVersionDigests.push(...orphanVersionRows.map((row) => row.digest));

          const candidateCompetitionIds = Array.from(
            new Set(orphanVersionRows.map((row) => row.competitionId)),
          );
          if (allLegacyPuzzler) {
            const allCompetitions = await tx
              .select({ id: schema.competitions.id })
              .from(schema.competitions);
            for (const row of allCompetitions) {
              if (!candidateCompetitionIds.includes(row.id)) {
                candidateCompetitionIds.push(row.id);
              }
            }
          }
          if (candidateCompetitionIds.length > 0) {
            const remainingVersions = await tx
              .select({ competitionId: schema.competitionVersions.competitionId })
              .from(schema.competitionVersions)
              .where(inArray(schema.competitionVersions.competitionId, candidateCompetitionIds));
            const stillReferenced = new Set(remainingVersions.map((row) => row.competitionId));
            const emptyCompetitionIds = candidateCompetitionIds.filter((id) => !stillReferenced.has(id));
            if (emptyCompetitionIds.length > 0) {
              await tx
                .delete(schema.competitions)
                .where(inArray(schema.competitions.id, emptyCompetitionIds));
              prunedCompetitionIds.push(...emptyCompetitionIds);
            }
          }
        } else if (allLegacyPuzzler) {
          // Clean up competitions that never had any versions when full legacy wipe was requested
          const allComps = await tx.select({ id: schema.competitions.id }).from(schema.competitions);
          const allIds = allComps.map((row) => row.id);
          if (allIds.length > 0) {
            const withVersions = await tx
              .select({ competitionId: schema.competitionVersions.competitionId })
              .from(schema.competitionVersions);
            const hasVersion = new Set(withVersions.map((row) => row.competitionId));
            const emptyIds = allIds.filter((id) => !hasVersion.has(id));
            if (emptyIds.length > 0) {
              await tx.delete(schema.competitions).where(inArray(schema.competitions.id, emptyIds));
              prunedCompetitionIds.push(...emptyIds);
            }
          }
        }
      }
    }

    return {
      ok: true,
      applied: true,
      dryRun: false,
      scope: scopeSummary,
      matchedGames,
      allPuzzlerGameCount: allPuzzler.length,
      retiredGameIds: targetGameIds,
      prunedVersionDigests,
      prunedCompetitionIds,
    };
  });
}
