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
  fireAndForgetAsyncJob,
  setCloudJobTransportForTests,
  withCloudGameLaunch,
} from "../services/cloud-job-dispatcher.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import { nextConversionFollowUpDelaySeconds } from "../services/campaign-conversions.js";
import { enqueueCutout } from "../services/character-cutouts.js";
import { storeJson } from "../services/payload-storage.js";
import { retryCharacterCutout } from "../services/transparent-character-image.js";
import { publishCurrentWatchState } from "../services/game-lifecycle.js";
import { startSingleGamePublicationPusher } from "../scripts/run-single-game.js";
import { consumeAnnouncementWakeup, type AnnouncementCheckOutcome } from "../discord/conversation/policy.js";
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
    const result = await loadSsmEnvironmentIfConfigured({
      env,
      resolveCredentials: async () => ({
        accessKeyId: "ASIA_ROLE",
        secretAccessKey: "secret",
        sessionToken: "token",
      }),
      fetchFn: (async (url, init) => {
        expect(String(url)).toBe("https://ssm.us-west-1.amazonaws.com/");
        expect((init?.headers as Record<string, string>)["x-amz-target"]).toBe(
          "AmazonSSM.GetParametersByPath",
        );
        expect((init?.headers as Record<string, string>).authorization).toContain(
          "Credential=ASIA_ROLE/",
        );
        const page = pages[pageIndex++]!;
        return new Response(JSON.stringify(page), { status: 200 });
      }) as typeof fetch,
    });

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

  test("Lambda SQS pass-through rejects external traffic, parses async jobs, and routes owner_learning_review to Fargate", async () => {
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
    process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-game-launch-staging";
    process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = "https://sqs.us-west-1.amazonaws.com/978355607658/house-async-jobs-staging";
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
        queueUrl: "https://sqs.us-west-1.amazonaws.com/978355607658/house-game-launch-staging",
        body: {
          schema: "house.fargate-job.v1",
          jobKind: "owner_learning_review",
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
      expect(sent[1]).toMatchObject({
        body: {
          schema: "house.fargate-job.v1",
          jobKind: "owner_learning_review",
          targetId: "22222222-3333-4444-5555-666666666666",
        },
      });
    } finally {
      setCloudJobTransportForTests(null);
      if (oldLaunch === undefined) delete process.env.HOUSE_GAME_LAUNCH_QUEUE_URL;
      else process.env.HOUSE_GAME_LAUNCH_QUEUE_URL = oldLaunch;
      if (oldAsync === undefined) delete process.env.HOUSE_ASYNC_JOBS_QUEUE_URL;
      else process.env.HOUSE_ASYNC_JOBS_QUEUE_URL = oldAsync;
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
      expect(fanout).toEqual({ delivered: 1, pruned: 1 });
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
});
