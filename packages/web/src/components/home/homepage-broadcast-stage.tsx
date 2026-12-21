"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HouseWakeNotice } from "@/components/cold-start/house-cold-start";
import { HouseSpeechFrame } from "@/components/watch/house-speech-frame";
import { thoughtTail } from "@/components/watch/thought-tail";
import {
  getHomepageScenes,
  isDatabaseWakingError,
  type HomepageCuratedScene,
  type HomepageHeadRectangle,
  type HomepageSceneActor,
  type PublicHomepageScenesSnapshot,
} from "@/lib/api";
import styles from "./homepage.module.css";

const THINKING_DURATION_MS = 3200;
const SPEAKING_DURATION_MS = 4200;
const REFRESH_STALE_MS = 60_000;
const DENSE_EXCERPT_CHARS = 150;

function readingDurationMs(subPhase: BeatSubPhase, text: string): number {
  const length = text.trim().length;
  if (subPhase === "thinking") {
    return clamp(1800 + length * 22, THINKING_DURATION_MS, 6400);
  }
  return clamp(2200 + length * 24, SPEAKING_DURATION_MS, 7600);
}

// Mirrors composed-room.tsx default head box and active foreground CSS framing in homepage.module.css.
const DEFAULT_CUTOUT_HEAD: HomepageHeadRectangle = { x: 0.39, y: 0.03, width: 0.22, height: 0.14 };
const DEFAULT_AVATAR_HEAD: HomepageHeadRectangle = { x: 0.18, y: 0.22, width: 0.64, height: 0.44 };
const ACTIVE_ACTOR_SCALE = 1.13;
const ACTIVE_ACTOR_TRANSLATE_Y = -4;
const ACTIVE_ACTOR_ORIGIN_Y_RATIO = 0.2;
const ACTOR_IMG_HEIGHT_RATIO = 1.48;
const MIN_BESIDE_BUBBLE_WIDTH = 220;

interface MeasuredHeadAnchor {
  headX: number;
  headY: number;
  headRadius: number;
  /** Stable head center X and radius computed at the 88% beside-layout height so top-vs-beside placement never oscillates. */
  besideHeadX: number;
  besideHeadRadius: number;
  anchorWidth: number;
  anchorHeight: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

type StageKind = "influence" | "werewolf";
type BeatSubPhase = "thinking" | "speaking";

function initialKindFor(snapshot: PublicHomepageScenesSnapshot | null): StageKind {
  if (!snapshot) return "influence";
  if (snapshot.influence.length > 0) return "influence";
  if (snapshot.werewolf.length > 0) return "werewolf";
  return "influence";
}

function actorInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

function actorSlotPercent(index: number, total: number): number {
  if (total <= 1) return 38;
  if (total === 2) return index === 0 ? 28 : 72;
  if (total === 3) return index === 0 ? 22 : index === 1 ? 50 : 78;
  const slots = [18, 40, 62, 82];
  return slots[index] ?? 50;
}

function StageActorFigure({
  actor,
  active,
  slotIndex,
  totalActors,
  sceneKey,
  actorRef,
  onImageMeasured,
}: {
  actor: HomepageSceneActor;
  active: boolean;
  slotIndex: number;
  totalActors: number;
  sceneKey: string;
  actorRef?: (el: HTMLDivElement | null) => void;
  onImageMeasured: (actorKey: string, src: string, width: number, height: number) => void;
}) {
  const candidates = useMemo(() => {
    const urls: string[] = [];
    if (actor.cutoutUrl) urls.push(actor.cutoutUrl);
    if (actor.avatarUrl && !urls.includes(actor.avatarUrl)) urls.push(actor.avatarUrl);
    return urls;
  }, [actor.avatarUrl, actor.cutoutUrl]);

  const candidateKey = candidates.join("\0");
  const [attemptState, setAttemptState] = useState<{ key: string; index: number }>({
    key: candidateKey,
    index: 0,
  });
  const candidateIndex = attemptState.key === candidateKey ? attemptState.index : 0;
  const src = candidateIndex < candidates.length ? candidates[candidateIndex]! : null;
  const actorKey = `${sceneKey}:${actor.playerId}`;

  const enterSide =
    totalActors <= 1
      ? "center"
      : slotIndex < totalActors / 2
        ? "left"
        : slotIndex >= Math.ceil(totalActors / 2)
          ? "right"
          : "center";

  return (
    <div
      key={actorKey}
      ref={actorRef}
      className={styles.stageActor}
      data-active={active}
      data-enter={enterSide}
      data-idle-slot={slotIndex % 3}
      style={{ ["--actor-x" as string]: `${actorSlotPercent(slotIndex, totalActors)}%` }}
    >
      <div className={styles.stageActorDrift}>
        <div className={styles.stageActorFrame}>
          {src ? (
            // Dynamic API/S3 character cutouts and portraits bypass static Next image domain allowlists.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              ref={(img) => {
                if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
                  onImageMeasured(actorKey, src, img.naturalWidth, img.naturalHeight);
                }
              }}
              src={src}
              alt={actor.name}
              decoding="async"
              className={styles.stageActorImg}
              onLoad={(event) => {
                const { naturalWidth, naturalHeight } = event.currentTarget;
                if (naturalWidth > 0 && naturalHeight > 0) {
                  onImageMeasured(actorKey, src, naturalWidth, naturalHeight);
                }
              }}
              onError={() =>
                setAttemptState((current) => ({
                  key: candidateKey,
                  index: (current.key === candidateKey ? current.index : 0) + 1,
                }))
              }
            />
          ) : (
            <div className={styles.stageActorMonogram} aria-hidden="true">
              <span>{actorInitials(actor.name)}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function HomepageBroadcastStage({
  initialScenes,
  transitioning = false,
}: {
  initialScenes: PublicHomepageScenesSnapshot | null;
  transitioning?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<PublicHomepageScenesSnapshot | null>(initialScenes);
  const [loadState, setLoadState] = useState<"ready" | "loading" | "error">(
    initialScenes === null ? "loading" : "ready",
  );
  const [loadErrorWaking, setLoadErrorWaking] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [kind, setKind] = useState<StageKind>(() => initialKindFor(initialScenes));
  const [sceneIndex, setSceneIndex] = useState(0);
  const [beatIndex, setBeatIndex] = useState(0);
  const [subPhase, setSubPhase] = useState<BeatSubPhase>("thinking");
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [focusOverridePlay, setFocusOverridePlay] = useState(false);
  const [docHidden, setDocHidden] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [audioEndedKey, setAudioEndedKey] = useState<string | null>(null);
  const [compactViewport, setCompactViewport] = useState(false);
  const [measuredHead, setMeasuredHead] = useState<MeasuredHeadAnchor | null>(null);
  const [imageDimsByActor, setImageDimsByActor] = useState<
    Record<string, { src: string; width: number; height: number }>
  >({});

  const lastFetchedRef = useRef<number>(initialScenes ? Date.now() : 0);
  const fetchInFlightRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioPlayTokenRef = useRef(0);
  const lastAudioBeatKeyRef = useRef<string | null>(null);
  const pointerStartRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const castLayerRef = useRef<HTMLDivElement | null>(null);
  const bubbleAnchorRef = useRef<HTMLDivElement | null>(null);
  const activeActorElRef = useRef<HTMLDivElement | null>(null);

  const handleImageMeasured = useCallback(
    (actorKey: string, src: string, width: number, height: number) => {
      setImageDimsByActor((current) => {
        const prev = current[actorKey];
        if (prev && prev.src === src && prev.width === width && prev.height === height) {
          return current;
        }
        return { ...current, [actorKey]: { src, width, height } };
      });
    },
    [],
  );

  const refreshScenesIfStale = useCallback(async (force = false) => {
    if (fetchInFlightRef.current || loadState === "loading") return;
    const now = Date.now();
    if (!force && lastFetchedRef.current > 0 && now - lastFetchedRef.current < REFRESH_STALE_MS) {
      return;
    }
    fetchInFlightRef.current = true;
    try {
      const fresh = await getHomepageScenes();
      lastFetchedRef.current = Date.now();
      setSnapshot(fresh);
      setLoadErrorWaking(false);
      setLoadState("ready");
    } catch {
      // Keep current rendered scenes (or existing error state) when refresh is unavailable.
    } finally {
      fetchInFlightRef.current = false;
    }
  }, [loadState]);

  // Only fetch on mount (or explicit Retry) if SSR returned null (cold miss or timeout).
  useEffect(() => {
    if (initialScenes !== null) return;
    let active = true;
    const controller = new AbortController();
    void getHomepageScenes(controller.signal)
      .then((fresh) => {
        if (!active) return;
        lastFetchedRef.current = Date.now();
        setSnapshot(fresh);
        setLoadErrorWaking(false);
        setLoadState("ready");
        setKind((current) => {
          if (fresh[current].length > 0) return current;
          return initialKindFor(fresh);
        });
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        setLoadErrorWaking(isDatabaseWakingError(error));
        setLoadState("error");
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [initialScenes, retryNonce]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const compactQuery = window.matchMedia("(max-width: 720px)");
    const syncMotion = () => setReducedMotion(motionQuery.matches);
    const syncCompact = () => setCompactViewport(compactQuery.matches);
    syncMotion();
    syncCompact();
    motionQuery.addEventListener("change", syncMotion);
    compactQuery.addEventListener("change", syncCompact);
    return () => {
      motionQuery.removeEventListener("change", syncMotion);
      compactQuery.removeEventListener("change", syncCompact);
    };
  }, []);

  // Track document visibility so returning from a hidden tab re-arms progression cleanly.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncVisibility = () => setDocHidden(Boolean(document.hidden));
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  const scenes: readonly HomepageCuratedScene[] = useMemo(() => {
    if (!snapshot) return [];
    return kind === "werewolf" ? snapshot.werewolf : snapshot.influence;
  }, [snapshot, kind]);

  const safeSceneIndex = scenes.length > 0 ? sceneIndex % scenes.length : 0;
  const activeScene = scenes[safeSceneIndex] ?? null;
  const beats = activeScene?.beats ?? [];
  const safeBeatIndex = beats.length > 0 ? beatIndex % beats.length : 0;
  const activeBeat = beats[safeBeatIndex] ?? null;

  const effectiveSubPhase: BeatSubPhase =
    subPhase === "thinking" && Boolean(activeBeat?.thinking) ? "thinking" : "speaking";

  const hasMultipleSteps =
    scenes.length > 1 || beats.length > 1 || Boolean(activeBeat?.thinking);

  const advanceStep = useCallback(() => {
    if (!activeScene || !activeBeat || scenes.length === 0) return;
    setAudioEndedKey(null);
    if (effectiveSubPhase === "thinking") {
      setSubPhase("speaking");
      return;
    }
    if (safeBeatIndex + 1 < activeScene.beats.length) {
      setBeatIndex(safeBeatIndex + 1);
      setSubPhase("thinking");
      return;
    }
    const nextSceneIdx = (safeSceneIndex + 1) % scenes.length;
    setSceneIndex(nextSceneIdx);
    setBeatIndex(0);
    setSubPhase("thinking");
    if (nextSceneIdx === 0) {
      void refreshScenesIfStale();
    }
  }, [
    activeBeat,
    activeScene,
    effectiveSubPhase,
    refreshScenesIfStale,
    safeBeatIndex,
    safeSceneIndex,
    scenes.length,
  ]);

  const stepPrevious = useCallback(() => {
    if (!activeScene || !activeBeat || scenes.length === 0) return;
    setAudioEndedKey(null);
    setPaused(true);
    setFocusOverridePlay(false);
    if (effectiveSubPhase === "speaking" && activeBeat.thinking) {
      setSubPhase("thinking");
      return;
    }
    if (safeBeatIndex > 0) {
      setBeatIndex(safeBeatIndex - 1);
      setSubPhase("speaking");
      return;
    }
    const prevSceneIdx = (safeSceneIndex + scenes.length - 1) % scenes.length;
    const prevScene = scenes[prevSceneIdx];
    const lastBeatIdx = prevScene && prevScene.beats.length > 0 ? prevScene.beats.length - 1 : 0;
    setSceneIndex(prevSceneIdx);
    setBeatIndex(lastBeatIdx);
    setSubPhase("speaking");
  }, [activeBeat, activeScene, effectiveSubPhase, safeBeatIndex, safeSceneIndex, scenes]);

  const stepNext = useCallback(() => {
    if (!activeScene || scenes.length === 0) return;
    setPaused(true);
    setFocusOverridePlay(false);
    advanceStep();
  }, [activeScene, advanceStep, scenes.length]);

  const focusSuspended = focused && !focusOverridePlay;
  const autoAdvanceAllowed =
    Boolean(activeScene)
    && hasMultipleSteps
    && !paused
    && !hovered
    && !focusSuspended
    && !docHidden
    && !reducedMotion
    && !transitioning;

  const activeBeatKey = activeScene && activeBeat ? `${activeScene.id}:${activeBeat.id}` : null;

  // Reset stale audio completion whenever the active beat, sub-phase, or mute setting changes.
  useEffect(() => {
    setAudioEndedKey(null);
  }, [activeBeatKey, audioEnabled, effectiveSubPhase]);

  // Step through thinking -> speaking -> next beat -> next scene automatically while active and visible.
  useEffect(() => {
    if (!autoAdvanceAllowed) {
      return;
    }
    if (effectiveSubPhase === "speaking" && audioEnabled && activeBeat?.audioUrl) {
      if (activeBeatKey && audioEndedKey === activeBeatKey) {
        setAudioEndedKey(null);
        advanceStep();
      }
      return;
    }
    const activeText =
      effectiveSubPhase === "thinking" && activeBeat?.thinking
        ? activeBeat.thinking
        : (activeBeat?.speech ?? "");
    const duration = readingDurationMs(effectiveSubPhase, activeText);
    const timer = window.setTimeout(() => {
      advanceStep();
    }, duration);
    return () => window.clearTimeout(timer);
  }, [
    activeBeat?.audioUrl,
    activeBeat?.speech,
    activeBeat?.thinking,
    activeBeatKey,
    advanceStep,
    audioEnabled,
    audioEndedKey,
    autoAdvanceAllowed,
    effectiveSubPhase,
  ]);

  // Play real beat voice clip when the visitor explicitly enables audio (independent of auto-rotation pause/reduced-motion).
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const token = ++audioPlayTokenRef.current;
    let cancelled = false;
    const beatChanged = lastAudioBeatKeyRef.current !== activeBeatKey;
    lastAudioBeatKeyRef.current = activeBeatKey;

    if (effectiveSubPhase !== "speaking" || !activeBeat?.audioUrl) {
      audio.pause();
      try {
        audio.currentTime = 0;
      } catch {
        // Synthetic test elements may not support seeking before metadata.
      }
      return;
    }

    if (beatChanged) {
      try {
        audio.currentTime = 0;
      } catch {
        // Synthetic test elements may not support seeking before metadata.
      }
    }

    if (!audioEnabled || docHidden) {
      audio.pause();
      return;
    }

    const resolvedHref = new URL(activeBeat.audioUrl, window.location.origin).href;
    if (audio.src !== resolvedHref) {
      audio.src = activeBeat.audioUrl;
    }

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      void playPromise.catch((err: unknown) => {
        if (cancelled || audioPlayTokenRef.current !== token) return;
        const name = err && typeof err === "object" && "name" in err ? String((err as { name: unknown }).name) : "";
        if (name === "AbortError") return;
        setAudioEnabled(false);
      });
    }

    return () => {
      cancelled = true;
      audio.pause();
    };
  }, [activeBeat?.audioUrl, activeBeatKey, audioEnabled, docHidden, effectiveSubPhase]);

  const handleSwitchKind = (nextKind: StageKind) => {
    if (nextKind === kind) return;
    setAudioEndedKey(null);
    setKind(nextKind);
    setSceneIndex(0);
    setBeatIndex(0);
    setSubPhase("thinking");
    setPaused(false);
    setFocusOverridePlay(false);
    void refreshScenesIfStale();
  };

  const isInteractiveTarget = (target: EventTarget | null): boolean =>
    Boolean(
      target instanceof Element
      && target.closest('a, button, input, textarea, [role="button"]'),
    );

  const handleStagePointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (!hasMultipleSteps || !activeScene) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (isInteractiveTarget(event.target)) return;
    suppressNextClickRef.current = false;
    pointerStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
    };
  };

  const handleStagePointerUp = (event: React.PointerEvent<HTMLElement>) => {
    const start = pointerStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    pointerStartRef.current = null;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      suppressNextClickRef.current = true;
      if (dx < 0) stepNext();
      else stepPrevious();
      return;
    }
    if (Math.hypot(dx, dy) > 14) {
      suppressNextClickRef.current = true;
    }
  };

  const handleStagePointerCancel = () => {
    pointerStartRef.current = null;
  };

  const handleStageClick = (event: React.MouseEvent<HTMLElement>) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (!hasMultipleSteps || !activeScene) return;
    if (isInteractiveTarget(event.target)) return;
    const selection = typeof window !== "undefined" ? window.getSelection()?.toString().trim() : "";
    if (selection) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    if (event.clientX - rect.left < rect.width / 2) {
      stepPrevious();
    } else {
      stepNext();
    }
  };

  const handleStageKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!hasMultipleSteps || !activeScene) return;
    if (event.target instanceof Element && event.target.closest("input, textarea")) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      stepPrevious();
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      stepNext();
    }
  };

  const activeActorIndex = useMemo(() => {
    if (!activeScene || !activeBeat) return 0;
    const idx = activeScene.actors.findIndex((actor) => actor.playerId === activeBeat.speakerId);
    return idx >= 0 ? idx : 0;
  }, [activeBeat, activeScene]);

  const activeActor = activeScene?.actors[activeActorIndex] ?? null;
  const activeActorKey = activeScene && activeActor ? `${activeScene.id}:${activeActor.playerId}` : null;
  const activeActorDims = activeActorKey ? imageDimsByActor[activeActorKey] : undefined;

  const spotX = activeScene
    ? actorSlotPercent(activeActorIndex, Math.max(1, activeScene.actors.length))
    : 50;

  // Measure the active speaker's exact on-screen head coordinates inside .stageBubbleAnchor
  // using the frozen headRectangle (when available), real image natural aspect ratio, and
  // deterministic foreground scale (zero mid-transition lag).
  useEffect(() => {
    if (!activeScene || !activeActor) {
      setMeasuredHead(null);
      return;
    }

    const measure = () => {
      const castEl = castLayerRef.current;
      const anchorEl = bubbleAnchorRef.current;
      const actorEl = activeActorElRef.current;
      if (!castEl || !anchorEl || !actorEl) {
        setMeasuredHead(null);
        return;
      }
      const castRect = castEl.getBoundingClientRect();
      const anchorRect = anchorEl.getBoundingClientRect();
      const actorW = actorEl.offsetWidth;
      const actorH = actorEl.offsetHeight;
      if (castRect.width <= 0 || anchorRect.width <= 0 || actorW <= 0 || actorH <= 0) {
        setMeasuredHead(null);
        return;
      }

      const aspect =
        activeActorDims && activeActorDims.width > 0 && activeActorDims.height > 0
          ? activeActorDims.width / activeActorDims.height
          : 0.56;
      const displayedSrc = activeActorDims?.src ?? activeActor.cutoutUrl ?? activeActor.avatarUrl;
      const hasDistinctCutout = Boolean(
        activeActor.cutoutUrl && activeActor.cutoutUrl !== activeActor.avatarUrl,
      );
      const isFallbackAvatar = Boolean(
        hasDistinctCutout && displayedSrc && displayedSrc === activeActor.avatarUrl,
      );
      const isAvatarOnly = Boolean(
        !hasDistinctCutout
        && displayedSrc
        && activeActor.avatarUrl
        && displayedSrc === activeActor.avatarUrl
        && !activeActor.headRectangle,
      );
      const isDisplayingCutout = Boolean(
        !isFallbackAvatar
        && !isAvatarOnly
        && displayedSrc
        && activeActor.cutoutUrl
        && displayedSrc === activeActor.cutoutUrl,
      );

      const boxW = actorW;
      const boxH = actorH * ACTOR_IMG_HEIGHT_RATIO;
      const renderedW = Math.min(boxW, boxH * aspect);
      const renderedH = renderedW / aspect;
      const imgLeft = (boxW - renderedW) / 2;

      const head = isDisplayingCutout
        ? (activeActor.headRectangle ?? DEFAULT_CUTOUT_HEAD)
        : DEFAULT_AVATAR_HEAD;

      const actorCenterX = castRect.left + (spotX / 100) * castRect.width;
      const localHeadOffsetX = imgLeft + (head.x + head.width / 2) * renderedW - boxW / 2;
      const localHeadY = (head.y + head.height / 2) * renderedH;
      const originY = castRect.bottom - actorH + ACTIVE_ACTOR_ORIGIN_Y_RATIO * actorH;

      const headScreenX = actorCenterX + localHeadOffsetX * ACTIVE_ACTOR_SCALE;
      const headScreenY =
        originY
        + (localHeadY - ACTIVE_ACTOR_ORIGIN_Y_RATIO * actorH) * ACTIVE_ACTOR_SCALE
        + ACTIVE_ACTOR_TRANSLATE_Y;
      // Use horizontal head width (with generous clearance for wide portraits/ears) so tails never touch the face.
      const headRadius = clamp(
        head.width * renderedW * ACTIVE_ACTOR_SCALE * 0.52,
        38,
        Math.min(165, renderedW * 0.44),
      );

      // Compute beside-vs-top clearance from stable 88% desktop height so 66% <-> 88% CSS changes cannot oscillate (F-033).
      const stableDesktopBoxH = castRect.height * 0.88 * ACTOR_IMG_HEIGHT_RATIO;
      const stableDesktopRenderedW = Math.min(boxW, stableDesktopBoxH * aspect);
      const stableDesktopImgLeft = (boxW - stableDesktopRenderedW) / 2;
      const stableDesktopLocalHeadOffsetX =
        stableDesktopImgLeft + (head.x + head.width / 2) * stableDesktopRenderedW - boxW / 2;
      const besideHeadX = actorCenterX + stableDesktopLocalHeadOffsetX * ACTIVE_ACTOR_SCALE - anchorRect.left;
      const besideHeadRadius = clamp(
        head.width * stableDesktopRenderedW * ACTIVE_ACTOR_SCALE * 0.52,
        38,
        Math.min(165, stableDesktopRenderedW * 0.44),
      );

      const next: MeasuredHeadAnchor = {
        headX: headScreenX - anchorRect.left,
        headY: headScreenY - anchorRect.top,
        headRadius,
        besideHeadX,
        besideHeadRadius,
        anchorWidth: anchorRect.width,
        anchorHeight: anchorRect.height,
      };
      setMeasuredHead((prev) =>
        prev
        && Math.abs(prev.headX - next.headX) < 0.5
        && Math.abs(prev.headY - next.headY) < 0.5
        && Math.abs(prev.headRadius - next.headRadius) < 0.5
        && Math.abs(prev.besideHeadX - next.besideHeadX) < 0.5
        && Math.abs(prev.besideHeadRadius - next.besideHeadRadius) < 0.5
        && Math.abs(prev.anchorWidth - next.anchorWidth) < 0.5
        && Math.abs(prev.anchorHeight - next.anchorHeight) < 0.5
          ? prev
          : next,
      );
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (castLayerRef.current) observer.observe(castLayerRef.current);
    if (bubbleAnchorRef.current) observer.observe(bubbleAnchorRef.current);
    if (activeActorElRef.current) observer.observe(activeActorElRef.current);
    return () => observer.disconnect();
  }, [activeActor, activeActorDims, activeScene, compactViewport, spotX]);

  // Pick the side with the most horizontal clearance from the speaker's head/ears.
  // Use the beat's widest required gap (thinking if present) for the beside-vs-top decision
  // so cramped desktop actors never jump height between thinking and speaking (F-028).
  const desktopBubbleBox = useMemo(() => {
    if (compactViewport || !measuredHead) return null;
    const margin = 12;
    const beatNeedsTopCheckGap = activeBeat?.thinking ? 80 : 26;
    const worstRoomRight =
      measuredHead.anchorWidth - (measuredHead.besideHeadX + measuredHead.besideHeadRadius + beatNeedsTopCheckGap) - margin;
    const worstRoomLeft =
      measuredHead.besideHeadX - measuredHead.besideHeadRadius - beatNeedsTopCheckGap - margin;
    if (Math.max(worstRoomRight, worstRoomLeft) < MIN_BESIDE_BUBBLE_WIDTH) {
      return null;
    }
    const gap = effectiveSubPhase === "thinking" ? 80 : 26;
    const rightStart = measuredHead.headX + measuredHead.headRadius + gap;
    const leftEnd = measuredHead.headX - measuredHead.headRadius - gap;
    const roomRight = measuredHead.anchorWidth - rightStart - margin;
    const roomLeft = leftEnd - margin;
    const side: "left" | "right" = roomRight >= roomLeft ? "right" : "left";
    const availableRoom = side === "right" ? roomRight : roomLeft;
    const width = Math.min(420, Math.max(MIN_BESIDE_BUBBLE_WIDTH, Math.floor(availableRoom)));
    const left = side === "right" ? rightStart : leftEnd - width;
    const top = clamp(measuredHead.headY - 56, 8, Math.max(8, measuredHead.anchorHeight - 236));
    // HouseSpeechFrame uses a 2px border + 16px diamond caret (center at top + 2 + tailTop + 8 = top + tailTop + 10).
    const tailTop = clamp(measuredHead.headY - top - 10, 20, 116);
    const thoughtCircles =
      effectiveSubPhase === "thinking"
        ? thoughtTail(
            {
              x: measuredHead.headX + (side === "right" ? 1 : -1) * (measuredHead.headRadius * 0.96),
              y: measuredHead.headY,
            },
            {
              x: side === "right" ? left : left + width,
              y: clamp(measuredHead.headY, top + 28, top + 104),
            },
            0.7,
          )
        : [];
    return { side, left, top, width, tailTop, thoughtCircles };
  }, [activeBeat?.thinking, compactViewport, effectiveSubPhase, measuredHead]);

  const bubbleSide: "left" | "right" | "top" = compactViewport
    ? "top"
    : measuredHead
      ? (desktopBubbleBox?.side ?? "top")
      : spotX <= 54
        ? "right"
        : "left";

  const mobileTailLeft = measuredHead
    ? `${clamp(Math.round(measuredHead.headX), 26, Math.max(26, Math.round(measuredHead.anchorWidth) - 42))}px`
    : `clamp(26px, ${spotX}%, calc(100% - 42px))`;

  const speechTail =
    bubbleSide === "top"
      ? {
          side: "bottom" as const,
          style: { left: mobileTailLeft },
        }
      : bubbleSide === "right"
        ? { side: "left" as const, style: { top: desktopBubbleBox?.tailTop ?? 36 } }
        : { side: "right" as const, style: { top: desktopBubbleBox?.tailTop ?? 36 } };

  const sceneHasAudio = Boolean(activeScene?.beats.some((beat) => Boolean(beat.audioUrl)));
  const backdropUrl =
    activeScene?.backdropUrl
    ?? (kind === "werewolf"
      ? "/visual/werewolf/rooms-v1/village-hall.webp"
      : "/home/influence-home-background.png");

  const renderHeadBubble = () => {
    if (!activeScene || !activeBeat) return null;
    const isThinking = effectiveSubPhase === "thinking" && Boolean(activeBeat.thinking);
    const hasMeasuredThoughtTail = Boolean(
      isThinking && desktopBubbleBox && desktopBubbleBox.thoughtCircles.length > 0,
    );
    const slotStyle: React.CSSProperties = desktopBubbleBox
      ? {
          left: desktopBubbleBox.left,
          top: desktopBubbleBox.top,
          width: desktopBubbleBox.width,
          right: "auto",
          ["--spot-x" as string]: `${spotX}%`,
        }
      : {
          ["--spot-x" as string]: measuredHead && bubbleSide === "top" ? mobileTailLeft : `${spotX}%`,
        };

    return (
      <>
        {hasMeasuredThoughtTail &&
          desktopBubbleBox!.thoughtCircles.map((circle, idx) => (
            <span
              key={`tail:${activeScene.id}:${activeBeat.id}:${idx}`}
              aria-hidden="true"
              data-thought-tail
              className={styles.measuredThoughtDot}
              style={circle}
            />
          ))}
        <div
          key={`${activeScene.id}:${activeBeat.id}:${effectiveSubPhase}`}
          className={styles.headBubbleSlot}
          data-side={bubbleSide}
          style={slotStyle}
          aria-live={paused || reducedMotion ? "polite" : "off"}
        >
          {isThinking ? (
            <div className={styles.thoughtBubbleWrap} data-side={bubbleSide}>
              {!hasMeasuredThoughtTail && (
                <span className={styles.thoughtTailDots} data-side={bubbleSide} aria-hidden="true">
                  <span className={styles.thoughtDotSm} data-thought-tail />
                  <span className={styles.thoughtDotMd} data-thought-tail />
                  <span className={styles.thoughtDotLg} data-thought-tail />
                </span>
              )}
              <aside
                aria-label={`${activeBeat.speakerName} thinking`}
                data-in-scene-thinking
                className={styles.thoughtBubble}
              >
                <div className={styles.thoughtBubbleHeader}>
                  <span className={styles.thoughtEllipsis} aria-hidden="true">••• </span>
                  <span>{activeBeat.speakerName} thinks</span>
                </div>
                <p
                  className={styles.thoughtBubbleText}
                  data-dense={
                    (activeBeat.thinking?.length ?? 0) > DENSE_EXCERPT_CHARS ? "true" : undefined
                  }
                >
                  {activeBeat.thinking}
                </p>
              </aside>
            </div>
          ) : (
            <HouseSpeechFrame
              tail={speechTail}
              style={{
                position: "relative",
                width: "100%",
                padding: "14px 18px",
                zIndex: 10,
              }}
            >
              <div className={styles.speechBubbleHeader}>
                <span data-speaker-name>{activeBeat.speakerName}</span>
              </div>
              <blockquote className={styles.speechBubbleQuote}>
                <p
                  data-dense={
                    activeBeat.speech.length > DENSE_EXCERPT_CHARS ? "true" : undefined
                  }
                >
                  {activeBeat.speech}
                </p>
              </blockquote>
            </HouseSpeechFrame>
          )}
        </div>
      </>
    );
  };

  return (
    <section
      className={styles.broadcastStage}
      data-game={kind}
      data-subphase={activeScene && activeBeat ? effectiveSubPhase : undefined}
      data-bubble-top={bubbleSide === "top" ? "true" : undefined}
      data-navigable={hasMultipleSteps && activeScene ? "true" : undefined}
      data-transitioning={transitioning || undefined}
      aria-labelledby="house-home-title"
      aria-roledescription={scenes.length > 0 ? "carousel" : undefined}
      aria-keyshortcuts={hasMultipleSteps ? "ArrowLeft ArrowRight" : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onPointerDown={handleStagePointerDown}
      onPointerUp={handleStagePointerUp}
      onPointerCancel={handleStagePointerCancel}
      onClick={handleStageClick}
      onKeyDown={handleStageKeyDown}
      onFocusCapture={(event) => {
        setFocused(true);
        const target = event.target as HTMLElement | null;
        if (target?.dataset.playControl !== "true") {
          setFocusOverridePlay(false);
        }
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
          setFocusOverridePlay(false);
        }
      }}
    >
      {/* Layer 0: Cross-fading backdrop with 2.5D depth parallax */}
      <div
        className={styles.stageBackdropLayer}
        style={{ ["--spot-x" as string]: `${spotX}%` }}
        aria-hidden="true"
      >
        {/* Dynamic API/S3 visual-mode backdrops bypass static Next image domain allowlists. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          key={activeScene ? activeScene.id : `empty:${kind}`}
          src={backdropUrl}
          alt=""
          decoding="async"
          className={styles.stageBackdropImg}
        />
      </div>

      {/* Layer 1: 2.5D Lighting, Spotlight Cone, Thinking Vignette & Floor Mist */}
      <div
        className={styles.stageAtmosphere}
        style={{ ["--spot-x" as string]: `${spotX}%` }}
        aria-hidden="true"
      />
      {activeScene && activeBeat && effectiveSubPhase === "thinking" && (
        <div
          className={styles.stageThinkingVignette}
          data-thinking-vignette
          style={{ ["--spot-x" as string]: `${spotX}%` }}
          aria-hidden="true"
        />
      )}

      {/* Layer 2: 2.5D Sliding & Scaling Waist-Up Cast */}
      {activeScene && activeScene.actors.length > 0 && (
        <div ref={castLayerRef} className={styles.stageCastLayer} data-cast-layer>
          {activeScene.actors.map((actor, idx) => {
            const isActive = activeBeat ? actor.playerId === activeBeat.speakerId : idx === 0;
            return (
              <StageActorFigure
                key={`${activeScene.id}:${actor.playerId}`}
                actor={actor}
                active={isActive}
                slotIndex={idx}
                totalActors={activeScene.actors.length}
                sceneKey={activeScene.id}
                actorRef={
                  isActive
                    ? (el) => {
                        activeActorElRef.current = el;
                      }
                    : undefined
                }
                onImageMeasured={handleImageMeasured}
              />
            );
          })}
        </div>
      )}

      {/* Layer 3: Broadcast HUD in normal flex flow (head bubble stays strictly below top bar) */}
      <div className={styles.stageHud}>
        <div className={styles.stageTopBar}>
          <h1 id="house-home-title" className={styles.stageHeadline}>
            AI social games. <em>Play free.</em>
          </h1>

          <div className={styles.kindSwitcher} role="group" aria-label="Game type">
            <button
              type="button"
              aria-pressed={kind === "influence"}
              className={styles.kindTab}
              data-active={kind === "influence"}
              onClick={() => handleSwitchKind("influence")}
            >
              Influence
            </button>
            <button
              type="button"
              aria-pressed={kind === "werewolf"}
              className={styles.kindTab}
              data-active={kind === "werewolf"}
              onClick={() => handleSwitchKind("werewolf")}
            >
              Werewolf
            </button>
          </div>
        </div>

        <div ref={bubbleAnchorRef} className={styles.stageBubbleAnchor} data-bubble-anchor>
          {renderHeadBubble()}
        </div>

        {activeScene && activeBeat ? (
          <div className={styles.stageFooterBar}>
            <div className={styles.stageMetaRow}>
              <span className={styles.stagePhasePill}>{activeScene.phaseLabel}</span>
              <span className={styles.stageGameTitle}>{activeScene.gameTitle}</span>
            </div>

            <div className={styles.stageControlsRow}>
              <Link href={activeScene.replayHref} className={styles.stageWatchBtn}>
                Watch <span aria-hidden="true">↗</span>
              </Link>

              {hasMultipleSteps && !reducedMotion && (
                <button
                  type="button"
                  data-play-control="true"
                  className={styles.stageGhostIconBtn}
                  aria-pressed={paused}
                  aria-label={paused ? "Play scenes" : "Pause scenes"}
                  title={paused ? "Play" : "Pause"}
                  onClick={() => {
                    setPaused((currentlyPaused) => {
                      const nextPaused = !currentlyPaused;
                      setFocusOverridePlay(!nextPaused);
                      return nextPaused;
                    });
                  }}
                >
                  {paused ? (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <polygon points="6 4 20 12 6 20 6 4" />
                    </svg>
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <rect x="6" y="4" width="4" height="16" rx="1" />
                      <rect x="14" y="4" width="4" height="16" rx="1" />
                    </svg>
                  )}
                </button>
              )}

              {sceneHasAudio && (
                <button
                  type="button"
                  className={styles.stageGhostIconBtn}
                  aria-pressed={audioEnabled}
                  aria-label={audioEnabled ? "Mute scene audio" : "Unmute scene audio"}
                  title={audioEnabled ? "Mute" : "Unmute"}
                  onClick={() => {
                    setAudioEndedKey(null);
                    setAudioEnabled((value) => !value);
                  }}
                >
                  {audioEnabled ? (
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                      <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                    </svg>
                  ) : (
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                      <line x1="23" y1="9" x2="17" y2="15" />
                      <line x1="17" y1="9" x2="23" y2="15" />
                    </svg>
                  )}
                </button>
              )}
            </div>
          </div>
        ) : loadState === "loading" ? (
          <div className={styles.stageStatusState} data-stage-status="loading">
            <HouseWakeNotice
              active
              variant="bar"
              subject="featured scenes"
              initialLabel="Opening stage…"
            />
          </div>
        ) : loadState === "error" ? (
          <div
            className={styles.stageEmptyState}
            role="alert"
            data-testid="house-cold-start-error"
            data-waking={loadErrorWaking}
            data-stage-status="error"
          >
            <p className={styles.stageEmptyTitle}>
              {loadErrorWaking ? "The House is still waking up." : "Could not load featured scenes."}
            </p>
            <div className={styles.stageErrorActions}>
              <button
                type="button"
                className={styles.stageWatchBtn}
                onClick={() => {
                  setLoadErrorWaking(false);
                  setLoadState("loading");
                  setRetryNonce((n) => n + 1);
                }}
              >
                Try again
              </button>
              <Link href="/games" className={styles.stageAllGamesLink}>
                All games <span aria-hidden="true">→</span>
              </Link>
            </div>
          </div>
        ) : (
          <div className={styles.stageEmptyState} data-stage-status="empty">
            <p className={styles.stageEmptyTitle}>The stage is set.</p>
            <Link href="/games" className={styles.stageWatchBtn}>
              All games <span aria-hidden="true">→</span>
            </Link>
          </div>
        )}
      </div>

      <audio
        ref={audioRef}
        preload="none"
        onEnded={() => {
          if (!audioEnabled) return;
          if (autoAdvanceAllowed) {
            setAudioEndedKey(null);
            advanceStep();
          } else if (activeBeatKey) {
            setAudioEndedKey(activeBeatKey);
          }
        }}
        onError={() => {
          setAudioEndedKey(null);
          setAudioEnabled(false);
        }}
      />
    </section>
  );
}
