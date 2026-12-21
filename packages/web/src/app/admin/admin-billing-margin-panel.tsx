"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  getAdminBillingMargin,
  reclaimExpiredSuspendedCredits,
  releaseAdminGameCredits,
  type AdminBillingMarginTelemetry,
} from "@/lib/billing-api";

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function reasonLabel(reason: string): string {
  if (reason === "custom_game_host") return "Custom Games";
  if (reason === "frontier_seat") return "Frontier Seats";
  if (reason === "owner_learning_review") return "Learning Reviews";
  return reason;
}

export function AdminBillingMarginPanel() {
  const [data, setData] = useState<AdminBillingMarginTelemetry | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const next = await getAdminBillingMargin(signal);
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
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function handleRelease(gameId: string) {
    if (busyId) return;
    setBusyId(gameId);
    setNotice(null);
    setError(null);
    try {
      const res = await releaseAdminGameCredits(gameId);
      setNotice(
        `Released ${res.totalRefundedCredits.toLocaleString()} credits (${res.refundedCount} reservation${res.refundedCount === 1 ? "" : "s"}) and cancelled game.`,
      );
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not release credits.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleSweepExpired() {
    if (busyId) return;
    setBusyId("sweep");
    setNotice(null);
    setError(null);
    try {
      const res = await reclaimExpiredSuspendedCredits();
      setNotice(
        res.reclaimedGames.length > 0
          ? `Reclaimed ${res.reclaimedGames.length} expired game(s) (${res.totalRefundedCredits.toLocaleString()} cr refunded). ${res.skippedWithinGraceCount} still inside 24h recovery window.`
          : `No games past the 24h recovery window (${res.skippedWithinGraceCount} held within grace window).`,
      );
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sweep expired holds.");
    } finally {
      setBusyId(null);
    }
  }

  const holdsCount = data?.suspendedHolds?.length ?? 0;

  return (
    <section className="mb-8 rounded-xl border border-white/10 bg-white/[0.02] p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-white/60">
              Billing Margin &amp; Credit Holds
            </h2>
            {data && (
              <span className="rounded-full border border-white/15 px-2 py-0.5 text-[10px] font-mono uppercase text-white/50">
                {data.stripeMode}
              </span>
            )}
            {holdsCount > 0 && (
              <span className="rounded-full border border-amber-400/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                {holdsCount} suspended hold{holdsCount === 1 ? "" : "s"}
              </span>
            )}
          </div>
          <p className="text-xs text-white/40 mt-0.5">
            House Credits burn vs. recorded provider COGS and 24-hour recovery holds.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busyId !== null}
            onClick={() => void handleSweepExpired()}
            className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs text-white/80 hover:bg-white/10 disabled:opacity-50"
          >
            {busyId === "sweep" ? "Sweeping…" : "Sweep >24h Holds"}
          </button>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs text-white/80 hover:bg-white/10"
          >
            {expanded ? "Hide Breakdown" : "Show Breakdown"}
          </button>
        </div>
      </div>

      {notice && (
        <p role="status" className="text-xs text-emerald-300">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-300">
          {error}
        </p>
      )}

      {loading && !data ? (
        <p className="text-xs text-white/40">Loading margin telemetry…</p>
      ) : data ? (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div className="rounded-lg border border-white/10 bg-black/20 p-3">
              <div className="text-[11px] text-white/40">Active Pass Subs</div>
              <div className="mt-1 font-mono text-lg font-semibold text-white">
                {data.subscriptions.activeCount}
              </div>
              <div className="text-[11px] font-mono text-white/40">
                Est. MRR {formatCents(data.subscriptions.estimatedMrrCents)}
              </div>
            </div>

            <div className="rounded-lg border border-white/10 bg-black/20 p-3">
              <div className="text-[11px] text-white/40">Fulfilled Revenue</div>
              <div className="mt-1 font-mono text-lg font-semibold text-white">
                {formatCents(data.checkouts.grossRevenueCents)}
              </div>
              <div className="text-[11px] font-mono text-white/40">
                {data.checkouts.fulfilledCount} checkouts
              </div>
            </div>

            <div className="rounded-lg border border-white/10 bg-black/20 p-3">
              <div className="text-[11px] text-white/40">Credits Settled (Net)</div>
              <div className="mt-1 font-mono text-lg font-semibold text-white">
                {data.credits.settledNetCredits.toLocaleString()} cr
              </div>
              <div className="text-[11px] font-mono text-white/40">
                {formatUsd(data.credits.settledNetRetailUsd)} retail · {data.credits.reservedCredits.toLocaleString()} held
              </div>
            </div>

            <div className="rounded-lg border border-white/10 bg-black/20 p-3">
              <div className="text-[11px] text-white/40">Paid-Game Provider COGS</div>
              <div className="mt-1 font-mono text-lg font-semibold text-white">
                {formatUsd(data.paidGamesMargin.providerCostUsd)}
              </div>
              <div className="text-[11px] font-mono text-white/40">
                {data.paidGamesMargin.paidGameCount} settled game{data.paidGamesMargin.paidGameCount === 1 ? "" : "s"}
              </div>
            </div>

            <div className="rounded-lg border border-white/10 bg-black/20 p-3">
              <div className="text-[11px] text-white/40">Paid-Game Gross Margin</div>
              <div className="mt-1 font-mono text-lg font-semibold text-emerald-300">
                {data.paidGamesMargin.grossMarginPct !== null
                  ? `${data.paidGamesMargin.grossMarginPct}%`
                  : "—"}
              </div>
              <div className="text-[11px] font-mono text-white/40">
                {formatUsd(data.paidGamesMargin.grossMarginUsd)} net
              </div>
            </div>
          </div>

          {data.suspendedHolds.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-amber-200/80">
                Suspended Games Holding Credits ({data.recoveryGraceHours}h Recovery Window)
              </h3>
              <div className="divide-y divide-white/10 rounded-lg border border-amber-400/20 bg-amber-500/[0.04]">
                {data.suspendedHolds.map((hold) => (
                  <div
                    key={hold.gameId}
                    className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2">
                        <Link
                          href={
                            hold.gameKind === "werewolf"
                              ? `/werewolf/${encodeURIComponent(hold.slug)}`
                              : `/games/${encodeURIComponent(hold.slug)}`
                          }
                          className="font-mono font-semibold text-white hover:underline"
                        >
                          {hold.slug}
                        </Link>
                        <span className="uppercase text-[10px] text-white/40">
                          {hold.gameKind}
                        </span>
                        <span className="font-mono text-amber-200">
                          {hold.lockedCredits.toLocaleString()} cr locked
                        </span>
                      </div>
                      <p className="text-[11px] text-white/50">
                        Suspended {hold.hoursSuspended}h ago ·{" "}
                        {hold.eligibleForAutoRefund
                          ? "Past 24h window — eligible for auto-refund"
                          : `${hold.hoursRemainingInGraceWindow}h left in operator recovery window`}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busyId !== null}
                      onClick={() => void handleRelease(hold.gameId)}
                      className="rounded-lg border border-red-400/40 bg-red-500/15 px-3 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-50"
                    >
                      {busyId === hold.gameId
                        ? "Refunding…"
                        : "Cancel & Refund 100%"}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {expanded && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2 border-t border-white/10">
              <div className="space-y-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-white/50">
                  Credits by Category
                </h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="text-[11px] text-white/40 border-b border-white/10">
                      <tr>
                        <th className="py-1.5 pr-3">Category</th>
                        <th className="py-1.5 pr-3 text-right">Settled Net</th>
                        <th className="py-1.5 pr-3 text-right">Rebates</th>
                        <th className="py-1.5 pr-3 text-right">Refunded</th>
                        <th className="py-1.5 text-right">Held</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/5 font-mono text-white/80">
                      {data.credits.byReason.map((row) => (
                        <tr key={row.reason}>
                          <td className="py-1.5 pr-3 font-sans">{reasonLabel(row.reason)}</td>
                          <td className="py-1.5 pr-3 text-right">
                            {row.settledNetCredits.toLocaleString()} cr
                          </td>
                          <td className="py-1.5 pr-3 text-right text-white/50">
                            {row.earlyExitRebatedCredits.toLocaleString()}
                          </td>
                          <td className="py-1.5 pr-3 text-right text-white/50">
                            {row.refundedCredits.toLocaleString()}
                          </td>
                          <td className="py-1.5 text-right text-amber-200">
                            {row.reservedCredits.toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="space-y-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-white/50">
                  Frontier Seat Burn by Model
                </h3>
                {data.frontierModels.length === 0 ? (
                  <p className="text-xs text-white/40">No Frontier seats settled yet.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-left">
                      <thead className="text-[11px] text-white/40 border-b border-white/10">
                        <tr>
                          <th className="py-1.5 pr-3">Model</th>
                          <th className="py-1.5 pr-3 text-right">Settled</th>
                          <th className="py-1.5 pr-3 text-right">Early Exit</th>
                          <th className="py-1.5 text-right">Net Credits</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5 font-mono text-white/80">
                        {data.frontierModels.slice(0, 8).map((row) => (
                          <tr key={row.catalogId}>
                            <td className="py-1.5 pr-3 truncate max-w-[200px]">{row.catalogId}</td>
                            <td className="py-1.5 pr-3 text-right">{row.settledCount}</td>
                            <td className="py-1.5 pr-3 text-right text-white/50">{row.earlyExitCount}</td>
                            <td className="py-1.5 text-right">
                              {row.settledNetCredits.toLocaleString()} cr
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
