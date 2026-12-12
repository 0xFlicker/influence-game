import { loadPayloads } from "./payload-storage.js";
import { currentReviewIdentity } from "./owner-learning-game.js";
import { SCREENING_POLICY_VERSION } from "./agent-screening-policy.js";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import type {
  OwnerLearningApplyDisposition,
  OwnerLearningApplySubmissionState,
  OwnerLearningEditableField,
  OwnerLearningReviewDTO,
  OwnerLearningReviewHistoryItemDTO,
  OwnerLearningReviewStatusDTO,
} from "./owner-learning-contracts.js";
import { deriveOwnerLearningApplyDisposition } from "./owner-learning-contracts.js";

export class OwnerLearningReadError extends Error {
  constructor(readonly code = "review_unavailable" as const) {
    super(code);
    this.name = "OwnerLearningReadError";
  }
}

export async function getOwnedOwnerLearningReview(
  db: DrizzleDB,
  input: {
    ownerUserId: string;
    reviewId: string;
    agentProfileId?: string;
  },
): Promise<OwnerLearningReviewDTO> {
  const row = (await loadPayloads(db.select({
    review: schema.agentLearningReviews,
    profile: schema.agentProfiles,
  }).from(schema.agentLearningReviews)
    .innerJoin(schema.agentProfiles, and(
      eq(schema.agentLearningReviews.agentProfileId, schema.agentProfiles.id),
      eq(schema.agentProfiles.userId, input.ownerUserId),
    ))
    .where(and(
      eq(schema.agentLearningReviews.id, input.reviewId),
      eq(schema.agentLearningReviews.ownerUserId, input.ownerUserId),
      ...(input.agentProfileId
        ? [eq(schema.agentLearningReviews.agentProfileId, input.agentProfileId)]
        : []),
    )).limit(1)))[0];
  if (!row) throw new OwnerLearningReadError();

  const [evidenceRows, applicationRows] = await loadPayloads(Promise.all([
    db.select({
      gameId: schema.agentLearningReviewGames.gameId,
      position: schema.agentLearningReviewGames.position,
      gameSlug: schema.games.slug,
      gameTitle: schema.gameEpisodePresentations.title,
      canonicalFacts: schema.agentLearningGameEvidence.canonicalSnapshot,
      candidateMoments: schema.agentLearningGameEvidence.candidateMoments,
      sourceCaptureVersion: schema.agentLearningGameEvidence.sourceCaptureVersion,
      sourceHash: schema.agentLearningGameEvidence.sourceHash,
    }).from(schema.agentLearningReviewGames)
      .innerJoin(schema.games, eq(schema.agentLearningReviewGames.gameId, schema.games.id))
      .leftJoin(
        schema.gameEpisodePresentations,
        eq(schema.gameEpisodePresentations.gameId, schema.agentLearningReviewGames.gameId),
      )
      .leftJoin(
        schema.agentLearningGameEvidence,
        and(
          eq(schema.agentLearningReviewGames.gameEvidenceId, schema.agentLearningGameEvidence.id),
          eq(schema.agentLearningGameEvidence.ownerUserId, input.ownerUserId),
          eq(schema.agentLearningGameEvidence.agentProfileId, row.review.agentProfileId),
        ),
      )
      .where(eq(schema.agentLearningReviewGames.reviewId, row.review.id))
      .orderBy(asc(schema.agentLearningReviewGames.position)),
    loadPayloads(db.select().from(schema.agentLearningReviewApplications)
      .where(eq(schema.agentLearningReviewApplications.reviewId, row.review.id)).limit(1)),
  ]));
  const application = applicationRows[0] ?? null;
  const applyDisposition = deriveOwnerLearningApplyDisposition({
    analysisStatus: row.review.analysisStatus,
    resolution: row.review.resolution,
    hasProposal: Boolean(row.review.result?.proposal && row.review.proposalFingerprint),
    hasApplication: application != null,
    reviewedRevisionIsCurrent: currentReviewIdentity(row.review.gameKind, row.profile) === row.review.reviewedRevisionId
      && (row.review.gameKind !== "werewolf" || (row.profile.werewolfStrategyStyle ?? "") === (row.review.reviewedStrategyStyle ?? ""))
      && (row.review.gameKind !== "werewolf" || (!row.profile.moderationRequired && row.profile.latestContentRevisionId === row.profile.contentRevisionId)),
  });
  const applySubmissionState = await loadApplySubmissionState(db, {
    applyDisposition,
    submissionContentRevisionId: application?.submissionContentRevisionId ?? null,
    profile: row.profile,
  });
  return {
    id: row.review.id,
    gameKind: row.review.gameKind,
    agentProfileId: row.review.agentProfileId,
    reviewedRevisionId: row.review.reviewedRevisionId,
    selectedGameIds: evidenceRows.map((entry) => entry.gameId),
    reviewScope: row.review.reviewScope,
    modelTier: row.review.modelTier,
    analysisTrack: row.review.analysisTrack,
    analysisStatus: row.review.analysisStatus,
    stage: row.review.stage,
    executionPhase: row.review.executionPhase ?? null,
    capacitySubstatus: row.review.capacitySubstatus,
    resolution: row.review.resolution,
    result: row.review.result ?? null,
    proposalFingerprint: row.review.proposalFingerprint,
    safeFailureCode: row.review.safeFailureCode,
    retryable: row.review.retryable,
    ownerRetriesRemaining: row.review.ownerRetryCount === 0 ? 1 : 0,
    logicalCallCount: row.review.logicalCallCount,
    diveCount: row.review.diveCount,
    liveThemes: row.review.checkpoint?.provisionalThemes ?? [],
    applyDisposition,
    applySubmissionState,
    evidence: {
      games: evidenceRows.map((entry) => ({
        gameId: entry.gameId,
        slug: entry.gameSlug,
        title: entry.gameTitle?.trim() || humanizeGameSlug(entry.gameSlug),
        position: entry.position,
        canonicalFacts: entry.canonicalFacts ?? { game: { id: entry.gameId, slug: entry.gameSlug } },
        candidateMoments: entry.candidateMoments ?? [],
        sourceCaptureVersion: entry.sourceCaptureVersion ?? "preparing",
        sourceHash: entry.sourceHash ?? "",
      })),
    },
    application: application
      ? {
          sourceRecommendationIds: [...application.sourceRecommendationIds],
          priorRevisionId: application.priorRevisionId,
          resultingRevisionId: application.resultingRevisionId,
          priorStrategyStyle: application.priorStrategyStyle,
          resultingStrategyStyle: application.resultingStrategyStyle,
          appliedFieldChanges: application.appliedFieldChanges ?? null,
          mutationReceipt: application.mutationReceipt,
          appliedAt: application.appliedAt,
        }
      : null,
    createdAt: row.review.createdAt,
    updatedAt: row.review.updatedAt,
    resolvedAt: row.review.resolvedAt,
  };
}

export async function getOwnedOwnerLearningReviewStatus(
  db: DrizzleDB,
  input: {
    ownerUserId: string;
    reviewId: string;
    agentProfileId?: string;
  },
): Promise<OwnerLearningReviewStatusDTO> {
  // Zero S3 reads on status polling; `hasCheckpoint` signals the client when to refetch liveThemes.
  const row = (await db.select({
    analysisStatus: schema.agentLearningReviews.analysisStatus,
    stage: schema.agentLearningReviews.stage,
    executionPhase: schema.agentLearningReviews.executionPhase,
    capacitySubstatus: schema.agentLearningReviews.capacitySubstatus,
    resolution: schema.agentLearningReviews.resolution,
    proposalFingerprint: schema.agentLearningReviews.proposalFingerprint,
    safeFailureCode: schema.agentLearningReviews.safeFailureCode,
    retryable: schema.agentLearningReviews.retryable,
    ownerRetryCount: schema.agentLearningReviews.ownerRetryCount,
    logicalCallCount: schema.agentLearningReviews.logicalCallCount,
    diveCount: schema.agentLearningReviews.diveCount,
    hasCheckpoint: sql<boolean>`${schema.agentLearningReviews.checkpoint} IS NOT NULL`,
    reviewedRevisionId: schema.agentLearningReviews.reviewedRevisionId,
    gameKind: schema.agentLearningReviews.gameKind,
    reviewedStrategyStyle: schema.agentLearningReviews.reviewedStrategyStyle,
    profile: schema.agentProfiles,
    applicationId: schema.agentLearningReviewApplications.reviewId,
    submissionContentRevisionId: schema.agentLearningReviewApplications.submissionContentRevisionId,
    updatedAt: schema.agentLearningReviews.updatedAt,
    resolvedAt: schema.agentLearningReviews.resolvedAt,
  }).from(schema.agentLearningReviews)
    .innerJoin(schema.agentProfiles, and(
      eq(schema.agentLearningReviews.agentProfileId, schema.agentProfiles.id),
      eq(schema.agentProfiles.userId, input.ownerUserId),
    ))
    .leftJoin(
      schema.agentLearningReviewApplications,
      eq(schema.agentLearningReviewApplications.reviewId, schema.agentLearningReviews.id),
    )
    .where(and(
      eq(schema.agentLearningReviews.id, input.reviewId),
      eq(schema.agentLearningReviews.ownerUserId, input.ownerUserId),
      ...(input.agentProfileId
        ? [eq(schema.agentLearningReviews.agentProfileId, input.agentProfileId)]
        : []),
    )).limit(1))[0];
  if (!row) throw new OwnerLearningReadError();

  const applyDisposition = deriveOwnerLearningApplyDisposition({
    analysisStatus: row.analysisStatus,
    resolution: row.resolution,
    hasProposal: Boolean(row.proposalFingerprint),
    hasApplication: row.applicationId != null,
    reviewedRevisionIsCurrent: currentReviewIdentity(row.gameKind, row.profile) === row.reviewedRevisionId
      && (row.gameKind !== "werewolf" || (row.profile.werewolfStrategyStyle ?? "") === (row.reviewedStrategyStyle ?? ""))
      && (row.gameKind !== "werewolf" || (!row.profile.moderationRequired && row.profile.latestContentRevisionId === row.profile.contentRevisionId)),
  });
  const applySubmissionState = await loadApplySubmissionState(db, {
    applyDisposition,
    submissionContentRevisionId: row.submissionContentRevisionId ?? null,
    profile: row.profile,
  });

  return {
    analysisStatus: row.analysisStatus,
    stage: row.stage,
    executionPhase: row.executionPhase ?? null,
    capacitySubstatus: row.capacitySubstatus,
    resolution: row.resolution,
    proposalFingerprint: row.proposalFingerprint,
    safeFailureCode: row.safeFailureCode,
    retryable: row.retryable,
    ownerRetriesRemaining: row.ownerRetryCount === 0 ? 1 : 0,
    logicalCallCount: row.logicalCallCount,
    diveCount: row.diveCount,
    hasCheckpoint: Boolean(row.hasCheckpoint),
    applyDisposition,
    applySubmissionState,
    updatedAt: row.updatedAt,
    resolvedAt: row.resolvedAt,
  };
}

async function loadApplySubmissionState(
  db: Pick<DrizzleDB, "select">,
  input: {
    applyDisposition: OwnerLearningApplyDisposition;
    submissionContentRevisionId: string | null;
    profile: Pick<
      typeof schema.agentProfiles.$inferSelect,
      "archivedAt" | "latestContentRevisionId" | "moderationRequired"
    >;
  },
): Promise<OwnerLearningApplySubmissionState | null> {
  if (input.applyDisposition !== "submitted") return null;
  const revisionId = input.submissionContentRevisionId;
  if (
    !revisionId
    || input.profile.archivedAt != null
    || input.profile.moderationRequired
    || input.profile.latestContentRevisionId !== revisionId
  ) {
    return "held";
  }
  const [[moderationReview], [screening]] = await Promise.all([
    db.select({
      status: schema.agentModerationReviews.status,
      version: schema.agentModerationReviews.version,
      route: schema.agentModerationReviews.route,
      flagged: schema.agentModerationReviews.flagged,
    }).from(schema.agentModerationReviews)
      .where(eq(schema.agentModerationReviews.contentRevisionId, revisionId))
      .limit(1),
    db.select({
      status: schema.agentScreenings.status,
      recommendation: schema.agentScreenings.recommendation,
      failureCode: schema.agentScreenings.failureCode,
    }).from(schema.agentScreenings)
      .where(and(
        eq(schema.agentScreenings.contentRevisionId, revisionId),
        eq(schema.agentScreenings.policyVersion, SCREENING_POLICY_VERSION),
      ))
      .limit(1),
  ]);
  const activeScreening = moderationReview?.status === "pending"
    && moderationReview.version === 0
    && moderationReview.route === "ordinary"
    && !moderationReview.flagged
    && (
      screening?.status === "pending"
      || screening?.status === "running"
      || (
        screening?.status === "completed"
        && screening.recommendation === "no_concern"
        && !screening.failureCode
      )
    );
  return activeScreening ? "reviewing" : "held";
}

export async function listOwnedAgentLearningHistory(
  db: DrizzleDB,
  input: {
    ownerUserId: string;
    agentProfileId: string;
    limit?: number;
  },
): Promise<OwnerLearningReviewHistoryItemDTO[]> {
  const limit = Math.max(1, Math.min(30, input.limit ?? 12));
  const rows = await loadPayloads(db.select({
    review: schema.agentLearningReviews,
    application: schema.agentLearningReviewApplications,
  })
    .from(schema.agentLearningReviews)
    .innerJoin(schema.agentProfiles, and(
      eq(schema.agentLearningReviews.agentProfileId, schema.agentProfiles.id),
      eq(schema.agentProfiles.userId, input.ownerUserId),
    ))
    .leftJoin(
      schema.agentLearningReviewApplications,
      eq(schema.agentLearningReviewApplications.reviewId, schema.agentLearningReviews.id),
    )
    .where(and(
      eq(schema.agentLearningReviews.ownerUserId, input.ownerUserId),
      eq(schema.agentLearningReviews.agentProfileId, input.agentProfileId),
    ))
    .orderBy(desc(schema.agentLearningReviews.createdAt))
    .limit(limit));

  if (rows.length === 0) return [];
  const reviewIds = rows.map((r) => r.review.id);
  const gameCounts = await db.select({
    reviewId: schema.agentLearningReviewGames.reviewId,
    count: sql<number>`count(*)::int`,
  })
    .from(schema.agentLearningReviewGames)
    .where(inArray(schema.agentLearningReviewGames.reviewId, reviewIds))
    .groupBy(schema.agentLearningReviewGames.reviewId);
  const countByReviewId = new Map(gameCounts.map((entry) => [entry.reviewId, entry.count]));

  return rows.map(({ review, application }) => {
    const appliedFields: OwnerLearningEditableField[] = [];
    if (application?.appliedFieldChanges) {
      for (const key of Object.keys(application.appliedFieldChanges)) {
        appliedFields.push(key as OwnerLearningEditableField);
      }
    } else if (application?.appliedAt) {
      appliedFields.push(review.gameKind === "werewolf" ? "werewolfStrategyStyle" : "strategyStyle");
    }
    return {
      id: review.id,
      agentProfileId: review.agentProfileId,
      gameKind: review.gameKind,
      reviewScope: review.reviewScope,
      modelTier: review.modelTier,
      analysisTrack: review.analysisTrack,
      analysisStatus: review.analysisStatus,
      resolution: review.resolution,
      selectedGameCount: countByReviewId.get(review.id) ?? 0,
      diagnosisPreview: review.result?.diagnosis
        ? review.result.diagnosis.slice(0, 240)
        : null,
      recommendationCount: review.result?.recommendations.length ?? 0,
      scorecard: review.result?.scorecard ?? null,
      appliedFields,
      createdAt: review.createdAt,
      completedAt: review.completedAt,
      resolvedAt: review.resolvedAt,
    };
  });
}

export async function listOpenOwnedOwnerLearningReviews(
  db: DrizzleDB,
  input: { ownerUserId: string },
): Promise<OwnerLearningReviewDTO[]> {
  const rows = await db.select({ id: schema.agentLearningReviews.id })
    .from(schema.agentLearningReviews)
    .where(and(
      eq(schema.agentLearningReviews.ownerUserId, input.ownerUserId),
      sql`${schema.agentLearningReviews.resolvedAt} IS NULL`,
    )).limit(1);
  if (rows.length === 0) return [];
  return [await getOwnedOwnerLearningReview(db, {
    ownerUserId: input.ownerUserId,
    reviewId: rows[0]!.id,
  })];
}

function humanizeGameSlug(slug: string): string {
  const formatted = slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
  return formatted || slug;
}
