import { sql } from "drizzle-orm";
import { pgTable, uuid, text, uniqueIndex, index, check, jsonb, doublePrecision } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";

export type AuthenticationProvider = "privy" | "clerk" | "farcaster";

export const authenticationCredentials = pgTable("authentication_credentials", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  provider: text("provider").notNull().$type<AuthenticationProvider>(),
  providerSubject: text("provider_subject").notNull(),
  loginWalletAddress: text("login_wallet_address"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  retiredAt: text("retired_at"),
}, (table) => [
  uniqueIndex("authentication_credentials_provider_subject_unique")
    .on(table.provider, table.providerSubject),
  index("authentication_credentials_active_user_id_idx")
    .on(table.userId)
    .where(sql`${table.retiredAt} IS NULL`),
  check(
    "authentication_credentials_provider_check",
    sql`${table.provider} IN ('privy', 'clerk', 'farcaster')`,
  ),
]);

export type VerifiedEmailClaimState = "active" | "conflict";

export const verifiedEmailClaims = pgTable("verified_email_claims", {
  emailHash: text("email_hash").primaryKey(),
  userId: text("user_id")
    .references(() => users.id, { onDelete: "restrict" }),
  state: text("state").notNull().$type<VerifiedEmailClaimState>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("verified_email_claims_active_user_id_unique")
    .on(table.userId)
    .where(sql`${table.state} = 'active'`),
  check(
    "verified_email_claims_state_check",
    sql`${table.state} IN ('active', 'conflict')`,
  ),
  check(
    "verified_email_claims_state_user_check",
    sql`(
      (${table.state} = 'active' AND ${table.userId} IS NOT NULL)
      OR (${table.state} = 'conflict' AND ${table.userId} IS NULL)
    )`,
  ),
  check(
    "verified_email_claims_email_hash_check",
    sql`${table.emailHash} ~ '^[a-f0-9]{64}$'`,
  ),
]);

export type BannedIdentityKind = "clerk" | "privy" | "farcaster" | "email_hash";

export const bannedIdentities = pgTable("banned_identities", {
  id: uuid("id").defaultRandom().primaryKey(),
  kind: text("kind").notNull().$type<BannedIdentityKind>(),
  value: text("value").notNull(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  reason: text("reason").notNull(),
  bannedByUserId: text("banned_by_user_id")
    .notNull()
    .references(() => users.id),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  revokedAt: text("revoked_at"),
  revokedByUserId: text("revoked_by_user_id").references(() => users.id),
}, (table) => [
  uniqueIndex("banned_identities_active_kind_value_unique")
    .on(table.kind, table.value)
    .where(sql`${table.revokedAt} IS NULL`),
  index("banned_identities_user_id_idx").on(table.userId),
  check(
    "banned_identities_kind_check",
    sql`${table.kind} IN ('clerk', 'privy', 'farcaster', 'email_hash')`,
  ),
  check(
    "banned_identities_value_nonempty_check",
    sql`btrim(${table.value}) <> ''`,
  ),
  check(
    "banned_identities_reason_nonempty_check",
    sql`btrim(${table.reason}) <> ''`,
  ),
]);

export type PublicIdentityModerationSurface = "signup_gate" | "onboarding" | "profile_edit";

export type PublicIdentityModerationOutcome = "rejected" | "unavailable";

export const publicIdentityModerationEvents = pgTable("public_identity_moderation_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  surface: text("surface").notNull().$type<PublicIdentityModerationSurface>(),
  outcome: text("outcome").notNull().$type<PublicIdentityModerationOutcome>(),
  attemptedDisplayName: text("attempted_display_name"),
  attemptedHandle: text("attempted_handle"),
  flaggedCategories: jsonb("flagged_categories").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  maxCategoryScore: doublePrecision("max_category_score"),
  failureReason: text("failure_reason"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("public_identity_moderation_events_created_at_idx").on(table.createdAt, table.id),
  index("public_identity_moderation_events_user_id_created_at_idx").on(table.userId, table.createdAt),
  check(
    "public_identity_moderation_events_surface_check",
    sql`${table.surface} IN ('signup_gate', 'onboarding', 'profile_edit')`,
  ),
  check(
    "public_identity_moderation_events_outcome_check",
    sql`${table.outcome} IN ('rejected', 'unavailable')`,
  ),
]);
