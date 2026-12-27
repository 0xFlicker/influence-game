import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  boolean,
  jsonb,
  check,
  integer,
  unique,
  type AnyPgColumn,
  index,
  doublePrecision,
  primaryKey,
} from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";
import { agentProfiles, agentRevisions } from "./agents.js";
import { seasons, games } from "./games.js";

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
  execution: payloadColumn("execution_object", "json-gzip").$type<StoredPayload<import("../../services/championship-execution-config.js").ChampionshipExecutionConfig>>(),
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
  input: payloadColumn("input_object", "json-gzip").notNull().$type<StoredPayload<import("../../services/championships.js").FrozenCompetitionBuild>>(),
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
  build: payloadColumn("build_object", "json-gzip").notNull().$type<StoredPayload<import("../../services/championships.js").FrozenCompetitionBuild>>(),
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
  snapshot: payloadColumn("snapshot_object", "json-gzip").notNull().$type<StoredPayload<import("../../services/season-finalization-snapshot.js").SeasonFinalizationSnapshot>>(),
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
  grants: payloadColumn("grants_object", "json-gzip").notNull().$type<StoredPayload<import("../../services/championship-awards.js").PlannedAward[]>>(),
  deliveredAt: text("delivered_at"),
}, table => [unique("championship_awards_phase").on(table.eventId, table.phase, table.generation), ...payloadChecks("championship_award_allocations", { grants: [table.grants, "json-gzip"] })]);
