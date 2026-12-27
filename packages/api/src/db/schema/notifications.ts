import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  boolean,
  timestamp,
  check,
  uuid,
  integer,
  index,
  jsonb,
  unique,
} from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { games } from "./games.js";

// ---------------------------------------------------------------------------
// Browser Push Notifications
// ---------------------------------------------------------------------------

export type GameResultsNotificationMode = "off" | "all" | "top_3" | "wins_only";

export type BrowserNotificationCategory =
  | "game_finished"
  | "seasonal_draw"
  | "review_ready"
  | "review_reminder";

export type BrowserNotificationDeliveryState =
  | "pending"
  | "sending"
  | "delivered"
  | "suppressed"
  | "failed";

export interface BrowserNotificationPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  category: BrowserNotificationCategory;
  suppressIfFocusedPath?: string;
}

export const userNotificationPreferences = pgTable("user_notification_preferences", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  browserPushEnabled: boolean("browser_push_enabled").notNull().default(true),
  gameResultsMode: text("game_results_mode").notNull().$type<GameResultsNotificationMode>().default("all"),
  seasonalDrawEnabled: boolean("seasonal_draw_enabled").notNull().default(true),
  reviewReadyEnabled: boolean("review_ready_enabled").notNull().default(true),
  reviewRemindersEnabled: boolean("review_reminders_enabled").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  check(
    "user_notification_preferences_game_results_mode_check",
    sql`${table.gameResultsMode} IN ('off', 'all', 'top_3', 'wins_only')`,
  ),
]);

export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  deviceLabel: text("device_label").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  lastDeliveredAt: timestamp("last_delivered_at", { withTimezone: true }),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  disabledAt: timestamp("disabled_at", { withTimezone: true }),
}, table => [
  index("push_subscriptions_active_user_idx").on(table.userId).where(sql`${table.disabledAt} IS NULL`),
]);

export const notificationDeliveries = pgTable("notification_deliveries", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  category: text("category").notNull().$type<BrowserNotificationCategory>(),
  dedupeKey: text("dedupe_key").notNull(),
  gameId: text("game_id").references(() => games.id, { onDelete: "set null" }),
  payloadJson: jsonb("payload_json").notNull().$type<BrowserNotificationPayload>(),
  state: text("state").notNull().$type<BrowserNotificationDeliveryState>().default("pending"),
  lease: uuid("lease"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  lastError: text("last_error"),
  deliveredSubscriptionIds: text("delivered_subscription_ids").array().notNull().default(sql`ARRAY[]::text[]`),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  unique("notification_deliveries_dedupe_unique").on(table.userId, table.category, table.dedupeKey),
  check(
    "notification_deliveries_category_check",
    sql`${table.category} IN ('game_finished', 'seasonal_draw', 'review_ready', 'review_reminder')`,
  ),
  check(
    "notification_deliveries_state_check",
    sql`${table.state} IN ('pending', 'sending', 'delivered', 'suppressed', 'failed')`,
  ),
  index("notification_deliveries_pending_idx")
    .on(table.nextAttemptAt, table.createdAt)
    .where(sql`${table.state} = 'pending'`),
  index("notification_deliveries_user_recent_idx")
    .on(table.userId, table.category, table.sentAt)
    .where(sql`${table.state} = 'delivered'`),
]);
