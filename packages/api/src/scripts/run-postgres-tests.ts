import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { calculateMigrationSet } from "../db/migrate.js";
import { applyMigrationsSerialized } from "../db/serialized-migrations.js";
import { accountEmailKeyCheck } from "../lib/verified-email.js";
import {
  DEFERRED_POSTGRES_CLEANUP_ENV,
  readDeferredPostgresCleanupEntries,
  type DeferredPostgresCleanupEntry,
} from "./postgres-test-cleanup.js";
import {
  buildBalancedShards,
  discoverApiTestFiles,
  hasExplicitPositionalArgs,
  isStaleManagedTestDatabase,
  parseRunnerArgs,
  quoteIdentifier,
  resolveClusterSlotBudget,
  resolveDefaultShardCount,
  resolveEffectivePoolMax,
  type ShardTask,
} from "./postgres-test-runner-lib.js";

const DEFAULT_TEST_DATABASE_URL =
  "postgresql://influence:influence@127.0.0.1:54320/influence_test";
const API_ROOT = resolve(import.meta.dir, "../..");
const MIGRATIONS_DIR = resolve(API_ROOT, "drizzle");

// Advisory lock namespaces (distinct 32-bit integers)
const TEMPLATE_LOCK_NS = 0x494e4654; // "INFT" — template creation & cloning
const SLOT_LOCK_NS = 0x494e4653; // "INFS" — per-slot exclusive lease across worktrees
const GC_LOCK_NS = 0x494e4647; // "INFG" — shared while active, exclusive during stale-DB GC

const DEFAULT_ACCOUNT_EMAIL_HMAC_KEY = Buffer.alloc(32, 7).toString("base64");
const SLOT_STATE_CLEAN = "influence-slot:clean";
const SLOT_STATE_DIRTY = "influence-slot:dirty";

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

type AdminConn = Awaited<ReturnType<ReturnType<typeof postgres>["reserve"]>>;

async function getDatabaseInfo(
  conn: AdminConn,
  databaseName: string,
): Promise<{ exists: boolean; comment: string | null; activeConnections: number }> {
  const rows = await conn<{ comment: string | null; active_connections: string }[]>`
    SELECT
      shobj_description(d.oid, 'pg_database') AS comment,
      (SELECT count(*)::text FROM pg_stat_activity a WHERE a.datname = d.datname) AS active_connections
    FROM pg_database d
    WHERE d.datname = ${databaseName}
  `;
  const row = rows[0];
  if (!row) return { exists: false, comment: null, activeConnections: 0 };
  return {
    exists: true,
    comment: row.comment,
    activeConnections: Number(row.active_connections),
  };
}

async function ensureTemplateDatabase(
  conn: AdminConn,
  baseUrl: URL,
  templateDbName: string,
  templateLockId: number,
): Promise<void> {
  if ((await getDatabaseInfo(conn, templateDbName)).exists) return;

  await conn`SELECT pg_advisory_lock(${TEMPLATE_LOCK_NS}, ${templateLockId})`;
  try {
    if ((await getDatabaseInfo(conn, templateDbName)).exists) return;

    const stagingName = `${templateDbName}_init_${process.pid}_${randomBytes(3).toString("hex")}`;
    await conn.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(stagingName)} WITH (FORCE)`);
    await conn.unsafe(`CREATE DATABASE ${quoteIdentifier(stagingName)} TEMPLATE template0`);
    try {
      await conn.unsafe(`ALTER DATABASE ${quoteIdentifier(stagingName)} SET synchronous_commit = off`);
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
      await conn.unsafe(
        `ALTER DATABASE ${quoteIdentifier(stagingName)} RENAME TO ${quoteIdentifier(templateDbName)}`,
      );
    } catch (error) {
      try {
        await conn.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(stagingName)} WITH (FORCE)`);
      } catch {
        // Ignore secondary cleanup error.
      }
      throw error;
    }
  } finally {
    await conn`SELECT pg_advisory_unlock(${TEMPLATE_LOCK_NS}, ${templateLockId})`;
  }
}

/**
 * Prepare a leased slot database for a shard:
 * - If a surviving child from a previously killed runner is still connected,
 *   return `false` so the caller tries another slot without interfering.
 * - If the slot exists and is marked clean, mark it dirty and reuse it (0ms).
 * - If the slot is missing or was left dirty (e.g., interrupted/failed shard
 *   that may have installed test triggers or schema fixtures), rebuild it fresh
 *   from the pre-migrated template database.
 */
async function prepareSlotDatabase(
  conn: AdminConn,
  slotDbName: string,
  slotId: number,
  templateDbName: string,
  templateKey: string,
  templateLockId: number,
): Promise<boolean> {
  const info = await getDatabaseInfo(conn, slotDbName);
  if (info.exists && info.activeConnections > 0) {
    return false;
  }

  if (info.exists && info.comment === SLOT_STATE_CLEAN) {
    await conn.unsafe(
      `COMMENT ON DATABASE ${quoteIdentifier(slotDbName)} IS '${SLOT_STATE_DIRTY}'`,
    );
    return true;
  }

  await conn`SELECT pg_advisory_lock(${TEMPLATE_LOCK_NS}, ${templateLockId})`;
  try {
    const freshInfo = await getDatabaseInfo(conn, slotDbName);
    if (freshInfo.exists && freshInfo.activeConnections > 0) {
      return false;
    }
    if (freshInfo.exists) {
      // Bound retired dirty databases to at most 1 per slot: if a previous
      // retired database for this slot still exists (e.g., repeated interruptions
      // without an idle GC pass), reclaim it first, then retire the current slot
      // via an instant catalog rename and clone fresh from the template.
      const retiredName = `influence_test_dirty_${templateKey}_${slotId}`;
      const retiredInfo = await getDatabaseInfo(conn, retiredName);
      if (retiredInfo.exists) {
        if (retiredInfo.activeConnections > 0) return false;
        await conn.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(retiredName)}`);
      }
      await conn.unsafe(
        `ALTER DATABASE ${quoteIdentifier(slotDbName)} RENAME TO ${quoteIdentifier(retiredName)}`,
      );
    }
    await conn.unsafe(
      `CREATE DATABASE ${quoteIdentifier(slotDbName)} TEMPLATE ${quoteIdentifier(templateDbName)}`,
    );
    await conn.unsafe(
      `ALTER DATABASE ${quoteIdentifier(slotDbName)} SET synchronous_commit = off`,
    );
    await conn.unsafe(
      `COMMENT ON DATABASE ${quoteIdentifier(slotDbName)} IS '${SLOT_STATE_DIRTY}'`,
    );
    return true;
  } finally {
    await conn`SELECT pg_advisory_unlock(${TEMPLATE_LOCK_NS}, ${templateLockId})`;
  }
}

async function markSlotClean(conn: AdminConn, slotDbName: string): Promise<void> {
  await conn.unsafe(
    `COMMENT ON DATABASE ${quoteIdentifier(slotDbName)} IS '${SLOT_STATE_CLEAN}'`,
  );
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
      await conn.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)} WITH (FORCE)`);
    } catch (error) {
      failures.push(error);
    }
  }
  for (const roleName of allRoles) {
    try {
      await conn.unsafe(`DROP ROLE IF EXISTS ${quoteIdentifier(roleName)}`);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Could not drop every deferred PostgreSQL test resource");
  }
}

/**
 * Opportunistically prune stale template/slot databases ONLY under the exclusive
 * GC advisory lock (which cannot be acquired while any runner holds the shared
 * GC lock), and only for strictly validated generated database names.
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

    const [activeLegacyShards] = await conn<{ count: string }[]>`
      SELECT count(*)::text AS count
      FROM pg_stat_activity
      WHERE datname ~ '^influence_test_[0-9]+_[a-f0-9]+_s[0-9]+$'
        AND pid <> pg_backend_pid()
    `;
    if (Number(activeLegacyShards?.count ?? "0") > 0) return;

    const candidates = await conn<{ datname: string }[]>`
      SELECT d.datname
      FROM pg_database d
      WHERE (
        d.datname ~ '^influence_test_tpl_[0-9a-f]{16}(?:_init_[0-9]+_[0-9a-f]{6})?$'
        OR d.datname ~ '^influence_test_slot_[0-9a-f]{16}_[0-9]+$'
        OR d.datname ~ '^influence_test_dirty_[0-9a-f]{16}_[0-9]+$'
      )
      AND NOT EXISTS (
        SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname
      )
      ORDER BY
        CASE WHEN d.datname LIKE 'influence\_test\_dirty\_%' ESCAPE '\' THEN 0 ELSE 1 END,
        d.datname
    `;

    // Reclaim retired dirty databases promptly (up to a full cluster pool) so
    // repeated interrupted runs cannot accumulate unboundedly; keep old-hash
    // template/slot cleanup bounded per run.
    let droppedDirty = 0;
    let droppedOldHash = 0;
    const maxDirtyDropsPerRun = 32;
    const maxOldHashDropsPerRun = 4;
    for (const { datname } of candidates) {
      if (!isStaleManagedTestDatabase(datname, currentTemplateKey, isProcessAlive)) {
        continue;
      }
      const isDirty = datname.startsWith("influence_test_dirty_");
      if (isDirty && droppedDirty >= maxDirtyDropsPerRun) continue;
      if (!isDirty && droppedOldHash >= maxOldHashDropsPerRun) continue;

      try {
        await conn.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(datname)}`);
        if (isDirty) droppedDirty += 1;
        else droppedOldHash += 1;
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
  baseDatabaseUrl: string,
  deferredCleanupFile: string,
  effectivePoolMax: number,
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
      "--path-ignore-patterns=src/e2e/**",
      "--path-ignore-patterns=**/*live-provider*",
      "--path-ignore-patterns=**/*external-smoke*",
    ],
    {
      cwd: API_ROOT,
      env: {
        ...process.env,
        DRIZZLE_MIGRATIONS_DIR: "./drizzle",
        TEST_DATABASE_URL: databaseUrl,
        INFLUENCE_TEST_DATABASE_BASE_URL: baseDatabaseUrl,
        ACCOUNT_EMAIL_HMAC_KEY: accountEmailHmacKey,
        INFLUENCE_TEST_DB_PREMIGRATED: "1",
        DB_POOL_MAX: String(effectivePoolMax),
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
const { shard: requestedShard, bunArgs } = parseRunnerArgs(process.argv.slice(2));
const baseUrl = isolatedTestDatabaseBaseUrl();
const adminUrl = databaseUrlFor(baseUrl, "postgres");
const runId = `${process.pid}_${randomBytes(6).toString("hex")}`;
const deferredCleanupFile = join(tmpdir(), `influence-pg-cleanup-${runId}.ndjson`);

const shardTasks: ShardTask[] = requestedShard
  ? [{ label: `${requestedShard.index}/${requestedShard.total}`, bunArgs: [".", ...bunArgs, `--shard=${requestedShard.index}/${requestedShard.total}`] }]
  : hasExplicitPositionalArgs(bunArgs)
    ? [{ label: "1/1", bunArgs }]
    : buildBalancedShards(API_ROOT, discoverApiTestFiles(API_ROOT), resolveDefaultShardCount(), bunArgs);

const { templateKey, templateLockId } = computeTemplateKey();
const templateDbName = `influence_test_tpl_${templateKey}`;

const childProcesses = new Set<Bun.Subprocess>();
let receivedSignal: NodeJS.Signals | undefined;
let aborted = false;
let exitCode = 0;

const stopChildren = (signal?: NodeJS.Signals) => {
  if (signal) receivedSignal ??= signal;
  aborted = true;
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
let holdsSharedGcLock = false;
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

  // Hold the shared GC lock from before template validation through all shard
  // execution so another runner's idle GC can never race template/slot startup.
  await adminConn`SELECT pg_advisory_lock_shared(${GC_LOCK_NS}, 1)`;
  holdsSharedGcLock = true;

  const [maxConnRow] = await adminConn<{ setting: string }[]>`
    SELECT setting FROM pg_settings WHERE name = 'max_connections'
  `;
  const maxConnections = Number(maxConnRow?.setting ?? "100");
  const effectivePoolMax = resolveEffectivePoolMax();
  const { maxClusterSlots } = resolveClusterSlotBudget({ maxConnections, effectivePoolMax });

  await ensureTemplateDatabase(adminConn, baseUrl, templateDbName, templateLockId);
  if (aborted) throw new Error("PostgreSQL test run was interrupted before shard startup");

  const acquireSlot = async (): Promise<{ slotId: number; dbName: string }> => {
    for (;;) {
      if (aborted) throw new Error("PostgreSQL test run was interrupted while waiting for a database slot");
      const leased = await serializeAdmin(async () => {
        if (aborted) return null;
        for (let slotId = 0; slotId < maxClusterSlots; slotId += 1) {
          if (inProcessLeasedSlots.has(slotId)) continue;
          const [row] = await adminConn!<{ acquired: boolean }[]>`
            SELECT pg_try_advisory_lock(${SLOT_LOCK_NS}, ${slotId}) AS acquired
          `;
          if (!row?.acquired) continue;

          inProcessLeasedSlots.add(slotId);
          const dbName = `influence_test_slot_${templateKey}_${slotId}`;
          try {
            const ready = await prepareSlotDatabase(
              adminConn!,
              dbName,
              slotId,
              templateDbName,
              templateKey,
              templateLockId,
            );
            if (!ready) {
              inProcessLeasedSlots.delete(slotId);
              await adminConn!`SELECT pg_advisory_unlock(${SLOT_LOCK_NS}, ${slotId})`;
              continue;
            }
          } catch (error) {
            inProcessLeasedSlots.delete(slotId);
            await adminConn!`SELECT pg_advisory_unlock(${SLOT_LOCK_NS}, ${slotId})`;
            throw error;
          }
          return { slotId, dbName };
        }
        return null;
      });
      if (leased) return leased;
      if (aborted) throw new Error("PostgreSQL test run was interrupted while waiting for a database slot");
      await Bun.sleep(150);
    }
  };

  const releaseSlot = async (slotId: number, dbName: string, cleanExit: boolean): Promise<void> => {
    await serializeAdmin(async () => {
      if (!inProcessLeasedSlots.has(slotId)) return;
      try {
        if (cleanExit && !aborted) {
          await markSlotClean(adminConn!, dbName);
        }
      } finally {
        inProcessLeasedSlots.delete(slotId);
        await adminConn!`SELECT pg_advisory_unlock(${SLOT_LOCK_NS}, ${slotId})`;
      }
    });
  };

  shardRuns = shardTasks.map(async (task) => {
    const { slotId, dbName } = await acquireSlot();
    let cleanExit = false;
    try {
      if (aborted) return 1;
      const child = runShardProcess(
        task,
        databaseUrlFor(baseUrl, dbName),
        baseUrl.toString(),
        deferredCleanupFile,
        effectivePoolMax,
        accountEmailHmacKey,
      );
      childProcesses.add(child);
      try {
        const result = await child.exited;
        cleanExit = result === 0 && !aborted;
        console.log(`[PostgreSQL tests ${task.label}] exited with status ${result}`);
        return result;
      } finally {
        childProcesses.delete(child);
      }
    } finally {
      await releaseSlot(slotId, dbName, cleanExit);
    }
  });

  const results = await Promise.all(shardRuns);
  if (results.some((result) => result !== 0)) exitCode = 1;
} catch (error) {
  stopChildren();
  console.error(error instanceof Error ? error.message : "PostgreSQL test runner failed");
  exitCode = 1;
} finally {
  stopChildren();
  if (shardRuns.length > 0) {
    await Promise.allSettled(shardRuns);
  }
  await leaseQueue;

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

    if (holdsSharedGcLock) {
      try {
        await adminConn`SELECT pg_advisory_unlock_shared(${GC_LOCK_NS}, 1)`;
      } catch {
        // Released automatically when connection closes.
      }
      holdsSharedGcLock = false;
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
