import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  doublePrecision,
  integer,
  index,
  check,
  uniqueIndex,
  jsonb,
} from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { agentProfiles, agentRevisions } from "./agents.js";
import { games, seasons } from "./games.js";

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
