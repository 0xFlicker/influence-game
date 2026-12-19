import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { GameState, Phase, type GameTurnIntentV1 } from "@influence/engine";
import type { RenderExecution } from "@influence/engine/render-execution-config";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { executeProductionMedia } from "../game-mcp/production-media-contracts.js";
import {
  AudioTrackConflict,
  previewAudioTrack,
  queueAudioBackfill,
  queueSparseAudioGenerate,
  retryAudioTrack,
  runAudioTrack,
} from "../services/audio-tracks.js";
import { AudioProviderFailure } from "../services/audio-provider.js";
import { readAudioSource } from "../services/audio-source.js";
import { freezeLiveVoices } from "../services/audio-voices.js";
import { storeBinary, storeJson } from "../services/payload-storage.js";
import {
  enqueueAudioClipRetake,
  readAudioClipTakes,
  runAudioClipRetakeJob,
} from "../services/audio-clip-retake.js";
import {
  CreditAccountPausedError,
  InsufficientCreditsError,
  ensureCreditAccount,
  recordDirectLedgerEntry,
  renderJobHoldKey,
  reserveCreditHold,
  STUDIO_SESSION_ID_HEADER,
} from "../services/credit-metering.js";
import {
  createPreparingRenderJob,
  createRenderJob,
  finalizeRenderJobHold,
  retryRenderJob,
} from "../services/render-jobs.js";
import { dispatchRenderJobs } from "../services/render-job-dispatch.js";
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
};

async function seedCompletedInfluenceGame(
  dbConn: DrizzleDB,
  slugPrefix: string,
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
  process.env.JWT_SECRET = "studio-metering-hardening-test-secret-0123456789";
  process.env.RENDER_JOB_WORKER_DIGEST = WORKER_DIGEST;
  delete process.env.AWS_ASYNC_JOBS_QUEUE_URL;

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
});
