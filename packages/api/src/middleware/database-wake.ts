import type { Context, MiddlewareHandler } from "hono";
import {
  isServerlessDatabaseWakeEnabled,
  isTransientDatabaseWakeError,
  waitForDatabaseReady,
  type DrizzleDB,
} from "../db/index.js";
import { markApiFailure } from "./request-diagnostics.js";

export const DATABASE_WAKING_ERROR_CODE = "database_waking";
export const DATABASE_WAKING_RETRY_AFTER_SECONDS = 3;

/**
 * Endpoints that do not depend on PostgreSQL must stay zero-DB so Lambda
 * readiness checks and the 5-minute wakeup-outbox sweep never wake a 0-ACU
 * Aurora cluster.
 */
const DATABASE_WAKE_BYPASS_PATHS = new Set([
  "/",
  "/health",
  "/api/health",
  "/api/config",
  "/api/internal/lambda-sqs-events",
]);

/**
 * Default HTTP wake budget: covers typical 12-30s Aurora Serverless v2 0-ACU
 * resumes while finishing safely inside CloudFront's and Lambda's 60s timeout
 * (even after a ~4-5s Lambda cold init) so clients receive a structured 503
 * instead of an unhandled 500 or raw gateway timeout.
 */
export const DEFAULT_HTTP_DATABASE_WAKE_MAX_WAIT_MS = 42_000;

/**
 * Re-validate DB connectivity after 50s of inactivity inside a warm Lambda
 * container, staying safely below Aurora's 60s idle_session_timeout and 600s
 * auto-pause window while adding zero overhead to active traffic.
 */
export const DEFAULT_DATABASE_READY_STALE_AFTER_MS = 50_000;

export function databaseWakingResponse(c: Context, error: unknown): Response {
  markApiFailure(c, "app_unavailable", error);
  c.header("Retry-After", String(DATABASE_WAKING_RETRY_AFTER_SECONDS));
  c.header("Cache-Control", "no-store");
  return c.json(
    {
      error: "The House is waking up. Please try again in a moment.",
      code: DATABASE_WAKING_ERROR_CODE,
      retryable: true,
    },
    503,
  );
}

export interface DatabaseWakeControllerOptions {
  enabled?: boolean;
  maxWaitMs?: number;
  staleAfterMs?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  attemptTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  waitForReady?: typeof waitForDatabaseReady;
}

export interface DatabaseWakeController {
  middleware: MiddlewareHandler;
  invalidate(): void;
  markReady(): void;
}

/**
 * Coordinates on-demand Aurora Serverless v2 cold-wake probing for stateless
 * HTTP API Lambdas. Concurrent requests on the same instance coalesce onto one
 * readiness probe, non-DB paths stay zero-DB, and exhausted wake attempts
 * degrade cleanly to HTTP 503 (`database_waking`) rather than HTTP 500.
 */
export function createDatabaseWakeController(
  db: Pick<DrizzleDB, "execute">,
  options: DatabaseWakeControllerOptions = {},
): DatabaseWakeController {
  const enabled = options.enabled ?? isServerlessDatabaseWakeEnabled();
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_HTTP_DATABASE_WAKE_MAX_WAIT_MS;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_DATABASE_READY_STALE_AFTER_MS;
  const now = options.now ?? (() => Date.now());
  const waitForReady = options.waitForReady ?? waitForDatabaseReady;

  let lastReadyAt = 0;
  let inFlightWake: Promise<void> | null = null;

  const markReady = () => {
    lastReadyAt = now();
  };

  const invalidate = () => {
    lastReadyAt = 0;
  };

  const ensureReady = async (): Promise<void> => {
    if (lastReadyAt > 0 && now() - lastReadyAt < staleAfterMs) {
      return;
    }
    if (!inFlightWake) {
      inFlightWake = waitForReady(db, {
        maxWaitMs,
        ...(options.initialDelayMs !== undefined ? { initialDelayMs: options.initialDelayMs } : {}),
        ...(options.maxDelayMs !== undefined ? { maxDelayMs: options.maxDelayMs } : {}),
        ...(options.attemptTimeoutMs !== undefined ? { attemptTimeoutMs: options.attemptTimeoutMs } : {}),
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      })
        .then(() => {
          lastReadyAt = now();
        })
        .finally(() => {
          inFlightWake = null;
        });
    }
    await inFlightWake;
  };

  const middleware: MiddlewareHandler = async (c, next) => {
    if (c.req.method === "OPTIONS" || DATABASE_WAKE_BYPASS_PATHS.has(c.req.path)) {
      await next();
      return;
    }

    if (enabled) {
      try {
        await ensureReady();
      } catch (error) {
        if (isTransientDatabaseWakeError(error)) {
          invalidate();
          return databaseWakingResponse(c, error);
        }
        throw error;
      }
    }

    await next();

    if (c.error && isTransientDatabaseWakeError(c.error)) {
      invalidate();
    } else if (enabled && !c.error && c.res.status < 500) {
      markReady();
    }
  };

  return {
    middleware,
    invalidate,
    markReady,
  };
}
