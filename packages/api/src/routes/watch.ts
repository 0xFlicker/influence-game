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
  isCloudAuthStateActive,
  isDynamoAuthUnavailableError,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  isCloudWatchStateActive,
  WatchBatchReadIncompleteError,
  WatchUserDeletedError,
} from "../lib/aws-dynamodb-watch-state.js";
import { validateAuthenticatedHumanSession } from "../middleware/auth.js";
import { authStateUnavailableResponse } from "../middleware/database-wake.js";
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
const WATCH_PROGRESS_READ_IDS_PER_MIN = 600;
const WATCH_PROGRESS_READ_PEER_IDS_PER_MIN = 3_000;
const WATCH_RATE_WINDOW_MS = 60_000;

class LocalFixedWindowRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number) {}

  consumeMulti(buckets: readonly FixedWindowBucketSpec[]): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const now = this.now();
    for (const spec of buckets) {
      const cost = Math.max(1, Math.floor(spec.cost ?? 1));
      const existing = this.buckets.get(spec.key);
      if (cost > spec.limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(spec.windowMs / 1_000)),
        };
      }
      if (existing && existing.resetAt > now && existing.count + cost > spec.limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1_000)),
        };
      }
    }
    for (const spec of buckets) {
      const cost = Math.max(1, Math.floor(spec.cost ?? 1));
      let existing = this.buckets.get(spec.key);
      if (!existing || existing.resetAt <= now) {
        this.prune(now);
        existing = { count: 0, resetAt: now + spec.windowMs };
        this.buckets.set(spec.key, existing);
      }
      existing.count += cost;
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
  | { kind: "rejected"; status: 401 | 403; error: string; code?: string }
  | { kind: "auth_unavailable"; error: unknown }
  | { kind: "authenticated"; userId: string; roles: string[] };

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

function buildViewerIdentity(
  c: Context<WatchRouteEnv>,
  session: { userId: string; roles: string[] } | null,
): WatchViewerIdentity {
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
  allowedOrigins?: ReadonlySet<string>;
  nowMs?: () => number;
  anonymousPeerAggregateLimit?: number;
  progressReadIdsPerMin?: number;
  progressReadPeerIdsPerMin?: number;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function configuredAllowedWatchOrigins(extra?: ReadonlySet<string>): Set<string> {
  const allowed = new Set<string>();
  const raw = [
    process.env.CORS_ORIGINS ?? "",
    process.env.CORS_ORIGIN ?? "",
    process.env.APP_URL ?? "",
    process.env.WEB_URL ?? "",
    process.env.PUBLIC_WEB_URL ?? "",
  ].join(",");
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      allowed.add(new URL(trimmed).origin.toLowerCase());
    } catch {
      // Ignore malformed env entries.
    }
  }
  if (extra) {
    for (const origin of extra) {
      try {
        allowed.add(new URL(origin).origin.toLowerCase());
      } catch {
        allowed.add(origin.toLowerCase());
      }
    }
  }
  return allowed;
}

function hasJsonContentType(c: Context<WatchRouteEnv>): boolean {
  const mediaType = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function isTrustedWatchOrigin(
  c: Context<WatchRouteEnv>,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const secFetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  const originHeader = c.req.header("origin")?.trim();

  if (originHeader) {
    let originUrl: URL;
    try {
      originUrl = new URL(originHeader);
    } catch {
      return false;
    }
    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
      return false;
    }

    const normalizedOrigin = originUrl.origin.toLowerCase();
    if (allowedOrigins.has(normalizedOrigin)) {
      return true;
    }

    if (secFetchSite === "cross-site") {
      return false;
    }

    const rawRequestHost = c.req.header("host")?.split(",")[0]?.trim().toLowerCase()
      ?? (() => {
        try {
          return new URL(c.req.url).host.toLowerCase();
        } catch {
          return undefined;
        }
      })();
    if (
      rawRequestHost
      && originUrl.host.toLowerCase() === rawRequestHost
      && (process.env.NODE_ENV !== "production" || originUrl.protocol === "https:")
    ) {
      return true;
    }

    if (process.env.NODE_ENV !== "production" && rawRequestHost) {
      const reqHostname = rawRequestHost.startsWith("[")
        ? rawRequestHost.slice(0, rawRequestHost.indexOf("]") + 1)
        : rawRequestHost.split(":")[0] ?? "";
      if (LOOPBACK_HOSTS.has(reqHostname) && LOOPBACK_HOSTS.has(originUrl.hostname.toLowerCase())) {
        return true;
      }
    }

    return false;
  }

  // No Origin header: reject cross-site fetch metadata; non-browser / same-origin
  // callers without Origin still must send `Content-Type: application/json`.
  return secFetchSite !== "cross-site";
}

/**
 * Zero-DB replay/live watch tracking routes.
 *
 * When `HOUSE_WATCH_STATE_TABLE` and `HOUSE_AUTH_STATE_TABLE` (DynamoDB) are
 * configured, every route here validates Bearer sessions against cloud auth
 * state via `validateAuthenticatedHumanSession` (enforcing `deletedAt`,
 * `bannedAt`, `revokedBeforeMs`, service-account blocks, and legal acceptance)
 * plus the defense-in-depth watch-state deletion tombstone (`USER#<id> / DELETED`),
 * talking exclusively to DynamoDB on cache hits — zero Aurora queries, zero
 * database wakeups. Falls back to PostgreSQL when cloud tables are unconfigured.
 */
export function createWatchRoutes(db: DrizzleDB, options: WatchRouteOptions = {}) {
  const app = new Hono<WatchRouteEnv>();
  const nowMs = options.nowMs ?? (() => Date.now());
  const peerAggregateLimit = options.anonymousPeerAggregateLimit ?? WATCH_ANON_PEER_AGGREGATE_LIMIT;
  const progressReadUserLimit = options.progressReadIdsPerMin ?? WATCH_PROGRESS_READ_IDS_PER_MIN;
  const progressReadPeerLimit = options.progressReadPeerIdsPerMin ?? WATCH_PROGRESS_READ_PEER_IDS_PER_MIN;
  const localLimiter = new LocalFixedWindowRateLimiter(nowMs);
  const allowedOrigins = configuredAllowedWatchOrigins(options.allowedOrigins);

  const rejectUntrustedWrite = (c: Context<WatchRouteEnv>): Response | null => {
    if (!isTrustedWatchOrigin(c, allowedOrigins)) {
      return c.json({ error: "Cross-site watch requests are not permitted" }, 403);
    }
    if (!hasJsonContentType(c)) {
      return c.json({ error: "Content-Type must be application/json" }, 415);
    }
    return null;
  };

  const ensureFallbackDatabaseReady = async () => {
    if (!isCloudWatchStateActive() && options.ensureDatabaseReady) {
      await options.ensureDatabaseReady();
    }
  };

  const rejectWatchSessionResponse = (
    c: Context<WatchRouteEnv>,
    resolved: Exclude<ResolvedWatchSession, { kind: "anonymous" | "authenticated" }>,
  ): Response => {
    if (resolved.kind === "auth_unavailable") {
      return authStateUnavailableResponse(c, resolved.error);
    }
    return c.json(
      resolved.code ? { error: resolved.error, code: resolved.code } : { error: resolved.error },
      resolved.status,
    );
  };

  const resolveWatchSession = async (c: Context<WatchRouteEnv>): Promise<ResolvedWatchSession> => {
    const token = extractBearerToken(c);
    if (!token) return { kind: "anonymous" };
    if (!isCloudAuthStateActive() && options.ensureDatabaseReady) {
      await options.ensureDatabaseReady();
    }
    let validated: Awaited<ReturnType<typeof validateAuthenticatedHumanSession>>;
    try {
      validated = await validateAuthenticatedHumanSession(db, token, {
        ensureDatabaseReady: options.ensureDatabaseReady,
      });
    } catch (error) {
      if (isDynamoAuthUnavailableError(error)) {
        return { kind: "auth_unavailable", error };
      }
      throw error;
    }
    if (!validated.ok) {
      return {
        kind: "rejected",
        status: validated.status,
        error: validated.error,
        ...(validated.code ? { code: validated.code } : {}),
      };
    }
    if (isCloudWatchStateActive() && await isWatchUserDeleted(db, validated.user.id)) {
      return { kind: "rejected", status: 401, error: "User not found" };
    }
    return {
      kind: "authenticated",
      userId: validated.user.id,
      roles: validated.snapshot.roles,
    };
  };

  const consumeRateLimits = async (
    buckets: readonly FixedWindowBucketSpec[],
  ): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> => {
    const cloudResult = await consumeCloudMultiFixedWindowRateLimits(buckets, { nowMs: nowMs() });
    if (cloudResult) return cloudResult;
    return localLimiter.consumeMulti(buckets);
  };

  const consumeProgressReadQuota = (
    c: Context<WatchRouteEnv>,
    userId: string,
    readCost: number,
  ) => {
    const cost = Math.max(1, Math.floor(readCost));
    return consumeRateLimits([
      {
        key: `watch:progress-read:user:${userId}`,
        limit: progressReadUserLimit,
        windowMs: WATCH_RATE_WINDOW_MS,
        cost,
      },
      {
        key: `watch:progress-read:peer:${requestWatchPeerBucket(c)}`,
        limit: progressReadPeerLimit,
        windowMs: WATCH_RATE_WINDOW_MS,
        cost,
      },
    ]);
  };

  app.post("/api/watch/progress/batch", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const blocked = rejectUntrustedWrite(c);
    if (blocked) return blocked;
    const resolved = await resolveWatchSession(c);
    if (resolved.kind === "anonymous") {
      return c.json({ error: "Authentication required" }, 401);
    }
    if (resolved.kind !== "authenticated") {
      return rejectWatchSessionResponse(c, resolved);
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
    const uniqueIds = [...new Set(validIds)];
    const readCost = Math.max(1, uniqueIds.length);
    const limitResult = await consumeProgressReadQuota(c, resolved.userId, readCost);
    if (!limitResult.allowed) {
      c.header("Retry-After", String(limitResult.retryAfterSeconds));
      return c.json({ error: "Too many watch progress read requests" }, 429);
    }
    await ensureFallbackDatabaseReady();
    try {
      const items = await readUserWatchProgressBatch(db, resolved.userId, uniqueIds);
      return c.json({ items });
    } catch (error) {
      if (error instanceof WatchBatchReadIncompleteError) {
        c.header("Retry-After", "1");
        return c.json({ error: "Watch progress batch temporarily incomplete; retry shortly" }, 503);
      }
      throw error;
    }
  });

  app.get("/api/watch/progress/:gameId", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const resolved = await resolveWatchSession(c);
    if (resolved.kind === "anonymous") {
      return c.json({ error: "Authentication required" }, 401);
    }
    if (resolved.kind !== "authenticated") {
      return rejectWatchSessionResponse(c, resolved);
    }
    const gameId = c.req.param("gameId") ?? "";
    if (!isValidWatchGameId(gameId)) {
      return c.json({ error: "Invalid game identifier" }, 400);
    }
    const limitResult = await consumeProgressReadQuota(c, resolved.userId, 1);
    if (!limitResult.allowed) {
      c.header("Retry-After", String(limitResult.retryAfterSeconds));
      return c.json({ error: "Too many watch progress read requests" }, 429);
    }
    await ensureFallbackDatabaseReady();
    const progress = await readUserWatchProgress(db, resolved.userId, gameId);
    return c.json({ progress });
  });

  const handleSaveProgress = async (c: Context<WatchRouteEnv>) => {
    c.header("Cache-Control", "private, no-store");
    const blocked = rejectUntrustedWrite(c);
    if (blocked) return blocked;
    const resolved = await resolveWatchSession(c);
    if (resolved.kind === "anonymous") {
      return c.json({ error: "Authentication required" }, 401);
    }
    if (resolved.kind !== "authenticated") {
      return rejectWatchSessionResponse(c, resolved);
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
      { key: `watch:progress:${resolved.userId}`, limit: 120, windowMs: WATCH_RATE_WINDOW_MS },
    ]);
    if (!limitResult.allowed) {
      c.header("Retry-After", String(limitResult.retryAfterSeconds));
      return c.json({ error: "Too many progress updates" }, 429);
    }
    await ensureFallbackDatabaseReady();
    try {
      const result = await saveUserWatchProgress(db, resolved.userId, parsed, {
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
    const blocked = rejectUntrustedWrite(c);
    if (blocked) return blocked;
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
    if (resolved.kind === "rejected" || resolved.kind === "auth_unavailable") {
      return rejectWatchSessionResponse(c, resolved);
    }
    const session = resolved.kind === "authenticated" ? resolved : null;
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
    const blocked = rejectUntrustedWrite(c);
    if (blocked) return blocked;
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
    if (resolved.kind === "rejected" || resolved.kind === "auth_unavailable") {
      return rejectWatchSessionResponse(c, resolved);
    }
    const session = resolved.kind === "authenticated" ? resolved : null;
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
