import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { competitionBackgrounds, defaultCompetitionBackgroundId, type CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { CompetitionMediaAsset } from "@influence/engine/competitions/manifest";
import { byteDigest } from "@influence/engine/competitions/package-integrity";

export function resolveCompetitionBackground(id: CompetitionBackgroundId = defaultCompetitionBackgroundId) {
  const selection = competitionBackgrounds.find(room => room.id === id);
  if (!selection) throw new Error("Unknown House room background");
  return selection;
}

export async function readCompetitionBackground(repositoryRoot: string, id?: CompetitionBackgroundId) {
  const selection = resolveCompetitionBackground(id);
  const bytes = await readFile(join(repositoryRoot, "packages/web/public/visual", `${selection.id}.${selection.extension}`));
  const metadata = await sharp(bytes).metadata();
  if (metadata.format !== selection.format || !metadata.width || !metadata.height) throw new Error("The selected House room background could not be read");
  const asset: CompetitionMediaAsset = {
    id: "spatial_background", role: "background", path: `assets/spatial-background.${selection.extension}`,
    sha256: byteDigest(bytes), byteLength: bytes.byteLength, mimeType: selection.mimeType,
    width: metadata.width, height: metadata.height, audience: "all", provenance: { kind: "library", libraryId: selection.id },
  };
  return { asset, bytes };
}
