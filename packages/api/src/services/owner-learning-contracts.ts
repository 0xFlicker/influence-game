import { sha256StableJson } from "./stable-hash.js";
import type { OwnerLearningModelTier } from "./owner-learning-models.js";

export const OWNER_LEARNING_ELIGIBILITY_POLICY_VERSION = "owner-learning-eligibility-v4";
export const OWNER_LEARNING_EVIDENCE_VERSION = "owner-learning-evidence-v3";
export const OWNER_LEARNING_REVIEWER_VERSION = "owner-learning-reviewer-v2";
export const OWNER_LEARNING_PROMPT_VERSION = "owner-learning-prompt-v4";
export const OWNER_LEARNING_SCHEMA_VERSION = "owner-learning-result-v4";
export const OWNER_LEARNING_PROVIDER_POLICY_VERSION = "owner-learning-standard-v5";

export type OwnerLearningReviewScope = "strategy_only" | "full_profile";

export type OwnerLearningEditableField =
  | "strategyStyle"
  | "werewolfStrategyStyle"
  | "personality"
  | "performanceInstructions";

export const OWNER_LEARNING_EDITABLE_FIELD_MAX_CHARS: Readonly<Record<OwnerLearningEditableField, number>> = {
  strategyStyle: 2_000,
  werewolfStrategyStyle: 2_000,
  personality: 8_000,
  performanceInstructions: 2_000,
};

export function isOwnerLearningReviewScope(value: unknown): value is OwnerLearningReviewScope {
  return value === "strategy_only" || value === "full_profile";
}

export function parseOwnerLearningReviewScope(
  value: unknown,
  fallback: OwnerLearningReviewScope = "strategy_only",
): OwnerLearningReviewScope {
  if (value === undefined || value === null) return fallback;
  if (isOwnerLearningReviewScope(value)) return value;
  throw new Error("reviewScope must be strategy_only or full_profile");
}

export const OWNER_LEARNING_MAX_GAMES = 3;
export const OWNER_LEARNING_MAX_RECOMMENDATIONS = 3;
export const OWNER_LEARNING_MAX_LOGICAL_CALLS = 4;
export const OWNER_LEARNING_MAX_DIVES = 3;
export const OWNER_LEARNING_MAX_IDEMPOTENCY_KEY_CHARS = 200;

export type OwnerLearningAnalysisTrack =
  | "awaiting_evidence"
  | "evidence_rich"
  | "strategy_health_check";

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

export type OwnerLearningResolution =
  | "applied"
  | "manual_update"
  | "declined"
  | "no_change"
  | "failed"
  | "superseded";

export type OwnerLearningCapacitySubstatus =
  | "waiting_for_capacity"
  | "using_standard_capacity";

export type OwnerLearningSafeFailureCode =
  | "provider_capacity_exhausted"
  | "provider_timeout"
  | "provider_error"
  | "invalid_structured_output"
  | "tier_mismatch"
  | "output_budget_exhausted"
  | "logical_call_budget_exhausted"
  | "evidence_unavailable"
  | "worker_interrupted"
  | "internal_error";

export type OwnerLearningExecutionPhase =
  | "selection"
  | "evidence_projection"
  | "materialization"
  | "call_reservation"
  | "provider_invocation"
  | "output_validation"
  | "checkpoint_persistence"
  | "finalization";

export type OwnerLearningCallEvidenceState =
  | "not_required"
  | "pending"
  | "stored"
  | "degraded"
  | "legacy_unavailable";

export type OwnerLearningFailureManifestState = Exclude<
  OwnerLearningCallEvidenceState,
  "not_required"
>;

export type OwnerLearningOutputFailureCode =
  | "obsolete_output_protocol"
  | "invalid_handle_list"
  | "unknown_moment_handle"
  | "unknown_evidence_handle"
  | "invalid_turn_contract"
  | "missing_final_result"
  | "invalid_result_contract"
  | "analysis_track_mismatch"
  | "unknown_evidence_ref"
  | "proposal_contract"
  | "strategy_health_classification_missing"
  | "strategy_health_no_change_unsupported"
  | "strategy_health_proof_missing"
  | "proof_rubric_missing"
  | "cross_game_proof_missing"
  | "unclassified_output_failure";

export type OwnerLearningCallFailureCode =
  | OwnerLearningSafeFailureCode
  | OwnerLearningOutputFailureCode;

export type OwnerLearningCallState =
  | "reserved"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "ambiguous";

export type OwnerLearningCostSource = "actual" | "estimated" | "unavailable";
export type OwnerLearningCapacityPath = "flex" | "standard_fallback" | "standard";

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

export type OwnerLearningApplySubmissionState = "reviewing" | "held";

export interface OwnerLearningEvidenceRef {
  kind: "canonical_event" | "decision" | "dialogue" | "cognition" | "game_summary";
  gameId: string;
  coordinate: string;
  sourceHash: string;
  sourceVersion: string;
}

export type OwnerLearningRecommendationDisposition =
  | "change"
  | "keep"
  | "gather_more_evidence";

export type OwnerLearningConfidence = "low" | "medium" | "high";

export type OwnerLearningProofKind =
  | "observed_pattern"
  | "prompt_guidance_defect"
  | "combined";

export type OwnerLearningGuidanceRubricCategory =
  | "ambiguous_priority"
  | "conflicting_instructions"
  | "missing_contingency"
  | "non_actionable_guidance"
  | "missing_social_plan"
  | "missing_vote_plan";

export interface OwnerLearningRecommendationProof {
  kind: OwnerLearningProofKind;
  rubricCategory?: OwnerLearningGuidanceRubricCategory;
  observedEvidence: string;
  strategicInterpretation: string;
  proposedGuidance: string;
  exactGuidanceTarget: string;
}

export interface OwnerLearningRecommendation {
  id?: string;
  title: string;
  disposition: OwnerLearningRecommendationDisposition;
  confidence: OwnerLearningConfidence;
  rationale: string;
  keepGuidance?: string;
  evidenceRefs: OwnerLearningEvidenceRef[];
  proof?: OwnerLearningRecommendationProof;
}

export interface OwnerLearningFieldProposal {
  field: OwnerLearningEditableField;
  before: string;
  after: string;
  rationale?: string;
}

export type OwnerLearningAppliedFieldChanges = Partial<
  Record<OwnerLearningEditableField, { before: string; after: string }>
>;

export interface OwnerLearningStrategyProposal {
  field: OwnerLearningEditableField;
  before: string;
  after: string;
  fieldChanges?: OwnerLearningFieldProposal[];
}

export type OwnerLearningScorecardRating = "strong" | "solid" | "mixed" | "needs_work";

export interface OwnerLearningScorecardEntry {
  dimension: string;
  rating: OwnerLearningScorecardRating;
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

export interface OwnerLearningReviewResult {
  diagnosis: string;
  analysisTrack: Exclude<OwnerLearningAnalysisTrack, "awaiting_evidence">;
  strategyHealthClassification?: "guidance_gap" | "execution_gap" | "no_clear_strategy_defect";
  scorecard?: OwnerLearningScorecardEntry[];
  strengths?: OwnerLearningStrength[];
  profileConflicts?: OwnerLearningProfileConflict[];
  recommendations: OwnerLearningRecommendation[];
  proposal?: OwnerLearningStrategyProposal;
  noChange?: { rationale: string };
}

export interface OwnerLearningTransportReceiptEntry {
  ordinal: number;
  dispatchIntentAt: string;
  attemptedTier: "flex" | "auto";
  terminalHttpStatus?: number;
  terminalOutcomeAt?: string;
  latencyMs?: number;
  providerRequestId?: string;
  backoffMs?: number;
}

export interface OwnerLearningTokenReceipt {
  inputTokens?: number;
  cachedInputTokens?: number;
  totalOutputTokens?: number;
  reasoningTokens?: number;
}

export interface OwnerLearningCallCostReceipt {
  costSource: OwnerLearningCostSource;
  actualCostMicrousd?: number;
  estimatedCostMicrousd?: number;
  pricingSourceId?: string;
  rateCardVersion?: string;
  pricedAt?: string;
}

export interface OwnerLearningCheckpoint {
  version: 1;
  logicalCallCount: number;
  diveCount: number;
  selectedMomentIds: string[];
  nextMomentCursor: number;
  provisionalThemes: string[];
  validatedFindings: Array<{
    evidenceRefs: OwnerLearningEvidenceRef[];
    observation: string;
    interpretation: string;
  }>;
  lastCompletedStage: OwnerLearningStage;
  promptHash: string;
  schemaHash: string;
  completion: {
    result: OwnerLearningReviewResult;
    proposalFingerprint: string | null;
  } | null;
}

export interface OwnerLearningReviewDTO {
  gameKind: "influence" | "werewolf";
  id: string;
  agentProfileId: string;
  reviewedRevisionId: string;
  selectedGameIds: string[];
  reviewScope: OwnerLearningReviewScope;
  modelTier: OwnerLearningModelTier;
  analysisTrack: OwnerLearningAnalysisTrack;
  analysisStatus: OwnerLearningAnalysisStatus;
  stage: OwnerLearningStage;
  executionPhase: OwnerLearningExecutionPhase | null;
  capacitySubstatus: OwnerLearningCapacitySubstatus | null;
  resolution: OwnerLearningResolution | null;
  result: OwnerLearningReviewResult | null;
  proposalFingerprint: string | null;
  safeFailureCode: OwnerLearningSafeFailureCode | null;
  retryable: boolean;
  ownerRetriesRemaining: 0 | 1;
  logicalCallCount: number;
  diveCount: number;
  liveThemes: string[];
  applyDisposition: OwnerLearningApplyDisposition;
  applySubmissionState: OwnerLearningApplySubmissionState | null;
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
  application: {
    sourceRecommendationIds: string[];
    priorRevisionId: string;
    resultingRevisionId: string | null;
    priorStrategyStyle: string;
    resultingStrategyStyle: string;
    appliedFieldChanges?: OwnerLearningAppliedFieldChanges | null;
    mutationReceipt: Record<string, unknown>;
    appliedAt: string | null;
  } | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export type OwnerLearningReviewStatusDTO = Pick<
  OwnerLearningReviewDTO,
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
  hasCheckpoint: boolean;
};

export interface OwnerLearningReviewHistoryItemDTO {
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

export function parseOwnerLearningStartIdempotencyKey(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Owner learning idempotency key must be a string");
  }
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > OWNER_LEARNING_MAX_IDEMPOTENCY_KEY_CHARS) {
    throw new Error(
      `Owner learning idempotency key must contain 1-${OWNER_LEARNING_MAX_IDEMPOTENCY_KEY_CHARS} characters`,
    );
  }
  return normalized;
}

export function parseOwnerLearningGameIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > OWNER_LEARNING_MAX_GAMES) {
    throw new Error("Owner learning review requires one to three game IDs");
  }
  const ids = value.map((entry, index) => boundedString(entry, `gameIds[${index}]`, 200));
  if (new Set(ids).size !== ids.length) {
    throw new Error("Owner learning game IDs must be distinct");
  }
  return ids;
}

/** Expected semantic/shape rejection from the owner-review contract parser. */
export class OwnerLearningReviewResultValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerLearningReviewResultValidationError";
  }
}

export function parseOwnerLearningReviewResult(
  value: unknown,
  options: { reviewScope?: OwnerLearningReviewScope } = {},
): OwnerLearningReviewResult {
  const reviewScope = options.reviewScope ?? "strategy_only";
  const input = objectValue(value, "review result");
  const analysisTrack = enumValue(
    input.analysisTrack,
    "analysisTrack",
    ["evidence_rich", "strategy_health_check"] as const,
  );
  if (!Array.isArray(input.recommendations) || input.recommendations.length > OWNER_LEARNING_MAX_RECOMMENDATIONS) {
    throw new OwnerLearningReviewResultValidationError("recommendations must contain at most three entries");
  }

  const recommendations = input.recommendations.map((entry, index) =>
    parseRecommendation(entry, index, analysisTrack)
  );
  const proposal = input.proposal === undefined
    ? undefined
    : parseProposal(input.proposal, reviewScope);
  const noChange = input.noChange === undefined
    ? undefined
    : { rationale: boundedString(objectValue(input.noChange, "noChange").rationale, "noChange.rationale", 1_200) };
  if ((proposal == null) === (noChange == null)) {
    throw new OwnerLearningReviewResultValidationError(
      "review result must contain exactly one proposal or noChange outcome",
    );
  }

  const strategyHealthClassification = input.strategyHealthClassification === undefined
    ? undefined
    : enumValue(
      input.strategyHealthClassification,
      "strategyHealthClassification",
      ["guidance_gap", "execution_gap", "no_clear_strategy_defect"] as const,
    );
  if (analysisTrack === "strategy_health_check" && strategyHealthClassification === undefined) {
    // A change-ready proof can establish the classification implicitly while
    // the provider schema migrates; final harness validation supplies it.
    if (recommendations.length === 0) {
      throw new OwnerLearningReviewResultValidationError(
        "strategyHealthClassification is required for Strategy Health Check",
      );
    }
  }

  const scorecard = input.scorecard === undefined
    ? undefined
    : parseScorecard(input.scorecard);
  const strengths = input.strengths === undefined
    ? undefined
    : parseStrengths(input.strengths);
  const profileConflicts = input.profileConflicts === undefined
    ? undefined
    : parseProfileConflicts(input.profileConflicts);

  return {
    diagnosis: boundedString(input.diagnosis, "diagnosis", 1_200),
    analysisTrack,
    strategyHealthClassification,
    ...(scorecard ? { scorecard } : {}),
    ...(strengths ? { strengths } : {}),
    ...(profileConflicts ? { profileConflicts } : {}),
    recommendations,
    proposal,
    noChange,
  };
}

export function fingerprintOwnerLearningValue(value: unknown): string {
  return sha256StableJson(value);
}

export function fingerprintOwnerLearningRequest(
  request: Record<string, unknown>,
): string {
  const semanticRequest = { ...request };
  delete semanticRequest.serviceTier;
  delete semanticRequest.service_tier;
  delete semanticRequest.transportHeaders;
  delete semanticRequest.transport_headers;
  return sha256StableJson(semanticRequest);
}

export function deriveOwnerLearningApplyDisposition(input: {
  analysisStatus: OwnerLearningAnalysisStatus;
  resolution: OwnerLearningResolution | null;
  hasProposal: boolean;
  hasApplication: boolean;
  reviewedRevisionIsCurrent: boolean;
}): OwnerLearningApplyDisposition {
  if(input.hasApplication && !input.resolution)return "submitted";
  if (input.resolution === "applied") return "applied";
  if (input.resolution != null) return input.resolution;
  if (input.analysisStatus === "failed") return "failed";
  if (input.analysisStatus === "no_change") return "no_change";
  if (input.analysisStatus !== "ready") return "not_ready";
  if (!input.hasProposal) return "unavailable";
  if (!input.reviewedRevisionIsCurrent) return "unavailable";
  return "available";
}

function parseRecommendation(
  value: unknown,
  index: number,
  analysisTrack: OwnerLearningReviewResult["analysisTrack"],
): OwnerLearningRecommendation {
  const input = objectValue(value, `recommendations[${index}]`);
  const evidenceRefs = parseEvidenceRefs(input.evidenceRefs, `recommendations[${index}].evidenceRefs`);
  const proof = analysisTrack === "strategy_health_check" && input.proof !== undefined
    ? parseProof(input.proof, index, evidenceRefs)
    : undefined;
  if (analysisTrack === "strategy_health_check" && proof === undefined) {
    throw new OwnerLearningReviewResultValidationError(
      `recommendations[${index}].proof is required for Strategy Health Check`,
    );
  }
  return {
    id: input.id === undefined ? undefined : boundedString(input.id, `recommendations[${index}].id`, 200),
    title: boundedString(input.title, `recommendations[${index}].title`, 160),
    disposition: enumValue(
      input.disposition,
      `recommendations[${index}].disposition`,
      ["change", "keep", "gather_more_evidence"] as const,
    ),
    confidence: enumValue(
      input.confidence,
      `recommendations[${index}].confidence`,
      ["low", "medium", "high"] as const,
    ),
    rationale: boundedString(input.rationale, `recommendations[${index}].rationale`, 1_200),
    keepGuidance: input.keepGuidance === undefined
      ? undefined
      : boundedString(input.keepGuidance, `recommendations[${index}].keepGuidance`, 800),
    evidenceRefs,
    proof,
  };
}

function parseProof(
  value: unknown,
  index: number,
  evidenceRefs: OwnerLearningEvidenceRef[],
): OwnerLearningRecommendationProof {
  const input = objectValue(value, `recommendations[${index}].proof`);
  const kind = enumValue(
    input.kind,
    `recommendations[${index}].proof.kind`,
    ["observed_pattern", "prompt_guidance_defect", "combined"] as const,
  );
  const rubricCategory = input.rubricCategory === undefined
    ? undefined
    : enumValue(
      input.rubricCategory,
      `recommendations[${index}].proof.rubricCategory`,
      [
        "ambiguous_priority",
        "conflicting_instructions",
        "missing_contingency",
        "non_actionable_guidance",
        "missing_social_plan",
        "missing_vote_plan",
      ] as const,
    );
  if ((kind === "prompt_guidance_defect" || kind === "combined") && rubricCategory === undefined) {
    throw new OwnerLearningReviewResultValidationError(
      `recommendations[${index}].proof.rubricCategory is required`,
    );
  }
  if (kind === "observed_pattern" || kind === "combined") {
    const gameCount = new Set(evidenceRefs.map((ref) => ref.gameId)).size;
    if (gameCount < 2) {
      throw new OwnerLearningReviewResultValidationError(
        `recommendations[${index}].proof observed pattern requires two games`,
      );
    }
  }
  return {
    kind,
    rubricCategory,
    observedEvidence: boundedString(input.observedEvidence, "observedEvidence", 800),
    strategicInterpretation: boundedString(input.strategicInterpretation, "strategicInterpretation", 800),
    proposedGuidance: boundedString(input.proposedGuidance, "proposedGuidance", 800),
    exactGuidanceTarget: boundedString(input.exactGuidanceTarget, "exactGuidanceTarget", 400),
  };
}

function parseEvidenceRefs(value: unknown, label: string): OwnerLearningEvidenceRef[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 24) {
    throw new OwnerLearningReviewResultValidationError(`${label} must contain 1-24 typed references`);
  }
  return value.map((entry, index) => {
    const input = objectValue(entry, `${label}[${index}]`);
    return {
      kind: enumValue(
        input.kind,
        `${label}[${index}].kind`,
        ["canonical_event", "decision", "dialogue", "cognition", "game_summary"] as const,
      ),
      gameId: boundedString(input.gameId, `${label}[${index}].gameId`, 200),
      coordinate: boundedString(input.coordinate, `${label}[${index}].coordinate`, 500),
      sourceHash: boundedString(input.sourceHash, `${label}[${index}].sourceHash`, 200),
      sourceVersion: boundedString(input.sourceVersion, `${label}[${index}].sourceVersion`, 100),
    };
  });
}

function parseScorecard(value: unknown): OwnerLearningScorecardEntry[] {
  if (!Array.isArray(value) || value.length > 5) {
    throw new OwnerLearningReviewResultValidationError("scorecard must contain at most five entries");
  }
  return value.map((entry, index) => {
    const input = objectValue(entry, `scorecard[${index}]`);
    return {
      dimension: boundedString(input.dimension, `scorecard[${index}].dimension`, 80),
      rating: enumValue(
        input.rating,
        `scorecard[${index}].rating`,
        ["strong", "solid", "mixed", "needs_work"] as const,
      ),
      summary: boundedString(input.summary, `scorecard[${index}].summary`, 320),
    };
  });
}

function parseStrengths(value: unknown): OwnerLearningStrength[] {
  if (!Array.isArray(value) || value.length > 3) {
    throw new OwnerLearningReviewResultValidationError("strengths must contain at most three entries");
  }
  return value.map((entry, index) => {
    const input = objectValue(entry, `strengths[${index}]`);
    return {
      title: boundedString(input.title, `strengths[${index}].title`, 140),
      summary: boundedString(input.summary, `strengths[${index}].summary`, 500),
      evidenceRefs: parseEvidenceRefs(input.evidenceRefs, `strengths[${index}].evidenceRefs`),
    };
  });
}

function parseProfileConflicts(value: unknown): OwnerLearningProfileConflict[] {
  if (!Array.isArray(value) || value.length > 3) {
    throw new OwnerLearningReviewResultValidationError("profileConflicts must contain at most three entries");
  }
  return value.map((entry, index) => {
    const input = objectValue(entry, `profileConflicts[${index}]`);
    return {
      field: enumValue(
        input.field,
        `profileConflicts[${index}].field`,
        ["personality", "backstory", "performanceInstructions"] as const,
      ),
      summary: boundedString(input.summary, `profileConflicts[${index}].summary`, 400),
    };
  });
}

function parseProposalField(
  value: unknown,
  reviewScope: OwnerLearningReviewScope,
): OwnerLearningEditableField {
  const allowed: readonly OwnerLearningEditableField[] = reviewScope === "full_profile"
    ? ["strategyStyle", "werewolfStrategyStyle", "personality", "performanceInstructions"]
    : ["strategyStyle", "werewolfStrategyStyle"];
  if (typeof value !== "string" || !allowed.includes(value as OwnerLearningEditableField)) {
    throw new OwnerLearningReviewResultValidationError(
      reviewScope === "full_profile"
        ? "owner learning proposal field is not editable"
        : "owner learning proposal may target only strategyStyle",
    );
  }
  return value as OwnerLearningEditableField;
}

function parseProposal(
  value: unknown,
  reviewScope: OwnerLearningReviewScope,
): OwnerLearningStrategyProposal {
  const input = objectValue(value, "proposal");
  const field = parseProposalField(input.field, reviewScope);
  if (typeof input.before !== "string" || typeof input.after !== "string") {
    throw new OwnerLearningReviewResultValidationError("owner learning proposal values must be strings");
  }
  const maxChars = OWNER_LEARNING_EDITABLE_FIELD_MAX_CHARS[field];
  const before = boundedString(input.before, "proposal.before", maxChars, true);
  const after = boundedString(input.after.trim(), "proposal.after", maxChars, field !== "personality");
  const rawFieldChanges = input.fieldChanges;
  let fieldChanges: OwnerLearningFieldProposal[] | undefined;
  if (rawFieldChanges !== undefined) {
    if (!Array.isArray(rawFieldChanges) || rawFieldChanges.length === 0 || rawFieldChanges.length > 3) {
      throw new OwnerLearningReviewResultValidationError("proposal.fieldChanges must contain 1-3 entries");
    }
    const seen = new Set<OwnerLearningEditableField>();
    fieldChanges = rawFieldChanges.map((entry, index) => {
      const item = objectValue(entry, `proposal.fieldChanges[${index}]`);
      const itemField = parseProposalField(item.field, reviewScope);
      if (seen.has(itemField)) {
        throw new OwnerLearningReviewResultValidationError(
          `proposal.fieldChanges contains duplicate field ${itemField}`,
        );
      }
      seen.add(itemField);
      if (typeof item.before !== "string" || typeof item.after !== "string") {
        throw new OwnerLearningReviewResultValidationError(
          `proposal.fieldChanges[${index}] values must be strings`,
        );
      }
      const limit = OWNER_LEARNING_EDITABLE_FIELD_MAX_CHARS[itemField];
      const itemBefore = boundedString(item.before, `proposal.fieldChanges[${index}].before`, limit, true);
      const itemAfter = boundedString(
        item.after.trim(),
        `proposal.fieldChanges[${index}].after`,
        limit,
        itemField !== "personality",
      );
      if (itemBefore.trim() === itemAfter) {
        throw new OwnerLearningReviewResultValidationError(
          `proposal.fieldChanges[${index}] must change ${itemField}`,
        );
      }
      return {
        field: itemField,
        before: itemBefore,
        after: itemAfter,
        ...(item.rationale !== undefined
          ? { rationale: boundedString(item.rationale, `proposal.fieldChanges[${index}].rationale`, 400) }
          : {}),
      };
    });
  }
  if (before.trim() === after && (!fieldChanges || fieldChanges.length === 0)) {
    throw new OwnerLearningReviewResultValidationError("owner learning proposal must change strategyStyle");
  }
  return {
    field,
    before,
    after,
    ...(fieldChanges ? { fieldChanges } : {}),
  };
}

function boundedString(
  value: unknown,
  label: string,
  max: number,
  allowEmpty = false,
): string {
  if (typeof value !== "string") {
    throw new OwnerLearningReviewResultValidationError(`${label} must be a string`);
  }
  if ((!allowEmpty && value.trim().length === 0) || value.length > max) {
    throw new OwnerLearningReviewResultValidationError(
      `${label} must contain ${allowEmpty ? "0" : "1"}-${max} characters`,
    );
  }
  return value;
}

function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new OwnerLearningReviewResultValidationError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function enumValue<const T extends readonly string[]>(
  value: unknown,
  label: string,
  allowed: T,
): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new OwnerLearningReviewResultValidationError(
      `${label} must be one of ${allowed.join(", ")}`,
    );
  }
  return value as T[number];
}
