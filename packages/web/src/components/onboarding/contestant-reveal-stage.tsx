"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PLAYER_VOICES,
  voiceSamplePath,
} from "@influence/engine/voice-catalog";
import type { ModelPreference } from "@influence/engine/game-model-routing";
import { modelCatalogEntryById } from "@influence/engine/model-catalog";
import { apiFetchMedia, type AgentGender } from "@/lib/api";
import { useRuntimeConfig } from "@/lib/runtime-config";
import {
  ModelPreferencePicker,
  type ModelPreferenceSelectionMeta,
} from "@/components/model-preference-picker";
import { OwnedCharacterImage } from "@/components/owned-character-image";
import { AgentVoicePicker } from "@/app/dashboard/agents/voice-audition-picker";
import {
  FULLY_OPEN_APERTURE,
  pickDefaultRevealVoice,
  resolveOnboardingMedia,
  sampleCurtainAperture,
  type CurtainApertureSample,
} from "./curtain-aperture";
import styles from "./contestant-reveal-stage.module.css";

export type RevealStagePhase =
  | "approach"
  | "backstage_hold"
  | "curtain_open"
  | "revealed";

const VOICE_AUDITION_QUOTE =
  "Every promise matters. Let's see who keeps theirs.";

export interface ContestantRevealStageProps {
  characterName: string;
  archetypeLabel?: string;
  gender: AgentGender | "";
  candidateImageUrl: string | null;
  referenceStage?: string | null;
  errorMessage?: string | null;
  submitErrorMessage?: string | null;
  acceptLabel: string;
  acceptBusy?: boolean;
  voiceId: string | null;
  onVoiceChange: (voiceId: string) => void;
  modelPreference: ModelPreference;
  onModelPreferenceChange: (
    value: ModelPreference,
    meta?: ModelPreferenceSelectionMeta,
  ) => void;
  paused?: boolean;
  onAccept: () => Promise<void> | void;
  onTryAnotherLook: () => Promise<void> | void;
  onRefineInStudio: () => void;
  onRetryArtwork?: () => Promise<void> | void;
}

function prefersReducedMotionNow(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function ContestantRevealStage({
  characterName,
  archetypeLabel,
  gender,
  candidateImageUrl,
  referenceStage,
  errorMessage,
  submitErrorMessage,
  acceptLabel,
  acceptBusy = false,
  voiceId,
  onVoiceChange,
  modelPreference,
  onModelPreferenceChange,
  paused = false,
  onAccept,
  onTryAnotherLook,
  onRefineInStudio,
  onRetryArtwork,
}: ContestantRevealStageProps) {
  const { PUBLIC_MEDIA_DELIVERY } = useRuntimeConfig();
  const media = useMemo(
    () => resolveOnboardingMedia(PUBLIC_MEDIA_DELIVERY?.publicBaseUrl),
    [PUBLIC_MEDIA_DELIVERY?.publicBaseUrl],
  );
  const displayName = characterName.trim() || "Your contestant";
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotionNow);
  const [phase, setPhase] = useState<RevealStagePhase>(() =>
    prefersReducedMotionNow()
      ? !paused && candidateImageUrl
        ? "revealed"
        : "backstage_hold"
      : "approach",
  );
  const [stage1Failed, setStage1Failed] = useState(false);
  const [stage1Completed, setStage1Completed] = useState(false);
  const [stage2Failed, setStage2Failed] = useState(false);
  const [stage2Completed, setStage2Completed] = useState(false);
  const [stage2Painting, setStage2Painting] = useState(false);
  const [aperture, setAperture] = useState<CurtainApertureSample>(() =>
    prefersReducedMotionNow() && !paused && candidateImageUrl
      ? FULLY_OPEN_APERTURE
      : sampleCurtainAperture(0),
  );
  const [muted, setMuted] = useState(false);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(
    () => prefersReducedMotionNow() && !paused && Boolean(candidateImageUrl),
  );
  const [secondaryBusy, setSecondaryBusy] = useState(false);
  const [longBackstageHold, setLongBackstageHold] = useState(false);
  const [backstageBeat, setBackstageBeat] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const stage1Ref = useRef<HTMLVideoElement | null>(null);
  const stage2Ref = useRef<HTMLVideoElement | null>(null);
  const approachAudioRef = useRef<HTMLAudioElement | null>(null);
  const revealAudioRef = useRef<HTMLAudioElement | null>(null);
  const voiceAudioRef = useRef<HTMLAudioElement | null>(null);
  const voiceBlobUrlRef = useRef<string | null>(null);
  const voiceEpochRef = useRef(0);
  const autoVoicePlayedRef = useRef(false);
  const resolvedDefaultVoiceRef = useRef<string | null>(null);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const controlsVisibleRef = useRef(controlsVisible);
  controlsVisibleRef.current = controlsVisible;
  const candidateImageUrlRef = useRef(candidateImageUrl);
  candidateImageUrlRef.current = candidateImageUrl;

  // Choose a gender-matched default voice once on mount if the user hasn't picked one.
  const activeVoice = useMemo(() => {
    if (voiceId) {
      const match = PLAYER_VOICES.find((voice) => voice.id === voiceId);
      if (match) return match;
    }
    if (resolvedDefaultVoiceRef.current) {
      const match = PLAYER_VOICES.find(
        (voice) => voice.id === resolvedDefaultVoiceRef.current,
      );
      if (match) return match;
    }
    const picked = pickDefaultRevealVoice(gender, voiceId);
    resolvedDefaultVoiceRef.current = picked.id;
    return picked;
  }, [gender, voiceId]);

  const activeVoiceIdRef = useRef(activeVoice.id);
  activeVoiceIdRef.current = activeVoice.id;

  useEffect(() => {
    if (!voiceId && activeVoice.id) {
      onVoiceChange(activeVoice.id);
    }
  }, [voiceId, activeVoice.id, onVoiceChange]);

  // Listen to prefers-reduced-motion media query reactively.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const handleChange = () => setReducedMotion(mq.matches);
    mq.addEventListener?.("change", handleChange);
    return () => mq.removeEventListener?.("change", handleChange);
  }, []);

  const stopVoice = useCallback(() => {
    voiceEpochRef.current += 1;
    voiceAudioRef.current?.pause();
    voiceAudioRef.current = null;
    if (voiceBlobUrlRef.current) {
      URL.revokeObjectURL(voiceBlobUrlRef.current);
      voiceBlobUrlRef.current = null;
    }
    setSpeaking(false);
    if (revealAudioRef.current && !mutedRef.current) {
      revealAudioRef.current.volume = 0.36;
    }
  }, []);

  const playVoiceSample = useCallback(
    async (targetVoiceId: string, options?: { forceUnmute?: boolean }) => {
      stopVoice();
      const entry = PLAYER_VOICES.find((voice) => voice.id === targetVoiceId);
      if (!entry) return;
      const effectiveMuted = options?.forceUnmute ? false : mutedRef.current;
      const epoch = voiceEpochRef.current;
      setSpeaking(true);
      if (revealAudioRef.current && !effectiveMuted) {
        revealAudioRef.current.volume = 0.14;
      }
      try {
        const blob = await apiFetchMedia(voiceSamplePath(entry));
        if (epoch !== voiceEpochRef.current) return;
        const objectUrl = URL.createObjectURL(blob);
        voiceBlobUrlRef.current = objectUrl;
        const audio = new Audio(objectUrl);
        audio.muted = effectiveMuted;
        voiceAudioRef.current = audio;
        audio.onended = () => {
          if (epoch === voiceEpochRef.current) stopVoice();
        };
        audio.onerror = () => {
          if (epoch === voiceEpochRef.current) stopVoice();
        };
        await audio.play();
      } catch {
        if (epoch === voiceEpochRef.current) stopVoice();
      }
    },
    [stopVoice],
  );
  const playVoiceSampleRef = useRef(playVoiceSample);
  playVoiceSampleRef.current = playVoiceSample;

  // Cleanup all audio elements on unmount.
  useEffect(() => {
    return () => {
      voiceEpochRef.current += 1;
      approachAudioRef.current?.pause();
      revealAudioRef.current?.pause();
      voiceAudioRef.current?.pause();
      if (voiceBlobUrlRef.current) {
        URL.revokeObjectURL(voiceBlobUrlRef.current);
        voiceBlobUrlRef.current = null;
      }
    };
  }, []);

  // Keep mute state synced across videos & music tracks.
  useEffect(() => {
    if (stage1Ref.current) stage1Ref.current.muted = muted;
    if (stage2Ref.current) stage2Ref.current.muted = muted;
    if (approachAudioRef.current) approachAudioRef.current.muted = muted;
    if (revealAudioRef.current) revealAudioRef.current.muted = muted;
    if (voiceAudioRef.current) voiceAudioRef.current.muted = muted;
  }, [muted]);

  // Reduced-motion direct state transitions.
  useEffect(() => {
    if (!reducedMotion) return;
    approachAudioRef.current?.pause();
    revealAudioRef.current?.pause();
    if (!paused && candidateImageUrl) {
      setPhase("revealed");
      setAperture(FULLY_OPEN_APERTURE);
      setControlsVisible(true);
    } else {
      setPhase("backstage_hold");
      setAperture(sampleCurtainAperture(0));
      setControlsVisible(false);
    }
  }, [reducedMotion, candidateImageUrl, paused]);

  // Offer a non-intrusive Studio escape hatch if backstage hold takes unusually long (e.g. slow provider/worker).
  useEffect(() => {
    if (phase !== "backstage_hold" || paused || candidateImageUrl || errorMessage) {
      setLongBackstageHold(false);
      return;
    }
    const timer = window.setTimeout(() => setLongBackstageHold(true), 35_000);
    return () => window.clearTimeout(timer);
  }, [phase, paused, candidateImageUrl, errorMessage]);

  // Helper to play a media element gracefully (falling back to muted, and advancing if even muted playback is blocked).
  const safePlayVideo = useCallback(
    async (video: HTMLVideoElement | null, onBlocked?: () => void) => {
      if (!video) return;
      video.muted = mutedRef.current;
      try {
        await video.play();
      } catch {
        // Autoplay with sound was blocked by browser policy; retry muted so video never stalls.
        mutedRef.current = true;
        setMuted(true);
        setAutoplayBlocked(true);
        video.muted = true;
        try {
          await video.play();
        } catch {
          // Even muted playback is blocked (e.g. strict autoplay policy or missing codec):
          // advance cleanly instead of stalling indefinitely.
          onBlocked?.();
        }
      }
    },
    [],
  );

  // Cycle calm theatrical cue beats while holding behind closed curtains (last-resort p90 fallback).
  useEffect(() => {
    if (phase !== "backstage_hold" || paused || candidateImageUrl || errorMessage) {
      setBackstageBeat(0);
      return;
    }
    const interval = window.setInterval(() => {
      setBackstageBeat((beat) => (beat < 2 ? beat + 1 : 2));
    }, 3_500);
    return () => window.clearInterval(interval);
  }, [phase, paused, candidateImageUrl, errorMessage]);

  // Stage 1: start hall approach video + approach score (waits quietly if paused behind identity modal).
  useEffect(() => {
    if (reducedMotion || paused || phase !== "approach") return;
    const video = stage1Ref.current;
    if (video) {
      video.playbackRate = candidateImageUrlRef.current ? 1 : 0.85;
    }
    void safePlayVideo(video, () => {
      setStage1Failed(true);
      setPhase(candidateImageUrlRef.current ? "curtain_open" : "backstage_hold");
    });

    if (!approachAudioRef.current && typeof Audio !== "undefined") {
      const music = new Audio(media.approachScore);
      music.loop = true;
      music.volume = 0.32;
      music.muted = mutedRef.current;
      approachAudioRef.current = music;
      void music.play().catch(() => {
        setAutoplayBlocked(true);
      });
    }
  }, [phase, reducedMotion, paused, safePlayVideo, media.approachScore]);

  // Adaptive Stage 1 pacing: hold a calm 0.85x glide only while waiting on the portrait;
  // restore normal 1.0x speed the instant the full-body render is ready.
  useEffect(() => {
    if (reducedMotion || paused || phase !== "approach") return;
    const video = stage1Ref.current;
    if (!video) return;
    video.playbackRate = candidateImageUrl ? 1 : 0.85;
  }, [phase, candidateImageUrl, reducedMotion, paused]);

  // When backstage_hold is active and candidateImageUrl arrives, immediately cue Stage 2!
  useEffect(() => {
    if (reducedMotion || paused) return;
    if (phase === "backstage_hold" && candidateImageUrl) {
      setPhase("curtain_open");
    }
  }, [phase, candidateImageUrl, reducedMotion, paused]);

  // Stage 2: play curtain-opening video, crossfade to reveal score, sync curtain aperture polygon every frame!
  useEffect(() => {
    if (reducedMotion || paused || phase !== "curtain_open") {
      setStage2Painting(false);
      return;
    }
    const video = stage2Ref.current;
    let cancelled = false;
    let rafId = 0;
    let vfcId = 0;
    let paintFallbackTimer = 0;
    if (video) {
      video.currentTime = 0;
      void safePlayVideo(video, () => {
        cancelled = true;
        if (rafId) window.cancelAnimationFrame(rafId);
        if (paintFallbackTimer) window.clearTimeout(paintFallbackTimer);
        setStage2Failed(true);
        setStage2Painting(true);
        setAperture(FULLY_OPEN_APERTURE);
        controlsVisibleRef.current = true;
        setControlsVisible(true);
        setPhase("revealed");
      }).then(() => {
        if (cancelled) return;
        // If frame 0 is already buffered/decoded, cut immediately; otherwise keep stage1
        // frozen on top until stage2 fires onPlaying/onTimeUpdate (bounded by a 400ms fallback).
        if (video.readyState >= 2) {
          setStage2Painting(true);
        } else {
          paintFallbackTimer = window.setTimeout(() => {
            if (!cancelled) setStage2Painting(true);
          }, 400);
        }
      });
    }

    // Fade out approach score & cue reveal swell right as stage2 begins.
    if (approachAudioRef.current) {
      approachAudioRef.current.pause();
      approachAudioRef.current.currentTime = 0;
    }
    if (typeof Audio !== "undefined") {
      if (!revealAudioRef.current) {
        const score = new Audio(media.revealScore);
        score.volume = 0.36;
        score.muted = mutedRef.current;
        revealAudioRef.current = score;
      }
      revealAudioRef.current.currentTime = 0;
      revealAudioRef.current.muted = mutedRef.current;
      void revealAudioRef.current.play().catch(() => {
        setAutoplayBlocked(true);
      });
    }

    const syncFrame = () => {
      if (cancelled) return;
      const nowSec = video?.currentTime ?? 0;
      if (nowSec > 0) setStage2Painting(true);
      setAperture(sampleCurtainAperture(nowSec));
      if (nowSec >= 3.9 && !controlsVisibleRef.current) {
        controlsVisibleRef.current = true;
        setControlsVisible(true);
      }
      if (nowSec >= 4.1 && !autoVoicePlayedRef.current) {
        autoVoicePlayedRef.current = true;
        if (!mutedRef.current) {
          void playVoiceSampleRef.current(activeVoiceIdRef.current);
        }
      }
      if (video && "requestVideoFrameCallback" in video) {
        vfcId = (
          video as HTMLVideoElement & {
            requestVideoFrameCallback: (cb: () => void) => number;
          }
        ).requestVideoFrameCallback(syncFrame);
      } else {
        rafId = window.requestAnimationFrame(syncFrame);
      }
    };
    rafId = window.requestAnimationFrame(syncFrame);

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      if (paintFallbackTimer) window.clearTimeout(paintFallbackTimer);
      if (vfcId && video && "cancelVideoFrameCallback" in video) {
        (
          video as HTMLVideoElement & {
            cancelVideoFrameCallback: (id: number) => void;
          }
        ).cancelVideoFrameCallback(vfcId);
      }
    };
  }, [phase, reducedMotion, paused, safePlayVideo, media.revealScore]);

  function handleStage1Ended() {
    if (candidateImageUrl) {
      setPhase("curtain_open");
    } else {
      setPhase("backstage_hold");
    }
  }

  function handleStage2Ended() {
    setAperture(FULLY_OPEN_APERTURE);
    setControlsVisible(true);
    setPhase("revealed");
    if (!autoVoicePlayedRef.current) {
      autoVoicePlayedRef.current = true;
      if (!muted) {
        void playVoiceSample(activeVoice.id);
      }
    }
  }

  function handleToggleSound() {
    const nextMuted = !muted;
    setMuted(nextMuted);
    setAutoplayBlocked(false);
    if (!nextMuted) {
      if (phase === "approach" || phase === "backstage_hold") {
        if (approachAudioRef.current) {
          approachAudioRef.current.muted = false;
          void approachAudioRef.current.play().catch(() => {});
        }
      } else if (revealAudioRef.current) {
        revealAudioRef.current.muted = false;
        void revealAudioRef.current.play().catch(() => {});
      }
    }
  }

  function handleVoiceSelection(nextId: string) {
    resolvedDefaultVoiceRef.current = nextId;
    onVoiceChange(nextId);
    if (mutedRef.current) {
      mutedRef.current = false;
      setMuted(false);
    }
    void playVoiceSample(nextId, { forceUnmute: true });
  }

  async function handleTryAnother() {
    if (secondaryBusy || acceptBusy) return;
    setSecondaryBusy(true);
    stopVoice();
    approachAudioRef.current?.pause();
    revealAudioRef.current?.pause();
    try {
      await onTryAnotherLook();
    } finally {
      setSecondaryBusy(false);
    }
  }

  function handleRefine() {
    stopVoice();
    approachAudioRef.current?.pause();
    revealAudioRef.current?.pause();
    onRefineInStudio();
  }

  const whisperText =
    phase === "approach"
      ? `Entering The House with ${displayName}…`
      : referenceStage === "background"
        ? `Finishing ${displayName}'s stage silhouette…`
        : backstageBeat === 1
          ? "House lights dimming…"
          : backstageBeat >= 2
            ? "Cueing the stage spotlight…"
            : `${displayName} is taking their place behind the curtain…`;

  const postRevealError = submitErrorMessage ?? errorMessage ?? null;
  const activeModelLabel =
    modelPreference === "default"
      ? "House choice"
      : (modelCatalogEntryById(modelPreference.catalogId)?.displayName ??
        modelPreference.catalogId);

  const showStageCharacter =
    Boolean(candidateImageUrl) &&
    (phase === "revealed" || (phase === "curtain_open" && aperture.visible));

  const showStage1Video =
    !reducedMotion &&
    !stage1Failed &&
    (phase === "approach" ||
      (stage1Completed &&
        (phase === "backstage_hold" ||
          (phase === "curtain_open" && !stage2Painting))));
  const showStage2Video =
    !reducedMotion &&
    !stage2Failed &&
    (phase === "curtain_open" || (phase === "revealed" && stage2Completed));
  const stillLayerClass = reducedMotion
    ? `${styles.mediaLayer} ${styles.stillFade}`
    : styles.mediaLayer;

  return (
    <section
      className={styles.shell}
      data-contestant-reveal-stage
      data-reveal-phase={phase}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      aria-label={`Revealing ${displayName}`}
    >
      <div className={styles.stageViewport}>
        <div className={styles.stageFrame}>
        {/* Dedicated preloaded still layers (instant under video so closed curtains never fade back in on Stage 2 end) */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={media.hallBackground}
          alt=""
          aria-hidden="true"
          loading="eager"
          decoding="async"
          className={stillLayerClass}
          style={{ opacity: phase === "approach" ? 1 : 0 }}
        />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={media.stage1ClosedStill}
          alt=""
          aria-hidden="true"
          loading="eager"
          decoding="async"
          className={stillLayerClass}
          style={{
            opacity: phase === "backstage_hold" || phase === "curtain_open" ? 1 : 0,
          }}
        />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={media.stage2OpenStill}
          alt=""
          aria-hidden="true"
          loading="eager"
          decoding="async"
          className={stillLayerClass}
          style={{ opacity: phase === "revealed" ? 1 : 0 }}
        />

        {/* Stage 2 stays persistently mounted from t=0 (not display:none) so the browser buffers & decodes frame 0 during Stage 1 */}
        {!reducedMotion && (
          <video
            ref={stage2Ref}
            src={media.stage2Video}
            poster={media.stage1ClosedStill}
            playsInline
            preload="auto"
            muted={muted}
            onPlaying={() => {
              if (phase === "curtain_open") setStage2Painting(true);
            }}
            onTimeUpdate={() => {
              if (phase === "curtain_open" && (stage2Ref.current?.currentTime ?? 0) > 0) {
                setStage2Painting(true);
              }
            }}
            onEnded={() => {
              if (phase === "curtain_open") {
                setStage2Completed(true);
                handleStage2Ended();
              }
            }}
            onError={() => {
              setStage2Failed(true);
              if (phase === "curtain_open") handleStage2Ended();
            }}
            className={styles.mediaLayer}
            style={{ opacity: showStage2Video ? 1 : 0 }}
            data-stage-video="stage2"
            data-stage-visible={showStage2Video ? "true" : "false"}
          />
        )}

        {/* Stage 1 stays mounted above Stage 2 (frozen on its final closed-curtain frame) until Stage 2 paints its first decoded frame */}
        {!reducedMotion && (
          <video
            ref={stage1Ref}
            src={media.stage1Video}
            poster={media.hallBackground}
            playsInline
            preload="auto"
            muted={muted}
            onEnded={() => {
              if (phase === "approach") {
                setStage1Completed(true);
                handleStage1Ended();
              }
            }}
            onError={() => {
              setStage1Failed(true);
              if (phase === "approach") handleStage1Ended();
            }}
            className={styles.mediaLayer}
            style={{ opacity: showStage1Video ? 1 : 0 }}
            data-stage-video="stage1"
            data-stage-visible={showStage1Video ? "true" : "false"}
          />
        )}

        {/* Transparent full-body contestant standing on the wooden floorboards BEHIND the parting curtains */}
        {candidateImageUrl && (
          <div
            className={styles.curtainMask}
            style={{
              clipPath:
                phase === "revealed"
                  ? FULLY_OPEN_APERTURE.clipPath
                  : showStageCharacter
                    ? aperture.clipPath
                    : "polygon(50% 50%, 50% 50%, 50% 50%)",
              opacity: showStageCharacter ? 1 : 0,
            }}
            data-curtain-composite={showStageCharacter ? "visible" : "hidden"}
          >
            <div
              className={styles.floorShadow}
              style={{ opacity: Math.min(1, aperture.openFraction * 1.4) }}
              aria-hidden="true"
            />
            <div className={styles.characterSlot}>
              <OwnedCharacterImage
                src={candidateImageUrl}
                alt={`${displayName} revealed on The House stage`}
                className={styles.characterImg}
                style={{
                  filter: `brightness(${aperture.spotlightBrightness.toFixed(2)}) drop-shadow(0 14px 26px rgba(0, 0, 0, 0.6))`,
                }}
              />
            </div>
          </div>
        )}

        {/* Volumetric overhead spotlight bloom & foreground stage mist */}
        {(phase === "curtain_open" || phase === "revealed") && (
          <>
            <div
              className={styles.spotlightWash}
              style={{ opacity: aperture.openFraction }}
              aria-hidden="true"
            />
            <div
              className={styles.stageMist}
              style={{ opacity: Math.max(0.25, aperture.openFraction * 0.85) }}
              aria-hidden="true"
            />
          </>
        )}

        {/* Alive closed-curtain anticipation lighting during last-resort backstage hold */}
        {phase === "backstage_hold" && !errorMessage && (
          <>
            <div className={styles.curtainSpotlightSweep} aria-hidden="true" />
            <div className={styles.backstageMotes} aria-hidden="true" />
            <div className={styles.footlightShimmer} aria-hidden="true" />
          </>
        )}
        </div>

        {/* Top-right sound toggle (anchored to stageViewport so it stays visible on height-fitted portrait mobile) */}
        <div className={styles.topControls}>
          <button
            type="button"
            onClick={handleToggleSound}
            className={styles.audioToggle}
            aria-pressed={!muted}
          >
            {autoplayBlocked && muted
              ? "Enable sound"
              : muted
                ? "Unmute stage"
                : "Mute"}
          </button>
        </div>

        {/* Calm status whisper while curtains are closed */}
        {(phase === "approach" || phase === "backstage_hold") && !errorMessage && (
          <div className={styles.stageWhisper} role="status" aria-live="polite">
            <span className={styles.whisperDot} aria-hidden="true" />
            <span className={styles.whisperText}>
              {longBackstageHold
                ? `${displayName}'s portrait is taking longer than usual…`
                : whisperText}
            </span>
            {longBackstageHold && (
              <button
                type="button"
                onClick={handleRefine}
                className={styles.whisperLink}
              >
                Edit in Studio
              </button>
            )}
          </div>
        )}
      </div>

      {/* Recovery panel if image generation failed while on stage (pinned overlay — zero stage reflow) */}
      {errorMessage && !candidateImageUrl && (
        <div className={styles.drawerOverlay}>
          <div className={styles.errorBox} role="alert">
            <p className="text-sm leading-6">{errorMessage}</p>
            <div className={styles.errorActions}>
              {onRetryArtwork && (
                <button
                  type="button"
                  onClick={() => void onRetryArtwork()}
                  className={styles.acceptButton}
                >
                  Retry portrait
                </button>
              )}
              <button
                type="button"
                onClick={handleRefine}
                className={styles.secondaryButton}
              >
                Edit in Studio
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Zero-reflow theater drawer: docks cleanly over the dark stage apron on desktop and beneath the fixed stage on mobile */}
      {candidateImageUrl && controlsVisible && (
        <div
          className={`${styles.drawerOverlay} ${styles.drawerVisible}`}
          data-reveal-drawer={settingsOpen ? "expanded" : "compact"}
        >
          <div className={styles.drawerInner}>
            {postRevealError && (
              <div className={styles.apronError} role="alert">
                {postRevealError}
              </div>
            )}

            {/* Expandable Voice & Preferred Model tray inside the drawer (opens upward on desktop, zero reflow) */}
            {settingsOpen && (
              <div
                id="reveal-stage-settings"
                className={styles.settingsTray}
                role="region"
                aria-label="Voice and model settings"
              >
                <div className={styles.settingsHeader}>
                  <p className={styles.voiceQuoteText}>
                    &ldquo;{VOICE_AUDITION_QUOTE}&rdquo;
                  </p>
                  <button
                    type="button"
                    onClick={() => setSettingsOpen(false)}
                    className={styles.trayCloseButton}
                    aria-label="Hide voice and model settings"
                  >
                    Done ▾
                  </button>
                </div>
                <div className={styles.settingsGrid}>
                  <div className={`${styles.fieldGroup} ${styles.voiceFieldGroup}`}>
                    <AgentVoicePicker
                      value={activeVoice.id}
                      onChange={(next) => {
                        if (next) handleVoiceSelection(next);
                      }}
                      disabled={acceptBusy || secondaryBusy}
                      defaultGenderFilter={
                        gender === "male" || gender === "female"
                          ? gender
                          : "all"
                      }
                      allowAutomatic={false}
                    />
                  </div>

                  <div className={`${styles.fieldGroup} ${styles.modelFieldGroup}`}>
                    <ModelPreferencePicker
                      compact
                      value={modelPreference}
                      onChange={onModelPreferenceChange}
                      disabled={acceptBusy || secondaryBusy}
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Compact always-visible theater dock: identity, voice audition, Voice & Model drawer trigger, actions */}
            <div className={styles.dockBar}>
              <div className={styles.dockIdentity}>
                <div className={styles.identityText}>
                  {archetypeLabel && (
                    <p className={styles.archetypeEyebrow}>{archetypeLabel}</p>
                  )}
                  <h2 className={styles.characterName}>{displayName}</h2>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (speaking) {
                      stopVoice();
                    } else {
                      if (mutedRef.current) {
                        mutedRef.current = false;
                        setMuted(false);
                      }
                      void playVoiceSample(activeVoice.id, { forceUnmute: true });
                    }
                  }}
                  className={styles.voicePlayButton}
                  aria-label={
                    speaking
                      ? `Stop ${activeVoice.name} voice preview`
                      : `Hear ${displayName} speak (${activeVoice.name})`
                  }
                >
                  <span aria-hidden="true">{speaking ? "■" : "▶"}</span>
                  <span>{speaking ? "Speaking…" : activeVoice.name}</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => setSettingsOpen((open) => !open)}
                className={styles.settingsToggle}
                aria-expanded={settingsOpen}
                aria-controls="reveal-stage-settings"
              >
                <span className={styles.settingsToggleSummary}>
                  <span className={styles.settingsToggleLabel}>Voice &amp; model</span>
                  <span className={styles.settingsToggleValue}>
                    {activeVoice.name} · {activeModelLabel}
                  </span>
                </span>
                <span className={styles.settingsToggleChevron} aria-hidden="true">
                  {settingsOpen ? "▾" : "▴"}
                </span>
              </button>

              <div className={styles.actionRow}>
                <button
                  type="button"
                  disabled={acceptBusy || secondaryBusy}
                  onClick={() => void handleTryAnother()}
                  className={styles.secondaryButton}
                >
                  Try another look
                </button>
                <button
                  type="button"
                  disabled={acceptBusy || secondaryBusy}
                  onClick={handleRefine}
                  className={styles.secondaryButton}
                >
                  Refine in Studio
                </button>
                <button
                  type="button"
                  disabled={acceptBusy || secondaryBusy}
                  onClick={() => void onAccept()}
                  className={styles.acceptButton}
                >
                  {acceptBusy ? "Entering…" : acceptLabel}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
