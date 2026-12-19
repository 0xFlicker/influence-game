import { Hono, type Context } from "hono";
import {
  WATCH_PROGRESS_BATCH_LIMIT,
  isValidWatchGameId,
  parseWatchMomentReactionPayload,
  parseWatchProgressPayload,
  parseWatchViewPayload,
} from "@influence/engine/watch-tracking";
import type { DrizzleDB } from "../db/index.js";
import { consumeCloudMultiFixedWindowRateLimits } from "../lib/aws-dynamodb-rate-limits.js";
import { isCloudWatchStateActive } from "../lib/aws-dynamodb-watch-state.js";
import { verifySessionToken, type SessionPayload } from "../middleware/auth.js";
import {
  readUserWatchProgress,
  readUserWatchProgressBatch,
  recordWatchMomentReaction,
  recordWatchView,
  saveUserWatchProgress,
  type WatchViewerIdentity,
} from "../services/watch-tracking.js";

function extractBearerToken(c: Context): string | null {
  const header = c.req.header("Authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

async function resolveOptionalStatelessSession(c: Context): Promise<SessionPayload | null> {
  const token = extractBearerToken(c);
  if (!token) return null;
  return verifySessionToken(token);
}

function resolveWatchClientIp(c: Context): string {
  const ip =
    c.req.header("cf-connecting-ip")?.trim()
    ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim()
    ?? "";
  return ip || "unknown";
}

function buildViewerIdentity(c: Context, session: SessionPayload | null): WatchViewerIdentity {
  return {
    userId: session?.userId ?? null,
    roles: session?.roles ?? [],
    clientIp: resolveWatchClientIp(c),
    userAgent: c.req.header("User-Agent") ?? "",
  };
}

export interface WatchRouteOptions {
  ensureDatabaseReady?: () => Promise<unknown>;
}

/**
 * Zero-DB replay/live watch tracking routes.
 *
 * When `HOUSE_WATCH_STATE_TABLE` (DynamoDB) is configured, every route here
 * verifies identity statelessly via HS256 JWT (`verifySessionToken`) and talks
 * exclusively to DynamoDB — zero Aurora queries, zero database wakeups.
 * When running locally without DynamoDB, falls back to local PostgreSQL tables.
 */
export function createWatchRoutes(db: DrizzleDB, options: WatchRouteOptions = {}) {
  const app = new Hono();

  const ensureFallbackDatabaseReady = async () => {
    if (!isCloudWatchStateActive() && options.ensureDatabaseReady) {
      await options.ensureDatabaseReady();
    }
  };

  app.post("/api/watch/progress/batch", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const session = await resolveOptionalStatelessSession(c);
    if (!session) {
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
    await ensureFallbackDatabaseReady();
    const items = await readUserWatchProgressBatch(db, session.userId, validIds);
    return c.json({ items });
  });

  app.get("/api/watch/progress/:gameId", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const session = await resolveOptionalStatelessSession(c);
    if (!session) {
      return c.json({ error: "Authentication required" }, 401);
    }
    const gameId = c.req.param("gameId") ?? "";
    if (!isValidWatchGameId(gameId)) {
      return c.json({ error: "Invalid game identifier" }, 400);
    }
    await ensureFallbackDatabaseReady();
    const progress = await readUserWatchProgress(db, session.userId, gameId);
    return c.json({ progress });
  });

  const handleSaveProgress = async (c: Context) => {
    c.header("Cache-Control", "private, no-store");
    const session = await resolveOptionalStatelessSession(c);
    if (!session) {
      return c.json({ error: "Authentication required" }, 401);
    }
    const gameId = c.req.param("gameId") ?? "";
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = parseWatchProgressPayload(gameId, raw, Date.now());
    if (!parsed) {
      return c.json({ error: "Invalid watch progress payload" }, 400);
    }
    const limitResult = await consumeCloudMultiFixedWindowRateLimits([
      { key: `watch:progress:${session.userId}`, limit: 120, windowMs: 60_000 },
    ]);
    if (limitResult && !limitResult.allowed) {
      c.header("Retry-After", String(limitResult.retryAfterSeconds));
      return c.json({ error: "Too many progress updates" }, 429);
    }
    await ensureFallbackDatabaseReady();
    const result = await saveUserWatchProgress(db, session.userId, parsed);
    return c.json({ ok: true, saved: result.saved });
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
    const session = await resolveOptionalStatelessSession(c);
    const viewer = buildViewerIdentity(c, session);
    const rateKey = session ? `user:${session.userId}` : `ip:${viewer.clientIp}`;
    const limitResult = await consumeCloudMultiFixedWindowRateLimits([
      { key: `watch:view:${rateKey}`, limit: 60, windowMs: 60_000 },
    ]);
    if (limitResult && !limitResult.allowed) {
      c.header("Retry-After", String(limitResult.retryAfterSeconds));
      return c.json({ error: "Too many watch view requests" }, 429);
    }
    await ensureFallbackDatabaseReady();
    const result = await recordWatchView(db, viewer, parsed);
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
    const session = await resolveOptionalStatelessSession(c);
    const viewer = buildViewerIdentity(c, session);
    const rateKey = session ? `user:${session.userId}` : `ip:${viewer.clientIp}`;
    const limitResult = await consumeCloudMultiFixedWindowRateLimits([
      { key: `watch:reaction:${rateKey}`, limit: 90, windowMs: 60_000 },
    ]);
    if (limitResult && !limitResult.allowed) {
      c.header("Retry-After", String(limitResult.retryAfterSeconds));
      return c.json({ error: "Too many reaction requests" }, 429);
    }
    await ensureFallbackDatabaseReady();
    const result = await recordWatchMomentReaction(db, viewer, parsed);
    return c.json(result);
  });

  return app;
}
