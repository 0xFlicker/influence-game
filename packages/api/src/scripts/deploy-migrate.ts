import { closeDB, createDB, resolveDatabaseUrl, waitForDatabaseReady } from "../db/index.js";
import { calculateMigrationSet, runMigrations } from "../db/migrate.js";
import {
  checkPublicBrowseIndexes,
  ensurePublicBrowseIndexes,
} from "../db/public-browse-indexes.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";

export interface DeployMigrateDependencies {
  loadSsmEnvironment?: typeof loadSsmEnvironmentIfConfigured;
  resolveDatabaseUrlFn?: typeof resolveDatabaseUrl;
  createDBFn?: typeof createDB;
  waitForDatabaseReadyFn?: typeof waitForDatabaseReady;
  runMigrationsFn?: typeof runMigrations;
  ensurePublicBrowseIndexesFn?: typeof ensurePublicBrowseIndexes;
  checkPublicBrowseIndexesFn?: typeof checkPublicBrowseIndexes;
  seedRBACFn?: typeof seedRBAC;
  calculateMigrationSetFn?: typeof calculateMigrationSet;
  closeDBFn?: typeof closeDB;
}

export async function runDeployMigrations(
  deps: DeployMigrateDependencies = {},
): Promise<{ migrationSet: string }> {
  const loadSsm = deps.loadSsmEnvironment ?? loadSsmEnvironmentIfConfigured;
  const resolveUrl = deps.resolveDatabaseUrlFn ?? resolveDatabaseUrl;
  const createDb = deps.createDBFn ?? createDB;
  const waitReady = deps.waitForDatabaseReadyFn ?? waitForDatabaseReady;
  const migrate = deps.runMigrationsFn ?? runMigrations;
  const ensureIndexes = deps.ensurePublicBrowseIndexesFn ?? ensurePublicBrowseIndexes;
  const checkIndexes = deps.checkPublicBrowseIndexesFn ?? checkPublicBrowseIndexes;
  const seed = deps.seedRBACFn ?? seedRBAC;
  const calcSet = deps.calculateMigrationSetFn ?? calculateMigrationSet;
  const close = deps.closeDBFn ?? closeDB;

  await loadSsm();
  const databaseUrl = resolveUrl();
  const db = createDb(databaseUrl);
  try {
    await waitReady(db);
    await migrate(databaseUrl);
    await ensureIndexes(databaseUrl);
    await checkIndexes(databaseUrl);
    await seed(db);
    return { migrationSet: calcSet() };
  } finally {
    await close(databaseUrl);
  }
}

if (import.meta.main) {
  runDeployMigrations()
    .then((result) => {
      console.info(JSON.stringify({ ok: true, migrationSet: result.migrationSet }));
      process.exit(0);
    })
    .catch((error) => {
      console.error("[deploy-migrate] Failed to apply database migrations and RBAC seed", error);
      process.exit(1);
    });
}
