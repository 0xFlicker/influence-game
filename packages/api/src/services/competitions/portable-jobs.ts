import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { and, asc, desc, eq, lte, or, sql } from "drizzle-orm";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../db";
import { presignBinaryPayloadDownload, readJson, readPayload, storeJson, storePayload, type StoredPayload } from "../payload-storage";
import { currentRulesCheck, prepareRulesCheck, saveRulesCheck } from "./qualification/version-checks";
import { schedulePuzzlerJob } from "../cloud-job-dispatcher";
export { releasePortablePackage } from "./qualification/release";
import { assertCompetitionOperator } from "../puzzler/access";
import { PuzzlerError } from "../puzzler/journal";
import { buildTrustedPuzzlerRenderer } from "../puzzler/renderer-build";
import { prepareCompetitionImages } from "./package-build";
import { ensureCompetitionRuntimeImage, restoreCompetitionPackage } from "./package-storage";
import type { BuiltCompetitionPackage } from "@influence/engine/competitions/manifest";
import { type CommitCheck, authoredCommission, buildDesignedPackage, competitionHandoff, saveDesignedPackage } from "./authoring/package";
import { competitionFixtureBindings, runCompetitionFixtures, type CompetitionFixtureReport, type FixtureCaseReceipt } from "./qualification/fixture-runner";
import { latestPublication } from "../puzzler/presentation-index";
import { presenterFile, compilePresenter, insertPresenter, storePresenter, preparePresenter, presenterDraft, versionSource } from "../puzzler/presenters";
import { archiveWithPresenter, parsePortablePackage, verifyPortableDependencies, type PortablePackage } from "./portable-package";

const jobs = schema.puzzlerPackageJobs;
type Job = typeof jobs.$inferSelect;
// The AWS bundle ships the exact renderer and approved room plates beside the worker.
const bundled = import.meta.path.endsWith(".js");
export const competitionRepositoryRoot = bundled ? resolve(import.meta.dir, "puzzler") : resolve(import.meta.dir, "../../../../..");
const expiry = sql`now() + interval '2 minutes'`;
const publicJob = (j: Job) => ({ id: j.id, kind: j.kind, stage: j.stage, sourceDigest: j.sourceDigest, versionDigest: j.versionDigest, gameId: j.gameId, error: j.error });
const runnable = or(eq(jobs.stage, "queued"), and(eq(jobs.stage, "running"), lte(jobs.leaseUntil, sql`now()`)));

async function jobById(db: DrizzleDB, id: string) {
  const [row] = await db.select().from(jobs).where(eq(jobs.id,id));
  if (!row) throw new PuzzlerError("Package operation not found",404);
  return row;
}
export async function readPortablePackageJob(db: DrizzleDB, id: string) {
  const job = await jobById(db, id);
  const item = publicJob(job);
  if (job.stage !== "ready") return item;
  const pkg = await loadVerifiedArchive(job);
  return {
    ...item, title: pkg.design.title, fileCount: pkg.lock.files.length, files: pkg.lock.files,
    fixtures: pkg.fixtures.fixtures.map(fixture => ({ id: fixture.id, steps: fixture.steps.length })),
    dependencies: { sdk: pkg.lock.sdk, compiler: pkg.lock.compiler, components: pkg.lock.components, background: pkg.lock.background },
  };
}
export async function listPortablePackageJobs(db: DrizzleDB, versionDigest?: string) {
  const rows = await db.select().from(jobs)
    .where(versionDigest ? eq(jobs.versionDigest, versionDigest) : undefined)
    .orderBy(desc(jobs.createdAt), desc(jobs.id)).limit(50);
  return { jobs: rows.map(publicJob) };
}
async function installedSource(db: DrizzleDB, versionDigest: string, installJobId?: string) {
  const [row] = await db.select({ archive: schema.competitionVersions.portableArchive, digest: schema.competitionVersions.portableSourceDigest })
    .from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, versionDigest));
  if (!row?.archive || !row.digest) throw new PuzzlerError("This game version has no installed portable source", 404);
  if (installJobId) {
    const job = await jobById(db, installJobId);
    if (job.kind !== "install" || job.stage !== "ready" || job.versionDigest !== versionDigest || job.baseDigest !== row.digest)
      throw new PuzzlerError("The selected installation belongs to a different game version");
  }
  return { archive: row.archive, sourceDigest: row.digest, baseDigest: row.digest };
}
async function loadVerifiedArchive(job: Pick<Job, "sourceDigest" | "baseDigest" | "archive">) {
  const pkg = parsePortablePackage(await readPayload(job.archive));
  if (pkg.sourceDigest !== job.sourceDigest || pkg.baseDigest !== job.baseDigest) throw new Error("Stored package lock differs from its accepted identity");
  return pkg;
}
export async function installedPortablePackage(db: DrizzleDB, digest: string): Promise<PortablePackage> {
  return loadVerifiedArchive(await installedSource(db, digest));
}
const DIRECT_EXPORT_MAX_BYTES = 4 * 1024 * 1024;

export type PreparedPortablePackageDownload =
  | { kind: "url"; slug: string; filename: string; downloadUrl: string; byteLength: number; expiresInSeconds: number }
  | { kind: "bytes"; slug: string; filename: string; bytes: Uint8Array };

export async function downloadPortablePackage(db: DrizzleDB, versionDigest: string) {
  const { pkg, bytes } = await versionSource(db, versionDigest);
  const { revision } = await latestPublication(db, versionDigest);
  const archive = revision === null ? bytes : archiveWithPresenter(pkg, await presenterFile(db, versionDigest, revision));
  return { slug: pkg.lock.slug, bytes: archive };
}

/**
 * Prepare a plugin ZIP download backed directly by private object storage when presigning is available.
 * Avoids buffering large ZIPs through Lambda/API Gateway responses (6 MB envelope).
 */
export async function preparePortablePackageDownload(
  db: DrizzleDB,
  versionDigest: string,
  options?: { preferUrl?: boolean },
): Promise<PreparedPortablePackageDownload> {
  const { version, pkg, bytes } = await versionSource(db, versionDigest);
  const { revision } = await latestPublication(db, versionDigest);
  const slug = pkg.lock.slug;
  const filename = `${slug}.puzzler.zip`;
  const archiveBytes = revision === null
    ? bytes
    : archiveWithPresenter(pkg, await presenterFile(db, versionDigest, revision));
  const shouldPresign = Boolean(options?.preferUrl) || archiveBytes.byteLength > DIRECT_EXPORT_MAX_BYTES;
  if (shouldPresign) {
    const archiveRef = revision === null
      ? version.portableArchive!
      : await storePayload(archiveBytes, "binary");
    const signed = await presignBinaryPayloadDownload(archiveRef, {
      contentType: "application/zip",
      filename,
    });
    if (signed) {
      return {
        kind: "url",
        slug,
        filename,
        downloadUrl: signed.url,
        byteLength: archiveBytes.byteLength,
        expiresInSeconds: signed.expiresInSeconds,
      };
    }
  }
  return { kind: "bytes", slug, filename, bytes: archiveBytes };
}
async function admit(db: DrizzleDB, actorId: string, kind: Job["kind"], pkg: PortablePackage, archive: StoredPayload, versionDigest: string | null, stale = false) {
  return db.transaction(async tx => {
    await assertCompetitionOperator(tx, actorId);
    const values = { id: randomBytes(6).toString("hex"), actorId, kind, stage: "queued" as const, sourceDigest: pkg.sourceDigest, baseDigest: pkg.baseDigest, archive, versionDigest };
    const [created] = await tx.insert(jobs).values(values).onConflictDoNothing().returning();
    if (created) {
      await schedulePuzzlerJob(tx, "puzzler_portable_package", created.id);
      return publicJob(created);
    }
    const [job] = await tx.select().from(jobs).where(and(eq(jobs.kind,kind),eq(jobs.sourceDigest,pkg.sourceDigest), versionDigest ? eq(jobs.versionDigest,versionDigest) : undefined)).for("update");
    if (!job) throw new Error("Package admission lost its durable record");
    if (job.stage !== "failed" && !(job.stage === "ready" && stale)) return publicJob(job);
    const [retry] = await tx.update(jobs).set({stage:"queued",error:null,lease:null,leaseUntil:null, ...(kind === "qualify" && { gameId: null, evidence: null })}).where(eq(jobs.id,job.id)).returning();
    await schedulePuzzlerJob(tx, "puzzler_portable_package", job.id, true);
    return publicJob(retry!);
  });
}
export async function importPortablePackage(db: DrizzleDB, actorId: string, archiveBytes: Uint8Array) {
  let pkg: PortablePackage;
  try { pkg = parsePortablePackage(archiveBytes); }
  catch (cause) { throw new PuzzlerError(cause instanceof Error ? cause.message : "Invalid portable competition package",400); }
  const archive = await storePayload<Buffer>(archiveBytes,"binary");
  return admit(db,actorId,"install",pkg,archive,null);
}
export async function qualifyPortablePackage(db: DrizzleDB, actorId: string, versionDigest: string, installJobId?: string) {
  const installed = await installedSource(db,versionDigest,installJobId);
  const [version] = await db.select().from(schema.competitionVersions).where(eq(schema.competitionVersions.digest, versionDigest));
  if (!version || version.status !== "candidate") throw new PuzzlerError("Select a candidate to check its rules");
  return admit(db,actorId,"qualify",await loadVerifiedArchive(installed),installed.archive,versionDigest, !await currentRulesCheck(version));
}
async function installPortable(db: DrizzleDB, job: Job, pkg: PortablePackage, accept: (digest: string) => CommitCheck) {
  const root = competitionRepositoryRoot;
  await verifyPortableDependencies(root,pkg);
  const [existing] = await db.select({ digest: jobs.versionDigest }).from(jobs).where(and(eq(jobs.baseDigest,job.baseDigest),eq(jobs.kind,"install"),eq(jobs.stage,"ready"))).limit(1);

  const [native] = await db.select({ digest: schema.competitionVersions.digest }).from(schema.competitionVersions)
    .where(eq(schema.competitionVersions.portableSourceDigest, pkg.baseDigest)).orderBy(asc(schema.competitionVersions.createdAt)).limit(1);
  const installed = existing?.digest ?? native?.digest;
  async function finish(digest: string, artifact?: BuiltCompetitionPackage): Promise<CommitCheck> {
    const draft = pkg.presenter && presenterDraft(pkg);
    const compiled = draft && (artifact ? await compilePresenter(artifact.manifest, pkg, draft) : await preparePresenter(db, digest, draft));
    const presenter = compiled && await storePresenter(compiled, "original");
    return async tx => {
      await accept(digest)(tx);
      if (presenter) await insertPresenter(tx, { ...presenter, versionDigest: digest, actorId: job.actorId, label: "Imported presentation" });
    };
  }
  if (installed) {
    await db.transaction(await finish(installed));
    return;
  }
  // Validate an imported presenter before making even a new base visible.
  // Installation, proposal and job receipt are one transaction.
  const base = pkg.presenter ? archiveWithPresenter(pkg) : undefined;
  const source = base ? parsePortablePackage(base) : pkg;
  const archive = base ? await storePayload<Buffer>(base, "binary") : job.archive;
  await compileAndInstall(db, job.actorId, source, archive, artifact => finish(artifact.packageDigest, artifact));
}

type VerifyBuild = (artifact: BuiltCompetitionPackage) => Promise<CommitCheck>;

/** Imports and generated source produce identical version, archive, and renderer bindings.
 * For generated candidates, run the independent checks before exposing a library version. */
export async function compileAndInstall(db: DrizzleDB, actorId: string, pkg: PortablePackage, archive: StoredPayload, verify?: VerifyBuild) {
  const root = competitionRepositoryRoot;
  const examples = [pkg.catalog.example, ...pkg.catalog.additionalExamples ?? []].map((example, i) => ({id: "worked-" + (i + 1), ...example}));
  const handoff = competitionHandoff({
    brief: pkg.brief, backgroundId: pkg.catalog.backgroundId, seatCount: pkg.catalog.seatCount,
    outcome: pkg.catalog.outcome, consequence: { kind: "record_result" },
    budget: { maxBuildAttempts: 1, maxProviderCostUsd: 0 },
  }, pkg.design, examples);
  const [images,renderer] = await Promise.all([prepareCompetitionImages(root),buildTrustedPuzzlerRenderer(root, bundled)]);
  const directory = await mkdtemp(join(tmpdir(),"house-package-install-"));
  try {
    const artifact = await buildDesignedPackage({repositoryRoot:root, backgroundId:pkg.catalog.backgroundId, design:pkg.design, handoff, images, rendererDigest:renderer.digest,
      sourceFiles:pkg.sourceFiles, entries:pkg.entries, packageId:"library-"+pkg.lock.slug, version:pkg.baseDigest, outputDirectory:directory});
    const commitCheck = await verify?.(artifact);
    await saveDesignedPackage(db,actorId,canonicalDigest({library:pkg.lock.slug}),artifact,renderer,handoff.specification,
      { archive, digest: pkg.baseDigest }, commitCheck);
    return artifact.packageDigest;
  } finally { await rm(directory,{recursive:true,force:true}); }
}

interface FixtureProgress {
  version: 1;
  sourceDigest: string;
  attempts: StoredPayload[];
  cases: FixtureCaseReceipt[];
  report?: CompetitionFixtureReport;
}

async function qualificationFixtures(db: DrizzleDB, job: Job, pkg: PortablePackage, signal?: AbortSignal) {
  const version = job.versionDigest!;
  const progress: FixtureProgress = job.evidence
    ? await readJson(job.evidence) as FixtureProgress
    : { version: 1, sourceDigest: pkg.sourceDigest, attempts: [], cases: [] };
  if (progress.version !== 1 || progress.sourceDigest !== pkg.sourceDigest) throw new Error("Fixture checkpoint belongs to different inputs");
  if (progress.report && job.evidence) return { report: progress.report, evidence: job.evidence };
  const owns = and(eq(jobs.id, job.id), eq(jobs.lease, job.lease!), eq(jobs.stage, "running"));
  async function save() {
    signal?.throwIfAborted();
    const evidence = await storeJson(progress);
    const updated = await db.update(jobs).set({ evidence }).where(owns).returning({ id: jobs.id });
    if (!updated.length) throw new Error("Fixture worker lost its lease");
    return evidence;
  }
  const artifact = await restoreCompetitionPackage(db, version, "qualification");
  try {
    await ensureCompetitionRuntimeImage(db, artifact.manifest.runtimeImage);
    const commission = authoredCommission({ outcome: pkg.catalog.outcome, consequence: { kind: "record_result" } }, pkg.design);
    const bindings = await competitionFixtureBindings(artifact, pkg.fixtures, commission);
    progress.report = await runCompetitionFixtures({
      artifact, profile: pkg.fixtures, bindings, commission,
      loadCase: async id => progress.cases.find(receipt => receipt.caseId === id) ?? null,
      persistAttempt: async attempt => { progress.attempts.push(await storeJson(attempt)); await save(); },
      saveCase: async receipt => { progress.cases.push(receipt); await save(); },
    });
    return { report: progress.report, evidence: await save() };
  } finally { await artifact.dispose(); }
}

export async function runNextPortablePackageJob(db: DrizzleDB, jobId?: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const lease = randomUUID();
  const job = await db.transaction(async tx => {
    const [next] = await tx.select({id:jobs.id}).from(jobs).where(and(runnable,jobId ? eq(jobs.id,jobId):undefined)).orderBy(asc(jobs.createdAt)).limit(1).for("update",{skipLocked:true});
    if (!next) return null;
    const [claimed] = await tx.update(jobs).set({stage:"running",lease,leaseUntil:expiry,error:null}).where(eq(jobs.id,next.id)).returning();
    return claimed!;
  });
  if (!job) return false;
  const owns = and(eq(jobs.id,job.id),eq(jobs.lease,lease),eq(jobs.stage,"running"));
  const heartbeat = setInterval(() => void db.update(jobs).set({leaseUntil:expiry}).where(owns).catch(error=>console.error("[puzzler] package worker heartbeat failed",error)),30_000);
  try {
    signal?.throwIfAborted();
    const pkg = await loadVerifiedArchive(job);
    if (job.kind === "install") {
      await installPortable(db, job, pkg, versionDigest => async tx => {
        signal?.throwIfAborted();
        await assertCompetitionOperator(tx, job.actorId);
        const [accepted] = await tx.update(jobs).set({ versionDigest, stage: "ready", lease: null, leaseUntil: null }).where(owns).returning({ id: jobs.id });
        if (!accepted) throw new Error("Package worker lost its lease");
      });
    } else {
      if (!job.versionDigest || job.gameId) throw new PuzzlerError("Request fresh rules checks for this version");
      const { report, evidence } = await qualificationFixtures(db, job, pkg, signal);
      signal?.throwIfAborted();
      const proof = await prepareRulesCheck(db, job.versionDigest, report);
      const digest = job.versionDigest;
      await db.transaction(async tx => {
        const [saved] = await tx.update(jobs).set({ stage: "ready", evidence, lease: null, leaseUntil: null })
          .where(owns).returning({ id: jobs.id });
        if (!saved) throw new Error("Rules check worker lost its lease");
        await saveRulesCheck(tx, digest, proof);
      });
    }
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : "Package operation failed";
    if (signal?.aborted) {
      await db.update(jobs).set({ stage: "queued", error: null, lease: null, leaseUntil: null }).where(owns);
    } else {
      await db.update(jobs).set({ stage: "failed", error: error.slice(0,1000), lease:null, leaseUntil:null }).where(owns);
    }
  } finally { clearInterval(heartbeat); }
  return true;
}
