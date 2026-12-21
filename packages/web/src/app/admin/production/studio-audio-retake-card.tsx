"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  VOCAL_CUE_TOKENS,
  VOICE_DIRECTION_MAX_STYLE_CHARS,
  VOICE_DIRECTION_PRESETS,
  decodeAudioClipDirection,
  validateAudioClipDirection,
  type VocalCueTokenDefinition,
} from "@influence/engine/audio-delivery";
import { formatCredits } from "@influence/engine/credit-metering";
import type { ProductionAudience, ProductionMoment } from "@influence/engine/production-moments";
import {
  AUDIO_RETAKE_PROVIDERS,
  AUDIO_RETAKE_SERVICE_TIERS,
  decodeAudioClipActivateRequest,
  decodeAudioClipActivateResponse,
  decodeAudioClipRetakeRequest,
  decodeAudioClipRetakeResponse,
  decodeAudioClipTakesResponse,
  type AudioClipRetakeResponse,
  type AudioClipTakeItem,
  type AudioClipTakesResponse,
  type AudioRetakeProvider,
  type AudioRetakeServiceTier,
} from "@influence/engine/production-studio-contracts";
import {
  GOOGLE_STOCK_VOICES,
  XAI_STOCK_VOICES,
  stockVoiceById,
  type StockVoiceId,
} from "@influence/engine/voice-catalog";
import { ApiError, resolveApiUrl } from "@/lib/api";
import { isPrivateProductionMediaUrl, productionGameRoot } from "@/lib/production-studio";
import { invalidateStudioTasks } from "@/lib/production-studio-tasks";
import { recordingIdentity } from "@/lib/replay-export/generated-audio";
import type { ExportCue } from "@/lib/replay-export/cues";
import type { PresentationMoment } from "@/lib/replay-export/presentation";
import { ingestStudioSessionSpend } from "@/lib/studio-session";
import {
  AlertIcon,
  CheckIcon,
  LockIcon,
  MicIcon,
  PlayIcon,
  RefreshIcon,
  StopIcon,
} from "@/components/studio/studio-icons";
import { useAdminSession } from "../admin-session";
import { StudioSelect } from "./studio-select";
import styles from "./workspace.module.css";

const RETAKE_POLL_MS = 3000;

const PROVIDER_LABELS: Readonly<Record<AudioRetakeProvider, string>> = {
  gemini: "Gemini 3.8 TTS",
  xai: "xAI TTS",
};

const SERVICE_TIER_LABELS: Readonly<Record<AudioRetakeServiceTier, string>> = {
  standard: "Standard (fastest)",
  flex: "Flex (50% off)",
};

export interface ActivatedAudioTakePayload {
  momentId: string;
  clipId: string;
  activeVersionId: string;
  publicationVersion: string;
  previousAudioUrl: string | null;
  audioUrl: string;
  durationMs: number;
}

export interface StudioAudioRetakeCardProps {
  gameId: string;
  /** Active Studio audience (`public` | `mystery` | `omniscient`) so split lines resolve to the selected cut. */
  audience?: ProductionAudience;
  moment: ProductionMoment | undefined;
  momentCue?: ExportCue;
  /** Currently checked beats from multi-select; enables batch-retake mode when > 1. */
  selectedMomentIds?: readonly string[];
  presentationById?: ReadonlyMap<string, PresentationMoment>;
  /** Pauses the main Stage <Player> before auditioning or activating a take so audio never overlaps. */
  onPausePreview: () => void;
  /** Hot-swaps the activated audio in place without remounting <Player>. */
  onActivatedTake: (payload: ActivatedAudioTakePayload) => Promise<void> | void;
  onRetakeQueued?: (response: AudioClipRetakeResponse) => void;
}

/**
 * Pure helper: populate, append, or toggle a mood preset inside the Delivery Style field
 * while keeping total length strictly within `VOICE_DIRECTION_MAX_STYLE_CHARS`.
 */
export function applyVoiceDirectionPreset(currentStyle: string, presetStyle: string): string {
  const trimmed = currentStyle.trim();
  if (!trimmed) return presetStyle;
  const parts = trimmed
    .split(/\s*;\s*/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const targetLower = presetStyle.toLowerCase();
  const existingIndex = parts.findIndex((part) => part.toLowerCase() === targetLower);
  if (existingIndex >= 0) {
    parts.splice(existingIndex, 1);
    return parts.join("; ");
  }
  const appended = [...parts, presetStyle].join("; ");
  return appended.length <= VOICE_DIRECTION_MAX_STYLE_CHARS ? appended : presetStyle;
}

/**
 * Pure helper: insert an inline or wrapping vocal cue at cursor position without deleting
 * canonical spoken words.
 */
export function insertVocalCueToken(
  currentText: string,
  tokenDef: VocalCueTokenDefinition,
  selectionStart: number,
  selectionEnd: number,
): { text: string; caret: number } {
  const start = Math.max(0, Math.min(currentText.length, selectionStart));
  const end = Math.max(start, Math.min(currentText.length, selectionEnd));

  if (tokenDef.kind === "wrap") {
    const tag = tokenDef.xaiTag;
    const open = `<${tag}>`;
    const close = `</${tag}>`;
    const selected = currentText.slice(start, end);
    if (selected.trim().length > 0) {
      const wrapped = `${open}${selected}${close}`;
      return {
        text: `${currentText.slice(0, start)}${wrapped}${currentText.slice(end)}`,
        caret: start + wrapped.length,
      };
    }
    const trimmed = currentText.trim();
    if (!trimmed) return { text: currentText, caret: start };
    if (trimmed.startsWith(open) && trimmed.endsWith(close)) {
      const unwrapped = trimmed.slice(open.length, trimmed.length - close.length);
      return { text: unwrapped, caret: unwrapped.length };
    }
    const wrapped = `${open}${trimmed}${close}`;
    return { text: wrapped, caret: wrapped.length };
  }

  // Inline vocal burst: insert at selection start so selected canonical words are never deleted.
  const before = currentText.slice(0, start);
  const after = currentText.slice(start);
  const lead = before.length > 0 && !/\s$/u.test(before) ? " " : "";
  const trail = after.length > 0 && !/^\s/u.test(after) ? " " : "";
  const insertion = `${lead}${tokenDef.token}${trail}`;
  return {
    text: `${before}${insertion}${after}`,
    caret: before.length + insertion.length,
  };
}

/** Aurora 0-ACU guard: poll clip takes ONLY while an active retake job is queued or running. */
export function audioClipTakesRefetchInterval(
  data: AudioClipTakesResponse | undefined,
): number | false {
  const status = data?.activeRetakeJob?.status;
  return status === "queued" || status === "running" ? RETAKE_POLL_MS : false;
}

function formatDurationSeconds(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return "0.0s";
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function buildTakeDisplayLabel(take: AudioClipTakeItem, index: number, takes: readonly AudioClipTakeItem[]): string {
  if (take.isOriginal) return "Original";
  let retakeOrdinal = 0;
  for (let i = 0; i <= index; i++) {
    if (!takes[i]?.isOriginal) retakeOrdinal++;
  }
  return `Take #${retakeOrdinal}`;
}

export function StudioAudioRetakeCard({
  gameId,
  audience,
  moment,
  momentCue,
  selectedMomentIds,
  presentationById,
  onPausePreview,
  onActivatedTake,
  onRetakeQueued,
}: StudioAudioRetakeCardProps) {
  const session = useAdminSession();
  const client = useQueryClient();
  const root = productionGameRoot(gameId);

  const multiSelectedIds = useMemo(
    () => (selectedMomentIds && selectedMomentIds.length > 1 ? Array.from(new Set(selectedMomentIds)) : []),
    [selectedMomentIds],
  );
  const hasMultiSelection = multiSelectedIds.length > 1;
  const [preferSingleInBatch, setPreferSingleInBatch] = useState(false);

  // Reset batch override whenever multi-selection clears.
  useEffect(() => {
    if (!hasMultiSelection) setPreferSingleInBatch(false);
  }, [hasMultiSelection]);

  const isBatchMode = hasMultiSelection && !preferSingleInBatch;

  const speakableBatchIds = useMemo(() => {
    if (!hasMultiSelection) return [];
    if (!presentationById) return multiSelectedIds;
    return multiSelectedIds.filter((id) => {
      const cue = presentationById.get(id)?.segments[0];
      return Boolean(cue && recordingIdentity(cue));
    });
  }, [hasMultiSelection, multiSelectedIds, presentationById]);

  const inspectedIdentity = useMemo(
    () => (momentCue ? recordingIdentity(momentCue) : null),
    [momentCue],
  );
  const isInspectedSpeakable = Boolean(moment && inspectedIdentity);
  const momentId = moment?.id ?? null;
  const momentKey = momentId ? `${momentId}:${audience ?? ""}` : null;
  const batchTargetKey = isBatchMode ? [...speakableBatchIds].sort().join("\u001f") : "";
  const contextKey = `${gameId}:${audience ?? ""}:${momentId ?? ""}:${isBatchMode ? `batch:${batchTargetKey}` : "single"}`;

  const takesUrl = momentId
    ? `${root}/audio/clips/${encodeURIComponent(momentId)}/takes${audience ? `?audience=${encodeURIComponent(audience)}` : ""}`
    : null;

  const takesQuery = useQuery<AudioClipTakesResponse>({
    queryKey: ["admin", session.scope, takesUrl],
    enabled: Boolean(takesUrl && isInspectedSpeakable && !isBatchMode),
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    refetchIntervalInBackground: false,
    refetchInterval: (query) =>
      query.state.error ? false : audioClipTakesRefetchInterval(query.state.data),
    queryFn: async ({ signal }) => {
      const raw = await session.read<unknown>(takesUrl!, signal);
      return decodeAudioClipTakesResponse(raw);
    },
  });

  const takesData = takesQuery.data;
  const acceptedText = takesData?.acceptedText ?? inspectedIdentity?.text ?? "";
  const momentPicture = momentCue?.picture;
  const speakerName =
    takesData?.speakerName ??
    (momentPicture?.kind === "thinking"
      ? momentPicture.actor.name
      : momentPicture?.kind === "puzzler" && momentPicture.thoughtOnly
        ? momentPicture.seats.find((seat) => seat.id === momentPicture.moment.thinking?.actorId)?.name ?? "Speaker"
        : momentCue?.speech?.speaker ?? (momentPicture?.kind === "puzzler" ? "The House" : "Speaker"));

  const [style, setStyle] = useState("");
  const [vocalCuesText, setVocalCuesText] = useState(acceptedText);
  const [provider, setProvider] = useState<AudioRetakeProvider>("gemini");
  const [serviceTier, setServiceTier] = useState<AudioRetakeServiceTier>("standard");
  const [voiceIdOverride, setVoiceIdOverride] = useState<StockVoiceId | "">("");
  const [autoActivate, setAutoActivate] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitNotice, setSubmitNotice] = useState<string | null>(null);
  const [activatingVersionId, setActivatingVersionId] = useState<string | null>(null);
  const [auditioningVersionId, setAuditioningVersionId] = useState<string | null>(null);
  const [auditionError, setAuditionError] = useState<string | null>(null);

  const cuesTextareaRef = useRef<HTMLTextAreaElement>(null);
  const auditionAudioRef = useRef<HTMLAudioElement | null>(null);
  const auditionAbortRef = useRef<AbortController | null>(null);
  const auditionBlobUrlsRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);
  const selectionSeqRef = useRef(0);
  const prevContextKeyRef = useRef(contextKey);
  const prevActiveJobRef = useRef<{ momentKey: string | null; jobId: string | null }>({
    momentKey: null,
    jobId: null,
  });
  const syncedMomentRef = useRef<{ momentKey: string | null; acceptedText: string }>({
    momentKey: null,
    acceptedText: "",
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Invalidate any in-flight retake/activate UI callbacks immediately when game, beat, audience, or batch mode changes.
  useEffect(() => {
    if (prevContextKeyRef.current !== contextKey) {
      prevContextKeyRef.current = contextKey;
      selectionSeqRef.current++;
      setSubmitting(false);
      setActivatingVersionId(null);
      setSubmitError(null);
      setSubmitNotice(null);
    }
  }, [contextKey]);

  const stopAudition = useCallback(() => {
    auditionAbortRef.current?.abort();
    auditionAbortRef.current = null;
    const audio = auditionAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute("src");
      if (typeof audio.load === "function") audio.load();
      auditionAudioRef.current = null;
    }
    setAuditioningVersionId(null);
  }, []);

  const clearAuditionBlobUrls = useCallback(() => {
    for (const blobUrl of auditionBlobUrlsRef.current.values()) {
      URL.revokeObjectURL(blobUrl);
    }
    auditionBlobUrlsRef.current.clear();
  }, []);

  // Clean up audition audio and blob URLs when switching beats/audiences or unmounting.
  useEffect(() => {
    return () => {
      stopAudition();
      clearAuditionBlobUrls();
    };
  }, [momentKey, stopAudition, clearAuditionBlobUrls]);

  // Reset form cleanly when switching to a different beat/audience or when canonical text hydrates.
  useEffect(() => {
    const prev = syncedMomentRef.current;
    if (prev.momentKey !== momentKey) {
      syncedMomentRef.current = { momentKey, acceptedText };
      setVocalCuesText(acceptedText);
      setStyle("");
      setVoiceIdOverride("");
      setSubmitError(null);
      setSubmitNotice(null);
      setAuditionError(null);
      return;
    }
    if (prev.acceptedText !== acceptedText) {
      const wasPristine = vocalCuesText.trim() === prev.acceptedText.trim();
      syncedMomentRef.current = { momentKey, acceptedText };
      if (wasPristine) {
        setVocalCuesText(acceptedText);
      }
    }
  }, [momentKey, acceptedText, vocalCuesText]);

  // Sync default provider when beat takes hydrate.
  useEffect(() => {
    if (takesData?.defaultProvider) {
      setProvider(takesData.defaultProvider);
    }
  }, [takesData?.momentId, takesData?.defaultProvider, audience]);

  // Default autoActivate: true for single beat, false for multi-select batch.
  useEffect(() => {
    setAutoActivate(!isBatchMode);
  }, [isBatchMode]);

  // Keep voice override strictly compatible with selected provider (`google` vs `xai`).
  useEffect(() => {
    if (!voiceIdOverride) return;
    const voice = stockVoiceById(voiceIdOverride);
    const expectedProvider = provider === "gemini" ? "google" : "xai";
    if (!voice || voice.provider !== expectedProvider) {
      setVoiceIdOverride("");
    }
  }, [provider, voiceIdOverride]);

  // When an active retake job finishes on the same beat/audience, refresh audio publication & task queue cleanly.
  useEffect(() => {
    const currentMomentKey = takesData?.momentId ? `${takesData.momentId}:${audience ?? ""}` : null;
    const currentJobId = takesData?.activeRetakeJob?.id ?? null;
    const previous = prevActiveJobRef.current;
    prevActiveJobRef.current = { momentKey: currentMomentKey, jobId: currentJobId };
    if (previous.momentKey === currentMomentKey && previous.jobId && !currentJobId) {
      void Promise.all([
        invalidateStudioTasks(client, session.scope, gameId),
        client.invalidateQueries({
          predicate: (query) =>
            query.queryKey[0] === "admin" &&
            query.queryKey[1] === session.scope &&
            String(query.queryKey[2] ?? "").includes(":audio-publication"),
        }),
      ]);
    }
  }, [takesData?.momentId, takesData?.activeRetakeJob?.id, audience, client, session.scope, gameId]);

  const hasVocalCueEdits = !isBatchMode && vocalCuesText.trim() !== acceptedText.trim();

  const directionValidation = useMemo(() => {
    if (isBatchMode) {
      try {
        const direction = decodeAudioClipDirection({
          ...(style.trim() ? { style } : {}),
        });
        return { valid: true as const, direction, error: null };
      } catch (cause) {
        return {
          valid: false as const,
          direction: undefined,
          error: cause instanceof Error ? cause.message : "Invalid voice direction",
        };
      }
    }
    try {
      const direction = validateAudioClipDirection(
        {
          ...(style.trim() ? { style } : {}),
          ...(hasVocalCueEdits ? { vocalCuesText } : {}),
        },
        acceptedText,
      );
      return { valid: true as const, direction, error: null };
    } catch (cause) {
      return {
        valid: false as const,
        direction: undefined,
        error: cause instanceof Error ? cause.message : "Invalid voice direction",
      };
    }
  }, [isBatchMode, style, hasVocalCueEdits, vocalCuesText, acceptedText]);

  const voiceOptions = useMemo(() => {
    const compatible = provider === "gemini" ? GOOGLE_STOCK_VOICES : XAI_STOCK_VOICES;
    const defaultVoice = takesData?.defaultVoiceId ? stockVoiceById(takesData.defaultVoiceId) : undefined;
    const defaultLabel = defaultVoice
      ? `Default (${defaultVoice.name} · ${defaultVoice.trait})`
      : takesData?.defaultVoiceId
        ? `Default (${takesData.defaultVoiceId})`
        : "Default assigned voice";
    return [
      { value: "", label: defaultLabel },
      ...compatible.map((voice) => ({
        value: voice.id,
        label: `${voice.name} · ${voice.trait} (${voice.gender})`,
      })),
    ];
  }, [provider, takesData?.defaultVoiceId]);

  function handleInsertCue(tokenDef: VocalCueTokenDefinition) {
    const textarea = cuesTextareaRef.current;
    const start = textarea?.selectionStart ?? vocalCuesText.length;
    const end = textarea?.selectionEnd ?? vocalCuesText.length;
    const next = insertVocalCueToken(vocalCuesText, tokenDef, start, end);
    setVocalCuesText(next.text);
    if (textarea) {
      textarea.focus();
      requestAnimationFrame(() => {
        textarea.setSelectionRange(next.caret, next.caret);
      });
    }
  }

  async function handleSubmitRetake() {
    if (!directionValidation.valid || submitting) return;
    const targetMomentIds = isBatchMode
      ? speakableBatchIds
      : momentId
        ? [momentId]
        : [];
    if (targetMomentIds.length === 0) return;

    const originSeq = selectionSeqRef.current;
    const originGameId = gameId;
    const originTakesUrl = takesUrl;
    const originScope = session.scope;
    setSubmitting(true);
    setSubmitError(null);
    setSubmitNotice(null);
    try {
      const requestId = crypto.randomUUID();
      const requestBody = decodeAudioClipRetakeRequest({
        requestId,
        momentIds: targetMomentIds,
        ...(audience ? { audience } : {}),
        ...(directionValidation.direction ? { direction: directionValidation.direction } : {}),
        provider,
        serviceTier,
        ...(voiceIdOverride ? { voiceId: voiceIdOverride } : {}),
        autoActivate,
      });

      const url = `${root}/audio/clips/retake`;
      const raw = await session.execute<unknown>(
        `operation:${url}:${requestId}`,
        url,
        requestBody as unknown as Record<string, unknown>,
        false,
      );
      if (raw === undefined) return;
      const decoded = decodeAudioClipRetakeResponse(raw);
      if (decoded.sessionSpend) {
        ingestStudioSessionSpend(decoded.sessionSpend, { allowDirect: true });
      }
      await Promise.all([
        invalidateStudioTasks(client, originScope, originGameId),
        ...(originTakesUrl ? [client.invalidateQueries({ queryKey: ["admin", originScope, originTakesUrl] })] : []),
      ]);
      if (!mountedRef.current || selectionSeqRef.current !== originSeq) return;
      setSubmitNotice(
        decoded.quote.unpriced
          ? `Queued retake for ${decoded.momentIds.length} ${decoded.momentIds.length === 1 ? "clip" : "clips"} (unpriced).`
          : `Queued retake for ${decoded.momentIds.length} ${decoded.momentIds.length === 1 ? "clip" : "clips"} (${formatCredits(decoded.quote.maxHoldMillicredits)} max hold).`,
      );
      onRetakeQueued?.(decoded);
    } catch (cause) {
      if (!mountedRef.current || selectionSeqRef.current !== originSeq) return;
      setSubmitError(cause instanceof Error ? cause.message : "Could not start audio retake.");
    } finally {
      if (mountedRef.current && selectionSeqRef.current === originSeq) {
        setSubmitting(false);
      }
    }
  }

  async function handleAuditionTake(take: AudioClipTakeItem) {
    setAuditionError(null);
    if (auditioningVersionId === take.versionId) {
      stopAudition();
      return;
    }
    stopAudition();
    onPausePreview();

    const controller = new AbortController();
    auditionAbortRef.current = controller;
    setAuditioningVersionId(take.versionId);

    try {
      let src: string;
      if (isPrivateProductionMediaUrl(take.audioUrl)) {
        const cached = auditionBlobUrlsRef.current.get(take.audioUrl);
        if (cached) {
          src = cached;
        } else {
          const blob = await session.readMedia(take.audioUrl, controller.signal);
          if (controller.signal.aborted) return;
          const objectUrl = URL.createObjectURL(blob);
          auditionBlobUrlsRef.current.set(take.audioUrl, objectUrl);
          src = objectUrl;
        }
      } else {
        src = resolveApiUrl(take.audioUrl);
      }

      if (controller.signal.aborted) return;
      const audio =
        typeof Audio !== "undefined"
          ? new Audio(src)
          : Object.assign(document.createElement("audio"), { src });
      auditionAudioRef.current = audio;
      audio.onended = () => {
        if (auditionAudioRef.current === audio) {
          auditionAudioRef.current = null;
          setAuditioningVersionId(null);
        }
      };
      audio.onerror = () => {
        if (auditionAudioRef.current === audio) {
          auditionAudioRef.current = null;
          setAuditioningVersionId(null);
          setAuditionError("Could not play this audio take.");
        }
      };
      await audio.play();
    } catch (cause) {
      if (controller.signal.aborted) return;
      stopAudition();
      setAuditionError(cause instanceof Error ? cause.message : "Audio audition failed.");
    }
  }

  async function handleActivateTake(take: AudioClipTakeItem) {
    if (!momentId || activatingVersionId) return;
    stopAudition();
    onPausePreview();
    const originSeq = selectionSeqRef.current;
    const originTakesUrl = takesUrl;
    const originScope = session.scope;
    setActivatingVersionId(take.versionId);
    setSubmitError(null);
    setSubmitNotice(null);

    try {
      const previousActive = takesData?.takes.find(
        (candidate) => candidate.active || candidate.versionId === takesData.activeVersionId,
      );
      const body = decodeAudioClipActivateRequest({
        versionId: take.versionId,
        ...(audience ? { audience } : {}),
      });
      const url = `${root}/audio/clips/${encodeURIComponent(momentId)}/activate`;
      const raw = await session.execute<unknown>(
        `operation:${url}:${audience ?? "default"}:${take.versionId}`,
        url,
        body as unknown as Record<string, unknown>,
        true,
      );
      if (raw === undefined) return;
      const decoded = decodeAudioClipActivateResponse(raw);
      if (decoded.sessionSpend) {
        ingestStudioSessionSpend(decoded.sessionSpend, { allowDirect: true });
      }
      const stillCurrent = mountedRef.current && selectionSeqRef.current === originSeq;
      if (stillCurrent) {
        await onActivatedTake({
          momentId: decoded.momentId,
          clipId: decoded.clipId,
          activeVersionId: decoded.activeVersionId,
          publicationVersion: decoded.publicationVersion,
          previousAudioUrl: previousActive?.audioUrl ?? null,
          audioUrl: decoded.audioUrl,
          durationMs: decoded.durationMs,
        });
      } else {
        // Refresh cached audio publication quietly without disturbing playback for the newly selected beat/audience.
        await client.invalidateQueries({
          predicate: (query) =>
            query.queryKey[0] === "admin" &&
            query.queryKey[1] === originScope &&
            String(query.queryKey[2] ?? "").includes(":audio-publication"),
        });
      }
      if (originTakesUrl) {
        await client.invalidateQueries({ queryKey: ["admin", originScope, originTakesUrl] });
      }
      if (mountedRef.current && selectionSeqRef.current === originSeq) {
        setSubmitNotice("Activated take in preview without resetting playback position.");
      }
    } catch (cause) {
      if (!mountedRef.current || selectionSeqRef.current !== originSeq) return;
      setSubmitError(cause instanceof Error ? cause.message : "Could not activate audio take.");
    } finally {
      if (mountedRef.current && selectionSeqRef.current === originSeq) {
        setActivatingVersionId(null);
      }
    }
  }

  if (!isBatchMode && !isInspectedSpeakable) {
    return (
      <section className={styles.retakeCard} aria-label="Voice direction and retakes" data-studio-audio-retake>
        <div className={styles.retakeHead}>
          <div className={styles.retakeTitle}>
            <MicIcon size={14} />
            <h3>Voice direction &amp; retakes</h3>
          </div>
        </div>
        <p className={styles.ruleHint}>
          {moment
            ? "This beat has no spoken dialogue or thinking line. Select a speech or thinking beat to direct voice retakes."
            : "Select a speakable beat to inspect takes or direct a voice retake."}
        </p>
      </section>
    );
  }

  const takes = takesData?.takes ?? [];
  const activeRetakeJob = takesData?.activeRetakeJob ?? null;
  const takesUnavailableError =
    takesQuery.error && !(takesQuery.error instanceof ApiError && takesQuery.error.status === 404)
      ? takesQuery.error.message
      : null;

  const canSubmitRetake =
    directionValidation.valid &&
    !submitting &&
    (isBatchMode ? speakableBatchIds.length > 0 : Boolean(momentId));

  return (
    <section className={styles.retakeCard} aria-label="Voice direction and retakes" data-studio-audio-retake>
      <header className={styles.retakeHead}>
        <div className={styles.retakeTitle}>
          <MicIcon size={14} />
          <h3>Voice direction &amp; retakes</h3>
        </div>
        {hasMultiSelection && (
          <button
            type="button"
            className={styles.subtleButton}
            onClick={() => setPreferSingleInBatch((prev) => !prev)}
          >
            {isBatchMode ? "Focus current beat" : `Batch (${speakableBatchIds.length})`}
          </button>
        )}
      </header>

      {isBatchMode ? (
        <div className={styles.retakeBatchBanner} role="status">
          <strong>
            Batch retake · {speakableBatchIds.length} of {multiSelectedIds.length} selected beats speakable
          </strong>
          <p className={styles.ruleHint}>
            Shared delivery style, provider, tier, and optional voice override apply across all selected speakable clips. Canonical spoken words remain locked per beat.
          </p>
        </div>
      ) : (
        <>
          <div className={styles.retakeLockedBox}>
            <div className={styles.retakeLockedHead}>
              <span className={styles.retakeLockLabel}>
                <LockIcon size={12} /> Canonical spoken text (locked)
              </span>
              <span className={styles.retakeSpeaker}>{speakerName}</span>
            </div>
            <p className={styles.retakeLockedText} data-studio-locked-spoken-text>
              {acceptedText}
            </p>
          </div>

          {activeRetakeJob && (
            <div className={styles.retakeJobBanner} role="status">
              <RefreshIcon size={13} />
              <span>
                Retake job <strong>{activeRetakeJob.status}</strong> · refreshing takes automatically
              </span>
            </div>
          )}
        </>
      )}

      {/* Voice Direction Form */}
      <div className={styles.retakeForm}>
        <label className={styles.settingField}>
          <span className={styles.retakeFieldHeader}>
            <span>Delivery style</span>
            <span className={styles.tabular}>
              {style.length}/{VOICE_DIRECTION_MAX_STYLE_CHARS}
            </span>
          </span>
          <input
            type="text"
            maxLength={VOICE_DIRECTION_MAX_STYLE_CHARS}
            placeholder="e.g. hushed, paranoid whisper, rushing slightly"
            aria-label="Delivery style"
            disabled={submitting}
            value={style}
            onChange={(event) => setStyle(event.target.value)}
          />
        </label>

        {/* Mood Preset Chips */}
        <div className={styles.retakeChipGroup} role="group" aria-label="Mood presets">
          {VOICE_DIRECTION_PRESETS.map((preset) => {
            const active = style.toLowerCase().includes(preset.style.toLowerCase());
            return (
              <button
                key={preset.id}
                type="button"
                className={styles.retakePresetChip}
                aria-pressed={active}
                disabled={submitting}
                title={preset.style}
                onClick={() => setStyle((current) => applyVoiceDirectionPreset(current, preset.style))}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        {/* Inline Vocal Cues Editor (single-beat mode only) */}
        {!isBatchMode && (
          <div className={styles.retakeCuesBlock}>
            <div className={styles.retakeFieldHeader}>
              <span>Inline vocal cues (words locked)</span>
              {hasVocalCueEdits && (
                <button
                  type="button"
                  className={styles.subtleButton}
                  disabled={submitting}
                  onClick={() => setVocalCuesText(acceptedText)}
                >
                  Reset text
                </button>
              )}
            </div>
            <div className={styles.retakeCuePalette} role="group" aria-label="Insert vocal cue">
              {VOCAL_CUE_TOKENS.map((tokenDef) => (
                <button
                  key={tokenDef.id}
                  type="button"
                  className={styles.retakeCueChip}
                  disabled={submitting}
                  title={
                    tokenDef.kind === "wrap"
                      ? `Wrap selection in <${tokenDef.xaiTag}>...</${tokenDef.xaiTag}>`
                      : `Insert ${tokenDef.token} at cursor`
                  }
                  onClick={() => handleInsertCue(tokenDef)}
                >
                  {tokenDef.token}
                </button>
              ))}
            </div>
            <textarea
              ref={cuesTextareaRef}
              rows={3}
              aria-label="Cue-annotated spoken text"
              className={styles.retakeCuesTextarea}
              disabled={submitting}
              value={vocalCuesText}
              onChange={(event) => setVocalCuesText(event.target.value)}
            />
          </div>
        )}

        {!directionValidation.valid && directionValidation.error && (
          <div className={styles.retakeValidationError} role="alert" data-studio-direction-error>
            <AlertIcon size={13} />
            <span>{directionValidation.error}</span>
            {!isBatchMode && hasVocalCueEdits && (
              <button
                type="button"
                className={styles.subtleButton}
                onClick={() => setVocalCuesText(acceptedText)}
              >
                Reset text
              </button>
            )}
          </div>
        )}

        {/* Provider, Service Tier & Voice Override */}
        <div className={styles.retakeSelectGrid}>
          <StudioSelect
            compact
            label="TTS Provider"
            value={provider}
            disabled={submitting}
            onChange={(value) => setProvider(value as AudioRetakeProvider)}
            options={AUDIO_RETAKE_PROVIDERS.map((entry) => ({
              value: entry,
              label: PROVIDER_LABELS[entry],
            }))}
          />
          <StudioSelect
            compact
            label="Service Tier"
            value={serviceTier}
            disabled={submitting}
            onChange={(value) => setServiceTier(value as AudioRetakeServiceTier)}
            options={AUDIO_RETAKE_SERVICE_TIERS.map((entry) => ({
              value: entry,
              label: SERVICE_TIER_LABELS[entry],
            }))}
          />
        </div>

        <StudioSelect
          compact
          label="Voice override"
          value={voiceIdOverride}
          disabled={submitting}
          onChange={(value) => setVoiceIdOverride(value as StockVoiceId | "")}
          options={voiceOptions}
        />

        <label className={styles.check}>
          <input
            type="checkbox"
            checked={autoActivate}
            disabled={submitting}
            onChange={(event) => setAutoActivate(event.target.checked)}
          />
          Auto-activate {isBatchMode ? "completed takes" : "new take when ready"}
        </label>

        <div className={styles.actions}>
          <button
            type="button"
            className={styles.primary}
            disabled={!canSubmitRetake}
            onClick={() => void handleSubmitRetake()}
          >
            <MicIcon size={13} />
            {submitting
              ? "Queueing…"
              : isBatchMode
                ? `Regenerate ${speakableBatchIds.length} selected clips`
                : "Regenerate clip"}
          </button>
        </div>

        {submitNotice && (
          <p role="status" className={styles.retakeNotice}>
            {submitNotice}
          </p>
        )}
        {submitError && (
          <p role="alert" className={styles.warning}>
            {submitError}
          </p>
        )}
      </div>

      {/* Inline A/B Take Switcher (single-beat mode) */}
      {!isBatchMode && (
        <div className={styles.takesSection} aria-label="Clip takes">
          <div className={styles.retakeFieldHeader}>
            <h4>Takes ({takes.length})</h4>
            {takesUrl && (
              <button
                type="button"
                className={styles.subtleButton}
                disabled={takesQuery.isFetching}
                onClick={() => void takesQuery.refetch()}
              >
                <RefreshIcon size={11} /> Refresh
              </button>
            )}
          </div>

          {takesUnavailableError && (
            <p role="alert" className={styles.warning}>
              Could not load takes: {takesUnavailableError}
            </p>
          )}
          {auditionError && (
            <p role="alert" className={styles.warning}>
              {auditionError}
            </p>
          )}

          {takesQuery.isLoading ? (
            <p role="status" className={styles.ruleHint}>
              Loading saved audio takes…
            </p>
          ) : takes.length === 0 ? (
            <p className={styles.ruleHint}>
              No takes recorded for this beat yet. Queue a retake above or use Generate Visuals + Audio.
            </p>
          ) : (
            <ul className={styles.takesList}>
              {takes.map((take, index) => {
                const isActive = take.active || take.versionId === takesData?.activeVersionId;
                const isAuditioning = auditioningVersionId === take.versionId;
                const isActivating = activatingVersionId === take.versionId;
                const takeLabel = buildTakeDisplayLabel(take, index, takes);
                const costLabel = take.unpriced
                  ? "Unpriced"
                  : take.billedMillicredits !== null
                    ? formatCredits(take.billedMillicredits)
                    : null;

                return (
                  <li
                    key={take.versionId}
                    className={styles.takeRow}
                    data-active={isActive ? "true" : undefined}
                    data-take-version={take.versionId}
                  >
                    <div className={styles.takeRowHead}>
                      <div className={styles.takeTitleGroup}>
                        <strong>{takeLabel}</strong>
                        {isActive && (
                          <span className={styles.takeActiveBadge}>
                            <CheckIcon size={10} /> Active
                          </span>
                        )}
                      </div>
                      <div className={styles.takeMetaGroup}>
                        <span className={styles.tabular}>{formatDurationSeconds(take.durationMs)}</span>
                        {costLabel && (
                          <span
                            className={take.unpriced ? styles.unpricedBadge : styles.takeCostPill}
                          >
                            {costLabel}
                          </span>
                        )}
                      </div>
                    </div>

                    {take.direction && (take.direction.style || take.direction.vocalCuesApplied || take.direction.provider || take.direction.voiceId) && (
                      <div className={styles.takeDirectionMeta}>
                        {take.direction.style && (
                          <span className={styles.takeDirectionStyle}>{take.direction.style}</span>
                        )}
                        <div className={styles.takeDirectionTags}>
                          {take.direction.vocalCuesApplied && (
                            <span className={styles.takeCueBadge}>Vocal cues</span>
                          )}
                          {take.direction.provider && (
                            <span className={styles.takeProviderBadge}>{take.direction.provider}</span>
                          )}
                          {take.direction.voiceId && (
                            <span className={styles.takeProviderBadge}>
                              {stockVoiceById(take.direction.voiceId)?.name ?? take.direction.voiceId}
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                    <div className={styles.takeRowActions}>
                      <button
                        type="button"
                        className={styles.subtleButton}
                        aria-pressed={isAuditioning}
                        aria-label={isAuditioning ? `Stop ${takeLabel}` : `Play ${takeLabel}`}
                        onClick={() => void handleAuditionTake(take)}
                      >
                        {isAuditioning ? (
                          <>
                            <StopIcon size={11} /> Stop
                          </>
                        ) : (
                          <>
                            <PlayIcon size={11} /> Play
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        className={isActive ? styles.subtleButton : styles.primarySmall}
                        disabled={isActive || activatingVersionId !== null}
                        aria-label={`Activate ${takeLabel}`}
                        onClick={() => void handleActivateTake(take)}
                      >
                        {isActive ? "Active" : isActivating ? "Activating…" : "Activate take"}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
