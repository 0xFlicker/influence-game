import { randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, lte, or, sql } from "drizzle-orm";
import { canonicalDigest, digestSchema, objectSchema } from "@influence/engine/competitions/schemas";
import { schema, type DrizzleDB } from "../../db";
import { schedulePuzzlerJob } from "../cloud-job-dispatcher";
import { authorAvailable, authorModel } from "../competitions/authoring/build-provider";
import { closeWorkspace } from "../competitions/authoring/codex-client";
import { runCodexSubmission, type CodexProgress, type CodexSession } from "../competitions/authoring/codex-build";
import { mapPayloadBatch, readJson, storeJson, type StoredPayload } from "../payload-storage";
import { assertCompetitionOperator } from "./access";
import { feedbackMoment, feedbackRequest, presentationWorkspaceFiles } from "./author-presentation";
import { sanitizedPuzzlerDiagnostic } from "./failure";
import { PuzzlerError } from "./journal";
import { decodePuzzlerRequest } from "./operations";
import { PresenterValidationError, registerFeedbackPresenter } from "./revisions";

const jobs = schema.puzzlerPresentationFeedback;
type Job = typeof jobs.$inferSelect;
const maxBuildAttempts = 3;
const id = { type: "string", minLength: 1, maxLength: 200 };
export const presentationFeedbackSchema = objectSchema({
  requestId: id, gameId: id, versionDigest: digestSchema, sourceDigest: digestSchema, momentId: id,
  feedback: { type: "string", minLength: 1, maxLength: 12000 },
  baseRevision: { ...id, pattern: "^(?:original|r[1-9][0-9]{0,8})$" },
  audience: { enum: ["combined", "public"] }, maxBuildCostUsd: { type: "number", exclusiveMinimum: 0 },
}, ["audience", "maxBuildCostUsd"]);
export interface PresentationFeedbackInput {
  requestId: string; gameId: string; versionDigest: string; momentId: string; feedback: string;
  baseRevision: string; sourceDigest: string; audience: "combined" | "public"; maxBuildCostUsd?: number;
}

interface FeedbackCheckpoint extends CodexProgress {
  requestHash: string;
  cancelling?: boolean;
  history: { receipt: StoredPayload; draft?: StoredPayload; diagnostic?: string }[];
  error?: StoredPayload;
}

async function load(job: Job) {
  if (!job.evidence) throw new Error("Missing feedback checkpoint");
  const [input, progress] = await Promise.all([
    readJson(job.input) as Promise<PresentationFeedbackInput>, readJson(job.evidence) as Promise<FeedbackCheckpoint>,
  ]);
  if (progress.requestHash !== job.requestHash || canonicalDigest(input) !== job.requestHash
    || input.versionDigest !== job.versionDigest || input.gameId !== job.gameId) throw new Error("Feedback input changed");
  return { input, progress };
}

async function summary(job: Job) {
  const { input, progress } = await load(job);
  const cancelled = !!progress.cancelling && job.status === "failed";
  const cancelling = !!progress.cancelling && !cancelled;
  return {
    id: job.id, status: cancelled ? "cancelled" : cancelling ? "running" : job.status, cancelling,
    versionDigest: job.versionDigest, gameId: job.gameId, sourceDigest: input.sourceDigest, audience: input.audience,
    momentId: input.momentId, feedback: input.feedback, baseRevision: input.baseRevision,
    revisionId: job.revisionId, failure: cancelled ? null : job.failure, createdAt: job.createdAt.toISOString(),
    submissions: progress.calls.implement, estimatedCostUsd: progress.estimatedCostUsd, maxBuildCostUsd: input.maxBuildCostUsd,
    unpricedAttempts: progress.unpricedAttempts + Number(job.status === "failed" && !!progress.codex?.pending),
  };
}

export async function readPresentationFeedback(db: DrizzleDB, id: string) {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, id));
  if (!job) throw new PuzzlerError("Unknown feedback request", 404);
  return summary(job);
}

export async function listPresentationFeedback(db: DrizzleDB, versionDigest: string) {
  const rows = await db.select().from(jobs).where(eq(jobs.versionDigest, versionDigest))
    .orderBy(desc(jobs.createdAt), desc(jobs.id)).limit(50);
  const history = await mapPayloadBatch(rows, async job => {
    try { return await summary(job); }
    catch (error) {
      if (job.status !== "failed") throw error;
      console.error("[puzzler] failed feedback unavailable", job.id, error instanceof Error ? error.name : "unknown");
      return null;
    }
  });
  return { jobs: history.filter(job => job !== null), unreadable: history.filter(job => !job).length };
}

/** Pin an already prepared picture before any paid work. Idempotent retries use
 * the original request even if the published presenter has since changed. */
export async function createPresentationFeedback(db: DrizzleDB, actorId: string, body: unknown) {
  await assertCompetitionOperator(db, actorId);
  const request = decodePuzzlerRequest<PresentationFeedbackInput>(presentationFeedbackSchema, body, "presentation feedback");
  const input = { ...request, audience: request.audience ?? "combined" };
  if (!input.feedback.trim()) throw new PuzzlerError("Describe the change you want to see.", 400);
  if (input.maxBuildCostUsd !== undefined && !Number.isFinite(input.maxBuildCostUsd)) throw new PuzzlerError("Invalid build budget.", 400);
  const requestHash = canonicalDigest(input);
  const identity = and(eq(jobs.actorId, actorId), eq(jobs.requestId, input.requestId));
  let [job] = await db.select().from(jobs).where(identity);
  if (!job) {
    await feedbackMoment(db, input);
    if (!await authorAvailable(db)) throw new PuzzlerError("Presentation authoring is unavailable in this environment.", 503);
    const evidence = await storeJson<FeedbackCheckpoint>({
      requestHash, model: authorModel, calls: { implement: 0 }, estimatedCostUsd: 0, unpricedAttempts: 0, history: [],
    });
    const ref = await storeJson(input);
    job = await db.transaction(async tx => {
      await assertCompetitionOperator(tx, actorId);
      const [created] = await tx.insert(jobs).values({
        id: randomBytes(10).toString("hex"), status: "queued", requestId: input.requestId, actorId,
        versionDigest: input.versionDigest, gameId: input.gameId, requestHash, input: ref, evidence,
      }).onConflictDoNothing({ target: [jobs.actorId, jobs.requestId] }).returning();
      if (created) await schedulePuzzlerJob(tx, "puzzler_presentation_feedback", created.id);
      return created ?? (await tx.select().from(jobs).where(identity))[0];
    });
  }
  if (!job || job.requestHash !== requestHash) throw new PuzzlerError("Request ID already used for different feedback.");
  return summary(job);
}

export async function cancelPresentationFeedback(db: DrizzleDB, actorId: string, id: string) {
  const row = await db.transaction(async tx => {
    await assertCompetitionOperator(tx, actorId);
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, id)).for("update");
    if (!job) throw new PuzzlerError("Unknown feedback request", 404);
    if (job.status === "ready" || job.status === "failed") return job;
    const { progress } = await load(job);
    if (progress.cancelling) return job;
    // Fence the old owner. A replacement can stop and account for in-flight
    // work even when the original worker never returns from its provider call.
    progress.cancelling = true;
    const [saved] = await tx.update(jobs).set({
      evidence: await storeJson(progress), ownerEpoch: null, leaseExpiresAt: null,
      status: progress.codex ? "queued" : "failed", failure: progress.codex ? null : "Cancelled",
    }).where(eq(jobs.id, id)).returning();
    if (progress.codex) await schedulePuzzlerJob(tx, "puzzler_presentation_feedback", id, true);
    return saved!;
  });
  return summary(row);
}

const lease = sql`now() + interval '120 seconds'`;
class FeedbackLeaseLost extends Error {}
function owned(job: Job) {
  return and(eq(jobs.id, job.id), eq(jobs.ownerEpoch, job.ownerEpoch!), eq(jobs.status, "running"), gt(jobs.leaseExpiresAt, sql`now()`));
}

async function work(db: DrizzleDB, job: Job, signal: AbortSignal) {
  let state: Awaited<ReturnType<typeof load>>;
  try {
    state = await load(job);
  } catch (error) {
    if (signal.aborted) return;
    await db.update(jobs).set({
      status: "failed", failure: "Saved feedback unavailable.", ownerEpoch: null, leaseExpiresAt: null,
    }).where(owned(job));
    console.error("[puzzler] unreadable feedback checkpoint", job.id, error instanceof Error ? error.name : "unknown");
    return;
  }
  const { input, progress } = state;
  let finished = false;
  const session: CodexSession = {
    current: () => ({ id: job.id, stage: progress.cancelling ? "interrupted" : "authoring", ownerEpoch: finished ? null : job.ownerEpoch }),
    stop: async message => { progress.diagnostic = message; await session.save("needs_revision"); },
    save: async (stage, receipt, dispatch) => {
      const terminal = stage === "needs_revision" || stage === "cancelled";
      const failure = stage === "cancelled" ? "Cancelled" : progress.diagnostic?.slice(0, 1600);
      if (receipt) progress.history.push({ receipt, draft: progress.draft, diagnostic: progress.diagnostic });
      const evidence = await storeJson(progress);
      await db.transaction(async tx => {
        if (dispatch) await assertCompetitionOperator(tx, job.actorId);
        signal.throwIfAborted();
        const [saved] = await tx.update(jobs).set({
          evidence, candidate: progress.draft ?? null,
          ...(terminal && { status: "failed" as const, failure, ownerEpoch: null, leaseExpiresAt: null }),
        }).where(owned(job)).returning({ id: jobs.id });
        if (!saved) throw new FeedbackLeaseLost("Feedback owner changed");
      });
      finished = terminal;
    },
  };
  try {
    if (!progress.cancelling) await assertCompetitionOperator(db, job.actorId);
    while (!finished) {
      signal.throwIfAborted();
      if (!progress.draft || progress.cancelling) {
        const reconnect = await runCodexSubmission(db, session, {
          task: "presentation", input: { maxBuildAttempts, maxBuildCostUsd: input.maxBuildCostUsd }, progress,
          files: () => presentationWorkspaceFiles(db, input),
          request: () => feedbackRequest(progress.diagnostic),
        }, signal);
        if (reconnect) return;
        continue;
      }
      try {
        const draft = await readJson(progress.draft);
        signal.throwIfAborted();
        // Registration checks the contract and replay, then atomically inserts the
        // proposal and seals this feedback record under the same lease.
        await registerFeedbackPresenter(db, {
          actorId: job.actorId, jobId: job.id, ownerEpoch: job.ownerEpoch!, versionDigest: job.versionDigest,
          gameId: job.gameId, baseRevision: input.baseRevision, sourceDigest: input.sourceDigest,
          audience: input.audience, momentId: input.momentId, draft,
        });
        finished = true;
      } catch (error) {
        if (!(error instanceof PresenterValidationError)) throw error;
        progress.diagnostic = error.message.slice(0, 1600);
        const attempt = progress.history.at(-1);
        if (attempt) attempt.diagnostic = progress.diagnostic;
        delete progress.draft;
        await session.save(progress.calls.implement < maxBuildAttempts ? "authoring" : "needs_revision");
      }
    }
  } catch (error) {
    if (signal.aborted || error instanceof FeedbackLeaseLost) return;
    progress.error = await storeJson(sanitizedPuzzlerDiagnostic(error));
    await session.stop("Presentation editing stopped. Review the worker diagnostics before retrying.");
  } finally {
    if (finished && progress.codex) await closeWorkspace(progress.codex.id);
  }
}

export async function runFeedbackJob(db: DrizzleDB, id?: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  const job = await db.transaction(async tx => {
    const eligible = or(eq(jobs.status, "queued"), and(eq(jobs.status, "running"), lte(jobs.leaseExpiresAt, sql`now()`)));
    const [next] = await tx.select({ id: jobs.id }).from(jobs).where(and(eligible, id ? eq(jobs.id, id) : undefined))
      .orderBy(asc(jobs.createdAt)).limit(1).for("update", { skipLocked: true });
    if (!next) return;
    return (await tx.update(jobs).set({ status: "running", ownerEpoch: randomUUID(), leaseExpiresAt: lease })
      .where(eq(jobs.id, next.id)).returning())[0];
  });
  if (!job) return false;
  const lost = new AbortController();
  const heartbeat = setInterval(async () => {
    try {
      const [current] = await db.update(jobs).set({ leaseExpiresAt: lease }).where(owned(job)).returning({ id: jobs.id });
      if (!current) lost.abort();
    } catch (error) { lost.abort(error); }
  }, 10_000);
  try {
    await work(db, job, signal ? AbortSignal.any([signal, lost.signal]) : lost.signal);
  } catch (error) {
    // Cancellation or another owner can win even as a failure is recorded.
    if (!(error instanceof FeedbackLeaseLost)) throw error;
  } finally {
    clearInterval(heartbeat);
    await db.update(jobs).set({ status: "queued", ownerEpoch: null, leaseExpiresAt: null }).where(owned(job));
  }
  return true;
}
