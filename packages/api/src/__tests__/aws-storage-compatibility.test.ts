import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { S3Client } from "@aws-sdk/client-s3";
import { objectStorageBucket, objectStorageClientConfig, objectStorageProvider, privateEvidenceReadBucket, publicDeliveryBaseUrl } from "../lib/object-storage-config.js";
import { generateConstrainedPublicUpload, generatePresignedUpload, getStorageBackend, getStorageStatus, normalizeUploadedAvatarUrl, ownedPublicAvatarStorageKey, publicObjectUrlForKey, resolveOptionalPublicObjectDeliveryUrl, resolvePublicObjectDeliveryUrl } from "../lib/storage.js";
import { S3PrivateTraceStorageAdapter, getPrivateTraceBucket, getPrivateTraceStorageProvider } from "../services/private-trace-storage.js";
import { assertPrivateContentStoragePointer } from "../services/game-evidence.js";
import { renderDownload, renderUpload } from "../services/render-object-storage.js";
import { eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import { setupTestDB, acceptTestAgent } from "./test-utils.js";
import { insertGame, insertOwner } from "./durable-run-test-utils.js";
import { writePrivateDecisionTrace } from "../services/private-trace-writer.js";
import { PrivateTraceReadModel } from "../services/private-trace-read-model.js";
import { createOwnedAgentProfile, getOwnedAgent, listOwnedAgents, updateOwnedAgent } from "../services/agent-profile-management.js";
import { headPositionFixture } from "./content-image-fixture.js";
import { randomUUID } from "node:crypto";
import { getPublicPostgameMedia, type PostgameMediaArtifactMetadata } from "../services/postgame-media.js";
import { readEpisodePresentations } from "../services/episode-presentation.js";
import { readVisualProfileImage } from "../services/visual-game-assets.js";
import { ProductionGameMcpJsonRpcServer } from "../game-mcp/server.js";
import { resolveMcpAppAssetOrigins } from "../game-mcp/app-resource.js";
import { storeJson } from "../services/payload-storage.js";
import {
  createMemoryPublicProjectionStore,
  flushPendingPublicProjectionRefreshes,
  setPublicProjectionStoreForTests,
} from "../services/public-read-projections.js";

const envKeys = [
  "HOUSE_OBJECT_STORAGE_PROVIDER", "HOUSE_OBJECT_STORAGE_REGION", "HOUSE_LOCAL_OBJECT_STORAGE",
  "HOUSE_PUBLIC_BUCKET", "HOUSE_DATA_BUCKET", "HOUSE_EVIDENCE_BUCKET", "HOUSE_PUBLIC_BASE_URL",
  "HOUSE_OBJECT_STORAGE_ACCESS_KEY", "HOUSE_OBJECT_STORAGE_SECRET_KEY", "HOUSE_OBJECT_STORAGE_SESSION_TOKEN",
  "HOUSE_LEGACY_PRIVATE_BUCKET", "HOUSE_LEGACY_PUBLIC_BASE_URLS", "INFLUENCE_STORAGE_BACKEND",
  "LINODE_OBJ_BUCKET", "LINODE_OBJ_ENDPOINT", "LINODE_PRIVATE_CONTENT_BUCKET",
];
let previous: Record<string, string | undefined>;
beforeEach(() => {
  // Synthetic AWS credentials configure URL signing. Keep incidental profile refreshes local.
  setPublicProjectionStoreForTests(createMemoryPublicProjectionStore());
  previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  Object.assign(process.env, { HOUSE_OBJECT_STORAGE_PROVIDER: "aws", HOUSE_OBJECT_STORAGE_REGION: "us-west-1",
    HOUSE_PUBLIC_BUCKET: "house-test-public", HOUSE_DATA_BUCKET: "house-test-data", HOUSE_EVIDENCE_BUCKET: "house-test-evidence",
    HOUSE_PUBLIC_BASE_URL: "https://assets.thehouse.game", HOUSE_OBJECT_STORAGE_ACCESS_KEY: "synthetic-access",
    HOUSE_OBJECT_STORAGE_SECRET_KEY: "synthetic-secret", HOUSE_OBJECT_STORAGE_SESSION_TOKEN: "synthetic-session",
    HOUSE_LEGACY_PRIVATE_BUCKET: "influence-transcript-events-stg",
    HOUSE_LEGACY_PUBLIC_BASE_URLS: "https://influence-assets-stg.us-iad-10.linodeobjects.com,https://us-iad-10.linodeobjects.com/influence-assets-stg" });
});
afterEach(async () => {
  await flushPendingPublicProjectionRefreshes();
  setPublicProjectionStoreForTests(null);
  for (const key of envKeys) {
    if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
  }
});

describe("AWS object storage compatibility", () => {
  test("MCP reads and unchanged edits use AWS delivery while preserving historical image identities", async () => {
    const db = await setupTestDB();
    const userId = "storage-roundtrip-owner";
    await db.insert(schema.users).values({ id: userId });
    const old = "https://influence-assets-stg.us-iad-10.linodeobjects.com/characters/fixture.png";
    const delivered = "https://assets.thehouse.game/characters/fixture.png";
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII=", "base64");
    const fetchImage = spyOn(globalThis, "fetch").mockImplementation(Object.assign(
      async () => new Response(png, { status: 200 }), { preconnect: globalThis.fetch.preconnect },
    ));
    try {
      process.env.HOUSE_OBJECT_STORAGE_PROVIDER = "linode";
      process.env.LINODE_OBJ_BUCKET = "influence-assets-stg";
      process.env.LINODE_OBJ_ENDPOINT = "https://us-iad-10.linodeobjects.com";
      const head = await headPositionFixture(old);
      const crop = { sourceUrl: old, x: 0, y: 0, width: 1, height: 1 };
      const created = await createOwnedAgentProfile(db, { userId, publicBaseUrl: "http://localhost" }, {
        name: "Storage Roundtrip", personality: "Observant", avatarUrl: old, fullBodyReferenceUrl: old,
        headPosition: head, portraitCrop: crop, creationRequestId: randomUUID(),
      });
      await acceptTestAgent(db, created.profile.id);
      process.env.HOUSE_OBJECT_STORAGE_PROVIDER = "aws";
      const read = await getOwnedAgent(db, { userId, agentId: created.profile.id });
      expect(read.agent).toMatchObject({ avatarUrl: delivered, fullBodyReferenceUrl: delivered, headPosition: { sourceUrl: delivered } });
      expect(read.ownerContent?.published).toMatchObject({ avatarUrl: delivered, fullBodyReferenceUrl: delivered, headPosition: { sourceUrl: delivered }, portraitCrop: { sourceUrl: delivered } });
      expect(read.ownerContent?.submitted?.content).toMatchObject({ avatarUrl: delivered, fullBodyReferenceUrl: delivered, headPosition: { sourceUrl: delivered }, portraitCrop: { sourceUrl: delivered } });
      const updated = await updateOwnedAgent(db, { userId, publicBaseUrl: "http://localhost" }, {
        agentId: created.profile.id, avatarUrl: delivered, fullBodyReferenceUrl: delivered,
        headPosition: read.agent.headPosition, portraitCrop: read.ownerContent!.published!.portraitCrop,
        submissionId: randomUUID(), expectedContentRevisionId: read.agent.latestContentRevisionId,
      });
      expect(updated.agent.latestContentRevisionId).toBe(read.agent.latestContentRevisionId);
      await expect(updateOwnedAgent(db, { userId, publicBaseUrl: "http://localhost" }, {
        agentId: created.profile.id, fullBodyReferenceUrl: delivered,
        headPosition: { ...read.agent.headPosition!, sourceUrl: "https://assets.thehouse.game/characters/other.png" },
      })).rejects.toThrow("different image");
      const [stored] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, created.profile.id));
      expect(stored).toMatchObject({ avatarUrl: old, fullBodyReferenceUrl: old, headPosition: { sourceUrl: old }, portraitCrop: { sourceUrl: old } });
      expect(fetchImage.mock.calls.some(([url]) => String(url) === delivered)).toBe(true);
    } finally { fetchImage.mockRestore(); }
  });
  test("rejects a local public backend when AWS is the selected provider", async () => {
    process.env.INFLUENCE_STORAGE_BACKEND = "LoCaL";
    expect(() => getStorageBackend()).toThrow("AWS");
    expect(() => objectStorageProvider()).toThrow("AWS");
    expect(() => objectStorageClientConfig("evidence")).toThrow("AWS");
    expect(() => getPrivateTraceStorageProvider()).toThrow("AWS");
    expect(() => getPrivateTraceBucket()).toThrow("AWS");
    await expect(generatePresignedUpload("pfp/fixture.png", "image/png")).rejects.toThrow("AWS");
    await expect(renderUpload("renders/fixture.mp4", 3, "a".repeat(64))).rejects.toThrow("AWS");
  });

  test("preserves intentional disabled and legacy local selections while rejecting unknown providers", () => {
    process.env.INFLUENCE_STORAGE_BACKEND = "disabled";
    expect(getStorageBackend()).toBe("disabled");
    expect(objectStorageProvider()).toBe("aws_s3");
    process.env.HOUSE_OBJECT_STORAGE_PROVIDER = "linode";
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    expect(getStorageBackend()).toBe("local");
    process.env.HOUSE_OBJECT_STORAGE_PROVIDER = "unknown";
    expect(() => getStorageBackend()).toThrow("HOUSE_OBJECT_STORAGE_PROVIDER");
  });

  test("explicit AWS mode separates buckets and refuses incomplete configuration", () => {
    expect(objectStorageProvider()).toBe("aws_s3");
    expect(objectStorageBucket("public")).toBe("house-test-public");
    expect(objectStorageBucket("data")).toBe("house-test-data");
    expect(getPrivateTraceBucket()).toBe("house-test-evidence");
    expect(getPrivateTraceStorageProvider()).toBe("aws_s3");
    expect(getStorageBackend()).toBe("s3");
    expect(getStorageStatus().missingS3Env).toEqual([]);
    process.env.HOUSE_DATA_BUCKET = "house-test-public";
    expect(() => objectStorageBucket("data")).toThrow("distinct");
    expect(getStorageBackend()).toBe("disabled");
  });

  test("credentials support sessions or SDK role chain without mixing partial keys", () => {
    expect(objectStorageClientConfig("data").credentials).toEqual({ accessKeyId: "synthetic-access", secretAccessKey: "synthetic-secret", sessionToken: "synthetic-session" });
    delete process.env.HOUSE_OBJECT_STORAGE_SECRET_KEY;
    expect(() => objectStorageClientConfig("data")).toThrow("Incomplete");
    delete process.env.HOUSE_OBJECT_STORAGE_ACCESS_KEY;
    delete process.env.HOUSE_OBJECT_STORAGE_SESSION_TOKEN;
    expect(objectStorageClientConfig("data").credentials).toBeUndefined();
  });

  test("presigned AWS uploads omit ACL and use the configured signing region", async () => {
    const upload = await generatePresignedUpload("pfp/synthetic image.png", "image/png");
    const signed = new URL(upload.uploadUrl);
    expect(signed.hostname).toBe("house-test-public.s3.us-west-1.amazonaws.com");
    expect(signed.searchParams.get("X-Amz-Credential")).toContain("/us-west-1/s3/aws4_request");
    expect(signed.searchParams.get("X-Amz-Security-Token")).toBe("synthetic-session");
    expect(upload.uploadUrl).not.toContain("public-read");
    expect(upload.publicUrl).toBe("https://assets.thehouse.game/pfp/synthetic%20image.png");
    const constrained = await generateConstrainedPublicUpload({ key: "postgame-media/fixture/video.mp4", contentType: "video/mp4", byteLength: 3, sha256: "a".repeat(64), targetId: "synthetic-target" });
    expect(constrained.uploadHeaders["x-amz-acl"]).toBeUndefined();
    expect(constrained.uploadHeaders["if-none-match"]).toBe("*");
    const constrainedUrl = new URL(constrained.uploadUrl);
    expect(constrainedUrl.searchParams.get("X-Amz-SignedHeaders")).toContain("x-amz-checksum-sha256");
    expect(constrainedUrl.searchParams.get("X-Amz-SignedHeaders")).not.toContain("x-amz-acl");
    expect(constrainedUrl.searchParams.has("x-amz-checksum-sha256")).toBe(false);
  });

  test("public legacy URLs resolve only through exact configured bases", () => {
    for (const old of ["https://influence-assets-stg.us-iad-10.linodeobjects.com/pfp/fixture.png", "https://us-iad-10.linodeobjects.com/influence-assets-stg/pfp/fixture.png", "https://assets.thehouse.game/pfp/fixture.png"]) {
      expect(ownedPublicAvatarStorageKey(old)).toBe("pfp/fixture.png");
      expect(normalizeUploadedAvatarUrl(old)).toBe("https://assets.thehouse.game/pfp/fixture.png");
    }
    for (const unrelated of ["https://influence-assets-prd.us-iad-10.linodeobjects.com/pfp/fixture.png", "https://assets.thehouse.game.evil.test/pfp/fixture.png", "https://user:pass@assets.thehouse.game/pfp/fixture.png", "https://assets.thehouse.game/pfp/%2e%2e%2fsecret", "https://us-iad-10.linodeobjects.com/influence-assets-stg-extra/pfp/fixture.png"]) {
      expect(ownedPublicAvatarStorageKey(unrelated)).toBeNull();
    }
    expect(publicObjectUrlForKey("characters/fixture #1.png")).toBe("https://assets.thehouse.game/characters/fixture%20%231.png");
    const external = "https://external.example.test/private?X-Amz-Signature=fixture";
    expect(resolvePublicObjectDeliveryUrl(external)).toBe(external);
    expect(resolvePublicObjectDeliveryUrl(null)).toBeNull();
    expect(resolvePublicObjectDeliveryUrl("https://influence-assets-stg.us-iad-10.linodeobjects.com/postgame-media/fixture.mp4?view=preview&X-Amz-Signature=expired#t=1")).toBe("https://assets.thehouse.game/postgame-media/fixture.mp4?view=preview#t=1");
    expect(() => resolvePublicObjectDeliveryUrl("https://influence-assets-stg.us-iad-10.linodeobjects.com/pfp/fixture.png?versionId=retained-source-version")).toThrow("retained-version mapping");
  });

  test("stable delivery origin cannot contain credentials, a path or insecure protocol", () => {
    for (const value of ["http://assets.thehouse.game", "https://assets.thehouse.game/path", "https://user@assets.thehouse.game"]) {
      process.env.HOUSE_PUBLIC_BASE_URL = value;
      expect(() => publicDeliveryBaseUrl()).toThrow();
    }
  });

  test("private historical bucket aliases preserve keys without exposing other buckets", () => {
    expect(privateEvidenceReadBucket("influence-transcript-events-stg", "content/fixture/trace.json")).toBe("house-test-evidence");
    expect(privateEvidenceReadBucket("house-test-evidence", "content/fixture/trace.json")).toBe("house-test-evidence");
    expect(() => privateEvidenceReadBucket("influence-transcript-events-prd", "content/fixture/trace.json")).toThrow();
    expect(() => privateEvidenceReadBucket("house-test-evidence", "payloads/v1/private")).toThrow();
    expect(() => privateEvidenceReadBucket("house-test-evidence", "content/../private")).toThrow();
    expect(() => assertPrivateContentStoragePointer({ provider: "aws_s3", bucket: "house-test-evidence", key: "content/fixture/trace.json" })).not.toThrow();
    expect(() => assertPrivateContentStoragePointer({ provider: "aws_s3", bucket: "house-test-public", key: "content/fixture/trace.json" })).toThrow();
  });

  test("actual evidence adapter reads a legacy row from the new private bucket", async () => {
    const client = new S3Client({ region: "us-west-1" });
    const send = spyOn(client as unknown as { send: (command: { input: unknown }) => Promise<unknown> }, "send").mockResolvedValue({ Body: { transformToByteArray: async () => new Uint8Array([1, 2]) }, ContentLength: 2 });
    try {
      const adapter = new S3PrivateTraceStorageAdapter(client);
      const bytes = await adapter.getObject({ bucket: "influence-transcript-events-stg", key: "content/fixture/trace.json" });
      expect(bytes.bodyBytes).toEqual(new Uint8Array([1, 2]));
      expect(send.mock.calls[0]?.[0].input).toMatchObject({ Bucket: "house-test-evidence", Key: "content/fixture/trace.json" });
      await expect(adapter.putObject({ bucket: "influence-transcript-events-stg", key: "content/fixture/trace.json", body: "{}", contentType: "application/json" })).rejects.toThrow("current configured bucket");
    } finally { send.mockRestore(); client.destroy(); }
  });

  test("Studio grants use the data bucket and preserve checksum/conditional headers", async () => {
    const upload = await renderUpload("renders/fixture/recording.webm", 3, "b".repeat(64));
    const download = await renderDownload("renders/fixture/recording.webm");
    expect(new URL(upload.url).hostname).toBe("house-test-data.s3.us-west-1.amazonaws.com");
    expect(new URL(download).hostname).toBe("house-test-data.s3.us-west-1.amazonaws.com");
    expect(upload.headers["If-None-Match"]).toBe("*");
    expect(upload.url).not.toContain("public-read");
  });

  test("visual image fetches use the AWS alias while preserving legacy delivery", async () => {
    const old = "https://influence-assets-stg.us-iad-10.linodeobjects.com/pfp/fixture.png";
    const fetcher = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => new Response(new Uint8Array([1, 2, 3])), { preconnect: () => {} }));
    try {
      expect(await readVisualProfileImage(old, { name: "Synthetic", personaKey: "" })).toEqual(Buffer.from([1, 2, 3]));
      expect(fetcher.mock.calls[0]?.[0]).toBe("https://assets.thehouse.game/pfp/fixture.png");
      process.env.HOUSE_OBJECT_STORAGE_PROVIDER = "linode";
      process.env.LINODE_OBJ_BUCKET = "influence-assets-stg";
      process.env.LINODE_OBJ_ENDPOINT = "https://us-iad-10.linodeobjects.com";
      await readVisualProfileImage(old, { name: "Synthetic", personaKey: "" });
      expect(fetcher.mock.calls[1]?.[0]).toBe(old);
      await expect(readVisualProfileImage("https://external.example.test/image.png", { name: "Synthetic", personaKey: "" })).rejects.toThrow("application image storage");
      expect(fetcher).toHaveBeenCalledTimes(2);
    } finally { fetcher.mockRestore(); }
  });

  test("AWS evidence writes and historical reads retain canonical manifests and hashes", async () => {
    const db = await setupTestDB();
    const gameId = await insertGame(db);
    const ownerEpoch = await insertOwner(db, gameId);
    const objects = new Map<string, Uint8Array>();
    const client = new S3Client({ region: "us-west-1" });
    const send = spyOn(client as unknown as { send: (command: { input: Record<string, unknown> }) => Promise<unknown> }, "send").mockImplementation(async ({ input }) => {
      expect(input.Bucket).toBe("house-test-evidence");
      const key = String(input.Key);
      if (typeof input.Body === "string") objects.set(key, new TextEncoder().encode(input.Body));
      const bytes = objects.get(key);
      if (!bytes) throw new Error("Missing synthetic object");
      return { ETag: "synthetic", ContentLength: bytes.length, ContentType: "application/json", Body: { transformToByteArray: async () => bytes } };
    });
    try {
      const adapter = new S3PrivateTraceStorageAdapter(client);
      const result = await writePrivateDecisionTrace(db, { gameId, ownerEpoch, trace: {
        version: 2, gameId, ownerEpoch, action: "vote", actor: { id: "synthetic-actor", name: "Synthetic", role: "player" },
        createdAt: "2026-11-03T00:00:00Z", model: { name: "synthetic" },
        prompt: { messages: [{ role: "user", content: "synthetic private evidence" }] }, response: { raw: { answer: "synthetic" } },
      } }, { storage: adapter });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      const predicate = eq(schema.gameEvidenceManifests.id, result.manifestId);
      const [written] = await db.select().from(schema.gameEvidenceManifests).where(predicate);
      expect(written).toMatchObject({ storageProvider: "aws_s3", storageBucket: "house-test-evidence" });
      const reader = new PrivateTraceReadModel(db, () => adapter);
      const current = await reader.readContent(result.manifestId);
      expect(current.ok).toBe(true);
      // Simulate an already-copied historical locator; the bytes stay in AWS.
      await db.update(schema.gameEvidenceManifests).set({ storageProvider: "linode_object_storage", storageBucket: "influence-transcript-events-stg" }).where(predicate);
      const [historical] = await db.select().from(schema.gameEvidenceManifests).where(predicate);
      expect((await reader.readContent(result.manifestId))).toEqual(current);
      const [afterRead] = await db.select().from(schema.gameEvidenceManifests).where(predicate);
      expect(afterRead).toEqual(historical);
      expect(afterRead?.metadata).toEqual(written?.metadata);
      const denied = await reader.readContent(result.manifestId, { accessor: { roles: [] } });
      expect(denied).toMatchObject({ ok: false, status: "denied" });
    } finally { send.mockRestore(); client.destroy(); }
  });

  test("public read models resolve old URLs without rewriting stored records", async () => {
    const db = await setupTestDB();
    const old = "https://influence-assets-stg.us-iad-10.linodeobjects.com";
    await db.insert(schema.users).values({ id: "storage-fixture-owner" });
    const profile = { id: "storage-fixture-profile", userId: "storage-fixture-owner", name: "Storage Fixture", personality: "Synthetic", avatarUrl: `${old}/pfp/fixture.png`, fullBodyReferenceUrl: `${old}/characters/fixture.png` };
    await db.insert(schema.agentProfiles).values(profile);
    const agents = await listOwnedAgents(db, { userId: profile.userId });
    expect(agents.agents[0]).toMatchObject({ avatarUrl: "https://assets.thehouse.game/pfp/fixture.png", fullBodyReferenceUrl: "https://assets.thehouse.game/characters/fixture.png" });
    const [storedProfile] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, profile.id));
    expect(storedProfile).toMatchObject(profile);
    const gameId = await insertGame(db, { status: "completed" });
    const artifact = (name: string, contentType: string) => ({ publicUrl: `${old}/postgame-media/fixture/${name}`, objectKey: `postgame-media/fixture/${name}`, contentType, byteLength: 123, sha256: "sha256:" + "a".repeat(64) });
    const artifacts: PostgameMediaArtifactMetadata = {
      preview: { title: "Synthetic", description: "Fixture" },
      video: { ...artifact("video.mp4", "video/mp4"), width: 1920, height: 1080 },
      poster: { ...artifact("poster.png", "image/png"), altText: "Synthetic" },
      captions: { ...artifact("captions.vtt", "text/vtt"), language: "en", label: "English" },
      manifest: artifact("manifest.json", "application/json"), storage: { provider: "s3", bucket: "influence-assets-stg" },
    };
    await db.insert(schema.gamePostgameMedia).values({ gameId, mediaType: "house_highlights_trailer", status: "ready", currentReadyRenderVersion: 1, currentReadyDurationMs: 1000, currentReadyArtifactMetadata: artifacts, currentReadyPublishedAt: "2026-11-03T00:00:00Z" });
    const ready = await getPublicPostgameMedia(db, gameId);
    expect(ready.status).toBe("ready");
    if (ready.status !== "ready") throw new Error("Expected fixture media");
    for (const item of [ready.video, ready.poster, ready.captions, ready.manifest]) expect(item.url).toStartWith("https://assets.thehouse.game/postgame-media/fixture/");
    const [storedMedia] = await db.select().from(schema.gamePostgameMedia).where(eq(schema.gamePostgameMedia.gameId, gameId));
    expect(storedMedia?.currentReadyArtifactMetadata).toEqual(artifacts);

    // Episode presentations and MCP responses resolve legacy Linode URLs without mutating stored rows.
    const cropKey = `pfp/crops/${"a".repeat(64)}.webp`;
    const legacyCrop = `${old}/${cropKey}`;
    const expectedCrop = `https://assets.thehouse.game/${cropKey}`;
    await db.insert(schema.gamePlayers).values([
      {
        id: "storage-fixture-seat",
        gameId,
        agentProfileId: profile.id,
        agentConfig: JSON.stringify({ model: "synthetic" }),
        persona: JSON.stringify({ name: "Storage Fixture", avatarUrl: legacyCrop, personaKey: "strategic" }),
      },
      {
        id: "storage-fixture-versioned-seat",
        gameId,
        agentConfig: JSON.stringify({ model: "synthetic" }),
        persona: JSON.stringify({ name: "Versioned Legacy", avatarUrl: `${legacyCrop}?versionId=retained-v1`, personaKey: "observer" }),
      },
    ]);
    const [gameRow] = await db.select().from(schema.games).where(eq(schema.games.id, gameId));
    const episode = (await readEpisodePresentations(db, [gameRow!])).get(gameId);
    expect(episode?.cast.find(member => member.id === "storage-fixture-seat")?.avatarUrl).toBe(expectedCrop);
    expect(episode?.cast.find(member => member.id === "storage-fixture-versioned-seat")?.avatarUrl).toBeNull();
    expect(resolveOptionalPublicObjectDeliveryUrl(`${legacyCrop}?partNumber=1`)).toBeNull();
    expect(resolveMcpAppAssetOrigins()).toContain("https://assets.thehouse.game");

    const requestId = "11111111-1111-4111-8111-111111111111";
    const versionedRequestId = "22222222-2222-4222-8222-222222222222";
    const jobResult = {
      requestId,
      fullBodyReferenceUrl: `${old}/characters/fixture.png`,
      avatarUrl: legacyCrop,
      portraitCrop: { sourceUrl: `${old}/characters/fixture.png`, x: 0.2, y: 0.1, width: 0.5, height: 0.5 },
      headSuggestion: { sourceUrl: `${old}/characters/fixture.png`, sourceHash: "a".repeat(64), sourceWidth: 1024, sourceHeight: 1536, rect: { x: 0.3, y: 0.1, width: 0.2, height: 0.15 } },
    };
    const versionedJobResult = {
      requestId: versionedRequestId,
      fullBodyReferenceUrl: `${old}/characters/fixture.png?partNumber=1`,
      avatarUrl: `${legacyCrop}?versionId=retained-v1`,
      portraitCrop: { sourceUrl: `${old}/characters/fixture.png?versionId=retained-v1`, x: 0.2, y: 0.1, width: 0.5, height: 0.5 },
      headSuggestion: { sourceUrl: `${old}/characters/fixture.png?partNumber=1`, sourceHash: "a".repeat(64), sourceWidth: 1024, sourceHeight: 1536, rect: { x: 0.3, y: 0.1, width: 0.2, height: 0.15 } },
    };
    await db.insert(schema.characterReferenceJobs).values([
      {
        id: requestId,
        userId: profile.userId,
        agentId: profile.id,
        status: "ready",
        stage: "ready",
        requestHash: "sha256:" + "b".repeat(64),
        input: await storeJson({ operation: "edit", name: "Storage Fixture" }),
        result: await storeJson(jobResult),
      },
      {
        id: versionedRequestId,
        userId: profile.userId,
        agentId: profile.id,
        status: "ready",
        stage: "ready",
        requestHash: "sha256:" + "c".repeat(64),
        input: await storeJson({ operation: "edit", name: "Versioned Legacy" }),
        result: await storeJson(versionedJobResult),
      },
    ]);
    const readModel = {
      readPlayerProfile: async () => ({
        schemaVersion: 1 as const,
        status: "found" as const,
        profile: {
          identity: { publicId: "pub-1", handle: "owner", displayName: "Owner" },
          currentSeason: null,
          career: { rating: 1500, peakRating: 1500, gamesPlayed: 0, wins: 0, winRate: 0 },
          werewolfRecord: { wins: 0, losses: 0, draws: 0 },
          recentResults: [],
          agents: [
            { name: "Storage Fixture", avatarUrl: legacyCrop, fullBodyImageUrl: null, role: null, competition: { gamesPlayed: 0, wins: 0, winRate: 0 }, werewolfRecord: { wins: 0, losses: 0, draws: 0 }, awards: [], profileHref: `/agents/${profile.id}` },
            { name: "Versioned Legacy", avatarUrl: `${legacyCrop}?versionId=retained-v1`, fullBodyImageUrl: null, role: null, competition: { gamesPlayed: 0, wins: 0, winRate: 0 }, werewolfRecord: { wins: 0, losses: 0, draws: 0 }, awards: [], profileHref: `/agents/${profile.id}` },
          ],
          awards: [],
        },
      }),
    };
    const scopes = ["games:read", "agents:read"] as const;
    const mcp = new ProductionGameMcpJsonRpcServer(
      readModel as unknown as ConstructorParameters<typeof ProductionGameMcpJsonRpcServer>[0],
      db,
      async () => ({ clientScopes: [...scopes], hasProducerRole: false }),
    );
    const auth: Parameters<ProductionGameMcpJsonRpcServer["handle"]>[1] = {
      userId: profile.userId,
      clientId: "test-client",
      resource: "https://thehouse.game/api/mcp/games",
      authProfile: "subject",
      expiresAt: Date.now() + 60_000,
      scope: scopes.join(" "),
      scopes: [...scopes],
    };
    const artworkResp = await mcp.handle(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_agent_artwork", arguments: { requestId } } },
      auth,
    );
    const artworkStructured = (artworkResp?.result as { structuredContent: { result: typeof jobResult } }).structuredContent.result;
    expect(artworkStructured.avatarUrl).toBe(expectedCrop);
    expect(artworkStructured.fullBodyReferenceUrl).toBe("https://assets.thehouse.game/characters/fixture.png");
    expect(artworkStructured.portraitCrop.sourceUrl).toBe("https://assets.thehouse.game/characters/fixture.png");
    expect(artworkStructured.headSuggestion.sourceUrl).toBe("https://assets.thehouse.game/characters/fixture.png");

    const versionedArtworkResp = await mcp.handle(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read_agent_artwork", arguments: { requestId: versionedRequestId } } },
      auth,
    );
    const versionedArtwork = (versionedArtworkResp?.result as { structuredContent: { result: { avatarUrl: string | null; fullBodyReferenceUrl: string | null; portraitCrop: unknown; headSuggestion: unknown } } }).structuredContent.result;
    expect(versionedArtwork.avatarUrl).toBeNull();
    expect(versionedArtwork.fullBodyReferenceUrl).toBeNull();
    expect(versionedArtwork.portraitCrop).toBeNull();
    expect(versionedArtwork.headSuggestion).toBeNull();

    const profileResp = await mcp.handle(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_player_profile", arguments: { identifier: "owner" } } },
      auth,
    );
    const profileStructured = (profileResp?.result as { structuredContent: { profile: { agents: Array<{ avatarUrl: string | null }> } } }).structuredContent;
    expect(profileStructured.profile.agents[0]?.avatarUrl).toBe(expectedCrop);
    expect(profileStructured.profile.agents[1]?.avatarUrl).toBeNull();
  });
});
