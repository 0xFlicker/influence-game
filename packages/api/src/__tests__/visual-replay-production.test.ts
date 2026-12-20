import { Hydrated, loadPayloads, readJson, storeFields } from "../services/payload-storage.js";
import { testUserIdForWallet, grantTestAuthority } from "./rbac-fixtures.js";
import { executeProductionMedia } from "../game-mcp/production-media-contracts.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import sharp from "sharp";
import { GameState, Phase, huddleSessionId, type GameTurnIntentV1 } from "@influence/engine";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { insertOwner, insertCanonicalEventRows } from "./durable-run-test-utils.js";
import { createInitialGameExecutionStateV1 } from "../services/game-turn-commit.js";
import { createSessionToken } from "../middleware/auth.js";
import { createVisualReplayProductionRoutes } from "../routes/visual-replay-production.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { readReplayVisualProduction, renderMissingReplayScene } from "../services/visual-replay-production.js";
import { readVisualMedia, controlVisualMedia } from "../services/visual-media-repair.js";
import { claimVisualMediaJob, executeVisualMediaJob, startVisualMediaWorker } from "../services/visual-media-worker.js";
import { executeAsyncJob } from "../services/async-job-runner.js";
import { setCloudJobTransportForTests } from "../services/cloud-job-dispatcher.js";
import { decodeStudioTaskQueueResponse } from "@influence/engine/production-studio-contracts";
import { storeVisualArtifact } from "../services/visual-scene-store.js";
import { readViewerMedia } from "../services/visual-media-viewer.js";
import { readInfluenceProductionSource } from "../services/influence-production-source.js";
import { readProductionScenes } from "../services/production-scenes.js";
import { readVisualSceneAttempts, reserveVisualRender, visualImageJournal } from "../services/visual-render-journal.js";
import { createVisualRoutes } from "../routes/visual.js";
import { createProductionGameMcpServer } from "../game-mcp/server.js";
import { createMcpRoutes } from "../routes/mcp.js";
import { renderJob } from "../services/render-jobs.js";
import { generateOpaqueSecret, getMcpOAuthResourceUri, hashOpaqueSecret, MCP_OAUTH_AUDIENCE, MCP_OAUTH_CLIENT_ID, MCP_OAUTH_PURPOSE } from "../services/mcp-oauth.js";
import { recordCurrentLegalAcceptance } from "../services/legal-acceptance.js";
import { runAudioTrack } from "../services/audio-tracks.js";
import { readFile } from "node:fs/promises";

let db: DrizzleDB, state: GameState, ownerEpoch: string, savedEvents: number, dialogueSequence: number, turnSequence: number, calls: number;
const gameId = "replay-production";
const originalFetch = globalThis.fetch, originalSecret = process.env.JWT_SECRET;
beforeEach(async () => {
  db = await setupTestDB(); savedEvents = 0; dialogueSequence = 0; turnSequence = 0; calls = 0;
  process.env.JWT_SECRET = "provider-free-replay-production";
  globalThis.fetch = Object.assign(async () => { calls++; throw new Error("No provider calls are allowed"); }, { preconnect: originalFetch.preconnect });
  await db.insert(schema.games).values({ id: gameId, slug: "recorded-without-visuals", status: "completed", maxPlayers: 6, config: JSON.stringify({ visualMode: false, modelSelection: { catalogId: "openai:gpt-5.6-luna", reasoningPolicy: "action-policy" } }) });
  ownerEpoch = await insertOwner(db, gameId);
  const players = Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, name: `Player ${i}` }));
  state = new GameState(players, { gameId }); state.startRound();
  await db.insert(schema.gamePlayers).values(players.map(player => ({ id: player.id, gameId, persona: JSON.stringify({ name: player.name, personaKey: "honest" }), agentConfig: "{}" })));
  await beat(Phase.LOBBY);
  await beat(Phase.LOBBY); // unchanged cast reuses one scene
  await beat(Phase.FORMAT_MINGLE, ["p1"], 1);
  state.eliminatePlayer("p5"); state.startRound();
  await beat(Phase.LOBBY);
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = originalSecret;
});

async function beat(phase: Phase, audience: string[] = [], roomId?: number, scope: "public" | "diary" | "huddle" = "public",
  speaker = "p0", huddleContext?: { sessionId: string; allianceId: string; sessionAudiencePlayerIds: string[] }) {
  const events = state.getCanonicalEvents();
  if (events.length > savedEvents) await insertCanonicalEventRows(db, gameId, ownerEpoch, events.slice(savedEvents));
  savedEvents = events.length; turnSequence++; dialogueSequence++;
  const execution = createInitialGameExecutionStateV1({ gameId, ownerEpoch, xstateSnapshot: { value: "lobby" }, cursor: { version: 1, kind: "phase_enter", actor: "lobby" } });
  const turnId = `beat-${turnSequence}`, hash = `sha256:${"a".repeat(64)}`, date = new Date().toISOString();
  const intent: GameTurnIntentV1 = { version: 1, gameId, turnId, turnSequence, seed: "test", baseHeads: execution.heads,
    branch: { version: 1, kind: "engine", action: "round_start" }, actorIds: [], targetIds: [], handles: [], participantIds: [], providerSubcalls: [] };
  await db.insert(schema.gameTurns).values(await storeFields({ id: turnId, gameId, turnSequence, plannedOwnerEpoch: ownerEpoch, committedOwnerEpoch: ownerEpoch,
    baseEventSequence: savedEvents, baseDialogueSequence: dialogueSequence - 1, basePublicationSequence: 0, intent, intentHash: hash, effectHash: hash, status: "committed", committedAt: date,
    commitResult: { version: 1, gameId, turnId, turnSequence, intentHash: hash, effectHash: hash, committedAt: date, state: execution, canonicalEvents: [], dialogueSequences: [], publications: [], alreadyCommitted: false } }, {"intent":"json-gzip","commitResult":"json-gzip"}));
  await db.insert(schema.transcripts).values({ gameId, gameTurnId: turnId, gameTurnTranscriptOrdinal: 1, entrySequence: scope === "diary" ? null : dialogueSequence,
    round: state.round, phase, scope, text: "Prose falsely claims Player 5 is here and everyone moved to another room.", timestamp: 1,
    speakerPlayerId: speaker, audiencePlayerIds: scope === "diary" ? null : audience,
    ...(scope === "huddle" && { dialogueKind: "huddle_speech", firstDurableEventSequence: savedEvents }),
    safeContext: scope === "diary" ? null : { version: 1, ...(roomId !== undefined && { roomId }), ...huddleContext } });
}
const render = (scene: Awaited<ReturnType<Hydrated<typeof readReplayVisualProduction>>>["scenes"][number], requestId: string = crypto.randomUUID()) =>
  renderMissingReplayScene(db, gameId, "operator", { key: scene.key, previewHash: scene.previewHash, requestId });
async function complete() {
  const job = (await claimVisualMediaJob(db, "test-worker"))!; expect(job).not.toBeNull();
  const image = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#332244" } }).png().toBuffer();
  const imageArtifactId = await storeVisualArtifact(db, gameId, image);
  await executeVisualMediaJob(db, job, new AbortController().signal, async () => ({ imageArtifactId,
    localization: { count: job.plan.cast.length, verifiedParticipantIds: job.plan.cast.map(member => member.id), anchors: [] } }));
  return job;
}
async function acceptedRecords() {
  return Promise.all([db.select().from(schema.games), db.select().from(schema.gameTurns), db.select().from(schema.gameEvents),
    db.select().from(schema.transcripts), db.select().from(schema.gameRunOwners), db.select().from(schema.gameExecutionStates)]);
}

test("discovery is read-only and plans from canonical rosters and exact private audiences", async () => {
  await beat(Phase.FORMAT_MINGLE, ["p0"], 1, "public", "p1"); // same audience, different speaker
  await beat(Phase.INTRODUCTION);
  await beat(Phase.FORMAT_MINGLE); // missing room metadata cannot be guessed
  await beat(Phase.LOBBY, [], undefined, "diary");
  const before = await acceptedRecords();
  const inventory = await readReplayVisualProduction(db, gameId);
  expect(inventory.scenes.map(scene => [scene.roomId, scene.participants.map(member => member.id)])).toEqual([
    ["lobby", ["p0", "p1", "p2", "p3", "p4", "p5"]], ["mingle-1", ["p0", "p1"]], ["lobby", ["p0", "p1", "p2", "p3", "p4"]],
  ]);
  expect(await db.select().from(schema.visualScenes)).toHaveLength(0);
  expect(await db.select().from(schema.visualGameAssets)).toHaveLength(0);
  expect(await loadPayloads(db.select().from(schema.visualArtifacts))).toHaveLength(0);
  expect(await acceptedRecords()).toEqual(before); expect(calls).toBe(0);
});

test("one selected historical scene queues once; candidates require publication and nonvisual viewers adopt it", async () => {
  const before = await acceptedRecords();
  const inventory = await readReplayVisualProduction(db, gameId);
  const selected = inventory.scenes[2]!;
  const receipts = await Promise.all([render(selected, "same-request"), render(selected, "same-request")]);
  expect(receipts[0]).toEqual(receipts[1]); expect(receipts[0]).toMatchObject({ accepted: true, version: 1 });
  expect((await readVisualMedia(db, gameId)).jobs).toHaveLength(1);
  expect(await db.select().from(schema.visualScenes)).toHaveLength(1);
  const [assets] = await db.select().from(schema.visualGameAssets);
  expect(assets!.cast).toHaveLength(5); expect(assets!.backgrounds).toEqual({}); expect(calls).toBe(0);
  const refreshed = await readReplayVisualProduction(db, gameId);
  expect(refreshed.scenes.find(scene => scene.key === selected.key)?.previewHash).toBe(selected.previewHash);
  expect(await render(selected, "same-request")).toEqual(receipts[0]);
  expect(await render(selected, "duplicate-same-scene")).toMatchObject({ accepted: false, code: "stale_version" });
  expect(await controlVisualMedia(db, gameId, "operator", { action: "regenerate", requestId: "active-same-scene", sceneId: refreshed.scenes.find(scene => scene.key === selected.key)!.sceneId!, expectedVersion: 1 })).toMatchObject({ accepted: false, code: "already_pending" });
  expect((await readVisualMedia(db, gameId)).jobs).toHaveLength(1);
  const job = await complete();
  expect((await readViewerMedia(db, gameId)).scenes).toHaveLength(0);
  const api = createVisualRoutes(db);
  const version = (await readVisualMedia(db, gameId)).versions[0]!;
  expect((await api.request(`/api/games/${gameId}/visual/artifacts/${version.imageArtifactId}`)).status).toBe(404);
  expect(await controlVisualMedia(db, gameId, "operator", { action: "publish", requestId: "publish", sceneId: job.sceneId!, expectedVersion: 1, expectedPublication: 0, versionId: job.id })).toMatchObject({ accepted: true });
  const viewer = await (await api.request(`/api/games/${gameId}/visual`)).json() as Awaited<ReturnType<typeof readViewerMedia>> & { enabled: boolean; status: string | null };
  expect(viewer).toMatchObject({ enabled: true, status: null }); expect(viewer.scenes).toHaveLength(1);
  expect(viewer.bindings[4]).toBe(job.sceneId!); expect(viewer.bindings[1]).not.toBe(job.sceneId!);
  expect((await api.request(`/api/games/${gameId}/visual/artifacts/${version.imageArtifactId}`)).status).toBe(200);
  expect(await acceptedRecords()).toEqual(before); expect(calls).toBe(0);
  // Earlier boundaries can be rendered after later ones, without rewriting gameplay.
  expect(await render(inventory.scenes[0]!, "earlier")).toMatchObject({ accepted: true });
});

test("partial backfills never carry a voted-off player into a later Lobby", async () => {
  const earlier = (await readReplayVisualProduction(db, gameId)).scenes[0]!;
  await render(earlier); const job = await complete();
  await controlVisualMedia(db, gameId, "operator", { action: "publish", requestId: "publish", sceneId: job.sceneId!, expectedVersion: 1, expectedPublication: 0, versionId: job.id });
  const viewer = await readViewerMedia(db, gameId);
  expect(viewer.bindings[1]).toBe(job.sceneId!); expect(viewer.bindings[2]).toBe(job.sceneId!); expect(viewer.bindings[4]).toBeUndefined();
});

test("a historical huddle scene binds only its exact accepted session after publication", async () => {
  const members = ["p0", "p1"];
  const schedule = (id: string) => {
    state.recordAllianceHuddleSchedule({ id, allianceId: "pair", window: "format", round: state.round, pass: 1,
      decision: "scheduled", memberIds: members, rationale: "Private", createdAt: new Date().toISOString() });
    return { sessionId: huddleSessionId(id), allianceId: "pair", sessionAudiencePlayerIds: members };
  };
  const first = schedule("first-pair");
  await beat(Phase.FORMAT_MINGLE, members, undefined, "huddle", "p0", first);
  await beat(Phase.FORMAT_MINGLE, members, undefined, "huddle", "p1", first);
  await beat(Phase.FORMAT_MINGLE, ["p1"], 5); // Ordinary Mingle in the same room, with the same cast.
  const second = schedule("second-pair");
  await beat(Phase.FORMAT_MINGLE, members, undefined, "huddle", "p0", second);
  await beat(Phase.FORMAT_MINGLE, [...members, "p2"], undefined, "huddle", "p0", first); // Inconsistent captured audience.
  const before = await acceptedRecords();
  const frozen = await readInfluenceProductionSource(db, gameId);
  const inventory = await readReplayVisualProduction(db, gameId);
  const huddles = inventory.scenes.filter(scene => scene.roomName.startsWith("Alliance huddle"));
  expect(huddles.map(scene => [scene.afterDialogueSequence, scene.participants.map(member => member.id)])).toEqual([
    [4, members], [7, members],
  ]);
  const selected = huddles[0]!;
  expect((await readProductionScenes(db, gameId)).items.find(scene => scene.key === selected.key)).toMatchObject({
    roomName: selected.roomName, sceneId: null, participants: selected.participants,
  });
  expect(await render(selected)).toMatchObject({ accepted: true });
  const job = await complete();
  expect((await readViewerMedia(db, gameId)).bindings[5]).toBeUndefined();
  expect((await readReplayVisualProduction(db, gameId)).scenes.find(scene => scene.key === selected.key)).toMatchObject({
    roomName: "Alliance huddle · Den", round: state.round, previewHash: selected.previewHash, sceneId: job.sceneId,
  });
  expect(await controlVisualMedia(db, gameId, "operator", { action: "publish", requestId: "publish-huddle",
    sceneId: job.sceneId!, expectedVersion: 1, expectedPublication: 0, versionId: job.id })).toMatchObject({ accepted: true });
  const viewer = await readViewerMedia(db, gameId);
  expect(Object.entries(viewer.bindings).filter(([, id]) => id === job.sceneId).map(([sequence]) => sequence)).toEqual(["5", "6"]);
  expect(viewer.scenes).toMatchObject([{ id: job.sceneId, participantIds: members, huddleOnly: true }]);
  const pinned = await readInfluenceProductionSource(db, gameId, { snapshot: frozen.snapshot });
  expect(pinned.snapshot).toEqual(frozen.snapshot);
  expect(pinned.visual.bindings[5]).toBeUndefined();
  const refreshed = await readInfluenceProductionSource(db, gameId, { snapshot: frozen.snapshot, refreshVisuals: true });
  expect(refreshed.visual.bindings).toEqual({ 5: job.sceneId!, 6: job.sceneId! });
  expect(refreshed.catalog.moments.map(moment => moment.id)).toEqual(frozen.catalog.moments.map(moment => moment.id));
  expect(await acceptedRecords()).toEqual(before);
  expect(calls).toBe(0);
});

test("stale previews reject before writing and request IDs cannot be reused for another preview", async () => {
  const selected = (await readReplayVisualProduction(db, gameId)).scenes[0]!;
  await expect(renderMissingReplayScene(db, gameId, "operator", { key: selected.key, previewHash: "stale", requestId: "stale" })).rejects.toMatchObject({ code: "stale_preview" });
  expect(await db.select().from(schema.visualScenes)).toHaveLength(0);
  await render(selected, "lost-response");
  // A different input with the same ID cannot dispatch another request.
  await expect(renderMissingReplayScene(db, gameId, "operator", { key: "other", previewHash: selected.previewHash, requestId: "lost-response" })).rejects.toMatchObject({ code: "request_conflict" });
  expect((await readVisualMedia(db, gameId)).jobs).toHaveLength(1);
});

test("Judgment plans include the active jury, while older jurors are excluded", async () => {
  for (const id of ["p4", "p3", "p2"]) state.eliminatePlayer(id);
  state.setEndgameStage("judgment"); await beat(Phase.OPENING_STATEMENTS);
  const finals = (await readReplayVisualProduction(db, gameId)).scenes.find(scene => scene.roomId === "finals")!;
  expect(finals.participants.map(member => member.id)).toEqual(["p0", "p1", "p4", "p3", "p2"]);
  expect(finals.roles).toEqual({ p0: "finalist", p1: "finalist", p4: "juror", p3: "juror", p2: "juror" });
});

test("untrusted canonical records leave unsupported beats unstaged instead of inferring from prose", async () => {
  await db.update(schema.gameEvents).set({ eventHash: "corrupt" }).where(eq(schema.gameEvents.sequence, 1));
  const inventory = await readReplayVisualProduction(db, gameId);
  expect(inventory.scenes).toHaveLength(0); expect(inventory.warnings).toHaveLength(2);
  expect(await db.select().from(schema.visualScenes)).toHaveLength(0);
});

async function operator(role: string) {
  const address = `0x${role}`, id = `user-${role}`;
  await db.insert(schema.users).values({ id, walletAddress: address, displayName: role });
  await db.insert(schema.roles).values({ id: role, name: role });
  await db.insert(schema.userRoles).values({ userId: testUserIdForWallet(address), roleId: role });
  const token = await createSessionToken(id, { roles: [role], permissions: ["view_admin", "start_game"] });
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}
test("Production endpoints authorize current producer role and reject revoked claims and non-producer sysop/admin roles", async () => {
  const headers = await operator("producer"), app = createVisualReplayProductionRoutes(db), root = `/api/admin/production/games/${gameId}/visual`;
  expect((await app.request(root)).status).toBe(401);
  const read = await app.request(root, { headers }); expect(read.status).toBe(200); expect(read.headers.get("cache-control")).toBe("private, no-store");
  await db.insert(schema.games).values({ id: "not-completed", slug: "waiting-game", status: "waiting", config: "{}" });
  const list = await app.request("/api/admin/production/library?limit=1", { headers });
  expect(list.status).toBe(200); expect(list.headers.get("cache-control")).toBe("private, no-store");
  const page = await list.json() as {items:Array<Record<string,unknown>>;nextCursor:string|null};
  expect(page.items).toHaveLength(1);expect(page.nextCursor).toBeNull();
  expect(page.items[0]).toMatchObject({ id: gameId, slug: "recorded-without-visuals", gameKind:"influence",status: "completed", hidden: false, playerCount: 6,
    capabilities:{visualRead:true,sceneRepair:true,editorial:true} });
  const preview = (await readReplayVisualProduction(db, gameId)).scenes[0]!;
  expect((await app.request(`${root}/missing`, { method: "POST", headers, body: "{" })).status).toBe(400);
  expect((await app.request(`${root}/media`, { method: "POST", headers, body: "{" })).status).toBe(400);
  expect((await app.request(`${root}/missing`, { method: "POST", headers, body: JSON.stringify({ key: preview.key, previewHash: preview.previewHash, requestId: "authorized" }) })).status).toBe(200);
  const [artifact] = await loadPayloads(db.select().from(schema.visualArtifacts));
  expect((await app.request(`${root}/evidence/artifact/${artifact!.id}`, { headers })).status).toBe(200);
  const artifactBytes = await app.request(`${root}/artifacts/${artifact!.id}`, { headers });
  expect(artifactBytes.status).toBe(200);
  expect(artifactBytes.headers.get("cache-control")).toBe("private, max-age=3600, immutable");
  const sysopHeaders = await operator("sysop");
  for (const path of [root, "/api/admin/production/library", `${root}/evidence/artifact/${artifact!.id}`, `${root}/artifacts/${artifact!.id}`]) {
    expect((await app.request(path, { headers: sysopHeaders })).status).toBe(403);
  }
  expect((await app.request(`${root}/missing`, { method: "POST", headers: sysopHeaders, body: JSON.stringify({ key: preview.key, previewHash: preview.previewHash, requestId: "sysop-denied" }) })).status).toBe(403);
  await db.delete(schema.userRoles).where(eq(schema.userRoles.roleId, "producer"));
  for (const path of [root, "/api/admin/production/library", `${root}/evidence/artifact/${artifact!.id}`]) expect((await app.request(path, { headers })).status).toBe(403);
  expect((await app.request(`${root}/missing`, { method: "POST", headers, body: JSON.stringify({ key: preview.key, previewHash: preview.previewHash, requestId: "revoked" }) })).status).toBe(403);
  expect((await readVisualMedia(db, gameId)).jobs).toHaveLength(1);
});
test("ordinary admin permissions cannot operate the Producer panel", async () => {
  const headers = await operator("admin"), app = createVisualReplayProductionRoutes(db);
  expect((await app.request("/api/admin/production/library", { headers })).status).toBe(403);
  expect((await app.request(`/api/admin/production/games/${gameId}/visual/missing`, { method: "POST", headers, body: "{}" })).status).toBe(403);
  expect((await readVisualMedia(db, gameId)).jobs).toHaveLength(0);
});

test("producer MCP generates and reviews media, publishes the exact version, and orders a frozen export", async () => {
  await operator("producer");
  await operator("player");
  const userId = "user-producer";
  const resource = getMcpOAuthResourceUri();
  const issueToken = async (id: string, scope: string, clientId = MCP_OAUTH_CLIENT_ID) => {
    await recordCurrentLegalAcceptance(db, id, "existing_account", "0123456789abcdef0123456789abcdef01234567");
    const raw = generateOpaqueSecret();
    await db.insert(schema.mcpOauthAccessTokens).values({
      id: crypto.randomUUID(), tokenHash: hashOpaqueSecret(raw), userId: id, clientId, resourceUri: resource,
      scope, audience: MCP_OAUTH_AUDIENCE, purpose: MCP_OAUTH_PURPOSE, expiresAt: "2099-01-01T00:00:00.000Z",
    });
    return raw;
  };
  const producer = await issueToken(userId, "producer producer:render producer:media");
  const readOnly = await issueToken(userId, "producer");
  const ordinary = await issueToken("user-player", "games:read");
  const unknownClient = await issueToken(userId, "producer producer:media", "unregistered");
  const execution = { environment: "development", mode: "local", network: "direct", configDigest: `sha256:${"a".repeat(64)}` } as const;
  const app = new Hono().route("/", createMcpRoutes(db, {
    server: createProductionGameMcpServer(db, undefined, execution),
    auditLogger: () => undefined, ownerLearningConnectionRecorder: async () => undefined,
  })).route("/", createVisualRoutes(db));
  type Reply<T> = { error?: { message: string }; result?: { isError?: boolean; structuredContent?: T; tools?: { name: string }[]; content?: Array<{type: string; mimeType?: string; data?: string}> } };
  const rpc = async <T>(method: string, params: unknown, token = producer) => {
    const response = await app.request(resource, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: response.status, body: await response.json() as Reply<T> };
  };
  const call = <T>(name: string, args: object, token?: string) => rpc<T>("tools/call", { name, arguments: args }, token);
  const read = async <T>(name: string, args: object) => {
    const response = await call<T & {status: string}>(name, args);
    expect(response.body.error).toBeUndefined();
    expect(response.body.result?.structuredContent).toMatchObject({status: "ok"});
    return response.body.result!.structuredContent!;
  };
  const game = { gameIdOrSlug: gameId };
  const audience = { ...game, audience: "public" };
  const preview = await read<{previewHash: string; clipCount: number}>("read_production_audio", game);
  expect(preview.clipCount).toBeGreaterThan(0);
  const { items: [scene] } = await read<{items: Array<{key: string; previewHash: string}>}>("list_production_scenes", audience);
  const sceneArgs = { ...audience, sceneKey: scene!.key };
  const generateAudio = { ...game, action: "generate", previewHash: preview.previewHash };
  const generateImage = { ...sceneArgs, action: "missing", previewHash: scene!.previewHash, requestId: "mcp-scene" };
  const initial = await rpc("tools/list", {}, ordinary);
  expect(initial.body.result?.tools?.map(tool => tool.name)).not.toContain("generate_production_image");
  for (const [name, args] of [
    ["generate_production_audio", generateAudio],
    ["generate_production_image", generateImage],
    ["publish_production_image", sceneArgs],
    ["order_production_render", game],
  ] as const) {
    expect((await call(name, args, ordinary)).body.error?.message).toBe("Unknown or unauthorized MCP tool");
    expect((await call(name, args, readOnly)).body.result?.isError).toBe(true);
  }
  expect((await call("generate_production_audio", generateAudio, unknownClient)).body.error?.message).toBe("Unknown or unauthorized MCP tool");
  expect(await db.select().from(schema.gameAudioTracks)).toHaveLength(0);
  expect(await db.select().from(schema.visualRepairJobs)).toHaveLength(0);
  expect(await db.select().from(schema.renderJobs)).toHaveLength(0);

  const { trackId } = await read<{trackId: string}>("generate_production_audio", generateAudio);
  expect(await read("generate_production_audio", generateAudio)).toMatchObject({trackId});
  const bytes = await readFile(new URL("../../../web/public/visual/werewolf/opening-v1/door-effects.mp3", import.meta.url));
  await runAudioTrack(db, async () => ({ bytes, evidence: { fixture: true } }), undefined, trackId);
  expect(await read("read_production_audio", game)).toMatchObject({
    tracks: [{
      id: trackId,
      status: "ready",
      error: null,
      clipCounts: {
        total: preview.clipCount,
        ready: preview.clipCount,
        pending: 0,
        generating: 0,
        failed: 0,
      },
    }],
  });

  const queued = await read<{receipt: {accepted: boolean; jobId: string}}>("generate_production_image", generateImage);
  expect(queued.receipt.accepted).toBe(true);
  expect(await read<typeof queued>("generate_production_image", generateImage)).toEqual(queued);
  const job = await complete();
  expect(job.id).toBe(queued.receipt.jobId);
  const versionArgs = { ...sceneArgs, versionId: job.id };
  const detail = await call<{expectedVersion: number; expectedPublication: number; selectedVersion: {id: string}}>("read_production_scene", versionArgs);
  expect(detail.body.result?.structuredContent).toMatchObject({expectedVersion: 1, expectedPublication: 0, selectedVersion: {id: job.id}});
  const detailVisuals = (detail.body.result as { _meta?: { houseVisuals?: { versionImages?: Record<string, string>; sceneImages?: Record<string, string> } } } | undefined)?._meta?.houseVisuals;
  expect(detailVisuals?.versionImages?.[job.id]).toMatch(/^data:image\/jpeg;base64,/);
  expect(detailVisuals?.sceneImages?.[scene!.key]).toMatch(/^data:image\/jpeg;base64,/);
  const previewImage = detail.body.result?.content?.find(block => block.type === "image");
  expect(previewImage?.mimeType).toBe("image/jpeg");
  expect(await sharp(Buffer.from(previewImage!.data!, "base64")).metadata()).toMatchObject({width: 640, height: 360});
  expect((await call("read_production_scene", versionArgs, ordinary)).body.result?.content).toBeUndefined();
  const [version] = await db.select().from(schema.visualMediaVersions);
  const publicImage = `/api/games/${gameId}/visual/artifacts/${version!.imageArtifactId}`;
  expect((await app.request(publicImage)).status).toBe(404);
  const publish = { ...versionArgs, expectedVersion: 1, expectedPublication: 0, publicationAudience: "public", requestId: "mcp-publication" };
  expect((await call("publish_production_image", publish, ordinary)).body.error?.message).toBe("Unknown or unauthorized MCP tool");
  expect(await db.select().from(schema.visualMediaPublications)).toHaveLength(0);
  const published = await read<{receipt: {accepted: boolean; publicationId: string}}>("publish_production_image", publish);
  expect(published).toMatchObject({receipt: { accepted: true, code: "published", publicationId: expect.any(String) }});
  expect(await read<typeof published>("publish_production_image", publish)).toEqual(published);
  expect((await app.request(publicImage)).status).toBe(200);
  const listedAfterPublish = await call("list_production_scenes", audience);
  const listVisuals = (listedAfterPublish.body.result as { _meta?: { houseVisuals?: { sceneImages?: Record<string, string>; sceneImageVersions?: Record<string, number> } } } | undefined)?._meta?.houseVisuals;
  expect(listVisuals?.sceneImages?.[scene!.key]).toBe(publicImage);
  expect(listVisuals?.sceneImageVersions?.[scene!.key]).toBe(1);

  const moments = await read<{snapshot: unknown; moments: {momentId: string}[]}>("read_production_moments", { ...audience, thinking: true, kind: "speech", limit: 1 });
  const order = { ...audience, thinking: true, snapshot: moments.snapshot, momentIds: [moments.moments[0]!.momentId],
    settings: {width: 640, height: 360, fps: 24, reducedMotion: false, music: false, volume: 1, profile: { ending: "finish-score", overrides: {} }},
    copy: {}, requestKey: "mcp-media-export" };
  expect((await call("order_production_render", order, ordinary)).body.error?.message).toBe("Unknown or unauthorized MCP tool");
  const ordered = await read<{job: {id: string; state: string}}>("order_production_render", order);
  expect(ordered.job.state).toBe("queued");
  const frozen = await readJson((await renderJob(db, ordered.job.id)).input!);
  if (!("preparation" in frozen)) throw new Error("Expected Studio export preparation");
  expect(frozen.preparation.descriptor.recordings).toHaveLength(1);
  expect(frozen.preparation.descriptor.sourceSnapshot).toMatchObject({mediaReferences: {sceneIds: [job.sceneId]}});
  expect(await read("get_production_render", {jobId: ordered.job.id})).toMatchObject({job: ordered.job});

  if (!job.sceneId) throw new Error("Expected a scene repair job");
  const firstRegeneration = { ...sceneArgs, action: "regenerate", expectedVersion: 1, requestId: "mcp-interrupted-scene" };
  const interrupted = await read<{receipt: {jobId: string}}>("generate_production_image", firstRegeneration);
  const interruptedJob = await claimVisualMediaJob(db, "interrupted-worker");
  expect(interruptedJob).toMatchObject({id: interrupted.receipt.jobId});
  const operation = await reserveVisualRender(db, gameId, `media:${interrupted.receipt.jobId}:composition`, {
    operation: "create", background: "opaque", prompt: "Interrupted fixture", width: 640, height: 360, references: [],
  }, job.sceneId, interrupted.receipt.jobId);
  await visualImageJournal(db, operation).begin({ provider: "google", model: "gemini-nano-banana-3", requestHash: "fixture" });
  await db.update(schema.visualRepairJobs).set({status: "needs_reconciliation", owner: null, leaseUntil: null})
    .where(eq(schema.visualRepairJobs.id, interrupted.receipt.jobId));
  const oldAttempts = await readVisualSceneAttempts(db, gameId, job.sceneId, 0, 25);
  expect(oldAttempts.attempts).toEqual([expect.objectContaining({status: "needs_reconciliation", reconciliation: null})]);
  const regenerate = { ...sceneArgs, action: "regenerate", expectedVersion: 2, requestId: "mcp-fresh-scene" };
  expect((await call("generate_production_image", regenerate, ordinary)).body.error?.message).toBe("Unknown or unauthorized MCP tool");
  const fresh = await read<{receipt: {accepted: boolean; code: string; version: number; jobId: string}}>("generate_production_image", regenerate);
  expect(fresh).toMatchObject({receipt: {accepted: true, code: "queued", version: 3}});
  expect(await read<typeof fresh>("generate_production_image", regenerate)).toEqual(fresh);
  expect((await complete()).id).toBe(fresh.receipt.jobId);
  expect(await readVisualSceneAttempts(db, gameId, job.sceneId, 0, 25)).toEqual(oldAttempts);
  expect((await db.select().from(schema.visualRepairJobs)).filter(row => row.version === 3)).toHaveLength(1);
  await db.delete(schema.userRoles).where(eq(schema.userRoles.userId, userId));
  expect((await call("read_production_audio", game)).status).toBe(401);
  expect((await call("publish_production_image", publish)).status).toBe(401);
  expect(await db.select().from(schema.visualMediaPublications)).toHaveLength(1);
  expect(calls).toBe(0);
});

test("Production refuses unfinished games and caller-authored scene fields", async () => {
  const headers = await operator("producer"), app = createVisualReplayProductionRoutes(db), root = `/api/admin/production/games/${gameId}/visual`;
  const scene = (await readReplayVisualProduction(db, gameId)).scenes[0]!;
  expect((await app.request(`${root}/missing`, { method: "POST", headers, body: JSON.stringify({ key: scene.key, previewHash: scene.previewHash, requestId: "extra", cast: ["invented"] }) })).status).toBe(400);
  await db.update(schema.games).set({ status: "in_progress" }).where(eq(schema.games.id, gameId));
  expect((await app.request(root, { headers })).status).toBe(409);
  expect((await app.request(`${root}/missing`, { method: "POST", headers, body: JSON.stringify({ key: scene.key, previewHash: scene.previewHash, requestId: "running" }) })).status).toBe(409);
  expect(await db.select().from(schema.visualScenes)).toHaveLength(0);
});

test("the production API rejects retired regeneration acknowledgement inputs", async () => {
  const headers = await operator("producer"), app = createVisualReplayProductionRoutes(db);
  const url = `/api/admin/production/games/${gameId}/visual/media`;
  const result = await app.request(url, {method: "POST", headers, body: JSON.stringify({requestId: crypto.randomUUID(), sceneId: "scene", expectedVersion: 0, action: "regenerate", acknowledgeUncertainAttempts: ["attempt"]})});
  expect(result.status).toBe(400);
  expect((await readVisualMedia(db, gameId)).jobs).toHaveLength(0);
});

test("new renders retain the frozen reference artifact and its head framing", async () => {
  const bytes = await sharp({ create: { width: 32, height: 48, channels: 4, background: "transparent" } }).png().toBuffer();
  const referenceArtifactId = await storeVisualArtifact(db, gameId, bytes);
  const headRectangle = { x: .2, y: .1, width: .4, height: .3 };
  await db.insert(schema.visualGameAssets).values({ gameId, profiles: [], cast: [{ id: "p0", name: "Player 0", referenceArtifactId, headRectangle, performanceInstructions: "", portraitFallback: false }] });
  await render((await readReplayVisualProduction(db, gameId)).scenes[0]!);
  const job = (await claimVisualMediaJob(db, "test-worker"))!;
  expect(job.plan.cast.find(member => member.id === "p0")).toMatchObject({ referenceArtifactId, headRectangle });
  expect(calls).toBe(0);
});

test("multi-scene visual renders queue back-to-back, enforce per-scene safety, and appear immediately in /api/admin/production/tasks", async () => {
  const headers = await operator("producer");
  const app = new Hono()
    .route("/", createVisualReplayProductionRoutes(db))
    .route("/", createProductionStudioRoutes(db));
  const root = `/api/admin/production/games/${gameId}`;
  const scenesRes = await app.request(`${root}/scenes?audience=public&limit=50`, { headers });
  expect(scenesRes.status).toBe(200);
  const { items: scenes } = await scenesRes.json() as { items: Array<{ key: string; previewHash: string; roomName: string; round: number | null }> };
  expect(scenes).toHaveLength(3);

  // Queue all 3 different scenes concurrently/back-to-back on the same game without game_pending rejection.
  const responses = await Promise.all(
    scenes.map((scene, index) =>
      app.request(`${root}/visual/missing`, {
        method: "POST",
        headers,
        body: JSON.stringify({ key: scene.key, previewHash: scene.previewHash, requestId: `multi-scene-${index}` }),
      }),
    ),
  );
  const receipts = await Promise.all(responses.map(async (res) => {
    expect(res.status).toBe(200);
    return await res.json() as { accepted: boolean; code: string; version: number; jobId: string };
  }));
  for (const receipt of receipts) {
    expect(receipt).toMatchObject({ accepted: true, code: "queued", version: 1 });
    expect(typeof receipt.jobId).toBe("string");
  }
  expect(new Set(receipts.map(r => r.jobId)).size).toBe(3);

  // Per-scene active uniqueness still blocks queuing a second active job on the exact same scene.
  const duplicateMissing = await app.request(`${root}/visual/missing`, {
    method: "POST",
    headers,
    body: JSON.stringify({ key: scenes[0]!.key, previewHash: scenes[0]!.previewHash, requestId: "dup-missing-0" }),
  });
  expect(duplicateMissing.status).toBe(409);
  expect(await duplicateMissing.json()).toMatchObject({ accepted: false, code: "stale_version" });

  const mediaAfterQueue = await readVisualMedia(db, gameId);
  expect(mediaAfterQueue.jobs).toHaveLength(3);
  expect(mediaAfterQueue.jobs.map(j => j.id).sort()).toEqual(receipts.map(r => r.jobId).sort());
  const firstSceneId = mediaAfterQueue.jobs.find(j => j.id === receipts[0]!.jobId)!.sceneId!;
  const duplicateMedia = await app.request(`${root}/visual/media`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "regenerate", sceneId: firstSceneId, expectedVersion: 1, requestId: "dup-media-0" }),
  });
  expect(duplicateMedia.status).toBe(409);
  expect(await duplicateMedia.json()).toMatchObject({ accepted: false, code: "already_pending" });
  expect((await readVisualMedia(db, gameId)).jobs).toHaveLength(3);

  // All 3 queued visual_scene jobs immediately surface in GET /api/admin/production/tasks with canonical sceneKeys and labels.
  const tasksRes = await app.request(`/api/admin/production/tasks?gameId=${encodeURIComponent(gameId)}`, { headers });
  expect(tasksRes.status).toBe(200);
  const tasksBody = decodeStudioTaskQueueResponse(await tasksRes.json());
  expect(tasksBody.summary.active).toBe(3);
  const visualTasks = tasksBody.tasks.filter(t => t.kind === "visual_scene");
  expect(visualTasks).toHaveLength(3);
  expect(new Set(visualTasks.map(t => t.target.sceneKey))).toEqual(new Set(scenes.map(s => s.key)));
  expect(visualTasks.map(t => t.target.label).sort()).toEqual([
    "Garden nook · Round 1 · v1",
    "Lobby · Round 1 · v1",
    "Lobby · Round 2 · v1",
  ]);
  for (const task of visualTasks) {
    expect(task.status).toBe("queued");
    // Clicking "Inspect scene" from the Task Drawer resolves the exact scene via canonical sceneKey.
    const detailRes = await app.request(`${root}/scenes/${encodeURIComponent(task.target.sceneKey!)}?audience=public`, { headers });
    expect(detailRes.status).toBe(200);
  }

  // Claiming one job surfaces it as running while the others remain queued.
  const claimed = await claimVisualMediaJob(db, "tasks-check-worker");
  expect(claimed).not.toBeNull();
  const runningRes = await app.request(`/api/admin/production/tasks?gameId=${encodeURIComponent(gameId)}&status=active`, { headers });
  const runningBody = decodeStudioTaskQueueResponse(await runningRes.json());
  expect(runningBody.summary.active).toBe(3);
  expect(runningBody.tasks.find(t => t.id === `visual:${claimed!.id}`)).toMatchObject({
    status: "running",
    progress: { completed: 0, total: 1, pct: 40, step: "rendering" },
  });
  expect(runningBody.tasks.filter(t => t.status === "queued")).toHaveLength(2);

  // Complete all 3 jobs, then queue regeneration on 2 different scenes via POST /visual/media back-to-back.
  const image = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#332244" } }).png().toBuffer();
  const imageArtifactId = await storeVisualArtifact(db, gameId, image);
  await executeVisualMediaJob(db, claimed!, new AbortController().signal, async () => ({
    imageArtifactId,
    localization: { count: claimed!.plan.cast.length, verifiedParticipantIds: claimed!.plan.cast.map(m => m.id), anchors: [] },
  }));
  await complete();
  await complete();

  const allSceneIds = [...new Set((await readVisualMedia(db, gameId)).jobs.map(j => j.sceneId!))];
  expect(allSceneIds).toHaveLength(3);
  const regenA = await app.request(`${root}/visual/media`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "regenerate", sceneId: allSceneIds[0]!, expectedVersion: 1, requestId: "regen-a" }),
  });
  const regenB = await app.request(`${root}/visual/media`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "regenerate", sceneId: allSceneIds[1]!, expectedVersion: 1, requestId: "regen-b" }),
  });
  expect(regenA.status).toBe(200);
  expect(regenB.status).toBe(200);
  expect(await regenA.json()).toMatchObject({ accepted: true, code: "queued", version: 2 });
  expect(await regenB.json()).toMatchObject({ accepted: true, code: "queued", version: 2 });

  const afterRegenRes = await app.request(`/api/admin/production/tasks?gameId=${encodeURIComponent(gameId)}`, { headers });
  const afterRegenBody = decodeStudioTaskQueueResponse(await afterRegenRes.json());
  expect(afterRegenBody.summary).toMatchObject({ active: 2, succeeded: 3, failed: 0 });
  expect(calls).toBe(0);
});

test("local visual media worker and SQS visual_repair handler both drain multi-scene queues sequentially in FIFO order", async () => {
  const inventory = await readReplayVisualProduction(db, gameId);
  expect(inventory.scenes).toHaveLength(3);
  const image = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#223344" } }).png().toBuffer();
  const imageArtifactId = await storeVisualArtifact(db, gameId, image);

  // 1. Local dev worker (startVisualMediaWorker) drains Scene 0 -> Scene 1 -> Scene 2 immediately without SQS.
  const firstBatchIds: string[] = [];
  for (const [index, scene] of inventory.scenes.entries()) {
    const receipt = await render(scene, `local-drain-${index}`);
    expect(receipt).toMatchObject({ accepted: true, code: "queued" });
    firstBatchIds.push(receipt.jobId!);
  }
  const executedLocal: string[] = [];
  let resolveLocalDone!: () => void;
  const localDone = new Promise<void>(resolve => { resolveLocalDone = resolve; });
  const worker = startVisualMediaWorker(db, () => true, async (workerDb, job, signal) => {
    await executeVisualMediaJob(workerDb, job, signal, async () => ({
      imageArtifactId,
      localization: { count: job.plan.cast.length, verifiedParticipantIds: job.plan.cast.map(m => m.id), anchors: [] },
    }));
    executedLocal.push(job.id);
    if (executedLocal.length === firstBatchIds.length) resolveLocalDone();
  });
  try {
    await Promise.race([
      localDone,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Local visual media worker did not drain queued jobs")), 5_000)),
    ]);
  } finally {
    await worker.stop();
  }
  expect(executedLocal).toEqual(firstBatchIds);
  expect((await readVisualMedia(db, gameId)).jobs.every(j => j.status === "ready")).toBe(true);

  // 2. AWS SQS handler (executeAsyncJob visual_repair) drains remaining queued jobs via 1s follow-ups and stops clean when empty.
  const prevQueueUrl = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
  const sent: Array<{ delaySeconds: number; body: { kind: string; targetId: string } }> = [];
  process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/123456789012/test-async";
  setCloudJobTransportForTests({
    async send(spec) {
      sent.push({ delaySeconds: spec.delaySeconds ?? 0, body: JSON.parse(spec.body) as { kind: string; targetId: string } });
      return { messageId: `msg-${sent.length}` };
    },
  });
  try {
    const sceneRows = await db.select().from(schema.visualScenes).where(eq(schema.visualScenes.gameId, gameId));
    expect(sceneRows).toHaveLength(3);
    const secondBatchIds: string[] = [];
    for (const [index, sceneRow] of sceneRows.entries()) {
      const receipt = await controlVisualMedia(db, gameId, "operator", {
        action: "regenerate",
        sceneId: sceneRow.id,
        expectedVersion: 1,
        requestId: `sqs-drain-${index}`,
      });
      expect(receipt).toMatchObject({ accepted: true, code: "queued", version: 2 });
      secondBatchIds.push(receipt.jobId!);
    }
    // Flush any fire-and-forget SQS messages from queueing so we isolate follow-ups from executeAsyncJob.
    await new Promise(resolve => setTimeout(resolve, 20));
    sent.length = 0;

    const executedSqs: string[] = [];
    const executeVisualMedia: typeof executeVisualMediaJob = async (workerDb, job, signal) => {
      await executeVisualMediaJob(workerDb, job, signal, async () => ({
        imageArtifactId,
        localization: { count: job.plan.cast.length, verifiedParticipantIds: job.plan.cast.map(m => m.id), anchors: [] },
      }));
      executedSqs.push(job.id);
    };

    // Pass 1: claims job 0, enqueues follow-up for job 1.
    const r1 = await executeAsyncJob(db, { schema: "house.async-job.v1", kind: "visual_repair", targetId: secondBatchIds[0]! }, { executeVisualMedia });
    expect(r1.status).toBe("processed");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ delaySeconds: 1, body: { kind: "visual_repair", targetId: secondBatchIds[1]! } });
    sent.length = 0;

    // Pass 2: claims job 1, enqueues follow-up for job 2.
    const r2 = await executeAsyncJob(db, { schema: "house.async-job.v1", kind: "visual_repair", targetId: secondBatchIds[1]! }, { executeVisualMedia });
    expect(r2.status).toBe("processed");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ delaySeconds: 1, body: { kind: "visual_repair", targetId: secondBatchIds[2]! } });
    sent.length = 0;

    // Pass 3: claims job 2, queue empty -> schedules ZERO follow-ups (Aurora 0-ACU safe).
    const r3 = await executeAsyncJob(db, { schema: "house.async-job.v1", kind: "visual_repair", targetId: secondBatchIds[2]! }, { executeVisualMedia });
    expect(r3.status).toBe("processed");
    expect(sent).toEqual([]);
    expect(executedSqs).toEqual(secondBatchIds);
  } finally {
    setCloudJobTransportForTests(null);
    if (prevQueueUrl === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = prevQueueUrl;
  }
  expect(calls).toBe(0);
});

test("R38: new Tribunal round stages one unified visual scene covering Lobby, Accusation, and Defense, and MCP surfaces boundary/phase metadata", async () => {
  // Advance fixture from 5 alive down to Final 3 and enter Tribunal.
  state.eliminatePlayer("p4");
  state.eliminatePlayer("p3");
  state.startRound();
  state.setEndgameStage("tribunal");

  await beat(Phase.LOBBY, [], undefined, "public", "p0");
  const lobbyDialogueSeq = dialogueSequence;
  await beat(Phase.ACCUSATION, [], undefined, "public", "p0");
  const accusationDialogueSeq = dialogueSequence;
  state.recordEndgameSpeech({
    speechKind: "accusation",
    playerId: "p0",
    targetId: "p2",
    text: "Player 2 hid behind both alliances.",
    provenance: "agent",
    phase: Phase.ACCUSATION,
    correlationKey: "tribunal:r3:accuse:p0:p2",
  });
  await beat(Phase.DEFENSE, [], undefined, "public", "p2");
  const defenseDialogueSeq = dialogueSequence;

  const inventory = await readReplayVisualProduction(db, gameId);
  const tribunalScenes = inventory.scenes.filter((scene) => scene.roomId === "tribunal");
  expect(tribunalScenes).toHaveLength(1);
  const tribunal = tribunalScenes[0]!;
  expect(tribunal.participants.map((p) => p.id)).toEqual(["p0", "p1", "p2"]);
  expect(tribunal.phase).toBe(Phase.LOBBY);
  expect(tribunal.stage).toBe("tribunal");
  expect(tribunal.round).toBe(state.round);
  expect(tribunal.afterDialogueSequence).toBe(lobbyDialogueSeq - 1);

  // Render and publish that single Tribunal scene -> viewer binds Lobby, Accusation, AND Defense uniformly.
  const receipt = await render(tribunal, "r38-unified-tribunal");
  expect(receipt).toMatchObject({ accepted: true, version: 1 });
  const job = await complete();
  expect(job.plan.roomVersion).toBe(2);
  expect(job.plan.placements.every((p) => p.sectionId === "tribunal-arc")).toBe(true);
  await controlVisualMedia(db, gameId, "operator", {
    action: "publish",
    requestId: "r38-publish-tribunal",
    sceneId: job.sceneId!,
    expectedVersion: 1,
    expectedPublication: 0,
    versionId: job.id,
  });

  const viewer = await readViewerMedia(db, gameId);
  expect(viewer.bindings[lobbyDialogueSeq]).toBe(job.sceneId!);
  expect(viewer.bindings[accusationDialogueSeq]).toBe(job.sceneId!);
  expect(viewer.bindings[defenseDialogueSeq]).toBe(job.sceneId!);

  // Verify list_production_scenes and read_production_scene surface boundarySequence, afterDialogueSequence, phase, stage.
  const producerUserId = "r38-producer";
  await db.insert(schema.users).values({ id: producerUserId, displayName: "R38 Producer" }).onConflictDoNothing();
  await grantTestAuthority(db, producerUserId, [], "producer");
  const mcpList = await executeProductionMedia(db, producerUserId, "list_production_scenes", {
    gameIdOrSlug: gameId,
    audience: "public",
  });
  const listContent = mcpList.structuredContent as {
    status: string;
    items: Array<{
      key: string;
      roomName: string;
      round: number | null;
      phase: string | null;
      stage: string | null;
      boundarySequence: number;
      afterDialogueSequence: number;
    }>;
  };
  expect(listContent.status).toBe("ok");
  const mcpTribunal = listContent.items.find((item) => item.key === tribunal.key);
  expect(mcpTribunal).toMatchObject({
    key: tribunal.key,
    roomName: "Tribunal",
    round: state.round,
    phase: Phase.LOBBY,
    stage: "tribunal",
    boundarySequence: tribunal.boundarySequence,
    afterDialogueSequence: tribunal.afterDialogueSequence,
  });

  const mcpRead = await executeProductionMedia(db, producerUserId, "read_production_scene", {
    gameIdOrSlug: gameId,
    audience: "public",
    sceneKey: tribunal.key,
  });
  expect(mcpRead.structuredContent).toMatchObject({
    status: "ok",
    scene: {
      key: tribunal.key,
      phase: Phase.LOBBY,
      stage: "tribunal",
      boundarySequence: tribunal.boundarySequence,
      afterDialogueSequence: tribunal.afterDialogueSequence,
    },
  });
});

test("R38: historical games with two persisted v1 Tribunal scenes retain both bindings and disambiguated MCP metadata", async () => {
  state.eliminatePlayer("p4");
  state.eliminatePlayer("p3");
  state.startRound();
  state.setEndgameStage("tribunal");

  const lobbyBoundary = turnSequence;
  const lobbyAfterDialogue = dialogueSequence;
  await beat(Phase.LOBBY, [], undefined, "public", "p0");
  const lobbyDialogueSeq = dialogueSequence;
  await beat(Phase.ACCUSATION, [], undefined, "public", "p0");
  const accusationDialogueSeq = dialogueSequence;
  state.recordEndgameSpeech({
    speechKind: "accusation",
    playerId: "p0",
    targetId: "p2",
    text: "Player 2 steered every vote.",
    provenance: "agent",
    phase: Phase.ACCUSATION,
    correlationKey: "tribunal:r3:accuse:historical",
  });
  const defenseBoundary = turnSequence;
  const defenseAfterDialogue = dialogueSequence;
  await beat(Phase.DEFENSE, [], undefined, "public", "p2");
  const defenseDialogueSeq = dialogueSequence;

  const cast = ["p0", "p1", "p2"].map((id, idx) => ({
    id,
    name: `Player ${idx}`,
    referenceArtifactId: `ref-${id}`,
    performanceInstructions: "Still",
  }));
  const img = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#222222" } }).png().toBuffer();
  const artifact1 = await storeVisualArtifact(db, gameId, img);
  const artifact2 = await storeVisualArtifact(db, gameId, img);

  const plan1 = {
    version: 1 as const,
    roomId: "tribunal" as const,
    roomVersion: 1,
    backgroundArtifactId: null,
    cast,
    placements: [
      { playerId: "p0", sectionId: "listeners", position: "left seat", role: "participant" as const },
      { playerId: "p1", sectionId: "listeners", position: "center seat", role: "participant" as const },
      { playerId: "p2", sectionId: "listeners", position: "right seat", role: "participant" as const },
    ],
    allianceGroups: [] as readonly (readonly string[])[],
    cues: [] as readonly { playerId: string; cue: string | null }[],
  };
  const plan2 = {
    ...plan1,
    placements: [
      { playerId: "p0", sectionId: "listeners", position: "left seat", role: "participant" as const },
      { playerId: "p1", sectionId: "listeners", position: "center seat", role: "participant" as const },
      { playerId: "p2", sectionId: "address", position: "left seat", role: "addressing" as const },
    ],
  };

  const scene1Id = "hist-tribunal-1";
  const scene2Id = "hist-tribunal-2";
  await db.insert(schema.visualScenes).values([
    {
      id: scene1Id,
      gameId,
      roomId: "tribunal",
      boundarySequence: lobbyBoundary,
      afterDialogueSequence: lobbyAfterDialogue,
      plan: plan1,
      planHash: sha256StableJson(plan1),
      status: "ready",
      imageArtifactId: artifact1,
      annotatedArtifactId: artifact1,
      anchors: [],
    },
    {
      id: scene2Id,
      gameId,
      roomId: "tribunal",
      boundarySequence: defenseBoundary,
      afterDialogueSequence: defenseAfterDialogue,
      plan: plan2,
      planHash: sha256StableJson(plan2),
      status: "ready",
      imageArtifactId: artifact2,
      annotatedArtifactId: artifact2,
      anchors: [],
    },
  ]);

  const inventory = await readReplayVisualProduction(db, gameId);
  const tribunalScenes = inventory.scenes.filter((scene) => scene.roomId === "tribunal");
  expect(tribunalScenes).toHaveLength(2);
  expect(tribunalScenes.map((scene) => ({
    sceneId: scene.sceneId,
    boundarySequence: scene.boundarySequence,
    afterDialogueSequence: scene.afterDialogueSequence,
    round: scene.round,
    phase: scene.phase,
    stage: scene.stage,
  }))).toEqual([
    {
      sceneId: scene1Id,
      boundarySequence: lobbyBoundary,
      afterDialogueSequence: lobbyAfterDialogue,
      round: state.round,
      phase: Phase.LOBBY,
      stage: "tribunal",
    },
    {
      sceneId: scene2Id,
      boundarySequence: defenseBoundary,
      afterDialogueSequence: defenseAfterDialogue,
      round: state.round,
      phase: Phase.DEFENSE,
      stage: "tribunal",
    },
  ]);

  const viewer = await readViewerMedia(db, gameId);
  expect(viewer.bindings[lobbyDialogueSeq]).toBe(scene1Id);
  expect(viewer.bindings[accusationDialogueSeq]).toBe(scene1Id);
  expect(viewer.bindings[defenseDialogueSeq]).toBe(scene2Id);
});

test("R38: renderMissingReplayScene for a v2 Tribunal scene never inherits an upgraded game's frozen v1 Tribunal background", async () => {
  // Append a Tribunal stage to the completed fixture game with no existing Tribunal visual_scenes row.
  state.eliminatePlayer("p4");
  state.eliminatePlayer("p3");
  state.startRound();
  state.setEndgameStage("tribunal");
  await beat(Phase.LOBBY, [], undefined, "public", "p0");

  // Seed legacy v1 Tribunal background on visualGameAssets and distinct v2 background in visualRoomLibrary.
  const v1Bg = await sharp({ create: { width: 64, height: 36, channels: 3, background: "#553322" } }).png().toBuffer();
  const v2Bg = await sharp({ create: { width: 64, height: 36, channels: 3, background: "#1b2024" } }).png().toBuffer();
  const v1BgId = await storeVisualArtifact(db, gameId, v1Bg);
  await db.insert(schema.visualGameAssets).values({
    gameId,
    profiles: [],
    cast: [],
    portraits: {},
    backgrounds: { tribunal: v1BgId },
    status: "ready",
  }).onConflictDoNothing();
  await db.insert(schema.visualRoomLibrary).values(
    await storeFields({ roomId: "tribunal", version: 2, image: v2Bg }, { image: "image" }),
  ).onConflictDoNothing();

  const inventory = await readReplayVisualProduction(db, gameId);
  const tribunalMissing = inventory.scenes.find((scene) => scene.roomId === "tribunal" && scene.sceneId === null);
  expect(tribunalMissing).toBeDefined();

  await render(tribunalMissing!);
  const createdScene = (await db.select().from(schema.visualScenes).where(eq(schema.visualScenes.gameId, gameId))).find((row) => row.roomId === "tribunal");
  expect(createdScene).toBeDefined();
  expect(createdScene!.plan.roomVersion).toBe(2);
  expect(createdScene!.plan.backgroundArtifactId).toBeTruthy();
  expect(createdScene!.plan.backgroundArtifactId).not.toBe(v1BgId);
  const [updatedAssets] = await db.select().from(schema.visualGameAssets).where(eq(schema.visualGameAssets.gameId, gameId));
  expect(updatedAssets?.backgrounds.tribunal).toBe(v1BgId);
  expect(updatedAssets?.backgrounds["tribunal:v2"]).toBe(createdScene!.plan.backgroundArtifactId ?? undefined);
});
