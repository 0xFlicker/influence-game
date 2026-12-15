import { and, desc, eq, sql } from "drizzle-orm";
import type { CompetitionManifest, CompetitionMediaAsset, ScenePresentationManifest } from "@influence/engine/competitions/manifest";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import type { PuzzlerAudience } from "./journal";
import { schema, type DrizzleDB } from "../../db";
import { loadPayloads, readJson, readPayload, type StoredPayload } from "../payload-storage";

export type PuzzlerSourceAsset = Omit<CompetitionMediaAsset, "path" | "audience"> & { url: string };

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

export function puzzlerSourceAssets(manifest: CompetitionManifest, gameId: string, audience: PuzzlerAudience): PuzzlerSourceAsset[] {
  return (manifest.presentation?.assets ?? []).map(({ path: _path, audience: _audience, ...asset }) => ({ ...asset,
    url: `/api/puzzler/${encodeURIComponent(gameId)}/assets/${encodeURIComponent(asset.id)}?audience=${audience.kind}${audience.kind === "seat" ? `&seat=${encodeURIComponent(audience.playerId)}` : ""}` }));
}

function detectRoomMime(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return "image/png";
}

async function latestRegeneratedRoom(
  db: Pick<DrizzleDB, "select">,
  versionDigest: string,
  assetId: string,
): Promise<{ bytes: Buffer; mimeType: "image/png" | "image/jpeg" | "image/webp" } | null> {
  const prefix = `puzzler-room-regen:${versionDigest}:${assetId}:`;
  const candidates = await db
    .select({
      operationId: schema.visualRenderOperations.id,
      generation: schema.visualRenderOperations.generation,
    })
    .from(schema.visualRenderOperations)
    .where(sql`starts_with(${schema.visualRenderOperations.operationKey}, ${prefix})`)
    .orderBy(desc(schema.visualRenderOperations.createdAt))
    .limit(5);
  for (const op of candidates) {
    const rows = await loadPayloads(
      db.select().from(schema.visualRenderAttempts).where(
        and(
          eq(schema.visualRenderAttempts.operationId, op.operationId),
          eq(schema.visualRenderAttempts.generation, op.generation),
        ),
      ),
    );
    const completed = rows.find(
      entry => entry.image !== null && entry.receipt !== null && !entry.receipt.failure && !entry.receipt.chargeUncertain,
    );
    if (completed?.image) {
      const bytes = Buffer.from(completed.image);
      if (completed.imageHash && byteDigest(bytes) !== `sha256:${completed.imageHash}`) continue;
      return { bytes, mimeType: detectRoomMime(bytes) };
    }
  }
  return null;
}

/** The route authorizes the game before and after this immutable, hash-verified read. */
export async function readPuzzlerMedia(db: Pick<DrizzleDB, "select">, gameId: string, assetId: string): Promise<{ bytes: Buffer; mimeType: string }> {
  const [match] = await db.select({ versionDigest: schema.puzzlerMatches.versionDigest }).from(schema.puzzlerMatches).where(eq(schema.puzzlerMatches.gameId, gameId));
  if (!match) throw new Error("Puzzler match has no retained package");
  const [version] = await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, match.versionDigest));
  if (!version) throw new Error("Puzzler package is unavailable");
  const manifest = await readJson(version.manifest) as CompetitionManifest;
  if (packageDigest(manifest) !== match.versionDigest) throw new Error("Puzzler media manifest integrity failure");
  const asset = manifest.presentation?.assets.find(value => value.id === assetId);
  if (!asset) throw new Error("Media is not declared by this frozen package");
  // Operator-regenerated room plates override the rendered room art without mutating
  // the immutable package manifest or invalidating qualification receipts.
  const regenAssetId = asset.id === "spatial_background" ? "main_arena" : asset.id;
  const regenerated = (await latestRegeneratedRoom(db, match.versionDigest, asset.id))
    ?? (regenAssetId !== asset.id ? await latestRegeneratedRoom(db, match.versionDigest, regenAssetId) : null);
  if (regenerated) return regenerated;
  const files = await readJson(version.files) as { path: string; body: StoredPayload<Buffer> }[];
  const refs = files.filter(file => file.path === asset.path);
  if (refs.length !== 1) throw new Error("Puzzler media inventory is invalid");
  const bytes = await readPayload(refs[0]!.body);
  if (bytes.byteLength !== asset.byteLength || byteDigest(bytes) !== asset.sha256) throw new Error("Puzzler media bytes do not match the frozen asset");
  return { bytes, mimeType: asset.mimeType };
}
