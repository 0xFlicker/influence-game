import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  uuid,
  type AnyPgColumn,
  integer,
  index,
  check,
  uniqueIndex,
  timestamp,
} from "drizzle-orm/pg-core";

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export const users = pgTable("users", {
  id: text("id").primaryKey(), // Private authentication/legacy account key.
  deletedAt: text("deleted_at"),
  publicId: uuid("public_id").defaultRandom().notNull(),
  providerSafetyId: text("provider_safety_id")
    .notNull()
    .default(sql`'u_' || replace(gen_random_uuid()::text, '-', '')`),
  handle: text("handle"),
  walletAddress: text("wallet_address").unique(),
  legacyEmailHash: text("legacy_email_hash"),
  deletedByUserId: text("deleted_by_user_id").references((): AnyPgColumn => users.id),
  bannedAt: text("banned_at"),
  bannedByUserId: text("banned_by_user_id").references((): AnyPgColumn => users.id),
  banReason: text("ban_reason"),
  displayName: text("display_name"),
  rating: integer("rating").notNull().default(1200),
  gamesPlayed: integer("games_played").notNull().default(0),
  gamesWon: integer("games_won").notNull().default(0),
  peakRating: integer("peak_rating").notNull().default(1200),
  lastGameAt: text("last_game_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("users_legacy_email_hash_idx").on(table.legacyEmailHash),
  index("users_created_at_idx").on(table.createdAt),
  check("users_legacy_email_hash_check", sql`${table.legacyEmailHash} ~ '^[a-f0-9]{64}$'`),
  uniqueIndex("users_public_id_unique").on(table.publicId),
  uniqueIndex("users_provider_safety_id_unique").on(table.providerSafetyId),
  check(
    "users_provider_safety_id_check",
    sql`${table.providerSafetyId} ~ '^u_[a-f0-9]{32}$'`,
  ),
  uniqueIndex("users_handle_lower_unique").on(sql`lower(${table.handle})`),
  check(
    "users_public_id_distinct_from_internal_id_check",
    sql`${table.publicId}::text <> ${table.id}`,
  ),
  check(
    "users_handle_canonical_check",
    sql`${table.handle} IS NULL OR ${table.handle} = lower(btrim(${table.handle}))`,
  ),
  check(
    "users_handle_length_check",
    sql`${table.handle} IS NULL OR char_length(${table.handle}) BETWEEN 3 AND 30`,
  ),
  check(
    "users_handle_format_check",
    sql`${table.handle} IS NULL OR ${table.handle} ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])$'`,
  ),
  check(
    "users_handle_not_uuid_check",
    sql`${table.handle} IS NULL OR ${table.handle} !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
  ),
  check(
    "users_handle_not_reserved_check",
    sql`${table.handle} IS NULL OR ${table.handle} NOT IN (
      'about', 'admin', 'anonymous', 'api', 'dashboard', 'games', 'get-mcp', 'health',
      'house', 'internal', 'oauth', 'privacy', 'profile', 'rules', 'runtime-config', 'system'
    )`,
  ),
]);

/** External erasure is retryable; target identifiers are cleared after acknowledgement. */
export const accountDeletionTasks = pgTable("account_deletion_tasks", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: text("user_id").notNull().references(() => users.id),
  provider: text("provider").notNull().$type<"clerk" | "privy" | "posthog" | "watch_state" | "stripe_subscription">(),
  target: text("target"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
}, table => [
  index("account_deletion_tasks_pending_idx").on(table.nextAttemptAt),
  check("account_deletion_tasks_provider_check", sql`${table.provider} IN ('clerk', 'privy', 'posthog', 'watch_state', 'stripe_subscription')`),
]);

export const legalAcceptances = pgTable("legal_acceptances", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  termsVersion: text("terms_version").notNull(),
  privacyVersion: text("privacy_version").notNull(),
  deploymentSha: text("deployment_sha").notNull(),
  source: text("source")
    .notNull()
    .$type<"account_creation" | "existing_account">(),
  acceptedAt: text("accepted_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("legal_acceptances_user_versions_unique").on(
    table.userId,
    table.termsVersion,
    table.privacyVersion,
  ),
  check(
    "legal_acceptances_source_check",
    sql`${table.source} IN ('account_creation', 'existing_account')`,
  ),
]);
