import { actorProviderManifest, resolveProviderManifestFromGameConfig } from "@influence/engine";
import { and, asc, eq, gt, isNotNull, ne, sql } from "drizzle-orm";
import {
  closeDB,
  createDB,
  schema,
  waitForDatabaseReady,
  type DrizzleDB,
} from "../db/index.js";
import {
  hasCloudWsConnections,
  isCloudWsPushActive,
  pushToGameWsConnections,
} from "../lib/aws-dynamodb-ws.js";
import {
  resolveAwsRuntimeCredentials,
  signAwsV4Request,
  type AwsCredentialResolver,
} from "../lib/aws-sigv4.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import type { AudioProvider } from "../services/audio-provider.js";
import { runAudioTrack } from "../services/audio-tracks.js";
import {
  enqueueAsyncJobIfConfigured,
  enqueueGameLaunchIfConfigured,
  fireAndForgetDiscordAnnouncement,
  flushPendingCloudDispatches,
} from "../services/cloud-job-dispatcher.js";
import {
  configuredDiscordAnnouncementChannel,
  enqueueDiscordAnnouncement,
} from "../services/discord-announcement-jobs.js";
import {
  computeLeaseConflictDelaySeconds,
  launchExactGameWithOutcome,
  type ExactLocalLaunchResult,
} from "../services/game-launch.js";
import { abortAllGames, isGameRunning, waitForGameCompletion } from "../services/game-lifecycle.js";
import { FARGATE_OWNER_LEASE_MS, renewGameRunOwner } from "../services/game-ownership.js";
import {
  getDueGamePublicationHead,
  readDueGamePublications,
} from "../services/game-publications.js";
import {
  isViewerGame,
  storedGameVisibility,
  viewerGameAvailable,
} from "../services/game-visibility.js";
import { getGameWatchState } from "../services/game-watch-state.js";
import { flushPendingPublicProjectionRefreshes } from "../services/public-read-projections.js";
import * as wsManagerModule from "../services/ws-manager.js";

export interface SingleGameRunOutcome {
  gameId: string;
  finalStatus: string | null;
  providerRetryReadyAt: string | null;
}

export interface GameTasksDynamoTransport {
  updateProviderRetryReadyAt(input: {
    tableName: string;
    gameId: string;
    readyAt: string;
    updatedAt: string;
  }): Promise<"updated" | "slot_missing">;
}

type WsManagerWithOptionalCloudHooks = typeof wsManagerModule & {
  readonly disconnectCloudGameSockets?: (gameId: string) => Promise<void>;
  readonly flushPendingCloudWsPushes?: () => Promise<void>;
};

const defaultCloudWsHooks: WsManagerWithOptionalCloudHooks = wsManagerModule;
let customGameTasksDynamoTransport: GameTasksDynamoTransport | null = null;
let customCloudWsHooks: {
  disconnectCloudGameSockets?: (gameId: string) => Promise<void>;
  flushPendingCloudWsPushes?: () => Promise<void>;
} | null = null;

export function setGameTasksDynamoTransportForTests(
  transport: GameTasksDynamoTransport | null,
): void {
  customGameTasksDynamoTransport = transport;
}

export function setSingleGameCloudWsHooksForTests(
  hooks: {
    disconnectCloudGameSockets?: (gameId: string) => Promise<void>;
    flushPendingCloudWsPushes?: () => Promise<void>;
  } | null,
): void {
  customCloudWsHooks = hooks;
}

function activeCloudWsHooks() {
  return customCloudWsHooks ?? defaultCloudWsHooks;
}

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

function parseGameId(argv: string[], env: NodeJS.ProcessEnv): string {
  const flagIdx = argv.indexOf("--game-id");
  const fromFlag = flagIdx >= 0 ? argv[flagIdx + 1] : undefined;
  const inline = argv.find((arg) => arg.startsWith("--game-id="))?.slice("--game-id=".length);
  const candidate = (fromFlag ?? inline ?? env.GAME_ID ?? "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate)) {
    throw new Error("A valid UUID GAME_ID or --game-id=<uuid> is required");
  }
  return candidate.toLowerCase();
}

function parseActiveProviderRetryReadyAt(
  status: string | null | undefined,
  rawConfig: string | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (status !== "in_progress" || !rawConfig) return null;
  try {
    const parsed = JSON.parse(rawConfig) as {
      providerRetry?: { readyAt?: unknown } | null;
    };
    const readyAt = parsed.providerRetry?.readyAt;
    if (typeof readyAt === "string") {
      const readyMs = Date.parse(readyAt);
      if (Number.isFinite(readyMs) && readyMs > nowMs) {
        return readyAt;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function createSigV4GameTasksDynamoTransport(options: {
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  resolveCredentials?: AwsCredentialResolver;
} = {}): GameTasksDynamoTransport {
  const env = options.env ?? process.env;
  const region = (
    env.AWS_REGION
    ?? env.AWS_DEFAULT_REGION
    ?? env.HOUSE_OBJECT_STORAGE_REGION
    ?? "us-west-1"
  ).trim();
  const fetchFn = options.fetchFn ?? fetch;
  const resolveCredentials = options.resolveCredentials ?? resolveAwsRuntimeCredentials;
  const endpoint = `https://dynamodb.${region}.amazonaws.com/`;

  return {
    async updateProviderRetryReadyAt({ tableName, gameId, readyAt, updatedAt }) {
      const body = JSON.stringify({
        TableName: tableName,
        Key: {
          gameId: { S: gameId },
        },
        UpdateExpression: "SET providerRetryReadyAt = :readyAt, updatedAt = :now",
        ConditionExpression: "attribute_exists(gameId)",
        ExpressionAttributeValues: {
          ":readyAt": { S: readyAt },
          ":now": { S: updatedAt },
        },
      });

      let lastError: unknown;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const credentials = await resolveCredentials(region);
          const signed = signAwsV4Request({
            method: "POST",
            url: endpoint,
            region,
            service: "dynamodb",
            headers: {
              "content-type": "application/x-amz-json-1.0",
              "x-amz-target": "DynamoDB_20120810.UpdateItem",
            },
            body,
            credentials,
          });
          const response = await fetchFn(signed.url, {
            method: "POST",
            headers: signed.headers,
            body,
            signal: AbortSignal.timeout(10_000),
          });
          if (response.ok) {
            return "updated";
          }
          const detail = await response.text().catch(() => "");
          if (
            response.status === 400
            && detail.includes("ConditionalCheckFailedException")
          ) {
            return "slot_missing";
          }
          throw new Error(
            `DynamoDB UpdateItem on ${tableName} failed (${response.status}): ${detail.slice(0, 300)}`,
          );
        } catch (error) {
          lastError = error;
          if (attempt < 3) {
            await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
          }
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error(`Failed to update providerRetryReadyAt in ${tableName}`);
    },
  };
}

export async function syncGameTaskProviderRetryReadyAt(
  gameId: string,
  readyAt: string,
  options: {
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    resolveCredentials?: AwsCredentialResolver;
    now?: Date;
  } = {},
): Promise<"updated" | "slot_missing" | "unconfigured"> {
  const env = options.env ?? process.env;
  const tableName = env.GAME_TASKS_TABLE_NAME?.trim();
  if (!tableName) return "unconfigured";

  const transport =
    customGameTasksDynamoTransport ?? createSigV4GameTasksDynamoTransport(options);
  return transport.updateProviderRetryReadyAt({
    tableName,
    gameId,
    readyAt,
    updatedAt: (options.now ?? new Date()).toISOString(),
  });
}

async function resolveWerewolfCircuitCooldownDelaySeconds(
  db: DrizzleDB,
  rawConfig: string,
  nowMs = Date.now(),
): Promise<number | null> {
  const openRows = await db
    .select({
      providerProfileId: schema.providerHealthStates.providerProfileId,
      catalogId: schema.providerHealthStates.catalogId,
      cooldownUntil: schema.providerHealthStates.cooldownUntil,
    })
    .from(schema.providerHealthStates)
    .where(ne(schema.providerHealthStates.state, "closed"));
  if (openRows.length === 0) return null;

  let relevantProviders = new Set<string>();
  let relevantCatalogIds = new Set<string>();
  try {
    const config = JSON.parse(rawConfig) as Record<string, unknown>;
    const entries = [
      ...resolveProviderManifestFromGameConfig(config),
      ...actorProviderManifest(config, { role: "house" }),
    ];
    relevantProviders = new Set(entries.map((entry) => entry.providerProfile.id));
    relevantCatalogIds = new Set(entries.map((entry) => entry.catalogId));
  } catch {
    // Fall back to considering all open provider health rows.
  }

  const matching = openRows.filter((row) => {
    if (relevantProviders.size === 0 && relevantCatalogIds.size === 0) return true;
    return (
      relevantProviders.has(row.providerProfileId)
      || (row.catalogId !== null && relevantCatalogIds.has(row.catalogId))
    );
  });
  const candidates = matching.length > 0 ? matching : openRows;

  const futureCooldowns = candidates
    .map((row) => (row.cooldownUntil ? Date.parse(row.cooldownUntil) : NaN))
    .filter((ms) => Number.isFinite(ms) && ms > nowMs);
  if (futureCooldowns.length > 0) {
    const earliestCooldownMs = Math.min(...futureCooldowns);
    const remainingSec = Math.ceil((earliestCooldownMs - nowMs) / 1000) + 1;
    return Math.min(900, Math.max(5, remainingSec));
  }

  if (candidates.some((row) => row.cooldownUntil === null)) {
    return 300;
  }
  return null;
}

export async function startSingleGamePublicationPusher(
  db: DrizzleDB,
  gameId: string,
  options: { initialCursor?: number } = {},
) {
  if (!isCloudWsPushActive()) {
    return {
      async drainRemainingAndStop(_aborted: boolean) {},
    };
  }

  let cursor = options.initialCursor ?? (await getDueGamePublicationHead(db, gameId));
  let lastWatchStateSequence = -1;
  let stopped = false;
  let inFlight: Promise<void> | null = null;

  const pushWatchStateSnapshot = async (force = false) => {
    if (!force && lastWatchStateSequence === cursor) return;
    if (!(await hasCloudWsConnections(gameId))) return;
    if (!(await viewerGameAvailable(db, gameId))) return;
    const state = await getGameWatchState(db, gameId);
    if (!state) return;
    await pushToGameWsConnections(
      gameId,
      JSON.stringify({
        type: "watch_state",
        state,
        throughPublicationSequence: cursor,
      }),
    );
    lastWatchStateSequence = cursor;
  };

  const flushOnce = async () => {
    if (!(await viewerGameAvailable(db, gameId))) return;
    let pushedPublications = false;
    while (!stopped) {
      const batch = await readDueGamePublications(db, gameId, {
        afterPublicationSequence: cursor,
        limit: 100,
      });
      if (batch.length === 0) break;
      for (const publication of batch) {
        const delivery = await pushToGameWsConnections(gameId, JSON.stringify(publication));
        if (delivery.failed > 0) {
          throw new Error(
            `Undelivered WebSocket publication ${publication.publicationSequence} for ${gameId} (${delivery.failed} unrecovered connection(s))`,
          );
        }
        cursor = publication.publicationSequence;
        pushedPublications = true;
      }
      if (batch.length < 100) break;
    }
    if (pushedPublications) {
      await pushWatchStateSnapshot();
    }
  };

  const triggerFlush = () => {
    if (stopped || inFlight) return inFlight ?? Promise.resolve();
    inFlight = flushOnce()
      .catch((error) => {
        console.warn("[run-single-game] Live publication push failed", {
          gameId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  const timer = setInterval(() => {
    void triggerFlush();
  }, 250);
  timer.unref();

  return {
    async drainRemainingAndStop(aborted: boolean) {
      clearInterval(timer);
      await inFlight;
      if (!aborted) {
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          await flushOnce();
          const [upcoming] = await db
            .select({ availableAt: schema.gamePublications.availableAt })
            .from(schema.gamePublications)
            .where(
              and(
                eq(schema.gamePublications.gameId, gameId),
                gt(schema.gamePublications.publicationSequence, cursor),
                isNotNull(schema.gamePublications.availableAt),
              ),
            )
            .orderBy(asc(schema.gamePublications.publicationSequence))
            .limit(1);
          if (!upcoming?.availableAt) break;
          const waitMs = Math.min(
            2_000,
            Math.max(50, Date.parse(upcoming.availableAt) - Date.now()),
          );
          await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
        await pushWatchStateSnapshot(true);
      }
      stopped = true;
    },
  };
}

export function startSingleGameAudioWorker(
  db: DrizzleDB,
  gameId: string,
  options: { pollMs?: number; provider?: AudioProvider } = {},
) {
  const controller = new AbortController();
  let pending: Promise<void> | null = null;
  const tick = () => {
    if (controller.signal.aborted || pending) return;
    pending = (async () => {
      while (!controller.signal.aborted) {
        const [track] = await db
          .select({ id: schema.gameAudioTracks.id })
          .from(schema.gameAudioTracks)
          .where(
            and(
              eq(schema.gameAudioTracks.gameId, gameId),
              eq(schema.gameAudioTracks.mode, "live"),
              eq(schema.gameAudioTracks.active, true),
              sql`(${schema.gameAudioTracks.status} = 'queued' OR (${schema.gameAudioTracks.status} = 'running' AND ${schema.gameAudioTracks.leaseExpiresAt} < now()))`,
            ),
          )
          .limit(1);
        if (!track) break;
        const claimed = await runAudioTrack(db, options.provider, controller.signal, track.id);
        if (!claimed) break;
      }
    })()
      .catch((error) => {
        if (!controller.signal.aborted) {
          console.warn("[run-single-game] Live audio worker iteration failed", {
            gameId,
            error: error instanceof Error ? error.name : "unknown",
          });
        }
      })
      .finally(() => {
        pending = null;
      });
  };
  const timer = setInterval(tick, options.pollMs ?? 500);
  timer.unref();
  tick();
  return {
    async stop() {
      clearInterval(timer);
      controller.abort();
      await pending;
    },
  };
}

export async function runSingleGameWorker(
  gameId: string,
  options: {
    db?: DrizzleDB;
    signal?: AbortSignal;
    start?: typeof import("../services/game-lifecycle.js").startGame;
  } = {},
): Promise<SingleGameRunOutcome> {
  if (!options.db) {
    await loadSsmEnvironmentIfConfigured();
  }
  if (process.env.GAME_TASKS_TABLE_NAME?.trim()) {
    process.env.HOUSE_EXECUTION_PLATFORM ??= "aws-fargate";
  }

  const ownsDb = !options.db;
  const db = options.db ?? createDB();

  const startupController = new AbortController();
  let stopping = false;
  const handleSignal = (signalName: string) => {
    if (stopping) return;
    stopping = true;
    console.info(
      `[run-single-game] Received ${signalName} for ${gameId}; relinquishing lease cleanly`,
    );
    startupController.abort(new Error(`Terminated by ${signalName}`));
    void abortAllGames();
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

  let publicationPusher: Awaited<ReturnType<typeof startSingleGamePublicationPusher>> | null = null;
  let audioWorker: ReturnType<typeof startSingleGameAudioWorker> | null = null;
  let fargateLeaseTimer: ReturnType<typeof setInterval> | null = null;

  const stopLeaseHeartbeat = () => {
    if (fargateLeaseTimer) {
      clearInterval(fargateLeaseTimer);
      fargateLeaseTimer = null;
    }
  };

  try {
    try {
      startupController.signal.throwIfAborted();
      await waitForDatabaseReady(db, {
        sleep: (ms) => abortableSleep(ms, startupController.signal),
      });
      startupController.signal.throwIfAborted();
    } catch (startupError) {
      if (stopping) {
        const enqueued = await enqueueGameLaunchIfConfigured(gameId, "exact_launch", {
          delaySeconds: 5,
        });
        if (!enqueued && process.env.GAME_TASKS_TABLE_NAME?.trim()) {
          throw startupError;
        }
        return {
          gameId,
          finalStatus: "in_progress",
          providerRetryReadyAt: null,
        };
      }
      throw startupError;
    }

    const [initialRow] = await db
      .select({
        status: schema.games.status,
        gameKind: schema.games.gameKind,
      })
      .from(schema.games)
      .where(eq(schema.games.id, gameId));

    if (!initialRow) {
      console.info("[run-single-game] Game row does not exist; exiting cleanly", { gameId });
      return { gameId, finalStatus: null, providerRetryReadyAt: null };
    }
    if (initialRow.status !== "in_progress") {
      console.info("[run-single-game] Game is not in_progress; exiting cleanly", {
        gameId,
        status: initialRow.status,
      });
      return { gameId, finalStatus: initialRow.status, providerRetryReadyAt: null };
    }

    // Puzzler uses its accepted event journal and operator-scoped scene source.
    const usesPublications = initialRow.gameKind !== "puzzler";
    const initialPublicationCursor = usesPublications ? await getDueGamePublicationHead(db, gameId) : 0;

    let launchResult: ExactLocalLaunchResult;
    try {
      launchResult = await launchExactGameWithOutcome(db, gameId, {
        signal: startupController.signal,
        allowInactiveNoop: true,
        ...(options.start ? { start: options.start } : {}),
      });
    } catch (launchError) {
      if (stopping) {
        const enqueued = await enqueueGameLaunchIfConfigured(gameId, "exact_launch", {
          delaySeconds: 5,
        });
        if (!enqueued && process.env.GAME_TASKS_TABLE_NAME?.trim()) {
          throw launchError;
        }
        return {
          gameId,
          finalStatus: "in_progress",
          providerRetryReadyAt: null,
        };
      }
      throw launchError;
    }

    if (launchResult.outcome === "not_found") {
      console.info("[run-single-game] Game disappeared before claim; exiting cleanly", { gameId });
      return { gameId, finalStatus: null, providerRetryReadyAt: null };
    }
    if (launchResult.outcome === "already_completed") {
      console.info("[run-single-game] Game already completed before claim; exiting cleanly", {
        gameId,
      });
      return { gameId, finalStatus: "completed", providerRetryReadyAt: null };
    }
    if (launchResult.outcome === "not_in_progress") {
      console.info("[run-single-game] Game transitioned out of in_progress before claim", {
        gameId,
        status: launchResult.status,
      });
      return { gameId, finalStatus: launchResult.status, providerRetryReadyAt: null };
    }
    if (launchResult.outcome === "adoption_conflict") {
      console.info(
        "[run-single-game] Game owned by another active lease; scheduled post-expiry wakeup",
        {
          gameId,
          leaseExpiresAt: launchResult.leaseExpiresAt,
          delaySeconds: launchResult.delaySeconds,
        },
      );
      return { gameId, finalStatus: "in_progress", providerRetryReadyAt: null };
    }
    if (launchResult.outcome === "repair_required") {
      console.warn(
        "[run-single-game] Game requires operator repair; skipping automatic relaunch",
        {
          gameId,
          detail: launchResult.detail ?? null,
        },
      );
      return { gameId, finalStatus: "in_progress", providerRetryReadyAt: null };
    }

    if (launchResult.outcome === "adopted" || launchResult.outcome === "already_running") {
      // The Puzzler controller also serves the local worker. Its heartbeat
      // stops before the post-result Watch warmup closes out this task.
      if (
        initialRow.gameKind !== "puzzler"
        && launchResult.outcome === "adopted"
        && launchResult.ownerEpoch
        && process.env.HOUSE_EXECUTION_PLATFORM?.trim() === "aws-fargate"
      ) {
        const claimedEpoch = launchResult.ownerEpoch;
        fargateLeaseTimer = setInterval(() => {
          if (stopping || !isGameRunning(gameId)) return;
          void renewGameRunOwner(db, gameId, claimedEpoch, {
            leaseMs: FARGATE_OWNER_LEASE_MS,
          }).catch((error) => {
            console.warn("[run-single-game] Fargate 15s owner lease renewal failed", {
              gameId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }, 15_000);
        fargateLeaseTimer.unref();
      }

      if (usesPublications && isGameRunning(gameId)) {
        publicationPusher = await startSingleGamePublicationPusher(db, gameId, {
          initialCursor: initialPublicationCursor,
        });
        audioWorker = startSingleGameAudioWorker(db, gameId);
      }

      if (
        usesPublications && launchResult.outcome === "adopted"
        && (launchResult.adoptedExistingProgress || initialPublicationCursor > 0)
      ) {
        await activeCloudWsHooks()
          .disconnectCloudGameSockets?.(gameId)
          .catch((error) => {
            console.warn("[run-single-game] Failed to force cloud WebSocket catch-up reconnect", {
              gameId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }

      await waitForGameCompletion(gameId);
      stopLeaseHeartbeat();

      if (audioWorker) {
        await audioWorker.stop();
        audioWorker = null;
      }
      if (publicationPusher) {
        try {
          await publicationPusher.drainRemainingAndStop(stopping);
        } catch (wsError) {
          console.warn("[run-single-game] Post-completion WebSocket drain failed; continuing", {
            gameId,
            error: wsError instanceof Error ? wsError.message : String(wsError),
          });
        }
        publicationPusher = null;
      }
    }

    const [finalRow] = await db
      .select({
        id: schema.games.id,
        status: schema.games.status,
        gameKind: schema.games.gameKind,
        config: schema.games.config,
        hiddenAt: schema.games.hiddenAt,
      })
      .from(schema.games)
      .where(eq(schema.games.id, gameId));

    const [executionRow] =
      finalRow?.gameKind === "influence"
        ? await db
            .select({ status: schema.gameExecutionStates.status })
            .from(schema.gameExecutionStates)
            .where(eq(schema.gameExecutionStates.gameId, gameId))
            .limit(1)
        : [];
    const isRepairRequired = executionRow?.status === "repair_required";

    const nowMs = Date.now();
    const providerRetryReadyAt = isRepairRequired
      ? null
      : parseActiveProviderRetryReadyAt(finalRow?.status, finalRow?.config, nowMs);

    if (finalRow?.status === "in_progress" && !isRepairRequired) {
      if (providerRetryReadyAt) {
        const ddbSync = await syncGameTaskProviderRetryReadyAt(gameId, providerRetryReadyAt);
        if (ddbSync !== "updated") {
          const fallbackDelaySec = Math.min(
            900,
            Math.max(5, Math.ceil((Date.parse(providerRetryReadyAt) - Date.now()) / 1000)),
          );
          await enqueueGameLaunchIfConfigured(gameId, "exact_launch", {
            delaySeconds: fallbackDelaySec,
          });
        }
      } else {
        let continuationDelaySec = 5;
        const [activeOwner] = await db
          .select({ expiresAt: schema.gameRunOwners.expiresAt })
          .from(schema.gameRunOwners)
          .where(
            and(
              eq(schema.gameRunOwners.gameId, gameId),
              eq(schema.gameRunOwners.status, "active"),
            ),
          )
          .limit(1);

        if (
          activeOwner
          && (activeOwner.expiresAt === null || Date.parse(activeOwner.expiresAt) > Date.now())
        ) {
          const leaseMs = activeOwner.expiresAt
            ? Date.parse(activeOwner.expiresAt)
            : Date.now() + FARGATE_OWNER_LEASE_MS;
          continuationDelaySec = computeLeaseConflictDelaySeconds(leaseMs);
        } else if (!stopping && finalRow.gameKind === "werewolf") {
          const cooldownDelay = await resolveWerewolfCircuitCooldownDelaySeconds(
            db,
            finalRow.config,
          );
          if (cooldownDelay !== null) {
            continuationDelaySec = cooldownDelay;
          }
        }

        const enqueued = await enqueueGameLaunchIfConfigured(gameId, "exact_launch", {
          delaySeconds: continuationDelaySec,
        });
        if (!enqueued && process.env.GAME_TASKS_TABLE_NAME?.trim()) {
          throw new Error(
            `Unable to schedule continuation launch for in-progress game ${gameId}`,
          );
        }
      }
    }

    if (
      (launchResult.outcome === "adopted" || launchResult.outcome === "already_running")
      && finalRow?.status === "completed" && finalRow.gameKind !== "puzzler"
    ) {
      await enqueueAsyncJobIfConfigured("house_cut", gameId).catch(() => false);
      if (configuredDiscordAnnouncementChannel()) {
        await db
          .transaction((tx) => enqueueDiscordAnnouncement(tx, gameId, "finish"))
          .catch((error) => {
            console.warn("[run-single-game] Post-completion Discord announcement enqueue failed", {
              gameId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      } else if (isViewerGame(finalRow) && storedGameVisibility(finalRow.config) === "public") {
        fireAndForgetDiscordAnnouncement(gameId, "finish");
      }
    }

    return {
      gameId,
      finalStatus: finalRow?.status ?? null,
      providerRetryReadyAt,
    };
  } finally {
    stopLeaseHeartbeat();
    process.removeListener("SIGTERM", onSigTerm);
    process.removeListener("SIGINT", onSigInt);
    options.signal?.removeEventListener("abort", onExternalAbort);
    await audioWorker?.stop().catch(() => {});
    await publicationPusher?.drainRemainingAndStop(true).catch(() => {});
    await activeCloudWsHooks()
      .flushPendingCloudWsPushes?.()
      .catch((error) => {
        console.warn("[run-single-game] Cloud WS push flush failed during shutdown", {
          gameId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    await flushPendingPublicProjectionRefreshes().catch((error) => {
      console.warn("[run-single-game] Public projection refresh flush failed during shutdown", {
        gameId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    await flushPendingCloudDispatches().catch((error) => {
      console.warn("[run-single-game] Cloud dispatch flush failed during shutdown", {
        gameId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    if (ownsDb) {
      await closeDB();
    }
  }
}

if (import.meta.main) {
  let gameId = "unknown";
  try {
    gameId = parseGameId(process.argv.slice(2), process.env);
    const outcome = await runSingleGameWorker(gameId);
    console.info(JSON.stringify({ ok: true, component: "single-game-worker", ...outcome }));
    process.exit(0);
  } catch (error) {
    console.error(
      JSON.stringify({
        ok: false,
        component: "single-game-worker",
        gameId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    process.exit(1);
  }
}
