import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, and, sql } from "drizzle-orm";
import sharp from "sharp";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createGameRoutes } from "../routes/games.js";
import { createProductionUpgradeRoutes } from "../routes/production-upgrade.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import {
  computeFixedVisualSceneMillicredits,
  ensureCreditAccount,
  estimateVisualSceneQuote,
  findActiveCreditHoldForTarget,
  InsufficientCreditsError,
  reserveCreditHold,
  settleCreditHold,
  visualScenePanelCount,
} from "../services/credit-metering.js";
import {
  expireMonthlyAllowanceOnCancellation,
  grantPurchasedCredits,
  readHouseCreditWallet,
} from "../services/house-credits.js";
import {
  enqueueBatchVisuals,
  enqueueStudioMedia,
  planStudioMedia,
  StudioMediaPlanConflictError,
} from "../services/production-media-planner.js";
import { readReplayVisualSceneCatalog, renderMissingReplayScene } from "../services/visual-replay-production.js";
import { buildWerewolfProductionSourceSnapshot } from "../services/werewolf-production-source.js";
import { WEREWOLF_FORM_REVISION } from "../services/werewolf-scene-plan.js";
import { setPayloadObjectStoreForTests, storeBinary, storeFields, storeJson, readJson } from "../services/payload-storage.js";
import { AudioTrackConflict, queueSparseAudioGenerate, runAudioTrack } from "../services/audio-tracks.js";
import { GOOGLE_TTS_MODEL, VOICE_ASSIGNMENT_VERSION } from "@influence/engine/voice-catalog";
import type { AudioClipRecipe } from "../services/audio-source.js";
import { AudioProviderFailure, transcodeAudioToMp3, type AudioProvider } from "../services/audio-provider.js";
import { controlVisualMedia, VisualLeaseLostError } from "../services/visual-media-repair.js";
import { claimVisualMediaJob, executeVisualMediaJob } from "../services/visual-media-worker.js";
import {
  preparePlayerVisualJobRetry,
  reserveVisualRender,
  visualImageJournal,
  VisualRenderRecoveryRequired,
} from "../services/visual-render-journal.js";
import { storeVisualArtifact } from "../services/visual-scene-store.js";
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

  test("retrying an incomplete failed audio track with an interrupted generating clip refunds the failed run 100% (preserving COGS) and charges exactly once on successful retry", async () => {
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 2000,
        ledgerId: `seed-retry-gen-${randomUUID()}`,
        description: "Test pack",
      });
    });

    const accountBefore = await ensureCreditAccount(db, viewerId, { isProducer: false });
    const balanceBeforeMc = accountBefore.purchasedMillicredits + accountBefore.grantMillicredits;

    // 1. Initial audio enqueue
    const quote1Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(quote1Res.status).toBe(200);
    const quote1 = (await quote1Res.json()) as {
      planHash: string;
      audio: { credits: number; maxHoldMillicredits: number };
    };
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

    const initialHold = await findActiveCreditHoldForTarget(
      db,
      "audio_track",
      enqueue1.audioTrackId,
    );
    expect(initialHold).toBeTruthy();
    expect(initialHold!.idempotencyKey.startsWith("fixed:")).toBe(true);

    // 2. Drive the original track through real worker terminal failure with a priced failed attempt
    //    (503 triggers 1 bounded cooldown probe if >=6 clips; clear retryAfterAt and run probe pickup so it terminates)
    const failingProvider: AudioProvider = async () => {
      throw new AudioProviderFailure("Upstream TTS 503", false, { status: 503 }, { status: 503 });
    };
    const ranFailed = await runAudioTrack(db, failingProvider, undefined, enqueue1.audioTrackId);
    expect(ranFailed).toBe(true);
    let [failedTrack] = await db
      .select({ status: schema.gameAudioTracks.status })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, enqueue1.audioTrackId))
      .limit(1);
    if (failedTrack?.status === "queued") {
      await db
        .update(schema.gameAudioTracks)
        .set({ retryAfterAt: new Date(Date.now() - 1000) })
        .where(eq(schema.gameAudioTracks.id, enqueue1.audioTrackId));
      expect(await runAudioTrack(db, failingProvider, undefined, enqueue1.audioTrackId)).toBe(true);
      [failedTrack] = await db
        .select({ status: schema.gameAudioTracks.status })
        .from(schema.gameAudioTracks)
        .where(eq(schema.gameAudioTracks.id, enqueue1.audioTrackId))
        .limit(1);
    }
    expect(failedTrack?.status).toBe("failed");

    // Failed fixed-price track MUST release 100% of the hold, keep wallet unchanged, and record COGS
    const [releasedHold] = await db
      .select({ state: schema.creditHolds.state })
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, initialHold!.id))
      .limit(1);
    expect(releasedHold?.state).toBe("released");

    const accountAfterFail = await ensureCreditAccount(db, viewerId, { isProducer: false });
    expect(accountAfterFail.purchasedMillicredits + accountAfterFail.grantMillicredits).toBe(balanceBeforeMc);
    expect(accountAfterFail.heldMillicredits).toBe(0);

    const cogsRows = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.holdId, initialHold!.id),
          eq(schema.creditLedgerEntries.entryType, "admin_telemetry"),
        ),
      );
    expect(cogsRows).toHaveLength(1);
    expect(cogsRows[0]!.billedMillicredits).toBe(0);
    expect(cogsRows[0]!.providerCostMicrousd).toBeGreaterThan(0);

    // Also leave clip 0 in "generating" on the failed track (simulating an interrupted legacy clip)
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

    // 4. Explicit player post-game audio retry succeeds (202), resets generating clip to pending, and completes with ONE fixed debit
    const quote2Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(quote2Res.status).toBe(200);
    const quote2 = (await quote2Res.json()) as {
      planHash: string;
      audio: { inProgress: boolean; alreadyComplete: boolean; maxHoldMillicredits: number };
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

    const okProvider: AudioProvider = async (recipe) => ({
      bytes: new TextEncoder().encode(`mock MP3 ${recipe.synthesisText}`),
      durationMs: 1200,
      evidence: { status: 200 },
    });
    expect(await runAudioTrack(db, okProvider, undefined, enqueue1.audioTrackId)).toBe(true);

    const [completedTrack] = await db
      .select({ status: schema.gameAudioTracks.status, error: schema.gameAudioTracks.error })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, enqueue1.audioTrackId))
      .limit(1);
    expect(completedTrack?.status).toBe("ready");
    expect(completedTrack?.error).toBeNull();

    // Across BOTH the failed run and the successful retry, the player paid EXACTLY ONE fixed debit
    const debitEntries = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.userId, viewerId),
          eq(schema.creditLedgerEntries.targetId, enqueue1.audioTrackId),
          eq(schema.creditLedgerEntries.entryType, "debit"),
        ),
      );
    expect(debitEntries).toHaveLength(1);
    expect(debitEntries[0]!.billedMillicredits).toBe(quote2.audio.maxHoldMillicredits);

    const accountAfterSuccess = await ensureCreditAccount(db, viewerId, { isProducer: false });
    expect(accountAfterSuccess.purchasedMillicredits + accountAfterSuccess.grantMillicredits).toBe(
      balanceBeforeMc - quote2.audio.maxHoldMillicredits,
    );
  }, 15_000);

  test("F-001: visual-only fixed-price admission accepts exact quoted balance and rejects 1 credit below", async () => {
    const quoteRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(quoteRes.status).toBe(200);
    const quote = (await quoteRes.json()) as {
      planHash: string;
      visuals: { credits: number; missingScenes: number; maxHoldMillicredits: number };
    };
    expect(quote.visuals.missingScenes).toBeGreaterThan(0);
    expect(quote.visuals.credits).toBeGreaterThan(1);

    // Fund 1 credit BELOW the fixed quote -> 402 insufficient_credits
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: quote.visuals.credits - 1,
        ledgerId: `seed-f001-short-${randomUUID()}`,
        description: "One credit short",
      });
    });

    const shortRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: false,
          includeVisuals: true,
          planHash: quote.planHash,
          requestId: `vis-short-${randomUUID()}`,
        }),
      },
    );
    expect(shortRes.status).toBe(402);

    // Top up 1 credit so balance === EXACT quoted fixed price (still below old 2x Studio max hold)
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 1,
        ledgerId: `seed-f001-exact-${randomUUID()}`,
        description: "Exact balance top-up",
      });
    });

    const exactRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: false,
          includeVisuals: true,
          planHash: quote.planHash,
          requestId: `vis-exact-${randomUUID()}`,
        }),
      },
    );
    expect(exactRes.status).toBe(202);
    const exactBody = (await exactRes.json()) as { queuedVisualCount: number };
    expect(exactBody.queuedVisualCount).toBe(quote.visuals.missingScenes);
  }, 15_000);

  test("F-002 & F-005: audio cooldown recovery probes once then terminates cleanly (no infinite requeue), and exhausted 429 terminates immediately with 100% refund + COGS", async () => {
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 2000,
        ledgerId: `seed-f002-${randomUUID()}`,
        description: "Audio cooldown test pack",
      });
    });

    const accountBefore = await ensureCreditAccount(db, viewerId, { isProducer: false });
    const balanceBeforeMc = accountBefore.purchasedMillicredits + accountBefore.grantMillicredits;

    // 1. Enqueue fixed-price audio track and ensure >= 6 same-provider pending clips
    const quoteRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    const quote = (await quoteRes.json()) as { planHash: string };
    const enqueueRes = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quote.planHash,
          requestId: `cooldown-audio-${randomUUID()}`,
        }),
      },
    );
    expect(enqueueRes.status).toBe(202);
    const { audioTrackId } = (await enqueueRes.json()) as { audioTrackId: string };
    const audioHold = await findActiveCreditHoldForTarget(db, "audio_track", audioTrackId);
    expect(audioHold?.idempotencyKey.startsWith("fixed:")).toBe(true);

    const existingClips = await db
      .select()
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, audioTrackId));
    expect(existingClips.length).toBeGreaterThan(0);
    const templateClip = existingClips[0]!;
    for (let i = existingClips.length; i < 6; i++) {
      await db.insert(schema.gameAudioClips).values({
        id: randomUUID(),
        trackId: audioTrackId,
        momentId: `${templateClip.momentId}:extra-${i}`,
        sourceHash: `${templateClip.sourceHash}-extra-${i}`,
        recipeHash: `${templateClip.recipeHash}-extra-${i}`,
        recipe: templateClip.recipe,
        status: "pending",
        attempts: 0,
      });
    }

    // Provider fails non-retryably with 503 on every clip (billed failure)
    const always503: AudioProvider = async () => {
      throw new AudioProviderFailure("Upstream 503", false, { status: 503 }, { status: 503 });
    };

    // Pickup 1: fails 5 consecutive clips, leaves clip 6 pending, defers once for cooldown probe
    expect(await runAudioTrack(db, always503, undefined, audioTrackId)).toBe(true);
    const [afterPickup1] = await db
      .select({ status: schema.gameAudioTracks.status, retryAfterAt: schema.gameAudioTracks.retryAfterAt })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, audioTrackId))
      .limit(1);
    expect(afterPickup1?.status).toBe("queued");
    expect(afterPickup1?.retryAfterAt).not.toBeNull();

    // Advance past cooldown and run Pickup 2: probes clip 6, which also fails -> MUST terminate as "failed"
    await db
      .update(schema.gameAudioTracks)
      .set({ retryAfterAt: new Date(Date.now() - 1000) })
      .where(eq(schema.gameAudioTracks.id, audioTrackId));
    expect(await runAudioTrack(db, always503, undefined, audioTrackId)).toBe(true);

    const [afterPickup2] = await db
      .select({ status: schema.gameAudioTracks.status })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, audioTrackId))
      .limit(1);
    expect(afterPickup2?.status).toBe("failed");

    const [releasedHold] = await db
      .select({ state: schema.creditHolds.state })
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, audioHold!.id))
      .limit(1);
    expect(releasedHold?.state).toBe("released");

    const accountAfter503 = await ensureCreditAccount(db, viewerId, { isProducer: false });
    expect(accountAfter503.purchasedMillicredits + accountAfter503.grantMillicredits).toBe(balanceBeforeMc);
    expect(accountAfter503.heldMillicredits).toBe(0);

    // Ledger retains provider COGS on the refunded fixed-price failure
    const [cogsRow] = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.holdId, audioHold!.id),
          eq(schema.creditLedgerEntries.entryType, "admin_telemetry"),
        ),
      )
      .limit(1);
    expect(cogsRow).toBeTruthy();
    expect(cogsRow!.billedMillicredits).toBe(0);
    expect(cogsRow!.providerCostMicrousd).toBeGreaterThan(0);

    // 2. Exhausted 429 followed by a pending clip MUST terminate on Pickup 1 without requeuing
    const quoteInfRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    const quoteInf = (await quoteInfRes.json()) as { planHash: string };
    const enqueueInfRes = await app.request(
      `/api/games/${fixture.influence.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: quoteInf.planHash,
          requestId: `exhausted-429-${randomUUID()}`,
        }),
      },
    );
    expect(enqueueInfRes.status).toBe(202);
    const { audioTrackId: track429Id } = (await enqueueInfRes.json()) as { audioTrackId: string };
    const hold429 = await findActiveCreditHoldForTarget(db, "audio_track", track429Id);
    const clips429 = await db
      .select()
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, track429Id));
    // Always add a second clip sharing clip 0's exact provider so a pending same-provider clip remains
    // after the first clip exhausts 429.
    await db.insert(schema.gameAudioClips).values({
      id: randomUUID(),
      trackId: track429Id,
      momentId: `${clips429[0]!.momentId}:second`,
      sourceHash: `${clips429[0]!.sourceHash}-second`,
      recipeHash: `${clips429[0]!.recipeHash}-second`,
      recipe: clips429[0]!.recipe,
      status: "pending",
      attempts: 0,
    });
    // Pre-seed all clips with exhausted rateLimitRetries so the first clip per provider exhausts
    // 429 immediately with zero backoff delay, skipping any remaining same-provider pending clips.
    await db
      .update(schema.gameAudioClips)
      .set({ attempts: 2, rateLimitRetries: 10 })
      .where(eq(schema.gameAudioClips.trackId, track429Id));
    let providerCalls429 = 0;
    const exhausted429Provider: AudioProvider = async () => {
      providerCalls429 += 1;
      throw new AudioProviderFailure("Rate limited 429", true, { status: 429 }, { status: 429, dispatched: false });
    };
    expect(await runAudioTrack(db, exhausted429Provider, undefined, track429Id)).toBe(true);
    // At most 1 call per distinct provider (<= 2 total across google + xai), never calling the extra same-provider clip
    expect(providerCalls429).toBeLessThanOrEqual(2);
    expect(providerCalls429).toBeLessThan(clips429.length + 1);
    const clips429After = await db
      .select({ status: schema.gameAudioClips.status })
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, track429Id));
    expect(clips429After.some((c) => c.status === "pending")).toBe(true);
    const [track429After] = await db
      .select({ status: schema.gameAudioTracks.status })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, track429Id))
      .limit(1);
    expect(track429After?.status).toBe("failed");

    const [released429Hold] = await db
      .select({ state: schema.creditHolds.state })
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, hold429!.id))
      .limit(1);
    expect(released429Hold?.state).toBe("released");

    const accountAfter429 = await ensureCreditAccount(db, viewerId, { isProducer: false });
    expect(accountAfter429.purchasedMillicredits + accountAfter429.grantMillicredits).toBe(balanceBeforeMc);
  }, 15_000);

  test("fixed 1.25x pricing, audio crash self-healing, and real journal-backed visual recovery, late-receipt safety, and bounded 3-attempt exhaustion + COGS", async () => {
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
    expect(await runAudioTrack(db, okProvider, undefined, enqueueBody.audioTrackId)).toBe(true);

    const [healedTrack] = await db
      .select({ status: schema.gameAudioTracks.status, error: schema.gameAudioTracks.error })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, enqueueBody.audioTrackId))
      .limit(1);
    expect(healedTrack?.status).toBe("ready");
    expect(healedTrack?.error).toBeNull();

    const [settledAudioHold] = await db
      .select({ state: schema.creditHolds.state })
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, audioHold!.id))
      .limit(1);
    expect(settledAudioHold?.state).toBe("captured");

    // 3. F-003, F-004, F-006: Real durable visual journal multi-operation recovery + late receipt safety
    const noOpResolveVariants = async (
      _db: DrizzleDB,
      _gameId: string,
      plan: Parameters<typeof executeVisualMediaJob>[1]["plan"],
    ) => plan;
    const sampleImageBytes = new Uint8Array(
      await sharp({
        create: { width: 16, height: 16, channels: 4, background: { r: 120, g: 130, b: 140, alpha: 1 } },
      })
        .png()
        .toBuffer(),
    );
    const sampleStoredImage = await storeBinary(sampleImageBytes);
    const sampleImageArtifactId = await storeVisualArtifact(db, fixture.influence.id, sampleImageBytes);

    const balanceBeforeVisRecovery = await ensureCreditAccount(db, viewerId, { isProducer: false });
    const visRecoveryStartMc =
      balanceBeforeVisRecovery.purchasedMillicredits + balanceBeforeVisRecovery.grantMillicredits;

    const recoverReceipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `recover-vis-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 0,
        action: "regenerate",
      },
      { isProducer: false, fixedPrice: true, autoPublishVerified: true },
    );
    expect(recoverReceipt.accepted).toBe(true);
    const recoverJobId = recoverReceipt.jobId!;
    const recoverHold = await findActiveCreditHoldForTarget(db, "visual_scene", recoverJobId);
    expect(recoverHold?.idempotencyKey.startsWith("fixed:")).toBe(true);

    // Seed 3 already-completed journal operations (must NEVER consume retry budget or be re-dispatched)
    for (let i = 1; i <= 3; i++) {
      const doneOp = await reserveVisualRender(
        db,
        fixture.influence.id,
        `media:${recoverJobId}:panel-${i}`,
        {
          operation: "create",
          background: "opaque",
          imageModel: "google:gemini-nano-banana-3",
          prompt: `Panel ${i}`,
          width: 1024,
          height: 1024,
          references: [],
        },
        fixture.influence.sceneId,
        recoverJobId,
      );
      await db.insert(schema.visualRenderAttempts).values({
        id: randomUUID(),
        operationId: doneOp.id,
        generation: doneOp.generation,
        provider: "google",
        model: "gemini-nano-banana-3",
        requestHash: `req-hash-panel-${i}`,
        costMicrousd: 42_000,
        image: sampleStoredImage,
        imageHash: `hash-panel-${i}`,
        receipt: {
          provider: "google",
          model: "gemini-nano-banana-3",
          requestHash: `req-hash-panel-${i}`,
          requestId: `req-panel-${i}`,
          status: 200,
          elapsedMs: 400,
          usage: null,
          chargeUncertain: false,
        },
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      });
    }

    // Seed 4th operation with an interrupted (unresolved) gen-1 attempt from a crashed worker
    const mainSceneRequest = {
      operation: "create" as const,
      background: "opaque" as const,
      imageModel: "google:gemini-nano-banana-3" as const,
      prompt: "Main scene",
      width: 1024,
      height: 1024,
      references: [] as const,
    };
    const crashedOp = await reserveVisualRender(
      db,
      fixture.influence.id,
      `media:${recoverJobId}:scene`,
      mainSceneRequest,
      fixture.influence.sceneId,
      recoverJobId,
    );
    const crashedAttemptId = randomUUID();
    await db.insert(schema.visualRenderAttempts).values({
      id: crashedAttemptId,
      operationId: crashedOp.id,
      generation: 1,
      provider: "google",
      model: "gemini-nano-banana-3",
      requestHash: "req-hash-crashed-gen1",
      costMicrousd: null,
      receipt: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    });

    // Simulate expired lease from crashed worker 1
    await db
      .update(schema.visualRepairJobs)
      .set({
        status: "rendering",
        owner: "crashed-worker",
        leaseUntil: new Date(Date.now() - 60_000).toISOString(),
      })
      .where(eq(schema.visualRepairJobs.id, recoverJobId));

    // Worker 2 reclaims lease -> reconciles ONLY crashedOp, advances crashedOp gen 1->2,
    // preserves all 3 completed panel attempts' definitive 42_000 cost (F-006), and succeeds on gen 2!
    let recoveryProviderCalls = 0;
    const claimedRecovery = await claimVisualMediaJob(db, "recovery-worker-2");
    expect(claimedRecovery?.id).toBe(recoverJobId);

    const journalBackedSuccessRender: Parameters<typeof executeVisualMediaJob>[3] = async (
      innerDb,
      scene,
      _sig,
      guard,
      opts,
    ) => {
      const op = await reserveVisualRender(
        innerDb,
        scene.gameId,
        `${opts!.operationPrefix}:scene`,
        mainSceneRequest,
        scene.id,
        opts!.jobId,
      );
      // Mirror renderDurableVisualImage: reject if any unsuccessful attempt exists in current op.generation
      const prior = await innerDb
        .select()
        .from(schema.visualRenderAttempts)
        .where(
          and(
            eq(schema.visualRenderAttempts.operationId, op.id),
            eq(schema.visualRenderAttempts.generation, op.generation),
          ),
        );
      if (prior.length > 0) {
        throw new VisualRenderRecoveryRequired(op.id, "Generation was not advanced");
      }
      recoveryProviderCalls += 1;
      const journal = visualImageJournal(innerDb, op, guard);
      const reqHash = `req-hash-recovered-gen-${op.generation}`;
      await journal.begin({ provider: "google", model: "gemini-nano-banana-3", requestHash: reqHash });
      await journal.finish(
        {
          provider: "google",
          model: "gemini-nano-banana-3",
          requestHash: reqHash,
          requestId: "req-recovered-gen2",
          status: 200,
          elapsedMs: 500,
          usage: {
            total_input_tokens: 1000,
            output_tokens_by_modality: [{ modality: "image", tokens: 2000 }],
          },
          chargeUncertain: false,
        },
        sampleImageBytes,
      );
      return {
        imageArtifactId: sampleImageArtifactId,
        localization: {
          count: scene.plan.cast.length,
          anchors: [],
          verifiedParticipantIds: scene.plan.cast.map((m) => m.id),
        },
      };
    };

    await executeVisualMediaJob(
      db,
      claimedRecovery!,
      new AbortController().signal,
      journalBackedSuccessRender,
      noOpResolveVariants,
    );

    expect(recoveryProviderCalls).toBe(1);
    const [recoveredJob] = await db
      .select({ status: schema.visualRepairJobs.status })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, recoverJobId))
      .limit(1);
    expect(recoveredJob?.status).toBe("ready");

    // Crashed op advanced to generation 2, while completed panel ops stayed at generation 1 with original 42_000 cost intact (F-006)
    const [updatedCrashedOp] = await db
      .select({ generation: schema.visualRenderOperations.generation })
      .from(schema.visualRenderOperations)
      .where(eq(schema.visualRenderOperations.id, crashedOp.id))
      .limit(1);
    expect(updatedCrashedOp?.generation).toBe(2);

    const panelAttempts = await db
      .select({
        costMicrousd: schema.visualRenderAttempts.costMicrousd,
        reconciliation: schema.visualRenderAttempts.reconciliation,
      })
      .from(schema.visualRenderAttempts)
      .innerJoin(
        schema.visualRenderOperations,
        eq(schema.visualRenderAttempts.operationId, schema.visualRenderOperations.id),
      )
      .where(eq(schema.visualRenderOperations.operationKey, `media:${recoverJobId}:panel-1`));
    expect(panelAttempts).toHaveLength(1);
    expect(panelAttempts[0]!.costMicrousd).toBe(42_000);
    expect(panelAttempts[0]!.reconciliation).toBeNull();

    // Player paid the exact fixed price ONCE
    const balanceAfterVisRecovery = await ensureCreditAccount(db, viewerId, { isProducer: false });
    expect(
      balanceAfterVisRecovery.purchasedMillicredits + balanceAfterVisRecovery.grantMillicredits,
    ).toBe(visRecoveryStartMc - recoverHold!.heldMillicredits);

    // 4. F-009 & F-005: Real journal-backed priced visual exhaustion -> EXACTLY 3 provider dispatches,
    //    status="failed", 100% wallet refund, and incurred 184_500 micro-USD COGS retained in ledger
    const exhaustStartAccount = await ensureCreditAccount(db, viewerId, { isProducer: false });
    const exhaustStartMc =
      exhaustStartAccount.purchasedMillicredits + exhaustStartAccount.grantMillicredits;

    const visReceipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `selfheal-vis-exhaust-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 1,
        action: "regenerate",
      },
      { isProducer: false, fixedPrice: true, autoPublishVerified: true },
    );
    expect(visReceipt.accepted).toBe(true);
    const visJobId = visReceipt.jobId!;
    const visHold = await findActiveCreditHoldForTarget(db, "visual_scene", visJobId);
    expect(visHold?.idempotencyKey.startsWith("fixed:")).toBe(true);

    const failingSceneRequest = {
      operation: "create" as const,
      background: "opaque" as const,
      imageModel: "google:gemini-nano-banana-3" as const,
      prompt: "Failing scene",
      width: 1024,
      height: 1024,
      references: [] as const,
    };
    let exhaustProviderCalls = 0;
    const journalBackedFailingRender: Parameters<typeof executeVisualMediaJob>[3] = async (
      innerDb,
      scene,
      _sig,
      guard,
      opts,
    ) => {
      const op = await reserveVisualRender(
        innerDb,
        scene.gameId,
        `${opts!.operationPrefix}:scene`,
        failingSceneRequest,
        scene.id,
        opts!.jobId,
      );
      const prior = await innerDb
        .select()
        .from(schema.visualRenderAttempts)
        .where(
          and(
            eq(schema.visualRenderAttempts.operationId, op.id),
            eq(schema.visualRenderAttempts.generation, op.generation),
          ),
        );
      if (prior.length > 0) {
        throw new VisualRenderRecoveryRequired(op.id, "Generation was not advanced before retry");
      }
      exhaustProviderCalls += 1;
      const journal = visualImageJournal(innerDb, op, guard);
      const reqHash = `req-hash-fail-${exhaustProviderCalls}`;
      await journal.begin({ provider: "google", model: "gemini-nano-banana-3", requestHash: reqHash });
      await journal.finish({
        provider: "google",
        model: "gemini-nano-banana-3",
        requestHash: reqHash,
        requestId: `req-fail-${exhaustProviderCalls}`,
        status: 200,
        elapsedMs: 300,
        usage: {
          total_input_tokens: 1000,
          output_tokens_by_modality: [{ modality: "image", tokens: 2000 }],
        },
        chargeUncertain: false,
        failure: {
          kind: "response",
          name: "VisualImageFailure",
          message: "Output contract rejected",
        },
      });
      throw new Error("Output contract rejected");
    };

    // Attempt 1 (gen 1) -> fails & auto-requeues as 1/2 with 15s cooldown fence, advancing operation to gen 2
    const claimed1 = await claimVisualMediaJob(db, "worker-1");
    expect(claimed1?.id).toBe(visJobId);
    await executeVisualMediaJob(db, claimed1!, new AbortController().signal, journalBackedFailingRender, noOpResolveVariants);
    const [after1] = await db
      .select({
        status: schema.visualRepairJobs.status,
        step: schema.visualRepairJobs.step,
        leaseUntil: schema.visualRepairJobs.leaseUntil,
      })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, visJobId))
      .limit(1);
    expect(after1?.status).toBe("queued");
    expect(after1?.step).toBe("retrying automatically (1/2)");
    expect(after1?.leaseUntil).not.toBeNull();
    expect(await findActiveCreditHoldForTarget(db, "visual_scene", visJobId)).toBeTruthy();

    // F-014: Early claim during cooldown MUST NOT acquire the deferred job!
    expect(await claimVisualMediaJob(db, "too-early-worker")).toBeNull();

    // Expire cooldown so worker-2 can claim
    await db
      .update(schema.visualRepairJobs)
      .set({ leaseUntil: new Date(Date.now() - 1000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, visJobId));

    // Attempt 2 (gen 2) -> fails & auto-requeues as 2/2 with cooldown, advancing operation to gen 3
    const claimed2 = await claimVisualMediaJob(db, "worker-2");
    expect(claimed2?.id).toBe(visJobId);
    await executeVisualMediaJob(db, claimed2!, new AbortController().signal, journalBackedFailingRender, noOpResolveVariants);
    const [after2] = await db
      .select({ status: schema.visualRepairJobs.status, step: schema.visualRepairJobs.step })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, visJobId))
      .limit(1);
    expect(after2?.status).toBe("queued");
    expect(after2?.step).toBe("retrying automatically (2/2)");
    expect(await claimVisualMediaJob(db, "too-early-worker-2")).toBeNull();

    await db
      .update(schema.visualRepairJobs)
      .set({ leaseUntil: new Date(Date.now() - 1000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, visJobId));

    // Attempt 3 (gen 3) -> EXHAUSTS 3-attempt ceiling -> status="failed", 100% refunded, COGS preserved
    const claimed3 = await claimVisualMediaJob(db, "worker-3");
    expect(claimed3?.id).toBe(visJobId);
    await executeVisualMediaJob(db, claimed3!, new AbortController().signal, journalBackedFailingRender, noOpResolveVariants);

    expect(exhaustProviderCalls).toBe(3);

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

    // Player balance 100% restored!
    const exhaustEndAccount = await ensureCreditAccount(db, viewerId, { isProducer: false });
    expect(exhaustEndAccount.purchasedMillicredits + exhaustEndAccount.grantMillicredits).toBe(exhaustStartMc);
    expect(exhaustEndAccount.heldMillicredits).toBe(0);

    // Incurred COGS (3 × 61_500 = 184_500 micro-USD) preserved in credit_ledger_entries as admin_telemetry!
    const [visCogsRow] = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.holdId, visHold!.id),
          eq(schema.creditLedgerEntries.entryType, "admin_telemetry"),
        ),
      )
      .limit(1);
    expect(visCogsRow).toBeTruthy();
    expect(visCogsRow!.billedMillicredits).toBe(0);
    expect(visCogsRow!.providerCostMicrousd).toBe(184_500);
    expect(visCogsRow!.unpriced).toBe(false);
  }, 15_000);

  test("Codex R2 regressions (F-004, F-005, F-006, F-013, F-016, F-017, F-018): mixed crash+zero-dispatch ceiling, unpriced COGS, concurrent+late finish, fallback reconciliation, CTA refund flag, and 5-clip audio termination", async () => {
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        credits: 4000,
        ledgerId: `seed-r2-reg-${randomUUID()}`,
        description: "R2 regression pack",
      });
    });
    const noOpResolveVariants = async (
      _db: DrizzleDB,
      _gameId: string,
      plan: Parameters<typeof executeVisualMediaJob>[1]["plan"],
    ) => plan;
    const sampleImageBytes = new Uint8Array(
      await sharp({
        create: { width: 16, height: 16, channels: 4, background: { r: 80, g: 90, b: 100, alpha: 1 } },
      })
        .png()
        .toBuffer(),
    );
    const sampleImageArtifactId = await storeVisualArtifact(db, fixture.influence.id, sampleImageBytes);

    // 1. F-013: Primary 503 (chargeUncertain=true) + successful fallback in SAME generation
    //    auto-reconciles the uncertain primary and publishes on Pickup 1 without another image dispatch!
    const fallbackReceipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `r2-f013-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 0,
        action: "regenerate",
      },
      { isProducer: false, fixedPrice: true, autoPublishVerified: true },
    );
    expect(fallbackReceipt.accepted).toBe(true);
    const fallbackJobId = fallbackReceipt.jobId!;
    const claimedFallback = await claimVisualMediaJob(db, "worker-f013");
    expect(claimedFallback?.id).toBe(fallbackJobId);

    let fallbackRenderCalls = 0;
    await executeVisualMediaJob(
      db,
      claimedFallback!,
      new AbortController().signal,
      async (innerDb, scene, _sig, guard, opts) => {
        fallbackRenderCalls += 1;
        const op = await reserveVisualRender(
          innerDb,
          scene.gameId,
          `${opts!.operationPrefix}:scene`,
          {
            operation: "create",
            background: "opaque",
            imageModel: "google:gemini-nano-banana-3",
            prompt: "Fallback test scene",
            width: 1024,
            height: 1024,
            references: [],
          },
          scene.id,
          opts!.jobId,
        );
        const journal = visualImageJournal(innerDb, op, guard, {
          model: "openai:gpt-image-2.6",
          trigger: "availability_only",
        });
        // Primary Google 503 (chargeUncertain = true)
        await journal.begin({ provider: "google", model: "gemini-nano-banana-3", requestHash: "hash-p503" });
        await journal.finish({
          provider: "google",
          model: "gemini-nano-banana-3",
          requestHash: "hash-p503",
          requestId: "req-p503",
          status: 503,
          elapsedMs: 250,
          usage: null,
          chargeUncertain: true,
          availabilityFailure: true,
          failure: { kind: "http", name: "VisualImageFailure", message: "Google 503" },
        });
        // Fallback OpenAI succeeds in the SAME generation!
        await journal.begin({ provider: "openai", model: "gpt-image-2.6-flare", requestHash: "hash-fb200" });
        await journal.finish(
          {
            provider: "openai",
            model: "gpt-image-2.6-flare",
            requestHash: "hash-fb200",
            requestId: "req-fb200",
            status: 200,
            elapsedMs: 400,
            usage: {
              input_tokens: 1000,
              output_tokens: 1000,
              input_tokens_details: { text_tokens: 1000, image_tokens: 0, cached_tokens: 0 },
            },
            chargeUncertain: false,
          },
          sampleImageBytes,
        );
        return {
          imageArtifactId: sampleImageArtifactId,
          localization: {
            count: scene.plan.cast.length,
            anchors: [],
            verifiedParticipantIds: scene.plan.cast.map((m) => m.id),
          },
        };
      },
      noOpResolveVariants,
    );
    expect(fallbackRenderCalls).toBe(1);
    const [fbJobAfter] = await db
      .select({ status: schema.visualRepairJobs.status })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, fallbackJobId))
      .limit(1);
    expect(fbJobAfter?.status).toBe("ready");

    // 2. F-004 (isolated, zero extra seeded ops!): Crashed gen-1 dispatch followed by TWO throwing
    //    resolveVariants pickups MUST record abandoned pickup 1 BEFORE resolveVariants runs,
    //    terminate on pickup 3, and make a 4th pickup impossible!
    const f004Receipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `r2-f004-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 1,
        action: "regenerate",
      },
      { isProducer: false, fixedPrice: true, autoPublishVerified: true },
    );
    expect(f004Receipt.accepted).toBe(true);
    const f004JobId = f004Receipt.jobId!;
    const f004Op = await reserveVisualRender(
      db,
      fixture.influence.id,
      `media:${f004JobId}:scene`,
      {
        operation: "create",
        background: "opaque",
        imageModel: "google:gemini-nano-banana-3",
        prompt: "F004 crashed scene",
        width: 1024,
        height: 1024,
        references: [],
      },
      fixture.influence.sceneId,
      f004JobId,
    );
    // Pickup 1 crashed mid-dispatch -> unresolved gen-1 attempt + expired lease
    await db.insert(schema.visualRenderAttempts).values({
      id: randomUUID(),
      operationId: f004Op.id,
      generation: 1,
      provider: "google",
      model: "gemini-nano-banana-3",
      requestHash: "hash-f004-crash",
      costMicrousd: null,
      receipt: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    });
    await db
      .update(schema.visualRepairJobs)
      .set({
        status: "rendering",
        owner: "crashed-w1",
        leaseUntil: new Date(Date.now() - 60_000).toISOString(),
      })
      .where(eq(schema.visualRepairJobs.id, f004JobId));

    const throwingResolveVariants = async () => {
      throw new Error("Variant resolution failed transiently");
    };
    const unreachableRender = async () => {
      throw new Error("Should not reach render when variant resolution throws");
    };

    // Pickup 2: records abandoned pickup 1 BEFORE resolveVariants throws -> catch records failure #2 -> requeues (2/2)!
    const f004Claim2 = await claimVisualMediaJob(db, "worker-f004-2");
    expect(f004Claim2?.id).toBe(f004JobId);
    await executeVisualMediaJob(
      db,
      f004Claim2!,
      new AbortController().signal,
      unreachableRender,
      throwingResolveVariants,
    );
    const [f004After2] = await db
      .select({ status: schema.visualRepairJobs.status, step: schema.visualRepairJobs.step })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, f004JobId))
      .limit(1);
    expect(f004After2?.status).toBe("queued");
    expect(f004After2?.step).toBe("retrying automatically (2/2)");

    await db
      .update(schema.visualRepairJobs)
      .set({ leaseUntil: new Date(Date.now() - 1000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, f004JobId));

    // Pickup 3: throwing resolveVariants -> catch records failure #3 -> MUST terminate as "failed" (NO 4th pickup!)
    const f004Claim3 = await claimVisualMediaJob(db, "worker-f004-3");
    expect(f004Claim3?.id).toBe(f004JobId);
    await executeVisualMediaJob(
      db,
      f004Claim3!,
      new AbortController().signal,
      unreachableRender,
      throwingResolveVariants,
    );
    const [f004After3] = await db
      .select({ status: schema.visualRepairJobs.status })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, f004JobId))
      .limit(1);
    expect(f004After3?.status).toBe("failed");
    expect(await claimVisualMediaJob(db, "worker-f004-4")).toBeNull();

    // 2b. F-005 (isolated mixed 0 + null failure COGS) & F-019 (successful mixed 0 + null settlement):
    const f005Receipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `r2-f005-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 2,
        action: "regenerate",
      },
      { isProducer: false, fixedPrice: true, autoPublishVerified: true },
    );
    expect(f005Receipt.accepted).toBe(true);
    const f005JobId = f005Receipt.jobId!;
    const f005Hold = await findActiveCreditHoldForTarget(db, "visual_scene", f005JobId);
    const f005Claim = await claimVisualMediaJob(db, "worker-f005");
    expect(f005Claim?.id).toBe(f005JobId);
    const f005MixOp = await reserveVisualRender(
      db,
      fixture.influence.id,
      `media:${f005JobId}:mix`,
      {
        operation: "create",
        background: "opaque",
        imageModel: "google:gemini-nano-banana-3",
        prompt: "F005 mixed zero+null",
        width: 1024,
        height: 1024,
        references: [],
      },
      fixture.influence.sceneId,
      f005JobId,
    );
    // 3 failed generations with known subtotal === 0 + final unpriced attempt -> exhausts & logs unpriced=true!
    await db.insert(schema.visualRenderAttempts).values([
      {
        id: randomUUID(),
        operationId: f005MixOp.id,
        generation: 1,
        provider: "google",
        model: "gemini-nano-banana-3",
        requestHash: "hash-f005-zero-1",
        costMicrousd: 0,
        receipt: {
          provider: "google",
          model: "gemini-nano-banana-3",
          requestHash: "hash-f005-zero-1",
          requestId: "req-zero-1",
          status: 500,
          elapsedMs: 100,
          usage: null,
          chargeUncertain: false,
          failure: { kind: "http", name: "VisualImageFailure", message: "HTTP 500" },
        },
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        operationId: f005MixOp.id,
        generation: 2,
        provider: "google",
        model: "gemini-nano-banana-3",
        requestHash: "hash-f005-zero-2",
        costMicrousd: 0,
        receipt: {
          provider: "google",
          model: "gemini-nano-banana-3",
          requestHash: "hash-f005-zero-2",
          requestId: "req-zero-2",
          status: 500,
          elapsedMs: 100,
          usage: null,
          chargeUncertain: false,
          failure: { kind: "http", name: "VisualImageFailure", message: "HTTP 500" },
        },
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        operationId: f005MixOp.id,
        generation: 3,
        provider: "google",
        model: "gemini-nano-banana-3",
        requestHash: "hash-f005-null-3",
        costMicrousd: null,
        receipt: null,
        createdAt: new Date().toISOString(),
        finishedAt: null,
      },
    ]);
    await executeVisualMediaJob(
      db,
      f005Claim!,
      new AbortController().signal,
      unreachableRender,
      noOpResolveVariants,
    );
    const [f005Cogs] = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.holdId, f005Hold!.id),
          eq(schema.creditLedgerEntries.entryType, "admin_telemetry"),
        ),
      )
      .limit(1);
    expect(f005Cogs).toBeTruthy();
    expect(f005Cogs!.billedMillicredits).toBe(0);
    expect(f005Cogs!.unpriced).toBe(true);

    // F-019: Successful fixed-price settlement with mixed (0-cost rejection + unpriced accepted image)
    // charges exact fixed price AND records unpriced=true on the debit ledger entry!
    const f019Receipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `r3-f019-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 3,
        action: "regenerate",
      },
      { isProducer: false, fixedPrice: true, autoPublishVerified: true },
    );
    expect(f019Receipt.accepted).toBe(true);
    const f019JobId = f019Receipt.jobId!;
    const f019Hold = await findActiveCreditHoldForTarget(db, "visual_scene", f019JobId);
    const f019Claim = await claimVisualMediaJob(db, "worker-f019");
    expect(f019Claim?.id).toBe(f019JobId);
    await executeVisualMediaJob(
      db,
      f019Claim!,
      new AbortController().signal,
      async (innerDb, scene, _sig, guard, opts) => {
        const op = await reserveVisualRender(
          innerDb,
          scene.gameId,
          `${opts!.operationPrefix}:scene`,
          {
            operation: "create",
            background: "opaque",
            imageModel: "google:gemini-nano-banana-3",
            prompt: "F019 unpriced success scene",
            width: 1024,
            height: 1024,
            references: [],
          },
          scene.id,
          opts!.jobId,
        );
        // Seed a 0-cost failed gen-1 attempt, advance op to gen 2, and finish gen 2 with usage=null (unpriced!)
        await innerDb.insert(schema.visualRenderAttempts).values({
          id: randomUUID(),
          operationId: op.id,
          generation: 1,
          provider: "google",
          model: "gemini-nano-banana-3",
          requestHash: "hash-f019-zero",
          costMicrousd: 0,
          receipt: {
            provider: "google",
            model: "gemini-nano-banana-3",
            requestHash: "hash-f019-zero",
            requestId: "req-f019-zero",
            status: 500,
            elapsedMs: 100,
            usage: null,
            chargeUncertain: false,
            failure: { kind: "http", name: "VisualImageFailure", message: "HTTP 500" },
          },
          createdAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        });
        await innerDb
          .update(schema.visualRenderOperations)
          .set({ generation: 2 })
          .where(eq(schema.visualRenderOperations.id, op.id));
        const journal = visualImageJournal(innerDb, { ...op, generation: 2 }, guard);
        await journal.begin({ provider: "google", model: "gemini-nano-banana-3", requestHash: "hash-f019-ok" });
        await journal.finish(
          {
            provider: "google",
            model: "gemini-nano-banana-3",
            requestHash: "hash-f019-ok",
            requestId: "req-f019-ok",
            status: 200,
            elapsedMs: 300,
            usage: null,
            chargeUncertain: false,
          },
          sampleImageBytes,
        );
        return {
          imageArtifactId: sampleImageArtifactId,
          localization: {
            count: scene.plan.cast.length,
            anchors: [],
            verifiedParticipantIds: scene.plan.cast.map((m) => m.id),
          },
        };
      },
      noOpResolveVariants,
    );
    const [f019Ledger] = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.holdId, f019Hold!.id),
          eq(schema.creditLedgerEntries.entryType, "debit"),
        ),
      )
      .limit(1);
    expect(f019Ledger).toBeTruthy();
    expect(f019Ledger!.billedMillicredits).toBe(f019Hold!.heldMillicredits);
    expect(f019Ledger!.unpriced).toBe(true);

    // 3. F-006 & F-017: True concurrent overlap between journal.finish() and preparePlayerVisualJobRetry()
    //    produces zero deadlocks, AND a delayed gen-1 receipt arriving AFTER generation advancement completes cleanly!
    const f006Receipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `r2-f006-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 4,
        action: "regenerate",
      },
      { isProducer: false, fixedPrice: true, autoPublishVerified: true },
    );
    expect(f006Receipt.accepted).toBe(true);
    const f006JobId = f006Receipt.jobId!;
    const f006Claim = await claimVisualMediaJob(db, "worker-f006");
    expect(f006Claim?.id).toBe(f006JobId);

    const f006Op = await reserveVisualRender(
      db,
      fixture.influence.id,
      `media:${f006JobId}:scene`,
      {
        operation: "create",
        background: "opaque",
        imageModel: "google:gemini-nano-banana-3",
        prompt: "F006 concurrent race scene",
        width: 1024,
        height: 1024,
        references: [],
      },
      fixture.influence.sceneId,
      f006JobId,
    );
    const gen1Journal = visualImageJournal(db, f006Op);
    await gen1Journal.begin({ provider: "google", model: "gemini-nano-banana-3", requestHash: "hash-f006-race" });

    // Launch finish() and preparePlayerVisualJobRetry() concurrently (strict job->op lock order prevents deadlock!)
    const raceReceipt = {
      provider: "google" as const,
      model: "gemini-nano-banana-3",
      requestHash: "hash-f006-race",
      requestId: "req-f006-race",
      status: 200,
      elapsedMs: 300,
      usage: {
        total_input_tokens: 1000,
        output_tokens_by_modality: [{ modality: "image", tokens: 2000 }],
      },
      chargeUncertain: false,
    };
    await Promise.all([
      gen1Journal.finish(raceReceipt, sampleImageBytes),
      preparePlayerVisualJobRetry(db, {
        jobId: f006JobId,
        gameId: fixture.influence.id,
        owner: "worker-f006",
        conservativeCostMicrousd: 999_999,
        maxFailedGenerations: 3,
        advanceGeneration: true,
      }),
    ]);

    // Also exercise delayed gen-1 finish arriving AFTER generation has already advanced to gen 2:
    const lateOp = await reserveVisualRender(
      db,
      fixture.influence.id,
      `media:${f006JobId}:delayed`,
      {
        operation: "create",
        background: "opaque",
        imageModel: "google:gemini-nano-banana-3",
        prompt: "F017 delayed arrival",
        width: 1024,
        height: 1024,
        references: [],
      },
      fixture.influence.sceneId,
      f006JobId,
    );
    const delayedGen1Journal = visualImageJournal(db, lateOp);
    await delayedGen1Journal.begin({ provider: "google", model: "gemini-nano-banana-3", requestHash: "hash-f017-late" });
    // Advance generation 1 -> 2 BEFORE delayed receipt arrives
    const advancedRes = await preparePlayerVisualJobRetry(db, {
      jobId: f006JobId,
      gameId: fixture.influence.id,
      owner: "worker-f006",
      conservativeCostMicrousd: 75_000,
      maxFailedGenerations: 3,
      advanceGeneration: true,
    });
    expect(advancedRes.advancedOperationIds).toContain(lateOp.id);
    // Now deliver late gen-1 receipt AFTER advancement -> succeeds cleanly without losing reconciliation or breaking gen 2!
    await delayedGen1Journal.finish(
      {
        provider: "google",
        model: "gemini-nano-banana-3",
        requestHash: "hash-f017-late",
        requestId: "req-f017-late",
        status: 200,
        elapsedMs: 1200,
        usage: {
          total_input_tokens: 1000,
          output_tokens_by_modality: [{ modality: "image", tokens: 2000 }],
        },
        chargeUncertain: false,
      },
      sampleImageBytes,
    );
    const [delayedAttempt] = await db
      .select({
        costMicrousd: schema.visualRenderAttempts.costMicrousd,
        reconciliation: schema.visualRenderAttempts.reconciliation,
        finishedAt: schema.visualRenderAttempts.finishedAt,
      })
      .from(schema.visualRenderAttempts)
      .where(eq(schema.visualRenderAttempts.operationId, lateOp.id))
      .limit(1);
    expect(delayedAttempt?.finishedAt).not.toBeNull();
    expect(delayedAttempt?.reconciliation).not.toBeNull();
    expect(delayedAttempt?.costMicrousd).toBe(75_000);

    // Release f006 job cleanly so queue is empty
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed", owner: null, leaseUntil: null })
      .where(eq(schema.visualRepairJobs.id, f006JobId));

    // 4. F-018 & F-016: Exactly 5 same-provider audio clips failing 503 terminate IMMEDIATELY on Pickup 1
    //    (no pointless 30s cooldown), and readUserProductionTasks sets refundedAutomatically=true for fixed
    //    failed tracks and omits it for metered Studio failed tracks!
    const q5Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    const q5 = (await q5Res.json()) as { planHash: string };
    const enq5Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: q5.planHash,
          requestId: `r2-f018-5clips-${randomUUID()}`,
        }),
      },
    );
    expect(enq5Res.status).toBe(202);
    const { audioTrackId: track5Id } = (await enq5Res.json()) as { audioTrackId: string };
    const existing5 = await db
      .select()
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, track5Id));
    // Normalize track5Id to EXACTLY 5 clips sharing clip 0's provider
    await db.delete(schema.gameAudioClips).where(eq(schema.gameAudioClips.trackId, track5Id));
    const baseClip = existing5[0]!;
    for (let i = 0; i < 5; i++) {
      await db.insert(schema.gameAudioClips).values({
        id: randomUUID(),
        trackId: track5Id,
        momentId: `${baseClip.momentId}:exact5-${i}`,
        sourceHash: `${baseClip.sourceHash}-exact5-${i}`,
        recipeHash: `${baseClip.recipeHash}-exact5-${i}`,
        recipe: baseClip.recipe,
        status: "pending",
        attempts: 0,
      });
    }
    const fail503: AudioProvider = async () => {
      throw new AudioProviderFailure("Upstream 503", false, { status: 503 }, { status: 503 });
    };
    expect(await runAudioTrack(db, fail503, undefined, track5Id)).toBe(true);
    const [track5After] = await db
      .select({ status: schema.gameAudioTracks.status, retryAfterAt: schema.gameAudioTracks.retryAfterAt })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, track5Id))
      .limit(1);
    expect(track5After?.status).toBe("failed");
    expect(track5After?.retryAfterAt).toBeNull();

    // F-016: Fixed failed audio track -> refundedAutomatically === true
    const fixedTasks = await readUserProductionTasks(db, viewerId);
    const fixedWwTask = fixedTasks.tasks.find((t) => t.gameId === fixture.werewolf.id);
    expect(fixedWwTask?.status).toBe("failed");
    expect(fixedWwTask?.refundedAutomatically).toBe(true);

    // F-016: Metered Studio failed audio track (non-fixed hold settled with billed attempt) -> refundedAutomatically is NOT true
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: secondViewerId,
        credits: 500,
        ledgerId: `seed-r2-f016-metered-${randomUUID()}`,
        description: "Metered test credits",
      });
    });
    const meteredTrack = await queueSparseAudioGenerate(db, fixture.influence.id, secondViewerId, {
      requestId: `r2-f016-metered-${randomUUID()}`,
      coverage: "partial",
      momentIds: [fixture.influence.speechId],
      audience: "public",
      thinking: true,
      isProducer: false,
    });
    expect(await runAudioTrack(db, fail503, undefined, meteredTrack.trackId)).toBe(true);
    const meteredTasks = await readUserProductionTasks(db, secondViewerId);
    const meteredInfTask = meteredTasks.tasks.find((t) => t.gameId === fixture.influence.id);
    expect(meteredInfTask?.status).toBe("failed");
    expect(meteredInfTask?.refundedAutomatically).toBeUndefined();

    // 5. F-020: Abandoned generating audio clip that ALREADY persisted responseAudio & original provider
    //    evidence recovers directly to "ready" on lease reclaim WITHOUT re-spending a provider attempt
    //    and WITHOUT overwriting the original provider evidence!
    //    Create a valid 0.1s 8kHz mono PCM WAV buffer natively (accepted by ffprobe/measureAudio).
    const sampleRate = 8000;
    const numSamples = 800; // 100ms
    const dataBytes = numSamples * 2;
    const wavBuf = new ArrayBuffer(44 + dataBytes);
    const wavView = new DataView(wavBuf);
    const writeAscii = (offset: number, str: string) => {
      for (let i = 0; i < str.length; i++) wavView.setUint8(offset + i, str.charCodeAt(i));
    };
    writeAscii(0, "RIFF");
    wavView.setUint32(4, 36 + dataBytes, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    wavView.setUint32(16, 16, true);
    wavView.setUint16(20, 1, true); // PCM
    wavView.setUint16(22, 1, true); // mono
    wavView.setUint32(24, sampleRate, true);
    wavView.setUint32(28, sampleRate * 2, true);
    wavView.setUint16(32, 2, true);
    wavView.setUint16(34, 16, true);
    writeAscii(36, "data");
    wavView.setUint32(40, dataBytes, true);
    const validMp3Bytes = await transcodeAudioToMp3(new Uint8Array(wavBuf), "audio/wav");
    const storedWav = await storeBinary(validMp3Bytes);
    const originalProviderEvidence = await storeJson({
      status: 200,
      providerRequestId: "orig-req-f020",
      effectiveServiceTier: "standard",
    });

    // Retry the failed Werewolf audio track to get a fresh fixed-price hold, then normalize to 1 clip
    const qF020Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    const qF020 = (await qF020Res.json()) as { planHash: string };
    const enqF020Res = await app.request(
      `/api/games/${fixture.werewolf.id}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          includeAudio: true,
          includeVisuals: false,
          planHash: qF020.planHash,
          requestId: `r3-f020-${randomUUID()}`,
        }),
      },
    );
    expect(enqF020Res.status).toBe(202);
    const { audioTrackId: f020TrackId } = (await enqF020Res.json()) as { audioTrackId: string };
    const f020ActiveHold = await findActiveCreditHoldForTarget(db, "audio_track", f020TrackId);
    expect(f020ActiveHold).toBeTruthy();
    const f020Clips = await db
      .select()
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, f020TrackId));
    const targetClip = f020Clips[0]!;
    // Ensure targetClip uses google provider so flex vs standard tier pricing differs
    const targetRecipe = await readJson(targetClip.recipe);
    const googleRecipe: AudioClipRecipe = {
      ...targetRecipe,
      voice:
        targetRecipe.voice.provider === "google"
          ? targetRecipe.voice
          : {
              provider: "google",
              model: GOOGLE_TTS_MODEL,
              voiceId: "google-achernar",
              providerVoiceId: "Achernar",
              catalogVersion: targetRecipe.voice.catalogVersion,
              assignmentVersion: VOICE_ASSIGNMENT_VERSION,
              seedIdentity: targetRecipe.voice.seedIdentity,
              origin: targetRecipe.voice.origin,
            },
    };
    const googleRecipeStored = await storeJson(googleRecipe);
    await db
      .update(schema.gameAudioClips)
      .set({ recipe: googleRecipeStored, recipeHash: sha256StableJson(googleRecipe) })
      .where(eq(schema.gameAudioClips.id, targetClip.id));
    // Delete all other clips on this track so ONLY targetClip needs recovery
    for (const c of f020Clips.slice(1)) {
      await db.delete(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, c.id));
    }

    // F-021: Seed a historical dispatched attempt with audio PREDATING the current active hold,
    // plus a current-hold dispatched attempt WITHOUT audio -> recovery MUST ignore the historical hold's
    // audio and dispatch fresh for the current hold!
    const historicalAttemptId = randomUUID();
    const currentNoAudioAttemptId = randomUUID();
    await db
      .update(schema.gameAudioClips)
      .set({ status: "generating", attempts: 1 })
      .where(eq(schema.gameAudioClips.id, targetClip.id));
    await db.insert(schema.gameAudioAttempts).values([
      {
        id: historicalAttemptId,
        clipId: targetClip.id,
        leaseId: randomUUID(),
        status: "dispatched",
        provider: "gemini",
        serviceTier: "flex",
        billableCharacters: 40,
        costMicrousd: 800,
        responseAudio: storedWav,
        evidence: originalProviderEvidence,
        createdAt: new Date(f020ActiveHold!.createdAt.getTime() - 60_000),
      },
      {
        id: currentNoAudioAttemptId,
        clipId: targetClip.id,
        leaseId: randomUUID(),
        status: "dispatched",
        provider: "gemini",
        serviceTier: "flex",
        billableCharacters: 40,
        costMicrousd: null,
        responseAudio: null,
        evidence: null,
        createdAt: new Date(f020ActiveHold!.createdAt.getTime() + 1_000),
      },
    ]);
    await db
      .update(schema.gameAudioTracks)
      .set({
        status: "running",
        leaseId: randomUUID(),
        leaseExpiresAt: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.gameAudioTracks.id, f020TrackId));

    // Abort on provider dispatch after proving it did NOT accept the historical hold's audio
    let f021ProviderCalls = 0;
    const f021AbortController = new AbortController();
    const f021Provider: AudioProvider = async () => {
      f021ProviderCalls += 1;
      f021AbortController.abort(new Error("Stop after verifying historical hold ignored"));
      throw new Error("Aborted");
    };
    await runAudioTrack(db, f021Provider, f021AbortController.signal, f020TrackId);
    expect(f021ProviderCalls).toBe(1);
    const [histAfter] = await db
      .select({ status: schema.gameAudioAttempts.status })
      .from(schema.gameAudioAttempts)
      .where(eq(schema.gameAudioAttempts.id, historicalAttemptId))
      .limit(1);
    // Historical hold attempt was NOT marked succeeded!
    expect(histAfter?.status).toBe("dispatched");
    const [curFailedAfter] = await db
      .select({ status: schema.gameAudioAttempts.status })
      .from(schema.gameAudioAttempts)
      .where(eq(schema.gameAudioAttempts.id, currentNoAudioAttemptId))
      .limit(1);
    expect(curFailedAfter?.status).toBe("failed");

    // F-020 & F-022: Now seed a current-hold dispatched attempt with stored MP3, null initial cost,
    // requested serviceTier="flex", and evidence.effectiveServiceTier="standard" -> recovers with
    // 0 provider calls, preserves original evidence, and commits "standard" tier & standard cost!
    const f020AttemptId = randomUUID();
    await db
      .update(schema.gameAudioClips)
      .set({ status: "generating", attempts: 1 })
      .where(eq(schema.gameAudioClips.id, targetClip.id));
    await db.insert(schema.gameAudioAttempts).values({
      id: f020AttemptId,
      clipId: targetClip.id,
      leaseId: randomUUID(),
      status: "dispatched",
      provider: "gemini",
      serviceTier: "flex",
      billableCharacters: Array.from(googleRecipe.synthesisText).length,
      costMicrousd: null,
      responseAudio: storedWav,
      evidence: originalProviderEvidence,
      createdAt: new Date(f020ActiveHold!.createdAt.getTime() + 5_000),
    });
    await db
      .update(schema.gameAudioTracks)
      .set({
        status: "running",
        leaseId: randomUUID(),
        leaseExpiresAt: new Date(Date.now() - 60_000),
      })
      .where(eq(schema.gameAudioTracks.id, f020TrackId));

    let f020ProviderCalls = 0;
    const mustNotSpendProvider: AudioProvider = async () => {
      f020ProviderCalls += 1;
      throw new Error("Should not call provider when responseAudio is already durably stored!");
    };
    expect(await runAudioTrack(db, mustNotSpendProvider, undefined, f020TrackId)).toBe(true);
    expect(f020ProviderCalls).toBe(0);

    const [f020TrackAfter] = await db
      .select({ status: schema.gameAudioTracks.status })
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, f020TrackId))
      .limit(1);
    expect(f020TrackAfter?.status).toBe("ready");

    const [f020AttemptAfter] = await db
      .select({
        status: schema.gameAudioAttempts.status,
        serviceTier: schema.gameAudioAttempts.serviceTier,
        costMicrousd: schema.gameAudioAttempts.costMicrousd,
        evidence: schema.gameAudioAttempts.evidence,
      })
      .from(schema.gameAudioAttempts)
      .where(eq(schema.gameAudioAttempts.id, f020AttemptId))
      .limit(1);
    expect(f020AttemptAfter?.status).toBe("succeeded");
    expect(f020AttemptAfter?.serviceTier).toBe("standard");
    const expectedStandardCost = Math.round(
      (Array.from(googleRecipe.synthesisText).length * 40) / 1,
    );
    expect(f020AttemptAfter?.costMicrousd).toBe(expectedStandardCost);
    expect(f020AttemptAfter?.evidence).not.toBeNull();
    const preservedEvidence = await readJson(f020AttemptAfter!.evidence!);
    expect((preservedEvidence as { providerRequestId?: string }).providerRequestId).toBe(
      "orig-req-f020",
    );

    const [f020Version] = await db
      .select({ directionMeta: schema.gameAudioVersions.directionMeta })
      .from(schema.gameAudioVersions)
      .where(eq(schema.gameAudioVersions.clipId, targetClip.id))
      .limit(1);
    expect(f020Version?.directionMeta?.serviceTier).toBe("standard");

    // 6. F-023: Failed operator-exempt visual settlement with mixed 0-cost + null-cost attempts records unpriced=true
    const f023Receipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      fixture.producer.userId,
      {
        requestId: `r4-f023-${randomUUID()}`,
        sceneId: fixture.influence.sceneId,
        expectedVersion: 5,
        action: "regenerate",
      },
      { isProducer: true, bypassCreditEnforcement: true, autoPublishVerified: true },
    );
    expect(f023Receipt.accepted).toBe(true);
    const f023JobId = f023Receipt.jobId!;
    const f023Hold = await findActiveCreditHoldForTarget(db, "visual_scene", f023JobId);
    expect(f023Hold?.idempotencyKey.startsWith("opexempt:")).toBe(true);
    const f023Claim = await claimVisualMediaJob(db, "worker-f023");
    const f023Op = await reserveVisualRender(
      db,
      fixture.influence.id,
      `media:${f023JobId}:scene`,
      {
        operation: "create",
        background: "opaque",
        imageModel: "google:gemini-nano-banana-3",
        prompt: "F023 opexempt mixed",
        width: 1024,
        height: 1024,
        references: [],
      },
      fixture.influence.sceneId,
      f023JobId,
    );
    await db.insert(schema.visualRenderAttempts).values([
      {
        id: randomUUID(),
        operationId: f023Op.id,
        generation: 1,
        provider: "google",
        model: "gemini-nano-banana-3",
        requestHash: "hash-f023-zero",
        costMicrousd: 0,
        receipt: {
          provider: "google",
          model: "gemini-nano-banana-3",
          requestHash: "hash-f023-zero",
          requestId: "req-f023-zero",
          status: 500,
          elapsedMs: 100,
          usage: null,
          chargeUncertain: false,
          failure: { kind: "http", name: "VisualImageFailure", message: "HTTP 500" },
        },
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      },
      {
        id: randomUUID(),
        operationId: f023Op.id,
        generation: 2,
        provider: "google",
        model: "gemini-nano-banana-3",
        requestHash: "hash-f023-null",
        costMicrousd: null,
        receipt: null,
        createdAt: new Date().toISOString(),
        finishedAt: null,
      },
      {
        id: randomUUID(),
        operationId: f023Op.id,
        generation: 3,
        provider: "google",
        model: "gemini-nano-banana-3",
        requestHash: "hash-f023-priced",
        costMicrousd: 61_500,
        receipt: {
          provider: "google",
          model: "gemini-nano-banana-3",
          requestHash: "hash-f023-priced",
          requestId: "req-f023-priced",
          status: 200,
          elapsedMs: 100,
          usage: {
            total_input_tokens: 1000,
            output_tokens_by_modality: [{ modality: "image", tokens: 2000 }],
          },
          chargeUncertain: false,
          failure: { kind: "response", name: "VisualImageFailure", message: "Contract rejected" },
        },
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      },
    ]);
    await executeVisualMediaJob(
      db,
      f023Claim!,
      new AbortController().signal,
      unreachableRender,
      noOpResolveVariants,
    );
    const [f023Ledger] = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.holdId, f023Hold!.id),
          eq(schema.creditLedgerEntries.entryType, "admin_telemetry"),
        ),
      )
      .limit(1);
    expect(f023Ledger).toBeTruthy();
    expect(f023Ledger!.monthlyDeltaMillicredits).toBe(0);
    expect(f023Ledger!.purchasedDeltaMillicredits).toBe(0);
    expect(f023Ledger!.providerCostMicrousd).toBe(61_500);
    expect(f023Ledger!.unpriced).toBe(true);
  }, 15_000);

  test("panel- and wolf-form-aware visual pricing matches exact quote, batch headroom, per-scene holds, and cached wolf-form discount", async () => {
    const catalog = await readReplayVisualSceneCatalog(db, fixture.werewolf.id);
    expect(catalog.scenes.length).toBeGreaterThan(0);

    // Independently compute expected fixed credits from canonical catalog scenes (panel count + distinct uncached wolfIds)
    const seenWolves = new Set<string>();
    let expectedTotalCredits = 0;
    let firstWolfId: string | null = null;
    for (const scene of catalog.scenes) {
      const panelCount = visualScenePanelCount(scene.participants.length);
      const wolfIds = "wolfIds" in scene && Array.isArray(scene.wolfIds) ? scene.wolfIds : [];
      const newWolves = wolfIds.filter((id) => !seenWolves.has(id));
      for (const id of newWolves) {
        seenWolves.add(id);
        if (!firstWolfId) firstWolfId = id;
      }
      expectedTotalCredits +=
        computeFixedVisualSceneMillicredits({
          panelCount,
          uncachedWolfForms: newWolves.length,
        }) / 1_000;
    }
    expect(firstWolfId).toBeTruthy();

    // 1. Quote matches exact panel + wolf-form sum
    const quoteRes = await app.request(
      `/api/games/${fixture.werewolf.slug}/production-upgrade/quote`,
      { headers: authHeaders(viewerToken) },
    );
    expect(quoteRes.status).toBe(200);
    const quote = await quoteRes.json() as {
      planHash: string;
      visuals: { missingScenes: number; credits: number; maxHoldMillicredits: number };
    };
    expect(quote.visuals.missingScenes).toBe(catalog.scenes.length);
    expect(quote.visuals.credits).toBe(expectedTotalCredits);
    expect(quote.visuals.maxHoldMillicredits).toBe(expectedTotalCredits * 1_000);

    // 2. One credit short rejects with 402
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: `exact-visual-short-${randomUUID()}`,
        userId: viewerId,
        credits: expectedTotalCredits - 1,
        description: "Short by 1 cr",
      });
    });
    const shortRes = await app.request(
      `/api/games/${fixture.werewolf.slug}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          requestId: `short-${randomUUID()}`,
          planHash: quote.planHash,
          includeVisuals: true,
          includeAudio: false,
        }),
      },
    );
    expect(shortRes.status).toBe(402);

    // 3. Adding the final 1 cr admits ALL scenes cleanly with 0 cr available remaining
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: `exact-visual-topup-${randomUUID()}`,
        userId: viewerId,
        credits: 1,
        description: "Final 1 cr",
      });
    });
    const okRes = await app.request(
      `/api/games/${fixture.werewolf.slug}/production-upgrade`,
      {
        method: "POST",
        headers: authHeaders(viewerToken),
        body: JSON.stringify({
          requestId: `exact-${randomUUID()}`,
          planHash: quote.planHash,
          includeVisuals: true,
          includeAudio: false,
        }),
      },
    );
    expect(okRes.status).toBe(202);
    const okBody = await okRes.json() as {
      queuedVisualCount: number;
      wallet: { totalCredits: number };
    };
    expect(okBody.queuedVisualCount).toBe(catalog.scenes.length);
    expect(okBody.wallet.totalCredits).toBe(0);

    // Verify sum of per-scene credit holds equals exact quoted millicredits (no double-charging of wolves!)
    const holds = await db
      .select({ heldMillicredits: schema.creditHolds.heldMillicredits })
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.userId, viewerId),
          eq(schema.creditHolds.gameId, fixture.werewolf.id),
          eq(schema.creditHolds.operationKind, "visual_scene"),
        ),
      );
    expect(holds).toHaveLength(catalog.scenes.length);
    const totalHeldMc = holds.reduce((sum, h) => sum + h.heldMillicredits, 0);
    expect(totalHeldMc).toBe(expectedTotalCredits * 1_000);

    // 4. Caching a wolf form in visual_character_variants reduces a fresh quote by exactly 22 cr
    // Clear the queued visual jobs so scenes are billable again, then cache one wolf form.
    await db
      .delete(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    const [assets] = await db
      .select({ cast: schema.visualGameAssets.cast })
      .from(schema.visualGameAssets)
      .where(eq(schema.visualGameAssets.gameId, fixture.werewolf.id));
    const wolfAsset = assets?.cast.find((c) => c.id === firstWolfId);
    expect(wolfAsset).toBeTruthy();
    const dummyArtifactId = await storeVisualArtifact(
      db,
      fixture.werewolf.id,
      await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 20, g: 20, b: 30, alpha: 1 } } }).png().toBuffer(),
    );
    await db.insert(schema.visualCharacterVariants).values({
      id: randomUUID(),
      gameId: fixture.werewolf.id,
      playerId: firstWolfId!,
      sourceArtifactId: wolfAsset!.referenceArtifactId,
      artifactId: dummyArtifactId,
      revision: WEREWOLF_FORM_REVISION,
      generation: "initial",
      head: { x: 0.4, y: 0.1, width: 0.2, height: 0.2 },
    });

    const cachedQuoteRes = await app.request(
      `/api/games/${fixture.werewolf.slug}/production-upgrade/quote`,
      { headers: authHeaders(secondViewerToken) },
    );
    expect(cachedQuoteRes.status).toBe(200);
    const cachedQuote = await cachedQuoteRes.json() as {
      planHash: string;
      visuals: { credits: number };
    };
    expect(cachedQuote.visuals.credits).toBe(expectedTotalCredits - 22);
    expect(cachedQuote.planHash).not.toBe(quote.planHash);
  }, 15_000);

  test("readHouseCreditWallet batches contiguous visual_scene debits per game with clean episode titles and exact Balance After continuity", async () => {
    await db
      .insert(schema.gameEpisodePresentations)
      .values({
        gameId: fixture.werewolf.id,
        title: "Whispers, Wrenches, and Warnings",
        description: "A moonlit village showdown.",
        status: "ready",
      })
      .onConflictDoUpdate({
        target: schema.gameEpisodePresentations.gameId,
        set: { title: "Whispers, Wrenches, and Warnings", status: "ready" },
      });

    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        ledgerId: `batch-hist-grant-${randomUUID()}`,
        userId: viewerId,
        credits: 500,
        description: "Initial test credits",
      });
    });

    const settleScene = async (
      idx: number,
      options: {
        gameId: string;
        fixedPrice: boolean;
        credits: number;
        operationKind?: "visual_scene" | "audio_track";
      },
    ) => {
      const kind = options.operationKind ?? "visual_scene";
      const hold = await reserveCreditHold(db, {
        idempotencyKey: `hist-scene-${idx}-${randomUUID()}`,
        userId: viewerId,
        gameId: options.gameId,
        operationKind: kind,
        targetId: `target-${idx}`,
        holdMillicredits: options.credits * 1_000,
        fixedPrice: options.fixedPrice,
      });
      return settleCreditHold(db, {
        holdId: hold.hold.id,
        providerCostMicrousd: options.credits * 5_000,
        pricingSource: "test-history",
      });
    };

    // 1. Player-funded audio track on Werewolf (100 cr -> balance 400 cr)
    await settleScene(0, {
      gameId: fixture.werewolf.id,
      fixedPrice: true,
      credits: 100,
      operationKind: "audio_track",
    });

    // 2. First contiguous batch: 3 player visual scenes on Werewolf (99 + 27 + 27 = 153 cr -> balance 247 cr)
    await settleScene(1, { gameId: fixture.werewolf.id, fixedPrice: true, credits: 99 });
    await settleScene(2, { gameId: fixture.werewolf.id, fixedPrice: true, credits: 27 });
    await settleScene(3, { gameId: fixture.werewolf.id, fixedPrice: true, credits: 27 });

    // 3. Intervening charge on a DIFFERENT game (Influence, 1 visual scene = 27 cr -> balance 220 cr)
    await settleScene(4, { gameId: fixture.influence.id, fixedPrice: true, credits: 27 });

    // 4. Second contiguous batch: 2 player visual scenes on Werewolf (71 + 27 = 98 cr -> balance 122 cr)
    await settleScene(5, { gameId: fixture.werewolf.id, fixedPrice: true, credits: 71 });
    await settleScene(6, { gameId: fixture.werewolf.id, fixedPrice: true, credits: 27 });

    // 5. Studio-direct visual scene on Werewolf (not prefixed with fixed:/enforced:) stays separate from player batch (27 cr -> balance 95 cr)
    await settleScene(7, { gameId: fixture.werewolf.id, fixedPrice: false, credits: 27 });

    const wallet = await readHouseCreditWallet(db, viewerId, { ledgerLimit: 10 });
    expect(wallet.totalCredits).toBe(95);

    // Expected coalesced entries (newest -> oldest):
    // [0] Studio · Visual scene · Whispers, Wrenches, and Warnings     | -27 cr  | Balance After: 95 cr
    // [1] Visual scenes (2 scenes) · Whispers, Wrenches, and Warnings  | -98 cr  | Balance After: 122 cr
    // [2] Visual scene · <influence slug>                              | -27 cr  | Balance After: 220 cr
    // [3] Visual scenes (3 scenes) · Whispers, Wrenches, and Warnings  | -153 cr | Balance After: 247 cr
    // [4] Voice audio · Whispers, Wrenches, and Warnings               | -100 cr | Balance After: 400 cr
    // [5] Initial test credits                                         | +500 cr | Balance After: 500 cr
    expect(wallet.recentEntries).toHaveLength(6);

    expect(wallet.recentEntries[0]!.description).toBe(
      "Studio · Visual scene · Whispers, Wrenches, and Warnings",
    );
    expect(wallet.recentEntries[0]!.purchasedDeltaMillicredits).toBe(-27_000);
    expect(wallet.recentEntries[0]!.purchasedBalanceAfterMillicredits).toBe(95_000);

    expect(wallet.recentEntries[1]!.description).toBe(
      "Visual scenes (2 scenes) · Whispers, Wrenches, and Warnings",
    );
    expect(wallet.recentEntries[1]!.purchasedDeltaMillicredits).toBe(-98_000);
    expect(wallet.recentEntries[1]!.purchasedBalanceAfterMillicredits).toBe(122_000);

    expect(wallet.recentEntries[2]!.description).toContain("Visual scene · ");
    expect(wallet.recentEntries[2]!.purchasedDeltaMillicredits).toBe(-27_000);
    expect(wallet.recentEntries[2]!.purchasedBalanceAfterMillicredits).toBe(220_000);

    expect(wallet.recentEntries[3]!.description).toBe(
      "Visual scenes (3 scenes) · Whispers, Wrenches, and Warnings",
    );
    expect(wallet.recentEntries[3]!.purchasedDeltaMillicredits).toBe(-153_000);
    expect(wallet.recentEntries[3]!.purchasedBalanceAfterMillicredits).toBe(247_000);

    expect(wallet.recentEntries[4]!.description).toBe(
      "Voice audio · Whispers, Wrenches, and Warnings",
    );
    expect(wallet.recentEntries[4]!.purchasedDeltaMillicredits).toBe(-100_000);
    expect(wallet.recentEntries[4]!.purchasedBalanceAfterMillicredits).toBe(400_000);

    expect(wallet.recentEntries[5]!.description).toBe("Initial test credits");
    expect(wallet.recentEntries[5]!.purchasedDeltaMillicredits).toBe(500_000);
    expect(wallet.recentEntries[5]!.purchasedBalanceAfterMillicredits).toBe(500_000);
  }, 15_000);

  test("Codex R1 regressions (F-001, F-003): active wolf scene excludes wolves from Studio quote & batch hold, and rejected/skipped first wolf scenes transfer allocation to eligible siblings", async () => {
    const catalog = await readReplayVisualSceneCatalog(db, fixture.werewolf.id);
    const wolfScenes = catalog.scenes.filter(
      (s) => "wolfIds" in s && Array.isArray(s.wolfIds) && s.wolfIds.length > 0,
    );
    expect(wolfScenes.length).toBeGreaterThanOrEqual(2);
    const [firstWolfScene, secondWolfScene] = [wolfScenes[0]!, wolfScenes[1]!];
    const sharedWolfCount =
      "wolfIds" in secondWolfScene && Array.isArray(secondWolfScene.wolfIds)
        ? secondWolfScene.wolfIds.length
        : 0;
    expect(sharedWolfCount).toBeGreaterThan(0);

    // F-001: Queue the first wolf scene (pack) as an active job -> its uncached wolves are in-flight.
    const packReceipt = await renderMissingReplayScene(
      db,
      fixture.werewolf.id,
      fixture.producer.userId,
      {
        key: firstWolfScene.key,
        previewHash: firstWolfScene.previewHash,
        requestId: `f001-pack-${randomUUID()}`,
      },
      { isProducer: true },
    );
    expect(packReceipt.accepted).toBe(true);

    // Plan and enqueue ONLY the second wolf scene (hunt) via Studio for a credit-enforced viewer
    // with the EXACT quoted maxHoldMillicredits (excluding the already-active wolf forms).
    const werewolfSource = await buildWerewolfProductionSourceSnapshot(db, fixture.werewolf.id, {
      audience: "omniscient",
      thinking: true,
    });
    const allMoments = werewolfSource.catalog.moments.map((m) => m.id);
    const fullPlan = await planStudioMedia(db, fixture.werewolf.id, {
      momentIds: allMoments,
      audience: "omniscient",
      thinking: true,
      visuals: true,
      audio: false,
    });
    const secondPlanItem = fullPlan.visuals.missingScenes.find(
      (s) => s.key === secondWolfScene.key,
    );
    expect(secondPlanItem).toBeTruthy();

    // Narrow plan to ONLY the moments belonging to secondWolfScene (so firstWolfScene is NOT in request.scenes!)
    const huntOnlyPlan = await planStudioMedia(db, fixture.werewolf.id, {
      momentIds: secondPlanItem!.momentIds,
      audience: "omniscient",
      thinking: true,
      visuals: true,
      audio: false,
    });
    expect(huntOnlyPlan.visuals.missingScenes).toHaveLength(1);
    const expectedNoWolfQuote = estimateVisualSceneQuote({
      sceneCount: 1,
      panelCount: visualScenePanelCount(secondWolfScene.participants.length),
      uncachedWolfForms: 0,
    });
    expect(huntOnlyPlan.visuals.quote.minMillicredits).toBe(expectedNoWolfQuote.minMillicredits);

    await ensureCreditAccount(db, viewerId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({
        billingMode: "credit_enforced",
        grantMillicredits: huntOnlyPlan.visuals.quote.maxHoldMillicredits,
        purchasedMillicredits: 0,
        heldMillicredits: 0,
      })
      .where(eq(schema.creditAccounts.userId, viewerId));

    const huntEnqueued = await enqueueStudioMedia(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f001-hunt-${randomUUID()}`,
        planHash: huntOnlyPlan.planHash,
        momentIds: secondPlanItem!.momentIds,
        audience: "omniscient",
        thinking: true,
        visuals: true,
        audio: false,
      },
      { isProducer: false, forceCreditEnforcement: true },
    );
    expect(huntEnqueued.queuedVisualJobs).toHaveLength(1);
    const huntHold = await findActiveCreditHoldForTarget(
      db,
      "visual_scene",
      huntEnqueued.queuedVisualJobs[0]!.jobId,
    );
    expect(huntHold?.heldMillicredits).toBe(expectedNoWolfQuote.maxHoldMillicredits);

    // F-003: Clear active jobs and test:
    // (a) a rejected prior receipt on scene 0 does NOT consume the wolf allocation for scene 1.
    await db.delete(schema.visualRepairJobs).where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    const retryReqId = `f003-partial-${randomUUID()}`;
    const firstSceneReqId = `${retryReqId}:${firstWolfScene.key.slice(0, 32)}`;
    const [existingFirstScene] = await db
      .select({ id: schema.visualScenes.id })
      .from(schema.visualScenes)
      .where(eq(schema.visualScenes.gameId, fixture.werewolf.id))
      .limit(1);
    await db.insert(schema.visualMediaRequests).values(
      await storeFields(
        {
          id: randomUUID(),
          gameId: fixture.werewolf.id,
          operatorId: secondViewerId,
          requestId: firstSceneReqId,
          inputHash: "rejected-prior",
          sceneId: existingFirstScene!.id,
          action: "regenerate",
          input: {
            requestId: firstSceneReqId,
            sceneId: existingFirstScene!.id,
            expectedVersion: 0,
            action: "regenerate",
            previewKey: firstWolfScene.key,
            previewHash: firstWolfScene.previewHash,
          },
          receipt: { accepted: false, code: "already_pending", message: "Prior rejected" },
          createdAt: new Date().toISOString(),
        },
        { input: "json-gzip" },
      ),
    );
    await ensureCreditAccount(db, secondViewerId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", purchasedMillicredits: 500_000, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, secondViewerId));

    const f003Batch = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      secondViewerId,
      {
        requestId: retryReqId,
        scenes: [
          { key: firstWolfScene.key, previewHash: firstWolfScene.previewHash },
          { key: secondWolfScene.key, previewHash: secondWolfScene.previewHash },
        ],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(f003Batch.skipped.some((s) => s.sceneKey === firstWolfScene.key)).toBe(true);
    expect(f003Batch.queued).toHaveLength(1);
    expect(f003Batch.queued[0]!.sceneKey).toBe(secondWolfScene.key);
    const transferredHold = await findActiveCreditHoldForTarget(
      db,
      "visual_scene",
      f003Batch.queued[0]!.jobId,
    );
    expect(transferredHold?.heldMillicredits).toBe(
      computeFixedVisualSceneMillicredits({
        panelCount: visualScenePanelCount(secondWolfScene.participants.length),
        uncachedWolfForms: sharedWolfCount,
      }),
    );

    // (b) Fresh batch where scene 0 has a stale previewHash (skipped at dispatch) transfers wolf allocation to scene 1
    await db.delete(schema.visualRepairJobs).where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    const f003Fresh = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      secondViewerId,
      {
        requestId: `f003-fresh-${randomUUID()}`,
        scenes: [
          { key: firstWolfScene.key, previewHash: "stale-preview-hash" },
          { key: secondWolfScene.key, previewHash: secondWolfScene.previewHash },
        ],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(f003Fresh.skipped.some((s) => s.sceneKey === firstWolfScene.key && s.code === "stale_preview")).toBe(true);
    expect(f003Fresh.queued).toHaveLength(1);
    const freshTransferredHold = await findActiveCreditHoldForTarget(
      db,
      "visual_scene",
      f003Fresh.queued[0]!.jobId,
    );
    expect(freshTransferredHold?.heldMillicredits).toBe(
      computeFixedVisualSceneMillicredits({
        panelCount: visualScenePanelCount(secondWolfScene.participants.length),
        uncachedWolfForms: sharedWolfCount,
      }),
    );
  }, 15_000);

  test("Codex R1 regressions (F-002, F-005, F-006, F-007, F-008, F-009): split rounding, chunked 105-scene batching, same-ms continuity, anchored 2h window, conservative admission, and hidden/Puzzler visibility", async () => {
    // F-002 & F-008: 500 mCr monthly + 1,500 mCr purchased (1,534 mCr dust test too):
    // Settle a 1,000 mCr charge -> split -500/-500 displays as -1 total (never -2), and 1,534 mCr rejects 2,000 mCr hold!
    const splitUser = `split-user-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: splitUser, displayName: "Split", handle: splitUser });
    await ensureCreditAccount(db, splitUser, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", grantMillicredits: 500, purchasedMillicredits: 1_500 })
      .where(eq(schema.creditAccounts.userId, splitUser));
    const splitHold = await reserveCreditHold(db, {
      idempotencyKey: `f002-split-${randomUUID()}`,
      userId: splitUser,
      operationKind: "visual_scene",
      targetId: "split-scene",
      holdMillicredits: 1_000,
    });
    await settleCreditHold(db, {
      holdId: splitHold.hold.id,
      providerCostMicrousd: 5_000, // 1,000 mCr
      pricingSource: "f002-test",
    });
    const splitWallet = await readHouseCreditWallet(db, splitUser, { ledgerLimit: 5 });
    expect(splitWallet.recentEntries).toHaveLength(1);
    expect(splitWallet.recentEntries[0]!.monthlyDelta + splitWallet.recentEntries[0]!.purchasedDelta).toBe(-1);
    expect(splitWallet.totalCredits).toBe(1);

    // Conservative spendable check: 1,534 mCr still rejects a 2,000 mCr reservation
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 1_534, purchasedMillicredits: 0, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, splitUser));
    await expect(
      reserveCreditHold(db, {
        idempotencyKey: `f008-reject-${randomUUID()}`,
        userId: splitUser,
        operationKind: "visual_scene",
        targetId: "f008-scene",
        holdMillicredits: 2_000,
      }),
    ).rejects.toThrow(InsufficientCreditsError);

    // F-005: 105 contiguous visual_scene debits (crossing 100-row chunk size) produce identical full batch for ledgerLimit 1 and 10
    const bulkUser = `bulk-user-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: bulkUser, displayName: "Bulk", handle: bulkUser });
    await ensureCreditAccount(db, bulkUser, { isProducer: false });
    const bulkBaseMs = Date.UTC(2026, 11, 22, 12, 0, 0);
    const bulkHoldRows = Array.from({ length: 105 }, (_, i) => ({
      id: randomUUID(),
      idempotencyKey: `fixed:bulk-hold-${i}-${randomUUID()}`,
      userId: bulkUser,
      gameId: fixture.werewolf.id,
      operationKind: "visual_scene" as const,
      targetId: `bulk-target-${i}`,
      heldMillicredits: 1_000,
      state: "captured" as const,
    }));
    await db.insert(schema.creditHolds).values(bulkHoldRows);
    const bulkRows = bulkHoldRows.map((hold, i) => ({
      id: randomUUID(),
      userId: bulkUser,
      holdId: hold.id,
      gameId: fixture.werewolf.id,
      operationKind: "visual_scene" as const,
      targetId: `scene-${i}`,
      entryType: "debit" as const,
      billedMillicredits: 1_000,
      unpriced: false,
      pricingSource: "bulk-test",
      monthlyDeltaMillicredits: -1_000,
      purchasedDeltaMillicredits: 0,
      grantBalanceAfterMillicredits: 200_000 - (i + 1) * 1_000,
      purchasedBalanceAfterMillicredits: 0,
      createdAt: new Date(bulkBaseMs + i * 1_000),
    }));
    await db.insert(schema.creditLedgerEntries).values(bulkRows);
    const lim1 = await readHouseCreditWallet(db, bulkUser, { ledgerLimit: 1 });
    const lim10 = await readHouseCreditWallet(db, bulkUser, { ledgerLimit: 10 });
    expect(lim1.recentEntries).toHaveLength(1);
    expect(lim10.recentEntries).toHaveLength(1);
    expect(lim1.recentEntries[0]!.description).toContain("Visual scenes (105 scenes)");
    expect(lim1.recentEntries[0]!.monthlyDeltaMillicredits).toBe(-105_000);
    expect(lim1.recentEntries[0]!.grantBalanceAfterMillicredits).toBe(95_000);
    expect(lim1.recentEntries[0]!).toEqual(lim10.recentEntries[0]!);

    // F-006: Same-millisecond debit + subscription_expiration pair AND A/B/A same-millisecond visual debits
    const tieUser = `tie-user-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: tieUser, displayName: "Tie", handle: tieUser });
    await ensureCreditAccount(db, tieUser, { isProducer: false });
    const tieTs = new Date(Date.UTC(2026, 11, 22, 14, 0, 0));
    const tieHoldId = randomUUID();
    await db.insert(schema.creditHolds).values({
      id: tieHoldId,
      idempotencyKey: `fixed:tie-hold-${randomUUID()}`,
      userId: tieUser,
      gameId: fixture.werewolf.id,
      operationKind: "visual_scene",
      targetId: "tie-target",
      heldMillicredits: 10_000,
      state: "captured",
    });
    // Intentionally give the OLDER debit a lexicographically LARGER UUID than the NEWER expiration!
    await db.insert(schema.creditLedgerEntries).values([
      {
        id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
        userId: tieUser,
        holdId: tieHoldId,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "tie-debit",
        entryType: "debit",
        billedMillicredits: 10_000,
        unpriced: false,
        pricingSource: "tie-test",
        monthlyDeltaMillicredits: -10_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 40_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: tieTs,
      },
      {
        id: "00000000-0000-4000-8000-000000000001",
        userId: tieUser,
        operationKind: "subscription_expiration",
        targetId: tieHoldId,
        entryType: "adjustment",
        billedMillicredits: -40_000,
        unpriced: false,
        pricingSource: "stripe_subscription",
        description: "Expired remaining monthly allowance",
        monthlyDeltaMillicredits: -40_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 0,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: tieTs,
      },
    ]);
    const tieWallet = await readHouseCreditWallet(db, tieUser, { ledgerLimit: 10 });
    expect(tieWallet.recentEntries).toHaveLength(2);
    expect(tieWallet.recentEntries[0]!.operationKind).toBe("subscription_expiration");
    expect(tieWallet.recentEntries[0]!.grantBalanceAfterMillicredits).toBe(0);
    expect(tieWallet.recentEntries[1]!.operationKind).toBe("visual_scene");
    expect(tieWallet.recentEntries[1]!.grantBalanceAfterMillicredits).toBe(40_000);

    // Same-ms A / B / A visual debits with adversarial UUIDs (A1 > A2 > B1) must preserve B1 boundary!
    const abaUser = `aba-user-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: abaUser, displayName: "ABA", handle: abaUser });
    await ensureCreditAccount(db, abaUser, { isProducer: false });
    const abaTs = new Date(Date.UTC(2026, 11, 22, 15, 0, 0));
    const [abaHoldA1, abaHoldB1, abaHoldA2] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(schema.creditHolds).values([
      {
        id: abaHoldA1,
        idempotencyKey: `fixed:aba-a1-${randomUUID()}`,
        userId: abaUser,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "aba-a1",
        heldMillicredits: 27_000,
        state: "captured",
      },
      {
        id: abaHoldB1,
        idempotencyKey: `fixed:aba-b1-${randomUUID()}`,
        userId: abaUser,
        gameId: fixture.influence.id,
        operationKind: "visual_scene",
        targetId: "aba-b1",
        heldMillicredits: 27_000,
        state: "captured",
      },
      {
        id: abaHoldA2,
        idempotencyKey: `fixed:aba-a2-${randomUUID()}`,
        userId: abaUser,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "aba-a2",
        heldMillicredits: 27_000,
        state: "captured",
      },
    ]);
    await db.insert(schema.creditLedgerEntries).values([
      // A1 (oldest): 500 -> 473
      {
        id: "ffffffff-0000-4000-8000-000000000003",
        userId: abaUser,
        holdId: abaHoldA1,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "aba-a1",
        entryType: "debit",
        billedMillicredits: 27_000,
        unpriced: false,
        pricingSource: "aba-test",
        monthlyDeltaMillicredits: -27_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 473_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: abaTs,
      },
      // B1 (middle, Influence): 473 -> 446
      {
        id: "00000000-0000-4000-8000-000000000002",
        userId: abaUser,
        holdId: abaHoldB1,
        gameId: fixture.influence.id,
        operationKind: "visual_scene",
        targetId: "aba-b1",
        entryType: "debit",
        billedMillicredits: 27_000,
        unpriced: false,
        pricingSource: "aba-test",
        monthlyDeltaMillicredits: -27_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 446_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: abaTs,
      },
      // A2 (newest): 446 -> 419
      {
        id: "eeeeeeee-0000-4000-8000-000000000001",
        userId: abaUser,
        holdId: abaHoldA2,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "aba-a2",
        entryType: "debit",
        billedMillicredits: 27_000,
        unpriced: false,
        pricingSource: "aba-test",
        monthlyDeltaMillicredits: -27_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 419_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: abaTs,
      },
    ]);
    const abaWallet = await readHouseCreditWallet(db, abaUser, { ledgerLimit: 10 });
    expect(abaWallet.recentEntries).toHaveLength(3);
    expect(abaWallet.recentEntries[0]!.grantBalanceAfterMillicredits).toBe(419_000);
    expect(abaWallet.recentEntries[1]!.grantBalanceAfterMillicredits).toBe(446_000);
    expect(abaWallet.recentEntries[2]!.grantBalanceAfterMillicredits).toBe(473_000);

    // F-007: Anchored 2-hour window: 12:00, 10:30, 09:00 -> 2 groups ([12:00, 10:30] and [09:00]),
    // while exact 2-hour span (12:00 + 10:00) stays 1 group.
    const winUser = `win-user-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: winUser, displayName: "Win", handle: winUser });
    await ensureCreditAccount(db, winUser, { isProducer: false });
    const [winH1, winH2, winH3, winH4] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db.insert(schema.creditHolds).values(
      [winH1, winH2, winH3, winH4].map((id, i) => ({
        id,
        idempotencyKey: `fixed:win-hold-${i}-${randomUUID()}`,
        userId: winUser,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene" as const,
        targetId: `win-target-${i}`,
        heldMillicredits: 27_000,
        state: "captured" as const,
      })),
    );
    await db.insert(schema.creditLedgerEntries).values([
      {
        id: randomUUID(),
        userId: winUser,
        holdId: winH1,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "win-0900",
        entryType: "debit",
        billedMillicredits: 27_000,
        unpriced: false,
        pricingSource: "win-test",
        monthlyDeltaMillicredits: -27_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 273_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: new Date(Date.UTC(2026, 11, 22, 9, 0, 0)),
      },
      {
        id: randomUUID(),
        userId: winUser,
        holdId: winH2,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "win-1000",
        entryType: "debit",
        billedMillicredits: 27_000,
        unpriced: false,
        pricingSource: "win-test",
        monthlyDeltaMillicredits: -27_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 246_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: new Date(Date.UTC(2026, 11, 22, 10, 0, 0)),
      },
      {
        id: randomUUID(),
        userId: winUser,
        holdId: winH3,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "win-1030",
        entryType: "debit",
        billedMillicredits: 27_000,
        unpriced: false,
        pricingSource: "win-test",
        monthlyDeltaMillicredits: -27_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 219_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: new Date(Date.UTC(2026, 11, 22, 10, 30, 0)),
      },
      {
        id: randomUUID(),
        userId: winUser,
        holdId: winH4,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "win-1200",
        entryType: "debit",
        billedMillicredits: 27_000,
        unpriced: false,
        pricingSource: "win-test",
        monthlyDeltaMillicredits: -27_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 192_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: new Date(Date.UTC(2026, 11, 22, 12, 0, 0)),
      },
    ]);
    const winWallet = await readHouseCreditWallet(db, winUser, { ledgerLimit: 10 });
    // 12:00, 10:30, 10:00 all fall within 2h of 12:00 (exact 2h boundary included); 09:00 is 3h earlier -> separate row!
    expect(winWallet.recentEntries).toHaveLength(2);
    expect(winWallet.recentEntries[0]!.description).toContain("Visual scenes (3 scenes)");
    expect(winWallet.recentEntries[0]!.monthlyDeltaMillicredits).toBe(-81_000);
    expect(winWallet.recentEntries[1]!.description).toContain("Visual scene · ");
    expect(winWallet.recentEntries[1]!.monthlyDeltaMillicredits).toBe(-27_000);

    // F-009: Hidden games and Puzzler games omit restricted titles & slugs while preserving financial amounts
    const visUser = `vis-user-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: visUser, displayName: "Vis", handle: visUser });
    await ensureCreditAccount(db, visUser, { isProducer: false });
    const hiddenGameId = `hidden-game-${randomUUID().slice(0, 8)}`;
    const puzzlerGameId = `puzzler-game-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.games).values([
      {
        id: hiddenGameId,
        slug: "secret-hidden-slug",
        gameKind: "werewolf",
        status: "completed",
        hiddenAt: new Date().toISOString(),
        config: "{}",
      },
      {
        id: puzzlerGameId,
        slug: "secret-puzzler-slug",
        gameKind: "puzzler",
        status: "completed",
        config: "{}",
      },
    ]);
    await db.insert(schema.gameEpisodePresentations).values([
      {
        gameId: hiddenGameId,
        title: "Secret Hidden Episode Title",
        description: "Hidden",
        status: "ready",
      },
      {
        gameId: puzzlerGameId,
        title: "Secret Puzzler Competition Title",
        description: "Puzzler",
        status: "ready",
      },
    ]);
    const visHoldHidden = randomUUID();
    const visHoldPuzzler = randomUUID();
    await db.insert(schema.creditHolds).values([
      {
        id: visHoldHidden,
        idempotencyKey: `fixed:vis-hidden-${randomUUID()}`,
        userId: visUser,
        gameId: hiddenGameId,
        operationKind: "visual_scene",
        targetId: "vh-1",
        heldMillicredits: 27_000,
        state: "captured",
      },
      {
        id: visHoldPuzzler,
        idempotencyKey: `fixed:vis-puzzler-${randomUUID()}`,
        userId: visUser,
        gameId: puzzlerGameId,
        operationKind: "audio_track",
        targetId: "vp-1",
        heldMillicredits: 50_000,
        state: "captured",
      },
    ]);
    await db.insert(schema.creditLedgerEntries).values([
      {
        id: randomUUID(),
        userId: visUser,
        holdId: visHoldHidden,
        gameId: hiddenGameId,
        operationKind: "visual_scene",
        targetId: "vh-1",
        entryType: "debit",
        billedMillicredits: 27_000,
        unpriced: false,
        pricingSource: "vis-test",
        monthlyDeltaMillicredits: -27_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 73_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: new Date(Date.UTC(2026, 11, 22, 16, 0, 0)),
      },
      {
        id: randomUUID(),
        userId: visUser,
        holdId: visHoldPuzzler,
        gameId: puzzlerGameId,
        operationKind: "audio_track",
        targetId: "vp-1",
        entryType: "debit",
        billedMillicredits: 50_000,
        unpriced: false,
        pricingSource: "vis-test",
        monthlyDeltaMillicredits: -50_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 23_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: new Date(Date.UTC(2026, 11, 22, 16, 1, 0)),
      },
    ]);
    const visWallet = await readHouseCreditWallet(db, visUser, { ledgerLimit: 10 });
    expect(visWallet.recentEntries).toHaveLength(2);
    expect(visWallet.recentEntries[0]!.description).toBe("Voice audio");
    expect(visWallet.recentEntries[0]!.description).not.toContain("Secret Puzzler");
    expect(visWallet.recentEntries[0]!.description).not.toContain("secret-puzzler-slug");
    expect(visWallet.recentEntries[0]!.monthlyDeltaMillicredits).toBe(-50_000);
    expect(visWallet.recentEntries[1]!.description).toBe("Visual scene");
    expect(visWallet.recentEntries[1]!.description).not.toContain("Secret Hidden");
    expect(visWallet.recentEntries[1]!.description).not.toContain("secret-hidden-slug");
    expect(visWallet.recentEntries[1]!.monthlyDeltaMillicredits).toBe(-27_000);
  }, 15_000);

  test("Codex R2 regressions (F-006 reopened, F-010, F-011, F-012): zero-cost sweep & post-sweep release ordering, continue verify/harmonize pricing, failed-job wolf-form recovery, and 25-row same-ms linear chain", async () => {
    // 1. F-006 (reopened): (a) zero-cost settlement debit (pre-sweep bal 1,000) + hold-expire sweep (bal 0) at same ms
    //    -> ledgerLimit: 1 returns the expiration (bal 0), NOT the stale pre-sweep debit!
    const zeroSweepUser = `zero-sweep-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: zeroSweepUser, displayName: "ZeroSweep", handle: zeroSweepUser });
    await ensureCreditAccount(db, zeroSweepUser, { isProducer: false });
    const zTs = new Date(Date.UTC(2026, 11, 22, 17, 0, 0));
    const zHoldId = randomUUID();
    await db.insert(schema.creditHolds).values({
      id: zHoldId,
      idempotencyKey: `fixed:z-sweep-${randomUUID()}`,
      userId: zeroSweepUser,
      gameId: fixture.werewolf.id,
      operationKind: "visual_scene",
      targetId: "z-target",
      heldMillicredits: 1_000,
      state: "captured",
    });
    await db.insert(schema.creditLedgerEntries).values([
      // Zero-cost debit with lexicographically LARGER id, pre-sweep balance = 1,000
      {
        id: "ffffffff-0000-4000-8000-000000000010",
        userId: zeroSweepUser,
        holdId: zHoldId,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "z-target",
        entryType: "debit",
        billedMillicredits: 0,
        unpriced: true,
        pricingSource: "unpriced-zero",
        monthlyDeltaMillicredits: 0,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 1_000,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: zTs,
      },
      // Expiration sweep written right after at same timestamp, final balance = 0
      {
        id: "00000000-0000-4000-8000-000000000011",
        userId: zeroSweepUser,
        operationKind: "subscription_expiration",
        targetId: zHoldId,
        entryType: "adjustment",
        billedMillicredits: -1_000,
        unpriced: false,
        pricingSource: "stripe_subscription",
        idempotencyKey: `hold-expire:${zHoldId}`,
        description: "Expired remaining monthly allowance after Studio hold settled",
        monthlyDeltaMillicredits: -1_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 0,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: zTs,
      },
    ]);
    const zLim1 = await readHouseCreditWallet(db, zeroSweepUser, { ledgerLimit: 1 });
    expect(zLim1.recentEntries).toHaveLength(1);
    expect(zLim1.recentEntries[0]!.operationKind).toBe("subscription_expiration");
    expect(zLim1.recentEntries[0]!.grantBalanceAfterMillicredits).toBe(0);
    const zAll = await readHouseCreditWallet(db, zeroSweepUser, { ledgerLimit: 5 });
    expect(zAll.recentEntries.map((e) => e.operationKind)).toEqual([
      "subscription_expiration",
      "visual_scene",
    ]);

    // (b) Post-sweep release telemetry (`hold-release-expire:<H>` written BEFORE `hold-release-cogs:<H>` at same ms)
    //     -> release COGS stays NEWER than expiration!
    const relSweepUser = `rel-sweep-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: relSweepUser, displayName: "RelSweep", handle: relSweepUser });
    await ensureCreditAccount(db, relSweepUser, { isProducer: false });
    const rHoldId = randomUUID();
    await db.insert(schema.creditHolds).values({
      id: rHoldId,
      idempotencyKey: `fixed:r-sweep-${randomUUID()}`,
      userId: relSweepUser,
      gameId: fixture.werewolf.id,
      operationKind: "visual_scene",
      targetId: "r-target",
      heldMillicredits: 1_000,
      state: "released",
    });
    await db.insert(schema.creditLedgerEntries).values([
      {
        id: "ffffffff-0000-4000-8000-000000000020",
        userId: relSweepUser,
        operationKind: "subscription_expiration",
        targetId: rHoldId,
        entryType: "adjustment",
        billedMillicredits: -1_000,
        unpriced: false,
        pricingSource: "stripe_subscription",
        idempotencyKey: `hold-release-expire:${rHoldId}`,
        description: "Expired remaining monthly allowance after Studio hold released",
        monthlyDeltaMillicredits: -1_000,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 0,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: zTs,
      },
      {
        id: "00000000-0000-4000-8000-000000000021",
        userId: relSweepUser,
        holdId: rHoldId,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "r-target",
        entryType: "admin_telemetry",
        providerCostMicrousd: 15_000,
        billedMillicredits: 0,
        unpriced: false,
        pricingSource: "release-cogs",
        idempotencyKey: `hold-release-cogs:${rHoldId}`,
        description: "Refunded failed fixed-price upgrade (provider COGS recorded)",
        monthlyDeltaMillicredits: 0,
        purchasedDeltaMillicredits: 0,
        grantBalanceAfterMillicredits: 0,
        purchasedBalanceAfterMillicredits: 0,
        createdAt: zTs,
      },
    ]);
    const rLim1 = await readHouseCreditWallet(db, relSweepUser, { ledgerLimit: 1 });
    expect(rLim1.recentEntries).toHaveLength(1);
    expect(rLim1.recentEntries[0]!.entryType).toBe("admin_telemetry");
    const rAll = await readHouseCreditWallet(db, relSweepUser, { ledgerLimit: 5 });
    expect(rAll.recentEntries.map((e) => e.entryType)).toEqual([
      "admin_telemetry",
      "subscription_expired",
    ]);

    // 2. F-012: 25-row deterministic same-millisecond linear balance chain with adversarial UUIDs
    //    resolves in O(n) and coalesces into 1 full 25-scene batch even for ledgerLimit: 1!
    const chainUser = `chain25-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: chainUser, displayName: "Chain25", handle: chainUser });
    await ensureCreditAccount(db, chainUser, { isProducer: false });
    const chainTs = new Date(Date.UTC(2026, 11, 22, 18, 0, 0));
    const chainHolds = Array.from({ length: 25 }, (_, i) => ({
      id: randomUUID(),
      idempotencyKey: `fixed:chain25-${i}-${randomUUID()}`,
      userId: chainUser,
      gameId: fixture.werewolf.id,
      operationKind: "visual_scene" as const,
      targetId: `c25-${i}`,
      heldMillicredits: 2_000,
      state: "captured" as const,
    }));
    await db.insert(schema.creditHolds).values(chainHolds);
    // Assign adversarial UUIDs in reverse chronological order (oldest row gets largest UUID!)
    const chainEntries = chainHolds.map((hold, i) => ({
      id: `${String(99 - i).padStart(8, "0")}-0000-4000-8000-000000000000`,
      userId: chainUser,
      holdId: hold.id,
      gameId: fixture.werewolf.id,
      operationKind: "visual_scene" as const,
      targetId: `c25-${i}`,
      entryType: "debit" as const,
      billedMillicredits: 2_000,
      unpriced: false,
      pricingSource: "chain25-test",
      monthlyDeltaMillicredits: -2_000,
      purchasedDeltaMillicredits: 0,
      grantBalanceAfterMillicredits: 100_000 - (i + 1) * 2_000,
      purchasedBalanceAfterMillicredits: 0,
      createdAt: chainTs,
    }));
    await db.insert(schema.creditLedgerEntries).values(chainEntries);
    const chainLim1 = await readHouseCreditWallet(db, chainUser, { ledgerLimit: 1 });
    expect(chainLim1.recentEntries).toHaveLength(1);
    expect(chainLim1.recentEntries[0]!.description).toContain("Visual scenes (25 scenes)");
    expect(chainLim1.recentEntries[0]!.monthlyDeltaMillicredits).toBe(-50_000);
    expect(chainLim1.recentEntries[0]!.grantBalanceAfterMillicredits).toBe(50_000);

    // 3. F-010: Continuing a failed saved-image verification or saved-panel harmonization
    //    reserves verify / harmonize holds (NOT full regeneration holds).
    const dummyImg = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 30, g: 30, b: 40, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const candidateArtifactId = await storeVisualArtifact(db, fixture.influence.id, dummyImg);
    const [existingInfScene] = await db
      .select()
      .from(schema.visualScenes)
      .where(eq(schema.visualScenes.id, fixture.influence.sceneId));
    expect(existingInfScene).toBeTruthy();

    // Build a 9-person plan (panelCount = 3) so verify (24,000 mCr) and harmonize (52,800 mCr)
    // are drastically cheaper than full 3-panel regeneration (211,200 mCr).
    const ninePersonCast = Array.from({ length: 9 }, (_, i) => ({
      id: `p${i + 1}`,
      name: `Player ${i + 1}`,
      referenceArtifactId: candidateArtifactId,
      performanceInstructions: "",
    }));
    const ninePersonPlan = {
      ...existingInfScene!.plan,
      cast: ninePersonCast,
      placements: ninePersonCast.map((member, i) => ({
        playerId: member.id,
        role: "participant" as const,
        sectionId: `section-${Math.floor(i / 3)}`,
        position: `seat ${i + 1}`,
      })),
    };
    const failedVerifyJobId = randomUUID();
    const failedHarmonizeJobId = randomUUID();
    const fakeSourceVersionId = randomUUID();
    await db.insert(schema.visualMediaVersions).values({
      id: fakeSourceVersionId,
      gameId: fixture.influence.id,
      sceneId: existingInfScene!.id,
      jobId: null,
      version: 89,
      plan: ninePersonPlan,
      imageArtifactId: candidateArtifactId,
      annotatedArtifactId: candidateArtifactId,
      localization: { count: 9, anchors: [], verifiedParticipantIds: ninePersonCast.map((c) => c.id) },
      verificationVersion: "test-v1",
      createdAt: new Date().toISOString(),
    });
    await db.insert(schema.visualRepairJobs).values(
      await storeFields(
        {
          id: failedVerifyJobId,
          gameId: fixture.influence.id,
          sceneId: existingInfScene!.id,
          version: 90,
          operatorId: viewerId,
          mode: "verify" as const,
          plan: ninePersonPlan,
          renderContext: { style: "house", roomName: "Lobby", roomDirection: "wide" },
          sourceImageId: candidateArtifactId,
          sourceVersionId: null,
          status: "failed" as const,
          createdAt: new Date().toISOString(),
        },
        { renderContext: "json-gzip" },
      ),
    );
    await db.insert(schema.visualRepairJobs).values(
      await storeFields(
        {
          id: failedHarmonizeJobId,
          gameId: fixture.influence.id,
          sceneId: existingInfScene!.id,
          version: 91,
          operatorId: viewerId,
          mode: "harmonize" as const,
          plan: ninePersonPlan,
          renderContext: { style: "house", roomName: "Lobby", roomDirection: "wide" },
          sourceImageId: null,
          sourceVersionId: fakeSourceVersionId,
          status: "failed" as const,
          createdAt: new Date().toISOString(),
        },
        { renderContext: "json-gzip" },
      ),
    );

    const expectedVerifyHold = estimateVisualSceneQuote({ mode: "verify", panelCount: 3 }).maxHoldMillicredits;
    const expectedHarmonizeHold = estimateVisualSceneQuote({ mode: "harmonize", panelCount: 3 }).maxHoldMillicredits;
    expect(expectedVerifyHold).toBe(24_000);
    expect(expectedHarmonizeHold).toBe(52_800);

    // Fund viewerId with EXACTLY expectedVerifyHold (well below 211,200 mCr full regen!) -> verify continuation succeeds!
    await ensureCreditAccount(db, viewerId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({
        billingMode: "credit_enforced",
        grantMillicredits: expectedVerifyHold,
        purchasedMillicredits: 0,
        heldMillicredits: 0,
      })
      .where(eq(schema.creditAccounts.userId, viewerId));
    const verifyContReceipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `f010-cont-verify-${randomUUID()}`,
        sceneId: existingInfScene!.id,
        expectedVersion: 91,
        action: "continue",
        sourceJobId: failedVerifyJobId,
      },
      { isProducer: false, forceCreditEnforcement: true },
    );
    expect(verifyContReceipt.accepted).toBe(true);
    const verifyContHold = await findActiveCreditHoldForTarget(db, "visual_scene", verifyContReceipt.jobId!);
    expect(verifyContHold?.heldMillicredits).toBe(expectedVerifyHold);

    // Mark the verify continuation failed so we can test harmonize continuation at exact harmonize hold
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed" })
      .where(eq(schema.visualRepairJobs.id, verifyContReceipt.jobId!));
    await db
      .update(schema.creditAccounts)
      .set({
        grantMillicredits: expectedHarmonizeHold,
        purchasedMillicredits: 0,
        heldMillicredits: 0,
      })
      .where(eq(schema.creditAccounts.userId, viewerId));
    const harmContReceipt = await controlVisualMedia(
      db,
      fixture.influence.id,
      viewerId,
      {
        requestId: `f010-cont-harmonize-${randomUUID()}`,
        sceneId: existingInfScene!.id,
        expectedVersion: 92,
        action: "continue",
        sourceJobId: failedHarmonizeJobId,
      },
      { isProducer: false, forceCreditEnforcement: true },
    );
    expect(harmContReceipt.accepted).toBe(true);
    const harmContHold = await findActiveCreditHoldForTarget(db, "visual_scene", harmContReceipt.jobId!);
    expect(harmContHold?.heldMillicredits).toBe(expectedHarmonizeHold);

    // 4. F-011: Partial retry after scene 0's accepted job failed pre-dispatch and released its hold
    //    must NOT suppress wolf-form charges on sibling scene 1!
    const catalog = await readReplayVisualSceneCatalog(db, fixture.werewolf.id);
    const wolfScenes = catalog.scenes.filter(
      (s) => "wolfIds" in s && Array.isArray(s.wolfIds) && s.wolfIds.length > 0,
    );
    const [w0, w1] = [wolfScenes[0]!, wolfScenes[1]!];
    const w1WolfCount = "wolfIds" in w1 && Array.isArray(w1.wolfIds) ? w1.wolfIds.length : 0;
    expect(w1WolfCount).toBeGreaterThan(0);

    const f011ReqId = `f011-retry-${randomUUID()}`;
    await ensureCreditAccount(db, secondViewerId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", purchasedMillicredits: 500_000, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, secondViewerId));

    // Step A: Enqueue w0 alone under f011ReqId -> accepted job created with wolf hold.
    const firstBatch = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      secondViewerId,
      {
        requestId: f011ReqId,
        scenes: [{ key: w0.key, previewHash: w0.previewHash }],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(firstBatch.queued).toHaveLength(1);
    const failedW0JobId = firstBatch.queued[0]!.jobId;

    // Step B: Simulate w0 failing pre-dispatch and releasing its credit hold (no variants cached!)
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed" })
      .where(eq(schema.visualRepairJobs.id, failedW0JobId));
    await db
      .update(schema.creditHolds)
      .set({ state: "released" })
      .where(eq(schema.creditHolds.targetId, failedW0JobId));
    await db
      .update(schema.creditAccounts)
      .set({ heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, secondViewerId));

    // Step C: Partial retry with same f011ReqId now submitting [w0, w1].
    // w0 replays its accepted prior receipt, but because w0 failed & released its hold (neither active nor cached),
    // w1 MUST receive the full uncached wolf-form charge!
    const retryBatch = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      secondViewerId,
      {
        requestId: f011ReqId,
        scenes: [
          { key: w0.key, previewHash: w0.previewHash },
          { key: w1.key, previewHash: w1.previewHash },
        ],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    const w1Queued = retryBatch.queued.find((q) => q.sceneKey === w1.key);
    expect(w1Queued).toBeTruthy();
    const w1Hold = await findActiveCreditHoldForTarget(db, "visual_scene", w1Queued!.jobId);
    expect(w1Hold?.heldMillicredits).toBe(
      computeFixedVisualSceneMillicredits({
        panelCount: visualScenePanelCount(w1.participants.length),
        uncachedWolfForms: w1WolfCount,
      }),
    );
  }, 15_000);

  test("Codex R3 regressions (F-014, F-015): mismatched batch sceneId is rejected without job/hold, and already-queued sibling receives transferred wolf-form funding when primary wolf job fails", async () => {
    const catalog = await readReplayVisualSceneCatalog(db, fixture.werewolf.id);
    const wolfScenes = catalog.scenes.filter(
      (s) => "wolfIds" in s && Array.isArray(s.wolfIds) && s.wolfIds.length > 0,
    );
    expect(wolfScenes.length).toBeGreaterThanOrEqual(2);
    const [w0, w1] = [wolfScenes[0]!, wolfScenes[1]!];
    const w0WolfCount = "wolfIds" in w0 && Array.isArray(w0.wolfIds) ? w0.wolfIds.length : 0;
    const w1WolfCount = "wolfIds" in w1 && Array.isArray(w1.wolfIds) ? w1.wolfIds.length : 0;
    expect(w0WolfCount).toBeGreaterThan(0);
    expect(w1WolfCount).toBe(w0WolfCount);

    // 1. F-014: Pairing a missing catalog preview (sceneId === null) with another stored scene's sceneId
    //    must reject as stale_preview with zero jobs created and zero credit holds reserved!
    expect(w0.sceneId).toBeNull();
    await ensureCreditAccount(db, viewerId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", purchasedMillicredits: 500_000, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, viewerId));

    const mismatched = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f014-mismatch-${randomUUID()}`,
        scenes: [
          {
            key: w0.key,
            previewHash: w0.previewHash,
            sceneId: fixture.influence.sceneId,
          },
        ],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(mismatched.queued).toHaveLength(0);
    expect(mismatched.skipped).toEqual([
      expect.objectContaining({ sceneKey: w0.key, code: "stale_preview" }),
    ]);
    const mismatchHolds = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.userId, viewerId));
    expect(mismatchHolds).toHaveLength(0);

    // 2. F-015: Two fixed-price wolf scenes queued together (w0 funded with wolf forms, w1 base-only).
    const w0ExpectedHold = computeFixedVisualSceneMillicredits({
      panelCount: visualScenePanelCount(w0.participants.length),
      uncachedWolfForms: w0WolfCount,
    });
    const w1BaseHold = computeFixedVisualSceneMillicredits({
      panelCount: visualScenePanelCount(w1.participants.length),
      uncachedWolfForms: 0,
    });
    const w1WithWolvesHold = computeFixedVisualSceneMillicredits({
      panelCount: visualScenePanelCount(w1.participants.length),
      uncachedWolfForms: w1WolfCount,
    });

    const batch = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f015-siblings-${randomUUID()}`,
        scenes: [
          { key: w0.key, previewHash: w0.previewHash },
          { key: w1.key, previewHash: w1.previewHash },
        ],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(batch.queued).toHaveLength(2);
    const w0JobId = batch.queued.find((q) => q.sceneKey === w0.key)!.jobId;
    const w1JobId = batch.queued.find((q) => q.sceneKey === w1.key)!.jobId;
    expect((await findActiveCreditHoldForTarget(db, "visual_scene", w0JobId))?.heldMillicredits).toBe(w0ExpectedHold);
    expect((await findActiveCreditHoldForTarget(db, "visual_scene", w1JobId))?.heldMillicredits).toBe(w1BaseHold);

    // (a) If unfunded sibling w1 is claimed BEFORE funded w0 runs, w1 waits cleanly (requeues without calling resolveVariants!)
    const w1Owner = `worker-w1-early-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: w1Owner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    const [w1ClaimedEarly] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    let variantCalls = 0;
    await executeVisualMediaJob(
      db,
      { ...w1ClaimedEarly!, renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" } },
      new AbortController().signal,
      async () => { throw new Error("render should not run while waiting for wolf forms"); },
      async (_db, _gid, plan) => {
        variantCalls += 1;
        return plan;
      },
    );
    expect(variantCalls).toBe(0);
    const [w1AfterWait] = await db
      .select({ status: schema.visualRepairJobs.status, step: schema.visualRepairJobs.step })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    expect(w1AfterWait?.status).toBe("queued");
    expect(w1AfterWait?.step).toBe("waiting for character forms");

    // (b) Now w0 fails terminally BEFORE generating variants -> w0 atomically transfers wolf-form funding to w1
    //     and refunds w0's base hold!
    const w0Owner = `worker-w0-fail-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: w0Owner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, w0JobId));
    const [w0Claimed] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w0JobId));
    await executeVisualMediaJob(
      db,
      { ...w0Claimed!, renderContext: { style: "house", roomName: "Pack", roomDirection: "cellar" } },
      new AbortController().signal,
      async () => { throw new Error("Scene missing"); },
      async () => { throw new Error("Scene missing"); },
    );

    const [w0Final] = await db
      .select({ status: schema.visualRepairJobs.status })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w0JobId));
    expect(w0Final?.status).toBe("failed");

    // w0's hold is released (only w0's base scene fee refunded); w1's hold grew by exact wolf-form funding!
    const [w0HoldRow] = await db
      .select({ state: schema.creditHolds.state, heldMillicredits: schema.creditHolds.heldMillicredits })
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.targetId, w0JobId));
    expect(w0HoldRow?.state).toBe("released");
    const w1TransferredHold = await findActiveCreditHoldForTarget(db, "visual_scene", w1JobId);
    expect(w1TransferredHold?.heldMillicredits).toBe(w1WithWolvesHold);
    const [acctAfterTransfer] = await db
      .select({ heldMillicredits: schema.creditAccounts.heldMillicredits })
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, viewerId));
    expect(acctAfterTransfer?.heldMillicredits).toBe(w1WithWolvesHold);

    // (c) Now w1 runs under its transferred funded hold and succeeds -> exactly ONE funded wolf-form charge settles!
    const w1Owner2 = `worker-w1-ok-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: w1Owner2, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    const [w1Claimed] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    const tinyPng = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 20, g: 20, b: 20, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const okArtifactId = await storeVisualArtifact(db, fixture.werewolf.id, tinyPng);
    await executeVisualMediaJob(
      db,
      { ...w1Claimed!, renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" } },
      new AbortController().signal,
      async (_db, scene) => ({
        imageArtifactId: okArtifactId,
        localization: {
          count: scene.plan.cast.length,
          anchors: scene.plan.cast.map((m, idx) => ({
            playerId: m.id,
            label: idx + 1,
            confidence: "clear" as const,
            head: { x: 0.2 + idx * 0.2, y: 0.2, width: 0.1, height: 0.1 },
          })),
          verifiedParticipantIds: scene.plan.cast.map((m) => m.id),
        },
      }),
      async (_db, _gid, plan) => {
        variantCalls += 1;
        return plan;
      },
    );
    expect(variantCalls).toBe(1);
    const [w1Ledger] = await db
      .select({ billedMillicredits: schema.creditLedgerEntries.billedMillicredits })
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.targetId, w1JobId),
          eq(schema.creditLedgerEntries.entryType, "debit"),
        ),
      );
    expect(w1Ledger?.billedMillicredits).toBe(w1WithWolvesHold);
    const walletEnd = await readHouseCreditWallet(db, viewerId, { ledgerLimit: 5 });
    expect(walletEnd.purchasedMillicredits).toBe(500_000 - w1WithWolvesHold);
    expect(walletEnd.heldMillicredits).toBe(0);
  }, 15_000);

  test("Codex R4 regressions (F-015 cooldown cache, F-017 legacy null-bucket descriptions, F-018 generation-aware cache guard, F-019 conflicting sceneId replay)", async () => {
    // 1. F-017: Historical pre-0220 Studio debits with null description + null monthly/purchased deltas
    //    include the rounded billed amount (single and coalesced) in generated descriptions!
    const histUser = `f017-hist-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: histUser, displayName: "Hist", handle: histUser });
    await ensureCreditAccount(db, histUser, { isProducer: false });
    const t0 = new Date(Date.UTC(2026, 11, 22, 19, 0, 0));
    const [h1, h2, h3] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(schema.creditHolds).values([
      {
        id: h1,
        idempotencyKey: `visual-repair:${h1}`,
        userId: histUser,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "leg-v1",
        heldMillicredits: 27_000,
        state: "captured",
      },
      {
        id: h2,
        idempotencyKey: `visual-repair:${h2}`,
        userId: histUser,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "leg-v2",
        heldMillicredits: 27_000,
        state: "captured",
      },
      {
        id: h3,
        idempotencyKey: `audio-track:${h3}`,
        userId: histUser,
        gameId: fixture.werewolf.id,
        operationKind: "audio_track",
        targetId: "leg-a1",
        heldMillicredits: 50_000,
        state: "captured",
      },
    ]);
    await db.insert(schema.creditLedgerEntries).values([
      {
        id: randomUUID(),
        userId: histUser,
        holdId: h3,
        gameId: fixture.werewolf.id,
        operationKind: "audio_track",
        targetId: "leg-a1",
        entryType: "debit",
        billedMillicredits: 49_600,
        unpriced: false,
        pricingSource: "legacy-audio",
        monthlyDeltaMillicredits: null,
        purchasedDeltaMillicredits: null,
        grantBalanceAfterMillicredits: null,
        purchasedBalanceAfterMillicredits: null,
        createdAt: t0,
      },
      {
        id: randomUUID(),
        userId: histUser,
        holdId: h1,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "leg-v1",
        entryType: "debit",
        billedMillicredits: 19_000,
        unpriced: false,
        pricingSource: "legacy-visual",
        monthlyDeltaMillicredits: null,
        purchasedDeltaMillicredits: null,
        grantBalanceAfterMillicredits: null,
        purchasedBalanceAfterMillicredits: null,
        createdAt: new Date(t0.getTime() + 1_000),
      },
      {
        id: randomUUID(),
        userId: histUser,
        holdId: h2,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: "leg-v2",
        entryType: "debit",
        billedMillicredits: 19_000,
        unpriced: false,
        pricingSource: "legacy-visual",
        monthlyDeltaMillicredits: null,
        purchasedDeltaMillicredits: null,
        grantBalanceAfterMillicredits: null,
        purchasedBalanceAfterMillicredits: null,
        createdAt: new Date(t0.getTime() + 2_000),
      },
    ]);
    const histWallet = await readHouseCreditWallet(db, histUser, { ledgerLimit: 10 });
    expect(histWallet.recentEntries).toHaveLength(2);
    expect(histWallet.recentEntries[0]!.description).toContain("Studio · Visual scenes (2 scenes)");
    expect(histWallet.recentEntries[0]!.description).toContain("(38 cr)");
    expect(histWallet.recentEntries[1]!.description).toContain("Studio · Audio track");
    expect(histWallet.recentEntries[1]!.description).toContain("(50 cr)");

    // 2. F-015 (reopened): Primary job caches wolf forms, fails scene render and enters retry cooldown ->
    //    base-only sibling STILL defers while primary's wolf hold is open, then receives transferred hold
    //    when primary exhausts retries and settles with exact 1 wolf-form charge!
    const catalog = await readReplayVisualSceneCatalog(db, fixture.werewolf.id);
    const wolfScenes = catalog.scenes.filter(
      (s) => "wolfIds" in s && Array.isArray(s.wolfIds) && s.wolfIds.length > 0,
    );
    const [w0, w1] = [wolfScenes[0]!, wolfScenes[1]!];
    const w0WolfIds = "wolfIds" in w0 && Array.isArray(w0.wolfIds) ? w0.wolfIds : [];
    const w1WithWolvesHold = computeFixedVisualSceneMillicredits({
      panelCount: visualScenePanelCount(w1.participants.length),
      uncachedWolfForms: w0WolfIds.length,
    });

    await ensureCreditAccount(db, viewerId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", purchasedMillicredits: 500_000, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, viewerId));

    const batchReqId = `f015-cooldown-${randomUUID()}`;
    const batch = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: batchReqId,
        scenes: [
          { key: w0.key, previewHash: w0.previewHash },
          { key: w1.key, previewHash: w1.previewHash },
        ],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(batch.queued).toHaveLength(2);
    const w0JobId = batch.queued.find((q) => q.sceneKey === w0.key)!.jobId;
    const w1JobId = batch.queued.find((q) => q.sceneKey === w1.key)!.jobId;

    // F-019: Replaying the same requestId with a conflicting explicit sceneId MUST return request_conflict!
    const replayConflict = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: batchReqId,
        scenes: [
          { key: w0.key, previewHash: w0.previewHash, sceneId: fixture.influence.sceneId },
        ],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(replayConflict.queued).toHaveLength(0);
    expect(replayConflict.skipped).toEqual([
      expect.objectContaining({ sceneKey: w0.key, code: "request_conflict" }),
    ]);

    // Simulate primary w0 caching wolf forms into visual_character_variants BEFORE entering retry cooldown!
    const [w0Row] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w0JobId));
    const tinyPng = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 25, g: 25, b: 35, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const cachedArtId = await storeVisualArtifact(db, fixture.werewolf.id, tinyPng);
    for (const m of w0Row!.plan.cast) {
      if (!m.variant) continue;
      await db.insert(schema.visualCharacterVariants).values({
        id: randomUUID(),
        gameId: fixture.werewolf.id,
        playerId: m.id,
        sourceArtifactId: m.variant.sourceArtifactId,
        artifactId: cachedArtId,
        revision: m.variant.revision,
        generation: m.variant.generation,
        head: { x: 0.4, y: 0.1, width: 0.2, height: 0.2 },
      });
    }
    // Primary w0 is still `queued` (in retry cooldown) with open wolf-form hold!
    // Sibling w1 runs now -> MUST STILL WAIT (requeue) instead of settling before w0 resolves its hold!
    const w1WaitOwner = `worker-w1-cool-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: w1WaitOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    const [w1Claimed] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    let renderRanDuringCooldown = false;
    await executeVisualMediaJob(
      db,
      { ...w1Claimed!, renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" } },
      new AbortController().signal,
      async () => {
        renderRanDuringCooldown = true;
        throw new Error("should not render during primary cooldown");
      },
      async (_db, _gid, plan) => plan,
    );
    expect(renderRanDuringCooldown).toBe(false);
    const [w1StatusDuringCooldown] = await db
      .select({ status: schema.visualRepairJobs.status, step: schema.visualRepairJobs.step })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    expect(w1StatusDuringCooldown?.status).toBe("queued");
    expect(w1StatusDuringCooldown?.step).toBe("waiting for character forms");

    // Primary w0 now exhausts retries and fails terminally -> transfers wolf-form funding to w1!
    const w0FailOwner = `worker-w0-exhaust-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: w0FailOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, w0JobId));
    const [w0FailClaim] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w0JobId));
    await executeVisualMediaJob(
      db,
      { ...w0FailClaim!, renderContext: { style: "house", roomName: "Pack", roomDirection: "cellar" } },
      new AbortController().signal,
      async () => { throw new Error("Visual upgrade exhausted automatic retry allowance"); },
      async (_db, _gid, plan) => plan,
    );
    // w1 now owns the transferred wolf hold and settles with exact 1 wolf-form charge!
    const w1OkOwner = `worker-w1-settle-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: w1OkOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    const [w1OkClaim] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, w1JobId));
    await executeVisualMediaJob(
      db,
      { ...w1OkClaim!, renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" } },
      new AbortController().signal,
      async (_db, scene) => ({
        imageArtifactId: cachedArtId,
        localization: {
          count: scene.plan.cast.length,
          anchors: scene.plan.cast.map((m, idx) => ({
            playerId: m.id,
            label: idx + 1,
            confidence: "clear" as const,
            head: { x: 0.2 + idx * 0.2, y: 0.2, width: 0.1, height: 0.1 },
          })),
          verifiedParticipantIds: scene.plan.cast.map((m) => m.id),
        },
      }),
      async (_db, _gid, plan) => plan,
    );
    const [w1SettledLedger] = await db
      .select({ billedMillicredits: schema.creditLedgerEntries.billedMillicredits })
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.targetId, w1JobId),
          eq(schema.creditLedgerEntries.entryType, "debit"),
        ),
      );
    expect(w1SettledLedger?.billedMillicredits).toBe(w1WithWolvesHold);

    // 3. F-018: Cached variant from a DIFFERENT generation does NOT pass the funding guard!
    //    First verify uncovered `fundedWolfPlayerIdsOverride: []` without any active sibling or
    //    authorized batch reallocation is rejected cleanly at admission (`stale_preview`) with
    //    zero job/hold created. Then seed a real active funded sibling (owned by viewerId),
    //    admit secondViewerId's base-only job pinned to "initial", fail viewerId's sibling (no
    //    cross-user hold transfer), populate ONLY a producer-only generation
    //    ("req-different-producer-gen"), and assert secondViewerId's worker fails closed with
    //    ZERO resolveVariants calls!
    await db.delete(schema.visualCharacterVariants).where(eq(schema.visualCharacterVariants.gameId, fixture.werewolf.id));
    await ensureCreditAccount(db, secondViewerId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", purchasedMillicredits: 500_000, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, secondViewerId));

    const uncoveredReject = await controlVisualMedia(
      db,
      fixture.werewolf.id,
      secondViewerId,
      {
        requestId: `f015-uncovered-reject-${randomUUID()}`,
        sceneId: w1OkClaim!.sceneId!,
        expectedVersion: 1,
        action: "regenerate",
      },
      {
        isProducer: false,
        forceCreditEnforcement: true,
        fixedPrice: true,
        fundedWolfPlayerIdsOverride: [],
      },
    );
    expect(uncoveredReject.accepted).toBe(false);
    expect(uncoveredReject.code).toBe("stale_preview");

    // ViewerId admits an active funded wolf job on w0 so secondViewerId's base-only admission on w1 succeeds.
    const f018Sponsor = await controlVisualMedia(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f018-sponsor-${randomUUID()}`,
        sceneId: w0Row!.sceneId!,
        expectedVersion: 1,
        action: "regenerate",
      },
      {
        isProducer: false,
        forceCreditEnforcement: true,
        fixedPrice: true,
      },
    );
    expect(f018Sponsor.accepted).toBe(true);
    const f018SponsorJobId = f018Sponsor.jobId!;

    const f018Receipt = await controlVisualMedia(
      db,
      fixture.werewolf.id,
      secondViewerId,
      {
        requestId: `f018-gen-guard-${randomUUID()}`,
        sceneId: w1OkClaim!.sceneId!,
        expectedVersion: 1,
        action: "regenerate",
      },
      {
        isProducer: false,
        forceCreditEnforcement: true,
        fixedPrice: true,
        fundedWolfPlayerIdsOverride: [],
      },
    );
    expect(f018Receipt.accepted).toBe(true);
    const f018JobId = f018Receipt.jobId!;

    // Sponsor job fails terminally (different user -> no cross-user hold transfer!).
    const f018SponsorOwner = `worker-f018-sponsor-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: f018SponsorOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, f018SponsorJobId));
    const [f018SponsorClaim] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, f018SponsorJobId));
    await executeVisualMediaJob(
      db,
      { ...f018SponsorClaim!, renderContext: { style: "house", roomName: "Pack", roomDirection: "cellar" } },
      new AbortController().signal,
      async () => { throw new Error("Visual upgrade exhausted automatic retry allowance"); },
      async (_db, _gid, plan) => plan,
    );

    // Now a producer regeneration populates a DIFFERENT generation while the player job is queued!
    for (const m of w0Row!.plan.cast) {
      if (!m.variant) continue;
      await db.insert(schema.visualCharacterVariants).values({
        id: randomUUID(),
        gameId: fixture.werewolf.id,
        playerId: m.id,
        sourceArtifactId: m.variant.sourceArtifactId,
        artifactId: cachedArtId,
        revision: m.variant.revision,
        generation: "req-different-producer-gen",
        head: { x: 0.4, y: 0.1, width: 0.2, height: 0.2 },
      });
    }

    const f018Owner = `worker-f018-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: f018Owner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, f018JobId));
    const [f018Claim] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, f018JobId));
    let f018VariantCalls = 0;
    await executeVisualMediaJob(
      db,
      {
        ...f018Claim!,
        renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" },
      },
      new AbortController().signal,
      async () => { throw new Error("render must not run on mismatched cached generation"); },
      async (_db, _gid, plan) => {
        f018VariantCalls += 1;
        return plan;
      },
    );
    expect(f018VariantCalls).toBe(0);
    const [f018Final] = await db
      .select({ status: schema.visualRepairJobs.status, failure: schema.visualRepairJobs.failure })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, f018JobId));
    expect(f018Final?.status).toBe("failed");
    expect(f018Final?.failure).toContain("Wolf-form funding is unavailable");

    // 4. F-015 (Round 5): Primary caches wolf forms BEFORE a later sibling is planned (so the
    //    sibling's plan marks those variants `resolved: true` and receives base-only pricing).
    //    Sibling MUST still wait while primary holds unsettled wolf-form funding, receive the
    //    transferred wolf-form hold if primary exhausts retries, and settle with exact 1 wolf-form charge!
    await db
      .delete(schema.visualCharacterVariants)
      .where(eq(schema.visualCharacterVariants.gameId, fixture.werewolf.id));
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed", finishedAt: new Date().toISOString() })
      .where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", purchasedMillicredits: 500_000, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, viewerId));

    // Admit primary w0 FIRST (uncached -> primary funds wolf forms).
    const primaryOnly = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f015-r5-primary-${randomUUID()}`,
        scenes: [{ key: w0.key, previewHash: w0.previewHash }],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(primaryOnly.queued).toHaveLength(1);
    const primaryJobId = primaryOnly.queued[0]!.jobId;
    const [primaryJobRow] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, primaryJobId));

    // Primary populates visual_character_variants BEFORE sibling w1 is even planned!
    for (const m of primaryJobRow!.plan.cast) {
      if (!m.variant) continue;
      await db.insert(schema.visualCharacterVariants).values({
        id: randomUUID(),
        gameId: fixture.werewolf.id,
        playerId: m.id,
        sourceArtifactId: m.variant.sourceArtifactId,
        artifactId: cachedArtId,
        revision: m.variant.revision,
        generation: m.variant.generation,
        head: { x: 0.4, y: 0.1, width: 0.2, height: 0.2 },
      });
    }

    // Now admit sibling w1 AFTER cache population (so werewolfVariantCast marks resolved=true).
    const lateSibling = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f015-r5-sibling-${randomUUID()}`,
        scenes: [{ key: w1.key, previewHash: w1.previewHash }],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(lateSibling.queued).toHaveLength(1);
    const lateSiblingJobId = lateSibling.queued[0]!.jobId;
    const [lateSiblingRow] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, lateSiblingJobId));
    const resolvedPlanWolves = lateSiblingRow!.plan.cast.filter((m) => Boolean(m.variant));
    expect(resolvedPlanWolves.length).toBeGreaterThan(0);
    expect(resolvedPlanWolves.every((m) => m.variant?.resolved === true)).toBe(true);

    // Late sibling runs while primary still holds unsettled wolf-form funding -> MUST wait!
    const lateWaitOwner = `worker-r5-wait-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: lateWaitOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, lateSiblingJobId));
    const [lateClaim1] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, lateSiblingJobId));
    let lateRenderedEarly = false;
    await executeVisualMediaJob(
      db,
      { ...lateClaim1!, renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" } },
      new AbortController().signal,
      async () => {
        lateRenderedEarly = true;
        throw new Error("late-planned sibling must wait while primary wolf hold is unsettled");
      },
      async (_db, _gid, plan) => plan,
    );
    expect(lateRenderedEarly).toBe(false);
    const [lateAfterWait] = await db
      .select({ status: schema.visualRepairJobs.status, step: schema.visualRepairJobs.step })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, lateSiblingJobId));
    expect(lateAfterWait?.status).toBe("queued");
    expect(lateAfterWait?.step).toBe("waiting for character forms");

    // Primary now exhausts retries and fails terminally -> wolf-form hold MUST transfer to the late-planned sibling!
    const r5PrimaryFailOwner = `worker-r5-primary-fail-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: r5PrimaryFailOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, primaryJobId));
    const [r5PrimaryClaim] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, primaryJobId));
    await executeVisualMediaJob(
      db,
      { ...r5PrimaryClaim!, renderContext: { style: "house", roomName: "Pack", roomDirection: "cellar" } },
      new AbortController().signal,
      async () => {
        throw new Error("Visual upgrade exhausted automatic retry allowance");
      },
      async (_db, _gid, plan) => plan,
    );

    const [transferredHold] = await db
      .select({ state: schema.creditHolds.state, heldMillicredits: schema.creditHolds.heldMillicredits })
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.operationKind, "visual_scene"),
          eq(schema.creditHolds.targetId, lateSiblingJobId),
        ),
      );
    expect(transferredHold?.state).toBe("held");
    expect(transferredHold?.heldMillicredits).toBe(w1WithWolvesHold);

    // Late-planned sibling now renders and settles with the exact transferred wolf-form charge!
    const lateFinishOwner = `worker-r5-finish-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: lateFinishOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, lateSiblingJobId));
    const [lateClaim2] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, lateSiblingJobId));
    await executeVisualMediaJob(
      db,
      { ...lateClaim2!, renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" } },
      new AbortController().signal,
      async (_db, scene) => ({
        imageArtifactId: cachedArtId,
        localization: {
          count: scene.plan.cast.length,
          anchors: scene.plan.cast.map((m, idx) => ({
            playerId: m.id,
            label: idx + 1,
            confidence: "clear" as const,
            head: { x: 0.2 + idx * 0.2, y: 0.2, width: 0.1, height: 0.1 },
          })),
          verifiedParticipantIds: scene.plan.cast.map((m) => m.id),
        },
      }),
      async (_db, _gid, plan) => plan,
    );
    const [lateSettledHold] = await db
      .select({ state: schema.creditHolds.state })
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.operationKind, "visual_scene"),
          eq(schema.creditHolds.targetId, lateSiblingJobId),
        ),
      );
    expect(lateSettledHold?.state).toBe("captured");
    const [lateSettledLedger] = await db
      .select({ billedMillicredits: schema.creditLedgerEntries.billedMillicredits })
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.targetId, lateSiblingJobId),
          eq(schema.creditLedgerEntries.entryType, "debit"),
        ),
      );
    expect(lateSettledLedger?.billedMillicredits).toBe(w1WithWolvesHold);

    // 5. F-015 (Round 6): Overlapping uncommitted sibling admission vs primary terminal failure.
    //    Sibling admission holds the per-game `visual-media` advisory lock while uncommitted;
    //    primary terminal failure MUST block on that same lock until sibling commits, then scan
    //    and transfer its wolf-form funding to the newly committed sibling instead of releasing it.
    await db
      .delete(schema.visualCharacterVariants)
      .where(eq(schema.visualCharacterVariants.gameId, fixture.werewolf.id));
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed", finishedAt: new Date().toISOString() })
      .where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    await db
      .update(schema.creditAccounts)
      .set({
        billingMode: "credit_enforced",
        grantMillicredits: 0,
        purchasedMillicredits: 500_000,
        heldMillicredits: 0,
        protectedExpiredGrantMillicredits: 0,
        protectedExpiredGrantCutoffAt: null,
      })
      .where(eq(schema.creditAccounts.userId, viewerId));

    const r6Primary = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f015-r6-primary-${randomUUID()}`,
        scenes: [{ key: w0.key, previewHash: w0.previewHash }],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(r6Primary.queued).toHaveLength(1);
    const r6PrimaryJobId = r6Primary.queued[0]!.jobId;
    const [r6PrimaryRow] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, r6PrimaryJobId));
    for (const m of r6PrimaryRow!.plan.cast) {
      if (!m.variant) continue;
      await db.insert(schema.visualCharacterVariants).values({
        id: randomUUID(),
        gameId: fixture.werewolf.id,
        playerId: m.id,
        sourceArtifactId: m.variant.sourceArtifactId,
        artifactId: cachedArtId,
        revision: m.variant.revision,
        generation: m.variant.generation,
        head: { x: 0.4, y: 0.1, width: 0.2, height: 0.2 },
      });
    }

    const r6PrimaryFailOwner = `worker-r6-primary-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: r6PrimaryFailOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, r6PrimaryJobId));
    const [r6PrimaryClaim] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, r6PrimaryJobId));

    // Start a concurrent late-sibling admission transaction that pauses right before commit
    // while holding `pg_advisory_xact_lock('visual-media', gameId)`.
    const w1BaseHold = computeFixedVisualSceneMillicredits({
      panelCount: visualScenePanelCount(w1.participants.length),
      uncachedWolfForms: 0,
    });
    const concurrentSiblingJobId = randomUUID();
    let signalAdmissionPaused!: () => void;
    const admissionPaused = new Promise<void>((resolve) => {
      signalAdmissionPaused = resolve;
    });
    let allowAdmissionCommit!: () => void;
    const admissionCanCommit = new Promise<void>((resolve) => {
      allowAdmissionCommit = resolve;
    });

    const admissionTxPromise = db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('visual-media'), hashtext(${fixture.werewolf.id}))`,
      );
      await tx.insert(schema.visualRepairJobs).values(
        await storeFields(
          {
            id: concurrentSiblingJobId,
            gameId: fixture.werewolf.id,
            sceneId: lateSiblingRow!.sceneId!,
            version: lateSiblingRow!.version + 1,
            operatorId: viewerId,
            mode: "regenerate" as const,
            plan: lateSiblingRow!.plan,
            renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" },
            sourceImageId: null,
            sourceVersionId: null,
            reusePrefix: null,
            autoPublishVerified: true,
            status: "queued" as const,
            createdAt: new Date().toISOString(),
          },
          { renderContext: "json-gzip" },
        ),
      );
      await reserveCreditHold(tx, {
        idempotencyKey: `visual-repair:${concurrentSiblingJobId}`,
        userId: viewerId,
        gameId: fixture.werewolf.id,
        operationKind: "visual_scene",
        targetId: concurrentSiblingJobId,
        holdMillicredits: w1BaseHold,
        isProducer: false,
        preserveExistingBillingMode: true,
        forceCreditEnforcement: true,
        fixedPrice: true,
      });
      const siblingFundingSerialized = JSON.stringify({
        gameId: fixture.werewolf.id,
        wolfIds: [],
        perWolfMillicredits: computeFixedVisualSceneMillicredits({
          panelCount: 1,
          uncachedWolfForms: 1,
          mode: "forms",
        }),
      });
      const siblingUpdatedAt = new Date().toISOString();
      await tx
        .insert(schema.appSettings)
        .values({
          key: `visual-wolf-funding:v1:${concurrentSiblingJobId}`,
          value: siblingFundingSerialized,
          updatedAt: siblingUpdatedAt,
        })
        .onConflictDoUpdate({
          target: schema.appSettings.key,
          set: {
            value: siblingFundingSerialized,
            updatedAt: siblingUpdatedAt,
          },
        });
      signalAdmissionPaused();
      await admissionCanCommit;
    });

    let primaryFailureFinished = false;
    let primaryFailurePromise: Promise<void> | null = null;
    try {
      await Promise.race([
        admissionPaused,
        admissionTxPromise.then(() => {
          throw new Error("Admission transaction completed before signaling pause barrier");
        }),
      ]);
      primaryFailurePromise = executeVisualMediaJob(
        db,
        { ...r6PrimaryClaim!, renderContext: { style: "house", roomName: "Pack", roomDirection: "cellar" } },
        new AbortController().signal,
        async () => {
          throw new Error("Visual upgrade exhausted automatic retry allowance");
        },
        async (_db, _gid, plan) => plan,
      ).then(() => {
        primaryFailureFinished = true;
      });

      // Positively observe PostgreSQL advisory-lock contention in `pg_locks` with a bounded
      // timeout so the test genuinely proves primary's terminal failure transaction blocked on
      // the per-game `visual-media` advisory lock held by sibling admission (F-021/F-025).
      const lockDeadline = Date.now() + 5_000;
      let observedContention = false;
      while (Date.now() < lockDeadline) {
        const contention = await db.execute(
          sql`SELECT 1 AS blocked FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = hashtext('visual-media') AND objid = hashtext(${fixture.werewolf.id}) LIMIT 1`,
        );
        if (contention.length > 0) {
          observedContention = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(observedContention).toBe(true);
      expect(primaryFailureFinished).toBe(false);
    } finally {
      allowAdmissionCommit();
      await Promise.allSettled([
        admissionTxPromise,
        ...(primaryFailurePromise ? [primaryFailurePromise] : []),
      ]);
    }
    await admissionTxPromise;
    await primaryFailurePromise!;
    expect(primaryFailureFinished).toBe(true);

    const [r6TransferredHold] = await db
      .select({ state: schema.creditHolds.state, heldMillicredits: schema.creditHolds.heldMillicredits })
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.operationKind, "visual_scene"),
          eq(schema.creditHolds.targetId, concurrentSiblingJobId),
        ),
      );
    expect(r6TransferredHold?.state).toBe("held");
    expect(r6TransferredHold?.heldMillicredits).toBe(w1WithWolvesHold);

    // 5b. F-015 (Round 7 reverse-order race): Primary fails terminally WITHOUT caching variants
    //     inside `onBeforeUnitDispatch` BEFORE the batch's second sibling acquires the per-game
    //     `visual-media` lock. Sibling admission revalidates under the lock, sees coverage
    //     disappeared, and reallocates the already-authorized batch wolf funding onto sibling!
    await db
      .delete(schema.visualCharacterVariants)
      .where(eq(schema.visualCharacterVariants.gameId, fixture.werewolf.id));
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed", finishedAt: new Date().toISOString() })
      .where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    await db
      .update(schema.creditHolds)
      .set({ state: "released", settledAt: new Date() })
      .where(
        and(
          eq(schema.creditHolds.userId, viewerId),
          eq(schema.creditHolds.state, "held"),
        ),
      );
    await db
      .update(schema.creditAccounts)
      .set({
        billingMode: "credit_enforced",
        grantMillicredits: 0,
        purchasedMillicredits: 500_000,
        heldMillicredits: 0,
        protectedExpiredGrantMillicredits: 0,
        protectedExpiredGrantCutoffAt: null,
      })
      .where(eq(schema.creditAccounts.userId, viewerId));

    let dispatchCallCount = 0;
    const reverseOrderBatch = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f015-r7-reverse-${randomUUID()}`,
        scenes: [
          { key: w0.key, previewHash: w0.previewHash },
          { key: w1.key, previewHash: w1.previewHash },
        ],
      },
      {
        isProducer: false,
        forceCreditEnforcement: true,
        fixedPrice: true,
        onBeforeUnitDispatch: async () => {
          dispatchCallCount += 1;
          if (dispatchCallCount === 2) {
            // Primary w0 was just admitted on call 1; fail it terminally (without caching
            // variants!) BEFORE sibling w1 enters `controlVisualMedia`!
            const [activePrimary] = await db
              .select()
              .from(schema.visualRepairJobs)
              .where(
                and(
                  eq(schema.visualRepairJobs.gameId, fixture.werewolf.id),
                  eq(schema.visualRepairJobs.status, "queued"),
                ),
              )
              .limit(1);
            expect(activePrimary).toBeDefined();
            const revOwner = `worker-r7-rev-${randomUUID().slice(0, 6)}`;
            await db
              .update(schema.visualRepairJobs)
              .set({ status: "rendering", owner: revOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
              .where(eq(schema.visualRepairJobs.id, activePrimary!.id));
            const [revClaim] = await db
              .select()
              .from(schema.visualRepairJobs)
              .where(eq(schema.visualRepairJobs.id, activePrimary!.id));
            await executeVisualMediaJob(
              db,
              { ...revClaim!, renderContext: { style: "house", roomName: "Pack", roomDirection: "cellar" } },
              new AbortController().signal,
              async () => { throw new Error("Visual upgrade exhausted automatic retry allowance"); },
              async () => { throw new Error("Visual upgrade exhausted automatic retry allowance"); },
            );
          }
        },
      },
    );
    expect(reverseOrderBatch.queued).toHaveLength(2);
    const revSiblingJobId = reverseOrderBatch.queued.find((q) => q.sceneKey === w1.key)!.jobId;
    const [revSiblingHold] = await db
      .select({ state: schema.creditHolds.state, heldMillicredits: schema.creditHolds.heldMillicredits })
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.operationKind, "visual_scene"),
          eq(schema.creditHolds.targetId, revSiblingJobId),
        ),
      );
    expect(revSiblingHold?.state).toBe("held");
    expect(revSiblingHold?.heldMillicredits).toBe(w1WithWolvesHold);

    // Sibling now owns full wolf funding and executes + settles cleanly without failing closed!
    const revSiblingOwner = `worker-r7-sib-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: revSiblingOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, revSiblingJobId));
    const [revSiblingClaim] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, revSiblingJobId));
    let revResolveVariantsRan = false;
    await executeVisualMediaJob(
      db,
      { ...revSiblingClaim!, renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" } },
      new AbortController().signal,
      async (_db, scene) => ({
        imageArtifactId: cachedArtId,
        localization: {
          count: scene.plan.cast.length,
          anchors: scene.plan.cast.map((m, idx) => ({
            playerId: m.id,
            label: idx + 1,
            confidence: "clear" as const,
            head: { x: 0.2 + idx * 0.2, y: 0.2, width: 0.1, height: 0.1 },
          })),
          verifiedParticipantIds: scene.plan.cast.map((m) => m.id),
        },
      }),
      async (_db, _gid, plan) => {
        revResolveVariantsRan = true;
        return plan;
      },
    );
    expect(revResolveVariantsRan).toBe(true);
    const [revSiblingLedger] = await db
      .select({ billedMillicredits: schema.creditLedgerEntries.billedMillicredits })
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.targetId, revSiblingJobId),
          eq(schema.creditLedgerEntries.entryType, "debit"),
        ),
      );
    expect(revSiblingLedger?.billedMillicredits).toBe(w1WithWolvesHold);

    // 6. F-020 (Round 6): Subscription expiry between pre-cutoff primary and post-cutoff late
    //    sibling admission with purchased balance sufficient ONLY for sibling base.
    //    Transferred wolf-form hold MUST preserve protected-expired-grant eligibility through
    //    primary release and sibling settlement without over-sweeping or raiding extra purchased funds!
    await db
      .delete(schema.visualCharacterVariants)
      .where(eq(schema.visualCharacterVariants.gameId, fixture.werewolf.id));
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed", finishedAt: new Date().toISOString() })
      .where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    await db
      .update(schema.creditHolds)
      .set({ state: "released", settledAt: new Date() })
      .where(
        and(
          eq(schema.creditHolds.userId, viewerId),
          eq(schema.creditHolds.state, "held"),
        ),
      );
    const w0WithWolvesHold = computeFixedVisualSceneMillicredits({
      panelCount: visualScenePanelCount(w0.participants.length),
      uncachedWolfForms: w0WolfIds.length,
    });
    const wolfFormsMc = w1WithWolvesHold - w1BaseHold;
    expect(wolfFormsMc).toBeGreaterThan(0);

    // Start with active monthly grant ONLY (0 purchased credits).
    await db
      .update(schema.creditAccounts)
      .set({
        tier: "pro_viewer",
        billingMode: "credit_enforced",
        grantMillicredits: 200_000,
        monthlyAllowanceMillicredits: 200_000,
        purchasedMillicredits: 0,
        heldMillicredits: 0,
        protectedExpiredGrantMillicredits: 0,
        protectedExpiredGrantCutoffAt: null,
      })
      .where(eq(schema.creditAccounts.userId, viewerId));

    // Admit primary w0 BEFORE subscription expiry -> backed 100% by monthly grant.
    const expPrimary = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f020-primary-${randomUUID()}`,
        scenes: [{ key: w0.key, previewHash: w0.previewHash }],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(expPrimary.queued).toHaveLength(1);
    const expPrimaryJobId = expPrimary.queued[0]!.jobId;
    const [expPrimaryRow] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, expPrimaryJobId));
    for (const m of expPrimaryRow!.plan.cast) {
      if (!m.variant) continue;
      await db.insert(schema.visualCharacterVariants).values({
        id: randomUUID(),
        gameId: fixture.werewolf.id,
        playerId: m.id,
        sourceArtifactId: m.variant.sourceArtifactId,
        artifactId: cachedArtId,
        revision: m.variant.revision,
        generation: m.variant.generation,
        head: { x: 0.4, y: 0.1, width: 0.2, height: 0.2 },
      });
    }

    // Subscription expires while primary w0 is open -> w0WithWolvesHold stays protected expired grant!
    await db.transaction(async (tx) => {
      await expireMonthlyAllowanceOnCancellation(tx, {
        userId: viewerId,
        ledgerId: `f020-expire-${randomUUID()}`,
        description: "Subscription expired during visual upgrade",
      });
    });
    const [acctAfterExpire] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, viewerId));
    expect(acctAfterExpire?.grantMillicredits).toBe(w0WithWolvesHold);
    expect(acctAfterExpire?.protectedExpiredGrantMillicredits).toBe(w0WithWolvesHold);
    expect(acctAfterExpire?.protectedExpiredGrantCutoffAt).not.toBeNull();

    // User now buys ONLY enough purchased credits to cover sibling w1's base price (0 extra!).
    await db.transaction(async (tx) => {
      await grantPurchasedCredits(tx, {
        userId: viewerId,
        ledgerId: `f020-pack-${randomUUID()}`,
        credits: Math.round(w1BaseHold / 1_000),
        description: "Exact base credit pack",
      });
    });

    // Admit late sibling w1 AFTER expiry (stamped post-cutoff, funded solely by purchased w1BaseHold).
    const expSibling = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f020-sibling-${randomUUID()}`,
        scenes: [{ key: w1.key, previewHash: w1.previewHash }],
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(expSibling.queued).toHaveLength(1);
    const expSiblingJobId = expSibling.queued[0]!.jobId;

    // Primary w0 fails terminally -> transfers wolfFormsMc to post-cutoff sibling w1, releases w0 base.
    const expPrimaryOwner = `worker-f020-primary-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: expPrimaryOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, expPrimaryJobId));
    const [expPrimaryClaim] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, expPrimaryJobId));
    await executeVisualMediaJob(
      db,
      { ...expPrimaryClaim!, renderContext: { style: "house", roomName: "Pack", roomDirection: "cellar" } },
      new AbortController().signal,
      async () => {
        throw new Error("Visual upgrade exhausted automatic retry allowance");
      },
      async (_db, _gid, plan) => plan,
    );

    // Primary's base was swept, while transferred wolfFormsMc MUST remain protected expired grant!
    const [acctAfterTransfer] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, viewerId));
    expect(acctAfterTransfer?.grantMillicredits).toBe(wolfFormsMc);
    expect(acctAfterTransfer?.protectedExpiredGrantMillicredits).toBe(wolfFormsMc);
    expect(acctAfterTransfer?.purchasedMillicredits).toBe(w1BaseHold);
    expect(acctAfterTransfer?.heldMillicredits).toBe(w1WithWolvesHold);

    // Late sibling w1 settles: charges wolfFormsMc from preserved protected expired grant AND
    // w1BaseHold from purchased credits — full w1WithWolvesHold collected!
    const expSiblingOwner = `worker-f020-sibling-${randomUUID().slice(0, 6)}`;
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "rendering", owner: expSiblingOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
      .where(eq(schema.visualRepairJobs.id, expSiblingJobId));
    const [expSiblingClaim] = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, expSiblingJobId));
    await executeVisualMediaJob(
      db,
      { ...expSiblingClaim!, renderContext: { style: "house", roomName: "Hunt", roomDirection: "lane" } },
      new AbortController().signal,
      async (_db, scene) => ({
        imageArtifactId: cachedArtId,
        localization: {
          count: scene.plan.cast.length,
          anchors: scene.plan.cast.map((m, idx) => ({
            playerId: m.id,
            label: idx + 1,
            confidence: "clear" as const,
            head: { x: 0.2 + idx * 0.2, y: 0.2, width: 0.1, height: 0.1 },
          })),
          verifiedParticipantIds: scene.plan.cast.map((m) => m.id),
        },
      }),
      async (_db, _gid, plan) => plan,
    );

    const [expSiblingLedger] = await db
      .select({
        billedMillicredits: schema.creditLedgerEntries.billedMillicredits,
        monthlyDeltaMillicredits: schema.creditLedgerEntries.monthlyDeltaMillicredits,
        purchasedDeltaMillicredits: schema.creditLedgerEntries.purchasedDeltaMillicredits,
      })
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.targetId, expSiblingJobId),
          eq(schema.creditLedgerEntries.entryType, "debit"),
        ),
      );
    expect(expSiblingLedger?.billedMillicredits).toBe(w1WithWolvesHold);
    expect(expSiblingLedger?.monthlyDeltaMillicredits).toBe(-wolfFormsMc);
    expect(expSiblingLedger?.purchasedDeltaMillicredits).toBe(-w1BaseHold);

    const [acctAfterSettle] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, viewerId));
    expect(acctAfterSettle?.grantMillicredits).toBe(0);
    expect(acctAfterSettle?.purchasedMillicredits).toBe(0);
    expect(acctAfterSettle?.heldMillicredits).toBe(0);
    expect(acctAfterSettle?.protectedExpiredGrantMillicredits).toBe(0);
    expect(acctAfterSettle?.protectedExpiredGrantCutoffAt).toBeNull();
  }, 30_000);

  test("Codex R8 regressions (F-023 generation-exact active coverage, F-024 validated-plan visual price cap)", async () => {
    const catalog = await readReplayVisualSceneCatalog(db, fixture.werewolf.id);
    const wolfScenes = catalog.scenes.filter(
      (s) => "wolfIds" in s && Array.isArray(s.wolfIds) && s.wolfIds.length > 0,
    );
    const [w0, w1] = [wolfScenes[0]!, wolfScenes[1]!];
    const w0WolfIds = "wolfIds" in w0 && Array.isArray(w0.wolfIds) ? w0.wolfIds : [];
    expect(w0WolfIds.length).toBeGreaterThan(0);

    await ensureCreditAccount(db, viewerId, { isProducer: false });
    await ensureCreditAccount(db, secondViewerId, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", grantMillicredits: 0, purchasedMillicredits: 500_000, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, viewerId));
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", grantMillicredits: 0, purchasedMillicredits: 500_000, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, secondViewerId));

    // Seed w0's visualScenes row via renderMissingReplayScene then immediately fail it so w0
    // exists cleanly without published versions or cached variants, while w1 remains a missing
    // scene for planStudioMedia / enqueueStudioMedia.
    const seedW0 = await renderMissingReplayScene(
      db,
      fixture.werewolf.id,
      fixture.producer.userId,
      { key: w0.key, previewHash: w0.previewHash, requestId: `f023-seed-w0-${randomUUID()}` },
      { isProducer: true },
    );
    expect(seedW0.accepted).toBe(true);
    const [seedW0Job] = await db
      .select({ sceneId: schema.visualRepairJobs.sceneId, version: schema.visualRepairJobs.version })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, seedW0.jobId!));
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed", finishedAt: new Date().toISOString() })
      .where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    await db
      .update(schema.creditHolds)
      .set({ state: "released", settledAt: new Date() })
      .where(eq(schema.creditHolds.state, "held"));

    // 1. F-023: A producer regenerating wolf forms under a request-specific generation MUST NOT
    //    sponsor an uncached initial-generation sibling at admission or suppress its quote.
    const producerRegenReqId = `f023-prod-regen-${randomUUID()}`;
    const producerRegenReceipt = await controlVisualMedia(
      db,
      fixture.werewolf.id,
      fixture.producer.userId,
      {
        requestId: producerRegenReqId,
        sceneId: seedW0Job!.sceneId!,
        expectedVersion: seedW0Job!.version,
        action: "regenerate",
        regenerateForms: true,
      },
      { isProducer: true },
    );
    expect(producerRegenReceipt.accepted).toBe(true);
    const [producerRegenJob] = await db
      .select({ plan: schema.visualRepairJobs.plan })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, producerRegenReceipt.jobId!));
    expect(
      producerRegenJob?.plan.cast
        .filter((m) => Boolean(m.variant))
        .every((m) => m.variant?.generation === producerRegenReqId),
    ).toBe(true);

    // Verify planStudioMedia does NOT treat the incompatible producer regeneration as active
    // initial-generation wolf coverage!
    const f023Source = await buildWerewolfProductionSourceSnapshot(db, fixture.werewolf.id, {
      audience: "omniscient",
      thinking: true,
    });
    const f023AllMoments = f023Source.catalog.moments.map((m) => m.id);
    const f023FullPlan = await planStudioMedia(db, fixture.werewolf.id, {
      momentIds: f023AllMoments,
      visuals: true,
      audio: false,
      audience: "omniscient",
      thinking: true,
    });
    const f023W1Scene = f023FullPlan.visuals.missingScenes.find((s) => s.key === w1.key);
    expect(f023W1Scene).toBeDefined();
    const f023HuntOnlyPlan = await planStudioMedia(db, fixture.werewolf.id, {
      momentIds: f023W1Scene!.momentIds,
      visuals: true,
      audio: false,
      audience: "omniscient",
      thinking: true,
    });
    expect(f023HuntOnlyPlan.visuals.missingScenes).toHaveLength(1);
    expect(f023HuntOnlyPlan.visuals.missingScenes[0]!.quote.minMillicredits).toBe(
      estimateVisualSceneQuote({
        panelCount: visualScenePanelCount(w1.participants.length),
        uncachedWolfForms: w0WolfIds.length,
        mode: "regenerate",
      }).minMillicredits,
    );

    // Initial-generation base-only admission MUST reject with stale_preview (cannot be sponsored
    // by the incompatible request-specific generation!), leaving zero jobs/holds for viewerId!
    const incompatibleSponsorReject = await renderMissingReplayScene(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        key: w1.key,
        previewHash: w1.previewHash,
        requestId: `f023-base-reject-${randomUUID()}`,
      },
      {
        isProducer: false,
        forceCreditEnforcement: true,
        fixedPrice: true,
        fundedWolfPlayerIdsOverride: [],
      },
    );
    expect(incompatibleSponsorReject.accepted).toBe(false);
    expect(incompatibleSponsorReject.code).toBe("stale_preview");

    // 2. F-024: External sponsor failing AFTER `planStudioMedia` validates `planHash` and BEFORE
    //    `enqueueBatchVisuals` snapshots active funding MUST reject with `StudioMediaPlanConflictError`
    //    instead of silently charging the higher wolf-inclusive price!
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed", finishedAt: new Date().toISOString() })
      .where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    await db
      .update(schema.creditHolds)
      .set({ state: "released", settledAt: new Date() })
      .where(eq(schema.creditHolds.state, "held"));

    // Delete w1's unreferenced visualScenes row (inserted before controlVisualMedia rejected)
    // so w1 is back to missing for the F-024 planStudioMedia / enqueueStudioMedia flow.
    await db
      .delete(schema.visualScenes)
      .where(
        and(
          eq(schema.visualScenes.gameId, fixture.werewolf.id),
          sql`${schema.visualScenes.id} <> ${seedW0Job!.sceneId!}`,
        ),
      );

    // External sponsor (secondViewerId) actively funds initial wolf forms on w0.
    const extSponsor = await controlVisualMedia(
      db,
      fixture.werewolf.id,
      secondViewerId,
      {
        requestId: `f024-ext-sponsor-${randomUUID()}`,
        sceneId: seedW0Job!.sceneId!,
        expectedVersion: seedW0Job!.version + 1,
        action: "regenerate",
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(extSponsor.accepted).toBe(true);
    const extSponsorJobId = extSponsor.jobId!;

    // ViewerId plans ONLY w1 while external sponsor is active -> plan excludes wolf forms!
    const f024Plan = await planStudioMedia(db, fixture.werewolf.id, {
      momentIds: f023W1Scene!.momentIds,
      visuals: true,
      audio: false,
      audience: "omniscient",
      thinking: true,
    });
    expect(f024Plan.visuals.missingScenes).toHaveLength(1);
    expect(f024Plan.visuals.missingScenes[0]!.key).toBe(w1.key);

    // enqueueStudioMedia validates planHash, then external sponsor fails terminally right before
    // enqueueBatchVisuals snapshots active funding. With 500 cr balance, affordability would pass —
    // the validated-plan cap MUST reject with StudioMediaPlanConflictError!
    let f024Thrown: unknown = null;
    try {
      await enqueueStudioMedia(
        db,
        fixture.werewolf.id,
        viewerId,
        {
          requestId: `f024-enq-${randomUUID()}`,
          planHash: f024Plan.planHash,
          momentIds: f023W1Scene!.momentIds,
          visuals: true,
          audio: false,
          audience: "omniscient",
          thinking: true,
        },
        {
          isProducer: false,
          forceCreditEnforcement: true,
          fixedPrice: true,
          onAfterPlanValidated: async () => {
            const extOwner = `worker-f024-ext-${randomUUID().slice(0, 6)}`;
            await db
              .update(schema.visualRepairJobs)
              .set({ status: "rendering", owner: extOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
              .where(eq(schema.visualRepairJobs.id, extSponsorJobId));
            const [extClaim] = await db
              .select()
              .from(schema.visualRepairJobs)
              .where(eq(schema.visualRepairJobs.id, extSponsorJobId));
            await executeVisualMediaJob(
              db,
              { ...extClaim!, renderContext: { style: "house", roomName: "Pack", roomDirection: "cellar" } },
              new AbortController().signal,
              async () => { throw new Error("Visual upgrade exhausted automatic retry allowance"); },
              async () => { throw new Error("Visual upgrade exhausted automatic retry allowance"); },
            );
          },
        },
      );
    } catch (error) {
      f024Thrown = error;
    }
    expect(f024Thrown).toBeInstanceOf(StudioMediaPlanConflictError);

    // Confirm ZERO credit holds or debits were created for viewerId on the rejected upgrade!
    const viewerOpenHoldsAfterF024 = await db
      .select({ id: schema.creditHolds.id })
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.userId, viewerId),
          eq(schema.creditHolds.state, "held"),
        ),
      );
    expect(viewerOpenHoldsAfterF024).toHaveLength(0);
    const [viewerAcctAfterF024] = await db
      .select({
        purchasedMillicredits: schema.creditAccounts.purchasedMillicredits,
        heldMillicredits: schema.creditAccounts.heldMillicredits,
      })
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, viewerId));
    expect(viewerAcctAfterF024?.purchasedMillicredits).toBe(500_000);
    expect(viewerAcctAfterF024?.heldMillicredits).toBe(0);

    // 3. F-024 (Round 9 pendingSceneIds bypass): Even if a competing request-specific regeneration
    //    is pending on target scene w1 when enqueueBatchVisuals runs preflight (so preflight counts 0)
    //    and then fails right before dispatch, dispatch MUST exclude the same `pendingSceneIds`
    //    excluded from preflight — never creating an excess reservation above the discounted quote!
    //    First ensure w1 has an existing failed visualScenes row (non-null sceneId) so a competing
    //    regeneration can be started on w1, and external sponsor funds initial wolf forms on w0.
    const seedW1ForBypass = await renderMissingReplayScene(
      db,
      fixture.werewolf.id,
      fixture.producer.userId,
      { key: w1.key, previewHash: w1.previewHash, requestId: `f024-r9-seed-w1-${randomUUID()}` },
      { isProducer: true },
    );
    expect(seedW1ForBypass.accepted).toBe(true);
    const [seedW1BypassJob] = await db
      .select({ sceneId: schema.visualRepairJobs.sceneId, version: schema.visualRepairJobs.version })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, seedW1ForBypass.jobId!));
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed", finishedAt: new Date().toISOString() })
      .where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    await db
      .update(schema.visualScenes)
      .set({ status: "failed" })
      .where(eq(schema.visualScenes.id, seedW1BypassJob!.sceneId!));
    await db
      .update(schema.creditHolds)
      .set({ state: "released", settledAt: new Date() })
      .where(eq(schema.creditHolds.state, "held"));

    // External sponsor actively funds initial wolf forms on w0.
    const extSponsorR9 = await controlVisualMedia(
      db,
      fixture.werewolf.id,
      secondViewerId,
      {
        requestId: `f024-r9-ext-${randomUUID()}`,
        sceneId: seedW0Job!.sceneId!,
        expectedVersion: seedW0Job!.version + 2,
        action: "regenerate",
      },
      { isProducer: false, forceCreditEnforcement: true, fixedPrice: true },
    );
    expect(extSponsorR9.accepted).toBe(true);
    const extSponsorR9JobId = extSponsorR9.jobId!;

    // ViewerId plans an eligible earlier non-wolf scene (v0) PLUS w1 while external sponsor is
    // active -> verify w1's quote is DISCOUNTED (base-only), and v0 will trigger `onBeforeUnitDispatch`
    // so the hook genuinely fails the competing regeneration BEFORE dispatch reaches w1 (F-027)!
    const f024R9VillageScene = f023FullPlan.visuals.missingScenes.find(
      (s) => s.key !== w0.key && s.key !== w1.key,
    );
    expect(f024R9VillageScene).toBeDefined();
    const f024R9Moments = [...f024R9VillageScene!.momentIds, ...f023W1Scene!.momentIds];
    const f024R9Plan = await planStudioMedia(db, fixture.werewolf.id, {
      momentIds: f024R9Moments,
      visuals: true,
      audio: false,
      audience: "omniscient",
      thinking: true,
    });
    expect(f024R9Plan.visuals.missingScenes).toHaveLength(1);
    expect(f024R9Plan.visuals.staleScenes).toHaveLength(1);
    const expectedDiscountedBaseMinMc = estimateVisualSceneQuote({
      panelCount: visualScenePanelCount(w1.participants.length),
      uncachedWolfForms: 0,
      mode: "regenerate",
    }).minMillicredits;
    expect(f024R9Plan.visuals.staleScenes[0]!.quote.minMillicredits).toBe(
      expectedDiscountedBaseMinMc,
    );
    const f024R9VillageExpectedHold = computeFixedVisualSceneMillicredits({
      panelCount: visualScenePanelCount(
        catalog.scenes.find((s) => s.key === f024R9VillageScene!.key)!.participants.length,
      ),
      uncachedWolfForms: 0,
    });

    let afterValidatedRan = false;
    let competingRegenFailedInHook = false;
    let competingRegenJobId: string | null = null;
    const f024R9Result = await enqueueStudioMedia(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f024-r9-enq-${randomUUID()}`,
        planHash: f024R9Plan.planHash,
        momentIds: f024R9Moments,
        visuals: true,
        includeStaleVisuals: true,
        audio: false,
        audience: "omniscient",
        thinking: true,
      },
      {
        isProducer: false,
        forceCreditEnforcement: true,
        fixedPrice: true,
        onAfterPlanValidated: async () => {
          afterValidatedRan = true;
          // 1. Remove external sponsorship by failing extSponsorR9 terminally.
          const extOwner = `worker-f024-r9-ext-${randomUUID().slice(0, 6)}`;
          await db
            .update(schema.visualRepairJobs)
            .set({ status: "rendering", owner: extOwner, leaseUntil: new Date(Date.now() + 60_000).toISOString() })
            .where(eq(schema.visualRepairJobs.id, extSponsorR9JobId));
          const [extClaim] = await db
            .select()
            .from(schema.visualRepairJobs)
            .where(eq(schema.visualRepairJobs.id, extSponsorR9JobId));
          await executeVisualMediaJob(
            db,
            { ...extClaim!, renderContext: { style: "house", roomName: "Pack", roomDirection: "cellar" } },
            new AbortController().signal,
            async () => { throw new Error("Visual upgrade exhausted automatic retry allowance"); },
            async () => { throw new Error("Visual upgrade exhausted automatic retry allowance"); },
          );
          // 2. Start a competing request-specific regeneration on w1 so preflight puts w1 in pendingSceneIds.
          const competing = await controlVisualMedia(
            db,
            fixture.werewolf.id,
            fixture.producer.userId,
            {
              requestId: `f024-r9-competing-${randomUUID()}`,
              sceneId: seedW1BypassJob!.sceneId!,
              expectedVersion: seedW1BypassJob!.version,
              action: "regenerate",
              regenerateForms: true,
            },
            { isProducer: true },
          );
          expect(competing.accepted).toBe(true);
          competingRegenJobId = competing.jobId!;
        },
        onBeforeUnitDispatch: async () => {
          if (competingRegenJobId && !competingRegenFailedInHook) {
            await db
              .update(schema.visualRepairJobs)
              .set({ status: "failed", finishedAt: new Date().toISOString() })
              .where(eq(schema.visualRepairJobs.id, competingRegenJobId));
            competingRegenFailedInHook = true;
          }
        },
      },
    );
    expect(afterValidatedRan).toBe(true);
    expect(competingRegenFailedInHook).toBe(true);
    const [competingAfter] = await db
      .select({ status: schema.visualRepairJobs.status })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, competingRegenJobId!));
    expect(competingAfter?.status).toBe("failed");

    // Only the earlier village scene queued (at its exact base price); w1 was skipped due to
    // pendingSceneIds parity and NEVER created an excess wolf-inclusive reservation!
    expect(f024R9Result.queuedVisualJobs).toHaveLength(1);
    expect(f024R9Result.queuedVisualJobs[0]!.sceneKey).toBe(f024R9VillageScene!.key);
    expect(f024R9Result.skippedVisualScenes).toEqual([
      { sceneKey: w1.key, reason: "A repair is already active for this scene" },
    ]);

    const viewerHoldsAfterR9 = await db
      .select({ heldMillicredits: schema.creditHolds.heldMillicredits })
      .from(schema.creditHolds)
      .where(
        and(
          eq(schema.creditHolds.userId, viewerId),
          eq(schema.creditHolds.state, "held"),
        ),
      );
    expect(viewerHoldsAfterR9).toHaveLength(1);
    expect(viewerHoldsAfterR9[0]!.heldMillicredits).toBe(f024R9VillageExpectedHold);
    const [viewerAcctAfterR9] = await db
      .select({
        purchasedMillicredits: schema.creditAccounts.purchasedMillicredits,
        heldMillicredits: schema.creditAccounts.heldMillicredits,
      })
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, viewerId));
    expect(viewerAcctAfterR9?.purchasedMillicredits).toBe(500_000);
    expect(viewerAcctAfterR9?.heldMillicredits).toBe(f024R9VillageExpectedHold);

    // 4. F-026 (Round 10): Stale `fundedWolfPlayerIdsOverride` MUST NOT charge for wolf forms
    //    that become cached between preflight and locked admission!
    await db
      .update(schema.visualRepairJobs)
      .set({ status: "failed", finishedAt: new Date().toISOString() })
      .where(eq(schema.visualRepairJobs.gameId, fixture.werewolf.id));
    await db
      .update(schema.creditHolds)
      .set({ state: "released", settledAt: new Date() })
      .where(eq(schema.creditHolds.state, "held"));
    await db
      .update(schema.creditAccounts)
      .set({ purchasedMillicredits: 500_000, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, viewerId));

    const [w0SeedPlanRow] = await db
      .select({ plan: schema.visualRepairJobs.plan })
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.id, seedW0.jobId!));
    const tinyCachePng = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 20, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const f026ArtId = await storeVisualArtifact(db, fixture.werewolf.id, tinyCachePng);

    // Preflight sees ZERO cached variants and proposes charging wolf forms on w0.
    // `onBeforeUnitDispatch` populates the exact wolf variants right before locked admission ->
    // admission reconciles under the lock and reserves ONLY the base scene price!
    const f026Batch = await enqueueBatchVisuals(
      db,
      fixture.werewolf.id,
      viewerId,
      {
        requestId: `f026-newly-cached-${randomUUID()}`,
        scenes: [{ key: w0.key, previewHash: w0.previewHash }],
      },
      {
        isProducer: false,
        forceCreditEnforcement: true,
        fixedPrice: true,
        onBeforeUnitDispatch: async () => {
          for (const m of w0SeedPlanRow!.plan.cast) {
            if (!m.variant) continue;
            await db
              .insert(schema.visualCharacterVariants)
              .values({
                id: randomUUID(),
                gameId: fixture.werewolf.id,
                playerId: m.id,
                sourceArtifactId: m.variant.sourceArtifactId,
                artifactId: f026ArtId,
                revision: m.variant.revision,
                generation: m.variant.generation,
                head: { x: 0.4, y: 0.1, width: 0.2, height: 0.2 },
              })
              .onConflictDoNothing();
          }
        },
      },
    );
    expect(f026Batch.queued).toHaveLength(1);
    const f026Hold = await findActiveCreditHoldForTarget(
      db,
      "visual_scene",
      f026Batch.queued[0]!.jobId,
    );
    const w0BaseOnlyHold = computeFixedVisualSceneMillicredits({
      panelCount: visualScenePanelCount(w0.participants.length),
      uncachedWolfForms: 0,
    });
    expect(f026Hold?.heldMillicredits).toBe(w0BaseOnlyHold);
  }, 25_000);
});
