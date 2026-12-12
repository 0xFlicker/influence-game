import { closeDB, createDB } from "../db/index.js";
import { purgeEligiblePrivateTraces } from "../services/private-trace-purge.js";

function parseArgs(argv: readonly string[]): {
  dryRun: boolean;
  retentionDays?: number;
  limit?: number;
  gameId?: string;
  purpose?: string;
} {
  let dryRun = false;
  let retentionDays: number | undefined;
  let limit: number | undefined;
  let gameId: string | undefined;
  let purpose: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--retention-days") {
      const value = argv[++i];
      if (!value || !/^\d+$/.test(value)) {
        throw new Error("--retention-days requires a positive integer");
      }
      retentionDays = Number.parseInt(value, 10);
    } else if (arg === "--limit") {
      const value = argv[++i];
      if (!value || !/^\d+$/.test(value)) {
        throw new Error("--limit requires a positive integer");
      }
      limit = Number.parseInt(value, 10);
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

  return { dryRun, retentionDays, limit, gameId, purpose };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const db = createDB();
  try {
    const result = await purgeEligiblePrivateTraces(db, {
      accessor: { roles: ["producer"] },
      dryRun: args.dryRun,
      retentionDays: args.retentionDays,
      limit: args.limit,
      gameId: args.gameId,
      purpose: args.purpose ?? "cli_private_trace_retention_purge",
    });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok || result.failedCount > 0) {
      process.exitCode = 1;
    }
  } finally {
    await closeDB();
  }
}

await main();
