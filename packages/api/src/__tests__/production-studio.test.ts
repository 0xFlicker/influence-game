import { storeFields, loadPayloads, setPayloadObjectStoreForTests } from "../services/payload-storage.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { GameState, getHousePortraitKey, Phase } from "@influence/engine";
import { completedWerewolfResultsFixture as werewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { replayWerewolf, werewolfActionPlans } from "@influence/engine/werewolf";
import { werewolfConversationScene } from "@influence/engine/werewolf/visual-scenes";
import { productionMomentKey } from "@influence/engine/production-moments";
import { stableProductionJson, type ProductionExportDescriptor } from "@influence/engine/production-moments/export";
import type { ProductionPresentationSettings } from "@influence/engine/production-moments/settings";
import { schema, type DrizzleDB } from "../db/index.js";
import { getPermissionsForUser } from "../db/rbac.js";
import { createSessionToken, type AuthEnv } from "../middleware/auth.js";
import { createProductionStudioRoutes } from "../routes/production-studio.js";
import { createAudioRoutes } from "../routes/audio.js";
import { createWerewolfRoutes } from "../routes/werewolf.js";
import { createVisualReplayProductionRoutes } from "../routes/visual-replay-production.js";
import { appendGameEvents } from "../services/game-events.js";
import { createInitialGameExecutionStateV1, initializeGameExecutionAuthority } from "../services/game-turn-commit.js";
import { initialGameTranscriptStateValues } from "../services/transcript-capture.js";
import { readInfluenceProductionSource } from "../services/influence-production-source.js";
import { buildWerewolfProductionSourceSnapshot, readWerewolfProductionSource } from "../services/werewolf-production-source.js";
import { readWerewolfWatch } from "../services/werewolf-presentation.js";
import { createResolvedRoundCanonicalEventFixture, insertGame, insertOwner, withJuryWinner, withRetrospective, insertRetrospectiveTranscriptFixture } from "./durable-run-test-utils.js";
import { grantTestAuthority } from "./rbac-fixtures.js";
import { setupTestDB } from "./test-utils.js";
import { testPayloadStore } from "./payload-test-store.js";
import { seedProductionStudioFixture } from "./production-studio-fixtures.js";

let db: DrizzleDB, app: Hono<AuthEnv>, token: string;
const originalSecret = process.env.JWT_SECRET;
const settings: ProductionPresentationSettings = { width: 640, height: 360, fps: 24, reducedMotion: false, music: false, volume: 1, profile: { ending: "finish-score", overrides: {} } };
beforeEach(async () => {
  db = await setupTestDB(); process.env.JWT_SECRET = "local-production-studio-route-test";
  await db.insert(schema.users).values({ id: "operator" });
  // Deliberately claim more in the JWT than the database grants.
  token = await createSessionToken("operator", { roles: ["sysop"], permissions: ["manage_roles", "view_admin"] });
  app = new Hono<AuthEnv>(); app.route("/", createVisualReplayProductionRoutes(db)); app.route("/", createProductionStudioRoutes(db));
  app.route("/", createAudioRoutes(db));
});
afterEach(() => { if (originalSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = originalSecret; });
const root = (gameId: string) => `/api/admin/production/games/${gameId}`;
function request(path: string, body?: unknown, authorization = token) {
  return app.request(path, { method: body === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${authorization}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }) });
}
async function influence(id = "studio-influence", retrospective = true) {
  const gameId = await insertGame(db, { id, status: "completed" });
  await db.insert(schema.gamePlayers).values(["atlas", "echo", "mira", "nyx"].map(id => ({ id, gameId, persona: JSON.stringify({ name: id, personality: "Frozen" }), agentConfig: "{}" })));
  const ownerEpoch = await insertOwner(db, gameId);
  const competition = withJuryWinner(createResolvedRoundCanonicalEventFixture(gameId), "mira");
  const original = GameState.fromCanonicalEvents(competition);
  original.recordPhaseEntered(Phase.END);
  const events = retrospective ? withRetrospective(competition, 1000) : original.getCanonicalEvents();
  await appendGameEvents(db, { gameId, ownerEpoch, events });
  await insertRetrospectiveTranscriptFixture(db, events);
  const [transcript] = await db.insert(schema.transcripts).values({ gameId, round: 1, phase: Phase.LOBBY, scope: "public", fromPlayerId: "atlas",
    text: "Accepted original speech", thinking: "Accepted independent thinking", timestamp: 1 }).returning();
  const source = await readInfluenceProductionSource(db, gameId);
  const speech = source.catalog.moments.find(moment => moment.source.kind === "influence-transcript" && moment.source.transcriptId === String(transcript!.id) && moment.kind === "speech")!;
  const thought = source.catalog.moments.find(moment => moment.source.kind === "influence-transcript" && moment.source.transcriptId === String(transcript!.id) && moment.kind === "thinking")!;
  return { gameId, source, speech, thought };
}
test("first-time Studio and MCP audio share a bounded 532-clip preparation and a recoverable queue receipt", async () => {
  const { compileAudioDelivery } = await import("@influence/engine/audio-delivery");
  const { providerAcceptedDecisionId } = await import("@influence/engine");
  const { storeJson, setPayloadObjectStoreForTests } = await import("../services/payload-storage.js");
  const { testPayloadStore } = await import("./payload-test-store.js");
  const { createMcpRoutes } = await import("../routes/mcp.js");
  const { getMcpOAuthResourceUri, MCP_OAUTH_CLIENT_ID } = await import("../services/mcp-oauth.js");
  const { runAudioTrack } = await import("../services/audio-tracks.js");
  const { sha256StableJson } = await import("../services/stable-hash.js");
  await producer();
  const gameId = await insertGame(db, { id: "large-historical-recording", status: "completed" });
  const speaker = "atlas";
  await db.insert(schema.gamePlayers).values({ id: speaker, gameId, persona: '{"name":"Atlas"}', agentConfig: "{}" });
  const lines = Array.from({ length: 532 }, (_, index) => ({
    text: `Accepted line ${index}.`, attempt: `attempt-${index}`, timestamp: index + 1,
  }));
  await db.insert(schema.transcripts).values(lines.map(({ text, attempt, timestamp }) => ({
    gameId, round: 1, phase: Phase.LOBBY, fromPlayerId: speaker, speakerPlayerId: speaker, text, timestamp,
    safeContext: { version: 1 as const, decisionId: providerAcceptedDecisionId(attempt) },
  })));
  await db.insert(schema.providerLogicalCalls).values(await Promise.all(lines.map(async ({ text, attempt }) => ({
    id: attempt, gameId, actorId: speaker, actorName: "Atlas", actorRole: "player", action: "lobby",
    semanticCoordinate: {}, semanticCoordinateHash: attempt, acceptedAttemptId: attempt, acceptedCatalogId: "fixture",
    acceptedValue: await storeJson({text}), acceptedValueSha256: sha256StableJson({text}), acceptedAt: new Date().toISOString(),
    audioDelivery: await storeJson({ version: 1 as const, fields: [{path:["text"], delivery: compileAudioDelivery(`<soft>${text}</soft>`, "speech")}] }),
  }))));
  const mcpResource = getMcpOAuthResourceUri();
  const mcp = createMcpRoutes(db, {
    tokenValidator: async () => ({ok: true, context: {
      userId: "operator", clientId: MCP_OAUTH_CLIENT_ID, resource: mcpResource,
      scope: "producer producer:media", scopes: ["producer", "producer:media"],
      authProfile: "subject", expiresAt: Math.floor(Date.now() / 1000) + 60,
    }}),
    auditLogger: () => undefined,
  });
  let extensions = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 1,
    fetch(req, listener) {
      const router = new URL(req.url).pathname === new URL(mcpResource).pathname ? mcp : app;
      return router.fetch(req, { allowAudioPreparation() { extensions++; listener.timeout(req, 90); } });
    },
  });
  const studioAudio = (body?: object) => fetch(new URL(root(gameId) + "/audio", server.url), {
    method: body ? "POST" : "GET", headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
    ...(body && { body: JSON.stringify(body) }),
  });
  const mcpAudio = async (name: string, args: object) => {
    const response = await fetch(new URL(new URL(mcpResource).pathname, server.url), {
      method: "POST", headers: {Authorization: "Bearer fixture", "Content-Type": "application/json", Accept: "application/json, text/event-stream"},
      body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args }}),
    });
    const reply = await response.json() as {result?: {structuredContent?: {status: string; trackId?: string}}};
    expect(reply.result?.structuredContent?.status).toBe("ok");
    return reply.result!.structuredContent!;
  };
  let reads = 0, writes = 0, peakReads = 0, peakWrites = 0, puts = 0;
  let failOnPut = 0;
  setPayloadObjectStoreForTests({
    async get(key) {
      peakReads = Math.max(peakReads, ++reads);
      try { await Bun.sleep(40); return await testPayloadStore.get(key); } finally { reads--; }
    },
    async putIfAbsent(key, bytes) {
      if (++puts === failOnPut) throw new Error("Fixture interrupted recipe upload");
      peakWrites = Math.max(peakWrites, ++writes);
      try { await Bun.sleep(40); return await testPayloadStore.putIfAbsent(key, bytes); } finally { writes--; }
    },
  });
  try {
    const response = await studioAudio();
    expect(response.status).toBe(200);
    const preview = await response.json() as { previewHash: string; clipCount: number; tracks: unknown[] };
    expect(preview).toMatchObject({clipCount: 532, tracks: []});
    expect(puts).toBe(0);
    const args = {gameIdOrSlug: gameId};
    expect(await mcpAudio("read_production_audio", args))
      .toMatchObject({previewHash: preview.previewHash, clipCount: 532});
    failOnPut = 24;
    const interrupted = await studioAudio({previewHash: preview.previewHash});
    expect(interrupted.status).toBe(500);
    expect(await db.select().from(schema.gameAudioTracks)).toHaveLength(0);
    expect(await db.select().from(schema.gameAudioAttempts)).toHaveLength(0);

    const queued = await mcpAudio("generate_production_audio", {...args, action: "generate", previewHash: preview.previewHash});
    expect(queued).toMatchObject({status: "ok", trackId: expect.any(String)});
    const writesAfterQueue = puts;
    const retry = await studioAudio({previewHash: preview.previewHash});
    expect(retry.status).toBe(202);
    const receipt = await retry.json() as { trackId: string };
    expect(queued).toMatchObject({ trackId: receipt.trackId });
    expect(puts).toBe(writesAfterQueue);
    expect(peakReads).toBeGreaterThan(1);
    expect(peakReads).toBeLessThanOrEqual(16);
    expect(peakWrites).toBeGreaterThan(1);
    expect(peakWrites).toBeLessThanOrEqual(16);
    expect(extensions).toBe(5);
  } finally {
    setPayloadObjectStoreForTests(testPayloadStore);
    await server.stop(true);
  }
  const synthesized = new Set<string>();
  await runAudioTrack(db, async recipe => {
    expect(recipe.synthesisText).toBe(`<soft>${recipe.text}</soft>`);
    synthesized.add(recipe.text);
    return { bytes: new TextEncoder().encode(recipe.text), durationMs: 1000, evidence: { fixture: true } };
  });
  expect(synthesized.size).toBe(532);
  expect(await (await request(root(gameId) + "/audio")).json()).toMatchObject({tracks: [{status: "ready"}]});
}, 120_000);

async function wolf() {
  const id = "studio-werewolf", events = await werewolfResultsFixture("saved", id, 2);
  await db.insert(schema.games).values({ id, slug: id, gameKind: "werewolf", status: "completed", startedAt: "2026-09-01T00:00:00.000Z", config: "{}" });
  await db.insert(schema.werewolfEvents).values(events.map(event => ({ gameId: id, sequence: event.sequence, event })));
  return { id, events };
}
async function producer() { await grantTestAuthority(db, "operator", [], "producer"); }
async function expectReadyAudio(gameId: string) {
  const [track] = await db.select().from(schema.gameAudioTracks).where(eq(schema.gameAudioTracks.gameId, gameId));
  expect(track?.status, track?.error ?? "Audio track was not published").toBe("ready");
}
function annotationBody(source: Awaited<ReturnType<typeof readInfluenceProductionSource>>, revision: number, tags: Record<string, string>) {
  return { snapshot: source.snapshot, audience: "public", thinking: true, expectedRevision: revision, tags };
}
function descriptorHash(descriptor: Omit<ProductionExportDescriptor, "hash">) {
  return `sha256:${createHash("sha256").update(stableProductionJson(descriptor)).digest("hex")}`;
}

test("hidden game audio remains producer-only with exact frozen versions and audience boundaries", async () => {
  const f = await wolf(); await producer();
  const {runAudioTrack} = await import("../services/audio-tracks.js");
  const preview = await (await request(`${root(f.id)}/audio`)).json() as {previewHash:string};
  expect((await request(`${root(f.id)}/audio`,{previewHash:preview.previewHash})).status).toBe(202);
  const mp3 = await readFile(new URL("../../../web/public/visual/werewolf/opening-v1/door-effects.mp3",import.meta.url));
  await runAudioTrack(db,async () => ({bytes:mp3,evidence:{fixture:true}}));
  await expectReadyAudio(f.id);
  const source = await buildWerewolfProductionSourceSnapshot(db,f.id,{audience:"omniscient",thinking:true});
  const publication = await (await request(`${root(f.id)}/audio/manifest?audience=omniscient&thinking=on`)).json() as import("@influence/engine/audio-track").PublishedAudioTrack;
  const thought = publication.clips.find(clip => clip.watch?.part === "thinking")!;
  expect(thought).toBeDefined(); expect(thought.url).toStartWith(`${root(f.id)}/audio/`);
  const ids = source.catalog.moments.map(moment => moment.id);
  const recordings = publication.clips.filter(clip => ids.includes(clip.momentId)).map(clip => ({momentId:clip.momentId,messageId:clip.momentId,speakerId:clip.speakerId,textHash:clip.textHash,sha256:clip.sha256,durationMs:clip.durationMs,versionId:clip.versionId}));
  const frozenResponse = await request(`${root(f.id)}/selection`,{snapshot:source.snapshot,audience:"omniscient",thinking:true,
    selection:{mode:"ids",thinking:true,ids},expectedMomentIds:ids,settings,copy:{},recordings});
  expect(frozenResponse.status).toBe(200);
  const frozen = await frozenResponse.json() as ProductionExportDescriptor;
  await db.update(schema.games).set({hiddenAt:new Date().toISOString()}).where(eq(schema.games.id,f.id));
  const pinned = await request(`${root(f.id)}/audio/versions`,{audience:"omniscient",thinking:true,versionIds:recordings.map(row => row.versionId)});
  expect(pinned.status).toBe(200);expect((await pinned.json() as typeof publication).clips).toEqual(publication.clips);
  expect((await request(`${root(f.id)}/selection/validate`,frozen)).status).toBe(200);
  const bytes = await request(thought.url);expect(bytes.status).toBe(200);expect(Buffer.from(await bytes.arrayBuffer())).toEqual(mp3);
  const ranged = await app.request(thought.url,{headers:{Authorization:`Bearer ${token}`,Range:"bytes=2-9"}});
  expect(ranged.status).toBe(206);expect(Buffer.from(await ranged.arrayBuffer())).toEqual(mp3.subarray(2,10));
  const publicUrl = thought.url.replace("/api/admin/production/games/","/api/games/");
  expect((await app.request(publicUrl)).status).toBe(404);
  expect(await (await app.request(`/api/games/${f.id}/audio?audience=omniscient&thinking=on`)).json()).toBeNull();
  expect((await app.request(thought.url)).status).toBe(401);
  expect((await request(thought.url.replace("audience=omniscient","audience=mystery"))).status).toBe(404);
  expect((await request(thought.url.replace("thinking=on","thinking=off"))).status).toBe(404);
  await db.insert(schema.games).values({id:"other-audio-game",slug:"other-audio-game",gameKind:"werewolf",status:"completed",config:"{}"});
  expect((await request(thought.url.replace(f.id,"other-audio-game"))).status).toBe(404);
  expect((await request(`${root("other-audio-game")}/audio/versions`,{audience:"omniscient",thinking:true,versionIds:[thought.versionId]})).status).toBe(400);
  await db.delete(schema.userRoles).where(eq(schema.userRoles.userId,"operator"));
  // The stale JWT still claims Sysop; current database roles must win.
  expect((await request(thought.url)).status).toBe(403);
  expect((await request(`${root(f.id)}/audio/versions`,{audience:"omniscient",thinking:true,versionIds:[thought.versionId]})).status).toBe(403);
},30000);

test("missing frozen character art uses presentation fallback while available body art and the source pin remain exact", async () => {
  await producer();
  const id = "studio-missing-character-art", events = await werewolfResultsFixture("saved", id, 2);
  const started = events.find(event => event.type === "werewolf.started")!;
  const [legacy, bodyOnly, lostPortrait, bundled] = started.payload.players;
  if (!legacy || !bodyOnly || !lostPortrait || !bundled) throw new Error("Character fallback fixture needs four players");
  legacy.agentProfileId = "legacy-without-revision"; legacy.contentRevisionId = null;
  bodyOnly.agentProfileId = "body-only-profile"; bodyOnly.contentRevisionId = "body-only-revision";
  lostPortrait.agentProfileId = "lost-portrait-profile"; lostPortrait.contentRevisionId = "lost-portrait-revision";
  const bodyBytes = await readFile(new URL("../../../web/public/avatars/personas/observer.png", import.meta.url));
  const portraitBytes = await readFile(new URL("../../../web/public/avatars/personas/honest.png", import.meta.url));
  const bodyHash = createHash("sha256").update(bodyBytes).digest("hex"), portraitHash = createHash("sha256").update(portraitBytes).digest("hex");
  await db.insert(schema.agentProfiles).values([legacy,bodyOnly,lostPortrait].map(player => ({
    id:player.agentProfileId!,userId:"operator",name:`Today's ${player.name}`,personality:"Changed",avatarUrl:"/api/uploads/local?key=unsubmitted-current.png",
  })));
  await db.insert(schema.agentContentRevisions).values(await storeFields([
    {id:bodyOnly.contentRevisionId,agentProfileId:bodyOnly.agentProfileId,userId:"operator",fingerprint:"body-only",snapshot:{fullBodyReferenceUrl:"/original-body.png",assets:{"/original-body.png":bodyHash}}},
    {id:lostPortrait.contentRevisionId,agentProfileId:lostPortrait.agentProfileId,userId:"operator",fingerprint:"lost-portrait",snapshot:{avatarUrl:"/original-portrait.png",assets:{"/original-portrait.png":portraitHash}}},
  ], {"snapshot":"json-gzip"}));
  await db.insert(schema.agentContentAssets).values(await storeFields({hash:bodyHash,bytes:bodyBytes}, {"bytes":"binary"}));
  await db.insert(schema.games).values({id,slug:id,gameKind:"werewolf",status:"completed",startedAt:"2026-09-01T00:00:00.000Z",config:"{}"});
  await db.insert(schema.werewolfEvents).values(events.map(event => ({gameId:id,sequence:event.sequence,event})));
  const source = await readWerewolfProductionSource(db,id,{audience:"omniscient",thinking:true});
  for (const audience of ["mystery","omniscient"] as const) {
    const read = await readWerewolfProductionSource(db,id,{audience,thinking:audience === "omniscient"});
    for (const players of [read.window.players,...read.window.moments.flatMap(moment=>[moment.snapshot.players,...(moment.night ? [moment.night.before.players] : [])])]) {
      for (const player of [legacy,bodyOnly,lostPortrait]) expect(players.find(identity=>identity.id===player.id)?.avatarUrl).toBeNull();
      expect(players.find(player=>player.id===legacy.id)?.fullBodyReferenceUrl).toBeNull();
      expect(players.find(player=>player.id===bodyOnly.id)?.fullBodyReferenceUrl).toContain(`/source/characters/${bodyOnly.id}?`);
      expect(players.find(player=>player.id===bodyOnly.id)?.fullBodyReferenceUrl).toEndWith("&image=body");
    }
    expect(JSON.stringify(read.window)).not.toContain("unsubmitted-current");
    if (audience === "mystery") expect(read.catalog.moments.some(moment=>moment.kind==="thinking")).toBe(false);
  }
  const publicWatch = await readWerewolfWatch(db,id,"mystery",1,10);
  expect(publicWatch.players.find(player=>player.id===legacy.id)?.avatarUrl).toContain(`/api/werewolf/${id}/characters/${legacy.id}`);
  const bodyUrl = source.window.players.find(player=>player.id===bodyOnly.id)!.fullBodyReferenceUrl!;
  const body = await request(bodyUrl); expect(body.status).toBe(200); expect(Buffer.from(await body.arrayBuffer())).toEqual(bodyBytes);
  const publicRoutes = createWerewolfRoutes(db);
  const bundledPath = `/api/werewolf/${id}/characters/${bundled.id}?audience=mystery&cursor=1`;
  const bundledPortrait = await publicRoutes.request(bundledPath);
  const bundledKey = getHousePortraitKey(bundled.name, bundled.personaKey);
  expect(bundledPortrait.status).toBe(200);
  expect(bundledPortrait.headers.get("Content-Type")).toBe("image/png");
  expect(Buffer.from(await bundledPortrait.arrayBuffer())).toEqual(await readFile(new URL(`../../../web/public/avatars/personas/${bundledKey}.png`, import.meta.url)));
  const publicBodyPath = `/api/werewolf/${id}/characters/${bodyOnly.id}?audience=mystery&cursor=1&image=body`;
  expect((await publicRoutes.request(publicBodyPath.replace(bodyOnly.id, "foreign-seat"))).status).toBe(404);
  await db.update(schema.agentContentAssets).set({ transparentUrl: "/api/uploads/local?key=legacy-transparent.png" })
    .where(eq(schema.agentContentAssets.hash, bodyHash));
  const publicCutout = await publicRoutes.request(publicBodyPath);
  expect(publicCutout.status).toBe(307);
  expect(publicCutout.headers.get("Location")).toBe("/api/uploads/local?key=legacy-transparent.png");
  await db.update(schema.agentContentAssets).set({ transparentUrl: null }).where(eq(schema.agentContentAssets.hash, bodyHash));
  const legacyUrl = `${root(id)}/source/characters/${legacy.id}?snapshot=${encodeURIComponent(JSON.stringify(source.snapshot))}`;
  expect((await request(legacyUrl)).status).toBe(404);
  const thought = source.catalog.moments.find(moment=>moment.kind==="thinking" && moment.actorId===legacy.id)!;
  expect(thought).toBeTruthy();
  const frozenResponse = await request(`${root(id)}/selection`,{snapshot:source.snapshot,audience:"omniscient",thinking:true,
    selection:{mode:"ids",thinking:true,ids:[thought.id]},expectedMomentIds:[thought.id],settings,copy:{}});
  expect(frozenResponse.status).toBe(200); const frozen = await frozenResponse.json() as ProductionExportDescriptor;
  const portraitRow = await storeFields({hash:portraitHash,bytes:portraitBytes}, {"bytes":"binary"});
  await db.insert(schema.agentContentAssets).values(portraitRow);
  const pinned = await readWerewolfProductionSource(db,id,{audience:"omniscient",thinking:true,snapshot:source.snapshot});
  expect(pinned.snapshot).toEqual(source.snapshot);
  expect(pinned.window.players.find(player=>player.id===lostPortrait.id)?.avatarUrl).toBeNull();
  expect((await request(`${root(id)}/selection/validate`,frozen)).status).toBe(200);
  const refreshed = await readWerewolfProductionSource(db,id,{audience:"omniscient",thinking:true,snapshot:source.snapshot,refreshVisuals:true});
  expect(refreshed.snapshot.throughEventSequence).toBe(source.snapshot.throughEventSequence);
  expect(refreshed.window.players.find(player=>player.id===lostPortrait.id)?.avatarUrl).toContain(`/source/characters/${lostPortrait.id}`);
  // A portrait reads only the accepted opening cast even when the replay cannot hydrate a later narration.
  const later = events.at(-1)!;
  await db.update(schema.werewolfEvents).set({ event: { ...later, houseNarrationCallIds: { mystery: "unavailable-narration" } } })
    .where(eq(schema.werewolfEvents.sequence, later.sequence));
  const publicPortraitPath = `/api/werewolf/${id}/characters/${lostPortrait.id}?audience=mystery&cursor=1`;
  let redirects = 0;
  const store = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const pathname = new URL(request.url).pathname;
      const bytes = pathname === `/${portraitHash}` ? portraitBytes : pathname === `/${bodyHash}` ? bodyBytes : null;
      return bytes ? new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/png" } }) : new Response(null, { status: 404 });
    },
  });
  setPayloadObjectStoreForTests({
    putIfAbsent: (key, bytes, type) => testPayloadStore.putIfAbsent(key, bytes, type),
    get: key => {
      if (key.endsWith(portraitHash) || key.endsWith(bodyHash)) throw new Error("Public character route attempted a payload body read");
      return testPayloadStore.get(key);
    },
    async imageDelivery(ref, expiresIn) {
      expect([bodyHash, portraitHash]).toContain(ref.sha256);
      if (expiresIn !== undefined) redirects++;
      return { contentType: "image/png", url: expiresIn !== undefined ? new URL(ref.sha256, store.url).href : undefined };
    },
  });
  try {
    for (const [path, bytes] of [[publicPortraitPath, portraitBytes], [publicBodyPath, bodyBytes]] as const) {
      const head = await publicRoutes.request(path, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("Content-Type")).toBe("image/png");
      expect(head.headers.get("Content-Length")).toBe(String(bytes.length));
      expect(head.headers.get("Location")).toBeNull();

      const redirect = await publicRoutes.request(path);
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get("Cache-Control")).toBe("private, no-store");
      expect(redirect.headers.get("Referrer-Policy")).toBe("no-referrer");
      const original = await fetch(redirect.headers.get("Location")!);
      expect(original.headers.get("Content-Type")).toBe("image/png");
      expect(Buffer.from(await original.arrayBuffer())).toEqual(bytes);
    }
    await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id,id));
    expect((await publicRoutes.request(publicPortraitPath)).status).toBe(404);
    expect(redirects).toBe(2);
    await db.update(schema.games).set({ hiddenAt: null }).where(eq(schema.games.id,id));
  } finally {
    setPayloadObjectStoreForTests(testPayloadStore);
    await store.stop(true);
  }
  await db.update(schema.werewolfEvents).set({ event: later }).where(eq(schema.werewolfEvents.sequence, later.sequence));
  expect(refreshed.window.players.find(player=>player.id===legacy.id)?.avatarUrl).toBeNull();
  const tamperedBody = `${root(id)}/source/characters/${bodyOnly.id}?snapshot=${encodeURIComponent(JSON.stringify({...source.snapshot,availableCharacterAssets:[]}))}&image=body`;
  expect((await request(tamperedBody)).status).toBe(409);
  await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id,id));
  expect((await publicRoutes.request(publicPortraitPath)).status).toBe(404);
});

test.each([true, false])("Influence without a retrospective remains editable in Studio (canonical history: %s)", async canonicalHistory => {
  const f = await influence("studio-existing-influence", false);
  if (!canonicalHistory) await db.delete(schema.gameEvents).where(eq(schema.gameEvents.gameId, f.gameId));
  await producer();
  const beforeGame = await db.select().from(schema.games).where(eq(schema.games.id, f.gameId));
  const beforeEvents = await db.select().from(schema.gameEvents).where(eq(schema.gameEvents.gameId, f.gameId));
  const source = await request(`${root(f.gameId)}/source?audience=public&thinking=on`);
  expect(source.status).toBe(200);
  const value = await source.json() as Awaited<ReturnType<typeof readInfluenceProductionSource>>;
  expect(value.catalog.moments.some(moment => moment.purpose === "retrospective")).toBeFalse();
  expect(value.messages.some(message => message.text === "Accepted original speech")).toBeTrue();
  for (const expectedRevision of [0, 1]) {
    const tags = { cut: `revision-${expectedRevision + 1}` };
    const save = await request(`${root(f.gameId)}/moments/${encodeURIComponent(f.speech.id)}/annotation`, annotationBody(value, expectedRevision, tags));
    expect(save.status).toBe(200);
    expect(await save.json()).toMatchObject({ momentId: f.speech.id, revision: expectedRevision + 1, tags });
  }
  expect(await db.select().from(schema.games).where(eq(schema.games.id, f.gameId))).toEqual(beforeGame);
  expect(await db.select().from(schema.gameEvents).where(eq(schema.gameEvents.gameId, f.gameId))).toEqual(beforeEvents);
  expect(await loadPayloads(db.select().from(schema.gameRetrospectiveInputs).where(eq(schema.gameRetrospectiveInputs.gameId, f.gameId)))).toEqual([]);
});

test("metadata grants never acquire editorial source, even with privileged JWT claims", async () => {
  const f = await influence();
  const sourceUrl = `${root(f.gameId)}/source?audience=public&thinking=on`;
  expect((await request(sourceUrl)).status).toBe(403);
  await grantTestAuthority(db, "operator", ["view_admin", "start_game"], "visual-operator");
  const library = await request("/api/admin/production/library"); expect(library.status).toBe(200);
  const metadata = await request(root(f.gameId)); expect(metadata.status).toBe(200);
  expect((await metadata.json() as { capabilities: { visualRead: boolean; editorial: boolean } }).capabilities).toMatchObject({ visualRead: true, editorial: false });
  expect((await request(sourceUrl)).status).toBe(403);
  await producer();
  const authorized = await request(sourceUrl); expect(authorized.status).toBe(200); expect(authorized.headers.get("cache-control")).toBe("private, no-store");
  expect((await authorized.json() as { game: { id: string } }).game.id).toBe(f.gameId);
});

test("DB role revocation takes effect on source and annotation despite the existing JWT", async () => {
  const f = await influence(); await producer();
  expect((await request(`${root(f.gameId)}/source?audience=public&thinking=on`)).status).toBe(200);
  const [role] = await db.select().from(schema.roles).where(eq(schema.roles.name, "producer"));
  await db.delete(schema.userRoles).where(eq(schema.userRoles.roleId, role!.id));
  expect((await request(`${root(f.gameId)}/source?audience=public&thinking=on`)).status).toBe(403);
  expect((await request(`${root(f.gameId)}/moments/${encodeURIComponent(f.speech.id)}/annotation`, annotationBody(f.source, 0, { cut: "youtube" }))).status).toBe(403);
  expect(await db.select().from(schema.productionMomentAnnotations)).toEqual([]);
});

test("thought and speech annotations remain independent and stale replacements return saved revisions", async () => {
  const f = await influence(); await producer();
  const path = (id: string) => `${root(f.gameId)}/moments/${encodeURIComponent(id)}/annotation`;
  const saved = await request(path(f.thought.id), annotationBody(f.source, 0, { cut: "youtube" }));
  expect(saved.status).toBe(200); expect(await saved.json()).toMatchObject({ momentId: f.thought.id, tags: { cut: "youtube" }, revision: 1 });
  const conflict = await request(path(f.thought.id), annotationBody(f.source, 0, { cut: "different" }));
  expect(conflict.status).toBe(409); expect(await conflict.json()).toMatchObject({ current: { tags: { cut: "youtube" }, revision: 1 } });
  const untag = await request(path(f.thought.id), annotationBody(f.source, 1, {})); expect(untag.status).toBe(200); expect(await untag.json()).toMatchObject({ tags: {}, revision: 2 });
  const late = await request(path(f.thought.id), annotationBody(f.source, 1, { cut: "youtube" })); expect(late.status).toBe(409);
  const rows = await db.select().from(schema.productionMomentAnnotations); expect(rows).toHaveLength(1); expect(rows[0]!.momentKey).toBe(f.thought.id); expect(rows[0]!.revision).toBe(2);
});

test("concurrent tag replacements produce one winner and a structured current-value conflict", async () => {
  const f = await influence(); await producer();
  const path = `${root(f.gameId)}/moments/${encodeURIComponent(f.speech.id)}/annotation`;
  expect((await request(path, annotationBody(f.source, 0, { cut: "initial" }))).status).toBe(200);
  const responses = await Promise.all([request(path, annotationBody(f.source, 1, { cut: "one" })), request(path, annotationBody(f.source, 1, { cut: "two" }))]);
  expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
  const conflict = responses.find(response => response.status === 409)!;
  expect(await conflict.json()).toMatchObject({ current: { revision: 2 } });
});

test("frozen tagged export resolves exact IDs after tag membership changes and rejects tampering", async () => {
  const f = await influence(); await producer();
  const annotation = `${root(f.gameId)}/moments/${encodeURIComponent(f.thought.id)}/annotation`;
  expect((await request(annotation, annotationBody(f.source, 0, { cut: "youtube" }))).status).toBe(200);
  const prepared = await request(`${root(f.gameId)}/selection`, { snapshot: f.source.snapshot, audience: "public", thinking: true,
    selection: { mode: "tagged", thinking: true, predicate: { cut: "youtube" } }, expectedMomentIds: [f.thought.id], settings, copy: { title: "Frozen copy" } });
  expect(prepared.status).toBe(200);
  const descriptor = await prepared.json() as ProductionExportDescriptor;
  expect(descriptor.momentIds).toEqual([f.thought.id]);
  expect(descriptor.annotations).toEqual([{ momentId: f.thought.id, tags: { cut: "youtube" }, revision: 1 }]);
  const retagged = await request(annotation, annotationBody(f.source, 1, { cut: "other" }));
  expect(retagged.status).toBe(200); expect(await retagged.json()).toMatchObject({ tags: { cut: "other" }, revision: 2 });
  const stalePreview = await request(`${root(f.gameId)}/selection`, { snapshot: f.source.snapshot, audience: "public", thinking: true,
    selection: { mode: "tagged", thinking: true, predicate: { cut: "youtube" } }, expectedMomentIds: [f.thought.id], settings, copy: {} });
  expect(stalePreview.status).toBe(409);
  expect(await stalePreview.json()).toMatchObject({ error: "Saved tags changed this cut. Refresh tags and review the cut before exporting." });
  const validated = await request(`${root(f.gameId)}/selection/validate`, descriptor);
  expect(validated.status).toBe(200); expect(await validated.json()).toEqual({ valid: true, hash: descriptor.hash, momentIds: [f.thought.id] });
  expect(descriptor.annotations).toEqual([{ momentId: f.thought.id, tags: { cut: "youtube" }, revision: 1 }]);
  expect((await request(`${root(f.gameId)}/selection/validate`, { ...descriptor, copy: { title: "Tampered" } })).status).toBe(400);
  const otherMoment = productionMomentKey("another", { kind: "influence-transcript", transcriptId: "1" }, { kind: "speech" });
  const { hash: _hash, ...invalid } = { ...descriptor, momentIds: [otherMoment],
    annotations: [{ momentId: otherMoment, tags: {}, revision: 0 }] };
  expect((await request(`${root(f.gameId)}/selection/validate`, { ...invalid, hash: descriptorHash(invalid) })).status).toBe(400);
});

test("recipe freezes independent labels in one snapshot and survives later predicate changes", async () => {
  const f = await influence(); await producer();
  const thoughtUrl = `${root(f.gameId)}/moments/${encodeURIComponent(f.thought.id)}/annotation`;
  const speechUrl = `${root(f.gameId)}/moments/${encodeURIComponent(f.speech.id)}/annotation`;
  expect((await request(thoughtUrl, annotationBody(f.source, 0, {"label.smart":"true", "label.fourth_wall":"true", note:"retained"}))).status).toBe(200);
  expect((await request(speechUrl, annotationBody(f.source, 0, {"label.aggressive":"true"}))).status).toBe(200);
  const selection = {mode:"recipe",thinking:true,base:"empty",policies:{thinking:{mode:"any",labels:["fourth_wall","smart"]},speech:{mode:"any",labels:["smart","aggressive"]}}} as const;
  const body = {snapshot:f.source.snapshot,audience:"public",thinking:true,selection,expectedMomentIds:[f.thought.id,f.speech.id],settings,copy:{title:"Exact reviewed cut"}};
  const response = await request(`${root(f.gameId)}/selection`,body); expect(response.status).toBe(200);
  const frozen = await response.json() as ProductionExportDescriptor;
  expect(frozen.selection).toEqual(selection); expect(frozen.momentIds).toEqual(body.expectedMomentIds);
  expect(frozen.annotations[0]!.tags).toEqual({"label.smart":"true", "label.fourth_wall":"true",note:"retained"});
  expect((await request(thoughtUrl,annotationBody(f.source,1,{note:"retained"}))).status).toBe(200);
  expect((await request(`${root(f.gameId)}/selection`,body)).status).toBe(409);
  expect((await request(`${root(f.gameId)}/selection/validate`,frozen)).status).toBe(200);
  expect((await request(`${root(f.gameId)}/selection/validate`,{...frozen,selection:{...selection,base:"full"}})).status).toBe(400);
});

test("a completed game cannot export a handcrafted descriptor from its previously valid paused prefix", async () => {
  const f = await wolf(); await producer();
  const boundary = f.events.findIndex((_event, index) => werewolfActionPlans(replayWerewolf(f.events.slice(0, index + 1)))
    .some(plan => plan.request.action === "pack_talk"));
  expect(boundary).toBeGreaterThan(0);
  const prefix = f.events.slice(0, boundary + 1), state = replayWerewolf(prefix);
  const scene = werewolfConversationScene(state, "pack_talk")!;
  await db.delete(schema.werewolfEvents).where(eq(schema.werewolfEvents.gameId, f.id));
  await db.insert(schema.werewolfEvents).values(prefix.map(event => ({ gameId: f.id, sequence: event.sequence, event })));
  await db.update(schema.games).set({ status: "suspended", config: JSON.stringify({ visibility: "public", visualFailurePolicy: "require_visuals",
    visualPause: { kind: "werewolf", id: "studio-frozen-pause", boundarySequence: state.sequence, reason: "Fixture image repair",
      work: { kind: "scene", descriptor: scene } } }) }).where(eq(schema.games.id, f.id));
  const paused = await readWerewolfProductionSource(db, f.id, { audience: "omniscient", thinking: true });
  const speech = paused.catalog.moments.find(moment => moment.kind === "speech")!;
  expect(paused.status).toBe("suspended"); expect(speech).toBeDefined();
  await db.insert(schema.werewolfEvents).values(f.events.slice(boundary + 1).map(event => ({ gameId: f.id, sequence: event.sequence, event })));
  await db.update(schema.games).set({ status: "completed", config: JSON.stringify({ visibility: "public" }) }).where(eq(schema.games.id, f.id));
  const pinned = await readWerewolfProductionSource(db, f.id, { audience: "omniscient", thinking: true, snapshot: paused.snapshot });
  expect(pinned.snapshot.sourceHash).toBe(paused.snapshot.sourceHash);
  const prepared = await request(`${root(f.id)}/selection`, { snapshot: paused.snapshot, audience: "omniscient", thinking: true,
    selection: { mode: "ids", thinking: true, ids: [speech.id] }, expectedMomentIds: [speech.id], settings, copy: {} });
  expect(prepared.status).toBe(409);
  expect(await prepared.json()).toEqual({ error: "Export requires the complete accepted game history. Refresh the source." });
  const frozen: Omit<ProductionExportDescriptor, "hash"> = { schema: "house.production-selection", version: 1,
    gameId: f.id, gameKind: "werewolf", audience: "omniscient", sourceSnapshot: { ...paused.snapshot }, momentIds: [speech.id],
    selection: { mode: "ids", thinking: true, ids: [speech.id] }, settings, copy: {}, recordings: [],
    annotations: [{ momentId: speech.id, tags: {}, revision: 0 }] };
  const response = await request(`${root(f.id)}/selection/validate`, { ...frozen, hash: descriptorHash(frozen) });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: "Export requires the complete accepted game history. Refresh the source." });
});

test("local recording metadata freezes against selected authorized moments without duplicating playback identity checks", async () => {
  const f = await influence(); await producer();
  const recording = { momentId: f.speech.id, messageId: f.speech.source.kind === "influence-transcript" ? f.speech.source.transcriptId : "",
    speakerId: f.speech.actorId!, textHash: createHash("sha256").update("Accepted original speech").digest("hex"),
    sha256: "a".repeat(64), durationMs: 1200 };
  const body = { snapshot: f.source.snapshot, audience: "public", thinking: true,
    selection: { mode: "ids", thinking: true, ids: [f.speech.id] }, expectedMomentIds: [f.speech.id], settings, copy: {} };
  const response = await request(`${root(f.gameId)}/selection`, { ...body, recordings: [{ ...recording, momentId: f.thought.id }] });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Recording belongs to a moment outside the selected cut" });
  const prepared = await request(`${root(f.gameId)}/selection`, { ...body, recordings: [recording] });
  expect(prepared.status).toBe(200);
  const descriptor = await prepared.json() as ProductionExportDescriptor;
  expect(descriptor.recordings).toEqual([recording]);
  expect(descriptor.annotations).toEqual([{ momentId: f.speech.id, tags: {}, revision: 0 }]);
  expect((await request(`${root(f.gameId)}/selection/validate`, descriptor)).status).toBe(200);
  const { hash: _hash, ...outsideCut } = { ...descriptor, recordings: [{ ...recording, momentId: f.thought.id }] };
  expect((await request(`${root(f.gameId)}/selection/validate`, { ...outsideCut, hash: descriptorHash(outsideCut) })).status).toBe(400);
});

test("Werewolf House narration freezes and validates without confusing the actor with the speaker", async () => {
  const f = await wolf(); await producer();
  const {runAudioTrack} = await import("../services/audio-tracks.js");
  const preview = await (await request(`${root(f.id)}/audio`)).json() as {previewHash:string};
  expect((await request(`${root(f.id)}/audio`,{previewHash:preview.previewHash})).status).toBe(202);
  const mp3 = await readFile(new URL("../../../web/public/visual/werewolf/opening-v1/door-effects.mp3",import.meta.url));
  await runAudioTrack(db,async()=>({bytes:mp3,evidence:{fixture:true}}));
  await expectReadyAudio(f.id);
  for (const audience of ["omniscient","mystery"] as const) {
    const thinking = audience === "omniscient";
    const source = await buildWerewolfProductionSourceSnapshot(db,f.id,{audience,thinking});
    const ids = source.catalog.moments.map(moment=>moment.id);
    const publication = await (await request(`${root(f.id)}/audio/manifest?audience=${audience}&thinking=${thinking ? "on":"off"}`)).json() as import("@influence/engine/audio-track").PublishedAudioTrack;
    const recordings = publication.clips.filter(clip=>ids.includes(clip.momentId)).map(clip=>({momentId:clip.momentId,messageId:clip.momentId,speakerId:clip.speakerId,textHash:clip.textHash,sha256:clip.sha256,durationMs:clip.durationMs,versionId:clip.versionId}));
    const body = {snapshot:source.snapshot,audience,thinking,selection:{mode:"ids",thinking,ids},expectedMomentIds:ids,settings,copy:{},recordings};
    if (thinking) {
      for (const part of ["protect","investigate","hunt","pack_vote"]) {
        const moment = source.catalog.moments.find(moment=>moment.part.kind===part)!;
        expect(moment).toBeDefined();
        expect(recordings.find(recording=>recording.momentId===moment.id)?.speakerId).toBeNull();
      }
    }
    const response = await request(`${root(f.id)}/selection`,body);
    expect(response.status).toBe(200);
    const descriptor = await response.json() as ProductionExportDescriptor;
    expect(descriptor.recordings).toEqual(recordings);
    expect((await request(`${root(f.id)}/selection/validate`,descriptor)).status).toBe(200);
    // Active track discovery may move, while the exported version remains published.
    await db.update(schema.gameAudioTracks).set({active:false}).where(eq(schema.gameAudioTracks.id,publication.id));
    expect((await request(`${root(f.id)}/selection/validate`,descriptor)).status).toBe(200);
    const versions={audience,thinking,versionIds:recordings.map(recording=>recording.versionId)};
    const pinnedResponse=await request(`${root(f.id)}/audio/versions`,versions);
    expect(pinnedResponse.status).toBe(200);
    expect((await pinnedResponse.json() as typeof publication).clips.map(clip=>clip.versionId)).toEqual(recordings.map(recording=>recording.versionId));
    expect((await request(`${root(f.id)}/audio/versions`,{...versions,audience:"public"})).status).toBe(400);
    await db.update(schema.gameAudioTracks).set({active:true}).where(eq(schema.gameAudioTracks.id,publication.id));
    if (thinking) {
      const action = source.catalog.moments.find(moment=>moment.part.kind==="protect")!;
      expect(action.actorId).toBeTruthy();
      const badRecordings = recordings.map(recording=>recording.momentId===action.id ? {...recording,speakerId:action.actorId!}:recording);
      expect((await request(`${root(f.id)}/selection`,{...body,recordings:badRecordings})).status).toBe(400);
      const {hash:_hash,...changed} = {...descriptor,recordings:badRecordings};
      expect((await request(`${root(f.id)}/selection/validate`,{...changed,hash:descriptorHash(changed)})).status).toBe(400);
    }
  }
},30000);

test("Mystery source and handcrafted private keys cannot select or annotate private Werewolf moments", async () => {
  const f = await wolf(); await producer();
  const mystery = await readWerewolfProductionSource(db, f.id, { audience: "mystery", thinking: false });
  const privateSource = await db.transaction(tx => buildWerewolfProductionSourceSnapshot(tx, f.id, { audience: "omniscient", thinking: true }), { isolationLevel: "repeatable read", accessMode: "read only" });
  const thought = privateSource.catalog.moments.find(moment => moment.kind === "thinking")!;
  expect(thought).toBeDefined();
  const publicResponse = await request(`${root(f.id)}/source?audience=mystery&thinking=off`); expect(publicResponse.status).toBe(200);
  const serialized = JSON.stringify(await publicResponse.json());
  for (const field of ["\"staging\"", "\"thinking\":\"", "\"reasoningContext\"", "\"pack_vote\""]) expect(serialized).not.toContain(field);
  expect((await request(`${root(f.id)}/source?audience=mystery&thinking=on`)).status).toBe(403);
  const unauthorizedAnnotation = await request(`${root(f.id)}/moments/${encodeURIComponent(thought.id)}/annotation`, { snapshot: mystery.snapshot, audience: "mystery", thinking: false, expectedRevision: 0, tags: { cut: "youtube" } });
  expect(unauthorizedAnnotation.status).toBe(400);
  const unauthorizedSelection = await request(`${root(f.id)}/selection`, { snapshot: mystery.snapshot, audience: "mystery", thinking: false,
    selection: { mode: "ids", thinking: false, ids: [thought.id] }, expectedMomentIds: [thought.id], settings, copy: {} });
  expect(unauthorizedSelection.status).toBe(400); expect(await db.select().from(schema.productionMomentAnnotations)).toEqual([]);
});

test("a validated paused source previews its fixed prefix while full export remains blocked", async () => {
  const gameId = await insertGame(db, { id: "paused-studio", status: "in_progress" });
  const ownerEpoch = await insertOwner(db, gameId);
  await db.insert(schema.gameTranscriptStates).values(initialGameTranscriptStateValues(gameId));
  await initializeGameExecutionAuthority(db, createInitialGameExecutionStateV1({ gameId, ownerEpoch, xstateSnapshot: { value: "lobby" }, cursor: { version: 1, kind: "phase_enter", actor: "lobby" } }));
  await db.update(schema.games).set({ status: "suspended", config: JSON.stringify({ visualMode: true, visualPause: { boundarySequence: 0, reason: "Fixture pending image" } }) }).where(eq(schema.games.id, gameId));
  await producer();
  const preview = await request(`${root(gameId)}/source?audience=public&thinking=on`); expect(preview.status).toBe(200);
  const page = await preview.json() as Awaited<ReturnType<typeof readInfluenceProductionSource>>;
  expect(page.snapshot.throughEventSequence).toBe(0); expect(page.snapshot.throughTurnSequence).toBe(0);
  const exported = await request(`${root(gameId)}/selection`, { snapshot: page.snapshot, audience: "public", thinking: true,
    selection: { mode: "full", thinking: true }, expectedMomentIds: [], settings, copy: {} });
  expect(exported.status).toBe(409); expect(await exported.json()).toMatchObject({ error: "Export requires a completed game; paused previews remain available" });
});

test("browser/export fixture seeds real API sources, independent selections and byte-free media", async () => {
  await producer();
  const fixture = await seedProductionStudioFixture(db);
  const existingProducer = await getPermissionsForUser(db, "operator");
  for (const permission of ["view_admin", "start_game", "manage_postgame_media"]) expect(existingProducer.permissions).not.toContain(permission);
  const response = await request(`${root(fixture.influence.id)}/source?audience=public&thinking=on`, undefined, fixture.producer.token);
  expect(response.status).toBe(200);
  const source = await response.json() as Awaited<ReturnType<typeof readInfluenceProductionSource>>;
  expect(source.game.gameKernel).toBe("format"); expect(source.catalog.moments.some(moment => moment.kind === "result")).toBe(true);
  expect(source.catalog.moments.find(moment => moment.id === fixture.influence.thoughtId)?.kind).toBe("thinking");
  expect(source.catalog.moments.find(moment => moment.id === fixture.influence.speechId)?.kind).toBe("speech");
  expect(source.visual.scenes).toHaveLength(1); expect(Object.keys(source.visual.fullBodies)).toHaveLength(9);
  expect((await request(`${root(fixture.influence.id)}/source?audience=public&thinking=on`, undefined, fixture.legacyVisual.token)).status).toBe(403);
  expect((await request(`${root(fixture.werewolf.id)}/source?audience=mystery&thinking=off`, undefined, fixture.producer.token)).status).toBe(200);
  expect((await request(`${root(fixture.werewolf.id)}/source?audience=omniscient&thinking=on`, undefined, fixture.producer.token)).status).toBe(200);
  expect((await request(`${root(fixture.pausedInfluence.id)}/source?audience=public&thinking=on`, undefined, fixture.producer.token)).status).toBe(200);
});

test("Studio backfill requires producer authority and freezes only verified generated recording versions",async()=>{
  const {runAudioTrack}=await import("../services/audio-tracks.js");
  const f=await influence("studio-audio");
  expect((await request(`${root(f.gameId)}/audio`)).status).toBe(403);
  await producer();
  const previewResponse=await request(`${root(f.gameId)}/audio`);expect(previewResponse.status).toBe(200);
  const preview=await previewResponse.json() as {previewHash:string;clipCount:number;estimateUsd:number};
  expect(preview.clipCount).toBeGreaterThan(1);expect(preview.estimateUsd).toBeGreaterThan(0);
  const queued=await request(`${root(f.gameId)}/audio`,{previewHash:preview.previewHash});expect(queued.status).toBe(202);
  const mp3=await readFile(new URL("../../../web/public/visual/werewolf/opening-v1/door-effects.mp3",import.meta.url));
  // Real container/probe and bucket paths, with no paid synthesis.
  await runAudioTrack(db,async()=>({bytes:mp3,evidence:{fixture:true}}));
  await expectReadyAudio(f.gameId);
  const publicationResponse=await request(`${root(f.gameId)}/audio/manifest?audience=public&thinking=on`);
  const publication=await publicationResponse.json() as import("@influence/engine/audio-track").PublishedAudioTrack;
  const clip=publication.clips.find(clip=>clip.momentId===f.thought.id)!;
  expect(clip).toBeDefined();expect(clip.durationMs).toBeGreaterThan(0);
  const recording={momentId:clip.momentId,messageId:clip.momentId,speakerId:clip.speakerId,textHash:clip.textHash,sha256:clip.sha256,durationMs:clip.durationMs,versionId:clip.versionId};
  const body={snapshot:f.source.snapshot,audience:"public",thinking:true,selection:{mode:"ids",thinking:true,ids:[f.thought.id]},settings,copy:{},expectedMomentIds:[f.thought.id],recordings:[recording]};
  const frozen=await request(`${root(f.gameId)}/selection`,body);
  expect(frozen.status).toBe(200);
  expect((await request(`${root(f.gameId)}/selection`,{...body,recordings:[{...recording,durationMs:1}]})).status).toBe(400);
  const thoughtOff=await request(`${root(f.gameId)}/audio/manifest?audience=public&thinking=off`);
  expect((await thoughtOff.json() as typeof publication).clips.some(row=>row.versionId===clip.versionId)).toBe(false);
});

test('follow context requires a producer and applies the requested playback audience',async()=>{
 const f=await wolf();const position={kind:'werewolf',audience:'mystery',cursor:0,part:{kind:'opening'}};
 expect((await request(`${root(f.id)}/follow-context`,position)).status).toBe(403);
 await producer();const response=await request(`${root(f.id)}/follow-context`,position);
 expect(response.status).toBe(200);const body=await response.json() as {visibility:string;thinking:unknown[]};
 expect(body.visibility).toBe('mystery');expect(body.thinking).toEqual([]);
 expect(JSON.stringify(body)).not.toContain('"role":');
 expect((await request(`${root(f.id)}/follow-context`,{...position,thinking:true})).status).toBe(400);
 for(const part of [null,{}, {kind:'night-speech',action:'unknown'}, {kind:'ballot',voterId:'p1'}])
  expect((await request(`${root(f.id)}/follow-context`,{...position,part})).status).toBe(400);
 for(const source of [null,{}, {kind:'influence-event',eventSequence:-1}, {kind:'influence-bridge',following:null,followingPart:{kind:'speech'}}])
  expect((await request(`${root(f.id)}/follow-context`,{kind:'influence',source,part:{kind:'speech'}})).status).toBe(400);
});

test("historical pre-V2 Influence games with version:2 playerContinuityCapsules remain readable in Studio", async () => {
  const completedFixture = await influence("wild-fawn-vale-legacy");
  const legacyCapsules = [
    {
      version: 2,
      playerId: "p1",
      playerName: "Alpha",
      compactStrategy: { lifecycle: "opening", baseline: null, deltas: [], priorEpoch: null, revision: 0 },
      notes: [],
      relationships: { allies: [], threats: [] },
      powerActionMemory: [],
      roundHistory: [],
    },
  ] as unknown as typeof schema.gameExecutionStates.$inferInsert["playerContinuityCapsules"];

  await db.update(schema.gameExecutionStates)
    .set({ playerContinuityCapsules: legacyCapsules })
    .where(eq(schema.gameExecutionStates.gameId, completedFixture.gameId));

  const pausedId = await insertGame(db, { id: "open-tan-ghost-studio", status: "in_progress" });
  const pausedOwner = await insertOwner(db, pausedId);
  await db.insert(schema.gameTranscriptStates).values(initialGameTranscriptStateValues(pausedId));
  await initializeGameExecutionAuthority(
    db,
    createInitialGameExecutionStateV1({
      gameId: pausedId,
      ownerEpoch: pausedOwner,
      xstateSnapshot: { value: "lobby" },
      cursor: { version: 1, kind: "phase_enter", actor: "lobby" },
    }),
  );
  await db.update(schema.gameExecutionStates)
    .set({ playerContinuityCapsules: legacyCapsules })
    .where(eq(schema.gameExecutionStates.gameId, pausedId));
  await db.update(schema.games)
    .set({
      status: "suspended",
      config: JSON.stringify({ visualMode: true, visualPause: { boundarySequence: 0, reason: "Legacy pause" } }),
    })
    .where(eq(schema.games.id, pausedId));

  await producer();
  const completedSource = await request(`${root(completedFixture.gameId)}/source?audience=public&thinking=on`);
  expect(completedSource.status).toBe(200);
  const completedBody = await completedSource.json() as Awaited<ReturnType<typeof readInfluenceProductionSource>>;
  expect(completedBody.snapshot.throughTurnSequence).toBe(completedFixture.source.snapshot.throughTurnSequence);

  const pausedSource = await request(`${root(pausedId)}/source?audience=public&thinking=on`);
  expect(pausedSource.status).toBe(200);
  const pausedBody = await pausedSource.json() as Awaited<ReturnType<typeof readInfluenceProductionSource>>;
  expect(pausedBody.snapshot.throughTurnSequence).toBe(0);
});

test("POST /source paginates Influence and Werewolf snapshots in the request body with GET parity and strict validation", async () => {
  const fixture = await seedProductionStudioFixture(db);

  // Influence: initial POST page + pinned second page with snapshot in body.
  const firstInfluenceRes = await request(
    `${root(fixture.influence.id)}/source`,
    { audience: "public", thinking: true, afterSequence: 0, offset: 0, catalogOffset: 0, thoughtOffset: 0, visualOffset: 0, limit: 2 },
    fixture.producer.token,
  );
  expect(firstInfluenceRes.status).toBe(200);
  const firstInfluence = await firstInfluenceRes.json() as Awaited<ReturnType<typeof readInfluenceProductionSource>> & { annotations: unknown[] };

  const getInfluenceRes = await request(
    `${root(fixture.influence.id)}/source?audience=public&thinking=on&afterSequence=0&offset=0&catalogOffset=0&thoughtOffset=0&visualOffset=0&limit=2&snapshot=${encodeURIComponent(JSON.stringify(firstInfluence.snapshot))}`,
    undefined,
    fixture.producer.token,
  );
  expect(getInfluenceRes.status).toBe(200);
  expect(await getInfluenceRes.json()).toEqual(firstInfluence);

  const secondInfluenceRes = await request(
    `${root(fixture.influence.id)}/source`,
    {
      audience: "public",
      thinking: true,
      snapshot: firstInfluence.snapshot,
      afterSequence: firstInfluence.nextSequence ?? firstInfluence.snapshot.throughEventSequence,
      offset: firstInfluence.nextMessageOffset ?? firstInfluence.totalMessages,
      catalogOffset: firstInfluence.nextCatalogOffset ?? firstInfluence.totalMoments,
      thoughtOffset: firstInfluence.nextThoughtOffset ?? firstInfluence.totalThoughts,
      visualOffset: firstInfluence.nextVisualOffset ?? firstInfluence.totalScenes,
      limit: 256,
    },
    fixture.producer.token,
  );
  expect(secondInfluenceRes.status).toBe(200);
  const secondInfluence = await secondInfluenceRes.json() as Awaited<ReturnType<typeof readInfluenceProductionSource>>;
  expect(secondInfluence.snapshot).toEqual(firstInfluence.snapshot);

  // Werewolf: mystery + omniscient POST paging and forbidden mystery+thinking.
  const firstWolfRes = await request(
    `${root(fixture.werewolf.id)}/source`,
    { audience: "omniscient", thinking: true, fromCursor: 1, limit: 2 },
    fixture.producer.token,
  );
  expect(firstWolfRes.status).toBe(200);
  const firstWolf = await firstWolfRes.json() as Awaited<ReturnType<typeof readWerewolfProductionSource>>;
  expect(firstWolf.nextCursor).not.toBeNull();

  const secondWolfRes = await request(
    `${root(fixture.werewolf.id)}/source`,
    { audience: "omniscient", thinking: true, snapshot: firstWolf.snapshot, fromCursor: firstWolf.nextCursor!, limit: 64 },
    fixture.producer.token,
  );
  expect(secondWolfRes.status).toBe(200);
  const secondWolf = await secondWolfRes.json() as Awaited<ReturnType<typeof readWerewolfProductionSource>>;
  expect(secondWolf.snapshot).toEqual(firstWolf.snapshot);

  expect((await request(
    `${root(fixture.werewolf.id)}/source`,
    { audience: "mystery", thinking: true, fromCursor: 1, limit: 64 },
    fixture.producer.token,
  )).status).toBe(403);

  // Validation errors on POST /source.
  expect((await app.request(`${root(fixture.influence.id)}/source`, {
    method: "POST",
    headers: { Authorization: `Bearer ${fixture.producer.token}`, "Content-Type": "application/json" },
    body: "{not-json",
  })).status).toBe(400);
  expect((await request(`${root(fixture.influence.id)}/source`, { audience: "public", thinking: "on" }, fixture.producer.token)).status).toBe(400);
  expect((await request(`${root(fixture.influence.id)}/source`, { audience: "public", thinking: true, extra: 1 }, fixture.producer.token)).status).toBe(400);
  expect((await request(`${root(fixture.influence.id)}/source`, { audience: "public", thinking: true, limit: -1 }, fixture.producer.token)).status).toBe(400);
  expect((await request(`${root(fixture.influence.id)}/source`, { audience: "public", thinking: true, offset: "0" }, fixture.producer.token)).status).toBe(400);
  expect((await request(`${root(fixture.influence.id)}/source`, { audience: "public", thinking: true, refreshPublished: "true" }, fixture.producer.token)).status).toBe(400);
  expect((await request(`${root(fixture.influence.id)}/source`, { audience: "mystery", thinking: false }, fixture.producer.token)).status).toBe(400);
  expect((await request(`${root(fixture.werewolf.id)}/source`, { audience: "public", thinking: false }, fixture.producer.token)).status).toBe(400);
  expect((await request(`${root(fixture.influence.id)}/source`, { audience: "public", thinking: true }, fixture.legacyVisual.token)).status).toBe(403);
});
