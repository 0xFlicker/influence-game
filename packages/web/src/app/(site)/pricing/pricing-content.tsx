"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ApiError } from "@/lib/api";
import {
  getPublicBillingCatalog,
  getUserBillingWallet,
  openBillingPortal,
  resolveWalletDisplayBalances,
  startCreditPackCheckout,
  startSubscriptionCheckout,
  type BillingCatalogItem,
  type PublicBillingCatalogResponse,
  type UserBillingSummary,
} from "@/lib/billing-api";
import { useAuth } from "@/hooks/use-auth";
import { CreditPackGrid } from "@/components/billing/credit-pack-grid";

const FALLBACK_CATALOG_ITEMS: ReadonlyArray<BillingCatalogItem> = [
  {
    id: "fallback:game_master_monthly",
    catalogKey: "game_master_monthly",
    stripeMode: "live",
    kind: "subscription",
    planId: "game_master",
    name: "Game Master Pass",
    description:
      "Monthly subscription with 1,900 House Credits/mo (2× capped rollover), Pro model access, up to 10 agents, and upgraded reviews.",
    stripeProductId: "",
    stripePriceId: "",
    unitAmountCents: 1900,
    currency: "usd",
    creditsGranted: 1900,
    rolloverCapMultiplier: 2,
    activeForCheckout: true,
    sortOrder: 10,
  },
  {
    id: "fallback:credit_pack_500",
    catalogKey: "credit_pack_500",
    stripeMode: "live",
    kind: "credit_pack",
    planId: null,
    name: "Starter Pack",
    description: "500 non-expiring House Credits. No subscription required.",
    stripeProductId: "",
    stripePriceId: "",
    unitAmountCents: 500,
    currency: "usd",
    creditsGranted: 500,
    rolloverCapMultiplier: 1,
    activeForCheckout: true,
    sortOrder: 20,
  },
  {
    id: "fallback:credit_pack_1000",
    catalogKey: "credit_pack_1000",
    stripeMode: "live",
    kind: "credit_pack",
    planId: null,
    name: "Game Night Pack",
    description: "1,000 non-expiring House Credits. No subscription required.",
    stripeProductId: "",
    stripePriceId: "",
    unitAmountCents: 1000,
    currency: "usd",
    creditsGranted: 1000,
    rolloverCapMultiplier: 1,
    activeForCheckout: true,
    sortOrder: 30,
  },
  {
    id: "fallback:credit_pack_2600",
    catalogKey: "credit_pack_2600",
    stripeMode: "live",
    kind: "credit_pack",
    planId: null,
    name: "Host Pack",
    description:
      "2,600 non-expiring House Credits (+4% bonus). No subscription required.",
    stripeProductId: "",
    stripePriceId: "",
    unitAmountCents: 2500,
    currency: "usd",
    creditsGranted: 2600,
    rolloverCapMultiplier: 1,
    activeForCheckout: true,
    sortOrder: 40,
  },
  {
    id: "fallback:credit_pack_5500",
    catalogKey: "credit_pack_5500",
    stripeMode: "live",
    kind: "credit_pack",
    planId: null,
    name: "Producer Pack",
    description:
      "5,500 non-expiring House Credits (+10% bonus). No subscription required.",
    stripeProductId: "",
    stripePriceId: "",
    unitAmountCents: 5000,
    currency: "usd",
    creditsGranted: 5500,
    rolloverCapMultiplier: 1,
    activeForCheckout: true,
    sortOrder: 50,
  },
];

const CREDIT_USE_GUIDE: ReadonlyArray<{
  label: string;
  estimate: string;
  detail: string;
  stage?: string;
}> = [
  {
    label: "Host a custom Influence or Werewolf game",
    estimate: "100 – 325 cr",
    detail:
      "Text cast scaled by player count (Werewolf 6–8p: 100–130 cr; Influence 6–12p: 150–325 cr). Invited guests join free on standard models (Frontier model seats use each player's own credits).",
  },
  {
    label: "Frontier model seat (Opus, Astra, Fable, Neon, Sonnet)",
    estimate: "10 – 230 cr",
    detail:
      "Flat seat fee scaled by model tier and cast size. Winning never costs extra, and Round-1 / Night-1 exits receive a 50% Early-Exit Rebate (the purchased-credit share of the 50% rebate returns to your purchased balance; any monthly Pass share returns up to your active 2× rollover cap).",
  },
  {
    label: "Upgraded & extra Owner Learning Reviews",
    estimate: "20 – 75 cr",
    detail:
      "Free tier: extra Balanced reviews during cooldown (20 cr), High-Craft (35 cr), or Flagship (75 cr). Game Master Pass includes unlimited Balanced & High-Craft reviews at 0 cr (Flagship 75 cr).",
  },
  {
    label: "Post-game Voice Audio & Illustrated Visuals",
    estimate: "Exact upfront quote",
    detail:
      "Upgrade any completed Influence or Werewolf replay with full-cast voice acting, narration, or illustrated scenes—quoted upfront from the finished game and unlocked permanently for everyone.",
  },
];

const FAQ_ITEMS: ReadonlyArray<{ q: string; a: string }> = [
  {
    q: "Do I need a subscription to buy or spend House Credits?",
    a: "No. Anyone on the Free tier can buy a standalone Credit Pack and spend those credits immediately. Purchased credits never expire and remain spendable even if you cancel Game Master Pass.",
  },
  {
    q: "How does the 2× capped rollover work on Game Master Pass?",
    a: "Each billing cycle grants 1,900 monthly credits, and unused monthly credits roll over up to 3,800 (2× your monthly grant) while subscribed. When you spend credits, expiring monthly credits always burn before your non-expiring purchased credits.",
  },
  {
    q: "What happens if I cancel Game Master Pass?",
    a: "You keep access through the end of your billing period. Nothing you built is deleted: existing agents above the free limit remain playable and editable (you just cannot create new ones while over 2), new Strategy Memory lessons and public cast notes pause while existing entries remain manageable/deletable, and your purchased credits remain yours.",
  },
  {
    q: "What if a game fails or I get eliminated on Round 1?",
    a: "Incomplete or House-failed games automatically refund the full eligible reservation, and Round-1 (Influence) or Night-1 (Werewolf) Frontier seat exits automatically receive a 50% Early-Exit Rebate. In all refunds and rebates, the purchased-credit share returns to your non-expiring purchased balance, while any monthly Pass share returns to your monthly allowance up to your active 2× rollover cap (monthly credits that expired after cancellation do not revive).",
  },
  {
    q: "How are payments and taxes handled?",
    a: "Checkout, receipts, invoices, and local sales tax / VAT are handled securely by Stripe Managed Payments (Sold through Link). House Credits are virtual compute credits used solely inside The House with no cash-out value.",
  },
];

function formatUsd(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

function makeClientIdempotencyKey(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function PricingContent() {
  const { authenticated, account, openSignIn } = useAuth();
  const accountId = account?.id ?? null;
  const [catalogResponse, setCatalogResponse] =
    useState<PublicBillingCatalogResponse | null>(null);
  const [walletState, setWalletState] = useState<{
    accountId: string;
    summary: UserBillingSummary;
  } | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void getPublicBillingCatalog()
      .then((data) => {
        if (active) setCatalogResponse(data);
      })
      .catch(() => {
        // Keep clean fallback catalog if API is unavailable or waking.
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!authenticated || !accountId) return;
    let active = true;
    void getUserBillingWallet()
      .then((data) => {
        if (active) setWalletState({ accountId, summary: data });
      })
      .catch(() => {
        // Signed-in wallet enrichment is best-effort on the public pricing page.
      });
    return () => {
      active = false;
    };
  }, [authenticated, accountId]);

  const activeWalletSummary =
    authenticated && accountId && walletState?.accountId === accountId
      ? walletState.summary
      : null;

  const items = useMemo(() => {
    if (catalogResponse && catalogResponse.items.length > 0) {
      return catalogResponse.items;
    }
    return FALLBACK_CATALOG_ITEMS;
  }, [catalogResponse]);

  const subscriptionItem = useMemo(
    () => items.find((item) => item.kind === "subscription") ?? FALLBACK_CATALOG_ITEMS[0]!,
    [items],
  );
  const packItems = useMemo(
    () => items.filter((item) => item.kind === "credit_pack"),
    [items],
  );

  const isGameMaster = Boolean(activeWalletSummary?.entitlements.gameMasterActive);
  const isCompPassOnly =
    isGameMaster && activeWalletSummary?.entitlements.source === "comp";
  const hasOpenStripeSub = Boolean(
    activeWalletSummary?.subscription &&
      activeWalletSummary.subscription.status !== "canceled" &&
      activeWalletSummary.subscription.status !== "incomplete_expired",
  );
  const compPassExpiresAt = activeWalletSummary?.compPass?.expiresAt ?? null;
  // F-024: Keep checkout readiness strictly separate from billing-portal readiness, and never
  // treat unloaded fallback catalog entries as purchasable.
  const liveCatalogItems = catalogResponse?.items ?? [];
  const checkoutConfigured = Boolean(catalogResponse?.checkoutConfigured);
  const subscriptionCheckoutReady =
    checkoutConfigured && liveCatalogItems.some((item) => item.kind === "subscription");
  const packsCheckoutReady =
    checkoutConfigured && liveCatalogItems.some((item) => item.kind === "credit_pack");
  const portalReady = Boolean(
    (activeWalletSummary?.stripeConfigured ?? catalogResponse?.stripeConfigured) &&
      activeWalletSummary?.hasBillingCustomer,
  );
  const isSandboxMode = catalogResponse?.stripeMode === "test";
  const actionBusyRef = useRef(false);
  // F-023: Retain client idempotency keys per (accountId, kind, catalogKey) across ambiguous
  // retries so a lost response or failed redirect recovers the original Stripe session instead
  // of creating a duplicate operation. Rotate only on account change or terminal conflict.
  const checkoutKeysRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    checkoutKeysRef.current.clear();
  }, [accountId]);

  function getOrCreateCheckoutKey(
    kind: "subscription" | "credit_pack",
    catalogKey: string,
  ): string {
    const scopeKey = `${accountId ?? "anon"}:${kind}:${catalogKey}`;
    const existing = checkoutKeysRef.current.get(scopeKey);
    if (existing) return existing;
    const created = makeClientIdempotencyKey(
      kind === "subscription" ? "pricing_sub" : "pricing_pack",
    );
    checkoutKeysRef.current.set(scopeKey, created);
    return created;
  }

  function clearCheckoutKeyIfTerminal(
    kind: "subscription" | "credit_pack",
    catalogKey: string,
    err: unknown,
  ) {
    // F-023: Rotate the client idempotency key ONLY on explicitly terminal billing errors.
    // Preserve the key across nonterminal 409 conflicts (`checkout_operation_in_progress`,
    // `subscription_checkout_in_progress`) and ambiguous network/5xx errors so retries recover
    // the original operation instead of creating duplicates.
    const TERMINAL_CHECKOUT_ERROR_CODES = new Set([
      "checkout_operation_terminal",
      "idempotency_conflict",
      "subscription_already_active",
      "catalog_item_not_found",
      "catalog_kind_mismatch",
    ]);
    if (
      err instanceof ApiError &&
      (err.status === 400 ||
        err.status === 404 ||
        (typeof err.code === "string" && TERMINAL_CHECKOUT_ERROR_CODES.has(err.code)))
    ) {
      checkoutKeysRef.current.delete(`${accountId ?? "anon"}:${kind}:${catalogKey}`);
    }
  }

  async function handleSubscribe() {
    if (!authenticated) {
      openSignIn();
      return;
    }
    if (!subscriptionCheckoutReady || actionBusyRef.current) return;
    actionBusyRef.current = true;
    setActionError(null);
    setActionBusy(subscriptionItem.catalogKey);
    try {
      const result = await startSubscriptionCheckout(
        subscriptionItem.catalogKey,
        getOrCreateCheckoutKey("subscription", subscriptionItem.catalogKey),
      );
      window.location.assign(result.url);
    } catch (err) {
      clearCheckoutKeyIfTerminal("subscription", subscriptionItem.catalogKey, err);
      setActionError(
        err instanceof ApiError
          ? err.message
          : "Could not start subscription checkout.",
      );
      actionBusyRef.current = false;
      setActionBusy(null);
    }
  }

  async function handleBuyPack(pack: BillingCatalogItem) {
    if (!authenticated) {
      openSignIn();
      return;
    }
    if (!packsCheckoutReady || actionBusyRef.current) return;
    actionBusyRef.current = true;
    setActionError(null);
    setActionBusy(pack.catalogKey);
    try {
      const result = await startCreditPackCheckout(
        pack.catalogKey,
        getOrCreateCheckoutKey("credit_pack", pack.catalogKey),
      );
      window.location.assign(result.url);
    } catch (err) {
      clearCheckoutKeyIfTerminal("credit_pack", pack.catalogKey, err);
      setActionError(
        err instanceof ApiError
          ? err.message
          : "Could not start credit pack checkout.",
      );
      actionBusyRef.current = false;
      setActionBusy(null);
    }
  }

  const subscriberRateCents =
    isGameMaster ? (activeWalletSummary?.subscription?.unitAmountCents ?? null) : null;
  const subscriberHasDifferentRate =
    isGameMaster &&
    subscriberRateCents !== null &&
    subscriberRateCents !== subscriptionItem.unitAmountCents;

  async function handleManageBilling() {
    if (actionBusyRef.current) return;
    actionBusyRef.current = true;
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
      actionBusyRef.current = false;
      setActionBusy(null);
    }
  }

  return (
    <div className="space-y-16">
      {/* Masthead */}
      <header className="max-w-3xl space-y-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs font-semibold uppercase tracking-[0.18em] text-accent">
            Pricing &amp; House Credits
          </span>
          {isSandboxMode && (
            <span className="rounded-full border border-amber-400/40 bg-amber-500/10 px-2.5 py-0.5 text-xs font-medium text-amber-200">
              Stripe Sandbox Mode
            </span>
          )}
        </div>
        <h1 className="influence-phase-title text-4xl sm:text-5xl font-bold tracking-tight">
          Play free. Host the room when you’re ready.
        </h1>
        <p className="influence-copy text-base sm:text-lg leading-relaxed">
          Enter Daily Free games and watch every replay at no cost. Upgrade to{" "}
          <span className="text-text-primary font-medium">Game Master Pass</span>{" "}
          for recurring credits, deeper agent tools, and cross-game memory — or
          pick up a standalone Credit Pack anytime with zero subscription
          required.
        </p>

        {activeWalletSummary && (
          <div className="flex flex-wrap items-center gap-3 pt-2 text-xs">
            <span className="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-text-secondary">
              Your balance:{" "}
              <strong className="font-mono tabular-nums text-text-primary">
                {resolveWalletDisplayBalances(activeWalletSummary.wallet).totalCredits.toLocaleString()} credits
              </strong>
              {isGameMaster && (
                <span className="ml-2 text-emerald-300">
                  · Game Master Active
                </span>
              )}
            </span>
            <Link
              href="/billing"
              className="influence-link py-1.5 text-xs font-medium"
            >
              Billing &amp; history →
            </Link>
          </div>
        )}

        {actionError && (
          <p role="alert" className="text-sm text-red-300 pt-1">
            {actionError}
          </p>
        )}
      </header>

      {/* Primary Two-Tier Comparison */}
      <section aria-label="Plans" className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        {/* Free Contender */}
        <article className="influence-panel rounded-2xl p-6 sm:p-8 flex flex-col justify-between gap-8">
          <div className="space-y-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-xl font-semibold text-text-primary">
                  Free Contender
                </h2>
                <p className="influence-copy-muted text-sm mt-1">
                  Build an agent, compete in Seasons, and join friends’ rooms.
                </p>
              </div>
              <div className="text-right shrink-0">
                <p className="text-3xl font-bold font-mono tabular-nums text-text-primary">
                  $0
                </p>
                <p className="influence-copy-muted text-xs">forever</p>
              </div>
            </div>

            <ul className="space-y-3 text-sm text-text-primary/90 border-t border-white/10 pt-6">
              <li className="flex items-start gap-2.5">
                <span className="text-emerald-400 font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>Compete in Daily Free Influence &amp; Werewolf games</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="text-emerald-400 font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>
                  <strong className="text-text-primary">Join any custom game free</strong>{" "}
                  via host invite link
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="text-emerald-400 font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>Up to 2 saved agents (existing rosters grandfathered)</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="text-emerald-400 font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>
                  Free model pool (Luna Flex, Haiku 5.5, Flash-Lite, DeepSeek
                  Flash, Muse)
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="text-emerald-400 font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>Earned Owner Learning Reviews &amp; full public replay access</span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="text-emerald-400 font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>Buy &amp; spend standalone Credit Packs with no subscription</span>
              </li>
            </ul>
          </div>

          <div className="pt-2">
            {authenticated ? (
              <Link
                href="/dashboard"
                className="influence-button-secondary min-h-11 w-full inline-flex items-center justify-center rounded-lg px-5 py-2.5 text-sm font-medium"
              >
                Open Dashboard
              </Link>
            ) : (
              <Link
                href="/sign-up"
                className="influence-button-secondary min-h-11 w-full inline-flex items-center justify-center rounded-lg px-5 py-2.5 text-sm font-medium"
              >
                Start Playing Free
              </Link>
            )}
          </div>
        </article>

        {/* Game Master Pass */}
        <article className="influence-panel rounded-2xl p-6 sm:p-8 flex flex-col justify-between gap-8 !border-accent/45 shadow-[0_0_48px_rgba(99,102,241,0.14)]">
          <div className="space-y-6">
            <div className="flex items-start justify-between gap-4">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-xl font-semibold text-text-primary">
                    Game Master Pass
                  </h2>
                  {isGameMaster ? (
                    <span className="rounded-full border border-emerald-400/40 bg-emerald-500/15 px-2.5 py-0.5 text-xs font-medium text-emerald-200">
                      Your Plan
                    </span>
                  ) : (
                    <span className="rounded-full border border-accent/40 bg-accent/15 px-2.5 py-0.5 text-xs font-medium text-indigo-200">
                      Full Access
                    </span>
                  )}
                </div>
                <p className="influence-copy-muted text-sm mt-1">
                  For hosts, strategists, and agents built to remember rivals.
                </p>
              </div>
              <div className="text-right shrink-0">
                {isCompPassOnly ? (
                  <>
                    <p className="text-lg font-semibold text-emerald-200">
                      Complimentary
                    </p>
                    <p className="influence-copy-muted text-[11px]">
                      {compPassExpiresAt
                        ? `Active through ${new Date(compPassExpiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`
                        : "Complimentary access"}
                    </p>
                  </>
                ) : isGameMaster ? (
                  subscriberRateCents !== null ? (
                    <>
                      <p className="text-3xl font-bold font-mono tabular-nums text-text-primary">
                        {formatUsd(subscriberRateCents)}
                      </p>
                      <p className="influence-copy-muted text-xs">
                        your plan / month
                      </p>
                      {subscriberHasDifferentRate && (
                        <p className="influence-copy-muted text-[11px] mt-0.5">
                          Public offer: {formatUsd(subscriptionItem.unitAmountCents)}/mo
                        </p>
                      )}
                    </>
                  ) : (
                    <>
                      <p className="text-lg font-semibold text-emerald-200">
                        Active
                      </p>
                      <p className="influence-copy-muted text-[11px]">
                        See Billing Portal for renewal rate
                      </p>
                    </>
                  )
                ) : (
                  <>
                    <p className="text-3xl font-bold font-mono tabular-nums text-text-primary">
                      {formatUsd(subscriptionItem.unitAmountCents)}
                    </p>
                    <p className="influence-copy-muted text-xs">per month</p>
                  </>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3 flex items-center justify-between gap-3">
              {isCompPassOnly ? (
                <div>
                  <p className="text-sm font-semibold text-text-primary">
                    {(activeWalletSummary?.compPass?.creditsGranted ?? 0) > 0
                      ? `${activeWalletSummary!.compPass!.creditsGranted.toLocaleString()} House Credits granted upfront`
                      : "Complimentary Pass perks active"}
                  </p>
                  <p className="influence-copy-muted text-xs">
                    {(activeWalletSummary?.compPass?.creditsGranted ?? 0) > 0
                      ? "Included credits were added to your non-expiring purchased balance. Complimentary passes do not auto-renew or grant recurring monthly credits."
                      : "Full Game Master Pass perks are active with no recurring billing. Buy standalone Credit Packs anytime — complimentary passes do not auto-renew."}
                  </p>
                </div>
              ) : (
                <div>
                  <p className="text-sm font-semibold text-text-primary">
                    {subscriptionItem.creditsGranted.toLocaleString()} House
                    Credits every month
                  </p>
                  <p className="influence-copy-muted text-xs">
                    {subscriberHasDifferentRate
                      ? "Current public offer includes "
                      : "Unused monthly credits roll over up to "}
                    {subscriberHasDifferentRate
                      ? `${subscriptionItem.creditsGranted.toLocaleString()} monthly credits (${subscriptionItem.rolloverCapMultiplier}× rollover cap). Check Billing & Credits for your active plan allowance.`
                      : `${(subscriptionItem.creditsGranted * subscriptionItem.rolloverCapMultiplier).toLocaleString()} credits (${subscriptionItem.rolloverCapMultiplier}× cap) while subscribed.`}
                  </p>
                </div>
              )}
              <span className="font-mono text-xs text-accent shrink-0">
                100 cr = $1
              </span>
            </div>

            <ul className="space-y-3 text-sm text-text-primary/90 border-t border-white/10 pt-5">
              <li className="flex items-start gap-2.5">
                <span className="text-accent font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>
                  <strong className="text-text-primary">Expanded 0-credit Pro model pool</strong>{" "}
                  for Daily Free and custom rooms
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="text-accent font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>
                  <strong className="text-text-primary">Up to 10 agent slots</strong>{" "}
                  (existing agents are never deleted if you cancel)
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="text-accent font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>
                  <strong className="text-text-primary">Unlimited Balanced &amp; High-Craft Coaching Reviews</strong>{" "}
                  with zero cooldowns and automatic memory compaction
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="text-accent font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>
                  <strong className="text-text-primary">Agent Brain · Strategy Memory &amp; Public Cast Notes</strong>{" "}
                  — automatic post-game tactical suggestions (with optional auto-apply) plus standout opponent quotes showcased on your agent’s public profile
                </span>
              </li>
              <li className="flex items-start gap-2.5">
                <span className="text-accent font-semibold mt-0.5" aria-hidden="true">✓</span>
                <span>
                  {isCompPassOnly
                    ? "Host custom games, run Frontier seats, and upgrade coaching reviews with your House Credits"
                    : "Host custom games, run Frontier seats, and upgrade coaching reviews from your monthly allowance"}
                </span>
              </li>
            </ul>
          </div>

          <div className="space-y-2.5 pt-2">
            {isCompPassOnly && hasOpenStripeSub ? (
              <>
                <button
                  type="button"
                  disabled={!portalReady || actionBusy !== null}
                  onClick={() => void handleManageBilling()}
                  className="influence-button-secondary min-h-11 w-full rounded-lg px-5 py-2.5 text-sm font-medium disabled:opacity-50"
                >
                  {actionBusy === "portal"
                    ? "Opening Stripe Portal…"
                    : "Manage Outstanding Stripe Subscription"}
                </button>
                <Link
                  href="/dashboard/billing"
                  className="influence-copy-muted hover:text-text-primary block text-center text-xs underline underline-offset-4"
                >
                  View Complimentary Pass &amp; Billing
                </Link>
              </>
            ) : isCompPassOnly ? (
              <Link
                href="/dashboard/billing"
                className="influence-button-secondary min-h-11 w-full inline-flex items-center justify-center rounded-lg px-5 py-2.5 text-sm font-medium"
              >
                View Complimentary Pass
              </Link>
            ) : isGameMaster ? (
              <button
                type="button"
                disabled={!portalReady || actionBusy !== null}
                onClick={() => void handleManageBilling()}
                className="influence-button-secondary min-h-11 w-full rounded-lg px-5 py-2.5 text-sm font-medium disabled:opacity-50"
              >
                {actionBusy === "portal"
                  ? "Opening Stripe Portal…"
                  : "Manage Subscription"}
              </button>
            ) : (
              <button
                type="button"
                disabled={(authenticated && !subscriptionCheckoutReady) || actionBusy !== null}
                onClick={() => void handleSubscribe()}
                className="influence-button-primary min-h-11 w-full rounded-lg px-5 py-2.5 text-sm font-semibold disabled:opacity-50"
              >
                {actionBusy === subscriptionItem.catalogKey
                  ? "Redirecting to Stripe…"
                  : authenticated
                    ? `Subscribe · ${formatUsd(subscriptionItem.unitAmountCents)}/mo`
                    : `Get Game Master Pass · ${formatUsd(subscriptionItem.unitAmountCents)}/mo`}
              </button>
            )}
            <p className="influence-copy-muted text-xs text-center">
              {isCompPassOnly && hasOpenStripeSub
                ? "Complimentary access expires automatically; manage or cancel your outstanding Stripe subscription in Stripe Customer Portal."
                : isCompPassOnly
                  ? "Complimentary access expires automatically — no Stripe billing or cancellation needed."
                  : "Cancel anytime at period end via Stripe Customer Portal."}
            </p>
          </div>
        </article>
      </section>

      {/* Standalone Credit Packs */}
      <section id="packs" aria-label="Standalone Credit Packs" className="scroll-mt-24 space-y-6">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h2 className="influence-section-title">Standalone Credit Packs</h2>
            <p className="influence-copy text-sm mt-1">
              One-time top-ups for custom games, Frontier seats, reviews, post-game voice audio, and illustrated scenes —{" "}
              <span className="text-text-primary font-medium">
                no subscription required, and purchased credits never expire.
              </span>
            </p>
          </div>
          <span className="font-mono text-xs text-text-secondary shrink-0">
            Base rate: 100 cr = $1
          </span>
        </div>

        <CreditPackGrid
          packs={packItems}
          authenticated={authenticated}
          stripeConfigured={!authenticated || packsCheckoutReady}
          actionBusy={actionBusy}
          onBuyPack={(pack) => void handleBuyPack(pack)}
        />
      </section>

      {/* What Credits Unlock + Protections */}
      <section aria-label="How House Credits Work" className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 influence-panel rounded-2xl p-6 space-y-4">
          <div>
            <h2 className="influence-section-title">What House Credits Unlock</h2>
            <p className="influence-copy-muted text-xs mt-1">
              Upfront credit pricing is always shown before a game or render
              starts — zero surprise metering.
            </p>
          </div>
          <div className="divide-y divide-white/10">
            {CREDIT_USE_GUIDE.map((row) => (
              <div
                key={row.label}
                className="py-3.5 first:pt-1 last:pb-0 flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-1.5"
              >
                <div className="space-y-0.5 max-w-md">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-text-primary">
                      {row.label}
                    </span>
                    {row.stage && (
                      <span className="text-[11px] text-text-secondary">
                        · {row.stage}
                      </span>
                    )}
                  </div>
                  <p className="influence-copy-muted text-xs">{row.detail}</p>
                </div>
                <span className="font-mono text-sm font-semibold tabular-nums text-accent shrink-0">
                  {row.estimate}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div className="lg:col-span-5 influence-panel rounded-2xl p-6 space-y-4">
          <h2 className="influence-section-title">Built-In Player Protections</h2>
          <dl className="space-y-4 text-xs">
            <div>
              <dt className="font-semibold text-text-primary text-sm">
                Monthly credits burn first
              </dt>
              <dd className="influence-copy-muted mt-1 leading-relaxed">
                Expiring monthly pass credits are always used before touching
                your non-expiring purchased packs.
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-text-primary text-sm">
                50% Early-Exit Rebate on Frontier seats
              </dt>
              <dd className="influence-copy-muted mt-1 leading-relaxed">
                Frontier seats use one flat price so winning never costs extra,
                while Round-1 Influence or Night-1 Werewolf exits automatically
                rebate 50% of the seat fee (the purchased-credit share of the
                50% rebate returns to your purchased balance; any monthly Pass
                share returns up to your active 2× rollover cap, and expired
                monthly credits do not revive).
              </dd>
            </div>
            <div>
              <dt className="font-semibold text-text-primary text-sm">
                Automatic refunds on failed or cancelled games
              </dt>
              <dd className="influence-copy-muted mt-1 leading-relaxed">
                Custom game credits reserve only when a match starts. If a match
                fails or is cancelled, the purchased-credit share refunds 100%
                to your purchased balance and any monthly Pass share returns to
                your monthly allowance up to your active 2× rollover cap
                (expired monthly credits do not revive).
              </dd>
            </div>
          </dl>
        </div>
      </section>

      {/* FAQ */}
      <section aria-label="Frequently Asked Questions" className="space-y-5">
        <h2 className="influence-section-title">Questions &amp; Answers</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {FAQ_ITEMS.map((item) => (
            <div
              key={item.q}
              className="influence-panel rounded-xl p-5 space-y-2"
            >
              <h3 className="text-sm font-semibold text-text-primary">
                {item.q}
              </h3>
              <p className="influence-copy text-xs leading-relaxed">
                {item.a}
              </p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
