"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  WATCH_PROGRESS_BATCH_LIMIT,
  type WatchProgressCardSummary,
} from "@influence/engine/watch-tracking";
import { getAuthToken } from "@/lib/api";
import {
  fetchServerWatchProgressBatchResult,
  hasAuthenticatedWatchSession,
  readAllLocalWatchProgress,
  resolveWatchViewerScope,
  subscribeLocalWatchProgress,
} from "@/lib/watch-progress";

const MAX_BATCH_RETRY_ATTEMPTS = 3;
const BASE_BATCH_RETRY_DELAY_MS = 250;
const MAX_BATCH_RETRY_DELAY_MS = 5_000;

interface WatchProgressContextValue {
  items: Record<string, WatchProgressCardSummary>;
  registerGameId: (gameId: string) => () => void;
}

const WatchProgressContext = createContext<WatchProgressContextValue | null>(null);

function localToCardSummaries(scope: string): Record<string, WatchProgressCardSummary> {
  const local = readAllLocalWatchProgress(scope);
  const out: Record<string, WatchProgressCardSummary> = {};
  for (const [gameId, record] of Object.entries(local)) {
    out[gameId] = {
      gameId,
      progressRatio: record.completed ? 1 : record.progressRatio,
      completed: record.completed,
      audience: record.audience,
      updatedAtMs: record.updatedAtMs,
    };
  }
  return out;
}

/**
 * Client-only hydration layer for YouTube-style progress bars on `/games` cards.
 * Keeps SSR HTML 100% global & edge-cacheable while painting localStorage state
 * immediately on mount and issuing a single batched DynamoDB lookup when signed in.
 */
export function WatchProgressProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Record<string, WatchProgressCardSummary>>({});
  const scopeRef = useRef<string>("anon");
  const scopeGenerationRef = useRef<number>(0);
  const mountedCountsRef = useRef<Map<string, number>>(new Map());
  const requestedIdsRef = useRef<Set<string>>(new Set());
  const pendingIdsRef = useRef<Set<string>>(new Set());
  const retryAttemptsRef = useRef<Map<string, number>>(new Map());
  const retryTimersRef = useRef<Set<number>>(new Set());
  const rateLimitUntilMsRef = useRef<number>(0);
  const batchTimerRef = useRef<number | null>(null);
  const flushBatchRef = useRef<() => void>(() => {});

  const clearRetryTimers = useCallback(() => {
    for (const timerId of retryTimersRef.current) {
      window.clearTimeout(timerId);
    }
    retryTimersRef.current.clear();
  }, []);

  const scheduleBatch = useCallback(() => {
    if (batchTimerRef.current !== null) return;
    const cooldownMs = Math.max(0, rateLimitUntilMsRef.current - Date.now());
    const delayMs = cooldownMs > 0 ? cooldownMs : 50;
    batchTimerRef.current = window.setTimeout(() => {
      flushBatchRef.current();
    }, delayMs);
  }, []);

  const flushBatch = useCallback(() => {
    batchTimerRef.current = null;
    if (!hasAuthenticatedWatchSession()) {
      pendingIdsRef.current.clear();
      return;
    }
    if (rateLimitUntilMsRef.current > Date.now()) {
      if (pendingIdsRef.current.size > 0) {
        scheduleBatch();
      }
      return;
    }
    const allPending = [...pendingIdsRef.current];
    pendingIdsRef.current.clear();
    if (allPending.length === 0) return;

    const requestGen = scopeGenerationRef.current;
    const requestScope = scopeRef.current;
    const requestToken = getAuthToken();
    if (!requestToken || !hasAuthenticatedWatchSession(requestToken)) {
      return;
    }
    for (let offset = 0; offset < allPending.length; offset += WATCH_PROGRESS_BATCH_LIMIT) {
      const chunk = allPending.slice(offset, offset + WATCH_PROGRESS_BATCH_LIMIT);
      for (const id of chunk) requestedIdsRef.current.add(id);
      void fetchServerWatchProgressBatchResult(chunk, undefined, requestToken).then((result) => {
        if (scopeGenerationRef.current !== requestGen) return;
        if (!result.ok) {
          for (const id of chunk) requestedIdsRef.current.delete(id);
          const liveToken = getAuthToken();
          const rotatedSameScopeAuthFailure =
            result.status === 401
            && Boolean(liveToken)
            && liveToken !== requestToken
            && resolveWatchViewerScope(liveToken) === requestScope
            && hasAuthenticatedWatchSession(liveToken);
          if ((!result.retryable && !rotatedSameScopeAuthFailure) || !hasAuthenticatedWatchSession(liveToken)) return;

          if (rotatedSameScopeAuthFailure) {
            let requeued = false;
            for (const id of chunk) {
              if ((mountedCountsRef.current.get(id) ?? 0) <= 0) continue;
              const prevAttempts = retryAttemptsRef.current.get(id) ?? 0;
              if (prevAttempts >= MAX_BATCH_RETRY_ATTEMPTS) continue;
              retryAttemptsRef.current.set(id, prevAttempts + 1);
              if (!requestedIdsRef.current.has(id) && !pendingIdsRef.current.has(id)) {
                pendingIdsRef.current.add(id);
                requeued = true;
              }
            }
            if (requeued) scheduleBatch();
            return;
          }

          const retryAfterMs = result.retryAfterMs ?? 0;
          if (retryAfterMs > 0) {
            rateLimitUntilMsRef.current = Math.max(
              rateLimitUntilMsRef.current,
              Date.now() + retryAfterMs,
            );
          }

          const retryIds: string[] = [];
          let maxAttempt = 0;
          for (const id of chunk) {
            if ((mountedCountsRef.current.get(id) ?? 0) <= 0) continue;
            const prevAttempts = retryAttemptsRef.current.get(id) ?? 0;
            if (prevAttempts >= MAX_BATCH_RETRY_ATTEMPTS) continue;
            const nextAttempt = prevAttempts + 1;
            retryAttemptsRef.current.set(id, nextAttempt);
            if (nextAttempt > maxAttempt) maxAttempt = nextAttempt;
            retryIds.push(id);
          }
          if (retryIds.length === 0) return;

          const exponentialBackoffMs = Math.min(
            MAX_BATCH_RETRY_DELAY_MS,
            BASE_BATCH_RETRY_DELAY_MS * 2 ** Math.max(0, maxAttempt - 1),
          );
          const retryDelayMs = Math.max(retryAfterMs, exponentialBackoffMs);
          const timerId = window.setTimeout(() => {
            retryTimersRef.current.delete(timerId);
            if (scopeGenerationRef.current !== requestGen || !hasAuthenticatedWatchSession()) return;
            let requeued = false;
            for (const id of retryIds) {
              if (
                (mountedCountsRef.current.get(id) ?? 0) > 0
                && !requestedIdsRef.current.has(id)
                && !pendingIdsRef.current.has(id)
              ) {
                pendingIdsRef.current.add(id);
                requeued = true;
              }
            }
            if (requeued) scheduleBatch();
          }, retryDelayMs);
          retryTimersRef.current.add(timerId);
          return;
        }

        for (const id of chunk) retryAttemptsRef.current.delete(id);
        const entries = Object.entries(result.items);
        if (entries.length === 0) return;
        setItems((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [gameId, summary] of entries) {
            const existing = next[gameId];
            if (!existing || summary.updatedAtMs > existing.updatedAtMs) {
              next[gameId] = summary;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      });
    }
  }, [scheduleBatch]);

  useEffect(() => {
    flushBatchRef.current = flushBatch;
  }, [flushBatch]);

  const registerGameId = useCallback(
    (gameId: string) => {
      if (!gameId) return () => {};
      mountedCountsRef.current.set(gameId, (mountedCountsRef.current.get(gameId) ?? 0) + 1);
      if (!requestedIdsRef.current.has(gameId) && !pendingIdsRef.current.has(gameId)) {
        pendingIdsRef.current.add(gameId);
        if (typeof window !== "undefined" && hasAuthenticatedWatchSession()) {
          scheduleBatch();
        }
      }
      return () => {
        const current = mountedCountsRef.current.get(gameId) ?? 0;
        if (current <= 1) {
          mountedCountsRef.current.delete(gameId);
          pendingIdsRef.current.delete(gameId);
          retryAttemptsRef.current.delete(gameId);
        } else {
          mountedCountsRef.current.set(gameId, current - 1);
        }
      };
    },
    [scheduleBatch],
  );

  useEffect(() => {
    const syncLocal = () => {
      const nextScope = resolveWatchViewerScope();
      const scopeChanged = scopeRef.current !== nextScope;
      scopeRef.current = nextScope;
      const localSummaries = localToCardSummaries(nextScope);
      if (scopeChanged) {
        scopeGenerationRef.current += 1;
        rateLimitUntilMsRef.current = 0;
        clearRetryTimers();
        if (batchTimerRef.current !== null) {
          window.clearTimeout(batchTimerRef.current);
          batchTimerRef.current = null;
        }
        requestedIdsRef.current.clear();
        pendingIdsRef.current.clear();
        retryAttemptsRef.current.clear();
        for (const gameId of mountedCountsRef.current.keys()) {
          pendingIdsRef.current.add(gameId);
        }
        setItems(localSummaries);
        if (pendingIdsRef.current.size > 0 && hasAuthenticatedWatchSession()) {
          scheduleBatch();
        }
        return;
      }
      setItems((prev) => {
        const next = { ...prev };
        for (const [gameId, summary] of Object.entries(localSummaries)) {
          const existing = next[gameId];
          if (!existing || summary.updatedAtMs >= existing.updatedAtMs) {
            next[gameId] = summary;
          }
        }
        return next;
      });
    };

    syncLocal();
    const unsubStorage = subscribeLocalWatchProgress(syncLocal);
    const onAuthChange = () => {
      syncLocal();
      if (hasAuthenticatedWatchSession()) {
        for (const gameId of mountedCountsRef.current.keys()) {
          if (!requestedIdsRef.current.has(gameId) && !pendingIdsRef.current.has(gameId)) {
            retryAttemptsRef.current.delete(gameId);
            pendingIdsRef.current.add(gameId);
          }
        }
        if (pendingIdsRef.current.size > 0) {
          scheduleBatch();
        }
      }
    };
    window.addEventListener("auth:session-ready", onAuthChange);
    window.addEventListener("auth:session-refreshed", onAuthChange);
    window.addEventListener("auth:session-cleared", onAuthChange);
    window.addEventListener("auth:expired", onAuthChange);

    return () => {
      unsubStorage();
      window.removeEventListener("auth:session-ready", onAuthChange);
      window.removeEventListener("auth:session-refreshed", onAuthChange);
      window.removeEventListener("auth:session-cleared", onAuthChange);
      window.removeEventListener("auth:expired", onAuthChange);
      clearRetryTimers();
      if (batchTimerRef.current !== null) {
        window.clearTimeout(batchTimerRef.current);
        batchTimerRef.current = null;
      }
    };
  }, [clearRetryTimers, scheduleBatch]);

  const value = useMemo(
    () => ({ items, registerGameId }),
    [items, registerGameId],
  );

  return (
    <WatchProgressContext.Provider value={value}>
      {children}
    </WatchProgressContext.Provider>
  );
}

export function useCardWatchProgress(
  gameId: string,
  enabled: boolean,
): { progressRatio: number; completed: boolean } | null {
  const ctx = useContext(WatchProgressContext);
  const register = ctx?.registerGameId;

  useEffect(() => {
    if (enabled && register && gameId) {
      return register(gameId);
    }
  }, [enabled, register, gameId]);

  if (!enabled || !ctx) return null;
  const entry = ctx.items[gameId];
  if (!entry) return null;
  if (!entry.completed && entry.progressRatio <= 0.01) return null;
  return {
    progressRatio: entry.completed ? 1 : entry.progressRatio,
    completed: entry.completed,
  };
}
