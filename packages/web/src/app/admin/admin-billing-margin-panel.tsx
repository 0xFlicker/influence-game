"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  getAdminBillingMargin,
  reclaimExpiredSuspendedCredits,
  releaseAdminGameCredits,
  syncAdminBillingCatalog,
  type AdminBillingMarginTelemetry,
  type AdminBillingWindow,
} from "@/lib/billing-api";

const WINDOW_OPTIONS: ReadonlyArray<{ id: AdminBillingWindow; label: string }> = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "all", label: "All time" },
];

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatMillicredits(millicredits: number | undefined, fallbackCredits: number): string {
  if (typeof millicredits !== "number" || !Number.isFinite(millicredits)) {
    return `${fallbackCredits.toLocaleString()} cr`;
  }
  const credits = millicredits / 1_000;
  if (Number.isInteger(credits)) {
    return `${credits.toLocaleString()} cr`;
  }
  return `${credits.toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 3 })} cr`;
}

function reasonLabel(reason: string): string {
  if (reason === "custom_game_host") return "Custom Games";
  if (reason === "frontier_seat") return "Frontier Seats";
  if (reason === "owner_learning_review") return "Learning Reviews";
  return reason;
}

function productionOpLabel(kind: string): string {
  switch (kind) {
    case "visual_scene":
      return "Visual Scenes";
    case "audio_track":
      return "Voice Audio Tracks";
    case "audio_clip_retake":
      return "Audio Retakes";
    case "render_export":
      return "Video Exports";
    case "render_trailer":
      return "Trailers";
    case "house_cut":
      return "House Cuts";
    case "episode_name":
      return "Episode Titles";
    case "studio_copilot":
      return "Studio Copilot";
    default:
      return kind;
  }
}

export function AdminBillingMarginPanel() {
  const [windowKey, setWindowKey] = useState<AdminBillingWindow>("30d");
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [data, setData] = useState<AdminBillingMarginTelemetry | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (targetWindow: AdminBillingWindow, signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const next = await getAdminBillingMargin(targetWindow, signal);
      if (
        !signal?.aborted &&
        next &&
        typeof next === "object" &&
        Array.isArray(next.suspendedHolds) &&
        next.subscriptions &&
        next.credits &&
        next.paidGamesMargin
      ) {
        setData(next);
      }
    } catch (cause) {
      if (!signal?.aborted) {
        setData((prev) => (prev?.window === targetWindow ? prev : null));
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not load billing margin telemetry.",
        );
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(windowKey, controller.signal);
    return () => controller.abort();
  }, [load, windowKey, refreshSeq]);

  async function handleRelease(gameId: string) {
    if (busyAction) return;
    setBusyAction(gameId);
    setNotice(null);
    setError(null);
    try {
      const res = await releaseAdminGameCredits(gameId);
      setNotice(
        `Released ${res.totalRefundedCredits.toLocaleString()} credits (${res.refundedCount} reservation${res.refundedCount === 1 ? "" : "s"}) and cancelled game.`,
      );
      setRefreshSeq((n) => n + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not release credits.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSweepExpired() {
    if (busyAction) return;
    setBusyAction("sweep");
    setNotice(null);
    setError(null);
    try {
      const res = await reclaimExpiredSuspendedCredits();
      setNotice(
        res.reclaimedGames.length > 0
          ? `Reclaimed ${res.reclaimedGames.length} expired game(s) (${res.totalRefundedCredits.toLocaleString()} cr refunded). ${res.skippedWithinGraceCount} still inside 24h recovery window.`
          : `No games past the 24h recovery window (${res.skippedWithinGraceCount} held within grace window).`,
      );
      setRefreshSeq((n) => n + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sweep expired holds.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSyncCatalog() {
    if (busyAction) return;
    setBusyAction("sync-catalog");
    setNotice(null);
    setError(null);
    try {
      const res = await syncAdminBillingCatalog();
      setNotice(
        `Synced ${res.syncedCount} active Stripe ${res.stripeMode} catalog item${res.syncedCount === 1 ? "" : "s"} (deactivated ${res.deactivatedCount}${res.skippedProducts.length > 0 ? `, skipped ${res.skippedProducts.length}` : ""}).`,
      );
      setRefreshSeq((n) => n + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sync Stripe catalog.");
    } finally {
      setBusyAction(null);
    }
  }

  const visibleData = data?.window === windowKey ? data : null;
  const holdsCount = visibleData?.suspendedHolds?.length ?? 0;
  const prod = visibleData?.production;
  const totalUserCreditsBurnedMc =
    (visibleData?.credits.settledNetCredits ?? 0) * 1_000 +
    (prod?.userPaidNetMillicredits ?? (prod?.userPaidNetCredits ?? 0) * 1_000);
  const totalUserCreditsBurned = Math.round(totalUserCreditsBurnedMc / 1_000);
  const totalActiveHeldCredits =
    (visibleData?.credits.reservedCredits ?? 0) + (prod?.activeHeldCredits ?? 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight text-white">
              Billing &amp; Credit Margin
            </h1>
            {visibleData && (
              <span
                className={`rounded-full border px-2.5 py-0.5 text-[11px] font-mono uppercase ${
                  visibleData.stripeMode === "live"
                    ? "border-emerald-400/40 bg-emerald-500/15 text-emerald-200"
                    : "border-amber-400/40 bg-amber-500/15 text-amber-200"
                }`}
              >
                Stripe {visibleData.stripeMode}
              </span>
            )}
            {holdsCount > 0 && (
              <span className="rounded-full border border-amber-400/40 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-amber-200">
                {holdsCount} suspended hold{holdsCount === 1 ? "" : "s"}
              </span>
            )}
          </div>
          <p className="text-sm text-white/55 mt-1">
            Subscriptions, credit burn across gameplay and post-game visuals/audio, provider COGS, and 24-hour recovery holds.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Billing telemetry window"
            className="inline-flex rounded-lg border border-white/15 bg-white/[0.03] p-0.5"
          >
            {WINDOW_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={windowKey === opt.id}
                onClick={() => setWindowKey(opt.id)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  windowKey === opt.id
                    ? "bg-white/15 text-white"
                    : "text-white/55 hover:text-white"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleSyncCatalog()}
            className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-white/85 hover:bg-white/10 disabled:opacity-50"
          >
            {busyAction === "sync-catalog" ? "Syncing…" : "Sync Stripe Catalog"}
          </button>

          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleSweepExpired()}
            className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-white/85 hover:bg-white/10 disabled:opacity-50"
          >
            {busyAction === "sweep" ? "Sweeping…" : "Sweep >24h Holds"}
          </button>
        </div>
      </div>

      {notice && (
        <p role="status" className="rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-3.5 py-2 text-xs text-emerald-200">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 px-3.5 py-2 text-xs text-red-200">
          {error}
        </p>
      )}

      {loading && !visibleData ? (
        <p className="text-sm text-white/45">Loading billing &amp; margin telemetry…</p>
      ) : visibleData ? (
        <>
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
              <div className="text-[11px] uppercase tracking-wider text-white/45">Active Pass Subs</div>
              <div className="mt-1.5 font-mono text-xl font-semibold text-white tabular-nums">
                {visibleData.subscriptions.activeCount}
              </div>
              <div className="text-xs font-mono text-white/45 mt-0.5">
                Est. MRR {formatCents(visibleData.subscriptions.estimatedMrrCents)}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
              <div className="text-[11px] uppercase tracking-wider text-white/45">Fulfilled Revenue</div>
              <div className="mt-1.5 font-mono text-xl font-semibold text-white tabular-nums">
                {formatCents(visibleData.checkouts.grossRevenueCents)}
              </div>
              <div className="text-xs font-mono text-white/45 mt-0.5">
                {visibleData.checkouts.fulfilledCount} checkout{visibleData.checkouts.fulfilledCount === 1 ? "" : "s"}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
              <div className="text-[11px] uppercase tracking-wider text-white/45">User Credits Burned</div>
              <div className="mt-1.5 font-mono text-xl font-semibold text-white tabular-nums">
                {formatMillicredits(totalUserCreditsBurnedMc, totalUserCreditsBurned)}
              </div>
              <div className="text-xs font-mono text-white/45 mt-0.5">
                {formatUsd((totalUserCreditsBurnedMc / 1_000) * 0.01)} retail · {totalActiveHeldCredits.toLocaleString()} live held
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
              <div className="text-[11px] uppercase tracking-wider text-white/45">Gameplay Margin</div>
              {(() => {
                const incomplete = (visibleData.paidGamesMargin.incompleteCostGameCount ?? 0) > 0;
                const indeterminate = visibleData.paidGamesMargin.indeterminateCallCount ?? 0;
                const marginPct = visibleData.paidGamesMargin.grossMarginPct;
                const valueColor = incomplete
                  ? "text-amber-300"
                  : marginPct === null
                    ? "text-white/60"
                    : marginPct < 0
                      ? "text-red-300"
                      : "text-emerald-300";
                return (
                  <>
                    <div className={`mt-1.5 font-mono text-xl font-semibold ${valueColor} tabular-nums`}>
                      {incomplete
                        ? "Incomplete"
                        : marginPct !== null
                          ? `${indeterminate > 0 ? "~" : ""}${marginPct.toFixed(1)}%`
                          : "—"}
                    </div>
                    <div className="text-xs font-mono text-white/45 mt-0.5">
                      {incomplete
                        ? `${formatUsd(visibleData.paidGamesMargin.providerCostUsd)} known · ${visibleData.paidGamesMargin.incompleteCostGameCount} missing cost`
                        : `${formatUsd(visibleData.paidGamesMargin.providerCostUsd)} COGS · ${visibleData.paidGamesMargin.paidGameCount} game${visibleData.paidGamesMargin.paidGameCount === 1 ? "" : "s"}${indeterminate > 0 ? ` · ${indeterminate} indeterminate` : ""}`}
                    </div>
                  </>
                );
              })()}
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
              <div className="text-[11px] uppercase tracking-wider text-white/45">Post-Game Media Burn</div>
              <div className="mt-1.5 font-mono text-xl font-semibold text-white tabular-nums">
                {formatMillicredits(prod?.userPaidNetMillicredits, prod?.userPaidNetCredits ?? 0)}
              </div>
              <div className="text-xs font-mono text-white/45 mt-0.5">
                {(prod?.userPaidUnpricedCount ?? 0) > 0
                  ? `Incomplete COGS (${prod?.userPaidUnpricedCount} unpriced)`
                  : prod?.userPaidGrossMarginPct !== null && prod?.userPaidGrossMarginPct !== undefined
                    ? `${prod.userPaidGrossMarginPct}% margin · ${formatUsd(prod.userPaidProviderCostUsd)} COGS`
                    : `${formatUsd(prod?.userPaidProviderCostUsd ?? 0)} COGS`}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
              <div className="text-[11px] uppercase tracking-wider text-white/45">Admin Studio Spend</div>
              <div className="mt-1.5 font-mono text-xl font-semibold text-white/80 tabular-nums">
                {formatMillicredits(prod?.adminMeteredMillicredits, prod?.adminMeteredCredits ?? 0)}
              </div>
              <div className="text-xs font-mono text-white/45 mt-0.5">
                {(prod?.adminMeteredUnpricedCount ?? 0) > 0
                  ? `${formatUsd(prod?.adminMeteredProviderCostUsd ?? 0)} + ${prod?.adminMeteredUnpricedCount} unpriced`
                  : `${formatUsd(prod?.adminMeteredProviderCostUsd ?? 0)} COGS (operator)`}
              </div>
            </div>
          </div>

          {visibleData.suspendedHolds.length > 0 && (
            <section className="rounded-xl border border-amber-400/25 bg-amber-500/[0.04] p-4 space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-amber-200/85">
                Suspended Games Holding Credits ({visibleData.recoveryGraceHours}h Recovery Window)
              </h2>
              <div className="divide-y divide-white/10">
                {visibleData.suspendedHolds.map((hold) => (
                  <div
                    key={hold.gameId}
                    className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs"
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2">
                        <Link
                          href={`/games/${encodeURIComponent(hold.slug)}`}
                          className="font-mono font-semibold text-white hover:underline"
                        >
                          {hold.slug}
                        </Link>
                        <span className="uppercase text-[10px] text-white/45">
                          {hold.gameKind}
                        </span>
                        <span className="font-mono text-amber-200">
                          {hold.lockedCredits.toLocaleString()} cr locked
                        </span>
                      </div>
                      <p className="text-[11px] text-white/55">
                        Suspended {hold.hoursSuspended}h ago ·{" "}
                        {hold.eligibleForAutoRefund
                          ? "Past 24h window — eligible for auto-refund"
                          : `${hold.hoursRemainingInGraceWindow}h left in operator recovery window`}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busyAction !== null}
                      onClick={() => void handleRelease(hold.gameId)}
                      className="rounded-lg border border-red-400/40 bg-red-500/15 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-50"
                    >
                      {busyAction === hold.gameId
                        ? "Refunding…"
                        : "Cancel & Refund 100%"}
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <section className="rounded-xl border border-white/10 bg-white/[0.02] p-5 space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-white/55">
                Gameplay &amp; Review Credits
              </h2>
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="text-[11px] text-white/45 border-b border-white/10">
                    <tr>
                      <th className="py-1.5 pr-3">Category</th>
                      <th className="py-1.5 pr-3 text-right">Settled Net</th>
                      <th className="py-1.5 pr-3 text-right">Rebates</th>
                      <th className="py-1.5 pr-3 text-right">Refunded</th>
                      <th className="py-1.5 text-right">Held</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5 font-mono text-white/85 tabular-nums">
                    {visibleData.credits.byReason.map((row) => (
                      <tr key={row.reason}>
                        <td className="py-2 pr-3 font-sans">{reasonLabel(row.reason)}</td>
                        <td className="py-2 pr-3 text-right">
                          {row.settledNetCredits.toLocaleString()} cr
                        </td>
                        <td className="py-2 pr-3 text-right text-white/55">
                          {row.earlyExitRebatedCredits.toLocaleString()}
                        </td>
                        <td className="py-2 pr-3 text-right text-white/55">
                          {row.refundedCredits.toLocaleString()}
                        </td>
                        <td className="py-2 text-right text-amber-200">
                          {row.reservedCredits.toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="rounded-xl border border-white/10 bg-white/[0.02] p-5 space-y-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-white/55">
                Post-Game Visuals, Audio &amp; Studio Burn
              </h2>
              {!prod || prod.byOperationKind.length === 0 ? (
                <p className="text-xs text-white/45">No production credit entries in this window.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="text-[11px] text-white/45 border-b border-white/10">
                      <tr>
                        <th className="py-1.5 pr-3">Operation</th>
                        <th className="py-1.5 pr-3 text-right">User Paid</th>
                        <th className="py-1.5 pr-3 text-right">User COGS</th>
                        <th className="py-1.5 pr-3 text-right">Admin Metered</th>
                        <th className="py-1.5 text-right">Admin COGS</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5 font-mono text-white/85 tabular-nums">
                      {prod.byOperationKind.map((row) => (
                        <tr key={row.operationKind}>
                          <td className="py-2 pr-3 font-sans">
                            {productionOpLabel(row.operationKind)}
                          </td>
                          <td className="py-2 pr-3 text-right">
                            {formatMillicredits(row.userPaidNetMillicredits, row.userPaidNetCredits)}
                          </td>
                          <td className="py-2 pr-3 text-right text-white/55">
                            {formatUsd(row.userPaidProviderCostUsd)}
                            {(row.userPaidUnpricedCount ?? 0) > 0 ? ` (+${row.userPaidUnpricedCount} unpriced)` : ""}
                          </td>
                          <td className="py-2 pr-3 text-right text-white/65">
                            {formatMillicredits(row.adminMeteredMillicredits, row.adminMeteredCredits)}
                          </td>
                          <td className="py-2 text-right text-white/55">
                            {formatUsd(row.adminMeteredProviderCostUsd)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          <section className="rounded-xl border border-white/10 bg-white/[0.02] p-5 space-y-3">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-white/55">
              Frontier Seat Burn by Model
            </h2>
            {visibleData.frontierModels.length === 0 ? (
              <p className="text-xs text-white/45">No Frontier seats settled in this window.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="text-[11px] text-white/45 border-b border-white/10">
                    <tr>
                      <th className="py-1.5 pr-3">Model</th>
                      <th className="py-1.5 pr-3 text-right">Settled</th>
                      <th className="py-1.5 pr-3 text-right">Early Exit</th>
                      <th className="py-1.5 pr-3 text-right">Refunded</th>
                      <th className="py-1.5 text-right">Net Credits</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5 font-mono text-white/85 tabular-nums">
                    {visibleData.frontierModels.slice(0, 12).map((row) => (
                      <tr key={row.catalogId}>
                        <td className="py-2 pr-3 truncate max-w-[260px]">{row.catalogId}</td>
                        <td className="py-2 pr-3 text-right">{row.settledCount}</td>
                        <td className="py-2 pr-3 text-right text-white/55">{row.earlyExitCount}</td>
                        <td className="py-2 pr-3 text-right text-white/55">{row.refundedCount}</td>
                        <td className="py-2 text-right">
                          {row.settledNetCredits.toLocaleString()} cr
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
