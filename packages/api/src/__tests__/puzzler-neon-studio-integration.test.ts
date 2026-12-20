import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { createDirector } from "@influence/engine/competitions/communication";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import type { CompetitionManifest } from "@influence/engine/competitions/manifest";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import { STUDIO_SESSION_ID_HEADER } from "@influence/engine/credit-metering";
import type { ProductionPresentationSettings } from "@influence/engine/production-moments/settings";
import {
  decodeAudioClipActivateResponse,
  decodeAudioClipRetakeResponse,
  decodeAudioClipTakesResponse,
  decodeStudioMediaEnqueueResponse,
  decodeStudioMediaPlanResponse,
  decodeStudioTaskQueueResponse,
} from "@influence/engine/production-studio-contracts";
import type { RenderExecution } from "@influence/engine/render-execution-config";
import type { VoiceAssignment } from "@influence/engine/voice-catalog";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createAudioRoutes } from "../routes/audio.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createRenderJobRoutes } from "../routes/render-jobs.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import { runAudioClipRetakeJob } from "../services/audio-clip-retake.js";
import { type AudioProvider } from "../services/audio-provider.js";
import { readAudioPublication, readPublishedAudioBytes } from "../services/audio-publication.js";
import { runAudioTrack } from "../services/audio-tracks.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import {
  audioRetakeHoldKey,
  audioTrackHoldKey,
  ensureCreditAccount,
  readStudioSessionSpend,
  renderJobHoldKey,
} from "../services/credit-metering.js";
import { sha256StableJson } from "../services/stable-hash.js";
import {
  readJson,
  setPayloadObjectStoreForTests,
  storeBinary,
  storeJson,
  storeText,
} from "../services/payload-storage.js";
import { freezeProductionSelection } from "../services/production-export-selection.js";
import { createRenderJob } from "../services/render-jobs.js";
import { setRenderObjectStorageForTests } from "../services/render-object-storage.js";
import { parseProductionLibraryQuery, readProductionLibrary } from "../services/production-library.js";
import type { PuzzlerSceneSource } from "../services/puzzler/scene-source.js";
import { insertGame } from "./durable-run-test-utils.js";
import { testPayloadStore } from "./payload-test-store.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { setupTestDB } from "./test-utils.js";

const PNG_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=",
  "base64",
);
const FAKE_MP3_V1 = new TextEncoder().encode("ID3\x03\x00puzzler-v1-audio-bytes");
const FAKE_MP3_V2 = new TextEncoder().encode("ID3\x03\x00puzzler-v2-directed-retake-bytes");
const WORKER_DIGEST = `sha256:${"a".repeat(64)}` as const;
const RENDERER_DIGEST = `sha256:${"b".repeat(64)}` as const;
const REQUEST_DIGEST = `sha256:${"c".repeat(64)}` as const;

const batchExecution: RenderExecution = {
  environment: "staging",
  mode: "remote",
  network: "direct",
  configDigest: WORKER_DIGEST,
  targets: { trailer: "aws-batch", "studio-export": "aws-batch" },
};

const customP1Voice: VoiceAssignment = {
  provider: "google",
  model: "gemini-3.8-flash-tts",
  voiceId: "google-aoede",
  providerVoiceId: "Aoede",
  catalogVersion: "v1",
  assignmentVersion: 2,
  seedIdentity: "puzzler-agent-p1",
  origin: "selected",
};

const TRACKED_ENV_KEYS = [
  "JWT_SECRET",
  "RENDER_JOB_SECRET",
  "RENDER_JOB_WORKER_DIGEST",
  "HOUSE_RUNTIME_PLATFORM",
  "HOUSE_ASYNC_JOBS_QUEUE_URL",
  "HOUSE_GAME_LAUNCH_QUEUE_URL",
] as const;

let db: DrizzleDB;
let app: Hono<AuthEnv>;
let dualToken: string;
let producerOnlyToken: string;
let compOnlyToken: string;
let sysopOnlyToken: string;
const savedEnv = new Map<string, string | undefined>();

interface SeededPuzzlerNeonFixture {
  puzzlerGameId: string;
  influenceGameId: string;
  versionDigest: string;
  competitionId: string;
}

async function seedPuzzlerAndInfluenceFixture(dbConn: DrizzleDB): Promise<SeededPuzzlerNeonFixture> {
  const competitionId = `comp-neon-${randomUUID().slice(0, 8)}`;
  const puzzlerGameId = `puzzler-neon-${randomUUID().slice(0, 8)}`;
  const influenceGameId = await insertGame(dbConn, {
    id: `influence-neon-${randomUUID().slice(0, 8)}`,
    status: "completed",
  });
  await dbConn
    .update(schema.games)
    .set({ config: JSON.stringify({ visibility: "public" }) })
    .where(eq(schema.games.id, influenceGameId));

  await dbConn.insert(schema.agentProfiles).values([
    {
      id: "neon-agent-p1",
      userId: "dual-user",
      name: "Aria",
      gender: "female",
      backstory: "Calm auction strategist",
      personality: "Analytical",
    },
    {
      id: "neon-agent-p2",
      userId: "dual-user",
      name: "Bram",
      gender: "male",
      backstory: "Bold negotiator",
      personality: "Direct",
    },
  ]);

  await dbConn.insert(schema.agentVoices).values({
    agentProfileId: "neon-agent-p1",
    assignment: customP1Voice,
  });

  const roomSha = byteDigest(PNG_PIXEL);
  const emptySchema = { type: "object", additionalProperties: false, properties: {}, required: [] };
  const emptyContract = { inputSchema: emptySchema, outputSchema: emptySchema };
  const manifest: CompetitionManifest = {
    protocolVersion: 1,
    sdkVersion: "3",
    packageId: competitionId,
    title: "Neon Signal Auction",
    version: "1.0.0",
    handoffDigest: `sha256:${"0".repeat(64)}`,
    buildImage: `sha256:${"4".repeat(64)}`,
    runtimeImage: `sha256:${"5".repeat(64)}`,
    platform: "wasm32",
    rendererDigest: RENDERER_DIGEST,
    entries: {
      rules: "dist/rules.js",
      context: "dist/context.js",
      presentation: "dist/presentation.js",
    },
    files: [
      { path: "dist/rules.js", role: "rules", sha256: `sha256:${"1".repeat(64)}`, byteLength: 10 },
      { path: "dist/context.js", role: "context", sha256: `sha256:${"2".repeat(64)}`, byteLength: 10 },
      { path: "dist/presentation.js", role: "presentation", sha256: `sha256:${"3".repeat(64)}`, byteLength: 10 },
      { path: "assets/main_arena.png", role: "asset", sha256: roomSha, byteLength: PNG_PIXEL.byteLength },
    ],
    contracts: {
      initialize: emptyContract,
      next: emptyContract,
      propose: emptyContract,
      replay: emptyContract,
      observe: emptyContract,
      compose_context: emptyContract,
      present: emptyContract,
      result: emptyContract,
    },
    presentation: {
      version: 3,
      viewContract: "scene.v1",
      backgroundAssetId: "main_arena",
      assets: [
        {
          id: "main_arena",
          role: "background",
          audience: "all",
          path: "assets/main_arena.png",
          mimeType: "image/png",
          width: 1280,
          height: 720,
          sha256: roomSha,
          byteLength: PNG_PIXEL.byteLength,
          provenance: { kind: "generated", jobId: "job-room-neon", requestDigest: REQUEST_DIGEST },
        },
      ],
    },
    game: {
      seatCount: 2,
      criteriaId: "score",
      tiePolicyId: "seat_order",
      config: {},
      communication: [],
    },
  };
  const versionDigest = packageDigest(manifest);

  await dbConn.insert(schema.competitions).values({
    id: competitionId,
    ownerId: "dual-user",
    slug: `neon-signal-${competitionId}`,
    title: manifest.title,
    specification: await storeText("Neon Signal Auction spec"),
  });

  const roomPayload = await storeBinary(PNG_PIXEL);
  await dbConn.insert(schema.competitionVersions).values({
    digest: versionDigest,
    competitionId,
    version: 1,
    status: "qualified",
    manifest: await storeJson(manifest),
    files: await storeJson([{ path: "assets/main_arena.png", body: roomPayload }]),
    qualification: await storeJson({ status: "passed" }),
  });

  await dbConn.insert(schema.games).values({
    id: puzzlerGameId,
    slug: `slug-${puzzlerGameId}`,
    gameKind: "puzzler",
    status: "completed",
    hiddenAt: new Date().toISOString(),
    config: JSON.stringify({
      visibility: "unlisted",
      versionDigest,
      puzzlerSdk: 3,
      executionPolicy: "models",
    }),
    createdById: "dual-user",
    minPlayers: 2,
    maxPlayers: 2,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
  });

  const inputBody = {
    sdk: 3,
    purpose: "play",
    initialize: { commission: { kind: "ranking" }, roster: ["p1", "p2"] },
    seats: [
      { id: "p1", name: "Aria", agentProfileId: "neon-agent-p1", ownerId: "dual-user", model: "openai:gpt-5.4" },
      { id: "p2", name: "Bram", agentProfileId: "neon-agent-p2", ownerId: "dual-user", model: "openai:gpt-5.4" },
    ],
  };
  const commissionHash = canonicalDigest(inputBody.initialize.commission);
  const inputRef = await storeJson(inputBody);
  const checkpointBody = {
    rule: { roster: ["p1", "p2"], commission: inputBody.initialize.commission },
    director: createDirector(["p1", "p2"]),
    turns: 5,
    status: "completed",
  };
  const checkpointRef = await storeJson(checkpointBody);
  const headHash = canonicalDigest({ head: 5, puzzlerGameId });

  await dbConn.insert(schema.puzzlerMatches).values({
    gameId: puzzlerGameId,
    versionDigest,
    requestId: `req-${puzzlerGameId}`,
    requestHash: canonicalDigest({ versionDigest, input: inputBody }),
    ownerId: "dual-user",
    head: 5,
    headHash,
    commissionHash,
    status: "completed",
    input: inputRef,
    checkpoint: checkpointRef,
  });

  await dbConn.insert(schema.puzzlerSeats).values([
    {
      gameId: puzzlerGameId,
      seatId: "p1",
      ordinal: 0,
      agentProfileId: "neon-agent-p1",
      ownerId: "dual-user",
      frozen: await storeJson({
        id: "p1",
        name: "Aria",
        agentProfileId: "neon-agent-p1",
      }),
    },
    {
      gameId: puzzlerGameId,
      seatId: "p2",
      ordinal: 1,
      agentProfileId: "neon-agent-p2",
      ownerId: "dual-user",
      frozen: await storeJson({
        id: "p2",
        name: "Bram",
        agentProfileId: "neon-agent-p2",
      }),
    },
  ]);

  const seats = [
    { id: "p1", name: "Aria", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null, color: "#efdaa7", symbol: "A" },
    { id: "p2", name: "Bram", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null, color: "#90d8ec", symbol: "B" },
  ];

  const combinedMoments: SceneMoment[] = [
    {
      id: "event-1-1",
      ordinal: 1,
      scene: {
        kind: "rules",
        title: "Neon Signal Auction",
        rules: ["Bid secretly for priority, then reveal the winning order."],
        backgroundAssetId: "main_arena",
      },
    },
    {
      id: "event-2-1",
      ordinal: 2,
      scene: {
        kind: "conversation",
        title: "Opening Floor",
        backgroundAssetId: "main_arena",
      },
      speech: {
        speakerId: "p1",
        previousSpeakerId: null,
        channelKind: "lobby",
        participants: ["p1", "p2"],
        text: "I am putting down an honest opening signal.",
        addressedPlayerId: null,
        replyToPlayerId: null,
      },
      thinking: {
        actorId: "p1",
        text: "Keep Bram guessing about my reserve.",
      },
    },
    {
      id: "event-3-1",
      ordinal: 3,
      scene: {
        kind: "play",
        title: "Final Bid",
        action: "Commit Bid",
        actorId: "p2",
        text: "Bram locked in a bid of seven credits.",
        backgroundAssetId: "main_arena",
      },
      thinking: {
        actorId: "p2",
        text: "Seven should beat Aria's reserve.",
      },
    },
    {
      id: "event-4-1",
      ordinal: 4,
      scene: {
        kind: "results",
        title: "Match Result",
        backgroundAssetId: "main_arena",
      },
      result: {
        orderedPlayerIds: ["p1", "p2"],
        outcome: { kind: "ranking", orderedPlayerIds: ["p1", "p2"] },
      },
    },
  ];

  const publicMoments: SceneMoment[] = [
    combinedMoments[0]!,
    {
      id: "event-2-1",
      ordinal: 2,
      scene: combinedMoments[1]!.scene,
      speech: combinedMoments[1]!.speech,
    },
    {
      id: "event-3-1",
      ordinal: 3,
      scene: {
        kind: "play",
        title: "Final Bid",
        action: "Commit Bid",
        actorId: "p2",
        text: "Bram locked in a sealed bid.",
        backgroundAssetId: "main_arena",
      },
    },
    combinedMoments[3]!,
  ];

  const buildCachedSource = (
    audience: { kind: "combined" } | { kind: "public" },
    moments: SceneMoment[],
  ): PuzzlerSceneSource => {
    const assets = [
      {
        id: "main_arena",
        role: "background" as const,
        mimeType: "image/png" as const,
        width: 1280,
        height: 720,
        sha256: roomSha,
        byteLength: PNG_PIXEL.byteLength,
        provenance: { kind: "generated" as const, jobId: "job-room-neon", requestDigest: REQUEST_DIGEST },
        url: `/api/puzzler/${encodeURIComponent(puzzlerGameId)}/assets/main_arena?audience=${audience.kind}`,
      },
    ];
    const identity = {
      gameId: puzzlerGameId,
      versionDigest,
      rendererDigest: RENDERER_DIGEST,
      audience,
      seats,
      moments,
      assets,
    };
    return {
      ...identity,
      sourceDigest: canonicalDigest(identity),
      status: "completed",
    };
  };

  const combinedSource = buildCachedSource({ kind: "combined" }, combinedMoments);
  const publicSource = buildCachedSource({ kind: "public" }, publicMoments);

  for (const source of [combinedSource, publicSource]) {
    await dbConn.insert(schema.puzzlerPresentationSources).values({
      gameId: puzzlerGameId,
      versionDigest,
      audienceKey: canonicalDigest(source.audience),
      sourceHead: 5,
      sourceHeadHash: headHash,
      sourceDigest: source.sourceDigest,
      body: await storeJson(source),
    });
  }

  return { puzzlerGameId, influenceGameId, versionDigest, competitionId };
}

function apiRequest(
  path: string,
  options: { method?: "GET" | "POST"; body?: unknown; token: string; sessionId?: string },
) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token}`,
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.sessionId) headers[STUDIO_SESSION_ID_HEADER] = options.sessionId;
  return app.request(path, {
    method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

const mockAudioV1Provider: AudioProvider = async (recipe) => ({
  bytes: new Uint8Array(FAKE_MP3_V1),
  durationMs: 1_500,
  evidence: { status: 200, provider: recipe.voice.provider, take: "v1" },
});

const mockAudioV2Provider: AudioProvider = async (recipe) => ({
  bytes: new Uint8Array(FAKE_MP3_V2),
  durationMs: 1_900,
  evidence: { status: 200, provider: recipe.voice.provider, take: "v2", direction: recipe.direction },
});

describe("Puzzler × Neon Producer Studio integration", () => {
  beforeEach(async () => {
    for (const key of TRACKED_ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
    }
    db = await setupTestDB();
    setPayloadObjectStoreForTests(testPayloadStore);
    setCloudJobTransportForTests(null);
    process.env.JWT_SECRET = "puzzler-neon-studio-secret";
    process.env.RENDER_JOB_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    process.env.RENDER_JOB_WORKER_DIGEST = WORKER_DIGEST;
    delete process.env.HOUSE_RUNTIME_PLATFORM;
    delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;

    await db.insert(schema.users).values([
      { id: "dual-user", displayName: "Dual Operator" },
      { id: "producer-only-user", displayName: "Ordinary Producer" },
      { id: "comp-only-user", displayName: "Competition Operator" },
      { id: "sysop-only-user", displayName: "Sysop Only" },
    ]);
    await grantTestAuthority(db, "dual-user", [], "producer");
    await grantTestAuthority(db, "dual-user", ["manage_competitions"], "competition-operator");
    await grantTestAuthority(db, "producer-only-user", [], "producer");
    await grantTestAuthority(db, "comp-only-user", ["manage_competitions"], "competition-operator");
    await grantTestAuthority(db, "sysop-only-user", [], "sysop");

    dualToken = await createSessionToken("dual-user", { roles: ["producer"] });
    producerOnlyToken = await createSessionToken("producer-only-user", { roles: ["producer"] });
    compOnlyToken = await createSessionToken("comp-only-user", { roles: ["user"] });
    sysopOnlyToken = await createSessionToken("sysop-only-user", { roles: ["sysop"] });

    app = new Hono<AuthEnv>();
    app.route("/", createAudioRoutes(db));
    app.route("/", createProductionStudioRoutes(db, { execution: batchExecution }));
    app.route("/", createRenderJobRoutes(db, { execution: batchExecution }));
  });

  afterEach(() => {
    setPayloadObjectStoreForTests(testPayloadStore);
    setCloudJobTransportForTests(null);
    for (const key of TRACKED_ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("Puzzler media planner plans & enqueues sparse audio with credit holds, sessionSpend, and rejects visual batch repair", async () => {
    const fixture = await seedPuzzlerAndInfluenceFixture(db);
    const sessionId = randomUUID();

    // 0. Production Library resolves Puzzler competition title, supports title search,
    // and excludes Puzzler from producer-only callers without manage_competitions
    const dualLib = await readProductionLibrary(
      db,
      parseProductionLibraryQuery({ search: "Neon Signal" }),
      { roles: ["producer"], permissions: ["manage_competitions"] },
    );
    const puzzlerLibRow = dualLib.items.find((g) => g.id === fixture.puzzlerGameId);
    expect(puzzlerLibRow?.gameKind).toBe("puzzler");
    expect(puzzlerLibRow?.title).toBe("Neon Signal Auction");

    const producerOnlyLib = await readProductionLibrary(
      db,
      parseProductionLibraryQuery({ search: "Neon Signal" }),
      { roles: ["producer"], permissions: [] },
    );
    expect(producerOnlyLib.items.some((g) => g.id === fixture.puzzlerGameId)).toBe(false);

    // 1. Producer-only (no manage_competitions) is denied on Puzzler media/plan
    const deniedPlan = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/media/plan`, {
      token: producerOnlyToken,
      sessionId,
      body: {
        momentIds: ["event-1-1:narrator", "event-2-1:thinking", "event-2-1"],
        audience: "omniscient",
        thinking: true,
        visuals: false,
        audio: true,
      },
    });
    expect(deniedPlan.status).toBe(403);

    // 2. Public audience with thinking=true fails closed (400)
    const badPublicPlan = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/media/plan`, {
      token: compOnlyToken,
      sessionId,
      body: {
        momentIds: ["event-1-1:narrator"],
        audience: "public",
        thinking: true,
        visuals: false,
        audio: true,
      },
    });
    expect(badPublicPlan.status).toBe(400);

    // 3. Valid omniscient sparse plan for narrator + thinking + speech
    const planRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/media/plan`, {
      token: compOnlyToken,
      sessionId,
      body: {
        momentIds: ["event-1-1:narrator", "event-2-1:thinking", "event-2-1"],
        audience: "omniscient",
        thinking: true,
        visuals: true,
        audio: true,
        geminiDeliveryMode: "standard",
      },
    });
    expect(planRes.status).toBe(200);
    const plan = decodeStudioMediaPlanResponse(await planRes.json());
    expect(plan.visuals.missingScenes).toEqual([]);
    expect(plan.visuals.nonSceneMomentCount).toBe(3);
    expect(plan.audio.unvoicedMomentIds).toEqual(["event-1-1:narrator", "event-2-1:thinking", "event-2-1"]);
    expect(plan.audio.voicedMomentIds).toEqual([]);
    expect(plan.audio.hasGeminiClips).toBe(true);
    expect(plan.audio.quote.maxHoldMillicredits).toBeGreaterThan(0);

    // 4. Visual batch repair explicitly rejects Puzzler (400)
    const visualBatchRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/visual/batch`, {
      token: compOnlyToken,
      sessionId,
      body: {
        requestId: `puzzler-vis-${randomUUID()}`,
        scenes: [{ key: "missing-scene", previewHash: "a".repeat(64), sceneId: null }],
      },
    });
    expect(visualBatchRes.status).toBe(400);

    // 5a. Competition-only operator without producer role and with 0 credits gets 402 & stays credit_enforced (A-11)
    const unfundedMediaRequestId = `puzzler-media-unfunded-${randomUUID()}`;
    const unfundedRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/media/enqueue`, {
      token: compOnlyToken,
      sessionId,
      body: {
        planHash: plan.planHash,
        requestId: unfundedMediaRequestId,
        momentIds: ["event-1-1:narrator", "event-2-1:thinking", "event-2-1"],
        audience: "omniscient",
        thinking: true,
        visuals: true,
        audio: true,
        geminiDeliveryMode: "standard",
      },
    });
    expect(unfundedRes.status).toBe(402);
    // Failed credit admission must roll back cleanly without creating an admin_metered account or track
    const [compAccountBefore] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));
    expect(compAccountBefore).toBeUndefined();

    // Provision & fund competition-only operator as credit_enforced so metering covers sparse audio + retakes
    await ensureCreditAccount(db, "comp-only-user", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 500_000 })
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));

    // 5b. Enqueue sparse Puzzler audio → reserves credit hold + piggybacks sessionSpend
    const mediaRequestId = `puzzler-media-${randomUUID()}`;
    const enqueueRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/media/enqueue`, {
      token: compOnlyToken,
      sessionId,
      body: {
        planHash: plan.planHash,
        requestId: mediaRequestId,
        momentIds: ["event-1-1:narrator", "event-2-1:thinking", "event-2-1"],
        audience: "omniscient",
        thinking: true,
        visuals: true,
        audio: true,
        geminiDeliveryMode: "standard",
      },
    });
    expect(enqueueRes.status).toBe(202);
    const enqueued = decodeStudioMediaEnqueueResponse(await enqueueRes.json());
    expect(enqueued.queuedVisualJobs).toEqual([]);
    expect(enqueued.audioTrackId).toBeTruthy();
    expect(enqueued.audioCoverage).toBe("partial");
    expect(enqueued.audioQueuedClipCount).toBe(3);
    expect(enqueued.sessionSpend?.sessionId).toBe(sessionId);
    expect(enqueued.sessionSpend?.heldMillicredits).toBeGreaterThan(0);

    // Verify hold exists in SQL (fixed-length requestId digest + canonical request hash suffix)
    const requestIdDigest = sha256StableJson(mediaRequestId).replace(/^sha256:/, "").slice(0, 32);
    const sparseHoldPrefix = `${audioTrackHoldKey(enqueued.audioTrackId!)}:req:${requestIdDigest}#`;
    const [holdBefore] = await db
      .select()
      .from(schema.creditHolds)
      .where(sql`left(${schema.creditHolds.idempotencyKey}, ${sparseHoldPrefix.length}) = ${sparseHoldPrefix}`);
    expect(holdBefore?.state).toBe("held");
    expect(holdBefore?.gameId).toBe(fixture.puzzlerGameId);

    // 6. Execute track worker → settles hold & produces playable clips
    const ran = await runAudioTrack(db, mockAudioV1Provider, undefined, enqueued.audioTrackId!);
    expect(ran).toBe(true);

    const [holdAfter] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.id, holdBefore!.id));
    expect(holdAfter?.state).toBe("captured");

    const spendAfter = await readStudioSessionSpend(db, "comp-only-user", sessionId);
    expect(spendAfter.heldMillicredits).toBe(0);
    expect(spendAfter.settledMillicredits).toBeGreaterThan(0);

    // 7. Re-planning the same 3 moments now reports 0 unvoiced & 3 already voiced (0 quote)
    const replanRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/media/plan`, {
      token: compOnlyToken,
      sessionId,
      body: {
        momentIds: ["event-1-1:narrator", "event-2-1:thinking", "event-2-1"],
        audience: "omniscient",
        thinking: true,
        visuals: false,
        audio: true,
      },
    });
    expect(replanRes.status).toBe(200);
    const replan = decodeStudioMediaPlanResponse(await replanRes.json());
    expect(replan.audio.unvoicedMomentIds).toEqual([]);
    expect(replan.audio.voicedMomentIds).toEqual(["event-1-1:narrator", "event-2-1:thinking", "event-2-1"]);
    expect(replan.audio.quote.maxHoldMillicredits).toBe(0);
  });

  test("Puzzler voice-directed clip retakes & pin-safe activation preserve v1 frozen selections across speech, thinking, and narrator", async () => {
    const fixture = await seedPuzzlerAndInfluenceFixture(db);
    const sessionId = randomUUID();

    // Seed sparse v1 audio for speech, thinking, and narrator beats
    const planRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/media/plan`, {
      token: dualToken,
      sessionId,
      body: {
        momentIds: ["event-1-1:narrator", "event-2-1:thinking", "event-2-1"],
        audience: "omniscient",
        thinking: true,
        visuals: false,
        audio: true,
      },
    });
    const plan = decodeStudioMediaPlanResponse(await planRes.json());
    const enqueueRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/media/enqueue`, {
      token: dualToken,
      sessionId,
      body: {
        planHash: plan.planHash,
        requestId: `seed-v1-${randomUUID()}`,
        momentIds: ["event-1-1:narrator", "event-2-1:thinking", "event-2-1"],
        audience: "omniscient",
        thinking: true,
        visuals: false,
        audio: true,
      },
    });
    const enqueued = decodeStudioMediaEnqueueResponse(await enqueueRes.json());
    await runAudioTrack(db, mockAudioV1Provider, undefined, enqueued.audioTrackId!);

    // Inspect takes for speech (Aria), thinking (Aria), and narrator (The House)
    const speechTakesRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/audio/clips/${encodeURIComponent("event-2-1")}/takes`,
      { token: dualToken },
    );
    expect(speechTakesRes.status).toBe(200);
    const speechTakes = decodeAudioClipTakesResponse(await speechTakesRes.json());
    expect(speechTakes.speakerName).toBe("Aria");
    expect(speechTakes.acceptedText).toBe("I am putting down an honest opening signal.");
    expect(speechTakes.takes).toHaveLength(1);
    const v1SpeechVersionId = speechTakes.activeVersionId!;

    const narratorTakesRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/audio/clips/${encodeURIComponent("event-1-1:narrator")}/takes`,
      { token: dualToken },
    );
    expect(narratorTakesRes.status).toBe(200);
    const narratorTakes = decodeAudioClipTakesResponse(await narratorTakesRes.json());
    expect(narratorTakes.speakerName).toBe("The House");
    expect(narratorTakes.takes).toHaveLength(1);

    const thinkingTakesRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/audio/clips/${encodeURIComponent("event-2-1:thinking")}/takes`,
      { token: dualToken },
    );
    expect(thinkingTakesRes.status).toBe(200);
    const thinkingTakes = decodeAudioClipTakesResponse(await thinkingTakesRes.json());
    expect(thinkingTakes.speakerName).toBe("Aria");
    expect(thinkingTakes.acceptedText).toBe("Keep Bram guessing about my reserve.");

    // Queue a Gemini voice-directed retake for event-2-1 (autoActivate: false for explicit A/B audition -> activate)
    const retakeRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/audio/clips/retake`, {
      token: dualToken,
      sessionId,
      body: {
        requestId: `retake-puzzler-${randomUUID()}`,
        momentIds: ["event-2-1"],
        direction: {
          style: "hushed, measured confidence",
          vocalCuesText: "[sigh] I am putting down an honest opening signal.",
        },
        provider: "gemini",
        serviceTier: "standard",
        autoActivate: false,
      },
    });
    expect(retakeRes.status).toBe(202);
    const retakeQueued = decodeAudioClipRetakeResponse(await retakeRes.json());
    expect(retakeQueued.momentIds).toEqual(["event-2-1"]);
    expect(retakeQueued.sessionSpend?.sessionId).toBe(sessionId);

    const [retakeHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, audioRetakeHoldKey(retakeQueued.jobId)));
    expect(retakeHold?.state).toBe("held");

    // Run retake worker
    const retakeRan = await runAudioClipRetakeJob(db, {
      onlyJobId: retakeQueued.jobId,
      provider: mockAudioV2Provider,
    });
    expect(retakeRan).toBe("processed");

    const [settledRetakeHold] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, audioRetakeHoldKey(retakeQueued.jobId)));
    expect(settledRetakeHold?.state).toBe("captured");

    // Both v1 (active) and v2 (candidate) exist and are auditionable via readPublishedAudioBytes
    const afterRetakeTakes = decodeAudioClipTakesResponse(
      await (
        await apiRequest(
          `/api/admin/production/games/${fixture.puzzlerGameId}/audio/clips/${encodeURIComponent("event-2-1")}/takes`,
          { token: dualToken },
        )
      ).json(),
    );
    expect(afterRetakeTakes.takes).toHaveLength(2);
    expect(afterRetakeTakes.activeVersionId).toBe(v1SpeechVersionId);
    const v2Take = afterRetakeTakes.takes.find((t) => t.versionId !== v1SpeechVersionId)!;
    expect(v2Take.active).toBe(false);
    expect(v2Take.direction?.style).toBe("hushed, measured confidence");

    // Audition candidate v2 take directly via private audio bytes endpoint
    const v2AuditionRes = await apiRequest(v2Take.audioUrl, { token: dualToken });
    expect(v2AuditionRes.status).toBe(200);
    expect(new Uint8Array(await v2AuditionRes.arrayBuffer())).toEqual(FAKE_MP3_V2);

    // Pin-safe activate v2
    const activateRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/audio/clips/${encodeURIComponent("event-2-1")}/activate`,
      {
        token: dualToken,
        sessionId,
        body: { versionId: v2Take.versionId },
      },
    );
    expect(activateRes.status).toBe(200);
    const activated = decodeAudioClipActivateResponse(await activateRes.json());
    expect(activated.activeVersionId).toBe(v2Take.versionId);

    // Live publication now serves v2, while pinned historical v1 selection STILL resolves v1 bytes cleanly!
    const livePub = await readAudioPublication(db, fixture.puzzlerGameId, "omniscient", true, true);
    expect(livePub?.clips.find((c) => c.momentId === "event-2-1")?.versionId).toBe(v2Take.versionId);

    const pinnedV1Pub = await readAudioPublication(db, fixture.puzzlerGameId, "omniscient", true, true, [
      v1SpeechVersionId,
    ]);
    expect(pinnedV1Pub?.clips).toHaveLength(1);
    expect(pinnedV1Pub?.clips[0]?.versionId).toBe(v1SpeechVersionId);

    const v1Bytes = await readPublishedAudioBytes(db, fixture.puzzlerGameId, v1SpeechVersionId, "omniscient", true, true);
    expect(v1Bytes ? new Uint8Array(v1Bytes) : null).toEqual(FAKE_MP3_V1);
  });

  test("Task Drawer & session-spend strictly partition Puzzler vs ordinary tasks by manage_competitions and producer roles", async () => {
    const fixture = await seedPuzzlerAndInfluenceFixture(db);
    const sessionId = randomUUID();

    // Seed one Puzzler studio-export job and one Influence studio-export job
    const stubExportInput = await storeJson({
      version: 1 as const,
      workload: "studio-export" as const,
      selectionHash: `sha256:${"e".repeat(64)}`,
      files: [{ path: "manifest.json", sha256: "f".repeat(64), byteLength: 2 }],
    });
    await db.insert(schema.renderJobs).values([
      {
        gameId: fixture.puzzlerGameId,
        requestedBy: "dual-user",
        requestKey: "task-puzzler-render",
        requestHash: "a".repeat(64),
        workload: "studio-export",
        state: "queued",
        input: stubExportInput,
        rendererDigest: WORKER_DIGEST,
      },
      {
        gameId: fixture.influenceGameId,
        requestedBy: "dual-user",
        requestKey: "task-influence-render",
        requestHash: "b".repeat(64),
        workload: "studio-export",
        state: "queued",
        input: stubExportInput,
        rendererDigest: WORKER_DIGEST,
      },
    ]);

    // 1. Sysop-only is rejected on /tasks and /session-spend
    expect((await apiRequest("/api/admin/production/tasks", { token: sysopOnlyToken, sessionId })).status).toBe(403);
    expect(
      (await apiRequest(`/api/admin/production/session-spend?sessionId=${sessionId}`, { token: sysopOnlyToken })).status,
    ).toBe(403);

    // 2. Producer-only sees Influence tasks ONLY (0 Puzzler tasks)
    const prodTasksRes = await apiRequest("/api/admin/production/tasks", { token: producerOnlyToken, sessionId });
    expect(prodTasksRes.status).toBe(200);
    const prodTasks = decodeStudioTaskQueueResponse(await prodTasksRes.json());
    expect(prodTasks.tasks.map((t) => t.gameId)).toEqual([fixture.influenceGameId]);
    expect(prodTasks.sessionSpend?.sessionId).toBe(sessionId);

    // 3. manage_competitions-only sees Puzzler tasks ONLY (0 Influence tasks)
    const compTasksRes = await apiRequest("/api/admin/production/tasks", { token: compOnlyToken, sessionId });
    expect(compTasksRes.status).toBe(200);
    const compTasks = decodeStudioTaskQueueResponse(await compTasksRes.json());
    expect(compTasks.tasks.map((t) => t.gameId)).toEqual([fixture.puzzlerGameId]);
    expect(compTasks.sessionSpend?.sessionId).toBe(sessionId);

    // 4. Dual user sees BOTH, and omitting session header omits sessionSpend
    const dualTasksRes = await apiRequest("/api/admin/production/tasks", { token: dualToken });
    expect(dualTasksRes.status).toBe(200);
    const dualTasks = decodeStudioTaskQueueResponse(await dualTasksRes.json());
    expect(new Set(dualTasks.tasks.map((t) => t.gameId))).toEqual(
      new Set([fixture.puzzlerGameId, fixture.influenceGameId]),
    );
    expect(dualTasks.sessionSpend).toBeUndefined();
  });

  test("Puzzler async render_prepare admits via SQS with credit hold, materializes boardMode + range via HouseJobWorker, and releases hold on pre-claim cancel", async () => {
    const fixture = await seedPuzzlerAndInfluenceFixture(db);
    const sessionId = randomUUID();

    const sourceRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/source?audience=omniscient&thinking=on`,
      { token: compOnlyToken },
    );
    expect(sourceRes.status).toBe(200);
    const sourceBody = (await sourceRes.json()) as {
      snapshot: Record<string, unknown>;
      catalog: { moments: { id: string }[] };
    };
    const momentIds = sourceBody.catalog.moments.map((m) => m.id);
    const settings: ProductionPresentationSettings = {
      width: 720,
      height: 1280,
      fps: 30,
      reducedMotion: false,
      music: true,
      volume: 0.6,
      boardMode: "show",
      range: { fromFrame: 12, untilFrame: 180 },
      profile: { ending: "finish-score", overrides: {} },
    };
    const descriptor = await freezeProductionSelection(db, fixture.puzzlerGameId, {
      snapshot: sourceBody.snapshot,
      audience: "omniscient",
      thinking: true,
      selection: { mode: "ids", thinking: true, ids: momentIds },
      settings,
      copy: { title: "Neon Signal Cut" },
      expectedMomentIds: momentIds,
      recordings: [],
    });
    expect(descriptor.settings.boardMode).toBe("show");
    expect(descriptor.settings.range).toEqual({ fromFrame: 12, untilFrame: 180 });

    // Configure SQS async queue so render-orders takes the async durable render_prepare path
    const sentMessages: Array<{ queueUrl: string; body: string }> = [];
    process.env.HOUSE_RUNTIME_PLATFORM = "aws";
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/house-async-jobs";
    setCloudJobTransportForTests({
      async send(input) {
        sentMessages.push({ queueUrl: input.queueUrl, body: input.body });
        return { messageId: `msg-${sentMessages.length}` };
      },
    });

    // A-14: Unfunded competition-only operator MUST be rejected with 402 (never upgraded to admin_metered)
    const unfundedOrderRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/render-orders`, {
      token: compOnlyToken,
      sessionId,
      body: {
        descriptor,
        requestKey: `puzzler-async-unfunded-${randomUUID()}`,
        files: [],
      },
    });
    expect(unfundedOrderRes.status).toBe(402);
    const [unfundedAcct] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));
    expect(unfundedAcct).toBeUndefined();

    // Provision & fund comp-only-user as credit_enforced -> render order succeeds and PRESERVES credit_enforced
    await ensureCreditAccount(db, "comp-only-user", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 500_000 })
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));

    const orderRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/render-orders`, {
      token: compOnlyToken,
      sessionId,
      body: {
        descriptor,
        requestKey: `puzzler-async-${randomUUID()}`,
        files: [],
      },
    });
    expect(orderRes.status).toBe(202);
    const [acctAfterRenderOrder] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));
    expect(acctAfterRenderOrder?.billingMode).toBe("credit_enforced");

    const ordered = (await orderRes.json()) as {
      id: string;
      executionId: string;
      state: string;
      sessionSpend?: { heldMillicredits: number };
    };
    expect(ordered.state).toBe("preparing");
    expect(ordered.sessionSpend?.heldMillicredits).toBeGreaterThan(0);

    // Subsequent sparse audio request MUST still see credit_enforced (rejecting 402 when balance is 0)
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 0, purchasedMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));
    const postRenderAudioRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/audio/generate`,
      {
        token: compOnlyToken,
        sessionId,
        body: {
          requestId: `post-render-audio-${randomUUID()}`,
          coverage: "partial",
          momentIds: ["event-2-1"],
          geminiDeliveryMode: "standard",
        },
      },
    );
    expect(postRenderAudioRes.status).toBe(402);
    const [acctAfterPostAudio] = await db
      .select()
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));
    expect(acctAfterPostAudio?.billingMode).toBe("credit_enforced");

    // Verify SQS received render_prepare
    await new Promise((resolve) => setTimeout(resolve, 20));
    const prepEnvelope = sentMessages
      .map((m) => parseAsyncJobEnvelope(m.body))
      .find((e) => e?.kind === "render_prepare" && e.targetId === ordered.id);
    expect(prepEnvelope).toBeTruthy();

    // Execute HouseJobWorker render_prepare -> transitions to queued and dispatches render_dispatch
    await executeAsyncJob(db, prepEnvelope!);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const [preparedRow] = await db
      .select()
      .from(schema.renderJobs)
      .where(eq(schema.renderJobs.id, ordered.id));
    expect(preparedRow?.state).toBe("queued");
    expect(preparedRow?.input).toBeTruthy();
    const preparedInput = await readJson(preparedRow!.input!);
    expect(preparedInput.workload).toBe("studio-export");
    expect("preparation" in preparedInput && preparedInput.preparation.descriptor.settings.boardMode).toBe("show");
    expect("preparation" in preparedInput && preparedInput.preparation.descriptor.settings.range).toEqual({
      fromFrame: 12,
      untilFrame: 180,
    });
    expect(
      sentMessages
        .map((m) => parseAsyncJobEnvelope(m.body))
        .some((e) => e?.kind === "render_dispatch" && e.targetId === ordered.id),
    ).toBe(true);

    // Cancel pre-claim -> releases credit hold back to 0 pending
    const cancelRes = await apiRequest(`/api/admin/renders/${ordered.id}/cancel`, {
      method: "POST",
      token: compOnlyToken,
    });
    expect(cancelRes.status).toBe(200);
    const [holdAfterCancel] = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.idempotencyKey, renderJobHoldKey(ordered.id, ordered.executionId)));
    expect(holdAfterCancel?.state).toBe("released");

    const spendAfterCancel = await readStudioSessionSpend(db, "comp-only-user", sessionId);
    expect(spendAfterCancel.heldMillicredits).toBe(0);
  });

  test("PR #583 Security: legacy POST .../renders and POST /api/admin/renders/:id/queue enforce credit holds for manage_competitions-only Puzzler operators", async () => {
    const fixture = await seedPuzzlerAndInfluenceFixture(db);
    const sessionId = randomUUID();

    const sourceRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/source?audience=omniscient&thinking=on`,
      { token: compOnlyToken },
    );
    expect(sourceRes.status).toBe(200);
    const sourceBody = (await sourceRes.json()) as {
      snapshot: Record<string, unknown>;
      catalog: { moments: { id: string }[] };
    };
    const momentIds = sourceBody.catalog.moments.map((m) => m.id);
    const descriptor = await freezeProductionSelection(db, fixture.puzzlerGameId, {
      snapshot: sourceBody.snapshot,
      audience: "omniscient",
      thinking: true,
      selection: { mode: "ids", thinking: true, ids: momentIds },
      settings: {
        width: 720,
        height: 1280,
        fps: 30,
        reducedMotion: false,
        music: true,
        volume: 0.6,
        boardMode: "show",
        profile: { ending: "finish-score", overrides: {} },
      },
      copy: { title: "Legacy Prepared Render Cut" },
      expectedMomentIds: momentIds,
      recordings: [],
    });
    const preparedInput = {
      version: 1,
      workload: "studio-export",
      selectionHash: descriptor.hash,
      files: [{ path: "manifest.json", sha256: "d".repeat(64), byteLength: 2 }],
    };
    setRenderObjectStorageForTests({
      upload: async () => ({ url: "https://storage.example.test/upload", headers: {} }),
      download: async () => "https://storage.example.test/download",
      verify: async () => {},
    });
    try {

    // 1. Zero-balance manage_competitions-only user MUST receive 402 with zero DB rows created.
    const unfundedRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/renders`, {
      token: compOnlyToken,
      sessionId,
      body: {
        descriptor,
        input: preparedInput,
        requestKey: `puzzler-legacy-unfunded-${randomUUID()}`,
      },
    });
    expect(unfundedRes.status).toBe(402);
    expect(
      await db.select().from(schema.renderJobs).where(eq(schema.renderJobs.gameId, fixture.puzzlerGameId)),
    ).toHaveLength(0);
    expect(
      await db.select().from(schema.creditAccounts).where(eq(schema.creditAccounts.userId, "comp-only-user")),
    ).toHaveLength(0);

    // 2. Paused credit_enforced user (even with generous balance) MUST receive 403 with zero DB rows created.
    await ensureCreditAccount(db, "comp-only-user", { isProducer: false });
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 500_000, paused: true })
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));
    const pausedRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/renders`, {
      token: compOnlyToken,
      sessionId,
      body: {
        descriptor,
        input: preparedInput,
        requestKey: `puzzler-legacy-paused-${randomUUID()}`,
      },
    });
    expect(pausedRes.status).toBe(403);
    expect(
      await db.select().from(schema.renderJobs).where(eq(schema.renderJobs.gameId, fixture.puzzlerGameId)),
    ).toHaveLength(0);

    // 3. Unpaused funded user reserves a render_export credit hold atomically on POST .../renders,
    //    replays idempotently without double holding, and queues cleanly.
    await db
      .update(schema.creditAccounts)
      .set({ paused: false })
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));
    const fundedKey = `puzzler-legacy-funded-${randomUUID()}`;
    const fundedRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/renders`, {
      token: compOnlyToken,
      sessionId,
      body: { descriptor, input: preparedInput, requestKey: fundedKey },
    });
    expect(fundedRes.status).toBe(202);
    const created = (await fundedRes.json()) as { id: string; executionId: string; state: string };
    expect(created.state).toBe("uploading_inputs");

    const holdsAfterCreate = await db
      .select()
      .from(schema.creditHolds)
      .where(eq(schema.creditHolds.targetId, created.id));
    expect(holdsAfterCreate).toHaveLength(1);
    expect(holdsAfterCreate[0]?.state).toBe("held");
    expect(holdsAfterCreate[0]?.operationKind).toBe("render_export");
    expect(holdsAfterCreate[0]?.heldMillicredits).toBeGreaterThan(0);

    const replayRes = await apiRequest(`/api/admin/production/games/${fixture.puzzlerGameId}/renders`, {
      token: compOnlyToken,
      sessionId,
      body: { descriptor, input: preparedInput, requestKey: fundedKey },
    });
    expect(replayRes.status).toBe(202);
    expect(((await replayRes.json()) as { id: string }).id).toBe(created.id);

    const queueRes = await apiRequest(`/api/admin/renders/${created.id}/queue`, {
      method: "POST",
      token: compOnlyToken,
      sessionId,
    });
    expect(queueRes.status).toBe(200);
    expect(((await queueRes.json()) as { state: string }).state).toBe("queued");

    // 4. Defense-in-depth: an unheld legacy uploading_inputs job cannot be queued when balance is 0.
    const unheldLegacy = await createRenderJob(db, {
      gameId: fixture.puzzlerGameId,
      userId: "comp-only-user",
      requestKey: `puzzler-unheld-legacy-${randomUUID()}`,
      input: preparedInput,
      rendererDigest: WORKER_DIGEST,
    });
    await db
      .update(schema.creditAccounts)
      .set({ grantMillicredits: 0, purchasedMillicredits: 0 })
      .where(eq(schema.creditAccounts.userId, "comp-only-user"));
    const blockedQueueRes = await apiRequest(`/api/admin/renders/${unheldLegacy.id}/queue`, {
      method: "POST",
      token: compOnlyToken,
      sessionId,
    });
    expect(blockedQueueRes.status).toBe(402);
    const [stillUploading] = await db
      .select()
      .from(schema.renderJobs)
      .where(eq(schema.renderJobs.id, unheldLegacy.id));
    expect(stillUploading?.state).toBe("uploading_inputs");
    } finally {
      setRenderObjectStorageForTests(undefined);
    }
  });

  test("PR #583 R3 Finding 4: pinned Puzzler source and media reads resolve by immutable sourceDigest after publishing newer presenter revisions", async () => {
    const fixture = await seedPuzzlerAndInfluenceFixture(db);
    const [match] = await db
      .select()
      .from(schema.puzzlerMatches)
      .where(eq(schema.puzzlerMatches.gameId, fixture.puzzlerGameId));
    expect(match).toBeDefined();

    // 1. Read unpinned source while `original` is published and retain its snapshot + room URL.
    const origRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/source?audience=omniscient&thinking=on`,
      { token: compOnlyToken },
    );
    expect(origRes.status).toBe(200);
    const origBody = (await origRes.json()) as {
      snapshot: { sourceDigest: string; sourceHash: string };
      puzzlerSource: PuzzlerSceneSource;
    };
    const origAssetUrl = origBody.puzzlerSource.assets.find((a) => a.id === "main_arena")?.url;
    expect(origAssetUrl).toBeTruthy();

    const audienceKey = canonicalDigest({ kind: "combined" });
    await db
      .insert(schema.competitionRuntimeArtifacts)
      .values({
        digest: RENDERER_DIGEST,
        kind: "renderer",
        platform: "node",
        body: await storeBinary(Buffer.from("// test renderer runtime")),
      })
      .onConflictDoNothing();
    const seedPublishedRevision = async (revision: number, generation: number, title: string) => {
      const presenterBytes = Buffer.from(`// presenter rev ${revision}`);
      const presenterDigest = byteDigest(presenterBytes);
      await db.insert(schema.puzzlerVersionPresenters).values({
        versionDigest: fixture.versionDigest,
        revision,
        label: `Presentation edit ${revision}`,
        actorId: "dual-user",
        rendererDigest: RENDERER_DIGEST,
        presenterDigest,
        authoring: await storeJson({ file: { path: `present-r${revision}.ts`, content: `// rev ${revision}` }, parentRevision: "original" }),
        presenter: await storeBinary(presenterBytes),
      });
      const updatedMoments = origBody.puzzlerSource.moments.map((m, idx) =>
        idx === 0 ? { ...m, scene: { ...m.scene, title } } : m,
      );
      const rawAssets = origBody.puzzlerSource.assets.map((a) => ({
        ...a,
        url: `/api/puzzler/${encodeURIComponent(fixture.puzzlerGameId)}/assets/${encodeURIComponent(a.id)}?audience=combined`,
      }));
      const identity = {
        gameId: fixture.puzzlerGameId,
        versionDigest: fixture.versionDigest,
        rendererDigest: RENDERER_DIGEST,
        audience: { kind: "combined" as const },
        seats: origBody.puzzlerSource.seats,
        moments: updatedMoments,
        assets: rawAssets,
      };
      const sourceDigest = canonicalDigest(identity);
      const cached: PuzzlerSceneSource = { ...identity, sourceDigest, status: "completed" };
      await db.insert(schema.puzzlerPresenterSources).values({
        gameId: fixture.puzzlerGameId,
        versionDigest: fixture.versionDigest,
        revision,
        audienceKey,
        sourceHead: match!.head,
        sourceHeadHash: match!.headHash,
        sourceDigest,
        body: await storeJson(cached),
      });
      await db.insert(schema.puzzlerVersionPublications).values({
        versionDigest: fixture.versionDigest,
        generation,
        revision,
        actorId: "dual-user",
      });
      return { sourceDigest };
    };

    // 2. Publish revision r1 -> unpinned reads advance to r1, while original pinned source + media STILL succeed.
    const r1 = await seedPublishedRevision(1, 1, "Neon Signal Auction (Rev 1)");
    expect(r1.sourceDigest).not.toBe(origBody.snapshot.sourceDigest);

    const r1UnpinnedRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/source?audience=omniscient&thinking=on`,
      { token: compOnlyToken },
    );
    expect(r1UnpinnedRes.status).toBe(200);
    const r1Body = (await r1UnpinnedRes.json()) as {
      snapshot: { sourceDigest: string; sourceHash: string };
      puzzlerSource: PuzzlerSceneSource;
    };
    expect(r1Body.snapshot.sourceDigest).toBe(r1.sourceDigest);
    const r1AssetUrl = r1Body.puzzlerSource.assets.find((a) => a.id === "main_arena")?.url;
    expect(r1AssetUrl).toBeTruthy();

    const origPinnedRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/source?audience=omniscient&thinking=on&snapshot=${encodeURIComponent(JSON.stringify(origBody.snapshot))}`,
      { token: compOnlyToken },
    );
    expect(origPinnedRes.status).toBe(200);
    const origPinnedBody = (await origPinnedRes.json()) as { snapshot: { sourceDigest: string } };
    expect(origPinnedBody.snapshot.sourceDigest).toBe(origBody.snapshot.sourceDigest);

    const origMediaRes = await apiRequest(origAssetUrl!, { token: compOnlyToken });
    expect(origMediaRes.status).toBe(200);
    expect(new Uint8Array(await origMediaRes.arrayBuffer())).toEqual(new Uint8Array(PNG_PIXEL));

    // 3. Publish revision r2 -> unpinned reads advance to r2, while pinned r1 source + media STILL succeed.
    const r2 = await seedPublishedRevision(2, 2, "Neon Signal Auction (Rev 2)");
    expect(r2.sourceDigest).not.toBe(r1.sourceDigest);

    const r1PinnedRes = await apiRequest(
      `/api/admin/production/games/${fixture.puzzlerGameId}/source?audience=omniscient&thinking=on&snapshot=${encodeURIComponent(JSON.stringify(r1Body.snapshot))}`,
      { token: compOnlyToken },
    );
    expect(r1PinnedRes.status).toBe(200);
    expect(((await r1PinnedRes.json()) as { snapshot: { sourceDigest: string } }).snapshot.sourceDigest).toBe(r1.sourceDigest);

    const r1MediaRes = await apiRequest(r1AssetUrl!, { token: compOnlyToken });
    expect(r1MediaRes.status).toBe(200);
    expect(new Uint8Array(await r1MediaRes.arrayBuffer())).toEqual(new Uint8Array(PNG_PIXEL));
  });
});
