/**
 * Shared contract for replay/live watch progress, view counting, and moment reactions.
 *
 * Used by both `@influence/api` (zero-DB DynamoDB hot store + Postgres flush) and
 * `@influence/web` (sessionStorage -> localStorage -> server resume + card progress bars).
 */

export type WatchGameKind = "influence" | "werewolf";
export type WatchAudience = "mystery" | "omniscient";
export type WatchMomentSentiment = "up" | "down";
export type WatchMomentActivePart = "opening" | "thinking" | "speech" | "scene";
export type WatchPlaybackMode = "live" | "replay";

export const WATCH_START_DEAD_ZONE_MS = 5_000;
export const WATCH_COMPLETION_RATIO = 0.95;
export const WATCH_VIEW_MIN_ACTIVE_SECONDS = 15;
export const WATCH_VIEW_SHORT_MIN_SECONDS = 3;
export const WATCH_VIEW_SHORT_RATIO = 0.5;
export const WATCH_MAX_TAPS_PER_CUE = 10;
export const WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME = 50;
export const WATCH_PROGRESS_BATCH_LIMIT = 100;
export const WATCH_MAX_CUE_KEY_LENGTH = 512;

export const WATCH_GAME_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
export const WATCH_CLIENT_SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
export const WATCH_MAX_CLIENT_SEQ = 1_000_000;
export const WATCH_MAX_TRACKED_REACTION_SESSIONS = 16;

export interface WatchProgressRecord {
  gameId: string;
  gameKind: WatchGameKind;
  cueKey: string | null;
  elapsedMs: number;
  canonicalSequence: number | null;
  cursor: number | null;
  audience: WatchAudience | null;
  progressRatio: number;
  completed: boolean;
  followingLive: boolean;
  updatedAtMs: number;
}

export interface WatchProgressCardSummary {
  gameId: string;
  progressRatio: number;
  completed: boolean;
  audience: WatchAudience | null;
  updatedAtMs: number;
}

export interface WatchViewInput {
  gameId: string;
  gameKind: WatchGameKind;
  activeSeconds: number;
  totalDurationSeconds?: number | null;
  playbackMode: WatchPlaybackMode;
}

export interface WatchMomentReactionInput {
  gameId: string;
  gameKind: WatchGameKind;
  cueKey: string;
  previousCueKey?: string | null;
  sentiment: WatchMomentSentiment;
  tapCount: number;
  elapsedMs: number;
  cueDurationMs?: number | null;
  activePart: WatchMomentActivePart;
  audience?: WatchAudience | null;
  playbackMode: WatchPlaybackMode;
  clientSessionId?: string | null;
  clientSeq?: number | null;
  clientRunId?: number | null;
  clientRunTapCount?: number | null;
}

export interface WatchReactionSessionCursor {
  seq: number;
  runId: number | null;
  runCount: number;
  runSentiment: WatchMomentSentiment;
}

export type WatchReactionSessionMap = Record<string, WatchReactionSessionCursor>;

export function parseReactionSessionsJson(raw: string | null | undefined): WatchReactionSessionMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: WatchReactionSessionMap = {};
    for (const [sessionId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!WATCH_CLIENT_SESSION_ID_PATTERN.test(sessionId)) continue;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const seq = obj.seq;
      const runId = obj.runId;
      const runCount = obj.runCount;
      const runSentiment = obj.runSentiment;
      if (
        typeof seq !== "number"
        || !Number.isInteger(seq)
        || seq < 1
        || seq > WATCH_MAX_CLIENT_SEQ
        || (runId !== null && runId !== undefined && (typeof runId !== "number" || !Number.isInteger(runId) || runId < 1 || runId > WATCH_MAX_CLIENT_SEQ))
        || typeof runCount !== "number"
        || !Number.isInteger(runCount)
        || runCount < 0
        || runCount > WATCH_MAX_TAPS_PER_CUE
        || !isValidWatchSentiment(runSentiment)
      ) {
        continue;
      }
      out[sessionId] = {
        seq,
        runId: typeof runId === "number" ? runId : null,
        runCount,
        runSentiment,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function serializeReactionSessionsJson(sessions: WatchReactionSessionMap): string | null {
  const entries = Object.entries(sessions);
  if (entries.length === 0) return null;
  const trimmed = entries.slice(-WATCH_MAX_TRACKED_REACTION_SESSIONS);
  return JSON.stringify(Object.fromEntries(trimmed));
}

/**
 * Applies a moment-reaction write with bounded per-session sequence fencing and
 * idempotent cumulative run-count reconciliation so out-of-order teardown bursts
 * (both same-sentiment and opposite-sentiment), retries, and interleaved browser
 * tabs converge to the exact intended sentiment and tap count.
 */
export function reconcileReactionSessionWrite(
  existing: {
    sentiment: WatchMomentSentiment;
    tapCount: number;
    sessions: WatchReactionSessionMap;
  } | null,
  incoming: {
    sentiment: WatchMomentSentiment;
    tapCount: number;
    clientSessionId: string | null;
    clientSeq: number | null;
    clientRunId: number | null;
    clientRunTapCount: number | null;
  },
): {
  ignored: boolean;
  sentiment: WatchMomentSentiment;
  tapCount: number;
  sessions: WatchReactionSessionMap;
} {
  const sessions: WatchReactionSessionMap = { ...(existing?.sessions ?? {}) };
  const sessionId = incoming.clientSessionId;
  const seq = incoming.clientSeq;
  const prevSession = sessionId ? sessions[sessionId] : undefined;

  if (existing && sessionId !== null && seq !== null && prevSession && seq <= prevSession.seq) {
    return {
      ignored: true,
      sentiment: existing.sentiment,
      tapCount: existing.tapCount,
      sessions,
    };
  }

  let nextTapCount: number;
  if (sessionId !== null && seq !== null && incoming.clientRunTapCount !== null) {
    const runTapCount = Math.max(1, Math.min(WATCH_MAX_TAPS_PER_CUE, Math.round(incoming.clientRunTapCount)));
    const continuingSameRun = Boolean(
      prevSession
      && prevSession.runId !== null
      && prevSession.runId === incoming.clientRunId
      && prevSession.runSentiment === incoming.sentiment,
    );
    const flippedInSameSession = Boolean(
      (prevSession
        && prevSession.runId !== null
        && incoming.clientRunId !== null
        && prevSession.runId !== incoming.clientRunId)
      || (!prevSession && incoming.clientRunId !== null && incoming.clientRunId > 1),
    );

    if (continuingSameRun && prevSession) {
      const delta = Math.max(0, runTapCount - prevSession.runCount);
      if (existing && existing.sentiment === incoming.sentiment) {
        nextTapCount = Math.min(WATCH_MAX_TAPS_PER_CUE, existing.tapCount + delta);
      } else {
        // Another session flipped the aggregate sentiment away since prevSession; start the
        // restored sentiment with only the unseen new taps (never restoring pre-flip taps).
        nextTapCount = Math.max(1, Math.min(WATCH_MAX_TAPS_PER_CUE, delta));
      }
    } else if (flippedInSameSession) {
      // A sentiment change occurred within this session before this run (either tracked
      // by prevSession.runId or established by a first-observed clientRunId > 1), so
      // this run starts cleanly from zero.
      nextTapCount = runTapCount;
    } else if (existing && existing.sentiment === incoming.sentiment) {
      nextTapCount = Math.min(WATCH_MAX_TAPS_PER_CUE, existing.tapCount + runTapCount);
    } else {
      nextTapCount = runTapCount;
    }

    // Delete before re-inserting so Object.entries preserves LRU recency order.
    delete sessions[sessionId];
    sessions[sessionId] = {
      seq,
      runId: incoming.clientRunId,
      runCount: runTapCount,
      runSentiment: incoming.sentiment,
    };
  } else {
    nextTapCount = existing && existing.sentiment === incoming.sentiment
      ? Math.min(WATCH_MAX_TAPS_PER_CUE, existing.tapCount + incoming.tapCount)
      : Math.min(WATCH_MAX_TAPS_PER_CUE, incoming.tapCount);
    if (sessionId !== null && seq !== null) {
      delete sessions[sessionId];
      sessions[sessionId] = {
        seq,
        runId: null,
        runCount: nextTapCount,
        runSentiment: incoming.sentiment,
      };
    }
  }

  const keys = Object.keys(sessions);
  if (keys.length > WATCH_MAX_TRACKED_REACTION_SESSIONS) {
    for (const staleKey of keys.slice(0, keys.length - WATCH_MAX_TRACKED_REACTION_SESSIONS)) {
      delete sessions[staleKey];
    }
  }

  return {
    ignored: false,
    sentiment: incoming.sentiment,
    tapCount: nextTapCount,
    sessions,
  };
}

export function isValidWatchGameId(value: unknown): value is string {
  return typeof value === "string" && WATCH_GAME_ID_PATTERN.test(value);
}

export function isValidWatchGameKind(value: unknown): value is WatchGameKind {
  return value === "influence" || value === "werewolf";
}

export function isValidWatchAudience(value: unknown): value is WatchAudience {
  return value === "mystery" || value === "omniscient";
}

export function isValidWatchSentiment(value: unknown): value is WatchMomentSentiment {
  return value === "up" || value === "down";
}

export function isValidWatchActivePart(value: unknown): value is WatchMomentActivePart {
  return value === "opening" || value === "thinking" || value === "speech" || value === "scene";
}

export function isValidWatchPlaybackMode(value: unknown): value is WatchPlaybackMode {
  return value === "live" || value === "replay";
}

export function isValidWatchCueKey(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.length <= WATCH_MAX_CUE_KEY_LENGTH
    && !/[\x00-\x1f]/.test(value)
  );
}

export function clampWatchRatio(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function clampWatchElapsedMs(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(86_400_000, Math.round(value)));
}

/**
 * Active-playback seconds required to count a YouTube-style view.
 * Standard episodes require 15s of real active playback; very short clips
 * require 50% of their duration (minimum 3s).
 */
export function requiredActiveSecondsForView(totalDurationSeconds?: number | null): number {
  if (
    typeof totalDurationSeconds === "number"
    && Number.isFinite(totalDurationSeconds)
    && totalDurationSeconds > 0
    && totalDurationSeconds < WATCH_VIEW_MIN_ACTIVE_SECONDS / WATCH_VIEW_SHORT_RATIO
  ) {
    return Math.min(
      WATCH_VIEW_MIN_ACTIVE_SECONDS,
      Math.max(WATCH_VIEW_SHORT_MIN_SECONDS, totalDurationSeconds * WATCH_VIEW_SHORT_RATIO),
    );
  }
  return WATCH_VIEW_MIN_ACTIVE_SECONDS;
}

export function parseWatchProgressPayload(
  gameId: string,
  raw: unknown,
  fallbackNowMs: number,
): WatchProgressRecord | null {
  if (!isValidWatchGameId(gameId) || !raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const body = raw as Record<string, unknown>;
  if (!isValidWatchGameKind(body.gameKind)) return null;
  const completed = body.completed === true;
  const followingLive = body.followingLive === true;
  let cueKey: string | null = null;
  if (body.cueKey !== null && body.cueKey !== undefined) {
    if (!isValidWatchCueKey(body.cueKey)) return null;
    cueKey = body.cueKey;
  }

  const elapsedMs = typeof body.elapsedMs === "number" && Number.isFinite(body.elapsedMs)
    ? clampWatchElapsedMs(body.elapsedMs)
    : 0;

  let canonicalSequence: number | null = null;
  if (body.canonicalSequence !== null && body.canonicalSequence !== undefined) {
    if (
      typeof body.canonicalSequence !== "number"
      || !Number.isInteger(body.canonicalSequence)
      || body.canonicalSequence < 0
      || body.canonicalSequence > 1_000_000_000
    ) {
      return null;
    }
    canonicalSequence = body.canonicalSequence;
  }

  let cursor: number | null = null;
  if (body.cursor !== null && body.cursor !== undefined) {
    if (
      typeof body.cursor !== "number"
      || !Number.isInteger(body.cursor)
      || body.cursor < 0
      || body.cursor > 1_000_000_000
    ) {
      return null;
    }
    cursor = body.cursor;
  }

  let audience: WatchAudience | null = null;
  if (body.audience !== null && body.audience !== undefined) {
    if (!isValidWatchAudience(body.audience)) return null;
    audience = body.audience;
  }

  const progressRatio = completed
    ? 1
    : typeof body.progressRatio === "number" && Number.isFinite(body.progressRatio)
      ? clampWatchRatio(body.progressRatio)
      : 0;

  const rawUpdatedAtMs =
    typeof body.updatedAtMs === "number" && Number.isFinite(body.updatedAtMs)
      ? Math.round(body.updatedAtMs)
      : fallbackNowMs;
  // Bound clock skew to +/- 5 minutes around server time to prevent rogue future timestamps locking LWW.
  const maxAllowedMs = fallbackNowMs + 5 * 60 * 1000;
  const minAllowedMs = 1_577_836_800_000; // 2020-01-01T00:00:00Z
  const updatedAtMs = Math.max(minAllowedMs, Math.min(maxAllowedMs, rawUpdatedAtMs));

  return {
    gameId,
    gameKind: body.gameKind,
    cueKey: completed ? null : cueKey,
    elapsedMs: completed ? 0 : elapsedMs,
    canonicalSequence: completed ? null : canonicalSequence,
    cursor: completed ? null : cursor,
    audience,
    progressRatio,
    completed,
    followingLive: completed ? false : followingLive,
    updatedAtMs,
  };
}

export function parseWatchViewPayload(raw: unknown): WatchViewInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (!isValidWatchGameId(body.gameId) || !isValidWatchGameKind(body.gameKind)) return null;
  if (!isValidWatchPlaybackMode(body.playbackMode)) return null;
  if (typeof body.activeSeconds !== "number" || !Number.isFinite(body.activeSeconds) || body.activeSeconds < 0) {
    return null;
  }
  let totalDurationSeconds: number | null = null;
  if (body.totalDurationSeconds !== null && body.totalDurationSeconds !== undefined) {
    if (
      typeof body.totalDurationSeconds !== "number"
      || !Number.isFinite(body.totalDurationSeconds)
      || body.totalDurationSeconds < 0
      || body.totalDurationSeconds > 86_400
    ) {
      return null;
    }
    totalDurationSeconds = body.totalDurationSeconds;
  }
  return {
    gameId: body.gameId,
    gameKind: body.gameKind,
    activeSeconds: Math.min(86_400, body.activeSeconds),
    totalDurationSeconds,
    playbackMode: body.playbackMode,
  };
}

export function parseWatchMomentReactionPayload(raw: unknown): WatchMomentReactionInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (!isValidWatchGameId(body.gameId) || !isValidWatchGameKind(body.gameKind)) return null;
  if (!isValidWatchCueKey(body.cueKey)) return null;
  if (!isValidWatchSentiment(body.sentiment)) return null;
  if (!isValidWatchActivePart(body.activePart)) return null;
  if (!isValidWatchPlaybackMode(body.playbackMode)) return null;

  let previousCueKey: string | null = null;
  if (body.previousCueKey !== null && body.previousCueKey !== undefined) {
    if (!isValidWatchCueKey(body.previousCueKey)) return null;
    previousCueKey = body.previousCueKey;
  }

  let audience: WatchAudience | null = null;
  if (body.audience !== null && body.audience !== undefined) {
    if (!isValidWatchAudience(body.audience)) return null;
    audience = body.audience;
  }

  if (
    typeof body.tapCount !== "number"
    || !Number.isInteger(body.tapCount)
    || body.tapCount < 1
  ) {
    return null;
  }
  const tapCount = Math.min(WATCH_MAX_TAPS_PER_CUE, body.tapCount);

  if (typeof body.elapsedMs !== "number" || !Number.isFinite(body.elapsedMs) || body.elapsedMs < 0) {
    return null;
  }
  const elapsedMs = clampWatchElapsedMs(body.elapsedMs);

  let cueDurationMs: number | null = null;
  if (body.cueDurationMs !== null && body.cueDurationMs !== undefined) {
    if (
      typeof body.cueDurationMs !== "number"
      || !Number.isFinite(body.cueDurationMs)
      || body.cueDurationMs < 0
      || body.cueDurationMs > 86_400_000
    ) {
      return null;
    }
    cueDurationMs = Math.round(body.cueDurationMs);
  }

  let clientSessionId: string | null = null;
  let clientSeq: number | null = null;
  let clientRunId: number | null = null;
  let clientRunTapCount: number | null = null;
  const hasSessionId = body.clientSessionId !== null && body.clientSessionId !== undefined;
  const hasClientSeq = body.clientSeq !== null && body.clientSeq !== undefined;
  const hasRunId = body.clientRunId !== null && body.clientRunId !== undefined;
  const hasRunTapCount = body.clientRunTapCount !== null && body.clientRunTapCount !== undefined;
  if (hasSessionId !== hasClientSeq) {
    return null;
  }
  if (hasRunId !== hasRunTapCount) {
    return null;
  }
  if ((hasRunId || hasRunTapCount) && !hasSessionId) {
    return null;
  }
  if (hasSessionId && hasClientSeq) {
    if (typeof body.clientSessionId !== "string" || !WATCH_CLIENT_SESSION_ID_PATTERN.test(body.clientSessionId)) {
      return null;
    }
    if (
      typeof body.clientSeq !== "number"
      || !Number.isInteger(body.clientSeq)
      || body.clientSeq < 1
      || body.clientSeq > WATCH_MAX_CLIENT_SEQ
    ) {
      return null;
    }
    clientSessionId = body.clientSessionId;
    clientSeq = body.clientSeq;
  }
  if (hasRunId && hasRunTapCount) {
    if (
      typeof body.clientRunId !== "number"
      || !Number.isInteger(body.clientRunId)
      || body.clientRunId < 1
      || body.clientRunId > WATCH_MAX_CLIENT_SEQ
    ) {
      return null;
    }
    if (
      typeof body.clientRunTapCount !== "number"
      || !Number.isInteger(body.clientRunTapCount)
      || body.clientRunTapCount < 1
    ) {
      return null;
    }
    const clampedRunTapCount = Math.min(WATCH_MAX_TAPS_PER_CUE, body.clientRunTapCount);
    if (clampedRunTapCount < tapCount) {
      return null;
    }
    clientRunId = body.clientRunId;
    clientRunTapCount = clampedRunTapCount;
  }

  return {
    gameId: body.gameId,
    gameKind: body.gameKind,
    cueKey: body.cueKey,
    previousCueKey,
    sentiment: body.sentiment,
    tapCount,
    elapsedMs,
    cueDurationMs,
    activePart: body.activePart,
    audience,
    playbackMode: body.playbackMode,
    ...(clientSessionId !== null && clientSeq !== null ? { clientSessionId, clientSeq } : {}),
    ...(clientRunId !== null && clientRunTapCount !== null ? { clientRunId, clientRunTapCount } : {}),
  };
}
