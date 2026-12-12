import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { BundleRole } from "@influence/engine/competitions/protocol";
import type { BuiltCompetitionPackage, CompetitionManifest, CompetitionPresentationManifest, PackageFile } from "@influence/engine/competitions/manifest";
import { assertArtifactPath, byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import { canonicalDigest, type Digest } from "@influence/engine/competitions/schemas";
import { validateHouseHandoff, type DesignInputManifest, type HouseHandoff } from "@influence/engine/competitions/handoff";
import { CandidateCompilationError, compilePlugin, compilerDigest } from "../../competition-sandbox/compiler";
import { runtimeDigest } from "../../competition-sandbox/vm";
import { verifyInstalledPackage } from "./sandbox";

export interface CompetitionImages { buildImage: Digest; runtimeImage: Digest; platform: "wasm32" }
export async function prepareCompetitionImages(_repositoryRoot: string): Promise<CompetitionImages> {
  return { buildImage: compilerDigest, runtimeImage: runtimeDigest, platform: "wasm32" };
}

export interface BuildCompetitionInput {
  sourceFiles: { path: string; content: string }[];
  entries: Record<BundleRole, string>;
  packageId: string;
  title: string;
  version: string;
  handoffDigest: Digest;
  handoff: { specification: string; envelope: HouseHandoff; inputManifest: DesignInputManifest };
  rendererDigest: Digest;
  outputDirectory: string;
  images: CompetitionImages;
  presentation: { manifest: CompetitionPresentationManifest; files: { path: string; bytes: Uint8Array }[] };
  game: CompetitionManifest["game"];
}
/** Only candidate-owned path/data validation belongs to the repair lane. */
export function validateCompetitionCandidateSources(input: Pick<BuildCompetitionInput, "sourceFiles" | "entries">): void {
  const seen = new Set<string>();
  for (const file of input.sourceFiles) {
    try { assertArtifactPath(file.path); }
    catch (cause) { throw new CandidateCompilationError("source", "Invalid candidate source path: " + file.path, { cause }); }
    if (seen.has(file.path) || !/\.(?:ts|js)$/.test(file.path)) throw new CandidateCompilationError("source", "Invalid or duplicate source file: " + file.path);
    seen.add(file.path);
  }
  for (const path of seen) {
    const parts = path.split("/");
    if (parts.some((_, index) => index > 0 && seen.has(parts.slice(0, index).join("/")))) throw new CandidateCompilationError("source", "Candidate source has a file/directory conflict: " + path);
  }
  for (const path of Object.values(input.entries)) {
    try { assertArtifactPath(path); }
    catch (cause) { throw new CandidateCompilationError("entries", "Invalid candidate entry path: " + path, { cause }); }
    if (!seen.has(path)) throw new CandidateCompilationError("entries", "Entry absent from frozen source snapshot: " + path);
  }
}
export async function buildCompetitionPackage(input: BuildCompetitionInput): Promise<BuiltCompetitionPackage> {
  validateHouseHandoff(input.handoff.envelope, input.handoff.inputManifest, input.handoff.specification);
  if (canonicalDigest(input.handoff.envelope) !== input.handoffDigest) throw new Error("Build handoff digest mismatch");
  validateCompetitionCandidateSources(input);
  if (input.images.buildImage !== compilerDigest || input.images.runtimeImage !== runtimeDigest || input.images.platform !== "wasm32") {
    throw new Error("Competition compiler or runtime identity mismatch");
  }
  const handoffFiles = [
    { path: "handoff/specification.md", content: input.handoff.specification },
    { path: "handoff/envelope.json", content: JSON.stringify(input.handoff.envelope) },
    { path: "handoff/input.json", content: JSON.stringify(input.handoff.inputManifest) },
  ];
  const { bundles, contracts } = await compilePlugin(input.sourceFiles, input.entries);
  const destination = resolve(input.outputDirectory);
  await mkdir(destination, { recursive: true });
  if ((await readdir(destination)).length !== 0) throw new Error("Package output directory must be empty");
  const files: PackageFile[] = [];
  async function add(path: string, role: PackageFile["role"], bytes: string | Uint8Array) {
    assertArtifactPath(path);
    await mkdir(dirname(join(destination, path)), { recursive: true });
    await writeFile(join(destination, path), bytes, { flag: "wx" });
    files.push({ path, role, sha256: byteDigest(bytes), byteLength: Buffer.byteLength(bytes) });
  }
  for (const role of ["rules", "context", "presentation"] as const) await add(role + ".js", role, bundles[role]);
  for (const file of handoffFiles) await add(file.path, "handoff", file.content);
  for (const file of input.sourceFiles) await add("source/" + file.path, "source", file.content);
  if (input.presentation.files.length !== input.presentation.manifest.assets.length) throw new Error("Incomplete presentation media inventory");
  for (const file of input.presentation.files) {
    if (!file.path.startsWith("assets/")) throw new Error("Invalid presentation media path");
    await add(file.path, "asset", file.bytes);
  }
  const manifest: CompetitionManifest = {
    protocolVersion: 1, sdkVersion: "3", packageId: input.packageId, title: input.title, version: input.version,
    handoffDigest: input.handoffDigest, rendererDigest: input.rendererDigest, ...input.images,
    entries: { rules: "rules.js", context: "context.js", presentation: "presentation.js" }, contracts,
    files: files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    presentation: input.presentation.manifest, game: input.game,
  };
  const artifact = { manifest, packageDigest: packageDigest(manifest), directory: destination };
  await verifyInstalledPackage(artifact);
  return artifact;
}
