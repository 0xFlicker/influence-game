import { Hydrated } from "./payload-storage.js";
import { readSavedContentAssets } from "./agent-content-submissions.js";
import { currentReviewIdentity, reviewStrategyField } from "./owner-learning-game.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  AgentProfileManagementError,
  ExpandedWaitingGameSetError,
  findWaitingFollowerGames,
  lockOwnedAgentProfileMutationInTransaction,
  updateOwnedAgentProfileInLockedTransaction,
} from "./agent-profile-management.js";
import type { AgentMutationReceipt } from "./agent-mutation-receipt.js";
import { createOwnerLearningEvent } from "./owner-learning-events.js";
import { abortActiveOwnerLearningReview } from "./owner-learning-worker.js";
import {
  lockOwnedOwnerLearningReview,
  OwnerLearningResolutionError,
  persistOwnerLearningResolution,
  type OwnerLearningResolutionTransaction,
} from "./owner-learning-resolution.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";

export type OwnerLearningApplyErrorCode =
  | "review_not_found"
  | "review_not_ready"
  | "proposal_mismatch"
  | "review_revision_conflict"
  | "profile_update_conflict";

export class OwnerLearningApplyError extends Error {
  constructor(
    readonly code: OwnerLearningApplyErrorCode,
    readonly statusCode: 404 | 409,
    readonly retryable = false,
  ) {
    super(code);
    this.name = "OwnerLearningApplyError";
  }
}

export interface OwnerLearningApplyRead {
  reviewId: string;
  proposalFingerprint: string;
  sourceRecommendationIds: string[];
  priorRevisionId: string;
  resultingRevisionId: string | null;
  priorStrategyStyle: string;
  resultingStrategyStyle: string;
  receipt: AgentMutationReceipt;
  appliedAt: string | null;
  replayed: boolean;
}

export async function applyOwnedOwnerLearningReview(
  db: DrizzleDB,
  input: {
    ownerUserId: string;
    reviewId: unknown;
    proposalFingerprint: unknown;
    now?: Date;
  },
): Promise<OwnerLearningApplyRead> {
  const reviewId = requiredString(input.reviewId, "reviewId", 200, "review_not_found");
  const proposalFingerprint = requiredString(
    input.proposalFingerprint,
    "proposalFingerprint",
    200,
    "proposal_mismatch",
  );
  const preview = (await db.select({ agentProfileId: schema.agentLearningReviews.agentProfileId })
    .from(schema.agentLearningReviews).where(and(
      eq(schema.agentLearningReviews.id, reviewId),
      eq(schema.agentLearningReviews.ownerUserId, input.ownerUserId),
    )).limit(1))[0];
  if (!preview) throw new OwnerLearningApplyError("review_not_found", 404);

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const candidateGames = await findWaitingFollowerGames(db, preview.agentProfileId);
    try {
      const applied = await db.transaction(async (tx) => {
        const lockedProfile = await lockOwnedAgentProfileMutationInTransaction(tx, {
          context: { userId: input.ownerUserId },
          agentId: preview.agentProfileId,
          candidateGames,
        });
        const review = await lockOwnedOwnerLearningReview(tx, {
          ownerUserId: input.ownerUserId,
          reviewId,
        });
        await tx.execute(sql`
          SELECT review_id
          FROM agent_learning_review_applications
          WHERE review_id = ${reviewId}
          FOR UPDATE
        `);
        const existingApplication = (await tx.select()
          .from(schema.agentLearningReviewApplications)
          .where(eq(schema.agentLearningReviewApplications.reviewId, reviewId)).limit(1))[0];
        if (existingApplication) {
          assertApplyIdentity(existingApplication, proposalFingerprint);
          return applicationRead(existingApplication, true);
        }
        if (
          review.resolvedAt != null
          || review.analysisStatus !== "ready"
          || review.result?.proposal == null
          || review.proposalFingerprint == null
        ) {
          throw new OwnerLearningApplyError("review_not_ready", 409);
        }
        if (review.proposalFingerprint !== proposalFingerprint) {
          throw new OwnerLearningApplyError("proposal_mismatch", 409);
        }
        const expectedRecommendationIds = changeRecommendationIds(review.result.recommendations);
        const field = reviewStrategyField(review.gameKind);
        const currentStrategyStyle = lockedProfile.existing[field] ?? "";
        if (
          currentReviewIdentity(review.gameKind, lockedProfile.existing) !== review.reviewedRevisionId
          || review.result.proposal.field !== field
          || (lockedProfile.existing.moderationRequired || lockedProfile.existing.latestContentRevisionId !== lockedProfile.existing.contentRevisionId)
          || review.result.proposal.before !== currentStrategyStyle
        ) {
          throw new OwnerLearningApplyError("review_revision_conflict", 409);
        }

        const mutation = await updateOwnedAgentProfileInLockedTransaction(tx, {
          context: { userId: input.ownerUserId, contentAssets: await readSavedContentAssets(tx, lockedProfile.existing) },
          agentId: review.agentProfileId,
          input: { [field]: review.result.proposal.after },
          locked: lockedProfile,
        });
        const nowIso = (input.now ?? new Date()).toISOString();
        const application = {
          reviewId: review.id,
          proposalFingerprint,
          sourceRecommendationIds: expectedRecommendationIds,
          priorRevisionId: review.reviewedRevisionId,
          resultingRevisionId: mutation.receipt.publication === "published" ? currentReviewIdentity(review.gameKind, mutation.profile) : null,
          submissionContentRevisionId: mutation.receipt.contentRevisionId ?? null,
          priorStrategyStyle: currentStrategyStyle,
          resultingStrategyStyle: review.result.proposal.after,
          mutationReceipt: mutation.receipt as unknown as Record<string, unknown>,
          appliedAt: mutation.receipt.publication === "published" ? nowIso : null,
        };
        await tx.insert(schema.agentLearningReviewApplications).values(application);
        if (mutation.receipt.publication === "published") {
        await persistOwnerLearningResolution(tx, {
          review,
          resolution: "applied",
          nowIso,
        });
        await insertProposalAppliedEvent(tx, {
          ownerUserId: review.ownerUserId,
          reviewId: review.id,
          agentProfileId: review.agentProfileId,
          priorRevisionId: review.reviewedRevisionId,
          resultingRevisionId: currentReviewIdentity(review.gameKind, mutation.profile)!,
          nowIso,
        });
        }
        return applicationRead(application, false);
      });
      abortActiveOwnerLearningReview(reviewId);
      if (!applied.replayed && applied.receipt.publication === "published") {
        await refreshPublicProjectionsBestEffort(db, {
          kind: "agent_profile_updated",
          agentId: preview.agentProfileId,
          ownerUserId: input.ownerUserId,
        });
      }
      return applied;
    } catch (error) {
      if (error instanceof ExpandedWaitingGameSetError) {
        if (attempt < maxAttempts) continue;
        throw new OwnerLearningApplyError("profile_update_conflict", 409, true);
      }
      if (error instanceof OwnerLearningApplyError) throw error;
      if (error instanceof OwnerLearningResolutionError) {
        throw new OwnerLearningApplyError(
          error.code === "review_not_found" ? "review_not_found" : "review_not_ready",
          error.statusCode,
        );
      }
      if (error instanceof AgentProfileManagementError) {
        throw new OwnerLearningApplyError(
          error.code === "agent_update_conflict"
            ? "review_revision_conflict"
            : "profile_update_conflict",
          error.statusCode === 404 ? 404 : 409,
          error.retryable,
        );
      }
      throw error;
    }
  }
  throw new Error("Owner learning apply attempts exhausted unexpectedly");
}

function assertApplyIdentity(
  application: typeof schema.agentLearningReviewApplications.$inferSelect,
  proposalFingerprint: string,
): void {
  if (application.proposalFingerprint !== proposalFingerprint) {
    throw new OwnerLearningApplyError("proposal_mismatch", 409);
  }
}

function changeRecommendationIds(
  recommendations: NonNullable<Hydrated<typeof schema.agentLearningReviews.$inferSelect.result>>["recommendations"],
): string[] {
  const ids = recommendations
    .filter((recommendation) => recommendation.disposition === "change")
    .map((recommendation) => recommendation.id);
  if (ids.length === 0 || ids.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new OwnerLearningApplyError("review_not_ready", 409);
  }
  return ids as string[];
}

function applicationRead(
  application: typeof schema.agentLearningReviewApplications.$inferSelect,
  replayed: boolean,
): OwnerLearningApplyRead {
  return {
    reviewId: application.reviewId,
    proposalFingerprint: application.proposalFingerprint,
    sourceRecommendationIds: [...application.sourceRecommendationIds],
    priorRevisionId: application.priorRevisionId,
    resultingRevisionId: application.resultingRevisionId,
    priorStrategyStyle: application.priorStrategyStyle,
    resultingStrategyStyle: application.resultingStrategyStyle,
    receipt: application.mutationReceipt as unknown as AgentMutationReceipt,
    appliedAt: application.appliedAt,
    replayed,
  };
}

function requiredString(
  value: unknown,
  _label: string,
  maxLength: number,
  code: "review_not_found" | "proposal_mismatch",
): string {
  if (typeof value !== "string") {
    throw new OwnerLearningApplyError(code, code === "review_not_found" ? 404 : 409);
  }
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > maxLength) {
    throw new OwnerLearningApplyError(
      code,
      code === "review_not_found" ? 404 : 409,
    );
  }
  return normalized;
}

async function insertProposalAppliedEvent(
  tx: OwnerLearningResolutionTransaction,
  input: {
    ownerUserId: string;
    reviewId: string;
    agentProfileId: string;
    priorRevisionId: string;
    resultingRevisionId: string;
    nowIso: string;
  },
): Promise<void> {
  const event = createOwnerLearningEvent("proposal_applied", {
    ownerUserId: input.ownerUserId,
    reviewId: input.reviewId,
    agentProfileId: input.agentProfileId,
    occurredAt: input.nowIso,
  }, {
    priorRevisionId: input.priorRevisionId,
    resultingRevisionId: input.resultingRevisionId,
  });
  await tx.insert(schema.agentLearningEvents).values({
    id: randomUUID(),
    ownerUserId: event.ownerUserId,
    reviewId: event.reviewId,
    agentProfileId: event.agentProfileId,
    kind: event.kind,
    payload: event.payload,
    occurredAt: event.occurredAt,
  });
}
