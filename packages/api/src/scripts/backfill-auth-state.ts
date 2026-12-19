import { closeDB, createDB, resolveDatabaseUrl, waitForDatabaseReady } from "../db/index.js";
import { isAwsDbSecretConfigured } from "../lib/aws-db-credentials.js";
import { isCloudAuthStateActive } from "../lib/aws-dynamodb-auth-state.js";
import { loadSsmEnvironmentIfConfigured } from "../lib/ssm-env-bootstrap.js";
import { backfillCloudAuthStateFromDb } from "../services/auth-state-sync.js";

async function main() {
  await loadSsmEnvironmentIfConfigured();
  if (!isCloudAuthStateActive()) {
    console.info(JSON.stringify({ ok: true, skipped: true, reason: "HOUSE_AUTH_STATE_TABLE not configured" }));
    return;
  }

  const reconcile = process.argv.includes("--reconcile");
  const useDynamicSecret = isAwsDbSecretConfigured();
  const databaseUrl = useDynamicSecret ? undefined : await resolveDatabaseUrl();
  const db = createDB(databaseUrl);
  try {
    await waitForDatabaseReady(db);
    const summary = await backfillCloudAuthStateFromDb(db, { reconcile });
    console.info(JSON.stringify({ ok: true, reconcile, ...summary }));
  } finally {
    await closeDB(databaseUrl);
  }
}

if (import.meta.main) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error("[backfill-auth-state] Failed:", error);
      process.exit(1);
    });
}
