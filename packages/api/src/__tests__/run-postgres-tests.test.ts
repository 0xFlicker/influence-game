import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
} from "../scripts/postgres-test-runner-lib.js";
import { setupTestDB } from "./test-utils.js";

const API_ROOT = resolve(import.meta.dir, "../..");
const RUNNER_SCRIPT = resolve(API_ROOT, "src/scripts/run-postgres-tests.ts");

function resolveLifecycleBaseDatabaseUrl(): string {
  if (process.env.INFLUENCE_TEST_DATABASE_BASE_URL) {
    return process.env.INFLUENCE_TEST_DATABASE_BASE_URL;
  }
  const url = new URL(
    process.env.TEST_DATABASE_URL
    ?? "postgresql://influence:influence@127.0.0.1:54320/influence_test",
  );
  if (!/^[a-zA-Z0-9_]+_test$/.test(decodeURIComponent(url.pathname.slice(1)))) {
    url.pathname = "/influence_test";
  }
  return url.toString();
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
    expect(defaultBudget.maxClusterSlots).toBe(10);

    // 400 connections on 18 CPUs -> capped by CPU slots (15)
    const wide = resolveClusterSlotBudget({ maxConnections: 400, effectivePoolMax: 6, cpuCount: 18 });
    expect(wide.connectionSlots).toBeGreaterThan(wide.cpuSlots);
    expect(wide.maxClusterSlots).toBe(15);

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

  test("overlapping runner subprocesses lease distinct slot databases and rebuild dirty slots", async () => {
    const baseDatabaseUrl = resolveLifecycleBaseDatabaseUrl();
    const adminUrl = new URL(baseDatabaseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    let maxClusterSlots = 0;
    try {
      const [row] = await admin<{ setting: string }[]>`
        SELECT setting FROM pg_settings WHERE name = 'max_connections'
      `;
      maxClusterSlots = resolveClusterSlotBudget({
        maxConnections: Number(row?.setting ?? "100"),
        effectivePoolMax: resolveEffectivePoolMax(),
      }).maxClusterSlots;
    } finally {
      await admin.end({ timeout: 2 });
    }

    // Running nested runner subprocesses inside an already-leased outer shard
    // requires at least 3 cluster slots (1 outer + 2 nested) to avoid slot exhaustion.
    if (maxClusterSlots < 3) {
      return;
    }

    const workDir = mkdtempSync(join(tmpdir(), "pg-runner-lifecycle-"));
    const spawned: Bun.Subprocess[] = [];
    const waitForPath = async (filePath: string, timeoutMs = 15_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (existsSync(filePath)) return;
        await Bun.sleep(25);
      }
      throw new Error(`Timed out waiting for probe marker: ${filePath}`);
    };

    try {
      const postgresModulePath = Bun.resolveSync("postgres", API_ROOT);
      const probePath = join(workDir, "slot-probe.test.ts");
      writeFileSync(
        probePath,
        `import { test, expect } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import postgres from ${JSON.stringify(postgresModulePath)};

test("probe slot database", async () => {
  const url = process.env.TEST_DATABASE_URL!;
  const outFile = process.env.PROBE_OUT_FILE!;
  const mode = process.env.PROBE_MODE ?? "record";
  const readyFile = process.env.PROBE_READY_FILE;
  const releaseFile = process.env.PROBE_RELEASE_FILE;
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const [row] = await sql\`SELECT current_database() AS db\`;
    const dbName = String(row?.db ?? "");
    const [sentinel] = await sql\`SELECT to_regclass('public.__runner_dirty_sentinel') AS reg\`;
    if (mode === "hold") {
      writeFileSync(outFile, JSON.stringify({ dbName, hasSentinel: sentinel?.reg !== null }));
      if (readyFile) writeFileSync(readyFile, "ready");
      if (releaseFile) {
        const deadline = Date.now() + 15_000;
        while (!existsSync(releaseFile) && Date.now() < deadline) {
          await Bun.sleep(25);
        }
      }
    } else if (mode === "contaminate-and-fail") {
      await sql.unsafe("CREATE TABLE IF NOT EXISTS public.__runner_dirty_sentinel (id int)");
      const [afterCreate] = await sql\`SELECT to_regclass('public.__runner_dirty_sentinel') AS reg\`;
      writeFileSync(outFile, JSON.stringify({ dbName, sentinelCreated: afterCreate?.reg !== null }));
      expect(false).toBe(true);
    } else {
      writeFileSync(outFile, JSON.stringify({ dbName, hasSentinel: sentinel?.reg !== null }));
    }
  } finally {
    await sql.end({ timeout: 2 });
  }
});
`,
      );

      const spawnRunner = (extraEnv: Record<string, string>) => {
        const child = Bun.spawn([process.execPath, "run", RUNNER_SCRIPT, probePath], {
          cwd: API_ROOT,
          env: {
            ...process.env,
            TEST_DATABASE_URL: baseDatabaseUrl,
            ...extraEnv,
          },
          stdout: "ignore",
          stderr: "pipe",
        });
        spawned.push(child);
        return child;
      };

      // 1. Two explicitly overlapping runner subprocesses must lease distinct slot databases.
      const outA = join(workDir, "run-a.json");
      const outB = join(workDir, "run-b.json");
      const readyA = join(workDir, "ready-a");
      const readyB = join(workDir, "ready-b");
      const release = join(workDir, "release");
      const procA = spawnRunner({
        PROBE_OUT_FILE: outA,
        PROBE_MODE: "hold",
        PROBE_READY_FILE: readyA,
        PROBE_RELEASE_FILE: release,
      });
      const procB = spawnRunner({
        PROBE_OUT_FILE: outB,
        PROBE_MODE: "hold",
        PROBE_READY_FILE: readyB,
        PROBE_RELEASE_FILE: release,
      });
      await Promise.all([waitForPath(readyA), waitForPath(readyB)]);
      writeFileSync(release, "go");
      const [exitA, exitB] = await Promise.all([procA.exited, procB.exited]);
      expect(exitA).toBe(0);
      expect(exitB).toBe(0);

      const resultA = JSON.parse(readFileSync(outA, "utf8")) as { dbName: string; hasSentinel: boolean };
      const resultB = JSON.parse(readFileSync(outB, "utf8")) as { dbName: string; hasSentinel: boolean };
      expect(isManagedTestDatabaseName(resultA.dbName)).toBe(true);
      expect(isManagedTestDatabaseName(resultB.dbName)).toBe(true);
      expect(resultA.dbName).not.toBe(resultB.dbName);

      // 2. A failing shard that contaminates schema must have that exact slot rebuilt before reuse.
      const outFail = join(workDir, "run-fail.json");
      const procFail = spawnRunner({ PROBE_OUT_FILE: outFail, PROBE_MODE: "contaminate-and-fail" });
      expect(await procFail.exited).toBe(1);
      const failResult = JSON.parse(readFileSync(outFail, "utf8")) as { dbName: string; sentinelCreated: boolean };
      expect(failResult.sentinelCreated).toBe(true);

      const outClean = join(workDir, "run-clean.json");
      const procClean = spawnRunner({ PROBE_OUT_FILE: outClean, PROBE_MODE: "record" });
      expect(await procClean.exited).toBe(0);
      const cleanResult = JSON.parse(readFileSync(outClean, "utf8")) as { dbName: string; hasSentinel: boolean };
      expect(cleanResult.dbName).toBe(failResult.dbName);
      expect(cleanResult.hasSentinel).toBe(false);
    } finally {
      for (const child of spawned) {
        if (child.exitCode === null) child.kill("SIGTERM");
      }
      await Promise.allSettled(spawned.map((child) => child.exited));
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 60_000);
});
