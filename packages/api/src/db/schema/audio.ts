import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  timestamp,
  uuid,
  boolean,
  type AnyPgColumn,
  doublePrecision,
  integer,
  index,
  uniqueIndex,
  check,
  unique,
  foreignKey,
  bigint,
} from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";
import { agentProfiles } from "./agents.js";
import { games } from "./games.js";

/** Voice selection is a presentation preference, separate from character revisions. */
export const agentVoices = pgTable("agent_voices", {
  agentProfileId: text("agent_profile_id").primaryKey().references(() => agentProfiles.id, { onDelete: "cascade" }),
  assignment: jsonb("assignment").notNull().$type<import("@influence/engine/voice-catalog").VoiceAssignment>(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const gameAudioTracks = pgTable("game_audio_tracks", {
  id: uuid("id").primaryKey().defaultRandom(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  mode: text("mode").notNull().$type<"live" | "backfill">(),
  coverage: text("coverage").notNull().default("full").$type<"full" | "partial">(),
  geminiDeliveryMode: text("gemini_delivery_mode").notNull().default("flex").$type<import("../../services/audio-provider.js").GeminiAudioDeliveryMode>(),
  geminiBatchState: jsonb("gemini_batch_state").$type<import("../../services/audio-gemini-batch.js").GeminiAudioBatchState | null>(),
  status: text("status").notNull().default("queued").$type<"queued" | "running" | "failed" | "ready">(),
  active: boolean("active").notNull().default(false),
  predecessorId: uuid("predecessor_id").references(():AnyPgColumn => gameAudioTracks.id),
  budgetUsd: doublePrecision("budget_usd").notNull(),
  reservedCharacters: integer("reserved_characters").notNull().default(0),
  voices: payloadColumn("voices_object", "json-gzip").notNull().$type<StoredPayload<Record<string, import("@influence/engine/voice-catalog").VoiceAssignment>>>(),
  manifest: payloadColumn("manifest_object", "json-gzip").$type<StoredPayload<import("../../services/audio-source.js").AudioSourceManifest>>(),
  throughEventSequence: integer("through_event_sequence").notNull().default(0),
  readyEventSequence: integer("ready_event_sequence").notNull().default(0),
  leaseId: uuid("lease_id"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  retryAfterAt: timestamp("retry_after_at", { withTimezone: true }),
  error: text("error"),
  createdById: text("created_by_id").references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  index("audio_tracks_game_idx").on(table.gameId),
  uniqueIndex("audio_tracks_active_unique").on(table.gameId).where(sql`${table.active}`),
  check("audio_tracks_budget",sql`${table.budgetUsd} >= 0 and ${table.budgetUsd} < 'Infinity'::float8`),
  check("audio_tracks_characters",sql`${table.reservedCharacters} >= 0`),
  check("audio_tracks_mode", sql`${table.mode} in ('live','backfill')`),
  check("audio_tracks_coverage_check", sql`${table.coverage} IN ('full', 'partial')`),
  check("audio_tracks_gemini_delivery_mode", sql`${table.geminiDeliveryMode} in ('flex','flex_fallback','standard','batch')`),
  check("audio_tracks_status", sql`${table.status} in ('queued','running','failed','ready')`),
  ...payloadChecks("game_audio_tracks", { voices: [table.voices, "json-gzip"], manifest: [table.manifest, "json-gzip"] }),
]);

/** Editorial retakes never replace canonical speeches or provider evidence. */
export const productionRetrospectiveRetakes = pgTable("production_retrospective_retakes", {
  id: uuid("id").primaryKey().defaultRandom(),
  gameId: text("game_id").notNull().references(() => games.id, {onDelete: "cascade"}),
  actorId: text("actor_id").notNull(),
  sourceEventSequence: integer("source_event_sequence").notNull(),
  sourceEventHash: text("source_event_hash").notNull(),
  trackId: uuid("track_id").notNull().unique().references(() => gameAudioTracks.id, {onDelete: "cascade"}),
  document: payloadColumn("document_object", "json-gzip").notNull().$type<StoredPayload<import("../../services/retrospective-retakes.js").RetrospectiveRetakeDocument>>(),
  publishedAt: timestamp("published_at", {withTimezone: true}),
  createdAt: timestamp("created_at", {withTimezone: true}).notNull().defaultNow(),
}, table => [
  index("retrospective_retakes_source_idx").on(table.gameId, table.sourceEventSequence, table.publishedAt),
  check("retrospective_retakes_source_check", sql`${table.sourceEventSequence} > 0 AND ${table.sourceEventHash} ~ '^sha256:[0-9a-f]{64}$'`),
  ...payloadChecks("production_retrospective_retakes", {document: [table.document, "json-gzip"]}),
]);

export const gameAudioClips = pgTable("game_audio_clips", {
  id: uuid("id").primaryKey().defaultRandom(),
  trackId: uuid("track_id").notNull().references(() => gameAudioTracks.id, { onDelete: "cascade" }),
  momentId: text("moment_id").notNull(),
  sourceHash: text("source_hash").notNull(),
  recipeHash: text("recipe_hash").notNull(),
  recipe: payloadColumn("recipe_object", "json-gzip").notNull().$type<StoredPayload<import("../../services/audio-source.js").AudioClipRecipe>>(),
  activeVersionId: uuid("active_version_id"),
  attempts: integer("attempts").notNull().default(0),
  rateLimitRetries: integer("rate_limit_retries").notNull().default(0),
  status: text("status").notNull().default("pending").$type<"pending" | "generating" | "failed" | "ready">(),
  error: text("error"),
}, table => [
  unique("audio_clips_moment_unique").on(table.trackId, table.momentId),
  foreignKey({name:"audio_clip_active_version",columns:[table.id,table.activeVersionId],foreignColumns:[gameAudioVersions.clipId,gameAudioVersions.id]}),
  check("audio_clips_status", sql`${table.status} in ('pending','generating','failed','ready')`),
  check("audio_clips_rate_limit_retries", sql`${table.rateLimitRetries} >= 0`),
  ...payloadChecks("game_audio_clips", { recipe: [table.recipe, "json-gzip"] }),
]);

/** Append-only artifact versions; logical clip identity does not depend on content hashes. */
export const gameAudioVersions = pgTable("game_audio_versions", {
  id: uuid("id").primaryKey().defaultRandom(),
  clipId: uuid("clip_id").notNull().references(():AnyPgColumn => gameAudioClips.id, { onDelete: "cascade" }),
  recipeHash: text("recipe_hash").notNull(),
  recipe: payloadColumn("recipe_object", "json-gzip").$type<StoredPayload<import("../../services/audio-source.js").AudioClipRecipe & { direction?: import("@influence/engine/audio-delivery").NormalizedAudioClipDirection }>>(),
  directionMeta: jsonb("direction_meta").$type<import("@influence/engine/production-studio-contracts").AudioClipTakeDirectionMeta | null>(),
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  unpriced: boolean("unpriced").notNull().default(false),
  audio: payloadColumn("audio_object", "binary").notNull().$type<StoredPayload<Buffer>>(),
  durationMs: doublePrecision("duration_ms").notNull(),
  contentType: text("content_type").notNull().default("audio/mpeg"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  ...payloadChecks("game_audio_versions", { audio: [table.audio, "binary"], recipe: [table.recipe, "json-gzip"] }),
  unique("audio_versions_clip_id").on(table.clipId,table.id),
  check("audio_versions_duration", sql`${table.durationMs} > 0 and ${table.durationMs} < 'Infinity'::float8`),
  check("game_audio_versions_cost_microusd_check", sql`${table.costMicrousd} IS NULL OR ${table.costMicrousd} >= 0`),
]);

export const gameAudioAttempts = pgTable("game_audio_attempts", {
  id: uuid("id").primaryKey().defaultRandom(),
  clipId: uuid("clip_id").notNull().references(():AnyPgColumn => gameAudioClips.id, { onDelete: "cascade" }),
  leaseId: uuid("lease_id").notNull(),
  status: text("status").notNull().$type<"dispatched" | "failed" | "succeeded">(),
  billableCharacters: integer("billable_characters").notNull(),
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  provider: text("provider"),
  serviceTier: text("service_tier"),
  evidence: payloadColumn("evidence_object", "json-gzip").$type<StoredPayload<Record<string, unknown>>>(),
  responseAudio:payloadColumn("response_audio_object","binary").$type<StoredPayload<Buffer>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  ...payloadChecks("game_audio_attempts", { evidence: [table.evidence, "json-gzip"], responseAudio:[table.responseAudio,"binary"] }),
  check("audio_attempts_characters",sql`${table.billableCharacters} >= 0`),
  check("audio_attempts_status", sql`${table.status} in ('dispatched','failed','succeeded')`),
  check("game_audio_attempts_cost_microusd_check", sql`${table.costMicrousd} IS NULL OR ${table.costMicrousd} >= 0`),
]);

export const voiceSamples = pgTable("voice_samples", {
  id: text("id").primaryKey(),
  audio: payloadColumn("audio_object", "binary").$type<StoredPayload<Buffer>>(),
  evidence: payloadColumn("evidence_object", "json-gzip").$type<StoredPayload<Record<string, unknown>>>(),
  status: text("status").notNull().default("pending"),
}, table => [...payloadChecks("voice_samples", { audio: [table.audio, "binary"], evidence: [table.evidence, "json-gzip"] })]);

export const audioClipRetakeJobs = pgTable("audio_clip_retake_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  trackId: uuid("track_id").references(() => gameAudioTracks.id, { onDelete: "set null" }),
  operatorId: text("operator_id").notNull(),
  requestId: text("request_id").notNull(),
  studioSessionId: uuid("studio_session_id"),
  status: text("status").notNull().default("queued").$type<"queued" | "running" | "ready" | "failed">(),
  momentCount: integer("moment_count").notNull(),
  primaryMomentId: text("primary_moment_id"),
  completedCount: integer("completed_count").notNull().default(0),
  failedCount: integer("failed_count").notNull().default(0),
  provider: text("provider"),
  serviceTier: text("service_tier"),
  autoActivate: boolean("auto_activate").notNull().default(true),
  requestPayload: payloadColumn("request_payload_object", "json-gzip").$type<StoredPayload<Record<string, unknown>>>(),
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  failure: text("failure"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  owner: text("owner"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (table) => [
  unique("audio_clip_retake_jobs_request_unique").on(table.gameId, table.operatorId, table.requestId),
  index("audio_clip_retake_jobs_game_status_idx").on(table.gameId, table.status, table.updatedAt),
  index("audio_clip_retake_jobs_status_lease_idx").on(table.status, table.leaseUntil),
  check("audio_clip_retake_jobs_status_check", sql`${table.status} IN ('queued', 'running', 'ready', 'failed')`),
  check("audio_clip_retake_jobs_moment_count_check", sql`${table.momentCount} > 0`),
  check("audio_clip_retake_jobs_completed_count_check", sql`${table.completedCount} >= 0`),
  check("audio_clip_retake_jobs_failed_count_check", sql`${table.failedCount} >= 0`),
  check("audio_clip_retake_jobs_cost_microusd_check", sql`${table.costMicrousd} IS NULL OR ${table.costMicrousd} >= 0`),
  ...payloadChecks("audio_clip_retake_jobs", { requestPayload: [table.requestPayload, "json-gzip"] }),
]);
