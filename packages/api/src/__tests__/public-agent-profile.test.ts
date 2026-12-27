import { tmpdir } from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import { hashAccountEmail } from "../lib/verified-email.js";
import { expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { createPublicPlayerRoutes } from "../routes/public-players.js";
import { grantAward } from "../services/awards.js";
import { completedCurrentWerewolfFixture, completedWerewolfResultsFixture } from "@influence/engine/fixtures/werewolf-results";
import { withPublicArtworkCapacity } from "../services/public-artwork-admission.js";
import {
  createLocalFsPublicProjectionStore,
  createMemoryPublicProjectionStore,
  createS3PublicProjectionStore,
  refreshPublicProjectionsForTransition,
} from "../services/public-read-projections.js";
import { contentImageFixture } from "./content-image-fixture.js";
import { storeAgentDraftImage } from "../services/agent-draft-images.js";
import { storeBinary, storeJson } from "../services/payload-storage.js";

type FoundProfile = Extract<Awaited<ReturnType<typeof import("../services/public-agent-profile.js").getPublicAgentProfile>>, { status: "found" }>;

async function fixture() {
  const db = await setupTestDB(), owner = randomUUID(), agent = randomUUID(), other = randomUUID();
  await db.insert(schema.users).values({ id: owner, handle: "public-architect", displayName: "Public Architect", legacyEmailHash: hashAccountEmail("PRIVATE_EMAIL@example.test"), walletAddress: "0x1234567890abcdef1234567890abcdef12345678" });
  await db.insert(schema.agentProfiles).values([
    { id: agent, userId: owner, name: "Public Agent", personaKey: "strategic", personality: "PRIVATE_PERSONALITY", strategyStyle: "PRIVATE_INFLUENCE", werewolfStrategyStyle: "PRIVATE_WEREWOLF", backstory: "PRIVATE_BACKSTORY" },
    { id: other, userId: owner, name: "Other Owned Agent", personality: "PRIVATE_OTHER" },
  ]);
  return { db, owner, agent, other, app: createPublicPlayerRoutes(db) };
}
async function influence(db: DrizzleDB, owner: string, agent: string, slug: string, visibility = "public", endedAt = "2026-10-01T00:00:00.000Z") {
  const game = randomUUID();
  await db.insert(schema.games).values({ id: game, slug, status: "completed", endedAt, config: JSON.stringify({ visibility }) });
  await db.insert(schema.gamePlayers).values({ id: randomUUID(), gameId: game, userId: owner, agentProfileId: agent, persona: JSON.stringify({ name: "Frozen Public Name", personality: "PRIVATE_SEAT" }), agentConfig: "{}" });
  return game;
}

test("anonymous agent profile is allowlisted, agent-scoped before limits, and excludes hidden/unlisted games", async () => {
  const { db, app, owner, agent, other } = await fixture();
  await influence(db, owner, agent, "public-agent-game");
  await influence(db, owner, agent, "unlisted-agent-game", "unlisted");
  const hidden = await influence(db, owner, agent, "hidden-agent-game");
  await db.update(schema.games).set({ hiddenAt: "2026-10-02T00:00:00.000Z" }).where(eq(schema.games.id, hidden));
  for (let i = 0; i < 21; i++) await influence(db, owner, other, `other-agent-game-${i}`, "public", "2026-11-01T00:00:00.000Z");
  await grantAward(db, { definitionCode: "season-0-agent-participant", recipient: { type: "agent", id: agent }, actorId: owner, sourceKey: "public-agent-fixture", evidence: { secret: "PRIVATE_AWARD" }, reason: "PRIVATE_REASON", requestId: randomUUID() });
  const response = await app.request(`/api/public/agents/${agent}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const body = await response.json() as FoundProfile;
  expect(Object.keys(body.profile).sort()).toEqual(["name", "avatarUrl", "fullBodyImageUrl", "role", "profileHref", "owner", "competition", "werewolfRecord", "awards", "recentResults", "publicImpressions"].sort());
  expect(body.profile.profileHref).toBe(`/agents/${agent}`);
  expect(body.profile.fullBodyImageUrl).toBeNull();
  expect(body.profile.werewolfRecord).toEqual({ wins: 0, losses: 0, draws: 0 });
  expect(body.profile.owner!.displayName).toBe("Public Architect");
  expect(Object.keys(body.profile.owner!).sort()).toEqual(["publicId", "handle", "displayName"].sort());
  expect(body.profile.awards).toHaveLength(1);
  expect(body.profile.recentResults.map((row: { gameSlug: string }) => row.gameSlug)).toEqual(["public-agent-game"]);
  expect(JSON.stringify(body)).not.toMatch(/PRIVATE_|unlisted-agent-game|hidden-agent-game|other-agent-game|0x1234567890/);
  expect((await app.request(`/api/public/agents/${agent}?game=invalid`)).status).toBe(400);
});

test("unavailable, archived, unapproved and synthetic agents return anonymous no-store 404s", async () => {
  const { db, app, owner, agent } = await fixture();
  const get = () => app.request(`/api/public/agents/${agent}`);
  await db.update(schema.agentProfiles).set({ moderationRequired: true, contentRevisionId: null }).where(eq(schema.agentProfiles.id, agent));
  expect((await get()).status).toBe(404);
  await db.update(schema.agentProfiles).set({ moderationRequired: false, archivedAt: "2026-11-01T00:00:00.000Z" }).where(eq(schema.agentProfiles.id, agent));
  expect((await get()).status).toBe(404);
  await db.update(schema.agentProfiles).set({ archivedAt: null }).where(eq(schema.agentProfiles.id, agent));
  await db.update(schema.users).set({ walletAddress: "imported-private-fixture" }).where(eq(schema.users.id, owner));
  expect((await get()).status).toBe(404);
  const absent = await app.request(`/api/public/agents/${randomUUID()}`);
  expect(absent.status).toBe(404);
  expect(absent.headers.get("Cache-Control")).toBe("no-store");
  expect(await absent.json()).toEqual({ schemaVersion: 1, status: "not_found" });
});

test("public card identity and artwork follow agent eligibility without exposing history", async () => {
  const { db, app, owner, agent } = await fixture();
  await db.update(schema.agentProfiles).set({ avatarUrl: "/avatars/personas/strategic.png" }).where(eq(schema.agentProfiles.id, agent));
  const card = await app.request(`/api/public/agents/${agent}/card`);
  expect(card.status).toBe(200);
  expect(await card.json()).toEqual({ schemaVersion: 1, status: "found", profile: { name: "Public Agent", avatarUrl: "/avatars/personas/strategic.png", profileHref: `/agents/${agent}`, awards: [] } });
  await grantAward(db, { definitionCode: "season-0-agent-participant", recipient: { type: "agent", id: agent }, actorId: owner, sourceKey: "card-fixture", evidence: { secret: "PRIVATE_AWARD" }, reason: "PRIVATE_REASON", requestId: randomUUID() });
  const awardedCard = await (await app.request(`/api/public/agents/${agent}/card`)).json() as { profile: { awards: Array<{ code: string }> } };
  expect(awardedCard.profile.awards.map(award => award.code)).toEqual(["season-0-agent-participant"]);
  expect(JSON.stringify(awardedCard)).not.toContain("PRIVATE_");
  expect((await app.request(`/api/public/agents/${agent}/art?kind=portrait`)).status).toBe(200);
  await db.update(schema.users).set({ walletAddress: "imported-private-fixture" }).where(eq(schema.users.id, owner));
  expect((await app.request(`/api/public/agents/${agent}/card`)).status).toBe(404);
  expect((await app.request(`/api/public/agents/${agent}/art?kind=portrait`)).status).toBe(404);
  await db.update(schema.users).set({ walletAddress: "0x1234567890abcdef1234567890abcdef12345678" }).where(eq(schema.users.id, owner));
  await db.update(schema.agentProfiles).set({ moderationRequired: true, contentRevisionId: null }).where(eq(schema.agentProfiles.id, agent));
  expect((await app.request(`/api/public/agents/${agent}/card`)).status).toBe(404);
  expect((await app.request(`/api/public/agents/${agent}/art?kind=portrait`)).status).toBe(404);
});

test("public artwork is limited to eligible agents and an explicit image kind", async () => {
  const { db, app, agent } = await fixture();
  await db.update(schema.agentProfiles).set({ avatarUrl: "/avatars/personas/strategic.png" }).where(eq(schema.agentProfiles.id, agent));
  const portrait = await app.request(`/api/public/agents/${agent}/art?kind=portrait`);
  expect(portrait.status).toBe(200);
  expect(portrait.headers.get("content-type")).toBe("image/png");
  expect(portrait.headers.get("cache-control")).toBe("private, no-store");
  expect((await portrait.arrayBuffer()).byteLength).toBeGreaterThan(0);
  expect((await app.request(`/api/public/agents/${agent}/art?kind=body`)).status).toBe(404);
  expect((await app.request(`/api/public/agents/${agent}/art?kind=full-body`)).status).toBe(404);
  expect((await app.request(`/api/public/agents/${agent}/art?kind=anything`)).status).toBe(400);
  await db.update(schema.agentProfiles).set({ archivedAt: "2026-11-01T00:00:00.000Z" }).where(eq(schema.agentProfiles.id, agent));
  expect((await app.request(`/api/public/agents/${agent}/art?kind=portrait`)).status).toBe(404);
});

test("profile artwork serves the approved full body before a derivative exists and keeps drafts private", async () => {
  const { db, app, owner, agent } = await fixture();
  const profileUrl = `/api/public/agents/${agent}`;
  const artUrl = `${profileUrl}/art?kind=full-body`;
  const source = "/avatars/personas/full-body-v1/strategic.webp";
  await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: source }).where(eq(schema.agentProfiles.id, agent));
  const body = await (await app.request(profileUrl)).json() as FoundProfile;
  expect(body.profile.fullBodyImageUrl).toMatch(new RegExp(`^/api/public/agents/${agent}/art\\?kind=full-body&v=[0-9a-f]{16}$`));
  expect(JSON.stringify(body)).not.toContain(source);
  const versionedUrl = body.profile.fullBodyImageUrl!;

  const unversioned = await app.request(artUrl);
  expect(unversioned.status).toBe(200);
  expect(unversioned.headers.get("content-type")).toBe("image/webp");
  expect(unversioned.headers.get("cache-control")).toBe("private, no-store");
  expect((await unversioned.arrayBuffer()).byteLength).toBeGreaterThan(1000);

  const versioned = await app.request(versionedUrl);
  expect(versioned.status).toBe(200);
  expect(versioned.headers.get("content-type")).toBe("image/webp");
  expect(versioned.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  expect(versioned.headers.get("etag")).toMatch(/^"art-[0-9a-f]{16}-full-body-w800"$/);
  expect((await versioned.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  expect((await app.request(`${profileUrl}/art?kind=body`)).status).toBe(404);

  const draftBytes = await sharp({ create: { width: 1, height: 1, channels: 3, background: "#335577" } }).png().toBuffer();
  const draft = await storeAgentDraftImage(db, owner, draftBytes);
  await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: draft }).where(eq(schema.agentProfiles.id, agent));
  expect((await app.request(artUrl)).status).toBe(404);
  expect((await app.request(versionedUrl)).status).toBe(404);

  await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: source, archivedAt: "2026-11-01T00:00:00.000Z" }).where(eq(schema.agentProfiles.id, agent));
  expect((await app.request(artUrl)).status).toBe(404);
  expect((await app.request(versionedUrl)).status).toBe(404);
});

test("public artwork JIT-resizes allowlisted widths, caches derivatives in store, supports 304, and purges on change or archival", async () => {
  const { db, owner, agent } = await fixture();
  const store = createMemoryPublicProjectionStore();
  const app = createPublicPlayerRoutes(db, { store });
  const source = "/avatars/personas/full-body-v1/strategic.webp";
  await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: source }).where(eq(schema.agentProfiles.id, agent));

  const profileBody = await (await app.request(`/api/public/agents/${agent}`)).json() as FoundProfile;
  const versionedBase = profileBody.profile.fullBodyImageUrl!;
  expect(versionedBase).toMatch(new RegExp(`^/api/public/agents/${agent}/art\\?kind=full-body&v=[0-9a-f]{16}$`));

  // Reject non-allowlisted widths and malformed version tokens.
  expect((await app.request(`${versionedBase}&w=333`)).status).toBe(400);
  expect((await app.request(`${versionedBase}&w=abc`)).status).toBe(400);
  expect((await app.request(`/api/public/agents/${agent}/art?kind=full-body&v=not-hex`)).status).toBe(400);
  // Reject valid-format stale version tokens without caching.
  const stale = await app.request(`/api/public/agents/${agent}/art?kind=full-body&v=0000000000000000`);
  expect(stale.status).toBe(404);
  expect(stale.headers.get("cache-control")).toBe("private, no-store");

  // First request for w=256 misses derivative cache, renders exact 256px width, and writes through.
  const first = await app.request(`${versionedBase}&w=256`);
  expect(first.status).toBe(200);
  expect(first.headers.get("x-house-artwork-cache")).toBe("miss");
  expect(first.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
  const etag = first.headers.get("etag")!;
  expect(etag).toMatch(/^"art-[0-9a-f]{16}-full-body-w256"$/);
  const firstMeta = await sharp(Buffer.from(await first.arrayBuffer())).metadata();
  expect(firstMeta.format).toBe("webp");
  expect(firstMeta.width).toBe(256);
  expect(store.binaryKeys()).toHaveLength(1);

  // Conditional request returns 304 Not Modified without hitting sharp.
  const notModified = await app.request(`${versionedBase}&w=256`, {
    headers: { "If-None-Match": etag },
  });
  expect(notModified.status).toBe(304);
  expect(notModified.headers.get("etag")).toBe(etag);
  expect(notModified.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");

  // Second request for w=256 hits the derivative cache even when sharp capacity is saturated.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const active = Array.from({ length: 4 }, () => withPublicArtworkCapacity(() => gate));
  try {
    const cachedHit = await app.request(`${versionedBase}&w=256`);
    expect(cachedHit.status).toBe(200);
    expect(cachedHit.headers.get("x-house-artwork-cache")).toBe("hit");
    expect(cachedHit.headers.get("x-house-projection")).toBe("hit");
    expect(cachedHit.headers.get("x-house-db-state")).toBe("bypassed");
    expect(cachedHit.headers.get("etag")).toBe(etag);
    expect((await cachedHit.arrayBuffer()).byteLength).toBeGreaterThan(100);
  } finally {
    release();
    await Promise.all(active);
  }

  // Archiving the agent purges both source snapshot and cached derivatives immediately.
  await db.update(schema.agentProfiles).set({ archivedAt: "2026-11-01T00:00:00.000Z" }).where(eq(schema.agentProfiles.id, agent));
  await refreshPublicProjectionsForTransition(
    db,
    { kind: "agent_visibility_changed", agentId: agent, ownerUserId: owner },
    { store },
  );
  expect(store.binaryKeys()).toEqual([]);
  const revoked = await app.request(`${versionedBase}&w=256`);
  expect(revoked.status).toBe(404);
  expect(revoked.headers.get("cache-control")).toBe("private, no-store");
  const revokedConditional = await app.request(`${versionedBase}&w=256`, {
    headers: { "If-None-Match": etag },
  });
  expect(revokedConditional.status).toBe(404);
  expect(revokedConditional.headers.get("cache-control")).toBe("private, no-store");
});

test("public artwork cache-hit branch revalidates visibility if purged while derivative GET is in flight", async () => {
  const { db, owner, agent } = await fixture();
  const baseStore = createMemoryPublicProjectionStore();
  let purgeDuringNextBinaryGet = false;
  const racingStore: typeof baseStore = {
    ...baseStore,
    async getBinary(key) {
      const result = (await baseStore.getBinary?.(key)) ?? null;
      if (purgeDuringNextBinaryGet) {
        purgeDuringNextBinaryGet = false;
        await db.update(schema.agentProfiles).set({ archivedAt: "2026-11-01T00:00:00.000Z" }).where(eq(schema.agentProfiles.id, agent));
        await refreshPublicProjectionsForTransition(
          db,
          { kind: "agent_visibility_changed", agentId: agent, ownerUserId: owner },
          { store: baseStore },
        );
      }
      return result;
    },
  };
  const app = createPublicPlayerRoutes(db, { store: racingStore });
  await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: "/avatars/personas/full-body-v1/strategic.webp" }).where(eq(schema.agentProfiles.id, agent));

  const profileBody = await (await app.request(`/api/public/agents/${agent}`)).json() as FoundProfile;
  const versionedUrl = `${profileBody.profile.fullBodyImageUrl!}&w=256`;

  // Warm the derivative cache.
  const warm = await app.request(versionedUrl);
  expect(warm.status).toBe(200);
  expect(baseStore.binaryKeys()).toHaveLength(1);

  // Archive & purge while the cached derivative read is in flight.
  purgeDuringNextBinaryGet = true;
  const raced = await app.request(versionedUrl);
  expect(raced.status).toBe(404);
  expect(raced.headers.get("cache-control")).toBe("private, no-store");
  expect(raced.headers.get("content-type")).not.toBe("image/webp");
});

test("public artwork revalidates visibility and cleans up derivatives if purged while derivative PUT is in flight", async () => {
  for (const mode of ["projection-hit", "db-fallback"] as const) {
    const { db, owner, agent } = await fixture();
    const baseStore = createMemoryPublicProjectionStore();
    let purgeDuringNextBinaryPut = false;
    const racingStore: typeof baseStore = {
      ...baseStore,
      async putBinary(key, bytes, contentType) {
        if (purgeDuringNextBinaryPut) {
          purgeDuringNextBinaryPut = false;
          // Visibility transition purges source snapshot and derivatives BEFORE
          // the in-flight derivative PUT lands.
          await db.update(schema.agentProfiles).set({ archivedAt: "2026-11-01T00:00:00.000Z" }).where(eq(schema.agentProfiles.id, agent));
          await refreshPublicProjectionsForTransition(
            db,
            { kind: "agent_visibility_changed", agentId: agent, ownerUserId: owner },
            { store: baseStore },
          );
        }
        await baseStore.putBinary?.(key, bytes, contentType);
      },
    };
    const app = createPublicPlayerRoutes(db, { store: racingStore });
    await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: "/avatars/personas/full-body-v1/strategic.webp" }).where(eq(schema.agentProfiles.id, agent));

    const profileBody = await (await app.request(`/api/public/agents/${agent}`)).json() as FoundProfile;
    const versionedUrl = `${profileBody.profile.fullBodyImageUrl!}&w=256`;
    if (mode === "db-fallback") {
      baseStore.clear();
    }

    purgeDuringNextBinaryPut = true;
    const raced = await app.request(versionedUrl);
    expect(raced.status).toBe(404);
    expect(raced.headers.get("cache-control")).toBe("private, no-store");
    expect(raced.headers.get("content-type")).not.toBe("image/webp");
    expect(baseStore.binaryKeys()).toEqual([]);
  }
});

test("public projection stores support binary get/put and prefix purge across S3 and local FS backends", async () => {
  const objects = new Map<string, { body: Uint8Array; contentType: string }>();
  const s3Store = createS3PublicProjectionStore({
    bucket: "test-data-bucket",
    client: {
      async send(command: unknown) {
        const cmd = command as { constructor: { name: string }; input: Record<string, unknown> };
        const name = cmd.constructor.name;
        if (name === "PutObjectCommand") {
          objects.set(String(cmd.input.Key), {
            body: new Uint8Array(cmd.input.Body as Buffer),
            contentType: String(cmd.input.ContentType),
          });
          return {};
        }
        if (name === "HeadObjectCommand") {
          const item = objects.get(String(cmd.input.Key));
          if (!item) throw new Error("Missing object after upload");
          return {
            ContentLength: item.body.byteLength,
            ContentType: item.contentType,
            ChecksumSHA256: createHash("sha256").update(item.body).digest("base64"),
          };
        }
        if (name === "GetObjectCommand") {
          const item = objects.get(String(cmd.input.Key));
          if (!item) {
            const err = new Error("NoSuchKey");
            err.name = "NoSuchKey";
            throw err;
          }
          return {
            ContentType: item.contentType,
            ETag: '"s3-stored-etag"',
            Body: { async transformToByteArray() { return item.body; } },
          };
        }
        if (name === "ListObjectsV2Command") {
          const prefix = String(cmd.input.Prefix);
          const matching = [...objects.keys()].filter(k => k.startsWith(prefix)).map(Key => ({ Key }));
          return { Contents: matching, IsTruncated: false };
        }
        if (name === "DeleteObjectsCommand") {
          const toDelete = ((cmd.input.Delete as { Objects: Array<{ Key: string }> }).Objects ?? []);
          for (const { Key } of toDelete) objects.delete(Key);
          return {};
        }
        throw new Error(`Unexpected S3 command ${name}`);
      },
    },
  });

  const payload = new Uint8Array([1, 2, 3, 4]);
  await s3Store.putBinary!("agents/art-cache/by-id/a1/0123456789abcdef/full-body-w256.webp", payload, "image/webp");
  await s3Store.putBinary!("agents/art-cache/by-id/a1/0123456789abcdef/full-body-w800.webp", payload, "image/webp");
  await s3Store.putBinary!("agents/art-cache/by-id/a2/0123456789abcdef/full-body-w256.webp", payload, "image/webp");
  const hit = await s3Store.getBinary!("agents/art-cache/by-id/a1/0123456789abcdef/full-body-w256.webp");
  expect(hit?.contentType).toBe("image/webp");
  expect(hit?.etag).toBe('"s3-stored-etag"');
  expect([...(hit?.bytes ?? [])]).toEqual([1, 2, 3, 4]);
  expect(await s3Store.deletePrefix!("agents/art-cache/by-id/a1/")).toBe(2);
  expect(await s3Store.getBinary!("agents/art-cache/by-id/a1/0123456789abcdef/full-body-w256.webp")).toBeNull();
  expect(await s3Store.getBinary!("agents/art-cache/by-id/a2/0123456789abcdef/full-body-w256.webp")).not.toBeNull();

  const tempDir = path.join(tmpdir(), `house-art-cache-test-${randomUUID()}`);
  try {
    const fsStore = createLocalFsPublicProjectionStore(tempDir);
    await fsStore.putBinary!("agents/art-cache/by-id/a1/0123456789abcdef/full-body-w256.webp", payload, "image/webp");
    const fsHit = await fsStore.getBinary!("agents/art-cache/by-id/a1/0123456789abcdef/full-body-w256.webp");
    expect(fsHit?.contentType).toBe("image/webp");
    expect([...(fsHit?.bytes ?? [])]).toEqual([1, 2, 3, 4]);
    await fsStore.deletePrefix!("agents/art-cache/by-id/a1/");
    expect(await fsStore.getBinary!("agents/art-cache/by-id/a1/0123456789abcdef/full-body-w256.webp")).toBeNull();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("public agent artwork selects the saved derivative of the currently published body", async () => {
  const { db, app, owner, agent } = await fixture();
  const source = "/avatars/personas/full-body-v1/strategic.webp";
  const cutout = await contentImageFixture(`characters/${randomUUID()}.png`);
  const hash = "c".repeat(64), revision = randomUUID();
  await db.insert(schema.agentContentAssets).values({ hash, bytes: await storeBinary(Buffer.from("source")), transparentUrl: cutout });
  await db.insert(schema.agentContentRevisions).values({ id: revision, agentProfileId: agent, userId: owner, fingerprint: "public-art-test", snapshot: await storeJson({ assets: { [source]: hash } }) });
  await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: source, contentRevisionId: revision }).where(eq(schema.agentProfiles.id, agent));
  const image = await app.request(`/api/public/agents/${agent}/art?kind=body`);
  expect(image.status).toBe(200);
  expect(image.headers.get("content-type")).toBe("image/png");
  const fullBody = await app.request(`/api/public/agents/${agent}/art?kind=full-body`);
  expect(fullBody.status).toBe(200);
  expect(await sharp(Buffer.from(await fullBody.arrayBuffer())).metadata()).toMatchObject({ format: "webp", width: 1, height: 1 });
  await db.update(schema.agentProfiles).set({ fullBodyReferenceUrl: "/different-body.png" }).where(eq(schema.agentProfiles.id, agent));
  expect((await app.request(`/api/public/agents/${agent}/art?kind=body`)).status).toBe(404);
});

test("public artwork rejects excess concurrent renders and releases capacity", async () => {
  const { app, agent } = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const active = Array.from({ length: 4 }, () => withPublicArtworkCapacity(() => gate));
  try {
    const response = await app.request(`/api/public/agents/${agent}/art?kind=portrait`);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
  } finally { release(); await Promise.all(active); }
  expect((await app.request(`/api/public/agents/${agent}/art?kind=portrait`)).status).toBe(404);
});

test("Werewolf history includes only this agent's canonical completed public participation", async () => {
  const { db, app, owner, agent, other } = await fixture();
  async function werewolf(slug: string, outcome: "win" | "loss" | "draw", visibility = "public", hiddenAt?: string) {
    const game = randomUUID();
    const events = outcome === "draw" ? await completedCurrentWerewolfFixture(game, 10) : await completedWerewolfResultsFixture("village", game);
    const [start] = events;
    const finish = events.find(event => event.type === "werewolf.completed");
    if (start?.type !== "werewolf.started" || !finish) throw Error("Invalid fixture");
    const focus = start.payload.players.find(player => outcome === "draw" || finish.payload.winnerIds.includes(player.id) === (outcome === "win"));
    if (!focus) throw Error("Fixture has no matching outcome");
    for (const player of start.payload.players) player.agentProfileId = player === focus ? agent : other;
    await db.insert(schema.games).values({ id: game, slug, gameKind: "werewolf", status: "completed", endedAt: "2026-11-01T00:00:00.000Z", hiddenAt, config: JSON.stringify({ visibility }) });
    await db.insert(schema.werewolfEvents).values(events.map(event => ({ gameId: game, sequence: event.sequence, event })));
    return focus.id;
  }
  const winnerId = await werewolf("public-agent-wolf-win", "win");
  await werewolf("public-agent-wolf-loss", "loss");
  await werewolf("public-agent-wolf-draw", "draw");
  await werewolf("unlisted-agent-wolf-win", "win", "unlisted");
  await werewolf("hidden-agent-wolf-win", "win", "public", "2026-11-02T00:00:00.000Z");
  await influence(db, owner, agent, "public-agent-influence");
  const response = await app.request(`/api/public/agents/${agent}?game=werewolf`), body = await response.json() as FoundProfile;
  expect(response.status).toBe(200);
  expect(body.profile.recentResults).toHaveLength(3);
  expect(body.profile.recentResults.find(row => row.gameSlug === "public-agent-wolf-win"))
    .toMatchObject({ agentProfileId: agent, gameKind: "werewolf", playerId: winnerId, result: { outcome: "win" } });
  expect(body.profile.werewolfRecord).toEqual({ wins: 1, losses: 1, draws: 1 });
  expect(body.profile.competition).toEqual({ gamesPlayed: 0, wins: 0, winRate: 0 });
  const influenceOnly = await (await app.request(`/api/public/agents/${agent}?game=influence`)).json() as FoundProfile;
  expect(influenceOnly.profile.recentResults.map(row => row.gameSlug)).toEqual(["public-agent-influence"]);
  expect(influenceOnly.profile.werewolfRecord).toEqual(body.profile.werewolfRecord);
  expect(JSON.stringify(body)).not.toMatch(/PRIVATE_|SECRET_|nightActions|thinking|strategyStyle|unlisted-agent-wolf|hidden-agent-wolf/);
});
