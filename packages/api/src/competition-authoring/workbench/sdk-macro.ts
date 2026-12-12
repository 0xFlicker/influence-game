import { readFileSync } from "node:fs";
import { join } from "node:path";
import { competitionSdkImports } from "../source-policy";

// Embed only the SDK's allowed code. There is no checkout in the authoring environment.
export function sdkReferences(): Record<string, string> {
  const root = join(import.meta.dir, "../../../../engine/src");
  const modules = [
    ...competitionSdkImports.files,
    ...competitionSdkImports.directories.map(path => path + "/index"),
    "competitions/communication/phase", "competitions/communication/policy",
  ];
  return Object.fromEntries(modules.map(path => [
    path.slice("competitions/".length).replace(/\/index$/, ""),
    readFileSync(join(root, path + ".ts"), "utf8"),
  ]));
}
