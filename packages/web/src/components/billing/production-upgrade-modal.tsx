"use client";

import { subscribeAuthSessionEvents } from "@/lib/auth-session-events";
import Link from "next/link";
import { useCallback, useContext, useEffect, useId, useRef, useState } from "react";
import { InfluenceAuthContext } from "@/hooks/use-auth";
import { ApiError, getAuthToken } from "@/lib/api";
import { gameReplayHref } from "@/lib/game-links";
import { readSessionTokenClaims } from "@/lib/session-token";
import {
  dispatchHouseProductionUpgradeChanged,
  enqueueProductionUpgrade,
  getProductionUpgradeQuote,
  type ProductionUpgradeQuoteResponse,
} from "@/lib/production-upgrade-api";

export interface ProductionUpgradeModalProps {
  gameId: string;
  gameSlug?: string;
  gameTitle?: string;
  /** Optional default checkbox selection when opened from a specific task retry. */
  initialSelection?: {
    audio?: boolean;
    visuals?: boolean;
  };
  onClose: () => void;
  onSubmitted?: () => void;
  onOpenTasks?: () => void;
}

const MAX_POST_SUBMIT_REFRESH_RETRIES = 3;

function generateRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `upg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function browserTokenOwnerId(): string | null {
  const token = getAuthToken();
  if (!token) return null;
  const claims = readSessionTokenClaims(token);
  return claims?.userId ?? null;
}

export function ProductionUpgradeModal({
  gameId,
  gameSlug,
  gameTitle,
  initialSelection,
  onClose,
  onSubmitted,
  onOpenTasks,
}: ProductionUpgradeModalProps) {
  const auth = useContext(InfluenceAuthContext);
  const currentOwnerId = auth?.authenticated
    ? (auth.account?.id ?? auth.tokenClaims?.userId ?? null)
    : null;
  const initialOwnerIdRef = useRef<string | null>(currentOwnerId);
  const currentOwnerIdRef = useRef<string | null>(currentOwnerId);
  const hasAuthContextRef = useRef<boolean>(Boolean(auth));
  const initialSelectionRef = useRef(initialSelection);
  const onCloseRef = useRef(onClose);
  const mountedRef = useRef(true);

  useEffect(() => {
    currentOwnerIdRef.current = currentOwnerId;
    hasAuthContextRef.current = Boolean(auth);
  }, [auth, currentOwnerId]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [quote, setQuote] = useState<ProductionUpgradeQuoteResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [includeAudio, setIncludeAudio] = useState(initialSelection?.audio ?? true);
  const [includeVisuals, setIncludeVisuals] = useState(initialSelection?.visuals ?? true);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [awaitingFirstActiveRefresh, setAwaitingFirstActiveRefresh] = useState(false);
  const [justQueued, setJustQueued] = useState<{
    queuedVisualCount: number;
    queuedAudioClipCount: number;
    audioError?: string;
  } | null>(null);
  const initializedSelectionRef = useRef(false);
  const requestIdRef = useRef<{ selectionKey: string; requestId: string }>({
    selectionKey: "",
    requestId: generateRequestId(),
  });
  const getSelectionRequestId = (selectionKey: string): string => {
    if (requestIdRef.current.selectionKey !== selectionKey) {
      requestIdRef.current = { selectionKey, requestId: generateRequestId() };
    }
    return requestIdRef.current.requestId;
  };
  const resetSelectionRequestId = () => {
    requestIdRef.current = { selectionKey: "", requestId: generateRequestId() };
  };
  const loadEpochRef = useRef(0);
  const refreshTokenSeqRef = useRef(0);
  const inflightRefreshTokenRef = useRef<number | null>(null);
  const awaitingFirstActiveRefreshRef = useRef(false);
  const postSubmitFailuresRef = useRef(0);

  useEffect(() => {
    awaitingFirstActiveRefreshRef.current = awaitingFirstActiveRefresh;
  }, [awaitingFirstActiveRefresh]);

  const hasOwnerDrift = useCallback((): boolean => {
    if (hasAuthContextRef.current && currentOwnerIdRef.current !== initialOwnerIdRef.current) {
      return true;
    }
    const tokenUser = browserTokenOwnerId();
    if (initialOwnerIdRef.current && tokenUser && tokenUser !== initialOwnerIdRef.current) {
      return true;
    }
    return false;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadEpochRef.current += 1;
    };
  }, []);

  // Immediately close and invalidate pending state if the user signs out, switches
  // accounts in this tab, or another tab replaces the shared browser session token.
  useEffect(() => {
    if (hasOwnerDrift()) {
      loadEpochRef.current += 1;
      setQuote(null);
      onCloseRef.current();
      return;
    }
    const onStorageOrAuthChange = () => {
      if (hasOwnerDrift()) {
        loadEpochRef.current += 1;
        setQuote(null);
        onCloseRef.current();
      }
    };
    window.addEventListener("storage", onStorageOrAuthChange);
    const unsubscribeAuth = subscribeAuthSessionEvents({
      "auth:session-ready": onStorageOrAuthChange,
    });
    return () => {
      window.removeEventListener("storage", onStorageOrAuthChange);
      unsubscribeAuth();
    };
  }, [currentOwnerId, hasOwnerDrift]);

  useEffect(() => {
    const dialog = dialogRef.current;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    if (dialog && typeof dialog.showModal === "function" && !dialog.open) {
      dialog.showModal();
    }
    document.body.style.overflow = "hidden";
    return () => {
      if (dialog && typeof dialog.close === "function" && dialog.open) {
        dialog.close();
      }
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);

  const loadQuote = useCallback(
    async (opts?: { silent?: boolean; isPostSubmit?: boolean }): Promise<boolean> => {
      if (hasOwnerDrift()) {
        if (mountedRef.current) {
          setQuote(null);
          onCloseRef.current();
        }
        return false;
      }
      const ownerAtStart = currentOwnerIdRef.current;
      const epoch = ++loadEpochRef.current;
      const refreshToken = ++refreshTokenSeqRef.current;
      inflightRefreshTokenRef.current = refreshToken;
      if (!opts?.silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const next = await getProductionUpgradeQuote(gameId);
        if (
          !mountedRef.current ||
          epoch !== loadEpochRef.current ||
          currentOwnerIdRef.current !== ownerAtStart ||
          hasOwnerDrift()
        ) {
          return false;
        }
        setQuote(next);
        setLoadError(null);
        postSubmitFailuresRef.current = 0;
        setAwaitingFirstActiveRefresh(false);
        if (!initializedSelectionRef.current) {
          initializedSelectionRef.current = true;
          const canSelectAudio = !next.audio.alreadyComplete && !next.audio.inProgress;
          const canSelectVisuals = !next.visuals.alreadyComplete && !next.visuals.inProgress;
          const explicit = initialSelectionRef.current;
          if (explicit) {
            // Respect explicit retry selection strictly: never silently switch to an unrelated
            // paid modality if the requested retry target already finished or started elsewhere.
            const nextAudio = canSelectAudio && Boolean(explicit.audio);
            const nextVisuals = canSelectVisuals && Boolean(explicit.visuals);
            setIncludeAudio(nextAudio);
            setIncludeVisuals(nextVisuals);
            if (!nextAudio && !nextVisuals && (canSelectAudio || canSelectVisuals)) {
              setStaleNotice(
                "The requested retry is already complete or running. Select another option below if you want to add it.",
              );
            }
          } else {
            setIncludeAudio(canSelectAudio);
            setIncludeVisuals(canSelectVisuals);
          }
        } else {
          if (next.audio.alreadyComplete || next.audio.inProgress) setIncludeAudio(false);
          if (next.visuals.alreadyComplete || next.visuals.inProgress) setIncludeVisuals(false);
        }
        return true;
      } catch (err) {
        if (
          !mountedRef.current ||
          epoch !== loadEpochRef.current ||
          currentOwnerIdRef.current !== ownerAtStart
        ) {
          return false;
        }
        if (opts?.isPostSubmit) {
          postSubmitFailuresRef.current += 1;
          if (postSubmitFailuresRef.current >= MAX_POST_SUBMIT_REFRESH_RETRIES) {
            setAwaitingFirstActiveRefresh(false);
            setLoadError(
              "Production was queued, but live status could not be refreshed. Click Try again to check progress.",
            );
          }
          return false;
        }
        if (!opts?.silent) {
          setLoadError(
            err instanceof Error ? err.message : "Could not load production quote.",
          );
        }
        return false;
      } finally {
        if (inflightRefreshTokenRef.current === refreshToken) {
          inflightRefreshTokenRef.current = null;
        }
        if (mountedRef.current && epoch === loadEpochRef.current && !opts?.silent) {
          setLoading(false);
        }
      }
    },
    [gameId, hasOwnerDrift],
  );

  useEffect(() => {
    void loadQuote();
  }, [loadQuote]);

  // Bounded live poll ONLY while production is actively running (or awaiting the first
  // authoritative refresh immediately after submit, up to bounded retries) and tab is visible.
  const shouldPoll = Boolean(
    (awaitingFirstActiveRefresh || quote?.anyActive) && !quote?.alreadyComplete,
  );
  useEffect(() => {
    if (!shouldPoll) return;
    let active = true;
    const poll = () => {
      if (!active || document.hidden || inflightRefreshTokenRef.current !== null) return;
      const isPostSubmit = awaitingFirstActiveRefreshRef.current;
      void loadQuote({
        silent: !isPostSubmit,
        isPostSubmit,
      });
    };
    const timer = window.setInterval(poll, 5_000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [shouldPoll, loadQuote]);

  const canSelectAudio = Boolean(quote && !quote.audio.alreadyComplete && !quote.audio.inProgress);
  const canSelectVisuals = Boolean(
    quote && !quote.visuals.alreadyComplete && !quote.visuals.inProgress,
  );
  const effectiveAudio = canSelectAudio && includeAudio;
  const effectiveVisuals = canSelectVisuals && includeVisuals;
  const selectedCredits =
    (effectiveAudio ? (quote?.audio.credits ?? 0) : 0) +
    (effectiveVisuals ? (quote?.visuals.credits ?? 0) : 0);
  const insufficientBalance = Boolean(
    quote &&
      !quote.operatorExempt &&
      selectedCredits > 0 &&
      quote.wallet.totalCredits < selectedCredits,
  );
  const accountPaused = Boolean(quote && !quote.operatorExempt && quote.wallet.paused);

  const actionLabel = (() => {
    if (submitting) return "Starting production…";
    if (!effectiveAudio && !effectiveVisuals) return "Select Audio or Visuals";
    const scope =
      effectiveAudio && effectiveVisuals
        ? "Produce both"
        : effectiveAudio
          ? "Produce audio"
          : "Produce visuals";
    if (quote?.operatorExempt) return `${scope} (${selectedCredits.toLocaleString()} cr · Admin)`;
    return `${scope} (${selectedCredits.toLocaleString()} cr)`;
  })();

  async function handleSubmit() {
    if (!quote || submitting || (!effectiveAudio && !effectiveVisuals)) return;
    if (insufficientBalance || accountPaused) return;
    if (hasOwnerDrift()) {
      setQuote(null);
      onClose();
      return;
    }
    const ownerAtSubmit = currentOwnerIdRef.current;
    setSubmitting(true);
    setSubmitError(null);
    setStaleNotice(null);
    const selectionKey = `${effectiveAudio ? 1 : 0}:${effectiveVisuals ? 1 : 0}`;
    const submitRequestId = getSelectionRequestId(selectionKey);
    try {
      const response = await enqueueProductionUpgrade(quote.gameId, {
        includeAudio: effectiveAudio,
        includeVisuals: effectiveVisuals,
        planHash: quote.planHash,
        requestId: submitRequestId,
      });
      // Guard against unmount or account replacement while the request was in flight
      if (!mountedRef.current || currentOwnerIdRef.current !== ownerAtSubmit || hasOwnerDrift()) {
        return;
      }
      // Invalidate the submitted quote immediately so a failed post-submit refresh can
      // never leave the old idle quote actionable with a fresh request ID.
      setQuote(null);
      setLoadError(null);
      setLoading(true);
      postSubmitFailuresRef.current = 0;
      setJustQueued({
        queuedVisualCount: response.queuedVisualCount,
        queuedAudioClipCount: response.queuedAudioClipCount,
        audioError: response.audioError?.message,
      });
      setAwaitingFirstActiveRefresh(true);
      awaitingFirstActiveRefreshRef.current = true;
      resetSelectionRequestId();
      dispatchHouseProductionUpgradeChanged({
        gameId: response.gameId,
        gameSlug: response.gameSlug,
      });
      onSubmitted?.();
      // loadQuote claims inflightRefreshTokenRef synchronously so subsequent polls
      // and visibility events cannot overlap or invalidate this refresh.
      void loadQuote({ silent: true, isPostSubmit: true });
    } catch (err) {
      if (!mountedRef.current || currentOwnerIdRef.current !== ownerAtSubmit || hasOwnerDrift()) {
        return;
      }
      if (err instanceof ApiError) {
        if (err.code === "stale_plan" || err.code === "already_in_progress") {
          const messageAfterRefresh =
            err.code === "stale_plan"
              ? "Media state changed — updated quote loaded below."
              : err.message || "Production is already running for this game.";
          setQuote(null);
          setStaleNotice(null);
          resetSelectionRequestId();
          const refreshed = await loadQuote();
          if (refreshed && mountedRef.current) {
            setStaleNotice(messageAfterRefresh);
          }
          return;
        }
        if (err.code === "request_conflict") {
          resetSelectionRequestId();
          setSubmitError(err.message);
          return;
        }
        if (err.code === "insufficient_credits") {
          setSubmitError(err.message);
          await loadQuote({ silent: true });
          return;
        }
        setSubmitError(err.message);
      } else {
        setSubmitError(err instanceof Error ? err.message : "Could not start production.");
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }

  const displayTitle = quote?.gameTitle ?? gameTitle ?? gameSlug ?? gameId;
  const targetSlug = quote?.gameSlug ?? gameSlug ?? gameId;
  const showSkeleton = !quote && !loadError && (loading || awaitingFirstActiveRefresh);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        if (!submitting) onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
      className="m-auto w-[min(540px,calc(100%-2rem))] max-h-[90dvh] overflow-y-auto rounded-2xl border border-amber-400/25 bg-[#14110e] p-6 text-left text-[#efe8dc] shadow-2xl backdrop:bg-black/75"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-[#d6b579]">
            ✨ Post-game production
          </p>
          <h2 id={titleId} className="mt-1 font-serif text-2xl text-[#f7efe2]">
            {displayTitle}
          </h2>
          <p className="mt-1 min-h-[1rem] text-xs text-[#b9aa95]">
            {quote ? (
              <>
                {quote.gameKind === "werewolf" ? "Werewolf" : "Influence"} · Unlocked permanently
                for everyone watching this game.
              </>
            ) : (
              "Unlocked permanently for everyone watching this game."
            )}
          </p>
        </div>
        <button
          type="button"
          disabled={submitting}
          onClick={onClose}
          aria-label="Close production modal"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#65513a] text-[#e9d1aa] transition-colors hover:bg-white/5 disabled:opacity-50"
        >
          ×
        </button>
      </div>

      {/* Protect the entire billing/quote body from analytics session capture */}
      <div
        className="ph-no-capture mt-5 flex min-h-[372px] flex-col justify-between space-y-4"
        data-analytics-private
        aria-busy={showSkeleton}
      >
        {showSkeleton && (
          <>
            <div className="space-y-3" role="status" aria-live="polite">
              <span className="sr-only">
                {awaitingFirstActiveRefresh
                  ? "Refreshing live production status…"
                  : "Calculating live production quote…"}
              </span>

              {justQueued && (
                <span className="sr-only">
                  Production queued. You can close this window and track live progress in the House status bar.
                </span>
              )}

              {/* Voice Audio skeleton card */}
              <div className="flex items-start gap-3 rounded-xl border border-[#3a3126] bg-white/[0.02] p-4">
                <span className="mt-1 h-4 w-4 shrink-0 rounded bg-white/10 animate-pulse" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-semibold text-[#f7efe2]/70">Voice Audio</span>
                    <span className="h-4 w-16 rounded bg-amber-200/15 animate-pulse" aria-hidden="true" />
                  </div>
                  <div className="mt-1 flex min-h-[20px] items-center">
                    <div className="h-3.5 w-4/5 rounded bg-white/10 animate-pulse" aria-hidden="true" />
                  </div>
                </div>
              </div>

              {/* Visual Scenes skeleton card */}
              <div className="flex items-start gap-3 rounded-xl border border-[#3a3126] bg-white/[0.02] p-4">
                <span className="mt-1 h-4 w-4 shrink-0 rounded bg-white/10 animate-pulse" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm font-semibold text-[#f7efe2]/70">Visual Scenes</span>
                    <span className="h-4 w-16 rounded bg-amber-200/15 animate-pulse" aria-hidden="true" />
                  </div>
                  <div className="mt-1 flex min-h-[20px] items-center">
                    <div className="h-3.5 w-3/4 rounded bg-white/10 animate-pulse" aria-hidden="true" />
                  </div>
                </div>
              </div>

              {/* Wallet balance bar skeleton */}
              <div className="flex items-center justify-between gap-2 rounded-xl border border-[#3a3126] bg-black/30 px-4 py-3">
                <span className="h-4 w-32 rounded bg-white/10 animate-pulse" aria-hidden="true" />
                <span className="h-4 w-24 rounded bg-white/10 animate-pulse" aria-hidden="true" />
              </div>

              {/* Fixed-height status/notice slot (matches loaded state to prevent reflow) */}
              <div className="flex h-[56px] items-center text-[11px] leading-4 text-[#9b8d79]">
                <span className="line-clamp-2">
                  Credits are charged when you start and refunded automatically on failure.
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#3a3126] pt-4">
              <span className="inline-flex items-center gap-2 text-xs text-[#b9aa95]">
                <span
                  className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-[#d6b579]/30 border-t-[#d6b579]"
                  aria-hidden="true"
                />
                {awaitingFirstActiveRefresh ? "Updating live status…" : "Calculating live quote…"}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="influence-button-quiet rounded-lg px-3.5 py-2 text-xs"
                >
                  {justQueued ? "Done" : "Cancel"}
                </button>
                <button
                  type="button"
                  disabled
                  className="influence-button-primary rounded-lg px-4 py-2 text-xs font-semibold opacity-50"
                >
                  {awaitingFirstActiveRefresh ? "Refreshing…" : "Calculating quote…"}
                </button>
              </div>
            </div>
          </>
        )}

        {loadError && !quote && (
          <>
            <div className="space-y-4">
              {justQueued && (
                <div role="status" className="rounded-xl border border-emerald-400/30 bg-emerald-950/30 p-4 space-y-2">
                  <p className="text-sm font-semibold text-emerald-100">
                    Production queued!
                  </p>
                  <p className="text-xs text-emerald-200/85 leading-relaxed">
                    {justQueued.queuedVisualCount > 0 &&
                      `${justQueued.queuedVisualCount} visual ${justQueued.queuedVisualCount === 1 ? "scene" : "scenes"} queued. `}
                    {justQueued.queuedAudioClipCount > 0 &&
                      `Voice audio (${justQueued.queuedAudioClipCount} clips) queued. `}
                  </p>
                </div>
              )}
              <div role="alert" className="rounded-xl border border-red-400/30 bg-red-950/30 p-4 text-sm text-red-200 space-y-3">
                <p>{loadError}</p>
                <button
                  type="button"
                  onClick={() => void loadQuote()}
                  className="influence-button-secondary rounded-lg px-3 py-1.5 text-xs"
                >
                  Try again
                </button>
              </div>
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-[#3a3126] pt-4">
              <div>
                {onOpenTasks && justQueued && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenTasks();
                    }}
                    className="text-xs text-[#e0c79e] underline underline-offset-4 hover:text-[#f7efe2]"
                  >
                    View all production tasks
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={onClose}
                className="influence-button-quiet rounded-lg px-3.5 py-2 text-xs"
              >
                {justQueued ? "Done" : "Close"}
              </button>
            </div>
          </>
        )}

        {quote && (
          <>
            <div className="space-y-3">
              {quote.alreadyComplete ? (
                <div className="rounded-xl border border-emerald-400/30 bg-emerald-950/25 p-4 space-y-3">
                  <p className="text-sm font-semibold text-emerald-100">
                    Visuals &amp; audio are ready!
                  </p>
                  <p className="text-xs text-emerald-200/80">
                    Full voice acting and illustrated scenes are published for this replay.
                  </p>
                  <Link
                    href={gameReplayHref(targetSlug)}
                    onClick={onClose}
                    className="influence-button-primary inline-flex rounded-lg px-4 py-2 text-xs font-semibold"
                  >
                    Watch replay →
                  </Link>
                </div>
              ) : (
                <div className="space-y-3">
                  {/* Voice Audio option card */}
                  <label
                    className={`flex items-start gap-3 rounded-xl border p-4 transition-colors ${
                      canSelectAudio
                        ? effectiveAudio
                          ? "cursor-pointer border-amber-400/50 bg-amber-950/25"
                          : "cursor-pointer border-[#4a3d2d] bg-white/[0.02] hover:border-[#786145]"
                        : "cursor-default border-[#3a3126] bg-white/[0.015] opacity-80"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={effectiveAudio}
                      disabled={!canSelectAudio || submitting}
                      onChange={(e) => {
                        setIncludeAudio(e.target.checked);
                        setSubmitError(null);
                        setStaleNotice(null);
                      }}
                      className="mt-1 h-4 w-4 accent-[#d6b579]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-sm font-semibold text-[#f7efe2]">
                          Voice Audio
                        </span>
                        <span className="font-mono text-xs font-semibold text-[#f4dfbd]">
                          {quote.audio.alreadyComplete
                            ? "Already produced ✓"
                            : quote.audio.inProgress
                              ? (quote.audio.totalClips ?? 0) > 0
                                ? `Generating (${quote.audio.readyClips ?? 0}/${quote.audio.totalClips})…`
                                : "Generating…"
                              : `${quote.audio.credits.toLocaleString()} cr`}
                        </span>
                      </div>
                      {quote.audio.inProgress ? (
                        <div className="mt-1 flex min-h-[20px] items-center">
                          <div
                            className="h-1.5 w-full overflow-hidden rounded-full bg-white/10"
                            role="progressbar"
                            aria-valuenow={
                              (quote.audio.totalClips ?? 0) > 0
                                ? Math.round(((quote.audio.readyClips ?? 0) / quote.audio.totalClips!) * 100)
                                : 0
                            }
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label="Voice audio generation progress"
                          >
                            <div
                              className={`h-full rounded-full bg-[#d6b579] transition-all duration-300 ${
                                (quote.audio.readyClips ?? 0) === 0 ? "animate-pulse" : ""
                              }`}
                              style={{
                                width: `${Math.max(
                                  4,
                                  (quote.audio.totalClips ?? 0) > 0
                                    ? Math.round(((quote.audio.readyClips ?? 0) / quote.audio.totalClips!) * 100)
                                    : 6,
                                )}%`,
                              }}
                            />
                          </div>
                        </div>
                      ) : (
                        <p className="mt-1 min-h-[20px] text-xs leading-5 text-[#b9aa95]">
                          {quote.audio.alreadyComplete
                            ? `All ${quote.audio.totalMoments} spoken beats are voiced.`
                            : `Full cast voice acting & narration across ${quote.audio.unvoicedMoments} beats.`}
                        </p>
                      )}
                    </div>
                  </label>

                  {/* Visual Scenes option card */}
                  <label
                    className={`flex items-start gap-3 rounded-xl border p-4 transition-colors ${
                      canSelectVisuals
                        ? effectiveVisuals
                          ? "cursor-pointer border-amber-400/50 bg-amber-950/25"
                          : "cursor-pointer border-[#4a3d2d] bg-white/[0.02] hover:border-[#786145]"
                        : "cursor-default border-[#3a3126] bg-white/[0.015] opacity-80"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={effectiveVisuals}
                      disabled={!canSelectVisuals || submitting}
                      onChange={(e) => {
                        setIncludeVisuals(e.target.checked);
                        setSubmitError(null);
                        setStaleNotice(null);
                      }}
                      className="mt-1 h-4 w-4 accent-[#d6b579]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-sm font-semibold text-[#f7efe2]">
                          Visual Scenes
                        </span>
                        <span className="font-mono text-xs font-semibold text-[#f4dfbd]">
                          {quote.visuals.alreadyComplete
                            ? "Already produced ✓"
                            : quote.visuals.inProgress
                              ? `Generating (${quote.visuals.readyScenes}/${quote.visuals.totalScenes})…`
                              : `${quote.visuals.credits.toLocaleString()} cr`}
                        </span>
                      </div>
                      {quote.visuals.inProgress ? (
                        <div className="mt-1 flex min-h-[20px] items-center">
                          <div
                            className="h-1.5 w-full overflow-hidden rounded-full bg-white/10"
                            role="progressbar"
                            aria-valuenow={
                              quote.visuals.totalScenes > 0
                                ? Math.round((quote.visuals.readyScenes / quote.visuals.totalScenes) * 100)
                                : 0
                            }
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-label="Visual scenes generation progress"
                          >
                            <div
                              className={`h-full rounded-full bg-[#d6b579] transition-all duration-300 ${
                                quote.visuals.readyScenes === 0 ? "animate-pulse" : ""
                              }`}
                              style={{
                                width: `${Math.max(
                                  4,
                                  quote.visuals.totalScenes > 0
                                    ? Math.round((quote.visuals.readyScenes / quote.visuals.totalScenes) * 100)
                                    : 6,
                                )}%`,
                              }}
                            />
                          </div>
                        </div>
                      ) : (
                        <p className="mt-1 min-h-[20px] text-xs leading-5 text-[#b9aa95]">
                          {quote.visuals.alreadyComplete
                            ? `All ${quote.visuals.totalScenes} illustrated scenes are published.`
                            : `${quote.visuals.missingScenes} illustrated ${quote.visuals.missingScenes === 1 ? "scene" : "scenes"} auto-published to the replay.`}
                        </p>
                      )}
                    </div>
                  </label>

                  {/* Privacy-masked wallet balance & hold summary */}
                  <div
                    className="ph-no-capture flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#3a3126] bg-black/30 px-4 py-3 text-xs"
                    data-analytics-private
                  >
                    <span className="text-[#c8bba8]">
                      Your balance:{" "}
                      <strong className="font-mono text-[#f4dfbd]">
                        {quote.wallet.totalCredits.toLocaleString()} cr
                      </strong>
                      {quote.operatorExempt && (
                        <span className="ml-2 text-[#d6b579]">(Admin/Producer — free)</span>
                      )}
                    </span>
                    {(effectiveAudio || effectiveVisuals) && (
                      <span className="text-[#c8bba8]">
                        Total:{" "}
                        <strong className="font-mono text-[#f4dfbd]">
                          {selectedCredits.toLocaleString()} cr
                        </strong>
                      </span>
                    )}
                  </div>

                  {/* Fixed-height status/notice slot: swaps in-place for errors, stale quotes,
                      paused accounts, or insufficient balance without reflowing modal height.
                      Preserves server/partial-queue error copy alongside the Buy Credits action
                      whenever the refreshed balance cannot cover the current selection. */}
                  {(() => {
                    const showBuyCredits = insufficientBalance && !accountPaused;
                    if (submitError) {
                      return (
                        <div
                          role="alert"
                          data-testid="production-modal-status-slot"
                          data-analytics-private
                          className="ph-no-capture flex h-[56px] items-center justify-between gap-3 rounded-xl border border-red-400/35 bg-red-950/35 px-3.5 text-xs text-red-200"
                        >
                          <span className="line-clamp-2 leading-4" title={submitError}>
                            {submitError}
                          </span>
                          {showBuyCredits && (
                            <Link
                              href="/pricing#packs"
                              onClick={onClose}
                              className="influence-button-primary shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold"
                            >
                              Buy Credits
                            </Link>
                          )}
                        </div>
                      );
                    }
                    if (justQueued?.audioError) {
                      const audioErrText = accountPaused
                        ? `Audio could not be queued: ${justQueued.audioError} (Account paused.)`
                        : `Audio could not be queued: ${justQueued.audioError}`;
                      return (
                        <div
                          role="alert"
                          data-testid="production-modal-status-slot"
                          data-analytics-private
                          className="ph-no-capture flex h-[56px] items-center justify-between gap-3 rounded-xl border border-amber-400/35 bg-amber-950/35 px-3.5 text-xs text-amber-200"
                        >
                          <span className="line-clamp-2 leading-4" title={audioErrText}>
                            {audioErrText}
                          </span>
                          {showBuyCredits && (
                            <Link
                              href="/pricing#packs"
                              onClick={onClose}
                              className="influence-button-primary shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold"
                            >
                              Buy Credits
                            </Link>
                          )}
                        </div>
                      );
                    }
                    if (accountPaused) {
                      return (
                        <div
                          role="alert"
                          data-testid="production-modal-status-slot"
                          className="flex h-[56px] items-center rounded-xl border border-red-400/35 bg-red-950/35 px-3.5 text-xs text-red-200"
                        >
                          <span className="line-clamp-2 leading-4">
                            Your credit account is currently paused.
                          </span>
                        </div>
                      );
                    }
                    if (insufficientBalance) {
                      return (
                        <div
                          role="alert"
                          data-testid="production-modal-status-slot"
                          data-analytics-private
                          className="ph-no-capture flex h-[56px] items-center justify-between gap-3 rounded-xl border border-amber-400/40 bg-amber-950/35 px-3.5 text-xs text-amber-100"
                        >
                          <span className="line-clamp-2 leading-4">
                            Need{" "}
                            <strong className="font-mono">{selectedCredits.toLocaleString()} cr</strong>{" "}
                            (have{" "}
                            <strong className="font-mono">
                              {quote.wallet.totalCredits.toLocaleString()} cr
                            </strong>
                            ). Uncheck one or top up.
                          </span>
                          <Link
                            href="/pricing#packs"
                            onClick={onClose}
                            className="influence-button-primary shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold"
                          >
                            Buy Credits
                          </Link>
                        </div>
                      );
                    }
                    if (staleNotice) {
                      return (
                        <div
                          role="status"
                          data-testid="production-modal-status-slot"
                          className="flex h-[56px] items-center rounded-xl border border-amber-400/35 bg-amber-950/35 px-3.5 text-xs text-amber-100"
                        >
                          <span className="line-clamp-2 leading-4" title={staleNotice}>
                            {staleNotice}
                          </span>
                        </div>
                      );
                    }
                    return (
                      <div
                        data-testid="production-modal-status-slot"
                        className="flex h-[56px] items-center text-[11px] leading-4 text-[#9b8d79]"
                      >
                        <span className="line-clamp-2">
                          Credits are charged when you start and refunded automatically on failure.
                        </span>
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#3a3126] pt-4">
              <div className="flex items-center gap-3 text-xs">
                {justQueued && (
                  <span role="status" className="font-medium text-emerald-300">
                    ✓ Queued
                  </span>
                )}
                {onOpenTasks && (quote.anyActive || justQueued) && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenTasks();
                    }}
                    className="text-xs text-[#e0c79e] underline underline-offset-4 hover:text-[#f7efe2]"
                  >
                    View all production tasks
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={onClose}
                  className="influence-button-quiet rounded-lg px-3.5 py-2 text-xs"
                >
                  {justQueued || quote.alreadyComplete ? "Done" : "Cancel"}
                </button>
                {!quote.alreadyComplete && (canSelectAudio || canSelectVisuals) && (
                  <button
                    type="button"
                    disabled={
                      submitting ||
                      (!effectiveAudio && !effectiveVisuals) ||
                      insufficientBalance ||
                      accountPaused
                    }
                    onClick={() => void handleSubmit()}
                    className="influence-button-primary rounded-lg px-4 py-2 text-xs font-semibold disabled:opacity-50"
                  >
                    {actionLabel}
                  </button>
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
