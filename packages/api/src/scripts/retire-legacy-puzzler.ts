import { closeDB, createDB, resolveDatabaseUrl, waitForDatabaseReady } from "../db/index.js";
import { isAwsDbSecretConfigured } from "../lib/aws-db-credentials.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import {
  LegacyPuzzlerRetireError,
  retireLegacyPuzzlerMatches,
  type LegacyPuzzlerRetireOptions,
  type LegacyPuzzlerRetireSummary,
} from "../services/puzzler/retire-legacy.js";

export interface RetireLegacyPuzzlerCliDependencies {
  loadSsmEnvironment?: typeof loadSsmEnvironmentIfConfigured;
  isAwsDbSecretConfiguredFn?: typeof isAwsDbSecretConfigured;
  resolveDatabaseUrlFn?: (connectionString?: string) => string | Promise<string>;
  createDBFn?: typeof createDB;
  waitForDatabaseReadyFn?: typeof waitForDatabaseReady;
  closeDBFn?: typeof closeDB;
}

export function parseRetireLegacyPuzzlerArgs(
  argv: readonly string[],
): LegacyPuzzlerRetireOptions {
  let apply = false;
  let dryRun = false;
  let allLegacyPuzzler = false;
  let pruneEmptyCompetitions = false;
  let createdBefore: string | undefined;
  let expectedGames: number | undefined;
  let expectedInventoryDigest: string | undefined;
  const gameIds: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--apply") {
      apply = true;
    } else if (arg === "--all-legacy-puzzler") {
      allLegacyPuzzler = true;
    } else if (arg === "--prune-empty-competitions") {
      pruneEmptyCompetitions = true;
    } else if (arg === "--game-id") {
      const value = argv[++i]?.trim();
      if (!value) throw new LegacyPuzzlerRetireError("--game-id requires a value");
      gameIds.push(value);
    } else if (arg.startsWith("--game-id=")) {
      const value = arg.slice("--game-id=".length).trim();
      if (!value) throw new LegacyPuzzlerRetireError("--game-id requires a value");
      gameIds.push(value);
    } else if (arg === "--created-before") {
      const value = argv[++i]?.trim();
      if (!value) throw new LegacyPuzzlerRetireError("--created-before requires an ISO-8601 timestamp");
      createdBefore = value;
    } else if (arg.startsWith("--created-before=")) {
      const value = arg.slice("--created-before=".length).trim();
      if (!value) throw new LegacyPuzzlerRetireError("--created-before requires an ISO-8601 timestamp");
      createdBefore = value;
    } else if (arg === "--expected-games") {
      const raw = argv[++i]?.trim();
      if (!raw || !/^\d+$/.test(raw)) {
        throw new LegacyPuzzlerRetireError("--expected-games requires a non-negative integer");
      }
      expectedGames = Number.parseInt(raw, 10);
    } else if (arg.startsWith("--expected-games=")) {
      const raw = arg.slice("--expected-games=".length).trim();
      if (!raw || !/^\d+$/.test(raw)) {
        throw new LegacyPuzzlerRetireError("--expected-games requires a non-negative integer");
      }
      expectedGames = Number.parseInt(raw, 10);
    } else if (arg === "--expected-inventory-digest") {
      const value = argv[++i]?.trim();
      if (!value) throw new LegacyPuzzlerRetireError("--expected-inventory-digest requires a sha256 digest");
      expectedInventoryDigest = value;
    } else if (arg.startsWith("--expected-inventory-digest=")) {
      const value = arg.slice("--expected-inventory-digest=".length).trim();
      if (!value) throw new LegacyPuzzlerRetireError("--expected-inventory-digest requires a sha256 digest");
      expectedInventoryDigest = value;
    } else {
      throw new LegacyPuzzlerRetireError(`Unknown argument: ${arg}`);
    }
  }

  if (apply && dryRun) {
    throw new LegacyPuzzlerRetireError("Cannot combine --apply and --dry-run");
  }

  return {
    apply,
    gameIds: gameIds.length > 0 ? gameIds : undefined,
    createdBefore,
    allLegacyPuzzler,
    pruneEmptyCompetitions,
    expectedGames,
    expectedInventoryDigest,
  };
}

export async function runRetireLegacyPuzzlerCli(
  argv: readonly string[],
  deps: RetireLegacyPuzzlerCliDependencies = {},
): Promise<LegacyPuzzlerRetireSummary> {
  const options = parseRetireLegacyPuzzlerArgs(argv);
  const loadSsm = deps.loadSsmEnvironment ?? loadSsmEnvironmentIfConfigured;
  const isAwsSecret = deps.isAwsDbSecretConfiguredFn ?? isAwsDbSecretConfigured;
  const resolveUrl = deps.resolveDatabaseUrlFn ?? resolveDatabaseUrl;
  const makeDb = deps.createDBFn ?? createDB;
  const waitReady = deps.waitForDatabaseReadyFn ?? waitForDatabaseReady;
  const close = deps.closeDBFn ?? closeDB;

  await loadSsm();
  const connectionString = isAwsSecret() ? await resolveUrl() : undefined;
  const db = makeDb(connectionString);
  try {
    await waitReady(db);
    return await retireLegacyPuzzlerMatches(db, options);
  } finally {
    await close().catch(() => {});
  }
}

if (import.meta.main) {
  runRetireLegacyPuzzlerCli(process.argv.slice(2))
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      process.exit(0);
    })
    .catch((error) => {
      console.error(
        JSON.stringify({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      process.exit(1);
    });
}
