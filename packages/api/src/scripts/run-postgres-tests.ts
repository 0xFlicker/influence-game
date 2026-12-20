import { createHash, randomBytes } from "node:crypto";
import { readdirSync, rmSync, statSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import postgres from "postgres";
import { calculateMigrationSet } from "../db/migrate.js";
import { applyMigrationsSerialized } from "../db/serialized-migrations.js";
import { accountEmailKeyCheck } from "../lib/verified-email.js";
import {
  DEFERRED_POSTGRES_CLEANUP_ENV,
  readDeferredPostgresCleanupEntries,
  type DeferredPostgresCleanupEntry,
} from "./postgres-test-cleanup.js";

const DEFAULT_TEST_DATABASE_URL =
  "postgresql://influence:influence@127.0.0.1:54320/influence_test";
const API_ROOT = resolve(import.meta.dir, "../..");
const MIGRATIONS_DIR = resolve(API_ROOT, "drizzle");

// Advisory lock namespaces (distinct 32-bit integers)
const TEMPLATE_LOCK_NS = 0x494e4654; // "INFT" — template creation & cloning
const SLOT_LOCK_NS = 0x494e4653; // "INFS" — per-slot exclusive lease across worktrees
const GC_LOCK_NS = 0x494e4647; // "INFG" — idle-only stale database cleanup

const DEFAULT_ACCOUNT_EMAIL_HMAC_KEY = Buffer.alloc(32, 7).toString("base64");

// Known heavy test files (weighted so LPT scheduling places them in distinct shards).
const HEAVY_FILE_WEIGHTS: Record<string, number> = {
  "src/__tests__/championship-execution.test.ts": 350_000,
  "src/__tests__/championship-execution-finale.test.ts": 140_000,
  "src/__tests__/game-retry.test.ts": 150_000,
  "src/__tests__/game-durable-run.test.ts": 120_000,
  "src/__tests__/werewolf-house-audio.test.ts": 70_000,
  "src/__tests__/puzzler-feedback.test.ts": 50_000,
  "src/__tests__/puzzler-authoring.test.ts": 50_000,
  "src/__tests__/public-game-projections.test.ts": 45_000,
  "src/__tests__/owner-learning-worker.test.ts": 45_000,
  "src/__tests__/postgame-media.test.ts": 35_000,
  "src/__tests__/house-cut-recovery.test.ts": 35_000,
  "src/__tests__/visual-operations.test.ts": 30_000,
  "src/__tests__/werewolf-house-owner-learning.test.ts": 30_000,
  "src/__tests__/mixed-model-runtime.test.ts": 25_000,
  "src/__tests__/cloud-auth-state.test.ts": 25_000,
  "src/__tests__/influence-retrospective-settlement.test.ts": 25_000,
  "src/__tests__/house-cut-worker.test.ts": 25_000,
  "src/__tests__/serialized-migrations.test.ts": 25_000,
  "src/__tests__/storage-payload-migration.test.ts": 20_000,
  "src/__tests__/serverless-runtime-foundations.test.ts": 20_000,
  "src/__tests__/aws-hardening-fargate-continuity.test.ts": 20_000,
};

type Shard = { index: number; total: number };
type ShardTask = {
  label: string;
  bunArgs: string[];
};

function resolveDefaultShardCount(): number {
  const envOverride = process.env.POSTGRES_TEST_SHARDS;
  if (envOverride !== undefined && envOverride.trim() !== "") {
    const parsed = Number(envOverride);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 32) {
      throw new Error("POSTGRES_TEST_SHARDS must be an integer between 1 and 32");
    }
    return parsed;
  }
  const cpus = typeof availableParallelism === "function" ? availableParallelism() : 4;
  return Math.min(12, Math.max(4, Math.floor((cpus * 2) / 3)));
}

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

function computeTemplateKey(): { templateKey: string; templateLockId: number } {
  const migrationSet = calculateMigrationSet(MIGRATIONS_DIR);
  const keyCheck = accountEmailKeyCheck();
  const digest = createHash("sha256")
    .update(`${migrationSet}\0${keyCheck}`)
    .digest("hex");
  const templateKey = digest.slice(0, 16);
  const templateLockId = Number.parseInt(digest.slice(0, 7), 16);
  return { templateKey, templateLockId };
}

function discoverApiTestFiles(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "e2e") continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        if (
          entry.name.endsWith(".test.ts")
          && !entry.name.includes("live-provider")
          && !entry.name.includes("external-smoke")
        ) {
          files.push(relative(API_ROOT, fullPath).split("\\").join("/"));
        }
      }
    }
  };
  walk(join(rootDir, "src"));
  files.sort();
  return files;
}

function hasExplicitPositionalArgs(bunArgs: string[]): boolean {
  for (let i = 0; i < bunArgs.length; i += 1) {
    const arg = bunArgs[i]!;
    if (arg === "--") return i + 1 < bunArgs.length;
    if (arg.startsWith("-")) {
      // Skip value for known flags that take a separate argument.
      if (
        arg === "-t"
        || arg === "--test-name-pattern"
        || arg === "--timeout"
        || arg === "--rerun-each"
        || arg === "--preload"
        || arg === "--config"
      ) {
        i += 1;
      }
      continue;
    }
    return true;
  }
  return false;
}

function buildBalancedShards(files: string[], shardCount: number, bunArgs: string[]): ShardTask[] {
  const actualShards = Math.min(shardCount, Math.max(1, files.length));
  const weighted = files.map((file) => {
    const fileBytes = statSync(join(API_ROOT, file)).size;
    const weight = HEAVY_FILE_WEIGHTS[file] ?? Math.max(500, Math.round(fileBytes / 8));
    return { file, weight };
  });
  weighted.sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : 1));

  const buckets: Array<{ files: string[]; load: number }> = Array.from(
    { length: actualShards },
    () => ({ files: [], load: 0 }),
  );

  for (const item of weighted) {
    let lightest = buckets[0]!;
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i]!.load < lightest.load) {
        lightest = buckets[i]!;
      }
    }
    lightest.files.push(item.file);
    lightest.load += item.weight;
  }

  return buckets
    .filter((bucket) => bucket.files.length > 0)
    .map((bucket, index, list) => ({
      label: `${index + 1}/${list.length}`,
      bunArgs: [...bunArgs, ...bucket.files],
    }));
}

type AdminConn = Awaited<ReturnType<ReturnType<typeof postgres>["reserve"]>>;

async function databaseExists(conn: AdminConn, databaseName: string): Promise<boolean> {
  const rows = await conn<{ exists: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${databaseName}) AS exists
  `;
  return Boolean(rows[0]?.exists);
}

async function ensureTemplateDatabase(
  conn: AdminConn,
  baseUrl: URL,
  templateDbName: string,
  templateLockId: number,
): Promise<void> {
  // Fast path without taking the template creation lock.
  if (await databaseExists(conn, templateDbName)) return;

  await conn`SELECT pg_advisory_lock(${TEMPLATE_LOCK_NS}, ${templateLockId})`;
  try {
    if (await databaseExists(conn, templateDbName)) return;

    const stagingName = `${templateDbName}_init_${process.pid}_${randomBytes(3).toString("hex")}`;
    await conn.unsafe(`DROP DATABASE IF EXISTS "${stagingName}" WITH (FORCE)`);
    await conn.unsafe(`CREATE DATABASE "${stagingName}" TEMPLATE template0`);
    try {
      await conn.unsafe(`ALTER DATABASE "${stagingName}" SET synchronous_commit = off`);
      await applyMigrationsSerialized(
        databaseUrlFor(baseUrl, stagingName),
        MIGRATIONS_DIR,
        { accountEmailCutover: true },
      );
      await conn`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = ${stagingName} AND pid <> pg_backend_pid()
      `;
      await conn.unsafe(`ALTER DATABASE "${stagingName}" RENAME TO "${templateDbName}"`);
    } catch (error) {
      try {
        await conn.unsafe(`DROP DATABASE IF EXISTS "${stagingName}" WITH (FORCE)`);
      } catch {
        // Ignore secondary cleanup error.
      }
      throw error;
    }
  } finally {
    await conn`SELECT pg_advisory_unlock(${TEMPLATE_LOCK_NS}, ${templateLockId})`;
  }
}

async function ensureSlotDatabase(
  conn: AdminConn,
  slotDbName: string,
  templateDbName: string,
  templateLockId: number,
): Promise<void> {
  if (await databaseExists(conn, slotDbName)) {
    return;
  }

  await conn`SELECT pg_advisory_lock(${TEMPLATE_LOCK_NS}, ${templateLockId})`;
  try {
    if (await databaseExists(conn, slotDbName)) {
      return;
    }
    await conn.unsafe(`CREATE DATABASE "${slotDbName}" TEMPLATE "${templateDbName}"`);
    await conn.unsafe(`ALTER DATABASE "${slotDbName}" SET synchronous_commit = off`);
  } finally {
    await conn`SELECT pg_advisory_unlock(${TEMPLATE_LOCK_NS}, ${templateLockId})`;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

async function cleanupDeferredResources(
  conn: AdminConn,
  deferredEntries: DeferredPostgresCleanupEntry[],
): Promise<void> {
  const allDatabases = [...new Set(deferredEntries.map((entry) => entry.database))];
  const allRoles = [...new Set(deferredEntries.flatMap((entry) => (entry.role ? [entry.role] : [])))];
  if (allDatabases.length === 0 && allRoles.length === 0) return;

  const failures: unknown[] = [];
  for (const databaseName of allDatabases) {
    try {
      await conn.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const roleName of allRoles) {
    try {
      await conn.unsafe(`DROP ROLE IF EXISTS "${roleName}"`);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Could not drop every deferred PostgreSQL test resource");
  }
}

/**
 * Opportunistically prune stale template/slot/legacy test databases ONLY when no
 * other test runner holds any active slot lock, so `DROP DATABASE` checkpoints
 * never stall concurrent worktrees.
 */
async function pruneStaleDatabasesIfIdle(
  conn: AdminConn,
  currentTemplateKey: string,
): Promise<void> {
  const [gcLock] = await conn<{ acquired: boolean }[]>`
    SELECT pg_try_advisory_lock(${GC_LOCK_NS}, 1) AS acquired
  `;
  if (!gcLock?.acquired) return;

  try {
    const [activeSlots] = await conn<{ count: string }[]>`
      SELECT count(*)::text AS count
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND classid::bigint = ${SLOT_LOCK_NS}
    `;
    if (Number(activeSlots?.count ?? "0") > 0) return;

    const candidates = await conn<{ datname: string }[]>`
      SELECT d.datname
      FROM pg_database d
      WHERE (
        d.datname LIKE 'influence_test_tpl_%'
        OR d.datname LIKE 'influence_test_slot_%'
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname
      )
      ORDER BY d.datname
    `;

    let dropped = 0;
    const maxDropsPerRun = 2;
    for (const { datname } of candidates) {
      if (dropped >= maxDropsPerRun) break;

      if (
        datname === `influence_test_tpl_${currentTemplateKey}`
        || datname.startsWith(`influence_test_slot_${currentTemplateKey}_`)
      ) {
        continue;
      }

      const legacyMatch = /^influence_test_(\d+)_[a-f0-9]+_s\d+$/.exec(datname);
      if (legacyMatch && isProcessAlive(Number(legacyMatch[1]))) {
        continue;
      }

      const initMatch = /^influence_test_tpl_[a-f0-9]+_init_(\d+)_[a-f0-9]+$/.exec(datname);
      if (initMatch && isProcessAlive(Number(initMatch[1]))) {
        continue;
      }

      try {
        await conn.unsafe(`DROP DATABASE IF EXISTS "${datname}"`);
        dropped += 1;
      } catch {
        // Ignore if another process connected concurrently.
      }
    }
  } finally {
    await conn`SELECT pg_advisory_unlock(${GC_LOCK_NS}, 1)`;
  }
}

function runShardProcess(
  task: ShardTask,
  databaseUrl: string,
  deferredCleanupFile: string,
  poolMax: number,
  accountEmailHmacKey: string,
): Bun.Subprocess {
  return Bun.spawn(
    [
      process.execPath,
      "test",
      "--config=../../bunfig.toml",
      ...task.bunArgs,
      "--max-concurrency",
      "1",
      "--timeout",
      "60000",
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
        ACCOUNT_EMAIL_HMAC_KEY: accountEmailHmacKey,
        INFLUENCE_TEST_DB_PREMIGRATED: "1",
        INFLUENCE_TEST_DB_ISOLATED: "1",
        DB_POOL_MAX: process.env.DB_POOL_MAX ?? String(poolMax),
        DB_IDLE_TIMEOUT_SECONDS: process.env.DB_IDLE_TIMEOUT_SECONDS ?? "5",
        [DEFERRED_POSTGRES_CLEANUP_ENV]: deferredCleanupFile,
      },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
}

// ---------------------------------------------------------------------------
// Main entrypoint
// ---------------------------------------------------------------------------

const accountEmailHmacKey = (process.env.ACCOUNT_EMAIL_HMAC_KEY ??= DEFAULT_ACCOUNT_EMAIL_HMAC_KEY);
const { shard: requestedShard, bunArgs } = parseArgs(process.argv.slice(2));
const baseUrl = isolatedTestDatabaseBaseUrl();
const adminUrl = databaseUrlFor(baseUrl, "postgres");
const runId = `${process.pid}_${randomBytes(6).toString("hex")}`;
const deferredCleanupFile = join(tmpdir(), `influence-pg-cleanup-${runId}.ndjson`);

const shardTasks: ShardTask[] = requestedShard
  ? [{ label: `${requestedShard.index}/${requestedShard.total}`, bunArgs: [".", ...bunArgs, `--shard=${requestedShard.index}/${requestedShard.total}`] }]
  : hasExplicitPositionalArgs(bunArgs)
    ? [{ label: "1/1", bunArgs }]
    : buildBalancedShards(discoverApiTestFiles(API_ROOT), resolveDefaultShardCount(), bunArgs);

const { templateKey, templateLockId } = computeTemplateKey();
const templateDbName = `influence_test_tpl_${templateKey}`;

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

const adminClient = postgres(adminUrl, {
  max: 1,
  onnotice: () => {},
  connection: { application_name: "influence-test-runner" },
});

let adminConn: AdminConn | null = null;
const inProcessLeasedSlots = new Set<number>();
let leaseQueue: Promise<unknown> = Promise.resolve();

function serializeAdmin<T>(fn: () => Promise<T>): Promise<T> {
  const next = leaseQueue.then(fn, fn);
  leaseQueue = next.catch(() => {});
  return next;
}

let shardRuns: Promise<number>[] = [];

try {
  adminConn = await adminClient.reserve();

  const [maxConnRow] = await adminConn<{ setting: string }[]>`
    SELECT setting FROM pg_settings WHERE name = 'max_connections'
  `;
  const maxConnections = Number(maxConnRow?.setting ?? "100");
  // Concurrency tests can hold up to 4-5 simultaneous transactions/queries on one
  // shard pool, so keep at least 6 pooled connections per shard while bounding the
  // cluster-wide active shard count by both max_connections and host CPU cores so
  // concurrent worktree pushes never exhaust connections or thrash CPU/Docker I/O.
  const poolMax = 6;
  const reservedConnections = Math.min(24, Math.max(16, Math.floor(maxConnections * 0.16)));
  const connectionSlots = Math.max(2, Math.floor((maxConnections - reservedConnections) / (poolMax + 1)));
  const cpus = typeof availableParallelism === "function" ? availableParallelism() : 4;
  const cpuSlots = Math.max(4, Math.floor(cpus * 0.85));
  const maxClusterSlots = Math.min(connectionSlots, cpuSlots);

  await ensureTemplateDatabase(adminConn, baseUrl, templateDbName, templateLockId);
  if (receivedSignal) throw new Error("PostgreSQL test run was interrupted before shard startup");

  const acquireSlot = async (): Promise<{ slotId: number; dbName: string }> => {
    for (;;) {
      if (receivedSignal) throw new Error("PostgreSQL test run was interrupted while waiting for a database slot");
      const leased = await serializeAdmin(async () => {
        for (let slotId = 0; slotId < maxClusterSlots; slotId += 1) {
          if (inProcessLeasedSlots.has(slotId)) continue;
          const [row] = await adminConn!<{ acquired: boolean }[]>`
            SELECT pg_try_advisory_lock(${SLOT_LOCK_NS}, ${slotId}) AS acquired
          `;
          if (row?.acquired) {
            inProcessLeasedSlots.add(slotId);
            const dbName = `influence_test_slot_${templateKey}_${slotId}`;
            try {
              await ensureSlotDatabase(adminConn!, dbName, templateDbName, templateLockId);
            } catch (error) {
              inProcessLeasedSlots.delete(slotId);
              await adminConn!`SELECT pg_advisory_unlock(${SLOT_LOCK_NS}, ${slotId})`;
              throw error;
            }
            return { slotId, dbName };
          }
        }
        return null;
      });
      if (leased) return leased;
      await Bun.sleep(150);
    }
  };

  const releaseSlot = async (slotId: number): Promise<void> => {
    await serializeAdmin(async () => {
      if (!inProcessLeasedSlots.has(slotId)) return;
      inProcessLeasedSlots.delete(slotId);
      await adminConn!`SELECT pg_advisory_unlock(${SLOT_LOCK_NS}, ${slotId})`;
    });
  };

  shardRuns = shardTasks.map(async (task) => {
    const { slotId, dbName } = await acquireSlot();
    try {
      if (receivedSignal) return 1;
      const child = runShardProcess(
        task,
        databaseUrlFor(baseUrl, dbName),
        deferredCleanupFile,
        poolMax,
        accountEmailHmacKey,
      );
      childProcesses.add(child);
      try {
        const result = await child.exited;
        console.log(`[PostgreSQL tests ${task.label}] exited with status ${result}`);
        return result;
      } finally {
        childProcesses.delete(child);
      }
    } finally {
      await releaseSlot(slotId);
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

  if (adminConn) {
    try {
      await cleanupDeferredResources(adminConn, deferredEntries);
    } catch (error) {
      console.error(error instanceof Error ? `Could not clean up deferred PostgreSQL resources: ${error.message}` : error);
      exitCode = 1;
    }

    try {
      await pruneStaleDatabasesIfIdle(adminConn, templateKey);
    } catch {
      // Opportunistic GC should never fail a passing test run.
    }

    adminConn.release();
  }

  try {
    await adminClient.end({ timeout: 5 });
  } catch (error) {
    console.error(error instanceof Error ? `Could not close PostgreSQL admin connection: ${error.message}` : error);
    exitCode = 1;
  }

  process.off("SIGINT", handleSigint);
  process.off("SIGTERM", handleSigterm);
}

process.exitCode = receivedSignal === "SIGINT" ? 130 : receivedSignal === "SIGTERM" ? 143 : exitCode;
