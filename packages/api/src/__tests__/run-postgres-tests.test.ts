import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { schema } from "../db/index.js";
import {
  buildBalancedShards,
  discoverApiTestFiles,
  isManagedTestDatabaseName,
  isStaleManagedTestDatabase,
  parseRunnerArgs,
  quoteIdentifier,
  resolveClusterSlotBudget,
  resolveDefaultShardCount,
  resolveEffectivePoolMax,
} from "../scripts/postgres-test-runner-lib.js";
import { setupTestDB } from "./test-utils.js";

const API_ROOT = resolve(import.meta.dir, "../..");

describe("PostgreSQL test runner library", () => {
  test("strictly validates managed database names and rejects unrelated names", () => {
    const hashA = "0123456789abcdef";
    const hashB = "fedcba9876543210";

    expect(isManagedTestDatabaseName(`influence_test_tpl_${hashA}`)).toBe(true);
    expect(isManagedTestDatabaseName(`influence_test_tpl_${hashA}_init_12345_abcdef`)).toBe(true);
    expect(isManagedTestDatabaseName(`influence_test_slot_${hashA}_0`)).toBe(true);
    expect(isManagedTestDatabaseName(`influence_test_slot_${hashA}_42`)).toBe(true);

    // Unrelated databases with similar prefixes or wildcards must never match.
    expect(isManagedTestDatabaseName("influence_test_slot_backup")).toBe(false);
    expect(isManagedTestDatabaseName("influence_test_tpl_backup")).toBe(false);
    expect(isManagedTestDatabaseName("influence_test_slot_0123456789abcdef_extra")).toBe(false);
    expect(isManagedTestDatabaseName("influence_dev")).toBe(false);
    expect(isManagedTestDatabaseName("influence_test")).toBe(false);
    expect(isManagedTestDatabaseName(`influenceXtestXslotX${hashA}_0`)).toBe(false);

    // Current hash databases and live init staging databases are never stale.
    expect(isStaleManagedTestDatabase(`influence_test_tpl_${hashA}`, hashA, () => false)).toBe(false);
    expect(isStaleManagedTestDatabase(`influence_test_slot_${hashA}_3`, hashA, () => false)).toBe(false);
    expect(isStaleManagedTestDatabase(`influence_test_tpl_${hashB}_init_999_abcdef`, hashA, (pid) => pid === 999)).toBe(false);

    // Old hash databases and dead init staging databases are stale.
    expect(isStaleManagedTestDatabase(`influence_test_tpl_${hashB}`, hashA, () => false)).toBe(true);
    expect(isStaleManagedTestDatabase(`influence_test_slot_${hashB}_0`, hashA, () => false)).toBe(true);
    expect(isStaleManagedTestDatabase(`influence_test_tpl_${hashB}_init_999_abcdef`, hashA, () => false)).toBe(true);

    expect(quoteIdentifier('weird"name')).toBe('"weird""name"');
  });

  test("enforces connection budgeting using effective DB_POOL_MAX and rejects undersized clusters", () => {
    expect(resolveEffectivePoolMax({})).toBe(6);
    expect(resolveEffectivePoolMax({ DB_POOL_MAX: "10" })).toBe(10);
    expect(() => resolveEffectivePoolMax({ DB_POOL_MAX: "0" })).toThrow();
    expect(() => resolveEffectivePoolMax({ DB_POOL_MAX: "101" })).toThrow();

    // 100 connections with DB_POOL_MAX=10 -> 12 connections/shard, 16 reserved -> floor(84/12) = 7 slots
    const tight = resolveClusterSlotBudget({ maxConnections: 100, effectivePoolMax: 10, cpuCount: 18 });
    expect(tight.connectionSlots).toBe(7);
    expect(tight.maxClusterSlots).toBe(7);

    // 400 connections with DB_POOL_MAX=6 on 18 CPUs -> capped by CPU slots (15)
    const wide = resolveClusterSlotBudget({ maxConnections: 400, effectivePoolMax: 6, cpuCount: 18 });
    expect(wide.connectionSlots).toBeGreaterThan(wide.cpuSlots);
    expect(wide.maxClusterSlots).toBe(15);

    // Undersized cluster that cannot safely fit even 1 shard must fail closed
    expect(() =>
      resolveClusterSlotBudget({ maxConnections: 12, effectivePoolMax: 10, cpuCount: 4 }),
    ).toThrow(/too small/);
  });

  test("discovers all supported Bun test file patterns and excludes e2e/live/external suites", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "pg-runner-discovery-"));
    try {
      mkdirSync(join(tempRoot, "src/__tests__"), { recursive: true });
      mkdirSync(join(tempRoot, "src/e2e"), { recursive: true });
      mkdirSync(join(tempRoot, "node_modules/pkg"), { recursive: true });

      const expected = [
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

      expect(discoverApiTestFiles(tempRoot)).toEqual(expected.sort());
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

    // Heavy championship & retry files should land in distinct shards.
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
    expect(resolveDefaultShardCount({}, 18)).toBe(12);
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
});
