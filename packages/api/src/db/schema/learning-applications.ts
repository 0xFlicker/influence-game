import { sql } from "drizzle-orm";
import { pgTable, text, jsonb, uniqueIndex, foreignKey, check, index } from "drizzle-orm/pg-core";
import type { OwnerLearningAppliedFieldChanges } from "../../services/owner-learning-contracts.js";
import type {
  OwnerLearningEventKind,
  OwnerLearningEventPayloads,
} from "../../services/owner-learning-events.js";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";
import { agentProfiles } from "./agents.js";
import { gamePlayers } from "./games.js";
import { agentLearningGameEvidence, agentLearningReviews } from "./owner-learning.js";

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
