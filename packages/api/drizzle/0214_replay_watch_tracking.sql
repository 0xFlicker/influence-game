CREATE TABLE IF NOT EXISTS "user_watch_progress" (
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "game_id" text NOT NULL REFERENCES "games"("id") ON DELETE CASCADE,
  "game_kind" text NOT NULL,
  "cue_key" text,
  "elapsed_ms" integer NOT NULL DEFAULT 0,
  "canonical_sequence" integer,
  "cursor" integer,
  "audience" text,
  "progress_ratio" double precision NOT NULL DEFAULT 0,
  "completed" boolean NOT NULL DEFAULT false,
  "following_live" boolean NOT NULL DEFAULT false,
  "updated_at_ms" bigint NOT NULL,
  "updated_at" text NOT NULL DEFAULT (now()::text),
  CONSTRAINT "user_watch_progress_pkey" PRIMARY KEY ("user_id", "game_id"),
  CONSTRAINT "user_watch_progress_game_kind_check" CHECK ("game_kind" IN ('influence', 'werewolf')),
  CONSTRAINT "user_watch_progress_audience_check" CHECK ("audience" IS NULL OR "audience" IN ('mystery', 'omniscient')),
  CONSTRAINT "user_watch_progress_ratio_check" CHECK ("progress_ratio" >= 0 AND "progress_ratio" <= 1),
  CONSTRAINT "user_watch_progress_elapsed_check" CHECK ("elapsed_ms" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_watch_progress_user_updated_idx"
  ON "user_watch_progress" ("user_id", "updated_at_ms" DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "game_watch_stats" (
  "game_id" text PRIMARY KEY NOT NULL REFERENCES "games"("id") ON DELETE CASCADE,
  "view_count" integer NOT NULL DEFAULT 0,
  "up_reaction_count" integer NOT NULL DEFAULT 0,
  "down_reaction_count" integer NOT NULL DEFAULT 0,
  "stats_version" bigint NOT NULL DEFAULT 0,
  "updated_at" text NOT NULL DEFAULT (now()::text),
  CONSTRAINT "game_watch_stats_counts_nonnegative_check" CHECK ("view_count" >= 0 AND "up_reaction_count" >= 0 AND "down_reaction_count" >= 0 AND "stats_version" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "game_watch_stats_view_count_idx"
  ON "game_watch_stats" ("view_count" DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "game_watch_view_dedupes" (
  "game_id" text NOT NULL REFERENCES "games"("id") ON DELETE CASCADE,
  "dedupe_key" text NOT NULL,
  "expires_at" text NOT NULL,
  CONSTRAINT "game_watch_view_dedupes_pkey" PRIMARY KEY ("game_id", "dedupe_key")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "game_watch_view_dedupes_expires_idx"
  ON "game_watch_view_dedupes" ("expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "watch_moment_reactions" (
  "game_id" text NOT NULL REFERENCES "games"("id") ON DELETE CASCADE,
  "cue_hash" text NOT NULL,
  "viewer_key_hash" text NOT NULL,
  "user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
  "game_kind" text NOT NULL,
  "cue_key" text NOT NULL,
  "previous_cue_key" text,
  "sentiment" text NOT NULL,
  "tap_count" integer NOT NULL DEFAULT 1,
  "elapsed_ms" integer NOT NULL DEFAULT 0,
  "cue_duration_ms" integer,
  "boundary_distance_ms" integer,
  "active_part" text NOT NULL DEFAULT 'scene',
  "audience" text,
  "playback_mode" text NOT NULL DEFAULT 'replay',
  "first_reacted_at_ms" bigint NOT NULL,
  "updated_at_ms" bigint NOT NULL,
  "cloud_version" integer NOT NULL DEFAULT 0,
  "client_session_id" text,
  "client_seq" integer,
  CONSTRAINT "watch_moment_reactions_pkey" PRIMARY KEY ("game_id", "cue_hash", "viewer_key_hash"),
  CONSTRAINT "watch_moment_reactions_game_kind_check" CHECK ("game_kind" IN ('influence', 'werewolf')),
  CONSTRAINT "watch_moment_reactions_sentiment_check" CHECK ("sentiment" IN ('up', 'down')),
  CONSTRAINT "watch_moment_reactions_tap_count_check" CHECK ("tap_count" >= 1 AND "tap_count" <= 10),
  CONSTRAINT "watch_moment_reactions_active_part_check" CHECK ("active_part" IN ('opening', 'thinking', 'speech', 'scene')),
  CONSTRAINT "watch_moment_reactions_audience_check" CHECK ("audience" IS NULL OR "audience" IN ('mystery', 'omniscient')),
  CONSTRAINT "watch_moment_reactions_playback_mode_check" CHECK ("playback_mode" IN ('live', 'replay')),
  CONSTRAINT "watch_moment_reactions_cloud_version_check" CHECK ("cloud_version" >= 0),
  CONSTRAINT "watch_moment_reactions_client_seq_check" CHECK ("client_seq" IS NULL OR "client_seq" >= 1)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "watch_moment_reactions_game_cue_idx"
  ON "watch_moment_reactions" ("game_id", "cue_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "watch_moment_reactions_user_idx"
  ON "watch_moment_reactions" ("user_id")
  WHERE "user_id" IS NOT NULL;
