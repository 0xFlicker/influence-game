import { sendSqsMessage, type SendSqsMessageInput } from "../lib/aws-sqs.js";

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
  | "discord_announcement";

export interface CloudJobTransport {
  send(input: Omit<SendSqsMessageInput, "fetchFn" | "resolveCredentials">): Promise<{ messageId: string }>;
}

let customTransport: CloudJobTransport | null = null;

export function setCloudJobTransportForTests(transport: CloudJobTransport | null): void {
  customTransport = transport;
}

function activeTransport(): CloudJobTransport {
  return customTransport ?? { send: (input) => sendSqsMessage(input) };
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
    delaySeconds: options.delaySeconds ?? 0,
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
    delaySeconds: options.delaySeconds ?? 0,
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
 * Best-effort post-commit wakeup for durable DB-backed async jobs. Never throws
 * into a user-facing HTTP mutation if SQS is unconfigured or transiently unavailable.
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
  const dispatch = kind === "owner_learning_review"
    ? enqueueFargateJobIfConfigured(kind, targetId, options).then(async (sentToFargate) => {
        if (sentToFargate) return true;
        return enqueueAsyncJobIfConfigured(kind, targetId, options);
      })
    : enqueueAsyncJobIfConfigured(kind, targetId, options);
  void dispatch.catch((error) => {
    console.warn("[cloud-job-dispatcher] Async job SQS wakeup failed", {
      kind,
      targetId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export function fireAndForgetDiscordRoleSync(
  targetId: string,
  options: { delaySeconds?: number; env?: NodeJS.ProcessEnv } = {},
): void {
  const env = options.env ?? process.env;
  const queueUrl = env.HOUSE_DISCORD_ROLE_SYNC_QUEUE_URL?.trim();
  if (!queueUrl) return;
  const clampedDelay = Math.max(0, Math.min(900, Math.ceil(options.delaySeconds ?? 0)));
  void activeTransport()
    .send({
      queueUrl,
      delaySeconds: clampedDelay,
      body: JSON.stringify({
        schema: "house.discord-role-sync.v1",
        targetId,
        requestedAt: new Date().toISOString(),
      }),
    })
    .catch((error) => {
      console.warn("[cloud-job-dispatcher] Discord role-sync SQS wakeup failed", {
        targetId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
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
  void enqueueDiscordAnnouncementIfConfigured(gameId, kind, options).catch((error) => {
    console.warn("[cloud-job-dispatcher] Discord announcement SQS wakeup failed", {
      gameId,
      kind,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
