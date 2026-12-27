import { sql } from "drizzle-orm";
import { pgTable, boolean, bigint, numeric, check, uuid, text, timestamp, index } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";

export const signupBucket = pgTable("signup_bucket", {
  id: boolean("id").primaryKey().default(true),
  rate: bigint("rate", { mode: "number" }).notNull(),
  balance: numeric("balance", { precision: 24, scale: 0 }).notNull(),
  updatedMs: bigint("updated_ms", { mode: "bigint" }).notNull(),
}, table => [
  check("signup_bucket_id_check", sql`${table.id}`),
  check("signup_bucket_rate_check", sql`${table.rate} BETWEEN 1 AND 9007199254740991`),
  check("signup_bucket_balance_check", sql`${table.balance} >= 0`),
]);

export const signupCampaigns = pgTable("signup_campaigns", {
  id: uuid("id").primaryKey().defaultRandom(),
  label: text("label").notNull(),
  linkDigest: text("link_digest").notNull().unique(),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
  closedAt: timestamp("closed_at", { withTimezone: true }),
}, table => [check("signup_campaigns_check", sql`${table.startsAt} < ${table.endsAt}`)]);

export const signupCampaignSessions = pgTable("signup_campaign_sessions", {
  digest: text("digest").primaryKey(),
  campaignId: uuid("campaign_id").notNull().references(() => signupCampaigns.id),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, table => [index("signup_campaign_sessions_expiry").on(table.expiresAt)]);

export const signupHumanProofs = pgTable("signup_human_proofs", {
  digest: text("digest").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, table => [index("signup_human_proofs_expiry").on(table.expiresAt)]);

// ---------------------------------------------------------------------------
// Invite Codes
// ---------------------------------------------------------------------------

export const inviteCodes = pgTable("invite_codes", {
  id: text("id").primaryKey(), // UUID
  code: text("code").notNull().unique(), // 8-char alphanumeric code
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id), // User who owns/generated this code
  usedById: text("used_by_id").references(() => users.id), // User who redeemed it
  usedAt: text("used_at"), // Timestamp when redeemed
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
});

// ---------------------------------------------------------------------------
// App Settings (global key-value config)
// ---------------------------------------------------------------------------

export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(), // JSON-encoded value
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
});
