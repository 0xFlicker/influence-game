import { buildSync } from "esbuild";
import { join } from "node:path";
import { competitionSdkImports } from "../competition-authoring/source-policy";

// Only the trusted engine runs through the file-backed bundler. Bun expands this
// macro at build time so the API image needs neither esbuild nor engine sources.
export function bundleSdk(): string {
  const modules = [...competitionSdkImports.files, ...competitionSdkImports.directories];
  return buildSync({
    stdin: {
      contents: modules.map((path, i) => `import * as m${i} from "./${path}";`).join("\n") +
        "\nexport default {" + modules.map((path, i) => `"${path}":m${i}`).join(",") + "};",
      resolveDir: join(import.meta.dir, "../../../engine/src"),
    },
    absWorkingDir: import.meta.dir,
    alias: { "node:crypto": join(import.meta.dir, "digest.ts") },
    platform: "browser", target: "es2022", format: "iife", globalName: "sdk",
    bundle: true, write: false, minify: true, legalComments: "none",
  }).outputFiles[0]!.text;
}
