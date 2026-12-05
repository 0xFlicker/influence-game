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
  const rawMax = env.DB_POOL_MAX !== undefined ? Number(env.DB_POOL_MAX) : (isLambda ? 3 : 10);
  const rawIdle = env.DB_IDLE_TIMEOUT_SECONDS !== undefined
    ? Number(env.DB_IDLE_TIMEOUT_SECONDS)
    : (isLambda ? 20 : 0);
  const rawConnect = env.DB_CONNECT_TIMEOUT_SECONDS !== undefined
    ? Number(env.DB_CONNECT_TIMEOUT_SECONDS)
    : 30;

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

export function isTransientDatabaseWakeError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : "";
  if (
    code === "57P03" // cannot_connect_now (PostgreSQL starting / Aurora resuming)
    || code === "08006"
    || code === "08001"
    || code === "ECONNREFUSED"
    || code === "ETIMEDOUT"
    || code === "CONNECT_TIMEOUT"
    || code === "CONNECTION_CLOSED"
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return (
    message.includes("the database system is starting up")
    || message.includes("resuming")
    || message.includes("connect_timeout")
    || message.includes("econnrefused")
  );
}

/**
 * Probes database connectivity with bounded exponential backoff so cold wakes
 * from Aurora Serverless v2 `0.0 ACU` auto-pause (~12-15s) complete cleanly.
 */
export async function waitForDatabaseReady(
  db: Pick<DrizzleDB, "execute">,
  options: {
    maxWaitMs?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const maxWaitMs = options.maxWaitMs ?? 22_000;
  const initialDelayMs = options.initialDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 2_500;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + maxWaitMs;
  let delay = initialDelayMs;

  while (true) {
    try {
      await db.execute(sql`SELECT 1`);
      return;
    } catch (error) {
      if (!isTransientDatabaseWakeError(error) || Date.now() + delay > deadline) {
        throw error;
      }
      await sleep(delay);
      delay = Math.min(maxDelayMs, delay * 2);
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
