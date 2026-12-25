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

test("ProductAnalytics uses /api/auth/me analyticsPreference to eliminate redundant /api/attribution/retain calls while preserving UTM/click-ID/GPC/consent", async () => {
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
  const accountPref: {
    analytics: boolean;
    advertising: boolean;
    version: string;
    analyticsExplicit?: boolean;
    advertisingExplicit?: boolean;
  } | null = {
    analytics: true,
    advertising: true,
    version: "2026-12-25T10:00:00.000Z",
    analyticsExplicit: false,
    advertisingExplicit: false,
  };
  const retainCalls: Array<{
    explicit: boolean;
    expectedVersion?: string;
    analytics: boolean;
    advertising: boolean;
    stored: unknown;
  }> = [];
  let serverPref = { ...accountPref };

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
    useRuntimeConfig: () => ({ ready: true, POSTHOG_PROJECT_TOKEN: "ph-test" }),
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
      if (explicit || current.analytics !== serverPref.analytics || current.advertising !== serverPref.advertising) {
        serverPref = {
          ...serverPref,
          analytics: current.analytics,
          advertising: current.advertising,
          version: `2026-12-25T10:00:0${retainCalls.length}.000Z`,
          analyticsExplicit: explicit ? current.analytics : serverPref.analyticsExplicit,
          advertisingExplicit: explicit ? current.advertising : serverPref.advertisingExplicit,
        };
      }
      return {
        analytics: serverPref.analytics,
        advertising: serverPref.advertising,
        version: serverPref.version,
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
      capture: () => {},
      identify: () => {},
      reset: () => {},
    },
  }));

  const { render, cleanup, waitFor, act } = await import("@testing-library/react/pure");
  const { ProductAnalytics } = await import("../components/product-analytics");

  try {
    await consent.loadAnalyticsConsent();

    // 1. Normal logged-in page load with account.analyticsPreference present and no new touch:
    //    ZERO POST /api/attribution/retain calls on mount OR route navigations!
    const view = render(<ProductAnalytics />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(retainCalls).toHaveLength(0);

    pathname = "/seasons";
    view.rerender(<ProductAnalytics />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    pathname = "/dashboard";
    view.rerender(<ProductAnalytics />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(retainCalls).toHaveLength(0);

    // 2. Landing with a new UTM + click ID touch makes EXACTLY 1 POST /api/attribution/retain call (not 2!).
    dom.happyDOM.setURL("https://thehouse.game/season-1?utm_campaign=launch&gclid=gclid-123");
    pathname = "/season-1";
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

    // 3. Reloading the page (unmount + remount on a direct URL with the SAME touch still in localStorage)
    //    must NOT fire another POST /api/attribution/retain call!
    view.unmount();
    dom.happyDOM.setURL("https://thehouse.game/games");
    pathname = "/games";
    const reloaded = render(<ProductAnalytics />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(retainCalls).toHaveLength(1);

    // 4. Arriving via a NEW campaign click makes 1 call to update lastNonDirectTouch.
    dom.happyDOM.setURL("https://thehouse.game/games?utm_campaign=spring");
    pathname = "/games/spring";
    reloaded.rerender(<ProductAnalytics />);
    await waitFor(() => expect(retainCalls).toHaveLength(2));
    expect(retainCalls[1]).toMatchObject({
      explicit: false,
      expectedVersion: "2026-12-25T10:00:00.000Z",
    });

    // 5. Explicit consent change still calls retainCampaignAttribution(true, expectedVersion).
    await act(async () => {
      consent.saveAnalyticsChoice({ analytics: true, advertising: false });
    });
    await waitFor(() => expect(retainCalls).toHaveLength(3));
    expect(retainCalls[2]).toMatchObject({
      explicit: true,
      analytics: true,
      advertising: false,
      expectedVersion: "2026-12-25T10:00:00.000Z",
    });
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

test("HouseNextActionProvider dedupes mount/session bursts and avoids redundant fetches on read-only route changes while refreshing after mutations", async () => {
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
  mock.module("@/lib/session-token", () => ({
    readSessionTokenClaims: () => ({ userId: "user-cta" }),
  }));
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
    getAuthToken: () => "jwt-user-cta",
    dismissOwnerLearningPrompt: async () => ({ ok: true }),
    getAccountNextActions: async () => {
      nextActionsCalls += 1;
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
    const view = render(
      <HouseNextActionProvider>
        <div>shell</div>
      </HouseNextActionProvider>,
    );
    await waitFor(() => expect(nextActionsCalls).toBe(1));
    expect(eligibleInputsCalls).toBe(1);
    expect(productionTasksCalls).toBe(1);

    // 1. Immediate auth:session-ready burst is deduped (does NOT double-fetch!).
    await act(async () => {
      dom.dispatchEvent(new dom.Event("auth:session-ready"));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(nextActionsCalls).toBe(1);
    expect(eligibleInputsCalls).toBe(1);
    expect(productionTasksCalls).toBe(1);

    // 2. Read-only route transitions within 60s do NOT re-fetch all 3 shell endpoints.
    pathname = "/seasons";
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
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(nextActionsCalls).toBe(1);
    expect(eligibleInputsCalls).toBe(1);
    expect(productionTasksCalls).toBe(1);

    // 3. Returning from a CTA-suppressed mutation route (/agents/create) forces a fresh fetch!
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
    await waitFor(() => expect(nextActionsCalls).toBe(2));
    expect(eligibleInputsCalls).toBe(2);
    expect(productionTasksCalls).toBe(2);

    // 4. Explicit mutation events force an immediate refresh.
    await act(async () => {
      dom.dispatchEvent(new dom.Event("house:enrolled"));
    });
    await waitFor(() => expect(nextActionsCalls).toBe(3));
    expect(eligibleInputsCalls).toBe(3);
    expect(productionTasksCalls).toBe(3);

    // 5. Production upgrade changed refreshes production tasks without hitting next-actions/learning.
    await act(async () => {
      dom.dispatchEvent(new dom.Event("house:production-upgrade-changed"));
    });
    await waitFor(() => expect(productionTasksCalls).toBe(4));
    expect(nextActionsCalls).toBe(3);
    expect(eligibleInputsCalls).toBe(3);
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
