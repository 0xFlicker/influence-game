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
export const DATABASE_STATE_HEADER = "X-House-Db-State";

export type DatabaseWakeState = "warm" | "waking" | "cold";

/**
 * Endpoints that do not depend on PostgreSQL must stay zero-DB so Lambda
 * readiness checks, wake-status probes, and the 5-minute wakeup-outbox sweep
 * never wake a 0-ACU Aurora cluster.
 */
const DATABASE_WAKE_BYPASS_PATHS = new Set([
  "/",
  "/health",
  "/api/health",
  "/api/config",
  "/api/wake-status",
  "/api/internal/lambda-sqs-events",
]);

/**
 * Snapshot endpoints served from object storage (S3) bypass proactive DB wake
 * so cache hits never wake a 0-ACU Aurora cluster. On a cache miss, the route
 * explicitly invokes `controller.ensureReady()` before reading PostgreSQL.
 */
const DATABASE_WAKE_DEFERRED_PREFIXES = [
  "/api/public/snapshots/",
] as const;

export function isDeferredDatabaseWakePath(path: string, queryView?: string | null): boolean {
  if (DATABASE_WAKE_DEFERRED_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return true;
  }
  // Social-card metadata reads (`?view=metadata`) check S3 completed-game
  // projections first and wake PostgreSQL only on cache miss.
  if (queryView === "metadata" && /^\/api\/game-entries\/[^/]+\/card$/.test(path)) {
    return true;
  }
  // Public agent and user/player profile endpoints check S3 read projections
  // first so ordinary profile views never wake a 0-ACU Aurora cluster. Deep
  // history pagination (`/api/players/:id/history`) still wakes proactively.
  if (
    /^\/api\/public\/agents\/[^/]+(?:\/(?:card|art))?$/.test(path)
    || /^\/api\/players\/[^/]+$/.test(path)
  ) {
    return true;
  }
  return false;
}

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
  c.header(DATABASE_STATE_HEADER, "waking");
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

export interface DatabaseWakeStatus {
  enabled: boolean;
  db: DatabaseWakeState;
}

export interface DatabaseWakeController {
  middleware: MiddlewareHandler;
  ensureReady(): Promise<"warm" | "woken">;
  invalidate(): void;
  markReady(): void;
  status(): DatabaseWakeStatus;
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

  const isWarm = (): boolean => lastReadyAt > 0 && now() - lastReadyAt < staleAfterMs;

  const markReady = () => {
    lastReadyAt = now();
  };

  const invalidate = () => {
    lastReadyAt = 0;
  };

  const status = (): DatabaseWakeStatus => {
    if (!enabled) return { enabled: false, db: "warm" };
    if (inFlightWake) return { enabled: true, db: "waking" };
    if (isWarm()) return { enabled: true, db: "warm" };
    return { enabled: true, db: "cold" };
  };

  const ensureReady = async (): Promise<"warm" | "woken"> => {
    if (!enabled || isWarm()) {
      return "warm";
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
    return "woken";
  };

  const middleware: MiddlewareHandler = async (c, next) => {
    if (
      c.req.method === "OPTIONS"
      || DATABASE_WAKE_BYPASS_PATHS.has(c.req.path)
      || isDeferredDatabaseWakePath(c.req.path, c.req.query("view"))
    ) {
      await next();
      return;
    }

    let dbState: "warm" | "woken" = "warm";
    if (enabled) {
      try {
        dbState = await ensureReady();
      } catch (error) {
        if (isTransientDatabaseWakeError(error)) {
          invalidate();
          return databaseWakingResponse(c, error);
        }
        throw error;
      }
    }

    c.header(DATABASE_STATE_HEADER, dbState);
    await next();

    if (c.error && isTransientDatabaseWakeError(c.error)) {
      invalidate();
    } else if (enabled && !c.error && c.res.status < 500) {
      markReady();
    }
  };

  return {
    middleware,
    ensureReady,
    invalidate,
    markReady,
    status,
  };
}
