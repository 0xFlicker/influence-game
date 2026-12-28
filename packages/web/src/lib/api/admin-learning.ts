import { ApiError } from "./errors";
import type {
  OwnerLearningAnalysisStatus,
  OwnerLearningExecutionPhase,
  OwnerLearningResolution,
  OwnerLearningStage,
} from "./owner-learning";
import { apiFetch } from "./transport";

export type AdminOwnerLearningAcceptance = "accepted" | "not_accepted" | "not_applicable" | "pending";
export type AdminOwnerLearningDisposition =
  | "not_ready"
  | "awaiting_owner"
  | "submitted"
  | "applied"
  | "manual_update"
  | "declined"
  | "no_change"
  | "failed"
  | "superseded";

export interface AdminOwnerLearningTokenTotals {
  input: number;
  cachedInput: number;
  totalOutput: number;
  reasoning: number;
  visibleOutput: number;
  unavailableCallCount: number;
}

export interface AdminOwnerLearningCostTotals {
  actualMicrousd: number;
  estimatedMicrousd: number;
  unavailableCallCount: number;
}

export interface AdminOwnerLearningFailureDiagnostic {
  id: string;
  phase: OwnerLearningExecutionPhase | null;
  safeFailureCode: string;
  errorClass: string;
  errorCode: string | null;
  message: string;
  firstApplicationStackFrame: string | null;
  fingerprint: string;
  callId: string | null;
  callOrdinal: number | null;
  attemptOrdinal: number | null;
  providerRequestId: string | null;
  providerResponseId: string | null;
  occurredAt: string;
  evidence: {
    manifestId: string;
    state: "pending" | "stored" | "degraded" | "legacy_unavailable";
    byteLength: number | null;
    sha256: string | null;
    lastStorageError: string | null;
  };
}

export interface AdminOwnerLearningReviewSummary {
  id: string;
  gameKind: "influence" | "werewolf";
  owner: { userId: string; displayName: string | null; handle: string | null };
  agent: { profileId: string; name: string };
  reviewedRevision: { id: string; ordinal: number | null };
  track: "evidence_rich" | "strategy_health_check";
  status: OwnerLearningAnalysisStatus;
  stage: OwnerLearningStage;
  resolution: OwnerLearningResolution | null;
  model: string;
  disposition: AdminOwnerLearningDisposition;
  acceptance: AdminOwnerLearningAcceptance;
  logicalCallCount: number;
  diveCount: number;
  failure: AdminOwnerLearningFailureDiagnostic | null;
  tokens: AdminOwnerLearningTokenTotals;
  cost: AdminOwnerLearningCostTotals;
  createdAt: string;
  completedAt: string | null;
  resolvedAt: string | null;
}

export interface AdminOwnerLearningAnalytics {
  reviewCount: number;
  eventCounts: Record<string, number | undefined>;
  tokens: AdminOwnerLearningTokenTotals;
  cost: AdminOwnerLearningCostTotals;
  averageCompletionLatencyMs: number | null;
}

export interface AdminOwnerLearningReviewList {
  reviews: AdminOwnerLearningReviewSummary[];
  analytics: AdminOwnerLearningAnalytics;
  truncated: boolean;
}

export interface AdminOwnerLearningReviewDetail {
  id: string;
  gameKind: "influence" | "werewolf";
  owner: AdminOwnerLearningReviewSummary["owner"];
  agent: AdminOwnerLearningReviewSummary["agent"];
  reviewedRevision: AdminOwnerLearningReviewSummary["reviewedRevision"];
  policy: {
    eligibility: string;
    evidence: string;
    reviewer: string;
    prompt: string;
    schema: string;
    provider: string;
    model: string;
  };
  lifecycle: {
    track: "evidence_rich" | "strategy_health_check";
    status: OwnerLearningAnalysisStatus;
    stage: OwnerLearningStage;
    executionPhase: AdminOwnerLearningFailureDiagnostic["phase"];
    capacitySubstatus: string | null;
    resolution: OwnerLearningResolution | null;
    safeFailureCode: string | null;
    retryable: boolean;
    ownerRetryCount: number;
    ownerRetriesRemaining: 0 | 1;
    retryTargetAttemptId: string | null;
    logicalCallCount: number;
    diveCount: number;
    createdAt: string;
    startedAt: string | null;
    completedAt: string | null;
    resolvedAt: string | null;
    updatedAt: string;
  };
  disposition: AdminOwnerLearningDisposition;
  acceptance: AdminOwnerLearningAcceptance;
  calls: Array<{
    id: string;
    ordinal: number;
    attemptOrdinal: number;
    retryOfAttemptId: string | null;
    executionKind: "provider_invocation" | "local_recovery";
    providerTurnProtocol: string;
    executionFingerprint: string;
    retryOfExecutionFingerprint: string | null;
    state: string;
    stage: string;
    requestedTier: string;
    effectiveTier: string | null;
    requestedReasoningEffort: string;
    capacityPath: string | null;
    flex429Count: number;
    terminalHttpStatus: number | null;
    providerRequestId: string | null;
    providerResponseId: string | null;
    providerResponseObservedAt: string | null;
    providerResponseSha256: string | null;
    requestEvidence: { sha256: string | null; byteLength: number | null };
    responseEvidence: { sha256: string | null; byteLength: number | null };
    evidenceState: string;
    failureDiagnosticId: string | null;
    safeFailureCode: string | null;
    latencyMs: number | null;
    tokens: {
      input: number | null;
      cachedInput: number | null;
      totalOutput: number | null;
      reasoning: number | null;
      visibleOutput: number | null;
    };
    cost: {
      source: "actual" | "estimated" | "unavailable";
      microusd: number | null;
      pricingSourceId: string | null;
      rateCardVersion: string | null;
      pricedAt: string | null;
    };
    dispatchedAt: string | null;
    completedAt: string | null;
  }>;
  diagnostics: AdminOwnerLearningFailureDiagnostic[];
  tokens: AdminOwnerLearningTokenTotals;
  cost: AdminOwnerLearningCostTotals;
  application: null | {
    appliedAt: string | null;
  };
}

export interface AdminOwnerLearningReviewFilters {
  dateFrom?: string;
  dateTo?: string;
  track?: "evidence_rich" | "strategy_health_check";
  status?: OwnerLearningAnalysisStatus;
  model?: string;
  resolution?: OwnerLearningResolution | "open";
  application?: AdminOwnerLearningAcceptance;
}

export async function listAdminOwnerLearningReviews(
  filters: AdminOwnerLearningReviewFilters = {},
): Promise<AdminOwnerLearningReviewList> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  const query = params.toString();
  return apiFetch(`/api/admin/owner-learning-reviews${query ? `?${query}` : ""}`);
}

export async function getAdminOwnerLearningReview(reviewId: string): Promise<AdminOwnerLearningReviewDetail> {
  return apiFetch(`/api/admin/owner-learning-reviews/${encodeURIComponent(reviewId)}`);
}

export type AdminOwnerLearningFailureContent =
  | {
      schemaVersion: 1;
      state: "complete" | "partial" | "final_chunk";
      diagnostic: Omit<AdminOwnerLearningFailureDiagnostic, "evidence">;
      manifest: {
        id: string;
        state: "stored";
        contentType: string;
        byteLength: number;
        sha256: string;
        metadata: Record<string, unknown>;
      };
      content: string;
      contentBase64: string;
      offsetBytes: number;
      returnedByteLength: number;
      totalByteLength: number;
      nextOffsetBytes?: number;
      truncated: boolean;
      sha256: string;
      hashScope: "complete_object" | "chunk";
    }
  | {
      schemaVersion: 1;
      state: "pending" | "degraded" | "legacy_unavailable" | "integrity_mismatch" | "storage_error";
      error: string;
      retryable: boolean;
    };

export async function getAdminOwnerLearningFailureContent(
  reviewId: string,
  diagnosticId: string,
  options: { offsetBytes?: number; maxBytes?: number } = {},
): Promise<AdminOwnerLearningFailureContent> {
  const params = new URLSearchParams();
  if (options.offsetBytes !== undefined) params.set("offsetBytes", String(options.offsetBytes));
  if (options.maxBytes !== undefined) params.set("maxBytes", String(options.maxBytes));
  const query = params.toString();
  try {
    return await apiFetch(
      `/api/admin/owner-learning-reviews/${encodeURIComponent(reviewId)}/diagnostics/${encodeURIComponent(diagnosticId)}/content${query ? `?${query}` : ""}`,
    );
  } catch (error) {
    if (
      error instanceof ApiError &&
      error.status === 503 &&
      error.payload?.schemaVersion === 1 &&
      (error.payload.state === "integrity_mismatch" || error.payload.state === "storage_error") &&
      typeof error.payload.error === "string" &&
      typeof error.payload.retryable === "boolean"
    ) {
      return error.payload as AdminOwnerLearningFailureContent;
    }
    throw error;
  }
}
