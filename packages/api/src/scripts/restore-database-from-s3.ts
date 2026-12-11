import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { closeDB, createDB, resolveDatabaseUrlAsync, waitForDatabaseReady } from "../db/index.js";
import { calculateMigrationSet, runMigrations } from "../db/migrate.js";
import {
  checkPublicBrowseIndexes,
  ensurePublicBrowseIndexes,
} from "../db/public-browse-indexes.js";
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

const SAFE_PG_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/**
 * Escapes `\` and `:` per PostgreSQL libpq `.pgpass` rules (`\\` and `\:`).
 */
export function escapePgpassField(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
}

export function isNonemptyRestoreAllowed(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    env.ALLOW_NONEMPTY_RESTORE === "true"
    || env.ALLOW_NONEMPTY_RESTORE === "1"
    || env.HOUSE_DB_RESTORE_ALLOW_NONEMPTY === "1"
    || env.HOUSE_DB_RESTORE_ALLOW_NONEMPTY === "true"
  );
}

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

export interface PgConnParams {
  host: string;
  port: string;
  dbName: string;
  username: string;
  password: string;
}

export type PsqlQueryRunner = (
  conn: PgConnParams,
  sqlCommand: string,
) => { stdout: string; stderr: string };

export function parsePgConnParams(databaseUrl: string): PgConnParams {
  const parsedUrl = new URL(databaseUrl);
  const host = parsedUrl.hostname;
  const port = parsedUrl.port || "5432";
  const dbName = decodeURIComponent(parsedUrl.pathname.replace(/^\//, ""));
  const username = decodeURIComponent(parsedUrl.username);
  const password = decodeURIComponent(parsedUrl.password);
  if (!host || !dbName || !username) {
    throw new Error("Invalid DATABASE_URL: missing host, database name, or username");
  }
  return { host, port, dbName, username, password };
}

export function buildPgChildEnv(
  conn: PgConnParams,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PGPASSWORD: conn.password,
    PGSSLMODE: baseEnv.PGSSLMODE || "require",
  };
  delete childEnv.PGPASSFILE;
  return childEnv;
}

export function runPsqlCommand(
  conn: PgConnParams,
  sqlCommand: string,
): { stdout: string; stderr: string } {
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
      "-Atqc",
      sqlCommand,
    ],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: buildPgChildEnv(conn),
    },
  );
  if (proc.error) {
    throw new Error(`psql execution error: ${proc.error.message}`);
  }
  if (proc.status !== 0) {
    throw new Error(`psql failed (exit ${proc.status ?? 1}): ${(proc.stderr ?? "").trim()}`);
  }
  return { stdout: proc.stdout ?? "", stderr: proc.stderr ?? "" };
}

function quotePgIdent(ident: string): string {
  if (!SAFE_PG_IDENTIFIER.test(ident)) {
    throw new Error(`Refusing unsafe PostgreSQL identifier: ${JSON.stringify(ident)}`);
  }
  return `"${ident.replace(/"/g, '""')}"`;
}

/**
 * Queries exact live `SELECT count(*)` row counts across all base tables in
 * `public` and `drizzle` via `psql -Atqc` JSON output (never `RAISE NOTICE` scraping).
 * Fails closed on any query error, empty output, or malformed JSON.
 */
export function queryAllTableRowCountsViaPsql(
  conn: PgConnParams,
  runner: PsqlQueryRunner = runPsqlCommand,
  options: { analyzeFirst?: boolean } = {},
): Record<string, number> {
  if (options.analyzeFirst) {
    runner(conn, "ANALYZE;");
  }

  const tablesRes = runner(
    conn,
    `SELECT coalesce(json_agg(json_build_object('schema', table_schema, 'table', table_name) ORDER BY table_schema, table_name), '[]'::json)::text FROM information_schema.tables WHERE table_schema IN ('public', 'drizzle') AND table_type = 'BASE TABLE';`,
  );
  const rawList = tablesRes.stdout.trim();
  if (!rawList) {
    throw new Error("Target table inspection returned empty output; refusing to proceed");
  }

  let parsedTables: unknown;
  try {
    parsedTables = JSON.parse(rawList);
  } catch {
    throw new Error(`Target table inspection returned non-JSON output: ${rawList.slice(0, 120)}`);
  }
  if (!Array.isArray(parsedTables)) {
    throw new Error("Target table inspection did not return a JSON array");
  }
  if (parsedTables.length === 0) {
    return {};
  }

  const selectPairs: string[] = [];
  for (const entry of parsedTables) {
    if (!entry || typeof entry !== "object") {
      throw new Error("Malformed table entry in target table inspection");
    }
    const schemaName = (entry as { schema?: unknown }).schema;
    const tableName = (entry as { table?: unknown }).table;
    if (
      (schemaName !== "public" && schemaName !== "drizzle")
      || typeof tableName !== "string"
      || !SAFE_PG_IDENTIFIER.test(tableName)
    ) {
      throw new Error(
        `Unexpected schema/table identifier in target inspection: ${String(schemaName)}.${String(tableName)}`,
      );
    }
    const keyLiteral = `'${schemaName}.${tableName}'`;
    selectPairs.push(
      `${keyLiteral}, (SELECT count(*)::bigint FROM ${quotePgIdent(schemaName)}.${quotePgIdent(tableName)})`,
    );
  }

  const counts: Record<string, number> = {};
  const batchSize = 40;
  for (let i = 0; i < selectPairs.length; i += batchSize) {
    const slice = selectPairs.slice(i, i + batchSize);
    const countRes = runner(conn, `SELECT json_build_object(${slice.join(", ")})::text;`);
    const rawCounts = countRes.stdout.trim();
    if (!rawCounts) {
      throw new Error("Live row-count query returned empty output; refusing to proceed");
    }
    let parsedBatch: unknown;
    try {
      parsedBatch = JSON.parse(rawCounts);
    } catch {
      throw new Error(`Live row-count query returned invalid JSON: ${rawCounts.slice(0, 120)}`);
    }
    if (!parsedBatch || typeof parsedBatch !== "object" || Array.isArray(parsedBatch)) {
      throw new Error("Live row-count query did not return a JSON object");
    }
    for (const [k, v] of Object.entries(parsedBatch as Record<string, unknown>)) {
      const numeric = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
      if (!Number.isSafeInteger(numeric) || numeric < 0) {
        throw new Error(`Invalid row count for ${k}: ${String(v)}`);
      }
      counts[k] = numeric;
    }
  }

  return counts;
}

/**
 * Fails closed before `DROP SCHEMA` whenever user tables contain live rows (or on
 * any query/parse failure) unless `ALLOW_NONEMPTY_RESTORE=true` (or `HOUSE_DB_RESTORE_ALLOW_NONEMPTY=1`).
 */
export function assertTargetDatabaseSafeToOverwrite(
  conn: PgConnParams,
  env: Record<string, string | undefined> = process.env,
  runner: PsqlQueryRunner = runPsqlCommand,
): { tableCount: number; nonEmptyTables: Record<string, number> } {
  const counts = queryAllTableRowCountsViaPsql(conn, runner, { analyzeFirst: false });
  const nonEmptyEntries = Object.entries(counts).filter(([, count]) => count > 0);
  const nonEmptyTables = Object.fromEntries(nonEmptyEntries);

  if (nonEmptyEntries.length > 0 && !isNonemptyRestoreAllowed(env)) {
    const summary = nonEmptyEntries
      .slice(0, 8)
      .map(([tbl, cnt]) => `${tbl}=${cnt}`)
      .join(", ");
    throw new Error(
      `Target database is non-empty (${nonEmptyEntries.length} populated table(s): ${summary}); set ALLOW_NONEMPTY_RESTORE=true (or HOUSE_DB_RESTORE_ALLOW_NONEMPTY=1) to overwrite`,
    );
  }

  return { tableCount: Object.keys(counts).length, nonEmptyTables };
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

    const databaseUrl = await resolveDatabaseUrlAsync();
    const bootstrapDb = createDB(databaseUrl);
    await waitForDatabaseReady(bootstrapDb);
    await closeDB(databaseUrl);

    const conn = parsePgConnParams(databaseUrl);
    assertTargetDatabaseSafeToOverwrite(conn, process.env, runPsqlCommand);

    console.info("[db-restore] Resetting target public & drizzle schemas and enabling pgvector...");
    runPsqlCommand(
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
        conn.host,
        "--port",
        conn.port,
        "--username",
        conn.username,
        "--dbname",
        conn.dbName,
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
        env: buildPgChildEnv(conn),
      },
    );
    if (restore.status !== 0) {
      throw new Error(`pg_restore exited with status ${restore.status ?? 1}`);
    }

    console.info("[db-restore] Applying branch Drizzle migrations, public browse indexes & RBAC seed...");
    const migratedDb = createDB(databaseUrl);
    let migrationSet = "";
    try {
      await runMigrations(databaseUrl);
      await ensurePublicBrowseIndexes(databaseUrl);
      await checkPublicBrowseIndexes(databaseUrl);
      await seedRBAC(migratedDb);
      migrationSet = calculateMigrationSet();
    } finally {
      await closeDB(databaseUrl);
    }

    console.info("[db-restore] Running ANALYZE and verifying all table row counts...");
    const actualCounts = queryAllTableRowCountsViaPsql(conn, runPsqlCommand, { analyzeFirst: true });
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
