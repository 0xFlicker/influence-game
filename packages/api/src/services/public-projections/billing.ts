import { and, eq, asc } from "drizzle-orm";
import type { StripeMode } from "../../db/billing-schema.js";
import { schema, type DrizzleDB } from "../../db/index.js";
import { jsonProjection, type ProjectionStoreReadOptions, type ProjectionReadResult } from "./contracts.js";
import { GAME_PROJECTION_KEYS } from "./keys.js";
import { withSnapshotProjectionLock } from "./locks.js";
import { type PublicProjectionStore } from "./store/contract.js";
import { tryStoreGetJson, tryStorePutJson } from "./store/json.js";

// ---------------------------------------------------------------------------
// Public Billing Catalog Projection (`billing/catalog-<mode>.json`)
// ---------------------------------------------------------------------------

export type PublicBillingCatalogItem = typeof schema.billingCatalogItems.$inferSelect;

export interface PublicBillingCatalogSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  stripeMode: StripeMode;
  items: PublicBillingCatalogItem[];
}

function isPublicBillingCatalogItem(
  value: unknown,
  expectedMode: StripeMode,
): value is PublicBillingCatalogItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string"
    && typeof r.catalogKey === "string"
    && r.stripeMode === expectedMode
    && (r.kind === "subscription" || r.kind === "credit_pack")
    && (r.planId === null || typeof r.planId === "string")
    && typeof r.name === "string"
    && typeof r.description === "string"
    && typeof r.stripeProductId === "string"
    && typeof r.stripePriceId === "string"
    && typeof r.unitAmountCents === "number"
    && Number.isFinite(r.unitAmountCents)
    && typeof r.currency === "string"
    && typeof r.creditsGranted === "number"
    && Number.isFinite(r.creditsGranted)
    && typeof r.rolloverCapMultiplier === "number"
    && Number.isFinite(r.rolloverCapMultiplier)
    && r.activeForCheckout === true
    && typeof r.sortOrder === "number"
    && Number.isFinite(r.sortOrder)
  );
}

function isPublicBillingCatalogSnapshot(expectedMode: StripeMode) {
  return (value: unknown): value is PublicBillingCatalogSnapshot => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const r = value as Record<string, unknown>;
    return (
      r.schemaVersion === 1
      && typeof r.generatedAt === "string"
      && r.stripeMode === expectedMode
      && Array.isArray(r.items)
      && r.items.every((item) => isPublicBillingCatalogItem(item, expectedMode))
    );
  };
}

export async function buildPublicBillingCatalogSnapshot(
  db: Pick<DrizzleDB, "select">,
  mode: StripeMode,
  now = new Date(),
): Promise<PublicBillingCatalogSnapshot> {
  const items = await db
    .select()
    .from(schema.billingCatalogItems)
    .where(
      and(
        eq(schema.billingCatalogItems.stripeMode, mode),
        eq(schema.billingCatalogItems.activeForCheckout, true),
      ),
    )
    .orderBy(asc(schema.billingCatalogItems.sortOrder));
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    stripeMode: mode,
    items,
  };
}

export async function refreshPublicBillingCatalogSnapshot(
  db: DrizzleDB,
  store: PublicProjectionStore,
  mode: StripeMode,
  now = new Date(),
): Promise<string[]> {
  if (store.backend === "disabled") return [];
  const key = GAME_PROJECTION_KEYS.billingCatalog(mode);
  await withSnapshotProjectionLock(db, `billing-catalog:${mode}`, async (tx) => {
    const snapshot = await buildPublicBillingCatalogSnapshot(
      tx,
      mode,
      now,
    );
    await store.put(key, JSON.stringify(snapshot));
  });
  return [key];
}

export async function readPublicBillingCatalogSnapshot(
  db: DrizzleDB,
  mode: StripeMode,
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicBillingCatalogItem[]>> {
  const { store } = options;
  const key = GAME_PROJECTION_KEYS.billingCatalog(mode);
  if (store.backend !== "disabled") {
    const cached = await tryStoreGetJson(store, key, isPublicBillingCatalogSnapshot(mode));
    if (cached) {
      return jsonProjection(cached.items, { source: "hit", dbState: "bypassed", cacheablePublic: true });
    }
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const now = options.now?.() ?? new Date();
  const snapshot = store.backend !== "disabled"
    ? await withSnapshotProjectionLock(db, `billing-catalog:${mode}`, async (tx) => {
        const built = await buildPublicBillingCatalogSnapshot(
          tx,
          mode,
          now,
        );
        await tryStorePutJson(store, key, built);
        return built;
      })
    : await buildPublicBillingCatalogSnapshot(db, mode, now);
  return jsonProjection(snapshot.items, { source: "miss", dbState, cacheablePublic: store.backend !== "disabled" });
}
