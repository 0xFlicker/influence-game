import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { classifyTestFile, isRepositoryTestFile } from "./check-test-classification.js";
import { discoverApiTestFiles } from "../packages/api/src/scripts/postgres-test-runner-lib.js";

interface Job {
  name: string;
  needs?: string[];
  if?: string;
  "continue-on-error"?: boolean;
  strategy?: { "fail-fast": boolean; matrix: { shard: number[] } };
  services?: { postgres?: unknown };
  steps: { run?: string; if?: string; env?: Record<string, string>; "continue-on-error"?: boolean }[];
}

interface Workflow {
  on?: Record<string, unknown>;
  jobs: Record<string, Job>;
}

const ci = Bun.YAML.parse(
  await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text(),
) as Workflow;
const linuxTests = Bun.YAML.parse(
  await Bun.file(new URL("../.github/workflows/linux-tests.yml", import.meta.url)).text(),
) as Workflow;
const gate = linuxTests.jobs["api-postgres"]!;
const shards = linuxTests.jobs["api-postgres-shards"]!;

test("PostgreSQL tests stay off automatic CI and manual Linux gate covers every isolated parallel shard", async () => {
  expect(ci.jobs["api-postgres"]).toBeUndefined();
  expect(ci.jobs["api-postgres-shards"]).toBeUndefined();
  expect(Object.keys(linuxTests.on ?? {})).toEqual(["workflow_dispatch"]);

  expect(gate.name).toBe("API / PostgreSQL tests");
  expect(gate.needs).toEqual(["api-postgres-shards"]);
  expect(gate.if).toBe("${{ always() && inputs.api_postgres }}");
  expect(shards.if).toBe("inputs.api_postgres");
  expect(gate["continue-on-error"]).not.toBe(true);
  expect(shards["continue-on-error"]).not.toBe(true);
  expect(shards.strategy?.["fail-fast"]).toBe(false);
  expect(shards.services?.postgres).toBeDefined();

  const step = shards.steps.find(step => step.run?.startsWith("bun run test:postgres"))!;
  expect(step.if).toBeUndefined();
  expect(step["continue-on-error"]).not.toBe(true);
  const match = step.run?.match(/^bun run test:postgres --shard=\$\{\{ matrix\.shard \}\}\/(\d+)$/);
  expect(match).not.toBeNull();
  const count = Number(match![1]);
  expect(count).toBeGreaterThan(1);
  expect(shards.strategy?.matrix.shard).toEqual(Array.from({ length: count }, (_, i) => i + 1));
  const api = await Bun.file(new URL("../packages/api/package.json", import.meta.url)).json();
  expect(api.scripts["test:postgres"]).toContain("run-postgres-tests.ts");
  const runner = await Bun.file(new URL("../packages/api/src/scripts/run-postgres-tests.ts", import.meta.url)).text();
  expect(runner).toContain("resolveDefaultShardCount");
  expect(runner).toContain('"--max-concurrency"');
  expect(runner).toContain("TEMPLATE template0");
  expect(runner).toContain("Promise.all(shardRuns)");

  const repoRoot = resolve(import.meta.dir, "..");
  const apiRoot = resolve(repoRoot, "packages/api");
  const discovered = discoverApiTestFiles(apiRoot);
  expect(discovered.length).toBeGreaterThan(250);

  // Two-way parity: the runner's discovered files must exactly match the
  // complete repository api-postgres inventory from check-test-classification.ts.
  const gitFiles = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "packages/api"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  expect(gitFiles.status).toBe(0);
  const classifiedApiPostgres = gitFiles.stdout
    .split("\0")
    .filter((file) => file && isRepositoryTestFile(file))
    .filter((file) => {
      const lanes = classifyTestFile(file);
      return !(lanes instanceof Error) && lanes.includes("api-postgres");
    })
    .map((file) => file.slice("packages/api/".length))
    .sort();
  expect(discovered).toEqual(classifiedApiPostgres);

  // Root bunfig.toml must keep excluding root Playwright specs while excluding
  // only src/e2e within packages/api.
  const bunfig = await Bun.file(new URL("../bunfig.toml", import.meta.url)).text();
  expect(bunfig).toContain('"e2e/**"');
  expect(bunfig).toContain('"**/src/e2e/**"');
});

for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
  test(`PostgreSQL gate ${result === "success" ? "accepts" : "rejects"} ${result || "missing result"}`, async () => {
    expect(gate.steps).toHaveLength(1);
    const step = gate.steps[0]!;
    expect(step.if).toBeUndefined();
    expect(step.env?.SHARD_RESULT).toBe("${{ needs.api-postgres-shards.result }}");
    expect(step["continue-on-error"]).not.toBe(true);
    const process = Bun.spawn(["bash", "-e", "-c", step.run!], {
      env: { ...Bun.env, SHARD_RESULT: result },
      stdout: "ignore",
      stderr: "inherit",
    });
    expect(await process.exited).toBe(result === "success" ? 0 : 1);
  });
}
