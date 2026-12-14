/**
 * Standalone ECS Fargate background job entrypoint (`dist/run-job.js`) for
 * long-running jobs such as `owner_learning_review` (OpenAI Flex processing),
 * `audio_track` (multi-clip TTS backfill/ingestion), and Puzzler library builds
 * that can exceed AWS Lambda's 15-minute execution ceiling.
 */
import { and, inArray, isNull } from "drizzle-orm";
import {
  closeDB,
  createDB,
  schema,
  waitForDatabaseReady,
  type DrizzleDB,
} from "../db/index.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import {
  executeAsyncJob,
  parseAsyncJobEnvelope,
  type AsyncJobEnvelope,
} from "../services/async-job-runner.js";
import {
  enqueueAsyncJobIfConfigured,
  enqueueFargateJobIfConfigured,
  flushPendingCloudDispatches,
  dispatchPuzzlerJob,
  isPuzzlerLibraryJob,
  type AsyncJobKind,
} from "../services/cloud-job-dispatcher.js";
import { computeLeaseConflictDelaySeconds } from "../services/game-launch.js";

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function enqueueOwnerLearningReviewFollowUp(
  targetId: string,
  delaySeconds: number,
): Promise<boolean> {
  if (await enqueueFargateJobIfConfigured("owner_learning_review", targetId, { delaySeconds })) {
    return true;
  }
  return enqueueAsyncJobIfConfigured("owner_learning_review", targetId, { delaySeconds });
}

async function scheduleRemainingOwnerLearningWorkIfNeeded(
  db: DrizzleDB,
  targetId: string,
  interrupted: boolean,
): Promise<{ followUpScheduled: boolean; delaySeconds: number | null }> {
  const unresolved = await db
    .select({
      id: schema.agentLearningReviews.id,
      status: schema.agentLearningReviews.analysisStatus,
      leaseExpiresAt: schema.agentLearningReviews.leaseExpiresAt,
    })
    .from(schema.agentLearningReviews)
    .where(
      and(
        isNull(schema.agentLearningReviews.resolvedAt),
        inArray(schema.agentLearningReviews.analysisStatus, ["queued", "retry_queued", "running"]),
      ),
    );

  if (unresolved.length === 0) {
    return { followUpScheduled: false, delaySeconds: null };
  }

  const nowMs = Date.now();
  const activeLeasesMs = unresolved
    .filter((row) => row.status === "running" && row.leaseExpiresAt !== null)
    .map((row) => Date.parse(row.leaseExpiresAt!))
    .filter((ms) => Number.isFinite(ms) && ms > nowMs);

  // `claimOwnerLearningReview` serializes globally while any review has an active
  // `running` lease. Schedule right past `leaseExpiresAt` so crashed/preempted
  // containers recover automatically without tight-looping before lease expiry.
  const delaySeconds =
    activeLeasesMs.length > 0
      ? computeLeaseConflictDelaySeconds(Math.min(...activeLeasesMs), nowMs)
      : interrupted
        ? 10
        : 5;

  const enqueued = await enqueueOwnerLearningReviewFollowUp(targetId, delaySeconds);
  return { followUpScheduled: enqueued, delaySeconds };
}

export async function runFargateJobWorker(
  envelope: AsyncJobEnvelope,
  options: {
    db?: DrizzleDB;
    signal?: AbortSignal;
  } = {},
): Promise<{
  kind: AsyncJobKind;
  targetId: string;
  status: string;
  followUpScheduled?: boolean;
  followUpDelaySeconds?: number | null;
}> {
  if (!options.db) {
    await loadSsmEnvironmentIfConfigured();
    process.env.DB_POOL_MAX ??= "4";
    process.env.DB_IDLE_TIMEOUT_SECONDS ??= "20";
  }

  const ownsDb = !options.db;
  const db = options.db ?? createDB();
  const abortController = new AbortController();

  const handleSignal = (signalName: string) => {
    if (abortController.signal.aborted) return;
    console.info(
      `[run-job] Received ${signalName}; aborting ${envelope.kind}:${envelope.targetId}`,
    );
    abortController.abort(new Error(`Terminated by ${signalName}`));
  };
  const onSigTerm = () => handleSignal("SIGTERM");
  const onSigInt = () => handleSignal("SIGINT");
  const onExternalAbort = () => handleSignal("ABORT");
  process.once("SIGTERM", onSigTerm);
  process.once("SIGINT", onSigInt);
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    let dbReady = false;
    try {
      abortController.signal.throwIfAborted();
      await waitForDatabaseReady(db, {
        sleep: (ms) => abortableSleep(ms, abortController.signal),
      });
      dbReady = true;
      abortController.signal.throwIfAborted();
    } catch (startupError) {
      if (abortController.signal.aborted && isPuzzlerLibraryJob(envelope.kind)) {
        await dispatchPuzzlerJob(envelope.kind, envelope.targetId, 10, true);
        return { kind: envelope.kind, targetId: envelope.targetId, status: "interrupted", followUpScheduled: true, followUpDelaySeconds: 10 };
      }
      if (abortController.signal.aborted && envelope.kind === "audio_track") {
        const followUpScheduled = await enqueueAsyncJobIfConfigured("audio_track", envelope.targetId, {
          delaySeconds: 10,
        });
        return {
          kind: envelope.kind,
          targetId: envelope.targetId,
          status: "interrupted",
          followUpScheduled,
          followUpDelaySeconds: followUpScheduled ? 10 : null,
        };
      }
      if (abortController.signal.aborted && envelope.kind === "owner_learning_review") {
        const followUp = dbReady
          ? await scheduleRemainingOwnerLearningWorkIfNeeded(db, envelope.targetId, true)
          : {
              followUpScheduled: await enqueueOwnerLearningReviewFollowUp(envelope.targetId, 10),
              delaySeconds: 10,
            };
        return {
          kind: envelope.kind,
          targetId: envelope.targetId,
          status: "interrupted",
          followUpScheduled: followUp.followUpScheduled,
          followUpDelaySeconds: followUp.delaySeconds,
        };
      }
      throw startupError;
    }

    let outcome: { kind: AsyncJobKind; targetId: string; status: string };
    try {
      outcome = await executeAsyncJob(db, envelope, {
        signal: abortController.signal,
        runtime: "fargate",
      });
    } catch (jobError) {
      if (!abortController.signal.aborted) {
        throw jobError;
      }
      if (isPuzzlerLibraryJob(envelope.kind)) await dispatchPuzzlerJob(envelope.kind, envelope.targetId, 10, true);
      if (envelope.kind === "audio_track") {
        await enqueueAsyncJobIfConfigured("audio_track", envelope.targetId, { delaySeconds: 10 });
      }
      outcome = {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: "interrupted",
      };
    }

    if (
      envelope.kind === "owner_learning_review"
      && outcome.status !== "disabled_or_unconfigured"
    ) {
      const followUp = await scheduleRemainingOwnerLearningWorkIfNeeded(
        db,
        envelope.targetId,
        abortController.signal.aborted,
      );
      return {
        ...outcome,
        followUpScheduled: followUp.followUpScheduled,
        followUpDelaySeconds: followUp.delaySeconds,
      };
    }

    return outcome;
  } finally {
    process.removeListener("SIGTERM", onSigTerm);
    process.removeListener("SIGINT", onSigInt);
    options.signal?.removeEventListener("abort", onExternalAbort);
    await flushPendingCloudDispatches().catch((error) => {
      console.warn("[run-job] Cloud dispatch flush failed during shutdown", {
        kind: envelope.kind,
        targetId: envelope.targetId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    if (ownsDb) {
      await closeDB().catch(() => {});
    }
  }
}

if (import.meta.main) {
  await loadSsmEnvironmentIfConfigured();

  const jobKind = (process.env.JOB_KIND ?? process.argv[2] ?? "").trim() as AsyncJobKind;
  const targetId = (process.env.JOB_TARGET_ID ?? process.argv[3] ?? "").trim();

  const envelope = parseAsyncJobEnvelope(
    JSON.stringify({
      schema: "house.async-job.v1",
      kind: jobKind,
      targetId,
    }),
  );

  if (!envelope) {
    console.error("[run-job] Missing or invalid JOB_KIND / JOB_TARGET_ID", { jobKind, targetId });
    process.exit(2);
  }

  try {
    const outcome = await runFargateJobWorker(envelope);
    console.info(JSON.stringify({ ok: true, component: "fargate-job-worker", ...outcome }));
    process.exit(0);
  } catch (error) {
    console.error(
      JSON.stringify({
        ok: false,
        component: "fargate-job-worker",
        kind: envelope.kind,
        targetId: envelope.targetId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  }
}
