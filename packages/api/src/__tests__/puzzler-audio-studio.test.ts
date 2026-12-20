import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import sharp from "sharp";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { createDirector } from "@influence/engine/competitions/communication";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import type { CompetitionManifest } from "@influence/engine/competitions/manifest";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import type { ProductionPresentationSettings } from "@influence/engine/production-moments/settings";
import type { RenderExecution } from "@influence/engine/render-execution-config";
import { HOUSE_VOICE, type VoiceAssignment } from "@influence/engine/voice-catalog";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createAudioRoutes } from "../routes/audio.js";
import { createPuzzlerRoutes } from "../routes/puzzler.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createRenderJobRoutes } from "../routes/render-jobs.js";
import { readAudioSource } from "../services/audio-source.js";
import { previewGameVoices } from "../services/audio-voices.js";
import { previewAudioTrack, queueAudioBackfill, runAudioTrack } from "../services/audio-tracks.js";
import { readAudioPublication } from "../services/audio-publication.js";
import { parseProductionLibraryQuery, readProductionLibrary } from "../services/production-library.js";
import { freezeProductionSelection, validateProductionSelection } from "../services/production-export-selection.js";
import { orderProductionRender, readProductionRenderMedia } from "../services/production-render-order.js";
import { createRenderJob, renderJob } from "../services/render-jobs.js";
import { renderJobHoldKey, reserveCreditHold } from "../services/credit-metering.js";
import { readRenderMonitor, parseRenderMonitorQuery } from "../services/render-job-monitor.js";
import { storeBinary, storeFields, storeJson, storeText, setPayloadObjectStoreForTests } from "../services/payload-storage.js";
import { sha256StableJson } from "../services/stable-hash.js";
import type { PuzzlerSceneSource } from "../services/puzzler/scene-source.js";
import { ProductionGameMcpReadModel } from "../game-mcp/read-model.js";
import { ProductionGameMcpJsonRpcServer } from "../game-mcp/server.js";
import { executeProductionMedia } from "../game-mcp/production-media-contracts.js";
import { readProductionRender } from "../game-mcp/render-contracts.js";
import { productionEditorial } from "../services/production-editorial.js";
import {
  decodePuzzlerProductionSnapshot,
  PuzzlerProductionSourceError,
  readPuzzlerProductionMedia,
  readPuzzlerProductionSource,
} from "../services/puzzler/production-source.js";
import { resolvePuzzlerAssetsForCutoff } from "../services/puzzler/presentation-assets.js";
import { validateEditorialInput } from "../game-mcp/production-editorial-contracts.js";
import { visualImageJournal } from "../services/visual-render-journal.js";
import { LegacyPuzzlerRetireError, retireLegacyPuzzlerMatches } from "../services/puzzler/retire-legacy.js";
import { parseRetireLegacyPuzzlerArgs } from "../scripts/retire-legacy-puzzler.js";
import {
  generateBuildRoomBackgrounds,
  RoomBuildLeaseLostError,
} from "../services/competitions/authoring/room-generator.js";
import type { CompetitionDesign } from "../services/competitions/authoring/types.js";
import { competitionRepositoryRoot } from "../services/competitions/portable-jobs.js";
import type { GameMcpAuthContext } from "../game-mcp/auth.js";
import type { GameMcpEligibilitySnapshot } from "../game-mcp/tool-authorization.js";
import { insertGame, insertOwner } from "./durable-run-test-utils.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { MemoryPayloadStore, testPayloadStore } from "./payload-test-store.js";
import { setupTestDB } from "./test-utils.js";

const PNG_PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64",
);
const FAKE_MP3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb, 0x90, 0x64]);
const WORKER_DIGEST = `sha256:${"a".repeat(64)}` as const;
const RENDERER_DIGEST: `sha256:${string}` = `sha256:${"b".repeat(64)}`;
const REQUEST_DIGEST: `sha256:${string}` = `sha256:${"c".repeat(64)}`;

const originalEnv = {
  JWT_SECRET: process.env.JWT_SECRET,
  RENDER_JOB_SECRET: process.env.RENDER_JOB_SECRET,
  RENDER_JOB_WORKER_DIGEST: process.env.RENDER_JOB_WORKER_DIGEST,
  RENDER_OBJECT_BUCKET: process.env.RENDER_OBJECT_BUCKET,
  RENDER_EXECUTION_MODE: process.env.RENDER_EXECUTION_MODE,
};

const batchExecution: RenderExecution = {
  environment: "staging",
  mode: "remote",
  network: "direct",
  configDigest: WORKER_DIGEST,
  targets: { trailer: "aws-batch", "studio-export": "aws-batch" },
};

let db: DrizzleDB;
let activePayloadStore: MemoryPayloadStore;
let app: Hono<AuthEnv>;
let producerToken: string;
let producerOnlyToken: string;
let compOpToken: string;
let regularToken: string;

const baseSettings: ProductionPresentationSettings = {
  width: 720,
  height: 1280,
  fps: 30,
  reducedMotion: false,
  music: true,
  volume: 0.75,
  boardMode: "show",
  profile: { ending: "finish-score", overrides: {} },
};

const customP1Voice: VoiceAssignment = {
  provider: "xai",
  voiceId: "ara",
  catalogVersion: "v1",
  assignmentVersion: 1,
  seedIdentity: "agent-p1",
  origin: "selected",
};

interface SeededPuzzlerFixture {
  gameId: string;
  influenceGameId: string;
  versionDigest: string;
  competitionId: string;
  combinedSource: PuzzlerSceneSource;
  publicSource: PuzzlerSceneSource;
}

async function seedPuzzlerMatchFixture(dbConn: DrizzleDB): Promise<SeededPuzzlerFixture> {
  const competitionId = `comp-${randomUUID().slice(0, 8)}`;
  const gameId = `puzzler-${randomUUID().slice(0, 8)}`;
  const influenceGameId = await insertGame(dbConn, {
    id: `influence-${randomUUID().slice(0, 8)}`,
    status: "completed",
  });
  await dbConn
    .update(schema.games)
    .set({ config: JSON.stringify({ visibility: "public" }) })
    .where(eq(schema.games.id, influenceGameId));

  await dbConn.insert(schema.agentProfiles).values([
    {
      id: "agent-p1",
      userId: "producer-user",
      name: "Aria",
      gender: "female",
      backstory: "Analytical bidder",
      personality: "Measured",
    },
    {
      id: "agent-p2",
      userId: "producer-user",
      name: "Bram",
      gender: "male",
      backstory: "Aggressive negotiator",
      personality: "Direct",
    },
  ]);

  await dbConn.insert(schema.agentVoices).values({
    agentProfileId: "agent-p1",
    assignment: customP1Voice,
  });

  const roomSha = byteDigest(PNG_PIXEL);
  const emptySchema = { type: "object", additionalProperties: false, properties: {}, required: [] };
  const emptyContract = { inputSchema: emptySchema, outputSchema: emptySchema };
  const manifest: CompetitionManifest = {
    protocolVersion: 1,
    sdkVersion: "3",
    packageId: competitionId,
    title: "Signal Auction",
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
          provenance: { kind: "generated", jobId: "job-room-1", requestDigest: REQUEST_DIGEST },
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
    ownerId: "producer-user",
    slug: `signal-auction-${competitionId}`,
    title: manifest.title,
    specification: await storeText("Signal Auction spec"),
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
    id: gameId,
    slug: `slug-${gameId}`,
    gameKind: "puzzler",
    status: "completed",
    hiddenAt: new Date().toISOString(),
    config: JSON.stringify({
      visibility: "unlisted",
      versionDigest,
      puzzlerSdk: 3,
      executionPolicy: "models",
    }),
    createdById: "producer-user",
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
      { id: "p1", name: "Aria", agentProfileId: "agent-p1", ownerId: "producer-user", model: "openai:gpt-5.4" },
      { id: "p2", name: "Bram", agentProfileId: "agent-p2", ownerId: "producer-user", model: "openai:gpt-5.4" },
    ],
  };
  const commissionHash = canonicalDigest(inputBody.initialize.commission);
  const inputRef = await storeJson(inputBody);
  const checkpointBody = {
    rule: { roster: ["p1", "p2"], commission: inputBody.initialize.commission },
    director: createDirector(["p1", "p2"]),
  };
  const checkpointRef = await storeJson(checkpointBody);
  const checkpointHash = canonicalDigest(checkpointBody);
  const initBody = { kind: "initialized" as const };
  const resultBody = { kind: "result" as const };
  const event5PriorHash = canonicalDigest({ gameId, seq: 4 });
  const headHash = canonicalDigest({ sequence: 5, priorHash: event5PriorHash, body: resultBody, checkpointHash });

  await dbConn.insert(schema.puzzlerMatches).values({
    gameId,
    versionDigest,
    requestId: `req-${gameId}`,
    requestHash: canonicalDigest({ versionDigest, input: inputBody }),
    ownerId: "producer-user",
    head: 5,
    headHash,
    commissionHash,
    status: "completed",
    input: inputRef,
    checkpoint: checkpointRef,
  });

  await dbConn.insert(schema.puzzlerSeats).values([
    {
      gameId,
      seatId: "p1",
      ordinal: 0,
      agentProfileId: "agent-p1",
      ownerId: "producer-user",
      frozen: await storeJson({ id: "p1", name: "Aria", agentProfileId: "agent-p1" }),
    },
    {
      gameId,
      seatId: "p2",
      ordinal: 1,
      agentProfileId: "agent-p2",
      ownerId: "producer-user",
      frozen: await storeJson({ id: "p2", name: "Bram", agentProfileId: "agent-p2" }),
    },
  ]);

  const eventBody = await storeJson(initBody);
  const resultEventBody = await storeJson(resultBody);
  await dbConn.insert(schema.puzzlerEvents).values([
    { gameId, sequence: 1, priorHash: "genesis", eventHash: canonicalDigest({ sequence: 1, priorHash: "genesis", body: initBody, checkpointHash }), kind: "initialized", body: eventBody, checkpoint: checkpointRef },
    { gameId, sequence: 5, priorHash: event5PriorHash, eventHash: headHash, kind: "result", body: resultEventBody, checkpoint: checkpointRef },
  ]);

  await dbConn.insert(schema.puzzlerTurns).values({
    gameId,
    slot: "slot-1",
    baseHead: 1,
    inputHash: canonicalDigest({ slot: 1 }),
    status: "accepted",
    plan: await storeJson({ actorId: "p1" }),
    evidence: await storeJson({ candidate: {}, inputHash: "x", thinking: "I will pretend to cooperate." }),
    receipt: eventBody,
  });

  await dbConn.insert(schema.puzzlerQueries).values({
    gameId,
    slot: "slot-1",
    ordinal: 1,
    inputHash: canonicalDigest({ q: 1 }),
    receipt: await storeJson({ result: "ok" }),
  });

  await dbConn.insert(schema.puzzlerResults).values({
    gameId,
    commissionHash,
    sourceHead: 5,
    body: await storeJson({ kind: "result", result: { orderedPlayerIds: ["p1", "p2"] } }),
  });

  await dbConn.insert(schema.puzzlerResultMembers).values([
    { gameId, seatId: "p1", rank: 1 },
    { gameId, seatId: "p2", rank: 2 },
  ]);

  await dbConn.insert(schema.puzzlerFailures).values({
    id: `fail-${gameId}`,
    gameId,
    ownerEpoch: "epoch-1",
    sourceHead: 1,
    evidence: await storeJson({ note: "transient" }),
  });

  await dbConn.insert(schema.puzzlerReplayJobs).values({
    id: `rjob-${gameId}`,
    gameId,
    versionDigest,
    head: 5,
    headHash,
    audience: "combined",
    stage: "ready",
  });

  const seats = [
    { id: "p1", name: "Aria", avatarUrl: null, fullBodyReferenceUrl: null, portraitCrop: null, headPosition: null },
    { id: "p2", name: "Bram", avatarUrl: null, fullBodyReferenceUrl: null, portraitCrop: null, headPosition: null },
  ];

  const rulesMoment: SceneMoment = {
    id: "event-1-1",
    ordinal: 1,
    scene: {
      kind: "rules",
      title: "Signal Auction",
      backgroundAssetId: "main_arena",
      rules: ["Bid secretly.", "Highest bid wins."],
    },
  };

  const publicLobbyMoment: SceneMoment = {
    id: "event-2-1",
    ordinal: 2,
    scene: { kind: "conversation", title: "Opening Salon", backgroundAssetId: "main_arena" },
    speech: {
      speakerId: "p1",
      previousSpeakerId: null,
      channelKind: "lobby",
      participants: ["p1", "p2"],
      text: "Let us share information fairly.",
      addressedPlayerId: "p2",
      replyToPlayerId: null,
    },
  };

  const combinedLobbyMoment: SceneMoment = {
    ...publicLobbyMoment,
    thinking: {
      actorId: "p1",
      text: "I will pretend to cooperate while holding my reserve.",
    },
  };

  const privateWhisperMoment: SceneMoment = {
    id: "event-3-1",
    ordinal: 3,
    scene: { kind: "conversation", title: "Side Whisper", backgroundAssetId: "main_arena" },
    speech: {
      speakerId: "p2",
      previousSpeakerId: null,
      channelKind: "whisper",
      participants: ["p1", "p2"],
      text: "Secret alliance between us.",
      addressedPlayerId: "p1",
      replyToPlayerId: null,
    },
    thinking: {
      actorId: "p2",
      text: "Need Aria on my side before bidding.",
    },
  };

  const publicPlayMoment: SceneMoment = {
    id: "event-4-1",
    ordinal: 4,
    scene: {
      kind: "play",
      title: "Auction Round",
      action: "bid",
      actorId: "p1",
      text: "Aria places a decisive bid of 40.",
      backgroundAssetId: "main_arena",
    },
  };

  const combinedPlayMoment: SceneMoment = {
    ...publicPlayMoment,
    thinking: {
      actorId: "p1",
      text: "40 beats Bram's likely 35.",
    },
  };

  const resultsMoment: SceneMoment = {
    id: "event-5-1",
    ordinal: 5,
    scene: { kind: "results", title: "Final Standings", backgroundAssetId: "main_arena" },
    result: {
      orderedPlayerIds: ["p1", "p2"],
      outcome: { kind: "ranking", orderedPlayerIds: ["p1", "p2"] },
    },
  };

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
        provenance: { kind: "generated" as const, jobId: "job-room-1", requestDigest: REQUEST_DIGEST },
        url: `/api/puzzler/${encodeURIComponent(gameId)}/assets/main_arena?audience=${audience.kind}`,
      },
    ];
    const identity = {
      gameId,
      versionDigest,
      rendererDigest: RENDERER_DIGEST,
      audience,
      seats,
      moments,
      assets,
    };
    return {
      ...identity,
      status: "completed",
      sourceDigest: canonicalDigest(identity),
    };
  };

  const combinedSource = buildCachedSource({ kind: "combined" }, [
    rulesMoment,
    combinedLobbyMoment,
    privateWhisperMoment,
    combinedPlayMoment,
    resultsMoment,
  ]);
  const publicSource = buildCachedSource({ kind: "public" }, [
    rulesMoment,
    publicLobbyMoment,
    { ...publicPlayMoment, ordinal: 3 },
    { ...resultsMoment, ordinal: 4 },
  ]);

  await dbConn.insert(schema.puzzlerPresentationSources).values([
    {
      gameId,
      versionDigest,
      audienceKey: canonicalDigest({ kind: "combined" }),
      sourceHead: 5,
      sourceHeadHash: headHash,
      sourceDigest: combinedSource.sourceDigest,
      body: await storeJson(combinedSource),
    },
    {
      gameId,
      versionDigest,
      audienceKey: canonicalDigest({ kind: "public" }),
      sourceHead: 5,
      sourceHeadHash: headHash,
      sourceDigest: publicSource.sourceDigest,
      body: await storeJson(publicSource),
    },
  ]);

  return { gameId, influenceGameId, versionDigest, competitionId, combinedSource, publicSource };
}

beforeEach(async () => {
  db = await setupTestDB();
  activePayloadStore = new MemoryPayloadStore();
  setPayloadObjectStoreForTests(activePayloadStore);
  process.env.JWT_SECRET = "puzzler-audio-studio-test-secret";
  process.env.RENDER_JOB_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.RENDER_JOB_WORKER_DIGEST = WORKER_DIGEST;

  await db.insert(schema.users).values([
    { id: "producer-user", displayName: "Producer + Competition Op" },
    { id: "producer-only", displayName: "Producer Only" },
    { id: "competition-op", displayName: "Competition Operator" },
    { id: "regular-user", displayName: "Regular Viewer" },
  ]);
  await grantTestAuthority(db, "producer-user", [], "producer");
  await grantTestAuthority(db, "producer-user", ["manage_competitions"], "competition-operator");
  await grantTestAuthority(db, "producer-only", [], "producer");
  await grantTestAuthority(db, "competition-op", ["manage_competitions"], "competition-operator");

  producerToken = await createSessionToken("producer-user", { roles: ["producer"], permissions: ["manage_competitions"] });
  producerOnlyToken = await createSessionToken("producer-only", { roles: ["producer"], permissions: [] });
  compOpToken = await createSessionToken("competition-op", { roles: [], permissions: ["manage_competitions"] });
  regularToken = await createSessionToken("regular-user", { roles: [], permissions: [] });

  app = new Hono<AuthEnv>();
  app.route("/", createAudioRoutes(db));
  app.route("/", createProductionStudioRoutes(db, { execution: batchExecution }));
  app.route("/", createRenderJobRoutes(db, { execution: batchExecution }));
});

afterEach(() => {
  setPayloadObjectStoreForTests(testPayloadStore);
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Puzzler House TTS pipeline, Production Studio, Studio MCP & cleanup", () => {
  test("readAudioSource emits speech, thinking (excluded in public), and narrator clips; public /api/games/:id/audio fails closed", async () => {
    const fixture = await seedPuzzlerMatchFixture(db);

    const voices = await previewGameVoices(db, fixture.gameId);
    expect(voices.house).toEqual(HOUSE_VOICE);
    expect(voices.p1).toEqual(customP1Voice);
    expect(voices.p2).toBeDefined();

    const source = await readAudioSource(db, fixture.gameId);
    expect(source.throughEventSequence).toBe(5);
    expect(source.lines.map((line) => line.momentId)).toEqual([
      "event-1-1:narrator",
      "event-2-1:thinking",
      "event-2-1",
      "event-3-1:thinking",
      "event-3-1",
      "event-4-1:thinking",
      "event-4-1:narrator",
      "event-5-1:narrator",
    ]);

    const byId = new Map(source.lines.map((line) => [line.momentId, line]));
    // Rules narrator
    expect(byId.get("event-1-1:narrator")?.speakerId).toBeNull();
    expect(byId.get("event-1-1:narrator")?.audiences).toEqual(["public", "omniscient"]);
    expect(byId.get("event-1-1:narrator")?.text).toContain("Bid secretly.");

    // Lobby conversation thinking (strictly omniscient only) & speech (public + omniscient)
    expect(byId.get("event-2-1:thinking")?.speakerId).toBe("p1");
    expect(byId.get("event-2-1:thinking")?.context).toBe("thinking");
    expect(byId.get("event-2-1:thinking")?.audiences).toEqual(["omniscient"]);
    expect(byId.get("event-2-1")?.speakerId).toBe("p1");
    expect(byId.get("event-2-1")?.context).toBe("speech");
    expect(byId.get("event-2-1")?.audiences).toEqual(["public", "omniscient"]);

    // Private whisper thinking & speech (both strictly omniscient only)
    expect(byId.get("event-3-1:thinking")?.audiences).toEqual(["omniscient"]);
    expect(byId.get("event-3-1")?.audiences).toEqual(["omniscient"]);

    // Actor-owned play thinking & House narrator play summary
    expect(byId.get("event-4-1:thinking")?.speakerId).toBe("p1");
    expect(byId.get("event-4-1:thinking")?.context).toBe("thinking");
    expect(byId.get("event-4-1:thinking")?.audiences).toEqual(["omniscient"]);
    expect(byId.get("event-4-1:narrator")?.speakerId).toBeNull();
    expect(byId.get("event-4-1:narrator")?.text).toBe("Aria places a decisive bid of 40.");
    expect(byId.get("event-4-1:narrator")?.audiences).toEqual(["public", "omniscient"]);

    // Results narrator announcement
    expect(byId.get("event-5-1:narrator")?.speakerId).toBeNull();
    expect(byId.get("event-5-1:narrator")?.text).toContain("Aria");
    expect(byId.get("event-5-1:narrator")?.text).toContain("Bram");
    expect(byId.get("event-5-1:narrator")?.audiences).toEqual(["public", "omniscient"]);

    // Run full TTS backfill track with deterministic provider double
    const preview = await previewAudioTrack(db, fixture.gameId);
    const trackId = await queueAudioBackfill(db, fixture.gameId, "producer-user", preview.previewHash);
    const ran = await runAudioTrack(
      db,
      async (recipe) => ({
        bytes: FAKE_MP3,
        durationMs: 1_500 + recipe.text.length * 10,
        evidence: { provider: "test-double", momentId: recipe.momentId },
      }),
      undefined,
      trackId,
    );
    expect(ran).toBe(true);

    // Publication filtering checks
    const omniWithThinking = await readAudioPublication(db, fixture.gameId, "omniscient", true, true);
    expect(omniWithThinking?.clips.map((c) => c.momentId)).toEqual([
      "event-1-1:narrator",
      "event-2-1:thinking",
      "event-2-1",
      "event-3-1:thinking",
      "event-3-1",
      "event-4-1:thinking",
      "event-4-1:narrator",
      "event-5-1:narrator",
    ]);

    const omniNoThinking = await readAudioPublication(db, fixture.gameId, "omniscient", false, true);
    expect(omniNoThinking?.clips.map((c) => c.momentId)).toEqual([
      "event-1-1:narrator",
      "event-2-1",
      "event-3-1",
      "event-4-1:narrator",
      "event-5-1:narrator",
    ]);

    const publicNoThinking = await readAudioPublication(db, fixture.gameId, "public", false, true);
    expect(publicNoThinking?.clips.map((c) => c.momentId)).toEqual([
      "event-1-1:narrator",
      "event-2-1",
      "event-4-1:narrator",
      "event-5-1:narrator",
    ]);

    // Public audience with thinking=true is rejected; unauthenticated/public producer=false is rejected
    expect(await readAudioPublication(db, fixture.gameId, "public", true, true)).toBeNull();
    expect(await readAudioPublication(db, fixture.gameId, "public", false, false)).toBeNull();
    expect(await readAudioPublication(db, fixture.gameId, "omniscient", false, false)).toBeNull();

    const sampleVersionId = omniWithThinking!.clips[0]!.versionId;

    // Public unauthenticated /api/games/:id/audio* MUST fail closed with 404 for Puzzler
    expect((await app.request(`/api/games/${fixture.gameId}/audio?audience=public&thinking=off`)).status).toBe(404);
    expect((await app.request(`/api/games/${fixture.gameId}/audio?audience=omniscient&thinking=on`)).status).toBe(404);
    expect((await app.request(`/api/games/${fixture.gameId}/audio/${sampleVersionId}?audience=public&thinking=off`)).status).toBe(404);

    // Regular authenticated user AND Producer-only user (without manage_competitions) get 403 on Studio audio routes for Puzzler
    for (const deniedToken of [regularToken, producerOnlyToken]) {
      const deniedRes = await app.request(`/api/admin/production/games/${fixture.gameId}/audio/manifest?audience=omniscient&thinking=on`, {
        headers: { Authorization: `Bearer ${deniedToken}` },
      });
      expect(deniedRes.status).toBe(403);
    }

    // Authorized producer+manage_competitions & manage_competitions-only operator succeed on Studio audio routes
    for (const authToken of [producerToken, compOpToken]) {
      const manifestRes = await app.request(`/api/admin/production/games/${fixture.gameId}/audio/manifest?audience=omniscient&thinking=on`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      expect(manifestRes.status).toBe(200);
      const manifestBody = (await manifestRes.json()) as { clips: { versionId: string }[] };
      expect(manifestBody.clips.length).toBe(8);

      const bytesRes = await app.request(`/api/admin/production/games/${fixture.gameId}/audio/${sampleVersionId}?audience=omniscient&thinking=on`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      expect(bytesRes.status).toBe(200);
      expect(bytesRes.headers.get("Content-Type")).toBe("audio/mpeg");
      expect(Buffer.from(await bytesRes.arrayBuffer())).toEqual(FAKE_MP3);
    }

    // manage_competitions-only operator CANNOT access Influence games in Studio!
    const influenceDenied = await app.request(`/api/admin/production/games/${fixture.influenceGameId}/audio`, {
      headers: { Authorization: `Bearer ${compOpToken}` },
    });
    expect(influenceDenied.status).toBe(403);
  });

  test("Production Studio, Studio MCP, Cloud Batch render jobs admit Puzzler for operators and keep list_games strictly Influence/Werewolf", async () => {
    const fixture = await seedPuzzlerMatchFixture(db);

    // Generate audio so preview_production_cut verifies full audio coverage
    const preview = await previewAudioTrack(db, fixture.gameId);
    const trackId = await queueAudioBackfill(db, fixture.gameId, "producer-user", preview.previewHash);
    await runAudioTrack(
      db,
      async (recipe) => ({
        bytes: FAKE_MP3,
        durationMs: 2_000,
        evidence: { provider: "test-double", momentId: recipe.momentId },
      }),
      undefined,
      trackId,
    );

    // Production library lists Puzzler ONLY when manage_competitions is held (NOT for Producer alone!)
    const producerOnlyLib = await readProductionLibrary(
      db,
      parseProductionLibraryQuery({ kind: "puzzler" }),
      { roles: ["producer"], permissions: [] },
    );
    expect(producerOnlyLib.items).toEqual([]);

    const producerWithCompLib = await readProductionLibrary(
      db,
      parseProductionLibraryQuery({ kind: "puzzler" }),
      { roles: ["producer"], permissions: ["manage_competitions"] },
    );
    expect(producerWithCompLib.items.map((item) => item.id)).toContain(fixture.gameId);

    const compOpLib = await readProductionLibrary(
      db,
      parseProductionLibraryQuery({}),
      { roles: [], permissions: ["manage_competitions"] },
    );
    expect(compOpLib.items.map((item) => item.id)).toEqual([fixture.gameId]);

    // Producer without manage_competitions gets 403 on Studio Puzzler source endpoint
    const producerOnlySourceRes = await app.request(
      `/api/admin/production/games/${fixture.gameId}/source?audience=omniscient&thinking=on`,
      { headers: { Authorization: `Bearer ${producerOnlyToken}` } },
    );
    expect(producerOnlySourceRes.status).toBe(403);

    // Studio source endpoint + pinned room media endpoint
    const sourceRes = await app.request(
      `/api/admin/production/games/${fixture.gameId}/source?audience=omniscient&thinking=on`,
      { headers: { Authorization: `Bearer ${producerToken}` } },
    );
    expect(sourceRes.status).toBe(200);
    const sourceBody = (await sourceRes.json()) as {
      snapshot: Record<string, unknown>;
      puzzlerSource: PuzzlerSceneSource;
      catalog: { moments: { id: string }[] };
    };
    expect(sourceBody.snapshot.gameKind).toBe("puzzler");
    expect(sourceBody.catalog.moments.length).toBe(8);

    const mediaUrl = sourceBody.puzzlerSource.assets[0]!.url;
    const mediaRes = await app.request(mediaUrl, {
      headers: { Authorization: `Bearer ${producerToken}` },
    });
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("Content-Type")).toBe("image/png");
    expect(Buffer.from(await mediaRes.arrayBuffer())).toEqual(PNG_PIXEL);

    // Public audience with thinking=on fails closed (400)
    const badAudienceRes = await app.request(
      `/api/admin/production/games/${fixture.gameId}/source?audience=public&thinking=on`,
      { headers: { Authorization: `Bearer ${producerToken}` } },
    );
    expect(badAudienceRes.status).toBe(400);

    // Studio MCP: read_production_moments, preview_production_cut, get_production_render, list_games
    const readModel = new ProductionGameMcpReadModel(db);
    const eligibility: GameMcpEligibilitySnapshot = {
      clientScopes: ["games:read", "producer", "producer:render", "producer:edit", "producer:media", "competitions:read"],
      hasProducerRole: true,
      hasCompetitionAccess: true,
    };
    const server = new ProductionGameMcpJsonRpcServer(
      readModel,
      db,
      async () => eligibility,
      undefined,
      batchExecution,
    );
    const producerAuth: GameMcpAuthContext = {
      userId: "producer-user",
      clientId: "test-client",
      resource: "https://house.example/mcp",
      scope: "producer producer:render",
      scopes: ["producer", "producer:render"],
      authProfile: "producer",
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    };
    const publicReaderAuth: GameMcpAuthContext = {
      userId: "regular-user",
      clientId: "test-client",
      resource: "https://house.example/mcp",
      scope: "games:read",
      scopes: ["games:read"],
      authProfile: "subject",
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    };

    const callTool = async (name: string, args: Record<string, unknown>, auth: GameMcpAuthContext = producerAuth) => {
      const response = await server.handle(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        auth,
      );
      if (response?.error) throw new Error(response.error.message);
      return (response?.result as { structuredContent?: Record<string, unknown> })?.structuredContent ?? {};
    };

    // list_games MUST strictly exclude Puzzler (both public and producer collections!)
    const publicGames = await callTool("list_games", { collection: "public", limit: 50 }, publicReaderAuth);
    const producerGames = await callTool("list_games", { collection: "producer", limit: 50 }, producerAuth);
    const publicIds = ((publicGames.games ?? []) as { id: string }[]).map((g) => g.id);
    const producerIds = ((producerGames.games ?? []) as { id: string }[]).map((g) => g.id);
    expect(publicIds).toContain(fixture.influenceGameId);
    expect(publicIds).not.toContain(fixture.gameId);
    expect(producerIds).toContain(fixture.influenceGameId);
    expect(producerIds).not.toContain(fixture.gameId);

    // read_production_moments for Puzzler (omniscient + thinking=true) passes full AJV outputSchema validation
    const momentsRes = await callTool("read_production_moments", {
      gameIdOrSlug: fixture.gameId,
      audience: "omniscient",
      thinking: true,
      limit: 50,
    });
    expect(momentsRes.status).toBe("ok");
    const mcpMoments = momentsRes.moments as { momentId: string; kind: string }[];
    expect(mcpMoments.map((m) => m.momentId)).toEqual([
      "event-1-1:narrator",
      "event-2-1:thinking",
      "event-2-1",
      "event-3-1:thinking",
      "event-3-1",
      "event-4-1:thinking",
      "event-4-1:narrator",
      "event-5-1:narrator",
    ]);

    // read_production_moments for Puzzler public audience excludes thinking & whispers
    const publicMomentsRes = await callTool("read_production_moments", {
      gameIdOrSlug: fixture.gameId,
      audience: "public",
      thinking: false,
      limit: 50,
    });
    expect(publicMomentsRes.status).toBe("ok");
    expect((publicMomentsRes.moments as { momentId: string }[]).map((m) => m.momentId)).toEqual([
      "event-1-1:narrator",
      "event-2-1",
      "event-4-1:narrator",
      "event-5-1:narrator",
    ]);

    // preview_production_cut with boardMode override & audio coverage check
    const cutPreview = await callTool("preview_production_cut", {
      gameIdOrSlug: fixture.gameId,
      audience: "omniscient",
      thinking: true,
      snapshot: momentsRes.snapshot,
      recipe: { mode: "recipe", thinking: true, base: "full", policies: {} },
      music: true,
      volume: 0.75,
      boardMode: "show",
    });
    expect(cutPreview.status).toBe("ok");
    expect(cutPreview.boardMode).toBe("show");
    expect(cutPreview.total).toBe(8);
    expect(cutPreview.audio).toEqual({
      eligible: 8,
      covered: 8,
      missing: 0,
      mismatched: 0,
      unverifiable: 0,
      durationMs: 16_000,
      missingMomentIds: [],
    });

    // Freeze & validate selection with portrait boardMode override + generated recordings
    const publication = await readAudioPublication(db, fixture.gameId, "omniscient", true, true);
    const momentIds = mcpMoments.map((m) => m.momentId);
    const recordings = publication!.clips.map((clip) => ({
      momentId: clip.momentId,
      messageId: clip.momentId,
      speakerId: clip.speakerId,
      textHash: clip.textHash,
      sha256: clip.sha256,
      durationMs: clip.durationMs,
      versionId: clip.versionId,
    }));
    const frozen = await freezeProductionSelection(db, fixture.gameId, {
      snapshot: momentsRes.snapshot,
      audience: "omniscient",
      thinking: true,
      selection: { mode: "ids", thinking: true, ids: momentIds },
      settings: baseSettings,
      copy: { title: "Signal Auction Cut" },
      expectedMomentIds: momentIds,
      recordings,
    });
    expect(frozen.gameKind).toBe("puzzler");
    expect(frozen.settings.boardMode).toBe("show");
    const validated = await validateProductionSelection(db, fixture.gameId, frozen);
    expect(validated.descriptor.hash).toBe(frozen.hash);

    // Order Cloud Batch studio-export render job for Puzzler (succeeds for manage_competitions; fails closed for regular user AND Producer without manage_competitions)
    await expect(
      orderProductionRender(
        db,
        "regular-user",
        fixture.gameId,
        { descriptor: frozen, requestKey: "puzzler-denied-1" },
        { execution: batchExecution },
      ),
    ).rejects.toThrow(/competition management permission required/i);
    await expect(
      orderProductionRender(
        db,
        "producer-only",
        fixture.gameId,
        { descriptor: frozen, requestKey: "puzzler-denied-producer-only" },
        { execution: batchExecution },
      ),
    ).rejects.toThrow(/competition management permission required/i);

    const orderedJob = await orderProductionRender(
      db,
      "producer-user",
      fixture.gameId,
      { descriptor: frozen, requestKey: "puzzler-render-1" },
      { execution: batchExecution },
    );
    expect(orderedJob.gameId).toBe(fixture.gameId);
    expect(orderedJob.workload).toBe("studio-export");
    expect(orderedJob.state).toBe("queued");

    // Trailer workload must STILL reject Puzzler
    await expect(
      createRenderJob(db, {
        gameId: fixture.gameId,
        userId: "producer-user",
        requestKey: "puzzler-trailer-denied",
        rendererDigest: WORKER_DIGEST,
        input: { version: 1, workload: "trailer", gameId: fixture.gameId, renderVersion: 1 },
      }),
    ).rejects.toThrow(/Render game not found/i);

    // Render monitor surfaces Puzzler studio-export job ONLY when includePuzzler is true (manage_competitions)
    const monitorWithoutPuzzler = await readRenderMonitor(db, parseRenderMonitorQuery({ gameId: fixture.gameId }));
    expect(monitorWithoutPuzzler.jobs).toEqual([]);
    const monitor = await readRenderMonitor(
      db,
      parseRenderMonitorQuery({ gameId: fixture.gameId }),
      { includeOrdinary: true, includePuzzler: true },
    );
    expect(monitor.jobs.map((j) => j.id)).toEqual([orderedJob.id]);
    expect(monitor.jobs[0]?.game.kind).toBe("puzzler");

    // Studio MCP get_production_render admits Puzzler render job ONLY for manage_competitions; denies regular user AND producer-only
    const mcpRender = await callTool("get_production_render", { jobId: orderedJob.id });
    expect(mcpRender.status).toBe("ok");
    expect((mcpRender.job as { id: string }).id).toBe(orderedJob.id);

    const opMcpRender = await readProductionRender(db, "competition-op", "get_production_render", { jobId: orderedJob.id });
    expect(opMcpRender.structuredContent).toMatchObject({ status: "ok", job: { id: orderedJob.id } });
    const producerOnlyMcpRender = await readProductionRender(db, "producer-only", "get_production_render", { jobId: orderedJob.id });
    expect(producerOnlyMcpRender.structuredContent).toMatchObject({ status: "unavailable" });
    const deniedMcpRender = await readProductionRender(db, "regular-user", "get_production_render", { jobId: orderedJob.id });
    expect(deniedMcpRender.structuredContent).toMatchObject({ status: "unavailable" });
    const producerOnlyEditorial = await productionEditorial(db, "producer-only", "read_production_moments", {
      gameIdOrSlug: fixture.gameId,
      audience: "omniscient",
      thinking: true,
    });
    expect(producerOnlyEditorial.status).toBe("unavailable");
    const deniedEditorial = await productionEditorial(db, "regular-user", "read_production_moments", {
      gameIdOrSlug: fixture.gameId,
      audience: "omniscient",
      thinking: true,
    });
    expect(deniedEditorial.status).toBe("unavailable");
    const queuedDownload = await callTool("get_production_render_download", { jobId: orderedJob.id });
    expect(queuedDownload.status).toBe("unavailable");

    // Studio MCP production media: audio tools succeed with manage_competitions, reject producer-only, and scene repair rejects with unsupported_game_kind
    const producerOnlyAudioRes = await executeProductionMedia(db, "producer-only", "read_production_audio", {
      gameIdOrSlug: fixture.gameId,
    });
    expect(producerOnlyAudioRes.structuredContent).toMatchObject({ status: "rejected", code: "forbidden" });
    const mcpAudioRes = await executeProductionMedia(db, "producer-user", "read_production_audio", {
      gameIdOrSlug: fixture.gameId,
    });
    expect(mcpAudioRes.structuredContent).toMatchObject({ status: "ok", gameId: fixture.gameId, clipCount: 8 });
    const mcpScenesRes = await executeProductionMedia(db, "producer-user", "list_production_scenes", {
      gameIdOrSlug: fixture.gameId,
      audience: "omniscient",
    });
    expect(mcpScenesRes.structuredContent).toMatchObject({
      status: "rejected",
      code: "unsupported_game_kind",
    });

    // Incomplete Puzzler match returns 409 cleanly without attempting WASM materialization
    await db.update(schema.games).set({ status: "in_progress" }).where(eq(schema.games.id, fixture.gameId));
    await expect(
      readPuzzlerProductionSource(db, fixture.gameId, { audience: "omniscient", thinking: true }),
    ).rejects.toMatchObject({ status: 409 });
    await db.update(schema.games).set({ status: "completed" }).where(eq(schema.games.id, fixture.gameId));

    // Render worker media fetch serves pinned Puzzler room plate (both /source/media/ and /api/puzzler/.../assets/) and audio bytes
    const storedRow = await renderJob(db, orderedJob.id);
    expect(storedRow.gameId).toBe(fixture.gameId);
    const roomBytes = await readProductionRenderMedia(
      db,
      frozen,
      { puzzlerSource: sourceBody.puzzlerSource },
      publication,
      mediaUrl,
    );
    expect(Buffer.from(roomBytes.bytes)).toEqual(PNG_PIXEL);
    const legacyAssetUrl = `/api/puzzler/${encodeURIComponent(fixture.gameId)}/assets/main_arena?audience=combined`;
    const legacyAssetBytes = await readProductionRenderMedia(
      db,
      frozen,
      { puzzlerSource: { ...sourceBody.puzzlerSource, assets: [{ ...sourceBody.puzzlerSource.assets[0]!, url: legacyAssetUrl }] } },
      publication,
      legacyAssetUrl,
    );
    expect(Buffer.from(legacyAssetBytes.bytes)).toEqual(PNG_PIXEL);
    // Tampered snapshot on /api/puzzler/.../assets/ must fail closed via readPuzzlerProductionMedia
    await expect(
      readProductionRenderMedia(
        db,
        { ...frozen, sourceSnapshot: { ...frozen.sourceSnapshot, sourceDigest: `sha256:${"f".repeat(64)}` } },
        { puzzlerSource: { ...sourceBody.puzzlerSource, assets: [{ ...sourceBody.puzzlerSource.assets[0]!, url: legacyAssetUrl }] } },
        publication,
        legacyAssetUrl,
      ),
    ).rejects.toMatchObject({ status: 409 });
    const clipUrl = publication!.clips[0]!.url;
    const clipBytes = await readProductionRenderMedia(
      db,
      frozen,
      { puzzlerSource: sourceBody.puzzlerSource },
      publication,
      clipUrl,
    );
    expect(Buffer.from(clipBytes.bytes)).toEqual(FAKE_MP3);

    // Unauthorized regular user gets 403 and Producer without manage_competitions gets 404 on /api/admin/renders/:id for Puzzler
    const unauthRenderRes = await app.request(`/api/admin/renders/${orderedJob.id}`, {
      headers: { Authorization: `Bearer ${regularToken}` },
    });
    expect(unauthRenderRes.status).toBe(403);
    const producerOnlyRenderRes = await app.request(`/api/admin/renders/${orderedJob.id}`, {
      headers: { Authorization: `Bearer ${producerOnlyToken}` },
    });
    expect(producerOnlyRenderRes.status).toBe(404);

    // manage_competitions operator can inspect Puzzler render job via /api/admin/renders/:id
    const opRenderRes = await app.request(`/api/admin/renders/${orderedJob.id}`, {
      headers: { Authorization: `Bearer ${compOpToken}` },
    });
    expect(opRenderRes.status).toBe(200);
  });

  test("production snapshots pin exact room versions across subsequent room regenerations", async () => {
    const fixture = await seedPuzzlerMatchFixture(db);

    // Snapshot S1 captured before any room regeneration
    const s1 = await readPuzzlerProductionSource(db, fixture.gameId, {
      audience: "omniscient",
      thinking: true,
    });
    expect(s1.puzzlerSource.assets[0]?.sha256).toBe(byteDigest(PNG_PIXEL));

    // Simulate an operator regenerating main_arena at T2 > S1.publicationCutoff
    const regenBytes2 = Buffer.concat([PNG_PIXEL, Buffer.from("regen-v2")]);
    const regenHex2 = byteDigest(regenBytes2).slice("sha256:".length);
    const t2 = new Date(Date.parse(s1.snapshot.publicationCutoff) + 5_000).toISOString();
    const opId2 = `op-regen-2-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.visualRenderOperations).values({
      id: opId2,
      userId: "producer-user",
      operationKey: `puzzler-room-regen:${fixture.versionDigest}:main_arena:v2`,
      inputHash: "1".repeat(64),
      generation: 1,
      createdAt: t2,
    });
    const regenImage2 = await storeBinary(regenBytes2);
    await db.insert(schema.visualRenderAttempts).values({
      id: `att-regen-2-${randomUUID().slice(0, 8)}`,
      operationId: opId2,
      generation: 1,
      provider: "openai",
      model: "gpt-image-1.5",
      requestHash: "2".repeat(64),
      receipt: {
        provider: "openai",
        model: "gpt-image-1.5",
        requestHash: "2".repeat(64),
        requestId: "req-regen-2",
        status: 200,
        elapsedMs: 500,
        usage: null,
        chargeUncertain: false,
        imageMeta: { width: 1, height: 1, mimeType: "image/png" },
      },
      image: regenImage2,
      imageHash: regenHex2,
      createdAt: t2,
      finishedAt: t2,
    });

    // Old frozen snapshot S1 MUST still resolve original PNG_PIXEL bytes (NOT regen v2!)
    const s1Media = await readPuzzlerProductionMedia(db, fixture.gameId, "main_arena", {
      snapshot: s1.snapshot,
    });
    expect(Buffer.from(s1Media.bytes)).toEqual(PNG_PIXEL);

    // Fresh unpinned read after T2 returns snapshot S2 with updated sha256 & new sourceHash
    const s2Time = new Date(Date.parse(t2) + 5_000).toISOString();
    // Ensure fresh read runs with a cutoff >= t2 by shifting t2 into the past relative to now
    const pastT2 = new Date(Date.now() - 10_000).toISOString();
    const pastS1Cutoff = new Date(Date.now() - 20_000).toISOString();
    await db
      .update(schema.visualRenderOperations)
      .set({ createdAt: pastT2 })
      .where(eq(schema.visualRenderOperations.id, opId2));
    await db
      .update(schema.visualRenderAttempts)
      .set({ createdAt: pastT2, finishedAt: pastT2 })
      .where(eq(schema.visualRenderAttempts.operationId, opId2));
    const s1Past = { ...s1.snapshot, publicationCutoff: pastS1Cutoff };
    expect(s2Time.length).toBeGreaterThan(0);

    const s2 = await readPuzzlerProductionSource(db, fixture.gameId, {
      audience: "omniscient",
      thinking: true,
    });
    expect(s2.puzzlerSource.assets[0]?.sha256).toBe(byteDigest(regenBytes2));
    expect(s2.snapshot.sourceHash).not.toBe(s1.snapshot.sourceHash);

    // S1 pinned at pastS1Cutoff STILL returns original PNG_PIXEL bytes, while S2 returns regenBytes2
    const s1MediaAfter = await readPuzzlerProductionMedia(db, fixture.gameId, "main_arena", {
      snapshot: s1Past,
    });
    expect(Buffer.from(s1MediaAfter.bytes)).toEqual(PNG_PIXEL);
    const s2Media = await readPuzzlerProductionMedia(db, fixture.gameId, "main_arena", {
      snapshot: s2.snapshot,
    });
    expect(Buffer.from(s2Media.bytes)).toEqual(regenBytes2);

    // Local Puzzler source + asset route (/api/puzzler/:id/source & /api/puzzler/:id/assets/:assetId)
    // must also resolve regenerated metadata and pin ?sha256= so local exports pass strict integrity checks.
    const puzzlerApp = createPuzzlerRoutes(db);
    const operatorToken = await createSessionToken("producer-user");
    const operatorHeaders = { Authorization: `Bearer ${operatorToken}` };
    const localSourceRes = await puzzlerApp.request(
      `/api/puzzler/${encodeURIComponent(fixture.gameId)}/source?audience=combined`,
      { headers: operatorHeaders },
    );
    expect(localSourceRes.status).toBe(200);
    const localSourceBody = (await localSourceRes.json()) as {
      assets: Array<{ id: string; sha256: `sha256:${string}`; byteLength: number; url: string }>;
    };
    expect(localSourceBody.assets[0]?.sha256).toBe(byteDigest(regenBytes2));
    expect(localSourceBody.assets[0]?.byteLength).toBe(regenBytes2.byteLength);
    expect(localSourceBody.assets[0]?.url).toContain(`sha256=${encodeURIComponent(byteDigest(regenBytes2))}`);

    // A third regeneration R3 after S2 leaves S1 -> PNG_PIXEL, S2 -> regenBytes2, AND the pinned local asset URL -> regenBytes2 untouched!
    const regenBytes3 = Buffer.concat([PNG_PIXEL, Buffer.from("regen-v3-later")]);
    const regenHex3 = byteDigest(regenBytes3).slice("sha256:".length);
    const t3 = new Date(Date.parse(s2.snapshot.publicationCutoff) + 5_000).toISOString();
    const opId3 = `op-regen-3-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.visualRenderOperations).values({
      id: opId3,
      userId: "producer-user",
      operationKey: `puzzler-room-regen:${fixture.versionDigest}:main_arena:v3`,
      inputHash: "3".repeat(64),
      generation: 1,
      createdAt: t3,
    });
    await db.insert(schema.visualRenderAttempts).values({
      id: `att-regen-3-${randomUUID().slice(0, 8)}`,
      operationId: opId3,
      generation: 1,
      provider: "openai",
      model: "gpt-image-1.5",
      requestHash: "4".repeat(64),
      receipt: {
        provider: "openai",
        model: "gpt-image-1.5",
        requestHash: "4".repeat(64),
        requestId: "req-regen-3",
        status: 200,
        elapsedMs: 500,
        usage: null,
        chargeUncertain: false,
      },
      image: await storeBinary(regenBytes3),
      imageHash: regenHex3,
      createdAt: t3,
      finishedAt: t3,
    });
    const s2MediaAfterR3 = await readPuzzlerProductionMedia(db, fixture.gameId, "main_arena", {
      snapshot: s2.snapshot,
    });
    expect(Buffer.from(s2MediaAfterR3.bytes)).toEqual(regenBytes2);

    // Pinned local asset URL from before R3 still serves regenBytes2 with exact sha256/byteLength integrity!
    const pinnedLocalAssetRes = await puzzlerApp.request(localSourceBody.assets[0]!.url, { headers: operatorHeaders });
    expect(pinnedLocalAssetRes.status).toBe(200);
    const pinnedLocalAssetBytes = Buffer.from(await pinnedLocalAssetRes.arrayBuffer());
    expect(pinnedLocalAssetBytes).toEqual(regenBytes2);

    // PR #583 Finding 3: An in-flight room regeneration started BEFORE a snapshot's publicationCutoff
    // (operation.createdAt <= publicationCutoff) that completes AFTER publicationCutoff
    // (attempt.finishedAt > publicationCutoff) MUST NOT leak into that earlier snapshot or drift its sourceHash.
    const inFlightStartedAt = new Date(Date.parse(s2.snapshot.publicationCutoff) - 2_000).toISOString();
    const inFlightFinishedAt = new Date(Date.parse(s2.snapshot.publicationCutoff) + 3_000).toISOString();
    const regenBytesInFlight = Buffer.concat([PNG_PIXEL, Buffer.from("regen-in-flight-finished-after-s2")]);
    const regenHexInFlight = byteDigest(regenBytesInFlight).slice("sha256:".length);
    const opIdInFlight = `op-regen-inflight-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.visualRenderOperations).values({
      id: opIdInFlight,
      userId: "producer-user",
      operationKey: `puzzler-room-regen:${fixture.versionDigest}:main_arena:inflight`,
      inputHash: "5".repeat(64),
      generation: 1,
      createdAt: inFlightStartedAt,
    });
    await db.insert(schema.visualRenderAttempts).values({
      id: `att-regen-inflight-${randomUUID().slice(0, 8)}`,
      operationId: opIdInFlight,
      generation: 1,
      provider: "openai",
      model: "gpt-image-1.5",
      requestHash: "6".repeat(64),
      receipt: {
        provider: "openai",
        model: "gpt-image-1.5",
        requestHash: "6".repeat(64),
        requestId: "req-regen-inflight",
        status: 200,
        elapsedMs: 5_000,
        usage: null,
        chargeUncertain: false,
      },
      image: await storeBinary(regenBytesInFlight),
      imageHash: regenHexInFlight,
      createdAt: inFlightStartedAt,
      finishedAt: inFlightFinishedAt,
    });

    // Re-validating snapshot S2 MUST succeed with its original sourceHash and still serve regenBytes2!
    // Test BOTH pinned-assetDigests S2 AND a legacy snapshot (without assetDigests) relying on finishedAt cutoff.
    expect(s2.snapshot.assetDigests?.main_arena).toBe(byteDigest(regenBytes2));
    const s2Revalidated = await readPuzzlerProductionSource(db, fixture.gameId, {
      audience: "omniscient",
      thinking: true,
      snapshot: s2.snapshot,
    });
    expect(s2Revalidated.snapshot.sourceHash).toBe(s2.snapshot.sourceHash);
    expect(s2Revalidated.puzzlerSource.assets[0]?.sha256).toBe(byteDigest(regenBytes2));
    const { assetDigests: _legacyStrip, ...legacyS2Snapshot } = s2.snapshot;
    const legacyS2Revalidated = await readPuzzlerProductionSource(db, fixture.gameId, {
      audience: "omniscient",
      thinking: true,
      snapshot: legacyS2Snapshot,
    });
    expect(legacyS2Revalidated.snapshot.sourceHash).toBe(s2.snapshot.sourceHash);
    const s2MediaAfterInFlight = await readPuzzlerProductionMedia(db, fixture.gameId, "main_arena", {
      snapshot: s2.snapshot,
    });
    expect(Buffer.from(s2MediaAfterInFlight.bytes)).toEqual(regenBytes2);

    // F-003 regression: even if a delayed commit lands AFTER S2 was captured with a backdated finishedAt
    // earlier than S2's publicationCutoff, S2's pinned assetDigests still keep S2 immutable on regenBytes2!
    const delayedBackdatedFinish = new Date(Date.parse(s2.snapshot.publicationCutoff) - 500).toISOString();
    await db
      .update(schema.visualRenderAttempts)
      .set({ finishedAt: delayedBackdatedFinish })
      .where(eq(schema.visualRenderAttempts.operationId, opIdInFlight));
    const s2AfterDelayedBackdatedCommit = await readPuzzlerProductionSource(db, fixture.gameId, {
      audience: "omniscient",
      thinking: true,
      snapshot: s2.snapshot,
    });
    expect(s2AfterDelayedBackdatedCommit.snapshot.sourceHash).toBe(s2.snapshot.sourceHash);
    expect(s2AfterDelayedBackdatedCommit.puzzlerSource.assets[0]?.sha256).toBe(byteDigest(regenBytes2));
    const s2MediaAfterDelayedCommit = await readPuzzlerProductionMedia(db, fixture.gameId, "main_arena", {
      snapshot: s2.snapshot,
    });
    expect(Buffer.from(s2MediaAfterDelayedCommit.bytes)).toEqual(regenBytes2);

    // F-009 regression: unavailable pinned digest translates to safe 409 PuzzlerProductionSourceError,
    // while simulated storage/infrastructure failures propagate untouched (NOT converted into 409).
    await expect(
      readPuzzlerProductionSource(db, fixture.gameId, {
        audience: "omniscient",
        thinking: true,
        snapshot: {
          ...s2.snapshot,
          assetDigests: { main_arena: `sha256:${"f".repeat(64)}` },
        },
      }),
    ).rejects.toMatchObject({ status: 409, message: "Production source snapshot changed" });

    // Metadata resolution (`readPuzzlerProductionSource`) MUST NOT download regenerated image bodies from S3,
    // while media delivery (`readPuzzlerProductionMedia`) MUST propagate S3 outages untouched (never swallow as 409).
    const brokenStore = {
      putIfAbsent: activePayloadStore.putIfAbsent.bind(activePayloadStore),
      get: async (key: string) => {
        if (key === regenImage2.key) {
          throw new Error("S3 outage during pinned read");
        }
        return activePayloadStore.get(key);
      },
    };
    setPayloadObjectStoreForTests(brokenStore);
    try {
      const metadataOnlyRead = await readPuzzlerProductionSource(db, fixture.gameId, {
        audience: "omniscient",
        thinking: true,
        snapshot: s2.snapshot,
      });
      expect(metadataOnlyRead.snapshot.sourceHash).toBe(s2.snapshot.sourceHash);
      expect(metadataOnlyRead.puzzlerSource.assets[0]?.sha256).toBe(byteDigest(regenBytes2));

      let caughtError: unknown;
      try {
        await readPuzzlerProductionMedia(db, fixture.gameId, "main_arena", {
          snapshot: s2.snapshot,
        });
      } catch (err) {
        caughtError = err;
      }
      expect(caughtError).toBeInstanceOf(Error);
      expect(caughtError).not.toBeInstanceOf(PuzzlerProductionSourceError);
      expect((caughtError as Error).message).toContain("S3 outage");
    } finally {
      setPayloadObjectStoreForTests(activePayloadStore);
    }

    // Once finishedAt is in the past relative to a fresh snapshot, the new read sees regenBytesInFlight,
    // while pinned S2 STILL returns regenBytes2.
    const pastInFlightFinish = new Date(Date.now() - 1_000).toISOString();
    const s2EarlierCutoff = new Date(Date.now() - 5_000).toISOString();
    await db
      .update(schema.visualRenderAttempts)
      .set({ finishedAt: pastInFlightFinish })
      .where(eq(schema.visualRenderAttempts.operationId, opIdInFlight));
    const s3 = await readPuzzlerProductionSource(db, fixture.gameId, {
      audience: "omniscient",
      thinking: true,
    });
    expect(s3.puzzlerSource.assets[0]?.sha256).toBe(byteDigest(regenBytesInFlight));
    const s2StillPinned = await readPuzzlerProductionMedia(db, fixture.gameId, "main_arena", {
      snapshot: { ...s2.snapshot, publicationCutoff: s2EarlierCutoff },
    });
    expect(Buffer.from(s2StillPinned.bytes)).toEqual(regenBytes2);
    expect(byteDigest(pinnedLocalAssetBytes)).toBe(localSourceBody.assets[0]!.sha256);
    expect(pinnedLocalAssetBytes.byteLength).toBe(localSourceBody.assets[0]!.byteLength);

    // Malformed ?sha256= query parameter fails closed with 400
    const badDigestRes = await puzzlerApp.request(
      `/api/puzzler/${encodeURIComponent(fixture.gameId)}/assets/main_arena?audience=combined&sha256=not-a-digest`,
      { headers: operatorHeaders },
    );
    expect(badDigestRes.status).toBe(400);

    // 6+ subsequent failed room-regeneration attempts must NOT push the last accepted override
    // (regenBytes3 at t3) out of the SQL candidate window.
    for (let i = 1; i <= 6; i++) {
      const failedAt = new Date(Date.parse(t3) + i * 1_000).toISOString();
      const failedOpId = `op-regen-fail-${i}-${randomUUID().slice(0, 8)}`;
      await db.insert(schema.visualRenderOperations).values({
        id: failedOpId,
        userId: "producer-user",
        operationKey: `puzzler-room-regen:${fixture.versionDigest}:main_arena:fail-${i}`,
        inputHash: String(i).repeat(64),
        generation: 1,
        createdAt: failedAt,
      });
      await db.insert(schema.visualRenderAttempts).values({
        id: `att-regen-fail-${i}-${randomUUID().slice(0, 8)}`,
        operationId: failedOpId,
        generation: 1,
        provider: "openai",
        model: "gpt-image-1.5",
        requestHash: String(i).repeat(64),
        receipt: {
          provider: "openai",
          model: "gpt-image-1.5",
          requestHash: String(i).repeat(64),
          requestId: `req-fail-${i}`,
          status: 503,
          elapsedMs: 200,
          usage: null,
          chargeUncertain: false,
          failure: { kind: "http", name: "ProviderError", message: "503 overloaded" },
        },
        image: null,
        imageHash: null,
        createdAt: failedAt,
        finishedAt: failedAt,
      });
    }
    const afterFailures = await resolvePuzzlerAssetsForCutoff(
      db,
      fixture.versionDigest,
      s1.puzzlerSource.assets,
    );
    expect(afterFailures[0]?.sha256).toBe(byteDigest(regenBytes3));
  });

  test("F-004 & F-013: legacy regenerated room receipt without imageMeta preserves pre-change frozen Studio snapshot hash, dimensions, and MIME type", async () => {
    const fixture = await seedPuzzlerMatchFixture(db);
    const baseline = await readPuzzlerProductionSource(db, fixture.gameId, {
      audience: "omniscient",
      thinking: true,
    });
    const baseAsset = baseline.puzzlerSource.assets[0]!;
    expect(baseAsset.id).toBe("main_arena");
    expect(baseAsset.mimeType).toBe("image/png");
    expect(baseAsset.width).toBe(1280);
    expect(baseAsset.height).toBe(720);

    // Seed a pre-deploy legacy regeneration receipt WITHOUT `imageMeta`, whose actual image
    // differs in BOTH dimensions (2x2 vs 1x1) and MIME type (image/webp vs image/png).
    const legacyWebpBytes = await sharp({
      create: { width: 2, height: 2, channels: 4, background: { r: 20, g: 40, b: 80, alpha: 1 } },
    })
      .webp()
      .toBuffer();
    const legacyWebpSha = byteDigest(legacyWebpBytes);
    const legacyWebpHex = legacyWebpSha.slice("sha256:".length);
    const legacyTime = new Date(Date.now() - 5_000).toISOString();
    const legacyOpId = `op-regen-legacy-webp-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.visualRenderOperations).values({
      id: legacyOpId,
      userId: "producer-user",
      operationKey: `puzzler-room-regen:${fixture.versionDigest}:main_arena:legacy-webp`,
      inputHash: "7".repeat(64),
      generation: 1,
      createdAt: legacyTime,
    });
    await db.insert(schema.visualRenderAttempts).values({
      id: `att-regen-legacy-webp-${randomUUID().slice(0, 8)}`,
      operationId: legacyOpId,
      generation: 1,
      provider: "openai",
      model: "gpt-image-1.5",
      requestHash: "8".repeat(64),
      receipt: {
        provider: "openai",
        model: "gpt-image-1.5",
        requestHash: "8".repeat(64),
        requestId: "req-legacy-webp",
        status: 200,
        elapsedMs: 400,
        usage: null,
        chargeUncertain: false,
        // Intentionally omit `imageMeta` to match historical pre-deploy receipts.
      },
      image: await storeBinary(legacyWebpBytes),
      imageHash: legacyWebpHex,
      createdAt: legacyTime,
      finishedAt: legacyTime,
    });

    // Independently construct the exact pre-change historical sourceHash using the regenerated image's
    // real 2x2 image/webp metadata (NOT read back from the code under test).
    const expectedHistoricalHash = sha256StableJson({
      projectionVersion: 1,
      gameId: fixture.gameId,
      gameKind: "puzzler",
      audience: "omniscient",
      thinking: true,
      throughEventSequence: baseline.snapshot.throughEventSequence,
      versionDigest: fixture.versionDigest,
      sourceDigest: baseline.snapshot.sourceDigest,
      assets: [
        {
          id: "main_arena",
          sha256: legacyWebpSha,
          byteLength: legacyWebpBytes.byteLength,
          width: 2,
          height: 2,
          mimeType: "image/webp",
        },
      ],
      catalog: baseline.catalog,
    });
    const wrongSubstitutedBaseHash = sha256StableJson({
      projectionVersion: 1,
      gameId: fixture.gameId,
      gameKind: "puzzler",
      audience: "omniscient",
      thinking: true,
      throughEventSequence: baseline.snapshot.throughEventSequence,
      versionDigest: fixture.versionDigest,
      sourceDigest: baseline.snapshot.sourceDigest,
      assets: [
        {
          id: "main_arena",
          sha256: legacyWebpSha,
          byteLength: legacyWebpBytes.byteLength,
          width: baseAsset.width,
          height: baseAsset.height,
          mimeType: baseAsset.mimeType,
        },
      ],
      catalog: baseline.catalog,
    });
    expect(expectedHistoricalHash).not.toBe(wrongSubstitutedBaseHash);

    const historicalSnapshot = {
      ...baseline.snapshot,
      publicationCutoff: new Date(Date.now() - 1_000).toISOString(),
      assetDigests: { main_arena: legacyWebpSha },
      sourceHash: expectedHistoricalHash,
    };

    // Pinned read of the pre-change historical snapshot MUST succeed directly (no catch fallback)
    // and return the exact 2x2 image/webp metadata and matching media Content-Type.
    const rehydrated = await readPuzzlerProductionSource(db, fixture.gameId, {
      audience: "omniscient",
      thinking: true,
      snapshot: historicalSnapshot,
    });
    expect(rehydrated.snapshot.sourceHash).toBe(expectedHistoricalHash);
    expect(rehydrated.puzzlerSource.assets[0]?.sha256).toBe(legacyWebpSha);
    expect(rehydrated.puzzlerSource.assets[0]?.mimeType).toBe("image/webp");
    expect(rehydrated.puzzlerSource.assets[0]?.width).toBe(2);
    expect(rehydrated.puzzlerSource.assets[0]?.height).toBe(2);

    const media = await readPuzzlerProductionMedia(db, fixture.gameId, "main_arena", {
      snapshot: historicalSnapshot,
    });
    expect(media.contentType).toBe("image/webp");
    expect(Buffer.from(media.bytes).equals(legacyWebpBytes)).toBe(true);

    // Conversely, a snapshot claiming the substituted 1x1 image/png hash MUST fail with 409.
    await expect(
      readPuzzlerProductionSource(db, fixture.gameId, {
        audience: "omniscient",
        thinking: true,
        snapshot: { ...historicalSnapshot, sourceHash: wrongSubstitutedBaseHash },
      }),
    ).rejects.toMatchObject({ status: 409, message: "Production source snapshot changed" });
  });

  test("retireLegacyPuzzlerMatches enforces dry-run/inventory gates, retires only scoped Puzzler games, preserves unrelated dev Puzzler and Influence data, and reruns idempotently", async () => {
    const fixture = await seedPuzzlerMatchFixture(db);

    // Seed a second unrelated dev/unified Puzzler competition + match that MUST survive retirement
    const preservedCompId = `comp-keep-${randomUUID().slice(0, 8)}`;
    const preservedDigest = `sha256:${"9".repeat(64)}`;
    const preservedGameId = `puzzler-keep-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.competitions).values({
      id: preservedCompId,
      ownerId: "producer-user",
      slug: `keep-vault-${randomUUID().slice(0, 6)}`,
      title: "Preserved Dev Puzzler",
      specification: await storeText("Preserved Dev Puzzler spec"),
    });
    await db.insert(schema.competitionVersions).values({
      digest: preservedDigest,
      competitionId: preservedCompId,
      version: 1,
      status: "qualified",
      manifest: await storeJson({
        version: 1,
        title: "Preserved Dev Puzzler",
      } as unknown as CompetitionManifest),
      files: await storeJson([]),
      qualification: await storeJson({ status: "passed" }),
    });
    await db.insert(schema.games).values({
      id: preservedGameId,
      slug: `keep-${preservedGameId}`,
      gameKind: "puzzler",
      status: "completed",
      config: JSON.stringify({ visibility: "private", puzzler: { versionDigest: preservedDigest } }),
    });
    await db.insert(schema.puzzlerMatches).values({
      gameId: preservedGameId,
      versionDigest: preservedDigest,
      requestId: `req-keep-${randomUUID().slice(0, 8)}`,
      requestHash: `sha256:${"8".repeat(64)}`,
      ownerId: "producer-user",
      head: 0,
      headHash: `sha256:${"7".repeat(64)}`,
      commissionHash: `sha256:${"6".repeat(64)}`,
      status: "completed",
      input: await storeJson({ seed: "keep" }),
      checkpoint: await storeJson({ state: "done" }),
    });

    // Seed real Studio/TTS, render, owner, evidence, provider attempt, and provider health artifacts on the legacy match
    const audioPreview = await previewAudioTrack(db, fixture.gameId);
    const trackId = await queueAudioBackfill(db, fixture.gameId, "producer-user", audioPreview.previewHash);
    const audioRan = await runAudioTrack(
      db,
      async (recipe) => ({
        bytes: FAKE_MP3,
        durationMs: 1_800,
        evidence: { provider: "test-double", momentId: recipe.momentId },
      }),
      undefined,
      trackId,
    );
    expect(audioRan).toBe(true);
    await db.insert(schema.productionMomentAnnotations).values({
      gameId: fixture.gameId,
      momentKey: "event-2-1",
      tags: { "label.smart": "true" },
      revision: 1,
      updatedById: "producer-user",
    });
    const seededRender = await createRenderJob(db, {
      gameId: fixture.gameId,
      userId: "producer-user",
      requestKey: "cleanup-render-1",
      rendererDigest: WORKER_DIGEST,
      input: {
        version: 1,
        workload: "studio-export",
        selectionHash: `sha256:${"e".repeat(64)}`,
        files: [{ path: "manifest.json", sha256: "d".repeat(64), byteLength: 2 }],
      },
    });
    await reserveCreditHold(db, {
      idempotencyKey: renderJobHoldKey(seededRender.id, seededRender.executionId),
      userId: "producer-user",
      gameId: fixture.gameId,
      operationKind: "render_export",
      targetId: seededRender.id,
      holdMillicredits: 2_500,
      isProducer: true,
    });
    const ownerEpoch = await insertOwner(db, fixture.gameId);
    const manifestId = randomUUID();
    await db.insert(schema.gameEvidenceManifests).values({
      id: manifestId,
      gameId: fixture.gameId,
      ownerEpoch,
      decisionId: "puzzler-slot-1",
      evidenceType: "private_decision_trace",
      retentionClass: "debug",
      accessScope: "producer_admin",
      metadata: { slot: "slot-1" },
    });
    const callId = randomUUID();
    const attemptId = randomUUID();
    const hash = "a".repeat(64);
    await db.insert(schema.providerLogicalCalls).values({
      id: callId,
      gameId: fixture.gameId,
      actorId: "p1",
      actorName: "Aria",
      actorRole: "player",
      action: "propose",
      semanticCoordinate: { slot: "slot-1" },
      semanticCoordinateHash: hash,
    });
    await db.insert(schema.providerCallAttempts).values({
      id: attemptId,
      logicalCallId: callId,
      gameId: fixture.gameId,
      ownerEpoch,
      attemptOrdinal: 1,
      transportAttemptId: randomUUID(),
      reservationHash: hash,
      terminalHash: hash,
      status: "terminal",
      transport: "responses",
      providerProfileId: "openai",
      modelName: "gpt-5.4",
      startedAt: "2026-12-15T00:00:00Z",
      completedAt: "2026-12-15T00:00:01Z",
      latencyMs: 1000,
      outcomeKind: "usable",
      disposition: "accepted",
      evidenceManifestId: manifestId,
    });
    await db.insert(schema.providerHealthStates).values({
      scopeKey: "provider:openai:puzzler-migration-test",
      scopeKind: "provider",
      providerProfileId: "openai",
      state: "closed",
      lastAttemptId: attemptId,
    });

    // Also seed an unrelated unpublished competition version (zero matches) to prove A-1 inventory digest gating
    const unusedCompId = `comp-unused-${randomUUID().slice(0, 8)}`;
    const unusedDigest = `sha256:${"5".repeat(64)}`;
    await db.insert(schema.competitions).values({
      id: unusedCompId,
      ownerId: "producer-user",
      slug: unusedCompId,
      title: "Unpublished Draft Competition",
      specification: await storeText("Draft spec"),
    });
    await db.insert(schema.competitionVersions).values({
      digest: unusedDigest,
      competitionId: unusedCompId,
      version: 1,
      status: "candidate",
      manifest: await storeJson({ version: 1, title: "Draft" } as unknown as CompetitionManifest),
      files: await storeJson([]),
      qualification: await storeJson({ status: "pending" }),
    });

    // 1. Dry-run exposes complete game, version, competition, and blocker inventory + deterministic digest
    const broadDryRun = await retireLegacyPuzzlerMatches(
      db,
      parseRetireLegacyPuzzlerArgs(["--dry-run", "--all-legacy-puzzler"]),
    );
    expect(broadDryRun.dryRun).toBe(true);
    expect(broadDryRun.applied).toBe(false);
    expect(broadDryRun.allPuzzlerGameCount).toBe(2);
    expect(broadDryRun.matchedGames.map((g) => g.gameId).sort()).toEqual([fixture.gameId, preservedGameId].sort());
    expect(broadDryRun.plannedVersionDigests).toContain(unusedDigest);
    expect(broadDryRun.plannedCompetitionIds).toContain(unusedCompId);
    expect(broadDryRun.inventoryDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    // A-8: Dry-run surfaces active render job + open credit hold blockers
    expect(broadDryRun.blockers.some((b) => b.kind === "render_job")).toBe(true);
    expect(broadDryRun.blockers.some((b) => b.kind === "credit_hold")).toBe(true);

    // 2. Fail-closed safety checks before deleting anything
    await expect(
      retireLegacyPuzzlerMatches(db, { apply: true, expectedGames: 1 }),
    ).rejects.toThrow(LegacyPuzzlerRetireError);
    await expect(
      retireLegacyPuzzlerMatches(db, { apply: true, gameIds: [fixture.gameId], expectedGames: 2 }),
    ).rejects.toThrow(/Inventory mismatch/);
    await expect(
      retireLegacyPuzzlerMatches(db, { apply: true, gameIds: [fixture.influenceGameId], expectedGames: 1 }),
    ).rejects.toThrow(/non-Puzzler/);
    // Pruning without --expected-inventory-digest fails closed
    await expect(
      retireLegacyPuzzlerMatches(db, {
        apply: true,
        gameIds: [fixture.gameId],
        expectedGames: 1,
        pruneEmptyCompetitions: true,
      }),
    ).rejects.toThrow(/expected-inventory-digest/);

    // Scoped dry-run for ONLY the legacy game (must NOT include unusedCompId!)
    const scopedDryRun = await retireLegacyPuzzlerMatches(
      db,
      parseRetireLegacyPuzzlerArgs([
        "--dry-run",
        `--game-id=${fixture.gameId}`,
        "--prune-empty-competitions",
      ]),
    );
    expect(scopedDryRun.plannedVersionDigests).toEqual([fixture.versionDigest]);
    expect(scopedDryRun.plannedCompetitionIds).toEqual([fixture.competitionId]);
    expect(scopedDryRun.plannedVersionDigests).not.toContain(unusedDigest);
    expect(scopedDryRun.blockers.some((b) => b.kind === "render_job")).toBe(true);
    expect(scopedDryRun.blockers.some((b) => b.kind === "credit_hold")).toBe(true);

    // A-8: Apply MUST fail closed while the queued metered render job & held credit hold exist
    await expect(
      retireLegacyPuzzlerMatches(
        db,
        parseRetireLegacyPuzzlerArgs([
          "--apply",
          `--game-id=${fixture.gameId}`,
          "--expected-games=1",
          `--expected-inventory-digest=${scopedDryRun.inventoryDigest}`,
          "--prune-empty-competitions",
        ]),
      ),
    ).rejects.toThrow(/active or unreconciled operation/);
    // Legacy game and its open credit hold must remain untouched after blocked attempt
    expect((await db.select().from(schema.games).where(eq(schema.games.id, fixture.gameId))).length).toBe(1);

    // Resolve the render job and its hold, then introduce an `uncertain` audio hold -> STILL fails closed!
    await db
      .update(schema.renderJobs)
      .set({ state: "failed", failure: "cancelled for retirement" })
      .where(eq(schema.renderJobs.gameId, fixture.gameId));
    await db
      .update(schema.creditHolds)
      .set({ state: "released", settledAt: new Date() })
      .where(eq(schema.creditHolds.gameId, fixture.gameId));
    await db
      .update(schema.gameRunOwners)
      .set({ status: "closed" })
      .where(eq(schema.gameRunOwners.gameId, fixture.gameId));

    const uncertainHoldId = randomUUID();
    await db.insert(schema.creditHolds).values({
      id: uncertainHoldId,
      idempotencyKey: `audio_track:${trackId}:uncertain-check`,
      userId: "producer-user",
      gameId: fixture.gameId,
      operationKind: "audio_track",
      targetId: trackId,
      heldMillicredits: 500,
      state: "uncertain",
    });
    await expect(
      retireLegacyPuzzlerMatches(db, {
        apply: true,
        gameIds: [fixture.gameId],
        expectedGames: 1,
        expectedInventoryDigest: scopedDryRun.inventoryDigest,
        pruneEmptyCompetitions: true,
      }),
    ).rejects.toThrow(/Unreconciled uncertain credit hold/);

    // Reconcile the uncertain hold -> blockers now clear
    await db
      .update(schema.creditHolds)
      .set({ state: "captured", settledAt: new Date() })
      .where(eq(schema.creditHolds.id, uncertainHoldId));

    // A-8 (Round 3): Active Puzzler library work (builds referencing trialGameId, replay jobs,
    // presentation feedback, package jobs, and package operations) MUST block BOTH game-only
    // retirement AND version-pruning retirement until they reach terminal states!
    const activeBuildId = randomUUID();
    await db.insert(schema.competitionBuilds).values({
      id: activeBuildId,
      ownerId: "producer-user",
      requestId: `req-build-${randomUUID().slice(0, 8)}`,
      requestHash: `sha256:${"7".repeat(64)}`,
      stage: "authoring",
      versionDigest: fixture.versionDigest,
      trialGameId: fixture.gameId,
      input: await storeJson({ prompt: "Authoring build referencing trial game" }),
      checkpoint: await storeJson({}),
    });
    const activeReplayId = randomUUID();
    await db.insert(schema.puzzlerReplayJobs).values({
      id: activeReplayId,
      gameId: fixture.gameId,
      versionDigest: fixture.versionDigest,
      head: 1,
      headHash: `sha256:${"8".repeat(64)}`,
      audience: "combined",
      stage: "running",
      ownerEpoch: randomUUID(),
      leaseUntil: new Date(Date.now() + 60_000),
    });
    const activeFeedbackId = randomUUID();
    await db.insert(schema.puzzlerPresentationFeedback).values({
      id: activeFeedbackId,
      actorId: "producer-user",
      requestId: `req-fb-${randomUUID().slice(0, 8)}`,
      requestHash: `sha256:${"9".repeat(64)}`,
      versionDigest: fixture.versionDigest,
      gameId: fixture.gameId,
      input: await storeJson({ note: "polish stage" }),
      status: "queued",
    });
    const activeGamePkgId = randomUUID();
    await db.insert(schema.puzzlerPackageJobs).values({
      id: activeGamePkgId,
      kind: "qualify",
      stage: "running",
      actorId: "producer-user",
      sourceDigest: `sha256:${"a".repeat(64)}`,
      baseDigest: `sha256:${"b".repeat(64)}`,
      archive: await storeBinary(Buffer.from("zip")),
      versionDigest: fixture.versionDigest,
      gameId: fixture.gameId,
    });

    // Game-only retirement (pruneEmptyCompetitions: false) MUST report and fail closed on ALL 4 active library workers!
    const gameOnlyBlockedDryRun = await retireLegacyPuzzlerMatches(db, {
      apply: false,
      gameIds: [fixture.gameId],
      pruneEmptyCompetitions: false,
    });
    expect(gameOnlyBlockedDryRun.blockers.map((b) => b.kind).sort()).toEqual([
      "competition_build",
      "puzzler_package_job",
      "puzzler_presentation_feedback",
      "puzzler_replay_job",
    ]);
    await expect(
      retireLegacyPuzzlerMatches(db, {
        apply: true,
        gameIds: [fixture.gameId],
        expectedGames: 1,
        pruneEmptyCompetitions: false,
      }),
    ).rejects.toThrow(/active or unreconciled operation/);

    // Also test version-pruning blocker with a version-only package job (gameId: null) + active package operation on unusedDigest
    const activeVersionPkgId = randomUUID();
    await db.insert(schema.puzzlerPackageJobs).values({
      id: activeVersionPkgId,
      kind: "install",
      stage: "queued",
      actorId: "producer-user",
      sourceDigest: `sha256:${"c".repeat(64)}`,
      baseDigest: `sha256:${"d".repeat(64)}`,
      archive: await storeBinary(Buffer.from("zip")),
      versionDigest: unusedDigest,
      gameId: null,
    });
    const activePkgOpId = randomUUID();
    await db.insert(schema.competitionPackageOperations).values({
      id: activePkgOpId,
      actorId: "producer-user",
      fingerprint: `sha256:${"e".repeat(64)}`,
      stage: "building",
      versionDigest: unusedDigest,
    });
    const versionPruneBlockedDryRun = await retireLegacyPuzzlerMatches(db, {
      apply: false,
      allLegacyPuzzler: true,
    });
    expect(
      versionPruneBlockedDryRun.blockers.some(
        (b) => b.kind === "puzzler_package_job" && b.id === activeVersionPkgId,
      ),
    ).toBe(true);
    expect(
      versionPruneBlockedDryRun.blockers.some(
        (b) => b.kind === "competition_package_operation" && b.id === activePkgOpId,
      ),
    ).toBe(true);
    await expect(
      retireLegacyPuzzlerMatches(db, {
        apply: true,
        allLegacyPuzzler: true,
        expectedGames: 2,
        expectedInventoryDigest: versionPruneBlockedDryRun.inventoryDigest,
      }),
    ).rejects.toThrow(/active or unreconciled operation/);

    // Transition all active Puzzler library jobs on fixture.gameId to terminal states so scoped retirement can proceed
    await db.update(schema.competitionBuilds).set({ stage: "failed" }).where(eq(schema.competitionBuilds.id, activeBuildId));
    await db
      .update(schema.puzzlerReplayJobs)
      .set({ stage: "ready", ownerEpoch: null, leaseUntil: null })
      .where(eq(schema.puzzlerReplayJobs.id, activeReplayId));
    await db.update(schema.puzzlerPresentationFeedback).set({ status: "ready" }).where(eq(schema.puzzlerPresentationFeedback.id, activeFeedbackId));
    await db.update(schema.puzzlerPackageJobs).set({ stage: "ready" }).where(eq(schema.puzzlerPackageJobs.id, activeGamePkgId));
    // Recompute scopedDryRun because activeBuildId is now part of fixture.versionDigest's plannedBuildIds
    const freshScopedDryRun = await retireLegacyPuzzlerMatches(
      db,
      parseRetireLegacyPuzzlerArgs([
        "--dry-run",
        `--game-id=${fixture.gameId}`,
        "--prune-empty-competitions",
      ]),
    );
    expect(freshScopedDryRun.blockers).toEqual([]);
    expect(freshScopedDryRun.plannedBuildIds).toEqual([activeBuildId]);

    // A-1: Inventory drift test — insert another unpublished draft version after broadDryRun,
    // keeping matchedGames unchanged; stale broadDryRun.inventoryDigest MUST fail closed!
    const driftedCompId = `comp-drift-${randomUUID().slice(0, 8)}`;
    const driftedDigest = `sha256:${"4".repeat(64)}`;
    await db.insert(schema.competitions).values({
      id: driftedCompId,
      ownerId: "producer-user",
      slug: driftedCompId,
      title: "Newly Imported Draft",
      specification: await storeText("Drift spec"),
    });
    await db.insert(schema.competitionVersions).values({
      digest: driftedDigest,
      competitionId: driftedCompId,
      version: 1,
      status: "candidate",
      manifest: await storeJson({ version: 1, title: "Drift" } as unknown as CompetitionManifest),
      files: await storeJson([]),
      qualification: await storeJson({ status: "pending" }),
    });
    await expect(
      retireLegacyPuzzlerMatches(db, {
        apply: true,
        allLegacyPuzzler: true,
        expectedGames: 2,
        expectedInventoryDigest: broadDryRun.inventoryDigest,
      }),
    ).rejects.toThrow(/Inventory digest mismatch/);

    // 3. Apply scoped retirement to ONLY the legacy game + prune its orphaned competition
    const applied = await retireLegacyPuzzlerMatches(
      db,
      parseRetireLegacyPuzzlerArgs([
        "--apply",
        `--game-id=${fixture.gameId}`,
        "--expected-games=1",
        `--expected-inventory-digest=${freshScopedDryRun.inventoryDigest}`,
        "--prune-empty-competitions",
      ]),
    );
    expect(applied.applied).toBe(true);
    expect(applied.retiredGameIds).toEqual([fixture.gameId]);
    expect(applied.prunedVersionDigests).toEqual([fixture.versionDigest]);
    expect(applied.prunedCompetitionIds).toEqual([fixture.competitionId]);

    // Legacy Puzzler game & all dependent rows are cleanly removed
    expect((await db.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, fixture.gameId))).length).toBe(0);
    expect((await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.gameId, fixture.gameId))).length).toBe(0);
    expect((await db.select().from(schema.productionMomentAnnotations).where(eq(schema.productionMomentAnnotations.gameId, fixture.gameId))).length).toBe(0);
    expect((await db.select().from(schema.renderJobs).where(eq(schema.renderJobs.gameId, fixture.gameId))).length).toBe(0);
    expect((await db.select().from(schema.providerCallAttempts).where(eq(schema.providerCallAttempts.gameId, fixture.gameId))).length).toBe(0);
    expect((await db.select().from(schema.providerLogicalCalls).where(eq(schema.providerLogicalCalls.gameId, fixture.gameId))).length).toBe(0);
    expect((await db.select().from(schema.gameEvidenceManifests).where(eq(schema.gameEvidenceManifests.gameId, fixture.gameId))).length).toBe(0);
    expect((await db.select().from(schema.gameRunOwners).where(eq(schema.gameRunOwners.gameId, fixture.gameId))).length).toBe(0);
    expect((await db.select().from(schema.competitions).where(eq(schema.competitions.id, fixture.competitionId))).length).toBe(0);

    // Unrelated dev Puzzler competition, version, match, AND unrelated draft competitions MUST remain 100% untouched!
    expect((await db.select().from(schema.games).where(eq(schema.games.id, preservedGameId))).length).toBe(1);
    expect((await db.select().from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, preservedGameId))).length).toBe(1);
    expect((await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, preservedDigest))).length).toBe(1);
    expect((await db.select().from(schema.competitions).where(eq(schema.competitions.id, preservedCompId))).length).toBe(1);
    expect((await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, unusedDigest))).length).toBe(1);
    expect((await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, driftedDigest))).length).toBe(1);

    // Provider health state row is preserved with lastAttemptId cleanly nulled
    const [healthState] = await db
      .select()
      .from(schema.providerHealthStates)
      .where(eq(schema.providerHealthStates.scopeKey, "provider:openai:puzzler-migration-test"));
    expect(healthState).toBeDefined();
    expect(healthState?.lastAttemptId).toBeNull();

    // Influence game MUST remain 100% untouched!
    const remainingGames = await db.select().from(schema.games).where(eq(schema.games.id, fixture.influenceGameId));
    expect(remainingGames.length).toBe(1);
    expect(remainingGames[0]?.gameKind).toBe("influence");

    // Idempotent rerun with expectedGames=0 and matching empty inventory digest succeeds cleanly
    const rerunDry = await retireLegacyPuzzlerMatches(db, {
      apply: false,
      gameIds: [fixture.gameId],
      pruneEmptyCompetitions: true,
    });
    const rerun = await retireLegacyPuzzlerMatches(db, {
      apply: true,
      gameIds: [fixture.gameId],
      expectedGames: 0,
      expectedInventoryDigest: rerunDry.inventoryDigest,
      pruneEmptyCompetitions: true,
    });
    expect(rerun.retiredGameIds).toEqual([]);
    expect((await db.select().from(schema.games).where(eq(schema.games.id, preservedGameId))).length).toBe(1);
    expect((await db.select().from(schema.games).where(eq(schema.games.id, fixture.influenceGameId))).length).toBe(1);
  });

  test("generateBuildRoomBackgrounds reconciles failed post-dispatch priced and uncertain charges against build budgets", async () => {
    await db.insert(schema.users).values({ id: "room-owner", displayName: "Room Owner" });
    const design: CompetitionDesign = {
      version: 2,
      title: "Vault Ledger",
      criteriaId: "highest-score",
      tiePolicyId: "seat-order",
      configJson: "{}",
      rules: [{ id: "r1", text: "Control the central ledger." }],
      interfaceNotes: "Tabletop board",
      rationale: "Strategic room test",
      communication: [
        {
          id: "discussion",
          maxOccurrences: 2,
          windows: [
            { kind: "group", profile: "short" },
            { kind: "whisper", profile: "single" },
          ],
        },
      ],
      issues: [],
    };

    const originalFetch = globalThis.fetch;
    const savedGemini = process.env.GEMINI_API_KEY;
    const savedOpenAi = process.env.OPENAI_API_KEY;
    try {
      delete process.env.GEMINI_API_KEY;
      process.env.OPENAI_API_KEY = "sk-test-room-reconcile";

      // Case 1: Provider charges for main_arena (HTTP 200 + usage) but returns a truncated PNG,
      // failing inside sharp(). The journaled cost ($0.0665) must be reconciled and block side_lounge
      // when remainingBudgetUsd ($0.05) is exceeded.
      const truncatedPng = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      ]);
      let pricedFetchCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          pricedFetchCalls++;
          return new Response(
            JSON.stringify({
              data: [{ b64_json: truncatedPng.toString("base64") }],
              usage: {
                input_tokens: 1000,
                output_tokens: 2000,
                input_tokens_details: { text_tokens: 500, image_tokens: 500, cached_tokens: 0 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-corrupt-1" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );

      const pricedOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: `build-priced-fail-${randomUUID().slice(0, 8)}`,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design,
        remainingBudgetUsd: 0.05,
      });

      expect(pricedFetchCalls).toBe(1);
      expect(pricedOutcome.rooms).toHaveLength(0);
      expect(pricedOutcome.calls).toBe(1);
      expect(pricedOutcome.unpricedCalls).toBe(0);
      // 500*5 + 500*8 + 2000*30 = 66_500 micro-USD = $0.0665
      expect(pricedOutcome.estimatedCostUsd).toBeCloseTo(0.0665, 6);
      expect(pricedOutcome.failures.some(entry => entry.startsWith("main_arena:"))).toBe(true);
      expect(pricedOutcome.failures.some(entry => entry.includes("Skipped side_lounge: build budget reached"))).toBe(true);

      // Case 2: Transport failure mid-flight leaves chargeUncertain=true (costMicrousd=null).
      // Every dispatched attempt must increment calls and unpricedCalls even though it throws.
      let transportFetchCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          transportFetchCalls++;
          throw new Error("simulated connection reset after dispatch");
        },
        { preconnect: originalFetch.preconnect },
      );

      const uncertainBuildId = `build-uncertain-fail-${randomUUID().slice(0, 8)}`;
      const uncertainOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: uncertainBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });

      expect(transportFetchCalls).toBe(1);
      expect(uncertainOutcome.rooms).toHaveLength(0);
      expect(uncertainOutcome.calls).toBe(1);
      expect(uncertainOutcome.estimatedCostUsd).toBe(0);
      expect(uncertainOutcome.unpricedCalls).toBe(1);
      expect(uncertainOutcome.failures).toHaveLength(1);

      // Re-running a non-abort transport failure (signal was NOT aborted) MUST stay fenced
      // rather than silently retrying an uncertain paid dispatch.
      let nonAbortRetryCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          nonAbortRetryCalls++;
          throw new Error("Non-abort transport failure must not auto-retry as preemption");
        },
        { preconnect: originalFetch.preconnect },
      );
      const nonAbortRetryOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: uncertainBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });
      expect(nonAbortRetryCalls).toBe(0);
      expect(nonAbortRetryOutcome.rooms).toHaveLength(0);
      expect(nonAbortRetryOutcome.calls).toBe(1);
      expect(nonAbortRetryOutcome.unpricedCalls).toBe(1);
      expect(nonAbortRetryOutcome.failures[0]).toContain("needs recovery before another paid request");
      const [uncertainOp] = await db
        .select({ generation: schema.visualRenderOperations.generation })
        .from(schema.visualRenderOperations)
        .where(
          and(
            eq(schema.visualRenderOperations.userId, "room-owner"),
            eq(schema.visualRenderOperations.operationKey, `puzzler-room:${uncertainBuildId}:main_arena`),
          ),
        );
      expect(uncertainOp?.generation).toBe(1);

      // Case 3 (PR #583 R3 Finding 1 + R5 P1): Shutdown abort during a single-room build MUST
      // rethrow rather than converting cancellation into an optional failure, AND resuming the
      // SAME buildId MUST self-heal via bounded preemption recovery (generation 1 -> 2) while
      // preserving cumulative call/cost/unpriced accounting across both generations.
      const abortBuildId = `build-abort-${randomUUID().slice(0, 8)}`;
      const abortController = new AbortController();
      globalThis.fetch = Object.assign(
        async () => {
          abortController.abort(new Error("worker shutdown"));
          throw abortController.signal.reason;
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: abortBuildId,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          remainingBudgetUsd: 0.25,
          signal: abortController.signal,
        }),
      ).rejects.toThrow("worker shutdown");

      const validPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m8AAAAASUVORK5CYII=",
        "base64",
      );
      let abortResumedCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          abortResumedCalls++;
          return new Response(
            JSON.stringify({
              data: [{ b64_json: validPng.toString("base64") }],
              usage: {
                input_tokens: 1000,
                output_tokens: 2000,
                input_tokens_details: { text_tokens: 500, image_tokens: 500, cached_tokens: 0 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-abort-recover-2" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      const abortResumedOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: abortBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
        remainingBudgetUsd: 0.25,
      });
      expect(abortResumedCalls).toBe(1);
      expect(abortResumedOutcome.rooms).toHaveLength(1);
      expect(abortResumedOutcome.rooms[0]?.asset.id).toBe("main_arena");
      expect(abortResumedOutcome.failures).toEqual([]);
      expect(abortResumedOutcome.calls).toBe(2);
      expect(abortResumedOutcome.unpricedCalls).toBe(1);
      expect(abortResumedOutcome.estimatedCostUsd).toBeCloseTo(0.0665, 6);
      const [abortOp] = await db
        .select({ id: schema.visualRenderOperations.id, generation: schema.visualRenderOperations.generation })
        .from(schema.visualRenderOperations)
        .where(
          and(
            eq(schema.visualRenderOperations.userId, "room-owner"),
            eq(schema.visualRenderOperations.operationKey, `puzzler-room:${abortBuildId}:main_arena`),
          ),
        );
      expect(abortOp?.generation).toBe(2);
      const abortAttempts = await db
        .select({ generation: schema.visualRenderAttempts.generation, receipt: schema.visualRenderAttempts.receipt })
        .from(schema.visualRenderAttempts)
        .where(eq(schema.visualRenderAttempts.operationId, abortOp!.id));
      expect(abortAttempts).toHaveLength(2);
      expect(abortAttempts.find((row) => row.generation === 1)?.receipt?.aborted).toBe(true);
      expect(abortAttempts.find((row) => row.generation === 2)?.receipt?.chargeUncertain).toBe(false);

      // Case 4 (F-006): Late abort occurring AFTER provider image generation resolves (during
      // post-provider metadata/storage) MUST also propagate cancellation instead of returning
      // generated rooms with skipped cost reconciliation.
      const lateAbort = new AbortController();
      globalThis.fetch = Object.assign(
        async () => {
          lateAbort.abort(new Error("late shutdown after provider response"));
          return new Response(
            JSON.stringify({
              data: [{ b64_json: validPng.toString("base64") }],
              usage: {
                input_tokens: 100,
                output_tokens: 200,
                input_tokens_details: { text_tokens: 50, image_tokens: 50, cached_tokens: 0 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-late-abort-1" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: `build-late-abort-${randomUUID().slice(0, 8)}`,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          signal: lateAbort.signal,
        }),
      ).rejects.toThrow("late shutdown after provider response");

      // Case 5 (PR #583 R4 P1): When preemption occurs after room 1 succeeded and crossed the
      // soft remaining budget, resuming with the same buildId MUST recover the already-journaled
      // room 1 asset with ZERO new provider dispatches while still skipping room 2 on budget.
      const recoveryBuildId = `build-budget-recover-${randomUUID().slice(0, 8)}`;
      const preemptAfterRoom1 = new AbortController();
      let initialDispatches = 0;
      globalThis.fetch = Object.assign(
        async () => {
          initialDispatches++;
          preemptAfterRoom1.abort(new Error("preempted after room 1 journaled"));
          return new Response(
            JSON.stringify({
              data: [{ b64_json: validPng.toString("base64") }],
              usage: {
                input_tokens: 1000,
                output_tokens: 2000,
                input_tokens_details: { text_tokens: 500, image_tokens: 500, cached_tokens: 0 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-recover-room-1" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: recoveryBuildId,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design,
          remainingBudgetUsd: 0.05,
          signal: preemptAfterRoom1.signal,
        }),
      ).rejects.toThrow("preempted after room 1 journaled");
      expect(initialDispatches).toBe(1);

      let resumedDispatches = 0;
      globalThis.fetch = Object.assign(
        async () => {
          resumedDispatches++;
          throw new Error("No provider dispatch permitted when recovering completed room or budget-skipped room");
        },
        { preconnect: originalFetch.preconnect },
      );
      const recoveredOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: recoveryBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design,
        remainingBudgetUsd: 0.05,
      });
      expect(resumedDispatches).toBe(0);
      expect(recoveredOutcome.rooms).toHaveLength(1);
      expect(recoveredOutcome.rooms[0]?.asset.id).toBe("main_arena");
      expect(recoveredOutcome.calls).toBe(1);
      expect(recoveredOutcome.estimatedCostUsd).toBeCloseTo(0.0665, 6);
      expect(recoveredOutcome.failures).toEqual([
        "Skipped side_lounge: build budget reached",
        "Skipped whisper_alcove: build budget reached",
      ]);

      // Verify budget-skipped rooms left zero blank visual_render_operations rows.
      const recoveryOps = await db
        .select({ id: schema.visualRenderOperations.id, operationKey: schema.visualRenderOperations.operationKey })
        .from(schema.visualRenderOperations)
        .where(
          and(
            eq(schema.visualRenderOperations.userId, "room-owner"),
            inArray(schema.visualRenderOperations.operationKey, [
              `puzzler-room:${recoveryBuildId}:main_arena`,
              `puzzler-room:${recoveryBuildId}:side_lounge`,
              `puzzler-room:${recoveryBuildId}:whisper_alcove`,
            ]),
          ),
        );
      expect(recoveryOps).toHaveLength(1);
      expect(recoveryOps[0]?.operationKey).toBe(`puzzler-room:${recoveryBuildId}:main_arena`);
      expect(recoveredOutcome.rooms[0]?.asset.provenance).toMatchObject({
        kind: "generated",
        jobId: recoveryOps[0]!.id,
      });

      // Case 6 (PR #583 R5 P1 bounded ceiling): When preemption interrupts BOTH generation 1 and
      // generation 2, a third resume MUST fail closed without advancing to generation 3 or issuing
      // a third paid provider call, while retaining cumulative attempt accounting.
      const exhaustedBuildId = `build-preempt-exhausted-${randomUUID().slice(0, 8)}`;
      for (const pass of [1, 2]) {
        const preempt = new AbortController();
        globalThis.fetch = Object.assign(
          async () => {
            preempt.abort(new Error(`worker preemption ${pass}`));
            throw preempt.signal.reason;
          },
          { preconnect: originalFetch.preconnect },
        );
        await expect(
          generateBuildRoomBackgrounds(db, {
            buildId: exhaustedBuildId,
            ownerId: "room-owner",
            repositoryRoot: competitionRepositoryRoot,
            backgroundId: "influence/rooms-v1/lobby",
            design: { ...design, communication: [] },
            remainingBudgetUsd: 0.25,
            signal: preempt.signal,
          }),
        ).rejects.toThrow(`worker preemption ${pass}`);
      }
      let thirdAttemptCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          thirdAttemptCalls++;
          throw new Error("Bounded preemption ceiling exhausted; third dispatch must not happen");
        },
        { preconnect: originalFetch.preconnect },
      );
      const exhaustedOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: exhaustedBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
        remainingBudgetUsd: 0.25,
      });
      expect(thirdAttemptCalls).toBe(0);
      expect(exhaustedOutcome.rooms).toHaveLength(0);
      expect(exhaustedOutcome.calls).toBe(2);
      expect(exhaustedOutcome.unpricedCalls).toBe(2);
      expect(exhaustedOutcome.estimatedCostUsd).toBe(0);
      expect(exhaustedOutcome.failures[0]).toContain("preemption recovery limit exhausted");
      const [exhaustedOp] = await db
        .select({ generation: schema.visualRenderOperations.generation })
        .from(schema.visualRenderOperations)
        .where(
          and(
            eq(schema.visualRenderOperations.userId, "room-owner"),
            eq(schema.visualRenderOperations.operationKey, `puzzler-room:${exhaustedBuildId}:main_arena`),
          ),
        );
      expect(exhaustedOp?.generation).toBe(2);

      // Case 7 (Hard SIGKILL preemption): An unfinished generation-1 attempt row (receipt = null,
      // finishedAt = null) left by an abrupt worker crash MUST also self-heal via generation 1 -> 2.
      const crashBuildId = `build-crash-recover-${randomUUID().slice(0, 8)}`;
      const crashOpId = randomUUID();
      await db.insert(schema.visualRenderOperations).values(
        await storeFields(
          {
            id: crashOpId,
            gameId: null,
            userId: "room-owner",
            operationKey: `puzzler-room:${crashBuildId}:main_arena`,
            inputHash: "crash-input-hash",
            generation: 1,
            request: {
              operation: "edit",
              background: "opaque",
              model: "gpt-image-2.6-sunburst",
              imageModel: "openai:gpt-image-2.6",
            },
          },
          { request: "json-gzip" },
        ),
      );
      await db.insert(schema.visualRenderAttempts).values({
        id: randomUUID(),
        operationId: crashOpId,
        generation: 1,
        provider: "openai",
        model: "gpt-image-2.6-sunburst",
        requestHash: "crash-req-hash",
        receipt: null,
        finishedAt: null,
      });
      let crashResumedCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          crashResumedCalls++;
          return new Response(
            JSON.stringify({
              data: [{ b64_json: validPng.toString("base64") }],
              usage: {
                input_tokens: 1000,
                output_tokens: 2000,
                input_tokens_details: { text_tokens: 500, image_tokens: 500, cached_tokens: 0 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-crash-recover-2" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      const crashOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: crashBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
        remainingBudgetUsd: 0.25,
      });
      expect(crashResumedCalls).toBe(1);
      expect(crashOutcome.rooms).toHaveLength(1);
      expect(crashOutcome.rooms[0]?.asset.id).toBe("main_arena");
      expect(crashOutcome.failures).toEqual([]);
      expect(crashOutcome.calls).toBe(2);
      expect(crashOutcome.unpricedCalls).toBe(1);
      expect(crashOutcome.estimatedCostUsd).toBeCloseTo(0.0665, 6);

      // Case 8 (F-001): Controlled pre-dispatch cancellations during request storage, after lock
      // acquisition, and immediately before reservation commit MUST roll back atomically with
      // zero provider calls, zero blank operations, and unchanged generation/attempt counts.
      const preStoreBuildId = `build-cancel-pre-store-${randomUUID().slice(0, 8)}`;
      const preStoreAbort = new AbortController();
      let preStoreCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          preStoreCalls++;
          throw new Error("No provider call expected on pre-store cancellation");
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: preStoreBuildId,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          signal: preStoreAbort.signal,
          hooksForTests: {
            beforeRequestStore: async () => {
              preStoreAbort.abort(new Error("cancel before request store"));
            },
          },
        }),
      ).rejects.toThrow("cancel before request store");
      expect(preStoreCalls).toBe(0);
      expect(
        await db
          .select({ id: schema.visualRenderOperations.id })
          .from(schema.visualRenderOperations)
          .where(
            and(
              eq(schema.visualRenderOperations.userId, "room-owner"),
              eq(schema.visualRenderOperations.operationKey, `puzzler-room:${preStoreBuildId}:main_arena`),
            ),
          ),
      ).toHaveLength(0);

      // Seed an interrupted gen-1 op, then abort (a) after lock acquisition and (b) before commit.
      const rollbackBuildId = `build-cancel-rollback-${randomUUID().slice(0, 8)}`;
      const seedAbort = new AbortController();
      globalThis.fetch = Object.assign(
        async () => {
          seedAbort.abort(new Error("initial preemption"));
          throw seedAbort.signal.reason;
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: rollbackBuildId,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          signal: seedAbort.signal,
        }),
      ).rejects.toThrow("initial preemption");

      for (const hookName of ["afterLockAcquired", "beforeReserveCommit", "afterReserveCommit"] as const) {
        const cancelCtrl = new AbortController();
        let hookFetchCalls = 0;
        globalThis.fetch = Object.assign(
          async () => {
            hookFetchCalls++;
            throw new Error(`No provider call expected when cancelled at ${hookName}`);
          },
          { preconnect: originalFetch.preconnect },
        );
        await expect(
          generateBuildRoomBackgrounds(db, {
            buildId: rollbackBuildId,
            ownerId: "room-owner",
            repositoryRoot: competitionRepositoryRoot,
            backgroundId: "influence/rooms-v1/lobby",
            design: { ...design, communication: [] },
            signal: cancelCtrl.signal,
            hooksForTests: {
              [hookName]: async () => {
                cancelCtrl.abort(new Error(`cancelled at ${hookName}`));
              },
            },
          }),
        ).rejects.toThrow(`cancelled at ${hookName}`);
        expect(hookFetchCalls).toBe(0);
        const [rbOp] = await db
          .select({ id: schema.visualRenderOperations.id, generation: schema.visualRenderOperations.generation })
          .from(schema.visualRenderOperations)
          .where(
            and(
              eq(schema.visualRenderOperations.userId, "room-owner"),
              eq(schema.visualRenderOperations.operationKey, `puzzler-room:${rollbackBuildId}:main_arena`),
            ),
          );
        expect(rbOp?.generation).toBe(1);
        const rbAttempts = await db
          .select({ id: schema.visualRenderAttempts.id })
          .from(schema.visualRenderAttempts)
          .where(eq(schema.visualRenderAttempts.operationId, rbOp!.id));
        expect(rbAttempts).toHaveLength(1);
      }

      // Also verify afterReserveCommit cancellation on a brand-new operation cleans up both
      // the undispatched attempt and the newly inserted blank operation row.
      const postCommitNewBuildId = `build-cancel-post-commit-new-${randomUUID().slice(0, 8)}`;
      const postCommitNewAbort = new AbortController();
      let postCommitNewCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          postCommitNewCalls++;
          throw new Error("No provider call expected on post-commit pre-fetch cancellation");
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: postCommitNewBuildId,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          signal: postCommitNewAbort.signal,
          hooksForTests: {
            afterReserveCommit: async () => {
              postCommitNewAbort.abort(new Error("cancelled after COMMIT before fetch"));
            },
          },
        }),
      ).rejects.toThrow("cancelled after COMMIT before fetch");
      expect(postCommitNewCalls).toBe(0);
      expect(
        await db
          .select({ id: schema.visualRenderOperations.id })
          .from(schema.visualRenderOperations)
          .where(
            and(
              eq(schema.visualRenderOperations.userId, "room-owner"),
              eq(schema.visualRenderOperations.operationKey, `puzzler-room:${postCommitNewBuildId}:main_arena`),
            ),
          ),
      ).toHaveLength(0);

      // Case 9 (F-002): Late successful gen-1 completion arriving between initial read and reservation
      // lock MUST be reclaimed under lock with ZERO new provider calls; and a stale/expired build lease
      // MUST fail with RoomBuildLeaseLostError without superseding a live attempt.
      const raceBuildId = `build-late-finish-race-${randomUUID().slice(0, 8)}`;
      const raceOpId = randomUUID();
      await db.insert(schema.visualRenderOperations).values(
        await storeFields(
          {
            id: raceOpId,
            gameId: null,
            userId: "room-owner",
            operationKey: `puzzler-room:${raceBuildId}:main_arena`,
            inputHash: "race-input-hash",
            generation: 1,
            request: {
              operation: "edit",
              background: "opaque",
              model: "gpt-image-2.6-sunburst",
              imageModel: "openai:gpt-image-2.6",
            },
          },
          { request: "json-gzip" },
        ),
      );
      await db.insert(schema.visualRenderAttempts).values({
        id: randomUUID(),
        operationId: raceOpId,
        generation: 1,
        provider: "openai",
        model: "gpt-image-2.6-sunburst",
        requestHash: "race-req-hash",
        receipt: null,
        finishedAt: null,
      });
      let lateFinishFetchCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          lateFinishFetchCalls++;
          throw new Error("No provider dispatch permitted when late gen-1 finish completes before lock");
        },
        { preconnect: originalFetch.preconnect },
      );
      const [raceOpRow] = await db
        .select()
        .from(schema.visualRenderOperations)
        .where(eq(schema.visualRenderOperations.id, raceOpId));
      const lateFinishOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: raceBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
        hooksForTests: {
          beforeReserveTransaction: async () => {
            await visualImageJournal(db, { ...raceOpRow!, request: null }).finish(
              {
                provider: "openai",
                model: "gpt-image-2.6-sunburst",
                requestHash: "race-req-hash",
                requestId: "req-late-win-1",
                status: 200,
                elapsedMs: 120,
                usage: {
                  input_tokens: 1000,
                  output_tokens: 2000,
                  input_tokens_details: { text_tokens: 500, image_tokens: 500, cached_tokens: 0 },
                },
                chargeUncertain: false,
              },
              validPng,
            );
          },
        },
      });
      expect(lateFinishFetchCalls).toBe(0);
      expect(lateFinishOutcome.rooms).toHaveLength(1);
      expect(lateFinishOutcome.calls).toBe(1);
      expect(lateFinishOutcome.estimatedCostUsd).toBeCloseTo(0.0665, 6);
      const [raceOpAfter] = await db
        .select({ generation: schema.visualRenderOperations.generation })
        .from(schema.visualRenderOperations)
        .where(eq(schema.visualRenderOperations.id, raceOpId));
      expect(raceOpAfter?.generation).toBe(1);

      // Overlapping resume with stale build lease must fail closed without touching an active attempt.
      const leaseBuildId = `build-lease-fence-${randomUUID().slice(0, 8)}`;
      const leaseOpId = randomUUID();
      await db.insert(schema.competitionBuilds).values({
        id: leaseBuildId,
        ownerId: "room-owner",
        requestId: `req-${leaseBuildId}`,
        requestHash: canonicalDigest({ buildId: leaseBuildId }),
        stage: "authoring",
        ownerEpoch: "active-epoch-2",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        input: await storeJson({ kind: "new" }),
        checkpoint: await storeJson({}),
      });
      await db.insert(schema.visualRenderOperations).values(
        await storeFields(
          {
            id: leaseOpId,
            gameId: null,
            userId: "room-owner",
            operationKey: `puzzler-room:${leaseBuildId}:main_arena`,
            inputHash: "lease-input-hash",
            generation: 1,
            request: {
              operation: "edit",
              background: "opaque",
              model: "gpt-image-2.6-sunburst",
              imageModel: "openai:gpt-image-2.6",
            },
          },
          { request: "json-gzip" },
        ),
      );
      await db.insert(schema.visualRenderAttempts).values({
        id: randomUUID(),
        operationId: leaseOpId,
        generation: 1,
        provider: "openai",
        model: "gpt-image-2.6-sunburst",
        requestHash: "lease-req-hash",
        receipt: null,
        finishedAt: null,
      });
      let staleLeaseFetchCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          staleLeaseFetchCalls++;
          throw new Error("Stale lease worker must never dispatch");
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: leaseBuildId,
          ownerId: "room-owner",
          ownerEpoch: "stale-epoch-1",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
        }),
      ).rejects.toBeInstanceOf(RoomBuildLeaseLostError);
      expect(staleLeaseFetchCalls).toBe(0);
      const [leaseOpAfter] = await db
        .select({ generation: schema.visualRenderOperations.generation })
        .from(schema.visualRenderOperations)
        .where(eq(schema.visualRenderOperations.id, leaseOpId));
      expect(leaseOpAfter?.generation).toBe(1);

      // F-002 (a): Cancelled build retaining matching ownerEpoch and future leaseExpiresAt MUST be rejected.
      const cancelledBuildId = `build-lease-cancelled-${randomUUID().slice(0, 8)}`;
      await db.insert(schema.competitionBuilds).values({
        id: cancelledBuildId,
        ownerId: "room-owner",
        requestId: `req-${cancelledBuildId}`,
        requestHash: canonicalDigest({ buildId: cancelledBuildId }),
        stage: "cancelled",
        ownerEpoch: "matching-epoch-1",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        input: await storeJson({ kind: "new" }),
        checkpoint: await storeJson({}),
      });
      let cancelledBuildCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          cancelledBuildCalls++;
          throw new Error("Cancelled build must never dispatch room generation");
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: cancelledBuildId,
          ownerId: "room-owner",
          ownerEpoch: "matching-epoch-1",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
        }),
      ).rejects.toBeInstanceOf(RoomBuildLeaseLostError);
      expect(cancelledBuildCalls).toBe(0);

      // F-002 (b): Lease expiring in wall-clock time while reservation is in-flight before COMMIT
      // MUST fail closed via clock_timestamp() revalidation and roll back cleanly.
      const expiringBuildId = `build-lease-expiring-${randomUUID().slice(0, 8)}`;
      await db.insert(schema.competitionBuilds).values({
        id: expiringBuildId,
        ownerId: "room-owner",
        requestId: `req-${expiringBuildId}`,
        requestHash: canonicalDigest({ buildId: expiringBuildId }),
        stage: "authoring",
        ownerEpoch: "expiring-epoch-1",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        input: await storeJson({ kind: "new" }),
        checkpoint: await storeJson({}),
      });
      let expiringLeaseCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          expiringLeaseCalls++;
          throw new Error("Expired lease must never dispatch room generation");
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: expiringBuildId,
          ownerId: "room-owner",
          ownerEpoch: "expiring-epoch-1",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          hooksForTests: {
            beforeReserveCommit: async () => {
              // Expire lease out-of-band on a separate connection while reservation tx is open.
              await db
                .update(schema.competitionBuilds)
                .set({ leaseExpiresAt: new Date(Date.now() - 5_000) })
                .where(eq(schema.competitionBuilds.id, expiringBuildId));
            },
          },
        }),
      ).rejects.toBeInstanceOf(RoomBuildLeaseLostError);
      expect(expiringLeaseCalls).toBe(0);
      expect(
        await db
          .select({ id: schema.visualRenderOperations.id })
          .from(schema.visualRenderOperations)
          .where(
            and(
              eq(schema.visualRenderOperations.userId, "room-owner"),
              eq(schema.visualRenderOperations.operationKey, `puzzler-room:${expiringBuildId}:main_arena`),
            ),
          ),
      ).toHaveLength(0);

      // F-002 (c): Lease expiring during COMMIT (without aborting signal) MUST release the
      // undispatched reservation and reject with RoomBuildLeaseLostError before fetch.
      const postCommitExpiryBuildId = `build-lease-post-commit-exp-${randomUUID().slice(0, 8)}`;
      await db.insert(schema.competitionBuilds).values({
        id: postCommitExpiryBuildId,
        ownerId: "room-owner",
        requestId: `req-${postCommitExpiryBuildId}`,
        requestHash: canonicalDigest({ buildId: postCommitExpiryBuildId }),
        stage: "authoring",
        ownerEpoch: "post-commit-epoch-1",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        input: await storeJson({ kind: "new" }),
        checkpoint: await storeJson({}),
      });
      let postCommitExpiryCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          postCommitExpiryCalls++;
          throw new Error("Post-COMMIT expired lease must never dispatch fetch");
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: postCommitExpiryBuildId,
          ownerId: "room-owner",
          ownerEpoch: "post-commit-epoch-1",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          hooksForTests: {
            afterReserveCommit: async () => {
              await db
                .update(schema.competitionBuilds)
                .set({ leaseExpiresAt: new Date(Date.now() - 5_000) })
                .where(eq(schema.competitionBuilds.id, postCommitExpiryBuildId));
            },
          },
        }),
      ).rejects.toBeInstanceOf(RoomBuildLeaseLostError);
      expect(postCommitExpiryCalls).toBe(0);
      expect(
        await db
          .select({ id: schema.visualRenderOperations.id })
          .from(schema.visualRenderOperations)
          .where(
            and(
              eq(schema.visualRenderOperations.userId, "room-owner"),
              eq(schema.visualRenderOperations.operationKey, `puzzler-room:${postCommitExpiryBuildId}:main_arena`),
            ),
          ),
      ).toHaveLength(0);

      // F-002 (d): Waiting on a concurrent FOR UPDATE lock on an UNCHANGED build row past
      // wall-clock expiry MUST still fail closed after the lock is acquired.
      const lockWaitBuildId = `build-lease-lock-wait-${randomUUID().slice(0, 8)}`;
      await db.insert(schema.competitionBuilds).values({
        id: lockWaitBuildId,
        ownerId: "room-owner",
        requestId: `req-${lockWaitBuildId}`,
        requestHash: canonicalDigest({ buildId: lockWaitBuildId }),
        stage: "authoring",
        ownerEpoch: "lock-wait-epoch-1",
        leaseExpiresAt: new Date(Date.now() + 350),
        input: await storeJson({ kind: "new" }),
        checkpoint: await storeJson({}),
      });
      let lockWaitCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          lockWaitCalls++;
          throw new Error("Lease expired during FOR SHARE lock wait must never dispatch fetch");
        },
        { preconnect: originalFetch.preconnect },
      );
      let lockerAcquired!: () => void;
      const lockerReady = new Promise<void>((resolve) => {
        lockerAcquired = resolve;
      });
      const blockerTx = db.transaction(async (tx) => {
        await tx
          .select({ id: schema.competitionBuilds.id })
          .from(schema.competitionBuilds)
          .where(eq(schema.competitionBuilds.id, lockWaitBuildId))
          .for("update");
        lockerAcquired();
        // Hold lock without modifying the row until wall-clock expiry has elapsed.
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      await lockerReady;
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: lockWaitBuildId,
          ownerId: "room-owner",
          ownerEpoch: "lock-wait-epoch-1",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
        }),
      ).rejects.toBeInstanceOf(RoomBuildLeaseLostError);
      await blockerTx;
      expect(lockWaitCalls).toBe(0);
      expect(
        await db
          .select({ id: schema.visualRenderOperations.id })
          .from(schema.visualRenderOperations)
          .where(
            and(
              eq(schema.visualRenderOperations.userId, "room-owner"),
              eq(schema.visualRenderOperations.operationKey, `puzzler-room:${lockWaitBuildId}:main_arena`),
            ),
          ),
      ).toHaveLength(0);

      // Case 10 (F-003): Cumulative 2-call provider ceiling holds across BOTH multi-provider fallback
      // sequences when both GEMINI_API_KEY and OPENAI_API_KEY are configured:
      // (a) Gen 1 primary 503 + fallback aborted -> resume MUST NOT issue a 3rd call.
      // (b) Gen 1 primary aborted -> resume gen 2 primary 503 -> fallback MUST NOT issue a 3rd call.
      process.env.GEMINI_API_KEY = "sk-test-gemini-f003";
      process.env.OPENAI_API_KEY = "sk-test-openai-f003";

      const fallbackSeqA = `build-f003-a-${randomUUID().slice(0, 8)}`;
      const fallbackAbortA = new AbortController();
      let callsA = 0;
      globalThis.fetch = Object.assign(
        async () => {
          callsA++;
          if (callsA === 1) {
            return new Response("Service unavailable", { status: 503 });
          }
          fallbackAbortA.abort(new Error("fallback preempted"));
          throw fallbackAbortA.signal.reason;
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: fallbackSeqA,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          signal: fallbackAbortA.signal,
        }),
      ).rejects.toThrow("fallback preempted");
      expect(callsA).toBe(2);

      const resumedA = await generateBuildRoomBackgrounds(db, {
        buildId: fallbackSeqA,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });
      expect(callsA).toBe(2);
      expect(resumedA.rooms).toHaveLength(0);
      expect(resumedA.calls).toBe(2);
      expect(resumedA.failures[0]).toContain("preemption recovery limit exhausted");

      const fallbackSeqB = `build-f003-b-${randomUUID().slice(0, 8)}`;
      const primaryAbortB = new AbortController();
      let callsB = 0;
      globalThis.fetch = Object.assign(
        async () => {
          callsB++;
          if (callsB === 1) {
            primaryAbortB.abort(new Error("primary preempted"));
            throw primaryAbortB.signal.reason;
          }
          return new Response("Service unavailable", { status: 503 });
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: fallbackSeqB,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          signal: primaryAbortB.signal,
        }),
      ).rejects.toThrow("primary preempted");
      expect(callsB).toBe(1);

      const resumedB = await generateBuildRoomBackgrounds(db, {
        buildId: fallbackSeqB,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });
      // Gen 2 primary ran (callsB === 2) and returned 503; fallback MUST be blocked by the 2-call ceiling.
      expect(callsB).toBe(2);
      expect(resumedB.rooms).toHaveLength(0);
      expect(resumedB.calls).toBe(2);
      expect(resumedB.failures[0]).toContain("preemption recovery limit exhausted");

      // Case 10b (F-006): Confirmed primary moderation block MUST still permit cross-provider fallback
      // under the engine's default availability_and_moderation fallback policy (matching visualImageJournal).
      const moderationFallbackBuildId = `build-f006-mod-${randomUUID().slice(0, 8)}`;
      let modFallbackCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          modFallbackCalls++;
          if (modFallbackCalls === 1) {
            return new Response(
              JSON.stringify({
                error: { code: 400, message: "Request blocked by safety policy", status: "INVALID_ARGUMENT" },
              }),
              { status: 400, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              data: [{ b64_json: validPng.toString("base64") }],
              usage: {
                input_tokens: 1000,
                output_tokens: 2000,
                input_tokens_details: { text_tokens: 500, image_tokens: 500, cached_tokens: 0 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-mod-fallback-2" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      const modFallbackOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: moderationFallbackBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });
      expect(modFallbackCalls).toBe(2);
      expect(modFallbackOutcome.rooms).toHaveLength(1);
      expect(modFallbackOutcome.rooms[0]?.asset.id).toBe("main_arena");
      expect(modFallbackOutcome.failures).toEqual([]);
      expect(modFallbackOutcome.calls).toBe(2);

      // Case 10c (F-007): When primary returns an eligible 503 and shutdown cancels the fallback
      // reservation during COMMIT (2nd afterReserveCommit), cleanup deletes the undispatched fallback
      // attempt leaving 1 primary attempt; resuming MUST run the permitted fallback directly without
      // redispatching primary and succeed with exactly 2 cumulative provider calls.
      const fallbackResumeBuildId = `build-f007-fb-resume-${randomUUID().slice(0, 8)}`;
      const fallbackResumeAbort = new AbortController();
      let afterCommitCount = 0;
      let run1FetchCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          run1FetchCalls++;
          return new Response("Service unavailable", { status: 503 });
        },
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: fallbackResumeBuildId,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          signal: fallbackResumeAbort.signal,
          hooksForTests: {
            afterReserveCommit: async () => {
              afterCommitCount++;
              if (afterCommitCount === 2) {
                fallbackResumeAbort.abort(new Error("shutdown during fallback COMMIT"));
              }
            },
          },
        }),
      ).rejects.toThrow("shutdown during fallback COMMIT");
      expect(run1FetchCalls).toBe(1);
      const [fbResumeOp] = await db
        .select({ id: schema.visualRenderOperations.id, generation: schema.visualRenderOperations.generation })
        .from(schema.visualRenderOperations)
        .where(
          and(
            eq(schema.visualRenderOperations.userId, "room-owner"),
            eq(schema.visualRenderOperations.operationKey, `puzzler-room:${fallbackResumeBuildId}:main_arena`),
          ),
        );
      expect(fbResumeOp?.generation).toBe(1);
      const fbAttemptsAfterCancel = await db
        .select({ provider: schema.visualRenderAttempts.provider })
        .from(schema.visualRenderAttempts)
        .where(eq(schema.visualRenderAttempts.operationId, fbResumeOp!.id));
      expect(fbAttemptsAfterCancel.map((row) => row.provider)).toEqual(["google"]);

      let run2FetchUrls: string[] = [];
      globalThis.fetch = Object.assign(
        async (url: unknown) => {
          run2FetchUrls.push(String(url));
          return new Response(
            JSON.stringify({
              data: [{ b64_json: validPng.toString("base64") }],
              usage: {
                input_tokens: 1000,
                output_tokens: 2000,
                input_tokens_details: { text_tokens: 500, image_tokens: 500, cached_tokens: 0 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-fb-resume-2" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      const fbResumedOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: fallbackResumeBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });
      expect(run2FetchUrls).toHaveLength(1);
      expect(run2FetchUrls[0]).toContain("api.openai.com");
      expect(fbResumedOutcome.rooms).toHaveLength(1);
      expect(fbResumedOutcome.rooms[0]?.asset.id).toBe("main_arena");
      expect(fbResumedOutcome.failures).toEqual([]);
      expect(fbResumedOutcome.calls).toBe(2);
      expect(fbResumedOutcome.estimatedCostUsd).toBeCloseTo(0.0665, 6);
      const fbAttemptsAfterResume = await db
        .select({ provider: schema.visualRenderAttempts.provider, generation: schema.visualRenderAttempts.generation })
        .from(schema.visualRenderAttempts)
        .where(eq(schema.visualRenderAttempts.operationId, fbResumeOp!.id));
      expect(fbAttemptsAfterResume).toHaveLength(2);
      expect(fbAttemptsAfterResume.map((row) => row.provider).sort()).toEqual(["google", "openai"]);

      // Case 10d (F-008): If the post-COMMIT lease read throws a transient DB error right after
      // a fallback reservation commits, the undispatched fallback attempt MUST still be released
      // so the next resume recovers via fallback with exactly 2 cumulative provider calls.
      const f008BuildId = `build-f008-lease-err-${randomUUID().slice(0, 8)}`;
      await db.insert(schema.competitionBuilds).values({
        id: f008BuildId,
        ownerId: "room-owner",
        requestId: `req-${f008BuildId}`,
        requestHash: canonicalDigest({ buildId: f008BuildId }),
        stage: "authoring",
        ownerEpoch: "f008-epoch-1",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        input: await storeJson({ kind: "new" }),
        checkpoint: await storeJson({}),
      });
      let f008LeaseChecks = 0;
      let f008Run1Calls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          f008Run1Calls++;
          return new Response("Service unavailable", { status: 503 });
        },
        { preconnect: originalFetch.preconnect },
      );
      const f008FailedOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: f008BuildId,
        ownerId: "room-owner",
        ownerEpoch: "f008-epoch-1",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
        hooksForTests: {
          beforePostCommitLeaseCheck: async () => {
            f008LeaseChecks++;
            if (f008LeaseChecks === 2) {
              throw new Error("simulated post-COMMIT lease read timeout");
            }
          },
        },
      });
      expect(f008Run1Calls).toBe(1);
      expect(f008FailedOutcome.rooms).toHaveLength(0);
      expect(f008FailedOutcome.calls).toBe(1);
      expect(f008FailedOutcome.failures[0]).toContain("simulated post-COMMIT lease read timeout");
      const [f008Op] = await db
        .select({ id: schema.visualRenderOperations.id })
        .from(schema.visualRenderOperations)
        .where(
          and(
            eq(schema.visualRenderOperations.userId, "room-owner"),
            eq(schema.visualRenderOperations.operationKey, `puzzler-room:${f008BuildId}:main_arena`),
          ),
        );
      const f008AttemptsAfterErr = await db
        .select({ provider: schema.visualRenderAttempts.provider })
        .from(schema.visualRenderAttempts)
        .where(eq(schema.visualRenderAttempts.operationId, f008Op!.id));
      expect(f008AttemptsAfterErr.map((row) => row.provider)).toEqual(["google"]);

      let f008Run2Urls: string[] = [];
      globalThis.fetch = Object.assign(
        async (url: unknown) => {
          f008Run2Urls.push(String(url));
          return new Response(
            JSON.stringify({
              data: [{ b64_json: validPng.toString("base64") }],
              usage: {
                input_tokens: 1000,
                output_tokens: 2000,
                input_tokens_details: { text_tokens: 500, image_tokens: 500, cached_tokens: 0 },
              },
            }),
            { status: 200, headers: { "content-type": "application/json", "x-request-id": "req-f008-recover-2" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      const f008RecoveredOutcome = await generateBuildRoomBackgrounds(db, {
        buildId: f008BuildId,
        ownerId: "room-owner",
        ownerEpoch: "f008-epoch-1",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });
      expect(f008Run2Urls).toHaveLength(1);
      expect(f008Run2Urls[0]).toContain("api.openai.com");
      expect(f008RecoveredOutcome.rooms).toHaveLength(1);
      expect(f008RecoveredOutcome.calls).toBe(2);
      expect(f008RecoveredOutcome.failures).toEqual([]);

      // Case 11 (F-004): response.text() interruption qualifies for preemption recovery ONLY on
      // non-definitive responses (e.g. HTTP 200), NEVER on definitive HTTP 400 rejections, and an
      // AbortError thrown while the caller signal is still active MUST NOT qualify as preemption.
      delete process.env.GEMINI_API_KEY;
      process.env.OPENAI_API_KEY = "sk-test-room-reconcile";

      const makeBodyAbortResponse = (status: number, controller: AbortController) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(streamController) {
              controller.abort(new Error(`body stream aborted on HTTP ${status}`));
              streamController.error(controller.signal.reason);
            },
          }),
          { status, headers: { "content-type": "application/json" } },
        );

      // (a) HTTP 200 response.text() aborted -> recovers on resume!
      const body200BuildId = `build-f004-200-${randomUUID().slice(0, 8)}`;
      const body200Abort = new AbortController();
      globalThis.fetch = Object.assign(
        async () => makeBodyAbortResponse(200, body200Abort),
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: body200BuildId,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          signal: body200Abort.signal,
        }),
      ).rejects.toThrow("body stream aborted on HTTP 200");
      let body200ResumeCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          body200ResumeCalls++;
          return new Response(
            JSON.stringify({
              data: [{ b64_json: validPng.toString("base64") }],
              usage: { input_tokens: 100, output_tokens: 200, input_tokens_details: { text_tokens: 50, image_tokens: 50, cached_tokens: 0 } },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
        { preconnect: originalFetch.preconnect },
      );
      const body200Outcome = await generateBuildRoomBackgrounds(db, {
        buildId: body200BuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });
      expect(body200ResumeCalls).toBe(1);
      expect(body200Outcome.rooms).toHaveLength(1);

      // (b) HTTP 400 response.text() aborted -> stays fenced on resume!
      const body400BuildId = `build-f004-400-${randomUUID().slice(0, 8)}`;
      const body400Abort = new AbortController();
      globalThis.fetch = Object.assign(
        async () => makeBodyAbortResponse(400, body400Abort),
        { preconnect: originalFetch.preconnect },
      );
      await expect(
        generateBuildRoomBackgrounds(db, {
          buildId: body400BuildId,
          ownerId: "room-owner",
          repositoryRoot: competitionRepositoryRoot,
          backgroundId: "influence/rooms-v1/lobby",
          design: { ...design, communication: [] },
          signal: body400Abort.signal,
        }),
      ).rejects.toThrow("body stream aborted on HTTP 400");
      let body400ResumeCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          body400ResumeCalls++;
          throw new Error("Definitive HTTP 400 must not retry as preemption");
        },
        { preconnect: originalFetch.preconnect },
      );
      const body400Outcome = await generateBuildRoomBackgrounds(db, {
        buildId: body400BuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });
      expect(body400ResumeCalls).toBe(0);
      expect(body400Outcome.rooms).toHaveLength(0);
      expect(body400Outcome.failures[0]).toContain("needs recovery before another paid request");

      // (c) DOMException AbortError while caller signal is still active -> stays fenced on resume!
      const activeSignalBuildId = `build-f004-active-abort-${randomUUID().slice(0, 8)}`;
      const activeSignalCtrl = new AbortController();
      globalThis.fetch = Object.assign(
        async () => {
          throw new DOMException("Provider transport aborted", "AbortError");
        },
        { preconnect: originalFetch.preconnect },
      );
      const activeAbortFirst = await generateBuildRoomBackgrounds(db, {
        buildId: activeSignalBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
        signal: activeSignalCtrl.signal,
      });
      expect(activeAbortFirst.rooms).toHaveLength(0);
      let activeAbortResumeCalls = 0;
      globalThis.fetch = Object.assign(
        async () => {
          activeAbortResumeCalls++;
          throw new Error("AbortError with active caller signal must not retry as preemption");
        },
        { preconnect: originalFetch.preconnect },
      );
      const activeAbortResumed = await generateBuildRoomBackgrounds(db, {
        buildId: activeSignalBuildId,
        ownerId: "room-owner",
        repositoryRoot: competitionRepositoryRoot,
        backgroundId: "influence/rooms-v1/lobby",
        design: { ...design, communication: [] },
      });
      expect(activeAbortResumeCalls).toBe(0);
      expect(activeAbortResumed.rooms).toHaveLength(0);
      expect(activeAbortResumed.failures[0]).toContain("needs recovery before another paid request");
    } finally {
      globalThis.fetch = originalFetch;
      if (savedGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = savedGemini;
      if (savedOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedOpenAi;
    }
  });

  test("A-8: version pruning locks competition_versions FOR UPDATE so concurrent qualification admission serializes instead of being silently deleted", async () => {
    const ownerId = `a8-race-owner-${randomUUID().slice(0, 8)}`;
    await db.insert(schema.users).values({ id: ownerId, displayName: "A-8 Race Owner" });
    const compId = `comp-a8-race-${randomUUID().slice(0, 8)}`;
    const versionDigest = `sha256:${"6".repeat(64)}`;
    await db.insert(schema.competitions).values({
      id: compId,
      ownerId,
      slug: compId,
      title: "Concurrent Qualification Race Competition",
      specification: await storeText("Race test spec"),
    });
    await db.insert(schema.competitionVersions).values({
      digest: versionDigest,
      competitionId: compId,
      version: 1,
      status: "candidate",
      manifest: await storeJson({ version: 1, title: "Race Candidate" } as unknown as CompetitionManifest),
      files: await storeJson([]),
      qualification: await storeJson({ status: "pending" }),
    });

    const dryRun = await retireLegacyPuzzlerMatches(db, {
      apply: false,
      allLegacyPuzzler: true,
    });
    expect(dryRun.plannedVersionDigests).toContain(versionDigest);
    expect(dryRun.blockers).toEqual([]);

    let reachedDeleteBoundary!: () => void;
    const atDeleteBoundary = new Promise<void>((resolve) => {
      reachedDeleteBoundary = resolve;
    });
    let releaseDelete!: () => void;
    const allowDelete = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });

    const tx1 = retireLegacyPuzzlerMatches(db, {
      apply: true,
      allLegacyPuzzler: true,
      expectedGames: dryRun.matchedGames.length,
      expectedInventoryDigest: dryRun.inventoryDigest,
      onAfterBlockerCheckForTests: async () => {
        reachedDeleteBoundary();
        await allowDelete;
      },
    });

    await atDeleteBoundary;

    // Transaction 2 attempts to admit a version-only qualification job while Tx1 sits between
    // blocker inspection and deletion. Because Tx1 holds FOR UPDATE on competition_versions(digest),
    // Postgres FK FOR KEY SHARE MUST block Tx2 until Tx1 commits, then reject Tx2 with FK violation.
    let tx2Settled = false;
    const archivePayload = await storeBinary(Buffer.from("qualify-zip"));
    const tx2 = db
      .transaction(async (tx) => {
        await tx.insert(schema.puzzlerPackageJobs).values({
          id: randomUUID(),
          kind: "qualify",
          stage: "queued",
          actorId: ownerId,
          sourceDigest: `sha256:${"7".repeat(64)}`,
          baseDigest: `sha256:${"8".repeat(64)}`,
          archive: archivePayload,
          versionDigest,
          gameId: null,
        });
      })
      .then(
        () => {
          tx2Settled = true;
          return { ok: true as const };
        },
        (error: unknown) => {
          tx2Settled = true;
          return { ok: false as const, error };
        },
      );

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(tx2Settled).toBe(false);

    releaseDelete();
    const retired = await tx1;
    expect(retired.applied).toBe(true);
    expect(retired.prunedVersionDigests).toContain(versionDigest);

    const tx2Result = await tx2;
    expect(tx2Result.ok).toBe(false);
    const remainingJobs = await db
      .select()
      .from(schema.puzzlerPackageJobs)
      .where(eq(schema.puzzlerPackageJobs.versionDigest, versionDigest));
    expect(remainingJobs).toHaveLength(0);
  });

  test("F-005: Puzzler assetDigests MCP snapshot schema matches decodePuzzlerProductionSnapshot exactly across all three editorial tools", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const baseSnapshot = {
      projectionVersion: 1,
      gameId: "puzzler-game-1",
      gameKind: "puzzler",
      audience: "omniscient",
      thinking: true,
      throughEventSequence: 5,
      versionDigest: digest,
      sourceDigest: digest,
      publicationCutoff: new Date(Date.now() - 1_000).toISOString(),
      sourceHash: digest,
    };

    const assertParity = (snapshot: Record<string, unknown>, shouldAccept: boolean) => {
      const toolInputs: Array<[Parameters<typeof validateEditorialInput>[0], Record<string, unknown>]> = [
        ["read_production_moments", { gameIdOrSlug: "puzzler-game-1", audience: "omniscient", thinking: true, snapshot }],
        [
          "update_production_moment_tags",
          { gameIdOrSlug: "puzzler-game-1", audience: "omniscient", thinking: true, snapshot, momentId: "event-1-1", expectedRevision: 0, set: {}, remove: [] },
        ],
        [
          "preview_production_cut",
          {
            gameIdOrSlug: "puzzler-game-1",
            audience: "omniscient",
            thinking: true,
            snapshot,
            recipe: { mode: "recipe", thinking: true, base: "full", policies: {} },
            music: false,
            volume: 0.5,
          },
        ],
      ];

      if (shouldAccept) {
        expect(() => decodePuzzlerProductionSnapshot(snapshot)).not.toThrow();
        for (const [tool, input] of toolInputs) {
          expect(() => validateEditorialInput(tool, input)).not.toThrow();
        }
      } else {
        expect(() => decodePuzzlerProductionSnapshot(snapshot)).toThrow(PuzzlerProductionSourceError);
        for (const [tool, input] of toolInputs) {
          expect(() => validateEditorialInput(tool, input)).toThrow();
        }
      }
    };

    // Accepted cases: omitted, empty map, 32 entries, 128-char ASCII key, 64/65/128 supplementary Unicode code points
    assertParity(baseSnapshot, true);
    assertParity({ ...baseSnapshot, assetDigests: {} }, true);
    assertParity(
      {
        ...baseSnapshot,
        assetDigests: Object.fromEntries(Array.from({ length: 32 }, (_, idx) => [`asset_${idx}`, digest])),
      },
      true,
    );
    assertParity({ ...baseSnapshot, assetDigests: { ["a".repeat(128)]: digest } }, true);
    assertParity({ ...baseSnapshot, assetDigests: { ["🎭".repeat(64)]: digest } }, true);
    assertParity({ ...baseSnapshot, assetDigests: { ["🎭".repeat(65)]: digest } }, true);
    assertParity({ ...baseSnapshot, assetDigests: { ["🎭".repeat(128)]: digest } }, true);

    // Rejected cases: 33 entries, empty key, 129-char ASCII key, 129 Unicode code points, malformed digest, unknown snapshot field
    assertParity(
      {
        ...baseSnapshot,
        assetDigests: Object.fromEntries(Array.from({ length: 33 }, (_, idx) => [`asset_${idx}`, digest])),
      },
      false,
    );
    assertParity({ ...baseSnapshot, assetDigests: { "": digest } }, false);
    assertParity({ ...baseSnapshot, assetDigests: { ["a".repeat(129)]: digest } }, false);
    assertParity({ ...baseSnapshot, assetDigests: { ["🎭".repeat(129)]: digest } }, false);
    assertParity({ ...baseSnapshot, assetDigests: { main_arena: "not-a-digest" } }, false);
    assertParity({ ...baseSnapshot, unknownExtraField: true }, false);
  });
});
