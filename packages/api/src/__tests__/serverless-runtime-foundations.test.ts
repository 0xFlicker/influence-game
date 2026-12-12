import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { eq, sql } from "drizzle-orm";
import sharp from "sharp";
import {
  isTransientDatabaseWakeError,
  resolveDatabasePoolConfig,
  schema,
  waitForDatabaseReady,
} from "../db/index.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import { signAwsV4Request } from "../lib/aws-sigv4.js";
import { sendSqsMessage } from "../lib/aws-sqs.js";
import { createEncryptedS3CheckpointStore } from "../services/authentication-identity-inventory.js";
import {
  drainCloudWakeupOutbox,
  fireAndForgetAsyncJob,
  flushPendingCloudDispatches,
  setCloudJobTransportForTests,
  setCloudWakeupOutboxStoreForTests,
  withCloudGameLaunch,
  type PersistedCloudWakeup,
} from "../services/cloud-job-dispatcher.js";
import { enqueueAgentScreening } from "../services/agent-screening-queue.js";
import {
  claimRenderJob,
  createRenderJob,
  outputTarget,
  queueRenderJob,
  renderExecutionToken,
  renderJob,
  retryRenderJob,
} from "../services/render-jobs.js";
import { setRenderObjectStorageForTests } from "../services/render-object-storage.js";
import { createRenderJobRoutes } from "../routes/render-jobs.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import { nextConversionFollowUpDelaySeconds } from "../services/campaign-conversions.js";
import { enqueueCutout } from "../services/character-cutouts.js";
import { nextCharacterCutoutDispatchDelaySeconds } from "../services/character-cutout-dispatcher.js";
import { recordContentSubmission } from "../services/agent-content-submissions.js";
import { storeFields, storeJson } from "../services/payload-storage.js";
import { retryCharacterCutout } from "../services/transparent-character-image.js";
import { publishCurrentWatchState } from "../services/game-lifecycle.js";
import {
  startSingleGameAudioWorker,
  startSingleGamePublicationPusher,
} from "../scripts/run-single-game.js";
import { freezeLiveAudio, ensureLiveAudio } from "../services/audio-live.js";
import {
  completeDiscordAnnouncement,
  enqueueDiscordAnnouncement,
} from "../services/discord-announcement-jobs.js";
import { claimDiscordAnnouncement } from "../services/discord-announcement-context.js";
import {
  consumeAnnouncementWakeup,
  shouldCheckAnnouncementsOnGatewayReconnect,
  type AnnouncementCheckOutcome,
} from "../discord/conversation/policy.js";
import { createLambdaSqsEventRoutes } from "../routes/lambda-sqs-events.js";
import {
  pushToGameWsConnections,
  setCloudWsTransportForTests,
} from "../lib/aws-dynamodb-ws.js";
import { createCloudWsRoutes } from "../routes/ws-cloud.js";
import { setupTestDB } from "./test-utils.js";

describe("Serverless runtime foundations", () => {
  test("resolveDatabasePoolConfig bounds Lambda pools and preserves default container pools", () => {
    expect(resolveDatabasePoolConfig({})).toEqual({
      max: 10,
      idleTimeoutSeconds: 0,
      connectTimeoutSeconds: 30,
    });
    expect(resolveDatabasePoolConfig({ HOUSE_RUNTIME_PLATFORM: "aws-lambda" })).toEqual({
      max: 3,
      idleTimeoutSeconds: 20,
      connectTimeoutSeconds: 30,
    });
    expect(
      resolveDatabasePoolConfig({
        HOUSE_RUNTIME_PLATFORM: "aws-lambda",
        DB_POOL_MAX: "5",
        DB_IDLE_TIMEOUT_SECONDS: "15",
        DB_CONNECT_TIMEOUT_SECONDS: "25",
      }),
    ).toEqual({
      max: 5,
      idleTimeoutSeconds: 15,
      connectTimeoutSeconds: 25,
    });
  });

  test("waitForDatabaseReady retries transient Aurora 0-ACU wake errors and fails fast on permanent SQL errors", async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const fakeDb = {
      async execute(_query: ReturnType<typeof sql>) {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error("the database system is starting up"), { code: "57P03" });
        }
        return [];
      },
    };
    await waitForDatabaseReady(fakeDb as never, {
      initialDelayMs: 100,
      maxDelayMs: 500,
      maxWaitMs: 5_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([100, 200]);

    expect(isTransientDatabaseWakeError(Object.assign(new Error("auth failed"), { code: "28P01" }))).toBe(false);
    await expect(
      waitForDatabaseReady(
        {
          async execute() {
            throw Object.assign(new Error("password authentication failed"), { code: "28P01" });
          },
        } as never,
        { maxWaitMs: 1_000, sleep: async () => {} },
      ),
    ).rejects.toThrow("password authentication failed");
  });

  test("loadSsmEnvironmentIfConfigured merges paginated SecureString chunks while stripping reserved AWS and Linode keys", async () => {
    const env: NodeJS.ProcessEnv = {
      HOUSE_SSM_ENV_PATH: "/house/app/staging",
      HOUSE_SSM_REGION: "us-west-1",
      PORT: "3001",
      EXISTING_OVERRIDE: "keep-me",
    };
    const pages = [
      {
        Parameters: [
          {
            Name: "/house/app/staging/runtime-json-1",
            Value: JSON.stringify({
              OPENAI_API_KEY: "sk-test",
              LINODE_OBJ_SECRET_KEY: "must-strip",
              AWS_ACCESS_KEY_ID: "AKIA_MUST_STRIP",
            }),
          },
        ],
        NextToken: "page-2",
      },
      {
        Parameters: [
          {
            Name: "/house/app/staging/runtime-json-0",
            Value: JSON.stringify({
              JWT_SECRET: "jwt-from-chunk-0",
              EXISTING_OVERRIDE: "from-ssm",
              PORT: "9999",
            }),
          },
          {
            Name: "/house/app/staging/DIRECT_PARAM",
            Value: "direct-val",
          },
        ],
      },
    ];
    let pageIndex = 0;
    let sawPointerProbe = false;
    const result = await loadSsmEnvironmentIfConfigured({
      env,
      resolveCredentials: async () => ({
        accessKeyId: "ASIA_ROLE",
        secretAccessKey: "secret",
        sessionToken: "token",
      }),
      fetchFn: (async (url, init) => {
        expect(String(url)).toBe("https://ssm.us-west-1.amazonaws.com/");
        expect((init?.headers as Record<string, string>).authorization).toContain(
          "Credential=ASIA_ROLE/",
        );
        const target = (init?.headers as Record<string, string>)["x-amz-target"];
        if (target === "AmazonSSM.GetParameter") {
          sawPointerProbe = true;
          expect(JSON.parse(String(init?.body ?? "{}"))).toEqual({
            Name: "/house/app/staging/active-generation",
            WithDecryption: true,
          });
          return new Response(
            JSON.stringify({ __type: "ParameterNotFound" }),
            { status: 400 },
          );
        }
        expect(target).toBe("AmazonSSM.GetParametersByPath");
        const page = pages[pageIndex++]!;
        return new Response(JSON.stringify(page), { status: 200 });
      }) as typeof fetch,
    });

    expect(sawPointerProbe).toBe(true);

    expect(result).toEqual({ loadedKeys: 3, path: "/house/app/staging" });
    expect(env.JWT_SECRET).toBe("jwt-from-chunk-0");
    expect(env.OPENAI_API_KEY).toBe("sk-test");
    expect(env.DIRECT_PARAM).toBe("direct-val");
    expect(env.EXISTING_OVERRIDE).toBe("keep-me");
    expect(env.PORT).toBe("3001");
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.LINODE_OBJ_SECRET_KEY).toBeUndefined();
  });

  test("createEncryptedS3CheckpointStore encrypts, loads, and deletes inventory checkpoints in S3 without local disk", async () => {
    const objects = new Map<string, string>();
    const fakeS3 = {
      async send(cmd: unknown) {
        if (cmd instanceof PutObjectCommand) {
          objects.set(`${cmd.input.Bucket}/${cmd.input.Key}`, Buffer.from(cmd.input.Body as Uint8Array).toString("utf8"));
          return {};
        }
        if (cmd instanceof GetObjectCommand) {
          const val = objects.get(`${cmd.input.Bucket}/${cmd.input.Key}`);
          if (val === undefined) {
            throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
          }
          return {
            Body: {
              async transformToString() {
                return val;
              },
            },
          };
        }
        if (cmd instanceof DeleteObjectCommand) {
          objects.delete(`${cmd.input.Bucket}/${cmd.input.Key}`);
          return {};
        }
        throw new Error("Unexpected S3 command");
      },
    };

    const store = createEncryptedS3CheckpointStore({
      bucket: "house-test-data",
      objectKey: "auth-inventory/checkpoint.json.enc",
      encryptionKey: "0123456789abcdef0123456789abcdef",
      client: fakeS3,
    });

    expect(await store.load()).toBeNull();
    const checkpoint = {
      version: 1 as const,
      cursor: "cursor-page-2",
      batches: 2,
      complete: false,
      counts: {
        providerIdentities: 10,
        providerOnlyIdentities: 1,
        mappedIdentities: 9,
        credentialsInserted: 9,
        activeClaimsInserted: 8,
        claimsConvertedToConflict: 0,
        conflictClaimsRetained: 0,
        nonAuthenticatableUsers: 0,
        ordinaryUsersWithoutCredential: 0,
      },
    };
    await store.save(checkpoint);
    const rawStored = objects.get("house-test-data/auth-inventory/checkpoint.json.enc")!;
    expect(rawStored).not.toContain("cursor-page-2");
    expect(await store.load()).toEqual(checkpoint);
    await store.delete();
    expect(await store.load()).toBeNull();
  });

  test("sendSqsMessage signs AmazonSQS.SendMessage and withCloudGameLaunch sends pre-commit + committed envelopes", async () => {
    const sent: Array<{ queueUrl: string; delaySeconds?: number; body: Record<string, unknown> }> = [];
    const oldQueue = process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-game-launch-staging";
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          queueUrl: input.queueUrl,
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `msg-${sent.length}` };
      },
    });

    try {
      const outcome = await withCloudGameLaunch(
        "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "game_start",
        async () => ({ ok: true as const }),
        (res) => res.ok,
      );
      expect(outcome).toEqual({ ok: true });
      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatchObject({
        delaySeconds: 3,
        body: {
          schema: "house.game-launch.v1",
          gameId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          trigger: "game_start",
          phase: "pre_commit",
        },
      });
      expect(sent[1]).toMatchObject({
        delaySeconds: 0,
        body: {
          schema: "house.game-launch.v1",
          gameId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          trigger: "game_start",
          phase: "committed",
        },
      });

      const sqsResult = await sendSqsMessage({
        queueUrl: "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging",
        body: JSON.stringify({ schema: "house.async-job.v1", kind: "house_cut", targetId: "g1" }),
        delaySeconds: 5,
        resolveCredentials: async () => ({
          accessKeyId: "ASIA_SQS",
          secretAccessKey: "secret",
        }),
        fetchFn: (async (url, init) => {
          expect(String(url)).toBe("https://sqs.us-west-1.amazonaws.com/");
          expect((init?.headers as Record<string, string>)["x-amz-target"]).toBe("AmazonSQS.SendMessage");
          return new Response(JSON.stringify({ MessageId: "sqs-msg-1" }), { status: 200 });
        }) as typeof fetch,
      });
      expect(sqsResult).toEqual({ messageId: "sqs-msg-1" });
    } finally {
      setCloudJobTransportForTests(null);
      if (oldQueue === undefined) delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
      else process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = oldQueue;
    }
  });

  test("Lambda SQS pass-through rejects external traffic, parses async jobs, and routes owner_learning_review to async Lambda queue", async () => {
    expect(
      parseAsyncJobEnvelope(
        JSON.stringify({
          schema: "house.async-job.v1",
          kind: "house_cut",
          targetId: "game-123",
          payload: { force: true },
        }),
      ),
    ).toEqual({
      schema: "house.async-job.v1",
      kind: "house_cut",
      targetId: "game-123",
      payload: { force: true },
    });
    expect(parseAsyncJobEnvelope(JSON.stringify({ schema: "house.async-job.v1", kind: "invalid", targetId: "1" }))).toBeNull();

    const sent: Array<{ queueUrl: string; body: Record<string, unknown> }> = [];
    const oldLaunch = process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
    const oldAsync = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    const oldOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-game-launch-staging";
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    delete process.env.OPENAI_API_KEY;
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          queueUrl: input.queueUrl,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `m-${sent.length}` };
      },
    });

    try {
      fireAndForgetAsyncJob("owner_learning_review", "11111111-2222-3333-4444-555555555555");
      await new Promise((r) => setTimeout(r, 10));
      expect(sent[0]).toMatchObject({
        queueUrl: "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging",
        body: {
          schema: "house.async-job.v1",
          kind: "owner_learning_review",
          targetId: "11111111-2222-3333-4444-555555555555",
        },
      });

      const app = createLambdaSqsEventRoutes({} as never);
      const spoofed = await app.fetch(
        new Request("http://localhost/api/internal/lambda-sqs-events", {
          method: "POST",
          headers: { "x-amz-cf-id": "cf-external", "content-type": "application/json" },
          body: JSON.stringify({ Records: [] }),
        }),
        { clientAddress: "127.0.0.1" },
      );
      expect(spoofed.status).toBe(403);

      const passThrough = await app.fetch(
        new Request("http://localhost/api/internal/lambda-sqs-events", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            Records: [
              {
                messageId: "msg-ok",
                body: JSON.stringify({
                  schema: "house.async-job.v1",
                  kind: "owner_learning_review",
                  targetId: "22222222-3333-4444-5555-666666666666",
                }),
              },
              {
                messageId: "msg-malformed",
                body: "not-json",
              },
            ],
          }),
        }),
        { clientAddress: "127.0.0.1" },
      );
      expect(passThrough.status).toBe(200);
      expect(await passThrough.json()).toEqual({ batchItemFailures: [] });
      // No Fargate delegation occurs anymore — Lambda executes owner_learning_review directly.
      expect(sent).toHaveLength(1);
    } finally {
      setCloudJobTransportForTests(null);
      if (oldLaunch === undefined) delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
      else process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = oldLaunch;
      if (oldAsync === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = oldAsync;
      if (oldOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldOpenAiKey;
    }
  });

  test("Cloud WebSocket push prunes 410 Gone connections and /api/internal/ws/catchup authenticates internal probes", async () => {
    const deleted: Array<[string, string]> = [];
    const delivered: Array<[string, string]> = [];
    let closedId: string | null = null;

    setCloudWsTransportForTests({
      async bindConnection() {},
      async deleteConnection(gameId, connectionId) {
        deleted.push([gameId, connectionId]);
      },
      async listConnections() {
        return ["conn-live", "conn-stale"];
      },
      async postToConnection(connectionId, payload) {
        if (connectionId === "conn-stale") return "gone";
        delivered.push([connectionId, payload]);
        return "delivered";
      },
      async closeSocket(connectionId) {
        closedId = connectionId;
      },
    });

    const oldToken = process.env.HOUSE_WS_INTERNAL_TOKEN;
    process.env.HOUSE_WS_INTERNAL_TOKEN = "ws-secret-token";
    try {
      const fanout = await pushToGameWsConnections("game-xyz", '{"type":"publication"}');
      expect(fanout).toEqual({ delivered: 1, pruned: 1, disconnected: 0, failed: 0 });
      expect(delivered).toEqual([["conn-live", '{"type":"publication"}']]);
      expect(deleted).toEqual([["game-xyz", "conn-stale"]]);

      const wsApp = createCloudWsRoutes({} as never);
      const unauth = await wsApp.fetch(
        new Request("http://localhost/api/internal/ws/catchup", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ connectionId: "c1", game: "__health__" }),
        }),
      );
      expect(unauth.status).toBe(401);

      const probe = await wsApp.fetch(
        new Request("http://localhost/api/internal/ws/catchup", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-house-ws-internal-token": "ws-secret-token",
          },
          body: JSON.stringify({ connectionId: "conn-probe", game: "__health__" }),
        }),
      );
      expect(probe.status).toBe(200);
      expect(await probe.json()).toEqual({ ok: true, probe: true });
      expect(delivered).toContainEqual(["conn-probe", "ok"]);
      expect(closedId as string | null).toBe("conn-probe");
    } finally {
      setCloudWsTransportForTests(null);
      if (oldToken === undefined) delete process.env.HOUSE_WS_INTERNAL_TOKEN;
      else process.env.HOUSE_WS_INTERNAL_TOKEN = oldToken;
    }
  });

  test("conversion_delivery schedules bounded SQS follow-ups for retryable failures and Google Ads processing polls", async () => {
    const db = await setupTestDB();
    await db.insert(schema.users).values({ id: "u-conv", displayName: "Conversion User" });
    await db.insert(schema.userAnalyticsPreferences).values({
      userId: "u-conv",
      analytics: true,
      advertising: true,
    });
    await db.insert(schema.campaignConversionEvents).values({
      id: "signup:u-conv",
      eventName: "signup_completed",
      userId: "u-conv",
      publicId: "pub-u-conv",
      channel: "web",
      posthogStatus: "pending",
      posthogAttempts: 0,
      platformStatus: "suppressed",
    });

    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    const savedEnv = {
      HOUSE_ASYNC_JOBS_QUEUE_URL: process.env.HOUSE_ASYNC_JOBS_QUEUE_URL,
      NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN,
      POSTHOG_HOST: process.env.POSTHOG_HOST,
    };
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN = "phc_test_retry";
    process.env.POSTHOG_HOST = "http://127.0.0.1:1";
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `conv-${sent.length}` };
      },
    });

    try {
      await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "conversion_delivery",
        targetId: "signup:u-conv",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        delaySeconds: 60,
        body: {
          schema: "house.async-job.v1",
          kind: "conversion_delivery",
          targetId: "signup:u-conv",
        },
      });

      const nowMs = Date.UTC(2026, 11, 4, 20, 0, 0);
      await db
        .update(schema.campaignConversionEvents)
        .set({
          posthogStatus: "delivered",
          googleStatus: "processing",
          googleNextPollAt: new Date(nowMs + 2_400_000).toISOString(),
        })
        .where(eq(schema.campaignConversionEvents.id, "signup:u-conv"));

      const googleEnv = {
        googleClientId: "cid",
        googleClientSecret: "csec",
        googleRefreshToken: "rtok",
      };
      // Clamped to SQS 900s maximum while asynchronous Google Ads polling continues.
      expect(await nextConversionFollowUpDelaySeconds(db, googleEnv, nowMs)).toBe(900);

      await db
        .update(schema.campaignConversionEvents)
        .set({
          googleNextPollAt: new Date(nowMs + 120_000).toISOString(),
        })
        .where(eq(schema.campaignConversionEvents.id, "signup:u-conv"));
      expect(await nextConversionFollowUpDelaySeconds(db, googleEnv, nowMs)).toBe(120);

      await db
        .update(schema.campaignConversionEvents)
        .set({ googleStatus: "delivered", googleNextPollAt: null })
        .where(eq(schema.campaignConversionEvents.id, "signup:u-conv"));
      expect(await nextConversionFollowUpDelaySeconds(db, googleEnv, nowMs)).toBeNull();
    } finally {
      setCloudJobTransportForTests(null);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("enqueueCutout and retryCharacterCutout fire character_cutout_dispatch on SQS", async () => {
    const db = await setupTestDB();
    const uploadDir = await mkdtemp(join(tmpdir(), "cutout-wake-"));
    const sent: Array<{ body: Record<string, unknown> }> = [];
    const savedEnv = {
      HOUSE_ASYNC_JOBS_QUEUE_URL: process.env.HOUSE_ASYNC_JOBS_QUEUE_URL,
      INFLUENCE_STORAGE_BACKEND: process.env.INFLUENCE_STORAGE_BACKEND,
      INFLUENCE_LOCAL_UPLOAD_DIR: process.env.INFLUENCE_LOCAL_UPLOAD_DIR,
    };
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    process.env.INFLUENCE_LOCAL_UPLOAD_DIR = uploadDir;
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({ body: JSON.parse(input.body) as Record<string, unknown> });
        return { messageId: `cutout-${sent.length}` };
      },
    });

    try {
      const opaquePng = await sharp({
        create: { width: 8, height: 12, channels: 3, background: "purple" },
      })
        .png()
        .toBuffer();

      const job = await enqueueCutout(db, opaquePng, true);
      await new Promise((r) => setTimeout(r, 15));
      expect(sent).toHaveLength(1);
      expect(sent[0]!.body).toMatchObject({
        schema: "house.async-job.v1",
        kind: "character_cutout_dispatch",
        targetId: job.id,
      });

      await db
        .update(schema.characterCutouts)
        .set({ status: "failed", attempts: 3, error: "Batch error" })
        .where(eq(schema.characterCutouts.id, job.id));

      await retryCharacterCutout(db, opaquePng);
      await new Promise((r) => setTimeout(r, 15));
      expect(sent).toHaveLength(2);
      expect(sent[1]!.body).toMatchObject({
        schema: "house.async-job.v1",
        kind: "character_cutout_dispatch",
        targetId: job.id,
      });
    } finally {
      setCloudJobTransportForTests(null);
      await rm(uploadDir, { recursive: true, force: true });
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("render_dispatch re-enqueues follow-up when Batch submission remains unresolved and stops once submitted", async () => {
    const db = await setupTestDB();
    const uploadDir = await mkdtemp(join(tmpdir(), "render-dispatch-"));
    const savedEnv = {
      HOUSE_ASYNC_JOBS_QUEUE_URL: process.env.HOUSE_ASYNC_JOBS_QUEUE_URL,
      INFLUENCE_STORAGE_BACKEND: process.env.INFLUENCE_STORAGE_BACKEND,
      INFLUENCE_LOCAL_UPLOAD_DIR: process.env.INFLUENCE_LOCAL_UPLOAD_DIR,
      INFLUENCE_DEPLOYMENT_ENVIRONMENT: process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT,
      NODE_ENV: process.env.NODE_ENV,
      RENDER_JOB_DISPATCH_URL: process.env.RENDER_JOB_DISPATCH_URL,
      RENDER_JOB_DISPATCH_SECRET: process.env.RENDER_JOB_DISPATCH_SECRET,
      RENDER_JOB_WORKER_DIGEST: process.env.RENDER_JOB_WORKER_DIGEST,
    };
    const originalFetch = globalThis.fetch;
    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    process.env.INFLUENCE_STORAGE_BACKEND = "local";
    process.env.INFLUENCE_LOCAL_UPLOAD_DIR = uploadDir;
    process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT = "staging";
    process.env.NODE_ENV = "staging";
    process.env.RENDER_JOB_DISPATCH_URL = "https://batch-dispatch.example.test/submit";
    process.env.RENDER_JOB_DISPATCH_SECRET = "dispatch-secret-test-value-32chars";
    process.env.RENDER_JOB_WORKER_DIGEST = `sha256:${"a".repeat(64)}`;

    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `render-${sent.length}` };
      },
    });

    try {
      await db.insert(schema.games).values({
        id: "g-render-retry",
        slug: "g-render-retry",
        status: "completed",
        config: "{}",
      });
      const [job] = await db
        .insert(schema.renderJobs)
        .values({
          gameId: "g-render-retry",
          requestKey: "trailer:g-render-retry:1",
          requestHash: "b".repeat(64),
          workload: "trailer",
          sourceRenderVersion: 1,
          input: await storeJson({
            version: 1 as const,
            workload: "trailer" as const,
            gameId: "g-render-retry",
            renderVersion: 1,
          }),
          state: "queued",
          rendererDigest: `sha256:${"a".repeat(64)}`,
        })
        .returning();

      let shouldFailBridge = true;
      globalThis.fetch = (async (input, init) => {
        if (String(input) === "https://batch-dispatch.example.test/submit") {
          if (shouldFailBridge) {
            return new Response("bridge unavailable", { status: 503 });
          }
          return new Response(
            JSON.stringify({
              state: "submitted",
              batchId: "11111111-2222-3333-4444-555555555555",
              executionStatus: "SUBMITTED",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "render_dispatch",
        targetId: job!.id,
      });
      const [afterFail] = await db
        .select()
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, job!.id));
      expect(afterFail!.failure).toBe("submission_unresolved");
      expect(afterFail!.batchId).toBeNull();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        delaySeconds: 30,
        body: {
          schema: "house.async-job.v1",
          kind: "render_dispatch",
          targetId: job!.id,
        },
      });

      shouldFailBridge = false;
      await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "render_dispatch",
        targetId: job!.id,
      });
      const [afterSuccess] = await db
        .select()
        .from(schema.renderJobs)
        .where(eq(schema.renderJobs.id, job!.id));
      expect(afterSuccess!.batchId).toBe("11111111-2222-3333-4444-555555555555");
      expect(sent).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
      setCloudJobTransportForTests(null);
      await rm(uploadDir, { recursive: true, force: true });
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("publishCurrentWatchState and single-game pusher deliver watch_state to cloud spectators with zero local sockets", async () => {
    const db = await setupTestDB();
    await db.insert(schema.games).values({
      id: "g-cloud-watch",
      slug: "g-cloud-watch",
      status: "in_progress",
      config: JSON.stringify({ visibility: "public" }),
    });
    await db.insert(schema.gamePlayers).values({
      id: "p1",
      gameId: "g-cloud-watch",
      persona: JSON.stringify({ name: "Aria", personality: "strategic" }),
      agentConfig: "{}",
    });

    const delivered: Array<{ connectionId: string; frame: Record<string, unknown> }> = [];
    setCloudWsTransportForTests({
      async bindConnection() {},
      async deleteConnection() {},
      async listConnections(gameId) {
        return gameId === "g-cloud-watch" ? ["cloud-spec-1"] : [];
      },
      async postToConnection(connectionId, payload) {
        delivered.push({
          connectionId,
          frame: JSON.parse(payload) as Record<string, unknown>,
        });
        return "delivered";
      },
    });

    try {
      await publishCurrentWatchState(db, "g-cloud-watch", "durable append");
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({
        connectionId: "cloud-spec-1",
        frame: {
          type: "watch_state",
          throughPublicationSequence: 0,
          state: {
            gameId: "g-cloud-watch",
            status: "in_progress",
          },
        },
      });

      await db
        .update(schema.games)
        .set({ status: "completed" })
        .where(eq(schema.games.id, "g-cloud-watch"));

      const pusher = await startSingleGamePublicationPusher(db, "g-cloud-watch");
      await pusher.drainRemainingAndStop(false);
      expect(delivered).toHaveLength(2);
      expect(delivered[1]).toMatchObject({
        connectionId: "cloud-spec-1",
        frame: {
          type: "watch_state",
          throughPublicationSequence: 0,
          state: {
            gameId: "g-cloud-watch",
            status: "completed",
          },
        },
      });
    } finally {
      setCloudWsTransportForTests(null);
    }
  });

  test("consumeAnnouncementWakeup retains SQS message on claim failure or turn deferral and deletes only when empty", async () => {
    await expect(consumeAnnouncementWakeup(async () => "failed")).resolves.toEqual({
      deleteMessage: false,
      outcome: "failed",
    });
    await expect(consumeAnnouncementWakeup(async () => "deferred")).resolves.toEqual({
      deleteMessage: false,
      outcome: "deferred",
    });

    const sequence: AnnouncementCheckOutcome[] = ["handled", "handled", "empty"];
    let idx = 0;
    await expect(
      consumeAnnouncementWakeup(async () => sequence[idx++] ?? "empty"),
    ).resolves.toEqual({
      deleteMessage: true,
      outcome: "empty",
    });
    expect(idx).toBe(3);

    const deferredAfterFirst: AnnouncementCheckOutcome[] = ["handled", "deferred"];
    let idx2 = 0;
    await expect(
      consumeAnnouncementWakeup(async () => deferredAfterFirst[idx2++] ?? "empty"),
    ).resolves.toEqual({
      deleteMessage: false,
      outcome: "deferred",
    });
  });

  test("shouldCheckAnnouncementsOnGatewayReconnect skips DB polling on READY/RESUMED when SQS wakeup queue is configured", () => {
    expect(
      shouldCheckAnnouncementsOnGatewayReconnect({
        announcementChannel: "",
        announcementQueueUrl: "",
      }),
    ).toBe(false);
    expect(
      shouldCheckAnnouncementsOnGatewayReconnect({
        announcementChannel: "1234567890",
        announcementQueueUrl: "",
      }),
    ).toBe(true);
    expect(
      shouldCheckAnnouncementsOnGatewayReconnect({
        announcementChannel: "1234567890",
        announcementQueueUrl: "https://sqs.us-west-1.amazonaws.com/978355607658/house-discord-announcements-prod",
      }),
    ).toBe(false);
    expect(
      shouldCheckAnnouncementsOnGatewayReconnect({
        announcementChannel: "1234567890",
        announcementQueueUrl: "   ",
      }),
    ).toBe(true);
  });

  test("signAwsV4Request double-encodes percent-escaped base64 connectionIds for execute-api while single-encoding s3", () => {
    const fixedNow = new Date("2026-12-05T03:53:16Z");
    const creds = {
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    };
    const wsUrl = `https://example.execute-api.us-west-1.amazonaws.com/ws/@connections/${encodeURIComponent("L0SM9cOFvHcCIhw=")}`;
    const wsSigned = signAwsV4Request({
      method: "POST",
      url: wsUrl,
      region: "us-west-1",
      service: "execute-api",
      headers: { "content-type": "application/json" },
      body: "ok",
      credentials: creds,
      now: fixedNow,
    });
    const s3Signed = signAwsV4Request({
      method: "POST",
      url: wsUrl,
      region: "us-west-1",
      service: "s3",
      headers: { "content-type": "application/json" },
      body: "ok",
      credentials: creds,
      now: fixedNow,
    });
    expect(wsSigned.url).toBe("https://example.execute-api.us-west-1.amazonaws.com/ws/@connections/L0SM9cOFvHcCIhw%3D");
    // execute-api double-encodes %3D -> %253D in CanonicalURI, so its signature must differ from single-encoded S3.
    expect(wsSigned.headers.authorization).not.toBe(s3Signed.headers.authorization);
  });

  test("provider_evidence_outbox and owner_learning_failure_outbox schedule bounded sweep follow-ups when future reconciliation rows remain", async () => {
    const db = await setupTestDB();
    const gameId = "g-evidence-followup";
    const ownerEpoch = "epoch-ev-1";
    await db.insert(schema.games).values({
      id: gameId,
      slug: gameId,
      status: "in_progress",
      config: "{}",
    });
    await db.insert(schema.gameRunOwners).values({
      id: "owner-ev-1",
      gameId,
      ownerEpoch,
      processId: "test",
    });
    await db.insert(schema.providerLogicalCalls).values({
      id: "lc-1",
      gameId,
      actorName: "Aria",
      actorRole: "player",
      action: "speak",
      semanticCoordinate: { kind: "test" },
      semanticCoordinateHash: "hash-lc-1",
    });
    await db.insert(schema.providerCallAttempts).values({
      id: "att-1",
      logicalCallId: "lc-1",
      gameId,
      ownerEpoch,
      attemptOrdinal: 1,
      transportAttemptId: "tr-1",
      reservationHash: "res-1",
      terminalHash: "term-1",
      status: "terminal",
      transport: "responses",
      providerProfileId: "openai",
      modelName: "gpt-5.4-mini",
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      latencyMs: 120,
      outcomeKind: "usable",
      disposition: "accepted",
      evidenceState: "degraded",
    });
    const evBody = JSON.stringify({ logicalCallId: "lc-1", attemptJournalId: "att-1" });
    await db.insert(schema.providerAttemptEvidenceOutbox).values(
      await storeFields(
        {
          attemptId: "att-1",
          logicalCallId: "lc-1",
          gameId,
          ownerEpoch,
          body: evBody,
          bodySha256: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
          byteLength: Buffer.byteLength(evBody, "utf8"),
          storageKey: "traces/att-1.json",
          manifestId: "man-ev-1",
          manifestMetadata: {},
          reconciliationAttemptCount: 1,
          nextReconciliationAt: new Date(Date.now() + 45_000).toISOString(),
        },
        { body: "text-gzip" },
      ),
    );

    await db.insert(schema.users).values({ id: "u-ol-ev" });
    await db.insert(schema.agentProfiles).values({
      id: "ap-ol-ev",
      userId: "u-ol-ev",
      name: "Vesper",
      personality: "Analytical",
    });
    await db.insert(schema.agentLearningReviews).values({
      id: "rev-ol-1",
      ownerUserId: "u-ol-ev",
      agentProfileId: "ap-ol-ev",
      reviewedRevisionId: "rev-1",
      selectedGameFingerprint: "fp-1",
      startIdempotencyKey: "idem-1",
      eligibilityPolicyVersion: "v1",
      evidenceVersion: "v1",
      reviewerVersion: "v1",
      promptVersion: "v1",
      schemaVersion: "v1",
      providerPolicyVersion: "v1",
      selectedModel: "gpt-5.4",
      analysisTrack: "evidence_rich",
      analysisStatus: "running",
    });
    const olBody = JSON.stringify({ reviewId: "rev-ol-1", diagnosticId: "diag-ol-1" });
    await db.insert(schema.agentLearningReviewFailureDiagnostics).values({
      id: "diag-ol-1",
      reviewId: "rev-ol-1",
      safeFailureCode: "provider_failed",
      errorClass: "ProviderError",
      sanitizedMessage: "failed",
      fingerprint: "sha256:3333333333333333333333333333333333333333333333333333333333333333",
      evidenceManifestId: "man-ol-1",
      occurredAt: new Date().toISOString(),
    });
    await db.insert(schema.agentLearningReviewFailureManifests).values({
      id: "man-ol-1",
      diagnosticId: "diag-ol-1",
      reviewId: "rev-ol-1",
      state: "degraded",
      contentType: "application/json",
      byteLength: Buffer.byteLength(olBody, "utf8"),
      bodySha256: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      sourcePointers: [],
      metadata: {},
    });
    await db.insert(schema.agentLearningReviewFailureEvidenceOutbox).values(
      await storeFields(
        {
          diagnosticId: "diag-ol-1",
          reviewId: "rev-ol-1",
          manifestId: "man-ol-1",
          body: olBody,
          bodySha256: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
          byteLength: Buffer.byteLength(olBody, "utf8"),
          storageKey: "traces/diag-ol-1.json",
          manifestMetadata: {},
          reconciliationAttemptCount: 1,
          nextReconciliationAt: new Date(Date.now() + 60_000).toISOString(),
        },
        { body: "text-gzip" },
      ),
    );

    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    const oldQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `ev-${sent.length}` };
      },
    });

    try {
      await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "provider_evidence_outbox",
        targetId: "att-1",
      });
      await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "owner_learning_failure_outbox",
        targetId: "diag-ol-1",
      });

      expect(sent).toHaveLength(2);
      expect(sent[0]).toMatchObject({
        body: {
          schema: "house.async-job.v1",
          kind: "provider_evidence_outbox",
          targetId: "sweep",
        },
      });
      expect(sent[0]!.delaySeconds).toBeGreaterThanOrEqual(30);
      expect(sent[0]!.delaySeconds).toBeLessThanOrEqual(60);

      expect(sent[1]).toMatchObject({
        body: {
          schema: "house.async-job.v1",
          kind: "owner_learning_failure_outbox",
          targetId: "sweep",
        },
      });
      expect(sent[1]!.delaySeconds).toBeGreaterThanOrEqual(45);
      expect(sent[1]!.delaySeconds).toBeLessThanOrEqual(75);
    } finally {
      setCloudJobTransportForTests(null);
      if (oldQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = oldQueue;
    }
  });

  test("character cutouts retain delayed lease-expiry wakeups while submitted/running and wake on new profile demands", async () => {
    const db = await setupTestDB();
    const opaquePng = await sharp({
      create: { width: 16, height: 24, channels: 3, background: { r: 30, g: 60, b: 90 } },
    })
      .png()
      .toBuffer();

    const envKeys = [
      "INFLUENCE_DEPLOYMENT_ENVIRONMENT",
      "CHARACTER_CUTOUT_MODE",
      "CUTOUT_API_URL",
      "CUTOUT_BATCH_QUEUE",
      "CUTOUT_BATCH_JOB_DEFINITION",
      "HOUSE_ASYNC_JOBS_QUEUE_URL",
    ] as const;
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT = "prod";
    process.env.CHARACTER_CUTOUT_MODE = "aws-batch";
    process.env.CUTOUT_API_URL = "https://thehouse.game";
    process.env.CUTOUT_BATCH_QUEUE = "house-cutouts-prod";
    process.env.CUTOUT_BATCH_JOB_DEFINITION = "house-cutout-worker-prod";
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-prod";

    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `cut-${sent.length}` };
      },
    });

    try {
      await db.insert(schema.users).values({ id: "u-cut-demand" });
      const [profile] = await db
        .insert(schema.agentProfiles)
        .values({
          id: "ap-cut-demand",
          userId: "u-cut-demand",
          name: "Cutout Candidate",
          personality: "Calm",
          fullBodyReferenceUrl: "/uploads/opaque-body.png",
        })
        .returning();

      await db.transaction((tx) =>
        recordContentSubmission(
          tx,
          {
            profile: profile!,
            receipt: {
              submissionId: "sub-cut-1",
              contentRevisionId: "pending",
              moderationRecordId: "pending",
              publication: "reviewing",
            },
          } as never,
          {
            id: "sub-cut-1",
            requestHash: "req-hash-cut-1",
            assets: {
              "/uploads/opaque-body.png": {
                hash: "a".repeat(64),
                bytes: opaquePng,
              },
            },
          },
        ),
      );
      await new Promise((r) => setTimeout(r, 25));

      expect(
        sent.some(
          (m) =>
            m.body.kind === "character_cutout_dispatch" && m.delaySeconds === 2,
        ),
      ).toBe(true);

      sent.length = 0;
      await db.delete(schema.characterCutoutDemands);
      const job = await enqueueCutout(db, opaquePng, false);
      await db
        .update(schema.characterCutouts)
        .set({
          status: "submitted",
          leaseUntil: new Date(Date.now() + 3600_000),
        })
        .where(eq(schema.characterCutouts.id, job.id));

      const followUpDelay = await nextCharacterCutoutDispatchDelaySeconds(db);
      expect(followUpDelay).toBe(900);
    } finally {
      setCloudJobTransportForTests(null);
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });

  test("pushToGameWsConnections retries transient failures, force-closes broken sockets, and holds publication cursor when unrecovered", async () => {
    const db = await setupTestDB();
    const gameId = "g-ws-recovery";
    await db.insert(schema.games).values({
      id: gameId,
      slug: gameId,
      status: "completed",
      config: JSON.stringify({ visibility: "public" }),
    });

    let transientCalls = 0;
    const closed: string[] = [];
    const deleted: Array<[string, string]> = [];
    let allowCloseSocket = false;

    setCloudWsTransportForTests({
      async bindConnection() {},
      async deleteConnection(gid, cid) {
        deleted.push([gid, cid]);
      },
      async listConnections() {
        return ["conn-flaky", "conn-stuck"];
      },
      async postToConnection(cid) {
        if (cid === "conn-flaky") {
          transientCalls += 1;
          if (transientCalls === 1) throw new Error("503 transient");
          return "delivered";
        }
        throw new Error("500 persistent");
      },
      async closeSocket(cid) {
        if (!allowCloseSocket) throw new Error("DeleteConnection unavailable");
        closed.push(cid);
      },
    });

    try {
      const unrecovered = await pushToGameWsConnections(gameId, '{"seq":1}', {
        retryDelayMs: 1,
      });
      expect(unrecovered).toEqual({
        delivered: 1,
        pruned: 0,
        disconnected: 0,
        failed: 1,
      });

      const pusher = await startSingleGamePublicationPusher(db, gameId);
      const availableAt = new Date(Date.now() - 1_000).toISOString();
      await db.insert(schema.gameRunOwners).values({
        id: "owner-ws-1",
        gameId,
        ownerEpoch: "epoch-ws-1",
        processId: "test-ws",
      });
      await db.insert(schema.gameTurns).values({
        id: "turn-ws-1",
        gameId,
        turnSequence: 1,
        status: "committed",
        plannedOwnerEpoch: "epoch-ws-1",
        committedOwnerEpoch: "epoch-ws-1",
        baseEventSequence: 0,
        baseDialogueSequence: 0,
        basePublicationSequence: 0,
        intent: (await storeJson({ kind: "test" })) as never,
        intentHash: `sha256:${"a".repeat(64)}`,
        effectHash: `sha256:${"b".repeat(64)}`,
        commitResult: (await storeJson({ ok: true })) as never,
        committedAt: availableAt,
      });
      await db.insert(schema.gamePublications).values({
        gameId,
        publicationSequence: 1,
        turnId: "turn-ws-1",
        turnSequence: 1,
        turnPublicationOrdinal: 1,
        kind: "completion",
        availableAt,
        payload: { version: 1, kind: "completion", eventSequence: null },
      });

      // Wait for at least one failed 250ms tick while closeSocket is failing
      await new Promise((r) => setTimeout(r, 700));
      expect(closed).toEqual([]);

      // Once API Gateway allows DeleteConnection, the stuck socket is force-closed and cursor advances
      allowCloseSocket = true;
      await pusher.drainRemainingAndStop(false);
      expect(closed).toContain("conn-stuck");
      expect(deleted).toContainEqual([gameId, "conn-stuck"]);
    } finally {
      setCloudWsTransportForTests(null);
    }
  });

  test("ensureLiveAudio enqueues audio_track and startSingleGameAudioWorker fulfills live audio tracks", async () => {
    const { completedWerewolfResultsFixture } = await import(
      "@influence/engine/fixtures/werewolf-results"
    );
    const db = await setupTestDB();
    const gameId = "g-live-audio-worker";
    const ownerEpoch = crypto.randomUUID();
    const events = await completedWerewolfResultsFixture("saved", gameId, 2);

    await db.insert(schema.games).values({
      id: gameId,
      slug: gameId,
      gameKind: "werewolf",
      status: "in_progress",
      startedAt: new Date().toISOString(),
      config: JSON.stringify({ audioMode: true }),
    });
    await db
      .insert(schema.werewolfEvents)
      .values(events.map((event) => ({ gameId, sequence: event.sequence, event })));
    await db.insert(schema.gameRunOwners).values({
      id: crypto.randomUUID(),
      gameId,
      ownerEpoch,
      processId: "test-single-game",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await freezeLiveAudio(db, gameId);

    const sent: Array<{ body: Record<string, unknown> }> = [];
    const oldQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({ body: JSON.parse(input.body) as Record<string, unknown> });
        return { messageId: `aud-${sent.length}` };
      },
    });

    const worker = startSingleGameAudioWorker(db, gameId, {
      pollMs: 50,
      provider: async (recipe) => ({
        bytes: new TextEncoder().encode(`mp3:${recipe.synthesisText}`),
        durationMs: 900,
        evidence: { ok: true },
      }),
    });

    try {
      await ensureLiveAudio(db, gameId, ownerEpoch);
      const [track] = await db
        .select()
        .from(schema.gameAudioTracks)
        .where(eq(schema.gameAudioTracks.gameId, gameId));
      expect(track?.status).toBe("ready");
      expect(sent.some((m) => m.body.kind === "audio_track")).toBe(true);
    } finally {
      await worker.stop();
      setCloudJobTransportForTests(null);
      if (oldQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = oldQueue;
    }
  });

  test("claimDiscordAnnouncement chains a bounded SQS wakeup when a 429 Retry-After exceeds 900 seconds", async () => {
    const db = await setupTestDB();
    const channelId = "1521921716224393437";
    const oldChannel = process.env.DISCORD_ANNOUNCEMENT_CHANNEL_ID;
    const oldQueue = process.env.HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL;
    process.env.DISCORD_ANNOUNCEMENT_CHANNEL_ID = channelId;
    process.env.HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL =
      "https://sqs.us-west-1.amazonaws.com/978355607658/house-discord-announcements-prod";

    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `ann-${sent.length}` };
      },
    });

    try {
      await db.insert(schema.games).values({
        id: "g-ann-long-429",
        slug: "g-ann-long-429",
        status: "in_progress",
        config: JSON.stringify({ visibility: "public" }),
      });
      await db.transaction((tx) => enqueueDiscordAnnouncement(tx, "g-ann-long-429", "start"));

      const claimed = await claimDiscordAnnouncement(db, channelId);
      expect(claimed).not.toBeNull();

      await db
        .update(schema.discordAnnouncementJobs)
        .set({ state: "sending" })
        .where(eq(schema.discordAnnouncementJobs.id, claimed!.id));
      expect(
        await completeDiscordAnnouncement(db, {
          id: claimed!.id,
          lease: claimed!.lease,
          channelId,
          outcome: "rate_limited",
          retryAfterSeconds: 1800,
        }),
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 25));

      sent.length = 0;
      // Simulate the 900s SQS wakeup firing while ~900s of the 1800s Retry-After still remain
      await db
        .update(schema.discordAnnouncementJobs)
        .set({ nextAttemptAt: new Date(Date.now() + 850_000) })
        .where(eq(schema.discordAnnouncementJobs.id, claimed!.id));

      const earlyWakeResult = await claimDiscordAnnouncement(db, channelId);
      expect(earlyWakeResult).toBeNull();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        body: {
          schema: "house.discord-announcement.v1",
          gameId: "g-ann-long-429",
          kind: "start",
        },
      });
      expect(sent[0]!.delaySeconds).toBeGreaterThanOrEqual(840);
      expect(sent[0]!.delaySeconds).toBeLessThanOrEqual(860);
    } finally {
      setCloudJobTransportForTests(null);
      if (oldChannel === undefined) delete process.env.DISCORD_ANNOUNCEMENT_CHANNEL_ID;
      else process.env.DISCORD_ANNOUNCEMENT_CHANNEL_ID = oldChannel;
      if (oldQueue === undefined) delete process.env.HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL;
      else process.env.HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL = oldQueue;
    }
  });

  test("render_dispatch ignores legacy postgameMediaWakeOutbox rows when trailer target is aws-batch", async () => {
    const db = await setupTestDB();
    await db.insert(schema.postgameMediaWakeOutbox).values({});
    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    const savedEnv = {
      HOUSE_ASYNC_JOBS_QUEUE_URL: process.env.HOUSE_ASYNC_JOBS_QUEUE_URL,
      RENDER_ENVIRONMENT: process.env.RENDER_ENVIRONMENT,
      POSTGAME_MEDIA_WAKE_URL: process.env.POSTGAME_MEDIA_WAKE_URL,
      POSTGAME_MEDIA_WAKE_SECRET: process.env.POSTGAME_MEDIA_WAKE_SECRET,
      RENDER_JOB_DISPATCH_URL: process.env.RENDER_JOB_DISPATCH_URL,
      RENDER_JOB_DISPATCH_SECRET: process.env.RENDER_JOB_DISPATCH_SECRET,
    };
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    process.env.RENDER_ENVIRONMENT = "staging";
    process.env.POSTGAME_MEDIA_WAKE_URL = "https://wake.invalid/render";
    process.env.POSTGAME_MEDIA_WAKE_SECRET = "legacy-wake-secret-value-at-least-32-chars";
    delete process.env.RENDER_JOB_DISPATCH_URL;
    delete process.env.RENDER_JOB_DISPATCH_SECRET;
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `render-disp-${sent.length}` };
      },
    });
    try {
      await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "render_dispatch",
        targetId: "sweep",
      });
      expect(sent).toHaveLength(0);
    } finally {
      setCloudJobTransportForTests(null);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("db.transaction defers agent_screening wakeups until commit, discards rolled-back wakeups, and retries uncommitted targets", async () => {
    const db = await setupTestDB();
    await db.insert(schema.users).values({ id: "u-screen", displayName: "Screened Owner" });
    await db.insert(schema.agentProfiles).values({
      id: "agent-screen-tx",
      userId: "u-screen",
      name: "Screen Tx Agent",
      personality: "Careful",
    });

    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    const oldQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    const oldOpenAi = process.env.OPENAI_API_KEY;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    process.env.OPENAI_API_KEY = "sk-test-screening-visibility";
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `screen-${sent.length}` };
      },
    });

    try {
      const revId = "11111111-1111-4111-8111-222222222222";
      let insideTxCount = -1;
      await db.transaction(async (tx) => {
        await tx.insert(schema.agentContentRevisions).values(
          await storeFields(
            {
              id: revId,
              agentProfileId: "agent-screen-tx",
              userId: "u-screen",
              competitiveRevisionId: null,
              parentRevisionId: null,
              ancestryKnown: true,
              fingerprint: `sha256:${"9".repeat(64)}`,
              snapshot: { name: "Screen Tx Agent", personality: "Careful", assets: {} },
            },
            { snapshot: "json-gzip" },
          ),
        );
        await enqueueAgentScreening(tx, revId);
        // Savepoint rollback must discard wakeups buffered inside the savepoint
        await tx
          .transaction(async () => {
            fireAndForgetAsyncJob("character_cutout_dispatch", "rolled-back-savepoint");
            throw new Error("savepoint_failed");
          })
          .catch(() => undefined);
        insideTxCount = sent.length;
      });
      expect(insideTxCount).toBe(0);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.body).toMatchObject({
        kind: "agent_screening",
        targetId: revId,
      });

      // Outer transaction rollback must discard all buffered wakeups
      sent.length = 0;
      await expect(
        db.transaction(async () => {
          fireAndForgetAsyncJob("agent_screening", "rolled-back-tx");
          throw new Error("outer_rollback");
        }),
      ).rejects.toThrow("outer_rollback");
      expect(sent).toHaveLength(0);

      // Defense-in-depth: if an uncommitted revision is not yet visible, agent_screening re-enqueues
      await db.delete(schema.agentScreenings);
      sent.length = 0;
      await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "agent_screening",
        targetId: "33333333-3333-4333-8333-444444444444",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        delaySeconds: 2,
        body: {
          kind: "agent_screening",
          targetId: "33333333-3333-4333-8333-444444444444",
          payload: { visibilityAttempt: 1 },
        },
      });
    } finally {
      setCloudJobTransportForTests(null);
      if (oldQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = oldQueue;
      if (oldOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldOpenAi;
    }
  });

  test("fireAndForgetAsyncJob persists exhausted SQS failures to wakeup outbox and house.wakeup-recovery drains without touching DB", async () => {
    const outboxItems = new Map<string, PersistedCloudWakeup>();
    const sent: Array<{ queueUrl: string; body: Record<string, unknown> }> = [];
    let sqsAvailable = false;
    const oldQueue = process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
    const oldPlatform = process.env.HOUSE_RUNTIME_PLATFORM;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    process.env.HOUSE_RUNTIME_PLATFORM = "aws-lambda";

    setCloudWakeupOutboxStoreForTests(
      {
        async put(entry) {
          outboxItems.set(entry.id, entry);
        },
        async list() {
          return [...outboxItems.values()];
        },
        async delete(id) {
          outboxItems.delete(id);
        },
      },
      { retryDelaysMs: [1, 1] },
    );
    setCloudJobTransportForTests({
      async send(input) {
        if (!sqsAvailable) {
          throw new Error("SQS 503 ServiceUnavailable");
        }
        sent.push({
          queueUrl: input.queueUrl,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `recovered-${sent.length}` };
      },
    });

    try {
      fireAndForgetAsyncJob("conversion_delivery", "signup:u-outbox-test", { delaySeconds: 2 });
      await flushPendingCloudDispatches();
      expect(sent).toHaveLength(0);
      expect(outboxItems.size).toBe(1);

      let dbTouched = false;
      const poisonDb = new Proxy(
        {},
        {
          get() {
            dbTouched = true;
            throw new Error("Wakeup recovery sweep must not touch PostgreSQL");
          },
        },
      ) as never;
      const app = createLambdaSqsEventRoutes(poisonDb);

      // While SQS is still down, scheduled recovery returns 500 so EventBridge retries
      const failedSweep = await app.request("http://127.0.0.1/api/internal/lambda-sqs-events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "house.wakeup-recovery" }),
      });
      expect(failedSweep.status).toBe(500);
      expect(outboxItems.size).toBe(1);
      expect(dbTouched).toBe(false);

      // Once SQS recovers, scheduled recovery drains the outbox and deletes the S3 entry
      sqsAvailable = true;
      const recoveredSweep = await app.request("http://127.0.0.1/api/internal/lambda-sqs-events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source: "house.wakeup-recovery" }),
      });
      expect(recoveredSweep.status).toBe(200);
      expect(await recoveredSweep.json()).toEqual({ ok: true, drained: 1, remaining: 0 });
      expect(outboxItems.size).toBe(0);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.body).toMatchObject({
        kind: "conversion_delivery",
        targetId: "signup:u-outbox-test",
      });
      expect(dbTouched).toBe(false);

      const emptyDrain = await drainCloudWakeupOutbox();
      expect(emptyDrain).toEqual({ drained: 0, remaining: 0 });
    } finally {
      setCloudWakeupOutboxStoreForTests(null);
      setCloudJobTransportForTests(null);
      if (oldQueue === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = oldQueue;
      if (oldPlatform === undefined) delete process.env.HOUSE_RUNTIME_PLATFORM;
      else process.env.HOUSE_RUNTIME_PLATFORM = oldPlatform;
    }
  });

  test("retryRenderJob dispatches render_dispatch and verifying exports retain follow-up wakeups until verified", async () => {
    const db = await setupTestDB();
    await db.insert(schema.users).values({ id: "u-render-retry", displayName: "Render Producer" });
    await db.insert(schema.games).values({
      id: "g-render-verify",
      slug: "g-render-verify",
      status: "completed",
      config: JSON.stringify({ visibility: "public" }),
    });

    const sent: Array<{ delaySeconds?: number; body: Record<string, unknown> }> = [];
    const savedEnv = {
      HOUSE_ASYNC_JOBS_QUEUE_URL: process.env.HOUSE_ASYNC_JOBS_QUEUE_URL,
      RENDER_JOB_SECRET: process.env.RENDER_JOB_SECRET,
      RENDER_JOB_WORKER_DIGEST: process.env.RENDER_JOB_WORKER_DIGEST,
      RENDER_ENVIRONMENT: process.env.RENDER_ENVIRONMENT,
      RENDER_JOB_DISPATCH_URL: process.env.RENDER_JOB_DISPATCH_URL,
      RENDER_JOB_DISPATCH_SECRET: process.env.RENDER_JOB_DISPATCH_SECRET,
    };
    const digest = `sha256:${"d".repeat(64)}`;
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
    process.env.RENDER_JOB_SECRET = "render-verify-secret-at-least-32-characters";
    process.env.RENDER_JOB_WORKER_DIGEST = digest;
    process.env.RENDER_ENVIRONMENT = "staging";
    delete process.env.RENDER_JOB_DISPATCH_URL;
    delete process.env.RENDER_JOB_DISPATCH_SECRET;

    let verifyShouldFailTransiently = true;
    setRenderObjectStorageForTests({
      upload: async () => ({ url: "https://storage.invalid/upload", headers: {} }),
      download: async () => "https://storage.invalid/download",
      verify: async (key) => {
        if (key.endsWith("/video.mp4") && verifyShouldFailTransiently) {
          throw new Error("S3 503 SlowDown");
        }
      },
    });
    setCloudJobTransportForTests({
      async send(input) {
        sent.push({
          delaySeconds: input.delaySeconds,
          body: JSON.parse(input.body) as Record<string, unknown>,
        });
        return { messageId: `rnd-${sent.length}` };
      },
    });

    try {
      const execution = {
        environment: "staging" as const,
        mode: "remote" as const,
        network: "direct" as const,
        configDigest: digest,
        targets: { trailer: "aws-batch" as const, "studio-export": "aws-batch" as const },
      };
      const created = await createRenderJob(db, {
        gameId: "g-render-verify",
        userId: "u-render-retry",
        requestKey: "verify-wakeup-order",
        rendererDigest: digest,
        input: {
          version: 1,
          workload: "studio-export",
          selectionHash: `sha256:${"e".repeat(64)}`,
          files: [{ path: "manifest.json", byteLength: 1, sha256: "c".repeat(64) }],
        },
      });
      await queueRenderJob(db, created.id);
      await flushPendingCloudDispatches();
      expect(sent).toHaveLength(1);

      // Fail and retry: retryRenderJob must enqueue render_dispatch
      await db.update(schema.renderJobs).set({ state: "failed" }).where(eq(schema.renderJobs.id, created.id));
      sent.length = 0;
      const retried = await retryRenderJob(db, created.id, created.executionId, execution);
      await flushPendingCloudDispatches();
      expect(retried.state).toBe("queued");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.body).toMatchObject({ kind: "render_dispatch", targetId: created.id });

      // Claim -> output -> finalize while S3 verify transiently fails: /finalize returns 202 and schedules 5s follow-up
      const claimed = await claimRenderJob(db, created.id, "batch-worker-1", digest, retried.executionId);
      const outputSha = "f".repeat(64);
      await outputTarget(db, created.id, claimed.leaseToken, outputSha, 1024);

      const routes = createRenderJobRoutes(db, { execution });
      sent.length = 0;
      const finalizeRes = await routes.request(`http://127.0.0.1/api/internal/renders/${created.id}/finalize`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${renderExecutionToken(created.id, retried.executionId)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          leaseToken: claimed.leaseToken,
          receipt: { schema: "house.replay-export-receipt", outputHash: outputSha, bytes: 1024 },
        }),
      });
      await flushPendingCloudDispatches();
      expect(finalizeRes.status).toBe(202);
      expect((await renderJob(db, created.id)).state).toBe("verifying");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        delaySeconds: 5,
        body: { kind: "render_dispatch", targetId: created.id },
      });

      // First render_dispatch pass while S3 still fails: keeps state=verifying and schedules another 5s follow-up
      sent.length = 0;
      await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "render_dispatch",
        targetId: created.id,
      });
      expect((await renderJob(db, created.id)).state).toBe("verifying");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.delaySeconds).toBe(5);

      // Next render_dispatch pass once S3 recovers: transitions to succeeded and stops scheduling follow-ups
      verifyShouldFailTransiently = false;
      sent.length = 0;
      await executeAsyncJob(db, {
        schema: "house.async-job.v1",
        kind: "render_dispatch",
        targetId: created.id,
      });
      expect((await renderJob(db, created.id)).state).toBe("succeeded");
      expect(sent).toHaveLength(0);
    } finally {
      setRenderObjectStorageForTests(undefined);
      setCloudJobTransportForTests(null);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
