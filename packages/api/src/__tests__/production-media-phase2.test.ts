import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import { GameState, Phase, type GameTurnIntentV1 } from "@influence/engine";
import { STUDIO_SESSION_ID_HEADER } from "@influence/engine/credit-metering";
import {
  decodeAudioClipActivateResponse,
  decodeAudioClipRetakeResponse,
  decodeAudioClipTakesResponse,
  decodeBatchVisualEnqueueResponse,
  decodeSparseAudioGenerateResponse,
  decodeStudioMediaEnqueueResponse,
  decodeStudioMediaPlanResponse,
  decodeStudioTaskQueueResponse,
} from "@influence/engine/production-studio-contracts";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createAudioRoutes } from "../routes/audio.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createVisualReplayProductionRoutes } from "../routes/visual-replay-production.js";
import { executeAsyncJob } from "../services/async-job-runner.js";
import { runAudioClipRetakeJob } from "../services/audio-clip-retake.js";
import { audioReadySequence, isCompletedGameAudioSettled } from "../services/audio-frontier.js";
import { type AudioProvider } from "../services/audio-provider.js";
import { readAudioPublication, readPublishedAudioBytes } from "../services/audio-publication.js";
import { previewAudioTrack, runAudioTrack } from "../services/audio-tracks.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { audioRetakeHoldKey, readStudioSessionSpend, reserveCreditHold, visualRepairHoldKey } from "../services/credit-metering.js";
import { createInitialGameExecutionStateV1 } from "../services/game-turn-commit.js";
import { readInfluenceProductionSource } from "../services/influence-production-source.js";
import { readJson, readPayload, setPayloadObjectStoreForTests, storeFields } from "../services/payload-storage.js";
import { readWerewolfProductionSource } from "../services/werewolf-production-source.js";
import { readVisualMedia } from "../services/visual-media-repair.js";
import { readViewerMedia } from "../services/visual-media-viewer.js";
import { claimVisualMediaJob, executeVisualMediaJob } from "../services/visual-media-worker.js";
import { readReplayVisualProduction } from "../services/visual-replay-production.js";
import { prepareVisualScene, storeVisualArtifact } from "../services/visual-scene-store.js";
import { insertCanonicalEventRows, insertOwner } from "./durable-run-test-utils.js";
import { testPayloadStore } from "./payload-test-store.js";
import { seedProductionStudioFixture } from "./production-studio-fixtures.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { setupTestDB } from "./test-utils.js";

const RENDER_SETTINGS = {
  width: 640,
  height: 360,
  fps: 24,
  reducedMotion: false,
  music: false,
  volume: 1,
  profile: { ending: "finish-score" as const, overrides: {} },
};

const TRACKED_ENV_KEYS = [
  "JWT_SECRET",
  "GEMINI_API_KEY",
  "XAI_API_KEY",
  "HOUSE_RUNTIME_PLATFORM",
  "HOUSE_ASYNC_JOBS_QUEUE_URL",
  "HOUSE_GAME_LAUNCH_QUEUE_URL",
] as const;

let db: DrizzleDB;
let app: Hono<AuthEnv>;
let producerToken: string;
let producerUserId: string;
let sysopToken: string;
let adminToken: string;
const originalFetch = globalThis.fetch;
const savedEnv = new Map<string, string | undefined>();

function synthWavBytes(): Uint8Array {
  const res = Bun.spawnSync(
    [
      "ffmpeg",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.25",
      "-ar",
      "24000",
      "-ac",
      "1",
      "-f",
      "wav",
      "pipe:1",
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 15_000 },
  );
  if (res.exitCode !== 0) throw new Error("ffmpeg wav fixture failed");
  return new Uint8Array(res.stdout);
}

const mockAudioProvider: AudioProvider = async recipe => ({
  bytes: new TextEncoder().encode(`mock MP3 ${recipe.momentId} ${recipe.synthesisText}`),
  durationMs: 1450,
  evidence: { status: 200, provider: recipe.voice.provider },
});

function apiRequest(
  path: string,
  options: { method?: "GET" | "POST"; body?: unknown; token?: string; sessionId?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.sessionId) headers[STUDIO_SESSION_ID_HEADER] = options.sessionId;
  return app.request(path, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function seedMultiSceneInfluenceGame(gameId = "phase2-multi-scene") {
  const slug = `${gameId}-slug`;
  await db.insert(schema.games).values({
    id: gameId,
    slug,
    gameKind: "influence",
    status: "completed",
    maxPlayers: 4,
    config: JSON.stringify({
      visibility: "public",
      visualMode: false,
      modelSelection: { catalogId: "openai:gpt-5.6-luna", reasoningPolicy: "action-policy" },
    }),
  });
  const ownerEpoch = await insertOwner(db, gameId);
  const players = [
    { id: `${gameId}-p0`, name: "Atlas" },
    { id: `${gameId}-p1`, name: "Vera" },
    { id: `${gameId}-p2`, name: "Nyx" },
    { id: `${gameId}-p3`, name: "Orion" },
  ];
  const state = new GameState(players, { gameId });
  state.startRound();
  await db.insert(schema.gamePlayers).values(
    players.map(player => ({
      id: player.id,
      gameId,
      persona: JSON.stringify({ name: player.name, personaKey: "honest" }),
      agentConfig: "{}",
    })),
  );

  let savedEvents = 0;
  let turnSequence = 0;
  let dialogueSequence = 0;

  async function addBeat(
    phase: Phase,
    text: string,
    options: {
      audience?: string[];
      roomId?: number;
      scope?: "public" | "diary";
      speaker?: string;
      thinking?: string;
    } = {},
  ) {
    const events = state.getCanonicalEvents();
    if (events.length > savedEvents) {
      await insertCanonicalEventRows(db, gameId, ownerEpoch, events.slice(savedEvents));
    }
    savedEvents = events.length;
    turnSequence += 1;
    dialogueSequence += 1;
    const scope = options.scope ?? "public";
    const speaker = options.speaker ?? players[0]!.id;
    const execution = createInitialGameExecutionStateV1({
      gameId,
      ownerEpoch,
      xstateSnapshot: { value: "lobby" },
      cursor: { version: 1, kind: "phase_enter", actor: "lobby" },
    });
    const turnId = `${gameId}-turn-${turnSequence}`;
    const hash = `sha256:${"a".repeat(64)}`;
    const now = new Date().toISOString();
    const intent: GameTurnIntentV1 = {
      version: 1,
      gameId,
      turnId,
      turnSequence,
      seed: "phase2-seed",
      baseHeads: execution.heads,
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
          gameId,
          turnSequence,
          plannedOwnerEpoch: ownerEpoch,
          committedOwnerEpoch: ownerEpoch,
          baseEventSequence: savedEvents,
          baseDialogueSequence: dialogueSequence - 1,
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
            turnSequence,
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
    const [row] = await db
      .insert(schema.transcripts)
      .values({
        gameId,
        gameTurnId: turnId,
        gameTurnTranscriptOrdinal: 1,
        entrySequence: scope === "diary" ? null : dialogueSequence,
        round: state.round,
        phase,
        scope,
        fromPlayerId: speaker,
        speakerPlayerId: speaker,
        audiencePlayerIds: scope === "diary" ? null : (options.audience ?? []),
        text,
        thinking: options.thinking ?? null,
        timestamp: turnSequence * 1000,
        safeContext: scope === "diary" ? null : { version: 1, ...(options.roomId !== undefined ? { roomId: options.roomId } : {}) },
      })
      .returning();
    return row!;
  }

  // Two moments sharing the SAME Lobby scene (tests scene deduplication)
  const lobby1 = await addBeat(Phase.LOBBY, "Welcome to the floor, everyone. Let us set the pace.", {
    speaker: players[0]!.id,
    thinking: "I want to sound steady before anyone tests my loyalty.",
  });
  const lobby2 = await addBeat(Phase.LOBBY, "Agreed, Atlas. Let us see who keeps their word.", {
    speaker: players[1]!.id,
  });
  // A separate Mingle room scene
  const mingle1 = await addBeat(Phase.FORMAT_MINGLE, "Between us two, Nyx looks nervous.", {
    audience: [players[1]!.id],
    roomId: 1,
    speaker: players[0]!.id,
  });
  // A non-scene solo introduction entry
  const intro1 = await addBeat(Phase.INTRODUCTION, "I am Atlas, and I came to win this House.", {
    speaker: players[0]!.id,
  });

  const source = await readInfluenceProductionSource(db, gameId);
  const findMomentId = (transcriptId: number, kind: "speech" | "thinking") =>
    source.catalog.moments.find(
      m =>
        m.source.kind === "influence-transcript"
        && m.source.transcriptId === String(transcriptId)
        && (kind === "thinking" ? m.kind === "thinking" : m.kind !== "thinking"),
    )!.id;

  return {
    gameId,
    slug,
    players,
    moments: {
      lobby1Speech: findMomentId(lobby1.id, "speech"),
      lobby1Thinking: findMomentId(lobby1.id, "thinking"),
      lobby2Speech: findMomentId(lobby2.id, "speech"),
      mingle1Speech: findMomentId(mingle1.id, "speech"),
      intro1Speech: findMomentId(intro1.id, "speech"),
    },
  };
}

async function completeNextVisualJob(gameId: string) {
  const job = await claimVisualMediaJob(db, "phase2-visual-worker");
  expect(job).not.toBeNull();
  const image = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#2a1e38" } }).png().toBuffer();
  const imageArtifactId = await storeVisualArtifact(db, gameId, image);
  await executeVisualMediaJob(
    db,
    job!,
    new AbortController().signal,
    async () => ({
      imageArtifactId,
      localization: {
        count: job!.plan.cast.length,
        verifiedParticipantIds: job!.plan.cast.map(member => member.id),
        anchors: job!.plan.cast.map((member, index) => ({
          playerId: member.id,
          label: index + 1,
          confidence: "clear" as const,
          head: { x: 0.2 + index * 0.15, y: 0.3, width: 0.1, height: 0.18 },
        })),
      },
    }),
    async (_db, _game, plan) => plan,
  );
  return job!;
}

beforeEach(async () => {
  db = await setupTestDB();
  for (const key of TRACKED_ENV_KEYS) savedEnv.set(key, process.env[key]);
  process.env.JWT_SECRET = "phase2-media-api-test-secret";
  process.env.GEMINI_API_KEY = "phase2-test-gemini-key";
  process.env.XAI_API_KEY = "phase2-test-xai-key";
  delete process.env.HOUSE_RUNTIME_PLATFORM;
  delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;

  producerUserId = "phase2-producer";
  await db.insert(schema.users).values([
    { id: producerUserId, displayName: "Phase 2 Producer" },
    { id: "phase2-sysop", displayName: "Phase 2 Sysop" },
    { id: "phase2-admin", displayName: "Phase 2 Admin" },
  ]);
  await grantTestAuthority(db, producerUserId, [], "producer");
  await grantTestAuthority(db, "phase2-sysop", ["view_admin", "manage_roles"], "sysop");
  await grantTestAuthority(db, "phase2-admin", ["view_admin"], "admin");

  producerToken = await createSessionToken(producerUserId, { roles: ["producer"] });
  sysopToken = await createSessionToken("phase2-sysop", { roles: ["sysop"], permissions: ["view_admin", "manage_roles"] });
  adminToken = await createSessionToken("phase2-admin", { roles: ["admin"], permissions: ["view_admin"] });

  // Mount in exact index.ts order (visual replay routes BEFORE production studio routes)
  app = new Hono<AuthEnv>();
  app.route("/", createVisualReplayProductionRoutes(db));
  app.route("/", createProductionStudioRoutes(db));
  app.route("/", createAudioRoutes(db));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setPayloadObjectStoreForTests(testPayloadStore);
  setCloudJobTransportForTests(null);
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

describe("Phase 2 RBAC boundaries", () => {
  test("every new Phase 2 Studio media and retake endpoint strictly requires producer role", async () => {
    const game = await seedMultiSceneInfluenceGame("phase2-rbac");
    const checks: Array<{ method: "GET" | "POST"; path: string; body?: unknown }> = [
      {
        method: "POST",
        path: `/api/admin/production/games/${game.gameId}/media/plan`,
        body: { momentIds: [game.moments.lobby1Speech], audience: "public", thinking: true, visuals: true, audio: true },
      },
      {
        method: "POST",
        path: `/api/admin/production/games/${game.gameId}/media/enqueue`,
        body: {
          planHash: "a".repeat(64),
          requestId: "rbac-enqueue",
          momentIds: [game.moments.lobby1Speech],
          audience: "public",
          thinking: true,
          visuals: true,
          audio: false,
        },
      },
      {
        method: "POST",
        path: `/api/admin/production/games/${game.gameId}/visual/batch`,
        body: { requestId: "rbac-batch", scenes: [{ key: "k", previewHash: "p" }] },
      },
      {
        method: "POST",
        path: `/api/admin/production/games/${game.gameId}/audio/generate`,
        body: { requestId: "rbac-audio", coverage: "partial", momentIds: [game.moments.lobby1Speech] },
      },
      {
        method: "GET",
        path: `/api/admin/production/games/${game.gameId}/audio/clips/${encodeURIComponent(game.moments.lobby1Speech)}/takes`,
      },
      {
        method: "POST",
        path: `/api/admin/production/games/${game.gameId}/audio/clips/retake`,
        body: { requestId: "rbac-retake", momentIds: [game.moments.lobby1Speech] },
      },
      {
        method: "POST",
        path: `/api/admin/production/games/${game.gameId}/audio/clips/${encodeURIComponent(game.moments.lobby1Speech)}/activate`,
        body: { versionId: randomUUID() },
      },
    ];

    for (const check of checks) {
      expect((await apiRequest(check.path, { method: check.method, body: check.body })).status).toBe(401);
      expect((await apiRequest(check.path, { method: check.method, body: check.body, token: sysopToken })).status).toBe(403);
      expect((await apiRequest(check.path, { method: check.method, body: check.body, token: adminToken })).status).toBe(403);
    }
  });
});

describe("Scene-by-scene media planner, enqueue, and batch visuals", () => {
  test("media/plan deduplicates shared scenes, classifies stale/missing/non-scene moments, and media/enqueue enforces planHash (409) before dispatching", async () => {
    const game = await seedMultiSceneInfluenceGame("phase2-planner");
    const sessionId = randomUUID();

    // Pre-create one stale (failed) scene for the Mingle room so we test both missingScenes and staleScenes
    const inventory = await readReplayVisualProduction(db, game.gameId);
    const mingleCandidate = inventory.scenes.find(s => s.roomId === "mingle-1")!;
    expect(mingleCandidate).toBeDefined();
    const bgArtifact = await storeVisualArtifact(
      db,
      game.gameId,
      await sharp({ create: { width: 320, height: 180, channels: 3, background: "#111111" } }).png().toBuffer(),
    );
    const cast = game.players.slice(0, 2).map(p => ({
      id: p.id,
      name: p.name,
      referenceArtifactId: bgArtifact,
      portraitFallback: false,
      headRectangle: { x: 0.3, y: 0.1, width: 0.3, height: 0.2 },
      performanceInstructions: "Fixture",
    }));
    await db.insert(schema.visualGameAssets).values({
      gameId: game.gameId,
      profiles: [],
      cast,
      portraits: {},
      status: "ready",
    });
    const stalePlan = planVisualScene({ roomId: "mingle-1", backgroundArtifactId: bgArtifact, cast });
    const staleScene = await prepareVisualScene(db, {
      gameId: game.gameId,
      boundarySequence: mingleCandidate.boundarySequence,
      afterDialogueSequence: mingleCandidate.afterDialogueSequence,
      plan: stalePlan,
    });
    await db
      .update(schema.visualScenes)
      .set({ status: "failed", failure: "prior render failed" })
      .where(eq(schema.visualScenes.id, staleScene.id));

    const momentIds = [
      game.moments.lobby1Speech,
      game.moments.lobby1Thinking,
      game.moments.lobby2Speech,
      game.moments.mingle1Speech,
      game.moments.intro1Speech,
    ];

    const planRes = await apiRequest(`/api/admin/production/games/${game.slug}/media/plan`, {
      token: producerToken,
      body: {
        momentIds,
        audience: "public",
        thinking: true,
        visuals: true,
        audio: true,
        imageModel: "google:gemini-nano-banana-3",
        geminiDeliveryMode: "standard",
        autoPublishVerified: true,
      },
    });
    expect(planRes.status).toBe(200);
    const plan = decodeStudioMediaPlanResponse(await planRes.json());
    expect(plan.momentCount).toBe(5);
    // lobby1Speech + lobby2Speech deduplicated into ONE missing scene
    expect(plan.visuals.missingScenes).toHaveLength(1);
    expect(plan.visuals.missingScenes[0]!.roomId).toBe("lobby");
    expect(plan.visuals.missingScenes[0]!.momentIds).toEqual([game.moments.lobby1Speech, game.moments.lobby2Speech]);
    expect(plan.visuals.missingScenes[0]!.status).toBe("missing");
    // mingle1Speech mapped to the failed stale scene
    expect(plan.visuals.staleScenes).toHaveLength(1);
    expect(plan.visuals.staleScenes[0]!.sceneId).toBe(staleScene.id);
    expect(plan.visuals.staleScenes[0]!.status).toBe("stale");
    // lobby1Thinking + diary1Speech are non-scene moments
    expect(plan.visuals.nonSceneMomentCount).toBe(2);
    expect(plan.visuals.readyScenes).toEqual([]);
    expect(plan.visuals.activeScenes).toEqual([]);
    // Audio: all 5 selected moments are speakable & currently unvoiced
    expect(plan.audio.unvoicedMomentIds.length).toBeGreaterThanOrEqual(4);
    expect(plan.audio.voicedMomentIds).toEqual([]);
    expect(plan.totalQuote.maxHoldMillicredits).toBeGreaterThan(0);

    // Stale planHash MUST reject with 409 and create zero side effects
    const staleRes = await apiRequest(`/api/admin/production/games/${game.slug}/media/enqueue`, {
      token: producerToken,
      sessionId,
      body: {
        planHash: "f".repeat(64),
        requestId: "enqueue-stale",
        momentIds,
        audience: "public",
        thinking: true,
        visuals: true,
        audio: true,
        imageModel: "google:gemini-nano-banana-3",
        autoPublishVerified: true,
      },
    });
    expect(staleRes.status).toBe(409);
    expect(await db.select().from(schema.visualRepairJobs)).toHaveLength(0);
    expect(await db.select().from(schema.gameAudioTracks)).toHaveLength(0);

    // Valid planHash dispatches missing + stale visuals AND sparse partial audio, returning fresh sessionSpend
    const enqueueRes = await apiRequest(`/api/admin/production/games/${game.slug}/media/enqueue`, {
      token: producerToken,
      sessionId,
      body: {
        planHash: plan.planHash,
        requestId: "enqueue-valid-1",
        momentIds,
        audience: "public",
        thinking: true,
        visuals: true,
        audio: true,
        imageModel: "google:gemini-nano-banana-3",
        ...(plan.audio.hasGeminiClips ? { geminiDeliveryMode: "standard" as const } : {}),
        autoPublishVerified: true,
        includeStaleVisuals: true,
      },
    });
    expect(enqueueRes.status).toBe(202);
    const enqueued = decodeStudioMediaEnqueueResponse(await enqueueRes.json());
    expect(enqueued.queuedVisualJobs).toHaveLength(2);
    expect(enqueued.skippedVisualScenes).toEqual([]);
    expect(enqueued.audioTrackId).toBeTruthy();
    expect(enqueued.audioCoverage).toBe("partial");
    expect(enqueued.audioQueuedClipCount).toBe(plan.audio.unvoicedMomentIds.length);
    expect(enqueued.sessionSpend).toBeDefined();
    expect(enqueued.sessionSpend!.heldMillicredits).toBeGreaterThan(0);

    // Verify autoPublishVerified persisted onto visual_repair_jobs
    const repairJobs = await db.select().from(schema.visualRepairJobs);
    expect(repairJobs).toHaveLength(2);
    expect(repairJobs.every(j => j.autoPublishVerified === true)).toBe(true);
  });

  test("media/plan resolves Werewolf scenes and speakable moments for both omniscient and mystery audiences", async () => {
    const fixture = await seedProductionStudioFixture(db);
    const omniscient = await readWerewolfProductionSource(db, fixture.werewolf.id, { audience: "omniscient", thinking: true });
    const momentIds = omniscient.catalog.moments.slice(0, 6).map(m => m.id);
    expect(momentIds.length).toBeGreaterThan(0);

    const planRes = await apiRequest(`/api/admin/production/games/${fixture.werewolf.id}/media/plan`, {
      token: producerToken,
      body: {
        momentIds,
        audience: "omniscient",
        thinking: true,
        visuals: true,
        audio: true,
      },
    });
    expect(planRes.status).toBe(200);
    const plan = decodeStudioMediaPlanResponse(await planRes.json());
    expect(plan.momentCount).toBe(momentIds.length);
    expect(plan.audio.unvoicedMomentIds.length + plan.audio.nonSpeakableMomentIds.length).toBe(momentIds.length);

    const mystery = await readWerewolfProductionSource(db, fixture.werewolf.id, { audience: "mystery", thinking: false });
    const mysteryMoments = mystery.catalog.moments.slice(0, 4).map(m => m.id);
    const mysteryPlanRes = await apiRequest(`/api/admin/production/games/${fixture.werewolf.id}/media/plan`, {
      token: producerToken,
      body: {
        momentIds: mysteryMoments,
        audience: "mystery",
        thinking: false,
        visuals: false,
        audio: true,
      },
    });
    expect(mysteryPlanRes.status).toBe(200);
    const mysteryPlan = decodeStudioMediaPlanResponse(await mysteryPlanRes.json());
    expect(mysteryPlan.visuals.requested).toBe(false);
    expect(mysteryPlan.audio.requested).toBe(true);
  });

  test("Werewolf pack planner/flags parity and MCP public promotion across private v1, public v1, and public v1 + private v2", async () => {
    const fixture = await seedProductionStudioFixture(db);
    const wolfId = fixture.werewolf.id;
    const visualWolfConfig = JSON.stringify({ visibility: "public", visualMode: true });
    await db.update(schema.games).set({ config: visualWolfConfig }).where(eq(schema.games.id, wolfId));

    const { renderMissingReplayScene } = await import("../services/visual-replay-production.js");
    const { planStudioMedia } = await import("../services/production-media-planner.js");
    const { readGamesMediaProductionFlags } = await import("../services/production-upgrade.js");
    const { executeProductionMedia } = await import("../game-mcp/production-media-contracts.js");
    const { readWerewolfPresentation } = await import("../services/werewolf-presentation.js");
    const { readWerewolfEvents } = await import("../services/werewolf-games.js");
    const { projectWerewolfView, replayWerewolf } = await import("@influence/engine/werewolf");

    const inventory = await readReplayVisualProduction(db, wolfId);
    const pack = inventory.scenes.find(s => "purpose" in s && s.purpose === "pack")!;
    expect(pack).toBeDefined();

    // Render and verify canonical pack scene v1 (starts unpublished)
    const renderReceipt = await renderMissingReplayScene(db, wolfId, producerUserId, {
      key: pack.key,
      previewHash: pack.previewHash,
      requestId: "wolf-pack-canonical-v1",
    });
    expect(renderReceipt.accepted).toBe(true);
    const v1Job = await completeNextVisualJob(wolfId);
    const packSceneId = v1Job.sceneId!;
    const [v1] = await db
      .select()
      .from(schema.visualMediaVersions)
      .where(and(eq(schema.visualMediaVersions.sceneId, packSceneId), eq(schema.visualMediaVersions.version, 1)));
    expect(v1).toBeDefined();

    const omniscientSource = await readWerewolfProductionSource(db, wolfId, { audience: "omniscient", thinking: true });
    const allMomentIds = omniscientSource.catalog.moments.map(m => m.id);

    // State A: historical private-only v1 DB row must remain STALE in Omniscient planner and NOT ready in game flags,
    // and MCP rejects new publicationAudience="private" writes now that private visual publication is retired.
    const privateMcpRes = await executeProductionMedia(db, producerUserId, "publish_production_image", {
      gameIdOrSlug: fixture.werewolf.slug,
      audience: "omniscient",
      sceneKey: pack.key,
      versionId: v1!.id,
      expectedVersion: 1,
      expectedPublication: 0,
      publicationAudience: "private",
      requestId: "mcp-private-retired-reject",
    });
    expect(privateMcpRes.structuredContent).toMatchObject({ status: "rejected", code: "invalid_input" });

    await db.insert(schema.visualMediaPublications).values({
      id: randomUUID(),
      gameId: wolfId,
      audience: "private",
      sceneId: packSceneId,
      versionId: v1!.id,
      revision: 1,
      operatorId: producerUserId,
      createdAt: new Date().toISOString(),
    });

    const planPrivateOnly = await planStudioMedia(db, wolfId, {
      momentIds: allMomentIds,
      audience: "omniscient",
      thinking: true,
      visuals: true,
      audio: false,
    });
    expect(planPrivateOnly.visuals.staleScenes.some(s => s.key === pack.key)).toBe(true);
    expect(planPrivateOnly.visuals.readyScenes.some(s => s.key === pack.key)).toBe(false);
    const flagsPrivateOnly = await readGamesMediaProductionFlags(db, [
      { id: wolfId, status: "completed", gameKind: "werewolf", config: visualWolfConfig },
    ]);
    expect(flagsPrivateOnly.get(wolfId)?.visualsReady).toBe(false);

    // Historical private row stays valid under read_production_scene output contract (audience="private", revision=1).
    const readWithHistoricalPrivate = await executeProductionMedia(db, producerUserId, "read_production_scene", {
      gameIdOrSlug: fixture.werewolf.slug,
      audience: "omniscient",
      sceneKey: pack.key,
    });
    expect(readWithHistoricalPrivate.structuredContent).toMatchObject({
      status: "ok",
      expectedPublication: 1,
      publications: [{ versionId: v1!.id, revision: 1, audience: "private" }],
    });

    // State B: MCP Mystery caller cannot see or publish the pack scene (spoiler safety preserved),
    // while MCP Omniscient caller CAN promote the existing verified private v1 to public
    // (omitting optional publicationAudience defaults to "public", and retrying with explicit "public"
    // and the same requestId is idempotent with a single new publication row).
    const mysteryMcpRes = await executeProductionMedia(db, producerUserId, "publish_production_image", {
      gameIdOrSlug: fixture.werewolf.slug,
      audience: "mystery",
      sceneKey: pack.key,
      versionId: v1!.id,
      expectedVersion: 1,
      expectedPublication: 1,
      publicationAudience: "public",
      requestId: "mcp-mystery-pack-reject",
    });
    expect(mysteryMcpRes.structuredContent).toMatchObject({ status: "rejected", code: "scene_missing" });

    const omniscientMcpRes = await executeProductionMedia(db, producerUserId, "publish_production_image", {
      gameIdOrSlug: fixture.werewolf.slug,
      audience: "omniscient",
      sceneKey: pack.key,
      versionId: v1!.id,
      expectedVersion: 1,
      expectedPublication: 1,
      requestId: "mcp-omniscient-pack-promote",
    });
    expect(omniscientMcpRes.structuredContent).toMatchObject({
      status: "ok",
      receipt: { accepted: true, code: "published" },
    });
    const omniscientMcpRetry = await executeProductionMedia(db, producerUserId, "publish_production_image", {
      gameIdOrSlug: fixture.werewolf.slug,
      audience: "omniscient",
      sceneKey: pack.key,
      versionId: v1!.id,
      expectedVersion: 1,
      expectedPublication: 1,
      publicationAudience: "public",
      requestId: "mcp-omniscient-pack-promote",
    });
    expect(omniscientMcpRetry.structuredContent).toEqual(omniscientMcpRes.structuredContent);
    const pubsAfterPromote = await db
      .select()
      .from(schema.visualMediaPublications)
      .where(eq(schema.visualMediaPublications.sceneId, packSceneId));
    expect(pubsAfterPromote).toHaveLength(2);
    expect(pubsAfterPromote.filter(p => p.audience === "public")).toHaveLength(1);

    const planPublic = await planStudioMedia(db, wolfId, {
      momentIds: allMomentIds,
      audience: "omniscient",
      thinking: true,
      visuals: true,
      audio: false,
    });
    expect(planPublic.visuals.readyScenes.some(s => s.key === pack.key)).toBe(true);
    expect(planPublic.visuals.staleScenes.some(s => s.key === pack.key)).toBe(false);
    const flagsPublic = await readGamesMediaProductionFlags(db, [
      { id: wolfId, status: "completed", gameKind: "werewolf", config: visualWolfConfig },
    ]);
    expect(flagsPublic.get(wolfId)?.visualsReady).toBe(true);

    // Replay binding renders the promoted pack scene in Omniscient and keeps Mystery spoiler-free
    const events = await readWerewolfEvents(db, wolfId);
    const omniView = projectWerewolfView(replayWerewolf(events), "omniscient");
    const packCursor = omniView.entries.findIndex(e => e.kind === "speech" && e.audience === "pack") + 1;
    expect(packCursor).toBeGreaterThan(0);
    expect((await readWerewolfPresentation(db, wolfId, "omniscient", packCursor)).presentation.scene?.version).toBe(1);
    expect((await readWerewolfPresentation(db, wolfId, "mystery", packCursor)).presentation.scene).toBeNull();

    // State C: public v1 + newer private-published v2 must regress to STALE in planner and visualsReady=false in flags
    const v2Id = randomUUID();
    const v2Now = new Date().toISOString();
    await db.insert(schema.visualMediaVersions).values({
      ...v1!,
      id: v2Id,
      jobId: null,
      version: 2,
      createdAt: v2Now,
    });
    await db.insert(schema.visualMediaPublications).values({
      id: randomUUID(),
      gameId: wolfId,
      audience: "private",
      sceneId: packSceneId,
      versionId: v2Id,
      revision: 3,
      operatorId: producerUserId,
      createdAt: v2Now,
    });

    const planStalePrivateV2 = await planStudioMedia(db, wolfId, {
      momentIds: allMomentIds,
      audience: "omniscient",
      thinking: true,
      visuals: true,
      audio: false,
    });
    expect(planStalePrivateV2.visuals.staleScenes.some(s => s.key === pack.key)).toBe(true);
    expect(planStalePrivateV2.visuals.readyScenes.some(s => s.key === pack.key)).toBe(false);
    const flagsStalePrivateV2 = await readGamesMediaProductionFlags(db, [
      { id: wolfId, status: "completed", gameKind: "werewolf", config: visualWolfConfig },
    ]);
    expect(flagsStalePrivateV2.get(wolfId)?.visualsReady).toBe(false);
  });

  test("visual/batch works via slug, honors opt-in autoPublishVerified (Influence & Werewolf public publication with Mystery spoiler gating), and releases credit hold 100% on pre-dispatch abort", async () => {
    const game = await seedMultiSceneInfluenceGame("phase2-batch-visual");
    const sessionId = randomUUID();
    const inventory = await readReplayVisualProduction(db, game.gameId);
    expect(inventory.scenes.length).toBeGreaterThanOrEqual(2);
    const lobbyScene = inventory.scenes.find(s => s.roomId === "lobby")!;
    const mingleScene = inventory.scenes.find(s => s.roomId === "mingle-1")!;

    // 1. Default autoPublishVerified (false) leaves verified scene UNPUBLISHED
    const defaultBatchRes = await apiRequest(`/api/admin/production/games/${game.slug}/visual/batch`, {
      token: producerToken,
      sessionId,
      body: {
        requestId: "batch-default-no-autopub",
        scenes: [{ key: mingleScene.key, previewHash: mingleScene.previewHash, sceneId: null }],
        imageModel: "google:gemini-nano-banana-3",
      },
    });
    expect(defaultBatchRes.status).toBe(202);
    const defaultBatch = decodeBatchVisualEnqueueResponse(await defaultBatchRes.json());
    expect(defaultBatch.queued).toHaveLength(1);
    const mingleJob = await completeNextVisualJob(game.gameId);
    expect(mingleJob.id).toBe(defaultBatch.queued[0]!.jobId);
    expect((await readViewerMedia(db, game.gameId)).scenes).toHaveLength(0);

    // 2. autoPublishVerified: true auto-publishes Influence verified scene as "public"
    const autoPubBatchRes = await apiRequest(`/api/admin/production/games/${game.slug}/visual/batch`, {
      token: producerToken,
      sessionId,
      body: {
        requestId: "batch-autopub-true",
        scenes: [{ key: lobbyScene.key, previewHash: lobbyScene.previewHash, sceneId: null }],
        imageModel: "google:gemini-nano-banana-3",
        autoPublishVerified: true,
      },
    });
    expect(autoPubBatchRes.status).toBe(202);
    const autoPubBatch = decodeBatchVisualEnqueueResponse(await autoPubBatchRes.json());
    expect(autoPubBatch.queued).toHaveLength(1);
    const lobbyJob = await completeNextVisualJob(game.gameId);
    expect(lobbyJob.id).toBe(autoPubBatch.queued[0]!.jobId);

    const viewerAfterAutoPub = await readViewerMedia(db, game.gameId);
    expect(viewerAfterAutoPub.scenes).toHaveLength(1);
    expect(viewerAfterAutoPub.scenes[0]!.id).toBe(lobbyJob.sceneId!);
    const mediaState = await readVisualMedia(db, game.gameId);
    expect(mediaState.publications.find(p => p.sceneId === lobbyJob.sceneId)?.audience).toBe("public");

    // 3. Werewolf autoPublishVerified publishes village AND pack/hunt scenes with audience="public"
    // so Omniscient replay & Studio render them while bindWerewolfScene keeps Mystery spoiler-free.
    const wolfId = "phase2-wolf-autopub";
    await db.insert(schema.games).values({
      id: wolfId,
      slug: wolfId,
      gameKind: "werewolf",
      status: "completed",
      config: JSON.stringify({ visibility: "public" }),
    });
    const wolfArt = await storeVisualArtifact(
      db,
      wolfId,
      await sharp({ create: { width: 320, height: 180, channels: 3, background: "#141824" } }).png().toBuffer(),
    );
    const wolfCast = [
      {
        id: "w1",
        name: "W1",
        referenceArtifactId: wolfArt,
        portraitFallback: false,
        headRectangle: { x: 0.3, y: 0.1, width: 0.3, height: 0.2 },
        performanceInstructions: "Fixture",
      },
    ];
    await db.insert(schema.visualGameAssets).values({
      gameId: wolfId,
      profiles: [],
      cast: wolfCast,
      portraits: {},
      status: "ready",
    });

    const villagePlan = {
      ...planVisualScene({ roomId: "lobby", backgroundArtifactId: wolfArt, cast: wolfCast }),
      direction: {
        purpose: "werewolf-village" as const,
        revision: "1",
        style: "Moonlit gothic village",
        roomName: "Village Square",
        roomDirection: "Daytime discussion in the village square",
      },
    };
    const packPlan = {
      ...planVisualScene({ roomId: "mingle-1", backgroundArtifactId: wolfArt, cast: wolfCast }),
      direction: {
        purpose: "werewolf-pack" as const,
        revision: "1",
        style: "Dark forest night",
        roomName: "Wolf Pack",
        roomDirection: "Secret midnight pack meeting",
      },
    };
    const huntPlan = {
      ...planVisualScene({ roomId: "lobby", backgroundArtifactId: wolfArt, cast: wolfCast }),
      direction: {
        purpose: "werewolf-hunt" as const,
        revision: "1",
        style: "Dark forest night",
        roomName: "Wolf Hunt",
        roomDirection: "Secret midnight hunt",
      },
    };
    const villageScene = await prepareVisualScene(db, { gameId: wolfId, boundarySequence: 1, afterDialogueSequence: 0, plan: villagePlan });
    const packScene = await prepareVisualScene(db, { gameId: wolfId, boundarySequence: 2, afterDialogueSequence: 0, plan: packPlan });
    const huntScene = await prepareVisualScene(db, { gameId: wolfId, boundarySequence: 3, afterDialogueSequence: 0, plan: huntPlan });

    for (const scene of [villageScene, packScene, huntScene]) {
      const jobId = randomUUID();
      await db.insert(schema.visualRepairJobs).values(
        await storeFields(
          {
            id: jobId,
            gameId: wolfId,
            sceneId: scene.id,
            version: 1,
            operatorId: producerUserId,
            mode: "regenerate" as const,
            plan: scene.plan,
            renderContext: scene.plan.direction!,
            status: "queued" as const,
            step: "queued",
            autoPublishVerified: true,
            createdAt: new Date().toISOString(),
          },
          { renderContext: "json-gzip" },
        ),
      );
      await completeNextVisualJob(wolfId);
    }

    const wolfMedia = await readVisualMedia(db, wolfId);
    expect(wolfMedia.publications.find(p => p.sceneId === villageScene.id)?.audience).toBe("public");
    // Werewolf pack & hunt scenes must also auto-publish with audience="public" so Omniscient
    // replay & Studio can render them while bindWerewolfScene keeps Mystery mode spoiler-free.
    expect(wolfMedia.publications.find(p => p.sceneId === packScene.id)?.audience).toBe("public");
    expect(wolfMedia.publications.find(p => p.sceneId === huntScene.id)?.audience).toBe("public");

    const { publishedWerewolfScenes, bindWerewolfScene } = await import("../services/werewolf-presentation.js");
    const { readGamesMediaProductionFlags } = await import("../services/production-upgrade.js");
    const cutoff = new Date(Date.now() + 60_000).toISOString();
    const publishedRows = await publishedWerewolfScenes(db, wolfId, cutoff);
    const packStaging = {
      roomId: "mingle-1" as const,
      purpose: "pack" as const,
      boundary: 2,
      participantIds: wolfCast.map(m => m.id),
    };
    const huntStaging = {
      roomId: "lobby" as const,
      purpose: "hunt" as const,
      boundary: 3,
      participantIds: wolfCast.map(m => m.id),
    };
    expect(bindWerewolfScene(publishedRows, wolfId, "omniscient", 2, cutoff, packStaging).scene?.id).toBe(packScene.id);
    expect(bindWerewolfScene(publishedRows, wolfId, "mystery", 2, cutoff, packStaging).scene).toBeNull();
    expect(bindWerewolfScene(publishedRows, wolfId, "omniscient", 3, cutoff, huntStaging).scene?.id).toBe(huntScene.id);
    expect(bindWerewolfScene(publishedRows, wolfId, "mystery", 3, cutoff, huntStaging).scene).toBeNull();

    // readGamesMediaProductionFlags marks Werewolf visuals ready when all scenes have audience="public",
    // and NOT ready when a non-village scene only has a Studio-only audience="private" draft.
    const visualWolfConfig = JSON.stringify({ visibility: "public", visualMode: true });
    const flagsPublic = await readGamesMediaProductionFlags(db, [
      { id: wolfId, status: "completed", gameKind: "werewolf", config: visualWolfConfig },
    ]);
    expect(flagsPublic.get(wolfId)?.visualsReady).toBe(true);
    const privateOnlyPackPlan = {
      ...planVisualScene({ roomId: "mingle-1", backgroundArtifactId: wolfArt, cast: wolfCast }),
      direction: {
        purpose: "werewolf-pack" as const,
        revision: "1",
        style: "Dark forest night",
        roomName: "Wolf Pack",
        roomDirection: "Private studio draft pack scene",
      },
    };
    const privatePackScene = await prepareVisualScene(db, {
      gameId: wolfId,
      boundarySequence: 4,
      afterDialogueSequence: 0,
      plan: privateOnlyPackPlan,
    });
    const privatePackVersionId = randomUUID();
    const privateNow = new Date().toISOString();
    await db.insert(schema.visualMediaVersions).values({
      id: privatePackVersionId,
      jobId: null,
      gameId: wolfId,
      sceneId: privatePackScene.id,
      version: 1,
      plan: privateOnlyPackPlan,
      imageArtifactId: wolfArt,
      annotatedArtifactId: wolfArt,
      localization: {
        count: 1,
        verifiedParticipantIds: ["w1"],
        anchors: [{ playerId: "w1", label: 1, head: { x: 0.3, y: 0.1, width: 0.3, height: 0.2 }, confidence: "clear" }],
      },
      shots: null,
      verificationVersion: "1",
      createdAt: privateNow,
    });
    await db.insert(schema.visualMediaPublications).values({
      id: randomUUID(),
      gameId: wolfId,
      audience: "private",
      sceneId: privatePackScene.id,
      versionId: privatePackVersionId,
      revision: 1,
      operatorId: producerUserId,
      createdAt: privateNow,
    });
    const flagsWithPrivateDraft = await readGamesMediaProductionFlags(db, [
      { id: wolfId, status: "completed", gameKind: "werewolf", config: visualWolfConfig },
    ]);
    expect(flagsWithPrivateDraft.get(wolfId)?.visualsReady).toBe(false);

    // 4. Pre-dispatch abort releases credit hold 100% with zero debit ledger entry
    const abortSessionId = randomUUID();
    const abortJobId = randomUUID();
    await db.insert(schema.visualRepairJobs).values(
      await storeFields(
        {
          id: abortJobId,
          gameId: wolfId,
          sceneId: villageScene.id,
          version: 2,
          operatorId: producerUserId,
          mode: "regenerate" as const,
          plan: villageScene.plan,
          renderContext: villageScene.plan.direction!,
          status: "queued" as const,
          step: "queued",
          autoPublishVerified: false,
          createdAt: new Date().toISOString(),
        },
        { renderContext: "json-gzip" },
      ),
    );
    const abortHold = await reserveCreditHold(db, {
      idempotencyKey: visualRepairHoldKey(abortJobId),
      userId: producerUserId,
      studioSessionId: abortSessionId,
      gameId: wolfId,
      operationKind: "visual_scene",
      targetId: abortJobId,
      holdMillicredits: 20_000,
      isProducer: true,
    });

    const claimedAbort = await claimVisualMediaJob(db, "abort-worker");
    expect(claimedAbort?.id).toBe(abortJobId);

    const controller = new AbortController();
    controller.abort(new Error("SIGTERM before provider dispatch"));
    let providerCalls = 0;
    await executeVisualMediaJob(db, claimedAbort!, controller.signal, async () => {
      providerCalls += 1;
      throw new Error("Provider must not be invoked after pre-dispatch abort");
    });
    expect(providerCalls).toBe(0);

    const [holdAfterAbort] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, abortHold.hold.id));
    expect(holdAfterAbort?.state).toBe("released");
    const ledgerForAbort = await db
      .select()
      .from(schema.creditLedgerEntries)
      .where(eq(schema.creditLedgerEntries.holdId, abortHold.hold.id));
    expect(ledgerForAbort).toHaveLength(0);
    const spendAfterAbort = await readStudioSessionSpend(db, producerUserId, abortSessionId);
    expect(spendAfterAbort.heldMillicredits).toBe(0);
    expect(spendAfterAbort.settledMillicredits).toBe(0);
  });
});

describe("Sparse audio generation, partial-coverage guards, and Fargate continuity", () => {
  test("POST /audio/generate voices sparse clips, reuses ready takes, keeps isCompletedGameAudioSettled false until full coverage, records SQL costs, and offloads to Fargate", async () => {
    const game = await seedMultiSceneInfluenceGame("phase2-sparse-audio");
    const sessionId = randomUUID();

    // 1. Generate sparse partial audio for 2 moments
    const firstGenRes = await apiRequest(`/api/admin/production/games/${game.gameId}/audio/generate`, {
      token: producerToken,
      sessionId,
      body: {
        requestId: "sparse-round-1",
        coverage: "partial",
        momentIds: [game.moments.lobby1Speech, game.moments.lobby2Speech],
      },
    });
    expect(firstGenRes.status).toBe(202);
    const firstGen = decodeSparseAudioGenerateResponse(await firstGenRes.json());
    expect(firstGen.coverage).toBe("partial");
    expect(firstGen.queuedClipCount).toBe(2);
    expect(firstGen.reusedClipCount).toBe(0);
    expect(firstGen.sessionSpend).toBeDefined();
    expect(firstGen.sessionSpend!.heldMillicredits).toBeGreaterThan(0);

    // Verify Fargate offload continuity on coverage === "partial" track
    process.env.HOUSE_RUNTIME_PLATFORM = "aws";
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/async-jobs";
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/game-launch";
    const sqsSent: Array<{ queueUrl: string; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sqsSent.push({ queueUrl: input.queueUrl, body: JSON.parse(input.body) as Record<string, unknown> });
        return { messageId: `msg-${sqsSent.length}` };
      },
    });
    const fargateDispatch = await executeAsyncJob(
      db,
      { schema: "house.async-job.v1", kind: "audio_track", targetId: firstGen.trackId },
      { runtime: "lambda" },
    );
    expect(fargateDispatch).toEqual({
      kind: "audio_track",
      targetId: firstGen.trackId,
      status: "dispatched_to_fargate",
    });
    expect(sqsSent).toHaveLength(1);
    expect(sqsSent[0]!.body).toMatchObject({
      schema: "house.fargate-job.v1",
      jobKind: "audio_track",
      targetId: firstGen.trackId,
    });
    delete process.env.HOUSE_RUNTIME_PLATFORM;
    delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
    setCloudJobTransportForTests(null);

    // 2. Run audio worker -> partial clips publish immediately
    let providerCalls = 0;
    const processed = await runAudioTrack(db, async recipe => {
      providerCalls += 1;
      return mockAudioProvider(recipe);
    });
    expect(processed).toBe(true);
    expect(providerCalls).toBe(2);

    const partialPub = await readAudioPublication(db, game.gameId, "public", true, true);
    expect(partialPub).not.toBeNull();
    expect(partialPub!.clips.map(c => c.momentId).sort()).toEqual(
      [game.moments.lobby1Speech, game.moments.lobby2Speech].sort(),
    );

    // CRITICAL INVARIANT: partial track MUST NEVER mark full-game audio settled or gate audioReadySequence!
    expect(await isCompletedGameAudioSettled(db, { id: game.gameId, gameKind: "influence", config: "{}" })).toBe(false);
    expect(await audioReadySequence(db, game.gameId, "{}")).toBeNull();
    const previewAfterPartial = await previewAudioTrack(db, game.gameId);
    expect(previewAfterPartial.existingBackfillId).toBeNull();

    // Verify SQL cost columns & S3 recipe_object persisted on attempts + versions
    const attempts = await db.select().from(schema.gameAudioAttempts);
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) {
      expect(attempt.costMicrousd).toBeGreaterThan(0);
      expect(attempt.provider).toBeTruthy();
    }
    const versions = await db.select().from(schema.gameAudioVersions);
    expect(versions).toHaveLength(2);
    for (const version of versions) {
      expect(version.costMicrousd).toBeGreaterThan(0);
      expect(version.unpriced).toBe(false);
      expect(version.recipe?.storage).toBe("private-payload-v1");
    }

    const spendAfterRound1 = await readStudioSessionSpend(db, producerUserId, sessionId);
    expect(spendAfterRound1.heldMillicredits).toBe(0);
    expect(spendAfterRound1.settledMillicredits).toBeGreaterThan(0);
    const round1Spent = spendAfterRound1.settledMillicredits;

    // 3. Second sparse call overlapping lobby1Speech + adding mingle1Speech reuses lobby1Speech without re-billing
    const secondGenRes = await apiRequest(`/api/admin/production/games/${game.gameId}/audio/generate`, {
      token: producerToken,
      sessionId,
      body: {
        requestId: "sparse-round-2",
        coverage: "partial",
        momentIds: [game.moments.lobby1Speech, game.moments.mingle1Speech],
      },
    });
    expect(secondGenRes.status).toBe(202);
    const secondGen = decodeSparseAudioGenerateResponse(await secondGenRes.json());
    expect(secondGen.trackId).toBe(firstGen.trackId);
    expect(secondGen.reusedClipCount).toBe(1);
    expect(secondGen.queuedClipCount).toBe(1);

    await runAudioTrack(db, async recipe => {
      providerCalls += 1;
      return mockAudioProvider(recipe);
    });
    expect(providerCalls).toBe(3); // ONLY mingle1Speech synthesized!

    const spendAfterRound2 = await readStudioSessionSpend(db, producerUserId, sessionId);
    expect(spendAfterRound2.heldMillicredits).toBe(0);
    expect(spendAfterRound2.settledMillicredits).toBeGreaterThan(round1Spent);
    // Still partial -> still NOT settled for full-game completion!
    expect(await isCompletedGameAudioSettled(db, { id: game.gameId, gameKind: "influence", config: "{}" })).toBe(false);

    // 4. Upgrade to coverage: "full" -> reuses the 3 ready clips, synthesizes only remaining clips, then settles full game!
    const fullGenRes = await apiRequest(`/api/admin/production/games/${game.gameId}/audio/generate`, {
      token: producerToken,
      sessionId,
      body: {
        requestId: "upgrade-to-full",
        coverage: "full",
      },
    });
    expect(fullGenRes.status).toBe(202);
    const fullGen = decodeSparseAudioGenerateResponse(await fullGenRes.json());
    expect(fullGen.coverage).toBe("full");
    expect(fullGen.reusedClipCount).toBe(3);
    expect(fullGen.queuedClipCount).toBe(fullGen.totalClipCount - 3);

    await runAudioTrack(db, async recipe => {
      providerCalls += 1;
      return mockAudioProvider(recipe);
    });
    expect(providerCalls).toBe(fullGen.totalClipCount);
    expect(await isCompletedGameAudioSettled(db, { id: game.gameId, gameKind: "influence", config: "{}" })).toBe(true);
  });
});

describe("Directed audio clip retakes, canonical text lock, pin-safety, A/B auditioning, and SQL tasks", () => {
  test("proves canonical text lock (400), Gemini speech_metadata.style compilation, zero-S3 SQL task queue, A/B candidate auditioning, hot-swap activation, and pin-safe frozen selections", async () => {
    const game = await seedMultiSceneInfluenceGame("phase2-retake-pinsafe");
    const sessionId = randomUUID();
    const targetMomentId = game.moments.lobby1Speech;

    // 1. Generate original v1 take via sparse audio
    const genRes = await apiRequest(`/api/admin/production/games/${game.gameId}/audio/generate`, {
      token: producerToken,
      sessionId,
      body: {
        requestId: "orig-v1",
        coverage: "partial",
        momentIds: [targetMomentId],
      },
    });
    expect(genRes.status).toBe(202);
    await runAudioTrack(db, mockAudioProvider);

    const v1Pub = (await readAudioPublication(db, game.gameId, "public", true, true))!;
    expect(v1Pub.clips).toHaveLength(1);
    const v1Clip = v1Pub.clips[0]!;
    const v1Bytes = (await readPublishedAudioBytes(db, game.gameId, v1Clip.versionId, "public", true, true))!;
    expect(new TextDecoder().decode(v1Bytes)).toContain("Welcome to the floor");

    // 2. Freeze a Studio selection pinning v1Clip.versionId
    const source = await readInfluenceProductionSource(db, game.gameId);
    const freezeRes = await apiRequest(`/api/admin/production/games/${game.gameId}/selection`, {
      token: producerToken,
      body: {
        snapshot: source.snapshot,
        audience: "public",
        thinking: true,
        selection: { mode: "ids", thinking: true, ids: [targetMomentId] },
        expectedMomentIds: [targetMomentId],
        settings: RENDER_SETTINGS,
        copy: {},
        recordings: [
          {
            momentId: v1Clip.momentId,
            messageId: v1Clip.momentId,
            speakerId: v1Clip.speakerId,
            textHash: v1Clip.textHash,
            versionId: v1Clip.versionId,
            sha256: v1Clip.sha256,
            durationMs: v1Clip.durationMs,
          },
        ],
      },
    });
    expect(freezeRes.status).toBe(200);
    const frozenDescriptor = (await freezeRes.json()) as Record<string, unknown>;

    // 3. Canonical spoken text lock: altering even one word MUST reject with HTTP 400
    const badTextRes = await apiRequest(`/api/admin/production/games/${game.gameId}/audio/clips/retake`, {
      token: producerToken,
      sessionId,
      body: {
        requestId: "retake-altered-words",
        momentIds: [targetMomentId],
        provider: "gemini",
        serviceTier: "standard",
        direction: {
          style: "Dramatic whisper",
          vocalCuesText: "<sigh> Welcome to the arena, everyone. Let us set the pace.",
        },
      },
    });
    expect(badTextRes.status).toBe(400);
    expect(await db.select().from(schema.audioClipRetakeJobs)).toHaveLength(0);

    // 4. Valid Gemini directed retake (canonical words intact + <sigh> + <short pause> + style)
    const retakeRes = await apiRequest(`/api/admin/production/games/${game.gameId}/audio/clips/retake`, {
      token: producerToken,
      sessionId,
      body: {
        requestId: "retake-gemini-v2",
        momentIds: [targetMomentId],
        provider: "gemini",
        serviceTier: "standard",
        direction: {
          style: "Whispered with quiet menace",
          vocalCuesText: "<sigh> Welcome to the floor, everyone. <short pause> Let us set the pace.",
        },
        autoActivate: false,
      },
    });
    expect(retakeRes.status).toBe(202);
    const retakeReceipt = decodeAudioClipRetakeResponse(await retakeRes.json());
    expect(retakeReceipt.status).toBe("queued");
    expect(retakeReceipt.momentIds).toEqual([targetMomentId]);
    expect(retakeReceipt.sessionSpend?.heldMillicredits).toBeGreaterThan(0);

    // 5. ZERO-S3 SQL task queue proof: trap payload store .get() while calling GET /api/admin/production/tasks!
    setPayloadObjectStoreForTests({
      async putIfAbsent(key, bytes) {
        return testPayloadStore.putIfAbsent(key, bytes);
      },
      async get(key) {
        throw new Error(`GET /api/admin/production/tasks must NEVER read payloadColumn from S3 (attempted ${key})`);
      },
    });
    const tasksRes = await apiRequest(`/api/admin/production/tasks?gameId=${encodeURIComponent(game.gameId)}`, {
      token: producerToken,
      sessionId,
    });
    expect(tasksRes.status).toBe(200);
    const tasksBody = decodeStudioTaskQueueResponse(await tasksRes.json());
    const retakeTask = tasksBody.tasks.find(
      t => t.kind === "audio_clip_retake" && t.id === `audio_retake:${retakeReceipt.jobId}`,
    );
    expect(retakeTask).toBeDefined();
    expect(retakeTask!.status).toBe("queued");
    expect(retakeTask!.target.jobId).toBe(retakeReceipt.jobId);
    expect(retakeTask!.target.momentId).toBe(targetMomentId);
    expect(retakeTask!.progress).toEqual({ completed: 0, total: 1, pct: 0, step: "0/1 clip" });
    setPayloadObjectStoreForTests(testPayloadStore);

    // 6. Execute durable audio_clip_retake worker via executeAsyncJob with Gemini HTTP fetch double
    //    to prove speech_metadata.style + vocal cues reach the Gemini Interactions API payload!
    const wavBase64 = Buffer.from(synthWavBytes()).toString("base64");
    const geminiCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        geminiCalls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
        return new Response(
          JSON.stringify({
            id: "retake-gemini-interaction-1",
            service_tier: "standard",
            output_audio: { mime_type: "audio/wav", data: wavBase64 },
            usage: { input_tokens: 24, output_tokens: 12 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      { preconnect: originalFetch.preconnect },
    );

    const execResult = await executeAsyncJob(db, {
      schema: "house.async-job.v1",
      kind: "audio_clip_retake",
      targetId: retakeReceipt.jobId,
    });
    expect(execResult.status).toBe("processed");
    expect(geminiCalls).toHaveLength(1);
    expect(geminiCalls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    // Standard tier intentionally omits `service_tier` (only Flex sets `service_tier: "flex"`)
    expect(geminiCalls[0]!.body.service_tier).toBeUndefined();
    const speechPart = (geminiCalls[0]!.body.input as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content[0]!;
    expect(speechPart.text).toBe("<sigh> Welcome to the floor, everyone. <short pause> Let us set the pace.");
    expect(speechPart.annotations).toEqual([{ type: "speech_metadata", style: "Whispered with quiet menace" }]);

    // Verify completed retake task appears in /tasks with SQL cost & billed millicredits and ZERO S3 reads
    setPayloadObjectStoreForTests({
      async putIfAbsent(key, bytes) {
        return testPayloadStore.putIfAbsent(key, bytes);
      },
      async get(key) {
        throw new Error(`Completed GET /tasks must NEVER read S3 payloadColumn (${key})`);
      },
    });
    const doneTasksRes = await apiRequest(`/api/admin/production/tasks?gameId=${encodeURIComponent(game.gameId)}`, {
      token: producerToken,
      sessionId,
    });
    expect(doneTasksRes.status).toBe(200);
    const doneTasksBody = decodeStudioTaskQueueResponse(await doneTasksRes.json());
    const doneRetakeTask = doneTasksBody.tasks.find(
      t => t.kind === "audio_clip_retake" && t.id === `audio_retake:${retakeReceipt.jobId}`,
    );
    expect(doneRetakeTask).toBeDefined();
    expect(doneRetakeTask!.status).toBe("succeeded");
    expect(doneRetakeTask!.costMicrousd).toBeGreaterThan(0);
    expect(doneRetakeTask!.billedMillicredits).toBeGreaterThan(0);
    expect(doneRetakeTask!.progress).toEqual({ completed: 1, total: 1, pct: 100, step: "1/1 clip" });
    setPayloadObjectStoreForTests(testPayloadStore);

    // 7. Verify takes endpoint + persisted recipe_object & direction_meta + A/B candidate auditioning RBAC
    const takesRes = await apiRequest(
      `/api/admin/production/games/${game.gameId}/audio/clips/${encodeURIComponent(targetMomentId)}/takes`,
      { token: producerToken },
    );
    expect(takesRes.status).toBe(200);
    const takesBody = decodeAudioClipTakesResponse(await takesRes.json());
    expect(takesBody.momentId).toBe(targetMomentId);
    expect(takesBody.acceptedText).toBe("Welcome to the floor, everyone. Let us set the pace.");
    expect(takesBody.activeVersionId).toBe(v1Clip.versionId); // autoActivate was false
    expect(takesBody.activeRetakeJob).toBeNull();
    expect(takesBody.takes).toHaveLength(2);

    const v1Take = takesBody.takes.find(t => t.versionId === v1Clip.versionId)!;
    const v2Take = takesBody.takes.find(t => t.versionId !== v1Clip.versionId)!;
    expect(v1Take.active).toBe(true);
    expect(v1Take.isOriginal).toBe(true);
    expect(v2Take.active).toBe(false);
    expect(v2Take.isOriginal).toBe(false);
    expect(v2Take.direction).toMatchObject({
      style: "Whispered with quiet menace",
      vocalCuesApplied: true,
      vocalCuesText: "<sigh> Welcome to the floor, everyone. <short pause> Let us set the pace.",
      provider: "gemini",
      serviceTier: "standard",
    });
    expect(v2Take.costMicrousd).toBeGreaterThan(0);
    expect(v2Take.billedMillicredits).toBeGreaterThan(0);

    // Check S3 recipe_object persisted on v2 DB row and SQL direction_meta contains ZERO dialogue body
    const [v2Row] = await db
      .select()
      .from(schema.gameAudioVersions)
      .where(eq(schema.gameAudioVersions.id, v2Take.versionId));
    expect(v2Row!.recipe?.storage).toBe("private-payload-v1");
    expect(v2Row!.directionMeta).toEqual({
      style: "Whispered with quiet menace",
      vocalCuesApplied: true,
      voiceId: v2Take.direction!.voiceId,
      provider: "gemini",
      serviceTier: "standard",
    });
    expect(v2Row!.directionMeta?.vocalCuesText).toBeUndefined();
    expect(JSON.stringify(v2Row!.directionMeta)).not.toContain("Welcome to the floor");
    const v2StoredRecipe = await readJson(v2Row!.recipe!);
    expect(v2StoredRecipe.direction).toEqual({
      style: "Whispered with quiet menace",
      vocalCuesText: "<sigh> Welcome to the floor, everyone. <short pause> Let us set the pace.",
    });

    // Producer CAN audition non-active candidate v2 via Studio audioUrl
    const producerAuditionRes = await apiRequest(v2Take.audioUrl, { token: producerToken });
    expect(producerAuditionRes.status).toBe(200);
    const v2AuditionBytes = new Uint8Array(await producerAuditionRes.arrayBuffer());
    expect(v2AuditionBytes.byteLength).toBeGreaterThan(100);
    expect(v2AuditionBytes).toEqual(new Uint8Array(await readPayload(v2Row!.audio)));

    // Public viewer CANNOT fetch non-active candidate v2 (returns 404)
    const publicCandidateRes = await app.request(
      `/api/games/${game.gameId}/audio/${v2Take.versionId}?audience=public&thinking=off`,
    );
    expect(publicCandidateRes.status).toBe(404);

    // Verify credit hold settled into sessionSpend
    const spendAfterRetake = await readStudioSessionSpend(db, producerUserId, sessionId);
    expect(spendAfterRetake.heldMillicredits).toBe(0);
    expect(spendAfterRetake.byKind.audio_clip_retake).toBeDefined();
    expect(spendAfterRetake.byKind.audio_clip_retake!.settledMillicredits).toBeGreaterThan(0);

    // 8. Hot-swap active version to v2 via POST .../activate
    const activateRes = await apiRequest(
      `/api/admin/production/games/${game.gameId}/audio/clips/${encodeURIComponent(targetMomentId)}/activate`,
      {
        token: producerToken,
        sessionId,
        body: { versionId: v2Take.versionId },
      },
    );
    expect(activateRes.status).toBe(200);
    const activated = decodeAudioClipActivateResponse(await activateRes.json());
    expect(activated.activeVersionId).toBe(v2Take.versionId);
    expect(activated.momentId).toBe(targetMomentId);
    expect(activated.sessionSpend).toBeDefined();

    // Live publication now serves v2, and public audio route serves v2
    const livePubAfterActivate = (await readAudioPublication(db, game.gameId, "public", true, true))!;
    expect(livePubAfterActivate.clips).toHaveLength(1);
    expect(livePubAfterActivate.clips[0]!.versionId).toBe(v2Take.versionId);
    const publicV2AfterActivate = await app.request(
      `/api/games/${game.gameId}/audio/${v2Take.versionId}?audience=public&thinking=off`,
    );
    expect(publicV2AfterActivate.status).toBe(200);

    // 9. PIN-SAFETY REGRESSION PROOF:
    //    Even after v2 (with a completely different recipeHash!) is activated,
    //    the historical frozen selection pinning [v1Clip.versionId] STILL validates
    //    and resolves v1's exact manifest entry and exact bytes identically!
    const validateFrozenRes = await apiRequest(`/api/admin/production/games/${game.gameId}/selection/validate`, {
      token: producerToken,
      body: frozenDescriptor,
    });
    expect(validateFrozenRes.status).toBe(200);

    const pinnedManifestRes = await apiRequest(`/api/admin/production/games/${game.gameId}/audio/versions`, {
      token: producerToken,
      body: { audience: "public", thinking: true, versionIds: [v1Clip.versionId] },
    });
    expect(pinnedManifestRes.status).toBe(200);
    const pinnedManifest = (await pinnedManifestRes.json()) as {
      clips: Array<{ momentId: string; versionId: string; sha256: string }>;
    };
    expect(pinnedManifest.clips).toHaveLength(1);
    expect(pinnedManifest.clips[0]!.versionId).toBe(v1Clip.versionId);
    expect(pinnedManifest.clips[0]!.sha256).toBe(v1Clip.sha256);

    const pinnedBytesAfterActivate = await readPublishedAudioBytes(
      db,
      game.gameId,
      v1Clip.versionId,
      "public",
      true,
      true,
    );
    expect(pinnedBytesAfterActivate).toEqual(v1Bytes);
  });

  test("retake worker checkpoints per clip on wall-time handoff (delaySeconds: 1) and releases credit hold 100% on pre-dispatch abort", async () => {
    const game = await seedMultiSceneInfluenceGame("phase2-retake-checkpoint");
    const sessionId = randomUUID();

    // 1. Multi-clip retake job with maxWallMs: 0 -> completes clip 1, checkpoints, and enqueues delayed handoff
    const batchRetakeRes = await apiRequest(`/api/admin/production/games/${game.gameId}/audio/clips/retake`, {
      token: producerToken,
      sessionId,
      body: {
        requestId: "retake-wall-handoff",
        momentIds: [game.moments.lobby1Speech, game.moments.lobby2Speech],
        provider: "xai",
        autoActivate: true,
      },
    });
    expect(batchRetakeRes.status).toBe(202);
    const batchReceipt = decodeAudioClipRetakeResponse(await batchRetakeRes.json());

    process.env.HOUSE_RUNTIME_PLATFORM = "aws";
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/async-jobs";
    const enqueuedHandoffs: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        enqueuedHandoffs.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `handoff-${enqueuedHandoffs.length}` };
      },
    });

    let synthesisCalls = 0;
    const providerDouble: AudioProvider = async recipe => {
      synthesisCalls += 1;
      return mockAudioProvider(recipe);
    };

    const firstPass = await runAudioClipRetakeJob(db, {
      onlyJobId: batchReceipt.jobId,
      provider: providerDouble,
      maxWallMs: 0,
    });
    expect(firstPass).toBe("requeued");
    expect(synthesisCalls).toBe(1);
    expect(enqueuedHandoffs).toHaveLength(1);
    expect(enqueuedHandoffs[0]!.delaySeconds).toBe(1);
    expect(enqueuedHandoffs[0]!.body).toMatchObject({
      kind: "audio_clip_retake",
      targetId: batchReceipt.jobId,
    });

    const [midJob] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, batchReceipt.jobId));
    expect(midJob!.status).toBe("queued");
    expect(midJob!.completedCount).toBe(1);

    // Second pass finishes ONLY clip 2 without re-synthesizing clip 1
    const secondPass = await runAudioClipRetakeJob(db, {
      onlyJobId: batchReceipt.jobId,
      provider: providerDouble,
      maxWallMs: 60_000,
    });
    expect(secondPass).toBe("processed");
    expect(synthesisCalls).toBe(2);

    const [doneJob] = await db
      .select()
      .from(schema.audioClipRetakeJobs)
      .where(eq(schema.audioClipRetakeJobs.id, batchReceipt.jobId));
    expect(doneJob!.status).toBe("ready");
    expect(doneJob!.completedCount).toBe(2);
    expect(doneJob!.costMicrousd).toBeGreaterThan(0);

    // autoActivate: true created a partial track and activated both clips!
    const pub = (await readAudioPublication(db, game.gameId, "public", true, true))!;
    expect(pub.clips).toHaveLength(2);
    expect(await isCompletedGameAudioSettled(db, { id: game.gameId, gameKind: "influence", config: "{}" })).toBe(false);

    // 2. SIGTERM pre-dispatch abort re-queues cleanly without billing, and terminal pre-dispatch failure releases hold 100%
    delete process.env.HOUSE_RUNTIME_PLATFORM;
    delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
    setCloudJobTransportForTests(null);
    const abortSession = randomUUID();
    const abortRes = await apiRequest(`/api/admin/production/games/${game.gameId}/audio/clips/retake`, {
      token: producerToken,
      sessionId: abortSession,
      body: {
        requestId: "retake-pre-dispatch-abort",
        momentIds: [game.moments.mingle1Speech],
        provider: "xai",
      },
    });
    expect(abortRes.status).toBe(202);
    const abortReceipt = decodeAudioClipRetakeResponse(await abortRes.json());

    const controller = new AbortController();
    controller.abort(new Error("SIGTERM before retake synthesis"));
    let abortedProviderCalls = 0;
    const interruptedResult = await runAudioClipRetakeJob(db, {
      onlyJobId: abortReceipt.jobId,
      signal: controller.signal,
      provider: async recipe => {
        abortedProviderCalls += 1;
        return mockAudioProvider(recipe);
      },
    });
    expect(interruptedResult).toBe("interrupted");
    expect(abortedProviderCalls).toBe(0);

    // Job stays queued with hold preserved for retry; if game is cancelled before any dispatch, hold releases 100%
    await db
      .update(schema.games)
      .set({ status: "cancelled" })
      .where(eq(schema.games.id, game.gameId));
    const cancelledResult = await runAudioClipRetakeJob(db, {
      onlyJobId: abortReceipt.jobId,
      provider: async recipe => {
        abortedProviderCalls += 1;
        return mockAudioProvider(recipe);
      },
    });
    expect(cancelledResult).toBe("processed");
    expect(abortedProviderCalls).toBe(0);

    const [releasedHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(and(eq(schema.creditHolds.idempotencyKey, audioRetakeHoldKey(abortReceipt.jobId))));
    expect(releasedHold?.state).toBe("released");
    const abortSpend = await readStudioSessionSpend(db, producerUserId, abortSession);
    expect(abortSpend.heldMillicredits).toBe(0);
    expect(abortSpend.settledMillicredits).toBe(0);
  });
});
