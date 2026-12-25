import { timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import {
  isServerlessDatabaseWakeEnabled,
  isTransientDatabaseWakeError,
  waitForDatabaseReady,
  type DrizzleDB,
} from "../db/index.js";
import { executeAsyncJob, parseAsyncJobEnvelope } from "../services/async-job-runner.js";
import {
  drainCloudWakeupOutbox,
  enqueueAsyncJobIfConfigured,
  flushPendingCloudDispatches,
} from "../services/cloud-job-dispatcher.js";
import { reclaimExpiredSuspendedGameCredits } from "../services/frontier-seat-billing.js";
import {
  executeFreeGameDraw,
  executeFreeGameStart,
  resolveScheduledFreeGameDrawKey,
} from "../services/free-queue-scheduler.js";
import { flushDirtyWatchStateToPostgres } from "../services/watch-tracking.js";
import {
  readApiRuntimeRole,
  type ApiRuntimeRole,
} from "../services/game-execution-worker.js";
import { hasValidWsInternalToken } from "./ws-cloud.js";

export const MIN_EDGE_SECRET_LENGTH = 32;

interface SqsEventRecord {
  messageId?: string;
  body?: string;
}

interface SqsOrScheduleEventPayload {
  source?: string;
  scheduledTime?: string;
  time?: string;
  idempotencyKey?: string;
  gameId?: string;
  Records?: SqsEventRecord[];
}

export function constantTimeUtf8Equals(a: string, b: string): boolean {
  const aByteLength = Buffer.byteLength(a, "utf8");
  const bByteLength = Buffer.byteLength(b, "utf8");
  if (aByteLength !== bByteLength) {
    return false;
  }
  return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function isLocalLambdaRuntimeEventRequest(
  headers: Headers,
  clientAddress?: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (headers.get("x-amz-cf-id") || headers.get("x-forwarded-for")) {
    return false;
  }
  if (!clientAddress) {
    return env.HOUSE_RUNTIME_PLATFORM === "aws-lambda";
  }
  return (
    clientAddress === "127.0.0.1"
    || clientAddress === "::1"
    || clientAddress === "::ffff:127.0.0.1"
  );
}

export function shouldEnableLambdaSqsEventsRoute(options: {
  isLambdaPlatform: boolean;
  apiRuntimeRole: ApiRuntimeRole;
  env?: Record<string, string | undefined>;
}): boolean {
  if (options.apiRuntimeRole === "job-worker") {
    return true;
  }
  if (options.isLambdaPlatform) {
    return false;
  }
  return (options.env ?? process.env).ENABLE_LOCAL_LAMBDA_SQS_EVENTS === "true";
}

export function validateLambdaGatewayEdgeSecretConfig(options: {
  isLambdaPlatform: boolean;
  apiRuntimeRole: ApiRuntimeRole;
  env?: Record<string, string | undefined>;
}): { ok: true } | { ok: false; error: string } {
  const env = options.env ?? process.env;
  if (options.isLambdaPlatform && options.apiRuntimeRole === "gateway") {
    const primary = env.HOUSE_EDGE_SECRET?.trim() ?? "";
    if (primary.length < MIN_EDGE_SECRET_LENGTH) {
      return {
        ok: false,
        error: `HOUSE_EDGE_SECRET must be set to at least ${MIN_EDGE_SECRET_LENGTH} characters when running AWS Lambda gateway`,
      };
    }
    const previous = env.HOUSE_EDGE_SECRET_PREVIOUS?.trim() ?? "";
    if (previous.length > 0 && previous.length < MIN_EDGE_SECRET_LENGTH) {
      return {
        ok: false,
        error: `HOUSE_EDGE_SECRET_PREVIOUS must be at least ${MIN_EDGE_SECRET_LENGTH} characters when set`,
      };
    }
  }
  return { ok: true };
}

export function createEdgeOriginGuardMiddleware(options: {
  isLambdaPlatform?: boolean;
  apiRuntimeRole?: ApiRuntimeRole;
  env?: Record<string, string | undefined>;
} = {}): MiddlewareHandler {
  const env = options.env ?? process.env;
  const isLambdaPlatform =
    options.isLambdaPlatform ?? env.HOUSE_RUNTIME_PLATFORM === "aws-lambda";
  const apiRuntimeRole = options.apiRuntimeRole ?? readApiRuntimeRole(env);
  const lambdaSqsEventsEnabled = shouldEnableLambdaSqsEventsRoute({
    isLambdaPlatform,
    apiRuntimeRole,
    env,
  });
  const expectedEdgeSecret = env.HOUSE_EDGE_SECRET?.trim() ?? "";
  const previousEdgeSecret = env.HOUSE_EDGE_SECRET_PREVIOUS?.trim() ?? "";

  return async (c, next) => {
    const clientAddress = (c.env as { clientAddress?: string } | undefined)?.clientAddress;
    if (
      c.req.path === "/health"
      && isLocalLambdaRuntimeEventRequest(c.req.raw.headers, clientAddress, env)
    ) {
      return next();
    }
    if (
      lambdaSqsEventsEnabled
      && c.req.path === "/api/internal/lambda-sqs-events"
      && isLocalLambdaRuntimeEventRequest(c.req.raw.headers, clientAddress, env)
    ) {
      return next();
    }
    if (
      c.req.path === "/api/internal/ws/catchup"
      && hasValidWsInternalToken(c.req.raw.headers, env)
    ) {
      return next();
    }
    if (
      isLambdaPlatform
      && apiRuntimeRole === "gateway"
      && expectedEdgeSecret.length < MIN_EDGE_SECRET_LENGTH
    ) {
      return c.json({ error: "Edge origin secret is not configured" }, 503);
    }
    if (expectedEdgeSecret.length === 0) {
      return next();
    }
    const provided = c.req.header("x-house-edge-secret") ?? "";
    const matchesCurrent = constantTimeUtf8Equals(provided, expectedEdgeSecret);
    const matchesPrevious =
      previousEdgeSecret.length >= MIN_EDGE_SECRET_LENGTH
        ? constantTimeUtf8Equals(provided, previousEdgeSecret)
        : false;
    if (!matchesCurrent && !matchesPrevious) {
      return c.json({ error: "Direct origin access is forbidden" }, 403);
    }
    return next();
  };
}

/**
 * AWS Lambda Web Adapter event pass-through endpoint (`AWS_LWA_PASS_THROUGH_PATH=/api/internal/lambda-sqs-events`).
 * Processes SQS batches from `house-async-jobs` inside `HouseJobWorker` Lambda
 * and returns partial `{ batchItemFailures }` so poison messages route cleanly to DLQ.
 */
export function createLambdaSqsEventRoutes(
  db: DrizzleDB,
  options?: { apiRuntimeRole?: ApiRuntimeRole },
) {
  const app = new Hono<{ Bindings: { clientAddress?: string; allowLongAsyncJob?: () => void } }>();

  app.post("/api/internal/lambda-sqs-events", async (c) => {
    const configuredRole =
      options?.apiRuntimeRole ?? process.env.INFLUENCE_API_ROLE?.trim().toLowerCase();
    if (
      process.env.HOUSE_RUNTIME_PLATFORM === "aws-lambda"
      && configuredRole !== undefined
      && configuredRole !== ""
      && configuredRole !== "job-worker"
    ) {
      return c.json({ error: "Lambda SQS events require job-worker role" }, 403);
    }
    if (!isLocalLambdaRuntimeEventRequest(c.req.raw.headers, c.env?.clientAddress)) {
      return c.json({ error: "Direct external access is forbidden" }, 403);
    }
    c.env?.allowLongAsyncJob?.();

    let payload: SqsOrScheduleEventPayload;
    try {
      payload = (await c.req.json()) as SqsOrScheduleEventPayload;
    } catch {
      return c.json({ error: "Invalid SQS event JSON" }, 400);
    }

    if (payload.source === "house.wakeup-recovery") {
      await flushPendingCloudDispatches();
      const outbox = await drainCloudWakeupOutbox();
      if (outbox.remaining > 0) {
        return c.json(
          { error: `Cloud wakeup outbox has ${outbox.remaining} undelivered item(s)`, ...outbox },
          500,
        );
      }
      return c.json({ ok: true, ...outbox });
    }

    if (payload.source === "house.suspended-credit-reclaim") {
      try {
        if (isServerlessDatabaseWakeEnabled()) {
          await waitForDatabaseReady(db);
        }
        const reclaimed = await reclaimExpiredSuspendedGameCredits(db);
        return c.json({ ok: true, ...reclaimed });
      } catch (error) {
        if (isTransientDatabaseWakeError(error)) {
          return c.json(
            { error: "Database is waking up; retry suspended credit reclaim." },
            503,
          );
        }
        throw error;
      }
    }

    if (payload.source === "house.watch-state-flush") {
      // Single daily 09:05 UTC maintenance window (handles dirty watch-state flush AND
      // 24-hour expired suspended-game credit reclaim). Probe Aurora readiness upfront so
      // both dirty watch-state batches and the credit sweep survive cold-paused Aurora (F-002).
      try {
        if (isServerlessDatabaseWakeEnabled()) {
          await waitForDatabaseReady(db);
        }
        let flushedGames = 0;
        let flushedReactions = 0;
        let skippedMissingGames = 0;
        let clearedGames = 0;
        let unclearedGames = 0;
        let failedGames = 0;
        let watchStateDbTouched = false;
        let continuationQueued = false;
        let result = await flushDirtyWatchStateToPostgres(db);

        const accumulate = (batch: typeof result) => {
          flushedGames += batch.flushedGames;
          flushedReactions += batch.flushedReactions;
          skippedMissingGames += batch.skippedMissingGames;
          clearedGames += batch.clearedGames;
          unclearedGames += batch.unclearedGames;
          failedGames += batch.failedGames;
          watchStateDbTouched ||= batch.dbTouched;
        };

        accumulate(result);
        if (result.hasMore) {
          const advancingCursor = result.nextCursor !== null;
          // Count only actual backlog reduction (cleared game markers or acknowledged reaction deltas)
          // so persistent late-stage failures cannot reset stall tracking across traversals.
          const batchMadeProgress = result.clearedGames > 0 || result.clearedReactions > 0;
          const retainedInBatch = result.failedGames > 0 || result.unclearedGames > 0;
          continuationQueued = await enqueueAsyncJobIfConfigured("watch_state_flush", "backlog", {
            delaySeconds: batchMadeProgress ? 2 : advancingCursor ? 5 : 15,
            payload: {
              ...(result.nextCursor ? { afterGameId: result.nextCursor } : {}),
              ...(retainedInBatch && result.nextCursor ? { wrapRequired: true } : {}),
              ...(advancingCursor && batchMadeProgress ? { passProgress: true } : {}),
              stalledAttempts: advancingCursor || batchMadeProgress ? 0 : 1,
            },
          });
          // When no async SQS queue is configured (e.g. standalone/local runtime),
          // drain bounded batches inline while advancing cursor or making progress.
          let cursor = result.nextCursor;
          let wrapRequired = retainedInBatch && cursor !== null;
          let passProgress = batchMadeProgress;
          for (let pass = 1; !continuationQueued && pass < 20; pass++) {
            const canAdvance = cursor !== null;
            const shouldWrap = !canAdvance && (result.hasMore || wrapRequired) && passProgress;
            if (!canAdvance && !shouldWrap) break;
            if (shouldWrap) {
              wrapRequired = false;
              passProgress = false;
            }
            result = await flushDirtyWatchStateToPostgres(db, { afterGameId: cursor });
            accumulate(result);
            const stepProgress = result.clearedGames > 0 || result.clearedReactions > 0;
            passProgress ||= stepProgress;
            const stepRetained = result.failedGames > 0 || result.unclearedGames > 0;
            cursor = result.nextCursor;
            if (cursor !== null) {
              wrapRequired ||= stepRetained;
            } else if (!stepRetained && !wrapRequired) {
              break;
            }
          }
        }

        const reclaimedSuspendedCredits = await reclaimExpiredSuspendedGameCredits(db);

        return c.json({
          ok: true,
          flushedGames,
          flushedReactions,
          skippedMissingGames,
          clearedGames,
          unclearedGames,
          failedGames,
          remainingDirty: result.remainingDirty,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
          dbTouched: true,
          watchStateDbTouched,
          continuationQueued,
          reclaimedSuspendedCredits,
        });
      } catch (error) {
        if (isTransientDatabaseWakeError(error)) {
          return c.json(
            { error: "Database is waking up; retry daily maintenance sweep." },
            503,
          );
        }
        throw error;
      }
    }

    if (payload.source === "house.free-game-draw") {
      const idempotencyKey = resolveScheduledFreeGameDrawKey(payload);
      try {
        if (isServerlessDatabaseWakeEnabled()) {
          await waitForDatabaseReady(db);
        }
        const result = await executeFreeGameDraw(db, {
          idempotencyKey,
          createdById: null,
        });
        if (!result.drawn) {
          console.info("[lambda-sqs-events] Free game draw skipped (no-op)", {
            idempotencyKey,
            code: result.code ?? null,
            reason: result.reason,
            gameId: result.gameId ?? null,
            gameSlug: result.gameSlug ?? null,
          });
          return c.json({ ok: true, idempotencyKey, ...result });
        }
        console.info("[lambda-sqs-events] Free game draw created game", {
          idempotencyKey,
          gameId: result.gameId,
          gameSlug: result.gameSlug,
          playersDrawn: result.playersDrawn,
          supersededGameCount: result.supersededGameCount,
          rated: result.rated,
          seasonId: result.seasonId,
        });
        return c.json({ ok: true, idempotencyKey, ...result }, 201);
      } catch (error) {
        console.error("[lambda-sqs-events] Free game draw failed", {
          idempotencyKey,
          error: error instanceof Error ? error.message : String(error),
        });
        return c.json(
          {
            ok: false,
            idempotencyKey,
            error: error instanceof Error ? error.message : String(error),
          },
          500,
        );
      }
    }

    if (payload.source === "house.free-game-start") {
      let requestedGameId: string | undefined;
      if (payload.gameId !== undefined) {
        if (typeof payload.gameId !== "string" || payload.gameId.trim().length === 0) {
          return c.json(
            {
              ok: false,
              started: false,
              error: "Invalid gameId: when provided, gameId must be a non-empty string",
            },
            400,
          );
        }
        requestedGameId = payload.gameId.trim();
      }
      try {
        if (isServerlessDatabaseWakeEnabled()) {
          await waitForDatabaseReady(db);
        }
        const result = await executeFreeGameStart(db, {
          ...(requestedGameId ? { gameId: requestedGameId } : {}),
        });
        if (!result.started) {
          if (result.retryable) {
            console.error("[lambda-sqs-events] Free game start deferred for retry", {
              requestedGameId: requestedGameId ?? null,
              failureCode: result.failureCode,
              statusCode: result.statusCode,
              body: result.body,
            });
            return c.json(
              {
                ok: false,
                started: false,
                failureCode: result.failureCode,
                retryable: true,
                ...result.body,
              },
              result.statusCode >= 500 ? result.statusCode : 503,
            );
          }
          console.info("[lambda-sqs-events] Free game start skipped (no-op)", {
            requestedGameId: requestedGameId ?? null,
            failureCode: result.failureCode,
            statusCode: result.statusCode,
            body: result.body,
          });
          return c.json({
            ok: true,
            started: false,
            failureCode: result.failureCode,
            ...result.body,
          });
        }
        console.info("[lambda-sqs-events] Free game start requested", {
          gameId: result.gameId,
          gameSlug: result.gameSlug,
          players: result.players,
        });
        return c.json({ ok: true, ...result });
      } catch (error) {
        console.error("[lambda-sqs-events] Free game start failed", {
          requestedGameId: requestedGameId ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
        return c.json(
          {
            ok: false,
            started: false,
            error: error instanceof Error ? error.message : String(error),
          },
          500,
        );
      }
    }

    const records = Array.isArray(payload.Records) ? payload.Records : [];
    const batchItemFailures: Array<{ itemIdentifier: string }> = [];

    for (const record of records) {
      const messageId = typeof record.messageId === "string" ? record.messageId : "";
      const body = typeof record.body === "string" ? record.body : "";
      const envelope = parseAsyncJobEnvelope(body);
      if (!envelope) {
        console.warn("[lambda-sqs-events] Dropping malformed SQS async job payload", { messageId });
        continue;
      }
      try {
        await executeAsyncJob(db, envelope, { runtime: "lambda" });
      } catch (error) {
        console.error("[lambda-sqs-events] Async job failed; returning item for SQS retry", {
          messageId,
          kind: envelope.kind,
          targetId: envelope.targetId,
          error: error instanceof Error ? error.message : String(error),
        });
        if (messageId) {
          batchItemFailures.push({ itemIdentifier: messageId });
        } else {
          throw error;
        }
      }
    }

    return c.json({ batchItemFailures });
  });

  return app;
}
