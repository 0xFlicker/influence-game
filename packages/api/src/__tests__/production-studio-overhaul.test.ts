import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { Phase } from "@influence/engine";
import { completedWerewolfResultsFixture as werewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { projectWerewolfProductionWatch } from "@influence/engine/werewolf/watch";
import { planVisualScene } from "@influence/engine/visual-scene-plan";
import { assembleProductionCatalog } from "@influence/engine/production-moments";
import { buildInfluenceProductionSources } from "@influence/engine/production-moments/influence-source";
import { decodeBulkMomentAnnotationResponse } from "@influence/engine/production-studio-contracts";
import type { RenderExecution } from "@influence/engine/render-execution-config";
import { schema, type DrizzleDB } from "../db/index.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createVisualReplayProductionRoutes } from "../routes/visual-replay-production.js";
import { createRenderJobRoutes } from "../routes/render-jobs.js";
import { createAudioRoutes } from "../routes/audio.js";
import { appendGameEvents } from "../services/game-events.js";
import {
  buildInfluenceProductionSourceSnapshot,
  getInfluenceProductionSnapshotCacheStats,
  readInfluenceProductionSource,
} from "../services/influence-production-source.js";
import {
  buildWerewolfProductionSourceSnapshot,
  getWerewolfProductionSnapshotCacheStats,
  readWerewolfProductionCharacter,
  readWerewolfProductionMedia,
  readWerewolfProductionSource,
} from "../services/werewolf-production-source.js";
import { productionMomentContent } from "../services/production-moment-content.js";
import { readAudioSource } from "../services/audio-source.js";
import { previewAudioTrack, queueAudioBackfill, runAudioTrack } from "../services/audio-tracks.js";
import { readPublishedAudioBytes } from "../services/audio-publication.js";
import { freezeProductionSelection } from "../services/production-export-selection.js";
import { renderJob } from "../services/render-jobs.js";
import { prepareRenderOrderJob } from "../services/production-render-order.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import { setPayloadObjectStoreForTests } from "../services/payload-storage.js";
import { setRenderObjectStorageForTests } from "../services/render-object-storage.js";
import { storeVisualArtifact } from "../services/visual-scene-store.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { productionEditorial } from "../services/production-editorial.js";
import { writeProductionRender } from "../game-mcp/render-order-contracts.js";
import { WEREWOLF_AUTO_PUBLISHER } from "../services/werewolf-production.js";
import {
  createResolvedRoundCanonicalEventFixture,
  insertGame,
  insertOwner,
  insertRetrospectiveTranscriptFixture,
  withJuryWinner,
  withRetrospective,
} from "./durable-run-test-utils.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { testPayloadStore } from "./payload-test-store.js";
import { setupTestDB } from "./test-utils.js";

const cloudExecution: RenderExecution = {
  environment: "staging",
  mode: "remote",
  network: "direct",
  configDigest: `sha256:${"a".repeat(64)}`,
  targets: { trailer: "aws-batch", "studio-export": "aws-batch" },
};
const baseSettings = {
  width: 640,
  height: 360,
  fps: 24,
  reducedMotion: false,
  music: false,
  volume: 1,
  profile: { ending: "finish-score" as const, overrides: {} },
};

const savedEnv = {
  JWT_SECRET: process.env.JWT_SECRET,
  RENDER_JOB_SECRET: process.env.RENDER_JOB_SECRET,
  RENDER_JOB_WORKER_DIGEST: process.env.RENDER_JOB_WORKER_DIGEST,
  HOUSE_ASYNC_JOBS_QUEUE_URL: process.env.HOUSE_ASYNC_JOBS_QUEUE_URL,
};

let db: DrizzleDB;
let app: Hono<AuthEnv>;
let producerToken: string;
let sysopToken: string;

beforeEach(async () => {
  db = await setupTestDB();
  process.env.JWT_SECRET = "studio-overhaul-test-secret";
  process.env.RENDER_JOB_SECRET = "studio-overhaul-render-secret-32chars";
  process.env.RENDER_JOB_WORKER_DIGEST = `sha256:${"a".repeat(64)}`;
  delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;

  await db.insert(schema.users).values([
    { id: "overhaul-producer", displayName: "Producer" },
    { id: "overhaul-sysop", displayName: "SysopOnly" },
  ]);
  await grantTestAuthority(db, "overhaul-producer", [], "producer");
  await grantTestAuthority(db, "overhaul-sysop", ["view_admin", "manage_roles"], "sysop");
  producerToken = await createSessionToken("overhaul-producer", { roles: ["producer"] });
  sysopToken = await createSessionToken("overhaul-sysop", { roles: ["sysop"], permissions: ["view_admin", "manage_roles"] });

  app = new Hono<AuthEnv>();
  app.route("/", createVisualReplayProductionRoutes(db));
  app.route("/", createProductionStudioRoutes(db, { execution: cloudExecution }));
  app.route("/", createRenderJobRoutes(db, { execution: cloudExecution }));
  app.route("/", createAudioRoutes(db));

  setRenderObjectStorageForTests({
    upload: async () => ({ url: "https://storage.invalid/upload", headers: {} }),
    download: async () => "https://storage.invalid/download",
    verify: async () => {},
  });
});

afterEach(() => {
  setCloudJobTransportForTests(null);
  setPayloadObjectStoreForTests(testPayloadStore);
  setRenderObjectStorageForTests(undefined);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function seedInfluenceWithDiary(id = "overhaul-influence") {
  const gameId = await insertGame(db, { id, slug: id, status: "completed" });
  await db.insert(schema.gamePlayers).values(
    ["atlas", "echo", "mira", "nyx"].map(playerId => ({
      id: playerId,
      gameId,
      persona: JSON.stringify({ name: playerId[0]!.toUpperCase() + playerId.slice(1), personality: "Strategic" }),
      agentConfig: "{}",
    })),
  );
  const ownerEpoch = await insertOwner(db, gameId);
  const competition = withJuryWinner(createResolvedRoundCanonicalEventFixture(gameId), "mira");
  const events = withRetrospective(competition, 1000);
  await appendGameEvents(db, { gameId, ownerEpoch, events });
  await insertRetrospectiveTranscriptFixture(db, events);

  const [speech1, speech2, diaryQuestion, diaryAnswer, rawDiary] = await db.insert(schema.transcripts).values([
    { gameId, round: 1, phase: Phase.LOBBY, scope: "public", fromPlayerId: "atlas", speakerPlayerId: "atlas", text: "Public lobby opening.", thinking: "Atlas lobby thought.", timestamp: 1 },
    { gameId, round: 1, phase: Phase.LOBBY, scope: "public", fromPlayerId: "echo", speakerPlayerId: "echo", text: "Echo lobby reply.", thinking: "Echo lobby thought.", timestamp: 2 },
    {
      gameId,
      round: 1,
      phase: Phase.DIARY_ROOM,
      scope: "system",
      dialogueKind: "system_announcement",
      fromPlayerId: null,
      speakerPlayerId: null,
      toPlayerIds: null,
      text: "Atlas, who do you trust?",
      thinking: null,
      timestamp: 3,
      safeContext: {
        version: 1,
        diaryHighlight: { highlightId: "diary:1:LOBBY:atlas:1", role: "question" as const, playerId: "atlas", precedingPhase: Phase.LOBBY, exchangeIndex: 1 },
      },
    },
    {
      gameId,
      round: 1,
      phase: Phase.DIARY_ROOM,
      scope: "system",
      dialogueKind: "system_announcement",
      fromPlayerId: "atlas",
      speakerPlayerId: "atlas",
      toPlayerIds: null,
      text: "Honestly, Mira is playing both sides.",
      thinking: "Keep this hidden from Echo.",
      timestamp: 4,
      safeContext: {
        version: 1,
        diaryHighlight: { highlightId: "diary:1:LOBBY:atlas:1", role: "answer" as const, playerId: "atlas", precedingPhase: Phase.LOBBY, exchangeIndex: 1 },
      },
    },
    { gameId, round: 1, phase: Phase.DIARY_ROOM, scope: "diary", fromPlayerId: "echo", speakerPlayerId: "echo", toPlayerIds: null, text: "Unaired private diary entry.", thinking: null, timestamp: 5 },
  ]).returning();

  return { gameId, speech1: speech1!, speech2: speech2!, diaryQuestion: diaryQuestion!, diaryAnswer: diaryAnswer!, rawDiary: rawDiary! };
}

test("strict producer-only RBAC rejects sysop-only DB users on Studio, Diary curation, renders, and editorial tools", async () => {
  const { gameId } = await seedInfluenceWithDiary("rbac-influence");
  expect((await app.request(`/api/admin/production/games/${gameId}/source?audience=public&thinking=on`, { headers: { Authorization: `Bearer ${sysopToken}` } })).status).toBe(403);
  expect((await app.request(`/api/admin/production/games/${gameId}/diary-highlights`, { headers: { Authorization: `Bearer ${sysopToken}` } })).status).toBe(403);
  expect((await app.request(`/api/admin/production/games/${gameId}/diary-highlights/backfill`, { method: "POST", headers: { Authorization: `Bearer ${sysopToken}`, "Content-Type": "application/json" }, body: "{}" })).status).toBe(403);
  expect((await app.request(`/api/admin/production/games/${gameId}/annotations/bulk`, { method: "POST", headers: { Authorization: `Bearer ${sysopToken}`, "Content-Type": "application/json" }, body: "{}" })).status).toBe(403);
  expect((await app.request("/api/admin/renders/jobs", { headers: { Authorization: `Bearer ${sysopToken}` } })).status).toBe(403);
  expect((await productionEditorial(db, "overhaul-sysop", "read_production_moments", { gameIdOrSlug: gameId, audience: "public", thinking: true })).status).toBe("unavailable");

  expect((await app.request(`/api/admin/production/games/${gameId}/source?audience=public&thinking=on`, { headers: { Authorization: `Bearer ${producerToken}` } })).status).toBe(200);
  expect((await app.request(`/api/admin/production/games/${gameId}/diary-highlights`, { headers: { Authorization: `Bearer ${producerToken}` } })).status).toBe(200);
  expect((await app.request("/api/admin/renders/jobs", { headers: { Authorization: `Bearer ${producerToken}` } })).status).toBe(200);
});

test("Influence v12 adds Chapters on top of #531 Diary Room highlights while v11 pinned hashes stay byte-identical, and audio/content resolve curated diary beats", async () => {
  const { gameId, diaryQuestion, diaryAnswer, rawDiary } = await seedInfluenceWithDiary("diary-v12");

  const v12 = await buildInfluenceProductionSourceSnapshot(db, gameId);
  expect(v12.snapshot.projectionVersion).toBe(12);
  expect(v12.catalog.moments.every(m => m.chapter !== undefined)).toBe(true);

  const promptMoment = v12.catalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === String(diaryQuestion.id))!;
  const replyMoment = v12.catalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === String(diaryAnswer.id) && m.kind === "speech")!;
  const replyThought = v12.catalog.moments.find(m => m.kind === "thinking" && m.source.kind === "influence-transcript" && m.source.transcriptId === String(diaryAnswer.id))!;
  expect(promptMoment).toMatchObject({ kind: "scene", defaultIncluded: true });
  expect(promptMoment.actorId).toBeUndefined();
  expect(promptMoment.chapter).toMatchObject({ unit: "round", index: 1, phase: "DIARY_ROOM" });
  expect(replyMoment).toMatchObject({ kind: "speech", actorId: "atlas", defaultIncluded: true });
  expect(replyThought).toMatchObject({ kind: "thinking", actorId: "atlas", defaultIncluded: true });
  // Raw unaired scope="diary" row is excluded
  expect(v12.catalog.moments.some(m => m.source.kind === "influence-transcript" && m.source.transcriptId === String(rawDiary.id))).toBe(false);

  // productionMomentContent resolves curated diary question, contestant diary answer, and diary thinking
  expect(productionMomentContent(v12, promptMoment)).toEqual({ text: "Atlas, who do you trust?", actorName: null, speakerId: null });
  expect(productionMomentContent(v12, replyMoment)).toEqual({ text: "Honestly, Mira is playing both sides.", actorName: "Atlas", speakerId: "atlas" });
  expect(productionMomentContent(v12, replyThought)).toEqual({ text: "Keep this hidden from Echo.", actorName: "Atlas", speakerId: "atlas" });

  // readAudioSource emits lines for curated diary question (House voice), contestant diary answer, and diary thinking
  const audioSource = await readAudioSource(db, gameId);
  expect(audioSource.lines.find(l => l.momentId === promptMoment.id)).toMatchObject({ speakerId: null, context: "speech", text: "Atlas, who do you trust?" });
  expect(audioSource.lines.find(l => l.momentId === replyMoment.id)).toMatchObject({ speakerId: "atlas", context: "speech", text: "Honestly, Mira is playing both sides." });
  expect(audioSource.lines.find(l => l.momentId === replyThought.id)).toMatchObject({ speakerId: "atlas", context: "thinking", text: "Keep this hidden from Echo." });

  // Historical v11 snapshot for the exact same DB state keeps #531 Diary Room highlights while omitting chapter metadata with byte-identical hash!
  const v11Sources = buildInfluenceProductionSources({
    gameId,
    gameKernel: v12.game.gameKernel,
    transcripts: v12.messages,
    frames: v12.frames,
    thoughts: v12.acceptedThoughts,
    attachDecisionSpeech: true,
    attachTwoNamesSpeech: true,
    keepRepeatedWalkthroughs: false,
    includeChapters: false,
  });
  const v11Catalog = assembleProductionCatalog({
    gameId,
    gameKind: "influence",
    audience: "public",
    sources: v11Sources,
  });
  const { gameKind, audience, throughEventSequence, throughTurnSequence, transcriptPrefix, acceptedCutoff, publicationCutoff, mediaReferences } = v12.snapshot;
  const acceptedBoundary = { gameId, gameKind, audience, projectionVersion: 11 as const, throughEventSequence, throughTurnSequence, transcriptPrefix, acceptedCutoff };
  const acceptedSourceHash = sha256StableJson({
    acceptedBoundary,
    game: { ...v12.game, status: undefined },
    messages: v12.messages,
    frames: v12.frames,
    acceptedThoughts: v12.acceptedThoughts,
    catalog: v11Catalog,
  });
  const { fullBodies: _fb, fullBodyHeads: _fh, ...mediaFacts } = mediaReferences;
  const { fullBodies: _vfb, fullBodyHeads: _vfh, ...visualFacts } = v12.visual;
  void _fb; void _fh; void _vfb; void _vfh;
  const boundary = { ...acceptedBoundary, acceptedSourceHash, publicationCutoff, mediaReferences };
  const v11Snapshot = { ...boundary, sourceHash: sha256StableJson({ boundary: { ...boundary, mediaReferences: mediaFacts }, visual: visualFacts }) };

  const reopenedV11 = await buildInfluenceProductionSourceSnapshot(db, gameId, { snapshot: v11Snapshot });
  expect(reopenedV11.snapshot).toEqual(v11Snapshot);
  expect(reopenedV11.catalog.moments.map(m => m.id)).toEqual(v12.catalog.moments.map(m => m.id));
  expect(reopenedV11.catalog.moments.every(m => m.chapter === undefined)).toBe(true);
});

test("bulk annotations endpoint patches multiple moments in one transaction, uses cached snapshot, and rolls back atomically on conflict", async () => {
  const { gameId, speech1, speech2 } = await seedInfluenceWithDiary("bulk-annotations");

  const firstPage = await (await app.request(`/api/admin/production/games/${gameId}/source?audience=public&thinking=on&limit=2`, {
    headers: { Authorization: `Bearer ${producerToken}` },
  })).json() as Awaited<ReturnType<typeof readInfluenceProductionSource>>;

  // Second paginated /source request hits Influence snapshot cache
  const statsBeforePage2 = getInfluenceProductionSnapshotCacheStats();
  const secondPageRes = await app.request(
    `/api/admin/production/games/${gameId}/source?audience=public&thinking=on&limit=2&offset=2&snapshot=${encodeURIComponent(JSON.stringify(firstPage.snapshot))}`,
    { headers: { Authorization: `Bearer ${producerToken}` } },
  );
  expect(secondPageRes.status).toBe(200);
  expect(getInfluenceProductionSnapshotCacheStats().hits).toBeGreaterThan(statsBeforePage2.hits);

  const full = await buildInfluenceProductionSourceSnapshot(db, gameId, { snapshot: firstPage.snapshot });
  const m1 = full.catalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === String(speech1.id) && m.kind === "speech")!;
  const m2 = full.catalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === String(speech2.id) && m.kind === "speech")!;
  const t1 = full.catalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === String(speech1.id) && m.kind === "thinking")!;

  const bulkPost = (body: unknown) => app.request(`/api/admin/production/games/${gameId}/annotations/bulk`, {
    method: "POST",
    headers: { Authorization: `Bearer ${producerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  // Bulk insert both moments
  const res1 = await bulkPost({
    snapshot: firstPage.snapshot,
    audience: "public",
    thinking: true,
    momentIds: [m1.id, m2.id],
    addTags: { "label.smart": "true", group: "act1" },
  });
  expect(res1.status).toBe(200);
  expect(res1.headers.get("cache-control")).toBe("private, no-store");
  const body1 = decodeBulkMomentAnnotationResponse(await res1.json());
  expect(body1.updatedCount).toBe(2);
  expect(body1.annotations).toEqual([
    { momentId: m1.id, tags: { "label.smart": "true", group: "act1" }, revision: 1 },
    { momentId: m2.id, tags: { "label.smart": "true", group: "act1" }, revision: 1 },
  ]);

  // Bulk mixed: update m1 & m2 (remove group, add mistake), insert t1
  const res2 = await bulkPost({
    snapshot: firstPage.snapshot,
    audience: "public",
    thinking: true,
    momentIds: [m1.id, m2.id, t1.id],
    addTags: { "label.mistake": "true" },
    removeTagKeys: ["group"],
    expectedRevisions: { [m1.id]: 1, [m2.id]: 1, [t1.id]: 0 },
  });
  expect(res2.status).toBe(200);
  const body2 = decodeBulkMomentAnnotationResponse(await res2.json());
  expect(body2.updatedCount).toBe(3);
  expect(body2.annotations.map(a => a.revision)).toEqual([2, 2, 1]);
  expect(body2.annotations[0]!.tags).toEqual({ "label.smart": "true", "label.mistake": "true" });

  // No-op bulk patch does not bump revisions
  const noopRes = await bulkPost({
    snapshot: firstPage.snapshot,
    audience: "public",
    thinking: true,
    momentIds: [m1.id],
    addTags: { "label.smart": "true" },
  });
  expect(noopRes.status).toBe(200);
  const noopBody = decodeBulkMomentAnnotationResponse(await noopRes.json());
  expect(noopBody.updatedCount).toBe(0);
  expect(noopBody.annotations[0]!.revision).toBe(2);

  // Stale expectedRevisions rejects atomically with 409 and writes NOTHING
  const conflictRes = await bulkPost({
    snapshot: firstPage.snapshot,
    audience: "public",
    thinking: true,
    momentIds: [m1.id, m2.id],
    addTags: { note: "should-not-commit" },
    expectedRevisions: { [m1.id]: 2, [m2.id]: 1 },
  });
  expect(conflictRes.status).toBe(409);
  const conflictBody = decodeBulkMomentAnnotationResponse(await conflictRes.json());
  expect(conflictBody.updatedCount).toBe(0);
  expect(conflictBody.conflicts).toEqual([{ momentId: m2.id, tags: { "label.smart": "true", "label.mistake": "true" }, revision: 2 }]);
  const savedRows = await db.select().from(schema.productionMomentAnnotations).where(eq(schema.productionMomentAnnotations.gameId, gameId));
  expect(savedRows.some(r => r.tags.note === "should-not-commit")).toBe(false);

  // thinking: false refuses annotating a thinking moment
  const deniedThinking = await bulkPost({
    snapshot: firstPage.snapshot,
    audience: "public",
    thinking: false,
    momentIds: [t1.id],
    addTags: { "label.smart": "true" },
  });
  expect(deniedThinking.status).toBe(400);
});

test("Werewolf v2 chapters + v1 hash immutability, cached per-image media/character reads, audio clip fast path, and immutable cache headers", async () => {
  const id = "overhaul-werewolf";
  const events = await werewolfResultsFixture("saved", id, 2);
  await db.insert(schema.games).values({
    id,
    slug: id,
    gameKind: "werewolf",
    status: "completed",
    startedAt: "2026-09-01T00:00:00.000Z",
    config: '{"visibility":"public"}',
  });
  await db.insert(schema.werewolfEvents).values(events.map(event => ({ gameId: id, sequence: event.sequence, event })));

  // Publish one village scene artifact so media endpoint has a real PNG
  const villageMoment = projectWerewolfProductionWatch(events, "mystery").moments.find(m => m.staging.roomId && m.staging.purpose === "village")!;
  const pngBytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#224466" } }).png().toBuffer();
  const artId = await storeVisualArtifact(db, id, pngBytes);
  const cast = villageMoment.staging.participantIds.map(pid => ({ id: pid, name: pid, referenceArtifactId: artId, performanceInstructions: "" }));
  const plan = {
    ...planVisualScene({ roomId: villageMoment.staging.roomId!, backgroundArtifactId: null, cast }),
    direction: { purpose: "werewolf-village" as const, revision: "v1", style: "", roomName: "Village", roomDirection: "" },
  };
  await db.insert(schema.visualScenes).values({ id: "w-scene", gameId: id, roomId: plan.roomId, boundarySequence: villageMoment.staging.boundary, plan, planHash: sha256StableJson(plan) });
  await db.insert(schema.visualMediaVersions).values({
    id: "w-v1", gameId: id, sceneId: "w-scene", version: 1, plan,
    imageArtifactId: artId, annotatedArtifactId: artId,
    localization: { count: cast.length, verifiedParticipantIds: cast.map(c => c.id), anchors: [] },
    verificationVersion: "v1", createdAt: "2026-09-01T00:00:00.000Z",
  });
  await db.insert(schema.visualMediaPublications).values({
    id: "w-pub1", gameId: id, sceneId: "w-scene", versionId: "w-v1", revision: 1,
    audience: "public", operatorId: WEREWOLF_AUTO_PUBLISHER, createdAt: "2026-09-01T00:00:00.000Z",
  });

  // 1. Fresh Werewolf source emits projectionVersion: 2 and canonical chapter metadata
  const v2 = await buildWerewolfProductionSourceSnapshot(db, id, { audience: "mystery", thinking: false });
  expect(v2.snapshot.projectionVersion).toBe(2);
  expect(v2.catalog.moments.every(m => m.chapter !== undefined)).toBe(true);

  // 1b. Historical Werewolf v1 snapshot (without chapter metadata) still opens with byte-identical hash!
  const v1Catalog = {
    gameId: v2.catalog.gameId,
    gameKind: v2.catalog.gameKind,
    audience: v2.catalog.audience,
    moments: v2.catalog.moments.map(({ chapter: _chapter, ...rest }) => { void _chapter; return rest; }),
  };
  const v1Hash = sha256StableJson({
    projectionVersion: 1,
    gameId: id,
    audience: "mystery",
    thinking: false,
    throughEventSequence: v2.snapshot.throughEventSequence,
    publicationCutoff: v2.snapshot.publicationCutoff,
    events,
    thoughts: [],
    catalog: v1Catalog,
    references: (await (await import("../services/werewolf-production.js")).werewolfReferenceMetadata(
      db,
      id,
      events.find(event => event.type === "werewolf.started")?.payload.players,
      { availableHashes: v2.snapshot.availableCharacterAssets },
    )).map(({ transparentUrl: _t, portraitTransparentUrl: _pt, bodyPayload: _b, portraitPayload: _p, ...ref }) => { void _t; void _pt; void _b; void _p; return ref; }),
    publications: (await (await import("../services/werewolf-presentation.js")).publishedWerewolfScenes(db, id, v2.snapshot.publicationCutoff, true))
      .filter(row => row.scene.boundarySequence <= v2.snapshot.throughEventSequence)
      .sort((a, b) => b.scene.boundarySequence - a.scene.boundarySequence || b.publication.revision - a.publication.revision || a.scene.id.localeCompare(b.scene.id) || a.publication.id.localeCompare(b.publication.id))
      .map(({ scene, publication, version }) => ({ scene: { id: scene.id, roomId: scene.roomId, boundarySequence: scene.boundarySequence }, publication, version })),
    artifacts: [{ id: artId, contentHash: sha256StableJson(pngBytes) ? (await db.select({ contentHash: schema.visualArtifacts.contentHash }).from(schema.visualArtifacts).where(eq(schema.visualArtifacts.id, artId)))[0]!.contentHash : "" }],
  });
  const v1Snapshot = { ...v2.snapshot, projectionVersion: 1 as const, sourceHash: v1Hash };
  const reopenedV1 = await buildWerewolfProductionSourceSnapshot(db, id, { audience: "mystery", thinking: false, snapshot: v1Snapshot });
  expect(reopenedV1.snapshot).toEqual(v1Snapshot);
  expect(reopenedV1.catalog.moments.every(m => m.chapter === undefined)).toBe(true);

  // 2. Paginated /source hits Werewolf snapshot cache
  const beforeStats = getWerewolfProductionSnapshotCacheStats();
  const page2 = await readWerewolfProductionSource(db, id, { audience: "mystery", thinking: false, snapshot: v2.snapshot, fromCursor: 2, limit: 10 });
  expect(page2.snapshot).toEqual(v2.snapshot);
  expect(getWerewolfProductionSnapshotCacheStats().hits).toBeGreaterThan(beforeStats.hits);

  // 3. Per-image media & character endpoints hit cached snapshot (NO rebuild) and send immutable Cache-Control
  const beforeMediaHits = getWerewolfProductionSnapshotCacheStats().hits;
  const mediaRes = await app.request(
    `/api/admin/production/games/${id}/source/media/${artId}?snapshot=${encodeURIComponent(JSON.stringify(v2.snapshot))}`,
    { headers: { Authorization: `Bearer ${producerToken}` } },
  );
  expect(mediaRes.status).toBe(200);
  expect(mediaRes.headers.get("cache-control")).toBe("private, max-age=3600, immutable");
  expect(getWerewolfProductionSnapshotCacheStats().hits).toBe(beforeMediaHits + 1);
  expect((await readWerewolfProductionMedia(db, id, artId, { snapshot: v2.snapshot })).bytes).toEqual(new Uint8Array(pngBytes));

  const firstPlayerId = v2.window.players[0]!.id;
  const beforeCharHits = getWerewolfProductionSnapshotCacheStats().hits;
  const charRes = await app.request(
    `/api/admin/production/games/${id}/source/characters/${firstPlayerId}?snapshot=${encodeURIComponent(JSON.stringify(v2.snapshot))}`,
    { headers: { Authorization: `Bearer ${producerToken}` } },
  );
  expect(charRes.status).toBe(200);
  expect(charRes.headers.get("cache-control")).toBe("private, max-age=3600, immutable");
  expect(getWerewolfProductionSnapshotCacheStats().hits).toBe(beforeCharHits + 1);
  expect((await readWerewolfProductionCharacter(db, id, firstPlayerId, { snapshot: v2.snapshot })).bytes.length).toBeGreaterThan(0);

  // 4. Generate audio track, then trap track.manifest S3 reads to PROVE readPublishedAudioBytes never re-reads manifest!
  const preview = await previewAudioTrack(db, id);
  const trackId = await queueAudioBackfill(db, id, "overhaul-producer", preview.previewHash);
  const mp3 = await readFile(new URL("../../../web/public/visual/werewolf/opening-v1/door-effects.mp3", import.meta.url));
  await runAudioTrack(db, async () => ({ bytes: mp3, evidence: { fixture: true } }), undefined, trackId);

  const [track] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.id, trackId));
  expect(track?.status).toBe("ready");
  const manifestKey = track!.manifest!.key;

  const manifestRes = await app.request(
    `/api/admin/production/games/${id}/audio/manifest?audience=omniscient&thinking=on`,
    { headers: { Authorization: `Bearer ${producerToken}` } },
  );
  expect(manifestRes.headers.get("cache-control")).toBe("private, no-store");
  const pub = await manifestRes.json() as { clips: Array<{ versionId: string; url: string; watch?: { part?: string } }> };
  const speechClip = pub.clips.find(c => c.watch?.part === "speech")!;
  const thoughtClip = pub.clips.find(c => c.watch?.part === "thinking")!;

  setPayloadObjectStoreForTests({
    putIfAbsent: (key, bytes, type) => testPayloadStore.putIfAbsent(key, bytes, type),
    get: async key => {
      if (key === manifestKey) throw new Error("readPublishedAudioBytes must not fetch full track.manifest from S3!");
      return testPayloadStore.get(key);
    },
  });

  // Direct service call + HTTP Studio route + HTTP public route (200 & 206) all succeed without touching track.manifest!
  const rawBytes = await readPublishedAudioBytes(db, id, speechClip.versionId, "omniscient", true, true);
  expect(Buffer.from(rawBytes!)).toEqual(mp3);
  // Audience & thinking guards still strictly enforced
  expect(await readPublishedAudioBytes(db, id, thoughtClip.versionId, "omniscient", false, true)).toBeNull();
  expect(await readPublishedAudioBytes(db, id, thoughtClip.versionId, "mystery", false, true)).toBeNull();
  expect(await readPublishedAudioBytes(db, id, thoughtClip.versionId, "mystery", true, true)).toBeNull();

  const studioClipRes = await app.request(speechClip.url, { headers: { Authorization: `Bearer ${producerToken}` } });
  expect(studioClipRes.status).toBe(200);
  expect(studioClipRes.headers.get("cache-control")).toBe("private, max-age=3600, immutable");

  const rangedClipRes = await app.request(speechClip.url, { headers: { Authorization: `Bearer ${producerToken}`, Range: "bytes=0-15" } });
  expect(rangedClipRes.status).toBe(206);
  expect(rangedClipRes.headers.get("cache-control")).toBe("private, max-age=3600, immutable");

  const publicClipRes = await app.request(speechClip.url.replace("/api/admin/production/games/", "/api/games/"));
  expect(publicClipRes.status).toBe(200);
  expect(publicClipRes.headers.get("cache-control")).toBe("private, max-age=3600, immutable");

  // 404 audio stays private, no-store
  const missingClipRes = await app.request(thoughtClip.url.replace("thinking=on", "thinking=off"), { headers: { Authorization: `Bearer ${producerToken}` } });
  expect(missingClipRes.status).toBe(404);
  expect(missingClipRes.headers.get("cache-control")).toBe("private, no-store");
}, 30_000);

test("async durable render_prepare admits in preparing state via SQS, transitions via HouseJobWorker, handles cancel/fail/retry/preemption, and MCP accepts range & recipe extensions", async () => {
  const { gameId, speech1, diaryAnswer } = await seedInfluenceWithDiary("async-render-prepare");

  const sourceRes = await app.request(`/api/admin/production/games/${gameId}/source?audience=public&thinking=on&limit=256`, {
    headers: { Authorization: `Bearer ${producerToken}` },
  });
  const sourcePage = await sourceRes.json() as Awaited<ReturnType<typeof readInfluenceProductionSource>>;
  const speechMoment = sourcePage.catalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === String(speech1.id) && m.kind === "speech")!;
  const diaryMoment = sourcePage.catalog.moments.find(m => m.source.kind === "influence-transcript" && m.source.transcriptId === String(diaryAnswer.id) && m.kind === "speech")!;

  // 1. MCP preview_production_cut accepts scopes, includeIds, excludeIds, excludeLabels
  const cutPreview = await productionEditorial(db, "overhaul-producer", "preview_production_cut", {
    gameIdOrSlug: gameId,
    audience: "public",
    thinking: true,
    snapshot: sourcePage.snapshot,
    recipe: {
      mode: "recipe",
      thinking: true,
      base: "empty",
      policies: { speech: { mode: "all" } },
      scopes: [{ unit: "round", index: 1, phase: "LOBBY" }],
      includeIds: [diaryMoment.id],
      excludeIds: [speechMoment.id],
      excludeLabels: ["mistake"],
    },
    music: false,
    volume: 1,
  });
  expect(cutPreview.status).toBe("ok");
  const cutMomentIds = (cutPreview.moments as Array<{ momentId: string }>).map(m => m.momentId);
  expect(cutMomentIds).toContain(diaryMoment.id);
  expect(cutMomentIds).not.toContain(speechMoment.id);

  // 2. Configure SQS async queue so render-orders uses async durable render_prepare!
  const sentMessages: Array<{ queueUrl: string; body: string; delaySeconds: number }> = [];
  process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/house-async-jobs";
  setCloudJobTransportForTests({
    async send(input) {
      sentMessages.push({ queueUrl: input.queueUrl, body: input.body, delaySeconds: input.delaySeconds ?? 0 });
      return { messageId: `msg-${sentMessages.length}` };
    },
  });

  const descriptorWithRange = await freezeProductionSelection(db, gameId, {
    snapshot: sourcePage.snapshot,
    audience: "public",
    thinking: true,
    selection: { mode: "ids", thinking: true, ids: [speechMoment.id] },
    expectedMomentIds: [speechMoment.id],
    settings: { ...baseSettings, range: { fromFrame: 0, untilFrame: 48 } },
    copy: {},
    recordings: [],
  });

  const orderRes = await app.request(`/api/admin/production/games/${gameId}/render-orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${producerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ descriptor: descriptorWithRange, requestKey: "async-prep-1", files: [] }),
  });
  expect(orderRes.status).toBe(202);
  const admitted = await orderRes.json() as { id: string; state: string; executionId: string };
  expect(admitted.state).toBe("preparing");

  const dbPreparing = await renderJob(db, admitted.id);
  expect(dbPreparing.state).toBe("preparing");
  expect(dbPreparing.input).toBeNull();
  expect(dbPreparing.prepareInput).not.toBeNull();

  // Monitor surfaces preparing job under status=preparing and status=active
  const monitorPrep = await (await app.request("/api/admin/renders/jobs?status=preparing", {
    headers: { Authorization: `Bearer ${producerToken}` },
  })).json() as { jobs: Array<{ id: string; state: string }>; summary: { active: number } };
  expect(monitorPrep.jobs.map(j => j.id)).toEqual([admitted.id]);
  expect(monitorPrep.summary.active).toBe(1);

  // Verify SQS received render_prepare envelope
  await new Promise(resolve => setTimeout(resolve, 20));
  const prepEnvelope = sentMessages.map(m => parseAsyncJobEnvelope(m.body)).find(e => e?.kind === "render_prepare" && e.targetId === admitted.id);
  expect(prepEnvelope).toBeDefined();

  // Run HouseJobWorker handler for render_prepare!
  sentMessages.length = 0;
  const workerRes = await executeAsyncJob(db, prepEnvelope!);
  expect(workerRes.status).toBe("processed");

  const dbQueued = await renderJob(db, admitted.id);
  expect(dbQueued.state).toBe("queued");
  expect(dbQueued.input).not.toBeNull();
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(sentMessages.map(m => parseAsyncJobEnvelope(m.body)).some(e => e?.kind === "render_dispatch" && e.targetId === admitted.id)).toBe(true);

  // 3. Preemption (aborted signal) keeps job in preparing and re-enqueues render_prepare
  const order2Res = await app.request(`/api/admin/production/games/${gameId}/render-orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${producerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ descriptor: descriptorWithRange, requestKey: "async-prep-abort", files: [] }),
  });
  const abortedJob = await order2Res.json() as { id: string; state: string };
  expect(abortedJob.state).toBe("preparing");
  sentMessages.length = 0;
  const controller = new AbortController();
  controller.abort();
  await executeAsyncJob(db, { schema: "house.async-job.v1", kind: "render_prepare", targetId: abortedJob.id }, { signal: controller.signal });
  expect((await renderJob(db, abortedJob.id)).state).toBe("preparing");
  expect(sentMessages.map(m => parseAsyncJobEnvelope(m.body)).some(e => e?.kind === "render_prepare" && e.targetId === abortedJob.id)).toBe(true);

  // Cancel while preparing fences racing worker from transitioning to queued
  const cancelRes = await app.request(`/api/admin/renders/${abortedJob.id}/cancel`, {
    method: "POST",
    headers: { Authorization: `Bearer ${producerToken}` },
  });
  expect(cancelRes.status).toBe(200);
  expect((await cancelRes.json() as { state: string }).state).toBe("cancelled");
  const racingOutcome = await prepareRenderOrderJob(db, abortedJob.id);
  expect(racingOutcome.outcome).toBe("idle");
  expect((await renderJob(db, abortedJob.id)).state).toBe("cancelled");

  // 4. Tampered checksum descriptor fails cleanly during render_prepare, and retry re-enters preparing!
  const badDescriptor = { ...descriptorWithRange, hash: `sha256:${"0".repeat(64)}` };
  const badOrderRes = await app.request(`/api/admin/production/games/${gameId}/render-orders`, {
    method: "POST",
    headers: { Authorization: `Bearer ${producerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ descriptor: badDescriptor, requestKey: "async-prep-bad", files: [] }),
  });
  expect(badOrderRes.status).toBe(202);
  const badJob = await badOrderRes.json() as { id: string; executionId: string; state: string };
  expect(badJob.state).toBe("preparing");
  await executeAsyncJob(db, { schema: "house.async-job.v1", kind: "render_prepare", targetId: badJob.id });
  const failedRow = await renderJob(db, badJob.id);
  expect(failedRow.state).toBe("failed");
  expect(failedRow.failure).toContain("checksum");

  sentMessages.length = 0;
  const retryRes = await app.request(`/api/admin/renders/${badJob.id}/retry`, {
    method: "POST",
    headers: { Authorization: `Bearer ${producerToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ executionId: failedRow.executionId }),
  });
  expect(retryRes.status).toBe(200);
  expect((await retryRes.json() as { state: string }).state).toBe("preparing");
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(sentMessages.map(m => parseAsyncJobEnvelope(m.body)).some(e => e?.kind === "render_prepare" && e.targetId === badJob.id)).toBe(true);

  // 5. MCP order_production_render accepts optional settings.range and returns preparing state under SQS
  const mcpOrder = await writeProductionRender(db, "overhaul-producer", "order_production_render", {
    gameIdOrSlug: gameId,
    audience: "public",
    thinking: true,
    snapshot: sourcePage.snapshot,
    momentIds: [speechMoment.id],
    settings: { ...baseSettings, range: { fromFrame: 12, untilFrame: 60 } },
    copy: {},
    requestKey: "mcp-range-order",
  }, cloudExecution);
  expect(mcpOrder.structuredContent).toMatchObject({ status: "ok", job: { state: "preparing" } });
});
