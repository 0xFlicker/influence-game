import { MIN_NEW_GAME_PLAYERS, MAX_NEW_GAME_PLAYERS } from "@influence/engine";
import type { GameProviderManifest } from "@influence/engine/model-catalog";
import { sql } from "drizzle-orm";
import { pgTable, text, jsonb, uniqueIndex, index, check, integer } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { agentProfiles, agentRevisions } from "./agents.js";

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

/** One immutable replacement per failed attempt; launch delivery may be retried independently. */
export const gameRetries = pgTable("game_retries", {
  originalGameId: text("original_game_id").primaryKey().references(() => games.id),
  replacementGameId: text("replacement_game_id").notNull().unique().references(() => games.id),
  actorId: text("actor_id").notNull().references(() => users.id),
  createdAt: text("created_at").notNull(),
});
