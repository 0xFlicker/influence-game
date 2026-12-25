import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, not, or, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { processAccountDeletionTask } from "./account-deletion-worker.js";
import { processBrowserNotificationDelivery } from "./browser-notifications.js";
import { flushDirtyWatchStateToPostgres, flushDirtyWatchStatsForAdminBestEffort } from "./watch-tracking.js";
import {
  expiredCharacterReferenceQueue,
  recoverAgentGenerationSlots,
} from "./agent-generations.js";
import { SCREENING_POLICY_VERSION } from "./agent-screening-policy.js";
import { isOpenAIAuthConfigured } from "@influence/engine/aws-oidc-auth";
import { createAgentScreeningProvider } from "./agent-screening-provider.js";
import { reconcileScreenedAgents } from "./agent-screening-publication.js";
import { claimAgentScreening, executeAgentScreening } from "./agent-screening-worker.js";
import { processAgentVisualUpdate } from "./agent-visual-updates.js";
import { runAudioTrack } from "./audio-tracks.js";
import { runAudioClipRetakeJob } from "./audio-clip-retake.js";
import {
  createGeminiBatchClient,
  nextBatchPollDelaySeconds,
  type GeminiBatchClient,
  type GeminiBatchStatusResult,
} from "./audio-gemini-batch.js";
import { AudioProviderFailure } from "./audio-provider.js";
import { settleInference } from "./inference-allowances.js";
import {
  conversionDeliveryEnvFromProcess,
  deliverPendingConversions,
  nextConversionFollowUpDelaySeconds,
  reconcileSignupConversions,
} from "./campaign-conversions.js";
import {
  finishChampionshipRosterLock,
  processChampionshipArtwork,
} from "./championship-artwork.js";
import { cutoutMode } from "./character-cutouts.js";
import {
  dispatchPendingCharacterCutoutsOnce,
  nextCharacterCutoutDispatchDelaySeconds,
} from "./character-cutout-dispatcher.js";
import { processCharacterReference } from "./character-reference-jobs.js";
import {
  configuredGameLaunchQueueUrl,
  drainCloudWakeupOutbox,
  enqueueAsyncJobIfConfigured,
  enqueueFargateJobIfConfigured,
  flushPendingCloudDispatches,
  dispatchPuzzlerJob,
  puzzlerLibraryJobKinds,
  type AsyncJobKind,
} from "./cloud-job-dispatcher.js";
import { runEpisodeJob } from "./episode-presentation.js";
import { runHouseCutJob } from "./house-cut-worker.js";
import { reconcileOwnerLearningFailureEvidence } from "./owner-learning-failure-reconciliation.js";
import { createOwnerLearningOpenAIProvider } from "./owner-learning-provider.js";
import {
  ownerLearningDeploymentEnabled,
  ownerLearningGenerationEnabled,
} from "./owner-learning-public.js";
import {
  claimOwnerLearningReview,
  runClaimedOwnerLearningReview,
} from "./owner-learning-worker.js";
import {
  reconcileProviderAttemptEvidence,
  reconcileProviderAttemptSpend,
  type ProviderSpendReconciliationResult,
} from "./provider-call-journal.js";
import { dispatchRenderJobs } from "./render-job-dispatch.js";
import { prepareRenderOrderJob } from "./production-render-order.js";
import { ordinaryRenderFilter } from "./render-jobs.js";
import {
  COMPLETED_GAME_VIEW_NAMES,
  EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS,
  flushPendingPublicProjectionRefreshes,
  invalidateStalePublicProjectionsAfterFailure,
  refreshPublicProjectionsBestEffort,
  refreshPublicProjectionsForTransition,
  type CompletedGameViewName,
  type PublicProjectionTransition,
} from "./public-read-projections.js";
import { pruneSignupCredentials } from "./signup-admission.js";
import {
  clearAllOwnerLearningActiveMcpGrantsInCloud,
  recordOwnerLearningActiveMcpGrantInCloud,
  removeOwnerLearningActiveMcpAccessGrantInCloud,
  removeOwnerLearningActiveMcpFamilyGrantsInCloud,
  syncUserAuthSnapshotToCloud,
} from "./auth-state-sync.js";
import { reconcileCloudShellStateJob } from "./shell-state-sync.js";
import { claimVisualMediaJob, executeVisualMediaJob } from "./visual-media-worker.js";
import {
  claimAgentMemoryCompactionJob,
  createOpenAIAgentMemoryCompactionProvider,
  runClaimedAgentMemoryCompactionJobWithHeartbeat,
} from "./agent-memory.js";

const VALID_JOB_KINDS = new Set<AsyncJobKind>([
  ...puzzlerLibraryJobKinds,
  "episode_name",
  "house_cut",
  "character_reference",
  "character_cutout_dispatch",
  "visual_repair",
  "audio_track",
  "audio_clip_retake",
  "agent_screening",
  "championship_artwork",
  "account_deletion",
  "conversion_delivery",
  "render_prepare",
  "render_dispatch",
  "agent_visual_update",
  "avatar_generation",
  "owner_learning_review",
  "owner_learning_evidence_prewarm",
  "provider_evidence_outbox",
  "owner_learning_failure_outbox",
  "discord_role_sync",
  "discord_announcement",
  "wakeup_outbox_recovery",
  "public_projection_refresh",
  "auth_state_snapshot_sync",
  "auth_state_owner_learning_sync",
  "auth_state_shell_sync",
  "web_push_delivery",
  "agent_memory_compaction",
  "watch_state_flush",
]);

export interface AsyncJobEnvelope {
  schema: "house.async-job.v1";
  kind: AsyncJobKind;
  targetId: string;
  payload?: Record<string, unknown>;
}

export function parseAsyncJobEnvelope(rawBody: string): AsyncJobEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.schema !== "house.async-job.v1") return null;
  if (typeof record.kind !== "string" || !VALID_JOB_KINDS.has(record.kind as AsyncJobKind)) {
    return null;
  }
  if (typeof record.targetId !== "string" || !record.targetId.trim()) return null;
  let payload: Record<string, unknown> | undefined;
  if (Object.hasOwn(record, "payload") && record.payload !== undefined) {
    if (!record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) {
      return null;
    }
    payload = record.payload as Record<string, unknown>;
  }
  return {
    schema: "house.async-job.v1",
    kind: record.kind as AsyncJobKind,
    targetId: record.targetId.trim(),
    ...(payload ? { payload } : {}),
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clampDelaySeconds(seconds: number, min = 2, max = 900): number {
  if (!Number.isFinite(seconds)) return min;
  return Math.max(min, Math.min(max, Math.ceil(seconds)));
}

function leaseFollowUpDelaySeconds(
  leaseUntilValue: string | Date | null | undefined,
  nowMs = Date.now(),
  min = 2,
  max = 900,
): number | null {
  if (!leaseUntilValue) return null;
  const leaseMs =
    leaseUntilValue instanceof Date ? leaseUntilValue.getTime() : Date.parse(leaseUntilValue);
  if (!Number.isFinite(leaseMs)) return null;
  return clampDelaySeconds(Math.ceil((leaseMs - nowMs) / 1000) + 2, min, max);
}

async function countUnsavedReadyCutouts(db: DrizzleDB): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.characterCutouts)
    .where(
      and(
        eq(schema.characterCutouts.status, "ready"),
        isNull(schema.characterCutouts.artSavedAt),
      ),
    );
  return row?.count ?? 0;
}

async function scheduleCutoutDispatchFollowUp(
  db: DrizzleDB,
  retryAttempt = 0,
): Promise<void> {
  const delaySeconds = await nextCharacterCutoutDispatchDelaySeconds(db, { retryAttempt });
  if (delaySeconds !== null) {
    await enqueueAsyncJobIfConfigured("character_cutout_dispatch", "followup", {
      delaySeconds,
      ...(retryAttempt > 0 ? { payload: { cutoutRetryAttempt: retryAttempt } } : {}),
    });
  }
}

async function resolveWaitingCharacterReferenceDelaySeconds(
  db: DrizzleDB,
  userId: string,
  pollAttempt: number,
): Promise<number | null> {
  const [activeSlot] = await db
    .select({
      minLease: sql<string | null>`min(${schema.inferenceReservations.executionLeaseUntil})::text`,
    })
    .from(schema.inferenceReservations)
    .where(
      and(
        eq(schema.inferenceReservations.userId, userId),
        eq(schema.inferenceReservations.category, "image"),
        inArray(schema.inferenceReservations.state, ["reserved", "dispatched", "uncertain"]),
        isNull(schema.inferenceReservations.executionReleasedAt),
        sql`${schema.inferenceReservations.executionLeaseUntil} > now()`,
      ),
    );
  if (activeSlot?.minLease) {
    const leaseMs = Date.parse(activeSlot.minLease);
    if (Number.isFinite(leaseMs)) {
      return clampDelaySeconds(Math.ceil((leaseMs - Date.now()) / 1000) + 2, 2, 602);
    }
  }
  if (pollAttempt >= 6) return null;
  return clampDelaySeconds(5 * 2 ** pollAttempt, 4, 300);
}

async function scheduleProviderEvidenceOutboxFollowUp(
  db: DrizzleDB,
  result: { attempted: number; stored: number; failed: number },
  spendResult?: ProviderSpendReconciliationResult,
  payload?: Record<string, unknown>,
): Promise<void> {
  if (result.attempted === 0 && result.failed > 0) {
    throw new Error("Provider evidence outbox claim failed; retaining SQS message for retry");
  }
  const [nextOutbox] = await db
    .select({
      attemptId: schema.providerAttemptEvidenceOutbox.attemptId,
      delaySeconds: sql<number>`GREATEST(
        1,
        LEAST(
          900,
          CEIL(EXTRACT(EPOCH FROM (
            GREATEST(
              ${schema.providerAttemptEvidenceOutbox.nextReconciliationAt}::timestamptz,
              COALESCE(${schema.providerAttemptEvidenceOutbox.claimExpiresAt}::timestamptz, '-infinity'::timestamptz)
            ) - now()
          )))
        )
      )::int`,
    })
    .from(schema.providerAttemptEvidenceOutbox)
    .where(
      sql`EXISTS (
        SELECT 1 FROM ${schema.providerCallAttempts} pca
        WHERE pca.id = ${schema.providerAttemptEvidenceOutbox.attemptId}
          AND pca.status <> 'reserved'
      )`,
    )
    .orderBy(
      sql`GREATEST(
        ${schema.providerAttemptEvidenceOutbox.nextReconciliationAt}::timestamptz,
        COALESCE(${schema.providerAttemptEvidenceOutbox.claimExpiresAt}::timestamptz, '-infinity'::timestamptz)
      ) ASC`,
      schema.providerAttemptEvidenceOutbox.createdAt,
    )
    .limit(1);
  if (nextOutbox) {
    await enqueueAsyncJobIfConfigured("provider_evidence_outbox", "sweep", {
      delaySeconds: nextOutbox.delaySeconds,
    });
    return;
  }

  const [pendingSpend] = await db
    .select({ id: schema.providerCallAttempts.id })
    .from(schema.providerCallAttempts)
    .where(
      and(
        inArray(schema.providerCallAttempts.status, ["indeterminate", "terminal"]),
        inArray(schema.providerCallAttempts.spendProjectionState, ["pending", "failed"]),
      ),
    )
    .limit(1);
  if (pendingSpend) {
    if ((spendResult?.projected ?? 0) > 0) {
      await enqueueAsyncJobIfConfigured("provider_evidence_outbox", "sweep", {
        delaySeconds: 2,
      });
      return;
    }
    const prevSpendRetry =
      typeof payload?.spendRetryAttempt === "number" ? payload.spendRetryAttempt : 0;
    if (prevSpendRetry < 6) {
      await enqueueAsyncJobIfConfigured("provider_evidence_outbox", "sweep", {
        delaySeconds: clampDelaySeconds(30 * 2 ** prevSpendRetry, 30, 900),
        payload: { spendRetryAttempt: prevSpendRetry + 1 },
      });
    }
  }
}

async function scheduleOwnerLearningFailureOutboxFollowUp(
  db: DrizzleDB,
  result: { attempted: number; stored: number; failed: number },
): Promise<void> {
  if (result.attempted === 0 && result.failed > 0) {
    throw new Error("Owner learning failure evidence outbox claim failed; retaining SQS message for retry");
  }
  const [nextFailureOutbox] = await db
    .select({
      diagnosticId: schema.agentLearningReviewFailureEvidenceOutbox.diagnosticId,
      delaySeconds: sql<number>`GREATEST(
        1,
        LEAST(
          900,
          CEIL(EXTRACT(EPOCH FROM (
            GREATEST(
              ${schema.agentLearningReviewFailureEvidenceOutbox.nextReconciliationAt}::timestamptz,
              COALESCE(${schema.agentLearningReviewFailureEvidenceOutbox.claimExpiresAt}::timestamptz, '-infinity'::timestamptz)
            ) - now()
          )))
        )
      )::int`,
    })
    .from(schema.agentLearningReviewFailureEvidenceOutbox)
    .orderBy(
      sql`GREATEST(
        ${schema.agentLearningReviewFailureEvidenceOutbox.nextReconciliationAt}::timestamptz,
        COALESCE(${schema.agentLearningReviewFailureEvidenceOutbox.claimExpiresAt}::timestamptz, '-infinity'::timestamptz)
      ) ASC`,
      schema.agentLearningReviewFailureEvidenceOutbox.createdAt,
    )
    .limit(1);
  if (nextFailureOutbox) {
    await enqueueAsyncJobIfConfigured("owner_learning_failure_outbox", "sweep", {
      delaySeconds: nextFailureOutbox.delaySeconds,
    });
  }
}

export async function executeAsyncJob(
  db: DrizzleDB,
  envelope: AsyncJobEnvelope,
  options: {
    signal?: AbortSignal;
    runtime?: "lambda" | "fargate";
    geminiBatchClient?: GeminiBatchClient;
    executeVisualMedia?: typeof executeVisualMediaJob;
  } = {},
): Promise<{ kind: AsyncJobKind; targetId: string; status: string }> {
  const signal = options.signal ?? new AbortController().signal;

  try {
  switch (envelope.kind) {
    case "episode_name": {
      await runEpisodeJob(db, undefined, AbortSignal.any([signal, AbortSignal.timeout(50_000)]));
      await refreshPublicProjectionsBestEffort(db, {
        kind: "game_changed",
        gameId: envelope.targetId !== "sweep" ? envelope.targetId : undefined,
        views: EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS,
      });
      const [activeLease] = await db
        .select({
          gameId: schema.gameEpisodePresentations.gameId,
          leaseUntil: schema.gameEpisodePresentations.leaseUntil,
        })
        .from(schema.gameEpisodePresentations)
        .where(
          and(
            eq(schema.gameEpisodePresentations.locked, false),
            eq(schema.gameEpisodePresentations.status, "generating"),
            sql`${schema.gameEpisodePresentations.leaseUntil} IS NOT NULL AND ${schema.gameEpisodePresentations.leaseUntil}::timestamptz > now()`,
          ),
        )
        .orderBy(sql`${schema.gameEpisodePresentations.leaseUntil}::timestamptz ASC`)
        .limit(1);
      if (activeLease) {
        const delaySeconds = leaseFollowUpDelaySeconds(activeLease.leaseUntil) ?? 2;
        await enqueueAsyncJobIfConfigured("episode_name", activeLease.gameId, { delaySeconds });
      } else {
        const [remaining] = await db
          .select({ gameId: schema.gameEpisodePresentations.gameId })
          .from(schema.gameEpisodePresentations)
          .where(
            and(
              eq(schema.gameEpisodePresentations.locked, false),
              sql`(${schema.gameEpisodePresentations.status} = 'queued' OR (${schema.gameEpisodePresentations.status} = 'generating' AND (${schema.gameEpisodePresentations.leaseUntil} IS NULL OR ${schema.gameEpisodePresentations.leaseUntil}::timestamptz <= now())))`,
            ),
          )
          .limit(1);
        if (remaining) {
          await enqueueAsyncJobIfConfigured("episode_name", remaining.gameId, { delaySeconds: 1 });
        }
      }
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "house_cut": {
      if (!isOpenAIAuthConfigured()) {
        return { kind: envelope.kind, targetId: envelope.targetId, status: "skipped_no_api_key" };
      }
      const claimed = await runHouseCutJob(db, undefined, signal);
      if (claimed) {
        await enqueueAsyncJobIfConfigured("render_dispatch", envelope.targetId);
      }
      const [activeLease] = await db
        .select({
          id: schema.houseCutJobs.id,
          leaseUntil: schema.houseCutJobs.leaseUntil,
        })
        .from(schema.houseCutJobs)
        .where(
          and(
            eq(schema.houseCutJobs.status, "running"),
            sql`${schema.houseCutJobs.leaseUntil} IS NOT NULL AND ${schema.houseCutJobs.leaseUntil} > now()`,
          ),
        )
        .orderBy(asc(schema.houseCutJobs.leaseUntil))
        .limit(1);
      if (activeLease) {
        const delaySeconds = leaseFollowUpDelaySeconds(activeLease.leaseUntil) ?? 2;
        await enqueueAsyncJobIfConfigured("house_cut", activeLease.id, { delaySeconds });
      } else {
        const [remaining] = await db
          .select({ id: schema.houseCutJobs.id })
          .from(schema.houseCutJobs)
          .where(
            sql`${schema.houseCutJobs.status} = 'queued' OR (${schema.houseCutJobs.status} = 'running' AND (${schema.houseCutJobs.leaseUntil} IS NULL OR ${schema.houseCutJobs.leaseUntil} <= now()))`,
          )
          .limit(1);
        if (remaining) {
          await enqueueAsyncJobIfConfigured("house_cut", remaining.id, {
            delaySeconds: claimed ? 1 : 2,
          });
        }
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: claimed ? "processed" : "idle_or_busy",
      };
    }

    case "character_cutout_dispatch": {
      const prevRetryAttempt =
        typeof envelope.payload?.cutoutRetryAttempt === "number"
          ? envelope.payload.cutoutRetryAttempt
          : 0;
      const beforeUnsaved = await countUnsavedReadyCutouts(db);
      const { submitted } = await dispatchPendingCharacterCutoutsOnce(db);
      const afterUnsaved = await countUnsavedReadyCutouts(db);
      const madeProgress = submitted > 0 || afterUnsaved < beforeUnsaved;
      const nextRetryAttempt = madeProgress ? 0 : prevRetryAttempt + 1;
      await scheduleCutoutDispatchFollowUp(db, nextRetryAttempt);
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: submitted > 0 ? "submitted" : "idle",
      };
    }

    case "character_reference": {
      await recoverAgentGenerationSlots(db);
      await processCharacterReference(db, signal);
      const pollAttempt =
        typeof envelope.payload?.pollAttempt === "number" ? envelope.payload.pollAttempt : 0;
      const [targetJob] = await db
        .select({
          id: schema.characterReferenceJobs.id,
          userId: schema.characterReferenceJobs.userId,
          status: schema.characterReferenceJobs.status,
          stage: schema.characterReferenceJobs.stage,
        })
        .from(schema.characterReferenceJobs)
        .where(
          and(
            eq(schema.characterReferenceJobs.id, envelope.targetId),
            eq(schema.characterReferenceJobs.status, "queued"),
            not(expiredCharacterReferenceQueue),
          ),
        )
        .limit(1);
      if (targetJob) {
        let delaySeconds: number | null = null;
        if (targetJob.stage === "background") {
          await dispatchPendingCharacterCutoutsOnce(db);
          await scheduleCutoutDispatchFollowUp(db);
          if (cutoutMode() !== "disabled" || pollAttempt < 2) {
            delaySeconds = clampDelaySeconds(10 * 2 ** Math.min(pollAttempt, 5), 10, 300);
          }
        } else if (targetJob.stage === "waiting") {
          delaySeconds = await resolveWaitingCharacterReferenceDelaySeconds(
            db,
            targetJob.userId,
            pollAttempt,
          );
        } else if (pollAttempt < 6) {
          delaySeconds = clampDelaySeconds(5 * 2 ** pollAttempt, 4, 300);
        }
        if (delaySeconds !== null) {
          await enqueueAsyncJobIfConfigured("character_reference", targetJob.id, {
            delaySeconds,
            payload: { pollAttempt: pollAttempt + 1 },
          });
        }
      } else {
        const [otherQueued] = await db
          .select({
            id: schema.characterReferenceJobs.id,
            userId: schema.characterReferenceJobs.userId,
            status: schema.characterReferenceJobs.status,
            stage: schema.characterReferenceJobs.stage,
          })
          .from(schema.characterReferenceJobs)
          .where(
            or(
              and(
                eq(schema.characterReferenceJobs.status, "queued"),
                not(expiredCharacterReferenceQueue),
              ),
              and(
                eq(schema.characterReferenceJobs.status, "processing"),
                sql`(${schema.characterReferenceJobs.leaseUntil} IS NULL OR ${schema.characterReferenceJobs.leaseUntil}::timestamptz <= now())`,
              ),
            ),
          )
          .orderBy(asc(sql`${schema.characterReferenceJobs.updatedAt}::timestamptz`), asc(schema.characterReferenceJobs.id))
          .limit(1);
        if (otherQueued) {
          let delaySeconds: number | null = 2;
          if (otherQueued.status === "queued" && otherQueued.stage === "waiting") {
            delaySeconds = await resolveWaitingCharacterReferenceDelaySeconds(
              db,
              otherQueued.userId,
              0,
            );
          } else if (otherQueued.status === "queued" && otherQueued.stage === "background") {
            delaySeconds = 10;
          }
          if (delaySeconds !== null) {
            await enqueueAsyncJobIfConfigured("character_reference", otherQueued.id, {
              delaySeconds,
            });
          }
        } else {
          const [activeProcessing] = await db
            .select({
              id: schema.characterReferenceJobs.id,
              leaseUntil: schema.characterReferenceJobs.leaseUntil,
            })
            .from(schema.characterReferenceJobs)
            .where(
              and(
                eq(schema.characterReferenceJobs.status, "processing"),
                sql`${schema.characterReferenceJobs.leaseUntil} IS NOT NULL AND ${schema.characterReferenceJobs.leaseUntil}::timestamptz > now()`,
              ),
            )
            .orderBy(sql`${schema.characterReferenceJobs.leaseUntil}::timestamptz ASC`)
            .limit(1);
          if (activeProcessing) {
            const delaySeconds = leaseFollowUpDelaySeconds(activeProcessing.leaseUntil) ?? 2;
            await enqueueAsyncJobIfConfigured("character_reference", activeProcessing.id, {
              delaySeconds,
            });
          }
        }
      }
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "visual_repair": {
      const owner = randomUUID();
      const job = await claimVisualMediaJob(db, owner);
      if (job) {
        const controller = new AbortController();
        const combinedSignal = AbortSignal.any([signal, controller.signal]);
        const expiry = () => new Date(Date.now() + 60_000).toISOString();
        const heartbeat = setInterval(() => {
          void db
            .update(schema.visualRepairJobs)
            .set({ leaseUntil: expiry() })
            .where(
              and(
                eq(schema.visualRepairJobs.id, job.id),
                eq(schema.visualRepairJobs.owner, owner),
                sql`${schema.visualRepairJobs.leaseUntil}::timestamptz > now()`,
              ),
            )
            .returning({ id: schema.visualRepairJobs.id })
            .then((rows) => {
              if (!rows.length) controller.abort(new Error("Media lease expired"));
            })
            .catch((error) => controller.abort(error));
        }, 15_000);
        heartbeat.unref();
        try {
          await (options.executeVisualMedia ?? executeVisualMediaJob)(db, job, combinedSignal);
        } finally {
          clearInterval(heartbeat);
        }
      }
      const [activeLease] = await db
        .select({
          id: schema.visualRepairJobs.id,
          leaseUntil: schema.visualRepairJobs.leaseUntil,
        })
        .from(schema.visualRepairJobs)
        .where(
          and(
            inArray(schema.visualRepairJobs.status, ["rendering", "verifying"]),
            sql`${schema.visualRepairJobs.leaseUntil} IS NOT NULL AND ${schema.visualRepairJobs.leaseUntil}::timestamptz > now()`,
          ),
        )
        .orderBy(sql`${schema.visualRepairJobs.leaseUntil}::timestamptz ASC`)
        .limit(1);
      if (activeLease) {
        const delaySeconds = leaseFollowUpDelaySeconds(activeLease.leaseUntil) ?? 2;
        await enqueueAsyncJobIfConfigured("visual_repair", activeLease.id, { delaySeconds });
      } else {
        const [remaining] = await db
          .select({
            id: schema.visualRepairJobs.id,
            status: schema.visualRepairJobs.status,
            leaseUntil: schema.visualRepairJobs.leaseUntil,
          })
          .from(schema.visualRepairJobs)
          .where(
            sql`${schema.visualRepairJobs.status} = 'queued' OR (${schema.visualRepairJobs.status} IN ('rendering', 'verifying') AND (${schema.visualRepairJobs.leaseUntil} IS NULL OR ${schema.visualRepairJobs.leaseUntil}::timestamptz <= now()))`,
          )
          .orderBy(
            sql`CASE WHEN ${schema.visualRepairJobs.status} = 'queued' AND ${schema.visualRepairJobs.leaseUntil} IS NOT NULL AND ${schema.visualRepairJobs.leaseUntil}::timestamptz > now() THEN 1 ELSE 0 END ASC`,
            sql`CASE WHEN ${schema.visualRepairJobs.status} = 'queued' AND ${schema.visualRepairJobs.leaseUntil} IS NOT NULL AND ${schema.visualRepairJobs.leaseUntil}::timestamptz > now() THEN ${schema.visualRepairJobs.leaseUntil}::timestamptz ELSE ${schema.visualRepairJobs.createdAt}::timestamptz END ASC`,
            asc(schema.visualRepairJobs.id),
          )
          .limit(1);
        if (remaining) {
          const deferredDelay =
            remaining.status === "queued" && remaining.leaseUntil
              ? leaseFollowUpDelaySeconds(remaining.leaseUntil)
              : null;
          await enqueueAsyncJobIfConfigured("visual_repair", remaining.id, {
            delaySeconds: deferredDelay ?? (job ? 1 : 2),
          });
        }
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: job ? "processed" : "idle_or_busy",
      };
    }

    case "audio_track": {
      const runtime =
        options.runtime ?? (process.env.HOUSE_RUNTIME_PLATFORM === "aws-lambda" ? "lambda" : "fargate");
      const targetTrackId = UUID_RE.test(envelope.targetId) ? envelope.targetId : undefined;
      const batchJobName = typeof envelope.payload?.geminiBatchJobName === "string"
        ? envelope.payload.geminiBatchJobName.trim()
        : "";
      const batchPollCount = typeof envelope.payload?.pollCount === "number" && Number.isFinite(envelope.payload.pollCount)
        ? Math.max(1, Math.floor(envelope.payload.pollCount))
        : 1;
      let prefetchedBatchStatus: GeminiBatchStatusResult | undefined;
      let expectedBatchJobName: string | undefined;
      let ignoreBatchPollSchedule = false;

      if (batchJobName && batchPollCount <= 320) {
        const batchClient = options.geminiBatchClient ?? createGeminiBatchClient();
        try {
          const status = await batchClient.getBatch(batchJobName, signal);
          if (status.state === "JOB_STATE_PENDING" || status.state === "JOB_STATE_RUNNING") {
            const nextPollCount = batchPollCount + 1;
            const delaySeconds = nextBatchPollDelaySeconds(nextPollCount);
            await enqueueAsyncJobIfConfigured("audio_track", envelope.targetId, {
              delaySeconds,
              payload: {
                geminiBatchJobName: batchJobName,
                pollCount: nextPollCount,
              },
            });
            return {
              kind: envelope.kind,
              targetId: envelope.targetId,
              status: "batch_pending",
            };
          }
          prefetchedBatchStatus = status;
          expectedBatchJobName = batchJobName;
          ignoreBatchPollSchedule = true;
        } catch (error) {
          if (error instanceof AudioProviderFailure && !error.retryable) {
            expectedBatchJobName = batchJobName;
            ignoreBatchPollSchedule = true;
          } else {
            throw error;
          }
        }
      } else if (batchJobName) {
        expectedBatchJobName = batchJobName;
        ignoreBatchPollSchedule = true;
      }

      const scheduleAudioFollowUp = async (
        claimed: boolean,
        followUpOptions: { skipRemaining?: boolean } = {},
      ): Promise<void> => {
        if (!followUpOptions.skipRemaining) {
          const [remaining] = await db
            .select({ id: schema.gameAudioTracks.id })
            .from(schema.gameAudioTracks)
            .where(
              sql`(${schema.gameAudioTracks.active} OR ${schema.gameAudioTracks.mode} = 'backfill')
                AND (
                  (${schema.gameAudioTracks.status} = 'queued'
                    AND (${schema.gameAudioTracks.retryAfterAt} IS NULL OR ${schema.gameAudioTracks.retryAfterAt} <= now())
                    AND (${schema.gameAudioTracks.geminiBatchState} IS NULL
                      OR ${schema.gameAudioTracks.geminiBatchState}->>'nextPollAt' IS NULL
                      OR (${schema.gameAudioTracks.geminiBatchState}->>'nextPollAt')::timestamptz <= now()))
                  OR (${schema.gameAudioTracks.status} = 'running'
                    AND (${schema.gameAudioTracks.leaseExpiresAt} IS NULL OR ${schema.gameAudioTracks.leaseExpiresAt} <= now()))
                )`,
            )
            .limit(1);
          if (remaining) {
            await enqueueAsyncJobIfConfigured("audio_track", remaining.id, {
              delaySeconds: claimed ? 1 : 2,
            });
            return;
          }
        }
        const [activeLease] = await db
          .select({
            id: schema.gameAudioTracks.id,
            leaseExpiresAt: schema.gameAudioTracks.leaseExpiresAt,
          })
          .from(schema.gameAudioTracks)
          .where(
            sql`(${schema.gameAudioTracks.active} OR ${schema.gameAudioTracks.mode} = 'backfill')
              AND ${schema.gameAudioTracks.status} = 'running'
              AND ${schema.gameAudioTracks.leaseExpiresAt} IS NOT NULL
              AND ${schema.gameAudioTracks.leaseExpiresAt} > now()`,
          )
          .orderBy(asc(schema.gameAudioTracks.leaseExpiresAt))
          .limit(1);
        if (activeLease) {
          const delaySeconds = leaseFollowUpDelaySeconds(activeLease.leaseExpiresAt) ?? 2;
          await enqueueAsyncJobIfConfigured("audio_track", activeLease.id, { delaySeconds });
        } else if (!claimed) {
          const [delayedRetry] = await db
            .select({
              id: schema.gameAudioTracks.id,
              retryAfterAt: schema.gameAudioTracks.retryAfterAt,
            })
            .from(schema.gameAudioTracks)
            .where(
              sql`(${schema.gameAudioTracks.active} OR ${schema.gameAudioTracks.mode} = 'backfill')
                AND ${schema.gameAudioTracks.status} = 'queued'
                AND ${schema.gameAudioTracks.retryAfterAt} IS NOT NULL
                AND ${schema.gameAudioTracks.retryAfterAt} > now()`,
            )
            .orderBy(asc(schema.gameAudioTracks.retryAfterAt))
            .limit(1);
          const [delayedBatch] = await db
            .select({
              id: schema.gameAudioTracks.id,
              geminiBatchState: schema.gameAudioTracks.geminiBatchState,
            })
            .from(schema.gameAudioTracks)
            .where(
              sql`(${schema.gameAudioTracks.active} OR ${schema.gameAudioTracks.mode} = 'backfill')
                AND ${schema.gameAudioTracks.status} = 'queued'
                AND ${schema.gameAudioTracks.geminiBatchState}->>'nextPollAt' IS NOT NULL
                AND (${schema.gameAudioTracks.geminiBatchState}->>'nextPollAt')::timestamptz > now()`,
            )
            .orderBy(sql`(${schema.gameAudioTracks.geminiBatchState}->>'nextPollAt')::timestamptz ASC`)
            .limit(1);
          const retryMs = delayedRetry?.retryAfterAt ? delayedRetry.retryAfterAt.getTime() : Number.POSITIVE_INFINITY;
          const batchMs = delayedBatch?.geminiBatchState?.nextPollAt
            ? Date.parse(delayedBatch.geminiBatchState.nextPollAt)
            : Number.POSITIVE_INFINITY;
          if (Number.isFinite(retryMs) && retryMs <= batchMs && delayedRetry) {
            const delaySeconds = Math.max(2, Math.min(900, Math.ceil((retryMs - Date.now()) / 1000)));
            await enqueueAsyncJobIfConfigured("audio_track", delayedRetry.id, { delaySeconds });
          } else if (delayedBatch && Number.isFinite(batchMs)) {
            const delaySeconds = Math.max(2, Math.min(900, Math.ceil((batchMs - Date.now()) / 1000)));
            await enqueueAsyncJobIfConfigured("audio_track", delayedBatch.id, {
              delaySeconds,
              ...(delayedBatch.geminiBatchState?.jobName
                ? {
                    payload: {
                      geminiBatchJobName: delayedBatch.geminiBatchState.jobName,
                      pollCount: Math.max(1, (delayedBatch.geminiBatchState.pollCount ?? 0) + 1),
                    },
                  }
                : {}),
            });
          }
        }
      };

      // Offload track synthesis and batch ingestion to ECS Fargate (`dist/run-job.js`)
      // so multi-hundred/thousand-clip tracks never hit Lambda's 15-minute ceiling,
      // while keeping stateless zero-DB Gemini Batch polling above on Lambda.
      if (runtime === "lambda" && configuredGameLaunchQueueUrl()) {
        if (expectedBatchJobName) {
          const [batchTarget] = targetTrackId
            ? await db
                .select({ id: schema.gameAudioTracks.id })
                .from(schema.gameAudioTracks)
                .where(
                  and(
                    eq(schema.gameAudioTracks.id, targetTrackId),
                    sql`${schema.gameAudioTracks.geminiBatchState}->>'jobName' = ${expectedBatchJobName}`,
                    sql`(${schema.gameAudioTracks.active} OR ${schema.gameAudioTracks.mode} = 'backfill')
                      AND (
                        (${schema.gameAudioTracks.status} = 'queued'
                          AND (${schema.gameAudioTracks.retryAfterAt} IS NULL OR ${schema.gameAudioTracks.retryAfterAt} <= now()))
                        OR (${schema.gameAudioTracks.status} = 'running'
                          AND (${schema.gameAudioTracks.leaseExpiresAt} IS NULL OR ${schema.gameAudioTracks.leaseExpiresAt} <= now()))
                      )`,
                  ),
                )
                .limit(1)
            : [];
          if (!batchTarget) {
            return {
              kind: envelope.kind,
              targetId: envelope.targetId,
              status: "idle",
            };
          }
          await enqueueFargateJobIfConfigured("audio_track", batchTarget.id);
          return {
            kind: envelope.kind,
            targetId: batchTarget.id,
            status: "dispatched_to_fargate",
          };
        }

        const fargateEligibleFilter = sql`(${schema.gameAudioTracks.active} OR ${schema.gameAudioTracks.mode} = 'backfill')
          AND (
            (${schema.gameAudioTracks.status} = 'queued'
              AND (${schema.gameAudioTracks.retryAfterAt} IS NULL OR ${schema.gameAudioTracks.retryAfterAt} <= now())
              AND (${schema.gameAudioTracks.geminiBatchState} IS NULL
                OR ${schema.gameAudioTracks.geminiBatchState}->>'nextPollAt' IS NULL
                OR (${schema.gameAudioTracks.geminiBatchState}->>'nextPollAt')::timestamptz <= now()))
            OR (${schema.gameAudioTracks.status} = 'running'
              AND (${schema.gameAudioTracks.leaseExpiresAt} IS NULL OR ${schema.gameAudioTracks.leaseExpiresAt} <= now()))
          )
          AND NOT (
            ${schema.gameAudioTracks.mode} = 'live'
            AND EXISTS (
              SELECT 1 FROM ${schema.gameRunOwners} gro
              INNER JOIN ${schema.games} g ON g.id = gro.game_id
              WHERE gro.game_id = ${schema.gameAudioTracks.gameId}
                AND g.status = 'in_progress'
                AND gro.status = 'active'
                AND gro.expires_at IS NOT NULL
                AND gro.expires_at::timestamptz > now()
            )
          )`;

        const [preferredTarget] = targetTrackId
          ? await db
              .select({ id: schema.gameAudioTracks.id })
              .from(schema.gameAudioTracks)
              .where(and(eq(schema.gameAudioTracks.id, targetTrackId), fargateEligibleFilter))
              .limit(1)
          : [];
        const claimableTarget = preferredTarget ?? (
          await db
            .select({ id: schema.gameAudioTracks.id })
            .from(schema.gameAudioTracks)
            .where(fargateEligibleFilter)
            .orderBy(asc(schema.gameAudioTracks.createdAt))
            .limit(1)
        )[0];

        if (claimableTarget) {
          await enqueueFargateJobIfConfigured("audio_track", claimableTarget.id);
          return {
            kind: envelope.kind,
            targetId: claimableTarget.id,
            status: "dispatched_to_fargate",
          };
        }

        await scheduleAudioFollowUp(false, { skipRemaining: true });
        return {
          kind: envelope.kind,
          targetId: envelope.targetId,
          status: "idle",
        };
      }

      const onlyTrackId = expectedBatchJobName
        ? envelope.targetId
        : runtime === "fargate" && targetTrackId
          ? targetTrackId
          : undefined;
      const fargateDeferOptions = runtime === "fargate"
        ? { deferBackoffThresholdMs: 65_000 }
        : {};
      const runOptions = expectedBatchJobName
        ? {
            ...fargateDeferOptions,
            batchClient: options.geminiBatchClient,
            expectedBatchJobName,
            prefetchedBatchStatus,
            ignoreBatchPollSchedule,
          }
        : runtime === "fargate" && onlyTrackId
          ? {
              ...fargateDeferOptions,
              ...(options.geminiBatchClient ? { batchClient: options.geminiBatchClient } : {}),
              ignoreBatchPollSchedule: true,
            }
          : options.geminiBatchClient || runtime === "fargate"
            ? {
                ...fargateDeferOptions,
                ...(options.geminiBatchClient ? { batchClient: options.geminiBatchClient } : {}),
              }
            : undefined;

      const claimed = await runAudioTrack(
        db,
        undefined,
        signal,
        onlyTrackId,
        runOptions,
      );
      if (signal.aborted) {
        return {
          kind: envelope.kind,
          targetId: envelope.targetId,
          status: "interrupted",
        };
      }
      await scheduleAudioFollowUp(claimed);
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: claimed ? "processed" : "idle",
      };
    }

    case "audio_clip_retake": {
      const targetJobId = UUID_RE.test(envelope.targetId) ? envelope.targetId : undefined;
      const outcome = await runAudioClipRetakeJob(db, {
        onlyJobId: targetJobId,
        signal,
      });
      if (outcome === "interrupted" || outcome === "requeued") {
        return {
          kind: envelope.kind,
          targetId: envelope.targetId,
          status: outcome,
        };
      }
      const [remaining] = await db
        .select({ id: schema.audioClipRetakeJobs.id })
        .from(schema.audioClipRetakeJobs)
        .where(
          sql`${schema.audioClipRetakeJobs.status} = 'queued' OR (${schema.audioClipRetakeJobs.status} = 'running' AND (${schema.audioClipRetakeJobs.leaseUntil} IS NULL OR ${schema.audioClipRetakeJobs.leaseUntil} <= now()))`,
        )
        .orderBy(asc(schema.audioClipRetakeJobs.createdAt), asc(schema.audioClipRetakeJobs.id))
        .limit(1);
      if (remaining) {
        await enqueueAsyncJobIfConfigured("audio_clip_retake", remaining.id, {
          delaySeconds: outcome === "processed" ? 1 : 2,
        });
      } else {
        const [activeLease] = await db
          .select({
            id: schema.audioClipRetakeJobs.id,
            leaseUntil: schema.audioClipRetakeJobs.leaseUntil,
          })
          .from(schema.audioClipRetakeJobs)
          .where(
            and(
              eq(schema.audioClipRetakeJobs.status, "running"),
              sql`${schema.audioClipRetakeJobs.leaseUntil} IS NOT NULL AND ${schema.audioClipRetakeJobs.leaseUntil} > now()`,
            ),
          )
          .orderBy(asc(schema.audioClipRetakeJobs.leaseUntil))
          .limit(1);
        if (activeLease) {
          const delaySeconds = leaseFollowUpDelaySeconds(activeLease.leaseUntil) ?? 2;
          await enqueueAsyncJobIfConfigured("audio_clip_retake", activeLease.id, { delaySeconds });
        }
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: outcome,
      };
    }

    case "agent_screening": {
      await reconcileScreenedAgents(db);
      if (!isOpenAIAuthConfigured()) {
        return { kind: envelope.kind, targetId: envelope.targetId, status: "skipped_no_api_key" };
      }
      const job = await claimAgentScreening(db);
      if (job) {
        const controller = new AbortController();
        const combinedSignal = AbortSignal.any([signal, controller.signal]);
        const heartbeat = setInterval(() => {
          void db
            .update(schema.agentScreenings)
            .set({ leaseUntil: sql`now() + interval '5 minutes'` })
            .where(
              and(
                eq(schema.agentScreenings.id, job.id),
                eq(schema.agentScreenings.owner, job.owner!),
                eq(schema.agentScreenings.status, "running"),
                sql`${schema.agentScreenings.leaseUntil} > now()`,
              ),
            )
            .returning({ id: schema.agentScreenings.id })
            .then((rows) => {
              if (!rows.length) controller.abort();
            })
            .catch(() => controller.abort());
        }, 15_000);
        heartbeat.unref();
        try {
          await executeAgentScreening(db, job, createAgentScreeningProvider(), combinedSignal);
        } finally {
          clearInterval(heartbeat);
        }
      }
      const [remaining] = await db
        .select({ id: schema.agentScreenings.id })
        .from(schema.agentScreenings)
        .where(
          and(
            eq(schema.agentScreenings.policyVersion, SCREENING_POLICY_VERSION),
            or(
              eq(schema.agentScreenings.status, "pending"),
              and(
                eq(schema.agentScreenings.status, "running"),
                sql`(${schema.agentScreenings.leaseUntil} IS NULL OR ${schema.agentScreenings.leaseUntil} <= now())`,
              ),
            ),
          ),
        )
        .limit(1);
      if (remaining) {
        await enqueueAsyncJobIfConfigured("agent_screening", remaining.id, { delaySeconds: 1 });
      } else {
        let scheduledVisibilityFollowUp = false;
        if (!job && envelope.targetId !== "sweep") {
          const visibilityAttempt =
            typeof envelope.payload?.visibilityAttempt === "number"
              ? envelope.payload.visibilityAttempt
              : 0;
          if (visibilityAttempt < 4) {
            const [visible] = await db
              .select({ id: schema.agentScreenings.id })
              .from(schema.agentScreenings)
              .where(
                or(
                  eq(schema.agentScreenings.contentRevisionId, envelope.targetId),
                  eq(schema.agentScreenings.id, envelope.targetId),
                ),
              )
              .limit(1);
            if (!visible) {
              const backoffSeconds = [2, 5, 15, 30][visibilityAttempt] ?? 15;
              await enqueueAsyncJobIfConfigured("agent_screening", envelope.targetId, {
                delaySeconds: backoffSeconds,
                payload: { visibilityAttempt: visibilityAttempt + 1 },
              });
              scheduledVisibilityFollowUp = true;
            }
          }
        }
        if (!scheduledVisibilityFollowUp) {
          const [activeLease] = await db
            .select({
              id: schema.agentScreenings.id,
              leaseUntil: schema.agentScreenings.leaseUntil,
            })
            .from(schema.agentScreenings)
            .where(
              and(
                eq(schema.agentScreenings.policyVersion, SCREENING_POLICY_VERSION),
                eq(schema.agentScreenings.status, "running"),
                sql`${schema.agentScreenings.leaseUntil} IS NOT NULL AND ${schema.agentScreenings.leaseUntil} > now()`,
              ),
            )
            .orderBy(asc(schema.agentScreenings.leaseUntil))
            .limit(1);
          if (activeLease) {
            const delaySeconds = leaseFollowUpDelaySeconds(activeLease.leaseUntil) ?? 2;
            await enqueueAsyncJobIfConfigured("agent_screening", activeLease.id, { delaySeconds });
          }
        }
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: job ? "processed" : "idle",
      };
    }

    case "championship_artwork": {
      const eventId = envelope.targetId !== "all" ? envelope.targetId : undefined;
      const outcomes = await processChampionshipArtwork(db, eventId ? { eventId } : {});
      if (eventId) {
        await finishChampionshipRosterLock(db, eventId).catch(() => undefined);
        await dispatchPendingCharacterCutoutsOnce(db);
        await scheduleCutoutDispatchFollowUp(db);
      }
      const failedEventIds = new Set(
        outcomes
          .filter((outcome) => outcome.status === "retry" && (!eventId || outcome.id === eventId))
          .map((outcome) => outcome.id),
      );
      const pendingArtwork = await db
        .select({
          id: schema.championshipArtwork.id,
          eventId: schema.championshipArtwork.eventId,
          status: schema.championshipArtwork.status,
          leaseUntil: schema.championshipArtwork.leaseUntil,
          nextAttemptAt: schema.championshipArtwork.nextAttemptAt,
        })
        .from(schema.championshipArtwork)
        .innerJoin(
          schema.championshipEvents,
          eq(schema.championshipEvents.id, schema.championshipArtwork.eventId),
        )
        .where(
          and(
            eq(schema.championshipEvents.status, "preparing"),
            eq(schema.championshipArtwork.selected, true),
            inArray(schema.championshipArtwork.status, ["queued", "retry", "processing"]),
            sql`NOT EXISTS (
              SELECT 1
              FROM ${schema.visualRenderOperations} vro
              INNER JOIN ${schema.visualRenderAttempts} vra
                ON vra.operation_id = vro.id
              WHERE vro.user_id = ${schema.championshipArtwork.ownerId}
                AND vro.operation_key IN (
                  'championship-art:' || ${schema.championshipArtwork.id} || ':body',
                  'championship-art:' || ${schema.championshipArtwork.id} || ':avatar'
                )
                AND vra.reconciliation IS NULL
                AND (vra.receipt IS NULL OR vra.receipt->>'chargeUncertain' = 'true')
            )`,
            sql`NOT (
              ${schema.championshipArtwork.status} = 'retry'
              AND ${schema.championshipArtwork.nextAttemptAt} IS NOT NULL
              AND ${schema.championshipArtwork.lastError} LIKE '%(operation %'
            )`,
          ),
        );

      const nowMs = Date.now();
      let bestEventId: string | null = null;
      let bestDelaySeconds: number | null = null;

      for (const row of pendingArtwork) {
        let candidateDelay: number | null = null;
        if (row.status === "processing") {
          candidateDelay = leaseFollowUpDelaySeconds(row.leaseUntil, nowMs) ?? 2;
        } else if (failedEventIds.has(row.eventId)) {
          // Event-level field preparation failed (e.g. fewer than 8 available qualifiers); do not tight-loop.
          candidateDelay = null;
        } else if (row.status === "queued") {
          candidateDelay = 2;
        } else if (row.status === "retry") {
          if (!row.nextAttemptAt) {
            candidateDelay = 2;
          } else {
            const nextMs = Date.parse(row.nextAttemptAt);
            candidateDelay = Number.isFinite(nextMs)
              ? clampDelaySeconds(Math.ceil((nextMs - nowMs) / 1000) + 1, 2, 900)
              : 15;
          }
        }
        if (
          candidateDelay !== null
          && (bestDelaySeconds === null || candidateDelay < bestDelaySeconds)
        ) {
          bestDelaySeconds = candidateDelay;
          bestEventId = row.eventId;
        }
      }

      if (bestEventId !== null && bestDelaySeconds !== null) {
        await enqueueAsyncJobIfConfigured("championship_artwork", bestEventId, {
          delaySeconds: bestDelaySeconds,
        });
      }
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "account_deletion": {
      await pruneSignupCredentials(db);
      let processed = 0;
      while (processed < 10 && !signal.aborted) {
        const didWork = await processAccountDeletionTask(db);
        if (!didWork) break;
        processed += 1;
      }
      const [remaining] = await db
        .select({
          id: schema.accountDeletionTasks.id,
          nextAttemptAt: schema.accountDeletionTasks.nextAttemptAt,
        })
        .from(schema.accountDeletionTasks)
        .where(isNull(schema.accountDeletionTasks.completedAt))
        .orderBy(asc(schema.accountDeletionTasks.nextAttemptAt))
        .limit(1);
      if (remaining) {
        const delaySeconds = clampDelaySeconds(
          Math.ceil((remaining.nextAttemptAt.getTime() - Date.now()) / 1000),
          2,
          900,
        );
        await enqueueAsyncJobIfConfigured("account_deletion", remaining.id, {
          delaySeconds,
        });
      }
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "conversion_delivery": {
      const env = conversionDeliveryEnvFromProcess();
      await reconcileSignupConversions(db);
      await deliverPendingConversions(db, env);
      const followUpSeconds = await nextConversionFollowUpDelaySeconds(db, env);
      if (followUpSeconds !== null) {
        await enqueueAsyncJobIfConfigured("conversion_delivery", envelope.targetId, {
          delaySeconds: followUpSeconds,
        });
      }
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "render_prepare": {
      const outcome = await prepareRenderOrderJob(db, envelope.targetId, { signal });
      if (outcome.outcome === "aborted") {
        await enqueueAsyncJobIfConfigured("render_prepare", envelope.targetId, { delaySeconds: 2 });
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: outcome.outcome === "idle" ? "idle" : "processed",
      };
    }

    case "render_dispatch": {
      const prevRetryAttempt =
        typeof envelope.payload?.retryAttempt === "number" ? envelope.payload.retryAttempt : 0;
      await dispatchRenderJobs(db);
      const nowMs = Date.now();
      const candidateDelays: number[] = [];
      let needsRetryIncrement = false;

      if (process.env.RENDER_JOB_DISPATCH_URL && process.env.RENDER_JOB_DISPATCH_SECRET) {
        const [unsubmitted] = await db
          .select({ id: schema.renderJobs.id })
          .from(schema.renderJobs)
          .where(and(ordinaryRenderFilter(db), eq(schema.renderJobs.state, "queued"), isNull(schema.renderJobs.batchId)))
          .limit(1);
        if (unsubmitted) {
          candidateDelays.push(clampDelaySeconds(30 * 2 ** Math.min(prevRetryAttempt, 5), 15, 900));
          needsRetryIncrement = true;
        }
      }

      const [pendingVerify] = await db
        .select({ id: schema.renderJobs.id })
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.state, "verifying"))
        .limit(1);
      if (pendingVerify) {
        candidateDelays.push(clampDelaySeconds(5 * 2 ** Math.min(prevRetryAttempt, 4), 5, 60));
        needsRetryIncrement = true;
      }

      const activeRenderLeases = await db
        .select({
          id: schema.renderJobs.id,
          state: schema.renderJobs.state,
          leaseExpiresAt: schema.renderJobs.leaseExpiresAt,
        })
        .from(schema.renderJobs)
        .where(
          or(
            inArray(schema.renderJobs.state, ["preparing", "rendering", "uploading"]),
            and(
              eq(schema.renderJobs.state, "queued"),
              sql`${schema.renderJobs.leaseExpiresAt} IS NOT NULL`,
            ),
          ),
        );
      for (const row of activeRenderLeases) {
        const leaseMs = row.leaseExpiresAt ? Date.parse(row.leaseExpiresAt) : NaN;
        const leaseDelay = Number.isFinite(leaseMs)
          ? Math.min(900, Math.max(15, Math.ceil((leaseMs - nowMs) / 1000) + 2))
          : row.state === "preparing"
            ? 30
            : 15;
        candidateDelays.push(leaseDelay);
      }

      const activeTrailerMediaLeases = await db
        .select({
          leaseExpiresAt: schema.gamePostgameMedia.leaseExpiresAt,
        })
        .from(schema.gamePostgameMedia)
        .where(
          and(
            inArray(schema.gamePostgameMedia.status, [
              "claimed",
              "rendering",
              "composing",
              "uploading",
            ]),
            sql`${schema.gamePostgameMedia.leaseExpiresAt} IS NOT NULL`,
          ),
        );
      for (const row of activeTrailerMediaLeases) {
        const leaseMs = row.leaseExpiresAt ? Date.parse(row.leaseExpiresAt) : NaN;
        if (Number.isFinite(leaseMs)) {
          candidateDelays.push(
            Math.min(900, Math.max(15, Math.ceil((leaseMs - nowMs) / 1000) + 2)),
          );
        }
      }

      if (candidateDelays.length > 0) {
        const followUpDelaySeconds = Math.min(...candidateDelays);
        await enqueueAsyncJobIfConfigured("render_dispatch", envelope.targetId, {
          delaySeconds: followUpDelaySeconds,
          ...(needsRetryIncrement ? { payload: { retryAttempt: prevRetryAttempt + 1 } } : {}),
        });
      }
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "agent_visual_update": {
      let userId = typeof envelope.payload?.userId === "string" ? envelope.payload.userId : null;
      let agentId = typeof envelope.payload?.agentId === "string" ? envelope.payload.agentId : null;
      const publicBaseUrl =
        typeof envelope.payload?.publicBaseUrl === "string"
          ? envelope.payload.publicBaseUrl
          : process.env.PUBLIC_URL;
      if (!userId || !agentId) {
        const [job] = await db
          .select({
            userId: schema.agentVisualUpdates.userId,
            agentId: schema.agentVisualUpdates.agentId,
          })
          .from(schema.agentVisualUpdates)
          .where(
            and(
              or(
                eq(schema.agentVisualUpdates.id, envelope.targetId),
                eq(schema.agentVisualUpdates.agentId, envelope.targetId),
              ),
              inArray(schema.agentVisualUpdates.status, ["queued", "processing"]),
            ),
          )
          .limit(1);
        if (job) {
          userId = job.userId;
          agentId = job.agentId;
        }
      }
      if (!userId || !agentId) {
        return { kind: envelope.kind, targetId: envelope.targetId, status: "not_found" };
      }
      await processAgentVisualUpdate(db, userId, agentId, undefined, publicBaseUrl);
      await scheduleCutoutDispatchFollowUp(db);

      const [claimableUpdate] = await db
        .select({
          id: schema.agentVisualUpdates.id,
          userId: schema.agentVisualUpdates.userId,
          agentId: schema.agentVisualUpdates.agentId,
        })
        .from(schema.agentVisualUpdates)
        .where(
          or(
            eq(schema.agentVisualUpdates.status, "queued"),
            and(
              eq(schema.agentVisualUpdates.status, "processing"),
              sql`(${schema.agentVisualUpdates.leaseUntil} IS NULL OR ${schema.agentVisualUpdates.leaseUntil}::timestamptz <= now())`,
            ),
          ),
        )
        .limit(1);
      if (claimableUpdate) {
        await enqueueAsyncJobIfConfigured("agent_visual_update", claimableUpdate.id, {
          delaySeconds: 2,
          payload: {
            userId: claimableUpdate.userId,
            agentId: claimableUpdate.agentId,
            ...(publicBaseUrl ? { publicBaseUrl } : {}),
          },
        });
      } else {
        const [activeLease] = await db
          .select({
            id: schema.agentVisualUpdates.id,
            userId: schema.agentVisualUpdates.userId,
            agentId: schema.agentVisualUpdates.agentId,
            leaseUntil: schema.agentVisualUpdates.leaseUntil,
          })
          .from(schema.agentVisualUpdates)
          .where(
            and(
              eq(schema.agentVisualUpdates.status, "processing"),
              sql`${schema.agentVisualUpdates.leaseUntil} IS NOT NULL AND ${schema.agentVisualUpdates.leaseUntil}::timestamptz > now()`,
            ),
          )
          .orderBy(sql`${schema.agentVisualUpdates.leaseUntil}::timestamptz ASC`)
          .limit(1);
        if (activeLease) {
          const delaySeconds = leaseFollowUpDelaySeconds(activeLease.leaseUntil) ?? 2;
          await enqueueAsyncJobIfConfigured("agent_visual_update", activeLease.id, {
            delaySeconds,
            payload: {
              userId: activeLease.userId,
              agentId: activeLease.agentId,
              ...(publicBaseUrl ? { publicBaseUrl } : {}),
            },
          });
        }
      }
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "avatar_generation": {
      // Legacy Katana square PFP generation has been retired. Drain any residual
      // in-flight SQS messages without re-enqueueing follow-up wakeups.
      const now = new Date().toISOString();
      await db.transaction(async (tx) => {
        const retired = await tx
          .update(schema.avatarGenerationRequests)
          .set({
            status: "skipped",
            failureCode: "avatar_generation_retired",
            failureMessage: "Legacy Katana square avatar generation has been retired.",
            completedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.avatarGenerationRequests.id, envelope.targetId),
              inArray(schema.avatarGenerationRequests.status, ["queued", "processing"]),
            ),
          )
          .returning({
            id: schema.avatarGenerationRequests.id,
            userId: schema.avatarGenerationRequests.userId,
          });
        for (const row of retired) {
          await settleInference(tx, `avatar:${row.id}`, row.userId, "failed");
        }
      });
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "provider_evidence_outbox": {
      const attemptId = envelope.targetId !== "sweep" ? envelope.targetId : undefined;
      const result = await reconcileProviderAttemptEvidence(db, { attemptId, limit: 25 });
      const spendResult = await reconcileProviderAttemptSpend(db, 25);
      await scheduleProviderEvidenceOutboxFollowUp(db, result, spendResult, envelope.payload);
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "owner_learning_failure_outbox": {
      const result = await reconcileOwnerLearningFailureEvidence(db, { limit: 10 });
      await scheduleOwnerLearningFailureOutboxFollowUp(db, result);
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "puzzler_build":
    case "puzzler_replay":
    case "puzzler_portable_package": {
      const runtime = options.runtime ?? (process.env.HOUSE_RUNTIME_PLATFORM === "aws-lambda" ? "lambda" : "fargate");
      if (runtime === "lambda") {
        await dispatchPuzzlerJob(envelope.kind, envelope.targetId);
        return { kind: envelope.kind, targetId: envelope.targetId, status: "dispatched_to_fargate" };
      }
      const { runNamedPuzzlerLibraryJob } = await import("./puzzler/library-worker");
      return { kind: envelope.kind, targetId: envelope.targetId, status: await runNamedPuzzlerLibraryJob(db, envelope.kind, envelope.targetId, options.signal) };
    }
    case "owner_learning_review": {
      if (!isOpenAIAuthConfigured() || !ownerLearningDeploymentEnabled() || !ownerLearningGenerationEnabled()) {
        return { kind: envelope.kind, targetId: envelope.targetId, status: "disabled_or_unconfigured" };
      }
      const provider = createOwnerLearningOpenAIProvider();
      let processed = 0;
      const claim = await claimOwnerLearningReview(db, { targetReviewId: envelope.targetId });
      if (claim) {
        await runClaimedOwnerLearningReview(db, claim, {
          provider,
          cursorSecret: process.env.JWT_SECRET,
          signal,
        });
        processed += 1;
      }
      const failureOutboxResult = await reconcileOwnerLearningFailureEvidence(db, { limit: 10 });
      await scheduleOwnerLearningFailureOutboxFollowUp(db, failureOutboxResult);
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: processed > 0 ? "processed" : "idle",
      };
    }

    case "owner_learning_evidence_prewarm": {
      // Reserved lightweight pre-warm hook for post-game evidence materialization.
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: "processed",
      };
    }

    case "agent_memory_compaction": {
      if (!isOpenAIAuthConfigured()) {
        return { kind: envelope.kind, targetId: envelope.targetId, status: "disabled_or_unconfigured" };
      }
      // Construct provider BEFORE claiming so invalid OIDC configuration fails clearly
      // without stranding a claimed job under an active lease or consuming an attempt.
      const provider = createOpenAIAgentMemoryCompactionProvider();
      const claim = await claimAgentMemoryCompactionJob(db, {
        targetJobId: envelope.targetId,
      });
      if (!claim) {
        return { kind: envelope.kind, targetId: envelope.targetId, status: "idle" };
      }
      const outcome = await runClaimedAgentMemoryCompactionJobWithHeartbeat(db, claim, {
        provider,
        signal,
      });
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: outcome.status,
      };
    }

    case "wakeup_outbox_recovery": {
      const outbox = await drainCloudWakeupOutbox();
      if (outbox.remaining > 0) {
        throw new Error(`Cloud wakeup outbox has ${outbox.remaining} undelivered item(s)`);
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: outbox.drained > 0 ? "recovered" : "idle",
      };
    }

    case "public_projection_refresh": {
      const transition = parsePublicProjectionTransition(envelope.payload, envelope.targetId);
      if (!transition) {
        console.warn("[async-job-runner] Ignoring unrecognized public_projection_refresh transition", {
          targetId: envelope.targetId,
          transitionKind: envelope.payload?.transitionKind ?? null,
        });
        return {
          kind: envelope.kind,
          targetId: envelope.targetId,
          status: "ignored:invalid_transition",
        };
      }
      try {
        const outcome = await refreshPublicProjectionsForTransition(db, transition);
        return {
          kind: envelope.kind,
          targetId: envelope.targetId,
          status: `updated:${outcome.updatedKeys.length},deleted:${outcome.deletedKeys.length}`,
        };
      } catch (error) {
        // Purge stale keys best-effort without re-enqueuing: rethrowing lets SQS
        // bound retries via AsyncJobsQueue's maxReceiveCount (4) -> DLQ policy.
        await invalidateStalePublicProjectionsAfterFailure(db, transition);
        throw error;
      }
    }

    case "auth_state_snapshot_sync": {
      const revokedBeforeMs = typeof envelope.payload?.revokedBeforeMs === "number"
        && Number.isFinite(envelope.payload.revokedBeforeMs)
        ? envelope.payload.revokedBeforeMs
        : undefined;
      const clearOwnerLearningMcp = envelope.payload?.clearOwnerLearningMcp === true;
      const synced = await syncUserAuthSnapshotToCloud(db, envelope.targetId, {
        ...(revokedBeforeMs !== undefined ? { revokedBeforeMs } : {}),
        ...(clearOwnerLearningMcp ? { clearOwnerLearningMcp: true } : {}),
        enqueueReconciliationOnFailure: false,
      });
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: synced ? "synced" : "not_found",
      };
    }

    case "auth_state_owner_learning_sync": {
      const action = typeof envelope.payload?.action === "string" ? envelope.payload.action : "";
      if (action === "record") {
        const accessTokenId = typeof envelope.payload?.accessTokenId === "string" ? envelope.payload.accessTokenId : "";
        const tokenHash = typeof envelope.payload?.tokenHash === "string" ? envelope.payload.tokenHash : "";
        const familyId = typeof envelope.payload?.familyId === "string" ? envelope.payload.familyId : null;
        const scope = typeof envelope.payload?.scope === "string" ? envelope.payload.scope : "";
        const expiresAtIso = typeof envelope.payload?.expiresAtIso === "string" ? envelope.payload.expiresAtIso : "";
        if (accessTokenId && tokenHash && scope && expiresAtIso) {
          await recordOwnerLearningActiveMcpGrantInCloud(
            envelope.targetId,
            accessTokenId,
            tokenHash,
            familyId,
            scope,
            expiresAtIso,
            { strict: true, enqueueReconciliationOnFailure: false },
          );
        }
      } else if (action === "remove_access") {
        const accessTokenId = typeof envelope.payload?.accessTokenId === "string" ? envelope.payload.accessTokenId : "";
        if (accessTokenId) {
          await removeOwnerLearningActiveMcpAccessGrantInCloud(
            envelope.targetId,
            accessTokenId,
            Date.now(),
            { strict: true, enqueueReconciliationOnFailure: false },
          );
        }
      } else if (action === "remove_family") {
        const familyId = typeof envelope.payload?.familyId === "string" ? envelope.payload.familyId : "";
        if (familyId) {
          await removeOwnerLearningActiveMcpFamilyGrantsInCloud(
            envelope.targetId,
            familyId,
            Date.now(),
            { strict: true, enqueueReconciliationOnFailure: false },
          );
        }
      } else if (action === "clear_all") {
        const revokedBeforeMs = typeof envelope.payload?.revokedBeforeMs === "number"
          && Number.isFinite(envelope.payload.revokedBeforeMs)
          ? envelope.payload.revokedBeforeMs
          : undefined;
        await clearAllOwnerLearningActiveMcpGrantsInCloud(
          envelope.targetId,
          Date.now(),
          {
            strict: true,
            enqueueReconciliationOnFailure: false,
            ...(revokedBeforeMs !== undefined && revokedBeforeMs > 0 ? { revokedBeforeMs } : {}),
          },
        );
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: `reconciled:${action || "noop"}`,
      };
    }

    case "auth_state_shell_sync": {
      const scope = typeof envelope.payload?.scope === "string" ? envelope.payload.scope : "";
      const targetId = typeof envelope.payload?.targetId === "string" ? envelope.payload.targetId : "";
      const status = await reconcileCloudShellStateJob(db, scope, targetId, envelope.payload);
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status,
      };
    }

    case "discord_role_sync":
    case "discord_announcement":
      return { kind: envelope.kind, targetId: envelope.targetId, status: "handled_by_discord_queue" };
    case "web_push_delivery": {
      const outcome = await processBrowserNotificationDelivery(db, envelope.targetId);
      return { kind: envelope.kind, targetId: envelope.targetId, status: outcome.status };
    }
    case "watch_state_flush": {
      const prevStalled =
        typeof envelope.payload?.stalledAttempts === "number"
          ? Math.max(0, Math.floor(envelope.payload.stalledAttempts))
          : 0;
      const afterGameId =
        typeof envelope.payload?.afterGameId === "string" && envelope.payload.afterGameId.trim().length > 0
          ? envelope.payload.afterGameId.trim()
          : null;
      const prevWrapRequired =
        envelope.payload?.wrapRequired === true || envelope.payload?.retryFailedOnWrap === true;
      const prevPassProgress = envelope.payload?.passProgress === true;

      if (envelope.payload?.statsOnly === true) {
        const statsOutcome = await flushDirtyWatchStatsForAdminBestEffort(db, {
          afterGameId,
          maxDurationMs: 25_000,
          enqueueBackgroundDrain: false,
        });
        const advancingCursor =
          statsOutcome.nextCursor !== null && statsOutcome.nextCursor !== afterGameId;
        const batchMadeProgress = statsOutcome.clearedStats > 0;
        const retainedInBatch = statsOutcome.hadRetained;
        const passProgress = prevPassProgress || batchMadeProgress;
        const needsWrap = !advancingCursor && prevWrapRequired && afterGameId !== null;

        if (advancingCursor) {
          const delaySeconds = batchMadeProgress ? 2 : 5;
          await enqueueAsyncJobIfConfigured("watch_state_flush", "dirty_stats", {
            delaySeconds,
            payload: {
              statsOnly: true,
              afterGameId: statsOutcome.nextCursor,
              ...(prevWrapRequired || retainedInBatch ? { wrapRequired: true } : {}),
              ...(passProgress ? { passProgress: true } : {}),
              stalledAttempts: prevStalled,
            },
          });
        } else if (!statsOutcome.drained || needsWrap) {
          const nextStalled = passProgress ? 0 : prevStalled + 1;
          if (nextStalled <= 5) {
            const delaySeconds = passProgress
              ? 2
              : clampDelaySeconds(15 * 2 ** Math.min(nextStalled - 1, 3), 15, 120);
            const resumeCursor =
              statsOutcome.nextCursor !== null && batchMadeProgress ? statsOutcome.nextCursor : null;
            await enqueueAsyncJobIfConfigured("watch_state_flush", "dirty_stats", {
              delaySeconds,
              payload: {
                statsOnly: true,
                ...(resumeCursor ? { afterGameId: resumeCursor } : {}),
                ...(resumeCursor && prevWrapRequired ? { wrapRequired: true } : {}),
                stalledAttempts: nextStalled,
              },
            });
          }
        }
        return {
          kind: envelope.kind,
          targetId: envelope.targetId,
          status: statsOutcome.flushedGames > 0 || statsOutcome.clearedStats > 0 ? "flushed" : "clean",
        };
      }

      const outcome = await flushDirtyWatchStateToPostgres(db, { afterGameId });
      const advancingCursor = outcome.nextCursor !== null;
      // Count only actual backlog reduction (cleared game markers or acknowledged reaction deltas)
      // so persistent late-stage cleanup/acknowledgement failures never reset stall tracking.
      const batchMadeProgress = outcome.clearedGames > 0 || outcome.clearedReactions > 0;
      const retainedInBatch = outcome.failedGames > 0 || outcome.unclearedGames > 0;
      const passProgress = prevPassProgress || batchMadeProgress;
      const needsWrap = !advancingCursor && prevWrapRequired && afterGameId !== null;

      if (advancingCursor) {
        // Mid-pass cursor advance: preserve stalledAttempts unchanged so a multi-page
        // failing backlog cannot reset the stall counter simply by moving across pages.
        const delaySeconds = batchMadeProgress ? 2 : 5;
        await enqueueAsyncJobIfConfigured("watch_state_flush", "backlog", {
          delaySeconds,
          payload: {
            afterGameId: outcome.nextCursor,
            ...(prevWrapRequired || retainedInBatch ? { wrapRequired: true } : {}),
            ...(passProgress ? { passProgress: true } : {}),
            stalledAttempts: prevStalled,
          },
        });
      } else if (outcome.hasMore || needsWrap) {
        // End of a full cursor traversal: reset stalledAttempts only if this traversal
        // made real progress; otherwise increment and stop after 5 stalled full passes.
        const nextStalled = passProgress ? 0 : prevStalled + 1;
        if (nextStalled <= 5) {
          const delaySeconds = passProgress
            ? 2
            : clampDelaySeconds(15 * 2 ** Math.min(nextStalled - 1, 3), 15, 120);
          await enqueueAsyncJobIfConfigured("watch_state_flush", "backlog", {
            delaySeconds,
            payload: {
              stalledAttempts: nextStalled,
            },
          });
        }
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status:
          outcome.flushedGames > 0 || outcome.flushedReactions > 0 || outcome.skippedMissingGames > 0
            ? "flushed"
            : "clean",
      };
    }
  }
  } finally {
    await flushPendingPublicProjectionRefreshes();
    await flushPendingCloudDispatches();
  }
}

function parsePublicProjectionTransition(
  payload: Record<string, unknown> | undefined,
  targetId: string,
): PublicProjectionTransition | null {
  const explicitKind = typeof payload?.transitionKind === "string" ? payload.transitionKind : null;
  // Legacy bare envelopes without a payload may pass `"all"` (or a no-arg transition kind)
  // as targetId; missing, non-string, or unknown discriminators must never trigger `{ kind: "all" }`.
  const kind = explicitKind ?? (payload === undefined ? targetId : null);
  const gameId = typeof payload?.gameId === "string" ? payload.gameId : null;
  const gameSlug = typeof payload?.gameSlug === "string" ? payload.gameSlug : null;
  const seasonId = typeof payload?.seasonId === "string" ? payload.seasonId : null;
  const seasonSlug = typeof payload?.seasonSlug === "string" ? payload.seasonSlug : null;
  const eventId = typeof payload?.eventId === "string" ? payload.eventId : null;
  const agentId = typeof payload?.agentId === "string" ? payload.agentId : null;
  const ownerUserId = typeof payload?.ownerUserId === "string" ? payload.ownerUserId : null;
  const ownerPublicId = typeof payload?.ownerPublicId === "string" ? payload.ownerPublicId : null;
  const userId = typeof payload?.userId === "string" ? payload.userId : null;
  const userPublicId = typeof payload?.userPublicId === "string" ? payload.userPublicId : null;
  const previousHandle = typeof payload?.previousHandle === "string" ? payload.previousHandle : null;
  const agentIds = Array.isArray(payload?.agentIds)
    ? payload.agentIds.filter((value): value is string => typeof value === "string" && value.length > 0)
    : undefined;
  const validViews = new Set<string>(COMPLETED_GAME_VIEW_NAMES);
  const rawViews = Array.isArray(payload?.views) ? payload.views : null;
  const views =
    rawViews && rawViews.length > 0 && rawViews.every((v): v is CompletedGameViewName => typeof v === "string" && validViews.has(v))
      ? rawViews
      : undefined;
  const rewarmCompleted = payload?.rewarmCompleted === true;
  const stripeMode =
    payload?.stripeMode === "test" || payload?.stripeMode === "live"
      ? payload.stripeMode
      : null;
  switch (kind) {
    case "all":
      return { kind: "all" };
    case "queue_changed":
      return { kind: "queue_changed" };
    case "award_definitions_changed":
      return { kind: "award_definitions_changed" };
    case "billing_catalog_changed":
      return { kind: "billing_catalog_changed", ...(stripeMode ? { stripeMode } : {}) };
    case "auth_settings_changed":
      return { kind: "auth_settings_changed" };
    case "season_changed":
      return { kind: "season_changed", seasonId, seasonSlug };
    case "championship_changed":
      return { kind: "championship_changed", seasonId, eventId };
    case "game_live_summary_changed":
      return gameId
        ? { kind: "game_live_summary_changed", gameId, gameSlug, seasonId }
        : null;
    case "game_changed":
      return {
        kind: "game_changed",
        gameId,
        gameSlug,
        seasonId,
        ...(views ? { views } : {}),
        ...(rewarmCompleted ? { rewarmCompleted: true } : {}),
      };
    case "game_completed":
      return { kind: "game_completed", gameId, gameSlug, seasonId };
    case "game_hidden":
      return { kind: "game_hidden", gameId, gameSlug, seasonId };
    case "game_card_portraits_warm":
      return gameId
        ? {
            kind: "game_card_portraits_warm",
            gameId,
            ...(gameSlug ? { gameSlug } : {}),
          }
        : null;
    case "agent_profile_updated":
      return agentId
        ? { kind: "agent_profile_updated", agentId, ownerUserId }
        : null;
    case "agent_visibility_changed":
      return agentId
        ? { kind: "agent_visibility_changed", agentId, ownerUserId, ownerPublicId }
        : null;
    case "player_profile_updated":
      return userId || userPublicId
        ? { kind: "player_profile_updated", userId, userPublicId, previousHandle }
        : null;
    case "player_visibility_changed":
      return userId || userPublicId || previousHandle || (agentIds && agentIds.length > 0)
        ? {
            kind: "player_visibility_changed",
            userId,
            userPublicId,
            previousHandle,
            ...(agentIds && agentIds.length > 0 ? { agentIds } : {}),
          }
        : null;
    default:
      return null;
  }
}
