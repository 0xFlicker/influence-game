import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import {
  WATCH_PROGRESS_BATCH_LIMIT,
  isValidWatchGameId,
  parseWatchMomentReactionPayload,
  parseWatchProgressPayload,
  parseWatchViewPayload,
} from "@influence/engine/watch-tracking";
import type { DrizzleDB } from "../db/index.js";
import {
  consumeCloudMultiFixedWindowRateLimits,
  type FixedWindowBucketSpec,
} from "../lib/aws-dynamodb-rate-limits.js";
import {
  isCloudWatchStateActive,
  WatchUserDeletedError,
} from "../lib/aws-dynamodb-watch-state.js";
import { verifySessionToken, type SessionPayload } from "../middleware/auth.js";
import {
  isWatchUserDeleted,
  readUserWatchProgress,
  readUserWatchProgressBatch,
  recordWatchMomentReaction,
  recordWatchView,
  saveUserWatchProgress,
  type WatchViewerIdentity,
} from "../services/watch-tracking.js";

type WatchRouteEnv = {
  Bindings: {
    clientAddress?: string;
  };
};

const MAX_LOCAL_RATE_BUCKETS = 4_096;
const WATCH_ANON_PEER_AGGREGATE_LIMIT = 600;
const WATCH_RATE_WINDOW_MS = 60_000;

class LocalFixedWindowRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number) {}

  consumeMulti(buckets: readonly FixedWindowBucketSpec[]): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const now = this.now();
    for (const spec of buckets) {
      const existing = this.buckets.get(spec.key);
      if (existing && existing.resetAt > now && existing.count >= spec.limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1_000)),
        };
      }
    }
    for (const spec of buckets) {
      let existing = this.buckets.get(spec.key);
      if (!existing || existing.resetAt <= now) {
        this.prune(now);
        existing = { count: 0, resetAt: now + spec.windowMs };
        this.buckets.set(spec.key, existing);
      }
      existing.count += 1;
    }
    return { allowed: true };
  }

  private prune(now: number): void {
    if (this.buckets.size < MAX_LOCAL_RATE_BUCKETS) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    while (this.buckets.size >= MAX_LOCAL_RATE_BUCKETS) {
      const oldest = this.buckets.keys().next().value as string | undefined;
      if (!oldest) break;
      this.buckets.delete(oldest);
    }
  }
}

function extractBearerToken(c: Context<WatchRouteEnv>): string | null {
  const header = c.req.header("Authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

type ResolvedWatchSession =
  | { kind: "anonymous" }
  | { kind: "invalid" }
  | { kind: "deleted" }
  | { kind: "authenticated"; session: SessionPayload };

function extractCloudFrontViewerIp(raw: string | undefined): string | null {
  // CloudFront overwrites `CloudFront-Viewer-Address` (`<ip>:<port>` or `[<ipv6>]:<port>`) at the edge.
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]");
    if (closeBracket > 1) return trimmed.slice(1, closeBracket).trim() || null;
  }
  const lastColon = trimmed.lastIndexOf(":");
  const ip = lastColon > 0 ? trimmed.slice(0, lastColon).trim() : trimmed;
  return ip || null;
}

function resolveTrustedWatchClientIp(c: Context<WatchRouteEnv>): string {
  // Never trust caller-controllable `cf-connecting-ip` or `x-forwarded-for`:
  // use only CloudFront's edge-overwritten header or Bun's socket peer address.
  return extractCloudFrontViewerIp(c.req.header("cloudfront-viewer-address"))
    ?? c.env?.clientAddress?.trim()
    ?? "ingress";
}

function requestWatchPeerBucket(c: Context<WatchRouteEnv>): string {
  // Non-spoofable socket peer address acts as an aggregate breaker against header rotation.
  const source = c.env?.clientAddress?.trim() || "ingress";
  return createHash("sha256").update(`watch-peer:${source}`).digest("hex").slice(0, 32);
}

function hashViewerKey(clientIp: string): string {
  return createHash("sha256").update(`watch-viewer:${clientIp}`).digest("hex").slice(0, 32);
}

function buildViewerIdentity(c: Context<WatchRouteEnv>, session: SessionPayload | null): WatchViewerIdentity {
  return {
    userId: session?.userId ?? null,
    roles: session?.roles ?? [],
    clientIp: resolveTrustedWatchClientIp(c),
    userAgent: c.req.header("User-Agent") ?? "",
  };
}

import type { PublicProjectionStore } from "../services/public-read-projections.js";

export interface WatchRouteOptions {
  ensureDatabaseReady?: () => Promise<unknown>;
  isDatabaseWarm?: () => boolean;
  projectionStore?: PublicProjectionStore;
  nowMs?: () => number;
  anonymousPeerAggregateLimit?: number;
}

/**
 * Zero-DB replay/live watch tracking routes.
 *
 * When `HOUSE_WATCH_STATE_TABLE` (DynamoDB) is configured, every route here
 * verifies identity statelessly via HS256 JWT (`verifySessionToken`) + zero-DB
 * deletion tombstone (`USER#<id> / DELETED`) and talks exclusively to DynamoDB —
 * zero Aurora queries, zero database wakeups.
 * When running locally without DynamoDB, falls back to local PostgreSQL tables.
 */
export function createWatchRoutes(db: DrizzleDB, options: WatchRouteOptions = {}) {
  const app = new Hono<WatchRouteEnv>();
  const nowMs = options.nowMs ?? (() => Date.now());
  const peerAggregateLimit = options.anonymousPeerAggregateLimit ?? WATCH_ANON_PEER_AGGREGATE_LIMIT;
  const localLimiter = new LocalFixedWindowRateLimiter(nowMs);

  const ensureFallbackDatabaseReady = async () => {
    if (!isCloudWatchStateActive() && options.ensureDatabaseReady) {
      await options.ensureDatabaseReady();
    }
  };

  const resolveWatchSession = async (c: Context<WatchRouteEnv>): Promise<ResolvedWatchSession> => {
    const token = extractBearerToken(c);
    if (!token) return { kind: "anonymous" };
    const session = await verifySessionToken(token);
    if (!session) return { kind: "invalid" };
    await ensureFallbackDatabaseReady();
    if (await isWatchUserDeleted(db, session.userId)) {
      return { kind: "deleted" };
    }
    return { kind: "authenticated", session };
  };

  const consumeRateLimits = async (
    buckets: readonly FixedWindowBucketSpec[],
  ): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> => {
    const cloudResult = await consumeCloudMultiFixedWindowRateLimits(buckets, { nowMs: nowMs() });
    if (cloudResult) return cloudResult;
    return localLimiter.consumeMulti(buckets);
  };

  app.post("/api/watch/progress/batch", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const resolved = await resolveWatchSession(c);
    if (resolved.kind !== "authenticated") {
      return c.json({ error: "Authentication required" }, 401);
    }
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const gameIdsRaw =
      raw && typeof raw === "object" && !Array.isArray(raw) && "gameIds" in raw
        ? (raw as { gameIds: unknown }).gameIds
        : null;
    if (!Array.isArray(gameIdsRaw) || gameIdsRaw.length > WATCH_PROGRESS_BATCH_LIMIT) {
      return c.json({ error: `gameIds must be an array of at most ${WATCH_PROGRESS_BATCH_LIMIT} IDs` }, 400);
    }
    const validIds: string[] = [];
    for (const candidate of gameIdsRaw) {
      if (!isValidWatchGameId(candidate)) {
        return c.json({ error: "Invalid game identifier in batch" }, 400);
      }
      validIds.push(candidate);
    }
    const items = await readUserWatchProgressBatch(db, resolved.session.userId, validIds);
    return c.json({ items });
  });

  app.get("/api/watch/progress/:gameId", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const resolved = await resolveWatchSession(c);
    if (resolved.kind !== "authenticated") {
      return c.json({ error: "Authentication required" }, 401);
    }
    const gameId = c.req.param("gameId") ?? "";
    if (!isValidWatchGameId(gameId)) {
      return c.json({ error: "Invalid game identifier" }, 400);
    }
    const progress = await readUserWatchProgress(db, resolved.session.userId, gameId);
    return c.json({ progress });
  });

  const handleSaveProgress = async (c: Context<WatchRouteEnv>) => {
    c.header("Cache-Control", "private, no-store");
    const resolved = await resolveWatchSession(c);
    if (resolved.kind !== "authenticated") {
      return c.json({ error: "Authentication required" }, 401);
    }
    const gameId = c.req.param("gameId") ?? "";
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = parseWatchProgressPayload(gameId, raw, nowMs());
    if (!parsed) {
      return c.json({ error: "Invalid watch progress payload" }, 400);
    }
    const limitResult = await consumeRateLimits([
      { key: `watch:progress:${resolved.session.userId}`, limit: 120, windowMs: WATCH_RATE_WINDOW_MS },
    ]);
    if (!limitResult.allowed) {
      c.header("Retry-After", String(limitResult.retryAfterSeconds));
      return c.json({ error: "Too many progress updates" }, 429);
    }
    try {
      const result = await saveUserWatchProgress(db, resolved.session.userId, parsed, {
        nowMs: nowMs(),
        isDatabaseWarm: options.isDatabaseWarm,
        projectionStore: options.projectionStore,
      });
      return c.json({ ok: true, saved: result.saved });
    } catch (error) {
      if (error instanceof WatchUserDeletedError) {
        return c.json({ error: "Authentication required" }, 401);
      }
      throw error;
    }
  };

  app.put("/api/watch/progress/:gameId", handleSaveProgress);
  app.post("/api/watch/progress/:gameId", handleSaveProgress);

  app.post("/api/watch/view", async (c) => {
    c.header("Cache-Control", "no-store");
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = parseWatchViewPayload(raw);
    if (!parsed) {
      return c.json({ error: "Invalid watch view payload" }, 400);
    }
    const resolved = await resolveWatchSession(c);
    if (resolved.kind === "deleted") {
      return c.json({ error: "Authentication required" }, 401);
    }
    const session = resolved.kind === "authenticated" ? resolved.session : null;
    const viewer = buildViewerIdentity(c, session);
    const buckets: FixedWindowBucketSpec[] = session
      ? [{ key: `watch:view:user:${session.userId}`, limit: 60, windowMs: WATCH_RATE_WINDOW_MS }]
      : [
          { key: `watch:view:viewer:${hashViewerKey(viewer.clientIp)}`, limit: 60, windowMs: WATCH_RATE_WINDOW_MS },
          { key: `watch:view:peer:${requestWatchPeerBucket(c)}`, limit: peerAggregateLimit, windowMs: WATCH_RATE_WINDOW_MS },
        ];
    const limitResult = await consumeRateLimits(buckets);
    if (!limitResult.allowed) {
      c.header("Retry-After", String(limitResult.retryAfterSeconds));
      return c.json({ error: "Too many watch view requests" }, 429);
    }
    await ensureFallbackDatabaseReady();
    const result = await recordWatchView(db, viewer, parsed, {
      nowMs: nowMs(),
      isDatabaseWarm: options.isDatabaseWarm,
      projectionStore: options.projectionStore,
    });
    return c.json(result);
  });

  app.post("/api/watch/moment-reaction", async (c) => {
    c.header("Cache-Control", "no-store");
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = parseWatchMomentReactionPayload(raw);
    if (!parsed) {
      return c.json({ error: "Invalid moment reaction payload" }, 400);
    }
    const resolved = await resolveWatchSession(c);
    if (resolved.kind === "deleted") {
      return c.json({ error: "Authentication required" }, 401);
    }
    const session = resolved.kind === "authenticated" ? resolved.session : null;
    const viewer = buildViewerIdentity(c, session);
    const buckets: FixedWindowBucketSpec[] = session
      ? [{ key: `watch:reaction:user:${session.userId}`, limit: 90, windowMs: WATCH_RATE_WINDOW_MS }]
      : [
          { key: `watch:reaction:viewer:${hashViewerKey(viewer.clientIp)}`, limit: 90, windowMs: WATCH_RATE_WINDOW_MS },
          { key: `watch:reaction:peer:${requestWatchPeerBucket(c)}`, limit: peerAggregateLimit, windowMs: WATCH_RATE_WINDOW_MS },
        ];
    const limitResult = await consumeRateLimits(buckets);
    if (!limitResult.allowed) {
      c.header("Retry-After", String(limitResult.retryAfterSeconds));
      return c.json({ error: "Too many reaction requests" }, 429);
    }
    await ensureFallbackDatabaseReady();
    try {
      const result = await recordWatchMomentReaction(db, viewer, parsed, {
        nowMs: nowMs(),
        isDatabaseWarm: options.isDatabaseWarm,
        projectionStore: options.projectionStore,
      });
      if (result.reason === "cap_exceeded") {
        return c.json({ ...result, error: "Reaction limit reached for this game" }, 429);
      }
      return c.json(result);
    } catch (error) {
      if (error instanceof WatchUserDeletedError) {
        return c.json({ error: "Authentication required" }, 401);
      }
      throw error;
    }
  });

  return app;
}
