import { Hydrated, loadPayloads, storeFields } from "./payload-storage.js";
import { readSavedContentAssets } from "./agent-content-submissions.js";
import { currentReviewIdentity, reviewStrategyField } from "./owner-learning-game.js";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  OWNER_LEARNING_EDITABLE_FIELD_MAX_CHARS,
  type OwnerLearningAppliedFieldChanges,
  type OwnerLearningEditableField,
  type OwnerLearningFieldProposal,
} from "./owner-learning-contracts.js";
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
import { clearAgentMemoryNotesByIdsInTransaction } from "./agent-memory.js";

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
  appliedFieldChanges?: OwnerLearningAppliedFieldChanges | null;
  receipt: AgentMutationReceipt;
  appliedAt: string | null;
  replayed: boolean;
  clearedMemoryNoteCount?: number;
}

export async function applyOwnedOwnerLearningReview(
  db: DrizzleDB,
  input: {
    ownerUserId: string;
    reviewId: unknown;
    proposalFingerprint: unknown;
    selectedFields?: unknown;
    overrides?: unknown;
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
  const selectedFields = parseSelectedFields(input.selectedFields);
  const overrides = parseFieldOverrides(input.overrides);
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
        const existingApplication = (await loadPayloads(tx.select()
          .from(schema.agentLearningReviewApplications)
          .where(eq(schema.agentLearningReviewApplications.reviewId, reviewId)).limit(1)))[0];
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
        const strategyField = reviewStrategyField(review.gameKind);
        const currentStrategyStyle = lockedProfile.existing[strategyField] ?? "";
        const proposal = review.result.proposal;
        const proposedEntries: OwnerLearningFieldProposal[] = proposal.fieldChanges?.length
          ? proposal.fieldChanges
          : [{ field: proposal.field, before: proposal.before, after: proposal.after }];
        if (
          currentReviewIdentity(review.gameKind, lockedProfile.existing) !== review.reviewedRevisionId
          || (lockedProfile.existing.moderationRequired || lockedProfile.existing.latestContentRevisionId !== lockedProfile.existing.contentRevisionId)
        ) {
          throw new OwnerLearningApplyError("review_revision_conflict", 409);
        }
        const hasNonStrategyProposal = proposedEntries.some((entry) => entry.field !== strategyField);
        if (review.reviewScope !== "full_profile" && hasNonStrategyProposal) {
          throw new OwnerLearningApplyError("review_revision_conflict", 409);
        }
        if (hasNonStrategyProposal && (!selectedFields || selectedFields.length === 0)) {
          throw new OwnerLearningApplyError("proposal_mismatch", 409);
        }
        const activeEntries = selectedFields
          ? proposedEntries.filter((entry) => selectedFields.includes(entry.field))
          : proposedEntries;
        if (activeEntries.length === 0) {
          throw new OwnerLearningApplyError("proposal_mismatch", 409);
        }

        const profileUpdateInput: Record<string, string> = {};
        const appliedFieldChanges: OwnerLearningAppliedFieldChanges = {};
        let usedCustomOverride = false;
        let resultingStrategyStyle = currentStrategyStyle;

        for (const entry of activeEntries) {
          const liveBefore = readProfileField(lockedProfile.existing, entry.field);
          if (entry.before !== liveBefore) {
            throw new OwnerLearningApplyError("review_revision_conflict", 409);
          }
          const overrideText = overrides?.[entry.field];
          const finalAfter = overrideText !== undefined ? overrideText.trim() : entry.after;
          if (
            finalAfter.length > OWNER_LEARNING_EDITABLE_FIELD_MAX_CHARS[entry.field]
            || (entry.field === "personality" && finalAfter.length === 0)
          ) {
            throw new OwnerLearningApplyError("proposal_mismatch", 409);
          }
          if (finalAfter === liveBefore.trim()) {
            throw new OwnerLearningApplyError("proposal_mismatch", 409);
          }
          if (finalAfter !== entry.after) usedCustomOverride = true;
          profileUpdateInput[entry.field] = finalAfter;
          appliedFieldChanges[entry.field] = { before: liveBefore, after: finalAfter };
          if (entry.field === strategyField) {
            resultingStrategyStyle = finalAfter;
          }
        }

        const mutation = await updateOwnedAgentProfileInLockedTransaction(tx, {
          context: { userId: input.ownerUserId, contentAssets: await readSavedContentAssets(tx, lockedProfile.existing) },
          agentId: review.agentProfileId,
          input: profileUpdateInput,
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
          resultingStrategyStyle,
          appliedFieldChanges,
          mutationReceipt: mutation.receipt as unknown as Record<string, unknown>,
          appliedAt: mutation.receipt.publication === "published" ? nowIso : null,
        };
        await tx.insert(schema.agentLearningReviewApplications).values(
          await storeFields(application, { appliedFieldChanges: "json-gzip" }),
        );
        let clearedMemoryNoteCount = 0;
        if (mutation.receipt.publication === "published") {
        await persistOwnerLearningResolution(tx, {
          review,
          resolution: usedCustomOverride ? "manual_update" : "applied",
          nowIso,
        });
        if (
          Array.isArray(review.includedMemoryNoteIds)
          && review.includedMemoryNoteIds.length > 0
          && Object.hasOwn(appliedFieldChanges, strategyField)
        ) {
          clearedMemoryNoteCount = await clearAgentMemoryNotesByIdsInTransaction(tx, {
            agentProfileId: review.agentProfileId,
            ownerUserId: review.ownerUserId,
            gameKind: review.gameKind,
            noteIds: review.includedMemoryNoteIds,
            nowIso,
          });
        }
        await insertProposalAppliedEvent(tx, {
          ownerUserId: review.ownerUserId,
          reviewId: review.id,
          agentProfileId: review.agentProfileId,
          priorRevisionId: review.reviewedRevisionId,
          resultingRevisionId: currentReviewIdentity(review.gameKind, mutation.profile)!,
          nowIso,
        });
        }
        return {
          ...applicationRead(application, false),
          clearedMemoryNoteCount,
        };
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
  application: Hydrated<typeof schema.agentLearningReviewApplications.$inferSelect>,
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
  application: Hydrated<typeof schema.agentLearningReviewApplications.$inferSelect>,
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
    appliedFieldChanges: application.appliedFieldChanges ?? null,
    receipt: application.mutationReceipt as unknown as AgentMutationReceipt,
    appliedAt: application.appliedAt,
    replayed,
  };
}

const ALL_EDITABLE_FIELDS = new Set<OwnerLearningEditableField>([
  "strategyStyle",
  "werewolfStrategyStyle",
  "personality",
  "performanceInstructions",
]);

function readProfileField(
  profile: typeof schema.agentProfiles.$inferSelect,
  field: OwnerLearningEditableField,
): string {
  if (field === "strategyStyle") return profile.strategyStyle ?? "";
  if (field === "werewolfStrategyStyle") return profile.werewolfStrategyStyle ?? "";
  if (field === "personality") return profile.personality ?? "";
  return profile.performanceInstructions ?? "";
}

function parseSelectedFields(value: unknown): OwnerLearningEditableField[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > 4) {
    throw new OwnerLearningApplyError("proposal_mismatch", 409);
  }
  const fields: OwnerLearningEditableField[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !ALL_EDITABLE_FIELDS.has(item as OwnerLearningEditableField)) {
      throw new OwnerLearningApplyError("proposal_mismatch", 409);
    }
    fields.push(item as OwnerLearningEditableField);
  }
  return [...new Set(fields)];
}

function parseFieldOverrides(
  value: unknown,
): Partial<Record<OwnerLearningEditableField, string>> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new OwnerLearningApplyError("proposal_mismatch", 409);
  }
  const out: Partial<Record<OwnerLearningEditableField, string>> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!ALL_EDITABLE_FIELDS.has(key as OwnerLearningEditableField) || typeof entry !== "string") {
      throw new OwnerLearningApplyError("proposal_mismatch", 409);
    }
    out[key as OwnerLearningEditableField] = entry;
  }
  return out;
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
