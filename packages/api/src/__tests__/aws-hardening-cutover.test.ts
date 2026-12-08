import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runDeployMigrations } from "../scripts/deploy-migrate.js";
import {
  assertTargetDatabaseSafeToOverwrite,
  buildPgChildEnv,
  escapePgpassField,
  filterPgRestoreTocList,
  isNonemptyRestoreAllowed,
  parsePgConnParams,
  queryAllTableRowCountsViaPsql,
  validateCutoverS3Prefix,
  verifyRestoredTableRowCounts,
  type PgConnParams,
} from "../scripts/restore-database-from-s3.js";

const REPO_ROOT = path.resolve(import.meta.dir, "../../../..");

describe("AWS migration hardening: CI/CD, Playwright gate scoping & DB cutover/restore", () => {
  test("runDeployMigrations (#35) executes ensurePublicBrowseIndexes + checkPublicBrowseIndexes right after runMigrations and always closes DB", async () => {
    const order: string[] = [];
    const fakeDb = {} as never;
    const result = await runDeployMigrations({
      loadSsmEnvironment: async () => {
        order.push("loadSsm");
        return { loadedKeys: 0, path: null };
      },
      resolveDatabaseUrlFn: () => "postgresql://u:p@aurora.internal:5432/house",
      createDBFn: () => {
        order.push("createDB");
        return fakeDb;
      },
      waitForDatabaseReadyFn: async () => {
        order.push("waitForDatabaseReady");
      },
      runMigrationsFn: async (url) => {
        expect(url).toBe("postgresql://u:p@aurora.internal:5432/house");
        order.push("runMigrations");
        return fakeDb;
      },
      ensurePublicBrowseIndexesFn: async (url) => {
        expect(url).toBe("postgresql://u:p@aurora.internal:5432/house");
        order.push("ensurePublicBrowseIndexes");
      },
      checkPublicBrowseIndexesFn: async (url) => {
        expect(url).toBe("postgresql://u:p@aurora.internal:5432/house");
        order.push("checkPublicBrowseIndexes");
      },
      seedRBACFn: async () => {
        order.push("seedRBAC");
      },
      calculateMigrationSetFn: () => "sha256:" + "a".repeat(64),
      closeDBFn: async () => {
        order.push("closeDB");
      },
    });

    expect(result.migrationSet).toBe("sha256:" + "a".repeat(64));
    expect(order).toEqual([
      "loadSsm",
      "createDB",
      "waitForDatabaseReady",
      "runMigrations",
      "ensurePublicBrowseIndexes",
      "checkPublicBrowseIndexes",
      "seedRBAC",
      "closeDB",
    ]);

    let closedOnError = false;
    await expect(
      runDeployMigrations({
        loadSsmEnvironment: async () => ({ loadedKeys: 0, path: null }),
        resolveDatabaseUrlFn: () => "postgresql://u:p@aurora.internal:5432/house",
        createDBFn: () => fakeDb,
        waitForDatabaseReadyFn: async () => {},
        runMigrationsFn: async () => fakeDb,
        ensurePublicBrowseIndexesFn: async () => {},
        checkPublicBrowseIndexesFn: async () => {
          throw new Error("Required index games_public_browse_order_v2_idx is missing");
        },
        seedRBACFn: async () => {},
        closeDBFn: async () => {
          closedOnError = true;
        },
      }),
    ).rejects.toThrow("Required index games_public_browse_order_v2_idx is missing");
    expect(closedOnError).toBe(true);
  });

  test("restore-database-from-s3 (#27, #35) passes special-character passwords via PGPASSWORD env and fails closed on non-empty user tables or malformed psql output", () => {
    const complexPassword = String.raw`p@ss:w\rd!#%"'`;
    const dbUrl = `postgresql://house_admin:${encodeURIComponent(complexPassword)}@aurora-prod.cluster-xyz.us-west-1.rds.amazonaws.com:5432/house_prod`;
    const conn = parsePgConnParams(dbUrl);
    expect(conn).toEqual({
      host: "aurora-prod.cluster-xyz.us-west-1.rds.amazonaws.com",
      port: "5432",
      dbName: "house_prod",
      username: "house_admin",
      password: complexPassword,
    });

    const childEnv = buildPgChildEnv(conn, { PGPASSFILE: "/tmp/old-pgpass", PATH: "/usr/bin" });
    expect(childEnv.PGPASSWORD).toBe(complexPassword);
    expect(childEnv.PGSSLMODE).toBe("require");
    expect(childEnv.PGPASSFILE).toBeUndefined();
    expect(escapePgpassField(String.raw`a:b\c`)).toBe(String.raw`a\:b\\c`);

    // 1. Completely empty database (zero base tables) passes cleanly
    expect(
      assertTargetDatabaseSafeToOverwrite(conn, {}, () => ({
        stdout: "[]\n",
        stderr: "",
      })),
    ).toEqual({ tableCount: 0, nonEmptyTables: {} });

    // 2. Non-empty non-games table (e.g. users=3, games=0) fails closed when ALLOW_NONEMPTY_RESTORE !== "true"
    const populatedRunner = (_c: PgConnParams, sqlCmd: string) => {
      if (sqlCmd.includes("information_schema.tables")) {
        return {
          stdout: JSON.stringify([
            { schema: "public", table: "games" },
            { schema: "public", table: "users" },
          ]),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify({ "public.games": 0, "public.users": 3 }),
        stderr: "",
      };
    };

    expect(() => assertTargetDatabaseSafeToOverwrite(conn, {}, populatedRunner)).toThrow(
      /Target database is non-empty.*public\.users=3/,
    );
    expect(() =>
      assertTargetDatabaseSafeToOverwrite(conn, { ALLOW_NONEMPTY_RESTORE: "false" }, populatedRunner),
    ).toThrow(/Target database is non-empty/);

    // 3. Explicit ALLOW_NONEMPTY_RESTORE="true" or HOUSE_DB_RESTORE_ALLOW_NONEMPTY="1" permits overwrite
    expect(isNonemptyRestoreAllowed({ ALLOW_NONEMPTY_RESTORE: "true" })).toBe(true);
    expect(isNonemptyRestoreAllowed({ HOUSE_DB_RESTORE_ALLOW_NONEMPTY: "1" })).toBe(true);
    expect(
      assertTargetDatabaseSafeToOverwrite(
        conn,
        { ALLOW_NONEMPTY_RESTORE: "true" },
        populatedRunner,
      ),
    ).toEqual({ tableCount: 2, nonEmptyTables: { "public.users": 3 } });

    // 4. Empty or malformed psql output fails closed instead of assuming 0 rows!
    expect(() =>
      assertTargetDatabaseSafeToOverwrite(conn, {}, () => ({ stdout: "", stderr: "" })),
    ).toThrow("empty output");
    expect(() =>
      assertTargetDatabaseSafeToOverwrite(conn, {}, () => ({ stdout: "NOTICE: foo", stderr: "" })),
    ).toThrow("non-JSON output");
    expect(() =>
      queryAllTableRowCountsViaPsql(conn, (_c, sqlCmd) =>
        sqlCmd.includes("information_schema.tables")
          ? { stdout: JSON.stringify([{ schema: "public", table: "bad;drop" }]), stderr: "" }
          : { stdout: "{}", stderr: "" },
      ),
    ).toThrow("Unexpected schema/table identifier");

    // 5. Verify restore-database-from-s3 wires ensurePublicBrowseIndexes + checkPublicBrowseIndexes after runMigrations
    const restoreSrc = readFileSync(
      path.join(REPO_ROOT, "packages/api/src/scripts/restore-database-from-s3.ts"),
      "utf8",
    );
    const migrateCallIdx = restoreSrc.indexOf("await runMigrations(databaseUrl);");
    const ensureIdx = restoreSrc.indexOf("await ensurePublicBrowseIndexes(databaseUrl);");
    const checkIdx = restoreSrc.indexOf("await checkPublicBrowseIndexes(databaseUrl);");
    expect(migrateCallIdx).toBeGreaterThan(0);
    expect(ensureIdx).toBeGreaterThan(migrateCallIdx);
    expect(checkIdx).toBeGreaterThan(ensureIdx);

    // Existing helper parity
    expect(validateCutoverS3Prefix("_db-cutover/prod-123-abcd")).toBe("_db-cutover/prod-123-abcd");
    expect(() => validateCutoverS3Prefix("bad/../prefix")).toThrow();
    expect(
      filterPgRestoreTocList("1; 2615 2200 SCHEMA - public postgres\n2; 1259 100 TABLE public games u"),
    ).toBe("2; 1259 100 TABLE public games u");
    expect(
      verifyRestoredTableRowCounts(
        { "public.games": 5, "public.roles": 2 },
        { "public.games": 5, "public.roles": 3 },
      ).verifiedTables,
    ).toBe(2);
  });

  test("migrate-linode-db-to-aurora (#27) enforces write quiescence before serializable pg_dump and polls ECS describe-tasks for 60m", async () => {
    const cutoverModPath = pathToFileURL(
      path.join(REPO_ROOT, "scripts/migrate-linode-db-to-aurora.ts"),
    ).href;
    const cutoverMod = (await import(cutoverModPath)) as {
      DEFAULT_FARGATE_RESTORE_TIMEOUT_MS: number;
      parseDbCutoverArgs: (argv: string[]) => {
        environment: "staging" | "prod";
        allowLiveRehearsal: boolean;
        allowActiveGames: boolean;
      };
      assertSourceDatabaseQuiescent: (
        inspection: {
          activeGames: number;
          activeNonIdleClients: number;
          tupleMutationsDuringWindow: number;
          tableRowCounts: Record<string, number>;
        },
        args: {
          environment: "staging" | "prod";
          allowLiveRehearsal: boolean;
          allowActiveGames: boolean;
        },
      ) => void;
      buildRemotePgDumpArgs: (conn: {
        host: string;
        port: string;
        username: string;
        dbName: string;
      }) => string[];
      formatPgpassLine: (conn: {
        host: string;
        port: string;
        dbName: string;
        username: string;
        password: string;
      }) => string;
      pollFargateRestoreTaskUntilStopped: (opts: {
        taskArn: string;
        timeoutMs?: number;
        pollIntervalMs?: number;
        describeTask: () => Promise<{
          lastStatus?: string;
          containers?: Array<{ name?: string; exitCode?: number }>;
        }>;
        sleep?: (ms: number) => Promise<void>;
      }) => Promise<{ exitCode: number | undefined }>;
    };

    expect(cutoverMod.DEFAULT_FARGATE_RESTORE_TIMEOUT_MS).toBe(60 * 60 * 1000);

    const stgArgs = cutoverMod.parseDbCutoverArgs([
      "--environment",
      "staging",
      "--allow-live-rehearsal",
    ]);
    expect(stgArgs.allowLiveRehearsal).toBe(true);

    expect(() =>
      cutoverMod.parseDbCutoverArgs([
        "--environment",
        "prod",
        "--confirm-prod",
        "--allow-live-rehearsal",
      ]),
    ).toThrow("--allow-live-rehearsal is only permitted on staging");

    // Fails closed on active non-idle writers or window tuple writes unless --allow-live-rehearsal is set
    const strictProdArgs = cutoverMod.parseDbCutoverArgs([
      "--environment",
      "prod",
      "--confirm-prod",
    ]);
    expect(() =>
      cutoverMod.assertSourceDatabaseQuiescent(
        {
          activeGames: 0,
          activeNonIdleClients: 2,
          tupleMutationsDuringWindow: 0,
          tableRowCounts: {},
        },
        strictProdArgs,
      ),
    ).toThrow("not quiescent");
    expect(() =>
      cutoverMod.assertSourceDatabaseQuiescent(
        {
          activeGames: 0,
          activeNonIdleClients: 0,
          tupleMutationsDuringWindow: 4,
          tableRowCounts: {},
        },
        strictProdArgs,
      ),
    ).toThrow("actively mutating");

    // Staging --allow-live-rehearsal permits live rehearsal
    expect(() =>
      cutoverMod.assertSourceDatabaseQuiescent(
        {
          activeGames: 1,
          activeNonIdleClients: 2,
          tupleMutationsDuringWindow: 10,
          tableRowCounts: {},
        },
        stgArgs,
      ),
    ).not.toThrow();

    // pg_dump uses --serializable-deferrable and pgpass escapes ':' and '\'
    const dumpArgs = cutoverMod.buildRemotePgDumpArgs({
      host: "db.internal",
      port: "5432",
      username: "influence",
      dbName: "influence_prod",
    });
    expect(dumpArgs).toContain("--serializable-deferrable");
    expect(
      cutoverMod.formatPgpassLine({
        host: "db.internal",
        port: "5432",
        dbName: "influence_prod",
        username: "u:1",
        password: String.raw`p:2\3`,
      }),
    ).toBe(String.raw`db.internal:5432:influence_prod:u\:1:p\:2\\3`);

    // Poll loop waits across statuses until STOPPED and returns exitCode
    const states = ["PROVISIONING", "PENDING", "RUNNING", "RUNNING", "STOPPED"];
    let idx = 0;
    const polled = await cutoverMod.pollFargateRestoreTaskUntilStopped({
      taskArn: "arn:aws:ecs:us-west-1:978355607658:task/house-compute-prod/t1",
      pollIntervalMs: 1,
      sleep: async () => {},
      describeTask: async () => {
        const status = states[Math.min(idx++, states.length - 1)]!;
        return {
          lastStatus: status,
          containers: status === "STOPPED" ? [{ name: "db-restore", exitCode: 0 }] : [],
        };
      },
    });
    expect(polled.exitCode).toBe(0);
    expect(idx).toBe(5);
  });

  test("Playwright config & staging workflows (#10, OWN-2) scope house_staging_gate to baseURL cookie, block trace/HAR leaks, and wire AWS staging", async () => {
    const pwModPath = pathToFileURL(path.join(REPO_ROOT, "playwright.config.ts")).href;
    const pwMod = (await import(pwModPath)) as {
      buildStagingGateStorageState: (
        baseURL: string,
        rawToken: string | undefined,
      ) =>
        | {
            cookies: Array<{
              name: string;
              value: string;
              domain: string;
              path: string;
              httpOnly: boolean;
              secure: boolean;
              sameSite: string;
            }>;
          }
        | undefined;
    };

    expect(pwMod.buildStagingGateStorageState("https://staging.thehouse.game", undefined)).toBeUndefined();
    expect(pwMod.buildStagingGateStorageState("https://staging.thehouse.game", "   ")).toBeUndefined();

    const httpsState = pwMod.buildStagingGateStorageState(
      "https://staging.thehouse.game/games?foo=1",
      "secret-gate-token-1234567890",
    );
    expect(httpsState?.cookies).toHaveLength(1);
    expect(httpsState?.cookies[0]).toMatchObject({
      name: "house_staging_gate",
      value: "secret-gate-token-1234567890",
      domain: "staging.thehouse.game",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    });

    const httpFallbackState = pwMod.buildStagingGateStorageState(
      "http://influence-staging:3000",
      "secret-gate-token-1234567890",
    );
    expect(httpFallbackState?.cookies[0]).toMatchObject({
      domain: "influence-staging",
      httpOnly: true,
      secure: false,
    });

    const pwSrc = readFileSync(path.join(REPO_ROOT, "playwright.config.ts"), "utf8");
    expect(pwSrc).not.toContain("extraHTTPHeaders");
    expect(pwSrc).not.toContain("x-house-staging-gate");
    expect(pwSrc).toContain('process.env.CI ? "off" : "retain-on-failure"');

    const e2eYml = readFileSync(
      path.join(REPO_ROOT, ".github/workflows/e2e-staging.yml"),
      "utf8",
    );
    expect(e2eYml).toContain("https://staging.thehouse.game");
    expect(e2eYml).toContain("falsefloor/infra");
    expect(e2eYml).toContain("!**/*.zip");
    expect(e2eYml).toContain("!**/*.har");

    const releaseYml = readFileSync(
      path.join(REPO_ROOT, ".github/workflows/staging-release.yml"),
      "utf8",
    );
    expect(releaseYml).toContain("scripts/aws-staging-deploy.py deploy");
    expect(releaseYml).toContain("HOUSE_STAGING_DEPLOY_TARGET");

    const awsStagingDeployPy = readFileSync(
      path.join(REPO_ROOT, "scripts/aws-staging-deploy.py"),
      "utf8",
    );
    expect(awsStagingDeployPy).toContain("house-compute-staging-deploy.yml");
  });
});
