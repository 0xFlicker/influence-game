"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import {
  formatLedgerBalanceAfter,
  formatLedgerSplitDeltas,
  grantAdminAccountCredits,
  grantAdminCompPass,
  resolveWalletDisplayBalances,
  revokeAdminCompPass,
  type UserBillingSummary,
} from "@/lib/billing-api";

const MAX_SUPPORT_GRANT_CREDITS = 1_000_000;
const MAX_COMP_PASS_MONTHS = 36;
const DEFAULT_COMP_MONTHLY_CREDITS = 1_900;
const COMP_MONTH_PRESETS = [1, 3, 6, 12] as const;

function parseWholeCredits(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_SUPPORT_GRANT_CREDITS) {
    return null;
  }
  return parsed;
}

function parseCompMonths(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_COMP_PASS_MONTHS) {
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
  const comp = summary.compPass ?? null;
  if (summary.entitlements.gameMasterActive) {
    if (summary.entitlements.source === "comp" && comp) {
      return {
        label: `Complimentary Pass (until ${formatShortDate(comp.expiresAt)})`,
        tone: "border-indigo-400/40 bg-indigo-500/15 text-indigo-200",
      };
    }
    if (sub?.cancelAtPeriodEnd || sub?.cancelAt) {
      return {
        label: comp
          ? `Game Master Pass (canceling · comp until ${formatShortDate(comp.expiresAt)})`
          : "Game Master Pass (canceling)",
        tone: "border-amber-400/40 bg-amber-500/15 text-amber-200",
      };
    }
    return {
      label: comp
        ? `Game Master Pass (Stripe + comp until ${formatShortDate(comp.expiresAt)})`
        : "Game Master Pass (active)",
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

  const [compMonths, setCompMonths] = useState("1");
  const [compIncludeCredits, setCompIncludeCredits] = useState(true);
  const [compReason, setCompReason] = useState("");
  const [compAction, setCompAction] = useState<"grant" | "revoke" | null>(null);
  const [compError, setCompError] = useState("");
  const [compNotice, setCompNotice] = useState("");
  const pendingCompRef = useRef<{ signature: string; actionId: string } | null>(null);
  const compMutationRef = useRef(false);

  const [revokeTargetPassId, setRevokeTargetPassId] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const [revokeError, setRevokeError] = useState("");

  const compLocked = compAction !== null || loading;
  const currentActiveCompPassId = summary?.activeCompPassId ?? null;

  // Clear pending idempotency keys when switching to a different account.
  useEffect(() => {
    pendingGrantRef.current = null;
    pendingCompRef.current = null;
    setRevokeTargetPassId(null);
    setRevokeReason("");
    setRevokeError("");
  }, [userId]);

  // F-010: If the active comp pass changes while a revoke confirmation is open (e.g. replacement
  // pass B appears after a refresh or 409), close and clear the stale confirmation immediately.
  useEffect(() => {
    if (revokeTargetPassId && currentActiveCompPassId !== revokeTargetPassId) {
      setRevokeTargetPassId(null);
      setRevokeReason("");
    }
  }, [currentActiveCompPassId, revokeTargetPassId]);

  async function handleGrantCompPass(event: React.FormEvent) {
    event.preventDefault();
    if (compMutationRef.current || compLocked) return;
    const months = parseCompMonths(compMonths);
    const reason = compReason.trim();
    if (months === null) {
      setCompError(
        `Enter a whole number of months between 1 and ${MAX_COMP_PASS_MONTHS}.`,
      );
      return;
    }
    if (!reason) {
      setCompError("Enter an internal audit reason for this complimentary pass.");
      return;
    }
    const credits = compIncludeCredits ? months * DEFAULT_COMP_MONTHLY_CREDITS : 0;
    compMutationRef.current = true;
    setCompAction("grant");
    setCompError("");
    setRevokeError("");
    setCompNotice("");
    const signature = `${userId}:${months}:${credits}:${reason}`;
    let actionId: string;
    if (pendingCompRef.current?.signature === signature) {
      actionId = pendingCompRef.current.actionId;
    } else {
      actionId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? `ui-comp-${crypto.randomUUID()}`
          : `ui-comp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      pendingCompRef.current = { signature, actionId };
    }
    try {
      const res = await grantAdminCompPass({
        actionId,
        userId,
        months,
        credits,
        reason,
      });
      pendingCompRef.current = null;
      setCompReason("");
      const creditNote =
        credits > 0 ? ` + ${credits.toLocaleString()} purchased cr` : " (perks only)";
      if (res.applied) {
        setCompNotice(
          `Granted ${months}-month Complimentary Pass${creditNote} — active through ${formatShortDate(res.compPass.expiresAt)}.`,
        );
      } else if (res.adminCompPass?.revokedAt) {
        setCompNotice(
          `That previous grant request was already applied and later revoked on ${formatShortDate(res.adminCompPass.revokedAt)}. Submit again to create a new grant.`,
        );
      } else if (Date.parse(res.compPass.expiresAt) <= Date.now()) {
        setCompNotice(
          `That previous grant request was already applied and expired on ${formatShortDate(res.compPass.expiresAt)}. Submit again to create a new grant.`,
        );
      } else {
        setCompNotice(
          `Complimentary Pass grant was already applied (active through ${formatShortDate(res.compPass.expiresAt)}).`,
        );
      }
      await onRefresh();
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        (cause.status === 400 || cause.status === 404 || cause.status === 409)
      ) {
        pendingCompRef.current = null;
        setCompError(cause.message);
      } else {
        setCompError(
          cause instanceof Error
            ? `${cause.message} Retrying with the same inputs will safely reuse this request ID.`
            : "Could not grant complimentary pass. Retrying with the same inputs will safely reuse this request ID.",
        );
      }
    } finally {
      compMutationRef.current = false;
      setCompAction(null);
    }
  }

  async function handleRevokeCompPass(event: React.FormEvent) {
    event.preventDefault();
    if (compMutationRef.current || compLocked) return;
    // F-010: Always submit the exact pass ID captured when the operator opened confirmation.
    const expectedCompPassId = revokeTargetPassId;
    if (!expectedCompPassId || expectedCompPassId !== currentActiveCompPassId) {
      setRevokeTargetPassId(null);
      setRevokeReason("");
      setRevokeError("The active complimentary pass changed. Refresh and confirm again before revoking.");
      return;
    }
    const reason = revokeReason.trim();
    if (!reason) {
      setRevokeError("Enter an internal audit reason to revoke the complimentary pass.");
      return;
    }
    compMutationRef.current = true;
    setCompAction("revoke");
    setRevokeError("");
    setCompError("");
    setCompNotice("");
    try {
      const res = await revokeAdminCompPass({
        userId,
        expectedCompPassId,
        reason,
      });
      // F-004: Clear any retained ambiguous grant key after revocation so a deliberate
      // replacement grant with identical inputs always receives a fresh action ID.
      pendingCompRef.current = null;
      setRevokeTargetPassId(null);
      setRevokeReason("");
      setCompNotice(
        res.revokedCount > 0
          ? `Revoked complimentary Game Master Pass access immediately (${res.revokedCount} active grant${res.revokedCount === 1 ? "" : "s"}). Previously granted purchased credits remain.`
          : "No active complimentary pass remained to revoke.",
      );
      await onRefresh();
    } catch (cause) {
      setRevokeError(
        cause instanceof Error ? cause.message : "Could not revoke complimentary pass.",
      );
      if (cause instanceof ApiError && cause.status === 409) {
        setRevokeTargetPassId(null);
        setRevokeReason("");
        await onRefresh();
      }
    } finally {
      compMutationRef.current = false;
      setCompAction(null);
    }
  }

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
          onClick={() => {
            // F-009: Preserve pendingCompRef across manual refresh so retrying an ambiguous
            // grant after a failed or racy refresh still reuses the original actionId.
            void onRefresh();
          }}
          disabled={loading || compAction !== null}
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
                {summary.entitlements.source === "stripe" && summary.subscription?.currentPeriodEnd
                  ? `Renews/ends ${formatShortDate(summary.subscription.currentPeriodEnd)}`
                  : summary.compPass?.expiresAt
                    ? `Comp until ${formatShortDate(summary.compPass.expiresAt)}`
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

          {canGrant && (
            <div className="rounded-lg border border-indigo-400/20 bg-indigo-500/[0.04] p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-wider text-indigo-200/85">
                    Complimentary Game Master Pass (No Card Required)
                  </div>
                  <p className="text-[11px] text-white/50 mt-0.5">
                    Unlocks 10 agent slots, Pro models, unlimited coaching reviews, and Agent Brain. Stacks onto any active comp pass end date.
                  </p>
                </div>
                {summary.compPass && currentActiveCompPassId && revokeTargetPassId !== currentActiveCompPassId && (
                  <button
                    type="button"
                    disabled={compLocked}
                    onClick={() => {
                      setRevokeTargetPassId(currentActiveCompPassId);
                      setRevokeReason("");
                      setRevokeError("");
                    }}
                    className="rounded-lg border border-red-400/35 bg-red-500/10 px-2.5 py-1 text-xs font-medium text-red-200 hover:bg-red-500/20 disabled:opacity-40"
                  >
                    Revoke Comp Pass
                  </button>
                )}
              </div>

              {summary.compPass && (
                <div className="rounded-md border border-indigo-400/25 bg-black/25 px-3 py-2 text-xs text-indigo-100 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Active through <strong>{formatShortDate(summary.compPass.expiresAt)}</strong>{" "}
                    <span className="text-white/55">
                      (latest grant: {summary.compPass.months} mo
                      {summary.compPass.creditsGranted > 0
                        ? ` · +${summary.compPass.creditsGranted.toLocaleString()} cr`
                        : " · perks only"}
                      )
                    </span>
                  </span>
                </div>
              )}

              {revokeTargetPassId && summary.compPass && currentActiveCompPassId === revokeTargetPassId && (
                <form
                  onSubmit={(e) => void handleRevokeCompPass(e)}
                  className="rounded-md border border-red-400/30 bg-red-500/[0.07] p-3 space-y-2"
                >
                  <p className="text-xs text-red-100">
                    Revokes complimentary Game Master Pass access immediately. Previously granted purchased credits remain in the wallet.
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      maxLength={500}
                      aria-label="Internal comp pass revoke reason"
                      placeholder="Internal audit reason for revoking"
                      value={revokeReason}
                      onChange={(e) => setRevokeReason(e.target.value)}
                      disabled={compLocked}
                      className="min-w-[200px] flex-1 rounded-lg border border-white/15 bg-black/30 px-3 py-1.5 text-xs text-white placeholder:text-white/35 focus:border-white/40 focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={compLocked || !revokeReason.trim()}
                      className="rounded-lg border border-red-400/40 bg-red-500/20 px-3 py-1.5 text-xs font-medium text-red-100 hover:bg-red-500/30 disabled:opacity-40"
                    >
                      {compAction === "revoke" ? "Revoking…" : "Confirm revoke"}
                    </button>
                    <button
                      type="button"
                      disabled={compLocked}
                      onClick={() => {
                        setRevokeTargetPassId(null);
                        setRevokeReason("");
                        setRevokeError("");
                      }}
                      className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs text-white/75 hover:bg-white/10 disabled:opacity-40"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}
              {revokeError && (
                <p role="alert" className="text-xs text-red-300">
                  {revokeError}
                </p>
              )}

              <form onSubmit={(e) => void handleGrantCompPass(e)} className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex items-center gap-1">
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      aria-label="Complimentary pass months"
                      placeholder="Months"
                      value={compMonths}
                      onChange={(e) => setCompMonths(e.target.value)}
                      disabled={compLocked}
                      className="w-20 rounded-lg border border-white/15 bg-black/30 px-2.5 py-1.5 text-sm font-mono text-white placeholder:text-white/35 focus:border-white/40 focus:outline-none"
                    />
                    <span className="text-xs text-white/55 pr-1">mo</span>
                    {COMP_MONTH_PRESETS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        disabled={compLocked}
                        onClick={() => setCompMonths(String(preset))}
                        className={`rounded-md border px-2 py-1 text-[11px] font-mono transition-colors ${
                          compMonths.trim() === String(preset)
                            ? "border-indigo-400/50 bg-indigo-500/25 text-indigo-100"
                            : "border-white/15 bg-white/5 text-white/65 hover:text-white"
                        }`}
                      >
                        {preset}m
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    maxLength={500}
                    aria-label="Internal comp pass audit reason"
                    placeholder="Internal audit reason (e.g. creator promo, beta tester)"
                    value={compReason}
                    onChange={(e) => setCompReason(e.target.value)}
                    disabled={compLocked}
                    className="min-w-[200px] flex-1 rounded-lg border border-white/15 bg-black/30 px-3 py-1.5 text-sm text-white placeholder:text-white/35 focus:border-white/40 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={compLocked || parseCompMonths(compMonths) === null || !compReason.trim()}
                    className="rounded-lg border border-indigo-400/45 bg-indigo-500/20 px-3.5 py-1.5 text-xs font-medium text-indigo-100 hover:bg-indigo-500/30 disabled:opacity-40"
                  >
                    {compAction === "grant"
                      ? "Granting…"
                      : summary.compPass
                        ? "Extend Comp Pass"
                        : "Grant Comp Pass"}
                  </button>
                </div>

                <label className="inline-flex items-center gap-2 text-xs text-white/75 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={compIncludeCredits}
                    onChange={(e) => setCompIncludeCredits(e.target.checked)}
                    disabled={compLocked}
                    className="h-3.5 w-3.5 rounded border-white/30 bg-black/40 accent-indigo-400"
                  />
                  <span>
                    Include Pass credits ({DEFAULT_COMP_MONTHLY_CREDITS.toLocaleString()} cr/mo
                    {(() => {
                      const parsed = parseCompMonths(compMonths);
                      return parsed !== null
                        ? ` = +${(parsed * DEFAULT_COMP_MONTHLY_CREDITS).toLocaleString()} purchased cr upfront`
                        : "";
                    })()}
                    )
                  </span>
                </label>

                {compNotice && (
                  <p role="status" className="text-xs text-emerald-300">
                    {compNotice}
                  </p>
                )}
                {compError && (
                  <p role="alert" className="text-xs text-red-300">
                    {compError}
                  </p>
                )}
              </form>

              {summary.adminCompPasses && summary.adminCompPasses.length > 0 && (
                <div className="pt-2 border-t border-white/10 space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-white/45">
                    Comp Pass History ({summary.adminCompPasses.length})
                  </div>
                  <div className="space-y-1">
                    {summary.adminCompPasses.slice(0, 5).map((item) => {
                      const expired = Date.parse(item.expiresAt) <= Date.now();
                      const statusText = item.revokedAt
                        ? `Revoked ${formatShortDate(item.revokedAt)}`
                        : expired
                          ? `Expired ${formatShortDate(item.expiresAt)}`
                          : `Active until ${formatShortDate(item.expiresAt)}`;
                      return (
                        <div
                          key={item.id}
                          className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-white/65"
                        >
                          <span>
                            <span className="font-mono text-white/85">
                              {item.months} mo
                              {item.creditsGranted > 0
                                ? ` · +${item.creditsGranted.toLocaleString()} cr`
                                : ""}
                            </span>{" "}
                            · {item.reason}
                            {item.revokedReason ? ` (revoked: ${item.revokedReason})` : ""}
                          </span>
                          <span className="font-mono text-white/50">{statusText}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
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
                      const deltas = formatLedgerSplitDeltas(entry);
                      return (
                        <tr key={entry.id}>
                          <td className="py-1.5 pr-3 whitespace-nowrap text-white/55">
                            {formatShortDate(entry.createdAt)}
                          </td>
                          <td className="py-1.5 pr-3">{entry.description}</td>
                          <td className="py-1.5 pr-3 text-right font-mono tabular-nums">
                            {deltas.monthly}
                          </td>
                          <td className="py-1.5 pr-3 text-right font-mono tabular-nums">
                            {deltas.purchased}
                          </td>
                          <td className="py-1.5 text-right font-mono tabular-nums text-white/70">
                            {formatLedgerBalanceAfter(entry)}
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
