"use client";

import { subscribeSessionReady } from "@/hooks/use-session-ready";
import {
  useCallback,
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
import { readSessionTokenClaims } from "@/lib/session-token";
import {
  getUserProductionTasks,
  HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT,
  type UserProductionTaskItem,
  type UserProductionTasksResponse,
} from "@/lib/production-upgrade-api";
import {
  ProductionTasksModal,
  resolveTaskRetrySelection,
} from "@/components/billing/production-tasks-modal";
import { ProductionUpgradeModal } from "@/components/billing/production-upgrade-modal";
import {
  isCtaSuppressedRoute,
  selectHouseNextAction,
  type HouseNextAction,
} from "./house-next-action-model";
import {
  HouseNextActionContext,
  useHouseNextAction,
  type HouseNextActionContextValue,
} from "./house-next-action-context";

export { useHouseNextAction, type HouseNextActionContextValue };

const DISMISSED_PROD_TASKS_STORAGE_PREFIX = "house:dismissed-prod-tasks:";
const MAX_PERSISTED_DISMISSED_PROD_KEYS = 30;
const MAX_POST_UPGRADE_SYNC_RETRIES = 3;
const ACCOUNT_SIGNALS_STALE_MS = 60_000;
const SIGNAL_BURST_DEDUPE_MS = 2_000;

function readPersistedDismissedProductionKeys(ownerId: string | null): Set<string> {
  if (!ownerId || typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(`${DISMISSED_PROD_TASKS_STORAGE_PREFIX}${ownerId}`);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === "string"));
  } catch {
    return new Set();
  }
}

function persistDismissedProductionKey(ownerId: string | null, key: string): Set<string> {
  const existing = Array.from(readPersistedDismissedProductionKeys(ownerId));
  const next = existing.filter((entry) => entry !== key);
  next.push(key);
  const trimmed = next.slice(-MAX_PERSISTED_DISMISSED_PROD_KEYS);
  if (ownerId && typeof window !== "undefined") {
    try {
      window.localStorage.setItem(
        `${DISMISSED_PROD_TASKS_STORAGE_PREFIX}${ownerId}`,
        JSON.stringify(trimmed),
      );
    } catch {
      // Ignore storage quota or private-mode errors; session dismissal still applies.
    }
  }
  return new Set(trimmed);
}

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
  const { authenticated, account, tokenClaims } = useAuth();
  const identity = useAuthenticatedPublicIdentity();
  const runtimeConfig = useRuntimeConfig();
  const accountId = authenticated ? (account?.id ?? tokenClaims?.userId ?? null) : null;

  const [summaryState, setSummaryState] = useState<{ ownerId: string; data: AccountNextActionSummary } | null>(null);
  const [eligibleReviewState, setEligibleReviewState] = useState<{ ownerId: string; data: OwnerLearningEligibleInputs } | null>(null);
  const [productionTasksState, setProductionTasksState] = useState<{ ownerId: string; data: UserProductionTasksResponse } | null>(null);
  const [pendingPostUpgradeSyncOwnerId, setPendingPostUpgradeSyncOwnerId] = useState<string | null>(null);
  const postUpgradeSyncFailuresRef = useRef(0);
  const [dismissedProdState, setDismissedProdState] = useState<{ ownerId: string | null; keys: Set<string> }>(() => ({
    ownerId: accountId,
    keys: readPersistedDismissedProductionKeys(accountId),
  }));
  const [tasksModalOwnerId, setTasksModalOwnerId] = useState<string | null>(null);
  const [upgradeModalState, setUpgradeModalState] = useState<{
    ownerId: string;
    task: UserProductionTaskItem;
  } | null>(null);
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
  const productionTasks =
    accountId && productionTasksState?.ownerId === accountId ? productionTasksState.data : null;
  const pendingPostUpgradeSync = Boolean(
    authenticated && accountId && pendingPostUpgradeSyncOwnerId === accountId,
  );
  const dismissedProductionKeys = useMemo(
    () =>
      dismissedProdState.ownerId === accountId
        ? dismissedProdState.keys
        : readPersistedDismissedProductionKeys(accountId),
    [accountId, dismissedProdState],
  );
  const tasksModalOpen = Boolean(authenticated && accountId && tasksModalOwnerId === accountId);
  const activeUpgradeModalTask =
    authenticated && accountId && upgradeModalState?.ownerId === accountId
      ? upgradeModalState.task
      : null;
  const contextualEnrollmentMoment = Boolean(accountId && contextualEnrollmentOwnerId === accountId);
  const allowDeniedForRecovery = Boolean(accountId && pushRecoveryOwnerId === accountId);
  const sessionDismissedKinds = useMemo(
    () => (sessionDismissed.ownerId === accountId ? sessionDismissed.kinds : new Set<string>()),
    [accountId, sessionDismissed],
  );

  const fetchEpoch = useRef(0);
  const productionTasksEpoch = useRef(0);
  const productionPollInFlight = useRef(false);
  const activeAccountIdRef = useRef<string | null>(accountId);
  const lastAccountSignalsAttemptRef = useRef<{ ownerId: string; atMs: number } | null>(null);
  const lastAccountSignalsSuccessRef = useRef<{ ownerId: string; atMs: number } | null>(null);
  const accountSignalsInFlightOwnerRef = useRef<string | null>(null);
  const wasOnSuppressedRouteRef = useRef<boolean>(isCtaSuppressedRoute(pathname));

  // Sync active account ref and invalidate any in-flight production task fetches when account ownership changes.
  useEffect(() => {
    activeAccountIdRef.current = accountId;
    productionTasksEpoch.current += 1;
    productionPollInFlight.current = false;
    postUpgradeSyncFailuresRef.current = 0;
    lastAccountSignalsAttemptRef.current = null;
    lastAccountSignalsSuccessRef.current = null;
    accountSignalsInFlightOwnerRef.current = null;
  }, [accountId, authenticated]);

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

  const refreshProductionTasksOnly = useCallback(() => {
    const token = getAuthToken();
    if (!authenticated || !accountId || !token) {
      return;
    }
    const tokenClaimsUser = readSessionTokenClaims(token)?.userId;
    if (tokenClaimsUser && tokenClaimsUser !== accountId) {
      return;
    }
    const targetOwnerId = accountId;
    const tasksEpoch = ++productionTasksEpoch.current;
    productionPollInFlight.current = true;
    void getUserProductionTasks()
      .then((nextProductionTasks) => {
        if (
          tasksEpoch !== productionTasksEpoch.current ||
          activeAccountIdRef.current !== targetOwnerId
        ) {
          return;
        }
        const latestTokenUser = readSessionTokenClaims(getAuthToken())?.userId;
        if (latestTokenUser && latestTokenUser !== targetOwnerId) {
          return;
        }
        setProductionTasksState({ ownerId: targetOwnerId, data: nextProductionTasks });
        postUpgradeSyncFailuresRef.current = 0;
        setPendingPostUpgradeSyncOwnerId((prev) => (prev === targetOwnerId ? null : prev));
      })
      .catch(() => {
        if (
          tasksEpoch !== productionTasksEpoch.current ||
          activeAccountIdRef.current !== targetOwnerId
        ) {
          return;
        }
        postUpgradeSyncFailuresRef.current += 1;
        if (postUpgradeSyncFailuresRef.current >= MAX_POST_UPGRADE_SYNC_RETRIES) {
          setPendingPostUpgradeSyncOwnerId((prev) => (prev === targetOwnerId ? null : prev));
        }
      })
      .finally(() => {
        if (tasksEpoch === productionTasksEpoch.current) {
          productionPollInFlight.current = false;
        }
      });
  }, [accountId, authenticated]);

  const refreshAccountSignals = useCallback((options?: { force?: boolean; allowFailureRetry?: boolean }) => {
    if (!authenticated || !accountId || !getAuthToken()) {
      return;
    }
    const nowMs = Date.now();
    if (!options?.force) {
      if (accountSignalsInFlightOwnerRef.current === accountId) {
        return;
      }
      const lastAttempt = lastAccountSignalsAttemptRef.current;
      const hasSucceededForAccount = lastAccountSignalsSuccessRef.current?.ownerId === accountId;
      const bypassBurstAfterFailure = Boolean(options?.allowFailureRetry && !hasSucceededForAccount);
      if (
        !bypassBurstAfterFailure
        && lastAttempt?.ownerId === accountId
        && nowMs - lastAttempt.atMs < SIGNAL_BURST_DEDUPE_MS
      ) {
        return;
      }
    }
    const targetOwnerId = accountId;
    const epoch = ++fetchEpoch.current;
    accountSignalsInFlightOwnerRef.current = targetOwnerId;
    lastAccountSignalsAttemptRef.current = { ownerId: targetOwnerId, atMs: nowMs };
    void Promise.all([
      getAccountNextActions().catch(() => null),
      getOwnerLearningEligibleInputs().catch(() => null),
    ]).then(([nextSummary, nextEligible]) => {
      if (epoch !== fetchEpoch.current) return;
      if (nextSummary) setSummaryState({ ownerId: targetOwnerId, data: nextSummary });
      if (nextEligible) setEligibleReviewState({ ownerId: targetOwnerId, data: nextEligible });
      if (nextSummary && nextEligible) {
        lastAccountSignalsSuccessRef.current = { ownerId: targetOwnerId, atMs: Date.now() };
      } else if (lastAccountSignalsSuccessRef.current?.ownerId === targetOwnerId) {
        // Invalidate prior freshness when a current-epoch refresh fails so the
        // next navigation retries instead of serving pre-mutation state for 60s.
        lastAccountSignalsSuccessRef.current = null;
      }
    }).finally(() => {
      if (epoch === fetchEpoch.current && accountSignalsInFlightOwnerRef.current === targetOwnerId) {
        accountSignalsInFlightOwnerRef.current = null;
      }
    });
    refreshProductionTasksOnly();
  }, [accountId, authenticated, refreshProductionTasksOnly]);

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

  // Fetch account CTA signals once per account mount, when returning from a
  // suppressed mutation route (e.g. /agents/create or a completed review), or
  // when stale — avoiding redundant bursts across read-only route transitions.
  useEffect(() => {
    const suppressed = isCtaSuppressedRoute(pathname);
    const returningFromSuppressed = wasOnSuppressedRouteRef.current && !suppressed;
    wasOnSuppressedRouteRef.current = suppressed;
    if (suppressed || !authenticated || !accountId) return;
    const lastSuccess = lastAccountSignalsSuccessRef.current;
    const isFreshForAccount =
      lastSuccess?.ownerId === accountId && Date.now() - lastSuccess.atMs < ACCOUNT_SIGNALS_STALE_MS;
    if (returningFromSuppressed || !isFreshForAccount) {
      // Reserve `force: true` for mutation-driven returns from suppressed routes;
      // ordinary stale navigations respect the in-flight guard while retrying
      // immediately once a failed request has completed.
      refreshAccountSignals({
        force: returningFromSuppressed,
        allowFailureRetry: !isFreshForAccount,
      });
    }
  }, [accountId, authenticated, pathname, refreshAccountSignals]);

  useEffect(() => {
    const onEnrolled = () => {
      if (accountId) setContextualEnrollmentOwnerId(accountId);
      refreshAccountSignals({ force: true });
    };
    const onPushChanged = () => {
      void refreshBrowserPushState();
      refreshAccountSignals({ force: true });
    };
    const onSessionReady = () => {
      refreshAccountSignals({ force: false });
    };
    const onAgentCreated = () => {
      refreshAccountSignals({ force: true });
    };
    const onProductionUpgradeChanged = () => {
      if (accountId) {
        postUpgradeSyncFailuresRef.current = 0;
        setPendingPostUpgradeSyncOwnerId(accountId);
      }
      refreshProductionTasksOnly();
    };
    window.addEventListener(HOUSE_ENROLLED_EVENT, onEnrolled);
    window.addEventListener(HOUSE_PUSH_CHANGED_EVENT, onPushChanged);
    const unsubscribeAuth = subscribeSessionReady(onSessionReady, { ownerId: accountId });
    window.addEventListener("house:agent-created", onAgentCreated);
    window.addEventListener(HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT, onProductionUpgradeChanged);
    return () => {
      window.removeEventListener(HOUSE_ENROLLED_EVENT, onEnrolled);
      window.removeEventListener(HOUSE_PUSH_CHANGED_EVENT, onPushChanged);
      unsubscribeAuth();
      window.removeEventListener("house:agent-created", onAgentCreated);
      window.removeEventListener(HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT, onProductionUpgradeChanged);
    };
  }, [accountId, refreshAccountSignals, refreshBrowserPushState, refreshProductionTasksOnly]);

  // Bounded 5s visibility-gated polling ONLY while the user has active production tasks
  // OR is retrying an initial post-enqueue task sync after a transient failure.
  const activeProductionCount = productionTasks?.activeCount ?? 0;
  useEffect(() => {
    if (!authenticated || !accountId || (activeProductionCount <= 0 && !pendingPostUpgradeSync)) {
      return;
    }
    if (isCtaSuppressedRoute(pathname) && !tasksModalOpen) return;
    const poll = () => {
      if (document.hidden || productionPollInFlight.current) return;
      refreshProductionTasksOnly();
    };
    const timer = window.setInterval(poll, 5_000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [
    accountId,
    activeProductionCount,
    authenticated,
    pathname,
    pendingPostUpgradeSync,
    refreshProductionTasksOnly,
    tasksModalOpen,
  ]);

  const enablePush = useCallback(async (): Promise<SubscribeBrowserPushResult> => {
    const result = await subscribeCurrentBrowserForPush(vapidPublicKey);
    await refreshBrowserPushState();
    if (result.status === "subscribed") {
      setContextualEnrollmentOwnerId(null);
      setPushRecoveryOwnerId(null);
      refreshAccountSignals({ force: true });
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
    if (action.kind === "production_tasks") {
      recordDismissal(action.dismissKey);
      const persisted = persistDismissedProductionKey(accountId, action.dismissKey);
      setDismissedProdState({ ownerId: accountId, keys: persisted });
      return;
    }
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
      }).then(() => refreshAccountSignals({ force: true })).catch(() => {});
      return;
    }
    recordDismissal(action.kind);
  }, [accountId, refreshAccountSignals]);

  const openProductionTasks = useCallback(() => {
    if (!authenticated || !accountId) return;
    setTasksModalOwnerId(accountId);
    refreshProductionTasksOnly();
  }, [accountId, authenticated, refreshProductionTasksOnly]);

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
        productionTasks,
        dismissedProductionKeys,
        contextGameId: options.contextGameId,
      }),
    [
      allowDeniedForRecovery,
      authenticated,
      contextualEnrollmentMoment,
      currentBrowserSubscribed,
      dismissedProductionKeys,
      eligibleReview,
      identity,
      notificationInviteSnoozed,
      pathname,
      productionTasks,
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
    productionTasks,
    pushEnv,
    currentBrowserSubscribed,
    vapidPublicKey,
    selectAction,
    enablePush,
    endPushRecovery,
    dismissAction,
    refresh: () => {
      void refreshBrowserPushState();
      refreshAccountSignals({ force: true });
    },
    openProductionTasks,
    openProfileOnboarding: onOpenProfileOnboarding ?? null,
  }), [
    authenticated,
    currentBrowserSubscribed,
    dismissAction,
    eligibleReview,
    enablePush,
    endPushRecovery,
    onOpenProfileOnboarding,
    openProductionTasks,
    productionTasks,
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
      {tasksModalOpen && (
        <ProductionTasksModal
          tasks={productionTasks?.tasks ?? []}
          onClose={() => setTasksModalOwnerId(null)}
          onUpgradeGame={(task) => {
            setTasksModalOwnerId(null);
            if (accountId) {
              setUpgradeModalState({ ownerId: accountId, task });
            }
          }}
        />
      )}
      {activeUpgradeModalTask && accountId && (
        <ProductionUpgradeModal
          key={`${accountId}:${activeUpgradeModalTask.gameId}`}
          gameId={activeUpgradeModalTask.gameId}
          gameSlug={activeUpgradeModalTask.gameSlug}
          gameTitle={activeUpgradeModalTask.gameTitle}
          initialSelection={resolveTaskRetrySelection(activeUpgradeModalTask)}
          onClose={() => setUpgradeModalState(null)}
          onOpenTasks={() => {
            setUpgradeModalState(null);
            openProductionTasks();
          }}
        />
      )}
    </HouseNextActionContext.Provider>
  );
}
