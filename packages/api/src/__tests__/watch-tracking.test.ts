import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME } from "@influence/engine/watch-tracking";
import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { createSessionToken } from "../middleware/auth.js";
import { createDatabaseWakeController, isDeferredDatabaseWakePath } from "../middleware/database-wake.js";
import { createWatchRoutes } from "../routes/watch.js";
import { createAdminRoutes } from "../routes/admin.js";
import { createWerewolfAdminRoutes } from "../routes/werewolf-admin.js";
import { createWerewolfRoutes } from "../routes/werewolf.js";
import { createLambdaSqsEventRoutes } from "../routes/lambda-sqs-events.js";
import { executeAsyncJob, parseAsyncJobEnvelope, type AsyncJobEnvelope } from "../services/async-job-runner.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { banAccountInTransaction, unbanAccountInTransaction } from "../services/account-bans.js";
import { deleteAccount } from "../services/account-deletion.js";
import { processAccountDeletionTask } from "../services/account-deletion-worker.js";
import {
  createInMemoryCloudAuthStateTransport,
  DynamoAuthUnavailableError,
  setCloudAuthStateTransportForTests,
} from "../lib/aws-dynamodb-auth-state.js";
import { syncUserAuthSnapshotToCloud } from "../services/auth-state-sync.js";
import {
  setCloudWatchStateTransportForTests,
  WatchBatchReadIncompleteError,
  type CloudDirtyWatchGame,
  type CloudMomentReactionRecord,
  type CloudWatchGameStats,
  type CloudWatchStateTransport,
} from "../lib/aws-dynamodb-watch-state.js";
import {
  clearVerifiedWatchGameCacheForTests,
  flushDirtyWatchStateToPostgres,
  flushDirtyWatchStatsForAdminBestEffort,
  registerWatchableGameBestEffort,
} from "../services/watch-tracking.js";
import {
  createMemoryPublicProjectionStore,
  readPublicGameEntrySnapshot,
} from "../services/public-read-projections.js";
import { setupTestDB } from "./test-utils.js";

process.env.JWT_SECRET ??= "test-watch-tracking-jwt-secret-32chars!";

let db: DrizzleDB;

async function insertUser(id = randomUUID(), roles: string[] = []) {
  await db.insert(schema.users).values({
    id,
    publicId: randomUUID(),
    displayName: `Viewer ${id.slice(0, 6)}`,
  });
  for (const roleName of roles) {
    const [role] = await db.select().from(schema.roles).where(eq(schema.roles.name, roleName));
    if (role) {
      await db.insert(schema.userRoles).values({ userId: id, roleId: role.id }).onConflictDoNothing();
    }
  }
  return id;
}

async function insertGame(gameKind: "influence" | "werewolf" = "influence") {
  const id = randomUUID();
  const slug = `${gameKind}-${id.slice(0, 8)}`;
  await db.insert(schema.games).values({
    id,
    slug,
    gameKind,
    status: "completed",
    maxPlayers: 6,
    config: JSON.stringify({ maxPlayers: 6, maxRounds: 6, visibility: "public" }),
    createdAt: new Date().toISOString(),
  });
  return { id, slug };
}

beforeEach(async () => {
  setCloudWatchStateTransportForTests(null);
  setCloudAuthStateTransportForTests(null);
  clearVerifiedWatchGameCacheForTests();
  db = await setupTestDB();
});

afterEach(() => {
  setCloudWatchStateTransportForTests(null);
  setCloudAuthStateTransportForTests(null);
  clearVerifiedWatchGameCacheForTests();
});

describe("Watch tracking API, Postgres fallback, lazy flush, and admin stats", () => {
  test("zero-DB wake paths cover all /api/watch/* endpoints and onDatabaseWoken fires once per cold wake", async () => {
    expect(isDeferredDatabaseWakePath("/api/watch/progress/game-1", null, "GET", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/watch/progress/game-1", null, "PUT", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/watch/progress/game-1", null, "POST", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/watch/progress/batch", null, "POST", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/watch/view", null, "POST", false)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/watch/moment-reaction", null, "POST", false)).toBe(true);

    let wokenCalls = 0;
    let clock = 10_000;
    const wake = createDatabaseWakeController(db, {
      enabled: true,
      now: () => clock,
      waitForReady: async () => {},
      onDatabaseWoken: () => {
        wokenCalls++;
      },
    });
    expect(await wake.ensureReady()).toBe("woken");
    expect(wokenCalls).toBe(1);
    clock += 1_000;
    expect(await wake.ensureReady()).toBe("warm");
    expect(wokenCalls).toBe(1);
  });

  test("saves and batch-reads authenticated progress with LWW semantics", async () => {
    const userId = await insertUser();
    const g1 = await insertGame("influence");
    const g2 = await insertGame("werewolf");
    const token = await createSessionToken(userId);
    const app = createWatchRoutes(db);

    const unauth = await app.request(`/api/watch/progress/${g1.id}`);
    expect(unauth.status).toBe(401);

    const nowMs = Date.now();
    const save1 = await app.request(`/api/watch/progress/${g1.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        gameKind: "influence",
        cueKey: "r2:speech:4",
        elapsedMs: 2500,
        canonicalSequence: 14,
        progressRatio: 0.42,
        completed: false,
        followingLive: false,
        updatedAtMs: nowMs,
      }),
    });
    expect(save1.status).toBe(200);
    expect(await save1.json()).toEqual({ ok: true, saved: true });

    // Stale write is ignored by LWW guard.
    const stale = await app.request(`/api/watch/progress/${g1.id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        gameKind: "influence",
        cueKey: "r1:speech:1",
        elapsedMs: 100,
        canonicalSequence: 2,
        progressRatio: 0.05,
        completed: false,
        followingLive: false,
        updatedAtMs: nowMs - 5_000,
      }),
    });
    expect(await stale.json()).toEqual({ ok: true, saved: false });

    // Save completed Werewolf replay.
    await app.request(`/api/watch/progress/${g2.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        gameKind: "werewolf",
        cueKey: "ending:result",
        elapsedMs: 9000,
        cursor: 48,
        audience: "mystery",
        progressRatio: 0.99,
        completed: true,
        followingLive: false,
        updatedAtMs: nowMs,
      }),
    });

    const fetched = await app.request(`/api/watch/progress/${g1.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(fetched.status).toBe(200);
    const fetchedBody = (await fetched.json()) as { progress: { cueKey: string; elapsedMs: number } };
    expect(fetchedBody.progress.cueKey).toBe("r2:speech:4");
    expect(fetchedBody.progress.elapsedMs).toBe(2500);

    const batch = await app.request("/api/watch/progress/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameIds: [g1.id, g2.id] }),
    });
    expect(batch.status).toBe(200);
    const batchBody = (await batch.json()) as {
      items: Record<string, { progressRatio: number; completed: boolean; audience: string | null }>;
    };
    expect(batchBody.items[g1.id]?.progressRatio).toBe(0.42);
    expect(batchBody.items[g2.id]).toMatchObject({ progressRatio: 1, completed: true, audience: "mystery" });
  });

  test("counts deduped active views, excludes bots and staff, records moment reactions, and exposes views to admin", async () => {
    await seedRBAC(db);
    const viewerId = await insertUser();
    const adminId = await insertUser(randomUUID(), ["admin"]);

    const influenceGame = await insertGame("influence");
    const werewolfGame = await insertGame("werewolf");
    const viewerToken = await createSessionToken(viewerId);
    const adminToken = await createSessionToken(adminId, { roles: ["admin"], permissions: ["view_admin"] });

    const watchApp = createWatchRoutes(db);
    const browserHeaders = {
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0",
      "cloudfront-viewer-address": "203.0.113.42:54321",
    };

    // Bot excluded
    const botRes = await watchApp.request("/api/watch/view", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "Googlebot/2.1" },
      body: JSON.stringify({ gameId: influenceGame.id, gameKind: "influence", activeSeconds: 20, playbackMode: "replay" }),
    });
    expect(await botRes.json()).toEqual({ counted: false, reason: "bot" });

    // Staff excluded
    const staffRes = await watchApp.request("/api/watch/view", {
      method: "POST",
      headers: { ...browserHeaders, Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ gameId: influenceGame.id, gameKind: "influence", activeSeconds: 20, playbackMode: "replay" }),
    });
    expect(await staffRes.json()).toEqual({ counted: false, reason: "staff" });

    // Below threshold excluded
    const shortRes = await watchApp.request("/api/watch/view", {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({
        gameId: influenceGame.id,
        gameKind: "influence",
        activeSeconds: 4,
        totalDurationSeconds: 180,
        playbackMode: "replay",
      }),
    });
    expect(await shortRes.json()).toEqual({ counted: false, reason: "threshold" });

    // Valid anonymous view counts once, then dedupes
    const anon1 = await watchApp.request("/api/watch/view", {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({ gameId: influenceGame.id, gameKind: "influence", activeSeconds: 16, playbackMode: "replay" }),
    });
    expect(await anon1.json()).toEqual({ counted: true });

    const anonDup = await watchApp.request("/api/watch/view", {
      method: "POST",
      headers: browserHeaders,
      body: JSON.stringify({ gameId: influenceGame.id, gameKind: "influence", activeSeconds: 30, playbackMode: "replay" }),
    });
    expect(await anonDup.json()).toEqual({ counted: false, reason: "duplicate" });

    // Signed-in viewer counts separately on both Influence and Werewolf
    const userView = await watchApp.request("/api/watch/view", {
      method: "POST",
      headers: { ...browserHeaders, Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({ gameId: influenceGame.id, gameKind: "influence", activeSeconds: 18, playbackMode: "replay" }),
    });
    expect(await userView.json()).toEqual({ counted: true });

    const wolfView = await watchApp.request("/api/watch/view", {
      method: "POST",
      headers: { ...browserHeaders, Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({ gameId: werewolfGame.id, gameKind: "werewolf", activeSeconds: 20, playbackMode: "replay" }),
    });
    expect(await wolfView.json()).toEqual({ counted: true });

    // Moment reactions capture intensity + boundary metadata + flip accurately
    const reactUp = await watchApp.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: { ...browserHeaders, Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({
        gameId: influenceGame.id,
        gameKind: "influence",
        cueKey: "r3:betrayal",
        previousCueKey: "r3:promise",
        sentiment: "up",
        tapCount: 4,
        elapsedMs: 650,
        cueDurationMs: 5200,
        activePart: "speech",
        playbackMode: "replay",
      }),
    });
    expect(await reactUp.json()).toEqual({ recorded: true, sentiment: "up", tapCount: 4 });

    const reactionsInDb = await db
      .select()
      .from(schema.watchMomentReactions)
      .where(eq(schema.watchMomentReactions.gameId, influenceGame.id));
    expect(reactionsInDb).toHaveLength(1);
    expect(reactionsInDb[0]).toMatchObject({
      userId: viewerId,
      cueKey: "r3:betrayal",
      previousCueKey: "r3:promise",
      sentiment: "up",
      tapCount: 4,
      boundaryDistanceMs: 650,
      activePart: "speech",
    });

    // Admin Influence & Werewolf list endpoints return accurate viewCount
    const adminApp = createAdminRoutes(db);
    const adminGamesRes = await adminApp.request("/api/admin/games", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminGamesRes.status).toBe(200);
    const adminGames = (await adminGamesRes.json()) as Array<{ id: string; viewCount: number }>;
    expect(adminGames.find((g) => g.id === influenceGame.id)?.viewCount).toBe(2);

    const werewolfAdminApp = createWerewolfAdminRoutes(db);
    const adminWolfRes = await werewolfAdminApp.request("/api/admin/werewolf", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminWolfRes.status).toBe(200);
    const adminWolfGames = (await adminWolfRes.json()) as Array<{ id: string; viewCount: number }>;
    expect(adminWolfGames.find((g) => g.id === werewolfGame.id)?.viewCount).toBe(1);

    // Account deletion removes watch progress and anonymizes personal reaction links
    await watchApp.request(`/api/watch/progress/${influenceGame.id}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${viewerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        gameKind: "influence",
        cueKey: "r3:betrayal",
        elapsedMs: 650,
        progressRatio: 0.6,
        completed: false,
        followingLive: false,
        updatedAtMs: Date.now(),
      }),
    });
    await deleteAccount(db, viewerId);
    const remainingProgress = await db
      .select()
      .from(schema.userWatchProgress)
      .where(eq(schema.userWatchProgress.userId, viewerId));
    expect(remainingProgress).toHaveLength(0);
    const anonymizedReactions = await db
      .select()
      .from(schema.watchMomentReactions)
      .where(eq(schema.watchMomentReactions.gameId, influenceGame.id));
    expect(anonymizedReactions).toHaveLength(1);
    expect(anonymizedReactions[0]?.userId).toBeNull();
  });

  test("lazy flush skips DB when clean, flushes dirty cloud views/reactions to Postgres, and wires lambda scheduled event", async () => {
    const game = await insertGame("influence");
    const dirtyEntries: CloudDirtyWatchGame[] = [];
    const cloudStats = new Map<string, CloudWatchGameStats>();
    const cloudReactions = new Map<string, CloudMomentReactionRecord[]>();
    const cleared: string[] = [];
    const deletedOrphans: string[] = [];

    const mockTransport: CloudWatchStateTransport = {
      readUserProgress: async () => null,
      readUserProgressBatch: async () => ({}),
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
      listDirtyGames: async () => [...dirtyEntries],
      readGameStats: async (id) => cloudStats.get(id) ?? null,
      listGameReactions: async (id) => cloudReactions.get(id) ?? [],
      listDirtyGameReactionsPage: async (id) => ({
        items: [...(cloudReactions.get(id) ?? [])],
        hasMore: false,
      }),
      clearDirtyGameReactionIfUnchanged: async (id, cueHash, viewerKeyHash) => {
        const list = cloudReactions.get(id) ?? [];
        cloudReactions.set(
          id,
          list.filter((r) => !(r.cueHash === cueHash && r.viewerKeyHash === viewerKeyHash)),
        );
        return true;
      },
      clearDirtyGameIfUnchanged: async (id) => {
        cleared.push(id);
        return true;
      },
      deleteOrphanGameWatchData: async (id) => {
        deletedOrphans.push(id);
      },
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    };
    setCloudWatchStateTransportForTests(mockTransport);

    // Clean pass touches zero SQL
    const clean = await flushDirtyWatchStateToPostgres(db);
    expect(clean).toEqual({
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
    });

    // Populate one existing game + one missing game ID to prove FK-safe skipping
    dirtyEntries.push(
      { gameId: game.id, dirtyAtMs: 5_000, dirtyRevision: 2, dirtyToken: "tok-g", hasViews: true, hasReactions: true },
      { gameId: "missing-game-id", dirtyAtMs: 5_000, dirtyRevision: 1, dirtyToken: "tok-m", hasViews: true, hasReactions: false },
    );
    cloudStats.set(game.id, {
      gameId: game.id,
      viewCount: 17,
      upReactionCount: 3,
      downReactionCount: 1,
      statsVersion: 4,
      updatedAtMs: 5_000,
    });
    cloudReactions.set(game.id, [
      {
        gameId: game.id,
        gameKind: "influence",
        cueHash: "hash1",
        viewerKeyHash: "vh1",
        userId: null,
        cueKey: "r4:blindside",
        previousCueKey: "r4:vote",
        sentiment: "up",
        tapCount: 5,
        elapsedMs: 300,
        cueDurationMs: 4000,
        boundaryDistanceMs: 300,
        activePart: "scene",
        audience: null,
        playbackMode: "replay",
        firstReactedAtMs: 4_800,
        updatedAtMs: 5_000,
        version: 1,
      },
    ]);

    const sqsApp = createLambdaSqsEventRoutes(db, { apiRuntimeRole: "job-worker" });
    const res = await sqsApp.request(
      "/api/internal/lambda-sqs-events",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "house.watch-state-flush" }),
      },
      { clientAddress: "127.0.0.1" },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; flushedGames: number; flushedReactions: number; skippedMissingGames: number; dbTouched: boolean };
    expect(body).toMatchObject({
      ok: true,
      flushedGames: 1,
      flushedReactions: 1,
      skippedMissingGames: 1,
      dbTouched: true,
    });
    expect(cleared).toEqual([game.id, "missing-game-id"]);
    expect(deletedOrphans).toEqual(["missing-game-id"]);

    const [pgStats] = await db.select().from(schema.gameWatchStats).where(eq(schema.gameWatchStats.gameId, game.id));
    expect(pgStats?.viewCount).toBe(17);
    expect(pgStats?.upReactionCount).toBe(3);
    expect(pgStats?.downReactionCount).toBe(1);

    const pgReactions = await db
      .select()
      .from(schema.watchMomentReactions)
      .where(eq(schema.watchMomentReactions.gameId, game.id));
    expect(pgReactions).toHaveLength(1);
    expect(pgReactions[0]?.cueKey).toBe("r4:blindside");
    expect(pgReactions[0]?.tapCount).toBe(5);
  });

  test("operator account deletion purges cloud watch data and retries durable watch_state task after transient failure", async () => {
    await seedRBAC(db);
    const sysopId = await insertUser(randomUUID(), ["sysop"]);
    const targetId = randomUUID();
    const targetPublicId = randomUUID();
    await db.insert(schema.users).values({
      id: targetId,
      publicId: targetPublicId,
      displayName: "Deleted Viewer",
    });

    const deletedUsers: string[] = [];
    let failRemaining = 2; // fail initial post-commit best-effort + first worker attempt, then succeed
    const mockTransport: CloudWatchStateTransport = {
      readUserProgress: async () => null,
      readUserProgressBatch: async () => ({}),
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
      listDirtyGames: async () => [],
      readGameStats: async () => null,
      listGameReactions: async () => [],
      listDirtyGameReactionsPage: async () => ({ items: [], hasMore: false }),
      clearDirtyGameReactionIfUnchanged: async () => true,
      clearDirtyGameIfUnchanged: async () => true,
      deleteOrphanGameWatchData: async () => {},
      isUserDeleted: async () => false,
      deleteUserWatchData: async (uid) => {
        deletedUsers.push(uid);
        if (failRemaining > 0) {
          failRemaining--;
          throw new Error("Simulated transient DynamoDB outage");
        }
        return { deletedProgressCount: 2, anonymizedReactionCount: 1 };
      },
    };
    setCloudWatchStateTransportForTests(mockTransport);

    const sysopToken = await createSessionToken(sysopId, {
      roles: ["sysop"],
      permissions: ["manage_users", "view_admin"],
    });
    const adminAccountApp = createAdminRoutes(db);
    const delRes = await adminAccountApp.request(`/api/admin/accounts/${targetPublicId}/deletion`, {
      method: "POST",
      headers: { Authorization: `Bearer ${sysopToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirmation: "Deleted Viewer" }),
    });
    expect(delRes.status).toBe(202);
    // Initial post-commit best-effort attempt ran and did not fail the HTTP response.
    expect(deletedUsers).toEqual([targetId]);

    const tasks = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.userId, targetId));
    const watchTask = tasks.find((t) => t.provider === "watch_state");
    expect(watchTask).toBeTruthy();
    expect(watchTask?.completedAt).toBeNull();

    // Mark posthog task completed so worker runs the watch_state task deterministically.
    await db
      .update(schema.accountDeletionTasks)
      .set({ completedAt: new Date(), target: null })
      .where(eq(schema.accountDeletionTasks.provider, "posthog"));

    // First durable worker attempt fails transiently -> stays pending with attempts=1.
    expect(await processAccountDeletionTask(db)).toBe(true);
    const [afterFail] = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.id, watchTask!.id));
    expect(afterFail?.completedAt).toBeNull();
    expect(afterFail?.attempts).toBe(1);

    // Next retry window succeeds -> DynamoDB watch data purged and task marked complete.
    await db
      .update(schema.accountDeletionTasks)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(schema.accountDeletionTasks.id, watchTask!.id));
    expect(await processAccountDeletionTask(db)).toBe(true);
    const [afterSuccess] = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.id, watchTask!.id));
    expect(afterSuccess?.completedAt).not.toBeNull();
    expect(afterSuccess?.target).toBeNull();
    expect(deletedUsers).toEqual([targetId, targetId, targetId]);
  });

  test("ignores spoofed cf-connecting-ip / x-forwarded-for headers, enforces peer aggregate breaker, and rejects deleted users' stale JWTs", async () => {
    const game = await insertGame("influence");
    const userId = await insertUser();
    const staleJwt = await createSessionToken(userId);
    const watchApp = createWatchRoutes(db, { anonymousPeerAggregateLimit: 3 });

    // Rotating spoofed x-forwarded-for & cf-connecting-ip from the same peer must NOT create new identities.
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0";
    const r1 = await watchApp.request(
      "/api/watch/view",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": ua,
          "cf-connecting-ip": "198.51.100.1",
          "x-forwarded-for": "198.51.100.1",
        },
        body: JSON.stringify({ gameId: game.id, gameKind: "influence", activeSeconds: 20, playbackMode: "replay" }),
      },
      { clientAddress: "10.0.0.5" },
    );
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ counted: true });

    const r2 = await watchApp.request(
      "/api/watch/view",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": ua,
          "cf-connecting-ip": "198.51.100.99",
          "x-forwarded-for": "203.0.113.99, 10.0.0.1",
        },
        body: JSON.stringify({ gameId: game.id, gameKind: "influence", activeSeconds: 25, playbackMode: "replay" }),
      },
      { clientAddress: "10.0.0.5" },
    );
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ counted: false, reason: "duplicate" });

    // Trusted CloudFront-Viewer-Address creates distinct viewer identity, while peer aggregate breaker still caps volume.
    const r3 = await watchApp.request(
      "/api/watch/view",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": ua,
          "cloudfront-viewer-address": "203.0.113.77:41000",
        },
        body: JSON.stringify({ gameId: game.id, gameKind: "influence", activeSeconds: 20, playbackMode: "replay" }),
      },
      { clientAddress: "10.0.0.5" },
    );
    expect(r3.status).toBe(200);
    expect(await r3.json()).toEqual({ counted: true });

    // 4th request from same peer trips the non-spoofable peer aggregate limit (3/min) even with a new viewer IP.
    const r4 = await watchApp.request(
      "/api/watch/view",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": ua,
          "cloudfront-viewer-address": "203.0.113.88:42000",
        },
        body: JSON.stringify({ gameId: game.id, gameKind: "influence", activeSeconds: 20, playbackMode: "replay" }),
      },
      { clientAddress: "10.0.0.5" },
    );
    expect(r4.status).toBe(429);

    // Delete account and verify stale JWT is rejected on ALL watch endpoints in both Postgres fallback and cloud tombstone mode.
    await deleteAccount(db, userId);

    for (const [label, transport] of [
      ["postgres-fallback", null],
      [
        "cloud-tombstone",
        {
          readUserProgress: async () => null,
          readUserProgressBatch: async () => ({}),
          putUserProgress: async () => ({ saved: true }),
          recordUniqueView: async () => ({ counted: true }),
          recordMomentReaction: async () => ({ sentiment: "up" as const, tapCount: 1 }),
          listDirtyGames: async () => [],
          readGameStats: async () => null,
          listGameReactions: async () => [],
          listDirtyGameReactionsPage: async () => ({ items: [], hasMore: false }),
          clearDirtyGameReactionIfUnchanged: async () => true,
          clearDirtyGameIfUnchanged: async () => true,
          deleteOrphanGameWatchData: async () => {},
          isUserDeleted: async (uid: string) => uid === userId,
          deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
        } satisfies CloudWatchStateTransport,
      ],
    ] as const) {
      setCloudWatchStateTransportForTests(transport);
      const getRes = await watchApp.request(`/api/watch/progress/${game.id}`, {
        headers: { Authorization: `Bearer ${staleJwt}` },
      });
      expect({ label, status: getRes.status }).toEqual({ label, status: 401 });

      const batchRes = await watchApp.request("/api/watch/progress/batch", {
        method: "POST",
        headers: { Authorization: `Bearer ${staleJwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({ gameIds: [game.id] }),
      });
      expect({ label, status: batchRes.status }).toEqual({ label, status: 401 });

      const putRes = await watchApp.request(`/api/watch/progress/${game.id}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${staleJwt}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          gameKind: "influence",
          cueKey: "r1:speech:1",
          elapsedMs: 1000,
          progressRatio: 0.2,
          completed: false,
          followingLive: false,
          updatedAtMs: Date.now(),
        }),
      });
      expect({ label, status: putRes.status }).toEqual({ label, status: 401 });

      const viewRes = await watchApp.request("/api/watch/view", {
        method: "POST",
        headers: { Authorization: `Bearer ${staleJwt}`, "Content-Type": "application/json", "User-Agent": ua },
        body: JSON.stringify({ gameId: game.id, gameKind: "influence", activeSeconds: 20, playbackMode: "replay" }),
      });
      expect({ label, status: viewRes.status }).toEqual({ label, status: 401 });

      const reactRes = await watchApp.request("/api/watch/moment-reaction", {
        method: "POST",
        headers: { Authorization: `Bearer ${staleJwt}`, "Content-Type": "application/json", "User-Agent": ua },
        body: JSON.stringify({
          gameId: game.id,
          gameKind: "influence",
          cueKey: "r1:speech:1",
          sentiment: "up",
          tapCount: 1,
          elapsedMs: 500,
          activePart: "speech",
          playbackMode: "replay",
        }),
      });
      expect({ label, status: reactRes.status }).toEqual({ label, status: 401 });
    }
  });

  test("flushDirtyWatchStateToPostgres serializes reaction userId checks with concurrent account deletion", async () => {
    const game = await insertGame("influence");
    const userId = await insertUser();

    // Hold a FOR NO KEY UPDATE lock on the user row (mirroring deleteAccountInTransactionWithProjectionTarget)
    // and mark deleted_at before committing, while a flush transaction starts concurrently with stale userId.
    let releaseDeletion!: () => void;
    const deletionLocked = new Promise<void>((resolve) => {
      void db.transaction(async (tx) => {
        await tx.select().from(schema.users).where(eq(schema.users.id, userId)).for("no key update");
        resolve();
        await new Promise<void>((done) => {
          releaseDeletion = done;
        });
        await tx
          .update(schema.users)
          .set({ deletedAt: new Date().toISOString(), displayName: null, handle: null })
          .where(eq(schema.users.id, userId));
        await tx
          .update(schema.watchMomentReactions)
          .set({ userId: null })
          .where(eq(schema.watchMomentReactions.userId, userId));
      });
    });

    await deletionLocked;

    const flushPromise = flushDirtyWatchStateToPostgres(db, {
      transport: {
        readUserProgress: async () => null,
        readUserProgressBatch: async () => ({}),
        putUserProgress: async () => ({ saved: true }),
        recordUniqueView: async () => ({ counted: true }),
        recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
        listDirtyGames: async () => [
          { gameId: game.id, dirtyAtMs: 7_000, dirtyRevision: 1, dirtyToken: "tok-race", hasViews: false, hasReactions: true },
        ],
        readGameStats: async () => null,
        listGameReactions: async () => [],
        listDirtyGameReactionsPage: async () => ({
          items: [
            {
              gameId: game.id,
              gameKind: "influence",
              cueHash: "race-cue",
              viewerKeyHash: "race-viewer",
              userId,
              cueKey: "r2:speech:1",
              previousCueKey: null,
              sentiment: "up",
              tapCount: 2,
              elapsedMs: 500,
              cueDurationMs: 4000,
              boundaryDistanceMs: 500,
              activePart: "speech",
              audience: null,
              playbackMode: "replay",
              firstReactedAtMs: 6_500,
              updatedAtMs: 7_000,
              version: 1,
            },
          ],
          hasMore: false,
        }),
        clearDirtyGameReactionIfUnchanged: async () => true,
        clearDirtyGameIfUnchanged: async () => true,
        deleteOrphanGameWatchData: async () => {},
        isUserDeleted: async () => false,
        deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
      },
    });

    // Give flush time to block on FOR SHARE, then commit deletion.
    await new Promise((resolve) => setTimeout(resolve, 150));
    releaseDeletion();
    await flushPromise;

    const rows = await db
      .select()
      .from(schema.watchMomentReactions)
      .where(eq(schema.watchMomentReactions.gameId, game.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userId).toBeNull();
  });

  test("enforces durable per-viewer/game cue cap on /api/watch/moment-reaction and skips already-flushed historical reactions", async () => {
    const game = await insertGame("influence");
    const watchApp = createWatchRoutes(db);
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0",
      "cloudfront-viewer-address": "203.0.113.55:44000",
    };

    for (let i = 0; i < WATCH_MAX_REACTED_CUES_PER_VIEWER_PER_GAME; i++) {
      const res = await watchApp.request("/api/watch/moment-reaction", {
        method: "POST",
        headers,
        body: JSON.stringify({
          gameId: game.id,
          gameKind: "influence",
          cueKey: `r1:cue:${i}`,
          sentiment: "up",
          tapCount: 1,
          elapsedMs: 250,
          activePart: "speech",
          playbackMode: "replay",
        }),
      });
      expect(res.status).toBe(200);
    }

    // 51st distinct cue returns HTTP 429 cap_exceeded.
    const cappedRes = await watchApp.request("/api/watch/moment-reaction", {
      method: "POST",
      headers,
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r1:cue:overflow",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 250,
        activePart: "speech",
        playbackMode: "replay",
      }),
    });
    expect(cappedRes.status).toBe(429);
    expect(await cappedRes.json()).toMatchObject({ recorded: false, reason: "cap_exceeded" });

    // Re-tapping an already-reacted cue still succeeds.
    const existingRes = await watchApp.request("/api/watch/moment-reaction", {
      method: "POST",
      headers,
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r1:cue:0",
        sentiment: "down",
        tapCount: 1,
        elapsedMs: 300,
        activePart: "speech",
        playbackMode: "replay",
      }),
    });
    expect(existingRes.status).toBe(200);

    // Delta reaction flush processes ONLY pending DIRTY_REACTIONS pages without scanning lifetime history.
    const flushGame = await insertGame("influence");
    let fullHistoryScanCalls = 0;
    const pendingDirtyReactions: CloudMomentReactionRecord[] = [
      {
        gameId: flushGame.id,
        gameKind: "influence",
        cueHash: "old-cue",
        viewerKeyHash: "v1",
        userId: null,
        cueKey: "r1:old",
        previousCueKey: null,
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 100,
        cueDurationMs: 4000,
        boundaryDistanceMs: 100,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        firstReactedAtMs: 100_000,
        updatedAtMs: 100_000,
        version: 1,
      },
      {
        gameId: flushGame.id,
        gameKind: "influence",
        cueHash: "new-cue",
        viewerKeyHash: "v1",
        userId: null,
        cueKey: "r2:new",
        previousCueKey: null,
        sentiment: "up",
        tapCount: 2,
        elapsedMs: 200,
        cueDurationMs: 4000,
        boundaryDistanceMs: 200,
        activePart: "speech",
        audience: null,
        playbackMode: "replay",
        firstReactedAtMs: 500_000,
        updatedAtMs: 500_000,
        version: 1,
      },
    ];
    const makeDeltaTransport = (): CloudWatchStateTransport => ({
      readUserProgress: async () => null,
      readUserProgressBatch: async () => ({}),
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
      listDirtyGames: async () => [
        { gameId: flushGame.id, dirtyAtMs: 700_000, dirtyRevision: 3, dirtyToken: "tok-delta", hasViews: false, hasReactions: true },
      ],
      readGameStats: async () => null,
      listGameReactions: async () => {
        fullHistoryScanCalls++;
        return [];
      },
      listDirtyGameReactionsPage: async () => ({
        items: [...pendingDirtyReactions],
        hasMore: false,
      }),
      clearDirtyGameReactionIfUnchanged: async (_gid, cueHash, viewerKeyHash, version) => {
        const idx = pendingDirtyReactions.findIndex(
          (r) => r.cueHash === cueHash && r.viewerKeyHash === viewerKeyHash && r.version <= version,
        );
        if (idx >= 0) pendingDirtyReactions.splice(idx, 1);
        return true;
      },
      clearDirtyGameIfUnchanged: async () => true,
      deleteOrphanGameWatchData: async () => {},
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    });

    const flush1 = await flushDirtyWatchStateToPostgres(db, { transport: makeDeltaTransport() });
    expect(flush1.flushedReactions).toBe(2);
    expect(pendingDirtyReactions).toHaveLength(0);
    expect(fullHistoryScanCalls).toBe(0);

    // Second flush with only 1 new delta reaction processes ONLY that 1 row (never rescans historical rows).
    pendingDirtyReactions.push({
      gameId: flushGame.id,
      gameKind: "influence",
      cueHash: "newest-cue",
      viewerKeyHash: "v1",
      userId: null,
      cueKey: "r3:newest",
      previousCueKey: null,
      sentiment: "down",
      tapCount: 1,
      elapsedMs: 300,
      cueDurationMs: 4000,
      boundaryDistanceMs: 300,
      activePart: "speech",
      audience: null,
      playbackMode: "replay",
      firstReactedAtMs: 700_000,
      updatedAtMs: 700_000,
      version: 1,
    });
    const flush2 = await flushDirtyWatchStateToPostgres(db, { transport: makeDeltaTransport() });
    expect(flush2.flushedReactions).toBe(1);
    expect(fullHistoryScanCalls).toBe(0);
  });

  test("rotating User-Agent cannot bypass view dedupe or cue cap, and forged gameIds are rejected before cloud writes", async () => {
    const game = await insertGame("influence");
    const store = createMemoryPublicProjectionStore();
    // Populate the zero-DB public projection store for the completed public game.
    await readPublicGameEntrySnapshot(db, game.slug, { store });

    const cloudViews: string[] = [];
    const cloudReactions: string[] = [];
    const cloudTransport: CloudWatchStateTransport = {
      readUserProgress: async () => null,
      readUserProgressBatch: async () => ({}),
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async (gid) => {
        cloudViews.push(gid);
        return { counted: true };
      },
      recordMomentReaction: async (rec) => {
        cloudReactions.push(rec.gameId);
        return { sentiment: rec.sentiment, tapCount: rec.tapCount };
      },
      listDirtyGames: async () => [],
      readGameStats: async () => null,
      listGameReactions: async () => [],
      listDirtyGameReactionsPage: async () => ({ items: [], hasMore: false }),
      clearDirtyGameReactionIfUnchanged: async () => true,
      clearDirtyGameIfUnchanged: async () => true,
      deleteOrphanGameWatchData: async () => {},
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    };

    // (1) Rotating User-Agent from same trusted edge IP must dedupe as the same anonymous viewer.
    const pgApp = createWatchRoutes(db);
    const v1 = await pgApp.request("/api/watch/view", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 Chrome/130.0",
        "cloudfront-viewer-address": "203.0.113.66:40001",
      },
      body: JSON.stringify({ gameId: game.id, gameKind: "influence", activeSeconds: 20, playbackMode: "replay" }),
    });
    expect(await v1.json()).toEqual({ counted: true });

    const v2 = await pgApp.request("/api/watch/view", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 Firefox/133.0 DifferentUA/99",
        "cloudfront-viewer-address": "203.0.113.66:40002",
      },
      body: JSON.stringify({ gameId: game.id, gameKind: "influence", activeSeconds: 25, playbackMode: "replay" }),
    });
    expect(await v2.json()).toEqual({ counted: false, reason: "duplicate" });

    // (2) With cloud watch state active and Aurora cold (isDatabaseWarm: false):
    //     - Forged gameId is rejected with missing_game and ZERO cloud writes.
    //     - Published game in zero-DB projection store succeeds with ZERO DB wakeups.
    setCloudWatchStateTransportForTests(cloudTransport);
    clearVerifiedWatchGameCacheForTests();
    const coldCloudApp = createWatchRoutes(db, {
      isDatabaseWarm: () => false,
      projectionStore: store,
    });

    const forgedView = await coldCloudApp.request("/api/watch/view", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 Chrome/131.0",
        "cloudfront-viewer-address": "203.0.113.67:41000",
      },
      body: JSON.stringify({
        gameId: "00000000-0000-0000-0000-000000000000",
        gameKind: "influence",
        activeSeconds: 20,
        playbackMode: "replay",
      }),
    });
    expect(await forgedView.json()).toEqual({ counted: false, reason: "missing_game" });

    const forgedReact = await coldCloudApp.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 Chrome/131.0",
        "cloudfront-viewer-address": "203.0.113.67:41000",
      },
      body: JSON.stringify({
        gameId: "00000000-0000-0000-0000-000000000000",
        gameKind: "influence",
        cueKey: "r1:fake",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 100,
        activePart: "speech",
        playbackMode: "replay",
      }),
    });
    expect(await forgedReact.json()).toEqual({ recorded: false, reason: "missing_game" });
    expect(cloudViews).toEqual([]);
    expect(cloudReactions).toEqual([]);

    // Published completed game passes zero-DB projection verification even while Aurora is cold.
    const validView = await coldCloudApp.request("/api/watch/view", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 Chrome/131.0",
        "cloudfront-viewer-address": "203.0.113.67:41000",
      },
      body: JSON.stringify({ gameId: game.id, gameKind: "influence", activeSeconds: 20, playbackMode: "replay" }),
    });
    expect(await validView.json()).toEqual({ counted: true });
    expect(cloudViews).toEqual([game.id]);

    const validReact = await coldCloudApp.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 Chrome/131.0",
        "cloudfront-viewer-address": "203.0.113.67:41000",
      },
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r1:real",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 200,
        activePart: "speech",
        playbackMode: "replay",
      }),
    });
    expect(await validReact.json()).toEqual({ recorded: true, sentiment: "up", tapCount: 1 });
    expect(cloudReactions).toEqual([game.id]);
  });

  test("scheduled flush and watch_state_flush job schedule durable continuations until >50 dirty games drain", async () => {
    const dirtyBacklog = new Map<string, CloudDirtyWatchGame>();
    for (let i = 0; i < 65; i++) {
      const gid = `missing-backlog-${String(i).padStart(3, "0")}`;
      dirtyBacklog.set(gid, {
        gameId: gid,
        dirtyAtMs: 10_000 + i,
        dirtyRevision: 1,
        dirtyToken: `tok-${i}`,
        hasViews: true,
        hasReactions: false,
      });
    }

    const mockTransport: CloudWatchStateTransport = {
      readUserProgress: async () => null,
      readUserProgressBatch: async () => ({}),
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
      listDirtyGames: async (limit = 50, afterGameId) => {
        const sorted = [...dirtyBacklog.values()].sort((a, b) => a.gameId.localeCompare(b.gameId));
        const filtered = afterGameId ? sorted.filter((g) => g.gameId > afterGameId) : sorted;
        return filtered.slice(0, limit);
      },
      readGameStats: async () => null,
      listGameReactions: async () => [],
      listDirtyGameReactionsPage: async () => ({ items: [], hasMore: false }),
      clearDirtyGameReactionIfUnchanged: async () => true,
      clearDirtyGameIfUnchanged: async (id) => dirtyBacklog.delete(id),
      deleteOrphanGameWatchData: async () => {},
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    };
    setCloudWatchStateTransportForTests(mockTransport);

    const queued: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/000000000000/house-async-jobs";
    setCloudJobTransportForTests({
      async send(input) {
        queued.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `msg-${queued.length}` };
      },
    });

    try {
      const sqsApp = createLambdaSqsEventRoutes(db, { apiRuntimeRole: "job-worker" });
      const res = await sqsApp.request(
        "/api/internal/lambda-sqs-events",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: "house.watch-state-flush" }),
        },
        { clientAddress: "127.0.0.1" },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        skippedMissingGames: number;
        clearedGames: number;
        remainingDirty: number;
        hasMore: boolean;
        continuationQueued: boolean;
      };
      expect(body).toMatchObject({
        skippedMissingGames: 50,
        clearedGames: 50,
        remainingDirty: 1,
        hasMore: true,
        continuationQueued: true,
      });
      expect(dirtyBacklog.size).toBe(15);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.body.kind).toBe("watch_state_flush");
      expect(queued[0]?.delaySeconds).toBe(2);

      // Executing the queued continuation drains the final 15 games and schedules no more jobs.
      queued.length = 0;
      const followUp = await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "watch_state_flush",
        targetId: "backlog",
      });
      expect(followUp.status).toBe("flushed");
      expect(dirtyBacklog.size).toBe(0);
      expect(queued).toHaveLength(0);
    } finally {
      setCloudJobTransportForTests(null);
      if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
    }
  });

  test("rejects browser-simple text/plain and cross-site/untrusted-origin anonymous watch writes before parsing", async () => {
    const game = await insertGame("influence");
    const watchApp = createWatchRoutes(db, {
      allowedOrigins: new Set(["https://thehouse.game"]),
    });
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0";
    const viewBody = JSON.stringify({
      gameId: game.id,
      gameKind: "influence",
      activeSeconds: 20,
      playbackMode: "replay",
    });
    const reactionBody = JSON.stringify({
      gameId: game.id,
      gameKind: "influence",
      cueKey: "r1:cue:1",
      sentiment: "up",
      tapCount: 1,
      elapsedMs: 300,
      activePart: "speech",
      playbackMode: "replay",
    });

    // Browser-simple no-cors text/plain POST must be rejected with 415.
    for (const [path, body] of [
      ["/api/watch/view", viewBody],
      ["/api/watch/moment-reaction", reactionBody],
    ] as const) {
      const textPlainRes = await watchApp.request(path, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "User-Agent": ua,
          "cloudfront-viewer-address": "203.0.113.80:40000",
        },
        body,
      });
      expect(textPlainRes.status).toBe(415);

      const crossSiteRes = await watchApp.request(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "cross-site",
          "User-Agent": ua,
          "cloudfront-viewer-address": "203.0.113.80:40000",
        },
        body,
      });
      expect(crossSiteRes.status).toBe(403);

      const evilOriginRes = await watchApp.request(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          "X-Forwarded-Host": "evil.example",
          "User-Agent": ua,
          "cloudfront-viewer-address": "203.0.113.80:40000",
        },
        body,
      });
      expect(evilOriginRes.status).toBe(403);

      const nullOriginRes = await watchApp.request(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "null",
          "User-Agent": ua,
          "cloudfront-viewer-address": "203.0.113.80:40000",
        },
        body,
      });
      expect(nullOriginRes.status).toBe(403);
    }

    // Trusted same-origin JSON request succeeds cleanly.
    const okRes = await watchApp.request("/api/watch/view", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://thehouse.game",
        "Sec-Fetch-Site": "same-origin",
        "User-Agent": ua,
        "cloudfront-viewer-address": "203.0.113.80:40000",
      },
      body: viewBody,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ counted: true });
  });

  test("out-of-order flushes cannot regress stats totals and delayed higher-version reaction retries still apply", async () => {
    const game = await insertGame("influence");

    const baseTransport = (
      stats: CloudWatchGameStats,
      dirtyReactions: CloudMomentReactionRecord[],
    ): CloudWatchStateTransport => ({
      readUserProgress: async () => null,
      readUserProgressBatch: async () => ({}),
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
      listDirtyGames: async () => [
        {
          gameId: game.id,
          dirtyAtMs: stats.updatedAtMs,
          dirtyRevision: 1,
          dirtyToken: `tok-${stats.statsVersion}`,
          hasViews: true,
          hasReactions: dirtyReactions.length > 0,
        },
      ],
      readGameStats: async () => stats,
      listGameReactions: async () => [],
      listDirtyGameReactionsPage: async () => ({ items: dirtyReactions, hasMore: false }),
      clearDirtyGameReactionIfUnchanged: async () => true,
      clearDirtyGameIfUnchanged: async () => true,
      deleteOrphanGameWatchData: async () => {},
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    });

    // Newer flush (statsVersion=2 after sentiment flip up->down) commits first.
    await flushDirtyWatchStateToPostgres(db, {
      transport: baseTransport(
        {
          gameId: game.id,
          viewCount: 3,
          upReactionCount: 0,
          downReactionCount: 1,
          statsVersion: 2,
          updatedAtMs: 20_000,
        },
        [
          {
            gameId: game.id,
            gameKind: "influence",
            cueHash: "ch-retry",
            viewerKeyHash: "vh-retry",
            userId: null,
            cueKey: "r1:1",
            previousCueKey: null,
            sentiment: "up",
            tapCount: 1,
            elapsedMs: 200,
            cueDurationMs: 4000,
            boundaryDistanceMs: 200,
            activePart: "speech",
            audience: null,
            playbackMode: "replay",
            firstReactedAtMs: 19_000,
            updatedAtMs: 20_000,
            version: 1,
          },
        ],
      ),
    });

    // Stale older flush (statsVersion=1, up=1/down=0) commits later -> MUST NOT overwrite totals or updatedAt.
    await flushDirtyWatchStateToPostgres(db, {
      transport: baseTransport(
        {
          gameId: game.id,
          viewCount: 3,
          upReactionCount: 1,
          downReactionCount: 0,
          statsVersion: 1,
          updatedAtMs: 10_000,
        },
        [],
      ),
    });

    const [statsRow] = await db
      .select()
      .from(schema.gameWatchStats)
      .where(eq(schema.gameWatchStats.gameId, game.id));
    expect(statsRow?.upReactionCount).toBe(0);
    expect(statsRow?.downReactionCount).toBe(1);
    expect(statsRow?.statsVersion).toBe(2);
    expect(statsRow?.updatedAt).toBe(new Date(20_000).toISOString());

    // Delayed reaction retry commits version=2 even with an earlier wall-clock updatedAtMs (18_000 < 20_000).
    await flushDirtyWatchStateToPostgres(db, {
      transport: baseTransport(
        {
          gameId: game.id,
          viewCount: 3,
          upReactionCount: 0,
          downReactionCount: 1,
          statsVersion: 2,
          updatedAtMs: 20_000,
        },
        [
          {
            gameId: game.id,
            gameKind: "influence",
            cueHash: "ch-retry",
            viewerKeyHash: "vh-retry",
            userId: null,
            cueKey: "r1:1",
            previousCueKey: null,
            sentiment: "down",
            tapCount: 3,
            elapsedMs: 450,
            cueDurationMs: 4000,
            boundaryDistanceMs: 450,
            activePart: "speech",
            audience: null,
            playbackMode: "replay",
            firstReactedAtMs: 19_000,
            updatedAtMs: 18_000,
            version: 2,
          },
        ],
      ),
    });

    const [reactionRow] = await db
      .select()
      .from(schema.watchMomentReactions)
      .where(eq(schema.watchMomentReactions.gameId, game.id));
    expect(reactionRow?.sentiment).toBe("down");
    expect(reactionRow?.tapCount).toBe(3);
    expect(reactionRow?.cloudVersion).toBe(2);
  });

  test("a permanently failing first game cannot starve healthy games across paginated flush continuations", async () => {
    const poisonedId = "000-poison-game";
    const healthyGame1 = await insertGame("influence");
    const healthyGame2 = await insertGame("influence");
    const dirtyBacklog = new Map<string, CloudDirtyWatchGame>([
      [
        poisonedId,
        {
          gameId: poisonedId,
          dirtyAtMs: 1_000,
          dirtyRevision: 1,
          dirtyToken: "tok-poison",
          hasViews: true,
          hasReactions: false,
        },
      ],
      [
        `100-${healthyGame1.id}`,
        {
          gameId: healthyGame1.id,
          dirtyAtMs: 2_000,
          dirtyRevision: 1,
          dirtyToken: "tok-h1",
          hasViews: true,
          hasReactions: false,
        },
      ],
      [
        `200-${healthyGame2.id}`,
        {
          gameId: healthyGame2.id,
          dirtyAtMs: 3_000,
          dirtyRevision: 1,
          dirtyToken: "tok-h2",
          hasViews: true,
          hasReactions: false,
        },
      ],
    ]);
    // Insert poisonedId into games table so it exercises readGameStats failure rather than orphan cleanup.
    await db.insert(schema.games).values({
      id: poisonedId,
      slug: "poison-game",
      gameKind: "influence",
      status: "completed",
      config: "{}",
      minPlayers: 4,
      maxPlayers: 4,
    });

    const sortedAll = () => [...dirtyBacklog.values()].sort((a, b) => a.gameId.localeCompare(b.gameId));
    const transport: CloudWatchStateTransport = {
      readUserProgress: async () => null,
      readUserProgressBatch: async () => ({}),
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
      listDirtyGames: async (limit = 50, afterGameId) => {
        const list = sortedAll();
        const filtered = afterGameId ? list.filter((entry) => entry.gameId > afterGameId) : list;
        return filtered.slice(0, limit);
      },
      readGameStats: async (gid) => {
        if (gid === poisonedId) {
          throw new Error("Simulated permanent DynamoDB read failure on poison game");
        }
        return {
          gameId: gid,
          viewCount: 9,
          upReactionCount: 0,
          downReactionCount: 0,
          statsVersion: 1,
          updatedAtMs: 5_000,
        };
      },
      listGameReactions: async () => [],
      listDirtyGameReactionsPage: async () => ({ items: [], hasMore: false }),
      clearDirtyGameReactionIfUnchanged: async () => true,
      clearDirtyGameIfUnchanged: async (gid) => {
        for (const [key, entry] of dirtyBacklog.entries()) {
          if (entry.gameId === gid) {
            dirtyBacklog.delete(key);
            return true;
          }
        }
        return false;
      },
      deleteOrphanGameWatchData: async () => {},
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    };

    // Pass 1 with limit=2 encounters poisonedId (fails) + first healthy game (succeeds) and returns nextCursor.
    const pass1 = await flushDirtyWatchStateToPostgres(db, { limit: 2, transport });
    expect(pass1.failedGames).toBe(1);
    expect(pass1.clearedGames).toBe(1);
    expect(pass1.hasMore).toBe(true);
    expect(pass1.nextCursor).not.toBeNull();

    // Pass 2 advances past nextCursor and flushes the remaining healthy game despite poisonedId staying dirty.
    const pass2 = await flushDirtyWatchStateToPostgres(db, {
      limit: 2,
      afterGameId: pass1.nextCursor,
      transport,
    });
    expect(pass2.failedGames).toBe(0);
    expect(pass2.clearedGames).toBe(1);
    expect(pass2.nextCursor).toBeNull();

    const [s1] = await db.select().from(schema.gameWatchStats).where(eq(schema.gameWatchStats.gameId, healthyGame1.id));
    const [s2] = await db.select().from(schema.gameWatchStats).where(eq(schema.gameWatchStats.gameId, healthyGame2.id));
    expect(s1?.viewCount).toBe(9);
    expect(s2?.viewCount).toBe(9);
  });

  test("unconfigured worker keeps cloud watch_state deletion task pending, batch read incomplete returns 503, mismatched gameKind fails in Postgres, and cold live games use durable eligibility", async () => {
    const influenceGame = await insertGame("influence");
    const liveWerewolfId = randomUUID();
    await db.insert(schema.games).values({
      id: liveWerewolfId,
      slug: `live-wolf-${liveWerewolfId.slice(0, 6)}`,
      gameKind: "werewolf",
      status: "in_progress",
      config: "{}",
      minPlayers: 6,
      maxPlayers: 6,
    });
    const userId = await insertUser();
    const token = await createSessionToken(userId, { roles: ["gamer"], permissions: [] });
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0";

    // (1) SA-01: PostgreSQL fallback rejects mismatched gameKind on progress, view, and reaction.
    const pgApp = createWatchRoutes(db);
    const badProgress = await pgApp.request(`/api/watch/progress/${influenceGame.id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameKind: "werewolf", cueKey: "w1", elapsedMs: 1000, updatedAtMs: Date.now() }),
    });
    expect(await badProgress.json()).toEqual({ ok: true, saved: false });

    const badView = await pgApp.request("/api/watch/view", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": ua, "cloudfront-viewer-address": "203.0.113.91:40000" },
      body: JSON.stringify({ gameId: influenceGame.id, gameKind: "werewolf", activeSeconds: 20, playbackMode: "replay" }),
    });
    expect(await badView.json()).toEqual({ counted: false, reason: "missing_game" });

    const badReaction = await pgApp.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": ua, "cloudfront-viewer-address": "203.0.113.91:40000" },
      body: JSON.stringify({
        gameId: influenceGame.id,
        gameKind: "werewolf",
        cueKey: "r1:1",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 100,
        activePart: "speech",
        playbackMode: "replay",
      }),
    });
    expect(await badReaction.json()).toEqual({ recorded: false, reason: "missing_game" });

    // (2) AC-01 & SF-07: Durable DynamoDB live-game marker verifies in-progress games on a cold API instance;
    // incomplete BatchGetItem returns HTTP 503 with Retry-After instead of empty 200.
    const markedGames = new Map<string, string>();
    const cloudTransport: CloudWatchStateTransport = {
      readUserProgress: async () => null,
      readUserProgressBatch: async () => {
        throw new WatchBatchReadIncompleteError(2);
      },
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async (rec) => ({ sentiment: rec.sentiment, tapCount: rec.tapCount }),
      listDirtyGames: async () => [],
      readGameStats: async () => null,
      listGameReactions: async () => [],
      listDirtyGameReactionsPage: async () => ({ items: [], hasMore: false }),
      clearDirtyGameReactionIfUnchanged: async () => true,
      clearDirtyGameIfUnchanged: async () => true,
      deleteOrphanGameWatchData: async () => {},
      markWatchableGame: async (gid, kind) => {
        markedGames.set(gid, kind);
      },
      isWatchableGameMarked: async (gid, kind) => markedGames.get(gid) === kind,
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    };
    setCloudWatchStateTransportForTests(cloudTransport);
    clearVerifiedWatchGameCacheForTests();
    await registerWatchableGameBestEffort(liveWerewolfId, "werewolf");
    // Simulate routing to a second cold Lambda instance with an empty in-memory cache and cold DB controller.
    clearVerifiedWatchGameCacheForTests();
    const coldApp = createWatchRoutes(db, {
      isDatabaseWarm: () => false,
      projectionStore: createMemoryPublicProjectionStore(),
    });
    const liveViewRes = await coldApp.request("/api/watch/view", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": ua, "cloudfront-viewer-address": "203.0.113.92:40000" },
      body: JSON.stringify({ gameId: liveWerewolfId, gameKind: "werewolf", activeSeconds: 20, playbackMode: "live" }),
    });
    expect(liveViewRes.status).toBe(200);
    expect(await liveViewRes.json()).toEqual({ counted: true });

    const incompleteBatchRes = await coldApp.request("/api/watch/progress/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ gameIds: [liveWerewolfId] }),
    });
    expect(incompleteBatchRes.status).toBe(503);
    expect(incompleteBatchRes.headers.get("Retry-After")).toBe("1");

    // (3) SF-06: Cloud-configured producer enqueues watch_state task; unconfigured worker MUST fail closed and keep it pending.
    const cloudDeletedUser = await insertUser();
    await deleteAccount(db, cloudDeletedUser);
    const createdTasks = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.userId, cloudDeletedUser));
    const watchTask = createdTasks.find((t) => t.provider === "watch_state");
    expect(watchTask).toBeDefined();
    expect(watchTask?.completedAt).toBeNull();

    // Remove cloud transport on worker -> default eraseProviderAccount must NOT mark watch_state completed.
    setCloudWatchStateTransportForTests(null);
    // Delete the sibling posthog task so processAccountDeletionTask claims watch_state deterministically.
    await db
      .delete(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.provider, "posthog"));
    expect(await processAccountDeletionTask(db)).toBe(true);
    const [afterUnconfiguredWorker] = await db
      .select()
      .from(schema.accountDeletionTasks)
      .where(eq(schema.accountDeletionTasks.id, watchTask!.id));
    expect(afterUnconfiguredWorker?.completedAt).toBeNull();
    expect(afterUnconfiguredWorker?.attempts).toBe(1);
    expect(afterUnconfiguredWorker?.lastError).toBe("provider_cleanup_failed");
  });

  test("GET /api/admin/werewolf?sort=most_watched ranks games older than the newest 100 before pagination", async () => {
    await seedRBAC(db);
    const adminId = await insertUser(randomUUID(), ["admin"]);
    const adminToken = await createSessionToken(adminId, {
      roles: ["admin"],
      permissions: ["view_admin"],
    });

    // Insert 101 Werewolf games; the oldest game has the highest viewCount (42).
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const oldestId = randomUUID();
    const rows = Array.from({ length: 101 }, (_, idx) => {
      const id = idx === 0 ? oldestId : randomUUID();
      return {
        id,
        slug: `wolf-rank-${String(idx).padStart(3, "0")}`,
        gameKind: "werewolf" as const,
        status: "completed" as const,
        config: "{}",
        minPlayers: 6,
        maxPlayers: 6,
        createdAt: new Date(baseMs + idx * 60_000).toISOString(),
      };
    });
    await db.insert(schema.games).values(rows);
    await db.insert(schema.gameWatchStats).values({
      gameId: oldestId,
      viewCount: 42,
      upReactionCount: 5,
      downReactionCount: 0,
      statsVersion: 1,
    });

    const wolfAdminApp = createWerewolfAdminRoutes(db);
    const newestRes = await wolfAdminApp.request("/api/admin/werewolf?sort=newest", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(newestRes.status).toBe(200);
    const newestRows = (await newestRes.json()) as Array<{ id: string; viewCount: number }>;
    expect(newestRows).toHaveLength(100);
    expect(newestRows.some((r) => r.id === oldestId)).toBe(false);

    const mostWatchedRes = await wolfAdminApp.request("/api/admin/werewolf?sort=most_watched", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(mostWatchedRes.status).toBe(200);
    const mostWatchedRows = (await mostWatchedRes.json()) as Array<{ id: string; viewCount: number }>;
    expect(mostWatchedRows).toHaveLength(100);
    expect(mostWatchedRows[0]).toMatchObject({ id: oldestId, viewCount: 42 });
  });

  test("local PostgreSQL moment reactions fence stale out-of-order bursts from the same clientSessionId", async () => {
    const userId = await insertUser();
    const token = await createSessionToken(userId);
    const game = await insertGame("influence");
    const app = createWatchRoutes(db);

    // Burst seq=2 (down) arrives first.
    const resNewer = await app.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r2:turn:5",
        sentiment: "down",
        tapCount: 1,
        elapsedMs: 400,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "pg-sess-1",
        clientSeq: 2,
      }),
    });
    expect(resNewer.status).toBe(200);
    expect(await resNewer.json()).toMatchObject({ recorded: true, sentiment: "down", tapCount: 1 });

    // Delayed seq=1 (up) from the same session arrives late -> must NOT overwrite sentiment or counts.
    const resStale = await app.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r2:turn:5",
        sentiment: "up",
        tapCount: 4,
        elapsedMs: 200,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "pg-sess-1",
        clientSeq: 1,
      }),
    });
    expect(resStale.status).toBe(200);
    expect(await resStale.json()).toMatchObject({ recorded: true, sentiment: "down", tapCount: 1 });

    const [stats] = await db
      .select()
      .from(schema.gameWatchStats)
      .where(eq(schema.gameWatchStats.gameId, game.id));
    expect(stats?.downReactionCount).toBe(1);
    expect(stats?.upReactionCount).toBe(0);

    // UC-08 / AC-05: Reverse-order same-sentiment bursts (seq=2 run=5 arrives before seq=1 run=3)
    // and duplicate delivery converge to tapCount=5; up->down->up and A2->B1->A1 interleaving hold.
    const resRunSeq2 = await app.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r2:turn:9",
        sentiment: "up",
        tapCount: 2,
        elapsedMs: 400,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "pg-run-A",
        clientSeq: 2,
        clientRunId: 1,
        clientRunTapCount: 5,
      }),
    });
    expect(await resRunSeq2.json()).toMatchObject({ recorded: true, sentiment: "up", tapCount: 5 });

    const resRunSeq1 = await app.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r2:turn:9",
        sentiment: "up",
        tapCount: 3,
        elapsedMs: 200,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "pg-run-A",
        clientSeq: 1,
        clientRunId: 1,
        clientRunTapCount: 3,
      }),
    });
    expect(await resRunSeq1.json()).toMatchObject({ recorded: true, sentiment: "up", tapCount: 5 });

    // Interleaved session B writes down, then delayed session A seq=1 arrives -> B's down MUST survive!
    const resTabB = await app.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r2:turn:9",
        sentiment: "down",
        tapCount: 1,
        elapsedMs: 500,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "pg-run-B",
        clientSeq: 1,
        clientRunId: 1,
        clientRunTapCount: 1,
      }),
    });
    expect(await resTabB.json()).toMatchObject({ recorded: true, sentiment: "down", tapCount: 1 });

    const resStaleA = await app.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r2:turn:9",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 100,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "pg-run-A",
        clientSeq: 1,
        clientRunId: 1,
        clientRunTapCount: 1,
      }),
    });
    expect(await resStaleA.json()).toMatchObject({ recorded: true, sentiment: "down", tapCount: 1 });

    // SF-17 / AC-05 in Postgres: pg-run-A sends 1 new up tap (run 1, runTapCount 6, seq 3) after pg-run-B flipped to down -> up x1 (not 6!).
    const resContinueA = await app.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r2:turn:9",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 600,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "pg-run-A",
        clientSeq: 3,
        clientRunId: 1,
        clientRunTapCount: 6,
      }),
    });
    expect(await resContinueA.json()).toMatchObject({ recorded: true, sentiment: "up", tapCount: 1 });

    // SF-16 / UC-11 in Postgres: Reverse-delivered flip from unseen session pg-run-C (runId 2, tap 1) against existing up -> up x1!
    const resRevFlipC = await app.request("/api/watch/moment-reaction", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0",
      },
      body: JSON.stringify({
        gameId: game.id,
        gameKind: "influence",
        cueKey: "r2:turn:9",
        sentiment: "up",
        tapCount: 1,
        elapsedMs: 650,
        activePart: "speech",
        playbackMode: "replay",
        clientSessionId: "pg-run-C",
        clientSeq: 2,
        clientRunId: 2,
        clientRunTapCount: 1,
      }),
    });
    expect(await resRevFlipC.json()).toMatchObject({ recorded: true, sentiment: "up", tapCount: 1 });
  });

  test("scheduled worker wraps back to partially drained early games (>1000 deltas), stops multi-page persistent failures cleanly, preserves monotonic stats updatedAt, ranks >50 dirty games accurately, and registers immediate Werewolf creation for cold instances", async () => {
    await seedRBAC(db);
    const adminId = await insertUser(randomUUID(), ["admin"]);
    const adminToken = await createSessionToken(adminId, {
      roles: ["admin"],
      permissions: ["view_admin", "create_game", "start_game"],
    });
    const viewerId = await insertUser();
    const viewerToken = await createSessionToken(viewerId);

    // (1) SF-10: 51 dirty games where game 0 has 6 pages of reaction deltas (>5 page budget per pass).
    //     Scheduled sweep + SQS continuation must drain games 1..50, wrap back to game 0, and clear all 51.
    const sf10Ids = Array.from({ length: 51 }, (_, i) => `sf10-${String(i).padStart(3, "0")}-${randomUUID().slice(0, 8)}`);
    await db.insert(schema.games).values(
      sf10Ids.map((id, i) => ({
        id,
        slug: `sf10-game-${i}`,
        gameKind: "influence" as const,
        status: "completed" as const,
        config: "{}",
        minPlayers: 6,
        maxPlayers: 6,
      })),
    );
    const dirtyMap10 = new Map<string, CloudDirtyWatchGame>(
      sf10Ids.map((id, i) => [
        id,
        {
          gameId: id,
          dirtyAtMs: 50_000 + i,
          dirtyRevision: 1,
          dirtyToken: `tok-${i}`,
          hasViews: true,
          hasReactions: i === 0,
        },
      ]),
    );
    let game0RemainingPages = 6;
    const queuedJobs: AsyncJobEnvelope[] = [];
    const origAsyncQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/test-watch-async";
    setCloudJobTransportForTests({
      send: async (input) => {
        const parsed = parseAsyncJobEnvelope(input.body);
        if (parsed) queuedJobs.push(parsed);
        return { messageId: randomUUID() };
      },
    });
    try {
    const sf10Transport: CloudWatchStateTransport = {
      readUserProgress: async () => null,
      readUserProgressBatch: async () => ({}),
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
      listDirtyGames: async (limit = 50, afterGameId) =>
        [...dirtyMap10.values()]
          .sort((a, b) => a.gameId.localeCompare(b.gameId))
          .filter((e) => (!afterGameId ? true : e.gameId > afterGameId))
          .slice(0, limit),
      readGameStats: async (gid) => ({
        gameId: gid,
        viewCount: 3,
        upReactionCount: gid === sf10Ids[0] ? 1 : 0,
        downReactionCount: 0,
        statsVersion: 1,
        updatedAtMs: 60_000,
      }),
      listGameReactions: async () => [],
      listDirtyGameReactionsPage: async (gid) => {
        if (gid !== sf10Ids[0] || game0RemainingPages <= 0) {
          return { items: [], hasMore: false };
        }
        const pageNum = 7 - game0RemainingPages;
        game0RemainingPages -= 1;
        return {
          items: [
            {
              gameId: gid,
              gameKind: "influence",
              cueHash: `h-${pageNum}`,
              viewerKeyHash: `v-${pageNum}`,
              userId: null,
              cueKey: `cue-${pageNum}`,
              previousCueKey: null,
              sentiment: "up",
              tapCount: 1,
              elapsedMs: 100,
              cueDurationMs: 4000,
              boundaryDistanceMs: 100,
              activePart: "speech",
              audience: null,
              playbackMode: "replay",
              firstReactedAtMs: 50_000,
              updatedAtMs: 50_000,
              version: 1,
            },
          ],
          hasMore: game0RemainingPages > 0,
        };
      },
      clearDirtyGameReactionIfUnchanged: async () => true,
      clearDirtyGameIfUnchanged: async (gid) => dirtyMap10.delete(gid),
      deleteOrphanGameWatchData: async () => {},
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    };
    setCloudWatchStateTransportForTests(sf10Transport);
    const sqsApp = createLambdaSqsEventRoutes(db, { apiRuntimeRole: "job-worker" });
    const trig10 = await sqsApp.request(
      "/api/internal/lambda-sqs-events",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "house.watch-state-flush" }),
      },
      { clientAddress: "127.0.0.1" },
    );
    expect(trig10.status).toBe(200);
    const trig10Body = (await trig10.json()) as { continuationQueued: boolean };
    expect(trig10Body.continuationQueued).toBe(true);
    expect(queuedJobs).toHaveLength(1);
    expect(queuedJobs[0]?.payload?.wrapRequired).toBe(true);
    // Drain all queued SQS continuation envelopes (page 2 clears game 51, then wraps back to finish game 0!).
    let guard10 = 0;
    while (queuedJobs.length > 0 && guard10 < 10) {
      guard10 += 1;
      const next = queuedJobs.shift()!;
      await executeAsyncJob(db, next);
    }
    expect(guard10).toBe(2);
    expect(dirtyMap10.size).toBe(0);
    expect(game0RemainingPages).toBe(0);
    const game0Reactions = await db
      .select()
      .from(schema.watchMomentReactions)
      .where(eq(schema.watchMomentReactions.gameId, sf10Ids[0]!));
    expect(game0Reactions).toHaveLength(6);

    // (2) SF-15: Flushing a newer statsVersion with an older updatedAtMs preserves max updatedAt in Postgres.
    const olderIso = new Date(10_000).toISOString();
    const newerIso = new Date(90_000).toISOString();
    await db
      .update(schema.gameWatchStats)
      .set({ statsVersion: 1, updatedAt: newerIso })
      .where(eq(schema.gameWatchStats.gameId, sf10Ids[0]!));
    dirtyMap10.set(sf10Ids[0]!, {
      gameId: sf10Ids[0]!,
      dirtyAtMs: 10_000,
      dirtyRevision: 2,
      dirtyToken: "tok-mono",
      hasViews: true,
      hasReactions: false,
    });
    await flushDirtyWatchStateToPostgres(db, {
      transport: {
        ...sf10Transport,
        readGameStats: async (gid) => ({
          gameId: gid,
          viewCount: 4,
          upReactionCount: 1,
          downReactionCount: 0,
          statsVersion: 2,
          updatedAtMs: 10_000,
        }),
      },
    });
    const [monoRow] = await db
      .select()
      .from(schema.gameWatchStats)
      .where(eq(schema.gameWatchStats.gameId, sf10Ids[0]!));
    expect(monoRow?.statsVersion).toBe(2);
    expect(monoRow?.updatedAt).toBe(newerIso);
    expect(monoRow?.updatedAt).not.toBe(olderIso);

    // (3) SF-11: 51 permanently failing games across 2 pages MUST hit the stalled-pass cap and stop scheduling.
    const sf11Ids = Array.from({ length: 51 }, (_, i) => `sf11-${String(i).padStart(3, "0")}-${randomUUID().slice(0, 8)}`);
    await db.insert(schema.games).values(
      sf11Ids.map((id, i) => ({
        id,
        slug: `sf11-fail-${i}`,
        gameKind: "influence" as const,
        status: "completed" as const,
        config: "{}",
        minPlayers: 6,
        maxPlayers: 6,
      })),
    );
    const dirtyMap11 = new Map<string, CloudDirtyWatchGame>(
      sf11Ids.map((id, i) => [
        id,
        {
          gameId: id,
          dirtyAtMs: 1_000,
          dirtyRevision: 1,
          dirtyToken: `f-${i}`,
          hasViews: true,
          hasReactions: false,
        },
      ]),
    );
    queuedJobs.length = 0;
    setCloudWatchStateTransportForTests({
      ...sf10Transport,
      listDirtyGames: async (limit = 50, afterGameId) =>
        [...dirtyMap11.values()]
          .sort((a, b) => a.gameId.localeCompare(b.gameId))
          .filter((e) => (!afterGameId ? true : e.gameId > afterGameId))
          .slice(0, limit),
      readGameStats: async () => {
        throw new Error("persistent storage error");
      },
    });
    const trig11 = await sqsApp.request(
      "/api/internal/lambda-sqs-events",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "house.watch-state-flush" }),
      },
      { clientAddress: "127.0.0.1" },
    );
    expect(trig11.status).toBe(200);
    expect(((await trig11.json()) as { continuationQueued: boolean }).continuationQueued).toBe(true);
    let processedJobs = 0;
    while (queuedJobs.length > 0 && processedJobs < 30) {
      processedJobs += 1;
      const next = queuedJobs.shift()!;
      await executeAsyncJob(db, next);
    }
    expect(queuedJobs).toHaveLength(0);
    // 6 traversals * 2 pages - 1 initial trigger = 11 continuation jobs, strictly bounded!
    expect(processedJobs).toBe(11);

    // (3b) SF-11 / AC-06: Persistent late-stage cleanup/transaction failures MUST NOT reset
    //      stalledAttempts and MUST terminate cleanly at the configured stall limit.
    for (const mode of ["marker_delete_throws", "orphan_delete_throws", "reaction_ack_false", "reaction_tx_throws"] as const) {
      queuedJobs.length = 0;
      const singleFailId = mode === "orphan_delete_throws" ? `orphan-fail-${randomUUID()}` : sf11Ids[0]!;
      const singleDirty: CloudDirtyWatchGame = {
        gameId: singleFailId,
        dirtyAtMs: 2_000,
        dirtyRevision: 1,
        dirtyToken: `tok-${mode}`,
        hasViews: true,
        hasReactions: mode === "reaction_ack_false" || mode === "reaction_tx_throws",
      };
      setCloudWatchStateTransportForTests({
        ...sf10Transport,
        listDirtyGames: async (_limit, afterGameId) => (afterGameId ? [] : [singleDirty]),
        readGameStats: async (gid) => ({
          gameId: gid,
          viewCount: 5,
          upReactionCount: 0,
          downReactionCount: 0,
          statsVersion: 1,
          updatedAtMs: 5_000,
        }),
        listDirtyGameReactionsPage: async (gid) =>
          mode === "reaction_ack_false" || mode === "reaction_tx_throws"
            ? {
                items: [
                  {
                    gameId: gid,
                    gameKind: "influence",
                    cueHash: "ch-fail",
                    viewerKeyHash: "vh-fail",
                    userId: null,
                    cueKey: "cue-fail",
                    previousCueKey: null,
                    sentiment: "up",
                    tapCount: 1,
                    elapsedMs: 100,
                    cueDurationMs: 4000,
                    boundaryDistanceMs: 100,
                    activePart: "speech",
                    audience: null,
                    playbackMode: "replay",
                    firstReactedAtMs: 4_000,
                    updatedAtMs: 4_000,
                    version: 1,
                  },
                ],
                hasMore: false,
              }
            : { items: [], hasMore: false },
        clearDirtyGameReactionIfUnchanged: async () => false,
        deleteOrphanGameWatchData: async () => {
          if (mode === "orphan_delete_throws") throw new Error("orphan delete unavailable");
        },
        clearDirtyGameIfUnchanged: async () => {
          if (mode === "marker_delete_throws") throw new Error("marker delete unavailable");
          return false;
        },
      });
      const targetDb = mode === "reaction_tx_throws"
        ? (new Proxy(db, {
            get(target, prop, receiver) {
              if (prop === "transaction") {
                return async () => {
                  throw new Error("simulated reaction upsert rollback");
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }) as typeof db)
        : db;
      const targetSqsApp = createLambdaSqsEventRoutes(targetDb, { apiRuntimeRole: "job-worker" });
      await targetSqsApp.request(
        "/api/internal/lambda-sqs-events",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source: "house.watch-state-flush" }),
        },
        { clientAddress: "127.0.0.1" },
      );
      let steps = 0;
      while (queuedJobs.length > 0 && steps < 15) {
        steps += 1;
        await executeAsyncJob(targetDb, queuedJobs.shift()!);
      }
      expect(queuedJobs).toHaveLength(0);
      expect(steps).toBe(5);
    }

    // (4) AC-04 & SF-18: 2,051 REAL existing games in DIRTY_STATS with simulated transport latency
    //     drain via batched BatchGetItem reads, bulk version-fenced PostgreSQL upserts, and
    //     bounded-concurrency conditional acks well inside the HTTP deadline, ranking #2,051 #1.
    const baseMs = Date.UTC(2026, 1, 1, 0, 0, 0);
    const highViewWolfId = `zzzz-top-${randomUUID().slice(0, 8)}`;
    const precedingRealIds = Array.from(
      { length: 2_050 },
      (_, i) => `a-real-${String(i).padStart(4, "0")}-${randomUUID().slice(0, 6)}`,
    );
    const ac04AllIds = [...precedingRealIds, highViewWolfId];
    // Bulk insert 2,051 real game rows in chunks so the fixture exercises genuine reads, bulk SQL upserts, and acks.
    for (let offset = 0; offset < ac04AllIds.length; offset += 500) {
      const chunk = ac04AllIds.slice(offset, offset + 500);
      await db.insert(schema.games).values(
        chunk.map((id, idx) => ({
          id,
          slug: `wolf-dirty-real-${String(offset + idx).padStart(4, "0")}`,
          gameKind: "werewolf" as const,
          status: "completed" as const,
          config: "{}",
          minPlayers: 6,
          maxPlayers: 6,
          createdAt: new Date(baseMs + (offset + idx) * 1_000).toISOString(),
        })),
      );
    }
    const ac04DirtyStats = new Map<string, { gameId: string; dirtyAtMs: number; dirtyToken: string }>(
      ac04AllIds.map((id, i) => [id, { gameId: id, dirtyAtMs: 70_000 + i, dirtyToken: `st-${i}` }]),
    );
    const ac04DirtyGames = new Map<string, CloudDirtyWatchGame>([
      [
        highViewWolfId,
        {
          gameId: highViewWolfId,
          dirtyAtMs: 90_000,
          dirtyRevision: 1,
          dirtyToken: "ac04-top",
          hasViews: true,
          hasReactions: true,
        },
      ],
    ]);
    let batchReadCalls = 0;
    let singleReadCalls = 0;
    let inflightAcks = 0;
    let maxConcurrentAcks = 0;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    setCloudWatchStateTransportForTests({
      ...sf10Transport,
      listDirtyGames: async () => [...ac04DirtyGames.values()],
      listDirtyStatsGames: async (limit = 100, afterGameId) => {
        await sleep(3);
        return ac04AllIds
          .filter((id) => (!afterGameId || id > afterGameId) && ac04DirtyStats.has(id))
          .slice(0, limit)
          .map((id) => ac04DirtyStats.get(id)!);
      },
      clearDirtyStatsGameIfUnchanged: async (gid, token) => {
        inflightAcks += 1;
        if (inflightAcks > maxConcurrentAcks) maxConcurrentAcks = inflightAcks;
        try {
          await sleep(3);
          const current = ac04DirtyStats.get(gid);
          if (!current || current.dirtyToken !== token) return false;
          ac04DirtyStats.delete(gid);
          return true;
        } finally {
          inflightAcks -= 1;
        }
      },
      readGameStats: async (gid) => {
        singleReadCalls += 1;
        return {
          gameId: gid,
          viewCount: gid === highViewWolfId ? 77 : 2,
          upReactionCount: 0,
          downReactionCount: 0,
          statsVersion: 1,
          updatedAtMs: 80_000,
        };
      },
      readGameStatsBatch: async (gids) => {
        batchReadCalls += 1;
        await sleep(3);
        return new Map(
          gids.map((gid) => [
            gid,
            {
              gameId: gid,
              viewCount: gid === highViewWolfId ? 77 : 2,
              upReactionCount: 0,
              downReactionCount: 0,
              statsVersion: 1,
              updatedAtMs: 80_000,
            },
          ]),
        );
      },
      clearDirtyGameIfUnchanged: async (gid) => ac04DirtyGames.delete(gid),
    });
    const wolfAdminApp = createWerewolfAdminRoutes(db);
    const rankedStart = Date.now();
    const rankedRes = await wolfAdminApp.request("/api/admin/werewolf?sort=most_watched", {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const rankedElapsedMs = Date.now() - rankedStart;
    expect(rankedRes.status).toBe(200);
    const rankedRows = (await rankedRes.json()) as Array<{ id: string; viewCount: number }>;
    expect(rankedRows[0]).toMatchObject({ id: highViewWolfId, viewCount: 77 });
    // Batched reads (21 pages, 0 sequential single reads) + bounded concurrency + complete drain well under timeout!
    expect(singleReadCalls).toBe(0);
    expect(batchReadCalls).toBe(21);
    expect(maxConcurrentAcks).toBeGreaterThan(1);
    expect(rankedElapsedMs).toBeLessThan(5_000);
    expect(ac04DirtyStats.size).toBe(0);
    expect(ac04DirtyGames.has(highViewWolfId)).toBe(true);

    // (4b) SF-18 & SF-21: Deterministic partial-page timeout across a multi-page DIRTY_STATS backlog
    //      (filtering active markers before applying limit to match DynamoDB Query semantics)
    //      returns within bounded elapsed time and background watch_state_flush drains all 250 games.
    const slowIds = precedingRealIds.slice(0, 250);
    const slowDirtyStats = new Map<string, { gameId: string; dirtyAtMs: number; dirtyToken: string }>(
      slowIds.map((id, i) => [id, { gameId: id, dirtyAtMs: 95_000 + i, dirtyToken: `slow-${i}` }]),
    );
    let partialAckCount = 0;
    let stallAfter25 = true;
    queuedJobs.length = 0;
    const slowStatsTransport: CloudWatchStateTransport = {
      ...sf10Transport,
      listDirtyStatsGames: async (limit = 100, afterGameId) =>
        slowIds
          .filter((id) => (!afterGameId || id > afterGameId) && slowDirtyStats.has(id))
          .slice(0, limit)
          .map((id) => slowDirtyStats.get(id)!),
      clearDirtyStatsGameIfUnchanged: async (gid, token) => {
        partialAckCount += 1;
        if (stallAfter25 && partialAckCount > 25) {
          await sleep(120);
        }
        const current = slowDirtyStats.get(gid);
        if (!current || current.dirtyToken !== token) return false;
        slowDirtyStats.delete(gid);
        return true;
      },
      readGameStatsBatch: async (gids) =>
        new Map(
          gids.map((gid) => [
            gid,
            {
              gameId: gid,
              viewCount: 99,
              upReactionCount: 0,
              downReactionCount: 0,
              statsVersion: 2,
              updatedAtMs: 96_000,
            },
          ]),
        ),
    };
    setCloudWatchStateTransportForTests(slowStatsTransport);
    const multiBudgetStart = Date.now();
    const budgetOutcome = await flushDirtyWatchStatsForAdminBestEffort(db, {
      limit: 100,
      ackConcurrency: 5,
      maxDurationMs: 60,
      transport: slowStatsTransport,
    });
    expect(Date.now() - multiBudgetStart).toBeLessThan(220);
    expect(budgetOutcome.drained).toBe(false);
    expect(budgetOutcome.clearedStats).toBeGreaterThan(0);
    expect(budgetOutcome.clearedStats).toBeLessThan(100);
    expect(budgetOutcome.nextCursor).toBeNull();
    expect(budgetOutcome.backgroundDrainScheduled).toBe(true);
    expect(queuedJobs).toHaveLength(1);
    expect(queuedJobs[0]?.kind).toBe("watch_state_flush");
    expect(queuedJobs[0]?.payload).toMatchObject({
      statsOnly: true,
    });

    // Executing the queued resumable background job finishes draining all remaining pages cleanly.
    stallAfter25 = false;
    let bgSteps = 0;
    while (queuedJobs.length > 0 && bgSteps < 5) {
      bgSteps += 1;
      await executeAsyncJob(db, queuedJobs.shift()!);
    }
    expect(slowDirtyStats.size).toBe(0);
    const [lastSlowRow] = await db
      .select()
      .from(schema.gameWatchStats)
      .where(eq(schema.gameWatchStats.gameId, slowIds[249]!));
    expect(lastSlowRow?.viewCount).toBe(99);

    // (4c) SF-18: Slow SINGLE final page (40 games, 40ms/ack at concurrency 4 -> >400ms unbounded)
    //      aborts mid-page right around maxDurationMs (60ms), stops scheduling remaining acks,
    //      retains unacknowledged DIRTY_STATS markers, and background watch_state_flush drains all 40.
    const singlePageIds = precedingRealIds.slice(250, 290);
    const singlePageDirty = new Map<string, { gameId: string; dirtyAtMs: number; dirtyToken: string }>(
      singlePageIds.map((id, i) => [id, { gameId: id, dirtyAtMs: 105_000 + i, dirtyToken: `sp-${i}` }]),
    );
    let singlePageAckAttempts = 0;
    let ackDelayMs = 40;
    queuedJobs.length = 0;
    const singlePageTransport: CloudWatchStateTransport = {
      ...sf10Transport,
      listDirtyStatsGames: async (limit = 100, afterGameId) =>
        singlePageIds
          .filter((id) => (!afterGameId || id > afterGameId) && singlePageDirty.has(id))
          .slice(0, limit)
          .map((id) => singlePageDirty.get(id)!),
      readGameStatsBatch: async (gids) =>
        new Map(
          gids.map((gid) => [
            gid,
            {
              gameId: gid,
              viewCount: 123,
              upReactionCount: 0,
              downReactionCount: 0,
              statsVersion: 3,
              updatedAtMs: 106_000,
            },
          ]),
        ),
      clearDirtyStatsGameIfUnchanged: async (gid, token) => {
        singlePageAckAttempts += 1;
        if (ackDelayMs > 0) await sleep(ackDelayMs);
        const current = singlePageDirty.get(gid);
        if (!current || current.dirtyToken !== token) return false;
        singlePageDirty.delete(gid);
        return true;
      },
    };
    setCloudWatchStateTransportForTests(singlePageTransport);
    const singleStart = Date.now();
    const singleOutcome = await flushDirtyWatchStatsForAdminBestEffort(db, {
      limit: 100,
      ackConcurrency: 4,
      maxDurationMs: 60,
      transport: singlePageTransport,
    });
    const singleElapsedMs = Date.now() - singleStart;
    expect(singleElapsedMs).toBeLessThan(200);
    expect(singlePageAckAttempts).toBeLessThan(40);
    expect(singleOutcome.drained).toBe(false);
    expect(singlePageDirty.size).toBeGreaterThan(0);
    expect(singleOutcome.backgroundDrainScheduled).toBe(true);
    expect(queuedJobs).toHaveLength(1);
    expect(queuedJobs[0]?.payload).toMatchObject({ statsOnly: true });

    // Background worker completes draining all retained markers cleanly.
    ackDelayMs = 0;
    let spSteps = 0;
    while (queuedJobs.length > 0 && spSteps < 5) {
      spSteps += 1;
      await executeAsyncJob(db, queuedJobs.shift()!);
    }
    expect(singlePageDirty.size).toBe(0);
    const [lastSingleRow] = await db
      .select()
      .from(schema.gameWatchStats)
      .where(eq(schema.gameWatchStats.gameId, singlePageIds[39]!));
    expect(lastSingleRow?.viewCount).toBe(123);

    // (4d) SF-19: Slow SQS queue transport during background drain handoff is strictly bounded by
    //      maxDurationMs and reports backgroundDrainScheduled: false when completion is unknown.
    const slowQueueId = precedingRealIds[290]!;
    const slowQueueDirty = new Map([[slowQueueId, { gameId: slowQueueId, dirtyAtMs: 110_000, dirtyToken: "sq-0" }]]);
    setCloudJobTransportForTests({
      send: async () => {
        await sleep(2_000);
        return { messageId: "too-late" };
      },
    });
    const slowQueueStart = Date.now();
    const slowQueueOutcome = await flushDirtyWatchStatsForAdminBestEffort(db, {
      limit: 100,
      maxDurationMs: 60,
      transport: {
        ...sf10Transport,
        listDirtyStatsGames: async () => [...slowQueueDirty.values()],
        readGameStatsBatch: async () => {
          await sleep(120);
          return new Map();
        },
        clearDirtyStatsGameIfUnchanged: async () => true,
      },
    });
    expect(Date.now() - slowQueueStart).toBeLessThan(200);
    expect(slowQueueOutcome.drained).toBe(false);
    expect(slowQueueOutcome.backgroundDrainScheduled).toBe(false);

    // (5) AC-01: Immediate POST /api/werewolf registers GAME_ELIGIBLE#<id> BEFORE returning 201,
    //     so a cold API instance accepts watch writes immediately without a spectator read.
    const eligibleMarkers = new Map<string, string>();
    const savedProgress: Array<{ userId: string; gameId: string }> = [];
    setCloudWatchStateTransportForTests({
      ...sf10Transport,
      markWatchableGame: async (gid, kind) => {
        eligibleMarkers.set(gid, kind);
      },
      isWatchableGameMarked: async (gid, kind) => eligibleMarkers.get(gid) === kind,
      putUserProgress: async (uid, progress) => {
        savedProgress.push({ userId: uid, gameId: progress.gameId });
        return { saved: true };
      },
    });
    const werewolfApp = createWerewolfRoutes(db);
    const createRes = await werewolfApp.request("/api/werewolf", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        preset: "one_wolf",
        agentProfileIds: [],
        maxDays: 1,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; slug: string };
    expect(eligibleMarkers.get(created.id)).toBe("werewolf");

    // Simulate a completely cold sibling Lambda instance: empty in-process cache + cold DB + empty projection store.
    clearVerifiedWatchGameCacheForTests();
    const coldWatchApp = createWatchRoutes(db, {
      isDatabaseWarm: () => false,
      projectionStore: createMemoryPublicProjectionStore(),
    });
    const coldWrite = await coldWatchApp.request(`/api/watch/progress/${created.id}`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${viewerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        gameKind: "werewolf",
        cueKey: `${created.id}:mystery:1`,
        elapsedMs: 1200,
        cursor: 1,
        audience: "mystery",
        progressRatio: 0.1,
        completed: false,
        followingLive: true,
        updatedAtMs: Date.now(),
      }),
    });
    expect(coldWrite.status).toBe(200);
    expect(await coldWrite.json()).toMatchObject({ saved: true });
    expect(savedProgress).toEqual([{ userId: viewerId, gameId: created.id }]);
    } finally {
      if (origAsyncQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = origAsyncQueueUrl;
    }
  });

  test("rate-limits authenticated watch progress batch and single reads by unique ID cost and peer aggregate before storage reads", async () => {
    const userA = await insertUser();
    const userB = await insertUser();
    const tokenA = await createSessionToken(userA, { roles: ["gamer"], permissions: [] });
    const tokenB = await createSessionToken(userB, { roles: ["gamer"], permissions: [] });

    let batchReadCalls = 0;
    let singleReadCalls = 0;
    setCloudWatchStateTransportForTests({
      readUserProgress: async () => {
        singleReadCalls += 1;
        return null;
      },
      readUserProgressBatch: async () => {
        batchReadCalls += 1;
        return {};
      },
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
      listDirtyGames: async () => [],
      readGameStats: async () => null,
      listGameReactions: async () => [],
      listDirtyGameReactionsPage: async () => ({ items: [], hasMore: false }),
      clearDirtyGameReactionIfUnchanged: async () => true,
      clearDirtyGameIfUnchanged: async () => true,
      deleteOrphanGameWatchData: async () => {},
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    });

    const app = createWatchRoutes(db, {
      progressReadIdsPerMin: 5,
      progressReadPeerIdsPerMin: 7,
    });

    // User A reads 4 unique IDs (duplicates in payload count once) -> allowed (4/5 user, 4/7 peer).
    const batch1 = await app.request(
      "/api/watch/progress/batch",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
        body: JSON.stringify({ gameIds: ["g1", "g2", "g3", "g4", "g4"] }),
      },
      { clientAddress: "198.51.100.5" },
    );
    expect(batch1.status).toBe(200);
    expect(batchReadCalls).toBe(1);

    // User A requests 2 more IDs -> exceeds per-user quota (4 + 2 > 5) BEFORE calling readUserProgressBatch!
    const batch2 = await app.request(
      "/api/watch/progress/batch",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenA}`, "Content-Type": "application/json" },
        body: JSON.stringify({ gameIds: ["g5", "g6"] }),
      },
      { clientAddress: "198.51.100.5" },
    );
    expect(batch2.status).toBe(429);
    expect(Number(batch2.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(batchReadCalls).toBe(1);

    // User A still has 1 remaining unit -> single GET succeeds (5/5 user, 5/7 peer), then next single GET returns 429!
    const get1 = await app.request(
      "/api/watch/progress/g5",
      {
        method: "GET",
        headers: { Authorization: `Bearer ${tokenA}` },
      },
      { clientAddress: "198.51.100.5" },
    );
    expect(get1.status).toBe(200);
    expect(singleReadCalls).toBe(1);

    const get2 = await app.request(
      "/api/watch/progress/g6",
      {
        method: "GET",
        headers: { Authorization: `Bearer ${tokenA}` },
      },
      { clientAddress: "198.51.100.5" },
    );
    expect(get2.status).toBe(429);
    expect(singleReadCalls).toBe(1);

    // User B from the SAME peer (5/7 peer used) requesting 3 IDs exceeds peer aggregate (5 + 3 > 7) -> 429 BEFORE storage!
    const peerBlocked = await app.request(
      "/api/watch/progress/batch",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
        body: JSON.stringify({ gameIds: ["g1", "g2", "g3"] }),
      },
      { clientAddress: "198.51.100.5" },
    );
    expect(peerBlocked.status).toBe(429);
    expect(batchReadCalls).toBe(1);

    // User B requesting 2 IDs fits in the remaining peer quota (5 + 2 <= 7) -> 200!
    const peerAllowed = await app.request(
      "/api/watch/progress/batch",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
        body: JSON.stringify({ gameIds: ["g1", "g2"] }),
      },
      { clientAddress: "198.51.100.5" },
    );
    expect(peerAllowed.status).toBe(200);
    expect(batchReadCalls).toBe(2);
  });

  test("validates watch sessions against current auth state (bans, revocation, and zero-DB cloud snapshots)", async () => {
    await seedRBAC(db);
    const actorId = await insertUser(randomUUID(), ["admin"]);
    const userId = await insertUser();
    const game = await insertGame("influence");
    const preBanJwt = await createSessionToken(userId, { roles: ["gamer"], permissions: [] });
    const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0";

    const cloudAuth = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(cloudAuth);
    await syncUserAuthSnapshotToCloud(db, userId);

    const store = createMemoryPublicProjectionStore();
    await store.put(
      `public/v1/games/${game.id}/entry.json`,
      JSON.stringify({
        id: game.id,
        slug: game.slug,
        gameKind: "influence",
        status: "completed",
        visibility: "public",
        createdAt: new Date().toISOString(),
      }),
    );
    await store.put(
      `public/v1/games/${game.id}/presentation.json`,
      JSON.stringify({
        gameId: game.id,
        cues: [{ key: "r1:speech:1" }],
      }),
    );

    const cloudWatch: CloudWatchStateTransport = {
      readUserProgress: async () => null,
      readUserProgressBatch: async () => ({}),
      putUserProgress: async () => ({ saved: true }),
      recordUniqueView: async () => ({ counted: true }),
      recordMomentReaction: async (rec) => ({ sentiment: rec.sentiment, tapCount: rec.tapCount }),
      listDirtyGames: async () => [],
      readGameStats: async () => null,
      listGameReactions: async () => [],
      listDirtyGameReactionsPage: async () => ({ items: [], hasMore: false }),
      clearDirtyGameReactionIfUnchanged: async () => true,
      clearDirtyGameIfUnchanged: async () => true,
      deleteOrphanGameWatchData: async () => {},
      isUserDeleted: async () => false,
      deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
    };
    setCloudWatchStateTransportForTests(cloudWatch);
    clearVerifiedWatchGameCacheForTests();

    let dbWakeCalls = 0;
    const coldCloudApp = createWatchRoutes(db, {
      ensureDatabaseReady: async () => {
        dbWakeCalls += 1;
      },
      isDatabaseWarm: () => false,
      projectionStore: store,
    });

    // (1) Active user succeeds against cloud auth snapshot with ZERO DB wakeups!
    const okGet = await coldCloudApp.request(`/api/watch/progress/${game.id}`, {
      headers: { Authorization: `Bearer ${preBanJwt}` },
    });
    expect(okGet.status).toBe(200);
    expect(dbWakeCalls).toBe(0);

    // (2) Ban the account and sync cloud auth snapshot with revocation watermark.
    await db.transaction((tx) => banAccountInTransaction(tx, { userId, actorId, reason: "Abuse test" }));
    const revokeMs = Date.now() + 2_000;
    await syncUserAuthSnapshotToCloud(db, userId, { revokedBeforeMs: revokeMs, clearOwnerLearningMcp: true });

    const assertAllRejected = async (appToTest: ReturnType<typeof createWatchRoutes>, token: string, label: string) => {
      const getRes = await appToTest.request(`/api/watch/progress/${game.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect({ label, ep: "get", status: getRes.status }).toEqual({ label, ep: "get", status: 401 });

      const batchRes = await appToTest.request("/api/watch/progress/batch", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ gameIds: [game.id] }),
      });
      expect({ label, ep: "batch", status: batchRes.status }).toEqual({ label, ep: "batch", status: 401 });

      const putRes = await appToTest.request(`/api/watch/progress/${game.id}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          gameKind: "influence",
          cueKey: "r1:speech:1",
          elapsedMs: 1000,
          progressRatio: 0.2,
          completed: false,
          followingLive: false,
          updatedAtMs: Date.now(),
        }),
      });
      expect({ label, ep: "put", status: putRes.status }).toEqual({ label, ep: "put", status: 401 });

      const viewRes = await appToTest.request("/api/watch/view", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": ua },
        body: JSON.stringify({ gameId: game.id, gameKind: "influence", activeSeconds: 20, playbackMode: "replay" }),
      });
      expect({ label, ep: "view", status: viewRes.status }).toEqual({ label, ep: "view", status: 401 });

      const reactRes = await appToTest.request("/api/watch/moment-reaction", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": ua },
        body: JSON.stringify({
          gameId: game.id,
          gameKind: "influence",
          cueKey: "r1:speech:1",
          sentiment: "up",
          tapCount: 1,
          elapsedMs: 100,
          activePart: "speech",
          playbackMode: "replay",
        }),
      });
      expect({ label, ep: "react", status: reactRes.status }).toEqual({ label, ep: "react", status: 401 });
    };

    // Cloud auth rejects banned user across ALL watch endpoints with ZERO DB wakeups!
    await assertAllRejected(coldCloudApp, preBanJwt, "cloud-banned");
    expect(dbWakeCalls).toBe(0);

    // Unbanning preserves monotonic revokedBeforeMs: pre-ban JWT MUST stay rejected!
    await db.transaction((tx) => unbanAccountInTransaction(tx, { userId, actorId }));
    await syncUserAuthSnapshotToCloud(db, userId);
    await assertAllRejected(coldCloudApp, preBanJwt, "cloud-revoked-after-unban");
    expect(dbWakeCalls).toBe(0);

    // PostgreSQL fallback also rejects banned accounts without cloud auth state.
    await db.transaction((tx) => banAccountInTransaction(tx, { userId, actorId, reason: "Postgres fallback ban" }));
    setCloudAuthStateTransportForTests(null);
    setCloudWatchStateTransportForTests(null);
    const pgApp = createWatchRoutes(db);
    await assertAllRejected(pgApp, preBanJwt, "postgres-banned");

    // Cloud auth outage degrades cleanly to 503 AUTH_STATE_UNAVAILABLE (never 500 or bypass).
    setCloudAuthStateTransportForTests({
      ...cloudAuth,
      getUserSnapshot: async () => {
        throw new DynamoAuthUnavailableError("simulated auth table outage");
      },
    });
    const unavailableRes = await coldCloudApp.request(`/api/watch/progress/${game.id}`, {
      headers: { Authorization: `Bearer ${preBanJwt}` },
    });
    expect(unavailableRes.status).toBe(503);
    expect(await unavailableRes.json()).toMatchObject({ code: "AUTH_STATE_UNAVAILABLE", retryable: true });
  });
});
