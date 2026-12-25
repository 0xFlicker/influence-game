import { createHash, randomUUID } from "node:crypto";
import Stripe from "stripe";
import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { userHasRole } from "../db/rbac.js";
import type {
  BillingCatalogKind,
  BillingCheckoutRequestParams,
  BillingCheckoutStatus,
  StripeMode,
} from "../db/billing-schema.js";
import {
  expireMonthlyAllowanceOnCancellation,
  grantPurchasedCredits,
  grantSubscriptionMonthlyCredits,
  readHouseCreditWallet,
  reconcileRefundedPackCredits,
} from "./house-credits.js";
import { enqueueStripeSubscriptionCancellationInTransaction } from "./account-billing-lifecycle.js";
import { fireAndForgetAsyncJob } from "./cloud-job-dispatcher.js";
import { syncUserOwnerLearningBestEffort } from "./shell-state-sync.js";
import {
  refreshPublicProjectionsBestEffort,
  type PublicProjectionStore,
} from "./public-read-projections.js";

export const STRIPE_API_VERSION = "2026-11-18.endive" as const;
export const STRIPE_INTEGRATION_IDENTIFIER = "hosted_web_0001" as const;

export class BillingError extends Error {
  readonly code: string;
  readonly status: 400 | 401 | 403 | 404 | 409 | 500 | 503;

  constructor(
    code: string,
    message: string,
    status: 400 | 401 | 403 | 404 | 409 | 500 | 503 = 400,
  ) {
    super(message);
    this.name = "BillingError";
    this.code = code;
    this.status = status;
  }
}

export interface StripeRuntimeConfig {
  configured: boolean;
  webhookConfigured: boolean;
  secretKey: string | null;
  webhookSecret: string | null;
  mode: StripeMode;
}

export function resolveStripeRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
): StripeRuntimeConfig {
  const secretKey = env.STRIPE_SECRET_KEY?.trim() || null;
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() || null;
  const mode: StripeMode =
    secretKey?.startsWith("sk_live_") || secretKey?.startsWith("rk_live_")
      ? "live"
      : "test";
  return {
    configured: Boolean(secretKey),
    webhookConfigured: Boolean(secretKey && webhookSecret),
    secretKey,
    webhookSecret,
    mode,
  };
}

export interface StripeBillingClient {
  createCustomer(
    params: Stripe.CustomerCreateParams,
    options?: Stripe.RequestOptions,
  ): Promise<Stripe.Customer>;
  createCheckoutSession(
    params: Stripe.Checkout.SessionCreateParams,
    options?: Stripe.RequestOptions,
  ): Promise<Stripe.Checkout.Session>;
  retrieveCheckoutSession(sessionId: string): Promise<Stripe.Checkout.Session>;
  expireCheckoutSession(sessionId: string): Promise<Stripe.Checkout.Session>;
  createPortalSession(
    params: Stripe.BillingPortal.SessionCreateParams,
  ): Promise<Stripe.BillingPortal.Session>;
  retrieveSubscription(subscriptionId: string): Promise<Stripe.Subscription>;
  cancelSubscription(subscriptionId: string): Promise<Stripe.Subscription>;
  retrieveInvoice(invoiceId: string): Promise<Stripe.Invoice>;
  retrieveCharge(chargeId: string): Promise<Stripe.Charge>;
  listCheckoutSessionsByPaymentIntent(
    paymentIntentId: string,
  ): Promise<Stripe.Checkout.Session[]>;
  listActiveProductsWithPrices(): Promise<Stripe.Product[]>;
  constructWebhookEvent(
    rawBody: string,
    signature: string,
    webhookSecret: string,
  ): Promise<Stripe.Event>;
}

export function createStripeBillingClient(secretKey: string): StripeBillingClient {
  const stripe = new Stripe(secretKey, {
    apiVersion: STRIPE_API_VERSION,
  });

  return {
    createCustomer: (params, options) => stripe.customers.create(params, options),
    createCheckoutSession: (params, options) =>
      stripe.checkout.sessions.create(params, options),
    retrieveCheckoutSession: (sessionId) =>
      stripe.checkout.sessions.retrieve(sessionId),
    expireCheckoutSession: (sessionId) =>
      stripe.checkout.sessions.expire(sessionId),
    createPortalSession: (params) => stripe.billingPortal.sessions.create(params),
    retrieveSubscription: (subscriptionId) =>
      stripe.subscriptions.retrieve(subscriptionId),
    cancelSubscription: (subscriptionId) =>
      stripe.subscriptions.cancel(subscriptionId),
    retrieveInvoice: (invoiceId) => stripe.invoices.retrieve(invoiceId),
    retrieveCharge: (chargeId) => stripe.charges.retrieve(chargeId),
    listCheckoutSessionsByPaymentIntent: async (paymentIntentId) => {
      const page = await stripe.checkout.sessions.list({
        payment_intent: paymentIntentId,
        limit: 5,
      });
      return page.data;
    },
    listActiveProductsWithPrices: async () => {
      const products: Stripe.Product[] = [];
      let startingAfter: string | undefined;
      while (true) {
        const page = await stripe.products.list({
          active: true,
          limit: 100,
          expand: ["data.default_price"],
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        });
        products.push(...page.data);
        if (!page.has_more || page.data.length === 0) break;
        startingAfter = page.data[page.data.length - 1]!.id;
      }
      return products;
    },
    constructWebhookEvent: (rawBody, signature, webhookSecret) =>
      stripe.webhooks.constructEventAsync(rawBody, signature, webhookSecret),
  };
}

function stripeIdOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

function unixToIso(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000).toISOString();
}

function extractSubscriptionPeriod(sub: Stripe.Subscription): {
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  priceId: string | null;
  productId: string | null;
} {
  const firstItem = sub.items?.data?.[0];
  return {
    currentPeriodStart: unixToIso(firstItem?.current_period_start),
    currentPeriodEnd: unixToIso(firstItem?.current_period_end),
    priceId: firstItem?.price?.id ?? null,
    productId: stripeIdOf(firstItem?.price?.product),
  };
}

function extractInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const fromParent = stripeIdOf(invoice.parent?.subscription_details?.subscription);
  if (fromParent) return fromParent;
  for (const line of invoice.lines?.data ?? []) {
    const subId = stripeIdOf(line.parent?.subscription_item_details?.subscription);
    if (subId) return subId;
  }
  return null;
}

const ACTIVE_SUBSCRIPTION_STATUSES = ["active", "trialing"] as const;

export const FREE_AGENT_ROSTER_LIMIT = 2;
export const GAME_MASTER_AGENT_ROSTER_LIMIT = 10;

export interface AgentRosterQuota {
  activeCount: number;
  limit: number | null;
  remaining: number | null;
  canCreate: boolean;
  unlimited: boolean;
  planId: "free" | "game_master" | "operator";
  grandfatheredOverLimit: boolean;
}

type BillingDbExecutor =
  | DrizzleDB
  | Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export function isSubscriptionEntitled(status: string | null | undefined): boolean {
  return status === "active" || status === "trialing";
}

/**
 * Resolves a user's active agent roster quota for creating NEW agents.
 * - `admin` and `sysop` accounts are exempt (unlimited).
 * - Active Game Master Pass subscribers get up to 10 active agents.
 * - Free accounts get up to 2 active agents.
 * Existing accounts with more than `limit` agents are grandfathered: they can
 * continue viewing, editing, and playing all existing agents, but cannot create
 * a new agent until `activeCount < limit` or they upgrade.
 */
const UNRECOGNIZED_SUBSCRIPTION_PLAN_ID = "unrecognized" as const;

export const MAX_ADMIN_COMP_PASS_MONTHS = 36;
export const MAX_ADMIN_COMP_PASS_CREDITS = 1_000_000;
export const GAME_MASTER_DEFAULT_MONTHLY_CREDITS = 1900;

export interface SafeCompPassSummary {
  planId: string;
  months: number;
  creditsGranted: number;
  startsAt: string;
  expiresAt: string;
}

export interface AdminCompPassRecord extends SafeCompPassSummary {
  id: string;
  userId: string;
  grantedByUserId: string;
  reason: string;
  revokedAt: string | null;
  revokedByUserId: string | null;
  revokedReason: string | null;
  createdAt: string;
}

export function addCalendarMonthsUtc(base: Date, months: number): Date {
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth();
  const day = base.getUTCDate();
  const targetTotalMonths = year * 12 + month + months;
  const targetYear = Math.floor(targetTotalMonths / 12);
  const targetMonth = targetTotalMonths % 12;
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetYear, targetMonth + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      clampedDay,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds(),
    ),
  );
}

function normalizeCompTimestamp(raw: string): string {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : raw;
}

function mapSafeCompPass(
  row: typeof schema.billingCompPasses.$inferSelect,
): SafeCompPassSummary {
  return {
    planId: row.planId,
    months: row.months,
    creditsGranted: row.creditsGranted,
    startsAt: normalizeCompTimestamp(row.startsAt),
    expiresAt: normalizeCompTimestamp(row.expiresAt),
  };
}

function mapAdminCompPassRecord(
  row: typeof schema.billingCompPasses.$inferSelect,
): AdminCompPassRecord {
  return {
    id: row.id,
    userId: row.userId,
    planId: row.planId,
    months: row.months,
    creditsGranted: row.creditsGranted,
    startsAt: normalizeCompTimestamp(row.startsAt),
    expiresAt: normalizeCompTimestamp(row.expiresAt),
    grantedByUserId: row.grantedByUserId,
    reason: row.reason,
    revokedAt: row.revokedAt ? normalizeCompTimestamp(row.revokedAt) : null,
    revokedByUserId: row.revokedByUserId,
    revokedReason: row.revokedReason,
    createdAt: normalizeCompTimestamp(row.createdAt),
  };
}

export async function readActiveCompPass(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  nowIso: string = new Date().toISOString(),
): Promise<typeof schema.billingCompPasses.$inferSelect | null> {
  const [activeComp] = await db
    .select()
    .from(schema.billingCompPasses)
    .where(
      and(
        eq(schema.billingCompPasses.userId, userId),
        isNull(schema.billingCompPasses.revokedAt),
        gt(schema.billingCompPasses.expiresAt, nowIso),
      ),
    )
    .orderBy(desc(schema.billingCompPasses.expiresAt))
    .limit(1);

  return activeComp ?? null;
}

export async function readGameMasterPassStatus(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  mode: StripeMode = resolveStripeRuntimeConfig().mode,
  nowIso: string = new Date().toISOString(),
): Promise<{ active: boolean; compPassExpiresAtMs: number | null }> {
  const [[activeSub], activeComp] = await Promise.all([
    db
      .select({
        status: schema.billingSubscriptions.status,
        planId: schema.billingSubscriptions.planId,
      })
      .from(schema.billingSubscriptions)
      .where(
        and(
          eq(schema.billingSubscriptions.userId, userId),
          eq(schema.billingSubscriptions.stripeMode, mode),
          ne(schema.billingSubscriptions.planId, UNRECOGNIZED_SUBSCRIPTION_PLAN_ID),
          inArray(schema.billingSubscriptions.status, [
            ...ACTIVE_SUBSCRIPTION_STATUSES,
          ]),
        ),
      )
      .limit(1),
    readActiveCompPass(db, userId, nowIso),
  ]);

  if (
    activeSub?.planId !== UNRECOGNIZED_SUBSCRIPTION_PLAN_ID &&
    isSubscriptionEntitled(activeSub?.status)
  ) {
    return { active: true, compPassExpiresAtMs: null };
  }
  if (activeComp) {
    const expiresAtMs = Date.parse(normalizeCompTimestamp(activeComp.expiresAt));
    return {
      active: true,
      compPassExpiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : null,
    };
  }
  return { active: false, compPassExpiresAtMs: null };
}

export async function hasActiveGameMasterSubscription(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  mode: StripeMode = resolveStripeRuntimeConfig().mode,
): Promise<boolean> {
  const status = await readGameMasterPassStatus(db, userId, mode);
  return status.active;
}

export async function grantAdminCompPass(
  db: DrizzleDB,
  input: {
    actionId: string;
    userId: string;
    actorId: string;
    months: number;
    credits?: number;
    reason: string;
    now?: Date;
  },
): Promise<{
  applied: boolean;
  compPass: SafeCompPassSummary;
  adminCompPass: AdminCompPassRecord;
  wallet: {
    monthlyBalance: number;
    purchasedGrant: number;
    totalCredits: number;
    monthlyAllowanceCap: number;
  };
}> {
  const actionId = input.actionId.trim();
  const userId = input.userId.trim();
  const actorId = input.actorId.trim();
  const reason = input.reason.trim();
  const months = input.months;
  const credits = input.credits ?? 0;

  if (!actionId || actionId.length > 128) {
    throw new BillingError(
      "invalid_action_id",
      "A unique actionId (1-128 chars) is required for idempotent comp pass grants.",
      400,
    );
  }
  if (!userId) {
    throw new BillingError("invalid_user_id", "Target userId is required.", 400);
  }
  if (
    !Number.isSafeInteger(months) ||
    months < 1 ||
    months > MAX_ADMIN_COMP_PASS_MONTHS
  ) {
    throw new BillingError(
      "invalid_months",
      `Complimentary pass duration must be a whole number of months between 1 and ${MAX_ADMIN_COMP_PASS_MONTHS}.`,
      400,
    );
  }
  if (
    !Number.isSafeInteger(credits) ||
    credits < 0 ||
    credits > MAX_ADMIN_COMP_PASS_CREDITS
  ) {
    throw new BillingError(
      "invalid_credits",
      `Included credits must be a whole number between 0 and ${MAX_ADMIN_COMP_PASS_CREDITS.toLocaleString()}.`,
      400,
    );
  }
  if (!reason || reason.length > 500) {
    throw new BillingError(
      "invalid_reason",
      "An internal audit reason (1-500 chars) is required.",
      400,
    );
  }

  const compPassId = `comp-pass:${actionId}`;
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();

  return db.transaction(async (tx) => {
    // Lock target user with FOR NO KEY UPDATE so concurrent grants/revokes/bans for the same
    // recipient serialize cleanly while reciprocal admin grants never deadlock on actor FKs (F-006).
    const [targetUser] = await tx
      .select({
        id: schema.users.id,
        bannedAt: schema.users.bannedAt,
        deletedAt: schema.users.deletedAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for("no key update");

    if (!targetUser) {
      throw new BillingError("user_not_found", "Target user was not found.", 404);
    }

    const [existing] = await tx
      .select()
      .from(schema.billingCompPasses)
      .where(eq(schema.billingCompPasses.id, compPassId))
      .limit(1);

    if (existing) {
      if (
        existing.userId !== userId ||
        existing.months !== months ||
        existing.creditsGranted !== credits
      ) {
        throw new BillingError(
          "idempotency_conflict",
          "Comp pass actionId was reused with a different recipient, duration, or credit amount.",
          409,
        );
      }
      const wallet = await readHouseCreditWallet(tx, userId);
      return {
        applied: false,
        compPass: mapSafeCompPass(existing),
        adminCompPass: mapAdminCompPassRecord(existing),
        wallet: {
          monthlyBalance: wallet.monthlyBalance,
          purchasedGrant: wallet.purchasedGrant,
          totalCredits: wallet.totalCredits,
          monthlyAllowanceCap: wallet.monthlyAllowanceCap,
        },
      };
    }

    if (targetUser.bannedAt || targetUser.deletedAt) {
      throw new BillingError(
        "account_not_active",
        "Cannot grant a complimentary Game Master Pass to a banned or deleted account.",
        409,
      );
    }

    const activeComp = await readActiveCompPass(tx, userId, nowIso);
    const activeEndMs = activeComp ? Date.parse(activeComp.expiresAt) : NaN;
    const baseAnchor =
      Number.isFinite(activeEndMs) && activeEndMs > now.getTime()
        ? new Date(activeEndMs)
        : now;
    const expiresAtIso = addCalendarMonthsUtc(baseAnchor, months).toISOString();

    const [created] = await tx
      .insert(schema.billingCompPasses)
      .values({
        id: compPassId,
        userId,
        planId: "game_master",
        months,
        creditsGranted: credits,
        startsAt: nowIso,
        expiresAt: expiresAtIso,
        grantedByUserId: actorId,
        reason,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .onConflictDoNothing({ target: schema.billingCompPasses.id })
      .returning();

    if (!created) {
      // Cross-user concurrent reuse of the same actionId.
      throw new BillingError(
        "idempotency_conflict",
        "Comp pass actionId was already used by another request.",
        409,
      );
    }

    if (credits > 0) {
      await grantPurchasedCredits(tx, {
        ledgerId: `comp-pass-credits:${actionId}`,
        userId,
        credits,
        entryType: "admin_grant",
        referenceId: compPassId,
        // Keep internal operator audit reasons restricted to metadata; never expose them to recipients.
        description: "Complimentary Game Master Pass credits",
        metadata: { actorId, compPassId, months, reason },
      });
    }

    const wallet = await readHouseCreditWallet(tx, userId);
    await syncUserOwnerLearningBestEffort(tx, userId);
    return {
      applied: true,
      compPass: mapSafeCompPass(created),
      adminCompPass: mapAdminCompPassRecord(created),
      wallet: {
        monthlyBalance: wallet.monthlyBalance,
        purchasedGrant: wallet.purchasedGrant,
        totalCredits: wallet.totalCredits,
        monthlyAllowanceCap: wallet.monthlyAllowanceCap,
      },
    };
  });
}

export async function revokeAdminCompPass(
  db: DrizzleDB,
  input: {
    userId: string;
    actorId: string;
    expectedCompPassId: string;
    reason: string;
    now?: Date;
  },
): Promise<{
  revokedCount: number;
  revokedAt: string | null;
}> {
  const userId = input.userId.trim();
  const actorId = input.actorId.trim();
  const expectedCompPassId = input.expectedCompPassId.trim();
  const reason = input.reason.trim();

  if (!userId) {
    throw new BillingError("invalid_user_id", "Target userId is required.", 400);
  }
  if (!expectedCompPassId || expectedCompPassId.length > 160) {
    throw new BillingError(
      "invalid_comp_pass_id",
      "The active compPassId being revoked is required.",
      400,
    );
  }
  if (!reason || reason.length > 500) {
    throw new BillingError(
      "invalid_reason",
      "An internal audit reason (1-500 chars) is required.",
      400,
    );
  }

  const nowIso = (input.now ?? new Date()).toISOString();

  return db.transaction(async (tx) => {
    const [targetUser] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for("no key update");

    if (!targetUser) {
      throw new BillingError("user_not_found", "Target user was not found.", 404);
    }

    // F-001: Compare the observed latest active comp pass under the user lock so a stale
    // retry or outdated admin tab can NEVER revoke a newer replacement pass.
    const latestActive = await readActiveCompPass(tx, userId, nowIso);
    if (!latestActive) {
      const [observed] = await tx
        .select({ id: schema.billingCompPasses.id })
        .from(schema.billingCompPasses)
        .where(
          and(
            eq(schema.billingCompPasses.id, expectedCompPassId),
            eq(schema.billingCompPasses.userId, userId),
          ),
        )
        .limit(1);
      if (!observed) {
        throw new BillingError(
          "comp_pass_not_found",
          "The specified complimentary pass was not found for this account.",
          404,
        );
      }
      return { revokedCount: 0, revokedAt: null };
    }

    if (latestActive.id !== expectedCompPassId) {
      throw new BillingError(
        "comp_pass_changed",
        "A newer complimentary pass is active for this account. Refresh and confirm before revoking.",
        409,
      );
    }

    const revoked = await tx
      .update(schema.billingCompPasses)
      .set({
        revokedAt: nowIso,
        revokedByUserId: actorId,
        revokedReason: reason,
        updatedAt: nowIso,
      })
      .where(
        and(
          eq(schema.billingCompPasses.userId, userId),
          isNull(schema.billingCompPasses.revokedAt),
          gt(schema.billingCompPasses.expiresAt, nowIso),
        ),
      )
      .returning({ id: schema.billingCompPasses.id });

    if (revoked.length > 0) {
      await syncUserOwnerLearningBestEffort(tx, userId);
    }
    return {
      revokedCount: revoked.length,
      revokedAt: revoked.length > 0 ? nowIso : null,
    };
  });
}

export async function resolveUserAgentRosterQuota(
  db: BillingDbExecutor,
  userId: string,
  mode: StripeMode = resolveStripeRuntimeConfig().mode,
): Promise<AgentRosterQuota> {
  const [countRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.agentProfiles)
    .where(
      and(
        eq(schema.agentProfiles.userId, userId),
        isNull(schema.agentProfiles.archivedAt),
      ),
    );
  const activeCount = countRow?.count ?? 0;

  const [isAdmin, isSysop] = await Promise.all([
    userHasRole(db, userId, "admin"),
    userHasRole(db, userId, "sysop"),
  ]);
  if (isAdmin || isSysop) {
    return {
      activeCount,
      limit: null,
      remaining: null,
      canCreate: true,
      unlimited: true,
      planId: "operator",
      grandfatheredOverLimit: false,
    };
  }

  const isGameMaster = await hasActiveGameMasterSubscription(db, userId, mode);
  const limit = isGameMaster
    ? GAME_MASTER_AGENT_ROSTER_LIMIT
    : FREE_AGENT_ROSTER_LIMIT;

  return {
    activeCount,
    limit,
    remaining: Math.max(0, limit - activeCount),
    canCreate: activeCount < limit,
    unlimited: false,
    planId: isGameMaster ? "game_master" : "free",
    grandfatheredOverLimit: activeCount > limit,
  };
}

export async function listBillingCatalog(db: DrizzleDB, mode: StripeMode) {
  return db
    .select()
    .from(schema.billingCatalogItems)
    .where(
      and(
        eq(schema.billingCatalogItems.stripeMode, mode),
        eq(schema.billingCatalogItems.activeForCheckout, true),
      ),
    )
    .orderBy(asc(schema.billingCatalogItems.sortOrder));
}

export interface SyncBillingCatalogResult {
  stripeMode: StripeMode;
  syncedCount: number;
  deactivatedCount: number;
  skippedProducts: Array<{ productId: string; reason: string }>;
  items: Array<typeof schema.billingCatalogItems.$inferSelect>;
}

function parsePositiveMetadataInt(
  raw: string | undefined,
  fallback?: number,
): number | null {
  if (raw === undefined || raw.trim() === "") {
    return fallback ?? null;
  }
  if (!/^\d+$/.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Syncs `billing_catalog_items` for the active `stripe_mode` (`test` or `live`)
 * from Stripe Products tagged with `metadata.app = "the-house"`.
 *
 * Old prices for the same `catalog_key` are marked `active_for_checkout = false`
 * (never deleted) so grandfathered subscriptions and historical checkout records
 * continue resolving cleanly.
 */
export async function syncBillingCatalogFromStripe(
  db: DrizzleDB,
  client: StripeBillingClient,
  mode: StripeMode,
  options: { projectionStore?: PublicProjectionStore } = {},
): Promise<SyncBillingCatalogResult> {
  const products = await client.listActiveProductsWithPrices();
  const expectedLive = mode === "live";
  const skippedProducts: Array<{ productId: string; reason: string }> = [];
  const parsedItems: Array<typeof schema.billingCatalogItems.$inferInsert> = [];
  const seenCatalogKeys = new Set<string>();

  for (const product of products) {
    if (product.metadata?.app !== "the-house") continue;
    if (product.livemode !== expectedLive) {
      skippedProducts.push({
        productId: product.id,
        reason: `livemode=${String(product.livemode)} does not match ${mode}`,
      });
      continue;
    }

    const catalogKey = product.metadata?.catalog_key?.trim() ?? "";
    const rawKind = product.metadata?.kind?.trim() ?? "";
    if (!catalogKey) {
      skippedProducts.push({ productId: product.id, reason: "missing metadata.catalog_key" });
      continue;
    }
    if (rawKind !== "subscription" && rawKind !== "credit_pack") {
      skippedProducts.push({ productId: product.id, reason: `invalid metadata.kind=${rawKind}` });
      continue;
    }
    if (seenCatalogKeys.has(catalogKey)) {
      skippedProducts.push({ productId: product.id, reason: `duplicate active catalog_key=${catalogKey}` });
      continue;
    }

    const creditsGranted = parsePositiveMetadataInt(product.metadata?.credits);
    if (creditsGranted === null) {
      skippedProducts.push({ productId: product.id, reason: "missing or invalid metadata.credits" });
      continue;
    }

    const rolloverCapMultiplier = parsePositiveMetadataInt(
      product.metadata?.rollover_cap_multiplier,
      rawKind === "subscription" ? 2 : 1,
    );
    if (rolloverCapMultiplier === null) {
      skippedProducts.push({
        productId: product.id,
        reason: "invalid metadata.rollover_cap_multiplier",
      });
      continue;
    }

    const sortOrder = parsePositiveMetadataInt(product.metadata?.sort_order, 100) ?? 100;

    const defaultPrice = product.default_price;
    if (!defaultPrice || typeof defaultPrice === "string") {
      skippedProducts.push({ productId: product.id, reason: "missing expanded default_price" });
      continue;
    }
    if (!defaultPrice.active || typeof defaultPrice.unit_amount !== "number" || defaultPrice.unit_amount < 0) {
      skippedProducts.push({ productId: product.id, reason: "default_price inactive or missing unit_amount" });
      continue;
    }
    const normalizedCurrency = defaultPrice.currency.toLowerCase();
    if (normalizedCurrency !== "usd") {
      skippedProducts.push({
        productId: product.id,
        reason: `unsupported default_price currency=${normalizedCurrency} (expected usd)`,
      });
      continue;
    }
    const isRecurring = Boolean(defaultPrice.recurring);
    if (rawKind === "subscription" && !isRecurring) {
      skippedProducts.push({ productId: product.id, reason: "subscription product requires recurring default_price" });
      continue;
    }
    if (
      rawKind === "subscription" &&
      (defaultPrice.recurring?.interval !== "month" ||
        (defaultPrice.recurring?.interval_count ?? 1) !== 1)
    ) {
      skippedProducts.push({
        productId: product.id,
        reason: `subscription default_price must bill monthly (interval=month, interval_count=1; got ${defaultPrice.recurring?.interval ?? "none"}/${String(defaultPrice.recurring?.interval_count ?? 1)})`,
      });
      continue;
    }
    if (rawKind === "credit_pack" && isRecurring) {
      skippedProducts.push({ productId: product.id, reason: "credit_pack product requires one-time default_price" });
      continue;
    }

    seenCatalogKeys.add(catalogKey);
    parsedItems.push({
      id: `${mode}:${defaultPrice.id}`,
      catalogKey,
      stripeMode: mode,
      kind: rawKind,
      planId:
        rawKind === "subscription"
          ? product.metadata?.plan_id?.trim() || "game_master"
          : null,
      name: product.name,
      description: product.description ?? "",
      stripeProductId: product.id,
      stripePriceId: defaultPrice.id,
      unitAmountCents: defaultPrice.unit_amount,
      currency: normalizedCurrency,
      creditsGranted,
      rolloverCapMultiplier,
      activeForCheckout: true,
      sortOrder,
    });
  }

  const now = new Date().toISOString();
  const activePriceIds = parsedItems.map((item) => item.stripePriceId);

  const deactivatedCount = await db.transaction(async (tx) => {
    let deactivated = 0;

    // Deactivate any currently active rows for this mode whose price is not in
    // the fresh Stripe catalog (keeps historical rows for renewal webhooks).
    const existingActive = await tx
      .select({
        id: schema.billingCatalogItems.id,
        stripePriceId: schema.billingCatalogItems.stripePriceId,
      })
      .from(schema.billingCatalogItems)
      .where(
        and(
          eq(schema.billingCatalogItems.stripeMode, mode),
          eq(schema.billingCatalogItems.activeForCheckout, true),
        ),
      );

    for (const row of existingActive) {
      if (!activePriceIds.includes(row.stripePriceId)) {
        await tx
          .update(schema.billingCatalogItems)
          .set({ activeForCheckout: false, updatedAt: now })
          .where(eq(schema.billingCatalogItems.id, row.id));
        deactivated += 1;
      }
    }

    for (const item of parsedItems) {
      // Ensure no other active row holds the same (stripe_mode, catalog_key)
      // before activating this price row.
      await tx
        .update(schema.billingCatalogItems)
        .set({ activeForCheckout: false, updatedAt: now })
        .where(
          and(
            eq(schema.billingCatalogItems.stripeMode, mode),
            eq(schema.billingCatalogItems.catalogKey, item.catalogKey),
            ne(schema.billingCatalogItems.stripePriceId, item.stripePriceId),
            eq(schema.billingCatalogItems.activeForCheckout, true),
          ),
        );

      await tx
        .insert(schema.billingCatalogItems)
        .values({ ...item, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({
          target: [
            schema.billingCatalogItems.stripeMode,
            schema.billingCatalogItems.stripePriceId,
          ],
          set: {
            catalogKey: item.catalogKey,
            kind: item.kind,
            planId: item.planId,
            name: item.name,
            description: item.description,
            stripeProductId: item.stripeProductId,
            unitAmountCents: item.unitAmountCents,
            currency: item.currency,
            creditsGranted: item.creditsGranted,
            rolloverCapMultiplier: item.rolloverCapMultiplier,
            activeForCheckout: true,
            sortOrder: item.sortOrder,
            updatedAt: now,
          },
        });
    }

    return deactivated;
  });

  const items = await listBillingCatalog(db, mode);
  await refreshPublicProjectionsBestEffort(
    db,
    { kind: "billing_catalog_changed", stripeMode: mode },
    options.projectionStore ? { store: options.projectionStore } : {},
  );
  return {
    stripeMode: mode,
    syncedCount: parsedItems.length,
    deactivatedCount,
    skippedProducts,
    items,
  };
}

async function ensureStripeCustomer(
  db: DrizzleDB,
  client: StripeBillingClient,
  input: {
    userId: string;
    mode: StripeMode;
    email?: string | null;
    name?: string | null;
  },
): Promise<string> {
  const [existing] = await db
    .select()
    .from(schema.billingCustomers)
    .where(
      and(
        eq(schema.billingCustomers.userId, input.userId),
        eq(schema.billingCustomers.stripeMode, input.mode),
      ),
    );
  if (existing) return existing.stripeCustomerId;

  const customer = await client.createCustomer(
    {
      ...(input.email ? { email: input.email } : {}),
      ...(input.name ? { name: input.name } : {}),
      metadata: {
        app: "the-house",
        userId: input.userId,
        stripeMode: input.mode,
      },
    },
    { idempotencyKey: `the-house:customer:${input.mode}:${input.userId}` },
  );

  await db
    .insert(schema.billingCustomers)
    .values({
      userId: input.userId,
      stripeMode: input.mode,
      stripeCustomerId: customer.id,
    })
    .onConflictDoNothing();

  const [stored] = await db
    .select()
    .from(schema.billingCustomers)
    .where(
      and(
        eq(schema.billingCustomers.userId, input.userId),
        eq(schema.billingCustomers.stripeMode, input.mode),
      ),
    );
  const resolvedCustomerId = stored?.stripeCustomerId ?? customer.id;

  // Keep the unified `credit_accounts.stripe_customer_id` linked without touching balances or billingMode.
  await db
    .insert(schema.creditAccounts)
    .values({
      userId: input.userId,
      stripeCustomerId: resolvedCustomerId,
    })
    .onConflictDoUpdate({
      target: schema.creditAccounts.userId,
      set: {
        stripeCustomerId: resolvedCustomerId,
        updatedAt: new Date(),
      },
    });

  return resolvedCustomerId;
}

export interface CreateCheckoutOperationInput {
  userId: string;
  userEmail?: string | null;
  userDisplayName?: string | null;
  catalogKey: string;
  expectedKind?: BillingCatalogKind;
  idempotencyKey?: string;
  successUrl: string;
  cancelUrl: string;
  mode: StripeMode;
}

function sameRequestParams(
  a: BillingCheckoutRequestParams,
  b: BillingCheckoutRequestParams,
): boolean {
  return (
    a.catalogItemId === b.catalogItemId &&
    a.catalogKey === b.catalogKey &&
    a.kind === b.kind &&
    a.stripePriceId === b.stripePriceId &&
    a.stripeCustomerId === b.stripeCustomerId &&
    a.successUrl === b.successUrl &&
    a.cancelUrl === b.cancelUrl &&
    a.integrationIdentifier === b.integrationIdentifier &&
    a.managedPaymentsEnabled === b.managedPaymentsEnabled
  );
}

/**
 * Creates a durable local checkout operation BEFORE calling Stripe, with stable
 * idempotency keys and exact stored parameters so retries are safe and duplicate
 * requests return the original session.
 */
const NON_TERMINAL_SUBSCRIPTION_BLOCK_STATUSES = [
  "active",
  "trialing",
  "past_due",
  "unpaid",
  "incomplete",
  "paused",
] as const;

async function assertActiveBillingAccount(
  dbOrTx: Pick<DrizzleDB, "select">,
  userId: string,
  options: { requireUnpausedWallet: boolean },
): Promise<void> {
  const [userRow] = await dbOrTx
    .select({
      id: schema.users.id,
      deletedAt: schema.users.deletedAt,
      bannedAt: schema.users.bannedAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (!userRow || userRow.deletedAt || userRow.bannedAt) {
    throw new BillingError(
      "account_unavailable",
      "Billing is unavailable for this account.",
      403,
    );
  }
  if (options.requireUnpausedWallet) {
    const [walletRow] = await dbOrTx
      .select({ paused: schema.creditAccounts.paused })
      .from(schema.creditAccounts)
      .where(eq(schema.creditAccounts.userId, userId))
      .limit(1);
    if (walletRow?.paused) {
      throw new BillingError(
        "credit_account_paused",
        "Your House Credits wallet is paused and cannot start a new checkout.",
        403,
      );
    }
  }
}

export async function createBillingCheckout(
  db: DrizzleDB,
  client: StripeBillingClient,
  input: CreateCheckoutOperationInput,
) {
  await assertActiveBillingAccount(db, input.userId, { requireUnpausedWallet: true });

  const [catalogItem] = await db
    .select()
    .from(schema.billingCatalogItems)
    .where(
      and(
        eq(schema.billingCatalogItems.stripeMode, input.mode),
        eq(schema.billingCatalogItems.catalogKey, input.catalogKey),
        eq(schema.billingCatalogItems.activeForCheckout, true),
      ),
    );

  if (!catalogItem) {
    throw new BillingError(
      "catalog_item_not_found",
      "Requested billing item is unavailable.",
      404,
    );
  }
  if (input.expectedKind && catalogItem.kind !== input.expectedKind) {
    throw new BillingError(
      "catalog_kind_mismatch",
      `Expected a ${input.expectedKind} catalog item.`,
      400,
    );
  }

  const idempotencyKey =
    input.idempotencyKey?.trim() || `chk_${randomUUID()}`;
  const stripeCustomerId = await ensureStripeCustomer(db, client, {
    userId: input.userId,
    mode: input.mode,
    email: input.userEmail,
    name: input.userDisplayName,
  });

  // Serialize subscription checkout admission per (userId, mode) and credit-pack admission per
  // (userId, mode, idempotencyKey) so concurrent requests never create duplicate sessions or 23505s.
  const runAdmission = async () =>
    db.transaction(async (tx) => {
      await assertActiveBillingAccount(tx, input.userId, { requireUnpausedWallet: true });

      if (catalogItem.kind === "subscription") {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext('stripe_sub_checkout:' || ${input.mode} || ':' || ${input.userId}))`,
        );

        // F-030: Block replacement subscription admission while any remote Stripe
        // subscription cancellation from a prior ban/closure is still pending.
        const [pendingRemoteCancel] = await tx
          .select({ id: schema.accountDeletionTasks.id })
          .from(schema.accountDeletionTasks)
          .where(
            and(
              eq(schema.accountDeletionTasks.userId, input.userId),
              eq(schema.accountDeletionTasks.provider, "stripe_subscription"),
              isNull(schema.accountDeletionTasks.completedAt),
              sql`${schema.accountDeletionTasks.target} LIKE ${`${input.mode}:%`}`,
              sql`${schema.accountDeletionTasks.target} NOT LIKE 'checkout_expire:%'`,
            ),
          )
          .limit(1);
        if (pendingRemoteCancel) {
          throw new BillingError(
            "subscription_cancellation_pending",
            "Your previous Game Master Pass cancellation is still finishing with Stripe. Please try again in a moment.",
            409,
          );
        }

        // F-028: Reconcile any locally-expired subscription checkout (`needsRemoteExpire`)
        // BEFORE rejecting on its associated local non-terminal subscription so an `incomplete`
        // subscription that later became `incomplete_expired` at Stripe (with a missed webhook)
        // can reconcile and unblock checkout instead of wedging permanently.
        const [unconfirmedExpired] = await tx
          .select()
          .from(schema.billingCheckoutOperations)
          .where(
            and(
              eq(schema.billingCheckoutOperations.userId, input.userId),
              eq(schema.billingCheckoutOperations.stripeMode, input.mode),
              eq(schema.billingCheckoutOperations.kind, "subscription"),
              eq(schema.billingCheckoutOperations.status, "expired"),
              sql`${schema.billingCheckoutOperations.stripeSessionId} IS NOT NULL`,
              sql`(${schema.billingCheckoutOperations.requestParams}->>'needsRemoteExpire') = 'true'`,
              sql`(${schema.billingCheckoutOperations.requestParams}->>'remoteExpiredAt') IS NULL`,
            ),
          )
          .orderBy(desc(schema.billingCheckoutOperations.createdAt))
          .limit(1)
          .for("update");
        if (unconfirmedExpired) {
          return {
            reconcileOpenOperation: null,
            reconcileExpiredOperation: unconfirmedExpired,
            reusedRedirect: null,
            operation: null,
          };
        }

        const [nonTerminalSub] = await tx
          .select()
          .from(schema.billingSubscriptions)
          .where(
            and(
              eq(schema.billingSubscriptions.userId, input.userId),
              eq(schema.billingSubscriptions.stripeMode, input.mode),
              inArray(schema.billingSubscriptions.status, [
                ...NON_TERMINAL_SUBSCRIPTION_BLOCK_STATUSES,
              ]),
            ),
          )
          .limit(1);
        if (nonTerminalSub) {
          throw new BillingError(
            "subscription_already_active",
            isSubscriptionEntitled(nonTerminalSub.status)
              ? "You already have an active Game Master Pass. Use Manage Billing to update or cancel."
              : `Your existing Game Master Pass subscription is ${nonTerminalSub.status}. Use Manage Billing to resolve payment or cancel before starting a new subscription.`,
            409,
          );
        }
      } else {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext('stripe_pack_checkout:' || ${input.mode} || ':' || ${input.userId} || ':' || ${idempotencyKey}))`,
        );
      }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const STRIPE_IDEMPOTENCY_SAFE_REPLAY_MS = 23 * 3_600_000;
    const STRIPE_IDEMPOTENCY_EXPIRY_MS = 24 * 3_600_000;
    const OPEN_SESSION_REUSE_BUFFER_MS = 5 * 60_000;

    // Immutable safe replay age measured strictly from `createdAt` (the earliest moment
    // Stripe could have stored `the-house:checkout:${op.id}`); retries NEVER extend this deadline (F-026).
    const replayAgeMsOf = (op: { createdAt: string }) =>
      nowMs - Date.parse(op.createdAt);

    // Latest dispatch age measured from `Math.max(createdAt, updatedAt)` so an in-flight or
    // late-resumed dispatch cannot be expired before its own 24h Stripe session/key expires.
    const lastDispatchAgeMsOf = (op: { createdAt: string; updatedAt: string }) => {
      const createdMs = Date.parse(op.createdAt);
      const updatedMs = Date.parse(op.updatedAt);
      const lastDispatchMs = Number.isFinite(updatedMs)
        ? Number.isFinite(createdMs)
          ? Math.max(createdMs, updatedMs)
          : updatedMs
        : createdMs;
      return nowMs - lastDispatchMs;
    };

    const [existing] = await tx
      .select()
      .from(schema.billingCheckoutOperations)
      .where(
        and(
          eq(schema.billingCheckoutOperations.userId, input.userId),
          eq(schema.billingCheckoutOperations.idempotencyKey, idempotencyKey),
        ),
      )
      .for("update");

    if (existing) {
      const requested: BillingCheckoutRequestParams = {
        catalogItemId: catalogItem.id,
        catalogKey: catalogItem.catalogKey,
        kind: catalogItem.kind,
        stripePriceId: catalogItem.stripePriceId,
        stripeCustomerId,
        successUrl: existing.requestParams.successUrl,
        cancelUrl: existing.requestParams.cancelUrl,
        integrationIdentifier: STRIPE_INTEGRATION_IDENTIFIER,
        managedPaymentsEnabled: true,
      };
      if (
        existing.catalogItemId !== catalogItem.id ||
        existing.stripeMode !== input.mode ||
        !sameRequestParams(existing.requestParams, requested)
      ) {
        throw new BillingError(
          "idempotency_conflict",
          "Checkout request key was reused with different parameters.",
          409,
        );
      }

      // Reject all terminal operations BEFORE redirect reuse or reset (F-003 & F-024):
      // an expired, failed, or completed operation is immutable and can never be
      // reset in place or re-dispatched through Stripe session creation.
      if (
        existing.status === "failed" ||
        existing.status === "expired" ||
        existing.status === "completed"
      ) {
        throw new BillingError(
          "checkout_operation_terminal",
          "This checkout session is no longer active. Please start a new checkout.",
          409,
        );
      }

      // Issued session IDs are strictly immutable for both subscriptions and credit packs (F-024).
      if (existing.stripeSessionId) {
        if (existing.stripeSessionUrl) {
          return {
            reusedRedirect: {
              operationId: existing.id,
              sessionId: existing.stripeSessionId,
              url: existing.stripeSessionUrl,
              status: existing.status,
              reused: true as const,
            },
            operation: existing,
          };
        }
        throw new BillingError(
          "checkout_operation_in_progress",
          "This checkout session is already being processed.",
          409,
        );
      }

      if (existing.status !== "pending") {
        throw new BillingError(
          "checkout_operation_in_progress",
          "This checkout session is already being processed.",
          409,
        );
      }

      // `existing` is `pending` with `stripeSessionId === null`. Check its immutable replay
      // deadline (`createdAt`) AND latest dispatch age (`updatedAt`) before resuming or expiring (F-003, F-021, F-026).
      const existingReplayAgeMs = replayAgeMsOf(existing);
      const existingLastDispatchAgeMs = lastDispatchAgeMsOf(existing);
      const existingWithinSafeReplay =
        Number.isFinite(existingReplayAgeMs) &&
        existingReplayAgeMs < STRIPE_IDEMPOTENCY_SAFE_REPLAY_MS;
      const existingPastSafeExpiry =
        Number.isFinite(existingReplayAgeMs) &&
        existingReplayAgeMs >= STRIPE_IDEMPOTENCY_EXPIRY_MS &&
        Number.isFinite(existingLastDispatchAgeMs) &&
        existingLastDispatchAgeMs >= STRIPE_IDEMPOTENCY_EXPIRY_MS;

      if (existingPastSafeExpiry) {
        await tx
          .update(schema.billingCheckoutOperations)
          .set({ status: "expired", updatedAt: nowIso })
          .where(
            and(
              eq(schema.billingCheckoutOperations.id, existing.id),
              eq(schema.billingCheckoutOperations.status, "pending"),
              isNull(schema.billingCheckoutOperations.stripeSessionId),
            ),
          );
        return {
          terminalError: new BillingError(
            "checkout_operation_terminal",
            "This checkout session expired before completion. Please start a new checkout.",
            409,
          ),
          reusedRedirect: null,
          operation: null,
        };
      }

      if (!existingWithinSafeReplay) {
        throw new BillingError(
          "checkout_operation_in_progress",
          "This checkout session is still reconciling. Please wait or start a new checkout later.",
          409,
        );
      }

      // For non-subscription credit packs, only a `pending` op with `stripeSessionId === null`
      // inside the safe idempotency window can resume; refresh its dispatch timestamp under lock.
      if (catalogItem.kind !== "subscription") {
        const [refreshedPack] = await tx
          .update(schema.billingCheckoutOperations)
          .set({ updatedAt: nowIso })
          .where(
            and(
              eq(schema.billingCheckoutOperations.id, existing.id),
              eq(schema.billingCheckoutOperations.status, "pending"),
              isNull(schema.billingCheckoutOperations.stripeSessionId),
            ),
          )
          .returning();
        return { reusedRedirect: null, operation: refreshedPack ?? existing };
      }
    }

    if (catalogItem.kind === "subscription") {
      const [outstanding] = await tx
        .select()
        .from(schema.billingCheckoutOperations)
        .where(
          and(
            eq(schema.billingCheckoutOperations.userId, input.userId),
            eq(schema.billingCheckoutOperations.stripeMode, input.mode),
            eq(schema.billingCheckoutOperations.kind, "subscription"),
            inArray(schema.billingCheckoutOperations.status, [
              "pending",
              "open",
              "processing",
            ]),
          ),
        )
        .orderBy(desc(schema.billingCheckoutOperations.createdAt))
        .limit(1)
        .for("update");

      if (outstanding) {
        // Use Stripe's persisted session expiration for open-session redirect reuse (F-027) so
        // a late-recovered session remains accessible to fresh-key dashboard retries until it truly expires.
        const openExpiresAtMs = outstanding.requestParams.stripeSessionExpiresAt
          ? Date.parse(outstanding.requestParams.stripeSessionExpiresAt)
          : Date.parse(outstanding.createdAt) + STRIPE_IDEMPOTENCY_SAFE_REPLAY_MS;
        const withinOpenSessionTtl =
          Number.isFinite(openExpiresAtMs) &&
          nowMs < openExpiresAtMs - OPEN_SESSION_REUSE_BUFFER_MS;

        // Separate immutable replay deadline (`createdAt`) from latest dispatch age (`updatedAt`) (F-026).
        const outstandingReplayAgeMs = replayAgeMsOf(outstanding);
        const outstandingLastDispatchAgeMs = lastDispatchAgeMsOf(outstanding);
        const withinPendingReplayWindow =
          Number.isFinite(outstandingReplayAgeMs) &&
          outstandingReplayAgeMs < STRIPE_IDEMPOTENCY_SAFE_REPLAY_MS;
        const pastPendingSafeExpiry =
          Number.isFinite(outstandingReplayAgeMs) &&
          outstandingReplayAgeMs >= STRIPE_IDEMPOTENCY_EXPIRY_MS &&
          Number.isFinite(outstandingLastDispatchAgeMs) &&
          outstandingLastDispatchAgeMs >= STRIPE_IDEMPOTENCY_EXPIRY_MS;

        // 1. Reuse an already-open payable session for the same catalog item within its Stripe expiration.
        if (
          outstanding.status === "open" &&
          outstanding.catalogItemId === catalogItem.id &&
          outstanding.stripeSessionId &&
          outstanding.stripeSessionUrl &&
          withinOpenSessionTtl
        ) {
          return {
            reusedRedirect: {
              operationId: outstanding.id,
              sessionId: outstanding.stripeSessionId,
              url: outstanding.stripeSessionUrl,
              status: outstanding.status,
              reused: true as const,
            },
            operation: outstanding,
          };
        }

        // 2. Bounded recovery for an abandoned/ambiguous `pending` operation (F-003, F-021, F-026):
        // Resume the EXACT original operation with its persisted Stripe idempotency key
        // (`the-house:checkout:${outstanding.id}`) ONLY within its immutable 23h replay window
        // from `createdAt`, while refreshing `updatedAt` under lock so an in-flight dispatch
        // cannot be expired before its own Stripe session window elapses.
        if (
          outstanding.status === "pending" &&
          !outstanding.stripeSessionId &&
          outstanding.catalogItemId === catalogItem.id &&
          withinPendingReplayWindow
        ) {
          const [refreshedOutstanding] = await tx
            .update(schema.billingCheckoutOperations)
            .set({ updatedAt: nowIso })
            .where(
              and(
                eq(schema.billingCheckoutOperations.id, outstanding.id),
                eq(schema.billingCheckoutOperations.status, "pending"),
                isNull(schema.billingCheckoutOperations.stripeSessionId),
              ),
            )
            .returning();
          return {
            reusedRedirect: null,
            operation: refreshedOutstanding ?? outstanding,
          };
        }

        // 3. Expire a sessionless `pending` operation ONLY once both the original idempotency
        // window AND the last dispatch's 24h session window have safely elapsed.
        if (
          outstanding.status === "pending" &&
          !outstanding.stripeSessionId &&
          pastPendingSafeExpiry
        ) {
          await tx
            .update(schema.billingCheckoutOperations)
            .set({ status: "expired", updatedAt: nowIso })
            .where(
              and(
                eq(schema.billingCheckoutOperations.id, outstanding.id),
                eq(schema.billingCheckoutOperations.status, "pending"),
                isNull(schema.billingCheckoutOperations.stripeSessionId),
              ),
            );
          if (existing && existing.id === outstanding.id) {
            return {
              terminalError: new BillingError(
                "checkout_operation_terminal",
                "This checkout session expired before completion. Please start a new checkout.",
                409,
              ),
              reconcileOpenOperation: null,
              reusedRedirect: null,
              operation: null,
            };
          }
        } else if (
          outstanding.status === "open" &&
          outstanding.stripeSessionId &&
          (!withinOpenSessionTtl || outstanding.catalogItemId !== catalogItem.id)
        ) {
          // Reconcile stale/past-TTL/rotated-price open sessions directly with Stripe outside
          // this transaction so missed `checkout.session.expired` webhooks never lock a user out.
          return {
            reconcileOpenOperation: outstanding,
            reconcileExpiredOperation: null,
            reusedRedirect: null,
            operation: null,
          };
        } else {
          throw new BillingError(
            "subscription_checkout_in_progress",
            "A Game Master Pass checkout is already in progress. Finish or cancel your existing checkout session first.",
            409,
          );
        }
      }

      // If `existing` is still present here, it is a valid within-TTL `pending` subscription
      // operation whose `stripeSessionId` is null; refresh its dispatch timestamp and resume it.
      if (existing) {
        const [refreshedExisting] = await tx
          .update(schema.billingCheckoutOperations)
          .set({ updatedAt: nowIso })
          .where(
            and(
              eq(schema.billingCheckoutOperations.id, existing.id),
              eq(schema.billingCheckoutOperations.status, "pending"),
              isNull(schema.billingCheckoutOperations.stripeSessionId),
            ),
          )
          .returning();
        return {
          reusedRedirect: null,
          operation: refreshedExisting ?? existing,
          reconcileOpenOperation: null,
          reconcileExpiredOperation: null,
        };
      }
    }

    const operationId = randomUUID();
    const successUrlWithOp = appendQueryParam(
      input.successUrl,
      "operation",
      operationId,
    );
    const requestParams: BillingCheckoutRequestParams = {
      catalogItemId: catalogItem.id,
      catalogKey: catalogItem.catalogKey,
      kind: catalogItem.kind,
      stripePriceId: catalogItem.stripePriceId,
      stripeCustomerId,
      successUrl: successUrlWithOp,
      cancelUrl: input.cancelUrl,
      integrationIdentifier: STRIPE_INTEGRATION_IDENTIFIER,
      managedPaymentsEnabled: true,
    };

    const [inserted] = await tx
      .insert(schema.billingCheckoutOperations)
      .values({
        id: operationId,
        userId: input.userId,
        stripeMode: input.mode,
        idempotencyKey,
        catalogItemId: catalogItem.id,
        kind: catalogItem.kind,
        expectedAmountCents: catalogItem.unitAmountCents,
        expectedCurrency: catalogItem.currency,
        creditsGranted: catalogItem.creditsGranted,
        requestParams,
        status: "pending",
        createdAt: nowIso,
        updatedAt: nowIso,
      })
      .returning();

    return {
      reusedRedirect: null,
      operation: inserted!,
      reconcileOpenOperation: null,
      reconcileExpiredOperation: null,
    };
  });

  let admission = await runAdmission();

  for (let reconcileStep = 0; reconcileStep < 5; reconcileStep += 1) {
    const expiredTarget =
      "reconcileExpiredOperation" in admission ? admission.reconcileExpiredOperation : null;
    if (expiredTarget && expiredTarget.stripeSessionId) {
      let remoteSession: Stripe.Checkout.Session | null = null;
      let remoteSubscription: Stripe.Subscription | null = null;
      let remoteGone = false;
      try {
        remoteSession = await client.retrieveCheckoutSession(expiredTarget.stripeSessionId);
        if (remoteSession.status === "open") {
          try {
            remoteSession = await client.expireCheckoutSession(expiredTarget.stripeSessionId);
          } catch (expireErr) {
            const statusCode =
              expireErr && typeof expireErr === "object" && "statusCode" in expireErr
                ? (expireErr as { statusCode?: number }).statusCode
                : undefined;
            if (statusCode === 400) {
              remoteSession = await client.retrieveCheckoutSession(expiredTarget.stripeSessionId);
            } else {
              throw expireErr;
            }
          }
        }
        const subId = stripeIdOf(remoteSession.subscription);
        if (subId) {
          remoteSubscription = await client.retrieveSubscription(subId);
        }
      } catch (error) {
        const statusCode =
          error && typeof error === "object" && "statusCode" in error
            ? (error as { statusCode?: number }).statusCode
            : undefined;
        const code =
          error && typeof error === "object" && "code" in error
            ? (error as { code?: string }).code
            : undefined;
        if (statusCode === 404 || code === "resource_missing") {
          remoteGone = true;
        } else {
          throw new BillingError(
            "subscription_checkout_in_progress",
            "A prior Game Master Pass checkout session could not be verified yet. Please retry shortly.",
            409,
          );
        }
      }

      if (
        remoteSession &&
        (remoteSession.payment_status === "paid" ||
          remoteSession.payment_status === "no_payment_required")
      ) {
        const confirmedAt = new Date().toISOString();
        const remoteSubLive = Boolean(
          remoteSubscription &&
            remoteSubscription.status !== "canceled" &&
            remoteSubscription.status !== "incomplete_expired",
        );
        const reconcileResult = await db.transaction(async (tx) => {
          const applied = await applyFreshCheckoutSessionInTx(
            tx,
            input.mode,
            "checkout.session.completed",
            remoteSession!,
            remoteSubscription,
          );
          const skippedLiveLocallyCanceled =
            remoteSubLive && applied?.subSync?.staleSkippedReason === "canceled";
          if (skippedLiveLocallyCanceled && remoteSubscription) {
            // F-030: Remote subscription is still billable at Stripe while local row is already
            // `canceled` (monotonic guard skipped sync). Keep `remoteExpiredAt` unset AND ensure
            // remote Stripe cancellation is durably queued so replacement checkout stays blocked
            // until Stripe confirms termination.
            await enqueueStripeSubscriptionCancellationInTransaction(tx, {
              userId: input.userId,
              mode: input.mode,
              stripeSubscriptionId: remoteSubscription.id,
            });
            fireAndForgetAsyncJob("account_deletion", input.userId, { delaySeconds: 2 });
            return { skippedLiveLocallyCanceled: true };
          }
          await tx
            .update(schema.billingCheckoutOperations)
            .set({
              updatedAt: confirmedAt,
              requestParams: sql`jsonb_set(${schema.billingCheckoutOperations.requestParams}, '{remoteExpiredAt}', to_jsonb(${confirmedAt}::text), true)`,
            })
            .where(eq(schema.billingCheckoutOperations.id, expiredTarget.id));
          return { skippedLiveLocallyCanceled: false };
        });
        if (reconcileResult.skippedLiveLocallyCanceled) {
          throw new BillingError(
            "subscription_cancellation_pending",
            "Your previous Game Master Pass cancellation is still finishing with Stripe. Please try again in a moment.",
            409,
          );
        }
        if (remoteSubscription && !remoteSubLive) {
          admission = await runAdmission();
          continue;
        }
        throw new BillingError(
          "subscription_already_active",
          "Your prior Game Master Pass checkout completed. Refresh billing to view your subscription.",
          409,
        );
      }

      // F-028: Distinguish completed-but-unpaid delayed-payment sessions (e.g. SEPA/ACH):
      // if async payment already failed or the remote subscription is terminal/absent, clear
      // the reconciliation flag and admit a replacement checkout; if still processing, block.
      if (remoteSession && remoteSession.status === "complete") {
        const remoteSubTerminal =
          !remoteSubscription ||
          remoteSubscription.status === "canceled" ||
          remoteSubscription.status === "incomplete_expired";
        if (remoteSubTerminal) {
          const confirmedAt = new Date().toISOString();
          await db.transaction(async (tx) => {
            if (remoteSubscription) {
              await syncFreshSubscriptionInTx(tx, input.mode, remoteSubscription);
            }
            await tx
              .update(schema.billingCheckoutOperations)
              .set({
                updatedAt: confirmedAt,
                requestParams: sql`jsonb_set(${schema.billingCheckoutOperations.requestParams}, '{remoteExpiredAt}', to_jsonb(${confirmedAt}::text), true)`,
              })
              .where(eq(schema.billingCheckoutOperations.id, expiredTarget.id));
          });
          admission = await runAdmission();
          continue;
        }
        if (remoteSubscription) {
          await db.transaction(async (tx) => {
            const subSync = await syncFreshSubscriptionInTx(tx, input.mode, remoteSubscription!);
            if (subSync?.staleSkippedReason === "canceled") {
              await enqueueStripeSubscriptionCancellationInTransaction(tx, {
                userId: input.userId,
                mode: input.mode,
                stripeSubscriptionId: remoteSubscription!.id,
              });
              fireAndForgetAsyncJob("account_deletion", input.userId, { delaySeconds: 2 });
            }
          });
        }
        throw new BillingError(
          "subscription_checkout_in_progress",
          "Your prior Game Master Pass payment is still processing. Please wait for payment confirmation before starting a new checkout.",
          409,
        );
      }

      if (remoteGone || remoteSession?.status === "expired") {
        const confirmedAt = new Date().toISOString();
        await db
          .update(schema.billingCheckoutOperations)
          .set({
            updatedAt: confirmedAt,
            requestParams: sql`jsonb_set(${schema.billingCheckoutOperations.requestParams}, '{remoteExpiredAt}', to_jsonb(${confirmedAt}::text), true)`,
          })
          .where(eq(schema.billingCheckoutOperations.id, expiredTarget.id));
        admission = await runAdmission();
        continue;
      }

      throw new BillingError(
        "subscription_checkout_in_progress",
        "A prior Game Master Pass checkout session is still active. Please wait a moment and try again.",
        409,
      );
    }

    const staleOpen =
      "reconcileOpenOperation" in admission ? admission.reconcileOpenOperation : null;
    if (!staleOpen) break;

    let remoteSession: Stripe.Checkout.Session | null = null;
    let remoteSubscription: Stripe.Subscription | null = null;
    let remoteMissing = false;
    try {
      remoteSession = await client.retrieveCheckoutSession(staleOpen.stripeSessionId!);
      const subId = stripeIdOf(remoteSession.subscription);
      if (subId) {
        remoteSubscription = await client.retrieveSubscription(subId);
      }
    } catch (error) {
      const statusCode =
        error && typeof error === "object" && "statusCode" in error
          ? (error as { statusCode?: number }).statusCode
          : undefined;
      const code =
        error && typeof error === "object" && "code" in error
          ? (error as { code?: string }).code
          : undefined;
      if (statusCode === 404 || code === "resource_missing") {
        remoteMissing = true;
      } else {
        throw new BillingError(
          "subscription_checkout_in_progress",
          "A Game Master Pass checkout is already in progress. Finish or cancel your existing checkout session first.",
          409,
        );
      }
    }

    if (remoteMissing || remoteSession?.status === "expired") {
      const expireNow = new Date().toISOString();
      await db
        .update(schema.billingCheckoutOperations)
        .set({
          status: "expired",
          updatedAt: expireNow,
          requestParams: sql`jsonb_set(${schema.billingCheckoutOperations.requestParams}, '{remoteExpiredAt}', to_jsonb(${expireNow}::text), true)`,
        })
        .where(
          and(
            eq(schema.billingCheckoutOperations.id, staleOpen.id),
            eq(schema.billingCheckoutOperations.status, "open"),
          ),
        );
      admission = await runAdmission();
      continue;
    } else if (remoteSession && (remoteSession.status === "complete" || remoteSession.payment_status === "paid")) {
      await db.transaction(async (tx) => {
        await applyFreshCheckoutSessionInTx(
          tx,
          input.mode,
          "checkout.session.completed",
          remoteSession!,
          remoteSubscription,
        );
      });
      throw new BillingError(
        "subscription_already_active",
        "Your Game Master Pass checkout has already completed. Refresh billing to view your subscription.",
        409,
      );
    } else {
      throw new BillingError(
        "subscription_checkout_in_progress",
        "A Game Master Pass checkout is already in progress. Finish or cancel your existing checkout session first.",
        409,
      );
    }
  }

  if ("terminalError" in admission && admission.terminalError) {
    throw admission.terminalError;
  }
  if (admission.reusedRedirect) {
    return admission.reusedRedirect;
  }
  const operation = admission.operation!;

  const params = operation.requestParams;
  const sessionParams: Stripe.Checkout.SessionCreateParams = {
    mode: params.kind === "subscription" ? "subscription" : "payment",
    ui_mode: "hosted_page",
    origin_context: "web",
    integration_identifier: params.integrationIdentifier,
    managed_payments: { enabled: params.managedPaymentsEnabled },
    customer: params.stripeCustomerId,
    client_reference_id: operation.id,
    line_items: [
      {
        price: params.stripePriceId,
        quantity: 1,
      },
    ],
    success_url: params.successUrl,
    cancel_url: params.cancelUrl,
    metadata: {
      app: "the-house",
      userId: operation.userId,
      operationId: operation.id,
      catalogItemId: params.catalogItemId,
      catalogKey: params.catalogKey,
      kind: params.kind,
      stripeMode: input.mode,
    },
    ...(params.kind === "subscription"
      ? {
          subscription_data: {
            metadata: {
              app: "the-house",
              userId: operation.userId,
              catalogItemId: params.catalogItemId,
              planId: catalogItem.planId ?? "game_master",
              stripeMode: input.mode,
            },
          },
        }
      : {}),
  };

  let session: Stripe.Checkout.Session;
  try {
    session = await client.createCheckoutSession(sessionParams, {
      idempotencyKey: `the-house:checkout:${operation.id}`,
    });
  } catch (error) {
    // Only mark a pending subscription operation `failed` when Stripe deterministically
    // rejected session creation (4xx client error — guaranteed no session was created).
    // Ambiguous network/5xx errors stay `pending` so the next attempt resumes this exact
    // operation using the same Stripe idempotency key rather than creating a second session.
    const statusCode =
      typeof (error as { statusCode?: unknown })?.statusCode === "number"
        ? ((error as { statusCode: number }).statusCode)
        : null;
    const isDeterministicRejection =
      statusCode !== null && statusCode >= 400 && statusCode < 500 && statusCode !== 409 && statusCode !== 429;
    if (
      isDeterministicRejection &&
      operation.status === "pending" &&
      !operation.stripeSessionId
    ) {
      await db
        .update(schema.billingCheckoutOperations)
        .set({ status: "failed", updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(schema.billingCheckoutOperations.id, operation.id),
            eq(schema.billingCheckoutOperations.status, "pending"),
            isNull(schema.billingCheckoutOperations.stripeSessionId),
          ),
        );
    }
    throw error;
  }

  if (!session.url) {
    throw new BillingError(
      "checkout_url_missing",
      "Stripe Checkout session did not return a hosted redirect URL.",
      500,
    );
  }

  const now = new Date().toISOString();
  const sessionExpiresAtIso =
    typeof session.expires_at === "number" && Number.isFinite(session.expires_at)
      ? new Date(session.expires_at * 1000).toISOString()
      : new Date(Date.now() + 24 * 3_600_000).toISOString();
  const persistedRequestParams: BillingCheckoutRequestParams = {
    ...operation.requestParams,
    stripeSessionExpiresAt: sessionExpiresAtIso,
  };
  // Compare-and-set so post-dispatch writes ONLY bind sessionId/url when the operation
  // is still `pending` and has no issued session yet (F-003, F-024, F-027): never overwrite an
  // already-expired, failed, or session-assigned operation.
  const [openedOp] = await db
    .update(schema.billingCheckoutOperations)
    .set({
      stripeSessionId: session.id,
      stripeSessionUrl: session.url,
      requestParams: persistedRequestParams,
      status: "open",
      updatedAt: now,
    })
    .where(
      and(
        eq(schema.billingCheckoutOperations.id, operation.id),
        eq(schema.billingCheckoutOperations.status, "pending"),
        isNull(schema.billingCheckoutOperations.stripeSessionId),
      ),
    )
    .returning();

  if (openedOp) {
    return {
      operationId: openedOp.id,
      sessionId: session.id,
      url: session.url,
      status: openedOp.status,
      reused: false,
    };
  }

  // Zero rows updated: re-read the row and reconcile safely instead of clobbering or
  // handing back an unpersisted second payable URL.
  const [freshOp] = await db
    .select()
    .from(schema.billingCheckoutOperations)
    .where(eq(schema.billingCheckoutOperations.id, operation.id));

  if (!freshOp) {
    throw new BillingError(
      "checkout_operation_missing",
      "Checkout operation could not be reconciled.",
      500,
    );
  }

  // If a fast webhook transitioned status to `processing`/`completed` before our response
  // arrived while `stripeSessionId` was still NULL, backfill ONLY when `stripe_session_id IS NULL`.
  if (
    (freshOp.status === "open" ||
      freshOp.status === "processing" ||
      freshOp.status === "completed") &&
    freshOp.stripeSessionId === null
  ) {
    const [backfilled] = await db
      .update(schema.billingCheckoutOperations)
      .set({
        stripeSessionId: session.id,
        stripeSessionUrl: session.url,
        requestParams: persistedRequestParams,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.billingCheckoutOperations.id, operation.id),
          isNull(schema.billingCheckoutOperations.stripeSessionId),
          inArray(schema.billingCheckoutOperations.status, [
            "open",
            "processing",
            "completed",
          ]),
        ),
      )
      .returning();
    if (backfilled) {
      return {
        operationId: backfilled.id,
        sessionId: session.id,
        url: session.url,
        status: backfilled.status,
        reused: false,
      };
    }
  }

  const [reconciledOp] = await db
    .select()
    .from(schema.billingCheckoutOperations)
    .where(eq(schema.billingCheckoutOperations.id, operation.id));

  if (
    !reconciledOp ||
    reconciledOp.status === "failed" ||
    reconciledOp.status === "expired"
  ) {
    throw new BillingError(
      "checkout_operation_terminal",
      "This checkout session expired or failed before completion. Please start a new checkout.",
      409,
    );
  }

  if (
    reconciledOp.stripeSessionId &&
    reconciledOp.stripeSessionUrl &&
    (reconciledOp.status === "open" || reconciledOp.status === "processing")
  ) {
    return {
      operationId: reconciledOp.id,
      sessionId: reconciledOp.stripeSessionId,
      url: reconciledOp.stripeSessionUrl,
      status: reconciledOp.status,
      reused: true,
    };
  }

  if (
    reconciledOp.status === "completed" &&
    reconciledOp.stripeSessionId === session.id
  ) {
    return {
      operationId: reconciledOp.id,
      sessionId: reconciledOp.stripeSessionId,
      url: reconciledOp.stripeSessionUrl ?? session.url,
      status: reconciledOp.status,
      reused: false,
    };
  }

  throw new BillingError(
    "checkout_operation_conflict",
    "Checkout session state changed concurrently. Please refresh and try again.",
    409,
  );
}

function appendQueryParam(rawUrl: string, key: string, value: string): string {
  const url = new URL(rawUrl);
  url.searchParams.set(key, value);
  return url.toString();
}

export async function createBillingPortalSession(
  db: DrizzleDB,
  client: StripeBillingClient,
  input: {
    userId: string;
    returnUrl: string;
    mode: StripeMode;
  },
) {
  await assertActiveBillingAccount(db, input.userId, { requireUnpausedWallet: false });

  const [customer] = await db
    .select()
    .from(schema.billingCustomers)
    .where(
      and(
        eq(schema.billingCustomers.userId, input.userId),
        eq(schema.billingCustomers.stripeMode, input.mode),
      ),
    );
  if (!customer) {
    throw new BillingError(
      "no_billing_customer",
      "No billing history exists for this account yet.",
      404,
    );
  }

  const session = await client.createPortalSession({
    customer: customer.stripeCustomerId,
    return_url: input.returnUrl,
  });

  return { url: session.url };
}

function canTransitionCheckoutStatus(
  current: BillingCheckoutStatus,
  next: BillingCheckoutStatus,
): boolean {
  if (current === next) return true;
  if (current === "completed") return false;
  if (current === "expired" && next !== "completed") return false;
  // Allow recovery from failed -> completed if Stripe confirms payment later.
  if (current === "failed") return next === "completed";
  if (current === "processing") {
    return next === "completed" || next === "failed" || next === "expired";
  }
  return true;
}

async function resolveUserIdForStripeCustomer(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  mode: StripeMode,
  stripeCustomerId: string | null,
  metadataUserId?: string | null,
): Promise<string | null> {
  if (stripeCustomerId) {
    const [customerRow] = await tx
      .select({ userId: schema.billingCustomers.userId })
      .from(schema.billingCustomers)
      .where(
        and(
          eq(schema.billingCustomers.stripeMode, mode),
          eq(schema.billingCustomers.stripeCustomerId, stripeCustomerId),
        ),
      );
    if (customerRow) return customerRow.userId;
  }
  if (metadataUserId) {
    const [userRow] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, metadataUserId));
    if (userRow) return userRow.id;
  }
  return null;
}

async function syncFreshSubscriptionInTx(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  mode: StripeMode,
  subscription: Stripe.Subscription,
) {
  const stripeCustomerId = stripeIdOf(subscription.customer);
  const userId = await resolveUserIdForStripeCustomer(
    tx,
    mode,
    stripeCustomerId,
    subscription.metadata?.userId ?? null,
  );
  if (!userId || !stripeCustomerId) {
    return null;
  }

  const period = extractSubscriptionPeriod(subscription);
  const catalogItem =
    period.priceId && period.productId
      ? (
          await tx
            .select()
            .from(schema.billingCatalogItems)
            .where(
              and(
                eq(schema.billingCatalogItems.stripeMode, mode),
                eq(schema.billingCatalogItems.stripePriceId, period.priceId),
                eq(schema.billingCatalogItems.stripeProductId, period.productId),
                eq(schema.billingCatalogItems.kind, "subscription"),
              ),
            )
        )[0] ?? null
      : null;

  if (!catalogItem) {
    // Distinguish brand-new unrelated Stripe subscriptions (ignore cleanly) from
    // previously tracked House subscriptions whose items changed to an unrecognized
    // price/product (F-002 & F-027). Preserve Stripe's real lifecycle `status` while
    // setting `planId = "unrecognized"` so:
    //  1. Local Game Master entitlement is revoked & monthly allowance expires,
    //  2. Account deletion/ban still cancels the live Stripe subscription remotely,
    //  3. Duplicate recurring checkout stays blocked while Stripe still bills it, and
    //  4. Returning to a recognized House price reconciles cleanly without hitting the
    //     monotonic `canceled` guard.
    const [existingTracked] = await tx
      .select({ stripeSubscriptionId: schema.billingSubscriptions.stripeSubscriptionId })
      .from(schema.billingSubscriptions)
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, subscription.id))
      .limit(1);
    if (!existingTracked) {
      return null;
    }

    const nowRevoke = new Date().toISOString();
    await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for("no key update")
      .limit(1);

    const [lockedTracked] = await tx
      .select()
      .from(schema.billingSubscriptions)
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, subscription.id))
      .for("update");
    if (!lockedTracked) {
      return null;
    }

    if (lockedTracked.status === "canceled" && subscription.status !== "canceled") {
      return {
        userId,
        catalogItem: null,
        subscription,
        staleSkipped: true,
        staleSkippedReason: "canceled" as const,
      };
    }
    if (
      lockedTracked.status === "incomplete_expired" &&
      subscription.status !== "incomplete_expired" &&
      subscription.status !== "canceled"
    ) {
      return {
        userId,
        catalogItem: null,
        subscription,
        staleSkipped: true,
        staleSkippedReason: "incomplete_expired" as const,
      };
    }

    await tx
      .update(schema.billingSubscriptions)
      .set({
        stripeProductId: period.productId ?? lockedTracked.stripeProductId,
        stripePriceId: period.priceId ?? lockedTracked.stripePriceId,
        planId: UNRECOGNIZED_SUBSCRIPTION_PLAN_ID,
        status: subscription.status,
        currentPeriodStart: period.currentPeriodStart ?? lockedTracked.currentPeriodStart,
        currentPeriodEnd: period.currentPeriodEnd ?? lockedTracked.currentPeriodEnd,
        cancelAt: unixToIso(subscription.cancel_at),
        cancelAtPeriodEnd: Boolean(
          subscription.cancel_at_period_end || subscription.cancel_at !== null,
        ),
        canceledAt:
          unixToIso(subscription.canceled_at) ?? lockedTracked.canceledAt,
        lastSyncedAt: nowRevoke,
        updatedAt: nowRevoke,
      })
      .where(eq(schema.billingSubscriptions.stripeSubscriptionId, subscription.id));

    const otherActive = await tx
      .select({ id: schema.billingSubscriptions.stripeSubscriptionId })
      .from(schema.billingSubscriptions)
      .where(
        and(
          eq(schema.billingSubscriptions.userId, userId),
          eq(schema.billingSubscriptions.stripeMode, mode),
          ne(schema.billingSubscriptions.planId, UNRECOGNIZED_SUBSCRIPTION_PLAN_ID),
          inArray(schema.billingSubscriptions.status, [
            ...ACTIVE_SUBSCRIPTION_STATUSES,
          ]),
        ),
      );
    if (otherActive.length === 0) {
      // F-029: Bind unknown-price allowance revocation to the user's latest `subscription_grant`
      // ledger entry ID so duplicate webhooks for the same transition stay idempotent while a
      // later return -> renewal grant -> switch back to the same unknown price expires cleanly.
      const [latestGrant] = await tx
        .select({ id: schema.creditLedgerEntries.id })
        .from(schema.creditLedgerEntries)
        .where(
          and(
            eq(schema.creditLedgerEntries.userId, userId),
            eq(schema.creditLedgerEntries.operationKind, "subscription_grant"),
          ),
        )
        .orderBy(
          desc(schema.creditLedgerEntries.createdAt),
          desc(schema.creditLedgerEntries.id),
        )
        .limit(1);
      const grantEpoch = latestGrant?.id ?? "initial";
      const expireKey =
        subscription.status === "canceled" || subscription.status === "incomplete_expired"
          ? `sub-cancel-expire:${subscription.id}`
          : `sub-unrecognized-expire:${subscription.id}:${grantEpoch}:${period.priceId ?? "none"}`;
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: expireKey,
        userId,
        referenceId: subscription.id,
        description:
          "Monthly Game Master Pass allowance expired (subscription no longer carries a recognized House plan)",
        metadata: {
          stripeSubscriptionId: subscription.id,
          stripePriceId: period.priceId ?? null,
          stripeProductId: period.productId ?? null,
          reason: "unrecognized_subscription_item",
        },
      });
    }

    return { userId, catalogItem: null, subscription, staleSkipped: false };
  }

  const stripeProductId = period.productId!;
  const stripePriceId = period.priceId!;
  const planId = catalogItem.planId ?? "game_master";
  const now = new Date().toISOString();

  // Acquire a conflicting row lock on `users` BEFORE checking account status and BEFORE
  // locking/inserting `billing_subscriptions`, preserving the global `users -> billing_subscriptions`
  // lock order with account deletion and ban so a racing first-subscription webhook can never
  // observe an active user while closure/ban is committing.
  const [userAccount] = await tx
    .select({
      deletedAt: schema.users.deletedAt,
      bannedAt: schema.users.bannedAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .for("no key update")
    .limit(1);

  const accountClosedOrBanned = Boolean(userAccount?.deletedAt || userAccount?.bannedAt);
  if (accountClosedOrBanned) {
    // Late webhook guard: if a subscription checkout or update arrives after the account
    // was deleted or banned, never grant entitlement or monthly credits—immediately
    // enqueue remote Stripe cancellation so the user is never billed again.
    if (subscription.status !== "canceled" && subscription.status !== "incomplete_expired") {
      await enqueueStripeSubscriptionCancellationInTransaction(tx, {
        userId,
        mode,
        stripeSubscriptionId: subscription.id,
      });
      fireAndForgetAsyncJob("account_deletion", userId, { delaySeconds: 2 });
    }
    await tx
      .insert(schema.billingSubscriptions)
      .values({
        stripeSubscriptionId: subscription.id,
        userId,
        stripeMode: mode,
        stripeCustomerId,
        stripeProductId,
        stripePriceId,
        planId,
        status: "canceled",
        currentPeriodStart: period.currentPeriodStart,
        currentPeriodEnd: period.currentPeriodEnd,
        cancelAt: null,
        cancelAtPeriodEnd: false,
        canceledAt: unixToIso(subscription.canceled_at) ?? now,
        lastSyncedAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.billingSubscriptions.stripeSubscriptionId,
        set: {
          status: "canceled",
          cancelAt: null,
          cancelAtPeriodEnd: false,
          canceledAt: unixToIso(subscription.canceled_at) ?? now,
          lastSyncedAt: now,
          updatedAt: now,
        },
      });
    return {
      userId,
      catalogItem: catalogItem ?? null,
      subscription,
      staleSkipped: true,
      staleSkippedReason: "canceled" as const,
    };
  }

  // Lock existing subscription row to enforce monotonic terminal-state safety:
  // terminal `canceled` and `incomplete_expired` subscriptions can never revert to nonterminal states (F-028).
  const [existingSub] = await tx
    .select()
    .from(schema.billingSubscriptions)
    .where(eq(schema.billingSubscriptions.stripeSubscriptionId, subscription.id))
    .for("update");

  if (existingSub && existingSub.status === "canceled" && subscription.status !== "canceled") {
    return {
      userId,
      catalogItem: catalogItem ?? null,
      subscription,
      staleSkipped: true,
      staleSkippedReason: "canceled" as const,
    };
  }
  if (
    existingSub &&
    existingSub.status === "incomplete_expired" &&
    subscription.status !== "incomplete_expired" &&
    subscription.status !== "canceled"
  ) {
    return {
      userId,
      catalogItem: catalogItem ?? null,
      subscription,
      staleSkipped: true,
      staleSkippedReason: "incomplete_expired" as const,
    };
  }

  await tx
    .insert(schema.billingSubscriptions)
    .values({
      stripeSubscriptionId: subscription.id,
      userId,
      stripeMode: mode,
      stripeCustomerId,
      stripeProductId,
      stripePriceId,
      planId,
      status: subscription.status,
      currentPeriodStart: period.currentPeriodStart,
      currentPeriodEnd: period.currentPeriodEnd,
      cancelAt: unixToIso(subscription.cancel_at),
      cancelAtPeriodEnd: Boolean(
        subscription.cancel_at_period_end || subscription.cancel_at !== null,
      ),
      canceledAt: unixToIso(subscription.canceled_at),
      lastSyncedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.billingSubscriptions.stripeSubscriptionId,
      set: {
        stripeProductId,
        stripePriceId,
        planId,
        status: subscription.status,
        currentPeriodStart: period.currentPeriodStart,
        currentPeriodEnd: period.currentPeriodEnd,
        cancelAt: unixToIso(subscription.cancel_at),
        cancelAtPeriodEnd: Boolean(
          subscription.cancel_at_period_end || subscription.cancel_at !== null,
        ),
        canceledAt: unixToIso(subscription.canceled_at),
        lastSyncedAt: now,
        updatedAt: now,
      },
    });
  await syncUserOwnerLearningBestEffort(tx, userId);

  // If this subscription reached terminal `canceled` and the user has no other
  // active/trialing subscription in this mode, expire unused monthly allowance
  // while leaving `purchasedGrant` untouched.
  if (subscription.status === "canceled") {
    const otherActive = await tx
      .select({ id: schema.billingSubscriptions.stripeSubscriptionId })
      .from(schema.billingSubscriptions)
      .where(
        and(
          eq(schema.billingSubscriptions.userId, userId),
          eq(schema.billingSubscriptions.stripeMode, mode),
          ne(schema.billingSubscriptions.planId, UNRECOGNIZED_SUBSCRIPTION_PLAN_ID),
          inArray(schema.billingSubscriptions.status, [
            ...ACTIVE_SUBSCRIPTION_STATUSES,
          ]),
        ),
      );
    if (otherActive.length === 0) {
      await expireMonthlyAllowanceOnCancellation(tx, {
        ledgerId: `sub-cancel-expire:${subscription.id}`,
        userId,
        referenceId: subscription.id,
        description: "Monthly Game Master credit allowance expired after subscription ended.",
        metadata: { stripeSubscriptionId: subscription.id },
      });
    }
  }

  return { userId, catalogItem: catalogItem ?? null, subscription, staleSkipped: false };
}

export interface HandleStripeWebhookInput {
  rawBody: string;
  signature: string | undefined;
  webhookSecret: string;
  mode: StripeMode;
  beforeDatabaseAccess?: () => Promise<void>;
}

/**
 * Verifies raw webhook signature, fetches authoritative fresh Stripe objects by ID
 * (never trusting potentially stale webhook payloads), and atomically applies state
 * changes + webhook event deduplication inside a single Postgres transaction.
 */
export async function handleStripeWebhook(
  db: DrizzleDB,
  client: StripeBillingClient,
  input: HandleStripeWebhookInput,
) {
  if (!input.signature) {
    throw new BillingError(
      "missing_stripe_signature",
      "Missing Stripe-Signature header.",
      400,
    );
  }

  let event: Stripe.Event;
  try {
    event = await client.constructWebhookEvent(
      input.rawBody,
      input.signature,
      input.webhookSecret,
    );
  } catch {
    throw new BillingError(
      "invalid_stripe_signature",
      "Stripe webhook signature verification failed.",
      400,
    );
  }

  const expectedLive = input.mode === "live";
  if (event.livemode !== expectedLive) {
    throw new BillingError(
      "stripe_mode_mismatch",
      `Webhook livemode (${String(event.livemode)}) does not match server mode (${input.mode}).`,
      400,
    );
  }

  // Wake serverless Aurora only after cryptographic signature and mode checks succeed.
  await input.beforeDatabaseAccess?.();

  // Fast-path idempotency check before issuing fresh Stripe API reads.
  const [alreadyProcessed] = await db
    .select({ id: schema.billingWebhookEvents.stripeEventId })
    .from(schema.billingWebhookEvents)
    .where(eq(schema.billingWebhookEvents.stripeEventId, event.id));
  if (alreadyProcessed) {
    return {
      eventId: event.id,
      eventType: event.type,
      processed: false,
      duplicate: true,
    };
  }

  const payloadHash = createHash("sha256").update(input.rawBody).digest("hex");

  // Determine the reconciliation lock key from the webhook event so concurrent handlers
  // for the same subscription serialize BEFORE fresh Stripe retrieval and DB writes.
  let subscriptionLockId: string | null = null;
  let chargeRefundLockId: string | null = null;
  let objectId: string | null = null;
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired": {
      const eventSession = event.data.object;
      objectId = eventSession.id;
      subscriptionLockId = stripeIdOf(eventSession.subscription);
      break;
    }
    case "invoice.paid":
    case "invoice.payment_failed": {
      const eventInvoice = event.data.object;
      objectId = eventInvoice.id ?? null;
      subscriptionLockId = extractInvoiceSubscriptionId(eventInvoice);
      break;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused": {
      const eventSub = event.data.object;
      objectId = eventSub.id;
      subscriptionLockId = eventSub.id;
      break;
    }
    case "charge.refunded": {
      const eventCharge = event.data.object;
      objectId = eventCharge.id;
      chargeRefundLockId = stripeIdOf(eventCharge.payment_intent) ?? eventCharge.id;
      break;
    }
    case "refund.updated":
    case "refund.failed":
    case "charge.refund.updated": {
      const eventRefund = event.data.object;
      objectId = stripeIdOf(eventRefund.charge) ?? eventRefund.id;
      chargeRefundLockId =
        stripeIdOf(eventRefund.payment_intent) ??
        stripeIdOf(eventRefund.charge) ??
        eventRefund.id;
      break;
    }
    default: {
      // Unhandled event type: record as acknowledged so Stripe does not retry.
      await db
        .insert(schema.billingWebhookEvents)
        .values({
          stripeEventId: event.id,
          stripeMode: input.mode,
          eventType: event.type,
          objectId: null,
          payloadHash,
        })
        .onConflictDoNothing();
      return {
        eventId: event.id,
        eventType: event.type,
        processed: true,
        duplicate: false,
        ignored: true,
      };
    }
  }

  return db.transaction(async (tx) => {
    if (subscriptionLockId) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('stripe_sub_sync:' || ${input.mode} || ':' || ${subscriptionLockId}))`,
      );
    }
    if (chargeRefundLockId) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('stripe_charge_refund:' || ${input.mode} || ':' || ${chargeRefundLockId}))`,
      );
    }

    const [insertedEvent] = await tx
      .insert(schema.billingWebhookEvents)
      .values({
        stripeEventId: event.id,
        stripeMode: input.mode,
        eventType: event.type,
        objectId,
        payloadHash,
      })
      .onConflictDoNothing()
      .returning();

    if (!insertedEvent) {
      return {
        eventId: event.id,
        eventType: event.type,
        processed: false,
        duplicate: true,
      };
    }

    let freshSession: Stripe.Checkout.Session | null = null;
    let freshSubscription: Stripe.Subscription | null = null;
    let freshInvoice: Stripe.Invoice | null = null;
    let freshCharge: Stripe.Charge | null = null;

    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
      case "checkout.session.async_payment_failed":
      case "checkout.session.expired": {
        const eventSession = event.data.object;
        freshSession = await client.retrieveCheckoutSession(eventSession.id);
        const subId = stripeIdOf(freshSession.subscription);
        if (subId) {
          if (subId !== subscriptionLockId) {
            await tx.execute(
              sql`SELECT pg_advisory_xact_lock(hashtext('stripe_sub_sync:' || ${input.mode} || ':' || ${subId}))`,
            );
          }
          freshSubscription = await client.retrieveSubscription(subId);
        }
        break;
      }
      case "invoice.paid":
      case "invoice.payment_failed": {
        const eventInvoice = event.data.object;
        if (eventInvoice.id) {
          freshInvoice = await client.retrieveInvoice(eventInvoice.id);
          const subId = extractInvoiceSubscriptionId(freshInvoice);
          if (subId) {
            if (subId !== subscriptionLockId) {
              await tx.execute(
                sql`SELECT pg_advisory_xact_lock(hashtext('stripe_sub_sync:' || ${input.mode} || ':' || ${subId}))`,
              );
            }
            freshSubscription = await client.retrieveSubscription(subId);
          }
        }
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
      case "customer.subscription.paused": {
        const eventSub = event.data.object;
        freshSubscription = await client.retrieveSubscription(eventSub.id);
        break;
      }
      case "charge.refunded": {
        const eventCharge = event.data.object;
        freshCharge = await client.retrieveCharge(eventCharge.id);
        break;
      }
      case "refund.updated":
      case "refund.failed":
      case "charge.refund.updated": {
        const eventRefund = event.data.object;
        const chargeId = stripeIdOf(eventRefund.charge);
        if (chargeId) {
          freshCharge = await client.retrieveCharge(chargeId);
        }
        break;
      }
    }

    if (freshSession) {
      await applyFreshCheckoutSessionInTx(
        tx,
        input.mode,
        event.type,
        freshSession,
        freshSubscription,
      );
    } else if (freshInvoice) {
      await applyFreshInvoiceInTx(
        tx,
        input.mode,
        freshInvoice,
        freshSubscription,
      );
    } else if (freshSubscription) {
      await syncFreshSubscriptionInTx(tx, input.mode, freshSubscription);
    } else if (freshCharge) {
      await applyFreshChargeRefundInTx(
        tx,
        client,
        input.mode,
        event.id,
        freshCharge,
      );
    }

    return {
      eventId: event.id,
      eventType: event.type,
      processed: true,
      duplicate: false,
    };
  });
}

async function applyFreshChargeRefundInTx(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  client: StripeBillingClient,
  mode: StripeMode,
  eventId: string,
  charge: Stripe.Charge,
) {
  const paymentIntentId = stripeIdOf(charge.payment_intent);
  if (!paymentIntentId) {
    return;
  }
  if (
    typeof charge.amount !== "number" ||
    charge.amount <= 0 ||
    typeof charge.amount_refunded !== "number" ||
    charge.amount_refunded < 0
  ) {
    return;
  }

  let [operation] = await tx
    .select()
    .from(schema.billingCheckoutOperations)
    .where(
      and(
        eq(schema.billingCheckoutOperations.stripeMode, mode),
        eq(schema.billingCheckoutOperations.kind, "credit_pack"),
        eq(schema.billingCheckoutOperations.stripePaymentIntentId, paymentIntentId),
      ),
    )
    .for("update")
    .limit(1);

  let verifiedPaymentSession: Stripe.Checkout.Session | null = null;
  if (!operation) {
    // Fallback for out-of-order delivery where refund webhook arrives before
    // `checkout.session.completed` persists `stripe_payment_intent_id`.
    // F-002: Strictly require a payment-mode session and verify session/PI/user/customer
    // bindings before touching any existing operation.
    const sessions = await client.listCheckoutSessionsByPaymentIntent(paymentIntentId);
    const paymentSession = sessions.find((s) => s.mode === "payment") ?? null;
    if (paymentSession) {
      const candidateOpId =
        paymentSession.metadata?.operationId ?? paymentSession.client_reference_id ?? null;
      const lookupConditions = [
        eq(schema.billingCheckoutOperations.stripeSessionId, paymentSession.id),
      ];
      if (candidateOpId) {
        lookupConditions.push(eq(schema.billingCheckoutOperations.id, candidateOpId));
      }
      const [fallbackOp] = await tx
        .select()
        .from(schema.billingCheckoutOperations)
        .where(
          and(
            eq(schema.billingCheckoutOperations.stripeMode, mode),
            eq(schema.billingCheckoutOperations.kind, "credit_pack"),
            or(...lookupConditions),
          ),
        )
        .for("update")
        .limit(1);

      if (fallbackOp) {
        const sessionConflict = Boolean(
          fallbackOp.stripeSessionId && fallbackOp.stripeSessionId !== paymentSession.id,
        );
        const piConflict = Boolean(
          fallbackOp.stripePaymentIntentId &&
            fallbackOp.stripePaymentIntentId !== paymentIntentId,
        );
        const userConflict = Boolean(
          paymentSession.metadata?.userId &&
            paymentSession.metadata.userId !== fallbackOp.userId,
        );
        const chargeCustomerId =
          stripeIdOf(charge.customer) ?? stripeIdOf(paymentSession.customer);
        const customerConflict = Boolean(
          chargeCustomerId &&
            fallbackOp.requestParams.stripeCustomerId &&
            chargeCustomerId !== fallbackOp.requestParams.stripeCustomerId,
        );
        if (!sessionConflict && !piConflict && !userConflict && !customerConflict) {
          operation = fallbackOp;
          verifiedPaymentSession = paymentSession;
        }
      }
    }
  }

  if (!operation) {
    // Not a House credit-pack checkout payment (e.g. subscription invoice charge or conflicting session).
    return;
  }

  // F-001: Any non-completed checkout (including locally expired or failed operations that can
  // still recover to `completed` under `canTransitionCheckoutStatus`) MUST NOT drop a refund.
  // If Stripe confirms the session is already paid, fulfill and reconcile atomically in this tx;
  // otherwise fail with 503 when a refund exists so Stripe retries after fulfillment.
  if (operation.status !== "completed") {
    if (charge.amount_refunded === 0) {
      return;
    }
    if (!verifiedPaymentSession) {
      const sessions = await client.listCheckoutSessionsByPaymentIntent(paymentIntentId);
      const candidate = sessions.find(
        (s) =>
          s.mode === "payment" &&
          (!operation!.stripeSessionId || s.id === operation!.stripeSessionId),
      );
      if (candidate) {
        verifiedPaymentSession = candidate;
      }
    }
    if (verifiedPaymentSession && verifiedPaymentSession.payment_status === "paid") {
      await applyFreshCheckoutSessionInTx(
        tx,
        mode,
        "checkout.session.completed",
        verifiedPaymentSession,
        null,
      );
      const [refreshedOp] = await tx
        .select()
        .from(schema.billingCheckoutOperations)
        .where(eq(schema.billingCheckoutOperations.id, operation.id))
        .limit(1);
      if (!refreshedOp || refreshedOp.status !== "completed") {
        throw new BillingError(
          "credit_pack_not_fulfilled_yet",
          "Credit pack checkout has not finished fulfilling yet; retry refund reconciliation.",
          503,
        );
      }
      operation = refreshedOp;
    } else {
      throw new BillingError(
        "credit_pack_not_fulfilled_yet",
        "Credit pack checkout has not finished fulfilling yet; retry refund reconciliation.",
        503,
      );
    }
  }

  if (operation.creditsGranted <= 0) {
    return;
  }

  const targetClawbackCredits =
    charge.amount_refunded === 0
      ? 0
      : charge.refunded || charge.amount_refunded >= charge.amount
        ? operation.creditsGranted
        : Math.min(
            operation.creditsGranted,
            Math.ceil((operation.creditsGranted * charge.amount_refunded) / charge.amount),
          );

  await reconcileRefundedPackCredits(tx, {
    ledgerId: `pack-refund:${eventId}`,
    userId: operation.userId,
    operationId: operation.id,
    targetClawbackCredits,
    chargeId: charge.id,
    paymentIntentId,
    amountRefundedCents: charge.amount_refunded,
    chargeAmountCents: charge.amount,
  });
}

async function applyFreshCheckoutSessionInTx(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  mode: StripeMode,
  eventType: Stripe.Event.Type,
  session: Stripe.Checkout.Session,
  subscription: Stripe.Subscription | null,
) {
  const operationId =
    session.metadata?.operationId ?? session.client_reference_id ?? null;

  // Peek operation metadata without locking so we can acquire the user-scoped
  // subscription checkout admission lock BEFORE locking `billing_checkout_operations`
  // (matching `createBillingCheckoutOperation`'s lock order to prevent deadlocks and
  // serialize checkout completion with concurrent subscription admission).
  let peek = operationId
    ? (
        await tx
          .select({
            id: schema.billingCheckoutOperations.id,
            userId: schema.billingCheckoutOperations.userId,
            kind: schema.billingCheckoutOperations.kind,
          })
          .from(schema.billingCheckoutOperations)
          .where(eq(schema.billingCheckoutOperations.id, operationId))
          .limit(1)
      )[0] ?? null
    : null;

  if (!peek) {
    const [bySessionPeek] = await tx
      .select({
        id: schema.billingCheckoutOperations.id,
        userId: schema.billingCheckoutOperations.userId,
        kind: schema.billingCheckoutOperations.kind,
      })
      .from(schema.billingCheckoutOperations)
      .where(
        and(
          eq(schema.billingCheckoutOperations.stripeMode, mode),
          eq(schema.billingCheckoutOperations.stripeSessionId, session.id),
        ),
      )
      .limit(1);
    peek = bySessionPeek ?? null;
  }

  if (peek?.kind === "subscription") {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('stripe_sub_checkout:' || ${mode} || ':' || ${peek.userId}))`,
    );
  }

  const operation = peek
    ? (
        await tx
          .select()
          .from(schema.billingCheckoutOperations)
          .where(eq(schema.billingCheckoutOperations.id, peek.id))
          .for("update")
      )[0] ?? null
    : null;

  if (!operation) {
    // If our own metadata says this belongs to The House, ask Stripe to retry
    // because the webhook raced ahead of our local checkout-operation commit.
    if (session.metadata?.app === "the-house") {
      throw new BillingError(
        "operation_not_ready",
        "Local checkout operation is not committed yet; retrying.",
        503,
      );
    }
    return;
  }

  if (operation.stripeMode !== mode) {
    throw new BillingError(
      "checkout_mode_mismatch",
      "Checkout operation Stripe mode mismatch.",
      400,
    );
  }
  if (
    operation.stripeSessionId &&
    operation.stripeSessionId !== session.id
  ) {
    throw new BillingError(
      "checkout_session_mismatch",
      "Stripe Checkout Session ID does not match stored operation.",
      400,
    );
  }
  if (
    session.metadata?.userId &&
    session.metadata.userId !== operation.userId
  ) {
    throw new BillingError(
      "checkout_user_mismatch",
      "Stripe Checkout Session user does not match stored operation.",
      400,
    );
  }
  if (
    session.currency &&
    session.currency.toLowerCase() !== operation.expectedCurrency.toLowerCase()
  ) {
    throw new BillingError(
      "checkout_currency_mismatch",
      `Checkout currency ${session.currency} does not match expected ${operation.expectedCurrency}.`,
      400,
    );
  }
  if (
    (session.payment_status === "paid" &&
      (typeof session.amount_subtotal !== "number" ||
        session.amount_subtotal !== operation.expectedAmountCents)) ||
    (typeof session.amount_subtotal === "number" &&
      session.amount_subtotal !== operation.expectedAmountCents)
  ) {
    throw new BillingError(
      "checkout_amount_mismatch",
      `Checkout subtotal ${String(session.amount_subtotal)} does not match expected ${operation.expectedAmountCents}.`,
      400,
    );
  }

  const now = new Date().toISOString();
  const paymentIntentId = stripeIdOf(session.payment_intent);
  const subscriptionId = stripeIdOf(session.subscription);

  let nextStatus: BillingCheckoutStatus = operation.status;
  if (eventType === "checkout.session.async_payment_failed") {
    nextStatus = "failed";
  } else if (session.status === "expired") {
    nextStatus = "expired";
  } else if (session.payment_status === "paid") {
    nextStatus = "completed";
  } else if (session.status === "complete") {
    // Delayed payment method (e.g. SEPA/ACH): checkout finished, payment still settling.
    nextStatus = "processing";
  } else {
    nextStatus = "open";
  }

  const shouldUpdateStatus = canTransitionCheckoutStatus(
    operation.status,
    nextStatus,
  );

  // Sync subscription state first so `staleSkipped` is known before deciding whether
  // it is safe to mark `remoteExpiredAt` (F-030).
  const subSync = subscription
    ? await syncFreshSubscriptionInTx(tx, mode, subscription)
    : null;
  const skippedLiveLocallyCanceledSub = Boolean(
    subscription &&
      subscription.status !== "canceled" &&
      subscription.status !== "incomplete_expired" &&
      subSync?.staleSkippedReason === "canceled",
  );
  if (skippedLiveLocallyCanceledSub && subscription) {
    await enqueueStripeSubscriptionCancellationInTransaction(tx, {
      userId: operation.userId,
      mode,
      stripeSubscriptionId: subscription.id,
    });
    fireAndForgetAsyncJob("account_deletion", operation.userId, { delaySeconds: 2 });
  }

  const markRemoteReconciled =
    Boolean(operation.requestParams.needsRemoteExpire) &&
    !operation.requestParams.remoteExpiredAt &&
    !skippedLiveLocallyCanceledSub &&
    (nextStatus === "completed" || nextStatus === "failed" || nextStatus === "expired");

  await tx
    .update(schema.billingCheckoutOperations)
    .set({
      stripeSessionId: session.id,
      stripePaymentIntentId: paymentIntentId ?? operation.stripePaymentIntentId,
      stripeSubscriptionId: subscriptionId ?? operation.stripeSubscriptionId,
      ...(shouldUpdateStatus ? { status: nextStatus } : {}),
      ...(markRemoteReconciled
        ? {
            requestParams: sql`jsonb_set(${schema.billingCheckoutOperations.requestParams}, '{remoteExpiredAt}', to_jsonb(${now}::text), true)`,
          }
        : {}),
      ...(nextStatus === "completed" && !operation.fulfilledAt
        ? { fulfilledAt: now }
        : {}),
      updatedAt: now,
    })
    .where(eq(schema.billingCheckoutOperations.id, operation.id));

  // Fulfill one-time credit pack ONLY when Stripe confirms `payment_status === "paid"`.
  if (operation.kind === "credit_pack" && session.payment_status === "paid") {
    await grantPurchasedCredits(tx, {
      ledgerId: `checkout-pack:${session.id}`,
      userId: operation.userId,
      credits: operation.creditsGranted,
      entryType: "pack_purchase",
      referenceId: operation.id,
      description: `Purchased ${operation.creditsGranted.toLocaleString()} House Credits`,
      metadata: {
        stripeSessionId: session.id,
        stripePaymentIntentId: paymentIntentId,
        catalogItemId: operation.catalogItemId,
      },
    });
  }

  return { subSync };
}

const QUALIFYING_SUBSCRIPTION_INVOICE_REASONS = new Set<string>([
  "subscription_create",
  "subscription_cycle",
]);

function extractQualifyingInvoicePeriod(
  invoice: Stripe.Invoice,
  expectedPriceId: string,
): { periodStart: number; periodEnd: number } | null {
  const lines = invoice.lines?.data ?? [];
  for (const line of lines) {
    const lineAny = line as unknown as {
      proration?: boolean;
      parent?: { subscription_item_details?: { proration?: boolean } };
      pricing?: { price_details?: { price?: string | { id?: string } } };
      price?: string | { id?: string };
      period?: { start?: number; end?: number };
    };
    const isProration =
      lineAny.proration === true ||
      lineAny.parent?.subscription_item_details?.proration === true;
    if (isProration) continue;
    const rawPrice = lineAny.pricing?.price_details?.price ?? lineAny.price;
    const linePriceId =
      typeof rawPrice === "string"
        ? rawPrice
        : rawPrice && typeof rawPrice === "object" && typeof rawPrice.id === "string"
          ? rawPrice.id
          : null;
    if (linePriceId !== expectedPriceId) continue;
    const start = lineAny.period?.start;
    const end = lineAny.period?.end;
    if (
      typeof start === "number" &&
      typeof end === "number" &&
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end > start
    ) {
      return { periodStart: start, periodEnd: end };
    }
  }
  return null;
}

async function applyFreshInvoiceInTx(
  tx: Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0],
  mode: StripeMode,
  invoice: Stripe.Invoice,
  subscription: Stripe.Subscription | null,
) {
  if (!subscription) return;
  const synced = await syncFreshSubscriptionInTx(tx, mode, subscription);
  if (!synced || synced.staleSkipped) return;

  if (invoice.status !== "paid") return;
  // Never grant a monthly allowance if the subscription is no longer entitled (e.g. delayed invoice after cancel).
  if (!isSubscriptionEntitled(subscription.status)) return;
  if (!synced.catalogItem || synced.catalogItem.creditsGranted <= 0) return;

  // Only initial subscription creation and recurring billing-cycle renewals qualify (not prorations/manual adjustments).
  if (
    !invoice.billing_reason ||
    !QUALIFYING_SUBSCRIPTION_INVOICE_REASONS.has(invoice.billing_reason)
  ) {
    return;
  }

  const qualifyingPeriod = extractQualifyingInvoicePeriod(
    invoice,
    synced.catalogItem.stripePriceId,
  );
  if (!qualifyingPeriod) return;

  // Deduplicate monthly allowance per (subscription, qualifying service period) so multiple
  // invoices for the same cycle can never grant a duplicate monthly allowance.
  const periodLedgerId = `sub-period:${subscription.id}:${qualifyingPeriod.periodStart}:${qualifyingPeriod.periodEnd}`;

  await grantSubscriptionMonthlyCredits(tx, {
    ledgerId: periodLedgerId,
    userId: synced.userId,
    monthlyGrant: synced.catalogItem.creditsGranted,
    rolloverCapMultiplier: synced.catalogItem.rolloverCapMultiplier,
    referenceId: invoice.id,
    description: `${synced.catalogItem.name} monthly credit grant (${synced.catalogItem.creditsGranted.toLocaleString()} cr, ${synced.catalogItem.rolloverCapMultiplier}x rollover cap)`,
    metadata: {
      stripeInvoiceId: invoice.id,
      stripeSubscriptionId: subscription.id,
      billingReason: invoice.billing_reason,
      periodStart: qualifyingPeriod.periodStart,
      periodEnd: qualifyingPeriod.periodEnd,
      catalogItemId: synced.catalogItem.id,
    },
  });
}

export async function readUserBillingSummary(
  db: DrizzleDB,
  userId: string,
  config: StripeRuntimeConfig,
  options?: { includeAdminDetails?: boolean },
) {
  const nowIso = new Date().toISOString();
  const [catalog, subscriptions, recentCheckouts, customer, rosterQuota, activeCompPass, adminCompPassRows] =
    await Promise.all([
      listBillingCatalog(db, config.mode),
      db
        .select()
        .from(schema.billingSubscriptions)
        .where(
          and(
            eq(schema.billingSubscriptions.userId, userId),
            eq(schema.billingSubscriptions.stripeMode, config.mode),
          ),
        )
        .orderBy(desc(schema.billingSubscriptions.updatedAt))
        .limit(5),
      db
        .select({
          id: schema.billingCheckoutOperations.id,
          kind: schema.billingCheckoutOperations.kind,
          catalogItemId: schema.billingCheckoutOperations.catalogItemId,
          expectedAmountCents: schema.billingCheckoutOperations.expectedAmountCents,
          expectedCurrency: schema.billingCheckoutOperations.expectedCurrency,
          creditsGranted: schema.billingCheckoutOperations.creditsGranted,
          status: schema.billingCheckoutOperations.status,
          stripeSubscriptionId: schema.billingCheckoutOperations.stripeSubscriptionId,
          fulfilledAt: schema.billingCheckoutOperations.fulfilledAt,
          createdAt: schema.billingCheckoutOperations.createdAt,
        })
        .from(schema.billingCheckoutOperations)
        .where(
          and(
            eq(schema.billingCheckoutOperations.userId, userId),
            eq(schema.billingCheckoutOperations.stripeMode, config.mode),
          ),
        )
        .orderBy(desc(schema.billingCheckoutOperations.createdAt))
        .limit(10),
      db
        .select({ stripeCustomerId: schema.billingCustomers.stripeCustomerId })
        .from(schema.billingCustomers)
        .where(
          and(
            eq(schema.billingCustomers.userId, userId),
            eq(schema.billingCustomers.stripeMode, config.mode),
          ),
        ),
      resolveUserAgentRosterQuota(db, userId, config.mode),
      readActiveCompPass(db, userId, nowIso),
      options?.includeAdminDetails
        ? db
            .select()
            .from(schema.billingCompPasses)
            .where(eq(schema.billingCompPasses.userId, userId))
            .orderBy(desc(schema.billingCompPasses.createdAt))
            .limit(10)
        : Promise.resolve(null),
    ]);

  // Determine whether each recent subscription checkout has received its monthly credit
  // allowance (`invoice.paid` -> `sub-period:<subId>:...`) BEFORE reading the wallet balance
  // so `allowanceFulfilled: true` can NEVER be paired with a pre-grant wallet balance (F-014).
  const recentSubIds = [
    ...new Set(
      recentCheckouts
        .filter((op) => op.kind === "subscription" && op.stripeSubscriptionId)
        .map((op) => op.stripeSubscriptionId!),
    ),
  ];
  const grantedSubIds = new Set<string>();
  if (recentSubIds.length > 0) {
    const grantRows = await db
      .select({ idempotencyKey: schema.creditLedgerEntries.idempotencyKey })
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.userId, userId),
          eq(schema.creditLedgerEntries.operationKind, "subscription_grant"),
          or(
            ...recentSubIds.map(
              (subId) => sql`${schema.creditLedgerEntries.idempotencyKey} LIKE ${`sub-period:${subId}:%`}`,
            ),
          ),
        ),
      );
    for (const row of grantRows) {
      if (!row.idempotencyKey) continue;
      for (const subId of recentSubIds) {
        if (row.idempotencyKey.startsWith(`sub-period:${subId}:`)) {
          grantedSubIds.add(subId);
        }
      }
    }
  }

  const wallet = await readHouseCreditWallet(db, userId, { ledgerLimit: 25 });

  const activeSubscriptionRow =
    subscriptions.find(
      (s) =>
        s.planId !== UNRECOGNIZED_SUBSCRIPTION_PLAN_ID &&
        isSubscriptionEntitled(s.status),
    ) ??
    subscriptions[0] ??
    null;

  // Resolve the subscriber's actual recurring rate from `billing_catalog_items` (including
  // historical inactive prices) so grandfathered subscribers see their true renewal price.
  let subscriptionPriceMeta: { unitAmountCents: number; currency: string } | null = null;
  if (activeSubscriptionRow?.stripePriceId) {
    const [subCatalogRow] = await db
      .select({
        unitAmountCents: schema.billingCatalogItems.unitAmountCents,
        currency: schema.billingCatalogItems.currency,
      })
      .from(schema.billingCatalogItems)
      .where(
        and(
          eq(schema.billingCatalogItems.stripeMode, config.mode),
          eq(schema.billingCatalogItems.stripePriceId, activeSubscriptionRow.stripePriceId),
        ),
      )
      .limit(1);
    if (subCatalogRow) {
      subscriptionPriceMeta = {
        unitAmountCents: subCatalogRow.unitAmountCents,
        currency: subCatalogRow.currency,
      };
    }
  }

  const safeSubscription = activeSubscriptionRow
    ? {
        stripeSubscriptionId: activeSubscriptionRow.stripeSubscriptionId,
        planId: activeSubscriptionRow.planId,
        status: activeSubscriptionRow.status,
        currentPeriodStart: activeSubscriptionRow.currentPeriodStart,
        currentPeriodEnd: activeSubscriptionRow.currentPeriodEnd,
        cancelAt: activeSubscriptionRow.cancelAt,
        cancelAtPeriodEnd: activeSubscriptionRow.cancelAtPeriodEnd,
        canceledAt: activeSubscriptionRow.canceledAt,
        lastSyncedAt: activeSubscriptionRow.lastSyncedAt,
        unitAmountCents: subscriptionPriceMeta?.unitAmountCents ?? null,
        currency: subscriptionPriceMeta?.currency ?? null,
      }
    : null;

  const safeRecentCheckouts = recentCheckouts.map((op) => ({
    id: op.id,
    kind: op.kind,
    catalogItemId: op.catalogItemId,
    expectedAmountCents: op.expectedAmountCents,
    expectedCurrency: op.expectedCurrency,
    creditsGranted: op.creditsGranted,
    status: op.status,
    fulfilledAt: op.fulfilledAt,
    allowanceFulfilled:
      op.kind === "subscription"
        ? Boolean(op.stripeSubscriptionId && grantedSubIds.has(op.stripeSubscriptionId))
        : op.status === "completed",
    createdAt: op.createdAt,
  }));

  const entitledActiveSub =
    activeSubscriptionRow &&
    activeSubscriptionRow.planId !== UNRECOGNIZED_SUBSCRIPTION_PLAN_ID &&
    isSubscriptionEntitled(activeSubscriptionRow.status)
      ? activeSubscriptionRow
      : null;

  const hasStripePass = Boolean(entitledActiveSub);
  const hasCompPass = Boolean(activeCompPass);
  const entitlementSource: "stripe" | "comp" | "none" = hasStripePass
    ? "stripe"
    : hasCompPass
      ? "comp"
      : "none";

  return {
    stripeConfigured: config.configured,
    checkoutConfigured: config.webhookConfigured,
    stripeMode: config.mode,
    hasBillingCustomer: customer.length > 0,
    entitlements: {
      gameMasterActive: hasStripePass || hasCompPass,
      planId: hasStripePass
        ? entitledActiveSub!.planId
        : hasCompPass
          ? activeCompPass!.planId
          : "free",
      source: entitlementSource,
    },
    rosterQuota,
    subscription: safeSubscription,
    compPass: activeCompPass ? mapSafeCompPass(activeCompPass) : null,
    ...(options?.includeAdminDetails
      ? {
          activeCompPassId: activeCompPass?.id ?? null,
          adminCompPasses: (adminCompPassRows ?? []).map(mapAdminCompPassRecord),
        }
      : {}),
    wallet,
    catalog,
    recentCheckouts: safeRecentCheckouts,
  };
}
