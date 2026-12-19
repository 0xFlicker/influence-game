"use client";
import { Player, type PlayerRef, type CallbackListener } from "@remotion/player";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";
import type { ProductionMoment } from "@influence/engine/production-moments";
import type { ProductionFrameRange } from "@influence/engine/production-moments/settings";
import { prewarmBuiltinHouseImages } from "@/lib/builtin-house-images";
import { ReplayFrame } from "@/remotion/house-replay/frame";
import { retainPresentationAnchor, type CompiledPresentation, type PresentationMoment } from "@/lib/replay-export/presentation";
import { clampPresentationRange, cueIndexAt, type ReplayManifest } from "@/lib/replay-export/manifest";
import {
  AutoScrollIcon,
  ClearRangeIcon,
  ExcludeIcon,
  FitIcon,
  FullscreenIcon,
  IncludeIcon,
  KeyboardIcon,
  MarkInIcon,
  MarkOutIcon,
  MuteIcon,
  NextBeatIcon,
  NextSceneIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PauseIcon,
  PlayIcon,
  PrevBeatIcon,
  PrevSceneIcon,
  RecenterIcon,
  SpeedIcon,
  StageFocusIcon,
  StepBack1sIcon,
  StepBackFrameIcon,
  StepForward1sIcon,
  StepForwardFrameIcon,
  VolumeIcon,
} from "@/components/studio/studio-icons";
import { buildTimelineChapterBands } from "./studio-chapters";
import { StudioSelect } from "./studio-select";
import styles from "./workspace.module.css";
import {
  boundedFrame,
  boundedScroll,
  centeredScroll,
  edgeScrollSpeed,
  framePixel,
  maximumZoom,
  pixelFrame,
  playbackScroll,
  visibleScroll,
  wheelPixels,
} from "./timeline-viewport";
import { matchStudioShortcut, studioLayerOpen, studioShortcutProps, type PreviewCommand } from "./studio-shortcuts";
import { STUDIO_ASPECT_RATIOS, studioAspectRatio, type StudioAspectRatio } from "./studio-workspace-layout";

export type ProductionPreviewHandle = {
  pauseAndRetainAnchor: () => void;
  seekFrame: (frame: number) => void;
  seekMoment: (id: string, at?: "start" | "content") => void;
  runShortcut: (command: PreviewCommand) => boolean;
  getCurrentFrame: () => number;
};

export type PresentationAnchor = { momentId: string; offsetMs: number } | { momentId: string; at: "content" } | null;

const PLAYBACK_RATES = [0.5, 1, 2, 4] as const;
const time = (frame: number, fps: number) => {
  const safe = Math.max(0, Math.round(frame));
  return `${Math.floor(safe / fps / 60)}:${String(Math.floor(safe / fps) % 60).padStart(2, "0")}.${String(safe % fps).padStart(2, "0")}`;
};

export interface ProductionPreviewProps {
  base: ReplayManifest;
  source: PresentationMoment[];
  selectedIds: string[];
  view: "source" | "cut";
  compiled: CompiledPresentation;
  onActiveMomentChange: (state: { momentId: string | null; view: "source" | "cut"; revision: string }) => void;
  onViewChange: (view: "source" | "cut") => void;
  emptyLabel: string;
  readAnchor: () => PresentationAnchor;
  onAnchorChange: (anchor: PresentationAnchor) => void;
  playback: { muted: boolean; volume: number };
  onPlaybackChange: (playback: { muted: boolean; volume: number }) => void;
  renderLayout: (monitor: ReactNode, transport: ReactNode) => ReactNode;
  onOpenHints: () => void;
  characterShortcuts: boolean;
  keyboardAvailable: () => boolean;
  /** Optional Phase 1 Unified Studio Deck extensions (all backward-compatible for parity harnesses). */
  moments?: readonly ProductionMoment[];
  includedSet?: ReadonlySet<string>;
  range?: ProductionFrameRange;
  displayRange?: ProductionFrameRange;
  onMarkIn?: (frame: number, momentId: string | null, offsetFrames: number) => void;
  onMarkOut?: (frame: number, momentId: string | null, offsetFrames: number) => void;
  onClearRange?: () => void;
  onToggleBeatInclusion?: (momentId: string) => void;
  onPlayheadCueChange?: (cueIndex: number) => void;
  onPlayingChange?: (playing: boolean) => void;
  prefetchLabel?: string | null;
  onAspectRatioChange?: (ratio: StudioAspectRatio) => void;
  leftCollapsed?: boolean;
  rightCollapsed?: boolean;
  onToggleLeftPanel?: () => void;
  onToggleRightPanel?: () => void;
  onToggleStageFocus?: () => void;
}

/** One Player owns time and all composition audio. Editing preserves a semantic moment anchor. */
export const ProductionPreview = forwardRef<ProductionPreviewHandle, ProductionPreviewProps>(function ProductionPreview(
  {
    base,
    source,
    selectedIds,
    view,
    compiled,
    onViewChange,
    onActiveMomentChange,
    emptyLabel,
    readAnchor,
    onAnchorChange,
    playback,
    onPlaybackChange,
    renderLayout,
    onOpenHints,
    characterShortcuts,
    keyboardAvailable,
    moments,
    includedSet,
    range,
    displayRange,
    onMarkIn,
    onMarkOut,
    onClearRange,
    onToggleBeatInclusion,
    onPlayheadCueChange,
    onPlayingChange,
    prefetchLabel,
    onAspectRatioChange,
    leftCollapsed,
    rightCollapsed,
    onToggleLeftPanel,
    onToggleRightPanel,
    onToggleStageFocus,
  },
  ref,
) {
  const fullDuration = useMemo(
    () => (compiled.cues.length ? Math.max(1, Math.ceil((compiled.audio.durationMs * base.fps) / 1000)) : 0),
    [compiled.cues.length, compiled.audio.durationMs, base.fps],
  );

  const effectiveRange = useMemo(() => {
    if (fullDuration <= 0) return { fromFrame: 0, untilFrame: 0 };
    return view === "cut" ? clampPresentationRange(fullDuration, range) : { fromFrame: 0, untilFrame: fullDuration };
  }, [view, range, fullDuration]);

  const duration = Math.max(0, effectiveRange.untilFrame - effectiveRange.fromFrame);
  const manifest = useMemo<ReplayManifest | null>(
    () => (compiled.cues.length && duration > 0 ? { ...base, ...compiled, range: effectiveRange } : null),
    [base, compiled, duration, effectiveRange],
  );

  // Player includes inputProps in its video config. Recreating it on each
  // frameupdate restarts its clock, so audio runs ahead and repeatedly rewinds.
  const playerInputProps = useMemo(() => (manifest ? { manifest, preview: true } : null), [manifest]);

  const [transport, setTransport] = useState({ key: "", playing: false, buffering: false });
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const { muted, volume } = playback;
  const [requestedZoom, setZoom] = useState(1);
  const [retry, setRetry] = useState(0);
  const [autoScroll, setAutoScroll] = useState(true);
  const [viewportState, setViewportState] = useState({ left: 0, maximum: 0 });
  const [notice, setNotice] = useState<string | null>(null);
  const [monitorSize, setMonitorSize] = useState({ width: 0, height: 0 });

  const player = useRef<PlayerRef>(null);
  const container = useRef<HTMLDivElement>(null);
  const previewHostRef = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const timecodeRef = useRef<HTMLOutputElement>(null);
  const frameInputRef = useRef<HTMLInputElement>(null);
  const drag = useRef<{ pointer: number; playing: boolean; clientX: number; element: HTMLDivElement; tick: number } | null>(null);
  const dragAnimation = useRef<number | null>(null);

  // Stable playerKey: in Source view, toggling tags/exclusions must NOT remount <Player>!
  const sourceIdentity = useMemo(
    () => (view === "source" ? `${source.length}:${source[0]?.id ?? ""}:${source.at(-1)?.id ?? ""}` : JSON.stringify(selectedIds)),
    [view, source, selectedIds],
  );
  const rangeKey = view === "cut" ? `${effectiveRange.fromFrame}-${effectiveRange.untilFrame}` : "full";
  const playerKey = useMemo(
    () =>
      `${base.revision}:${view}:${sourceIdentity}:${rangeKey}:${JSON.stringify(base.profile)}:${base.width}:${base.height}:${base.fps}:${base.reducedMotion}:${retry}`,
    [base.revision, view, sourceIdentity, rangeKey, base.profile, base.width, base.height, base.fps, base.reducedMotion, retry],
  );

  // A replacement Player starts paused, even when a cached bundle lets this host
  // remain mounted. Transport events only describe their exact Player instance.
  const playing = transport.key === playerKey && transport.playing;
  const buffering = transport.key === playerKey && transport.buffering;

  const autoScrollRef = useRef(autoScroll);
  const playingRef = useRef(playing);
  useEffect(() => {
    prewarmBuiltinHouseImages(base.game.kind);
  }, [base.game.kind]);

  useEffect(() => {
    autoScrollRef.current = autoScroll;
  }, [autoScroll]);
  useEffect(() => {
    playingRef.current = playing;
    onPlayingChange?.(playing);
  }, [playing, onPlayingChange]);

  const initialPosition = useMemo(() => {
    const anchor = readAnchor();
    const rawFrame =
      retainPresentationAnchor(
        source,
        compiled,
        anchor && "offsetMs" in anchor
          ? { momentId: anchor.momentId, offsetFrames: Math.round((anchor.offsetMs * base.fps) / 1000) }
          : anchor,
      ) ?? 0;
    const localFrame = duration > 0 ? boundedFrame(rawFrame - effectiveRange.fromFrame, duration) : 0;
    return { key: playerKey, frame: localFrame };
  }, [source, compiled, readAnchor, base.fps, playerKey, effectiveRange.fromFrame, duration]);

  const initialFrame = initialPosition.frame;
  const liveFrameRef = useRef<number>(initialFrame);

  const indexes = useMemo(() => {
    const momentMap = new Map(compiled.moments.map((moment, index) => [moment.id, { ...moment, index }]));
    const firstCues = new Map<string, (typeof compiled.cues)[number]>();
    for (const cue of compiled.cues) {
      if (cue.momentId && !firstCues.has(cue.momentId)) firstCues.set(cue.momentId, cue);
    }
    return { moments: momentMap, firstCues };
  }, [compiled]);

  const initialCue = compiled.timeline.length
    ? compiled.cues[cueIndexAt(compiled.timeline, ((initialFrame + effectiveRange.fromFrame) / base.fps) * 1000)]
    : undefined;
  const initialActiveId = initialCue?.momentId ?? null;

  const [activeState, setActiveState] = useState<{ key: string; momentId: string | null; cueLabel: string }>({
    key: playerKey,
    momentId: initialActiveId,
    cueLabel: initialCue?.label ?? "No playable moment",
  });

  const activeId = activeState.key === playerKey ? activeState.momentId : initialActiveId;
  const activeCueLabel = activeState.key === playerKey ? activeState.cueLabel : (initialCue?.label ?? "No playable moment");
  const activeIdRef = useRef<string | null>(activeId);
  const lastCueIndexRef = useRef<number>(-1);

  useEffect(() => {
    activeIdRef.current = activeId;
    onActiveMomentChange({ momentId: activeId, view, revision: base.revision });
  }, [activeId, view, base.revision, onActiveMomentChange]);

  const zoomLimit = maximumZoom(duration, base.fps);
  const zoom = Math.min(requestedZoom, zoomLimit);

  // Pure DOM-ref paint for the 60fps playhead needle, timecode output, frame input, and ARIA attributes.
  const paintPlayheadDom = useCallback(
    (localFrame: number) => {
      const clamped = duration > 0 ? boundedFrame(localFrame, duration) : 0;
      liveFrameRef.current = clamped;

      const track = timeline.current;
      const needle = playheadRef.current;
      if (track && needle && duration > 0) {
        const px = framePixel(clamped, duration, track.clientWidth);
        needle.style.transform = `translate3d(${px}px, 0, 0)`;
      }
      if (track) {
        track.setAttribute("aria-valuenow", String(clamped));
      }
      if (timecodeRef.current) {
        timecodeRef.current.textContent = `${time(clamped, base.fps)} / ${time(duration, base.fps)}`;
      }
      if (frameInputRef.current && document.activeElement !== frameInputRef.current) {
        frameInputRef.current.value = String(clamped);
      }
      if (previewHostRef.current) {
        previewHostRef.current.setAttribute("data-preview-frame", String(clamped));
      }
      return clamped;
    },
    [duration, base.fps],
  );

  // Event-driven handler (frameupdate / seek): paints DOM at 60fps and only triggers React state when crossing a beat boundary.
  const syncPlayheadDom = useCallback(
    (localFrame: number, allowAutoScroll = false) => {
      const clamped = paintPlayheadDom(localFrame);
      if (compiled.timeline.length > 0) {
        const absFrame = clamped + effectiveRange.fromFrame;
        const cueIdx = cueIndexAt(compiled.timeline, (absFrame / base.fps) * 1000);
        const cue = compiled.cues[cueIdx];
        const nextMomentId = cue?.momentId ?? null;
        if (cueIdx !== lastCueIndexRef.current) {
          lastCueIndexRef.current = cueIdx;
          onPlayheadCueChange?.(cueIdx);
        }
        if (nextMomentId !== activeIdRef.current) {
          activeIdRef.current = nextMomentId;
          previewHostRef.current?.setAttribute("data-preview-moment", nextMomentId ?? "empty");
          setActiveState({
            key: playerKey,
            momentId: nextMomentId,
            cueLabel: cue?.label ?? "No playable moment",
          });
        }
      }

      if (allowAutoScroll && autoScrollRef.current && playingRef.current && !drag.current) {
        const box = viewport.current;
        if (box && duration > 0) {
          box.scrollLeft = playbackScroll(clamped, duration, box.scrollWidth, box.clientWidth, box.scrollLeft);
        }
      }
    },
    [paintPlayheadDom, duration, base.fps, compiled, effectiveRange.fromFrame, playerKey, onPlayheadCueChange],
  );

  // Reset DOM refs cleanly whenever playerKey / initialFrame changes.
  useLayoutEffect(() => {
    lastCueIndexRef.current = -1;
    paintPlayheadDom(initialFrame);
  }, [initialFrame, playerKey, paintPlayheadDom]);

  // Preserve the retained semantic anchor in place when compiled audio/duration hot-swaps
  // without changing playerKey (so activating a replacement audio take never remounts <Player>).
  const prevCompiledForAnchorRef = useRef(compiled);
  useLayoutEffect(() => {
    if (prevCompiledForAnchorRef.current === compiled) return;
    prevCompiledForAnchorRef.current = compiled;
    if (!playingRef.current && duration > 0 && player.current) {
      player.current.seekTo(initialFrame);
      paintPlayheadDom(initialFrame);
    }
  }, [compiled, initialFrame, duration, paintPlayheadDom]);

  useLayoutEffect(() => {
    const stage = container.current;
    if (!stage) return;
    const fit = () => {
      const width = Math.min(stage.clientWidth, (stage.clientHeight * base.width) / base.height);
      setMonitorSize({ width, height: (width * base.height) / base.width });
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [base.width, base.height]);

  const chapterBands = useMemo(() => {
    if (!moments?.length || duration <= 0) return [];
    const raw = buildTimelineChapterBands(moments, indexes.moments);
    return raw
      .map((band) => {
        const start = Math.max(0, band.startFrame - effectiveRange.fromFrame);
        const end = Math.min(duration, band.endFrame - effectiveRange.fromFrame);
        return { ...band, startFrame: start, endFrame: end };
      })
      .filter((band) => band.endFrame > band.startFrame);
  }, [moments, indexes.moments, effectiveRange.fromFrame, duration]);

  const timelineMoments = useMemo(() => {
    if (duration <= 0) return null;
    return compiled.moments.map((moment) => {
      const start = Math.max(0, moment.startFrame - effectiveRange.fromFrame);
      const end = Math.min(duration, moment.endFrame - effectiveRange.fromFrame);
      if (end <= start) return null;
      const cue = indexes.firstCues.get(moment.id);
      const kind = cue?.timing.kind ?? "scene";
      const included = includedSet ? includedSet.has(moment.id) : true;
      return (
        <div
          key={moment.id}
          className={styles.timelineMoment}
          data-kind={kind}
          data-excluded={!included || undefined}
          title={cue?.label}
          style={{ left: `${(start / duration) * 100}%`, width: `${((end - start) / duration) * 100}%` }}
        >
          <span>{cue?.label}</span>
        </div>
      );
    });
  }, [compiled.moments, indexes.firstCues, duration, effectiveRange.fromFrame, includedSet]);

  const inclusionSegments = useMemo(() => {
    if (duration <= 0 || !includedSet) return null;
    return compiled.moments.map((moment) => {
      if (!includedSet.has(moment.id)) return null;
      const start = Math.max(0, moment.startFrame - effectiveRange.fromFrame);
      const end = Math.min(duration, moment.endFrame - effectiveRange.fromFrame);
      if (end <= start) return null;
      return (
        <div
          key={moment.id}
          className={styles.inclusionTick}
          style={{ left: `${(start / duration) * 100}%`, width: `${((end - start) / duration) * 100}%` }}
        />
      );
    });
  }, [compiled.moments, includedSet, duration, effectiveRange.fromFrame]);

  const audioSegments = useMemo(() => {
    if (duration <= 0) return null;
    const voiceBars: ReactNode[] = [];
    const musicBars: ReactNode[] = [];
    for (let i = 0; i < compiled.cues.length; i++) {
      const cue = compiled.cues[i]!;
      const slot = compiled.timeline[i];
      if (!slot) continue;
      const start = Math.max(0, slot.startFrame - effectiveRange.fromFrame);
      const end = Math.min(duration, slot.endFrame - effectiveRange.fromFrame);
      if (end <= start) continue;
      const style = { left: `${(start / duration) * 100}%`, width: `${((end - start) / duration) * 100}%` };
      if (cue.timing.recording) {
        voiceBars.push(<div key={`v:${cue.timing.key}`} className={styles.voiceTrackClip} style={style} />);
      }
      if (cue.music && base.audio.clips.length > 0) {
        musicBars.push(<div key={`m:${cue.timing.key}`} className={styles.musicTrackClip} style={style} />);
      }
    }
    return { voiceBars, musicBars };
  }, [compiled.cues, compiled.timeline, duration, effectiveRange.fromFrame, base.audio.clips.length]);

  const activeRangeOverlay = useMemo(() => {
    const active = displayRange ?? (view === "cut" ? undefined : range);
    if (!active || duration <= 0) return null;
    const from = Math.max(0, Math.min(duration - 1, active.fromFrame - effectiveRange.fromFrame));
    const until = Math.max(from + 1, Math.min(duration, active.untilFrame - effectiveRange.fromFrame));
    if (from === 0 && until === duration) return null;
    return {
      leftPct: (from / duration) * 100,
      rightPct: (until / duration) * 100,
      from,
      until,
    };
  }, [displayRange, range, view, duration, effectiveRange.fromFrame]);

  useEffect(() => {
    const host = player.current;
    if (!host) return;
    const changed: CallbackListener<"frameupdate"> = (event) => {
      syncPlayheadDom(event.detail.frame, true);
    };
    const update = (patch: Partial<Pick<typeof transport, "playing" | "buffering">>) =>
      setTransport((current) => ({
        ...(current.key === playerKey ? current : { key: playerKey, playing: false, buffering: false }),
        ...patch,
      }));
    const started = () => update({ playing: true });
    const stopped = () => update({ playing: false });
    const waiting = () => update({ buffering: true });
    const ready = () => update({ buffering: false });
    const failed: CallbackListener<"error"> = (event) => {
      update({ playing: false, buffering: false });
      setNotice(`Preview failed: ${event.detail.error.message}`);
    };
    host.addEventListener("frameupdate", changed);
    host.addEventListener("play", started);
    host.addEventListener("pause", stopped);
    host.addEventListener("ended", stopped);
    host.addEventListener("waiting", waiting);
    host.addEventListener("resume", ready);
    host.addEventListener("error", failed);
    return () => {
      host.removeEventListener("frameupdate", changed);
      host.removeEventListener("play", started);
      host.removeEventListener("pause", stopped);
      host.removeEventListener("ended", stopped);
      host.removeEventListener("waiting", waiting);
      host.removeEventListener("resume", ready);
      host.removeEventListener("error", failed);
    };
  }, [playerKey, syncPlayheadDom]);

  const currentLocalFrame = useCallback(
    () => player.current?.getCurrentFrame() ?? liveFrameRef.current,
    [],
  );

  function pauseAndRetainAnchor() {
    const local = currentLocalFrame();
    const abs = local + effectiveRange.fromFrame;
    const cue = compiled.timeline.length ? compiled.cues[cueIndexAt(compiled.timeline, (abs / base.fps) * 1000)] : undefined;
    const moment = cue?.momentId ? indexes.moments.get(cue.momentId) : undefined;
    if (moment) onAnchorChange({ momentId: moment.id, offsetMs: ((abs - moment.startFrame) / base.fps) * 1000 });
    player.current?.pause();
    setTransport({ key: playerKey, playing: false, buffering: false });
  }

  const seek = useCallback(
    (nextLocal: number) => {
      if (!manifest || duration <= 0) return;
      const bounded = boundedFrame(nextLocal, duration);
      const abs = bounded + effectiveRange.fromFrame;
      const cue = compiled.cues[cueIndexAt(compiled.timeline, (abs / base.fps) * 1000)];
      const moment = cue?.momentId ? indexes.moments.get(cue.momentId) : undefined;
      if (moment) onAnchorChange({ momentId: moment.id, offsetMs: ((abs - moment.startFrame) / base.fps) * 1000 });
      player.current?.seekTo(bounded);
      syncPlayheadDom(bounded, false);
    },
    [manifest, duration, effectiveRange.fromFrame, compiled, indexes, base.fps, onAnchorChange, syncPlayheadDom],
  );

  const scrollToFrame = useCallback(
    (nextLocal: number, center = false) => {
      const box = viewport.current;
      if (!box || duration <= 0) return;
      box.scrollLeft = (center ? centeredScroll : visibleScroll)(
        nextLocal,
        duration,
        box.scrollWidth,
        box.clientWidth,
        box.scrollLeft,
      );
    },
    [duration],
  );

  useLayoutEffect(() => {
    const box = viewport.current;
    if (!box) return;
    const measured = () => {
      const current = player.current?.getCurrentFrame() ?? liveFrameRef.current;
      scrollToFrame(current, true);
      paintPlayheadDom(current);
      setViewportState({ left: box.scrollLeft, maximum: Math.max(0, box.scrollWidth - box.clientWidth) });
    };
    measured();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measured);
    observer.observe(box);
    return () => observer.disconnect();
  }, [zoom, initialFrame, playerKey, scrollToFrame, paintPlayheadDom]);

  useEffect(() => {
    const box = viewport.current;
    if (!box) return;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || !manifest || drag.current) return;
      event.preventDefault();
      if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        setAutoScroll(false);
        box.scrollLeft = boundedScroll(
          box.scrollLeft + wheelPixels(event.shiftKey ? event.deltaY || event.deltaX : event.deltaX, event.deltaMode, box.clientWidth),
          box.scrollWidth,
          box.clientWidth,
        );
      } else {
        const delta = wheelPixels(event.deltaY, event.deltaMode, box.clientWidth);
        setZoom((current) => Math.max(1, Math.min(zoomLimit, Math.min(current, zoomLimit) * Math.exp(-delta * 0.003))));
      }
    };
    box.addEventListener("wheel", wheel, { passive: false });
    return () => box.removeEventListener("wheel", wheel);
  }, [manifest, zoomLimit]);

  useEffect(
    () => () => {
      if (dragAnimation.current !== null) cancelAnimationFrame(dragAnimation.current);
      const captured = drag.current;
      drag.current = null;
      if (captured?.element.hasPointerCapture(captured.pointer)) captured.element.releasePointerCapture(captured.pointer);
    },
    [playerKey],
  );

  function canControl() {
    return !!manifest && !!player.current && !drag.current;
  }

  function seekMoment(id: string, at: "start" | "content" = "start") {
    if (!canControl()) return;
    const moment = indexes.moments.get(compiled.joinedResults?.[id] ?? id);
    if (!moment) {
      setNotice("This beat is omitted from My Cut. Switch to Source to seek it.");
      return;
    }
    const absTarget = at === "content" ? moment.contentFrame : moment.startFrame;
    const localTarget = boundedFrame(absTarget - effectiveRange.fromFrame, duration);
    player.current?.pause();
    seek(localTarget);
    scrollToFrame(localTarget, true);
    setNotice(null);
  }

  function pointerFrame(clientX: number) {
    const box = viewport.current;
    return box ? pixelFrame(box.scrollLeft + clientX - box.getBoundingClientRect().left, duration, box.scrollWidth) : 0;
  }

  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (!manifest || !event.isPrimary || event.button !== 0) return;
    drag.current = {
      pointer: event.pointerId,
      playing: player.current?.isPlaying() ?? false,
      clientX: event.clientX,
      element: event.currentTarget,
      tick: performance.now(),
    };
    player.current?.pause();
    player.current?.mute();
    event.currentTarget.setPointerCapture(event.pointerId);
    seek(pointerFrame(event.clientX));
    const edgeTick = (now: number) => {
      const captured = drag.current;
      const box = viewport.current;
      if (!captured || !box) return;
      const bounds = box.getBoundingClientRect();
      const speed = edgeScrollSpeed(captured.clientX, bounds.left, bounds.width);
      const previous = box.scrollLeft;
      box.scrollLeft = boundedScroll(previous + (speed * Math.min(50, now - captured.tick)) / 1000, box.scrollWidth, box.clientWidth);
      captured.tick = now;
      if (box.scrollLeft !== previous) seek(pointerFrame(captured.clientX));
      dragAnimation.current = requestAnimationFrame(edgeTick);
    };
    dragAnimation.current = requestAnimationFrame(edgeTick);
  }

  function pointerFinish(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
    if (drag.current?.pointer !== event.pointerId) return;
    const resume = drag.current.playing && !cancelled;
    drag.current = null;
    if (dragAnimation.current !== null) {
      cancelAnimationFrame(dragAnimation.current);
      dragAnimation.current = null;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (!muted) player.current?.unmute();
    if (resume) player.current?.play();
  }

  function togglePlayback() {
    if (canControl()) player.current!.toggle();
  }

  function toggleMute() {
    if (drag.current) return;
    if (muted) player.current?.unmute();
    else player.current?.mute();
    onPlaybackChange({ ...playback, muted: !muted });
  }

  function stepFrame(nextLocal: number) {
    if (!canControl()) return;
    player.current!.pause();
    seek(nextLocal);
    scrollToFrame(nextLocal);
  }

  function stepBy(delta: number) {
    if (canControl()) stepFrame(currentLocalFrame() + delta);
  }

  function stepMoment(direction: -1 | 1) {
    if (!canControl()) return;
    const abs = currentLocalFrame() + effectiveRange.fromFrame;
    const cue = compiled.cues[cueIndexAt(compiled.timeline, (abs / base.fps) * 1000)];
    const at = cue?.momentId ? indexes.moments.get(cue.momentId)?.index ?? -1 : -1;
    const next = compiled.moments[at + direction];
    if (next) seekMoment(next.id);
  }

  function stepChapter(direction: -1 | 1) {
    if (!canControl() || !chapterBands.length) return;
    const local = currentLocalFrame();
    const currentIndex = chapterBands.findIndex((band) => local >= band.startFrame && local < band.endFrame);
    const targetIndex =
      currentIndex < 0
        ? direction > 0
          ? 0
          : chapterBands.length - 1
        : Math.max(0, Math.min(chapterBands.length - 1, currentIndex + direction));
    const target = chapterBands[targetIndex];
    if (target) seekMoment(target.firstMomentId, "start");
  }

  function triggerMark(edge: "in" | "out") {
    if (!manifest) return;
    const local = currentLocalFrame();
    const abs = local + effectiveRange.fromFrame;
    const cue = compiled.cues[cueIndexAt(compiled.timeline, (abs / base.fps) * 1000)];
    const moment = cue?.momentId ? indexes.moments.get(cue.momentId) : undefined;
    const offsetFrames = moment ? Math.max(0, abs - moment.startFrame) : 0;
    if (edge === "in") onMarkIn?.(abs, moment?.id ?? null, offsetFrames);
    else onMarkOut?.(abs, moment?.id ?? null, offsetFrames);
  }

  async function fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await container.current?.closest<HTMLElement>("[data-production-workspace]")?.requestFullscreen();
    } catch (error) {
      setNotice(`Fullscreen unavailable: ${error instanceof Error ? error.message : "Request failed"}`);
    }
  }

  function runShortcut(command: PreviewCommand) {
    if (!keyboardAvailable() || !canControl()) return false;
    switch (command) {
      case "play":
        togglePlayback();
        break;
      case "previousFrame":
        stepBy(-1);
        break;
      case "nextFrame":
        stepBy(1);
        break;
      case "previousSecond":
        stepBy(-base.fps);
        break;
      case "nextSecond":
        stepBy(base.fps);
        break;
      case "start":
        stepFrame(0);
        break;
      case "end":
        stepFrame(duration - 1);
        break;
      case "previousMoment":
        stepMoment(-1);
        break;
      case "nextMoment":
        stepMoment(1);
        break;
      case "previousChapter":
        stepChapter(-1);
        break;
      case "nextChapter":
        stepChapter(1);
        break;
      case "markIn":
        triggerMark("in");
        break;
      case "markOut":
        triggerMark("out");
        break;
      case "mute":
        toggleMute();
        break;
      case "fullscreen":
        void fullscreen();
        break;
    }
    return true;
  }

  useImperativeHandle(ref, () => ({
    pauseAndRetainAnchor,
    seekFrame: seek,
    seekMoment,
    runShortcut,
    getCurrentFrame: currentLocalFrame,
  }));

  const activeIncluded = activeId ? (includedSet ? includedSet.has(activeId) : true) : false;
  const currentRatio = studioAspectRatio(base.width, base.height);
  const stageFocused = Boolean(leftCollapsed && rightCollapsed);

  // IMPORTANT: Preserve exact 3-child structure inside <section aria-label="Playable preview">
  // so packages/web/src/scripts/presentation-parity-frame.tsx hides :first-child & :last-child cleanly!
  const monitor = (
    <section className={styles.monitor} aria-label="Playable preview">
      <div className={styles.sectionHeading}>
        {onToggleLeftPanel && (
          <button
            type="button"
            className={`${styles.iconBtnSmall} ${styles.desktopOnlyControl}`}
            aria-pressed={!leftCollapsed}
            aria-label={leftCollapsed ? "Show beats panel" : "Hide beats panel"}
            title={leftCollapsed ? "Show beats panel" : "Hide beats panel"}
            onClick={onToggleLeftPanel}
          >
            <PanelLeftIcon size={13} />
          </button>
        )}
        <h2>{view === "source" ? "Source monitor" : "My Cut monitor"}</h2>
        {onAspectRatioChange && (
          <div className={styles.aspectSwitcher} role="group" aria-label="Monitor aspect ratio">
            {STUDIO_ASPECT_RATIOS.map((ratio) => (
              <button
                key={ratio}
                type="button"
                aria-pressed={currentRatio === ratio}
                title={`Switch aspect ratio to ${ratio}`}
                onClick={() => onAspectRatioChange(ratio)}
              >
                {ratio}
              </button>
            ))}
          </div>
        )}
        <span className={styles.monitorSpecs}>
          {base.width} × {base.height} · {base.fps} fps
          {view === "cut" && range ? ` · Trim ${time(effectiveRange.fromFrame, base.fps)}–${time(effectiveRange.untilFrame, base.fps)}` : ""}
        </span>
        {onToggleStageFocus && (
          <button
            type="button"
            className={`${styles.iconBtnSmall} ${styles.desktopOnlyControl}`}
            aria-pressed={stageFocused}
            aria-label={stageFocused ? "Restore side panels" : "Stage focus"}
            title={stageFocused ? "Restore side panels" : "Stage focus (maximize monitor width)"}
            onClick={onToggleStageFocus}
          >
            <StageFocusIcon size={13} />
          </button>
        )}
        {onToggleRightPanel && (
          <button
            type="button"
            className={`${styles.iconBtnSmall} ${styles.wideOnlyControl}`}
            aria-pressed={!rightCollapsed}
            aria-label={rightCollapsed ? "Show inspector panel" : "Hide inspector panel"}
            title={rightCollapsed ? "Show inspector panel" : "Hide inspector panel"}
            onClick={onToggleRightPanel}
          >
            <PanelRightIcon size={13} />
          </button>
        )}
        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Fullscreen"
          {...studioShortcutProps("fullscreen", characterShortcuts)}
          onClick={() => void fullscreen()}
        >
          <FullscreenIcon size={14} />
        </button>
      </div>
      <div
        ref={container}
        className={styles.monitorStage}
        role="group"
        tabIndex={0}
        aria-label="Preview keyboard controls"
        onPointerDown={(event) => {
          if (event.target instanceof Element && !event.target.closest("button,input,a")) {
            event.currentTarget.focus({ preventScroll: true });
          }
        }}
      >
        <div
          ref={previewHostRef}
          className={styles.preview}
          style={{ width: monitorSize.width, height: monitorSize.height }}
          data-preview-frame={initialFrame}
          data-preview-moment={activeId ?? "empty"}
        >
          {playerInputProps ? (
            <Player
              key={playerKey}
              ref={player}
              component={ReplayFrame}
              inputProps={playerInputProps}
              durationInFrames={duration}
              compositionWidth={base.width}
              compositionHeight={base.height}
              fps={base.fps}
              playbackRate={playbackRate}
              initialFrame={initialFrame}
              initiallyMuted={muted}
              initialVolume={volume}
              numberOfSharedAudioTags={0}
              controls={false}
              clickToPlay={false}
              spaceKeyToPlayOrPause={false}
              moveToBeginningWhenEnded={false}
              style={{ width: "100%", height: "100%" }}
              errorFallback={({ error }) => (
                <div className={styles.empty} role="alert">
                  <p>Preview failed: {error.message}</p>
                  <button
                    type="button"
                    onClick={() => {
                      pauseAndRetainAnchor();
                      setRetry((value) => value + 1);
                      setNotice(null);
                    }}
                  >
                    Retry intended frame
                  </button>
                </div>
              )}
            />
          ) : (
            <div className={styles.empty}>
              <h3>Empty cut</h3>
              <p>{emptyLabel}</p>
              <button
                type="button"
                onClick={() => {
                  pauseAndRetainAnchor();
                  onViewChange("source");
                }}
              >
                Browse source
              </button>
            </div>
          )}
        </div>
      </div>
      <div className={styles.monitorCaption}>
        <span>{activeCueLabel}</span>
        <span>{prefetchLabel ?? "Pinned published visuals"}</span>
      </div>
    </section>
  );

  const timelinePanel = (
    <section className={styles.timelinePanel} aria-label="Timeline and playback">
      <div className={styles.transport} aria-label="Playback controls">
        {/* Step & Transport Cluster */}
        <div className={styles.transportGroup}>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!manifest || chapterBands.length === 0}
            aria-label="Previous chapter"
            {...studioShortcutProps("previousChapter", characterShortcuts)}
            onClick={() => stepChapter(-1)}
          >
            <PrevSceneIcon size={15} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!manifest}
            aria-label="Previous moment"
            {...studioShortcutProps("previousMoment", characterShortcuts)}
            onClick={() => stepMoment(-1)}
          >
            <PrevBeatIcon size={15} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!manifest}
            aria-label="Back one second"
            {...studioShortcutProps("previousSecond", characterShortcuts)}
            onClick={() => stepBy(-base.fps)}
          >
            <StepBack1sIcon size={15} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!manifest}
            aria-label="Previous frame"
            {...studioShortcutProps("previousFrame", characterShortcuts)}
            onClick={() => stepBy(-1)}
          >
            <StepBackFrameIcon size={15} />
          </button>
          <button
            type="button"
            className={styles.playButton}
            disabled={!manifest}
            aria-label={playing ? "Pause" : "Play"}
            {...studioShortcutProps("play", characterShortcuts)}
            onClick={togglePlayback}
          >
            {playing ? <PauseIcon size={15} /> : <PlayIcon size={15} />}
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!manifest}
            aria-label="Next frame"
            {...studioShortcutProps("nextFrame", characterShortcuts)}
            onClick={() => stepBy(1)}
          >
            <StepForwardFrameIcon size={15} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!manifest}
            aria-label="Forward one second"
            {...studioShortcutProps("nextSecond", characterShortcuts)}
            onClick={() => stepBy(base.fps)}
          >
            <StepForward1sIcon size={15} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!manifest}
            aria-label="Next moment"
            {...studioShortcutProps("nextMoment", characterShortcuts)}
            onClick={() => stepMoment(1)}
          >
            <NextBeatIcon size={15} />
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={!manifest || chapterBands.length === 0}
            aria-label="Next chapter"
            {...studioShortcutProps("nextChapter", characterShortcuts)}
            onClick={() => stepChapter(1)}
          >
            <NextSceneIcon size={15} />
          </button>
        </div>

        {/* Timecode & Exact Frame */}
        <output ref={timecodeRef} aria-label="Playhead" className={styles.timecode}>
          {time(initialFrame, base.fps)} / {time(duration, base.fps)}
        </output>
        <label className={styles.exactFrame}>
          <span>F</span>
          <input
            ref={frameInputRef}
            aria-label="Seek frame"
            type="number"
            min={0}
            max={Math.max(0, duration - 1)}
            defaultValue={initialFrame}
            disabled={!manifest}
            onChange={(event) => stepFrame(Number(event.target.value))}
          />
        </label>

        {/* Range Trim & Beat Cut Controls */}
        {(onMarkIn || onMarkOut || onToggleBeatInclusion) && (
          <div className={styles.transportGroup}>
            {onMarkIn && (
              <button
                type="button"
                className={styles.iconBtn}
                disabled={!manifest}
                aria-label="Mark In point"
                {...studioShortcutProps("markIn", characterShortcuts)}
                onClick={() => triggerMark("in")}
              >
                <MarkInIcon size={15} />
              </button>
            )}
            {onMarkOut && (
              <button
                type="button"
                className={styles.iconBtn}
                disabled={!manifest}
                aria-label="Mark Out point"
                {...studioShortcutProps("markOut", characterShortcuts)}
                onClick={() => triggerMark("out")}
              >
                <MarkOutIcon size={15} />
              </button>
            )}
            {range && onClearRange && (
              <button
                type="button"
                className={styles.iconBtnWarning}
                aria-label="Clear In/Out range"
                title={`Clear trim range (${time(range.fromFrame, base.fps)}–${time(range.untilFrame, base.fps)})`}
                onClick={onClearRange}
              >
                <ClearRangeIcon size={15} />
              </button>
            )}
            {onToggleBeatInclusion && (
              <button
                type="button"
                className={styles.iconBtn}
                data-included={activeIncluded || undefined}
                disabled={!activeId}
                aria-pressed={activeIncluded}
                aria-label={activeIncluded ? "Exclude beat from cut" : "Include beat in cut"}
                {...studioShortcutProps(activeIncluded ? "exclude" : "include", characterShortcuts)}
                onClick={() => {
                  if (activeId) onToggleBeatInclusion(activeId);
                }}
              >
                {activeIncluded ? <IncludeIcon size={15} /> : <ExcludeIcon size={15} />}
              </button>
            )}
          </div>
        )}

        {/* Speed, Audio & View Controls */}
        <div className={styles.transportRight}>
          <div className={styles.speedControl} title="Playback speed">
            <SpeedIcon size={14} className={styles.speedIcon} />
            <StudioSelect
              compact
              hideLabel
              label="Playback speed"
              value={String(playbackRate)}
              onChange={(value) => setPlaybackRate(Number(value))}
              options={PLAYBACK_RATES.map((rate) => ({ value: String(rate), label: `${rate}×` }))}
            />
          </div>

          <button
            type="button"
            className={styles.iconBtn}
            aria-label={muted ? "Unmute" : "Mute"}
            aria-pressed={muted}
            {...studioShortcutProps("mute", characterShortcuts)}
            onClick={toggleMute}
          >
            {muted ? <MuteIcon size={15} /> : <VolumeIcon size={15} />}
          </button>

          <label className={styles.volume}>
            <span className={styles.srOnly}>Volume</span>
            <input
              aria-label="Playback volume"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={(event) => {
                const next = Number(event.target.value);
                onPlaybackChange({ ...playback, volume: next });
                player.current?.setVolume(next);
              }}
            />
          </label>
        </div>
      </div>

      {/* Timeline Toolbar */}
      <div className={styles.timelineHeader}>
        <strong>{activeCueLabel}</strong>
        <div className={styles.timelineTools}>
          {range && (
            <span className={styles.rangeBadge}>
              In/Out {time(range.fromFrame, base.fps)}–{time(range.untilFrame, base.fps)}
            </span>
          )}
          <button
            type="button"
            className={styles.iconBtnSmall}
            aria-pressed={autoScroll}
            aria-label="Auto-scroll timeline"
            title="Auto-scroll timeline with playhead"
            onClick={() => {
              const next = !autoScroll;
              setAutoScroll(next);
              if (next) scrollToFrame(currentLocalFrame(), true);
            }}
          >
            <AutoScrollIcon size={13} />
          </button>
          <button
            type="button"
            className={styles.iconBtnSmall}
            disabled={!manifest}
            aria-label="Recenter timeline"
            title="Recenter timeline on playhead"
            onClick={() => scrollToFrame(currentLocalFrame(), true)}
          >
            <RecenterIcon size={13} />
          </button>
          <button
            type="button"
            className={styles.iconBtnSmall}
            aria-label="Fit timeline"
            title="Fit full timeline to window"
            onClick={() => setZoom(1)}
          >
            <FitIcon size={13} />
          </button>
          <label className={styles.zoomControl}>
            <span>Zoom</span>
            <input
              aria-label="Timeline zoom"
              type="range"
              min={0}
              max={Math.log2(maximumZoom(duration, base.fps))}
              step={0.05}
              value={Math.log2(zoom)}
              onChange={(event) => setZoom(2 ** Number(event.target.value))}
            />
          </label>
        </div>
      </div>

      {/* Multi-Lane Scrubbable Timeline */}
      <div
        ref={viewport}
        className={styles.timelineScroll}
        onScroll={(event) => {
          const box = event.currentTarget;
          setViewportState({ left: box.scrollLeft, maximum: Math.max(0, box.scrollWidth - box.clientWidth) });
        }}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) setAutoScroll(false);
        }}
      >
        <div
          ref={timeline}
          className={styles.timeline}
          style={{ width: `${zoom * 100}%` }}
          role="slider"
          tabIndex={manifest ? 0 : -1}
          aria-label="Timeline playhead"
          aria-valuemin={0}
          aria-valuemax={Math.max(0, duration - 1)}
          aria-valuenow={Math.min(initialFrame, Math.max(0, duration - 1))}
          onPointerDown={pointerDown}
          onPointerMove={(event) => {
            if (drag.current?.pointer === event.pointerId) {
              drag.current.clientX = event.clientX;
              seek(pointerFrame(event.clientX));
            }
          }}
          onPointerUp={(event) => pointerFinish(event, false)}
          onPointerCancel={(event) => pointerFinish(event, true)}
          onLostPointerCapture={(event) => pointerFinish(event, true)}
          onKeyDown={(event) => {
            if (studioLayerOpen(document)) return;
            if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
              const binding = matchStudioShortcut(
                event.nativeEvent,
                false,
                event.key === "ArrowUp" ? "ArrowRight" : event.key === "ArrowDown" ? "ArrowLeft" : event.key,
              );
              if (binding && runShortcut(binding.id as PreviewCommand)) {
                event.preventDefault();
                event.stopPropagation();
              }
            }
          }}
        >
          {/* Lane 1: Macro Chapter Bands */}
          {chapterBands.length > 0 && (
            <div className={styles.timelineChapterLane} aria-hidden="true">
              {chapterBands.map((band) => (
                <div
                  key={`${band.key}:${band.startFrame}`}
                  className={styles.timelineChapterBand}
                  style={{
                    left: `${(band.startFrame / duration) * 100}%`,
                    width: `${((band.endFrame - band.startFrame) / duration) * 100}%`,
                  }}
                >
                  <span>{band.label}</span>
                </div>
              ))}
            </div>
          )}

          {/* Lane 2: Cut Inclusion Strip (visible even while browsing Source) */}
          {inclusionSegments && (
            <div className={styles.timelineInclusionLane} aria-hidden="true">
              {inclusionSegments}
            </div>
          )}

          {/* Lane 3: Beat Track */}
          <div className={styles.timelineBeatLane}>{timelineMoments}</div>

          {/* Lane 4: Audio & Music Track */}
          {audioSegments && (
            <div className={styles.timelineAudioLane} aria-hidden="true">
              {audioSegments.musicBars}
              {audioSegments.voiceBars}
            </div>
          )}

          {/* Visual In/Out Range Brackets */}
          {activeRangeOverlay && (
            <div className={styles.timelineRangeLayer} aria-hidden="true">
              <div className={styles.timelineRangeMask} style={{ left: 0, width: `${activeRangeOverlay.leftPct}%` }} />
              <div
                className={styles.timelineRangeMask}
                style={{ left: `${activeRangeOverlay.rightPct}%`, width: `${100 - activeRangeOverlay.rightPct}%` }}
              />
              <div
                className={styles.timelineRangeBracketIn}
                style={{ left: `${activeRangeOverlay.leftPct}%` }}
              />
              <div
                className={styles.timelineRangeBracketOut}
                style={{ left: `${activeRangeOverlay.rightPct}%` }}
              />
            </div>
          )}

          {/* 60fps GPU-transformed Playhead */}
          {manifest && (
            <div ref={playheadRef} className={styles.playhead}>
              <span />
            </div>
          )}
        </div>
      </div>

      <div className={styles.timelineFooter}>
        <input
          className={styles.timelinePan}
          aria-label="Timeline horizontal position"
          type="range"
          min={0}
          max={viewportState.maximum}
          step={1}
          value={viewportState.left}
          disabled={!manifest || !viewportState.maximum}
          onChange={(event) => {
            setAutoScroll(false);
            if (viewport.current) viewport.current.scrollLeft = Number(event.target.value);
          }}
        />
        <button
          type="button"
          className={styles.iconBtnSmall}
          aria-label="Keyboard hints"
          {...studioShortcutProps("help", characterShortcuts)}
          onClick={onOpenHints}
        >
          <KeyboardIcon size={14} />
        </button>
      </div>
      <div className={styles.statusLine} role="status">
        {buffering ? "Buffering the intended frame…" : notice ?? "Drag to scrub · Wheel to zoom · Shift+wheel to pan · Shift+I/O trim · I include · X exclude"}
      </div>
    </section>
  );

  return (
    <div
      className={styles.previewLayout}
      data-production-preview
      data-preview-view={view}
      data-preview-revision={base.revision}
    >
      {renderLayout(monitor, timelinePanel)}
    </div>
  );
});
