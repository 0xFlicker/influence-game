import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { schema } from "../db/index.js";
import {
  buildBalancedShards,
  discoverApiTestFiles,
  isManagedTestDatabaseName,
  isStaleManagedTestDatabase,
  MAX_SHARD_POOL_MAX,
  parseRunnerArgs,
  quoteIdentifier,
  resolveClusterSlotBudget,
  resolveDefaultShardCount,
  resolveEffectivePoolMax,
  validateIsolatedTestDatabaseBaseUrl,
} from "../scripts/postgres-test-runner-lib.js";
import {
  GC_LOCK_NS,
  releaseSlotLease,
  tryLeaseAvailableSlot,
} from "../scripts/postgres-test-slot-pool.js";
import { setupTestDB } from "./test-utils.js";

const API_ROOT = resolve(import.meta.dir, "../..");

function resolveLifecycleBaseDatabaseUrl(): URL {
  const raw =
    process.env.INFLUENCE_TEST_DATABASE_BASE_URL
    ?? process.env.TEST_DATABASE_URL
    ?? "postgresql://influence:influence@127.0.0.1:54320/influence_test";
  return validateIsolatedTestDatabaseBaseUrl(raw);
}

describe("PostgreSQL test runner library", () => {
  test("strictly validates managed database names and rejects unrelated names", () => {
    const hashA = "0123456789abcdef";
    const hashB = "fedcba9876543210";

    expect(isManagedTestDatabaseName(`influence_test_tpl_${hashA}`)).toBe(true);
    expect(isManagedTestDatabaseName(`influence_test_tpl_${hashA}_init_12345_abcdef`)).toBe(true);
    expect(isManagedTestDatabaseName(`influence_test_slot_${hashA}_0`)).toBe(true);
    expect(isManagedTestDatabaseName(`influence_test_slot_${hashA}_42`)).toBe(true);
    expect(isManagedTestDatabaseName(`influence_test_dirty_${hashA}_0`)).toBe(true);

    // Unrelated databases with similar prefixes or wildcards must never match.
    expect(isManagedTestDatabaseName("influence_test_slot_backup")).toBe(false);
    expect(isManagedTestDatabaseName("influence_test_tpl_backup")).toBe(false);
    expect(isManagedTestDatabaseName("influence_test_dirty_backup")).toBe(false);
    expect(isManagedTestDatabaseName("influence_test_slot_0123456789abcdef_extra")).toBe(false);
    expect(isManagedTestDatabaseName("influence_dev")).toBe(false);
    expect(isManagedTestDatabaseName("influence_test")).toBe(false);
    expect(isManagedTestDatabaseName(`influenceXtestXslotX${hashA}_0`)).toBe(false);

    // Current hash template/slot DBs and live init staging DBs are never stale.
    expect(isStaleManagedTestDatabase(`influence_test_tpl_${hashA}`, hashA, () => false)).toBe(false);
    expect(isStaleManagedTestDatabase(`influence_test_slot_${hashA}_3`, hashA, () => false)).toBe(false);
    expect(isStaleManagedTestDatabase(`influence_test_tpl_${hashB}_init_999_abcdef`, hashA, (pid) => pid === 999)).toBe(false);

    // Old hash databases, retired dirty databases, and dead init staging DBs are stale.
    expect(isStaleManagedTestDatabase(`influence_test_tpl_${hashB}`, hashA, () => false)).toBe(true);
    expect(isStaleManagedTestDatabase(`influence_test_slot_${hashB}_0`, hashA, () => false)).toBe(true);
    expect(isStaleManagedTestDatabase(`influence_test_dirty_${hashA}_0`, hashA, () => false)).toBe(true);
    expect(isStaleManagedTestDatabase(`influence_test_tpl_${hashB}_init_999_abcdef`, hashA, () => false)).toBe(true);

    expect(quoteIdentifier('weird"name')).toBe('"weird""name"');

    // Disposable loopback URL validation rejects remote hosts and non-_test databases.
    expect(() =>
      validateIsolatedTestDatabaseBaseUrl("postgresql://influence:influence@db.example.com:5432/influence_test"),
    ).toThrow(/loopback/);
    expect(() =>
      validateIsolatedTestDatabaseBaseUrl("postgresql://influence:influence@127.0.0.1:54320/influence_dev"),
    ).toThrow(/_test/);
    expect(() =>
      validateIsolatedTestDatabaseBaseUrl("postgresql://influence:influence@127.0.0.1:54320/influence_test?database=influence_dev"),
    ).toThrow(/query parameter/);
    expect(() =>
      validateIsolatedTestDatabaseBaseUrl("postgresql://influence:influence@127.0.0.1:54320/influence_test?host=db.example.com"),
    ).toThrow(/query parameter/);
    expect(
      validateIsolatedTestDatabaseBaseUrl("postgresql://influence:influence@127.0.0.1:54320/influence_test").hostname,
    ).toBe("127.0.0.1");
  });

  test("enforces a uniform cluster-wide connection budget across mixed DB_POOL_MAX overrides", () => {
    expect(resolveEffectivePoolMax({})).toBe(MAX_SHARD_POOL_MAX);
    expect(resolveEffectivePoolMax({ DB_POOL_MAX: "4" })).toBe(4);
    expect(resolveEffectivePoolMax({ DB_POOL_MAX: "40" })).toBe(MAX_SHARD_POOL_MAX);
    expect(() => resolveEffectivePoolMax({ DB_POOL_MAX: "0" })).toThrow();
    expect(() => resolveEffectivePoolMax({ DB_POOL_MAX: "101" })).toThrow();

    // Mixed runners with DB_POOL_MAX=40 vs default share the exact same cluster slot budget.
    const defaultBudget = resolveClusterSlotBudget({
      maxConnections: 100,
      effectivePoolMax: resolveEffectivePoolMax({}),
      cpuCount: 18,
    });
    const overrideBudget = resolveClusterSlotBudget({
      maxConnections: 100,
      effectivePoolMax: resolveEffectivePoolMax({ DB_POOL_MAX: "40" }),
      cpuCount: 18,
    });
    expect(overrideBudget).toEqual(defaultBudget);
    expect(defaultBudget.connectionsPerShard).toBe(MAX_SHARD_POOL_MAX + 2);
    expect(defaultBudget.connectionSlots).toBe(10);
    expect(defaultBudget.cpuSlots).toBe(8);
    expect(defaultBudget.maxClusterSlots).toBe(8);

    // 400 connections on 18 CPUs -> capped by CPU slots (8) to avoid multi-worktree thrashing
    const wide = resolveClusterSlotBudget({ maxConnections: 400, effectivePoolMax: 6, cpuCount: 18 });
    expect(wide.connectionSlots).toBeGreaterThan(wide.cpuSlots);
    expect(wide.maxClusterSlots).toBe(8);

    // 50 connections on 18 CPUs -> capped by connection slots (5) rather than CPU slots (8)
    const connLimited = resolveClusterSlotBudget({ maxConnections: 50, effectivePoolMax: 6, cpuCount: 18 });
    expect(connLimited.connectionSlots).toBe(5);
    expect(connLimited.cpuSlots).toBe(8);
    expect(connLimited.maxClusterSlots).toBe(5);

    // Undersized cluster that cannot safely fit even 1 shard must fail closed.
    expect(() =>
      resolveClusterSlotBudget({ maxConnections: 12, effectivePoolMax: 6, cpuCount: 4 }),
    ).toThrow(/too small/);
  });

  test("discovers all supported Bun test file patterns with exact classifier parity", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "pg-runner-discovery-"));
    try {
      mkdirSync(join(tempRoot, "src/__tests__"), { recursive: true });
      mkdirSync(join(tempRoot, "src/e2e"), { recursive: true });
      mkdirSync(join(tempRoot, "drizzle"), { recursive: true });
      mkdirSync(join(tempRoot, "node_modules/pkg"), { recursive: true });

      const expected = [
        "drizzle/example.test.ts",
        "root_spec.js",
        "src/__tests__/a.test.ts",
        "src/__tests__/b.spec.tsx",
        "src/__tests__/c_test.ts",
        "src/__tests__/d_spec.jsx",
      ];
      const excluded = [
        "src/__tests__/helper.ts",
        "src/__tests__/foo.live-provider.test.ts",
        "src/__tests__/bar.external-smoke.test.ts",
        "src/e2e/flow.e2e.test.ts",
        "node_modules/pkg/ignored.test.ts",
      ];

      for (const rel of [...expected, ...excluded]) {
        writeFileSync(join(tempRoot, rel), "// fixture\n");
      }

      const discovered = discoverApiTestFiles(tempRoot);
      expect(discovered).toEqual(expected.sort());
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("balanced LPT sharding partitions every API test file exactly once with heavy files separated", () => {
    const files = discoverApiTestFiles(API_ROOT);
    expect(files.length).toBeGreaterThan(250);

    const shards = buildBalancedShards(API_ROOT, files, 8, []);
    expect(shards).toHaveLength(8);

    const flattened = shards.flatMap((shard) => shard.bunArgs);
    expect(new Set(flattened).size).toBe(files.length);
    expect(flattened.length).toBe(files.length);

    const heavyFiles = [
      "src/__tests__/championship-execution.test.ts",
      "src/__tests__/game-retry.test.ts",
      "src/__tests__/championship-execution-finale.test.ts",
    ];
    const heavyShardLabels = new Set(
      heavyFiles.map((file) => shards.find((shard) => shard.bunArgs.includes(file))?.label),
    );
    expect(heavyShardLabels.size).toBe(heavyFiles.length);
  });

  test("parses explicit CI --shard flags and rejects unsafe concurrency overrides", () => {
    expect(parseRunnerArgs(["--shard=3/8", "-t", "smoke"])).toEqual({
      shard: { index: 3, total: 8 },
      bunArgs: ["-t", "smoke"],
    });
    expect(() => parseRunnerArgs(["--max-concurrency=4"])).toThrow(/serially/);
    expect(() => parseRunnerArgs(["--parallel"])).toThrow(/serially/);
    expect(resolveDefaultShardCount({}, 18)).toBe(8);
    expect(resolveDefaultShardCount({}, 8)).toBe(4);
    expect(resolveDefaultShardCount({}, 4)).toBe(4);
    expect(resolveDefaultShardCount({ POSTGRES_TEST_SHARDS: "6" }, 18)).toBe(6);
  });

  test("setupTestDB restores default inference_plans version to 1 even when policy is unchanged", async () => {
    const db = await setupTestDB();
    await db
      .update(schema.inferencePlans)
      .set({ version: 2 })
      .where(eq(schema.inferencePlans.id, "free"));

    const [bumped] = await db
      .select({ version: schema.inferencePlans.version })
      .from(schema.inferencePlans)
      .where(eq(schema.inferencePlans.id, "free"));
    expect(bumped?.version).toBe(2);

    const resetDb = await setupTestDB();
    const plans = await resetDb
      .select({ id: schema.inferencePlans.id, version: schema.inferencePlans.version })
      .from(schema.inferencePlans);
    expect(plans.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "faf", version: 1 },
      { id: "free", version: 1 },
    ]);
  });

  test("isolated slot pool enforces cross-connection exclusivity, dirty-slot rebuild, and bounded retirement", async () => {
    const baseUrl = resolveLifecycleBaseDatabaseUrl();
    const adminUrl = new URL(baseUrl);
    adminUrl.pathname = "/postgres";

    // Use a per-test unique template key and advisory-lock namespace so this
    // lifecycle test is 100% isolated from sibling shards and concurrent worktrees.
    const templateKey = randomBytes(8).toString("hex");
    const templateDbName = `influence_test_tpl_${templateKey}`;
    const slotLockNamespace = 0x54000000 | (Number.parseInt(templateKey.slice(0, 6), 16) & 0x00ffffff);
    const templateLockNamespace = slotLockNamespace ^ 0x01000000;
    const templateLockId = Number.parseInt(templateKey.slice(0, 7), 16);

    const clientA = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    const clientB = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    const connA = await clientA.reserve();
    const connB = await clientB.reserve();
    const leasedA = new Set<number>();
    const leasedB = new Set<number>();
    const createdDatabases = new Set<string>([templateDbName]);

    const dbUrlFor = (dbName: string): string => {
      const next = new URL(baseUrl);
      next.pathname = `/${dbName}`;
      return next.toString();
    };

    let holdsSharedGcLock = false;
    try {
      // Hold the shared GC lock before creating temporary databases so a
      // concurrent runner cannot collect them even when this test runs standalone.
      await connA`SELECT pg_advisory_lock_shared(${GC_LOCK_NS}, 1)`;
      holdsSharedGcLock = true;
      await connA.unsafe(`CREATE DATABASE ${quoteIdentifier(templateDbName)} TEMPLATE template0`);

      // 1. Overlapping cross-connection leases must select distinct slots.
      const leaseA = await tryLeaseAvailableSlot({
        conn: connA,
        maxClusterSlots: 2,
        inProcessLeasedSlots: leasedA,
        slotLockNamespace,
        templateDbName,
        templateKey,
        templateLockNamespace,
        templateLockId,
      });
      const leaseB = await tryLeaseAvailableSlot({
        conn: connB,
        maxClusterSlots: 2,
        inProcessLeasedSlots: leasedB,
        slotLockNamespace,
        templateDbName,
        templateKey,
        templateLockNamespace,
        templateLockId,
      });
      expect(leaseA).not.toBeNull();
      expect(leaseB).not.toBeNull();
      createdDatabases.add(leaseA!.dbName);
      createdDatabases.add(leaseB!.dbName);
      expect(leaseA!.slotId).toBe(0);
      expect(leaseB!.slotId).toBe(1);
      expect(leaseA!.dbName).not.toBe(leaseB!.dbName);

      // A third lease attempt while both slots are held must return null.
      const leaseOverflow = await tryLeaseAvailableSlot({
        conn: connA,
        maxClusterSlots: 2,
        inProcessLeasedSlots: leasedA,
        slotLockNamespace,
        templateDbName,
        templateKey,
        templateLockNamespace,
        templateLockId,
      });
      expect(leaseOverflow).toBeNull();

      // Release slot 1 cleanly; contaminate slot 0 and release it dirty (cleanExit=false).
      await releaseSlotLease({
        conn: connB,
        slotId: leaseB!.slotId,
        dbName: leaseB!.dbName,
        cleanExit: true,
        inProcessLeasedSlots: leasedB,
        slotLockNamespace,
      });

      const slotSql = postgres(dbUrlFor(leaseA!.dbName), { max: 1, onnotice: () => {} });
      try {
        await slotSql.unsafe("CREATE TABLE public.__runner_dirty_sentinel (id int)");
        const [created] = await slotSql<{ reg: string | null }[]>`
          SELECT to_regclass('public.__runner_dirty_sentinel') AS reg
        `;
        expect(created?.reg).not.toBeNull();
      } finally {
        await slotSql.end({ timeout: 2 });
      }

      await releaseSlotLease({
        conn: connA,
        slotId: leaseA!.slotId,
        dbName: leaseA!.dbName,
        cleanExit: false,
        inProcessLeasedSlots: leasedA,
        slotLockNamespace,
      });

      // 2. Re-acquiring slot 0 must retire the contaminated DB and rebuild slot 0 cleanly.
      const rebuilt = await tryLeaseAvailableSlot({
        conn: connA,
        maxClusterSlots: 2,
        inProcessLeasedSlots: leasedA,
        slotLockNamespace,
        templateDbName,
        templateKey,
        templateLockNamespace,
        templateLockId,
      });
      expect(rebuilt).not.toBeNull();
      expect(rebuilt!.slotId).toBe(leaseA!.slotId);
      expect(rebuilt!.dbName).toBe(leaseA!.dbName);
      createdDatabases.add(`influence_test_dirty_${templateKey}_0`);

      const rebuiltSql = postgres(dbUrlFor(rebuilt!.dbName), { max: 1, onnotice: () => {} });
      try {
        const [sentinel] = await rebuiltSql<{ reg: string | null }[]>`
          SELECT to_regclass('public.__runner_dirty_sentinel') AS reg
        `;
        expect(sentinel?.reg).toBeNull();
      } finally {
        await rebuiltSql.end({ timeout: 2 });
      }

      // 3. Repeated dirty rebuild on slot 0 must reuse/drop the single per-slot retired DB.
      await releaseSlotLease({
        conn: connA,
        slotId: rebuilt!.slotId,
        dbName: rebuilt!.dbName,
        cleanExit: false,
        inProcessLeasedSlots: leasedA,
        slotLockNamespace,
      });
      const rebuiltAgain = await tryLeaseAvailableSlot({
        conn: connA,
        maxClusterSlots: 2,
        inProcessLeasedSlots: leasedA,
        slotLockNamespace,
        templateDbName,
        templateKey,
        templateLockNamespace,
        templateLockId,
      });
      expect(rebuiltAgain?.dbName).toBe(leaseA!.dbName);

      const dirtyRows = await connA<{ datname: string }[]>`
        SELECT datname FROM pg_database
        WHERE datname LIKE ${`influence_test_dirty_${templateKey}_%`}
      `;
      expect(dirtyRows).toHaveLength(1);

      await releaseSlotLease({
        conn: connA,
        slotId: rebuiltAgain!.slotId,
        dbName: rebuiltAgain!.dbName,
        cleanExit: true,
        inProcessLeasedSlots: leasedA,
        slotLockNamespace,
      });
    } finally {
      for (const dbName of createdDatabases) {
        try {
          await connA.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(dbName)} WITH (FORCE)`);
        } catch {
          // Best-effort cleanup of isolated test databases.
        }
      }
      if (holdsSharedGcLock) {
        try {
          await connA`SELECT pg_advisory_unlock_shared(${GC_LOCK_NS}, 1)`;
        } catch {
          // Released when connection closes.
        }
      }
      connA.release();
      connB.release();
      await Promise.allSettled([clientA.end({ timeout: 2 }), clientB.end({ timeout: 2 })]);
    }
  }, 60_000);
});
