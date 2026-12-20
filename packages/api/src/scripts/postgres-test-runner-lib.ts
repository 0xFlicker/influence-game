import { readdirSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative } from "node:path";

export type Shard = { index: number; total: number };
export type ShardTask = {
  label: string;
  bunArgs: string[];
};

// Matches Bun's automatic test discovery and scripts/check-test-classification.ts.
export const API_BUN_TEST_FILE =
  /(?:^|\/)(?:[^/]+\.(?:test|spec)|[^/]+_(?:test|spec))\.(?:js|jsx|ts|tsx)$/;

export const MANAGED_TEMPLATE_DB_PATTERN =
  /^influence_test_tpl_[0-9a-f]{16}$/;
export const MANAGED_TEMPLATE_INIT_DB_PATTERN =
  /^influence_test_tpl_[0-9a-f]{16}_init_(\d+)_[0-9a-f]{6}$/;
export const MANAGED_SLOT_DB_PATTERN =
  /^influence_test_slot_[0-9a-f]{16}_\d+$/;
export const MANAGED_DIRTY_DB_PATTERN =
  /^influence_test_dirty_[0-9a-f]{16}_\d+$/;

const IGNORED_DISCOVERY_DIRS = new Set([
  "node_modules",
  ".git",
]);

// Enforce a uniform upper bound on per-shard pooled connections so concurrent
// worktree runners share one consistent connection budget per slot.
export const MAX_SHARD_POOL_MAX = 6;

// Known heavy test files (weighted so LPT scheduling places them in distinct shards).
export const HEAVY_FILE_WEIGHTS: Record<string, number> = {
  "src/__tests__/championship-execution.test.ts": 350_000,
  "src/__tests__/championship-execution-finale.test.ts": 140_000,
  "src/__tests__/game-retry.test.ts": 150_000,
  "src/__tests__/game-durable-run.test.ts": 120_000,
  "src/__tests__/werewolf-house-audio.test.ts": 70_000,
  "src/__tests__/puzzler-feedback.test.ts": 50_000,
  "src/__tests__/puzzler-authoring.test.ts": 50_000,
  "src/__tests__/puzzler-publication.test.ts": 55_000,
  "src/__tests__/puzzler-audio-studio.test.ts": 55_000,
  "src/__tests__/public-game-projections.test.ts": 45_000,
  "src/__tests__/owner-learning-worker.test.ts": 45_000,
  "src/__tests__/postgame-media.test.ts": 35_000,
  "src/__tests__/house-cut-recovery.test.ts": 35_000,
  "src/__tests__/visual-operations.test.ts": 30_000,
  "src/__tests__/werewolf-house-owner-learning.test.ts": 30_000,
  "src/__tests__/mixed-model-runtime.test.ts": 25_000,
  "src/__tests__/cloud-auth-state.test.ts": 25_000,
  "src/__tests__/influence-retrospective-settlement.test.ts": 25_000,
  "src/__tests__/house-cut-worker.test.ts": 25_000,
  "src/__tests__/serialized-migrations.test.ts": 25_000,
  "src/__tests__/storage-payload-migration.test.ts": 20_000,
  "src/__tests__/serverless-runtime-foundations.test.ts": 20_000,
  "src/__tests__/aws-hardening-fargate-continuity.test.ts": 20_000,
};

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function validateIsolatedTestDatabaseBaseUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const databaseName = decodeURIComponent(url.pathname.slice(1));

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("TEST_DATABASE_URL must use PostgreSQL");
  }
  if (!["localhost", "127.0.0.1", "::1"].includes(hostname)) {
    throw new Error("PostgreSQL test shards only create databases on a loopback TEST_DATABASE_URL");
  }
  if (!/^[a-zA-Z0-9_]+_test$/.test(databaseName)) {
    throw new Error("TEST_DATABASE_URL must name a disposable database ending in _test");
  }
  for (const key of url.searchParams.keys()) {
    const normalized = key.toLowerCase();
    if (normalized === "database" || normalized === "dbname" || normalized === "host") {
      throw new Error(`TEST_DATABASE_URL must not override connection target via query parameter '${key}'`);
    }
  }

  return url;
}

export function isManagedTestDatabaseName(databaseName: string): boolean {
  return (
    MANAGED_TEMPLATE_DB_PATTERN.test(databaseName)
    || MANAGED_TEMPLATE_INIT_DB_PATTERN.test(databaseName)
    || MANAGED_SLOT_DB_PATTERN.test(databaseName)
    || MANAGED_DIRTY_DB_PATTERN.test(databaseName)
  );
}

export function isStaleManagedTestDatabase(
  databaseName: string,
  currentTemplateKey: string,
  isPidAlive: (pid: number) => boolean,
): boolean {
  if (!isManagedTestDatabaseName(databaseName)) return false;
  if (
    databaseName === `influence_test_tpl_${currentTemplateKey}`
    || databaseName.startsWith(`influence_test_slot_${currentTemplateKey}_`)
  ) {
    return false;
  }
  const initMatch = MANAGED_TEMPLATE_INIT_DB_PATTERN.exec(databaseName);
  if (initMatch && isPidAlive(Number(initMatch[1]))) {
    return false;
  }
  return true;
}

export function resolveDefaultShardCount(
  env: NodeJS.ProcessEnv = process.env,
  cpuCount: number = typeof availableParallelism === "function" ? availableParallelism() : 4,
): number {
  const envOverride = env.POSTGRES_TEST_SHARDS;
  if (envOverride !== undefined && envOverride.trim() !== "") {
    const parsed = Number(envOverride);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 32) {
      throw new Error("POSTGRES_TEST_SHARDS must be an integer between 1 and 32");
    }
    return parsed;
  }
  return Math.min(8, Math.max(4, Math.floor(cpuCount / 2)));
}

export function resolveEffectivePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const rawOverride = env.DB_POOL_MAX;
  if (rawOverride === undefined || rawOverride.trim() === "") {
    return MAX_SHARD_POOL_MAX;
  }
  const parsed = Number(rawOverride);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error("DB_POOL_MAX must be an integer between 1 and 100");
  }
  return Math.min(parsed, MAX_SHARD_POOL_MAX);
}

export function resolveClusterSlotBudget(params: {
  maxConnections: number;
  effectivePoolMax?: number;
  cpuCount?: number;
}): {
  reservedConnections: number;
  connectionsPerShard: number;
  connectionSlots: number;
  cpuSlots: number;
  maxClusterSlots: number;
} {
  const { maxConnections } = params;
  const effectivePoolMax = params.effectivePoolMax ?? MAX_SHARD_POOL_MAX;
  if (!Number.isInteger(maxConnections) || maxConnections < 1) {
    throw new Error(`Invalid PostgreSQL max_connections setting: ${maxConnections}`);
  }
  if (!Number.isInteger(effectivePoolMax) || effectivePoolMax < 1 || effectivePoolMax > MAX_SHARD_POOL_MAX) {
    throw new Error(`Effective shard pool size must be between 1 and ${MAX_SHARD_POOL_MAX}`);
  }
  // Budget using the fixed cluster-wide ceiling (MAX_SHARD_POOL_MAX + 2: pool,
  // process-lock connection, and 1 auxiliary client) so concurrent runners with
  // different DB_POOL_MAX overrides never overcommit max_connections.
  const connectionsPerShard = MAX_SHARD_POOL_MAX + 2;
  const reservedConnections = Math.min(24, Math.max(10, Math.floor(maxConnections * 0.16)));
  const availableConnections = maxConnections - reservedConnections;
  const connectionSlots = Math.floor(availableConnections / connectionsPerShard);
  if (connectionSlots < 1) {
    throw new Error(
      `PostgreSQL max_connections (${maxConnections}) is too small for shard pool budget `
      + `(requires at least ${reservedConnections + connectionsPerShard} connections for 1 isolated shard)`,
    );
  }
  const cpus = params.cpuCount ?? (typeof availableParallelism === "function" ? availableParallelism() : 4);
  // Cap cluster-wide CPU slots at 8 (50% of cores) so concurrent worktree runs
  // share CPU cleanly via advisory locks without saturating CPU-bound QuickJS/TS tests.
  const cpuSlots = Math.min(8, Math.max(4, Math.floor(cpus * 0.5)));
  return {
    reservedConnections,
    connectionsPerShard,
    connectionSlots,
    cpuSlots,
    maxClusterSlots: Math.min(connectionSlots, cpuSlots),
  };
}

export function parseRunnerArgs(args: string[]): { shard?: Shard; bunArgs: string[] } {
  let shard: Shard | undefined;
  const bunArgs: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--shard" || argument.startsWith("--shard=")) {
      if (shard) throw new Error("Pass --shard only once");
      const value = argument === "--shard" ? args[++index] : argument.slice("--shard=".length);
      if (!value) throw new Error("--shard requires a value in the form index/total");
      shard = parseShard(value);
      continue;
    }

    if (
      argument === "--max-concurrency"
      || argument.startsWith("--max-concurrency=")
      || argument === "--parallel"
      || argument === "--concurrent"
    ) {
      throw new Error("PostgreSQL tests must run serially inside each isolated database");
    }

    bunArgs.push(argument);
  }

  return { shard, bunArgs };
}

export function parseShard(value: string): Shard {
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) throw new Error("--shard must use the form index/total");

  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error("--shard index must be between 1 and its positive total");
  }
  return { index, total };
}

export function discoverApiTestFiles(apiRoot: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_DISCOVERY_DIRS.has(entry.name)) continue;
      const fullPath = join(dir, entry.name);
      const rel = relative(apiRoot, fullPath).split("\\").join("/");
      if (entry.isDirectory()) {
        // Match scripts/check-test-classification.ts: only packages/api/src/e2e/
        // belongs to the browser-coverage lane.
        if (rel === "src/e2e") continue;
        walk(fullPath);
      } else if (entry.isFile()) {
        if (
          API_BUN_TEST_FILE.test(rel)
          && !rel.includes("live-provider")
          && !rel.includes("external-smoke")
        ) {
          files.push(rel);
        }
      }
    }
  };
  walk(apiRoot);
  files.sort();
  return files;
}

export function hasExplicitPositionalArgs(bunArgs: string[]): boolean {
  for (let i = 0; i < bunArgs.length; i += 1) {
    const arg = bunArgs[i]!;
    if (arg === "--") return i + 1 < bunArgs.length;
    if (arg.startsWith("-")) {
      if (
        arg === "-t"
        || arg === "--test-name-pattern"
        || arg === "--timeout"
        || arg === "--rerun-each"
        || arg === "--preload"
        || arg === "--config"
      ) {
        i += 1;
      }
      continue;
    }
    return true;
  }
  return false;
}

export function buildBalancedShards(
  apiRoot: string,
  files: string[],
  shardCount: number,
  bunArgs: string[],
): ShardTask[] {
  const actualShards = Math.min(shardCount, Math.max(1, files.length));
  const weighted = files.map((file) => {
    const fileBytes = statSync(join(apiRoot, file)).size;
    const weight = HEAVY_FILE_WEIGHTS[file] ?? Math.max(500, Math.round(fileBytes / 8));
    return { file, weight };
  });
  weighted.sort((a, b) => b.weight - a.weight || (a.file < b.file ? -1 : 1));

  const buckets: Array<{ files: string[]; load: number }> = Array.from(
    { length: actualShards },
    () => ({ files: [], load: 0 }),
  );

  for (const item of weighted) {
    let lightest = buckets[0]!;
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i]!.load < lightest.load) {
        lightest = buckets[i]!;
      }
    }
    lightest.files.push(item.file);
    lightest.load += item.weight;
  }

  return buckets
    .filter((bucket) => bucket.files.length > 0)
    .map((bucket, index, list) => ({
      label: `${index + 1}/${list.length}`,
      bunArgs: [...bunArgs, ...bucket.files],
    }));
}
