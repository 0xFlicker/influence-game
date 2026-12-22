import type {
  AccountNextActionSummary,
  AuthenticatedPublicIdentity,
  OwnerLearningEligibleInputs,
} from "@/lib/api";
import type { PushEnvironment } from "@/lib/browser-notifications";
import type {
  UserProductionTaskItem,
  UserProductionTasksResponse,
} from "@/lib/production-upgrade-api";

export function productionTaskDismissKey(
  task: Pick<UserProductionTaskItem, "gameId" | "status" | "updatedAt">,
): string {
  return `production_tasks:${task.gameId}:${task.status}:${task.updatedAt}`;
}

export type HouseNextAction =
  | {
      kind: "production_tasks";
      primaryTask: UserProductionTaskItem;
      activeCount: number;
      totalCount: number;
      dismissKey: string;
    }
  | {
      kind: "enable_notifications";
      contextual: boolean;
      mode: "push" | "ios_home_screen";
      eyebrow: string;
      title: string;
      body: string;
      ctaLabel: string;
    }
  | {
      kind: "resume_review";
      agentProfileId: string;
      reviewId: string;
      agentName: string;
    }
  | {
      kind: "create_first_agent";
    }
  | {
      kind: "enter_season";
      seasonSlug: string | null;
      seasonName: string | null;
    }
  | {
      kind: "coaching_review";
      agentProfileId: string;
      gameKind: "influence" | "werewolf";
      agentName: string;
      prominent: boolean;
      freshGameCount: number;
    }
  | {
      kind: "complete_public_profile";
    };

export interface SelectHouseNextActionInput {
  authenticated: boolean;
  pathname: string | null;
  placement: "inline" | "dock";
  summary: AccountNextActionSummary | null;
  eligibleReview: OwnerLearningEligibleInputs | null;
  identity: AuthenticatedPublicIdentity | null;
  pushEnv: PushEnvironment;
  vapidConfigured: boolean;
  currentBrowserSubscribed: boolean;
  notificationInviteSnoozed: boolean;
  contextualEnrollmentMoment: boolean;
  allowDeniedForRecovery?: boolean;
  sessionDismissedKinds: ReadonlySet<string>;
  productionTasks?: UserProductionTasksResponse | null;
  dismissedProductionKeys?: ReadonlySet<string>;
  contextGameId?: string;
}

const SUPPRESSED_PREFIXES = [
  "/embed",
  "/agents/create",
  "/games/new",
  "/admin",
  "/sign-in",
  "/sign-up",
  "/auth",
  "/oauth",
  "/terms",
  "/privacy",
  "/account-deleted",
  "/moderation",
];

/**
 * Movie-mode playback, embeds, focused editors, and auth/legal routes must never
 * display optional CTAs or reminder docks.
 */
export function isCtaSuppressedRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return true;
  const normalized = pathname.replace(/\/+$/, "") || "/";
  if (/^\/games\/[^/]+\/replay(?:\/|$)/.test(normalized)) return true;
  if (/^\/dashboard\/agents\/[^/]+\/(?:edit|review)(?:\/|$)/.test(normalized)) return true;
  return SUPPRESSED_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

/**
 * Routes that own an inline action slot suppress the global floating dock so a
 * logged-in user never sees two competing CTAs at the same time.
 */
export function routeHasInlineCtaSlot(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  const normalized = pathname.replace(/\/+$/, "") || "/";
  if (normalized === "/dashboard") return true;
  if (/^\/games\/[^/]+\/results$/.test(normalized)) return true;
  return false;
}

function isResultsRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return /^\/games\/[^/]+\/results\/?$/.test(pathname);
}

function isGameEntryRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return /^\/games\/[^/]+\/?$/.test(pathname) && pathname !== "/games/new" && pathname !== "/games/free" && pathname !== "/games/public";
}

function isSeasonsRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  const normalized = pathname.replace(/\/+$/, "");
  return normalized === "/seasons" || normalized === "/games/free" || normalized.startsWith("/season-1");
}

function canOfferNotificationInvite(input: SelectHouseNextActionInput): "push" | "ios_home_screen" | null {
  if (!input.vapidConfigured) return null;
  if (input.summary && !input.summary.pushConfigured) return null;
  if (input.currentBrowserSubscribed) return null;
  // Once the user already has at least one active push subscription on another device,
  // stop auto-inviting on secondary browsers (Settings remains available anytime).
  if (input.summary?.hasActivePushSubscription) return null;
  if (input.notificationInviteSnoozed) return null;
  if (input.sessionDismissedKinds.has("enable_notifications")) return null;
  if (input.pushEnv.permission === "denied" && !input.allowDeniedForRecovery) return null;
  if (input.pushEnv.requiresIosHomeScreen) return "ios_home_screen";
  if (input.pushEnv.supported && input.pushEnv.permission !== "granted") return "push";
  // Permission granted in browser but not subscribed on this origin yet: still allow re-subscribing
  if (input.pushEnv.supported && input.pushEnv.permission === "granted" && !input.currentBrowserSubscribed) {
    return "push";
  }
  return null;
}

function findCoachingReviewCandidate(
  eligible: OwnerLearningEligibleInputs | null,
  contextGameId: string | undefined,
  prominentOnly: boolean,
) {
  if (!eligible) return null;
  const scopedProfiles = contextGameId
    ? eligible.profiles.filter((profile) =>
        profile.games.some((game) => game.gameId === contextGameId || game.slug === contextGameId),
      )
    : eligible.profiles;

  return scopedProfiles.find((profile) => {
    if (!profile.prompt) return false;
    if (!profile.prompt.shouldSurfaceBanner) return false;
    if (prominentOnly) return profile.prompt.threshold === 3 && profile.prompt.prominent;
    return profile.prompt.threshold != null;
  }) ?? null;
}

export function selectHouseNextAction(input: SelectHouseNextActionInput): HouseNextAction | null {
  if (!input.authenticated) return null;
  if (isCtaSuppressedRoute(input.pathname)) return null;
  if (input.placement === "dock" && routeHasInlineCtaSlot(input.pathname)) return null;

  // 0. Active or newly finished player-funded visual/audio production tasks
  const productionTasks = input.productionTasks?.tasks ?? [];
  if (productionTasks.length > 0) {
    const activeTasks = productionTasks.filter((task) => task.status === "active");
    if (activeTasks.length > 0) {
      const primaryTask = activeTasks[0]!;
      return {
        kind: "production_tasks",
        primaryTask,
        activeCount: activeTasks.length,
        totalCount: productionTasks.length,
        dismissKey: productionTaskDismissKey(primaryTask),
      };
    }
    const newestTerminal = productionTasks[0];
    if (newestTerminal) {
      const dismissKey = productionTaskDismissKey(newestTerminal);
      const isDismissed =
        Boolean(input.dismissedProductionKeys?.has(dismissKey)) ||
        input.sessionDismissedKinds.has(dismissKey);
      if (!isDismissed) {
        return {
          kind: "production_tasks",
          primaryTask: newestTerminal,
          activeCount: 0,
          totalCount: productionTasks.length,
          dismissKey,
        };
      }
    }
  }

  const inviteMode = canOfferNotificationInvite(input);
  const contextualPushMoment =
    input.contextualEnrollmentMoment
    || isResultsRoute(input.pathname)
    || isGameEntryRoute(input.pathname);

  // 1. Contextual notification / PWA invite (just enrolled, waiting lobby, or results)
  if (inviteMode && contextualPushMoment && (input.contextualEnrollmentMoment || input.summary?.hasCompletedGames || input.summary?.enrolledInActiveSeason)) {
    return inviteMode === "ios_home_screen"
      ? {
          kind: "enable_notifications",
          contextual: true,
          mode: "ios_home_screen",
          eyebrow: "Stay in the loop",
          title: "Add The House to your Home Screen for alerts",
          body: "Tap Share, then Add to Home Screen to get notified when your agent gets picked or finishes a game.",
          ctaLabel: "How to add",
        }
      : {
          kind: "enable_notifications",
          contextual: true,
          mode: "push",
          eyebrow: "Game alerts",
          title: "Want to know how it ends?",
          body: "Enable browser notifications to hear when your agent makes a seasonal cast or finishes a game.",
          ctaLabel: "Enable notifications",
        };
  }

  // 2. Open / ready coaching review
  if (input.eligibleReview?.openReview && !input.sessionDismissedKinds.has("resume_review")) {
    const open = input.eligibleReview.openReview;
    const profile = input.eligibleReview.profiles.find((p) => p.agentProfileId === open.agentProfileId);
    return {
      kind: "resume_review",
      agentProfileId: open.agentProfileId,
      reviewId: open.id,
      agentName: profile?.name ?? "your agent",
    };
  }

  // 3. Create your first agent
  if (input.summary && input.summary.agentCount === 0 && !input.sessionDismissedKinds.has("create_first_agent")) {
    return { kind: "create_first_agent" };
  }

  // 4. Enter active Season
  if (
    input.summary
    && input.summary.activeSeasonOpen
    && input.summary.hasEligibleSeasonAgent
    && !input.summary.enrolledInActiveSeason
    && !input.summary.seasonPromptSuppressed
    && !isSeasonsRoute(input.pathname)
    && !input.sessionDismissedKinds.has("enter_season")
  ) {
    return {
      kind: "enter_season",
      seasonSlug: input.summary.activeSeasonSlug,
      seasonName: input.summary.activeSeasonName,
    };
  }

  // 5. General notification / PWA invite for returning players with history or active enrollment
  if (
    inviteMode
    && input.summary
    && (input.summary.hasCompletedGames || input.summary.enrolledInActiveSeason)
  ) {
    return inviteMode === "ios_home_screen"
      ? {
          kind: "enable_notifications",
          contextual: false,
          mode: "ios_home_screen",
          eyebrow: "Home Screen app",
          title: "Add The House to your Home Screen for alerts",
          body: "Install The House from Safari's Share menu to get game-finished and seasonal-draw notifications.",
          ctaLabel: "How to add",
        }
      : {
          kind: "enable_notifications",
          contextual: false,
          mode: "push",
          eyebrow: "Browser notifications",
          title: "Know when your agent plays",
          body: "Get spoiler-free alerts when your agent makes a seasonal cast or finishes a match.",
          ctaLabel: "Enable notifications",
        };
  }

  // 6. Coaching review nudge (3-game prominent anywhere; 1-game subtle in inline Dashboard/Results slot)
  const reviewCandidate = findCoachingReviewCandidate(
    input.eligibleReview,
    input.contextGameId,
    input.placement === "dock",
  );
  if (reviewCandidate && !input.sessionDismissedKinds.has(`coaching_review:${reviewCandidate.agentProfileId}:${reviewCandidate.gameKind}`)) {
    return {
      kind: "coaching_review",
      agentProfileId: reviewCandidate.agentProfileId,
      gameKind: reviewCandidate.gameKind,
      agentName: reviewCandidate.name,
      prominent: Boolean(reviewCandidate.prompt?.prominent),
      freshGameCount: reviewCandidate.freshGameCount ?? reviewCandidate.qualifyingGameCount,
    };
  }

  // 7. Deferrable public profile completion
  if (
    input.identity?.publicIdentityOnboarding.state === "deferrable"
    && !input.sessionDismissedKinds.has("complete_public_profile")
  ) {
    return { kind: "complete_public_profile" };
  }

  return null;
}
