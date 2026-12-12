import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { DrizzleDB } from "../../../db";
import { CandidateCompilationError } from "../../../competition-sandbox/compiler";
import { fireAndForgetAsyncJob } from "../../cloud-job-dispatcher";
import { readJson, storeJson, storePayload } from "../../payload-storage";
import { sanitizedPuzzlerDiagnostic } from "../../puzzler/failure";
import { assertCompetitionOperator } from "../../puzzler/access";
import { compileAndInstall, competitionRepositoryRoot, installedPortablePackage } from "../portable-jobs";
import { parsePortablePackage } from "../portable-package";
import { competitionFixtureBindings, CompetitionFixtureFailure, runCompetitionFixtures } from "../qualification/fixture-runner";
import { prepareRulesCheck, saveRulesCheck } from "../qualification/version-checks";
import { auditTask, decodeReview, decodeDesign, designTask, packAuthorDraft } from "./author-contract";
import { buildSession, type BuildSession } from "./build-session";
import { activeBuild, builds, checkpointBuild, claimable, lease, loadBuild, owned, revisionChanges, type BuildRow } from "./build-store";
import { closeWorkspace } from "./codex-client";
import { implementInSandbox } from "./codex-build";
import { authoredCommission } from "./package";

async function checkDraft(db: DrizzleDB, session: BuildSession, state: Awaited<ReturnType<typeof loadBuild>>,
  slug: string, signal: AbortSignal) {
  const { input, progress } = state;
  if (!progress.design || !progress.audit || !progress.draft) throw new Error("Missing frozen build inputs");
  const bytes = await packAuthorDraft(competitionRepositoryRoot, slug, input, await readJson(progress.design),
    await readJson(progress.audit), await readJson(progress.draft));
  const pkg = parsePortablePackage(bytes);
  const archive = await storePayload<Buffer>(bytes, "binary");
  const { ownerId } = session.current();
  await compileAndInstall(db, ownerId, pkg, archive, async artifact => {
    signal.throwIfAborted();
    await session.save("checking", archive);
    const commission = authoredCommission({outcome: input.outcome, consequence: {kind: "record_result"}}, pkg.design);
    const report = await runCompetitionFixtures({
      artifact, profile: pkg.fixtures, commission, bindings: await competitionFixtureBindings(artifact, pkg.fixtures, commission),
      loadCase: async () => null,
      saveCase: async () => signal.throwIfAborted(),
      persistAttempt: async attempt => {
        signal.throwIfAborted();
        await session.save("checking", await storeJson(attempt));
      },
    });
    return async tx => {
      signal.throwIfAborted();
      await assertCompetitionOperator(tx, ownerId);
      const ref = await prepareRulesCheck(tx, artifact.packageDigest, report);
      await saveRulesCheck(tx, artifact.packageDigest, ref);
      await checkpointBuild(tx, session.current(), "review_ready", progress, ref, artifact.packageDigest);
    };
  });
}

async function work(db: DrizzleDB, claimed: BuildRow, signal: AbortSignal) {
  let state: Awaited<ReturnType<typeof loadBuild>>;
  try {
    state = await loadBuild(claimed);
  } catch (error) {
    // Never redispatch from a guessed checkpoint or keep reclaiming a damaged queue head.
    signal.throwIfAborted();
    await db.update(builds).set({ stage: "failed", ownerEpoch: null, leaseExpiresAt: null, updatedAt: new Date() })
      .where(and(owned(claimed), activeBuild));
    console.error("[puzzler] unreadable build checkpoint", claimed.id, error instanceof Error ? error.name : "unknown");
    return;
  }
  const { input, progress } = state;
  const session = buildSession(db, claimed, state, signal);
  try {
    if (claimed.stage === "interrupted") {
      if (!progress.design || !progress.audit) throw new Error("Missing interrupted build inputs");
      await implementInSandbox(db, session, state, await readJson(progress.design), await readJson(progress.audit), undefined, signal);
      return;
    }
    await assertCompetitionOperator(db, claimed.ownerId);
    await session.recover();
    const base = input.baseVersionDigest ? await installedPortablePackage(db, input.baseVersionDigest) : undefined;
    for (;;) {
      signal.throwIfAborted();
      const { stage } = session.current();
      const { diagnostic } = progress;
      if (stage === "designing") {
        await session.generate(designTask(input, base, diagnostic), decodeDesign, ref => { progress.design = ref; });
      } else if (stage === "specifying_tests" && progress.design) {
        const design = await readJson(progress.design);
        await session.generate(auditTask(input, design, diagnostic, base), value => decodeReview(value, design), (ref, audit) => {
          progress.audit = ref;
          if (audit.verdict === "needs_revision") return audit.findings.join(" ");
        });
      } else if (stage === "authoring" && progress.design && progress.audit) {
        const [design, audit] = await Promise.all([readJson(progress.design), readJson(progress.audit)]);
        if (base && !progress.changes) progress.changes = revisionChanges(base, design, audit);
        const resumeLater = await implementInSandbox(db, session, state, design, audit, base, signal);
        if (resumeLater) return;
      } else if (stage === "compiling" || stage === "checking") {
        try {
          await checkDraft(db, session, state, base?.lock.slug ?? "idea-" + claimed.id, signal);
          if (progress.codex) await closeWorkspace(progress.codex.id);
          return;
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof CandidateCompilationError || error instanceof CompetitionFixtureFailure)) throw error;
          let diagnostic = error.message;
          if (error instanceof CompetitionFixtureFailure && progress.audit) {
            const audit = await readJson(progress.audit);
            const step = audit.fixtures.find(fixture => fixture.id === error.caseId)?.steps.find(step => step.id === error.stepId);
            if (step) diagnostic += " in " + step.operation;
            if (error.cause instanceof Error) diagnostic += ". " + error.cause.message;
          }
          progress.diagnostic = diagnostic.slice(0, 1600);
          await session.save(progress.calls.implement < input.maxBuildAttempts ? "authoring" : "needs_revision");
        }
      } else {
        if (stage === "specifying_tests" || stage === "authoring") throw new Error("Missing checkpoint for build step");
        return;
      }
    }
  } catch (error) {
    if (signal.aborted || !session.current().ownerEpoch) return;
    console.error("[puzzler] build step failed", claimed.id, session.current().stage, error instanceof Error ? error.name : "unknown");
    if (claimed.stage === "interrupted") return; // Keep retrying cleanup, including across worker loss.
    // Keep diagnostics with operator-restricted evidence. Never log a provider request or source.
    const evidence = await storeJson(sanitizedPuzzlerDiagnostic(error));
    progress.diagnostic = "The build could not complete this step. Check the worker diagnostics before trying again.";
    await session.save("failed", evidence);
  } finally {
    if (progress.codex && !session.current().ownerEpoch) {
      await closeWorkspace(progress.codex.id);
    }
  }
}

/** The lease survives a task loss. All progress and charges are recorded independently of this process. */
export async function runAuthorBuild(db: DrizzleDB, id?: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const row = await db.transaction(async tx => {
    const [job] = await tx.select({id: builds.id}).from(builds).where(and(claimable, id ? eq(builds.id, id) : undefined))
      .orderBy(asc(builds.createdAt)).limit(1).for("update", {skipLocked: true});
    if (!job) return;
    return (await tx.update(builds).set({ownerEpoch: randomUUID(), leaseExpiresAt: lease}).where(eq(builds.id, job.id)).returning())[0];
  });
  if (!row) return false;
  const lost = new AbortController();
  const heartbeat = setInterval(async () => {
    try {
      const [renewed] = await db.update(builds).set({leaseExpiresAt: lease}).where(and(owned(row), activeBuild)).returning({id: builds.id});
      if (!renewed) lost.abort();
    } catch (error) { lost.abort(error); }
  }, 10_000);
  try {
    await work(db, row, signal ? AbortSignal.any([signal, lost.signal]) : lost.signal);
  } finally {
    clearInterval(heartbeat);
    await db.update(builds).set({ownerEpoch: null, leaseExpiresAt: null}).where(owned(row));
  }
  return true;
}

export async function runNamedAuthorBuild(db: DrizzleDB, id: string, signal?: AbortSignal) {
  await runAuthorBuild(db, id, signal);
  const [row] = await db.select({stage: builds.stage, lease: builds.leaseExpiresAt, active: activeBuild})
    .from(builds).where(eq(builds.id, id));
  if (row?.active) {
    const delaySeconds = Math.max(15, Math.ceil(((row.lease?.getTime() ?? Date.now()) - Date.now()) / 1000) + 2);
    fireAndForgetAsyncJob("puzzler_build", id, {delaySeconds});
  }
  return row?.stage ?? "missing";
}
