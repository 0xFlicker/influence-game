import { sql } from "drizzle-orm";
import { pgTable, text, boolean, integer, timestamp, uniqueIndex, index, check } from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { agentProfiles } from "./agents.js";
import { games } from "./games.js";

/** Optional immutable derivatives; never game execution authority. */
export const characterCutouts = pgTable("character_cutouts", {
  id: text("id").primaryKey(),
  privateSource: boolean("private_source").notNull().default(false),
  sourceHash: text("source_hash").notNull(),
  recipe: text("recipe").notNull(),
  source: payloadColumn("source_object", "binary").notNull().$type<StoredPayload<Buffer>>(),
  image: payloadColumn("image_object", "binary").$type<StoredPayload<Buffer>>(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  status: text("status").$type<"pending" | "submitted" | "running" | "ready" | "failed">().notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  tokenHash: text("token_hash"),
  leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "date" }),
  batchJobId: text("batch_job_id"),
  error: text("error"),
  artSavedAt: timestamp("art_saved_at", { withTimezone: true, mode: "date" }),
  artSaveAttemptedAt: timestamp("art_save_attempted_at", { withTimezone: true, mode: "date" }),
  saveError: text("save_error"),
  readyAt: timestamp("ready_at", { withTimezone: true, mode: "date" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
}, table => [
  uniqueIndex("character_cutouts_source_recipe").on(table.sourceHash, table.recipe),
  index("character_cutouts_status").on(table.status, table.leaseUntil),
  check("character_cutouts_state", sql`${table.status} IN ('pending','submitted','running','ready','failed') AND (${table.status} <> 'ready' OR ${table.image} IS NOT NULL)`),
  ...payloadChecks("character_cutouts", { source: [table.source, "binary"], image: [table.image, "binary"] }),
]);

export const characterCutoutDemands = pgTable("character_cutout_demands", {
  id: text("id").primaryKey(),
  gameId: text("game_id").references(() => games.id, { onDelete: "cascade" }),
  agentProfileId: text("agent_profile_id").references(() => agentProfiles.id, { onDelete: "cascade" }),
  playerId: text("player_id").notNull(),
  sourceKey: text("source_key").notNull(),
  recipe: text("recipe").notNull(),
  cutoutId: text("cutout_id").references(() => characterCutouts.id),
  error: text("error"),
  preparationAttemptedAt: timestamp("preparation_attempted_at", { withTimezone: true, mode: "date" }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
}, table => [
  uniqueIndex("character_cutout_demands_source").on(table.gameId, table.playerId, table.sourceKey, table.recipe),
  uniqueIndex("character_cutout_demands_agent_source").on(table.agentProfileId, table.sourceKey, table.recipe),
  check("character_cutout_demands_owner", sql`(${table.gameId} IS NULL) <> (${table.agentProfileId} IS NULL)`),
]);
