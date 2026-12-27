import { expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";

async function runIsolatedCase(mode: "analytics" | "cta") {
  const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
    env: { ...process.env, ZERO_WAKE_WEB_TEST_MODE: mode },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
}

test("ProductAnalytics skips initial-mount retain, revalidates on navigation for cross-device withdrawal, and syncs UA on direct advertising opt-in", async () => {
  const mode = process.env.ZERO_WAKE_WEB_TEST_MODE;
  if (!mode) {
    await runIsolatedCase("analytics");
    return;
  }
  if (mode !== "analytics") return;

  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "https://thehouse.game/games" });
  const keys = [
    "window",
    "document",
    "navigator",
    "location",
    "localStorage",
    "HTMLElement",
    "Element",
    "Node",
    "Event",
  ] as const;
  const original = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key],
    });
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async () => Response.json({ country: "US" }),
    { preconnect: originalFetch.preconnect },
  );

  let pathname = "/games";
  let posthogToken = "ph-test";
  const accountPref: {
    analytics: boolean;
    advertising: boolean;
    version: string;
    analyticsExplicit?: boolean;
    advertisingExplicit?: boolean;
    webUserAgentSynced?: boolean;
  } = {
    analytics: true,
    advertising: true,
    version: "2026-12-25T10:00:00.000Z",
    analyticsExplicit: false,
    advertisingExplicit: false,
    webUserAgentSynced: true,
  };
  const retainCalls: Array<{
    explicit: boolean;
    expectedVersion?: string;
    analytics: boolean;
    advertising: boolean;
    stored: unknown;
  }> = [];
  let serverPref = { ...accountPref, webUserAgentSynced: true };
  let serverHasUa = true;
  const capturedPages: string[] = [];
  let holdRetainResolvers: Array<() => void> = [];
  let holdNextRetain = false;

  mock.module("next/navigation", () => ({ usePathname: () => pathname }));
  mock.module("@/hooks/use-auth", () => ({
    useAuth: () => ({
      ready: true,
      authenticated: true,
      hydrationError: false,
      account: {
        publicId: "pub-zero-wake",
        roles: [],
        isAdmin: false,
        analyticsPreference: accountPref,
      },
      tokenClaims: { userId: "user-zero-wake", roles: [], permissions: [] },
      ensureHydrated: async () => undefined,
    }),
  }));
  mock.module("@/lib/runtime-config", () => ({
    useRuntimeConfig: () => ({ ready: true, POSTHOG_PROJECT_TOKEN: posthogToken }),
  }));
  mock.module("../components/analytics-preference", () => ({ AnalyticsPreference: () => null }));

  const consent = await import("../lib/analytics-consent");
  const attribution = await import("../lib/campaign-attribution");

  mock.module("@/lib/api", () => ({
    getAuthToken: () => "jwt-token-zero-wake",
    hasAuthRefreshHint: () => false,
    recordCurrentShareLinkOpen: async () => undefined,
    takeShareLinkOpenEvent: () => undefined,
    retainCampaignAttribution: async (explicit = false, expectedVersion?: string) => {
      const current = consent.getAnalyticsConsent();
      const stored = attribution.getStoredCampaignAttribution();
      retainCalls.push({
        explicit,
        expectedVersion,
        analytics: current.analytics,
        advertising: current.advertising,
        stored,
      });
      if (holdNextRetain) {
        holdNextRetain = false;
        await new Promise<void>((resolve) => {
          holdRetainResolvers.push(resolve);
        });
      }
      const versionMatches = expectedVersion === serverPref.version;
      const effectiveAnalytics = explicit
        ? current.analytics && (versionMatches || !current.analytics)
        : current.analytics && serverPref.analytics;
      const effectiveAdvertising = explicit
        ? current.advertising && (versionMatches || !current.advertising)
        : current.advertising && serverPref.advertising;
      const changed =
        effectiveAnalytics !== serverPref.analytics
        || effectiveAdvertising !== serverPref.advertising
        || (explicit && (!current.analytics || !current.advertising));
      if (changed) {
        serverPref = {
          ...serverPref,
          analytics: effectiveAnalytics,
          advertising: effectiveAdvertising,
          version: `2026-12-25T10:00:0${retainCalls.length}.000Z`,
          analyticsExplicit: explicit ? effectiveAnalytics : serverPref.analyticsExplicit,
          advertisingExplicit: explicit ? effectiveAdvertising : serverPref.advertisingExplicit,
        };
        if (!effectiveAdvertising) serverHasUa = false;
      } else if (effectiveAdvertising && versionMatches) {
        serverHasUa = true;
      }
      return {
        analytics: serverPref.analytics,
        advertising: serverPref.advertising,
        version: serverPref.version,
        webUserAgentSynced: !serverPref.advertising || serverHasUa,
      };
    },
  }));
  mock.module("posthog-js", () => ({
    default: {
      init: () => undefined,
      stopSessionRecording: () => {},
      startSessionRecording: () => {},
      opt_out_capturing: () => {},
      opt_in_capturing: () => {},
      clear_opt_in_out_capturing: () => {},
      get_property: () => null,
      capture: (event: string, props?: Record<string, unknown>) => {
        if (event === "$pageview") capturedPages.push(String(props?.$current_url ?? pathname));
      },
      identify: () => {},
      reset: () => {},
    },
  }));

  const { render, cleanup, waitFor, act } = await import("@testing-library/react/pure");
  const { ProductAnalytics } = await import("../components/product-analytics");

  try {
    await consent.loadAnalyticsConsent();

    // 1. Initial logged-in mount with /api/auth/me analyticsPreference (webUserAgentSynced: true)
    //    and no new touch makes ZERO POST /api/attribution/retain calls!
    const view = render(<ProductAnalytics />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(retainCalls).toHaveLength(0);

    // 2. Navigating to a new route performs ONE zero-wake revalidation (NO duplicate second call!).
    pathname = "/seasons";
    view.rerender(<ProductAnalytics />);
    await waitFor(() => expect(retainCalls).toHaveLength(1));
    expect(retainCalls[0]).toMatchObject({
      explicit: false,
      expectedVersion: "2026-12-25T10:00:00.000Z",
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(retainCalls).toHaveLength(1);

    // 2b. F-001 rapid A -> B -> A return navigation before B's retain resolves:
    //     Consent is withdrawn elsewhere; navigating /seasons -> /games (held) -> /seasons
    //     must invalidate /seasons's prior verification and revalidate before tracking resumes!
    serverPref = {
      ...serverPref,
      analytics: false,
      advertising: false,
      version: "2026-12-25T10:03:00.000Z",
    };
    serverHasUa = false;
    const pagesBeforeRapidNav = capturedPages.length;
    holdNextRetain = true;
    pathname = "/games";
    view.rerender(<ProductAnalytics />);
    await waitFor(() => expect(retainCalls).toHaveLength(2));
    // Navigate BACK to /seasons BEFORE /games's retain settles!
    pathname = "/seasons";
    view.rerender(<ProductAnalytics />);
    // Release the held /games retain so the serialized chain can advance to /seasons's fresh retain
    for (const release of holdRetainResolvers) release();
    holdRetainResolvers = [];
    await waitFor(() => {
      expect(retainCalls).toHaveLength(3);
      expect(consent.getAnalyticsConsent().analytics).toBe(false);
      expect(consent.getAnalyticsConsent().advertising).toBe(false);
    });
    expect(capturedPages.length).toBe(pagesBeforeRapidNav);

    // Step 2b already updated syncedAccountPref to analytics=false, advertising=false,
    // version="2026-12-25T10:03:00.000Z". Navigating again while denied does NOT
    // capture pageviews or wake the server.
    const pagesBeforeDeniedNav = capturedPages.length;
    pathname = "/leaderboard";
    view.rerender(<ProductAnalytics />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(retainCalls).toHaveLength(3);
    expect(consent.getAnalyticsConsent().analytics).toBe(false);
    expect(consent.getAnalyticsConsent().advertising).toBe(false);
    expect(capturedPages.length).toBe(pagesBeforeDeniedNav);

    // 4. F-003: Re-enabling advertising on a DIRECT visit (no UTM params) bumps preference version
    //    (webUserAgentSynced: false) and triggers one version-matched follow-up so webUserAgent is saved!
    const callsBeforeOptIn = retainCalls.length;
    await act(async () => {
      consent.saveAnalyticsChoice({ analytics: true, advertising: true });
    });
    await waitFor(() => {
      expect(retainCalls).toHaveLength(callsBeforeOptIn + 2);
      expect(serverHasUa).toBe(true);
    });
    expect(retainCalls[callsBeforeOptIn]).toMatchObject({
      explicit: true,
      analytics: true,
      advertising: true,
      expectedVersion: "2026-12-25T10:03:00.000Z",
    });
    expect(retainCalls[callsBeforeOptIn + 1]).toMatchObject({
      explicit: false,
      analytics: true,
      advertising: true,
      expectedVersion: serverPref.version,
    });

    // 5. Navigating to a UTM/gclid URL persists and syncs the touch once, keeps
    //    webUserAgentSynced intact across same-route rerenders, and reloading with
    //    that persisted touch already synced makes ZERO calls on initial mount!
    const callsBeforeTouch = retainCalls.length;
    dom.happyDOM.setURL("https://thehouse.game/season-1?utm_campaign=launch&gclid=gclid-123");
    pathname = "/season-1";
    view.rerender(<ProductAnalytics />);
    await waitFor(() => {
      const stored = attribution.getStoredCampaignAttribution();
      expect(stored.lastNonDirectTouch?.clickId).toBe("gclid-123");
      expect(attribution.getSyncedCampaignAttributionKey()).toBe(
        `pub-zero-wake:${JSON.stringify(stored)}`,
      );
      expect(retainCalls.length).toBeGreaterThanOrEqual(callsBeforeTouch + 1);
    });
    const callsAfterTouch = retainCalls.length;
    // Same-route effect rerun (e.g. runtime config resolving) after touch sync
    // must not trigger a redundant UA sync because webUserAgentSynced was preserved.
    posthogToken = "ph-test-2";
    view.rerender(<ProductAnalytics />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(retainCalls).toHaveLength(callsAfterTouch);

    // Reload on direct URL with serverPref synced into /api/auth/me -> 0 calls on mount!
    accountPref.analytics = serverPref.analytics;
    accountPref.advertising = serverPref.advertising;
    accountPref.version = serverPref.version;
    accountPref.analyticsExplicit = true;
    accountPref.advertisingExplicit = true;
    accountPref.webUserAgentSynced = true;
    view.unmount();
    dom.happyDOM.setURL("https://thehouse.game/games");
    pathname = "/games";
    render(<ProductAnalytics />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(retainCalls).toHaveLength(callsAfterTouch);
  } finally {
    cleanup();
    globalThis.fetch = originalFetch;
    dom.close();
    for (const key of keys) {
      const descriptor = original.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("HouseNextActionProvider dedupes bursts, retries failed CTA fetches on next navigation (F-010), and refreshes after mutations", async () => {
  const mode = process.env.ZERO_WAKE_WEB_TEST_MODE;
  if (!mode) {
    await runIsolatedCase("cta");
    return;
  }
  if (mode !== "cta") return;

  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "https://thehouse.game/games" });
  const keys = [
    "window",
    "document",
    "navigator",
    "location",
    "localStorage",
    "HTMLElement",
    "Element",
    "Node",
    "Event",
    "CustomEvent",
  ] as const;
  const original = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key],
    });
  }

  let pathname = "/games";
  let nextActionsCalls = 0;
  let eligibleInputsCalls = 0;
  let productionTasksCalls = 0;
  let failNextActionsOnce = true;
  let holdInitialFetch = true;
  let releaseInitialFetch: (() => void) | null = null;

  mock.module("next/navigation", () => ({ usePathname: () => pathname }));
  mock.module("@/app/providers", () => ({
    useAuthenticatedPublicIdentity: () => ({
      publicId: "pub-cta",
      displayName: "Flick",
      handle: "flick",
      publicIdentityOnboarding: { state: "complete" },
    }),
  }));
  mock.module("@/hooks/use-auth", () => ({
    useAuth: () => ({
      authenticated: true,
      account: { id: "user-cta" },
      tokenClaims: { userId: "user-cta", roles: [], permissions: [] },
    }),
  }));
  mock.module("@/lib/runtime-config", () => ({
    useRuntimeConfig: () => ({ VAPID_PUBLIC_KEY: "" }),
  }));
  const { getAuthToken, storeAuthToken } = await import("../lib/api/session");
  const claims = { sub: "user-cta", exp: Math.floor(Date.now() / 1000) + 3600 };
  storeAuthToken(`header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`);
  mock.module("@/lib/product-analytics", () => ({
    captureProductEvent: () => undefined,
  }));
  mock.module("@/lib/browser-notifications", () => ({
    HOUSE_ENROLLED_EVENT: "house:enrolled",
    HOUSE_PUSH_CHANGED_EVENT: "house:push-changed",
    captureNotificationClickAttribution: () => undefined,
    detectPushEnvironment: () => ({
      supported: false,
      isIos: false,
      isStandalone: false,
      requiresIosHomeScreen: false,
      permission: "unsupported",
    }),
    getCurrentBrowserPushEndpoint: async () => null,
    isNotificationInviteSnoozed: () => false,
    snoozeNotificationInvite: () => undefined,
    subscribeCurrentBrowserForPush: async () => ({ status: "unsupported" }),
  }));
  mock.module("@/lib/api", () => ({
    getAuthToken,
    dismissOwnerLearningPrompt: async () => ({ ok: true }),
    getAccountNextActions: async () => {
      nextActionsCalls += 1;
      if (holdInitialFetch) {
        holdInitialFetch = false;
        await new Promise<void>((resolve) => {
          releaseInitialFetch = resolve;
        });
      }
      if (failNextActionsOnce) {
        failNextActionsOnce = false;
        throw new Error("Simulated transient 503");
      }
      return {
        agentCount: 1,
        hasEligibleSeasonAgent: true,
        enrolledInActiveSeason: true,
        activeSeasonOpen: true,
        activeSeasonSlug: "season-1",
        activeSeasonName: "Season 1",
        seasonPromptSuppressed: false,
        hasCompletedGames: true,
        hasActivePushSubscription: true,
        pushConfigured: false,
        vapidPublicKey: null,
      };
    },
    getOwnerLearningEligibleInputs: async () => {
      eligibleInputsCalls += 1;
      return {
        eligibilityPolicyVersion: "v1",
        credit: {
          mode: "unlimited",
          balance: null,
          nextAvailableAt: null,
          latestEligibleCompletion: null,
          refillCompletion: null,
          qualifyingCompletionCount: 0,
        },
        canSelectModelTier: false,
        modelTiers: [],
        profiles: [],
        recommendedAgentProfileId: null,
        prompt: { threshold: 1, prominent: false, suppressedByDismissal: false },
        mcp: { connectionState: "not_connected", requiredScopesVersion: "1" },
        openReview: null,
      };
    },
  }));
  mock.module("@/lib/production-upgrade-api", () => ({
    HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT: "house:production-upgrade-changed",
    getUserProductionTasks: async () => {
      productionTasksCalls += 1;
      return { activeCount: 0, activeTasks: [], recentTasks: [] };
    },
  }));
  mock.module("@/components/billing/production-tasks-modal", () => ({
    ProductionTasksModal: () => null,
    resolveTaskRetrySelection: () => null,
  }));
  mock.module("@/components/billing/production-upgrade-modal", () => ({
    ProductionUpgradeModal: () => null,
  }));

  const { render, cleanup, waitFor, act } = await import("@testing-library/react/pure");
  const { HouseNextActionProvider } = await import("../components/cta/house-next-action-provider");

  try {
    // 1. Initial mount starts a held fetch. Navigating rapidly across ordinary
    //    routes while initial fetch is in flight MUST NOT multiply requests (F-012)!
    const view = render(
      <HouseNextActionProvider>
        <div>shell</div>
      </HouseNextActionProvider>,
    );
    await waitFor(() => expect(nextActionsCalls).toBe(1));
    pathname = "/leaderboard";
    view.rerender(
      <HouseNextActionProvider>
        <div>shell</div>
      </HouseNextActionProvider>,
    );
    pathname = "/games";
    view.rerender(
      <HouseNextActionProvider>
        <div>shell</div>
      </HouseNextActionProvider>,
    );
    await act(async () => {
      dom.dispatchEvent(new dom.Event("auth:session-ready"));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(nextActionsCalls).toBe(1);
    expect(eligibleInputsCalls).toBe(1);

    // Release initial fetch so it rejects with simulated 503.
    await act(async () => {
      releaseInitialFetch?.();
      await new Promise((r) => setTimeout(r, 20));
    });

    // F-017: Even after a settled failure, auth:session-ready within 2s still respects the burst guard!
    await act(async () => {
      dom.dispatchEvent(new dom.Event("auth:session-ready"));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(nextActionsCalls).toBe(1);

    // 2. F-010: Because initial fetch failed, navigating within 60s DOES retry and succeed!
    pathname = "/seasons";
    view.rerender(
      <HouseNextActionProvider>
        <div>shell</div>
      </HouseNextActionProvider>,
    );
    await waitFor(() => expect(nextActionsCalls).toBe(2));
    expect(eligibleInputsCalls).toBe(2);
    expect(productionTasksCalls).toBe(2);

    // 3. Once succeeded, subsequent read-only route transitions within 60s do NOT re-fetch!
    pathname = "/dashboard";
    view.rerender(
      <HouseNextActionProvider>
        <div>shell</div>
      </HouseNextActionProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(nextActionsCalls).toBe(2);
    expect(eligibleInputsCalls).toBe(2);
    expect(productionTasksCalls).toBe(2);

    // 3b. F-010 (reopened): If a forced mutation refresh fails AFTER an earlier
    //     success, the prior 60s freshness window is invalidated so the next
    //     ordinary navigation within 60s retries!
    failNextActionsOnce = true;
    await act(async () => {
      dom.dispatchEvent(new dom.Event("house:agent-created"));
    });
    await waitFor(() => expect(nextActionsCalls).toBe(3));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    pathname = "/leaderboard";
    view.rerender(
      <HouseNextActionProvider>
        <div>shell</div>
      </HouseNextActionProvider>,
    );
    await waitFor(() => expect(nextActionsCalls).toBe(4));

    // 4. Returning from a CTA-suppressed mutation route (/agents/create) forces a fresh fetch!
    pathname = "/agents/create";
    view.rerender(
      <HouseNextActionProvider>
        <div>shell</div>
      </HouseNextActionProvider>,
    );
    pathname = "/dashboard";
    view.rerender(
      <HouseNextActionProvider>
        <div>shell</div>
      </HouseNextActionProvider>,
    );
    await waitFor(() => expect(nextActionsCalls).toBe(5));
    expect(eligibleInputsCalls).toBe(5);
    expect(productionTasksCalls).toBe(5);

    // 5. Explicit mutation events force an immediate refresh.
    await act(async () => {
      dom.dispatchEvent(new dom.Event("house:enrolled"));
    });
    await waitFor(() => expect(nextActionsCalls).toBe(6));
    expect(eligibleInputsCalls).toBe(6);
    expect(productionTasksCalls).toBe(6);

    // 6. Production upgrade changed refreshes production tasks without hitting next-actions/learning.
    await act(async () => {
      dom.dispatchEvent(new dom.Event("house:production-upgrade-changed"));
    });
    await waitFor(() => expect(productionTasksCalls).toBe(7));
    expect(nextActionsCalls).toBe(6);
    expect(eligibleInputsCalls).toBe(6);
  } finally {
    cleanup();
    dom.close();
    for (const key of keys) {
      const descriptor = original.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
