import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import postgres from "postgres";
import {
  DEFERRED_POSTGRES_CLEANUP_ENV,
  readDeferredPostgresCleanupEntries,
  type DeferredPostgresCleanupEntry,
} from "./postgres-test-cleanup.js";

const DEFAULT_TEST_DATABASE_URL =
  "postgresql://influence:influence@127.0.0.1:54320/influence_test";
const SHARD_COUNT = 4;
const API_ROOT = resolve(import.meta.dir, "../..");

type Shard = { index: number; total: number };

function parseArgs(args: string[]): { shard?: Shard; bunArgs: string[] } {
  let shard: Shard | undefined;
  const bunArgs: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--shard" || argument.startsWith("--shard=")) {
      if (shard) throw new Error("Pass --shard only once");
      const value = argument === "--shard" ? args[++index] : argument.slice("--shard=".length);
      if (!value) throw new Error("--shard requires a value in the form index/total");
      shard = parseShard(value);
      continue;
    }

    if (
      argument === "--max-concurrency"
      || argument.startsWith("--max-concurrency=")
      || argument === "--parallel"
      || argument === "--concurrent"
    ) {
      throw new Error("PostgreSQL tests must run serially inside each isolated database");
    }

    bunArgs.push(argument);
  }

  return { shard, bunArgs };
}

function parseShard(value: string): Shard {
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) throw new Error("--shard must use the form index/total");

  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error("--shard index must be between 1 and its positive total");
  }
  return { index, total };
}

function isolatedTestDatabaseBaseUrl(): URL {
  const rawUrl = process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
  const url = new URL(rawUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const databaseName = decodeURIComponent(url.pathname.slice(1));

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("TEST_DATABASE_URL must use PostgreSQL");
  }
  if (!["localhost", "127.0.0.1", "::1"].includes(hostname)) {
    throw new Error("PostgreSQL test shards only create databases on a loopback TEST_DATABASE_URL");
  }
  if (!/^[a-zA-Z0-9_]+_test$/.test(databaseName)) {
    throw new Error("TEST_DATABASE_URL must name a disposable database ending in _test");
  }

  return url;
}

function databaseUrlFor(baseUrl: URL, databaseName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

function createDatabaseName(runId: string, shard: Shard): string {
  return `influence_test_${runId}_s${shard.index}`;
}

async function createDatabases(adminUrl: string, databaseNames: string[], createdDatabaseNames: string[]): Promise<void> {
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  try {
    for (const databaseName of databaseNames) {
      await admin.unsafe(`CREATE DATABASE "${databaseName}" TEMPLATE template0`);
      createdDatabaseNames.push(databaseName);
    }
  } finally {
    await admin.end();
  }
}

async function dropDatabases(
  adminUrl: string,
  databaseNames: string[],
  deferredEntries: DeferredPostgresCleanupEntry[] = [],
): Promise<void> {
  const allDatabases = [...new Set([...databaseNames.slice().reverse(), ...deferredEntries.map((entry) => entry.database)])];
  const allRoles = [...new Set(deferredEntries.flatMap((entry) => (entry.role ? [entry.role] : [])))];
  if (allDatabases.length === 0 && allRoles.length === 0) return;

  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
  const failures: unknown[] = [];
  try {
    for (const databaseName of allDatabases) {
      try {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      } catch (error) {
        failures.push(error);
      }
    }
    for (const roleName of allRoles) {
      try {
        await admin.unsafe(`DROP ROLE IF EXISTS "${roleName}"`);
      } catch (error) {
        failures.push(error);
      }
    }
  } finally {
    try {
      await admin.end();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "Could not drop every PostgreSQL test database");
}

function runShard(shard: Shard, databaseUrl: string, deferredCleanupFile: string, bunArgs: string[]): Bun.Subprocess {
  return Bun.spawn(
    [
      process.execPath,
      "test",
      "--config=../../bunfig.toml",
      ".",
      ...bunArgs,
      `--shard=${shard.index}/${shard.total}`,
      "--max-concurrency",
      "1",
      "--timeout",
      "30000",
      "--path-ignore-patterns=**/e2e/**",
      "--path-ignore-patterns=**/*live-provider*",
      "--path-ignore-patterns=**/*external-smoke*",
    ],
    {
      cwd: API_ROOT,
      env: {
        ...process.env,
        DRIZZLE_MIGRATIONS_DIR: "./drizzle",
        TEST_DATABASE_URL: databaseUrl,
        [DEFERRED_POSTGRES_CLEANUP_ENV]: deferredCleanupFile,
      },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
}

const { shard: requestedShard, bunArgs } = parseArgs(process.argv.slice(2));
const shards = requestedShard
  ? [requestedShard]
  : Array.from({ length: SHARD_COUNT }, (_, index) => ({ index: index + 1, total: SHARD_COUNT }));
const baseUrl = isolatedTestDatabaseBaseUrl();
const adminUrl = databaseUrlFor(baseUrl, "postgres");
const runId = `${process.pid}_${randomBytes(6).toString("hex")}`;
const deferredCleanupFile = join(tmpdir(), `influence-pg-cleanup-${runId}.ndjson`);
const databaseNames = shards.map((shard) => createDatabaseName(runId, shard));
const createdDatabaseNames: string[] = [];
const childProcesses = new Set<Bun.Subprocess>();
let receivedSignal: NodeJS.Signals | undefined;
let exitCode = 0;

const stopChildren = (signal: NodeJS.Signals) => {
  receivedSignal ??= signal;
  for (const child of childProcesses) {
    if (child.exitCode === null) child.kill("SIGTERM");
  }
};

const handleSigint = () => stopChildren("SIGINT");
const handleSigterm = () => stopChildren("SIGTERM");
process.on("SIGINT", handleSigint);
process.on("SIGTERM", handleSigterm);

let shardRuns: Promise<number>[] = [];
try {
  await createDatabases(adminUrl, databaseNames, createdDatabaseNames);
  if (receivedSignal) throw new Error("PostgreSQL test run was interrupted before shard startup");
  shardRuns = shards.map(async (shard, index) => {
    const child = runShard(shard, databaseUrlFor(baseUrl, databaseNames[index]!), deferredCleanupFile, bunArgs);
    childProcesses.add(child);
    try {
      const result = await child.exited;
      console.log(`[PostgreSQL tests ${shard.index}/${shard.total}] exited with status ${result}`);
      return result;
    } finally {
      childProcesses.delete(child);
    }
  });

  const results = await Promise.all(shardRuns);
  if (results.some((result) => result !== 0)) exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : "PostgreSQL test runner failed");
  exitCode = 1;
} finally {
  if (childProcesses.size > 0) {
    stopChildren("SIGTERM");
    await Promise.allSettled(shardRuns);
  }

  let deferredEntries: DeferredPostgresCleanupEntry[] = [];
  try {
    deferredEntries = readDeferredPostgresCleanupEntries(deferredCleanupFile);
  } catch (error) {
    console.error(error instanceof Error ? `Could not read deferred PostgreSQL cleanup list: ${error.message}` : error);
    exitCode = 1;
  } finally {
    rmSync(deferredCleanupFile, { force: true });
  }

  try {
    await dropDatabases(adminUrl, createdDatabaseNames, deferredEntries);
  } catch (error) {
    console.error(error instanceof Error ? `Could not clean up PostgreSQL test databases: ${error.message}` : error);
    exitCode = 1;
  }

  process.off("SIGINT", handleSigint);
  process.off("SIGTERM", handleSigterm);
}

process.exitCode = receivedSignal === "SIGINT" ? 130 : receivedSignal === "SIGTERM" ? 143 : exitCode;
