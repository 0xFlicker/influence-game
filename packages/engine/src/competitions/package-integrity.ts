import { competitionSeatCount } from "./manifest";
import { createHash } from "node:crypto";
import { canonicalDigest, assertConcreteSchema, validateValue, objectSchema, digestSchema, idSchema, type Digest } from "./schemas";
import { operations, roleForOperation, type OperationContract, type OperationContracts } from "./protocol";
import type { CompetitionManifest, PackageFile } from "./manifest";
import { assertMinglePolicy, communicationPhasePolicySchema, minglePolicySchema, type MinglePolicy } from "./communication";
export function byteDigest(bytes: Uint8Array | string): Digest { return `sha256:${createHash("sha256").update(bytes).digest("hex")}`; }
export function assertArtifactPath(path: string): void {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0") || path.split("/").some(part => !part || part === "." || part === "..") || path.includes(":")) throw new Error("Unsafe package artifact path");
}
const packageFileSchema = objectSchema({ path: idSchema, role: { enum: ["rules", "context", "presentation", "source", "handoff", "asset"] }, sha256: digestSchema, byteLength: { type: "integer", minimum: 0 } });
export function validateInventory(files: PackageFile[]): void {
  const seen = new Set<string>();
  for (const file of files) {
    validateValue(packageFileSchema, file, "package file");
    assertArtifactPath(file.path);
    if (seen.has(file.path)) throw new Error("Duplicate package artifact path");
    seen.add(file.path);
  }
}
export function validateOperationContracts(contracts: OperationContracts): void {
  if (!contracts || Object.keys(contracts).length !== operations.length || Object.keys(contracts).some(key => !operations.includes(key as typeof operations[number]))) throw new Error("Incomplete or unknown operation contracts");
  for (const operation of operations) {
    const contract = contracts[operation];
    if (!contract || Object.keys(contract).sort().join(",") !== "inputSchema,outputSchema") throw new Error(`Invalid ${operation} contract`);
    assertConcreteSchema(contract.inputSchema); assertConcreteSchema(contract.outputSchema);
  }
}

/** SDK packages expose the lookup envelope only when the author implemented it.
 * The sandbox checks each concrete input and result against that envelope. */
export function assertMingleLookupSupport(policy: MinglePolicy, context: OperationContract): void {
  if (!policy.tools?.length) return;
  for (const schema of [context.inputSchema, context.outputSchema]) {
    const variants = "oneOf" in schema ? schema.oneOf : "anyOf" in schema ? schema.anyOf : undefined;
    if (!Array.isArray(variants) || !variants.some(branch => branch.properties?.kind?.const === "lookup")) {
      throw new Error(`Mingle policy ${policy.id} declares tools but the package does not provide a lookup contract`);
    }
  }
}

const manifestProperties = { protocolVersion: { const: 1 }, packageId: idSchema,
    title: idSchema, version: idSchema, handoffDigest: digestSchema, buildImage: digestSchema, runtimeImage: digestSchema,
    platform: { const: "wasm32" }, rendererDigest: digestSchema,
    entries: objectSchema({ rules: idSchema, context: idSchema, presentation: idSchema }),
    files: { type: "array", minItems: 3, items: packageFileSchema },
  };
const mediaAssetsSchema = { type: "array", minItems: 1, items: objectSchema({
    id: idSchema, role: { const: "background" }, path: idSchema, sha256: digestSchema, byteLength: { type: "integer", minimum: 1 }, mimeType: { enum: ["image/jpeg", "image/png", "image/webp"] }, width: { type: "integer", minimum: 1 }, height: { type: "integer", minimum: 1 }, audience: { const: "all" },
    provenance: { oneOf: [objectSchema({ kind: { const: "library" }, libraryId: idSchema }), objectSchema({ kind: { const: "generated" }, jobId: idSchema, requestDigest: digestSchema })] },
  }) };
// These host-owned schema identities are finite. Values and schema bodies
// are still checked every time; accepted package digests are never memoized.
const sceneManifestSchema = objectSchema({ ...manifestProperties, sdkVersion: { const: "3" },
  game: objectSchema({ seatCount: competitionSeatCount, criteriaId: idSchema, tiePolicyId: idSchema,
    config: { type: "object" }, communication: { type: "array", items: { oneOf: [communicationPhasePolicySchema, minglePolicySchema] } } }),
  presentation: objectSchema({ version: { const: 3 }, viewContract: { const: "scene.v1" }, backgroundAssetId: idSchema, assets: mediaAssetsSchema }),
});
export function validateManifest(manifest: CompetitionManifest): void {
  // Schema bodies receive a separate closed-schema meta-validation below.
  const { contracts, ...metadata } = manifest;
  validateValue(sceneManifestSchema, metadata, "package manifest");
  if (new Set(manifest.game.communication.map(policy => policy.id)).size !== manifest.game.communication.length) throw new Error("Duplicate communication phase policy");
  validateInventory(manifest.files); validateOperationContracts(contracts);
  for (const policy of manifest.game.communication) {
    if ("windows" in policy) continue;
    assertMinglePolicy(policy);
    assertMingleLookupSupport(policy, contracts.compose_context);
  }
  for (const role of ["rules", "context", "presentation"] as const) {
    if (!manifest.files.some(file => file.path === manifest.entries[role] && file.role === role)) throw new Error(`Missing ${role} bundle`);
  }
  for (const operation of operations) if (!manifest.entries[roleForOperation(operation)]) throw new Error("Missing operation bundle");
  const { assets, backgroundAssetId } = manifest.presentation;
  if (new Set(assets.map(asset => asset.id)).size !== assets.length || !assets.some(asset => asset.id === backgroundAssetId)) throw new Error("Invalid presentation asset identity");
  for (const asset of assets) if (!manifest.files.some(file => file.role === "asset" && file.path === asset.path && file.sha256 === asset.sha256 && file.byteLength === asset.byteLength)) throw new Error("Presentation media is not in the verified package inventory");
}
export function packageDigest(manifest: CompetitionManifest): Digest {
  validateManifest(manifest);
  return canonicalDigest({ ...manifest, files: [...manifest.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) });
}
