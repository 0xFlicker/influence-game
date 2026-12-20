import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { GameState, Phase, type GameTurnIntentV1 } from "@influence/engine";
import { completedWerewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { computeRenderCostMicrousd } from "@influence/engine/credit-metering";
import type { RenderExecution } from "@influence/engine/render-execution-config";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createRenderJobRoutes } from "../routes/render-jobs.js";
import { executeProductionMedia } from "../game-mcp/production-media-contracts.js";
import { writeProductionRender } from "../game-mcp/render-order-contracts.js";
import {
  AudioTrackConflict,
  preflightSparseAudioGenerate,
  previewAudioTrack,
  queueAudioBackfill,
  queueSparseAudioGenerate,
  retryAudioTrack,
  runAudioTrack,
  selectSparseAudioSourceLines,
} from "../services/audio-tracks.js";
import { AudioProviderFailure } from "../services/audio-provider.js";
import type { GeminiBatchClient } from "../services/audio-gemini-batch.js";
import { readAudioPublication } from "../services/audio-publication.js";
import { audioRecipe, audioSourceHash, readAudioSource } from "../services/audio-source.js";
import { freezeLiveVoices, previewGameVoices } from "../services/audio-voices.js";
import {
  GOOGLE_TTS_MODEL,
  VOICE_ASSIGNMENT_VERSION,
  VOICE_CATALOG_VERSION,
  type VoiceAssignment,
} from "@influence/engine/voice-catalog";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { cutSource } from "@influence/engine/house-cuts/source";
import { newCutTrialJournal } from "@influence/engine/house-cuts/trial";
import type { ProductionExportDescriptor } from "@influence/engine/production-moments/export";
import { readJson, storeBinary, storeJson } from "../services/payload-storage.js";
import {
  activateAudioClipTake,
  enqueueAudioClipRetake,
  readAudioClipTakes,
  runAudioClipRetakeJob,
} from "../services/audio-clip-retake.js";
import {
  CreditAccountPausedError,
  InsufficientCreditsError,
  ensureCreditAccount,
  estimateRenderOrderQuote,
  recordDirectLedgerEntry,
  renderJobHoldKey,
  reserveCreditHold,
  settleCreditHold,
  STUDIO_SESSION_ID_HEADER,
} from "../services/credit-metering.js";
import {
  claimRenderJob,
  createPreparingRenderJob,
  createRenderJob,
  failRenderJob,
  finalizeRenderJobHold,
  outputTarget,
  queueRenderJob,
  requestRenderFinalization,
  retryRenderJob,
  verifyPendingRenderById,
} from "../services/render-jobs.js";
import { orderProductionRender } from "../services/production-render-order.js";
import { dispatchRenderJobs } from "../services/render-job-dispatch.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { controlVisualMedia } from "../services/visual-media-repair.js";
import { enqueueBatchVisuals, planStudioMedia } from "../services/production-media-planner.js";
import { readProductionTasks } from "../services/production-tasks.js";
import { backfillHouseCuts, recoverHouseCuts } from "../services/house-cut-recovery.js";
import { buildInfluenceProductionSourceSnapshot } from "../services/influence-production-source.js";
import { freezeProductionSelection } from "../services/production-export-selection.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { createInitialGameExecutionStateV1 } from "../services/game-turn-commit.js";
import { setRenderObjectStorageForTests } from "../services/render-object-storage.js";
import { setPayloadObjectStoreForTests, storeFields } from "../services/payload-storage.js";
import { insertCanonicalEventRows, insertOwner } from "./durable-run-test-utils.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { MemoryPayloadStore, testPayloadStore } from "./payload-test-store.js";
import { setupTestDB } from "./test-utils.js";

const FAKE_MP3 = Buffer.from([
  0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x64,
]);
const WORKER_DIGEST = `sha256:${"a".repeat(64)}` as const;

const batchExecution: RenderExecution = {
  environment: "staging",
  mode: "remote",
  network: "direct",
  configDigest: WORKER_DIGEST,
  targets: { trailer: "aws-batch", "studio-export": "aws-batch" },
};

let db: DrizzleDB;
let app: Hono<AuthEnv>;
let producerToken: string;
const originalFetch = globalThis.fetch;
const savedEnv = {
  JWT_SECRET: process.env.JWT_SECRET,
  RENDER_JOB_WORKER_DIGEST: process.env.RENDER_JOB_WORKER_DIGEST,
  RENDER_JOB_DISPATCH_URL: process.env.RENDER_JOB_DISPATCH_URL,
  RENDER_JOB_DISPATCH_SECRET: process.env.RENDER_JOB_DISPATCH_SECRET,
  INFLUENCE_DEPLOYMENT_ENVIRONMENT: process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT,
  RENDER_OBJECT_BUCKET: process.env.RENDER_OBJECT_BUCKET,
  AWS_ASYNC_JOBS_QUEUE_URL: process.env.AWS_ASYNC_JOBS_QUEUE_URL,
  HOUSE_ASYNC_JOBS_QUEUE_URL: process.env.HOUSE_ASYNC_JOBS_QUEUE_URL,
};

async function seedCompletedInfluenceGame(
  dbConn: DrizzleDB,
  slugPrefix: string,
  options?: { extraLines?: number },
) {
  const gameId = `${slugPrefix}-${randomUUID().slice(0, 8)}`;
  await dbConn.insert(schema.games).values({
    id: gameId,
    slug: gameId,
    gameKind: "influence",
    status: "completed",
    maxPlayers: 2,
    config: JSON.stringify({ visibility: "public" }),
  });
  const ownerEpoch = await insertOwner(dbConn, gameId);
  const players = [
    { id: `${gameId}-p1`, name: "Alice" },
    { id: `${gameId}-p2`, name: "Bob" },
  ];
  const state = new GameState(players, { gameId });
  state.startRound();
  await dbConn.insert(schema.gamePlayers).values(
    players.map((player) => ({
      id: player.id,
      gameId,
      persona: JSON.stringify({ name: player.name, personaKey: "honest" }),
      agentConfig: "{}",
    })),
  );
  const events = state.getCanonicalEvents();
  await insertCanonicalEventRows(dbConn, gameId, ownerEpoch, events);
  const execution = createInitialGameExecutionStateV1({
    gameId,
    ownerEpoch,
    xstateSnapshot: { value: "lobby" },
    cursor: { version: 1, kind: "phase_enter", actor: "lobby" },
  });
  const hash = `sha256:${"a".repeat(64)}`;
  const now = new Date().toISOString();
  const lines = [
    { speaker: players[0]!.id, text: "Welcome to the floor, everyone. Let us set the pace." },
    { speaker: players[1]!.id, text: "I hear you clearly. Let us see who holds their nerve." },
    ...Array.from({ length: options?.extraLines ?? 0 }, (_, idx) => ({
      speaker: players[idx % players.length]!.id,
      text: `Extra studio moment ${idx + 1} for sparse selection verification.`,
    })),
  ];
  for (let i = 0; i < lines.length; i += 1) {
    const seq = i + 1;
    const turnId = `${gameId}-turn-${seq}`;
    const intent: GameTurnIntentV1 = {
      version: 1,
      gameId,
      turnId,
      turnSequence: seq,
      seed: "hardening-seed",
      baseHeads: execution.heads,
      branch: { version: 1, kind: "engine", action: "round_start" },
      actorIds: [],
      targetIds: [],
      handles: [],
      participantIds: [],
      providerSubcalls: [],
    };
    await dbConn.insert(schema.gameTurns).values(
      await storeFields(
        {
          id: turnId,
          gameId,
          turnSequence: seq,
          plannedOwnerEpoch: ownerEpoch,
          committedOwnerEpoch: ownerEpoch,
          baseEventSequence: events.length,
          baseDialogueSequence: seq - 1,
          basePublicationSequence: 0,
          intent,
          intentHash: hash,
          effectHash: hash,
          status: "committed" as const,
          committedAt: now,
          commitResult: {
            version: 1 as const,
            gameId,
            turnId,
            turnSequence: seq,
            intentHash: hash,
            effectHash: hash,
            committedAt: now,
            state: execution,
            canonicalEvents: [],
            dialogueSequences: [],
            publications: [],
            alreadyCommitted: false,
          },
        },
        { intent: "json-gzip", commitResult: "json-gzip" },
      ),
    );
    await dbConn.insert(schema.transcripts).values({
      gameId,
      gameTurnId: turnId,
      gameTurnTranscriptOrdinal: 1,
      entrySequence: seq,
      round: state.round,
      phase: Phase.LOBBY,
      scope: "public",
      fromPlayerId: lines[i]!.speaker,
      speakerPlayerId: lines[i]!.speaker,
      audiencePlayerIds: [],
      text: lines[i]!.text,
      thinking: null,
      timestamp: seq * 1000,
      safeContext: { version: 1 },
    });
  }
  return { gameId };
}

beforeEach(async () => {
  db = await setupTestDB();
  setPayloadObjectStoreForTests(new MemoryPayloadStore());
  setRenderObjectStorageForTests(undefined);
  setCloudJobTransportForTests(null);
  process.env.JWT_SECRET = "studio-metering-hardening-test-secret-0123456789";
  process.env.RENDER_JOB_WORKER_DIGEST = WORKER_DIGEST;
  delete process.env.AWS_ASYNC_JOBS_QUEUE_URL;
  delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;

  await db.insert(schema.users).values({
    id: "producer-user",
    displayName: "Producer Operator",
  });
  await grantTestAuthority(db, "producer-user", [], "producer");
  producerToken = await createSessionToken("producer-user");

  app = new Hono<AuthEnv>();
  app.route("/", createProductionStudioRoutes(db, { execution: batchExecution }));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setPayloadObjectStoreForTests(testPayloadStore);
  setRenderObjectStorageForTests(undefined);
  setCloudJobTransportForTests(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Pass A metering, render retry, sparse audio, and retake hardening", () => {
  test("A-2: retryRenderJob rolls back preparing and queued transitions atomically when credit reservation rejects", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a2-render-retry");
    await ensureCreditAccount(db, "producer-user", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", purchasedMillicredits: 0, grantMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    // 1. Preparing branch (input = null, prepareInput != null)
    const prepJob = await createPreparingRenderJob(db, {
      gameId,
      userId: "producer-user",
      requestKey: "a2-prep-1",
      rendererDigest: WORKER_DIGEST,
      prepareInput: {
        version: 1,
        requestHash: `sha256:${"1".repeat(64)}`,
        descriptor: {
          schema: "house.production-selection",
          version: 1,
          gameKind: "influence",
          gameId,
          audience: "public",
          sourceSnapshot: {
            kind: "influence",
            eventSequence: 1,
            dialogueSequence: 1,
            publicationSequence: 0,
          },
          momentIds: [],
          selection: { mode: "ids", thinking: false, ids: [] },
          settings: {
            width: 720,
            height: 1280,
            fps: 30,
            reducedMotion: false,
            music: true,
            volume: 0.75,
            profile: { ending: "finish-score", overrides: {} },
          },
          copy: {},
          recordings: [],
          annotations: [],
          hash: `sha256:${"1".repeat(64)}`,
        },
        files: [],
      },
    });
    await db
      .update(schema.renderJobs)
      .set({ state: "failed", failure: "prep_failed" })
      .where(eq(schema.renderJobs.id, prepJob.id));

    await expect(
      retryRenderJob(db, prepJob.id, prepJob.executionId, batchExecution),
    ).rejects.toThrow(InsufficientCreditsError);

    const [prepAfter] = await db.select().from(schema.renderJobs).where(eq(schema.renderJobs.id, prepJob.id));
    expect(prepAfter!.state).toBe("failed");
    expect(prepAfter!.executionId).toBe(prepJob.executionId);
    const prepHolds = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.targetId, prepJob.id));
    expect(prepHolds).toHaveLength(0);

    // 2. Frozen-input queued branch with paused account
    setRenderObjectStorageForTests({
      async upload() {
        return { url: "https://storage.test/upload", headers: {} };
      },
      async download() {
        return "https://storage.test/download";
      },
      async verify() {},
    });
    const payloadBuf = Buffer.from("{}");
    const payloadSha = createHash("sha256").update(payloadBuf).digest("hex");
    const frozenJob = await createRenderJob(db, {
      gameId,
      userId: "producer-user",
      requestKey: "a2-frozen-1",
      rendererDigest: WORKER_DIGEST,
      input: {
        version: 1,
        workload: "studio-export",
        selectionHash: `sha256:${"2".repeat(64)}`,
        files: [{ path: "manifest.json", sha256: payloadSha, byteLength: payloadBuf.byteLength }],
      },
    });
    await db
      .update(schema.renderJobs)
      .set({ state: "failed", failure: "worker_failed" })
      .where(eq(schema.renderJobs.id, frozenJob.id));
    await db
      .update(schema.creditAccounts)
      .set({ paused: true, purchasedMillicredits: 1_000_000 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    await expect(
      retryRenderJob(db, frozenJob.id, frozenJob.executionId, batchExecution),
    ).rejects.toThrow(CreditAccountPausedError);

    const [frozenAfter] = await db.select().from(schema.renderJobs).where(eq(schema.renderJobs.id, frozenJob.id));
    expect(frozenAfter!.state).toBe("failed");
    expect(frozenAfter!.executionId).toBe(frozenJob.executionId);
    const frozenHolds = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.targetId, frozenJob.id));
    expect(frozenHolds).toHaveLength(0);
  });

  test("A-3: exitedBeforeClaim releases only the failed execution's hold atomically without touching a concurrent retry hold", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a3-dispatch-hold");
    const job = await createRenderJob(db, {
      gameId,
      userId: "producer-user",
      requestKey: "a3-job-1",
      rendererDigest: WORKER_DIGEST,
      input: {
        version: 1,
        workload: "studio-export",
        selectionHash: `sha256:${"3".repeat(64)}`,
        files: [{ path: "manifest.json", sha256: "d".repeat(64), byteLength: 2 }],
      },
    });
    const execA = job.executionId;
    const execB = randomUUID();
    await reserveCreditHold(db, {
      idempotencyKey: renderJobHoldKey(job.id, execA),
      userId: "producer-user",
      gameId,
      operationKind: "render_export",
      targetId: job.id,
      holdMillicredits: 5_000,
      isProducer: true,
    });
    await reserveCreditHold(db, {
      idempotencyKey: renderJobHoldKey(job.id, execB),
      userId: "producer-user",
      gameId,
      operationKind: "render_export",
      targetId: job.id,
      holdMillicredits: 5_000,
      isProducer: true,
    });

    // Finalizing execA must release execA's hold ONLY and leave execB's hold untouched
    await finalizeRenderJobHold(db, { ...job, executionId: execA, claimedAt: null }, "failed", new Date());
    const [holdA] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(job.id, execA)));
    const [holdB] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(job.id, execB)));
    expect(holdA!.state).toBe("released");
    expect(holdB!.state).toBe("held");

    // End-to-end dispatchRenderJobs exitedBeforeClaim atomically fails job and releases its execution hold
    await db
      .update(schema.renderJobs)
      .set({ executionId: execB, state: "queued" })
      .where(eq(schema.renderJobs.id, job.id));
    process.env.RENDER_JOB_DISPATCH_URL = "https://dispatch.example.test/submit";
    process.env.RENDER_JOB_DISPATCH_SECRET = "dispatch-test-secret-01234567890123456789";
    process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT = "staging";
    globalThis.fetch = Object.assign(
      async () =>
        new Response(
          JSON.stringify({
            state: "submitted",
            batchId: randomUUID(),
            executionStatus: "FAILED",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      { preconnect: originalFetch.preconnect },
    );
    await dispatchRenderJobs(db);

    const [afterDispatch] = await db.select().from(schema.renderJobs).where(eq(schema.renderJobs.id, job.id));
    const [holdBAfter] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(job.id, execB)));
    expect(afterDispatch!.state).toBe("failed");
    expect(afterDispatch!.failure).toBe("worker_exited_before_claim");
    expect(holdBAfter!.state).toBe("released");
  });

  test("A-4: retryAudioTrack reserves a fresh credit hold via HTTP and MCP, enforces credits, and settles on completion", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a4-retry-hold");
    const preview = await previewAudioTrack(db, gameId);
    const sessionId = randomUUID();
    const trackId = await queueAudioBackfill(db, gameId, "producer-user", preview.previewHash, {
      studioSessionId: sessionId,
    });

    // Fail the track so its original hold is released
    const ranFail = await runAudioTrack(
      db,
      async () => {
        throw new Error("Simulated provider outage");
      },
      undefined,
      trackId,
    );
    expect(ranFail).toBe(true);
    const [failedTrack] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, trackId));
    expect(failedTrack!.status).toBe("failed");

    // Put operator into credit_enforced with 0 balance -> HTTP route & MCP must reject and keep track failed
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", purchasedMillicredits: 0, grantMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    const retryHttpFail = await app.request(`/api/admin/production/games/${gameId}/audio/${trackId}/retry`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${producerToken}`,
        [STUDIO_SESSION_ID_HEADER]: sessionId,
      },
    });
    expect(retryHttpFail.status).toBe(402);

    const mcpFail = await executeProductionMedia(
      db,
      "producer-user",
      "generate_production_audio",
      { gameIdOrSlug: gameId, action: "retry", trackId },
    );
    expect(mcpFail.structuredContent).toMatchObject({ status: "rejected", code: "insufficient_credits" });

    // Grant sufficient credits -> HTTP retry reserves a fresh hold and succeeds
    await recordDirectLedgerEntry(db, {
      userId: "producer-user",
      operationKind: "audio_track",
      targetId: "grant-for-retry",
      entryType: "grant",
      billedMillicredits: 100_000,
      pricingSource: "test-grant",
    });
    const retryHttpOk = await app.request(`/api/admin/production/games/${gameId}/audio/${trackId}/retry`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${producerToken}`,
        [STUDIO_SESSION_ID_HEADER]: sessionId,
      },
    });
    expect(retryHttpOk.status).toBe(202);

    const holdsBeforeRun = await db
      .select()
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.operationKind, "audio_track"), eq(schema.creditHolds.targetId, trackId)));
    const activeRetryHolds = holdsBeforeRun.filter((h) => h.state === "held");
    expect(activeRetryHolds).toHaveLength(1);
    expect(activeRetryHolds[0]!.studioSessionId).toBe(sessionId);

    const ranOk = await runAudioTrack(
      db,
      async (recipe) => ({
        bytes: FAKE_MP3,
        durationMs: 1_500,
        evidence: { provider: "test-double", momentId: recipe.momentId },
      }),
      undefined,
      trackId,
    );
    expect(ranOk).toBe(true);

    const holdsAfterRun = await db
      .select()
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.operationKind, "audio_track"), eq(schema.creditHolds.targetId, trackId)));
    expect(holdsAfterRun.some((h) => h.state === "held" || h.state === "uncertain")).toBe(false);
    const settledRetryHold = holdsAfterRun.find((h) => h.id === activeRetryHolds[0]!.id);
    expect(settledRetryHold?.state).toBe("captured");
    const retryLedgerEntries = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(eq(schema.creditLedgerEntries.holdId, activeRetryHolds[0]!.id));
    expect(retryLedgerEntries).toHaveLength(1);
    expect(retryLedgerEntries[0]!.entryType).toBe("debit");
    expect(retryLedgerEntries[0]!.billedMillicredits).toBeGreaterThan(0);
  });

  test("A-5: queueSparseAudioGenerate rejects a second distinct queued request while allowing idempotent replay and settles cleanly", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a5-sparse-queue");
    const preview = await previewAudioTrack(db, gameId);
    const [m1, m2] = preview.source.lines.map((l) => l.momentId);
    expect(m1).toBeDefined();
    expect(m2).toBeDefined();

    const first = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "sparse-req-1",
      coverage: "partial",
      momentIds: [m1!],
    });
    expect(first.queuedClipCount).toBe(1);

    // Same requestId replays idempotently without creating a second hold
    const replay = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "sparse-req-1",
      coverage: "partial",
      momentIds: [m1!],
    });
    expect(replay.trackId).toBe(first.trackId);

    // Distinct requestId while track is still queued MUST be rejected with AudioTrackConflict
    await expect(
      queueSparseAudioGenerate(db, gameId, "producer-user", {
        requestId: "sparse-req-2",
        coverage: "partial",
        momentIds: [m2!],
      }),
    ).rejects.toThrow(AudioTrackConflict);

    const openHolds = await db
      .select()
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.operationKind, "audio_track"), eq(schema.creditHolds.targetId, first.trackId)));
    expect(openHolds).toHaveLength(1);
    expect(openHolds[0]!.state).toBe("held");

    await runAudioTrack(
      db,
      async (recipe) => ({
        bytes: FAKE_MP3,
        durationMs: 1_200,
        evidence: { provider: "test-double", momentId: recipe.momentId },
      }),
      undefined,
      first.trackId,
    );

    const settledHolds = await db
      .select()
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.operationKind, "audio_track"), eq(schema.creditHolds.targetId, first.trackId)));
    expect(settledHolds).toHaveLength(1);
    expect(settledHolds[0]!.state).toBe("captured");
  });

  test("A-6 & A-7: retake preemption bounds provider calls to 3 (exempting pre-dispatch aborts) and direction_meta stores zero dialogue text", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a6-a7-retake");
    const preview = await previewAudioTrack(db, gameId);
    const targetLine = preview.source.lines[0]!;

    // A-6: Enqueue retake, hit 2 pre-dispatch aborts + 3 in-flight aborts, verify 4th claim terminates without 4th provider call
    const retake = await enqueueAudioClipRetake(db, gameId, "producer-user", {
      requestId: "retake-preempt-1",
      momentIds: [targetLine.momentId],
      autoActivate: false,
      direction: { style: "Urgent whisper" },
    });

    let providerCalls = 0;
    // Two confirmed pre-dispatch aborts -> 0 provider calls, 0 attempts consumed
    for (let i = 0; i < 2; i++) {
      const preAbort = new AbortController();
      preAbort.abort(new Error("SIGTERM before dispatch"));
      await runAudioClipRetakeJob(db, {
        onlyJobId: retake.jobId,
        signal: preAbort.signal,
        provider: async () => {
          providerCalls++;
          return { bytes: FAKE_MP3, durationMs: 1_000, evidence: { provider: "test-double" } };
        },
      });
    }
    expect(providerCalls).toBe(0);

    // Three in-flight aborts -> 3 dispatched attempts recorded, job requeued each time
    for (let i = 0; i < 3; i++) {
      const inFlightAbort = new AbortController();
      await runAudioClipRetakeJob(db, {
        onlyJobId: retake.jobId,
        signal: inFlightAbort.signal,
        provider: async () => {
          providerCalls++;
          inFlightAbort.abort(new Error("SIGTERM mid-provider-call"));
          throw new Error("aborted in-flight");
        },
      });
    }
    expect(providerCalls).toBe(3);

    // Fourth claim must see allowance exhausted and fail cleanly WITHOUT making a 4th provider call
    await runAudioClipRetakeJob(db, {
      onlyJobId: retake.jobId,
      provider: async () => {
        providerCalls++;
        return { bytes: FAKE_MP3, durationMs: 1_000, evidence: { provider: "test-double" } };
      },
    });
    expect(providerCalls).toBe(3);

    const [failedRetake] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, retake.jobId));
    expect(failedRetake!.status).toBe("failed");
    expect(failedRetake!.failure).toContain("attempt allowance");

    const retakeHolds = await db
      .select()
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.operationKind, "audio_clip_retake"), eq(schema.creditHolds.targetId, retake.jobId)));
    expect(retakeHolds).toHaveLength(1);
    expect(retakeHolds[0]!.state).toBe("captured");

    // A-7: Directed retake with vocalCuesText must NOT store dialogue body in SQL direction_meta JSONB,
    // while readAudioClipTakes hydrates vocalCuesText cleanly from the private payload recipe object.
    const vocalCues = `<sigh> ${targetLine.text}`;
    const directed = await enqueueAudioClipRetake(db, gameId, "producer-user", {
      requestId: "retake-directed-a7",
      momentIds: [targetLine.momentId],
      autoActivate: false,
      direction: {
        style: "Measured tension",
        vocalCuesText: vocalCues,
      },
    });
    await runAudioClipRetakeJob(db, {
      onlyJobId: directed.jobId,
      provider: async () => ({
        bytes: FAKE_MP3,
        durationMs: 1_400,
        evidence: { provider: "google", effectiveServiceTier: "standard" },
      }),
    });

    const versionsRows = await db.select().from(schema.gameAudioVersions);
    expect(versionsRows).toHaveLength(1);
    const sqlDirectionMeta = versionsRows[0]!.directionMeta;
    expect(sqlDirectionMeta?.vocalCuesApplied).toBe(true);
    expect(sqlDirectionMeta?.vocalCuesText).toBeUndefined();
    expect(JSON.stringify(sqlDirectionMeta)).not.toContain("Welcome to the floor");

    const takesView = await readAudioClipTakes(db, gameId, targetLine.momentId);
    expect(takesView.takes).toHaveLength(1);
    expect(takesView.takes[0]!.direction?.vocalCuesApplied).toBe(true);
    expect(takesView.takes[0]!.direction?.vocalCuesText).toBe(vocalCues);
  });

  test("A-4: retrying a failed metered sparse generation on a live-origin track enforces credit admission and settles", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a4-live-track");
    await freezeLiveVoices(db, gameId);

    const [beforeTrack] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.gameId, gameId));
    expect(beforeTrack?.id).toBeTruthy();
    const liveTrackId = beforeTrack!.id;
    expect(beforeTrack?.mode).toBe("live");
    expect(beforeTrack?.active).toBe(true);

    const source = await readAudioSource(db, gameId);
    expect(source.lines.length).toBeGreaterThanOrEqual(2);

    // Queue metered sparse generation onto the active live-origin track
    const sparse = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "a4-live-sparse-1",
      coverage: "partial",
      momentIds: [source.lines[0]!.momentId],
    });
    expect(sparse.trackId).toBe(liveTrackId);

    // Fail the track via non-retryable provider failure -> initial hold settles/releases
    await runAudioTrack(
      db,
      async () => {
        throw new AudioProviderFailure("fatal test error", false, { fatal: true }, { status: 500 });
      },
      undefined,
      liveTrackId,
    );
    const [failedTrack] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, liveTrackId));
    expect(failedTrack?.mode).toBe("live");
    expect(failedTrack?.status).toBe("failed");

    // Switch operator to credit_enforced with 0 available credits -> retry MUST fail closed without requeueing!
    await ensureCreditAccount(db, "producer-user", { isProducer: true });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", purchasedMillicredits: 0, grantMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    await expect(
      retryAudioTrack(db, gameId, liveTrackId, { userId: "producer-user" }),
    ).rejects.toThrow(InsufficientCreditsError);

    const [stillFailed] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, liveTrackId));
    expect(stillFailed?.status).toBe("failed");

    // Top up credits -> retry reserves a fresh hold, runs worker, and captures a debit entry
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 500_000 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    await retryAudioTrack(db, gameId, liveTrackId, { userId: "producer-user" });

    const holdsBeforeRun = await db
      .select()
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.operationKind, "audio_track"), eq(schema.creditHolds.targetId, liveTrackId)));
    const retryHold = holdsBeforeRun.find((h) => h.state === "held");
    expect(retryHold).toBeDefined();

    await runAudioTrack(
      db,
      async () => ({ bytes: FAKE_MP3, durationMs: 1_200, evidence: { provider: "test-double" } }),
      undefined,
      liveTrackId,
    );

    const [settledRetryHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, retryHold!.id));
    expect(settledRetryHold?.state).toBe("captured");

    const debits = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(and(eq(schema.creditLedgerEntries.holdId, retryHold!.id), eq(schema.creditLedgerEntries.entryType, "debit")));
    expect(debits).toHaveLength(1);
  });

  test("A-5 & A-9: sparse generation rejects coverage promotion during unsettled running track and rejects mismatched requestId replays", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a5-a9-sparse");
    const source = await readAudioSource(db, gameId);
    expect(source.lines.length).toBeGreaterThanOrEqual(2);
    const m0 = source.lines[0]!.momentId;
    const m1 = source.lines[1]!.momentId;

    const first = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "a9-req-1",
      coverage: "partial",
      momentIds: [m0],
    });
    expect(first.queuedClipCount).toBe(1);

    // A-9: Exact replay with identical inputs returns idempotently
    const exactReplay = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "a9-req-1",
      coverage: "partial",
      momentIds: [m0],
    });
    expect(exactReplay.trackId).toBe(first.trackId);

    // A-9: Reusing the same requestId with changed momentIds OR coverage MUST fail closed!
    await expect(
      queueSparseAudioGenerate(db, gameId, "producer-user", {
        requestId: "a9-req-1",
        coverage: "partial",
        momentIds: [m1],
      }),
    ).rejects.toThrow(AudioTrackConflict);
    await expect(
      queueSparseAudioGenerate(db, gameId, "producer-user", {
        requestId: "a9-req-1",
        coverage: "full",
      }),
    ).rejects.toThrow(AudioTrackConflict);

    // Run worker so track completes cleanly, then simulate the A-5 race window:
    // every clip has activeVersionId set, track is still "running" with an unexpired lease and open hold.
    await runAudioTrack(
      db,
      async () => ({ bytes: FAKE_MP3, durationMs: 1_100, evidence: { provider: "test-double" } }),
      undefined,
      first.trackId,
    );
    const second = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "a5-req-2",
      coverage: "partial",
      momentIds: source.lines.map((l) => l.momentId),
    });
    expect(second.trackId).toBe(first.trackId);

    // Put track into running with unexpired lease AND fill activeVersionId on every clip
    // BEFORE terminal settlement runs (exact window between last clip commit and finalizeAudioTrackMetering).
    await db
      .update(schema.gameAudioTracks)
      .set({
        status: "running",
        leaseId: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(schema.gameAudioTracks.id, first.trackId));
    const allClips = await db
      .select()
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.trackId, first.trackId));
    for (const clip of allClips) {
      if (clip.activeVersionId) continue;
      const [ver] = await db
        .insert(schema.gameAudioVersions)
        .values({
          clipId: clip.id,
          recipeHash: clip.recipeHash,
          recipe: clip.recipe,
          costMicrousd: 1_000,
          unpriced: false,
          audio: await storeBinary(FAKE_MP3),
          durationMs: 1_000,
          contentType: "audio/mpeg",
        })
        .returning({ id: schema.gameAudioVersions.id });
      await db
        .update(schema.gameAudioClips)
        .set({ status: "ready", activeVersionId: ver!.id })
        .where(eq(schema.gameAudioClips.id, clip.id));
    }

    // Requesting full coverage during this unsettled window MUST reject instead of flipping status to "ready"!
    await expect(
      queueSparseAudioGenerate(db, gameId, "producer-user", {
        requestId: "a5-promote-race",
        coverage: "full",
      }),
    ).rejects.toThrow(AudioTrackConflict);

    const [trackAfterRace] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, first.trackId));
    expect(trackAfterRace?.status).toBe("running");
    expect(trackAfterRace?.coverage).toBe("partial");
  });

  test("A-6: retake attempt allowance persists across active-track replacement between worker claims", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a6-track-swap");
    const source = await readAudioSource(db, gameId);
    const targetLine = source.lines[0]!;

    const retake = await enqueueAudioClipRetake(db, gameId, "producer-user", {
      requestId: "a6-swap-req",
      momentIds: [targetLine.momentId],
      autoActivate: true,
    });

    let providerCalls = 0;
    // Consume 2 in-flight aborted attempts on the initial track (Track A)
    for (let i = 0; i < 2; i++) {
      const ctrl = new AbortController();
      await runAudioClipRetakeJob(db, {
        onlyJobId: retake.jobId,
        signal: ctrl.signal,
        provider: async () => {
          providerCalls++;
          ctrl.abort(new Error("SIGTERM on Track A"));
          throw new Error("aborted on Track A");
        },
      });
    }
    expect(providerCalls).toBe(2);

    const [jobOnTrackA] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, retake.jobId));
    const trackAId = jobOnTrackA!.trackId!;
    const [trackARow] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, trackAId));

    // Simulate a refresh replacing the active track with Track B between claims!
    await db
      .update(schema.gameAudioTracks)
      .set({ active: false })
      .where(eq(schema.gameAudioTracks.id, trackAId));
    const [trackB] = await db
      .insert(schema.gameAudioTracks)
      .values({
        gameId,
        mode: "backfill",
        coverage: "partial",
        status: "ready",
        active: true,
        voices: trackARow!.voices,
        manifest: await storeJson(source),
        budgetUsd: 5,
        throughEventSequence: source.throughEventSequence,
        readyEventSequence: source.throughEventSequence,
        createdById: "producer-user",
      })
      .returning();
    expect(trackB!.id).not.toBe(trackAId);

    // 3rd in-flight abort runs on Track B (new physical clipId) -> consumes 3rd and final attempt
    const ctrl3 = new AbortController();
    await runAudioClipRetakeJob(db, {
      onlyJobId: retake.jobId,
      signal: ctrl3.signal,
      provider: async () => {
        providerCalls++;
        ctrl3.abort(new Error("SIGTERM on Track B"));
        throw new Error("aborted on Track B");
      },
    });
    expect(providerCalls).toBe(3);

    // 4th claim on Track B MUST see all 3 attempts consumed across Track A + Track B and fail WITHOUT calling provider!
    await runAudioClipRetakeJob(db, {
      onlyJobId: retake.jobId,
      provider: async () => {
        providerCalls++;
        return { bytes: FAKE_MP3, durationMs: 1_000, evidence: { provider: "should-not-run" } };
      },
    });
    expect(providerCalls).toBe(3);

    const [failedJob] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, retake.jobId));
    expect(failedJob?.status).toBe("failed");
    expect(failedJob?.failure).toContain("attempt allowance");
  });

  test("A-10: overlapping track generation and clip retake by separate operators settle strictly their own provider attempts", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a10-overlap");
    await db.insert(schema.users).values({ id: "retake-operator", displayName: "Retake Operator" });
    await grantTestAuthority(db, "retake-operator", [], "producer");

    const source = await readAudioSource(db, gameId);
    expect(source.lines.length).toBeGreaterThanOrEqual(2);
    const trackMoment = source.lines[0]!;
    const retakeMoment = source.lines[1]!;

    // Operator A starts metered sparse generation on moment 0
    const sparse = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "a10-track-op",
      coverage: "partial",
      momentIds: [trackMoment.momentId],
    });
    const [trackHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.operationKind, "audio_track"), eq(schema.creditHolds.targetId, sparse.trackId)));
    expect(trackHold?.state).toBe("held");

    // Operator B concurrently runs a clip retake on moment 1 on the SAME track BEFORE Operator A's track settles
    const retake = await enqueueAudioClipRetake(db, gameId, "retake-operator", {
      requestId: "a10-retake-op",
      momentIds: [retakeMoment.momentId],
      autoActivate: true,
    });
    await runAudioClipRetakeJob(db, {
      onlyJobId: retake.jobId,
      provider: async () => ({
        bytes: FAKE_MP3,
        durationMs: 1_500,
        evidence: { provider: "xai" },
      }),
    });

    // Now Operator A's track worker runs and settles its hold
    await runAudioTrack(
      db,
      async () => ({
        bytes: FAKE_MP3,
        durationMs: 1_200,
        evidence: { provider: "xai" },
      }),
      undefined,
      sparse.trackId,
    );

    const [retakeHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.operationKind, "audio_clip_retake"), eq(schema.creditHolds.targetId, retake.jobId)));
    const [settledTrackHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, trackHold!.id));
    expect(retakeHold?.state).toBe("captured");
    expect(settledTrackHold?.state).toBe("captured");

    // Verify exact attempt attribution: track debit equals ONLY trackMoment's attempt cost,
    // and retake debit equals ONLY retakeMoment's attempt cost (zero double-billing!).
    const allAttempts = await db
      .select({
        leaseId: schema.gameAudioAttempts.leaseId,
        costMicrousd: schema.gameAudioAttempts.costMicrousd,
      })
      .from(schema.gameAudioAttempts);
    const retakeAttemptCost = allAttempts
      .filter((a) => a.leaseId === retake.jobId)
      .reduce((sum, a) => sum + (a.costMicrousd ?? 0), 0);
    const trackAttemptCost = allAttempts
      .filter((a) => a.leaseId !== retake.jobId)
      .reduce((sum, a) => sum + (a.costMicrousd ?? 0), 0);
    expect(retakeAttemptCost).toBeGreaterThan(0);
    expect(trackAttemptCost).toBeGreaterThan(0);

    const [trackDebit] = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(eq(schema.creditLedgerEntries.holdId, trackHold!.id));
    const [retakeDebit] = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(eq(schema.creditLedgerEntries.holdId, retakeHold!.id));
    expect(trackDebit?.providerCostMicrousd).toBe(trackAttemptCost);
    expect(retakeDebit?.providerCostMicrousd).toBe(retakeAttemptCost);
    expect(trackDebit!.providerCostMicrousd! + retakeDebit!.providerCostMicrousd!).toBe(
      trackAttemptCost + retakeAttemptCost,
    );
  });

  test("A-11: sparse generation preserves explicitly configured credit_enforced accounts in both new-track and existing-track admission", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a11-credit-enforced");
    const source = await readAudioSource(db, gameId);
    expect(source.lines.length).toBeGreaterThanOrEqual(2);
    const lineA = source.lines[0]!;
    const lineB = source.lines[1]!;

    await db.insert(schema.users).values({ id: "enforced-op", displayName: "Enforced Operator" });
    await ensureCreditAccount(db, "enforced-op", { isProducer: false });

    // 1) New-track sparse admission MUST fail with InsufficientCreditsError and NOT flip billingMode to admin_metered!
    await expect(
      queueSparseAudioGenerate(db, gameId, "enforced-op", {
        requestId: "a11-new-track-unfunded",
        coverage: "partial",
        momentIds: [lineA.momentId],
        isProducer: true,
      }),
    ).rejects.toBeInstanceOf(InsufficientCreditsError);

    const [acctAfterNewTrack] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "enforced-op"));
    expect(acctAfterNewTrack?.billingMode).toBe("credit_enforced");

    // Fund enough for lineA, let it succeed & settle, then deplete remaining credits so existing-track admission fails!
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 50_000 })
      .where(eq(schema.creditAccounts.userId, "enforced-op"));
    const first = await queueSparseAudioGenerate(db, gameId, "enforced-op", {
      requestId: "a11-new-track-funded",
      coverage: "partial",
      momentIds: [lineA.momentId],
      isProducer: true,
    });
    await runAudioTrack(
      db,
      async () => ({ bytes: FAKE_MP3, durationMs: 1_200, evidence: { provider: "xai" } }),
      undefined,
      first.trackId,
    );

    // Zero out balance on the credit_enforced account
    await db
      .update(schema.creditAccounts)
      .set({ purchasedMillicredits: 0, grantMillicredits: 0, heldMillicredits: 0, billingMode: "credit_enforced" })
      .where(eq(schema.creditAccounts.userId, "enforced-op"));

    // 2) Existing-track sparse admission MUST also reject with InsufficientCreditsError and preserve credit_enforced!
    await expect(
      queueSparseAudioGenerate(db, gameId, "enforced-op", {
        requestId: "a11-existing-track-unfunded",
        coverage: "partial",
        momentIds: [lineB.momentId],
        isProducer: true,
      }),
    ).rejects.toBeInstanceOf(InsufficientCreditsError);

    const [acctAfterExistingTrack] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "enforced-op"));
    expect(acctAfterExistingTrack?.billingMode).toBe("credit_enforced");
  });

  test("A-9 & A-12: zero-cost reuse paths persist replay identity against mismatched reuse, and 256-char requestIds succeed in both admission branches", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a9-a12-replay");
    const source = await readAudioSource(db, gameId);
    expect(source.lines.length).toBeGreaterThanOrEqual(2);
    const lineA = source.lines[0]!;
    const lineB = source.lines[1]!;

    // A-12: Maximum public contract requestId length (256 chars) in NEW-TRACK branch
    const maxReqIdNew = "n".repeat(256);
    const created = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: maxReqIdNew,
      coverage: "partial",
      momentIds: [lineA.momentId],
    });
    expect(created.queuedClipCount).toBe(1);
    // Exact replay with 256-char requestId succeeds idempotently
    const exactReplayNew = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: maxReqIdNew,
      coverage: "partial",
      momentIds: [lineA.momentId],
    });
    expect(exactReplayNew.trackId).toBe(created.trackId);
    // Mismatched replay with 256-char requestId rejects with AudioTrackConflict
    await expect(
      queueSparseAudioGenerate(db, gameId, "producer-user", {
        requestId: maxReqIdNew,
        coverage: "partial",
        momentIds: [lineB.momentId],
      }),
    ).rejects.toBeInstanceOf(AudioTrackConflict);

    await runAudioTrack(
      db,
      async () => ({ bytes: FAKE_MP3, durationMs: 1_200, evidence: { provider: "xai" } }),
      undefined,
      created.trackId,
    );

    // A-9 (Branch 1 — all-reused zero-cost request): must persist replay identity!
    const allReusedReqId = "z".repeat(256);
    const allReused = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: allReusedReqId,
      coverage: "partial",
      momentIds: [lineA.momentId],
    });
    expect(allReused.queuedClipCount).toBe(0);
    expect(allReused.reusedClipCount).toBe(1);

    // Exact replay of zero-cost all-reused request succeeds idempotently
    const exactAllReusedReplay = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: allReusedReqId,
      coverage: "partial",
      momentIds: [lineA.momentId],
    });
    expect(exactAllReusedReplay.queuedClipCount).toBe(0);

    // Mismatched replay reusing allReusedReqId for an unvoiced clip MUST throw AudioTrackConflict instead of queueing paid work!
    await expect(
      queueSparseAudioGenerate(db, gameId, "producer-user", {
        requestId: allReusedReqId,
        coverage: "partial",
        momentIds: [lineB.momentId],
      }),
    ).rejects.toBeInstanceOf(AudioTrackConflict);

    // A-12: Maximum 256-char requestId in EXISTING-TRACK paid branch
    const maxReqIdExisting = "e".repeat(256);
    const queuedExisting = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: maxReqIdExisting,
      coverage: "partial",
      momentIds: [lineB.momentId],
    });
    expect(queuedExisting.queuedClipCount).toBe(1);
    await runAudioTrack(
      db,
      async () => ({ bytes: FAKE_MP3, durationMs: 1_200, evidence: { provider: "xai" } }),
      undefined,
      queuedExisting.trackId,
    );

    // A-9 (Branch 2 — history-reuse-only zero-cost request):
    // Replace active track with a fresh empty track so lineA is reused from history without paid work.
    const [priorTrack] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, created.trackId));
    await db
      .update(schema.gameAudioTracks)
      .set({ active: false })
      .where(eq(schema.gameAudioTracks.id, created.trackId));
    const [freshTrack] = await db
      .insert(schema.gameAudioTracks)
      .values({
        gameId,
        mode: "backfill",
        coverage: "partial",
        geminiDeliveryMode: "flex",
        status: "ready",
        active: true,
        voices: priorTrack!.voices,
        manifest: priorTrack!.manifest,
        budgetUsd: 5,
        throughEventSequence: priorTrack!.throughEventSequence,
        readyEventSequence: priorTrack!.readyEventSequence,
        createdById: "producer-user",
      })
      .returning();

    const historyReuseReqId = "h".repeat(256);
    const historyReused = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: historyReuseReqId,
      coverage: "partial",
      momentIds: [lineA.momentId],
    });
    expect(historyReused.trackId).toBe(freshTrack!.id);
    expect(historyReused.queuedClipCount).toBe(0);
    expect(historyReused.reusedClipCount).toBe(1);

    // Mismatched replay reusing historyReuseReqId for different moments MUST fail closed with AudioTrackConflict!
    await expect(
      queueSparseAudioGenerate(db, gameId, "producer-user", {
        requestId: historyReuseReqId,
        coverage: "partial",
        momentIds: [lineB.momentId],
      }),
    ).rejects.toBeInstanceOf(AudioTrackConflict);
  });

  test("A-13: metered live-origin sparse retry with geminiDeliveryMode=batch dispatches via Gemini Batch API with serviceTier=batch", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a13-live-batch");
    const source = await readAudioSource(db, gameId);
    const firstLine = source.lines[0]!;

    // Create an active live-origin track whose speaker uses Google Gemini voice
    await freezeLiveVoices(db, gameId);
    const [liveTrack] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.gameId, gameId));
    expect(liveTrack?.mode).toBe("live");

    // Ensure the target speaker uses a Google Gemini voice so batch dispatch applies
    const existingVoices = await readJson(liveTrack!.voices);
    const voicesMap: Record<string, VoiceAssignment> = {
      ...existingVoices,
      [firstLine.speakerId ?? "house"]: {
        provider: "google",
        model: GOOGLE_TTS_MODEL,
        voiceId: "google-kore",
        providerVoiceId: "Kore",
        catalogVersion: VOICE_CATALOG_VERSION,
        assignmentVersion: VOICE_ASSIGNMENT_VERSION,
        seedIdentity: "a13-test-speaker",
        origin: "selected",
      },
    };
    await db
      .update(schema.gameAudioTracks)
      .set({ voices: await storeJson(voicesMap) })
      .where(eq(schema.gameAudioTracks.id, liveTrack!.id));

    // Queue sparse generation on the live-origin track and fail it so retryAudioTrack runs
    await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "a13-sparse-live-fail",
      coverage: "partial",
      momentIds: [firstLine.momentId],
      geminiDeliveryMode: "flex",
    });
    await runAudioTrack(
      db,
      async () => {
        throw new AudioProviderFailure("Simulated sync failure", false, { status: 400 }, { status: 400 });
      },
      undefined,
      liveTrack!.id,
    );
    const [failedLive] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, liveTrack!.id));
    expect(failedLive?.status).toBe("failed");

    // Retry the metered live-origin track explicitly requesting Gemini batch delivery!
    await retryAudioTrack(db, gameId, liveTrack!.id, {
      userId: "producer-user",
      geminiDeliveryMode: "batch",
    });

    let syncProviderCalls = 0;
    let batchUploadCalls = 0;
    let batchCreateCalls = 0;
    let capturedClipKey = "";
    const spyBatchClient: GeminiBatchClient = {
      uploadJsonl: async (_displayName, jsonl) => {
        batchUploadCalls += 1;
        const parsed = JSON.parse(jsonl.trim()) as { key: string };
        capturedClipKey = parsed.key;
        return { name: "files/a13-input" };
      },
      createBatch: async () => {
        batchCreateCalls += 1;
        return { name: "batches/a13-job", state: "JOB_STATE_PENDING", raw: {} };
      },
      getBatch: async () => ({
        name: "batches/a13-job",
        state: "JOB_STATE_SUCCEEDED",
        destFileName: "files/a13-output",
        raw: {},
      }),
      downloadFile: async () =>
        JSON.stringify({
          key: capturedClipKey,
          response: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/mp3",
                        data: FAKE_MP3.toString("base64"),
                      },
                    },
                  ],
                },
              },
            ],
          },
        }),
    };

    await runAudioTrack(
      db,
      async () => {
        syncProviderCalls += 1;
        return { bytes: FAKE_MP3, durationMs: 1_200, evidence: { provider: "google" } };
      },
      undefined,
      liveTrack!.id,
      {
        batchClient: spyBatchClient,
        batchPollDelaySeconds: () => 0,
      },
    );

    // Must dispatch to Gemini Batch API (0 synchronous provider calls) with service_tier = 'batch'!
    expect(syncProviderCalls).toBe(0);
    expect(batchUploadCalls).toBe(1);
    expect(batchCreateCalls).toBe(1);

    const batchAttempts = await db
      .select()
      .from(schema.gameAudioAttempts)
      .where(eq(schema.gameAudioAttempts.serviceTier, "batch"));
    expect(batchAttempts.length).toBeGreaterThanOrEqual(1);
    expect(batchAttempts[0]?.provider).toBe("gemini");
  });

  test("A-15: concurrent credit_enforced provisioning cannot be upgraded by a racing producer reservation with preserveExistingBillingMode", async () => {
    const raceUserId = `race-a15-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: raceUserId, displayName: "Concurrent Provisioning User" });

    let tx1Inserted!: () => void;
    const waitTx1Inserted = new Promise<void>((resolve) => {
      tx1Inserted = resolve;
    });
    let commitTx1!: () => void;
    const waitCommitTx1 = new Promise<void>((resolve) => {
      commitTx1 = resolve;
    });

    // Tx1 inserts the credit_enforced row and holds its transaction open while Tx2 races in.
    const tx1 = db.transaction(async (tx) => {
      await ensureCreditAccount(tx, raceUserId, { isProducer: false, lockForUpdate: true });
      tx1Inserted();
      await waitCommitTx1;
    });
    await waitTx1Inserted;

    // Tx2 concurrently runs reserveCreditHold with isProducer=true + preserveExistingBillingMode=true.
    // Postgres blocks Tx2 on the unique index/row lock until Tx1 commits, then Tx2 evaluates the
    // committed credit_enforced mode under FOR UPDATE without upgrading it and rejects with InsufficientCreditsError.
    let tx2Settled = false;
    const tx2 = reserveCreditHold(db, {
      idempotencyKey: `a15-race-hold-${randomUUID()}`,
      userId: raceUserId,
      operationKind: "audio_track",
      targetId: randomUUID(),
      holdMillicredits: 5_000,
      isProducer: true,
      preserveExistingBillingMode: true,
    }).then(
      (res) => {
        tx2Settled = true;
        return { ok: true as const, res };
      },
      (error: unknown) => {
        tx2Settled = true;
        return { ok: false as const, error };
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(tx2Settled).toBe(false);

    commitTx1();
    await tx1;
    const tx2Outcome = await tx2;
    expect(tx2Outcome.ok).toBe(false);
    if (!tx2Outcome.ok) {
      expect(tx2Outcome.error).toBeInstanceOf(InsufficientCreditsError);
    }

    const [persistedAccount] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, raceUserId));
    expect(persistedAccount?.billingMode).toBe("credit_enforced");
    expect(persistedAccount?.heldMillicredits).toBe(0);
    const holds = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.userId, raceUserId));
    expect(holds).toHaveLength(0);
  });

  test("A-16: visual repair, combined visual+audio enqueue, House Cuts, and subsequent render preserve credit_enforced billing", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a16-billing-preserve");
    await db
      .update(schema.transcripts)
      .set({ dialogueKind: "public_speech" })
      .where(eq(schema.transcripts.gameId, gameId));

    const p1 = `${gameId}-p1`;
    const p2 = `${gameId}-p2`;
    const sceneId = randomUUID();
    const scenePlan = planVisualScene({
      roomId: "lobby",
      backgroundArtifactId: null,
      cast: [
        { id: p1, name: "Alice", referenceArtifactId: "ref-p1", performanceInstructions: "Composed and attentive." },
        { id: p2, name: "Bob", referenceArtifactId: "ref-p2", performanceInstructions: "Measured and watchful." },
      ],
      roles: {},
      allianceGroups: [],
      cues: [],
    });
    await db.insert(schema.visualScenes).values({
      id: sceneId,
      gameId,
      roomId: "lobby",
      boundarySequence: 0,
      afterDialogueSequence: 0,
      status: "preparing",
      plan: scenePlan,
      planHash: sha256StableJson(scenePlan),
    });

    // Explicitly configure the producer operator as credit_enforced with zero balance.
    await ensureCreditAccount(db, "producer-user", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", grantMillicredits: 0, purchasedMillicredits: 0, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    const source = await buildInfluenceProductionSourceSnapshot(db, gameId, {});
    const momentIds = source.catalog.moments.filter((m) => m.kind === "speech").map((m) => m.id);
    expect(momentIds.length).toBeGreaterThanOrEqual(2);

    const mediaPlan = await planStudioMedia(db, gameId, {
      momentIds,
      audience: "public",
      thinking: false,
      visuals: true,
      audio: true,
    });
    expect(mediaPlan.visuals.missingScenes).toHaveLength(1);
    expect(mediaPlan.visuals.missingScenes[0]?.sceneId).toBe(sceneId);
    expect(mediaPlan.audio.unvoicedMomentIds.length).toBeGreaterThanOrEqual(2);

    // 1. Direct visual repair at zero balance rejects with 402 and preserves credit_enforced.
    await expect(
      controlVisualMedia(db, gameId, "producer-user", {
        requestId: "a16-direct-visual-zero",
        sceneId,
        expectedVersion: 0,
        action: "regenerate",
      }),
    ).rejects.toThrow(InsufficientCreditsError);

    let [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.billingMode).toBe("credit_enforced");

    // 2. Combined visual+audio enqueue (visuals run before sparse audio) rejects 402 without upgrading billingMode.
    const zeroCombinedRes = await app.request(`/api/admin/production/games/${gameId}/media/enqueue`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${producerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requestId: "a16-combined-zero",
        planHash: mediaPlan.planHash,
        momentIds,
        audience: "public",
        thinking: false,
        visuals: true,
        audio: true,
      }),
    });
    expect(zeroCombinedRes.status).toBe(402);
    [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.billingMode).toBe("credit_enforced");
    const zeroVisualJobs = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.gameId, gameId));
    const zeroAudioTracks = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.gameId, gameId));
    expect(zeroVisualJobs).toHaveLength(0);
    expect(zeroAudioTracks).toHaveLength(0);

    // 2b. Combined visual+audio enqueue when credit_enforced operator can afford ONLY visuals
    //     (NOT visuals + audio) MUST reject 402 upfront before dispatching ANY visual job or hold,
    //     keeping planHash unchanged so a top-up + retry succeeds cleanly.
    const visualOnlyHold = Math.max(mediaPlan.visuals.quote.maxHoldMillicredits, 1_000);
    expect(mediaPlan.audio.quote.maxHoldMillicredits).toBeGreaterThan(0);
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: visualOnlyHold, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    const visualOnlyCombinedRes = await app.request(`/api/admin/production/games/${gameId}/media/enqueue`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${producerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requestId: "a16-combined-visual-only-budget",
        planHash: mediaPlan.planHash,
        momentIds,
        audience: "public",
        thinking: false,
        visuals: true,
        audio: true,
      }),
    });
    expect(visualOnlyCombinedRes.status).toBe(402);
    const partialRejectVisualJobs = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.gameId, gameId));
    const partialRejectAudioTracks = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.gameId, gameId));
    expect(partialRejectVisualJobs).toHaveLength(0);
    expect(partialRejectAudioTracks).toHaveLength(0);
    [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.heldMillicredits).toBe(0);
    // Plan hash remains identical because zero visual jobs were committed/dispatched.
    const replannedAfterReject = await planStudioMedia(db, gameId, {
      momentIds,
      audience: "public",
      thinking: false,
      visuals: true,
      audio: true,
    });
    expect(replannedAfterReject.planHash).toBe(mediaPlan.planHash);

    // Reset to zero before continuing with House Cut backfill check
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 0, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    // 3. House Cut backfill at zero balance rejects and preserves credit_enforced.
    await expect(
      backfillHouseCuts(db, gameId, { audience: "public" }, "producer-user"),
    ).rejects.toThrow(InsufficientCreditsError);
    [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.billingMode).toBe("credit_enforced");
    expect(
      await db.select().from(schema.houseCutJobs).where(eq(schema.houseCutJobs.gameId, gameId)),
    ).toHaveLength(0);

    // 4. Fund enough for combined visual+audio + House Cut backfill + House Cut recovery,
    //    leaving strictly LESS than one render export quote so subsequent render admission MUST still enforce credits.
    const renderQuote = estimateRenderOrderQuote({ momentCount: momentIds.length, workload: "studio-export" });
    const houseCutReserveBudget = 300_000; // generous headroom for 1 visual + 2 clips + 1 house-cut backfill hold (200,000 mCr)
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: houseCutReserveBudget, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    const fundedCombinedRes = await app.request(`/api/admin/production/games/${gameId}/media/enqueue`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${producerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requestId: "a16-combined-funded",
        planHash: mediaPlan.planHash,
        momentIds,
        audience: "public",
        thinking: false,
        visuals: true,
        audio: true,
      }),
    });
    expect(fundedCombinedRes.status).toBe(202);
    const fundedCombinedBody = (await fundedCombinedRes.json()) as {
      queuedVisualJobs: Array<{ jobId: string }>;
      audioQueuedClipCount: number;
    };
    expect(fundedCombinedBody.queuedVisualJobs).toHaveLength(1);
    expect(fundedCombinedBody.audioQueuedClipCount).toBeGreaterThanOrEqual(2);

    [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.billingMode).toBe("credit_enforced");
    expect(account!.heldMillicredits).toBeGreaterThan(0);

    // 5. Funded House Cut backfill succeeds while preserving credit_enforced.
    const cutJob = await backfillHouseCuts(db, gameId, { audience: "public" }, "producer-user");
    expect(cutJob.status).toBe("queued");
    [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.billingMode).toBe("credit_enforced");

    // 6. Seed a failed House Cut job with saved source/journal; recoverHouseCuts rejects when available balance is zero,
    //    then succeeds when funded, always preserving credit_enforced.
    const recoverGameId = `${gameId}-recover`;
    await db.insert(schema.games).values({
      id: recoverGameId,
      slug: recoverGameId,
      gameKind: "influence",
      status: "completed",
      config: JSON.stringify({ visibility: "public" }),
    });
    const recoverSource = cutSource({
      game: { id: recoverGameId, slug: recoverGameId, kind: "influence" },
      audience: "public",
      cast: [{ id: p1, name: "Alice" }],
      evidence: [],
      limitations: [],
    });
    const recoverJournal = newCutTrialJournal(recoverSource, 1);
    const failedAt = new Date();
    await db.insert(schema.houseCutJobs).values(
      await storeFields(
        {
          gameId: recoverGameId,
          audience: "public" as const,
          status: "failed" as const,
          failure: "simulated_failure",
          source: recoverSource,
          journal: recoverJournal,
          updatedAt: failedAt,
        },
        { source: "json-gzip", journal: "json-gzip" },
      ),
    );

    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: account!.heldMillicredits })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    await expect(
      recoverHouseCuts(
        db,
        recoverGameId,
        {
          audience: "public",
          expectedUpdatedAt: failedAt.toISOString(),
          idempotencyKey: "a16-recover-zero",
        },
        "producer-user",
      ),
    ).rejects.toThrow(InsufficientCreditsError);
    [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.billingMode).toBe("credit_enforced");

    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: account!.heldMillicredits + 250_000 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    const recoveredCut = await recoverHouseCuts(
      db,
      recoverGameId,
      {
        audience: "public",
        expectedUpdatedAt: failedAt.toISOString(),
        idempotencyKey: "a16-recover-funded",
      },
      "producer-user",
    );
    expect(recoveredCut.status).toBe("queued");
    [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.billingMode).toBe("credit_enforced");

    // 7. Subsequent render admission with available balance below renderQuote MUST still reject under credit_enforced.
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: account!.heldMillicredits + Math.max(0, renderQuote.maxHoldMillicredits - 1) })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    const descriptor = await freezeProductionSelection(db, gameId, {
      snapshot: source.snapshot,
      audience: "public",
      thinking: false,
      selection: { mode: "ids", thinking: false, ids: momentIds },
      expectedMomentIds: momentIds,
      settings: {
        width: 720,
        height: 1280,
        fps: 30,
        reducedMotion: false,
        music: true,
        volume: 0.75,
        profile: { ending: "finish-score", overrides: {} },
      },
      copy: {},
      recordings: [],
    });

    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    setCloudJobTransportForTests({ async send() { return { messageId: "a16-render-msg" }; } });

    await expect(
      orderProductionRender(
        db,
        "producer-user",
        gameId,
        { descriptor, requestKey: "a16-render-after-media" },
        { execution: batchExecution },
      ),
    ).rejects.toThrow(InsufficientCreditsError);

    [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.billingMode).toBe("credit_enforced");

    // Funding to cover renderQuote admits the render while still preserving credit_enforced.
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: account!.heldMillicredits + renderQuote.maxHoldMillicredits })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    const renderOrdered = await orderProductionRender(
      db,
      "producer-user",
      gameId,
      { descriptor, requestKey: "a16-render-after-media" },
      { execution: batchExecution },
    );
    expect(renderOrdered.state).toBe("preparing");
    [account] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    expect(account?.billingMode).toBe("credit_enforced");
  });

  test("A-17: retryRenderJob quotes actual frozen export moment count across preparing and prepared retry branches", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "a17-retry-length-quote");
    const defaultQuote = estimateRenderOrderQuote({ workload: "studio-export" });
    const longMomentIds = Array.from({ length: 100 }, (_, i) => `m-${i + 1}`);
    const longQuote = estimateRenderOrderQuote({ momentCount: longMomentIds.length, workload: "studio-export" });
    expect(longQuote.maxHoldMillicredits).toBeGreaterThan(defaultQuote.maxHoldMillicredits);

    // Pick a credit balance strictly between the 30-moment default quote and the 100-moment actual quote.
    const betweenBalance = defaultQuote.maxHoldMillicredits + 1_000;
    expect(betweenBalance).toBeGreaterThan(defaultQuote.maxHoldMillicredits);
    expect(betweenBalance).toBeLessThan(longQuote.maxHoldMillicredits);

    await ensureCreditAccount(db, "producer-user", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({
        billingMode: "credit_enforced",
        grantMillicredits: betweenBalance,
        purchasedMillicredits: 0,
        heldMillicredits: 0,
      })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    setCloudJobTransportForTests({ async send() { return { messageId: "a17-msg" }; } });

    const longDescriptor: ProductionExportDescriptor = {
      schema: "house.production-selection",
      version: 1,
      gameKind: "influence",
      gameId,
      audience: "public",
      sourceSnapshot: {
        kind: "influence",
        eventSequence: 1,
        dialogueSequence: 1,
        publicationSequence: 0,
      },
      momentIds: longMomentIds,
      selection: { mode: "ids", thinking: false, ids: longMomentIds },
      settings: {
        width: 720,
        height: 1280,
        fps: 30,
        reducedMotion: false,
        music: true,
        volume: 0.75,
        profile: { ending: "finish-score", overrides: {} },
      },
      copy: {},
      recordings: [],
      annotations: longMomentIds.map((momentId) => ({ momentId, tags: {}, revision: 0 })),
      hash: `sha256:${"3".repeat(64)}`,
    };

    // 1. Branch 1 (preparing: input = null, prepareInput has 100 moments)
    const prepJob = await createPreparingRenderJob(db, {
      gameId,
      userId: "producer-user",
      requestKey: "a17-prep-100",
      rendererDigest: WORKER_DIGEST,
      prepareInput: {
        version: 1,
        requestHash: "4".repeat(64),
        descriptor: longDescriptor,
        files: [],
      },
    });
    await db
      .update(schema.renderJobs)
      .set({ state: "failed", failure: "prep_failed" })
      .where(eq(schema.renderJobs.id, prepJob.id));

    let prepErr: unknown;
    try {
      await retryRenderJob(db, prepJob.id, prepJob.executionId, batchExecution);
    } catch (error) {
      prepErr = error;
    }
    expect(prepErr).toBeInstanceOf(InsufficientCreditsError);
    expect((prepErr as InsufficientCreditsError).requiredMillicredits).toBe(longQuote.maxHoldMillicredits);

    const [prepStillFailed] = await db
      .select()
      .from(schema.renderJobs)
      .where(eq(schema.renderJobs.id, prepJob.id));
    expect(prepStillFailed?.state).toBe("failed");
    expect(prepStillFailed?.executionId).toBe(prepJob.executionId);

    // Fund to the exact 100-moment quote: preparing retry succeeds and holds the full 100-moment amount.
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: longQuote.maxHoldMillicredits, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    const retriedPrep = await retryRenderJob(db, prepJob.id, prepJob.executionId, batchExecution);
    expect(retriedPrep.state).toBe("preparing");
    expect(retriedPrep.executionId).not.toBe(prepJob.executionId);

    const [prepHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(prepJob.id, retriedPrep.executionId)));
    expect(prepHold?.heldMillicredits).toBe(longQuote.maxHoldMillicredits);

    // 2. Branch 2 (prepared: input.preparation.descriptor has 100 moments)
    setRenderObjectStorageForTests({
      async upload() {
        return { url: "https://storage.test/upload", headers: {} };
      },
      async download() {
        return "https://storage.test/download";
      },
      async verify() {},
    });
    const preparedJob = await createRenderJob(db, {
      gameId,
      userId: "producer-user",
      requestKey: "a17-prepared-100",
      rendererDigest: WORKER_DIGEST,
      input: {
        version: 1,
        workload: "studio-export",
        selectionHash: longDescriptor.hash,
        files: [],
        preparation: {
          descriptor: longDescriptor,
          source: { snapshot: longDescriptor.sourceSnapshot },
          audio: null,
          requestHash: "5".repeat(64),
        },
      },
    });
    await db
      .update(schema.renderJobs)
      .set({ state: "cancelled" })
      .where(eq(schema.renderJobs.id, preparedJob.id));

    // Reset available balance strictly between default 30-moment quote and actual 100-moment quote.
    const [acctBeforePrepared] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: acctBeforePrepared!.heldMillicredits + betweenBalance })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    let preparedErr: unknown;
    try {
      await retryRenderJob(db, preparedJob.id, preparedJob.executionId, batchExecution);
    } catch (error) {
      preparedErr = error;
    }
    expect(preparedErr).toBeInstanceOf(InsufficientCreditsError);
    expect((preparedErr as InsufficientCreditsError).requiredMillicredits).toBe(longQuote.maxHoldMillicredits);

    const [preparedStillCancelled] = await db
      .select()
      .from(schema.renderJobs)
      .where(eq(schema.renderJobs.id, preparedJob.id));
    expect(preparedStillCancelled?.state).toBe("cancelled");
    expect(preparedStillCancelled?.executionId).toBe(preparedJob.executionId);

    // Fund available balance to the exact 100-moment quote: prepared retry succeeds and reserves the full 100-moment hold.
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: acctBeforePrepared!.heldMillicredits + longQuote.maxHoldMillicredits })
      .where(eq(schema.creditAccounts.userId, "producer-user"));

    const retriedPrepared = await retryRenderJob(db, preparedJob.id, preparedJob.executionId, batchExecution);
    expect(retriedPrepared.state).toBe("queued");
    expect(retriedPrepared.executionId).not.toBe(preparedJob.executionId);

    const [preparedHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(preparedJob.id, retriedPrepared.executionId)));
    expect(preparedHold?.heldMillicredits).toBe(longQuote.maxHoldMillicredits);
  });

  test("A-18: cross-operator render retries bill and settle strictly against the retrying operator across both retry branches", async () => {
    const puzzlerGameId = `a18-puzzler-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.games).values({
      id: puzzlerGameId,
      slug: puzzlerGameId,
      gameKind: "puzzler",
      status: "completed",
      config: JSON.stringify({ visibility: "private" }),
    });

    // Grant manage_competitions to producer-user (who is producer + manage_competitions),
    // and create two manage_competitions-only operators (not producers).
    await grantTestAuthority(db, "producer-user", ["manage_competitions"]);
    await db.insert(schema.users).values([
      { id: "comp-retry-a", displayName: "Competition Operator A" },
      { id: "comp-retry-b", displayName: "Competition Operator B" },
    ]);
    await grantTestAuthority(db, "comp-retry-a", ["manage_competitions"]);
    await grantTestAuthority(db, "comp-retry-b", ["manage_competitions"]);
    const compAToken = await createSessionToken("comp-retry-a");

    const renderApp = new Hono<AuthEnv>();
    renderApp.route("/", createRenderJobRoutes(db, { execution: batchExecution }));

    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-test";
    setCloudJobTransportForTests({ async send() { return { messageId: "a18-msg" }; } });
    setRenderObjectStorageForTests({
      async upload() {
        return { url: "https://storage.test/upload", headers: {} };
      },
      async download() {
        return "https://storage.test/download";
      },
      async verify() {},
    });

    const momentIds = ["m-1", "m-2", "m-3"];
    const quote = estimateRenderOrderQuote({ momentCount: momentIds.length, workload: "studio-export" });
    const descriptor: ProductionExportDescriptor = {
      schema: "house.production-selection",
      version: 1,
      gameKind: "puzzler",
      gameId: puzzlerGameId,
      audience: "public",
      sourceSnapshot: {
        kind: "puzzler",
        matchId: puzzlerGameId,
        revision: 1,
      },
      momentIds,
      selection: { mode: "ids", thinking: false, ids: momentIds },
      settings: {
        width: 720,
        height: 1280,
        fps: 30,
        reducedMotion: false,
        music: true,
        volume: 0.75,
        profile: { ending: "finish-score", overrides: {} },
      },
      copy: {},
      recordings: [],
      annotations: momentIds.map((momentId) => ({ momentId, tags: {}, revision: 0 })),
      hash: `sha256:${"6".repeat(64)}`,
    };

    // Provision producer-user as admin_metered.
    await ensureCreditAccount(db, "producer-user", { isProducer: true });

    // 1. Branch 1 (preparing): producer-user owns failed job; unfunded unprovisioned comp-retry-a retries via HTTP.
    const prepJob = await createPreparingRenderJob(db, {
      gameId: puzzlerGameId,
      userId: "producer-user",
      requestKey: "a18-prep-by-producer",
      rendererDigest: WORKER_DIGEST,
      prepareInput: {
        version: 1,
        requestHash: "7".repeat(64),
        descriptor,
        files: [],
      },
    });
    await db
      .update(schema.renderJobs)
      .set({ state: "failed", failure: "prep_failed" })
      .where(eq(schema.renderJobs.id, prepJob.id));

    const unfundedHttpRes = await renderApp.request(`/api/admin/renders/${prepJob.id}/retry`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${compAToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ executionId: prepJob.executionId }),
    });
    expect(unfundedHttpRes.status).toBe(402);

    const [prepAfterReject] = await db
      .select()
      .from(schema.renderJobs)
      .where(eq(schema.renderJobs.id, prepJob.id));
    expect(prepAfterReject?.state).toBe("failed");
    expect(prepAfterReject?.requestedBy).toBe("producer-user");
    expect(
      await db.select().from(schema.creditHolds).where(eq(schema.creditHolds.targetId, prepJob.id)),
    ).toHaveLength(0);

    // Fund comp-retry-a as credit_enforced and retry via HTTP: succeeds and charges comp-retry-a while keeping requestedBy=producer-user.
    await ensureCreditAccount(db, "comp-retry-a", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", grantMillicredits: quote.maxHoldMillicredits * 3, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "comp-retry-a"));

    const fundedHttpRes = await renderApp.request(`/api/admin/renders/${prepJob.id}/retry`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${compAToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ executionId: prepJob.executionId }),
    });
    expect(fundedHttpRes.status).toBe(200);
    const fundedPrepBody = (await fundedHttpRes.json()) as { executionId: string; state: string };
    expect(fundedPrepBody.state).toBe("preparing");
    expect(fundedPrepBody.executionId).not.toBe(prepJob.executionId);

    const [prepAfterAccept] = await db
      .select()
      .from(schema.renderJobs)
      .where(eq(schema.renderJobs.id, prepJob.id));
    expect(prepAfterAccept?.requestedBy).toBe("producer-user");

    const [prepRetryHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(prepJob.id, fundedPrepBody.executionId)));
    expect(prepRetryHold?.userId).toBe("comp-retry-a");
    expect(prepRetryHold?.heldMillicredits).toBe(quote.maxHoldMillicredits);

    // 2. Branch 1 reverse direction via MCP: unfunded comp-retry-b owns failed job; admin_metered producer-user retries via MCP.
    await ensureCreditAccount(db, "comp-retry-b", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "credit_enforced", grantMillicredits: 0, purchasedMillicredits: 0, heldMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "comp-retry-b"));

    const compBPrepJob = await createPreparingRenderJob(db, {
      gameId: puzzlerGameId,
      userId: "comp-retry-b",
      requestKey: "a18-prep-by-comp-b",
      rendererDigest: WORKER_DIGEST,
      prepareInput: {
        version: 1,
        requestHash: "8".repeat(64),
        descriptor,
        files: [],
      },
    });
    await db
      .update(schema.renderJobs)
      .set({ state: "failed", failure: "prep_failed" })
      .where(eq(schema.renderJobs.id, compBPrepJob.id));

    const mcpProducerRetry = await writeProductionRender(
      db,
      "producer-user",
      "retry_production_render",
      { jobId: compBPrepJob.id, executionId: compBPrepJob.executionId },
      batchExecution,
    );
    const mcpJob = (mcpProducerRetry.structuredContent as { job: { executionId: string; state: string } }).job;
    expect(mcpJob.state).toBe("preparing");
    expect(mcpJob.executionId).not.toBe(compBPrepJob.executionId);

    const [compBJobRow] = await db
      .select()
      .from(schema.renderJobs)
      .where(eq(schema.renderJobs.id, compBPrepJob.id));
    expect(compBJobRow?.requestedBy).toBe("comp-retry-b");

    const [producerRetryHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(compBPrepJob.id, mcpJob.executionId)));
    expect(producerRetryHold?.userId).toBe("producer-user");
    const [compBAcct] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "comp-retry-b"));
    expect(compBAcct?.billingMode).toBe("credit_enforced");
    expect(compBAcct?.heldMillicredits).toBe(0);

    // 3. Branch 2 (prepared input) + session isolation + settlement attribution:
    //    producer-user owns failed prepared job (with producer-user's own prior hold/session).
    const preparedJob = await createRenderJob(db, {
      gameId: puzzlerGameId,
      userId: "producer-user",
      requestKey: "a18-prepared-by-producer",
      rendererDigest: WORKER_DIGEST,
      input: {
        version: 1,
        workload: "studio-export",
        selectionHash: descriptor.hash,
        files: [],
        preparation: {
          descriptor,
          source: { snapshot: descriptor.sourceSnapshot },
          audio: null,
          requestHash: "9".repeat(64),
        },
      },
    });
    const producerSessionId = "11111111-1111-4111-8111-111111111111";
    await reserveCreditHold(db, {
      idempotencyKey: renderJobHoldKey(preparedJob.id, preparedJob.executionId),
      userId: "producer-user",
      studioSessionId: producerSessionId,
      gameId: puzzlerGameId,
      operationKind: "render_export",
      targetId: preparedJob.id,
      holdMillicredits: quote.maxHoldMillicredits,
      isProducer: true,
      preserveExistingBillingMode: true,
    });
    await db
      .update(schema.renderJobs)
      .set({ state: "failed", failure: "worker_failed" })
      .where(eq(schema.renderJobs.id, preparedJob.id));

    // Unfunded comp-retry-b retrying producer-user's prepared job via MCP rejects with InsufficientCreditsError.
    await expect(
      writeProductionRender(
        db,
        "comp-retry-b",
        "retry_production_render",
        { jobId: preparedJob.id, executionId: preparedJob.executionId },
        batchExecution,
      ),
    ).rejects.toThrow(InsufficientCreditsError);

    // Funded comp-retry-a retries producer-user's prepared job via HTTP (without session header):
    // must charge comp-retry-a, NOT inherit producer-user's studioSessionId, and settle ledger strictly to comp-retry-a.
    const compABeforePrepared = (
      await db.select().from(schema.creditAccounts).where(eq(schema.creditAccounts.userId, "comp-retry-a"))
    )[0]!;
    const preparedRetryRes = await renderApp.request(`/api/admin/renders/${preparedJob.id}/retry`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${compAToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ executionId: preparedJob.executionId }),
    });
    expect(preparedRetryRes.status).toBe(200);
    const preparedRetryBody = (await preparedRetryRes.json()) as { executionId: string; state: string };
    expect(preparedRetryBody.state).toBe("queued");
    expect(preparedRetryBody.executionId).not.toBe(preparedJob.executionId);

    const [preparedRetryHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(preparedJob.id, preparedRetryBody.executionId)));
    expect(preparedRetryHold?.userId).toBe("comp-retry-a");
    expect(preparedRetryHold?.studioSessionId).toBeNull();

    // Simulate claim + completion settlement: debit & ledger must belong to comp-retry-a, never producer-user.
    const claimedAt = new Date(Date.now() - 30_000);
    const finishedAt = new Date();
    const settledCostMicrousd = await finalizeRenderJobHold(
      db,
      {
        id: preparedJob.id,
        executionId: preparedRetryBody.executionId,
        workload: "studio-export",
        claimedAt,
        outputBytes: 12_000_000,
      },
      "succeeded",
      finishedAt,
    );
    expect(settledCostMicrousd).toBeGreaterThan(0);

    const ledgerEntries = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(eq(schema.creditLedgerEntries.targetId, preparedJob.id));
    expect(ledgerEntries).toHaveLength(1);
    expect(ledgerEntries[0]?.userId).toBe("comp-retry-a");
    expect(ledgerEntries[0]?.entryType).toBe("debit");
    expect(ledgerEntries[0]?.billedMillicredits).toBeGreaterThan(0);

    const [compAAfterSettle] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "comp-retry-a"));
    expect(compAAfterSettle!.grantMillicredits).toBe(
      compABeforePrepared.grantMillicredits - ledgerEntries[0]!.billedMillicredits,
    );

    const [preparedFinalRow] = await db
      .select()
      .from(schema.renderJobs)
      .where(eq(schema.renderJobs.id, preparedJob.id));
    expect(preparedFinalRow?.requestedBy).toBe("producer-user");
  });

  test("PR #583 Finding 1: retake commits version + checkpoint atomically and recovers committed succeeded attempt 3 without re-synthesis or false failure", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "retake-atomic");
    const source = await readAudioSource(db, gameId);
    expect(source.lines.length).toBeGreaterThanOrEqual(2);
    const moment1 = source.lines[0]!.productionMomentId ?? source.lines[0]!.momentId;
    const moment2 = source.lines[1]!.productionMomentId ?? source.lines[1]!.momentId;

    // Part A: atomic version + checkpoint commit across clip preemption between clip 1 and clip 2.
    const batchRetake = await enqueueAudioClipRetake(
      db,
      gameId,
      "producer-user",
      {
        requestId: "retake-atomic-2-clips",
        momentIds: [moment1, moment2],
        autoActivate: true,
      },
      { isProducer: true },
    );

    const abortController = new AbortController();
    const synthesisCallsByText = new Map<string, number>();
    const firstSliceOutcome = await runAudioClipRetakeJob(db, {
      onlyJobId: batchRetake.jobId,
      signal: abortController.signal,
      provider: async (recipe) => {
        const count = (synthesisCallsByText.get(recipe.synthesisText) ?? 0) + 1;
        synthesisCallsByText.set(recipe.synthesisText, count);
        // Trigger preemption immediately after clip 1 finishes provider synthesis, so clip 1
        // commits atomically and clip 2 hits signal.aborted before dispatch.
        if (synthesisCallsByText.size === 1) {
          setTimeout(() => abortController.abort(), 0);
        }
        return {
          bytes: FAKE_MP3,
          durationMs: 1_500,
          evidence: {
            provider: recipe.voice.provider,
            model: "test-tts",
            status: 200,
            requestId: `req-atomic-${count}`,
            elapsedMs: 10,
          },
        };
      },
    });
    expect(firstSliceOutcome).toBe("interrupted");

    const [midJob] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, batchRetake.jobId));
    expect(midJob?.status).toBe("queued");
    expect(midJob?.completedCount).toBe(1);
    const midPayload = (await readJson(midJob!.requestPayload!)) as {
      items: Array<{ status: string; versionId?: string; clipId?: string }>;
    };
    expect(midPayload.items[0]?.status).toBe("ready");
    expect(midPayload.items[0]?.versionId).toBeTruthy();
    expect(midPayload.items[1]?.status).toBe("pending");

    const secondSliceOutcome = await runAudioClipRetakeJob(db, {
      onlyJobId: batchRetake.jobId,
      provider: async (recipe) => {
        const count = (synthesisCallsByText.get(recipe.synthesisText) ?? 0) + 1;
        synthesisCallsByText.set(recipe.synthesisText, count);
        return {
          bytes: FAKE_MP3,
          durationMs: 1_500,
          evidence: {
            provider: recipe.voice.provider,
            model: "test-tts",
            status: 200,
            requestId: `req-atomic-resume-${count}`,
            elapsedMs: 10,
          },
        };
      },
    });
    expect(secondSliceOutcome).toBe("processed");
    // Each line was synthesized strictly once (zero duplicate synthesis/billing for clip 1).
    for (const count of synthesisCallsByText.values()) {
      expect(count).toBe(1);
    }

    // Part B: simulate historical/crashed state where attempt 3 committed its version + succeeded attempt
    // BEFORE retakeJobs.requestPayload was updated (item still pending, 3 attempts in DB).
    const crashRetake = await enqueueAudioClipRetake(
      db,
      gameId,
      "producer-user",
      {
        requestId: "retake-recover-attempt-3",
        momentIds: [moment1],
        autoActivate: true,
        direction: { style: "whispered" },
      },
      { isProducer: true },
    );

    const [activeTrack] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(and(eq(schema.gameAudioTracks.gameId, gameId), eq(schema.gameAudioTracks.active, true)));
    const [clipRow] = await db
      .select()
      .from(schema.gameAudioClips)
      .where(and(eq(schema.gameAudioClips.trackId, activeTrack!.id), eq(schema.gameAudioClips.momentId, source.lines[0]!.momentId)));
    const voices = await readJson(activeTrack!.voices);
    const defaultVoice = voices[source.lines[0]!.speakerId ?? "house"]!;
    const directedRecipe = audioRecipe(source.lines[0]!, defaultVoice, { style: "whispered" });
    const directedRecipeHash = sha256StableJson(directedRecipe);
    const storedAudio = await storeBinary(FAKE_MP3);
    const storedRecipe = await storeJson(directedRecipe);
    const storedEvidence = await storeJson({ simulated: true });

    const preCommittedVersionId = randomUUID();
    await db.insert(schema.gameAudioVersions).values({
      id: preCommittedVersionId,
      clipId: clipRow!.id,
      recipeHash: directedRecipeHash,
      recipe: storedRecipe,
      directionMeta: { style: "whispered", voiceId: defaultVoice.voiceId, provider: defaultVoice.provider === "google" ? "gemini" : "xai", serviceTier: "standard" },
      costMicrousd: 1200,
      unpriced: false,
      audio: storedAudio,
      durationMs: 1_800,
    });
    await db.insert(schema.gameAudioAttempts).values([
      {
        clipId: clipRow!.id,
        leaseId: crashRetake.jobId,
        status: "failed",
        billableCharacters: 40,
        costMicrousd: 0,
        provider: defaultVoice.provider === "google" ? "gemini" : "xai",
        serviceTier: "standard",
        evidence: storedEvidence,
      },
      {
        clipId: clipRow!.id,
        leaseId: crashRetake.jobId,
        status: "failed",
        billableCharacters: 40,
        costMicrousd: 0,
        provider: defaultVoice.provider === "google" ? "gemini" : "xai",
        serviceTier: "standard",
        evidence: storedEvidence,
      },
      {
        clipId: clipRow!.id,
        leaseId: crashRetake.jobId,
        status: "succeeded",
        billableCharacters: 40,
        costMicrousd: 1200,
        provider: defaultVoice.provider === "google" ? "gemini" : "xai",
        serviceTier: "standard",
        responseAudio: storedAudio,
        evidence: storedEvidence,
      },
    ]);

    let providerCalled = 0;
    const recoveredOutcome = await runAudioClipRetakeJob(db, {
      onlyJobId: crashRetake.jobId,
      provider: async () => {
        providerCalled++;
        throw new Error("Provider must not be invoked when attempt 3 already committed");
      },
    });
    expect(recoveredOutcome).toBe("processed");
    expect(providerCalled).toBe(0);

    const [recoveredJob] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, crashRetake.jobId));
    expect(recoveredJob?.status).toBe("ready");
    expect(recoveredJob?.completedCount).toBe(1);
    expect(recoveredJob?.failedCount).toBe(0);

    const [updatedClip] = await db
      .select()
      .from(schema.gameAudioClips)
      .where(eq(schema.gameAudioClips.id, clipRow!.id));
    expect(updatedClip?.activeVersionId).toBe(preCommittedVersionId);
  });

  test("PR #583 Finding 2: retake on completed game with only an inactive failed full backfill creates a publishable partial track", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "retake-failed-backfill");
    const source = await readAudioSource(db, gameId);
    const voices = await previewGameVoices(db, gameId);
    const [voicesPayload, manifestPayload] = await Promise.all([storeJson(voices), storeJson(source)]);

    // Seed the game's ONLY audio track as a failed inactive full backfill.
    const [failedBackfill] = await db
      .insert(schema.gameAudioTracks)
      .values({
        gameId,
        mode: "backfill",
        coverage: "full",
        geminiDeliveryMode: "flex",
        status: "failed",
        active: false,
        voices: voicesPayload,
        manifest: manifestPayload,
        budgetUsd: 1,
        throughEventSequence: source.throughEventSequence,
        readyEventSequence: 0,
        error: "Synthetic provider outage",
        createdById: "producer-user",
      })
      .returning();

    const targetLine = source.lines[0]!;
    const targetMomentId = targetLine.productionMomentId ?? targetLine.momentId;
    const retake = await enqueueAudioClipRetake(
      db,
      gameId,
      "producer-user",
      {
        requestId: "retake-over-failed-backfill",
        momentIds: [targetMomentId],
        autoActivate: true,
      },
      { isProducer: true },
    );

    const outcome = await runAudioClipRetakeJob(db, {
      onlyJobId: retake.jobId,
      provider: async (recipe) => ({
        bytes: FAKE_MP3,
        durationMs: 1_400,
        evidence: {
          provider: recipe.voice.provider,
          model: "test-tts",
          status: 200,
          requestId: "req-failed-backfill-retake",
          elapsedMs: 12,
        },
      }),
    });
    expect(outcome).toBe("processed");

    // Failed full backfill remains untouched & inactive; a new publishable active partial track exists.
    const allTracks = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.gameId, gameId));
    expect(allTracks).toHaveLength(2);
    const oldTrack = allTracks.find(row => row.id === failedBackfill!.id);
    const newTrack = allTracks.find(row => row.id !== failedBackfill!.id);
    expect(oldTrack?.active).toBe(false);
    expect(oldTrack?.status).toBe("failed");
    expect(oldTrack?.coverage).toBe("full");
    expect(newTrack?.active).toBe(true);
    expect(newTrack?.coverage).toBe("partial");
    expect(newTrack?.status).toBe("ready");

    // Both active publication and pinned export reads MUST surface the auto-activated retake clip.
    const activePub = await readAudioPublication(db, gameId, "public", false, true);
    expect(activePub).not.toBeNull();
    expect(activePub!.id).toBe(newTrack!.id);
    const publishedClip = activePub!.clips.find(clip => clip.momentId === targetMomentId);
    expect(publishedClip).toBeTruthy();

    const pinnedPub = await readAudioPublication(db, gameId, "public", false, true, [publishedClip!.versionId]);
    expect(pinnedPub).not.toBeNull();
    expect(pinnedPub!.clips).toHaveLength(1);
    expect(pinnedPub!.clips[0]?.versionId).toBe(publishedClip!.versionId);

    const takes = await readAudioClipTakes(db, gameId, targetMomentId);
    expect(takes.activeVersionId).toBe(publishedClip!.versionId);
    expect(takes.takes).toHaveLength(1);
    expect(takes.takes[0]?.active).toBe(true);
  });

  test("Codex R1 F-002/F-004/F-005/F-006/F-007: audience-scoped sparse audio selection, mismatched replay preflight, exact SHA retake recovery, malformed MP3 accounting, and pending-scene batch preflight", async () => {
    // F-002: selectSparseAudioSourceLines respects audience & thinking so shared productionMomentIds never over-expand.
    const syntheticLines = [
      {
        momentId: "pm-shared:mystery",
        productionMomentId: "pm-shared",
        eventSequence: 1,
        context: "speech" as const,
        speakerId: null,
        text: "Mystery narration.",
        synthesisText: "Mystery narration.",
        audiences: ["mystery" as const],
      },
      {
        momentId: "pm-shared:omniscient",
        productionMomentId: "pm-shared",
        eventSequence: 1,
        context: "speech" as const,
        speakerId: null,
        text: "Omniscient narration.",
        synthesisText: "Omniscient narration.",
        audiences: ["omniscient" as const],
      },
    ];
    const mysteryOnly = selectSparseAudioSourceLines(syntheticLines, {
      coverage: "partial",
      momentIds: ["pm-shared"],
      audience: "mystery",
      thinking: false,
    });
    expect(mysteryOnly.map(l => l.momentId)).toEqual(["pm-shared:mystery"]);

    // F-005: recovery selects exact responseAudio SHA-256 even after >10 newer versions with the same recipeHash.
    const { gameId } = await seedCompletedInfluenceGame(db, "codex-r1-fixes");
    const source = await readAudioSource(db, gameId);
    const line0 = source.lines[0]!;
    const moment0 = line0.productionMomentId ?? line0.momentId;
    const retakeSeed = await enqueueAudioClipRetake(
      db,
      gameId,
      "producer-user",
      { requestId: "f005-seed", momentIds: [moment0], autoActivate: true },
      { isProducer: true },
    );
    expect(
      await runAudioClipRetakeJob(db, {
        onlyJobId: retakeSeed.jobId,
        provider: async (recipe) => ({
          bytes: FAKE_MP3,
          durationMs: 1_200,
          evidence: { provider: recipe.voice.provider, model: "test-tts", status: 200, requestId: "seed", elapsedMs: 5 },
        }),
      }),
    ).toBe("processed");

    const [activeTrack] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(and(eq(schema.gameAudioTracks.gameId, gameId), eq(schema.gameAudioTracks.active, true)));
    const [clipRow] = await db
      .select()
      .from(schema.gameAudioClips)
      .where(and(eq(schema.gameAudioClips.trackId, activeTrack!.id), eq(schema.gameAudioClips.momentId, line0.momentId)));
    const voices = await readJson(activeTrack!.voices);
    const defaultVoice = voices[line0.speakerId ?? "house"]!;
    const directedRecipe = audioRecipe(line0, defaultVoice, { style: "measured" });
    const directedRecipeHash = sha256StableJson(directedRecipe);
    const storedRecipe = await storeJson(directedRecipe);
    const targetBytes = Buffer.concat([FAKE_MP3, Buffer.from("exact-original-take")]);
    const targetStoredAudio = await storeBinary(targetBytes);
    const targetVersionId = randomUUID();
    const baseTime = Date.now() - 60_000;

    await db.insert(schema.gameAudioVersions).values({
      id: targetVersionId,
      clipId: clipRow!.id,
      recipeHash: directedRecipeHash,
      recipe: storedRecipe,
      directionMeta: { style: "measured", voiceId: defaultVoice.voiceId, provider: defaultVoice.provider === "google" ? "gemini" : "xai", serviceTier: "standard" },
      costMicrousd: 900,
      unpriced: false,
      audio: targetStoredAudio,
      durationMs: 1_500,
      createdAt: new Date(baseTime),
    });
    // Insert 12 newer versions with the SAME recipeHash but different audio bytes.
    for (let i = 1; i <= 12; i++) {
      await db.insert(schema.gameAudioVersions).values({
        id: randomUUID(),
        clipId: clipRow!.id,
        recipeHash: directedRecipeHash,
        recipe: storedRecipe,
        directionMeta: { style: "measured", voiceId: defaultVoice.voiceId, provider: defaultVoice.provider === "google" ? "gemini" : "xai", serviceTier: "standard" },
        costMicrousd: 900,
        unpriced: false,
        audio: await storeBinary(Buffer.concat([FAKE_MP3, Buffer.from(`newer-${i}`)])),
        durationMs: 1_500,
        createdAt: new Date(baseTime + i * 1_000),
      });
    }
    const f005Retake = await enqueueAudioClipRetake(
      db,
      gameId,
      "producer-user",
      { requestId: "f005-exact-sha", momentIds: [moment0], autoActivate: true, direction: { style: "measured" } },
      { isProducer: true },
    );
    await db.insert(schema.gameAudioAttempts).values({
      clipId: clipRow!.id,
      leaseId: f005Retake.jobId,
      status: "succeeded",
      billableCharacters: 40,
      costMicrousd: 900,
      provider: defaultVoice.provider === "google" ? "gemini" : "xai",
      serviceTier: "standard",
      responseAudio: targetStoredAudio,
      evidence: await storeJson({ simulated: true }),
    });
    expect(
      await runAudioClipRetakeJob(db, {
        onlyJobId: f005Retake.jobId,
        provider: async () => {
          throw new Error("Must not re-synthesize when exact responseAudio version exists");
        },
      }),
    ).toBe("processed");
    const [clipAfterF005] = await db.select().from(schema.gameAudioClips).where(eq(schema.gameAudioClips.id, clipRow!.id));
    expect(clipAfterF005?.activeVersionId).toBe(targetVersionId);

    // F-006: malformed MP3 bytes without durationMs throw InvalidAudioArtifactError inside measureAudio,
    // which must be captured as a failed attempt with provider evidence and effectiveServiceTier pricing.
    const f006Retake = await enqueueAudioClipRetake(
      db,
      gameId,
      "producer-user",
      { requestId: "f006-malformed-mp3", momentIds: [moment0], provider: "gemini", serviceTier: "flex", autoActivate: false },
      { isProducer: true },
    );
    expect(
      await runAudioClipRetakeJob(db, {
        onlyJobId: f006Retake.jobId,
        provider: async () => ({
          bytes: Buffer.from("not-a-valid-mp3-payload-at-all"),
          evidence: {
            provider: "google",
            model: GOOGLE_TTS_MODEL,
            status: 200,
            requestId: "req-malformed-mp3",
            elapsedMs: 15,
            effectiveServiceTier: "standard",
          },
        }),
      }),
    ).toBe("processed");
    const [f006Job] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, f006Retake.jobId));
    expect(f006Job?.status).toBe("failed");
    const f006Attempts = await db
      .select()
      .from(schema.gameAudioAttempts)
      .where(eq(schema.gameAudioAttempts.leaseId, f006Retake.jobId));
    expect(f006Attempts).toHaveLength(1);
    expect(f006Attempts[0]?.status).toBe("failed");
    expect(f006Attempts[0]?.serviceTier).toBe("standard");
    expect(f006Attempts[0]?.costMicrousd).toBeGreaterThan(0);

    // F-004 & F-007: deterministic 2-scene game for (a) mismatched audio replay preflight conflict
    // before visual dispatch and (b) batch visual preflight skipping already_pending scenes.
    const visualGameId = `codex-r1-visual-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.games).values({
      id: visualGameId,
      slug: visualGameId,
      gameKind: "influence",
      status: "completed",
      maxPlayers: 2,
      config: JSON.stringify({ visibility: "public" }),
    });
    const visualOwnerEpoch = await insertOwner(db, visualGameId);
    const vPlayers = [
      { id: `${visualGameId}-p1`, name: "Alice" },
      { id: `${visualGameId}-p2`, name: "Bob" },
    ];
    const vState = new GameState(vPlayers, { gameId: visualGameId });
    vState.startRound();
    await db.insert(schema.gamePlayers).values(
      vPlayers.map(player => ({
        id: player.id,
        gameId: visualGameId,
        persona: JSON.stringify({ name: player.name, personaKey: "honest" }),
        agentConfig: "{}",
      })),
    );
    const vEvents = vState.getCanonicalEvents();
    await insertCanonicalEventRows(db, visualGameId, visualOwnerEpoch, vEvents);
    const vExecution = createInitialGameExecutionStateV1({
      gameId: visualGameId,
      ownerEpoch: visualOwnerEpoch,
      xstateSnapshot: { value: "lobby" },
      cursor: { version: 1, kind: "phase_enter", actor: "lobby" },
    });
    const vHash = `sha256:${"b".repeat(64)}`;
    const vNow = new Date().toISOString();
    const vBeats = [
      { seq: 1, phase: Phase.LOBBY, speaker: vPlayers[0]!.id, text: "Opening floor statement in the lobby.", audience: [] as string[], safeContext: { version: 1 as const } },
      { seq: 2, phase: Phase.FORMAT_MINGLE, speaker: vPlayers[1]!.id, text: "Private mingle room check-in.", audience: [vPlayers[0]!.id], safeContext: { version: 1 as const, roomId: 1 } },
    ];
    for (const beat of vBeats) {
      const turnId = `${visualGameId}-turn-${beat.seq}`;
      const intent: GameTurnIntentV1 = {
        version: 1,
        gameId: visualGameId,
        turnId,
        turnSequence: beat.seq,
        seed: "r1-visual-seed",
        baseHeads: vExecution.heads,
        branch: { version: 1, kind: "engine", action: "round_start" },
        actorIds: [],
        targetIds: [],
        handles: [],
        participantIds: [],
        providerSubcalls: [],
      };
      await db.insert(schema.gameTurns).values(
        await storeFields(
          {
            id: turnId,
            gameId: visualGameId,
            turnSequence: beat.seq,
            plannedOwnerEpoch: visualOwnerEpoch,
            committedOwnerEpoch: visualOwnerEpoch,
            baseEventSequence: vEvents.length,
            baseDialogueSequence: beat.seq - 1,
            basePublicationSequence: 0,
            intent,
            intentHash: vHash,
            effectHash: vHash,
            status: "committed" as const,
            committedAt: vNow,
            commitResult: {
              version: 1 as const,
              gameId: visualGameId,
              turnId,
              turnSequence: beat.seq,
              intentHash: vHash,
              effectHash: vHash,
              committedAt: vNow,
              state: vExecution,
              canonicalEvents: [],
              dialogueSequences: [],
              publications: [],
              alreadyCommitted: false,
            },
          },
          { intent: "json-gzip", commitResult: "json-gzip" },
        ),
      );
      await db.insert(schema.transcripts).values({
        gameId: visualGameId,
        gameTurnId: turnId,
        gameTurnTranscriptOrdinal: 1,
        entrySequence: beat.seq,
        round: 1,
        phase: beat.phase,
        scope: beat.phase === Phase.FORMAT_MINGLE ? "whisper" : "public",
        fromPlayerId: beat.speaker,
        speakerPlayerId: beat.speaker,
        audiencePlayerIds: beat.audience,
        text: beat.text,
        thinking: null,
        timestamp: beat.seq * 1_000,
        safeContext: beat.safeContext,
      });
    }

    const catBefore = await (await import("../services/visual-replay-production.js")).readReplayVisualSceneCatalog(db, visualGameId);
    expect(catBefore.scenes.length).toBeGreaterThanOrEqual(2);
    const visualSceneId1 = randomUUID();
    const visualSceneId2 = randomUUID();
    const plan1 = planVisualScene({
      roomId: catBefore.scenes[0]!.roomId,
      backgroundArtifactId: null,
      cast: catBefore.scenes[0]!.participants.map((p) => ({
        id: p.id,
        name: p.name,
        referenceArtifactId: `ref-${p.id}`,
        performanceInstructions: "",
      })),
      roles: catBefore.scenes[0]!.roles,
      allianceGroups: catBefore.scenes[0]!.allianceGroups,
      cues: [],
    });
    const plan2 = planVisualScene({
      roomId: catBefore.scenes[1]!.roomId,
      backgroundArtifactId: null,
      cast: catBefore.scenes[1]!.participants.map((p) => ({
        id: p.id,
        name: p.name,
        referenceArtifactId: `ref-${p.id}`,
        performanceInstructions: "",
      })),
      roles: catBefore.scenes[1]!.roles,
      allianceGroups: catBefore.scenes[1]!.allianceGroups,
      cues: [],
    });
    await db.insert(schema.visualScenes).values([
      {
        id: visualSceneId1,
        gameId: visualGameId,
        roomId: catBefore.scenes[0]!.roomId,
        boundarySequence: catBefore.scenes[0]!.boundarySequence,
        afterDialogueSequence: catBefore.scenes[0]!.afterDialogueSequence,
        plan: plan1,
        planHash: sha256StableJson(plan1),
        status: "failed",
      },
      {
        id: visualSceneId2,
        gameId: visualGameId,
        roomId: catBefore.scenes[1]!.roomId,
        boundarySequence: catBefore.scenes[1]!.boundarySequence,
        afterDialogueSequence: catBefore.scenes[1]!.afterDialogueSequence,
        plan: plan2,
        planHash: sha256StableJson(plan2),
        status: "failed",
      },
    ]);

    // F-004: queue sparse audio with requestId "f004-reused-id" on moment 1, then settle the track;
    // reusing "f004-reused-id" on /media/enqueue with a DIFFERENT moment selection + visuals: true
    // MUST reject 409 upfront with ZERO new visual jobs and ZERO new visual credit holds!
    const vAudioSource = await readAudioSource(db, visualGameId);
    const vMoment1 = vAudioSource.lines[0]!.productionMomentId ?? vAudioSource.lines[0]!.momentId;
    const vMoment2 = vAudioSource.lines[1]!.productionMomentId ?? vAudioSource.lines[1]!.momentId;
    const firstSparse = await queueSparseAudioGenerate(db, visualGameId, "producer-user", {
      requestId: "f004-reused-id",
      coverage: "partial",
      momentIds: [vMoment1],
      audience: "public",
      thinking: false,
      geminiDeliveryMode: "standard",
      isProducer: true,
    });
    expect(firstSparse.queuedClipCount).toBe(1);
    await db
      .update(schema.gameAudioTracks)
      .set({ status: "ready" })
      .where(eq(schema.gameAudioTracks.id, firstSparse.trackId));
    await db
      .update(schema.creditHolds)
      .set({ state: "released" })
      .where(and(eq(schema.creditHolds.gameId, visualGameId), eq(schema.creditHolds.operationKind, "audio_track")));

    const mismatchPlan = await planStudioMedia(db, visualGameId, {
      momentIds: [vMoment2],
      audience: "public",
      thinking: false,
      visuals: true,
      audio: true,
    });
    expect(mismatchPlan.audio.unvoicedMomentIds).toContain(vMoment2);
    const mismatchRes = await app.request(`/api/admin/production/games/${visualGameId}/media/enqueue`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${producerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requestId: "f004-reused-id",
        planHash: mismatchPlan.planHash,
        momentIds: [vMoment2],
        audience: "public",
        thinking: false,
        visuals: true,
        audio: true,
      }),
    });
    expect(mismatchRes.status).toBe(409);
    const visualJobsAfterMismatch = await db
      .select()
      .from(schema.visualRepairJobs)
      .where(eq(schema.visualRepairJobs.gameId, visualGameId));
    expect(visualJobsAfterMismatch).toHaveLength(0);

    // F-007: queue an active repair job on scene 1 (so scene 1 is deterministically already_pending),
    // fund credit_enforced operator for strictly ONE scene, and verify enqueueBatchVisuals queues
    // scene 2 while skipping scene 1 as already_pending instead of over-counting both scenes.
    await db.insert(schema.visualRepairJobs).values(
      await storeFields(
        {
          id: randomUUID(),
          gameId: visualGameId,
          sceneId: visualSceneId1,
          version: 1,
          operatorId: "producer-user",
          mode: "regenerate",
          plan: plan1,
          renderContext: { style: "house", roomName: "Lobby", roomDirection: "wide" },
          status: "queued",
          createdAt: new Date().toISOString(),
        },
        { renderContext: "json-gzip" },
      ),
    );
    const cat = await (await import("../services/visual-replay-production.js")).readReplayVisualSceneCatalog(db, visualGameId);
    const s1Cat = cat.scenes.find(s => s.sceneId === visualSceneId1);
    const s2Cat = cat.scenes.find(s => s.sceneId === visualSceneId2);
    expect(s1Cat).toBeTruthy();
    expect(s2Cat).toBeTruthy();
    await ensureCreditAccount(db, "producer-user", { isProducer: false });
    const singleSceneHold = (await import("../services/credit-metering.js")).estimateVisualSceneQuote({
      sceneCount: 1,
      mode: "regenerate",
    }).maxHoldMillicredits;
    await db
      .update(schema.creditAccounts)
      .set({
        billingMode: "credit_enforced",
        grantMillicredits: Math.max(singleSceneHold, 1_000),
        purchasedMillicredits: 0,
        heldMillicredits: 0,
      })
      .where(eq(schema.creditAccounts.userId, "producer-user"));
    const batchRes = await enqueueBatchVisuals(
      db,
      visualGameId,
      "producer-user",
      {
        requestId: "f007-one-pending-one-eligible",
        scenes: [
          { key: s1Cat!.key, previewHash: s1Cat!.previewHash, sceneId: visualSceneId1 },
          { key: s2Cat!.key, previewHash: s2Cat!.previewHash, sceneId: visualSceneId2 },
        ],
      },
      { isProducer: true },
    );
    expect(batchRes.queued).toHaveLength(1);
    expect(batchRes.queued[0]?.sceneId).toBe(visualSceneId2);
    expect(batchRes.skipped.some(s => s.sceneKey === s1Cat!.key && s.code === "already_pending")).toBe(true);
  });

  test("PR #583 R2 Finding 1: partial sparse audio isolates from inactive failed full backfill, reuses ready clips at zero cost, and publishes cleanly", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "sparse-failed-backfill", { extraLines: 1 });
    const source = await readAudioSource(db, gameId);
    expect(source.lines.length).toBeGreaterThanOrEqual(3);
    const [line0, line1, line2] = [source.lines[0]!, source.lines[1]!, source.lines[2]!];
    const moment0 = line0.productionMomentId ?? line0.momentId;
    const moment2 = line2.productionMomentId ?? line2.momentId;

    const voices = await previewGameVoices(db, gameId);
    const voicesPayload = await storeJson(voices);
    const manifestPayload = await storeJson(source);

    // Seed an inactive failed full backfill track with:
    // - line0: already ready with a committed version
    // - line1: unselected failed clip (must NEVER block or bill the new partial track)
    // - line2: unselected pending clip (requested below)
    const [failedFullTrack] = await db
      .insert(schema.gameAudioTracks)
      .values({
        gameId,
        mode: "backfill",
        coverage: "full",
        geminiDeliveryMode: "standard",
        status: "failed",
        active: false,
        voices: voicesPayload,
        manifest: manifestPayload,
        budgetUsd: 5,
        throughEventSequence: source.throughEventSequence,
        readyEventSequence: 0,
        error: "Prior full backfill failed",
        createdById: "producer-user",
      })
      .returning();

    const makeClipData = async (line: typeof line0) => {
      const voice = voices[line.speakerId ?? "house"]!;
      const recipe = audioRecipe(line, voice);
      return {
        sourceHash: audioSourceHash(line),
        recipeHash: sha256StableJson(recipe),
        recipe: await storeJson(recipe),
      };
    };
    const c0 = await makeClipData(line0);
    const c1 = await makeClipData(line1);
    const c2 = await makeClipData(line2);

    const [readyClip] = await db
      .insert(schema.gameAudioClips)
      .values({
        trackId: failedFullTrack!.id,
        momentId: line0.momentId,
        sourceHash: c0.sourceHash,
        recipeHash: c0.recipeHash,
        recipe: c0.recipe,
        status: "ready",
      })
      .returning();
    const [readyVersion] = await db
      .insert(schema.gameAudioVersions)
      .values({
        clipId: readyClip!.id,
        recipeHash: c0.recipeHash,
        recipe: c0.recipe,
        costMicrousd: 900,
        unpriced: false,
        audio: await storeBinary(FAKE_MP3),
        durationMs: 1_200,
        contentType: "audio/mpeg",
      })
      .returning();
    await db
      .update(schema.gameAudioClips)
      .set({ activeVersionId: readyVersion!.id })
      .where(eq(schema.gameAudioClips.id, readyClip!.id));

    await db.insert(schema.gameAudioClips).values([
      {
        trackId: failedFullTrack!.id,
        momentId: line1.momentId,
        sourceHash: c1.sourceHash,
        recipeHash: c1.recipeHash,
        recipe: c1.recipe,
        status: "failed",
        error: "Provider 500 on unselected clip",
      },
      {
        trackId: failedFullTrack!.id,
        momentId: line2.momentId,
        sourceHash: c2.sourceHash,
        recipeHash: c2.recipeHash,
        recipe: c2.recipe,
        status: "pending",
      },
    ]);

    const preflight = await preflightSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "sparse-isolate-req-1",
      coverage: "partial",
      momentIds: [moment0, moment2],
      geminiDeliveryMode: "standard",
      isProducer: true,
    });
    expect(preflight.hasExactReplayHold).toBe(false);
    expect(preflight.requiredRawHoldMillicredits).toBeGreaterThan(0);

    const queued = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "sparse-isolate-req-1",
      coverage: "partial",
      momentIds: [moment0, moment2],
      geminiDeliveryMode: "standard",
      isProducer: true,
    });
    expect(queued.trackId).not.toBe(failedFullTrack!.id);
    expect(queued.coverage).toBe("partial");
    expect(queued.reusedClipCount).toBe(1);
    expect(queued.queuedClipCount).toBe(1);
    expect(queued.totalClipCount).toBe(2);

    // Exact replay with the same requestId resolves to the newly created active partial track.
    const replay = await queueSparseAudioGenerate(db, gameId, "producer-user", {
      requestId: "sparse-isolate-req-1",
      coverage: "partial",
      momentIds: [moment0, moment2],
      geminiDeliveryMode: "standard",
      isProducer: true,
    });
    expect(replay.trackId).toBe(queued.trackId);

    const [failedFullAfter] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, failedFullTrack!.id));
    expect(failedFullAfter?.active).toBe(false);
    expect(failedFullAfter?.status).toBe("failed");

    const [partialTrackRow] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, queued.trackId));
    expect(partialTrackRow?.active).toBe(true);
    expect(partialTrackRow?.coverage).toBe("partial");

    let synthesizedCount = 0;
    const processed = await runAudioTrack(
      db,
      async (recipe) => {
        synthesizedCount++;
        return {
          bytes: FAKE_MP3,
          durationMs: 1_500,
          evidence: {
            provider: recipe.voice.provider,
            model: "test-tts",
            status: 200,
            requestId: `sparse-iso-${synthesizedCount}`,
            elapsedMs: 12,
          },
        };
      },
      undefined,
      queued.trackId,
    );
    expect(processed).toBe(true);
    // Only line2 was synthesized; line0 was copied at zero cost and unselected failed line1 was untouched.
    expect(synthesizedCount).toBe(1);

    const pub = await readAudioPublication(db, gameId, "public", false, true);
    expect(pub?.id).toBe(queued.trackId);
    expect(pub?.clips.find(clip => clip.momentId === moment0)?.versionId).toBeTruthy();
    expect(pub?.clips.find(clip => clip.momentId === moment2)?.versionId).toBeTruthy();
    expect(pub?.clips.find(clip => clip.momentId === (line1.productionMomentId ?? line1.momentId))).toBeUndefined();

    // F-001: Retrying the superseded inactive failed full backfill MUST be rejected before reserving
    // credits or resetting clips so it can never collide with audio_tracks_active_unique.
    await expect(
      retryAudioTrack(db, gameId, failedFullTrack!.id, { userId: "producer-user", isProducer: true }),
    ).rejects.toBeInstanceOf(AudioTrackConflict);
    const [failedFullStillFailed] = await db
      .select()
      .from(schema.gameAudioTracks)
      .where(eq(schema.gameAudioTracks.id, failedFullTrack!.id));
    expect(failedFullStillFailed?.status).toBe("failed");
    expect(failedFullStillFailed?.active).toBe(false);
    expect(
      await db
        .select()
        .from(schema.creditHolds)
        .where(
          and(
            eq(schema.creditHolds.operationKind, "audio_track"),
            eq(schema.creditHolds.targetId, failedFullTrack!.id),
          ),
        ),
    ).toHaveLength(0);
  });

  test("PR #583 R2 Finding 2 & F-004: readProductionTasks hydrates settled billedMillicredits from real settleCreditHold ledger rows (min-billable, exempt admin_telemetry, capped multi-settlement, unsettled)", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "tasks-ledger-billing");
    const makeJob = async (requestKey: string, state: "succeeded" | "rendering", costMicrousd: number) => {
      const selectionDigest = createHash("sha256").update(requestKey).digest("hex");
      const job = await createRenderJob(db, {
        gameId,
        userId: "producer-user",
        requestKey,
        rendererDigest: WORKER_DIGEST,
        input: {
          version: 1,
          workload: "studio-export",
          selectionHash: `sha256:${selectionDigest}`,
          files: [{ path: "manifest.json", sha256: "d".repeat(64), byteLength: 2 }],
        },
      });
      await db
        .update(schema.renderJobs)
        .set({ state, costMicrousd, finishedAt: state === "succeeded" ? new Date() : null })
        .where(eq(schema.renderJobs.id, job.id));
      return job;
    };

    // Job A: credit_enforced minimum-billable settlement (1,000 microusd COGS -> 1,000 mCr min floor, not 1 mCr).
    const jobEnforcedMin = await makeJob("tasks-ledger-enforced-min", "succeeded", 1_000);
    await ensureCreditAccount(db, "tasks-enforced-user", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 50_000 })
      .where(eq(schema.creditAccounts.userId, "tasks-enforced-user"));
    const holdA = await reserveCreditHold(db, {
      idempotencyKey: `tasks-ledger-hold-a:${jobEnforcedMin.id}`,
      userId: "tasks-enforced-user",
      gameId,
      operationKind: "render_export",
      targetId: jobEnforcedMin.id,
      holdMillicredits: 5_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    const settledA = await settleCreditHold(db, {
      holdId: holdA.hold.id,
      providerCostMicrousd: 1_000,
      pricingSource: "aws-fargate-s3-2026-12",
    });
    expect(settledA.ledgerEntry.entryType).toBe("debit");
    expect(settledA.ledgerEntry.billedMillicredits).toBe(1_000);

    // Job B: exempt account settlement writes admin_telemetry with 0 mCr billed despite 50,000 microusd COGS.
    const jobExempt = await makeJob("tasks-ledger-exempt", "succeeded", 50_000);
    await ensureCreditAccount(db, "tasks-exempt-user", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ billingMode: "exempt" })
      .where(eq(schema.creditAccounts.userId, "tasks-exempt-user"));
    const holdB = await reserveCreditHold(db, {
      idempotencyKey: `tasks-ledger-hold-b:${jobExempt.id}`,
      userId: "tasks-exempt-user",
      gameId,
      operationKind: "render_export",
      targetId: jobExempt.id,
      holdMillicredits: 15_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    const settledB = await settleCreditHold(db, {
      holdId: holdB.hold.id,
      providerCostMicrousd: 50_000,
      pricingSource: "aws-fargate-s3-2026-12",
    });
    expect(settledB.ledgerEntry.entryType).toBe("admin_telemetry");
    expect(settledB.ledgerEntry.billedMillicredits).toBe(0);

    // Job C: capped settlement + multi-settlement aggregation on one target (4,000 mCr capped + 2,000 mCr = 6,000 mCr).
    const jobCappedMulti = await makeJob("tasks-ledger-capped-multi", "succeeded", 60_000);
    const holdC1 = await reserveCreditHold(db, {
      idempotencyKey: `tasks-ledger-hold-c1:${jobCappedMulti.id}`,
      userId: "tasks-enforced-user",
      gameId,
      operationKind: "render_export",
      targetId: jobCappedMulti.id,
      holdMillicredits: 4_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    const settledC1 = await settleCreditHold(db, {
      holdId: holdC1.hold.id,
      providerCostMicrousd: 50_000,
      pricingSource: "aws-fargate-s3-2026-12",
      maxBilledMillicredits: holdC1.hold.heldMillicredits,
    });
    expect(settledC1.ledgerEntry.billedMillicredits).toBe(4_000);
    const holdC2 = await reserveCreditHold(db, {
      idempotencyKey: `tasks-ledger-hold-c2:${jobCappedMulti.id}`,
      userId: "tasks-enforced-user",
      gameId,
      operationKind: "render_export",
      targetId: jobCappedMulti.id,
      holdMillicredits: 5_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });
    const settledC2 = await settleCreditHold(db, {
      holdId: holdC2.hold.id,
      providerCostMicrousd: 10_000,
      pricingSource: "aws-fargate-s3-2026-12",
    });
    expect(settledC2.ledgerEntry.billedMillicredits).toBe(2_000);

    // Job D: active rendering job with partial costMicrousd and an open (unsettled) hold -> billedMillicredits: null.
    const jobUnsettled = await makeJob("tasks-ledger-unsettled", "rendering", 5_000);
    await reserveCreditHold(db, {
      idempotencyKey: `tasks-ledger-hold-d:${jobUnsettled.id}`,
      userId: "tasks-enforced-user",
      gameId,
      operationKind: "render_export",
      targetId: jobUnsettled.id,
      holdMillicredits: 5_000,
      isProducer: false,
      preserveExistingBillingMode: true,
    });

    const tasksRes = await readProductionTasks(db, {
      gameId,
      status: "all",
      kinds: ["render_export"],
      limit: 20,
    });
    const byJobId = new Map(tasksRes.tasks.map(t => [t.target.jobId, t]));

    expect(byJobId.get(jobEnforcedMin.id)?.costMicrousd).toBe(1_000);
    expect(byJobId.get(jobEnforcedMin.id)?.billedMillicredits).toBe(1_000);

    expect(byJobId.get(jobExempt.id)?.costMicrousd).toBe(50_000);
    expect(byJobId.get(jobExempt.id)?.billedMillicredits).toBe(0);

    expect(byJobId.get(jobCappedMulti.id)?.costMicrousd).toBe(60_000);
    expect(byJobId.get(jobCappedMulti.id)?.billedMillicredits).toBe(6_000);

    expect(byJobId.get(jobUnsettled.id)?.costMicrousd).toBe(5_000);
    expect(byJobId.get(jobUnsettled.id)?.billedMillicredits).toBeNull();
  });

  test("PR #583 F-002: POST .../trailer-render reserves render_trailer hold and dispatchRenderJobs atomically settles hold on publication recovery", async () => {
    const prevDigest = process.env.RENDER_JOB_WORKER_DIGEST;
    const prevDispatchUrl = process.env.RENDER_JOB_DISPATCH_URL;
    const prevDispatchSecret = process.env.RENDER_JOB_DISPATCH_SECRET;
    process.env.RENDER_JOB_WORKER_DIGEST = WORKER_DIGEST;
    delete process.env.RENDER_JOB_DISPATCH_URL;
    delete process.env.RENDER_JOB_DISPATCH_SECRET;
    try {
      const { gameId } = await seedCompletedInfluenceGame(db, "trailer-hold-recovery");
      await db.insert(schema.postgameMediaRenderRelease).values({ id: 1 }).onConflictDoNothing();
      await db.insert(schema.gamePostgameMedia).values({
        gameId,
        mediaType: "house_highlights_trailer",
        status: "queued",
        renderVersion: 1,
      });

      // Configure producer-user as zero-balance credit_enforced -> POST .../trailer-render rejects 402.
      await ensureCreditAccount(db, "producer-user", { isProducer: false });
      await db
        .update(schema.creditAccounts)
        .set({ billingMode: "credit_enforced", grantMillicredits: 0, purchasedMillicredits: 0, heldMillicredits: 0 })
        .where(eq(schema.creditAccounts.userId, "producer-user"));

      const blockedRes = await app.request(`/api/admin/production/games/${gameId}/trailer-render`, {
        method: "POST",
        headers: { Authorization: `Bearer ${producerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requestKey: "trailer-unfunded-1" }),
      });
      expect(blockedRes.status).toBe(402);
      expect(
        await db.select().from(schema.renderJobs).where(eq(schema.renderJobs.gameId, gameId)),
      ).toHaveLength(0);

      // Fund account -> POST .../trailer-render admits queued job + reserves render_trailer hold.
      await db
        .update(schema.creditAccounts)
        .set({ grantMillicredits: 200_000 })
        .where(eq(schema.creditAccounts.userId, "producer-user"));
      const admittedRes = await app.request(`/api/admin/production/games/${gameId}/trailer-render`, {
        method: "POST",
        headers: { Authorization: `Bearer ${producerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requestKey: "trailer-funded-1" }),
      });
      expect(admittedRes.status).toBe(202);
      const admitted = (await admittedRes.json()) as { id: string; executionId: string; state: string };
      expect(admitted.state).toBe("queued");

      const [openHold] = await db
        .select()
        .from(schema.creditHolds)
        .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(admitted.id, admitted.executionId)));
      expect(openHold?.operationKind).toBe("render_trailer");
      expect(openHold?.state).toBe("held");

      // Simulate worker claim + public trailer publication completed while render_jobs is still rendering,
      // then run dispatchRenderJobs -> atomically marks succeeded, records cost, and settles render_trailer hold.
      const claimedAt = new Date(Date.now() - 45_000);
      await db
        .update(schema.renderJobs)
        .set({ state: "rendering", claimedAt, leaseExpiresAt: new Date(Date.now() + 300_000).toISOString() })
        .where(eq(schema.renderJobs.id, admitted.id));
      await db
        .update(schema.gamePostgameMedia)
        .set({
          status: "ready",
          currentReadyRenderVersion: 1,
          currentReadyDurationMs: 15_800,
          currentReadyPublishedAt: new Date().toISOString(),
          currentReadyArtifactMetadata: {
            preview: {
              title: "House Highlights",
              description: "The game, cut by The House.",
            },
            video: {
              publicUrl: `https://media.example.test/postgame/${gameId}/v1/trailer.mp4`,
              objectKey: `postgame/${gameId}/v1/trailer.mp4`,
              contentType: "video/mp4",
              byteLength: 1_024_000,
              sha256: `sha256:${"a".repeat(64)}`,
              width: 1920,
              height: 1080,
            },
            poster: {
              publicUrl: `https://media.example.test/postgame/${gameId}/v1/poster.png`,
              objectKey: `postgame/${gameId}/v1/poster.png`,
              contentType: "image/png",
              byteLength: 64_000,
              sha256: `sha256:${"b".repeat(64)}`,
              altText: "Trailer preview",
            },
            captions: {
              publicUrl: `https://media.example.test/postgame/${gameId}/v1/captions.vtt`,
              objectKey: `postgame/${gameId}/v1/captions.vtt`,
              contentType: "text/vtt",
              byteLength: 2_048,
              sha256: `sha256:${"c".repeat(64)}`,
              language: "en",
              label: "English",
            },
            manifest: {
              publicUrl: `https://media.example.test/postgame/${gameId}/v1/metadata.json`,
              objectKey: `postgame/${gameId}/v1/metadata.json`,
              contentType: "application/json",
              byteLength: 4_096,
              sha256: `sha256:${"d".repeat(64)}`,
            },
            storage: {
              provider: "s3",
              bucket: "test-postgame-media",
            },
          },
        })
        .where(eq(schema.gamePostgameMedia.gameId, gameId));

      await dispatchRenderJobs(db);

      const [recoveredJob] = await db
        .select()
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, admitted.id));
      expect(recoveredJob?.state).toBe("succeeded");
      expect(recoveredJob?.costMicrousd).toBeGreaterThan(0);

      const [settledHold] = await db
        .select()
        .from(schema.creditHolds)
        .where(eq(schema.creditHolds.id, openHold!.id));
      expect(settledHold?.state).toBe("captured");

      const trailerLedger = await db
        .select()
        .from(schema.creditLedgerEntries)
        .where(
          and(
            eq(schema.creditLedgerEntries.operationKind, "render_trailer"),
            eq(schema.creditLedgerEntries.targetId, admitted.id),
          ),
        );
      expect(trailerLedger).toHaveLength(1);
      expect(trailerLedger[0]?.entryType).toBe("debit");
      expect(trailerLedger[0]?.billedMillicredits).toBeGreaterThan(0);

      const [acctAfter] = await db
        .select()
        .from(schema.creditAccounts)
        .where(eq(schema.creditAccounts.userId, "producer-user"));
      expect(acctAfter?.heldMillicredits).toBe(0);
      expect(acctAfter!.grantMillicredits).toBe(200_000 - trailerLedger[0]!.billedMillicredits);
    } finally {
      if (prevDigest === undefined) delete process.env.RENDER_JOB_WORKER_DIGEST;
      else process.env.RENDER_JOB_WORKER_DIGEST = prevDigest;
      if (prevDispatchUrl === undefined) delete process.env.RENDER_JOB_DISPATCH_URL;
      else process.env.RENDER_JOB_DISPATCH_URL = prevDispatchUrl;
      if (prevDispatchSecret === undefined) delete process.env.RENDER_JOB_DISPATCH_SECRET;
      else process.env.RENDER_JOB_DISPATCH_SECRET = prevDispatchSecret;
    }
  });

  test("PR #583 post-merge Finding 2: recovering a failed trailer after publication preserves finalized attempt cost without double-counting", async () => {
    const prevDigest = process.env.RENDER_JOB_WORKER_DIGEST;
    const prevDispatchUrl = process.env.RENDER_JOB_DISPATCH_URL;
    const prevDispatchSecret = process.env.RENDER_JOB_DISPATCH_SECRET;
    process.env.RENDER_JOB_WORKER_DIGEST = WORKER_DIGEST;
    delete process.env.RENDER_JOB_DISPATCH_URL;
    delete process.env.RENDER_JOB_DISPATCH_SECRET;
    try {
      const { gameId } = await seedCompletedInfluenceGame(db, "trailer-failed-recovery-no-double-count");
      await db.insert(schema.postgameMediaRenderRelease).values({ id: 1 }).onConflictDoNothing();
      await db.insert(schema.gamePostgameMedia).values({
        gameId,
        mediaType: "house_highlights_trailer",
        status: "queued",
        renderVersion: 1,
      });

      await ensureCreditAccount(db, "producer-user", { isProducer: false });
      await db
        .update(schema.creditAccounts)
        .set({ billingMode: "credit_enforced", grantMillicredits: 200_000, purchasedMillicredits: 0, heldMillicredits: 0 })
        .where(eq(schema.creditAccounts.userId, "producer-user"));

      const admittedRes = await app.request(`/api/admin/production/games/${gameId}/trailer-render`, {
        method: "POST",
        headers: { Authorization: `Bearer ${producerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requestKey: "trailer-failed-then-recovered-1" }),
      });
      expect(admittedRes.status).toBe(202);
      const admitted = (await admittedRes.json()) as { id: string; executionId: string };

      const leaseToken = "a".repeat(64);
      const leaseHash = createHash("sha256").update(leaseToken).digest("hex");
      const claimedAt = new Date(Date.now() - 120_000);
      await db
        .update(schema.renderJobs)
        .set({
          state: "rendering",
          workerId: "worker-trailer-1",
          leaseHash,
          leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
          claimedAt,
          attempt: 1,
        })
        .where(eq(schema.renderJobs.id, admitted.id));

      // Worker fails after publication already committed on game_postgame_media ->
      // failRenderJob records finalized compute cost, finishedAt, and settles the hold.
      await failRenderJob(db, admitted.id, leaseToken);
      const [failedJob] = await db
        .select()
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, admitted.id));
      expect(failedJob?.state).toBe("failed");
      expect(failedJob?.costMicrousd).toBeGreaterThan(0);
      expect(failedJob?.finishedAt).not.toBeNull();
      const recordedFailedCost = failedJob!.costMicrousd!;
      const recordedFinishedAtMs = failedJob!.finishedAt!.getTime();

      // Mark public trailer published for the same renderVersion, then run dispatchRenderJobs.
      await db
        .update(schema.gamePostgameMedia)
        .set({
          status: "ready",
          currentReadyRenderVersion: 1,
          currentReadyDurationMs: 15_800,
          currentReadyPublishedAt: new Date().toISOString(),
          currentReadyArtifactMetadata: {
            preview: { title: "House Highlights", description: "The game, cut by The House." },
            video: {
              publicUrl: `https://media.example.test/postgame/${gameId}/v1/trailer.mp4`,
              objectKey: `postgame/${gameId}/v1/trailer.mp4`,
              contentType: "video/mp4",
              byteLength: 1_024_000,
              sha256: `sha256:${"a".repeat(64)}`,
              width: 1920,
              height: 1080,
            },
            poster: {
              publicUrl: `https://media.example.test/postgame/${gameId}/v1/poster.png`,
              objectKey: `postgame/${gameId}/v1/poster.png`,
              contentType: "image/png",
              byteLength: 64_000,
              sha256: `sha256:${"b".repeat(64)}`,
              altText: "Trailer preview",
            },
            captions: {
              publicUrl: `https://media.example.test/postgame/${gameId}/v1/captions.vtt`,
              objectKey: `postgame/${gameId}/v1/captions.vtt`,
              contentType: "text/vtt",
              byteLength: 2_048,
              sha256: `sha256:${"c".repeat(64)}`,
              language: "en",
              label: "English",
            },
            manifest: {
              publicUrl: `https://media.example.test/postgame/${gameId}/v1/metadata.json`,
              objectKey: `postgame/${gameId}/v1/metadata.json`,
              contentType: "application/json",
              byteLength: 4_096,
              sha256: `sha256:${"d".repeat(64)}`,
            },
            storage: { provider: "s3", bucket: "test-postgame-media" },
          },
        })
        .where(eq(schema.gamePostgameMedia.gameId, gameId));

      await dispatchRenderJobs(db);

      const [recoveredJob] = await db
        .select()
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, admitted.id));
      expect(recoveredJob?.state).toBe("succeeded");
      expect(recoveredJob?.failure).toBeNull();
      expect(recoveredJob?.costMicrousd).toBe(recordedFailedCost);
      expect(recoveredJob?.finishedAt?.getTime()).toBe(recordedFinishedAtMs);

      const trailerLedger = await db
        .select()
        .from(schema.creditLedgerEntries)
        .where(
          and(
            eq(schema.creditLedgerEntries.operationKind, "render_trailer"),
            eq(schema.creditLedgerEntries.targetId, admitted.id),
          ),
        );
      expect(trailerLedger).toHaveLength(1);
    } finally {
      if (prevDigest === undefined) delete process.env.RENDER_JOB_WORKER_DIGEST;
      else process.env.RENDER_JOB_WORKER_DIGEST = prevDigest;
      if (prevDispatchUrl === undefined) delete process.env.RENDER_JOB_DISPATCH_URL;
      else process.env.RENDER_JOB_DISPATCH_URL = prevDispatchUrl;
      if (prevDispatchSecret === undefined) delete process.env.RENDER_JOB_DISPATCH_SECRET;
      else process.env.RENDER_JOB_DISPATCH_SECRET = prevDispatchSecret;
    }
  });

  test("PR #583 R3 Finding 2: render compute billing stops at requestRenderFinalization even when verification runs minutes later", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "render-finalize-clock");
    setRenderObjectStorageForTests({
      upload: async () => ({ url: "https://storage.test/upload", headers: {} }),
      download: async () => "https://storage.test/download",
      verify: async () => {},
    });
    try {
      await db
        .insert(schema.users)
        .values({ id: "render-clock-user", displayName: "Render Clock User" })
        .onConflictDoNothing();
      await ensureCreditAccount(db, "render-clock-user", { isProducer: false });
      await db
        .update(schema.creditAccounts)
        .set({ billingMode: "credit_enforced", grantMillicredits: 500_000, purchasedMillicredits: 0, heldMillicredits: 0 })
        .where(eq(schema.creditAccounts.userId, "render-clock-user"));

      const job = await createRenderJob(db, {
        gameId,
        userId: "render-clock-user",
        requestKey: "render-finalize-clock-1",
        rendererDigest: WORKER_DIGEST,
        input: {
          version: 1,
          workload: "studio-export",
          selectionHash: `sha256:${"e".repeat(64)}`,
          files: [{ path: "manifest.json", sha256: "d".repeat(64), byteLength: 2 }],
        },
      });
      await reserveCreditHold(db, {
        idempotencyKey: renderJobHoldKey(job.id, job.executionId),
        userId: "render-clock-user",
        gameId,
        operationKind: "render_export",
        targetId: job.id,
        holdMillicredits: 100_000,
        isProducer: false,
        preserveExistingBillingMode: true,
      });

      await queueRenderJob(db, job.id);
      const claimed = await claimRenderJob(db, job.id, "worker-clock", WORKER_DIGEST, job.executionId);
      const outputSha = "f".repeat(64);
      const outputBytes = 2_000_000;
      await outputTarget(db, job.id, claimed.leaseToken, outputSha, outputBytes);
      const receipt = {
        schema: "house.replay-export-receipt",
        outputHash: outputSha,
        bytes: outputBytes,
      };
      // F-001: Concurrent finalization requests must preserve the first uploading -> verifying cutoff
      // and reject late outputTarget calls that would revert verifying back to uploading.
      await Promise.all([
        requestRenderFinalization(db, job.id, claimed.leaseToken, receipt),
        requestRenderFinalization(db, job.id, claimed.leaseToken, receipt),
      ]);
      await expect(outputTarget(db, job.id, claimed.leaseToken, outputSha, outputBytes)).rejects.toThrow(
        "Stale lease or different output declaration",
      );

      const [verifyingRow] = await db
        .select()
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, job.id));
      expect(verifyingRow?.state).toBe("verifying");
      expect(verifyingRow?.finishedAt).toBeInstanceOf(Date);

      // Simulate a 40s worker render/upload followed by a 10-minute verifier delay.
      const finalizedAt = new Date(Date.now() - 600_000);
      const claimedAt = new Date(finalizedAt.getTime() - 40_000);
      await db
        .update(schema.renderJobs)
        .set({ claimedAt, finishedAt: finalizedAt })
        .where(eq(schema.renderJobs.id, job.id));

      // Even a late idempotent finalization retry cannot overwrite the persisted compute-end timestamp.
      await requestRenderFinalization(db, job.id, claimed.leaseToken, receipt);
      const [afterRetryFinalization] = await db
        .select()
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, job.id));
      expect(afterRetryFinalization?.finishedAt?.getTime()).toBe(finalizedAt.getTime());

      await verifyPendingRenderById(db, job.id);

      const expectedCostMicrousd = computeRenderCostMicrousd({ wallSeconds: 40, egressBytes: outputBytes });
      const inflatedCostMicrousd = computeRenderCostMicrousd({ wallSeconds: 640, egressBytes: outputBytes });
      expect(inflatedCostMicrousd).toBeGreaterThan(expectedCostMicrousd);

      const [doneRow] = await db
        .select()
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, job.id));
      expect(doneRow?.state).toBe("succeeded");
      expect(doneRow?.costMicrousd).toBe(expectedCostMicrousd);
      expect(doneRow?.finishedAt?.getTime()).toBe(finalizedAt.getTime());

      const [ledger] = await db
        .select()
        .from(schema.creditLedgerEntries)
        .where(
          and(
            eq(schema.creditLedgerEntries.operationKind, "render_export"),
            eq(schema.creditLedgerEntries.targetId, job.id),
          ),
        );
      expect(ledger?.providerCostMicrousd).toBe(expectedCostMicrousd);
    } finally {
      setRenderObjectStorageForTests(undefined);
    }
  });

  test("PR #583 P2 (4991574325): Werewolf audience-split dawn retakes and activations isolate Mystery from Omniscient", async () => {
    const gameId = `ww-retake-audience-${randomUUID().slice(0, 8)}`;
    const events = await completedWerewolfResultsFixture("saved", gameId);
    await db.insert(schema.games).values({
      id: gameId,
      slug: gameId,
      gameKind: "werewolf",
      status: "completed",
      startedAt: "2026-10-25T00:00:00.000Z",
      config: JSON.stringify({ visibility: "public", audioMode: true }),
    });
    await db.insert(schema.werewolfEvents).values(
      events.map(event => ({ gameId, sequence: event.sequence, event })),
    );

    const source = await readAudioSource(db, gameId);
    const omniscientLine = source.lines.find(line => line.speakerId === null && line.text.includes("protection saved"));
    expect(omniscientLine).toBeDefined();
    const mysteryLine = source.lines.find(line => line.productionMomentId === omniscientLine!.momentId);
    expect(mysteryLine).toBeDefined();
    expect(mysteryLine!.momentId).toBe(`${omniscientLine!.momentId}:mystery`);
    expect(mysteryLine!.audiences).toEqual(["mystery"]);
    expect(omniscientLine!.audiences).toEqual(["omniscient"]);

    // Seed an active partial track with baseline active versions for BOTH the Mystery and Omniscient dawn lines.
    const voices = await previewGameVoices(db, gameId);
    const [track] = await db
      .insert(schema.gameAudioTracks)
      .values({
        gameId,
        mode: "backfill",
        coverage: "partial",
        geminiDeliveryMode: "standard",
        status: "ready",
        active: true,
        voices: await storeJson(voices),
        manifest: await storeJson(source),
        budgetUsd: 5,
        throughEventSequence: source.throughEventSequence,
        readyEventSequence: source.throughEventSequence,
        createdById: "producer-user",
      })
      .returning();

    const seedBaselineClip = async (line: typeof omniscientLine & object, label: string) => {
      const voice = voices[line.speakerId ?? "house"]!;
      const recipe = audioRecipe(line, voice);
      const [clip] = await db
        .insert(schema.gameAudioClips)
        .values({
          trackId: track!.id,
          momentId: line.momentId,
          sourceHash: audioSourceHash(line),
          recipeHash: sha256StableJson(recipe),
          recipe: await storeJson(recipe),
          status: "ready",
        })
        .returning();
      const [ver] = await db
        .insert(schema.gameAudioVersions)
        .values({
          clipId: clip!.id,
          recipeHash: sha256StableJson(recipe),
          recipe: await storeJson(recipe),
          audio: await storeBinary(Buffer.concat([FAKE_MP3, Buffer.from(label)])),
          durationMs: 1500,
          contentType: "audio/mpeg",
          unpriced: true,
        })
        .returning();
      await db
        .update(schema.gameAudioClips)
        .set({ activeVersionId: ver!.id })
        .where(eq(schema.gameAudioClips.id, clip!.id));
      return { clipId: clip!.id, versionId: ver!.id };
    };
    const omniBaseline = await seedBaselineClip(omniscientLine!, "omni-v1");
    const mysteryBaseline = await seedBaselineClip(mysteryLine!, "mystery-v1");

    const app = new Hono<AuthEnv>();
    app.route("/", createProductionStudioRoutes(db));
    const producerToken = await createSessionToken("producer-user");
    const headers = {
      Authorization: `Bearer ${producerToken}`,
      "Content-Type": "application/json",
    };
    const canonicalMomentId = omniscientLine!.momentId;

    // 1. GET /takes?audience=mystery resolves the spoiler-free Mystery narration, while ?audience=omniscient resolves Omniscient.
    const mysteryTakesRes = await app.request(
      `/api/admin/production/games/${gameId}/audio/clips/${encodeURIComponent(canonicalMomentId)}/takes?audience=mystery`,
      { headers },
    );
    expect(mysteryTakesRes.status).toBe(200);
    const mysteryTakes = await mysteryTakesRes.json() as {
      acceptedText: string;
      activeVersionId: string | null;
      takes: Array<{ versionId: string; audioUrl: string }>;
    };
    expect(mysteryTakes.acceptedText).toBe(mysteryLine!.text);
    expect(mysteryTakes.activeVersionId).toBe(mysteryBaseline.versionId);
    expect(mysteryTakes.takes[0]?.audioUrl).toContain("audience=mystery&thinking=off");

    const omniTakesRes = await app.request(
      `/api/admin/production/games/${gameId}/audio/clips/${encodeURIComponent(canonicalMomentId)}/takes?audience=omniscient`,
      { headers },
    );
    expect(omniTakesRes.status).toBe(200);
    const omniTakes = await omniTakesRes.json() as {
      acceptedText: string;
      activeVersionId: string | null;
      takes: Array<{ versionId: string; audioUrl: string }>;
    };
    expect(omniTakes.acceptedText).toBe(omniscientLine!.text);
    expect(omniTakes.activeVersionId).toBe(omniBaseline.versionId);
    expect(omniTakes.takes[0]?.audioUrl).toContain("audience=omniscient&thinking=off");

    // Invalid, empty, and ambiguous repeated audience query params fail closed with 400 (F-006).
    for (const query of ["?audience=bogus", "?audience=", "?audience=mystery&audience=omniscient"]) {
      const badAudienceRes = await app.request(
        `/api/admin/production/games/${gameId}/audio/clips/${encodeURIComponent(canonicalMomentId)}/takes${query}`,
        { headers },
      );
      expect(badAudienceRes.status).toBe(400);
    }

    // F-005: Legacy pre-deploy audience-less retake job hash remains idempotent when retried without `audience`.
    const legacyRequestId = "legacy-predeploy-audienceless-1";
    const legacyHash = sha256StableJson({
      momentIds: [canonicalMomentId],
      direction: null,
      provider: null,
      serviceTier: null,
      voiceId: null,
      autoActivate: true,
    });
    const [legacyJob] = await db
      .insert(schema.audioClipRetakeJobs)
      .values(
        await storeFields(
          {
            gameId,
            trackId: track!.id,
            operatorId: "producer-user",
            requestId: legacyRequestId,
            studioSessionId: null,
            status: "queued" as const,
            momentCount: 1,
            primaryMomentId: canonicalMomentId,
            completedCount: 0,
            failedCount: 0,
            provider: "xai",
            serviceTier: "standard",
            autoActivate: true,
            requestPayload: {
              version: 1,
              requestHash: legacyHash,
              items: [{ momentId: canonicalMomentId, lineMomentId: omniscientLine!.momentId, status: "pending" }],
              autoActivate: true,
            },
          },
          { requestPayload: "json-gzip" },
        ),
      )
      .returning();
    const holdsBeforeRetry = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.gameId, gameId));
    const retriedLegacy = await enqueueAudioClipRetake(db, gameId, "producer-user", {
      requestId: legacyRequestId,
      momentIds: [canonicalMomentId],
      autoActivate: true,
    });
    expect(retriedLegacy.jobId).toBe(legacyJob!.id);
    const holdsAfterRetry = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.gameId, gameId));
    expect(holdsAfterRetry).toHaveLength(holdsBeforeRetry.length);
    // Mark legacy fixture job ready so activeRetakeJob checks below test strictly the new Mystery job.
    await db
      .update(schema.audioClipRetakeJobs)
      .set({ status: "ready" })
      .where(eq(schema.audioClipRetakeJobs.id, legacyJob!.id));

    // 2. Enqueue a Mystery retake via the canonical momentId + audience="mystery" (autoActivate: false).
    const retakeRes = await app.request(`/api/admin/production/games/${gameId}/audio/clips/retake`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        requestId: "ww-mystery-dawn-retake-1",
        momentIds: [canonicalMomentId],
        audience: "mystery",
        direction: { style: "Quiet suspenseful dawn" },
        autoActivate: false,
      }),
    });
    expect(retakeRes.status).toBe(202);
    const retakeBody = await retakeRes.json() as { jobId: string };

    // Active retake job appears ONLY for Mystery, NOT Omniscient!
    const mysteryWhileQueued = await readAudioClipTakes(db, gameId, canonicalMomentId, { audience: "mystery" });
    const omniWhileQueued = await readAudioClipTakes(db, gameId, canonicalMomentId, { audience: "omniscient" });
    expect(mysteryWhileQueued.activeRetakeJob?.id).toBe(retakeBody.jobId);
    expect(omniWhileQueued.activeRetakeJob).toBeNull();

    // Reusing the same requestId with audience="omniscient" must conflict (409).
    const conflictRes = await app.request(`/api/admin/production/games/${gameId}/audio/clips/retake`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        requestId: "ww-mystery-dawn-retake-1",
        momentIds: [canonicalMomentId],
        audience: "omniscient",
        direction: { style: "Quiet suspenseful dawn" },
        autoActivate: false,
      }),
    });
    expect(conflictRes.status).toBe(409);

    // 3. Execute the retake worker and confirm it synthesized the Mystery text (never Omniscient).
    let synthesizedText = "";
    const outcome = await runAudioClipRetakeJob(db, {
      onlyJobId: retakeBody.jobId,
      provider: async recipe => {
        synthesizedText = recipe.text;
        return {
          bytes: Buffer.concat([FAKE_MP3, Buffer.from("mystery-v2-retake")]),
          durationMs: 1820,
          evidence: { fixture: "mystery-retake" },
        };
      },
    });
    expect(outcome).toBe("processed");
    expect(synthesizedText).toBe(mysteryLine!.text);

    const mysteryAfter = await readAudioClipTakes(db, gameId, canonicalMomentId, { audience: "mystery" });
    const omniAfter = await readAudioClipTakes(db, gameId, canonicalMomentId, { audience: "omniscient" });
    expect(mysteryAfter.takes).toHaveLength(2);
    expect(omniAfter.takes).toHaveLength(1);
    expect(omniAfter.activeVersionId).toBe(omniBaseline.versionId);

    const mysteryV2 = mysteryAfter.takes.find(t => t.versionId !== mysteryBaseline.versionId)!;
    expect(mysteryV2).toBeDefined();

    // 4. Cross-audience activation (Mystery version under Omniscient) MUST fail closed (400).
    const crossActivateRes = await app.request(
      `/api/admin/production/games/${gameId}/audio/clips/${encodeURIComponent(canonicalMomentId)}/activate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ versionId: mysteryV2.versionId, audience: "omniscient" }),
      },
    );
    expect(crossActivateRes.status).toBe(400);

    // 5. Activating under audience="mystery" swaps ONLY the Mystery publication; Omniscient stays on omniBaseline!
    const activated = await activateAudioClipTake(
      db,
      gameId,
      canonicalMomentId,
      { versionId: mysteryV2.versionId, audience: "mystery" },
      { operatorId: "producer-user" },
    );
    expect(activated.activeVersionId).toBe(mysteryV2.versionId);
    expect(activated.audioUrl).toContain("audience=mystery&thinking=off");

    const mysteryPub = await readAudioPublication(db, gameId, "mystery", false, true);
    const omniPub = await readAudioPublication(db, gameId, "omniscient", true, true);
    expect(mysteryPub?.clips.find(c => c.momentId === canonicalMomentId)?.versionId).toBe(mysteryV2.versionId);
    expect(omniPub?.clips.find(c => c.momentId === canonicalMomentId)?.versionId).toBe(omniBaseline.versionId);
  });

  test("PR #593 F-002: retake undispatched auth failures do not consume synthesis attempts across retries or worker restart", async () => {
    const { gameId } = await seedCompletedInfluenceGame(db, "retake-wif-undispatched-auth");
    const source = await readAudioSource(db, gameId);
    const momentId = source.lines[0]!.momentId;

    const retake = await enqueueAudioClipRetake(
      db,
      gameId,
      "producer-user",
      {
        requestId: "retake-wif-undispatched-1",
        momentIds: [momentId],
        autoActivate: true,
        direction: { style: "calm" },
      },
      { isProducer: true },
    );

    // Run 1: 2 undispatched auth failures followed by an abort before transmission -> worker restarts cleanly.
    const abortCtrl = new AbortController();
    let run1Calls = 0;
    const firstOutcome = await runAudioClipRetakeJob(db, {
      onlyJobId: retake.jobId,
      signal: abortCtrl.signal,
      backoffMs: () => 0,
      provider: async () => {
        run1Calls += 1;
        if (run1Calls <= 2) {
          throw new AudioProviderFailure("Gemini auth failed before dispatch", true, { stage: "auth" }, { dispatched: false });
        }
        abortCtrl.abort(new Error("SIGTERM during auth refresh"));
        throw new AudioProviderFailure("Gemini auth aborted before dispatch", true, { stage: "auth" }, { dispatched: false });
      },
    });
    expect(firstOutcome).toBe("interrupted");
    expect(run1Calls).toBe(3);

    // Run 2 (post-restart): all 3 synthesis attempts must STILL be available (2 dispatched 503s + 1 final success).
    let run2Calls = 0;
    const secondOutcome = await runAudioClipRetakeJob(db, {
      onlyJobId: retake.jobId,
      backoffMs: () => 0,
      provider: async () => {
        run2Calls += 1;
        if (run2Calls <= 2) {
          throw new AudioProviderFailure("Transient provider 503", true, { status: 503 }, { status: 503 });
        }
        return {
          bytes: Buffer.concat([FAKE_MP3, Buffer.from("retake-after-wif-recovery")]),
          durationMs: 1_500,
          evidence: { provider: "google" },
        };
      },
    });
    expect(secondOutcome).toBe("processed");
    expect(run2Calls).toBe(3);

    const [finalJob] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, retake.jobId));
    expect(finalJob?.status).toBe("ready");
    expect(finalJob?.completedCount).toBe(1);
    const attemptRows = await db
      .select()
      .from(schema.gameAudioAttempts)
      .where(eq(schema.gameAudioAttempts.leaseId, retake.jobId));
    const unbilledFailed = attemptRows.filter((r) => r.status === "failed" && r.billableCharacters === 0 && r.costMicrousd === 0);
    const billedFailed = attemptRows.filter((r) => r.status === "failed" && r.billableCharacters > 0);
    const succeeded = attemptRows.filter((r) => r.status === "succeeded");
    expect(unbilledFailed).toHaveLength(2);
    expect(billedFailed).toHaveLength(2);
    expect(succeeded).toHaveLength(1);

    // Part B (F-006): interrupting during undispatched auth backoff checkpoints undispatchedAuthRetries
    // so worker restarts only receive the remaining auth retry allowance (never resetting to 3).
    const boundedRetake = await enqueueAudioClipRetake(
      db,
      gameId,
      "producer-user",
      {
        requestId: "retake-wif-auth-bound-restart-1",
        momentIds: [momentId],
        autoActivate: false,
        direction: { style: "urgent" },
      },
      { isProducer: true },
    );

    const backoffAbort = new AbortController();
    let boundedRun1Calls = 0;
    const boundedFirst = await runAudioClipRetakeJob(db, {
      onlyJobId: boundedRetake.jobId,
      signal: backoffAbort.signal,
      backoffMs: (attemptIndex) => {
        if (attemptIndex === 1) {
          // Interrupt during backoff right after the 2nd undispatched auth failure.
          backoffAbort.abort(new Error("SIGTERM during auth retry backoff"));
          return 5_000;
        }
        return 0;
      },
      provider: async () => {
        boundedRun1Calls += 1;
        throw new AudioProviderFailure("Gemini auth failed before dispatch", true, { stage: "auth" }, { dispatched: false });
      },
    });
    expect(boundedFirst).toBe("interrupted");
    expect(boundedRun1Calls).toBe(2);

    // Worker 2 resumes with only 1 remaining retry allowance (2 already consumed out of 3):
    // 1 retryable attempt + 1 final failure = 2 calls total before failing cleanly.
    let boundedRun2Calls = 0;
    const boundedSecond = await runAudioClipRetakeJob(db, {
      onlyJobId: boundedRetake.jobId,
      backoffMs: () => 0,
      provider: async () => {
        boundedRun2Calls += 1;
        throw new AudioProviderFailure("Gemini auth still unavailable", true, { stage: "auth" }, { dispatched: false });
      },
    });
    expect(boundedSecond).toBe("processed");
    expect(boundedRun2Calls).toBe(2);

    const [exhaustedJob] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, boundedRetake.jobId));
    expect(exhaustedJob?.status).toBe("failed");
    expect(exhaustedJob?.failedCount).toBe(1);
    const exhaustedPayload = await readJson(exhaustedJob!.requestPayload!) as {
      items: Array<{ status: string; undispatchedAuthRetries?: number; attemptsConsumed?: number }>;
    };
    expect(exhaustedPayload.items[0]?.status).toBe("failed");
    expect(exhaustedPayload.items[0]?.undispatchedAuthRetries).toBe(3);
    expect(exhaustedPayload.items[0]?.attemptsConsumed ?? 0).toBe(0);

    // Part C (F-006 crash between exhausted attempt commit and job finalization):
    // Simulate a worker crash immediately after the 4th undispatched auth failure commits
    // (job still running with expired lease, terminal item failure atomically persisted in requestPayload).
    // Reclaiming the job must finalize it as failed with ZERO additional provider calls.
    await db
      .update(schema.audioClipRetakeJobs)
      .set({
        status: "running",
        leaseUntil: new Date(Date.now() - 60_000),
        failure: null,
        finishedAt: null,
      })
      .where(eq(schema.audioClipRetakeJobs.id, boundedRetake.jobId));
    let postCrashCalls = 0;
    const postCrashOutcome = await runAudioClipRetakeJob(db, {
      onlyJobId: boundedRetake.jobId,
      backoffMs: () => 0,
      provider: async () => {
        postCrashCalls += 1;
        throw new Error("Provider must not be invoked after exhausted auth item committed");
      },
    });
    expect(postCrashOutcome).toBe("processed");
    expect(postCrashCalls).toBe(0);
    const [reclaimedExhausted] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, boundedRetake.jobId));
    expect(reclaimedExhausted?.status).toBe("failed");
    expect(reclaimedExhausted?.failedCount).toBe(1);
  });
});
