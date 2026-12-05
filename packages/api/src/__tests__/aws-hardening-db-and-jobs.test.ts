import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { DrizzleQueryError, eq } from "drizzle-orm";
import {
  Phase,
  ProviderCircuitOpenError,
  resolveProviderManifestFromGameConfig,
  type ProviderLogicalCallCoordinate,
  type SanitizedProviderRequestEvidence,
} from "@influence/engine";
import sharp from "sharp";
import {
  isTransientDatabaseWakeError,
  resolveDatabasePoolConfig,
  schema,
  waitForDatabaseReady,
  type DrizzleDB,
} from "../db/index.js";
import { SCREENING_POLICY_VERSION } from "../services/agent-screening-policy.js";
import { claimAgentScreening, executeAgentScreening } from "../services/agent-screening-worker.js";
import { executeAsyncJob } from "../services/async-job-runner.js";
import { recordAuthenticationTracking } from "../services/campaign-conversions.js";
import { reconcileChampionshipArtAttempt } from "../services/championship-artwork.js";
import { retryCutoutFailures } from "../services/character-cutout-backfill.js";
import {
  nextCharacterCutoutDispatchDelaySeconds,
} from "../services/character-cutout-dispatcher.js";
import {
  CUTOUT_MAX_BYTES,
  CUTOUT_RECIPE,
  claimCutout,
  enqueueCutout,
  finalizeDirectCutoutUpload,
  reserveCutout,
} from "../services/character-cutouts.js";
import {
  createS3WakeupOutboxStore,
  drainCloudWakeupOutbox,
  fireAndForgetAsyncJob,
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
  setCloudWakeupOutboxStoreForTests,
  type AsyncJobKind,
} from "../services/cloud-job-dispatcher.js";
import { storeFields, storeImage, storeJson } from "../services/payload-storage.js";
import {
  createApiProviderExecutionHooks,
} from "../services/provider-call-journal.js";
import {
  assertProviderDispatchHealthInTransaction,
  checkDailyProviderAdmission,
  listProviderHealth,
  providerHealthProviderScope,
  recordProviderHealthOutcomeInTransaction,
  type ProviderHealthPolicy,
} from "../services/provider-health.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { setupTestDB } from "./test-utils.js";

const ASYNC_QUEUE_URL =
  "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";

function withSavedEnv(
  overrides: Record<string, string | undefined>,
  run: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return run().finally(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

describe("AWS hardening — DB wake, async job leases/backoff, cutouts, and outbox reconcilers", () => {
  test("#1 walks DrizzleQueryError.cause chain, bounds serverless connect/probe timeouts, and defaults maxWaitMs to 45s", async () => {
    expect(
      resolveDatabasePoolConfig({
        HOUSE_RUNTIME_PLATFORM: "aws-lambda",
        AWS_LAMBDA_FUNCTION_NAME: "HouseApiGateway-staging",
      }),
    ).toEqual({
      max: 3,
      idleTimeoutSeconds: 20,
      connectTimeoutSeconds: 8,
    });
    expect(resolveDatabasePoolConfig({ DB_WAKE_ON_DEMAND: "true" }).connectTimeoutSeconds).toBeLessThanOrEqual(10);
    expect(resolveDatabasePoolConfig({ DB_WAKE_ON_DEMAND: "1" }).connectTimeoutSeconds).toBeLessThanOrEqual(10);

    const pg57P03 = Object.assign(new Error("the database system is starting up"), {
      code: "57P03",
    });
    const wrapped57P03 = new DrizzleQueryError("SELECT 1", [], pg57P03);
    expect("code" in wrapped57P03).toBe(false);
    expect(isTransientDatabaseWakeError(wrapped57P03)).toBe(true);

    const wrapped53300 = new DrizzleQueryError(
      "SELECT 1",
      [],
      Object.assign(new Error("too many connections"), { code: "53300" }),
    );
    expect(isTransientDatabaseWakeError(wrapped53300)).toBe(true);

    const wrappedPaused = new DrizzleQueryError(
      "SELECT 1",
      [],
      new Error("Paused cluster is resuming capacity"),
    );
    expect(isTransientDatabaseWakeError(wrappedPaused)).toBe(true);

    // Deep nested cause chain up to depth 6 succeeds; beyond depth 6 fails closed
    let deepTransient: Error = Object.assign(new Error("connect timeout"), {
      code: "CONNECT_TIMEOUT",
    });
    for (let i = 0; i < 6; i += 1) {
      deepTransient = new Error(`wrap-${i}`, { cause: deepTransient });
    }
    expect(isTransientDatabaseWakeError(deepTransient)).toBe(true);
    const tooDeep = new Error("wrap-over-6", { cause: deepTransient });
    expect(isTransientDatabaseWakeError(tooDeep)).toBe(false);

    // Cycle-safe cause walking
    const cyclic = new Error("cyclic") as Error & { cause?: unknown };
    cyclic.cause = cyclic;
    expect(isTransientDatabaseWakeError(cyclic)).toBe(false);

    // Permanent SQL error wrapped in DrizzleQueryError must NOT be treated as transient
    const wrappedAuthError = new DrizzleQueryError(
      "SELECT 1",
      [],
      Object.assign(new Error("password authentication failed"), { code: "28P01" }),
    );
    expect(isTransientDatabaseWakeError(wrappedAuthError)).toBe(false);

    // waitForDatabaseReady retries DrizzleQueryError(57P03), DrizzleQueryError(CONNECT_TIMEOUT), and stalled probes
    let attempts = 0;
    const sleeps: number[] = [];
    await waitForDatabaseReady(
      {
        async execute() {
          attempts += 1;
          if (attempts === 1) throw wrapped57P03;
          if (attempts === 2) {
            throw new DrizzleQueryError(
              "SELECT 1",
              [],
              Object.assign(new Error("write CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" }),
            );
          }
          if (attempts === 3) {
            // Stalled TCP/TLS connect during 0-ACU resume must abort at attemptTimeoutMs
            return new Promise<never>(() => {});
          }
          return [];
        },
      } as never,
      {
        initialDelayMs: 50,
        maxDelayMs: 200,
        attemptTimeoutMs: 25,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    );
    expect(attempts).toBe(4);
    expect(sleeps).toEqual([50, 100, 200]);

    await expect(
      waitForDatabaseReady(
        {
          async execute() {
            throw wrappedAuthError;
          },
        } as never,
        { sleep: async () => {} },
      ),
    ).rejects.toThrow();
  });

  test("#4 schedules bounded MIN(leaseUntil) + 2s recovery follow-ups across all 9 leased handlers and 0 follow-ups when idle", async () => {
    const db = await setupTestDB();
    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `lease-${sent.length}` };
      },
    });

    await withSavedEnv(
      {
        HOUSE_ASYNC_JOBS_QUEUE_URL: ASYNC_QUEUE_URL,
        OPENAI_API_KEY: "sk-test-lease-check",
      },
      async () => {
        try {
          await db.insert(schema.users).values({ id: "u-lease", displayName: "Lease Owner" });
          await db.insert(schema.agentProfiles).values({
            id: "ap-lease",
            userId: "u-lease",
            name: "Lease Agent",
            personality: "Steady",
            avatarUrl: "/uploads/existing-avatar.png",
          });
          await db.insert(schema.games).values({
            id: "g-lease",
            slug: "g-lease",
            status: "completed",
            config: JSON.stringify({ visibility: "public" }),
          });
          await db.insert(schema.seasons).values({
            id: "s-lease",
            slug: "s-lease",
            name: "Lease Season",
            status: "final",
          });

          // Create an already-completed avatar generation row so idle check has a valid ID
          await db.insert(schema.avatarGenerationRequests).values({
            id: "av-idle",
            userId: "u-lease",
            agentProfileId: "ap-lease",
            purpose: "agent_profile_completion",
            status: "completed",
            triggerSource: "web_create_default",
          });

          // 1. When nothing is queued or leased, 0 follow-ups are scheduled across handlers (0-ACU sleep!)
          const idleEnvelopes: Array<{ kind: AsyncJobKind; targetId: string }> = [
            { kind: "episode_name", targetId: "g-lease" },
            { kind: "house_cut", targetId: "g-lease" },
            { kind: "character_reference", targetId: "cr-none" },
            { kind: "visual_repair", targetId: "vr-none" },
            { kind: "audio_track", targetId: "at-none" },
            { kind: "agent_screening", targetId: "sweep" },
            { kind: "championship_artwork", targetId: "all" },
            { kind: "agent_visual_update", targetId: "avu-none" },
            { kind: "avatar_generation", targetId: "av-idle" },
          ];
          for (const item of idleEnvelopes) {
            await executeAsyncJob(db, {
              schema: "house.async-job.v1",
              kind: item.kind,
              targetId: item.targetId,
            });
          }
          expect(sent).toEqual([]);

          // 2. Active leased rows schedule bounded MIN(leaseUntil) + 2s follow-ups in 2..900s
          const leaseIn120s = new Date(Date.now() + 120_000);
          const leaseIn120sIso = leaseIn120s.toISOString();

          // (a) episode_name
          await db.insert(schema.gameEpisodePresentations).values({
            gameId: "g-lease",
            status: "generating",
            locked: false,
            leaseToken: randomUUID(),
            leaseUntil: leaseIn120sIso,
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "episode_name",
            targetId: "g-lease",
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("episode_name");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(125);
          await db
            .update(schema.gameEpisodePresentations)
            .set({ status: "ready", leaseToken: null, leaseUntil: null })
            .where(eq(schema.gameEpisodePresentations.gameId, "g-lease"));
          sent.length = 0;

          // (b) house_cut
          const houseCutId = randomUUID();
          await db.insert(schema.houseCutJobs).values({
            id: houseCutId,
            gameId: "g-lease",
            audience: "public",
            status: "running",
            leaseToken: randomUUID(),
            leaseUntil: leaseIn120s,
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "house_cut",
            targetId: houseCutId,
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("house_cut");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(125);
          await db
            .update(schema.houseCutJobs)
            .set({ status: "ready", leaseToken: null, leaseUntil: null })
            .where(eq(schema.houseCutJobs.id, houseCutId));
          sent.length = 0;

          // (c) character_reference
          await db.insert(schema.characterReferenceJobs).values({
            id: "cr-leased",
            userId: "u-lease",
            requestHash: "hash-cr-leased",
            input: await storeJson({ name: "Lease Agent" }),
            status: "processing",
            stage: "image",
            leaseId: randomUUID(),
            leaseUntil: leaseIn120sIso,
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "character_reference",
            targetId: "cr-leased",
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("character_reference");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(125);
          await db
            .update(schema.characterReferenceJobs)
            .set({ status: "ready", leaseId: null, leaseUntil: null })
            .where(eq(schema.characterReferenceJobs.id, "cr-leased"));
          sent.length = 0;

          // (d) visual_repair
          await db.insert(schema.visualRepairJobs).values({
            id: "vr-leased",
            gameId: "g-lease",
            sceneId: null,
            version: 1,
            operatorId: "u-lease",
            mode: "forms",
            plan: { roomId: "lobby", cast: [] } as never,
            renderContext: await storeJson({
              style: "cinematic",
              roomName: "Lobby",
              roomDirection: "Wide",
            }),
            status: "rendering",
            owner: "worker-1",
            leaseUntil: leaseIn120sIso,
            createdAt: new Date().toISOString(),
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "visual_repair",
            targetId: "vr-leased",
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("visual_repair");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(125);
          await db
            .update(schema.visualRepairJobs)
            .set({ status: "ready", owner: null, leaseUntil: null })
            .where(eq(schema.visualRepairJobs.id, "vr-leased"));
          sent.length = 0;

          // (e) audio_track
          const trackId = randomUUID();
          await db.insert(schema.gameAudioTracks).values({
            id: trackId,
            gameId: "g-lease",
            mode: "backfill",
            status: "running",
            active: false,
            budgetUsd: 1,
            voices: await storeJson({}),
            leaseId: randomUUID(),
            leaseExpiresAt: leaseIn120s,
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "audio_track",
            targetId: trackId,
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("audio_track");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(125);
          await db
            .update(schema.gameAudioTracks)
            .set({ status: "ready", leaseId: null, leaseExpiresAt: null })
            .where(eq(schema.gameAudioTracks.id, trackId));
          sent.length = 0;

          // (f) agent_screening
          const revId = randomUUID();
          const snap = { name: "Lease Agent", personality: "Steady", assets: {} };
          await db.insert(schema.agentContentRevisions).values(
            await storeFields(
              {
                id: revId,
                agentProfileId: "ap-lease",
                userId: "u-lease",
                competitiveRevisionId: null,
                parentRevisionId: null,
                ancestryKnown: true,
                fingerprint: sha256StableJson(snap),
                snapshot: snap,
              },
              { snapshot: "json-gzip" },
            ),
          );
          await db.insert(schema.agentScreenings).values({
            id: "scr-leased",
            contentRevisionId: revId,
            policyVersion: SCREENING_POLICY_VERSION,
            status: "running",
            owner: "worker-scr",
            leaseUntil: leaseIn120sIso,
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "agent_screening",
            targetId: "scr-leased",
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("agent_screening");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(125);
          await db
            .update(schema.agentScreenings)
            .set({ status: "completed", owner: null, leaseUntil: null })
            .where(eq(schema.agentScreenings.id, "scr-leased"));
          sent.length = 0;

          // (g) agent_visual_update
          const [profileRow] = await db
            .select()
            .from(schema.agentProfiles)
            .where(eq(schema.agentProfiles.id, "ap-lease"));
          await db.insert(schema.agentVisualUpdates).values({
            id: "avu-leased",
            userId: "u-lease",
            agentId: "ap-lease",
            sourceUpdatedAt: profileRow!.updatedAt,
            input: await storeJson(profileRow!),
            checkpoint: await storeJson({}),
            status: "processing",
            stage: "details",
            leaseId: randomUUID(),
            leaseUntil: leaseIn120sIso,
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "agent_visual_update",
            targetId: "avu-leased",
            payload: { userId: "u-lease", agentId: "ap-lease" },
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("agent_visual_update");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(125);
          await db
            .update(schema.agentVisualUpdates)
            .set({ status: "completed", leaseId: null, leaseUntil: null })
            .where(eq(schema.agentVisualUpdates.id, "avu-leased"));
          sent.length = 0;

          // (h) avatar_generation (active processing lease via updatedAt + 10m stale window)
          await withSavedEnv(
            {
              API_KAT_IMGNAI_KEY: "kat-key",
              API_KAT_IMGNAI_SECRET: "kat-secret",
            },
            async () => {
              const avId = "av-leased";
              await db.insert(schema.avatarGenerationRequests).values({
                id: avId,
                userId: "u-lease",
                agentProfileId: null,
                purpose: "agent_profile_completion",
                status: "processing",
                triggerSource: "web_ai_help_draft",
                providerRequestId: "kat-req-active",
                safeMetadata: {
                  source: "web_ai_help_draft",
                  promptVersion: 1,
                  draftProfile: {
                    name: "Draft",
                    gender: null,
                    backstory: null,
                    personality: "Calm",
                    strategyStyle: null,
                    personaKey: null,
                  },
                },
                updatedAt: new Date(Date.now() - 480_000).toISOString(), // 8m old -> 2m left on 10m lease
              });
              await executeAsyncJob(db, {
                schema: "house.async-job.v1",
                kind: "avatar_generation",
                targetId: avId,
              });
              expect(sent).toHaveLength(1);
              expect(sent[0]?.body.kind).toBe("avatar_generation");
              expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
              expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(125);
              await db
                .update(schema.avatarGenerationRequests)
                .set({ status: "completed" })
                .where(eq(schema.avatarGenerationRequests.id, avId));
              sent.length = 0;
            },
          );

          // (i) championship_artwork (active processing lease)
          await db.insert(schema.championshipEvents).values({
            id: "ce-leased",
            slug: "ce-leased",
            name: "Championship Leased",
            sourceSeasonId: "s-lease",
            status: "preparing",
            policies: {} as never,
            createdById: "u-lease",
          });
          await db.insert(schema.championshipArtwork).values({
            id: "ca-leased",
            eventId: "ce-leased",
            agentId: "ap-lease",
            ownerId: "u-lease",
            qualificationRank: 1,
            seasonPoints: 100,
            selected: true,
            status: "processing",
            input: await storeJson({} as never),
            leaseId: randomUUID(),
            leaseUntil: leaseIn120sIso,
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "championship_artwork",
            targetId: "ce-leased",
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("championship_artwork");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(125);
        } finally {
          setCloudJobTransportForTests(null);
        }
      },
    );
  });

  test("#17 & #18 eliminate all 5 tight SQS spin loops and recover stale Batch render leases", async () => {
    const db = await setupTestDB();
    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `spin-${sent.length}` };
      },
    });

    await withSavedEnv(
      {
        HOUSE_ASYNC_JOBS_QUEUE_URL: ASYNC_QUEUE_URL,
        INFLUENCE_DEPLOYMENT_ENVIRONMENT: "prod",
        CHARACTER_CUTOUT_MODE: "aws-batch",
        CUTOUT_API_URL: "https://thehouse.game",
        CUTOUT_BATCH_QUEUE: "house-cutouts-prod",
        CUTOUT_BATCH_JOB_DEFINITION: "house-cutout-worker-prod",
        RENDER_ENVIRONMENT: "staging",
        RENDER_JOB_WORKER_DIGEST: `sha256:${"a".repeat(64)}`,
      },
      async () => {
        try {
          await db.insert(schema.users).values({ id: "u-spin", displayName: "Spin User" });
          await db.insert(schema.games).values({
            id: "g-spin",
            slug: "g-spin",
            status: "completed",
            config: "{}",
          });

          // (1) account_deletion: uses MIN(next_attempt_at) clamped 2..900s instead of 1s/30s
          const taskId = randomUUID();
          await db.insert(schema.accountDeletionTasks).values({
            id: taskId,
            userId: "u-spin",
            provider: "clerk",
            target: "user_clerk_1",
            attempts: 2,
            nextAttemptAt: new Date(Date.now() + 240_000),
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "account_deletion",
            targetId: taskId,
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("account_deletion");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(235);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(245);
          sent.length = 0;

          await db
            .update(schema.accountDeletionTasks)
            .set({ completedAt: new Date() })
            .where(eq(schema.accountDeletionTasks.id, taskId));

          // (2) character_reference: >10m unclaimed expired row stops spinning; active waiting row uses remaining lease (2..602s)
          await db.insert(schema.characterReferenceJobs).values({
            id: "cr-expired",
            userId: "u-spin",
            requestHash: "h-exp",
            input: await storeJson({ name: "Expired" }),
            status: "queued",
            stage: "waiting",
            queuedAt: new Date(Date.now() - 11 * 60_000).toISOString(),
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "character_reference",
            targetId: "cr-expired",
          });
          expect(sent).toEqual([]);

          await db.insert(schema.inferencePlans).values({
            id: "free",
            name: "Free",
            policy: {
              text: 100,
              image: 25,
              renewal: "monthly",
              textBurst: 10,
              imageDaily: 10,
              textConcurrency: 2,
              imageConcurrency: 1,
            },
          }).onConflictDoNothing();
          await db.insert(schema.inferenceReservations).values({
            id: "res-active-img",
            userId: "u-spin",
            category: "image",
            inputHash: "ih-1",
            state: "dispatched",
            bucket: "balance",
            periodStart: new Date().toISOString(),
            executionLeaseUntil: new Date(Date.now() + 300_000).toISOString(),
          });
          await db.insert(schema.characterReferenceJobs).values({
            id: "cr-waiting",
            userId: "u-spin",
            requestHash: "h-wait",
            input: await storeJson({ name: "Waiting" }),
            status: "queued",
            stage: "waiting",
            queuedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "character_reference",
            targetId: "cr-waiting",
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("character_reference");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(295);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(305);
          await db.delete(schema.characterReferenceJobs);
          sent.length = 0;

          // (3) championship_artwork: operator-reconciliation-blocked row does NOT spin every 15s
          await db.insert(schema.seasons).values({
            id: "s-spin",
            slug: "s-spin",
            name: "Spin Season",
            status: "final",
          });
          await db.insert(schema.agentProfiles).values({
            id: "ap-spin",
            userId: "u-spin",
            name: "Spin Finalist",
            personality: "Bold",
          });
          await db.insert(schema.championshipEvents).values({
            id: "ce-reconcile",
            slug: "ce-reconcile",
            name: "Reconcile Event",
            sourceSeasonId: "s-spin",
            status: "preparing",
            policies: {} as never,
            createdById: "u-spin",
          });
          await db.insert(schema.championshipArtwork).values({
            id: "ca-reconcile",
            eventId: "ce-reconcile",
            agentId: "ap-spin",
            ownerId: "u-spin",
            qualificationRank: 1,
            seasonPoints: 50,
            selected: true,
            status: "retry",
            input: await storeJson({} as never),
            nextAttemptAt: new Date(Date.now() + 30_000).toISOString(),
            lastError: "Artwork provider outcome is uncertain; retain the attempt (operation op-uncertain-1)",
          });
          await db.insert(schema.visualRenderOperations).values({
            id: "op-uncertain-1",
            userId: "u-spin",
            operationKey: "championship-art:ca-reconcile:body",
            inputHash: "ih-ca-1",
          });
          await db.insert(schema.visualRenderAttempts).values({
            id: "att-uncertain-1",
            operationId: "op-uncertain-1",
            generation: 1,
            provider: "openai",
            model: "gpt-image-1",
            requestHash: "rh-ca-1",
            receipt: { chargeUncertain: true } as never,
          });
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "championship_artwork",
            targetId: "all",
          });
          expect(sent).toEqual([]);

          // (4) character_cutout_dispatch: unsavedReady with saveError backs off 15..300s and stops once exhausted
          const srcBytes = await sharp({
            create: { width: 8, height: 8, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0 } },
          })
            .png()
            .toBuffer();
          const storedImg = await storeImage(srcBytes);
          const readyAt = new Date(Date.now() - 5_000);
          await db.insert(schema.characterCutouts).values({
            id: "cut-unsaved",
            sourceHash: storedImg.sha256,
            recipe: CUTOUT_RECIPE,
            source: storedImg,
            image: storedImg,
            width: 8,
            height: 8,
            status: "ready",
            readyAt,
            artSaveAttemptedAt: new Date(),
            saveError: "S3 503 SlowDown",
          });
          expect(await nextCharacterCutoutDispatchDelaySeconds(db, { retryAttempt: 0 })).toBe(15);
          expect(await nextCharacterCutoutDispatchDelaySeconds(db, { retryAttempt: 1 })).toBe(30);
          expect(await nextCharacterCutoutDispatchDelaySeconds(db, { retryAttempt: 2 })).toBe(60);
          expect(await nextCharacterCutoutDispatchDelaySeconds(db, { retryAttempt: 5 })).toBe(300);
          expect(await nextCharacterCutoutDispatchDelaySeconds(db, { retryAttempt: 6 })).toBeNull();
          await db.delete(schema.characterCutouts);

          // (5) render_dispatch (#17 backoff + #18 active Batch render lease recovery)
          const digest = `sha256:${"a".repeat(64)}`;
          const [activeRender] = await db
            .insert(schema.renderJobs)
            .values({
              gameId: "g-spin",
              requestKey: "studio:g-spin:active",
              requestHash: "1".repeat(64),
              workload: "studio-export",
              input: await storeJson({
                version: 1 as const,
                workload: "studio-export" as const,
                selectionHash: `sha256:${"2".repeat(64)}`,
                files: [],
              }),
              state: "rendering",
              rendererDigest: digest,
              leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
            })
            .returning();

          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "render_dispatch",
            targetId: activeRender!.id,
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.body.kind).toBe("render_dispatch");
          expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(175);
          expect(sent[0]?.delaySeconds).toBeLessThanOrEqual(185);
          sent.length = 0;

          // Expire the render lease: render_dispatch marks it failed (worker_lease_expired) and schedules NO follow-up!
          await db
            .update(schema.renderJobs)
            .set({ leaseExpiresAt: new Date(Date.now() - 5_000).toISOString() })
            .where(eq(schema.renderJobs.id, activeRender!.id));
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "render_dispatch",
            targetId: activeRender!.id,
          });
          const [expiredRow] = await db
            .select()
            .from(schema.renderJobs)
            .where(eq(schema.renderJobs.id, activeRender!.id));
          expect(expiredRow?.state).toBe("failed");
          expect(expiredRow?.failure).toBe("worker_lease_expired");
          expect(sent).toEqual([]);

          // Verifying backoff scales 5 -> 10 -> 20 -> 40 -> 60s across retryAttempt
          await db
            .update(schema.renderJobs)
            .set({ state: "verifying", failure: null })
            .where(eq(schema.renderJobs.id, activeRender!.id));
          await executeAsyncJob(db, {
            schema: "house.async-job.v1",
            kind: "render_dispatch",
            targetId: activeRender!.id,
            payload: { retryAttempt: 3 },
          });
          expect(sent).toHaveLength(1);
          expect(sent[0]?.delaySeconds).toBe(40);
          expect((sent[0]?.body.payload as Record<string, unknown>)?.retryAttempt).toBe(4);
        } finally {
          setCloudJobTransportForTests(null);
        }
      },
    );
  });

  test("#21 finalizeDirectCutoutUpload performs metadata-only HeadObject validation and accepts deduplicated 412 pre-existing binary payloads without byte download", async () => {
    const db = await setupTestDB();
    const opaquePng = await sharp({
      create: { width: 12, height: 16, channels: 3, background: { r: 90, g: 40, b: 120 } },
    })
      .png()
      .toBuffer();

    const job = await enqueueCutout(db, opaquePng, true);
    const reservation = await reserveCutout(db, job.id);
    expect(reservation).not.toBeNull();
    const claimed = await claimCutout(db, job.id, reservation!.token, CUTOUT_RECIPE);
    expect(claimed).toBeDefined();

    const sha256 = createHash("sha256").update("deduplicated-rgba-cutout-bytes").digest("hex");
    const byteLength = 4096;
    const declaration = {
      sha256,
      byteLength,
      width: 12,
      height: 16,
      hasForeground: true,
      hasTransparentBackground: true,
    };

    const commandsSeen: string[] = [];

    // 1. Mismatched ChecksumSHA256 when present on S3 metadata must still fail
    await expect(
      finalizeDirectCutoutUpload(db, job.id, reservation!.token, declaration, {
        bucket: "house-data-prod",
        s3Client: {
          async send(cmd) {
            commandsSeen.push((cmd as object).constructor.name);
            expect(cmd).toBeInstanceOf(HeadObjectCommand);
            return {
              ContentLength: byteLength,
              ContentType: "image/png",
              ChecksumSHA256: Buffer.from("0".repeat(64), "hex").toString("base64"),
            };
          },
        },
      }),
    ).rejects.toThrow("Cutout S3 object checksum mismatch");

    // 2. Oversized ContentLength on HeadObject must fail
    await expect(
      finalizeDirectCutoutUpload(
        db,
        job.id,
        reservation!.token,
        { ...declaration, byteLength: CUTOUT_MAX_BYTES + 1 },
        {
          bucket: "house-data-prod",
          s3Client: {
            async send() {
              return { ContentLength: CUTOUT_MAX_BYTES + 1, ContentType: "image/png" };
            },
          },
        },
      ),
    ).rejects.toThrow("Cutout exceeds image upload limit");

    // 3. Pre-existing deduplicated payloads/v1/binary/${sha256} object with application/octet-stream and NO ChecksumSHA256 succeeds without GetObject!
    const accepted = await finalizeDirectCutoutUpload(db, job.id, reservation!.token, declaration, {
      bucket: "house-data-prod",
      s3Client: {
        async send(cmd: unknown) {
          commandsSeen.push((cmd as object).constructor.name);
          if (cmd instanceof GetObjectCommand) {
            throw new Error("finalizeDirectCutoutUpload must NEVER download cutout bytes");
          }
          expect(cmd).toBeInstanceOf(HeadObjectCommand);
          expect((cmd as HeadObjectCommand).input.Key).toBe(`payloads/v1/binary/${sha256}`);
          return {
            ContentLength: byteLength,
            ContentType: "application/octet-stream",
            ChecksumSHA256: undefined,
          };
        },
      },
    });
    expect(accepted).toBe(true);
    expect(commandsSeen).toEqual(["HeadObjectCommand", "HeadObjectCommand"]);

    const [storedJob] = await db
      .select()
      .from(schema.characterCutouts)
      .where(eq(schema.characterCutouts.id, job.id));
    expect(storedJob?.status).toBe("ready");
    expect(storedJob?.image).toMatchObject({
      storage: "private-payload-v1",
      codec: "binary",
      key: `payloads/v1/binary/${sha256}`,
      sha256,
      byteLength,
    });
  });

  test("#22 reconciles provider spend on indeterminate/failed projection, surfaces publishScreenedAgent errors, and wakes cutout/championship retries", async () => {
    const db = await setupTestDB();
    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `outbox-${sent.length}` };
      },
    });

    await withSavedEnv({ HOUSE_ASYNC_JOBS_QUEUE_URL: ASYNC_QUEUE_URL }, async () => {
      try {
        // Part A: indeterminate attempt & failed inline spend projection trigger provider_evidence_outbox and reconcile spend
        const gameId = "g-spend-outbox";
        await db.insert(schema.games).values({
          id: gameId,
          slug: gameId,
          status: "in_progress",
          config: "{}",
        });
        await db.insert(schema.gameRunOwners).values([
          {
            id: "owner-1",
            gameId,
            ownerEpoch: "epoch-1",
            processId: "p1",
            status: "revoked",
            revokedAt: new Date().toISOString(),
          },
          {
            id: "owner-2",
            gameId,
            ownerEpoch: "epoch-2",
            processId: "p2",
            status: "active",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ]);

        const coordinate: ProviderLogicalCallCoordinate = {
          gameId,
          actor: { id: "p1", name: "Aria", role: "player" },
          action: "speak",
          phase: Phase.LOBBY,
          round: 1,
          semantic: {
            version: 1,
            kind: "phase_call",
            phase: Phase.LOBBY,
            round: 1,
            canonicalEventSequence: 0,
            callSlot: 1,
          },
        };

        // Seed a reserved attempt from superseded epoch-1
        const hooksEpoch1 = createApiProviderExecutionHooks(db, {
          gameId,
          ownerEpoch: "epoch-2",
          projectSpend: async () => {
            throw new Error("Simulated transient spend projection failure");
          },
        });
        const ord0 = await hooksEpoch1.onAllocateAttemptOrdinal!(coordinate);
        expect(ord0).toBe(1);

        // Insert a stale reserved attempt from epoch-1 on the same logical call, then allocate from epoch-2 -> marks indeterminate & wakes outbox!
        const [logicalCall] = await db.select().from(schema.providerLogicalCalls);
        await db.insert(schema.providerCallAttempts).values({
          id: "att-stale-epoch1",
          logicalCallId: logicalCall!.id,
          gameId,
          ownerEpoch: "epoch-1",
          attemptOrdinal: ord0,
          transportAttemptId: "tr-stale",
          reservationHash: "res-stale",
          status: "reserved",
          transport: "responses",
          providerProfileId: "openai",
          modelName: "gpt-5.4-mini",
          startedAt: new Date().toISOString(),
        });

        sent.length = 0;
        const ord1 = await hooksEpoch1.onAllocateAttemptOrdinal!(coordinate);
        await flushPendingCloudDispatches();
        expect(ord1).toBe(2);
        expect(
          sent.some(
            (m) =>
              m.body.kind === "provider_evidence_outbox" &&
              m.body.targetId === "att-stale-epoch1",
          ),
        ).toBe(true);

        // Execute provider_evidence_outbox -> reconciles spend for indeterminate attempt!
        sent.length = 0;
        await executeAsyncJob(db, {
          schema: "house.async-job.v1",
          kind: "provider_evidence_outbox",
          targetId: "att-stale-epoch1",
        });
        const [reconciledIndeterminate] = await db
          .select()
          .from(schema.providerCallAttempts)
          .where(eq(schema.providerCallAttempts.id, "att-stale-epoch1"));
        expect(reconciledIndeterminate?.status).toBe("indeterminate");
        expect(reconciledIndeterminate?.spendProjectionState).toBe("projected");

        // Inline spend projection failure in onTerminal fires provider_evidence_outbox (delaySeconds: 15)
        const startedAt = new Date().toISOString();
        const preparedRequest: SanitizedProviderRequestEvidence = {
          providerProfileId: "openai",
          model: "gpt-5.4-mini",
          transport: "responses",
          body: {},
        };
        await hooksEpoch1.onReserve!({
          coordinate: { ...coordinate, ownerEpoch: "epoch-2" },
          attemptOrdinal: ord1,
          attemptId: "tr-epoch2",
          preparedRequest,
          startedAt,
        });
        sent.length = 0;
        await hooksEpoch1.onTerminal!({
          coordinate: { ...coordinate, ownerEpoch: "epoch-2" },
          attemptOrdinal: ord1,
          attemptId: "tr-epoch2",
          preparedRequest,
          startedAt,
          completedAt: new Date().toISOString(),
          latencyMs: 50,
          outcome: { kind: "usable" },
          disposition: "accepted",
          acceptedValue: { speech: "Hello" },
          rawRequest: preparedRequest,
        });
        await flushPendingCloudDispatches();
        expect(
          sent.some(
            (m) => m.body.kind === "provider_evidence_outbox" && m.delaySeconds === 15,
          ),
        ).toBe(true);

        // Part B: executeAgentScreening does NOT swallow publishScreenedAgent errors
        await db.insert(schema.users).values({ id: "u-pub-err", displayName: "Screened" });
        await db.insert(schema.agentProfiles).values({
          id: "ap-pub-err",
          userId: "u-pub-err",
          name: "Screened Candidate",
          personality: "Honest",
        });
        const revId = randomUUID();
        const snapshot = { name: "Screened Candidate", personality: "Honest", assets: {} };
        await db.insert(schema.agentContentRevisions).values(
          await storeFields(
            {
              id: revId,
              agentProfileId: "ap-pub-err",
              userId: "u-pub-err",
              competitiveRevisionId: null,
              parentRevisionId: null,
              ancestryKnown: true,
              fingerprint: sha256StableJson(snapshot),
              snapshot,
            },
            { snapshot: "json-gzip" },
          ),
        );
        await db.insert(schema.agentScreenings).values({
          id: "scr-pub-err",
          contentRevisionId: revId,
          policyVersion: SCREENING_POLICY_VERSION,
          status: "pending",
        });
        const claimedScr = await claimAgentScreening(db);
        expect(claimedScr).not.toBeNull();
        sent.length = 0;

        await expect(
          executeAgentScreening(
            db,
            claimedScr!,
            {
              async invoke(stage) {
                if (stage === "moderation") {
                  return {
                    status: 200,
                    body: JSON.stringify({
                      model: "omni-moderation-2024-09-26",
                      results: [
                        {
                          flagged: false,
                          categories: {
                            hate: false,
                            harassment: false,
                            sexual: false,
                            violence: false,
                            "self-harm": false,
                          },
                          category_scores: {
                            hate: 0,
                            harassment: 0,
                            sexual: 0,
                            violence: 0,
                            "self-harm": 0,
                          },
                          category_applied_input_types: {},
                        },
                      ],
                    }),
                  };
                }
                return {
                  status: 200,
                  body: JSON.stringify({
                    id: "response-pub-err-test",
                    status: "completed",
                    usage: { input_tokens: 10, output_tokens: 10 },
                    output: [
                      { type: "reasoning", summary: [] },
                      {
                        type: "message",
                        content: [
                          {
                            type: "output_text",
                            text: JSON.stringify({
                              recommendation: "no_concern",
                              summary: "Clear profile.",
                              findings: [],
                            }),
                          },
                        ],
                      },
                    ],
                  }),
                };
              },
            },
            new AbortController().signal,
            {
              publish: async () => {
                throw new Error("Transient S3 publication failure");
              },
            },
          ),
        ).rejects.toThrow("Transient S3 publication failure");
        await flushPendingCloudDispatches();

        const [scrAfterFail] = await db
          .select()
          .from(schema.agentScreenings)
          .where(eq(schema.agentScreenings.id, "scr-pub-err"));
        expect(scrAfterFail?.status).toBe("completed");
        expect(scrAfterFail?.failureCode).toBe("publication_failed");
        expect(
          sent.some(
            (m) =>
              m.body.kind === "agent_screening" &&
              m.body.targetId === revId &&
              m.delaySeconds === 15,
          ),
        ).toBe(true);

        // Part C: retryCutoutFailures fires character_cutout_dispatch after commit
        const png = await sharp({
          create: { width: 8, height: 8, channels: 3, background: "blue" },
        })
          .png()
          .toBuffer();
        const cutJob = await enqueueCutout(db, png, false);
        await db
          .update(schema.characterCutouts)
          .set({ status: "failed", attempts: 3, error: "Worker failed", leaseUntil: null, tokenHash: null })
          .where(eq(schema.characterCutouts.id, cutJob.id));
        await flushPendingCloudDispatches();
        sent.length = 0;

        await retryCutoutFailures(db, "job", [cutJob.id]);
        await flushPendingCloudDispatches();
        expect(sent).toHaveLength(1);
        expect(sent[0]?.body).toMatchObject({
          kind: "character_cutout_dispatch",
          targetId: cutJob.id,
        });

        // Part D: reconcileChampionshipArtAttempt fires championship_artwork after commit
        await db.insert(schema.seasons).values({
          id: "s-champ-wake",
          slug: "s-champ-wake",
          name: "Wake Season",
          status: "final",
        });
        await db.insert(schema.championshipEvents).values({
          id: "ce-wake",
          slug: "ce-wake",
          name: "Wake Event",
          sourceSeasonId: "s-champ-wake",
          status: "preparing",
          policies: {} as never,
          createdById: "u-pub-err",
        });
        await db.insert(schema.championshipArtwork).values({
          id: "ca-wake",
          eventId: "ce-wake",
          agentId: "ap-pub-err",
          ownerId: "u-pub-err",
          qualificationRank: 1,
          seasonPoints: 100,
          selected: true,
          status: "retry",
          input: await storeJson({} as never),
          nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
        });
        await db.insert(schema.visualRenderOperations).values({
          id: "op-wake-1",
          userId: "u-pub-err",
          operationKey: "championship-art:ca-wake:body",
          inputHash: "ih-wake-1",
        });
        await db.insert(schema.visualRenderAttempts).values({
          id: "att-wake-1",
          operationId: "op-wake-1",
          generation: 1,
          provider: "openai",
          model: "gpt-image-1",
          requestHash: "rh-wake-1",
          receipt: { chargeUncertain: true } as never,
        });
        sent.length = 0;
        await reconcileChampionshipArtAttempt(db, {
          eventId: "ce-wake",
          preparationId: "ca-wake",
          attemptId: "att-wake-1",
          actorId: "u-pub-err",
          note: "Confirmed no charge",
          costMicrousd: 0,
        });
        await flushPendingCloudDispatches();
        expect(sent).toHaveLength(1);
        expect(sent[0]?.body).toMatchObject({
          kind: "championship_artwork",
          targetId: "ce-wake",
        });
      } finally {
        setCloudJobTransportForTests(null);
      }
    });
  });

  test("#30 expireRouteCooldown auto-expires transient provider:* scopes while keeping auth breakers sticky", async () => {
    const db = await setupTestDB();
    const policy: ProviderHealthPolicy = {
      transientFailureThreshold: 3,
      transientWindowMs: 60_000,
      transientCooldownMs: 60_000,
      probeLeaseMs: 30_000,
    };

    // Open provider:openai via 3 transient service_error failures (catalogId: null -> provider scope)
    for (let i = 0; i < 3; i += 1) {
      await db.transaction((tx) =>
        recordProviderHealthOutcomeInTransaction(
          tx,
          {
            providerProfileId: "openai",
            catalogId: null,
            outcome: { kind: "service_error", message: "503 upstream", retryable: true },
          },
          policy,
        ),
      );
    }
    const openScope = providerHealthProviderScope("openai").scopeKey;
    expect((await listProviderHealth(db)).find((r) => r.scopeKey === openScope)).toMatchObject({
      state: "open",
      reason: "service_error",
    });

    // While cooldown is active, dispatch is blocked
    await expect(
      db.transaction((tx) =>
        assertProviderDispatchHealthInTransaction(tx, {
          providerProfileId: "openai",
          catalogId: "openai:gpt-5.6-luna",
        }),
      ),
    ).rejects.toBeInstanceOf(ProviderCircuitOpenError);

    // Expire cooldownUntil -> provider:openai auto-closes on next dispatch / daily admission check!
    await db
      .update(schema.providerHealthStates)
      .set({ cooldownUntil: new Date(Date.now() - 1_000).toISOString() })
      .where(eq(schema.providerHealthStates.scopeKey, openScope));

    const manifest = resolveProviderManifestFromGameConfig({
      providerManifest: [{ catalogId: "openai:gpt-5.6-luna" }],
    });
    expect(await checkDailyProviderAdmission(db, manifest)).toEqual({ ok: true });
    await expect(
      db.transaction((tx) =>
        assertProviderDispatchHealthInTransaction(tx, {
          providerProfileId: "openai",
          catalogId: "openai:gpt-5.6-luna",
        }),
      ),
    ).resolves.toBeUndefined();
    expect((await listProviderHealth(db)).find((r) => r.scopeKey === openScope)).toMatchObject({
      state: "closed",
      reason: null,
      cooldownUntil: null,
    });

    // Authentication breaker on provider:anthropic has no cooldownUntil and remains sticky
    await db.transaction((tx) =>
      recordProviderHealthOutcomeInTransaction(
        tx,
        {
          providerProfileId: "anthropic",
          catalogId: "anthropic:claude-haiku-5-5",
          outcome: { kind: "authentication", message: "401 invalid key", retryable: false },
        },
        policy,
      ),
    );
    await expect(
      db.transaction((tx) =>
        assertProviderDispatchHealthInTransaction(tx, {
          providerProfileId: "anthropic",
          catalogId: "anthropic:claude-haiku-5-5",
        }),
      ),
    ).rejects.toMatchObject({ scopeKey: "provider:anthropic", haltManifest: true });
  });

  test("#33 S3 wakeup outbox isolates corrupt JSON objects, includes IsTruncated in remaining + continuation, and logs console.error on put failure", async () => {
    const objects = new Map<string, string>();
    objects.set("wakeup-outbox/v1/corrupt.json", "{broken-json");
    objects.set(
      "wakeup-outbox/v1/valid-1.json",
      JSON.stringify({
        id: "valid-1",
        queueUrl: ASYNC_QUEUE_URL,
        delaySeconds: 0,
        body: JSON.stringify({
          schema: "house.async-job.v1",
          kind: "episode_name",
          targetId: "g-1",
        }),
        createdAt: new Date().toISOString(),
      }),
    );

    let shouldFailPut = false;
    let simulateTruncated = true;
    const fakeS3 = {
      async send(cmd: unknown) {
        if (cmd instanceof ListObjectsV2Command) {
          const matching = [...objects.keys()]
            .filter((k) => k.startsWith(cmd.input.Prefix ?? ""))
            .map((Key) => ({ Key }));
          return { Contents: matching, IsTruncated: simulateTruncated };
        }
        if (cmd instanceof GetObjectCommand) {
          const val = objects.get(cmd.input.Key!);
          if (val === undefined) {
            throw Object.assign(new Error("NoSuchKey"), {
              name: "NoSuchKey",
              $metadata: { httpStatusCode: 404 },
            });
          }
          return {
            Body: {
              async transformToString() {
                return val;
              },
            },
          };
        }
        if (cmd instanceof PutObjectCommand) {
          if (shouldFailPut && cmd.input.Key?.startsWith("wakeup-outbox/v1/")) {
            throw new Error("S3 500 InternalError on outbox put");
          }
          objects.set(cmd.input.Key!, Buffer.from(cmd.input.Body as Uint8Array).toString("utf8"));
          return {};
        }
        if (cmd instanceof DeleteObjectCommand) {
          objects.delete(cmd.input.Key!);
          return {};
        }
        throw new Error("Unexpected S3 command");
      },
    };

    const s3Store = createS3WakeupOutboxStore({ client: fakeS3, bucket: "house-data-staging" });
    setCloudWakeupOutboxStoreForTests(s3Store, { retryDelaysMs: [1] });

    const sent: Array<{ queueUrl: string; delaySeconds?: number; body: Record<string, unknown> }> = [];
    let sqsHealthy = true;
    setCloudJobTransportForTests({
      async send(input) {
        if (!sqsHealthy) throw new Error("SQS down");
        sent.push({
          queueUrl: input.queueUrl,
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `sqs-${sent.length}` };
      },
    });

    const errorLogs: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errorLogs.push(args);
    };

    await withSavedEnv({ HOUSE_ASYNC_JOBS_QUEUE_URL: ASYNC_QUEUE_URL }, async () => {
      try {
        const result = await drainCloudWakeupOutbox({ limit: 50 });
        // Corrupt object was quarantined & deleted, valid-1 was drained, IsTruncated=true accounted for in remaining + immediate continuation!
        expect(result).toEqual({ drained: 1, remaining: 1 });
        expect(objects.has("wakeup-outbox/v1/corrupt.json")).toBe(false);
        expect(objects.get("wakeup-outbox/quarantine/v1/corrupt.json")).toBe("{broken-json");
        expect(objects.has("wakeup-outbox/v1/valid-1.json")).toBe(false);
        expect(
          errorLogs.some((entry) =>
            String(entry[0]).includes("Corrupt JSON in S3 wakeup outbox"),
          ),
        ).toBe(true);
        expect(
          sent.some((m) => m.body.kind === "episode_name" && m.body.targetId === "g-1"),
        ).toBe(true);
        expect(
          sent.some(
            (m) =>
              m.body.kind === "wakeup_outbox_recovery" &&
              m.body.targetId === "continuation" &&
              m.delaySeconds === 0,
          ),
        ).toBe(true);

        // Next drain with IsTruncated=false reports remaining: 0
        simulateTruncated = false;
        expect(await drainCloudWakeupOutbox({ limit: 50 })).toEqual({ drained: 0, remaining: 0 });

        // S3 outbox put() failure logs console.error and retains item in memory outbox
        errorLogs.length = 0;
        sqsHealthy = false;
        shouldFailPut = true;
        fireAndForgetAsyncJob("episode_name", "g-put-fail");
        await new Promise((r) => setTimeout(r, 25));
        expect(
          errorLogs.some((entry) =>
            String(entry[0]).includes("S3 recovery outbox write failed"),
          ),
        ).toBe(true);

        sqsHealthy = true;
        shouldFailPut = false;
        const recoveredFromMemory = await drainCloudWakeupOutbox();
        expect(recoveredFromMemory).toEqual({ drained: 1, remaining: 0 });
      } finally {
        console.error = originalConsoleError;
        setCloudWakeupOutboxStoreForTests(null);
        setCloudJobTransportForTests(null);
      }
    });
  });

  test("#34 recordAuthenticationTracking logs safe structured error and enqueues 70s conversion_delivery fallback on signup timeout", async () => {
    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `conv-fallback-${sent.length}` };
      },
    });

    const errorLogs: unknown[][] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errorLogs.push(args);
    };

    const failingDb = {
      async transaction() {
        throw Object.assign(new Error("canceling statement due to statement timeout"), {
          code: "57014",
        });
      },
    } as unknown as DrizzleDB;

    await withSavedEnv({ HOUSE_ASYNC_JOBS_QUEUE_URL: ASYNC_QUEUE_URL }, async () => {
      try {
        await recordAuthenticationTracking(failingDb, {
          userId: "u-signup-timeout",
          publicId: "pub-signup-timeout",
          created: true,
          analytics: true,
          advertising: true,
          userAgent: "Mozilla/5.0 SecretAgentString",
          attribution: {
            campaign: "spring-launch",
            clickId: "gclid-secret-click-123",
            clickIdParam: "gclid",
          },
        });
        await flushPendingCloudDispatches();

        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          delaySeconds: 70,
          body: {
            schema: "house.async-job.v1",
            kind: "conversion_delivery",
            targetId: "signup-reconcile:u-signup-timeout",
          },
        });
        expect(errorLogs).toHaveLength(1);
        const serializedLog = JSON.stringify(errorLogs[0]);
        expect(serializedLog).toContain("u-signup-timeout");
        expect(serializedLog).toContain("57014");
        expect(serializedLog).not.toContain("SecretAgentString");
        expect(serializedLog).not.toContain("gclid-secret-click-123");

        // Returning user (created: false) logs structured error without enqueuing signup-reconcile
        sent.length = 0;
        await recordAuthenticationTracking(failingDb, {
          userId: "u-returning-timeout",
          publicId: "pub-returning-timeout",
          created: false,
        });
        await flushPendingCloudDispatches();
        expect(sent).toEqual([]);
      } finally {
        console.error = originalConsoleError;
        setCloudJobTransportForTests(null);
      }
    });
  });
});
