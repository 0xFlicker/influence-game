import { eq } from "drizzle-orm";
import { schema, type DrizzleDB } from "../../db";
import { fireAndForgetAsyncJob, type PuzzlerLibraryJobKind } from "../cloud-job-dispatcher";
import { runAuthorBuild, runNamedAuthorBuild } from "../competitions/authoring/build-worker";
import { runNextPortablePackageJob } from "../competitions/portable-jobs";

/** Local dispatch only. Each operation owns its own database lease and can also be invoked by job ID. */
export function startPuzzlerLibraryWorker(db: DrizzleDB, canClaim: () => boolean, signal: AbortSignal) {
  const stop = new AbortController();
  const workSignal = AbortSignal.any([signal, stop.signal]);
  let current: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleMs = 1500;
  function tick() {
    if (workSignal.aborted) return;
    current = (async () => {
      let worked = false;
      if (!workSignal.aborted && canClaim()) {
        try {
          worked = await runNextPortablePackageJob(db, undefined, workSignal) || await runAuthorBuild(db, undefined, workSignal);
        } catch (error) {
          console.error("[puzzler] Library work could not be claimed or completed", error);
        }
      }
      idleMs = worked ? 1500 : Math.min(30_000, idleMs * 2);
      if (!workSignal.aborted) {
        timer = setTimeout(tick, idleMs);
        timer.unref();
      }
    })();
  }
  tick();
  return { async stop() { clearTimeout(timer); stop.abort(); await current; } };
}

/** The task consumes one durable identity; unrelated jobs are never claimed on redelivery. */
export async function runNamedPuzzlerLibraryJob(db: DrizzleDB, kind: PuzzlerLibraryJobKind, id: string, signal?: AbortSignal) {
  if (kind === "puzzler_build") return runNamedAuthorBuild(db, id, signal);
  const read = async () => {
    const jobs = schema.puzzlerPackageJobs;
    return (await db.select({ status: jobs.stage, lease: jobs.leaseUntil }).from(jobs).where(eq(jobs.id, id)))[0];
  };
  const before = await read();
  if (!before || before.status === "ready" || before.status === "failed") return before?.status ?? "missing";
  signal?.throwIfAborted();
  await runNextPortablePackageJob(db, id, signal);
  const after = await read();
  if (after?.status === "running" || after?.status === "queued") {
    // An active owner or a requeued operation may outlive this task.
    const delaySeconds = Math.max(15, Math.ceil(((after.lease?.getTime() ?? Date.now()) - Date.now()) / 1000) + 2);
    fireAndForgetAsyncJob(kind, id, { delaySeconds });
  }
  return after?.status ?? "missing";
}
