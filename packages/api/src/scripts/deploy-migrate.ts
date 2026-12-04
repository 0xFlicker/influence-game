import { closeDB, createDB, resolveDatabaseUrl, waitForDatabaseReady } from "../db/index.js";
import { calculateMigrationSet, runMigrations } from "../db/migrate.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";

export async function runDeployMigrations(): Promise<{ migrationSet: string }> {
  await loadSsmEnvironmentIfConfigured();
  const databaseUrl = resolveDatabaseUrl();
  const db = createDB(databaseUrl);
  try {
    await waitForDatabaseReady(db);
    await runMigrations(databaseUrl);
    await seedRBAC(db);
    return { migrationSet: calculateMigrationSet() };
  } finally {
    await closeDB(databaseUrl);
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
