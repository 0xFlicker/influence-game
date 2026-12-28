import { sql } from "drizzle-orm";
import { pgTable, text, uuid, timestamp, uniqueIndex, boolean, index, integer } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";

/** Stable analytics identity with no public profile route. */
export const houseShareAccounts = pgTable("house_share_accounts", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  analyticsId: uuid("analytics_id").defaultRandom().notNull().unique(),
});

/** Immutable public share coordinates, never an authorization grant. */
export const houseShareLinks = pgTable("house_share_links", {
  code: text("code").primaryKey(),
  path: text("path").notNull(),
  ownerId: text("owner_id").references(() => users.id, { onDelete: "set null" }),
  analyticsId: uuid("analytics_id").unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex("house_share_links_path_unique").on(table.path).where(sql`${table.analyticsId} IS NULL`),
  uniqueIndex("house_share_links_owner_path_unique").on(table.ownerId, table.path).where(sql`${table.ownerId} IS NOT NULL`),
]);

/** One eligible browser navigation. The receipt carries no visitor identity. */
export const houseShareOpens = pgTable("house_share_opens", {
  id: uuid("id").primaryKey(),
  linkCode: text("link_code").notNull().references(() => houseShareLinks.code),
  openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
  claimed: boolean("claimed").notNull().default(false),
}, table => [index("house_share_opens_link_idx").on(table.linkCode)]);

export const houseShareRateLimits = pgTable("house_share_rate_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull(),
  resetAt: timestamp("reset_at", { withTimezone: true }).notNull(),
}, table => [index("house_share_rate_limits_expiry").on(table.resetAt)]);
