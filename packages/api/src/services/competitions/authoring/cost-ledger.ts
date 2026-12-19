import type { ProviderAttemptRecord } from "@influence/engine";

export type BuildCostPhase =
  | "naming"
  | "planning"
  | "audit"
  | "engine"
  | "engine_critic"
  | "rendering"
  | "visual_critic"
  | "room_backgrounds"
  | "qualification_playtest";

export interface BuildPhaseCostEntry {
  phase: BuildCostPhase;
  model: string;
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  estimatedCostUsd: number;
  reportedSpendUsd: number | null;
  /** Reconciled phase cost in USD (reported spend when available, otherwise token-based estimate). */
  effectiveCostUsd?: number;
  unpricedCalls: number;
}

export function effectivePhaseCostUsd(entry: Pick<BuildPhaseCostEntry, "estimatedCostUsd" | "reportedSpendUsd" | "effectiveCostUsd">): number {
  if (entry.effectiveCostUsd !== undefined) return entry.effectiveCostUsd;
  if (entry.reportedSpendUsd !== null && entry.reportedSpendUsd > 0) {
    return Math.max(entry.estimatedCostUsd, entry.reportedSpendUsd);
  }
  return entry.estimatedCostUsd;
}

export function recordPhaseCost(
  ledger: BuildPhaseCostEntry[],
  delta: {
    phase: BuildCostPhase;
    model: string;
    calls?: number;
    promptTokens?: number;
    cachedTokens?: number;
    completionTokens?: number;
    reasoningTokens?: number;
    estimatedCostUsd?: number;
    reportedSpendUsd?: number | null;
    effectiveCostUsd?: number;
    unpricedCalls?: number;
  },
): BuildPhaseCostEntry[] {
  const deltaEst = delta.estimatedCostUsd ?? 0;
  const deltaRep = delta.reportedSpendUsd ?? null;
  const deltaEff = delta.effectiveCostUsd ?? (deltaRep !== null ? Math.max(deltaEst, deltaRep) : deltaEst);
  const existing = ledger.find(entry => entry.phase === delta.phase && entry.model === delta.model);
  if (existing) {
    existing.calls += delta.calls ?? 1;
    existing.promptTokens += delta.promptTokens ?? 0;
    existing.cachedTokens += delta.cachedTokens ?? 0;
    existing.completionTokens += delta.completionTokens ?? 0;
    existing.reasoningTokens += delta.reasoningTokens ?? 0;
    existing.estimatedCostUsd += deltaEst;
    if (deltaRep !== null) {
      existing.reportedSpendUsd = (existing.reportedSpendUsd ?? 0) + deltaRep;
    }
    existing.effectiveCostUsd = effectivePhaseCostUsd(existing) + deltaEff;
    existing.unpricedCalls += delta.unpricedCalls ?? 0;
    return ledger;
  }
  ledger.push({
    phase: delta.phase,
    model: delta.model,
    calls: delta.calls ?? 1,
    promptTokens: delta.promptTokens ?? 0,
    cachedTokens: delta.cachedTokens ?? 0,
    completionTokens: delta.completionTokens ?? 0,
    reasoningTokens: delta.reasoningTokens ?? 0,
    estimatedCostUsd: deltaEst,
    reportedSpendUsd: deltaRep,
    effectiveCostUsd: deltaEff,
    unpricedCalls: delta.unpricedCalls ?? 0,
  });
  return ledger;
}

export function recordProviderAttemptCost(
  ledger: BuildPhaseCostEntry[],
  phase: BuildCostPhase,
  model: string,
  record: Pick<ProviderAttemptRecord, "accounting">,
  estimatedCostUsd: number | undefined,
): BuildPhaseCostEntry[] {
  const usage = record.accounting?.usage;
  const reportedSpendUsd = record.accounting?.actualCostMicrousd !== undefined
    ? record.accounting.actualCostMicrousd / 1_000_000
    : null;
  const unpriced = (estimatedCostUsd === undefined && reportedSpendUsd === null) || record.accounting?.partialUsage ? 1 : 0;
  return recordPhaseCost(ledger, {
    phase,
    model,
    calls: 1,
    promptTokens: usage?.promptTokens ?? 0,
    cachedTokens: usage?.cachedTokens ?? 0,
    completionTokens: usage?.completionTokens ?? 0,
    reasoningTokens: usage?.reasoningTokens ?? 0,
    estimatedCostUsd: estimatedCostUsd ?? 0,
    reportedSpendUsd,
    effectiveCostUsd: reportedSpendUsd ?? estimatedCostUsd ?? 0,
    unpricedCalls: unpriced,
  });
}
