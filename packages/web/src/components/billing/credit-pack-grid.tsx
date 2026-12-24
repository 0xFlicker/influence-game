"use client";

import type { BillingCatalogItem } from "@/lib/billing-api";

function formatUsd(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

function shortPackName(item: BillingCatalogItem): string {
  return item.name
    .replace(/^The House\s+[—-]\s+/i, "")
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(/\s+Credit\s+Pack$/i, "")
    .replace(/\s+Pack$/i, "")
    .trim();
}

function packBonusDetails(item: BillingCatalogItem): {
  bonusCredits: number;
  bonusPct: number;
  isBestValue: boolean;
} {
  const baseCredits = item.unitAmountCents;
  const bonusCredits = Math.max(0, item.creditsGranted - baseCredits);
  const bonusPct =
    baseCredits > 0 && bonusCredits > 0
      ? Math.round((bonusCredits / baseCredits) * 100)
      : 0;
  return {
    bonusCredits,
    bonusPct,
    isBestValue: bonusPct >= 10,
  };
}

function packSubtitle(item: BillingCatalogItem): string {
  switch (item.catalogKey) {
    case "credit_pack_500":
      return "Quick top-up for a few custom games or Frontier seats.";
    case "credit_pack_1000":
      return "Great for a weekend of custom lobbies and reviews.";
    case "credit_pack_2600":
      return "Built for regular hosts and scene upgrades.";
    case "credit_pack_5500":
      return "Maximum credit value for heavy hosts and post-game scenes & voice audio.";
    default:
      return "One-time credit top-up.";
  }
}

export interface CreditPackGridProps {
  packs: ReadonlyArray<BillingCatalogItem>;
  authenticated: boolean;
  stripeConfigured: boolean;
  actionBusy: string | null;
  onBuyPack: (pack: BillingCatalogItem) => void;
}

export function CreditPackGrid({
  packs,
  authenticated,
  stripeConfigured,
  actionBusy,
  onBuyPack,
}: CreditPackGridProps) {
  if (packs.length === 0) return null;

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      {packs.map((pack) => {
        const { bonusCredits, bonusPct, isBestValue } = packBonusDetails(pack);
        const name = shortPackName(pack);
        const busy = actionBusy === pack.catalogKey;

        return (
          <article
            key={pack.id}
            className={`influence-panel rounded-xl p-5 flex flex-col justify-between gap-5 ${
              isBestValue
                ? "border border-emerald-400/45 shadow-[0_0_32px_rgba(52,211,153,0.10)]"
                : bonusPct > 0
                  ? "border border-emerald-400/25"
                  : ""
            }`}
          >
            <div className="space-y-4">
              {/* Top row: Pack Name + Price */}
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-base font-semibold text-text-primary">
                      {name}
                    </h3>
                    {isBestValue && (
                      <span className="rounded-full bg-emerald-500/15 border border-emerald-400/40 px-2 py-0.5 text-[11px] font-semibold text-emerald-200">
                        Best value
                      </span>
                    )}
                  </div>
                </div>
                <span className="font-mono text-lg font-bold tabular-nums text-text-primary">
                  {formatUsd(pack.unitAmountCents)}
                </span>
              </div>

              {/* Hero credit count */}
              <div className="space-y-2">
                <div className="flex items-baseline gap-1.5">
                  <span className="font-mono text-3xl font-bold tabular-nums text-text-primary tracking-tight">
                    {pack.creditsGranted.toLocaleString()}
                  </span>
                  <span className="text-xs font-medium text-text-secondary">
                    credits
                  </span>
                </div>

                {/* Prominent bonus callout vs standard rate */}
                {bonusPct > 0 ? (
                  <div className="rounded-lg border border-emerald-400/35 bg-emerald-500/10 px-3 py-2 space-y-0.5">
                    <p className="text-sm font-bold text-emerald-300 font-mono tabular-nums">
                      +{bonusPct}% BONUS CREDITS
                    </p>
                    <p className="text-xs text-emerald-100/85">
                      Includes{" "}
                      <span className="font-mono font-semibold">
                        +{bonusCredits.toLocaleString()}
                      </span>{" "}
                      free credits
                    </p>
                  </div>
                ) : (
                  <p className="text-xs text-text-secondary leading-relaxed min-h-[3.25rem]">
                    {packSubtitle(pack)}
                  </p>
                )}

                {bonusPct > 0 && (
                  <p className="text-xs text-text-secondary leading-relaxed">
                    {packSubtitle(pack)}
                  </p>
                )}
              </div>
            </div>

            <button
              type="button"
              disabled={!stripeConfigured || actionBusy !== null}
              onClick={() => onBuyPack(pack)}
              className={`${
                isBestValue
                  ? "influence-button-primary font-semibold"
                  : "influence-button-secondary font-medium"
              } min-h-11 w-full rounded-lg px-4 py-2 text-xs disabled:opacity-50`}
            >
              {busy
                ? "Redirecting…"
                : authenticated
                  ? `Buy ${pack.creditsGranted.toLocaleString()} Credits`
                  : `Sign in to buy · ${formatUsd(pack.unitAmountCents)}`}
            </button>
          </article>
        );
      })}
    </div>
  );
}
