import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { Hono } from "hono";
import { and, eq, sql } from "drizzle-orm";
import sharp from "sharp";
import {
  computeRenderCostMicrousd,
  decodeCreditQuote,
  decodeStudioSessionSpendSummary,
  microusdToMillicredits,
  PRO_VIEWER_MIN_BILLABLE_MILLICREDITS,
  STUDIO_SESSION_ID_HEADER,
} from "@influence/engine/credit-metering";
import { decodeStudioTaskQueueResponse } from "@influence/engine/production-studio-contracts";
import type { RenderExecution } from "@influence/engine/render-execution-config";
import { completedWerewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { discoverCuts } from "@influence/engine/house-cuts/editorial";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { schema, type DrizzleDB } from "../db/index.js";
import { inspectReleaseMigrationFiles } from "../db/migrate.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createRenderJobRoutes } from "../routes/render-jobs.js";
import {
  computeFixedVisualSceneMillicredits,
  CreditAccountPausedError,
  CreditMeteringInputError,
  ensureCreditAccount,
  estimateAudioClipsQuote,
  estimateHouseCutQuote,
  estimateRenderOrderQuote,
  estimateVisualSceneQuote,
  extractStudioSessionId,
  InsufficientCreditsError,
  markCreditHoldUncertain,
  readStudioSessionSpend,
  recordDirectLedgerEntry,
  releaseCreditHold,
  reserveCreditHold,
  roundMillicreditsToWholeCredit,
  settleCreditHold,
  transferCreditHoldPortion,
  visualScenePanelCount,
} from "../services/credit-metering.js";
import { setPayloadObjectStoreForTests, storeBinary, storeJson } from "../services/payload-storage.js";
import { freezeProductionSelection } from "../services/production-export-selection.js";
import { setRenderObjectStorageForTests } from "../services/render-object-storage.js";
import {
  cancelRenderJob,
  claimRenderJob,
  failRenderJob,
  outputTarget,
  renderJob,
  requestRenderFinalization,
  verifyPendingRenderById,
} from "../services/render-jobs.js";
import { controlVisualMedia } from "../services/visual-media-repair.js";
import { claimVisualMediaJob, executeVisualMediaJob } from "../services/visual-media-worker.js";
import { reconcileVisualAttempt, reserveVisualRender, visualImageJournal } from "../services/visual-render-journal.js";
import { prepareVisualScene, storeVisualArtifact } from "../services/visual-scene-store.js";
import { backfillHouseCuts } from "../services/house-cut-recovery.js";
import { runHouseCutJob } from "../services/house-cut-worker.js";
import { testPayloadStore } from "./payload-test-store.js";
import { seedProductionStudioFixture } from "./production-studio-fixtures.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { setupTestDB } from "./test-utils.js";

const RENDER_EXECUTION: RenderExecution = {
  environment: "staging",
  mode: "remote",
  network: "direct",
  configDigest: `sha256:${"a".repeat(64)}`,
  targets: { trailer: "aws-batch", "studio-export": "aws-batch" },
};

const RENDER_SETTINGS = {
  width: 640,
  height: 360,
  fps: 24,
  reducedMotion: false,
  music: false,
  volume: 1,
  profile: { ending: "finish-score" as const, overrides: {} },
};

let db: DrizzleDB;
const savedEnv = {
  JWT_SECRET: process.env.JWT_SECRET,
  RENDER_JOB_SECRET: process.env.RENDER_JOB_SECRET,
  RENDER_JOB_WORKER_DIGEST: process.env.RENDER_JOB_WORKER_DIGEST,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  XAI_API_KEY: process.env.XAI_API_KEY,
};
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  db = await setupTestDB();
  process.env.JWT_SECRET = "credit-metering-test-secret";
  process.env.RENDER_JOB_SECRET = "credit-metering-render-secret-32-chars";
  process.env.RENDER_JOB_WORKER_DIGEST = `sha256:${"a".repeat(64)}`;
  process.env.OPENAI_API_KEY = "test-openai-key";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.XAI_API_KEY = "test-xai-key";
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setPayloadObjectStoreForTests(testPayloadStore);
  setRenderObjectStorageForTests(undefined);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("migration 0216 and append-only ledger invariants", () => {
  test("0219_studio_metering_and_media.sql passes release migration policy with zero violations", () => {
    const file = path.resolve(import.meta.dir, "../../drizzle/0219_studio_metering_and_media.sql");
    expect(inspectReleaseMigrationFiles([file])).toEqual([]);
  });

  async function expectDbRejection(run: () => Promise<unknown>, matchText?: string): Promise<void> {
    let caught: unknown;
    try {
      await run();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    if (matchText) {
      const err = caught as Error & { cause?: unknown };
      const combined = `${err.message} ${err.cause instanceof Error ? err.cause.message : String(err.cause ?? "")}`;
      expect(combined).toContain(matchText);
    }
  }

  test("credit_ledger_entries append-only trigger rejects UPDATE and DELETE", async () => {
    await db.insert(schema.users).values({ id: "ledger-user", displayName: "Ledger User" });
    const { ledgerEntry } = await recordDirectLedgerEntry(db, {
      userId: "ledger-user",
      operationKind: "visual_scene",
      targetId: "scene-1",
      entryType: "grant",
      billedMillicredits: 10_000,
      pricingSource: "test-grant",
    });

    await expectDbRejection(
      async () => {
        await db
          .update(schema.creditLedgerEntries)
          .set({ billedMillicredits: 99_999 })
          .where(eq(schema.creditLedgerEntries.id, ledgerEntry.id));
      },
      "credit_ledger_entries is append-only",
    );

    await expectDbRejection(
      async () => {
        await db
          .delete(schema.creditLedgerEntries)
          .where(eq(schema.creditLedgerEntries.id, ledgerEntry.id));
      },
      "credit_ledger_entries is append-only",
    );
  });

  test("new payloadColumn check constraints accept stored refs and reject raw embedded JSON", async () => {
    await db.insert(schema.games).values({ id: "payload-game", slug: "payload-game", status: "completed", config: "{}" });
    const validRef = await storeJson({ momentIds: ["m1"], provider: "gemini" });
    const [job] = await db
      .insert(schema.audioClipRetakeJobs)
      .values({
        gameId: "payload-game",
        operatorId: "producer-1",
        requestId: "req-1",
        status: "queued",
        momentCount: 1,
        requestPayload: validRef,
      })
      .returning();
    expect(job?.requestPayload?.key).toBe(validRef.key);

    await expectDbRejection(async () => {
      await db.execute(
        sql`UPDATE audio_clip_retake_jobs SET request_payload_object = '{"inline":"forbidden"}'::jsonb WHERE id = ${job!.id}`,
      );
    });
  });
});

describe("two-phase reserve -> settle / release / uncertain lifecycle", () => {
  test("admin_metered never blocks at 0 balance and supports exact $0.01 = 2 cr, idempotency, unpriced, release, and uncertain -> reconcile", async () => {
    const userId = "prod-metered";
    const sessionId = crypto.randomUUID();
    await db.insert(schema.games).values({ id: "meter-game", slug: "meter-game", status: "completed", config: "{}" });

    // Upgrade from free/credit_enforced preserves existing balance
    await ensureCreditAccount(db, userId, { isProducer: false });
    await recordDirectLedgerEntry(db, {
      userId,
      operationKind: "visual_scene",
      targetId: "seed-balance",
      entryType: "purchase",
      billedMillicredits: 5_000,
      pricingSource: "seed",
    });
    const upgraded = await ensureCreditAccount(db, userId, { isProducer: true });
    expect(upgraded.tier).toBe("producer");
    expect(upgraded.billingMode).toBe("admin_metered");
    expect(upgraded.purchasedMillicredits).toBe(5_000);

    // Reserve at 0 balance for a second producer succeeds (never blocks)
    const zeroUser = "prod-zero";
    const firstHold = await reserveCreditHold(db, {
      idempotencyKey: "idem-visual-1",
      userId: zeroUser,
      studioSessionId: sessionId,
      gameId: "meter-game",
      operationKind: "visual_scene",
      targetId: "job-1",
      holdMillicredits: 30_000,
      isProducer: true,
    });
    expect(firstHold.created).toBe(true);
    expect(firstHold.hold.state).toBe("held");
    expect(firstHold.account.heldMillicredits).toBe(30_000);
    expect(firstHold.account.version).toBe(1);

    // Idempotent retry returns the same hold without double-holding
    const replay = await reserveCreditHold(db, {
      idempotencyKey: "idem-visual-1",
      userId: zeroUser,
      studioSessionId: sessionId,
      gameId: "meter-game",
      operationKind: "visual_scene",
      targetId: "job-1",
      holdMillicredits: 30_000,
      isProducer: true,
    });
    expect(replay.created).toBe(false);
    expect(replay.hold.id).toBe(firstHold.hold.id);
    expect(replay.account.heldMillicredits).toBe(30_000);

    // Conflicting idempotency key for different target is rejected
    await expect(
      reserveCreditHold(db, {
        idempotencyKey: "idem-visual-1",
        userId: zeroUser,
        operationKind: "visual_scene",
        targetId: "job-different",
        holdMillicredits: 30_000,
        isProducer: true,
      }),
    ).rejects.toThrow(CreditMeteringInputError);

    // Settle $0.01 (10,000 micro-USD) -> exactly 2,000 mCr (2 cr) with admin_telemetry
    const settled = await settleCreditHold(db, {
      holdId: firstHold.hold.id,
      providerCostMicrousd: 10_000,
      pricingSource: "visual-pricing-test",
    });
    expect(settled.alreadySettled).toBe(false);
    expect(settled.hold.state).toBe("captured");
    expect(settled.ledgerEntry.entryType).toBe("admin_telemetry");
    expect(settled.ledgerEntry.providerCostMicrousd).toBe(10_000);
    expect(settled.ledgerEntry.billedMillicredits).toBe(2_000);
    expect(settled.ledgerEntry.unpriced).toBe(false);
    expect(settled.account.heldMillicredits).toBe(0);
    expect(settled.account.purchasedMillicredits).toBe(0);

    // Settling again is idempotent
    const settledAgain = await settleCreditHold(db, {
      holdId: firstHold.hold.id,
      providerCostMicrousd: 99_999,
      pricingSource: "should-be-ignored",
    });
    expect(settledAgain.alreadySettled).toBe(true);
    expect(settledAgain.ledgerEntry.id).toBe(settled.ledgerEntry.id);
    expect(settledAgain.ledgerEntry.billedMillicredits).toBe(2_000);

    // Unpriced settlement (providerCostMicrousd: null) records unpriced: true, 0 mCr
    const unpricedHold = await reserveCreditHold(db, {
      idempotencyKey: "idem-unpriced",
      userId: zeroUser,
      studioSessionId: sessionId,
      operationKind: "visual_scene",
      targetId: "job-unpriced",
      holdMillicredits: 15_000,
      isProducer: true,
    });
    const unpricedSettled = await settleCreditHold(db, {
      holdId: unpricedHold.hold.id,
      providerCostMicrousd: null,
      pricingSource: "unknown-provider-usage",
    });
    expect(unpricedSettled.ledgerEntry.unpriced).toBe(true);
    expect(unpricedSettled.ledgerEntry.providerCostMicrousd).toBeNull();
    expect(unpricedSettled.ledgerEntry.billedMillicredits).toBe(0);

    // Release on pre-dispatch abort: 100% release, zero ledger entry, idempotent
    const abortHold = await reserveCreditHold(db, {
      idempotencyKey: "idem-abort",
      userId: zeroUser,
      studioSessionId: sessionId,
      operationKind: "render_export",
      targetId: "render-abort",
      holdMillicredits: 4_000,
      isProducer: true,
    });
    const released = await releaseCreditHold(db, { holdId: abortHold.hold.id });
    expect(released?.released).toBe(true);
    expect(released?.hold.state).toBe("released");
    expect(released?.account.heldMillicredits).toBe(0);
    expect((await releaseCreditHold(db, { holdId: abortHold.hold.id }))?.released).toBe(false);
    await expect(
      settleCreditHold(db, { holdId: abortHold.hold.id, providerCostMicrousd: 1_000, pricingSource: "late" }),
    ).rejects.toThrow(CreditMeteringInputError);

    // Uncertain lifecycle: retains held_millicredits until explicitly reconciled (settle OR release)
    const uncSettleHold = await reserveCreditHold(db, {
      idempotencyKey: "idem-uncertain-settle",
      userId: zeroUser,
      studioSessionId: sessionId,
      operationKind: "visual_scene",
      targetId: "job-unc-1",
      holdMillicredits: 12_000,
      isProducer: true,
    });
    const marked = await markCreditHoldUncertain(db, { holdId: uncSettleHold.hold.id });
    expect(marked?.transitioned).toBe(true);
    expect(marked?.hold.state).toBe("uncertain");
    expect(marked?.account.heldMillicredits).toBe(12_000);

    const midSummary = decodeStudioSessionSpendSummary(await readStudioSessionSpend(db, zeroUser, sessionId));
    expect(midSummary.activeHolds).toBe(1);
    expect(midSummary.uncertainCount).toBe(1);
    expect(midSummary.heldMillicredits).toBe(12_000);
    expect(midSummary.unpricedCount).toBe(1);
    expect(midSummary.settledMillicredits).toBe(2_000);
    expect(midSummary.providerCostMicrousd).toBe(10_000);

    // Reconcile uncertain -> captured (ceiling check: 5_001 micro-USD -> 1_001 mCr)
    const reconciled = await settleCreditHold(db, {
      holdId: uncSettleHold.hold.id,
      providerCostMicrousd: 5_001,
      pricingSource: "reconciled-evidence",
    });
    expect(reconciled.hold.state).toBe("captured");
    expect(reconciled.ledgerEntry.billedMillicredits).toBe(1_001);
    expect(reconciled.account.heldMillicredits).toBe(0);

    // Uncertain -> release also works cleanly
    const uncReleaseHold = await reserveCreditHold(db, {
      idempotencyKey: "idem-uncertain-release",
      userId: zeroUser,
      studioSessionId: sessionId,
      operationKind: "house_cut",
      targetId: "hc-unc-2",
      holdMillicredits: 20_000,
      isProducer: true,
    });
    await markCreditHoldUncertain(db, { holdId: uncReleaseHold.hold.id });
    const uncReleased = await releaseCreditHold(db, { holdId: uncReleaseHold.hold.id });
    expect(uncReleased?.hold.state).toBe("released");
    expect(uncReleased?.account.heldMillicredits).toBe(0);
  });

  test("credit_enforced enforces paused state, balance, 1,000 mCr minimum, grant-first deduction, and 1x retry cap while logging full COGS", async () => {
    const userId = "viewer-enforced";
    await ensureCreditAccount(db, userId, { isProducer: false });

    // 0 balance rejects with 402 InsufficientCreditsError
    await expect(
      reserveCreditHold(db, {
        idempotencyKey: "enforced-0",
        userId,
        operationKind: "audio_clip_retake",
        targetId: "clip-0",
        holdMillicredits: 400,
      }),
    ).rejects.toThrow(InsufficientCreditsError);

    // Grant 800 mCr: still fails 1,000 mCr PRO_VIEWER_MIN_BILLABLE_MILLICREDITS minimum on billable 400 mCr hold!
    await recordDirectLedgerEntry(db, {
      userId,
      operationKind: "audio_clip_retake",
      targetId: "grant-1",
      entryType: "grant",
      billedMillicredits: 800,
      pricingSource: "promo-grant",
    });
    try {
      await reserveCreditHold(db, {
        idempotencyKey: "enforced-min-fail",
        userId,
        operationKind: "audio_clip_retake",
        targetId: "clip-min-fail",
        holdMillicredits: 400,
      });
      throw new Error("Expected InsufficientCreditsError");
    } catch (error) {
      expect(error).toBeInstanceOf(InsufficientCreditsError);
      expect((error as InsufficientCreditsError).status).toBe(402);
      expect((error as InsufficientCreditsError).requiredMillicredits).toBe(PRO_VIEWER_MIN_BILLABLE_MILLICREDITS);
      expect((error as InsufficientCreditsError).availableMillicredits).toBe(800);
    }

    // Purchase 20,000 mCr -> total balance = 800 grant + 20,000 purchased = 20,800 mCr
    await recordDirectLedgerEntry(db, {
      userId,
      operationKind: "audio_clip_retake",
      targetId: "purchase-1",
      entryType: "purchase",
      billedMillicredits: 20_000,
      pricingSource: "stripe",
    });

    // Small billable action (400 mCr requested -> clamped to 1,000 mCr min on hold AND settle)
    const minHold = await reserveCreditHold(db, {
      idempotencyKey: "enforced-min-ok",
      userId,
      operationKind: "audio_clip_retake",
      targetId: "clip-min-ok",
      holdMillicredits: 400,
    });
    expect(minHold.hold.heldMillicredits).toBe(1_000);
    const minSettled = await settleCreditHold(db, {
      holdId: minHold.hold.id,
      providerCostMicrousd: 500, // raw 100 mCr -> min 1,000 mCr billed!
      pricingSource: "audio-provider",
    });
    expect(minSettled.ledgerEntry.entryType).toBe("debit");
    expect(minSettled.ledgerEntry.providerCostMicrousd).toBe(500);
    expect(minSettled.ledgerEntry.billedMillicredits).toBe(1_000);
    // Deducted 800 grant FIRST, then 200 purchased!
    expect(minSettled.account.grantMillicredits).toBe(0);
    expect(minSettled.account.purchasedMillicredits).toBe(19_800);
    expect(minSettled.account.heldMillicredits).toBe(0);

    // 1x Preemption/retry cap: provider COGS = 90,000 micro-USD (18,000 mCr raw), capped at 10,000 mCr!
    const retryHold = await reserveCreditHold(db, {
      idempotencyKey: "enforced-retry-cap",
      userId,
      operationKind: "visual_scene",
      targetId: "scene-retry",
      holdMillicredits: 10_000,
    });
    const retrySettled = await settleCreditHold(db, {
      holdId: retryHold.hold.id,
      providerCostMicrousd: 90_000,
      maxBilledMillicredits: 10_000,
      pricingSource: "visual-retry-1x-cap",
    });
    expect(retrySettled.ledgerEntry.providerCostMicrousd).toBe(90_000); // Full COGS ALWAYS recorded!
    expect(retrySettled.ledgerEntry.billedMillicredits).toBe(10_000); // Capped at 1x!
    expect(retrySettled.account.purchasedMillicredits).toBe(9_800);

    // Paused account rejects with 403 CreditAccountPausedError
    await db
      .update(schema.creditAccounts)
      .set({ paused: true })
      .where(eq(schema.creditAccounts.userId, userId));
    await expect(
      reserveCreditHold(db, {
        idempotencyKey: "enforced-paused",
        userId,
        operationKind: "visual_scene",
        targetId: "scene-paused",
        holdMillicredits: 1_000,
      }),
    ).rejects.toThrow(CreditAccountPausedError);
  });

  test("shared quote estimators return valid CreditQuote payloads", () => {
    const visualQuote = decodeCreditQuote(estimateVisualSceneQuote({ imageModel: "google:gemini-nano-banana-3", sceneCount: 2 }));
    expect(visualQuote.itemCount).toBe(2);
    expect(visualQuote.unpriced).toBe(false);
    expect(visualQuote.maxHoldMillicredits).toBeGreaterThanOrEqual(visualQuote.minMillicredits);

    const audioQuote = decodeCreditQuote(
      estimateAudioClipsQuote({
        clips: [
          { characters: 100, provider: "gemini", deliveryMode: "standard" },
          { characters: 200, provider: "xai" },
        ],
      }),
    );
    expect(audioQuote.itemCount).toBe(2);
    expect(audioQuote.estimatedProviderCostMicrousd).toBeGreaterThan(0);

    const renderQuote = decodeCreditQuote(estimateRenderOrderQuote({ momentCount: 25, workload: "studio-export" }));
    expect(renderQuote.itemCount).toBe(1);
    expect(renderQuote.estimatedProviderCostMicrousd).toBeGreaterThan(0);

    const cutQuote = decodeCreditQuote(estimateHouseCutQuote({ audienceCount: 2, budgetUsd: 1 }));
    expect(cutQuote.itemCount).toBe(2);
    expect(cutQuote.maxHoldMillicredits).toBe(400_000);
  });

  test("extractStudioSessionId validates strict UUID header", () => {
    const valid = "550E8400-E29B-41D4-A716-446655440000";
    expect(extractStudioSessionId(undefined)).toBeUndefined();
    expect(extractStudioSessionId("")).toBeUndefined();
    expect(extractStudioSessionId(valid)).toBe(valid.toLowerCase());
    expect(() => extractStudioSessionId("not-a-uuid")).toThrow(CreditMeteringInputError);
    expect(() => extractStudioSessionId("   ")).toThrow(CreditMeteringInputError);
  });
});

describe("Studio session-spend API, tasks cost rollups, and RBAC", () => {
  test("GET /api/admin/production/session-spend enforces producer-only RBAC, zero S3 reads, accurate byKind, and piggybacks onto /tasks", async () => {
    await db.insert(schema.users).values([
      { id: "spend-producer", displayName: "Producer" },
      { id: "spend-sysop", displayName: "Sysop" },
      { id: "spend-admin", displayName: "Admin" },
    ]);
    await grantTestAuthority(db, "spend-producer", [], "producer");
    await grantTestAuthority(db, "spend-sysop", ["view_admin", "manage_roles"], "sysop");
    await grantTestAuthority(db, "spend-admin", ["view_admin"], "admin");

    const producerToken = await createSessionToken("spend-producer", { roles: ["producer"] });
    const sysopToken = await createSessionToken("spend-sysop", { roles: ["sysop"], permissions: ["view_admin"] });
    const adminToken = await createSessionToken("spend-admin", { roles: ["admin"], permissions: ["view_admin"] });

    const app = new Hono<AuthEnv>();
    app.route("/", createProductionStudioRoutes(db, { execution: RENDER_EXECUTION }));

    const sessionId = crypto.randomUUID();
    const gameId = "spend-game-1";
    await db.insert(schema.games).values({ id: gameId, slug: "spend-game-1", status: "completed", config: "{}" });

    // Seed session spend across multiple kinds
    const visualHold = await reserveCreditHold(db, {
      idempotencyKey: "spend-v1",
      userId: "spend-producer",
      studioSessionId: sessionId,
      gameId,
      operationKind: "visual_scene",
      targetId: "spend-vrj-1",
      holdMillicredits: 30_000,
      isProducer: true,
    });
    await settleCreditHold(db, {
      holdId: visualHold.hold.id,
      providerCostMicrousd: 75_000, // 15,000 mCr = 15 cr
      pricingSource: "visual-render-journal",
    });
    await reserveCreditHold(db, {
      idempotencyKey: "spend-r1",
      userId: "spend-producer",
      studioSessionId: sessionId,
      gameId,
      operationKind: "render_export",
      targetId: "render-active",
      holdMillicredits: 4_200,
      isProducer: true,
    });
    const uncHold = await reserveCreditHold(db, {
      idempotencyKey: "spend-v2-unc",
      userId: "spend-producer",
      studioSessionId: sessionId,
      gameId,
      operationKind: "visual_scene",
      targetId: "vrj-unc",
      holdMillicredits: 15_000,
      isProducer: true,
    });
    await markCreditHoldUncertain(db, { holdId: uncHold.hold.id });

    // Seed tasks across render_jobs, visual_repair_jobs, house_cut_jobs, and game_audio_tracks+attempts
    const storedExportInput = await storeJson({
      version: 1 as const,
      workload: "studio-export" as const,
      selectionHash: `sha256:${"c".repeat(64)}`,
      files: [{ path: "manifest.json", sha256: "d".repeat(64), byteLength: 10 }],
    });
    const voicesRef = await storeJson({});
    const recipeRef = await storeJson<import("../services/audio-source.js").AudioClipRecipe>({
      momentId: "m1",
      speakerId: null,
      text: "Hello",
      synthesisText: "Hello",
      context: "speech",
      eventSequence: 1,
      audiences: ["public"],
      version: 1,
      voice: {
        provider: "xai",
        voiceId: "helios",
        catalogVersion: "xai-stock-2026-10-24",
        assignmentVersion: 2,
        seedIdentity: "house",
        origin: "house",
      },
      codec: "mp3",
      sampleRate: 44100,
      bitRate: 192000,
    });
    const renderContextRef = await storeJson({ style: "house", roomName: "Lobby", roomDirection: "wide" });
    const audioBytesRef = await storeBinary(Buffer.from("fake-mp3"));

    await db.insert(schema.renderJobs).values({
      gameId,
      requestedBy: "spend-producer",
      requestKey: "priced-export",
      requestHash: "1".repeat(64),
      workload: "studio-export",
      input: storedExportInput,
      state: "succeeded",
      rendererDigest: `sha256:${"a".repeat(64)}`,
      progress: 100,
      costMicrousd: 12_500, // 2,500 mCr
    });
    await db.insert(schema.visualScenes).values({
      id: "spend-scene-1",
      gameId,
      roomId: "lobby",
      boundarySequence: 1,
      afterDialogueSequence: 0,
      status: "failed",
      plan: planVisualScene({ roomId: "lobby", backgroundArtifactId: null, cast: [] }),
      planHash: "p".repeat(64),
      createdAt: "2026-12-10T10:00:00.000Z",
    });
    await db.insert(schema.visualRepairJobs).values({
      id: "spend-vrj-1",
      gameId,
      sceneId: "spend-scene-1",
      version: 1,
      operatorId: "spend-producer",
      mode: "regenerate",
      plan: planVisualScene({ roomId: "lobby", backgroundArtifactId: null, cast: [] }),
      renderContext: renderContextRef,
      status: "ready",
      step: "ready",
      costMicrousd: 75_000, // 15,000 mCr
      createdAt: "2026-12-10T10:00:00.000Z",
      finishedAt: "2026-12-10T10:01:00.000Z",
    });
    await db.insert(schema.houseCutJobs).values({
      gameId,
      audience: "public",
      status: "ready",
      requestedBy: "spend-producer",
      costMicrousd: 25_000, // 5,000 mCr
    });
    const [track] = await db
      .insert(schema.gameAudioTracks)
      .values({
        gameId,
        mode: "backfill",
        status: "ready",
        active: true,
        budgetUsd: 2,
        voices: voicesRef,
      })
      .returning();
    const [clip] = await db
      .insert(schema.gameAudioClips)
      .values({
        trackId: track!.id,
        momentId: "m1",
        sourceHash: "s".repeat(64),
        recipeHash: "r".repeat(64),
        recipe: recipeRef,
        status: "ready",
      })
      .returning();
    await db.insert(schema.gameAudioVersions).values({
      clipId: clip!.id,
      recipeHash: "r".repeat(64),
      audio: audioBytesRef,
      durationMs: 1200,
    });
    await db.insert(schema.gameAudioAttempts).values([
      {
        clipId: clip!.id,
        leaseId: crypto.randomUUID(),
        status: "succeeded",
        billableCharacters: 50,
        costMicrousd: 2_000,
        provider: "google",
        serviceTier: "flex",
      },
      {
        clipId: clip!.id,
        leaseId: crypto.randomUUID(),
        status: "succeeded",
        billableCharacters: 25,
        costMicrousd: 1_000,
        provider: "google",
        serviceTier: "flex",
      },
    ]);

    // Trap S3 reads so ANY payloadColumn hydration fails immediately!
    setPayloadObjectStoreForTests({
      putIfAbsent: async () => { throw new Error("S3 write forbidden on session-spend/tasks read"); },
      get: async () => { throw new Error("S3 read forbidden on session-spend/tasks read"); },
    });

    // Strict RBAC checks on /session-spend
    expect((await app.request(`/api/admin/production/session-spend?sessionId=${sessionId}`)).status).toBe(401);
    expect(
      (await app.request(`/api/admin/production/session-spend?sessionId=${sessionId}`, {
        headers: { Authorization: `Bearer ${sysopToken}` },
      })).status,
    ).toBe(403);
    expect(
      (await app.request(`/api/admin/production/session-spend?sessionId=${sessionId}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })).status,
    ).toBe(403);
    expect(
      (await app.request("/api/admin/production/session-spend?sessionId=bad-uuid", {
        headers: { Authorization: `Bearer ${producerToken}` },
      })).status,
    ).toBe(400);

    const spendRes = await app.request(`/api/admin/production/session-spend?sessionId=${sessionId}`, {
      headers: { Authorization: `Bearer ${producerToken}` },
    });
    expect(spendRes.status).toBe(200);
    expect(spendRes.headers.get("cache-control")).toBe("private, no-store");
    const spend = decodeStudioSessionSpendSummary(await spendRes.json());
    expect(spend).toEqual({
      sessionId: sessionId.toLowerCase(),
      heldMillicredits: 19_200,
      settledMillicredits: 15_000,
      providerCostMicrousd: 75_000,
      activeHolds: 2,
      unpricedCount: 0,
      uncertainCount: 1,
      byKind: {
        visual_scene: {
          heldMillicredits: 15_000,
          settledMillicredits: 15_000,
          providerCostMicrousd: 75_000,
          count: 2,
          unpricedCount: 0,
          uncertainCount: 1,
        },
        render_export: {
          heldMillicredits: 4_200,
          settledMillicredits: 0,
          providerCostMicrousd: 0,
          count: 1,
          unpricedCount: 0,
          uncertainCount: 0,
        },
      },
    });

    // /tasks WITHOUT header omits sessionSpend (backward-compatible)
    const tasksNoHeaderRes = await app.request("/api/admin/production/tasks", {
      headers: { Authorization: `Bearer ${producerToken}` },
    });
    expect(tasksNoHeaderRes.status).toBe(200);
    const tasksNoHeader = decodeStudioTaskQueueResponse(await tasksNoHeaderRes.json());
    expect("sessionSpend" in tasksNoHeader).toBe(false);

    // /tasks WITH malformed header fails with 400
    expect(
      (await app.request("/api/admin/production/tasks", {
        headers: { Authorization: `Bearer ${producerToken}`, [STUDIO_SESSION_ID_HEADER]: "not-a-uuid" },
      })).status,
    ).toBe(400);

    // /tasks WITH X-Studio-Session-Id piggybacks sessionSpend AND SQL cost rollups
    const tasksRes = await app.request("/api/admin/production/tasks", {
      headers: { Authorization: `Bearer ${producerToken}`, [STUDIO_SESSION_ID_HEADER]: sessionId },
    });
    expect(tasksRes.status).toBe(200);
    const tasksBody = decodeStudioTaskQueueResponse(await tasksRes.json());
    expect(tasksBody.sessionSpend).toEqual(spend);

    expect(tasksBody.tasks.find(t => t.kind === "render_export")).toMatchObject({
      costMicrousd: 12_500,
      billedMillicredits: null,
      unpriced: false,
    });
    expect(tasksBody.tasks.find(t => t.kind === "visual_scene")).toMatchObject({
      costMicrousd: 75_000,
      billedMillicredits: 15_000,
      unpriced: false,
    });
    expect(tasksBody.tasks.find(t => t.kind === "house_cut")).toMatchObject({
      costMicrousd: 25_000,
      billedMillicredits: null,
      unpriced: false,
    });
    expect(tasksBody.tasks.find(t => t.kind === "audio_track")).toMatchObject({
      costMicrousd: 3_000,
      billedMillicredits: null,
      unpriced: false,
    });
  });
});

describe("render_jobs and visual_repair_jobs SQL cost rollups & metering integration", () => {
  test("render_jobs reserves hold on orderProductionRender, piggybacks sessionSpend, releases on pre-claim cancel, and records claimedAt/finishedAt/costMicrousd on completion and post-claim failure", async () => {
    const f = await seedProductionStudioFixture(db);
    const token = await createSessionToken(f.producer.userId);
    const app = new Hono<AuthEnv>();
    app.route("/", createProductionStudioRoutes(db, { execution: RENDER_EXECUTION }));
    app.route("/", createRenderJobRoutes(db, { execution: RENDER_EXECUTION }));
    setRenderObjectStorageForTests({
      upload: async () => ({ url: "https://storage.invalid/upload", headers: {} }),
      download: async () => "https://storage.invalid/download",
      verify: async () => {},
    });

    const root = `/api/admin/production/games/${f.influence.id}`;
    const page = await (await app.request(`${root}/source?audience=public&thinking=on&limit=256`, {
      headers: { Authorization: `Bearer ${token}` },
    })).json() as { snapshot: unknown };
    const descriptor = await freezeProductionSelection(db, f.influence.id, {
      snapshot: page.snapshot,
      audience: "public",
      thinking: true,
      selection: { mode: "ids", thinking: true, ids: [f.influence.speechId] },
      expectedMomentIds: [f.influence.speechId],
      settings: RENDER_SETTINGS,
      copy: {},
      recordings: [],
    });

    const sessionId = crypto.randomUUID();
    // 1. Order -> pre-claim cancel releases 100% of hold with zero debit
    const orderCancelRes = await app.request(`${root}/render-orders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        [STUDIO_SESSION_ID_HEADER]: sessionId,
      },
      body: JSON.stringify({ descriptor, requestKey: "order-preclaim-cancel", files: [] }),
    });
    expect(orderCancelRes.status).toBe(202);
    const orderCancelBody = await orderCancelRes.json() as { id: string; sessionSpend?: unknown };
    const preCancelSpend = decodeStudioSessionSpendSummary(orderCancelBody.sessionSpend);
    expect(preCancelSpend.activeHolds).toBe(1);
    expect(preCancelSpend.byKind.render_export?.heldMillicredits).toBeGreaterThan(0);

    await cancelRenderJob(db, orderCancelBody.id);
    const cancelledRow = await renderJob(db, orderCancelBody.id);
    expect(cancelledRow.claimedAt).toBeNull();
    expect(cancelledRow.finishedAt).toBeInstanceOf(Date);
    expect(cancelledRow.costMicrousd).toBe(0);

    const afterCancelSpend = await readStudioSessionSpend(db, f.producer.userId, sessionId);
    expect(afterCancelSpend.activeHolds).toBe(0);
    expect(afterCancelSpend.heldMillicredits).toBe(0);
    expect(afterCancelSpend.settledMillicredits).toBe(0);

    // 2. Order -> claim -> upload -> finalize -> verify settles exact compute + egress cost
    const orderSuccessRes = await app.request(`${root}/render-orders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        [STUDIO_SESSION_ID_HEADER]: sessionId,
      },
      body: JSON.stringify({ descriptor, requestKey: "order-success", files: [] }),
    });
    expect(orderSuccessRes.status).toBe(202);
    const orderSuccessBody = await orderSuccessRes.json() as { id: string; executionId: string };
    const beforeClaim = await renderJob(db, orderSuccessBody.id);
    const claim = await claimRenderJob(
      db,
      beforeClaim.id,
      "worker-1",
      beforeClaim.rendererDigest,
      beforeClaim.executionId,
    );
    // Backdate claimedAt by 120s so compute cost is deterministic and strictly positive
    const claimedAt = new Date(Date.now() - 120_000);
    await db.update(schema.renderJobs).set({ claimedAt }).where(eq(schema.renderJobs.id, beforeClaim.id));

    const outputHash = "e".repeat(64);
    const outputBytes = 50_000_000; // 50 MB egress
    await outputTarget(db, beforeClaim.id, claim.leaseToken, outputHash, outputBytes);
    await requestRenderFinalization(db, beforeClaim.id, claim.leaseToken, {
      schema: "house.replay-export-receipt",
      outputHash,
      bytes: outputBytes,
    });
    await verifyPendingRenderById(db, beforeClaim.id);

    const succeededRow = await renderJob(db, beforeClaim.id);
    expect(succeededRow.state).toBe("succeeded");
    expect(succeededRow.claimedAt).toBeInstanceOf(Date);
    expect(succeededRow.finishedAt).toBeInstanceOf(Date);
    const expectedCost = computeRenderCostMicrousd({
      wallSeconds: (succeededRow.finishedAt!.getTime() - claimedAt.getTime()) / 1_000,
      egressBytes: outputBytes,
    });
    expect(succeededRow.costMicrousd).toBe(expectedCost);
    expect(succeededRow.costMicrousd).toBeGreaterThan(0);

    const afterSuccessSpend = await readStudioSessionSpend(db, f.producer.userId, sessionId);
    expect(afterSuccessSpend.activeHolds).toBe(0);
    expect(afterSuccessSpend.providerCostMicrousd).toBe(expectedCost);
    expect(afterSuccessSpend.settledMillicredits).toBe(microusdToMillicredits(expectedCost));

    // 3. Order -> claim -> post-claim worker failure records compute cost & settles hold
    const orderFailRes = await app.request(`${root}/render-orders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        [STUDIO_SESSION_ID_HEADER]: sessionId,
      },
      body: JSON.stringify({ descriptor, requestKey: "order-postclaim-fail", files: [] }),
    });
    const orderFailBody = await orderFailRes.json() as { id: string; executionId: string };
    const failRowBefore = await renderJob(db, orderFailBody.id);
    const failClaim = await claimRenderJob(
      db,
      failRowBefore.id,
      "worker-2",
      failRowBefore.rendererDigest,
      failRowBefore.executionId,
    );
    const failClaimedAt = new Date(Date.now() - 60_000);
    await db.update(schema.renderJobs).set({ claimedAt: failClaimedAt }).where(eq(schema.renderJobs.id, failRowBefore.id));
    await failRenderJob(db, failRowBefore.id, failClaim.leaseToken);

    const failedRow = await renderJob(db, failRowBefore.id);
    expect(failedRow.state).toBe("failed");
    expect(failedRow.finishedAt).toBeInstanceOf(Date);
    expect(failedRow.costMicrousd).toBeGreaterThan(0);

    const afterFailSpend = await readStudioSessionSpend(db, f.producer.userId, sessionId);
    expect(afterFailSpend.activeHolds).toBe(0);
    expect(afterFailSpend.providerCostMicrousd).toBe(expectedCost + failedRow.costMicrousd!);
  });

  test("visual_repair_jobs rolls up SQL cost_microusd in finish() and reconcileVisualAttempt() and settles/uncertains holds cleanly", async () => {
    const gameId = "vis-rollup-game";
    const operatorId = "vis-producer";
    const sessionId = crypto.randomUUID();
    await db.insert(schema.games).values({
      id: gameId,
      slug: gameId,
      status: "completed",
      config: JSON.stringify({ visualMode: true, visualFailurePolicy: "best_effort" }),
    });
    const png = await sharp({ create: { width: 512, height: 864, channels: 3, background: "#335577" } }).png().toBuffer();
    const bgId = await storeVisualArtifact(db, gameId, png);
    const scene = await prepareVisualScene(db, {
      gameId,
      boundarySequence: 1,
      plan: planVisualScene({
        roomId: "lobby",
        backgroundArtifactId: bgId,
        cast: [{ id: "p0", name: "Nova", referenceArtifactId: bgId, performanceInstructions: "Calm" }],
      }),
    });

    // Queue repair job with studioSessionId -> reserves visual_scene hold
    const receipt = await controlVisualMedia(
      db,
      gameId,
      operatorId,
      {
        requestId: "vis-req-1",
        sceneId: scene.id,
        expectedVersion: 0,
        action: "regenerate",
        imageModel: "google:gemini-nano-banana-3",
      },
      { studioSessionId: sessionId },
    );
    expect(receipt.accepted).toBe(true);
    const jobId = receipt.jobId!;

    const holdBefore = await readStudioSessionSpend(db, operatorId, sessionId);
    expect(holdBefore.activeHolds).toBe(1);
    expect(holdBefore.byKind.visual_scene?.heldMillicredits).toBeGreaterThan(0);

    // Mock Google Nano Banana 3 image with priced usage + OpenAI localization
    globalThis.fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/responses")) {
        const body = JSON.parse(String(init?.body));
        const properties = body.text.format.schema.properties;
        const kind = properties.matches ? "identities" : "heads";
        const ids: string[] = (properties.matches ?? properties.anchors).items.properties.playerId.enum ?? [];
        const anchors = ids.map((playerId, i) => ({
          playerId,
          label: i + 1,
          confidence: "clear",
          head: { x: 0.4, y: 0.2, width: 0.1, height: 0.1 },
        }));
        const result = kind === "identities"
          ? { count: ids.length, matches: anchors.map(({ head: _h, ...rest }) => rest) }
          : { count: ids.length, anchors };
        return Response.json({
          status: "completed",
          usage: { input_tokens: 1_000, output_tokens: 500 },
          output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(result) }] }],
        });
      }
      if (String(url).includes("/v1beta/interactions") || String(url).includes("/v1/interactions")) {
        return Response.json({
          id: "int_credit_metering",
          status: "completed",
          steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data: png.toString("base64") }] }],
          usage: {
            total_input_tokens: 2_000,
            total_thought_tokens: 0,
            total_output_tokens: 1_680,
            output_tokens_by_modality: [{ modality: "IMAGE", tokens: 1_680 }],
          },
        });
      }
      throw new Error(`Unexpected provider URL: ${String(url)}`);
    }, { preconnect: originalFetch.preconnect });

    const claimed = await claimVisualMediaJob(db, crypto.randomUUID());
    expect(claimed?.id).toBe(jobId);
    await executeVisualMediaJob(db, claimed!, new AbortController().signal);

    const [readyJob] = await db.select().from(schema.visualRepairJobs).where(eq(schema.visualRepairJobs.id, jobId));
    expect(readyJob?.status).toBe("ready");
    expect(readyJob?.costMicrousd).toBeGreaterThan(0);

    const spendAfterReady = await readStudioSessionSpend(db, operatorId, sessionId);
    expect(spendAfterReady.activeHolds).toBe(0);
    expect(spendAfterReady.providerCostMicrousd).toBe(readyJob!.costMicrousd!);
    expect(spendAfterReady.settledMillicredits).toBe(microusdToMillicredits(readyJob!.costMicrousd!));

    // Uncertain attempt -> needs_reconciliation -> reconcileVisualAttempt updates BOTH cost_microusd AND credit hold!
    const receipt2 = await controlVisualMedia(
      db,
      gameId,
      operatorId,
      {
        requestId: "vis-req-2",
        sceneId: scene.id,
        expectedVersion: 1,
        action: "regenerate",
        imageModel: "google:gemini-nano-banana-3",
      },
      { studioSessionId: sessionId },
    );
    expect(receipt2.accepted).toBe(true);
    const jobId2 = receipt2.jobId!;

    const claimed2 = await claimVisualMediaJob(db, crypto.randomUUID());
    expect(claimed2?.id).toBe(jobId2);

    // Simulate an uncertain dispatched attempt on jobId2
    const op = await reserveVisualRender(
      db,
      gameId,
      `media:${jobId2}:scene`,
      { prompt: "test", width: 512, height: 864, references: [], background: "opaque", operation: "create", imageModel: "google:gemini-nano-banana-3" },
      scene.id,
      jobId2,
    );
    const journal = visualImageJournal(db, op);
    await journal.begin({ provider: "google", model: "gemini-nano-banana-3", requestHash: "h".repeat(64) });
    // Fail execution while attempt has no receipt -> job moves to needs_reconciliation & hold moves to uncertain!
    await executeVisualMediaJob(db, claimed2!, new AbortController().signal, async () => {
      throw new Error("provider timeout with uncertain charge");
    });

    const [uncJob] = await db.select().from(schema.visualRepairJobs).where(eq(schema.visualRepairJobs.id, jobId2));
    expect(uncJob?.status).toBe("needs_reconciliation");
    const spendUncertain = await readStudioSessionSpend(db, operatorId, sessionId);
    expect(spendUncertain.uncertainCount).toBe(1);
    expect(spendUncertain.activeHolds).toBe(1);

    const [attemptRow] = await db
      .select()
      .from(schema.visualRenderAttempts)
      .where(and(eq(schema.visualRenderAttempts.operationId, op.id)));
    await reconcileVisualAttempt(db, {
      attemptId: attemptRow!.id,
      operatorId,
      note: "Provider dashboard confirmed $0.08 charge",
      costMicrousd: 80_000,
    });

    const [reconciledJob] = await db.select().from(schema.visualRepairJobs).where(eq(schema.visualRepairJobs.id, jobId2));
    expect(reconciledJob?.costMicrousd).toBe(80_000);

    const spendReconciled = await readStudioSessionSpend(db, operatorId, sessionId);
    expect(spendReconciled.uncertainCount).toBe(0);
    expect(spendReconciled.activeHolds).toBe(0);
    expect(spendReconciled.providerCostMicrousd).toBe(readyJob!.costMicrousd! + 80_000);
    expect(spendReconciled.settledMillicredits).toBe(
      microusdToMillicredits(readyJob!.costMicrousd!) + microusdToMillicredits(80_000),
    );
  });

  test("house_cut_jobs persists requestedBy, reserves hold, rolls up SQL cost_microusd, and settles or releases cleanly", async () => {
    await db.insert(schema.users).values({ id: "cut-producer", displayName: "Cut Producer" });
    await grantTestAuthority(db, "cut-producer", [], "producer");

    const gameId = "cut-meter-game";
    const events = await completedWerewolfResultsFixture("village", gameId);
    await db.insert(schema.games).values({
      id: gameId,
      slug: gameId,
      gameKind: "werewolf",
      status: "completed",
      config: '{"visibility":"public"}',
    });
    await db.insert(schema.werewolfEvents).values(
      events.map(event => ({ gameId, sequence: event.sequence, event })),
    );

    const sessionId = crypto.randomUUID();
    const queued = await backfillHouseCuts(
      db,
      gameId,
      { audience: "mystery" },
      "cut-producer",
      { studioSessionId: sessionId },
    );
    expect(queued.status).toBe("queued");

    const [queuedRow] = await db
      .select()
      .from(schema.houseCutJobs)
      .where(eq(schema.houseCutJobs.id, queued.id));
    expect(queuedRow?.requestedBy).toBe("cut-producer");

    const spendBefore = await readStudioSessionSpend(db, "cut-producer", sessionId);
    expect(spendBefore.activeHolds).toBe(1);
    expect(spendBefore.byKind.house_cut?.heldMillicredits).toBe(200_000);

    // Run worker with a deterministic mocked generator that records a terminal paid attempt ($0.04 = 40,000 micro-USD)
    const ran = await runHouseCutJob(db, async ({ source, journal, save }) => {
      const intent = {
        coordinate: {
          actor: { name: "House", role: "producer" as const },
          action: "house_cut_discovery",
          semantic: {
            version: 1 as const,
            kind: "house_cut_discovery" as const,
            sourceHash: source.hash,
            windowId: "window-1",
            editorialVersion: "test",
          },
        },
        attemptId: "attempt-1",
        attemptOrdinal: 1,
        startedAt: new Date().toISOString(),
        preparedRequest: {
          transport: "openai.responses",
          providerProfileId: "openai" as const,
          model: "gpt-6-luna",
          body: {},
        },
      };
      journal.attempts.push({
        windowId: "window-1",
        intent,
        reservedUsd: 0.05,
        estimatedCostUsd: 0.04,
        terminal: {
          ...intent,
          completedAt: new Date().toISOString(),
          latencyMs: 12,
          outcome: { kind: "usable" as const },
          disposition: "accepted" as const,
        },
      });
      await save(journal);
      return {
        report: await discoverCuts(
          source,
          async r => ({ decoded: { sourceHash: source.hash, windowId: r.window.id, candidates: [] }, kind: "fixture", costUsd: 0 }),
          { maxCalls: 100, maxInputBytesPerCall: 32000, maxOutputTokensPerCall: 4000 },
        ),
        selection: { sourceHash: source.hash, windowId: "selection", candidates: [] },
      };
    });
    expect(ran).toBe(true);

    const [readyCut] = await db
      .select()
      .from(schema.houseCutJobs)
      .where(eq(schema.houseCutJobs.id, queued.id));
    expect(readyCut?.status).toBe("ready");
    expect(readyCut?.costMicrousd).toBe(40_000);

    const spendAfter = await readStudioSessionSpend(db, "cut-producer", sessionId);
    expect(spendAfter.activeHolds).toBe(0);
    expect(spendAfter.providerCostMicrousd).toBe(40_000);
    expect(spendAfter.settledMillicredits).toBe(8_000);
  });

  test("visual scene pricing scales by panelCount (crops + harmonization) and uncachedWolfForms with exact whole-credit fixed pricing", () => {
    expect(visualScenePanelCount(0)).toBe(1);
    expect(visualScenePanelCount(4)).toBe(1);
    expect(visualScenePanelCount(5)).toBe(2);
    expect(visualScenePanelCount(8)).toBe(2);
    expect(visualScenePanelCount(9)).toBe(3);

    // 1-panel NB3: $0.068 image + $0.040 localization = $0.108 -> 21,600 mCr min -> 27,000 mCr (27 cr) fixed @ 1.25x
    const onePanel = estimateVisualSceneQuote({
      imageModel: "google:gemini-nano-banana-3",
      sceneCount: 1,
      panelCount: 1,
    });
    expect(onePanel.estimatedProviderCostMicrousd).toBe(108_000);
    expect(onePanel.minMillicredits).toBe(21_600);
    expect(computeFixedVisualSceneMillicredits({ imageModel: "google:gemini-nano-banana-3", panelCount: 1 })).toBe(27_000);

    // 2-panel NB3 (5-8p Village): 3 passes x ($0.072 + $0.060) = $0.396 -> 79,200 mCr min -> 99,000 mCr (99 cr) fixed
    const twoPanel = estimateVisualSceneQuote({
      imageModel: "google:gemini-nano-banana-3",
      sceneCount: 1,
      panelCount: 2,
    });
    expect(twoPanel.estimatedProviderCostMicrousd).toBe(396_000);
    expect(twoPanel.minMillicredits).toBe(79_200);
    expect(computeFixedVisualSceneMillicredits({ imageModel: "google:gemini-nano-banana-3", panelCount: 2 })).toBe(99_000);

    // 3-panel NB3 (9-12p Influence): 4 passes x $0.132 = $0.528 -> 105,600 mCr min -> 132,000 mCr (132 cr) fixed
    const threePanel = estimateVisualSceneQuote({
      imageModel: "google:gemini-nano-banana-3",
      sceneCount: 1,
      panelCount: 3,
    });
    expect(threePanel.estimatedProviderCostMicrousd).toBe(528_000);
    expect(threePanel.minMillicredits).toBe(105_600);
    expect(computeFixedVisualSceneMillicredits({ imageModel: "google:gemini-nano-banana-3", panelCount: 3 })).toBe(132_000);

    // 1-panel NB3 + 2 uncached wolf forms: $0.108 + 2 x $0.088 = $0.284 -> 56,800 mCr min -> 71,000 mCr (27 + 44 cr)
    const wolfScene = estimateVisualSceneQuote({
      imageModel: "google:gemini-nano-banana-3",
      sceneCount: 1,
      panelCount: 1,
      uncachedWolfForms: 2,
    });
    expect(wolfScene.estimatedProviderCostMicrousd).toBe(284_000);
    expect(wolfScene.minMillicredits).toBe(56_800);
    expect(
      computeFixedVisualSceneMillicredits({
        imageModel: "google:gemini-nano-banana-3",
        panelCount: 1,
        uncachedWolfForms: 2,
      }),
    ).toBe(71_000);

    // Harmonize-only, verify-only (F-004: single saved-panorama localization, not panelCount+1), and forms-only modes
    expect(
      estimateVisualSceneQuote({ imageModel: "google:gemini-nano-banana-3", mode: "harmonize" })
        .estimatedProviderCostMicrousd,
    ).toBe(132_000);
    expect(
      estimateVisualSceneQuote({ mode: "verify", panelCount: 1 }).estimatedProviderCostMicrousd,
    ).toBe(40_000);
    const verifyLargeCast = estimateVisualSceneQuote({ mode: "verify", panelCount: 3 });
    expect(verifyLargeCast.estimatedProviderCostMicrousd).toBe(60_000);
    expect(verifyLargeCast.maxHoldMillicredits).toBe(24_000);
    expect(
      estimateVisualSceneQuote({ mode: "forms", uncachedWolfForms: 2 })
        .estimatedProviderCostMicrousd,
    ).toBe(176_000);
  });

  test("credit_enforced settlements round to nearest whole credit while admin_metered telemetry stays exact", async () => {
    expect(roundMillicreditsToWholeCredit(0)).toBe(0);
    expect(roundMillicreditsToWholeCredit(250)).toBe(1_000);
    expect(roundMillicreditsToWholeCredit(73_512)).toBe(74_000);
    expect(roundMillicreditsToWholeCredit(69_240)).toBe(69_000);

    const customerId = "whole-credit-customer";
    await ensureCreditAccount(db, customerId, { isProducer: false });
    await recordDirectLedgerEntry(db, {
      userId: customerId,
      operationKind: "audio_track",
      targetId: "pack-whole",
      entryType: "purchase",
      billedMillicredits: 200_000,
      pricingSource: "stripe",
    });

    // 367,560 micro-USD -> 73,512 mCr raw -> 74,000 mCr (74 cr) whole-credit debit
    const holdUp = await reserveCreditHold(db, {
      idempotencyKey: "whole-round-up",
      userId: customerId,
      operationKind: "audio_track",
      targetId: "track-up",
      holdMillicredits: 100_000,
    });
    const settledUp = await settleCreditHold(db, {
      holdId: holdUp.hold.id,
      providerCostMicrousd: 367_560,
      pricingSource: "audio-provider",
    });
    expect(settledUp.ledgerEntry.billedMillicredits).toBe(74_000);
    expect(settledUp.ledgerEntry.providerCostMicrousd).toBe(367_560);
    expect(settledUp.account.purchasedMillicredits).toBe(126_000);

    // 346,200 micro-USD -> 69,240 mCr raw -> 69,000 mCr (69 cr) whole-credit debit
    const holdDown = await reserveCreditHold(db, {
      idempotencyKey: "whole-round-down",
      userId: customerId,
      operationKind: "audio_track",
      targetId: "track-down",
      holdMillicredits: 100_000,
    });
    const settledDown = await settleCreditHold(db, {
      holdId: holdDown.hold.id,
      providerCostMicrousd: 346_200,
      pricingSource: "audio-provider",
    });
    expect(settledDown.ledgerEntry.billedMillicredits).toBe(69_000);
    expect(settledDown.account.purchasedMillicredits).toBe(57_000);

    // Fractional maxBilledMillicredits cap (5,500 mCr) floors to 5,000 mCr (never exceeds cap)
    const holdCap = await reserveCreditHold(db, {
      idempotencyKey: "whole-cap-floor",
      userId: customerId,
      operationKind: "visual_scene",
      targetId: "scene-cap",
      holdMillicredits: 10_000,
    });
    const settledCap = await settleCreditHold(db, {
      holdId: holdCap.hold.id,
      providerCostMicrousd: 50_000,
      maxBilledMillicredits: 5_500,
      pricingSource: "visual-retry-cap",
    });
    expect(settledCap.ledgerEntry.billedMillicredits).toBe(5_000);
    expect(settledCap.account.purchasedMillicredits).toBe(52_000);

    // Legacy fractional balance drain floors collectible to whole credits (5,248 -> 5,000 mCr)
    const legacyUser = "whole-credit-legacy-dust";
    await ensureCreditAccount(db, legacyUser, { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 5_248, purchasedMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, legacyUser));
    const dustHold = await reserveCreditHold(db, {
      idempotencyKey: "whole-dust-drain",
      userId: legacyUser,
      operationKind: "visual_scene",
      targetId: "scene-dust",
      holdMillicredits: 5_000,
    });
    const dustSettled = await settleCreditHold(db, {
      holdId: dustHold.hold.id,
      providerCostMicrousd: 50_000, // 10,000 mCr raw > 5,248 balance
      pricingSource: "visual-provider",
    });
    expect(dustSettled.ledgerEntry.billedMillicredits).toBe(5_000);
    expect(dustSettled.account.grantMillicredits).toBe(248);

    // admin_metered telemetry preserves exact millicredits (73,512 mCr)
    const adminId = "whole-credit-admin";
    await ensureCreditAccount(db, adminId, { isProducer: true });
    const adminHold = await reserveCreditHold(db, {
      idempotencyKey: "whole-admin-exact",
      userId: adminId,
      operationKind: "audio_track",
      targetId: "track-admin",
      holdMillicredits: 100_000,
      isProducer: true,
    });
    const adminSettled = await settleCreditHold(db, {
      holdId: adminHold.hold.id,
      providerCostMicrousd: 367_560,
      pricingSource: "audio-provider",
    });
    expect(adminSettled.ledgerEntry.entryType).toBe("admin_telemetry");
    expect(adminSettled.ledgerEntry.billedMillicredits).toBe(73_512);
  });

  test("F-020: transferred pre-cutoff hold tranche preserves protected expired grant without letting post-cutoff base raid sibling protected funds", async () => {
    const userId = "f020-tranche-isolation-user";
    await ensureCreditAccount(db, userId, { isProducer: false });
    const cutoff = new Date(Date.now() - 5_000);
    const preCutoffAt = new Date(cutoff.getTime() - 2_000);

    // Account has 121 cr protected expired grant backing two pre-cutoff holds (H1=71cr, H3=50cr)
    // and 0 purchased/active grant.
    await db
      .update(schema.creditAccounts)
      .set({
        billingMode: "credit_enforced",
        grantMillicredits: 121_000,
        purchasedMillicredits: 27_000,
        heldMillicredits: 0,
        protectedExpiredGrantMillicredits: 0,
        protectedExpiredGrantCutoffAt: null,
      })
      .where(eq(schema.creditAccounts.userId, userId));

    const h1 = await reserveCreditHold(db, {
      idempotencyKey: "f020-h1",
      userId,
      operationKind: "visual_scene",
      targetId: "scene-h1",
      holdMillicredits: 71_000,
      fixedPrice: true,
    });
    const h3 = await reserveCreditHold(db, {
      idempotencyKey: "f020-h3",
      userId,
      operationKind: "visual_scene",
      targetId: "scene-h3",
      holdMillicredits: 50_000,
      fixedPrice: true,
    });
    await db
      .update(schema.creditHolds)
      .set({ createdAt: preCutoffAt })
      .where(eq(schema.creditHolds.id, h1.hold.id));
    await db
      .update(schema.creditHolds)
      .set({ createdAt: preCutoffAt })
      .where(eq(schema.creditHolds.id, h3.hold.id));

    // Mark the 121 cr monthly grant as protected expired with cutoff after H1/H3.
    await db
      .update(schema.creditAccounts)
      .set({
        protectedExpiredGrantMillicredits: 121_000,
        protectedExpiredGrantCutoffAt: cutoff,
      })
      .where(eq(schema.creditAccounts.userId, userId));

    // Post-cutoff sibling H2 reserves 27 cr base from purchased balance (createdAt > cutoff).
    const h2 = await reserveCreditHold(db, {
      idempotencyKey: "f020-h2",
      userId,
      operationKind: "visual_scene",
      targetId: "scene-h2",
      holdMillicredits: 27_000,
      fixedPrice: true,
    });
    expect(h2.hold.createdAt.getTime()).toBeGreaterThan(cutoff.getTime());

    // Transfer 44 cr wolf-form tranche from pre-cutoff H1 -> post-cutoff H2, then release H1's 27 cr base.
    const xfer = await transferCreditHoldPortion(db, {
      fromHoldId: h1.hold.id,
      toHoldId: h2.hold.id,
      transferMillicredits: 44_000,
    });
    expect(xfer.transferredMillicredits).toBe(44_000);
    const releasedH1 = await releaseCreditHold(db, { holdId: h1.hold.id });
    // H1's 27 cr base is swept; H2's 44 cr transferred tranche + H3's 50 cr = 94 cr remain protected!
    expect(releasedH1?.account.protectedExpiredGrantMillicredits).toBe(94_000);
    expect(releasedH1?.account.grantMillicredits).toBe(94_000);

    // Retain all 27 cr purchased credits alongside the 94 cr protected expired grant (44 cr
    // transferred tranche on H2 + 50 cr on H3). Because `maxProtectedForHoldMc` caps H2's
    // protected consumption strictly at 44 cr, settling H2 (71 cr) MUST debit exactly 44 cr
    // from protected expired grant and 27 cr from purchased credits, leaving H3's 50 cr intact!
    // (Without `maxProtectedForHoldMc`, H2 would greedily consume 71 cr from protected grant.)
    const settledH2 = await settleCreditHold(db, {
      holdId: h2.hold.id,
      providerCostMicrousd: 100_000,
      pricingSource: "visual-render-journal",
    });
    expect(settledH2.ledgerEntry.billedMillicredits).toBe(71_000);
    expect(settledH2.ledgerEntry.monthlyDeltaMillicredits).toBe(-44_000);
    expect(settledH2.ledgerEntry.purchasedDeltaMillicredits).toBe(-27_000);
    expect(settledH2.account.grantMillicredits).toBe(50_000);
    expect(settledH2.account.purchasedMillicredits).toBe(0);
    expect(settledH2.account.protectedExpiredGrantMillicredits).toBe(50_000);

    // H3's 50 cr protected expired grant remains completely intact and settles in full!
    const settledH3 = await settleCreditHold(db, {
      holdId: h3.hold.id,
      providerCostMicrousd: 100_000,
      pricingSource: "visual-render-journal",
    });
    expect(settledH3.ledgerEntry.billedMillicredits).toBe(50_000);
    expect(settledH3.account.grantMillicredits).toBe(0);
    expect(settledH3.account.protectedExpiredGrantMillicredits).toBe(0);
    expect(settledH3.account.protectedExpiredGrantCutoffAt).toBeNull();
  });
});
