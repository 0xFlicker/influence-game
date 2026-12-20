import { sdk } from "../competition-sandbox/sdk";
import { sdkTypesJson } from "../competition-sandbox/sdk-types";
import { resolve } from "node:path";
import { competitionBackgrounds } from "@influence/engine/competitions/backgrounds";
import { buildTrustedPuzzlerPreviewScript, buildTrustedPuzzlerRenderer } from "../services/puzzler/renderer-build";
import { readCompetitionBackground } from "../services/competitions/authoring/background";
import { buildCodexKit } from "../services/competitions/authoring/codex-workspace";

const root = resolve(import.meta.dir, "../../../..");
const target = resolve(root, "packages/api/dist/puzzler");
const renderer = await buildTrustedPuzzlerRenderer(root);
const preview = await buildTrustedPuzzlerPreviewScript(root);
await Bun.write(resolve(target, "sdk.js"), sdk);
await Bun.write(resolve(target, "sdk-types.json"), sdkTypesJson);
await Bun.write(resolve(target, "renderer.js"), renderer.bytes);
await Bun.write(resolve(target, "preview.js"), preview);
await Bun.write(resolve(target, "author.zip"), await buildCodexKit(root, renderer.bytes));
for (const room of competitionBackgrounds) {
  const { bytes } = await readCompetitionBackground(root, room.id);
  await Bun.write(resolve(target, "packages/web/public/visual", room.id + "." + room.extension), bytes);
}
