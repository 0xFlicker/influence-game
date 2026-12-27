import type { StripeMode } from "../../../db/billing-schema.js";
import { buildPublicSignupBucketSnapshot, buildPublicInviteRequiredSnapshot } from "../admission.js";
import { refreshPublicBillingCatalogSnapshot } from "../billing.js";
import { PROJECTION_KEYS } from "../keys.js";
import { withSnapshotProjectionLock } from "../locks.js";
import { buildPublicAwardDefinitionsSnapshot } from "../rankings.js";
import type { RefreshContext, TransitionOf } from "./context.js";

export async function refreshAwards(ctx: RefreshContext): Promise<void> {
  const { db, now, put } = ctx;
  const defs = await buildPublicAwardDefinitionsSnapshot(db, now);
  await put(PROJECTION_KEYS.awardDefinitions, defs);
}

export async function refreshBilling(
  ctx: RefreshContext,
  transition: TransitionOf<"billing_catalog_changed">,
): Promise<void> {
  const { db, store, now, updatedKeys } = ctx;
  const modes: readonly StripeMode[] = transition.stripeMode
    ? [transition.stripeMode]
    : ["test", "live"];
  const refreshed = await Promise.all(
    modes.map((mode) => refreshPublicBillingCatalogSnapshot(db, store, mode, now)),
  );
  updatedKeys.push(...refreshed.flat());
}

export async function refreshAuth(ctx: RefreshContext): Promise<void> {
  const { db, now, put } = ctx;
  await Promise.all([
    withSnapshotProjectionLock(db, "auth-signup-bucket", async (tx) => {
      const bucketSnap = await buildPublicSignupBucketSnapshot(tx, now);
      await put(PROJECTION_KEYS.authSignupBucket, bucketSnap);
    }),
    withSnapshotProjectionLock(db, "auth-invite-required", async (tx) => {
      const inviteSnap = await buildPublicInviteRequiredSnapshot(tx, now);
      await put(PROJECTION_KEYS.authInviteRequired, inviteSnap);
    }),
  ]);
}
