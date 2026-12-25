/**
 * Sync `billing_catalog_items` for the current environment (`test` or `live`)
 * from Stripe Products tagged with `metadata.app = "the-house"`.
 *
 * Usage:
 *   doppler run --project social-strategy-agent --config dev -- bun run billing:sync-catalog
 *   doppler run --project social-strategy-agent --config stg -- bun run billing:sync-catalog
 *   doppler run --project social-strategy-agent --config prd -- bun run billing:sync-catalog
 */
import { createDB } from "../db/index.js";
import { runMigrations } from "../db/migrate.js";
import { isAwsDbSecretConfigured } from "../lib/aws-db-credentials.js";
import { flushPendingCloudDispatches } from "../services/cloud-job-dispatcher.js";
import { flushPendingPublicProjectionRefreshes } from "../services/public-read-projections.js";
import {
  createStripeBillingClient,
  resolveStripeRuntimeConfig,
  syncBillingCatalogFromStripe,
} from "../services/stripe-billing.js";

const config = resolveStripeRuntimeConfig();
if (!config.secretKey) {
  console.error(
    "[billing:sync-catalog] STRIPE_SECRET_KEY is not set. Run via Doppler (dev/stg/prd).",
  );
  process.exit(1);
}

const databaseUrl = isAwsDbSecretConfigured() ? undefined : process.env.DATABASE_URL;
await runMigrations(databaseUrl);
const db = createDB(databaseUrl);
const client = createStripeBillingClient(config.secretKey);

const result = await syncBillingCatalogFromStripe(db, client, config.mode);
await flushPendingPublicProjectionRefreshes();
await flushPendingCloudDispatches();
console.log(
  JSON.stringify(
    {
      stripeMode: result.stripeMode,
      syncedCount: result.syncedCount,
      deactivatedCount: result.deactivatedCount,
      skippedProducts: result.skippedProducts,
      activeItems: result.items.map((item) => ({
        catalogKey: item.catalogKey,
        kind: item.kind,
        stripeProductId: item.stripeProductId,
        stripePriceId: item.stripePriceId,
        unitAmountCents: item.unitAmountCents,
        creditsGranted: item.creditsGranted,
      })),
    },
    null,
    2,
  ),
);
process.exit(0);
