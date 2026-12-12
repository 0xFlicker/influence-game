import { eq } from "drizzle-orm";
import type { CompetitionManifest, CompetitionMediaAsset, ScenePresentationManifest } from "@influence/engine/competitions/manifest";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import type { PuzzlerAudience } from "./journal";
import { schema, type DrizzleDB } from "../../db";
import { readJson, readPayload, type StoredPayload } from "../payload-storage";

export type PuzzlerSourceAsset = Omit<CompetitionMediaAsset, "path" | "audience"> & { url: string };
export function resolveSceneBackground(presentation: ScenePresentationManifest, reference?: string): string {
  if (reference === undefined) return presentation.backgroundAssetId;
  if (presentation.assets.some(asset => asset.id === reference)) return reference;
  const rooms = presentation.assets.filter(asset => asset.provenance.kind === "library" && asset.provenance.libraryId === reference);
  if (rooms.length === 0) throw new Error("Scene background is not declared by the frozen package");
  if (rooms.length > 1) throw new Error("Scene background matches multiple assets in the frozen package");
  return rooms[0]!.id;
}

export function puzzlerSourceAssets(manifest: CompetitionManifest, gameId: string, audience: PuzzlerAudience): PuzzlerSourceAsset[] {
  return (manifest.presentation?.assets ?? []).map(({ path: _path, audience: _audience, ...asset }) => ({ ...asset,
    url: `/api/puzzler/${encodeURIComponent(gameId)}/assets/${encodeURIComponent(asset.id)}?audience=${audience.kind}${audience.kind === "seat" ? `&seat=${encodeURIComponent(audience.playerId)}` : ""}` }));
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
  const files = await readJson(version.files) as { path: string; body: StoredPayload<Buffer> }[];
  const refs = files.filter(file => file.path === asset.path);
  if (refs.length !== 1) throw new Error("Puzzler media inventory is invalid");
  const bytes = await readPayload(refs[0]!.body);
  if (bytes.byteLength !== asset.byteLength || byteDigest(bytes) !== asset.sha256) throw new Error("Puzzler media bytes do not match the frozen asset");
  return { bytes, mimeType: asset.mimeType };
}
