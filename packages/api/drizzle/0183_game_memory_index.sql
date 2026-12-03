CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE "game_memory_index" (
  "game_id" text NOT NULL REFERENCES "games" ("id") ON DELETE CASCADE,
  "entry_sequence" integer NOT NULL,
  "round" integer NOT NULL,
  "phase" text NOT NULL,
  "scope" text NOT NULL,
  "speaker_player_id" text,
  "audience_player_ids" text[],
  "mentioned_player_ids" text[] DEFAULT '{}'::text[] NOT NULL,
  "lexical_tokens" tsvector NOT NULL,
  "embedding" halfvec(256),
  "embedding_model" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "game_memory_index_pk" PRIMARY KEY ("game_id", "entry_sequence"),
  CONSTRAINT "game_memory_index_entry_sequence_check" CHECK ("entry_sequence" >= 1),
  CONSTRAINT "game_memory_index_scope_check" CHECK ("scope" IN ('public', 'mingle', 'huddle', 'diary')),
  CONSTRAINT "game_memory_index_audience_privacy_check" CHECK (
    ("scope" = 'public' AND "audience_player_ids" IS NULL)
    OR ("scope" IN ('mingle', 'huddle', 'diary') AND "audience_player_ids" IS NOT NULL AND cardinality("audience_player_ids") >= 1)
  ),
  CONSTRAINT "game_memory_index_embedding_model_check" CHECK (("embedding" IS NULL) = ("embedding_model" IS NULL))
);
--> statement-breakpoint
CREATE INDEX "game_memory_index_game_round_idx" ON "game_memory_index" ("game_id", "round", "entry_sequence");
--> statement-breakpoint
CREATE INDEX "game_memory_index_audience_gin_idx" ON "game_memory_index" USING gin ("audience_player_ids");
--> statement-breakpoint
CREATE INDEX "game_memory_index_mentions_gin_idx" ON "game_memory_index" USING gin ("mentioned_player_ids");
--> statement-breakpoint
CREATE INDEX "game_memory_index_lexical_gin_idx" ON "game_memory_index" USING gin ("lexical_tokens");
--> statement-breakpoint
CREATE INDEX "game_memory_index_embedding_hnsw_idx" ON "game_memory_index" USING hnsw ("embedding" halfvec_cosine_ops) WHERE "embedding" IS NOT NULL;
