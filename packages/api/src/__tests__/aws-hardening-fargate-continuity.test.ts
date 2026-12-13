import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { asc, eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import {
  setCloudWsTransportForTests,
} from "../lib/aws-dynamodb-ws.js";
import {
  runFargateJobWorker,
} from "../scripts/run-job.js";
import {
  runSingleGameWorker,
  setGameTasksDynamoTransportForTests,
  setSingleGameCloudWsHooksForTests,
  syncGameTaskProviderRetryReadyAt,
} from "../scripts/run-single-game.js";
import { freezeLiveAudio, pauseLiveAudio, resumeLiveAudio } from "../services/audio-live.js";
import { audioCharacters, audioEstimateUsd } from "../services/audio-provider.js";
import { audioRecipe, audioSourceHash, type AudioSourceManifest } from "../services/audio-source.js";
import { runAudioTrack } from "../services/audio-tracks.js";
import { executeAsyncJob } from "../services/async-job-runner.js";
import type { GeminiBatchClient } from "../services/audio-gemini-batch.js";
import { sha256StableJson } from "../services/stable-hash.js";
import {
  assertChampionshipLaunchConfigured,
  launchChampionshipGame,
} from "../services/championship-launch.js";
import {
  fireAndForgetAsyncJob,
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
} from "../services/cloud-job-dispatcher.js";
import { claimDiscordRoleWork } from "../services/discord-verification.js";
import { createInitialGameExecutionStateV1, initializeGameExecutionAuthority } from "../services/game-turn-commit.js";
import { readJson, storeJson } from "../services/payload-storage.js";
import {
  initialGameTranscriptStateValues,
  TRANSCRIPT_CAPTURE_VERSION,
} from "../services/transcript-capture.js";
import {
  DEFAULT_OWNER_LEASE_MS,
  FARGATE_OWNER_LEASE_MS,
  resolveDefaultGameOwnerLeaseMs,
} from "../services/game-ownership.js";
import { resumeVisualGame } from "../services/visual-policy.js";
import {
  pauseWerewolfForVisuals,
  resumeWerewolfVisualGame,
  WerewolfVisualBlocked,
} from "../services/werewolf-visual-policy.js";
import { setupTestDB } from "./test-utils.js";

const TRACKED_ENV_KEYS = [
  "NODE_ENV",
  "INFLUENCE_DEPLOYMENT_ENVIRONMENT",
  "INFLUENCE_API_ROLE",
  "HOUSE_RUNTIME_PLATFORM",
  "HOUSE_EXECUTION_PLATFORM",
  "GAME_TASKS_TABLE_NAME",
  "HOUSE_GAME_LAUNCH_QUEUE_URL",
  "HOUSE_ASYNC_JOBS_QUEUE_URL",
  "HOUSE_DISCORD_ROLE_SYNC_QUEUE_URL",
  "HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL",
  "DISCORD_ANNOUNCEMENT_CHANNEL_ID",
  "CHAMPIONSHIP_GAME_LAUNCH_URL",
  "CHAMPIONSHIP_GAME_LAUNCH_TOKEN",
  "INFLUENCE_API_TEST_MOCK_RUNNER",
  "OPENAI_API_KEY",
] as const;

const ORIGINAL_ENV = Object.fromEntries(
  TRACKED_ENV_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  setCloudJobTransportForTests(null);
  setCloudWsTransportForTests(null);
  setGameTasksDynamoTransportForTests(null);
  setSingleGameCloudWsHooksForTests(null);
  for (const key of TRACKED_ENV_KEYS) {
    if (ORIGINAL_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL_ENV[key];
  }
});

describe("AWS scale-to-zero Fargate continuity, resume hooks, and Discord delivery hardening", () => {
  test("#2a: syncs providerRetryReadyAt to GAME_TASKS_TABLE_NAME only when status === 'in_progress' and readyAt > now", async () => {
    const db = await setupTestDB();
    const ddbRequests: Array<{ url: string; target: string; body: Record<string, unknown> }> = [];
    const fixedNow = new Date("2026-12-05T16:00:00.000Z");

    const sigV4Status = await syncGameTaskProviderRetryReadyAt(
      "11111111-2222-3333-4444-555555555555",
      "2026-12-05T16:15:00.000Z",
      {
        env: {
          GAME_TASKS_TABLE_NAME: "HouseGameTasks-staging",
          AWS_REGION: "us-west-1",
        },
        now: fixedNow,
        resolveCredentials: async () => ({
          accessKeyId: "ASIA_TEST",
          secretAccessKey: "secret_test",
          sessionToken: "session_test",
        }),
        fetchFn: (async (url, init) => {
          ddbRequests.push({
            url: String(url),
            target: String((init?.headers as Record<string, string>)["x-amz-target"]),
            body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          });
          return new Response("{}", { status: 200 });
        }) as typeof fetch,
      },
    );

    expect(sigV4Status).toBe("updated");
    expect(ddbRequests).toHaveLength(1);
    expect(ddbRequests[0]).toEqual({
      url: "https://dynamodb.us-west-1.amazonaws.com/",
      target: "DynamoDB_20120810.UpdateItem",
      body: {
        TableName: "HouseGameTasks-staging",
        Key: {
          gameId: { S: "11111111-2222-3333-4444-555555555555" },
        },
        UpdateExpression: "SET providerRetryReadyAt = :readyAt, updatedAt = :now",
        ConditionExpression: "attribute_exists(gameId)",
        ExpressionAttributeValues: {
          ":readyAt": { S: "2026-12-05T16:15:00.000Z" },
          ":now": { S: "2026-12-05T16:00:00.000Z" },
        },
      },
    });

    const ddbUpdates: Array<{ tableName: string; gameId: string; readyAt: string }> = [];
    setGameTasksDynamoTransportForTests({
      async updateProviderRetryReadyAt(input) {
        ddbUpdates.push({
          tableName: input.tableName,
          gameId: input.gameId,
          readyAt: input.readyAt,
        });
        return "updated";
      },
    });
    process.env.GAME_TASKS_TABLE_NAME = "HouseGameTasks-staging";
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-game-launch-staging";

    const sentSqs: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sentSqs.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `m-${sentSqs.length}` };
      },
    });

    // Case 1: Active future providerRetry on in_progress game -> writes to DynamoDB, no redundant 5s SQS spin
    const deferredGameId = randomUUID();
    const futureReadyAt = new Date(Date.now() + 600_000).toISOString();
    await db.insert(schema.games).values({
      id: deferredGameId,
      slug: `deferred-${deferredGameId}`,
      status: "in_progress",
      config: JSON.stringify({
        providerRetry: {
          logicalCallId: "call-1",
          attempt: 1,
          readyAt: futureReadyAt,
          code: "rate_limit",
        },
      }),
    });

    const deferredOutcome = await runSingleGameWorker(deferredGameId, { db });
    expect(deferredOutcome).toEqual({
      gameId: deferredGameId,
      finalStatus: "in_progress",
      providerRetryReadyAt: futureReadyAt,
    });
    expect(ddbUpdates).toEqual([
      {
        tableName: "HouseGameTasks-staging",
        gameId: deferredGameId,
        readyAt: futureReadyAt,
      },
    ]);
    expect(sentSqs).toHaveLength(0);

    // Case 2: Stale past providerRetry on a completed game -> must NOT write to DynamoDB
    ddbUpdates.length = 0;
    const completedWithStaleRetry = randomUUID();
    const pastReadyAt = new Date(Date.now() - 60_000).toISOString();
    await db.insert(schema.games).values({
      id: completedWithStaleRetry,
      slug: `done-stale-${completedWithStaleRetry}`,
      gameKind: "werewolf",
      status: "in_progress",
      config: JSON.stringify({
        providerRetry: {
          logicalCallId: "call-old",
          attempt: 1,
          readyAt: pastReadyAt,
          code: "rate_limit",
        },
      }),
    });
    const { startWerewolf, werewolfConfig } = await import("@influence/engine/werewolf");
    const cast = Array.from({ length: 6 }, (_, idx) => ({
      id: `p-${idx}`,
      name: `Player ${idx}`,
      personality: "Calm",
      backstory: "",
      strategy: "Observe",
      avatarUrl: null,
    }));
    const opening = startWerewolf(completedWithStaleRetry, cast, werewolfConfig("one_wolf"), "seed-1");
    await db.insert(schema.werewolfEvents).values({
      gameId: completedWithStaleRetry,
      sequence: opening.sequence,
      event: opening,
    });

    const completedOutcome = await runSingleGameWorker(completedWithStaleRetry, {
      db,
      start: async (startDb, gid, epoch) => {
        await startDb
          .update(schema.games)
          .set({ status: "completed", endedAt: new Date().toISOString() })
          .where(eq(schema.games.id, gid));
        if (epoch) {
          await startDb
            .update(schema.gameRunOwners)
            .set({ status: "closed", closedAt: new Date().toISOString() })
            .where(eq(schema.gameRunOwners.ownerEpoch, epoch));
        }
        return {};
      },
    });
    expect(completedOutcome).toEqual({
      gameId: completedWithStaleRetry,
      finalStatus: "completed",
      providerRetryReadyAt: null,
    });
    expect(ddbUpdates).toHaveLength(0);

    // Case 3: Game transitions to suspended with future providerRetry (attempt 24) -> must NOT write to DynamoDB
    const suspendedOnRetry = randomUUID();
    const opening2 = startWerewolf(suspendedOnRetry, cast, werewolfConfig("one_wolf"), "seed-2");
    await db.insert(schema.games).values({
      id: suspendedOnRetry,
      slug: `susp-${suspendedOnRetry}`,
      gameKind: "werewolf",
      status: "in_progress",
      config: "{}",
    });
    await db.insert(schema.werewolfEvents).values({
      gameId: suspendedOnRetry,
      sequence: opening2.sequence,
      event: opening2,
    });
    const suspendedOutcome = await runSingleGameWorker(suspendedOnRetry, {
      db,
      start: async (startDb, gid, epoch) => {
        await startDb
          .update(schema.games)
          .set({
            status: "suspended",
            config: JSON.stringify({
              providerRetry: {
                logicalCallId: "call-24",
                attempt: 24,
                readyAt: new Date(Date.now() + 900_000).toISOString(),
                code: "authentication",
              },
            }),
          })
          .where(eq(schema.games.id, gid));
        if (epoch) {
          await startDb
            .update(schema.gameRunOwners)
            .set({ status: "expired", closedAt: new Date().toISOString() })
            .where(eq(schema.gameRunOwners.ownerEpoch, epoch));
        }
        return {};
      },
    });
    expect(suspendedOutcome).toEqual({
      gameId: suspendedOnRetry,
      finalStatus: "suspended",
      providerRetryReadyAt: null,
    });
    expect(ddbUpdates).toHaveLength(0);
  });

  test("#2b & #2c: SIGTERM preemption, Werewolf circuit_open cooldown, adoption_conflict lease recovery, and Fargate 120s TTL", async () => {
    const db = await setupTestDB();

    expect(resolveDefaultGameOwnerLeaseMs({})).toBe(DEFAULT_OWNER_LEASE_MS);
    expect(resolveDefaultGameOwnerLeaseMs({ HOUSE_EXECUTION_PLATFORM: "aws-fargate" })).toBe(
      FARGATE_OWNER_LEASE_MS,
    );
    expect(FARGATE_OWNER_LEASE_MS).toBe(120_000);

    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-game-launch-staging";
    const sent: Array<{ queueUrl: string; delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          queueUrl: input.queueUrl,
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `launch-${sent.length}` };
      },
    });

    // 1. SIGTERM abort during pre-launch / cold wake schedules a 5s continuation wakeup
    const preLaunchAbortController = new AbortController();
    preLaunchAbortController.abort(new Error("SIGTERM"));
    const preemptedGameId = randomUUID();
    const preemptOutcome = await runSingleGameWorker(preemptedGameId, {
      db,
      signal: preLaunchAbortController.signal,
    });
    expect(preemptOutcome.finalStatus).toBe("in_progress");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      delaySeconds: 5,
      body: {
        schema: "house.game-launch.v1",
        gameId: preemptedGameId,
        phase: "committed",
      },
    });

    // 2. Hard-crash adoption_conflict schedules wakeup right past leaseExpiresAt (+2s, clamped 5..900)
    sent.length = 0;
    const conflictGameId = randomUUID();
    const leaseExpiresAt = new Date(Date.now() + 75_000).toISOString();
    await db.insert(schema.games).values({
      id: conflictGameId,
      slug: `conflict-${conflictGameId}`,
      gameKind: "werewolf",
      status: "in_progress",
      config: "{}",
    });
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId: conflictGameId,
      ownerEpoch: randomUUID(),
      processId: "oom-container-1",
      status: "active",
      expiresAt: leaseExpiresAt,
    });

    const conflictOutcome = await runSingleGameWorker(conflictGameId, { db });
    expect(conflictOutcome).toEqual({
      gameId: conflictGameId,
      finalStatus: "in_progress",
      providerRetryReadyAt: null,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.delaySeconds).toBeGreaterThanOrEqual(75);
    expect(sent[0]!.delaySeconds).toBeLessThanOrEqual(79);
    expect(sent[0]!.body).toMatchObject({
      schema: "house.game-launch.v1",
      gameId: conflictGameId,
    });

    // 3. Werewolf circuit_open releases owner while keeping game in_progress -> schedules wakeup clamped to cooldown
    sent.length = 0;
    const circuitGameId = randomUUID();
    const { startWerewolf, werewolfConfig } = await import("@influence/engine/werewolf");
    const cast = Array.from({ length: 6 }, (_, idx) => ({
      id: `wc-${idx}`,
      name: `WolfSeat ${idx}`,
      personality: "Calm",
      backstory: "",
      strategy: "Observe",
      avatarUrl: null,
    }));
    const opening = startWerewolf(circuitGameId, cast, werewolfConfig("one_wolf"), "seed-circuit");
    await db.insert(schema.games).values({
      id: circuitGameId,
      slug: `circuit-${circuitGameId}`,
      gameKind: "werewolf",
      status: "in_progress",
      config: "{}",
    });
    await db.insert(schema.werewolfEvents).values({
      gameId: circuitGameId,
      sequence: opening.sequence,
      event: opening,
    });
    const cooldownUntil = new Date(Date.now() + 110_000).toISOString();
    await db.insert(schema.providerHealthStates).values({
      scopeKey: "provider:openai",
      scopeKind: "provider",
      providerProfileId: "openai",
      catalogId: null,
      state: "open",
      reason: "service_error",
      cooldownUntil,
    });

    const circuitOutcome = await runSingleGameWorker(circuitGameId, {
      db,
      start: async (startDb, _gid, epoch) => {
        if (epoch) {
          await startDb
            .update(schema.gameRunOwners)
            .set({
              status: "expired",
              closedAt: new Date().toISOString(),
              failureReason: "process_shutdown",
            })
            .where(eq(schema.gameRunOwners.ownerEpoch, epoch));
        }
        return {};
      },
    });
    expect(circuitOutcome.finalStatus).toBe("in_progress");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.delaySeconds).toBeGreaterThanOrEqual(108);
    expect(sent[0]!.delaySeconds).toBeLessThanOrEqual(114);

    // 4. run-job.ts (owner_learning_review): active lease schedules post-expiry wakeup; idle schedules 0 wakeups
    sent.length = 0;
    process.env.OPENAI_API_KEY = "sk-test-owner-learning";
    await db.insert(schema.users).values({ id: "u-fargate-ol" });
    await db.insert(schema.agentProfiles).values({
      id: "ap-fargate-ol",
      userId: "u-fargate-ol",
      name: "VesperContinuityTest",
      personality: "Methodical",
    });
    await db.insert(schema.agentLearningReviews).values({
      id: "rev-leased-1",
      ownerUserId: "u-fargate-ol",
      agentProfileId: "ap-fargate-ol",
      reviewedRevisionId: "r-1",
      selectedGameFingerprint: "fp-leased-1",
      startIdempotencyKey: "idem-leased-1",
      eligibilityPolicyVersion: "v1",
      evidenceVersion: "v1",
      reviewerVersion: "v1",
      promptVersion: "v1",
      schemaVersion: "v1",
      providerPolicyVersion: "v1",
      selectedModel: "gpt-5.4",
      analysisTrack: "evidence_rich",
      analysisStatus: "running",
      leaseExpiresAt: new Date(Date.now() + 28_000).toISOString(),
    });

    const leasedJobOutcome = await runFargateJobWorker(
      {
        schema: "house.async-job.v1",
        kind: "owner_learning_review",
        targetId: "rev-leased-1",
      },
      { db },
    );
    expect(leasedJobOutcome.followUpScheduled).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toMatchObject({
      schema: "house.fargate-job.v1",
      jobKind: "owner_learning_review",
      targetId: "rev-leased-1",
    });
    expect(sent[0]!.delaySeconds).toBeGreaterThanOrEqual(27);
    expect(sent[0]!.delaySeconds).toBeLessThanOrEqual(32);

    // Interrupt via SIGTERM while a queued review remains -> schedules 5..60s continuation
    sent.length = 0;
    await db
      .update(schema.agentLearningReviews)
      .set({ analysisStatus: "queued", leaseExpiresAt: null })
      .where(eq(schema.agentLearningReviews.id, "rev-leased-1"));
    const jobAbort = new AbortController();
    jobAbort.abort(new Error("SIGTERM"));
    const interruptedJobOutcome = await runFargateJobWorker(
      {
        schema: "house.async-job.v1",
        kind: "owner_learning_review",
        targetId: "rev-leased-1",
      },
      { db, signal: jobAbort.signal },
    );
    expect(interruptedJobOutcome.status).toBe("interrupted");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.delaySeconds).toBeGreaterThanOrEqual(5);
    expect(sent[0]!.delaySeconds).toBeLessThanOrEqual(60);

    // Resolved review -> 0 follow-up messages so Aurora sleeps at 0 ACU
    sent.length = 0;
    await db
      .update(schema.agentLearningReviews)
      .set({
        resolution: "superseded",
        resolvedAt: new Date().toISOString(),
      })
      .where(eq(schema.agentLearningReviews.id, "rev-leased-1"));
    const emptyJobOutcome = await runFargateJobWorker(
      {
        schema: "house.async-job.v1",
        kind: "owner_learning_review",
        targetId: "rev-leased-1",
      },
      { db },
    );
    expect(emptyJobOutcome.followUpScheduled).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test("#3 & #14: missing or non-in_progress games exit cleanly as no-ops without starting sidecars or claiming audio", async () => {
    const db = await setupTestDB();
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-game-launch-staging";
    process.env.GAME_TASKS_TABLE_NAME = "HouseGameTasks-staging";

    const sentSqs: unknown[] = [];
    const ddbCalls: unknown[] = [];
    setCloudJobTransportForTests({
      async send(input) {
        sentSqs.push(input);
        return { messageId: "noop" };
      },
    });
    setGameTasksDynamoTransportForTests({
      async updateProviderRetryReadyAt(input) {
        ddbCalls.push(input);
        return "updated";
      },
    });

    // Missing game
    const missingId = randomUUID();
    await expect(runSingleGameWorker(missingId, { db })).resolves.toEqual({
      gameId: missingId,
      finalStatus: null,
      providerRetryReadyAt: null,
    });

      // Non-in_progress statuses + queued audio track that MUST NOT be claimed by a no-op / conflict worker
    const uploadDir = await mkdtemp(join(tmpdir(), "noop-audio-"));
    const oldBackend = process.env.INFLUENCE_STORAGE_BACKEND;
    const oldDir = process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    process.env.INFLUENCE_LOCAL_UPLOAD_DIR = uploadDir;
    try {
      const frozenVoices = await storeJson({ house: { voiceId: "v-house", provider: "xai" } });
      for (const status of ["waiting", "suspended", "completed", "cancelled"] as const) {
        const gid = randomUUID();
        await db.insert(schema.games).values({
          id: gid,
          slug: `noop-${status}-${gid}`,
          status,
          config: JSON.stringify({ audioMode: true }),
        });
        await db.insert(schema.gameAudioTracks).values({
          gameId: gid,
          mode: "live",
          active: true,
          status: "queued",
          budgetUsd: 0.05,
          voices: frozenVoices as never,
        });

        const outcome = await runSingleGameWorker(gid, { db });
        expect(outcome).toEqual({
          gameId: gid,
          finalStatus: status,
          providerRetryReadyAt: null,
        });
        const [track] = await db
          .select()
          .from(schema.gameAudioTracks)
          .where(eq(schema.gameAudioTracks.gameId, gid));
        expect(track?.status).toBe("queued");
        expect(track?.leaseId).toBeNull();
      }
    } finally {
      if (oldBackend === undefined) delete process.env.INFLUENCE_STORAGE_BACKEND;
      else process.env.INFLUENCE_STORAGE_BACKEND = oldBackend;
      if (oldDir === undefined) delete process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
      else process.env.INFLUENCE_LOCAL_UPLOAD_DIR = oldDir;
      await rm(uploadDir, { recursive: true, force: true });
    }

    expect(sentSqs).toHaveLength(0);
    expect(ddbCalls).toHaveLength(0);
  });

  test("#5: resumeLiveAudio, resumeVisualGame, resumeWerewolfVisualGame, and championship-launch dispatch to GameLaunchQueue in cloud mode", async () => {
    const db = await setupTestDB();
    process.env.HOUSE_RUNTIME_PLATFORM = "aws-lambda";
    process.env.INFLUENCE_API_ROLE = "gateway";
    process.env.NODE_ENV = "production";
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-game-launch-prod";
    delete process.env.CHAMPIONSHIP_GAME_LAUNCH_URL;
    delete process.env.CHAMPIONSHIP_GAME_LAUNCH_TOKEN;

    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `resume-${sent.length}` };
      },
    });

    // 1. Championship launch on AWS Lambda without CHAMPIONSHIP_GAME_LAUNCH_URL
    expect(() => assertChampionshipLaunchConfigured()).not.toThrow();
    const champGameId = randomUUID();
    await launchChampionshipGame(db, champGameId);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      delaySeconds: 0,
      body: {
        schema: "house.game-launch.v1",
        gameId: champGameId,
        phase: "committed",
      },
    });

    // 2. resumeLiveAudio
    sent.length = 0;
    const audioGameId = randomUUID();
    const audioEpoch = randomUUID();
    const { completedWerewolfResultsFixture } = await import(
      "@influence/engine/fixtures/werewolf-results"
    );
    const wolfEvents = await completedWerewolfResultsFixture("saved", audioGameId, 2);
    await db.insert(schema.games).values({
      id: audioGameId,
      slug: `audio-res-${audioGameId}`,
      gameKind: "werewolf",
      status: "in_progress",
      config: JSON.stringify({ audioMode: true }),
    });
    await db
      .insert(schema.werewolfEvents)
      .values(wolfEvents.map((event) => ({ gameId: audioGameId, sequence: event.sequence, event })));
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId: audioGameId,
      ownerEpoch: audioEpoch,
      processId: "audio-worker",
      status: "active",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await freezeLiveAudio(db, audioGameId);
    await pauseLiveAudio(db, audioGameId, audioEpoch);
    await resumeLiveAudio(db, audioGameId, audioEpoch);
    expect(sent.map((m) => m.body.phase)).toEqual(["pre_commit", "committed"]);
    expect(sent[1]!.body.gameId).toBe(audioGameId);

    // 3. Influence resumeVisualGame
    sent.length = 0;
    const visualGameId = randomUUID();
    const visualEpoch = randomUUID();
    const visualUploadDir = await mkdtemp(join(tmpdir(), "vis-resume-"));
    const prevStorageBackend = process.env.INFLUENCE_STORAGE_BACKEND;
    const prevUploadDir = process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    process.env.INFLUENCE_LOCAL_UPLOAD_DIR = visualUploadDir;
    try {
      await db.insert(schema.games).values({
        id: visualGameId,
        slug: `vis-res-${visualGameId}`,
        gameKind: "influence",
        status: "in_progress",
        transcriptCaptureVersion: TRANSCRIPT_CAPTURE_VERSION,
        config: JSON.stringify({
          visualMode: true,
          visualFailurePolicy: "require_visuals",
        }),
      });
      await db.insert(schema.gameTranscriptStates).values(
        initialGameTranscriptStateValues(visualGameId, TRANSCRIPT_CAPTURE_VERSION),
      );
      await db.insert(schema.gameRunOwners).values({
        id: randomUUID(),
        gameId: visualGameId,
        ownerEpoch: visualEpoch,
        processId: "vis-worker",
        status: "active",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      await initializeGameExecutionAuthority(
        db,
        createInitialGameExecutionStateV1({
          gameId: visualGameId,
          ownerEpoch: visualEpoch,
          xstateSnapshot: { status: "active", value: "introduction" },
          cursor: { version: 1, kind: "rules", operation: "bootstrap_roster" },
          playerContinuityCapsules: [],
        }),
      );
      await db
        .update(schema.games)
        .set({
          status: "suspended",
          config: JSON.stringify({
            visualMode: true,
            visualFailurePolicy: "require_visuals",
            visualPause: { boundarySequence: 0, reason: "Scene failed" },
          }),
        })
        .where(eq(schema.games.id, visualGameId));

      await resumeVisualGame(db, visualGameId, "op-1");
      expect(sent.map((m) => m.body.phase)).toEqual(["pre_commit", "committed"]);
      expect(sent[1]!.body.gameId).toBe(visualGameId);
    } finally {
      if (prevStorageBackend === undefined) delete process.env.INFLUENCE_STORAGE_BACKEND;
      else process.env.INFLUENCE_STORAGE_BACKEND = prevStorageBackend;
      if (prevUploadDir === undefined) delete process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
      else process.env.INFLUENCE_LOCAL_UPLOAD_DIR = prevUploadDir;
      await rm(visualUploadDir, { recursive: true, force: true });
    }

    // 4. Werewolf resumeWerewolfVisualGame (via resumeVisualGame delegation — fires once, not twice!)
    sent.length = 0;
    const wwVisualGameId = randomUUID();
    const wwEpoch = randomUUID();
    const { replayWerewolf, werewolfActionPlans } = await import("@influence/engine/werewolf");
    const fullWwFixture = await completedWerewolfResultsFixture("saved", wwVisualGameId, 2);
    let wwPrefix = fullWwFixture.slice(0, 1);
    let wolfActorId: string | undefined;
    for (let len = 1; len <= fullWwFixture.length; len += 1) {
      const candidate = fullWwFixture.slice(0, len);
      const state = replayWerewolf(candidate);
      const attackPlan = werewolfActionPlans(state).find(
        (p) => p.request.action === "attack" || p.request.action === "pack_propose",
      );
      if (attackPlan) {
        wwPrefix = candidate;
        wolfActorId = attackPlan.request.actorId;
        break;
      }
    }
    expect(wolfActorId).toBeDefined();

    await db.insert(schema.games).values({
      id: wwVisualGameId,
      slug: `ww-vis-${wwVisualGameId}`,
      gameKind: "werewolf",
      status: "in_progress",
      config: JSON.stringify({
        visualMode: true,
        visualFailurePolicy: "require_visuals",
      }),
    });
    await db
      .insert(schema.werewolfEvents)
      .values(wwPrefix.map((ev) => ({ gameId: wwVisualGameId, sequence: ev.sequence, event: ev })));
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId: wwVisualGameId,
      ownerEpoch: wwEpoch,
      processId: "ww-vis-worker",
      status: "active",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await pauseWerewolfForVisuals(
      db,
      new WerewolfVisualBlocked(
        wwVisualGameId,
        wwEpoch,
        wwPrefix.at(-1)!.sequence,
        { kind: "form", playerId: wolfActorId! },
        "Wolf form needed",
      ),
      new AbortController().signal,
    );
    // Switch policy to best_effort so operator can resume directly
    await db
      .update(schema.games)
      .set({
        config: JSON.stringify({
          ...JSON.parse(
            (await db.select().from(schema.games).where(eq(schema.games.id, wwVisualGameId)))[0]!
              .config,
          ),
          visualFailurePolicy: "best_effort",
        }),
      })
      .where(eq(schema.games.id, wwVisualGameId));

    await resumeVisualGame(db, wwVisualGameId, "op-1");
    expect(sent).toHaveLength(2);
    expect(sent.map((m) => m.body.phase)).toEqual(["pre_commit", "committed"]);
    expect(sent[1]!.body.gameId).toBe(wwVisualGameId);

    // Direct call validation on non-paused game throws without committing
    sent.length = 0;
    await expect(resumeWerewolfVisualGame(db, wwVisualGameId, "op-1")).rejects.toThrow(
      "not paused",
    );
  });

  test("#7: claimDiscordRoleWork chains bounded 2..900s SQS wakeups for >900s backoffs and active leases without polling when empty", async () => {
    const db = await setupTestDB();
    const guildId = "1521921716224393436";
    process.env.HOUSE_DISCORD_ROLE_SYNC_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-discord-prod-role-sync";

    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `role-${sent.length}` };
      },
    });

    // Empty table -> 0 SQS follow-ups (0-ACU Aurora sleep preserved)
    expect(await claimDiscordRoleWork(db, guildId)).toBeNull();
    expect(sent).toHaveLength(0);

    await db.insert(schema.users).values({ id: "u-role-backoff", displayName: "Role User" });
    const [conn] = await db
      .insert(schema.discordConnections)
      .values({
        userId: "u-role-backoff",
        discordId: "2521921716224393437",
        username: "roleuser",
        guildId,
        revision: 2,
        deliveredRevision: 1,
        nextAttemptAt: new Date(Date.now() + 2_400_000), // 40m > 900s SQS ceiling
      })
      .returning();

    // >900s future backoff -> clamps follow-up to 900s
    expect(await claimDiscordRoleWork(db, guildId)).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      delaySeconds: 900,
      body: {
        schema: "house.discord-role-sync.v1",
        targetId: "u-role-backoff",
      },
    });

    // Active processing lease -> schedules follow-up right past leaseUntil (+1s)
    sent.length = 0;
    await db
      .update(schema.discordConnections)
      .set({
        nextAttemptAt: new Date(Date.now() - 1_000),
        lease: randomUUID(),
        leaseUntil: new Date(Date.now() + 65_000),
      })
      .where(eq(schema.discordConnections.id, conn!.id));

    expect(await claimDiscordRoleWork(db, guildId)).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.delaySeconds).toBeGreaterThanOrEqual(64);
    expect(sent[0]!.delaySeconds).toBeLessThanOrEqual(68);

    // Synced row -> 0 follow-ups
    sent.length = 0;
    await db
      .update(schema.discordConnections)
      .set({
        deliveredRevision: 2,
        lease: null,
        leaseUntil: null,
      })
      .where(eq(schema.discordConnections.id, conn!.id));
    expect(await claimDiscordRoleWork(db, guildId)).toBeNull();
    expect(sent).toHaveLength(0);
  });

  test("#14: in-flight SIGTERM with retry budget remaining preserves attempt/reservation without inflating budgetUsd and completes on attempt 2", async () => {
    const { completedWerewolfResultsFixture } = await import(
      "@influence/engine/fixtures/werewolf-results"
    );
    const uploadDir = await mkdtemp(join(tmpdir(), "audio-abort-"));
    const oldBackend = process.env.INFLUENCE_STORAGE_BACKEND;
    const oldDir = process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    process.env.INFLUENCE_LOCAL_UPLOAD_DIR = uploadDir;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";

    const sentSqs: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sentSqs.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `aud-requeue-${sentSqs.length}` };
      },
    });

    try {
      const db = await setupTestDB();
      const gameId = randomUUID();
      const ownerEpoch = randomUUID();
      const events = await completedWerewolfResultsFixture("saved", gameId, 2);

      await db.insert(schema.games).values({
        id: gameId,
        slug: `aud-abort-${gameId}`,
        gameKind: "werewolf",
        status: "in_progress",
        startedAt: new Date().toISOString(),
        config: JSON.stringify({ audioMode: true }),
      });
      await db
        .insert(schema.werewolfEvents)
        .values(events.map((event) => ({ gameId, sequence: event.sequence, event })));
      await db.insert(schema.gameRunOwners).values({
        id: randomUUID(),
        gameId,
        ownerEpoch,
        processId: "audio-abort-test",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      await freezeLiveAudio(db, gameId);

      // Populate clips onto the live track by letting ensureLiveAudio queue them, then aborting ensureLiveAudio's wait
      const { ensureLiveAudio } = await import("../services/audio-live.js");
      const queueAbort = new AbortController();
      setTimeout(() => queueAbort.abort(new Error("stop_wait")), 80);
      await ensureLiveAudio(db, gameId, ownerEpoch, queueAbort.signal).catch(() => {});
      await flushPendingCloudDispatches();
      sentSqs.length = 0;

      const [queuedTrack] = await db
        .select()
        .from(schema.gameAudioTracks)
        .where(eq(schema.gameAudioTracks.gameId, gameId));
      expect(queuedTrack?.status).toBe("queued");
      const initialBudgetUsd = queuedTrack!.budgetUsd;

      const orderedClipsBefore = await db
        .select()
        .from(schema.gameAudioClips)
        .where(eq(schema.gameAudioClips.trackId, queuedTrack!.id))
        .orderBy(asc(schema.gameAudioClips.id));
      expect(orderedClipsBefore.length).toBeGreaterThan(0);
      const firstClipRecipe = await readJson(orderedClipsBefore[0]!.recipe);
      const firstClipCharacters = audioCharacters(firstClipRecipe.synthesisText);

      // Run synthesis and trigger SIGTERM abort mid-provider call on attempt 1
      const synthesisAbort = new AbortController();
      const claimedOnAbort = await runAudioTrack(
        db,
        async (_recipe, signal) => {
          synthesisAbort.abort(new DOMException("Terminated by SIGTERM", "AbortError"));
          signal?.throwIfAborted();
          throw new Error("unreachable");
        },
        synthesisAbort.signal,
        queuedTrack!.id,
      );
      await flushPendingCloudDispatches();
      expect(claimedOnAbort).toBe(false);

      const [afterAbort] = await db
        .select()
        .from(schema.gameAudioTracks)
        .where(eq(schema.gameAudioTracks.id, queuedTrack!.id));
      expect(afterAbort?.status).toBe("queued");
      expect(afterAbort?.leaseId).toBeNull();
      expect(afterAbort?.leaseExpiresAt).toBeNull();
      expect(afterAbort?.error).toBeNull();
      expect(afterAbort?.reservedCharacters).toBe(firstClipCharacters);
      expect(afterAbort?.budgetUsd).toBe(initialBudgetUsd);

      const clipsAfterAbort = await db
        .select()
        .from(schema.gameAudioClips)
        .where(eq(schema.gameAudioClips.trackId, queuedTrack!.id))
        .orderBy(asc(schema.gameAudioClips.id));
      expect(clipsAfterAbort.every((clip) => clip.status === "pending" && clip.error === null)).toBe(
        true,
      );
      expect(clipsAfterAbort[0]?.attempts).toBe(1);
      expect(clipsAfterAbort.slice(1).every((clip) => clip.attempts === 0)).toBe(true);

      const attemptsAfterAbort = await db
        .select()
        .from(schema.gameAudioAttempts)
        .where(eq(schema.gameAudioAttempts.clipId, orderedClipsBefore[0]!.id));
      expect(attemptsAfterAbort).toHaveLength(1);
      expect(attemptsAfterAbort[0]?.status).toBe("failed");
      expect(attemptsAfterAbort[0]?.billableCharacters).toBe(firstClipCharacters);
      expect(await readJson(attemptsAfterAbort[0]!.evidence!)).toMatchObject({
        aborted: true,
        dispatched: true,
      });

      expect(sentSqs).toEqual([
        {
          delaySeconds: 5,
          body: expect.objectContaining({
            schema: "house.async-job.v1",
            kind: "audio_track",
            targetId: queuedTrack!.id,
          }),
        },
      ]);

      // Replacement worker claims the queued track cleanly and completes the first clip on attempt 2
      const resumed = await runAudioTrack(
        db,
        async (recipe) => ({
          bytes: new TextEncoder().encode(`mp3:${recipe.synthesisText}`),
          durationMs: 850,
          evidence: { ok: true },
        }),
        undefined,
        queuedTrack!.id,
      );
      expect(resumed).toBe(true);

      const [readyTrack] = await db
        .select()
        .from(schema.gameAudioTracks)
        .where(eq(schema.gameAudioTracks.id, queuedTrack!.id));
      expect(readyTrack?.status).toBe("ready");
      expect(readyTrack?.budgetUsd).toBe(initialBudgetUsd);

      const [firstClipDone] = await db
        .select()
        .from(schema.gameAudioClips)
        .where(eq(schema.gameAudioClips.id, orderedClipsBefore[0]!.id));
      expect(firstClipDone?.status).toBe("ready");
      expect(firstClipDone?.attempts).toBe(2);
    } finally {
      if (oldBackend === undefined) delete process.env.INFLUENCE_STORAGE_BACKEND;
      else process.env.INFLUENCE_STORAGE_BACKEND = oldBackend;
      if (oldDir === undefined) delete process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
      else process.env.INFLUENCE_LOCAL_UPLOAD_DIR = oldDir;
      await rm(uploadDir, { recursive: true, force: true });
    }
  });

  test("#14b: repeated in-flight SIGTERMs exhaust the 3-attempt cap without a 4th paid call or budgetUsd inflation", async () => {
    const { HOUSE_VOICE, assignPlayerVoice } = await import("@influence/engine/voice-catalog");
    const uploadDir = await mkdtemp(join(tmpdir(), "audio-abort-exhaust-"));
    const oldBackend = process.env.INFLUENCE_STORAGE_BACKEND;
    const oldDir = process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    process.env.INFLUENCE_LOCAL_UPLOAD_DIR = uploadDir;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";

    const sentSqs: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sentSqs.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `aud-exhaust-${sentSqs.length}` };
      },
    });

    try {
      const db = await setupTestDB();
      const gameId = randomUUID();
      await db.insert(schema.games).values({
        id: gameId,
        slug: `aud-exhaust-${gameId}`,
        gameKind: "werewolf",
        status: "completed",
        config: JSON.stringify({ visibility: "public" }),
      });

      const voices = { house: HOUSE_VOICE, player: assignPlayerVoice("agent", "female", "ara") };
      const line: AudioSourceManifest["lines"][number] = {
        momentId: "speech-1",
        speakerId: "player",
        text: "Watch the door tonight.",
        synthesisText: "<soft>Watch the door tonight.</soft>",
        context: "speech",
        eventSequence: 4,
        audiences: ["mystery", "omniscient"],
      };
      const source: AudioSourceManifest = {
        version: 1,
        gameId,
        throughEventSequence: 4,
        lines: [line],
      };
      const recipe = audioRecipe(line, voices.player);
      const characters = audioCharacters(recipe.synthesisText);
      const initialBudgetUsd = audioEstimateUsd(characters * 3);

      const [track] = await db
        .insert(schema.gameAudioTracks)
        .values({
          gameId,
          mode: "backfill",
          voices: await storeJson(voices),
          manifest: await storeJson(source),
          budgetUsd: initialBudgetUsd,
          throughEventSequence: 4,
        })
        .returning();
      const [clip] = await db
        .insert(schema.gameAudioClips)
        .values({
          trackId: track!.id,
          momentId: line.momentId,
          sourceHash: audioSourceHash(line),
          recipeHash: sha256StableJson(recipe),
          recipe: await storeJson(recipe),
        })
        .returning();

      let providerCalls = 0;
      for (let run = 1; run <= 3; run += 1) {
        const abortController = new AbortController();
        const result = await runAudioTrack(
          db,
          async (_recipe, signal) => {
            providerCalls += 1;
            abortController.abort(new DOMException("Terminated by SIGTERM", "AbortError"));
            signal?.throwIfAborted();
            throw new Error("unreachable");
          },
          abortController.signal,
          track!.id,
        );
        await flushPendingCloudDispatches();

        const [trackState] = await db
          .select()
          .from(schema.gameAudioTracks)
          .where(eq(schema.gameAudioTracks.id, track!.id));
        const [clipState] = await db
          .select()
          .from(schema.gameAudioClips)
          .where(eq(schema.gameAudioClips.id, clip!.id));

        expect(trackState?.budgetUsd).toBe(initialBudgetUsd);
        expect(trackState?.reservedCharacters).toBe(characters * run);
        expect(clipState?.attempts).toBe(run);

        if (run < 3) {
          expect(result).toBe(false);
          expect(trackState?.status).toBe("queued");
          expect(clipState?.status).toBe("pending");
        } else {
          expect(result).toBe(true);
          expect(trackState?.status).toBe("failed");
          expect(trackState?.error).toBe("Audio clip exhausted its attempts");
          expect(clipState?.status).toBe("failed");
          expect(clipState?.error).toBe("Audio clip exhausted its attempts");
        }
      }

      expect(providerCalls).toBe(3);
      // Only attempts 1 and 2 scheduled automatic re-queue wakeups; attempt 3 failed closed
      expect(sentSqs).toHaveLength(2);

      // A 4th worker invocation cannot claim the failed track or dispatch a 4th paid call
      const fourthResult = await runAudioTrack(
        db,
        async (r) => {
          providerCalls += 1;
          return {
            bytes: new TextEncoder().encode(`mp3:${r.synthesisText}`),
            durationMs: 700,
            evidence: { ok: true },
          };
        },
        undefined,
        track!.id,
      );
      expect(fourthResult).toBe(false);
      expect(providerCalls).toBe(3);
    } finally {
      if (oldBackend === undefined) delete process.env.INFLUENCE_STORAGE_BACKEND;
      else process.env.INFLUENCE_STORAGE_BACKEND = oldBackend;
      if (oldDir === undefined) delete process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
      else process.env.INFLUENCE_LOCAL_UPLOAD_DIR = oldDir;
      await rm(uploadDir, { recursive: true, force: true });
    }
  });

  test("#14c: pre-dispatch SIGTERM refunds reservedCharacters and leaves clip.attempts unchanged with track queued", async () => {
    const { HOUSE_VOICE, assignPlayerVoice } = await import("@influence/engine/voice-catalog");
    const uploadDir = await mkdtemp(join(tmpdir(), "audio-abort-predispatch-"));
    const oldBackend = process.env.INFLUENCE_STORAGE_BACKEND;
    const oldDir = process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    process.env.INFLUENCE_LOCAL_UPLOAD_DIR = uploadDir;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";

    const sentSqs: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sentSqs.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `aud-predispatch-${sentSqs.length}` };
      },
    });

    try {
      const db = await setupTestDB();
      const gameId = randomUUID();
      await db.insert(schema.games).values({
        id: gameId,
        slug: `aud-predispatch-${gameId}`,
        gameKind: "werewolf",
        status: "completed",
        config: JSON.stringify({ visibility: "public" }),
      });

      const voices = { house: HOUSE_VOICE, player: assignPlayerVoice("agent", "female", "ara") };
      const line: AudioSourceManifest["lines"][number] = {
        momentId: "speech-predispatch",
        speakerId: "player",
        text: "Hold your vote until dusk.",
        synthesisText: "<soft>Hold your vote until dusk.</soft>",
        context: "speech",
        eventSequence: 6,
        audiences: ["mystery", "omniscient"],
      };
      const source: AudioSourceManifest = {
        version: 1,
        gameId,
        throughEventSequence: 6,
        lines: [line],
      };
      const recipe = audioRecipe(line, voices.player);
      const characters = audioCharacters(recipe.synthesisText);
      const initialBudgetUsd = audioEstimateUsd(characters * 3);

      const [track] = await db
        .insert(schema.gameAudioTracks)
        .values({
          gameId,
          mode: "backfill",
          voices: await storeJson(voices),
          manifest: await storeJson(source),
          budgetUsd: initialBudgetUsd,
          throughEventSequence: 6,
        })
        .returning();
      const [clip] = await db
        .insert(schema.gameAudioClips)
        .values({
          trackId: track!.id,
          momentId: line.momentId,
          sourceHash: audioSourceHash(line),
          recipeHash: sha256StableJson(recipe),
          recipe: await storeJson(recipe),
        })
        .returning();

      // Intercept right after the 2nd transaction (attempt reservation commit) to abort before provider() is invoked
      const preDispatchAbort = new AbortController();
      let txCount = 0;
      let observedReservedMidFlight = -1;
      const proxiedDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async (...args: unknown[]) => {
              txCount += 1;
              const currentTx = txCount;
              const out = await (Reflect.apply(target.transaction, target, args) as Promise<unknown>);
              if (currentTx === 2) {
                const [midTrack] = await target
                  .select()
                  .from(schema.gameAudioTracks)
                  .where(eq(schema.gameAudioTracks.id, track!.id));
                observedReservedMidFlight = midTrack!.reservedCharacters;
                preDispatchAbort.abort(new DOMException("Terminated by SIGTERM", "AbortError"));
              }
              return out;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

      let providerCalls = 0;
      const outcome = await runAudioTrack(
        proxiedDb,
        async () => {
          providerCalls += 1;
          throw new Error("provider() must not be called on pre-dispatch abort");
        },
        preDispatchAbort.signal,
        track!.id,
      );
      await flushPendingCloudDispatches();

      expect(outcome).toBe(false);
      expect(providerCalls).toBe(0);
      expect(observedReservedMidFlight).toBe(characters);

      const [afterAbortTrack] = await db
        .select()
        .from(schema.gameAudioTracks)
        .where(eq(schema.gameAudioTracks.id, track!.id));
      expect(afterAbortTrack?.status).toBe("queued");
      expect(afterAbortTrack?.reservedCharacters).toBe(0);
      expect(afterAbortTrack?.budgetUsd).toBe(initialBudgetUsd);
      expect(afterAbortTrack?.leaseId).toBeNull();
      expect(afterAbortTrack?.error).toBeNull();

      const [afterAbortClip] = await db
        .select()
        .from(schema.gameAudioClips)
        .where(eq(schema.gameAudioClips.id, clip!.id));
      expect(afterAbortClip?.status).toBe("pending");
      expect(afterAbortClip?.attempts).toBe(0);
      expect(afterAbortClip?.error).toBeNull();

      const [attemptRow] = await db
        .select()
        .from(schema.gameAudioAttempts)
        .where(eq(schema.gameAudioAttempts.clipId, clip!.id));
      expect(attemptRow?.status).toBe("failed");
      expect(attemptRow?.billableCharacters).toBe(0);
      expect(await readJson(attemptRow!.evidence!)).toMatchObject({
        aborted: true,
        dispatched: false,
      });
      expect(sentSqs).toHaveLength(1);
      expect(sentSqs[0]).toMatchObject({
        delaySeconds: 5,
        body: {
          schema: "house.async-job.v1",
          kind: "audio_track",
          targetId: track!.id,
        },
      });
    } finally {
      if (oldBackend === undefined) delete process.env.INFLUENCE_STORAGE_BACKEND;
      else process.env.INFLUENCE_STORAGE_BACKEND = oldBackend;
      if (oldDir === undefined) delete process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
      else process.env.INFLUENCE_LOCAL_UPLOAD_DIR = oldDir;
      await rm(uploadDir, { recursive: true, force: true });
    }
  });

  test("#13 & #19: adopted progressed games trigger WS catch-up reconnect; completion survives WS drain errors, uses Discord announcement queue, and flushes outboxes", async () => {
    const db = await setupTestDB();
    const channelId = "1521921716224393437";
    process.env.DISCORD_ANNOUNCEMENT_CHANNEL_ID = channelId;
    process.env.HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-discord-prod-announcements";
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-prod";

    const disconnectedGames: string[] = [];
    let wsFlushed = 0;
    setSingleGameCloudWsHooksForTests({
      async disconnectCloudGameSockets(gid) {
        disconnectedGames.push(gid);
      },
      async flushPendingCloudWsPushes() {
        wsFlushed += 1;
      },
    });

    // Broken cloud WS transport during post-completion drain must NOT crash runSingleGameWorker
    setCloudWsTransportForTests({
      async bindConnection() {},
      async deleteConnection() {},
      async listConnections() {
        return ["broken-conn-1"];
      },
      async postToConnection() {
        throw new Error("500 API Gateway WS failure");
      },
      async closeSocket() {
        throw new Error("500 DeleteConnection failure");
      },
    });

    const sentSqs: Array<{ queueUrl: string; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        sentSqs.push({
          queueUrl: input.queueUrl,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `comp-${sentSqs.length}` };
      },
    });

    const { startWerewolf, werewolfConfig } = await import("@influence/engine/werewolf");
    const cast = Array.from({ length: 6 }, (_, idx) => ({
      id: `ad-${idx}`,
      name: `Player ${idx}`,
      personality: "Calm",
      backstory: "",
      strategy: "Observe",
      avatarUrl: null,
    }));

    // Brand-new game (sequence 1, zero prior owners) -> does NOT kick connected sockets
    const freshGameId = randomUUID();
    const freshOpening = startWerewolf(freshGameId, cast, werewolfConfig("one_wolf"), "fresh-seed");
    await db.insert(schema.games).values({
      id: freshGameId,
      slug: `fresh-${freshGameId}`,
      gameKind: "werewolf",
      status: "in_progress",
      config: JSON.stringify({ visibility: "public" }),
    });
    await db.insert(schema.werewolfEvents).values({
      gameId: freshGameId,
      sequence: freshOpening.sequence,
      event: freshOpening,
    });

    await runSingleGameWorker(freshGameId, {
      db,
      start: async (startDb, gid, epoch) => {
        await startDb
          .update(schema.games)
          .set({ status: "completed", endedAt: new Date().toISOString() })
          .where(eq(schema.games.id, gid));
        if (epoch) {
          await startDb
            .update(schema.gameRunOwners)
            .set({ status: "closed", closedAt: new Date().toISOString() })
            .where(eq(schema.gameRunOwners.ownerEpoch, epoch));
        }
        return {};
      },
    });
    expect(disconnectedGames).toEqual([]);

    // Adopted progressed game (prior expired owner) -> disconnects cloud WS sockets for catch-up,
    // survives broken post-completion WS push, enqueues finish announcement to Discord queue + flushes dispatches!
    sentSqs.length = 0;
    wsFlushed = 0;
    const adoptedGameId = randomUUID();
    const adoptedOpening = startWerewolf(
      adoptedGameId,
      cast,
      werewolfConfig("one_wolf"),
      "adopted-seed",
    );
    await db.insert(schema.games).values({
      id: adoptedGameId,
      slug: `adopted-${adoptedGameId}`,
      gameKind: "werewolf",
      status: "in_progress",
      config: JSON.stringify({ visibility: "public" }),
    });
    await db.insert(schema.werewolfEvents).values({
      gameId: adoptedGameId,
      sequence: adoptedOpening.sequence,
      event: adoptedOpening,
    });
    await db.insert(schema.gameRunOwners).values({
      id: randomUUID(),
      gameId: adoptedGameId,
      ownerEpoch: randomUUID(),
      processId: "previous-fargate-task",
      status: "expired",
      expiresAt: new Date(Date.now() - 10_000).toISOString(),
      closedAt: new Date(Date.now() - 10_000).toISOString(),
    });

    const adoptedOutcome = await runSingleGameWorker(adoptedGameId, {
      db,
      start: async (startDb, gid, epoch) => {
        // Trigger an in-flight fire-and-forget dispatch to prove finally flushes before returning
        fireAndForgetAsyncJob("provider_evidence_outbox", "sweep");
        await startDb
          .update(schema.games)
          .set({ status: "completed", endedAt: new Date().toISOString() })
          .where(eq(schema.games.id, gid));
        if (epoch) {
          await startDb
            .update(schema.gameRunOwners)
            .set({ status: "closed", closedAt: new Date().toISOString() })
            .where(eq(schema.gameRunOwners.ownerEpoch, epoch));
        }
        return {};
      },
    });

    expect(adoptedOutcome).toEqual({
      gameId: adoptedGameId,
      finalStatus: "completed",
      providerRetryReadyAt: null,
    });
    expect(disconnectedGames).toEqual([adoptedGameId]);
    expect(wsFlushed).toBe(1);

    // Must use HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL (NOT AsyncJobsQueue discord_announcement no-op!)
    expect(
      sentSqs.some(
        (m) =>
          m.queueUrl === process.env.HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL
          && m.body.schema === "house.discord-announcement.v1"
          && m.body.gameId === adoptedGameId
          && m.body.kind === "finish",
      ),
    ).toBe(true);
    expect(
      sentSqs.some((m) => m.body.kind === "discord_announcement"),
    ).toBe(false);
    expect(
      sentSqs.some(
        (m) => m.body.kind === "house_cut" && m.body.targetId === adoptedGameId,
      ),
    ).toBe(true);
    expect(
      sentSqs.some((m) => m.body.kind === "provider_evidence_outbox"),
    ).toBe(true);
  });

  test("#20: Discord gateway deliverAnnouncement deletes SQS wakeup when 429 or 4xx is acknowledged and retains when unacknowledged", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "discord-gw-sqs-"));
    const awsBin = join(tempDir, "aws");
    const sqsLogFile = join(tempDir, "sqs-events.jsonl");
    const harnessFile = join(tempDir, "gateway-sqs-harness.ts");
    const gatewayPath = join(import.meta.dir, "../discord/conversation/gateway.ts");
    const sandboxPath = join(import.meta.dir, "../discord/conversation/sandbox.ts");

    await writeFile(
      awsBin,
      `#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const sub = args[1];
const stateFlag = process.env.FAKE_SQS_RECEIVED_FLAG!;
const logFile = process.env.FAKE_SQS_LOG_FILE!;
if (sub === "receive-message") {
  if (!existsSync(stateFlag)) {
    writeFileSync(stateFlag, "1");
    appendFileSync(logFile, JSON.stringify({ op: "receive" }) + "\\n");
    console.log(JSON.stringify({ Messages: [{ ReceiptHandle: "rh-test-1" }] }));
  } else {
    await Bun.sleep(200);
    console.log(JSON.stringify({}));
  }
} else if (sub === "delete-message") {
  const idx = args.indexOf("--receipt-handle");
  appendFileSync(logFile, JSON.stringify({ op: "delete", receiptHandle: args[idx + 1] }) + "\\n");
  console.log("{}");
}
`,
      "utf8",
    );
    await chmod(awsBin, 0o755);

    await writeFile(
      harnessFile,
      `import { existsSync } from "node:fs";
import { mock } from "bun:test";
const scenario = process.argv[2]!;
const guild = "1521921716224393436";
const channelId = "1521921716224393437";
const botId = "1521921716224393438";
const roleId = "1521921716224393440";
const origin = "https://thehouse.game";
const job = {
  id: "job-sqs-1",
  lease: "lease-sqs-1",
  channelId,
  kind: "start",
  facts: { gameKind: "influence", season: "Season 1" },
  url: origin + "/games/copper-fox",
};

Object.assign(process.env, {
  DISCORD_HOUSE_GUILD_ID: guild,
  DISCORD_AGENT_ROOM_ID: channelId,
  DISCORD_ANNOUNCEMENT_CHANNEL_ID: channelId,
  DISCORD_ROLE_USER_ID: roleId,
  DISCORD_BOT_TOKEN: "test-bot-token",
  DISCORD_CONTROLLER_TOKEN: "test-controller-token",
  HOUSE_API_URL: origin,
  HOUSE_CODEX_IMAGE: "test-codex",
  HOUSE_CODEX_MODEL: "test-model",
  HOUSE_INFERENCE_LOCAL_TOKEN: "test-inference-token",
  HOUSE_DISCORD_STATE_DB: ":memory:",
  HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL: "https://sqs.us-west-1.amazonaws.com/978355607658/house-discord-prod-announcements",
});

class FixtureGateway extends EventTarget {
  static OPEN = 1;
  readyState = FixtureGateway.OPEN;
  constructor() {
    super();
    queueMicrotask(() =>
      this.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            op: 0,
            t: "READY",
            d: { user: { id: botId }, session_id: "s1", resume_gateway_url: "wss://gateway.discord.gg" },
          }),
        }),
      ),
    );
  }
  send() {}
  close() {}
}
globalThis.WebSocket = FixtureGateway as unknown as typeof WebSocket;

mock.module(${JSON.stringify(sandboxPath)}, () => ({
  async runCodex() {
    return {
      messages: ["Season 1 Influence is underway."],
      imageRefs: [],
      spoiler: { action: "none", game: "" },
      subject: { kind: "none", id: "" },
    };
  },
}));

let sqsClaimed = false;
const completedReceipts: unknown[] = [];
const { promise: done, resolve: finish } = Promise.withResolvers<void>();

globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
  const url = new URL(String(input));
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  if (url.origin === origin) {
    const action = url.pathname.split("/").at(-1);
    if (action === "announcement-claim") {
      if (!existsSync(process.env.FAKE_SQS_RECEIVED_FLAG!)) {
        throw new Error("READY must not call announcement-claim when HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL is configured");
      }
      if (!sqsClaimed) {
        sqsClaimed = true;
        return Response.json({ job });
      }
      setTimeout(finish, 120);
      return Response.json({ job: null });
    }
    if (action === "announcement-begin") {
      return Response.json({ authorized: true, nonce: "nonce-sqs-1" });
    }
    if (action === "announcement-complete") {
      completedReceipts.push(body);
      if (scenario === "unacknowledged-429") {
        setTimeout(finish, 150);
        return new Response("upstream error", { status: 503 });
      }
      return Response.json({ ok: true });
    }
  }
  if (url.origin === "https://discord.com") {
    if (url.pathname === "/api/v10/channels/" + channelId) {
      return Response.json({ id: channelId, guild_id: guild, type: 0 });
    }
    if (url.pathname === "/api/v10/channels/" + channelId + "/messages") {
      if (scenario === "acknowledged-429" || scenario === "unacknowledged-429") {
        return new Response(null, { status: 429, headers: { "retry-after": "30" } });
      }
      if (scenario === "acknowledged-403") {
        return new Response(JSON.stringify({ code: 50013 }), { status: 403 });
      }
    }
  }
  throw new Error("Unexpected fetch: " + url.href);
}) as typeof fetch;

await import(${JSON.stringify(gatewayPath)});
const safety = setTimeout(() => { throw new Error("Timed out waiting for SQS announcement cycle"); }, 5000);
await done;
clearTimeout(safety);
console.log(JSON.stringify({ completedReceipts }));
process.exit(0);
`,
      "utf8",
    );

    const runScenario = async (scenario: string) => {
      const flagFile = join(tempDir, `flag-${scenario}`);
      const scenarioLog = `${sqsLogFile}.${scenario}`;
      await writeFile(scenarioLog, "", "utf8");
      const proc = Bun.spawn([process.execPath, harnessFile, scenario], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          PATH: `${tempDir}:${process.env.PATH ?? ""}`,
          FAKE_SQS_RECEIVED_FLAG: flagFile,
          FAKE_SQS_LOG_FILE: scenarioLog,
        },
      });
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if (code !== 0) {
        throw new Error(`Gateway scenario ${scenario} failed (${code}): ${stdout}\n${stderr}`);
      }
      const sqsOps = (await Bun.file(scenarioLog).text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { op: string; receiptHandle?: string });
      const parsedOut = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
        completedReceipts: Array<Record<string, unknown>>;
      };
      return { sqsOps, completedReceipts: parsedOut.completedReceipts };
    };

    try {
      const ack429 = await runScenario("acknowledged-429");
      expect(ack429.completedReceipts).toEqual([
        {
          id: "job-sqs-1",
          lease: "lease-sqs-1",
          channelId: "1521921716224393437",
          outcome: "rate_limited",
          retryAfterSeconds: 30,
        },
      ]);
      expect(ack429.sqsOps).toEqual([
        { op: "receive" },
        { op: "delete", receiptHandle: "rh-test-1" },
      ]);

      const ack403 = await runScenario("acknowledged-403");
      expect(ack403.completedReceipts).toEqual([
        {
          id: "job-sqs-1",
          lease: "lease-sqs-1",
          channelId: "1521921716224393437",
          outcome: "failed",
        },
      ]);
      expect(ack403.sqsOps).toEqual([
        { op: "receive" },
        { op: "delete", receiptHandle: "rh-test-1" },
      ]);

      const unack429 = await runScenario("unacknowledged-429");
      expect(unack429.completedReceipts).toHaveLength(1);
      expect(unack429.sqsOps).toEqual([{ op: "receive" }]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("Lambda audio_track offloads claimable backfills and terminal batches to Fargate while keeping zero-DB batch polling and active live tracks off Fargate", async () => {
    const db = await setupTestDB();
    const gameLaunchQueueUrl = "https://sqs.us-west-1.amazonaws.com/978355607658/house-game-launch-staging";
    const asyncJobsQueueUrl = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = gameLaunchQueueUrl;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = asyncJobsQueueUrl;

    const sent: Array<{ queueUrl: string; delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          queueUrl: input.queueUrl,
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `aud-fargate-${sent.length}` };
      },
    });

    const uploadDir = await mkdtemp(join(tmpdir(), "audio-fargate-offload-"));
    const oldBackend = process.env.INFLUENCE_STORAGE_BACKEND;
    const oldDir = process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    process.env.INFLUENCE_LOCAL_UPLOAD_DIR = uploadDir;

    try {
      const voices = await storeJson({});

      // 1) Claimable backfill track -> Lambda dispatches house.fargate-job.v1 to game-launch queue
      const backfillGameId = randomUUID();
      const backfillTrackId = randomUUID();
      await db.insert(schema.games).values({
        id: backfillGameId,
        slug: `bf-${backfillGameId.slice(0, 8)}`,
        gameKind: "influence",
        status: "completed",
        config: "{}",
      });
      await db.insert(schema.gameAudioTracks).values({
        id: backfillTrackId,
        gameId: backfillGameId,
        mode: "backfill",
        status: "queued",
        active: false,
        budgetUsd: 5,
        voices,
      });

      const offloadRes = await executeAsyncJob(
        db,
        { schema: "house.async-job.v1", kind: "audio_track", targetId: backfillTrackId },
        { runtime: "lambda" },
      );
      expect(offloadRes).toEqual({
        kind: "audio_track",
        targetId: backfillTrackId,
        status: "dispatched_to_fargate",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        queueUrl: gameLaunchQueueUrl,
        delaySeconds: 0,
        body: {
          schema: "house.fargate-job.v1",
          jobKind: "audio_track",
          targetId: backfillTrackId,
        },
      });
      sent.length = 0;

      // 2) Active running lease on backfill -> Lambda does NOT spawn duplicate Fargate task; schedules post-lease async check
      await db.update(schema.gameAudioTracks).set({
        status: "running",
        leaseId: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 120_000),
      }).where(eq(schema.gameAudioTracks.id, backfillTrackId));

      const leasedRes = await executeAsyncJob(
        db,
        { schema: "house.async-job.v1", kind: "audio_track", targetId: backfillTrackId },
        { runtime: "lambda" },
      );
      expect(leasedRes.status).toBe("idle");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.queueUrl).toBe(asyncJobsQueueUrl);
      expect(sent[0]?.body.kind).toBe("audio_track");
      expect(sent[0]?.delaySeconds).toBeGreaterThanOrEqual(115);
      await db.update(schema.gameAudioTracks).set({
        status: "ready",
        active: true,
        leaseId: null,
        leaseExpiresAt: null,
      }).where(eq(schema.gameAudioTracks.id, backfillTrackId));
      sent.length = 0;

      // 3) Live track for an in-progress game with an active gameRunOwners lease stays owned by run-single-game
      const liveGameId = randomUUID();
      const liveTrackId = randomUUID();
      await db.insert(schema.games).values({
        id: liveGameId,
        slug: `live-${liveGameId.slice(0, 8)}`,
        gameKind: "influence",
        status: "in_progress",
        config: JSON.stringify({ audioMode: true }),
      });
      await db.insert(schema.gameRunOwners).values({
        id: randomUUID(),
        gameId: liveGameId,
        ownerEpoch: randomUUID(),
        processId: "fargate-game-1",
        status: "active",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        kernelHealth: "healthy",
      });
      await db.insert(schema.gameAudioTracks).values({
        id: liveTrackId,
        gameId: liveGameId,
        mode: "live",
        status: "queued",
        active: true,
        budgetUsd: 5,
        voices,
      });

      const ownedLiveRes = await executeAsyncJob(
        db,
        { schema: "house.async-job.v1", kind: "audio_track", targetId: liveTrackId },
        { runtime: "lambda" },
      );
      expect(ownedLiveRes.status).toBe("idle");
      expect(sent).toHaveLength(0);

      // Once that live game is suspended and retried in Studio (owner revoked), Lambda DOES offload to Fargate
      await db.update(schema.games).set({ status: "suspended" }).where(eq(schema.games.id, liveGameId));
      await db.update(schema.gameRunOwners).set({ status: "revoked" }).where(eq(schema.gameRunOwners.gameId, liveGameId));

      const suspendedLiveRes = await executeAsyncJob(
        db,
        { schema: "house.async-job.v1", kind: "audio_track", targetId: liveTrackId },
        { runtime: "lambda" },
      );
      expect(suspendedLiveRes).toEqual({
        kind: "audio_track",
        targetId: liveTrackId,
        status: "dispatched_to_fargate",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.queueUrl).toBe(gameLaunchQueueUrl);
      await db.update(schema.gameAudioTracks).set({ status: "ready" }).where(eq(schema.gameAudioTracks.id, liveTrackId));
      sent.length = 0;

      // 4) Gemini Batch: pending poll stays zero-DB on Lambda; terminal SUCCEEDED hands off to Fargate; stale job ignored
      const batchGameId = randomUUID();
      const batchTrackId = randomUUID();
      await db.insert(schema.games).values({
        id: batchGameId,
        slug: `batch-${batchGameId.slice(0, 8)}`,
        gameKind: "influence",
        status: "completed",
        config: "{}",
      });
      await db.insert(schema.gameAudioTracks).values({
        id: batchTrackId,
        gameId: batchGameId,
        mode: "backfill",
        geminiDeliveryMode: "batch",
        status: "queued",
        active: false,
        budgetUsd: 5,
        voices,
        geminiBatchState: {
          jobName: "batches/fargate-handoff-1",
          inputFileName: "files/in-1",
          state: "JOB_STATE_RUNNING",
          clipIds: [],
          attemptIdsByClipId: {},
          submittedAt: new Date().toISOString(),
          lastPolledAt: new Date().toISOString(),
          nextPollAt: new Date(Date.now() + 180_000).toISOString(),
          pollCount: 1,
        },
      });

      let pollStage: "running" | "succeeded" = "running";
      const batchClient: GeminiBatchClient = {
        async uploadJsonl() { throw new Error("unexpected upload"); },
        async createBatch() { throw new Error("unexpected create"); },
        async getBatch(jobName) {
          return pollStage === "running"
            ? { name: jobName, state: "JOB_STATE_RUNNING", raw: {} }
            : { name: jobName, state: "JOB_STATE_SUCCEEDED", outputFileName: "files/out-1", raw: {} };
        },
        async downloadFile() { throw new Error("unexpected download on Lambda"); },
      };

      const zeroDb = new Proxy({} as typeof db, {
        get() { throw new Error("Aurora must not wake during pending Gemini batch poll"); },
      });
      const pendingBatch = await executeAsyncJob(
        zeroDb,
        {
          schema: "house.async-job.v1",
          kind: "audio_track",
          targetId: batchTrackId,
          payload: { geminiBatchJobName: "batches/fargate-handoff-1", pollCount: 1 },
        },
        { runtime: "lambda", geminiBatchClient: batchClient },
      );
      expect(pendingBatch.status).toBe("batch_pending");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.queueUrl).toBe(asyncJobsQueueUrl);
      sent.length = 0;

      pollStage = "succeeded";
      const terminalBatch = await executeAsyncJob(
        db,
        {
          schema: "house.async-job.v1",
          kind: "audio_track",
          targetId: batchTrackId,
          payload: { geminiBatchJobName: "batches/fargate-handoff-1", pollCount: 2 },
        },
        { runtime: "lambda", geminiBatchClient: batchClient },
      );
      expect(terminalBatch).toEqual({
        kind: "audio_track",
        targetId: batchTrackId,
        status: "dispatched_to_fargate",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        queueUrl: gameLaunchQueueUrl,
        body: {
          schema: "house.fargate-job.v1",
          jobKind: "audio_track",
          targetId: batchTrackId,
        },
      });
      sent.length = 0;

      const staleBatch = await executeAsyncJob(
        db,
        {
          schema: "house.async-job.v1",
          kind: "audio_track",
          targetId: batchTrackId,
          payload: { geminiBatchJobName: "batches/stale-other", pollCount: 2 },
        },
        { runtime: "lambda", geminiBatchClient: batchClient },
      );
      expect(staleBatch.status).toBe("idle");
      expect(sent).toHaveLength(0);

      // 5) runFargateJobWorker requeues audio_track cleanly if aborted before DB startup finishes
      const preAborted = new AbortController();
      preAborted.abort(new Error("Terminated by SIGTERM"));
      const startupAbortOutcome = await runFargateJobWorker(
        { schema: "house.async-job.v1", kind: "audio_track", targetId: backfillTrackId },
        { db, signal: preAborted.signal },
      );
      expect(startupAbortOutcome).toEqual({
        kind: "audio_track",
        targetId: backfillTrackId,
        status: "interrupted",
        followUpScheduled: true,
        followUpDelaySeconds: 10,
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        queueUrl: asyncJobsQueueUrl,
        delaySeconds: 10,
        body: {
          schema: "house.async-job.v1",
          kind: "audio_track",
          targetId: backfillTrackId,
        },
      });
    } finally {
      if (oldBackend === undefined) delete process.env.INFLUENCE_STORAGE_BACKEND;
      else process.env.INFLUENCE_STORAGE_BACKEND = oldBackend;
      if (oldDir === undefined) delete process.env.INFLUENCE_LOCAL_UPLOAD_DIR;
      else process.env.INFLUENCE_LOCAL_UPLOAD_DIR = oldDir;
      await rm(uploadDir, { recursive: true, force: true });
    }
  });
});
