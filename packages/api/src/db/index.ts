/**
 * Influence Game — Database Connection
 *
 * Creates a Drizzle ORM instance backed by PostgreSQL via postgres.js.
 * Caches connection pools per URL to avoid connection exhaustion.
 */

import postgres from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import * as schema from "./schema.js";
import {
  buildPostgresConnectionUrl,
  isAwsDbSecretConfigured,
  mapSslModeToPostgresOption,
  readAwsDbSecretConfig,
  resolveAwsDbConnection,
  type ResolvedDatabaseConnection,
} from "../lib/aws-db-credentials.js";
import {
  withNestedCloudWakeupScope,
  withPostCommitCloudWakeups,
} from "../services/cloud-job-dispatcher.js";

/** Query interface shared by a connection and its transaction or savepoint. */
export type DrizzleDB = PostgresJsDatabase<typeof schema>;
/** Only createDB and its consumers that require the underlying postgres.js client need this type. */
export type DrizzleConnection = ReturnType<typeof drizzle<typeof schema>>;

const DEFAULT_DATABASE_URL = "postgresql://influence:influence@127.0.0.1:54320/influence_dev";

interface CachedDbEntry {
  db: DrizzleConnection;
  end: (options?: { timeout?: number }) => Promise<void>;
}

const poolCache = new Map<string, CachedDbEntry>();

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

export function isPostgresInvalidPasswordError(error: unknown): boolean {
  const visited = new Set<object>();
  let current: unknown = error;

  for (let depth = 0; current && typeof current === "object" && depth <= 6; depth += 1) {
    if (visited.has(current)) break;
    visited.add(current);

    const code = "code" in current && typeof (current as { code?: unknown }).code === "string"
      ? (current as { code: string }).code
      : "";
    if (code === "28P01") {
      return true;
    }

    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }

  return false;
}

export function resolveDatabaseUrl(connectionString?: string): string {
  return connectionString ?? process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
}

export async function resolveDatabaseUrlAsync(
  connectionString?: string,
  options?: {
    forceRefresh?: boolean;
    failedPassword?: string;
    failedGeneration?: number;
  },
): Promise<string> {
  if (connectionString?.trim()) {
    return connectionString;
  }
  const secretConn = await resolveAwsDbConnection(options);
  if (secretConn) {
    return buildPostgresConnectionUrl(secretConn);
  }
  return resolveDatabaseUrl(connectionString);
}

/**
 * Executes an async DB operation that consumes a connection URL (such as
 * migrations, index checks, or `psql`/`pg_restore`). When `HOUSE_DB_SECRET_ARN`
 * is active and no explicit `connectionString` was passed, automatically
 * refreshes Secrets Manager credentials and performs one bounded retry on
 * PostgreSQL `28P01` (`invalid_password`).
 */
export async function withDatabaseAuthRetry<T>(
  operation: (databaseUrl: string) => Promise<T>,
  connectionString?: string,
): Promise<T> {
  if (connectionString?.trim() || !isAwsDbSecretConfigured()) {
    return operation(resolveDatabaseUrl(connectionString));
  }

  const initial = await resolveAwsDbConnection();
  if (!initial) {
    return operation(resolveDatabaseUrl(connectionString));
  }

  try {
    return await operation(buildPostgresConnectionUrl(initial));
  } catch (error) {
    if (!isPostgresInvalidPasswordError(error)) {
      throw error;
    }
    const refreshed = await resolveAwsDbConnection({
      forceRefresh: true,
      failedPassword: initial.password,
      failedGeneration: initial.generation,
    });
    if (!refreshed) {
      throw error;
    }
    return operation(buildPostgresConnectionUrl(refreshed));
  }
}

export interface RotatingPostgresClientOptions {
  parsers: Record<string, unknown>;
  serializers: Record<string, unknown>;
}

export interface RotatingPostgresClientLike {
  options?: RotatingPostgresClientOptions;
  unsafe: (
    query: string,
    parameters?: unknown[],
    queryOptions?: unknown,
  ) => {
    values: () => PromiseLike<unknown>;
    raw: () => PromiseLike<unknown>;
    then: PromiseLike<unknown>["then"];
  };
  begin: (...args: unknown[]) => Promise<unknown>;
  end: (options?: { timeout?: number }) => Promise<void>;
}

export type PostgresPoolFactory = (
  connection: ResolvedDatabaseConnection,
  poolConfig: DatabasePoolConfig,
) => RotatingPostgresClientLike;

function defaultPostgresPoolFactory(
  connection: ResolvedDatabaseConnection,
  poolConfig: DatabasePoolConfig,
): RotatingPostgresClientLike {
  const client = postgres({
    host: connection.host,
    port: connection.port,
    database: connection.database,
    username: connection.username,
    password: connection.password,
    ssl: mapSslModeToPostgresOption(connection.sslMode),
    max: poolConfig.max,
    idle_timeout: poolConfig.idleTimeoutSeconds,
    connect_timeout: poolConfig.connectTimeoutSeconds,
  });
  return client as unknown as RotatingPostgresClientLike;
}

interface ActiveRotatingPool {
  client: RotatingPostgresClientLike;
  connection: ResolvedDatabaseConnection;
  inFlightCount: number;
  retired: boolean;
  closing: boolean;
}

function hasSameConnectionCredentials(
  a: ResolvedDatabaseConnection,
  b: ResolvedDatabaseConnection,
): boolean {
  return (
    a.host === b.host
    && a.port === b.port
    && a.database === b.database
    && a.username === b.username
    && a.password === b.password
    && a.sslMode === b.sslMode
  );
}

interface DeferredQueryHandle {
  values(): DeferredQueryHandle;
  raw(): DeferredQueryHandle;
  then<TResult1 = unknown, TResult2 = never>(
    onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2>;
  catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<unknown | TResult>;
  finally(onfinally?: (() => void) | null): Promise<unknown>;
}

function createDeferredQuery(
  run: (mode: "default" | "values" | "raw") => Promise<unknown>,
): DeferredQueryHandle {
  let mode: "default" | "values" | "raw" = "default";
  let promise: Promise<unknown> | null = null;
  const start = () => {
    if (!promise) {
      promise = run(mode);
    }
    return promise;
  };
  const handle: DeferredQueryHandle = {
    values() {
      mode = "values";
      return handle;
    },
    raw() {
      mode = "raw";
      return handle;
    },
    then(onfulfilled, onrejected) {
      return start().then(onfulfilled, onrejected);
    },
    catch(onrejected) {
      return start().catch(onrejected);
    },
    finally(onfinally) {
      return start().finally(onfinally);
    },
  };
  return handle;
}

/**
 * Creates a lazy `postgres.js`-compatible client wrapper backed by AWS Secrets
 * Manager. Performs zero network I/O until the first query/transaction runs
 * (preserving 0-ACU Aurora scale-to-zero), rotates pools when cached secrets
 * advance, and recovers from Postgres `28P01` (`invalid_password`) via stale
 * pool eviction + Secrets Manager refresh + a single bounded retry.
 */
export function createRotatingPostgresClient(options: {
  poolConfig: DatabasePoolConfig;
  resolveConnection?: (opts?: {
    forceRefresh?: boolean;
    failedPassword?: string;
    failedGeneration?: number;
  }) => Promise<ResolvedDatabaseConnection | null>;
  createPool?: PostgresPoolFactory;
}): RotatingPostgresClientLike {
  const resolveConnection = options.resolveConnection ?? resolveAwsDbConnection;
  const createPool = options.createPool ?? defaultPostgresPoolFactory;
  const sharedClientOptions: RotatingPostgresClientOptions = {
    parsers: {},
    serializers: {},
  };

  let activePool: ActiveRotatingPool | null = null;
  let inFlightInit: {
    minGeneration: number;
    promise: Promise<ActiveRotatingPool>;
  } | null = null;
  const retiringPools = new Set<ActiveRotatingPool>();

  const closePoolIfDrained = (pool: ActiveRotatingPool) => {
    if (!pool.retired || pool.inFlightCount > 0 || pool.closing) return;
    pool.closing = true;
    retiringPools.delete(pool);
    void pool.client.end({ timeout: 5 }).catch(() => {});
  };

  const retirePool = (pool: ActiveRotatingPool) => {
    if (pool.retired) return;
    pool.retired = true;
    if (pool.inFlightCount === 0) {
      pool.closing = true;
      void pool.client.end({ timeout: 5 }).catch(() => {});
    } else {
      retiringPools.add(pool);
    }
  };

  const withPoolLease = async <T>(
    pool: ActiveRotatingPool,
    run: () => Promise<T>,
  ): Promise<T> => {
    pool.inFlightCount += 1;
    try {
      return await run();
    } finally {
      pool.inFlightCount -= 1;
      closePoolIfDrained(pool);
    }
  };

  const applySharedDrizzleTypeCodecs = (client: RotatingPostgresClientLike) => {
    if (!client.options) return;
    Object.assign(client.options.parsers, sharedClientOptions.parsers);
    Object.assign(client.options.serializers, sharedClientOptions.serializers);
  };

  const installPool = (
    connection: ResolvedDatabaseConnection,
    installOptions: { forceReplace?: boolean } = {},
  ): ActiveRotatingPool => {
    if (activePool && activePool.connection.generation === connection.generation) {
      return activePool;
    }
    // Ordinary TTL refresh without a credential change reuses the live pool
    // so long-running queries and advisory-lock transactions are never disturbed.
    if (
      activePool
      && !installOptions.forceReplace
      && hasSameConnectionCredentials(activePool.connection, connection)
    ) {
      activePool.connection = connection;
      return activePool;
    }
    const previous = activePool;
    const nextClient = createPool(connection, options.poolConfig);
    applySharedDrizzleTypeCodecs(nextClient);
    const next: ActiveRotatingPool = {
      client: nextClient,
      connection,
      inFlightCount: 0,
      retired: false,
      closing: false,
    };
    activePool = next;
    if (previous) {
      retirePool(previous);
    }
    return next;
  };

  const ensurePool = async (): Promise<ActiveRotatingPool> => {
    const resolved = await resolveConnection();
    if (!resolved) {
      throw new Error("HOUSE_DB_SECRET_ARN is not configured");
    }
    if (activePool && activePool.connection.generation === resolved.generation) {
      return activePool;
    }
    if (inFlightInit && inFlightInit.minGeneration <= resolved.generation) {
      return inFlightInit.promise;
    }
    return installPool(resolved);
  };

  const refreshPoolAfterAuthFailure = async (
    failedPool: ActiveRotatingPool,
  ): Promise<ActiveRotatingPool> => {
    if (activePool && activePool.connection.generation > failedPool.connection.generation) {
      return activePool;
    }
    if (inFlightInit && inFlightInit.minGeneration > failedPool.connection.generation) {
      return inFlightInit.promise;
    }

    if (activePool === failedPool) {
      activePool = null;
      retirePool(failedPool);
    }

    const minGeneration = failedPool.connection.generation + 1;
    const refreshPromise = (async () => {
      const refreshed = await resolveConnection({
        forceRefresh: true,
        failedPassword: failedPool.connection.password,
        failedGeneration: failedPool.connection.generation,
      });
      if (!refreshed) {
        throw new Error("HOUSE_DB_SECRET_ARN is not configured");
      }
      return installPool(refreshed, { forceReplace: true });
    })().finally(() => {
      if (inFlightInit?.promise === refreshPromise) {
        inFlightInit = null;
      }
    });

    inFlightInit = { minGeneration, promise: refreshPromise };
    return refreshPromise;
  };

  return {
    options: sharedClientOptions,
    unsafe(query: string, parameters?: unknown[], queryOptions?: unknown) {
      return createDeferredQuery(async (mode) => {
        const executeOnce = async (pool: ActiveRotatingPool) => {
          const pending = pool.client.unsafe(query, parameters, queryOptions);
          if (mode === "values") return await pending.values();
          if (mode === "raw") return await pending.raw();
          return await pending;
        };

        const pool = await ensurePool();
        try {
          return await withPoolLease(pool, () => executeOnce(pool));
        } catch (error) {
          if (!isPostgresInvalidPasswordError(error)) {
            throw error;
          }
          const refreshed = await refreshPoolAfterAuthFailure(pool);
          return withPoolLease(refreshed, () => executeOnce(refreshed));
        }
      });
    },

    async begin(...args: unknown[]) {
      const hasOptions = args.length >= 2 && typeof args[1] === "function";
      const callbackIndex = hasOptions ? 1 : 0;
      const originalCallback = args[callbackIndex];
      if (typeof originalCallback !== "function") {
        const pool = await ensurePool();
        return withPoolLease(pool, () => pool.client.begin(...args));
      }

      const runBegin = async (pool: ActiveRotatingPool) => {
        let callbackEntered = false;
        const wrappedArgs = [...args];
        wrappedArgs[callbackIndex] = (txClient: unknown) => {
          callbackEntered = true;
          return (originalCallback as (tx: unknown) => unknown)(txClient);
        };
        try {
          return {
            ok: true as const,
            value: await withPoolLease(pool, () => pool.client.begin(...wrappedArgs)),
          };
        } catch (error) {
          return {
            ok: false as const,
            error,
            callbackEntered,
          };
        }
      };

      const pool = await ensurePool();
      const first = await runBegin(pool);
      if (first.ok) return first.value;
      if (first.callbackEntered || !isPostgresInvalidPasswordError(first.error)) {
        throw first.error;
      }

      const refreshed = await refreshPoolAfterAuthFailure(pool);
      const retry = await runBegin(refreshed);
      if (retry.ok) return retry.value;
      throw retry.error;
    },

    async end(endOptions?: { timeout?: number }) {
      const current = activePool;
      activePool = null;
      inFlightInit = null;
      const poolsToClose: ActiveRotatingPool[] = [];
      if (current && !current.closing) {
        current.retired = true;
        current.closing = true;
        poolsToClose.push(current);
      }
      for (const retiredPool of retiringPools) {
        if (!retiredPool.closing) {
          retiredPool.closing = true;
          poolsToClose.push(retiredPool);
        }
      }
      retiringPools.clear();
      await Promise.all(poolsToClose.map((p) => p.client.end(endOptions)));
    },
  };
}

function wrapDrizzleTransactions(db: DrizzleConnection) {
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
    withPostCommitCloudWakeups(
      () => rawTransaction((tx) => fn(wrapSavepoints(tx)), config),
      db,
    )) as typeof db.transaction;
  return db;
}

function resolvePoolCacheKey(connectionString?: string): {
  key: string;
  useAwsSecret: boolean;
  staticUrl?: string;
} {
  if (connectionString?.trim()) {
    return { key: connectionString, useAwsSecret: false, staticUrl: connectionString };
  }
  const secretConfig = readAwsDbSecretConfig();
  if (secretConfig) {
    return {
      key: `aws-secret:${secretConfig.secretArn}|${secretConfig.host ?? ""}|${secretConfig.port ?? ""}|${secretConfig.database ?? ""}|${secretConfig.sslMode}`,
      useAwsSecret: true,
    };
  }
  const url = resolveDatabaseUrl(connectionString);
  return { key: url, useAwsSecret: false, staticUrl: url };
}

export function createDB(connectionString?: string): DrizzleConnection {
  const target = resolvePoolCacheKey(connectionString);
  const existing = poolCache.get(target.key);
  if (existing) return existing.db;

  const poolConfig = resolveDatabasePoolConfig();
  if (target.useAwsSecret) {
    const rotatingClient = createRotatingPostgresClient({ poolConfig });
    const db = wrapDrizzleTransactions(
      drizzle(rotatingClient as unknown as postgres.Sql, { schema }),
    );
    poolCache.set(target.key, {
      db,
      end: (opts) => rotatingClient.end(opts),
    });
    return db;
  }

  const client = postgres(target.staticUrl!, {
    max: poolConfig.max,
    idle_timeout: poolConfig.idleTimeoutSeconds,
    connect_timeout: poolConfig.connectTimeoutSeconds,
  });
  const db = wrapDrizzleTransactions(drizzle(client, { schema }));
  poolCache.set(target.key, {
    db,
    end: (opts) => client.end(opts),
  });
  return db;
}

export async function closeDB(connectionString?: string): Promise<void> {
  const target = resolvePoolCacheKey(connectionString);
  const existing = poolCache.get(target.key);
  if (!existing) return;
  poolCache.delete(target.key);
  await existing.end();
}

export { schema };
