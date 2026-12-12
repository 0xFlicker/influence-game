import { desc, eq } from "drizzle-orm";
import { byteDigest, packageDigest } from "@influence/engine/competitions/package-integrity";
import type { CompetitionManifest } from "@influence/engine/competitions/manifest";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import type { DrizzleDB } from "../../db";
import { compilePlugin } from "../../competition-sandbox/compiler";
import { readJson, readPayload, storePayload } from "../payload-storage";
import { decodeDraft, type SourceDraft } from "../competitions/authoring/author-contract";
import { archiveWithPresenter, parsePortablePackage, type PortablePackage } from "../competitions/portable-package";
import { PuzzlerError, verifiedJson } from "./journal";
import { versions, presenters, requirePresenter, validatePresenter } from "./presentation-index";

type DB = Pick<DrizzleDB, "select">;
type Tx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export async function versionSource(db: DB, digest: string) {
  const [version] = await db.select().from(versions).where(eq(versions.digest, digest));
  if (!version?.portableArchive) throw new PuzzlerError("This game version has no editable source", 404);
  const bytes = await readPayload(version.portableArchive);
  const pkg = parsePortablePackage(bytes);
  if (pkg.baseDigest !== version.portableSourceDigest || pkg.presenter)
    throw new Error("Stored base source identity mismatch");
  return { version, pkg, bytes };
}

export function presenterDraft(pkg: PortablePackage, file = pkg.presenter): SourceDraft {
  return file
    ? { sourceFiles: [...pkg.sourceFiles, file], entries: { ...pkg.entries, presentation: file.path } }
    : { sourceFiles: pkg.sourceFiles, entries: pkg.entries };
}

export function isolatePresenter(pkg: PortablePackage, draft: SourceDraft) {
  decodeDraft(draft);
  const files = new Map(draft.sourceFiles.map((file) => [file.path, file.content]));
  const path = draft.entries.presentation;
  const content = files.get(path);
  if (
    draft.entries.context !== pkg.entries.context ||
    draft.entries.rules !== pkg.entries.rules ||
    !content ||
    !files.delete(path) ||
    files.size !== pkg.sourceFiles.length ||
    pkg.sourceFiles.some((file) => files.get(file.path) !== file.content)
  ) {
    throw new Error("Keep the frozen game unchanged. Add one standalone presentation entry at the source root.");
  }
  // Reject any draft we cannot subsequently promote.
  archiveWithPresenter(pkg, { path, content });
  return { path, content };
}

export async function compilePresenter(manifest: CompetitionManifest, pkg: PortablePackage, draft: SourceDraft) {
  return validatePresenter(async () => {
    const file = isolatePresenter(pkg, draft);
    const { bundles, contracts } = await compilePlugin(draft.sourceFiles, draft.entries);
    if (canonicalDigest(contracts) !== canonicalDigest(manifest.contracts))
      throw new Error("Keep all original operation schemas, including present.");
    return {
      program: bundles.presentation,
      digest: byteDigest(bundles.presentation),
      rendererDigest: manifest.rendererDigest,
      file,
    };
  });
}

export async function preparePresenter(db: DB, digest: string, draft: SourceDraft) {
  const { version, pkg } = await versionSource(db, digest);
  const manifest = (await readJson(version.manifest)) as CompetitionManifest;
  if (packageDigest(manifest) !== digest) throw new Error("Presenter version identity mismatch");
  return compilePresenter(manifest, pkg, draft);
}

export async function storePresenter(compiled: Awaited<ReturnType<typeof compilePresenter>>, parentRevision: string) {
  const presenter = await storePayload<Buffer>(Buffer.from(compiled.program), "binary");
  if ("sha256:" + presenter.sha256 !== compiled.digest) throw new Error("Presenter upload verification failed");
  return {
    presenter,
    presenterDigest: compiled.digest,
    rendererDigest: compiled.rendererDigest,
    authoring: await verifiedJson({ file: compiled.file, parentRevision }),
  };
}
export async function presenterFile(db: DB, digest: string, revision: number) {
  const row = await requirePresenter(db, digest, revision);
  const { file } = (await readJson(row.authoring)) as { file: { path: string; content: string } };
  return file;
}

/** Serialize revision allocation, publication, and discard on the version. */
export async function lockVersion(tx: Tx, digest: string) {
  const [row] = await tx
    .select({ digest: versions.digest })
    .from(versions)
    .where(eq(versions.digest, digest))
    .for("update");
  if (!row) throw new PuzzlerError("Unknown game version", 404);
}

export async function insertPresenter(
  tx: Tx,
  data: Awaited<ReturnType<typeof storePresenter>> & {
    versionDigest: string;
    actorId: string;
    label: string;
    feedbackJobId?: string;
  },
) {
  await lockVersion(tx, data.versionDigest);
  const [last] = await tx
    .select({ revision: presenters.revision })
    .from(presenters)
    .where(eq(presenters.versionDigest, data.versionDigest))
    .orderBy(desc(presenters.revision))
    .limit(1);
  const revision = (last?.revision ?? 0) + 1;
  await tx.insert(presenters).values({ ...data, revision });
  return revision;
}
