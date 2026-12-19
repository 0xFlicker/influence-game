"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  WATCH_MAX_TAPS_PER_CUE,
  requiredActiveSecondsForView,
  type WatchAudience,
  type WatchGameKind,
  type WatchMomentActivePart,
  type WatchMomentReactionInput,
  type WatchMomentSentiment,
  type WatchPlaybackMode,
  type WatchProgressRecord,
} from "@influence/engine/watch-tracking";
import { captureProductEvent } from "@/lib/product-analytics";
import {
  computeWatchProgressUpdate,
  fetchServerWatchProgress,
  hasAuthenticatedWatchSession,
  readLocalWatchProgress,
  readSessionWatchProgress,
  resolveInitialWatchTarget,
  resolveWatchViewerScope,
  saveServerWatchProgress,
  sendWatchMomentReaction,
  sendWatchView,
  writeLocalWatchProgress,
  writeSessionWatchProgress,
  type InitialWatchResumeDecision,
} from "@/lib/watch-progress";
import type { PresentationDirector, WatchCue } from "./watch-director";
import type { WatchTimeline } from "./use-watch-timeline";

const LOCAL_FLUSH_INTERVAL_MS = 2_000;
const SERVER_FLUSH_INTERVAL_MS = 15_000;
const REACTION_FLUSH_DEBOUNCE_MS = 1_200;
const SERVER_RESUME_TIMEOUT_MS = 450;

const subscribeNoop = () => () => {};
const clientHydrated = () => true;
const serverHydrated = () => false;

export interface InitialWatchProgressResult {
  ready: boolean;
  decision: InitialWatchResumeDecision;
}

/**
 * Resolves initial resume target with strict `session -> local -> server` priority.
 * Hydration-safe via `useSyncExternalStore`; zero network wait for explicit links,
 * same-tab reloads (sessionStorage hit), and signed-out visitors; bounded 450ms
 * DynamoDB lookup for signed-in fresh tabs.
 */
export function useInitialWatchProgress(
  gameId: string | null | undefined,
  enabled: boolean,
  live: boolean,
  explicitLink: boolean,
): InitialWatchProgressResult {
  const hydrated = useSyncExternalStore(subscribeNoop, clientHydrated, serverHydrated);
  const currentKey = `${gameId ?? ""}:${enabled}:${live}:${explicitLink}`;
  const active = hydrated && enabled && Boolean(gameId) && !explicitLink;
  const scope = active ? resolveWatchViewerScope() : "anon";
  const session = active && gameId ? readSessionWatchProgress(gameId, scope) : null;
  const local = active && gameId ? readLocalWatchProgress(gameId, scope) : null;
  const needsServer = Boolean(active && gameId && !session && hasAuthenticatedWatchSession());

  const [serverResult, setServerResult] = useState<{
    key: string;
    server: WatchProgressRecord | null;
  } | null>(null);

  useEffect(() => {
    if (!needsServer || !gameId) return;

    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), SERVER_RESUME_TIMEOUT_MS);
    let cancelled = false;

    void fetchServerWatchProgress(gameId, controller.signal)
      .then((server) => {
        if (!cancelled) {
          setServerResult({ key: currentKey, server });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setServerResult({ key: currentKey, server: null });
        }
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [currentKey, gameId, needsServer]);

  if (!enabled || !gameId || explicitLink) {
    return {
      ready: true,
      decision: resolveInitialWatchTarget({
        explicitLink,
        session: null,
        local: null,
        server: null,
        live,
      }),
    };
  }

  if (!hydrated || (needsServer && serverResult?.key !== currentKey)) {
    return {
      ready: false,
      decision: resolveInitialWatchTarget({
        explicitLink: false,
        session: null,
        local,
        server: null,
        live,
      }),
    };
  }

  return {
    ready: true,
    decision: resolveInitialWatchTarget({
      explicitLink: false,
      session,
      local,
      server: needsServer ? serverResult?.server ?? null : null,
      live,
    }),
  };
}

export interface WatchProgressTrackingOptions<C extends WatchCue> {
  enabled: boolean;
  director: PresentationDirector<C>;
  timeline: WatchTimeline;
  gameId: string | null | undefined;
  gameKind: WatchGameKind;
  live: boolean;
  audience?: WatchAudience | null;
  getCueMetadata: (cue: C | null) => {
    canonicalSequence: number | null;
    cursor: number | null;
    followingLive: boolean;
    /** True only when `waitingAtTail` represents the canonical end of the episode, not a mid-replay buffer tail. */
    atEpisodeEnd?: boolean;
  };
}

/**
 * Tracks active playback progress (sessionStorage + localStorage + DynamoDB sync)
 * and fires a single YouTube-style counted view once real active playback reaches
 * the view threshold.
 *
 * Cross-tab guarantee: idle/background tabs never overwrite newer progress on
 * visibilitychange/pagehide — only tabs that actively played or seeked mark dirty.
 */
export function useWatchProgressTracking<C extends WatchCue>({
  enabled,
  director,
  timeline,
  gameId,
  gameKind,
  live,
  audience = null,
  getCueMetadata,
}: WatchProgressTrackingOptions<C>) {
  const getCueMetadataRef = useRef(getCueMetadata);
  const timelineRef = useRef(timeline);
  const liveRef = useRef(live);
  const audienceRef = useRef(audience);
  useEffect(() => {
    getCueMetadataRef.current = getCueMetadata;
    timelineRef.current = timeline;
    liveRef.current = live;
    audienceRef.current = audience;
  }, [getCueMetadata, timeline, live, audience]);

  useEffect(() => {
    if (!enabled || !gameId) return;

    let dirty = false;
    let hasUserSeeked = false;
    let lastLocalFlushAt = 0;
    let lastServerFlushAt = 0;
    let lastNavigationRevision = director.getNavigationRevision();
    let lastSamplePerfMs = performance.now();
    let lastActiveKey: string | null = director.getSnapshot().activeKey;
    let activeViewMs = 0;
    let viewSent = false;
    let lastAudience = audienceRef.current;
    let wasAtReplayTail = false;
    let hadCues = director.getSnapshot().cueKeys.length > 0;
    let pendingSubscribeFlush = false;
    let disposed = false;

    const buildRecord = (): WatchProgressRecord | null => {
      const snap = director.getSnapshot();
      const activeCue = director.getActiveCue();
      const meta = getCueMetadataRef.current(activeCue);
      const currentTimeline = timelineRef.current;
      const totalDurationMs =
        currentTimeline.fps > 0 ? (currentTimeline.frameCount / currentTimeline.fps) * 1000 : 0;
      const atEpisodeTail = snap.waitingAtTail && (meta.atEpisodeEnd ?? true);
      return computeWatchProgressUpdate({
        gameId,
        gameKind,
        cueKey: snap.activeKey,
        elapsedMs: director.getTimelineElapsedBaseMs(),
        canonicalSequence: meta.canonicalSequence,
        cursor: meta.cursor,
        audience: audienceRef.current,
        cueIndex: snap.cursor,
        cueCount: snap.cueKeys.length,
        frame: currentTimeline.getFrame(),
        frameCount: currentTimeline.frameCount,
        totalDurationMs,
        waitingAtTail: atEpisodeTail,
        live: liveRef.current,
        followingLive: meta.followingLive,
        hasUserSeeked,
        nowMs: Date.now(),
      });
    };

    const flush = (forceServer: boolean, keepalive: boolean, forceLocal = false) => {
      if (!dirty) return;
      const record = buildRecord();
      if (!record) return;
      const nowMs = Date.now();
      const scope = resolveWatchViewerScope();
      if (forceServer || forceLocal || nowMs - lastLocalFlushAt >= LOCAL_FLUSH_INTERVAL_MS) {
        writeSessionWatchProgress(record, scope);
        writeLocalWatchProgress(record, scope);
        lastLocalFlushAt = nowMs;
      }
      if (forceServer || nowMs - lastServerFlushAt >= SERVER_FLUSH_INTERVAL_MS) {
        lastServerFlushAt = nowMs;
        void saveServerWatchProgress(record, { keepalive });
      }
      if (forceServer) {
        dirty = false;
      }
    };

    const maybeSendView = () => {
      if (viewSent) return;
      const currentTimeline = timelineRef.current;
      const totalDurationSeconds =
        currentTimeline.fps > 0 && currentTimeline.frameCount > 0
          ? currentTimeline.frameCount / currentTimeline.fps
          : null;
      const requiredSeconds = requiredActiveSecondsForView(totalDurationSeconds);
      const activeSeconds = activeViewMs / 1000;
      if (activeSeconds < requiredSeconds) return;
      viewSent = true;
      void sendWatchView({
        gameId,
        gameKind,
        activeSeconds: Math.round(activeSeconds * 10) / 10,
        totalDurationSeconds: totalDurationSeconds !== null ? Math.round(totalDurationSeconds * 10) / 10 : null,
        playbackMode: liveRef.current ? "live" : "replay",
      });
    };

    const handleReplayTailTransition = (snap: ReturnType<PresentationDirector<C>["getSnapshot"]>) => {
      const meta = getCueMetadataRef.current(director.getActiveCue());
      const atReplayTail =
        !liveRef.current
        && snap.waitingAtTail
        && snap.cueKeys.length > 0
        && (meta.atEpisodeEnd ?? true);
      if (atReplayTail) {
        // Flush completion only once per transition to the terminal tail so a finished
        // idle tab never keeps overwriting newer positions from another tab/device.
        if (!wasAtReplayTail && (dirty || activeViewMs > 0)) {
          wasAtReplayTail = true;
          dirty = true;
          flush(true, false);
        }
      } else {
        wasAtReplayTail = false;
      }
    };

    const tick = () => {
      const nowPerf = performance.now();
      const deltaMs = nowPerf - lastSamplePerfMs;
      lastSamplePerfMs = nowPerf;

      const snap = director.getSnapshot();
      const nav = director.getNavigationRevision();
      if (!hadCues) {
        if (snap.cueKeys.length === 0) return;
        hadCues = true;
        lastNavigationRevision = nav;
        lastActiveKey = snap.activeKey;
        return;
      }
      const visible = typeof document === "undefined" ? true : !document.hidden;
      const playing = visible && snap.isPlaying && !snap.waitingAtTail && director.isAnimating();

      if (nav !== lastNavigationRevision) {
        lastNavigationRevision = nav;
        hasUserSeeked = true;
        dirty = true;
        flush(false, false, true);
      }

      if (audienceRef.current !== lastAudience) {
        lastAudience = audienceRef.current;
        dirty = true;
        flush(false, false);
      }

      if (playing && deltaMs > 0 && deltaMs <= 1_500) {
        activeViewMs += deltaMs;
        dirty = true;
        maybeSendView();
      }

      handleReplayTailTransition(snap);

      if (snap.activeKey !== lastActiveKey) {
        lastActiveKey = snap.activeKey;
        if (playing) {
          dirty = true;
        }
      }

      if (dirty) {
        flush(false, false);
      }
    };

    // Coalesce synchronous director notifications (e.g. seekTimeline emits tail-clear,
    // cursor change, and elapsed-time updates sequentially) so paused seeks persist
    // the final settled position rather than an intermediate 0 ms cue boundary.
    const scheduleSettledSubscribeFlush = () => {
      if (pendingSubscribeFlush) return;
      pendingSubscribeFlush = true;
      queueMicrotask(() => {
        pendingSubscribeFlush = false;
        if (disposed) return;
        const snap = director.getSnapshot();
        const nav = director.getNavigationRevision();
        if (!hadCues) {
          if (snap.cueKeys.length === 0) return;
          // Initial boot load + programmatic seek(0, 0) / resume seek is not user navigation;
          // preserve the 5-second start dead zone until real playback or a user seek occurs.
          hadCues = true;
          lastNavigationRevision = nav;
          lastActiveKey = snap.activeKey;
          return;
        }
        if (nav !== lastNavigationRevision) {
          lastNavigationRevision = nav;
          hasUserSeeked = true;
          dirty = true;
          handleReplayTailTransition(snap);
          if (dirty) {
            flush(!snap.isPlaying, false, true);
          }
          return;
        }
        handleReplayTailTransition(snap);
        if (!snap.isPlaying && dirty) {
          flush(true, false);
        }
      });
    };

    const unsubscribe = director.subscribe(() => {
      scheduleSettledSubscribeFlush();
    });

    const intervalId = window.setInterval(tick, 500);
    const onVisibility = () => {
      if (document.hidden && dirty) {
        flush(true, true);
      }
    };
    const onPageHide = () => {
      if (dirty) {
        flush(true, true);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);

    return () => {
      disposed = true;
      window.clearInterval(intervalId);
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      if (dirty) {
        flush(true, true);
      }
    };
  }, [enabled, director, gameId, gameKind]);
}

export interface MomentReactionBatcherOptions<C extends WatchCue> {
  enabled: boolean;
  director: PresentationDirector<C>;
  gameId: string | null | undefined;
  gameKind: WatchGameKind;
  playbackMode: WatchPlaybackMode;
  audience?: WatchAudience | null;
  getActivePart: (cue: C | null, isThinking: boolean) => WatchMomentActivePart;
}

interface PendingReactionBurst {
  payload: WatchMomentReactionInput;
}

/**
 * Captures moment-level 👍/👎 bursts with boundary lag context (`elapsedMs`,
 * `cueDurationMs`, `previousCueKey`, `activePart`), batches rapid taps up to
 * 10 per cue per session, writes first-party to `/api/watch/moment-reaction`,
 * and mirrors `watch_moment_reacted` to PostHog.
 */
export function useMomentReactionBatcher<C extends WatchCue>({
  enabled,
  director,
  gameId,
  gameKind,
  playbackMode,
  audience = null,
  getActivePart,
}: MomentReactionBatcherOptions<C>) {
  const getActivePartRef = useRef(getActivePart);
  const playbackModeRef = useRef(playbackMode);
  const audienceRef = useRef(audience);
  useEffect(() => {
    getActivePartRef.current = getActivePart;
    playbackModeRef.current = playbackMode;
    audienceRef.current = audience;
  }, [getActivePart, playbackMode, audience]);

  const previousCueKeyRef = useRef<string | null>(null);
  const currentCueKeyRef = useRef<string | null>(director.getSnapshot().activeKey);
  const pendingRef = useRef<PendingReactionBurst | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const sentTapsByCueRef = useRef<Map<string, number>>(new Map());
  const flushChainRef = useRef<Promise<void>>(Promise.resolve());

  const flushPending = useCallback((keepalive: boolean) => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;

    const { payload } = pending;
    if (keepalive) {
      void sendWatchMomentReaction(payload, { keepalive: true });
    } else {
      flushChainRef.current = flushChainRef.current
        .then(() => sendWatchMomentReaction(payload, { keepalive: false }))
        .catch(() => {});
    }
    captureProductEvent("watch_moment_reacted", {
      game_id: payload.gameId,
      game_kind: payload.gameKind,
      cue_key: payload.cueKey,
      previous_cue_key: payload.previousCueKey ?? null,
      sentiment: payload.sentiment,
      tap_count: payload.tapCount,
      elapsed_ms: payload.elapsedMs,
      cue_duration_ms: payload.cueDurationMs ?? null,
      active_part: payload.activePart,
      audience: payload.audience ?? null,
      watch_mode: payload.playbackMode,
    });
  }, []);

  useEffect(() => {
    sentTapsByCueRef.current.clear();
    previousCueKeyRef.current = null;
    currentCueKeyRef.current = director.getSnapshot().activeKey;
  }, [gameId, director]);

  useEffect(() => {
    if (!enabled) return;
    const unsubscribe = director.subscribe(() => {
      const nextKey = director.getSnapshot().activeKey;
      if (nextKey !== currentCueKeyRef.current) {
        if (currentCueKeyRef.current) {
          previousCueKeyRef.current = currentCueKeyRef.current;
        }
        currentCueKeyRef.current = nextKey;
        if (pendingRef.current && pendingRef.current.payload.cueKey !== nextKey) {
          flushPending(false);
        }
      }
    });
    const onVisibility = () => {
      if (document.hidden) flushPending(true);
    };
    const onPageHide = () => flushPending(true);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      flushPending(true);
    };
  }, [enabled, director, flushPending]);

  return useCallback(
    (sentiment: WatchMomentSentiment) => {
      if (!enabled || !gameId) return;
      const cue = director.getActiveCue();
      const cueKey = cue?.key ?? director.getSnapshot().activeKey;
      if (!cueKey) return;

      const sentAlready = sentTapsByCueRef.current.get(`${cueKey}:${sentiment}`) ?? 0;
      const pending = pendingRef.current;
      const samePending =
        pending !== null
        && pending.payload.cueKey === cueKey
        && pending.payload.sentiment === sentiment;

      if (pending && !samePending) {
        flushPending(false);
      }

      if (sentAlready >= WATCH_MAX_TAPS_PER_CUE) {
        return;
      }

      const elapsedMs = Math.max(0, Math.round(director.getTimelineElapsedBaseMs()));
      const rawDuration = director.getRecordedDuration(cueKey) ?? cue?.baseDurationMs ?? null;
      const cueDurationMs =
        typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
          ? Math.round(rawDuration)
          : null;
      const isThinking = director.getThinkingFrame() !== null;
      const activePart = getActivePartRef.current(cue, isThinking);

      if (samePending && pendingRef.current) {
        const nextCount = Math.min(WATCH_MAX_TAPS_PER_CUE, pendingRef.current.payload.tapCount + 1);
        pendingRef.current.payload.tapCount = nextCount;
        sentTapsByCueRef.current.set(`${cueKey}:${sentiment}`, sentAlready + 1);
      } else {
        sentTapsByCueRef.current.set(`${cueKey}:${sentiment}`, sentAlready + 1);
        pendingRef.current = {
          payload: {
            gameId,
            gameKind,
            cueKey,
            previousCueKey:
              previousCueKeyRef.current && previousCueKeyRef.current !== cueKey
                ? previousCueKeyRef.current
                : null,
            sentiment,
            tapCount: 1,
            elapsedMs,
            cueDurationMs,
            activePart,
            audience: audienceRef.current,
            playbackMode: playbackModeRef.current,
          },
        };
      }

      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
      }
      flushTimerRef.current = window.setTimeout(() => {
        flushPending(false);
      }, REACTION_FLUSH_DEBOUNCE_MS);
    },
    [enabled, gameId, gameKind, director, flushPending],
  );
}
