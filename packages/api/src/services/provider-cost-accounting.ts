import { createHash, randomUUID } from "crypto";
import { ordinaryGameFilter } from "./game-visibility";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  estimateCostForKnownModel, modelRateCard, estimateRouteCost, type ModelRateCard,
  estimateTierAwareOpenAICost,
  type PrivateDecisionTrace,
  type ProviderAttemptAccountingFacts,
  type TokenUsage,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import type {
  OwnerLearningCallCostReceipt,
  OwnerLearningTokenReceipt,
} from "./owner-learning-contracts.js";

const PRICING_SOURCE_ID = "engine.MODEL_PRICING";
const FLEX_PRICING_SOURCE_ID = "engine.OPENAI_FLEX_MODEL_PRICING";
const RATE_CARD_VERSION = "2026-08-24";

const PROVIDER_SNAPSHOT_RATE_CARDS = {
  "gpt-5.4-nano-2026-03-17": "gpt-5.4-nano",
} as const;

const UNSAFE_KEY_PATTERN = /prompt|messages|response|content|tool|arguments|thinking|reasoning|key|secret|token/i;

type SpendRow = typeof schema.gameProviderSpendEntries.$inferSelect;
type SpendInsert = typeof schema.gameProviderSpendEntries.$inferInsert;
type CostAccountingTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export interface RecordProviderSpendForTraceInput {
  gameId: string;
  ownerEpoch: string;
  trace: PrivateDecisionTrace;
  eventSequence?: number;
  traceManifestId?: string;
  now?: Date;
}

export interface RecordProviderSpendResult {
  inserted: boolean;
  sourceKey: string;
}

export interface RecordProviderSpendForAttemptInput {
  rateCard?: ModelRateCard | null;
  id: string;
  logicalCallId: string;
  gameId: string;
  ownerEpoch: string | null;
  attemptOrdinal: number;
  actorId?: string | null;
  actorName: string;
  actorRole: string;
  action: string;
  phase?: string | null;
  round?: number | null;
  transport: string;
  providerProfileId: string;
  catalogId?: string | null;
  modelName: string;
  completedAt: string;
  latencyMs?: number;
  outcomeKind: string;
  attemptStatus?: "terminal" | "indeterminate" | "response_captured";
  indeterminateReason?: string;
  providerRequestId?: string | null;
  accounting?: ProviderAttemptAccountingFacts | null;
  now?: Date;
}

export interface BackfillGameCostResult {
  gameId: string;
  inserted: number;
  skipped: number;
  rebuilt: boolean;
  diagnostics: string[];
}

export type GameTotalCostSource = "ledger" | "legacy_token_usage" | "none";

export interface LegacyTokenUsageCostSummary {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostMicrousd: number;
  estimatedCostUsd: number;
  finishedAt?: string;
}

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
  totalCostMicrousd: number;
  totalCostUsd: number;
  costSource: GameTotalCostSource;
  costCurrency: string;
  costSourceCounts: Record<string, number>;
  captureSourceCounts: Record<string, number>;
  providerNativeTotals: Record<string, number>;
  lastEntryAt?: string;
  state: "no_calls" | "unavailable" | "estimated" | "actual";
}

export interface AdminGameCostDetail extends AdminGameCostSummary {
  gameId: string;
  legacyTokenUsage?: LegacyTokenUsageCostSummary;
  ownerEpochBreakdowns: Array<{
    ownerEpoch: string;
    summary: AdminGameCostSummary;
  }>;
  breakdowns: Record<string, unknown>;
  expensiveCalls: Array<Record<string, unknown>>;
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
}

export interface ProviderUsageCeilingQuoteInput {
  modelSnapshot: string;
  promptTokenCeiling: number;
  cachedPromptTokenCeiling: number;
  outputTokenCeiling: number;
  serviceTier?: "flex";
}

export type ProviderUsageCeilingQuote =
  | {
      status: "estimated";
      estimatedCostUsd: number;
      estimatedCostMicrousd: number;
      pricingSourceId: string;
      rateCardVersion: string;
    }
  | {
      status: "unavailable";
      pricingSourceId: null;
      rateCardVersion: null;
    };

/**
 * Quotes a bounded provider request using an explicitly pinned model snapshot.
 * Snapshot aliases are intentionally rejected so preflight never prices a
 * request against a rate card it cannot prove applies.
 */
export function quoteProviderUsageCeiling(
  input: ProviderUsageCeilingQuoteInput,
): ProviderUsageCeilingQuote {
  const model = PROVIDER_SNAPSHOT_RATE_CARDS[
    input.modelSnapshot as keyof typeof PROVIDER_SNAPSHOT_RATE_CARDS
  ];
  if (!model ||
      !Number.isSafeInteger(input.promptTokenCeiling) || input.promptTokenCeiling < 0 ||
      !Number.isSafeInteger(input.cachedPromptTokenCeiling) || input.cachedPromptTokenCeiling < 0 ||
      input.cachedPromptTokenCeiling > input.promptTokenCeiling ||
      !Number.isSafeInteger(input.outputTokenCeiling) || input.outputTokenCeiling < 0) {
    return {
      status: "unavailable",
      pricingSourceId: null,
      rateCardVersion: null,
    };
  }

  const usage = {
    promptTokens: input.promptTokenCeiling,
    cachedTokens: input.cachedPromptTokenCeiling,
    completionTokens: input.outputTokenCeiling,
    reasoningTokens: 0,
    totalTokens: input.promptTokenCeiling + input.outputTokenCeiling,
    callCount: 1,
    emptyResponses: 0,
  };
  const totalCost = input.serviceTier === "flex"
    ? estimateTierAwareOpenAICost({ flex: usage }, model)?.totalCost
    : estimateCostForKnownModel(usage, model)?.totalCost;
  if (totalCost === undefined) {
    return {
      status: "unavailable",
      pricingSourceId: null,
      rateCardVersion: null,
    };
  }

  return {
    status: "estimated",
    estimatedCostUsd: totalCost,
    estimatedCostMicrousd: Math.max(0, Math.round(totalCost * 1_000_000)),
    pricingSourceId: input.serviceTier === "flex"
      ? FLEX_PRICING_SOURCE_ID
      : PRICING_SOURCE_ID,
    rateCardVersion: RATE_CARD_VERSION,
  };
}

export function estimateProviderUsageForSnapshot(input: {
  modelSnapshot: string;
  serviceTier: "flex";
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}): ProviderUsageCeilingQuote {
  return quoteProviderUsageCeiling({
    modelSnapshot: input.modelSnapshot,
    promptTokenCeiling: input.inputTokens,
    cachedPromptTokenCeiling: input.cachedInputTokens,
    outputTokenCeiling: input.outputTokens,
    serviceTier: input.serviceTier,
  });
}

export function priceOwnerLearningTokenReceipt(input: {
  effectiveTier: string;
  tokenReceipt: OwnerLearningTokenReceipt;
  modelId?: string;
  now?: Date;
}): OwnerLearningCallCostReceipt {
  if (
    input.effectiveTier !== "flex"
    && input.effectiveTier !== "auto"
    && input.effectiveTier !== "default"
  ) {
    return { costSource: "unavailable" };
  }
  const promptTokens = input.tokenReceipt.inputTokens;
  const cachedTokens = input.tokenReceipt.cachedInputTokens ?? 0;
  const completionTokens = input.tokenReceipt.totalOutputTokens;
  if (
    promptTokens == null
    || completionTokens == null
    || !Number.isSafeInteger(promptTokens)
    || !Number.isSafeInteger(cachedTokens)
    || !Number.isSafeInteger(completionTokens)
    || promptTokens < 0
    || cachedTokens < 0
    || cachedTokens > promptTokens
    || completionTokens < 0
  ) {
    return { costSource: "unavailable" };
  }
  const usage: TokenUsage = {
    promptTokens,
    cachedTokens,
    completionTokens,
    reasoningTokens: input.tokenReceipt.reasoningTokens ?? 0,
    totalTokens: promptTokens + completionTokens,
    callCount: 1,
    emptyResponses: 0,
  };
  const modelId = input.modelId?.trim() || "gpt-6.1-terra";
  const flex = input.effectiveTier === "flex";
  const estimatedCostUsd = flex
    ? estimateTierAwareOpenAICost({ flex: usage }, modelId)?.totalCost
    : estimateCostForKnownModel(usage, modelId)?.totalCost;
  if (estimatedCostUsd == null) return { costSource: "unavailable" };
  return {
    costSource: "estimated",
    estimatedCostMicrousd: Math.max(0, Math.round(estimatedCostUsd * 1_000_000)),
    pricingSourceId: flex ? FLEX_PRICING_SOURCE_ID : PRICING_SOURCE_ID,
    rateCardVersion: RATE_CARD_VERSION,
    pricedAt: (input.now ?? new Date()).toISOString(),
  };
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function integerish(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n === undefined ? undefined : Math.max(0, Math.round(n));
}

function positiveInteger(value: unknown): number | undefined {
  const n = integerish(value);
  return n !== undefined && n > 0 ? n : undefined;
}

function safeString(value: unknown, maxLength = 240): string | undefined {
  if (typeof value !== "string") return undefined;
  if (UNSAFE_KEY_PATTERN.test(value)) return "[redacted]";
  return value.slice(0, maxLength);
}

function sanitizeForAccounting(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return safeString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    if (depth >= 4) return "[redacted]";
    return value.slice(0, 25).map((item) => sanitizeForAccounting(item, depth + 1));
  }
  const record = asRecord(value);
  if (!record) return undefined;
  if (depth >= 4) return "[redacted]";

  const safe: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    const safeKey = key.slice(0, 80);
    if (UNSAFE_KEY_PATTERN.test(key)) {
      safe[safeKey] = "[redacted]";
      continue;
    }
    const sanitized = sanitizeForAccounting(child, depth + 1);
    if (sanitized !== undefined) safe[safeKey] = sanitized;
  }
  return safe;
}

function pickUsageFromRaw(raw: unknown): NonNullable<PrivateDecisionTrace["usage"]> | undefined {
  const rawRecord = asRecord(raw);
  const usageRecord = asRecord(rawRecord?.usage);
  if (!usageRecord) return undefined;

  const completionDetails = asRecord(usageRecord.completion_tokens_details) ?? {};
  const promptDetails = asRecord(usageRecord.prompt_tokens_details) ?? {};
  const inputDetails = asRecord(usageRecord.input_tokens_details) ?? {};
  const outputDetails = asRecord(usageRecord.output_tokens_details) ?? {};
  const routerBilling = asRecord(usageRecord.imgnai);
  const diagnostics: string[] = [];
  if ("imgnai" in usageRecord && !routerBilling) diagnostics.push("malformed_router_billing");

  const promptTokens = integerish(usageRecord.prompt_tokens) ?? integerish(usageRecord.input_tokens);
  const completionTokens = integerish(usageRecord.completion_tokens) ?? integerish(usageRecord.output_tokens);
  const cachedTokens =
    integerish(promptDetails.cached_tokens) ??
    integerish(inputDetails.cached_tokens);
  const cacheWriteTokens =
    integerish(promptDetails.cache_write_tokens) ??
    integerish(inputDetails.cache_write_tokens);
  const reasoningTokens =
    integerish(completionDetails.reasoning_tokens) ??
    integerish(outputDetails.reasoning_tokens);
  const totalTokens =
    integerish(usageRecord.total_tokens) ??
    ((promptTokens ?? 0) + (completionTokens ?? 0) || undefined);

  const usage: NonNullable<PrivateDecisionTrace["usage"]> = {
    ...(promptTokens !== undefined && { promptTokens }),
    ...(completionTokens !== undefined && { completionTokens }),
    ...(cachedTokens !== undefined && { cachedTokens }),
    ...(cacheWriteTokens !== undefined && { cacheWriteTokens }),
    ...(reasoningTokens !== undefined && { reasoningTokens }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(routerBilling && { routerBilling }),
    ...(diagnostics.length > 0 && { diagnostics }),
  };
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function normalizedUsage(trace: PrivateDecisionTrace): NonNullable<PrivateDecisionTrace["usage"]> {
  const rawUsage = pickUsageFromRaw(trace.response.raw);
  const usage = trace.usage ?? rawUsage ?? {};
  return {
    promptTokens: usage.promptTokens ?? rawUsage?.promptTokens ?? 0,
    completionTokens: usage.completionTokens ?? rawUsage?.completionTokens ?? 0,
    cachedTokens: usage.cachedTokens ?? rawUsage?.cachedTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? rawUsage?.cacheWriteTokens ?? 0,
    reasoningTokens: usage.reasoningTokens ?? rawUsage?.reasoningTokens ?? 0,
    totalTokens: usage.totalTokens ??
      rawUsage?.totalTokens ??
      ((usage.promptTokens ?? rawUsage?.promptTokens ?? 0) + (usage.completionTokens ?? rawUsage?.completionTokens ?? 0)),
    ...(usage.routerBilling ?? rawUsage?.routerBilling
      ? { routerBilling: usage.routerBilling ?? rawUsage?.routerBilling }
      : {}),
    ...(usage.diagnostics ?? rawUsage?.diagnostics
      ? { diagnostics: [...(usage.diagnostics ?? []), ...(rawUsage?.diagnostics ?? [])] }
      : {}),
  };
}

function providerResponseId(trace: PrivateDecisionTrace): string | undefined {
  const raw = asRecord(trace.response.raw);
  return safeString(raw?.id, 128);
}

function effectiveOpenAIServiceTier(trace: PrivateDecisionTrace): string | undefined {
  if (trace.model.provider !== "openai") return undefined;
  return safeString(asRecord(trace.response.raw)?.service_tier, 40);
}

function effectiveServiceTierFromMetadata(metadata: Record<string, unknown> | undefined): string | undefined {
  return safeString(metadata?.effectiveServiceTier, 40);
}

function pricingSourceIdFor(effectiveServiceTier: string | undefined): string {
  return effectiveServiceTier === "flex" ? FLEX_PRICING_SOURCE_ID : PRICING_SOURCE_ID;
}

function safeSpendMetadata(
  metadata: Record<string, unknown>,
  cacheWriteTokens: number | undefined,
): Record<string, unknown> {
  const safe = sanitizeForAccounting(metadata) as Record<string, unknown>;
  if (cacheWriteTokens !== undefined && cacheWriteTokens > 0) safe.cacheWriteTokens = cacheWriteTokens;
  return safe;
}

function callIdForTrace(input: RecordProviderSpendForTraceInput): string {
  const responseId = providerResponseId(input.trace);
  return sha256({
    gameId: input.gameId,
    ownerEpoch: input.ownerEpoch,
    eventSequence: input.eventSequence ?? input.trace.boundary?.finalEventSequence,
    createdAt: input.trace.createdAt,
    actor: input.trace.actor,
    action: input.trace.action,
    phase: input.trace.phase,
    round: input.trace.round,
    model: input.trace.model,
    responseId,
    finishReason: input.trace.response.finishReason,
  }).slice(0, 32);
}

function extractRouterActualMicrousd(routerBilling: Record<string, unknown> | undefined): number | undefined {
  if (!routerBilling) return undefined;
  const directMicro = integerish(routerBilling.cost_microusd) ?? integerish(routerBilling.costMicrousd);
  if (directMicro !== undefined) return directMicro;
  const usd =
    finiteNumber(routerBilling.providerCostUsd) ??
    finiteNumber(routerBilling.provider_cost_usd) ??
    finiteNumber(routerBilling.cost_usd) ??
    finiteNumber(routerBilling.costUsd) ??
    finiteNumber(routerBilling.total_usd) ??
    finiteNumber(routerBilling.totalUsd) ??
    finiteNumber(routerBilling.amount_usd) ??
    finiteNumber(routerBilling.amountUsd) ??
    finiteNumber(routerBilling.usd) ??
    finiteNumber(routerBilling.paid_usdc) ??
    finiteNumber(routerBilling.paidUsdc);
  return usd === undefined ? undefined : Math.max(0, Math.round(usd * 1_000_000));
}

function extractProviderNative(routerBilling: Record<string, unknown> | undefined): {
  unit?: string;
  amount?: string;
} {
  if (!routerBilling) return {};
  const credits =
    finiteNumber(routerBilling.credits_charged) ??
    finiteNumber(routerBilling.creditsCharged) ??
    finiteNumber(routerBilling.credits);
  if (credits !== undefined) {
    return { unit: "katana_credit", amount: String(credits) };
  }
  const amount = finiteNumber(routerBilling.amount);
  const unit = safeString(routerBilling.unit, 40);
  return amount !== undefined && unit ? { unit, amount: String(amount) } : {};
}

function estimateMicrousd(
  usage: NonNullable<PrivateDecisionTrace["usage"]>,
  model: string,
  effectiveServiceTier?: string,
): number | undefined {
  const promptTokens = usage.promptTokens ?? 0;
  const cachedTokens = usage.cachedTokens ?? 0;
  const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
  const completionTokens = usage.completionTokens ?? 0;
  const reasoningTokens = usage.reasoningTokens ?? 0;
  const totalTokens = usage.totalTokens ?? (promptTokens + completionTokens);
  const hasPricedBuckets = promptTokens > 0 || cachedTokens > 0 || completionTokens > 0;
  const totalUsage: TokenUsage = {
    promptTokens: hasPricedBuckets ? promptTokens : totalTokens,
    cachedTokens: hasPricedBuckets ? cachedTokens : 0,
    cacheWriteTokens: hasPricedBuckets ? cacheWriteTokens : 0,
    completionTokens: hasPricedBuckets ? completionTokens : 0,
    reasoningTokens,
    totalTokens,
    callCount: 1,
    emptyResponses: 0,
  };
  const totalCost = effectiveServiceTier === "flex"
    ? estimateTierAwareOpenAICost({ flex: totalUsage }, model)?.totalCost
    : estimateCostForKnownModel(totalUsage, model)?.totalCost;
  return totalCost === undefined ? undefined : Math.max(0, Math.round(totalCost * 1_000_000));
}

function usesTotalOnlyPricingFallback(usage: NonNullable<PrivateDecisionTrace["usage"]>): boolean {
  const promptTokens = usage.promptTokens ?? 0;
  const cachedTokens = usage.cachedTokens ?? 0;
  const completionTokens = usage.completionTokens ?? 0;
  const totalTokens = usage.totalTokens ?? 0;
  return totalTokens > 0 && promptTokens === 0 && cachedTokens === 0 && completionTokens === 0;
}

function costStateFor(summary: Pick<AdminGameCostSummary, "callCount" | "actualCostMicrousd" | "estimatedCostMicrousd" | "unpricedCallCount">): AdminGameCostSummary["state"] {
  if (summary.callCount === 0) return "no_calls";
  if (summary.actualCostMicrousd > 0) return "actual";
  if (summary.estimatedCostMicrousd > 0) return "estimated";
  if (summary.unpricedCallCount > 0) return "unavailable";
  return "unavailable";
}

function callStatusForFinishReason(finishReason: string | null | undefined): SpendInsert["callStatus"] {
  const normalized = finishReason?.toLowerCase();
  if (!normalized) return "unknown";
  if (["stop", "completed", "tool_calls"].includes(normalized)) return "succeeded";
  if (["error", "failed", "incomplete", "cancelled", "length", "content_filter"].includes(normalized)) {
    return "failed";
  }
  return "unknown";
}

export function microusdToUsd(microusd: number): number {
  return Math.round(microusd) / 1_000_000;
}

export function ledgerCostSourceFor(
  summary: Pick<AdminGameCostSummary, "callCount" | "actualCostMicrousd" | "estimatedCostMicrousd" | "unpricedCallCount">,
): "ledger" | "none" {
  if (summary.callCount <= 0) return "none";
  if (summary.actualCostMicrousd > 0 || summary.estimatedCostMicrousd > 0) return "ledger";
  return summary.unpricedCallCount < summary.callCount ? "ledger" : "none";
}

export function parseLegacyTokenUsageSummary(
  tokenUsageRaw: string | null | undefined,
  finishedAt?: string | null,
): LegacyTokenUsageCostSummary | null {
  if (!tokenUsageRaw) return null;
  const snapshot = parseTokenUsageSnapshot(tokenUsageRaw);
  if (!snapshot) return null;
  const estimatedCostValue = finiteNumber(snapshot.estimatedCost);
  if (estimatedCostValue === undefined || estimatedCostValue < 0) return null;
  const estimatedCostMicrousd = Math.max(0, Math.round(estimatedCostValue * 1_000_000));
  const promptTokens = integerish(snapshot.promptTokens) ?? 0;
  const cachedTokens = integerish(snapshot.cachedTokens) ?? 0;
  const totalTokensRaw = integerish(snapshot.totalTokens);
  const completionTokens = integerish(snapshot.completionTokens)
    ?? (totalTokensRaw !== undefined ? Math.max(0, totalTokensRaw - promptTokens) : 0);
  const reasoningTokens = integerish(snapshot.reasoningTokens) ?? 0;
  const totalTokens = totalTokensRaw ?? (promptTokens + completionTokens);
  return {
    promptTokens,
    cachedTokens,
    completionTokens,
    reasoningTokens,
    totalTokens,
    estimatedCostMicrousd,
    estimatedCostUsd: microusdToUsd(estimatedCostMicrousd),
    ...(finishedAt ? { finishedAt } : {}),
  };
}

function emptySummary(): AdminGameCostSummary {
  return {
    callCount: 0,
    failedCallCount: 0,
    unpricedCallCount: 0,
    promptTokens: 0,
    cachedTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    actualCostMicrousd: 0,
    estimatedCostMicrousd: 0,
    totalCostMicrousd: 0,
    totalCostUsd: 0,
    costSource: "none",
    costCurrency: "USD",
    costSourceCounts: {},
    captureSourceCounts: {},
    providerNativeTotals: {},
    state: "no_calls",
  };
}

function incrementCount(target: Record<string, number>, key: string | null | undefined, amount = 1): void {
  const label = key || "unknown";
  target[label] = (target[label] ?? 0) + amount;
}

function recordOfNumbers(value: unknown): Record<string, number> {
  const record = asRecord(value);
  if (!record) return {};
  return Object.fromEntries(
    Object.entries(record)
      .map(([key, raw]) => [key, finiteNumber(raw)] as const)
      .filter((entry): entry is readonly [string, number] => entry[1] !== undefined),
  );
}

function addBreakdown(
  breakdowns: Record<string, Record<string, { callCount: number; actualCostMicrousd: number; estimatedCostMicrousd: number; totalTokens: number }>>,
  group: string,
  key: string | null | undefined,
  entry: SpendRow,
): void {
  const label = key || "unknown";
  const groupRecord = breakdowns[group] ?? {};
  const existing = groupRecord[label] ?? {
    callCount: 0,
    actualCostMicrousd: 0,
    estimatedCostMicrousd: 0,
    totalTokens: 0,
  };
  existing.callCount += 1;
  existing.actualCostMicrousd += entry.actualCostMicrousd ?? 0;
  existing.estimatedCostMicrousd += entry.estimatedCostMicrousd ?? 0;
  existing.totalTokens += entry.totalTokens;
  groupRecord[label] = existing;
  breakdowns[group] = groupRecord;
}

function summaryFromEntries(entries: SpendRow[]): AdminGameCostSummary & { breakdowns: Record<string, unknown> } {
  const summary = emptySummary();
  const costSourceCounts: Record<string, number> = {};
  const captureSourceCounts: Record<string, number> = {};
  const providerNativeTotals: Record<string, number> = {};
  const breakdowns: Record<string, Record<string, { callCount: number; actualCostMicrousd: number; estimatedCostMicrousd: number; totalTokens: number }>> = {};

  for (const entry of entries) {
    summary.callCount += 1;
    if (entry.callStatus === "failed") summary.failedCallCount += 1;
    if (entry.costSource === "unavailable") summary.unpricedCallCount += 1;
    summary.promptTokens += entry.promptTokens;
    summary.cachedTokens += entry.cachedTokens;
    summary.completionTokens += entry.completionTokens;
    summary.reasoningTokens += entry.reasoningTokens;
    summary.totalTokens += entry.totalTokens;
    summary.actualCostMicrousd += entry.actualCostMicrousd ?? 0;
    summary.estimatedCostMicrousd += entry.estimatedCostMicrousd ?? 0;
    incrementCount(costSourceCounts, entry.costSource);
    incrementCount(captureSourceCounts, entry.captureSource);
    if (entry.providerNativeUnit && entry.providerNativeAmount) {
      const parsed = Number(entry.providerNativeAmount);
      if (Number.isFinite(parsed)) {
        providerNativeTotals[entry.providerNativeUnit] = (providerNativeTotals[entry.providerNativeUnit] ?? 0) + parsed;
      }
    }
    addBreakdown(breakdowns, "provider", entry.provider, entry);
    addBreakdown(breakdowns, "model", entry.modelName, entry);
    addBreakdown(breakdowns, "actorRole", entry.actorRole, entry);
    addBreakdown(breakdowns, "actor", entry.actorName ?? entry.actorId, entry);
    addBreakdown(breakdowns, "action", entry.action, entry);
    addBreakdown(breakdowns, "phase", entry.phase, entry);
    addBreakdown(breakdowns, "round", entry.round === null ? undefined : String(entry.round), entry);
    addBreakdown(breakdowns, "ownerEpoch", entry.ownerEpoch, entry);
    const entryAt = entry.observedAt || entry.createdAt;
    if (!summary.lastEntryAt || entryAt > summary.lastEntryAt) summary.lastEntryAt = entryAt;
  }

  summary.costSourceCounts = costSourceCounts;
  summary.captureSourceCounts = captureSourceCounts;
  summary.providerNativeTotals = providerNativeTotals;
  summary.totalCostMicrousd = summary.actualCostMicrousd + summary.estimatedCostMicrousd;
  summary.totalCostUsd = microusdToUsd(summary.totalCostMicrousd);
  summary.costSource = ledgerCostSourceFor(summary);
  summary.state = costStateFor(summary);
  return { ...summary, breakdowns };
}

function rollupValues(
  gameId: string,
  ownerEpoch: string | null,
  rollupScope: "game" | "owner_epoch",
  entries: SpendRow[],
) {
  const summary = summaryFromEntries(entries);
  const sortedEntryTimes = entries
    .map((entry) => entry.observedAt || entry.createdAt)
    .sort();
  return {
    id: randomUUID(),
    gameId,
    ownerEpoch,
    rollupScope,
    callCount: summary.callCount,
    failedCallCount: summary.failedCallCount,
    unpricedCallCount: summary.unpricedCallCount,
    promptTokens: summary.promptTokens,
    cachedTokens: summary.cachedTokens,
    completionTokens: summary.completionTokens,
    reasoningTokens: summary.reasoningTokens,
    totalTokens: summary.totalTokens,
    actualCostMicrousd: summary.actualCostMicrousd,
    estimatedCostMicrousd: summary.estimatedCostMicrousd,
    providerNativeTotals: summary.providerNativeTotals,
    breakdowns: summary.breakdowns,
    costSourceCounts: summary.costSourceCounts,
    captureSourceCounts: summary.captureSourceCounts,
    firstEntryAt: sortedEntryTimes[0],
    lastEntryAt: sortedEntryTimes.at(-1),
    rebuiltAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

async function rebuildGameCostRollupsInTransaction(
  tx: CostAccountingTx,
  gameId: string,
  lock = true,
): Promise<void> {
  if (lock) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('game_cost_rollups'), hashtext(${gameId}))`);
  }

  const entries = await tx
    .select()
    .from(schema.gameProviderSpendEntries)
    .where(eq(schema.gameProviderSpendEntries.gameId, gameId));

  await tx
    .delete(schema.gameCostRollups)
    .where(eq(schema.gameCostRollups.gameId, gameId));

  if (entries.length === 0) return;

  await tx.insert(schema.gameCostRollups).values(rollupValues(gameId, null, "game", entries));

  const byOwnerEpoch = new Map<string, SpendRow[]>();
  for (const entry of entries) {
    if (!entry.ownerEpoch) continue;
    byOwnerEpoch.set(entry.ownerEpoch, [...(byOwnerEpoch.get(entry.ownerEpoch) ?? []), entry]);
  }

  if (byOwnerEpoch.size > 0) {
    await tx.insert(schema.gameCostRollups).values(
      [...byOwnerEpoch.entries()].map(([ownerEpoch, ownerEntries]) => (
        rollupValues(gameId, ownerEpoch, "owner_epoch", ownerEntries)
      )),
    );
  }
}

export async function rebuildGameCostRollups(db: DrizzleDB, gameId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await rebuildGameCostRollupsInTransaction(tx, gameId);
  });
}

export async function recordProviderSpendForTrace(
  db: DrizzleDB,
  input: RecordProviderSpendForTraceInput,
): Promise<RecordProviderSpendResult> {
  const usage = normalizedUsage(input.trace);
  const now = input.now ?? new Date();
  const callId = callIdForTrace(input);
  const sourceKey = `live:${input.gameId}:${input.ownerEpoch}:${callId}`;
  const eventSequence = positiveInteger(input.eventSequence ?? input.trace.boundary?.finalEventSequence);
  const routerBilling = asRecord(usage.routerBilling);
  const actualCostMicrousd = extractRouterActualMicrousd(routerBilling);
  const effectiveServiceTier = effectiveOpenAIServiceTier(input.trace);
  const estimatedCostMicrousd = actualCostMicrousd === undefined
    ? estimateMicrousd(usage, input.trace.model.name, effectiveServiceTier)
    : undefined;
  const providerNative = extractProviderNative(routerBilling);
  const costSource: SpendInsert["costSource"] =
    actualCostMicrousd !== undefined
      ? "router_actual"
      : estimatedCostMicrousd !== undefined
        ? "static_estimate"
        : "unavailable";
  const diagnostics = {
    items: [
      ...(usage.diagnostics ?? []),
      ...(costSource === "unavailable" ? ["cost_unavailable"] : []),
      ...(costSource === "static_estimate" && usesTotalOnlyPricingFallback(usage) ? ["aggregate_usage_estimate"] : []),
    ].map((item) => safeString(item)).filter(Boolean),
  };

  const inserted = await db
    .insert(schema.gameProviderSpendEntries)
    .values({
      id: randomUUID(),
      gameId: input.gameId,
      ownerEpoch: input.ownerEpoch,
      eventSequence,
      sourceKey,
      captureSource: "live_trace",
      costSource,
      callStatus: callStatusForFinishReason(input.trace.response.finishReason),
      callId,
      attemptOrdinal: 1,
      providerResponseId: providerResponseId(input.trace),
      traceManifestId: input.traceManifestId,
      actorId: input.trace.actor.id,
      actorName: input.trace.actor.name,
      actorRole: input.trace.actor.role,
      action: input.trace.action,
      phase: input.trace.phase,
      round: input.trace.round,
      provider: input.trace.model.provider,
      providerProfileId: input.trace.model.providerProfileId,
      catalogId: input.trace.model.catalogId,
      modelName: input.trace.model.name,
      apiSurface: input.trace.response.transport ?? "unknown",
      reasoningPolicy: input.trace.reasoningPolicy,
      requestedReasoningEffort: input.trace.requestedReasoningEffort,
      promptTokens: usage.promptTokens ?? 0,
      cachedTokens: usage.cachedTokens ?? 0,
      completionTokens: usage.completionTokens ?? 0,
      reasoningTokens: usage.reasoningTokens ?? 0,
      totalTokens: usage.totalTokens ?? ((usage.promptTokens ?? 0) + (usage.completionTokens ?? 0)),
      actualCostMicrousd,
      estimatedCostMicrousd,
      providerNativeUnit: providerNative.unit,
      providerNativeAmount: providerNative.amount,
      pricingSourceId: estimatedCostMicrousd !== undefined ? pricingSourceIdFor(effectiveServiceTier) : undefined,
      rateCardVersion: estimatedCostMicrousd !== undefined ? RATE_CARD_VERSION : undefined,
      pricedAt: estimatedCostMicrousd !== undefined ? now.toISOString() : undefined,
      routerBilling: sanitizeForAccounting(routerBilling) as Record<string, unknown> | undefined,
      diagnostics: sanitizeForAccounting(diagnostics) as Record<string, unknown>,
      safeMetadata: safeSpendMetadata({
        finishReason: input.trace.response.finishReason,
        hasTraceManifest: Boolean(input.traceManifestId),
        ...(effectiveServiceTier && { effectiveServiceTier }),
      }, usage.cacheWriteTokens),
      observedAt: input.trace.createdAt || now.toISOString(),
      updatedAt: now.toISOString(),
    })
    .onConflictDoNothing()
    .returning({ id: schema.gameProviderSpendEntries.id });

  if (inserted.length > 0) {
    await rebuildGameCostRollups(db, input.gameId);
  }

  return { inserted: inserted.length > 0, sourceKey };
}

/** Idempotent projection from the authoritative provider-attempt journal. */
export interface AttemptBudgetCostEstimate {
  actualCostMicrousd: number;
  estimatedCostMicrousd: number;
  missingCostEvidenceCount: number;
}

/**
 * Pure mirror of `recordProviderSpendForAttempt` pricing logic for in-flight intra-turn
 * checkpointed rounds before `onTerminal` flushes the attempt into `game_cost_rollups`.
 */
export function estimateAttemptCostForBudget(input: {
  providerProfileId: string;
  catalogId?: string | null;
  modelName: string;
  accounting?: ProviderAttemptAccountingFacts | null;
  rateCard?: ModelRateCard | null;
}): AttemptBudgetCostEstimate {
  const usage = input.accounting?.usage ?? {};
  const hasReportedUsage = Object.values(usage).some((value) => value !== undefined);
  const frozenCard =
    input.rateCard === undefined
      ? modelRateCard(
          input.catalogId ?? `${input.providerProfileId}:${input.modelName}`,
          input.accounting?.effectiveServiceTier,
        )
      : input.rateCard;
  const unknownTier =
    input.accounting?.effectiveServiceTier
    && ((input.providerProfileId === "anthropic" && input.accounting.effectiveServiceTier !== "standard")
      || (input.providerProfileId === "google" && !["default", "standard", "flex"].includes(input.accounting.effectiveServiceTier))
      || (input.providerProfileId === "xai" && input.accounting.effectiveServiceTier !== "default"));
  const card = unknownTier ? null : frozenCard;
  const actualCostMicrousd = input.accounting?.actualCostMicrousd;
  if (actualCostMicrousd !== undefined) {
    return { actualCostMicrousd, estimatedCostMicrousd: 0, missingCostEvidenceCount: 0 };
  }
  if (hasReportedUsage && card) {
    return {
      actualCostMicrousd: 0,
      estimatedCostMicrousd: Math.round(estimateRouteCost(usage, card) * 1_000_000),
      missingCostEvidenceCount: 0,
    };
  }
  return {
    actualCostMicrousd: 0,
    estimatedCostMicrousd: 0,
    missingCostEvidenceCount: input.accounting ? 1 : 0,
  };
}

export async function recordProviderSpendForAttempt(
  db: DrizzleDB,
  input: RecordProviderSpendForAttemptInput,
): Promise<RecordProviderSpendResult> {
  const usage = input.accounting?.usage ?? {};
  const hasReportedUsage = Object.values(usage).some(
    (value) => value !== undefined,
  );
  const frozenCard = input.rateCard === undefined ? modelRateCard(input.catalogId ?? `${input.providerProfileId}:${input.modelName}`, input.accounting?.effectiveServiceTier) : input.rateCard;
  const unknownTier = input.accounting?.effectiveServiceTier
    && ((input.providerProfileId === "anthropic" && input.accounting.effectiveServiceTier !== "standard")
      || (input.providerProfileId === "google" && !["default", "standard", "flex"].includes(input.accounting.effectiveServiceTier))
      || (input.providerProfileId === "xai" && input.accounting.effectiveServiceTier !== "default"));
  const card = unknownTier ? null : frozenCard;
  const actualCostMicrousd = input.accounting?.actualCostMicrousd;
  const estimatedCostMicrousd = actualCostMicrousd === undefined && hasReportedUsage
    ? card ? Math.round(estimateRouteCost(usage, card) * 1_000_000) : undefined
    : undefined;
  const costSource: SpendInsert["costSource"] = actualCostMicrousd !== undefined
    ? input.accounting?.actualCostSource ?? "provider_actual"
    : estimatedCostMicrousd !== undefined
      ? "static_estimate"
      : "unavailable";
  const sourceKey = `provider-attempt:${input.id}`;
  const now = input.now ?? new Date();
  const isIndeterminate = input.attemptStatus === "indeterminate";
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('game_cost_rollups'), hashtext(${input.gameId}))`);
    const existing = (await tx.select({
      id: schema.gameProviderSpendEntries.id,
      safeMetadata: schema.gameProviderSpendEntries.safeMetadata,
    })
      .from(schema.gameProviderSpendEntries)
      .where(eq(schema.gameProviderSpendEntries.sourceKey, sourceKey)))[0];
    const values = {
      gameId: input.gameId,
      ownerEpoch: input.ownerEpoch,
      sourceKey,
      captureSource: "live_trace" as const,
      costSource,
      callStatus: isIndeterminate || input.attemptStatus === "response_captured"
        ? "unknown" as const
        : input.outcomeKind === "usable"
          ? "succeeded" as const
          : "failed" as const,
      callId: input.logicalCallId,
      attemptOrdinal: input.attemptOrdinal,
      providerResponseId: input.providerRequestId ?? undefined,
      actorId: input.actorId ?? undefined,
      actorName: input.actorName,
      actorRole: input.actorRole,
      action: input.action,
      phase: input.phase ?? undefined,
      round: input.round ?? undefined,
      provider: input.providerProfileId,
      providerProfileId: input.providerProfileId,
      catalogId: input.catalogId ?? undefined,
      modelName: input.modelName,
      apiSurface: input.transport,
      promptTokens: usage.promptTokens ?? 0,
      cachedTokens: usage.cachedTokens ?? 0,
      completionTokens: usage.completionTokens ?? 0,
      reasoningTokens: usage.reasoningTokens ?? 0,
      totalTokens: usage.totalTokens ?? ((usage.promptTokens ?? 0) + (usage.completionTokens ?? 0)),
      actualCostMicrousd,
      estimatedCostMicrousd,
      providerNativeUnit: input.accounting?.providerNativeUnit,
      providerNativeAmount: input.accounting?.providerNativeAmount,
      pricingSourceId: estimatedCostMicrousd !== undefined
        ? card?.source
        : undefined,
      rateCardVersion: estimatedCostMicrousd !== undefined ? card?.version : undefined,
      pricedAt: estimatedCostMicrousd !== undefined ? now.toISOString() : undefined,
      latencyMs: input.latencyMs,
      diagnostics: {
        items: [
          ...(costSource === "unavailable" ? ["cost_unavailable"] : []),
          ...(isIndeterminate ? ["indeterminate_provider_attempt"] : []),
        ],
      },
      safeMetadata: { ...safeSpendMetadata({
        outcomeKind: input.outcomeKind,
        attemptStatus: input.attemptStatus ?? "terminal",
        ...(input.indeterminateReason && {
          indeterminateReason: input.indeterminateReason,
        }),
        ...(input.accounting?.effectiveServiceTier && {
          effectiveServiceTier: input.accounting.effectiveServiceTier,
        }),
      }, usage.cacheWriteTokens),
        // Application-owned pricing metadata, never raw provider content. Keep
        // null (unknown) and complete tier rates intact through redaction.
        rateCard: card,
      },
      observedAt: input.completedAt,
      updatedAt: now.toISOString(),
    };
    const existingAttemptStatus = asRecord(existing?.safeMetadata)?.attemptStatus;
    const alreadyTerminal = existingAttemptStatus === "terminal";
    const inserted = alreadyTerminal
      ? []
      : await tx
        .insert(schema.gameProviderSpendEntries)
        .values({
          id: randomUUID(),
          ...values,
        })
        .onConflictDoUpdate({
          target: schema.gameProviderSpendEntries.sourceKey,
          set: values,
        })
        .returning({ id: schema.gameProviderSpendEntries.id });

    // Always rebuild on idempotent replay. This repairs a pre-existing row
    // whose rollup was not completed by an older non-atomic projection.
    await rebuildGameCostRollupsInTransaction(tx, input.gameId, false);
    return { inserted: !existing && inserted.length > 0, sourceKey };
  });
}

async function repriceExistingCallLevelRows(
  tx: CostAccountingTx,
  gameId: string,
): Promise<{ routerActualRows: number; staticEstimateRows: number; aggregateEstimateRows: number }> {
  const rows = await tx
    .select()
    .from(schema.gameProviderSpendEntries)
    .where(and(
      eq(schema.gameProviderSpendEntries.gameId, gameId),
      inArray(schema.gameProviderSpendEntries.captureSource, ["live_trace", "trace_manifest_backfill"]),
      inArray(schema.gameProviderSpendEntries.costSource, ["static_estimate", "unavailable"]),
      sql`COALESCE(${schema.gameProviderSpendEntries.actualCostMicrousd}, 0) = 0`,
      sql`COALESCE(${schema.gameProviderSpendEntries.estimatedCostMicrousd}, 0) = 0`,
    ));

  let routerActualRows = 0;
  let staticEstimateRows = 0;
  let aggregateEstimateRows = 0;
  for (const row of rows) {
    const safeMetadata = asRecord(row.safeMetadata);
    if (safeMetadata && Object.hasOwn(safeMetadata, "rateCard")) continue; // Attempt-time pricing is immutable, including unknown rates.
    const usage = {
      promptTokens: row.promptTokens,
      cachedTokens: row.cachedTokens,
      cacheWriteTokens: integerish(safeMetadata?.cacheWriteTokens) ?? 0,
      completionTokens: row.completionTokens,
      reasoningTokens: row.reasoningTokens,
      totalTokens: row.totalTokens,
    };
    const routerBilling = asRecord(row.routerBilling);
    const actualCostMicrousd = extractRouterActualMicrousd(routerBilling);
    const effectiveServiceTier = effectiveServiceTierFromMetadata(safeMetadata);
    const estimatedCostMicrousd = actualCostMicrousd === undefined && row.modelName
      ? estimateMicrousd(usage, row.modelName, effectiveServiceTier)
      : undefined;
    if (actualCostMicrousd === undefined && (!estimatedCostMicrousd || estimatedCostMicrousd <= 0)) continue;
    const providerNative = extractProviderNative(routerBilling);

    const existingDiagnostics = asRecord(row.diagnostics);
    const existingItems = Array.isArray(existingDiagnostics?.items)
      ? existingDiagnostics.items.map((item) => String(item))
      : [];
    const diagnosticItems = existingItems.filter((item) => item !== "cost_unavailable");
    if (actualCostMicrousd === undefined && usesTotalOnlyPricingFallback(usage)) {
      diagnosticItems.push("aggregate_usage_estimate");
      aggregateEstimateRows += 1;
    }
    diagnosticItems.push("repriced_existing_spend_entry");
    if (actualCostMicrousd !== undefined) {
      routerActualRows += 1;
    } else {
      staticEstimateRows += 1;
    }

    const pricedAt = new Date().toISOString();
    await tx
      .update(schema.gameProviderSpendEntries)
      .set({
        costSource: actualCostMicrousd !== undefined ? "router_actual" : "static_estimate",
        actualCostMicrousd,
        estimatedCostMicrousd: actualCostMicrousd !== undefined ? null : estimatedCostMicrousd,
        providerNativeUnit: row.providerNativeUnit ?? providerNative.unit,
        providerNativeAmount: row.providerNativeAmount ?? providerNative.amount,
        pricingSourceId: actualCostMicrousd === undefined ? pricingSourceIdFor(effectiveServiceTier) : null,
        rateCardVersion: actualCostMicrousd === undefined ? RATE_CARD_VERSION : null,
        pricedAt: actualCostMicrousd === undefined ? pricedAt : null,
        diagnostics: sanitizeForAccounting({
          ...existingDiagnostics,
          items: [...new Set(diagnosticItems)],
        }) as Record<string, unknown>,
        updatedAt: pricedAt,
      })
      .where(eq(schema.gameProviderSpendEntries.id, row.id));
  }

  return { routerActualRows, staticEstimateRows, aggregateEstimateRows };
}

function parseTokenUsageSnapshot(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value);
    return asRecord(parsed) ?? null;
  } catch {
    return null;
  }
}

export async function backfillGameCostAccounting(
  db: DrizzleDB,
  gameId: string,
  options: { actorUserId?: string } = {},
): Promise<BackfillGameCostResult> {
  return await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('game_cost_rollups'), hashtext(${gameId}))`);

    const diagnostics: string[] = [];
    let inserted = 0;
    let skipped = 0;

    const manifests = await tx
      .select()
      .from(schema.gameEvidenceManifests)
      .where(and(
        eq(schema.gameEvidenceManifests.gameId, gameId),
        eq(schema.gameEvidenceManifests.evidenceType, "private_decision_trace"),
      ));

    const representedManifestRows = await tx
      .select({ traceManifestId: schema.gameProviderSpendEntries.traceManifestId })
      .from(schema.gameProviderSpendEntries)
      .where(and(
        eq(schema.gameProviderSpendEntries.gameId, gameId),
        sql`${schema.gameProviderSpendEntries.traceManifestId} IS NOT NULL`,
      ));
    const representedManifestIds = new Set(
      representedManifestRows
        .map((row) => row.traceManifestId)
        .filter((id): id is string => Boolean(id)),
    );
    const journalOwnerRows = await tx
      .select({ ownerEpoch: schema.providerCallAttempts.ownerEpoch })
      .from(schema.providerCallAttempts)
      .where(and(
        eq(schema.providerCallAttempts.gameId, gameId),
        eq(schema.providerCallAttempts.status, "terminal"),
      ));
    const journalOwnerEpochs = new Set(
      journalOwnerRows.map((row) => row.ownerEpoch).filter((value): value is string => Boolean(value)),
    );

    for (const manifest of manifests) {
      // The attempt journal is complete for an owner epoch and is the accounting
      // authority. Successful traces remain evidence, not a second spend source.
      if (journalOwnerEpochs.has(manifest.ownerEpoch)) {
        skipped += 1;
        continue;
      }
      if (representedManifestIds.has(manifest.id)) {
        skipped += 1;
        continue;
      }

      const metadata = asRecord(manifest.metadata);
      const usage = asRecord(metadata?.usage);
      if (!usage) {
        skipped += 1;
        diagnostics.push("trace_manifest:missing_usage");
        continue;
      }
      const model = asRecord(metadata?.model);
      const actor = asRecord(metadata?.actor);
      const effectiveServiceTier = effectiveServiceTierFromMetadata(metadata);
      const usageEnvelope: NonNullable<PrivateDecisionTrace["usage"]> = {
        promptTokens: integerish(usage.promptTokens) ?? 0,
        cachedTokens: integerish(usage.cachedTokens) ?? 0,
        cacheWriteTokens: integerish(usage.cacheWriteTokens) ?? 0,
        completionTokens: integerish(usage.completionTokens) ?? 0,
        reasoningTokens: integerish(usage.reasoningTokens) ?? 0,
        totalTokens: integerish(usage.totalTokens) ?? 0,
        routerBilling: asRecord(usage.routerBilling),
        diagnostics: Array.isArray(usage.diagnostics)
          ? usage.diagnostics.map((item) => String(item))
          : undefined,
      };
      const routerBilling = asRecord(usageEnvelope.routerBilling);
      const actualCostMicrousd = extractRouterActualMicrousd(routerBilling);
      const modelName = safeString(metadata?.modelName) ?? safeString(model?.name);
      const estimatedCostMicrousd = actualCostMicrousd === undefined && modelName
        ? estimateMicrousd(usageEnvelope, modelName, effectiveServiceTier)
        : undefined;
      const providerNative = extractProviderNative(routerBilling);
      const costSource: SpendInsert["costSource"] =
        actualCostMicrousd !== undefined
          ? "router_actual"
          : estimatedCostMicrousd !== undefined
            ? "static_estimate"
            : "unavailable";
      const diagnosticItems = [
        ...(costSource === "unavailable" ? ["cost_unavailable"] : []),
        ...(costSource === "static_estimate" && usesTotalOnlyPricingFallback(usageEnvelope) ? ["aggregate_usage_estimate"] : []),
      ];

      const rows = await tx.insert(schema.gameProviderSpendEntries)
        .values({
          id: randomUUID(),
          gameId,
          ownerEpoch: manifest.ownerEpoch,
          eventSequence: positiveInteger(manifest.eventSequence),
          sourceKey: `manifest:${manifest.id}`,
          captureSource: "trace_manifest_backfill",
          costSource,
          callStatus: "unknown",
          traceManifestId: manifest.id,
          actorId: safeString(actor?.id),
          actorName: safeString(actor?.name),
          actorRole: safeString(actor?.role),
          action: safeString(metadata?.action),
          phase: safeString(metadata?.phase),
          round: integerish(metadata?.round),
          provider: safeString(model?.provider),
          providerProfileId: safeString(model?.providerProfileId),
          catalogId: safeString(model?.catalogId),
          modelName,
          requestedReasoningEffort: safeString(metadata?.requestedReasoningEffort),
          reasoningPolicy: safeString(metadata?.reasoningPolicy),
          promptTokens: usageEnvelope.promptTokens ?? 0,
          cachedTokens: usageEnvelope.cachedTokens ?? 0,
          completionTokens: usageEnvelope.completionTokens ?? 0,
          reasoningTokens: usageEnvelope.reasoningTokens ?? 0,
          totalTokens: usageEnvelope.totalTokens ?? 0,
          actualCostMicrousd,
          estimatedCostMicrousd,
          providerNativeUnit: providerNative.unit,
          providerNativeAmount: providerNative.amount,
          pricingSourceId: estimatedCostMicrousd !== undefined ? pricingSourceIdFor(effectiveServiceTier) : undefined,
          rateCardVersion: estimatedCostMicrousd !== undefined ? RATE_CARD_VERSION : undefined,
          pricedAt: estimatedCostMicrousd !== undefined ? manifest.createdAt : undefined,
          routerBilling: sanitizeForAccounting(routerBilling) as Record<string, unknown> | undefined,
          diagnostics: sanitizeForAccounting({ items: diagnosticItems }) as Record<string, unknown>,
          safeMetadata: safeSpendMetadata({
            ...(effectiveServiceTier && { effectiveServiceTier }),
          }, usageEnvelope.cacheWriteTokens),
          observedAt: safeString(metadata?.createdAt) ?? manifest.createdAt,
        })
        .onConflictDoNothing()
        .returning({ id: schema.gameProviderSpendEntries.id });
      inserted += rows.length;
      if (rows.length === 0) {
        skipped += 1;
      } else {
        representedManifestIds.add(manifest.id);
      }
    }

    const repriced = await repriceExistingCallLevelRows(tx, gameId);
    if (repriced.routerActualRows > 0) diagnostics.push("spend_entries:repriced_router_actual_rows");
    if (repriced.staticEstimateRows > 0) diagnostics.push("spend_entries:repriced_static_estimate_rows");
    if (repriced.aggregateEstimateRows > 0) diagnostics.push("spend_entries:repriced_aggregate_usage_rows");

    const callLevelRows = await tx
      .select({ id: schema.gameProviderSpendEntries.id })
      .from(schema.gameProviderSpendEntries)
      .where(and(
        eq(schema.gameProviderSpendEntries.gameId, gameId),
        sql`${schema.gameProviderSpendEntries.captureSource} <> 'terminal_result_backfill'`,
      ))
      .limit(1);

    const result = (await tx
      .select()
      .from(schema.gameResults)
      .where(eq(schema.gameResults.gameId, gameId)))[0];
    if (result && callLevelRows.length > 0) {
      const removedTerminalRows = await tx
        .delete(schema.gameProviderSpendEntries)
        .where(and(
          eq(schema.gameProviderSpendEntries.gameId, gameId),
          eq(schema.gameProviderSpendEntries.captureSource, "terminal_result_backfill"),
        ))
        .returning({ id: schema.gameProviderSpendEntries.id });
      if (removedTerminalRows.length > 0) {
        diagnostics.push("terminal_result:removed_after_call_level_rows");
      }
      skipped += 1;
      diagnostics.push("terminal_result:skipped_call_level_rows_present");
    } else if (result) {
      const snapshot = parseTokenUsageSnapshot(result.tokenUsage);
      const totalTokens = integerish(snapshot?.totalTokens);
      if (!snapshot || totalTokens === undefined) {
        skipped += 1;
        diagnostics.push("terminal_result:unusable_token_usage");
      } else {
        const promptTokens = integerish(snapshot.promptTokens) ?? 0;
        const cachedTokens = integerish(snapshot.cachedTokens) ?? 0;
        const completionTokens = integerish(snapshot.completionTokens) ?? Math.max(0, totalTokens - promptTokens);
        const reasoningTokens = integerish(snapshot.reasoningTokens) ?? 0;
        const estimatedCostValue = finiteNumber(snapshot.estimatedCost);
        const estimatedCostMicrousd = estimatedCostValue === undefined
          ? undefined
          : Math.max(0, Math.round(estimatedCostValue * 1_000_000));
        const rows = await tx.insert(schema.gameProviderSpendEntries)
          .values({
            id: randomUUID(),
            gameId,
            sourceKey: `terminal-result:${gameId}`,
            captureSource: "terminal_result_backfill",
            costSource: estimatedCostMicrousd !== undefined ? "static_estimate" : "unavailable",
            callStatus: "unknown",
            action: "terminal_result_aggregate",
            promptTokens,
            cachedTokens,
            completionTokens,
            reasoningTokens,
            totalTokens,
            estimatedCostMicrousd,
            pricingSourceId: estimatedCostMicrousd !== undefined ? "legacy.game_results.tokenUsage" : undefined,
            rateCardVersion: estimatedCostMicrousd !== undefined ? "legacy" : undefined,
            pricedAt: result.finishedAt,
            diagnostics: sanitizeForAccounting({
              items: estimatedCostMicrousd === undefined ? ["terminal_result_cost_unavailable"] : ["terminal_result_aggregate"],
            }) as Record<string, unknown>,
            observedAt: result.finishedAt,
          })
          .onConflictDoNothing()
          .returning({ id: schema.gameProviderSpendEntries.id });
        inserted += rows.length;
        if (rows.length === 0) skipped += 1;
      }
    }

    const safeDiagnostics = [...new Set(diagnostics)];
    await rebuildGameCostRollupsInTransaction(tx, gameId, false);
    await tx.insert(schema.gameCostAccountingAuditEvents).values({
      id: randomUUID(),
      gameId,
      actorUserId: options.actorUserId,
      action: "backfill_game",
      outcome: "succeeded",
      safeMetadata: sanitizeForAccounting({ inserted, skipped, diagnostics: safeDiagnostics }) as Record<string, unknown>,
    });
    return { gameId, inserted, skipped, rebuilt: true, diagnostics: safeDiagnostics };
  });
}

export async function getGameCostSummaryMap(
  db: DrizzleDB,
  gameIds: string[],
): Promise<Map<string, AdminGameCostSummary>> {
  if (gameIds.length === 0) return new Map();
  const rows = await db
    .select()
    .from(schema.gameCostRollups)
    .where(and(
      eq(schema.gameCostRollups.rollupScope, "game"),
      inArray(schema.gameCostRollups.gameId, gameIds),
    ));
  const map = new Map<string, AdminGameCostSummary>();
  for (const row of rows) {
    const totalCostMicrousd = row.actualCostMicrousd + row.estimatedCostMicrousd;
    map.set(row.gameId, {
      callCount: row.callCount,
      failedCallCount: row.failedCallCount,
      unpricedCallCount: row.unpricedCallCount,
      promptTokens: row.promptTokens,
      cachedTokens: row.cachedTokens,
      completionTokens: row.completionTokens,
      reasoningTokens: row.reasoningTokens,
      totalTokens: row.totalTokens,
      actualCostMicrousd: row.actualCostMicrousd,
      estimatedCostMicrousd: row.estimatedCostMicrousd,
      totalCostMicrousd,
      totalCostUsd: microusdToUsd(totalCostMicrousd),
      costSource: ledgerCostSourceFor(row),
      costCurrency: "USD",
      costSourceCounts: recordOfNumbers(row.costSourceCounts),
      captureSourceCounts: recordOfNumbers(row.captureSourceCounts),
      providerNativeTotals: recordOfNumbers(row.providerNativeTotals),
      lastEntryAt: row.lastEntryAt ?? undefined,
      state: costStateFor(row),
    });
  }
  const missingIds = gameIds.filter((id) => {
    const existing = map.get(id);
    return !existing || existing.state === "no_calls";
  });
  if (missingIds.length > 0) {
    const legacyResults = await db
      .select({
        gameId: schema.gameResults.gameId,
        tokenUsage: schema.gameResults.tokenUsage,
        finishedAt: schema.gameResults.finishedAt,
      })
      .from(schema.gameResults)
      .where(inArray(schema.gameResults.gameId, missingIds));
    for (const legacyResult of legacyResults) {
      const parsedLegacy = parseLegacyTokenUsageSummary(
        legacyResult.tokenUsage,
        legacyResult.finishedAt,
      );
      if (!parsedLegacy) continue;
      const base = map.get(legacyResult.gameId) ?? emptySummary();
      map.set(legacyResult.gameId, {
        ...base,
        totalCostMicrousd: parsedLegacy.estimatedCostMicrousd,
        totalCostUsd: parsedLegacy.estimatedCostUsd,
        costSource: "legacy_token_usage",
      });
    }
  }
  return map;
}

export async function getGameCostDetail(
  db: DrizzleDB,
  idOrSlug: string,
): Promise<{ ok: true; detail: AdminGameCostDetail } | { ok: false; statusCode: 404; error: string }> {
  const game = (await db
    .select({ id: schema.games.id })
    .from(schema.games)
    .where(and(ordinaryGameFilter(), or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))))[0];
  if (!game) return { ok: false, statusCode: 404, error: "Game not found" };

  const entries = await db
    .select()
    .from(schema.gameProviderSpendEntries)
    .where(eq(schema.gameProviderSpendEntries.gameId, game.id));
  const gameSummary = summaryFromEntries(entries);
  let legacyTokenUsage: LegacyTokenUsageCostSummary | undefined;
  if (gameSummary.state === "no_calls") {
    const [legacyResult] = await db
      .select({
        tokenUsage: schema.gameResults.tokenUsage,
        finishedAt: schema.gameResults.finishedAt,
      })
      .from(schema.gameResults)
      .where(eq(schema.gameResults.gameId, game.id))
      .limit(1);
    const parsedLegacy = parseLegacyTokenUsageSummary(
      legacyResult?.tokenUsage,
      legacyResult?.finishedAt,
    );
    if (parsedLegacy) {
      legacyTokenUsage = parsedLegacy;
      gameSummary.totalCostMicrousd = parsedLegacy.estimatedCostMicrousd;
      gameSummary.totalCostUsd = parsedLegacy.estimatedCostUsd;
      gameSummary.costSource = "legacy_token_usage";
    }
  }
  const ownerEpochBreakdowns = [...new Set(entries.map((entry) => entry.ownerEpoch).filter((value): value is string => Boolean(value)))]
    .map((ownerEpoch) => {
      const { breakdowns: _breakdowns, ...summary } =
        summaryFromEntries(entries.filter((entry) => entry.ownerEpoch === ownerEpoch));
      return { ownerEpoch, summary };
    });
  const expensiveCalls = [...entries]
    .sort((a, b) => ((b.actualCostMicrousd ?? b.estimatedCostMicrousd ?? 0) - (a.actualCostMicrousd ?? a.estimatedCostMicrousd ?? 0)))
    .slice(0, 10)
    .map((entry) => ({
      actorName: entry.actorName,
      actorRole: entry.actorRole,
      action: entry.action,
      phase: entry.phase,
      round: entry.round,
      provider: entry.provider,
      modelName: entry.modelName,
      costSource: entry.costSource,
      actualCostMicrousd: entry.actualCostMicrousd,
      estimatedCostMicrousd: entry.estimatedCostMicrousd,
      totalTokens: entry.totalTokens,
      callStatus: entry.callStatus,
    }));
  const retryEntries = entries.filter((entry) => entry.retryParentSourceKey);
  const failedEntries = entries.filter((entry) => entry.callStatus === "failed");
  const reconciliations = await db
    .select()
    .from(schema.gameCostReconciliations)
    .where(eq(schema.gameCostReconciliations.gameId, game.id));

  return {
    ok: true,
    detail: {
      ...gameSummary,
      gameId: game.id,
      ...(legacyTokenUsage ? { legacyTokenUsage } : {}),
      ownerEpochBreakdowns,
      breakdowns: gameSummary.breakdowns,
      expensiveCalls,
      retryFailureSpend: {
        failedCallCount: failedEntries.length,
        retryCallCount: retryEntries.length,
        actualCostMicrousd: [...failedEntries, ...retryEntries].reduce((sum, entry) => sum + (entry.actualCostMicrousd ?? 0), 0),
        estimatedCostMicrousd: [...failedEntries, ...retryEntries].reduce((sum, entry) => sum + (entry.estimatedCostMicrousd ?? 0), 0),
      },
      backfill: {
        traceBackfilledEntries: entries.filter((entry) => entry.captureSource === "trace_manifest_backfill").length,
        terminalBackfilledEntries: entries.filter((entry) => entry.captureSource === "terminal_result_backfill").length,
        hasTerminalAggregate: entries.some((entry) => entry.captureSource === "terminal_result_backfill"),
      },
      pricing: {
        rateCardVersions: [...new Set(entries.map((entry) => entry.rateCardVersion).filter((value): value is string => Boolean(value)))],
        pricingSourceIds: [...new Set(entries.map((entry) => entry.pricingSourceId).filter((value): value is string => Boolean(value)))],
        pricedAt: [...new Set(entries.map((entry) => entry.pricedAt).filter((value): value is string => Boolean(value)))],
      },
      reconciliation: reconciliations.map((row) => ({
        id: row.id,
        provider: row.provider,
        status: row.status,
        reconciliationSource: row.reconciliationSource,
        internalActualCostMicrousd: row.internalActualCostMicrousd,
        internalEstimatedCostMicrousd: row.internalEstimatedCostMicrousd,
        providerActualCostMicrousd: row.providerActualCostMicrousd,
        deltaMicrousd: row.deltaMicrousd,
        costCurrency: row.costCurrency,
        reconciledAt: row.reconciledAt,
      })),
    },
  };
}
