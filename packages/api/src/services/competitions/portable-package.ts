import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { competitionComponentCatalogDigest } from "@influence/engine/competitions/components";
import { competitionSeatCount, type CompetitionMediaAsset } from "@influence/engine/competitions/manifest";
import { competitionBackgrounds, type CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import { assertArtifactPath, byteDigest } from "@influence/engine/competitions/package-integrity";
import { canonicalDigest, digestSchema, objectSchema, validateValue, type Digest } from "@influence/engine/competitions/schemas";
import { outcomeRequirementSchema, type OutcomeRequirement } from "@influence/engine/competitions/result";
import { readCandidateSources, validateCandidateSourcePackage } from "../../competition-authoring/check-source";
import { readCompetitionBackground } from "./authoring/background";
import { decodeCompetitionDesign } from "./authoring/conformance";
import { prepareCompetitionImages, validateCompetitionCandidateSources } from "./package-build";
import { freezeCompetitionFixtures } from "./qualification/fixtures";

const required = ["brief.md", "catalog.json", "design.json", "fixtures.json", "package.json"] as const;
const lockPath = "puzzler.lock.json";
const maxFiles = 256;
export const maxPackageBytes = 32 * 1024 * 1024;
const id = { type: "string", minLength: 1, maxLength: 120 };
const fileIdentity = objectSchema({ path: id, sha256: digestSchema, byteLength: { type: "integer", minimum: 0, maximum: maxPackageBytes } });
const exampleSchema = objectSchema({ description: { type: "string", minLength: 1 }, expected: { type: "string", minLength: 1 } });
const catalogSchema = objectSchema({ seatCount: competitionSeatCount, outcome: outcomeRequirementSchema,
  backgroundId: { enum: competitionBackgrounds.map(room => room.id) },
  example: exampleSchema, additionalExamples: { type: "array", maxItems: 15, items: exampleSchema } }, ["backgroundId", "additionalExamples"]);
export interface PortableCatalog {
  seatCount: number;
  outcome: OutcomeRequirement;
  backgroundId?: CompetitionBackgroundId;
  example: { description: string; expected: string };
  additionalExamples?: { description: string; expected: string }[];
}
type Files = Record<string, Uint8Array>;
export interface PortableLock {
  format: 1; slug: string; sdk: 3; protocol: 1; compiler: Digest; components: Digest; background: Digest;
  files: { path: string; sha256: Digest; byteLength: number }[];
}
const lockSchema = objectSchema({ format: { const: 1 }, slug: { ...id, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" },
  sdk: { const: 3 }, protocol: { const: 1 }, compiler: digestSchema, components: digestSchema, background: digestSchema,
  files: { type: "array", minItems: required.length + 3, maxItems: maxFiles, items: fileIdentity } });

const roomAssetSchema = objectSchema({
  id: id,
  role: { const: "background" },
  path: { type: "string", pattern: "^assets/rooms/[a-zA-Z0-9_-]{1,64}\\.(?:png|jpg|jpeg|webp)$" },
  sha256: digestSchema,
  byteLength: { type: "integer", minimum: 1, maximum: maxPackageBytes },
  mimeType: { enum: ["image/png", "image/jpeg", "image/webp"] },
  width: { type: "integer", minimum: 16, maximum: 4096 },
  height: { type: "integer", minimum: 16, maximum: 4096 },
  audience: { const: "all" },
  provenance: {
    oneOf: [
      objectSchema({ kind: { const: "library" }, libraryId: id }),
      objectSchema({ kind: { const: "generated" }, jobId: id, requestDigest: digestSchema }),
    ],
  },
});
const roomsManifestSchema = objectSchema({
  version: { const: 1 },
  assets: { type: "array", minItems: 1, maxItems: 24, items: roomAssetSchema },
});

const decoder = new TextDecoder("utf-8", { fatal: true });
const encode = (value: string) => Buffer.from(value, "utf8");
function json(files: Files, path: string) { return JSON.parse(decoder.decode(files[path])) as unknown; }
function orderedPaths(files: Files) { return Object.keys(files).sort(); }
function inventory(files: Files) {
  return orderedPaths(files).filter(path => path !== lockPath).map(path => ({ path, byteLength: files[path]!.byteLength, sha256: byteDigest(files[path]!) }));
}
export function validatePortablePath(path: string) {
  assertArtifactPath(path);
  if (path.length > 120 || path.split("/").some(part => part.startsWith(".") || part.startsWith("auth.json.") || part === "node_modules")) throw new Error("Unsupported package path: " + path);
  if (/^presenter\/[a-zA-Z0-9_-]{1,90}\.(ts|js)$/.test(path)) return;
  if (path === "assets/rooms.json" || /^assets\/rooms\/[a-zA-Z0-9_-]{1,64}\.(?:png|jpg|jpeg|webp)$/.test(path)) return;
  if (path !== lockPath && !(required as readonly string[]).includes(path)
    && !(path.startsWith("source/") && /\.(?:ts|js)$/.test(path))) throw new Error("Undeclared package file type");
}
function readFiles(bytes: Uint8Array) {
  if (bytes.byteLength < 22 || bytes.byteLength > maxPackageBytes) throw new Error("Invalid Puzzler ZIP size");
  const seen = new Set<string>();
  let expanded = 0;
  return unzipSync(bytes, { filter(file) {
    if (file.name.endsWith("/")) {
      const dir = file.name.slice(0, -1);
      assertArtifactPath(dir);
      if (file.originalSize || !(dir === "presenter" || dir === "source" || dir.startsWith("source/") || dir === "assets" || dir === "assets/rooms")) throw new Error("Invalid package directory");
      return false;
    }
    validatePortablePath(file.name);
    expanded += Math.max(file.size, file.originalSize);
    if (seen.has(file.name) || seen.size >= maxFiles || expanded > maxPackageBytes || file.size > bytes.byteLength || !Number.isSafeInteger(expanded)) throw new Error("Invalid Puzzler ZIP inventory");
    seen.add(file.name);
    return true;
  } });
}

function validateContents(files: Files, lock: PortableLock) {
  if (canonicalDigest(inventory(files)) !== canonicalDigest(lock.files)) throw new Error("Portable package file inventory or hash differs from its lock");
  for (const path of required) if (!Object.hasOwn(files, path)) throw new Error("Missing portable package file: " + path);
  const catalog = validateValue<PortableCatalog>(catalogSchema, json(files, "catalog.json"), "portable game catalog");
  const design = decodeCompetitionDesign(json(files, "design.json"));
  if (design.issues.length) throw new Error("Competition design has unresolved findings");
  const brief = decoder.decode(files["brief.md"]);
  if (!brief.trim()) throw new Error("Portable brief is empty");
  const entries = validateCandidateSourcePackage(json(files, "package.json")).entries;
  const sourceFiles = orderedPaths(files).filter(p => p.startsWith("source/")).map(path => ({ path: path.slice(7), content: decoder.decode(files[path]) }));
  validateCompetitionCandidateSources({ sourceFiles, entries });
  const fixtures = freezeCompetitionFixtures(json(files, "fixtures.json"), design.rules.map(rule => rule.id), canonicalDigest(design));
  const roomPaths = orderedPaths(files).filter(p => p.startsWith("assets/rooms/"));
  let roomAssets: { asset: CompetitionMediaAsset; bytes: Uint8Array }[] | undefined;
  if (Object.hasOwn(files, "assets/rooms.json")) {
    const parsedRooms = validateValue<{ version: 1; assets: CompetitionMediaAsset[] }>(roomsManifestSchema, json(files, "assets/rooms.json"), "portable room assets");
    const ids = new Set<string>();
    const declaredPaths = new Set<string>();
    roomAssets = parsedRooms.assets.map(asset => {
      if (ids.has(asset.id)) throw new Error("Duplicate portable room asset ID: " + asset.id);
      ids.add(asset.id);
      declaredPaths.add(asset.path);
      const assetBytes = files[asset.path];
      if (!assetBytes) throw new Error("Missing portable room asset file: " + asset.path);
      if (assetBytes.byteLength !== asset.byteLength || byteDigest(assetBytes) !== asset.sha256) {
        throw new Error("Portable room asset digest mismatch: " + asset.path);
      }
      return { asset, bytes: assetBytes };
    });
    if (roomPaths.some(p => !declaredPaths.has(p))) throw new Error("Undeclared portable room asset file");
  } else if (roomPaths.length > 0) {
    throw new Error("Portable room assets require assets/rooms.json");
  }
  const sourceDigest = canonicalDigest(lock);
  const overlay = orderedPaths(files).filter(path => path.startsWith("presenter/"));
  if (overlay.length > 1) throw new Error("A portable presenter requires a single entry module");
  const path = overlay[0];
  const presenter = path ? { path: path.slice("presenter/".length), content: decoder.decode(files[path]) } : undefined;
  if (presenter && (!presenter.content.trim() || sourceFiles.some(file => file.path === presenter.path))) {
    throw new Error("The separate presentation entry must not replace a game file");
  }
  const baseDigest = presenter ? canonicalDigest({ ...lock, files: lock.files.filter(file => file.path !== path) }) : sourceDigest;
  return { lock, files, brief, entries, sourceFiles, catalog, design, fixtures, sourceDigest, baseDigest, presenter, ...(roomAssets && { roomAssets }) };
}
export type PortablePackage = ReturnType<typeof validateContents>;

export function parsePortablePackage(bytes: Uint8Array): PortablePackage {
  const files = readFiles(bytes);
  if (!Object.hasOwn(files, lockPath)) throw new Error("Missing puzzler.lock.json");
  const lock = validateValue<PortableLock>(lockSchema, json(files, lockPath), "Puzzler package lock");
  if (lock.components !== competitionComponentCatalogDigest) throw new Error("This House installation does not provide the locked component catalog");
  return validateContents(files, lock);
}

/** This describes the compiler implementation independently from the host CPU and ECR image. */
async function compilerDigest(root: string) {
  return (await prepareCompetitionImages(root)).buildImage;
}
export async function verifyPortableDependencies(root: string, pkg: PortablePackage) {
  const [compiler, room] = await Promise.all([compilerDigest(root), readCompetitionBackground(root, pkg.catalog.backgroundId)]);
  if (compiler !== pkg.lock.compiler) throw new Error("The locked Puzzler compiler is unavailable in this installation");
  if (room.asset.sha256 !== pkg.lock.background) throw new Error("The locked House background is unavailable in this installation");
}
function archive(files: Files, metadata: Omit<PortableLock,"files">) {
  const lock = { ...metadata, files: inventory(files) };
  return zipSync({ ...files, [lockPath]: encode(JSON.stringify(lock, null, 2) + "\n") }, { level: 1, mtime: new Date(2000, 0, 1) });
}
export async function packSourceFiles(root: string, slug: string, files: Files) {
  const catalog = validateValue<PortableCatalog>(catalogSchema, json(files, "catalog.json"));
  const [compiler, room] = await Promise.all([compilerDigest(root), readCompetitionBackground(root, catalog.backgroundId)]);
  const bytes = archive(files, { format: 1, slug, sdk: 3, protocol: 1,
    compiler, components: competitionComponentCatalogDigest, background: room.asset.sha256 });
  parsePortablePackage(bytes);
  return bytes;
}

export async function packPortableDirectory(root: string, directory: string) {
  const items = await readdir(directory, { withFileTypes: true });
  if (!(await lstat(directory)).isDirectory()) throw new Error("Expected a portable game source directory");
  for (const item of items) {
    if (item.name === ".git" || item.name === ".gitignore") continue;
    if (item.name === "source" || item.name === "presenter") {
      if (!item.isDirectory()) throw new Error("Package source must be an ordinary directory");
    } else if (![...required, lockPath].includes(item.name) || !item.isFile()) throw new Error("Unexpected package member: " + item.name);
  }
  const previous = items.some(i => i.name === lockPath)
    ? validateValue<PortableLock>(lockSchema, JSON.parse(await readFile(join(directory, lockPath), "utf8")), "Puzzler package lock") : null;
  const files: Files = Object.fromEntries(await Promise.all(required.map(async name => [name, await readFile(join(directory, name))])));
  for (const file of await readCandidateSources(join(directory, "source"))) {
    const name = "source/" + file.path;
    validatePortablePath(name);
    files[name] = encode(file.content);
  }
  if (items.some(i => i.name === "presenter")) {
    for (const file of await readCandidateSources(join(directory, "presenter"))) {
      const name = "presenter/" + file.path;
      validatePortablePath(name);
      files[name] = encode(file.content);
    }
  }
  return packSourceFiles(root, previous?.slug ?? basename(directory), files);
}

/** Keep the original frozen lock and inventory independent from an optional
 * presenter. An imported overlay is always a proposal in this installation. */
export function archiveWithPresenter(pkg: PortablePackage, presenter?: { path: string; content: string }) {
  const files = Object.fromEntries(Object.entries(pkg.files).filter(([p]) => p !== lockPath && !p.startsWith("presenter/")));
  if (presenter) files["presenter/" + presenter.path] = encode(presenter.content);
  const { files: _inventory, ...metadata } = pkg.lock;
  const bytes = archive(files, metadata);
  if (parsePortablePackage(bytes).baseDigest !== pkg.baseDigest) throw new Error("Presentation changed the base game identity");
  return bytes;
}
