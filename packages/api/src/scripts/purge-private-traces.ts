import {
  closeDB,
  createDB,
  resolveDatabaseUrl,
  waitForDatabaseReady,
} from "../db/index.js";
import { isAwsDbSecretConfigured } from "../lib/aws-db-credentials.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import {
  DEFAULT_PURGE_BATCH_LIMIT,
  MAX_PURGE_BATCH_LIMIT,
  purgeEligiblePrivateTraces,
  type PurgePrivateTraceFailure,
} from "../services/private-trace-purge.js";
import type { PrivateTraceDeleteStorageAdapter } from "../services/private-trace-storage.js";

const DEFAULT_DRAIN_MAX_BATCHES = 100;
const MAX_DRAIN_BATCHES = 1000;
const BYTES_PER_MIB = 1024 * 1024;

export interface PurgePrivateTracesCliArgs {
  dryRun: boolean;
  drain: boolean;
  retentionDays?: number;
  limit?: number;
  maxBatches?: number;
  gameId?: string;
  purpose?: string;
}

export interface PurgePrivateTracesCliDependencies {
  loadSsmEnvironment?: typeof loadSsmEnvironmentIfConfigured;
  isAwsDbSecretConfiguredFn?: typeof isAwsDbSecretConfigured;
  resolveDatabaseUrlFn?: (connectionString?: string) => string | Promise<string>;
  createDBFn?: typeof createDB;
  waitForDatabaseReadyFn?: typeof waitForDatabaseReady;
  closeDBFn?: typeof closeDB;
  storage?: PrivateTraceDeleteStorageAdapter;
  now?: () => Date;
}

export interface PurgePrivateTracesCliSummary {
  ok: boolean;
  dryRun: boolean;
  drain: boolean;
  retentionDays?: number;
  evaluatedAt?: string;
  batchesRun: number;
  eligibleCount: number;
  eligibleByteLength: number;
  eligibleMiB: number;
  totalEligibleCount?: number;
  totalEligibleByteLength?: number;
  totalEligibleMiB?: number;
  purgedCount: number;
  purgedByteLength: number;
  purgedMiB: number;
  alreadyPurgedCount: number;
  skippedCount: number;
  failedCount: number;
  remainingLikely: boolean;
  failed: PurgePrivateTraceFailure[];
  error?: string;
}

function roundMiB(bytes: number): number {
  return Math.round((bytes / BYTES_PER_MIB) * 100) / 100;
}

function parsePositiveInt(flag: string, value: string | undefined): number {
  if (!value || !/^\d+$/.test(value)) {
    throw new Error(`${flag} requires a positive integer`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return parsed;
}

export function parsePurgePrivateTracesArgs(
  argv: readonly string[],
): PurgePrivateTracesCliArgs {
  let dryRun = false;
  let drain = false;
  let retentionDays: number | undefined;
  let limit: number | undefined;
  let maxBatches: number | undefined;
  let gameId: string | undefined;
  let purpose: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--drain") {
      drain = true;
    } else if (arg === "--retention-days") {
      retentionDays = parsePositiveInt("--retention-days", argv[++i]);
    } else if (arg === "--limit") {
      limit = parsePositiveInt("--limit", argv[++i]);
    } else if (arg === "--max-batches") {
      maxBatches = parsePositiveInt("--max-batches", argv[++i]);
    } else if (arg === "--game-id") {
      const value = argv[++i];
      if (!value) throw new Error("--game-id requires a value");
      gameId = value;
    } else if (arg === "--purpose") {
      const value = argv[++i];
      if (!value) throw new Error("--purpose requires a value");
      purpose = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { dryRun, drain, retentionDays, limit, maxBatches, gameId, purpose };
}

export async function runPurgePrivateTracesCli(
  argv: readonly string[],
  deps: PurgePrivateTracesCliDependencies = {},
): Promise<PurgePrivateTracesCliSummary> {
  const args = parsePurgePrivateTracesArgs(argv);
  const loadSsm = deps.loadSsmEnvironment ?? loadSsmEnvironmentIfConfigured;
  const isSecretConfigured = deps.isAwsDbSecretConfiguredFn ?? isAwsDbSecretConfigured;
  const resolveUrl = deps.resolveDatabaseUrlFn ?? resolveDatabaseUrl;
  const createDb = deps.createDBFn ?? createDB;
  const waitReady = deps.waitForDatabaseReadyFn ?? waitForDatabaseReady;
  const close = deps.closeDBFn ?? closeDB;

  await loadSsm();
  const useDynamicSecret = deps.resolveDatabaseUrlFn === undefined && isSecretConfigured();
  const databaseUrl = useDynamicSecret ? undefined : await resolveUrl();
  const db = createDb(databaseUrl);

  try {
    await waitReady(db);

    const batchLimit = Math.min(
      MAX_PURGE_BATCH_LIMIT,
      args.limit ?? (args.drain ? MAX_PURGE_BATCH_LIMIT : DEFAULT_PURGE_BATCH_LIMIT),
    );
    const maxBatches = args.dryRun
      ? 1
      : Math.min(
          MAX_DRAIN_BATCHES,
          args.maxBatches ?? (args.drain ? DEFAULT_DRAIN_MAX_BATCHES : 1),
        );
    const purpose = args.purpose ?? "cli_private_trace_retention_purge";

    let batchesRun = 0;
    let eligibleCount = 0;
    let eligibleByteLength = 0;
    let totalEligibleCount: number | undefined;
    let totalEligibleByteLength: number | undefined;
    let purgedCount = 0;
    let purgedByteLength = 0;
    let alreadyPurgedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let retentionDays: number | undefined = args.retentionDays;
    let evaluatedAt: string | undefined;
    let remainingLikely = false;
    const failed: PurgePrivateTraceFailure[] = [];
    const failedManifestIds = new Set<string>();

    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
      const result = await purgeEligiblePrivateTraces(db, {
        accessor: { roles: ["producer"] },
        dryRun: args.dryRun,
        retentionDays: args.retentionDays,
        limit: batchLimit,
        gameId: args.gameId,
        purpose,
        ...(failedManifestIds.size > 0
          ? { excludeManifestIds: Array.from(failedManifestIds) }
          : {}),
        ...(deps.storage ? { storage: deps.storage } : {}),
        ...(deps.now ? { now: deps.now() } : {}),
      });

      if (!result.ok) {
        return {
          ok: false,
          dryRun: args.dryRun,
          drain: args.drain,
          batchesRun,
          eligibleCount,
          eligibleByteLength,
          eligibleMiB: roundMiB(eligibleByteLength),
          purgedCount,
          purgedByteLength,
          purgedMiB: roundMiB(purgedByteLength),
          alreadyPurgedCount,
          skippedCount,
          failedCount,
          remainingLikely: false,
          failed,
          error: result.error,
        };
      }

      batchesRun += 1;
      retentionDays = result.retentionDays;
      evaluatedAt = result.evaluatedAt;
      eligibleCount += result.eligibleCount;
      eligibleByteLength += result.eligibleByteLength;
      if (result.totalEligibleCount !== undefined) {
        totalEligibleCount = result.totalEligibleCount;
      }
      if (result.totalEligibleByteLength !== undefined) {
        totalEligibleByteLength = result.totalEligibleByteLength;
      }
      purgedCount += result.purgedCount;
      purgedByteLength += result.purgedByteLength;
      alreadyPurgedCount += result.alreadyPurgedCount;
      skippedCount += result.skippedCount;
      failedCount += result.failedCount;
      failed.push(...result.failed);
      for (const failure of result.failed) {
        failedManifestIds.add(failure.manifestId);
      }

      if (args.dryRun) {
        remainingLikely =
          (result.totalEligibleCount ?? result.eligibleCount) > result.eligibleCount;
        break;
      }

      if (result.eligibleCount === 0) {
        remainingLikely = false;
        break;
      }

      if (result.purgedCount === 0 && result.failedCount > 0) {
        // Fail fast on persistent storage/permission errors instead of looping.
        remainingLikely = true;
        break;
      }

      if (result.eligibleCount < batchLimit) {
        remainingLikely = false;
        break;
      }

      remainingLikely = batchIndex + 1 >= maxBatches;
    }

    return {
      ok: failedCount === 0,
      dryRun: args.dryRun,
      drain: args.drain,
      retentionDays,
      evaluatedAt,
      batchesRun,
      eligibleCount,
      eligibleByteLength,
      eligibleMiB: roundMiB(eligibleByteLength),
      ...(totalEligibleCount !== undefined ? { totalEligibleCount } : {}),
      ...(totalEligibleByteLength !== undefined
        ? {
            totalEligibleByteLength,
            totalEligibleMiB: roundMiB(totalEligibleByteLength),
          }
        : {}),
      purgedCount,
      purgedByteLength,
      purgedMiB: roundMiB(purgedByteLength),
      alreadyPurgedCount,
      skippedCount,
      failedCount,
      remainingLikely,
      failed,
    };
  } finally {
    await close(databaseUrl);
  }
}

if (import.meta.main) {
  runPurgePrivateTracesCli(process.argv.slice(2))
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      if (!summary.ok || summary.failedCount > 0) {
        process.exitCode = 1;
      }
    })
    .catch((error) => {
      console.error("[purge-private-traces] Failed to purge private traces", error);
      process.exitCode = 1;
    });
}
