import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import { canonicalDigest } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../db";
import { schedulePuzzlerJob } from "../cloud-job-dispatcher";
import { PuzzlerError, type PuzzlerAudience } from "./journal";

const jobs = schema.puzzlerReplayJobs;
const lease = sql`now() + interval '2 minutes'`;
const expired = sql<boolean>`${jobs.stage} = 'running' and ${jobs.leaseUntil} <= now()`;

export interface ReplayRequest {
  gameId: string;
  versionDigest: string;
  head: number;
  headHash: string;
  audience: PuzzlerAudience;
  revision: number | null;
}

/** The version pins the renderer, room assets and original presenter. A numbered
 * revision is immutable. A change to the default cannot redirect a queued job. */
export async function queueReplay(db: DrizzleDB, request: ReplayRequest) {
  const id = canonicalDigest(request);
  const { audience } = request;
  await db.transaction(async tx => {
    const [created] = await tx.insert(jobs).values({
      ...request, id, stage: "queued", audience: audience.kind,
      playerId: audience.kind === "seat" ? audience.playerId : null,
    }).onConflictDoNothing().returning({ id: jobs.id });
    if (created) return schedulePuzzlerJob(tx, "puzzler_replay", id);

    // Repeated GETs do not launch duplicate tasks. A reader can recover a
    // stranded delivery or request a fresh attempt after a failure cooldown.
    const [current] = await tx.select({
      stage: jobs.stage,
      stale: sql<boolean>`${jobs.updatedAt} <= now() - interval '2 minutes'`,
      expired,
    }).from(jobs).where(eq(jobs.id, id)).for("update");
    if (!current) throw new Error("Replay admission lost its job");
    if (current.stage === "failed" && !current.stale) {
      throw new PuzzlerError("Replay preparation failed. Retry in two minutes or check the worker diagnostics.", 503);
    }
    if (!current.expired && !(current.stale && (current.stage === "queued" || current.stage === "failed"))) return;
    await tx.update(jobs).set({
      stage: "queued", ownerEpoch: null, leaseUntil: null, updatedAt: new Date(),
      ...(current.stage === "failed" && { failures: 0 }),
    }).where(eq(jobs.id, id));
    await schedulePuzzlerJob(tx, "puzzler_replay", id, true);
  });
}

function replayRequest(job: typeof jobs.$inferSelect): ReplayRequest {
  const { gameId, versionDigest, head, headHash, revision } = job;
  const audience: PuzzlerAudience = job.audience === "seat"
    ? { kind: "seat", playerId: job.playerId! }
    : { kind: job.audience };
  const request = { gameId, versionDigest, head, headHash, audience, revision };
  if (canonicalDigest(request) !== job.id) throw new Error("Replay request differs from its admitted identity");
  return request;
}

/** Each accepted prefix is durable. Redelivery reuses it, including when a
 * worker was lost between storing the final source and marking the job ready. */
export async function runReplayJob(db: DrizzleDB, id?: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const ownerEpoch = randomUUID();
  const job = await db.transaction(async tx => {
    const [next] = await tx.select({ id: jobs.id }).from(jobs)
      .where(and(or(eq(jobs.stage, "queued"), expired), id ? eq(jobs.id, id) : undefined))
      .orderBy(asc(jobs.createdAt)).limit(1).for("update", { skipLocked: true });
    if (!next) return;
    return (await tx.update(jobs).set({ stage: "running", ownerEpoch, leaseUntil: lease, updatedAt: new Date() })
      .where(eq(jobs.id, next.id)).returning())[0];
  });
  if (!job) return false;
  const owned = and(eq(jobs.id, job.id), eq(jobs.ownerEpoch, ownerEpoch), gt(jobs.leaseUntil, sql`now()`));
  const lost = new AbortController();
  const work = signal ? AbortSignal.any([signal, lost.signal]) : lost.signal;
  const heartbeat = setInterval(async () => {
    try {
      const [renewed] = await db.update(jobs).set({ leaseUntil: lease }).where(owned).returning({ id: jobs.id });
      if (!renewed) lost.abort();
    } catch (error) { lost.abort(error); }
  }, 20_000);
  let stage: "ready" | "failed" | "queued" = "ready";
  let failures = job.failures;
  try {
    const { materializeReplay } = await import("./scene-source");
    work.throwIfAborted();
    await materializeReplay(db, replayRequest(job), work);
  } catch (error) {
    if (!work.aborted) {
      failures++;
      console.error("[puzzler] Replay preparation failed", job.id, failures, error instanceof Error ? error.name : "unknown");
    }
    stage = failures >= 3 ? "failed" : "queued";
  } finally {
    clearInterval(heartbeat);
  }
  await db.update(jobs).set({ stage, failures, ownerEpoch: null, leaseUntil: null, updatedAt: new Date() }).where(owned);
  return true;
}
