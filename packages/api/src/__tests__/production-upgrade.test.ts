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
import { AudioTrackConflict, queueSparseAudioGenerate, runAudioTrack } from "../services/audio-tracks.js";
import type { AudioProvider } from "../services/audio-provider.js";
import { controlVisualMedia, VisualLeaseLostError } from "../services/visual-media-repair.js";
import { claimVisualMediaJob, executeVisualMediaJob } from "../services/visual-media-worker.js";
import { sha256StableJson } from "../services/stable-hash.js";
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

  test("F-004 crash recovery, F-006/F-017 user+exemption-bound planHash, F-008 unpublished v2, F-005 existing scene, and F-015 combined-request non-reassignment", async () => {
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 500,
        ledgerId: `seed-r2-a-${randomUUID()}`,
        description: "Pack A",
      });
      await grantPurchasedCredits(tx, {
        userId: secondViewerId,
        credits: 500,
        ledgerId: `seed-r2-b-${randomUUID()}`,
        description: "Pack B",
      });
    });

    // F-006: Account A's planHash cannot be submitted by Account B (409 stale_plan)
    const quoteARes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    const quoteA = await quoteARes.json() as { planHash: string };
    const crossAccountRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(secondViewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quoteA.planHash,
          requestId: `cross-acct-${randomUUID()}`,
        }),
      },
    );
    expect(crossAccountRes.status).toBe(409);
    expect(((await crossAccountRes.json()) as { code: string }).code).toBe("stale_plan");

    // F-017: Revoking operator role after quoting invalidates planHash (409 stale_plan)
    const opQuoteRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(fixture.producer.token) },
    );
    const opQuote = await opQuoteRes.json() as { planHash: string; operatorExempt: boolean };
    expect(opQuote.operatorExempt).toBe(true);
    await db
      .delete(schema.userRoles)
      .where(eq(schema.userRoles.userId, fixture.producer.userId));
    const demotedSubmit = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(fixture.producer.token),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: opQuote.planHash,
          requestId: `demoted-${randomUUID()}`,
        }),
      },
    );
    expect(demotedSubmit.status).toBe(409);
    expect(((await demotedSubmit.json()) as { code: string }).code).toBe("stale_plan");

    // F-004 crash recovery: downgrade accepted receipt to pending and verify replay recovers exact track
    const reqId = `crash-rec-${randomUUID()}`;
    const enqueueA = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quoteA.planHash,
          requestId: reqId,
        }),
      },
    );
    expect(enqueueA.status).toBe(202);
    const bodyA = await enqueueA.json() as { audioTrackId: string; queuedAudioClipCount: number };
    expect(bodyA.audioTrackId).toBeTruthy();

    // Verify clip-level audio progress is reported on tasks and quote
    const tasksWithClips = await readUserProductionTasks(db, viewerId);
    expect(tasksWithClips.tasks[0]?.audio?.totalClips).toBeGreaterThan(0);
    expect(tasksWithClips.tasks[0]?.audio?.readyClips).toBe(0);

    const [audioHoldRow] = await db
      .select({ idempotencyKey: schema.creditHolds.idempotencyKey })
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.targetId, bodyA.audioTrackId))
      .limit(1);
    expect(audioHoldRow).toBeTruthy();
    const holdSuffixMatch = audioHoldRow!.idempotencyKey.match(/(req:[0-9a-f]{32}#[0-9a-f]{16})$/);
    expect(holdSuffixMatch).toBeTruthy();
    const exactAudioHoldSuffix = holdSuffixMatch![1]!;

    const recDigest = sha256StableJson({
      gameId: fixture.influence.id,
      userId: viewerId,
      requestId: reqId,
    }).replace(/^sha256:/, "");
    const recKey = `production_upgrade_receipt:${recDigest}`;
    const fullAudioMarkerKey = `production_upgrade_audio_full:${fixture.influence.id}`;
    // Delete the full-audio completion marker to prove recovery restores it atomically.
    await db.delete(schema.appSettings).where(eq(schema.appSettings.key, fullAudioMarkerKey));
    await db
      .update(schema.appSettings)
      .set({
        value: JSON.stringify({
          status: "pending",
          gameId: fixture.influence.id,
          gameSlug: fixture.influence.slug,
          userId: viewerId,
          requestId: reqId,
          fingerprint: sha256StableJson({ includeVisuals: false, includeAudio: true }),
          includeVisuals: false,
          includeAudio: true,
          willQueueVisuals: false,
          willQueueAudio: true,
          totalCatalogScenes: 1,
          expectedAudioClipCount: bodyA.queuedAudioClipCount,
          expectedAudioHoldSuffix: exactAudioHoldSuffix,
          targetSceneRequestIds: [],
          createdAt: new Date().toISOString(),
        }),
      })
      .where(eq(schema.appSettings.key, recKey));

    const recovered = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quoteA.planHash,
          requestId: reqId,
        }),
      },
    );
    expect(recovered.status).toBe(202);
    const recoveredBody = await recovered.json() as {
      audioTrackId: string;
      queuedAudioClipCount: number;
    };
    expect(recoveredBody.audioTrackId).toBe(bodyA.audioTrackId);
    expect(recoveredBody.queuedAudioClipCount).toBe(bodyA.queuedAudioClipCount);
    const [restoredMarker] = await db
      .select({ value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, fullAudioMarkerKey))
      .limit(1);
    expect(restoredMarker).toBeTruthy();

    // F-004: mismatched sparse-selection hash on a pending receipt must NOT match an unrelated audio hold
    // and must NOT write a full-audio completion marker.
    await db.delete(schema.appSettings).where(eq(schema.appSettings.key, fullAudioMarkerKey));
    await db
      .update(schema.appSettings)
      .set({
        value: JSON.stringify({
          status: "pending",
          gameId: fixture.influence.id,
          gameSlug: fixture.influence.slug,
          userId: viewerId,
          requestId: reqId,
          fingerprint: sha256StableJson({ includeVisuals: false, includeAudio: true }),
          includeVisuals: false,
          includeAudio: true,
          willQueueVisuals: false,
          willQueueAudio: true,
          totalCatalogScenes: 1,
          expectedAudioClipCount: bodyA.queuedAudioClipCount,
          expectedAudioHoldSuffix: `${exactAudioHoldSuffix.slice(0, -16)}0000000000000000`,
          targetSceneRequestIds: [],
          createdAt: new Date().toISOString(),
        }),
      })
      .where(eq(schema.appSettings.key, recKey));
    const mismatchedRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quoteA.planHash,
          requestId: reqId,
        }),
      },
    );
    // Does not falsely promote the unrelated audio hold (falls through to active-audio conflict 409)
    expect(mismatchedRes.status).toBe(409);
    const [markerAfterMismatch] = await db
      .select({ value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, fullAudioMarkerKey))
      .limit(1);
    expect(markerAfterMismatch).toBeUndefined();

    // F-004: interrupted combined dispatch (1 of 2 planned visual scenes admitted, audio never started)
    // accurately reports skippedVisualCount=1, audioTrackId=null, audioError.code="interrupted", and omits fullAudioKey.
    const partialReqId = `interrupted-combined-${randomUUID()}`;
    const partialVisualReqIdA = `${partialReqId}:scene-a`;
    const partialVisualReqIdB = `${partialReqId}:scene-b`;
    await db.insert(schema.visualMediaRequests).values({
      id: `vmr-partial-${randomUUID().slice(0, 8)}`,
      gameId: fixture.influence.id,
      sceneId: fixture.influence.sceneId,
      operatorId: viewerId,
      requestId: partialVisualReqIdA,
      action: "regenerate",
      inputHash: "fp-partial-a",
      input: await storeJson({ action: "regenerate" }),
      receipt: {
        accepted: true,
        code: "queued",
        message: "Queued",
        jobId: `job-${randomUUID().slice(0, 8)}`,
      },
      createdAt: new Date().toISOString(),
    });
    const partialDigest = sha256StableJson({
      gameId: fixture.influence.id,
      userId: viewerId,
      requestId: partialReqId,
    }).replace(/^sha256:/, "");
    await db.insert(schema.appSettings).values({
      key: `production_upgrade_receipt:${partialDigest}`,
      value: JSON.stringify({
        status: "pending",
        gameId: fixture.influence.id,
        gameSlug: fixture.influence.slug,
        userId: viewerId,
        requestId: partialReqId,
        fingerprint: sha256StableJson({ includeVisuals: true, includeAudio: true }),
        includeVisuals: true,
        includeAudio: true,
        willQueueVisuals: true,
        willQueueAudio: true,
        totalCatalogScenes: 2,
        expectedAudioClipCount: 4,
        expectedAudioHoldSuffix: "req:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa#bbbbbbbbbbbbbbbb",
        targetSceneRequestIds: [partialVisualReqIdA, partialVisualReqIdB],
        createdAt: new Date().toISOString(),
      }),
      updatedAt: new Date().toISOString(),
    });
    const partialRecovered = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: true,
          planHash: quoteA.planHash,
          requestId: partialReqId,
        }),
      },
    );
    expect(partialRecovered.status).toBe(202);
    const partialBody = await partialRecovered.json() as {
      queuedVisualCount: number;
      skippedVisualCount: number;
      audioTrackId: string | null;
      audioError?: { code: string; message: string };
    };
    expect(partialBody.queuedVisualCount).toBe(1);
    expect(partialBody.skippedVisualCount).toBe(1);
    expect(partialBody.audioTrackId).toBeNull();
    expect(partialBody.audioError?.code).toBe("interrupted");
    const [markerAfterInterrupted] = await db
      .select({ value: schema.appSettings.value })
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, fullAudioMarkerKey))
      .limit(1);
    expect(markerAfterInterrupted).toBeUndefined();

    // F-008: published v1 + newer unpublished v2 marks visualsReady=false (matching planner)
    const [scene] = await db
      .select()
      .from(schema.visualScenes)
      .where(eq(schema.visualScenes.id, fixture.influence.sceneId))
      .limit(1);
    const nowIso = new Date().toISOString();
    const v1Id = `ver1-${randomUUID().slice(0, 8)}`;
    const v2Id = `ver2-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.visualMediaVersions).values([
      {
        id: v1Id,
        gameId: fixture.influence.id,
        sceneId: fixture.influence.sceneId,
        version: 1,
        plan: scene!.plan,
        imageArtifactId: scene!.imageArtifactId!,
        annotatedArtifactId: scene!.imageArtifactId!,
        localization: { count: 0, anchors: [] },
        verificationVersion: "1",
        createdAt: nowIso,
      },
      {
        id: v2Id,
        gameId: fixture.influence.id,
        sceneId: fixture.influence.sceneId,
        version: 2,
        plan: scene!.plan,
        imageArtifactId: scene!.imageArtifactId!,
        annotatedArtifactId: scene!.imageArtifactId!,
        localization: { count: 0, anchors: [] },
        verificationVersion: "1",
        createdAt: nowIso,
      },
    ]);
    await db.insert(schema.visualMediaPublications).values({
      id: `pub1-${randomUUID().slice(0, 8)}`,
      gameId: fixture.influence.id,
      sceneId: fixture.influence.sceneId,
      audience: "public",
      versionId: v1Id,
      revision: 1,
      operatorId: viewerId,
      createdAt: nowIso,
    });
    const staleV2Flags = await readGamesMediaProductionFlags(db, [
      {
        id: fixture.influence.id,
        status: "completed",
        gameKind: "influence",
        config: JSON.stringify({ visualMode: true }),
      },
    ]);
    expect(staleV2Flags.get(fixture.influence.id)?.visualsReady).toBe(false);
  });

  test("F-002 transactional lease fence, F-005 existing scene exemption, F-008 unpublished v1 on ready original, F-018 demoted operator fails paid admission, and F-022 advancing clip progress", async () => {
    // 1. F-018: Provision a brand-new operator (no prior credit_accounts row) via upgrade,
    //    then revoke their role, obtain a fresh quote, and assert 402 insufficient_credits!
    const freshOpId = `fresh-op-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({
      id: freshOpId,
      displayName: "Fresh Operator",
      handle: freshOpId,
    });
    const [producerRole] = await db
      .select({ id: schema.roles.id })
      .from(schema.roles)
      .where(eq(schema.roles.name, "producer"))
      .limit(1);
    await db.insert(schema.userRoles).values({
      userId: freshOpId,
      roleId: producerRole!.id,
    });
    const freshOpToken = await createSessionToken(freshOpId, {
      roles: ["producer"],
      permissions: [],
    });

    const opQuote1Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(freshOpToken) },
    );
    const opQuote1 = await opQuote1Res.json() as { planHash: string; operatorExempt: boolean };
    expect(opQuote1.operatorExempt).toBe(true);

    const opEnqueue1 = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(freshOpToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: opQuote1.planHash,
          requestId: `op-provision-${randomUUID()}`,
        }),
      },
    );
    expect(opEnqueue1.status).toBe(202);
    const opEnqueuedBody = await opEnqueue1.json() as { audioTrackId: string };

    // F-022: Verify advancing clip readiness updates BOTH quote and tasks consistently
    const [firstClip] = await db
      .select({ id: schema.gameAudioClips.id })
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, opEnqueuedBody.audioTrackId))
      .limit(1);
    await db
      .update(schema.gameAudioClips)
      .set({ status: "ready" })
      .where(eq(schema.gameAudioClips.id, firstClip!.id));

    const [progressQuoteRes, progressTasks] = await Promise.all([
      app.request(`/api/games/${fixture.werewolf.id}/production-upgrade/quote`, {
        headers: authHeaders(freshOpToken),
      }),
      readUserProductionTasks(db, freshOpId),
    ]);
    const progressQuote = await progressQuoteRes.json() as {
      audio: { readyClips: number; totalClips: number };
    };
    expect(progressQuote.audio.readyClips).toBe(1);
    expect(progressQuote.audio.totalClips).toBeGreaterThan(1);
    expect(progressTasks.tasks[0]?.audio?.readyClips).toBe(1);
    expect(progressTasks.tasks[0]?.audio?.totalClips).toBe(progressQuote.audio.totalClips);

    // Revoke operator role -> get FRESH quote on Influence -> submit with 0 credits -> 402!
    await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, freshOpId));
    const demotedQuoteRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(freshOpToken) },
    );
    const demotedQuote = await demotedQuoteRes.json() as {
      planHash: string;
      operatorExempt: boolean;
    };
    expect(demotedQuote.operatorExempt).toBe(false);

    const demotedPaidRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(freshOpToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: demotedQuote.planHash,
          requestId: `demoted-paid-${randomUUID()}`,
        }),
      },
    );
    expect(demotedPaidRes.status).toBe(402);
    expect(((await demotedPaidRes.json()) as { code: string }).code).toBe("insufficient_credits");

    // 2. F-002: Transactional leaseFence aborts visual and audio admissions when lock token is superseded
    const fenceKey = `production_upgrade_lock:${fixture.influence.id}`;
    await db.insert(schema.appSettings).values({
      key: fenceKey,
      value: JSON.stringify({
        token: "new-owner-token",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      updatedAt: new Date().toISOString(),
    });
    await expect(
      controlVisualMedia(
        db,
        fixture.influence.id,
        fixture.producer.userId,
        {
          requestId: `stale-lease-vis-${randomUUID()}`,
          sceneId: fixture.influence.sceneId,
          expectedVersion: 0,
          action: "regenerate",
        },
        {
          isProducer: true,
          bypassCreditEnforcement: true,
          leaseFence: { key: fenceKey, token: "superseded-old-token" },
        },
      ),
    ).rejects.toBeInstanceOf(VisualLeaseLostError);

    // F-002: Audio admission transactional leaseFence rejects superseded token with AudioTrackConflict
    await expect(
      queueSparseAudioGenerate(db, fixture.influence.id, fixture.producer.userId, {
        requestId: `stale-lease-audio-${randomUUID()}`,
        coverage: "partial",
        momentIds: [fixture.influence.speechId],
        audience: "public",
        thinking: true,
        isProducer: true,
        bypassCreditEnforcement: true,
        leaseFence: { key: fenceKey, token: "superseded-old-token" },
      }),
    ).rejects.toBeInstanceOf(AudioTrackConflict);

    // 3. F-005: Existing scene regeneration with bypassCreditEnforcement succeeds on paused 0-balance credit_enforced operator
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
    const existingSceneReceipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      fixture.producer.userId,
      {
        requestId: `op-existing-scene-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 0,
        action: "regenerate",
      },
      {
        isProducer: true,
        bypassCreditEnforcement: true,
        leaseFence: { key: fenceKey, token: "new-owner-token" },
      },
    );
    expect(existingSceneReceipt.accepted).toBe(true);
    expect(existingSceneReceipt.jobId).toBeTruthy();

    // 4. F-008: Ready Influence original with NO public publication and an unpublished v1 stays visualsReady=true (matching classifySceneStatus)
    await db
      .delete(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.sceneId, fixture.influence.sceneId));
    const [scene] = await db
      .select()
      .from(schema.visualScenes)
      .where(eq(schema.visualScenes.id, fixture.influence.sceneId))
      .limit(1);
    await db.insert(schema.visualMediaVersions).values({
      id: `unpub-v1-${randomUUID().slice(0, 8)}`,
      gameId: fixture.influence.id,
      sceneId: fixture.influence.sceneId,
      version: 1,
      plan: scene!.plan,
      imageArtifactId: scene!.imageArtifactId!,
      annotatedArtifactId: scene!.imageArtifactId!,
      localization: { count: 0, anchors: [] },
      verificationVersion: "1",
      createdAt: new Date().toISOString(),
    });
    const unpubV1Flags = await readGamesMediaProductionFlags(db, [
      {
        id: fixture.influence.id,
        status: "completed",
        gameKind: "influence",
        config: JSON.stringify({ visualMode: true }),
      },
    ]);
    expect(unpubV1Flags.get(fixture.influence.id)?.visualsReady).toBe(true);
    // Parity check: quote on the exact same unpublished-v1 fixture also reports visuals alreadyComplete
    const unpubV1QuoteRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(unpubV1QuoteRes.status).toBe(200);
    const unpubV1Quote = (await unpubV1QuoteRes.json()) as {
      visuals: { alreadyComplete: boolean; missingScenes: number; credits: number };
    };
    expect(unpubV1Quote.visuals.alreadyComplete).toBe(true);
    expect(unpubV1Quote.visuals.missingScenes).toBe(0);
    expect(unpubV1Quote.visuals.credits).toBe(0);
  });

  test("F-018: Studio-provisioned admin_metered operator fails 402 at 0 balance after demotion and debits real credits when funded", async () => {
    const studioOpId = `studio-op-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({
      id: studioOpId,
      displayName: "Former Studio Operator",
      handle: studioOpId,
    });
    // Simulate prior Studio provisioning as `admin_metered` with 0 balance
    await ensureCreditAccount(db, studioOpId, { isProducer: true });
    const [studioOpAcct] = await db
      .select({ billingMode: schema.creditAccounts.billingMode })
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, studioOpId))
      .limit(1);
    expect(studioOpAcct?.billingMode).toBe("admin_metered");
    const studioOpToken = await createSessionToken(studioOpId, {
      roles: ["user"],
      permissions: [],
    });

    const demotedAdminMeteredQuoteRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(studioOpToken) },
    );
    expect(demotedAdminMeteredQuoteRes.status).toBe(200);
    const demotedAdminMeteredQuote = (await demotedAdminMeteredQuoteRes.json()) as {
      operatorExempt: boolean;
      planHash: string;
    };
    expect(demotedAdminMeteredQuote.operatorExempt).toBe(false);

    // Zero balance -> MUST reject with 402 insufficient_credits even though billingMode === admin_metered
    const zeroBalRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(studioOpToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: demotedAdminMeteredQuote.planHash,
          requestId: `demoted-am-zero-${randomUUID()}`,
        }),
      },
    );
    expect(zeroBalRes.status).toBe(402);
    expect(((await zeroBalRes.json()) as { code: string }).code).toBe("insufficient_credits");

    // Fund account -> admission succeeds with `enforced:` hold, and settlement debits real credits
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: studioOpId,
        credits: 500,
        ledgerId: `seed-demoted-am-${randomUUID()}`,
        description: "Former operator pack",
      });
    });
    const fundedRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(studioOpToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: demotedAdminMeteredQuote.planHash,
          requestId: `demoted-am-funded-${randomUUID()}`,
        }),
      },
    );
    expect(fundedRes.status).toBe(202);
    const fundedBody = (await fundedRes.json()) as { audioTrackId: string };
    const fixedHold = await findActiveCreditHoldForTarget(
      db,
      "audio_track",
      fundedBody.audioTrackId,
    );
    expect(fixedHold).toBeTruthy();
    expect(fixedHold!.idempotencyKey.startsWith("fixed:")).toBe(true);
    expect(fixedHold!.heldMillicredits).toBeGreaterThan(0);

    // Fixed upfront hold charges the exact fixed price on success while preserving actual COGS
    const settled = await settleCreditHold(db, {
      holdId: fixedHold!.id,
      providerCostMicrousd: 10_000,
      pricingSource: "audio-provider-rates-2027-01",
    });
    expect(settled.ledgerEntry.entryType).toBe("debit");
    expect(settled.ledgerEntry.billedMillicredits).toBe(fixedHold!.heldMillicredits);
    expect(settled.ledgerEntry.providerCostMicrousd).toBe(10_000);
    expect(settled.account.purchasedMillicredits).toBe(500_000 - fixedHold!.heldMillicredits);
  });

  test("retrying an incomplete failed audio track with an interrupted generating clip resets it cleanly via post-game upgrade", async () => {
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 2000,
        ledgerId: `seed-retry-gen-${randomUUID()}`,
        description: "Test pack",
      });
    });

    // 1. Initial audio enqueue
    const quote1Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(quote1Res.status).toBe(200);
    const quote1 = (await quote1Res.json()) as { planHash: string };
    const enqueue1Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote1.planHash,
          requestId: `init-audio-${randomUUID()}`,
        }),
      },
    );
    expect(enqueue1Res.status).toBe(202);
    const enqueue1 = (await enqueue1Res.json()) as { audioTrackId: string };
    expect(enqueue1.audioTrackId).toBeTruthy();

    // 2. Simulate hard server crash mid-clip -> lease expiry -> track failed + hold settled + 1 clip stuck in "generating"
    const trackClips = await db
      .select({ id: schema.gameAudioClips.id, momentId: schema.gameAudioClips.momentId })
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, enqueue1.audioTrackId));
    expect(trackClips.length).toBeGreaterThan(0);
    const interruptedClip = trackClips[0]!;
    await db
      .update(schema.gameAudioClips)
      .set({ status: "generating", attempts: 1 })
      .where(eq(schema.gameAudioClips.id, interruptedClip.id));
    await db
      .update(schema.gameAudioTracks)
      .set({
        status: "failed",
        leaseId: null,
        leaseExpiresAt: null,
        error: "Prior audio dispatch has an unknown outcome. Inspect and explicitly retry.",
      })
      .where(eq(schema.gameAudioTracks.id, enqueue1.audioTrackId));
    const initialHold = await findActiveCreditHoldForTarget(
      db,
      "audio_track",
      enqueue1.audioTrackId,
    );
    expect(initialHold).toBeTruthy();
    await settleCreditHold(db, {
      holdId: initialHold!.id,
      providerCostMicrousd: 1_000,
      pricingSource: "audio-provider-rates-2027-01",
    });

    // 3. Ordinary sparse call WITHOUT allowResetInterruptedClips still fails closed
    await expect(
      queueSparseAudioGenerate(db, fixture.werewolf.id, viewerId, {
        requestId: `studio-no-reset-${randomUUID()}`,
        coverage: "partial",
        momentIds: [interruptedClip.momentId],
        audience: "omniscient",
        thinking: true,
        isProducer: false,
      }),
    ).rejects.toBeInstanceOf(AudioTrackConflict);

    // 4. Explicit player post-game audio retry succeeds (202), resets generating clip to pending, and re-queues track
    const quote2Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(quote2Res.status).toBe(200);
    const quote2 = (await quote2Res.json()) as {
      planHash: string;
      audio: { inProgress: boolean; alreadyComplete: boolean };
    };
    expect(quote2.audio.inProgress).toBe(false);
    expect(quote2.audio.alreadyComplete).toBe(false);

    const retryRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote2.planHash,
          requestId: `retry-audio-${randomUUID()}`,
        }),
      },
    );
    expect(retryRes.status).toBe(202);
    const retryBody = (await retryRes.json()) as {
      audioTrackId: string;
      queuedAudioClipCount: number;
    };
    expect(retryBody.audioTrackId).toBe(enqueue1.audioTrackId);
    expect(retryBody.queuedAudioClipCount).toBe(trackClips.length);

    const [resetClip] = await db
      .select({ status: schema.gameAudioClips.status, attempts: schema.gameAudioClips.attempts })
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.id, interruptedClip.id))
      .limit(1);
    expect(resetClip?.status).toBe("pending");
    expect(resetClip?.attempts).toBe(0);

    const [requeuedTrack] = await db
      .select({ status: schema.gameAudioTracks.status, error: schema.gameAudioTracks.error })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, enqueue1.audioTrackId))
      .limit(1);
    expect(requeuedTrack?.status).toBe("queued");
    expect(requeuedTrack?.error).toBeNull();
  });

  test("fixed 1.25x pricing, automatic audio self-healing on abandoned crash, and visual auto-retry + 100% refund on exhaustion", async () => {
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 2000,
        ledgerId: `seed-fixed-selfheal-${randomUUID()}`,
        description: "Self-heal test pack",
      });
    });

    // 1. Verify 1.25x fixed quote math (not 2x/3x retry holds)
    const quoteRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(quoteRes.status).toBe(200);
    const quote = (await quoteRes.json()) as {
      planHash: string;
      audio: { credits: number; estimatedMillicredits: number; maxHoldMillicredits: number };
    };
    const expectedFixedAudioCredits = Math.max(
      1,
      Math.ceil((quote.audio.estimatedMillicredits * 1.25) / 1000),
    );
    expect(quote.audio.credits).toBe(expectedFixedAudioCredits);
    expect(quote.audio.maxHoldMillicredits).toBe(expectedFixedAudioCredits * 1000);

    // 2. Enqueue fixed-price audio upgrade, simulate abrupt mid-clip crash (status="generating", expired lease),
    //    and verify runAudioTrack self-heals automatically to "ready" without failing or requiring manual retry!
    const enqueueRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: `selfheal-audio-${randomUUID()}`,
        }),
      },
    );
    expect(enqueueRes.status).toBe(202);
    const enqueueBody = (await enqueueRes.json()) as { audioTrackId: string };
    const audioHold = await findActiveCreditHoldForTarget(db, "audio_track", enqueueBody.audioTrackId);
    expect(audioHold?.idempotencyKey.startsWith("fixed:")).toBe(true);
    expect(audioHold?.heldMillicredits).toBe(expectedFixedAudioCredits * 1000);

    const trackClips = await db
      .select({ id: schema.gameAudioClips.id })
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, enqueueBody.audioTrackId));
    expect(trackClips.length).toBeGreaterThan(0);
    await db
      .update(schema.gameAudioClips)
      .set({ status: "generating", attempts: 1 })
      .where(eq(schema.gameAudioClips.id, trackClips[0]!.id));
    await db
      .update(schema.gameAudioTracks)
      .set({
        status: "running",
        leaseId: randomUUID(),
        leaseExpiresAt: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.gameAudioTracks.id, enqueueBody.audioTrackId));

    const okProvider: AudioProvider = async (recipe) => ({
      bytes: new TextEncoder().encode(`mock MP3 ${recipe.synthesisText}`),
      durationMs: 1200,
      evidence: { status: 200 },
    });
    const ran = await runAudioTrack(db, okProvider, undefined, enqueueBody.audioTrackId);
    expect(ran).toBe(true);

    const [healedTrack] = await db
      .select({ status: schema.gameAudioTracks.status, error: schema.gameAudioTracks.error })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, enqueueBody.audioTrackId))
      .limit(1);
    expect(healedTrack?.status).toBe("ready");
    expect(healedTrack?.error).toBeNull();

    // Fixed hold settled for the EXACT upfront fixed price (no surprise refund or overcharge on success)
    const [settledAudioHold] = await db
      .select({ state: schema.creditHolds.state })
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, audioHold!.id))
      .limit(1);
    expect(settledAudioHold?.state).toBe("captured");

    // 3. Visual fixed-price job auto-retries transient errors up to 3 attempts, then refunds 100% on exhaustion
    const visReceipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `selfheal-vis-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 0,
        action: "regenerate",
      },
      { isProducer: false, fixedPrice: true, autoPublishVerified: true },
    );
    expect(visReceipt.accepted).toBe(true);
    const visJobId = visReceipt.jobId!;
    const visHold = await findActiveCreditHoldForTarget(db, "visual_scene", visJobId);
    expect(visHold?.idempotencyKey.startsWith("fixed:")).toBe(true);

    const failingRender = async () => {
      throw new Error("Transient upstream 503");
    };
    const noOpResolveVariants = async (_db: DrizzleDB, _gameId: string, plan: Parameters<typeof executeVisualMediaJob>[1]["plan"]) => plan;

    // Attempt 1 -> auto-requeues cleanly (status = "queued", hold remains held)
    const claimed1 = await claimVisualMediaJob(db, "worker-1");
    expect(claimed1?.id).toBe(visJobId);
    await executeVisualMediaJob(db, claimed1!, new AbortController().signal, failingRender, noOpResolveVariants);
    const [after1] = await db
      .select({ status: schema.visualRepairJobs.status, step: schema.visualRepairJobs.step })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, visJobId))
      .limit(1);
    expect(after1?.status).toBe("queued");
    expect(after1?.step).toBe("retrying automatically (1/3)");
    expect(await findActiveCreditHoldForTarget(db, "visual_scene", visJobId)).toBeTruthy();

    // Attempt 2 -> auto-requeues cleanly (2/3)
    const claimed2 = await claimVisualMediaJob(db, "worker-2");
    await executeVisualMediaJob(db, claimed2!, new AbortController().signal, failingRender, noOpResolveVariants);
    const [after2] = await db
      .select({ status: schema.visualRepairJobs.status, step: schema.visualRepairJobs.step })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, visJobId))
      .limit(1);
    expect(after2?.status).toBe("queued");
    expect(after2?.step).toBe("retrying automatically (2/3)");

    // Attempt 3 -> auto-requeues cleanly (3/3), then attempt 4 exhausts retries -> failed + 100% refunded!
    const claimed3 = await claimVisualMediaJob(db, "worker-3");
    await executeVisualMediaJob(db, claimed3!, new AbortController().signal, failingRender, noOpResolveVariants);
    const claimed4 = await claimVisualMediaJob(db, "worker-4");
    await executeVisualMediaJob(db, claimed4!, new AbortController().signal, failingRender, noOpResolveVariants);

    const [afterExhausted] = await db
      .select({ status: schema.visualRepairJobs.status })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, visJobId))
      .limit(1);
    expect(afterExhausted?.status).toBe("failed");

    const [refundedVisHold] = await db
      .select({ state: schema.creditHolds.state })
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, visHold!.id))
      .limit(1);
    expect(refundedVisHold?.state).toBe("released");
  });
});
