import { sql } from "drizzle-orm";
import { pgTable, text, integer, check } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { agentProfiles } from "./agents.js";
import { seasons } from "./games.js";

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
