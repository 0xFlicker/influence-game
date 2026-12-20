"use client";

import {
  WATCH_COMPLETION_RATIO,
  WATCH_PROGRESS_BATCH_LIMIT,
  WATCH_START_DEAD_ZONE_MS,
  clampWatchElapsedMs,
  clampWatchRatio,
  isValidWatchAudience,
  isValidWatchGameId,
  isValidWatchGameKind,
  type WatchAudience,
  type WatchGameKind,
  type WatchMomentReactionInput,
  type WatchProgressCardSummary,
  type WatchProgressRecord,
  type WatchViewInput,
} from "@influence/engine/watch-tracking";
import { getAuthToken, resolveApiUrl } from "./api";
import { inspectStoredSessionToken } from "./session-token";

const SESSION_KEY_PREFIX = "house:watch-session:v1:";
const LOCAL_KEY_PREFIX = "house:watch-progress:v1:";
const LOCAL_CHANGED_EVENT = "house-watch-progress-changed";
const MAX_LOCAL_ENTRIES = 200;

export function resolveWatchViewerScope(token: string | null = getAuthToken()): string {
  const inspected = inspectStoredSessionToken(token);
  if (inspected.kind === "valid" || inspected.kind === "expired") {
    return `user:${inspected.userId}`;
  }
  return "anon";
}

export function hasAuthenticatedWatchSession(token: string | null = getAuthToken()): boolean {
  const inspected = inspectStoredSessionToken(token);
  return inspected.kind === "valid" || inspected.kind === "opaque";
}

export function subscribeWatchViewerScope(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onAuth = () => listener();
  window.addEventListener("auth:session-ready", onAuth);
  window.addEventListener("auth:session-refreshed", onAuth);
  window.addEventListener("auth:session-cleared", onAuth);
  window.addEventListener("auth:expired", onAuth);
  window.addEventListener("storage", onAuth);
  return () => {
    window.removeEventListener("auth:session-ready", onAuth);
    window.removeEventListener("auth:session-refreshed", onAuth);
    window.removeEventListener("auth:session-cleared", onAuth);
    window.removeEventListener("auth:expired", onAuth);
    window.removeEventListener("storage", onAuth);
  };
}

function sanitizeStoredRecord(raw: unknown): WatchProgressRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isValidWatchGameId(obj.gameId) || !isValidWatchGameKind(obj.gameKind)) return null;
  if (typeof obj.updatedAtMs !== "number" || !Number.isFinite(obj.updatedAtMs)) return null;
  const completed = obj.completed === true;
  const followingLive = !completed && obj.followingLive === true;
  const audience: WatchAudience | null = isValidWatchAudience(obj.audience) ? obj.audience : null;
  const cueKey = !completed && typeof obj.cueKey === "string" && obj.cueKey.length > 0 ? obj.cueKey : null;
  const elapsedMs = !completed && typeof obj.elapsedMs === "number" ? clampWatchElapsedMs(obj.elapsedMs) : 0;
  const canonicalSequence =
    !completed && typeof obj.canonicalSequence === "number" && Number.isInteger(obj.canonicalSequence)
      ? obj.canonicalSequence
      : null;
  const cursor =
    !completed && typeof obj.cursor === "number" && Number.isInteger(obj.cursor)
      ? obj.cursor
      : null;
  const progressRatio = completed
    ? 1
    : typeof obj.progressRatio === "number"
      ? clampWatchRatio(obj.progressRatio)
      : 0;
  return {
    gameId: obj.gameId,
    gameKind: obj.gameKind,
    cueKey,
    elapsedMs,
    canonicalSequence,
    cursor,
    audience,
    progressRatio,
    completed,
    followingLive,
    updatedAtMs: Math.round(obj.updatedAtMs),
  };
}

function sessionStorageKey(scope: string, gameId: string): string {
  return `${SESSION_KEY_PREFIX}${scope}:${gameId}`;
}

function localStorageKey(scope: string): string {
  return `${LOCAL_KEY_PREFIX}${scope}`;
}

export function readSessionWatchProgress(
  gameId: string,
  scope: string = resolveWatchViewerScope(),
): WatchProgressRecord | null {
  if (typeof window === "undefined" || !isValidWatchGameId(gameId)) return null;
  try {
    const raw = window.sessionStorage.getItem(sessionStorageKey(scope, gameId));
    if (!raw) return null;
    return sanitizeStoredRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writeSessionWatchProgress(
  record: WatchProgressRecord,
  scope: string = resolveWatchViewerScope(),
): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(sessionStorageKey(scope, record.gameId), JSON.stringify(record));
  } catch {
    // Blocked or full storage must never interrupt playback.
  }
}

export function readAllLocalWatchProgress(
  scope: string = resolveWatchViewerScope(),
): Record<string, WatchProgressRecord> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(localStorageKey(scope));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, WatchProgressRecord> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const sanitized = sanitizeStoredRecord(value);
      if (sanitized && sanitized.gameId === key) {
        out[key] = sanitized;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function readLocalWatchProgress(
  gameId: string,
  scope: string = resolveWatchViewerScope(),
): WatchProgressRecord | null {
  if (!isValidWatchGameId(gameId)) return null;
  return readAllLocalWatchProgress(scope)[gameId] ?? null;
}

export function writeLocalWatchProgress(
  record: WatchProgressRecord,
  scope: string = resolveWatchViewerScope(),
): void {
  if (typeof window === "undefined") return;
  try {
    const current = readAllLocalWatchProgress(scope);
    const existing = current[record.gameId];
    if (existing && existing.updatedAtMs > record.updatedAtMs) {
      return;
    }
    current[record.gameId] = record;
    const entries = Object.entries(current);
    if (entries.length > MAX_LOCAL_ENTRIES) {
      entries.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
      const trimmed: Record<string, WatchProgressRecord> = {};
      for (const [key, value] of entries.slice(0, MAX_LOCAL_ENTRIES)) {
        trimmed[key] = value;
      }
      window.localStorage.setItem(localStorageKey(scope), JSON.stringify(trimmed));
    } else {
      window.localStorage.setItem(localStorageKey(scope), JSON.stringify(current));
    }
    window.dispatchEvent(new Event(LOCAL_CHANGED_EVENT));
  } catch {
    // Blocked or full storage must never interrupt playback.
  }
}

export function subscribeLocalWatchProgress(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(LOCAL_KEY_PREFIX)) {
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(LOCAL_CHANGED_EVENT, listener);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(LOCAL_CHANGED_EVENT, listener);
  };
}

export function mergeWatchProgressRecords(
  local: WatchProgressRecord | null,
  server: WatchProgressRecord | null,
): WatchProgressRecord | null {
  if (!local) return server;
  if (!server) return local;
  return server.updatedAtMs > local.updatedAtMs ? server : local;
}

export type InitialWatchResumeDecision =
  | { kind: "explicit" }
  | { kind: "session"; record: WatchProgressRecord }
  | { kind: "singleton"; record: WatchProgressRecord }
  | { kind: "live_edge"; preferredAudience: WatchAudience | null }
  | { kind: "beginning"; preferredAudience: WatchAudience | null };

/**
 * Resolves initial playback position using strict priority:
 *   explicit URL/deep-link > tab sessionStorage > singleton (localStorage <-> server LWW)
 *
 * Rules:
 * - Completed replays reset to the beginning (0:00) on fresh open.
 * - Live games on same-tab reload always restore the tab's session spot.
 * - Live games on fresh visit rejoin live edge if previously `followingLive`,
 *   or resume spoiler-safe at the saved spot if previously paused/rewound behind live.
 */
export function resolveInitialWatchTarget(input: {
  explicitLink: boolean;
  session: WatchProgressRecord | null;
  local: WatchProgressRecord | null;
  server: WatchProgressRecord | null;
  live: boolean;
}): InitialWatchResumeDecision {
  if (input.explicitLink) {
    return { kind: "explicit" };
  }

  if (input.session) {
    if (!input.live && input.session.completed) {
      return { kind: "beginning", preferredAudience: input.session.audience };
    }
    if (input.session.cueKey || input.session.cursor !== null || input.session.canonicalSequence !== null) {
      return { kind: "session", record: input.session };
    }
  }

  const singleton = mergeWatchProgressRecords(input.local, input.server);
  if (!singleton) {
    return input.live
      ? { kind: "live_edge", preferredAudience: null }
      : { kind: "beginning", preferredAudience: null };
  }

  if (!input.live && singleton.completed) {
    return { kind: "beginning", preferredAudience: singleton.audience };
  }

  if (input.live && singleton.followingLive) {
    return { kind: "live_edge", preferredAudience: singleton.audience };
  }

  if (singleton.cueKey || singleton.cursor !== null || singleton.canonicalSequence !== null) {
    return { kind: "singleton", record: singleton };
  }

  return input.live
    ? { kind: "live_edge", preferredAudience: singleton.audience }
    : { kind: "beginning", preferredAudience: singleton.audience };
}

export interface ComputeWatchProgressSnapshotInput {
  gameId: string;
  gameKind: WatchGameKind;
  cueKey: string | null;
  elapsedMs: number;
  canonicalSequence: number | null;
  cursor: number | null;
  audience: WatchAudience | null;
  cueIndex: number;
  cueCount: number;
  frame: number;
  frameCount: number;
  totalDurationMs: number;
  waitingAtTail: boolean;
  /** True only when the episode is canonically terminal (not live, suspended, or visually paused). */
  canComplete?: boolean;
  live: boolean;
  followingLive: boolean;
  hasUserSeeked: boolean;
  nowMs: number;
}

export function computeWatchProgressUpdate(
  input: ComputeWatchProgressSnapshotInput,
): WatchProgressRecord | null {
  if (!isValidWatchGameId(input.gameId)) return null;
  const elapsedMs = clampWatchElapsedMs(input.elapsedMs);
  const progressRatio =
    input.frameCount > 1
      ? clampWatchRatio(input.frame / (input.frameCount - 1))
      : input.cueCount > 1
        ? clampWatchRatio(input.cueIndex / (input.cueCount - 1))
        : 0;

  // Replay completion dead zone: mark completed and clear resume pointer so
  // reopening starts cleanly from the beginning while cards show 100% watched.
  // Never complete non-terminal episodes (live, suspended, or visually paused).
  const canComplete = input.canComplete ?? !input.live;
  const reachedReplayEnd =
    canComplete
    && !input.live
    && input.cueCount > 0
    && (
      input.waitingAtTail
      || (input.totalDurationMs >= 20_000 && progressRatio >= WATCH_COMPLETION_RATIO)
    );

  if (reachedReplayEnd) {
    return {
      gameId: input.gameId,
      gameKind: input.gameKind,
      cueKey: null,
      elapsedMs: 0,
      canonicalSequence: null,
      cursor: null,
      audience: input.audience,
      progressRatio: 1,
      completed: true,
      followingLive: false,
      updatedAtMs: input.nowMs,
    };
  }

  if (!input.cueKey) return null;

  // Start dead zone: avoid saving "resume at 0:02" on accidental opens.
  if (
    !input.live
    && !input.hasUserSeeked
    && input.cueIndex === 0
    && elapsedMs < WATCH_START_DEAD_ZONE_MS
  ) {
    return null;
  }

  return {
    gameId: input.gameId,
    gameKind: input.gameKind,
    cueKey: input.cueKey,
    elapsedMs,
    canonicalSequence: input.canonicalSequence,
    cursor: input.cursor,
    audience: input.audience,
    progressRatio,
    completed: false,
    followingLive: input.live && input.followingLive,
    updatedAtMs: input.nowMs,
  };
}

function buildAuthHeaders(includeAuth: boolean, tokenOverride?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (includeAuth) {
    const token = tokenOverride !== undefined ? tokenOverride : getAuthToken();
    if (token && hasAuthenticatedWatchSession(token)) {
      headers.Authorization = `Bearer ${token}`;
    }
  }
  return headers;
}

export async function fetchServerWatchProgress(
  gameId: string,
  signal?: AbortSignal,
  tokenOverride?: string | null,
): Promise<WatchProgressRecord | null> {
  const token = tokenOverride !== undefined ? tokenOverride : getAuthToken();
  if (!isValidWatchGameId(gameId) || !hasAuthenticatedWatchSession(token)) return null;
  if (!token) return null;
  try {
    const res = await fetch(resolveApiUrl(`/api/watch/progress/${encodeURIComponent(gameId)}`), {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { progress?: unknown };
    return sanitizeStoredRecord(data.progress);
  } catch {
    return null;
  }
}

export async function saveServerWatchProgress(
  record: WatchProgressRecord,
  options: { keepalive?: boolean; tokenOverride?: string | null } = {},
): Promise<void> {
  const token = options.tokenOverride !== undefined ? options.tokenOverride : getAuthToken();
  if (!hasAuthenticatedWatchSession(token) || !token) return;
  try {
    await fetch(resolveApiUrl(`/api/watch/progress/${encodeURIComponent(record.gameId)}`), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(record),
      keepalive: options.keepalive ?? false,
    });
  } catch {
    // Best-effort sync; local storage already holds the position.
  }
}

export type WatchProgressBatchFetchResult =
  | { ok: true; items: Record<string, WatchProgressCardSummary> }
  | { ok: false; retryable: boolean; status?: number; retryAfterMs?: number };

const MAX_RETRY_AFTER_MS = 120_000;

export function parseRetryAfterMs(headerValue: string | null, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, seconds * 1_000);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, dateMs - nowMs));
  }
  return undefined;
}

export async function fetchServerWatchProgressBatchResult(
  gameIds: readonly string[],
  signal?: AbortSignal,
  tokenOverride?: string | null,
): Promise<WatchProgressBatchFetchResult> {
  const token = tokenOverride !== undefined ? tokenOverride : getAuthToken();
  if (!token || !hasAuthenticatedWatchSession(token)) return { ok: false, retryable: false };
  const uniqueIds = [...new Set(gameIds.filter(isValidWatchGameId))].slice(0, WATCH_PROGRESS_BATCH_LIMIT);
  if (uniqueIds.length === 0) return { ok: true, items: {} };
  try {
    const res = await fetch(resolveApiUrl("/api/watch/progress/batch"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ gameIds: uniqueIds }),
      cache: "no-store",
      signal,
    });
    if (!res.ok) {
      const retryAfterMs = parseRetryAfterMs(res.headers.get("Retry-After"));
      const retryable = res.status === 429 || res.status >= 500;
      return {
        ok: false,
        retryable,
        status: res.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    const data = (await res.json()) as { items?: Record<string, unknown> };
    const out: Record<string, WatchProgressCardSummary> = {};
    if (data.items && typeof data.items === "object") {
      for (const [id, raw] of Object.entries(data.items)) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        if (typeof item.updatedAtMs !== "number" || !Number.isFinite(item.updatedAtMs)) continue;
        const completed = item.completed === true;
        out[id] = {
          gameId: id,
          progressRatio: completed ? 1 : clampWatchRatio(typeof item.progressRatio === "number" ? item.progressRatio : 0),
          completed,
          audience: isValidWatchAudience(item.audience) ? item.audience : null,
          updatedAtMs: Math.round(item.updatedAtMs),
        };
      }
    }
    return { ok: true, items: out };
  } catch {
    return { ok: false, retryable: !signal?.aborted };
  }
}

export async function fetchServerWatchProgressBatch(
  gameIds: readonly string[],
  signal?: AbortSignal,
): Promise<Record<string, WatchProgressCardSummary>> {
  const result = await fetchServerWatchProgressBatchResult(gameIds, signal);
  return result.ok ? result.items : {};
}

export async function sendWatchView(
  payload: WatchViewInput,
  options: { tokenOverride?: string | null } = {},
): Promise<void> {
  try {
    await fetch(resolveApiUrl("/api/watch/view"), {
      method: "POST",
      headers: buildAuthHeaders(true, options.tokenOverride),
      body: JSON.stringify(payload),
      keepalive: true,
    });
  } catch {
    // Best-effort view ping must never disrupt playback.
  }
}

export async function sendWatchMomentReaction(
  payload: WatchMomentReactionInput,
  options: { keepalive?: boolean; tokenOverride?: string | null } = {},
): Promise<void> {
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token = options.tokenOverride !== undefined ? options.tokenOverride : getAuthToken();
    if (token && hasAuthenticatedWatchSession(token)) {
      headers.Authorization = `Bearer ${token}`;
    }
    await fetch(resolveApiUrl("/api/watch/moment-reaction"), {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      keepalive: options.keepalive ?? true,
    });
  } catch {
    // Best-effort reaction capture must never disrupt playback.
  }
}
