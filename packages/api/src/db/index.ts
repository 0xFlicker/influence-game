/**
 * Influence Game — Database Connection
 *
 * Creates a Drizzle ORM instance backed by PostgreSQL via postgres.js.
 * Caches connection pools per URL to avoid connection exhaustion.
 */

import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import * as schema from "./schema.js";
import {
  withNestedCloudWakeupScope,
  withPostCommitCloudWakeups,
} from "../services/cloud-job-dispatcher.js";

export type DrizzleDB = ReturnType<typeof createDB>;

const DEFAULT_DATABASE_URL = "postgresql://influence:influence@127.0.0.1:54320/influence_dev";

const poolCache = new Map<string, {
  db: ReturnType<typeof drizzle>;
  client: ReturnType<typeof postgres>;
}>();

export interface DatabasePoolConfig {
  max: number;
  idleTimeoutSeconds: number;
  connectTimeoutSeconds: number;
}

export function resolveDatabasePoolConfig(env: NodeJS.ProcessEnv = process.env): DatabasePoolConfig {
  const isLambda = env.HOUSE_RUNTIME_PLATFORM === "aws-lambda";
  const isServerlessWake =
    Boolean(env.AWS_LAMBDA_FUNCTION_NAME?.trim())
    || ["1", "true"].includes((env.DB_WAKE_ON_DEMAND ?? "").trim().toLowerCase());
  const rawMax = env.DB_POOL_MAX !== undefined ? Number(env.DB_POOL_MAX) : (isLambda ? 3 : 10);
  const rawIdle = env.DB_IDLE_TIMEOUT_SECONDS !== undefined
    ? Number(env.DB_IDLE_TIMEOUT_SECONDS)
    : (isLambda ? 20 : 0);
  const rawConnect = env.DB_CONNECT_TIMEOUT_SECONDS !== undefined
    ? Number(env.DB_CONNECT_TIMEOUT_SECONDS)
    : (isServerlessWake ? 8 : 30);

  if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > 100) {
    throw new Error("DB_POOL_MAX must be an integer between 1 and 100");
  }
  if (!Number.isInteger(rawIdle) || rawIdle < 0 || rawIdle > 3600) {
    throw new Error("DB_IDLE_TIMEOUT_SECONDS must be an integer between 0 and 3600");
  }
  if (!Number.isInteger(rawConnect) || rawConnect < 1 || rawConnect > 120) {
    throw new Error("DB_CONNECT_TIMEOUT_SECONDS must be an integer between 1 and 120");
  }
  return {
    max: rawMax,
    idleTimeoutSeconds: rawIdle,
    connectTimeoutSeconds: rawConnect,
  };
}

export function isServerlessDatabaseWakeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.HOUSE_RUNTIME_PLATFORM === "aws-lambda"
    || Boolean(env.AWS_LAMBDA_FUNCTION_NAME?.trim())
    || ["1", "true"].includes((env.DB_WAKE_ON_DEMAND ?? "").trim().toLowerCase())
  );
}

const TRANSIENT_DATABASE_WAKE_CODES = new Set([
  "57P01", // admin_shutdown (Aurora pause / restart / failover)
  "57P03", // cannot_connect_now (PostgreSQL starting / Aurora resuming)
  "57P05", // idle_session_timeout (Aurora closed an idle pooled socket)
  "53300", // too_many_connections during initial scale-up
  "08000", // connection_exception
  "08004", // sqlserver_rejected_establishment_of_sqlconnection
  "08006", // connection_failure
  "08001", // sqlclient_unable_to_establish_sqlconnection
  "08003", // connection_does_not_exist
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
]);

export function isTransientDatabaseWakeError(error: unknown): boolean {
  const visited = new Set<object>();
  let current: unknown = error;

  for (let depth = 0; current && typeof current === "object" && depth <= 6; depth += 1) {
    if (visited.has(current)) break;
    visited.add(current);

    const code = "code" in current && typeof (current as { code?: unknown }).code === "string"
      ? (current as { code: string }).code
      : "";
    if (TRANSIENT_DATABASE_WAKE_CODES.has(code)) {
      return true;
    }

    const errno = "errno" in current && typeof (current as { errno?: unknown }).errno === "string"
      ? (current as { errno: string }).errno
      : "";
    if (TRANSIENT_DATABASE_WAKE_CODES.has(errno)) {
      return true;
    }

    const rawMessage = current instanceof Error
      ? current.message
      : ("message" in current && typeof (current as { message?: unknown }).message === "string"
        ? (current as { message: string }).message
        : "");
    const message = rawMessage.toLowerCase();
    if (
      message.includes("the database system is starting up")
      || message.includes("paused cluster")
      || message.includes("resuming")
      || message.includes("connect_timeout")
      || message.includes("connection_closed")
      || message.includes("connection_ended")
      || message.includes("econnrefused")
      || message.includes("econnreset")
      || message.includes("etimedout")
      || message.includes("terminating connection due to administrator command")
      || message.includes("terminating connection due to idle-session timeout")
    ) {
      return true;
    }

    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }

  return false;
}

/**
 * Probes database connectivity with bounded exponential backoff so cold wakes
 * from Aurora Serverless v2 `0.0 ACU` auto-pause (~12-30s) complete cleanly.
 */
export async function waitForDatabaseReady(
  db: Pick<DrizzleDB, "execute">,
  options: {
    maxWaitMs?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    attemptTimeoutMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const maxWaitMs = options.maxWaitMs ?? 45_000;
  const initialDelayMs = options.initialDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 2_500;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? Math.min(10_000, Math.max(1, maxWaitMs));
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + maxWaitMs;
  let delay = initialDelayMs;

  while (true) {
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        db.execute(sql`SELECT 1`),
        new Promise<never>((_resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(
              Object.assign(new Error("Database readiness probe timed out"), {
                code: "CONNECT_TIMEOUT",
              }),
            );
          }, attemptTimeoutMs);
          timeoutHandle.unref?.();
        }),
      ]);
      return;
    } catch (error) {
      const remainingMs = deadline - Date.now();
      if (!isTransientDatabaseWakeError(error) || remainingMs <= 0) {
        throw error;
      }
      await sleep(Math.min(delay, remainingMs));
      delay = Math.min(maxDelayMs, delay * 2);
    } finally {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    }
  }
}

export function resolveDatabaseUrl(connectionString?: string): string {
  return connectionString ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

export function createDB(connectionString?: string) {
  const url = resolveDatabaseUrl(connectionString);
  const existing = poolCache.get(url);
  if (existing) return existing.db;

  const poolConfig = resolveDatabasePoolConfig();
  const client = postgres(url, {
    max: poolConfig.max,
    idle_timeout: poolConfig.idleTimeoutSeconds,
    connect_timeout: poolConfig.connectTimeoutSeconds,
  });
  const db = drizzle(client, { schema });
  const rawTransaction = db.transaction.bind(db);
  const wrapSavepoints = <Tx extends { transaction: (...args: never[]) => unknown }>(tx: Tx): Tx => {
    const rawSavepoint = tx.transaction.bind(tx) as (
      fn: (sp: Tx) => Promise<unknown>,
      config?: unknown,
    ) => Promise<unknown>;
    tx.transaction = ((fn: (sp: Tx) => Promise<unknown>, config?: unknown) =>
      withNestedCloudWakeupScope(() =>
        rawSavepoint((sp) => fn(wrapSavepoints(sp)), config),
      )) as Tx["transaction"];
    return tx;
  };
  db.transaction = ((fn: Parameters<typeof rawTransaction>[0], config?: Parameters<typeof rawTransaction>[1]) =>
    withPostCommitCloudWakeups(() =>
      rawTransaction((tx) => fn(wrapSavepoints(tx)), config),
    )) as typeof db.transaction;
  poolCache.set(url, { db, client });
  return db;
}

export async function closeDB(connectionString?: string): Promise<void> {
  const url = resolveDatabaseUrl(connectionString);
  const existing = poolCache.get(url);
  if (!existing) return;
  poolCache.delete(url);
  await existing.client.end();
}

export { schema };
