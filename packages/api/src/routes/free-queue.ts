/**
 * Free Game Queue API routes.
 *
 * Player endpoints:
 *   GET    /api/free-queue              — queue status (count, user's entry, next game time)
 *   POST   /api/free-queue/join         — add agent to queue
 *   DELETE /api/free-queue/leave        — remove user's entry
 *   GET    /api/free-queue/leaderboard  — top 100 by ELO
 *
 * Admin/scheduler endpoints:
 *   POST   /api/free-queue/draw         — daily draw: pick players, create game
 *   POST   /api/free-queue/start        — start today's free game
 */

import { Hono } from "hono";
import { eq, desc, and, sql } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import {
  requireAuth,
  requireServiceAuth,
  requirePermission,
  optionalAuth,
  type AuthEnv,
} from "../middleware/auth.js";
import { DATABASE_STATE_HEADER, databaseWakingResponse } from "../middleware/database-wake.js";
import {
  readPublicLeaderboardProjection,
  readPublicSeasonBundleSnapshot,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { getGameSeasonIdentityMap } from "../lib/game-season.js";
import { getRedactedKernelHealth } from "../services/game-kernel-health.js";
import { getActiveSeason } from "../services/seasons.js";
import {
  deferDailyFreePrompt,
  getQueueStatus,
  joinQueue,
  leaveQueue,
  QueueEnrollmentError,
} from "../services/queue-enrollment.js";
import { AgentProfileManagementError } from "../services/agent-profile-management.js";
import { requestPosthogSessionId } from "../services/campaign-conversions.js";
import { getNextFreeGameTime, getNextDailyFreeDrawAt } from "../services/free-game-schedule.js";
import {
  executeFreeGameDraw,
  executeFreeGameStart,
  MAX_FREE_DRAW_IDEMPOTENCY_KEY_LENGTH,
} from "../services/free-queue-scheduler.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface FreeQueueRoutesOptions {
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  store?: PublicProjectionStore;
}

export function createFreeQueueRoutes(db: DrizzleDB, options: FreeQueueRoutesOptions = {}) {
  const app = new Hono<AuthEnv>();
  const readOptions = {
    ...(options.ensureDatabaseReady ? { ensureDatabaseReady: options.ensureDatabaseReady } : {}),
    ...(options.store ? { store: options.store } : {}),
  };

  // -------------------------------------------------------------------------
  // GET /api/free-queue — queue status
  // -------------------------------------------------------------------------

  app.get("/api/free-queue", async (c, next) => {
    // Anonymous callers receive strictly public queue state directly from S3
    // with zero DB queries. Authenticated callers fall through to optionalAuth.
    const authHeader = c.req.header("Authorization");
    if (!authHeader || !authHeader.trim()) {
      try {
        const bundle = await readPublicSeasonBundleSnapshot(db, null, readOptions);
        const pq = bundle.data.publicQueue;
        c.header(PROJECTION_HEADER, bundle.source);
        c.header(DATABASE_STATE_HEADER, bundle.dbState);
        return c.json({
          acceptingSeasonId: pq.acceptingSeasonId,
          count: pq.count,
          userEntry: null,
          eligibility: null,
          ineligibilityReason: null,
          promptEligible: false,
          relevantGame: null,
          nextDrawAt: pq.nextDrawAt,
          nextGameTime: pq.nextGameTime,
          todayGame: pq.todayGame,
        });
      } catch (error) {
        if (isTransientDatabaseWakeError(error)) {
          options.onDatabaseWakeFailure?.();
          return databaseWakingResponse(c, error);
        }
        throw error;
      }
    }
    await next();
  }, optionalAuth(db), async (c) => {
    const user = c.get("user");
    let userEntry = null;
    let personalized = null;
    if (user) {
      personalized = await getQueueStatus(db, { userId: user.id });
      const entry = personalized.queue.entry;
      if (entry) {
        userEntry = {
          agentProfileId: entry.agent.id,
          agentName: entry.agent.displayName,
          joinedAt: entry.joinedAt,
        };
      }
    }

    const queueCount = personalized?.queue.count
      ?? (await db.select({ count: sql<number>`count(*)::int` }).from(schema.freeGameQueue))[0]?.count
      ?? 0;
    const todayGame = personalized?.latestGame ?? (await db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        status: schema.games.status,
        seasonId: schema.games.seasonId,
        createdAt: schema.games.createdAt,
      })
      .from(schema.games)
      .where(and(eq(schema.games.gameKind, "influence"), eq(schema.games.trackType, "free")))
      .orderBy(desc(schema.games.createdAt))
      .limit(1))[0];

    const seasonById = await getGameSeasonIdentityMap(db, [todayGame?.seasonId ?? null]);

    return c.json({
      acceptingSeasonId: (await getActiveSeason(db))?.id ?? null,
      count: queueCount,
      userEntry,
      eligibility: personalized?.queue.eligibility ?? null,
      ineligibilityReason: personalized?.queue.ineligibilityReason ?? null,
      promptEligible: personalized?.promptEligible ?? false,
      relevantGame: personalized?.relevantGame ?? null,
      nextDrawAt: getNextDailyFreeDrawAt(),
      nextGameTime: getNextFreeGameTime(),
      todayGame: todayGame
        ? {
            id: todayGame.id,
            slug: todayGame.slug,
            status: todayGame.status,
            season: todayGame.seasonId ? seasonById.get(todayGame.seasonId) : undefined,
            kernelHealth: await getRedactedKernelHealth(db, todayGame.id),
          }
        : null,
    });
  });

  // -------------------------------------------------------------------------
  // POST /api/free-queue/join — add agent to queue
  // -------------------------------------------------------------------------

  app.post("/api/free-queue/join", requireAuth(db), async (c) => {
    const user = c.get("user");
    const body = await parseJsonBody(c, "POST /api/free-queue/join");
    if (!body?.agentProfileId) {
      return c.json({ error: "agentProfileId is required" }, 400);
    }

    try {
      const result = await joinQueue(db, {
        userId: user.id,
        posthogSessionId: requestPosthogSessionId(c.req.raw.headers, body.posthogSessionId),
      }, {
        queueType: "daily-free",
        agentId: body.agentProfileId,
        expectedSeasonId: body.expectedSeasonId,
      });
      return c.json({
        id: result.queue.entryId,
        agentProfileId: result.agent!.id,
        agentName: result.agent!.displayName,
        joinedAt: result.queue.joinedAt,
        status: result.queue.status,
      }, result.queue.status === "already-queued" ? 200 : 201);
    } catch (error) {
      if (error instanceof QueueEnrollmentError || error instanceof AgentProfileManagementError) {
        return c.json({ error: error.message, code: error.code }, error.statusCode as 400);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // DELETE /api/free-queue/leave — remove user's entry
  // -------------------------------------------------------------------------

  app.delete("/api/free-queue/leave", requireAuth(db), async (c) => {
    const user = c.get("user");
    try {
      const result = await leaveQueue(db, { userId: user.id }, { expectedSeasonId: c.req.query("expectedSeasonId") });
      return c.json({ removed: result.queue.status === "left-queue" });
    } catch (error) {
      if (error instanceof QueueEnrollmentError) {
        return c.json({ error: error.message, code: error.code }, error.statusCode as 400);
      }
      throw error;
    }
  });

  app.post("/api/free-queue/maybe-later", requireAuth(db), async (c) => {
    const user = c.get("user");
    try {
      return c.json(await deferDailyFreePrompt(db, { userId: user.id }));
    } catch (error) {
      if (error instanceof QueueEnrollmentError) {
        return c.json({ error: error.message, code: error.code }, error.statusCode as 400);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/free-queue/leaderboard — account-level leaderboard (top 100 by ELO)
  // -------------------------------------------------------------------------

  app.get("/api/free-queue/leaderboard", async (c) => {
    try {
      const result = await readPublicLeaderboardProjection(db, readOptions);
      c.header(PROJECTION_HEADER, result.source);
      c.header(DATABASE_STATE_HEADER, result.dbState);
      c.header("Content-Type", "application/json; charset=utf-8");
      return c.body(result.body, 200);
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        options.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/free-queue/draw — daily draw (admin/scheduler)
  // -------------------------------------------------------------------------

  app.post("/api/free-queue/draw", requireServiceAuth(db), requirePermission("schedule_free_game"), async (c) => {
    const idempotencyKey = c.req.header("Idempotency-Key")?.trim();
    if (!idempotencyKey || idempotencyKey.length > MAX_FREE_DRAW_IDEMPOTENCY_KEY_LENGTH) {
      return c.json({
        error: "Idempotency-Key header must contain between 1 and 200 characters.",
      }, 400);
    }

    const user = c.get("user");
    const result = await executeFreeGameDraw(db, {
      idempotencyKey,
      createdById: user?.id ?? null,
    });
    if (!result.drawn) {
      return c.json(result);
    }
    return c.json(result, 201);
  });

  // -------------------------------------------------------------------------
  // POST /api/free-queue/start — start today's free game (admin/scheduler)
  // -------------------------------------------------------------------------

  app.post("/api/free-queue/start", requireServiceAuth(db), requirePermission("schedule_free_game"), async (c) => {
    const requestedGameId = c.req.query("gameId")?.trim();
    const result = await executeFreeGameStart(db, { gameId: requestedGameId });
    if (!result.started) {
      return c.json(result.body, result.statusCode);
    }
    return c.json(result);
  });

  return app;
}
