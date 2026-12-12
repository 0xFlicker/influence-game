import {CURRENT_INFLUENCE_GAME_SCHEMA_VERSION} from "@influence/engine/influence-game-schema";
import { CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION } from "@influence/engine/influence-decision-speech";
import { CURRENT_EMPOWER_REVOTE_VERSION } from "@influence/engine/empower-revote-rules";
import { DEFAULT_CONVERSATION_POLICY } from "@influence/engine";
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
import { eq, desc, and, inArray, isNull, or, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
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
import { generateUniqueSlug } from "../lib/slug.js";
import { getGameSeasonIdentityMap } from "../lib/game-season.js";
import { gameOwnerClaimErrorBody } from "../lib/game-owner-claim-response.js";
import {
  DEFAULT_FORMAT_MANIFEST,
  MAX_NEW_GAME_PLAYERS,
} from "@influence/engine";
import {
  validateGameStartReadiness,
} from "../services/game-lifecycle.js";
import {
  requestGameStart,
} from "../services/game-ownership.js";
import {
  currentCaptureVersionFields,
  initialGameTranscriptStateValues,
} from "../services/transcript-capture.js";
import { getRedactedKernelHealth } from "../services/game-kernel-health.js";
import { tryRefreshGameWatchStateSummary } from "../services/game-watch-state-summary.js";
import { refreshPublicProjectionsBestEffort } from "../services/public-read-projections.js";
import { bindFreeGameToActiveSeason, getActiveSeason } from "../services/seasons.js";
import { enqueueSeasonalDrawNotificationsInTransaction } from "../services/browser-notifications.js";
import {
  deferDailyFreePrompt,
  acquireDailyFreeLocks,
  getQueueStatus,
  joinQueue,
  leaveQueue,
  QueueEnrollmentError,
  dailyFreeDrawEligibility,
} from "../services/queue-enrollment.js";
import { AgentProfileManagementError } from "../services/agent-profile-management.js";
import { requestPosthogSessionId } from "../services/campaign-conversions.js";
import { getNextFreeGameTime, getNextDailyFreeDrawAt } from "../services/free-game-schedule.js";
import { admitOwnedSeatInTransaction } from "../services/owned-seat-projection.js";
import {
  dailyFreeModelRouting,
} from "../services/daily-provider-manifest.js";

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
    if (!idempotencyKey || idempotencyKey.length > 200) {
      return c.json({
        error: "Idempotency-Key header must contain between 1 and 200 characters.",
      }, 400);
    }

    const maxPlayers = MAX_NEW_GAME_PLAYERS;
    const minPlayers = maxPlayers;

    // Create the game
    const gameId = randomUUID();
    const slug = await generateUniqueSlug(async (s) => {
      const existing = await db.select({ id: schema.games.id }).from(schema.games).where(eq(schema.games.slug, s));
      return existing.length > 0;
    });

    const computedMaxRounds = Math.max(10, (maxPlayers - 4) + 3 + 2);
    const config = {
      conversationPolicy: { ...DEFAULT_CONVERSATION_POLICY },
      maxRounds: computedMaxRounds,
      minPlayers,
      maxPlayers,
      serviceTier: "flex",
      visualMode: false,
      personaPool: [],
      fillStrategy: "balanced",
      visibility: "public",
      slotType: "mixed",
      formatManifest: [...DEFAULT_FORMAT_MANIFEST],
      empowerRevoteVersion: CURRENT_EMPOWER_REVOTE_VERSION,
      decisionContractVersion: CURRENT_INFLUENCE_DECISION_CONTRACT_VERSION,
      gameSchemaVersion: CURRENT_INFLUENCE_GAME_SCHEMA_VERSION,
    };

    const user = c.get("user");

    let supersededGameCount = 0;
    const admission = await db.transaction(async (tx) => {
      await acquireDailyFreeLocks(tx);
      const existingDraw = (await tx.select({ id: schema.games.id, slug: schema.games.slug })
        .from(schema.games)
        .where(and(
          eq(schema.games.gameKind, "influence"),
          eq(schema.games.trackType, "free"),
          eq(schema.games.freeDrawRequestKey, idempotencyKey),
        ))
        .limit(1))[0];
      if (existingDraw) {
        return {
          drawn: false as const,
          reason: "This draw request has already created a game.",
          gameId: existingDraw.id,
          gameSlug: existingDraw.slug,
        };
      }
      const waitingGame = (await tx.select({ id: schema.games.id, slug: schema.games.slug })
        .from(schema.games)
        .where(and(
          eq(schema.games.gameKind, "influence"),
          eq(schema.games.trackType, "free"),
          eq(schema.games.status, "waiting"),
        ))
        .orderBy(desc(schema.games.createdAt), desc(schema.games.id))
        .limit(1))[0];
      if (waitingGame) {
        return {
          drawn: false as const,
          reason: "A waiting Daily Free game already exists.",
          gameId: waitingGame.id,
          gameSlug: waitingGame.slug,
        };
      }
      // Enrollment and closeout share this transaction lock. Pin one admission
      // instant so a deadline crossing during roster preparation cannot unrate it.
      const admittedAt = new Date().toISOString();
      const activeSeason = await getActiveSeason(tx, admittedAt);
      if (!activeSeason) {
        return { drawn: false as const, code: "season_intake_closed",
          reason: "Daily Free intake is closed. No season is accepting entries." };
      }
      const eligibleEntries = (await tx.select({ entry: schema.freeGameQueue }).from(schema.freeGameQueue)
        .innerJoin(schema.agentProfiles, eq(schema.freeGameQueue.agentProfileId, schema.agentProfiles.id))
        .where(dailyFreeDrawEligibility(tx))).map(row => row.entry);
      if (eligibleEntries.length < minPlayers) {
        return {
          drawn: false as const,
          reason: `Not enough eligible players in queue (${eligibleEntries.length}). Need ${minPlayers} eligible agents.`,
        };
      }
      const shuffled = [...eligibleEntries].sort(() => Math.random() - 0.5);
      const picked = shuffled.slice(0, maxPlayers);
      const pickedOwnerIds = picked.map((entry) => entry.userId);
      const suspendedGames = pickedOwnerIds.length === 0 ? [] : await tx
        .selectDistinct({ id: schema.games.id })
        .from(schema.games)
        .innerJoin(schema.gamePlayers, eq(schema.gamePlayers.gameId, schema.games.id))
        .leftJoin(
          schema.gameCompletionSettlements,
          eq(schema.gameCompletionSettlements.gameId, schema.games.id),
        )
        .where(and(
          eq(schema.games.gameKind, "influence"),
          eq(schema.games.trackType, "free"),
          eq(schema.games.status, "suspended"),
          inArray(schema.gamePlayers.userId, pickedOwnerIds),
          or(
            isNull(schema.gameCompletionSettlements.id),
            eq(schema.gameCompletionSettlements.state, "completed"),
          ),
        ));
      const supersededGameIds = suspendedGames.map((game) => game.id);
      if (supersededGameIds.length > 0) {
        const supersededAt = new Date().toISOString();
        await tx.update(schema.gameRunOwners)
          .set({
            status: "revoked",
            revokedAt: supersededAt,
            kernelHealth: "suspended",
            failureReason: "superseded_by_new_draw",
          })
          .where(and(
            inArray(schema.gameRunOwners.gameId, supersededGameIds),
            eq(schema.gameRunOwners.status, "active"),
          ));
        await tx.update(schema.games)
          .set({ status: "cancelled", endedAt: supersededAt })
          .where(and(
            inArray(schema.games.id, supersededGameIds),
            eq(schema.games.status, "suspended"),
          ));
        supersededGameCount = supersededGameIds.length;
      }
      await tx.insert(schema.games).values({
          id: gameId,
          slug,
          config: JSON.stringify({ ...config, modelRouting: await dailyFreeModelRouting(tx, activeSeason.modelManifest) }),
          status: "waiting",
          trackType: "free",
          freeDrawRequestKey: idempotencyKey,
          ...currentCaptureVersionFields(),
          minPlayers,
          maxPlayers,
          createdById: user?.id ?? null,
        });
      await tx.insert(schema.gameTranscriptStates).values(
        initialGameTranscriptStateValues(gameId),
      );

      // Add picked players to the game.
      for (const entry of picked) {
        await admitOwnedSeatInTransaction(tx, {
          playerId: randomUUID(),
          gameId,
          userId: entry.userId,
          agentProfileId: entry.agentProfileId,
        });
      }

      const pickedIds = new Set(picked.map((entry) => entry.id));
      const selectedIds = [...pickedIds];
      const missedIds = eligibleEntries
        .filter((entry) => !pickedIds.has(entry.id))
        .map((entry) => entry.id);
      if (selectedIds.length > 0) {
        await tx.update(schema.freeGameQueue)
          .set({ consecutiveMisses: 0 })
          .where(inArray(schema.freeGameQueue.id, selectedIds));
      }
      if (missedIds.length > 0) {
        await tx.update(schema.freeGameQueue)
          .set({ consecutiveMisses: sql`${schema.freeGameQueue.consecutiveMisses} + 1` })
          .where(inArray(schema.freeGameQueue.id, missedIds));
      }
      await enqueueSeasonalDrawNotificationsInTransaction(tx, {
        gameId,
        gameSlug: slug,
        picked: picked.map((entry) => ({
          userId: entry.userId,
          agentProfileId: entry.agentProfileId,
        })),
      });
      return {
        drawn: true as const,
        ...(await bindFreeGameToActiveSeason(tx, gameId, admittedAt)),
      };
    });
    if (!admission.drawn) return c.json(admission);
    await tryRefreshGameWatchStateSummary(db, gameId, "free_queue_draw");
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_changed",
      gameId,
      gameSlug: slug,
      seasonId: admission.seasonId,
    });

    return c.json({
      drawn: true,
      gameId,
      gameSlug: slug,
      playersDrawn: maxPlayers,
      totalPlayers: maxPlayers,
      supersededGameCount,
      rated: admission.rated,
      seasonId: admission.seasonId,
    }, 201);
  });

  // -------------------------------------------------------------------------
  // POST /api/free-queue/start — start today's free game (admin/scheduler)
  // -------------------------------------------------------------------------

  app.post("/api/free-queue/start", requireServiceAuth(db), requirePermission("schedule_free_game"), async (c) => {
    const requestedGameId = c.req.query("gameId")?.trim();
    const gameConditions = [
      eq(schema.games.gameKind, "influence"),
      eq(schema.games.trackType, "free"),
      eq(schema.games.status, "waiting"),
      ...(requestedGameId ? [eq(schema.games.id, requestedGameId)] : []),
    ];
    // The scheduler starts the newest waiting game. Interactive operators target
    // the exact game returned by their draw so another waiting game cannot win a race.
    const freeGames = await db
      .select()
      .from(schema.games)
      .where(and(...gameConditions))
      .orderBy(desc(schema.games.createdAt))
      .limit(1);

    if (freeGames.length === 0) {
      return c.json({ error: "No waiting free game found. Run draw first." }, 404);
    }

    const game = freeGames[0]!;
    // Previously admitted rated games may finish during closing. Do not let an
    // old unassigned free lobby bypass the between-seasons intake guard.
    if (!game.seasonId) {
      return c.json({ error: "This Daily Free game has no admitted season.",
        code: "season_admission_required" }, 409);
    }

    const currentPlayers = await db
      .select()
      .from(schema.gamePlayers)
      .where(eq(schema.gamePlayers.gameId, game.id));

    if (currentPlayers.length < MAX_NEW_GAME_PLAYERS) {
      return c.json({
        error: `Not enough players. Need at least ${MAX_NEW_GAME_PLAYERS}, have ${currentPlayers.length}`,
      }, 400);
    }

    const readiness = await validateGameStartReadiness(db, game.id);
    if (readiness.error) {
      return c.json({
        error: readiness.error,
        ...(readiness.code && { code: readiness.code }),
        ...(readiness.retryable !== undefined && { retryable: readiness.retryable }),
      }, readiness.code === "deployment_admission_closed"
        || readiness.code === "provider_admission_closed"
        ? 409
        : readiness.code === "deployment_admission_unavailable"
          || readiness.code === "provider_admission_unavailable"
          ? 503
          : 500);
    }

    const requested = await requestGameStart(db, game.id);
    if (!requested.ok) return c.json(gameOwnerClaimErrorBody(requested), requested.statusCode);
    await tryRefreshGameWatchStateSummary(db, game.id, "free_queue_start_requested");
    await refreshPublicProjectionsBestEffort(db, {
      kind: "game_changed",
      gameId: game.id,
      gameSlug: game.slug,
      seasonId: game.seasonId,
    });

    return c.json({
      started: true,
      gameId: game.id,
      gameSlug: game.slug,
      players: currentPlayers.length,
    });
  });

  return app;
}
