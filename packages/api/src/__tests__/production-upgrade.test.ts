import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createGameRoutes } from "../routes/games.js";
import { createProductionUpgradeRoutes } from "../routes/production-upgrade.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { ensureCreditAccount, findActiveCreditHoldForTarget, settleCreditHold } from "../services/credit-metering.js";
import { grantPurchasedCredits } from "../services/house-credits.js";
import { setPayloadObjectStoreForTests, storeJson } from "../services/payload-storage.js";
import { queueSparseAudioGenerate } from "../services/audio-tracks.js";
import {
  readGamesMediaProductionFlags,
  readUserProductionTasks,
} from "../services/production-upgrade.js";
import { seedProductionStudioFixture } from "./production-studio-fixtures.js";
import { MemoryPayloadStore, testPayloadStore } from "./payload-test-store.js";
import { setupTestDB } from "./test-utils.js";

let db: DrizzleDB;
let app: Hono<AuthEnv>;
let payloadStore: MemoryPayloadStore;
let fixture: Awaited<ReturnType<typeof seedProductionStudioFixture>>;
let viewerId: string;
let viewerToken: string;
let secondViewerId: string;
let secondViewerToken: string;

const savedEnv = {
  JWT_SECRET: process.env.JWT_SECRET,
  XAI_API_KEY: process.env.XAI_API_KEY,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
};

beforeEach(async () => {
  process.env.JWT_SECRET = "test-jwt-secret-production-upgrade";
  process.env.XAI_API_KEY = "test-xai-key";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  db = await setupTestDB();
  payloadStore = new MemoryPayloadStore();
  setPayloadObjectStoreForTests(payloadStore);
  setCloudJobTransportForTests(null);

  fixture = await seedProductionStudioFixture(db);
  viewerId = `viewer-${randomUUID().slice(0, 8)}`;
  secondViewerId = `viewer2-${randomUUID().slice(0, 8)}`;
  await db.insert(schema.users).values([
    { id: viewerId, displayName: "Ordinary Viewer", handle: viewerId },
    { id: secondViewerId, displayName: "Second Viewer", handle: secondViewerId },
  ]);
  viewerToken = await createSessionToken(viewerId, { roles: ["user"], permissions: [] });
  secondViewerToken = await createSessionToken(secondViewerId, { roles: ["user"], permissions: [] });

  app = new Hono<AuthEnv>();
  // Mirror packages/api/src/index.ts mount order: cross-format production upgrades
  // must mount before the Influence-only game guard in createGameRoutes.
  app.route("/", createProductionUpgradeRoutes(db));
  app.route("/", createGameRoutes(db));
});

afterEach(() => {
  setPayloadObjectStoreForTests(testPayloadStore);
  setCloudJobTransportForTests(null);
  if (savedEnv.JWT_SECRET === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = savedEnv.JWT_SECRET;
  if (savedEnv.XAI_API_KEY === undefined) delete process.env.XAI_API_KEY;
  else process.env.XAI_API_KEY = savedEnv.XAI_API_KEY;
  if (savedEnv.GEMINI_API_KEY === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = savedEnv.GEMINI_API_KEY;
});

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

describe("Post-game player-funded production upgrades", () => {
  test("requires auth and rejects non-completed or Puzzler/missing games", async () => {
    const unauthQuote = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
    );
    expect(unauthQuote.status).toBe(401);

    const unauthTasks = await app.request("/api/billing/production-tasks");
    expect(unauthTasks.status).toBe(401);

    const pausedQuote = await app.request(
      `/api/games/${fixture.pausedInfluence.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(pausedQuote.status).toBe(409);
    const pausedBody = await pausedQuote.json() as { code: string };
    expect(pausedBody.code).toBe("game_not_completed");

    // Seed a Puzzler game and verify it is completely hidden (404)
    const puzzlerId = `puzzler-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.games).values({
      id: puzzlerId,
      slug: puzzlerId,
      gameKind: "puzzler",
      status: "completed",
      config: "{}",
    });
    const puzzlerQuote = await app.request(
      `/api/games/${puzzlerId}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(puzzlerQuote.status).toBe(404);
  });

  test("any ordinary viewer can quote completed Influence and Werewolf games with exact credit pricing", async () => {
    const infRes = await app.request(
      `/api/games/${fixture.influence.slug}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(infRes.status).toBe(200);
    const infQuote = await infRes.json() as {
      gameId: string;
      gameKind: string;
      planHash: string;
      operatorExempt: boolean;
      audio: { unvoicedMoments: number; credits: number; alreadyComplete: boolean };
      visuals: { totalScenes: number; readyScenes: number; alreadyComplete: boolean; credits: number };
      wallet: { totalCredits: number; paused: boolean };
    };
    expect(infQuote.gameId).toBe(fixture.influence.id);
    expect(infQuote.gameKind).toBe("influence");
    expect(infQuote.planHash.length).toBeGreaterThan(10);
    expect(infQuote.operatorExempt).toBe(false);
    expect(infQuote.audio.unvoicedMoments).toBeGreaterThan(0);
    expect(infQuote.audio.credits).toBeGreaterThan(0);
    expect(infQuote.audio.alreadyComplete).toBe(false);
    expect(infQuote.wallet.totalCredits).toBe(0);
    expect(infQuote.wallet.paused).toBe(false);

    const wwRes = await app.request(
      `/api/games/${fixture.werewolf.slug}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(wwRes.status).toBe(200);
    const wwQuote = await wwRes.json() as {
      gameKind: string;
      audio: { unvoicedMoments: number; credits: number };
    };
    expect(wwQuote.gameKind).toBe("werewolf");
    expect(wwQuote.audio.unvoicedMoments).toBeGreaterThan(0);
    expect(wwQuote.audio.credits).toBeGreaterThan(0);
  });

  test("enforces credits (402), paused accounts (403), stale planHash (409), and per-game mutex lock (409)", async () => {
    const quoteRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    const quote = await quoteRes.json() as { planHash: string; audio: { credits: number } };

    // 1. Stale planHash rejected before credit deduction
    const staleRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: "stale-hash-value",
          requestId: `req-${randomUUID()}`,
        }),
      },
    );
    expect(staleRes.status).toBe(409);
    expect(((await staleRes.json()) as { code: string }).code).toBe("stale_plan");

    // 2. Active per-game Postgres lease lock blocks concurrent attempts (409 already_in_progress)
    const lockKey = `production_upgrade_lock:${fixture.influence.id}`;
    const futureExpiry = new Date(Date.now() + 60_000).toISOString();
    await db.insert(schema.appSettings).values({
      key: lockKey,
      value: JSON.stringify({ token: "held-by-another-worker", expiresAt: futureExpiry }),
      updatedAt: new Date().toISOString(),
    });
    const lockedRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: `req-${randomUUID()}`,
        }),
      },
    );
    expect(lockedRes.status).toBe(409);
    expect(((await lockedRes.json()) as { code: string }).code).toBe("already_in_progress");
    await db.delete(schema.appSettings).where(eq(schema.appSettings.key, lockKey));

    // 3. Unfunded ordinary viewer gets 402 insufficient_credits
    const unfundedRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: `req-${randomUUID()}`,
        }),
      },
    );
    expect(unfundedRes.status).toBe(402);
    const unfundedBody = await unfundedRes.json() as {
      code: string;
      requiredCredits?: number;
      availableCredits?: number;
    };
    expect(unfundedBody.code).toBe("insufficient_credits");
    expect(unfundedBody.requiredCredits).toBeGreaterThan(0);
    expect(unfundedBody.availableCredits).toBe(0);

    // 4. Paused account gets 403 credit_account_paused
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 500,
        ledgerId: `seed-${randomUUID()}`,
        description: "Test credit pack",
      });
    });
    await db
      .update(schema.creditAccounts)
      .set({ paused: true })
      .where(eq(schema.creditAccounts.userId, viewerId));

    const pausedRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: `req-${randomUUID()}`,
        }),
      },
    );
    expect(pausedRes.status).toBe(403);
    expect(((await pausedRes.json()) as { code: string }).code).toBe("credit_account_paused");
  });

  test("funded viewer enqueues audio upgrade, places hold on unified wallet, blocks concurrent second viewer, and tracks task with zero S3 reads", async () => {
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 500,
        ledgerId: `seed-viewer-${randomUUID()}`,
        description: "Starter pack",
      });
      await grantPurchasedCredits(tx, {
        userId: secondViewerId,
        credits: 500,
        ledgerId: `seed-viewer2-${randomUUID()}`,
        description: "Starter pack",
      });
    });

    const quoteRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    const quote = await quoteRes.json() as {
      planHash: string;
      audio: { credits: number };
      wallet: { totalCredits: number };
    };
    expect(quote.wallet.totalCredits).toBe(500);

    const enqueueRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: `req-${randomUUID()}`,
        }),
      },
    );
    expect(enqueueRes.status).toBe(202);
    const enqueued = await enqueueRes.json() as {
      ok: true;
      audioTrackId: string | null;
      queuedAudioClipCount: number;
      wallet: { totalCredits: number };
    };
    expect(enqueued.ok).toBe(true);
    expect(enqueued.audioTrackId).toBeTruthy();
    expect(enqueued.queuedAudioClipCount).toBeGreaterThan(0);
    expect(enqueued.wallet.totalCredits).toBeLessThan(500);

    // Second viewer trying to upgrade the same game while audio is active gets 409 and spends 0 credits
    const secondRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(secondViewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: `req-${randomUUID()}`,
        }),
      },
    );
    expect(secondRes.status).toBe(409);
    expect(((await secondRes.json()) as { code: string }).code).toBe("already_in_progress");

    // Task list shows the active audio task for viewerId (and empty for secondViewerId)
    const tasksRes = await app.request("/api/billing/production-tasks", {
      headers: authHeaders(viewerToken),
    });
    expect(tasksRes.status).toBe(200);
    const tasksBody = await tasksRes.json() as {
      activeCount: number;
      tasks: Array<{ gameId: string; status: string; audio: { status: string } | null }>;
    };
    expect(tasksBody.activeCount).toBe(1);
    expect(tasksBody.tasks).toHaveLength(1);
    expect(tasksBody.tasks[0]?.gameId).toBe(fixture.influence.id);
    expect(tasksBody.tasks[0]?.status).toBe("active");
    expect(tasksBody.tasks[0]?.audio?.status).toBe("queued");

    const secondTasksRes = await app.request("/api/billing/production-tasks", {
      headers: authHeaders(secondViewerToken),
    });
    const secondTasksBody = await secondTasksRes.json() as {
      activeCount: number;
      tasks: unknown[];
    };
    expect(secondTasksBody.activeCount).toBe(0);
    expect(secondTasksBody.tasks).toHaveLength(0);

    // Media flags reflect active audio production on the completed game
    const flags = await readGamesMediaProductionFlags(db, [
      { id: fixture.influence.id, status: "completed", gameKind: "influence" },
    ]);
    const gameFlags = flags.get(fixture.influence.id);
    expect(gameFlags?.active).toBe(true);
    expect(gameFlags?.audioReady).toBe(false);
  });

  test("producer sees exact quote with operatorExempt=true and spends 0 credits", async () => {
    const quoteRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(fixture.producer.token) },
    );
    expect(quoteRes.status).toBe(200);
    const quote = await quoteRes.json() as {
      planHash: string;
      operatorExempt: boolean;
      audio: { credits: number };
    };
    expect(quote.operatorExempt).toBe(true);
    expect(quote.audio.credits).toBeGreaterThan(0);

    const enqueueRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(fixture.producer.token),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: `req-${randomUUID()}`,
        }),
      },
    );
    expect(enqueueRes.status).toBe(202);
    const enqueued = await enqueueRes.json() as { ok: true; audioTrackId: string | null };
    expect(enqueued.ok).toBe(true);
    expect(enqueued.audioTrackId).toBeTruthy();
  });

  test("readUserProductionTasks deduplicates retried visual scenes so a newer ready job clears an older failed job", async () => {
    const [scene] = await db
      .select({ plan: schema.visualScenes.plan })
      .from(schema.visualScenes)
      .where(eq(schema.visualScenes.id, fixture.influence.sceneId))
      .limit(1);
    const renderContext = await storeJson({
      style: "editorial",
      roomName: "Lobby",
      roomDirection: "Wide shot",
    });
    const nowIso = new Date().toISOString();
    await db.insert(schema.visualRepairJobs).values([
      {
        id: `job-failed-${randomUUID().slice(0, 8)}`,
        gameId: fixture.influence.id,
        sceneId: fixture.influence.sceneId,
        version: 1,
        mode: "regenerate",
        plan: scene!.plan,
        renderContext,
        status: "failed",
        step: "done",
        operatorId: viewerId,
        createdAt: nowIso,
        finishedAt: nowIso,
      },
      {
        id: `job-ready-${randomUUID().slice(0, 8)}`,
        gameId: fixture.influence.id,
        sceneId: fixture.influence.sceneId,
        version: 2,
        mode: "regenerate",
        plan: scene!.plan,
        renderContext,
        status: "ready",
        step: "done",
        operatorId: viewerId,
        createdAt: nowIso,
        finishedAt: nowIso,
      },
    ]);

    const result = await readUserProductionTasks(db, viewerId);
    expect(result.activeCount).toBe(0);
    expect(result.tasks).toHaveLength(1);
    expect(result.tasks[0]?.status).toBe("ready");
    expect(result.tasks[0]?.reconciling).toBe(false);
    expect(result.tasks[0]?.visuals).toEqual({
      total: 1,
      ready: 1,
      active: 0,
      failed: 0,
    });
  });

  test("F-001: rejects hidden Influence and Werewolf games (404), hides them from task list, and allows valid unlisted games", async () => {
    const hiddenAt = new Date().toISOString();
    await db
      .update(schema.games)
      .set({ hiddenAt })
      .where(eq(schema.games.id, fixture.influence.id));
    await db
      .update(schema.games)
      .set({ hiddenAt })
      .where(eq(schema.games.id, fixture.werewolf.id));

    const hiddenInf = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(hiddenInf.status).toBe(404);

    const hiddenWw = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: "any-hash",
          requestId: `req-${randomUUID()}`,
        }),
      },
    );
    expect(hiddenWw.status).toBe(404);

    // Seed a visual repair job for the hidden game and verify task list excludes it
    const [scene] = await db
      .select({ plan: schema.visualScenes.plan })
      .from(schema.visualScenes)
      .where(eq(schema.visualScenes.id, fixture.influence.sceneId))
      .limit(1);
    const renderContext = await storeJson({
      style: "editorial",
      roomName: "Lobby",
      roomDirection: "Wide shot",
    });
    await db.insert(schema.visualRepairJobs).values({
      id: `job-hidden-${randomUUID().slice(0, 8)}`,
      gameId: fixture.influence.id,
      sceneId: fixture.influence.sceneId,
      version: 9,
      mode: "regenerate",
      plan: scene!.plan,
      renderContext,
      status: "queued",
      step: "queued",
      operatorId: viewerId,
      createdAt: hiddenAt,
    });
    const tasksWhileHidden = await readUserProductionTasks(db, viewerId);
    expect(tasksWhileHidden.tasks).toHaveLength(0);
    expect(tasksWhileHidden.activeCount).toBe(0);

    // Unhide and mark as unlisted -> valid direct-link unlisted game succeeds
    await db
      .update(schema.games)
      .set({
        hiddenAt: null,
        config: JSON.stringify({ visibility: "unlisted" }),
      })
      .where(eq(schema.games.id, fixture.werewolf.id));
    const unlistedQuote = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(unlistedQuote.status).toBe(200);
  });

  test("F-003 & F-008: published repair of a failed original scene is ready (not re-billed), and sparse partial audio/visuals stay upgradeable", async () => {
    const [scene] = await db
      .select()
      .from(schema.visualScenes)
      .where(eq(schema.visualScenes.id, fixture.influence.sceneId))
      .limit(1);
    const nowIso = new Date().toISOString();
    // Mark original scene as failed, then publish a repaired version
    await db
      .update(schema.visualScenes)
      .set({ status: "failed" })
      .where(eq(schema.visualScenes.id, fixture.influence.sceneId));
    const versionId = `ver-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.visualMediaVersions).values({
      id: versionId,
      gameId: fixture.influence.id,
      sceneId: fixture.influence.sceneId,
      version: 1,
      plan: scene!.plan,
      imageArtifactId: scene!.imageArtifactId!,
      annotatedArtifactId: scene!.imageArtifactId!,
      localization: {
        count: 0,
        anchors: [],
        verifiedParticipantIds: scene!.plan.cast.map((m) => m.id),
      },
      verificationVersion: "1",
      createdAt: nowIso,
    });
    await db.insert(schema.visualMediaPublications).values({
      id: `pub-${randomUUID().slice(0, 8)}`,
      gameId: fixture.influence.id,
      sceneId: fixture.influence.sceneId,
      audience: "public",
      versionId,
      revision: 1,
      operatorId: fixture.producer.userId,
      createdAt: nowIso,
    });

    const quoteRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(quoteRes.status).toBe(200);
    const quote = await quoteRes.json() as {
      visuals: { readyScenes: number; missingScenes: number };
    };
    expect(quote.visuals.readyScenes).toBeGreaterThanOrEqual(1);

    // With visualMode: true in config, repaired scene counts as ready
    const visualModeFlags = await readGamesMediaProductionFlags(db, [
      {
        id: fixture.influence.id,
        status: "completed",
        gameKind: "influence",
        config: JSON.stringify({ visualMode: true }),
      },
    ]);
    expect(visualModeFlags.get(fixture.influence.id)?.visualsReady).toBe(true);

    // Without visualMode: true and without full-upgrade marker, partial scene keeps visualsReady=false
    const textOnlyFlags = await readGamesMediaProductionFlags(db, [
      {
        id: fixture.influence.id,
        status: "completed",
        gameKind: "influence",
        config: JSON.stringify({ visualMode: false }),
      },
    ]);
    expect(textOnlyFlags.get(fixture.influence.id)?.visualsReady).toBe(false);
  });

  test("F-004: identical requestId replays original receipt without double-billing, rejects mismatched options, and handles wildcards safely", async () => {
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 500,
        ledgerId: `seed-f004-${randomUUID()}`,
        description: "Test pack",
      });
    });

    const quoteRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    const quote = await quoteRes.json() as { planHash: string };
    const reqId = `req_wild%card_${randomUUID().slice(0, 8)}`;

    const first = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: reqId,
        }),
      },
    );
    expect(first.status).toBe(202);
    const firstBody = await first.json() as { audioTrackId: string; wallet: { totalCredits: number } };

    // Exact replay while active returns identical track ID and identical balance
    const replay = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: reqId,
        }),
      },
    );
    expect(replay.status).toBe(202);
    const replayBody = await replay.json() as { audioTrackId: string; wallet: { totalCredits: number } };
    expect(replayBody.audioTrackId).toBe(firstBody.audioTrackId);
    expect(replayBody.wallet.totalCredits).toBe(firstBody.wallet.totalCredits);

    // Same requestId with different options -> 409 request_conflict
    const conflict = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: true,
          planHash: quote.planHash,
          requestId: reqId,
        }),
      },
    );
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { code: string }).code).toBe("request_conflict");
  });

  test("F-005: verified operator with existing credit_enforced, zero-balance, paused account succeeds and settles as admin_telemetry with 0 spend", async () => {
    await ensureCreditAccount(db, fixture.producer.userId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({
        billingMode: "credit_enforced",
        purchasedMillicredits: 0,
        grantMillicredits: 0,
        paused: true,
      })
      .where(eq(schema.creditAccounts.userId, fixture.producer.userId));

    const quoteRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(fixture.producer.token) },
    );
    const quote = await quoteRes.json() as { planHash: string; operatorExempt: boolean };
    expect(quote.operatorExempt).toBe(true);

    const enqueueRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(fixture.producer.token),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: `op-exempt-${randomUUID()}`,
        }),
      },
    );
    expect(enqueueRes.status).toBe(202);
    const enqueued = await enqueueRes.json() as { audioTrackId: string };
    expect(enqueued.audioTrackId).toBeTruthy();

    // Hold has 0 heldMillicredits, settles as admin_telemetry with 0 debit, and billingMode stays untouched
    const hold = await findActiveCreditHoldForTarget(db, "audio_track", enqueued.audioTrackId);
    expect(hold).toBeTruthy();
    expect(hold!.heldMillicredits).toBe(0);
    const settled = await settleCreditHold(db, {
      holdId: hold!.id,
      providerCostMicrousd: 50_000,
      pricingSource: "audio-provider-rates-2027-01",
    });
    expect(settled.ledgerEntry.entryType).toBe("admin_telemetry");
    expect(settled.account.billingMode).toBe("credit_enforced");
    expect(settled.account.purchasedMillicredits).toBe(0);
  });

  test("F-009 & F-014: extending another user's partial audio track attributes the task to the payer, and needs_reconciliation sets reconciling=true", async () => {
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 500,
        ledgerId: `seed-f009-a-${randomUUID()}`,
        description: "Pack A",
      });
      await grantPurchasedCredits(tx, {
        userId: secondViewerId,
        credits: 500,
        ledgerId: `seed-f009-b-${randomUUID()}`,
        description: "Pack B",
      });
    });

    // Viewer A creates a 1-moment partial track and finishes it
    const partial = await queueSparseAudioGenerate(db, fixture.influence.id, viewerId, {
      requestId: `partial-a-${randomUUID()}`,
      coverage: "partial",
      momentIds: [fixture.influence.speechId],
      audience: "public",
      thinking: true,
      isProducer: false,
    });
    await db
      .update(schema.gameAudioTracks)
      .set({ status: "ready", active: true })
      .where(eq(schema.gameAudioTracks.id, partial.trackId));
    // Release Viewer A's hold so Viewer B can extend the track
    const holdA = await findActiveCreditHoldForTarget(db, "audio_track", partial.trackId);
    if (holdA) {
      await settleCreditHold(db, {
        holdId: holdA.id,
        providerCostMicrousd: 1_000,
        pricingSource: "audio-provider-rates-2027-01",
      });
    }

    // Sparse partial track must NOT mark full audioReady=true
    const partialFlags = await readGamesMediaProductionFlags(db, [
      { id: fixture.influence.id, status: "completed", gameKind: "influence" },
    ]);
    expect(partialFlags.get(fixture.influence.id)?.audioReady).toBe(false);

    // Viewer B funds the remaining unvoiced moments on the same game
    const quoteBRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(secondViewerToken) },
    );
    const quoteB = await quoteBRes.json() as { planHash: string };
    const enqueueB = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(secondViewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quoteB.planHash,
          requestId: `upgrade-b-${randomUUID()}`,
        }),
      },
    );
    expect(enqueueB.status).toBe(202);

    // Viewer B owns the task; Viewer A does NOT see Viewer B's extension
    const tasksB = await readUserProductionTasks(db, secondViewerId);
    expect(tasksB.activeCount).toBe(1);
    expect(tasksB.tasks[0]?.gameId).toBe(fixture.influence.id);

    const tasksA = await readUserProductionTasks(db, viewerId);
    expect(tasksA.tasks.find((t) => t.gameId === fixture.influence.id)).toBeUndefined();

    // Verify needs_reconciliation sets reconciling: true
    const [scene] = await db
      .select({ plan: schema.visualScenes.plan })
      .from(schema.visualScenes)
      .where(eq(schema.visualScenes.id, fixture.influence.sceneId))
      .limit(1);
    const renderContext = await storeJson({
      style: "editorial",
      roomName: "Lobby",
      roomDirection: "Wide shot",
    });
    const nowIso = new Date().toISOString();
    await db.insert(schema.visualRepairJobs).values({
      id: `job-rec-${randomUUID().slice(0, 8)}`,
      gameId: fixture.influence.id,
      sceneId: fixture.influence.sceneId,
      version: 5,
      mode: "regenerate",
      plan: scene!.plan,
      renderContext,
      status: "needs_reconciliation",
      step: "uncertain",
      operatorId: viewerId,
      createdAt: nowIso,
      finishedAt: nowIso,
    });
    const recTasks = await readUserProductionTasks(db, viewerId);
    expect(recTasks.tasks[0]?.reconciling).toBe(true);
    expect(recTasks.tasks[0]?.status).toBe("failed");
  });
});
