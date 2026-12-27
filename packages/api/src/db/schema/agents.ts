import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  integer,
  type AnyPgColumn,
  boolean,
  index,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";
import type { AgentGender } from "../../lib/agent-gender.js";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";

// ---------------------------------------------------------------------------
// Agent Profiles (saved, reusable player agent identities)
// ---------------------------------------------------------------------------

export const agentProfiles = pgTable("agent_profiles", {
  id: text("id").primaryKey(), // UUID
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  creationRequestId: text("creation_request_id"),
  creationPayloadFingerprint: text("creation_payload_fingerprint"),
  name: text("name").notNull(),
  backstory: text("backstory"), // Rich character backstory
  personality: text("personality").notNull(), // Personality prompt / description
  modelPreference: jsonb("model_preference").$type<import("@influence/engine").ModelPreference>().notNull().default("default"),
  modelPreferenceMaxFrontierAnchor: integer("model_preference_max_frontier_anchor"),
  strategyStyle: text("strategy_style"), // Influence strategy only
  werewolfStrategyStyle: text("werewolf_strategy_style"),
  personaKey: text("persona_key"), // Archetype key (honest, strategic, etc.)
  gender: text("gender").$type<AgentGender>(),
  currentRevisionId: text("current_revision_id")
    .references((): AnyPgColumn => agentRevisions.id, { onDelete: "restrict" }),
  avatarUrl: text("avatar_url"),
  fullBodyReferenceUrl: text("full_body_reference_url"),
  performanceInstructions: text("performance_instructions"),
  visualDesign: text("visual_design"),
  headPosition: jsonb("head_position").$type<import("@influence/engine/character-portrait").CharacterHeadPosition>(),
  portraitCrop: jsonb("portrait_crop").$type<{ sourceUrl: string; x: number; y: number; width: number; height: number }>(),
  contentRevisionId: text("content_revision_id").references((): AnyPgColumn => agentContentRevisions.id, { onDelete: "restrict" }),
  latestContentRevisionId: text("latest_content_revision_id").references((): AnyPgColumn => agentContentRevisions.id, { onDelete: "restrict" }),
  moderationVersion: integer("moderation_version").notNull().default(0),
  moderationRequired: boolean("moderation_required").notNull().default(false),
  memoryEnabled: boolean("memory_enabled").notNull().default(false),
  memoryAutoApply: boolean("memory_auto_apply").notNull().default(false),
  publicImpressionsEnabled: boolean("public_impressions_enabled").notNull().default(true),
  archivedAt: text("archived_at"),
  gamesPlayed: integer("games_played").notNull().default(0),
  gamesWon: integer("games_won").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("agent_profiles_user_id_idx").on(table.userId),
  index("agent_profiles_name_idx").on(table.name),
  index("agent_profiles_name_id_idx").on(table.name, table.id),
  uniqueIndex("agent_profiles_normalized_name_unique").on(sql`lower(btrim(${table.name}))`),
  uniqueIndex("agent_profiles_user_creation_request_unique")
    .on(table.userId, table.creationRequestId)
    .where(sql`${table.creationRequestId} IS NOT NULL`),
  index("agent_profiles_current_revision_idx").on(table.currentRevisionId),
  index("agent_profiles_created_at_idx").on(table.createdAt),
  index("agent_profiles_updated_at_idx").on(table.updatedAt),
  check("agent_profiles_name_not_house_reserved", sql`
    lower(btrim(${table.name})) NOT IN (
      'atlas', 'vera', 'finn', 'mira', 'rex',
      'lyra', 'kael', 'echo', 'sage', 'jace',
      'nyx', 'orion', 'zara', 'riven', 'luna',
      'thane', 'iris', 'cyrus', 'wren', 'dax',
      'rune', 'vex'
    )
  `),
  check("agent_profiles_gender_check", sql`${table.gender} IS NULL OR ${table.gender} IN ('male', 'female', 'non-binary')`),
]);

export type AgentRevisionTrigger = "initial_backfill" | "profile_create" | "profile_edit" | "runtime_policy_change" | "moderation";

export type AgentRevisionMagnitude = "initial" | "small" | "material" | "execution";

export const agentRevisions = pgTable("agent_revisions", {
  id: text("id").primaryKey(),
  agentProfileId: text("agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  ordinal: integer("ordinal").notNull(),
  priorRevisionId: text("prior_revision_id")
    .references((): AnyPgColumn => agentRevisions.id, { onDelete: "restrict" }),
  trigger: text("trigger").notNull().$type<AgentRevisionTrigger>(),
  magnitude: text("magnitude").notNull().$type<AgentRevisionMagnitude>(),
  fingerprint: text("fingerprint").notNull(),
  behaviorSnapshot: payloadColumn("behavior_snapshot_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  effectiveRuntimeSnapshot: payloadColumn("effective_runtime_snapshot_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  revisionPolicyVersion: text("revision_policy_version").notNull(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("agent_revisions", { behaviorSnapshot: [table.behaviorSnapshot, "json-gzip"], effectiveRuntimeSnapshot: [table.effectiveRuntimeSnapshot, "json-gzip"] }),
  uniqueIndex("agent_revisions_profile_ordinal_unique").on(table.agentProfileId, table.ordinal),
  index("agent_revisions_profile_fingerprint_idx").on(table.agentProfileId, table.fingerprint),
  index("agent_revisions_profile_created_idx").on(table.agentProfileId, table.createdAt),
  check("agent_revisions_ordinal_check", sql`${table.ordinal} > 0`),
  check("agent_revisions_trigger_check", sql`${table.trigger} IN ('initial_backfill', 'profile_create', 'profile_edit', 'runtime_policy_change', 'moderation')`),
  check("agent_revisions_magnitude_check", sql`${table.magnitude} IN ('initial', 'small', 'material', 'execution')`),
]);

export type AvatarGenerationPurpose = "agent_profile_completion";

export type AvatarGenerationStatus = "queued" | "processing" | "completed" | "skipped" | "failed";

export type AvatarGenerationTriggerSource =
  | "web_user_prompt"
  | "web_ai_help_draft"
  | "web_create_default"
  | "mcp_create_default";

export const avatarGenerationRequests = pgTable("avatar_generation_requests", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  agentProfileId: text("agent_profile_id"),
  purpose: text("purpose").notNull().$type<AvatarGenerationPurpose>(),
  status: text("status").notNull().$type<AvatarGenerationStatus>(),
  triggerSource: text("trigger_source").notNull().$type<AvatarGenerationTriggerSource>(),
  provider: text("provider").notNull().default("katana"),
  model: text("model").notNull().default("gen"),
  providerRequestId: text("provider_request_id"),
  promptHash: text("prompt_hash"),
  estimatedCostMicrousd: integer("estimated_cost_microusd"),
  failureCode: text("failure_code"),
  failureMessage: text("failure_message"),
  safeMetadata: jsonb("safe_metadata").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
  completedAt: text("completed_at"),
}, (table) => [
  index("avatar_generation_requests_user_idx").on(table.userId, table.createdAt),
  index("avatar_generation_requests_agent_idx").on(table.agentProfileId, table.createdAt),
  index("avatar_generation_requests_status_idx").on(table.status, table.updatedAt),
  uniqueIndex("avatar_generation_requests_completion_active_unique")
    .on(table.userId, table.agentProfileId, table.purpose)
    .where(sql`${table.status} IN ('queued', 'processing', 'completed')`),
  check("avatar_generation_requests_purpose_check", sql`${table.purpose} IN ('agent_profile_completion')`),
  check("avatar_generation_requests_status_check", sql`${table.status} IN ('queued', 'processing', 'completed', 'skipped', 'failed')`),
  check("avatar_generation_requests_trigger_source_check", sql`${table.triggerSource} IN ('web_user_prompt', 'web_ai_help_draft', 'web_create_default', 'mcp_create_default')`),
]);

export type AvatarChangeSource =
  | "web_upload"
  | "web_generated_completion"
  | "web_manual_update"
  | "mcp_create_default"
  | "mcp_provided_avatar"
  | "mcp_update"
  | "backend_generated_completion"
  | "generation_skipped"
  | "generation_failed"
  | "producer_action";

export type AvatarChangeStatus = "completed" | "skipped" | "failed";

export const avatarChangeEvents = pgTable("avatar_change_events", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id),
  agentProfileId: text("agent_profile_id")
    .notNull(),
  generationRequestId: text("generation_request_id")
    .references(() => avatarGenerationRequests.id),
  source: text("source").notNull().$type<AvatarChangeSource>(),
  status: text("status").notNull().$type<AvatarChangeStatus>(),
  actorUserId: text("actor_user_id").references(() => users.id),
  previousAvatarUrl: text("previous_avatar_url"),
  newAvatarUrl: text("new_avatar_url"),
  safeMetadata: jsonb("safe_metadata").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("avatar_change_events_user_idx").on(table.userId, table.createdAt),
  index("avatar_change_events_agent_idx").on(table.agentProfileId, table.createdAt),
  index("avatar_change_events_source_idx").on(table.source, table.createdAt),
  check("avatar_change_events_source_check", sql`${table.source} IN ('web_upload', 'web_generated_completion', 'web_manual_update', 'mcp_create_default', 'mcp_provided_avatar', 'mcp_update', 'backend_generated_completion', 'generation_skipped', 'generation_failed', 'producer_action')`),
  check("avatar_change_events_status_check", sql`${table.status} IN ('completed', 'skipped', 'failed')`),
]);

/** Complete saved character content, separate from competitive rating revisions. */
export const agentContentRevisions = pgTable("agent_content_revisions", {
  id: text("id").primaryKey(),
  agentProfileId: text("agent_profile_id").notNull(),
  userId: text("user_id").notNull().references(() => users.id),
  avatarChangeSource: text("avatar_change_source").$type<AvatarChangeSource>(),
  competitiveRevisionId: text("competitive_revision_id"),
  parentRevisionId: text("parent_revision_id").references((): AnyPgColumn => agentContentRevisions.id, { onDelete: "restrict" }),
  ancestryKnown: boolean("ancestry_known").notNull().default(true),
  fingerprint: text("fingerprint").notNull(),
  snapshot: payloadColumn("snapshot_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("agent_content_revisions", { snapshot: [table.snapshot, "json-gzip"] }),index("agent_content_revisions_profile_idx").on(table.agentProfileId, table.createdAt)]);

export const agentContentAssets = pgTable("agent_content_assets", {
  hash: text("hash").primaryKey(),
  isPublic: boolean("is_public").notNull().default(false),
  transparentUrl: text("transparent_url"),
  bytes: payloadColumn("bytes_object", "binary").notNull().$type<StoredPayload<Buffer>>(),
}, table => [
  ...payloadChecks("agent_content_assets", { bytes: [table.bytes, "binary"] }),
]);
