import { describe, expect, test } from "bun:test";
import {
  isCtaSuppressedRoute,
  routeHasInlineCtaSlot,
  selectHouseNextAction,
  type SelectHouseNextActionInput,
} from "../components/cta/house-next-action-model";

function baseInput(overrides: Partial<SelectHouseNextActionInput> = {}): SelectHouseNextActionInput {
  return {
    authenticated: true,
    pathname: "/games",
    placement: "dock",
    summary: {
      agentCount: 1,
      hasEligibleSeasonAgent: true,
      enrolledInActiveSeason: true,
      activeSeasonOpen: true,
      activeSeasonSlug: "season-1",
      activeSeasonName: "Season 1",
      seasonPromptSuppressed: false,
      hasCompletedGames: true,
      hasActivePushSubscription: false,
      pushConfigured: true,
    },
    eligibleReview: null,
    identity: {
      publicId: "pub-1",
      displayName: "Flick",
      handle: "flick",
      publicIdentityOnboarding: { state: "complete" },
    } as SelectHouseNextActionInput["identity"],
    pushEnv: {
      supported: true,
      isIos: false,
      isStandalone: false,
      requiresIosHomeScreen: false,
      permission: "default",
    },
    vapidConfigured: true,
    currentBrowserSubscribed: false,
    notificationInviteSnoozed: false,
    contextualEnrollmentMoment: false,
    sessionDismissedKinds: new Set(),
    ...overrides,
  };
}

describe("Consolidated in-app CTA rail", () => {
  test("suppresses CTAs completely during movie-mode playback, embeds, editors, and auth/legal routes", () => {
    expect(isCtaSuppressedRoute("/games/midnight-vote/replay")).toBe(true);
    expect(isCtaSuppressedRoute("/games/midnight-vote/replay/12")).toBe(true);
    expect(isCtaSuppressedRoute("/embed/games/midnight-vote/replay")).toBe(true);
    expect(isCtaSuppressedRoute("/agents/create")).toBe(true);
    expect(isCtaSuppressedRoute("/dashboard/agents/abc/edit")).toBe(true);
    expect(isCtaSuppressedRoute("/dashboard/agents/abc/review")).toBe(true);
    expect(isCtaSuppressedRoute("/games/new")).toBe(true);
    expect(isCtaSuppressedRoute("/terms")).toBe(true);
    expect(isCtaSuppressedRoute("/privacy")).toBe(true);
    expect(isCtaSuppressedRoute("/sign-in")).toBe(true);

    expect(isCtaSuppressedRoute("/dashboard")).toBe(false);
    expect(isCtaSuppressedRoute("/games")).toBe(false);
    expect(isCtaSuppressedRoute("/games/midnight-vote/results")).toBe(false);
    expect(isCtaSuppressedRoute("/seasons")).toBe(false);
  });

  test("suppresses the floating dock on routes that own an inline CTA slot", () => {
    expect(routeHasInlineCtaSlot("/dashboard")).toBe(true);
    expect(routeHasInlineCtaSlot("/games/midnight-vote/results")).toBe(true);
    expect(routeHasInlineCtaSlot("/games")).toBe(false);

    expect(selectHouseNextAction(baseInput({ pathname: "/dashboard", placement: "dock" }))).toBeNull();
    expect(selectHouseNextAction(baseInput({ pathname: "/dashboard", placement: "inline" }))?.kind).toBe("enable_notifications");
  });

  test("never shows CTAs to anonymous visitors", () => {
    expect(selectHouseNextAction(baseInput({ authenticated: false }))).toBeNull();
  });

  test("prioritizes contextual notification invite right after enrolling", () => {
    const action = selectHouseNextAction(baseInput({
      contextualEnrollmentMoment: true,
      summary: {
        ...baseInput().summary!,
        agentCount: 1,
        hasCompletedGames: false,
        enrolledInActiveSeason: true,
      },
    }));
    expect(action).toMatchObject({
      kind: "enable_notifications",
      contextual: true,
      mode: "push",
    });
  });

  test("stops auto-inviting on secondary browsers when account already has an active push subscription", () => {
    const action = selectHouseNextAction(baseInput({
      summary: {
        ...baseInput().summary!,
        hasActivePushSubscription: true,
      },
      currentBrowserSubscribed: false,
    }));
    expect(action).toBeNull();
  });

  test("respects 30-day snooze and browser-level denial for notification invites", () => {
    expect(selectHouseNextAction(baseInput({ notificationInviteSnoozed: true }))).toBeNull();
    expect(selectHouseNextAction(baseInput({
      pushEnv: { ...baseInput().pushEnv, permission: "denied" },
    }))).toBeNull();
    expect(selectHouseNextAction(baseInput({
      pushEnv: { ...baseInput().pushEnv, permission: "denied" },
      allowDeniedForRecovery: true,
    }))).toMatchObject({ kind: "enable_notifications", mode: "push" });
  });

  test("shows iOS Home Screen installation guidance on iOS Safari non-standalone", () => {
    const action = selectHouseNextAction(baseInput({
      pushEnv: {
        supported: false,
        isIos: true,
        isStandalone: false,
        requiresIosHomeScreen: true,
        permission: "unsupported",
      },
    }));
    expect(action).toMatchObject({
      kind: "enable_notifications",
      mode: "ios_home_screen",
    });
  });

  test("follows strict priority: open review > first agent > active season > notifications > 3-game review > deferrable profile", () => {
    const openReview = selectHouseNextAction(baseInput({
      summary: { ...baseInput().summary!, agentCount: 0, hasActivePushSubscription: true },
      eligibleReview: {
        eligibilityPolicyVersion: "v1",
        credit: { mode: "unlimited", balance: null, nextAvailableAt: null, latestEligibleCompletion: null, refillCompletion: null, qualifyingCompletionCount: 1 },
        canSelectModelTier: false,
        modelTiers: [],
        profiles: [{
          agentProfileId: "a-1",
          gameKind: "influence",
          name: "Vesper",
          currentRevisionId: "rev-1",
          strategyStyle: null,
          qualifyingGameCount: 1,
          freshGameCount: 1,
          games: [],
          recommendedGameIds: [],
          prompt: { threshold: 1, prominent: false, suppressedByDismissal: false, shouldSurfaceBanner: true, hasCompletedReviewOnRevision: false, freshGamesUntilNextNudge: 0 },
        }],
        recommendedAgentProfileId: "a-1",
        prompt: { threshold: 1, prominent: false, suppressedByDismissal: false },
        mcp: { connectionState: "not_connected", requiredScopesVersion: "1" },
        openReview: { id: "rev-open", agentProfileId: "a-1", analysisStatus: "ready", stage: "complete", analysisTrack: "evidence_rich" },
      },
    }));
    expect(openReview?.kind).toBe("resume_review");

    const firstAgent = selectHouseNextAction(baseInput({
      summary: { ...baseInput().summary!, agentCount: 0, hasCompletedGames: false, enrolledInActiveSeason: false },
    }));
    expect(firstAgent?.kind).toBe("create_first_agent");

    const enterSeason = selectHouseNextAction(baseInput({
      summary: { ...baseInput().summary!, agentCount: 1, hasEligibleSeasonAgent: true, enrolledInActiveSeason: false, hasActivePushSubscription: true },
    }));
    expect(enterSeason?.kind).toBe("enter_season");

    // Suppressed on /seasons itself
    const onSeasons = selectHouseNextAction(baseInput({
      pathname: "/seasons",
      summary: { ...baseInput().summary!, agentCount: 1, hasEligibleSeasonAgent: true, enrolledInActiveSeason: false, hasActivePushSubscription: true },
    }));
    expect(onSeasons).toBeNull();

    const deferrableProfile = selectHouseNextAction(baseInput({
      summary: { ...baseInput().summary!, hasActivePushSubscription: true },
      identity: {
        publicId: "pub-1",
        displayName: "Anonymous",
        handle: null,
        publicIdentityOnboarding: { state: "deferrable" },
      } as SelectHouseNextActionInput["identity"],
    }));
    expect(deferrableProfile?.kind).toBe("complete_public_profile");
  });
});
