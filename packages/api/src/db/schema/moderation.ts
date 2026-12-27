import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  uuid,
  index,
  integer,
  boolean,
  uniqueIndex,
  check,
  timestamp,
  jsonb,
  primaryKey,
} from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";
import { agentProfiles, agentContentRevisions, agentContentAssets } from "./agents.js";
import { userAnalyticsPreferences } from "./attribution.js";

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
  result: payloadColumn("result_object", "json-gzip").$type<StoredPayload<import("../../services/agent-screening-policy.js").ScreeningRecommendation>>(),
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
