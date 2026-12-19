import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import * as payloadStorage from "../services/payload-storage.js";
import { payloadHash, storeBinary, storeJson } from "../services/payload-storage.js";
import { contentSnapshot } from "../services/agent-content-submissions.js";
import { hasCharacterTransparency } from "../services/character-transparency.js";
import { isSavedCharacterArt, publishCharacterArtBytes } from "../services/character-art-save.js";
import * as publicProjections from "../services/public-read-projections.js";
import * as cloudDispatcher from "../services/cloud-job-dispatcher.js";
import * as storageLib from "../lib/storage.js";
import { readAgentTransparentArtwork } from "../services/agent-transparent-bodies.js";
import { readWerewolfCastingPlayers } from "../services/werewolf-cast.js";
import {
  getPublicAgentPreviewsByProfileIds,
  getPublicPlayerCompetitionFacts,
} from "../services/public-agent-preview.js";
import { buildPublicAgentArtworkSourceSnapshot } from "../services/public-profile-projections.js";
import { werewolfReferenceMetadata } from "../services/werewolf-production.js";
import { publishScreenedAgent } from "../services/agent-screening-publication.js";
import { SCREENING_POLICY_VERSION } from "../services/agent-screening-policy.js";
import {
  acceptCutout,
  claimCutout,
  CUTOUT_RECIPE,
  enqueueCutout,
  reserveCutout,
  savePendingCharacterArt,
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

test("transient portrait derivation failure leaves artSavedAt null for savePendingCharacterArt retry and refreshes waiting games on completion", async () => {
  const userId = "user-retry-flow";
  const agentId = "33333333-3333-4333-8333-333333333333";
  const revisionId = "rev-retry-flow";
  const waitingLobbyId = "ww-waiting-refresh-1";
  await db.insert(schema.users).values({ id: userId });

  const opaqueBody = await makeOpaqueImage(100, 150, { r: 130, g: 130, b: 130 });
  const opaqueAvatar = await makeOpaqueImage(64, 64, { r: 131, g: 130, b: 130 });
  const bodyHash = payloadHash(opaqueBody);
  const avatarHash = payloadHash(opaqueAvatar);
  const bodyUrl = `/api/agent-profiles/images/${bodyHash}`;
  const avatarUrl = `/api/agent-profiles/images/${avatarHash}`;

  await db.insert(schema.agentContentAssets).values([
    { hash: bodyHash, isPublic: true, transparentUrl: null, bytes: await storeBinary(opaqueBody) },
    { hash: avatarHash, isPublic: true, transparentUrl: null, bytes: await storeBinary(opaqueAvatar) },
  ]);
  await db.insert(schema.agentProfiles).values({
    id: agentId,
    userId,
    name: "Retry Agent",
    personality: "Persistent",
    fullBodyReferenceUrl: bodyUrl,
    avatarUrl,
    portraitCrop: { sourceUrl: bodyUrl, x: 0.1, y: 0.05, width: 0.6, height: 0.4 },
  });
  const [profile] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, agentId));
  await db.insert(schema.agentContentRevisions).values({
    id: revisionId,
    agentProfileId: agentId,
    userId,
    fingerprint: "fp-retry",
    snapshot: await storeJson({ ...contentSnapshot(profile!), assets: { [bodyUrl]: bodyHash, [avatarUrl]: avatarHash } }),
  });
  await db.update(schema.agentProfiles).set({ contentRevisionId: revisionId, latestContentRevisionId: revisionId }).where(eq(schema.agentProfiles.id, agentId));
  await db.insert(schema.games).values({ id: waitingLobbyId, slug: "ww-waiting-refresh-1", gameKind: "werewolf", status: "waiting", config: "{}" });
  await db.insert(schema.werewolfLobbySeats).values({ id: "seat-retry-1", gameId: waitingLobbyId, agentProfileId: agentId });

  const job = await enqueueCutout(db, opaqueBody);
  await db.insert(schema.characterCutoutDemands).values({
    id: "demand-retry-1",
    agentProfileId: agentId,
    playerId: agentId,
    sourceKey: `sha256:${bodyHash}`,
    recipe: CUTOUT_RECIPE,
    cutoutId: job.id,
  });
  const reserved = (await reserveCutout(db, job.id))!;
  await claimCutout(db, job.id, reserved.token, CUTOUT_RECIPE);

  // First save fails on the second storePublicCharacterImage call (the portrait upload)
  const originalStore = storageLib.storePublicCharacterImage;
  let uploadCalls = 0;
  const storeSpy = spyOn(storageLib, "storePublicCharacterImage").mockImplementation(async (...args) => {
    uploadCalls += 1;
    if (uploadCalls === 2) throw new Error("Simulated transient S3 upload failure");
    return originalStore(...args);
  });
  const refreshCalls: Array<Record<string, unknown>> = [];
  const refreshSpy = spyOn(publicProjections, "refreshPublicProjectionsBestEffort").mockImplementation(async (_db, transition) => {
    refreshCalls.push(transition as unknown as Record<string, unknown>);
  });

  try {
    const transparentBody = await makeTransparentCharacterImage(100, 150);
    expect(await acceptCutout(db, job.id, reserved.token, transparentBody)).toBe(true);

    // Body published, but artSavedAt remains null with saveError recorded for automatic retry
    const [afterFirst] = await db.select().from(schema.characterCutouts).where(eq(schema.characterCutouts.id, job.id));
    expect(afterFirst?.artSavedAt).toBeNull();
    expect(afterFirst?.saveError).toContain("Simulated transient S3 upload failure");

    const [bodyAfterFirst] = await db.select().from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, bodyHash));
    expect(isSavedCharacterArt(bodyAfterFirst?.transparentUrl)).toBe(true);
    const [avatarAfterFirst] = await db.select().from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, avatarHash));
    expect(avatarAfterFirst?.transparentUrl).toBeNull();

    // Retry via savePendingCharacterArt succeeds and refreshes waiting lobby projection
    storeSpy.mockRestore();
    await savePendingCharacterArt(db);

    const [afterRetry] = await db.select().from(schema.characterCutouts).where(eq(schema.characterCutouts.id, job.id));
    expect(afterRetry?.artSavedAt).not.toBeNull();
    expect(afterRetry?.saveError).toBeNull();

    const [avatarAfterRetry] = await db.select().from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, avatarHash));
    expect(isSavedCharacterArt(avatarAfterRetry?.transparentUrl)).toBe(true);
    expect(refreshCalls).toContainEqual({ kind: "game_changed", gameId: waitingLobbyId });
  } finally {
    storeSpy.mockRestore();
    refreshSpy.mockRestore();
  }
});

test("screening acceptance derives transparent portrait when body cutout completed before acceptance", async () => {
  const userId = "user-screening-order";
  const agentId = "44444444-4444-4444-8444-444444444444";
  const revisionId = "rev-screening-order";
  await db.insert(schema.users).values({ id: userId });

  const opaqueBody = await makeOpaqueImage(100, 150, { r: 140, g: 140, b: 140 });
  const opaqueAvatar = await makeOpaqueImage(64, 64, { r: 141, g: 140, b: 140 });
  const bodyHash = payloadHash(opaqueBody);
  const avatarHash = payloadHash(opaqueAvatar);
  const bodyUrl = `/api/agent-profiles/images/${bodyHash}`;
  const avatarUrl = `/api/agent-profiles/images/${avatarHash}`;
  const portraitCrop = { sourceUrl: bodyUrl, x: 0.1, y: 0.05, width: 0.6, height: 0.4 };

  // Brand-new agent awaiting screening: contentRevisionId is null and assets are not public yet
  await db.insert(schema.agentContentAssets).values([
    { hash: bodyHash, isPublic: false, transparentUrl: null, bytes: await storeBinary(opaqueBody) },
    { hash: avatarHash, isPublic: false, transparentUrl: null, bytes: await storeBinary(opaqueAvatar) },
  ]);
  await db.insert(schema.agentProfiles).values({
    id: agentId,
    userId,
    name: "Pending Newcomer",
    personality: "Patient",
    fullBodyReferenceUrl: null,
    avatarUrl: null,
    contentRevisionId: null,
    latestContentRevisionId: null,
  });
  const [baseProfile] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, agentId));
  const pendingSnapshot = {
    ...contentSnapshot({
      ...baseProfile!,
      fullBodyReferenceUrl: bodyUrl,
      avatarUrl,
      portraitCrop,
    }),
    assets: { [bodyUrl]: bodyHash, [avatarUrl]: avatarHash },
  };
  await db.insert(schema.agentContentRevisions).values({
    id: revisionId,
    agentProfileId: agentId,
    userId,
    fingerprint: "fp-pending-newcomer",
    snapshot: await storeJson(pendingSnapshot),
  });
  await db.insert(schema.agentModerationReviews).values({
    id: "review-pending-newcomer",
    contentRevisionId: revisionId,
    status: "pending",
    held: true,
    route: "ordinary",
    version: 0,
    flagged: false,
  });
  await db.insert(schema.agentScreenings).values({
    id: "screening-pending-newcomer",
    contentRevisionId: revisionId,
    policyVersion: SCREENING_POLICY_VERSION,
    status: "completed",
    recommendation: "no_concern",
  });
  await db.update(schema.agentProfiles).set({ latestContentRevisionId: revisionId }).where(eq(schema.agentProfiles.id, agentId));

  // Cutout completes BEFORE screening approves the revision
  const job = await enqueueCutout(db, opaqueBody);
  await db.insert(schema.characterCutoutDemands).values({
    id: "demand-pending-newcomer",
    agentProfileId: agentId,
    playerId: agentId,
    sourceKey: `sha256:${bodyHash}`,
    recipe: CUTOUT_RECIPE,
    cutoutId: job.id,
  });
  const reserved = (await reserveCutout(db, job.id))!;
  await claimCutout(db, job.id, reserved.token, CUTOUT_RECIPE);
  const transparentBody = await makeTransparentCharacterImage(100, 150);
  expect(await acceptCutout(db, job.id, reserved.token, transparentBody)).toBe(true);

  // Portrait is still withheld while revision is unaccepted
  const [avatarBeforeApproval] = await db.select().from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, avatarHash));
  expect(avatarBeforeApproval?.transparentUrl).toBeNull();

  // Screening approval publishes the revision and derives the transparent portrait from the ready body cutout
  const published = await publishScreenedAgent(db, revisionId);
  expect(published?.profile.contentRevisionId).toBe(revisionId);

  const [avatarAfterApproval] = await db.select().from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, avatarHash));
  expect(isSavedCharacterArt(avatarAfterApproval?.transparentUrl)).toBe(true);
});

test("transient avatar payload read failure during screening acceptance reopens ready cutout for retry without skipping projection refresh", async () => {
  const userId = "user-screening-retry";
  const agentId = "55555555-5555-4555-8555-555555555555";
  const revisionId = "rev-screening-retry";
  await db.insert(schema.users).values({ id: userId });

  const opaqueBody = await makeOpaqueImage(100, 150, { r: 145, g: 145, b: 145 });
  const opaqueAvatar = await makeOpaqueImage(64, 64, { r: 146, g: 145, b: 145 });
  const bodyHash = payloadHash(opaqueBody);
  const avatarHash = payloadHash(opaqueAvatar);
  const bodyUrl = `/api/agent-profiles/images/${bodyHash}`;
  const avatarUrl = `/api/agent-profiles/images/${avatarHash}`;
  const portraitCrop = { sourceUrl: bodyUrl, x: 0.1, y: 0.05, width: 0.6, height: 0.4 };

  await db.insert(schema.agentContentAssets).values([
    { hash: bodyHash, isPublic: false, transparentUrl: null, bytes: await storeBinary(opaqueBody) },
    { hash: avatarHash, isPublic: false, transparentUrl: null, bytes: await storeBinary(opaqueAvatar) },
  ]);
  await db.insert(schema.agentProfiles).values({
    id: agentId,
    userId,
    name: "Resilient Newcomer",
    personality: "Steady",
    fullBodyReferenceUrl: null,
    avatarUrl: null,
    contentRevisionId: null,
    latestContentRevisionId: null,
  });
  const [baseProfile] = await db.select().from(schema.agentProfiles).where(eq(schema.agentProfiles.id, agentId));
  const pendingSnapshot = {
    ...contentSnapshot({
      ...baseProfile!,
      fullBodyReferenceUrl: bodyUrl,
      avatarUrl,
      portraitCrop,
    }),
    assets: { [bodyUrl]: bodyHash, [avatarUrl]: avatarHash },
  };
  await db.insert(schema.agentContentRevisions).values({
    id: revisionId,
    agentProfileId: agentId,
    userId,
    fingerprint: "fp-resilient-newcomer",
    snapshot: await storeJson(pendingSnapshot),
  });
  await db.insert(schema.agentModerationReviews).values({
    id: "review-resilient-newcomer",
    contentRevisionId: revisionId,
    status: "pending",
    held: true,
    route: "ordinary",
    version: 0,
    flagged: false,
  });
  await db.insert(schema.agentScreenings).values({
    id: "screening-resilient-newcomer",
    contentRevisionId: revisionId,
    policyVersion: SCREENING_POLICY_VERSION,
    status: "completed",
    recommendation: "no_concern",
  });
  await db.update(schema.agentProfiles).set({ latestContentRevisionId: revisionId }).where(eq(schema.agentProfiles.id, agentId));

  // Cutout completes BEFORE acceptance (without even having a pre-linked demand for this agent)
  const job = await enqueueCutout(db, opaqueBody);
  const reserved = (await reserveCutout(db, job.id))!;
  await claimCutout(db, job.id, reserved.token, CUTOUT_RECIPE);
  const transparentBody = await makeTransparentCharacterImage(100, 150);
  expect(await acceptCutout(db, job.id, reserved.token, transparentBody)).toBe(true);

  const originalReadPayload = payloadStorage.readPayload;
  const readSpy = spyOn(payloadStorage, "readPayload").mockImplementation(async (ref) => {
    if (ref.sha256 === avatarHash) {
      throw new Error("Simulated transient avatar read failure");
    }
    return originalReadPayload(ref);
  });
  const refreshCalls: Array<Record<string, unknown>> = [];
  const refreshSpy = spyOn(publicProjections, "refreshPublicProjectionsBestEffort").mockImplementation(async (_db, transition) => {
    refreshCalls.push(transition as unknown as Record<string, unknown>);
  });
  const dispatchCalls: Array<{ kind: string; targetId: string }> = [];
  const dispatchSpy = spyOn(cloudDispatcher, "fireAndForgetAsyncJob").mockImplementation((kind, targetId) => {
    dispatchCalls.push({ kind, targetId });
  });

  try {
    const published = await publishScreenedAgent(db, revisionId);
    expect(published?.profile.contentRevisionId).toBe(revisionId);
    // Projection refresh still ran despite transient avatar read error
    expect(refreshCalls).toContainEqual({ kind: "agent_profile_updated", agentId, ownerUserId: userId });

    // Ready cutout was reopened and a character_cutout_dispatch wakeup was enqueued for Lambda retry
    const [reopenedJob] = await db.select().from(schema.characterCutouts).where(eq(schema.characterCutouts.id, job.id));
    expect(reopenedJob?.artSavedAt).toBeNull();
    expect(reopenedJob?.saveError).toContain("Simulated transient avatar read failure");
    expect(dispatchCalls).toContainEqual({ kind: "character_cutout_dispatch", targetId: job.id });

    // Once transient error clears, savePendingCharacterArt finishes portrait derivation
    readSpy.mockRestore();
    await savePendingCharacterArt(db);

    const [recoveredAvatar] = await db.select().from(schema.agentContentAssets).where(eq(schema.agentContentAssets.hash, avatarHash));
    expect(isSavedCharacterArt(recoveredAvatar?.transparentUrl)).toBe(true);
  } finally {
    readSpy.mockRestore();
    refreshSpy.mockRestore();
    dispatchSpy.mockRestore();
  }
});
