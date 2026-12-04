#!/usr/bin/env bun
/**
 * End-to-end relational database data migration from Linode Managed PostgreSQL 17
 * (`influence_staging` / `influence_prod`) into AWS Aurora PostgreSQL 17 Serverless v2
 * (`house-aurora-staging` / `house-aurora-prod`) via a temporary SSE-encrypted S3
 * staging object and an in-VPC one-shot ECS Fargate `pg_restore` + row-verifier task.
 *
 * Zero public DB exposure, zero firewall mutations, zero secret values in argv/stdout,
 * and guaranteed cleanup of temporary S3 and local dump files.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export interface DbCutoverCliArgs {
  environment: "staging" | "prod";
  awsProfile: string;
  awsRegion: string;
  allowNonemptyTarget: boolean;
  allowActiveGames: boolean;
  confirmProd: boolean;
}

export function parseDbCutoverArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): DbCutoverCliArgs {
  let environment: "staging" | "prod" | null = null;
  let awsProfile = env.AWS_PROFILE?.trim() || "falsefloor-agents";
  let awsRegion = env.HOUSE_SSM_REGION?.trim() || "us-west-1";
  let allowNonemptyTarget = false;
  let allowActiveGames = false;
  let confirmProd = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--environment" || arg === "--env") {
      const val = argv[i + 1]?.trim();
      if (val !== "staging" && val !== "prod") {
        throw new Error("--environment must be staging or prod");
      }
      environment = val;
      i += 1;
    } else if (arg.startsWith("--environment=")) {
      const val = arg.slice("--environment=".length).trim();
      if (val !== "staging" && val !== "prod") {
        throw new Error("--environment must be staging or prod");
      }
      environment = val;
    } else if (arg === "--profile") {
      const val = argv[i + 1]?.trim();
      if (!val) throw new Error("--profile requires a value");
      awsProfile = val;
      i += 1;
    } else if (arg === "--region") {
      const val = argv[i + 1]?.trim();
      if (!val) throw new Error("--region requires a value");
      awsRegion = val;
      i += 1;
    } else if (arg === "--allow-nonempty-target") {
      allowNonemptyTarget = true;
    } else if (arg === "--allow-active-games") {
      allowActiveGames = true;
    } else if (arg === "--confirm-prod") {
      confirmProd = true;
    } else {
      throw new Error(`Unknown flag "${arg}"`);
    }
  }

  if (!environment) {
    throw new Error("Missing required --environment staging|prod");
  }
  if (environment === "prod" && !confirmProd) {
    throw new Error("Production DB cutover requires explicit --confirm-prod");
  }

  return {
    environment,
    awsProfile,
    awsRegion,
    allowNonemptyTarget,
    allowActiveGames,
    confirmProd,
  };
}

export function resolveLinodeSshHost(environment: "staging" | "prod"): string {
  return environment === "prod"
    ? "root@influence-prod.tail8a79ed.ts.net"
    : "root@influence-staging.tail8a79ed.ts.net";
}

function runAwsText(profile: string, region: string, args: string[]): string {
  const res = spawnSync("aws", ["--profile", profile, "--region", region, ...args], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`aws ${args.slice(0, 2).join(" ")} failed (exit ${res.status}): ${res.stderr.trim()}`);
  }
  return res.stdout.trim();
}

function getCfnExport(profile: string, region: string, name: string): string {
  const out = runAwsText(profile, region, [
    "cloudformation",
    "list-exports",
    "--query",
    `Exports[?Name=='${name}'].Value`,
    "--output",
    "text",
  ]);
  if (!out || out === "None") {
    throw new Error(`Missing CloudFormation export ${name}`);
  }
  return out;
}

function fetchSourceMetadataAndRowCounts(sshTarget: string, pgpassLine: string): {
  activeGames: number;
  tableRowCounts: Record<string, number>;
} {
  const remotePy = `
import json, os, subprocess, sys, tempfile
line = sys.stdin.readline().strip()
host, port, db, user, _ = line.split(':', 4)
sql = """
DO $$
DECLARE
  r RECORD;
  cnt BIGINT;
  result JSONB := '{}'::jsonb;
  active_cnt INT := 0;
BEGIN
  IF to_regclass('public.games') IS NOT NULL THEN
    EXECUTE 'SELECT count(*)::int FROM public.games WHERE status IN (''in_progress'', ''starting'')' INTO active_cnt;
  END IF;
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
  RAISE NOTICE 'HOUSE_ROW_COUNTS_JSON=%', jsonb_build_object('activeGames', active_cnt, 'tableRowCounts', result)::text;
END $$;
"""
with tempfile.TemporaryDirectory() as td:
    p = os.path.join(td, '.pgpass')
    with open(p, 'w') as fh:
        fh.write(line + '\\n')
    os.chmod(p, 0o600)
    proc = subprocess.run([
        'docker', 'run', '--rm', '-i',
        '-v', f'{p}:/root/.pgpass:ro',
        '-e', 'PGSSLMODE=require',
        'postgres:17-alpine',
        'psql', '-h', host, '-p', port, '-U', user, '-d', db, '-X', '-q'
    ], input=sql, text=True, capture_output=True, check=True)
    for out_line in (proc.stderr + '\\n' + proc.stdout).splitlines():
        idx = out_line.find('HOUSE_ROW_COUNTS_JSON=')
        if idx != -1:
            print(out_line[idx + len('HOUSE_ROW_COUNTS_JSON='):].strip())
            sys.exit(0)
raise RuntimeError('Failed to extract HOUSE_ROW_COUNTS_JSON from psql output')
`;
  const encoded = Buffer.from(remotePy, "utf8").toString("base64");
  const ssh = spawnSync(
    "ssh",
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=15",
      sshTarget,
      `python3 -c 'import base64; exec(base64.b64decode("${encoded}"))'`,
    ],
    {
      input: `${pgpassLine}\n`,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (ssh.status !== 0) {
    throw new Error(`SSH source DB inspection failed (exit ${ssh.status}): ${ssh.stderr.trim()}`);
  }
  return JSON.parse(ssh.stdout.trim()) as {
    activeGames: number;
    tableRowCounts: Record<string, number>;
  };
}

async function streamRemotePgDumpToFile(
  sshTarget: string,
  pgpassLine: string,
  destinationPath: string,
): Promise<{ byteLength: number; sha256: string }> {
  const remotePy = `
import os, subprocess, sys, tempfile
line = sys.stdin.readline().strip()
host, port, db, user, _ = line.split(':', 4)
with tempfile.TemporaryDirectory() as td:
    p = os.path.join(td, '.pgpass')
    with open(p, 'w') as fh:
        fh.write(line + '\\n')
    os.chmod(p, 0o600)
    proc = subprocess.run([
        'docker', 'run', '--rm',
        '-v', f'{p}:/root/.pgpass:ro',
        '-e', 'PGSSLMODE=require',
        'postgres:17-alpine',
        'pg_dump',
        '--host', host,
        '--port', port,
        '--username', user,
        '--dbname', db,
        '--format=custom',
        '--compress=6',
        '--no-owner',
        '--no-privileges',
        '--schema=public',
        '--schema=drizzle',
    ], stdout=sys.stdout.buffer, stderr=sys.stderr)
    sys.exit(proc.returncode)
`;
  const encoded = Buffer.from(remotePy, "utf8").toString("base64");

  return await new Promise((resolve, reject) => {
    const child = spawn(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        sshTarget,
        `python3 -c 'import base64; exec(base64.b64decode("${encoded}"))'`,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    child.stdin.write(`${pgpassLine}\n`);
    child.stdin.end();

    const hash = createHash("sha256");
    let byteLength = 0;
    let stderrText = "";
    const out = createWriteStream(destinationPath, { mode: 0o600 });

    child.stdout.on("data", (chunk: Buffer) => {
      byteLength += chunk.length;
      hash.update(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrText += chunk.toString("utf8");
    });

    let outFinished = false;
    let procCode: number | null = null;

    const maybeFinish = () => {
      if (!outFinished || procCode === null) return;
      if (procCode !== 0) {
        reject(new Error(`Remote pg_dump failed (exit ${procCode}): ${stderrText.trim()}`));
        return;
      }
      resolve({ byteLength, sha256: hash.digest("hex") });
    };

    out.on("error", reject);
    out.on("finish", () => {
      outFinished = true;
      maybeFinish();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      procCode = code ?? 1;
      maybeFinish();
    });

    child.stdout.pipe(out);
  });
}

async function main() {
  const args = parseDbCutoverArgs(process.argv.slice(2));
  const dopplerConfig = args.environment === "prod" ? "prd" : "stg";
  const sshTarget = resolveLinodeSshHost(args.environment);
  const dataBucket = `falsefloor-house-${args.environment}-data-978355607658`;
  const runId = `${args.environment}-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const s3Prefix = `_db-cutover/${runId}`;

  const dopplerRes = spawnSync(
    "doppler",
    [
      "secrets",
      "download",
      "--project",
      "social-strategy-agent",
      "--config",
      dopplerConfig,
      "--format",
      "json",
      "--no-file",
    ],
    { encoding: "utf8" },
  );
  if (dopplerRes.status !== 0) {
    throw new Error(`Failed to read Doppler (${dopplerConfig}): ${dopplerRes.stderr.trim()}`);
  }
  const dopplerSecrets = JSON.parse(dopplerRes.stdout) as Record<string, string>;
  const rawDbUrl = dopplerSecrets.DATABASE_URL;
  if (!rawDbUrl) {
    throw new Error(`Missing DATABASE_URL in Doppler config ${dopplerConfig}`);
  }
  const parsedSource = new URL(rawDbUrl);
  const pgpassLine = [
    parsedSource.hostname,
    parsedSource.port || "5432",
    parsedSource.pathname.replace(/^\//, ""),
    decodeURIComponent(parsedSource.username),
    decodeURIComponent(parsedSource.password),
  ].join(":");

  const workDir = await mkdtemp(path.join(tmpdir(), "house-linode-cutover-"));
  let uploadedToS3 = false;

  try {
    console.log(`[1/5] Inspecting source database via Tailscale SSH (${sshTarget})...`);
    const sourceMeta = fetchSourceMetadataAndRowCounts(sshTarget, pgpassLine);
    const tableCount = Object.keys(sourceMeta.tableRowCounts).length;
    const totalRows = Object.values(sourceMeta.tableRowCounts).reduce((a, b) => a + b, 0);
    console.log(
      `  Found ${tableCount} tables (${totalRows.toLocaleString()} total rows, ${sourceMeta.activeGames} active games).`,
    );

    if (sourceMeta.activeGames > 0 && !args.allowActiveGames) {
      throw new Error(
        `Source database has ${sourceMeta.activeGames} active game(s). Drain/fence active games first or pass --allow-active-games.`,
      );
    }

    const dumpPath = path.join(workDir, "database.dump");
    console.log("[2/5] Streaming compressed PostgreSQL 17 custom dump over Tailscale SSH...");
    const dumpStats = await streamRemotePgDumpToFile(sshTarget, pgpassLine, dumpPath);
    const localStat = await stat(dumpPath);
    if (localStat.size !== dumpStats.byteLength || localStat.size === 0) {
      throw new Error(`Unexpected dump file size: ${localStat.size}`);
    }
    console.log(
      `  Captured ${(dumpStats.byteLength / (1024 * 1024)).toFixed(2)} MiB dump (sha256=${dumpStats.sha256}).`,
    );

    const manifestPath = path.join(workDir, "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          environment: args.environment,
          createdAt: new Date().toISOString(),
          dumpByteLength: dumpStats.byteLength,
          dumpSha256: dumpStats.sha256,
          tableRowCounts: sourceMeta.tableRowCounts,
        },
        null,
        2,
      ),
      { encoding: "utf8", mode: 0o600 },
    );

    console.log(`[3/5] Uploading encrypted temporary dump & manifest to s3://${dataBucket}/${s3Prefix}/...`);
    uploadedToS3 = true;
    runAwsText(args.awsProfile, args.awsRegion, [
      "s3",
      "cp",
      manifestPath,
      `s3://${dataBucket}/${s3Prefix}/manifest.json`,
      "--sse",
      "AES256",
    ]);
    runAwsText(args.awsProfile, args.awsRegion, [
      "s3",
      "cp",
      dumpPath,
      `s3://${dataBucket}/${s3Prefix}/database.dump`,
      "--sse",
      "AES256",
    ]);

    console.log(`[4/5] Launching in-VPC Fargate pg_restore + migration + row-count verifier on house-compute-${args.environment}...`);
    const subnetA = getCfnExport(args.awsProfile, args.awsRegion, "HouseNetwork-PublicSubnetA");
    const sgExport =
      args.environment === "prod"
        ? "HouseNetwork-GameWorkerProdSgId"
        : "HouseNetwork-GameWorkerStagingSgId";
    const sgId = getCfnExport(args.awsProfile, args.awsRegion, sgExport);
    const restoreTd = getCfnExport(
      args.awsProfile,
      args.awsRegion,
      `HouseCompute-${args.environment}-DbRestoreTaskDefinitionArn`,
    );

    const overrides = JSON.stringify({
      containerOverrides: [
        {
          name: "db-restore",
          environment: [
            { name: "HOUSE_DB_CUTOVER_S3_PREFIX", value: s3Prefix },
            ...(args.allowNonemptyTarget
              ? [{ name: "HOUSE_DB_RESTORE_ALLOW_NONEMPTY", value: "1" }]
              : []),
          ],
        },
      ],
    });

    const clusterName = `house-compute-${args.environment}`;
    const taskArn = runAwsText(args.awsProfile, args.awsRegion, [
      "ecs",
      "run-task",
      "--cluster",
      clusterName,
      "--launch-type",
      "FARGATE",
      "--task-definition",
      restoreTd,
      "--network-configuration",
      `awsvpcConfiguration={subnets=[${subnetA}],securityGroups=[${sgId}],assignPublicIp=ENABLED}`,
      "--overrides",
      overrides,
      "--query",
      "tasks[0].taskArn",
      "--output",
      "text",
    ]);
    console.log(`  Started Fargate restore task: ${taskArn}`);

    runAwsText(args.awsProfile, args.awsRegion, [
      "ecs",
      "wait",
      "tasks-stopped",
      "--cluster",
      clusterName,
      "--tasks",
      taskArn,
    ]);

    const taskDesc = JSON.parse(
      runAwsText(args.awsProfile, args.awsRegion, [
        "ecs",
        "describe-tasks",
        "--cluster",
        clusterName,
        "--tasks",
        taskArn,
        "--output",
        "json",
      ]),
    ) as {
      tasks: Array<{
        stoppedReason?: string;
        containers: Array<{ exitCode?: number; reason?: string }>;
      }>;
    };
    const exitCode = taskDesc.tasks[0]?.containers[0]?.exitCode;
    const taskId = taskArn.split("/").pop();
    const logGroup = `/house/compute/${args.environment}/db-restore`;

    console.log("[5/5] Reading Fargate restore verification logs...");
    const logRes = spawnSync(
      "aws",
      [
        "--profile",
        args.awsProfile,
        "--region",
        args.awsRegion,
        "logs",
        "get-log-events",
        "--log-group-name",
        logGroup,
        "--log-stream-name",
        `db-restore/db-restore/${taskId}`,
        "--query",
        "events[].message",
        "--output",
        "json",
      ],
      { encoding: "utf8" },
    );
    if (logRes.status === 0) {
      const messages = JSON.parse(logRes.stdout) as string[];
      for (const msg of messages) {
        process.stdout.write(`  ${msg.endsWith("\n") ? msg : `${msg}\n`}`);
      }
    }

    if (exitCode !== 0) {
      throw new Error(
        `Fargate db-restore task exited with code ${exitCode ?? "unknown"} (${taskDesc.tasks[0]?.stoppedReason ?? ""})`,
      );
    }
    console.log(`✅ Database cutover & row-count verification succeeded for ${args.environment}!`);
  } finally {
    if (uploadedToS3) {
      spawnSync(
        "aws",
        [
          "--profile",
          args.awsProfile,
          "--region",
          args.awsRegion,
          "s3",
          "rm",
          "--recursive",
          `s3://${dataBucket}/${s3Prefix}/`,
        ],
        { stdio: "ignore" },
      );
    }
    await rm(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("[db-cutover] Failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
