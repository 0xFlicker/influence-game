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
import { createLambdaSqsEventRoutes } from "../routes/lambda-sqs-events.js";
import { executeAsyncJob } from "../services/async-job-runner.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { deleteAccount } from "../services/account-deletion.js";
import { processAccountDeletionTask } from "../services/account-deletion-worker.js";
import {
  setCloudWatchStateTransportForTests,
  type CloudDirtyWatchGame,
  type CloudMomentReactionRecord,
  type CloudWatchGameStats,
  type CloudWatchStateTransport,
} from "../lib/aws-dynamodb-watch-state.js";
import {
  clearVerifiedWatchGameCacheForTests,
  flushDirtyWatchStateToPostgres,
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
  clearVerifiedWatchGameCacheForTests();
  db = await setupTestDB();
});

afterEach(() => {
  setCloudWatchStateTransportForTests(null);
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
      remainingDirty: 0,
      hasMore: false,
      dbTouched: false,
    });

    // Populate one existing game + one missing game ID to prove FK-safe skipping
    dirtyEntries.push(
      { gameId: game.id, dirtyAtMs: 5_000, dirtyRevision: 2, hasViews: true, hasReactions: true },
      { gameId: "missing-game-id", dirtyAtMs: 5_000, dirtyRevision: 1, hasViews: true, hasReactions: false },
    );
    cloudStats.set(game.id, {
      gameId: game.id,
      viewCount: 17,
      upReactionCount: 3,
      downReactionCount: 1,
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
        listDirtyGames: async () => [{ gameId: game.id, dirtyAtMs: 7_000, dirtyRevision: 1, hasViews: false, hasReactions: true }],
        readGameStats: async () => null,
        listGameReactions: async () => [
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
          },
        ],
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

    // Incremental flush skips reactions older than committed watermark - 60s.
    const flushGame = await insertGame("influence");
    const flush1 = await flushDirtyWatchStateToPostgres(db, {
      transport: {
        readUserProgress: async () => null,
        readUserProgressBatch: async () => ({}),
        putUserProgress: async () => ({ saved: true }),
        recordUniqueView: async () => ({ counted: true }),
        recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
        listDirtyGames: async () => [{ gameId: flushGame.id, dirtyAtMs: 500_000, dirtyRevision: 2, hasViews: false, hasReactions: true }],
        readGameStats: async () => null,
        listGameReactions: async () => [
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
          },
        ],
        clearDirtyGameIfUnchanged: async () => true,
        deleteOrphanGameWatchData: async () => {},
        isUserDeleted: async () => false,
        deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
      },
    });
    expect(flush1.flushedReactions).toBe(2);

    // Second flush with only 1 newer reaction skips the historical 100_000ms row.
    const flush2 = await flushDirtyWatchStateToPostgres(db, {
      transport: {
        readUserProgress: async () => null,
        readUserProgressBatch: async () => ({}),
        putUserProgress: async () => ({ saved: true }),
        recordUniqueView: async () => ({ counted: true }),
        recordMomentReaction: async () => ({ sentiment: "up", tapCount: 1 }),
        listDirtyGames: async () => [{ gameId: flushGame.id, dirtyAtMs: 700_000, dirtyRevision: 3, hasViews: false, hasReactions: true }],
        readGameStats: async () => null,
        listGameReactions: async () => [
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
          },
          {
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
          },
        ],
        clearDirtyGameIfUnchanged: async () => true,
        deleteOrphanGameWatchData: async () => {},
        isUserDeleted: async () => false,
        deleteUserWatchData: async () => ({ deletedProgressCount: 0, anonymizedReactionCount: 0 }),
      },
    });
    expect(flush2.flushedReactions).toBe(1);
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
      listDirtyGames: async (limit = 50) => [...dirtyBacklog.values()].slice(0, limit),
      readGameStats: async () => null,
      listGameReactions: async () => [],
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
});
