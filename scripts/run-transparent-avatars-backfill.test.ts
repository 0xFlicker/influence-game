import { expect, test } from "bun:test";
import {
  buildBackfillContainerOverrides,
  buildBackfillEcsTarget,
  parseBackfillLauncherArgs,
  pollTaskUntilStopped,
} from "./run-transparent-avatars-backfill.ts";

test("parseBackfillLauncherArgs parses environment, AWS profile/region, and forwards backfill flags", () => {
  const parsed = parseBackfillLauncherArgs(
    ["--env", "prod", "--dry-run", "--limit=25", "--agent=abc", "--no-enqueue-cutouts", "--profile", "fls-admin"],
    { AWS_PROFILE: "ignored", HOUSE_SSM_REGION: "us-west-1" },
  );
  expect(parsed).toEqual({
    environment: "prod",
    awsProfile: "fls-admin",
    awsRegion: "us-west-1",
    timeoutMs: 30 * 60 * 1000,
    pollIntervalMs: 5_000,
    forwardedArgs: ["--dry-run", "--limit=25", "--agent=abc", "--no-enqueue-cutouts"],
  });
  expect(() => parseBackfillLauncherArgs([])).toThrow("Missing required --env staging|prod");
  expect(() => parseBackfillLauncherArgs(["--env", "local"])).toThrow("--env must be staging or prod");
});

test("buildBackfillEcsTarget maps staging and prod CloudFormation exports", () => {
  const exportsMap = {
    "HouseNetwork-PublicSubnetA": "subnet-123",
    "HouseNetwork-GameWorkerStagingSgId": "sg-stg",
    "HouseNetwork-GameWorkerProdSgId": "sg-prod",
    "HouseCompute-staging-MigrateTaskDefinitionArn": "arn:aws:ecs:us-west-1:123:task-definition/house-migrate-staging:7",
    "HouseCompute-prod-MigrateTaskDefinitionArn": "arn:aws:ecs:us-west-1:123:task-definition/house-migrate-prod:9",
  };
  expect(buildBackfillEcsTarget("staging", exportsMap)).toEqual({
    cluster: "house-compute-staging",
    subnet: "subnet-123",
    securityGroup: "sg-stg",
    taskDefinition: exportsMap["HouseCompute-staging-MigrateTaskDefinitionArn"],
    logGroup: "/house/compute/staging/migrate",
  });
  expect(buildBackfillEcsTarget("prod", exportsMap)).toEqual({
    cluster: "house-compute-prod",
    subnet: "subnet-123",
    securityGroup: "sg-prod",
    taskDefinition: exportsMap["HouseCompute-prod-MigrateTaskDefinitionArn"],
    logGroup: "/house/compute/prod/migrate",
  });
});

test("buildBackfillContainerOverrides targets migrate container with backfill command", () => {
  expect(buildBackfillContainerOverrides(["--dry-run", "--limit=10"])).toEqual({
    containerOverrides: [
      {
        name: "migrate",
        command: ["bun", "run", "dist/backfill-transparent-avatars.js", "--dry-run", "--limit=10"],
      },
    ],
  });
});

test("pollTaskUntilStopped tracks transitions and returns exit code", async () => {
  const states = [
    { lastStatus: "PROVISIONING" },
    { lastStatus: "RUNNING" },
    { lastStatus: "STOPPED", containers: [{ name: "migrate", exitCode: 0 }] },
  ];
  let idx = 0;
  const seen: string[] = [];
  const res = await pollTaskUntilStopped({
    taskArn: "arn:aws:ecs:us-west-1:123:task/house-compute-prod/abc",
    timeoutMs: 10_000,
    pollIntervalMs: 1,
    describeTask: () => states[idx++],
    sleep: async () => {},
    onStatusChange: (status) => seen.push(status),
  });
  expect(seen).toEqual(["PROVISIONING", "RUNNING", "STOPPED"]);
  expect(res.exitCode).toBe(0);
});
