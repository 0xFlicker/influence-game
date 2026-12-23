import { loadPayloads, storeFields } from "../services/payload-storage.js";
import { fixtureWerewolfRetrospective, fixtureRetrospectiveCapacity } from "@influence/engine";
import { werewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import type { ProductionCatalog } from "@influence/engine/production-moments";
import type { WerewolfProductionSnapshot } from "../services/werewolf-production-source.js";
import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { legacyWerewolfConfig, runWerewolf, projectWerewolfView, replayWerewolf, type WerewolfAgent } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { createSessionToken } from "../middleware/auth.js";
import { createWerewolfAdminRoutes } from "../routes/werewolf-admin.js";
import { createWerewolfRoutes } from "../routes/werewolf.js";
import { createVisualRoutes } from "../routes/visual.js";
import { createVisualReplayProductionRoutes } from "../routes/visual-replay-production.js";
import {createProductionStudioRoutes} from "../routes/production-studio.js";
import { createWerewolfGame, claimWerewolfGame, createWerewolfStore, readWerewolfEvents } from "../services/werewolf-games.js";
import { readReplayVisualProduction, renderMissingReplayScene } from "../services/visual-replay-production.js";
import { werewolfReferences, werewolfReferenceMetadata } from "../services/werewolf-production.js";
import {readProductionScene} from "../services/production-scenes.js";
import { claimVisualMediaJob, executeVisualMediaJob } from "../services/visual-media-worker.js";
import { controlVisualMedia, readVisualMedia } from "../services/visual-media-repair.js";
import { readViewerMedia } from "../services/visual-media-viewer.js";
import { readWerewolfCharacter, readWerewolfWatch, readWerewolfPresentation } from "../services/werewolf-presentation.js";
import { contentSnapshot } from "../services/agent-content-submissions.js";
import { storeVisualArtifact } from "../services/visual-scene-store.js";
let db: DrizzleDB;
const oldSecret = process.env.JWT_SECRET;
beforeEach(async () => { db = await setupTestDB(); process.env.JWT_SECRET = "werewolf-admin-test-secret"; await db.insert(schema.users).values({ id: "owner" }); });
afterEach(() => { if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret; });
async function operator(role: string, permissions: string[] = []) {
  const id = `user-${role}`, address = `0x${role}`;
  await db.insert(schema.users).values({ id, walletAddress: address });
  await db.insert(schema.roles).values({ id: role, name: role });
  await db.insert(schema.userRoles).values({ userId: id, roleId: role });
  for (const permission of permissions) {
    await db.insert(schema.permissions).values({ id: permission, name: permission, description: permission }).onConflictDoNothing();
    await db.insert(schema.rolePermissions).values({ roleId: role, permissionId: permission });
  }
  return { Authorization: `Bearer ${await createSessionToken(id, { roles: [role], permissions })}`, "Content-Type": "application/json" };
}
async function game(completed = true, agentProfileIds: string[] = [], unprotectedHunt = false) {
  const g = await createWerewolfGame(db, "owner", { preset: "two_wolves", agentProfileIds, maxDays: 1 });
  // The admin/production scenarios exercise the historical sealed pack and
  // ordered-thread UI. Pin this fixture to v8 instead of inheriting the fresh
  // game default.
  const rows = await readWerewolfEvents(db, g.id);
  const started = rows[0];
  if (started?.type !== "werewolf.started") throw new Error("Expected started Werewolf fixture");
  const historical = { ...started, payload: { ...started.payload, config: legacyWerewolfConfig("two_wolves", 1) } };
  await db.update(schema.werewolfEvents).set({ event: historical }).where(eq(schema.werewolfEvents.gameId, g.id));
  const [gameRow] = await db.select().from(schema.games).where(eq(schema.games.id, g.id));
  if (gameRow) await db.update(schema.games).set({ config: JSON.stringify({ ...(JSON.parse(gameRow.config ?? "{}") as Record<string, unknown>), rulesVersion: 8 }) }).where(eq(schema.games.id, g.id));
  if (completed) {
    const owner = await claimWerewolfGame(db, g.id); if (!owner.ok) throw Error(owner.error);
    const state = replayWerewolf(await readWerewolfEvents(db, g.id));
    const wolfId = state.aliveIds.find(id => state.roles[id] === "werewolf")!;
    const agent: WerewolfAgent = { prepareRetrospectiveCapacity: fixtureRetrospectiveCapacity, getRetrospectiveStatement: fixtureWerewolfRetrospective, async decide({ request }) {
      if (unprotectedHunt && request.action === "protect") return { kind: "target", targetId: wolfId, thinking: "PRIVATE_REASON" };
      if (request.action === "open_thread") return { kind: "opening", text: null, cue: "Leans back", recipientIds: [] };
      if (request.legalTargetIds.length) return { kind: "target", targetId: request.legalTargetIds[0]!, thinking: "PRIVATE_REASON" };
      return { kind: "speech", text: request.action === "pack_talk" ? "PRIVATE_PACK" : "Hello village", cue: "Nods" };
    } };
    await runWerewolf(createWerewolfStore(db, g.id, owner.claim.ownerEpoch), agent);
  }
  return g;
}
test("watch identities expose explicit model overrides and omit Default in both audiences", async () => {
  const g = await game(false);
  const initial = await readWerewolfWatch(db, g.id, "mystery", 1, 10);
  const [explicit, houseDefault] = initial.players;
  const [row] = await db.select().from(schema.games).where(eq(schema.games.id, g.id));
  const config = JSON.parse(row!.config);
  await db.update(schema.games).set({ config: JSON.stringify({ ...config, modelRouting: {
    ...config.modelRouting, overrides: { [explicit!.id]: { catalogId: "katana:kimi-k3" }, [houseDefault!.id]: "default" },
  } }) }).where(eq(schema.games.id, g.id));
  for (const audience of ["mystery", "omniscient"] as const) {
    const watch = await readWerewolfWatch(db, g.id, audience, 1, 10);
    expect(watch.players.find(p => p.id === explicit!.id)?.modelPreference).toEqual({ catalogId: "katana:kimi-k3" });
    expect(watch.players.find(p => p.id === houseDefault!.id)).not.toHaveProperty("modelPreference");
  }
});

test("v7 completed games retain admin and Studio editing access without changing their saved history", async () => {
  const id = "existing-v7", events = await werewolfResultsFixture("saved", id);
  const initial = events[0]!;
  if (initial.type !== "werewolf.started") throw new Error("Fixture requires its setup event");
  initial.payload.config.rulesVersion = 7;
  const config = JSON.stringify({ rulesVersion: 7, visibility: "public" });
  await db.insert(schema.games).values({ id, slug: id, gameKind: "werewolf", status: "completed", maxPlayers: initial.payload.players.length,
    startedAt: "2026-10-01T00:00:00.000Z", endedAt: "2026-10-01T01:00:00.000Z", config });
  await db.insert(schema.werewolfEvents).values(events.map(event => ({ gameId: id, sequence: event.sequence, event })));
  const headers = await operator("producer"), admin = createWerewolfAdminRoutes(db), studio = createProductionStudioRoutes(db);
  const listing = await admin.request("/api/admin/werewolf", { headers });
  expect(listing.status).toBe(200);
  expect(await listing.json()).toMatchObject([{ id, error: null, progress: { phase: "complete" } }]);
  const detail = await admin.request(`/api/admin/werewolf/${id}`, { headers });
  expect(detail.status).toBe(200);
  expect(await detail.json()).toMatchObject({ snapshot: { rulesVersion: 7, phase: "complete" } });
  for (const audience of ["mystery", "omniscient"] as const) {
    const response = await studio.request(`/api/admin/production/games/${id}/source?audience=${audience}&thinking=off`, { headers });
    expect(response.status).toBe(200);
    const source = await response.json() as { snapshot: WerewolfProductionSnapshot; catalog: ProductionCatalog; window: { rulesVersion: number } };
    expect(source.window.rulesVersion).toBe(7);
    expect(source.snapshot.throughEventSequence).toBe(events.at(-1)!.sequence);
    expect(source.catalog.moments.length).toBeGreaterThan(0);
    if (audience !== "omniscient") continue;
    const moment = source.catalog.moments.find(moment => moment.kind === "speech")!;
    for (const expectedRevision of [0, 1]) {
      const tags = { cut: `revision-${expectedRevision + 1}` };
      const save = await studio.request(`/api/admin/production/games/${id}/moments/${encodeURIComponent(moment.id)}/annotation`, {
        method: "POST", headers, body: JSON.stringify({ audience, thinking: false, snapshot: source.snapshot, expectedRevision, tags }),
      });
      expect(save.status).toBe(200);
      expect(await save.json()).toMatchObject({ momentId: moment.id, revision: expectedRevision + 1, tags });
    }
  }
  expect(await readWerewolfEvents(db, id)).toEqual(events);
  const [saved] = await db.select().from(schema.games).where(eq(schema.games.id, id));
  expect(saved).toMatchObject({ config, status: "completed", endedAt: "2026-10-01T01:00:00.000Z" });
  expect(await loadPayloads(db.select().from(schema.gameRetrospectiveInputs).where(eq(schema.gameRetrospectiveInputs.gameId, id)))).toEqual([]);
});

test("admin discovery is Werewolf-only, includes hidden games, enforces current permissions and exposes canonical activity", async () => {
  const g = await game(), headers = await operator("admin", ["view_admin", "hide_game"]), app = createWerewolfAdminRoutes(db);
  await db.insert(schema.games).values({ id: "influence", slug: "influence", config: "{}" });
  expect((await app.request("/api/admin/werewolf")).status).toBe(401);
  const read = await app.request(`/api/admin/werewolf/${g.id}`, { headers });
  expect(read.status).toBe(200); expect(read.headers.get("cache-control")).toBe("private, no-store");
  const detail = await read.json() as { snapshot: { rulesVersion: number } };
  expect(detail.snapshot.rulesVersion).toBe(8);
  expect(JSON.stringify(detail)).not.toContain("PRIVATE_PACK");
  expect(JSON.stringify(detail)).not.toContain('"entries"');
  const activity = await app.request(`/api/admin/werewolf/${g.id}/activity`, { headers });
  expect(activity.status).toBe(200);
  const view = await activity.json();
  expect(view).toEqual(projectWerewolfView(replayWerewolf(await readWerewolfEvents(db, g.id)), "omniscient"));
  expect(JSON.stringify(view)).toContain("PRIVATE_PACK");
  expect(JSON.stringify(view)).not.toContain("PRIVATE_REASON");
  const visibility = `/api/admin/werewolf/${g.id}/visibility`;
  expect((await app.request(visibility, { method: "PATCH", headers, body: '{"hidden":true,"extra":1}' })).status).toBe(400);
  expect((await app.request(visibility, { method: "PATCH", headers, body: '{"hidden":true}' })).status).toBe(200);
  const rows = await (await app.request("/api/admin/werewolf", { headers })).json() as Array<{ hidden: boolean }>; expect(rows).toHaveLength(1); expect(rows[0]!.hidden).toBe(true);
  const publicApi = createWerewolfRoutes(db);
  expect(await (await publicApi.request("/api/werewolf")).json()).toEqual([]);
  expect((await publicApi.request(`/api/werewolf/${g.slug}`)).status).toBe(404);
  const costs = await (await app.request(`/api/admin/werewolf/${g.id}/costs`, { headers })).json() as { gameplay: { state: string }; production: { attempts: unknown[] } }; expect(costs.gameplay.state).toBe("no_calls"); expect(costs.production.attempts).toEqual([]);
  await app.request(visibility, { method: "PATCH", headers, body: '{"hidden":false}' });
  expect((await publicApi.request(`/api/werewolf/${g.slug}`)).status).toBe(200);
  expect((await app.request("/api/admin/werewolf/influence", { headers })).status).toBe(404);
  await db.delete(schema.userRoles).where(eq(schema.userRoles.roleId, "admin"));
  expect((await app.request(`/api/admin/werewolf/${g.id}`, { headers })).status).toBe(403);
});

test("pack and lobby production use canonical membership and keep historical private rows hidden until public publish", async () => {
  const g = await game(), before = await readWerewolfEvents(db, g.id);
  const inventory = await readReplayVisualProduction(db, g.id);
  const pack = inventory.scenes.find(s => s.roomId === "mingle-1")!;
  expect(pack.participants).toHaveLength(2); expect(inventory.scenes.every(s => s.round !== null && s.round > 0)).toBe(true);
  const firstDay = before.find(e => e.type === "werewolf.action_accepted" && e.payload.action === "open_thread")!;
  const living = replayWerewolf(before.filter(e => e.sequence < firstDay.sequence)).aliveIds;
  expect(inventory.scenes.find(s => s.roomId === "lobby")!.participants.map(p => p.id)).toEqual(living);
  const headers = await operator("producer"), app = createVisualReplayProductionRoutes(db);
  const receipt = await renderMissingReplayScene(db, g.id, "user-producer", { key: pack.key, previewHash: pack.previewHash, requestId: "pack-render" });
  expect(receipt.accepted).toBe(true);
  expect(await renderMissingReplayScene(db, g.id, "user-producer", { key: pack.key, previewHash: pack.previewHash, requestId: "pack-render" })).toEqual(receipt);
  const job = (await claimVisualMediaJob(db, "fixture-worker"))!;
  const bytes = await sharp({ create: { width: 640, height: 360, channels: 3, background: "#292d22" } }).png().toBuffer();
  const artifact = await storeVisualArtifact(db, g.id, bytes);
  const anchors = job.plan.cast.map((p, i) => ({ playerId: p.id, label: i + 1, head: { x: .2 + i * .3, y: .2, width: .1, height: .1 }, confidence: "clear" as const }));
  await executeVisualMediaJob(db, job, new AbortController().signal, async () => ({ imageArtifactId: artifact, localization: { count: 2, verifiedParticipantIds: job.plan.cast.map(p => p.id), anchors } }), async (_db, _game, plan) => plan);
  const version = (await readVisualMedia(db, g.id)).versions[0]!;
  // Private visual publication is retired on the write path, while historical DB rows remain unpublished.
  expect((await app.request(`/api/admin/production/games/${g.id}/visual/media`, { method: "POST", headers, body: JSON.stringify({ action: "publish", audience: "private", sceneId: job.sceneId!, expectedVersion: version.version, versionId: version.id, expectedPublication: 0, requestId: "publish-pack-private-retired" }) })).status).toBe(400);
  await db.insert(schema.visualMediaPublications).values({
    id: crypto.randomUUID(),
    gameId: g.id,
    audience: "private",
    sceneId: job.sceneId!,
    versionId: version.id,
    revision: 1,
    operatorId: "user-producer",
    createdAt: new Date().toISOString(),
  });
  const events = await readWerewolfEvents(db, g.id);
  const omni = projectWerewolfView(replayWerewolf(events), "omniscient");
  const packCursor = omni.entries.findIndex(e => e.kind === "speech" && e.audience === "pack") + 1;
  expect(packCursor).toBeGreaterThan(0);
  expect((await readWerewolfPresentation(db, g.id, "omniscient", packCursor)).presentation.scene).toBeNull();
  const publicReplay = createWerewolfRoutes(db);
  const mediaPath = `/api/werewolf/${g.id}/media/${artifact}`;
  expect((await publicReplay.request(`${mediaPath}?audience=omniscient&cursor=${packCursor}`)).status).toBe(404);
  expect((await controlVisualMedia(db, g.id, "user-producer", { action: "publish", audience: "public", sceneId: job.sceneId!, expectedVersion: version.version, versionId: version.id, expectedPublication: 1, requestId: "publish-public-pack" })).accepted).toBe(true);
  const frame = (await readWerewolfPresentation(db, g.id, "omniscient", packCursor)).presentation;
  expect(frame.scene?.version).toBe(version.version);
  expect((await readWerewolfPresentation(db, g.id, "omniscient", packCursor, "2000-01-01T00:00:00.000Z")).presentation.scene).toBeNull();
  expect((await readWerewolfPresentation(db, g.id, "omniscient", packCursor, frame.publicationCutoff)).presentation.scene?.version).toBe(version.version);
  expect(frame.scene?.imageUrl).toContain(`/media/${artifact}?`);
  expect(JSON.stringify(frame)).not.toContain("PRIVATE_REASON");
  expect(JSON.stringify(frame)).not.toContain("imageArtifactId");
  expect((await publicReplay.request(`${mediaPath}?audience=omniscient&cursor=${packCursor}`)).status).toBe(200);
  expect((await publicReplay.request(`${mediaPath}?audience=omniscient&cursor=1`)).status).toBe(404);
  expect((await publicReplay.request(`${mediaPath}?audience=mystery&cursor=${packCursor}`)).status).toBe(404);
  expect((await publicReplay.request(`/api/werewolf/${g.id}/presentation?audience=mystery&cursor=1`)).status).toBe(200);
  const candidateImage = await storeVisualArtifact(db, g.id, await sharp({ create: { width: 640, height: 360, channels: 3, background: "#552255" } }).png().toBuffer());
  const [candidate] = await db.insert(schema.visualMediaVersions).values({ ...version, id: `${version.id}-candidate`, version: version.version + 1, imageArtifactId: candidateImage, createdAt: new Date().toISOString() }).returning();
  expect((await readWerewolfPresentation(db, g.id, "omniscient", packCursor)).presentation.scene?.version).toBe(version.version);
  expect((await publicReplay.request(`/api/werewolf/${g.id}/media/${candidateImage}?audience=omniscient&cursor=${packCursor}`)).status).toBe(404);
  expect((await controlVisualMedia(db, g.id, "user-producer", { action: "publish", audience: "public", sceneId: job.sceneId!, expectedVersion: job.version, versionId: candidate!.id, expectedPublication: 2, requestId: "publish-new-public-pack" })).accepted).toBe(true);
  expect((await readWerewolfPresentation(db, g.id, "omniscient", packCursor)).presentation.scene?.version).toBe(candidate!.version);
  expect((await readWerewolfPresentation(db, g.id, "omniscient", packCursor, frame.publicationCutoff)).presentation.scene?.version).toBe(version.version);
  expect((await publicReplay.request(frame.scene!.imageUrl)).status).toBe(200);
  await db.update(schema.games).set({ hiddenAt: new Date().toISOString() }).where(eq(schema.games.id, g.id));
  expect((await publicReplay.request(`${mediaPath}?audience=omniscient&cursor=${packCursor}`)).status).toBe(404);
  expect((await publicReplay.request(`/api/werewolf/${g.id}/presentation`)).status).toBe(404);
  await db.update(schema.games).set({ hiddenAt: null }).where(eq(schema.games.id, g.id));
  const preview = await readProductionScene(db,g.id,pack.key,{audience:"omniscient",versionId:version.id});
  expect(preview.selectedVersion?.plan.cast).toHaveLength(2);expect(preview.selectedVersion?.version).toBe(version.version);
  expect(preview.selectedVersion?.imageArtifactId).toBe(artifact);expect(preview.selectedVersion?.localization.anchors).toEqual(anchors);
  const evidence=await app.request(`/api/admin/production/games/${g.id}/visual/evidence/artifact/${preview.selectedVersion!.imageArtifactId}`,{headers});
  const evidenceBody=await evidence.json() as {imageUrl:string};
  expect(evidence.status).toBe(200);expect(evidenceBody.imageUrl).toStartWith("data:image/png;base64,");
  const publicApi = createVisualRoutes(db);
  expect((await publicApi.request(`/api/games/${g.id}/visual`)).status).toBe(404);
  expect((await publicApi.request(`/api/games/${g.id}/visual/artifacts/${artifact}`)).status).toBe(404);
  expect(await readViewerMedia(db, g.id)).toEqual({ publicationSnapshot: {}, bindings: {}, scenes: [] });
  expect((await publicApi.request(`/api/admin/games/${g.id}/visual/media`, { method: "POST", headers, body: "{}" })).status).toBe(409);
  const studio=createProductionStudioRoutes(db),path = `/api/admin/production/games/${g.id}/scenes/${pack.key}?audience=omniscient&versionId=${version.id}`;
  expect((await studio.request(path)).status).toBe(401); expect((await studio.request(path, { headers })).status).toBe(200);
  await db.delete(schema.userRoles).where(eq(schema.userRoles.roleId, "producer"));
  expect((await studio.request(path, { headers })).status).toBe(403);
  expect(await readWerewolfEvents(db, g.id)).toEqual(before);
});

test("incomplete games cannot start production and new House casts use bundled full-body references", async () => {
  const g = await game(false);
  await expect(readReplayVisualProduction(db, g.id)).rejects.toThrow("completed");
  const refs = await werewolfReferences(db, g.id); expect(refs).toHaveLength(8); expect(refs.every(r => r.kind === "full_body" && r.bundled)).toBe(true);
});

test("production reads captured revision bytes, never a later character edit", async () => {
  const bytes = await sharp({ create: { width: 32, height: 48, channels: 3, background: "#113355" } }).png().toBuffer();
  const hash = "sha256:frozen-reference";
  const portraitBytes = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#556677" } }).png().toBuffer();
  await db.insert(schema.agentContentAssets).values(await storeFields({ hash: "portrait-hash", bytes: portraitBytes }, {"bytes":"binary"}));
  const [profile] = await db.insert(schema.agentProfiles).values({ id: "custom", userId: "owner", name: "Arden Vale", personality: "Quiet", avatarUrl: "/old.png", fullBodyReferenceUrl: "/old-full.png" }).returning();
  await db.insert(schema.agentContentAssets).values(await storeFields({ hash, bytes }, {"bytes":"binary"}));
  await db.insert(schema.agentContentRevisions).values(await storeFields({ id: "original-content", agentProfileId: "custom", userId: "owner", ancestryKnown: true, fingerprint: "original-content", snapshot: { ...contentSnapshot(profile!), assets: { "/old-full.png": hash, "/old.png": "portrait-hash" } } }, {"snapshot":"json-gzip"}));
  await db.update(schema.agentProfiles).set({ contentRevisionId: "original-content" }).where(eq(schema.agentProfiles.id, "custom"));
  const g = await createWerewolfGame(db, "owner", { preset: "one_wolf", agentProfileIds: ["custom"], maxDays: 1 });
  await db.update(schema.agentProfiles).set({ name: "Edited Arden Vale", fullBodyReferenceUrl: "/new-full.png" }).where(eq(schema.agentProfiles.id, "custom"));
  const refs = await werewolfReferences(db, g.id);
  const saved = refs.find(r => r.profile.name === "Arden Vale")!;
  expect(saved.portraitBytes).toEqual(portraitBytes);
  const events = await readWerewolfEvents(db, g.id);
  const players = events.find(event=>event.type === "werewolf.started")!.payload.players;
  const select = spyOn(db, "select");
  try {
    const metadata = await werewolfReferenceMetadata(db, g.id, players);
    // Two membership lookups precede ordinary revision/asset metadata. Neither
    // path reads image bytes or the mutable profile during viewer polling.
    expect(select).toHaveBeenCalledTimes(4);
    expect(select.mock.calls[3]).toEqual([{hash:schema.agentContentAssets.hash, transparentUrl:schema.agentContentAssets.transparentUrl}]);
    expect(metadata.find(ref=>ref.profile.id===saved.profile.id)).toMatchObject({kind:"full_body",bodyHash:hash,portraitHash:"portrait-hash"});
    expect(metadata.every(ref=>!("bytes" in ref) && !("portraitBytes" in ref))).toBe(true);
  } finally {select.mockRestore();}

  expect(await readWerewolfCharacter(db,g.id,saved.profile.id)).toEqual(portraitBytes);
  expect(await readWerewolfCharacter(db,g.id,saved.profile.id,"body")).toEqual(bytes);
  const identity=(await readWerewolfWatch(db,g.id,"mystery",1,10)).players.find(p=>p.id===saved.profile.id)!;
  expect(identity.fullBodyReferenceUrl).toContain("image=body");
  expect(identity.avatarUrl).not.toContain("image=body");
  expect(saved.kind).toBe("full_body"); expect(saved.bytes).toEqual(bytes); expect(JSON.stringify(refs)).not.toContain("new-full");
  const [portraitProfile] = await db.insert(schema.agentProfiles).values({ id: "portrait-only", userId: "owner", name: "Rowan Finch", personality: "Quiet", avatarUrl: "/old.png", fullBodyReferenceUrl: "/uncaptured-full.png" }).returning();
  await db.insert(schema.agentContentRevisions).values(await storeFields({ id: "portrait-content", agentProfileId: "portrait-only", userId: "owner", ancestryKnown: true, fingerprint: "portrait-content", snapshot: { ...contentSnapshot(portraitProfile!), assets: { "/old.png": "portrait-hash" } } }, {"snapshot":"json-gzip"}));
  await db.update(schema.agentProfiles).set({ contentRevisionId: "portrait-content" }).where(eq(schema.agentProfiles.id, "portrait-only"));
  const portraitGame = await createWerewolfGame(db, "owner", { preset: "one_wolf", agentProfileIds: ["portrait-only"], maxDays: 1 });
  const portrait = (await werewolfReferences(db, portraitGame.id)).find(r => r.profile.name === "Rowan Finch")!;
  expect(portrait.kind).toBe("portrait"); expect(portrait.bytes).toEqual(portraitBytes);
});

test("producer discovery cannot grant itself game visibility controls", async () => {
  const g = await game(); const headers = await operator("producer"); const app = createWerewolfAdminRoutes(db);
  expect((await app.request("/api/admin/werewolf", { headers })).status).toBe(200);
  expect((await app.request(`/api/admin/werewolf/${g.id}/visibility`, { method: "PATCH", headers, body: '{"hidden":true}' })).status).toBe(403);
});

test("missing frozen references reject production without reading a current profile URL", async () => {
  await db.insert(schema.agentProfiles).values({ id: "unfrozen", userId: "owner", name: "Rowan Finch", personality: "Direct", fullBodyReferenceUrl: "https://example.invalid/current.png" });
  const g = await game(true, ["unfrozen"]);
  const inventory = await readReplayVisualProduction(db, g.id);
  expect(inventory.warnings.join(" ")).toContain("Rowan Finch");
  const lobby = inventory.scenes.find(scene => scene.roomId === "lobby")!;
  const app = createVisualReplayProductionRoutes(db), headers = await operator("producer");
  const response = await app.request(`/api/admin/production/games/${g.id}/visual/missing`, { method: "POST", headers, body: JSON.stringify({ key: lobby.key, previewHash: lobby.previewHash, requestId: "missing-reference" }) });
  expect(response.status).toBe(409); expect(await response.text()).toContain("Frozen reference unavailable");
  expect((await readVisualMedia(db, g.id)).jobs).toHaveLength(0);
});

test("Werewolf costs reconcile actual, estimated, failed retry and unknown ledger entries", async () => {
  const g = await game(false), app = createWerewolfAdminRoutes(db), headers = await operator("admin", ["view_admin"]);
  await db.insert(schema.gameProviderSpendEntries).values([
    { id: "cost-actual", gameId: g.id, sourceKey: "cost-actual", captureSource: "live_trace", costSource: "provider_actual", actualCostMicrousd: 1200, callStatus: "succeeded", provider: "fixture", modelName: "fixture-model", totalTokens: 120 },
    { id: "cost-retry", gameId: g.id, sourceKey: "cost-retry", captureSource: "live_trace", costSource: "catalog_estimate", estimatedCostMicrousd: 300, callStatus: "failed", attemptOrdinal: 2, retryParentSourceKey: "cost-actual", provider: "fixture", modelName: "fixture-model", totalTokens: 30 },
    { id: "cost-unknown", gameId: g.id, sourceKey: "cost-unknown", captureSource: "live_trace", costSource: "unavailable", callStatus: "unknown", provider: "fixture", modelName: "unpriced-model" },
  ]);
  const response = await app.request(`/api/admin/werewolf/${g.id}/costs`, { headers });
  expect(response.status).toBe(200);
  const { gameplay } = await response.json() as { gameplay: { actualCostMicrousd: number; estimatedCostMicrousd: number; unpricedCallCount: number; callCount: number; failedCallCount: number; retryFailureSpend: { retryCallCount: number }; breakdowns: Record<string, Record<string, { callCount: number }>> } };
  expect(gameplay.actualCostMicrousd).toBe(1200); expect(gameplay.estimatedCostMicrousd).toBe(300);
  expect(gameplay.callCount).toBe(3); expect(gameplay.unpricedCallCount).toBe(1); expect(gameplay.failedCallCount).toBe(1);
  expect(gameplay.retryFailureSpend.retryCallCount).toBe(1); expect(gameplay.breakdowns.model!["fixture-model"]!.callCount).toBe(2);
});

test("summary and activity share live access while operations retain narrower grants", async () => {
  const g = await game(), app = createWerewolfAdminRoutes(db);
  const adminRoleOnly = await operator("admin");
  const ordinary = await operator("member");
  const viewer = await operator("viewer", ["view_admin"]);
  const producer = await operator("producer");
  const sysop = await operator("sysop");
  for (const headers of [adminRoleOnly, ordinary]) {
    expect((await app.request(`/api/admin/werewolf/${g.id}`, {headers})).status).toBe(403);
    expect((await app.request(`/api/admin/werewolf/${g.id}/activity`, {headers})).status).toBe(403);
  }
  for (const headers of [viewer, producer, sysop]) {
    const summary = await app.request(`/api/admin/werewolf/${g.slug}`, {headers});
    expect(summary.status).toBe(200);
    const detail = await summary.json() as {id:string; capabilities:{visibility:boolean;stop:boolean;production:boolean};snapshot:Record<string,unknown>};
    expect(detail.id).toBe(g.id); expect(detail.capabilities.visibility).toBe(false); expect(detail.capabilities.stop).toBe(false);
    expect(detail.capabilities.production).toBe(headers === producer);
    expect(Object.keys(detail.snapshot).sort()).toEqual(["cursor","day","outcome","phase","players","rulesVersion"]);
    const activity = await app.request(`/api/admin/werewolf/${g.id}/activity`, {headers});
    expect(activity.status).toBe(200); expect(activity.headers.get("cache-control")).toBe("private, no-store");
    expect((await app.request(`/api/admin/werewolf/${g.id}/visibility`,{method:"PATCH",headers,body:'{"hidden":true}'})).status).toBe(403);
  }
  await db.delete(schema.userRoles).where(eq(schema.userRoles.roleId, "viewer"));
  expect((await app.request(`/api/admin/werewolf/${g.id}/activity`,{headers:viewer})).status).toBe(403);
});

test("watch windows are bounded, private by audience and pinned to public media", async () => {
  const g=await game(), app=createWerewolfRoutes(db);
  for(const audience of ["mystery","omniscient"] as const){
    const response=await app.request(`/api/werewolf/${g.slug}/watch?audience=${audience}&limit=8`);
    expect(response.status).toBe(200);expect(response.headers.get("cache-control")).toBe("private, no-store");
    const value=await response.json() as import("@influence/engine/werewolf/watch-contract").WerewolfWatchWindow;
    expect(value.moments.length).toBeLessThanOrEqual(8);
    expect(value.moments.every(moment=>!("entries" in moment.snapshot))).toBe(true);
    expect(JSON.stringify(value)).not.toContain("PRIVATE_REASON");expect(JSON.stringify(value)).not.toContain('"boundary"');expect(JSON.stringify(value)).not.toContain('"strategy"');
    if(audience==="mystery")expect(value.moments.every(moment=>moment.snapshot.players.every(player=>!player.role))).toBe(true);
    const later=await app.request(`/api/werewolf/${g.id}/watch?audience=${audience}&fromCursor=${value.latestCursor+1}&publishedBefore=${encodeURIComponent(value.publicationCutoff)}`);
    const empty=await later.json() as typeof value;expect(empty.moments).toEqual([]);expect(empty.latestCursor).toBe(value.latestCursor);expect(empty.publicationCutoff).toBe(value.publicationCutoff);
  }
  for(const query of ["limit=65","limit=0","fromCursor=-1","fromCursor=1.5","audience=wolf","publishedBefore=bad"]){expect((await app.request(`/api/werewolf/${g.id}/watch?${query}`)).status).toBe(400);}
  await db.update(schema.games).set({hiddenAt:new Date().toISOString()}).where(eq(schema.games.id,g.id));
  expect((await app.request(`/api/werewolf/${g.id}/watch`)).status).toBe(404);
});

test("watch audience position maps the accepted prefix without exposing private provenance", async () => {
  const g = await game(), app = createWerewolfRoutes(db);
  const response = await app.request(`/api/werewolf/${g.id}/watch?audience=mystery&limit=64`);
  const watch = await response.json() as import("@influence/engine/werewolf/watch-contract").WerewolfWatchWindow;
  const dawn = watch.moments.find(moment => moment.entry.kind === "night")!;
  const cue = watch.playback.find(row => row.cursor === dawn.cursor)!.keys.at(-1)!;
  const query = new URLSearchParams({from:"mystery",to:"omniscient",cursor:String(dawn.cursor),cue});
  const mapped = await app.request(`/api/werewolf/${g.slug}/watch-position?${query}`);
  expect(mapped.status).toBe(200);
  expect(mapped.headers.get("cache-control")).toBe("private, no-store");
  const result = await mapped.json() as {cursor:number;key:string;exact:boolean};
  expect(Object.keys(result).sort()).toEqual(["cursor","exact","key"]);
  expect(result.exact).toBe(true);
  expect(result.key).toContain(":omniscient:");
  const reverse = new URLSearchParams({from:"omniscient",to:"mystery",cursor:String(result.cursor),cue:result.key});
  expect(await (await app.request(`/api/werewolf/${g.id}/watch-position?${reverse}`)).json()).toEqual({cursor:dawn.cursor,key:cue,exact:true});
  query.set("cue", "invalid");
  expect((await app.request(`/api/werewolf/${g.id}/watch-position?${query}`)).status).toBe(400);
  expect((await app.request(`/api/werewolf/${g.id}/watch-position?${reverse}&to=omniscient`)).status).toBe(400);
  await db.update(schema.games).set({hiddenAt:new Date().toISOString()}).where(eq(schema.games.id,g.id));
  expect((await app.request(`/api/werewolf/${g.id}/watch-position?${reverse}`)).status).toBe(404);
});

test("Werewolf regeneration replans approved locations and wolf forms without changing existing publication", async () => {
  const g = await game(true, [], true);
  const originalEvents = await readWerewolfEvents(db, g.id);
  const inventory = await readReplayVisualProduction(db, g.id);
  const pack = inventory.scenes.find(scene => scene.roomId === "mingle-1")!;
  const hunt = inventory.scenes.find(scene => scene.roomId === "mingle-2")!;
  expect(hunt.participants).toHaveLength(3);
  await renderMissingReplayScene(db, g.id, "producer", { key: pack.key, previewHash: pack.previewHash, requestId: "pack-v1" });
  const job = (await claimVisualMediaJob(db, "worker"))!;
  expect(job.plan.direction?.purpose).toBe("werewolf-pack");
  expect(job.plan.cast.every(member => member.variant?.kind === "werewolf")).toBe(true);
  await db.update(schema.visualRepairJobs).set({ status: "failed", owner: null, leaseUntil: null }).where(eq(schema.visualRepairJobs.id, job.id));
  const result = await controlVisualMedia(db, g.id, "producer", { action: "regenerate", regenerateForms: true, sceneId: job.sceneId!, expectedVersion: 1, requestId: "new-forms" });
  expect(result.accepted).toBe(true);
  const [replacement] = await loadPayloads(db.select().from(schema.visualRepairJobs).where(eq(schema.visualRepairJobs.id, result.jobId!)));
  expect(replacement!.plan.cast.every(member => member.variant?.generation === "new-forms")).toBe(true);
  expect((await readVisualMedia(db, g.id)).publications).toHaveLength(0);
  expect(await readWerewolfEvents(db, g.id)).toEqual(originalEvents);
  // The new hunt comes from recorded night choices; it is not an invented pack conversation.
  await db.update(schema.visualRepairJobs).set({ status: "failed" }).where(eq(schema.visualRepairJobs.id, result.jobId!));
  await renderMissingReplayScene(db, g.id, "producer", { key: hunt.key, previewHash: hunt.previewHash, requestId: "hunt-v1" });
  const huntJob = (await claimVisualMediaJob(db, "worker"))!;
  expect(huntJob.plan.direction?.purpose).toBe("werewolf-hunt");
  const target = huntJob.plan.cast.find(member => !member.variant)!;
  expect(huntJob.plan.placements.find(placement => placement.playerId === target.id)?.position).toContain("foreground left");
  for (const wolf of huntJob.plan.cast.filter(member => member.variant)) {
    expect(huntJob.plan.placements.find(placement => placement.playerId === wolf.id)?.position).toContain("background right at the far end");
  }
  expect(huntJob.plan.direction?.roomDirection).toContain("walking in the same direction behind");
  expect(huntJob.plan.cast.filter(member => member.variant)).toHaveLength(2);
  expect(huntJob.plan.cast.filter(member => !member.variant)).toHaveLength(1);
  const image = await storeVisualArtifact(db, g.id, await sharp({ create: { width: 640, height: 360, channels: 3, background: "#123345" } }).png().toBuffer());
  await executeVisualMediaJob(db, huntJob, new AbortController().signal, async () => ({ imageArtifactId: image,
    localization: { count: 3, verifiedParticipantIds: huntJob.plan.cast.map(member => member.id), anchors: [] } }), async (_db, _game, plan) => plan);
  const ready = (await readVisualMedia(db, g.id)).versions.find(version => version.id === huntJob.id)!;
  expect(ready).toBeDefined();
  await controlVisualMedia(db, g.id, "producer", { action: "publish", audience: "public", sceneId: huntJob.sceneId!, expectedVersion: 1,
    versionId: ready.id, expectedPublication: 0, requestId: "publish-hunt" });
  const projection = await readWerewolfPresentation(db, g.id, "omniscient");
  const nightCursor = projection.presentation.view.entries.findIndex(entry => entry.kind === "night") + 1;
  const night = (await readWerewolfPresentation(db, g.id, "omniscient", nightCursor)).presentation;
  expect(night.scene?.roomId).toBe("mingle-2");
  const api = createWerewolfRoutes(db);
  expect((await api.request(night.scene!.imageUrl)).status).toBe(200);
  expect((await api.request(night.scene!.imageUrl.replace("audience=omniscient", "audience=mystery"))).status).toBe(404);
  expect((await api.request(night.scene!.imageUrl.replace(`cursor=${nightCursor}`, "cursor=1"))).status).toBe(404);
});

test("admin Werewolf listing reports joinedPlayers for waiting lobbies", async () => {
  await db.insert(schema.games).values([
    { id: "open-wolf", slug: "open-wolf", gameKind: "werewolf", status: "waiting", maxPlayers: 6, config: "{}" },
    { id: "full-wolf", slug: "full-wolf", gameKind: "werewolf", status: "waiting", maxPlayers: 2, config: "{}" },
  ]);
  const houseCharacter = (name: string) => ({ name, personality: "Calm", personaKey: "cautious", backstory: "Local", strategy: "Listen", avatarUrl: null });
  await db.insert(schema.werewolfLobbySeats).values([
    { id: "seat-1", gameId: "open-wolf", houseCharacter: houseCharacter("Alice") },
    { id: "seat-2", gameId: "full-wolf", houseCharacter: houseCharacter("Bob") },
    { id: "seat-3", gameId: "full-wolf", houseCharacter: houseCharacter("Cara") },
  ]);
  const headers = await operator("admin", ["view_admin"]);
  const app = createWerewolfAdminRoutes(db);
  const res = await app.request("/api/admin/werewolf", { headers });
  expect(res.status).toBe(200);
  const rows = await res.json() as Array<{ id: string; playerCount: number; joinedPlayers: number }>;
  expect(rows.find(row => row.id === "open-wolf")).toMatchObject({ playerCount: 6, joinedPlayers: 1 });
  expect(rows.find(row => row.id === "full-wolf")).toMatchObject({ playerCount: 2, joinedPlayers: 2 });
});

test("Werewolf admin listing includes house cuts, trailer status, and production cost totals", async () => {
  const completed = await game(true);
  const running = await game(false);
  await db.delete(schema.houseCutJobs).where(eq(schema.houseCutJobs.gameId, completed.id));
  await db.insert(schema.houseCutJobs).values([
    { gameId: completed.id, audience: "mystery", status: "ready" },
    { gameId: completed.id, audience: "omniscient", status: "failed", failure: "rate limit" },
  ]);
  await db.delete(schema.gamePostgameMedia).where(eq(schema.gamePostgameMedia.gameId, completed.id));
  await db.insert(schema.gamePostgameMedia).values({
    gameId: completed.id,
    mediaType: "house_highlights_trailer",
    status: "rendering",
    renderVersion: 2,
    currentReadyRenderVersion: 1,
    currentReadyDurationMs: 12_000,
    currentReadyArtifactMetadata: {
      preview: { title: "Werewolf Trailer", description: "Highlights" },
      video: { objectKey: "k/v.mp4", publicUrl: "https://example.test/v.mp4", contentType: "video/mp4", byteLength: 1000, sha256: "a".repeat(64), width: 1280, height: 720 },
      poster: { objectKey: "k/p.png", publicUrl: "https://example.test/p.png", contentType: "image/png", byteLength: 500, sha256: "b".repeat(64), altText: "Poster" },
      captions: { objectKey: "k/c.vtt", publicUrl: "https://example.test/c.vtt", contentType: "text/vtt", byteLength: 200, sha256: "c".repeat(64), language: "en", label: "English" },
      manifest: { objectKey: "k/m.json", publicUrl: "https://example.test/m.json", contentType: "application/json", byteLength: 300, sha256: "d".repeat(64) },
      storage: { provider: "s3", bucket: "house-test-public" },
    },
    currentReadyPublishedAt: "2026-12-12T00:00:00.000Z",
  });
  await db.insert(schema.visualRenderOperations).values({
    id: "op-ww-1",
    gameId: completed.id,
    operationKey: "scene:lobby:1",
    inputHash: "sha256:test",
  });
  await db.insert(schema.visualRenderAttempts).values([
    { id: "att-ww-1", operationId: "op-ww-1", generation: 1, provider: "google", model: "gemini-image", requestHash: "sha256:a", costMicrousd: 40_000 },
    { id: "att-ww-2", operationId: "op-ww-1", generation: 2, provider: "openai", model: "gpt-image-1", requestHash: "sha256:b", costMicrousd: null },
  ]);

  const headers = await operator("admin", ["view_admin"]);
  const app = createWerewolfAdminRoutes(db);
  const response = await app.request("/api/admin/werewolf", { headers });
  expect(response.status).toBe(200);
  const rows = await response.json() as Array<Record<string, unknown>>;
  const completedRow = rows.find(row => row.id === completed.id);
  const runningRow = rows.find(row => row.id === running.id);
  expect(completedRow).toMatchObject({
    id: completed.id,
    houseCuts: { ready: 1, failed: 1, pending: 0, missing: 0, total: 2, audiences: { mystery: "ready", omniscient: "failed" } },
    trailer: { status: "rendering", hasReady: true, renderVersion: 2, currentReadyRenderVersion: 1, failureCategory: null },
    productionCost: { knownCostMicrousd: 40_000, attemptCount: 2, unpricedAttempts: 1 },
    visualRecoveryEligible: true,
  });
  expect(runningRow).toMatchObject({
    id: running.id,
    houseCuts: null,
    trailer: null,
    productionCost: { knownCostMicrousd: 0, attemptCount: 0, unpricedAttempts: 0 },
    visualRecoveryEligible: false,
  });

  // Producer-only and sysop-only sessions without view_admin/manage_roles do not receive trailer diagnostics.
  const producerHeaders = await operator("producer");
  const producerRows = await (await app.request("/api/admin/werewolf", { headers: producerHeaders })).json() as Array<Record<string, unknown>>;
  expect(producerRows.find(row => row.id === completed.id)).toMatchObject({ id: completed.id, trailer: null });

  const sysopHeaders = await operator("sysop");
  const sysopRows = await (await app.request("/api/admin/werewolf", { headers: sysopHeaders })).json() as Array<Record<string, unknown>>;
  expect(sysopRows.find(row => row.id === completed.id)).toMatchObject({ id: completed.id, trailer: null });

  // Hidden completed games omit houseCuts while preserving trailer diagnostics for authorized readers.
  await db.update(schema.games).set({ hiddenAt: "2026-12-12T01:00:00.000Z" }).where(eq(schema.games.id, completed.id));
  const hiddenRows = await (await app.request("/api/admin/werewolf?visibility=all", { headers })).json() as Array<Record<string, unknown>>;
  expect(hiddenRows.find(row => row.id === completed.id)).toMatchObject({
    id: completed.id,
    hidden: true,
    houseCuts: null,
    trailer: { status: "rendering", hasReady: true, renderVersion: 2, currentReadyRenderVersion: 1, failureCategory: null },
  });

  // Suspended games without a valid canonical visual pause (provider-only or stale boundary) are not recovery-eligible.
  const stalePauseConfig = JSON.stringify({
    rulesVersion: 8,
    visualPause: {
      kind: "werewolf",
      id: "pause-stale",
      boundarySequence: 999,
      work: { kind: "scene", roomId: "lobby" },
      pausedAt: "2026-12-12T00:00:00.000Z",
      reason: "test stale boundary",
    },
  });
  await db.update(schema.games).set({ status: "suspended", config: stalePauseConfig }).where(eq(schema.games.id, running.id));
  const staleRows = await (await app.request("/api/admin/werewolf?visibility=all", { headers })).json() as Array<Record<string, unknown>>;
  expect(staleRows.find(row => row.id === running.id)).toMatchObject({ id: running.id, visualRecoveryEligible: false });

  // Malformed pause with a current boundary and missing work must not fail the listing (HTTP 200, ineligible).
  const runningEvents = await readWerewolfEvents(db, running.id);
  const currentBoundary = runningEvents.at(-1)?.sequence ?? 1;
  await db.update(schema.games).set({
    status: "suspended",
    config: JSON.stringify({
      rulesVersion: 8,
      visualPause: { kind: "werewolf", id: "pause-malformed", boundarySequence: currentBoundary, work: null, pausedAt: "2026-12-12T00:00:00.000Z", reason: "malformed" },
    }),
  }).where(eq(schema.games.id, running.id));
  const malformedResponse = await app.request("/api/admin/werewolf?visibility=all", { headers });
  expect(malformedResponse.status).toBe(200);
  const malformedRows = await malformedResponse.json() as Array<Record<string, unknown>>;
  expect(malformedRows.find(row => row.id === running.id)).toMatchObject({ id: running.id, visualRecoveryEligible: false });
  expect(malformedRows.find(row => row.id === completed.id)).toMatchObject({ id: completed.id, visualRecoveryEligible: true });

  // Suspended game without startedAt and with empty event history must not fail the listing.
  await db.insert(schema.games).values({
    id: "unstarted-suspended-wolf",
    slug: "unstarted-suspended-wolf",
    gameKind: "werewolf",
    status: "suspended",
    maxPlayers: 6,
    startedAt: null,
    config: JSON.stringify({
      rulesVersion: 8,
      visualPause: { kind: "werewolf", id: "pause-unstarted", boundarySequence: 1, work: { kind: "scene", roomId: "lobby" }, pausedAt: "2026-12-12T00:00:00.000Z", reason: "unstarted" },
    }),
  });
  const unstartedSuspendedResponse = await app.request("/api/admin/werewolf?visibility=all", { headers });
  expect(unstartedSuspendedResponse.status).toBe(200);
  const unstartedSuspendedRows = await unstartedSuspendedResponse.json() as Array<Record<string, unknown>>;
  expect(unstartedSuspendedRows.find(row => row.id === "unstarted-suspended-wolf")).toMatchObject({ id: "unstarted-suspended-wolf", visualRecoveryEligible: false });
  expect(unstartedSuspendedRows.find(row => row.id === completed.id)).toMatchObject({ id: completed.id, visualRecoveryEligible: true });

  await db.update(schema.games).set({ config: JSON.stringify({ rulesVersion: 8 }) }).where(eq(schema.games.id, running.id));
  const providerSuspendedRows = await (await app.request("/api/admin/werewolf?visibility=all", { headers })).json() as Array<Record<string, unknown>>;
  expect(providerSuspendedRows.find(row => row.id === running.id)).toMatchObject({ id: running.id, visualRecoveryEligible: false });

  // Historical games without ledger calls still surface legacy_token_usage estimates in getGameCostSummaryMap.
  const { getGameCostSummaryMap } = await import("../services/provider-cost-accounting.js");
  await db.insert(schema.games).values({ id: "legacy-cost-game", slug: "legacy-cost-game", status: "completed", config: "{}" });
  await db.insert(schema.gameResults).values({
    id: "res-legacy-cost",
    gameId: "legacy-cost-game",
    roundsPlayed: 3,
    tokenUsage: JSON.stringify({ promptTokens: 1000, completionTokens: 200, totalTokens: 1200, estimatedCost: 0.0125 }),
    finishedAt: "2026-12-01T00:00:00.000Z",
  });
  const legacySummary = (await getGameCostSummaryMap(db, ["legacy-cost-game"])).get("legacy-cost-game");
  expect(legacySummary).toMatchObject({
    callCount: 0,
    totalCostMicrousd: 12_500,
    costSource: "legacy_token_usage",
  });
});
