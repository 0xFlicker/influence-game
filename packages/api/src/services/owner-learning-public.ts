import { isOpenAIAuthConfigured } from "@influence/engine/aws-oidc-auth";
import type {
  OwnerLearningReviewPreflight,
  OwnerLearningStartResult,
} from "./owner-learning-review.js";

export function ownerLearningGenerationEnabled(): boolean {
  return ownerLearningDeploymentEnabled() && isOpenAIAuthConfigured();
}

export function ownerLearningDeploymentEnabled(): boolean {
  return process.env.INFLUENCE_OWNER_LEARNING_GENERATION_DISABLED?.trim().toLowerCase() !== "true";
}

const INTERNAL_COACHING_CANONICAL_KEYS = [
  "voterIdentities",
  "allianceArc",
  "jury",
  "endgame",
  "strategicSignals",
  "roomContext",
] as const;

export function sanitizePublicCanonicalFacts(canonicalFacts: unknown): unknown {
  if (!canonicalFacts || typeof canonicalFacts !== "object" || Array.isArray(canonicalFacts)) {
    return canonicalFacts;
  }
  const facts = canonicalFacts as Record<string, unknown>;
  if (!INTERNAL_COACHING_CANONICAL_KEYS.some((key) => Object.hasOwn(facts, key))) {
    return canonicalFacts;
  }
  const safeFacts: Record<string, unknown> = { ...facts };
  for (const key of INTERNAL_COACHING_CANONICAL_KEYS) {
    delete safeFacts[key];
  }
  return safeFacts;
}

export function publicOwnerLearningPreflight(
  preflight: OwnerLearningReviewPreflight,
  generationEnabled: boolean,
) {
  return {
    status: preflight.evidence.analysisTrack === "awaiting_evidence"
      ? "awaiting_evidence" as const
      : generationEnabled
        ? "ready" as const
        : "generation_unavailable" as const,
    selection: {
      gameKind: preflight.selection.gameKind,
      agentProfileId: preflight.selection.agentProfileId,
      agentProfileName: preflight.selection.agentProfileName,
      reviewedRevisionId: preflight.selection.currentRevisionId,
      gameIds: preflight.selection.games.map((game) => game.gameId),
    },
    evidence: {
      analysisTrack: preflight.evidence.analysisTrack,
      games: preflight.evidence.games.map((game) => ({
        gameId: game.gameId,
        canonicalFacts: sanitizePublicCanonicalFacts(game.canonicalFacts),
        candidateMoments: game.candidateMoments,
        narrativeCoverage: game.narrativeCoverage,
        sourceHash: game.sourceHash,
        sourceCaptureVersion: game.sourceCaptureVersion,
      })),
    },
  };
}

export function publicOwnerLearningStart(result: OwnerLearningStartResult) {
  return {
    status: result.status,
    reviewId: result.reviewId,
    nextEligibleAt: result.nextEligibleAt,
    preflight: result.preflight
      ? publicOwnerLearningPreflight(
          result.preflight,
          result.status !== "generation_unavailable",
        )
      : null,
  };
}
