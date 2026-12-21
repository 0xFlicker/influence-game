"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { HouseColdStartState } from "@/components/cold-start/house-cold-start";
import { CreditPackGrid } from "@/components/billing/credit-pack-grid";
import { ApiError } from "@/lib/api";
import {
  getUserBillingWallet,
  openBillingPortal,
  startCreditPackCheckout,
  startSubscriptionCheckout,
  type BillingCatalogItem,
  type CreditLedgerEntry,
  type UserBillingSummary,
} from "@/lib/billing-api";

/**
 * Formats an exact non-negative millicredit magnitude for ledger rows with up to
 * three fractional digits (preserving exact 0.001 cr precision so 999 mCr and
 * 1,001 mCr never round to "1 cr").
 */
export function formatExactMillicredits(millicredits: number): string {
  const abs = Math.abs(Math.round(millicredits));
  const whole = Math.floor(abs / 1_000);
  const frac = abs % 1_000;
  if (frac === 0) {
    return `${whole.toLocaleString()} cr`;
  }
  const fracStr = String(frac).padStart(3, "0").replace(/0+$/, "");
  return `${whole.toLocaleString()}.${fracStr} cr`;
}

export function formatLedgerSignedDelta(
  millicredits: number | null | undefined,
  fallbackWholeCredits: number,
): string {
  if (millicredits === null) return "—";
  if (typeof millicredits === "number") {
    if (millicredits === 0) return "—";
    const sign = millicredits > 0 ? "+" : "-";
    return `${sign}${formatExactMillicredits(Math.abs(millicredits))}`;
  }
  if (fallbackWholeCredits === 0) return "—";
  return `${fallbackWholeCredits > 0 ? "+" : ""}${fallbackWholeCredits.toLocaleString()} cr`;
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

function makeClientIdempotencyKey(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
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
  const packItems = useMemo(
    () =>
      summary?.catalog.filter((item) => item.kind === "credit_pack") ?? [],
    [summary],
  );

  async function handleSubscribe(item: BillingCatalogItem) {
    setActionError(null);
    setActionBusy(item.catalogKey);
    try {
      const result = await startSubscriptionCheckout(
        item.catalogKey,
        makeClientIdempotencyKey("sub"),
      );
      window.location.assign(result.url);
    } catch (err) {
      setActionError(
        err instanceof ApiError
          ? err.message
          : "Could not start subscription checkout.",
      );
      setActionBusy(null);
    }
  }

  async function handleBuyPack(item: BillingCatalogItem) {
    setActionError(null);
    setActionBusy(item.catalogKey);
    try {
      const result = await startCreditPackCheckout(
        item.catalogKey,
        makeClientIdempotencyKey("pack"),
      );
      window.location.assign(result.url);
    } catch (err) {
      setActionError(
        err instanceof ApiError
          ? err.message
          : "Could not start credit pack checkout.",
      );
      setActionBusy(null);
    }
  }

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

  const { wallet, subscription, entitlements } = summary;
  const rolloverPct =
    wallet.monthlyAllowanceCap > 0
      ? Math.min(
          100,
          Math.round((wallet.monthlyBalance / wallet.monthlyAllowanceCap) * 100),
        )
      : 0;

  return (
    <div className="space-y-6 ph-no-capture" data-analytics-private>
      {/* Header */}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <span className="text-xs uppercase tracking-[0.18em] text-accent font-semibold">
              House Treasury
            </span>
            {summary.stripeMode === "test" && (
              <span className="rounded-full border border-amber-400/40 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-200">
                Stripe Sandbox Mode
              </span>
            )}
          </div>
          <h1 className="influence-phase-title text-3xl font-bold tracking-tight">
            House Credits &amp; Billing
          </h1>
          <p className="influence-copy-muted text-sm mt-1">
            One unified credit balance across custom games, Frontier model seats,
            and scene production. Purchased packs never expire and never require
            a subscription.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <Link
            href="/games/new"
            className="influence-button-primary min-h-11 inline-flex items-center whitespace-nowrap px-4 py-2 rounded-lg text-sm font-medium"
          >
            Host Custom Game
          </Link>
          {summary.hasBillingCustomer && summary.stripeConfigured && (
            <button
              type="button"
              disabled={actionBusy !== null}
              onClick={() => void handleManageBilling()}
              className="influence-button-secondary min-h-11 whitespace-nowrap px-4 py-2 rounded-lg text-sm disabled:opacity-50"
            >
              {actionBusy === "portal"
                ? "Opening Portal…"
                : "Manage Billing & Invoices"}
            </button>
          )}
          <Link
            href="/pricing"
            className="influence-link whitespace-nowrap text-sm px-2 py-2"
          >
            View Pricing
          </Link>
          <Link
            href="/profile"
            className="influence-link whitespace-nowrap text-sm px-2 py-2"
          >
            ← Profile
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
              {wallet.totalCredits.toLocaleString()}
              <span className="text-base font-normal text-text-secondary ml-1.5">
                credits
              </span>
            </p>
            {(wallet.heldCredits ?? 0) > 0 && (
              <p className="text-xs font-mono text-amber-200/80 mt-0.5 tabular-nums">
                {(wallet.heldCredits ?? 0).toLocaleString()} cr held in active production tasks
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
                {wallet.monthlyBalance.toLocaleString()}
                {wallet.monthlyAllowanceCap > 0
                  ? ` / ${wallet.monthlyAllowanceCap.toLocaleString()} cap`
                  : " cr"}
              </span>
            </div>
            {wallet.monthlyAllowanceCap > 0 && (
              <div className="h-2 w-full rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full rounded-full bg-accent transition-all"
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
                {wallet.purchasedGrant.toLocaleString()} cr
              </span>
            </div>
            <p className="influence-copy-muted text-xs">
              Always spendable on custom games, Frontier seats, and scene
              upgrades — even without an active subscription.
            </p>
          </div>
        </div>
      </section>

      {/* Game Master Pass Subscription */}
      {subscriptionItem && (
        <section className="influence-panel rounded-xl p-6 space-y-4">
          <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
            <div className="space-y-2 max-w-2xl">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="influence-section-title">
                  {subscriptionItem.name}
                </h2>
                <span className="font-mono text-sm font-semibold text-accent">
                  {formatUsd(subscriptionItem.unitAmountCents)}/mo
                </span>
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
              <p className="influence-copy text-sm">
                {subscriptionItem.description}
              </p>
              {subscription && (
                <p className="influence-copy-muted text-xs">
                  {entitlements.gameMasterActive ? (
                    subscription.cancelAtPeriodEnd ? (
                      <>
                        Cancels on{" "}
                        <span className="text-text-primary font-medium">
                          {formatDate(
                            subscription.cancelAt ??
                              subscription.currentPeriodEnd,
                          )}
                        </span>
                        . Purchased credits remain yours to spend.
                      </>
                    ) : (
                      <>
                        Renews on{" "}
                        <span className="text-text-primary font-medium">
                          {formatDate(subscription.currentPeriodEnd)}
                        </span>
                        .
                      </>
                    )
                  ) : (
                    <>
                      Last subscription status:{" "}
                      <span className="text-text-primary font-medium">
                        {subscription.status}
                      </span>
                      .
                    </>
                  )}
                </p>
              )}
            </div>

            <div className="shrink-0">
              {entitlements.gameMasterActive ? (
                <button
                  type="button"
                  disabled={!summary.stripeConfigured || actionBusy !== null}
                  onClick={() => void handleManageBilling()}
                  className="influence-button-secondary min-h-11 px-5 py-2.5 rounded-lg text-sm disabled:opacity-50"
                >
                  {actionBusy === "portal"
                    ? "Opening Portal…"
                    : "Manage Subscription"}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!summary.stripeConfigured || actionBusy !== null}
                  onClick={() => void handleSubscribe(subscriptionItem)}
                  className="influence-button-primary min-h-11 px-5 py-2.5 rounded-lg text-sm font-semibold disabled:opacity-50"
                >
                  {actionBusy === subscriptionItem.catalogKey
                    ? "Redirecting to Stripe…"
                    : `Subscribe · ${formatUsd(subscriptionItem.unitAmountCents)}/mo`}
                </button>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Standalone Credit Packs */}
      {packItems.length > 0 && (
        <section className="influence-panel rounded-xl p-6 space-y-5">
          <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <h2 className="influence-section-title">Standalone Credit Packs</h2>
              <p className="influence-copy-muted text-xs mt-1">
                One-time top-ups for custom games, Frontier seats, reviews,
                artwork, and scene production. Never expire · No subscription
                required.
              </p>
            </div>
            <span className="font-mono text-xs text-text-secondary shrink-0">
              Base rate: 100 cr = $1
            </span>
          </div>
          <CreditPackGrid
            packs={packItems}
            authenticated={true}
            stripeConfigured={summary.stripeConfigured}
            actionBusy={actionBusy}
            onBuyPack={(pack) => void handleBuyPack(pack)}
          />
        </section>
      )}

      {/* Recent Ledger Entries */}
      <section className="influence-panel rounded-xl p-6 space-y-4">
        <h2 className="influence-section-title">Recent Credit Activity</h2>
        {wallet.recentEntries.length === 0 ? (
          <p className="influence-copy-muted text-sm">
            No credit transactions yet. Subscribe to Game Master Pass or grab a
            credit pack above to fund your wallet.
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
                {wallet.recentEntries.map((entry) => (
                  <tr key={entry.id}>
                    <td className="py-2.5 pr-4 whitespace-nowrap text-text-secondary">
                      {formatDate(entry.createdAt)}
                    </td>
                    <td className="py-2.5 pr-4 text-text-primary">
                      {entry.description}
                    </td>
                    <td className="py-2.5 pr-4 text-right font-mono tabular-nums">
                      {formatLedgerSignedDelta(
                        entry.monthlyDeltaMillicredits,
                        entry.monthlyDelta,
                      )}
                    </td>
                    <td className="py-2.5 pr-4 text-right font-mono tabular-nums">
                      {formatLedgerSignedDelta(
                        entry.purchasedDeltaMillicredits,
                        entry.purchasedDelta,
                      )}
                    </td>
                    <td className="py-2.5 text-right font-mono tabular-nums text-text-primary font-medium">
                      {formatLedgerBalanceAfter(entry)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
