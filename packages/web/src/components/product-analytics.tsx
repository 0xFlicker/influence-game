"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { useRuntimeConfig } from "@/lib/runtime-config";
import {
  analyticsExcludedPath,
  capturePage,
  captureProductEvent,
  initializeAnalytics,
  recordBrowserSession,
  recordingAllowedPath,
  setAnalyticsIdentity,
  suspendAnalytics,
} from "@/lib/product-analytics";
import { getAnalyticsConsent, loadAnalyticsConsent, setAccountAnalyticsAllowed, useAnalyticsConsent } from "@/lib/analytics-consent";
import { bindCampaignAccount, clearCampaignAttribution, observeLandingCampaignTouch, retainCampaignTouch } from "@/lib/campaign-attribution";
import { removeShareOpenTicket } from "@/lib/share-attribution";
import { AnalyticsPreference } from "./analytics-preference";

export function ProductAnalytics() {
  const pathname = usePathname();
  const config = useRuntimeConfig();
  const consent = useAnalyticsConsent();
  const { ready, authenticated, account, tokenClaims = null, ensureHydrated } = useAuth();
  const ensureHydratedRef = useRef(ensureHydrated);
  ensureHydratedRef.current = ensureHydrated;
  const deferredAuthenticated = authenticated && !account;
  const roles = account?.roles ?? (authenticated ? tokenClaims?.roles : undefined) ?? [];
  const internal = Boolean(
    account?.isAdmin
    || roles.some(role => ["admin", "sysop", "producer"].includes(role))
    || (authenticated && tokenClaims?.permissions.includes("view_admin")),
  );
  const privateRoute = analyticsExcludedPath(pathname);
  useEffect(() => { void loadAnalyticsConsent(); }, []);
  useEffect(() => {
    if (!privateRoute && typeof location !== "undefined") observeLandingCampaignTouch(location.search);
  }, [pathname, privateRoute]);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const work = useRef<Promise<void>>(Promise.resolve());
  const lastAccount = useRef<string | null | undefined>(undefined);
  const lastChoiceRevision = useRef(0);
  const pendingDeferredChoiceRevision = useRef<number | null>(null);
  const accountPreferenceVersion = useRef<string | undefined>(undefined);
  const lastPageCapture = useRef<string | null>(null);
  useEffect(() => {
    const keepBufferedExceptions = !internal && !privateRoute && !deferredAuthenticated && (!consent.ready || consent.analytics || consent.cookieless);
    suspendAnalytics({ keepBufferedExceptions });
    if (!consent.ready) return;
    if (!authenticated) {
      pendingDeferredChoiceRevision.current = null;
    } else if (ready && deferredAuthenticated && lastChoiceRevision.current !== consent.choiceRevision) {
      pendingDeferredChoiceRevision.current = consent.choiceRevision;
      void ensureHydratedRef.current?.();
    }
    const publicId = ready && !deferredAuthenticated ? (account?.publicId ?? null) : null;
    const hasPendingDeferredChoice =
      Boolean(publicId)
      && pendingDeferredChoiceRevision.current !== null
      && pendingDeferredChoiceRevision.current === consent.choiceRevision;
    if (ready && !deferredAuthenticated && lastAccount.current !== publicId) {
      if (lastAccount.current) clearCampaignAttribution();
      bindCampaignAccount(publicId, false);
      lastAccount.current = publicId;
      accountPreferenceVersion.current = undefined;
      setAccountAnalyticsAllowed(null);
      if (!hasPendingDeferredChoice) {
        lastChoiceRevision.current = consent.choiceRevision;
        pendingDeferredChoiceRevision.current = null;
      }
    }
    const explicitChoice = ready && !deferredAuthenticated && lastChoiceRevision.current !== consent.choiceRevision;
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const retry = () => {
      if (!active) return;
      suspendAnalytics();
      retryTimer = setTimeout(() => setRetryAttempt(value => value + 1), Math.min(30_000, 1000 * 2 ** Math.min(retryAttempt, 5)));
    };
    // Serialize preference writes; a slow allow request cannot land after withdrawal.
    work.current = work.current.then(async () => {
      if (!active) return;
      const api = await import("@/lib/api");
      if (!active) return;
      const token = api.getAuthToken();
      const refreshBacked = api.hasAuthRefreshHint?.() === true;
      // Wait for auth hydration whenever a session token or refresh-backed cookie
      // exists — including deferred passive-route sessions — so staff accounts
      // and saved account preferences resolve before optional tracking runs.
      if ((!ready && (token || refreshBacked)) || deferredAuthenticated) return;
      if (ready && publicId && token) {
        const result = await api.retainCampaignAttribution(explicitChoice, accountPreferenceVersion.current);
        if (!active || api.getAuthToken() !== token) return;
        accountPreferenceVersion.current = result.version;
        lastChoiceRevision.current = consent.choiceRevision;
        pendingDeferredChoiceRevision.current = null;
        setAccountAnalyticsAllowed(result.analytics, result.advertising);
      }
      if ((!publicId || token) && !internal && !privateRoute) {
        await api.recordCurrentShareLinkOpen();
      } else {
        removeShareOpenTicket();
      }
      const currentConsent = getAnalyticsConsent();
      if (active && (!publicId || token) && !internal && !privateRoute && location.hostname === "thehouse.game" && (currentConsent.analytics || currentConsent.advertising)) {
        bindCampaignAccount(publicId);
        retainCampaignTouch(location.search);
        if (ready && publicId) {
          const result = await api.retainCampaignAttribution(false, accountPreferenceVersion.current);
          if (!active || api.getAuthToken() !== token) return;
          accountPreferenceVersion.current = result.version;
          setAccountAnalyticsAllowed(result.analytics, result.advertising);
        }
      }
      const effective = getAnalyticsConsent();
      if (!active || (publicId && !token) || !config.ready || !config.POSTHOG_PROJECT_TOKEN ||
        location.hostname !== "thehouse.game" || (!effective.analytics && !effective.cookieless) || internal || privateRoute) return;
      if (effective.analytics) bindCampaignAccount(publicId);
      const initialized = await initializeAnalytics(config.POSTHOG_PROJECT_TOKEN, "https://k.thehouse.game");
      const afterInit = getAnalyticsConsent();
      if (!active || api.getAuthToken() !== token || (!afterInit.analytics && !afterInit.cookieless)) return;
      if (!initialized || !setAnalyticsIdentity(afterInit.analytics ? publicId : null, false)) { retry(); return; }
      const shareEvent = afterInit.analytics ? api.takeShareLinkOpenEvent() : undefined;
      if (shareEvent) captureProductEvent("share_link_opened", shareEvent.properties, shareEvent.timestamp);
      const pageKey = `${pathname}:${afterInit.analytics ? "full" : "cookieless"}`;
      if (lastPageCapture.current !== pageKey) {
        lastPageCapture.current = pageKey;
        capturePage(pathname);
      }
      if (active && afterInit.recordings) recordBrowserSession(recordingAllowedPath(pathname));
    }).catch(() => {
      // A failed preference sync cannot authorize optional tracking.
      retry();
      console.warn("[Analytics] Account preference sync unavailable; tracking remains stopped");
    });
    return () => { active = false; clearTimeout(retryTimer); recordBrowserSession(false); };
  }, [ready, authenticated, deferredAuthenticated, config.ready, config.POSTHOG_PROJECT_TOKEN, pathname, account?.publicId, internal, privateRoute,
    consent.ready, consent.analytics, consent.cookieless, consent.advertising, consent.choiceRevision, retryAttempt]);
  if (internal || privateRoute || pathname === "/privacy") return null;
  return <AnalyticsPreference banner />;
}
