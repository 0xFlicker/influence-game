import { readFileSync } from "node:fs";
import { join } from "node:path";

// Bundled entries never load the build toolchain. Source checkouts build the
// same SDK directly, independent of which Bun worker first imports the compiler.
function readSdk(): string {
  if (import.meta.path.endsWith(".js")) return readFileSync(join(import.meta.dir, "puzzler/sdk.js"), "utf8");
  const builder: typeof import("./build-sdk") = import.meta.require(join(import.meta.dir, "build-sdk.ts"));
  return builder.bundleSdk();
}

export const sdk = readSdk();
