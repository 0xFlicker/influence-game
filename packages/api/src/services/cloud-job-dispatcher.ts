import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DrizzleDB } from "../db";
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

export const puzzlerLibraryJobKinds = ["puzzler_portable_package", "puzzler_build", "puzzler_replay"] as const;
export type PuzzlerLibraryJobKind = (typeof puzzlerLibraryJobKinds)[number];
export function isPuzzlerLibraryJob(kind: string): kind is PuzzlerLibraryJobKind {
  return puzzlerLibraryJobKinds.some(value => value === kind);
}

export type AsyncJobKind =
  | PuzzlerLibraryJobKind
  | "episode_name"
  | "house_cut"
  | "character_reference"
  | "character_cutout_dispatch"
  | "visual_repair"
  | "audio_track"
  | "audio_clip_retake"
  | "agent_screening"
  | "championship_artwork"
  | "account_deletion"
  | "conversion_delivery"
  | "render_prepare"
  | "render_dispatch"
  | "agent_visual_update"
  | "avatar_generation"
  | "owner_learning_review"
  | "owner_learning_evidence_prewarm"
  | "provider_evidence_outbox"
  | "owner_learning_failure_outbox"
  | "discord_role_sync"
  | "discord_announcement"
  | "wakeup_outbox_recovery"
  | "public_projection_refresh"
  | "auth_state_snapshot_sync"
  | "auth_state_owner_learning_sync"
  | "auth_state_shell_sync"
  | "web_push_delivery"
  | "agent_memory_compaction"
  | "watch_state_flush";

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
  listPage?(limit?: number): Promise<{ entries: PersistedCloudWakeup[]; truncated: boolean }>;
  delete(id: string): Promise<void>;
}

const WAKEUP_OUTBOX_PREFIX = "wakeup-outbox/v1/";
const WAKEUP_OUTBOX_QUARANTINE_PREFIX = "wakeup-outbox/quarantine/v1/";

let customTransport: CloudJobTransport | null = null;
let customOutboxStore: CloudWakeupOutboxStore | null = null;
let retryDelaysMs: readonly number[] = [50, 150];

interface PostCommitScope {
  rootDb?: DrizzleDB;
  staged: Array<() => Promise<void>>;
  tasks: Map<string, (db: DrizzleDB) => Promise<void>>;
}

const memoryWakeupOutbox = new Map<string, PersistedCloudWakeup>();
const inFlightDispatches = new Set<Promise<void>>();
const postCommitWakeupStorage = new AsyncLocalStorage<PostCommitScope>();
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

function isValidPersistedCloudWakeup(parsed: unknown): parsed is PersistedCloudWakeup {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const candidate = parsed as Record<string, unknown>;
  return (
    typeof candidate.id === "string"
    && candidate.id.length > 0
    && typeof candidate.queueUrl === "string"
    && candidate.queueUrl.length > 0
    && typeof candidate.body === "string"
    && candidate.body.length > 0
    && typeof candidate.delaySeconds === "number"
    && Number.isFinite(candidate.delaySeconds)
  );
}

async function quarantineCorruptWakeupObject(
  client: { send(command: unknown): Promise<unknown> },
  bucket: string,
  key: string,
  rawBody: string,
): Promise<void> {
  const leaf = key.startsWith(WAKEUP_OUTBOX_PREFIX)
    ? key.slice(WAKEUP_OUTBOX_PREFIX.length)
    : key.replace(/\//g, "_");
  const quarantineKey = `${WAKEUP_OUTBOX_QUARANTINE_PREFIX}${leaf}`;
  try {
    const encoded = Buffer.from(rawBody, "utf8");
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: quarantineKey,
        Body: encoded,
        ContentType: "application/octet-stream",
        ChecksumSHA256: createHash("sha256").update(encoded).digest("base64"),
      }),
    );
    await client.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
    );
  } catch (quarantineError) {
    console.error("[cloud-job-dispatcher] Failed to quarantine corrupt S3 wakeup outbox object", {
      bucket,
      key,
      quarantineKey,
      error: quarantineError instanceof Error ? quarantineError.message : String(quarantineError),
    });
  }
}

export function createS3WakeupOutboxStore(options: {
  client?: { send(command: unknown): Promise<unknown> };
  bucket?: string;
} = {}): CloudWakeupOutboxStore {
  const resolveBucket = () => options.bucket ?? objectStorageBucket("data");
  const resolveClient = () =>
    options.client ?? (objectStorageClient("data") as unknown as { send(command: unknown): Promise<unknown> });

  const store: CloudWakeupOutboxStore = {
    async put(entry) {
      const bucket = resolveBucket();
      const client = resolveClient();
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
    async listPage(limit = 50) {
      const bucket = resolveBucket();
      const client = resolveClient();
      const listed = (await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: WAKEUP_OUTBOX_PREFIX,
          MaxKeys: Math.max(1, Math.min(limit, 200)),
        }),
      )) as { Contents?: Array<{ Key?: string }>; IsTruncated?: boolean };
      const truncated = Boolean(listed.IsTruncated);
      const keys = (listed.Contents ?? [])
        .map((obj) => obj.Key)
        .filter((key): key is string =>
          Boolean(
            key
              && key.startsWith(WAKEUP_OUTBOX_PREFIX)
              && !key.slice(WAKEUP_OUTBOX_PREFIX.length).includes("/")
              && key.endsWith(".json"),
          ),
        );
      if (keys.length === 0) return { entries: [], truncated };
      const entries: PersistedCloudWakeup[] = [];
      for (const key of keys) {
        let rawText: string;
        try {
          const obj = (await client.send(
            new GetObjectCommand({ Bucket: bucket, Key: key }),
          )) as { Body?: { transformToString(encoding: string): Promise<string> } };
          if (!obj.Body) continue;
          rawText = await obj.Body.transformToString("utf-8");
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

        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch (parseError) {
          console.error(
            "[cloud-job-dispatcher] Corrupt JSON in S3 wakeup outbox; quarantining and skipping object",
            {
              bucket,
              key,
              error: parseError instanceof Error ? parseError.message : String(parseError),
            },
          );
          await quarantineCorruptWakeupObject(client, bucket, key, rawText);
          continue;
        }

        if (!isValidPersistedCloudWakeup(parsed)) {
          console.error(
            "[cloud-job-dispatcher] Invalid wakeup payload in S3 wakeup outbox; quarantining and skipping object",
            { bucket, key },
          );
          await quarantineCorruptWakeupObject(client, bucket, key, rawText);
          continue;
        }

        entries.push(parsed);
      }
      return { entries, truncated };
    },
    async list(limit = 50) {
      const page = await store.listPage!(limit);
      return page.entries;
    },
    async delete(id) {
      const bucket = resolveBucket();
      const client = resolveClient();
      await client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: `${WAKEUP_OUTBOX_PREFIX}${id}.json`,
        }),
      );
    },
  };

  return store;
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
 * Buffers all `fireAndForgetAsyncJob` / `fireAndForgetDiscordRoleSync` calls
 * and deduplicated post-commit database sync tasks made inside a database
 * transaction, dispatching them only after the outer transaction commits
 * (discarding buffered entries on rollback).
 */
export async function withPostCommitCloudWakeups<T>(
  fn: () => Promise<T>,
  rootDb?: DrizzleDB,
): Promise<T> {
  const existing = postCommitWakeupStorage.getStore();
  if (existing) {
    return withNestedCloudWakeupScope(fn);
  }
  const scope: PostCommitScope = {
    rootDb,
    staged: [],
    tasks: new Map(),
  };
  const result = await postCommitWakeupStorage.run(scope, fn);
  const runners: Array<() => Promise<void>> = [...scope.staged];
  if (scope.rootDb && scope.tasks.size > 0) {
    const dbForTasks = scope.rootDb;
    for (const [taskKey, task] of scope.tasks.entries()) {
      runners.push(() =>
        task(dbForTasks).catch((error) => {
          console.error(
            `[post-commit-task] Best-effort post-commit task failed (${taskKey}):`,
            error instanceof Error ? error.message : error,
          );
        }),
      );
    }
  }
  if (runners.length > 0) {
    const flushPromise = Promise.all(runners.map((run) => run())).then(() => undefined);
    trackDispatch(flushPromise);
    await flushPromise;
  }
  return result;
}

/**
 * Isolates wakeups and post-commit tasks buffered inside a nested savepoint
 * (`tx.transaction(...)`) so a savepoint rollback discards its staged entries
 * while a savepoint commit promotes them to the enclosing transaction's buffer.
 */
export async function withNestedCloudWakeupScope<T>(fn: () => Promise<T>): Promise<T> {
  const parent = postCommitWakeupStorage.getStore();
  if (!parent) {
    return withPostCommitCloudWakeups(fn);
  }
  const nested: PostCommitScope = {
    rootDb: parent.rootDb,
    staged: [],
    tasks: new Map(),
  };
  const result = await postCommitWakeupStorage.run(nested, fn);
  parent.staged.push(...nested.staged);
  for (const [key, task] of nested.tasks.entries()) {
    parent.tasks.set(key, task);
  }
  return result;
}

/**
 * Registers a deduplicated post-commit callback if currently executing inside
 * a `db.transaction(...)` scope with a root `DrizzleDB`. Returns `true` when
 * buffered for post-commit execution, or `false` when called outside a
 * transaction so the caller can execute immediately.
 */
export function registerPostCommitDbTask(
  dedupeKey: string,
  fn: (db: DrizzleDB) => Promise<void>,
): boolean {
  const scope = postCommitWakeupStorage.getStore();
  if (!scope?.rootDb) return false;
  scope.tasks.set(dedupeKey, fn);
  return true;
}

/** Tracks an out-of-band best-effort promise so Lambda awaits it before freezing. */
export function trackCloudSideEffect(promise: Promise<void>): void {
  trackDispatch(promise);
}

async function sendWithRetryOrPersist(
  spec: { queueUrl: string; delaySeconds: number; body: string },
  label: string,
  meta: Record<string, unknown>,
  env?: NodeJS.ProcessEnv,
  requireDurable = false,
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
      if (requireDurable) throw new Error(`${label} failed in both SQS and the recovery outbox`, { cause: storeError });
      console.error(`[cloud-job-dispatcher] ${label} S3 recovery outbox write failed; retaining in memory`, {
        ...meta,
        outboxId: entry.id,
        sendError: lastError instanceof Error ? lastError.message : String(lastError),
        storeError: storeError instanceof Error ? storeError.message : String(storeError),
      });
    }
  } else {
    if (requireDurable) throw new Error(`${label} failed and the recovery outbox is unavailable`, { cause: lastError });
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
  let truncated = false;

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
        } catch (storeError) {
          console.error(
            "[cloud-job-dispatcher] S3 recovery outbox write failed during drain; retaining in memory",
            {
              outboxId: entry.id,
              storeError: storeError instanceof Error ? storeError.message : String(storeError),
            },
          );
        }
      }
      failed += 1;
    }
  }

  if (store) {
    const limit = options.limit ?? 50;
    const page = store.listPage
      ? await store.listPage(limit)
      : { entries: await store.list(limit), truncated: false };
    truncated = Boolean(page.truncated);
    for (const entry of page.entries) {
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

  if (truncated) {
    await enqueueAsyncJobIfConfigured("wakeup_outbox_recovery", "continuation", {
      delaySeconds: 0,
      env: options.env,
    }).catch((error) => {
      console.error("[cloud-job-dispatcher] Failed to enqueue wakeup outbox continuation", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  return {
    drained,
    remaining: memoryWakeupOutbox.size + failed + Number(Boolean(truncated)),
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

type Transaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

/** Hold until commit or rollback. A racing delivery takes the same lock before
 * querying the committed row, so a fast launcher cannot consume the only wakeup. */
export async function lockPuzzlerAdmission(tx: Transaction, kind: PuzzlerLibraryJobKind, id: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"puzzler:" + kind + ":" + id}, 0))`);
}

function puzzlerQueue() {
  const queue = configuredGameLaunchQueueUrl();
  if (!queue && (configuredAsyncJobsQueueUrl() || process.env.HOUSE_RUNTIME_PLATFORM === "aws-lambda"
    || process.env.HOUSE_EXECUTION_PLATFORM === "aws-fargate")) throw new Error("Puzzler jobs require the House game-launch queue");
  return queue;
}

/** The launcher deduplicates active ECS tasks by (kind, targetId). Give an
 * explicit requeue a fresh launch slot when the previous task may still be
 * exiting. Every delivery still claims the original DB job under its lease. */
export async function dispatchPuzzlerJob(kind: PuzzlerLibraryJobKind, id: string, delaySeconds = 0, handoff = false) {
  const queueUrl = puzzlerQueue();
  if (!queueUrl) return; // The local execution worker claims directly from the DB.
  const jobId = puzzlerJobId(id);
  const targetId = handoff ? jobId + "." + randomUUID() : id;
  const body = JSON.stringify({ schema: "house.fargate-job.v1", jobKind: kind, targetId, requestedAt: new Date().toISOString() });
  await sendWithRetryOrPersist(
    { queueUrl, delaySeconds: Math.min(900, Math.max(0, Math.ceil(delaySeconds))), body },
    "Puzzler job dispatch", { kind, targetId }, process.env, true,
  );
}

export function puzzlerJobId(targetId: string) {
  // The launcher permits 128 characters including a 37-character handoff.
  // Never pass an empty ID to a worker, which would claim an unrelated row.
  const found = /^([a-zA-Z0-9:_-]{1,91})(?:\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/.exec(targetId);
  if (!found) throw new Error("Invalid Puzzler job target");
  return found[1]!;
}

/** Await SQS or a durable S3 wakeup before letting the admission commit. */
export async function schedulePuzzlerJob(tx: Transaction, kind: PuzzlerLibraryJobKind, id: string, handoff = false) {
  if (!puzzlerQueue()) return;
  await lockPuzzlerAdmission(tx, kind, id);
  await dispatchPuzzlerJob(kind, id, 0, handoff);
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
 * Awaited durable async job dispatch: retries SQS and falls back to the S3
 * `wakeup-outbox/v1/` bucket before resolving. Returns `"unconfigured"` when
 * `HOUSE_ASYNC_JOBS_QUEUE_URL` is absent.
 */
export async function enqueueAsyncJobWithOutboxFallback(
  kind: Exclude<AsyncJobKind, PuzzlerLibraryJobKind>,
  targetId: string,
  options: {
    delaySeconds?: number;
    payload?: Record<string, unknown>;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<"queued" | "unconfigured"> {
  const env = options.env ?? process.env;
  const asyncQueueUrl = configuredAsyncJobsQueueUrl(env);
  if (!asyncQueueUrl) return "unconfigured";

  const clampedDelay = Math.max(0, Math.min(900, Math.ceil(options.delaySeconds ?? 0)));
  const body = JSON.stringify({
    schema: "house.async-job.v1",
    kind,
    targetId,
    ...(options.payload ? { payload: options.payload } : {}),
    requestedAt: new Date().toISOString(),
  });

  await sendWithRetryOrPersist(
    { queueUrl: asyncQueueUrl, delaySeconds: clampedDelay, body },
    "Async job SQS wakeup",
    { kind, targetId },
    env,
    true,
  );
  return "queued";
}

/**
 * Post-commit wakeup for durable DB-backed async jobs.
 * - Automatically defers until commit when called inside `db.transaction(...)`.
 * - Tracks in-flight sends so Lambda handlers flush before freezing.
 * - Retries transient SQS errors and persists exhausted failures to the recovery
 *   outbox without failing user-facing mutations.
 */
export function fireAndForgetAsyncJob(
  kind: Exclude<AsyncJobKind, PuzzlerLibraryJobKind>,
  targetId: string,
  options: {
    delaySeconds?: number;
    payload?: Record<string, unknown>;
    env?: NodeJS.ProcessEnv;
  } = {},
): void {
  const env = options.env ?? process.env;
  const asyncQueueUrl = configuredAsyncJobsQueueUrl(env);
  if (!asyncQueueUrl) return;

  const clampedDelay = Math.max(0, Math.min(900, Math.ceil(options.delaySeconds ?? 0)));
  const body = JSON.stringify({
    schema: "house.async-job.v1",
    kind,
    targetId,
    ...(options.payload ? { payload: options.payload } : {}),
    requestedAt: new Date().toISOString(),
  });

  const execute = () =>
    sendWithRetryOrPersist(
      { queueUrl: asyncQueueUrl, delaySeconds: clampedDelay, body },
      "Async job SQS wakeup",
      { kind, targetId },
      env,
    );

  const txBuffer = postCommitWakeupStorage.getStore();
  if (txBuffer) {
    txBuffer.staged.push(execute);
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
    txBuffer.staged.push(execute);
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

  const txScope = postCommitWakeupStorage.getStore();
  if (txScope) {
    txScope.staged.push(execute);
    return;
  }
  trackDispatch(execute());
}
