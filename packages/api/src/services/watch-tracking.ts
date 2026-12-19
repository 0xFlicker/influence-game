import { createHash, createHmac } from "node:crypto";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import {
  WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME,
  WATCH_MAX_TAPS_PER_CUE,
  requiredActiveSecondsForView,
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
  WatchReactionCapExceededError,
  WatchUserDeletedError,
  type CloudWatchStateTransport,
} from "../lib/aws-dynamodb-watch-state.js";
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
 * Verifies that `gameId` refers to an existing House game of `gameKind` before
 * creating any cloud DynamoDB watch-state rows:
 * 1. Positive in-memory LRU cache hit (0 S3, 0 DB).
 * 2. Zero-DB S3 public game projection lookup (0 DB — keeps Aurora at 0 ACU for
 *    all completed/cancelled public replays).
 * 3. Warm-only Postgres PK lookup (covers live and unlisted games that already
 *    woke Aurora to render, while rejecting forged IDs with 0 DB wakeups when cold).
 */
export async function verifyWatchableGame(
  db: DrizzleDB,
  gameId: string,
  gameKind: WatchGameKind,
  options: WatchGameValidationOptions = {},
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

  if (options.isDatabaseWarm && !options.isDatabaseWarm()) {
    return false;
  }

  const [game] = await db
    .select({ id: schema.games.id, gameKind: schema.games.gameKind })
    .from(schema.games)
    .where(eq(schema.games.id, gameId))
    .limit(1);
  if (!game || game.gameKind !== gameKind) {
    return false;
  }
  rememberVerifiedWatchGame(gameId, gameKind, nowMs);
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
    const valid = await verifyWatchableGame(db, progress.gameId, progress.gameKind, options);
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
    .where(eq(schema.games.id, progress.gameId));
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
    const valid = await verifyWatchableGame(db, input.gameId, input.gameKind, { ...options, nowMs });
    if (!valid) {
      return { counted: false, reason: "missing_game" };
    }
    const result = await transport.recordUniqueView(input.gameId, dedupeKey, ttlEpochSeconds, nowMs);
    return result.counted ? { counted: true } : { counted: false, reason: "duplicate" };
  }

  const [game] = await db
    .select({ id: schema.games.id })
    .from(schema.games)
    .where(eq(schema.games.id, input.gameId));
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
          updatedAt: nowIso,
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
    const valid = await verifyWatchableGame(db, input.gameId, input.gameKind, { ...options, nowMs });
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
    .where(eq(schema.games.id, input.gameId));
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
    const previousSentiment = existing?.sentiment ?? null;
    const nextTapCount = existing && existing.sentiment === input.sentiment
      ? Math.min(WATCH_MAX_TAPS_PER_CUE, existing.tapCount + input.tapCount)
      : Math.min(WATCH_MAX_TAPS_PER_CUE, input.tapCount);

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
        updatedAtMs: nowMs,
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
          updatedAtMs: nowMs,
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
            updatedAt: nowIso,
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
  remainingDirty: number;
  hasMore: boolean;
  dbTouched: boolean;
}

/**
 * Lazy flush from DynamoDB hot store into PostgreSQL.
 *
 * Queries DynamoDB `DIRTY_GAME` first so when nothing is dirty, this returns
 * immediately with ZERO PostgreSQL queries (preserving 0-ACU Aurora auto-pause).
 */
export async function flushDirtyWatchStateToPostgres(
  db: DrizzleDB,
  options: { limit?: number; transport?: CloudWatchStateTransport | null } = {},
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
      remainingDirty: 0,
      hasMore: false,
      dbTouched: false,
    };
  }

  const batchLimit = Math.max(1, Math.min(199, options.limit ?? 50));
  const listed = await transport.listDirtyGames(batchLimit + 1);
  if (listed.length === 0) {
    return {
      flushedGames: 0,
      flushedReactions: 0,
      skippedMissingGames: 0,
      clearedGames: 0,
      remainingDirty: 0,
      hasMore: false,
      dbTouched: false,
    };
  }
  const overflowCount = Math.max(0, listed.length - batchLimit);
  const dirtyGames = listed.slice(0, batchLimit);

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
  let unclearedInBatch = 0;

  for (const dirty of dirtyGames) {
    if (!existingGameIds.has(dirty.gameId)) {
      skippedMissingGames++;
      await transport.deleteOrphanGameWatchData(dirty.gameId);
      const cleared = await transport.clearDirtyGameIfUnchanged(
        dirty.gameId,
        dirty.dirtyAtMs,
        dirty.dirtyRevision,
      );
      if (cleared) clearedGames++;
      else unclearedInBatch++;
      continue;
    }

    const [stats, reactions] = await Promise.all([
      transport.readGameStats(dirty.gameId),
      dirty.hasReactions ? transport.listGameReactions(dirty.gameId) : Promise.resolve([]),
    ]);

    const userIds = [
      ...new Set(
        reactions
          .map((reaction) => reaction.userId)
          .filter((id): id is string => Boolean(id)),
      ),
    ].sort();

    await db.transaction(async (tx) => {
      // Lock referenced user rows FOR SHARE inside the flush transaction so concurrent
      // account deletion (FOR NO KEY UPDATE) either commits first (forcing safeUserId = null)
      // or blocks until after this upsert commits and then anonymizes the newly written row.
      const validUserIds = userIds.length > 0
        ? new Set(
            (
              await tx
                .select({ id: schema.users.id, deletedAt: schema.users.deletedAt })
                .from(schema.users)
                .where(inArray(schema.users.id, userIds))
                .orderBy(schema.users.id)
                .for("share")
            )
              .filter((row) => row.deletedAt === null)
              .map((row) => row.id),
          )
        : new Set<string>();

      if (stats) {
        const updatedAtIso = new Date(stats.updatedAtMs || dirty.dirtyAtMs).toISOString();
        await tx
          .insert(schema.gameWatchStats)
          .values({
            gameId: dirty.gameId,
            viewCount: stats.viewCount,
            upReactionCount: stats.upReactionCount,
            downReactionCount: stats.downReactionCount,
            updatedAt: updatedAtIso,
          })
          .onConflictDoUpdate({
            target: schema.gameWatchStats.gameId,
            set: {
              viewCount: sql`GREATEST(${schema.gameWatchStats.viewCount}, ${stats.viewCount})`,
              upReactionCount: stats.upReactionCount,
              downReactionCount: stats.downReactionCount,
              updatedAt: updatedAtIso,
            },
          });
      }

      if (reactions.length > 0) {
        // Skip historical reactions already committed in an earlier flush (keeping a
        // 60-second safety overlap) so dirty flushes scale with recent deltas, not
        // lifetime reaction cardinality on the game.
        const [watermark] = await tx
          .select({
            maxUpdatedAtMs: sql<number | null>`max(${schema.watchMomentReactions.updatedAtMs})`,
          })
          .from(schema.watchMomentReactions)
          .where(eq(schema.watchMomentReactions.gameId, dirty.gameId));
        const cutoffMs =
          watermark?.maxUpdatedAtMs !== null && watermark?.maxUpdatedAtMs !== undefined
            ? Number(watermark.maxUpdatedAtMs) - 60_000
            : null;
        const deltaReactions = cutoffMs === null
          ? reactions
          : reactions.filter((reaction) => reaction.updatedAtMs >= cutoffMs);

        for (const reaction of deltaReactions) {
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
              },
              where: sql`${schema.watchMomentReactions.updatedAtMs} <= ${reaction.updatedAtMs}`,
            });
          flushedReactions++;
        }
      }
    });

    flushedGames++;
    const cleared = await transport.clearDirtyGameIfUnchanged(
      dirty.gameId,
      dirty.dirtyAtMs,
      dirty.dirtyRevision,
    );
    if (cleared) clearedGames++;
    else unclearedInBatch++;
  }

  const remainingDirty = unclearedInBatch + overflowCount;
  return {
    flushedGames,
    flushedReactions,
    skippedMissingGames,
    clearedGames,
    remainingDirty,
    hasMore: remainingDirty > 0,
    dbTouched: true,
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
    try {
      await flushDirtyWatchStateToPostgres(db, {
        limit: 50,
        transport: options.transport,
      });
    } catch (error) {
      console.warn(
        "[watch-tracking] Opportunistic dirty flush failed:",
        error instanceof Error ? error.message : String(error),
      );
    }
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
  if (!transport) return;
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
