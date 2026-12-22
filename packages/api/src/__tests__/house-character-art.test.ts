import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { HOUSE_BODY_ART, bundledHouseBody, houseFullBodyUrl } from "@influence/engine/house-character-art";
import { startWerewolf, werewolfConfig } from "@influence/engine/werewolf";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { createWerewolfHousePlayers } from "../services/werewolf-games.js";
import { readVisualProfileImage, visualProfileImageSource } from "../services/visual-game-assets.js";
import { freezeWerewolfReferences, werewolfReferenceMetadata } from "../services/werewolf-production.js";
import { readWerewolfCharacter, readWerewolfWatch } from "../services/werewolf-presentation.js";
import { payloadHash, readPayload } from "../services/payload-storage.js";
import { createVisualRoutes } from "../routes/visual.js";
import { createWerewolfRoutes } from "../routes/werewolf.js";
import { createMemoryPublicProjectionStore, mergeCompletedGameViewMapProjection, PROJECTION_KEYS, readCompletedGameViewProjection } from "../services/public-read-projections.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import { DATABASE_STATE_HEADER } from "../middleware/database-wake.js";
import { storeVisualArtifact } from "../services/visual-scene-store.js";
import { pathToFileURL } from "node:url";

let db: DrizzleDB, directory: string | undefined;
const envKeys = ["INFLUENCE_PERSONA_ASSET_DIR", "CHARACTER_CUTOUT_MODE", "CUTOUT_API_URL", "INFLUENCE_DEPLOYMENT_ENVIRONMENT", "HOUSE_OBJECT_STORAGE_PROVIDER", "LINODE_OBJ_ENDPOINT", "LINODE_OBJ_BUCKET"] as const;
let saved: Record<string, string | undefined>;
beforeEach(async () => { saved = Object.fromEntries(envKeys.map(key => [key, process.env[key]])); db = await setupTestDB(); delete process.env.INFLUENCE_PERSONA_ASSET_DIR; });
afterEach(async () => {
  for (const key of envKeys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  if (directory) { await rm(directory, { recursive: true, force: true }); directory = undefined; }
});

test("bundled full-bodies decode as genuine transparent references and reject changed bytes", async () => {
  for (const [key, art] of Object.entries(HOUSE_BODY_ART)) {
    const bytes = await readVisualProfileImage(art.url, { name: key, personaKey: key });
    expect(payloadHash(bytes)).toBe(art.sha256);
    const image = sharp(bytes), meta = await image.metadata(), alpha = await image.extractChannel("alpha").raw().toBuffer();
    expect(meta.hasAlpha).toBe(true); expect(meta.channels).toBe(4);
    expect(alpha.some(value => value === 0)).toBe(true); expect(alpha.some(value => value >= 250)).toBe(true);
  }
  directory = await mkdtemp(join(tmpdir(), "house-art-integrity-"));
  await mkdir(join(directory, "full-body-v1"));
  await writeFile(join(directory, "full-body-v1/strategic.webp"), await readVisualProfileImage(HOUSE_BODY_ART.honest.url, { name: "Finn", personaKey: "honest" }));
  process.env.INFLUENCE_PERSONA_ASSET_DIR = directory;
  await expect(readVisualProfileImage(HOUSE_BODY_ART.strategic.url, { name: "Atlas", personaKey: "strategic" })).rejects.toThrow("integrity mismatch");
});

async function village(id: string, historical = false) {
  const cast = createWerewolfHousePlayers([], 6);
  const players = historical ? cast.map(({ fullBodyReferenceUrl: _body, ...player }) => player) : cast;
  const event = startWerewolf(id, players, werewolfConfig("one_wolf"), "house-art");
  await db.insert(schema.games).values({ id, slug: id, gameKind: "werewolf", status: "in_progress", startedAt: new Date().toISOString(), config: "{}" });
  await db.insert(schema.werewolfEvents).values({ gameId: id, sequence: event.sequence, event });
  return players;
}

test("new Werewolf casts use frozen bundled bodies through playback and visual preparation without cutout jobs", async () => {
  const gameId = "house-art-new", cast = await village(gameId);
  process.env.CHARACTER_CUTOUT_MODE = "local"; process.env.CUTOUT_API_URL = "http://127.0.0.1:3000"; delete process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT;
  const refs = await werewolfReferenceMetadata(db, gameId);
  for (const ref of refs) {
    expect(ref.kind).toBe("full_body"); expect(ref.bundled).toBe(true);
    const bytes = await readWerewolfCharacter(db, gameId, ref.profile.id, "body");
    expect(payloadHash(bytes!)).toBe(ref.bodyHash!);
  }
  const watch = await readWerewolfWatch(db, gameId, "mystery", 1, 64);
  expect(watch.players.every(player => player.fullBodyReferenceUrl?.includes("image=body"))).toBe(true);
  expect(await db.select().from(schema.characterCutoutDemands)).toHaveLength(0);
  const prepared = await freezeWerewolfReferences(db, gameId, cast);
  for (const member of prepared.cast) {
    expect(member.portraitFallback).toBe(false);
    const [artifact] = await db.select().from(schema.visualArtifacts).where(eq(schema.visualArtifacts.id, member.referenceArtifactId));
    const ref = refs.find(ref => ref.profile.id === member.id)!;
    const original = await readVisualProfileImage(ref.profile.fullBodyReferenceUrl, ref.profile);
    const stored = await readPayload(artifact!.image);
    expect((await sharp(stored).ensureAlpha().raw().toBuffer()).equals(await sharp(original).ensureAlpha().raw().toBuffer())).toBe(true);
  }
  // Replay/export pins contain the bundled hash; excluding it cannot advertise a body.
  const excluded = await werewolfReferenceMetadata(db, gameId, undefined, { availableHashes: [] });
  expect(excluded.every(ref => ref.kind === "portrait" && ref.bodyHash === null)).toBe(true);
});

test("historical Werewolf rosters never acquire new bundled full-bodies on reads", async () => {
  const gameId = "house-art-historical", cast = await village(gameId, true);
  const refs = await werewolfReferenceMetadata(db, gameId);
  expect(refs.every(ref => ref.kind === "portrait" && ref.bodyHash === null)).toBe(true);
  expect(await readWerewolfCharacter(db, gameId, cast[0]!.id, "body")).toBeNull();
  expect((await freezeWerewolfReferences(db, gameId, cast)).cast.every(member => member.portraitFallback)).toBe(true);
});

test("Influence playback exposes bundled bodies and does not requeue background removal after artifact preparation", async () => {
  const gameId = "house-art-influence", playerId = "atlas-seat", fullBodyReferenceUrl = houseFullBodyUrl("Atlas", "strategic");
  await db.insert(schema.games).values({ id: gameId, slug: gameId, status: "in_progress", startedAt: new Date().toISOString(), config: "{}" });
  await db.insert(schema.gamePlayers).values({ id: playerId, gameId, persona: JSON.stringify({ name: "Atlas", personaKey: "strategic", gender: "male", fullBodyReferenceUrl }), agentConfig: "{}" });
  const profile = { id: playerId, name: "Atlas", personaKey: "strategic", avatarUrl: null, fullBodyReferenceUrl, performanceInstructions: "" };
  const artifact = await storeVisualArtifact(db, gameId, await readVisualProfileImage(fullBodyReferenceUrl, profile));
  await db.insert(schema.visualGameAssets).values({ gameId, profiles: [profile], status: "ready", cast: [{ id: playerId, name: "Atlas", referenceArtifactId: artifact, portraitFallback: false, performanceInstructions: "" }] });
  process.env.CHARACTER_CUTOUT_MODE = "local"; process.env.CUTOUT_API_URL = "http://127.0.0.1:3000"; delete process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT;
  const response = await createVisualRoutes(db).request(`/api/games/${gameId}/visual`);
  expect(response.status).toBe(200);
  const visual = await response.json() as { fullBodies: Record<string, string> };
  expect(visual.fullBodies[playerId]).toBe(`/api/games/${gameId}/visual/artifacts/${artifact}`);
  expect(await db.select().from(schema.characterCutoutDemands)).toHaveLength(0);
  expect(bundledHouseBody(fullBodyReferenceUrl)).not.toBeNull();
});

test("completed Werewolf bundled character cache survives JSON serialization and heals legacy file:// and stale paths", async () => {
  const gameId = "house-art-completed-cache";
  const cast = createWerewolfHousePlayers([], 6);
  const event = startWerewolf(gameId, cast, werewolfConfig("one_wolf"), "house-art-cache");
  await db.insert(schema.games).values({
    id: gameId,
    slug: gameId,
    gameKind: "werewolf",
    status: "completed",
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    config: JSON.stringify({ visibility: "public" }),
  });
  await db.insert(schema.werewolfEvents).values({ gameId, sequence: event.sequence, event });

  const player = cast[0]!;
  // Without INFLUENCE_PERSONA_ASSET_DIR, visualProfileImageSource must return plain filesystem paths (not URL instances).
  const bodySource = visualProfileImageSource(player.fullBodyReferenceUrl ?? null, { name: player.name, personaKey: player.personaKey ?? "" });
  const portraitSource = visualProfileImageSource(null, { name: player.name, personaKey: player.personaKey ?? "" });
  expect(bodySource.kind).toBe("bundled");
  expect(portraitSource.kind).toBe("bundled");
  if (bodySource.kind === "bundled") {
    expect(typeof bodySource.file).toBe("string");
    expect(bodySource.file.startsWith("file://")).toBe(false);
  }
  if (portraitSource.kind === "bundled") {
    expect(typeof portraitSource.file).toBe("string");
    expect(portraitSource.file.startsWith("file://")).toBe(false);
  }

  const store = createMemoryPublicProjectionStore();
  const routes = createWerewolfRoutes(db, { store });
  const throwingDb = new Proxy({} as DrizzleDB, {
    get() {
      throw new Error("Unexpected DB access on projection cache hit");
    },
  });
  const zeroDbRoutes = createWerewolfRoutes(throwingDb, { store });

  for (const query of ["audience=omniscient&cursor=1&image=body", "audience=omniscient&cursor=1"]) {
    const url = `http://localhost/api/werewolf/${gameId}/characters/${player.id}?${query}`;
    const first = await routes.request(url);
    expect(first.status).toBe(200);
    expect(first.headers.get(PROJECTION_HEADER)).toBe("miss");
    const firstBytes = new Uint8Array(await first.arrayBuffer());
    expect(firstBytes.byteLength).toBeGreaterThan(0);

    // Repeat GET and HEAD must succeed with zero DB hits from the JSON-serialized cache.
    const second = await zeroDbRoutes.request(url);
    expect(second.status).toBe(200);
    expect(second.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(second.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(firstBytes);

    const head = await zeroDbRoutes.request(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get(PROJECTION_HEADER)).toBe("hit");
  }

  // Legacy poisoned cache containing a serialized "file:///..." URL string must still serve 200 OK with zero DB hits.
  const validPath = bodySource.kind === "bundled" ? bodySource.file : "";
  const gameRow = { id: gameId, slug: gameId, gameKind: "werewolf" as const, status: "completed" as const, hiddenAt: null, config: JSON.stringify({ visibility: "public" }) };
  await mergeCompletedGameViewMapProjection(db, gameRow, "werewolf-characters", () => ({
    [player.id]: {
      body: {
        kind: "bundled",
        file: pathToFileURL(validPath).href,
        contentType: "image/webp",
        sha256: bodySource.kind === "bundled" ? bodySource.sha256 : undefined,
      },
    },
  }), { store });

  const legacyHit = await zeroDbRoutes.request(`http://localhost/api/werewolf/${gameId}/characters/${player.id}?audience=omniscient&cursor=1&image=body`);
  expect(legacyHit.status).toBe(200);
  expect(legacyHit.headers.get(PROJECTION_HEADER)).toBe("hit");
  expect(legacyHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

  // Stale bundled path from another host/worktree falls through to DB, serves 200 OK, and heals the cached path.
  await mergeCompletedGameViewMapProjection(db, gameRow, "werewolf-characters", () => ({
    [player.id]: {
      body: {
        kind: "bundled",
        file: "file:///nonexistent-worktree/packages/web/public/avatars/personas/full-body-v1/paranoid.webp",
        contentType: "image/webp",
      },
    },
  }), { store });

  const healed = await routes.request(`http://localhost/api/werewolf/${gameId}/characters/${player.id}?audience=omniscient&cursor=1&image=body`);
  expect(healed.status).toBe(200);
  expect(healed.headers.get(PROJECTION_HEADER)).toBe("miss");
  const healedCache = await readCompletedGameViewProjection<Record<string, { body?: { kind: string; file: string } }>>(gameId, "werewolf-characters", { store });
  expect(healedCache?.payload[player.id]?.body?.file).toBe(validPath);
});

test("cached bundled character delivery blocks arbitrary files, foreign worktree paths, symlink escapes, malformed refs, and missing-asset DB storms", async () => {
  const gameId = "house-art-security-and-recovery";
  const cast = createWerewolfHousePlayers([], 6);
  const event = startWerewolf(gameId, cast, werewolfConfig("one_wolf"), "house-art-sec");
  await db.insert(schema.games).values({
    id: gameId,
    slug: gameId,
    gameKind: "werewolf",
    status: "completed",
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    config: JSON.stringify({ visibility: "public" }),
  });
  await db.insert(schema.werewolfEvents).values({ gameId, sequence: event.sequence, event });

  const player = cast[0]!;
  const canonicalBodySource = visualProfileImageSource(player.fullBodyReferenceUrl ?? null, { name: player.name, personaKey: player.personaKey ?? "" });
  expect(canonicalBodySource.kind).toBe("bundled");
  const canonicalBodyPath = canonicalBodySource.kind === "bundled" ? canonicalBodySource.file : "";
  const canonicalBodyBytes = new Uint8Array(await Bun.file(canonicalBodyPath).arrayBuffer());

  const store = createMemoryPublicProjectionStore();
  const routes = createWerewolfRoutes(db, { store });
  const throwingDb = new Proxy({} as DrizzleDB, {
    get() {
      throw new Error("Unexpected DB access on projection cache hit");
    },
  });
  const zeroDbRoutes = createWerewolfRoutes(throwingDb, { store });
  const gameRow = { id: gameId, slug: gameId, gameKind: "werewolf" as const, status: "completed" as const, hiddenAt: null, config: JSON.stringify({ visibility: "public" }) };
  const bodyUrl = `http://localhost/api/werewolf/${gameId}/characters/${player.id}?audience=omniscient&cursor=1&image=body`;

  directory = await mkdtemp(join(tmpdir(), "house-art-sec-"));
  const secretFile = join(directory, "secret.txt");
  await writeFile(secretFile, "TOP_SECRET_DATA");

  // 1. Existing unrelated readable file in cache must NEVER be streamed (GET & HEAD); must repair to canonical path.
  for (const method of ["GET", "HEAD"] as const) {
    await mergeCompletedGameViewMapProjection(db, gameRow, "werewolf-characters", () => ({
      [player.id]: { body: { kind: "bundled", file: secretFile, contentType: "image/webp" } },
    }), { store });
    const res = await routes.request(bodyUrl, { method });
    expect(res.status).toBe(200);
    expect(res.headers.get(PROJECTION_HEADER)).toBe("miss");
    expect(res.headers.get("content-type")).toBe("image/webp");
    if (method === "GET") {
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(canonicalBodyBytes);
    }
    const afterHit = await zeroDbRoutes.request(bodyUrl, { method });
    expect(afterHit.status).toBe(200);
    expect(afterHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(afterHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
  }

  // 2. Still-readable previous worktree/asset directory must be treated as untrusted/stale (GET & HEAD) and repaired.
  const oldAssetDir = join(directory, "old-worktree-personas");
  await mkdir(join(oldAssetDir, "full-body-v1"), { recursive: true });
  const oldAssetFile = join(oldAssetDir, player.fullBodyReferenceUrl!.slice("/avatars/personas/".length));
  await writeFile(oldAssetFile, "OLD_WORKTREE_BYTES");
  for (const method of ["GET", "HEAD"] as const) {
    await mergeCompletedGameViewMapProjection(db, gameRow, "werewolf-characters", () => ({
      [player.id]: { body: { kind: "bundled", file: oldAssetFile, contentType: "image/webp" } },
    }), { store });
    const res = await routes.request(bodyUrl, { method });
    expect(res.status).toBe(200);
    expect(res.headers.get(PROJECTION_HEADER)).toBe("miss");
    if (method === "GET") {
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(canonicalBodyBytes);
    }
    const cached = await readCompletedGameViewProjection<Record<string, { body?: { file: string } }>>(gameId, "werewolf-characters", { store });
    expect(cached?.payload[player.id]?.body?.file).toBe(canonicalBodyPath);
  }

  // 3. Malformed cached refs (primitives, falsy non-null, non-string file, invalid file:// URL, incomplete/non-binary/inconsistent stored payload, malformed local keys, malformed/foreign public refs) recover without 500 or false 404.
  for (const badValue of [
    "oops",
    123,
    "",
    false,
    0,
    { kind: "bundled", file: 123, contentType: "image/webp" },
    { kind: "bundled", file: "file://%zz", contentType: "image/webp" },
    { kind: "local", key: "../escape.png" },
    { kind: "local", key: "/abs/escape.png" },
    { kind: "public", url: "/relative/unowned.png" },
    { kind: "public", key: "pfp/avatar.png", url: "https://untrusted.example/pfp/avatar.png" },
    { kind: "public", key: "pfp/avatar.png", url: "https://evil.example/api/uploads/local?key=pfp/avatar.png" },
    { kind: "public", key: "pfp/avatar.png", url: "https://evil.example/api/upload/local?key=pfp/avatar.png" },
    { key: "payloads/v1/binary/abc", byteLength: 100 },
    {
      storage: "private-payload-v1",
      key: `payloads/v1/json-gzip/${"a".repeat(64)}`,
      codec: "json-gzip",
      sha256: "a".repeat(64),
      byteLength: 100,
      storedSha256: "b".repeat(64),
      storedByteLength: 80,
    },
    {
      storage: "private-payload-v1",
      key: `payloads/v1/binary/${"c".repeat(64)}`,
      codec: "binary",
      sha256: "c".repeat(64),
      byteLength: 100,
      storedSha256: "c".repeat(64),
      storedByteLength: 99,
    },
    {
      storage: "private-payload-v1",
      key: `payloads/v1/binary/${"d".repeat(64)}`,
      codec: "binary",
      sha256: "d".repeat(64),
      byteLength: 100,
      storedSha256: "e".repeat(64),
      storedByteLength: 100,
    },
  ]) {
    for (const method of ["GET", "HEAD"] as const) {
      await mergeCompletedGameViewMapProjection(db, gameRow, "werewolf-characters", () => ({
        [player.id]: { body: badValue },
      }), { store });
      const recovered = await routes.request(bodyUrl, { method });
      expect(recovered.status).toBe(200);
      expect(recovered.headers.get(PROJECTION_HEADER)).toBe("miss");
      if (method === "GET") {
        expect(new Uint8Array(await recovered.arrayBuffer())).toEqual(canonicalBodyBytes);
      }
      const afterHit = await zeroDbRoutes.request(bodyUrl, { method });
      expect(afterHit.status).toBe(200);
      expect(afterHit.headers.get(PROJECTION_HEADER)).toBe("hit");
      expect(afterHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    }
  }

  // A null map payload inside the cached envelope must recover cleanly on GET and HEAD without throwing.
  for (const method of ["GET", "HEAD"] as const) {
    await store.put(
      PROJECTION_KEYS.completedGameView(gameId, "werewolf-characters"),
      JSON.stringify({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        gameId,
        slug: gameId,
        gameKind: "werewolf",
        status: "completed",
        visibility: "public",
        payload: null,
      }),
    );
    const recoveredNullMap = await routes.request(bodyUrl, { method });
    expect(recoveredNullMap.status).toBe(200);
    expect(recoveredNullMap.headers.get(PROJECTION_HEADER)).toBe("miss");
    if (method === "GET") {
      expect(new Uint8Array(await recoveredNullMap.arrayBuffer())).toEqual(canonicalBodyBytes);
    }
    const afterNullMapHit = await zeroDbRoutes.request(bodyUrl, { method });
    expect(afterNullMapHit.status).toBe(200);
    expect(afterNullMapHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(afterNullMapHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
  }

  // Valid owned public-object reference control: passes validation and serves 307 redirect with zero DB hits on GET & HEAD.
  delete process.env.HOUSE_OBJECT_STORAGE_PROVIDER;
  process.env.LINODE_OBJ_ENDPOINT = "https://us-iad-1.linodeobjects.com";
  process.env.LINODE_OBJ_BUCKET = "influence-public-test";
  const ownedPublicUrl = "https://influence-public-test.us-iad-1.linodeobjects.com/pfp/owned-avatar.webp";
  await mergeCompletedGameViewMapProjection(db, gameRow, "werewolf-characters", () => ({
    [player.id]: { body: { kind: "public", key: "pfp/owned-avatar.webp", url: ownedPublicUrl } },
  }), { store });
  for (const method of ["GET", "HEAD"] as const) {
    const publicHit = await zeroDbRoutes.request(bodyUrl, { method });
    expect(publicHit.status).toBe(307);
    expect(publicHit.headers.get("location")).toBe(ownedPublicUrl);
    expect(publicHit.headers.get(PROJECTION_HEADER)).toBe("hit");
    expect(publicHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
  }

  // Explicit null remains an authoritative zero-DB 404 cache hit.
  await mergeCompletedGameViewMapProjection(db, gameRow, "werewolf-characters", () => ({
    [player.id]: { body: null },
  }), { store });
  const negHit = await zeroDbRoutes.request(bodyUrl);
  expect(negHit.status).toBe(404);
  expect(negHit.headers.get(PROJECTION_HEADER)).toBe("hit");
  expect(negHit.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

  // 4. Symlink escape inside INFLUENCE_PERSONA_ASSET_DIR must be blocked (never streams outside target).
  const symlinkRoot = join(directory, "symlink-personas");
  await mkdir(join(symlinkRoot, "full-body-v1"), { recursive: true });
  const relativeBody = player.fullBodyReferenceUrl!.slice("/avatars/personas/".length);
  await symlink(secretFile, join(symlinkRoot, relativeBody));
  process.env.INFLUENCE_PERSONA_ASSET_DIR = symlinkRoot;
  await mergeCompletedGameViewMapProjection(db, gameRow, "werewolf-characters", () => ({
    [player.id]: { body: { kind: "bundled", file: join(symlinkRoot, relativeBody), contentType: "image/webp" } },
  }), { store });
  const escapeGet = await routes.request(bodyUrl);
  expect(escapeGet.status).toBe(404);
  expect(await escapeGet.text()).not.toContain("TOP_SECRET_DATA");
  const escapeHead = await routes.request(bodyUrl, { method: "HEAD" });
  expect(escapeHead.status).toBe(404);

  // 5. Missing current canonical asset must not repeatedly wake the DB, and must recover immediately once restored.
  const emptyRoot = join(directory, "empty-personas");
  await mkdir(join(emptyRoot, "full-body-v1"), { recursive: true });
  process.env.INFLUENCE_PERSONA_ASSET_DIR = emptyRoot;
  await mergeCompletedGameViewMapProjection(db, gameRow, "werewolf-characters", () => ({}), { store });

  const firstMissing = await routes.request(bodyUrl);
  expect(firstMissing.status).toBe(404);
  expect(firstMissing.headers.get(PROJECTION_HEADER)).toBe("miss");

  // Repeat GET and HEAD must hit cache with zero DB access rather than repeatedly waking DB.
  const repeatMissingGet = await zeroDbRoutes.request(bodyUrl);
  expect(repeatMissingGet.status).toBe(404);
  expect(repeatMissingGet.headers.get(PROJECTION_HEADER)).toBe("hit");
  expect(repeatMissingGet.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

  const repeatMissingHead = await zeroDbRoutes.request(bodyUrl, { method: "HEAD" });
  expect(repeatMissingHead.status).toBe(404);
  expect(repeatMissingHead.headers.get(PROJECTION_HEADER)).toBe("hit");
  expect(repeatMissingHead.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

  // Once the canonical asset returns on disk, GET and HEAD recover immediately with zero DB access.
  await writeFile(join(emptyRoot, relativeBody), canonicalBodyBytes);
  const restoredGet = await zeroDbRoutes.request(bodyUrl);
  expect(restoredGet.status).toBe(200);
  expect(restoredGet.headers.get(PROJECTION_HEADER)).toBe("hit");
  expect(restoredGet.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
  expect(new Uint8Array(await restoredGet.arrayBuffer())).toEqual(canonicalBodyBytes);

  const restoredHead = await zeroDbRoutes.request(bodyUrl, { method: "HEAD" });
  expect(restoredHead.status).toBe(200);
  expect(restoredHead.headers.get(PROJECTION_HEADER)).toBe("hit");
  expect(restoredHead.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
});
