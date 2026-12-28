import type { AgentMutationReceipt } from "./agents";
import { apiFetch } from "./transport";

export type OwnerLearningAnalysisTrack = "awaiting_evidence" | "evidence_rich" | "strategy_health_check";

export type OwnerLearningAnalysisStatus =
  | "queued"
  | "retry_queued"
  | "running"
  | "ready"
  | "no_change"
  | "failed";
export type OwnerLearningStage =
  | "preparing_evidence"
  | "evidence_ready"
  | "scanning_narratives"
  | "investigating_moments"
  | "drafting_recommendations"
  | "complete";
export type OwnerLearningExecutionPhase =
  | "selection"
  | "evidence_projection"
  | "materialization"
  | "call_reservation"
  | "provider_invocation"
  | "output_validation"
  | "checkpoint_persistence"
  | "finalization";
export type OwnerLearningModelTier = "balanced" | "high_craft" | "flagship";
export type OwnerLearningReviewScope = "strategy_only" | "full_profile";
export type OwnerLearningEditableField =
  | "strategyStyle"
  | "werewolfStrategyStyle"
  | "personality"
  | "performanceInstructions";
export interface OwnerLearningPublicModelTier {
  tier: OwnerLearningModelTier;
  label: string;
  tagline: string;
  description: string;
}
export interface OwnerLearningProfilePromptState {
  threshold: 1 | 3 | null;
  prominent: boolean;
  suppressedByDismissal: boolean;
  shouldSurfaceBanner: boolean;
  hasCompletedReviewOnRevision: boolean;
  freshGamesUntilNextNudge: number;
}
export type OwnerLearningResolution =
  | "applied"
  | "manual_update"
  | "declined"
  | "no_change"
  | "failed"
  | "superseded";
export type OwnerLearningApplyDisposition =
  | "not_ready"
  | "awaiting_owner"
  | "submitted"
  | "available"
  | "applied"
  | "manual_update"
  | "declined"
  | "no_change"
  | "failed"
  | "superseded"
  | "unavailable";

interface OwnerLearningCreditDetails {
  latestEligibleCompletion: { gameId: string; completionAt: string } | null;
  refillCompletion: { gameId: string; completionAt: string } | null;
  qualifyingCompletionCount: number;
}

export type OwnerLearningCredit = OwnerLearningCreditDetails &
  (
    | { mode: "metered"; balance: 1; nextAvailableAt: null }
    | { mode: "metered"; balance: 0; nextAvailableAt: string | null }
    | { mode: "unlimited"; balance: null; nextAvailableAt: null }
  );

export type OwnerLearningEligibleGameSummary =
  | {
      gameKind: "influence";
      outcome: "won" | "finalist" | "eliminated" | "completed";
      placement: number | null;
      playerCount: number | null;
      roundsPlayed: number | null;
      eliminatedRound: number | null;
    }
  | {
      gameKind: "werewolf";
      outcome: "won" | "lost" | "draw";
      role: "werewolf" | "villager" | "seer" | "doctor" | "hunter" | null;
      faction: "wolves" | "village" | null;
      survived: boolean | null;
      playerCount: number | null;
      daysPlayed: number | null;
      eliminationDay: number | null;
    };

export interface OwnerLearningReviewPricing {
  hasGameMasterPass: boolean;
  privileged: boolean;
  houseCreditBalance: number;
  rollingCooldownHours: number;
  tiers: {
    balanced: { includedWithEarned: boolean; extraReviewCredits: number };
    high_craft: { includedWithEarned: boolean; creditCost: number };
    flagship: { includedWithEarned: boolean; creditCost: number };
  };
}

export interface OwnerLearningEligibleInputs {
  eligibilityPolicyVersion: string;
  credit: OwnerLearningCredit;
  canSelectModelTier?: boolean;
  modelTiers?: OwnerLearningPublicModelTier[];
  reviewPricing?: OwnerLearningReviewPricing;
  profiles: Array<{
    gameKind: "influence" | "werewolf";
    agentProfileId: string;
    name: string;
    currentRevisionId: string;
    strategyStyle: string | null;
    qualifyingGameCount: number;
    freshGameCount?: number;
    games: Array<{
      gameId: string;
      slug: string;
      title?: string;
      playerId: string;
      completionAt: string;
      analyticalRevisionId: string;
      transcriptCaptureVersion: number;
      cognitiveArtifactCaptureVersion: number;
      previouslyAnalyzed: boolean;
      olderThanLastReview?: boolean;
      summary?: OwnerLearningEligibleGameSummary | null;
    }>;
    recommendedGameIds: string[];
    prompt?: OwnerLearningProfilePromptState;
  }>;
  recommendedAgentProfileId: string | null;
  prompt: {
    threshold: 1 | 3 | null;
    prominent: boolean;
    suppressedByDismissal: boolean;
  };
  openReview: null | {
    id: string;
    agentProfileId: string;
    analysisStatus: OwnerLearningAnalysisStatus;
    stage: OwnerLearningStage;
    analysisTrack: Exclude<OwnerLearningAnalysisTrack, "awaiting_evidence">;
  };
  mcp: {
    connectionState: "connected" | "not_connected";
    requiredScopesVersion: string;
  };
}

export interface OwnerLearningRecommendation {
  id?: string;
  title: string;
  disposition: "change" | "keep" | "gather_more_evidence";
  confidence: "low" | "medium" | "high";
  rationale: string;
  keepGuidance?: string;
  evidenceRefs: OwnerLearningEvidenceRef[];
  proof?: {
    kind: "observed_pattern" | "prompt_guidance_defect" | "combined";
    rubricCategory?: string;
    observedEvidence: string;
    strategicInterpretation: string;
    proposedGuidance: string;
    exactGuidanceTarget: string;
  };
}

export interface OwnerLearningEvidenceRef {
  kind: "canonical_event" | "decision" | "dialogue" | "cognition" | "game_summary";
  gameId: string;
  coordinate: string;
  sourceHash: string;
  sourceVersion: string;
}

export interface OwnerLearningFieldProposal {
  field: OwnerLearningEditableField;
  before: string;
  after: string;
  rationale?: string;
}

export interface OwnerLearningScorecardEntry {
  dimension: string;
  rating: "strong" | "solid" | "mixed" | "needs_work";
  summary: string;
}

export interface OwnerLearningStrength {
  title: string;
  summary: string;
  evidenceRefs: OwnerLearningEvidenceRef[];
}

export interface OwnerLearningProfileConflict {
  field: "personality" | "backstory" | "performanceInstructions";
  summary: string;
}

export interface OwnerLearningReviewHistoryItem {
  id: string;
  agentProfileId: string;
  gameKind: "influence" | "werewolf";
  reviewScope: OwnerLearningReviewScope;
  modelTier: OwnerLearningModelTier;
  analysisTrack: OwnerLearningAnalysisTrack;
  analysisStatus: OwnerLearningAnalysisStatus;
  resolution: OwnerLearningResolution | null;
  selectedGameCount: number;
  diagnosisPreview: string | null;
  recommendationCount: number;
  scorecard: OwnerLearningScorecardEntry[] | null;
  appliedFields: OwnerLearningEditableField[];
  createdAt: string;
  completedAt: string | null;
  resolvedAt: string | null;
}

export interface OwnerLearningReview {
  gameKind: "influence" | "werewolf";
  id: string;
  agentProfileId: string;
  reviewedRevisionId: string;
  selectedGameIds: string[];
  reviewScope?: OwnerLearningReviewScope;
  modelTier?: OwnerLearningModelTier;
  analysisTrack: OwnerLearningAnalysisTrack;
  analysisStatus: OwnerLearningAnalysisStatus;
  stage: OwnerLearningStage;
  executionPhase?: OwnerLearningExecutionPhase | null;
  capacitySubstatus: "waiting_for_capacity" | "using_standard_capacity" | null;
  resolution: OwnerLearningResolution | null;
  result: null | {
    diagnosis: string;
    analysisTrack: Exclude<OwnerLearningAnalysisTrack, "awaiting_evidence">;
    strategyHealthClassification?: "guidance_gap" | "execution_gap" | "no_clear_strategy_defect";
    scorecard?: OwnerLearningScorecardEntry[];
    strengths?: OwnerLearningStrength[];
    profileConflicts?: OwnerLearningProfileConflict[];
    recommendations: OwnerLearningRecommendation[];
    proposal?: {
      field: OwnerLearningEditableField;
      before: string;
      after: string;
      fieldChanges?: OwnerLearningFieldProposal[];
    };
    noChange?: { rationale: string };
  };
  proposalFingerprint: string | null;
  safeFailureCode: string | null;
  retryable: boolean;
  ownerRetriesRemaining: 0 | 1;
  logicalCallCount: number;
  diveCount: number;
  liveThemes?: string[];
  applyDisposition: OwnerLearningApplyDisposition;
  applySubmissionState?: "reviewing" | "held" | null;
  evidence: {
    games: Array<{
      gameId: string;
      slug?: string;
      title?: string;
      position: number;
      canonicalFacts: unknown;
      candidateMoments: Array<Record<string, unknown>>;
      sourceCaptureVersion: string;
      sourceHash: string;
    }>;
  };
  application: null | {
    sourceRecommendationIds: string[];
    priorRevisionId: string;
    resultingRevisionId: string | null;
    priorStrategyStyle: string;
    resultingStrategyStyle: string;
    appliedFieldChanges?: Partial<Record<OwnerLearningEditableField, { before: string; after: string }>> | null;
    mutationReceipt: Record<string, unknown>;
    appliedAt: string | null;
  };
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export type OwnerLearningReviewStatus = Pick<
  OwnerLearningReview,
  | "analysisStatus"
  | "stage"
  | "executionPhase"
  | "capacitySubstatus"
  | "resolution"
  | "proposalFingerprint"
  | "safeFailureCode"
  | "retryable"
  | "ownerRetriesRemaining"
  | "logicalCallCount"
  | "diveCount"
  | "applyDisposition"
  | "applySubmissionState"
  | "updatedAt"
  | "resolvedAt"
> & {
  hasCheckpoint?: boolean;
};

export interface OwnerLearningPreflight {
  status: "awaiting_evidence" | "ready" | "generation_unavailable";
  selection: {
    gameKind: "influence" | "werewolf";
    agentProfileId: string;
    agentProfileName: string;
    reviewedRevisionId: string;
    gameIds: string[];
  };
  evidence: {
    analysisTrack: OwnerLearningAnalysisTrack;
    games: Array<{
      gameId: string;
      canonicalFacts: unknown;
      candidateMoments: Array<{
        id: string;
        gameId: string;
        anchorKind: "canonical_event" | "decision" | "dialogue" | "cognition";
        sourceCoordinate: string;
        sourceHash: string;
        round: number | null;
        phase: string | null;
      }>;
      narrativeCoverage: "rich" | "thin";
      sourceHash: string;
      sourceCaptureVersion: string;
    }>;
  };
}

export interface OwnerLearningStartResult {
  status:
    | "started"
    | "existing_review"
    | "existing_open_review"
    | "awaiting_evidence"
    | "generation_unavailable"
    | "no_credit"
    | "rolling_limited";
  reviewId: string | null;
  nextEligibleAt: string | null;
  preflight: OwnerLearningPreflight | null;
}

export interface OwnerLearningApplyResult {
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

export async function getOwnerLearningEligibleInputs(): Promise<OwnerLearningEligibleInputs> {
  return apiFetch("/api/agent-learning/eligible-inputs");
}

export async function recordOwnerLearningPromptImpression(threshold: 1 | 3): Promise<{ recorded: boolean }> {
  return apiFetch("/api/agent-learning/prompts/impression", {
    method: "POST",
    body: JSON.stringify({ threshold }),
  });
}

export async function dismissOwnerLearningPrompt(input?: {
  agentProfileId?: string;
  gameKind?: "influence" | "werewolf";
}): Promise<{ recorded: boolean }> {
  return apiFetch("/api/agent-learning/prompts/dismiss", {
    method: "POST",
    ...(input?.agentProfileId ? { body: JSON.stringify(input) } : {}),
  });
}

export async function getAgentLearningHistory(
  agentProfileId: string,
  limit = 10,
): Promise<{ reviews: OwnerLearningReviewHistoryItem[] }> {
  return apiFetch(
    `/api/agent-learning/agents/${encodeURIComponent(agentProfileId)}/history?limit=${encodeURIComponent(String(limit))}`,
  );
}

export async function preflightOwnerLearningReview(input: {
  agentProfileId: string;
  gameIds: string[];
}): Promise<OwnerLearningPreflight> {
  return apiFetch("/api/agent-learning/reviews/preflight", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function listOpenOwnerLearningReviews(): Promise<OwnerLearningReview[]> {
  return apiFetch("/api/agent-learning/reviews/open");
}

export async function startOwnerLearningReview(input: {
  agentProfileId: string;
  gameIds: string[];
  idempotencyKey: string;
  reviewScope?: OwnerLearningReviewScope;
  modelTier?: OwnerLearningModelTier;
  useHouseCredits?: boolean;
  includePendingMemory?: boolean;
}): Promise<OwnerLearningStartResult> {
  return apiFetch("/api/agent-learning/reviews", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getOwnerLearningReview(
  reviewId: string,
  agentProfileId?: string,
): Promise<OwnerLearningReview> {
  const query = agentProfileId ? `?agentProfileId=${encodeURIComponent(agentProfileId)}` : "";
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}${query}`);
}

export async function getOwnerLearningReviewStatus(
  reviewId: string,
  agentProfileId?: string,
): Promise<OwnerLearningReviewStatus> {
  const query = agentProfileId ? `?agentProfileId=${encodeURIComponent(agentProfileId)}` : "";
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/status${query}`);
}

export async function retryOwnerLearningReview(reviewId: string): Promise<OwnerLearningReview> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/retry`, {
    method: "POST",
  });
}

export async function recordOwnerLearningRecommendationsViewed(
  reviewId: string,
): Promise<{ recorded: boolean }> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/viewed`, {
    method: "POST",
  });
}

export async function recordOwnerLearningManualEditorOpened(reviewId: string): Promise<{ recorded: boolean }> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/manual-editor-opened`, {
    method: "POST",
    keepalive: true,
  });
}

export async function recordOwnerLearningMcpOfferViewed(reviewId: string): Promise<{ recorded: boolean }> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/mcp-offer-viewed`, {
    method: "POST",
  });
}

export async function applyOwnerLearningReview(
  reviewId: string,
  proposalFingerprint: string,
  options?: {
    selectedFields?: OwnerLearningEditableField[];
    overrides?: Partial<Record<OwnerLearningEditableField, string>>;
  },
): Promise<OwnerLearningApplyResult> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/apply`, {
    method: "POST",
    body: JSON.stringify({
      proposalFingerprint,
      ...(options?.selectedFields ? { selectedFields: options.selectedFields } : {}),
      ...(options?.overrides && Object.keys(options.overrides).length > 0
        ? { overrides: options.overrides }
        : {}),
    }),
  });
}

export async function resolveOwnerLearningReview(
  reviewId: string,
  resolution: "declined" | "failed",
): Promise<OwnerLearningReview> {
  return apiFetch(`/api/agent-learning/reviews/${encodeURIComponent(reviewId)}/resolve`, {
    method: "POST",
    body: JSON.stringify({ resolution }),
  });
}
