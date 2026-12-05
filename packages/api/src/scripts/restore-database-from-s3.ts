import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { closeDB, createDB, resolveDatabaseUrl, waitForDatabaseReady } from "../db/index.js";
import { calculateMigrationSet, runMigrations } from "../db/migrate.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { objectStorageBucket, objectStorageClient } from "../lib/object-storage-config.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";

export interface DbCutoverManifest {
  schemaVersion: 1;
  environment: "staging" | "prod";
  createdAt: string;
  dumpByteLength: number;
  dumpSha256: string;
  tableRowCounts: Record<string, number>;
}

const MIGRATION_SEED_GROWABLE_TABLES = new Set([
  "drizzle.__drizzle_migrations",
  "public.roles",
  "public.permissions",
  "public.role_permissions",
]);

/**
 * Strips the `SCHEMA - public` TOC entry from `pg_restore --list` output so
 * target `public` can be pre-created with `CREATE EXTENSION IF NOT EXISTS vector`
 * before `pg_restore --exit-on-error` runs (avoiding both `schema "public" already exists`
 * and RDS/Aurora non-owner `COMMENT ON EXTENSION` errors).
 */
export function filterPgRestoreTocList(rawTocList: string): string {
  return rawTocList
    .split("\n")
    .filter((line) => !/^\d+;\s+\d+\s+\d+\s+SCHEMA\s+-\s+public\b/.test(line))
    .join("\n");
}

export function validateCutoverS3Prefix(rawPrefix: string | undefined): string {
  const trimmed = rawPrefix?.trim() ?? "";
  if (
    !trimmed.startsWith("_db-cutover/")
    || trimmed.endsWith("/")
    || trimmed.includes("..")
    || !/^_db-cutover\/[a-zA-Z0-9._-]+$/.test(trimmed)
  ) {
    throw new Error(
      "HOUSE_DB_CUTOVER_S3_PREFIX must match _db-cutover/<run-id> with safe path characters",
    );
  }
  return trimmed;
}

export function verifyRestoredTableRowCounts(
  expected: Record<string, number>,
  actual: Record<string, number>,
): {
  verifiedTables: number;
  totalSourceRows: number;
  seedDeltaTables: Record<string, { source: number; target: number }>;
} {
  const mismatches: string[] = [];
  const seedDeltaTables: Record<string, { source: number; target: number }> = {};
  let verifiedTables = 0;
  let totalSourceRows = 0;

  for (const [tableKey, sourceCount] of Object.entries(expected)) {
    totalSourceRows += sourceCount;
    const targetCount = actual[tableKey];
    if (targetCount === undefined) {
      mismatches.push(`${tableKey}: missing in target database (expected ${sourceCount})`);
      continue;
    }
    if (MIGRATION_SEED_GROWABLE_TABLES.has(tableKey)) {
      if (targetCount < sourceCount) {
        mismatches.push(`${tableKey}: target=${targetCount} < source=${sourceCount}`);
        continue;
      }
      if (targetCount !== sourceCount) {
        seedDeltaTables[tableKey] = { source: sourceCount, target: targetCount };
      }
    } else if (targetCount !== sourceCount) {
      mismatches.push(`${tableKey}: target=${targetCount} !== source=${sourceCount}`);
      continue;
    }
    verifiedTables += 1;
  }

  if (mismatches.length > 0) {
    throw new Error(`Database row-count verification failed:\n- ${mismatches.join("\n- ")}`);
  }

  return { verifiedTables, totalSourceRows, seedDeltaTables };
}

interface PgConnParams {
  host: string;
  port: string;
  dbName: string;
  username: string;
  pgpassPath: string;
}

function runPsql(conn: PgConnParams, sqlText: string): { stdout: string; stderr: string } {
  const proc = spawnSync(
    "psql",
    [
      "--host",
      conn.host,
      "--port",
      conn.port,
      "--username",
      conn.username,
      "--dbname",
      conn.dbName,
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-A",
      "-t",
      "-q",
    ],
    {
      input: sqlText,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        PGPASSFILE: conn.pgpassPath,
        PGSSLMODE: "require",
      },
    },
  );
  if (proc.status !== 0) {
    throw new Error(`psql failed (exit ${proc.status ?? 1}): ${proc.stderr.trim()}`);
  }
  return { stdout: proc.stdout, stderr: proc.stderr };
}

function queryAllTableRowCountsViaPsql(conn: PgConnParams): Record<string, number> {
  const sqlText = `
ANALYZE;
DO $$
DECLARE
  r RECORD;
  cnt BIGINT;
  result JSONB := '{}'::jsonb;
BEGIN
  FOR r IN
    SELECT table_schema, table_name
    FROM information_schema.tables
    WHERE table_schema IN ('public', 'drizzle')
      AND table_type = 'BASE TABLE'
    ORDER BY table_schema, table_name
  LOOP
    EXECUTE format('SELECT count(*)::bigint FROM %I.%I', r.table_schema, r.table_name) INTO cnt;
    result := result || jsonb_build_object(r.table_schema || '.' || r.table_name, cnt);
  END LOOP;
  RAISE NOTICE 'HOUSE_ROW_COUNTS_JSON=%', result::text;
END $$;
`;
  const { stdout, stderr } = runPsql(conn, sqlText);
  for (const line of `${stderr}\n${stdout}`.split("\n")) {
    const idx = line.indexOf("HOUSE_ROW_COUNTS_JSON=");
    if (idx !== -1) {
      return JSON.parse(line.slice(idx + "HOUSE_ROW_COUNTS_JSON=".length).trim()) as Record<
        string,
        number
      >;
    }
  }
  throw new Error("Failed to extract HOUSE_ROW_COUNTS_JSON from target psql output");
}

async function downloadS3DumpWithSha256(
  bucket: string,
  key: string,
  destinationPath: string,
): Promise<{ byteLength: number; sha256: string }> {
  const s3 = objectStorageClient("data");
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!response.Body) {
    throw new Error(`Empty S3 body for s3://${bucket}/${key}`);
  }

  const hash = createHash("sha256");
  let byteLength = 0;
  const nodeStream =
    response.Body instanceof Readable
      ? response.Body
      : Readable.fromWeb(
          response.Body.transformToWebStream() as import("node:stream/web").ReadableStream,
        );

  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(destinationPath, { mode: 0o600 });
    nodeStream.on("data", (chunk: Buffer) => {
      byteLength += chunk.length;
      hash.update(chunk);
    });
    nodeStream.on("error", reject);
    out.on("error", reject);
    out.on("finish", () => resolve());
    nodeStream.pipe(out);
  });

  const fileStat = await stat(destinationPath);
  if (fileStat.size !== byteLength) {
    throw new Error(`Local dump size mismatch (${fileStat.size} !== ${byteLength})`);
  }

  return { byteLength, sha256: hash.digest("hex") };
}

export async function runDatabaseRestoreFromS3() {
  await loadSsmEnvironmentIfConfigured();
  const s3Prefix = validateCutoverS3Prefix(process.env.HOUSE_DB_CUTOVER_S3_PREFIX);
  const expectedEnv = process.env.INFLUENCE_DEPLOYMENT_ENVIRONMENT;
  if (expectedEnv !== "staging" && expectedEnv !== "prod") {
    throw new Error("INFLUENCE_DEPLOYMENT_ENVIRONMENT must be staging or prod");
  }

  const dataBucket = objectStorageBucket("data");
  const s3 = objectStorageClient("data");
  const manifestKey = `${s3Prefix}/manifest.json`;
  const dumpKey = `${s3Prefix}/database.dump`;

  const manifestObj = await s3.send(new GetObjectCommand({ Bucket: dataBucket, Key: manifestKey }));
  const manifestRaw = await manifestObj.Body?.transformToString("utf-8");
  if (!manifestRaw) {
    throw new Error(`Missing manifest at s3://${dataBucket}/${manifestKey}`);
  }
  const manifest = JSON.parse(manifestRaw) as DbCutoverManifest;
  if (manifest.schemaVersion !== 1 || manifest.environment !== expectedEnv) {
    throw new Error(
      `Manifest environment mismatch: manifest=${manifest.environment}, runtime=${expectedEnv}`,
    );
  }

  const workDir = await mkdtemp(path.join(tmpdir(), "house-db-restore-"));
  try {
    const dumpPath = path.join(workDir, "database.dump");
    console.info(`[db-restore] Downloading dump from s3://${dataBucket}/${dumpKey}...`);
    const downloaded = await downloadS3DumpWithSha256(dataBucket, dumpKey, dumpPath);
    if (
      downloaded.byteLength !== manifest.dumpByteLength
      || downloaded.sha256 !== manifest.dumpSha256
    ) {
      throw new Error(
        `Dump integrity check failed: expected ${manifest.dumpByteLength}B/${manifest.dumpSha256}, got ${downloaded.byteLength}B/${downloaded.sha256}`,
      );
    }
    console.info(`[db-restore] Verified SHA-256 (${downloaded.byteLength} bytes). Waking Aurora...`);

    const databaseUrl = resolveDatabaseUrl();
    const bootstrapDb = createDB(databaseUrl);
    await waitForDatabaseReady(bootstrapDb);
    await closeDB(databaseUrl);

    const parsedUrl = new URL(databaseUrl);
    const host = parsedUrl.hostname;
    const port = parsedUrl.port || "5432";
    const dbName = parsedUrl.pathname.replace(/^\//, "");
    const username = decodeURIComponent(parsedUrl.username);
    const password = decodeURIComponent(parsedUrl.password);

    const pgpassPath = path.join(workDir, ".pgpass");
    await writeFile(pgpassPath, `${host}:${port}:${dbName}:${username}:${password}\n`, "utf8");
    await chmod(pgpassPath, 0o600);
    const conn: PgConnParams = { host, port, dbName, username, pgpassPath };

    const existingCheck = runPsql(
      conn,
      `DO $$
DECLARE cnt INT := 0;
BEGIN
  IF to_regclass('public.games') IS NOT NULL THEN
    EXECUTE 'SELECT count(*)::int FROM public.games' INTO cnt;
  END IF;
  RAISE NOTICE 'HOUSE_EXISTING_GAMES=%', cnt;
END $$;`,
    );
    const matchExisting = /HOUSE_EXISTING_GAMES=(\d+)/.exec(
      `${existingCheck.stderr}\n${existingCheck.stdout}`,
    );
    const existingGames = Number(matchExisting?.[1] ?? "0");
    if (existingGames > 0 && process.env.HOUSE_DB_RESTORE_ALLOW_NONEMPTY !== "1") {
      throw new Error(
        `Target database already contains ${existingGames} games; set HOUSE_DB_RESTORE_ALLOW_NONEMPTY=1 to overwrite`,
      );
    }

    console.info("[db-restore] Resetting target public & drizzle schemas and enabling pgvector...");
    runPsql(
      conn,
      "SET client_min_messages = warning; DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;",
    );

    const tocRes = spawnSync("pg_restore", ["--list", dumpPath], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
    if (tocRes.status !== 0) {
      throw new Error(`pg_restore --list failed (exit ${tocRes.status ?? 1}): ${tocRes.stderr.trim()}`);
    }
    const tocListPath = path.join(workDir, "restore.list");
    await writeFile(tocListPath, filterPgRestoreTocList(tocRes.stdout), "utf8");

    console.info("[db-restore] Running pg_restore (PostgreSQL 17)...");
    const restore = spawnSync(
      "pg_restore",
      [
        "--host",
        host,
        "--port",
        port,
        "--username",
        username,
        "--dbname",
        dbName,
        "--use-list",
        tocListPath,
        "--no-owner",
        "--no-privileges",
        "--exit-on-error",
        "--jobs",
        "2",
        dumpPath,
      ],
      {
        stdio: ["ignore", "inherit", "inherit"],
        env: {
          ...process.env,
          PGPASSFILE: pgpassPath,
          PGSSLMODE: "require",
        },
      },
    );
    if (restore.status !== 0) {
      throw new Error(`pg_restore exited with status ${restore.status ?? 1}`);
    }

    console.info("[db-restore] Applying branch Drizzle migrations & RBAC seed...");
    const migratedDb = createDB(databaseUrl);
    let migrationSet = "";
    try {
      await runMigrations(databaseUrl);
      await seedRBAC(migratedDb);
      migrationSet = calculateMigrationSet();
    } finally {
      await closeDB(databaseUrl);
    }

    console.info("[db-restore] Running ANALYZE and verifying all table row counts...");
    const actualCounts = queryAllTableRowCountsViaPsql(conn);
    const verification = verifyRestoredTableRowCounts(manifest.tableRowCounts, actualCounts);

    if (process.env.HOUSE_DB_CUTOVER_KEEP_S3 !== "1") {
      await s3.send(new DeleteObjectCommand({ Bucket: dataBucket, Key: dumpKey }));
      await s3.send(new DeleteObjectCommand({ Bucket: dataBucket, Key: manifestKey }));
    }

    return {
      ok: true,
      environment: expectedEnv,
      s3ObjectsCleaned: process.env.HOUSE_DB_CUTOVER_KEEP_S3 !== "1",
      migrationSet,
      ...verification,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  runDatabaseRestoreFromS3()
    .then((summary) => {
      console.info(JSON.stringify(summary));
      process.exit(0);
    })
    .catch((error) => {
      console.error("[db-restore] Database restore failed", error);
      process.exit(1);
    });
}
