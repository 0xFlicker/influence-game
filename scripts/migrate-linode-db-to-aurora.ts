#!/usr/bin/env bun
/**
 * End-to-end relational database data migration from Linode Managed PostgreSQL 17
 * (`influence_staging` / `influence_prod`) into AWS Aurora PostgreSQL 17 Serverless v2
 * (`house-aurora-staging` / `house-aurora-prod`) via a temporary SSE-encrypted S3
 * staging object and an in-VPC one-shot ECS Fargate `pg_restore` + row-verifier task.
 *
 * Enforces source write-quiescence checks before `pg_dump --serializable-deferrable`,
 * safe `.pgpass` / `PGPASSWORD` credential passing, and a 60-minute `ecs describe-tasks`
 * poll loop that verifies `lastStatus === "STOPPED"` and `exitCode === 0` before
 * cleaning up temporary S3 cutover objects.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const DEFAULT_FARGATE_RESTORE_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_FARGATE_RESTORE_POLL_INTERVAL_MS = 10_000;

export interface DbCutoverCliArgs {
  environment: "staging" | "prod";
  awsProfile: string;
  awsRegion: string;
  allowNonemptyTarget: boolean;
  allowActiveGames: boolean;
  allowLiveRehearsal: boolean;
  confirmProd: boolean;
}

export interface SourceDbConnectionPayload {
  host: string;
  port: string;
  dbName: string;
  username: string;
  password: string;
}

export interface SourceDatabaseInspection {
  activeGames: number;
  activeNonIdleClients: number;
  tupleMutationsDuringWindow: number;
  tableRowCounts: Record<string, number>;
}

export function escapePgpassField(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
}

export function formatPgpassLine(conn: SourceDbConnectionPayload): string {
  return [
    escapePgpassField(conn.host),
    escapePgpassField(conn.port),
    escapePgpassField(conn.dbName),
    escapePgpassField(conn.username),
    escapePgpassField(conn.password),
  ].join(":");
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
  let allowLiveRehearsal = false;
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
    } else if (arg === "--allow-live-rehearsal") {
      allowLiveRehearsal = true;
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
  if (environment === "prod" && allowLiveRehearsal) {
    throw new Error(
      "--allow-live-rehearsal is only permitted on staging; production cutover requires stopped writers",
    );
  }

  return {
    environment,
    awsProfile,
    awsRegion,
    allowNonemptyTarget,
    allowActiveGames,
    allowLiveRehearsal,
    confirmProd,
  };
}

export function assertSourceDatabaseQuiescent(
  inspection: SourceDatabaseInspection,
  args: Pick<DbCutoverCliArgs, "allowActiveGames" | "allowLiveRehearsal" | "environment">,
): void {
  if (inspection.activeGames > 0 && !args.allowActiveGames && !args.allowLiveRehearsal) {
    throw new Error(
      `Source database has ${inspection.activeGames} active game(s). Drain/fence active games first or pass --allow-active-games.`,
    );
  }
  if (!args.allowLiveRehearsal) {
    if (inspection.activeNonIdleClients > 0) {
      throw new Error(
        `Source database is not quiescent: ${inspection.activeNonIdleClients} active/in-transaction client session(s) detected. Stop writers first (or pass --allow-live-rehearsal for staging rehearsal).`,
      );
    }
    if (inspection.tupleMutationsDuringWindow > 0) {
      throw new Error(
        `Source database is actively mutating (${inspection.tupleMutationsDuringWindow} tuple write(s) observed during quiescence probe). Stop writers first (or pass --allow-live-rehearsal for staging rehearsal).`,
      );
    }
  }
}

export interface EcsDescribedTask {
  lastStatus?: string;
  stoppedReason?: string;
  containers?: Array<{ name?: string; exitCode?: number; reason?: string }>;
}

export interface PollFargateRestoreOptions {
  taskArn: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  describeTask: () => Promise<EcsDescribedTask | undefined> | EcsDescribedTask | undefined;
  sleep?: (ms: number) => Promise<void>;
  onStatusChange?: (status: string) => void;
}

export async function pollFargateRestoreTaskUntilStopped(
  options: PollFargateRestoreOptions,
): Promise<{ task: EcsDescribedTask; exitCode: number | undefined }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FARGATE_RESTORE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_FARGATE_RESTORE_POLL_INTERVAL_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  const startMs = Date.now();
  let lastReportedStatus = "";

  for (;;) {
    const task = await options.describeTask();
    if (!task) {
      throw new Error(`ECS describe-tasks returned no task record for ${options.taskArn}`);
    }
    const status = task.lastStatus ?? "UNKNOWN";
    if (status !== lastReportedStatus) {
      lastReportedStatus = status;
      options.onStatusChange?.(status);
    }
    if (status === "STOPPED") {
      const container =
        task.containers?.find((c) => c.name === "db-restore") ?? task.containers?.[0];
      return { task, exitCode: container?.exitCode };
    }
    if (Date.now() - startMs >= timeoutMs) {
      throw new Error(
        `Timed out after ${Math.round(timeoutMs / 60_000)}m waiting for Fargate restore task ${options.taskArn} (lastStatus=${status})`,
      );
    }
    await sleep(pollIntervalMs);
  }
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

function fetchSourceMetadataAndRowCounts(
  sshTarget: string,
  conn: SourceDbConnectionPayload,
): SourceDatabaseInspection {
  const remotePy = `
import json, os, subprocess, sys, tempfile, time

cfg = json.loads(sys.stdin.read())
host = cfg['host']
port = cfg['port']
db = cfg['dbName']
user = cfg['username']
password = cfg['password']

def run_psql_scalar(sql_text, env_file):
    proc = subprocess.run([
        'docker', 'run', '--rm', '-i',
        '--env-file', env_file,
        'postgres:17-alpine',
        'psql', '-h', host, '-p', port, '-U', user, '-d', db,
        '-X', '-v', 'ON_ERROR_STOP=1', '-Atqc', sql_text
    ], text=True, capture_output=True, check=True)
    return proc.stdout.strip()

with tempfile.TemporaryDirectory() as td:
    env_path = os.path.join(td, 'pg.env')
    with open(env_path, 'w', encoding='utf-8') as fh:
        fh.write('PGSSLMODE=require\\n')
        fh.write(f'PGPASSWORD={password}\\n')
    os.chmod(env_path, 0o600)

    mut_before = int(run_psql_scalar(
        "SELECT coalesce(tup_inserted + tup_updated + tup_deleted, 0)::bigint FROM pg_stat_database WHERE datname = current_database();",
        env_path,
    ) or '0')
    time.sleep(1.5)
    mut_after = int(run_psql_scalar(
        "SELECT coalesce(tup_inserted + tup_updated + tup_deleted, 0)::bigint FROM pg_stat_database WHERE datname = current_database();",
        env_path,
    ) or '0')
    tuple_delta = max(0, mut_after - mut_before)

    active_clients = int(run_psql_scalar(
        """SELECT count(*)::int
           FROM pg_stat_activity
           WHERE datname = current_database()
             AND pid <> pg_backend_pid()
             AND backend_type = 'client backend'
             AND (state <> 'idle' OR xact_start IS NOT NULL);""",
        env_path,
    ) or '0')

    tables_raw = run_psql_scalar(
        """SELECT coalesce(json_agg(json_build_object('schema', table_schema, 'table', table_name) ORDER BY table_schema, table_name), '[]'::json)::text
           FROM information_schema.tables
           WHERE table_schema IN ('public', 'drizzle') AND table_type = 'BASE TABLE';""",
        env_path,
    )
    tables = json.loads(tables_raw)
    counts = {}
    batch_size = 40
    for i in range(0, len(tables), batch_size):
        batch = tables[i:i + batch_size]
        pairs = []
        for t in batch:
            s_name, t_name = t['schema'], t['table']
            q_s = '"' + s_name.replace('"', '""') + '"'
            q_t = '"' + t_name.replace('"', '""') + '"'
            pairs.append(f"'{s_name}.{t_name}', (SELECT count(*)::bigint FROM {q_s}.{q_t})")
        batch_json = json.loads(run_psql_scalar(
            f"BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT json_build_object({', '.join(pairs)})::text; COMMIT;",
            env_path,
        ).splitlines()[0])
        counts.update(batch_json)

    active_games = 0
    if 'public.games' in counts:
        active_games = int(run_psql_scalar(
            "SELECT count(*)::int FROM public.games WHERE status IN ('in_progress', 'starting');",
            env_path,
        ) or '0')

    print(json.dumps({
        'activeGames': active_games,
        'activeNonIdleClients': active_clients,
        'tupleMutationsDuringWindow': tuple_delta,
        'tableRowCounts': counts,
    }))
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
      input: JSON.stringify(conn),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (ssh.status !== 0) {
    throw new Error(`SSH source DB inspection failed (exit ${ssh.status}): ${ssh.stderr.trim()}`);
  }
  return JSON.parse(ssh.stdout.trim()) as SourceDatabaseInspection;
}

export function buildRemotePgDumpArgs(conn: Pick<SourceDbConnectionPayload, "host" | "port" | "username" | "dbName">): string[] {
  return [
    "pg_dump",
    "--host",
    conn.host,
    "--port",
    conn.port,
    "--username",
    conn.username,
    "--dbname",
    conn.dbName,
    "--format=custom",
    "--compress=6",
    "--serializable-deferrable",
    "--no-owner",
    "--no-privileges",
    "--schema=public",
    "--schema=drizzle",
  ];
}

async function streamRemotePgDumpToFile(
  sshTarget: string,
  conn: SourceDbConnectionPayload,
  destinationPath: string,
): Promise<{ byteLength: number; sha256: string }> {
  const remotePy = `
import json, os, subprocess, sys, tempfile

cfg = json.loads(sys.stdin.read())
dump_cmd = [
    'docker', 'run', '--rm',
    '--env-file', '__ENV_FILE__',
    'postgres:17-alpine',
    *cfg['dumpArgs'],
]
with tempfile.TemporaryDirectory() as td:
    env_path = os.path.join(td, 'pg.env')
    with open(env_path, 'w', encoding='utf-8') as fh:
        fh.write('PGSSLMODE=require\\n')
        fh.write(f"PGPASSWORD={cfg['password']}\\n")
    os.chmod(env_path, 0o600)
    dump_cmd[dump_cmd.index('__ENV_FILE__')] = env_path
    proc = subprocess.run(dump_cmd, stdout=sys.stdout.buffer, stderr=sys.stderr)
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

    child.stdin.write(
      JSON.stringify({
        password: conn.password,
        dumpArgs: buildRemotePgDumpArgs(conn),
      }),
    );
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
  const sourceConn: SourceDbConnectionPayload = {
    host: parsedSource.hostname,
    port: parsedSource.port || "5432",
    dbName: decodeURIComponent(parsedSource.pathname.replace(/^\//, "")),
    username: decodeURIComponent(parsedSource.username),
    password: decodeURIComponent(parsedSource.password),
  };

  const workDir = await mkdtemp(path.join(tmpdir(), "house-linode-cutover-"));
  let uploadedToS3 = false;
  let fargateTaskStarted = false;
  let fargateTaskConfirmedStopped = false;

  try {
    console.log(`[1/5] Inspecting source database quiescence & counts via Tailscale SSH (${sshTarget})...`);
    const sourceMeta = fetchSourceMetadataAndRowCounts(sshTarget, sourceConn);
    const tableCount = Object.keys(sourceMeta.tableRowCounts).length;
    const totalRows = Object.values(sourceMeta.tableRowCounts).reduce((a, b) => a + b, 0);
    console.log(
      `  Found ${tableCount} tables (${totalRows.toLocaleString()} total rows, ${sourceMeta.activeGames} active games, ${sourceMeta.activeNonIdleClients} active clients, ${sourceMeta.tupleMutationsDuringWindow} window writes).`,
    );

    assertSourceDatabaseQuiescent(sourceMeta, args);

    const dumpPath = path.join(workDir, "database.dump");
    console.log("[2/5] Streaming PostgreSQL 17 custom dump (--serializable-deferrable) over Tailscale SSH...");
    const dumpStats = await streamRemotePgDumpToFile(sshTarget, sourceConn, dumpPath);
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

    console.log(`[4/5] Launching in-VPC Fargate pg_restore + migration + index + row-count verifier on house-compute-${args.environment}...`);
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
              ? [
                  { name: "ALLOW_NONEMPTY_RESTORE", value: "true" },
                  { name: "HOUSE_DB_RESTORE_ALLOW_NONEMPTY", value: "1" },
                ]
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
    fargateTaskStarted = true;
    console.log(`  Started Fargate restore task: ${taskArn} (polling up to 60m)...`);

    const { task: stoppedTask, exitCode } = await pollFargateRestoreTaskUntilStopped({
      taskArn,
      timeoutMs: DEFAULT_FARGATE_RESTORE_TIMEOUT_MS,
      pollIntervalMs: DEFAULT_FARGATE_RESTORE_POLL_INTERVAL_MS,
      onStatusChange: (status) => {
        console.log(`  Fargate restore task status: ${status}`);
      },
      describeTask: () => {
        const parsed = JSON.parse(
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
        ) as { tasks?: EcsDescribedTask[] };
        return parsed.tasks?.[0];
      },
    });
    fargateTaskConfirmedStopped = true;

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
        `Fargate db-restore task exited with code ${exitCode ?? "unknown"} (${stoppedTask.stoppedReason ?? ""})`,
      );
    }
    console.log(`✅ Database cutover, public browse indexes & row-count verification succeeded for ${args.environment}!`);
  } finally {
    if (uploadedToS3 && (!fargateTaskStarted || fargateTaskConfirmedStopped)) {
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
