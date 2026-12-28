import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./schema/accounts.js";

export type StripeMode = "test" | "live";
export type BillingCatalogKind = "subscription" | "credit_pack";
export type BillingCheckoutStatus =
  | "pending"
  | "open"
  | "processing"
  | "completed"
  | "expired"
  | "failed";

export type CreditReservationState =
  | "reserved"
  | "settled"
  | "refunded"
  | "partially_refunded";

export type CreditLedgerEntryType =
  | "subscription_grant"
  | "pack_purchase"
  | "reservation_debit"
  | "reservation_refund"
  | "early_exit_rebate"
  | "subscription_expired"
  | "admin_grant"
  | "admin_adjustment";

export interface BillingCheckoutRequestParams {
  catalogItemId: string;
  catalogKey: string;
  kind: BillingCatalogKind;
  stripePriceId: string;
  stripeCustomerId: string;
  successUrl: string;
  cancelUrl: string;
  integrationIdentifier: string;
  managedPaymentsEnabled: boolean;
  /** Actual Stripe Checkout Session expiration ISO timestamp persisted once Stripe issues the session. */
  stripeSessionExpiresAt?: string | null;
  /** Set when local account teardown expires an open Stripe session before remote expiration finishes. */
  needsRemoteExpire?: boolean;
  /** ISO timestamp once Stripe confirms the checkout session is expired or no longer open. */
  remoteExpiredAt?: string | null;
}

export const billingCatalogItems = pgTable(
  "billing_catalog_items",
  {
    id: text("id").primaryKey(),
    catalogKey: text("catalog_key").notNull(),
    stripeMode: text("stripe_mode").$type<StripeMode>().notNull(),
    kind: text("kind").$type<BillingCatalogKind>().notNull(),
    planId: text("plan_id"),
    name: text("name").notNull(),
    description: text("description").notNull(),
    stripeProductId: text("stripe_product_id").notNull(),
    stripePriceId: text("stripe_price_id").notNull(),
    unitAmountCents: integer("unit_amount_cents").notNull(),
    currency: text("currency").notNull().default("usd"),
    creditsGranted: integer("credits_granted").notNull(),
    rolloverCapMultiplier: integer("rollover_cap_multiplier").notNull().default(2),
    activeForCheckout: boolean("active_for_checkout").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("billing_catalog_items_mode_price_idx").on(
      t.stripeMode,
      t.stripePriceId,
    ),
    uniqueIndex("billing_catalog_items_active_key_idx")
      .on(t.stripeMode, t.catalogKey)
      .where(sql`${t.activeForCheckout} = true`),
    check("billing_catalog_items_mode_check", sql`${t.stripeMode} IN ('test', 'live')`),
    check(
      "billing_catalog_items_kind_check",
      sql`${t.kind} IN ('subscription', 'credit_pack')`,
    ),
    check("billing_catalog_items_amount_check", sql`${t.unitAmountCents} >= 0`),
    check("billing_catalog_items_credits_check", sql`${t.creditsGranted} >= 0`),
    check(
      "billing_catalog_items_rollover_check",
      sql`${t.rolloverCapMultiplier} >= 1`,
    ),
  ],
);

export const billingCustomers = pgTable(
  "billing_customers",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    stripeMode: text("stripe_mode").$type<StripeMode>().notNull(),
    stripeCustomerId: text("stripe_customer_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.stripeMode] }),
    unique("billing_customers_mode_customer_unique").on(
      t.stripeMode,
      t.stripeCustomerId,
    ),
    check("billing_customers_mode_check", sql`${t.stripeMode} IN ('test', 'live')`),
  ],
);

export const billingCheckoutOperations = pgTable(
  "billing_checkout_operations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    stripeMode: text("stripe_mode").$type<StripeMode>().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    catalogItemId: text("catalog_item_id")
      .notNull()
      .references(() => billingCatalogItems.id),
    kind: text("kind").$type<BillingCatalogKind>().notNull(),
    expectedAmountCents: integer("expected_amount_cents").notNull(),
    expectedCurrency: text("expected_currency").notNull(),
    creditsGranted: integer("credits_granted").notNull(),
    requestParams: jsonb("request_params")
      .$type<BillingCheckoutRequestParams>()
      .notNull(),
    stripeSessionId: text("stripe_session_id"),
    stripeSessionUrl: text("stripe_session_url"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    stripeSubscriptionId: text("stripe_subscription_id"),
    status: text("status")
      .$type<BillingCheckoutStatus>()
      .notNull()
      .default("pending"),
    fulfilledAt: timestamp("fulfilled_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("billing_checkout_ops_user_idem_unique").on(
      t.userId,
      t.idempotencyKey,
    ),
    uniqueIndex("billing_checkout_ops_mode_session_idx")
      .on(t.stripeMode, t.stripeSessionId)
      .where(sql`${t.stripeSessionId} IS NOT NULL`),
    index("billing_checkout_ops_user_created_idx").on(t.userId, t.createdAt),
    check(
      "billing_checkout_ops_mode_check",
      sql`${t.stripeMode} IN ('test', 'live')`,
    ),
    check(
      "billing_checkout_ops_kind_check",
      sql`${t.kind} IN ('subscription', 'credit_pack')`,
    ),
    check(
      "billing_checkout_ops_status_check",
      sql`${t.status} IN ('pending', 'open', 'processing', 'completed', 'expired', 'failed')`,
    ),
  ],
);

export const billingSubscriptions = pgTable(
  "billing_subscriptions",
  {
    stripeSubscriptionId: text("stripe_subscription_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    stripeMode: text("stripe_mode").$type<StripeMode>().notNull(),
    stripeCustomerId: text("stripe_customer_id").notNull(),
    stripeProductId: text("stripe_product_id").notNull(),
    stripePriceId: text("stripe_price_id").notNull(),
    planId: text("plan_id").notNull(),
    status: text("status").notNull(),
    currentPeriodStart: timestamp("current_period_start", {
      withTimezone: true,
      mode: "string",
    }),
    currentPeriodEnd: timestamp("current_period_end", {
      withTimezone: true,
      mode: "string",
    }),
    cancelAt: timestamp("cancel_at", { withTimezone: true, mode: "string" }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    canceledAt: timestamp("canceled_at", { withTimezone: true, mode: "string" }),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("billing_subscriptions_user_mode_idx").on(t.userId, t.stripeMode),
    index("billing_subscriptions_customer_idx").on(
      t.stripeMode,
      t.stripeCustomerId,
    ),
    check(
      "billing_subscriptions_mode_check",
      sql`${t.stripeMode} IN ('test', 'live')`,
    ),
  ],
);

export const billingCompPasses = pgTable(
  "billing_comp_passes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    planId: text("plan_id").notNull().default("game_master"),
    months: integer("months").notNull(),
    creditsGranted: integer("credits_granted").notNull().default(0),
    startsAt: timestamp("starts_at", { withTimezone: true, mode: "string" }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
    grantedByUserId: text("granted_by_user_id")
      .notNull()
      .references(() => users.id),
    reason: text("reason").notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
    revokedByUserId: text("revoked_by_user_id").references(() => users.id),
    revokedReason: text("revoked_reason"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("billing_comp_passes_user_active_idx")
      .on(t.userId, t.expiresAt)
      .where(sql`${t.revokedAt} IS NULL`),
    index("billing_comp_passes_user_created_idx").on(t.userId, t.createdAt),
    check("billing_comp_passes_plan_check", sql`${t.planId} = 'game_master'`),
    check(
      "billing_comp_passes_months_check",
      sql`${t.months} >= 1 AND ${t.months} <= 36`,
    ),
    check("billing_comp_passes_credits_check", sql`${t.creditsGranted} >= 0`),
    check("billing_comp_passes_window_check", sql`${t.expiresAt} > ${t.startsAt}`),
  ],
);

export const billingWebhookEvents = pgTable(
  "billing_webhook_events",
  {
    stripeEventId: text("stripe_event_id").primaryKey(),
    stripeMode: text("stripe_mode").$type<StripeMode>().notNull(),
    eventType: text("event_type").notNull(),
    objectId: text("object_id"),
    payloadHash: text("payload_hash").notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("billing_webhook_events_type_idx").on(t.eventType, t.processedAt),
    check(
      "billing_webhook_events_mode_check",
      sql`${t.stripeMode} IN ('test', 'live')`,
    ),
  ],
);

export const creditReservations = pgTable(
  "credit_reservations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    reason: text("reason").notNull(),
    totalCredits: integer("total_credits").notNull(),
    monthlyDebited: integer("monthly_debited").notNull().default(0),
    purchasedDebited: integer("purchased_debited").notNull().default(0),
    monthlyDebitedMillicredits: bigint("monthly_debited_millicredits", { mode: "number" })
      .notNull()
      .default(0),
    purchasedDebitedMillicredits: bigint("purchased_debited_millicredits", { mode: "number" })
      .notNull()
      .default(0),
    refundedMonthly: integer("refunded_monthly").notNull().default(0),
    refundedPurchased: integer("refunded_purchased").notNull().default(0),
    refundedMonthlyMillicredits: bigint("refunded_monthly_millicredits", { mode: "number" })
      .notNull()
      .default(0),
    refundedPurchasedMillicredits: bigint("refunded_purchased_millicredits", { mode: "number" })
      .notNull()
      .default(0),
    state: text("state")
      .$type<CreditReservationState>()
      .notNull()
      .default("reserved"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true, mode: "string" }),
  },
  (t) => [
    index("credit_reservations_user_state_idx").on(
      t.userId,
      t.state,
      t.createdAt,
    ),
    check("credit_reservations_total_pos", sql`${t.totalCredits} > 0`),
    check("credit_reservations_monthly_nn", sql`${t.monthlyDebited} >= 0`),
    check("credit_reservations_purchased_nn", sql`${t.purchasedDebited} >= 0`),
    check(
      "credit_reservations_split_sum",
      sql`${t.monthlyDebited} + ${t.purchasedDebited} = ${t.totalCredits}`,
    ),
    check(
      "credit_reservations_mc_split_sum",
      sql`${t.monthlyDebitedMillicredits} + ${t.purchasedDebitedMillicredits} = (${t.totalCredits}::bigint * 1000)`,
    ),
    check(
      "credit_reservations_refund_bounds",
      sql`${t.refundedMonthly} >= 0 AND ${t.refundedMonthly} <= ${t.monthlyDebited} AND ${t.refundedPurchased} >= 0 AND ${t.refundedPurchased} <= ${t.purchasedDebited} AND ${t.refundedMonthlyMillicredits} >= 0 AND ${t.refundedMonthlyMillicredits} <= ${t.monthlyDebitedMillicredits} AND ${t.refundedPurchasedMillicredits} >= 0 AND ${t.refundedPurchasedMillicredits} <= ${t.purchasedDebitedMillicredits}`,
    ),
    check(
      "credit_reservations_state_check",
      sql`${t.state} IN ('reserved', 'settled', 'refunded', 'partially_refunded')`,
    ),
  ],
);

/**
 * Default False Floor LLC sandbox (`acct_1Ulw3R2QlHmoCOWy`) Stripe catalog rows.
 * Used as fixtures in test-utils setupTestDB().
 */
export const DEFAULT_SANDBOX_BILLING_CATALOG_ITEMS: ReadonlyArray<
  typeof billingCatalogItems.$inferInsert
> = [
  {
    id: "test:game_master_monthly",
    catalogKey: "game_master_monthly",
    stripeMode: "test",
    kind: "subscription",
    planId: "game_master",
    name: "Game Master Pass",
    description:
      "Monthly subscription with 1,900 House Credits/mo (2x capped rollover), Pro model access, up to 10 agents, and upgraded reviews.",
    stripeProductId: "prod_VnYJVwKOeCdaJN",
    stripePriceId: "price_1UlxCX2QlHmoCOWyE7gexo0W",
    unitAmountCents: 1900,
    currency: "usd",
    creditsGranted: 1900,
    rolloverCapMultiplier: 2,
    activeForCheckout: true,
    sortOrder: 10,
  },
  {
    id: "test:credit_pack_500",
    catalogKey: "credit_pack_500",
    stripeMode: "test",
    kind: "credit_pack",
    planId: null,
    name: "Starter Credit Pack",
    description: "500 non-expiring House Credits. No subscription required.",
    stripeProductId: "prod_VnYJXBu6mJMHd1",
    stripePriceId: "price_1UlxCZ2QlHmoCOWyATYMSGR6",
    unitAmountCents: 500,
    currency: "usd",
    creditsGranted: 500,
    rolloverCapMultiplier: 1,
    activeForCheckout: true,
    sortOrder: 20,
  },
  {
    id: "test:credit_pack_1000",
    catalogKey: "credit_pack_1000",
    stripeMode: "test",
    kind: "credit_pack",
    planId: null,
    name: "Game Night Credit Pack",
    description: "1,000 non-expiring House Credits. No subscription required.",
    stripeProductId: "prod_VnYJvNi3BmwUPe",
    stripePriceId: "price_1UlxCa2QlHmoCOWy3bs3GW01",
    unitAmountCents: 1000,
    currency: "usd",
    creditsGranted: 1000,
    rolloverCapMultiplier: 1,
    activeForCheckout: true,
    sortOrder: 30,
  },
  {
    id: "test:credit_pack_2600",
    catalogKey: "credit_pack_2600",
    stripeMode: "test",
    kind: "credit_pack",
    planId: null,
    name: "Host Credit Pack",
    description:
      "2,600 non-expiring House Credits (+4% bonus). No subscription required.",
    stripeProductId: "prod_VnYJi0EKlHhu7M",
    stripePriceId: "price_1UlxCb2QlHmoCOWy2AeNkIgh",
    unitAmountCents: 2500,
    currency: "usd",
    creditsGranted: 2600,
    rolloverCapMultiplier: 1,
    activeForCheckout: true,
    sortOrder: 40,
  },
  {
    id: "test:credit_pack_5500",
    catalogKey: "credit_pack_5500",
    stripeMode: "test",
    kind: "credit_pack",
    planId: null,
    name: "Producer Credit Pack",
    description:
      "5,500 non-expiring House Credits (+10% bonus). No subscription required.",
    stripeProductId: "prod_VnYJF0IE9VzF42",
    stripePriceId: "price_1UlxCc2QlHmoCOWyvZ9vMjwr",
    unitAmountCents: 5000,
    currency: "usd",
    creditsGranted: 5500,
    rolloverCapMultiplier: 1,
    activeForCheckout: true,
    sortOrder: 50,
  },
];
