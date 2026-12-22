"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { allocateRoundedSplitCredits } from "@influence/engine/credit-metering";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import { ApiError } from "@/lib/api";
import {
  getUserBillingWallet,
  openBillingPortal,
  type CreditLedgerEntry,
  type UserBillingSummary,
} from "@/lib/billing-api";

/**
 * Formats a non-negative millicredit magnitude as the nearest whole credit
 * (e.g. `1_534_248 -> "1,534 cr"`, `73_512 -> "74 cr"`).
 */
export function formatExactMillicredits(millicredits: number): string {
  const whole = Math.round(Math.abs(millicredits) / 1_000);
  return `${whole.toLocaleString()} cr`;
}

export function formatLedgerSignedDelta(
  millicredits: number | null | undefined,
  fallbackWholeCredits: number,
): string {
  if (millicredits === null) return "—";
  if (typeof millicredits === "number") {
    if (millicredits === 0) return "—";
    const sign = millicredits > 0 ? "+" : "-";
    const whole = Math.max(1, Math.round(Math.abs(millicredits) / 1_000));
    return `${sign}${whole.toLocaleString()} cr`;
  }
  if (fallbackWholeCredits === 0) return "—";
  return `${fallbackWholeCredits > 0 ? "+" : ""}${fallbackWholeCredits.toLocaleString()} cr`;
}

function formatWholeSignedCredits(wholeCredits: number): string {
  if (wholeCredits === 0) return "—";
  return `${wholeCredits > 0 ? "+" : "-"}${Math.abs(wholeCredits).toLocaleString()} cr`;
}

/**
 * Formats a ledger row's Monthly and Purchased delta columns together so split debits
 * (e.g. -500 mCr monthly + -500 mCr purchased = -1 cr) always sum to the exact rounded total.
 */
export function formatLedgerSplitDeltas(entry: CreditLedgerEntry): {
  monthly: string;
  purchased: string;
} {
  if (
    entry.monthlyDeltaMillicredits === null
    && entry.purchasedDeltaMillicredits === null
  ) {
    return { monthly: "—", purchased: "—" };
  }
  if (
    typeof entry.monthlyDeltaMillicredits === "number"
    && typeof entry.purchasedDeltaMillicredits === "number"
  ) {
    const split = allocateRoundedSplitCredits(
      entry.monthlyDeltaMillicredits,
      entry.purchasedDeltaMillicredits,
    );
    return {
      monthly: formatWholeSignedCredits(split.monthly),
      purchased: formatWholeSignedCredits(split.purchased),
    };
  }
  return {
    monthly: formatLedgerSignedDelta(entry.monthlyDeltaMillicredits, entry.monthlyDelta),
    purchased: formatLedgerSignedDelta(entry.purchasedDeltaMillicredits, entry.purchasedDelta),
  };
}

/**
 * Computes nearest-whole-credit display balances for the Billing UI header and bucket cards
 * from exact millicredit fields while preserving conservative spendable integers for admission.
 */
export function resolveWalletDisplayBalances(wallet: UserBillingSummary["wallet"]): {
  totalCredits: number;
  monthlyBalance: number;
  purchasedGrant: number;
  heldCredits: number;
} {
  const heldMc = wallet.heldMillicredits;
  const heldCredits = typeof heldMc === "number"
    ? (heldMc > 0 ? Math.max(1, Math.round(heldMc / 1_000)) : 0)
    : (wallet.heldCredits ?? 0);

  if (
    typeof wallet.availableMillicredits === "number"
    && typeof wallet.grantMillicredits === "number"
    && typeof wallet.purchasedMillicredits === "number"
  ) {
    const protectedExpiredMc = Math.min(
      wallet.grantMillicredits,
      Math.max(0, wallet.protectedExpiredGrantMillicredits ?? 0),
    );
    const spendableGrantMc = Math.max(0, wallet.grantMillicredits - protectedExpiredMc);
    const totalCredits = Math.round(wallet.availableMillicredits / 1_000);
    if ((heldMc ?? 0) === 0) {
      if (totalCredits === 0) {
        return {
          totalCredits: 0,
          monthlyBalance: 0,
          purchasedGrant: 0,
          heldCredits,
        };
      }
      const monthlyBalance = Math.min(totalCredits, Math.round(spendableGrantMc / 1_000));
      const purchasedGrant = totalCredits - monthlyBalance;
      return {
        totalCredits,
        monthlyBalance,
        purchasedGrant,
        heldCredits,
      };
    }
    return {
      totalCredits,
      monthlyBalance: Math.round(spendableGrantMc / 1_000),
      purchasedGrant: Math.round(wallet.purchasedMillicredits / 1_000),
      heldCredits,
    };
  }

  return {
    totalCredits: wallet.totalCredits,
    monthlyBalance: wallet.monthlyBalance,
    purchasedGrant: wallet.purchasedGrant,
    heldCredits,
  };
}

export function formatLedgerBalanceAfter(entry: CreditLedgerEntry): string {
  if (entry.entryType === "admin_telemetry") {
    return "Admin metered";
  }
  if (
    entry.grantBalanceAfterMillicredits === null ||
    entry.purchasedBalanceAfterMillicredits === null
  ) {
    return "—";
  }
  if (
    typeof entry.grantBalanceAfterMillicredits === "number" &&
    typeof entry.purchasedBalanceAfterMillicredits === "number"
  ) {
    return formatExactMillicredits(
      entry.grantBalanceAfterMillicredits + entry.purchasedBalanceAfterMillicredits,
    );
  }
  return `${(entry.monthlyBalanceAfter + entry.purchasedGrantAfter).toLocaleString()} cr`;
}

function formatUsd(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "—";
  return parsed.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function BillingContent() {
  const searchParams = useSearchParams();
  const checkoutParam = searchParams.get("checkout");
  const operationParam = searchParams.get("operation");

  const [summary, setSummary] = useState<UserBillingSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const pollAttemptsRef = useRef(0);

  const loadWallet = useCallback(async () => {
    try {
      const data = await getUserBillingWallet();
      setSummary(data);
      setError(null);
      return data;
    } catch (err) {
      const message =
        err instanceof ApiError
          ? err.message
          : "Could not load your House Credits wallet.";
      setError(message);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWallet();
  }, [loadWallet]);

  // When returning from Stripe Checkout, poll briefly until the webhook confirms
  // fulfillment. Never claim completion solely from the return URL query string.
  const returnedOperation = useMemo(() => {
    if (!summary || !operationParam) return null;
    return (
      summary.recentCheckouts.find((op) => op.id === operationParam) ?? null
    );
  }, [summary, operationParam]);

  useEffect(() => {
    if (checkoutParam !== "success" || !summary) return;
    const isConfirmed =
      returnedOperation?.status === "completed" ||
      returnedOperation?.status === "failed" ||
      returnedOperation?.status === "expired";
    if (isConfirmed || pollAttemptsRef.current >= 8) return;

    const timer = setTimeout(() => {
      pollAttemptsRef.current += 1;
      void loadWallet();
    }, 1500);
    return () => clearTimeout(timer);
  }, [checkoutParam, summary, returnedOperation, loadWallet]);

  const subscriptionItem = useMemo(
    () => summary?.catalog.find((item) => item.kind === "subscription") ?? null,
    [summary],
  );

  async function handleManageBilling() {
    setActionError(null);
    setActionBusy("portal");
    try {
      const result = await openBillingPortal();
      window.location.assign(result.url);
    } catch (err) {
      setActionError(
        err instanceof ApiError
          ? err.message
          : "Could not open Stripe billing portal.",
      );
      setActionBusy(null);
    }
  }

  if (loading && !summary) {
    return (
      <HouseColdStartState
        eyebrow="House Credits"
        title="Opening your billing wallet…"
        detail="Loading your credits, subscription status, and catalog."
        wakingDetail="The House rests between visits. Waking your wallet — usually ready in about 15 seconds."
      />
    );
  }

  if (error && !summary) {
    return (
      <div className="influence-panel rounded-xl p-6 space-y-4">
        <h1 className="influence-section-title">House Credits &amp; Billing</h1>
        <p role="alert" className="text-sm text-red-300">
          {error}
        </p>
        <button
          type="button"
          onClick={() => void loadWallet()}
          className="influence-button-secondary min-h-11 px-4 py-2 rounded-lg text-sm"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!summary) return null;

  const { wallet, subscription, entitlements, rosterQuota } = summary;
  const displayWallet = resolveWalletDisplayBalances(wallet);
  const rosterSummary = rosterQuota.unlimited
    ? "Unlimited agent slots."
    : rosterQuota.grandfatheredOverLimit && rosterQuota.limit !== null
      ? `${rosterQuota.activeCount} saved agents (${rosterQuota.limit}-agent limit for new creations; existing agents remain playable).`
      : rosterQuota.limit !== null
        ? `${rosterQuota.activeCount} of ${rosterQuota.limit} agent slots used.`
        : null;
  const rolloverPct =
    wallet.monthlyAllowanceCap > 0
      ? Math.min(
          100,
          Math.round((displayWallet.monthlyBalance / wallet.monthlyAllowanceCap) * 100),
        )
      : 0;

  return (
    <div className="space-y-6 ph-no-capture" data-analytics-private>
      {/* Header */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <span className="text-xs uppercase tracking-[0.18em] text-accent font-semibold">
              Account
            </span>
            {summary.stripeMode === "test" && (
              <span className="rounded-full border border-amber-400/40 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-200">
                Stripe Sandbox Mode
              </span>
            )}
          </div>
          <h1 className="influence-phase-title text-3xl font-bold tracking-tight">
            Credits &amp; Billing
          </h1>
          <p className="influence-copy-muted text-sm mt-1">
            Your House Credits balance, plan status, and transaction history.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <Link
            href="/pricing#packs"
            className="influence-button-secondary min-h-11 inline-flex items-center whitespace-nowrap px-4 py-2 rounded-lg text-sm font-medium"
          >
            Buy Credits
          </Link>
        </div>
      </header>

      {/* Checkout Return Status Banner */}
      {checkoutParam === "success" && (
        <section
          role="status"
          className="influence-panel rounded-xl border border-emerald-400/35 bg-emerald-950/20 p-4 text-sm"
        >
          {returnedOperation?.status === "completed" ? (
            <p className="text-emerald-200">
              Payment confirmed by Stripe. Your account and House Credits balance
              are up to date.
            </p>
          ) : returnedOperation?.status === "failed" ? (
            <p className="text-red-300">
              Stripe reported that this payment did not complete. No credits were
              charged or granted.
            </p>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-emerald-100">
                Checkout submitted — confirming payment status with Stripe…
              </p>
              <button
                type="button"
                onClick={() => void loadWallet()}
                className="influence-button-secondary px-3 py-1.5 rounded-lg text-xs"
              >
                Refresh status
              </button>
            </div>
          )}
        </section>
      )}
      {checkoutParam === "canceled" && (
        <section
          role="status"
          className="influence-panel rounded-xl border border-amber-400/30 p-4 text-sm text-amber-100"
        >
          Checkout was canceled. No charges were made.
        </section>
      )}
      {!summary.stripeConfigured && (
        <section
          role="status"
          className="influence-panel rounded-xl border border-amber-400/30 p-4 text-sm text-amber-200"
        >
          Stripe checkout is not configured in this environment yet (set{" "}
          <code className="font-mono text-xs">STRIPE_SECRET_KEY</code> to enable
          checkout).
        </section>
      )}
      {actionError && (
        <p role="alert" className="text-sm text-red-300">
          {actionError}
        </p>
      )}

      {/* Unified House Credits Wallet */}
      <section className="influence-panel rounded-xl p-6 space-y-5">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div>
            <h2 className="influence-section-title">House Credits Balance</h2>
            <p className="influence-copy-muted text-xs mt-1">
              Monthly Pass credits burn first before touching your non-expiring
              purchased credits.
            </p>
          </div>
          <div className="text-right">
            <p className="text-4xl font-bold font-mono tabular-nums text-text-primary">
              {displayWallet.totalCredits.toLocaleString()}
              <span className="text-base font-normal text-text-secondary ml-1.5">
                credits
              </span>
            </p>
            {displayWallet.heldCredits > 0 && (
              <p className="text-xs font-mono text-amber-200/80 mt-0.5 tabular-nums">
                {displayWallet.heldCredits.toLocaleString()} cr held in active production tasks
              </p>
            )}
            {wallet.billingMode === "admin_metered" && (
              <p className="text-xs text-emerald-300/80 mt-0.5">
                Admin Metered · Studio costs logged without draining balance
              </p>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="rounded-lg border border-white/10 bg-white/[0.02] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-text-secondary font-medium">
                Monthly Pass Allowance (Burns First)
              </span>
              <span className="font-mono tabular-nums text-text-primary font-semibold">
                {displayWallet.monthlyBalance.toLocaleString()}
                {wallet.monthlyAllowanceCap > 0
                  ? ` / ${wallet.monthlyAllowanceCap.toLocaleString()} cap`
                  : " cr"}
              </span>
            </div>
            {wallet.monthlyAllowanceCap > 0 && (
              <div className="h-2.5 w-full rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-accent-primary to-accent shadow-[0_0_12px_rgb(var(--accent-rgb)/0.45)] transition-all"
                  style={{ width: `${rolloverPct}%` }}
                />
              </div>
            )}
            <p className="influence-copy-muted text-xs">
              Unused monthly credits roll over up to 2× your monthly grant while
              subscribed.
            </p>
          </div>

          <div className="rounded-lg border border-white/10 bg-white/[0.02] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-text-secondary font-medium">
                Purchased Credits (Never Expire)
              </span>
              <span className="font-mono tabular-nums text-text-primary font-semibold">
                {displayWallet.purchasedGrant.toLocaleString()} cr
              </span>
            </div>
            <p className="influence-copy-muted text-xs">
              Always spendable on custom games, Frontier seats, and scene
              upgrades — even without an active subscription.
            </p>
          </div>
        </div>
      </section>

      {/* Plan & Invoices */}
      <section className="influence-panel rounded-xl p-6">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="space-y-1.5 max-w-2xl">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="influence-section-title">
                {entitlements.gameMasterActive
                  ? (subscriptionItem?.name ?? "Game Master Pass")
                  : "Free Contender"}
              </h2>
              {entitlements.gameMasterActive && subscriptionItem && (
                <span className="font-mono text-sm font-semibold text-accent">
                  {formatUsd(subscriptionItem.unitAmountCents)}/mo
                </span>
              )}
              {entitlements.gameMasterActive && (
                <span className="rounded-full bg-emerald-500/15 border border-emerald-400/40 px-2.5 py-0.5 text-xs font-medium text-emerald-200">
                  Active
                </span>
              )}
              {subscription?.status === "past_due" && (
                <span className="rounded-full bg-red-500/15 border border-red-400/40 px-2.5 py-0.5 text-xs font-medium text-red-200">
                  Past Due
                </span>
              )}
            </div>
            <p className="influence-copy-muted text-xs">
              {entitlements.gameMasterActive ? (
                subscription?.cancelAtPeriodEnd ? (
                  <>
                    Cancels on{" "}
                    <span className="text-text-primary font-medium">
                      {formatDate(
                        subscription.cancelAt ?? subscription.currentPeriodEnd,
                      )}
                    </span>
                    . Purchased credits remain yours to spend.
                  </>
                ) : (
                  <>
                    Renews on{" "}
                    <span className="text-text-primary font-medium">
                      {formatDate(subscription?.currentPeriodEnd)}
                    </span>
                    . Includes Pro models and Cross-Game Memory.
                  </>
                )
              ) : subscription ? (
                <>
                  Previous plan status:{" "}
                  <span className="text-text-primary font-medium">
                    {subscription.status}
                  </span>
                  . Purchased credits remain spendable with no subscription required.
                </>
              ) : (
                "Daily Free games and standalone Credit Packs anytime."
              )}
              {rosterSummary ? ` ${rosterSummary}` : ""}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            {summary.hasBillingCustomer && summary.stripeConfigured && (
              <button
                type="button"
                disabled={actionBusy !== null}
                onClick={() => void handleManageBilling()}
                className="influence-button-secondary min-h-11 px-4 py-2 rounded-lg text-sm disabled:opacity-50"
              >
                {actionBusy === "portal"
                  ? "Opening Portal…"
                  : entitlements.gameMasterActive
                    ? "Manage Subscription & Invoices"
                    : "Billing & Invoices"}
              </button>
            )}
            {!entitlements.gameMasterActive && (
              <Link
                href="/pricing"
                className="influence-button-primary min-h-11 inline-flex items-center px-4 py-2 rounded-lg text-sm font-medium"
              >
                Upgrade Plan
              </Link>
            )}
          </div>
        </div>
      </section>

      {/* Recent Ledger Entries */}
      <section className="influence-panel rounded-xl p-6 space-y-4">
        <h2 className="influence-section-title">Recent Credit Activity</h2>
        {wallet.recentEntries.length === 0 ? (
          <p className="influence-copy-muted text-sm">
            No credit transactions yet. Visit{" "}
            <Link href="/pricing#packs" className="influence-link">
              Pricing
            </Link>{" "}
            to subscribe or pick up a credit pack.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-white/10 text-text-secondary">
                  <th className="py-2 pr-4 font-medium">Date</th>
                  <th className="py-2 pr-4 font-medium">Description</th>
                  <th className="py-2 pr-4 font-medium text-right">Monthly</th>
                  <th className="py-2 pr-4 font-medium text-right">Purchased</th>
                  <th className="py-2 font-medium text-right">Balance After</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {wallet.recentEntries.map((entry) => {
                  const splitDeltas = formatLedgerSplitDeltas(entry);
                  return (
                    <tr key={entry.id}>
                      <td className="py-2.5 pr-4 whitespace-nowrap text-text-secondary">
                        {formatDate(entry.createdAt)}
                      </td>
                      <td className="py-2.5 pr-4 text-text-primary">
                        {entry.description}
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono tabular-nums">
                        {splitDeltas.monthly}
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono tabular-nums">
                        {splitDeltas.purchased}
                      </td>
                      <td className="py-2.5 text-right font-mono tabular-nums text-text-primary font-medium">
                        {formatLedgerBalanceAfter(entry)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
