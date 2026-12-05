import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { processAccountDeletionTask } from "./account-deletion-worker.js";
import { recoverAgentGenerationSlots } from "./agent-generations.js";
import { SCREENING_POLICY_VERSION } from "./agent-screening-policy.js";
import { createAgentScreeningProvider } from "./agent-screening-provider.js";
import { reconcileScreenedAgents } from "./agent-screening-publication.js";
import { claimAgentScreening, executeAgentScreening } from "./agent-screening-worker.js";
import { processAgentVisualUpdate } from "./agent-visual-updates.js";
import { runAudioTrack } from "./audio-tracks.js";
import { completeAvatarGenerationRequest } from "./avatar-generation.js";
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
import { renderExecutionConfig } from "@influence/engine/render-execution-config";
import { dispatchRenderWakes } from "./postgame-media-execution.js";
import { reconcileProviderAttemptEvidence } from "./provider-call-journal.js";
import { dispatchRenderJobs } from "./render-job-dispatch.js";
import { pruneSignupCredentials } from "./signup-admission.js";
import { claimVisualMediaJob, executeVisualMediaJob } from "./visual-media-worker.js";

const VALID_JOB_KINDS = new Set<AsyncJobKind>([
  "episode_name",
  "house_cut",
  "character_reference",
  "character_cutout_dispatch",
  "visual_repair",
  "audio_track",
  "agent_screening",
  "championship_artwork",
  "account_deletion",
  "conversion_delivery",
  "render_dispatch",
  "agent_visual_update",
  "avatar_generation",
  "owner_learning_review",
  "provider_evidence_outbox",
  "owner_learning_failure_outbox",
  "discord_role_sync",
  "discord_announcement",
  "wakeup_outbox_recovery",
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
  const payload =
    record.payload && typeof record.payload === "object" && !Array.isArray(record.payload)
      ? (record.payload as Record<string, unknown>)
      : undefined;
  return {
    schema: "house.async-job.v1",
    kind: record.kind as AsyncJobKind,
    targetId: record.targetId.trim(),
    ...(payload ? { payload } : {}),
  };
}

async function scheduleCutoutDispatchFollowUp(db: DrizzleDB): Promise<void> {
  const delaySeconds = await nextCharacterCutoutDispatchDelaySeconds(db);
  if (delaySeconds !== null) {
    await enqueueAsyncJobIfConfigured("character_cutout_dispatch", "followup", {
      delaySeconds,
    });
  }
}

async function scheduleProviderEvidenceOutboxFollowUp(
  db: DrizzleDB,
  result: { attempted: number; stored: number; failed: number },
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
  } = {},
): Promise<{ kind: AsyncJobKind; targetId: string; status: string }> {
  const signal = options.signal ?? new AbortController().signal;
  const runtime =
    options.runtime
    ?? (process.env.HOUSE_RUNTIME_PLATFORM === "aws-lambda" ? "lambda" : "fargate");

  try {
  switch (envelope.kind) {
    case "episode_name": {
      await runEpisodeJob(db, undefined, AbortSignal.any([signal, AbortSignal.timeout(50_000)]));
      const [remaining] = await db
        .select({ gameId: schema.gameEpisodePresentations.gameId })
        .from(schema.gameEpisodePresentations)
        .where(
          and(
            eq(schema.gameEpisodePresentations.locked, false),
            eq(schema.gameEpisodePresentations.status, "queued"),
          ),
        )
        .limit(1);
      if (remaining) {
        await enqueueAsyncJobIfConfigured("episode_name", remaining.gameId, { delaySeconds: 1 });
      }
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "house_cut": {
      if (!process.env.OPENAI_API_KEY?.trim()) {
        return { kind: envelope.kind, targetId: envelope.targetId, status: "skipped_no_api_key" };
      }
      const claimed = await runHouseCutJob(db, undefined, signal);
      if (claimed) {
        await enqueueAsyncJobIfConfigured("render_dispatch", envelope.targetId);
      }
      const [remaining] = await db
        .select({ id: schema.houseCutJobs.id })
        .from(schema.houseCutJobs)
        .where(eq(schema.houseCutJobs.status, "queued"))
        .limit(1);
      if (remaining) {
        await enqueueAsyncJobIfConfigured("house_cut", remaining.id, {
          delaySeconds: claimed ? 1 : 15,
        });
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: claimed ? "processed" : "idle_or_busy",
      };
    }

    case "character_cutout_dispatch": {
      const { submitted } = await dispatchPendingCharacterCutoutsOnce(db);
      await scheduleCutoutDispatchFollowUp(db);
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: submitted > 0 ? "submitted" : "idle",
      };
    }

    case "character_reference": {
      await recoverAgentGenerationSlots(db);
      await processCharacterReference(db, signal);
      const [targetJob] = await db
        .select({
          id: schema.characterReferenceJobs.id,
          status: schema.characterReferenceJobs.status,
          stage: schema.characterReferenceJobs.stage,
        })
        .from(schema.characterReferenceJobs)
        .where(eq(schema.characterReferenceJobs.id, envelope.targetId))
        .limit(1);
      if (targetJob?.status === "queued") {
        if (targetJob.stage === "background") {
          await dispatchPendingCharacterCutoutsOnce(db);
          await scheduleCutoutDispatchFollowUp(db);
        }
        await enqueueAsyncJobIfConfigured("character_reference", targetJob.id, {
          delaySeconds: targetJob.stage === "background" ? 10 : 5,
        });
      } else {
        const [otherQueued] = await db
          .select({ id: schema.characterReferenceJobs.id })
          .from(schema.characterReferenceJobs)
          .where(eq(schema.characterReferenceJobs.status, "queued"))
          .limit(1);
        if (otherQueued) {
          await enqueueAsyncJobIfConfigured("character_reference", otherQueued.id, {
            delaySeconds: 2,
          });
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
          await executeVisualMediaJob(db, job, combinedSignal);
        } finally {
          clearInterval(heartbeat);
        }
      }
      const [remaining] = await db
        .select({ id: schema.visualRepairJobs.id })
        .from(schema.visualRepairJobs)
        .where(eq(schema.visualRepairJobs.status, "queued"))
        .limit(1);
      if (remaining) {
        await enqueueAsyncJobIfConfigured("visual_repair", remaining.id, {
          delaySeconds: job ? 1 : 15,
        });
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: job ? "processed" : "idle_or_busy",
      };
    }

    case "audio_track": {
      const claimed = await runAudioTrack(db, undefined, signal);
      const [remaining] = await db
        .select({ id: schema.gameAudioTracks.id })
        .from(schema.gameAudioTracks)
        .where(eq(schema.gameAudioTracks.status, "queued"))
        .limit(1);
      if (remaining) {
        await enqueueAsyncJobIfConfigured("audio_track", remaining.id, {
          delaySeconds: claimed ? 1 : 10,
        });
      }
      return {
        kind: envelope.kind,
        targetId: envelope.targetId,
        status: claimed ? "processed" : "idle",
      };
    }

    case "agent_screening": {
      await reconcileScreenedAgents(db);
      const apiKey = process.env.OPENAI_API_KEY?.trim();
      if (!apiKey) {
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
          await executeAgentScreening(db, job, createAgentScreeningProvider(apiKey), combinedSignal);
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
            eq(schema.agentScreenings.status, "pending"),
          ),
        )
        .limit(1);
      if (remaining) {
        await enqueueAsyncJobIfConfigured("agent_screening", remaining.id, { delaySeconds: 1 });
      } else if (!job && envelope.targetId !== "sweep") {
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
      await processChampionshipArtwork(db, eventId ? { eventId } : {});
      if (eventId) {
        await finishChampionshipRosterLock(db, eventId);
        await dispatchPendingCharacterCutoutsOnce(db);
        await scheduleCutoutDispatchFollowUp(db);
      }
      const [stillPreparing] = await db
        .select({ id: schema.championshipEvents.id })
        .from(schema.championshipEvents)
        .where(eq(schema.championshipEvents.status, "preparing"))
        .limit(1);
      if (stillPreparing) {
        await enqueueAsyncJobIfConfigured("championship_artwork", stillPreparing.id, {
          delaySeconds: 15,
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
        .select({ id: schema.accountDeletionTasks.id })
        .from(schema.accountDeletionTasks)
        .where(isNull(schema.accountDeletionTasks.completedAt))
        .limit(1);
      if (remaining) {
        await enqueueAsyncJobIfConfigured("account_deletion", remaining.id, {
          delaySeconds: processed > 0 ? 1 : 30,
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

    case "render_dispatch": {
      await dispatchRenderJobs(db);
      await dispatchRenderWakes(db);
      let needsFollowUp = false;
      let followUpDelaySeconds = 30;
      if (process.env.RENDER_JOB_DISPATCH_URL && process.env.RENDER_JOB_DISPATCH_SECRET) {
        const [unsubmitted] = await db
          .select({ id: schema.renderJobs.id })
          .from(schema.renderJobs)
          .where(and(eq(schema.renderJobs.state, "queued"), isNull(schema.renderJobs.batchId)))
          .limit(1);
        if (unsubmitted) needsFollowUp = true;
      }
      const [pendingVerify] = await db
        .select({ id: schema.renderJobs.id })
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.state, "verifying"))
        .limit(1);
      if (pendingVerify) {
        if (!needsFollowUp) followUpDelaySeconds = 5;
        needsFollowUp = true;
      }
      const renderExecution = renderExecutionConfig();
      if (
        !needsFollowUp &&
        renderExecution.mode === "remote" &&
        renderExecution.targets?.trailer !== "aws-batch" &&
        process.env.POSTGAME_MEDIA_WAKE_URL &&
        process.env.POSTGAME_MEDIA_WAKE_SECRET
      ) {
        const [undeliveredWake] = await db
          .select({ id: schema.postgameMediaWakeOutbox.id })
          .from(schema.postgameMediaWakeOutbox)
          .where(isNull(schema.postgameMediaWakeOutbox.deliveredAt))
          .limit(1);
        if (undeliveredWake) needsFollowUp = true;
      }
      if (needsFollowUp) {
        await enqueueAsyncJobIfConfigured("render_dispatch", envelope.targetId, {
          delaySeconds: followUpDelaySeconds,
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
              eq(schema.agentVisualUpdates.id, envelope.targetId),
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
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "avatar_generation": {
      const publicBaseUrl =
        typeof envelope.payload?.publicBaseUrl === "string"
          ? envelope.payload.publicBaseUrl
          : process.env.PUBLIC_URL;
      await completeAvatarGenerationRequest(db, envelope.targetId, { publicBaseUrl });
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "provider_evidence_outbox": {
      const attemptId = envelope.targetId !== "sweep" ? envelope.targetId : undefined;
      const result = await reconcileProviderAttemptEvidence(db, { attemptId, limit: 25 });
      await scheduleProviderEvidenceOutboxFollowUp(db, result);
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "owner_learning_failure_outbox": {
      const result = await reconcileOwnerLearningFailureEvidence(db, { limit: 10 });
      await scheduleOwnerLearningFailureOutboxFollowUp(db, result);
      return { kind: envelope.kind, targetId: envelope.targetId, status: "processed" };
    }

    case "owner_learning_review": {
      if (runtime === "lambda" && configuredGameLaunchQueueUrl()) {
        await enqueueFargateJobIfConfigured("owner_learning_review", envelope.targetId);
        return {
          kind: envelope.kind,
          targetId: envelope.targetId,
          status: "delegated_to_fargate",
        };
      }
      const apiKey = process.env.OPENAI_API_KEY?.trim();
      if (!apiKey || !ownerLearningDeploymentEnabled() || !ownerLearningGenerationEnabled()) {
        return { kind: envelope.kind, targetId: envelope.targetId, status: "disabled_or_unconfigured" };
      }
      const provider = createOwnerLearningOpenAIProvider({ apiKey });
      let processed = 0;
      while (!signal.aborted) {
        const claim = await claimOwnerLearningReview(db);
        if (!claim) break;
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

    case "discord_role_sync":
    case "discord_announcement":
      return { kind: envelope.kind, targetId: envelope.targetId, status: "handled_by_discord_queue" };
  }
  } finally {
    await flushPendingCloudDispatches();
  }
}
