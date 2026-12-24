"use client";

import { useRef, useState } from "react";
import {
  grantAdminAccountCredits,
  resolveWalletDisplayBalances,
  type UserBillingSummary,
} from "@/lib/billing-api";

const MAX_SUPPORT_GRANT_CREDITS = 1_000_000;

function parseWholeCredits(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_SUPPORT_GRANT_CREDITS) {
    return null;
  }
  return parsed;
}

function formatShortDate(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function subscriptionBadge(summary: UserBillingSummary): {
  label: string;
  tone: string;
} {
  const sub = summary.subscription;
  if (summary.entitlements.gameMasterActive) {
    if (sub?.cancelAtPeriodEnd || sub?.cancelAt) {
      return {
        label: "Game Master Pass (canceling)",
        tone: "border-amber-400/40 bg-amber-500/15 text-amber-200",
      };
    }
    return {
      label: "Game Master Pass (active)",
      tone: "border-emerald-400/40 bg-emerald-500/15 text-emerald-200",
    };
  }
  if (sub && sub.status === "past_due") {
    return {
      label: "Pass past due",
      tone: "border-red-400/40 bg-red-500/15 text-red-200",
    };
  }
  if (sub && sub.status === "canceled") {
    return {
      label: "Free (former Pass)",
      tone: "border-white/15 bg-white/5 text-white/70",
    };
  }
  return {
    label: "Free tier",
    tone: "border-white/15 bg-white/5 text-white/70",
  };
}

export function AdminAccountBillingSection({
  userId,
  summary,
  loading,
  error,
  canGrant,
  onRefresh,
}: {
  userId: string;
  summary: UserBillingSummary | null;
  loading: boolean;
  error: string;
  canGrant: boolean;
  onRefresh: () => Promise<void>;
}) {
  const [grantCredits, setGrantCredits] = useState("");
  const [grantReason, setGrantReason] = useState("");
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState("");
  const [grantNotice, setGrantNotice] = useState("");
  const pendingGrantRef = useRef<{ signature: string; actionId: string } | null>(null);

  async function handleGrant(event: React.FormEvent) {
    event.preventDefault();
    if (grantBusy) return;
    const credits = parseWholeCredits(grantCredits);
    const reason = grantReason.trim();
    if (credits === null) {
      setGrantError(
        `Enter a whole number of credits between 1 and ${MAX_SUPPORT_GRANT_CREDITS.toLocaleString()} (digits only).`,
      );
      return;
    }
    if (!reason) {
      setGrantError("Enter an internal audit reason for this credit grant.");
      return;
    }
    setGrantBusy(true);
    setGrantError("");
    setGrantNotice("");
    const signature = `${userId}:${credits}:${reason}`;
    let actionId: string;
    if (pendingGrantRef.current?.signature === signature) {
      actionId = pendingGrantRef.current.actionId;
    } else {
      actionId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? `ui-grant-${crypto.randomUUID()}`
          : `ui-grant-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      pendingGrantRef.current = { signature, actionId };
    }
    try {
      const res = await grantAdminAccountCredits({
        actionId,
        userId,
        credits,
        reason,
      });
      pendingGrantRef.current = null;
      setGrantCredits("");
      setGrantReason("");
      setGrantNotice(
        res.applied
          ? `Granted ${credits.toLocaleString()} purchased credits (new total: ${res.wallet.totalCredits.toLocaleString()} cr).`
          : `Support grant was already applied (total: ${res.wallet.totalCredits.toLocaleString()} cr).`,
      );
      await onRefresh();
    } catch (cause) {
      setGrantError(
        cause instanceof Error
          ? `${cause.message} Retrying with the same amount and reason will safely reuse this request ID.`
          : "Could not grant credits. Retrying with the same amount and reason will safely reuse this request ID.",
      );
    } finally {
      setGrantBusy(false);
    }
  }

  const badge = summary ? subscriptionBadge(summary) : null;
  const displayWallet = summary ? resolveWalletDisplayBalances(summary.wallet) : null;

  return (
    <section className="rounded-xl border border-white/10 bg-white/[0.02] p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-medium">House Credits &amp; Subscription</h2>
          {badge && (
            <span className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${badge.tone}`}>
              {badge.label}
            </span>
          )}
          {summary && (
            <span className="rounded-full border border-white/15 px-2 py-0.5 text-[11px] font-mono uppercase text-white/50">
              {summary.stripeMode}
            </span>
          )}
          {summary?.wallet.paused && (
            <span className="rounded-full border border-red-400/40 bg-red-500/15 px-2 py-0.5 text-xs font-medium text-red-200">
              Wallet paused
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void onRefresh()}
          disabled={loading}
          className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs text-white/80 hover:bg-white/10 disabled:opacity-50"
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-300">
          {error}
        </p>
      )}

      {!summary && loading && (
        <p className="text-sm text-white/50">Loading billing &amp; credit wallet…</p>
      )}

      {summary && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-lg border border-white/10 bg-black/20 p-3">
              <div className="text-[11px] uppercase tracking-wider text-white/45">Total Available</div>
              <div className="mt-1 font-mono text-lg font-semibold text-white tabular-nums">
                {(displayWallet?.totalCredits ?? summary.wallet.totalCredits).toLocaleString()} cr
              </div>
              <div className="text-[11px] text-white/45">
                {summary.wallet.billingMode === "admin_metered"
                  ? "Admin metered"
                  : summary.wallet.billingMode === "exempt"
                    ? "Exempt"
                    : "Credit enforced"}
              </div>
            </div>

            <div className="rounded-lg border border-white/10 bg-black/20 p-3">
              <div className="text-[11px] uppercase tracking-wider text-white/45">Monthly Pass</div>
              <div className="mt-1 font-mono text-lg font-semibold text-white tabular-nums">
                {(displayWallet?.monthlyBalance ?? summary.wallet.monthlyBalance).toLocaleString()} cr
              </div>
              <div className="text-[11px] text-white/45">
                Cap {summary.wallet.monthlyAllowanceCap.toLocaleString()} cr
              </div>
            </div>

            <div className="rounded-lg border border-white/10 bg-black/20 p-3">
              <div className="text-[11px] uppercase tracking-wider text-white/45">Purchased</div>
              <div className="mt-1 font-mono text-lg font-semibold text-white tabular-nums">
                {(displayWallet?.purchasedGrant ?? summary.wallet.purchasedGrant).toLocaleString()} cr
              </div>
              <div className="text-[11px] text-white/45">Non-expiring</div>
            </div>

            <div className="rounded-lg border border-white/10 bg-black/20 p-3">
              <div className="text-[11px] uppercase tracking-wider text-white/45">Active Holds</div>
              <div className="mt-1 font-mono text-lg font-semibold text-amber-200 tabular-nums">
                {(displayWallet?.heldCredits ?? summary.wallet.heldCredits ?? 0).toLocaleString()} cr
              </div>
              <div className="text-[11px] text-white/45">
                {summary.subscription?.currentPeriodEnd
                  ? `Renews/ends ${formatShortDate(summary.subscription.currentPeriodEnd)}`
                  : summary.hasBillingCustomer
                    ? "Stripe customer linked"
                    : "No Stripe customer"}
              </div>
            </div>
          </div>

          {canGrant && (
            <form
              onSubmit={(e) => void handleGrant(e)}
              className="rounded-lg border border-white/10 bg-black/20 p-3.5 space-y-2.5"
            >
              <div className="text-xs font-semibold uppercase tracking-wider text-white/55">
                Grant Support Credits (Non-Expiring Purchased)
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  aria-label="Credits to grant"
                  placeholder="Credits (e.g. 500)"
                  value={grantCredits}
                  onChange={(e) => setGrantCredits(e.target.value)}
                  disabled={grantBusy}
                  className="w-36 rounded-lg border border-white/15 bg-black/30 px-3 py-1.5 text-sm font-mono text-white placeholder:text-white/35 focus:border-white/40 focus:outline-none"
                />
                <input
                  type="text"
                  maxLength={500}
                  aria-label="Internal credit grant audit reason"
                  placeholder="Internal audit reason (operator-only; recipient sees generic support grant)"
                  value={grantReason}
                  onChange={(e) => setGrantReason(e.target.value)}
                  disabled={grantBusy}
                  className="min-w-[220px] flex-1 rounded-lg border border-white/15 bg-black/30 px-3 py-1.5 text-sm text-white placeholder:text-white/35 focus:border-white/40 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={grantBusy || !grantCredits.trim() || !grantReason.trim()}
                  className="rounded-lg border border-emerald-400/40 bg-emerald-500/15 px-3.5 py-1.5 text-xs font-medium text-emerald-100 hover:bg-emerald-500/25 disabled:opacity-40"
                >
                  {grantBusy ? "Granting…" : "Grant credits"}
                </button>
              </div>
              {grantNotice && (
                <p role="status" className="text-xs text-emerald-300">
                  {grantNotice}
                </p>
              )}
              {grantError && (
                <p role="alert" className="text-xs text-red-300">
                  {grantError}
                </p>
              )}
            </form>
          )}

          {summary.wallet.recentEntries.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wider text-white/50">
                Recent Credit Activity ({summary.wallet.recentEntries.length})
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="text-[11px] text-white/45 border-b border-white/10">
                    <tr>
                      <th className="py-1.5 pr-3">Date</th>
                      <th className="py-1.5 pr-3">Description</th>
                      <th className="py-1.5 pr-3 text-right">Monthly</th>
                      <th className="py-1.5 pr-3 text-right">Purchased</th>
                      <th className="py-1.5 text-right">Balance After</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5 text-white/80">
                    {summary.wallet.recentEntries.slice(0, 12).map((entry) => {
                      const totalAfter = entry.monthlyBalanceAfter + entry.purchasedGrantAfter;
                      return (
                        <tr key={entry.id}>
                          <td className="py-1.5 pr-3 whitespace-nowrap text-white/55">
                            {formatShortDate(entry.createdAt)}
                          </td>
                          <td className="py-1.5 pr-3">{entry.description}</td>
                          <td className="py-1.5 pr-3 text-right font-mono tabular-nums">
                            {entry.monthlyDelta !== 0
                              ? `${entry.monthlyDelta > 0 ? "+" : ""}${entry.monthlyDelta.toLocaleString()} cr`
                              : "—"}
                          </td>
                          <td className="py-1.5 pr-3 text-right font-mono tabular-nums">
                            {entry.purchasedDelta !== 0
                              ? `${entry.purchasedDelta > 0 ? "+" : ""}${entry.purchasedDelta.toLocaleString()} cr`
                              : "—"}
                          </td>
                          <td className="py-1.5 text-right font-mono tabular-nums text-white/70">
                            {totalAfter.toLocaleString()} cr
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
