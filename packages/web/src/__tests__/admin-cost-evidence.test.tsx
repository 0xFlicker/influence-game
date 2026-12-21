import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AdminGameCostDetail, AdminGameCostSummary } from "../lib/api";
import { AdminCostPill, adminCostMetricSummary } from "../app/admin/admin-cost-view";
import { CostEvidence } from "../app/admin/cost-evidence";
import { werewolfCostSummary, werewolfHouseCutsSummary, werewolfTrailerSummary } from "../app/admin/werewolf/workspace";

const empty: AdminGameCostDetail = {
  gameId: "g", callCount: 0, failedCallCount: 0, unpricedCallCount: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0, actualCostMicrousd: 0, estimatedCostMicrousd: 0, costCurrency: "USD", costSourceCounts: {}, captureSourceCounts: {}, providerNativeTotals: {}, state: "no_calls", ownerEpochBreakdowns: [], breakdowns: {}, expensiveCalls: [], retryFailureSpend: { failedCallCount: 0, retryCallCount: 0, actualCostMicrousd: 0, estimatedCostMicrousd: 0 }, backfill: { traceBackfilledEntries: 0, terminalBackfilledEntries: 0, hasTerminalAggregate: false }, pricing: { rateCardVersions: [], pricingSourceIds: [], pricedAt: [] }, reconciliation: [],
};
const summaryBase: AdminGameCostSummary = {
  callCount: 0, failedCallCount: 0, unpricedCallCount: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0, actualCostMicrousd: 0, estimatedCostMicrousd: 0, costCurrency: "USD", costSourceCounts: {}, captureSourceCounts: {}, providerNativeTotals: {}, state: "no_calls",
};
function html(change: Partial<AdminGameCostDetail>) { return renderToStaticMarkup(<CostEvidence detail={{ ...empty, ...change }} />); }
function pillHtml(change: Partial<AdminGameCostSummary>) { return renderToStaticMarkup(<AdminCostPill summary={{ ...summaryBase, ...change }} />); }

test("no calls, absent pricing and a recorded free call stay distinct", () => {
  expect(html({})).toContain("No provider calls recorded");
  expect(html({})).not.toContain("100%");
  expect(html({ callCount: 1, unpricedCallCount: 1, costSourceCounts: { unavailable: 1 } })).toContain("Not reported");
  expect(html({ callCount: 1, unpricedCallCount: 1, costSourceCounts: { unavailable: 1 } })).toContain("Not priced");
  const free = html({ callCount: 1, costSourceCounts: { provider_actual: 1 } });
  expect(free).toContain("$0.0000"); expect(free).not.toContain("Not reported"); expect(free).toContain("Not estimated");
});

test("estimated and mixed totals show combined actual + estimated spend without double-counting retries", () => {
  const estimated = html({ callCount: 1, estimatedCostMicrousd: 500, costSourceCounts: { static_estimate: 1 } });
  expect(estimated).toContain("Not reported"); expect(estimated).toContain("~$0.0005");
  const mixed = html({
    callCount: 3, actualCostMicrousd: 1200, estimatedCostMicrousd: 300, unpricedCallCount: 1,
    costSourceCounts: { provider_actual: 1, catalog_estimate: 1, unavailable: 1 },
    retryFailureSpend: { failedCallCount: 1, retryCallCount: 1, actualCostMicrousd: 1200, estimatedCostMicrousd: 300 },
    breakdowns: {
      model: {
        "mixed-model": { callCount: 2, actualCostMicrousd: 1200, estimatedCostMicrousd: 300, totalTokens: 1000 },
      },
    },
  });
  expect(mixed).toContain("~$0.0015"); expect(mixed).toContain("$0.0012"); expect(mixed).toContain("$0.0003");
  expect(mixed).toContain("Already included in spending"); expect(mixed).toContain("Spending is incomplete"); expect(mixed).toContain("not a complete call ledger");
});

test("AdminCostPill combines actual and estimated spend instead of dropping estimated spend", () => {
  const mixed = pillHtml({ callCount: 269, actualCostMicrousd: 15_600, estimatedCostMicrousd: 91_300, state: "actual" });
  expect(mixed).toContain("~$0.11");
  expect(mixed).toContain("269 calls");
  expect(mixed).not.toContain("$0.0156<");

  const pureActual = pillHtml({ callCount: 1, actualCostMicrousd: 15_600, estimatedCostMicrousd: 0, state: "actual" });
  expect(pureActual).toContain("$0.0156");
  expect(pureActual).not.toContain("~$0.0156");

  const pureEstimated = pillHtml({ callCount: 10, actualCostMicrousd: 0, estimatedCostMicrousd: 43_200, state: "estimated" });
  expect(pureEstimated).toContain("~$0.0432");

  const free = pillHtml({ callCount: 2, unpricedCallCount: 0, actualCostMicrousd: 0, estimatedCostMicrousd: 0, costSourceCounts: { provider_actual: 2 }, state: "unavailable" });
  expect(free).toContain("$0.00");
  expect(free).toContain("zero billed or estimated cost");

  const mixedFreeAndUnpriced = pillHtml({ callCount: 2, unpricedCallCount: 1, actualCostMicrousd: 0, estimatedCostMicrousd: 0, costSourceCounts: { provider_actual: 1, unavailable: 1 }, state: "unavailable" });
  expect(mixedFreeAndUnpriced).toContain("$0.00");
  expect(mixedFreeAndUnpriced).toContain("lack pricing");

  const unpriced = pillHtml({ callCount: 2, unpricedCallCount: 2, actualCostMicrousd: 0, estimatedCostMicrousd: 0, costSourceCounts: { unavailable: 2 }, state: "unavailable" });
  expect(unpriced).toContain("Cost unavailable");

  expect(adminCostMetricSummary({ ...empty, callCount: 2, unpricedCallCount: 2, costSourceCounts: { unavailable: 2 } }))
    .toEqual({ totalValue: "Unavailable", totalSub: "2 unpriced calls", actualValue: "Not reported", actualSub: "none reported", estimatedValue: "$0.00", estimatedSub: "no rate card" });
  expect(adminCostMetricSummary({ ...empty, callCount: 1, unpricedCallCount: 0, costSourceCounts: { provider_actual: 1 } }))
    .toEqual({ totalValue: "$0.00", totalSub: "actual/reconciled", actualValue: "$0.00", actualSub: "actual/reconciled", estimatedValue: "$0.00", estimatedSub: "no rate card" });
  expect(adminCostMetricSummary({ ...empty, callCount: 2, unpricedCallCount: 1, costSourceCounts: { provider_actual: 1, unavailable: 1 } }))
    .toEqual({ totalValue: "$0.00", totalSub: "actual/reconciled · 1 unpriced", actualValue: "$0.00", actualSub: "actual/reconciled", estimatedValue: "$0.00", estimatedSub: "no rate card" });
  expect(adminCostMetricSummary({ ...empty, callCount: 0, costSource: "legacy_token_usage", totalCostMicrousd: 12_500 }))
    .toEqual({ totalValue: "~$0.0125", totalSub: "legacy estimate", actualValue: "Not reported", actualSub: "none reported", estimatedValue: "$0.0125", estimatedSub: "legacy token usage" });
  expect(adminCostMetricSummary({ ...empty, callCount: 0, costSource: "legacy_token_usage", totalCostMicrousd: 0 }))
    .toEqual({ totalValue: "~$0.00", totalSub: "legacy estimate", actualValue: "Not reported", actualSub: "none reported", estimatedValue: "$0.00", estimatedSub: "legacy token usage" });

  const legacyPill = pillHtml({ callCount: 0, costSource: "legacy_token_usage", totalCostMicrousd: 12_500 });
  expect(legacyPill).toContain("~$0.0125");
  expect(legacyPill).toContain("Legacy estimated cost");
});

test("Werewolf list cost, house cuts, and trailer summaries combine actual + estimated and report status", () => {
  const combined = werewolfCostSummary(
    { ...summaryBase, callCount: 269, actualCostMicrousd: 15_600, estimatedCostMicrousd: 91_300, state: "actual" },
    { knownCostMicrousd: 40_000, attemptCount: 2, unpricedAttempts: 0 },
  );
  expect(combined.label).toBe("Total cost");
  expect(combined.value).toBe("~$0.1469");
  expect(combined.calls).toBe("269 calls · 2 visual");
  expect(combined.detail).toContain("$0.0156 actual + ~$0.0913 est");
  expect(combined.detail).toContain("$0.0400 visuals");

  const mixedVisuals = werewolfCostSummary(null, { knownCostMicrousd: 40_000, attemptCount: 2, unpricedAttempts: 1 });
  expect(mixedVisuals).toMatchObject({ label: "Known visual cost", value: "$0.0400", tone: "active" });
  expect(mixedVisuals.detail).toContain("1 unpriced");

  const partialGameplay = werewolfCostSummary(
    { ...summaryBase, callCount: 3, unpricedCallCount: 1, estimatedCostMicrousd: 500, costSourceCounts: { static_estimate: 2, unavailable: 1 } },
    null,
  );
  expect(partialGameplay).toMatchObject({ label: "Known cost", value: "~$0.0005", tone: "active" });
  expect(partialGameplay.detail).toContain("1 unpriced");

  const freeVisualUnpricedGameplay = werewolfCostSummary(
    { ...summaryBase, callCount: 2, unpricedCallCount: 2, costSourceCounts: { unavailable: 2 } },
    { knownCostMicrousd: 0, attemptCount: 1, unpricedAttempts: 0 },
  );
  expect(freeVisualUnpricedGameplay).toMatchObject({ label: "Known cost", value: "$0.0000", tone: "active" });
  expect(freeVisualUnpricedGameplay.detail).toContain("2 unpriced");

  expect(werewolfHouseCutsSummary({ ready: 2, failed: 0, pending: 0, missing: 0, total: 2, audiences: { mystery: "ready", omniscient: "ready" } }))
    .toEqual({ label: "Cuts ready", detail: "2/2", tone: "ready" });
  expect(werewolfHouseCutsSummary({ ready: 1, failed: 1, pending: 0, missing: 0, total: 2, audiences: { mystery: "ready", omniscient: "failed" } }))
    .toEqual({ label: "Cuts failed", detail: "1/2 ready · 1 failed", tone: "failed" });
  expect(werewolfHouseCutsSummary({ ready: 1, failed: 0, pending: 1, missing: 0, total: 2, audiences: { mystery: "ready", omniscient: "running" } }))
    .toEqual({ label: "Cuts running", detail: "1/2 ready · 1 active", tone: "active" });
  expect(werewolfHouseCutsSummary({ ready: 0, failed: 0, pending: 0, missing: 2, total: 2, audiences: { mystery: "missing", omniscient: "missing" } }))
    .toEqual({ label: "Cuts missing", detail: "0/2 ready", tone: "muted" });

  expect(werewolfTrailerSummary({ status: "ready", hasReady: true, renderVersion: 2, currentReadyRenderVersion: 2, failureCategory: null }))
    .toEqual({ label: "Trailer ready", detail: "v2", tone: "ready" });
  expect(werewolfTrailerSummary({ status: "failed", hasReady: true, renderVersion: 2, currentReadyRenderVersion: 1, failureCategory: "render" }))
    .toEqual({ label: "Trailer failed", detail: "v1 live · retry failed", tone: "failed" });
  expect(werewolfTrailerSummary({ status: "waiting_music", hasReady: false, renderVersion: 1, currentReadyRenderVersion: null, failureCategory: null }))
    .toEqual({ label: "Trailer waiting music", detail: "Waiting", tone: "active" });
  expect(werewolfTrailerSummary({ status: "not_requested", hasReady: false, renderVersion: null, currentReadyRenderVersion: null, failureCategory: null }))
    .toEqual({ label: "Trailer not requested", detail: "Backfill available", tone: "muted" });
});
