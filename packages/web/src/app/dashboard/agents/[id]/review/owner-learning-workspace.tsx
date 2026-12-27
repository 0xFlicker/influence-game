"use client";

import { captureSession, useSessionReady } from "@/hooks/use-session-ready";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ApiError,
  applyOwnerLearningReview,
  dismissOwnerLearningPrompt,
  getAgent,
  getAuthToken,
  getOwnerLearningEligibleInputs,
  getOwnerLearningReview,
  getOwnerLearningReviewStatus,
  preflightOwnerLearningReview,
  recordOwnerLearningMcpOfferViewed,
  recordOwnerLearningRecommendationsViewed,
  resolveOwnerLearningReview,
  retryOwnerLearningReview,
  startOwnerLearningReview,
  type OwnerLearningEligibleInputs,
  type OwnerLearningModelTier,
  type OwnerLearningPreflight,
  type OwnerLearningReview,
  type OwnerLearningReviewScope,
  type OwnerLearningReviewStatus,
  type SavedAgent,
} from "@/lib/api";
import { OwnerLearningEntryView, resolveReviewTierCreditCost } from "./owner-learning-entry";
import { OwnerLearningReviewView, type OwnerLearningApplySelection } from "./owner-learning-review";
import { formatAvailabilityTimestamp, isReviewPolling, reviewPath } from "./owner-learning-model";
import { AgentBrainMemoryPanel } from "../agent-memory-notebook";
import type { AgentMemoryNotebookView } from "@/lib/agent-memory-api";

function defaultSelectedGameIds(profile: OwnerLearningEligibleInputs["profiles"][number]): string[] {
  if (profile.recommendedGameIds.length > 0) return profile.recommendedGameIds;
  // Manual review entry when all games are older than the last review: preselect newest 1-3 so user can inspect immediately.
  return profile.games.slice(0, 3).map((game) => game.gameId);
}

export function OwnerLearningEntryWorkspace({ agentId }: { agentId: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const initialKindParam = searchParams.get("game") === "werewolf" ? "werewolf" : "influence";
  const initialKindRef = useRef<"influence" | "werewolf">(initialKindParam);
  const userSelectionRef = useRef<{ routeAgentId: string; profileId: string; gameKind: "influence" | "werewolf" } | null>(null);
  const [gameKind, setGameKind] = useState<"influence" | "werewolf">(initialKindParam);
  const [eligible, setEligible] = useState<OwnerLearningEligibleInputs | null>(null);
  const [agent, setAgent] = useState<SavedAgent | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState(agentId);
  const [selectedGameIds, setSelectedGameIds] = useState<string[]>([]);
  const [reviewScope, setReviewScope] = useState<OwnerLearningReviewScope>("strategy_only");
  const [modelTier, setModelTier] = useState<OwnerLearningModelTier>("balanced");
  const [includePendingMemory, setIncludePendingMemory] = useState(true);
  const [memoryView, setMemoryView] = useState<AgentMemoryNotebookView | null>(null);
  const userChoseModelTierRef = useRef(false);
  const [preflight, setPreflight] = useState<OwnerLearningPreflight | null>(null);
  const [loading, setLoading] = useState(true);
  const [preflightPending, setPreflightPending] = useState(false);
  const [preflightFailed, setPreflightFailed] = useState(false);
  const [preflightNonce, setPreflightNonce] = useState(0);
  const [startPhase, setStartPhase] = useState<"idle" | "starting" | "opening">("idle");
  const startPending = startPhase !== "idle";
  const [notice, setNotice] = useState<string | null>(null);
  const preflightRequest = useRef(0);
  const startIdentity = useRef<{ selection: string; key: string } | null>(null);

  const loadEligible = useCallback(async (isCurrent = captureSession().isCurrent) => {
    if (!getAuthToken()) return;
    try {
      const next = await getOwnerLearningEligibleInputs();
      if (!isCurrent()) return;
      const userSelection = userSelectionRef.current?.routeAgentId === agentId
        ? userSelectionRef.current
        : null;
      const requestedProfileId = userSelection?.profileId ?? agentId;
      const requestedKind = userSelection?.gameKind ?? initialKindRef.current;
      // Stay anchored to the explicitly requested agent so owners never lose access
      // to that agent's Brain memory/privacy controls or accidentally edit another agent (F-007).
      const exactMatch = next.profiles.find(
        (entry) => entry.agentProfileId === requestedProfileId && entry.gameKind === requestedKind,
      );
      const sameAgentFallback = next.profiles.find(
        (entry) => entry.agentProfileId === requestedProfileId,
      );
      const profile = exactMatch ?? (userSelection ? null : sameAgentFallback) ?? null;
      setEligible(next);
      if (
        !userChoseModelTierRef.current
        && next.reviewPricing?.hasGameMasterPass
        && !next.reviewPricing.privileged
        && (next.credit.mode === "unlimited" || next.credit.balance === 1)
      ) {
        setModelTier("high_craft");
      }
      if (profile) {
        setGameKind(profile.gameKind);
        setSelectedProfileId(profile.agentProfileId);
        setSelectedGameIds(defaultSelectedGameIds(profile));
      } else {
        setGameKind(requestedKind);
        setSelectedProfileId(requestedProfileId);
        setSelectedGameIds([]);
      }
      setPreflightFailed(false);
      setNotice(null);
    } catch (error) {
      if (isCurrent()) setNotice(apiMessage(error, "Could not load eligible review inputs."));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [agentId]);

  useSessionReady(loadEligible);

  useEffect(() => {
    if (!selectedProfileId) return;
    let current = true;
    setAgent(null);
    getAgent(selectedProfileId).then((value) => { if (current) setAgent(value); }).catch(() => { if (current) setAgent(null); });
    return () => { current = false; };
  }, [selectedProfileId]);

  const hasEligible = eligible !== null;

  useEffect(() => {
    const requestId = ++preflightRequest.current;
    if (!hasEligible || selectedGameIds.length === 0) {
      setPreflightPending(false);
      setPreflight(null);
      setPreflightFailed(false);
      return;
    }
    setPreflightPending(true);
    setPreflightFailed(false);
    preflightOwnerLearningReview({ agentProfileId: selectedProfileId, gameIds: selectedGameIds })
      .then((next) => {
        if (requestId !== preflightRequest.current) return;
        setPreflight(next);
        setPreflightFailed(false);
        setNotice(null);
      })
      .catch((error) => {
        if (requestId !== preflightRequest.current) return;
        setPreflight(null);
        setPreflightFailed(true);
        setNotice(apiMessage(error, "The selected facts could not be loaded."));
      })
      .finally(() => {
        if (requestId === preflightRequest.current) setPreflightPending(false);
      });
  }, [hasEligible, preflightNonce, selectedGameIds, selectedProfileId]);

  function changeGameKind(nextKind: "influence" | "werewolf") {
    if (!eligible || startPending) return;
    userSelectionRef.current = { routeAgentId: agentId, profileId: selectedProfileId, gameKind: nextKind };
    setGameKind(nextKind);
    setIncludePendingMemory(true);
    window.history.replaceState(null, "", `${window.location.pathname}?game=${nextKind}`);
    const matchingProfile = eligible.profiles.find(
      (entry) => entry.agentProfileId === selectedProfileId && entry.gameKind === nextKind,
    );
    setSelectedGameIds(matchingProfile ? defaultSelectedGameIds(matchingProfile) : []);
    setPreflight(null);
    setPreflightFailed(false);
    setNotice(null);
    startIdentity.current = null;
  }

  function changeProfile(profileId: string, kind = gameKind) {
    if (startPending) return;
    const profile = eligible?.profiles.find((entry) => entry.agentProfileId === profileId && entry.gameKind === kind)
      ?? eligible?.profiles.find((entry) => entry.agentProfileId === profileId);
    const nextKind = profile?.gameKind ?? kind;
    userSelectionRef.current = { routeAgentId: agentId, profileId, gameKind: nextKind };
    setGameKind(nextKind);
    setMemoryView(null);
    setIncludePendingMemory(true);
    window.history.replaceState(null, "", `${window.location.pathname}?game=${nextKind}`);
    setSelectedProfileId(profileId);
    setSelectedGameIds(profile ? defaultSelectedGameIds(profile) : []);
    setPreflight(null);
    setPreflightFailed(false);
    setNotice(null);
    startIdentity.current = null;
  }

  function retryPreflight() {
    if (selectedGameIds.length === 0 || startPending) return;
    setNotice(null);
    setPreflightFailed(false);
    setPreflightNonce((current) => current + 1);
  }

  function toggleGame(gameId: string) {
    if (startPending) return;
    setSelectedGameIds((current) => {
      if (current.includes(gameId)) {
        return current.length === 1 ? current : current.filter((entry) => entry !== gameId);
      }
      return current.length >= 3 ? current : [...current, gameId];
    });
    setPreflightFailed(false);
    setNotice(null);
    startIdentity.current = null;
  }

  const activeMemoryView =
    memoryView?.agentProfileId === selectedProfileId ? memoryView : null;

  const handleMemoryViewLoaded = useCallback(
    (next: AgentMemoryNotebookView | null) => {
      if (next && next.agentProfileId !== selectedProfileId) return;
      setMemoryView(next);
    },
    [selectedProfileId],
  );

  async function startReview() {
    if (!eligible || !preflight || startPending) return;
    const tierCreditCost = resolveReviewTierCreditCost(eligible, modelTier);
    const usesHouseCredits = tierCreditCost > 0;
    const pendingInMode = gameKind === "werewolf"
      ? (activeMemoryView?.pendingWerewolfCount ?? 0)
      : (activeMemoryView?.pendingInfluenceCount ?? 0);
    const shouldIncludePending = Boolean(
      activeMemoryView?.entitled && pendingInMode > 0 && includePendingMemory,
    );
    const selection = `${selectedProfileId}:${selectedGameIds.join(",")}:${reviewScope}:${modelTier}:${usesHouseCredits ? "credits" : "earned"}:${shouldIncludePending ? "with-pending" : "no-pending"}`;
    if (!startIdentity.current || startIdentity.current.selection !== selection) {
      startIdentity.current = {
        selection,
        key: `web-review-${globalThis.crypto.randomUUID()}`,
      };
    }
    let navigating = false;
    setStartPhase("starting");
    setNotice(null);
    try {
      const result = await startOwnerLearningReview({
        agentProfileId: selectedProfileId,
        gameIds: selectedGameIds,
        idempotencyKey: startIdentity.current.key,
        reviewScope,
        ...(eligible.canSelectModelTier || usesHouseCredits ? { modelTier } : {}),
        ...(usesHouseCredits ? { useHouseCredits: true } : {}),
        ...(shouldIncludePending ? { includePendingMemory: true } : {}),
      });
      if (result.reviewId) {
        let targetAgentId = selectedProfileId;
        if (result.status === "existing_open_review") {
          const refreshed = await getOwnerLearningEligibleInputs();
          setEligible(refreshed);
          targetAgentId = refreshed.openReview?.agentProfileId ?? selectedProfileId;
        }
        // Keep the busy state locked while Next.js loads the review route so the entry
        // buttons ("Start", "Not now", etc.) never flash back to interactive before unmount.
        router.replace(reviewPath(targetAgentId, result.reviewId));
        navigating = true;
        setStartPhase("opening");
        return;
      }
      if (result.preflight) setPreflight(result.preflight);
      setNotice(startResultMessage(result.status, result.nextEligibleAt));
      await loadEligible();
    } catch (error) {
      try {
        const refreshed = await getOwnerLearningEligibleInputs();
        setEligible(refreshed);
        if (refreshed.openReview) {
          router.replace(reviewPath(refreshed.openReview.agentProfileId, refreshed.openReview.id));
          navigating = true;
          setStartPhase("opening");
          return;
        }
      } catch {
        // The original request error remains the useful recovery message.
      }
      setNotice(apiMessage(error, "The review start could not be confirmed. Try again to resume."));
    } finally {
      if (!navigating) setStartPhase("idle");
    }
  }

  async function dismissPrompt() {
    if (startPending) return;
    try {
      await dismissOwnerLearningPrompt({ agentProfileId: selectedProfileId, gameKind });
      router.push(`/dashboard/agents/${encodeURIComponent(selectedProfileId)}`);
    } catch (error) {
      setNotice(apiMessage(error, "The prompt could not be dismissed."));
    }
  }

  if (loading || !eligible) {
    return <div className="olm-loading" role="status">Loading recorded game facts…</div>;
  }

  const activeProfile = eligible.profiles.find(
    (profile) => profile.agentProfileId === selectedProfileId && profile.gameKind === gameKind,
  );
  const canDismiss = Boolean(
    activeProfile?.prompt?.shouldSurfaceBanner
      ?? (eligible.prompt.threshold && !eligible.prompt.suppressedByDismissal),
  );

  const totalPendingMemory =
    (activeMemoryView?.pendingInfluenceCount ?? 0) + (activeMemoryView?.pendingWerewolfCount ?? 0);
  const modePendingMemory =
    gameKind === "werewolf"
      ? (activeMemoryView?.pendingWerewolfCount ?? 0)
      : (activeMemoryView?.pendingInfluenceCount ?? 0);
  const modeApprovedMemory = (
    gameKind === "werewolf"
      ? (activeMemoryView?.notebook.werewolfPlaybook ?? [])
      : (activeMemoryView?.notebook.influencePlaybook ?? [])
  ).length;

  return (
    <OwnerLearningEntryView
      eligible={eligible}
      gameKind={gameKind}
      agent={agent}
      selectedProfileId={selectedProfileId}
      selectedGameIds={selectedGameIds}
      reviewScope={reviewScope}
      modelTier={modelTier}
      preflight={preflight}
      preflightPending={preflightPending}
      preflightFailed={preflightFailed}
      startPending={startPending}
      startPhase={startPhase}
      notice={notice}
      totalPendingMemoryCount={totalPendingMemory}
      modePendingMemoryCount={activeMemoryView?.entitled ? modePendingMemory : 0}
      modeApprovedMemoryCount={activeMemoryView?.entitled ? modeApprovedMemory : 0}
      includePendingMemory={includePendingMemory}
      onToggleIncludePendingMemory={(next) => {
        if (startPending) return;
        setIncludePendingMemory(next);
        startIdentity.current = null;
      }}
      memoryPanel={
        <AgentBrainMemoryPanel
          key={selectedProfileId}
          agentId={selectedProfileId}
          gameKind={gameKind}
          profileHref={agent?.profileHref}
          onViewLoaded={handleMemoryViewLoaded}
        />
      }
      onChangeGameKind={changeGameKind}
      onChangeProfile={(id) => changeProfile(id)}
      onToggleGame={toggleGame}
      onRetryPreflight={retryPreflight}
      onChangeReviewScope={(nextScope) => {
        if (startPending) return;
        setReviewScope(nextScope);
        startIdentity.current = null;
      }}
      onChangeModelTier={(nextTier) => {
        if (startPending) return;
        userChoseModelTierRef.current = true;
        setModelTier(nextTier);
        startIdentity.current = null;
      }}
      onStart={() => void startReview()}
      onDismiss={canDismiss ? () => void dismissPrompt() : undefined}
    />
  );
}

export function OwnerLearningReviewWorkspace({
  agentId,
  reviewId,
  onNavigate,
}: {
  agentId: string;
  reviewId: string;
  onNavigate?: (href: string) => void;
}) {
  const [review, setReview] = useState<OwnerLearningReview | null>(null);
  const [agent, setAgent] = useState<SavedAgent | null>(null);
  const [mcpConnectionState, setMcpConnectionState] = useState<"connected" | "not_connected">("not_connected");
  const [activeGameId, setActiveGameId] = useState("");
  const [pendingAction, setPendingAction] = useState<"retry" | "apply" | "resolve" | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const viewedReviewId = useRef<string | null>(null);
  const offeredReviewId = useRef<string | null>(null);
  const previousState = useRef<string | null>(null);
  const previousStage = useRef<string | null>(null);
  const previousLogicalCallCount = useRef<number>(0);
  const previousHasCheckpoint = useRef<boolean>(false);
  const redirectOnApplyRef = useRef(false);
  const terminalFocus = useRef<HTMLDivElement | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [retryingCheck, setRetryingCheck] = useState(false);
  const statusRequest = useRef<Promise<boolean> | null>(null);
  const polling = review ? isReviewPolling(review) : false;
  const pollingModeration = review != null
    && review.resolution == null
    && review.applyDisposition === "submitted"
    && review.applySubmissionState === "reviewing";

  const navigateTo = useCallback((href: string) => {
    if (onNavigate) {
      onNavigate(href);
    } else if (typeof window !== "undefined") {
      window.location.assign(href);
    }
  }, [onNavigate]);

  const loadReview = useCallback(async (announceErrors = true, isCurrent = captureSession().isCurrent) => {
    if (!getAuthToken()) return null;
    try {
      const next = await getOwnerLearningReview(reviewId, agentId);
      if (!isCurrent()) return null;
      setCheckFailed(false);
      setReview(next);
      previousStage.current = next.stage;
      previousLogicalCallCount.current = next.logicalCallCount;
      previousHasCheckpoint.current = Boolean(next.liveThemes?.length);
      setActiveGameId((current) => current || next.selectedGameIds[0] || "");
      setError(null);
      return next;
    } catch (nextError) {
      if (announceErrors && isCurrent()) setError(apiMessage(nextError, "Review unavailable."));
      return null;
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [agentId, reviewId]);

  const pollReview = useCallback((manualRetry = false): Promise<boolean> => {
    if (statusRequest.current) return statusRequest.current;
    if (manualRetry) setRetryingCheck(true);
    const request = (async () => {
      if (!getAuthToken()) {
        setError("Sign in again to check this review.");
        return false;
      }
      try {
        const status = await getOwnerLearningReviewStatus(reviewId, agentId);
        const leftPreparing = previousStage.current === "preparing_evidence"
          && status.stage !== "preparing_evidence";
        const stageChanged = previousStage.current !== null && status.stage !== previousStage.current;
        const checkpointAdvanced = Boolean(status.hasCheckpoint)
          && (
            !previousHasCheckpoint.current
            || status.logicalCallCount !== previousLogicalCallCount.current
            || stageChanged
          );
        previousStage.current = status.stage;
        previousLogicalCallCount.current = status.logicalCallCount;
        previousHasCheckpoint.current = Boolean(status.hasCheckpoint);
        if (isReviewStatusTerminal(status) || leftPreparing || checkpointAdvanced) {
          const next = await getOwnerLearningReview(reviewId, agentId);
          setReview(next);
          setActiveGameId((current) => current || next.selectedGameIds[0] || "");
          if (redirectOnApplyRef.current) {
            if (next.resolution === "applied" || next.resolution === "manual_update") {
              redirectOnApplyRef.current = false;
              navigateTo(agentAppliedHref(next));
              return false;
            }
            if (!(next.applyDisposition === "submitted" && next.applySubmissionState === "reviewing")) {
              redirectOnApplyRef.current = false;
            }
          }
        } else {
          const statusFields: Omit<OwnerLearningReviewStatus, "hasCheckpoint"> = {
            analysisStatus: status.analysisStatus,
            stage: status.stage,
            executionPhase: status.executionPhase,
            capacitySubstatus: status.capacitySubstatus,
            resolution: status.resolution,
            proposalFingerprint: status.proposalFingerprint,
            safeFailureCode: status.safeFailureCode,
            retryable: status.retryable,
            ownerRetriesRemaining: status.ownerRetriesRemaining,
            logicalCallCount: status.logicalCallCount,
            diveCount: status.diveCount,
            applyDisposition: status.applyDisposition,
            applySubmissionState: status.applySubmissionState ?? null,
            updatedAt: status.updatedAt,
            resolvedAt: status.resolvedAt,
          };
          setReview((current) => {
            if (!current || reviewStatusSignature(current) === reviewStatusSignature(statusFields)) return current;
            return { ...current, ...statusFields };
          });
        }
        setCheckFailed(false);
        setError(null);
        return !isReviewStatusTerminal(status);
      } catch (pollError) {
        setCheckFailed(true);
        if (isRetryableOwnerLearningPollError(pollError)) return true;
        setError(apiMessage(pollError, "Review unavailable."));
        return false;
      }
    })();
    statusRequest.current = request;
    return request.finally(() => {
      statusRequest.current = null;
      if (manualRetry) setRetryingCheck(false);
    });
  }, [agentId, navigateTo, reviewId]);

  const loadWorkspace = useCallback((isCurrent: () => boolean) => {
    if (!getAuthToken()) return;
    void loadReview(true, isCurrent);
    getAgent(agentId)
      .then((next) => { if (isCurrent()) setAgent(next); })
      .catch(() => { if (isCurrent()) setAgent(null); });
    getOwnerLearningEligibleInputs()
      .then((eligible) => { if (isCurrent()) setMcpConnectionState(eligible.mcp.connectionState); })
      .catch(() => { if (isCurrent()) setMcpConnectionState("not_connected"); });
  }, [agentId, loadReview]);
  useSessionReady(loadWorkspace);

  useEffect(() => {
    if (!polling) return;
    // Crisp polling cadence for fast Lambda execution; back off gently if a
    // submitted moderation check waits longer than ordinary automated screening.
    const delays = pollingModeration
      ? [1_500, 1_500, 2_000, 2_500, 3_000, 3_000, 3_000, 3_000, 5_000, 10_000]
      : [1_500, 1_500, 2_000, 2_500, 3_000];
    let cancelled = false;
    let attempt = 0;
    let timer = 0;
    const poll = async () => {
      const continuePolling = await pollReview();
      if (cancelled || !continuePolling) return;
      timer = window.setTimeout(() => void poll(), delays[Math.min(attempt++, delays.length - 1)]);
    };
    timer = window.setTimeout(() => void poll(), delays[0]);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [pollReview, polling, pollingModeration]);

  useEffect(() => {
    if (!review) return;
    const state = `${review.analysisStatus}:${review.stage}:${review.resolution ?? "open"}`;
    const becameTerminal = previousState.current != null
      && state !== previousState.current
      && (review.resolution != null || ["ready", "no_change", "failed"].includes(review.analysisStatus));
    previousState.current = state;
    if (becameTerminal) terminalFocus.current?.focus({ preventScroll: true });
  }, [review]);

  useEffect(() => {
    if (!review || review.analysisStatus !== "ready" || viewedReviewId.current === review.id) return;
    viewedReviewId.current = review.id;
    void recordOwnerLearningRecommendationsViewed(review.id).catch(() => undefined);
  }, [review]);

  useEffect(() => {
    if (
      !review
      || offeredReviewId.current === review.id
      || !["queued", "retry_queued", "running", "ready"].includes(review.analysisStatus)
      || review.resolution != null
    ) return;
    offeredReviewId.current = review.id;
    void recordOwnerLearningMcpOfferViewed(review.id).catch(() => undefined);
  }, [review]);

  async function mutate(
    action: "retry" | "apply" | "resolve",
    request: () => Promise<unknown>,
  ) {
    if (pendingAction) return;
    setPendingAction(action);
    setNotice(null);
    if (action === "apply") redirectOnApplyRef.current = true;
    try {
      await request();
      const next = await loadReview();
      if (action === "apply" && next) {
        if (next.resolution === "applied" || next.resolution === "manual_update") {
          redirectOnApplyRef.current = false;
          navigateTo(agentAppliedHref(next));
          return;
        }
        if (!(next.applyDisposition === "submitted" && next.applySubmissionState === "reviewing")) {
          redirectOnApplyRef.current = false;
        }
      }
    } catch (mutationError) {
      const reconciled = await loadReview(false);
      if (action === "apply") {
        if (reconciled && (reconciled.resolution === "applied" || reconciled.resolution === "manual_update")) {
          redirectOnApplyRef.current = false;
          navigateTo(agentAppliedHref(reconciled));
          return;
        }
        if (!(reconciled?.applyDisposition === "submitted" && reconciled.applySubmissionState === "reviewing")) {
          redirectOnApplyRef.current = false;
        }
      }
      if (!reconciled) setNotice(apiMessage(mutationError, "The action could not be confirmed."));
      else setNotice("The review was refreshed from its persisted state.");
    } finally {
      setPendingAction(null);
    }
  }

  if (loading) return <div className="olm-loading" role="status">Opening your coaching review…</div>;
  if (error || !review) {
    return (
      <section className="olm-empty">
        <p className="olm-kicker">Coaching review</p>
        <h1>Review unavailable.</h1>
        <p>{error ?? "This review could not be found for the selected agent."}</p>
        <a href={`/dashboard/agents/${encodeURIComponent(agentId)}`} className="olm-button olm-button-secondary">Back to agent</a>
      </section>
    );
  }

  return (
    <div ref={terminalFocus} tabIndex={-1} className="olm-focus-shell">
      <span className="sr-only" aria-live="polite">{reviewStatusAnnouncement(review)}</span>
      <OwnerLearningReviewView
        review={review}
        statusCheck={polling && checkFailed ? (
          <div className="olm-status-check" role="status">
            <span>Unable to check status</span>
            <span aria-hidden="true"> · </span>
            <button
              type="button"
              onClick={() => { void pollReview(true); }}
              disabled={retryingCheck}
            >
              {retryingCheck ? "Retrying…" : "Try again"}
            </button>
          </div>
        ) : null}
        agent={agent}
        activeGameId={activeGameId}
        pendingAction={pendingAction}
        notice={notice}
        mcpConnectionState={mcpConnectionState}
        onSelectGame={setActiveGameId}
        onRetry={() => void mutate("retry", () => retryOwnerLearningReview(review.id))}
        onApply={(selection?: OwnerLearningApplySelection) => {
          const fingerprint = review.proposalFingerprint;
          if (!fingerprint) return;
          void mutate("apply", () => applyOwnerLearningReview(review.id, fingerprint, selection));
        }}
        onResolve={(resolution) => void mutate("resolve", () => resolveOwnerLearningReview(review.id, resolution))}
      />
    </div>
  );
}

function reviewStatusSignature(review: Omit<OwnerLearningReviewStatus, "hasCheckpoint">): string {
  return [
    review.analysisStatus,
    review.stage,
    review.executionPhase ?? "",
    review.capacitySubstatus ?? "",
    review.resolution ?? "",
    review.proposalFingerprint ?? "",
    review.safeFailureCode ?? "",
    review.retryable ? "1" : "0",
    review.logicalCallCount,
    review.diveCount,
    review.applyDisposition,
    review.applySubmissionState ?? "",
    review.resolvedAt ?? "",
  ].join(":");
}

function isReviewStatusTerminal(review: OwnerLearningReviewStatus): boolean {
  return !isReviewPolling(review);
}

function agentAppliedHref(review: OwnerLearningReview): string {
  const appliedFields = review.application?.appliedFieldChanges
    ? Object.keys(review.application.appliedFieldChanges)
    : [];
  const touchesProfile = appliedFields.some((field) => field !== "strategyStyle" && field !== "werewolfStrategyStyle");
  const params = new URLSearchParams({
    reviewApplied: review.resolution === "manual_update" ? "manual_update" : "applied",
    reviewId: review.id,
    game: review.gameKind,
    ...(touchesProfile ? { scope: "profile" } : {}),
  });
  return `/dashboard/agents/${encodeURIComponent(review.agentProfileId)}?${params.toString()}`;
}

function startResultMessage(status: string, nextEligibleAt: string | null): string {
  if (status === "awaiting_evidence") return "The selected early exits need more game evidence before coaching can run.";
  if (status === "generation_unavailable") return "Coaching review is temporarily unavailable. Your review slot was not used.";
  if (status === "no_credit") return "Complete another qualifying game to unlock the next review.";
  if (status === "rolling_limited") {
    return nextEligibleAt
      ? `The next review can start ${formatAvailabilityTimestamp(nextEligibleAt)}.`
      : "No review slot is currently available.";
  }
  return "The review state changed. The latest persisted state is shown.";
}

function apiMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.code === "unavailable") return "Review unavailable.";
    return error.message || fallback;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

function isRetryableOwnerLearningPollError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  if (error.status === 401 || error.status === 403 || error.status === 404) return false;
  return error.retryable === true || error.status === 408 || error.status === 429 || error.status >= 500;
}

function reviewStatusAnnouncement(review: OwnerLearningReview): string {
  if (review.resolution) return `Review resolved: ${review.resolution.replaceAll("_", " ")}.`;
  if (review.applyDisposition === "submitted") {
    return review.applySubmissionState === "reviewing"
      ? "Update submitted for automated safety review."
      : "Update submitted and awaiting moderation review.";
  }
  if (review.analysisStatus === "ready") return "Review analysis is ready.";
  if (review.analysisStatus === "no_change") return "Review complete. No strategy change is recommended.";
  if (review.analysisStatus === "failed") return "Review analysis was interrupted.";
  return `Review stage: ${review.stage.replaceAll("_", " ")}.`;
}
