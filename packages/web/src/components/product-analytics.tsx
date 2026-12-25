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
import {
  bindCampaignAccount,
  clearCampaignAttribution,
  getStoredCampaignAttribution,
  getSyncedCampaignAttributionKey,
  observeLandingCampaignTouch,
  retainCampaignTouch,
  setSyncedCampaignAttributionKey,
} from "@/lib/campaign-attribution";
import { removeShareOpenTicket } from "@/lib/share-attribution";
import { AnalyticsPreference } from "./analytics-preference";

interface SyncedAccountAnalyticsPreference {
  publicId: string;
  analytics: boolean;
  advertising: boolean;
  version: string;
  analyticsExplicit?: boolean;
  advertisingExplicit?: boolean;
  webUserAgentSynced?: boolean;
}

export function ProductAnalytics() {
  const pathname = usePathname();
  const config = useRuntimeConfig();
  const consent = useAnalyticsConsent();
  const { ready, authenticated, account, tokenClaims = null, ensureHydrated, hydrationError = false } = useAuth();
  const ensureHydratedRef = useRef(ensureHydrated);
  ensureHydratedRef.current = ensureHydrated;
  const accountAnalyticsPrefRef = useRef(account?.analyticsPreference ?? null);
  accountAnalyticsPrefRef.current = account?.analyticsPreference ?? null;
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
  const hydratedChoiceRevisionAttempt = useRef<number | null>(null);
  const lastHydrationRetryAttempt = useRef(-1);
  const accountPreferenceVersion = useRef<string | undefined>(undefined);
  const syncedAccountPref = useRef<SyncedAccountAnalyticsPreference | null>(null);
  const verifiedPathnameForPref = useRef<string | null>(null);
  const lastSyncedTouchKey = useRef<string | null>(null);
  const lastRetainedUrl = useRef<string | null>(null);
  const lastPageCapture = useRef<string | null>(null);
  useEffect(() => {
    const keepBufferedExceptions = !internal && !privateRoute && !deferredAuthenticated && (!consent.ready || consent.analytics || consent.cookieless);
    suspendAnalytics({ keepBufferedExceptions });
    if (!consent.ready) return;
    if (!authenticated) {
      pendingDeferredChoiceRevision.current = null;
      hydratedChoiceRevisionAttempt.current = null;
      lastHydrationRetryAttempt.current = -1;
    } else if (ready && deferredAuthenticated && lastChoiceRevision.current !== consent.choiceRevision) {
      pendingDeferredChoiceRevision.current = consent.choiceRevision;
      const shouldHydrateNow =
        hydratedChoiceRevisionAttempt.current !== consent.choiceRevision
        || (hydrationError && retryAttempt > lastHydrationRetryAttempt.current);
      if (shouldHydrateNow) {
        hydratedChoiceRevisionAttempt.current = consent.choiceRevision;
        lastHydrationRetryAttempt.current = retryAttempt;
        void ensureHydratedRef.current?.();
      }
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
      syncedAccountPref.current = null;
      verifiedPathnameForPref.current = null;
      lastSyncedTouchKey.current = getSyncedCampaignAttributionKey();
      lastRetainedUrl.current = null;
      setAccountAnalyticsAllowed(null);
      if (!hasPendingDeferredChoice) {
        lastChoiceRevision.current = consent.choiceRevision;
        pendingDeferredChoiceRevision.current = null;
        hydratedChoiceRevisionAttempt.current = null;
        lastHydrationRetryAttempt.current = -1;
      }
    }
    // Synchronously invalidate previous route verification on navigation so a
    // rapid A -> B -> A round-trip before B's retain resolves cannot reuse A's
    // stale verification and resume tracking after withdrawal on another device.
    if (verifiedPathnameForPref.current !== null && verifiedPathnameForPref.current !== pathname) {
      verifiedPathnameForPref.current = null;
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
      if (!ready && (token || refreshBacked)) return;
      if (deferredAuthenticated) {
        if (hydrationError && pendingDeferredChoiceRevision.current === consent.choiceRevision) {
          retry();
        }
        return;
      }
      if (ready && publicId && token) {
        const accountPref = accountAnalyticsPrefRef.current;
        if (
          accountPref
          && (
            syncedAccountPref.current?.publicId !== publicId
            || accountPref.version > syncedAccountPref.current.version
          )
        ) {
          syncedAccountPref.current = {
            publicId,
            analytics: accountPref.analytics,
            advertising: accountPref.advertising,
            version: accountPref.version,
            ...(accountPref.analyticsExplicit !== undefined
              ? { analyticsExplicit: accountPref.analyticsExplicit }
              : {}),
            ...(accountPref.advertisingExplicit !== undefined
              ? { advertisingExplicit: accountPref.advertisingExplicit }
              : {}),
            ...(accountPref.webUserAgentSynced !== undefined
              ? { webUserAgentSynced: accountPref.webUserAgentSynced }
              : {}),
          };
          accountPreferenceVersion.current = accountPref.version;
          // Only treat a hydrated preference as request-level verified (Sec-GPC +
          // UA checked by /api/auth/me or /api/auth/refresh) when the server
          // explicitly supplied webUserAgentSynced.
          if (accountPref.webUserAgentSynced !== undefined) {
            verifiedPathnameForPref.current = pathname;
          } else {
            verifiedPathnameForPref.current = null;
          }
        }

        const knownPref =
          syncedAccountPref.current?.publicId === publicId ? syncedAccountPref.current : null;
        if (knownPref && !explicitChoice) {
          setAccountAnalyticsAllowed(knownPref.analytics, knownPref.advertising);
        }

        const browserConsent = getAnalyticsConsent();
        const browserAnalyticsRequested = browserConsent.ready && browserConsent.analytics;
        const browserAdvertisingRequested = browserConsent.ready && browserConsent.advertising;
        const browserAnalyticsExplicit = browserConsent.choice?.analytics === true;
        const browserAdvertisingExplicit = browserConsent.choice?.advertising === true;

        const storedBefore = getStoredCampaignAttribution();
        const storedBeforeJson = JSON.stringify(storedBefore);
        const hasStoredTouchBefore = Boolean(
          storedBefore.firstTouch || storedBefore.lastNonDirectTouch,
        );
        const needsDowngrade = Boolean(
          knownPref
          && (
            (knownPref.analytics && !browserAnalyticsRequested)
            || (knownPref.advertising && !browserAdvertisingRequested)
          ),
        );
        const needsExplicitUpgrade = Boolean(
          knownPref
          && (
            (knownPref.analytics && browserAnalyticsExplicit && knownPref.analyticsExplicit === false)
            || (knownPref.advertising && browserAdvertisingExplicit && knownPref.advertisingExplicit === false)
          ),
        );
        const needsUserAgentSync = Boolean(
          knownPref
          && knownPref.advertising
          && browserAdvertisingRequested
          && knownPref.webUserAgentSynced !== true,
        );
        const needsStoredTouchUpload = Boolean(
          knownPref
          && (knownPref.analytics || knownPref.advertising)
          && (browserAnalyticsRequested || browserAdvertisingRequested)
          && hasStoredTouchBefore
          && lastSyncedTouchKey.current !== `${publicId}:${storedBeforeJson}`,
        );
        // Revalidate against zero-wake DynamoDB on subsequent route navigations
        // whenever optional tracking is allowed so consent withdrawals on another
        // device or header-only Sec-GPC signals take effect immediately with 0 DB wakes.
        const needsNavigationRevalidation = Boolean(
          knownPref
          && verifiedPathnameForPref.current !== pathname
          && (
            knownPref.analytics
            || knownPref.advertising
            || browserAnalyticsRequested
            || browserAdvertisingRequested
          ),
        );
        const needsServerSync =
          explicitChoice
          || !knownPref
          || needsDowngrade
          || needsExplicitUpgrade
          || needsUserAgentSync
          || needsStoredTouchUpload
          || needsNavigationRevalidation;

        if (needsServerSync) {
          let expectedVersion = accountPreferenceVersion.current;
          if (explicitChoice && !expectedVersion && (browserConsent.analytics || browserConsent.advertising)) {
            // Resolve the current server preference version before submitting a deferred opt-in
            // so a fresh explicit choice can lift an existing account-level denial.
            const baseline = await api.retainCampaignAttribution(false, undefined);
            if (!active || api.getAuthToken() !== token) return;
            expectedVersion = baseline.version;
            accountPreferenceVersion.current = baseline.version;
          }
          let result = await api.retainCampaignAttribution(explicitChoice, expectedVersion);
          if (!active || api.getAuthToken() !== token) return;
          // If advertising just became allowed with a new preference version (e.g. explicit
          // opt-in after withdrawal on a direct visit), perform one version-matched follow-up
          // so the server persists webUserAgent even without a campaign touch.
          if (result.advertising && result.webUserAgentSynced === false) {
            expectedVersion = result.version;
            result = await api.retainCampaignAttribution(false, result.version);
            if (!active || api.getAuthToken() !== token) return;
          }
          accountPreferenceVersion.current = result.version;
          syncedAccountPref.current = {
            publicId,
            analytics: result.analytics,
            advertising: result.advertising,
            version: result.version,
            analyticsExplicit: result.analytics
              ? (knownPref?.analyticsExplicit === true
                || (browserAnalyticsExplicit && (!knownPref || expectedVersion === result.version)))
              : false,
            advertisingExplicit: result.advertising
              ? (knownPref?.advertisingExplicit === true
                || (browserAdvertisingExplicit && (!knownPref || expectedVersion === result.version)))
              : false,
            ...(result.webUserAgentSynced !== undefined
              ? { webUserAgentSynced: result.webUserAgentSynced }
              : {}),
          };
          verifiedPathnameForPref.current = pathname;
          if (!result.analytics && !result.advertising) {
            lastSyncedTouchKey.current = null;
            lastRetainedUrl.current = null;
            setSyncedCampaignAttributionKey(null);
          } else if (expectedVersion === result.version && hasStoredTouchBefore) {
            const syncedKey = `${publicId}:${storedBeforeJson}`;
            lastSyncedTouchKey.current = syncedKey;
            setSyncedCampaignAttributionKey(syncedKey);
          }
          lastChoiceRevision.current = consent.choiceRevision;
          pendingDeferredChoiceRevision.current = null;
          hydratedChoiceRevisionAttempt.current = null;
          lastHydrationRetryAttempt.current = -1;
          setAccountAnalyticsAllowed(result.analytics, result.advertising);
        } else {
          lastChoiceRevision.current = consent.choiceRevision;
          pendingDeferredChoiceRevision.current = null;
          hydratedChoiceRevisionAttempt.current = null;
          lastHydrationRetryAttempt.current = -1;
        }
      }
      if ((!publicId || token) && !internal && !privateRoute) {
        await api.recordCurrentShareLinkOpen();
      } else {
        removeShareOpenTicket();
      }
      const currentConsent = getAnalyticsConsent();
      let touchRetainedForCurrentUrl = false;
      if (active && (!publicId || token) && !internal && !privateRoute && location.hostname === "thehouse.game" && (currentConsent.analytics || currentConsent.advertising)) {
        bindCampaignAccount(publicId);
        const currentUrlKey = `${pathname}${location.search}`;
        const retained =
          lastRetainedUrl.current !== currentUrlKey
            ? retainCampaignTouch(location.search)
            : getStoredCampaignAttribution();
        lastRetainedUrl.current = currentUrlKey;
        touchRetainedForCurrentUrl = true;
        const hasRetainedTouch = Boolean(retained.firstTouch || retained.lastNonDirectTouch);
        const retainedJson = JSON.stringify(retained);
        const expectedVer = accountPreferenceVersion.current;
        const retainedKey = `${publicId}:${retainedJson}`;
        if (ready && publicId && hasRetainedTouch && lastSyncedTouchKey.current !== retainedKey) {
          const result = await api.retainCampaignAttribution(false, expectedVer);
          if (!active || api.getAuthToken() !== token) return;
          accountPreferenceVersion.current = result.version;
          const prevSynced = syncedAccountPref.current?.publicId === publicId ? syncedAccountPref.current : null;
          syncedAccountPref.current = {
            publicId,
            analytics: result.analytics,
            advertising: result.advertising,
            version: result.version,
            ...(prevSynced?.analyticsExplicit !== undefined
              ? { analyticsExplicit: prevSynced.analyticsExplicit }
              : {}),
            ...(prevSynced?.advertisingExplicit !== undefined
              ? { advertisingExplicit: prevSynced.advertisingExplicit }
              : {}),
            ...(result.webUserAgentSynced !== undefined
              ? { webUserAgentSynced: result.webUserAgentSynced }
              : prevSynced?.webUserAgentSynced !== undefined
                ? { webUserAgentSynced: prevSynced.webUserAgentSynced }
                : {}),
          };
          if (!result.analytics && !result.advertising) {
            lastSyncedTouchKey.current = null;
            lastRetainedUrl.current = null;
            setSyncedCampaignAttributionKey(null);
          } else if (expectedVer === result.version) {
            const syncedKey = `${publicId}:${retainedJson}`;
            lastSyncedTouchKey.current = syncedKey;
            setSyncedCampaignAttributionKey(syncedKey);
          }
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
        capturePage(pathname, { retainTouch: !touchRetainedForCurrentUrl });
      }
      if (active && afterInit.recordings) recordBrowserSession(recordingAllowedPath(pathname));
    }).catch(() => {
      // A failed preference sync cannot authorize optional tracking.
      retry();
      console.warn("[Analytics] Account preference sync unavailable; tracking remains stopped");
    });
    return () => { active = false; clearTimeout(retryTimer); recordBrowserSession(false); };
  }, [ready, authenticated, deferredAuthenticated, hydrationError, config.ready, config.POSTHOG_PROJECT_TOKEN, pathname, account?.publicId, account?.analyticsPreference?.version, internal, privateRoute,
    consent.ready, consent.analytics, consent.cookieless, consent.advertising, consent.choiceRevision, retryAttempt]);
  if (internal || privateRoute || pathname === "/privacy") return null;
  return <AnalyticsPreference banner />;
}
