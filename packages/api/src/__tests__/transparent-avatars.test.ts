import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { payloadHash, storeBinary, storeJson } from "../services/payload-storage.js";
import { contentSnapshot } from "../services/agent-content-submissions.js";
import { hasCharacterTransparency } from "../services/character-transparency.js";
import { isSavedCharacterArt, publishCharacterArtBytes } from "../services/character-art-save.js";
import { readAgentTransparentArtwork } from "../services/agent-transparent-bodies.js";
import { readWerewolfCastingPlayers } from "../services/werewolf-cast.js";
import {
  getPublicAgentPreviewsByProfileIds,
  getPublicPlayerCompetitionFacts,
} from "../services/public-agent-preview.js";
import { buildPublicAgentArtworkSourceSnapshot } from "../services/public-profile-projections.js";
import { werewolfReferenceMetadata } from "../services/werewolf-production.js";
import {
  acceptCutout,
  claimCutout,
  CUTOUT_RECIPE,
  reserveCutout,
} from "../services/character-cutouts.js";
import { readVisualProfileImage } from "../services/visual-game-assets.js";
import {
  parseBackfillTransparentAvatarsArgs,
  runBackfillTransparentAvatars,
} from "../scripts/backfill-transparent-avatars.js";

let db: DrizzleDB;
let directory: string;
const saved = { ...process.env };
const envKeys = [
  "INFLUENCE_STORAGE_BACKEND",
  "INFLUENCE_LOCAL_UPLOAD_DIR",
  "CHARACTER_CUTOUT_MODE",
  "CUTOUT_API_URL",
  "INFLUENCE_DEPLOYMENT_ENVIRONMENT",
] as const;

async function makeOpaqueImage(width: number, height: number, color = { r: 160, g: 160, b: 160 }): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: color } }).png().toBuffer();
}

async function makeTransparentCharacterImage(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 4, 0);
  // Draw an opaque central subject (head + torso) surrounded by transparent background
  const x0 = Math.floor(width * 0.25);
  const x1 = Math.floor(width * 0.75);
  const y0 = Math.floor(height * 0.1);
  const y1 = Math.floor(height * 0.9);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * width + x) * 4;
      raw[idx] = 220;
      raw[idx + 1] = 170;
      raw[idx + 2] = 130;
      raw[idx + 3] = 255;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

beforeEach(async () => {
  db = await setupTestDB();
  directory = await mkdtemp(join(tmpdir(), "transparent-avatars-"));
  process.env.INFLUENCE_STORAGE_BACKEND = "local";
  process.env.INFLUENCE_LOCAL_UPLOAD_DIR = directory;
  delete process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT;
  process.env.CHARACTER_CUTOUT_MODE = "local";
  process.env.CUTOUT_API_URL = "http://localhost:3018";
});

afterEach(async () => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  if (directory) await rm(directory, { recursive: true, force: true });
});

test("parseBackfillTransparentAvatarsArgs parses flags cleanly", () => {
  expect(parseBackfillTransparentAvatarsArgs(["--dry-run", "--limit=10", "--agent=abc", "--no-enqueue-cutouts"])).toEqual({
    dryRun: true,
    includeArchived: false,
    enqueueCutouts: false,
    refreshProjections: true,
    limit: 10,
    agentId: "abc",
  });
});

test("backfill crops transparent avatars from existing transparent full bodies and wires all read surfaces", async () => {
  const userId = "user-legacy-pfp";
  const agentId = "11111111-1111-4111-8111-111111111111";
  const revisionId = "rev-legacy-pfp";
  await db.insert(schema.users).values({ id: userId, publicId: "22222222-2222-4222-8222-222222222222", displayName: "Dev Owner" });

  const opaqueBody = await makeOpaqueImage(100, 150);
  const opaqueAvatar = await makeOpaqueImage(64, 64, { r: 150, g: 150, b: 150 });
  const transparentBody = await makeTransparentCharacterImage(100, 150);
  const transparentBodyUrl = await publishCharacterArtBytes(transparentBody);

  const bodyHash = payloadHash(opaqueBody);
  const avatarHash = payloadHash(opaqueAvatar);
  const legacyBodyUrl = `/api/agent-profiles/images/${bodyHash}`;
  const legacyAvatarUrl = `/api/agent-profiles/images/${avatarHash}`;
  const portraitCrop = { sourceUrl: legacyBodyUrl, x: 0.1, y: 0.05, width: 0.6, height: 0.4 };

  await db.insert(schema.agentContentAssets).values([
    { hash: bodyHash, isPublic: true, transparentUrl: transparentBodyUrl, bytes: await storeBinary(opaqueBody) },
    { hash: avatarHash, isPublic: true, transparentUrl: null, bytes: await storeBinary(opaqueAvatar) },
  ]);

  await db.insert(schema.agentProfiles).values({
    id: agentId,
    userId,
    name: "Milo Ledger",
    personality: "Clever diplomat",
    personaKey: "diplomat",
    fullBodyReferenceUrl: legacyBodyUrl,
    avatarUrl: legacyAvatarUrl,
    portraitCrop,
  });

  const [created] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, agentId));
  const snapshot = {
    ...contentSnapshot(created!),
    assets: { [legacyBodyUrl]: bodyHash, [legacyAvatarUrl]: avatarHash },
  };
  await db.insert(schema.agentContentRevisions).values({
    id: revisionId,
    agentProfileId: agentId,
    userId,
    fingerprint: "fp-milo",
    snapshot: await storeJson(snapshot),
  });
  await db
    .update(schema.agentProfiles)
    .set({ contentRevisionId: revisionId, latestContentRevisionId: revisionId })
    .where(eq(schema.agentProfiles.id, agentId));

  // Dry run reports wouldCropFromBody without mutating the DB
  const dry = await runBackfillTransparentAvatars(db, { dryRun: true, refreshProjections: false });
  expect(dry.scanned).toBe(1);
  expect(dry.wouldCropFromBody).toBe(1);
  expect(dry.croppedFromBody).toBe(0);
  const [beforeAsset] = await db
    .select({ transparentUrl: schema.agentContentAssets.transparentUrl })
    .from(schema.agentContentAssets)
    .where(eq(schema.agentContentAssets.hash, avatarHash));
  expect(beforeAsset?.transparentUrl).toBeNull();

  // Real run crops from transparent full body and publishes characters/<sha256>.png
  const result = await runBackfillTransparentAvatars(db, { refreshProjections: false });
  expect(result.errors).toEqual([]);
  expect(result.croppedFromBody).toBe(1);

  const [afterAsset] = await db
    .select({ transparentUrl: schema.agentContentAssets.transparentUrl })
    .from(schema.agentContentAssets)
    .where(eq(schema.agentContentAssets.hash, avatarHash));
  expect(isSavedCharacterArt(afterAsset?.transparentUrl)).toBe(true);
  const publishedUrl = afterAsset!.transparentUrl!;

  const publishedBytes = await readVisualProfileImage(publishedUrl, { name: "", personaKey: "" }, { db });
  const meta = await sharp(publishedBytes).metadata();
  expect(meta.width).toBe(512);
  expect(meta.height).toBe(512);
  expect(meta.format).toBe("png");
  expect(await hasCharacterTransparency(publishedBytes)).toBe(true);

  // Re-running is idempotent
  const second = await runBackfillTransparentAvatars(db, { refreshProjections: false });
  expect(second.alreadyHasTransparentUrl).toBe(1);
  expect(second.croppedFromBody).toBe(0);

  // Verify shared artwork resolver keeps profile.avatarUrl intact while exposing transparentAvatarUrl
  const [profileRow] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, agentId));
  expect(profileRow!.avatarUrl).toBe(legacyAvatarUrl);
  const artwork = await readAgentTransparentArtwork(db, [profileRow!]);
  expect(artwork.get(agentId)?.bodyUrl).toBe(transparentBodyUrl);
  expect(artwork.get(agentId)?.avatarUrl).toBe(publishedUrl);

  // Verify Werewolf waiting lobby ("Meet the cast.") resolves transparent avatar
  const lobbyId = "ww-lobby-1";
  await db.insert(schema.games).values({ id: lobbyId, slug: "ww-lobby-1", gameKind: "werewolf", status: "waiting", config: "{}" });
  await db.insert(schema.werewolfLobbySeats).values({ id: "seat-1", gameId: lobbyId, agentProfileId: agentId });
  const cast = (await readWerewolfCastingPlayers(db, [lobbyId])).get(lobbyId);
  expect(cast?.[0]?.avatarUrl).toBe(publishedUrl);

  // Verify public agent preview, player competition facts, and public artwork snapshot
  const previews = await getPublicAgentPreviewsByProfileIds(db, [agentId]);
  expect(previews.get(agentId)?.avatarUrl).toBe(publishedUrl);

  const playerFacts = await getPublicPlayerCompetitionFacts(db, userId);
  expect(playerFacts.agents[0]?.avatarUrl).toBe(publishedUrl);

  const publicArt = await buildPublicAgentArtworkSourceSnapshot(db, agentId);
  expect(publicArt?.portraitUrl).toBe(publishedUrl);

  // Verify started Werewolf metadata also carries portraitTransparentUrl
  const refs = await werewolfReferenceMetadata(db, lobbyId, [
    {
      id: "seat-1",
      name: "Milo Ledger",
      personality: "Clever diplomat",
      backstory: "",
      strategy: "",
      avatarUrl: legacyAvatarUrl,
      agentProfileId: agentId,
      contentRevisionId: revisionId,
    },
  ]);
  expect(refs[0]?.portraitTransparentUrl).toBe(publishedUrl);
});

test("backfill skips native-transparent avatars, enqueues missing cutouts, and auto-derives portrait when body cutout completes", async () => {
  const userId = "user-cutout-flow";
  await db.insert(schema.users).values({ id: userId });

  // 1. Agent with already-transparent avatar (e.g. Aurel Lumen)
  const nativeAvatar = await makeTransparentCharacterImage(64, 64);
  const nativeAvatarHash = payloadHash(nativeAvatar);
  const nativeAvatarUrl = `/api/agent-profiles/images/${nativeAvatarHash}`;
  await db.insert(schema.agentContentAssets).values({
    hash: nativeAvatarHash,
    isPublic: true,
    transparentUrl: null,
    bytes: await storeBinary(nativeAvatar),
  });
  await db.insert(schema.agentProfiles).values({
    id: "agent-native",
    userId,
    name: "Aurel Lumen",
    personality: "Radiant",
    avatarUrl: nativeAvatarUrl,
  });
  const [nativeRow] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, "agent-native"));
  await db.insert(schema.agentContentRevisions).values({
    id: "rev-native",
    agentProfileId: "agent-native",
    userId,
    fingerprint: "fp-native",
    snapshot: await storeJson({ ...contentSnapshot(nativeRow!), assets: { [nativeAvatarUrl]: nativeAvatarHash } }),
  });
  await db.update(schema.agentProfiles).set({ contentRevisionId: "rev-native", latestContentRevisionId: "rev-native" }).where(eq(schema.agentProfiles.id, "agent-native"));

  // 2. Agent with opaque full body (no cutout yet) + portraitCrop
  const opaqueBody = await makeOpaqueImage(100, 150, { r: 120, g: 120, b: 120 });
  const opaqueAvatar = await makeOpaqueImage(64, 64, { r: 121, g: 120, b: 120 });
  const bodyHash = payloadHash(opaqueBody);
  const avatarHash = payloadHash(opaqueAvatar);
  const bodyUrl = `/api/agent-profiles/images/${bodyHash}`;
  const avatarUrl = `/api/agent-profiles/images/${avatarHash}`;
  await db.insert(schema.agentContentAssets).values([
    { hash: bodyHash, isPublic: true, transparentUrl: null, bytes: await storeBinary(opaqueBody) },
    { hash: avatarHash, isPublic: true, transparentUrl: null, bytes: await storeBinary(opaqueAvatar) },
  ]);
  await db.insert(schema.agentProfiles).values({
    id: "agent-needs-body",
    userId,
    name: "Vesper Kane",
    personality: "Sharp",
    fullBodyReferenceUrl: bodyUrl,
    avatarUrl,
    portraitCrop: { sourceUrl: bodyUrl, x: 0.1, y: 0.05, width: 0.6, height: 0.4 },
  });
  const [vesperRow] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, "agent-needs-body"));
  await db.insert(schema.agentContentRevisions).values({
    id: "rev-vesper",
    agentProfileId: "agent-needs-body",
    userId,
    fingerprint: "fp-vesper",
    snapshot: await storeJson({ ...contentSnapshot(vesperRow!), assets: { [bodyUrl]: bodyHash, [avatarUrl]: avatarHash } }),
  });
  await db.update(schema.agentProfiles).set({ contentRevisionId: "rev-vesper", latestContentRevisionId: "rev-vesper" }).where(eq(schema.agentProfiles.id, "agent-needs-body"));

  // 3. Agent with standalone opaque avatar only (no full body)
  const standaloneAvatar = await makeOpaqueImage(64, 64, { r: 90, g: 100, b: 110 });
  const standaloneHash = payloadHash(standaloneAvatar);
  const standaloneUrl = `/api/agent-profiles/images/${standaloneHash}`;
  await db.insert(schema.agentContentAssets).values({
    hash: standaloneHash,
    isPublic: true,
    transparentUrl: null,
    bytes: await storeBinary(standaloneAvatar),
  });
  await db.insert(schema.agentProfiles).values({
    id: "agent-standalone",
    userId,
    name: "Old Timer",
    personality: "Veteran",
    avatarUrl: standaloneUrl,
  });
  const [oldRow] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, "agent-standalone"));
  await db.insert(schema.agentContentRevisions).values({
    id: "rev-old",
    agentProfileId: "agent-standalone",
    userId,
    fingerprint: "fp-old",
    snapshot: await storeJson({ ...contentSnapshot(oldRow!), assets: { [standaloneUrl]: standaloneHash } }),
  });
  await db.update(schema.agentProfiles).set({ contentRevisionId: "rev-old", latestContentRevisionId: "rev-old" }).where(eq(schema.agentProfiles.id, "agent-standalone"));

  const summary = await runBackfillTransparentAvatars(db, { refreshProjections: false });
  expect(summary.errors).toEqual([]);
  expect(summary.alreadyTransparent).toBe(1);
  expect(summary.enqueuedBodyCutouts).toBe(1);
  expect(summary.enqueuedAvatarCutouts).toBe(1);

  // Now simulate the worker finishing Vesper's body cutout -> portrait should auto-derive!
  const [bodyJob] = await db
    .select()
    .from(schema.characterCutouts)
    .where(eq(schema.characterCutouts.sourceHash, bodyHash));
  expect(bodyJob).toBeDefined();
  const reserved = (await reserveCutout(db, bodyJob!.id))!;
  await claimCutout(db, bodyJob!.id, reserved.token, CUTOUT_RECIPE);
  const transparentBody = await makeTransparentCharacterImage(100, 150);
  expect(await acceptCutout(db, bodyJob!.id, reserved.token, transparentBody)).toBe(true);

  const [vesperAvatarAsset] = await db
    .select({ transparentUrl: schema.agentContentAssets.transparentUrl })
    .from(schema.agentContentAssets)
    .where(eq(schema.agentContentAssets.hash, avatarHash));
  expect(isSavedCharacterArt(vesperAvatarAsset?.transparentUrl)).toBe(true);
});
