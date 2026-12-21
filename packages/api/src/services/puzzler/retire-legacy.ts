import { createHash } from "node:crypto";
import { and, asc, eq, inArray, lt, notInArray, or, sql } from "drizzle-orm";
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

export interface LegacyPuzzlerRetireBlocker {
  kind:
    | "credit_hold"
    | "active_game"
    | "active_owner"
    | "active_match"
    | "render_job"
    | "audio_track"
    | "audio_retake_job"
    | "house_cut_job"
    | "visual_repair_job"
    | "competition_build"
    | "puzzler_package_job"
    | "puzzler_replay_job"
    | "puzzler_presentation_feedback"
    | "competition_package_operation";
  id: string;
  gameId: string | null;
  status: string;
  detail: string;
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
  expectedInventoryDigest?: string;
  /** Test-only synchronization hook invoked after all locks and blocker checks pass, right before deletion. */
  onAfterBlockerCheckForTests?: () => Promise<void>;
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
  inventoryDigest: string;
  matchedGames: LegacyPuzzlerGameInventoryItem[];
  allPuzzlerGameCount: number;
  plannedVersionDigests: string[];
  plannedBuildIds: string[];
  plannedCompetitionIds: string[];
  blockers: LegacyPuzzlerRetireBlocker[];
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

function normalizeInventoryDigest(digest?: string): string | null {
  if (digest === undefined) return null;
  const trimmed = digest.trim().toLowerCase();
  if (!/^sha256:[a-f0-9]{64}$/.test(trimmed)) {
    throw new LegacyPuzzlerRetireError(
      "--expected-inventory-digest must be a sha256:<64-hex> digest from --dry-run",
    );
  }
  return trimmed;
}

function computeInventoryDigest(input: {
  gameIds: readonly string[];
  versionDigests: readonly string[];
  buildIds: readonly string[];
  competitionIds: readonly string[];
}): string {
  const canonical = JSON.stringify({
    v: 1,
    gameIds: [...input.gameIds].sort(),
    versionDigests: [...input.versionDigests].sort(),
    buildIds: [...input.buildIds].sort(),
    competitionIds: [...input.competitionIds].sort(),
  });
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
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

type RetireTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

async function computePruningPlan(
  tx: RetireTx,
  input: {
    matchedGames: readonly LegacyPuzzlerGameInventoryItem[];
    allLegacyPuzzler: boolean;
    pruneEmptyCompetitions: boolean;
  },
): Promise<{
  plannedVersionDigests: string[];
  plannedBuildIds: string[];
  plannedCompetitionIds: string[];
}> {
  if (!input.pruneEmptyCompetitions) {
    return { plannedVersionDigests: [], plannedBuildIds: [], plannedCompetitionIds: [] };
  }

  const targetGameIds = input.matchedGames.map((row) => row.gameId);
  const candidateVersionDigests = new Set<string>(
    input.matchedGames
      .map((row) => row.versionDigest)
      .filter((digest): digest is string => Boolean(digest)),
  );
  if (input.allLegacyPuzzler) {
    const allVersions = await tx
      .select({ digest: schema.competitionVersions.digest })
      .from(schema.competitionVersions);
    for (const row of allVersions) {
      candidateVersionDigests.add(row.digest);
    }
  }

  const candidateList = Array.from(candidateVersionDigests);
  let orphanDigests: string[] = [];
  let orphanVersionRows: Array<{ digest: string; competitionId: string }> = [];
  let plannedBuildIds: string[] = [];

  if (candidateList.length > 0) {
    // Matches belonging to non-targeted games will survive retirement and keep their version alive.
    const survivingMatches = await tx
      .select({ versionDigest: schema.puzzlerMatches.versionDigest })
      .from(schema.puzzlerMatches)
      .where(
        targetGameIds.length > 0
          ? and(
              inArray(schema.puzzlerMatches.versionDigest, candidateList),
              notInArray(schema.puzzlerMatches.gameId, targetGameIds),
            )
          : inArray(schema.puzzlerMatches.versionDigest, candidateList),
      );
    const inUseDigests = new Set(survivingMatches.map((row) => row.versionDigest));
    orphanDigests = candidateList.filter((digest) => !inUseDigests.has(digest));

    if (orphanDigests.length > 0) {
      orphanVersionRows = await tx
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
      plannedBuildIds = orphanBuildRows.map((row) => row.id).sort();
    }
  }

  const plannedVersionDigests = orphanVersionRows.map((row) => row.digest).sort();
  const candidateCompetitionIds = Array.from(
    new Set(orphanVersionRows.map((row) => row.competitionId)),
  );
  if (input.allLegacyPuzzler) {
    const allCompetitions = await tx
      .select({ id: schema.competitions.id })
      .from(schema.competitions);
    for (const row of allCompetitions) {
      if (!candidateCompetitionIds.includes(row.id)) {
        candidateCompetitionIds.push(row.id);
      }
    }
  }

  let plannedCompetitionIds: string[] = [];
  if (candidateCompetitionIds.length > 0) {
    const remainingVersions = await tx
      .select({ competitionId: schema.competitionVersions.competitionId })
      .from(schema.competitionVersions)
      .where(
        plannedVersionDigests.length > 0
          ? and(
              inArray(schema.competitionVersions.competitionId, candidateCompetitionIds),
              notInArray(schema.competitionVersions.digest, plannedVersionDigests),
            )
          : inArray(schema.competitionVersions.competitionId, candidateCompetitionIds),
      );
    const stillReferenced = new Set(remainingVersions.map((row) => row.competitionId));
    plannedCompetitionIds = candidateCompetitionIds
      .filter((id) => !stillReferenced.has(id))
      .sort();
  }

  return { plannedVersionDigests, plannedBuildIds, plannedCompetitionIds };
}

async function detectRetirementBlockers(
  tx: RetireTx,
  input: {
    targetGameIds: readonly string[];
    plannedBuildIds: readonly string[];
    plannedVersionDigests: readonly string[];
    lockForUpdate: boolean;
  },
): Promise<LegacyPuzzlerRetireBlocker[]> {
  const blockers: LegacyPuzzlerRetireBlocker[] = [];
  const { targetGameIds, plannedBuildIds, plannedVersionDigests, lockForUpdate } = input;

  if (targetGameIds.length > 0) {
    const [
      activeGames,
      activeOwners,
      activeMatches,
      allRenderJobs,
      allAudioTracks,
      allRetakeJobs,
      allHouseCuts,
      allVisualRepairs,
    ] = await Promise.all([
      tx
        .select({ id: schema.games.id, status: schema.games.status })
        .from(schema.games)
        .where(and(inArray(schema.games.id, targetGameIds), eq(schema.games.status, "in_progress"))),
      tx
        .select({
          gameId: schema.gameRunOwners.gameId,
          id: schema.gameRunOwners.id,
          status: schema.gameRunOwners.status,
        })
        .from(schema.gameRunOwners)
        .where(
          and(
            inArray(schema.gameRunOwners.gameId, targetGameIds),
            eq(schema.gameRunOwners.status, "active"),
          ),
        ),
      tx
        .select({ gameId: schema.puzzlerMatches.gameId, status: schema.puzzlerMatches.status })
        .from(schema.puzzlerMatches)
        .where(
          and(
            inArray(schema.puzzlerMatches.gameId, targetGameIds),
            eq(schema.puzzlerMatches.status, "running"),
          ),
        ),
      tx
        .select({ id: schema.renderJobs.id, gameId: schema.renderJobs.gameId, state: schema.renderJobs.state })
        .from(schema.renderJobs)
        .where(inArray(schema.renderJobs.gameId, targetGameIds)),
      tx
        .select({
          id: schema.gameAudioTracks.id,
          gameId: schema.gameAudioTracks.gameId,
          status: schema.gameAudioTracks.status,
        })
        .from(schema.gameAudioTracks)
        .where(inArray(schema.gameAudioTracks.gameId, targetGameIds)),
      tx
        .select({
          id: schema.audioClipRetakeJobs.id,
          gameId: schema.audioClipRetakeJobs.gameId,
          status: schema.audioClipRetakeJobs.status,
        })
        .from(schema.audioClipRetakeJobs)
        .where(inArray(schema.audioClipRetakeJobs.gameId, targetGameIds)),
      tx
        .select({
          id: schema.houseCutJobs.id,
          gameId: schema.houseCutJobs.gameId,
          status: schema.houseCutJobs.status,
        })
        .from(schema.houseCutJobs)
        .where(inArray(schema.houseCutJobs.gameId, targetGameIds)),
      tx
        .select({
          id: schema.visualRepairJobs.id,
          gameId: schema.visualRepairJobs.gameId,
          status: schema.visualRepairJobs.status,
        })
        .from(schema.visualRepairJobs)
        .where(inArray(schema.visualRepairJobs.gameId, targetGameIds)),
    ]);

    for (const row of activeGames) {
      blockers.push({
        kind: "active_game",
        id: row.id,
        gameId: row.id,
        status: row.status,
        detail: `Game ${row.id} is still ${row.status}`,
      });
    }
    for (const row of activeOwners) {
      blockers.push({
        kind: "active_owner",
        id: row.id,
        gameId: row.gameId,
        status: row.status,
        detail: `Game ${row.gameId} still has active run owner ${row.id}`,
      });
    }
    for (const row of activeMatches) {
      blockers.push({
        kind: "active_match",
        id: row.gameId,
        gameId: row.gameId,
        status: row.status,
        detail: `Puzzler match ${row.gameId} is still ${row.status}`,
      });
    }
    for (const row of allRenderJobs) {
      if (
        row.state !== "succeeded"
        && row.state !== "failed"
        && row.state !== "cancelled"
      ) {
        blockers.push({
          kind: "render_job",
          id: row.id,
          gameId: row.gameId,
          status: row.state,
          detail: `Render job ${row.id} on game ${row.gameId} is ${row.state}`,
        });
      }
    }
    for (const row of allAudioTracks) {
      if (row.status === "queued" || row.status === "running") {
        blockers.push({
          kind: "audio_track",
          id: row.id,
          gameId: row.gameId,
          status: row.status,
          detail: `Audio track ${row.id} on game ${row.gameId} is ${row.status}`,
        });
      }
    }
    for (const row of allRetakeJobs) {
      if (row.status === "queued" || row.status === "running") {
        blockers.push({
          kind: "audio_retake_job",
          id: row.id,
          gameId: row.gameId,
          status: row.status,
          detail: `Audio retake job ${row.id} on game ${row.gameId} is ${row.status}`,
        });
      }
    }
    for (const row of allHouseCuts) {
      if (row.status === "queued" || row.status === "running") {
        blockers.push({
          kind: "house_cut_job",
          id: row.id,
          gameId: row.gameId,
          status: row.status,
          detail: `House cut job ${row.id} on game ${row.gameId} is ${row.status}`,
        });
      }
    }
    for (const row of allVisualRepairs) {
      if (
        row.status === "queued"
        || row.status === "rendering"
        || row.status === "verifying"
        || row.status === "needs_reconciliation"
      ) {
        blockers.push({
          kind: "visual_repair_job",
          id: row.id,
          gameId: row.gameId,
          status: row.status,
          detail: `Visual repair job ${row.id} on game ${row.gameId} is ${row.status}`,
        });
      }
    }

    const ownedTargetIds = [
      ...allRenderJobs.map((r) => r.id),
      ...allAudioTracks.map((r) => r.id),
      ...allRetakeJobs.map((r) => r.id),
      ...allHouseCuts.map((r) => r.id),
      ...allVisualRepairs.map((r) => r.id),
    ];
    const openHolds = await tx
      .select({
        id: schema.creditHolds.id,
        gameId: schema.creditHolds.gameId,
        operationKind: schema.creditHolds.operationKind,
        targetId: schema.creditHolds.targetId,
        state: schema.creditHolds.state,
      })
      .from(schema.creditHolds)
      .where(
        and(
          inArray(schema.creditHolds.state, ["held", "uncertain"]),
          ownedTargetIds.length > 0
            ? or(
                inArray(schema.creditHolds.gameId, targetGameIds),
                inArray(schema.creditHolds.targetId, ownedTargetIds),
              )
            : inArray(schema.creditHolds.gameId, targetGameIds),
        ),
      );
    for (const hold of openHolds) {
      blockers.push({
        kind: "credit_hold",
        id: hold.id,
        gameId: hold.gameId,
        status: hold.state,
        detail: `Unreconciled ${hold.state} credit hold ${hold.id} (${hold.operationKind}:${hold.targetId})`,
      });
    }
  }

  // Check & lock active competition builds referencing EITHER plannedBuildIds (version pruning)
  // OR targeted trial games (game-only retirement clears competitionBuilds.trialGameId).
  const activeBuildStages = [
    "designing",
    "specifying_tests",
    "authoring",
    "compiling",
    "checking",
    "trialing",
  ] as const;
  if (plannedBuildIds.length > 0 || targetGameIds.length > 0) {
    const buildFilter =
      plannedBuildIds.length > 0 && targetGameIds.length > 0
        ? or(
            inArray(schema.competitionBuilds.id, plannedBuildIds),
            inArray(schema.competitionBuilds.trialGameId, targetGameIds),
          )
        : plannedBuildIds.length > 0
          ? inArray(schema.competitionBuilds.id, plannedBuildIds)
          : inArray(schema.competitionBuilds.trialGameId, targetGameIds);
    const buildQuery = tx
      .select({
        id: schema.competitionBuilds.id,
        trialGameId: schema.competitionBuilds.trialGameId,
        stage: schema.competitionBuilds.stage,
      })
      .from(schema.competitionBuilds)
      .where(buildFilter);
    const referencedBuilds = lockForUpdate ? await buildQuery.for("update") : await buildQuery;
    for (const build of referencedBuilds) {
      if ((activeBuildStages as readonly string[]).includes(build.stage)) {
        blockers.push({
          kind: "competition_build",
          id: build.id,
          gameId: build.trialGameId ?? null,
          status: build.stage,
          detail: `Competition build ${build.id} is still ${build.stage}`,
        });
      }
    }
  }

  // Check & lock active Puzzler library jobs (package, replay, presentation feedback) matched
  // by EITHER targeted gameId (game-only retirement deletes them) OR plannedVersionDigests (version pruning deletes them).
  if (targetGameIds.length > 0 || plannedVersionDigests.length > 0) {
    const pkgFilter =
      targetGameIds.length > 0 && plannedVersionDigests.length > 0
        ? or(
            inArray(schema.puzzlerPackageJobs.gameId, targetGameIds),
            inArray(schema.puzzlerPackageJobs.versionDigest, plannedVersionDigests),
          )
        : targetGameIds.length > 0
          ? inArray(schema.puzzlerPackageJobs.gameId, targetGameIds)
          : inArray(schema.puzzlerPackageJobs.versionDigest, plannedVersionDigests);
    const pkgQuery = tx
      .select({
        id: schema.puzzlerPackageJobs.id,
        gameId: schema.puzzlerPackageJobs.gameId,
        stage: schema.puzzlerPackageJobs.stage,
      })
      .from(schema.puzzlerPackageJobs)
      .where(pkgFilter);
    const pkgJobs = lockForUpdate ? await pkgQuery.for("update") : await pkgQuery;
    for (const job of pkgJobs) {
      if (job.stage === "queued" || job.stage === "running") {
        blockers.push({
          kind: "puzzler_package_job",
          id: job.id,
          gameId: job.gameId ?? null,
          status: job.stage,
          detail: `Puzzler package job ${job.id} is ${job.stage}`,
        });
      }
    }

    const replayFilter =
      targetGameIds.length > 0 && plannedVersionDigests.length > 0
        ? or(
            inArray(schema.puzzlerReplayJobs.gameId, targetGameIds),
            inArray(schema.puzzlerReplayJobs.versionDigest, plannedVersionDigests),
          )
        : targetGameIds.length > 0
          ? inArray(schema.puzzlerReplayJobs.gameId, targetGameIds)
          : inArray(schema.puzzlerReplayJobs.versionDigest, plannedVersionDigests);
    const replayQuery = tx
      .select({
        id: schema.puzzlerReplayJobs.id,
        gameId: schema.puzzlerReplayJobs.gameId,
        stage: schema.puzzlerReplayJobs.stage,
      })
      .from(schema.puzzlerReplayJobs)
      .where(replayFilter);
    const replayJobs = lockForUpdate ? await replayQuery.for("update") : await replayQuery;
    for (const job of replayJobs) {
      if (job.stage === "queued" || job.stage === "running") {
        blockers.push({
          kind: "puzzler_replay_job",
          id: job.id,
          gameId: job.gameId,
          status: job.stage,
          detail: `Puzzler replay job ${job.id} on game ${job.gameId} is ${job.stage}`,
        });
      }
    }

    const feedbackFilter =
      targetGameIds.length > 0 && plannedVersionDigests.length > 0
        ? or(
            inArray(schema.puzzlerPresentationFeedback.gameId, targetGameIds),
            inArray(schema.puzzlerPresentationFeedback.versionDigest, plannedVersionDigests),
          )
        : targetGameIds.length > 0
          ? inArray(schema.puzzlerPresentationFeedback.gameId, targetGameIds)
          : inArray(schema.puzzlerPresentationFeedback.versionDigest, plannedVersionDigests);
    const feedbackQuery = tx
      .select({
        id: schema.puzzlerPresentationFeedback.id,
        gameId: schema.puzzlerPresentationFeedback.gameId,
        status: schema.puzzlerPresentationFeedback.status,
      })
      .from(schema.puzzlerPresentationFeedback)
      .where(feedbackFilter);
    const feedbackJobs = lockForUpdate ? await feedbackQuery.for("update") : await feedbackQuery;
    for (const job of feedbackJobs) {
      if (job.status === "queued" || job.status === "running") {
        blockers.push({
          kind: "puzzler_presentation_feedback",
          id: job.id,
          gameId: job.gameId,
          status: job.status,
          detail: `Puzzler presentation feedback job ${job.id} on game ${job.gameId} is ${job.status}`,
        });
      }
    }
  }

  if (plannedVersionDigests.length > 0) {
    const pkgOpQuery = tx
      .select({
        id: schema.competitionPackageOperations.id,
        stage: schema.competitionPackageOperations.stage,
      })
      .from(schema.competitionPackageOperations)
      .where(inArray(schema.competitionPackageOperations.versionDigest, plannedVersionDigests));
    const pkgOps = lockForUpdate ? await pkgOpQuery.for("update") : await pkgOpQuery;
    for (const op of pkgOps) {
      if (op.stage === "building" || op.stage === "checking") {
        blockers.push({
          kind: "competition_package_operation",
          id: op.id,
          gameId: null,
          status: op.stage,
          detail: `Competition package operation ${op.id} is ${op.stage}`,
        });
      }
    }
  }

  return blockers;
}

/**
 * Inspect or retire explicitly scoped legacy Puzzler matches (`game_kind = 'puzzler'` only).
 *
 * - Never touches Influence or Werewolf rows (and fails closed if a requested `--game-id`
 *   belongs to another game kind).
 * - Computes the exact game, version, build, and competition deletion inventory (and its
 *   deterministic `inventoryDigest`) using the identical selection logic in both dry-run and apply.
 * - Fails closed before deletion when any targeted game/build has active workers or
 *   unreconciled (`held` / `uncertain`) credit holds.
 * - Requires `--expected-games=<N>` on apply, and requires `--expected-inventory-digest=<sha256:...>`
 *   whenever broad pruning (`--all-legacy-puzzler` or `--prune-empty-competitions`) is active or
 *   whenever explicitly supplied.
 */
export async function retireLegacyPuzzlerMatches(
  db: DrizzleDB,
  options: LegacyPuzzlerRetireOptions,
): Promise<LegacyPuzzlerRetireSummary> {
  const gameIds = normalizeGameIds(options.gameIds);
  const createdBefore = normalizeCreatedBefore(options.createdBefore);
  const allLegacyPuzzler = options.allLegacyPuzzler === true;
  const pruneEmptyCompetitions = options.pruneEmptyCompetitions === true || allLegacyPuzzler;
  const expectedInventoryDigest = normalizeInventoryDigest(options.expectedInventoryDigest);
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
    if ((allLegacyPuzzler || pruneEmptyCompetitions) && !expectedInventoryDigest) {
      throw new LegacyPuzzlerRetireError(
        "Refusing --apply with competition/version pruning without --expected-inventory-digest=<sha256:...> from --dry-run",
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

    // On apply, lock targeted Puzzler game rows (in deterministic ID order) before computing
    // inventory & blocker checks so concurrent metered admissions serialize cleanly.
    if (options.apply) {
      const lockPredicates = [eq(schema.games.gameKind, "puzzler")];
      if (!allLegacyPuzzler && gameIds.length > 0) {
        lockPredicates.push(inArray(schema.games.id, gameIds));
      }
      if (!allLegacyPuzzler && createdBefore) {
        lockPredicates.push(lt(schema.games.createdAt, createdBefore));
      }
      await tx
        .select({ id: schema.games.id })
        .from(schema.games)
        .where(and(...lockPredicates))
        .orderBy(asc(schema.games.id))
        .for("update");
    }

    let allPuzzler = await listPuzzlerInventory(tx);
    let matchedGames = hasExplicitScope
      ? await listPuzzlerInventory(tx, {
          gameIds: gameIds.length > 0 ? gameIds : undefined,
          createdBefore,
        })
      : allPuzzler;

    let targetGameIds = matchedGames.map((row) => row.gameId);
    let { plannedVersionDigests, plannedBuildIds, plannedCompetitionIds } =
      await computePruningPlan(tx, {
        matchedGames,
        allLegacyPuzzler,
        pruneEmptyCompetitions,
      });

    // On apply with version/competition pruning, acquire FOR UPDATE locks on every planned
    // competition_versions parent row (and every competition_versions row under --all-legacy-puzzler)
    // BEFORE revalidating the pruning plan and checking dependent jobs. Because PostgreSQL FK
    // inserts into puzzler_package_jobs / puzzler_replay_jobs / puzzler_presentation_feedback /
    // competition_builds take FOR KEY SHARE on competition_versions(digest), FOR UPDATE strictly
    // serializes version pruning against concurrent qualification/replay/build admissions.
    if (options.apply && pruneEmptyCompetitions) {
      if (allLegacyPuzzler) {
        await tx
          .select({ digest: schema.competitionVersions.digest })
          .from(schema.competitionVersions)
          .orderBy(asc(schema.competitionVersions.digest))
          .for("update");
      } else if (plannedVersionDigests.length > 0) {
        await tx
          .select({ digest: schema.competitionVersions.digest })
          .from(schema.competitionVersions)
          .where(inArray(schema.competitionVersions.digest, plannedVersionDigests))
          .orderBy(asc(schema.competitionVersions.digest))
          .for("update");
      }
      // Re-read inventory & pruning plan under BOTH games and competition_versions FOR UPDATE locks
      // so any concurrent match or version committed before lock acquisition is reflected in the digest.
      allPuzzler = await listPuzzlerInventory(tx);
      matchedGames = hasExplicitScope
        ? await listPuzzlerInventory(tx, {
            gameIds: gameIds.length > 0 ? gameIds : undefined,
            createdBefore,
          })
        : allPuzzler;
      targetGameIds = matchedGames.map((row) => row.gameId);
      const revalidatedPlan = await computePruningPlan(tx, {
        matchedGames,
        allLegacyPuzzler,
        pruneEmptyCompetitions,
      });
      plannedVersionDigests = revalidatedPlan.plannedVersionDigests;
      plannedBuildIds = revalidatedPlan.plannedBuildIds;
      plannedCompetitionIds = revalidatedPlan.plannedCompetitionIds;
      if (plannedCompetitionIds.length > 0) {
        await tx
          .select({ id: schema.competitions.id })
          .from(schema.competitions)
          .where(inArray(schema.competitions.id, plannedCompetitionIds))
          .orderBy(asc(schema.competitions.id))
          .for("update");
      }
    }

    const inventoryDigest = computeInventoryDigest({
      gameIds: targetGameIds,
      versionDigests: plannedVersionDigests,
      buildIds: plannedBuildIds,
      competitionIds: plannedCompetitionIds,
    });
    const blockers = await detectRetirementBlockers(tx, {
      targetGameIds,
      plannedBuildIds,
      plannedVersionDigests,
      lockForUpdate: options.apply,
    });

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
        inventoryDigest,
        matchedGames,
        allPuzzlerGameCount: allPuzzler.length,
        plannedVersionDigests,
        plannedBuildIds,
        plannedCompetitionIds,
        blockers,
        retiredGameIds: [],
        prunedVersionDigests: [],
        prunedCompetitionIds: [],
      };
    }

    if (matchedGames.length !== options.expectedGames) {
      throw new LegacyPuzzlerRetireError(
        `Inventory mismatch: expected ${options.expectedGames} Puzzler game(s), found ${matchedGames.length} (${targetGameIds.join(", ") || "none"}). Run --dry-run first and verify the target inventory.`,
      );
    }

    if (expectedInventoryDigest && expectedInventoryDigest !== inventoryDigest) {
      throw new LegacyPuzzlerRetireError(
        `Inventory digest mismatch: expected ${expectedInventoryDigest}, computed ${inventoryDigest} (games=${targetGameIds.length}, versions=${plannedVersionDigests.length}, builds=${plannedBuildIds.length}, competitions=${plannedCompetitionIds.length}). Re-run --dry-run and review the updated inventory.`,
      );
    }

    if (blockers.length > 0) {
      const summary = blockers
        .slice(0, 5)
        .map((item) => item.detail)
        .join("; ");
      throw new LegacyPuzzlerRetireError(
        `Refusing retirement while ${blockers.length} active or unreconciled operation(s) remain: ${summary}`,
      );
    }

    if (options.onAfterBlockerCheckForTests) {
      await options.onAfterBlockerCheckForTests();
    }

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
      // Only reconciled (captured/released) credit holds survive to here; detach their game FK.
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

    if (plannedVersionDigests.length > 0) {
      if (plannedBuildIds.length > 0) {
        await tx
          .delete(schema.competitionBuildEvents)
          .where(inArray(schema.competitionBuildEvents.buildId, plannedBuildIds));
        await tx
          .delete(schema.competitionBuilds)
          .where(inArray(schema.competitionBuilds.id, plannedBuildIds));
      }
      await tx
        .delete(schema.puzzlerPackageJobs)
        .where(inArray(schema.puzzlerPackageJobs.versionDigest, plannedVersionDigests));
      await tx
        .delete(schema.puzzlerPresentationFeedback)
        .where(inArray(schema.puzzlerPresentationFeedback.versionDigest, plannedVersionDigests));
      await tx
        .delete(schema.puzzlerReplayJobs)
        .where(inArray(schema.puzzlerReplayJobs.versionDigest, plannedVersionDigests));
      await tx
        .delete(schema.puzzlerVersionPublications)
        .where(inArray(schema.puzzlerVersionPublications.versionDigest, plannedVersionDigests));
      await tx
        .delete(schema.puzzlerVersionPresenters)
        .where(inArray(schema.puzzlerVersionPresenters.versionDigest, plannedVersionDigests));
      await tx
        .delete(schema.competitionPackageOperations)
        .where(inArray(schema.competitionPackageOperations.versionDigest, plannedVersionDigests));
      await tx
        .delete(schema.competitionVersions)
        .where(inArray(schema.competitionVersions.digest, plannedVersionDigests));
    }

    if (plannedCompetitionIds.length > 0) {
      await tx
        .delete(schema.competitions)
        .where(inArray(schema.competitions.id, plannedCompetitionIds));
    }

    return {
      ok: true,
      applied: true,
      dryRun: false,
      scope: scopeSummary,
      inventoryDigest,
      matchedGames,
      allPuzzlerGameCount: allPuzzler.length,
      plannedVersionDigests,
      plannedBuildIds,
      plannedCompetitionIds,
      blockers: [],
      retiredGameIds: targetGameIds,
      prunedVersionDigests: plannedVersionDigests,
      prunedCompetitionIds: plannedCompetitionIds,
    };
  });
}
