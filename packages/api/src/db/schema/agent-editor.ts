import { sql } from "drizzle-orm";
import { pgTable, text, integer, uniqueIndex, timestamp, index, jsonb } from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";
import { agentProfiles } from "./agents.js";

/** Owner-requested missing visual preparation. Bodies remain in private object storage. */
/** Account drafts keep large editable documents in private object storage. */
export const agentEditorDrafts = pgTable("agent_editor_drafts", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id),
  scope: text("scope").notNull(),
  name: text("name").notNull(),
  document: payloadColumn("document_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  version: integer("version").notNull().default(1),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, table => [uniqueIndex("agent_editor_drafts_owner_scope").on(table.userId, table.scope), ...payloadChecks("agent_editor_drafts", { document: [table.document, "json-gzip"] })]);

export const characterReferenceJobs = pgTable("character_reference_jobs", {
  id: text("id").primaryKey(), userId: text("user_id").notNull().references(() => users.id),
  agentId: text("agent_id").references(() => agentProfiles.id), draftScope: text("draft_scope"),
  requestHash: text("request_hash").notNull(),
  input: payloadColumn("input_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  result: payloadColumn("result_object", "json-gzip").$type<StoredPayload<Record<string, unknown>>>(),
  status: text("status").notNull().default("queued"), stage: text("stage").notNull().default("image"),
  leaseId: text("lease_id"), leaseUntil: text("lease_until"), error: text("error"), errorCode: text("error_code"),
  queuedAt: timestamp("queued_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  createdAt: text("created_at").notNull().default(sql`now()::text`), updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, table => [index("character_reference_jobs_owner_status").on(table.userId,table.status,table.createdAt),...payloadChecks("character_reference_jobs", { input: [table.input, "json-gzip"], result: [table.result, "json-gzip"] })]);

export const agentVisualUpdates = pgTable("agent_visual_updates", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id),
  agentId: text("agent_id").notNull().references(() => agentProfiles.id, { onDelete: "cascade" }),
  sourceUpdatedAt: text("source_updated_at").notNull(),
  sourceContentId: text("source_content_id"),
  input: payloadColumn("input_object", "json-gzip").notNull().$type<StoredPayload<typeof agentProfiles.$inferSelect>>(),
  checkpoint: payloadColumn("checkpoint_object", "json-gzip").notNull().$type<StoredPayload<Partial<typeof agentProfiles.$inferSelect>>>(),
  status: text("status").notNull().$type<"queued" | "processing" | "failed" | "conflict" | "completed" | "held">(),
  stage: text("stage").notNull().$type<"details" | "body" | "head" | "portrait" | "saving">(),
  attempt: integer("attempt").notNull().default(0),
  leaseId: text("lease_id"),
  leaseUntil: text("lease_until"),
  errorCode: text("error_code"),
  resultRevisionId: text("result_revision_id"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, table => [
  index("agent_visual_updates_agent_idx").on(table.agentId, table.createdAt),
  uniqueIndex("agent_visual_updates_active_idx").on(table.agentId).where(sql`${table.status} IN ('queued','processing')`),
  ...payloadChecks("agent_visual_updates", { input: [table.input,"json-gzip"], checkpoint: [table.checkpoint,"json-gzip"] }),
]);

/** A requested destination survives moderation; this record never reserves a seat. */
export const agentEntryIntents = pgTable("agent_entry_intents", {
  agentId: text("agent_id").primaryKey().references(() => agentProfiles.id),
  userId: text("user_id").notNull().references(() => users.id),
  intent: jsonb("intent").notNull().$type<{flow:"join_game";gameId:string}|{flow:"daily_free";seasonId:string;season?:string}>(),
});
