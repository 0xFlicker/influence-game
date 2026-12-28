import { gamePathSegment } from "../game-links";
import type { GameSummary } from "./games";
import { apiFetch } from "./transport";

export interface AdminHouseCutsSummary {
  ready: number;
  failed: number;
  pending: number;
  missing: number;
}

export interface AdminGameSummary extends GameSummary {
  hidden: boolean;
  hiddenAt?: string;
  providerSuspended?: boolean;
  cost?: AdminGameCostSummary | null;
  viewCount?: number;
  completionSettlement: GameCompletionSettlementSummary;
  houseCuts?: AdminHouseCutsSummary;
  providerFailures?: AdminProviderFailureSummary | AdminProviderFailureSummaryUnavailable;
}

export type ProductionGameSummary = Pick<
  AdminGameSummary,
  | "id"
  | "slug"
  | "status"
  | "episode"
  | "season"
  | "hidden"
  | "playerCount"
  | "completionSettlement"
  | "winner"
  | "modelLabel"
> & { gameKind?: "influence" | "werewolf" };

export type AdminProviderFailureState = "recovered" | "terminal" | "degraded" | "transitioned";

export interface AdminProviderFailureSummary {
  schemaVersion: 1;
  state: "empty" | AdminProviderFailureState;
  failureCount: number;
  exactFailureCount: number;
  rateLimitCount: number;
  recoveredCount: number;
  terminalCount: number;
  degradedCount: number;
  transitionedCount: number;
  lastFailureAt: string | null;
}

export interface AdminProviderFailureSummaryUnavailable {
  schemaVersion: 1;
  state: "unavailable";
  error: string;
  retryable: boolean;
}

export interface AdminProviderFailureAttempt {
  kind: "attempt";
  id: string;
  logicalCallId: string;
  occurredAt: string;
  state: AdminProviderFailureState;
  actorName: string;
  actorRole: string;
  action: string;
  phase: string | null;
  round: number | null;
  providerProfileId: string;
  transport: string;
  modelName: string;
  attemptOrdinal: number;
  outcomeKind: string;
  outcomeMessage: string | null;
  retryable: boolean | null;
  disposition: string | null;
  providerRequestId: string | null;
  evidence: {
    state: "available" | "degraded" | "unavailable";
    manifestId: string | null;
    error: string | null;
  };
}

export interface AdminProviderFailureRateLimit {
  kind: "rate_limit";
  id: string;
  logicalCallId: string;
  occurredAt: string;
  state: AdminProviderFailureState;
  actorName: string;
  actorRole: string;
  action: string;
  phase: string | null;
  round: number | null;
  count: number;
  outcome: "pending" | "recovered" | "exhausted";
  terminalReason: string | null;
}

export interface AdminProviderFailureDetail {
  schemaVersion: 1;
  gameId: string;
  summary: AdminProviderFailureSummary;
  budgets: AdminProviderFailureBudget[];
  failures: Array<AdminProviderFailureAttempt | AdminProviderFailureRateLimit>;
  page: {
    limit: number;
    returned: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
}

export interface AdminProviderFailureBudget {
  scope?: "contestants" | "house";
  catalogId: string;
  providerProfileId: string;
  modelName: string;
  role: "primary" | "fallback";
  usedCalls: number;
  maxCallsPerGame: number | null;
  remainingCalls: number | null;
  state: "unbounded" | "available" | "exhausted";
  cost: {
    state: "no_calls" | "actual" | "estimated" | "unavailable";
    callCount: number;
    actualCostMicrousd: number;
    estimatedCostMicrousd: number;
    unpricedCallCount: number;
  };
}

export interface AdminProviderFailureContent {
  schemaVersion: 1;
  state: "partial" | "complete" | "final_chunk";
  content: string;
  contentType?: string;
  byteLength: number;
  returnedByteLength: number;
  totalByteLength?: number;
  offsetBytes: number;
  nextOffsetBytes?: number;
  truncated: boolean;
  sha256: string;
  hashScope: "complete_object" | "chunk";
}

export interface GameCompletionSettlementSummary {
  schemaVersion: 1;
  state: "not_applicable" | "pending" | "repair_required" | "completed";
  retryEligible: boolean;
  attemptCount: number;
  resultHash: string | null;
  boundary: {
    ownerEpoch: string;
    finalEventSequence: number;
    finalEventHash: string;
  } | null;
  failureCode: string | null;
  capturedAt: string | null;
  retryReadyAt: string | null;
  lastAttemptedAt: string | null;
  completedAt: string | null;
}

export interface RetryGameSettlementResult {
  outcome: "completed" | "already_completed";
  settlement: GameCompletionSettlementSummary;
  watchRefreshed: boolean;
  mediaReconciliation: {
    outcome: "queued" | "waiting_inputs" | "suppressed" | "not_completed";
    gameId: string;
    previousRenderVersion: number | null;
    currentRenderVersion: number | null;
  } | null;
}

export type AdminGameCostState = "no_calls" | "unavailable" | "estimated" | "actual";

export interface AdminGameCostSummary {
  callCount: number;
  failedCallCount: number;
  unpricedCallCount: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  actualCostMicrousd: number;
  estimatedCostMicrousd: number;
  totalCostMicrousd?: number;
  totalCostUsd?: number;
  costSource?: string;
  costCurrency: string;
  costSourceCounts: Record<string, number>;
  captureSourceCounts: Record<string, number>;
  providerNativeTotals: Record<string, number>;
  lastEntryAt?: string;
  state: AdminGameCostState;
}

export interface AdminGameCostDetail extends AdminGameCostSummary {
  gameId: string;
  ownerEpochBreakdowns: Array<{
    ownerEpoch: string;
    summary: AdminGameCostSummary;
  }>;
  breakdowns: Record<
    string,
    Record<
      string,
      {
        callCount: number;
        actualCostMicrousd: number;
        estimatedCostMicrousd: number;
        totalTokens: number;
      }
    >
  >;
  expensiveCalls: Array<{
    actorName?: string | null;
    actorRole?: string | null;
    action?: string | null;
    phase?: string | null;
    round?: number | null;
    provider?: string | null;
    modelName?: string | null;
    costSource: string;
    actualCostMicrousd?: number | null;
    estimatedCostMicrousd?: number | null;
    totalTokens: number;
    callStatus: string;
  }>;
  retryFailureSpend: {
    failedCallCount: number;
    retryCallCount: number;
    actualCostMicrousd: number;
    estimatedCostMicrousd: number;
  };
  backfill: {
    traceBackfilledEntries: number;
    terminalBackfilledEntries: number;
    hasTerminalAggregate: boolean;
  };
  pricing: {
    rateCardVersions: string[];
    pricingSourceIds: string[];
    pricedAt: string[];
  };
  reconciliation: Array<Record<string, unknown>>;
  promptReuse?: {
    version: number;
    coverage: "none" | "partial";
    ownerEpochs: Array<{
      ownerEpoch: string;
      requestCount: number;
      comparableCount: number;
      reusableCharacters: number;
      reusableTokenEstimate: number;
      firstBreakCounts: Record<string, number>;
      watermark: number;
      coverage: string;
    }>;
  };
}

export async function listAdminGames(): Promise<AdminGameSummary[]> {
  return apiFetch("/api/admin/games", { cache: "no-store" });
}

export async function getAdminProviderFailures(
  idOrSlug: string,
  options: { cursor?: string; limit?: number } = {},
): Promise<AdminProviderFailureDetail> {
  const query = new URLSearchParams();
  if (options.cursor !== undefined) query.set("cursor", options.cursor);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  const suffix = query.size > 0 ? `?${query}` : "";
  return apiFetch(`/api/admin/games/${gamePathSegment(idOrSlug)}/provider-failures${suffix}`, {
    cache: "no-store",
  });
}

export async function getAdminProviderFailureContent(
  idOrSlug: string,
  manifestId: string,
  options: { offsetBytes?: number; maxBytes?: number } = {},
): Promise<AdminProviderFailureContent> {
  const query = new URLSearchParams();
  if (options.offsetBytes !== undefined) query.set("offsetBytes", String(options.offsetBytes));
  if (options.maxBytes !== undefined) query.set("maxBytes", String(options.maxBytes));
  return apiFetch(
    `/api/admin/games/${gamePathSegment(idOrSlug)}/provider-failures/${encodeURIComponent(manifestId)}/content?${query}`,
    { cache: "no-store" },
  );
}

export async function retryGameSettlement(
  idOrSlug: string,
  reason: string,
): Promise<RetryGameSettlementResult> {
  return apiFetch(`/api/admin/games/${gamePathSegment(idOrSlug)}/completion-settlement/retry`, {
    method: "POST",
    body: JSON.stringify({ reason, confirmation: "RETRY_SETTLEMENT" }),
  });
}

export async function getAdminGameCosts(idOrSlug: string): Promise<AdminGameCostDetail> {
  return apiFetch(`/api/admin/games/${gamePathSegment(idOrSlug)}/costs`);
}

export async function backfillAdminGameCosts(idOrSlug: string): Promise<{
  gameId: string;
  inserted: number;
  skipped: number;
  rebuilt: boolean;
  diagnostics: string[];
}> {
  return apiFetch(`/api/admin/games/${gamePathSegment(idOrSlug)}/costs/backfill`, { method: "POST" });
}
