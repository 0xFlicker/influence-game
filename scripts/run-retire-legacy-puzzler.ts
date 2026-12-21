#!/usr/bin/env bun
/**
 * Launches the one-shot `dist/retire-legacy-puzzler.js` task on AWS ECS
 * Fargate using the deployed `HouseCompute-{staging|prod}-MigrateTaskDefinitionArn`,
 * waits for completion, streams CloudWatch logs, and verifies exit code 0.
 *
 * Usage:
 *   bun run puzzler:retire-legacy:staging --dry-run
 *   bun run puzzler:retire-legacy:prod --dry-run
 *   bun run puzzler:retire-legacy:staging --apply --game-id=<id> --expected-games=1 --prune-empty-competitions
 */
import { spawnSync } from "node:child_process";
import {
  buildBackfillEcsTarget,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TIMEOUT_MS,
  pollTaskUntilStopped,
  type EcsDescribedTask,
  type TargetEnvironment,
} from "./run-transparent-avatars-backfill.js";

export interface RetireLegacyPuzzlerLauncherArgs {
  environment: TargetEnvironment;
  awsProfile: string;
  awsRegion: string;
  timeoutMs: number;
  pollIntervalMs: number;
  forwardedArgs: string[];
}

export function parseRetireLegacyPuzzlerLauncherArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): RetireLegacyPuzzlerLauncherArgs {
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
      || arg === "--apply"
      || arg === "--all-legacy-puzzler"
      || arg === "--prune-empty-competitions"
      || arg.startsWith("--game-id=")
      || arg.startsWith("--created-before=")
      || arg.startsWith("--expected-games=")
      || arg.startsWith("--expected-inventory-digest=")
    ) {
      forwardedArgs.push(arg);
    } else if (
      arg === "--game-id"
      || arg === "--created-before"
      || arg === "--expected-games"
      || arg === "--expected-inventory-digest"
    ) {
      const val = argv[i + 1]?.trim();
      if (!val) throw new Error(`${arg} requires a value`);
      forwardedArgs.push(`${arg}=${val}`);
      i += 1;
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

export function buildRetireLegacyPuzzlerContainerOverrides(forwardedArgs: readonly string[]) {
  return {
    containerOverrides: [
      {
        name: "migrate",
        command: ["bun", "run", "dist/retire-legacy-puzzler.js", ...forwardedArgs],
      },
    ],
  };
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
  const args = parseRetireLegacyPuzzlerLauncherArgs(process.argv.slice(2));
  const exportsMap = listCloudFormationExports(args.awsProfile, args.awsRegion);
  const target = buildBackfillEcsTarget(args.environment, exportsMap);
  const overrides = buildRetireLegacyPuzzlerContainerOverrides(args.forwardedArgs);

  console.log(
    `Launching legacy Puzzler retirement task on ${target.cluster} (${target.taskDefinition})...`,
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

  await new Promise((resolve) => setTimeout(resolve, 2_000));
  printTaskLogs(args.awsProfile, args.awsRegion, target.logGroup, taskArn);

  if (exitCode !== 0) {
    throw new Error(
      `Legacy Puzzler retirement task failed with exitCode=${String(exitCode)} (${task.stoppedReason ?? "no reason"})`,
    );
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("[run-retire-legacy-puzzler] Failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
