"use client";
import { useEffect, useId, useRef, useState } from "react";
import { analyticsMode } from "@/lib/analytics-policy";
import { loadAnalyticsConsent, saveAnalyticsChoice, useAnalyticsConsent } from "@/lib/analytics-consent";

export function AnalyticsPreference({ banner = false }: { banner?: boolean }) {
  const consent = useAnalyticsConsent();
  const [error, setError] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(!banner);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const customizeId = useId();
  const detailsId = useId();
  const [draft, setDraft] = useState<{ analytics: boolean; advertising: boolean } | null>(null);
  const bannerRef = useRef<HTMLElement>(null);
  const analytics = draft?.analytics ?? consent.analytics;
  const advertising = !consent.gpc && (draft?.advertising ?? consent.advertising);
  useEffect(() => { void loadAnalyticsConsent(); }, []);
  const complete = consent.choice?.advertising !== undefined;
  const optOutRegion = consent.ready && analyticsMode(consent.country) === "opt-out";
  // Opt-out regions (US & Rest of World) use the footer Tracking preferences link instead of a bottom banner.
  const hidden = banner && !error && (complete || optOutRegion);
  const bannerVisible = banner && consent.ready && !hidden;

  useEffect(() => {
    if (!banner || typeof document === "undefined") return;
    const root = document.documentElement;
    const clear = () => {
      root.style.removeProperty("--consent-banner-height");
    };
    if (!bannerVisible) {
      clear();
      return;
    }
    const el = bannerRef.current;
    if (!el) {
      clear();
      return;
    }
    const sync = () => {
      const height = Math.ceil(el.getBoundingClientRect().height || el.offsetHeight || 0);
      root.style.setProperty("--consent-banner-height", `${height}px`);
    };
    sync();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", sync);
      return () => {
        window.removeEventListener("resize", sync);
        clear();
      };
    }
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    window.addEventListener("resize", sync);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", sync);
      clear();
    };
  }, [banner, bannerVisible, customizeOpen, detailsOpen]);

  if (!consent.ready) return null;
  const focus = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-primary";
  const primaryButton = `influence-button-primary min-h-11 rounded-lg px-3 py-2 text-xs sm:text-sm ${focus}`;
  const secondaryButton = `influence-button-secondary min-h-11 rounded-lg px-3 py-2 text-xs sm:text-sm ${focus}`;
  if (hidden) return null;
  const choose = (nextAnalytics: boolean, nextAdvertising: boolean) => {
    const saved = saveAnalyticsChoice({
      analytics: nextAnalytics,
      advertising: consent.gpc ? false : nextAdvertising,
    });
    setError(!saved);
    if (saved) setDraft(null);
  };
  const showControls = !banner || customizeOpen;
  return <section ref={banner ? bannerRef : undefined} aria-label="Tracking preferences" data-analytics-private className={banner
    ? "fixed bottom-0 left-0 right-0 z-50 max-h-[100dvh] overflow-y-auto border-t border-border-strong bg-surface-raised px-4 py-3 text-text-primary shadow-2xl"
    : "text-text-primary"}>
    <div className={`grid gap-x-8 gap-y-2 ${banner ? "lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center" : ""}`}>
      <div className="min-w-0">
        <h2 className="sr-only">Cookies &amp; tracking</h2>
        <p className="text-sm leading-snug text-text-secondary">
          {banner
            ? "We use essential cookies to run The House, plus optional analytics and advertising measurement to improve the site and games."
            : "Essential cookies stay on. Manage optional product analytics and advertising measurement independently below."}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-x-4 text-xs">
          {banner && (
            <button
              type="button"
              aria-expanded={customizeOpen}
              aria-controls={customizeId}
              className={`flex min-h-8 items-center gap-1.5 ${focus}`}
              onClick={() => setCustomizeOpen(value => !value)}
            >
              <span aria-hidden="true">{customizeOpen ? "▾" : "▸"}</span>
              <span className="underline underline-offset-4">Customize</span>
            </button>
          )}
          <button
            type="button"
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            className={`flex min-h-8 items-center gap-1.5 ${focus}`}
            onClick={() => setDetailsOpen(value => !value)}
          >
            <span aria-hidden="true">{detailsOpen ? "▾" : "▸"}</span>
            <span className="underline underline-offset-4">Purpose details</span>
          </button>
          <a className={`flex min-h-8 items-center underline underline-offset-4 ${focus}`} href="/privacy#analytics">Privacy policy</a>
        </div>
        {consent.gpc && (
          <p className="mt-1 text-xs text-text-secondary">
            Your browser&rsquo;s Global Privacy Control signal disables advertising measurement.
          </p>
        )}
      </div>

      <div className={`flex flex-wrap items-center gap-2 ${banner ? "sticky bottom-0 bg-surface-raised lg:static" : ""}`}>
        <button type="button" className={primaryButton} onClick={() => choose(true, !consent.gpc)}>Accept all</button>
        <button type="button" className={secondaryButton} onClick={() => choose(false, false)}>Reject optional</button>
        {showControls && (
          <button type="button" className={secondaryButton} onClick={() => choose(analytics, advertising)}>Save choices</button>
        )}
      </div>

      {showControls && (
        <div id={customizeId} className="lg:col-span-full">
          <fieldset className="mt-1 flex flex-wrap gap-x-6 gap-y-1 text-sm">
            <legend className="sr-only">Optional tracking purposes</legend>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 leading-snug">
              <input
                className={`h-4 w-4 shrink-0 [color-scheme:dark] accent-[rgb(var(--accent-rgb))] ${focus}`}
                type="checkbox"
                aria-label="Product analytics and diagnostics"
                checked={analytics}
                onChange={event => setDraft({ analytics: event.target.checked, advertising })}
              />
              Product analytics
            </label>
            <label className={`flex min-h-11 items-center gap-2 leading-snug ${consent.gpc ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}>
              <input
                className={`h-4 w-4 shrink-0 [color-scheme:dark] accent-[rgb(var(--accent-rgb))] ${focus}`}
                type="checkbox"
                aria-label="Advertising measurement"
                checked={advertising}
                disabled={consent.gpc}
                onChange={event => setDraft({ analytics, advertising: event.target.checked })}
              />
              Advertising measurement
            </label>
          </fieldset>
        </div>
      )}

      <div id={detailsId} hidden={!detailsOpen} className="max-h-[25dvh] space-y-2 overflow-y-auto border-t border-border-strong py-2 text-sm leading-snug lg:col-span-full" tabIndex={detailsOpen ? 0 : undefined}>
        <p><strong>Essential functionality — always active.</strong> Sign-in, security, and remembering your preferences.</p>
        <p><strong>Product analytics and diagnostics.</strong> PostHog usage analytics, click heatmaps, performance and error reports, and session recordings (with inputs and sensitive fields masked) help improve The House. In opt-in regions prior to your choice, we use privacy-preserving cookieless aggregate measurement with no browser storage.</p>
        <p><strong>Advertising measurement.</strong> Campaign attribution and conversion delivery to Meta, Google, TikTok, and X measure which ads lead to signups, agent readiness, and season entry.</p>
      </div>

      {error && <p role="alert" className="text-sm lg:col-span-full">Your choices apply for this visit but could not be saved in this browser.</p>}
    </div>
  </section>;
}
