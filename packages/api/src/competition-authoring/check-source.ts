import { lstat, readFile, readdir } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { assertArtifactPath } from "@influence/engine/competitions/package-integrity";
import { objectSchema, validateValue } from "@influence/engine/competitions/schemas";
import type { BundleRole } from "@influence/engine/competitions/protocol";
import type { SourceFile } from "./source-policy";

const roles: BundleRole[] = ["rules", "context", "presentation"];
const id = { type: "string", minLength: 1 };
export interface CandidateSourcePackage { version: 1; entries: Record<BundleRole, string> }
export const candidateSourcePackageSchema = objectSchema({ version: { type: "integer", const: 1 }, entries: objectSchema({ rules: id, context: id, presentation: id }) });
export function validateCandidateSourcePackage(value: unknown): CandidateSourcePackage {
  const manifest = validateValue<CandidateSourcePackage>(candidateSourcePackageSchema, value, "candidate source package");
  for (const entry of Object.values(manifest.entries)) {
    assertArtifactPath(entry);
    if (![".ts", ".js"].includes(extname(entry))) throw new Error("Candidate entries must be TypeScript or JavaScript source files");
  }
  if (new Set(Object.values(manifest.entries)).size !== roles.length) throw new Error("Each role must have its own source entry");
  return manifest;
}
/** Data-only inspection is safe to unit-test outside the authoring sandbox. */
export async function readCandidateSources(sourceRoot: string): Promise<SourceFile[]> {
  if (!(await lstat(sourceRoot)).isDirectory() || (await lstat(sourceRoot)).isSymbolicLink()) throw new Error("Candidate source root must be a real directory");
  const files: SourceFile[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Candidate source symlinks are forbidden");
      if (entry.isDirectory()) { await walk(path); continue; }
      if (!entry.isFile() || ![".ts", ".js"].includes(extname(entry.name))) throw new Error("Candidate source contains a non-source file");
      const local = relative(sourceRoot, path).split("\\").join("/"); assertArtifactPath(local);
      files.push({ path: local, content: await readFile(path, "utf8") });
    }
  };
  await walk(sourceRoot);
  if (!files.length) throw new Error("Candidate source is empty");
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
