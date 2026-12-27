import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  bigint,
  timestamp,
  boolean,
  integer,
  check,
  uuid,
  index,
  jsonb,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { games } from "./games.js";

export const creditAccounts = pgTable("credit_accounts", {
  userId: text("user_id").primaryKey(),
  tier: text("tier").notNull().default("free").$type<import("@influence/engine/credit-metering").CreditTier>(),
  billingMode: text("billing_mode").notNull().default("credit_enforced").$type<import("@influence/engine/credit-metering").CreditBillingMode>(),
  purchasedMillicredits: bigint("purchased_millicredits", { mode: "number" }).notNull().default(0),
  grantMillicredits: bigint("grant_millicredits", { mode: "number" }).notNull().default(0),
  heldMillicredits: bigint("held_millicredits", { mode: "number" }).notNull().default(0),
  monthlyAllowanceMillicredits: bigint("monthly_allowance_millicredits", { mode: "number" }).notNull().default(0),
  periodStart: timestamp("period_start", { withTimezone: true }).notNull().defaultNow(),
  stripeCustomerId: text("stripe_customer_id"),
  paused: boolean("paused").notNull().default(false),
  protectedExpiredGrantMillicredits: bigint("protected_expired_grant_millicredits", { mode: "number" }).notNull().default(0),
  protectedExpiredGrantCutoffAt: timestamp("protected_expired_grant_cutoff_at", { withTimezone: true }),
  version: integer("version").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("credit_accounts_tier_check", sql`${table.tier} IN ('free', 'pro_viewer', 'producer')`),
  check("credit_accounts_billing_mode_check", sql`${table.billingMode} IN ('credit_enforced', 'admin_metered', 'exempt')`),
  check("credit_accounts_purchased_check", sql`${table.purchasedMillicredits} >= 0`),
  check("credit_accounts_grant_check", sql`${table.grantMillicredits} >= 0`),
  check("credit_accounts_held_check", sql`${table.heldMillicredits} >= 0`),
  check("credit_accounts_monthly_allowance_check", sql`${table.monthlyAllowanceMillicredits} >= 0`),
  check("credit_accounts_version_check", sql`${table.version} >= 0`),
]);

export const creditHolds = pgTable("credit_holds", {
  id: uuid("id").primaryKey().defaultRandom(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  userId: text("user_id").notNull(),
  studioSessionId: uuid("studio_session_id"),
  gameId: text("game_id").references(() => games.id, { onDelete: "set null" }),
  operationKind: text("operation_kind").notNull().$type<import("@influence/engine/credit-metering").CreditOperationKind>(),
  targetId: text("target_id").notNull(),
  heldMillicredits: bigint("held_millicredits", { mode: "number" }).notNull(),
  state: text("state").notNull().$type<import("@influence/engine/credit-metering").CreditHoldState>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  settledAt: timestamp("settled_at", { withTimezone: true }),
}, (table) => [
  index("credit_holds_user_session_state_idx").on(table.userId, table.studioSessionId, table.state),
  index("credit_holds_operation_target_idx").on(table.operationKind, table.targetId),
  check(
    "credit_holds_operation_kind_check",
    sql`${table.operationKind} IN ('visual_scene', 'audio_track', 'audio_clip_retake', 'render_export', 'render_trailer', 'house_cut', 'episode_name', 'studio_copilot')`,
  ),
  check("credit_holds_held_millicredits_check", sql`${table.heldMillicredits} >= 0`),
  check("credit_holds_state_check", sql`${table.state} IN ('held', 'captured', 'released', 'uncertain')`),
]);

export const creditLedgerEntries = pgTable("credit_ledger_entries", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  studioSessionId: uuid("studio_session_id"),
  holdId: uuid("hold_id").references(() => creditHolds.id, { onDelete: "restrict" }),
  gameId: text("game_id"),
  operationKind: text("operation_kind").notNull().$type<import("@influence/engine/credit-metering").CreditLedgerOperationKind>(),
  targetId: text("target_id").notNull(),
  entryType: text("entry_type").notNull().$type<import("@influence/engine/credit-metering").CreditLedgerEntryType>(),
  providerCostMicrousd: bigint("provider_cost_microusd", { mode: "number" }),
  billedMillicredits: bigint("billed_millicredits", { mode: "number" }).notNull(),
  unpriced: boolean("unpriced").notNull().default(false),
  pricingSource: text("pricing_source").notNull(),
  idempotencyKey: text("idempotency_key"),
  description: text("description"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  monthlyDeltaMillicredits: bigint("monthly_delta_millicredits", { mode: "number" }),
  purchasedDeltaMillicredits: bigint("purchased_delta_millicredits", { mode: "number" }),
  grantBalanceAfterMillicredits: bigint("grant_balance_after_millicredits", { mode: "number" }),
  purchasedBalanceAfterMillicredits: bigint("purchased_balance_after_millicredits", { mode: "number" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("credit_ledger_entries_user_session_created_idx").on(table.userId, table.studioSessionId, table.createdAt),
  index("credit_ledger_entries_user_created_idx").on(table.userId, table.createdAt),
  index("credit_ledger_entries_operation_target_idx").on(table.operationKind, table.targetId),
  uniqueIndex("credit_ledger_entries_hold_settlement_unique")
    .on(table.holdId)
    .where(sql`${table.holdId} IS NOT NULL AND ${table.entryType} IN ('debit', 'admin_telemetry')`),
  uniqueIndex("credit_ledger_entries_idempotency_key_unique")
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
  check(
    "credit_ledger_entries_operation_kind_check",
    sql`${table.operationKind} IN ('visual_scene', 'audio_track', 'audio_clip_retake', 'render_export', 'render_trailer', 'house_cut', 'episode_name', 'studio_copilot', 'subscription_grant', 'credit_pack', 'subscription_expiration', 'frontier_seat', 'custom_game_host', 'owner_learning_review', 'early_exit_rebate', 'admin_grant')`,
  ),
  check(
    "credit_ledger_entries_entry_type_check",
    sql`${table.entryType} IN ('purchase', 'grant', 'debit', 'refund', 'adjustment', 'admin_telemetry')`,
  ),
  check("credit_ledger_entries_provider_cost_check", sql`${table.providerCostMicrousd} IS NULL OR ${table.providerCostMicrousd} >= 0`),
]);
