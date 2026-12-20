import { closeDB, createDB, resolveDatabaseUrl, waitForDatabaseReady } from "../db/index.js";
import { calculateMigrationSet, runMigrations } from "../db/migrate.js";
import {
  checkPublicBrowseIndexes,
  ensurePublicBrowseIndexes,
} from "../db/public-browse-indexes.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { isAwsDbSecretConfigured } from "../lib/aws-db-credentials.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import { ensureCloudAuthStateSeeded } from "../services/auth-state-sync.js";

export interface DeployMigrateDependencies {
  loadSsmEnvironment?: typeof loadSsmEnvironmentIfConfigured;
  isAwsDbSecretConfiguredFn?: typeof isAwsDbSecretConfigured;
  resolveDatabaseUrlFn?: (connectionString?: string) => string | Promise<string>;
  createDBFn?: typeof createDB;
  waitForDatabaseReadyFn?: typeof waitForDatabaseReady;
  runMigrationsFn?: typeof runMigrations;
  ensurePublicBrowseIndexesFn?: typeof ensurePublicBrowseIndexes;
  checkPublicBrowseIndexesFn?: typeof checkPublicBrowseIndexes;
  seedRBACFn?: typeof seedRBAC;
  ensureCloudAuthStateSeededFn?: typeof ensureCloudAuthStateSeeded;
  calculateMigrationSetFn?: typeof calculateMigrationSet;
  closeDBFn?: typeof closeDB;
}

export async function runDeployMigrations(
  deps: DeployMigrateDependencies = {},
): Promise<{ migrationSet: string }> {
  const loadSsm = deps.loadSsmEnvironment ?? loadSsmEnvironmentIfConfigured;
  const isSecretConfigured = deps.isAwsDbSecretConfiguredFn ?? isAwsDbSecretConfigured;
  const resolveUrl = deps.resolveDatabaseUrlFn ?? resolveDatabaseUrl;
  const createDb = deps.createDBFn ?? createDB;
  const waitReady = deps.waitForDatabaseReadyFn ?? waitForDatabaseReady;
  const migrate = deps.runMigrationsFn ?? runMigrations;
  const ensureIndexes = deps.ensurePublicBrowseIndexesFn ?? ensurePublicBrowseIndexes;
  const checkIndexes = deps.checkPublicBrowseIndexesFn ?? checkPublicBrowseIndexes;
  const seed = deps.seedRBACFn ?? seedRBAC;
  const seedCloudAuthState = deps.ensureCloudAuthStateSeededFn ?? ensureCloudAuthStateSeeded;
  const calcSet = deps.calculateMigrationSetFn ?? calculateMigrationSet;
  const close = deps.closeDBFn ?? closeDB;

  await loadSsm();
  // When using AWS Secrets Manager (and no explicit resolver override was supplied),
  // pass `undefined` so `createDB`, `runMigrations`, and index builders all resolve
  // live credentials lazily with automatic `28P01` refresh + retry.
  const useDynamicSecret = deps.resolveDatabaseUrlFn === undefined && isSecretConfigured();
  const databaseUrl = useDynamicSecret ? undefined : await resolveUrl();
  const db = createDb(databaseUrl);
  try {
    await waitReady(db);
    await migrate(databaseUrl);
    await ensureIndexes(databaseUrl);
    await checkIndexes(databaseUrl);
    await seed(db);
    await seedCloudAuthState(db);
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
