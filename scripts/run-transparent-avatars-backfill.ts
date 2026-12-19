#!/usr/bin/env bun
/**
 * Launches the one-shot `dist/backfill-transparent-avatars.js` task on AWS ECS
 * Fargate using the deployed `HouseCompute-{staging|prod}-MigrateTaskDefinitionArn`,
 * waits for completion, streams CloudWatch logs, and verifies exit code 0.
 *
 * Usage:
 *   bun run avatars:backfill:staging --dry-run
 *   bun run avatars:backfill:staging
 *   bun run avatars:backfill:prod --dry-run
 *   bun run avatars:backfill:prod
 */
import { spawnSync } from "node:child_process";

export type TargetEnvironment = "staging" | "prod";

export interface BackfillLauncherArgs {
  environment: TargetEnvironment;
  awsProfile: string;
  awsRegion: string;
  timeoutMs: number;
  pollIntervalMs: number;
  forwardedArgs: string[];
}

export interface EcsDescribedTask {
  taskArn?: string;
  lastStatus?: string;
  stoppedReason?: string;
  containers?: Array<{
    name?: string;
    exitCode?: number;
    reason?: string;
  }>;
}

export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;

export function parseBackfillLauncherArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): BackfillLauncherArgs {
  let environment: TargetEnvironment | null = null;
  let awsProfile = env.AWS_PROFILE?.trim() || "falsefloor-agents";
  let awsRegion = env.HOUSE_SSM_REGION?.trim() || "us-west-1";
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const forwardedArgs: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--env" || arg === "--environment") {
      const val = argv[i + 1]?.trim();
      if (val !== "staging" && val !== "prod") {
        throw new Error("--env must be staging or prod");
      }
      environment = val;
      i += 1;
    } else if (arg.startsWith("--env=") || arg.startsWith("--environment=")) {
      const val = arg.slice(arg.indexOf("=") + 1).trim();
      if (val !== "staging" && val !== "prod") {
        throw new Error("--env must be staging or prod");
      }
      environment = val;
    } else if (arg === "--profile") {
      const val = argv[i + 1]?.trim();
      if (!val) throw new Error("--profile requires a value");
      awsProfile = val;
      i += 1;
    } else if (arg.startsWith("--profile=")) {
      const val = arg.slice("--profile=".length).trim();
      if (!val) throw new Error("--profile requires a value");
      awsProfile = val;
    } else if (arg === "--region") {
      const val = argv[i + 1]?.trim();
      if (!val) throw new Error("--region requires a value");
      awsRegion = val;
      i += 1;
    } else if (arg.startsWith("--region=")) {
      const val = arg.slice("--region=".length).trim();
      if (!val) throw new Error("--region requires a value");
      awsRegion = val;
    } else if (arg === "--timeout-minutes") {
      const minutes = Number.parseInt(argv[i + 1] ?? "", 10);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 180) {
        throw new Error("--timeout-minutes must be an integer between 1 and 180");
      }
      timeoutMs = minutes * 60 * 1000;
      i += 1;
    } else if (
      arg === "--dry-run"
      || arg === "--include-archived"
      || arg === "--no-enqueue-cutouts"
      || arg === "--enqueue-cutouts"
      || arg === "--skip-projections"
      || arg.startsWith("--limit=")
      || arg.startsWith("--agent=")
    ) {
      forwardedArgs.push(arg);
    } else {
      throw new Error(`Unknown flag "${arg}"`);
    }
  }

  if (!environment) {
    throw new Error("Missing required --env staging|prod");
  }

  return {
    environment,
    awsProfile,
    awsRegion,
    timeoutMs,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    forwardedArgs,
  };
}

export function buildBackfillEcsTarget(
  environment: TargetEnvironment,
  exportsMap: Readonly<Record<string, string>>,
) {
  const sgExportName =
    environment === "prod"
      ? "HouseNetwork-GameWorkerProdSgId"
      : "HouseNetwork-GameWorkerStagingSgId";
  const tdExportName = `HouseCompute-${environment}-MigrateTaskDefinitionArn`;
  const subnet = exportsMap["HouseNetwork-PublicSubnetA"];
  const securityGroup = exportsMap[sgExportName];
  const taskDefinition = exportsMap[tdExportName];

  if (!subnet) throw new Error("Missing CloudFormation export: HouseNetwork-PublicSubnetA");
  if (!securityGroup) throw new Error(`Missing CloudFormation export: ${sgExportName}`);
  if (!taskDefinition) throw new Error(`Missing CloudFormation export: ${tdExportName}`);

  return {
    cluster: `house-compute-${environment}`,
    subnet,
    securityGroup,
    taskDefinition,
    logGroup: `/house/compute/${environment}/migrate`,
  };
}

export function buildBackfillContainerOverrides(forwardedArgs: readonly string[]) {
  return {
    containerOverrides: [
      {
        name: "migrate",
        command: ["bun", "run", "dist/backfill-transparent-avatars.js", ...forwardedArgs],
      },
    ],
  };
}

export async function pollTaskUntilStopped(input: {
  taskArn: string;
  timeoutMs: number;
  pollIntervalMs: number;
  describeTask: () => EcsDescribedTask | undefined;
  sleep?: (ms: number) => Promise<void>;
  onStatusChange?: (status: string) => void;
}): Promise<{ task: EcsDescribedTask; exitCode: number | null }> {
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + input.timeoutMs;
  let lastStatus: string | undefined;

  while (Date.now() < deadline) {
    const task = input.describeTask();
    const status = task?.lastStatus ?? "UNKNOWN";
    if (status !== lastStatus) {
      lastStatus = status;
      input.onStatusChange?.(status);
    }
    if (task && status === "STOPPED") {
      const container = task.containers?.find((c) => c.name === "migrate") ?? task.containers?.[0];
      return {
        task,
        exitCode: typeof container?.exitCode === "number" ? container.exitCode : null,
      };
    }
    await sleep(input.pollIntervalMs);
  }

  throw new Error(`Timed out waiting for ECS task ${input.taskArn}`);
}

function runAwsJson<T>(
  profile: string,
  region: string,
  args: readonly string[],
  check = true,
): T | null {
  const res = spawnSync(
    "aws",
    ["--profile", profile, "--region", region, "--no-cli-pager", ...args, "--output", "json"],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    if (!check) return null;
    throw new Error(
      `aws ${args.slice(0, 2).join(" ")} failed (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`,
    );
  }
  const stdout = res.stdout.trim();
  return stdout ? (JSON.parse(stdout) as T) : null;
}

function listCloudFormationExports(profile: string, region: string): Record<string, string> {
  const exportsMap: Record<string, string> = {};
  let nextToken: string | undefined;
  do {
    const resp = runAwsJson<{
      Exports?: Array<{ Name?: string; Value?: string }>;
      NextToken?: string;
    }>(profile, region, [
      "cloudformation",
      "list-exports",
      ...(nextToken ? ["--next-token", nextToken] : []),
    ]);
    for (const item of resp?.Exports ?? []) {
      if (item.Name && item.Value) exportsMap[item.Name] = item.Value;
    }
    nextToken = resp?.NextToken;
  } while (nextToken);
  return exportsMap;
}

function printTaskLogs(profile: string, region: string, logGroup: string, taskArn: string): void {
  const taskId = taskArn.split("/").pop();
  if (!taskId) return;
  const logStream = `migrate/migrate/${taskId}`;
  const resp = runAwsJson<{ events?: Array<{ message?: string }> }>(
    profile,
    region,
    [
      "logs",
      "get-log-events",
      "--log-group-name",
      logGroup,
      "--log-stream-name",
      logStream,
      "--start-from-head",
    ],
    false,
  );
  for (const event of resp?.events ?? []) {
    if (event.message) console.log(event.message.trimEnd());
  }
}

async function main() {
  const args = parseBackfillLauncherArgs(process.argv.slice(2));
  const exportsMap = listCloudFormationExports(args.awsProfile, args.awsRegion);
  const target = buildBackfillEcsTarget(args.environment, exportsMap);
  const overrides = buildBackfillContainerOverrides(args.forwardedArgs);

  console.log(
    `Launching transparent avatar backfill on ${target.cluster} (${target.taskDefinition})...`,
  );
  const runRes = runAwsJson<{
    tasks?: Array<{ taskArn?: string }>;
    failures?: unknown[];
  }>(args.awsProfile, args.awsRegion, [
    "ecs",
    "run-task",
    "--cluster",
    target.cluster,
    "--launch-type",
    "FARGATE",
    "--task-definition",
    target.taskDefinition,
    "--network-configuration",
    `awsvpcConfiguration={subnets=[${target.subnet}],securityGroups=[${target.securityGroup}],assignPublicIp=ENABLED}`,
    "--overrides",
    JSON.stringify(overrides),
  ]);

  const taskArn = runRes?.tasks?.[0]?.taskArn;
  if (!taskArn) {
    throw new Error(`ECS run-task returned no tasks: ${JSON.stringify(runRes?.failures ?? [])}`);
  }
  console.log(`Started ECS task: ${taskArn}`);

  const { task, exitCode } = await pollTaskUntilStopped({
    taskArn,
    timeoutMs: args.timeoutMs,
    pollIntervalMs: args.pollIntervalMs,
    onStatusChange: (status) => console.log(`  ECS task status: ${status}`),
    describeTask: () => {
      const resp = runAwsJson<{ tasks?: EcsDescribedTask[] }>(args.awsProfile, args.awsRegion, [
        "ecs",
        "describe-tasks",
        "--cluster",
        target.cluster,
        "--tasks",
        taskArn,
      ]);
      return resp?.tasks?.[0];
    },
  });

  // Give CloudWatch Logs a brief moment to flush final stdout lines.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  printTaskLogs(args.awsProfile, args.awsRegion, target.logGroup, taskArn);

  if (exitCode !== 0) {
    throw new Error(
      `Transparent avatar backfill task failed with exitCode=${String(exitCode)} (${task.stoppedReason ?? "no reason"})`,
    );
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("[run-transparent-avatars-backfill] Failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
