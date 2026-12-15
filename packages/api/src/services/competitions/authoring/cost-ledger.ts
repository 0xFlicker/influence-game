import type { ProviderAttemptRecord } from "@influence/engine";

export type BuildCostPhase =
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
  unpricedCalls: number;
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
    unpricedCalls?: number;
  },
): BuildPhaseCostEntry[] {
  const existing = ledger.find(entry => entry.phase === delta.phase && entry.model === delta.model);
  if (existing) {
    existing.calls += delta.calls ?? 1;
    existing.promptTokens += delta.promptTokens ?? 0;
    existing.cachedTokens += delta.cachedTokens ?? 0;
    existing.completionTokens += delta.completionTokens ?? 0;
    existing.reasoningTokens += delta.reasoningTokens ?? 0;
    existing.estimatedCostUsd += delta.estimatedCostUsd ?? 0;
    if (delta.reportedSpendUsd !== undefined && delta.reportedSpendUsd !== null) {
      existing.reportedSpendUsd = (existing.reportedSpendUsd ?? 0) + delta.reportedSpendUsd;
    }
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
    estimatedCostUsd: delta.estimatedCostUsd ?? 0,
    reportedSpendUsd: delta.reportedSpendUsd ?? null,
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
  const unpriced = estimatedCostUsd === undefined || record.accounting?.partialUsage ? 1 : 0;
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
    unpricedCalls: unpriced,
  });
}
