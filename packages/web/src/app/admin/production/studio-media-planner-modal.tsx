"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  formatCredits,
  formatUsdFromMicrousd,
  type CreditQuote,
} from "@influence/engine/credit-metering";
import type { ProductionAudience } from "@influence/engine/production-moments";
import {
  STUDIO_MEDIA_PLAN_MAX_MOMENTS,
  decodeStudioMediaEnqueueRequest,
  decodeStudioMediaEnqueueResponse,
  decodeStudioMediaPlanRequest,
  decodeStudioMediaPlanResponse,
  type StudioGeminiDeliveryMode,
  type StudioMediaEnqueueResponse,
  type StudioMediaPlanResponse,
} from "@influence/engine/production-studio-contracts";
import {
  DEFAULT_VISUAL_IMAGE_MODEL,
  VISUAL_IMAGE_MODEL_OPTIONS,
  type VisualImageModelId,
} from "@influence/engine/visual-mode";
import { apiFetch } from "@/lib/api";
import { productionGameRoot } from "@/lib/production-studio";
import { invalidateStudioTasks } from "@/lib/production-studio-tasks";
import { ingestStudioSessionSpend, studioSessionHeaders } from "@/lib/studio-session";
import {
  AlertIcon,
  AudioIcon,
  ImageIcon,
  RefreshIcon,
  SparklesIcon,
} from "@/components/studio/studio-icons";
import { useAdminSession } from "../admin-session";
import { StudioDialog } from "./studio-dialog";
import { StudioSelect } from "./studio-select";
import { formatRetailUsd } from "./studio-session-spend";
import styles from "./workspace.module.css";

const GEMINI_DELIVERY_OPTIONS: readonly { value: StudioGeminiDeliveryMode; label: string }[] = [
  { value: "standard", label: "Standard (fastest, full rate)" },
  { value: "batch", label: "Batch API (50% off, async)" },
];

function combineQuotes(quotes: readonly CreditQuote[]): CreditQuote {
  if (quotes.length === 0) {
    return {
      minMillicredits: 0,
      maxHoldMillicredits: 0,
      estimatedProviderCostMicrousd: 0,
      unpriced: false,
      pricingSource: "none",
      itemCount: 0,
    };
  }
  return {
    minMillicredits: quotes.reduce((sum, quote) => sum + quote.minMillicredits, 0),
    maxHoldMillicredits: quotes.reduce((sum, quote) => sum + quote.maxHoldMillicredits, 0),
    estimatedProviderCostMicrousd: quotes.reduce((sum, quote) => sum + quote.estimatedProviderCostMicrousd, 0),
    unpriced: quotes.some((quote) => quote.unpriced),
    pricingSource: quotes[0]!.pricingSource,
    itemCount: quotes.reduce((sum, quote) => sum + quote.itemCount, 0),
  };
}

export function formatCreditQuoteRange(quote: CreditQuote): {
  credits: string;
  retailUsd: string;
  providerCost: string;
} {
  const same = quote.minMillicredits === quote.maxHoldMillicredits;
  const credits = same
    ? formatCredits(quote.minMillicredits)
    : `${formatCredits(quote.minMillicredits)} – ${formatCredits(quote.maxHoldMillicredits)}`;
  const retailUsd = same
    ? formatRetailUsd(quote.minMillicredits)
    : `${formatRetailUsd(quote.minMillicredits)} – ${formatRetailUsd(quote.maxHoldMillicredits)}`;
  return {
    credits,
    retailUsd,
    providerCost: formatUsdFromMicrousd(quote.estimatedProviderCostMicrousd),
  };
}

export interface StudioMediaPlannerModalProps {
  open: boolean;
  gameId: string;
  gameKind?: "influence" | "werewolf" | "puzzler";
  audience: ProductionAudience;
  thinking: boolean;
  momentIds: readonly string[];
  selectionLabel?: string;
  onClose: () => void;
  onEnqueued: (result: StudioMediaEnqueueResponse) => void;
}

/**
 * Scene-by-scene Visuals + Audio Selection Planner modal.
 * Deduplicates selected moments into canonical room scenes and speakable voice lines,
 * computes pre-flight credit quotes, and dispatches durable visual/audio generation jobs.
 */
export function StudioMediaPlannerModal({
  open,
  gameId,
  gameKind,
  audience,
  thinking,
  momentIds,
  selectionLabel,
  onClose,
  onEnqueued,
}: StudioMediaPlannerModalProps) {
  const session = useAdminSession();
  const client = useQueryClient();
  const isPuzzler = gameKind === "puzzler";

  const [visuals, setVisuals] = useState(!isPuzzler);
  const [audio, setAudio] = useState(true);
  const [imageModel, setImageModel] = useState<VisualImageModelId>(DEFAULT_VISUAL_IMAGE_MODEL);
  const [autoPublishVerified, setAutoPublishVerified] = useState(false);
  const [includeStaleVisuals, setIncludeStaleVisuals] = useState(false);
  const [geminiDeliveryMode, setGeminiDeliveryMode] = useState<StudioGeminiDeliveryMode>("standard");

  const [plan, setPlan] = useState<StudioMediaPlanResponse | null>(null);
  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const enqueueIdRef = useRef<{ planHash: string; requestId: string } | null>(null);
  const root = productionGameRoot(gameId);
  const effectiveThinking = audience === "mystery" || (isPuzzler && audience === "public") ? false : thinking;

  const normalizedMomentIds = useMemo(() => {
    const deduped = Array.from(new Set(momentIds));
    return deduped.slice(0, STUDIO_MEDIA_PLAN_MAX_MOMENTS);
  }, [momentIds]);
  const truncatedCount = Math.max(0, new Set(momentIds).size - normalizedMomentIds.length);
  const momentIdsKey = useMemo(() => JSON.stringify(normalizedMomentIds), [normalizedMomentIds]);

  useEffect(() => {
    if (!open || normalizedMomentIds.length === 0) return;
    const controller = new AbortController();
    const { signal } = controller;
    setPlanning(true);
    setPlanError(null);
    setSubmitError(null);

    void (async () => {
      try {
        const body = decodeStudioMediaPlanRequest({
          momentIds: normalizedMomentIds,
          audience,
          thinking: effectiveThinking,
          visuals,
          audio,
          ...(visuals ? { imageModel, autoPublishVerified } : {}),
          ...(audio ? { geminiDeliveryMode } : {}),
        });
        const url = `${root}/media/plan`;
        const raw = await session.read<unknown>(url, signal, () =>
          apiFetch<unknown>(url, {
            method: "POST",
            signal,
            cache: "no-store",
            headers: studioSessionHeaders(),
            body: JSON.stringify(body),
          }),
        );
        if (signal.aborted) return;
        const decoded = decodeStudioMediaPlanResponse(raw);
        setPlan(decoded);
        if (decoded.visuals.staleScenes.length === 0) {
          setIncludeStaleVisuals(false);
        }
      } catch (cause) {
        if (signal.aborted) return;
        setPlanError(cause instanceof Error ? cause.message : "Could not compute media plan.");
      } finally {
        if (!signal.aborted) {
          setPlanning(false);
        }
      }
    })();

    return () => controller.abort();
  }, [
    open,
    momentIdsKey,
    normalizedMomentIds,
    audience,
    effectiveThinking,
    visuals,
    audio,
    imageModel,
    autoPublishVerified,
    geminiDeliveryMode,
    root,
    session,
    reloadNonce,
  ]);

  if (!open) return null;

  const missingScenes = plan?.visuals.missingScenes ?? [];
  const staleScenes = plan?.visuals.staleScenes ?? [];
  const activeScenes = plan?.visuals.activeScenes ?? [];
  const readyScenes = plan?.visuals.readyScenes ?? [];
  const nonSceneMomentCount = plan?.visuals.nonSceneMomentCount ?? 0;

  const unvoicedMomentIds = plan?.audio.unvoicedMomentIds ?? [];
  const voicedMomentIds = plan?.audio.voicedMomentIds ?? [];
  const nonSpeakableMomentIds = plan?.audio.nonSpeakableMomentIds ?? [];
  const hasGeminiClips = plan?.audio.hasGeminiClips ?? false;

  const effectiveVisualQuote: CreditQuote | null = plan
    ? visuals && includeStaleVisuals && staleScenes.length > 0
      ? combineQuotes([plan.visuals.quote, ...staleScenes.map((scene) => scene.quote)])
      : plan.visuals.quote
    : null;

  const effectiveAudioQuote: CreditQuote | null = plan ? plan.audio.quote : null;

  const effectiveTotalQuote: CreditQuote | null = plan
    ? visuals && includeStaleVisuals && staleScenes.length > 0
      ? combineQuotes([
          effectiveVisualQuote!,
          ...(audio && effectiveAudioQuote ? [effectiveAudioQuote] : []),
        ])
      : plan.totalQuote
    : null;

  const visualWorkCount = visuals
    ? missingScenes.length + (includeStaleVisuals ? staleScenes.length : 0)
    : 0;
  const audioWorkCount = audio ? unvoicedMomentIds.length : 0;
  const hasQueuedWork = visualWorkCount > 0 || audioWorkCount > 0;
  const canEnqueue =
    Boolean(plan) &&
    !planning &&
    !submitting &&
    (visuals || audio) &&
    hasQueuedWork;

  const queuedScenesPreview = visuals
    ? [...missingScenes, ...(includeStaleVisuals ? staleScenes : [])]
    : [];

  async function handleEnqueue() {
    if (!plan || !canEnqueue) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const requestId =
        enqueueIdRef.current?.planHash === plan.planHash
          ? enqueueIdRef.current.requestId
          : crypto.randomUUID();
      enqueueIdRef.current = { planHash: plan.planHash, requestId };

      const validatedRequest = decodeStudioMediaEnqueueRequest({
        planHash: plan.planHash,
        requestId,
        momentIds: normalizedMomentIds,
        audience,
        thinking: effectiveThinking,
        visuals,
        audio,
        ...(visuals ? { imageModel, autoPublishVerified, includeStaleVisuals } : {}),
        ...(audio && hasGeminiClips ? { geminiDeliveryMode } : {}),
      });

      const url = `${root}/media/enqueue`;
      const raw = await session.execute<unknown>(
        `operation:${url}:${requestId}`,
        url,
        validatedRequest as unknown as Record<string, unknown>,
        true,
      );
      if (raw === undefined) return;
      const decoded = decodeStudioMediaEnqueueResponse(raw);
      if (decoded.sessionSpend) {
        ingestStudioSessionSpend(decoded.sessionSpend, { allowDirect: true });
      }
      enqueueIdRef.current = null;

      await Promise.all([
        invalidateStudioTasks(client, session.scope, gameId),
        client.invalidateQueries({
          predicate: (query) => {
            if (query.queryKey[0] !== "admin" || query.queryKey[1] !== session.scope) return false;
            const resource = String(query.queryKey[2] ?? "");
            return (
              resource.startsWith(`${root}/scenes`) ||
              resource.startsWith(`${root}/audio`) ||
              resource.includes(":audio-publication")
            );
          },
        }),
      ]);

      onEnqueued(decoded);
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : "Could not queue media generation.");
    } finally {
      setSubmitting(false);
    }
  }

  const visualFormatted = effectiveVisualQuote ? formatCreditQuoteRange(effectiveVisualQuote) : null;
  const audioFormatted = effectiveAudioQuote ? formatCreditQuoteRange(effectiveAudioQuote) : null;
  const totalFormatted = effectiveTotalQuote ? formatCreditQuoteRange(effectiveTotalQuote) : null;

  return (
    <StudioDialog title={isPuzzler ? "Generate Voice Audio" : "Generate Visuals + Audio"} wide onClose={onClose}>
      <div className={styles.mediaPlanner} data-studio-media-planner>
        <div className={styles.mediaPlannerIntro}>
          <div>
            <strong>
              {selectionLabel ?? `${normalizedMomentIds.length} ${normalizedMomentIds.length === 1 ? "beat" : "beats"} selected`}
            </strong>
            <p className={styles.ruleHint}>
              Deduplicates selected beats into canonical room scenes and selective speakable lines before queueing paid provider jobs.
            </p>
          </div>
          <button
            type="button"
            className={styles.subtleButton}
            disabled={planning || submitting}
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            <RefreshIcon size={12} /> {planning ? "Planning…" : "Re-plan"}
          </button>
        </div>

        {truncatedCount > 0 && (
          <p role="status" className={styles.warning}>
            Showing the first {STUDIO_MEDIA_PLAN_MAX_MOMENTS} beats ({truncatedCount} additional beats omitted by the per-plan cap).
          </p>
        )}

        {planError && (
          <p role="alert" className={styles.warning}>
            {planError}
          </p>
        )}

        <div className={styles.plannerGrid}>
          {/* Left Column: Visual Scenes */}
          <section className={styles.plannerColumn} aria-label="Visual scenes plan">
            <header className={styles.plannerColumnHead}>
              <label className={styles.plannerToggle}>
                <input
                  type="checkbox"
                  checked={isPuzzler ? false : visuals}
                  disabled={submitting || isPuzzler}
                  onChange={(event) => setVisuals(event.target.checked)}
                />
                <ImageIcon size={14} />
                <span>Visual Scenes</span>
              </label>
              {visualFormatted && visuals && !isPuzzler && (
                <span className={styles.plannerQuoteChip}>
                  {effectiveVisualQuote?.unpriced ? "Unpriced" : visualFormatted.credits}
                </span>
              )}
            </header>

            {isPuzzler ? (
              <p className={styles.plannerNote}>
                Puzzler room artwork is authored per game version in Puzzler Presentation Studio. Use Voice Audio to voice selected beats.
              </p>
            ) : (
              <>
                <dl className={styles.plannerStats}>
                  <div>
                    <dt>Missing scenes</dt>
                    <dd>{plan ? missingScenes.length : "—"}</dd>
                  </div>
                  <div>
                    <dt>Stale scenes</dt>
                    <dd>{plan ? staleScenes.length : "—"}</dd>
                  </div>
                  <div>
                    <dt>In progress</dt>
                    <dd>{plan ? activeScenes.length : "—"}</dd>
                  </div>
                  <div>
                    <dt>Ready</dt>
                    <dd>{plan ? readyScenes.length : "—"}</dd>
                  </div>
                </dl>

                {plan && nonSceneMomentCount > 0 && (
                  <p className={styles.plannerNote}>
                    {nonSceneMomentCount}{" "}
                    {nonSceneMomentCount === 1 ? "solo/diary beat does" : "solo/diary beats do"} not use room scenes.
                  </p>
                )}
              </>
            )}

            {visuals && !isPuzzler && (
              <div className={styles.plannerControls}>
                {staleScenes.length > 0 && (
                  <label className={styles.check}>
                    <input
                      type="checkbox"
                      checked={includeStaleVisuals}
                      disabled={submitting}
                      onChange={(event) => setIncludeStaleVisuals(event.target.checked)}
                    />
                    Include stale visuals ({staleScenes.length})
                  </label>
                )}

                <StudioSelect
                  label="Visual image model"
                  value={imageModel}
                  disabled={submitting}
                  onChange={(value) => setImageModel(value as VisualImageModelId)}
                  options={VISUAL_IMAGE_MODEL_OPTIONS.map((option) => ({
                    value: option.id,
                    label: option.label,
                  }))}
                />

                <label className={styles.plannerCheckboxCard}>
                  <input
                    type="checkbox"
                    checked={autoPublishVerified}
                    disabled={submitting}
                    onChange={(event) => setAutoPublishVerified(event.target.checked)}
                  />
                  <span>
                    <strong>Auto-publish verified visuals</strong>
                    <small>
                      Default is off: generated scenes hold for Producer review before publishing. Enable to publish verified renders automatically.
                    </small>
                  </span>
                </label>

                {queuedScenesPreview.length > 0 && (
                  <div className={styles.plannerSceneList} aria-label="Scenes queued for visual generation">
                    {queuedScenesPreview.map((scene) => (
                      <div key={scene.key} className={styles.plannerSceneRow}>
                        <div>
                          <strong>{scene.roomName}</strong>
                          <span>
                            {scene.round !== null ? `Round ${scene.round} · ` : ""}
                            {scene.momentIds.length} {scene.momentIds.length === 1 ? "beat" : "beats"} · {scene.status}
                          </span>
                        </div>
                        <span className={styles.tabular}>
                          {scene.quote.unpriced ? "Unpriced" : formatCredits(scene.quote.maxHoldMillicredits)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {effectiveVisualQuote && visualFormatted && (
                  <div className={styles.plannerSectionQuote}>
                    <span>Visual estimate</span>
                    <strong className={styles.tabular}>
                      {visualFormatted.credits} ({visualFormatted.retailUsd})
                    </strong>
                    {effectiveVisualQuote.unpriced && (
                      <span className={styles.unpricedBadge}>Unpriced</span>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Right Column: Voice Audio */}
          <section className={styles.plannerColumn} aria-label="Voice audio plan">
            <header className={styles.plannerColumnHead}>
              <label className={styles.plannerToggle}>
                <input
                  type="checkbox"
                  checked={audio}
                  disabled={submitting}
                  onChange={(event) => setAudio(event.target.checked)}
                />
                <AudioIcon size={14} />
                <span>Voice Audio</span>
              </label>
              {audioFormatted && audio && (
                <span className={styles.plannerQuoteChip}>
                  {effectiveAudioQuote?.unpriced ? "Unpriced" : audioFormatted.credits}
                </span>
              )}
            </header>

            <dl className={styles.plannerStats}>
              <div>
                <dt>Unvoiced beats</dt>
                <dd>{plan ? unvoicedMomentIds.length : "—"}</dd>
              </div>
              <div>
                <dt>Already voiced</dt>
                <dd>{plan ? voicedMomentIds.length : "—"}</dd>
              </div>
              <div>
                <dt>Non-speakable</dt>
                <dd>{plan ? nonSpeakableMomentIds.length : "—"}</dd>
              </div>
              <div>
                <dt>Coverage</dt>
                <dd>{plan ? (unvoicedMomentIds.length > 0 ? "Selective" : "Covered") : "—"}</dd>
              </div>
            </dl>

            {plan?.audio.activeTrackStatus && (
              <p className={styles.plannerNote}>
                Active audio track status: <strong>{plan.audio.activeTrackStatus}</strong>. Existing clips are reused automatically.
              </p>
            )}

            {audio && (
              <div className={styles.plannerControls}>
                {hasGeminiClips && (
                  <StudioSelect
                    label="Gemini TTS delivery mode"
                    value={geminiDeliveryMode}
                    disabled={submitting}
                    onChange={(value) => setGeminiDeliveryMode(value as StudioGeminiDeliveryMode)}
                    options={GEMINI_DELIVERY_OPTIONS}
                  />
                )}

                <p className={styles.ruleHint}>
                  Sparse generation voices only the {unvoicedMomentIds.length}{" "}
                  {unvoicedMomentIds.length === 1 ? "unvoiced speakable beat" : "unvoiced speakable beats"} in this selection without billing already-ready lines.
                </p>

                {effectiveAudioQuote && audioFormatted && (
                  <div className={styles.plannerSectionQuote}>
                    <span>Audio estimate</span>
                    <strong className={styles.tabular}>
                      {audioFormatted.credits} ({audioFormatted.retailUsd})
                    </strong>
                    {effectiveAudioQuote.unpriced && (
                      <span className={styles.unpricedBadge}>Unpriced</span>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>

        {submitError && (
          <p role="alert" className={styles.warning}>
            {submitError}
          </p>
        )}

        {/* Total Pre-Flight Quote Footer */}
        <footer className={styles.plannerFooter} data-studio-planner-footer>
          <div className={styles.plannerTotal}>
            <span className={styles.plannerTotalLabel}>Pre-flight total quote</span>
            {planning && !plan ? (
              <strong>Calculating pre-flight quote…</strong>
            ) : totalFormatted && effectiveTotalQuote ? (
              <div className={styles.plannerTotalFigures}>
                <strong className={styles.tabular}>
                  {totalFormatted.credits} ({totalFormatted.retailUsd})
                </strong>
                <span className={styles.plannerTotalMeta}>
                  Est. provider cost {totalFormatted.providerCost} · {visualWorkCount}{" "}
                  {visualWorkCount === 1 ? "scene" : "scenes"} + {audioWorkCount}{" "}
                  {audioWorkCount === 1 ? "clip" : "clips"}
                </span>
                {effectiveTotalQuote.unpriced && (
                  <span className={styles.unpricedBadge} data-studio-planner-unpriced>
                    <AlertIcon size={11} /> Unpriced
                  </span>
                )}
              </div>
            ) : (
              <strong>No quote available</strong>
            )}
            {plan && !planning && (!visuals && !audio) && (
              <p className={styles.plannerNote}>Enable Visual Scenes or Voice Audio to queue generation.</p>
            )}
            {plan && !planning && (visuals || audio) && !hasQueuedWork && (
              <p className={styles.plannerNote}>
                All selected beats already have ready media. Nothing new to queue.
              </p>
            )}
          </div>

          <div className={styles.plannerFooterActions}>
            <button type="button" disabled={submitting} onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className={styles.primary}
              disabled={!canEnqueue}
              onClick={() => void handleEnqueue()}
            >
              <SparklesIcon size={14} />
              {submitting ? "Queueing…" : "Queue Generation"}
            </button>
          </div>
        </footer>
      </div>
    </StudioDialog>
  );
}
