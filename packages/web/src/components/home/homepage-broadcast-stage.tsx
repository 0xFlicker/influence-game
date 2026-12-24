"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { paginateSpeech, speechPageIndex, speechPageStarts } from "@/app/games/[slug]/components/speech-pages";
import { HouseWakeNotice } from "@/components/cold-start/house-cold-start";
import { HouseSpeechFrame } from "@/components/watch/house-speech-frame";
import { thoughtTail } from "@/components/watch/thought-tail";
import {
  getHomepageScenes,
  isDatabaseWakingError,
  type HomepageCuratedScene,
  type HomepageHeadRectangle,
  type HomepageSceneActor,
  type HomepageSceneBeat,
  type PublicHomepageScenesSnapshot,
} from "@/lib/api";
import {
  getActorImageCandidates,
  getInFlightAudioPreload,
  getPreferredActorImageSrc,
  getPreloadedActorDimensions,
  getPreloadedAudioObjectUrl,
  invalidatePreloadedAudioUrl,
  isHomepageAudioPreloadingEnabled,
  isHomepagePreloadingEnabled,
  isImageUrlReady,
  isSceneAssetsReady,
  preloadAudioUrl,
  preloadSceneAssets,
  recordErroredImageUrl,
  recordLoadedImageUrl,
  setActiveHomepageAudioObjectUrl,
  shouldSkipSpeculativePrefetch,
} from "./homepage-scene-preloader";
import styles from "./homepage.module.css";

const THINKING_DURATION_MS = 3200;
const SPEAKING_DURATION_MS = 4200;
const REFRESH_STALE_MS = 60_000;
const DENSE_EXCERPT_CHARS = 150;
const SCENE_NAV_DEBOUNCE_MS = 120;
const SCENE_PRELOAD_TIMEOUT_MS = 1800;
const SPECULATIVE_PRELOAD_TIMEOUT_MS = 2000;
const LOADING_HINT_DELAY_MS = 180;
const INITIAL_PREFETCH_FALLBACK_MS = 1400;
const AUDIO_START_STALL_TIMEOUT_MS = 6000;
const AUDIO_PREFETCH_AHEAD_CLIPS = 3;
// Tiny 1-sample silent PCM WAV used only to unlock <audio> synchronously during an Unmute click
// when the current sub-phase has no clip yet so subsequent clips are allowed under Safari/Chrome autoplay policies.
const SILENT_AUDIO_UNLOCK_URI =
  "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

function clipUrlForSubPhase(
  beat: HomepageSceneBeat | null,
  subPhase: BeatSubPhase,
): string | null {
  if (!beat) return null;
  if (subPhase === "thinking") {
    return beat.thinking ? (beat.thinkingAudioUrl ?? null) : null;
  }
  return beat.audioUrl ?? null;
}

function readingDurationMs(subPhase: BeatSubPhase, text: string): number {
  const length = text.trim().length;
  if (subPhase === "thinking") {
    return clamp(1800 + length * 22, THINKING_DURATION_MS, 12000);
  }
  return clamp(2200 + length * 24, SPEAKING_DURATION_MS, 14000);
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

// Mirrors composed-room.tsx default head box and active foreground CSS framing in homepage.module.css.
const DEFAULT_CUTOUT_HEAD: HomepageHeadRectangle = { x: 0.39, y: 0.03, width: 0.22, height: 0.14 };
const DEFAULT_AVATAR_HEAD: HomepageHeadRectangle = { x: 0.18, y: 0.22, width: 0.64, height: 0.44 };
const ACTIVE_ACTOR_SCALE = 1.06;
const BELOW_ACTOR_SCALE = 1.0;
const BELOW_ACTOR_MIN_SCALE = 0.28;
const ACTIVE_ACTOR_TRANSLATE_Y = 0;
const ACTIVE_ACTOR_ORIGIN_Y_RATIO = 0.5;
const ACTOR_IMG_HEIGHT_RATIO = 1.0;
const DESKTOP_CAST_TOP_INSET = 64;
const DESKTOP_CAST_BOTTOM_INSET = 80;
const MIN_BESIDE_BUBBLE_WIDTH = 220;
const DESKTOP_BUBBLE_MAX_WIDTH = 580;
const DESKTOP_BELOW_BUBBLE_MAX_WIDTH = 720;
const MOBILE_BUBBLE_MAX_HEIGHT = 220;
const BUBBLE_MIN_HEIGHT = 180;
const BELOW_BUBBLE_MIN_HEIGHT = 96;
const BELOW_BUBBLE_FLOOR_HEIGHT = 72;
const CRAMPED_BELOW_ANCHOR_MAX_HEIGHT = 145;
const CRAMPED_BELOW_BUBBLE_MIN_HEIGHT = 64;
const CRAMPED_BELOW_THINKING_GAP = 28;
const CRAMPED_BELOW_SPEECH_GAP = 12;
const BELOW_HEAD_MIN_CLEARANCE = 88;
const BELOW_HEAD_SPEECH_GAP = 20;
const BELOW_HEAD_THINKING_GAP = 44;

function seekTimeForPageFraction(fraction: number, duration: number): number {
  if (fraction <= 0) return 0;
  // Add a 10ms nudge past the exact boundary so IEEE-754 division and browser audio sample
  // quantization never land 1 ULP below starts[page] and snap back to the preceding page.
  return Math.min(duration, fraction * duration + 0.01);
}

function pageStartOffsets(pages: readonly string[]): number[] {
  const offsets: number[] = [];
  let offset = 0;
  for (const page of pages) {
    offsets.push(offset);
    offset += page.length;
  }
  return offsets;
}

function pageIndexForCharOffset(pages: readonly string[], charOffset: number): number {
  if (pages.length <= 1 || charOffset <= 0) return 0;
  const offsets = pageStartOffsets(pages);
  let matched = 0;
  for (let i = 0; i < offsets.length; i++) {
    if (offsets[i]! <= charOffset) matched = i;
    else break;
  }
  return matched;
}

/**
 * Deterministic word-wrapped text height fallback for SSR and headless DOM tests where
 * layout geometry is unavailable. Real browsers refine pagination with an offscreen DOM probe.
 */
function estimateWrappedHeight(
  text: string,
  contentWidth: number,
  fontSize: number,
  lineHeight: number,
): number {
  const safeWidth = Math.max(40, contentWidth);
  const charsPerLine = Math.max(8, Math.floor(safeWidth / (fontSize * 0.56)));
  const paragraphs = text.split(/\r?\n/);
  let lines = 0;
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      lines += 1;
      continue;
    }
    const words = trimmed.split(/\s+/);
    let currentLen = 0;
    let paraLines = 1;
    for (const word of words) {
      if (word.length > charsPerLine) {
        if (currentLen > 0) {
          paraLines += 1;
          currentLen = 0;
        }
        paraLines += Math.ceil(word.length / charsPerLine) - 1;
        currentLen = word.length % charsPerLine || charsPerLine;
        continue;
      }
      if (currentLen === 0) {
        currentLen = word.length;
      } else if (currentLen + 1 + word.length <= charsPerLine) {
        currentLen += 1 + word.length;
      } else {
        paraLines += 1;
        currentLen = word.length;
      }
    }
    lines += paraLines;
  }
  return Math.ceil(lines * fontSize * lineHeight);
}

interface MeasuredHeadAnchor {
  actorKey: string;
  headX: number;
  headY: number;
  headRadius: number;
  /** Stable head center X and radius computed at the invariant desktop beside-layout height so below-vs-beside placement never oscillates. */
  besideHeadX: number;
  besideHeadRadius: number;
  /** Unscaled cast coordinates used to position bubbles cleanly below faces without feedback loops. */
  belowCastTopOffset: number;
  belowChinFromCastTop: number;
  belowChinFromCastTopCentered: number;
  belowBoxHeight: number;
  belowRenderedHeight: number;
  belowActorCenterOffset: number;
  belowLocalHeadOffsetX: number;
  anchorWidth: number;
  anchorHeight: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

type StageKind = "influence" | "werewolf";
type BeatSubPhase = "thinking" | "speaking";

interface StageCursor {
  kind: StageKind;
  sceneIndex: number;
  beatIndex: number;
  subPhase: BeatSubPhase;
}

interface PendingStageTransition {
  cursor: StageCursor;
  debounceMs: number;
  token: number;
  source: "auto" | "manual";
  wrappedToFirstScene?: boolean;
  isKindSwitch?: boolean;
}

function scenesForKind(
  snapshot: PublicHomepageScenesSnapshot | null,
  kind: StageKind,
): readonly HomepageCuratedScene[] {
  if (!snapshot) return [];
  return kind === "werewolf" ? snapshot.werewolf : snapshot.influence;
}

function resolveCursorPosition(
  snapshot: PublicHomepageScenesSnapshot | null,
  cursor: StageCursor,
) {
  const scenes = scenesForKind(snapshot, cursor.kind);
  const safeSceneIndex = scenes.length > 0 ? ((cursor.sceneIndex % scenes.length) + scenes.length) % scenes.length : 0;
  const scene = scenes[safeSceneIndex] ?? null;
  const beats = scene?.beats ?? [];
  const safeBeatIndex = beats.length > 0 ? ((cursor.beatIndex % beats.length) + beats.length) % beats.length : 0;
  const beat = beats[safeBeatIndex] ?? null;
  const effectiveSubPhase: BeatSubPhase =
    cursor.subPhase === "thinking" && Boolean(beat?.thinking) ? "thinking" : "speaking";
  return { scenes, safeSceneIndex, scene, beats, safeBeatIndex, beat, effectiveSubPhase };
}

function computeForwardCursor(
  snapshot: PublicHomepageScenesSnapshot | null,
  current: StageCursor,
): { next: StageCursor; wrappedToFirstScene: boolean } | null {
  const { scenes, safeSceneIndex, scene, safeBeatIndex, beat, effectiveSubPhase } =
    resolveCursorPosition(snapshot, current);
  if (!scene || !beat || scenes.length === 0) return null;
  if (effectiveSubPhase === "thinking") {
    return {
      next: {
        kind: current.kind,
        sceneIndex: safeSceneIndex,
        beatIndex: safeBeatIndex,
        subPhase: "speaking",
      },
      wrappedToFirstScene: false,
    };
  }
  if (safeBeatIndex + 1 < scene.beats.length) {
    return {
      next: {
        kind: current.kind,
        sceneIndex: safeSceneIndex,
        beatIndex: safeBeatIndex + 1,
        subPhase: "thinking",
      },
      wrappedToFirstScene: false,
    };
  }
  const nextSceneIdx = (safeSceneIndex + 1) % scenes.length;
  return {
    next: {
      kind: current.kind,
      sceneIndex: nextSceneIdx,
      beatIndex: 0,
      subPhase: "thinking",
    },
    wrappedToFirstScene: nextSceneIdx === 0,
  };
}

function resolveAudioHref(src: string): string {
  return new URL(src, window.location.origin).href;
}

function upcomingAudioUrls(
  snapshot: PublicHomepageScenesSnapshot | null,
  startCursor: StageCursor,
  maxCount = AUDIO_PREFETCH_AHEAD_CLIPS,
  options?: { includeStart?: boolean; excludeUrl?: string | null },
): string[] {
  if (!snapshot || maxCount <= 0) return [];
  const startResolved = resolveCursorPosition(snapshot, startCursor);
  if (!startResolved.scene || !startResolved.beat) return [];
  const startId = `${startCursor.kind}:${startResolved.safeSceneIndex}:${startResolved.safeBeatIndex}:${startResolved.effectiveSubPhase}`;
  const startUrl = clipUrlForSubPhase(startResolved.beat, startResolved.effectiveSubPhase);
  const urls: string[] = [];
  const seen = new Set<string>(options?.excludeUrl ? [options.excludeUrl] : []);

  if (options?.includeStart) {
    if (startUrl && !seen.has(startUrl)) {
      seen.add(startUrl);
      urls.push(startUrl);
    }
  } else if (startUrl) {
    seen.add(startUrl);
  }

  let cursor = startCursor;
  for (let step = 0; step < 8 && urls.length < maxCount; step += 1) {
    const forward = computeForwardCursor(snapshot, cursor);
    if (!forward) break;
    cursor = forward.next;
    const resolved = resolveCursorPosition(snapshot, cursor);
    if (!resolved.scene || !resolved.beat) break;
    const stepId = `${cursor.kind}:${resolved.safeSceneIndex}:${resolved.safeBeatIndex}:${resolved.effectiveSubPhase}`;
    if (stepId === startId) break;
    const url = clipUrlForSubPhase(resolved.beat, resolved.effectiveSubPhase);
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}

function computeBackwardCursor(
  snapshot: PublicHomepageScenesSnapshot | null,
  current: StageCursor,
): StageCursor | null {
  const { scenes, safeSceneIndex, scene, safeBeatIndex, beat, effectiveSubPhase } =
    resolveCursorPosition(snapshot, current);
  if (!scene || !beat || scenes.length === 0) return null;
  if (effectiveSubPhase === "speaking" && beat.thinking) {
    return {
      kind: current.kind,
      sceneIndex: safeSceneIndex,
      beatIndex: safeBeatIndex,
      subPhase: "thinking",
    };
  }
  if (safeBeatIndex > 0) {
    return {
      kind: current.kind,
      sceneIndex: safeSceneIndex,
      beatIndex: safeBeatIndex - 1,
      subPhase: "speaking",
    };
  }
  const prevSceneIdx = (safeSceneIndex + scenes.length - 1) % scenes.length;
  const prevScene = scenes[prevSceneIdx];
  const lastBeatIdx = prevScene && prevScene.beats.length > 0 ? prevScene.beats.length - 1 : 0;
  return {
    kind: current.kind,
    sceneIndex: prevSceneIdx,
    beatIndex: lastBeatIdx,
    subPhase: "speaking",
  };
}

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
  pinTop = false,
  slotIndex,
  totalActors,
  sceneKey,
  actorRef,
  onImageMeasured,
  onAssetSettled,
}: {
  actor: HomepageSceneActor;
  active: boolean;
  pinTop?: boolean;
  slotIndex: number;
  totalActors: number;
  sceneKey: string;
  actorRef?: (el: HTMLDivElement | null) => void;
  onImageMeasured: (actorKey: string, src: string, width: number, height: number) => void;
  onAssetSettled: (actorKey: string) => void;
}) {
  const candidates = useMemo(() => getActorImageCandidates(actor), [actor]);
  const preferredInitial = useMemo(() => getPreferredActorImageSrc(actor), [actor]);

  const candidateKey = `${sceneKey}\0${candidates.join("\0")}`;
  const [attemptState, setAttemptState] = useState<{ key: string; index: number }>({
    key: candidateKey,
    index: preferredInitial.candidateIndex,
  });
  const candidateIndex =
    attemptState.key === candidateKey ? attemptState.index : preferredInitial.candidateIndex;
  const src = candidateIndex < candidates.length ? candidates[candidateIndex]! : null;
  const actorKey = `${sceneKey}:${actor.playerId}`;

  useEffect(() => {
    if (src === null) {
      onAssetSettled(actorKey);
    }
  }, [actorKey, onAssetSettled, src]);

  const enterSide =
    totalActors <= 1
      ? "center"
      : slotIndex < totalActors / 2
        ? "left"
        : slotIndex >= Math.ceil(totalActors / 2)
          ? "right"
          : "center";

  const hasDistinctCutout = Boolean(actor.cutoutUrl && actor.cutoutUrl !== actor.avatarUrl);
  const isPortraitFallback = Boolean(
    src
    && (
      (hasDistinctCutout && src === actor.avatarUrl)
      || (!hasDistinctCutout && actor.avatarUrl && src === actor.avatarUrl && !actor.headRectangle)
    ),
  );

  return (
    <div
      key={actorKey}
      ref={actorRef}
      className={styles.stageActor}
      data-active={active}
      data-below-pin-top={pinTop ? "true" : undefined}
      data-enter={enterSide}
      data-idle-slot={slotIndex % 3}
      style={{ ["--actor-x" as string]: `${actorSlotPercent(slotIndex, totalActors)}%` }}
    >
      <div className={styles.stageActorDrift}>
        <div
          className={styles.stageActorFrame}
          data-portrait-fallback={isPortraitFallback ? "true" : undefined}
        >
          {src ? (
            // Dynamic API/S3 character cutouts and portraits bypass static Next image domain allowlists.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              ref={(img) => {
                if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
                  recordLoadedImageUrl(src, img.naturalWidth, img.naturalHeight);
                  onImageMeasured(actorKey, src, img.naturalWidth, img.naturalHeight);
                  onAssetSettled(actorKey);
                }
              }}
              src={src}
              alt={actor.name}
              loading="eager"
              decoding="async"
              fetchPriority={active ? "high" : undefined}
              className={styles.stageActorImg}
              onLoad={(event) => {
                const { naturalWidth, naturalHeight } = event.currentTarget;
                if (naturalWidth > 0 && naturalHeight > 0) {
                  recordLoadedImageUrl(src, naturalWidth, naturalHeight);
                  onImageMeasured(actorKey, src, naturalWidth, naturalHeight);
                }
                onAssetSettled(actorKey);
              }}
              onError={() => {
                recordErroredImageUrl(src);
                const nextIndex = candidateIndex + 1;
                setAttemptState({
                  key: candidateKey,
                  index: nextIndex,
                });
                if (nextIndex >= candidates.length) {
                  onAssetSettled(actorKey);
                }
              }}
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
  const [cursor, setCursor] = useState<StageCursor>(() => ({
    kind: initialKindFor(initialScenes),
    sceneIndex: 0,
    beatIndex: 0,
    subPhase: "thinking",
  }));
  const [pendingTarget, setPendingTarget] = useState<PendingStageTransition | null>(null);
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  const [initialSceneSettled, setInitialSceneSettled] = useState(() => !isHomepagePreloadingEnabled());
  const [userInteracted, setUserInteracted] = useState(false);
  const [paused, setPaused] = useState(false);
  const [docHidden, setDocHidden] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [audioEnabled, setAudioEnabled] = useState(false);
  const [audioEndedKey, setAudioEndedKey] = useState<string | null>(null);
  const [audioFailedKey, setAudioFailedKey] = useState<string | null>(null);
  const [audioHoldPageKey, setAudioHoldPageKey] = useState<string | null>(null);
  const [adoptionRetryNonce, setAdoptionRetryNonce] = useState(0);
  const [pageCharOffset, setPageCharOffset] = useState(0);
  const [measuredPagination, setMeasuredPagination] = useState<{
    key: string;
    pages: string[];
    tallestTextHeight: number;
    chromeHeight: number;
  } | null>(null);
  const [compactViewport, setCompactViewport] = useState(false);
  const [measuredHead, setMeasuredHead] = useState<MeasuredHeadAnchor | null>(null);
  const [imageDimsByActor, setImageDimsByActor] = useState<
    Record<string, { src: string; width: number; height: number }>
  >({});

  const kind = cursor.kind;
  const displayedKind = pendingTarget?.cursor.kind ?? cursor.kind;

  const cursorRef = useRef<StageCursor>(cursor);
  cursorRef.current = cursor;
  const pendingTargetRef = useRef<PendingStageTransition | null>(pendingTarget);
  pendingTargetRef.current = pendingTarget;
  const transitioningRef = useRef(transitioning);
  transitioningRef.current = transitioning;
  const autoAdvanceAllowedRef = useRef(false);
  const supersededAdoptionKeyRef = useRef<string | null>(null);
  const transitionTokenRef = useRef(0);
  const settledInitialAssetsRef = useRef<{ sceneId: string | null; keys: Set<string> }>({
    sceneId: null,
    keys: new Set(),
  });
  const lastFetchedRef = useRef<number>(initialScenes ? Date.now() : 0);
  const fetchInFlightRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioPlayTokenRef = useRef(0);
  const lastAudioPlayKeyRef = useRef<string | null>(null);
  const loadedAudioClipRef = useRef<{ key: string; url: string; resolvedSrc: string } | null>(null);
  const audioPrefetchDesiredRef = useRef<string[]>([]);
  const audioPrefetchCurrentRef = useRef<{ url: string; controller: AbortController } | null>(null);
  const audioPrefetchWorkerRunningRef = useRef(false);
  const gestureStartedKeyRef = useRef<string | null>(null);
  const audioUnlockedRef = useRef(false);
  const unlockingSilentAudioRef = useRef(false);
  const pendingAudioPageSeekRef = useRef<{ key: string; fraction: number } | null>(null);
  const pointerStartRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const suppressNextClickRef = useRef(false);
  const stageRef = useRef<HTMLElement | null>(null);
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
        setCursor((current) => {
          const nextKind = fresh[current.kind].length > 0 ? current.kind : initialKindFor(fresh);
          if (nextKind === current.kind) return current;
          const nextCursor: StageCursor = { kind: nextKind, sceneIndex: 0, beatIndex: 0, subPhase: "thinking" };
          cursorRef.current = nextCursor;
          return nextCursor;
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

  const {
    scenes,
    safeSceneIndex,
    scene: activeScene,
    beats,
    beat: activeBeat,
    effectiveSubPhase,
  } = useMemo(() => resolveCursorPosition(snapshot, cursor), [snapshot, cursor]);

  const activeBeatKey = activeScene && activeBeat ? `${activeScene.id}:${activeBeat.id}` : null;
  const activeAudioUrl = clipUrlForSubPhase(activeBeat, effectiveSubPhase);
  const activeSubPhaseAudioKey =
    activeBeatKey && activeAudioUrl ? `${activeBeatKey}:${effectiveSubPhase}` : null;
  const activeAudioPlayable =
    Boolean(audioEnabled && activeAudioUrl && activeSubPhaseAudioKey && audioFailedKey !== activeSubPhaseAudioKey);

  const isThinkingSubPhase = effectiveSubPhase === "thinking" && Boolean(activeBeat?.thinking);
  const activeFullText =
    isThinkingSubPhase && activeBeat?.thinking
      ? activeBeat.thinking
      : (activeBeat?.speech ?? "");

  // Pick the side with the most horizontal clearance from the speaker's head/ears.
  // Use the beat's widest required gap (thinking if present) for the beside-vs-top decision
  // so cramped desktop actors never jump height between thinking and speaking (F-028).
  const desktopBubbleGeometry = useMemo(() => {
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
    const width = Math.min(DESKTOP_BUBBLE_MAX_WIDTH, Math.max(MIN_BESIDE_BUBBLE_WIDTH, Math.floor(availableRoom)));
    const left = side === "right" ? rightStart : leftEnd - width;
    const verticalInset = measuredHead.anchorHeight < BUBBLE_MIN_HEIGHT ? 8 : 16;
    const availableHeight = Math.floor(measuredHead.anchorHeight - verticalInset);
    const maxHeight =
      availableHeight < BUBBLE_MIN_HEIGHT
        ? Math.max(CRAMPED_BELOW_BUBBLE_MIN_HEIGHT, availableHeight)
        : availableHeight;
    return { side, left, width, maxHeight };
  }, [activeBeat?.thinking, compactViewport, effectiveSubPhase, measuredHead]);

  const activeActorIndex = useMemo(() => {
    if (!activeScene || !activeBeat) return 0;
    const idx = activeScene.actors.findIndex((actor) => actor.playerId === activeBeat.speakerId);
    return idx >= 0 ? idx : 0;
  }, [activeBeat, activeScene]);

  const activeActor = activeScene?.actors[activeActorIndex] ?? null;
  const activeActorKey = activeScene && activeActor ? `${activeScene.id}:${activeActor.playerId}` : null;
  const activeMeasuredHead =
    measuredHead && activeActorKey && measuredHead.actorKey === activeActorKey
      ? measuredHead
      : null;

  // Compute below-head framing & clearance.
  // Keep full-body actors centered (transform-origin: center center, object-position: center center)
  // whenever an unscaled centered speaker leaves enough clearance below the chin; only fall back to
  // top-pinned portrait scaling (data-below-pin-top="true") for square avatars or ultra-cramped viewports.
  const belowLayout = useMemo(() => {
    if (!activeMeasuredHead) {
      return {
        actorScale: BELOW_ACTOR_SCALE,
        actorTranslateY: 0,
        pinTop: false,
        belowHeadX: null as number | null,
        belowHeadBottomY: null as number | null,
        belowHeadClearance: BELOW_HEAD_MIN_CLEARANCE,
        belowAvailableHeight: null as number | null,
        cramped: false,
      };
    }
    const regularWorstTailGap = activeBeat?.thinking
      ? BELOW_HEAD_THINKING_GAP
      : BELOW_HEAD_SPEECH_GAP;
    const crampedWorstTailGap = activeBeat?.thinking
      ? CRAMPED_BELOW_THINKING_GAP
      : CRAMPED_BELOW_SPEECH_GAP;

    const unscaledCenteredRegularClearance =
      activeMeasuredHead.belowCastTopOffset
      + activeMeasuredHead.belowChinFromCastTopCentered
      + regularWorstTailGap;
    const centeredFitsRegular =
      activeMeasuredHead.anchorHeight >= CRAMPED_BELOW_ANCHOR_MAX_HEIGHT
      && activeMeasuredHead.anchorHeight - unscaledCenteredRegularClearance - 10 >= BELOW_BUBBLE_MIN_HEIGHT;

    const regularMinClearance = Math.max(
      0,
      Math.ceil(
        activeMeasuredHead.belowCastTopOffset
          + activeMeasuredHead.belowChinFromCastTop * BELOW_ACTOR_MIN_SCALE
          + regularWorstTailGap,
      ),
    );
    const regularFitsTopPinned =
      activeMeasuredHead.anchorHeight >= CRAMPED_BELOW_ANCHOR_MAX_HEIGHT
      && activeMeasuredHead.anchorHeight - regularMinClearance - 10 >= BELOW_BUBBLE_MIN_HEIGHT;

    const unscaledCenteredCrampedClearance =
      activeMeasuredHead.belowCastTopOffset
      + activeMeasuredHead.belowChinFromCastTopCentered
      + crampedWorstTailGap;
    const centeredFitsCramped =
      !regularFitsTopPinned
      && activeMeasuredHead.anchorHeight - unscaledCenteredCrampedClearance - 6 >= CRAMPED_BELOW_BUBBLE_MIN_HEIGHT;

    if (centeredFitsRegular || centeredFitsCramped) {
      const cramped = !centeredFitsRegular;
      const bottomPad = cramped ? 6 : 10;
      const thinkingGap = cramped ? CRAMPED_BELOW_THINKING_GAP : BELOW_HEAD_THINKING_GAP;
      const speechGap = cramped ? CRAMPED_BELOW_SPEECH_GAP : BELOW_HEAD_SPEECH_GAP;
      const currentTailGap = isThinkingSubPhase ? thinkingGap : speechGap;
      const belowHeadBottomY =
        activeMeasuredHead.belowCastTopOffset + activeMeasuredHead.belowChinFromCastTopCentered;
      const belowHeadClearance = Math.max(0, Math.ceil(belowHeadBottomY + currentTailGap));
      const belowHeadX =
        activeMeasuredHead.belowActorCenterOffset + activeMeasuredHead.belowLocalHeadOffsetX * BELOW_ACTOR_SCALE;
      const belowAvailableHeight = Math.floor(activeMeasuredHead.anchorHeight - belowHeadClearance - bottomPad);
      return {
        actorScale: BELOW_ACTOR_SCALE,
        actorTranslateY: 0,
        pinTop: false,
        belowHeadX,
        belowHeadBottomY,
        belowHeadClearance,
        belowAvailableHeight,
        cramped,
      };
    }

    const cramped = !regularFitsTopPinned;
    const bottomPad = cramped ? 6 : 10;
    const minBubbleH = cramped ? CRAMPED_BELOW_BUBBLE_MIN_HEIGHT : BELOW_BUBBLE_MIN_HEIGHT;
    const thinkingGap = cramped ? CRAMPED_BELOW_THINKING_GAP : BELOW_HEAD_THINKING_GAP;
    const speechGap = cramped ? CRAMPED_BELOW_SPEECH_GAP : BELOW_HEAD_SPEECH_GAP;
    const maxHeadSpace = Math.max(
      cramped ? 24 : 48,
      Math.floor(activeMeasuredHead.anchorHeight - minBubbleH - bottomPad),
    );
    const beatWorstTailGap = activeBeat?.thinking ? thinkingGap : speechGap;
    const currentTailGap = isThinkingSubPhase ? thinkingGap : speechGap;
    const unscaledWorstClearance =
      activeMeasuredHead.belowCastTopOffset + activeMeasuredHead.belowChinFromCastTop + beatWorstTailGap;

    let actorScale = BELOW_ACTOR_SCALE;
    if (unscaledWorstClearance > maxHeadSpace && activeMeasuredHead.belowChinFromCastTop > 0) {
      const availableChinFromCastTop =
        maxHeadSpace - beatWorstTailGap - activeMeasuredHead.belowCastTopOffset;
      actorScale = clamp(
        availableChinFromCastTop / activeMeasuredHead.belowChinFromCastTop,
        cramped ? 0.18 : BELOW_ACTOR_MIN_SCALE,
        BELOW_ACTOR_SCALE,
      );
    }

    // Keep transform-origin and object-position centered by translating the scaled image's top edge
    // flush with castTop (-(boxH/2 - renderedH*scale/2)), so receding back to background interpolates
    // smoothly with zero 1-frame origin jump (F-006).
    const actorTranslateY =
      (activeMeasuredHead.belowRenderedHeight * actorScale - activeMeasuredHead.belowBoxHeight) / 2;
    const belowHeadBottomY =
      activeMeasuredHead.belowCastTopOffset + activeMeasuredHead.belowChinFromCastTop * actorScale;
    const belowHeadClearance = Math.max(0, Math.ceil(belowHeadBottomY + currentTailGap));
    const belowHeadX =
      activeMeasuredHead.belowActorCenterOffset + activeMeasuredHead.belowLocalHeadOffsetX * actorScale;
    const belowAvailableHeight = Math.floor(activeMeasuredHead.anchorHeight - belowHeadClearance - bottomPad);
    return {
      actorScale,
      actorTranslateY,
      pinTop: true,
      belowHeadX,
      belowHeadBottomY,
      belowHeadClearance,
      belowAvailableHeight,
      cramped,
    };
  }, [activeBeat?.thinking, activeMeasuredHead, isThinkingSubPhase]);

  const bubbleBudget = useMemo(() => {
    const isDense = activeFullText.length > DENSE_EXCERPT_CHARS;
    const isCrampedBelow = !desktopBubbleGeometry && belowLayout.cramped;
    const isCrampedBeside = Boolean(
      desktopBubbleGeometry && measuredHead && measuredHead.anchorHeight < BUBBLE_MIN_HEIGHT,
    );
    const isCramped = isCrampedBelow || isCrampedBeside;
    const fontSize = compactViewport
      ? (isDense ? 12.25 : 13)
      : (isDense ? 13.5 : (isThinkingSubPhase ? 14.5 : 15));
    const lineHeight = compactViewport
      ? (isDense ? 1.36 : 1.4)
      : (isDense ? 1.4 : 1.44);
    const paddingX = isCramped ? 14 : (compactViewport ? 16 : (isThinkingSubPhase ? 20 : 18));
    const paddingY = isCramped ? 8 : (compactViewport ? 12 : (isThinkingSubPhase ? 15 : 14));
    const width = desktopBubbleGeometry
      ? desktopBubbleGeometry.width
      : !compactViewport
        ? Math.min(DESKTOP_BELOW_BUBBLE_MAX_WIDTH, Math.max(260, Math.floor(measuredHead?.anchorWidth ?? 640)))
        : Math.max(240, Math.floor(measuredHead?.anchorWidth ?? 358));
    const belowHeadClearance = belowLayout.belowHeadClearance;
    const belowAvailableHeight = belowLayout.belowAvailableHeight;
    const belowCap = compactViewport ? MOBILE_BUBBLE_MAX_HEIGHT : 260;
    const contentWidth = Math.max(120, width - paddingX * 2 - 4);
    const speakerLabel = activeBeat?.speakerName ?? "";
    const headerText = isThinkingSubPhase ? `••• ${speakerLabel} thinks` : speakerLabel;
    const headerFontSize = isCramped ? 12 : (isThinkingSubPhase ? 13.5 : 14);
    const headerFontWeight = isThinkingSubPhase ? "500" : "600";
    const headerMarginBottom = isCramped ? 3 : 6;
    // Reserve ~44px for the optional inline "88/88" page indicator + gap when estimating wrapped header height.
    const estimatedHeaderHeight =
      estimateWrappedHeight(headerText, Math.max(80, contentWidth - 44), headerFontSize, 1.3) + headerMarginBottom;
    const chromeHeight = paddingY * 2 + 4 + estimatedHeaderHeight;
    // Always reserve at least one full body line (+1px rounding margin) so paginateSpeech never splits
    // ordinary short dialogue character-by-character on cramped viewports (F-007, F-008).
    const singleLineTextHeight = Math.ceil(fontSize * lineHeight) + 1;
    const minTextFloor = isCramped ? singleLineTextHeight : Math.max(36, singleLineTextHeight);
    const crampedMinHeight = Math.max(CRAMPED_BELOW_BUBBLE_MIN_HEIGHT, chromeHeight + singleLineTextHeight);
    const belowFloor = isCrampedBelow ? crampedMinHeight : BELOW_BUBBLE_FLOOR_HEIGHT;
    const maxHeight = desktopBubbleGeometry
      ? isCrampedBeside
        ? Math.max(crampedMinHeight, desktopBubbleGeometry.maxHeight)
        : desktopBubbleGeometry.maxHeight
      : belowAvailableHeight !== null
        ? clamp(
            belowAvailableHeight,
            Math.min(BELOW_BUBBLE_MIN_HEIGHT, Math.max(belowFloor, belowAvailableHeight)),
            belowCap,
          )
        : !compactViewport
          ? Math.max(BUBBLE_MIN_HEIGHT, 220)
          : MOBILE_BUBBLE_MAX_HEIGHT;
    const maxTextHeight = Math.max(minTextFloor, maxHeight - chromeHeight);
    return {
      fontSize,
      lineHeight,
      paddingY,
      contentWidth,
      headerText,
      headerFontSize,
      headerFontWeight,
      headerMarginBottom,
      chromeHeight,
      maxHeight,
      maxTextHeight,
      minTextFloor,
      belowHeadClearance,
      isCramped,
      isCrampedBelow,
    };
  }, [
    activeBeat?.speakerName,
    activeFullText.length,
    belowLayout.belowAvailableHeight,
    belowLayout.belowHeadClearance,
    belowLayout.cramped,
    compactViewport,
    desktopBubbleGeometry,
    isThinkingSubPhase,
    measuredHead,
  ]);

  const estimatedPagination = useMemo(() => {
    if (!activeFullText) {
      return { pages: [""], tallestTextHeight: 0 };
    }
    const measure = (candidate: string) =>
      estimateWrappedHeight(candidate, bubbleBudget.contentWidth, bubbleBudget.fontSize, bubbleBudget.lineHeight);
    const pages = paginateSpeech(activeFullText, (candidate) => measure(candidate) <= bubbleBudget.maxTextHeight);
    const tallestTextHeight = Math.max(...pages.map((page) => measure(page)));
    return { pages, tallestTextHeight };
  }, [activeFullText, bubbleBudget]);

  const paginationKey = useMemo(
    () =>
      JSON.stringify([
        activeFullText,
        bubbleBudget.headerText,
        bubbleBudget.headerFontSize,
        bubbleBudget.headerFontWeight,
        bubbleBudget.contentWidth,
        bubbleBudget.paddingY,
        bubbleBudget.maxHeight,
        bubbleBudget.fontSize,
        bubbleBudget.lineHeight,
      ]),
    [
      activeFullText,
      bubbleBudget.contentWidth,
      bubbleBudget.fontSize,
      bubbleBudget.headerFontSize,
      bubbleBudget.headerFontWeight,
      bubbleBudget.headerText,
      bubbleBudget.lineHeight,
      bubbleBudget.maxHeight,
      bubbleBudget.paddingY,
    ],
  );

  // Refine pagination with a real offscreen DOM probe in real browsers (measuring both wrapped
  // speaker header + page counter and body copy) so unusual glyphs/fonts never overflow the frame;
  // headless DOM environments (height === 0) keep estimatedPagination.
  useIsomorphicLayoutEffect(() => {
    if (!activeFullText || typeof document === "undefined" || !document.body) return;
    const anchorEl = bubbleAnchorRef.current;
    if (!anchorEl) return;
    let active = true;
    const runProbe = () => {
      if (!active || !document.body) return;
      const fontFamily =
        typeof window !== "undefined" && typeof window.getComputedStyle === "function"
          ? window.getComputedStyle(anchorEl).fontFamily
          : "";
      const wrapper = document.createElement("div");
      wrapper.setAttribute("aria-hidden", "true");
      wrapper.dataset.homepageMeasureProbe = "true";
      Object.assign(wrapper.style, {
        position: "fixed",
        left: "-10000px",
        top: "0",
        visibility: "hidden",
        pointerEvents: "none",
        fontFamily,
        width: `${bubbleBudget.contentWidth}px`,
      });

      const headerProbe = document.createElement("div");
      headerProbe.dataset.probeRole = "header";
      Object.assign(headerProbe.style, {
        display: "flex",
        alignItems: "baseline",
        justifyContent: "space-between",
        gap: "10px",
        fontSize: `${bubbleBudget.headerFontSize}px`,
        fontWeight: bubbleBudget.headerFontWeight,
        lineHeight: "1.3",
        width: `${bubbleBudget.contentWidth}px`,
      });
      const headerTitle = document.createElement("span");
      Object.assign(headerTitle.style, { minWidth: "0", overflowWrap: "anywhere" });
      headerTitle.textContent = bubbleBudget.headerText;
      const counterProbe = document.createElement("span");
      Object.assign(counterProbe.style, {
        flex: "0 0 auto",
        fontSize: "11.5px",
        fontWeight: "500",
        whiteSpace: "nowrap",
      });
      counterProbe.textContent = "88/88";
      headerProbe.append(headerTitle, counterProbe);

      const bodyProbe = document.createElement("div");
      bodyProbe.dataset.probeRole = "body";
      Object.assign(bodyProbe.style, {
        whiteSpace: "normal",
        overflowWrap: "anywhere",
        fontWeight: "400",
        fontSize: `${bubbleBudget.fontSize}px`,
        lineHeight: String(bubbleBudget.lineHeight),
        width: `${bubbleBudget.contentWidth}px`,
      });

      wrapper.append(headerProbe, bodyProbe);
      document.body.append(wrapper);
      try {
        const measureBody = (candidate: string) => {
          bodyProbe.textContent = candidate || " ";
          return bodyProbe.getBoundingClientRect().height;
        };
        const fullHeight = measureBody(activeFullText);
        if (fullHeight <= 0) return;

        // First check single-page fit using the header without counter reserve; if multi-page is
        // needed, re-measure header with the page counter present so wrapped headers never clip.
        counterProbe.style.display = "none";
        const singleHeaderHeight = headerProbe.getBoundingClientRect().height;
        const singleChromeHeight =
          singleHeaderHeight > 0
            ? bubbleBudget.paddingY * 2 + 4 + Math.ceil(singleHeaderHeight) + bubbleBudget.headerMarginBottom
            : bubbleBudget.chromeHeight;
        const singleMaxTextHeight = Math.max(
          bubbleBudget.minTextFloor,
          bubbleBudget.maxHeight - singleChromeHeight,
        );

        let chromeHeight = singleChromeHeight;
        let pages: string[];
        if (fullHeight <= singleMaxTextHeight) {
          pages = [activeFullText];
        } else {
          counterProbe.style.display = "";
          const multiHeaderHeight = headerProbe.getBoundingClientRect().height;
          chromeHeight =
            multiHeaderHeight > 0
              ? bubbleBudget.paddingY * 2 + 4 + Math.ceil(multiHeaderHeight) + bubbleBudget.headerMarginBottom
              : singleChromeHeight;
          const multiMaxTextHeight = Math.max(
            bubbleBudget.minTextFloor,
            bubbleBudget.maxHeight - chromeHeight,
          );
          pages = paginateSpeech(activeFullText, (candidate) => measureBody(candidate) <= multiMaxTextHeight);
        }

        const tallestTextHeight = Math.ceil(Math.max(...pages.map((page) => measureBody(page))));
        setMeasuredPagination((prev) => {
          if (
            prev
            && prev.key === paginationKey
            && prev.chromeHeight === chromeHeight
            && prev.tallestTextHeight === tallestTextHeight
            && prev.pages.length === pages.length
            && prev.pages.every((page, idx) => page === pages[idx])
          ) {
            return prev;
          }
          return { key: paginationKey, pages, tallestTextHeight, chromeHeight };
        });
      } finally {
        wrapper.remove();
      }
    };
    runProbe();
    const fontsReady = document.fonts?.ready;
    if (fontsReady && typeof fontsReady.then === "function") {
      void fontsReady.then(runProbe);
    }
    return () => {
      active = false;
    };
  }, [activeFullText, bubbleBudget, paginationKey]);

  const activePages =
    measuredPagination?.key === paginationKey
      ? measuredPagination.pages
      : estimatedPagination.pages;
  const activePageStarts = useMemo(() => pageStartOffsets(activePages), [activePages]);
  const effectiveBubbleHeight = Math.min(
    bubbleBudget.maxHeight,
    measuredPagination?.key === paginationKey
      ? measuredPagination.chromeHeight + measuredPagination.tallestTextHeight
      : bubbleBudget.chromeHeight + estimatedPagination.tallestTextHeight,
  );
  const safePageIndex = pageIndexForCharOffset(activePages, pageCharOffset);
  const activePageText = activePages[safePageIndex] ?? activeFullText;

  const hasMultipleCursorSteps =
    scenes.length > 1 || beats.length > 1 || Boolean(activeBeat?.thinking);
  const hasMultipleSteps = hasMultipleCursorSteps || activePages.length > 1;

  // Track when the very first visible scene's backdrop + cast images finish settling so
  // speculative background preloads never compete with initial homepage LCP/first-load assets.
  const markInitialAssetSettled = useCallback(
    (assetKey: string) => {
      if (initialSceneSettled || !activeScene) return;
      const tracker = settledInitialAssetsRef.current;
      if (tracker.sceneId !== activeScene.id) {
        tracker.sceneId = activeScene.id;
        tracker.keys = new Set();
      }
      tracker.keys.add(assetKey);
      const expectedKeys = [
        `${activeScene.id}:backdrop`,
        ...activeScene.actors.map((actor) => `${activeScene.id}:${actor.playerId}`),
      ];
      if (expectedKeys.every((key) => tracker.keys.has(key))) {
        setInitialSceneSettled(true);
      }
    },
    [activeScene, initialSceneSettled],
  );

  // Safety fallback so background prefetch still starts if an initial scene image is slow.
  useEffect(() => {
    if (initialSceneSettled || !activeScene) return;
    if (isSceneAssetsReady(activeScene)) {
      setInitialSceneSettled(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setInitialSceneSettled(true);
    }, INITIAL_PREFETCH_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [activeScene, initialSceneSettled]);

  const commitCursorNow = useCallback(
    (
      next: StageCursor,
      options?: { wrappedToFirstScene?: boolean; isKindSwitch?: boolean },
    ) => {
      const prev = cursorRef.current;
      const prevResolved = resolveCursorPosition(snapshot, prev);
      const nextResolved = resolveCursorPosition(snapshot, next);
      const positionChanged =
        next.kind !== prev.kind
        || nextResolved.safeSceneIndex !== prevResolved.safeSceneIndex
        || nextResolved.safeBeatIndex !== prevResolved.safeBeatIndex
        || nextResolved.effectiveSubPhase !== prevResolved.effectiveSubPhase;
      transitionTokenRef.current += 1;
      cursorRef.current = next;
      pendingTargetRef.current = null;
      if (positionChanged) {
        setAudioEndedKey(null);
        setAudioFailedKey(null);
        setAudioHoldPageKey(null);
        pendingAudioPageSeekRef.current = null;
        setPageCharOffset(0);
      }
      setCursor(next);
      setPendingTarget(null);
      if (options?.wrappedToFirstScene || options?.isKindSwitch) {
        void refreshScenesIfStale();
      }
    },
    [refreshScenesIfStale, snapshot],
  );

  const requestTransition = useCallback(
    (
      next: StageCursor,
      options: {
        debounceMs: number;
        source: "auto" | "manual";
        wrappedToFirstScene?: boolean;
        isKindSwitch?: boolean;
      },
    ) => {
      const currentCommitted = cursorRef.current;
      const resolvedNext = resolveCursorPosition(snapshot, next);
      const normalizedNext: StageCursor = {
        kind: next.kind,
        sceneIndex: resolvedNext.safeSceneIndex,
        beatIndex: resolvedNext.safeBeatIndex,
        subPhase: next.subPhase,
      };
      const resolvedCommitted = resolveCursorPosition(snapshot, currentCommitted);
      const isSameScene =
        normalizedNext.kind === currentCommitted.kind
        && normalizedNext.sceneIndex === resolvedCommitted.safeSceneIndex;

      if (isSameScene || !resolvedNext.scene || isSceneAssetsReady(resolvedNext.scene)) {
        commitCursorNow(normalizedNext, options);
        return;
      }

      const token = ++transitionTokenRef.current;
      const pending: PendingStageTransition = {
        cursor: normalizedNext,
        debounceMs: options.debounceMs,
        token,
        source: options.source,
        wrappedToFirstScene: options.wrappedToFirstScene,
        isKindSwitch: options.isKindSwitch,
      };
      pendingTargetRef.current = pending;
      setPendingTarget(pending);
    },
    [commitCursorNow, snapshot],
  );

  // Debounce rapid clicks into uncached scenes, preload all backdrop + cast assets for the
  // settled target scene, and commit the transition atomically in a single frame.
  useEffect(() => {
    if (!pendingTarget) return;
    let cancelled = false;
    const { cursor: targetCursor, debounceMs, token, wrappedToFirstScene, isKindSwitch } = pendingTarget;

    const runPreloadAndCommit = () => {
      if (cancelled || transitionTokenRef.current !== token) return;
      const resolved = resolveCursorPosition(snapshot, targetCursor);
      if (!resolved.scene || isSceneAssetsReady(resolved.scene)) {
        commitCursorNow(targetCursor, { wrappedToFirstScene, isKindSwitch });
        return;
      }
      void preloadSceneAssets(resolved.scene, { timeoutMs: SCENE_PRELOAD_TIMEOUT_MS }).then(() => {
        if (cancelled || transitionTokenRef.current !== token) return;
        commitCursorNow(targetCursor, { wrappedToFirstScene, isKindSwitch });
      });
    };

    if (debounceMs <= 0) {
      runPreloadAndCommit();
      return () => {
        cancelled = true;
      };
    }

    const debounceTimer = window.setTimeout(runPreloadAndCommit, debounceMs);
    return () => {
      cancelled = true;
      window.clearTimeout(debounceTimer);
    };
  }, [commitCursorNow, pendingTarget, snapshot]);

  // Show a subtle 2px shimmer bar only when a pending scene preload takes > 180ms.
  useEffect(() => {
    if (!pendingTarget) {
      setShowLoadingHint(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setShowLoadingHint(true);
    }, LOADING_HINT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [pendingTarget]);

  // After the initial scene settles, speculatively preload neighboring scenes (and the other
  // game kind's opening scene) sequentially one scene at a time, yielding immediately whenever
  // an explicit user transition is in flight.
  useEffect(() => {
    if (
      !snapshot
      || !initialSceneSettled
      || !isHomepagePreloadingEnabled()
      || pendingTarget !== null
      || docHidden
      || transitioning
      || shouldSkipSpeculativePrefetch()
    ) {
      return;
    }

    const otherKind: StageKind = kind === "influence" ? "werewolf" : "influence";
    const otherScenes = scenesForKind(snapshot, otherKind);
    const queue: HomepageCuratedScene[] = [];
    const seenIds = new Set<string>();
    const enqueue = (scene: HomepageCuratedScene | undefined) => {
      if (!scene || scene.id === activeScene?.id || seenIds.has(scene.id)) return;
      if (isSceneAssetsReady(scene)) return;
      seenIds.add(scene.id);
      queue.push(scene);
    };

    if (scenes.length > 1) {
      enqueue(scenes[(safeSceneIndex + 1) % scenes.length]);
    }
    enqueue(otherScenes[0]);
    if (scenes.length > 2) {
      enqueue(scenes[(safeSceneIndex - 1 + scenes.length) % scenes.length]);
    }
    if (userInteracted && scenes.length > 3) {
      enqueue(scenes[(safeSceneIndex + 2) % scenes.length]);
    }

    if (queue.length === 0) return;

    let cancelled = false;
    void (async () => {
      for (const scene of queue) {
        if (cancelled) return;
        await preloadSceneAssets(scene, { timeoutMs: SPECULATIVE_PRELOAD_TIMEOUT_MS });
        if (cancelled) return;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeScene?.id,
    docHidden,
    initialSceneSettled,
    kind,
    pendingTarget,
    safeSceneIndex,
    scenes,
    snapshot,
    transitioning,
    userInteracted,
  ]);

  // Release any protected preloaded audio blob URL and abort in-flight audio prefetches on unmount.
  useEffect(
    () => () => {
      audioPrefetchDesiredRef.current = [];
      audioPrefetchCurrentRef.current?.controller.abort();
      audioPrefetchCurrentRef.current = null;
      setActiveHomepageAudioObjectUrl(null);
    },
    [],
  );

  // Maintain one serialized background audio prefetch worker once unmuted:
  // - Zero audio bytes are prefetched while muted, hidden, exiting, or under Save-Data.
  // - At most one speculative clip downloads at a time; obsolete in-flight downloads abort
  //   immediately when the desired queue changes, while still-needed clips stay warm.
  // - When a pending scene transition is loading images, prioritize the destination's first clip.
  useEffect(() => {
    const eligible =
      audioEnabled
      && Boolean(snapshot)
      && isHomepageAudioPreloadingEnabled()
      && !docHidden
      && !transitioning
      && !shouldSkipSpeculativePrefetch();

    const nextQueue = eligible
      ? upcomingAudioUrls(
          snapshot,
          pendingTarget ? pendingTarget.cursor : cursor,
          AUDIO_PREFETCH_AHEAD_CLIPS,
          {
            includeStart: Boolean(pendingTarget),
            excludeUrl: activeAudioUrl,
          },
        ).filter((url) => getPreloadedAudioObjectUrl(url) === null)
      : [];

    audioPrefetchDesiredRef.current = nextQueue;

    const current = audioPrefetchCurrentRef.current;
    const pendingPriorityUrl = pendingTarget ? nextQueue[0] : undefined;
    // If playback just advanced into the exact clip currently downloading, keep that in-flight
    // fetch alive so <audio> adopts its warm blob on completion instead of restarting from byte 0.
    const keepActiveInFlight = Boolean(
      eligible
      && !pendingTarget
      && current
      && activeAudioUrl
      && audioFailedKey !== activeSubPhaseAudioKey
      && audioHoldPageKey !== activeSubPhaseAudioKey
      && current.url === activeAudioUrl,
    );
    const shouldPreemptCurrent = Boolean(
      current
      && !keepActiveInFlight
      && (!nextQueue.includes(current.url)
        || (pendingPriorityUrl !== undefined && current.url !== pendingPriorityUrl)),
    );
    if (current && shouldPreemptCurrent) {
      current.controller.abort();
      audioPrefetchCurrentRef.current = null;
    }

    if (nextQueue.length === 0 || audioPrefetchWorkerRunningRef.current) {
      return;
    }

    audioPrefetchWorkerRunningRef.current = true;
    void (async () => {
      try {
        while (true) {
          const nextUrl = audioPrefetchDesiredRef.current.find(
            (url) => getPreloadedAudioObjectUrl(url) === null,
          );
          if (!nextUrl) break;
          const controller = new AbortController();
          const item = { url: nextUrl, controller };
          audioPrefetchCurrentRef.current = item;
          const result = await preloadAudioUrl(nextUrl, { signal: controller.signal });
          if (audioPrefetchCurrentRef.current === item) {
            audioPrefetchCurrentRef.current = null;
          }
          // If this clip failed without being aborted, drop it from the current desired queue so
          // the worker moves on to subsequent clips instead of spinning on a broken URL.
          if (result.status !== "ready" && !controller.signal.aborted) {
            audioPrefetchDesiredRef.current = audioPrefetchDesiredRef.current.filter(
              (url) => url !== nextUrl,
            );
          }
        }
      } finally {
        audioPrefetchWorkerRunningRef.current = false;
      }
    })();
  }, [
    activeAudioUrl,
    activeSubPhaseAudioKey,
    audioEnabled,
    audioFailedKey,
    audioHoldPageKey,
    cursor,
    docHidden,
    pendingTarget,
    snapshot,
    transitioning,
  ]);

  const isAudioElementLoadedFor = useCallback(
    (audio: HTMLAudioElement, subPhaseKey: string | null, canonicalUrl: string | null): boolean => {
      if (!subPhaseKey || !canonicalUrl || lastAudioPlayKeyRef.current !== subPhaseKey) {
        return false;
      }
      const loaded = loadedAudioClipRef.current;
      return Boolean(
        loaded
        && loaded.key === subPhaseKey
        && loaded.url === canonicalUrl
        && audio.src === loaded.resolvedSrc,
      );
    },
    [],
  );

  const loadClipOntoAudio = useCallback(
    (audio: HTMLAudioElement, subPhaseKey: string, canonicalUrl: string): boolean => {
      if (isAudioElementLoadedFor(audio, subPhaseKey, canonicalUrl)) {
        return false;
      }
      const preloadedObjectUrl = getPreloadedAudioObjectUrl(canonicalUrl);
      const playbackSrc = preloadedObjectUrl ?? canonicalUrl;
      setActiveHomepageAudioObjectUrl(preloadedObjectUrl);
      audio.src = playbackSrc;
      loadedAudioClipRef.current = {
        key: subPhaseKey,
        url: canonicalUrl,
        resolvedSrc: resolveAudioHref(playbackSrc),
      };
      return true;
    },
    [isAudioElementLoadedFor],
  );

  const advanceStep = useCallback(
    (manual = false) => {
      const base = pendingTargetRef.current?.cursor ?? cursorRef.current;
      const forward = computeForwardCursor(snapshot, base);
      if (!forward) return;
      requestTransition(forward.next, {
        debounceMs: manual ? SCENE_NAV_DEBOUNCE_MS : 0,
        source: manual ? "manual" : "auto",
        wrappedToFirstScene: forward.wrappedToFirstScene,
      });
    },
    [requestTransition, snapshot],
  );

  const stepPrevious = useCallback(() => {
    if (pendingTargetRef.current === null && activePages.length > 1) {
      if (safePageIndex > 0 || !hasMultipleCursorSteps) {
        const nextPage =
          safePageIndex > 0
            ? safePageIndex - 1
            : activePages.length - 1;
        setUserInteracted(true);
        setAudioEndedKey(null);
        setAudioFailedKey(null);
        setPageCharOffset(activePageStarts[nextPage] ?? 0);
        if (audioEnabled && activeSubPhaseAudioKey) {
          const fraction = speechPageStarts(activePages)[nextPage] ?? 0;
          const audio = audioRef.current;
          if (paused) {
            setAudioHoldPageKey(activeSubPhaseAudioKey);
            if (audio) {
              audioPlayTokenRef.current += 1;
              audio.pause();
            }
          } else {
            setAudioHoldPageKey(null);
          }
          if (audio) {
            if (
              isAudioElementLoadedFor(audio, activeSubPhaseAudioKey, activeAudioUrl)
              && Number.isFinite(audio.duration)
              && audio.duration > 0
            ) {
              pendingAudioPageSeekRef.current = null;
              try {
                audio.currentTime = seekTimeForPageFraction(fraction, audio.duration);
              } catch {
                // Synthetic test elements may not support seeking before metadata.
              }
            } else {
              pendingAudioPageSeekRef.current = { key: activeSubPhaseAudioKey, fraction };
            }
          }
        }
        return;
      }
    }
    const base = pendingTargetRef.current?.cursor ?? cursorRef.current;
    const prev = computeBackwardCursor(snapshot, base);
    if (!prev) return;
    setUserInteracted(true);
    setAudioHoldPageKey(null);
    requestTransition(prev, { debounceMs: SCENE_NAV_DEBOUNCE_MS, source: "manual" });
  }, [
    activeAudioUrl,
    activePageStarts,
    activePages,
    activeSubPhaseAudioKey,
    audioEnabled,
    hasMultipleCursorSteps,
    isAudioElementLoadedFor,
    paused,
    requestTransition,
    safePageIndex,
    snapshot,
  ]);

  const stepNext = useCallback(() => {
    if (!activeScene || scenes.length === 0) return;
    if (pendingTargetRef.current === null && activePages.length > 1) {
      if (safePageIndex < activePages.length - 1 || !hasMultipleCursorSteps) {
        const nextPage =
          safePageIndex < activePages.length - 1
            ? safePageIndex + 1
            : 0;
        setUserInteracted(true);
        setAudioEndedKey(null);
        setAudioFailedKey(null);
        setPageCharOffset(activePageStarts[nextPage] ?? 0);
        if (audioEnabled && activeSubPhaseAudioKey) {
          const fraction = speechPageStarts(activePages)[nextPage] ?? 0;
          const audio = audioRef.current;
          if (paused) {
            setAudioHoldPageKey(activeSubPhaseAudioKey);
            if (audio) {
              audioPlayTokenRef.current += 1;
              audio.pause();
            }
          } else {
            setAudioHoldPageKey(null);
          }
          if (audio) {
            if (
              isAudioElementLoadedFor(audio, activeSubPhaseAudioKey, activeAudioUrl)
              && Number.isFinite(audio.duration)
              && audio.duration > 0
            ) {
              pendingAudioPageSeekRef.current = null;
              try {
                audio.currentTime = seekTimeForPageFraction(fraction, audio.duration);
              } catch {
                // Synthetic test elements may not support seeking before metadata.
              }
            } else {
              pendingAudioPageSeekRef.current = { key: activeSubPhaseAudioKey, fraction };
            }
          }
        }
        return;
      }
    }
    setUserInteracted(true);
    setAudioHoldPageKey(null);
    advanceStep(true);
  }, [
    activeAudioUrl,
    activePageStarts,
    activePages,
    activeScene,
    activeSubPhaseAudioKey,
    advanceStep,
    audioEnabled,
    hasMultipleCursorSteps,
    isAudioElementLoadedFor,
    paused,
    safePageIndex,
    scenes.length,
  ]);

  const autoPlayEligible =
    Boolean(activeScene)
    && hasMultipleSteps
    && !paused
    && !docHidden
    && !reducedMotion
    && !transitioning;
  const autoAdvanceAllowed = autoPlayEligible && pendingTarget === null;
  autoAdvanceAllowedRef.current = autoAdvanceAllowed;

  // Cancel any in-flight automatic scene transition if the visitor pauses,
  // hides the tab, enables reduced motion, or starts leaving the page (F-002).
  useEffect(() => {
    if (!autoPlayEligible && pendingTarget?.source === "auto") {
      transitionTokenRef.current += 1;
      pendingTargetRef.current = null;
      setPendingTarget(null);
    }
  }, [autoPlayEligible, pendingTarget]);

  // Re-evaluate playback if an adopted download was superseded by a pending transition or page
  // exit that was later cancelled while staying on the same clip (F-002).
  useEffect(() => {
    if (
      pendingTarget === null
      && !transitioning
      && activeSubPhaseAudioKey !== null
      && supersededAdoptionKeyRef.current === activeSubPhaseAudioKey
    ) {
      supersededAdoptionKeyRef.current = null;
      setAdoptionRetryNonce((n) => n + 1);
    }
  }, [activeSubPhaseAudioKey, pendingTarget, transitioning]);

  // Reset stale audio completion/failure/hold whenever the active beat, sub-phase, or mute setting changes.
  useEffect(() => {
    setAudioEndedKey(null);
    setAudioFailedKey(null);
    setAudioHoldPageKey(null);
    pendingAudioPageSeekRef.current = null;
    supersededAdoptionKeyRef.current = null;
  }, [activeBeatKey, audioEnabled, effectiveSubPhase]);

  const applyPendingAudioPageSeek = useCallback(
    (audio: HTMLAudioElement): boolean => {
      const pending = pendingAudioPageSeekRef.current;
      if (!pending || !activeSubPhaseAudioKey || pending.key !== activeSubPhaseAudioKey) {
        return false;
      }
      if (activeAudioUrl && audio.src && !isAudioElementLoadedFor(audio, activeSubPhaseAudioKey, activeAudioUrl)) {
        return true;
      }
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        pendingAudioPageSeekRef.current = null;
        try {
          audio.currentTime = seekTimeForPageFraction(pending.fraction, audio.duration);
        } catch {
          // Synthetic test elements may not support seeking before metadata.
        }
        return true;
      }
      // Still awaiting usable duration metadata: preserve the selected page instead of snapping back to page 1.
      return true;
    },
    [activeAudioUrl, activeSubPhaseAudioKey, isAudioElementLoadedFor],
  );

  // Reset bubble pagination when moving to a new beat or sub-phase (preserving reading position on mute toggle or resize).
  useEffect(() => {
    setPageCharOffset(0);
  }, [activeBeatKey, effectiveSubPhase]);

  // When actively playing audio and page boundaries shift (resize/font settlement), derive the page from playback progress.
  // Synchronize whenever audio is playing (even if scene auto-advance is paused) unless a manual page hold is active,
  // and verify the shared <audio> element already belongs to the active clip so beat transitions never inherit
  // the outgoing clip's currentTime before the playback effect installs and rewinds the new source (F-007).
  useEffect(() => {
    if (docHidden || !activeAudioPlayable || !activeAudioUrl || !activeSubPhaseAudioKey || activePages.length <= 1) return;
    if (audioHoldPageKey === activeSubPhaseAudioKey) return;
    const audio = audioRef.current;
    if (!audio || audio.ended || audio.currentTime <= 0) return;
    if (!isAudioElementLoadedFor(audio, activeSubPhaseAudioKey, activeAudioUrl)) return;
    if (applyPendingAudioPageSeek(audio)) return;
    const durationSec =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : readingDurationMs(effectiveSubPhase, activeFullText) / 1000;
    if (durationSec <= 0) return;
    const nextPage = speechPageIndex(activePages, audio.currentTime / durationSec);
    const nextOffset = activePageStarts[nextPage] ?? 0;
    setPageCharOffset((prev) => (prev === nextOffset ? prev : nextOffset));
  }, [
    activeAudioPlayable,
    activeAudioUrl,
    activeFullText,
    activePageStarts,
    activePages,
    activeSubPhaseAudioKey,
    applyPendingAudioPageSeek,
    audioHoldPageKey,
    docHidden,
    effectiveSubPhase,
    isAudioElementLoadedFor,
  ]);

  // Step through thinking -> speaking -> next beat -> next scene automatically while active and visible.
  useEffect(() => {
    if (!autoAdvanceAllowed || !activeBeatKey) {
      return;
    }
    if (activeAudioPlayable && activeSubPhaseAudioKey) {
      if (audioEndedKey === activeSubPhaseAudioKey) {
        if (hasMultipleCursorSteps) {
          advanceStep();
        } else if (activePages.length > 1) {
          setPageCharOffset(0);
          const audio = audioRef.current;
          if (audio) {
            try {
              audio.currentTime = 0;
            } catch {
              // Synthetic test elements may not support seeking before metadata.
            }
          }
          setAudioEndedKey(null);
        }
        return;
      }
      // Safety net in real browsers: monitor playback progress continuously (re-arming on each
      // advancing timeupdate) so either a startup buffering hang or a mid-clip stall with
      // paused === false falls back to timed progression instead of freezing the stage indefinitely.
      if (!isHomepagePreloadingEnabled() && !isHomepageAudioPreloadingEnabled()) {
        return;
      }
      const audio = audioRef.current;
      let lastObservedTime =
        audio && isAudioElementLoadedFor(audio, activeSubPhaseAudioKey, activeAudioUrl) && !audio.ended
          ? audio.currentTime
          : 0;
      let stallTimer: number | null = null;
      const scheduleStallCheck = () => {
        if (stallTimer !== null) window.clearTimeout(stallTimer);
        stallTimer = window.setTimeout(() => {
          stallTimer = null;
          const currentAudio = audioRef.current;
          if (!currentAudio) return;
          const loadedForActive = isAudioElementLoadedFor(
            currentAudio,
            activeSubPhaseAudioKey,
            activeAudioUrl,
          );
          if (!loadedForActive || (!currentAudio.ended && currentAudio.currentTime <= lastObservedTime)) {
            setAudioFailedKey(activeSubPhaseAudioKey);
            return;
          }
          if (!currentAudio.ended) {
            lastObservedTime = currentAudio.currentTime;
            scheduleStallCheck();
          }
        }, AUDIO_START_STALL_TIMEOUT_MS);
      };
      const handleTimeUpdate = () => {
        const currentAudio = audioRef.current;
        if (
          !currentAudio
          || currentAudio.ended
          || !isAudioElementLoadedFor(currentAudio, activeSubPhaseAudioKey, activeAudioUrl)
        ) {
          return;
        }
        if (currentAudio.currentTime > lastObservedTime) {
          lastObservedTime = currentAudio.currentTime;
          scheduleStallCheck();
        }
      };
      audio?.addEventListener("timeupdate", handleTimeUpdate);
      scheduleStallCheck();
      return () => {
        audio?.removeEventListener("timeupdate", handleTimeUpdate);
        if (stallTimer !== null) window.clearTimeout(stallTimer);
      };
    }
    const duration = readingDurationMs(effectiveSubPhase, activePageText);
    const timer = window.setTimeout(() => {
      if (safePageIndex < activePages.length - 1) {
        setPageCharOffset(activePageStarts[safePageIndex + 1] ?? 0);
      } else if (hasMultipleCursorSteps) {
        advanceStep();
      } else if (activePages.length > 1) {
        setPageCharOffset(0);
      }
    }, duration);
    return () => window.clearTimeout(timer);
  }, [
    activeAudioPlayable,
    activeAudioUrl,
    activeBeatKey,
    activePageStarts,
    activePageText,
    activePages.length,
    activeSubPhaseAudioKey,
    advanceStep,
    audioEndedKey,
    autoAdvanceAllowed,
    effectiveSubPhase,
    hasMultipleCursorSteps,
    isAudioElementLoadedFor,
    safePageIndex,
  ]);

  const handleAudioPlayRejection = useCallback(
    (token: number, err: unknown, subPhaseAudioKey: string | null) => {
      if (audioPlayTokenRef.current !== token) return;
      const name =
        err && typeof err === "object" && "name" in err
          ? String((err as { name: unknown }).name)
          : "";
      if (name === "AbortError") return;
      if (name === "NotAllowedError") {
        setAudioEnabled(false);
        return;
      }
      if (subPhaseAudioKey) {
        setAudioFailedKey(subPhaseAudioKey);
      } else {
        setAudioEnabled(false);
      }
    },
    [],
  );

  // Play real beat voice clip (both thinking and speaking when published) when audio is enabled.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const keyChanged = lastAudioPlayKeyRef.current !== activeSubPhaseAudioKey;
    lastAudioPlayKeyRef.current = activeSubPhaseAudioKey;

    if (!activeAudioUrl || !activeSubPhaseAudioKey) {
      gestureStartedKeyRef.current = null;
      if (!unlockingSilentAudioRef.current) {
        audioPlayTokenRef.current += 1;
        // Preserve loadedAudioClipRef and active blob protection while the previous src remains
        // attached so delayed media errors on silent subphases still attribute & invalidate the
        // retained clip cleanly and LRU eviction never revokes an attached blob (F-007).
        audio.pause();
        try {
          audio.currentTime = 0;
        } catch {
          // Synthetic test elements may not support seeking before metadata.
        }
      }
      return;
    }

    if (keyChanged && gestureStartedKeyRef.current !== activeSubPhaseAudioKey) {
      try {
        audio.currentTime = 0;
      } catch {
        // Synthetic test elements may not support seeking before metadata.
      }
    }

    if (
      !audioEnabled
      || docHidden
      || audioEndedKey === activeSubPhaseAudioKey
      || audioFailedKey === activeSubPhaseAudioKey
      || audioHoldPageKey === activeSubPhaseAudioKey
    ) {
      gestureStartedKeyRef.current = null;
      if (!unlockingSilentAudioRef.current) {
        audioPlayTokenRef.current += 1;
        audio.pause();
      }
      return;
    }

    // If handleToggleAudio already activated this exact clip synchronously inside the Unmute click
    // gesture, avoid pausing/re-calling play() while still installing the cleanup pause hook.
    if (gestureStartedKeyRef.current === activeSubPhaseAudioKey) {
      gestureStartedKeyRef.current = null;
      return () => {
        audio.pause();
      };
    }

    const token = ++audioPlayTokenRef.current;
    let cancelled = false;
    unlockingSilentAudioRef.current = false;
    audio.muted = false;

    const startPlayback = () => {
      loadClipOntoAudio(audio, activeSubPhaseAudioKey, activeAudioUrl);
      applyPendingAudioPageSeek(audio);
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.then === "function") {
        void playPromise
          .then(() => {
            if (!cancelled && audioPlayTokenRef.current === token) {
              audioUnlockedRef.current = true;
            }
          })
          .catch((err: unknown) => {
            if (cancelled) return;
            handleAudioPlayRejection(token, err, activeSubPhaseAudioKey);
          });
      }
    };

    // If this clip is already being prefetched in-flight (e.g. Beat 1 finished slightly before
    // Beat 2's background fetch completed), await that download and play its warm blob instead
    // of aborting and starting a duplicate network request from byte 0.
    const inFlight =
      !isAudioElementLoadedFor(audio, activeSubPhaseAudioKey, activeAudioUrl)
      && getPreloadedAudioObjectUrl(activeAudioUrl) === null
        ? getInFlightAudioPreload(activeAudioUrl)
        : null;

    let adoptionTimer: number | null = null;
    if (inFlight) {
      let adoptionHandled = false;
      audio.pause();
      const finishAdoption = (timedOut: boolean) => {
        if (adoptionHandled || cancelled || audioPlayTokenRef.current !== token) return;
        if (pendingTargetRef.current !== null || transitioningRef.current) {
          adoptionHandled = true;
          if (adoptionTimer !== null) {
            window.clearTimeout(adoptionTimer);
            adoptionTimer = null;
          }
          supersededAdoptionKeyRef.current = activeSubPhaseAudioKey;
          return;
        }
        adoptionHandled = true;
        if (adoptionTimer !== null) {
          window.clearTimeout(adoptionTimer);
          adoptionTimer = null;
        }
        if (timedOut) {
          if (audioPrefetchCurrentRef.current?.url === activeAudioUrl) {
            audioPrefetchCurrentRef.current.controller.abort();
            audioPrefetchCurrentRef.current = null;
          }
          invalidatePreloadedAudioUrl(activeAudioUrl);
        }
        startPlayback();
      };
      adoptionTimer = window.setTimeout(() => {
        adoptionTimer = null;
        if (cancelled || audioPlayTokenRef.current !== token) return;
        if (pendingTargetRef.current !== null || transitioningRef.current) {
          adoptionHandled = true;
          supersededAdoptionKeyRef.current = activeSubPhaseAudioKey;
          return;
        }
        // Always release a hung adopted download at the deadline regardless of Pause/Play/reduced-motion
        // toggles (F-003): fail over to timed progression when auto-advance is active, or recover via
        // canonical playback without advancing when paused or under reduced-motion.
        if (autoAdvanceAllowedRef.current) {
          adoptionHandled = true;
          if (audioPrefetchCurrentRef.current?.url === activeAudioUrl) {
            audioPrefetchCurrentRef.current.controller.abort();
            audioPrefetchCurrentRef.current = null;
          }
          invalidatePreloadedAudioUrl(activeAudioUrl);
          setAudioFailedKey(activeSubPhaseAudioKey);
          return;
        }
        finishAdoption(true);
      }, AUDIO_START_STALL_TIMEOUT_MS);
      void inFlight.then(() => {
        finishAdoption(false);
      });
    } else {
      startPlayback();
    }

    return () => {
      cancelled = true;
      if (adoptionTimer !== null) {
        window.clearTimeout(adoptionTimer);
        adoptionTimer = null;
      }
      audio.pause();
    };
  }, [
    activeAudioUrl,
    activeSubPhaseAudioKey,
    adoptionRetryNonce,
    applyPendingAudioPageSeek,
    audioEnabled,
    audioEndedKey,
    audioFailedKey,
    audioHoldPageKey,
    docHidden,
    handleAudioPlayRejection,
    isAudioElementLoadedFor,
    loadClipOntoAudio,
  ]);

  const handleToggleAudio = () => {
    setAudioEndedKey(null);
    setAudioFailedKey(null);
    setAudioHoldPageKey(null);
    const nextEnabled = !audioEnabled;
    if (nextEnabled) {
      setUserInteracted(true);
    }
    setAudioEnabled(nextEnabled);

    const audio = audioRef.current;
    if (!audio) return;

    if (!nextEnabled) {
      audioPlayTokenRef.current += 1;
      gestureStartedKeyRef.current = null;
      unlockingSilentAudioRef.current = false;
      // Preserve loadedAudioClipRef and active blob protection while paused on the same clip
      // so unmuting resumes at the existing currentTime without reassigning src or rewinding (F-001).
      audio.pause();
      return;
    }

    if (docHidden) return;

    // Activate/unlock <audio> synchronously inside the user-gesture click handler so Safari/iOS/Chrome
    // allow immediate playback and subsequent sub-phase/scene audio clips without NotAllowedError.
    if (activeAudioUrl && activeSubPhaseAudioKey) {
      const token = ++audioPlayTokenRef.current;
      unlockingSilentAudioRef.current = false;
      audio.muted = false;
      lastAudioPlayKeyRef.current = activeSubPhaseAudioKey;
      const changedSrc = loadClipOntoAudio(audio, activeSubPhaseAudioKey, activeAudioUrl);
      if (changedSrc) {
        try {
          audio.currentTime = 0;
        } catch {
          // Synthetic test elements may not support seeking before metadata.
        }
      }
      gestureStartedKeyRef.current = activeSubPhaseAudioKey;
      const playPromise = audio.play();
      if (playPromise && typeof playPromise.then === "function") {
        void playPromise
          .then(() => {
            if (audioPlayTokenRef.current === token) {
              audioUnlockedRef.current = true;
            }
          })
          .catch((err: unknown) => {
            gestureStartedKeyRef.current = null;
            handleAudioPlayRejection(token, err, activeSubPhaseAudioKey);
          });
      }
    } else if (!audioUnlockedRef.current && isHomepagePreloadingEnabled()) {
      const token = ++audioPlayTokenRef.current;
      unlockingSilentAudioRef.current = true;
      loadedAudioClipRef.current = null;
      setActiveHomepageAudioObjectUrl(null);
      audio.muted = true;
      audio.src = SILENT_AUDIO_UNLOCK_URI;
      const unlockPromise = audio.play();
      if (unlockPromise && typeof unlockPromise.then === "function") {
        void unlockPromise
          .then(() => {
            if (audioPlayTokenRef.current !== token) return;
            audio.pause();
            audio.muted = false;
            unlockingSilentAudioRef.current = false;
            audioUnlockedRef.current = true;
          })
          .catch(() => {
            if (audioPlayTokenRef.current !== token) return;
            audio.muted = false;
            unlockingSilentAudioRef.current = false;
          });
      } else {
        audio.muted = false;
        unlockingSilentAudioRef.current = false;
      }
    }
  };

  const handleSwitchKind = (nextKind: StageKind) => {
    const activeKind = pendingTargetRef.current?.cursor.kind ?? cursorRef.current.kind;
    if (nextKind === activeKind) return;
    setUserInteracted(true);
    setPaused(false);
    requestTransition(
      { kind: nextKind, sceneIndex: 0, beatIndex: 0, subPhase: "thinking" },
      {
        debounceMs: pendingTargetRef.current ? SCENE_NAV_DEBOUNCE_MS : 0,
        source: "manual",
        isKindSwitch: true,
      },
    );
  };

  const prefetchKindOnIntent = (targetKind: StageKind) => {
    if (!initialSceneSettled || shouldSkipSpeculativePrefetch()) return;
    const firstScene = scenesForKind(snapshot, targetKind)[0];
    if (firstScene && !isSceneAssetsReady(firstScene)) {
      void preloadSceneAssets(firstScene);
    }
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

  const activeActorDims =
    (activeActorKey ? imageDimsByActor[activeActorKey] : undefined)
    ?? getPreloadedActorDimensions(activeActor);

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
      const imgTopCentered = (boxH - renderedH) / 2;

      const head = isDisplayingCutout
        ? (activeActor.headRectangle ?? DEFAULT_CUTOUT_HEAD)
        : DEFAULT_AVATAR_HEAD;

      const actorCenterX = castRect.left + (spotX / 100) * castRect.width;
      const localHeadOffsetX = imgLeft + (head.x + head.width / 2) * renderedW - boxW / 2;
      // Match object-position: center center + transform-origin: center center (vertically centered in castLayer)
      const localHeadY = imgTopCentered + (head.y + head.height / 2) * renderedH;
      const originY = castRect.top + castRect.height * ACTIVE_ACTOR_ORIGIN_Y_RATIO;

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

      // Compute beside-vs-below clearance from the invariant stage height minus desktop beside cast
      // insets (64px top / 80px bottom) so toggling data-bubble-below cannot alter cast height and oscillate (F-001, F-033).
      const stageRect = stageRef.current?.getBoundingClientRect() ?? null;
      const stableDesktopCastH =
        stageRect && stageRect.height > 0
          ? Math.max(0, stageRect.height - DESKTOP_CAST_TOP_INSET - DESKTOP_CAST_BOTTOM_INSET)
          : castRect.height;
      const stableDesktopBoxH = stableDesktopCastH * 0.94 * ACTOR_IMG_HEIGHT_RATIO;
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

      // Record both centered and top-pinned cast coordinates so belowLayout keeps full-body
      // actors centered whenever possible and falls back to top-pinned scaling only when needed.
      const belowCastTopOffset = castRect.top - anchorRect.top;
      const belowChinFromCastTop = (head.y + head.height) * renderedH;
      const belowChinFromCastTopCentered = imgTopCentered + belowChinFromCastTop;
      const belowActorCenterOffset = actorCenterX - anchorRect.left;

      const next: MeasuredHeadAnchor = {
        actorKey: `${activeScene.id}:${activeActor.playerId}`,
        headX: headScreenX - anchorRect.left,
        headY: headScreenY - anchorRect.top,
        headRadius,
        besideHeadX,
        besideHeadRadius,
        belowCastTopOffset,
        belowChinFromCastTop,
        belowChinFromCastTopCentered,
        belowBoxHeight: boxH,
        belowRenderedHeight: renderedH,
        belowActorCenterOffset,
        belowLocalHeadOffsetX: localHeadOffsetX,
        anchorWidth: anchorRect.width,
        anchorHeight: anchorRect.height,
      };
      setMeasuredHead((prev) =>
        prev
        && prev.actorKey === next.actorKey
        && Math.abs(prev.headX - next.headX) < 0.5
        && Math.abs(prev.headY - next.headY) < 0.5
        && Math.abs(prev.headRadius - next.headRadius) < 0.5
        && Math.abs(prev.besideHeadX - next.besideHeadX) < 0.5
        && Math.abs(prev.besideHeadRadius - next.besideHeadRadius) < 0.5
        && Math.abs(prev.belowCastTopOffset - next.belowCastTopOffset) < 0.5
        && Math.abs(prev.belowChinFromCastTop - next.belowChinFromCastTop) < 0.5
        && Math.abs(prev.belowChinFromCastTopCentered - next.belowChinFromCastTopCentered) < 0.5
        && Math.abs(prev.belowBoxHeight - next.belowBoxHeight) < 0.5
        && Math.abs(prev.belowRenderedHeight - next.belowRenderedHeight) < 0.5
        && Math.abs(prev.belowActorCenterOffset - next.belowActorCenterOffset) < 0.5
        && Math.abs(prev.belowLocalHeadOffsetX - next.belowLocalHeadOffsetX) < 0.5
        && Math.abs(prev.anchorWidth - next.anchorWidth) < 0.5
        && Math.abs(prev.anchorHeight - next.anchorHeight) < 0.5
          ? prev
          : next,
      );
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (stageRef.current) observer.observe(stageRef.current);
    if (castLayerRef.current) observer.observe(castLayerRef.current);
    if (bubbleAnchorRef.current) observer.observe(bubbleAnchorRef.current);
    if (activeActorElRef.current) observer.observe(activeActorElRef.current);
    return () => observer.disconnect();
  }, [activeActor, activeActorDims, activeScene, compactViewport, spotX]);

  // Anchor the desktop beside-head bubble near the speaker's head while shifting taller
  // unclipped bubbles gently upward so they stay clear of the footer controls.
  const desktopBubbleBox = useMemo(() => {
    if (!desktopBubbleGeometry || !measuredHead) return null;
    const { side, left, width } = desktopBubbleGeometry;
    const bubbleHeight = Math.max(
      bubbleBudget.isCramped ? CRAMPED_BELOW_BUBBLE_MIN_HEIGHT : 96,
      effectiveBubbleHeight,
    );
    const verticalEdge = bubbleBudget.isCramped ? 4 : 8;
    const maxTop = Math.max(verticalEdge, measuredHead.anchorHeight - bubbleHeight - verticalEdge);
    const top = clamp(measuredHead.headY - 56, verticalEdge, maxTop);
    // HouseSpeechFrame uses a 2px border + 16px diamond caret (center at top + 2 + tailTop + 8 = top + tailTop + 10).
    const maxTailTop = Math.max(20, Math.min(bubbleHeight - 36, 280));
    const tailTop = clamp(measuredHead.headY - top - 10, 20, maxTailTop);
    const thoughtCircles =
      effectiveSubPhase === "thinking"
        ? thoughtTail(
            {
              x: measuredHead.headX + (side === "right" ? 1 : -1) * (measuredHead.headRadius * 0.96),
              y: measuredHead.headY,
            },
            {
              x: side === "right" ? left : left + width,
              y: clamp(measuredHead.headY, top + 28, top + Math.max(28, bubbleHeight - 28)),
            },
            0.7,
          )
        : [];
    return { side, left, top, width, tailTop, thoughtCircles };
  }, [bubbleBudget.isCramped, desktopBubbleGeometry, effectiveBubbleHeight, effectiveSubPhase, measuredHead]);

  const bubbleSide: "left" | "right" | "below" = compactViewport
    ? "below"
    : measuredHead
      ? (desktopBubbleBox?.side ?? "below")
      : spotX <= 54
        ? "right"
        : "left";

  // Convert the anchor-relative head X into the centered below-bubble's local coordinate system
  // (max-width: 720px, centered via margin: 0 auto) so both upward thought dots and the speech
  // frame caret (2px border + 16px rotated square -> center at left + 10) align directly below the chin (F-005).
  const belowSlotWidth = measuredHead
    ? Math.min(DESKTOP_BELOW_BUBBLE_MAX_WIDTH, measuredHead.anchorWidth)
    : null;
  const belowSlotOffsetX =
    measuredHead && belowSlotWidth !== null
      ? Math.max(0, (measuredHead.anchorWidth - belowSlotWidth) / 2)
      : 0;
  const belowTailCenterX =
    belowLayout.belowHeadX !== null && belowSlotWidth !== null
      ? clamp(
          Math.round(belowLayout.belowHeadX - belowSlotOffsetX),
          28,
          Math.max(28, Math.round(belowSlotWidth) - 28),
        )
      : null;

  const belowCaretLeft =
    belowTailCenterX !== null
      ? `${Math.max(18, belowTailCenterX - 10)}px`
      : `clamp(24px, calc(${spotX}% - 10px), calc(100% - 40px))`;

  const speechTail =
    bubbleSide === "below"
      ? {
          side: "top" as const,
          style: { left: belowCaretLeft },
        }
      : bubbleSide === "right"
        ? { side: "left" as const, style: { top: desktopBubbleBox?.tailTop ?? 36 } }
        : { side: "right" as const, style: { top: desktopBubbleBox?.tailTop ?? 36 } };

  const sceneHasAudio = Boolean(
    activeScene?.beats.some(
      (beat) => Boolean(beat.audioUrl) || Boolean(beat.thinking && beat.thinkingAudioUrl),
    ),
  );
  const backdropUrl =
    activeScene?.backdropUrl
    ?? (kind === "werewolf"
      ? "/visual/werewolf/rooms-v1/village-hall.webp"
      : "/home/influence-home-background.png");

  // Track the last backdrop settled on the persistent <img>. Initialized to the first SSR backdrop so
  // initial paint is never hidden; only hides the stale room if a timeout commits an unresolved backdrop.
  const [settledBackdropUrl, setSettledBackdropUrl] = useState<string>(backdropUrl);
  const backdropPendingSwap =
    isHomepagePreloadingEnabled()
    && settledBackdropUrl !== backdropUrl
    && !isImageUrlReady(backdropUrl);

  // Track in-scene speaker switches synchronously during render so below-head bubbles stay hidden
  // until the incoming centered speaker's 240ms zoom-in settles — even across rapid
  // thinking -> speaking navigation within that 240ms window (F-001). Initial paint, scene
  // changes, settled same-speaker transitions, top-pinned fallbacks, and reduced-motion stay immediate.
  const currentSceneId = activeScene?.id ?? null;
  const currentSpeakerId = activeBeat?.speakerId ?? null;
  const [speakerZoom, setSpeakerZoom] = useState<{
    sceneId: string | null;
    speakerId: string | null;
    awaitingZoom: boolean;
  }>({
    sceneId: currentSceneId,
    speakerId: currentSpeakerId,
    awaitingZoom: false,
  });
  if (
    speakerZoom.sceneId !== currentSceneId
    || speakerZoom.speakerId !== currentSpeakerId
  ) {
    const switchedInScene = Boolean(
      !reducedMotion
      && currentSceneId
      && speakerZoom.sceneId === currentSceneId
      && speakerZoom.speakerId
      && currentSpeakerId
      && speakerZoom.speakerId !== currentSpeakerId,
    );
    setSpeakerZoom({
      sceneId: currentSceneId,
      speakerId: currentSpeakerId,
      awaitingZoom: switchedInScene,
    });
  }

  // Depend only on the derived dismissal boolean so ResizeObserver measurements during an active
  // zoom hold do not cancel and restart the 240ms timer (F-005).
  const shouldDismissSpeakerZoom =
    reducedMotion
    || (activeMeasuredHead !== null && (bubbleSide !== "below" || belowLayout.pinTop));

  useEffect(() => {
    if (!speakerZoom.awaitingZoom) return;
    if (shouldDismissSpeakerZoom) {
      setSpeakerZoom((current) =>
        current.awaitingZoom ? { ...current, awaitingZoom: false } : current,
      );
      return;
    }
    const targetSceneId = speakerZoom.sceneId;
    const targetSpeakerId = speakerZoom.speakerId;
    const timer = window.setTimeout(() => {
      setSpeakerZoom((current) =>
        current.awaitingZoom
        && current.sceneId === targetSceneId
        && current.speakerId === targetSpeakerId
          ? { ...current, awaitingZoom: false }
          : current,
      );
    }, 240);
    return () => window.clearTimeout(timer);
  }, [
    shouldDismissSpeakerZoom,
    speakerZoom.awaitingZoom,
    speakerZoom.sceneId,
    speakerZoom.speakerId,
  ]);

  const awaitBelowSpeakerZoom =
    !reducedMotion
    && bubbleSide === "below"
    && !belowLayout.pinTop
    && speakerZoom.awaitingZoom;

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
          ["--spot-x" as string]:
            bubbleSide === "below" && belowTailCenterX !== null
              ? `${belowTailCenterX}px`
              : `${spotX}%`,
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
          data-await-zoom={awaitBelowSpeakerZoom ? "true" : undefined}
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
                  <span className={styles.thoughtBubbleTitle}>
                    <span className={styles.thoughtEllipsis} aria-hidden="true">••• </span>
                    <span>{activeBeat.speakerName} thinks</span>
                  </span>
                  {activePages.length > 1 && (
                    <span className={styles.bubblePageIndicator} data-bubble-page-indicator>
                      {safePageIndex + 1}/{activePages.length}
                    </span>
                  )}
                </div>
                <p
                  className={styles.thoughtBubbleText}
                  data-dense={
                    activeFullText.length > DENSE_EXCERPT_CHARS ? "true" : undefined
                  }
                >
                  {activePageText}
                </p>
              </aside>
            </div>
          ) : (
            <HouseSpeechFrame
              tail={speechTail}
              style={{
                position: "relative",
                width: "100%",
                padding: bubbleBudget.isCramped
                  ? "8px 14px"
                  : compactViewport
                    ? "12px 16px"
                    : "14px 18px",
                zIndex: 10,
              }}
            >
              <div className={styles.speechBubbleHeader}>
                <span data-speaker-name>{activeBeat.speakerName}</span>
                {activePages.length > 1 && (
                  <span className={styles.bubblePageIndicator} data-bubble-page-indicator>
                    {safePageIndex + 1}/{activePages.length}
                  </span>
                )}
              </div>
              <blockquote className={styles.speechBubbleQuote}>
                <p
                  data-dense={
                    activeFullText.length > DENSE_EXCERPT_CHARS ? "true" : undefined
                  }
                >
                  {activePageText}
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
      ref={stageRef}
      className={styles.broadcastStage}
      data-game={kind}
      data-subphase={activeScene && activeBeat ? effectiveSubPhase : undefined}
      data-bubble-below={bubbleSide === "below" ? "true" : undefined}
      data-cramped-below={bubbleBudget.isCrampedBelow ? "true" : undefined}
      data-cramped-bubble={bubbleBudget.isCramped ? "true" : undefined}
      data-navigable={hasMultipleSteps && activeScene ? "true" : undefined}
      data-transitioning={transitioning || undefined}
      data-scene-loading={showLoadingHint ? "true" : undefined}
      aria-labelledby="house-home-title"
      aria-roledescription={scenes.length > 0 ? "carousel" : undefined}
      aria-keyshortcuts={hasMultipleSteps ? "ArrowLeft ArrowRight" : undefined}
      onPointerDown={handleStagePointerDown}
      onPointerUp={handleStagePointerUp}
      onPointerCancel={handleStagePointerCancel}
      onClick={handleStageClick}
      onKeyDown={handleStageKeyDown}
    >
      {/* Layer 0: Single steady room plate (swaps preloaded src in place without unmount or cross-dissolve flash) */}
      <div
        className={styles.stageBackdropLayer}
        style={{ ["--spot-x" as string]: `${spotX}%` }}
        aria-hidden="true"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={(img) => {
            if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
              recordLoadedImageUrl(backdropUrl, img.naturalWidth, img.naturalHeight);
              setSettledBackdropUrl((current) => (current === backdropUrl ? current : backdropUrl));
              if (activeScene) markInitialAssetSettled(`${activeScene.id}:backdrop`);
            }
          }}
          src={backdropUrl}
          alt=""
          loading="eager"
          decoding="async"
          fetchPriority="high"
          data-pending-load={backdropPendingSwap ? "true" : undefined}
          className={styles.stageBackdropImg}
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            if (naturalWidth > 0 && naturalHeight > 0) {
              recordLoadedImageUrl(backdropUrl, naturalWidth, naturalHeight);
            }
            setSettledBackdropUrl(backdropUrl);
            if (activeScene) markInitialAssetSettled(`${activeScene.id}:backdrop`);
          }}
          onError={() => {
            recordErroredImageUrl(backdropUrl);
            setSettledBackdropUrl(backdropUrl);
            if (activeScene) markInitialAssetSettled(`${activeScene.id}:backdrop`);
          }}
        />
      </div>
      {showLoadingHint && <div className={styles.stageLoadingBar} aria-hidden="true" />}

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

      {/* Layer 2: 2.5D Sliding & Scaling Full-Body Cast */}
      {activeScene && activeScene.actors.length > 0 && (
        <div
          ref={castLayerRef}
          className={styles.stageCastLayer}
          data-cast-layer
          style={
            bubbleSide === "below"
              ? {
                  ["--below-actor-scale" as string]: String(Number(belowLayout.actorScale.toFixed(4))),
                  ["--below-actor-translate-y" as string]: `${Number(belowLayout.actorTranslateY.toFixed(2))}px`,
                }
              : undefined
          }
        >
          {activeScene.actors.map((actor, idx) => {
            const isActive = activeBeat ? actor.playerId === activeBeat.speakerId : idx === 0;
            return (
              <StageActorFigure
                key={`${activeScene.id}:${actor.playerId}`}
                actor={actor}
                active={isActive}
                pinTop={isActive && bubbleSide === "below" && belowLayout.pinTop}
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
                onAssetSettled={markInitialAssetSettled}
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
              aria-pressed={displayedKind === "influence"}
              className={styles.kindTab}
              data-active={displayedKind === "influence"}
              onPointerEnter={() => prefetchKindOnIntent("influence")}
              onFocus={() => prefetchKindOnIntent("influence")}
              onClick={() => handleSwitchKind("influence")}
            >
              Influence
            </button>
            <button
              type="button"
              aria-pressed={displayedKind === "werewolf"}
              className={styles.kindTab}
              data-active={displayedKind === "werewolf"}
              onPointerEnter={() => prefetchKindOnIntent("werewolf")}
              onFocus={() => prefetchKindOnIntent("werewolf")}
              onClick={() => handleSwitchKind("werewolf")}
            >
              Werewolf
            </button>
          </div>
        </div>

        <div
          ref={bubbleAnchorRef}
          className={styles.stageBubbleAnchor}
          data-bubble-anchor
          style={
            bubbleSide === "below"
              ? { ["--below-head-clearance" as string]: `${bubbleBudget.belowHeadClearance}px` }
              : undefined
          }
        >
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
                  className={styles.stageGhostIconBtn}
                  aria-pressed={paused}
                  aria-label={paused ? "Play scenes" : "Pause scenes"}
                  title={paused ? "Play" : "Pause"}
                  onClick={() => {
                    const nextPaused = !paused;
                    setPaused(nextPaused);
                    if (!nextPaused && audioHoldPageKey !== null) {
                      setAudioHoldPageKey(null);
                      setAudioEndedKey(null);
                      const audio = audioRef.current;
                      if (audio && activePages.length > 1 && activeSubPhaseAudioKey) {
                        const fraction = speechPageStarts(activePages)[safePageIndex] ?? 0;
                        if (
                          isAudioElementLoadedFor(audio, activeSubPhaseAudioKey, activeAudioUrl)
                          && Number.isFinite(audio.duration)
                          && audio.duration > 0
                        ) {
                          pendingAudioPageSeekRef.current = null;
                          try {
                            audio.currentTime = seekTimeForPageFraction(fraction, audio.duration);
                          } catch {
                            // Synthetic test elements may not support seeking before metadata.
                          }
                        } else {
                          pendingAudioPageSeekRef.current = { key: activeSubPhaseAudioKey, fraction };
                        }
                      }
                    }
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
                  onClick={handleToggleAudio}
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
        preload={audioEnabled ? "auto" : "none"}
        onLoadedMetadata={(event) => {
          if (unlockingSilentAudioRef.current) return;
          applyPendingAudioPageSeek(event.currentTarget);
        }}
        onTimeUpdate={(event) => {
          if (unlockingSilentAudioRef.current) return;
          if (docHidden || !activeAudioPlayable || !activeAudioUrl || !activeSubPhaseAudioKey || activePages.length <= 1) return;
          if (audioHoldPageKey === activeSubPhaseAudioKey) return;
          const audio = event.currentTarget;
          if (audio.ended || !isAudioElementLoadedFor(audio, activeSubPhaseAudioKey, activeAudioUrl)) return;
          if (applyPendingAudioPageSeek(audio)) return;
          const durationSec =
            Number.isFinite(audio.duration) && audio.duration > 0
              ? audio.duration
              : readingDurationMs(effectiveSubPhase, activeFullText) / 1000;
          if (durationSec <= 0) return;
          const nextPage = speechPageIndex(activePages, audio.currentTime / durationSec);
          const nextOffset = activePageStarts[nextPage] ?? 0;
          setPageCharOffset((prev) => (prev === nextOffset ? prev : nextOffset));
        }}
        onEnded={() => {
          if (unlockingSilentAudioRef.current) return;
          if (!audioEnabled || !activeSubPhaseAudioKey) return;
          if (audioHoldPageKey === activeSubPhaseAudioKey) return;
          if (autoAdvanceAllowed && !hasMultipleCursorSteps && activePages.length > 1) {
            setAudioEndedKey(null);
            setPageCharOffset(0);
            const audio = audioRef.current;
            if (audio && activeAudioUrl) {
              const token = ++audioPlayTokenRef.current;
              try {
                audio.currentTime = 0;
              } catch {
                // Synthetic test elements may not support seeking before metadata.
              }
              const playPromise = audio.play();
              if (playPromise && typeof playPromise.then === "function") {
                void playPromise.catch((err: unknown) => {
                  handleAudioPlayRejection(token, err, activeSubPhaseAudioKey);
                });
              }
            }
            return;
          }
          setAudioEndedKey(activeSubPhaseAudioKey);
          if (autoAdvanceAllowed && hasMultipleCursorSteps) {
            advanceStep();
          }
        }}
        onError={(event) => {
          if (unlockingSilentAudioRef.current) return;
          const audio = event.currentTarget;
          const loaded = loadedAudioClipRef.current;
          const matchesLoaded = Boolean(loaded && audio.src === loaded.resolvedSrc);
          const belongsToActiveBeat = isAudioElementLoadedFor(
            audio,
            activeSubPhaseAudioKey,
            activeAudioUrl,
          );
          if (matchesLoaded && loaded) {
            invalidatePreloadedAudioUrl(loaded.url);
            loadedAudioClipRef.current = null;
            setActiveHomepageAudioObjectUrl(null);
          } else if (belongsToActiveBeat && activeAudioUrl) {
            invalidatePreloadedAudioUrl(activeAudioUrl);
            loadedAudioClipRef.current = null;
            setActiveHomepageAudioObjectUrl(null);
          }
          if (!belongsToActiveBeat) {
            return;
          }
          setAudioEndedKey(null);
          if (activeSubPhaseAudioKey) {
            setAudioFailedKey(activeSubPhaseAudioKey);
          } else {
            setAudioEnabled(false);
          }
        }}
      />
    </section>
  );
}
