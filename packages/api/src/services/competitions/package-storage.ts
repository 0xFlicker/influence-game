import { eq } from "drizzle-orm";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { schema, type DrizzleDB } from "../../db";
import { mapPayloadBatch, readJson, readPayload, storeJson, storePayload, type StoredPayload } from "../payload-storage";
import { assertArtifactPath, packageDigest } from "@influence/engine/competitions/package-integrity";
import type { BuiltCompetitionPackage, CompetitionManifest } from "@influence/engine/competitions/manifest";
import type { Digest } from "@influence/engine/competitions/schemas";
import { verifyInstalledPackage } from "./sandbox";
import { runtimeDigest } from "../../competition-sandbox/vm";

interface StoredPackageFile { path: string; body: StoredPayload<Buffer> }

/** Upload and verify before relational acceptance; unreferenced objects use normal orphan retention. */
export async function persistCompetitionPackage(db: Pick<DrizzleDB, "select" | "insert">, competitionId: string, version: number, artifact: BuiltCompetitionPackage): Promise<void> {
  await verifyInstalledPackage(artifact);
  const files: StoredPackageFile[] = await mapPayloadBatch(artifact.manifest.files, async file => {
    const bytes = Buffer.from(await Bun.file(join(artifact.directory, file.path)).arrayBuffer());
    const body = await storePayload<Buffer>(bytes, "binary");
    if ("sha256:" + body.storedSha256 !== file.sha256 || body.storedByteLength !== file.byteLength) throw new Error("Package upload verification failed");
    return { path: file.path, body };
  });
  const [manifest, fileReferences] = await Promise.all([storeJson(artifact.manifest), storeJson(files)]);
  await db.insert(schema.competitionVersions).values({ digest: artifact.packageDigest, competitionId, version, status: "candidate", manifest, files: fileReferences })
    .onConflictDoNothing({ target: schema.competitionVersions.digest });
  const [row] = await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, artifact.packageDigest));
  if (!row || row.competitionId !== competitionId || row.version !== version || row.manifest.sha256 !== manifest.sha256 || row.files.sha256 !== fileReferences.sha256) throw new Error("Immutable competition version conflict");
}

/** Candidate access is restricted to the host's qualification path, never ordinary admission. */
export async function restoreCompetitionPackage(db: Pick<DrizzleDB, "select">, digest: string, purpose: "play" | "qualification" = "play"): Promise<BuiltCompetitionPackage & { dispose(): Promise<void> }> {
  const [version] = await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, digest));
  if (!version || (purpose === "play" && version.status !== "qualified")) throw new Error("Competition version is not qualified");
  const manifest = await readJson(version.manifest) as CompetitionManifest;
  if (packageDigest(manifest) !== digest) throw new Error("Stored competition manifest identity mismatch");
  const files = await readJson(version.files) as StoredPackageFile[];
  if (!Array.isArray(files) || files.length !== manifest.files.length || new Set(files.map(file => file.path)).size !== files.length) throw new Error("Invalid stored package inventory");
  const directory = await mkdtemp(join(tmpdir(), "house-competition-restored-"));
  try {
    await mapPayloadBatch(files, async file => {
      assertArtifactPath(file.path);
      const declared = manifest.files.find(item => item.path === file.path);
      if (!declared) throw new Error("Undeclared stored package file");
      if ("sha256:" + file.body.sha256 !== declared.sha256 || file.body.byteLength !== declared.byteLength) throw new Error("Stored competition file integrity failure");
      const bytes = await readPayload(file.body);
      await mkdir(dirname(join(directory, file.path)), { recursive: true });
      await writeFile(join(directory, file.path), bytes, { flag: "wx" });
    });
    const artifact = { packageDigest: digest as Digest, manifest, directory, dispose: () => rm(directory, { recursive: true, force: true }) };
    await verifyInstalledPackage(artifact);
    return artifact;
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
}

/** The pinned WASM runtime ships in the same release as the API and workers. */
export async function ensureCompetitionRuntimeImage(_db: Pick<DrizzleDB, "select">, digest: Digest): Promise<void> {
  if (digest !== runtimeDigest) throw new Error("Pinned competition runtime is unavailable");
}
