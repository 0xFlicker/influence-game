import { eq, inArray } from "drizzle-orm";
import sharp from "sharp";
import {
  portraitCropFromHead,
  portraitCropPixels,
  validHeadRectangle,
  type CharacterHeadPosition,
  type PortraitCrop,
} from "@influence/engine/character-portrait";
import { schema, type DrizzleDB } from "../db/index.js";
import { readJson, readPayload } from "./payload-storage.js";
import { hasCharacterTransparency } from "./character-transparency.js";
import { draftImageHash } from "./agent-draft-images.js";
import { publishCharacterArtBytes, savedCharacterArtHash } from "./character-art-save.js";

function sameArtworkUrl(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  try {
    const a = new URL(left, "http://local.invalid");
    const b = new URL(right, "http://local.invalid");
    if (a.pathname === "/api/uploads/local" && b.pathname === "/api/uploads/local") {
      return a.searchParams.get("key") === b.searchParams.get("key");
    }
    return a.pathname === b.pathname && a.pathname.length > 1;
  } catch {
    return false;
  }
}

export function resolvePortraitCropForBody(input: {
  bodyUrl: string;
  bodyHash?: string | null;
  width: number;
  height: number;
  portraitCrop?: PortraitCrop | null;
  headPosition?: CharacterHeadPosition | null;
}): PortraitCrop | null {
  const { bodyUrl, bodyHash, width, height, portraitCrop, headPosition } = input;
  if (portraitCrop && sameArtworkUrl(portraitCrop.sourceUrl, bodyUrl)) {
    try {
      portraitCropPixels(portraitCrop, { width, height });
      return { ...portraitCrop, sourceUrl: bodyUrl };
    } catch {
      // Fall through to headPosition if stored crop coordinates are invalid for dimensions.
    }
  }
  if (
    headPosition
    && validHeadRectangle(headPosition.rect)
    && (
      sameArtworkUrl(headPosition.sourceUrl, bodyUrl)
      || (Boolean(bodyHash) && headPosition.sourceHash === bodyHash)
    )
  ) {
    try {
      const derived = portraitCropFromHead(bodyUrl, { width, height }, headPosition.rect);
      portraitCropPixels(derived, { width, height });
      return derived;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Crop a 512x512 RGBA PNG headshot from an already-transparent full-body PNG
 * using the exact normalized portrait crop coordinates.
 */
export async function deriveTransparentPortraitPng(
  transparentBodyBytes: Buffer,
  crop: PortraitCrop,
): Promise<Buffer | null> {
  const normalized = await sharp(transparentBodyBytes, { limitInputPixels: 40_000_000 })
    .rotate()
    .png()
    .toBuffer();
  if (!(await hasCharacterTransparency(normalized))) return null;
  const { width, height } = await sharp(normalized).metadata();
  if (!width || !height) return null;
  const pixels = portraitCropPixels(crop, { width, height });
  const portrait = await sharp(normalized)
    .extract(pixels)
    .resize(512, 512)
    .png()
    .toBuffer();
  if (!(await hasCharacterTransparency(portrait))) return null;
  return portrait;
}

export async function publishTransparentAvatarDerivative(
  db: DrizzleDB,
  input: {
    avatarHash: string;
    transparentBodyBytes: Buffer;
    crop: PortraitCrop;
  },
): Promise<string | null> {
  const portraitBytes = await deriveTransparentPortraitPng(input.transparentBodyBytes, input.crop);
  if (!portraitBytes) return null;
  const publicUrl = await publishCharacterArtBytes(portraitBytes);
  await db
    .update(schema.agentContentAssets)
    .set({ transparentUrl: publicUrl })
    .where(eq(schema.agentContentAssets.hash, input.avatarHash));
  return publicUrl;
}

/**
 * After a public full-body cutout completes, automatically derive and publish
 * transparent headshots for any accepted agent profiles linked to that cutout
 * whose avatar asset does not yet have a transparent derivative.
 */
export async function deriveTransparentAvatarsForBodyCutout(
  db: DrizzleDB,
  input: {
    bodyHash: string;
    transparentBodyBytes: Buffer;
    agentProfileIds: readonly string[];
  },
): Promise<number> {
  const uniqueAgentIds = [...new Set(input.agentProfileIds.filter(Boolean))];
  if (uniqueAgentIds.length === 0) return 0;

  const profiles = await db
    .select()
    .from(schema.agentProfiles)
    .where(inArray(schema.agentProfiles.id, uniqueAgentIds));
  if (profiles.length === 0) return 0;

  const revisionIds = [...new Set(profiles.flatMap((p) => (p.contentRevisionId ? [p.contentRevisionId] : [])))];
  const revisions = revisionIds.length
    ? await db
        .select({
          id: schema.agentContentRevisions.id,
          snapshot: schema.agentContentRevisions.snapshot,
        })
        .from(schema.agentContentRevisions)
        .where(inArray(schema.agentContentRevisions.id, revisionIds))
    : [];
  const snapshots = new Map(
    await Promise.all(
      revisions.map(async (rev) => [rev.id, await readJson(rev.snapshot)] as const),
    ),
  );

  const normalizedBody = await sharp(input.transparentBodyBytes, { limitInputPixels: 40_000_000 })
    .rotate()
    .png()
    .toBuffer();
  if (!(await hasCharacterTransparency(normalizedBody))) return 0;
  const meta = await sharp(normalizedBody).metadata();
  if (!meta.width || !meta.height) return 0;

  const candidates: Array<{
    avatarHash: string;
    crop: PortraitCrop;
  }> = [];

  for (const profile of profiles) {
    if (!profile.contentRevisionId || !profile.fullBodyReferenceUrl || !profile.avatarUrl) continue;
    const snapshot = snapshots.get(profile.contentRevisionId);
    const assets = snapshot?.assets as Record<string, string> | undefined;
    const profileBodyHash =
      assets?.[profile.fullBodyReferenceUrl]
      ?? (profile.headPosition?.sourceUrl === profile.fullBodyReferenceUrl
        ? profile.headPosition.sourceHash
        : null)
      ?? draftImageHash(profile.fullBodyReferenceUrl)
      ?? savedCharacterArtHash(profile.fullBodyReferenceUrl);
    if (profileBodyHash !== input.bodyHash) continue;

    const avatarHash =
      assets?.[profile.avatarUrl]
      ?? draftImageHash(profile.avatarUrl)
      ?? savedCharacterArtHash(profile.avatarUrl);
    if (!avatarHash || avatarHash === input.bodyHash) continue;

    const crop = resolvePortraitCropForBody({
      bodyUrl: profile.fullBodyReferenceUrl,
      bodyHash: input.bodyHash,
      width: meta.width,
      height: meta.height,
      portraitCrop: profile.portraitCrop,
      headPosition: profile.headPosition,
    });
    if (!crop) continue;
    candidates.push({ avatarHash, crop });
  }

  if (candidates.length === 0) return 0;

  const avatarHashes = [...new Set(candidates.map((c) => c.avatarHash))];
  const existingAssets = await db
    .select({
      hash: schema.agentContentAssets.hash,
      isPublic: schema.agentContentAssets.isPublic,
      transparentUrl: schema.agentContentAssets.transparentUrl,
      bytes: schema.agentContentAssets.bytes,
    })
    .from(schema.agentContentAssets)
    .where(inArray(schema.agentContentAssets.hash, avatarHashes));
  const assetByHash = new Map(existingAssets.map((a) => [a.hash, a]));

  const derivedHashes = new Set<string>();
  let derivedCount = 0;

  for (const candidate of candidates) {
    if (derivedHashes.has(candidate.avatarHash)) continue;
    const asset = assetByHash.get(candidate.avatarHash);
    if (!asset || !asset.isPublic || asset.transparentUrl) continue;
    const originalAvatarBytes = await readPayload(asset.bytes);
    if (await hasCharacterTransparency(originalAvatarBytes)) continue;

    const published = await publishTransparentAvatarDerivative(db, {
      avatarHash: candidate.avatarHash,
      transparentBodyBytes: normalizedBody,
      crop: candidate.crop,
    });
    if (published) {
      derivedHashes.add(candidate.avatarHash);
      derivedCount += 1;
    }
  }

  return derivedCount;
}
