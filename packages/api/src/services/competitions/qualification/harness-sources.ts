import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonicalDigest, type Digest } from "@influence/engine/competitions/schemas";

// Dockerfile.api ships these two trusted checker files beside the server bundles.
// Only qualification needs them. Ordinary game readers must load independently.
let digest: Digest | undefined;
export function fixtureHarnessDigest(): Digest {
  return digest ??= canonicalDigest(["fixtures.ts", "fixture-runner.ts"].map(path => ({
    path,
    digest: "sha256:" + createHash("sha256").update(readFileSync(new URL(path, import.meta.url))).digest("hex"),
  })));
}
