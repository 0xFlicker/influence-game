"use client";

import { subscribeAuthSessionEvents } from "@/lib/auth-session-events";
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
import { getAuthToken } from "@/lib/api";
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
  subscribeWatchViewerScope,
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

const serverViewerAuthSnapshot = () => "anon:0";
const clientViewerAuthSnapshot = () =>
  `${resolveWatchViewerScope()}:${hasAuthenticatedWatchSession() ? "1" : "0"}`;

/**
 * Hydration-safe subscription to the active watch viewer scope (`"anon"` or `"user:<id>"`),
 * used to key mounted playback sessions so switching accounts or logging out cleanly
 * unmounts the prior viewer's director and initializes the next viewer's resume target.
 */
export function useWatchViewerScope(): string {
  const hydrated = useSyncExternalStore(subscribeNoop, clientHydrated, serverHydrated);
  const scope = useSyncExternalStore(
    subscribeWatchViewerScope,
    resolveWatchViewerScope,
    () => "anon",
  );
  return hydrated ? scope : "anon";
}

/**
 * Resolves initial resume target with strict `session -> local -> server` priority.
 * Hydration-safe via `useSyncExternalStore`; zero network wait for explicit links,
 * pre-resolved parent decisions, same-tab reloads (sessionStorage hit), and signed-out
 * visitors; bounded 450ms DynamoDB lookup for signed-in fresh tabs.
 * Subscribes to viewer-scope / auth changes so account switches abort stale lookups.
 */
export function useInitialWatchProgress(
  gameId: string | null | undefined,
  enabled: boolean,
  live: boolean,
  explicitLink: boolean,
  preResolvedDecision?: InitialWatchResumeDecision | null,
): InitialWatchProgressResult {
  const hydrated = useSyncExternalStore(subscribeNoop, clientHydrated, serverHydrated);
  const viewerAuthSnapshot = useSyncExternalStore(
    subscribeWatchViewerScope,
    clientViewerAuthSnapshot,
    serverViewerAuthSnapshot,
  );
  const hasPreResolved = Boolean(preResolvedDecision && enabled && gameId && !explicitLink);
  const active = hydrated && enabled && Boolean(gameId) && !explicitLink && !hasPreResolved;
  const scope = active ? resolveWatchViewerScope() : "anon";
  const authenticated = active ? hasAuthenticatedWatchSession() : false;
  const currentKey = `${gameId ?? ""}:${enabled}:${live}:${explicitLink}:${viewerAuthSnapshot}`;
  const session = active && gameId ? readSessionWatchProgress(gameId, scope) : null;
  const local = active && gameId ? readLocalWatchProgress(gameId, scope) : null;
  const needsServer = Boolean(active && gameId && !session && authenticated);

  const [serverResult, setServerResult] = useState<{
    key: string;
    server: WatchProgressRecord | null;
  } | null>(null);

  useEffect(() => {
    if (!needsServer || !gameId) return;

    const capturedToken = getAuthToken();
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), SERVER_RESUME_TIMEOUT_MS);
    let cancelled = false;

    const lookupPromise = capturedToken
      ? fetchServerWatchProgress(gameId, controller.signal, capturedToken)
      : Promise.resolve(null);

    void lookupPromise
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

  if (hasPreResolved && preResolvedDecision) {
    return {
      ready: true,
      decision: preResolvedDecision,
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
    /** True only when the episode is canonically terminal (not live, suspended, or visually paused). */
    canComplete?: boolean;
    /** True only when tail/natural-end represents the canonical end of the episode, not a mid-replay buffer tail. */
    atEpisodeEnd?: boolean;
  };
}

/**
 * Tracks active playback progress (sessionStorage + localStorage + DynamoDB sync)
 * and fires a single YouTube-style counted view once real active playback reaches
 * the view threshold.
 *
 * Guarantees:
 * - Cross-tab: idle/background tabs never overwrite newer progress on
 *   visibilitychange/pagehide — only tabs that actively played or seeked mark dirty.
 * - Account isolation: binds dirty progress and token snapshot to the originating
 *   viewer scope so A->B account switches or logouts never cross-contaminate progress.
 * - Transition-accurate view accounting: accumulates active playback across play,
 *   pause, tail, and visibility transitions rather than crediting whole ticks.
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
  const viewerAuthSnapshot = useSyncExternalStore(
    subscribeWatchViewerScope,
    clientViewerAuthSnapshot,
    serverViewerAuthSnapshot,
  );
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

    const rawToken = getAuthToken();
    const sessionScope = resolveWatchViewerScope(rawToken);
    let sessionToken = rawToken && hasAuthenticatedWatchSession(rawToken) ? rawToken : null;

    // Refresh the captured credential when the same viewer's JWT rotates while
    // mounted (without ever borrowing a different account's token on A->B switch).
    const syncScopedToken = (): string | null => {
      if (sessionScope === "anon") return null;
      const liveToken = getAuthToken();
      if (
        liveToken
        && resolveWatchViewerScope(liveToken) === sessionScope
        && hasAuthenticatedWatchSession(liveToken)
      ) {
        sessionToken = liveToken;
        return liveToken;
      }
      if (sessionToken && hasAuthenticatedWatchSession(sessionToken)) {
        return sessionToken;
      }
      return null;
    };

    let dirty = false;
    let hasUserSeeked = false;
    let lastLocalFlushAt = 0;
    let lastServerFlushAt = 0;
    let lastNavigationRevision = director.getNavigationRevision();
    let lastActiveKey: string | null = director.getSnapshot().activeKey;
    let activeViewMs = 0;
    let viewSent = false;
    let lastAudience = audienceRef.current;
    let wasAtReplayTail = false;
    let hadCues = director.getSnapshot().cueKeys.length > 0;
    let pendingSubscribeFlush = false;
    let disposed = false;

    const isActivelyPlaying = (): boolean => {
      if (!hadCues) return false;
      const visible = typeof document === "undefined" ? true : !document.hidden;
      const snap = director.getSnapshot();
      return visible && snap.isPlaying && !snap.waitingAtTail && !snap.endedNaturally && director.isAnimating();
    };

    let activeSegmentStartMs: number | null = isActivelyPlaying() ? performance.now() : null;

    const buildRecord = (): WatchProgressRecord | null => {
      const snap = director.getSnapshot();
      const activeCue = director.getActiveCue();
      const meta = getCueMetadataRef.current(activeCue);
      const currentTimeline = timelineRef.current;
      const totalDurationMs =
        currentTimeline.fps > 0 ? (currentTimeline.frameCount / currentTimeline.fps) * 1000 : 0;
      const canComplete = meta.canComplete ?? !liveRef.current;
      const atEpisodeTail =
        canComplete
        && (snap.waitingAtTail || snap.endedNaturally)
        && (meta.atEpisodeEnd ?? true);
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
        canComplete,
        live: liveRef.current,
        followingLive: meta.followingLive,
        hasUserSeeked,
        nowMs: Date.now(),
      });
    };

    const flush = (forceServer: boolean, keepalive: boolean, forceLocal = false) => {
      if (!dirty) return;
      const record = buildRecord();
      if (!record) {
        // Consume dirty state when a forced settlement intentionally produces no record
        // (e.g. hiding a tab during the 5-second opening dead zone), so hidden playback
        // reaching the end later cannot flush a stale completion on tick/pagehide/unmount.
        if (forceServer) {
          dirty = false;
        }
        return;
      }
      const nowMs = Date.now();
      if (forceServer || forceLocal || nowMs - lastLocalFlushAt >= LOCAL_FLUSH_INTERVAL_MS) {
        writeSessionWatchProgress(record, sessionScope);
        writeLocalWatchProgress(record, sessionScope);
        lastLocalFlushAt = nowMs;
      }
      const activeToken = syncScopedToken();
      if (activeToken && (forceServer || nowMs - lastServerFlushAt >= SERVER_FLUSH_INTERVAL_MS)) {
        lastServerFlushAt = nowMs;
        void saveServerWatchProgress(record, { keepalive, tokenOverride: activeToken });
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
      void sendWatchView(
        {
          gameId,
          gameKind,
          activeSeconds: Math.round(activeSeconds * 10) / 10,
          totalDurationSeconds: totalDurationSeconds !== null ? Math.round(totalDurationSeconds * 10) / 10 : null,
          playbackMode: liveRef.current ? "live" : "replay",
        },
        { tokenOverride: syncScopedToken() },
      );
    };

    const settleActivePlayback = (nowPerf = performance.now(), allowStart = true) => {
      if (activeSegmentStartMs !== null) {
        const deltaMs = nowPerf - activeSegmentStartMs;
        if (deltaMs > 0 && deltaMs <= 5_000) {
          activeViewMs += deltaMs;
          dirty = true;
          maybeSendView();
        }
      }
      activeSegmentStartMs = allowStart && isActivelyPlaying() ? nowPerf : null;
    };

    const handleReplayTailTransition = (
      snap: ReturnType<PresentationDirector<C>["getSnapshot"]>,
      fromUserNavigation = false,
    ) => {
      const meta = getCueMetadataRef.current(director.getActiveCue());
      const canComplete = meta.canComplete ?? !liveRef.current;
      const atReplayTail =
        canComplete
        && !liveRef.current
        && (snap.waitingAtTail || snap.endedNaturally)
        && snap.cueKeys.length > 0
        && (meta.atEpisodeEnd ?? true);
      if (atReplayTail) {
        // Record arrival at the terminal end even while hidden so a hidden completion
        // is never replayed as a fresh completion when the tab later becomes visible.
        // Only write completed=true when the transition occurs during visible playback
        // or explicit foreground navigation, preventing background tabs from erasing
        // newer foreground progress from another tab/device.
        if (!wasAtReplayTail) {
          wasAtReplayTail = true;
          if (!document.hidden && (fromUserNavigation || dirty || activeViewMs > 0 || snap.endedNaturally)) {
            dirty = true;
            flush(true, false);
          }
        }
      } else {
        wasAtReplayTail = false;
      }
    };

    const tick = () => {
      const snap = director.getSnapshot();
      const nav = director.getNavigationRevision();
      if (!hadCues) {
        if (snap.cueKeys.length === 0) return;
        hadCues = true;
        lastNavigationRevision = nav;
        lastActiveKey = snap.activeKey;
        activeSegmentStartMs = isActivelyPlaying() ? performance.now() : null;
        return;
      }

      settleActivePlayback();

      if (document.hidden) {
        handleReplayTailTransition(snap, false);
        return;
      }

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

      handleReplayTailTransition(snap, false);

      if (snap.activeKey !== lastActiveKey) {
        lastActiveKey = snap.activeKey;
        if (isActivelyPlaying()) {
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
          activeSegmentStartMs = isActivelyPlaying() ? performance.now() : null;
          return;
        }
        settleActivePlayback();
        if (document.hidden) {
          if (nav !== lastNavigationRevision) {
            lastNavigationRevision = nav;
          }
          handleReplayTailTransition(snap, false);
          return;
        }
        if (nav !== lastNavigationRevision) {
          lastNavigationRevision = nav;
          hasUserSeeked = true;
          dirty = true;
          handleReplayTailTransition(snap, true);
          if (dirty) {
            flush(!snap.isPlaying, false, true);
          }
          return;
        }
        handleReplayTailTransition(snap, false);
        if (!snap.isPlaying && dirty) {
          flush(true, false);
        }
      });
    };

    const unsubscribe = director.subscribe(() => {
      if (hadCues) {
        settleActivePlayback();
      }
      scheduleSettledSubscribeFlush();
    });

    const intervalId = window.setInterval(tick, 500);
    const onVisibility = () => {
      settleActivePlayback(performance.now(), !document.hidden);
      if (document.hidden) {
        if (dirty) {
          flush(true, true);
        }
        dirty = false;
      }
    };
    const onPageHide = () => {
      settleActivePlayback(performance.now(), false);
      if (dirty) {
        flush(true, true);
      }
    };
    const onTokenRefresh = () => {
      syncScopedToken();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    const unsubscribeAuth = subscribeAuthSessionEvents({
      "auth:session-refreshed": onTokenRefresh,
    });
    window.addEventListener("storage", onTokenRefresh);

    return () => {
      disposed = true;
      settleActivePlayback(performance.now(), false);
      window.clearInterval(intervalId);
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      unsubscribeAuth();
      window.removeEventListener("storage", onTokenRefresh);
      if (dirty) {
        flush(true, true);
      }
    };
  }, [enabled, director, gameId, gameKind, viewerAuthSnapshot]);
}

export interface MomentReactionBatcherOptions<C extends WatchCue> {
  enabled: boolean;
  director: PresentationDirector<C>;
  gameId: string | null | undefined;
  /** Canonical analytics game identifier (Influence UUID or Werewolf slug). Defaults to `gameId`. */
  analyticsGameId?: string | null;
  /** Returns the active `useWatchAnalytics` session `watch_id` for joining reaction events. */
  getWatchId?: () => string | null;
  gameKind: WatchGameKind;
  playbackMode: WatchPlaybackMode;
  audience?: WatchAudience | null;
  getActivePart: (cue: C | null, isThinking: boolean) => WatchMomentActivePart;
}

interface PendingReactionBurst {
  payload: WatchMomentReactionInput;
  analyticsGameId: string;
  watchId: string | null;
  position: number | null;
  viewerScope: string;
  authToken: string | null;
}

function createReactionSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `rxn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Captures moment-level 👍/👎 bursts with boundary lag context (`elapsedMs`,
 * `cueDurationMs`, `previousCueKey`, `activePart`), batches rapid taps up to
 * 10 aggregate taps per cue per session across sentiments, writes first-party
 * to `/api/watch/moment-reaction` using lifecycle-safe keepalive requests with
 * monotonic client ordering, and mirrors `watch_moment_reacted` to PostHog.
 */
export function useMomentReactionBatcher<C extends WatchCue>({
  enabled,
  director,
  gameId,
  analyticsGameId = null,
  getWatchId,
  gameKind,
  playbackMode,
  audience = null,
  getActivePart,
}: MomentReactionBatcherOptions<C>) {
  const viewerScope = useSyncExternalStore(
    subscribeWatchViewerScope,
    resolveWatchViewerScope,
    () => "anon",
  );
  const getActivePartRef = useRef(getActivePart);
  const playbackModeRef = useRef(playbackMode);
  const audienceRef = useRef(audience);
  const analyticsGameIdRef = useRef(analyticsGameId);
  const getWatchIdRef = useRef(getWatchId);
  useEffect(() => {
    getActivePartRef.current = getActivePart;
    playbackModeRef.current = playbackMode;
    audienceRef.current = audience;
    analyticsGameIdRef.current = analyticsGameId;
    getWatchIdRef.current = getWatchId;
  }, [getActivePart, playbackMode, audience, analyticsGameId, getWatchId]);

  const previousCueKeyRef = useRef<string | null>(null);
  const currentCueKeyRef = useRef<string | null>(director.getSnapshot().activeKey);
  const pendingRef = useRef<PendingReactionBurst | null>(null);
  const outboundQueueRef = useRef<PendingReactionBurst[]>([]);
  const drainingRef = useRef(false);
  const flushTimerRef = useRef<number | null>(null);
  const sentTapsByCueRef = useRef<Map<string, number>>(new Map());
  const cueRunStateRef = useRef<
    Map<string, { sentiment: WatchMomentSentiment; runId: number; runTapCount: number }>
  >(new Map());
  const sessionIdRef = useRef<string>(createReactionSessionId());
  const nextClientSeqRef = useRef(0);

  const dispatchBurst = useCallback((burst: PendingReactionBurst): Promise<void> => {
    const { payload } = burst;
    captureProductEvent("watch_moment_reacted", {
      game_id: burst.analyticsGameId,
      game_kind: payload.gameKind,
      watch_mode: payload.playbackMode,
      ...(burst.watchId ? { watch_id: burst.watchId } : {}),
      ...(burst.position !== null ? { position: burst.position } : {}),
      cue_key: payload.cueKey,
      previous_cue_key: payload.previousCueKey ?? null,
      sentiment: payload.sentiment,
      tap_count: payload.tapCount,
      elapsed_ms: payload.elapsedMs,
      cue_duration_ms: payload.cueDurationMs ?? null,
      active_part: payload.activePart,
      audience: payload.audience ?? null,
    });
    let tokenToUse: string | null = null;
    if (burst.viewerScope !== "anon") {
      const liveToken = getAuthToken();
      if (
        liveToken
        && resolveWatchViewerScope(liveToken) === burst.viewerScope
        && hasAuthenticatedWatchSession(liveToken)
      ) {
        tokenToUse = liveToken;
      } else if (burst.authToken && hasAuthenticatedWatchSession(burst.authToken)) {
        tokenToUse = burst.authToken;
      }
    }
    return sendWatchMomentReaction(payload, {
      keepalive: true,
      tokenOverride: tokenToUse,
    });
  }, []);

  const drainQueue = useCallback(() => {
    if (drainingRef.current) return;
    drainingRef.current = true;
    void (async () => {
      try {
        while (outboundQueueRef.current.length > 0) {
          const next = outboundQueueRef.current.shift();
          if (!next) continue;
          await dispatchBurst(next);
        }
      } finally {
        drainingRef.current = false;
        if (outboundQueueRef.current.length > 0) {
          drainQueue();
        }
      }
    })();
  }, [dispatchBurst]);

  const flushPending = useCallback((teardown: boolean) => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const pending = pendingRef.current;
    if (pending) {
      pendingRef.current = null;
      outboundQueueRef.current.push(pending);
    }
    if (teardown) {
      // Synchronously drain every unsent queued burst with keepalive: true so
      // navigation/pagehide never loses bursts waiting behind a slow in-flight fetch.
      // Monotonic (clientSessionId, clientSeq) ensures server persistence preserves
      // the latest sentiment even if an earlier in-flight burst arrives late.
      const remaining = outboundQueueRef.current.splice(0, outboundQueueRef.current.length);
      for (const burst of remaining) {
        void dispatchBurst(burst);
      }
      return;
    }
    if (outboundQueueRef.current.length > 0) {
      drainQueue();
    }
  }, [dispatchBurst, drainQueue]);

  useEffect(() => {
    sentTapsByCueRef.current.clear();
    cueRunStateRef.current.clear();
    previousCueKeyRef.current = null;
    currentCueKeyRef.current = director.getSnapshot().activeKey;
    sessionIdRef.current = createReactionSessionId();
    nextClientSeqRef.current = 0;
  }, [gameId, director, viewerScope]);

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
    const onTokenRefresh = () => {
      const liveToken = getAuthToken();
      if (!liveToken || !hasAuthenticatedWatchSession(liveToken)) return;
      const liveScope = resolveWatchViewerScope(liveToken);
      if (liveScope === "anon") return;
      if (pendingRef.current && pendingRef.current.viewerScope === liveScope) {
        pendingRef.current.authToken = liveToken;
      }
      for (const burst of outboundQueueRef.current) {
        if (burst.viewerScope === liveScope) {
          burst.authToken = liveToken;
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    const unsubscribeAuth = subscribeAuthSessionEvents({
      "auth:session-refreshed": onTokenRefresh,
    });
    window.addEventListener("storage", onTokenRefresh);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      unsubscribeAuth();
      window.removeEventListener("storage", onTokenRefresh);
      flushPending(true);
    };
  }, [enabled, director, gameId, viewerScope, flushPending]);

  return useCallback(
    (sentiment: WatchMomentSentiment) => {
      if (!enabled || !gameId) return;
      const snapshot = director.getSnapshot();
      const cue = director.getActiveCue();
      const cueKey = cue?.key ?? snapshot.activeKey;
      if (!cueKey) return;

      const sentAlready = sentTapsByCueRef.current.get(cueKey) ?? 0;
      if (sentAlready >= WATCH_MAX_TAPS_PER_CUE) {
        return;
      }

      const pending = pendingRef.current;
      const samePending =
        pending !== null
        && pending.payload.cueKey === cueKey
        && pending.payload.sentiment === sentiment;

      if (pending && !samePending) {
        flushPending(false);
      }

      const elapsedMs = Math.max(0, Math.round(director.getTimelineElapsedBaseMs()));
      const rawDuration = director.getRecordedDuration(cueKey) ?? cue?.baseDurationMs ?? null;
      const cueDurationMs =
        typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
          ? Math.round(rawDuration)
          : null;
      const isThinking = director.getThinkingFrame() !== null;
      const activePart = getActivePartRef.current(cue, isThinking);

      const prevRun = cueRunStateRef.current.get(cueKey);
      const nextRun =
        prevRun && prevRun.sentiment === sentiment
          ? {
              sentiment,
              runId: prevRun.runId,
              runTapCount: Math.min(WATCH_MAX_TAPS_PER_CUE, prevRun.runTapCount + 1),
            }
          : {
              sentiment,
              runId: (prevRun?.runId ?? 0) + 1,
              runTapCount: 1,
            };
      cueRunStateRef.current.set(cueKey, nextRun);

      if (samePending && pendingRef.current) {
        const nextCount = Math.min(WATCH_MAX_TAPS_PER_CUE, pendingRef.current.payload.tapCount + 1);
        pendingRef.current.payload.tapCount = nextCount;
        pendingRef.current.payload.clientRunTapCount = nextRun.runTapCount;
        sentTapsByCueRef.current.set(cueKey, sentAlready + 1);
      } else {
        sentTapsByCueRef.current.set(cueKey, sentAlready + 1);
        const clientSeq = ++nextClientSeqRef.current;
        const tapToken = getAuthToken();
        const tapScope = resolveWatchViewerScope(tapToken);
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
            clientSessionId: sessionIdRef.current,
            clientSeq,
            clientRunId: nextRun.runId,
            clientRunTapCount: nextRun.runTapCount,
          },
          analyticsGameId: analyticsGameIdRef.current ?? gameId,
          watchId: getWatchIdRef.current?.() ?? null,
          position: snapshot.position ?? null,
          viewerScope: tapScope,
          authToken: tapToken && hasAuthenticatedWatchSession(tapToken) ? tapToken : null,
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
