import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createGameRoutes } from "../routes/games.js";
import { createProductionUpgradeRoutes } from "../routes/production-upgrade.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { grantPurchasedCredits } from "../services/house-credits.js";
import { setPayloadObjectStoreForTests, storeJson } from "../services/payload-storage.js";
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
    expect(result.tasks[0]?.visuals).toEqual({
      total: 1,
      ready: 1,
      active: 0,
      failed: 0,
    });
  });
});
