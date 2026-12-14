import { afterEach, beforeEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { decodeStudioTaskQueueResponse, type StudioTaskQueueResponse } from "@influence/engine/production-studio-contracts";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createVisualReplayProductionRoutes } from "../routes/visual-replay-production.js";
import { parseProductionLibraryQuery, readProductionLibrary } from "../services/production-library.js";
import { setPayloadObjectStoreForTests, storeBinary, storeJson } from "../services/payload-storage.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { testPayloadStore } from "./payload-test-store.js";
import { setupTestDB } from "./test-utils.js";

let db: DrizzleDB;
let app: Hono<AuthEnv>;
let producerToken: string;
let sysopToken: string;
let adminToken: string;
const prevSecret = process.env.JWT_SECRET;

beforeEach(async () => {
  db = await setupTestDB();
  process.env.JWT_SECRET = "production-tasks-test-secret";
  await db.insert(schema.users).values([
    { id: "tasks-producer", displayName: "Producer" },
    { id: "tasks-sysop", displayName: "Sysop" },
    { id: "tasks-admin", displayName: "Admin" },
  ]);
  await grantTestAuthority(db, "tasks-producer", [], "producer");
  await grantTestAuthority(db, "tasks-sysop", ["view_admin", "manage_roles"], "sysop");
  await grantTestAuthority(db, "tasks-admin", ["view_admin"], "admin");
  producerToken = await createSessionToken("tasks-producer", { roles: ["producer"] });
  sysopToken = await createSessionToken("tasks-sysop", { roles: ["sysop"], permissions: ["view_admin", "manage_roles"] });
  adminToken = await createSessionToken("tasks-admin", { roles: ["admin"], permissions: ["view_admin"] });
  app = new Hono<AuthEnv>();
  app.route("/", createVisualReplayProductionRoutes(db));
  app.route("/", createProductionStudioRoutes(db));
});

afterEach(() => {
  setPayloadObjectStoreForTests(testPayloadStore);
  if (prevSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = prevSecret;
});

function getTasks(query = "", bearer = producerToken) {
  return app.request(`/api/admin/production/tasks${query ? `?${query}` : ""}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
}

test("GET /api/admin/production/tasks strictly requires producer role (rejecting sysop and admin)", async () => {
  expect((await app.request("/api/admin/production/tasks")).status).toBe(401);
  expect((await getTasks("", sysopToken)).status).toBe(403);
  expect((await getTasks("", adminToken)).status).toBe(403);
  const ok = await getTasks("", producerToken);
  expect(ok.status).toBe(200);
  expect(ok.headers.get("cache-control")).toBe("private, no-store");
  const body = decodeStudioTaskQueueResponse(await ok.json());
  expect(body.tasks).toEqual([]);
  expect(body.summary).toEqual({ active: 0, failed: 0, needsReconciliation: 0, succeeded: 0 });
  expect(body.stalePins).toEqual({ visualsBehind: false, audioBehind: false });
});

test("aggregates all 6 background tables purely via indexed SQL with zero S3 reads, accurate summary, and stalePins", async () => {
  const gameA = "tasks-game-a";
  const gameB = "tasks-game-b";
  const puzzlerGame = "tasks-game-puzzler";
  await db.insert(schema.games).values([
    { id: gameA, slug: "tasks-alpha", gameKind: "influence", status: "completed", config: "{}" },
    { id: gameB, slug: "tasks-beta", gameKind: "werewolf", status: "completed", config: "{}" },
    { id: puzzlerGame, slug: "tasks-puzzler", gameKind: "puzzler", status: "completed", config: "{}" },
  ]);

  // 1. Episode presentations
  await db.insert(schema.gameEpisodePresentations).values([
    { gameId: gameA, title: "Alpha Episode", status: "ready", updatedAt: "2026-12-10T10:00:00.000Z" },
    { gameId: gameB, title: null, status: "failed", failure: "episode provider timeout", updatedAt: "2026-12-10T11:00:00.000Z" },
    { gameId: puzzlerGame, title: "Hidden Puzzler", status: "failed", failure: "ignored", updatedAt: "2026-12-10T12:00:00.000Z" },
  ]);

  // 2. Render jobs (preparing studio-export + active trailer mirrored in postgame_media + failed export)
  const storedPrepare = await storeJson({
    version: 1 as const,
    descriptor: {
      schema: "house.production-selection" as const,
      version: 1 as const,
      gameId: gameA,
      gameKind: "influence" as const,
      audience: "public" as const,
      sourceSnapshot: {},
      momentIds: ["m1"],
      selection: { mode: "full" as const, thinking: true },
      settings: { width: 640, height: 360, fps: 24, reducedMotion: false, music: false, volume: 1, profile: { ending: "finish-score" as const, overrides: {} } },
      copy: {},
      recordings: [],
      annotations: [],
      hash: `sha256:${"a".repeat(64)}`,
    },
    files: [],
    requestHash: "b".repeat(64),
  });
  const storedTrailerInput = await storeJson({ version: 1 as const, workload: "trailer" as const, gameId: gameA, renderVersion: 1 });
  const storedExportInput = await storeJson({
    version: 1 as const,
    workload: "studio-export" as const,
    selectionHash: `sha256:${"c".repeat(64)}`,
    files: [{ path: "manifest.json", sha256: "d".repeat(64), byteLength: 10 }],
  });
  await db.insert(schema.renderJobs).values([
    {
      gameId: gameA,
      requestedBy: "tasks-producer",
      requestKey: "prep-1",
      requestHash: "1".repeat(64),
      workload: "studio-export",
      input: null,
      prepareInput: storedPrepare,
      state: "preparing",
      rendererDigest: `sha256:${"a".repeat(64)}`,
      progress: 0,
      createdAt: "2026-12-10T12:00:00.000Z",
      updatedAt: "2026-12-10T12:05:00.000Z",
    },
    {
      gameId: gameA,
      requestedBy: null,
      requestKey: "trailer-1",
      requestHash: "2".repeat(64),
      workload: "trailer",
      sourceRenderVersion: 1,
      input: storedTrailerInput,
      state: "rendering",
      rendererDigest: `sha256:${"a".repeat(64)}`,
      progress: 55,
      createdAt: "2026-12-10T12:00:00.000Z",
      updatedAt: "2026-12-10T12:04:00.000Z",
    },
    {
      gameId: gameB,
      requestedBy: "tasks-producer",
      requestKey: "failed-export",
      requestHash: "3".repeat(64),
      workload: "studio-export",
      input: storedExportInput,
      state: "failed",
      failure: "worker_lease_expired",
      rendererDigest: `sha256:${"a".repeat(64)}`,
      progress: 20,
      createdAt: "2026-12-10T11:00:00.000Z",
      updatedAt: "2026-12-10T11:30:00.000Z",
    },
  ]);

  // 3. Postgame media: gameA version 1 is mirrored in render_jobs (must NOT duplicate); gameB version 1 is standalone failed
  await db.insert(schema.gamePostgameMedia).values([
    {
      gameId: gameA,
      mediaType: "house_highlights_trailer",
      status: "rendering",
      renderVersion: 1,
      createdAt: "2026-12-10T12:00:00.000Z",
      updatedAt: "2026-12-10T12:04:00.000Z",
    },
    {
      gameId: gameB,
      mediaType: "house_highlights_trailer",
      status: "failed",
      renderVersion: 1,
      failureCategory: "worker",
      failureMessage: "Trailer worker crashed",
      createdAt: "2026-12-10T11:00:00.000Z",
      updatedAt: "2026-12-10T11:20:00.000Z",
    },
  ]);

  // 4. Audio tracks + aggregated clip counts (3 clips: 2 ready, 1 pending on gameA running batch; 1 ready track on gameA for stalePins)
  const voicesRef = await storeJson({});
  const manifestRef = await storeJson({ version: 1 as const, gameId: gameA, throughEventSequence: 1, lines: [] });
  const clipRecipeRef = await storeJson<import("../services/audio-source.js").AudioClipRecipe>({
    version: 1,
    momentId: "m1",
    speakerId: null,
    text: "Hello",
    synthesisText: "Hello",
    context: "speech",
    eventSequence: 1,
    audiences: ["public"],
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
  const [runningTrack] = await db.insert(schema.gameAudioTracks).values({
    gameId: gameA,
    mode: "backfill",
    geminiDeliveryMode: "batch",
    geminiBatchState: {
      jobName: "batches/test",
      inputFileName: "files/input-test",
      state: "JOB_STATE_RUNNING",
      clipIds: ["clip-1", "clip-2", "clip-3"],
      attemptIdsByClipId: {},
      submittedAt: "2026-12-10T12:00:00.000Z",
      lastPolledAt: "2026-12-10T12:03:00.000Z",
      pollCount: 2,
    },
    status: "running",
    active: false,
    budgetUsd: 2.5,
    voices: voicesRef,
    manifest: manifestRef,
    createdAt: new Date("2026-12-10T12:00:00.000Z"),
    updatedAt: new Date("2026-12-10T12:06:00.000Z"),
  }).returning();
  await db.insert(schema.gameAudioClips).values([
    { trackId: runningTrack!.id, momentId: "clip-1", sourceHash: "s1", recipeHash: "r1", recipe: clipRecipeRef, status: "ready" as const },
    { trackId: runningTrack!.id, momentId: "clip-2", sourceHash: "s2", recipeHash: "r2", recipe: clipRecipeRef, status: "ready" as const },
    { trackId: runningTrack!.id, momentId: "clip-3", sourceHash: "s3", recipeHash: "r3", recipe: clipRecipeRef, status: "pending" as const },
  ]);
  await db.insert(schema.gameAudioTracks).values({
    gameId: gameA,
    mode: "backfill",
    geminiDeliveryMode: "flex",
    status: "ready",
    active: true,
    budgetUsd: 1.0,
    voices: voicesRef,
    manifest: manifestRef,
    createdAt: new Date("2026-12-10T09:00:00.000Z"),
    updatedAt: new Date("2026-12-10T12:10:00.000Z"),
  });

  // 5. Visual repair job joined to visual_scenes + publication for stalePins
  const artBytes = await storeBinary(Buffer.from("png"));
  await db.insert(schema.visualArtifacts).values({
    id: "art-1",
    gameId: gameA,
    contentHash: artBytes.sha256,
    image: artBytes,
    width: 64,
    height: 64,
  });
  const plan = planVisualScene({
    roomId: "lobby",
    backgroundArtifactId: "art-1",
    cast: [{ id: "p1", name: "Atlas", referenceArtifactId: "art-1", performanceInstructions: "Frozen" }],
  });
  await db.insert(schema.visualScenes).values({
    id: "scene-lobby-1",
    gameId: gameA,
    roomId: "lobby",
    boundarySequence: 5,
    plan,
    planHash: sha256StableJson(plan),
  });
  const renderCtx = await storeJson({ style: "neon", roomName: "Lobby", roomDirection: "wide" });
  await db.insert(schema.visualRepairJobs).values({
    id: "vrj-1",
    gameId: gameA,
    sceneId: "scene-lobby-1",
    version: 1,
    operatorId: "tasks-producer",
    mode: "regenerate",
    plan,
    renderContext: renderCtx,
    status: "needs_reconciliation",
    step: "provider_uncertain",
    failure: "Charge uncertain; reconcile before retry",
    createdAt: "2026-12-10T11:50:00.000Z",
    finishedAt: "2026-12-10T11:55:00.000Z",
  });
  await db.insert(schema.visualMediaVersions).values({
    id: "vmv-1",
    gameId: gameA,
    sceneId: "scene-lobby-1",
    version: 1,
    plan,
    imageArtifactId: "art-1",
    annotatedArtifactId: "art-1",
    localization: { count: 1, verifiedParticipantIds: ["p1"], anchors: [] },
    verificationVersion: "v1",
    createdAt: "2026-12-10T12:15:00.000Z",
  });
  await db.insert(schema.visualMediaPublications).values({
    id: "vmp-1",
    gameId: gameA,
    sceneId: "scene-lobby-1",
    versionId: "vmv-1",
    revision: 1,
    audience: "public",
    operatorId: "tasks-producer",
    createdAt: "2026-12-10T12:15:00.000Z",
  });

  // 6. House cut jobs
  await db.insert(schema.houseCutJobs).values([
    { gameId: gameA, audience: "public", status: "queued", createdAt: new Date("2026-12-10T12:01:00.000Z"), updatedAt: new Date("2026-12-10T12:02:00.000Z") },
    { gameId: gameB, audience: "mystery", status: "failed", failure: "budget reached", createdAt: new Date("2026-12-10T10:00:00.000Z"), updatedAt: new Date("2026-12-10T10:30:00.000Z") },
  ]);

  // Trap S3 reads so ANY payloadColumn hydration immediately fails this test!
  setPayloadObjectStoreForTests({
    putIfAbsent: async () => { throw new Error("S3 write forbidden on task queue read"); },
    get: async () => { throw new Error("S3 payloadColumn read forbidden on task queue"); },
  });

  // Full cross-game query
  const allRes = await getTasks();
  expect(allRes.status).toBe(200);
  const allBody: StudioTaskQueueResponse = decodeStudioTaskQueueResponse(await allRes.json());
  expect(allBody.tasks.some(t => t.gameId === puzzlerGame)).toBe(false);
  // Active: prep-1 (preparing), trailer-1 (rendering), runningTrack (waiting_external), houseCut gameA (queued) = 4
  // Failed: episode gameB, failed-export gameB, standalone trailer gameB, houseCut gameB = 4
  // Needs reconciliation: vrj-1 = 1
  // Succeeded: episode gameA, ready audio track gameA = 2
  expect(allBody.summary).toEqual({ active: 4, failed: 4, needsReconciliation: 1, succeeded: 2 });
  // Ensure mirrored gameA trailer was NOT duplicated from game_postgame_media
  const gameATrailers = allBody.tasks.filter(t => t.gameId === gameA && t.kind === "render_trailer");
  expect(gameATrailers).toHaveLength(1);
  // Verify audio clip progress aggregation (2/3 ready = 66% floor-capped at 99% per #537, waiting_external)
  const audioTask = allBody.tasks.find(t => t.id === `audio:${runningTrack!.id}`);
  expect(audioTask).toMatchObject({
    status: "waiting_external",
    progress: { completed: 2, total: 3, pct: 66, step: "JOB_STATE_RUNNING" },
    budgetUsd: 2.5,
  });
  // Verify preparing render job
  const prepTask = allBody.tasks.find(t => t.kind === "render_export" && t.status === "preparing");
  expect(prepTask).toMatchObject({ cancellable: true, retryable: false, gameId: gameA });
  // Verify visual repair job joined to visual_scenes with canonical sceneKey and human-readable label
  const visualTask = allBody.tasks.find(t => t.id === "visual:vrj-1");
  expect(visualTask).toMatchObject({
    kind: "visual_scene",
    status: "needs_reconciliation",
    target: {
      sceneKey: sha256StableJson({ gameId: gameA, roomId: "lobby", boundarySequence: 5 }),
      jobId: "vrj-1",
      label: "Lobby · #5 · v1",
    },
  });

  // Game-scoped query by slug with stalePins cutoffs
  const staleRes = await getTasks(
    `gameId=tasks-alpha&status=active&visualPublishedCutoff=${encodeURIComponent("2026-12-10T12:00:00.000Z")}&audioUpdatedCutoff=${encodeURIComponent("2026-12-10T12:00:00.000Z")}`,
  );
  expect(staleRes.status).toBe(200);
  const staleBody = decodeStudioTaskQueueResponse(await staleRes.json());
  expect(staleBody.tasks.every(t => t.gameId === gameA)).toBe(true);
  expect(staleBody.tasks).toHaveLength(4);
  // Summary covers ALL tasks for gameA (not just filtered active ones)
  expect(staleBody.summary).toEqual({ active: 4, failed: 0, needsReconciliation: 1, succeeded: 2 });
  expect(staleBody.stalePins).toEqual({
    visualsBehind: true,
    audioBehind: true,
    latestVisualPublishedAt: "2026-12-10T12:15:00.000Z",
    latestAudioUpdatedAt: "2026-12-10T12:10:00.000Z",
  });

  // Up-to-date cutoffs report visualsBehind: false, audioBehind: false
  const freshRes = await getTasks(
    `gameId=${gameA}&visualPublishedCutoff=${encodeURIComponent("2026-12-10T12:20:00.000Z")}&audioUpdatedCutoff=${encodeURIComponent("2026-12-10T12:20:00.000Z")}`,
  );
  const freshBody = decodeStudioTaskQueueResponse(await freshRes.json());
  expect(freshBody.stalePins.visualsBehind).toBe(false);
  expect(freshBody.stalePins.audioBehind).toBe(false);

  // Filter by status=failed includes both failed and needs_reconciliation
  const failedRes = await getTasks("status=failed");
  const failedBody = decodeStudioTaskQueueResponse(await failedRes.json());
  expect(failedBody.tasks).toHaveLength(5);
  expect(failedBody.summary.active).toBe(4);

  // Filter by kind
  const kindRes = await getTasks("kind=house_cut,audio_track");
  const kindBody = decodeStudioTaskQueueResponse(await kindRes.json());
  expect(kindBody.tasks.every(t => t.kind === "house_cut" || t.kind === "audio_track")).toBe(true);
  expect(kindBody.tasks).toHaveLength(4);

  // Malformed filters fail with 400
  for (const bad of ["status=invalid", "kind=bogus", "limit=0", "limit=201", "visualPublishedCutoff=not-a-date", "extra=1"]) {
    expect((await getTasks(bad)).status).toBe(400);
  }
});

test("production-library needsAttention surfaces failed audio tracks, render jobs, and house cut jobs", async () => {
  await db.insert(schema.games).values([
    { id: "lib-clean", slug: "lib-clean", status: "completed", config: "{}" },
    { id: "lib-audio-fail", slug: "lib-audio-fail", status: "completed", config: "{}" },
    { id: "lib-render-fail", slug: "lib-render-fail", status: "completed", config: "{}" },
    { id: "lib-cuts-fail", slug: "lib-cuts-fail", status: "completed", config: "{}" },
  ]);
  const voicesRef = await storeJson({});
  const exportRef = await storeJson({
    version: 1 as const,
    workload: "studio-export" as const,
    selectionHash: `sha256:${"e".repeat(64)}`,
    files: [{ path: "manifest.json", sha256: "f".repeat(64), byteLength: 1 }],
  });
  await db.insert(schema.gameAudioTracks).values({
    gameId: "lib-audio-fail",
    mode: "backfill",
    status: "failed",
    budgetUsd: 1,
    voices: voicesRef,
  });
  await db.insert(schema.renderJobs).values({
    gameId: "lib-render-fail",
    requestedBy: "tasks-producer",
    requestKey: "lib-fail",
    requestHash: "9".repeat(64),
    workload: "studio-export",
    input: exportRef,
    state: "failed",
    failure: "worker_failed",
    rendererDigest: `sha256:${"a".repeat(64)}`,
  });
  await db.insert(schema.houseCutJobs).values({
    gameId: "lib-cuts-fail",
    audience: "public",
    status: "failed",
    failure: "cuts error",
  });

  const access = { roles: ["producer"], permissions: [] };
  const page = await readProductionLibrary(db, parseProductionLibraryQuery({ attention: "needs_attention" }), access);
  expect(page.items.map(item => item.id).sort()).toEqual(["lib-audio-fail", "lib-cuts-fail", "lib-render-fail"]);
  expect(page.items.every(item => item.needsAttention)).toBe(true);

  // Verify sysop without producer role gets editorial: false and sceneRepair: false in capabilities
  const sysopPage = await readProductionLibrary(db, parseProductionLibraryQuery({}), { roles: ["sysop"], permissions: ["view_admin", "manage_roles"] });
  const cleanItem = sysopPage.items.find(item => item.id === "lib-clean");
  expect(cleanItem?.capabilities).toMatchObject({ editorial: false, sceneRepair: false, formRepair: false });
  await db.update(schema.games).set({ status: "completed" }).where(eq(schema.games.id, "lib-clean"));
});

test("visual_scene tasks include live in-progress preparing scenes without duplicating repair jobs or completed stubs, and format room/round labels purely in SQL", async () => {
  const liveGame = "tasks-live-game";
  const completedGame = "tasks-completed-stub";
  const wolfGame = "tasks-wolf-game";
  await db.insert(schema.games).values([
    { id: liveGame, slug: "tasks-live", gameKind: "influence", status: "in_progress", config: "{}" },
    { id: completedGame, slug: "tasks-completed", gameKind: "influence", status: "completed", config: "{}" },
    { id: wolfGame, slug: "tasks-wolf", gameKind: "werewolf", status: "completed", config: "{}" },
  ]);
  const artBytes = await storeBinary(Buffer.from("png"));
  for (const gId of [liveGame, completedGame, wolfGame]) {
    await db.insert(schema.visualArtifacts).values({
      id: `art-${gId}`,
      gameId: gId,
      contentHash: artBytes.sha256,
      image: artBytes,
      width: 64,
      height: 64,
    });
  }

  // Live in-progress Influence game preparing a Mingle scene (NO visual_repair_jobs row)
  const livePlan = planVisualScene({
    roomId: "mingle-1",
    backgroundArtifactId: `art-${liveGame}`,
    cast: [{ id: "p1", name: "Atlas", referenceArtifactId: `art-${liveGame}`, performanceInstructions: "Frozen" }],
  });
  await db.insert(schema.transcripts).values({
    gameId: liveGame,
    round: 2,
    phase: "mingle",
    scope: "public",
    text: "Live mingle line",
    timestamp: 100,
    entrySequence: 4,
  });
  await db.insert(schema.visualScenes).values({
    id: "live-preparing-scene",
    gameId: liveGame,
    roomId: "mingle-1",
    boundarySequence: 7,
    afterDialogueSequence: 3,
    status: "preparing",
    plan: livePlan,
    planHash: sha256StableJson(livePlan),
  });

  // Completed Influence game with a replay stub visual_scenes row (status='preparing', NO active repair job) -> must NOT count as active!
  // Plus a queued Diary Room repair job and an Alliance Huddle repair job on the completed game.
  const stubPlan = planVisualScene({
    roomId: "lobby",
    backgroundArtifactId: `art-${completedGame}`,
    cast: [{ id: "p1", name: "Atlas", referenceArtifactId: `art-${completedGame}`, performanceInstructions: "Frozen" }],
  });
  const diaryPlan = planVisualScene({
    roomId: "diary",
    backgroundArtifactId: `art-${completedGame}`,
    cast: [{ id: "p1", name: "Atlas", referenceArtifactId: `art-${completedGame}`, performanceInstructions: "Frozen" }],
  });
  const huddlePlan = {
    ...planVisualScene({
      roomId: "mingle-5",
      backgroundArtifactId: `art-${completedGame}`,
      cast: [{ id: "p1", name: "Atlas", referenceArtifactId: `art-${completedGame}`, performanceInstructions: "Frozen" }],
    }),
    replayHuddleSessionId: "huddle-session-1",
  };
  await db.insert(schema.visualScenes).values([
    { id: "completed-stub-only", gameId: completedGame, roomId: "lobby", boundarySequence: 1, status: "preparing", plan: stubPlan, planHash: sha256StableJson(stubPlan) },
    { id: "completed-diary", gameId: completedGame, roomId: "diary", boundarySequence: -1, status: "preparing", plan: diaryPlan, planHash: sha256StableJson(diaryPlan) },
    { id: "completed-huddle", gameId: completedGame, roomId: "mingle-5", boundarySequence: 4, status: "preparing", plan: huddlePlan, planHash: sha256StableJson(huddlePlan) },
  ]);
  const renderCtx = await storeJson({ style: "neon", roomName: "Fixture", roomDirection: "wide" });
  await db.insert(schema.visualRepairJobs).values([
    {
      id: "vrj-diary",
      gameId: completedGame,
      sceneId: "completed-diary",
      version: 1,
      operatorId: "tasks-producer",
      mode: "regenerate",
      plan: diaryPlan,
      renderContext: renderCtx,
      status: "queued",
      createdAt: "2026-12-10T12:00:00.000Z",
    },
    {
      id: "vrj-huddle",
      gameId: completedGame,
      sceneId: "completed-huddle",
      version: 1,
      operatorId: "tasks-producer",
      mode: "regenerate",
      plan: huddlePlan,
      renderContext: renderCtx,
      status: "rendering",
      step: "queued",
      createdAt: "2026-12-10T12:01:00.000Z",
      startedAt: "2026-12-10T12:02:00.000Z",
    },
  ]);

  // Werewolf completed game with werewolf_events day + Village round table repair job
  await db.insert(schema.werewolfEvents).values([
    {
      gameId: wolfGame,
      sequence: 1,
      event: { gameId: wolfGame, sequence: 1, type: "werewolf.phase_started", payload: { phase: "day", day: 2 } },
    },
  ]);
  const wolfPlan = {
    ...planVisualScene({
      roomId: "lobby",
      backgroundArtifactId: `art-${wolfGame}`,
      cast: [{ id: "p1", name: "Wolfy", referenceArtifactId: `art-${wolfGame}`, performanceInstructions: "Frozen" }],
    }),
    direction: { purpose: "werewolf-village" as const, revision: "lantern-village-v1", style: "rustic", roomName: "Village round table", roomDirection: "table" },
  };
  await db.insert(schema.visualScenes).values({
    id: "wolf-village-scene",
    gameId: wolfGame,
    roomId: "lobby",
    boundarySequence: 3,
    status: "preparing",
    plan: wolfPlan,
    planHash: sha256StableJson(wolfPlan),
  });
  await db.insert(schema.visualRepairJobs).values({
    id: "vrj-wolf",
    gameId: wolfGame,
    sceneId: "wolf-village-scene",
    version: 1,
    operatorId: "tasks-producer",
    mode: "regenerate",
    plan: wolfPlan,
    renderContext: renderCtx,
    status: "queued",
    createdAt: "2026-12-10T12:03:00.000Z",
  });

  // Trap S3 reads to prove zero payloadColumn hydration!
  setPayloadObjectStoreForTests({
    putIfAbsent: async () => { throw new Error("S3 write forbidden on task queue read"); },
    get: async () => { throw new Error("S3 payloadColumn read forbidden on task queue"); },
  });

  const res = await getTasks("kind=visual_scene");
  expect(res.status).toBe(200);
  const body = decodeStudioTaskQueueResponse(await res.json());
  // Active: live-preparing-scene (preparing) + vrj-diary (queued) + vrj-huddle (running) + vrj-wolf (queued) = 4
  // completed-stub-only is NOT counted!
  expect(body.summary).toEqual({ active: 4, failed: 0, needsReconciliation: 0, succeeded: 0 });
  expect(body.tasks).toHaveLength(4);
  expect(body.tasks.find(t => t.id === "visual_scene:live-preparing-scene")).toMatchObject({
    status: "preparing",
    target: {
      sceneKey: sha256StableJson({ gameId: liveGame, roomId: "mingle-1", boundarySequence: 7 }),
      label: "Garden nook · Round 2 · Live",
    },
  });
  expect(body.tasks.find(t => t.id === "visual:vrj-diary")).toMatchObject({
    status: "queued",
    target: {
      sceneKey: sha256StableJson({ gameId: completedGame, roomId: "diary", boundarySequence: -1 }),
      jobId: "vrj-diary",
      label: "Diary Room · Atlas · v1",
    },
  });
  expect(body.tasks.find(t => t.id === "visual:vrj-huddle")).toMatchObject({
    status: "running",
    progress: { step: "rendering", pct: 40 },
    target: {
      sceneKey: sha256StableJson({ gameId: completedGame, roomId: "mingle-5", boundarySequence: 4 }),
      jobId: "vrj-huddle",
      label: "Alliance huddle · Den · #4 · v1",
    },
  });
  expect(body.tasks.find(t => t.id === "visual:vrj-wolf")).toMatchObject({
    status: "queued",
    target: {
      sceneKey: sha256StableJson({ gameId: wolfGame, roomId: "lobby", boundarySequence: 3 }),
      jobId: "vrj-wolf",
      label: "Village round table · Day 2 · v1",
    },
  });

  // status=failed returns 0 items while preserving summary.active = 4 (including the live preparing scene)
  const failedRes = await getTasks("kind=visual_scene&status=failed");
  const failedBody = decodeStudioTaskQueueResponse(await failedRes.json());
  expect(failedBody.tasks).toEqual([]);
  expect(failedBody.summary.active).toBe(4);
});
