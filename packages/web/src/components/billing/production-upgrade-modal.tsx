"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import { gameReplayHref } from "@/lib/game-links";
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
  onClose: () => void;
  onSubmitted?: () => void;
  onOpenTasks?: () => void;
}

function generateRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `upg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function ProductionUpgradeModal({
  gameId,
  gameSlug,
  gameTitle,
  onClose,
  onSubmitted,
  onOpenTasks,
}: ProductionUpgradeModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [quote, setQuote] = useState<ProductionUpgradeQuoteResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [includeAudio, setIncludeAudio] = useState(true);
  const [includeVisuals, setIncludeVisuals] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [justQueued, setJustQueued] = useState<{
    queuedVisualCount: number;
    queuedAudioClipCount: number;
    audioError?: string;
  } | null>(null);
  const initializedSelectionRef = useRef(false);
  const requestIdRef = useRef<string>(generateRequestId());
  const loadEpochRef = useRef(0);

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
    async (opts?: { silent?: boolean }) => {
      const epoch = ++loadEpochRef.current;
      if (!opts?.silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const next = await getProductionUpgradeQuote(gameId);
        if (epoch !== loadEpochRef.current) return;
        setQuote(next);
        setLoadError(null);
        if (!initializedSelectionRef.current) {
          initializedSelectionRef.current = true;
          const canSelectAudio = !next.audio.alreadyComplete && !next.audio.inProgress;
          const canSelectVisuals = !next.visuals.alreadyComplete && !next.visuals.inProgress;
          setIncludeAudio(canSelectAudio);
          setIncludeVisuals(canSelectVisuals);
        } else {
          if (next.audio.alreadyComplete || next.audio.inProgress) setIncludeAudio(false);
          if (next.visuals.alreadyComplete || next.visuals.inProgress) setIncludeVisuals(false);
        }
      } catch (err) {
        if (epoch !== loadEpochRef.current) return;
        if (!opts?.silent) {
          setLoadError(
            err instanceof Error ? err.message : "Could not load production quote.",
          );
        }
      } finally {
        if (epoch === loadEpochRef.current && !opts?.silent) {
          setLoading(false);
        }
      }
    },
    [gameId],
  );

  useEffect(() => {
    void loadQuote();
  }, [loadQuote]);

  // Bounded live poll only while production is actively running and tab is visible.
  const anyActive = Boolean(quote?.anyActive || justQueued);
  useEffect(() => {
    if (!anyActive || quote?.alreadyComplete) return;
    let active = true;
    const poll = () => {
      if (!active || document.hidden) return;
      void loadQuote({ silent: true });
    };
    const timer = window.setInterval(poll, 5_000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [anyActive, loadQuote, quote?.alreadyComplete]);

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
    setSubmitting(true);
    setSubmitError(null);
    setStaleNotice(null);
    try {
      const response = await enqueueProductionUpgrade(quote.gameId, {
        includeAudio: effectiveAudio,
        includeVisuals: effectiveVisuals,
        planHash: quote.planHash,
        requestId: requestIdRef.current,
      });
      setJustQueued({
        queuedVisualCount: response.queuedVisualCount,
        queuedAudioClipCount: response.queuedAudioClipCount,
        audioError: response.audioError?.message,
      });
      // Fresh requestId for any subsequent separate upgrade action
      requestIdRef.current = generateRequestId();
      dispatchHouseProductionUpgradeChanged({
        gameId: response.gameId,
        gameSlug: response.gameSlug,
      });
      onSubmitted?.();
      void loadQuote({ silent: true });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === "stale_plan") {
          setStaleNotice("Media state changed — updated quote loaded below.");
          requestIdRef.current = generateRequestId();
          await loadQuote();
          return;
        }
        if (err.code === "already_in_progress") {
          setStaleNotice("Production is already running for this game.");
          requestIdRef.current = generateRequestId();
          await loadQuote();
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
      setSubmitting(false);
    }
  }

  const displayTitle = quote?.gameTitle ?? gameTitle ?? gameSlug ?? gameId;
  const targetSlug = quote?.gameSlug ?? gameSlug ?? gameId;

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
          {quote && (
            <p className="mt-1 text-xs text-[#b9aa95]">
              {quote.gameKind === "werewolf" ? "Werewolf" : "Influence"} · Unlocked permanently
              for everyone watching this game.
            </p>
          )}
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

      <div className="mt-5 space-y-4">
        {loading && !quote && (
          <p role="status" className="py-6 text-center text-sm text-[#c8bba8]">
            Calculating live production quote…
          </p>
        )}

        {loadError && !quote && (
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
        )}

        {staleNotice && (
          <p role="status" className="rounded-lg border border-amber-400/30 bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-100">
            {staleNotice}
          </p>
        )}

        {submitError && (
          <p role="alert" className="rounded-lg border border-red-400/30 bg-red-950/30 px-3.5 py-2.5 text-xs text-red-200">
            {submitError}
          </p>
        )}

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
              You can close this window and track live progress in the House status bar.
            </p>
            {justQueued.audioError && (
              <p className="text-xs text-amber-200">
                Audio could not be queued: {justQueued.audioError}
              </p>
            )}
          </div>
        )}

        {quote && (
          <>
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
                    onChange={(e) => setIncludeAudio(e.target.checked)}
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
                            ? "Generating…"
                            : `${quote.audio.credits.toLocaleString()} cr`}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-[#b9aa95]">
                      {quote.audio.alreadyComplete
                        ? `All ${quote.audio.totalMoments} spoken beats are voiced.`
                        : quote.audio.inProgress
                          ? "Voice narration and cast lines are currently being generated."
                          : `Full cast voice acting & narration across ${quote.audio.unvoicedMoments} beats.`}
                    </p>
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
                    onChange={(e) => setIncludeVisuals(e.target.checked)}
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
                    <p className="mt-1 text-xs text-[#b9aa95]">
                      {quote.visuals.alreadyComplete
                        ? `All ${quote.visuals.totalScenes} illustrated scenes are published.`
                        : quote.visuals.inProgress
                          ? `${quote.visuals.readyScenes} of ${quote.visuals.totalScenes} scenes ready (${quote.visuals.activeScenes} rendering now).`
                          : `${quote.visuals.missingScenes} illustrated ${quote.visuals.missingScenes === 1 ? "scene" : "scenes"} auto-published to the replay.`}
                    </p>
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
                      Max hold:{" "}
                      <strong className="font-mono text-[#f4dfbd]">
                        {selectedCredits.toLocaleString()} cr
                      </strong>
                    </span>
                  )}
                </div>

                {accountPaused && (
                  <p role="alert" className="rounded-lg border border-red-400/30 bg-red-950/30 px-3.5 py-2.5 text-xs text-red-200">
                    Your credit account is currently paused.
                  </p>
                )}

                {insufficientBalance && (
                  <div
                    role="alert"
                    className="rounded-xl border border-amber-400/40 bg-amber-950/30 p-3.5 space-y-2"
                  >
                    <p className="text-xs text-amber-100">
                      This selection requires up to{" "}
                      <strong className="font-mono">{selectedCredits.toLocaleString()} cr</strong>{" "}
                      and you have{" "}
                      <strong className="font-mono">{quote.wallet.totalCredits.toLocaleString()} cr</strong>.
                      You can top up credits or uncheck one option to fit your balance.
                    </p>
                    <Link
                      href="/pricing#packs"
                      onClick={onClose}
                      className="influence-button-primary inline-flex rounded-lg px-3.5 py-1.5 text-xs font-semibold"
                    >
                      Buy Credits
                    </Link>
                  </div>
                )}

                <p className="text-[11px] text-[#9b8d79]">
                  Unspent or failed scene/clip holds are automatically refunded to your balance.
                </p>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#3a3126] pt-4">
              <div>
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
