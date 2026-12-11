import { afterEach, describe, expect, test } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import {
  closeDB,
  createDB,
  createRotatingPostgresClient,
  isPostgresInvalidPasswordError,
  isTransientDatabaseWakeError,
  resolveDatabaseUrlAsync,
  withDatabaseAuthRetry,
  type DatabasePoolConfig,
  type RotatingPostgresClientLike,
} from "../db/index.js";
import {
  buildPostgresConnectionUrl,
  encodePostgresUrlComponent,
  extractRegionFromSecretsManagerArn,
  isAwsDbSecretConfigured,
  readAwsDbSecretConfig,
  resetAwsDbCredentialsCacheForTests,
  resolveAwsDbConnection,
  setAwsDbCredentialTransportForTests,
  type ResolvedDatabaseConnection,
} from "../lib/aws-db-credentials.js";
import {
  loadSsmEnvironmentIfConfigured,
  resetSsmEnvironmentCacheForTests,
} from "../lib/ssm-env-bootstrap.js";
import { runDeployMigrations } from "../scripts/deploy-migrate.js";
import { parsePgConnParams } from "../scripts/restore-database-from-s3.js";

const TEST_SECRET_ARN =
  "arn:aws:secretsmanager:us-west-1:978355607658:secret:rds!cluster-11111111-2222-3333-4444-555555555555-AbCdEf";

const TEST_AWS_CREDS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  sessionToken: "FwoGZXIvYXdzEBYaDTestSessionToken",
};

const BASE_SECRET_ENV: NodeJS.ProcessEnv = {
  HOUSE_DB_SECRET_ARN: TEST_SECRET_ARN,
  HOUSE_DB_HOST: "house-aurora-staging.cluster-xyz.us-west-1.rds.amazonaws.com",
  HOUSE_DB_PORT: "5432",
  HOUSE_DB_NAME: "influence_staging",
  HOUSE_DB_SSL_MODE: "require",
};

const TEST_POOL_CONFIG: DatabasePoolConfig = {
  max: 2,
  idleTimeoutSeconds: 20,
  connectTimeoutSeconds: 8,
};

function makeAuthError(message = 'password authentication failed for user "house_admin"'): Error {
  return Object.assign(new Error(message), { code: "28P01" });
}

function makeFakePool(handlers: {
  unsafe?: (
    query: string,
    parameters?: unknown[],
    mode?: "default" | "values" | "raw",
  ) => Promise<unknown>;
  begin?: (...args: unknown[]) => Promise<unknown>;
  onEnd?: () => void;
}): RotatingPostgresClientLike {
  return {
    unsafe(query: string, parameters?: unknown[]) {
      let mode: "default" | "values" | "raw" = "default";
      let promise: Promise<unknown> | null = null;
      const run = () => {
        if (!promise) {
          promise = handlers.unsafe
            ? handlers.unsafe(query, parameters, mode)
            : Promise.resolve([{ ok: 1 }]);
        }
        return promise;
      };
      const handle = {
        values() {
          mode = "values";
          return handle;
        },
        raw() {
          mode = "raw";
          return handle;
        },
        then<TResult1 = unknown, TResult2 = never>(
          onfulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) {
          return run().then(onfulfilled ?? undefined, onrejected ?? undefined);
        },
      };
      return handle;
    },
    async begin(...args: unknown[]) {
      if (handlers.begin) return handlers.begin(...args);
      const cb = typeof args[1] === "function" ? args[1] : args[0];
      return (cb as (tx: unknown) => Promise<unknown>)({ tx: true });
    },
    async end() {
      handlers.onEnd?.();
    },
  };
}

async function withSavedEnv(
  overrides: Record<string, string | undefined>,
  run: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

afterEach(() => {
  setAwsDbCredentialTransportForTests(null);
  resetAwsDbCredentialsCacheForTests();
  resetSsmEnvironmentCacheForTests();
});

describe("AWS Secrets Manager DB credential resolution & 28P01 rotation recovery", () => {
  test("signs SigV4 GetSecretValue requests, parses RDS-managed secret JSON, and caches with single-flight dedup + TTL", async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
    let currentTime = 1_000_000;
    let version = 1;

    const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = typeof init?.body === "string" ? init.body : "";
      requests.push({ url, method: init?.method ?? "GET", headers, body });

      return new Response(
        JSON.stringify({
          ARN: TEST_SECRET_ARN,
          VersionId: `ver-${version}`,
          SecretString: JSON.stringify({
            username: "house_admin",
            password: `pw-v${version}`,
          }),
        }),
        { status: 200, headers: { "content-type": "application/x-amz-json-1.1" } },
      );
    };

    const env: NodeJS.ProcessEnv = {
      ...BASE_SECRET_ENV,
      HOUSE_DB_SECRET_CACHE_TTL_MS: "60000",
    };

    // Concurrent cold calls coalesce onto a single Secrets Manager fetch.
    const [a, b] = await Promise.all([
      resolveAwsDbConnection({
        env,
        fetchFn: fakeFetch,
        resolveCredentials: async () => TEST_AWS_CREDS,
        now: () => currentTime,
      }),
      resolveAwsDbConnection({
        env,
        fetchFn: fakeFetch,
        resolveCredentials: async () => TEST_AWS_CREDS,
        now: () => currentTime,
      }),
    ]);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://secretsmanager.us-west-1.amazonaws.com/");
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.headers["x-amz-target"]).toBe("secretsmanager.GetSecretValue");
    expect(requests[0]!.headers["content-type"]).toBe("application/x-amz-json-1.1");
    expect(requests[0]!.headers["x-amz-security-token"]).toBe(TEST_AWS_CREDS.sessionToken);
    expect(requests[0]!.headers.authorization).toContain(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/",
    );
    expect(requests[0]!.headers.authorization).toContain("/us-west-1/secretsmanager/aws4_request");
    expect(JSON.parse(requests[0]!.body)).toEqual({
      SecretId: TEST_SECRET_ARN,
      VersionStage: "AWSCURRENT",
    });

    expect(a).toEqual({
      host: BASE_SECRET_ENV.HOUSE_DB_HOST!,
      port: 5432,
      database: "influence_staging",
      username: "house_admin",
      password: "pw-v1",
      sslMode: "require",
      secretArn: TEST_SECRET_ARN,
      versionId: "ver-1",
      generation: 1,
    });
    expect(b).toEqual(a);

    // Within TTL: served purely from in-memory cache (0 additional fetches).
    currentTime += 30_000;
    const cached = await resolveAwsDbConnection({
      env,
      fetchFn: fakeFetch,
      resolveCredentials: async () => TEST_AWS_CREDS,
      now: () => currentTime,
    });
    expect(requests).toHaveLength(1);
    expect(cached?.password).toBe("pw-v1");

    // Past TTL: fetches updated version.
    version = 2;
    currentTime += 35_000;
    const refreshed = await resolveAwsDbConnection({
      env,
      fetchFn: fakeFetch,
      resolveCredentials: async () => TEST_AWS_CREDS,
      now: () => currentTime,
    });
    expect(requests).toHaveLength(2);
    expect(refreshed?.password).toBe("pw-v2");
    expect(refreshed?.versionId).toBe("ver-2");
    expect(refreshed?.generation).toBe(2);
  });

  test("URL-encodes generated Secrets Manager passwords containing special characters cleanly", () => {
    const complexPassword = String.raw`p@ss:w/rd?q#f%20&a+b=c!d'e(f)g*h\i"j`;
    const encoded = encodePostgresUrlComponent(complexPassword);
    expect(encoded).not.toMatch(/[@:/?#&+!'()*]/);

    const url = buildPostgresConnectionUrl({
      host: "house-aurora-prod.cluster-abc.us-west-1.rds.amazonaws.com",
      port: 5432,
      database: "influence_prod",
      username: "house_admin",
      password: complexPassword,
      sslMode: "require",
    });

    expect(url).toContain("?sslmode=require");
    const parsed = parsePgConnParams(url);
    expect(parsed).toEqual({
      host: "house-aurora-prod.cluster-abc.us-west-1.rds.amazonaws.com",
      port: "5432",
      dbName: "influence_prod",
      username: "house_admin",
      password: complexPassword,
    });
  });

  test("extracts region from ARN and falls back cleanly to local DATABASE_URL when HOUSE_DB_SECRET_ARN is unset", async () => {
    expect(extractRegionFromSecretsManagerArn(TEST_SECRET_ARN)).toBe("us-west-1");
    expect(extractRegionFromSecretsManagerArn("not-an-arn")).toBeNull();
    expect(isAwsDbSecretConfigured({})).toBe(false);
    expect(readAwsDbSecretConfig({})).toBeNull();
    expect(await resolveAwsDbConnection({ env: {} })).toBeNull();

    await withSavedEnv(
      {
        HOUSE_DB_SECRET_ARN: undefined,
        DATABASE_URL: "postgresql://localuser:localpass@127.0.0.1:54320/influence_dev",
      },
      async () => {
        expect(await resolveDatabaseUrlAsync()).toBe(
          "postgresql://localuser:localpass@127.0.0.1:54320/influence_dev",
        );
        expect(await resolveDatabaseUrlAsync("postgresql://explicit:pw@127.0.0.1:54320/override")).toBe(
          "postgresql://explicit:pw@127.0.0.1:54320/override",
        );
      },
    );
  });

  test("does not fetch secrets or create pools lazily on createDB() until a query actually runs (0-ACU safe)", async () => {
    let secretFetches = 0;
    setAwsDbCredentialTransportForTests({
      fetchFn: async () => {
        secretFetches += 1;
        throw new Error("Should not fetch Secrets Manager before first DB query");
      },
      resolveCredentials: async () => TEST_AWS_CREDS,
    });

    await withSavedEnv(BASE_SECRET_ENV, async () => {
      const db = createDB();
      expect(db).toBeDefined();
      expect(secretFetches).toBe(0);
      await closeDB();
      expect(secretFetches).toBe(0);
    });
  });

  test("handles 28P01 on unsafe(), unsafe().values(), and pre-callback begin() with stale pool eviction, single retry, and mid-rotation flip backoff", async () => {
    let activePassword = "pw-v2";
    let fetchCount = 0;
    let secretSequence = ["pw-v1", "pw-v1", "pw-v2"]; // Simulates mid-rotation flip race!
    const sleeps: number[] = [];

    const env: NodeJS.ProcessEnv = { ...BASE_SECRET_ENV };
    const fakeFetch = async () => {
      const nextPassword = secretSequence[Math.min(fetchCount, secretSequence.length - 1)]!;
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          VersionId: `ver-${fetchCount}`,
          SecretString: JSON.stringify({ username: "house_admin", password: nextPassword }),
        }),
        { status: 200 },
      );
    };

    const createdPools: Array<{
      password: string;
      ended: boolean;
      options: { parsers: Record<string, unknown>; serializers: Record<string, unknown> };
    }> = [];
    const client = createRotatingPostgresClient({
      poolConfig: TEST_POOL_CONFIG,
      resolveConnection: (opts) =>
        resolveAwsDbConnection({
          env,
          fetchFn: fakeFetch,
          resolveCredentials: async () => TEST_AWS_CREDS,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          rotationFlipRetryDelayMs: 250,
          ...opts,
        }),
      createPool: (conn: ResolvedDatabaseConnection) => {
        const poolOptions = { parsers: {}, serializers: {} };
        const record = { password: conn.password, ended: false, options: poolOptions };
        createdPools.push(record);
        return {
          options: poolOptions,
          ...makeFakePool({
            async unsafe(query, _params, mode) {
              if (conn.password !== activePassword) {
                throw makeAuthError();
              }
              return mode === "values" ? [[query, conn.password]] : [{ query, pw: conn.password }];
            },
            async begin(...args) {
              if (conn.password !== activePassword) {
                throw makeAuthError();
              }
              const cb = typeof args[1] === "function" ? args[1] : args[0];
              return (cb as (tx: unknown) => Promise<unknown>)({ pw: conn.password });
            },
            onEnd() {
              record.ended = true;
            },
          }),
        };
      },
    });
    // Simulate Drizzle registering transparent date/json parsers & serializers on client.options.
    const transparent = (v: unknown) => v;
    client.options!.parsers["1184"] = transparent;
    client.options!.serializers["3802"] = transparent;

    // 1. Zero fetches or pools before first query.
    expect(fetchCount).toBe(0);
    expect(createdPools).toHaveLength(0);

    // 2. First query fetches pw-v1, hits 28P01, refreshes (sees pw-v1 -> sleeps 250ms -> sees pw-v2),
    //    evicts stale pool, creates pw-v2 pool, and succeeds on single retry!
    const rows = await client.unsafe("SELECT 1");
    expect(rows).toEqual([{ query: "SELECT 1", pw: "pw-v2" }]);
    expect(fetchCount).toBe(3); // initial pw-v1 + forced refresh pw-v1 + flip-retry pw-v2
    expect(sleeps).toEqual([250]);
    expect(createdPools.map(({ password, ended }) => ({ password, ended }))).toEqual([
      { password: "pw-v1", ended: true },
      { password: "pw-v2", ended: false },
    ]);
    // Verify Drizzle's custom parsers/serializers were propagated to both initial and rotated pools.
    expect(createdPools[0]!.options.parsers["1184"]).toBe(transparent);
    expect(createdPools[1]!.options.serializers["3802"]).toBe(transparent);

    // 3. Rotate again (pw-v2 -> pw-v3) and verify unsafe().values() + concurrent 28P01 coalescing!
    activePassword = "pw-v3";
    secretSequence = ["pw-v1", "pw-v1", "pw-v2", "pw-v3"];
    const [val1, val2] = await Promise.all([
      client.unsafe("SELECT 2").values(),
      client.unsafe("SELECT 3").values(),
    ]);
    expect(val1).toEqual([["SELECT 2", "pw-v3"]]);
    expect(val2).toEqual([["SELECT 3", "pw-v3"]]);
    expect(fetchCount).toBe(4); // Both concurrent 28P01s shared ONE refresh!
    expect(createdPools.map(({ password, ended }) => ({ password, ended }))).toEqual([
      { password: "pw-v1", ended: true },
      { password: "pw-v2", ended: true },
      { password: "pw-v3", ended: false },
    ]);

    // 4. Rotate again (pw-v3 -> pw-v4) and verify begin() pre-callback 28P01 recovery!
    activePassword = "pw-v4";
    secretSequence = ["pw-v1", "pw-v1", "pw-v2", "pw-v3", "pw-v4"];
    let txCallbackRuns = 0;
    const txRes = await client.begin(async (tx: unknown) => {
      txCallbackRuns += 1;
      return tx;
    });
    expect(txCallbackRuns).toBe(1);
    expect(txRes).toEqual({ pw: "pw-v4" });
    expect(createdPools[2]!.ended).toBe(true);
    expect({ password: createdPools[3]!.password, ended: createdPools[3]!.ended }).toEqual({
      password: "pw-v4",
      ended: false,
    });

    // 5. Never retry begin() if 28P01 happens AFTER callback has already entered!
    let postCallbackRuns = 0;
    await expect(
      client.begin(async () => {
        postCallbackRuns += 1;
        throw makeAuthError("inner 28P01");
      }),
    ).rejects.toThrow("inner 28P01");
    expect(postCallbackRuns).toBe(1);

    // 6. Fail closed after the single bounded retry when password remains wrong.
    activePassword = "pw-v999";
    secretSequence = ["pw-v1", "pw-v1", "pw-v2", "pw-v3", "pw-v4", "pw-still-wrong", "pw-still-wrong"];
    await expect(Promise.resolve(client.unsafe("SELECT 4"))).rejects.toThrow(
      "password authentication failed",
    );

    await client.end();
    expect(createdPools.every((p) => p.ended)).toBe(true);
  });

  test("classifies wrapped 28P01 as invalid password without misclassifying it as transient Aurora wake", () => {
    const wrapped28P01 = new DrizzleQueryError("SELECT 1", [], makeAuthError());
    expect(isPostgresInvalidPasswordError(wrapped28P01)).toBe(true);
    expect(isTransientDatabaseWakeError(wrapped28P01)).toBe(false);

    const uniqueErr = new DrizzleQueryError(
      "INSERT",
      [],
      Object.assign(new Error("duplicate key"), { code: "23505" }),
    );
    expect(isPostgresInvalidPasswordError(uniqueErr)).toBe(false);
  });

  test("withDatabaseAuthRetry refreshes Secrets Manager URL once on 28P01 and skips retry on static DATABASE_URL", async () => {
    let secretFetches = 0;
    const passwords = ["stale@pw", "fresh#pw/ok"];
    setAwsDbCredentialTransportForTests({
      fetchFn: async () => {
        const password = passwords[Math.min(secretFetches, passwords.length - 1)]!;
        secretFetches += 1;
        return new Response(
          JSON.stringify({
            VersionId: `v-${secretFetches}`,
            SecretString: JSON.stringify({ username: "house_admin", password }),
          }),
          { status: 200 },
        );
      },
      resolveCredentials: async () => TEST_AWS_CREDS,
      rotationFlipRetryDelayMs: 0,
    });

    await withSavedEnv(BASE_SECRET_ENV, async () => {
      const seenUrls: string[] = [];
      const result = await withDatabaseAuthRetry(async (url) => {
        seenUrls.push(url);
        if (seenUrls.length === 1) throw makeAuthError();
        return "migrated";
      });
      expect(result).toBe("migrated");
      expect(secretFetches).toBe(2);
      expect(seenUrls).toHaveLength(2);
      expect(parsePgConnParams(seenUrls[0]!).password).toBe("stale@pw");
      expect(parsePgConnParams(seenUrls[1]!).password).toBe("fresh#pw/ok");
    });

    // Explicit connectionString never retries or calls Secrets Manager.
    let explicitAttempts = 0;
    await expect(
      withDatabaseAuthRetry(async () => {
        explicitAttempts += 1;
        throw makeAuthError();
      }, "postgresql://u:p@127.0.0.1:54320/test"),
    ).rejects.toThrow("password authentication failed");
    expect(explicitAttempts).toBe(1);
  });

  test("SSM bootstrap skips DATABASE_URL and reserved HOUSE_DB_* keys when HOUSE_DB_SECRET_ARN is set", async () => {
    const targetEnv: NodeJS.ProcessEnv = {
      HOUSE_SSM_ENV_PATH: "/house/app/staging",
      HOUSE_SSM_REGION: "us-west-1",
      ...BASE_SECRET_ENV,
    };

    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const target = ((init?.headers ?? {}) as Record<string, string>)["x-amz-target"];
      if (target === "AmazonSSM.GetParameter") {
        return new Response(
          JSON.stringify({
            Parameter: {
              Name: "/house/app/staging/active-generation",
              Value: JSON.stringify({ generation: "20261211T000000Z-abc123456789", chunks: 1 }),
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          Parameters: [
            {
              Name: "/house/app/staging/generations/20261211T000000Z-abc123456789/runtime-json-0",
              Value: JSON.stringify({
                DATABASE_URL: "postgresql://house_admin:STALE_PASSWORD@old.internal:5432/stale",
                HOUSE_DB_HOST: "evil-override.internal",
                HOUSE_DB_SECRET_ARN: "arn:aws:secretsmanager:us-west-1:000000000000:secret:evil",
                JWT_SECRET: "loaded-from-ssm",
              }),
            },
          ],
          InvalidParameters: [],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const loaded = await loadSsmEnvironmentIfConfigured({
      env: targetEnv,
      fetchFn: fakeFetch,
      resolveCredentials: async () => TEST_AWS_CREDS,
    });

    expect(loaded.loadedKeys).toBe(1);
    expect(targetEnv.JWT_SECRET).toBe("loaded-from-ssm");
    expect(targetEnv.DATABASE_URL).toBeUndefined();
    expect(targetEnv.HOUSE_DB_HOST).toBe(BASE_SECRET_ENV.HOUSE_DB_HOST);
    expect(targetEnv.HOUSE_DB_SECRET_ARN).toBe(TEST_SECRET_ARN);
  });

  test("reuses live pool on TTL refresh with unchanged credentials and drains in-flight transactions before closing a retired pool on rotation", async () => {
    let currentTime = 1_000_000;
    let secretPassword = "pw-v1";
    let fetchCount = 0;

    const env: NodeJS.ProcessEnv = {
      ...BASE_SECRET_ENV,
      HOUSE_DB_SECRET_CACHE_TTL_MS: "60000",
    };

    const fakeFetch = async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          VersionId: `ver-${fetchCount}`,
          SecretString: JSON.stringify({ username: "house_admin", password: secretPassword }),
        }),
        { status: 200 },
      );
    };

    const createdPools: Array<{ password: string; ended: boolean }> = [];
    const client = createRotatingPostgresClient({
      poolConfig: TEST_POOL_CONFIG,
      resolveConnection: (opts) =>
        resolveAwsDbConnection({
          env,
          fetchFn: fakeFetch,
          resolveCredentials: async () => TEST_AWS_CREDS,
          now: () => currentTime,
          ...opts,
        }),
      createPool: (conn: ResolvedDatabaseConnection) => {
        const record = { password: conn.password, ended: false };
        createdPools.push(record);
        return makeFakePool({
          async unsafe(query) {
            return [{ query, pw: conn.password }];
          },
          async begin(...args) {
            const cb = typeof args[1] === "function" ? args[1] : args[0];
            return (cb as (tx: unknown) => Promise<unknown>)({ pw: conn.password });
          },
          onEnd() {
            record.ended = true;
          },
        });
      },
    });

    // 1. Cold query creates pool 0 (pw-v1).
    expect(await client.unsafe("SELECT 1")).toEqual([{ query: "SELECT 1", pw: "pw-v1" }]);
    expect(createdPools).toEqual([{ password: "pw-v1", ended: false }]);

    // 2. Ordinary 15m TTL expiry with unchanged password re-fetches secret but reuses pool 0 (zero churn!).
    currentTime += 65_000;
    expect(await client.unsafe("SELECT 2")).toEqual([{ query: "SELECT 2", pw: "pw-v1" }]);
    expect(fetchCount).toBe(2);
    expect(createdPools).toEqual([{ password: "pw-v1", ended: false }]);

    // 3. Start a long-running transaction on pool 0, then rotate secret while it is still open.
    let releaseTx!: () => void;
    const txGate = new Promise<void>((resolve) => {
      releaseTx = resolve;
    });
    let txEntered!: () => void;
    const txStarted = new Promise<void>((resolve) => {
      txEntered = resolve;
    });

    const inFlightTx = client.begin(async (tx: unknown) => {
      txEntered();
      await txGate;
      return tx;
    });
    await txStarted;

    // Secret rotates + TTL expires while transaction is still in flight.
    secretPassword = "pw-v2";
    currentTime += 65_000;

    // New query routes to replacement pool 1 (pw-v2), while retired pool 0 remains open for the active tx!
    expect(await client.unsafe("SELECT 3")).toEqual([{ query: "SELECT 3", pw: "pw-v2" }]);
    expect(createdPools).toEqual([
      { password: "pw-v1", ended: false },
      { password: "pw-v2", ended: false },
    ]);

    // Once the in-flight transaction completes, retired pool 0 drains and closes automatically.
    releaseTx();
    expect(await inFlightTx).toEqual({ pw: "pw-v1" });
    expect(createdPools).toEqual([
      { password: "pw-v1", ended: true },
      { password: "pw-v2", ended: false },
    ]);

    await client.end();
    expect(createdPools[1]!.ended).toBe(true);
  });

  test("runDeployMigrations uses dynamic Secrets Manager path (undefined static URL) when HOUSE_DB_SECRET_ARN is configured", async () => {
    const receivedUrls: Array<string | undefined> = [];
    const fakeDb = {} as never;

    await runDeployMigrations({
      loadSsmEnvironment: async () => ({ loadedKeys: 0, path: null }),
      isAwsDbSecretConfiguredFn: () => true,
      createDBFn: (url) => {
        receivedUrls.push(url);
        return fakeDb;
      },
      waitForDatabaseReadyFn: async () => {},
      runMigrationsFn: async (url) => {
        receivedUrls.push(url);
        return fakeDb;
      },
      ensurePublicBrowseIndexesFn: async (url) => {
        receivedUrls.push(url);
      },
      checkPublicBrowseIndexesFn: async (url) => {
        receivedUrls.push(url);
      },
      seedRBACFn: async () => {},
      calculateMigrationSetFn: () => "sha256:" + "b".repeat(64),
      closeDBFn: async (url) => {
        receivedUrls.push(url);
      },
    });

    expect(receivedUrls).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});
