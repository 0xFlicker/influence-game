"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname } from "next/navigation";
import { useAuthenticatedPublicIdentity } from "@/app/providers";
import { useAuth } from "@/hooks/use-auth";
import { useRuntimeConfig } from "@/lib/runtime-config";
import {
  dismissOwnerLearningPrompt,
  getAccountNextActions,
  getAuthToken,
  getOwnerLearningEligibleInputs,
  type AccountNextActionSummary,
  type OwnerLearningEligibleInputs,
} from "@/lib/api";
import {
  captureNotificationClickAttribution,
  detectPushEnvironment,
  getCurrentBrowserPushEndpoint,
  HOUSE_ENROLLED_EVENT,
  HOUSE_PUSH_CHANGED_EVENT,
  isNotificationInviteSnoozed,
  snoozeNotificationInvite,
  subscribeCurrentBrowserForPush,
  type PushEnvironment,
  type SubscribeBrowserPushResult,
} from "@/lib/browser-notifications";
import { captureProductEvent } from "@/lib/product-analytics";
import {
  isCtaSuppressedRoute,
  selectHouseNextAction,
  type HouseNextAction,
} from "./house-next-action-model";

interface HouseNextActionContextValue {
  authenticated: boolean;
  summary: AccountNextActionSummary | null;
  eligibleReview: OwnerLearningEligibleInputs | null;
  pushEnv: PushEnvironment;
  currentBrowserSubscribed: boolean;
  vapidPublicKey: string;
  selectAction: (options: { placement: "inline" | "dock"; contextGameId?: string }) => HouseNextAction | null;
  enablePush: () => Promise<SubscribeBrowserPushResult>;
  endPushRecovery: () => void;
  dismissAction: (action: HouseNextAction) => void;
  refresh: () => void;
  openProfileOnboarding: (() => void) | null;
}

const HouseNextActionContext = createContext<HouseNextActionContextValue | null>(null);

const INITIAL_PUSH_ENV: PushEnvironment = {
  supported: false,
  isIos: false,
  isStandalone: false,
  requiresIosHomeScreen: false,
  permission: "unsupported",
};

export function HouseNextActionProvider({
  children,
  onOpenProfileOnboarding,
}: {
  children: React.ReactNode;
  onOpenProfileOnboarding?: () => void;
}) {
  const pathname = usePathname();
  const { authenticated, account } = useAuth();
  const identity = useAuthenticatedPublicIdentity();
  const runtimeConfig = useRuntimeConfig();
  const accountId = account?.id ?? null;

  const [summaryState, setSummaryState] = useState<{ ownerId: string; data: AccountNextActionSummary } | null>(null);
  const [eligibleReviewState, setEligibleReviewState] = useState<{ ownerId: string; data: OwnerLearningEligibleInputs } | null>(null);
  const [pushEnv, setPushEnv] = useState<PushEnvironment>(INITIAL_PUSH_ENV);
  const [currentBrowserSubscribed, setCurrentBrowserSubscribed] = useState(false);
  const [notificationInviteSnoozed, setNotificationInviteSnoozed] = useState(false);
  const [contextualEnrollmentOwnerId, setContextualEnrollmentOwnerId] = useState<string | null>(null);
  const [pushRecoveryOwnerId, setPushRecoveryOwnerId] = useState<string | null>(null);
  const [sessionDismissed, setSessionDismissed] = useState<{ ownerId: string | null; kinds: Set<string> }>({
    ownerId: null,
    kinds: new Set(),
  });

  const summary = accountId && summaryState?.ownerId === accountId ? summaryState.data : null;
  const vapidPublicKey = (runtimeConfig.VAPID_PUBLIC_KEY || summary?.vapidPublicKey || "").trim();
  const eligibleReview = accountId && eligibleReviewState?.ownerId === accountId ? eligibleReviewState.data : null;
  const contextualEnrollmentMoment = Boolean(accountId && contextualEnrollmentOwnerId === accountId);
  const allowDeniedForRecovery = Boolean(accountId && pushRecoveryOwnerId === accountId);
  const sessionDismissedKinds = useMemo(
    () => (sessionDismissed.ownerId === accountId ? sessionDismissed.kinds : new Set<string>()),
    [accountId, sessionDismissed],
  );

  const fetchEpoch = useRef(0);

  // Capture ?notif_src=<category> click-through on landing without adding extra DB traffic.
  useEffect(() => {
    captureNotificationClickAttribution();
  }, [pathname]);

  const refreshBrowserPushState = useCallback(async () => {
    const endpoint = await getCurrentBrowserPushEndpoint();
    setPushEnv(detectPushEnvironment());
    setNotificationInviteSnoozed(isNotificationInviteSnoozed());
    setCurrentBrowserSubscribed(Boolean(endpoint));
  }, []);

  const refreshAccountSignals = useCallback(() => {
    if (!authenticated || !accountId || !getAuthToken()) {
      return;
    }
    const targetOwnerId = accountId;
    const epoch = ++fetchEpoch.current;
    void Promise.all([
      getAccountNextActions().catch(() => null),
      getOwnerLearningEligibleInputs().catch(() => null),
    ]).then(([nextSummary, nextEligible]) => {
      if (epoch !== fetchEpoch.current) return;
      if (nextSummary) setSummaryState({ ownerId: targetOwnerId, data: nextSummary });
      if (nextEligible) setEligibleReviewState({ ownerId: targetOwnerId, data: nextEligible });
    });
  }, [accountId, authenticated]);

  useEffect(() => {
    let active = true;
    void getCurrentBrowserPushEndpoint().then((endpoint) => {
      if (!active) return;
      setPushEnv(detectPushEnvironment());
      setNotificationInviteSnoozed(isNotificationInviteSnoozed());
      setCurrentBrowserSubscribed(Boolean(endpoint));
    });
    return () => {
      active = false;
    };
  }, []);

  // Refresh account CTA signals on authenticated navigation to non-suppressed routes
  // (e.g. returning from /agents/create or a completed coaching review) with zero idle polling.
  useEffect(() => {
    if (isCtaSuppressedRoute(pathname)) return;
    refreshAccountSignals();
  }, [pathname, refreshAccountSignals]);

  useEffect(() => {
    const onEnrolled = () => {
      if (accountId) setContextualEnrollmentOwnerId(accountId);
      refreshAccountSignals();
    };
    const onPushChanged = () => {
      void refreshBrowserPushState();
      refreshAccountSignals();
    };
    const onSessionReady = () => {
      refreshAccountSignals();
    };
    const onAgentCreated = () => {
      refreshAccountSignals();
    };
    window.addEventListener(HOUSE_ENROLLED_EVENT, onEnrolled);
    window.addEventListener(HOUSE_PUSH_CHANGED_EVENT, onPushChanged);
    window.addEventListener("auth:session-ready", onSessionReady);
    window.addEventListener("house:agent-created", onAgentCreated);
    return () => {
      window.removeEventListener(HOUSE_ENROLLED_EVENT, onEnrolled);
      window.removeEventListener(HOUSE_PUSH_CHANGED_EVENT, onPushChanged);
      window.removeEventListener("auth:session-ready", onSessionReady);
      window.removeEventListener("house:agent-created", onAgentCreated);
    };
  }, [accountId, refreshAccountSignals, refreshBrowserPushState]);

  const enablePush = useCallback(async (): Promise<SubscribeBrowserPushResult> => {
    const result = await subscribeCurrentBrowserForPush(vapidPublicKey);
    await refreshBrowserPushState();
    if (result.status === "subscribed") {
      setContextualEnrollmentOwnerId(null);
      setPushRecoveryOwnerId(null);
      refreshAccountSignals();
    } else if (
      accountId
      && (result.status === "denied" || (result.status === "dismissed" && result.quietPromptLikely))
    ) {
      setPushRecoveryOwnerId(accountId);
    }
    return result;
  }, [accountId, refreshAccountSignals, refreshBrowserPushState, vapidPublicKey]);

  const endPushRecovery = useCallback(() => {
    setPushRecoveryOwnerId(null);
  }, []);

  const dismissAction = useCallback((action: HouseNextAction) => {
    captureProductEvent("house_cta_dismissed", { cta_id: action.kind });
    const recordDismissal = (key: string) => {
      setSessionDismissed((prev) => {
        const next = prev.ownerId === accountId ? new Set(prev.kinds) : new Set<string>();
        next.add(key);
        return { ownerId: accountId, kinds: next };
      });
    };
    if (action.kind === "enable_notifications") {
      snoozeNotificationInvite();
      setNotificationInviteSnoozed(true);
      setContextualEnrollmentOwnerId(null);
      setPushRecoveryOwnerId(null);
      recordDismissal("enable_notifications");
      return;
    }
    if (action.kind === "coaching_review") {
      recordDismissal(`coaching_review:${action.agentProfileId}:${action.gameKind}`);
      void dismissOwnerLearningPrompt({
        agentProfileId: action.agentProfileId,
        gameKind: action.gameKind,
      }).then(() => refreshAccountSignals()).catch(() => {});
      return;
    }
    recordDismissal(action.kind);
  }, [accountId, refreshAccountSignals]);

  const selectAction = useCallback(
    (options: { placement: "inline" | "dock"; contextGameId?: string }) =>
      selectHouseNextAction({
        authenticated,
        pathname,
        placement: options.placement,
        summary,
        eligibleReview,
        identity,
        pushEnv,
        vapidConfigured: Boolean(vapidPublicKey),
        currentBrowserSubscribed,
        notificationInviteSnoozed,
        contextualEnrollmentMoment,
        allowDeniedForRecovery,
        sessionDismissedKinds,
        contextGameId: options.contextGameId,
      }),
    [
      allowDeniedForRecovery,
      authenticated,
      contextualEnrollmentMoment,
      currentBrowserSubscribed,
      eligibleReview,
      identity,
      notificationInviteSnoozed,
      pathname,
      pushEnv,
      sessionDismissedKinds,
      summary,
      vapidPublicKey,
    ],
  );

  const value = useMemo<HouseNextActionContextValue>(() => ({
    authenticated,
    summary,
    eligibleReview,
    pushEnv,
    currentBrowserSubscribed,
    vapidPublicKey,
    selectAction,
    enablePush,
    endPushRecovery,
    dismissAction,
    refresh: () => {
      void refreshBrowserPushState();
      refreshAccountSignals();
    },
    openProfileOnboarding: onOpenProfileOnboarding ?? null,
  }), [
    authenticated,
    currentBrowserSubscribed,
    dismissAction,
    eligibleReview,
    enablePush,
    endPushRecovery,
    onOpenProfileOnboarding,
    pushEnv,
    refreshAccountSignals,
    refreshBrowserPushState,
    selectAction,
    summary,
    vapidPublicKey,
  ]);

  return (
    <HouseNextActionContext.Provider value={value}>
      {children}
    </HouseNextActionContext.Provider>
  );
}

export function useHouseNextAction(): HouseNextActionContextValue | null {
  return useContext(HouseNextActionContext);
}
