import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import sharp from "sharp";
import type { CompetitionManifest, CompetitionMediaAsset, ScenePresentationManifest } from "@influence/engine/competitions/manifest";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import type { PuzzlerAudience } from "./journal";
import { schema, type DrizzleDB } from "../../db";
import { readJson, readPayload, type StoredPayload } from "../payload-storage";

export type PuzzlerSourceAsset = Omit<CompetitionMediaAsset, "path" | "audience"> & { url: string };

export class PuzzlerPinnedAssetUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PuzzlerPinnedAssetUnavailableError";
  }
}

export function resolveSceneBackground(
  presentation: ScenePresentationManifest,
  reference?: string,
  channelKind?: "lobby" | "group" | "whisper",
): string {
  if (reference === undefined) {
    if (channelKind === "whisper" && presentation.assets.some(asset => asset.id === "whisper_alcove")) {
      return "whisper_alcove";
    }
    if (channelKind === "group" && presentation.assets.some(asset => asset.id === "side_lounge")) {
      return "side_lounge";
    }
    return presentation.backgroundAssetId;
  }
  if (presentation.assets.some(asset => asset.id === reference)) return reference;
  if (reference === "spatial_background") return presentation.backgroundAssetId;
  const rooms = presentation.assets.filter(asset => asset.provenance.kind === "library" && asset.provenance.libraryId === reference);
  if (rooms.length === 0) throw new Error("Scene background is not declared by the frozen package");
  if (rooms.length > 1) throw new Error("Scene background matches multiple assets in the frozen package");
  return rooms[0]!.id;
}

export function pinPuzzlerAssetUrl(url: string, sha256: string): string {
  if (/[?&]sha256=/.test(url)) {
    return url.replace(/([?&]sha256=)[^&]*/, `$1${encodeURIComponent(sha256)}`);
  }
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}sha256=${encodeURIComponent(sha256)}`;
}

export function puzzlerSourceAssets(manifest: CompetitionManifest, gameId: string, audience: PuzzlerAudience): PuzzlerSourceAsset[] {
  return (manifest.presentation?.assets ?? []).map(({ path: _path, audience: _audience, ...asset }) => ({
    ...asset,
    url: pinPuzzlerAssetUrl(
      `/api/puzzler/${encodeURIComponent(gameId)}/assets/${encodeURIComponent(asset.id)}?audience=${audience.kind}${audience.kind === "seat" ? `&seat=${encodeURIComponent(audience.playerId)}` : ""}`,
      asset.sha256,
    ),
  }));
}

function detectRoomMime(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return "image/png";
}

interface RegeneratedRoomMetadata {
  imageRef: StoredPayload<Buffer>;
  sha256: `sha256:${string}`;
  byteLength: number;
  mimeType?: "image/png" | "image/jpeg" | "image/webp";
  width?: number;
  height?: number;
  operationId: string;
  requestHash: string;
}

interface RegeneratedRoomBytes {
  bytes: Buffer;
  sha256: `sha256:${string}`;
  byteLength: number;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  operationId: string;
  requestHash: string;
}

/**
 * Resolves regenerated room metadata strictly from PostgreSQL payload references
 * and visual attempt receipts without downloading image bodies from object storage.
 */
async function findRegeneratedRoomMetadata(
  db: Pick<DrizzleDB, "select">,
  versionDigest: string,
  assetId: string,
  options?: { publicationCutoff?: string; expectedSha256?: string },
): Promise<RegeneratedRoomMetadata | null> {
  const prefix = `puzzler-room-regen:${versionDigest}:${assetId}:`;
  const expectedHex = options?.expectedSha256?.startsWith("sha256:")
    ? options.expectedSha256.slice("sha256:".length)
    : undefined;
  const rows = await db
    .select({
      operationId: schema.visualRenderOperations.id,
      requestHash: schema.visualRenderAttempts.requestHash,
      image: schema.visualRenderAttempts.image,
      imageHash: schema.visualRenderAttempts.imageHash,
      receipt: schema.visualRenderAttempts.receipt,
    })
    .from(schema.visualRenderOperations)
    .innerJoin(
      schema.visualRenderAttempts,
      and(
        eq(schema.visualRenderAttempts.operationId, schema.visualRenderOperations.id),
        eq(schema.visualRenderAttempts.generation, schema.visualRenderOperations.generation),
      ),
    )
    .where(
      and(
        sql`starts_with(${schema.visualRenderOperations.operationKey}, ${prefix})`,
        isNotNull(schema.visualRenderAttempts.image),
        isNotNull(schema.visualRenderAttempts.imageHash),
        isNotNull(schema.visualRenderAttempts.receipt),
        sql`COALESCE((${schema.visualRenderAttempts.receipt}->>'chargeUncertain')::boolean, false) = false`,
        sql`(${schema.visualRenderAttempts.receipt}->>'failure') IS NULL`,
        options?.publicationCutoff
          ? and(
              isNotNull(schema.visualRenderAttempts.finishedAt),
              sql`${schema.visualRenderAttempts.finishedAt}::timestamptz <= ${options.publicationCutoff}::timestamptz`,
            )
          : undefined,
        expectedHex ? eq(schema.visualRenderAttempts.imageHash, expectedHex) : undefined,
      ),
    )
    .orderBy(
      desc(sql`COALESCE(${schema.visualRenderAttempts.finishedAt}, ${schema.visualRenderAttempts.createdAt})::timestamptz`),
      desc(sql`${schema.visualRenderOperations.createdAt}::timestamptz`),
      desc(schema.visualRenderAttempts.id),
    )
    .limit(expectedHex ? 50 : 5);
  for (const completed of rows) {
    if (completed.image === null || completed.receipt === null || completed.receipt.failure || completed.receipt.chargeUncertain) {
      continue;
    }
    const digest: `sha256:${string}` = `sha256:${completed.image.sha256}`;
    if (completed.imageHash && completed.image.sha256 !== completed.imageHash) continue;
    if (options?.expectedSha256 && digest !== options.expectedSha256) continue;
    return {
      imageRef: completed.image,
      sha256: digest,
      byteLength: completed.image.byteLength,
      ...(completed.receipt.imageMeta
        ? {
            mimeType: completed.receipt.imageMeta.mimeType,
            width: completed.receipt.imageMeta.width,
            height: completed.receipt.imageMeta.height,
          }
        : {}),
      operationId: completed.operationId,
      requestHash: completed.requestHash,
    };
  }
  return null;
}

/** Downloads only the single winning regenerated room image for media delivery routes. */
async function findRegeneratedRoomBytes(
  db: Pick<DrizzleDB, "select">,
  versionDigest: string,
  assetId: string,
  options?: { publicationCutoff?: string; expectedSha256?: string },
): Promise<RegeneratedRoomBytes | null> {
  const meta = await findRegeneratedRoomMetadata(db, versionDigest, assetId, options);
  if (!meta) return null;
  const bytes = await readPayload(meta.imageRef);
  if (bytes.byteLength !== meta.byteLength || byteDigest(bytes) !== meta.sha256) {
    throw new Error("Regenerated Puzzler room bytes do not match stored metadata");
  }
  return {
    bytes,
    sha256: meta.sha256,
    byteLength: bytes.byteLength,
    mimeType: meta.mimeType ?? detectRoomMime(bytes),
    operationId: meta.operationId,
    requestHash: meta.requestHash,
  };
}

/**
 * Returns authoritative dimensions and MIME type for a regenerated room without
 * downloading bytes when `receipt.imageMeta` is recorded. Falls back to inspecting
 * the stored bytes only for legacy receipts recorded before `imageMeta` existed so
 * historical frozen Studio snapshots preserve exact descriptor hashes and MIME types.
 */
async function resolveRegeneratedRoomAssetMetadata(
  meta: RegeneratedRoomMetadata,
  asset: PuzzlerSourceAsset,
): Promise<{ mimeType: "image/png" | "image/jpeg" | "image/webp"; width: number; height: number }> {
  if (meta.mimeType && meta.width && meta.height) {
    return { mimeType: meta.mimeType, width: meta.width, height: meta.height };
  }
  const bytes = await readPayload(meta.imageRef);
  if (bytes.byteLength !== meta.byteLength || byteDigest(bytes) !== meta.sha256) {
    throw new Error("Regenerated Puzzler room bytes do not match stored metadata");
  }
  const mimeType = meta.mimeType ?? detectRoomMime(bytes);
  let width = meta.width ?? asset.width;
  let height = meta.height ?? asset.height;
  if (!meta.width || !meta.height) {
    try {
      const parsed = await sharp(bytes).metadata();
      if (parsed.width && parsed.height) {
        width = parsed.width;
        height = parsed.height;
      }
    } catch {
      // Retain declared dimensions if image metadata inspection fails on synthetic test fixtures.
    }
  }
  return { mimeType, width, height };
}

/**
 * Resolves the active room asset metadata (including any operator-regenerated
 * room overrides created at or before `publicationCutoff`) so Production Studio
 * snapshots and render descriptors commit to exact room plate hashes and dimensions
 * without downloading image bodies from object storage for receipts with `imageMeta`.
 */
export async function resolvePuzzlerAssetsForCutoff(
  db: Pick<DrizzleDB, "select">,
  versionDigest: string,
  assets: readonly PuzzlerSourceAsset[],
  publicationCutoff?: string,
  pinnedAssetDigests?: Readonly<Record<string, `sha256:${string}`>>,
): Promise<PuzzlerSourceAsset[]> {
  const resolved: PuzzlerSourceAsset[] = [];
  for (const asset of assets) {
    const regenAssetId = asset.id === "spatial_background" ? "main_arena" : asset.id;
    if (pinnedAssetDigests !== undefined) {
      const pinnedSha = pinnedAssetDigests[asset.id];
      if (!pinnedSha) {
        throw new PuzzlerPinnedAssetUnavailableError(`Pinned Puzzler room asset ${asset.id} is missing from snapshot`);
      }
      if (pinnedSha === asset.sha256) {
        resolved.push({ ...asset, url: pinPuzzlerAssetUrl(asset.url, asset.sha256) });
        continue;
      }
      const pinnedRegen = (await findRegeneratedRoomMetadata(db, versionDigest, asset.id, { expectedSha256: pinnedSha }))
        ?? (regenAssetId !== asset.id ? await findRegeneratedRoomMetadata(db, versionDigest, regenAssetId, { expectedSha256: pinnedSha }) : null);
      if (!pinnedRegen) {
        throw new PuzzlerPinnedAssetUnavailableError(`Pinned Puzzler room asset ${asset.id} (${pinnedSha}) is unavailable`);
      }
      const resolvedMeta = await resolveRegeneratedRoomAssetMetadata(pinnedRegen, asset);
      const provenance: CompetitionMediaAsset["provenance"] = /^[a-f0-9]{64}$/.test(pinnedRegen.requestHash)
        ? {
            kind: "generated",
            jobId: pinnedRegen.operationId,
            requestDigest: `sha256:${pinnedRegen.requestHash}`,
          }
        : asset.provenance;
      resolved.push({
        ...asset,
        url: pinPuzzlerAssetUrl(asset.url, pinnedRegen.sha256),
        sha256: pinnedRegen.sha256,
        byteLength: pinnedRegen.byteLength,
        mimeType: resolvedMeta.mimeType,
        width: resolvedMeta.width,
        height: resolvedMeta.height,
        provenance,
      });
      continue;
    }

    const regenerated = (await findRegeneratedRoomMetadata(db, versionDigest, asset.id, { publicationCutoff }))
      ?? (regenAssetId !== asset.id ? await findRegeneratedRoomMetadata(db, versionDigest, regenAssetId, { publicationCutoff }) : null);
    if (!regenerated) {
      resolved.push({ ...asset, url: pinPuzzlerAssetUrl(asset.url, asset.sha256) });
      continue;
    }
    const resolvedMeta = await resolveRegeneratedRoomAssetMetadata(regenerated, asset);
    const provenance: CompetitionMediaAsset["provenance"] = /^[a-f0-9]{64}$/.test(regenerated.requestHash)
      ? {
          kind: "generated",
          jobId: regenerated.operationId,
          requestDigest: `sha256:${regenerated.requestHash}`,
        }
      : asset.provenance;
    resolved.push({
      ...asset,
      url: pinPuzzlerAssetUrl(asset.url, regenerated.sha256),
      sha256: regenerated.sha256,
      byteLength: regenerated.byteLength,
      mimeType: resolvedMeta.mimeType,
      width: resolvedMeta.width,
      height: resolvedMeta.height,
      provenance,
    });
  }
  return resolved;
}

/** The route authorizes the game before and after this immutable, hash-verified read. */
export async function readPuzzlerMedia(
  db: Pick<DrizzleDB, "select">,
  gameId: string,
  assetId: string,
  options?: { expectedSha256?: string; publicationCutoff?: string },
): Promise<{ bytes: Buffer; mimeType: string }> {
  const [match] = await db.select({ versionDigest: schema.puzzlerMatches.versionDigest }).from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, gameId));
  if (!match) throw new Error("Puzzler match has no retained package");
  const [version] = await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, match.versionDigest));
  if (!version) throw new Error("Puzzler package is unavailable");
  const manifest = await readJson(version.manifest) as CompetitionManifest;
  if (packageDigest(manifest) !== match.versionDigest) throw new Error("Puzzler media manifest integrity failure");
  const asset = manifest.presentation?.assets.find(value => value.id === assetId);
  if (!asset) throw new Error("Media is not declared by this frozen package");
  const regenAssetId = asset.id === "spatial_background" ? "main_arena" : asset.id;

  const readPackageAsset = async () => {
    const files = await readJson(version.files) as { path: string; body: StoredPayload<Buffer> }[];
    const refs = files.filter(file => file.path === asset.path);
    if (refs.length !== 1) throw new Error("Puzzler media inventory is invalid");
    const bytes = await readPayload(refs[0]!.body);
    if (bytes.byteLength !== asset.byteLength || byteDigest(bytes) !== asset.sha256) {
      throw new Error("Puzzler media bytes do not match the frozen asset");
    }
    return { bytes, mimeType: asset.mimeType };
  };

  if (options?.expectedSha256) {
    if (asset.sha256 === options.expectedSha256) {
      return readPackageAsset();
    }
    const pinnedRegen = (await findRegeneratedRoomBytes(db, match.versionDigest, asset.id, options))
      ?? (regenAssetId !== asset.id ? await findRegeneratedRoomBytes(db, match.versionDigest, regenAssetId, options) : null);
    if (pinnedRegen) {
      return { bytes: pinnedRegen.bytes, mimeType: pinnedRegen.mimeType };
    }
    throw new Error("Pinned Puzzler media version is unavailable");
  }

  // Operator-regenerated room plates override the rendered room art without mutating
  // the immutable package manifest or invalidating qualification receipts.
  const regenerated = (await findRegeneratedRoomBytes(db, match.versionDigest, asset.id, { publicationCutoff: options?.publicationCutoff }))
    ?? (regenAssetId !== asset.id ? await findRegeneratedRoomBytes(db, match.versionDigest, regenAssetId, { publicationCutoff: options?.publicationCutoff }) : null);
  if (regenerated) return { bytes: regenerated.bytes, mimeType: regenerated.mimeType };
  return readPackageAsset();
}

/** Operator read of a version's room media asset (checking regenerated plates first, then frozen package files). */
export async function readCompetitionVersionMedia(
  db: Pick<DrizzleDB, "select">,
  versionDigest: string,
  assetId: string,
): Promise<{ bytes: Buffer; mimeType: string } | null> {
  const [version] = await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, versionDigest));
  if (!version) return null;
  const manifest = await readJson(version.manifest) as CompetitionManifest;
  if (packageDigest(manifest) !== versionDigest) return null;
  const asset = manifest.presentation?.assets.find(value => value.id === assetId);
  if (!asset) return null;
  const regenAssetId = asset.id === "spatial_background" ? "main_arena" : asset.id;
  const regenerated = (await findRegeneratedRoomBytes(db, versionDigest, asset.id))
    ?? (regenAssetId !== asset.id ? await findRegeneratedRoomBytes(db, versionDigest, regenAssetId) : null);
  if (regenerated) return { bytes: regenerated.bytes, mimeType: regenerated.mimeType };
  const files = await readJson(version.files) as { path: string; body: StoredPayload<Buffer> }[];
  const refs = files.filter(file => file.path === asset.path);
  if (refs.length !== 1) return null;
  const bytes = await readPayload(refs[0]!.body);
  if (bytes.byteLength !== asset.byteLength || byteDigest(bytes) !== asset.sha256) return null;
  return { bytes, mimeType: asset.mimeType };
}
