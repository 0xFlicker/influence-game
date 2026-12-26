import { payloadColumn, payloadChecks } from "./payload-column.js";
import type { StoredPayload } from "../services/payload-storage.js";
import type { GameProviderManifest } from "@influence/engine/model-catalog";
/**
 * Influence Game — Database Schema
 *
 * Drizzle ORM schema for PostgreSQL.
 * Tables: users, games, game_players, transcripts, game_results, agent_profiles,
 *         permissions, roles, role_permissions, user_roles, service_principals
 */

import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  MAX_NEW_GAME_PLAYERS,
  MIN_NEW_GAME_PLAYERS,
  type DurableJsonObject,
  type GameExecutionCursorV1,
  type GameExecutionRetryV1,
  type GameExecutionStatusV1,
  type GamePublicationPayloadV1,
  type GameTurnCommitResultV1,
  type GameTurnIntentV1,
  type HouseNarrativeContinuityV2,
  type Phase,
  type PlayerContinuityCapsule,
  type ProviderAttemptAccountingFacts,
  type ProviderAttemptRecord,
  type RetrospectiveInputV1,
} from "@influence/engine";
import type { AgentGender } from "../lib/agent-gender.js";
import type {
  OwnerLearningAnalysisStatus,
  OwnerLearningAnalysisTrack,
  OwnerLearningAppliedFieldChanges,
  OwnerLearningCallCostReceipt,
  OwnerLearningCallEvidenceState,
  OwnerLearningCallFailureCode,
  OwnerLearningCallState,
  OwnerLearningCapacityPath,
  OwnerLearningCapacitySubstatus,
  OwnerLearningCheckpoint,
  OwnerLearningExecutionPhase,
  OwnerLearningFailureManifestState,
  OwnerLearningResolution,
  OwnerLearningReviewResult,
  OwnerLearningReviewScope,
  OwnerLearningSafeFailureCode,
  OwnerLearningStage,
  OwnerLearningTokenReceipt,
  OwnerLearningTransportReceiptEntry,
} from "../services/owner-learning-contracts.js";
import type { OwnerLearningModelTier } from "../services/owner-learning-models.js";
import type {
  OwnerLearningEventKind,
  OwnerLearningEventPayloads,
} from "../services/owner-learning-events.js";
import { canonicalMcpOAuthScopeCheck } from "../services/mcp-scope-policy.js";

export type PostgameMediaType = "house_highlights_trailer";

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

/** One frozen private context per game; canonical history owns all speech/progress. */
export const gameRetrospectiveInputs = pgTable("game_retrospective_inputs", {
  gameId: text("game_id").primaryKey().references(() => games.id, { onDelete: "cascade" }),
  contractVersion: integer("contract_version").notNull().default(1),
  outcomeEventSequence: integer("outcome_event_sequence").notNull(),
  outcomeEventHash: text("outcome_event_hash").notNull(),
  inputHash: text("input_hash").notNull(),
  input: payloadColumn("input_object", "json-gzip").notNull().$type<StoredPayload<RetrospectiveInputV1>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  ...payloadChecks("game_retrospective_inputs", { input: [table.input, "json-gzip"] }),
  check("game_retrospective_inputs_version_check", sql`${table.contractVersion} = 1`),
  check("game_retrospective_inputs_source_check", sql`${table.outcomeEventSequence} > 0 AND ${table.outcomeEventHash} ~ '^sha256:[0-9a-f]{64}$' AND ${table.inputHash} ~ '^sha256:[0-9a-f]{64}$'`),

]);

/** Sparse editorial metadata; canonical history and cut projects do not live here. */
export const productionMomentAnnotations = pgTable("production_moment_annotations", {
  gameId: text("game_id").notNull().references(() => games.id, {onDelete:"cascade"}),
  momentKey: text("moment_key").notNull(),
  tags: jsonb("tags").notNull().$type<Record<string,string>>(),
  revision: integer("revision").notNull(),
  updatedById: text("updated_by_id").notNull().references(() => users.id),
  updatedAt: timestamp("updated_at", {withTimezone:true}).notNull().defaultNow(),
}, table => [
  primaryKey({columns:[table.gameId,table.momentKey]}),
  check("production_moment_annotations_revision_positive",sql`${table.revision} > 0`),
  check("production_moment_annotations_tags_object",sql`jsonb_typeof(${table.tags}) = 'object'`),
]);
export type PostgameMediaStatus =
  | "waiting_inputs"
  | "waiting_music"
  | "queued"
  | "claimed"
  | "rendering"
  | "composing"
  | "uploading"
  | "ready"
  | "failed";

export type PostgameMediaAuditAction =
  | "completion_reconcile"
  | "backfill"
  | "rerender";

export type PostgameMediaAuditOutcome =
  | "queued"
  | "waiting_inputs"
  | "suppressed"
  | "failed"
  | "denied";

export interface PostgameMediaPreviewMetadata {
  title: string;
  description: string;
}

export interface PostgameMediaVideoArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  width: number;
  height: number;
}

export interface PostgameMediaPosterArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  altText: string;
}

export interface PostgameMediaCaptionsArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  language: string;
  label: string;
}

export interface PostgameMediaManifestArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}

export interface PostgameMediaArtifactMetadata {
  preview: PostgameMediaPreviewMetadata;
  video: PostgameMediaVideoArtifact;
  poster: PostgameMediaPosterArtifact;
  captions: PostgameMediaCaptionsArtifact;
  manifest: PostgameMediaManifestArtifact;
  storage: {
    provider: string;
    bucket: string;
  };
}

export type PostgameMediaArtifactKind =
  | "video"
  | "poster"
  | "captions"
  | "metadata";

export interface PostgameMediaUploadTargetMetadata {
  targetId: string;
  attemptNumber: number;
  artifactVersion: string;
  artifact: PostgameMediaArtifactKind;
  filename: string;
  objectKey: string;
  publicUrl: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}

const MCP_OAUTH_SCOPE_CHECK_SQL = sql.raw(canonicalMcpOAuthScopeCheck("scope"));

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

/** Account-wide purpose permissions, also used by MCP/API conversions. Missing means denied. */
export const userAnalyticsPreferences = pgTable("user_analytics_preferences", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  analytics: boolean("analytics").notNull().default(false),
  analyticsExplicit: boolean("analytics_explicit").notNull().default(false),
  advertising: boolean("advertising"),
  advertisingExplicit: boolean("advertising_explicit").notNull().default(false),
  webUserAgent: text("web_user_agent"),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
});

export const userCampaignAttribution = pgTable("user_campaign_attribution", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "restrict" }),
  channel: text("channel").notNull().$type<"web" | "mcp" | "api">(),
  // Validated campaign touches only (services/campaign-conversions.ts).
  // Click IDs are retained here under the same access controls as the account
  // record; they are never copied into model-visible prompts or credentials.
  firstTouch: jsonb("first_touch").$type<Record<string, string>>(),
  lastTouch: jsonb("last_touch").$type<Record<string, string>>(),
  firstTouchAt: text("first_touch_at"),
  lastTouchAt: text("last_touch_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  check("user_campaign_attribution_channel_check", sql`${table.channel} IN ('web', 'mcp', 'api')`),
]);

export const campaignConversionEvents = pgTable("campaign_conversion_events", {
  // Deterministic ID (e.g. signup:{userId}) makes retries idempotent.
  id: text("id").primaryKey(),
  eventName: text("event_name").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  publicId: text("public_id").notNull(),
  agentProfileId: text("agent_profile_id").references(() => agentProfiles.id),
  seasonId: text("season_id").references(() => seasons.id),
  channel: text("channel").notNull().$type<"web" | "mcp" | "api">(),
  mcpClientId: text("mcp_client_id"),
  attribution: jsonb("attribution").$type<Record<string, string>>(),
  shareOpenId: uuid("share_open_id").references(() => houseShareOpens.id),
  posthogSessionId: uuid("posthog_session_id"),
  clientUserAgent: text("client_user_agent"),
  occurredAt: text("occurred_at").notNull().default(sql`now()::text`),
  posthogStatus: text("posthog_status").notNull().default("pending"),
  posthogAttempts: integer("posthog_attempts").notNull().default(0),
  platformStatus: text("platform_status").notNull().default("pending"),
  platformAttempts: integer("platform_attempts").notNull().default(0),
  googleStatus: text("google_status").notNull().default("suppressed"),
  googleAttempts: integer("google_attempts").notNull().default(0),
  googleLastError: text("google_last_error"),
  googleAdUserDataGranted: boolean("google_ad_user_data_granted").notNull().default(false),
  googleDestination: jsonb("google_destination").$type<{
    operatingAccount: { accountType: "GOOGLE_ADS"; accountId: string };
    loginAccount: { accountType: "GOOGLE_ADS"; accountId: string };
    productDestinationId: string;
  }>(),
  googleRequestId: text("google_request_id"),
  googleAcceptedAt: text("google_accepted_at"),
  googlePollCount: integer("google_poll_count").notNull().default(0),
  googleNextPollAt: text("google_next_poll_at"),
  tiktokStatus: text("tiktok_status").notNull().default("suppressed"),
  tiktokAttempts: integer("tiktok_attempts").notNull().default(0),
  tiktokPixelId: text("tiktok_pixel_id"),
  tiktokLastError: text("tiktok_last_error"),
  xStatus: text("x_status").notNull().default("suppressed"),
  xAttempts: integer("x_attempts").notNull().default(0),
  xPixelId: text("x_pixel_id"),
  xEventId: text("x_event_id"),
  xLastError: text("x_last_error"),
  lastError: text("last_error"),
  deliveredAt: text("delivered_at"),
}, (table) => [
  index("campaign_conversion_events_name_time_idx").on(table.eventName, table.occurredAt),
  uniqueIndex("campaign_conversion_events_signup_share_open_unique").on(table.shareOpenId)
    .where(sql`${table.eventName} = 'signup_completed' AND ${table.shareOpenId} IS NOT NULL`),
  index("campaign_conversion_events_share_open_idx").on(table.shareOpenId, table.eventName)
    .where(sql`${table.shareOpenId} IS NOT NULL`),
  index("campaign_conversion_events_delivery_idx").on(table.posthogStatus, table.platformStatus),
  check("campaign_conversion_events_channel_check", sql`${table.channel} IN ('web', 'mcp', 'api')`),
  check(
    "campaign_conversion_events_name_check",
    sql`${table.eventName} IN ('signup_completed', 'agent_creation_started', 'agent_created', 'agent_ready', 'season_entry', 'game_placed', 'mcp_linked', 'owner_returned')`,
  ),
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

export type AuthenticationProvider = "privy" | "clerk" | "farcaster";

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
// Games
// ---------------------------------------------------------------------------

export type GameStatus = "waiting" | "in_progress" | "completed" | "cancelled" | "suspended";
export type TrackType = "custom" | "free";
export type SeasonStatus = "active" | "closing" | "final";
export type SeasonRatedPool = "free";

export const seasons = pgTable("seasons", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  modelManifest: jsonb("model_manifest").$type<GameProviderManifest | null>(),
  status: text("status").notNull().$type<SeasonStatus>().default("active"),
  ratedPool: text("rated_pool").notNull().$type<SeasonRatedPool>().default("free"),
  admissionStartsAt: text("admission_starts_at"),
  admissionClosesAt: text("admission_closes_at"),
  finalizedAt: text("finalized_at"),
  createdById: text("created_by_id").references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  uniqueIndex("seasons_one_active_pool_unique")
    .on(table.ratedPool)
    .where(sql`${table.status} = 'active'`),
  index("seasons_status_created_idx").on(table.status, table.createdAt),
  check("seasons_status_check", sql`${table.status} IN ('active', 'closing', 'final')`),
  check("seasons_rated_pool_check", sql`${table.ratedPool} IN ('free')`),
]);

export const games = pgTable("games", {
  gameKind: text("game_kind").notNull().$type<"influence" | "werewolf" | "puzzler">().default("influence"),
  id: text("id").primaryKey(), // UUID
  slug: text("slug").notNull().unique(), // Human-readable identifier, e.g. "punk-green-apple"
  config: text("config").notNull(), // JSON-serialized GameConfig
  status: text("status").notNull().$type<GameStatus>().default("waiting"),
  trackType: text("track_type").notNull().$type<TrackType>().default("custom"),
  freeDrawRequestKey: text("free_draw_request_key"),
  seasonId: text("season_id").references(() => seasons.id),
  cognitiveArtifactCaptureVersion: integer("cognitive_artifact_capture_version").notNull().default(0),
  /** Product dialogue capture contract. 0 = legacy/historical; 1 = current sequenced capture. */
  transcriptCaptureVersion: integer("transcript_capture_version").notNull().default(0),
  /** Formal endgame speech capture contract. 0 = legacy/historical; 1 = current dual-write. */
  formalSpeechCaptureVersion: integer("formal_speech_capture_version").notNull().default(0),
  /**
   * Match spine / mode identity: classic | format.
   * Null = unstamped history (resolve via format.* event evidence on read).
   * Never default historical rows to classic — that would break inference.
   */
  gameKernel: text("game_kernel").$type<"classic" | "format">(),
  minPlayers: integer("min_players").notNull().default(MIN_NEW_GAME_PLAYERS),
  maxPlayers: integer("max_players").notNull().default(MAX_NEW_GAME_PLAYERS),
  createdById: text("created_by_id").references(() => users.id),
  startedAt: text("started_at"),
  endedAt: text("ended_at"),
  hiddenAt: text("hidden_at"), // Soft-delete: non-null means game is hidden from public lists
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("games_created_by_id_idx").on(table.createdById),
  check("games_game_kind_check", sql`${table.gameKind} IN ('influence', 'werewolf', 'puzzler')`),
  index("games_season_id_status_idx").on(table.seasonId, table.status),
  index("games_status_ended_at_idx").on(table.status, table.endedAt),
  index("games_status_ended_created_idx").on(table.status, table.endedAt, table.createdAt),
  uniqueIndex("games_free_draw_request_key_unique")
    .on(table.freeDrawRequestKey)
    .where(sql`${table.trackType} = 'free' AND ${table.freeDrawRequestKey} IS NOT NULL`),
  check(
    "games_free_draw_request_key_length_check",
    sql`${table.freeDrawRequestKey} IS NULL OR char_length(${table.freeDrawRequestKey}) BETWEEN 1 AND 200`,
  ),
  check(
    "games_game_kernel_check",
    sql`${table.gameKernel} IS NULL OR ${table.gameKernel} IN ('classic', 'format')`,
  ),
]);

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

/** Editorial packaging is independent of canonical game state. */
export const gameEpisodePresentations = pgTable("game_episode_presentations", {
  gameId: text("game_id").primaryKey().references(() => games.id, { onDelete: "cascade" }),
  title: text("title"),
  description: text("description"),
  coverUrl: text("cover_url"),
  frameOrder: jsonb("frame_order").notNull().$type<string[]>().default(sql`'[]'::jsonb`),
  locked: boolean("locked").notNull().default(false),
  revision: integer("revision").notNull().default(0),
  status: text("status").notNull().$type<"queued" | "generating" | "ready" | "failed">().default("queued"),
  leaseToken: text("lease_token"),
  leaseUntil: text("lease_until"),
  failure: text("failure"),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, table => [check("episode_status_check", sql`${table.status} IN ('queued','generating','ready','failed')`)]);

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

// ---------------------------------------------------------------------------
// Game Players
// ---------------------------------------------------------------------------

export const gamePlayers = pgTable("game_players", {
  id: text("id").primaryKey(), // UUID
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  userId: text("user_id").references(() => users.id),
  agentProfileId: text("agent_profile_id").references(() => agentProfiles.id),
  agentRevisionId: text("agent_revision_id").references(() => agentRevisions.id, { onDelete: "restrict" }),
  persona: text("persona").notNull(), // JSON: { name, personality, strategyHints }
  modelPreference: jsonb("model_preference").$type<import("@influence/engine").ModelPreference>().notNull().default("default"),
  authorizedFrontierCredits: integer("authorized_frontier_credits"),
  agentConfig: text("agent_config").notNull(), // JSON: { model, temperature, etc. }
  joinedAt: text("joined_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_players_game_id_idx").on(table.gameId),
  index("game_players_user_id_idx").on(table.userId),
  index("game_players_agent_profile_id_idx").on(table.agentProfileId),
  index("game_players_agent_revision_id_idx").on(table.agentRevisionId),
  index("game_players_agent_profile_game_id_idx").on(table.agentProfileId, table.gameId),
  index("game_players_user_game_id_idx").on(table.userId, table.gameId),
]);

// ---------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------

export type TranscriptScope = "public" | "mingle" | "huddle" | "whisper" | "system" | "diary" | "thinking";

/** Viewer-safe dialogue kind for current-capture system/public classification. */
export type TranscriptDialogueKind =
  | "public_speech"
  | "mingle_speech"
  | "huddle_speech"
  | "whisper_speech"
  | "system_phase_banner"
  | "system_room_allocation"
  | "system_elimination"
  | "house_summary"
  | "system_announcement";

export type GameTranscriptTerminalState =
  | "unset"
  | "complete"
  | "partial"
  | "unavailable"
  | "degraded";

/** Versioned viewer-safe dialogue context stored on modern transcript rows. */
export type TranscriptSafeContextV1 = {
  version: 1;
  roomId?: number;
  allianceId?: string;
  allianceName?: string;
  allianceIntroduction?: import("@influence/engine").TranscriptDialogueContext["allianceIntroduction"];
  diaryHighlight?: import("@influence/engine").TranscriptDialogueContext["diaryHighlight"];
  scheduleId?: string;
  sessionId?: string;
  window?: string;
  /** Session-time membership snapshot for huddles (IDs only). */
  sessionAudiencePlayerIds?: string[];
  /**
   * Deterministic formal-speech correlation key shared with accepted public
   * speech events. Enables U6 parity without fuzzy text matching. Optional so
   * ordinary dialogue and legacy rows remain valid. Not part of product-dialogue
   * digest identity (CanonicalDialogueContextV2 omits it).
   */
  formalSpeechCorrelationKey?: string;
  anonymous?: boolean;
  presentationPurpose?: "farewell";
  decisionSpeech?: import("@influence/engine").TranscriptDialogueContext["decisionSpeech"];
  acceptedBallot?: import("@influence/engine").TranscriptDialogueContext["acceptedBallot"];
  houseResult?: import("@influence/engine").TranscriptDialogueContext["houseResult"];
  visualScene?: { id: string; roomId: import("@influence/engine/visual-mode").VisualRoomId };
  /**
   * Durable private-decision id for narrative correlation. Optional; forward-path
   * only. Outside product-dialogue digests. Not exposed on match-transcript DTOs.
   */
  decisionId?: string;
};

export type TranscriptSafeContext = TranscriptSafeContextV1;

export const transcripts = pgTable("transcripts", {
  id: serial("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  round: integer("round").notNull(),
  phase: text("phase").notNull(), // Phase enum value
  fromPlayerId: text("from_player_id"), // null for system messages; historically name-valued
  scope: text("scope").notNull().$type<TranscriptScope>().default("public"),
  toPlayerIds: text("to_player_ids"), // JSON array for Mingle room messages (or legacy whispers), null otherwise
  roomId: integer("room_id"), // Mingle room ID (1-indexed; legacy whisper too), null for non-room entries
  roomMetadata: text("room_metadata"), // JSON allocation metadata for Mingle room system events (legacy whisper too)
  text: text("text").notNull(),
  thinking: text("thinking"), // Per-message thinking (null for old entries / system messages)
  timestamp: bigint("timestamp", { mode: "number" }).notNull(), // Unix ms
  /** Logical-turn identity for every current durable transcript row. */
  gameTurnId: text("game_turn_id"),
  /** Stable one-based position inside gameTurnId; presentation timestamps are not ordering authority. */
  gameTurnTranscriptOrdinal: integer("game_turn_transcript_ordinal"),
  // --- Current-capture product dialogue identity (nullable; never backfilled on legacy rows) ---
  /** 1-based game-local product dialogue sequence; null for legacy and diary/thinking. */
  entrySequence: integer("entry_sequence"),
  /** First durable canonical event sequence known when this row was sealed (U2 fills). */
  firstDurableEventSequence: integer("first_durable_event_sequence"),
  /** Normalized speaker player UUID; null for House/system without a player actor. */
  speakerPlayerId: text("speaker_player_id"),
  /** Session-time / room audience player UUIDs; empty array means public/all-viewers. */
  audiencePlayerIds: text("audience_player_ids").array(),
  /** Capture version of the game when this row was written; null on legacy rows. */
  captureVersion: integer("capture_version"),
  /** Viewer-safe dialogue kind; required for current-capture system dialogue. */
  dialogueKind: text("dialogue_kind").$type<TranscriptDialogueKind>(),
  /** Versioned viewer-safe context (no diagnostics/cognition). */
  safeContext: jsonb("safe_context").$type<TranscriptSafeContext>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("transcripts_game_id_entry_sequence_unique")
    .on(table.gameId, table.entrySequence)
    .where(sql`${table.entrySequence} IS NOT NULL`),
  index("transcripts_game_id_entry_sequence_idx")
    .on(table.gameId, table.entrySequence)
    .where(sql`${table.entrySequence} IS NOT NULL`),
  index("transcripts_game_id_timestamp_id_idx").on(table.gameId, table.timestamp, table.id),
  uniqueIndex("transcripts_game_turn_ordinal_unique")
    .on(table.gameId, table.gameTurnId, table.gameTurnTranscriptOrdinal)
    .where(sql`${table.gameTurnId} IS NOT NULL`),
  index("transcripts_audience_player_ids_gin_idx").using("gin", table.audiencePlayerIds),
  index("transcripts_speaker_player_id_idx").on(table.gameId, table.speakerPlayerId),
  check(
    "transcripts_entry_sequence_positive_check",
    sql`${table.entrySequence} IS NULL OR ${table.entrySequence} > 0`,
  ),
  check(
    "transcripts_first_durable_event_sequence_positive_check",
    sql`${table.firstDurableEventSequence} IS NULL OR ${table.firstDurableEventSequence} > 0`,
  ),
  check(
    "transcripts_capture_version_positive_check",
    sql`${table.captureVersion} IS NULL OR ${table.captureVersion} > 0`,
  ),
  check(
    "transcripts_game_turn_shape_check",
    sql`
      (${table.gameTurnId} IS NULL AND ${table.gameTurnTranscriptOrdinal} IS NULL)
      OR (${table.gameTurnId} IS NOT NULL AND ${table.gameTurnTranscriptOrdinal} > 0)
    `,
  ),
  // Current-capture dialogue scopes require sequence, audience, and context.
  check(
    "transcripts_current_capture_dialogue_fields_check",
    sql`
      ${table.captureVersion} IS NULL
      OR ${table.captureVersion} < 1
      OR ${table.scope} IN ('diary', 'thinking')
      OR (
        ${table.entrySequence} IS NOT NULL
        AND ${table.audiencePlayerIds} IS NOT NULL
        AND ${table.safeContext} IS NOT NULL
        AND (
          ${table.scope} <> 'system'
          OR ${table.dialogueKind} IS NOT NULL
        )
      )
    `,
  ),
  // Diary/thinking never participate in product dialogue identity.
  check(
    "transcripts_non_dialogue_scope_fields_check",
    sql`
      ${table.scope} NOT IN ('diary', 'thinking')
      OR (
        ${table.entrySequence} IS NULL
        AND ${table.audiencePlayerIds} IS NULL
        AND ${table.safeContext} IS NULL
        AND ${table.dialogueKind} IS NULL
      )
    `,
  ),
]);

// ---------------------------------------------------------------------------
// Game Results
// ---------------------------------------------------------------------------

export const gameResults = pgTable("game_results", {
  id: text("id").primaryKey(), // UUID
  gameId: text("game_id")
    .notNull()
    .unique()
    .references(() => games.id),
  winnerId: text("winner_id"), // game_player id, null if draw
  roundsPlayed: integer("rounds_played").notNull(),
  tokenUsage: text("token_usage").notNull(), // JSON: { promptTokens, completionTokens, totalTokens, estimatedCost }
  finishedAt: text("finished_at")
    .notNull()
    .default(sql`now()::text`),
});

// ---------------------------------------------------------------------------
// Dual Crown Competition Ledger
// ---------------------------------------------------------------------------

export type CompetitionEligibilityStatus = "eligible" | "ineligible";
export type CompetitionRatingEventType = "initialization" | "revision_recalibration" | "game_result";

export const agentCompetitionRatings = pgTable("agent_competition_ratings", {
  agentProfileId: text("agent_profile_id")
    .primaryKey()
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  effectiveRevisionId: text("effective_revision_id")
    .notNull()
    .references(() => agentRevisions.id, { onDelete: "restrict" }),
  mu: doublePrecision("mu").notNull(),
  sigma: doublePrecision("sigma").notNull(),
  gamesPlayed: integer("games_played").notNull().default(0),
  ratingPolicyVersion: text("rating_policy_version").notNull(),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("agent_competition_ratings_revision_idx").on(table.effectiveRevisionId),
  check("agent_competition_ratings_mu_check", sql`${table.mu} NOT IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8)`),
  check("agent_competition_ratings_sigma_check", sql`${table.sigma} NOT IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8) AND ${table.sigma} > 0`),
  check("agent_competition_ratings_games_check", sql`${table.gamesPlayed} >= 0`),
]);

export const competitionRatingSnapshots = pgTable("competition_rating_snapshots", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull()
    .references(() => games.id, { onDelete: "restrict" }),
  agentProfileId: text("agent_profile_id").notNull()
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  agentRevisionId: text("agent_revision_id").notNull()
    .references(() => agentRevisions.id, { onDelete: "restrict" }),
  mu: doublePrecision("mu").notNull(),
  sigma: doublePrecision("sigma").notNull(),
  ratingPolicyVersion: text("rating_policy_version").notNull(),
  capturedAt: text("captured_at").notNull().default(sql`now()::text`),
}, (table) => [
  uniqueIndex("competition_rating_snapshots_game_agent_unique")
    .on(table.gameId, table.agentProfileId),
  index("competition_rating_snapshots_game_idx").on(table.gameId),
  check("competition_rating_snapshots_mu_check", sql`${table.mu} NOT IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8)`),
  check("competition_rating_snapshots_sigma_check", sql`${table.sigma} NOT IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8) AND ${table.sigma} > 0`),
]);

export const competitionRatingEvents = pgTable("competition_rating_events", {
  id: text("id").primaryKey(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  agentProfileId: text("agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  agentRevisionId: text("agent_revision_id")
    .notNull()
    .references(() => agentRevisions.id, { onDelete: "restrict" }),
  seasonId: text("season_id").references(() => seasons.id, { onDelete: "restrict" }),
  gameId: text("game_id").references(() => games.id, { onDelete: "restrict" }),
  eventType: text("event_type").notNull().$type<CompetitionRatingEventType>(),
  beforeMu: doublePrecision("before_mu"),
  beforeSigma: doublePrecision("before_sigma"),
  afterMu: doublePrecision("after_mu").notNull(),
  afterSigma: doublePrecision("after_sigma").notNull(),
  ratingPolicyVersion: text("rating_policy_version").notNull(),
  revisionPolicyVersion: text("revision_policy_version"),
  evidence: jsonb("evidence").notNull().$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("competition_rating_events_agent_created_idx").on(table.agentProfileId, table.createdAt),
  index("competition_rating_events_game_idx").on(table.gameId),
  check("competition_rating_events_type_check", sql`${table.eventType} IN ('initialization', 'revision_recalibration', 'game_result')`),
  check("competition_rating_events_before_pair_check", sql`(${table.beforeMu} IS NULL) = (${table.beforeSigma} IS NULL)`),
  check("competition_rating_events_before_values_check", sql`
    ${table.beforeMu} IS NULL
    OR (${table.beforeMu} NOT IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8)
      AND ${table.beforeSigma} NOT IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8)
      AND ${table.beforeSigma} > 0)
  `),
  check("competition_rating_events_after_check", sql`
    ${table.afterMu} NOT IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8)
    AND ${table.afterSigma} NOT IN ('NaN'::float8, 'Infinity'::float8, '-Infinity'::float8)
    AND ${table.afterSigma} > 0
  `),
]);

export const competitionReceipts = pgTable("competition_receipts", {
  id: text("id").primaryKey(),
  seasonId: text("season_id")
    .notNull()
    .references(() => seasons.id, { onDelete: "restrict" }),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "restrict" }),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  agentProfileId: text("agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  agentRevisionId: text("agent_revision_id")
    .notNull()
    .references(() => agentRevisions.id, { onDelete: "restrict" }),
  ownerDisplayNameSnapshot: text("owner_display_name_snapshot"),
  agentNameSnapshot: text("agent_name_snapshot").notNull(),
  eligibilityStatus: text("eligibility_status").notNull().$type<CompetitionEligibilityStatus>(),
  eligibilityReason: text("eligibility_reason"),
  lobbySize: integer("lobby_size").notNull(),
  placement: integer("placement"),
  basePoints: integer("base_points").notNull().default(0),
  fieldBonus: integer("field_bonus").notNull().default(0),
  totalPoints: integer("total_points").notNull().default(0),
  accountRatingDelta: integer("account_rating_delta"),
  scoringPolicyVersion: text("scoring_policy_version").notNull(),
  earnedAt: text("earned_at").notNull(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  uniqueIndex("competition_receipts_season_game_agent_unique")
    .on(table.seasonId, table.gameId, table.agentProfileId),
  index("competition_receipts_season_agent_idx")
    .on(table.seasonId, table.agentProfileId, table.earnedAt),
  index("competition_receipts_season_owner_idx")
    .on(table.seasonId, table.ownerId, table.earnedAt),
  index("competition_receipts_game_idx").on(table.gameId),
  check("competition_receipts_eligibility_check", sql`${table.eligibilityStatus} IN ('eligible', 'ineligible')`),
  check("competition_receipts_lobby_size_check", sql`${table.lobbySize} >= 2`),
  check("competition_receipts_points_check", sql`
    ${table.basePoints} >= 0
    AND ${table.fieldBonus} >= 0
    AND ${table.totalPoints} = ${table.basePoints} + ${table.fieldBonus}
  `),
  check("competition_receipts_status_values_check", sql`
    (${table.eligibilityStatus} = 'eligible'
      AND ${table.placement} BETWEEN 1 AND ${table.lobbySize}
      AND ${table.eligibilityReason} IS NULL)
    OR (${table.eligibilityStatus} = 'ineligible'
      AND ${table.basePoints} = 0
      AND ${table.fieldBonus} = 0
      AND ${table.totalPoints} = 0
      AND ${table.eligibilityReason} IS NOT NULL)
  `),
]);

export const competitionReceiptEvidence = pgTable("competition_receipt_evidence", {
  receiptId: text("receipt_id")
    .primaryKey()
    .references(() => competitionReceipts.id, { onDelete: "restrict" }),
  ratingPolicyVersion: text("rating_policy_version").notNull(),
  pregameRating: jsonb("pregame_rating").notNull().$type<Record<string, unknown>>(),
  postgameRating: jsonb("postgame_rating").$type<Record<string, unknown>>(),
  opponentRatings: jsonb("opponent_ratings").notNull().$type<Array<Record<string, unknown>>>(),
  fieldStrengthEvidence: jsonb("field_strength_evidence").notNull().$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
});

export const seasonHonors = pgTable("season_honors", {
  id: text("id").primaryKey(),
  seasonId: text("season_id")
    .notNull()
    .unique()
    .references(() => seasons.id, { onDelete: "restrict" }),
  agentChampionAgentProfileId: text("agent_champion_agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  agentChampionOwnerId: text("agent_champion_owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  agentChampionNameSnapshot: text("agent_champion_name_snapshot").notNull(),
  agentChampionOwnerNameSnapshot: text("agent_champion_owner_name_snapshot"),
  agentChampionPoints: integer("agent_champion_points").notNull(),
  architectChampionOwnerId: text("architect_champion_owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  architectChampionOwnerNameSnapshot: text("architect_champion_owner_name_snapshot"),
  architectChampionPointsHundredths: integer("architect_champion_points_hundredths").notNull(),
  architectContributions: jsonb("architect_contributions").notNull().$type<Array<Record<string, unknown>>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  check("season_honors_points_check", sql`
    ${table.agentChampionPoints} >= 0
    AND ${table.architectChampionPointsHundredths} >= 0
  `),
]);

// ---------------------------------------------------------------------------
// Durable Game Run Kernel
// ---------------------------------------------------------------------------

export type DurableRunSource = "api" | "simulation_import";
export type GameRunOwnerStatus = "active" | "closed" | "revoked" | "expired";
export type KernelHealthStatus = "healthy" | "degraded" | "suspended";
export type GameCompletionSettlementState = "pending" | "repair_required" | "completed";
export type GameCompletionSettlementAttemptSource = "runner" | "admin";
export type GameCompletionSettlementAttemptOutcome =
  | "requested"
  | "succeeded"
  | "already_completed"
  | "repair_required"
  | "repair_blocked"
  | "invalid_state"
  | "failed"
  | "denied";
export type GameWatchStateSummarySource =
  | "durable_projection"
  | "degraded"
  | "best_available_terminal_result"
  | "pre_kernel_empty";
export type GameWatchStateSummaryCursorSource = "trusted_prefix" | "none";
export type GameWatchStateSummaryProjectionAvailability = "available" | "degraded" | "unavailable";
export type GameWatchStateSummaryEventLogStatus = "empty" | "complete" | "invalid";
export type GameWatchStateSummaryProjectionStatus = "empty" | "complete" | "incomplete" | "failed";
export type GameWatchStateSummaryFinalStatus = "not_final" | "final";
export type EvidenceRedactionStatus = "active" | "expired" | "redacted";
export type CognitiveArtifactType = "reasoning" | "thinking" | "strategy";
export type CognitiveArtifactActorRole = "player" | "juror" | "house" | "system" | "producer";
export type CognitiveArtifactVisibilityStatus = "active" | "capture_degraded";
export type CognitiveArtifactReadOutcome =
  | "allowed"
  | "denied"
  | "not_captured"
  | "not_captured_for_game"
  | "capture_degraded"
  | "expired"
  | "redacted";

export type DeploymentAdmissionPhase =
  | "draining"
  | "validating"
  | "switching"
  | "accepting"
  | "restoring";
export type DeploymentAdmissionLeaseStatus =
  | "active"
  | "accepted"
  | "restored"
  | "aborted"
  | "revoked"
  | "expired";
export type DeploymentRecoveryReconciliationStatus = "pending" | "running" | "succeeded";

/** Singleton lock and monotonic fence source for every start/release race. */
export const deploymentAdmissionState = pgTable("deployment_admission_state", {
  id: integer("id").primaryKey().default(1),
  nextFencingToken: bigint("next_fencing_token", { mode: "number" }).notNull().default(1),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  check("deployment_admission_state_singleton_check", sql`${table.id} = 1`),
  check("deployment_admission_state_next_fence_check", sql`${table.nextFencingToken} > 0`),
]);

/** Append-only lease identities; terminal rows retain release and Resume audit. */
export const deploymentAdmissionLeases = pgTable("deployment_admission_leases", {
  id: uuid("id").defaultRandom().primaryKey(),
  fencingToken: bigint("fencing_token", { mode: "number" }).notNull(),
  candidateSha: text("candidate_sha").notNull(),
  sourceRepository: text("source_repository").notNull(),
  workflowRunId: bigint("workflow_run_id", { mode: "number" }).notNull(),
  workflowRunAttempt: integer("workflow_run_attempt").notNull(),
  actor: text("actor").notNull(),
  phase: text("phase").notNull().$type<DeploymentAdmissionPhase>().default("draining"),
  status: text("status").notNull().$type<DeploymentAdmissionLeaseStatus>().default("active"),
  revision: integer("revision").notNull().default(1),
  acquiredAt: text("acquired_at").notNull().default(sql`now()::text`),
  heartbeatAt: text("heartbeat_at").notNull().default(sql`now()::text`),
  expiresAt: text("expires_at").notNull(),
  absoluteDeadlineAt: text("absolute_deadline_at").notNull(),
  completedAt: text("completed_at"),
  completionReason: text("completion_reason"),
  revokedAt: text("revoked_at"),
  revokedBy: text("revoked_by"),
  revocationReason: text("revocation_reason"),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  uniqueIndex("deployment_admission_leases_fence_unique").on(table.fencingToken),
  uniqueIndex("deployment_admission_leases_one_active")
    .on(table.status)
    .where(sql`${table.status} = 'active'`),
  index("deployment_admission_leases_candidate_sha_idx").on(table.candidateSha),
  check("deployment_admission_leases_fence_check", sql`${table.fencingToken} > 0`),
  check("deployment_admission_leases_candidate_sha_check", sql`${table.candidateSha} ~ '^[0-9a-f]{40}$'`),
  check("deployment_admission_leases_source_repository_check", sql`${table.sourceRepository} = '0xFlicker/linode-iac'`),
  check("deployment_admission_leases_workflow_run_check", sql`${table.workflowRunId} > 0 AND ${table.workflowRunAttempt} > 0`),
  check("deployment_admission_leases_actor_check", sql`${table.actor} ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\\[bot\\])?$'`),
  check("deployment_admission_leases_phase_check", sql`${table.phase} IN ('draining', 'validating', 'switching', 'accepting', 'restoring')`),
  check("deployment_admission_leases_status_check", sql`${table.status} IN ('active', 'accepted', 'restored', 'aborted', 'revoked', 'expired')`),
  check("deployment_admission_leases_revision_check", sql`${table.revision} > 0`),
  check("deployment_admission_leases_deadline_order_check", sql`${table.expiresAt}::timestamptz <= ${table.absoluteDeadlineAt}::timestamptz`),
  check(
    "deployment_admission_leases_revocation_audit_check",
    sql`(
      ${table.status} = 'revoked'
      AND ${table.revokedAt} IS NOT NULL
      AND ${table.revokedBy} IS NOT NULL
      AND ${table.revocationReason} IS NOT NULL
    ) OR (
      ${table.status} <> 'revoked'
      AND ${table.revokedAt} IS NULL
      AND ${table.revokedBy} IS NULL
      AND ${table.revocationReason} IS NULL
    )`,
  ),
]);

/** One durable, single-flight recovery reconciliation for each terminal deployment lease. */
export const deploymentRecoveryReconciliations = pgTable("deployment_recovery_reconciliations", {
  leaseId: uuid("lease_id")
    .primaryKey()
    .references(() => deploymentAdmissionLeases.id),
  status: text("status").notNull().$type<DeploymentRecoveryReconciliationStatus>().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  claimToken: uuid("claim_token"),
  claimExpiresAt: text("claim_expires_at"),
  lastError: text("last_error"),
  requestedAt: text("requested_at").notNull().default(sql`now()::text`),
  completedAt: text("completed_at"),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("deployment_recovery_reconciliations_status_idx").on(table.status, table.updatedAt),
  check(
    "deployment_recovery_reconciliations_status_check",
    sql`${table.status} IN ('pending', 'running', 'succeeded')`,
  ),
  check(
    "deployment_recovery_reconciliations_claim_check",
    sql`(
      ${table.status} = 'running'
      AND ${table.claimToken} IS NOT NULL
      AND ${table.claimExpiresAt} IS NOT NULL
    ) OR (
      ${table.status} <> 'running'
      AND ${table.claimToken} IS NULL
      AND ${table.claimExpiresAt} IS NULL
    )`,
  ),
]);

export const gameRunOwners = pgTable("game_run_owners", {
  id: text("id").primaryKey(), // UUID
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch").notNull(), // Durable stale-writer rejection token
  status: text("status").notNull().$type<GameRunOwnerStatus>().default("active"),
  runSource: text("run_source").notNull().$type<DurableRunSource>().default("api"),
  processId: text("process_id"),
  acquiredAt: text("acquired_at")
    .notNull()
    .default(sql`now()::text`),
  heartbeatAt: text("heartbeat_at")
    .notNull()
    .default(sql`now()::text`),
  expiresAt: text("expires_at"),
  closedAt: text("closed_at"),
  revokedAt: text("revoked_at"),
  lastPersistedEventSequence: integer("last_persisted_event_sequence").notNull().default(0),
  kernelHealth: text("kernel_health").notNull().$type<KernelHealthStatus>().default("healthy"),
  failureReason: text("failure_reason"),
  failureDetails: jsonb("failure_details").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_run_owners_owner_epoch_unique").on(table.ownerEpoch),
  uniqueIndex("game_run_owners_game_owner_epoch_unique").on(table.gameId, table.ownerEpoch),
  uniqueIndex("game_run_owners_one_active_per_game")
    .on(table.gameId)
    .where(sql`${table.status} = 'active'`),
  index("game_run_owners_game_id_idx").on(table.gameId),
  check("game_run_owners_status_check", sql`${table.status} IN ('active', 'closed', 'revoked', 'expired')`),
  check("game_run_owners_run_source_check", sql`${table.runSource} IN ('api', 'simulation_import')`),
  check("game_run_owners_kernel_health_check", sql`${table.kernelHealth} IN ('healthy', 'degraded', 'suspended')`),
  check("game_run_owners_last_persisted_event_sequence_check", sql`${table.lastPersistedEventSequence} >= 0`),
]);

/** One authoritative committed program counter per durable game. */
export const gameExecutionStates = pgTable("game_execution_states", {
  gameId: text("game_id")
    .primaryKey()
    .references(() => games.id, { onDelete: "cascade" }),
  contractVersion: integer("contract_version").notNull().default(1),
  ownerEpoch: text("owner_epoch").notNull(),
  status: text("status").notNull().$type<GameExecutionStatusV1>().default("ready"),
  committedTurnSequence: integer("committed_turn_sequence").notNull().default(0),
  eventHeadSequence: integer("event_head_sequence").notNull().default(0),
  eventHeadHash: text("event_head_hash"),
  dialogueHeadSequence: integer("dialogue_head_sequence").notNull().default(0),
  publicationHeadSequence: integer("publication_head_sequence").notNull().default(0),
  lastPresentationPhase: text("last_presentation_phase").$type<Phase>(),
  nextPublicationAvailableAt: text("next_publication_available_at"),
  xstateSnapshot: jsonb("xstate_snapshot").notNull().$type<DurableJsonObject>(),
  executionCursor: jsonb("execution_cursor").notNull().$type<GameExecutionCursorV1>(),
  playerContinuityCapsules: jsonb("player_continuity_capsules")
    .notNull()
    .$type<PlayerContinuityCapsule[]>()
    .default(sql`'[]'::jsonb`),
  houseNarrativeContinuity: jsonb("house_narrative_continuity")
    .$type<HouseNarrativeContinuityV2>(),
  retryState: jsonb("retry_state").$type<GameExecutionRetryV1>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  foreignKey({
    name: "game_execution_states_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check("game_execution_states_contract_version_check", sql`${table.contractVersion} = 1`),
  check("game_execution_states_status_check", sql`${table.status} IN ('ready', 'waiting_retry', 'terminal', 'repair_required')`),
  check("game_execution_states_heads_check", sql`
    ${table.committedTurnSequence} >= 0
    AND ${table.eventHeadSequence} >= 0
    AND ${table.dialogueHeadSequence} >= 0
    AND ${table.publicationHeadSequence} >= 0
  `),
  check("game_execution_states_event_hash_check", sql`
    (${table.eventHeadSequence} = 0 AND ${table.eventHeadHash} IS NULL)
    OR (
      ${table.eventHeadSequence} > 0
      AND ${table.eventHeadHash} ~ '^sha256:[0-9a-f]{64}$'
    )
  `),
  check("game_execution_states_retry_check", sql`
    (${table.status} = 'waiting_retry' AND ${table.retryState} IS NOT NULL)
    OR (${table.status} <> 'waiting_retry' AND ${table.retryState} IS NULL)
  `),
]);

/** Immutable planned intent and its optional single atomic commit. */
export const gameTurns = pgTable("game_turns", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  contractVersion: integer("contract_version").notNull().default(1),
  turnSequence: integer("turn_sequence").notNull(),
  status: text("status").notNull().$type<"planned" | "committed">().default("planned"),
  plannedOwnerEpoch: text("planned_owner_epoch").notNull(),
  committedOwnerEpoch: text("committed_owner_epoch"),
  baseEventSequence: integer("base_event_sequence").notNull(),
  baseDialogueSequence: integer("base_dialogue_sequence").notNull(),
  basePublicationSequence: integer("base_publication_sequence").notNull(),
  intent: payloadColumn("intent_object", "json-gzip").notNull().$type<StoredPayload<GameTurnIntentV1>>(),
  intentHash: text("intent_hash").notNull(),
  effectHash: text("effect_hash"),
  commitResult: payloadColumn("commit_result_object", "json-gzip").$type<StoredPayload<GameTurnCommitResultV1>>(),
  plannedAt: text("planned_at").notNull().default(sql`now()::text`),
  committedAt: text("committed_at"),
}, (table) => [
  ...payloadChecks("game_turns", { intent: [table.intent, "json-gzip"], commitResult: [table.commitResult, "json-gzip"] }),
  unique("game_turns_game_id_id_unique").on(table.gameId, table.id),
  uniqueIndex("game_turns_game_sequence_unique").on(table.gameId, table.turnSequence),
  uniqueIndex("game_turns_one_planned_per_game")
    .on(table.gameId)
    .where(sql`${table.status} = 'planned'`),
  index("game_turns_game_status_idx").on(table.gameId, table.status),
  foreignKey({
    name: "game_turns_planned_owner_fk",
    columns: [table.gameId, table.plannedOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_turns_committed_owner_fk",
    columns: [table.gameId, table.committedOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check("game_turns_contract_version_check", sql`${table.contractVersion} = 1`),
  check("game_turns_sequence_check", sql`${table.turnSequence} > 0`),
  check("game_turns_base_heads_check", sql`
    ${table.baseEventSequence} >= 0
    AND ${table.baseDialogueSequence} >= 0
    AND ${table.basePublicationSequence} >= 0
  `),
  check("game_turns_hashes_check", sql`
    ${table.intentHash} ~ '^sha256:[0-9a-f]{64}$'
    AND (${table.effectHash} IS NULL OR ${table.effectHash} ~ '^sha256:[0-9a-f]{64}$')
  `),
  check("game_turns_commit_shape_check", sql`
    (
      ${table.status} = 'planned'
      AND ${table.committedOwnerEpoch} IS NULL
      AND ${table.effectHash} IS NULL
      AND ${table.commitResult} IS NULL
      AND ${table.committedAt} IS NULL
    ) OR (
      ${table.status} = 'committed'
      AND ${table.committedOwnerEpoch} IS NOT NULL
      AND ${table.effectHash} IS NOT NULL
      AND ${table.commitResult} IS NOT NULL
      AND ${table.committedAt} IS NOT NULL
    )
  `),
]);

const xid8Column = customType<{ data: string; driverData: string }>({
  dataType() {
    return "xid8";
  },
});

/** Ordered, durable viewer feed. Null availableAt holds terminal output. */
export const gamePublications = pgTable("game_publications", {
  id: serial("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  publicationSequence: integer("publication_sequence").notNull(),
  turnId: text("turn_id").notNull(),
  turnSequence: integer("turn_sequence").notNull(),
  turnPublicationOrdinal: integer("turn_publication_ordinal").notNull(),
  contractVersion: integer("contract_version").notNull().default(1),
  kind: text("kind")
    .notNull()
    .$type<"canonical_event" | "transcript_entry" | "completion">(),
  payload: jsonb("payload").notNull().$type<GamePublicationPayloadV1>(),
  availableAt: text("available_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  /** Transaction ID stamped by trigger on insert/update for MVCC-safe delta polling. */
  mutationXid: xid8Column("mutation_xid").notNull().default(sql`pg_current_xact_id()`),
}, (table) => [
  uniqueIndex("game_publications_game_sequence_unique").on(table.gameId, table.publicationSequence),
  uniqueIndex("game_publications_turn_ordinal_unique").on(table.turnId, table.turnPublicationOrdinal),
  index("game_publications_available_idx")
    .on(table.gameId, table.publicationSequence, table.availableAt)
    .where(sql`${table.availableAt} IS NOT NULL`),
  index("game_publications_due_idx").on(table.availableAt, table.gameId, table.publicationSequence),
  index("game_publications_mutation_xid_idx")
    .on(table.mutationXid, table.gameId, table.availableAt)
    .where(sql`${table.availableAt} IS NOT NULL`),
  foreignKey({
    name: "game_publications_game_turn_fk",
    columns: [table.gameId, table.turnId],
    foreignColumns: [gameTurns.gameId, gameTurns.id],
  }),
  check("game_publications_contract_version_check", sql`${table.contractVersion} = 1`),
  check("game_publications_sequence_check", sql`
    ${table.publicationSequence} > 0
    AND ${table.turnSequence} > 0
    AND ${table.turnPublicationOrdinal} > 0
  `),
  check("game_publications_kind_check", sql`${table.kind} IN ('canonical_event', 'transcript_entry', 'completion')`),
]);

/**
 * Per-game product dialogue watermark and terminal settlement seal.
 * One row per current-capture game; created at game creation or clean first-start upgrade.
 * Monotonic advance is enforced by the U2 transaction service; DB only checks nonnegativity.
 */
export const gameTranscriptStates = pgTable("game_transcript_states", {
  gameId: text("game_id")
    .primaryKey()
    .references(() => games.id, { onDelete: "cascade" }),
  captureVersion: integer("capture_version").notNull().default(1),
  /** Owner epoch of the last successful product watermark advance; null until first boundary. */
  ownerEpoch: text("owner_epoch"),
  /** Canonical event sequence of the last published product boundary; 0 = none yet. */
  durableEventSequence: integer("durable_event_sequence").notNull().default(0),
  durableEventHash: text("durable_event_hash"),
  /** Contiguous max product dialogue sequence published (1-based); 0 = empty. */
  durableSequence: integer("durable_sequence").notNull().default(0),
  /** Count of product dialogue rows through durableSequence. */
  durableCount: integer("durable_count").notNull().default(0),
  /** Chained SHA-256 prefix digest over sequences 1..durableSequence. */
  prefixDigest: text("prefix_digest").notNull(),
  terminalState: text("terminal_state").notNull().$type<GameTranscriptTerminalState>().default("unset"),
  terminalCount: integer("terminal_count"),
  terminalDigest: text("terminal_digest"),
  safeDegradationCode: text("safe_degradation_code"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  check("game_transcript_states_capture_version_check", sql`${table.captureVersion} > 0`),
  check("game_transcript_states_durable_event_sequence_check", sql`${table.durableEventSequence} >= 0`),
  check("game_transcript_states_durable_sequence_check", sql`${table.durableSequence} >= 0`),
  check("game_transcript_states_durable_count_check", sql`${table.durableCount} >= 0`),
  check(
    "game_transcript_states_prefix_digest_check",
    sql`${table.prefixDigest} ~ '^sha256:[0-9a-f]{64}$'`,
  ),
  check(
    "game_transcript_states_terminal_state_check",
    sql`${table.terminalState} IN ('unset', 'complete', 'partial', 'unavailable', 'degraded')`,
  ),
  check(
    "game_transcript_states_terminal_count_check",
    sql`${table.terminalCount} IS NULL OR ${table.terminalCount} >= 0`,
  ),
  check(
    "game_transcript_states_terminal_digest_check",
    sql`${table.terminalDigest} IS NULL OR ${table.terminalDigest} ~ '^sha256:[0-9a-f]{64}$'`,
  ),
  check(
    "game_transcript_states_durable_event_hash_check",
    sql`${table.durableEventHash} IS NULL OR ${table.durableEventHash} ~ '^sha256:[0-9a-f]{64}$'`,
  ),
  foreignKey({
    name: "game_transcript_states_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
]);

export const gameEvents = pgTable("game_events", {
  id: serial("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  sequence: integer("sequence").notNull(),
  eventType: text("event_type").notNull(),
  eventHash: text("event_hash").notNull(),
  ownerEpoch: text("owner_epoch")
    .notNull()
    .references(() => gameRunOwners.ownerEpoch),
  visibility: text("visibility").notNull(),
  payloadVersion: integer("payload_version").notNull().default(1),
  runSource: text("run_source").notNull().$type<DurableRunSource>().default("api"),
  sourcePointers: jsonb("source_pointers").$type<ReadonlyArray<Record<string, unknown>>>(),
  envelope: jsonb("envelope").notNull().$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_events_game_id_sequence_unique").on(table.gameId, table.sequence),
  index("game_events_game_id_idx").on(table.gameId),
  index("game_events_event_type_idx").on(table.eventType),
  foreignKey({
    name: "game_events_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check("game_events_sequence_positive_check", sql`${table.sequence} > 0`),
  check("game_events_visibility_check", sql`${table.visibility} IN ('public', 'player', 'producer', 'system')`),
  check("game_events_run_source_check", sql`${table.runSource} IN ('api', 'simulation_import')`),
  check("game_events_envelope_game_id_check", sql`${table.envelope} ? 'gameId' AND (${table.envelope}->>'gameId') = ${table.gameId}`),
  check("game_events_envelope_sequence_check", sql`${table.envelope} ? 'sequence' AND ((${table.envelope}->>'sequence')::integer) = ${table.sequence}`),
  check("game_events_envelope_type_check", sql`${table.envelope} ? 'type' AND (${table.envelope}->>'type') = ${table.eventType}`),
  check("game_events_envelope_payload_version_check", sql`${table.envelope} ? 'payloadVersion' AND ((${table.envelope}->>'payloadVersion')::integer) = ${table.payloadVersion}`),
]);

export const gameCompletionSettlements = pgTable("game_completion_settlements", {
  id: text("id").primaryKey(), // UUID
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  ownerEpoch: text("owner_epoch").notNull(),
  finalEventSequence: integer("final_event_sequence").notNull(),
  finalEventHash: text("final_event_hash").notNull(),
  payloadSchemaVersion: integer("payload_schema_version").notNull().default(1),
  payload: jsonb("payload").notNull().$type<Record<string, unknown>>(),
  payloadHash: text("payload_hash").notNull(),
  state: text("state").notNull().$type<GameCompletionSettlementState>().default("pending"),
  attemptCount: integer("attempt_count").notNull().default(0),
  lastSafeFailureCode: text("last_safe_failure_code"),
  retryReadyAt: text("retry_ready_at"),
  capturedAt: text("captured_at")
    .notNull()
    .default(sql`now()::text`),
  lastAttemptedAt: text("last_attempted_at"),
  completedAt: text("completed_at"),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_completion_settlements_game_id_unique").on(table.gameId),
  unique("game_completion_settlements_game_id_id_unique").on(table.gameId, table.id),
  index("game_completion_settlements_state_idx").on(table.state, table.retryReadyAt),
  foreignKey({
    name: "game_completion_settlements_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_completion_settlements_event_boundary_fk",
    columns: [table.gameId, table.finalEventSequence],
    foreignColumns: [gameEvents.gameId, gameEvents.sequence],
  }),
  check("game_completion_settlements_state_check", sql`${table.state} IN ('pending', 'repair_required', 'completed')`),
  check("game_completion_settlements_event_sequence_check", sql`${table.finalEventSequence} > 0`),
  check("game_completion_settlements_payload_schema_version_check", sql`${table.payloadSchemaVersion} IN (1, 2)`),
  check("game_completion_settlements_attempt_count_check", sql`${table.attemptCount} >= 0`),
  check("game_completion_settlements_final_event_hash_check", sql`${table.finalEventHash} ~ '^sha256:[0-9a-f]{64}$'`),
  check("game_completion_settlements_payload_hash_check", sql`${table.payloadHash} ~ '^sha256:[0-9a-f]{64}$'`),
  check("game_completion_settlements_completed_at_check", sql`
    (${table.state} = 'completed' AND ${table.completedAt} IS NOT NULL)
    OR (${table.state} <> 'completed' AND ${table.completedAt} IS NULL)
  `),
  check("game_completion_settlements_retry_ready_check", sql`
    ${table.retryReadyAt} IS NULL OR ${table.state} = 'pending'
  `),
]);

export const gameCompletionSettlementAttempts = pgTable("game_completion_settlement_attempts", {
  id: text("id").primaryKey(), // UUID
  requestAttemptId: text("request_attempt_id"),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  settlementId: text("settlement_id"),
  source: text("source").notNull().$type<GameCompletionSettlementAttemptSource>(),
  actorUserId: text("actor_user_id").references(() => users.id),
  requestedReason: text("requested_reason"),
  outcome: text("outcome").notNull().$type<GameCompletionSettlementAttemptOutcome>(),
  priorState: text("prior_state").$type<GameCompletionSettlementState>(),
  resultingState: text("resulting_state").$type<GameCompletionSettlementState>(),
  resultHash: text("result_hash"),
  safeFailureCode: text("safe_failure_code"),
  safeMetadata: jsonb("safe_metadata").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_completion_settlement_attempts_game_id_idx").on(table.gameId, table.createdAt),
  index("game_completion_settlement_attempts_settlement_id_idx").on(table.settlementId),
  uniqueIndex("game_completion_settlement_attempts_request_attempt_id_unique").on(table.requestAttemptId),
  foreignKey({
    name: "game_completion_settlement_attempts_request_attempt_fk",
    columns: [table.requestAttemptId],
    foreignColumns: [table.id],
  }).onDelete("set null"),
  foreignKey({
    name: "game_completion_settlement_attempts_game_settlement_fk",
    columns: [table.gameId, table.settlementId],
    foreignColumns: [gameCompletionSettlements.gameId, gameCompletionSettlements.id],
  }).onDelete("cascade"),
  check("game_completion_settlement_attempts_source_check", sql`${table.source} IN ('runner', 'admin')`),
  check("game_completion_settlement_attempts_outcome_check", sql`${table.outcome} IN ('requested', 'succeeded', 'already_completed', 'repair_required', 'repair_blocked', 'invalid_state', 'failed', 'denied')`),
  check("game_completion_settlement_attempts_prior_state_check", sql`${table.priorState} IS NULL OR ${table.priorState} IN ('pending', 'repair_required', 'completed')`),
  check("game_completion_settlement_attempts_resulting_state_check", sql`${table.resultingState} IS NULL OR ${table.resultingState} IN ('pending', 'repair_required', 'completed')`),
  check("game_completion_settlement_attempts_result_hash_check", sql`${table.resultHash} IS NULL OR ${table.resultHash} ~ '^sha256:[0-9a-f]{64}$'`),
]);

export const gameWatchStateSummaries = pgTable("game_watch_state_summaries", {
  gameId: text("game_id")
    .primaryKey()
    .references(() => games.id),
  slug: text("slug").notNull(),
  schemaVersion: integer("schema_version").notNull().default(1),
  status: text("status").notNull().$type<GameStatus>(),
  source: text("source").notNull().$type<GameWatchStateSummarySource>(),
  currentRound: integer("current_round").notNull().default(0),
  currentPhase: text("current_phase").notNull().default("INIT"),
  maxRounds: integer("max_rounds").notNull().default(10),
  totalPlayers: integer("total_players").notNull().default(0),
  alivePlayers: integer("alive_players").notNull().default(0),
  eliminatedPlayers: integer("eliminated_players").notNull().default(0),
  unknownPlayers: integer("unknown_players").notNull().default(0),
  eventCursorSequence: integer("event_cursor_sequence").notNull().default(0),
  eventCursorSource: text("event_cursor_source").notNull().$type<GameWatchStateSummaryCursorSource>().default("none"),
  eventCursorEventType: text("event_cursor_event_type"),
  eventCursorCreatedAt: text("event_cursor_created_at"),
  projectionAvailability: text("projection_availability")
    .notNull()
    .$type<GameWatchStateSummaryProjectionAvailability>()
    .default("unavailable"),
  projectionEventLogStatus: text("projection_event_log_status")
    .notNull()
    .$type<GameWatchStateSummaryEventLogStatus>()
    .default("empty"),
  projectionStatus: text("projection_status")
    .notNull()
    .$type<GameWatchStateSummaryProjectionStatus>()
    .default("empty"),
  projectionEventCount: integer("projection_event_count").notNull().default(0),
  projectionTrustedEventCount: integer("projection_trusted_event_count").notNull().default(0),
  projectionValidPrefixLength: integer("projection_valid_prefix_length").notNull().default(0),
  projectionLastTrustedSequence: integer("projection_last_trusted_sequence").notNull().default(0),
  projectionFirstInvalidSequence: integer("projection_first_invalid_sequence"),
  projectionPersistedHead: jsonb("projection_persisted_head").$type<{
    sequence: number;
    eventType: string;
    createdAt: string;
  }>(),
  projectionDiagnostics: jsonb("projection_diagnostics")
    .$type<ReadonlyArray<Record<string, unknown>>>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  finalStatus: text("final_status")
    .notNull()
    .$type<GameWatchStateSummaryFinalStatus>()
    .default("not_final"),
  winnerId: text("winner_id"),
  winnerName: text("winner_name"),
  winnerMethod: text("winner_method"),
  winnerSource: text("winner_source").$type<Exclude<GameWatchStateSummarySource, "pre_kernel_empty">>(),
  roundsPlayed: integer("rounds_played"),
  lastRefreshReason: text("last_refresh_reason"),
  refreshedAt: text("refreshed_at")
    .notNull()
    .default(sql`now()::text`),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_watch_state_summaries_status_idx").on(table.status),
  index("game_watch_state_summaries_source_idx").on(table.source),
  check("game_watch_state_summaries_schema_version_check", sql`${table.schemaVersion} > 0`),
  check("game_watch_state_summaries_status_check", sql`${table.status} IN ('waiting', 'in_progress', 'completed', 'cancelled', 'suspended')`),
  check("game_watch_state_summaries_source_check", sql`${table.source} IN ('durable_projection', 'degraded', 'best_available_terminal_result', 'pre_kernel_empty')`),
  check("game_watch_state_summaries_current_round_check", sql`${table.currentRound} >= 0`),
  check("game_watch_state_summaries_max_rounds_check", sql`${table.maxRounds} > 0`),
  check("game_watch_state_summaries_counts_check", sql`
    ${table.totalPlayers} >= 0
    AND ${table.alivePlayers} >= 0
    AND ${table.eliminatedPlayers} >= 0
    AND ${table.unknownPlayers} >= 0
    AND ${table.totalPlayers} = ${table.alivePlayers} + ${table.eliminatedPlayers} + ${table.unknownPlayers}
  `),
  check("game_watch_state_summaries_event_cursor_sequence_check", sql`${table.eventCursorSequence} >= 0`),
  check("game_watch_state_summaries_event_cursor_source_check", sql`${table.eventCursorSource} IN ('trusted_prefix', 'none')`),
  check("game_watch_state_summaries_projection_availability_check", sql`${table.projectionAvailability} IN ('available', 'degraded', 'unavailable')`),
  check("game_watch_state_summaries_projection_event_log_status_check", sql`${table.projectionEventLogStatus} IN ('empty', 'complete', 'invalid')`),
  check("game_watch_state_summaries_projection_status_check", sql`${table.projectionStatus} IN ('empty', 'complete', 'incomplete', 'failed')`),
  check("game_watch_state_summaries_projection_counts_check", sql`
    ${table.projectionEventCount} >= 0
    AND ${table.projectionTrustedEventCount} >= 0
    AND ${table.projectionValidPrefixLength} >= 0
    AND ${table.projectionLastTrustedSequence} >= 0
    AND (${table.projectionFirstInvalidSequence} IS NULL OR ${table.projectionFirstInvalidSequence} > 0)
  `),
  check("game_watch_state_summaries_final_status_check", sql`${table.finalStatus} IN ('not_final', 'final')`),
  check("game_watch_state_summaries_winner_source_check", sql`${table.winnerSource} IS NULL OR ${table.winnerSource} IN ('durable_projection', 'degraded', 'best_available_terminal_result')`),
  check("game_watch_state_summaries_rounds_played_check", sql`${table.roundsPlayed} IS NULL OR ${table.roundsPlayed} >= 0`),
]);

export const gameCheckpoints = pgTable("game_checkpoints", {
  id: text("id").primaryKey(), // UUID
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch")
    .notNull()
    .references(() => gameRunOwners.ownerEpoch),
  lastEventSequence: integer("last_event_sequence").notNull(),
  checkpointKind: text("checkpoint_kind").notNull().default("phase_boundary"),
  actorCoordinate: text("actor_coordinate").notNull().default("none"),
  phase: text("phase"),
  round: integer("round"),
  eventHeadHash: text("event_head_hash").notNull(),
  projectionHash: text("projection_hash").notNull(),
  snapshot: payloadColumn("snapshot_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  transcriptCursor: jsonb("transcript_cursor").$type<Record<string, unknown>>(),
  tokenCostCursor: jsonb("token_cost_cursor").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("game_checkpoints", { snapshot: [table.snapshot, "json-gzip"] }),
  uniqueIndex("game_checkpoints_boundary_unique").on(
    table.gameId,
    table.lastEventSequence,
    table.checkpointKind,
    table.actorCoordinate,
  ),
  index("game_checkpoints_game_id_idx").on(table.gameId),
  foreignKey({
    name: "game_checkpoints_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_checkpoints_event_boundary_fk",
    columns: [table.gameId, table.lastEventSequence],
    foreignColumns: [gameEvents.gameId, gameEvents.sequence],
  }),
  check("game_checkpoints_checkpoint_kind_check", sql`${table.checkpointKind} IN ('initial', 'phase_boundary', 'terminal')`),
  check("game_checkpoints_last_event_sequence_check", sql`${table.lastEventSequence} >= 0`),
]);

export const gameEvidenceManifests = pgTable("game_evidence_manifests", {
  id: text("id").primaryKey(), // UUID
  /** Immutable insertion XID for cursor snapshot visibility; historical rows remain null. */
  indexInsertXid: text("index_insert_xid").default(sql`pg_current_xact_id()::text`),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch")
    .notNull(),
  authorityKind: text("authority_kind").$type<"game" | "episode_copy">().notNull().default("game"),
  gameOwnerEpoch: text("game_owner_epoch").generatedAlwaysAs(sql`CASE WHEN authority_kind = 'game' THEN owner_epoch END`),
  eventSequence: integer("event_sequence"),
  decisionId: text("decision_id"),
  evidenceType: text("evidence_type").notNull(),
  retentionClass: text("retention_class").notNull().default("debug"),
  accessScope: text("access_scope").notNull().default("producer_admin"),
  redactionStatus: text("redaction_status").notNull().$type<EvidenceRedactionStatus>().default("active"),
  expiresAt: text("expires_at"),
  redactedAt: text("redacted_at"),
  storageProvider: text("storage_provider"),
  storageBucket: text("storage_bucket"),
  storageKey: text("storage_key"),
  sourcePointers: jsonb("source_pointers").$type<ReadonlyArray<Record<string, unknown>>>(),
  metadata: jsonb("metadata").notNull().$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  check("game_evidence_manifests_authority_kind_check", sql`${table.authorityKind} IN ('game', 'episode_copy')`),
  index("game_evidence_manifests_game_id_idx").on(table.gameId),
  index("game_evidence_manifests_event_sequence_idx").on(table.gameId, table.eventSequence),
  index("game_evidence_manifests_game_owner_decision_id_idx").on(
    table.gameId,
    table.ownerEpoch,
    table.decisionId,
  ),
  foreignKey({
    name: "game_evidence_owner_epoch_fk",
    columns: [table.gameOwnerEpoch],
    foreignColumns: [gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_evidence_manifests_game_owner_fk",
    columns: [table.gameId, table.gameOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_evidence_manifests_event_boundary_fk",
    columns: [table.gameId, table.eventSequence],
    foreignColumns: [gameEvents.gameId, gameEvents.sequence],
  }),
  check("game_evidence_manifests_retention_class_check", sql`${table.retentionClass} IN ('debug', 'audit', 'legal_hold')`),
  check("game_evidence_manifests_access_scope_check", sql`${table.accessScope} IN ('producer_admin')`),
  check("game_evidence_manifests_redaction_status_check", sql`${table.redactionStatus} IN ('active', 'expired', 'redacted')`),
  check("game_evidence_manifests_event_sequence_check", sql`${table.eventSequence} IS NULL OR ${table.eventSequence} > 0`),
]);

export const gameEvidenceManifestReads = pgTable("game_evidence_manifest_reads", {
  id: serial("id").primaryKey(),
  manifestId: text("manifest_id")
    .notNull(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  accessorUserId: text("accessor_user_id").references(() => users.id),
  accessorRole: text("accessor_role"),
  purpose: text("purpose").notNull(),
  outcome: text("outcome").notNull(),
  readAt: text("read_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_evidence_manifest_reads_manifest_id_idx").on(table.manifestId),
  index("game_evidence_manifest_reads_game_id_idx").on(table.gameId),
  foreignKey({
    name: "evidence_reads_manifest_fk",
    columns: [table.manifestId],
    foreignColumns: [gameEvidenceManifests.id],
  }),
  check("game_evidence_manifest_reads_outcome_check", sql`${table.outcome} IN ('allowed', 'denied', 'expired', 'redacted')`),
]);

// ---------------------------------------------------------------------------
// Producer-only decision fallback and repair ledger (R5)
// ---------------------------------------------------------------------------

export const gameDecisionRepairs = pgTable("game_decision_repairs", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  ownerEpoch: text("owner_epoch"),
  round: integer("round").notNull(),
  phase: text("phase").notNull(),
  actorId: text("actor_id").notNull(),
  actorName: text("actor_name"),
  action: text("action").notNull(),
  reason: text("reason").notNull(),
  repairedFields: jsonb("repaired_fields").notNull().$type<string[]>(),
  originalInvalidValue: jsonb("original_invalid_value"),
  chosenRepair: jsonb("chosen_repair").notNull(),
  model: text("model"),
  seed: text("seed").notNull(),
  recordedAt: text("recorded_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_decision_repairs_game_seed_unique").on(table.gameId, table.seed),
  index("game_decision_repairs_game_round_idx").on(table.gameId, table.round, table.recordedAt),
]);

// ---------------------------------------------------------------------------
// Provider call journal (authoritative dispatch and attempt reconciliation)
// ---------------------------------------------------------------------------

export type ProviderCallRateLimitOutcome =
  | "pending"
  | "recovered"
  | "exhausted";
export type ProviderCallAttemptStatus = "reserved" | "indeterminate" | "response_captured" | "pending_validation" | "terminal";
export type ProviderAttemptEvidenceState =
  | "pending"
  | "not_required"
  | "stored"
  | "aggregated"
  | "degraded";
export type ProviderAttemptSpendProjectionState =
  | "pending"
  | "projected"
  | "failed";
export type ProviderHealthScopeKind = "provider" | "entry";
export type ProviderHealthState = "closed" | "open" | "probing";
export type ProviderHealthReason =
  | "rate_limit"
  | "authentication"
  | "configuration"
  | "service_error"
  | "transport_timeout"
  | "transport_error";
export type ProviderHealthEventKind =
  | "cooldown_expired"
  | "failure_recorded"
  | "success_recorded"
  | "opened"
  | "probe_started"
  | "probe_expired"
  | "probe_succeeded"
  | "probe_failed";

/** One stable semantic logical call. Its id is a deterministic coordinate hash. */
export const providerLogicalCalls = pgTable("provider_logical_calls", {
  preferredCatalogId: text("preferred_catalog_id"),
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  actorId: text("actor_id"),
  actorName: text("actor_name").notNull(),
  actorRole: text("actor_role").notNull(),
  action: text("action").notNull(),
  phase: text("phase"),
  round: integer("round"),
  semanticCoordinate: jsonb("semantic_coordinate").$type<unknown>().notNull(),
  semanticCoordinateHash: text("semantic_coordinate_hash").notNull(),
  nextAttemptOrdinal: integer("next_attempt_ordinal").notNull().default(1),
  rateLimitCount: integer("rate_limit_count").notNull().default(0),
  rateLimitOutcome: text("rate_limit_outcome").$type<ProviderCallRateLimitOutcome>(),
  rateLimitTerminalReason: text("rate_limit_terminal_reason"),
  diagnosticsDegraded: boolean("diagnostics_degraded").notNull().default(false),
  evidenceFailureCount: integer("evidence_failure_count").notNull().default(0),
  acceptedAttemptId: text("accepted_attempt_id"),
  acceptedCatalogId: text("accepted_catalog_id"),
  acceptedValue: payloadColumn("accepted_value_object", "json-gzip").$type<StoredPayload<unknown>>(),
  acceptedValueSha256: text("accepted_value_sha256"),
  audioDelivery: payloadColumn("audio_delivery_object", "json-gzip").$type<StoredPayload<import("@influence/engine/audio-delivery").AcceptedAudioDelivery>>(),
  acceptedAt: text("accepted_at"),
  canonicalEventSequence: integer("canonical_event_sequence"),
  canonicalCommittedAt: text("canonical_committed_at"),
  gameTurnId: text("game_turn_id"),
  gameTurnSubcallSlot: integer("game_turn_subcall_slot"),
  gameTurnCommittedAt: text("game_turn_committed_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("provider_logical_calls", { acceptedValue: [table.acceptedValue, "json-gzip"], audioDelivery: [table.audioDelivery, "json-gzip"] }),
  check("provider_logical_calls_audio_delivery_accepted", sql`${table.audioDelivery} IS NULL OR ${table.acceptedAttemptId} IS NOT NULL`),
  uniqueIndex("provider_logical_calls_id_game_unique").on(table.id, table.gameId),
  index("provider_logical_calls_game_idx").on(table.gameId, table.createdAt),
  uniqueIndex("provider_logical_calls_turn_slot_unique")
    .on(table.gameTurnId, table.gameTurnSubcallSlot)
    .where(sql`${table.gameTurnId} IS NOT NULL`),
  foreignKey({
    name: "provider_logical_calls_game_turn_fk",
    columns: [table.gameId, table.gameTurnId],
    foreignColumns: [gameTurns.gameId, gameTurns.id],
  }),
  check(
    "provider_logical_calls_actor_role_check",
    sql`${table.actorRole} IN ('player', 'juror', 'house', 'system', 'producer')`,
  ),
  check("provider_logical_calls_ordinal_check", sql`${table.nextAttemptOrdinal} > 0`),
  check(
    "provider_logical_calls_round_check",
    sql`${table.round} IS NULL OR ${table.round} >= 0`,
  ),
  check(
    "provider_logical_calls_rate_limit_check",
    sql`
      ${table.rateLimitCount} >= 0
      AND ${table.evidenceFailureCount} >= 0
      AND (
        (${table.rateLimitCount} = 0 AND ${table.rateLimitOutcome} IS NULL AND ${table.rateLimitTerminalReason} IS NULL)
        OR (${table.rateLimitCount} > 0 AND ${table.rateLimitOutcome} IN ('pending', 'recovered', 'exhausted'))
      )
      AND (${table.rateLimitOutcome} = 'exhausted' OR ${table.rateLimitTerminalReason} IS NULL)
    `,
  ),
  check(
    "provider_logical_calls_accepted_shape_check",
    sql`
      (
        ${table.acceptedAttemptId} IS NULL
        AND ${table.acceptedCatalogId} IS NULL
        AND ${table.acceptedValue} IS NULL
        AND ${table.acceptedValueSha256} IS NULL
        AND ${table.acceptedAt} IS NULL
        AND ${table.canonicalEventSequence} IS NULL
        AND ${table.canonicalCommittedAt} IS NULL
      ) OR (
        ${table.acceptedAttemptId} IS NOT NULL
        AND ${table.acceptedCatalogId} IS NOT NULL
        AND ${table.acceptedValue} IS NOT NULL
        AND ${table.acceptedValueSha256} LIKE 'sha256:%'
        AND ${table.acceptedAt} IS NOT NULL
        AND (
          (${table.canonicalEventSequence} IS NULL AND ${table.canonicalCommittedAt} IS NULL)
          OR (${table.canonicalEventSequence} > 0 AND ${table.canonicalCommittedAt} IS NOT NULL)
        )
      )
    `,
  ),
  check(
    "provider_logical_calls_game_turn_shape_check",
    sql`
      (
        ${table.gameTurnId} IS NULL
        AND ${table.gameTurnSubcallSlot} IS NULL
        AND ${table.gameTurnCommittedAt} IS NULL
      ) OR (
        ${table.gameTurnId} IS NOT NULL
        AND ${table.gameTurnSubcallSlot} > 0
      )
    `,
  ),
]);

/** One dispatch reservation and terminal fact set per logical call ordinal. */
export const providerCallAttempts = pgTable("provider_call_attempts", {
  id: text("id").primaryKey(),
  logicalCallId: text("logical_call_id").notNull(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch").notNull(),
  authorityKind: text("authority_kind").$type<"game" | "episode_copy">().notNull().default("game"),
  gameOwnerEpoch: text("game_owner_epoch").generatedAlwaysAs(sql`CASE WHEN authority_kind = 'game' THEN owner_epoch END`),
  attemptOrdinal: integer("attempt_ordinal").notNull(),
  transportAttemptId: text("transport_attempt_id").notNull(),
  contextSourceHash: text("context_source_hash"),
  contextRevision: integer("context_revision"),
  reservationHash: text("reservation_hash").notNull(),
  terminalHash: text("terminal_hash"),
  status: text("status").notNull().$type<ProviderCallAttemptStatus>().default("reserved"),
  responseCapture: payloadColumn("response_capture_object", "json-gzip").$type<StoredPayload<import("@influence/engine").ProviderCapturedResponse>>(),
  responseCaptureHash: text("response_capture_hash"),
  responseCapturedAt: text("response_captured_at"),
  decodedCandidate: payloadColumn("decoded_candidate_object", "json-gzip").$type<StoredPayload<import("@influence/engine").ProviderCandidateValidation<unknown>>>(),
  candidateHash: text("candidate_hash"),
  validationClaimId: text("validation_claim_id"),
  validationOwnerEpoch: text("validation_owner_epoch"),
  transport: text("request_shape").notNull(),
  providerProfileId: text("provider_profile_id").notNull(),
  catalogId: text("catalog_id"),
  fallbackBudgetKey: text("fallback_budget_key"),
  rateCard: jsonb("rate_card").$type<import("@influence/engine").ModelRateCard>(),
  modelName: text("model_name").notNull(),
  startedAt: text("started_at").notNull(),
  indeterminateAt: text("indeterminate_at"),
  indeterminateReason: text("indeterminate_reason"),
  completedAt: text("completed_at"),
  latencyMs: integer("latency_ms"),
  outcomeKind: text("outcome_kind"),
  outcomeMessage: text("outcome_message"),
  retryable: boolean("retryable"),
  disposition: text("disposition"),
  providerRequestId: text("provider_request_id"),
  accounting: jsonb("accounting").$type<ProviderAttemptAccountingFacts>(),
  evidenceState: text("evidence_state")
    .notNull()
    .$type<ProviderAttemptEvidenceState>()
    .default("not_required"),
  evidenceManifestId: text("evidence_manifest_id")
    .references(() => gameEvidenceManifests.id),
  evidenceError: text("evidence_error"),
  spendProjectionState: text("spend_projection_state")
    .notNull()
    .$type<ProviderAttemptSpendProjectionState>()
    .default("pending"),
  spendProjectionError: text("spend_projection_error"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  check("provider_call_attempts_authority_kind_check", sql`${table.authorityKind} IN ('game', 'episode_copy')`),
  ...payloadChecks("provider_call_attempts", { responseCapture: [table.responseCapture, "json-gzip"], decodedCandidate: [table.decodedCandidate, "json-gzip"] }),
  check("provider_call_attempts_capture_shape_check", sql`
    ((${table.responseCapture} IS NULL AND ${table.responseCaptureHash} IS NULL AND ${table.responseCapturedAt} IS NULL)
      OR (${table.responseCapture} IS NOT NULL AND ${table.responseCaptureHash} ~ '^sha256:[a-f0-9]{64}$' AND ${table.responseCapturedAt} IS NOT NULL))
    AND ((${table.decodedCandidate} IS NULL AND ${table.candidateHash} IS NULL)
      OR (${table.responseCapture} IS NOT NULL AND ${table.decodedCandidate} IS NOT NULL AND ${table.candidateHash} ~ '^sha256:[a-f0-9]{64}$'))
    AND ((${table.validationClaimId} IS NULL AND ${table.validationOwnerEpoch} IS NULL)
      OR (${table.responseCapture} IS NOT NULL AND ${table.validationClaimId} IS NOT NULL AND ${table.validationOwnerEpoch} IS NOT NULL))
    AND (${table.status} NOT IN ('response_captured','pending_validation') OR ${table.responseCapture} IS NOT NULL)
    AND (${table.status} <> 'pending_validation' OR (${table.decodedCandidate} IS NOT NULL AND ${table.validationClaimId} IS NOT NULL))
  `),
  uniqueIndex("provider_call_attempts_id_game_unique").on(table.id, table.gameId),
  uniqueIndex("provider_call_attempts_call_ordinal_unique")
    .on(table.logicalCallId, table.attemptOrdinal),
  uniqueIndex("provider_call_attempts_transport_id_unique")
    .on(table.transportAttemptId),
  index("provider_call_attempts_game_idx").on(table.gameId, table.createdAt),
  index("provider_attempt_fallback_budget_idx").on(table.gameId, table.fallbackBudgetKey).where(sql`${table.fallbackBudgetKey} IS NOT NULL`),
  index("provider_call_attempts_game_catalog_idx")
    .on(table.gameId, table.catalogId),
  index("provider_call_attempts_projection_idx")
    .on(table.spendProjectionState, table.updatedAt),
  index("provider_call_attempts_evidence_idx")
    .on(table.evidenceState, table.updatedAt),
  foreignKey({
    name: "provider_call_attempts_logical_call_game_fk",
    columns: [table.logicalCallId, table.gameId],
    foreignColumns: [providerLogicalCalls.id, providerLogicalCalls.gameId],
  }),
  foreignKey({
    name: "provider_call_attempts_game_owner_fk",
    columns: [table.gameId, table.gameOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check("provider_call_attempts_context_check", sql`(${table.contextSourceHash} IS NULL AND ${table.contextRevision} IS NULL) OR (${table.contextSourceHash} IS NOT NULL AND ${table.contextRevision} IS NOT NULL AND ${table.contextSourceHash} ~ '^sha256:[a-f0-9]{64}$' AND ${table.contextRevision} BETWEEN 0 AND 3)`),
  check(
    "provider_call_attempts_ordinal_check",
    sql`${table.attemptOrdinal} > 0`,
  ),
  check(
    "provider_call_attempts_status_check",
    sql`${table.status} IN ('reserved', 'indeterminate', 'response_captured', 'pending_validation', 'terminal')`,
  ),
  check(
    "provider_call_attempts_request_shape_check",
    sql`${table.transport} IN ('chat_completions', 'responses')
      OR (
        char_length(${table.transport}) BETWEEN 3 AND 80
        AND ${table.transport} ~ '^[a-z][a-z0-9-]*([.][a-z][a-z0-9_-]*)+$'
      )`,
  ),
  check(
    "provider_call_attempts_outcome_check",
    sql`${table.outcomeKind} IS NULL OR ${table.outcomeKind} IN (
      'usable', 'refusal', 'rate_limit', 'service_error',
      'transport_timeout', 'transport_error', 'authentication',
      'configuration', 'request_error', 'context_overflow', 'cancellation', 'empty_output', 'malformed_output',
      'wrong_tool', 'undecodable_structured_output'
    )`,
  ),
  check(
    "provider_call_attempts_disposition_check",
    sql`${table.disposition} IS NULL OR ${table.disposition} IN ('accepted', 'retry_scheduled', 'exhausted')`,
  ),
  check(
    "provider_call_attempts_evidence_state_check",
    sql`${table.evidenceState} IN ('pending', 'not_required', 'stored', 'aggregated', 'degraded')`,
  ),
  check(
    "provider_call_attempts_spend_state_check",
    sql`${table.spendProjectionState} IN ('pending', 'projected', 'failed')`,
  ),
  check(
    "provider_call_attempts_terminal_shape_check",
    sql`
      (
        ${table.status} = 'reserved'
        AND ${table.terminalHash} IS NULL
        AND ${table.indeterminateAt} IS NULL
        AND ${table.indeterminateReason} IS NULL
        AND ${table.completedAt} IS NULL
        AND ${table.outcomeKind} IS NULL
        AND ${table.disposition} IS NULL
      ) OR (
        ${table.status} = 'indeterminate'
        AND ${table.terminalHash} IS NULL
        AND ${table.indeterminateAt} IS NOT NULL
        AND ${table.indeterminateReason} = 'owner_lost_before_terminal'
        AND ${table.completedAt} IS NULL
        AND ${table.outcomeKind} IS NULL
        AND ${table.disposition} IS NULL
      ) OR (
        ${table.status} IN ('response_captured','pending_validation')
        AND ${table.terminalHash} IS NULL
        AND ${table.completedAt} IS NOT NULL
        AND ${table.outcomeKind} IS NULL
        AND ${table.disposition} IS NULL
        AND ${table.latencyMs} >= 0
      ) OR (
        ${table.status} = 'terminal'
        AND ${table.terminalHash} IS NOT NULL
        AND ${table.completedAt} IS NOT NULL
        AND ${table.outcomeKind} IS NOT NULL
        AND ${table.disposition} IS NOT NULL
        AND ${table.latencyMs} >= 0
      )
    `,
  ),
]);

/**
 * Durable exact-evidence handoff. The private payload is removed only after a
 * deterministic object and manifest are linked to the terminal attempt.
 */
export const providerAttemptEvidenceOutbox = pgTable("provider_attempt_evidence_outbox", {
  attemptId: text("attempt_id").primaryKey(),
  logicalCallId: text("logical_call_id").notNull(),
  gameId: text("game_id").notNull(),
  ownerEpoch: text("owner_epoch").notNull(),
  authorityKind: text("authority_kind").$type<"game" | "episode_copy">().notNull().default("game"),
  gameOwnerEpoch: text("game_owner_epoch").generatedAlwaysAs(sql`CASE WHEN authority_kind = 'game' THEN owner_epoch END`),
  body: payloadColumn("body_object", "text-gzip").notNull().$type<StoredPayload<string>>(),
  bodySha256: text("body_sha256").notNull(),
  byteLength: integer("byte_length").notNull(),
  storageKey: text("storage_key").notNull(),
  manifestId: text("manifest_id").notNull(),
  manifestMetadata: jsonb("manifest_metadata")
    .$type<Record<string, unknown>>()
    .notNull(),
  reconciliationAttemptCount: integer("reconciliation_attempt_count").notNull().default(0),
  nextReconciliationAt: text("next_reconciliation_at").notNull().default(sql`now()::text`),
  claimToken: text("claim_token"),
  claimExpiresAt: text("claim_expires_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  check("provider_attempt_evidence_outbox_authority_kind_check", sql`${table.authorityKind} IN ('game', 'episode_copy')`),
  ...payloadChecks("provider_attempt_evidence_outbox", { body: [table.body, "text-gzip"] }),
  index("provider_attempt_evidence_outbox_ready_idx")
    .on(table.nextReconciliationAt, table.claimExpiresAt, table.createdAt),
  foreignKey({
    name: "provider_attempt_evidence_outbox_attempt_game_fk",
    columns: [table.attemptId, table.gameId],
    foreignColumns: [providerCallAttempts.id, providerCallAttempts.gameId],
  }),
  foreignKey({
    name: "provider_attempt_evidence_outbox_logical_call_game_fk",
    columns: [table.logicalCallId, table.gameId],
    foreignColumns: [providerLogicalCalls.id, providerLogicalCalls.gameId],
  }),
  foreignKey({
    name: "provider_attempt_evidence_outbox_game_owner_fk",
    columns: [table.gameId, table.gameOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check(
    "provider_attempt_evidence_outbox_shape_check",
    sql`
      ${table.byteLength} > 0
      AND ${table.bodySha256} LIKE 'sha256:%'
      AND ${table.reconciliationAttemptCount} >= 0
      AND (
        (${table.claimToken} IS NULL AND ${table.claimExpiresAt} IS NULL)
        OR (${table.claimToken} IS NOT NULL AND ${table.claimExpiresAt} IS NOT NULL)
      )
    `,
  ),
]);

// ---------------------------------------------------------------------------
// Provider health (durable circuit-breaker authority)
// ---------------------------------------------------------------------------

export const providerHealthStates = pgTable("provider_health_states", {
  scopeKey: text("scope_key").primaryKey(),
  scopeKind: text("scope_kind").notNull().$type<ProviderHealthScopeKind>(),
  providerProfileId: text("provider_profile_id").notNull(),
  catalogId: text("catalog_id"),
  state: text("state").notNull().$type<ProviderHealthState>().default("closed"),
  reason: text("reason").$type<ProviderHealthReason>(),
  revision: integer("revision").notNull().default(1),
  consecutiveFailureCount: integer("consecutive_failure_count").notNull().default(0),
  windowStartedAt: text("window_started_at"),
  openedAt: text("opened_at"),
  cooldownUntil: text("cooldown_until"),
  lastFailureAt: text("last_failure_at"),
  lastSuccessAt: text("last_success_at"),
  lastAttemptId: text("last_attempt_id").references(() => providerCallAttempts.id),
  lastProbeEvidenceId: text("last_probe_evidence_id"),
  probeLeaseToken: text("probe_lease_token"),
  probeLeaseOwner: text("probe_lease_owner"),
  probeLeaseExpiresAt: text("probe_lease_expires_at"),
  lastProbeAt: text("last_probe_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("provider_health_states_provider_idx").on(table.providerProfileId, table.state),
  index("provider_health_states_catalog_idx").on(table.catalogId, table.state),
  check("provider_health_states_scope_check", sql`${table.scopeKind} IN ('provider', 'entry')`),
  check("provider_health_states_state_check", sql`${table.state} IN ('closed', 'open', 'probing')`),
  check("provider_health_states_reason_check", sql`${table.reason} IS NULL OR ${table.reason} IN ('authentication', 'configuration', 'service_error', 'transport_timeout', 'transport_error', 'rate_limit')`),
  check("provider_health_states_counts_check", sql`${table.revision} > 0 AND ${table.consecutiveFailureCount} >= 0`),
  check("provider_health_states_scope_shape_check", sql`
    (${table.scopeKind} = 'provider' AND ${table.catalogId} IS NULL)
    OR (${table.scopeKind} = 'entry' AND ${table.catalogId} IS NOT NULL)
  `),
  check("provider_health_states_probe_shape_check", sql`
    (
      ${table.state} = 'probing'
      AND ${table.probeLeaseToken} IS NOT NULL
      AND ${table.probeLeaseOwner} IS NOT NULL
      AND ${table.probeLeaseExpiresAt} IS NOT NULL
    ) OR (
      ${table.state} <> 'probing'
      AND ${table.probeLeaseToken} IS NULL
      AND ${table.probeLeaseOwner} IS NULL
      AND ${table.probeLeaseExpiresAt} IS NULL
    )
  `),
]);

/**
 * Exact coordinator-sanitized evidence for one fenced health probe. This is
 * operationally private and is exposed only through current admin/sysop or
 * producer MCP authority; public game surfaces never join this table.
 */
export const providerHealthProbeEvidence = pgTable("provider_health_probe_evidence", {
  id: text("id").primaryKey(),
  scopeKey: text("scope_key")
    .notNull()
    .references(() => providerHealthStates.scopeKey),
  leaseRevision: integer("lease_revision").notNull(),
  recordSha256: text("record_sha256").notNull(),
  record: payloadColumn("record_object", "json-gzip").notNull().$type<StoredPayload<ProviderAttemptRecord>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("provider_health_probe_evidence", { record: [table.record, "json-gzip"] }),
  uniqueIndex("provider_health_probe_evidence_scope_revision_idx")
    .on(table.scopeKey, table.leaseRevision),
  check("provider_health_probe_evidence_revision_check", sql`${table.leaseRevision} > 0`),
  check("provider_health_probe_evidence_hash_check", sql`${table.recordSha256} LIKE 'sha256:%'`),
]);

export const providerHealthEvents = pgTable("provider_health_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  scopeKey: text("scope_key")
    .notNull()
    .references(() => providerHealthStates.scopeKey),
  eventKind: text("event_kind").notNull().$type<ProviderHealthEventKind>(),
  fromState: text("from_state").$type<ProviderHealthState>(),
  toState: text("to_state").notNull().$type<ProviderHealthState>(),
  reason: text("reason").$type<ProviderHealthReason>(),
  revision: integer("revision").notNull(),
  attemptId: text("attempt_id").references(() => providerCallAttempts.id),
  actor: text("actor"),
  safeMetadata: jsonb("safe_metadata").$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("provider_health_events_scope_idx").on(table.scopeKey, table.createdAt),
  check("provider_health_events_kind_check", sql`${table.eventKind} IN ('failure_recorded', 'success_recorded', 'opened', 'probe_started', 'probe_expired', 'probe_succeeded', 'probe_failed', 'cooldown_expired')`),
  check("provider_health_events_state_check", sql`
    (${table.fromState} IS NULL OR ${table.fromState} IN ('closed', 'open', 'probing'))
    AND ${table.toState} IN ('closed', 'open', 'probing')
  `),
  check("provider_health_events_reason_check", sql`${table.reason} IS NULL OR ${table.reason} IN ('authentication', 'configuration', 'service_error', 'transport_timeout', 'transport_error', 'rate_limit')`),
  check("provider_health_events_revision_check", sql`${table.revision} > 0`),
]);

// ---------------------------------------------------------------------------
// Provider Cost Accounting (producer/admin operational spend metadata)
// ---------------------------------------------------------------------------

export type ProviderSpendCaptureSource =
  | "live_trace"
  | "trace_manifest_backfill"
  | "terminal_result_backfill"
  | "manual_adjustment";
export type ProviderSpendCostSource =
  | "provider_actual"
  | "router_actual"
  | "org_reconciled"
  | "catalog_estimate"
  | "static_estimate"
  | "unavailable";
export type ProviderSpendCallStatus = "succeeded" | "failed" | "unknown";
export type GameCostRollupScope = "game" | "owner_epoch";
export type CostReconciliationStatus = "matched" | "partial" | "unavailable";
export type CostAccountingAuditAction = "backfill_game" | "rebuild_rollup" | "record_reconciliation";
export type CostAccountingAuditOutcome = "succeeded" | "failed" | "denied";

export const gameProviderSpendEntries = pgTable("game_provider_spend_entries", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch")
    .references(() => gameRunOwners.ownerEpoch),
  eventSequence: integer("event_sequence"),
  sourceKey: text("source_key").notNull(),
  captureSource: text("capture_source").notNull().$type<ProviderSpendCaptureSource>(),
  costSource: text("cost_source").notNull().$type<ProviderSpendCostSource>().default("unavailable"),
  callStatus: text("call_status").notNull().$type<ProviderSpendCallStatus>().default("unknown"),
  callId: text("call_id"),
  attemptOrdinal: integer("attempt_ordinal").notNull().default(1),
  retryParentSourceKey: text("retry_parent_source_key"),
  providerResponseId: text("provider_response_id"),
  traceManifestId: text("trace_manifest_id")
    .references(() => gameEvidenceManifests.id),
  actorId: text("actor_id"),
  actorName: text("actor_name"),
  actorRole: text("actor_role"),
  action: text("action"),
  phase: text("phase"),
  round: integer("round"),
  provider: text("provider"),
  providerProfileId: text("provider_profile_id"),
  catalogId: text("catalog_id"),
  modelName: text("model_name"),
  apiSurface: text("api_surface"),
  reasoningPolicy: text("reasoning_policy"),
  requestedReasoningEffort: text("requested_reasoning_effort"),
  promptTokens: integer("prompt_tokens").notNull().default(0),
  cachedTokens: integer("cached_tokens").notNull().default(0),
  completionTokens: integer("completion_tokens").notNull().default(0),
  reasoningTokens: integer("reasoning_tokens").notNull().default(0),
  totalTokens: integer("total_tokens").notNull().default(0),
  actualCostMicrousd: bigint("actual_cost_microusd", { mode: "number" }),
  estimatedCostMicrousd: bigint("estimated_cost_microusd", { mode: "number" }),
  costCurrency: text("cost_currency").notNull().default("USD"),
  providerNativeUnit: text("provider_native_unit"),
  providerNativeAmount: text("provider_native_amount"),
  pricingSourceId: text("pricing_source_id"),
  rateCardVersion: text("rate_card_version"),
  pricedAt: text("priced_at"),
  latencyMs: integer("latency_ms"),
  routerBilling: jsonb("router_billing").$type<Record<string, unknown>>(),
  diagnostics: jsonb("diagnostics").$type<Record<string, unknown>>(),
  safeMetadata: jsonb("safe_metadata").$type<Record<string, unknown>>(),
  observedAt: text("observed_at")
    .notNull()
    .default(sql`now()::text`),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_provider_spend_entries_source_key_unique").on(table.sourceKey),
  uniqueIndex("game_provider_spend_entries_trace_manifest_unique")
    .on(table.traceManifestId)
    .where(sql`${table.traceManifestId} IS NOT NULL`),
  index("game_provider_spend_entries_game_id_idx").on(table.gameId, table.createdAt),
  index("game_provider_spend_entries_owner_epoch_idx").on(table.ownerEpoch),
  index("game_provider_spend_entries_trace_manifest_idx").on(table.traceManifestId),
  index("game_provider_spend_entries_cost_source_idx").on(table.costSource),
  index("game_provider_spend_entries_capture_source_idx").on(table.captureSource),
  foreignKey({
    name: "game_provider_spend_entries_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_provider_spend_entries_event_boundary_fk",
    columns: [table.gameId, table.eventSequence],
    foreignColumns: [gameEvents.gameId, gameEvents.sequence],
  }),
  check("game_provider_spend_entries_capture_source_check", sql`${table.captureSource} IN ('live_trace', 'trace_manifest_backfill', 'terminal_result_backfill', 'manual_adjustment')`),
  check("game_provider_spend_entries_cost_source_check", sql`${table.costSource} IN ('provider_actual', 'router_actual', 'org_reconciled', 'catalog_estimate', 'static_estimate', 'unavailable')`),
  check("game_provider_spend_entries_call_status_check", sql`${table.callStatus} IN ('succeeded', 'failed', 'unknown')`),
  check("game_provider_spend_entries_attempt_check", sql`${table.attemptOrdinal} > 0`),
  check("game_provider_spend_entries_event_sequence_check", sql`${table.eventSequence} IS NULL OR ${table.eventSequence} > 0`),
  check("game_provider_spend_entries_round_check", sql`${table.round} IS NULL OR ${table.round} >= 0`),
  check("game_provider_spend_entries_token_counts_check", sql`
    ${table.promptTokens} >= 0
    AND ${table.cachedTokens} >= 0
    AND ${table.completionTokens} >= 0
    AND ${table.reasoningTokens} >= 0
    AND ${table.totalTokens} >= 0
  `),
  check("game_provider_spend_entries_cost_counts_check", sql`
    (${table.actualCostMicrousd} IS NULL OR ${table.actualCostMicrousd} >= 0)
    AND (${table.estimatedCostMicrousd} IS NULL OR ${table.estimatedCostMicrousd} >= 0)
    AND (${table.latencyMs} IS NULL OR ${table.latencyMs} >= 0)
  `),
]);

export const gameCostRollups = pgTable("game_cost_rollups", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch")
    .references(() => gameRunOwners.ownerEpoch),
  rollupScope: text("rollup_scope").notNull().$type<GameCostRollupScope>(),
  callCount: integer("call_count").notNull().default(0),
  failedCallCount: integer("failed_call_count").notNull().default(0),
  unpricedCallCount: integer("unpriced_call_count").notNull().default(0),
  promptTokens: integer("prompt_tokens").notNull().default(0),
  cachedTokens: integer("cached_tokens").notNull().default(0),
  completionTokens: integer("completion_tokens").notNull().default(0),
  reasoningTokens: integer("reasoning_tokens").notNull().default(0),
  totalTokens: integer("total_tokens").notNull().default(0),
  actualCostMicrousd: bigint("actual_cost_microusd", { mode: "number" }).notNull().default(0),
  estimatedCostMicrousd: bigint("estimated_cost_microusd", { mode: "number" }).notNull().default(0),
  providerNativeTotals: jsonb("provider_native_totals").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  breakdowns: jsonb("breakdowns").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  costSourceCounts: jsonb("cost_source_counts").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  captureSourceCounts: jsonb("capture_source_counts").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  firstEntryAt: text("first_entry_at"),
  lastEntryAt: text("last_entry_at"),
  rebuiltAt: text("rebuilt_at")
    .notNull()
    .default(sql`now()::text`),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_cost_rollups_game_scope_unique").on(table.gameId, table.rollupScope, table.ownerEpoch),
  uniqueIndex("game_cost_rollups_game_total_unique")
    .on(table.gameId)
    .where(sql`${table.rollupScope} = 'game'`),
  index("game_cost_rollups_game_id_idx").on(table.gameId),
  index("game_cost_rollups_owner_epoch_idx").on(table.ownerEpoch),
  foreignKey({
    name: "game_cost_rollups_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check("game_cost_rollups_scope_check", sql`${table.rollupScope} IN ('game', 'owner_epoch')`),
  check("game_cost_rollups_scope_owner_check", sql`
    (${table.rollupScope} = 'game' AND ${table.ownerEpoch} IS NULL)
    OR (${table.rollupScope} = 'owner_epoch' AND ${table.ownerEpoch} IS NOT NULL)
  `),
  check("game_cost_rollups_counts_check", sql`
    ${table.callCount} >= 0
    AND ${table.failedCallCount} >= 0
    AND ${table.unpricedCallCount} >= 0
    AND ${table.promptTokens} >= 0
    AND ${table.cachedTokens} >= 0
    AND ${table.completionTokens} >= 0
    AND ${table.reasoningTokens} >= 0
    AND ${table.totalTokens} >= 0
    AND ${table.actualCostMicrousd} >= 0
    AND ${table.estimatedCostMicrousd} >= 0
  `),
]);

/** Safe structural prompt continuity aggregate; never stores a prompt or hash. */
export const gamePromptReuseRollups = pgTable("game_prompt_reuse_rollups", {
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id),
  ownerEpoch: text("owner_epoch").notNull().references(() => gameRunOwners.ownerEpoch),
  requestCount: integer("request_count").notNull().default(0), comparableCount: integer("comparable_count").notNull().default(0),
  reusableCharacters: integer("reusable_characters").notNull().default(0), reusableTokenEstimate: integer("reusable_token_estimate").notNull().default(0),
  firstBreakCounts: jsonb("first_break_counts").$type<Record<string, number>>().notNull().default(sql`'{}'::jsonb`),
  watermark: integer("watermark").notNull().default(0), coverage: text("coverage").notNull().default("partial"),
  createdAt: text("created_at").notNull().default(sql`now()::text`), updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [uniqueIndex("game_prompt_reuse_rollups_game_epoch_unique").on(table.gameId, table.ownerEpoch)]);

/** Idempotency marker only: no receipt/hashes/content, safe to retain with the rollup lane. */
export const gamePromptReuseAppliedSources = pgTable("game_prompt_reuse_applied_sources", {
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id), ownerEpoch: text("owner_epoch").notNull().references(() => gameRunOwners.ownerEpoch),
  decisionId: text("decision_id").notNull(), eventSequence: integer("event_sequence").notNull().default(0),
  comparable: boolean("comparable").notNull().default(false), reusableCharacters: integer("reusable_characters").notNull().default(0), reusableTokenEstimate: integer("reusable_token_estimate").notNull().default(0), firstBreak: text("first_break"), createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [uniqueIndex("game_prompt_reuse_sources_unique").on(table.gameId, table.ownerEpoch, table.decisionId)]);

export const gameCostReconciliations = pgTable("game_cost_reconciliations", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  provider: text("provider"),
  status: text("status").notNull().$type<CostReconciliationStatus>(),
  reconciliationSource: text("reconciliation_source").notNull(),
  reportHash: text("report_hash"),
  internalActualCostMicrousd: bigint("internal_actual_cost_microusd", { mode: "number" }).notNull().default(0),
  internalEstimatedCostMicrousd: bigint("internal_estimated_cost_microusd", { mode: "number" }).notNull().default(0),
  providerActualCostMicrousd: bigint("provider_actual_cost_microusd", { mode: "number" }),
  deltaMicrousd: bigint("delta_microusd", { mode: "number" }),
  costCurrency: text("cost_currency").notNull().default("USD"),
  normalizedDeltas: jsonb("normalized_deltas").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  diagnostics: jsonb("diagnostics").$type<Record<string, unknown>>(),
  createdByUserId: text("created_by_user_id").references(() => users.id),
  reconciledAt: text("reconciled_at")
    .notNull()
    .default(sql`now()::text`),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_cost_reconciliations_game_id_idx").on(table.gameId, table.createdAt),
  check("game_cost_reconciliations_status_check", sql`${table.status} IN ('matched', 'partial', 'unavailable')`),
  check("game_cost_reconciliations_costs_check", sql`
    ${table.internalActualCostMicrousd} >= 0
    AND ${table.internalEstimatedCostMicrousd} >= 0
    AND (${table.providerActualCostMicrousd} IS NULL OR ${table.providerActualCostMicrousd} >= 0)
  `),
]);

export const gameCostAccountingAuditEvents = pgTable("game_cost_accounting_audit_events", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .references(() => games.id),
  actorUserId: text("actor_user_id").references(() => users.id),
  action: text("action").notNull().$type<CostAccountingAuditAction>(),
  outcome: text("outcome").notNull().$type<CostAccountingAuditOutcome>(),
  safeMetadata: jsonb("safe_metadata").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_cost_accounting_audit_game_id_idx").on(table.gameId, table.createdAt),
  index("game_cost_accounting_audit_actor_idx").on(table.actorUserId, table.createdAt),
  check("game_cost_accounting_audit_action_check", sql`${table.action} IN ('backfill_game', 'rebuild_rollup', 'record_reconciliation')`),
  check("game_cost_accounting_audit_outcome_check", sql`${table.outcome} IN ('succeeded', 'failed', 'denied')`),
]);

// ---------------------------------------------------------------------------
// Postgame Media (durable House Highlights render state)
// ---------------------------------------------------------------------------

export interface RenderPrepareInput {
  version: 1;
  descriptor: import("@influence/engine/production-moments/export").ProductionExportDescriptor;
  files: import("@influence/engine/render-job").RenderFile[];
  requestHash: string;
}

export const renderJobs = pgTable("render_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  gameId: text("game_id").notNull().references(() => games.id),
  requestedBy: text("requested_by").references(() => users.id),
  requestKey: text("request_key").notNull(),
  requestHash: text("request_hash").notNull(),
  executionId: uuid("execution_id").notNull().defaultRandom(),
  workload: text("workload").notNull().$type<"trailer" | "studio-export">(),
  sourceRenderVersion: integer("source_render_version"),
  input: payloadColumn("input_object", "json-gzip").$type<StoredPayload<import("@influence/engine/render-job").RenderInput>>(),
  prepareInput: payloadColumn("prepare_input_object", "json-gzip").$type<StoredPayload<RenderPrepareInput>>(),
  receipt: payloadColumn("receipt_object", "json-gzip").$type<StoredPayload<Record<string,unknown>>>(),
  state: text("state").notNull().default("uploading_inputs").$type<import("@influence/engine/render-job").RenderJobState>(),
  rendererDigest: text("renderer_digest").notNull(),
  attempt: integer("attempt").notNull().default(0),
  leaseHash: text("lease_hash"),
  leaseExpiresAt: text("lease_expires_at"),
  workerId: text("worker_id"),
  batchId: text("batch_id"),
  progress: integer("progress").notNull().default(0),
  failure: text("failure"),
  outputKey: text("output_key"),
  outputHash: text("output_hash"),
  outputBytes: bigint("output_bytes", {mode:"number"}),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, t => [unique("render_jobs_request_idx").on(t.requestedBy,t.requestKey).nullsNotDistinct(),
  uniqueIndex("render_jobs_trailer_version_idx").on(t.gameId,t.sourceRenderVersion).where(sql`${t.workload}='trailer'`),
  index("render_jobs_state_idx").on(t.state,t.createdAt),
  ...payloadChecks("render_jobs", {input:[t.input,"json-gzip"],prepareInput:[t.prepareInput,"json-gzip"],receipt:[t.receipt,"json-gzip"]}),
  check("render_jobs_workload_check",sql`${t.workload} IN ('trailer','studio-export')`),
  check("render_jobs_state_check",sql`${t.state} IN ('preparing','uploading_inputs','queued','rendering','uploading','verifying','succeeded','failed','cancelled')`),
  check("render_jobs_input_state_check",sql`(${t.state} IN ('preparing','failed','cancelled') OR ${t.input} IS NOT NULL) AND (${t.state} <> 'preparing' OR ${t.prepareInput} IS NOT NULL)`),
  check("render_jobs_cost_microusd_check", sql`${t.costMicrousd} IS NULL OR ${t.costMicrousd} >= 0`),
]);

export const gamePostgameMedia = pgTable("game_postgame_media", {
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  mediaType: text("media_type").notNull().$type<PostgameMediaType>(),
  status: text("status").notNull().$type<PostgameMediaStatus>().default("queued"),
  renderVersion: integer("render_version").notNull().default(1),
  artifactVersion: text("artifact_version"),
  attemptNumber: integer("attempt_number").notNull().default(1),
  workerIdHash: text("worker_id_hash"),
  leaseTokenHash: text("lease_token_hash"),
  leaseExpiresAt: text("lease_expires_at"),
  claimedAt: text("claimed_at"),
  attemptStartedAt: text("attempt_started_at"),
  attemptFinishedAt: text("attempt_finished_at"),
  failureCategory: text("failure_category"),
  failureMessage: text("failure_message"),
  renderDurationMs: integer("render_duration_ms"),
  renderInputSnapshot: payloadColumn("render_input_snapshot_object", "json-gzip")
    .$type<StoredPayload<unknown>>(),
  renderInputSnapshotHash: text("render_input_snapshot_hash"),
  renderInputSnapshotVersion: integer("render_input_snapshot_version"),
  rendererVersion: text("renderer_version"),
  timingContractVersion: text("timing_contract_version"),
  musicAssetId: text("music_asset_id"),
  artifactMetadata: jsonb("artifact_metadata").$type<PostgameMediaArtifactMetadata>(),
  uploadTargetMetadata: jsonb("upload_target_metadata")
    .$type<PostgameMediaUploadTargetMetadata[]>(),
  cueMetadata: jsonb("cue_metadata").$type<Record<string, unknown>>(),
  diagnostics: jsonb("diagnostics").$type<Record<string, unknown>>(),
  currentReadyRenderVersion: integer("current_ready_render_version"),
  currentReadyDurationMs: integer("current_ready_duration_ms"),
  currentReadyArtifactMetadata: jsonb("current_ready_artifact_metadata")
    .$type<PostgameMediaArtifactMetadata>(),
  currentReadyPublishedAt: text("current_ready_published_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("game_postgame_media", { renderInputSnapshot: [table.renderInputSnapshot, "json-gzip"] }),
  primaryKey({ columns: [table.gameId, table.mediaType] }),
  index("game_postgame_media_status_idx").on(table.status, table.updatedAt),
  check("game_postgame_media_type_check", sql`${table.mediaType} IN ('house_highlights_trailer')`),
  check("game_postgame_media_status_check", sql`${table.status} IN ('waiting_inputs', 'waiting_music', 'queued', 'claimed', 'rendering', 'composing', 'uploading', 'ready', 'failed')`),
  check("game_postgame_media_render_version_check", sql`${table.renderVersion} > 0 AND ${table.attemptNumber} > 0`),
  check("game_postgame_media_duration_check", sql`${table.renderDurationMs} IS NULL OR ${table.renderDurationMs} >= 0`),
  check("game_postgame_media_snapshot_provenance_check", sql`
    (${table.renderInputSnapshot} IS NULL
      AND ${table.renderInputSnapshotHash} IS NULL
      AND ${table.renderInputSnapshotVersion} IS NULL
      AND ${table.artifactVersion} IS NULL
      AND ${table.rendererVersion} IS NULL
      AND ${table.timingContractVersion} IS NULL
      AND ${table.musicAssetId} IS NULL)
    OR (${table.renderInputSnapshot} IS NOT NULL
      AND ${table.renderInputSnapshotHash} IS NOT NULL
      AND ${table.renderInputSnapshotVersion} > 0
      AND ${table.artifactVersion} IS NOT NULL
      AND ${table.rendererVersion} IS NOT NULL
      AND ${table.timingContractVersion} IS NOT NULL
      AND ${table.musicAssetId} IS NOT NULL)
  `),
  check("game_postgame_media_current_ready_check", sql`
    (${table.currentReadyRenderVersion} IS NULL
      AND ${table.currentReadyDurationMs} IS NULL
      AND ${table.currentReadyArtifactMetadata} IS NULL
      AND ${table.currentReadyPublishedAt} IS NULL)
    OR (${table.currentReadyRenderVersion} IS NOT NULL
      AND ${table.currentReadyDurationMs} IS NOT NULL
      AND ${table.currentReadyArtifactMetadata} IS NOT NULL
      AND ${table.currentReadyPublishedAt} IS NOT NULL)
  `),
]);

export const gamePostgameMediaAuditEvents = pgTable("game_postgame_media_audit_events", {
  id: text("id").primaryKey(),
  gameId: text("game_id").references(() => games.id),
  actorUserId: text("actor_user_id").references(() => users.id),
  action: text("action").notNull().$type<PostgameMediaAuditAction>(),
  outcome: text("outcome").notNull().$type<PostgameMediaAuditOutcome>(),
  reason: text("reason"),
  source: text("source").notNull(),
  previousRenderVersion: integer("previous_render_version"),
  currentRenderVersion: integer("current_render_version"),
  safeMetadata: jsonb("safe_metadata").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_postgame_media_audit_game_idx").on(table.gameId, table.createdAt),
  index("game_postgame_media_audit_actor_idx").on(table.actorUserId, table.createdAt),
  check("game_postgame_media_audit_action_check", sql`${table.action} IN ('completion_reconcile', 'backfill', 'rerender')`),
  check("game_postgame_media_audit_outcome_check", sql`${table.outcome} IN ('queued', 'waiting_inputs', 'suppressed', 'failed', 'denied')`),
]);

// ---------------------------------------------------------------------------
// Cognitive Artifacts (user-facing split decision artifacts, new games only)
// ---------------------------------------------------------------------------

export const gameCognitiveArtifacts = pgTable("game_cognitive_artifacts", {
  id: text("id").primaryKey(), // UUID
  /** Immutable insertion XID for cursor snapshot visibility; historical rows remain null. */
  indexInsertXid: text("index_insert_xid").default(sql`pg_current_xact_id()::text`),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  captureVersion: integer("capture_version").notNull().default(1),
  eventSequence: integer("event_sequence"),
  /**
   * Durable private-decision id shared with dialogue modern capture for narrative
   * exact correlation. Nullable; never backfilled on historical rows.
   */
  decisionId: text("decision_id"),
  artifactType: text("artifact_type").notNull().$type<CognitiveArtifactType>(),
  actorRole: text("actor_role").notNull().$type<CognitiveArtifactActorRole>(),
  actorPlayerId: text("actor_player_id").references(() => gamePlayers.id),
  actorUserId: text("actor_user_id").references(() => users.id),
  actorAgentProfileId: text("actor_agent_profile_id").references(() => agentProfiles.id),
  action: text("action").notNull(),
  phase: text("phase"),
  round: integer("round"),
  visibilityStatus: text("visibility_status").notNull().$type<CognitiveArtifactVisibilityStatus>().default("active"),
  payloadByteLength: integer("payload_byte_length").notNull(),
  payload: payloadColumn("payload_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  diagnostics: jsonb("diagnostics").$type<Record<string, unknown>>(),
  retentionClass: text("retention_class").notNull().default("debug"),
  redactionStatus: text("redaction_status").notNull().$type<EvidenceRedactionStatus>().default("active"),
  expiresAt: text("expires_at"),
  redactedAt: text("redacted_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("game_cognitive_artifacts", { payload: [table.payload, "json-gzip"] }),
  index("game_cognitive_artifacts_game_type_actor_idx").on(table.gameId, table.artifactType, table.actorPlayerId),
  index("game_cognitive_artifacts_game_phase_round_idx").on(table.gameId, table.phase, table.round),
  index("game_cognitive_artifacts_game_action_idx").on(table.gameId, table.action),
  index("game_cognitive_artifacts_event_sequence_idx").on(table.gameId, table.eventSequence),
  index("game_cognitive_artifacts_game_decision_id_idx").on(table.gameId, table.decisionId),
  foreignKey({
    name: "game_cognitive_artifacts_event_boundary_fk",
    columns: [table.gameId, table.eventSequence],
    foreignColumns: [gameEvents.gameId, gameEvents.sequence],
  }),
  check("game_cognitive_artifacts_capture_version_check", sql`${table.captureVersion} > 0`),
  check("game_cognitive_artifacts_artifact_type_check", sql`${table.artifactType} IN ('reasoning', 'thinking', 'strategy')`),
  check("game_cognitive_artifacts_actor_role_check", sql`${table.actorRole} IN ('player', 'juror', 'house', 'system', 'producer')`),
  check("game_cognitive_artifacts_visibility_status_check", sql`${table.visibilityStatus} IN ('active', 'capture_degraded')`),
  check("game_cognitive_artifacts_retention_class_check", sql`${table.retentionClass} IN ('debug', 'audit', 'legal_hold')`),
  check("game_cognitive_artifacts_redaction_status_check", sql`${table.redactionStatus} IN ('active', 'expired', 'redacted')`),
  check("game_cognitive_artifacts_event_sequence_check", sql`${table.eventSequence} IS NULL OR ${table.eventSequence} > 0`),
  check("game_cognitive_artifacts_round_check", sql`${table.round} IS NULL OR ${table.round} >= 0`),
  check("game_cognitive_artifacts_payload_byte_length_check", sql`${table.payloadByteLength} >= 0`),
]);

export const gameCognitiveArtifactReads = pgTable("game_cognitive_artifact_reads", {
  id: serial("id").primaryKey(),
  artifactId: text("artifact_id"),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  actorPlayerId: text("actor_player_id").references(() => gamePlayers.id),
  artifactType: text("artifact_type").$type<CognitiveArtifactType>(),
  accessorUserId: text("accessor_user_id").references(() => users.id),
  authProfile: text("auth_profile"),
  purpose: text("purpose").notNull(),
  outcome: text("outcome").notNull().$type<CognitiveArtifactReadOutcome>(),
  denialReason: text("denial_reason"),
  readAt: text("read_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_cognitive_artifact_reads_artifact_id_idx").on(table.artifactId),
  index("game_cognitive_artifact_reads_game_id_idx").on(table.gameId),
  index("game_cognitive_artifact_reads_accessor_user_id_idx").on(table.accessorUserId),
  foreignKey({
    name: "cognitive_artifact_reads_artifact_fk",
    columns: [table.artifactId],
    foreignColumns: [gameCognitiveArtifacts.id],
  }),
  check("game_cognitive_artifact_reads_artifact_type_check", sql`${table.artifactType} IS NULL OR ${table.artifactType} IN ('reasoning', 'thinking', 'strategy')`),
  check("game_cognitive_artifact_reads_outcome_check", sql`${table.outcome} IN ('allowed', 'denied', 'not_captured', 'not_captured_for_game', 'capture_degraded', 'expired', 'redacted')`),
]);

// ---------------------------------------------------------------------------
// Agent Memories (operational, per-game)
// ---------------------------------------------------------------------------

export const agentMemories = pgTable("agent_memories", {
  id: text("id").primaryKey(), // UUID
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  agentId: text("agent_id").notNull(), // game_player id
  round: integer("round").notNull(),
  memoryType: text("memory_type").notNull(), // ally, threat, note, vote_history, reflection
  subject: text("subject"), // player name or null
  content: text("content").notNull(),
  createdAt: bigint("created_at", { mode: "number" })
    .notNull()
    .default(sql`(extract(epoch from now()))::bigint`),
});

export const MEMORY_EMBEDDING_DIMENSIONS = 256 as const;

const halfvec256 = customType<{ data: number[]; driverData: string }>({
  dataType() {
    return `halfvec(${MEMORY_EMBEDDING_DIMENSIONS})`;
  },
  toDriver(value) {
    if (!Array.isArray(value) || value.length !== MEMORY_EMBEDDING_DIMENSIONS || value.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
      throw new Error(`Expected finite ${MEMORY_EMBEDDING_DIMENSIONS}-dimensional embedding vector`);
    }
    return `[${value.join(",")}]`;
  },
  fromDriver(value) {
    if (typeof value !== "string") {
      throw new Error("Expected pgvector string representation from driver");
    }
    const trimmed = value.trim();
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
      throw new Error("Malformed pgvector literal");
    }
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => Number(part));
  },
});

const tsvectorColumn = customType<{ data: string; driverData: string }>({
  dataType() {
    return "tsvector";
  },
  toDriver(value) {
    return value;
  },
  fromDriver(value) {
    return String(value);
  },
});

export type GameMemoryIndexScope = "public" | "mingle" | "huddle" | "diary";

export const gameMemoryIndex = pgTable(
  "game_memory_index",
  {
    gameId: text("game_id")
      .notNull()
      .references(() => games.id, { onDelete: "cascade" }),
    entrySequence: integer("entry_sequence").notNull(),
    round: integer("round").notNull(),
    phase: text("phase").notNull(),
    scope: text("scope").$type<GameMemoryIndexScope>().notNull(),
    speakerPlayerId: text("speaker_player_id"),
    audiencePlayerIds: text("audience_player_ids").array(),
    mentionedPlayerIds: text("mentioned_player_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    lexicalTokens: tsvectorColumn("lexical_tokens").notNull(),
    embedding: halfvec256("embedding"),
    embeddingModel: text("embedding_model"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ name: "game_memory_index_pk", columns: [table.gameId, table.entrySequence] }),
    index("game_memory_index_game_round_idx").on(table.gameId, table.round, table.entrySequence),
    check("game_memory_index_entry_sequence_check", sql`${table.entrySequence} >= 1`),
    check("game_memory_index_scope_check", sql`${table.scope} IN ('public', 'mingle', 'huddle', 'diary')`),
    check(
      "game_memory_index_audience_privacy_check",
      sql`(${table.scope} = 'public' AND ${table.audiencePlayerIds} IS NULL) OR (${table.scope} IN ('mingle', 'huddle', 'diary') AND ${table.audiencePlayerIds} IS NOT NULL AND cardinality(${table.audiencePlayerIds}) >= 1)`,
    ),
    check(
      "game_memory_index_embedding_model_check",
      sql`(${table.embedding} IS NULL) = (${table.embeddingModel} IS NULL)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// RBAC — Permissions
// ---------------------------------------------------------------------------

export const permissions = pgTable("permissions", {
  id: text("id").primaryKey(), // UUID
  name: text("name").notNull().unique(),
  description: text("description"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
});

// ---------------------------------------------------------------------------
// RBAC — Roles
// ---------------------------------------------------------------------------

export const roles = pgTable("roles", {
  id: text("id").primaryKey(), // UUID
  name: text("name").notNull().unique(),
  description: text("description"),
  isSystem: integer("is_system").notNull().default(0),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
});

// ---------------------------------------------------------------------------
// RBAC — Role ↔ Permission mapping
// ---------------------------------------------------------------------------

export const rolePermissions = pgTable("role_permissions", {
  roleId: text("role_id")
    .notNull()
    .references(() => roles.id, { onDelete: "cascade" }),
  permissionId: text("permission_id")
    .notNull()
    .references(() => permissions.id, { onDelete: "cascade" }),
}, (table) => [
  primaryKey({ columns: [table.roleId, table.permissionId] }),
]);

// ---------------------------------------------------------------------------
// MCP OAuth — Dynamic Public Clients
// ---------------------------------------------------------------------------

export const mcpOauthClients = pgTable("mcp_oauth_clients", {
  clientId: text("client_id").primaryKey(),
  clientName: text("client_name"),
  redirectUris: jsonb("redirect_uris").notNull().$type<string[]>(),
  grantTypes: jsonb("grant_types").notNull().$type<string[]>(),
  responseTypes: jsonb("response_types").notNull().$type<string[]>(),
  scope: text("scope").notNull(),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull().default("none"),
  clientUri: text("client_uri"),
  logoUri: text("logo_uri"),
  tosUri: text("tos_uri"),
  policyUri: text("policy_uri"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("mcp_oauth_clients_created_at_idx").on(table.createdAt),
  check("mcp_oauth_clients_scope_check", MCP_OAUTH_SCOPE_CHECK_SQL),
  check("mcp_oauth_clients_token_auth_check", sql`${table.tokenEndpointAuthMethod} = 'none'`),
]);

// ---------------------------------------------------------------------------
// MCP OAuth — Authorization Codes
// ---------------------------------------------------------------------------

export const mcpOauthAuthorizationCodes = pgTable("mcp_oauth_authorization_codes", {
  id: text("id").primaryKey(), // UUID
  codeHash: text("code_hash").notNull().unique(), // sha256:<hex>; raw code is never stored
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  walletAddress: text("wallet_address"),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  resourceUri: text("resource_uri").notNull(),
  scope: text("scope").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  codeChallengeMethod: text("code_challenge_method").notNull(),
  expiresAt: text("expires_at").notNull(),
  usedAt: text("used_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("mcp_oauth_authorization_codes_code_hash_unique").on(table.codeHash),
  index("mcp_oauth_authorization_codes_user_id_idx").on(table.userId),
  index("mcp_oauth_authorization_codes_resource_uri_idx").on(table.resourceUri),
  index("mcp_oauth_authorization_codes_expires_at_idx").on(table.expiresAt),
  check("mcp_oauth_authorization_codes_scope_check", MCP_OAUTH_SCOPE_CHECK_SQL),
  check("mcp_oauth_authorization_codes_pkce_method_check", sql`${table.codeChallengeMethod} = 'S256'`),
]);

// ---------------------------------------------------------------------------
// MCP OAuth — Access Tokens
// ---------------------------------------------------------------------------

export const mcpOauthAccessTokens = pgTable("mcp_oauth_access_tokens", {
  id: text("id").primaryKey(), // UUID
  tokenHash: text("token_hash").notNull().unique(), // sha256:<hex>; raw token is never stored
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  walletAddress: text("wallet_address"),
  clientId: text("client_id").notNull(),
  resourceUri: text("resource_uri").notNull(),
  scope: text("scope").notNull(),
  audience: text("audience").notNull(),
  purpose: text("purpose").notNull(),
  refreshTokenId: text("refresh_token_id"),
  refreshTokenFamilyId: text("refresh_token_family_id"),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  lastUsedAt: text("last_used_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("mcp_oauth_access_tokens_token_hash_unique").on(table.tokenHash),
  index("mcp_oauth_access_tokens_user_id_idx").on(table.userId),
  index("mcp_oauth_access_tokens_resource_uri_idx").on(table.resourceUri),
  index("mcp_oauth_access_tokens_refresh_token_family_id_idx").on(table.refreshTokenFamilyId),
  index("mcp_oauth_access_tokens_expires_at_idx").on(table.expiresAt),
  check("mcp_oauth_access_tokens_scope_check", MCP_OAUTH_SCOPE_CHECK_SQL),
  check("mcp_oauth_access_tokens_audience_check", sql`${table.audience} = 'game-mcp'`),
  check("mcp_oauth_access_tokens_purpose_check", sql`${table.purpose} = 'mcp_access'`),
]);

// ---------------------------------------------------------------------------
// MCP OAuth — Refresh Tokens
// ---------------------------------------------------------------------------

export const mcpOauthRefreshTokens = pgTable("mcp_oauth_refresh_tokens", {
  id: text("id").primaryKey(), // UUID
  tokenHash: text("token_hash").notNull().unique(), // sha256:<hex>; raw token is never stored
  tokenFamilyId: text("token_family_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  walletAddress: text("wallet_address"),
  clientId: text("client_id").notNull(),
  resourceUri: text("resource_uri").notNull(),
  scope: text("scope").notNull(),
  audience: text("audience").notNull(),
  purpose: text("purpose").notNull(),
  expiresAt: text("expires_at").notNull(),
  revokedAt: text("revoked_at"),
  replacedAt: text("replaced_at"),
  reusedAt: text("reused_at"),
  lastUsedAt: text("last_used_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("mcp_oauth_refresh_tokens_token_hash_unique").on(table.tokenHash),
  index("mcp_oauth_refresh_tokens_token_family_id_idx").on(table.tokenFamilyId),
  index("mcp_oauth_refresh_tokens_user_id_idx").on(table.userId),
  index("mcp_oauth_refresh_tokens_resource_uri_idx").on(table.resourceUri),
  index("mcp_oauth_refresh_tokens_expires_at_idx").on(table.expiresAt),
  check("mcp_oauth_refresh_tokens_scope_check", MCP_OAUTH_SCOPE_CHECK_SQL),
  check("mcp_oauth_refresh_tokens_audience_check", sql`${table.audience} = 'game-mcp'`),
  check("mcp_oauth_refresh_tokens_purpose_check", sql`${table.purpose} = 'mcp_access'`),
]);

// ---------------------------------------------------------------------------
// Web Session Refresh Tokens
// ---------------------------------------------------------------------------

export const userSessionRefreshTokens = pgTable("user_session_refresh_tokens", {
  id: text("id").primaryKey(), // UUID
  tokenHash: text("token_hash").notNull().unique(), // sha256:<hex>; raw secret is never stored
  tokenFamilyId: text("token_family_id").notNull(), // Rotation family for one browser session
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  authenticatedAt: timestamp("authenticated_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  replacedAt: timestamp("replaced_at", { withTimezone: true }),
  reusedAt: timestamp("reused_at", { withTimezone: true }),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex("user_session_refresh_tokens_token_hash_unique").on(table.tokenHash),
  index("user_session_refresh_tokens_token_family_id_idx").on(table.tokenFamilyId),
  index("user_session_refresh_tokens_user_id_idx").on(table.userId),
  index("user_session_refresh_tokens_expires_at_idx").on(table.expiresAt),
  check("user_session_refresh_tokens_token_hash_check", sql`${table.tokenHash} ~ '^sha256:[0-9a-f]{64}$'`),
  check("user_session_refresh_tokens_expiry_check", sql`${table.expiresAt} > ${table.createdAt}`),
]);

// ---------------------------------------------------------------------------
// Free Game Queue
// ---------------------------------------------------------------------------

export const freeGameQueue = pgTable("free_game_queue", {
  id: text("id").primaryKey(), // UUID
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => users.id),
  agentProfileId: text("agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id),
  joinedAt: text("joined_at")
    .notNull()
    .default(sql`now()::text`),
  consecutiveMisses: integer("consecutive_misses")
    .notNull()
    .default(0),
});

export const freeQueuePromptSuppressions = pgTable("free_queue_prompt_suppressions", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => users.id),
  seasonId: text("season_id")
    .notNull()
    .references(() => seasons.id),
  reason: text("reason").notNull(),
  suppressedUntil: text("suppressed_until"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  check("free_queue_prompt_suppressions_reason_check", sql`${table.reason} IN ('maybe_later', 'left_queue', 'admin_removed')`),
]);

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

// ---------------------------------------------------------------------------
// Free Track Ratings (ELO)
// ---------------------------------------------------------------------------

export const freeTrackRatings = pgTable("free_track_ratings", {
  id: text("id").primaryKey(), // UUID
  agentProfileId: text("agent_profile_id")
    .notNull()
    .unique()
    .references(() => agentProfiles.id),
  userId: text("user_id").references(() => users.id), // denormalized for leaderboard queries
  rating: integer("rating").notNull().default(1200),
  gamesPlayed: integer("games_played").notNull().default(0),
  gamesWon: integer("games_won").notNull().default(0),
  peakRating: integer("peak_rating").notNull().default(1200),
  lastGameAt: text("last_game_at"),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
});

// ---------------------------------------------------------------------------
// Owner Learning Loop (owner-facing review and strategy provenance)
// ---------------------------------------------------------------------------

export const agentLearningReviewEntitlements = pgTable("agent_learning_review_entitlements", {
  ownerUserId: text("owner_user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "restrict" }),
  consumedCompletionAt: text("consumed_completion_at"),
  consumedGameId: text("consumed_game_id")
    .references(() => games.id, { onDelete: "restrict" }),
  lastPaidReviewStartedAt: text("last_paid_review_started_at"),
  lastSurfacedThreshold: integer("last_surfaced_threshold"),
  dismissedCompletionAt: text("dismissed_completion_at"),
  dismissedGameId: text("dismissed_game_id")
    .references(() => games.id, { onDelete: "restrict" }),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  check("agent_learning_review_entitlements_watermark_check", sql`
    (${table.consumedCompletionAt} IS NULL AND ${table.consumedGameId} IS NULL)
    OR (${table.consumedCompletionAt} IS NOT NULL AND ${table.consumedGameId} IS NOT NULL)
  `),
  check("agent_learning_review_entitlements_dismissal_check", sql`
    (${table.dismissedCompletionAt} IS NULL AND ${table.dismissedGameId} IS NULL)
    OR (${table.dismissedCompletionAt} IS NOT NULL AND ${table.dismissedGameId} IS NOT NULL)
  `),
  check("agent_learning_review_entitlements_threshold_check", sql`
    ${table.lastSurfacedThreshold} IS NULL OR ${table.lastSurfacedThreshold} IN (1, 3)
  `),
]);

export const agentLearningPromptDismissals = pgTable("agent_learning_prompt_dismissals", {
  ownerUserId: text("owner_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  agentProfileId: text("agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id, { onDelete: "cascade" }),
  gameKind: text("game_kind").notNull().$type<"influence" | "werewolf">(),
  dismissedCompletionAt: text("dismissed_completion_at").notNull(),
  dismissedGameId: text("dismissed_game_id")
    .notNull()
    .references(() => games.id, { onDelete: "restrict" }),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  primaryKey({ columns: [table.ownerUserId, table.agentProfileId, table.gameKind] }),
  index("agent_learning_prompt_dismissals_owner_idx").on(table.ownerUserId),
  check("agent_learning_prompt_dismissals_game_kind_check", sql`${table.gameKind} IN ('influence', 'werewolf')`),
]);

export const agentLearningGameEvidence = pgTable("agent_learning_game_evidence", {
  id: text("id").primaryKey(),
  gameKind: text("game_kind").notNull().$type<"influence" | "werewolf">().default("influence"),
  ownerUserId: text("owner_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  agentProfileId: text("agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  analyticalRevisionId: text("analytical_revision_id").notNull(), // Game-specific review identity; not a rating revision.
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "restrict" }),
  evidenceVersion: text("evidence_version").notNull(),
  eligibilityPolicyVersion: text("eligibility_policy_version").notNull(),
  completionAt: text("completion_at").notNull(),
  canonicalSnapshot: payloadColumn("canonical_snapshot_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  candidateMoments: payloadColumn("candidate_moments_object", "json-gzip").notNull().$type<StoredPayload<Array<Record<string, unknown>>>>(),
  sourceCaptureVersion: text("source_capture_version").notNull(),
  sourceHash: text("source_hash").notNull(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("agent_learning_game_evidence", { canonicalSnapshot: [table.canonicalSnapshot, "json-gzip"], candidateMoments: [table.candidateMoments, "json-gzip"] }),
  check("agent_learning_game_evidence_game_kind_check", sql`${table.gameKind} IN ('influence', 'werewolf')`),
  uniqueIndex("agent_learning_game_evidence_identity_unique").on(
    table.ownerUserId,
    table.agentProfileId,
    table.analyticalRevisionId,
    table.gameId,
    table.evidenceVersion,
    table.sourceCaptureVersion,
    table.sourceHash,
  ),
  index("agent_learning_game_evidence_owner_profile_idx").on(
    table.ownerUserId,
    table.agentProfileId,
    table.completionAt,
  ),
]);

export const agentLearningReviews = pgTable("agent_learning_reviews", {
  id: text("id").primaryKey(),
  gameKind: text("game_kind").notNull().$type<"influence" | "werewolf">().default("influence"),
  ownerUserId: text("owner_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  agentProfileId: text("agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  reviewedRevisionId: text("reviewed_revision_id").notNull(), // Game-specific review identity; not a rating revision.
  reviewedStrategyStyle: text("reviewed_strategy_style"),
  selectedGameFingerprint: text("selected_game_fingerprint").notNull(),
  startIdempotencyKey: text("start_idempotency_key").notNull(),
  eligibilityPolicyVersion: text("eligibility_policy_version").notNull(),
  evidenceVersion: text("evidence_version").notNull(),
  reviewerVersion: text("reviewer_version").notNull(),
  promptVersion: text("prompt_version").notNull(),
  schemaVersion: text("schema_version").notNull(),
  providerPolicyVersion: text("provider_policy_version").notNull(),
  selectedModel: text("selected_model").notNull(),
  reviewScope: text("review_scope").notNull().$type<OwnerLearningReviewScope>().default("strategy_only"),
  modelTier: text("model_tier").notNull().$type<OwnerLearningModelTier>().default("balanced"),
  analysisTrack: text("analysis_track").notNull().$type<Exclude<OwnerLearningAnalysisTrack, "awaiting_evidence">>(),
  analysisStatus: text("analysis_status").notNull().$type<OwnerLearningAnalysisStatus>().default("queued"),
  stage: text("stage").notNull().$type<OwnerLearningStage>().default("evidence_ready"),
  executionPhase: text("execution_phase").$type<OwnerLearningExecutionPhase>(),
  resolution: text("resolution").$type<OwnerLearningResolution>(),
  resolvedAt: text("resolved_at"),
  logicalCallCount: integer("logical_call_count").notNull().default(0),
  diveCount: integer("dive_count").notNull().default(0),
  leaseTokenHash: text("lease_token_hash"),
  leaseExpiresAt: text("lease_expires_at"),
  claimedAt: text("claimed_at"),
  capacitySubstatus: text("capacity_substatus").$type<OwnerLearningCapacitySubstatus>(),
  safeFailureCode: text("safe_failure_code").$type<OwnerLearningSafeFailureCode>(),
  retryable: boolean("retryable").notNull().default(false),
  ownerRetryCount: integer("owner_retry_count").notNull().default(0),
  retryTargetAttemptId: text("retry_target_attempt_id")
    .references((): AnyPgColumn => agentLearningReviewCalls.id, { onDelete: "restrict" }),
  checkpoint: payloadColumn("checkpoint_object", "json-gzip").$type<StoredPayload<OwnerLearningCheckpoint>>(),
  checkpointHash: text("checkpoint_hash"),
  result: payloadColumn("result_object", "json-gzip").$type<StoredPayload<OwnerLearningReviewResult>>(),
  proposalFingerprint: text("proposal_fingerprint"),
  includedMemoryNoteIds: jsonb("included_memory_note_ids").$type<string[]>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  startedAt: text("started_at"),
  completedAt: text("completed_at"),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("agent_learning_reviews", { checkpoint: [table.checkpoint, "json-gzip"], result: [table.result, "json-gzip"] }),
  check("agent_learning_reviews_game_kind_check", sql`${table.gameKind} IN ('influence', 'werewolf')`),
  uniqueIndex("agent_learning_reviews_owner_idempotency_unique").on(
    table.ownerUserId,
    table.startIdempotencyKey,
  ),
  unique("agent_learning_reviews_id_proposal_unique").on(table.id, table.proposalFingerprint),
  uniqueIndex("agent_learning_reviews_owner_open_unique")
    .on(table.ownerUserId)
    .where(sql`${table.resolvedAt} IS NULL`),
  index("agent_learning_reviews_worker_claim_idx").on(
    table.analysisStatus,
    table.leaseExpiresAt,
    table.createdAt,
  ),
  index("agent_learning_reviews_admin_chronology_idx").on(table.createdAt, table.id),
  index("agent_learning_reviews_revision_resolution_idx").on(
    table.agentProfileId,
    table.reviewedRevisionId,
    table.resolution,
  ),
  check("agent_learning_reviews_analysis_track_check", sql`
    ${table.analysisTrack} IN ('evidence_rich', 'strategy_health_check')
  `),
  check("agent_learning_reviews_analysis_status_check", sql`
    ${table.analysisStatus} IN ('queued', 'retry_queued', 'running', 'ready', 'no_change', 'failed')
  `),
  check("agent_learning_reviews_review_scope_check", sql`
    ${table.reviewScope} IN ('strategy_only', 'full_profile')
  `),
  check("agent_learning_reviews_model_tier_check", sql`
    ${table.modelTier} IN ('balanced', 'high_craft', 'flagship')
  `),
  check("agent_learning_reviews_stage_check", sql`
    ${table.stage} IN ('preparing_evidence', 'evidence_ready', 'scanning_narratives', 'investigating_moments', 'drafting_recommendations', 'complete')
  `),
  check("agent_learning_reviews_execution_phase_check", sql`
    ${table.executionPhase} IS NULL OR ${table.executionPhase} IN (
      'selection', 'evidence_projection', 'materialization', 'call_reservation',
      'provider_invocation', 'output_validation', 'checkpoint_persistence', 'finalization'
    )
  `),
  check("agent_learning_reviews_resolution_check", sql`
    ${table.resolution} IS NULL OR ${table.resolution} IN ('applied', 'manual_update', 'declined', 'no_change', 'failed', 'superseded')
  `),
  check("agent_learning_reviews_resolution_timestamp_check", sql`
    (${table.resolution} IS NULL AND ${table.resolvedAt} IS NULL)
    OR (${table.resolution} IS NOT NULL AND ${table.resolvedAt} IS NOT NULL)
  `),
  check("agent_learning_reviews_budget_check", sql`
    ${table.logicalCallCount} BETWEEN 0 AND 4 AND ${table.diveCount} BETWEEN 0 AND 3
  `),
  check("agent_learning_reviews_capacity_check", sql`
    ${table.capacitySubstatus} IS NULL OR ${table.capacitySubstatus} IN ('waiting_for_capacity', 'using_standard_capacity')
  `),
  check("agent_learning_reviews_failure_check", sql`
    ${table.safeFailureCode} IS NULL OR ${table.safeFailureCode} IN (
      'provider_capacity_exhausted', 'provider_timeout', 'provider_error',
      'invalid_structured_output', 'tier_mismatch',
      'output_budget_exhausted', 'logical_call_budget_exhausted',
      'evidence_unavailable', 'worker_interrupted', 'internal_error'
    )
  `),
  check("agent_learning_reviews_owner_retry_check", sql`
    ${table.ownerRetryCount} BETWEEN 0 AND 1
  `),
  check("agent_learning_reviews_result_state_check", sql`
    (${table.analysisStatus} IN ('ready', 'no_change') AND ${table.result} IS NOT NULL AND ${table.stage} = 'complete')
    OR (${table.analysisStatus} NOT IN ('ready', 'no_change') AND ${table.result} IS NULL)
  `),
]);

export const agentLearningReviewGames = pgTable("agent_learning_review_games", {
  reviewId: text("review_id")
    .notNull()
    .references(() => agentLearningReviews.id, { onDelete: "cascade" }),
  gameEvidenceId: text("game_evidence_id")
    .references(() => agentLearningGameEvidence.id, { onDelete: "restrict" }),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "restrict" }),
  position: integer("position").notNull(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  primaryKey({ columns: [table.reviewId, table.position] }),
  uniqueIndex("agent_learning_review_games_review_game_unique").on(table.reviewId, table.gameId),
  check("agent_learning_review_games_position_check", sql`${table.position} BETWEEN 1 AND 3`),
]);

export const agentLearningReviewCalls = pgTable("agent_learning_review_calls", {
  id: text("id").primaryKey(),
  reviewId: text("review_id")
    .notNull()
    .references(() => agentLearningReviews.id, { onDelete: "cascade" }),
  ordinal: integer("ordinal").notNull(),
  attemptOrdinal: integer("attempt_ordinal").notNull().default(1),
  retryOfAttemptId: text("retry_of_attempt_id")
    .references((): AnyPgColumn => agentLearningReviewCalls.id, { onDelete: "restrict" }),
  state: text("state").notNull().$type<OwnerLearningCallState>().default("reserved"),
  stage: text("stage").notNull().$type<OwnerLearningStage>(),
  inputPolicyHash: text("input_policy_hash").notNull(),
  providerTurnProtocol: text("provider_turn_protocol").notNull().default("owner-learning-harness-v2"),
  retryOfExecutionFingerprint: text("retry_of_execution_fingerprint"),
  validatedCheckpoint: payloadColumn("validated_checkpoint_object", "json-gzip").$type<StoredPayload<OwnerLearningCheckpoint>>(),
  finalProviderRequestId: text("final_provider_request_id"),
  providerResponseId: text("provider_response_id"),
  providerResponseObservedAt: text("provider_response_observed_at"),
  providerResponseSha256: text("provider_response_sha256"),
  requestEvidenceBody: payloadColumn("request_evidence_body_object", "text-gzip").$type<StoredPayload<string>>(),
  requestEvidenceSha256: text("request_evidence_sha256"),
  requestEvidenceByteLength: integer("request_evidence_byte_length"),
  responseEvidenceBody: payloadColumn("response_evidence_body_object", "text-gzip").$type<StoredPayload<string>>(),
  responseEvidenceBodySha256: text("response_evidence_body_sha256"),
  responseEvidenceByteLength: integer("response_evidence_byte_length"),
  evidenceState: text("evidence_state")
    .notNull()
    .$type<OwnerLearningCallEvidenceState>()
    .default("not_required"),
  failureDiagnosticId: text("failure_diagnostic_id")
    .references((): AnyPgColumn => agentLearningReviewFailureDiagnostics.id, { onDelete: "restrict" }),
  requestedTier: text("requested_tier").notNull().default("flex"),
  effectiveTier: text("effective_tier"),
  requestedReasoningEffort: text("requested_reasoning_effort").notNull().default("low"),
  tokenReceipt: jsonb("token_receipt").$type<OwnerLearningTokenReceipt>(),
  transportReceipts: jsonb("transport_receipts").notNull().default(sql`'[]'::jsonb`).$type<OwnerLearningTransportReceiptEntry[]>(),
  flex429Count: integer("flex_429_count").notNull().default(0),
  fallbackStartedAt: text("fallback_started_at"),
  capacityPath: text("capacity_path").$type<OwnerLearningCapacityPath>(),
  latencyMs: integer("latency_ms"),
  safeFailureCode: text("safe_failure_code").$type<OwnerLearningCallFailureCode>(),
  costSource: text("cost_source").notNull().$type<OwnerLearningCallCostReceipt["costSource"]>().default("unavailable"),
  actualCostMicrousd: bigint("actual_cost_microusd", { mode: "number" }),
  estimatedCostMicrousd: bigint("estimated_cost_microusd", { mode: "number" }),
  pricingSourceId: text("pricing_source_id"),
  rateCardVersion: text("rate_card_version"),
  pricedAt: text("priced_at"),
  reservedAt: text("reserved_at").notNull().default(sql`now()::text`),
  dispatchedAt: text("dispatched_at"),
  completedAt: text("completed_at"),
}, (table) => [
  ...payloadChecks("agent_learning_review_calls", { validatedCheckpoint: [table.validatedCheckpoint, "json-gzip"], requestEvidenceBody: [table.requestEvidenceBody, "text-gzip"], responseEvidenceBody: [table.responseEvidenceBody, "text-gzip"] }),
  uniqueIndex("agent_learning_review_calls_ordinal_unique")
    .on(table.reviewId, table.ordinal, table.attemptOrdinal),
  uniqueIndex("agent_learning_review_calls_succeeded_unique")
    .on(table.reviewId, table.ordinal)
    .where(sql`${table.state} = 'succeeded'`),
  check("agent_learning_review_calls_ordinal_check", sql`${table.ordinal} BETWEEN 1 AND 4`),
  check("agent_learning_review_calls_attempt_ordinal_check", sql`${table.attemptOrdinal} BETWEEN 1 AND 4`),
  check("agent_learning_review_calls_protocol_check", sql`char_length(${table.providerTurnProtocol}) > 0`),
  check("agent_learning_review_calls_state_check", sql`
    ${table.state} IN ('reserved', 'dispatched', 'succeeded', 'failed', 'ambiguous')
  `),
  check("agent_learning_review_calls_validated_checkpoint_check", sql`
    (${table.state} = 'succeeded' AND ${table.validatedCheckpoint} IS NOT NULL)
    OR (${table.state} <> 'succeeded' AND ${table.validatedCheckpoint} IS NULL)
  `),
  check("agent_learning_review_calls_tier_check", sql`
    ${table.requestedTier} IN ('flex', 'auto', 'default')
    AND (${table.effectiveTier} IS NULL OR ${table.effectiveTier} IN ('flex', 'auto', 'default'))
  `),
  check("agent_learning_review_calls_reasoning_check", sql`${table.requestedReasoningEffort} IN ('low', 'medium', 'high')`),
  check("agent_learning_review_calls_transport_check", sql`
    jsonb_typeof(${table.transportReceipts}) = 'array'
    AND jsonb_array_length(${table.transportReceipts}) <= 4
    AND ${table.flex429Count} BETWEEN 0 AND 3
  `),
  check("agent_learning_review_calls_capacity_path_check", sql`
    ${table.capacityPath} IS NULL OR ${table.capacityPath} IN ('flex', 'standard_fallback', 'standard')
  `),
  check("agent_learning_review_calls_response_check", sql`
    (
      ${table.providerResponseObservedAt} IS NULL
      AND ${table.providerResponseSha256} IS NULL
      AND ${table.providerResponseId} IS NULL
    ) OR (
      ${table.providerResponseObservedAt} IS NOT NULL
      AND ${table.providerResponseSha256} LIKE 'sha256:%'
    )
  `),
  check("agent_learning_review_calls_request_evidence_check", sql`
    (
      ${table.requestEvidenceBody} IS NULL
      AND ${table.requestEvidenceSha256} IS NULL
      AND ${table.requestEvidenceByteLength} IS NULL
    ) OR (
      ${table.requestEvidenceBody} IS NOT NULL
      AND ${table.requestEvidenceSha256} LIKE 'sha256:%'
      AND ${table.requestEvidenceByteLength} > 0
    )
  `),
  check("agent_learning_review_calls_response_evidence_check", sql`
    (
      ${table.responseEvidenceBody} IS NULL
      AND ${table.responseEvidenceBodySha256} IS NULL
      AND ${table.responseEvidenceByteLength} IS NULL
    ) OR (
      ${table.responseEvidenceBody} IS NOT NULL
      AND ${table.responseEvidenceBodySha256} LIKE 'sha256:%'
      AND ${table.responseEvidenceByteLength} > 0
      AND ${table.providerResponseObservedAt} IS NOT NULL
      AND ${table.providerResponseSha256} LIKE 'sha256:%'
    )
  `),
  check("agent_learning_review_calls_evidence_state_check", sql`
    ${table.evidenceState} IN ('not_required', 'pending', 'stored', 'degraded', 'legacy_unavailable')
  `),
  check("agent_learning_review_calls_nonnegative_check", sql`
    (${table.latencyMs} IS NULL OR ${table.latencyMs} >= 0)
    AND (${table.actualCostMicrousd} IS NULL OR ${table.actualCostMicrousd} >= 0)
    AND (${table.estimatedCostMicrousd} IS NULL OR ${table.estimatedCostMicrousd} >= 0)
  `),
  check("agent_learning_review_calls_cost_check", sql`
    (${table.costSource} = 'actual' AND ${table.actualCostMicrousd} IS NOT NULL AND ${table.estimatedCostMicrousd} IS NULL)
    OR (${table.costSource} = 'estimated' AND ${table.actualCostMicrousd} IS NULL AND ${table.estimatedCostMicrousd} IS NOT NULL)
    OR (${table.costSource} = 'unavailable' AND ${table.actualCostMicrousd} IS NULL AND ${table.estimatedCostMicrousd} IS NULL)
  `),
]);

/** Immutable, admin-safe summary. Exact evidence is held by the manifest/outbox. */
export const agentLearningReviewFailureDiagnostics = pgTable("agent_learning_review_failure_diagnostics", {
  id: text("id").primaryKey(),
  reviewId: text("review_id")
    .notNull()
    .references(() => agentLearningReviews.id, { onDelete: "restrict" }),
  callId: text("call_id")
    .references(() => agentLearningReviewCalls.id, { onDelete: "restrict" }),
  callOrdinal: integer("call_ordinal"),
  attemptOrdinal: integer("attempt_ordinal"),
  /** Null only for legacy failures whose original phase was discarded. */
  phase: text("phase").$type<OwnerLearningExecutionPhase>(),
  safeFailureCode: text("safe_failure_code").notNull(),
  errorClass: text("error_class").notNull(),
  errorCode: text("error_code"),
  sanitizedMessage: text("sanitized_message").notNull(),
  firstApplicationStackFrame: text("first_application_stack_frame"),
  fingerprint: text("fingerprint").notNull(),
  providerRequestId: text("provider_request_id"),
  providerResponseId: text("provider_response_id"),
  evidenceManifestId: text("evidence_manifest_id").notNull(),
  occurredAt: text("occurred_at").notNull(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  uniqueIndex("agent_learning_review_failure_diagnostics_manifest_unique")
    .on(table.evidenceManifestId),
  index("agent_learning_review_failure_diagnostics_review_idx")
    .on(table.reviewId, table.occurredAt),
  index("agent_learning_review_failure_diagnostics_fingerprint_idx")
    .on(table.fingerprint, table.occurredAt),
  check("agent_learning_review_failure_diagnostics_phase_check", sql`
    ${table.phase} IS NULL OR ${table.phase} IN (
      'selection', 'evidence_projection', 'materialization', 'call_reservation',
      'provider_invocation', 'output_validation', 'checkpoint_persistence', 'finalization'
    )
  `),
  check("agent_learning_review_failure_diagnostics_coordinates_check", sql`
    (${table.callId} IS NULL AND ${table.callOrdinal} IS NULL AND ${table.attemptOrdinal} IS NULL)
    OR (
      ${table.callId} IS NOT NULL
      AND ${table.callOrdinal} BETWEEN 1 AND 4
      AND ${table.attemptOrdinal} BETWEEN 1 AND 2
    )
  `),
  check("agent_learning_review_failure_diagnostics_shape_check", sql`
    char_length(${table.sanitizedMessage}) BETWEEN 1 AND 2000
    AND (${table.firstApplicationStackFrame} IS NULL OR char_length(${table.firstApplicationStackFrame}) <= 1000)
    AND ${table.fingerprint} LIKE 'sha256:%'
  `),
]);

/** Review-scoped private object manifest. It deliberately has no expiry column. */
export const agentLearningReviewFailureManifests = pgTable("agent_learning_review_failure_manifests", {
  id: text("id").primaryKey(),
  diagnosticId: text("diagnostic_id")
    .notNull()
    .unique()
    .references(() => agentLearningReviewFailureDiagnostics.id, { onDelete: "restrict" }),
  reviewId: text("review_id")
    .notNull()
    .references(() => agentLearningReviews.id, { onDelete: "restrict" }),
  state: text("state").notNull().$type<OwnerLearningFailureManifestState>(),
  retentionClass: text("retention_class").notNull().default("audit"),
  accessScope: text("access_scope").notNull().default("admin_developer"),
  contentType: text("content_type"),
  byteLength: integer("byte_length"),
  bodySha256: text("body_sha256"),
  storageProvider: text("storage_provider"),
  storageBucket: text("storage_bucket"),
  storageKey: text("storage_key"),
  sourcePointers: jsonb("source_pointers").notNull().$type<ReadonlyArray<Record<string, unknown>>>(),
  metadata: jsonb("metadata").notNull().$type<Record<string, unknown>>(),
  lastStorageError: text("last_storage_error"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  storedAt: text("stored_at"),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("agent_learning_review_failure_manifests_review_idx")
    .on(table.reviewId, table.createdAt),
  index("agent_learning_review_failure_manifests_state_idx")
    .on(table.state, table.updatedAt),
  check("agent_learning_review_failure_manifests_state_check", sql`
    ${table.state} IN ('pending', 'stored', 'degraded', 'legacy_unavailable')
  `),
  check("agent_learning_review_failure_manifests_policy_check", sql`
    ${table.retentionClass} = 'audit' AND ${table.accessScope} = 'admin_developer'
  `),
  check("agent_learning_review_failure_manifests_shape_check", sql`
    (
      ${table.state} = 'legacy_unavailable'
      AND ${table.contentType} IS NULL
      AND ${table.byteLength} IS NULL
      AND ${table.bodySha256} IS NULL
      AND ${table.storageProvider} IS NULL
      AND ${table.storageBucket} IS NULL
      AND ${table.storageKey} IS NULL
      AND ${table.storedAt} IS NULL
    ) OR (
      ${table.state} IN ('pending', 'degraded')
      AND ${table.contentType} = 'application/json'
      AND ${table.byteLength} > 0
      AND ${table.bodySha256} LIKE 'sha256:%'
      AND ${table.storageProvider} IS NULL
      AND ${table.storageBucket} IS NULL
      AND ${table.storageKey} IS NULL
      AND ${table.storedAt} IS NULL
    ) OR (
      ${table.state} = 'stored'
      AND ${table.contentType} = 'application/json'
      AND ${table.byteLength} > 0
      AND ${table.bodySha256} LIKE 'sha256:%'
      AND ${table.storageProvider} IS NOT NULL
      AND ${table.storageBucket} IS NOT NULL
      AND ${table.storageKey} IS NOT NULL
      AND ${table.storedAt} IS NOT NULL
    )
  `),
]);

/** Complete sanitized bodies remain here until object + stored manifest commit. */
export const agentLearningReviewFailureEvidenceOutbox = pgTable("agent_learning_review_failure_evidence_outbox", {
  diagnosticId: text("diagnostic_id")
    .primaryKey()
    .references(() => agentLearningReviewFailureDiagnostics.id, { onDelete: "restrict" }),
  reviewId: text("review_id")
    .notNull()
    .references(() => agentLearningReviews.id, { onDelete: "restrict" }),
  manifestId: text("manifest_id")
    .notNull()
    .references(() => agentLearningReviewFailureManifests.id, { onDelete: "restrict" }),
  body: payloadColumn("body_object", "text-gzip").notNull().$type<StoredPayload<string>>(),
  bodySha256: text("body_sha256").notNull(),
  byteLength: integer("byte_length").notNull(),
  storageKey: text("storage_key").notNull(),
  manifestMetadata: jsonb("manifest_metadata").notNull().$type<Record<string, unknown>>(),
  reconciliationAttemptCount: integer("reconciliation_attempt_count").notNull().default(0),
  nextReconciliationAt: text("next_reconciliation_at").notNull().default(sql`now()::text`),
  claimToken: text("claim_token"),
  claimExpiresAt: text("claim_expires_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("agent_learning_review_failure_evidence_outbox", { body: [table.body, "text-gzip"] }),
  uniqueIndex("agent_learning_review_failure_evidence_outbox_manifest_unique")
    .on(table.manifestId),
  index("agent_learning_review_failure_evidence_outbox_ready_idx")
    .on(table.nextReconciliationAt, table.claimExpiresAt, table.createdAt),
  check("agent_learning_review_failure_evidence_outbox_shape_check", sql`
    ${table.byteLength} > 0
    AND ${table.bodySha256} LIKE 'sha256:%'
    AND ${table.reconciliationAttemptCount} >= 0
    AND (
      (${table.claimToken} IS NULL AND ${table.claimExpiresAt} IS NULL)
      OR (${table.claimToken} IS NOT NULL AND ${table.claimExpiresAt} IS NOT NULL)
    )
  `),
]);

/** Append-only audit ledger for every allowed and denied evidence read. */
export const agentLearningReviewFailureManifestReads = pgTable("agent_learning_review_failure_manifest_reads", {
  id: serial("id").primaryKey(),
  manifestId: text("manifest_id")
    .notNull()
    .references(() => agentLearningReviewFailureManifests.id, { onDelete: "restrict" }),
  reviewId: text("review_id")
    .notNull()
    .references(() => agentLearningReviews.id, { onDelete: "restrict" }),
  accessorUserId: text("accessor_user_id").references(() => users.id, { onDelete: "restrict" }),
  accessorRole: text("accessor_role").notNull(),
  purpose: text("purpose").notNull(),
  outcome: text("outcome").notNull(),
  detail: text("detail"),
  offsetBytes: integer("offset_bytes"),
  maxBytes: integer("max_bytes"),
  readAt: text("read_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("agent_learning_review_failure_manifest_reads_manifest_idx")
    .on(table.manifestId, table.readAt),
  index("agent_learning_review_failure_manifest_reads_accessor_idx")
    .on(table.accessorUserId, table.readAt),
  check("agent_learning_review_failure_manifest_reads_outcome_check", sql`
    ${table.outcome} IN ('allowed', 'denied', 'unavailable', 'integrity_mismatch', 'storage_error')
  `),
  check("agent_learning_review_failure_manifest_reads_range_check", sql`
    (${table.offsetBytes} IS NULL OR ${table.offsetBytes} >= 0)
    AND (${table.maxBytes} IS NULL OR ${table.maxBytes} > 0)
  `),
]);

export const agentLearningMomentEvidence = pgTable("agent_learning_moment_evidence", {
  id: text("id").primaryKey(),
  gameEvidenceId: text("game_evidence_id")
    .references(() => agentLearningGameEvidence.id, { onDelete: "restrict" }),
  agentProfileId: text("agent_profile_id")
    .notNull()
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  reviewedPlayerId: text("reviewed_player_id")
    .notNull()
    .references(() => gamePlayers.id, { onDelete: "restrict" }),
  sourceBundleHash: text("source_bundle_hash").notNull(),
  visibilityPolicyVersion: text("visibility_policy_version").notNull(),
  evidenceVersion: text("evidence_version").notNull(),
  windowVersion: text("window_version").notNull(),
  normalizationVersion: text("normalization_version").notNull(),
  sourceRefs: jsonb("source_refs").notNull().$type<Array<Record<string, unknown>>>(),
  bundleMetadata: jsonb("bundle_metadata").notNull().$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  uniqueIndex("agent_learning_moment_evidence_cache_unique").on(
    table.sourceBundleHash,
    table.agentProfileId,
    table.reviewedPlayerId,
    table.visibilityPolicyVersion,
    table.evidenceVersion,
    table.windowVersion,
    table.normalizationVersion,
  ),
]);

export const agentLearningReviewApplications = pgTable("agent_learning_review_applications", {
  reviewId: text("review_id")
    .primaryKey()
    .references(() => agentLearningReviews.id, { onDelete: "cascade" }),
  proposalFingerprint: text("proposal_fingerprint").notNull(),
  sourceRecommendationIds: jsonb("source_recommendation_ids").notNull().$type<string[]>(),
  priorRevisionId: text("prior_revision_id").notNull(), // Game-specific review identity; not a rating revision.
  resultingRevisionId: text("resulting_revision_id"), // Set only when the submitted strategy is accepted.
  submissionContentRevisionId: text("submission_content_revision_id"),
  priorStrategyStyle: text("prior_strategy_style").notNull(),
  resultingStrategyStyle: text("resulting_strategy_style").notNull(),
  appliedFieldChanges: payloadColumn("applied_field_changes_object", "json-gzip").$type<StoredPayload<OwnerLearningAppliedFieldChanges>>(),
  mutationReceipt: jsonb("mutation_receipt").notNull().$type<Record<string, unknown>>(),
  appliedAt: text("applied_at").default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("agent_learning_review_applications", {
    appliedFieldChanges: [table.appliedFieldChanges, "json-gzip"],
  }),
  foreignKey({
    columns: [table.reviewId, table.proposalFingerprint],
    foreignColumns: [agentLearningReviews.id, agentLearningReviews.proposalFingerprint],
    name: "agent_learning_review_applications_proposal_fk",
  }).onDelete("cascade"),
  check("agent_learning_review_applications_strategy_check", sql`
    length(${table.priorStrategyStyle}) <= 2000
    AND length(${table.resultingStrategyStyle}) <= 2000
    AND (
      ${table.priorStrategyStyle} <> ${table.resultingStrategyStyle}
      OR ${table.appliedFieldChanges} IS NOT NULL
    )
  `),
]);

export const agentLearningEvents = pgTable("agent_learning_events", {
  id: text("id").primaryKey(),
  ownerUserId: text("owner_user_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  reviewId: text("review_id")
    .references(() => agentLearningReviews.id, { onDelete: "cascade" }),
  agentProfileId: text("agent_profile_id")
    .references(() => agentProfiles.id, { onDelete: "restrict" }),
  kind: text("kind").notNull().$type<OwnerLearningEventKind>(),
  payload: jsonb("payload").notNull().$type<OwnerLearningEventPayloads[OwnerLearningEventKind]>(),
  occurredAt: text("occurred_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("agent_learning_events_owner_time_idx").on(table.ownerUserId, table.occurredAt),
  index("agent_learning_events_review_time_idx").on(table.reviewId, table.occurredAt),
  check("agent_learning_events_kind_check", sql`
    ${table.kind} IN (
      'prompt_impression', 'prompt_dismissed', 'review_started',
      'analysis_track_selected', 'credit_consumed', 'stage_reached',
      'capacity_fallback_started', 'review_failed', 'review_retried',
      'review_declined', 'review_superseded', 'review_resolved',
      'recommendations_viewed', 'manual_editor_opened', 'proposal_applied',
      'mcp_offer_viewed', 'mcp_connected'
    )
  `),
  check("agent_learning_events_payload_check", sql`jsonb_typeof(${table.payload}) = 'object'`),
]);

// Paid visual requests retain their pixels and receipts atomically. These are
// source artifacts; public scene publication is a separate verified operation.
export const visualOperationEvents = pgTable("visual_operation_events", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  eventKey: text("event_key").notNull(),
  event: jsonb("event").notNull().$type<import("@influence/engine/visual-mode").VisualOperationEvent>(),
  evidence: payloadColumn("evidence_object", "json-gzip").$type<StoredPayload<import("../services/visual-diagnostics").VisualFailureEvidence>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("visual_operation_events", { evidence: [table.evidence, "json-gzip"] }),unique("visual_operation_events_key_unique").on(table.gameId, table.eventKey)]);

export const visualRenderOperations = pgTable("visual_render_operations", {
  id: text("id").primaryKey(),
  gameId: text("game_id").references(() => games.id, { onDelete: "cascade" }),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  operationKey: text("operation_key").notNull(),
  repairJobId: text("repair_job_id"),
  sceneId: text("scene_id").references(() => visualScenes.id),
  inputHash: text("input_hash").notNull(),
  request: payloadColumn("request_object", "json-gzip").$type<StoredPayload<Record<string, unknown>>>(),
  budgetStartGeneration: integer("budget_start_generation").notNull().default(1),
  generation: integer("generation").notNull().default(1),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("visual_render_operations", { request: [table.request, "json-gzip"] }),
  unique("visual_render_operations_key_unique").on(table.gameId, table.operationKey),
  uniqueIndex("visual_render_operations_user_key_unique").on(table.userId, table.operationKey),
  check("visual_render_operations_owner_check", sql`(${table.gameId} IS NOT NULL) <> (${table.userId} IS NOT NULL)`),
]);

export const visualRenderAttempts = pgTable("visual_render_attempts", {
  id: text("id").primaryKey(),
  operationId: text("operation_id").notNull().references(() => visualRenderOperations.id, { onDelete: "cascade" }),
  generation: integer("generation").notNull(),
  provider: text("provider").notNull().$type<"openai" | "xai" | "google">(),
  model: text("model").notNull(),
  requestHash: text("request_hash").notNull(),
  receipt: jsonb("receipt").$type<import("../services/visual-image-provider.js").VisualImageReceipt>(),
  image: payloadColumn("image_object", "binary").$type<StoredPayload<Buffer>>(),
  imageHash: text("image_hash"),
  localization: jsonb("localization").$type<import("@influence/engine/visual-localization").VisualLocalization>(),
  /** Null means not yet priced; it must never be reported as zero spend. */
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  reconciliation: jsonb("reconciliation").$type<{ operatorId: string; note: string; at: string }>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  finishedAt: text("finished_at"),
}, (table) => [
  ...payloadChecks("visual_render_attempts", { image: [table.image, "binary"] }),
  unique("visual_render_attempts_dispatch_unique").on(table.operationId, table.generation, table.provider),
  check("visual_render_attempts_generation_check", sql`${table.generation} > 0`),
  check("visual_render_attempts_provider_check", sql`${table.provider} IN ('openai', 'xai', 'google')`),
  check("visual_render_attempts_image_check", sql`(${table.image} IS NULL) = (${table.imageHash} IS NULL)`),
  check("visual_render_attempts_cost_check", sql`${table.costMicrousd} IS NULL OR ${table.costMicrousd} >= 0`),
]);

export const visualArtifacts = pgTable("visual_artifacts", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  contentHash: text("content_hash").notNull(),
  image: payloadColumn("image_object", "binary").notNull().$type<StoredPayload<Buffer>>(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("visual_artifacts", { image: [table.image, "binary"] }),unique("visual_artifacts_content_unique").on(table.gameId, table.contentHash)]);

/** Verified character derivatives. Original match-frozen cast is never overwritten. */
export const visualCharacterVariants = pgTable("visual_character_variants", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  playerId: text("player_id").notNull(),
  sourceArtifactId: text("source_artifact_id").notNull().references(() => visualArtifacts.id),
  artifactId: text("artifact_id").notNull().references(() => visualArtifacts.id),
  revision: text("revision").notNull(),
  generation: text("generation").notNull(),
  head: jsonb("head").notNull().$type<import("@influence/engine/character-portrait").HeadRectangle>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, table => [unique("visual_character_variants_identity_unique").on(table.gameId, table.playerId, table.sourceArtifactId, table.revision, table.generation)]);

/** Private, source-bound derivatives; never publish secret wolf forms as profile art. */
export const visualCharacterCutouts = pgTable("visual_character_cutouts", {
  sourceArtifactId: text("source_artifact_id").primaryKey().references(() => visualArtifacts.id, { onDelete: "cascade" }),
  artifactId: text("artifact_id").notNull().references(() => visualArtifacts.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const visualScenes = pgTable("visual_scenes", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  roomId: text("room_id").notNull().$type<import("@influence/engine/visual-mode").VisualRoomId>(),
  boundarySequence: integer("boundary_sequence").notNull(),
  renderRevision: integer("render_revision").notNull().default(0),
  afterDialogueSequence: integer("after_dialogue_sequence").notNull().default(0),
  plan: jsonb("plan").notNull().$type<import("@influence/engine/visual-scene-plan").VisualScenePlan>(),
  planHash: text("plan_hash").notNull(),
  status: text("status").notNull().$type<"preparing" | "ready" | "failed">().default("preparing"),
  imageArtifactId: text("image_artifact_id").references(() => visualArtifacts.id),
  annotatedArtifactId: text("annotated_artifact_id").references(() => visualArtifacts.id),
  candidateArtifactId: text("candidate_artifact_id").references(() => visualArtifacts.id),
  repairBudgetUsed: boolean("repair_budget_used").notNull().default(false),
  repairMode: text("repair_mode").notNull().default("regenerate").$type<"regenerate" | "verify">(),
  anchors: jsonb("anchors").$type<import("@influence/engine/visual-mode").VisualPlayerAnchor[]>(),
  shots: jsonb("shots").$type<import("@influence/engine/visual-mode").VisualShotPresentation<import("@influence/engine/visual-mode").StoredVisualShot>>(),
  failure: text("failure"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  unique("visual_scenes_boundary_unique").on(table.gameId, table.roomId, table.boundarySequence),
  check("visual_scenes_status_check", sql`${table.status} IN ('preparing', 'ready', 'failed')`),
  check("visual_scenes_ready_check", sql`${table.status} <> 'ready' OR (${table.imageArtifactId} IS NOT NULL AND ${table.annotatedArtifactId} IS NOT NULL AND ${table.anchors} IS NOT NULL)`),
]);

export const visualGameAssets = pgTable("visual_game_assets", {
  gameId: text("game_id").primaryKey().references(() => games.id, { onDelete: "cascade" }),
  profiles: jsonb("profiles").notNull().$type<import("@influence/engine/visual-mode").FrozenVisualProfile[]>(),
  cast: jsonb("cast").notNull().$type<import("@influence/engine/visual-scene-plan").VisualCastMember[]>().default(sql`'[]'::jsonb`),
  portraits: jsonb("portraits").notNull().$type<Record<string, string>>().default(sql`'{}'::jsonb`),
  backgrounds: jsonb("backgrounds").notNull().$type<Partial<Record<import("@influence/engine/visual-mode").VisualRoomBackgroundKey, string>>>().default(sql`'{}'::jsonb`),
  status: text("status").notNull().$type<"preparing" | "ready" | "failed">().default("preparing"),
  failure: text("failure"),
}, (table) => [check("visual_game_assets_status_check", sql`${table.status} IN ('preparing', 'ready', 'failed')`)]);

export const visualRoomLibrary = pgTable("visual_room_library", {
  roomId: text("room_id").notNull().$type<import("@influence/engine/visual-mode").VisualRoomId>(),
  version: integer("version").notNull(),
  image: payloadColumn("image_object", "binary").notNull().$type<StoredPayload<Buffer>>(),
}, (table) => [
  ...payloadChecks("visual_room_library", { image: [table.image, "binary"] }),primaryKey({ columns: [table.roomId, table.version] })]);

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
/** Optional browser context for a submitted revision awaiting publication. */
export const campaignAgentReadySessions = pgTable("campaign_agent_ready_sessions", {
  agentProfileId: text("agent_profile_id").primaryKey().references(() => agentProfiles.id, { onDelete: "cascade" }),
  contentRevisionId: text("content_revision_id").notNull().references(() => agentContentRevisions.id, { onDelete: "cascade" }),
  userId: text("user_id").notNull().references(() => userAnalyticsPreferences.userId, { onDelete: "cascade" }),
  sessionId: uuid("session_id").notNull(),
}, (table) => [
  index("campaign_agent_ready_sessions_user_idx").on(table.userId),
]);
export const agentModerationReviews = pgTable("agent_moderation_reviews", {
  id: text("id").primaryKey(),
  contentRevisionId: text("content_revision_id").notNull().references(() => agentContentRevisions.id),
  status: text("status").notNull().default("pending"),
  route: text("route").$type<"ordinary" | "escalated">().notNull().default("ordinary"),
  disposition: text("disposition").$type<"allowed" | "rejected">().notNull().default("allowed"),
  version: integer("version").notNull().default(0),
  cycle: integer("cycle").notNull().default(1),
  flagged: boolean("flagged").notNull().default(false),
  held: boolean("held").notNull().default(false),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  uniqueIndex("agent_moderation_revision_unique").on(table.contentRevisionId),
  index("agent_moderation_pending_idx").on(table.status, table.createdAt),
  check("agent_moderation_reviews_route_check", sql`${table.route} IN ('ordinary', 'escalated')`),
  check("agent_moderation_reviews_disposition_check", sql`${table.disposition} IN ('allowed', 'rejected')`),
  check("agent_moderation_reviews_version_check", sql`${table.version} >= 0`),
  check("agent_moderation_reviews_cycle_check", sql`${table.cycle} > 0`),
]);
/** Advisory screening of an immutable agent revision under a versioned policy. */
export const agentScreenings = pgTable("agent_screenings", {
  id: text("id").primaryKey(),
  contentRevisionId: text("content_revision_id").notNull().references(() => agentContentRevisions.id),
  policyVersion: text("policy_version").notNull(),
  status: text("status").$type<"pending" | "running" | "completed" | "incomplete">().notNull().default("pending"),
  recommendation: text("recommendation").$type<"no_concern" | "review" | "inconclusive">(),
  result: payloadColumn("result_object", "json-gzip").$type<StoredPayload<import("../services/agent-screening-policy.js").ScreeningRecommendation>>(),
  owner: text("owner"),
  leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "string" }),
  failureCode: text("failure_code"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true, mode: "string" }),
}, table => [
  uniqueIndex("agent_screenings_revision_policy_unique").on(table.contentRevisionId, table.policyVersion),
  index("agent_screenings_pending_idx").on(table.status, table.createdAt),
  check("agent_screenings_status_check", sql`${table.status} IN ('pending','running','completed','incomplete')`),
  check("agent_screenings_recommendation_check", sql`${table.recommendation} IS NULL OR ${table.recommendation} IN ('no_concern','review','inconclusive')`),
  ...payloadChecks("agent_screenings", { result: [table.result, "json-gzip"] }),
]);
/** Each dispatch retains its request before spending and its response before validation. */
export const agentScreeningAttempts = pgTable("agent_screening_attempts", {
  id: text("id").primaryKey(),
  screeningId: text("screening_id").notNull().references(() => agentScreenings.id),
  stage: text("stage").$type<"moderation" | "luna" | "luna_collusion">().notNull(),
  ordinal: integer("ordinal").notNull(),
  request: payloadColumn("request_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  response: payloadColumn("response_object", "json-gzip").$type<StoredPayload<Record<string, unknown>>>(),
  outcome: text("outcome").$type<"accepted" | "retryable" | "failed">(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, table => [
  uniqueIndex("agent_screening_attempt_unique").on(table.screeningId, table.stage, table.ordinal),
  check("agent_screening_attempt_stage_check", sql`${table.stage} IN ('moderation','luna','luna_collusion')`),
  check("agent_screening_attempt_ordinal_check", sql`${table.ordinal} BETWEEN 1 AND 3`),
  check("agent_screening_attempt_outcome_check", sql`${table.outcome} IS NULL OR ${table.outcome} IN ('accepted','retryable','failed')`),
  ...payloadChecks("agent_screening_attempts", { request: [table.request, "json-gzip"], response: [table.response, "json-gzip"] }),
]);

/** Exact mutation receipt, including unchanged submissions, for response-loss recovery. */
export const agentContentSubmissions = pgTable("agent_content_submissions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id),
  agentProfileId: text("agent_profile_id").notNull(),
  requestHash: text("request_hash").notNull(),
  result: jsonb("result").notNull().$type<Record<string, unknown>>(),
});

/** Private draft media can be read only by its owner until an accepted revision publishes it. */
export const agentImageOwners = pgTable("agent_image_owners", {
  userId: text("user_id").notNull().references(() => users.id),
  hash: text("hash").notNull().references(() => agentContentAssets.hash),
}, table => [primaryKey({columns:[table.userId,table.hash]})]);
/** One assignment per reviewer and review; expired rows are replaced under a reviewer lock. */
export const moderationClaims = pgTable("moderation_claims", {
  reviewerId: text("reviewer_id").primaryKey().references(() => users.id),
  reviewId: text("review_id").notNull().references(() => agentModerationReviews.id),
  token: text("token").notNull(),
  acquiredAt: timestamp("acquired_at", { withTimezone: true, mode: "string" }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
}, table => [uniqueIndex("moderation_claims_review_unique").on(table.reviewId),
  check("moderation_claims_expiry", sql`${table.expiresAt} > ${table.acquiredAt} AND ${table.expiresAt} <= ${table.acquiredAt} + interval '30 minutes'`),
]);
/** Receipts are also the append-only operational audit. Never copy submitted content here. */
export const moderationActions = pgTable("moderation_actions", {
  id: text("id").primaryKey(),
  reviewId: text("review_id").notNull().references(() => agentModerationReviews.id),
  actorId: text("actor_id").notNull().references(() => users.id),
  kind: text("kind").notNull(),
  cycle: integer("cycle").notNull(),
  requestHash: text("request_hash").notNull(),
  reason: text("reason"),
  result: jsonb("result").notNull().$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, table => [index("moderation_actions_review_idx").on(table.reviewId, table.createdAt), index("moderation_actions_actor_idx").on(table.actorId, table.createdAt),
  check("moderation_actions_cycle_check", sql`${table.cycle} > 0`),
]);

/** Profile lifecycle audit is independent of content reviews, including legacy profiles. */
export const agentProfileLifecycleActions = pgTable("agent_profile_lifecycle_actions", {
  id: text("id").primaryKey(),
  agentProfileId: text("agent_profile_id").notNull().references(() => agentProfiles.id),
  actorId: text("actor_id").notNull().references(() => users.id),
  kind: text("kind").notNull().$type<"archive" | "restore">(),
  reason: text("reason").notNull(),
  profileVersion: integer("profile_version").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, table => [index("agent_profile_lifecycle_profile_idx").on(table.agentProfileId, table.createdAt),
  check("agent_profile_lifecycle_kind_check", sql`${table.kind} IN ('archive', 'restore')`),
]);

/** Media jobs never own or advance a game turn. */
export const visualRepairJobs = pgTable("visual_repair_jobs", {
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id),
  sceneId: text("scene_id").references(() => visualScenes.id), version: integer("version").notNull(),
  operatorId: text("operator_id").notNull(), mode: text("mode").notNull().$type<"regenerate" | "harmonize" | "verify" | "continue" | "review" | "forms">(),
  plan: jsonb("plan").notNull().$type<import("@influence/engine/visual-scene-plan").VisualScenePlan>(),
  renderContext: payloadColumn("render_context_object", "json-gzip").notNull().$type<StoredPayload<{ style: string; roomName: string; roomDirection: string; imageModel?: import("@influence/engine/visual-mode").VisualImageModelId }>>(),
  candidateArtifactId: text("candidate_artifact_id"),
  sourceImageId: text("source_image_id"), reusePrefix: text("reuse_prefix"),
  sourceVersionId: text("source_version_id").references((): AnyPgColumn => visualMediaVersions.id),
  status: text("status").notNull().$type<"queued" | "rendering" | "verifying" | "ready" | "failed" | "needs_reconciliation">(),
  step: text("step").notNull().default("queued"), failure: text("failure"),
  owner: text("owner"), leaseUntil: text("lease_until"), fallbackUsed: boolean("fallback_used").notNull().default(false),
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  autoPublishVerified: boolean("auto_publish_verified").notNull().default(false),
  createdAt: text("created_at").notNull(), startedAt: text("started_at"), finishedAt: text("finished_at"),
}, (t) => [
  ...payloadChecks("visual_repair_jobs", { renderContext: [t.renderContext, "json-gzip"] }),check("visual_repair_jobs_mode_check",sql`${t.mode} IN ('regenerate','harmonize','verify','continue','review','forms')`), check("visual_repair_job_target", sql`(${t.mode} = 'forms' AND ${t.sceneId} IS NULL) OR (${t.mode} <> 'forms' AND ${t.sceneId} IS NOT NULL)`), check("visual_repair_jobs_cost_microusd_check", sql`${t.costMicrousd} IS NULL OR ${t.costMicrousd} >= 0`), unique("visual_repair_version_unique").on(t.sceneId, t.version),
  uniqueIndex("visual_repair_active_unique").on(t.sceneId).where(sql`${t.status} IN ('queued','rendering','verifying')`)]);

export const visualMediaVersions = pgTable("visual_media_versions", {
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id), sceneId: text("scene_id").notNull().references(() => visualScenes.id),
  jobId: text("job_id").references(() => visualRepairJobs.id), version: integer("version").notNull(),
  plan: jsonb("plan").notNull().$type<import("@influence/engine/visual-scene-plan").VisualScenePlan>(),
  imageArtifactId: text("image_artifact_id").notNull().references(() => visualArtifacts.id),
  annotatedArtifactId: text("annotated_artifact_id").notNull().references(() => visualArtifacts.id),
  localization: jsonb("localization").notNull().$type<import("@influence/engine/visual-localization").VisualLocalization>(),
  shots: jsonb("shots").$type<import("@influence/engine/visual-mode").VisualShotPresentation<import("@influence/engine/visual-mode").StoredVisualShot>>(),
  verificationVersion: text("verification_version").notNull(), createdAt: text("created_at").notNull(),
}, (t) => [unique("visual_media_version_unique").on(t.sceneId, t.version)]);

export const visualMediaPublications = pgTable("visual_media_publications", {
  audience: text("audience").notNull().default("public").$type<"public" | "private">(),
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id), sceneId: text("scene_id").notNull().references(() => visualScenes.id),
  versionId: text("version_id").notNull().references(() => visualMediaVersions.id), revision: integer("revision").notNull(),
  operatorId: text("operator_id").notNull(), createdAt: text("created_at").notNull(),
}, (t) => [unique("visual_media_publication_unique").on(t.sceneId, t.revision), check("visual_media_publication_audience_check", sql`${t.audience} IN ('public', 'private')`)]);

export const visualMediaRequests = pgTable("visual_media_requests", {
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id),
  operatorId: text("operator_id").notNull(), requestId: text("request_id").notNull(), inputHash: text("input_hash").notNull(),
  sceneId: text("scene_id"),
  action: text("action"),
  // Historical metadata from the storage cutover. Fresh regeneration does not consult it.
  acknowledgedAttemptIds: jsonb("acknowledged_attempt_ids").notNull().default(sql`'[]'::jsonb`).$type<string[]>(),
  input: payloadColumn("input_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  receipt: jsonb("receipt").notNull().$type<{ accepted: boolean; code: string; message: string; jobId?: string; versionId?: string; version?: number; publicationId?: string }>(),
  createdAt: text("created_at").notNull(),
}, (t) => [
  ...payloadChecks("visual_media_requests", { input: [t.input, "json-gzip"] }),unique("visual_media_request_unique").on(t.gameId,t.operatorId,t.requestId)]);

/** Durable character text operations. Retried reads never initiate another provider call. */
export const accountTextOperations = pgTable("account_text_operations", {
  id: text("id").primaryKey(), userId: text("user_id").notNull().references(() => users.id),
  requestKey: text("request_key").notNull(), inputHash: text("input_hash").notNull(),
  kind: text("kind").notNull(), model: text("model").notNull(),
  state: text("state").notNull().default("reserved").$type<"reserved" | "dispatched" | "succeeded" | "failed" | "uncertain">(),
  failedBeforeDispatch: boolean("failed_before_dispatch").notNull().default(false),
  result: payloadColumn("result_object", "json-gzip").$type<StoredPayload<unknown>>(), promptTokens: integer("prompt_tokens"), completionTokens: integer("completion_tokens"),
  estimatedCostMicrousd: bigint("estimated_cost_microusd", { mode: "number" }), pricingSource: text("pricing_source"),
  providerRequestId: text("provider_request_id"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true, mode: "string" }),
}, table => [
  ...payloadChecks("account_text_operations", { result: [table.result, "json-gzip"] }),
  unique("account_text_operations_user_key").on(table.userId, table.requestKey),
  index("account_text_operations_created_at_idx").on(table.createdAt),
  index("account_text_operations_user_created_idx").on(table.userId, table.createdAt),
]);

export interface InferencePolicy {
 text: number; image: number; renewal: "none" | "monthly";
 textBurst: number; imageDaily: number; textConcurrency: number; imageConcurrency: number;
}
export const inferencePlans = pgTable("inference_plans", {
 id: text("id").primaryKey(), name: text("name").notNull(), policy: jsonb("policy").notNull().$type<InferencePolicy>(), version: integer("version").notNull().default(1),
});
export const inferenceAccounts = pgTable("inference_accounts", {
 userId: text("user_id").primaryKey().references(() => users.id), planId: text("plan_id").notNull().default("free").references(() => inferencePlans.id),
 anchor: timestamp("anchor", {withTimezone:true,mode:"string"}).notNull().defaultNow(),
 periodStart: timestamp("period_start", {withTimezone:true,mode:"string"}).notNull().defaultNow(),
 textBalance: integer("text_balance").notNull().default(100), imageBalance: integer("image_balance").notNull().default(25),
 textGrant: integer("text_grant").notNull().default(0), imageGrant: integer("image_grant").notNull().default(0),
 overrides: jsonb("overrides").notNull().default({}).$type<Partial<InferencePolicy>>(), paused: boolean("paused").notNull().default(false),
 imageExempt: boolean("image_exempt"), version: integer("version").notNull().default(1),
});
export const inferenceReservations = pgTable("inference_reservations", {
 id:text("id").primaryKey(),userId:text("user_id").notNull().references(() => users.id), category:text("category").notNull().$type<"text"|"image">(),
 inputHash:text("input_hash").notNull(),state:text("state").notNull().$type<"reserved"|"dispatched"|"succeeded"|"failed"|"uncertain">(),
 bucket:text("bucket").notNull().$type<"balance"|"grant"|"exempt">(), periodStart:timestamp("period_start",{withTimezone:true,mode:"string"}).notNull(),
 createdAt:timestamp("created_at",{withTimezone:true,mode:"string"}).notNull().defaultNow(),finishedAt:timestamp("finished_at",{withTimezone:true,mode:"string"}),
 executionLeaseUntil:timestamp("execution_lease_until",{withTimezone:true,mode:"string"}),
 executionReleasedAt:timestamp("execution_released_at",{withTimezone:true,mode:"string"}),
 executionReleaseReason:text("execution_release_reason").$type<"completed"|"failed"|"cancelled"|"interrupted">(),
 visualOperationId:text("visual_operation_id").references(() => visualRenderOperations.id),
 avatarRequestId:text("avatar_request_id").references(() => avatarGenerationRequests.id),
},table=>[index("inference_reservations_owner_category_state").on(table.userId,table.category,table.state)]);
export const inferenceActions = pgTable("inference_actions", {
 id:text("id").primaryKey(),actorId:text("actor_id").references(() => users.id),userId:text("user_id").references(() => users.id),
 requestHash:text("request_hash").notNull(),reason:text("reason").notNull(),command:jsonb("command").notNull().$type<Record<string,unknown>>(),
 result:jsonb("result").notNull().$type<Record<string,unknown>>(),createdAt:timestamp("created_at",{withTimezone:true,mode:"string"}).notNull().defaultNow(),
});

/** The Anonymous pool is separate from human accounts and never admits images. */
export const anonymousTextOperations = pgTable("anonymous_text_operations", {
  id: text("id").primaryKey(), visitorHash: text("visitor_hash").notNull(),
  providerSafetyId: text("provider_safety_id"),
  requestKey: text("request_key").notNull(), inputHash: text("input_hash").notNull(),
  model: text("model").notNull(),
  state: text("state").notNull().$type<"dispatched" | "succeeded" | "failed" | "uncertain">(),
  result: payloadColumn("result_object", "json-gzip").$type<StoredPayload<unknown>>(), promptTokens: integer("prompt_tokens"), completionTokens: integer("completion_tokens"),
  estimatedCostMicrousd: bigint("estimated_cost_microusd", { mode: "number" }), pricingSource: text("pricing_source"),
  providerRequestId: text("provider_request_id"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true, mode: "string" }),
}, table => [
  ...payloadChecks("anonymous_text_operations", { result: [table.result, "json-gzip"] }),
  unique("anonymous_text_operations_visitor_key").on(table.visitorHash, table.requestKey),
  index("anonymous_text_operations_created_at_idx").on(table.createdAt),
]);

// Editorial images are independent of gameplay visuals and canonical events.
export const gameAssets = pgTable("game_assets", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => games.id),
  label: text("label").notNull(),
  /** Presentation classification only; it never adds an asset access restriction. */
  visibility: text("visibility").notNull().$type<"public" | "spoiler">(),
  altText: text("alt_text").notNull(),
  sourceWorkflow: text("source_workflow"),
  sourceRunId: text("source_run_id"),
  objectKey: text("object_key").notNull().unique(),
  sha256: text("sha256").notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  byteLength: integer("byte_length").notNull(),
  revision: integer("revision").notNull().default(1),
  createdById: text("created_by_id").notNull().references(() => users.id),
  updatedById: text("updated_by_id").notNull().references(() => users.id),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  deletedAt: text("deleted_at"),
}, (t) => [
  index("game_assets_list_idx").on(t.gameId, t.id),
  uniqueIndex("game_assets_live_banner_unique").on(t.gameId).where(sql`${t.label} = 'banner' AND ${t.deletedAt} IS NULL`),
  check("game_assets_bounds_check", sql`${t.revision} > 0 AND ${t.width} BETWEEN 1 AND 4096 AND ${t.height} BETWEEN 1 AND 4096 AND ${t.byteLength} BETWEEN 1 AND 10485760`),
  check("game_assets_visibility_check", sql`${t.visibility} IN ('public', 'spoiler')`),
  check("game_assets_label_check", sql`${t.label} ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(${t.label}) <= 64`),
  check("game_assets_alt_check", sql`length(${t.altText}) BETWEEN 1 AND 500`),
]);

export const gameAssetOperations = pgTable("game_asset_operations", {
  id: text("id").primaryKey(),
  actorId: text("actor_id").notNull().references(() => users.id),
  requestId: text("request_id").notNull(),
  gameId: text("game_id").notNull().references(() => games.id),
  assetId: text("asset_id").notNull(),
  kind: text("kind").notNull().$type<"upload" | "update" | "replace" | "delete">(),
  fingerprint: text("fingerprint").notNull(),
  state: text("state").notNull().$type<"pending" | "applied" | "failed" | "cancelled">(),
  claimId: text("claim_id").notNull(),
  claimUntil: text("claim_until").notNull(),
  candidateKey: text("candidate_key"),
  retiredKey: text("retired_key"),
  cleanupPending: boolean("cleanup_pending").notNull().default(false),
  result: jsonb("result").$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [
  uniqueIndex("game_asset_operations_request_unique").on(t.actorId, t.requestId),
  index("game_asset_operations_game_idx").on(t.gameId),
  check("game_asset_operations_state_check", sql`${t.state} IN ('pending', 'applied', 'failed', 'cancelled')`),
  check("game_asset_operations_kind_check", sql`${t.kind} IN ('upload', 'update', 'replace', 'delete')`),
  check("game_asset_operations_request_check", sql`length(${t.requestId}) BETWEEN 1 AND 200`),
]);

export { werewolfEvents, werewolfTurns, werewolfLobbySeats } from "./werewolf-schema.js";
// Role authority belongs to an Influence account, independently of credentials.
export const userRoles = pgTable("user_roles", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
  roleId: text("role_id").notNull().references(() => roles.id, { onDelete: "cascade" }),
  grantedBy: text("granted_by"), // Account ID for new grants; legacy attribution preserved.
  grantedAt: text("granted_at").notNull().default(sql`now()::text`),
}, (table) => [primaryKey({ columns: [table.userId, table.roleId] })]);

/** Existing scheduler identities are operational principals, not human RBAC. */
export const servicePrincipals = pgTable("service_principals", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "restrict" }),
  purpose: text("purpose").notNull().default("free_queue"),
  enabled: boolean("enabled").notNull().default(true),
}, table => [check("service_principals_purpose_check", sql`${table.purpose} IN ('free_queue', 'championship')`)]);


// A wake is delivery bookkeeping only; game_postgame_media owns every render job.
export const postgameMediaWakeOutbox = pgTable("postgame_media_wake_outbox", {
  id: text("id").primaryKey().default(sql`gen_random_uuid()::text`),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  deliveredAt: text("delivered_at"),
}, table => [index("postgame_media_wake_pending_idx").on(table.createdAt).where(sql`${table.deliveredAt} IS NULL`)]);

export const postgameMediaRenderRelease = pgTable("postgame_media_render_release", {
  id: integer("id").primaryKey(),
  generation: text("generation"),
  workerDigest: text("worker_digest"),
  mode: text("mode").$type<"local" | "remote">().notNull().default("local"),
  draining: boolean("draining").notNull().default(false),
}, table => [check("postgame_media_render_release_singleton", sql`${table.id} = 1`)]);

export const postgameMediaRenderGenerations = pgTable("postgame_media_render_generations", {
  generation: text("generation").primaryKey(),
  workerDigest: text("worker_digest").notNull(),
});
/** Bounded automatic editorial jobs. Public reads expose only the publication. */
export const houseCutJobs = pgTable("house_cut_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  audience: text("audience").$type<"public" | "mystery" | "omniscient">().notNull(),
  status: text("status").$type<"queued" | "running" | "ready" | "failed">().notNull().default("queued"),
  source: payloadColumn("source_object", "json-gzip").$type<StoredPayload<import("@influence/engine/house-cuts/source").CutSource>>(),
  journal: payloadColumn("journal_object", "json-gzip").$type<StoredPayload<import("@influence/engine/house-cuts/trial").CutTrialJournal>>(),
  publication: payloadColumn("publication_object", "json-gzip").$type<StoredPayload<import("@influence/engine/house-cuts/publication").HouseCutsPublication>>(),
  leaseToken: uuid("lease_token"), leaseUntil: timestamp("lease_until", { withTimezone: true }),
  failure: text("failure"),
  requestedBy: text("requested_by"),
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...payloadChecks("house_cut_jobs", { source: [t.source, "json-gzip"], journal: [t.journal, "json-gzip"], publication: [t.publication, "json-gzip"] }),unique("house_cut_game_audience").on(t.gameId, t.audience),
  check("house_cut_audience", sql`${t.audience} IN ('public','mystery','omniscient')`),
  check("house_cut_status", sql`${t.status} IN ('queued','running','ready','failed')`),
  check("house_cut_jobs_cost_microusd_check", sql`${t.costMicrousd} IS NULL OR ${t.costMicrousd} >= 0`)]);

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
  geminiDeliveryMode: text("gemini_delivery_mode").notNull().default("flex").$type<import("../services/audio-provider.js").GeminiAudioDeliveryMode>(),
  geminiBatchState: jsonb("gemini_batch_state").$type<import("../services/audio-gemini-batch.js").GeminiAudioBatchState | null>(),
  status: text("status").notNull().default("queued").$type<"queued" | "running" | "failed" | "ready">(),
  active: boolean("active").notNull().default(false),
  predecessorId: uuid("predecessor_id").references(():AnyPgColumn => gameAudioTracks.id),
  budgetUsd: doublePrecision("budget_usd").notNull(),
  reservedCharacters: integer("reserved_characters").notNull().default(0),
  voices: payloadColumn("voices_object", "json-gzip").notNull().$type<StoredPayload<Record<string, import("@influence/engine/voice-catalog").VoiceAssignment>>>(),
  manifest: payloadColumn("manifest_object", "json-gzip").$type<StoredPayload<import("../services/audio-source.js").AudioSourceManifest>>(),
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
  document: payloadColumn("document_object", "json-gzip").notNull().$type<StoredPayload<import("../services/retrospective-retakes.js").RetrospectiveRetakeDocument>>(),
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
  recipe: payloadColumn("recipe_object", "json-gzip").notNull().$type<StoredPayload<import("../services/audio-source.js").AudioClipRecipe>>(),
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
  recipe: payloadColumn("recipe_object", "json-gzip").$type<StoredPayload<import("../services/audio-source.js").AudioClipRecipe & { direction?: import("@influence/engine/audio-delivery").NormalizedAudioClipDirection }>>(),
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

/** Competition membership is independent of games.seasonId and its rating semantics. */
export const championshipEvents = pgTable("championship_events", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  sourceSeasonId: text("source_season_id").notNull().references(() => seasons.id),
  status: text("status").notNull().default("draft").$type<"draft" | "preparing" | "locked" | "running" | "paused" | "final">(),
  published: boolean("published").notNull().default(false),
  policies: jsonb("policies").notNull().$type<import("@influence/engine/championship").ChampionshipPolicies>(),
  startDate: text("start_date"),
  execution: payloadColumn("execution_object", "json-gzip").$type<StoredPayload<import("../services/championship-execution-config.js").ChampionshipExecutionConfig>>(),
  qualification: payloadColumn("qualification_object", "json-gzip").$type<StoredPayload<import("@influence/engine/championship").Qualification[]>>(),
  roleSchedule: payloadColumn("role_schedule_object", "json-gzip").$type<StoredPayload<import("@influence/engine/championship").PrivateRoleSchedule>>(),
  createdById: text("created_by_id").notNull().references(() => users.id),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  lockedAt: text("locked_at"),
  lockRequestedById: text("lock_requested_by_id").references(() => users.id),
  lockRequestId: text("lock_request_id"),
}, table => [
  check("championship_events_status", sql`${table.status} IN ('draft','preparing','locked','running','paused','final')`),
  ...payloadChecks("championship_events", { execution: [table.execution, "json-gzip"], qualification: [table.qualification, "json-gzip"], roleSchedule: [table.roleSchedule, "json-gzip"] }),
]);
/** Championship-only revision preparation: source profiles remain untouched. */
export const championshipArtwork = pgTable("championship_artwork", {
  id: text("id").primaryKey(),
  eventId: text("event_id").notNull().references(() => championshipEvents.id),
  agentId: text("agent_id").notNull().references(() => agentProfiles.id),
  ownerId: text("owner_id").notNull().references(() => users.id),
  qualificationRank: integer("qualification_rank").notNull(),
  seasonPoints: integer("season_points").notNull(),
  selected: boolean("selected").notNull().default(true),
  status: text("status").notNull().default("queued").$type<"queued" | "processing" | "ready" | "retry">(),
  input: payloadColumn("input_object", "json-gzip").notNull().$type<StoredPayload<import("../services/championships.js").FrozenCompetitionBuild>>(),
  avatar: payloadColumn("avatar_object", "binary").$type<StoredPayload<Buffer>>(),
  body: payloadColumn("body_object", "binary").$type<StoredPayload<Buffer>>(),
  avatarUrl: text("avatar_url"), bodyUrl: text("body_url"),
  leaseId: text("lease_id"), leaseUntil: text("lease_until"), nextAttemptAt: text("next_attempt_at"),
  lastError: text("last_error"),
}, table => [unique("championship_artwork_agent").on(table.eventId, table.agentId),
  check("championship_artwork_status", sql`${table.status} IN ('queued','processing','ready','retry')`),
  ...payloadChecks("championship_artwork", { input: [table.input, "json-gzip"], avatar: [table.avatar, "binary"], body: [table.body, "binary"] }),
]);

export const championshipEntries = pgTable("championship_entries", {
  id: text("id").primaryKey(),
  eventId: text("event_id").notNull().references(() => championshipEvents.id),
  agentId: text("agent_id").notNull().references(() => agentProfiles.id),
  ownerId: text("owner_id").notNull().references(() => users.id),
  name: text("name").notNull(),
  qualificationRank: integer("qualification_rank").notNull(),
  seasonPoints: integer("season_points").notNull(),
  sourceRevisionId: text("source_revision_id").references(() => agentRevisions.id),
  build: payloadColumn("build_object", "json-gzip").notNull().$type<StoredPayload<import("../services/championships.js").FrozenCompetitionBuild>>(),
}, table => [
  unique("championship_entry_agent").on(table.eventId, table.agentId),
  unique("championship_entry_rank").on(table.eventId, table.qualificationRank),
  // Deliberately no event/owner uniqueness: several agents from one owner qualify.
  check("championship_entry_rank_positive", sql`${table.qualificationRank} > 0`),
  ...payloadChecks("championship_entries", { build: [table.build, "json-gzip"] }),
]);
export const championshipMatches = pgTable("championship_matches", {
  id: text("id").primaryKey(),
  eventId: text("event_id").notNull().references(() => championshipEvents.id),
  ordinal: integer("ordinal").notNull(),
  resultRevision: integer("result_revision").notNull().default(0),
  gameKind: text("game_kind").notNull().$type<"werewolf" | "influence">(),
  scheduledAt: text("scheduled_at").notNull(),
  gameId: text("game_id").references(() => games.id),
  status: text("status").notNull().default("scheduled").$type<"scheduled" | "running" | "settling" | "completed" | "void">(),
}, table => [
  unique("championship_match_ordinal").on(table.eventId, table.ordinal),
  unique("championship_match_game").on(table.gameId),
  check("championship_match_format", sql`(${table.ordinal} BETWEEN 1 AND 16 AND ${table.gameKind} = 'werewolf') OR (${table.ordinal} = 17 AND ${table.gameKind} = 'influence')`),
  check("championship_match_status", sql`${table.status} IN ('scheduled','running','settling','completed','void')`),
]);
export const awardDefinitions = pgTable("award_definitions", {
  code: text("code").primaryKey(),
  title: text("title").notNull(),
  recipientType: text("recipient_type").notNull().$type<"agent" | "account">(),
  theme: text("theme").notNull().default("season-0"),
  version: integer("version").notNull().default(1),
}, table => [check("award_definition_recipient", sql`${table.recipientType} IN ('agent','account')`)]);
export const awardGrants = pgTable("award_grants", {
  id: text("id").primaryKey(),
  definitionCode: text("definition_code").notNull().references(() => awardDefinitions.code),
  agentId: text("agent_id").references(() => agentProfiles.id),
  accountId: text("account_id").references(() => users.id),
  // Non-null discriminator avoids PostgreSQL NULL uniqueness semantics.
  recipientKey: text("recipient_key").notNull(),
  sourceKey: text("source_key").notNull(),
  sourceSeasonId: text("source_season_id").references(() => seasons.id),
  sourceEventId: text("source_event_id").references(() => championshipEvents.id),
  evidence: payloadColumn("evidence_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  grantedById: text("granted_by_id").notNull().references(() => users.id),
  reason: text("reason").notNull(),
  grantedAt: text("granted_at").notNull().default(sql`now()::text`),
  revokedAt: text("revoked_at"),
  allocationId: text("allocation_id").references(() => championshipAwardAllocations.id),
  replacedById: text("replaced_by_id").references((): AnyPgColumn => awardGrants.id),
}, table => [
  unique("award_grant_achievement").on(table.definitionCode, table.recipientKey, table.sourceKey),
  check("award_grant_recipient", sql`(${table.agentId} IS NOT NULL AND ${table.accountId} IS NULL AND ${table.recipientKey} = 'agent:' || ${table.agentId}) OR (${table.accountId} IS NOT NULL AND ${table.agentId} IS NULL AND ${table.recipientKey} = 'account:' || ${table.accountId})`),
  ...payloadChecks("award_grants", { evidence: [table.evidence, "json-gzip"] }),
]);
export const competitionAudit = pgTable("competition_audit", {
  id: text("id").primaryKey(),
  eventId: text("event_id").references(() => championshipEvents.id),
  grantId: text("grant_id").references(() => awardGrants.id),
  actorId: text("actor_id").notNull().references(() => users.id),
  action: text("action").notNull(),
  reason: text("reason").notNull(),
  requestId: text("request_id").notNull(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, table => [unique("competition_audit_request").on(table.actorId, table.requestId)]);

export const seasonFinalizations = pgTable("season_finalizations", {
  seasonId: text("season_id").primaryKey().references(() => seasons.id),
  snapshot: payloadColumn("snapshot_object", "json-gzip").notNull().$type<StoredPayload<import("../services/season-finalization-snapshot.js").SeasonFinalizationSnapshot>>(),
}, table => [...payloadChecks("season_finalizations", { snapshot: [table.snapshot, "json-gzip"] })]);

/** Every accepted attempt remains bound to its frozen competition roster. */
export const championshipMatchAttempts = pgTable("championship_match_attempts", {
  gameId: text("game_id").primaryKey().references(() => games.id),
  matchId: text("match_id").notNull().references(() => championshipMatches.id),
  seatPrefix: text("seat_prefix").notNull(),
}, table => [index("championship_attempt_match").on(table.matchId)]);

export const championshipResults = pgTable("championship_results", {
  matchId: text("match_id").notNull().references(() => championshipMatches.id),
  revision: integer("revision").notNull().default(0),
  gameId: text("game_id").notNull().references(() => games.id),
  entryId: text("entry_id").notNull().references(() => championshipEntries.id),
  outcome: text("outcome").notNull().$type<"win" | "loss" | "draw">(),
  points: doublePrecision("points").notNull(),
  policyVersion: text("policy_version").notNull(),
  canonicalSequence: integer("canonical_sequence"),
}, table => [primaryKey({ columns: [table.matchId, table.entryId, table.revision] }), check("championship_result_outcome", sql`${table.outcome} IN ('win','loss','draw')`), check("championship_result_points", sql`${table.points} >= 0 AND ${table.points} <= 2147483647 AND ${table.points} * 2 = floor(${table.points} * 2)`)]);

export const championshipAwardAllocations = pgTable("championship_award_allocations", {
  id: text("id").primaryKey(),
  eventId: text("event_id").notNull().references(() => championshipEvents.id),
  phase: text("phase").notNull(),
  generation: integer("generation").notNull().default(0),
  supersededAt: text("superseded_at"),
  grants: payloadColumn("grants_object", "json-gzip").notNull().$type<StoredPayload<import("../services/championship-awards.js").PlannedAward[]>>(),
  deliveredAt: text("delivered_at"),
}, table => [unique("championship_awards_phase").on(table.eventId, table.phase, table.generation), ...payloadChecks("championship_award_allocations", { grants: [table.grants, "json-gzip"] })]);

/** One immutable replacement per failed attempt; launch delivery may be retried independently. */
export const gameRetries = pgTable("game_retries", {
  originalGameId: text("original_game_id").primaryKey().references(() => games.id),
  replacementGameId: text("replacement_game_id").notNull().unique().references(() => games.id),
  actorId: text("actor_id").notNull().references(() => users.id),
  createdAt: text("created_at").notNull(),
});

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

export const voiceSamples = pgTable("voice_samples", {
  id: text("id").primaryKey(),
  audio: payloadColumn("audio_object", "binary").$type<StoredPayload<Buffer>>(),
  evidence: payloadColumn("evidence_object", "json-gzip").$type<StoredPayload<Record<string, unknown>>>(),
  status: text("status").notNull().default("pending"),
}, table => [...payloadChecks("voice_samples", { audio: [table.audio, "binary"], evidence: [table.evidence, "json-gzip"] })]);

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

export type DiaryHighlightPublicationSource = "producer" | "house_backfill";

export interface PublishedDiaryHighlightEntry {
  highlightId: string;
  questionTranscriptId: number;
  answerTranscriptId: number;
  playerId: string;
  round: number;
  precedingPhase: Phase;
  exchangeIndex: number;
  isJuror?: boolean;
}

export const gameDiaryHighlightPublications = pgTable("game_diary_highlight_publications", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
  source: text("source").notNull().$type<DiaryHighlightPublicationSource>(),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  entries: jsonb("entries").$type<PublishedDiaryHighlightEntry[]>().notNull().default(sql`'[]'::jsonb`),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_diary_highlight_publications_game_revision_unique").on(table.gameId, table.revision),
  index("game_diary_highlight_publications_game_created_idx").on(table.gameId, table.createdAt),
  check("game_diary_highlight_publications_revision_positive_check", sql`${table.revision} > 0`),
  check("game_diary_highlight_publications_source_check", sql`${table.source} IN ('producer', 'house_backfill')`),
]);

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

export const creditAccounts = pgTable("credit_accounts", {
  userId: text("user_id").primaryKey(),
  tier: text("tier").notNull().default("free").$type<import("@influence/engine/credit-metering").CreditTier>(),
  billingMode: text("billing_mode").notNull().default("credit_enforced").$type<import("@influence/engine/credit-metering").CreditBillingMode>(),
  purchasedMillicredits: bigint("purchased_millicredits", { mode: "number" }).notNull().default(0),
  grantMillicredits: bigint("grant_millicredits", { mode: "number" }).notNull().default(0),
  heldMillicredits: bigint("held_millicredits", { mode: "number" }).notNull().default(0),
  monthlyAllowanceMillicredits: bigint("monthly_allowance_millicredits", { mode: "number" }).notNull().default(0),
  periodStart: timestamp("period_start", { withTimezone: true }).notNull().defaultNow(),
  stripeCustomerId: text("stripe_customer_id"),
  paused: boolean("paused").notNull().default(false),
  protectedExpiredGrantMillicredits: bigint("protected_expired_grant_millicredits", { mode: "number" }).notNull().default(0),
  protectedExpiredGrantCutoffAt: timestamp("protected_expired_grant_cutoff_at", { withTimezone: true }),
  version: integer("version").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check("credit_accounts_tier_check", sql`${table.tier} IN ('free', 'pro_viewer', 'producer')`),
  check("credit_accounts_billing_mode_check", sql`${table.billingMode} IN ('credit_enforced', 'admin_metered', 'exempt')`),
  check("credit_accounts_purchased_check", sql`${table.purchasedMillicredits} >= 0`),
  check("credit_accounts_grant_check", sql`${table.grantMillicredits} >= 0`),
  check("credit_accounts_held_check", sql`${table.heldMillicredits} >= 0`),
  check("credit_accounts_monthly_allowance_check", sql`${table.monthlyAllowanceMillicredits} >= 0`),
  check("credit_accounts_version_check", sql`${table.version} >= 0`),
]);

export const creditHolds = pgTable("credit_holds", {
  id: uuid("id").primaryKey().defaultRandom(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  userId: text("user_id").notNull(),
  studioSessionId: uuid("studio_session_id"),
  gameId: text("game_id").references(() => games.id, { onDelete: "set null" }),
  operationKind: text("operation_kind").notNull().$type<import("@influence/engine/credit-metering").CreditOperationKind>(),
  targetId: text("target_id").notNull(),
  heldMillicredits: bigint("held_millicredits", { mode: "number" }).notNull(),
  state: text("state").notNull().$type<import("@influence/engine/credit-metering").CreditHoldState>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  settledAt: timestamp("settled_at", { withTimezone: true }),
}, (table) => [
  index("credit_holds_user_session_state_idx").on(table.userId, table.studioSessionId, table.state),
  index("credit_holds_operation_target_idx").on(table.operationKind, table.targetId),
  check(
    "credit_holds_operation_kind_check",
    sql`${table.operationKind} IN ('visual_scene', 'audio_track', 'audio_clip_retake', 'render_export', 'render_trailer', 'house_cut', 'episode_name', 'studio_copilot')`,
  ),
  check("credit_holds_held_millicredits_check", sql`${table.heldMillicredits} >= 0`),
  check("credit_holds_state_check", sql`${table.state} IN ('held', 'captured', 'released', 'uncertain')`),
]);

export const creditLedgerEntries = pgTable("credit_ledger_entries", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id").notNull(),
  studioSessionId: uuid("studio_session_id"),
  holdId: uuid("hold_id").references(() => creditHolds.id, { onDelete: "restrict" }),
  gameId: text("game_id"),
  operationKind: text("operation_kind").notNull().$type<import("@influence/engine/credit-metering").CreditLedgerOperationKind>(),
  targetId: text("target_id").notNull(),
  entryType: text("entry_type").notNull().$type<import("@influence/engine/credit-metering").CreditLedgerEntryType>(),
  providerCostMicrousd: bigint("provider_cost_microusd", { mode: "number" }),
  billedMillicredits: bigint("billed_millicredits", { mode: "number" }).notNull(),
  unpriced: boolean("unpriced").notNull().default(false),
  pricingSource: text("pricing_source").notNull(),
  idempotencyKey: text("idempotency_key"),
  description: text("description"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  monthlyDeltaMillicredits: bigint("monthly_delta_millicredits", { mode: "number" }),
  purchasedDeltaMillicredits: bigint("purchased_delta_millicredits", { mode: "number" }),
  grantBalanceAfterMillicredits: bigint("grant_balance_after_millicredits", { mode: "number" }),
  purchasedBalanceAfterMillicredits: bigint("purchased_balance_after_millicredits", { mode: "number" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("credit_ledger_entries_user_session_created_idx").on(table.userId, table.studioSessionId, table.createdAt),
  index("credit_ledger_entries_user_created_idx").on(table.userId, table.createdAt),
  index("credit_ledger_entries_operation_target_idx").on(table.operationKind, table.targetId),
  uniqueIndex("credit_ledger_entries_hold_settlement_unique")
    .on(table.holdId)
    .where(sql`${table.holdId} IS NOT NULL AND ${table.entryType} IN ('debit', 'admin_telemetry')`),
  uniqueIndex("credit_ledger_entries_idempotency_key_unique")
    .on(table.idempotencyKey)
    .where(sql`${table.idempotencyKey} IS NOT NULL`),
  check(
    "credit_ledger_entries_operation_kind_check",
    sql`${table.operationKind} IN ('visual_scene', 'audio_track', 'audio_clip_retake', 'render_export', 'render_trailer', 'house_cut', 'episode_name', 'studio_copilot', 'subscription_grant', 'credit_pack', 'subscription_expiration', 'frontier_seat', 'custom_game_host', 'owner_learning_review', 'early_exit_rebate', 'admin_grant')`,
  ),
  check(
    "credit_ledger_entries_entry_type_check",
    sql`${table.entryType} IN ('purchase', 'grant', 'debit', 'refund', 'adjustment', 'admin_telemetry')`,
  ),
  check("credit_ledger_entries_provider_cost_check", sql`${table.providerCostMicrousd} IS NULL OR ${table.providerCostMicrousd} >= 0`),
]);

export const userWatchProgress = pgTable("user_watch_progress", {
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  gameKind: text("game_kind").notNull().$type<"influence" | "werewolf">(),
  cueKey: text("cue_key"),
  elapsedMs: integer("elapsed_ms").notNull().default(0),
  canonicalSequence: integer("canonical_sequence"),
  cursor: integer("cursor"),
  audience: text("audience").$type<"mystery" | "omniscient" | null>(),
  progressRatio: doublePrecision("progress_ratio").notNull().default(0),
  completed: boolean("completed").notNull().default(false),
  followingLive: boolean("following_live").notNull().default(false),
  updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  primaryKey({ name: "user_watch_progress_pkey", columns: [table.userId, table.gameId] }),
  index("user_watch_progress_user_updated_idx").on(table.userId, table.updatedAtMs),
  check("user_watch_progress_game_kind_check", sql`${table.gameKind} IN ('influence', 'werewolf')`),
  check("user_watch_progress_audience_check", sql`${table.audience} IS NULL OR ${table.audience} IN ('mystery', 'omniscient')`),
  check("user_watch_progress_ratio_check", sql`${table.progressRatio} >= 0 AND ${table.progressRatio} <= 1`),
  check("user_watch_progress_elapsed_check", sql`${table.elapsedMs} >= 0`),
]);

export const gameWatchStats = pgTable("game_watch_stats", {
  gameId: text("game_id")
    .primaryKey()
    .references(() => games.id, { onDelete: "cascade" }),
  viewCount: integer("view_count").notNull().default(0),
  upReactionCount: integer("up_reaction_count").notNull().default(0),
  downReactionCount: integer("down_reaction_count").notNull().default(0),
  statsVersion: bigint("stats_version", { mode: "number" }).notNull().default(0),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_watch_stats_view_count_idx").on(table.viewCount),
  check(
    "game_watch_stats_counts_nonnegative_check",
    sql`${table.viewCount} >= 0 AND ${table.upReactionCount} >= 0 AND ${table.downReactionCount} >= 0 AND ${table.statsVersion} >= 0`,
  ),
]);

export const gameWatchViewDedupes = pgTable("game_watch_view_dedupes", {
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  dedupeKey: text("dedupe_key").notNull(),
  expiresAt: text("expires_at").notNull(),
}, (table) => [
  primaryKey({ name: "game_watch_view_dedupes_pkey", columns: [table.gameId, table.dedupeKey] }),
  index("game_watch_view_dedupes_expires_idx").on(table.expiresAt),
]);

export const watchMomentReactions = pgTable("watch_moment_reactions", {
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  cueHash: text("cue_hash").notNull(),
  viewerKeyHash: text("viewer_key_hash").notNull(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  gameKind: text("game_kind").notNull().$type<"influence" | "werewolf">(),
  cueKey: text("cue_key").notNull(),
  previousCueKey: text("previous_cue_key"),
  sentiment: text("sentiment").notNull().$type<"up" | "down">(),
  tapCount: integer("tap_count").notNull().default(1),
  elapsedMs: integer("elapsed_ms").notNull().default(0),
  cueDurationMs: integer("cue_duration_ms"),
  boundaryDistanceMs: integer("boundary_distance_ms"),
  activePart: text("active_part").notNull().$type<"opening" | "thinking" | "speech" | "scene">().default("scene"),
  audience: text("audience").$type<"mystery" | "omniscient" | null>(),
  playbackMode: text("playback_mode").notNull().$type<"live" | "replay">().default("replay"),
  firstReactedAtMs: bigint("first_reacted_at_ms", { mode: "number" }).notNull(),
  updatedAtMs: bigint("updated_at_ms", { mode: "number" }).notNull(),
  cloudVersion: integer("cloud_version").notNull().default(0),
  clientSessionsJson: text("client_sessions_json"),
}, (table) => [
  primaryKey({ name: "watch_moment_reactions_pkey", columns: [table.gameId, table.cueHash, table.viewerKeyHash] }),
  index("watch_moment_reactions_game_cue_idx").on(table.gameId, table.cueKey),
  index("watch_moment_reactions_user_idx")
    .on(table.userId)
    .where(sql`${table.userId} IS NOT NULL`),
  check("watch_moment_reactions_game_kind_check", sql`${table.gameKind} IN ('influence', 'werewolf')`),
  check("watch_moment_reactions_sentiment_check", sql`${table.sentiment} IN ('up', 'down')`),
  check("watch_moment_reactions_tap_count_check", sql`${table.tapCount} >= 1 AND ${table.tapCount} <= 10`),
  check("watch_moment_reactions_active_part_check", sql`${table.activePart} IN ('opening', 'thinking', 'speech', 'scene')`),
  check("watch_moment_reactions_audience_check", sql`${table.audience} IS NULL OR ${table.audience} IN ('mystery', 'omniscient')`),
  check("watch_moment_reactions_playback_mode_check", sql`${table.playbackMode} IN ('live', 'replay')`),
  check("watch_moment_reactions_cloud_version_check", sql`${table.cloudVersion} >= 0`),
]);

export * from "./puzzler-schema";
export * from "./puzzler-package-jobs";
export * from "./billing-schema";
export * from "./agent-memory-schema";
