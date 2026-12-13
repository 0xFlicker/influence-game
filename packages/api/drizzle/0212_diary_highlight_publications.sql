CREATE TABLE IF NOT EXISTS "game_diary_highlight_publications" (
  "id" text PRIMARY KEY NOT NULL,
  "game_id" text NOT NULL REFERENCES "games"("id") ON DELETE CASCADE,
  "revision" integer NOT NULL,
  "source" text NOT NULL,
  "created_by" text REFERENCES "users"("id") ON DELETE SET NULL,
  "entries" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "created_at" text NOT NULL DEFAULT (now()::text),
  CONSTRAINT "game_diary_highlight_publications_revision_positive_check" CHECK ("revision" > 0),
  CONSTRAINT "game_diary_highlight_publications_source_check" CHECK ("source" IN ('producer', 'house_backfill'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "game_diary_highlight_publications_game_revision_unique"
  ON "game_diary_highlight_publications" ("game_id", "revision");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "game_diary_highlight_publications_game_created_idx"
  ON "game_diary_highlight_publications" ("game_id", "created_at");
