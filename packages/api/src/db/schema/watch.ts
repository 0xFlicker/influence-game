import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  jsonb,
  index,
  check,
  doublePrecision,
  boolean,
  bigint,
  primaryKey,
} from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { games, type GameStatus } from "./games.js";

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
