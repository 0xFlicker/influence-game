import { eq, inArray } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { dispatchPuzzlerJob, lockPuzzlerAdmission, puzzlerJobId, type PuzzlerLibraryJobKind } from "../cloud-job-dispatcher";
import { runAuthorBuild } from "../competitions/authoring/build-worker";
import { activeBuild, builds } from "../competitions/authoring/build-store";
import { runNextPortablePackageJob } from "../competitions/portable-jobs";
import { runFeedbackJob } from "./feedback";
import { runReplayJob } from "./replay-jobs";

const workers = {
  puzzler_build: runAuthorBuild,
  puzzler_portable_package: runNextPortablePackageJob,
  puzzler_presentation_feedback: runFeedbackJob,
  puzzler_replay: runReplayJob,
} satisfies Record<PuzzlerLibraryJobKind, unknown>;

/** Local dispatch only. A long Codex run must never block watching a recording. */
export function startPuzzlerLibraryWorker(db: DrizzleDB, canClaim: () => boolean, signal: AbortSignal) {
  const stop = new AbortController();
  const workSignal = AbortSignal.any([signal, stop.signal]);
  function lane(kinds: PuzzlerLibraryJobKind[], maxIdleMs: number) {
    let current: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let idleMs = 1500;
    let cursor = 0;
    function tick() {
      if (workSignal.aborted) return;
      current = (async () => {
        let worked = false;
        try {
          for (let i = 0; i < kinds.length && !workSignal.aborted && canClaim(); i++) {
            const kind = kinds[cursor]!;
            cursor = (cursor + 1) % kinds.length;
            worked = await workers[kind](db, undefined, workSignal);
            if (worked) break;
          }
        } catch (error) {
          console.error("[puzzler] Library work could not be claimed or completed", error);
        }
        idleMs = worked ? 200 : Math.min(maxIdleMs, Math.max(1500, idleMs * 2));
        if (!workSignal.aborted) {
          timer = setTimeout(tick, idleMs);
          timer.unref();
        }
      })();
    }
    tick();
    return async () => { clearTimeout(timer); await current; };
  }
  const close = [lane(["puzzler_replay"], 5_000),
    lane(["puzzler_portable_package", "puzzler_build", "puzzler_presentation_feedback"], 30_000)];
  return { async stop() { stop.abort(); await Promise.all(close.map(finish => finish())); } };
}

async function readJob(db: DrizzleDB, kind: PuzzlerLibraryJobKind, id: string) {
  if (kind === "puzzler_build") {
    return (await db.select({ status: builds.stage, lease: builds.leaseExpiresAt, active: activeBuild })
      .from(builds).where(eq(builds.id, id)))[0];
  }
  if (kind === "puzzler_presentation_feedback") {
    const jobs = schema.puzzlerPresentationFeedback;
    return (await db.select({ status: jobs.status, lease: jobs.leaseExpiresAt, active: inArray(jobs.status, ["queued", "running"]) })
      .from(jobs).where(eq(jobs.id, id)))[0];
  }
  const jobs = kind === "puzzler_replay" ? schema.puzzlerReplayJobs : schema.puzzlerPackageJobs;
  return (await db.select({ status: jobs.stage, lease: jobs.leaseUntil, active: inArray(jobs.stage, ["queued", "running"]) })
    .from(jobs).where(eq(jobs.id, id)))[0];
}

/** A delivery may arrive before its admitting transaction commits. Synchronize
 * with that transaction first. A rollback leaves nothing for the worker to claim. */
export async function runNamedPuzzlerLibraryJob(db: DrizzleDB, kind: PuzzlerLibraryJobKind, targetId: string, signal?: AbortSignal) {
  const id = puzzlerJobId(targetId);
  await db.transaction(tx => lockPuzzlerAdmission(tx, kind, id));
  signal?.throwIfAborted();
  const claimed = await workers[kind](db, id, signal);
  const after = await readJob(db, kind, id);
  if (after?.active) {
    const delay = Math.max(15, Math.ceil(((after.lease?.getTime() ?? Date.now()) - Date.now()) / 1000) + 2);
    await dispatchPuzzlerJob(kind, id, delay, claimed);
  }
  return after?.status ?? "missing";
}
