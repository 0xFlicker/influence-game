ALTER TABLE "agent_profiles" ADD COLUMN IF NOT EXISTS "memory_enabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_memory_notebooks" (
  "agent_profile_id" text PRIMARY KEY NOT NULL REFERENCES "agent_profiles"("id") ON DELETE CASCADE,
  "owner_user_id" text NOT NULL REFERENCES "users"("id"),
  "version" integer DEFAULT 0 NOT NULL,
  "compacted_game_count" integer DEFAULT 0 NOT NULL,
  "last_compacted_game_id" text REFERENCES "games"("id") ON DELETE SET NULL,
  "last_compacted_at" timestamp with time zone,
  "notebook_object" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "agent_memory_notebooks_version_check" CHECK ("version" >= 0),
  CONSTRAINT "agent_memory_notebooks_compacted_count_check" CHECK ("compacted_game_count" >= 0),
  CONSTRAINT "agent_memory_notebooks_notebook_object_check" CHECK (
    "notebook_object" IS NULL OR ((
      jsonb_typeof("notebook_object") = 'object'
      AND "notebook_object" ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']
      AND ("notebook_object" - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb
      AND "notebook_object"->>'storage' = 'private-payload-v1'
      AND "notebook_object"->>'codec' = 'json-gzip'
      AND "notebook_object"->>'sha256' ~ '^[a-f0-9]{64}$'
      AND "notebook_object"->>'storedSha256' ~ '^[a-f0-9]{64}$'
      AND "notebook_object"->>'key' = 'payloads/v1/json-gzip/' || ("notebook_object"->>'sha256')
      AND jsonb_typeof("notebook_object"->'byteLength') = 'number'
      AND ("notebook_object"->>'byteLength')::bigint >= 0
      AND jsonb_typeof("notebook_object"->'storedByteLength') = 'number'
      AND ("notebook_object"->>'storedByteLength')::bigint >= 0
    ) IS TRUE)
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_notebooks_owner_idx" ON "agent_memory_notebooks" ("owner_user_id", "updated_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_memory_compaction_jobs" (
  "id" text PRIMARY KEY NOT NULL,
  "agent_profile_id" text NOT NULL REFERENCES "agent_profiles"("id") ON DELETE CASCADE,
  "owner_user_id" text NOT NULL REFERENCES "users"("id"),
  "game_id" text NOT NULL REFERENCES "games"("id") ON DELETE CASCADE,
  "game_kind" text NOT NULL,
  "status" text DEFAULT 'queued' NOT NULL,
  "attempt" integer DEFAULT 0 NOT NULL,
  "lease_id" text,
  "lease_until" timestamp with time zone,
  "model_used" text,
  "error_code" text,
  "error_message" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone,
  CONSTRAINT "agent_memory_compaction_jobs_agent_game_unique" UNIQUE ("agent_profile_id", "game_id"),
  CONSTRAINT "agent_memory_compaction_jobs_game_kind_check" CHECK ("game_kind" IN ('influence', 'werewolf')),
  CONSTRAINT "agent_memory_compaction_jobs_status_check" CHECK ("status" IN ('queued', 'processing', 'completed', 'failed', 'skipped')),
  CONSTRAINT "agent_memory_compaction_jobs_attempt_check" CHECK ("attempt" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_compaction_jobs_agent_created_idx" ON "agent_memory_compaction_jobs" ("agent_profile_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_compaction_jobs_status_idx" ON "agent_memory_compaction_jobs" ("status", "updated_at");
