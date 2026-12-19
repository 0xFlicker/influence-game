import { createHash, createHmac } from "node:crypto";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import {
  WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME,
  parseReactionSessionsJson,
  reconcileReactionSessionWrite,
  requiredActiveSecondsForView,
  serializeReactionSessionsJson,
  type WatchGameKind,
  type WatchMomentReactionInput,
  type WatchMomentSentiment,
  type WatchProgressCardSummary,
  type WatchProgressRecord,
  type WatchViewInput,
} from "@influence/engine/watch-tracking";
import { schema, type DrizzleDB } from "../db/index.js";
import {
  resolveCloudWatchStateTransport,
  WatchBudgetExceededError,
  WatchReactionCapExceededError,
  WatchUserDeletedError,
  type CloudWatchGameStats,
  type CloudWatchStateTransport,
} from "../lib/aws-dynamodb-watch-state.js";
import { enqueueAsyncJobIfConfigured } from "./cloud-job-dispatcher.js";
import {
  readCompletedGameEntryMetadataProjection,
  readPublicNonCompletedGameEntryProjection,
  type PublicProjectionStore,
} from "./public-read-projections.js";

const AUTOMATED_UA_PATTERN =
  /(?:bot\b|crawler|spider|slurp|bingpreview|facebookexternalhit|whatsapp|headlesschrome|lighthouse|pingdom|uptime|pagespeed|gtmetrix|curl\/|wget\/|python-requests|go-http-client|axios\/|node-fetch|undici)/i;

const STAFF_ROLES = new Set(["admin", "sysop", "producer"]);

export interface WatchGameStatsSummary {
  viewCount: number;
  upReactionCount: number;
  downReactionCount: number;
}

export interface WatchViewerIdentity {
  userId: string | null;
  roles: readonly string[];
  clientIp: string;
  userAgent: string;
}

export function isAutomatedWatchUserAgent(userAgent: string): boolean {
  const trimmed = userAgent.trim();
  if (!trimmed) return true;
  return AUTOMATED_UA_PATTERN.test(trimmed);
}

export function isStaffWatchRoles(roles: readonly string[]): boolean {
  return roles.some((role) => STAFF_ROLES.has(role));
}

function resolveWatchHmacKey(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.HOUSE_WATCH_HMAC_SECRET?.trim();
  if (explicit) return explicit;
  const jwtSecret = env.JWT_SECRET?.trim();
  if (jwtSecret) return `house:watch:v1:${jwtSecret}`;
  return "house:watch:v1:local-dev-secret";
}

export function utcDayBucket(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function computeCueHash(cueKey: string): string {
  return createHash("sha256").update(cueKey).digest("hex").slice(0, 24);
}

export function computeViewDedupeKey(
  viewer: Pick<WatchViewerIdentity, "userId" | "clientIp">,
  gameId: string,
  nowMs: number,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const day = utcDayBucket(nowMs);
  const secret = resolveWatchHmacKey(env);
  if (viewer.userId) {
    const digest = createHmac("sha256", secret)
      .update(`view:user:${day}:${gameId}:${viewer.userId}`)
      .digest("hex")
      .slice(0, 32);
    return `u:${day}:${digest}`;
  }
  // Key anonymous deduplication solely on trusted edge IP (never attacker-rotatable User-Agent).
  const normalizedIp = viewer.clientIp.trim().slice(0, 128) || "unknown";
  const digest = createHmac("sha256", secret)
    .update(`view:anon:${day}:${gameId}:${normalizedIp}`)
    .digest("hex")
    .slice(0, 32);
  return `a:${day}:${digest}`;
}

export function computeReactionViewerKeyHash(
  viewer: Pick<WatchViewerIdentity, "userId" | "clientIp">,
  gameId: string,
  nowMs: number,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const secret = resolveWatchHmacKey(env);
  if (viewer.userId) {
    return createHmac("sha256", secret)
      .update(`reaction:user:${gameId}:${viewer.userId}`)
      .digest("hex")
      .slice(0, 32);
  }
  // Key anonymous reaction identity & 50-cue cap solely on trusted edge IP (never rotatable User-Agent).
  const day = utcDayBucket(nowMs);
  const normalizedIp = viewer.clientIp.trim().slice(0, 128) || "unknown";
  return createHmac("sha256", secret)
    .update(`reaction:anon:${day}:${gameId}:${normalizedIp}`)
    .digest("hex")
    .slice(0, 32);
}

const VERIFIED_WATCH_GAME_TTL_MS = 10 * 60_000;
const MAX_VERIFIED_WATCH_GAMES = 2_048;
const verifiedWatchGames = new Map<string, { gameKind: WatchGameKind; expiresAt: number }>();

export function clearVerifiedWatchGameCacheForTests(): void {
  verifiedWatchGames.clear();
}

function rememberVerifiedWatchGame(gameId: string, gameKind: WatchGameKind, nowMs: number): void {
  if (verifiedWatchGames.size >= MAX_VERIFIED_WATCH_GAMES) {
    for (const [key, entry] of verifiedWatchGames) {
      if (entry.expiresAt <= nowMs) verifiedWatchGames.delete(key);
    }
    while (verifiedWatchGames.size >= MAX_VERIFIED_WATCH_GAMES) {
      const oldest = verifiedWatchGames.keys().next().value as string | undefined;
      if (!oldest) break;
      verifiedWatchGames.delete(oldest);
    }
  }
  verifiedWatchGames.set(gameId, { gameKind, expiresAt: nowMs + VERIFIED_WATCH_GAME_TTL_MS });
}

export interface WatchGameValidationOptions {
  nowMs?: number;
  isDatabaseWarm?: () => boolean;
  projectionStore?: PublicProjectionStore;
}

/**
 * Records a durable zero-DB DynamoDB eligibility marker (`GAME_ELIGIBLE#<id>`)
 * when a live/non-completed game starts or is served, so cold Lambda instances
 * can accept `/api/watch/*` writes for in-progress and suspended games without
 * waking Aurora or risking forged-ID writes.
 */
export async function registerWatchableGameBestEffort(
  gameId: string,
  gameKind: WatchGameKind,
  options: { nowMs?: number; transport?: CloudWatchStateTransport | null } = {},
): Promise<void> {
  const nowMs = options.nowMs ?? Date.now();
  const cached = verifiedWatchGames.get(gameId);
  if (cached && cached.gameKind === gameKind && cached.expiresAt - nowMs > VERIFIED_WATCH_GAME_TTL_MS / 2) {
    return;
  }
  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (!transport?.markWatchableGame) return;
  try {
    await transport.markWatchableGame(gameId, gameKind, nowMs);
    rememberVerifiedWatchGame(gameId, gameKind, nowMs);
  } catch (error) {
    console.warn(
      "[watch-tracking] Best-effort watchable game marker write failed:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Verifies that `gameId` refers to an existing House game of `gameKind` before
 * creating any cloud DynamoDB watch-state rows:
 * 1. Positive in-memory LRU cache hit (0 S3, 0 DDB, 0 DB).
 * 2. Zero-DB S3 public game projection lookup (0 DB — completed/waiting/cancelled replays).
 * 3. Zero-DB DynamoDB `GAME_ELIGIBLE#<gameId>` marker lookup (0 DB — live & suspended
 *    games served on any Lambda instance).
 * 4. Warm-only Postgres PK lookup (fallback when Aurora is already warm on this instance;
 *    backfills the DynamoDB eligibility marker when found).
 */
export async function verifyWatchableGame(
  db: DrizzleDB,
  gameId: string,
  gameKind: WatchGameKind,
  options: WatchGameValidationOptions & { transport?: CloudWatchStateTransport | null } = {},
): Promise<boolean> {
  const nowMs = options.nowMs ?? Date.now();
  const cached = verifiedWatchGames.get(gameId);
  if (cached && cached.expiresAt > nowMs) {
    return cached.gameKind === gameKind;
  }

  const storeOpt = options.projectionStore ? { store: options.projectionStore } : {};
  const projected =
    (await readCompletedGameEntryMetadataProjection(gameId, storeOpt))
    ?? (await readPublicNonCompletedGameEntryProjection(gameId, storeOpt));
  if (projected && projected.id === gameId && projected.gameKind === gameKind) {
    rememberVerifiedWatchGame(gameId, gameKind, nowMs);
    return true;
  }

  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (transport?.isWatchableGameMarked) {
    const marked = await transport.isWatchableGameMarked(gameId, gameKind);
    if (marked) {
      rememberVerifiedWatchGame(gameId, gameKind, nowMs);
      return true;
    }
  }

  if (options.isDatabaseWarm && !options.isDatabaseWarm()) {
    return false;
  }

  const [game] = await db
    .select({ id: schema.games.id, gameKind: schema.games.gameKind })
    .from(schema.games)
    .where(and(eq(schema.games.id, gameId), eq(schema.games.gameKind, gameKind)))
    .limit(1);
  if (!game) {
    return false;
  }
  rememberVerifiedWatchGame(gameId, gameKind, nowMs);
  if (transport?.markWatchableGame) {
    void transport.markWatchableGame(gameId, gameKind, nowMs).catch(() => {});
  }
  return true;
}

export async function readUserWatchProgress(
  db: DrizzleDB,
  userId: string,
  gameId: string,
  options: { transport?: CloudWatchStateTransport | null } = {},
): Promise<WatchProgressRecord | null> {
  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (transport) {
    return transport.readUserProgress(userId, gameId);
  }
  const [row] = await db
    .select()
    .from(schema.userWatchProgress)
    .where(
      and(
        eq(schema.userWatchProgress.userId, userId),
        eq(schema.userWatchProgress.gameId, gameId),
      ),
    );
  if (!row) return null;
  return {
    gameId: row.gameId,
    gameKind: row.gameKind,
    cueKey: row.completed ? null : row.cueKey,
    elapsedMs: row.completed ? 0 : row.elapsedMs,
    canonicalSequence: row.completed ? null : row.canonicalSequence,
    cursor: row.completed ? null : row.cursor,
    audience: row.audience ?? null,
    progressRatio: row.completed ? 1 : row.progressRatio,
    completed: row.completed,
    followingLive: row.completed ? false : row.followingLive,
    updatedAtMs: row.updatedAtMs,
  };
}

export async function readUserWatchProgressBatch(
  db: DrizzleDB,
  userId: string,
  gameIds: readonly string[],
  options: { transport?: CloudWatchStateTransport | null } = {},
): Promise<Record<string, WatchProgressCardSummary>> {
  const uniqueIds = [...new Set(gameIds)];
  if (uniqueIds.length === 0) return {};
  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (transport) {
    return transport.readUserProgressBatch(userId, uniqueIds);
  }
  const rows = await db
    .select({
      gameId: schema.userWatchProgress.gameId,
      progressRatio: schema.userWatchProgress.progressRatio,
      completed: schema.userWatchProgress.completed,
      audience: schema.userWatchProgress.audience,
      updatedAtMs: schema.userWatchProgress.updatedAtMs,
    })
    .from(schema.userWatchProgress)
    .where(
      and(
        eq(schema.userWatchProgress.userId, userId),
        inArray(schema.userWatchProgress.gameId, uniqueIds),
      ),
    );
  const items: Record<string, WatchProgressCardSummary> = {};
  for (const row of rows) {
    items[row.gameId] = {
      gameId: row.gameId,
      progressRatio: row.completed ? 1 : row.progressRatio,
      completed: row.completed,
      audience: row.audience ?? null,
      updatedAtMs: row.updatedAtMs,
    };
  }
  return items;
}

export async function saveUserWatchProgress(
  db: DrizzleDB,
  userId: string,
  progress: WatchProgressRecord,
  options: WatchGameValidationOptions & { transport?: CloudWatchStateTransport | null } = {},
): Promise<{ saved: boolean }> {
  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (transport) {
    const valid = await verifyWatchableGame(db, progress.gameId, progress.gameKind, {
      ...options,
      transport,
    });
    if (!valid) {
      return { saved: false };
    }
    return transport.putUserProgress(userId, progress);
  }

  // Local Postgres fallback: lock user row FOR SHARE inside the write transaction so
  // concurrent account deletion (FOR NO KEY UPDATE) strictly serializes with progress writes.
  const [game] = await db
    .select({ id: schema.games.id })
    .from(schema.games)
    .where(and(eq(schema.games.id, progress.gameId), eq(schema.games.gameKind, progress.gameKind)));
  if (!game) {
    return { saved: false };
  }

  const nowIso = new Date(progress.updatedAtMs).toISOString();
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: schema.users.id, deletedAt: schema.users.deletedAt })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for("share");
    if (!user || user.deletedAt) {
      throw new WatchUserDeletedError(userId);
    }

    const inserted = await tx
      .insert(schema.userWatchProgress)
      .values({
        userId,
        gameId: progress.gameId,
        gameKind: progress.gameKind,
        cueKey: progress.cueKey,
        elapsedMs: progress.elapsedMs,
        canonicalSequence: progress.canonicalSequence,
        cursor: progress.cursor,
        audience: progress.audience,
        progressRatio: progress.progressRatio,
        completed: progress.completed,
        followingLive: progress.followingLive,
        updatedAtMs: progress.updatedAtMs,
        updatedAt: nowIso,
      })
      .onConflictDoUpdate({
        target: [schema.userWatchProgress.userId, schema.userWatchProgress.gameId],
        set: {
          gameKind: progress.gameKind,
          cueKey: progress.cueKey,
          elapsedMs: progress.elapsedMs,
          canonicalSequence: progress.canonicalSequence,
          cursor: progress.cursor,
          audience: progress.audience,
          progressRatio: progress.progressRatio,
          completed: progress.completed,
          followingLive: progress.followingLive,
          updatedAtMs: progress.updatedAtMs,
          updatedAt: nowIso,
        },
        where: sql`${schema.userWatchProgress.updatedAtMs} <= ${progress.updatedAtMs}`,
      })
      .returning({ gameId: schema.userWatchProgress.gameId });

    return { saved: inserted.length > 0 };
  });
}

export async function recordWatchView(
  db: DrizzleDB,
  viewer: WatchViewerIdentity,
  input: WatchViewInput,
  options: WatchGameValidationOptions & { transport?: CloudWatchStateTransport | null } = {},
): Promise<{ counted: boolean; reason?: "bot" | "staff" | "threshold" | "duplicate" | "missing_game" }> {
  if (isAutomatedWatchUserAgent(viewer.userAgent)) {
    return { counted: false, reason: "bot" };
  }
  if (isStaffWatchRoles(viewer.roles)) {
    return { counted: false, reason: "staff" };
  }
  const required = requiredActiveSecondsForView(input.totalDurationSeconds);
  if (input.activeSeconds + 0.05 < required) {
    return { counted: false, reason: "threshold" };
  }

  const nowMs = options.nowMs ?? Date.now();
  const dedupeKey = computeViewDedupeKey(viewer, input.gameId, nowMs);
  const ttlEpochSeconds = Math.ceil(nowMs / 1000) + 26 * 3600;

  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (transport) {
    const valid = await verifyWatchableGame(db, input.gameId, input.gameKind, {
      ...options,
      nowMs,
      transport,
    });
    if (!valid) {
      return { counted: false, reason: "missing_game" };
    }
    const result = await transport.recordUniqueView(input.gameId, dedupeKey, ttlEpochSeconds, nowMs);
    return result.counted ? { counted: true } : { counted: false, reason: "duplicate" };
  }

  const [game] = await db
    .select({ id: schema.games.id })
    .from(schema.games)
    .where(and(eq(schema.games.id, input.gameId), eq(schema.games.gameKind, input.gameKind)));
  if (!game) return { counted: false, reason: "missing_game" };

  const nowIso = new Date(nowMs).toISOString();
  const expiresAtIso = new Date(ttlEpochSeconds * 1000).toISOString();

  const counted = await db.transaction(async (tx) => {
    await tx
      .delete(schema.gameWatchViewDedupes)
      .where(
        and(
          eq(schema.gameWatchViewDedupes.gameId, input.gameId),
          lte(schema.gameWatchViewDedupes.expiresAt, nowIso),
        ),
      );
    const inserted = await tx
      .insert(schema.gameWatchViewDedupes)
      .values({
        gameId: input.gameId,
        dedupeKey,
        expiresAt: expiresAtIso,
      })
      .onConflictDoNothing()
      .returning({ dedupeKey: schema.gameWatchViewDedupes.dedupeKey });
    if (inserted.length === 0) return false;

    await tx
      .insert(schema.gameWatchStats)
      .values({
        gameId: input.gameId,
        viewCount: 1,
        upReactionCount: 0,
        downReactionCount: 0,
        updatedAt: nowIso,
      })
      .onConflictDoUpdate({
        target: schema.gameWatchStats.gameId,
        set: {
          viewCount: sql`${schema.gameWatchStats.viewCount} + 1`,
          updatedAt: sql`GREATEST(${schema.gameWatchStats.updatedAt}, ${nowIso})`,
        },
      });
    return true;
  });

  return counted ? { counted: true } : { counted: false, reason: "duplicate" };
}

export async function recordWatchMomentReaction(
  db: DrizzleDB,
  viewer: WatchViewerIdentity,
  input: WatchMomentReactionInput,
  options: WatchGameValidationOptions & { transport?: CloudWatchStateTransport | null } = {},
): Promise<{
  recorded: boolean;
  reason?: "bot" | "missing_game" | "cap_exceeded";
  sentiment?: WatchMomentSentiment;
  tapCount?: number;
}> {
  if (isAutomatedWatchUserAgent(viewer.userAgent)) {
    return { recorded: false, reason: "bot" };
  }
  const nowMs = options.nowMs ?? Date.now();
  const cueHash = computeCueHash(input.cueKey);
  const viewerKeyHash = computeReactionViewerKeyHash(viewer, input.gameId, nowMs);
  const boundaryDistanceMs = Math.max(0, Math.round(input.elapsedMs));

  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (transport) {
    const valid = await verifyWatchableGame(db, input.gameId, input.gameKind, {
      ...options,
      nowMs,
      transport,
    });
    if (!valid) {
      return { recorded: false, reason: "missing_game" };
    }
    try {
      const result = await transport.recordMomentReaction({
        gameId: input.gameId,
        gameKind: input.gameKind,
        cueHash,
        viewerKeyHash,
        userId: viewer.userId,
        cueKey: input.cueKey,
        previousCueKey: input.previousCueKey ?? null,
        sentiment: input.sentiment,
        tapCount: input.tapCount,
        elapsedMs: input.elapsedMs,
        cueDurationMs: input.cueDurationMs ?? null,
        boundaryDistanceMs,
        activePart: input.activePart,
        audience: input.audience ?? null,
        playbackMode: input.playbackMode,
        nowMs,
        clientSessionId: input.clientSessionId ?? null,
        clientSeq: input.clientSeq ?? null,
        clientRunId: input.clientRunId ?? null,
        clientRunTapCount: input.clientRunTapCount ?? null,
      });
      return { recorded: true, sentiment: result.sentiment, tapCount: result.tapCount };
    } catch (error) {
      if (error instanceof WatchReactionCapExceededError) {
        return { recorded: false, reason: "cap_exceeded" };
      }
      throw error;
    }
  }

  const [game] = await db
    .select({ id: schema.games.id })
    .from(schema.games)
    .where(and(eq(schema.games.id, input.gameId), eq(schema.games.gameKind, input.gameKind)));
  if (!game) return { recorded: false, reason: "missing_game" };

  const nowIso = new Date(nowMs).toISOString();
  const outcome = await db.transaction(async (tx) => {
    let persistedUserId: string | null = null;
    if (viewer.userId) {
      const [user] = await tx
        .select({ id: schema.users.id, deletedAt: schema.users.deletedAt })
        .from(schema.users)
        .where(eq(schema.users.id, viewer.userId))
        .for("share");
      if (!user || user.deletedAt) {
        throw new WatchUserDeletedError(viewer.userId);
      }
      persistedUserId = user.id;
    }

    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`watch:rcap:${input.gameId}:${viewerKeyHash}`}, 0))`,
    );

    const [existing] = await tx
      .select()
      .from(schema.watchMomentReactions)
      .where(
        and(
          eq(schema.watchMomentReactions.gameId, input.gameId),
          eq(schema.watchMomentReactions.cueHash, cueHash),
          eq(schema.watchMomentReactions.viewerKeyHash, viewerKeyHash),
        ),
      );
    if (!existing) {
      const [capRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.watchMomentReactions)
        .where(
          and(
            eq(schema.watchMomentReactions.gameId, input.gameId),
            eq(schema.watchMomentReactions.viewerKeyHash, viewerKeyHash),
          ),
        );
      if ((capRow?.count ?? 0) >= WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME) {
        return { capped: true as const };
      }
    }
    const reconciled = reconcileReactionSessionWrite(
      existing
        ? {
            sentiment: existing.sentiment,
            tapCount: existing.tapCount,
            sessions: parseReactionSessionsJson(existing.clientSessionsJson),
          }
        : null,
      {
        sentiment: input.sentiment,
        tapCount: input.tapCount,
        clientSessionId: input.clientSessionId ?? null,
        clientSeq: typeof input.clientSeq === "number" ? input.clientSeq : null,
        clientRunId: typeof input.clientRunId === "number" ? input.clientRunId : null,
        clientRunTapCount: typeof input.clientRunTapCount === "number" ? input.clientRunTapCount : null,
      },
    );
    if (reconciled.ignored) {
      return {
        capped: false as const,
        sentiment: reconciled.sentiment,
        tapCount: reconciled.tapCount,
      };
    }
    const previousSentiment = existing?.sentiment ?? null;
    const nextTapCount = reconciled.tapCount;
    const nextSessionsJson = serializeReactionSessionsJson(reconciled.sessions);
    const effectiveUpdatedAtMs = Math.max(nowMs, existing?.updatedAtMs ?? 0);

    await tx
      .insert(schema.watchMomentReactions)
      .values({
        gameId: input.gameId,
        cueHash,
        viewerKeyHash,
        userId: persistedUserId,
        gameKind: input.gameKind,
        cueKey: input.cueKey,
        previousCueKey: input.previousCueKey ?? null,
        sentiment: input.sentiment,
        tapCount: nextTapCount,
        elapsedMs: input.elapsedMs,
        cueDurationMs: input.cueDurationMs ?? null,
        boundaryDistanceMs,
        activePart: input.activePart,
        audience: input.audience ?? null,
        playbackMode: input.playbackMode,
        firstReactedAtMs: existing?.firstReactedAtMs ?? nowMs,
        updatedAtMs: effectiveUpdatedAtMs,
        clientSessionsJson: nextSessionsJson,
      })
      .onConflictDoUpdate({
        target: [
          schema.watchMomentReactions.gameId,
          schema.watchMomentReactions.cueHash,
          schema.watchMomentReactions.viewerKeyHash,
        ],
        set: {
          userId: persistedUserId ?? existing?.userId ?? null,
          previousCueKey: input.previousCueKey ?? null,
          sentiment: input.sentiment,
          tapCount: nextTapCount,
          elapsedMs: input.elapsedMs,
          cueDurationMs: input.cueDurationMs ?? null,
          boundaryDistanceMs,
          activePart: input.activePart,
          audience: input.audience ?? null,
          playbackMode: input.playbackMode,
          updatedAtMs: effectiveUpdatedAtMs,
          clientSessionsJson: nextSessionsJson,
        },
      });

    const upDelta =
      previousSentiment === input.sentiment
        ? 0
        : input.sentiment === "up"
          ? 1
          : previousSentiment === "up"
            ? -1
            : 0;
    const downDelta =
      previousSentiment === input.sentiment
        ? 0
        : input.sentiment === "down"
          ? 1
          : previousSentiment === "down"
            ? -1
            : 0;

    if (upDelta !== 0 || downDelta !== 0) {
      await tx
        .insert(schema.gameWatchStats)
        .values({
          gameId: input.gameId,
          viewCount: 0,
          upReactionCount: Math.max(0, upDelta),
          downReactionCount: Math.max(0, downDelta),
          updatedAt: nowIso,
        })
        .onConflictDoUpdate({
          target: schema.gameWatchStats.gameId,
          set: {
            upReactionCount: sql`GREATEST(0, ${schema.gameWatchStats.upReactionCount} + ${upDelta})`,
            downReactionCount: sql`GREATEST(0, ${schema.gameWatchStats.downReactionCount} + ${downDelta})`,
            updatedAt: sql`GREATEST(${schema.gameWatchStats.updatedAt}, ${nowIso})`,
          },
        });
    }

    return { capped: false as const, sentiment: input.sentiment, tapCount: nextTapCount };
  });

  if (outcome.capped) {
    return { recorded: false, reason: "cap_exceeded" };
  }

  return { recorded: true, sentiment: outcome.sentiment, tapCount: outcome.tapCount };
}

export interface WatchStateFlushResult {
  flushedGames: number;
  flushedReactions: number;
  skippedMissingGames: number;
  clearedGames: number;
  clearedReactions: number;
  unclearedGames: number;
  failedGames: number;
  remainingDirty: number;
  hasMore: boolean;
  nextCursor: string | null;
  dbTouched: boolean;
}

const DIRTY_REACTION_PAGE_LIMIT = 200;
const MAX_DIRTY_REACTION_PAGES_PER_GAME = 5;

/**
 * Lazy flush from DynamoDB hot store into PostgreSQL.
 *
 * Queries DynamoDB `DIRTY_GAME` first so when nothing is dirty, this returns
 * immediately with ZERO PostgreSQL queries (preserving 0-ACU Aurora auto-pause).
 *
 * Concurrency & scale invariants:
 * - Stats upserts are fenced by monotonic `statsVersion` and preserve monotonic
 *   `updatedAt` via `GREATEST(...)` so out-of-order flushes or delayed mutations
 *   never overwrite newer reaction totals or regress timestamps.
 * - Reaction flushes read bounded pages from the transactional `DIRTY_REACTIONS#<gameId>`
 *   delta partition (never scanning lifetime reaction history), lock only users in the
 *   current delta page `FOR SHARE`, fence SQL upserts by monotonic `cloudVersion`, and
 *   conditionally delete each acknowledged delta item.
 * - Each game is isolated in its own try/catch and `afterGameId` pagination advances
 *   past failing early games so one poison game cannot starve the backlog.
 * - `DIRTY_GAME` deletion is conditioned on the non-reusable `dirtyToken` to prevent ABA.
 */
export async function flushDirtyWatchStateToPostgres(
  db: DrizzleDB,
  options: {
    limit?: number;
    afterGameId?: string | null;
    includeReactions?: boolean;
    transport?: CloudWatchStateTransport | null;
  } = {},
): Promise<WatchStateFlushResult> {
  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (!transport) {
    return {
      flushedGames: 0,
      flushedReactions: 0,
      skippedMissingGames: 0,
      clearedGames: 0,
      clearedReactions: 0,
      unclearedGames: 0,
      failedGames: 0,
      remainingDirty: 0,
      hasMore: false,
      nextCursor: null,
      dbTouched: false,
    };
  }

  const batchLimit = Math.max(1, Math.min(199, options.limit ?? 50));
  const afterGameId = options.afterGameId?.trim() || undefined;
  const includeReactions = options.includeReactions !== false;
  const listed = await transport.listDirtyGames(batchLimit + 1, afterGameId);
  if (listed.length === 0) {
    return {
      flushedGames: 0,
      flushedReactions: 0,
      skippedMissingGames: 0,
      clearedGames: 0,
      clearedReactions: 0,
      unclearedGames: 0,
      failedGames: 0,
      remainingDirty: 0,
      hasMore: false,
      nextCursor: null,
      dbTouched: false,
    };
  }
  const overflowCount = Math.max(0, listed.length - batchLimit);
  const dirtyGames = listed.slice(0, batchLimit);
  const nextCursor = overflowCount > 0 ? dirtyGames[dirtyGames.length - 1]?.gameId ?? null : null;

  const candidateIds = dirtyGames.map((entry) => entry.gameId);
  const existingGames = await db
    .select({ id: schema.games.id })
    .from(schema.games)
    .where(inArray(schema.games.id, candidateIds));
  const existingGameIds = new Set(existingGames.map((row) => row.id));

  let flushedGames = 0;
  let flushedReactions = 0;
  let skippedMissingGames = 0;
  let clearedGames = 0;
  let clearedReactions = 0;
  let failedGames = 0;
  let unclearedInBatch = 0;

  for (const dirty of dirtyGames) {
    try {
      if (!existingGameIds.has(dirty.gameId)) {
        await transport.deleteOrphanGameWatchData(dirty.gameId);
        const cleared = await transport.clearDirtyGameIfUnchanged(
          dirty.gameId,
          dirty.dirtyAtMs,
          dirty.dirtyRevision,
          dirty.dirtyToken,
        );
        skippedMissingGames++;
        if (cleared) clearedGames++;
        else unclearedInBatch++;
        continue;
      }

      const stats = await transport.readGameStats(dirty.gameId);
      if (stats) {
        const updatedAtIso = new Date(stats.updatedAtMs || dirty.dirtyAtMs).toISOString();
        await db
          .insert(schema.gameWatchStats)
          .values({
            gameId: dirty.gameId,
            viewCount: stats.viewCount,
            upReactionCount: stats.upReactionCount,
            downReactionCount: stats.downReactionCount,
            statsVersion: stats.statsVersion,
            updatedAt: updatedAtIso,
          })
          .onConflictDoUpdate({
            target: schema.gameWatchStats.gameId,
            set: {
              viewCount: sql`GREATEST(${schema.gameWatchStats.viewCount}, ${stats.viewCount})`,
              upReactionCount: stats.upReactionCount,
              downReactionCount: stats.downReactionCount,
              statsVersion: stats.statsVersion,
              updatedAt: sql`GREATEST(${schema.gameWatchStats.updatedAt}, ${updatedAtIso})`,
            },
            where: sql`${schema.gameWatchStats.statsVersion} <= ${stats.statsVersion}`,
          });
        if (stats.statsDirtyToken && transport.clearDirtyStatsGameIfUnchanged) {
          await transport.clearDirtyStatsGameIfUnchanged(dirty.gameId, stats.statsDirtyToken);
        }
      }

      let reactionsDrained = !dirty.hasReactions || includeReactions;
      if (includeReactions && dirty.hasReactions) {
        for (let pageIndex = 0; pageIndex < MAX_DIRTY_REACTION_PAGES_PER_GAME; pageIndex++) {
          const page = await transport.listDirtyGameReactionsPage(
            dirty.gameId,
            DIRTY_REACTION_PAGE_LIMIT,
          );
          if (page.items.length === 0) {
            break;
          }

          const pageUserIds = [
            ...new Set(
              page.items
                .map((reaction) => reaction.userId)
                .filter((id): id is string => Boolean(id)),
            ),
          ].sort();

          await db.transaction(async (tx) => {
            // Lock only users referenced in this bounded delta page FOR SHARE so
            // concurrent account deletion (FOR NO KEY UPDATE) serializes strictly.
            const validUserIds = pageUserIds.length > 0
              ? new Set(
                  (
                    await tx
                      .select({ id: schema.users.id, deletedAt: schema.users.deletedAt })
                      .from(schema.users)
                      .where(inArray(schema.users.id, pageUserIds))
                      .orderBy(schema.users.id)
                      .for("share")
                  )
                    .filter((row) => row.deletedAt === null)
                    .map((row) => row.id),
                )
              : new Set<string>();

            for (const reaction of page.items) {
              const safeUserId = reaction.userId && validUserIds.has(reaction.userId) ? reaction.userId : null;
              await tx
                .insert(schema.watchMomentReactions)
                .values({
                  gameId: reaction.gameId,
                  cueHash: reaction.cueHash,
                  viewerKeyHash: reaction.viewerKeyHash,
                  userId: safeUserId,
                  gameKind: reaction.gameKind,
                  cueKey: reaction.cueKey,
                  previousCueKey: reaction.previousCueKey,
                  sentiment: reaction.sentiment,
                  tapCount: reaction.tapCount,
                  elapsedMs: reaction.elapsedMs,
                  cueDurationMs: reaction.cueDurationMs,
                  boundaryDistanceMs: reaction.boundaryDistanceMs,
                  activePart: reaction.activePart,
                  audience: reaction.audience,
                  playbackMode: reaction.playbackMode,
                  firstReactedAtMs: reaction.firstReactedAtMs,
                  updatedAtMs: reaction.updatedAtMs,
                  cloudVersion: reaction.version,
                })
                .onConflictDoUpdate({
                  target: [
                    schema.watchMomentReactions.gameId,
                    schema.watchMomentReactions.cueHash,
                    schema.watchMomentReactions.viewerKeyHash,
                  ],
                  set: {
                    userId: safeUserId,
                    previousCueKey: reaction.previousCueKey,
                    sentiment: reaction.sentiment,
                    tapCount: reaction.tapCount,
                    elapsedMs: reaction.elapsedMs,
                    cueDurationMs: reaction.cueDurationMs,
                    boundaryDistanceMs: reaction.boundaryDistanceMs,
                    activePart: reaction.activePart,
                    audience: reaction.audience,
                    playbackMode: reaction.playbackMode,
                    updatedAtMs: reaction.updatedAtMs,
                    cloudVersion: reaction.version,
                  },
                  where: sql`${schema.watchMomentReactions.cloudVersion} < ${reaction.version} OR (${schema.watchMomentReactions.cloudVersion} = ${reaction.version} AND ${schema.watchMomentReactions.updatedAtMs} <= ${reaction.updatedAtMs})`,
                });
            }
          });
          flushedReactions += page.items.length;

          for (const reaction of page.items) {
            const removed = await transport.clearDirtyGameReactionIfUnchanged(
              dirty.gameId,
              reaction.cueHash,
              reaction.viewerKeyHash,
              reaction.version,
            );
            if (removed) {
              clearedReactions++;
            } else {
              reactionsDrained = false;
            }
          }

          if (!page.hasMore) {
            break;
          }
          if (pageIndex === MAX_DIRTY_REACTION_PAGES_PER_GAME - 1) {
            reactionsDrained = false;
          }
        }
      }

      flushedGames++;
      if (!reactionsDrained) {
        unclearedInBatch++;
        continue;
      }
      const cleared = await transport.clearDirtyGameIfUnchanged(
        dirty.gameId,
        dirty.dirtyAtMs,
        dirty.dirtyRevision,
        dirty.dirtyToken,
      );
      if (cleared) clearedGames++;
      else unclearedInBatch++;
    } catch (error) {
      failedGames++;
      console.error("[watch-tracking] Failed to flush dirty watch state for game:", {
        gameId: dirty.gameId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const remainingDirty = failedGames + unclearedInBatch + overflowCount;
  return {
    flushedGames,
    flushedReactions,
    skippedMissingGames,
    clearedGames,
    clearedReactions,
    unclearedGames: unclearedInBatch,
    failedGames,
    remainingDirty,
    hasMore: remainingDirty > 0,
    nextCursor,
    dbTouched: true,
  };
}

export interface AdminWatchStatsFlushOutcome {
  flushedGames: number;
  clearedStats: number;
  drained: boolean;
  hadRetained: boolean;
  nextCursor: string | null;
  backgroundDrainScheduled: boolean;
}

const DEFAULT_ADMIN_STATS_FLUSH_MAX_DURATION_MS = 8_000;
const DEFAULT_ADMIN_STATS_ACK_CONCURRENCY = 25;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) return;
        await worker(items[index]!);
      }
    }),
  );
}

/**
 * Runs an async/thenable factory under an absolute epoch-ms deadline.
 *
 * Checks the deadline before invoking `start()` (0 executions if already expired) and
 * wraps the returned `PromiseLike` (including lazy Drizzle `QueryPromise` builders whose
 * `.then()`/`.catch()` re-executes SQL) into a single native `Promise` once so timeout
 * cleanup can never trigger a second execution.
 */
export async function runWithDeadline<T>(
  start: () => PromiseLike<T>,
  deadlineMs: number,
): Promise<T> {
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    throw new WatchBudgetExceededError();
  }
  const nativePromise = new Promise<T>((resolve, reject) => {
    try {
      start().then(resolve, reject);
    } catch (error) {
      reject(error);
    }
  });
  // Absorb late rejections on the native Promise itself (never re-invoking the lazy thenable).
  void nativePromise.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      nativePromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new WatchBudgetExceededError()), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Best-effort aggregate stats flush used by admin listings before SQL sorting by
 * view count. Prefers the dedicated `DIRTY_STATS` partition (which clears per game
 * immediately upon aggregate sync, independent of pending `DIRTY_REACTIONS`), using
 * batched DynamoDB `BatchGetItem` reads, bulk version-fenced PostgreSQL upserts, and
 * bounded-concurrency conditional acknowledgements. Propagates an absolute wall-clock
 * deadline (`totalDeadlineMs = startedAtMs + maxDurationMs`), reserving dispatch room
 * for background handoff so every DynamoDB request, SQL query, acknowledgement wave,
 * and SQS enqueue stays strictly within `maxDurationMs`.
 */
export async function flushDirtyWatchStatsForAdminBestEffort(
  db: DrizzleDB,
  options: {
    limit?: number;
    afterGameId?: string | null;
    maxDurationMs?: number;
    ackConcurrency?: number;
    enqueueBackgroundDrain?: boolean;
    transport?: CloudWatchStateTransport | null;
  } = {},
): Promise<AdminWatchStatsFlushOutcome> {
  const pageSize = Math.max(1, Math.min(100, options.limit ?? 100));
  const maxDurationMs = Math.max(1, options.maxDurationMs ?? DEFAULT_ADMIN_STATS_FLUSH_MAX_DURATION_MS);
  const ackConcurrency = Math.max(1, Math.min(50, options.ackConcurrency ?? DEFAULT_ADMIN_STATS_ACK_CONCURRENCY));
  const enqueueBackgroundDrain = options.enqueueBackgroundDrain ?? true;
  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (!transport) {
    return {
      flushedGames: 0,
      clearedStats: 0,
      drained: true,
      hadRetained: false,
      nextCursor: null,
      backgroundDrainScheduled: false,
    };
  }

  const startedAtMs = Date.now();
  const totalDeadlineMs = startedAtMs + maxDurationMs;
  const enqueueReserveMs = enqueueBackgroundDrain
    ? Math.min(1_000, Math.floor(maxDurationMs * 0.25))
    : 0;
  const deadlineMs = Math.max(startedAtMs + 1, totalDeadlineMs - enqueueReserveMs);
  let flushedGames = 0;
  let clearedStats = 0;
  let drained = true;
  let nextCursor: string | null = null;
  let anyPageHadFailure = false;
  let anyUncleared = false;
  let budgetExpired = false;
  let backgroundDrainScheduled = false;

  try {
    if (transport.listDirtyStatsGames && transport.clearDirtyStatsGameIfUnchanged) {
      let cursor: string | undefined = options.afterGameId?.trim() || undefined;
      const listDirtyStats = transport.listDirtyStatsGames;
      const clearDirtyStats = transport.clearDirtyStatsGameIfUnchanged;
      while (true) {
        const pageStartCursor = cursor;
        if (Date.now() >= deadlineMs) {
          budgetExpired = true;
          drained = false;
          nextCursor = pageStartCursor ?? null;
          break;
        }

        let listed: Awaited<ReturnType<NonNullable<CloudWatchStateTransport["listDirtyStatsGames"]>>>;
        try {
          listed = await runWithDeadline(
            () => listDirtyStats(pageSize + 1, cursor, { deadlineMs }),
            deadlineMs,
          );
        } catch (error) {
          if (error instanceof WatchBudgetExceededError) {
            budgetExpired = true;
            drained = false;
            nextCursor = pageStartCursor ?? null;
            break;
          }
          throw error;
        }
        if (listed.length === 0) {
          drained = !anyPageHadFailure && !anyUncleared;
          nextCursor = null;
          break;
        }
        const rawPageItems = listed.slice(0, pageSize);
        const hasMore = listed.length > pageSize;

        // Dedupe defensive guard so bulk PostgreSQL ON CONFLICT DO UPDATE never sees
        // duplicate game_id rows in a single INSERT even under custom transport doubles.
        const seenIds = new Set<string>();
        const pageItems = rawPageItems.filter((entry) => {
          if (seenIds.has(entry.gameId)) return false;
          seenIds.add(entry.gameId);
          return true;
        });

        const ids = pageItems.map((entry) => entry.gameId);
        let existingRows: Array<{ id: string }>;
        try {
          existingRows = await runWithDeadline(
            () =>
              db
                .select({ id: schema.games.id })
                .from(schema.games)
                .where(inArray(schema.games.id, ids)),
            deadlineMs,
          );
        } catch (error) {
          if (error instanceof WatchBudgetExceededError) {
            budgetExpired = true;
            drained = false;
            nextCursor = pageStartCursor ?? null;
            break;
          }
          throw error;
        }
        const existingSet = new Set(existingRows.map((row) => row.id));

        const orphanEntries = pageItems.filter((entry) => !existingSet.has(entry.gameId));
        const existingEntries = pageItems.filter((entry) => existingSet.has(entry.gameId));

        let readSucceeded = true;
        const statsMap = new Map<string, CloudWatchGameStats>();
        const failedReadIds = new Set<string>();
        if (existingEntries.length > 0) {
          const existingIds = existingEntries.map((entry) => entry.gameId);
          const readStatsBatch = transport.readGameStatsBatch;
          if (readStatsBatch) {
            try {
              const batched = await runWithDeadline(
                () => readStatsBatch(existingIds, { deadlineMs }),
                deadlineMs,
              );
              for (const [gameId, stats] of batched) {
                statsMap.set(gameId, stats);
              }
            } catch (error) {
              if (error instanceof WatchBudgetExceededError) {
                budgetExpired = true;
                drained = false;
                nextCursor = pageStartCursor ?? null;
                break;
              }
              readSucceeded = false;
              anyPageHadFailure = true;
              console.warn(
                "[watch-tracking] Failed batched dirty stats read:",
                error instanceof Error ? error.message : String(error),
              );
            }
          } else {
            await runWithConcurrency(existingIds, ackConcurrency, async (gameId) => {
              if (budgetExpired || Date.now() >= deadlineMs) {
                budgetExpired = true;
                failedReadIds.add(gameId);
                return;
              }
              try {
                const stats = await runWithDeadline(
                  () => transport.readGameStats(gameId, { deadlineMs }),
                  deadlineMs,
                );
                if (stats) statsMap.set(gameId, stats);
              } catch (error) {
                failedReadIds.add(gameId);
                if (error instanceof WatchBudgetExceededError) {
                  budgetExpired = true;
                  return;
                }
                anyPageHadFailure = true;
                console.warn(
                  "[watch-tracking] Failed to read dirty stats for game:",
                  gameId,
                  error instanceof Error ? error.message : String(error),
                );
              }
            });
            if (budgetExpired) {
              drained = false;
              nextCursor = pageStartCursor ?? null;
              break;
            }
          }
        }

        let upsertSucceeded = true;
        if (readSucceeded && existingEntries.length > 0) {
          const valuesToUpsert: Array<typeof schema.gameWatchStats.$inferInsert> = [];
          for (const entry of existingEntries) {
            if (failedReadIds.has(entry.gameId)) continue;
            const stats = statsMap.get(entry.gameId);
            if (!stats) continue;
            valuesToUpsert.push({
              gameId: entry.gameId,
              viewCount: stats.viewCount,
              upReactionCount: stats.upReactionCount,
              downReactionCount: stats.downReactionCount,
              statsVersion: stats.statsVersion,
              updatedAt: new Date(stats.updatedAtMs || entry.dirtyAtMs).toISOString(),
            });
          }
          if (valuesToUpsert.length > 0) {
            try {
              await runWithDeadline(
                () =>
                  db
                    .insert(schema.gameWatchStats)
                    .values(valuesToUpsert)
                    .onConflictDoUpdate({
                      target: schema.gameWatchStats.gameId,
                      set: {
                        viewCount: sql`GREATEST(${schema.gameWatchStats.viewCount}, excluded.view_count)`,
                        upReactionCount: sql`excluded.up_reaction_count`,
                        downReactionCount: sql`excluded.down_reaction_count`,
                        statsVersion: sql`excluded.stats_version`,
                        updatedAt: sql`GREATEST(${schema.gameWatchStats.updatedAt}, excluded.updated_at)`,
                      },
                      where: sql`${schema.gameWatchStats.statsVersion} <= excluded.stats_version`,
                    }),
                deadlineMs,
              );
              flushedGames += valuesToUpsert.length;
            } catch (error) {
              if (error instanceof WatchBudgetExceededError) {
                budgetExpired = true;
                drained = false;
                nextCursor = pageStartCursor ?? null;
                break;
              }
              upsertSucceeded = false;
              anyPageHadFailure = true;
              console.warn(
                "[watch-tracking] Failed bulk dirty stats upsert:",
                error instanceof Error ? error.message : String(error),
              );
            }
          }
        }

        const entriesToAck = readSucceeded && upsertSucceeded
          ? [
              ...orphanEntries,
              ...existingEntries.filter((entry) => !failedReadIds.has(entry.gameId)),
            ]
          : orphanEntries;

        let ackBudgetExpired = false;
        await runWithConcurrency(entriesToAck, ackConcurrency, async (entry) => {
          if (ackBudgetExpired || Date.now() >= deadlineMs) {
            ackBudgetExpired = true;
            anyUncleared = true;
            return;
          }
          try {
            const cleared = await runWithDeadline(
              () => clearDirtyStats(entry.gameId, entry.dirtyToken, { deadlineMs }),
              deadlineMs,
            );
            if (cleared) clearedStats++;
            else anyUncleared = true;
          } catch (error) {
            if (error instanceof WatchBudgetExceededError) {
              ackBudgetExpired = true;
              anyUncleared = true;
              return;
            }
            anyPageHadFailure = true;
            console.warn(
              "[watch-tracking] Failed to clear dirty stats marker for game:",
              entry.gameId,
              error instanceof Error ? error.message : String(error),
            );
          }
        });

        if (ackBudgetExpired) {
          // Some entries on this page were not acknowledged before the deadline;
          // resume from pageStartCursor so the background worker revisits all retained markers
          // (already-cleared entries have been deleted from DIRTY_STATS and are skipped automatically).
          budgetExpired = true;
          drained = false;
          nextCursor = pageStartCursor ?? null;
          break;
        }

        if (!hasMore) {
          drained = !anyPageHadFailure && !anyUncleared;
          nextCursor = null;
          break;
        }
        cursor = rawPageItems[rawPageItems.length - 1]!.gameId;
        if (Date.now() >= deadlineMs) {
          budgetExpired = true;
          drained = false;
          nextCursor = cursor;
          break;
        }
      }
    } else {
      let cursor: string | null = options.afterGameId?.trim() || null;
      while (true) {
        if (Date.now() >= deadlineMs) {
          budgetExpired = true;
          drained = false;
          nextCursor = cursor;
          break;
        }
        let outcome: Awaited<ReturnType<typeof flushDirtyWatchStateToPostgres>>;
        try {
          outcome = await runWithDeadline(
            () =>
              flushDirtyWatchStateToPostgres(db, {
                limit: pageSize,
                afterGameId: cursor,
                includeReactions: false,
                transport,
              }),
            deadlineMs,
          );
        } catch (error) {
          if (error instanceof WatchBudgetExceededError) {
            budgetExpired = true;
            drained = false;
            nextCursor = cursor;
            break;
          }
          throw error;
        }
        flushedGames += outcome.flushedGames;
        clearedStats += outcome.clearedGames;
        if (outcome.failedGames > 0) anyPageHadFailure = true;
        if (outcome.unclearedGames > 0) anyUncleared = true;
        if (!outcome.nextCursor) {
          drained = !anyPageHadFailure && !anyUncleared;
          nextCursor = null;
          break;
        }
        cursor = outcome.nextCursor;
        if (Date.now() >= deadlineMs) {
          budgetExpired = true;
          drained = false;
          nextCursor = cursor;
          break;
        }
      }
    }
  } catch (error) {
    drained = false;
    anyPageHadFailure = true;
    console.warn(
      "[watch-tracking] Opportunistic dirty flush failed:",
      error instanceof Error ? error.message : String(error),
    );
  }

  const hadRetained = anyPageHadFailure || anyUncleared || budgetExpired;
  if (!drained && enqueueBackgroundDrain) {
    const usesDirtyStats = Boolean(
      transport.listDirtyStatsGames && transport.clearDirtyStatsGameIfUnchanged,
    );
    try {
      backgroundDrainScheduled = await runWithDeadline(
        () =>
          enqueueAsyncJobIfConfigured(
            "watch_state_flush",
            usesDirtyStats ? "dirty_stats" : "backlog",
            {
              delaySeconds: 0,
              payload: {
                ...(usesDirtyStats ? { statsOnly: true } : {}),
                ...(nextCursor ? { afterGameId: nextCursor } : {}),
                ...(hadRetained ? { wrapRequired: true } : {}),
              },
            },
          ),
        totalDeadlineMs,
      );
    } catch (error) {
      backgroundDrainScheduled = false;
      console.warn(
        "[watch-tracking] Failed to schedule background dirty stats drain within budget:",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  return {
    flushedGames,
    clearedStats,
    drained,
    hadRetained,
    nextCursor,
    backgroundDrainScheduled,
  };
}

/**
 * Reads game watch stats for admin listings. When cloud DynamoDB is active and
 * Aurora is already awake for this admin call, opportunistically flushes dirty
 * watch stats best-effort so admin view counts are fresh.
 */
export async function getGameWatchStatsMap(
  db: DrizzleDB,
  gameIds: readonly string[],
  options: { flushDirty?: boolean; transport?: CloudWatchStateTransport | null } = {},
): Promise<Map<string, WatchGameStatsSummary>> {
  const uniqueIds = [...new Set(gameIds)];
  const map = new Map<string, WatchGameStatsSummary>();
  if (uniqueIds.length === 0) return map;

  if (options.flushDirty !== false) {
    await flushDirtyWatchStatsForAdminBestEffort(db, {
      limit: 100,
      transport: options.transport,
    });
  }

  const rows = await db
    .select({
      gameId: schema.gameWatchStats.gameId,
      viewCount: schema.gameWatchStats.viewCount,
      upReactionCount: schema.gameWatchStats.upReactionCount,
      downReactionCount: schema.gameWatchStats.downReactionCount,
    })
    .from(schema.gameWatchStats)
    .where(inArray(schema.gameWatchStats.gameId, uniqueIds));

  for (const row of rows) {
    map.set(row.gameId, {
      viewCount: row.viewCount,
      upReactionCount: row.upReactionCount,
      downReactionCount: row.downReactionCount,
    });
  }
  return map;
}

export async function isWatchUserDeleted(
  db: DrizzleDB,
  userId: string,
  options: { transport?: CloudWatchStateTransport | null } = {},
): Promise<boolean> {
  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (transport) {
    return transport.isUserDeleted(userId);
  }
  const [user] = await db
    .select({ deletedAt: schema.users.deletedAt })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  return !user || Boolean(user.deletedAt);
}

export async function purgeCloudWatchDataForDeletedAccount(
  userId: string,
  options: { transport?: CloudWatchStateTransport | null; throwOnError?: boolean } = {},
): Promise<void> {
  const transport = options.transport !== undefined
    ? options.transport
    : resolveCloudWatchStateTransport();
  if (!transport) {
    if (options.throwOnError) {
      throw new Error("Cloud watch state transport is not configured; keeping watch_state erasure pending");
    }
    return;
  }
  try {
    await transport.deleteUserWatchData(userId);
  } catch (error) {
    if (options.throwOnError) {
      throw error;
    }
    console.warn(
      "[watch-tracking] Failed to purge DynamoDB watch data for deleted account:",
      error instanceof Error ? error.message : String(error),
    );
  }
}
