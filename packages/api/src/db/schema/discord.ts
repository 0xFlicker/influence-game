import { sql } from "drizzle-orm";
import { pgTable, uuid, text, boolean, integer, timestamp, index, check, unique } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { games } from "./games.js";

/** Community identity only: Discord is not an account login/recovery credential. */
export const discordConnections = pgTable("discord_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "restrict" }).unique(),
  discordId: text("discord_id").notNull().unique(),
  username: text("username").notNull(),
  guildId: text("guild_id").notNull(),
  disconnecting: boolean("disconnecting").notNull().default(false),
  revision: integer("revision").notNull().default(1),
  deliveredRevision: integer("delivered_revision").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lease: uuid("lease"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  lastError: text("last_error"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow(),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
}, table => [
  index("discord_connections_pending_idx").on(table.nextAttemptAt),
  check("discord_connections_snowflakes", sql`${table.discordId} ~ '^[0-9]{17,20}$' AND ${table.guildId} ~ '^[0-9]{17,20}$'`),
  check("discord_connections_revisions", sql`${table.revision} > 0 AND ${table.deliveredRevision} >= 0 AND ${table.deliveredRevision} <= ${table.revision}`),
]);

export const discordVerificationAttempts = pgTable("discord_verification_attempts", {
  stateHash: text("state_hash").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  nonceHash: text("nonce_hash").notNull(),
  applicationId: text("application_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  guildId: text("guild_id").notNull(),
  status: text("status").notNull().$type<"pending" | "exchanging" | "verified" | "confirmed">(),
  discordId: text("discord_id"),
  username: text("username"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, table => [
  index("discord_verification_attempts_user_idx").on(table.userId),
  check("discord_verification_attempts_status", sql`${table.status} IN ('pending','exchanging','verified','confirmed')`),
]);

export const discordConnectionAudit = pgTable("discord_connection_audit", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  discordId: text("discord_id").notNull(),
  action: text("action").notNull().$type<"connected" | "refresh" | "disconnect" | "removed">(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [check("discord_connection_audit_action", sql`${table.action} IN ('connected','refresh','disconnect','removed')`)]);

export const discordAnnouncementJobs = pgTable("discord_announcement_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  kind: text("kind").notNull().$type<"start" | "finish">(),
  channelId: text("channel_id").notNull(),
  state: text("state").notNull().$type<"pending" | "sending" | "posted" | "suppressed" | "failed" | "unconfirmed">().default("pending"),
  lease: uuid("lease"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  messageId: text("message_id"),
}, table => [
  unique("discord_announcement_job_transition_unique").on(table.gameId, table.kind),
  check("discord_announcement_job_kind_check", sql`${table.kind} IN ('start', 'finish')`),
  check("discord_announcement_job_state_check", sql`${table.state} IN ('pending', 'sending', 'posted', 'suppressed', 'failed', 'unconfirmed')`),
  check("discord_announcement_job_receipt_check", sql`(${table.state} = 'posted') = (${table.messageId} IS NOT NULL)`),
  index("discord_announcement_job_pending_idx").on(table.channelId, table.nextAttemptAt, table.createdAt).where(sql`${table.state} = 'pending'`),
  index("discord_announcement_job_sending_idx").on(table.channelId, table.leaseUntil).where(sql`${table.state} = 'sending'`),
]);
