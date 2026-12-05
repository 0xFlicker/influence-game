import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { sendSqsMessage, type SendSqsMessageInput } from "../lib/aws-sqs.js";
import {
  localObjectStorageEnabled,
  objectStorageBucket,
  objectStorageClient,
} from "../lib/object-storage-config.js";

export type GameLaunchTrigger =
  | "game_start"
  | "werewolf_create"
  | "werewolf_lobby_start"
  | "retrospective_resume"
  | "exact_launch";

export type AsyncJobKind =
  | "episode_name"
  | "house_cut"
  | "character_reference"
  | "character_cutout_dispatch"
  | "visual_repair"
  | "audio_track"
  | "agent_screening"
  | "championship_artwork"
  | "account_deletion"
  | "conversion_delivery"
  | "render_dispatch"
  | "agent_visual_update"
  | "avatar_generation"
  | "owner_learning_review"
  | "provider_evidence_outbox"
  | "owner_learning_failure_outbox"
  | "discord_role_sync"
  | "discord_announcement"
  | "wakeup_outbox_recovery";

export interface CloudJobTransport {
  send(input: Omit<SendSqsMessageInput, "fetchFn" | "resolveCredentials">): Promise<{ messageId: string }>;
}

export interface PersistedCloudWakeup {
  id: string;
  queueUrl: string;
  delaySeconds: number;
  body: string;
  createdAt: string;
}

export interface CloudWakeupOutboxStore {
  put(entry: PersistedCloudWakeup): Promise<void>;
  list(limit?: number): Promise<PersistedCloudWakeup[]>;
  delete(id: string): Promise<void>;
}

const WAKEUP_OUTBOX_PREFIX = "wakeup-outbox/v1/";

let customTransport: CloudJobTransport | null = null;
let customOutboxStore: CloudWakeupOutboxStore | null = null;
let retryDelaysMs: readonly number[] = [50, 150];

const memoryWakeupOutbox = new Map<string, PersistedCloudWakeup>();
const inFlightDispatches = new Set<Promise<void>>();
const postCommitWakeupStorage = new AsyncLocalStorage<Array<() => Promise<void>>>();
let lastOpportunisticDrainAt = 0;

export function setCloudJobTransportForTests(transport: CloudJobTransport | null): void {
  customTransport = transport;
  if (transport === null) {
    memoryWakeupOutbox.clear();
    lastOpportunisticDrainAt = 0;
  }
}

export function setCloudWakeupOutboxStoreForTests(
  store: CloudWakeupOutboxStore | null,
  options?: { retryDelaysMs?: readonly number[] },
): void {
  customOutboxStore = store;
  retryDelaysMs = options?.retryDelaysMs ?? [50, 150];
  if (store === null) {
    memoryWakeupOutbox.clear();
    lastOpportunisticDrainAt = 0;
  }
}

function activeTransport(): CloudJobTransport {
  return customTransport ?? { send: (input) => sendSqsMessage(input) };
}

function isS3DataStorageConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.HOUSE_OBJECT_STORAGE_PROVIDER === "aws") {
    return Boolean(
      env.HOUSE_DATA_BUCKET?.trim()
      && env.HOUSE_PUBLIC_BUCKET?.trim()
      && env.HOUSE_EVIDENCE_BUCKET?.trim()
      && env.HOUSE_OBJECT_STORAGE_REGION?.trim(),
    );
  }
  try {
    if (localObjectStorageEnabled()) return true;
  } catch {
    return false;
  }
  return Boolean(
    env.LINODE_PRIVATE_CONTENT_BUCKET?.trim()
    && env.LINODE_PRIVATE_CONTENT_ENDPOINT?.trim()
    && env.LINODE_PRIVATE_CONTENT_ACCESS_KEY?.trim()
    && env.LINODE_PRIVATE_CONTENT_SECRET_KEY?.trim(),
  );
}

function createS3WakeupOutboxStore(): CloudWakeupOutboxStore {
  return {
    async put(entry) {
      const bucket = objectStorageBucket("data");
      const client = objectStorageClient("data");
      const encoded = Buffer.from(JSON.stringify(entry), "utf8");
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: `${WAKEUP_OUTBOX_PREFIX}${entry.id}.json`,
          Body: encoded,
          ContentType: "application/json",
          ChecksumSHA256: createHash("sha256").update(encoded).digest("base64"),
        }),
      );
    },
    async list(limit = 50) {
      const bucket = objectStorageBucket("data");
      const client = objectStorageClient("data");
      const listed = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: WAKEUP_OUTBOX_PREFIX,
          MaxKeys: Math.max(1, Math.min(limit, 200)),
        }),
      );
      const keys = (listed.Contents ?? [])
        .map((obj) => obj.Key)
        .filter((key): key is string => Boolean(key && key.endsWith(".json")));
      if (keys.length === 0) return [];
      const entries: PersistedCloudWakeup[] = [];
      for (const key of keys) {
        try {
          const obj = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
          if (!obj.Body) continue;
          const parsed = JSON.parse(await obj.Body.transformToString("utf-8")) as PersistedCloudWakeup;
          if (
            parsed
            && typeof parsed.id === "string"
            && typeof parsed.queueUrl === "string"
            && typeof parsed.body === "string"
            && typeof parsed.delaySeconds === "number"
          ) {
            entries.push(parsed);
          }
        } catch (error) {
          const code = error && typeof error === "object" && "name" in error
            ? String((error as { name?: unknown }).name)
            : "";
          const status = error && typeof error === "object" && "$metadata" in error
            ? (error.$metadata as { httpStatusCode?: number }).httpStatusCode
            : undefined;
          if (code === "NoSuchKey" || status === 404) continue;
          throw error;
        }
      }
      return entries;
    },
    async delete(id) {
      const bucket = objectStorageBucket("data");
      const client = objectStorageClient("data");
      await client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: `${WAKEUP_OUTBOX_PREFIX}${id}.json`,
        }),
      );
    },
  };
}

function activeOutboxStore(env: NodeJS.ProcessEnv = process.env): CloudWakeupOutboxStore | null {
  if (customOutboxStore) return customOutboxStore;
  if (isS3DataStorageConfigured(env)) return createS3WakeupOutboxStore();
  return null;
}

function trackDispatch(promise: Promise<void>): void {
  const tracked = promise.finally(() => {
    inFlightDispatches.delete(tracked);
  });
  inFlightDispatches.add(tracked);
}

/**
 * Buffers all `fireAndForgetAsyncJob` / `fireAndForgetDiscordRoleSync` calls made
 * inside a database transaction and dispatches them only after the outer
 * transaction commits (discarding buffered wakeups on rollback).
 */
export async function withPostCommitCloudWakeups<T>(fn: () => Promise<T>): Promise<T> {
  const existing = postCommitWakeupStorage.getStore();
  if (existing) {
    return withNestedCloudWakeupScope(fn);
  }
  const staged: Array<() => Promise<void>> = [];
  const result = await postCommitWakeupStorage.run(staged, fn);
  if (staged.length > 0) {
    const flushPromise = Promise.all(staged.map((run) => run())).then(() => undefined);
    trackDispatch(flushPromise);
    await flushPromise;
  }
  return result;
}

/**
 * Isolates wakeups buffered inside a nested savepoint (`tx.transaction(...)`) so
 * a savepoint rollback discards its staged wakeups while a savepoint commit
 * promotes them to the enclosing transaction's buffer.
 */
export async function withNestedCloudWakeupScope<T>(fn: () => Promise<T>): Promise<T> {
  const parent = postCommitWakeupStorage.getStore();
  if (!parent) {
    return withPostCommitCloudWakeups(fn);
  }
  const nested: Array<() => Promise<void>> = [];
  const result = await postCommitWakeupStorage.run(nested, fn);
  parent.push(...nested);
  return result;
}

async function sendWithRetryOrPersist(
  spec: { queueUrl: string; delaySeconds: number; body: string },
  label: string,
  meta: Record<string, unknown>,
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const transport = activeTransport();
  let lastError: unknown;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      await transport.send(spec);
      return;
    } catch (error) {
      lastError = error;
      const delay = retryDelaysMs[attempt];
      if (delay !== undefined && delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  const entry: PersistedCloudWakeup = {
    id: randomUUID(),
    queueUrl: spec.queueUrl,
    delaySeconds: spec.delaySeconds,
    body: spec.body,
    createdAt: new Date().toISOString(),
  };

  const store = activeOutboxStore(env);
  if (store) {
    try {
      await store.put(entry);
      console.warn(`[cloud-job-dispatcher] ${label} failed; persisted wakeup to recovery outbox`, {
        ...meta,
        outboxId: entry.id,
        error: lastError instanceof Error ? lastError.message : String(lastError),
      });
      return;
    } catch (storeError) {
      console.warn(`[cloud-job-dispatcher] ${label} S3 recovery outbox write failed; retaining in memory`, {
        ...meta,
        outboxId: entry.id,
        sendError: lastError instanceof Error ? lastError.message : String(lastError),
        storeError: storeError instanceof Error ? storeError.message : String(storeError),
      });
    }
  } else {
    console.warn(`[cloud-job-dispatcher] ${label} failed; retaining wakeup in memory outbox`, {
      ...meta,
      outboxId: entry.id,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
  }
  memoryWakeupOutbox.set(entry.id, entry);
}

/**
 * Drains failed initial wakeups from the in-memory fallback and the S3 recovery
 * outbox (`wakeup-outbox/v1/`) back to SQS. Performs zero database queries when
 * called from the scheduled recovery check, preserving Aurora 0-ACU auto-pause.
 */
export async function drainCloudWakeupOutbox(options: {
  limit?: number;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<{ drained: number; remaining: number }> {
  const transport = activeTransport();
  const store = activeOutboxStore(options.env);
  let drained = 0;
  let failed = 0;

  for (const [id, entry] of [...memoryWakeupOutbox.entries()]) {
    try {
      await transport.send({
        queueUrl: entry.queueUrl,
        delaySeconds: entry.delaySeconds,
        body: entry.body,
      });
      memoryWakeupOutbox.delete(id);
      drained += 1;
    } catch {
      if (store) {
        try {
          await store.put(entry);
          memoryWakeupOutbox.delete(id);
        } catch {
          // Retain in memory for next pass
        }
      }
      failed += 1;
    }
  }

  if (store) {
    const persisted = await store.list(options.limit ?? 50);
    for (const entry of persisted) {
      try {
        await transport.send({
          queueUrl: entry.queueUrl,
          delaySeconds: entry.delaySeconds,
          body: entry.body,
        });
        await store.delete(entry.id);
        drained += 1;
      } catch {
        failed += 1;
      }
    }
  }

  return {
    drained,
    remaining: memoryWakeupOutbox.size + failed,
  };
}

/**
 * Awaits all in-flight async wakeup dispatches before a Lambda HTTP or SQS
 * invocation freezes, and opportunistically retries any in-memory outbox items.
 */
export async function flushPendingCloudDispatches(): Promise<void> {
  while (inFlightDispatches.size > 0) {
    await Promise.allSettled([...inFlightDispatches]);
  }
  if (memoryWakeupOutbox.size > 0 && Date.now() - lastOpportunisticDrainAt >= 1_000) {
    lastOpportunisticDrainAt = Date.now();
    await drainCloudWakeupOutbox().catch(() => undefined);
  }
}

export function configuredGameLaunchQueueUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.HOUSE_GAME_LAUNCH_QUEUE_URL?.trim();
  return url ? url : null;
}

export function configuredAsyncJobsQueueUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.HOUSE_ASYNC_JOBS_QUEUE_URL?.trim();
  return url ? url : null;
}

export async function enqueueGameLaunchIfConfigured(
  gameId: string,
  trigger: GameLaunchTrigger,
  options: {
    phase?: "pre_commit" | "committed";
    delaySeconds?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<boolean> {
  const queueUrl = configuredGameLaunchQueueUrl(options.env);
  if (!queueUrl) return false;

  await activeTransport().send({
    queueUrl,
    delaySeconds: options.delaySeconds ?? 0,
    body: JSON.stringify({
      schema: "house.game-launch.v1",
      gameId,
      trigger,
      phase: options.phase ?? "committed",
      requestedAt: new Date().toISOString(),
    }),
  });
  return true;
}

/**
 * Crash-safe SQS game launch without a 24/7 DB outbox poller:
 * 1. Sends a 3-second delayed `pre_commit` message before the DB transition so
 *    even if the API process dies immediately after DB commit, `GameLauncher`
 *    still wakes and launches the game (dropping no-ops if DB rolled back).
 * 2. Sends an immediate `committed` message after commit for sub-100ms wakeup;
 *    `HouseGameTasks` DynamoDB deduplicates both messages atomically.
 */
export async function withCloudGameLaunch<T>(
  gameId: string,
  trigger: GameLaunchTrigger,
  executeTransition: () => Promise<T>,
  shouldDispatchCommitted: (result: T) => boolean = () => true,
): Promise<T> {
  const queueUrl = configuredGameLaunchQueueUrl();
  if (!queueUrl) {
    return executeTransition();
  }

  await enqueueGameLaunchIfConfigured(gameId, trigger, {
    phase: "pre_commit",
    delaySeconds: 3,
  });
  const result = await executeTransition();
  if (shouldDispatchCommitted(result)) {
    try {
      await enqueueGameLaunchIfConfigured(gameId, trigger, {
        phase: "committed",
        delaySeconds: 0,
      });
    } catch (error) {
      // The durable pre_commit SQS message is already accepted and will wake GameLauncher.
      console.warn("[cloud-job-dispatcher] Immediate post-commit game launch hint failed; relying on pre-commit SQS delivery", {
        gameId,
        trigger,
        error,
      });
    }
  }
  return result;
}

export async function enqueueAsyncJobIfConfigured(
  kind: AsyncJobKind,
  targetId: string,
  options: {
    delaySeconds?: number;
    payload?: Record<string, unknown>;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<boolean> {
  const queueUrl = configuredAsyncJobsQueueUrl(options.env);
  if (!queueUrl) return false;

  await activeTransport().send({
    queueUrl,
    delaySeconds: Math.max(0, Math.min(900, Math.ceil(options.delaySeconds ?? 0))),
    body: JSON.stringify({
      schema: "house.async-job.v1",
      kind,
      targetId,
      ...(options.payload ? { payload: options.payload } : {}),
      requestedAt: new Date().toISOString(),
    }),
  });
  return true;
}

/**
 * Enqueues a long-running background job (e.g. `owner_learning_review` using
 * OpenAI Flex processing that can exceed Lambda's 15m ceiling) onto the Fargate
 * launcher queue (`house-game-launch`) so `GameLauncher` deduplicates by
 * `job:${jobKind}:${targetId}` and starts `dist/run-job.js` on a 0.25 vCPU task.
 */
export async function enqueueFargateJobIfConfigured(
  jobKind: AsyncJobKind,
  targetId: string,
  options: {
    delaySeconds?: number;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<boolean> {
  const queueUrl = configuredGameLaunchQueueUrl(options.env);
  if (!queueUrl) return false;

  await activeTransport().send({
    queueUrl,
    delaySeconds: Math.max(0, Math.min(900, Math.ceil(options.delaySeconds ?? 0))),
    body: JSON.stringify({
      schema: "house.fargate-job.v1",
      jobKind,
      targetId,
      requestedAt: new Date().toISOString(),
    }),
  });
  return true;
}

/**
 * Post-commit wakeup for durable DB-backed async jobs.
 * - Automatically defers until commit when called inside `db.transaction(...)`.
 * - Tracks in-flight sends so Lambda handlers flush before freezing.
 * - Retries transient SQS errors and persists exhausted failures to the recovery
 *   outbox without failing user-facing mutations.
 */
export function fireAndForgetAsyncJob(
  kind: AsyncJobKind,
  targetId: string,
  options: {
    delaySeconds?: number;
    payload?: Record<string, unknown>;
    env?: NodeJS.ProcessEnv;
  } = {},
): void {
  const env = options.env ?? process.env;
  const fargateQueueUrl = kind === "owner_learning_review" ? configuredGameLaunchQueueUrl(env) : null;
  const asyncQueueUrl = configuredAsyncJobsQueueUrl(env);
  const queueUrl = fargateQueueUrl ?? asyncQueueUrl;
  if (!queueUrl) return;

  const clampedDelay = Math.max(0, Math.min(900, Math.ceil(options.delaySeconds ?? 0)));
  const body = fargateQueueUrl
    ? JSON.stringify({
        schema: "house.fargate-job.v1",
        jobKind: kind,
        targetId,
        requestedAt: new Date().toISOString(),
      })
    : JSON.stringify({
        schema: "house.async-job.v1",
        kind,
        targetId,
        ...(options.payload ? { payload: options.payload } : {}),
        requestedAt: new Date().toISOString(),
      });

  const execute = () =>
    sendWithRetryOrPersist(
      { queueUrl, delaySeconds: clampedDelay, body },
      "Async job SQS wakeup",
      { kind, targetId },
      env,
    );

  const txBuffer = postCommitWakeupStorage.getStore();
  if (txBuffer) {
    txBuffer.push(execute);
    return;
  }
  trackDispatch(execute());
}

export function fireAndForgetDiscordRoleSync(
  targetId: string,
  options: { delaySeconds?: number; env?: NodeJS.ProcessEnv } = {},
): void {
  const env = options.env ?? process.env;
  const queueUrl = env.HOUSE_DISCORD_ROLE_SYNC_QUEUE_URL?.trim();
  if (!queueUrl) return;
  const clampedDelay = Math.max(0, Math.min(900, Math.ceil(options.delaySeconds ?? 0)));
  const body = JSON.stringify({
    schema: "house.discord-role-sync.v1",
    targetId,
    requestedAt: new Date().toISOString(),
  });

  const execute = () =>
    sendWithRetryOrPersist(
      { queueUrl, delaySeconds: clampedDelay, body },
      "Discord role-sync SQS wakeup",
      { targetId },
      env,
    );

  const txBuffer = postCommitWakeupStorage.getStore();
  if (txBuffer) {
    txBuffer.push(execute);
    return;
  }
  trackDispatch(execute());
}

export async function enqueueDiscordAnnouncementIfConfigured(
  gameId: string,
  kind: "start" | "finish",
  options: { delaySeconds?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const queueUrl = env.HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL?.trim();
  if (!queueUrl) return false;
  const clampedDelay = Math.max(0, Math.min(900, Math.ceil(options.delaySeconds ?? 0)));
  await activeTransport().send({
    queueUrl,
    delaySeconds: clampedDelay,
    body: JSON.stringify({
      schema: "house.discord-announcement.v1",
      gameId,
      kind,
      requestedAt: new Date().toISOString(),
    }),
  });
  return true;
}

export function fireAndForgetDiscordAnnouncement(
  gameId: string,
  kind: "start" | "finish",
  options: { delaySeconds?: number; env?: NodeJS.ProcessEnv } = {},
): void {
  const env = options.env ?? process.env;
  const queueUrl = env.HOUSE_DISCORD_ANNOUNCEMENTS_QUEUE_URL?.trim();
  if (!queueUrl) return;
  const clampedDelay = Math.max(0, Math.min(900, Math.ceil(options.delaySeconds ?? 0)));
  const body = JSON.stringify({
    schema: "house.discord-announcement.v1",
    gameId,
    kind,
    requestedAt: new Date().toISOString(),
  });

  const execute = () =>
    sendWithRetryOrPersist(
      { queueUrl, delaySeconds: clampedDelay, body },
      "Discord announcement SQS wakeup",
      { gameId, kind },
      env,
    );

  const txBuffer = postCommitWakeupStorage.getStore();
  if (txBuffer) {
    txBuffer.push(execute);
    return;
  }
  trackDispatch(execute());
}
