import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SdkTypeBundle } from "./build-sdk-types";
export type { SdkTypeBundle };

// Bundled entries never read the engine source tree or node_modules/typescript/lib.
// Source checkouts assemble the same virtual SDK + ES2022 lib bundle directly.
function readSdkTypesJson(): string {
  if (import.meta.path.endsWith(".js")) {
    return readFileSync(join(import.meta.dir, "puzzler/sdk-types.json"), "utf8");
  }
  const builder: typeof import("./build-sdk-types") = import.meta.require(
    join(import.meta.dir, "build-sdk-types.ts"),
  );
  return builder.bundleSdkTypesJson();
}

export const sdkTypesJson = readSdkTypesJson();
export const sdkTypes: SdkTypeBundle = JSON.parse(sdkTypesJson) as SdkTypeBundle;
