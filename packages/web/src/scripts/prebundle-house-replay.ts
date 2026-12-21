import { resolve } from "node:path";
import { ensureHouseReplayBaseBundle } from "../lib/replay-export/render";

const webRoot = resolve(import.meta.dir, "../..");
const outDir = process.env.HOUSE_REPLAY_PREBUNDLED_DIR?.trim() || resolve(webRoot, ".house-replay-bundle");

const started = Date.now();
const result = await ensureHouseReplayBaseBundle({
  rootDir: webRoot,
  outDir,
  forceRebuild: true,
});
console.log(
  `Prebundled HouseReplay (${result.digest.slice(0, 12)}) to ${result.bundleDir} in ${Date.now() - started}ms`,
);
