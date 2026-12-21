"use client";
import { useEffect, useMemo, useRef, useState, type Ref } from "react";
import { Player, type PlayerRef } from "@remotion/player";
import { useMergeRefs } from "@floating-ui/react";
import { apiFetch } from "../../../lib/api";
import type { PuzzlerSource } from "../../../lib/puzzler-api";
import { cueIndexAt, type ReplayManifest } from "../../../lib/replay-export/manifest";
import { ReplayFrame } from "../../../remotion/house-replay/frame";
import { usePlayerFullscreen } from "../../watch/use-player-fullscreen";
import { useWatchKeyboard } from "../../watch/use-watch-keyboard";
import { useWatchMusic } from "../../watch/use-watch-music";
import { useWatchPreferences } from "../../watch/use-watch-preferences";
import type { WatchTimeline } from "../../watch/use-watch-timeline";
import { speechMusicVolume, type MusicSection } from "../../watch/watch-music";
import { WatchTransport } from "../../watch/watch-transport";
import {
  buildPuzzlerReplayManifest,
  isPuzzlerPublicAudience,
  type PuzzlerAudioManifest,
  type PuzzlerBoardMode,
} from "./puzzler-cues";
import { puzzlerMusic } from "./puzzler-music";
import {
  hasPuzzlerBoardContent,
  isPuzzlerNarrowViewport,
  paginatePuzzlerRules,
  PuzzlerLiveUiProvider,
  resolvePuzzlerBoardVisible,
} from "./puzzler-stage";

export type ViewedMoment = { momentId: string; sourceDigest: string };

const FPS = 30;

function needsAuthenticatedFetch(url: string): boolean {
  if (!url || url.startsWith("blob:") || url.startsWith("data:") || url.startsWith("assets/")) {
    return false;
  }
  try {
    const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : "http://localhost");
    return parsed.pathname.startsWith("/api/puzzler/");
  } catch {
    return url.startsWith("/api/puzzler/");
  }
}

export function useAuthenticatedPuzzlerAssets(source: PuzzlerSource): PuzzlerSource {
  const [resolvedUrls, setResolvedUrls] = useState<Record<string, string>>({});

  const authAssets = useMemo(
    () => (source.assets ?? []).filter((asset) => needsAuthenticatedFetch(asset.url)),
    [source.assets],
  );
  const authKey = useMemo(
    () => authAssets.map((asset) => `${asset.id}:${asset.sha256}:${asset.url}`).join("|"),
    [authAssets],
  );

  useEffect(() => {
    if (!authAssets.length) return;
    const controller = new AbortController();
    const createdUrls: string[] = [];
    let active = true;

    void (async () => {
      const next: Record<string, string> = {};
      for (const asset of authAssets) {
        if (!active) return;
        try {
          const bytes = await apiFetch<Uint8Array>(
            asset.url,
            { signal: controller.signal },
            async (response) => new Uint8Array(await response.arrayBuffer()),
          );
          if (!active) return;
          const objectUrl = URL.createObjectURL(
            new Blob([new Uint8Array(bytes).buffer], { type: asset.mimeType }),
          );
          createdUrls.push(objectUrl);
          next[asset.id] = objectUrl;
        } catch {
          // Allow RoomBackdrop resilient fallback if an optional asset cannot be fetched.
        }
      }
      if (active) setResolvedUrls(next);
    })();

    return () => {
      active = false;
      controller.abort();
      for (const url of createdUrls) URL.revokeObjectURL(url);
    };
  }, [authKey, authAssets]);

  return useMemo(() => {
    if (!source.assets?.length) return source;
    return {
      ...source,
      assets: source.assets.map((asset) => ({
        ...asset,
        url: needsAuthenticatedFetch(asset.url)
          ? (resolvedUrls[asset.id] ?? "")
          : asset.url,
      })),
    };
  }, [source, resolvedUrls]);
}

interface PublishedAudioClipResponse {
  momentId: string;
  versionId: string;
  durationMs: number;
  url: string;
}

interface PublishedAudioTrackResponse {
  id: string;
  clips: PublishedAudioClipResponse[];
}

export function useAuthenticatedPuzzlerAudio(
  gameId: string,
  audience: "public" | "omniscient",
  thinking: boolean,
  explicitManifest: PuzzlerAudioManifest | null | undefined,
): PuzzlerAudioManifest | null {
  const [loaded, setLoaded] = useState<{ key: string; manifest: PuzzlerAudioManifest | null }>({
    key: "",
    manifest: null,
  });
  const fetchKey = `${gameId}:${audience}:${thinking ? "on" : "off"}`;
  const skipFetch = explicitManifest !== undefined || !gameId;

  useEffect(() => {
    if (skipFetch) return;
    const controller = new AbortController();
    const createdUrls: string[] = [];
    let active = true;

    void (async () => {
      try {
        const params = new URLSearchParams({
          audience,
          thinking: thinking ? "on" : "off",
        });
        const publication = await apiFetch<PublishedAudioTrackResponse | null>(
          `/api/admin/production/games/${encodeURIComponent(gameId)}/audio/manifest?${params.toString()}`,
          { signal: controller.signal },
        );
        if (!active) return;
        if (!publication?.clips?.length) {
          setLoaded({ key: fetchKey, manifest: null });
          return;
        }
        const clips: Record<string, { assetId: string; durationMs: number }> = {};
        const concurrency = 6;
        for (let i = 0; i < publication.clips.length; i += concurrency) {
          const batch = publication.clips.slice(i, i + concurrency);
          await Promise.all(
            batch.map(async (clip) => {
              if (!active || !clip.url) return;
              try {
                const bytes = await apiFetch<Uint8Array>(
                  clip.url,
                  { signal: controller.signal },
                  async (response) => new Uint8Array(await response.arrayBuffer()),
                );
                if (!active) return;
                const objectUrl = URL.createObjectURL(
                  new Blob([new Uint8Array(bytes).buffer], { type: "audio/mpeg" }),
                );
                createdUrls.push(objectUrl);
                clips[clip.momentId] = {
                  assetId: objectUrl,
                  durationMs: clip.durationMs,
                };
              } catch {
                // Skip unavailable clip cleanly; remaining clips and text fallback still play.
              }
            }),
          );
        }
        if (active) {
          setLoaded({
            key: fetchKey,
            manifest: Object.keys(clips).length > 0 ? { clips } : null,
          });
        }
      } catch {
        if (active) setLoaded({ key: fetchKey, manifest: null });
      }
    })();

    return () => {
      active = false;
      controller.abort();
      for (const url of createdUrls) URL.revokeObjectURL(url);
    };
  }, [gameId, audience, thinking, skipFetch, fetchKey]);

  if (explicitManifest !== undefined) return explicitManifest;
  if (!gameId) return null;
  return loaded.key === fetchKey ? loaded.manifest : null;
}

export interface PuzzlerAdvanceAction {
  /** Frame to seek to immediately. */
  seekFrame: number;
  /**
   * When paused, play smoothly from `seekFrame` and auto-pause at `pauseAtFrame`
   * so exit/entrance animations run cleanly (matching PresentationDirector.transitionWhilePaused).
   */
  pauseAtFrame?: number;
}

function firstCueReadableStopMs(
  manifest: ReplayManifest,
  cueIndex: number,
): number {
  const item = manifest.timeline[cueIndex];
  if (!item) return 0;
  const cue = manifest.cues[cueIndex];
  const durationMs = Math.max(1, item.endMs - item.startMs);
  if (cue?.picture.kind === "puzzler" && cue.picture.moment.scene.kind === "rules") {
    return item.startMs;
  }
  if (item.thought) {
    return item.startMs + item.thought.insertAt + item.thought.readAtMs + 40;
  }
  if (item.speech) {
    return item.startMs + item.speech.readAtMs + 40;
  }
  return cueIndex === 0 ? item.startMs : item.startMs + Math.min(500, durationMs * 0.2);
}

/**
 * Plan a tap-to-advance action matching Influence/Werewolf's PresentationDirector.manualAdvance():
 * - While playing, jumps to the current thought/speech exit boundary (`hideAtMs`) so the
 *   exit animation plays out naturally into the next beat instead of hard-cutting past it.
 * - While paused, runs a bounded play-until-boundary transition so exit/entrance fades play cleanly.
 * - Returns `null` when already mid-exit or mid-entrance while playing so rapid taps never clip animations.
 */
export function planPuzzlerManualAdvance(
  manifest: ReplayManifest,
  currentFrame: number,
  playing: boolean,
): PuzzlerAdvanceAction | null {
  if (!manifest.timeline.length) return null;
  const frameCount = Math.max(1, manifest.range.untilFrame - manifest.range.fromFrame);
  const toFrame = (ms: number) =>
    Math.max(0, Math.min(frameCount - 1, Math.round((ms * manifest.fps) / 1000)));
  const stageViewport = { width: manifest.width, height: Math.max(200, manifest.height - 34) };
  const currentMs = (currentFrame * 1000) / manifest.fps;
  const cueIdx = cueIndexAt(manifest.timeline, currentMs);
  const item = manifest.timeline[cueIdx];
  const cue = manifest.cues[cueIdx];
  if (!item) return null;

  const localMs = Math.max(0, currentMs - item.startMs);
  const durationMs = Math.max(1, item.endMs - item.startMs);
  const epsMs = Math.max(30, 1000 / manifest.fps);

  const advanceToNextCue = (): PuzzlerAdvanceAction | null => {
    const nextItem = manifest.timeline[cueIdx + 1];
    if (!nextItem) {
      return currentFrame < frameCount - 1 ? { seekFrame: frameCount - 1 } : null;
    }
    if (playing) {
      return { seekFrame: toFrame(nextItem.startMs) };
    }
    const nextReadableMs = firstCueReadableStopMs(manifest, cueIdx + 1);
    const nextStartFrame = toFrame(nextItem.startMs);
    const nextReadableFrame = toFrame(nextReadableMs);
    if (nextReadableFrame > nextStartFrame + 1 && (nextItem.thought || nextItem.speech)) {
      return { seekFrame: nextStartFrame, pauseAtFrame: nextReadableFrame };
    }
    return { seekFrame: nextReadableFrame };
  };

  // 1. Multi-page Rules scene: step page by page, then advance to next cue.
  if (cue?.picture.kind === "puzzler" && cue.picture.moment.scene.kind === "rules") {
    const { pages } = paginatePuzzlerRules(
      cue.picture.moment.scene.rules.length > 0 ? cue.picture.moment.scene.rules : [cue.picture.moment.scene.title],
      stageViewport,
      Boolean(cue.picture.moment.scene.context),
    );
    const pageCount = Math.max(1, pages.length);
    for (let page = 1; page < pageCount; page++) {
      const pageFrame = toFrame(item.startMs + (page / pageCount) * durationMs + 50);
      if (pageFrame > currentFrame + 1) {
        return { seekFrame: pageFrame };
      }
    }
    return advanceToNextCue();
  }

  // 2. Thinking beat inside the current cue: let entrance/exit zoom play naturally.
  if (item.thought) {
    const tStart = item.thought.insertAt;
    const tRead = tStart + item.thought.readAtMs;
    const tHide = tStart + item.thought.hideAtMs;
    const tEnd = tStart + item.thought.duration;
    if (localMs < tRead - epsMs) {
      if (playing) {
        return localMs < tStart - epsMs ? { seekFrame: toFrame(item.startMs + tStart) } : null;
      }
      return {
        seekFrame: toFrame(item.startMs + Math.max(localMs, tStart)),
        pauseAtFrame: toFrame(item.startMs + tRead + 40),
      };
    }
    if (localMs < tEnd - epsMs) {
      if (playing) {
        // Jump to thought exit start so thought fades out and camera smoothly zooms back out.
        return localMs < tHide - epsMs ? { seekFrame: toFrame(item.startMs + tHide) } : null;
      }
      const afterThoughtMs = item.speech
        ? item.startMs + item.speech.readAtMs + 40
        : item.startMs + tEnd + 40;
      return {
        seekFrame: toFrame(item.startMs + Math.max(localMs, tHide)),
        pauseAtFrame: toFrame(afterThoughtMs),
      };
    }
  }

  // 3. Speech beat inside the current cue: jump to hideAtMs so the bubble fades out cleanly.
  if (item.speech) {
    const sShow = item.speech.showAtMs;
    const sRead = item.speech.readAtMs;
    const sHide = item.speech.hideAtMs;
    const sHidden = item.speech.hiddenAtMs;
    if (localMs < sRead - epsMs) {
      if (playing) {
        return localMs < sShow - epsMs ? { seekFrame: toFrame(item.startMs + sShow) } : null;
      }
      return {
        seekFrame: toFrame(item.startMs + Math.max(localMs, sShow)),
        pauseAtFrame: toFrame(item.startMs + sRead + 40),
      };
    }
    if (localMs < sHidden - epsMs) {
      if (playing) {
        // Jump to speech exit start so the speech bubble smoothly fades out into the next beat.
        return localMs < sHide - epsMs ? { seekFrame: toFrame(item.startMs + sHide) } : null;
      }
      return {
        seekFrame: toFrame(item.startMs + Math.max(localMs, sHide)),
        pauseAtFrame: toFrame(item.startMs + sHidden + 20),
      };
    }
    if (playing) return null;
    return advanceToNextCue();
  }

  // 4. Play / results cue without thought or speech.
  return advanceToNextCue();
}

/**
 * Build ordered sub-beat frame stops across a Puzzler ReplayManifest for backward stepping
 * and deterministic beat lookup.
 */
export function puzzlerAdvanceStops(manifest: ReplayManifest, playing: boolean): number[] {
  const frameCount = Math.max(1, manifest.range.untilFrame - manifest.range.fromFrame);
  const toFrame = (ms: number) =>
    Math.max(0, Math.min(frameCount - 1, Math.round((ms * manifest.fps) / 1000)));
  const stops: number[] = [];
  const pushStop = (frame: number) => {
    if (stops.length === 0 || frame > stops[stops.length - 1]!) {
      stops.push(frame);
    }
  };
  const stageViewport = { width: manifest.width, height: Math.max(200, manifest.height - 34) };

  for (let i = 0; i < manifest.timeline.length; i++) {
    const item = manifest.timeline[i]!;
    const cue = manifest.cues[i];
    const durationMs = Math.max(1, item.endMs - item.startMs);

    if (cue?.picture.kind === "puzzler" && cue.picture.moment.scene.kind === "rules") {
      const { pages } = paginatePuzzlerRules(
        cue.picture.moment.scene.rules.length > 0 ? cue.picture.moment.scene.rules : [cue.picture.moment.scene.title],
        stageViewport,
        Boolean(cue.picture.moment.scene.context),
      );
      const pageCount = Math.max(1, pages.length);
      for (let page = 0; page < pageCount; page++) {
        const pageMs = item.startMs + (page / pageCount) * durationMs + (page > 0 ? 50 : 0);
        pushStop(toFrame(pageMs));
      }
      continue;
    }

    if (item.thought) {
      const thoughtMs = playing
        ? item.startMs
        : item.startMs + item.thought.insertAt + item.thought.readAtMs + 40;
      pushStop(toFrame(thoughtMs));
      if (item.speech) {
        const speechMs = playing
          ? item.startMs + item.speech.showAtMs
          : item.startMs + item.speech.readAtMs + 40;
        pushStop(toFrame(speechMs));
      } else {
        const afterThoughtMs = item.startMs + item.thought.insertAt + item.thought.duration + 40;
        if (afterThoughtMs < item.endMs - 40) {
          pushStop(toFrame(afterThoughtMs));
        }
      }
      continue;
    }

    if (item.speech) {
      const speechMs = playing
        ? item.startMs
        : item.startMs + item.speech.readAtMs + 40;
      pushStop(toFrame(speechMs));
      continue;
    }

    // Play / results scene without thinking: when paused, land past the 450ms dissolve so the scene is crisp.
    const sceneMs = playing || i === 0
      ? item.startMs
      : item.startMs + Math.min(500, durationMs * 0.2);
    pushStop(toFrame(sceneMs));
  }

  return stops;
}

export function nextPuzzlerAdvanceFrame(
  manifest: ReplayManifest,
  currentFrame: number,
  playing: boolean,
): number {
  const action = planPuzzlerManualAdvance(manifest, currentFrame, playing);
  if (!action) return currentFrame;
  return action.pauseAtFrame ?? action.seekFrame;
}

export function prevPuzzlerBackFrame(
  manifest: ReplayManifest,
  currentFrame: number,
  playing: boolean,
): number {
  const stops = puzzlerAdvanceStops(manifest, playing);
  const hysteresis = playing ? Math.round(manifest.fps * 0.35) : 1;
  for (let i = stops.length - 1; i >= 0; i--) {
    if (stops[i]! < currentFrame - hysteresis) {
      return stops[i]!;
    }
  }
  return 0;
}

/**
 * Resolve the interactive `useWatchMusic` section for the active visible Puzzler cue.
 * Interactive preview compiles the Remotion manifest with `music: false` (stripping
 * `cue.music` so Remotion never renders frame-locked `<Audio>` music tracks), so we
 * derive the section directly from the visible Puzzler moment via `puzzlerMusic`.
 */
export function resolvePuzzlerLiveMusicSection(
  manifest: ReplayManifest,
  cursor: number,
  controls: boolean,
): MusicSection | null {
  if (!controls) return null;
  const activeCue = manifest.cues[cursor] ?? manifest.cues[0];
  if (!activeCue) return null;
  if (activeCue.music) return activeCue.music;
  if (activeCue.picture.kind === "puzzler") {
    return puzzlerMusic(manifest.game.id, activeCue.picture.moment);
  }
  return null;
}

function ControlledHousePuzzler({
  manifest,
  sourceDigest,
  playerRef,
  controls,
  initialFrame,
  onMoment,
  thinking,
  music,
  boardMode,
  live,
}: {
  manifest: ReplayManifest;
  sourceDigest: string;
  playerRef?: Ref<PlayerRef>;
  controls: boolean;
  initialFrame: number;
  onMoment?: (moment: ViewedMoment | null) => void;
  thinking?: { enabled: boolean; onChange: (enabled: boolean) => void };
  music: {
    muted: boolean;
    volume: number;
    onMute: () => void;
    onVolume: (volume: number) => void;
  };
  boardMode: PuzzlerBoardMode;
  live: boolean;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const fullscreen = usePlayerFullscreen(frameRef);
  const player = useRef<PlayerRef | null>(null);
  const mergedRef = useMergeRefs([player, playerRef]);

  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [cursor, setCursor] = useState(0);
  const [ended, setEnded] = useState(false);
  const [boardToggle, setBoardToggle] = useState<{ momentId: string; open: boolean } | null>(null);
  const [pausedTransition, setPausedTransition] = useState(false);
  const [musicNavRevision, setMusicNavRevision] = useState(0);
  const [speechAudible, setSpeechAudible] = useState(false);
  const transitionStopRef = useRef<number | null>(null);
  const waitingAtLiveTailRef = useRef(false);
  const prevFrameCountRef = useRef(Math.max(1, manifest.range.untilFrame - manifest.range.fromFrame));

  const frameCount = Math.max(1, manifest.range.untilFrame - manifest.range.fromFrame);
  const cueStarts = useMemo(
    () => manifest.timeline.map((item) => item.startFrame),
    [manifest.timeline],
  );

  const clock = useMemo<WatchTimeline>(
    () => ({
      fps: manifest.fps,
      frameCount,
      getFrame: () => player.current?.getCurrentFrame() ?? 0,
      subscribe: (sample) => {
        const host = player.current;
        if (!host) return () => undefined;
        host.addEventListener("frameupdate", sample);
        return () => host.removeEventListener("frameupdate", sample);
      },
      target: (value) => {
        const timeMs = (value * 1000) / manifest.fps;
        const index = cueIndexAt(manifest.timeline, timeMs);
        const item = manifest.timeline[index];
        return item
          ? { key: item.key, index, elapsedMs: Math.max(0, timeMs - item.startMs) }
          : null;
      },
    }),
    [frameCount, manifest.fps, manifest.timeline],
  );

  useEffect(() => {
    const host = player.current;
    if (!host) return;
    const update = () => {
      const isMuted = host.isMuted();
      setMuted(isMuted);
      const currentFrame = host.getCurrentFrame();
      const stopTarget = transitionStopRef.current;
      if (stopTarget !== null && currentFrame >= stopTarget) {
        transitionStopRef.current = null;
        setPausedTransition(false);
        host.pause();
        if (currentFrame > stopTarget) {
          host.seekTo(stopTarget);
        }
      }
      const idx = Math.max(
        0,
        cueStarts.findLastIndex((start) => start <= currentFrame),
      );
      setCursor(idx);
      const timeMs = (currentFrame * 1000) / manifest.fps;
      const item = manifest.timeline[idx];
      const rec = item?.recording;
      const thinkRec = item?.thinkingRecording;
      const speakingNow = !isMuted && Boolean(
        (rec && timeMs >= rec.startMs && timeMs < rec.startMs + rec.durationMs) ||
        (thinkRec && timeMs >= thinkRec.startMs && timeMs < thinkRec.startMs + thinkRec.durationMs),
      );
      setSpeechAudible(speakingNow);
    };
    const started = () => {
      setPlaying(true);
      setEnded(false);
      waitingAtLiveTailRef.current = false;
    };
    const stopped = () => {
      setPlaying(false);
      if (transitionStopRef.current !== null) {
        transitionStopRef.current = null;
        setPausedTransition(false);
      }
      // Explicit user pause clears live auto-resume unless we paused due to hitting the live tail.
      if ((host.getCurrentFrame() ?? 0) < frameCount - 2) {
        waitingAtLiveTailRef.current = false;
      }
    };
    const finished = () => {
      transitionStopRef.current = null;
      setPausedTransition(false);
      setPlaying(false);
      setEnded(true);
      if (live) waitingAtLiveTailRef.current = true;
      update();
    };
    host.addEventListener("frameupdate", update);
    host.addEventListener("play", started);
    host.addEventListener("pause", stopped);
    host.addEventListener("ended", finished);
    host.addEventListener("mutechange", update);
    update();
    return () => {
      host.removeEventListener("frameupdate", update);
      host.removeEventListener("play", started);
      host.removeEventListener("pause", stopped);
      host.removeEventListener("ended", finished);
      host.removeEventListener("mutechange", update);
    };
  }, [cueStarts, frameCount, live, manifest.fps, manifest.timeline]);

  // When new accepted moments arrive during live play, automatically continue advancing
  // if the viewer reached the live tail (or is actively playing) without resetting to frame 0.
  useEffect(() => {
    const previousFrames = prevFrameCountRef.current;
    prevFrameCountRef.current = frameCount;
    if (frameCount <= previousFrames) return;
    const host = player.current;
    if (!host) return;
    if (waitingAtLiveTailRef.current) {
      waitingAtLiveTailRef.current = false;
      host.play();
    }
  }, [frameCount]);

  const activeCue = manifest.cues[cursor] ?? manifest.cues[0];
  const activeMomentId = activeCue?.momentId ?? null;
  const activePuzzlerMoment =
    activeCue?.picture.kind === "puzzler" ? activeCue.picture.moment : null;

  // Decouple live interactive background music from Remotion's frame clock using the same
  // useWatchMusic engine as Influence & Werewolf so tap-to-advance never jumps the score.
  const activeMusicSection = useMemo(
    () => resolvePuzzlerLiveMusicSection(manifest, cursor, controls),
    [manifest, cursor, controls],
  );
  const ambient = useWatchMusic({
    navigationRevision: musicNavRevision,
    section: activeMusicSection,
    playing: controls && playing && !pausedTransition,
    muted: muted || music.muted,
    volume: speechMusicVolume(music.volume, speechAudible, false),
    preparing: false,
    holding: ended,
    live,
  });

  useEffect(() => {
    if (!onMoment) return;
    if (!activeMomentId) {
      onMoment(null);
      return;
    }
    onMoment({ momentId: activeMomentId, sourceDigest });
    return () => onMoment(null);
  }, [onMoment, activeMomentId, sourceDigest]);

  const isNarrow = isPuzzlerNarrowViewport(manifest.width, manifest.height);
  const hasBoard = activePuzzlerMoment ? hasPuzzlerBoardContent(activePuzzlerMoment) : false;
  const mobileBoardOverride =
    boardToggle && activeMomentId && boardToggle.momentId === activeMomentId
      ? boardToggle.open
      : null;
  const boardVisible = activePuzzlerMoment
    ? resolvePuzzlerBoardVisible({
        kind: activePuzzlerMoment.scene.kind,
        hasBoard,
        isNarrow,
        boardMode,
        mobileBoardOverride,
      })
    : false;

  const clearTransition = () => {
    if (transitionStopRef.current !== null) {
      transitionStopRef.current = null;
      setPausedTransition(false);
    }
  };

  const seek = (value: number) => {
    clearTransition();
    setEnded(false);
    waitingAtLiveTailRef.current = false;
    player.current?.seekTo(Math.max(0, Math.min(frameCount - 1, Math.round(value))));
  };

  const adjacent = (direction: number) => {
    const nextIndex = Math.max(0, Math.min(cueStarts.length - 1, cursor + direction));
    seek(cueStarts[nextIndex] ?? 0);
  };

  const toggle = () => {
    const host = player.current;
    if (!host) return;
    clearTransition();
    if (host.isPlaying()) {
      waitingAtLiveTailRef.current = false;
      ambient.suspend();
      host.pause();
    } else {
      if (ended || host.getCurrentFrame() >= frameCount - 1) {
        ambient.restart();
        host.seekTo(0);
      }
      if (!muted && !music.muted) ambient.unlock(false);
      setEnded(false);
      waitingAtLiveTailRef.current = false;
      host.play();
    }
  };

  const advance = () => {
    const host = player.current;
    if (!host) return;
    // Ignore repeated clicks while a paused exit/entrance transition is playing (matches PresentationDirector).
    if (transitionStopRef.current !== null) return;
    const current = host.getCurrentFrame() ?? 0;
    const isCurrentlyPlaying = host.isPlaying() && !pausedTransition;
    const action = planPuzzlerManualAdvance(manifest, current, isCurrentlyPlaying);
    if (!action) return;
    setEnded(false);
    waitingAtLiveTailRef.current = false;
    if (!isCurrentlyPlaying && action.pauseAtFrame !== undefined && action.pauseAtFrame > action.seekFrame) {
      transitionStopRef.current = action.pauseAtFrame;
      setPausedTransition(true);
      host.seekTo(action.seekFrame);
      host.play();
      return;
    }
    host.seekTo(action.seekFrame);
  };

  const back = () => {
    const host = player.current;
    const current = host?.getCurrentFrame() ?? 0;
    const isCurrentlyPlaying = (host?.isPlaying() ?? playing) && !pausedTransition;
    seek(prevPuzzlerBackFrame(manifest, current, isCurrentlyPlaying));
  };

  const goToBeginning = () => {
    ambient.restart();
    setMusicNavRevision((n) => n + 1);
    seek(0);
  };

  const goLiveOrEnd = () => {
    setMusicNavRevision((n) => n + 1);
    if (live) {
      const latestStart = cueStarts[cueStarts.length - 1] ?? 0;
      if (!muted && !music.muted) ambient.unlock(false);
      seek(latestStart);
      player.current?.play();
    } else {
      seek(frameCount - 1);
    }
  };

  useWatchKeyboard(
    {
      toggle,
      advance,
      back,
      previousChapter: () => adjacent(-1),
      nextChapter: () => adjacent(1),
      speed: setSpeed,
    },
    controls,
  );

  const inputProps = useMemo(() => ({ manifest, preview: true }), [manifest]);

  return (
    <div
      ref={frameRef}
      data-puzzler-player="true"
      data-player-fullscreen={fullscreen.fullscreen || undefined}
      data-player-theater={fullscreen.theater || undefined}
      className="min-w-0 bg-black text-white"
      style={{
        display: "flex",
        flexDirection: "column",
        ...(fullscreen.expanded
          ? {
              position: "fixed",
              inset: 0,
              width: "100vw",
              height: "100dvh",
              maxWidth: "none",
              maxHeight: "none",
              margin: 0,
              padding: 0,
              border: 0,
              zIndex: 1000,
            }
          : {}),
      }}
    >
      {/* Interactive mobile Board tab lives in player chrome, strictly outside the encoded video picture. */}
      {controls && isNarrow && hasBoard && activeMomentId && (
        <div
          data-puzzler-mobile-chrome="true"
          className="flex shrink-0 items-center justify-between border-b border-white/10 bg-black/95 px-3 py-1.5 text-xs"
        >
          <span className="truncate text-white/65">
            {activePuzzlerMoment?.scene.title ?? "Board"}
          </span>
          <button
            type="button"
            data-puzzler-board-tab="true"
            aria-expanded={boardVisible}
            onClick={() =>
              setBoardToggle({ momentId: activeMomentId, open: !boardVisible })
            }
            className="rounded-md border border-white/25 bg-white/10 px-2.5 py-1 font-medium text-white hover:bg-white/20"
          >
            {boardVisible ? "Hide board" : "Board"}
          </button>
        </div>
      )}

      <div
        data-puzzler-picture="true"
        onClick={controls ? advance : undefined}
        style={{
          minHeight: 0,
          overflow: "hidden",
          ...(fullscreen.expanded ? { flex: "1 1 auto" } : {}),
        }}
      >
        <PuzzlerLiveUiProvider mobileBoardOverride={mobileBoardOverride}>
          <Player
            ref={mergedRef}
            component={ReplayFrame}
            inputProps={inputProps}
            compositionWidth={manifest.width}
            compositionHeight={manifest.height}
            fps={manifest.fps}
            durationInFrames={frameCount}
            initialFrame={Math.min(initialFrame, frameCount - 1)}
            controls={false}
            clickToPlay={false}
            moveToBeginningWhenEnded={false}
            playbackRate={speed}
            style={{
              width: "100%",
              ...(fullscreen.expanded
                ? { height: "100%" }
                : { aspectRatio: `${manifest.width}/${manifest.height}` }),
            }}
            acknowledgeRemotionLicense
          />
        </PuzzlerLiveUiProvider>
      </div>

      {controls && (
        <div
          data-replay-controls="true"
          style={{ flexShrink: 0 }}
          className="border-t border-white/10 bg-black/90 px-1 py-2 sm:px-3"
        >
          <WatchTransport
            theater={fullscreen.theater}
            theaterButton={fullscreen.theaterButton}
            toggleTheater={fullscreen.toggleTheater}
            fullscreen={fullscreen.fullscreen}
            fullscreenButton={fullscreen.button}
            toggleFullscreen={fullscreen.toggle}
            fullscreenError={fullscreen.error}
            audio={{
              muted,
              onMute: () => {
                if (muted) {
                  player.current?.unmute();
                  ambient.unlock(music.muted);
                } else {
                  player.current?.mute();
                  ambient.suspend();
                }
              },
            }}
            music={{
              muted: music.muted,
              volume: music.volume,
              status: ambient.status,
              onMute: () => {
                const nextMuted = !music.muted;
                music.onMute();
                ambient.unlock(muted || nextMuted);
              },
              onVolume: music.onVolume,
              retry: () => ambient.unlock(muted || music.muted),
            }}
            onScrubStart={ambient.beginScrub}
            onScrubEnd={ambient.endScrub}
            thinking={thinking}
            isPlaying={playing && !pausedTransition}
            togglePlay={toggle}
            speed={speed}
            onSpeed={setSpeed}
            goToBeginning={goToBeginning}
            goToPrevScene={() => adjacent(-1)}
            onSeek={seek}
            goToNextScene={() => adjacent(1)}
            goToEnd={goLiveOrEnd}
            timeline={clock}
            live={live}
            cursor={cursor}
            count={cueStarts.length}
          />
        </div>
      )}
    </div>
  );
}

export interface PuzzlerPlayerProps {
  source: PuzzlerSource;
  selectedIds?: string[];
  width?: number;
  height?: number;
  playerRef?: Ref<PlayerRef>;
  controls?: boolean;
  onGeometry?: (geometry: { width: number; height: number }) => void;
  onMoment?: (moment: ViewedMoment | null) => void;
  initialFrame?: number;
  /** Responsive / Studio board panel policy ("auto" | "show" | "hide"). */
  boardMode?: PuzzlerBoardMode;
  /** Optional controlled Show thinking state (defaults to saved viewer preference). */
  thinking?: boolean;
  onThinkingChange?: (enabled: boolean) => void;
  /** Optional TTS audio manifest keyed by moment IDs; omit to auto-load the authorized Studio publication. */
  audioManifest?: PuzzlerAudioManifest | null;
  reducedMotion?: boolean;
  /** True while the match is actively running so playback auto-continues as new moments arrive. */
  live?: boolean;
}

export function PuzzlerPlayer({
  source,
  selectedIds,
  width: requestedWidth,
  height: requestedHeight,
  playerRef,
  controls = true,
  onGeometry,
  onMoment,
  initialFrame = 0,
  boardMode = "auto",
  thinking: controlledThinking,
  onThinkingChange,
  audioManifest,
  reducedMotion = false,
  live = false,
}: PuzzlerPlayerProps) {
  const container = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState({ width: 1280, height: 720 });
  const prefs = useWatchPreferences("viewer");

  useEffect(() => {
    const target = container.current;
    if (!target || (requestedWidth && requestedHeight)) return;
    const measure = () => {
      const rectWidth = target.getBoundingClientRect().width;
      if (rectWidth <= 0) return;
      const width = Math.max(240, Math.floor(rectWidth / 2) * 2);
      const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 720;
      const height = Math.max(
        200,
        Math.floor(Math.min(viewportHeight * 0.8, width >= 600 ? (width * 9) / 16 : 700) / 2) * 2,
      );
      setGeometry((previous) =>
        previous.width === width && previous.height === height ? previous : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [requestedWidth, requestedHeight]);

  const width = requestedWidth ?? geometry.width;
  const height = requestedHeight ?? geometry.height;
  useEffect(() => {
    onGeometry?.({ width, height });
  }, [onGeometry, width, height]);

  const resolvedSource = useAuthenticatedPuzzlerAssets(source);
  const publicAudience = isPuzzlerPublicAudience(resolvedSource.audience);
  const thinkingEnabled = publicAudience
    ? false
    : (controlledThinking ?? prefs.thinking);
  const setThinkingEnabled = onThinkingChange ?? prefs.setThinking;
  const resolvedAudioManifest = useAuthenticatedPuzzlerAudio(
    resolvedSource.gameId,
    publicAudience ? "public" : "omniscient",
    thinkingEnabled,
    audioManifest,
  );

  const compiled = useMemo(
    () =>
      buildPuzzlerReplayManifest(resolvedSource, {
        selectedIds,
        thinking: thinkingEnabled,
        boardMode,
        width,
        height,
        fps: FPS,
        reducedMotion,
        // Live browser playback drives background music via useWatchMusic so tap-to-advance
        // never seeks/glitches audio; offline/worker Remotion exports compile music: true separately.
        music: false,
        musicVolume: prefs.musicVolume,
        audioManifest: resolvedAudioManifest,
      }),
    [
      resolvedSource,
      selectedIds,
      thinkingEnabled,
      boardMode,
      width,
      height,
      reducedMotion,
      prefs.musicVolume,
      resolvedAudioManifest,
    ],
  );

  // Exclude sourceDigest from key so live moment appends preserve the active playhead and auto-advance cleanly.
  const playerKey = `${resolvedSource.gameId}:${selectedIds?.join(",") ?? "all"}:${thinkingEnabled ? "think" : "nothink"}:${boardMode}`;

  return (
    <div ref={container} className="w-full">
      {!compiled.cues.length ? (
        <p className="p-6 text-white/60">Choose at least one accepted moment to preview.</p>
      ) : (
        <ControlledHousePuzzler
          key={playerKey}
          manifest={compiled.manifest}
          sourceDigest={resolvedSource.sourceDigest}
          playerRef={playerRef}
          controls={controls}
          initialFrame={initialFrame}
          onMoment={onMoment}
          boardMode={boardMode}
          live={live}
          thinking={
            publicAudience
              ? undefined
              : { enabled: thinkingEnabled, onChange: setThinkingEnabled }
          }
          music={{
            muted: prefs.musicMuted,
            volume: prefs.musicVolume,
            onMute: () => prefs.setMusicMuted(!prefs.musicMuted),
            onVolume: prefs.setMusicVolume,
          }}
        />
      )}
    </div>
  );
}
