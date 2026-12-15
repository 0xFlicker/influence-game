import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import {
  closeDB,
  createDB,
  resolveDatabaseUrl,
  schema,
  waitForDatabaseReady,
  type DrizzleDB,
} from "../db/index.js";
import { isAwsDbSecretConfigured } from "../lib/aws-db-credentials.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";

export interface CleanupLegacyPuzzlerArgs {
  confirmStaging: boolean;
  gameIds?: string[];
}

export interface LegacyPuzzlerTableCounts {
  games: number;
  puzzlerMatches: number;
  puzzlerSeats: number;
  puzzlerEvents: number;
  puzzlerTurns: number;
  puzzlerQueries: number;
  puzzlerResults: number;
  puzzlerResultMembers: number;
  puzzlerFailures: number;
  puzzlerPresentationSources: number;
  puzzlerPresenterSources: number;
  puzzlerPresentationPublications: number;
  puzzlerPresentationRevisions: number;
  puzzlerPresentationFeedback: number;
  puzzlerReplayJobs: number;
  puzzlerPackageJobs: number;
  puzzlerVersionPublications: number;
  puzzlerVersionPresenters: number;
  competitionPackageOperations: number;
  competitionBuilds: number;
  competitionBuildEvents: number;
  competitionVersions: number;
  competitions: number;
  gameRunOwners: number;
  gameEvidenceManifests: number;
  gameEvidenceManifestReads: number;
  providerLogicalCalls: number;
  providerCallAttempts: number;
  gamePromptReuseRollups: number;
  gamePromptReuseAppliedSources: number;
  gameCostRollups: number;
  gameCostReconciliations: number;
  gameCostAccountingAuditEvents: number;
  renderJobs: number;
  gameAudioTracks: number;
  productionMomentAnnotations: number;
}

export interface LegacyPuzzlerCleanupSummary {
  ok: boolean;
  dryRun: boolean;
  deleted: boolean;
  gameIds: string[];
  orphanVersionDigests: string[];
  orphanCompetitionIds: string[];
  counts: LegacyPuzzlerTableCounts;
}

export interface CleanupLegacyPuzzlerCliDependencies {
  loadSsmEnvironment?: typeof loadSsmEnvironmentIfConfigured;
  isAwsDbSecretConfiguredFn?: typeof isAwsDbSecretConfigured;
  resolveDatabaseUrlFn?: (connectionString?: string) => string | Promise<string>;
  createDBFn?: typeof createDB;
  waitForDatabaseReadyFn?: typeof waitForDatabaseReady;
  closeDBFn?: typeof closeDB;
}

export function parseCleanupLegacyPuzzlerArgs(
  argv: readonly string[],
): CleanupLegacyPuzzlerArgs {
  let confirmStaging = false;
  const gameIds: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--confirm-staging") {
      confirmStaging = true;
    } else if (arg === "--dry-run") {
      confirmStaging = false;
    } else if (arg === "--game-id") {
      const value = argv[++i];
      if (!value || !value.trim()) {
        throw new Error("--game-id requires a non-empty value");
      }
      gameIds.push(value.trim());
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    confirmStaging,
    ...(gameIds.length > 0 ? { gameIds: [...new Set(gameIds)] } : {}),
  };
}

type Tx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

async function countWhere(
  tx: Tx,
  table: Parameters<Tx["select"]>[0] extends never ? never : typeof schema.games | typeof schema.puzzlerMatches | typeof schema.puzzlerSeats | typeof schema.puzzlerEvents | typeof schema.puzzlerTurns | typeof schema.puzzlerQueries | typeof schema.puzzlerResults | typeof schema.puzzlerResultMembers | typeof schema.puzzlerFailures | typeof schema.puzzlerPresentationSources | typeof schema.puzzlerPresenterSources | typeof schema.puzzlerPresentationPublications | typeof schema.puzzlerPresentationRevisions | typeof schema.puzzlerPresentationFeedback | typeof schema.puzzlerReplayJobs | typeof schema.puzzlerPackageJobs | typeof schema.puzzlerVersionPublications | typeof schema.puzzlerVersionPresenters | typeof schema.competitionPackageOperations | typeof schema.competitionBuilds | typeof schema.competitionBuildEvents | typeof schema.competitionVersions | typeof schema.competitions | typeof schema.gameRunOwners | typeof schema.gameEvidenceManifests | typeof schema.gameEvidenceManifestReads | typeof schema.providerLogicalCalls | typeof schema.providerCallAttempts | typeof schema.gamePromptReuseRollups | typeof schema.gamePromptReuseAppliedSources | typeof schema.gameCostRollups | typeof schema.gameCostReconciliations | typeof schema.gameCostAccountingAuditEvents | typeof schema.renderJobs | typeof schema.gameAudioTracks | typeof schema.productionMomentAnnotations,
  where: ReturnType<typeof inArray> | ReturnType<typeof and>,
): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(table)
    .where(where);
  return row?.count ?? 0;
}

/**
 * Inspects and (when `confirmStaging: true`) transactionally removes legacy
 * Puzzler matches, associated Puzzler/shared game records, and orphaned
 * `competition_versions` / `competitions`. Never touches Influence or Werewolf
 * games. Idempotent across repeated runs.
 */
export async function cleanupLegacyPuzzlerStaging(
  db: DrizzleDB,
  options: { confirmStaging?: boolean; gameIds?: readonly string[] } = {},
): Promise<LegacyPuzzlerCleanupSummary> {
  const confirmStaging = options.confirmStaging === true;
  const requestedGameIds = options.gameIds?.length ? [...new Set(options.gameIds)] : null;

  return db.transaction(async (tx) => {
    const puzzlerGameRows = await tx
      .select({ id: schema.games.id })
      .from(schema.games)
      .where(
        requestedGameIds
          ? and(eq(schema.games.gameKind, "puzzler"), inArray(schema.games.id, requestedGameIds))
          : eq(schema.games.gameKind, "puzzler"),
      );
    const matchRows = await tx
      .select({ gameId: schema.puzzlerMatches.gameId, versionDigest: schema.puzzlerMatches.versionDigest })
      .from(schema.puzzlerMatches)
      .where(requestedGameIds ? inArray(schema.puzzlerMatches.gameId, requestedGameIds) : undefined);

    const gameIdSet = new Set<string>(puzzlerGameRows.map((row) => row.id));
    for (const row of matchRows) gameIdSet.add(row.gameId);
    const gameIds = [...gameIdSet].sort();

    // Determine orphaned competition_versions once target matches are excluded.
    const remainingMatchVersions = new Set(
      (
        await tx
          .select({ versionDigest: schema.puzzlerMatches.versionDigest })
          .from(schema.puzzlerMatches)
          .where(gameIds.length > 0 ? notInArray(schema.puzzlerMatches.gameId, gameIds) : undefined)
      ).map((row) => row.versionDigest),
    );
    const allVersions = await tx
      .select({ digest: schema.competitionVersions.digest, competitionId: schema.competitionVersions.competitionId })
      .from(schema.competitionVersions);

    const touchedVersionDigests = new Set(matchRows.map((row) => row.versionDigest));
    const orphanVersions = allVersions.filter((version) => {
      if (remainingMatchVersions.has(version.digest)) return false;
      // When scoped to specific gameIds, only prune versions referenced by those matches.
      if (requestedGameIds !== null && !touchedVersionDigests.has(version.digest)) return false;
      return true;
    });
    const orphanVersionDigests = orphanVersions.map((row) => row.digest).sort();
    const orphanVersionSet = new Set(orphanVersionDigests);

    const remainingCompetitionIds = new Set(
      allVersions
        .filter((version) => !orphanVersionSet.has(version.digest))
        .map((version) => version.competitionId),
    );
    const allCompetitions = await tx
      .select({ id: schema.competitions.id })
      .from(schema.competitions);
    const touchedCompetitionIds = new Set(orphanVersions.map((row) => row.competitionId));
    const orphanCompetitionIds = allCompetitions
      .filter((competition) => {
        if (remainingCompetitionIds.has(competition.id)) return false;
        if (requestedGameIds !== null && !touchedCompetitionIds.has(competition.id)) return false;
        return true;
      })
      .map((competition) => competition.id)
      .sort();

    const affectedBuildRows = await tx
      .select({ id: schema.competitionBuilds.id, trialGameId: schema.competitionBuilds.trialGameId, versionDigest: schema.competitionBuilds.versionDigest })
      .from(schema.competitionBuilds);
    const buildIds = affectedBuildRows
      .filter(
        (build) =>
          (build.trialGameId !== null && gameIdSet.has(build.trialGameId)) ||
          (build.versionDigest !== null && orphanVersionSet.has(build.versionDigest)),
      )
      .map((build) => build.id);

    const affectedPackageJobRows = await tx
      .select({ id: schema.puzzlerPackageJobs.id, gameId: schema.puzzlerPackageJobs.gameId, versionDigest: schema.puzzlerPackageJobs.versionDigest })
      .from(schema.puzzlerPackageJobs);
    const packageJobIds = affectedPackageJobRows
      .filter(
        (job) =>
          (job.gameId !== null && gameIdSet.has(job.gameId)) ||
          (job.versionDigest !== null && orphanVersionSet.has(job.versionDigest)),
      )
      .map((job) => job.id);

    const hasGames = gameIds.length > 0;
    const hasVersions = orphanVersionDigests.length > 0;
    const hasCompetitions = orphanCompetitionIds.length > 0;
    const hasBuilds = buildIds.length > 0;
    const hasPackageJobs = packageJobIds.length > 0;

    const counts: LegacyPuzzlerTableCounts = {
      games: hasGames
        ? await countWhere(tx, schema.games, and(eq(schema.games.gameKind, "puzzler"), inArray(schema.games.id, gameIds)))
        : 0,
      puzzlerMatches: hasGames ? await countWhere(tx, schema.puzzlerMatches, inArray(schema.puzzlerMatches.gameId, gameIds)) : 0,
      puzzlerSeats: hasGames ? await countWhere(tx, schema.puzzlerSeats, inArray(schema.puzzlerSeats.gameId, gameIds)) : 0,
      puzzlerEvents: hasGames ? await countWhere(tx, schema.puzzlerEvents, inArray(schema.puzzlerEvents.gameId, gameIds)) : 0,
      puzzlerTurns: hasGames ? await countWhere(tx, schema.puzzlerTurns, inArray(schema.puzzlerTurns.gameId, gameIds)) : 0,
      puzzlerQueries: hasGames ? await countWhere(tx, schema.puzzlerQueries, inArray(schema.puzzlerQueries.gameId, gameIds)) : 0,
      puzzlerResults: hasGames ? await countWhere(tx, schema.puzzlerResults, inArray(schema.puzzlerResults.gameId, gameIds)) : 0,
      puzzlerResultMembers: hasGames ? await countWhere(tx, schema.puzzlerResultMembers, inArray(schema.puzzlerResultMembers.gameId, gameIds)) : 0,
      puzzlerFailures: hasGames ? await countWhere(tx, schema.puzzlerFailures, inArray(schema.puzzlerFailures.gameId, gameIds)) : 0,
      puzzlerPresentationSources: hasGames ? await countWhere(tx, schema.puzzlerPresentationSources, inArray(schema.puzzlerPresentationSources.gameId, gameIds)) : 0,
      puzzlerPresenterSources: hasGames ? await countWhere(tx, schema.puzzlerPresenterSources, inArray(schema.puzzlerPresenterSources.gameId, gameIds)) : 0,
      puzzlerPresentationPublications: hasGames ? await countWhere(tx, schema.puzzlerPresentationPublications, inArray(schema.puzzlerPresentationPublications.gameId, gameIds)) : 0,
      puzzlerPresentationRevisions: hasGames ? await countWhere(tx, schema.puzzlerPresentationRevisions, inArray(schema.puzzlerPresentationRevisions.gameId, gameIds)) : 0,
      puzzlerPresentationFeedback: hasGames ? await countWhere(tx, schema.puzzlerPresentationFeedback, inArray(schema.puzzlerPresentationFeedback.gameId, gameIds)) : 0,
      puzzlerReplayJobs: hasGames ? await countWhere(tx, schema.puzzlerReplayJobs, inArray(schema.puzzlerReplayJobs.gameId, gameIds)) : 0,
      puzzlerPackageJobs: hasPackageJobs ? await countWhere(tx, schema.puzzlerPackageJobs, inArray(schema.puzzlerPackageJobs.id, packageJobIds)) : 0,
      puzzlerVersionPublications: hasVersions ? await countWhere(tx, schema.puzzlerVersionPublications, inArray(schema.puzzlerVersionPublications.versionDigest, orphanVersionDigests)) : 0,
      puzzlerVersionPresenters: hasVersions ? await countWhere(tx, schema.puzzlerVersionPresenters, inArray(schema.puzzlerVersionPresenters.versionDigest, orphanVersionDigests)) : 0,
      competitionPackageOperations: hasVersions ? await countWhere(tx, schema.competitionPackageOperations, inArray(schema.competitionPackageOperations.versionDigest, orphanVersionDigests)) : 0,
      competitionBuilds: hasBuilds ? await countWhere(tx, schema.competitionBuilds, inArray(schema.competitionBuilds.id, buildIds)) : 0,
      competitionBuildEvents: hasBuilds ? await countWhere(tx, schema.competitionBuildEvents, inArray(schema.competitionBuildEvents.buildId, buildIds)) : 0,
      competitionVersions: hasVersions ? await countWhere(tx, schema.competitionVersions, inArray(schema.competitionVersions.digest, orphanVersionDigests)) : 0,
      competitions: hasCompetitions ? await countWhere(tx, schema.competitions, inArray(schema.competitions.id, orphanCompetitionIds)) : 0,
      gameRunOwners: hasGames ? await countWhere(tx, schema.gameRunOwners, inArray(schema.gameRunOwners.gameId, gameIds)) : 0,
      gameEvidenceManifests: hasGames ? await countWhere(tx, schema.gameEvidenceManifests, inArray(schema.gameEvidenceManifests.gameId, gameIds)) : 0,
      gameEvidenceManifestReads: hasGames ? await countWhere(tx, schema.gameEvidenceManifestReads, inArray(schema.gameEvidenceManifestReads.gameId, gameIds)) : 0,
      providerLogicalCalls: hasGames ? await countWhere(tx, schema.providerLogicalCalls, inArray(schema.providerLogicalCalls.gameId, gameIds)) : 0,
      providerCallAttempts: hasGames ? await countWhere(tx, schema.providerCallAttempts, inArray(schema.providerCallAttempts.gameId, gameIds)) : 0,
      gamePromptReuseRollups: hasGames ? await countWhere(tx, schema.gamePromptReuseRollups, inArray(schema.gamePromptReuseRollups.gameId, gameIds)) : 0,
      gamePromptReuseAppliedSources: hasGames ? await countWhere(tx, schema.gamePromptReuseAppliedSources, inArray(schema.gamePromptReuseAppliedSources.gameId, gameIds)) : 0,
      gameCostRollups: hasGames ? await countWhere(tx, schema.gameCostRollups, inArray(schema.gameCostRollups.gameId, gameIds)) : 0,
      gameCostReconciliations: hasGames ? await countWhere(tx, schema.gameCostReconciliations, inArray(schema.gameCostReconciliations.gameId, gameIds)) : 0,
      gameCostAccountingAuditEvents: hasGames ? await countWhere(tx, schema.gameCostAccountingAuditEvents, inArray(schema.gameCostAccountingAuditEvents.gameId, gameIds)) : 0,
      renderJobs: hasGames ? await countWhere(tx, schema.renderJobs, inArray(schema.renderJobs.gameId, gameIds)) : 0,
      gameAudioTracks: hasGames ? await countWhere(tx, schema.gameAudioTracks, inArray(schema.gameAudioTracks.gameId, gameIds)) : 0,
      productionMomentAnnotations: hasGames ? await countWhere(tx, schema.productionMomentAnnotations, inArray(schema.productionMomentAnnotations.gameId, gameIds)) : 0,
    };

    if (!confirmStaging) {
      return {
        ok: true,
        dryRun: true,
        deleted: false,
        gameIds,
        orphanVersionDigests,
        orphanCompetitionIds,
        counts,
      };
    }

    // Delete in strict FK child -> parent order.
    if (hasPackageJobs) {
      await tx.delete(schema.puzzlerPackageJobs).where(inArray(schema.puzzlerPackageJobs.id, packageJobIds));
    }
    if (hasBuilds) {
      await tx.delete(schema.competitionBuildEvents).where(inArray(schema.competitionBuildEvents.buildId, buildIds));
      await tx.delete(schema.competitionBuilds).where(inArray(schema.competitionBuilds.id, buildIds));
    }
    if (hasGames) {
      await tx.delete(schema.puzzlerPresentationFeedback).where(inArray(schema.puzzlerPresentationFeedback.gameId, gameIds));
      await tx.delete(schema.puzzlerReplayJobs).where(inArray(schema.puzzlerReplayJobs.gameId, gameIds));
      await tx.delete(schema.puzzlerPresenterSources).where(inArray(schema.puzzlerPresenterSources.gameId, gameIds));
      await tx.delete(schema.puzzlerPresentationSources).where(inArray(schema.puzzlerPresentationSources.gameId, gameIds));
      await tx.delete(schema.puzzlerPresentationPublications).where(inArray(schema.puzzlerPresentationPublications.gameId, gameIds));
      await tx.delete(schema.puzzlerPresentationRevisions).where(inArray(schema.puzzlerPresentationRevisions.gameId, gameIds));
      await tx.delete(schema.puzzlerResultMembers).where(inArray(schema.puzzlerResultMembers.gameId, gameIds));
      await tx.delete(schema.puzzlerResults).where(inArray(schema.puzzlerResults.gameId, gameIds));
      await tx.delete(schema.puzzlerQueries).where(inArray(schema.puzzlerQueries.gameId, gameIds));
      await tx.delete(schema.puzzlerTurns).where(inArray(schema.puzzlerTurns.gameId, gameIds));
      await tx.delete(schema.puzzlerFailures).where(inArray(schema.puzzlerFailures.gameId, gameIds));
      await tx.delete(schema.puzzlerEvents).where(inArray(schema.puzzlerEvents.gameId, gameIds));
      await tx.delete(schema.puzzlerSeats).where(inArray(schema.puzzlerSeats.gameId, gameIds));
      await tx.delete(schema.puzzlerMatches).where(inArray(schema.puzzlerMatches.gameId, gameIds));

      // Non-cascading shared game tables that Puzzler matches write to.
      await tx.delete(schema.gameEvidenceManifestReads).where(inArray(schema.gameEvidenceManifestReads.gameId, gameIds));
      await tx.delete(schema.gameEvidenceManifests).where(inArray(schema.gameEvidenceManifests.gameId, gameIds));
      await tx.delete(schema.providerCallAttempts).where(inArray(schema.providerCallAttempts.gameId, gameIds));
      await tx.delete(schema.providerLogicalCalls).where(inArray(schema.providerLogicalCalls.gameId, gameIds));
      await tx.delete(schema.gamePromptReuseAppliedSources).where(inArray(schema.gamePromptReuseAppliedSources.gameId, gameIds));
      await tx.delete(schema.gamePromptReuseRollups).where(inArray(schema.gamePromptReuseRollups.gameId, gameIds));
      await tx.delete(schema.gameCostReconciliations).where(inArray(schema.gameCostReconciliations.gameId, gameIds));
      await tx.delete(schema.gameCostAccountingAuditEvents).where(inArray(schema.gameCostAccountingAuditEvents.gameId, gameIds));
      await tx.delete(schema.gameCostRollups).where(inArray(schema.gameCostRollups.gameId, gameIds));
      await tx.delete(schema.renderJobs).where(inArray(schema.renderJobs.gameId, gameIds));
      await tx.delete(schema.gameRunOwners).where(inArray(schema.gameRunOwners.gameId, gameIds));

      // Break circular FKs on game_audio_clips.active_version_id and game_audio_tracks.predecessor_id
      // before deleting audio tracks / cascading games.
      const audioTrackIds = (
        await tx
          .select({ id: schema.gameAudioTracks.id })
          .from(schema.gameAudioTracks)
          .where(inArray(schema.gameAudioTracks.gameId, gameIds))
      ).map((row) => row.id);
      if (audioTrackIds.length > 0) {
        await tx
          .update(schema.gameAudioClips)
          .set({ activeVersionId: null })
          .where(inArray(schema.gameAudioClips.trackId, audioTrackIds));
        await tx
          .update(schema.gameAudioTracks)
          .set({ predecessorId: null })
          .where(inArray(schema.gameAudioTracks.id, audioTrackIds));
        await tx
          .delete(schema.gameAudioTracks)
          .where(inArray(schema.gameAudioTracks.id, audioTrackIds));
      }
      await tx
        .delete(schema.productionMomentAnnotations)
        .where(inArray(schema.productionMomentAnnotations.gameId, gameIds));

      // Guarded strictly to gameKind = 'puzzler' so Influence/Werewolf are untouched.
      await tx
        .delete(schema.games)
        .where(and(eq(schema.games.gameKind, "puzzler"), inArray(schema.games.id, gameIds)));
    }

    if (hasVersions) {
      await tx.delete(schema.puzzlerVersionPublications).where(inArray(schema.puzzlerVersionPublications.versionDigest, orphanVersionDigests));
      await tx.delete(schema.puzzlerVersionPresenters).where(inArray(schema.puzzlerVersionPresenters.versionDigest, orphanVersionDigests));
      await tx.delete(schema.competitionPackageOperations).where(inArray(schema.competitionPackageOperations.versionDigest, orphanVersionDigests));
      await tx.delete(schema.competitionVersions).where(inArray(schema.competitionVersions.digest, orphanVersionDigests));
    }

    if (hasCompetitions) {
      await tx.delete(schema.competitions).where(inArray(schema.competitions.id, orphanCompetitionIds));
    }

    return {
      ok: true,
      dryRun: false,
      deleted: true,
      gameIds,
      orphanVersionDigests,
      orphanCompetitionIds,
      counts,
    };
  });
}

export async function runCleanupLegacyPuzzlerCli(
  argv: readonly string[],
  deps: CleanupLegacyPuzzlerCliDependencies = {},
): Promise<LegacyPuzzlerCleanupSummary> {
  const args = parseCleanupLegacyPuzzlerArgs(argv);
  const loadSsm = deps.loadSsmEnvironment ?? loadSsmEnvironmentIfConfigured;
  const isSecretConfigured = deps.isAwsDbSecretConfiguredFn ?? isAwsDbSecretConfigured;
  const resolveUrl = deps.resolveDatabaseUrlFn ?? resolveDatabaseUrl;
  const createDb = deps.createDBFn ?? createDB;
  const waitReady = deps.waitForDatabaseReadyFn ?? waitForDatabaseReady;
  const close = deps.closeDBFn ?? closeDB;

  await loadSsm();
  const useDynamicSecret = deps.resolveDatabaseUrlFn === undefined && isSecretConfigured();
  const databaseUrl = useDynamicSecret ? undefined : await resolveUrl();
  const db = createDb(databaseUrl);
  try {
    await waitReady(db);
    return await cleanupLegacyPuzzlerStaging(db, {
      confirmStaging: args.confirmStaging,
      gameIds: args.gameIds,
    });
  } finally {
    await close(databaseUrl);
  }
}

if (import.meta.main) {
  runCleanupLegacyPuzzlerCli(process.argv.slice(2))
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
    })
    .catch((error) => {
      console.error("[cleanup-legacy-puzzler-staging] Failed", error);
      process.exitCode = 1;
    });
}
