-- Player Learning Review Overhaul:
-- 1. Support async evidence preparation (preparing_evidence stage + nullable game_evidence_id)
-- 2. Support standard-tier model selection (balanced/high_craft/flagship) and medium/high reasoning
-- 3. Support opt-in full_profile modification scope and multi-field application records
-- 4. Support per-(owner, agent, game_kind) prompt dismissals

ALTER TABLE "agent_learning_reviews"
  ADD COLUMN IF NOT EXISTS "review_scope" text DEFAULT 'strategy_only' NOT NULL,
  ADD COLUMN IF NOT EXISTS "model_tier" text DEFAULT 'balanced' NOT NULL;--> statement-breakpoint

ALTER TABLE "agent_learning_reviews"
  DROP CONSTRAINT IF EXISTS "agent_learning_reviews_review_scope_check";--> statement-breakpoint
ALTER TABLE "agent_learning_reviews"
  ADD CONSTRAINT "agent_learning_reviews_review_scope_check"
  CHECK ("review_scope" IN ('strategy_only', 'full_profile'));--> statement-breakpoint

ALTER TABLE "agent_learning_reviews"
  DROP CONSTRAINT IF EXISTS "agent_learning_reviews_model_tier_check";--> statement-breakpoint
ALTER TABLE "agent_learning_reviews"
  ADD CONSTRAINT "agent_learning_reviews_model_tier_check"
  CHECK ("model_tier" IN ('balanced', 'high_craft', 'flagship'));--> statement-breakpoint

ALTER TABLE "agent_learning_reviews"
  DROP CONSTRAINT IF EXISTS "agent_learning_reviews_stage_check";--> statement-breakpoint
ALTER TABLE "agent_learning_reviews"
  ADD CONSTRAINT "agent_learning_reviews_stage_check"
  CHECK ("stage" IN ('preparing_evidence', 'evidence_ready', 'scanning_narratives', 'investigating_moments', 'drafting_recommendations', 'complete'));--> statement-breakpoint

ALTER TABLE "agent_learning_review_games"
  ALTER COLUMN "game_evidence_id" DROP NOT NULL;--> statement-breakpoint

ALTER TABLE "agent_learning_review_calls"
  DROP CONSTRAINT IF EXISTS "agent_learning_review_calls_tier_check";--> statement-breakpoint
ALTER TABLE "agent_learning_review_calls"
  ADD CONSTRAINT "agent_learning_review_calls_tier_check"
  CHECK ("requested_tier" IN ('flex', 'auto', 'default') AND ("effective_tier" IS NULL OR "effective_tier" IN ('flex', 'auto', 'default')));--> statement-breakpoint

ALTER TABLE "agent_learning_review_calls"
  DROP CONSTRAINT IF EXISTS "agent_learning_review_calls_reasoning_check";--> statement-breakpoint
ALTER TABLE "agent_learning_review_calls"
  ADD CONSTRAINT "agent_learning_review_calls_reasoning_check"
  CHECK ("requested_reasoning_effort" IN ('low', 'medium', 'high'));--> statement-breakpoint

ALTER TABLE "agent_learning_review_calls"
  DROP CONSTRAINT IF EXISTS "agent_learning_review_calls_capacity_path_check";--> statement-breakpoint
ALTER TABLE "agent_learning_review_calls"
  ADD CONSTRAINT "agent_learning_review_calls_capacity_path_check"
  CHECK ("capacity_path" IS NULL OR "capacity_path" IN ('flex', 'standard_fallback', 'standard'));--> statement-breakpoint

ALTER TABLE "agent_learning_review_calls"
  DROP CONSTRAINT IF EXISTS "agent_learning_review_calls_attempt_ordinal_check";--> statement-breakpoint
ALTER TABLE "agent_learning_review_calls"
  ADD CONSTRAINT "agent_learning_review_calls_attempt_ordinal_check"
  CHECK ("attempt_ordinal" BETWEEN 1 AND 4);--> statement-breakpoint

ALTER TABLE "agent_learning_review_applications"
  ADD COLUMN IF NOT EXISTS "applied_field_changes_object" jsonb;--> statement-breakpoint

ALTER TABLE "agent_learning_review_applications"
  DROP CONSTRAINT IF EXISTS "payload_5760e0a5da76_check";--> statement-breakpoint
ALTER TABLE "agent_learning_review_applications"
  ADD CONSTRAINT "payload_5760e0a5da76_check"
  CHECK (
    "applied_field_changes_object" IS NULL OR ((
      jsonb_typeof("applied_field_changes_object") = 'object'
      AND "applied_field_changes_object" ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']
      AND ("applied_field_changes_object" - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb
      AND "applied_field_changes_object"->>'storage' = 'private-payload-v1' AND "applied_field_changes_object"->>'codec' = 'json-gzip'
      AND "applied_field_changes_object"->>'sha256' ~ '^[a-f0-9]{64}$' AND "applied_field_changes_object"->>'storedSha256' ~ '^[a-f0-9]{64}$'
      AND "applied_field_changes_object"->>'key' = 'payloads/v1/json-gzip/' || ("applied_field_changes_object"->>'sha256')
      AND jsonb_typeof("applied_field_changes_object"->'byteLength') = 'number' AND ("applied_field_changes_object"->>'byteLength')::bigint >= 0
      AND jsonb_typeof("applied_field_changes_object"->'storedByteLength') = 'number' AND ("applied_field_changes_object"->>'storedByteLength')::bigint >= 0
    ) IS TRUE)
  );--> statement-breakpoint

ALTER TABLE "agent_learning_review_applications"
  DROP CONSTRAINT IF EXISTS "agent_learning_review_applications_strategy_check";--> statement-breakpoint
ALTER TABLE "agent_learning_review_applications"
  ADD CONSTRAINT "agent_learning_review_applications_strategy_check"
  CHECK (
    length("prior_strategy_style") <= 2000
    AND length("resulting_strategy_style") <= 2000
    AND (
      "prior_strategy_style" <> "resulting_strategy_style"
      OR "applied_field_changes_object" IS NOT NULL
    )
  );--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "agent_learning_prompt_dismissals" (
  "owner_user_id" text NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "agent_profile_id" text NOT NULL REFERENCES "agent_profiles"("id") ON DELETE CASCADE,
  "game_kind" text NOT NULL,
  "dismissed_completion_at" text NOT NULL,
  "dismissed_game_id" text NOT NULL REFERENCES "games"("id") ON DELETE RESTRICT,
  "updated_at" text DEFAULT now()::text NOT NULL,
  CONSTRAINT "agent_learning_prompt_dismissals_pk" PRIMARY KEY ("owner_user_id", "agent_profile_id", "game_kind"),
  CONSTRAINT "agent_learning_prompt_dismissals_game_kind_check" CHECK ("game_kind" IN ('influence', 'werewolf'))
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "agent_learning_prompt_dismissals_owner_idx"
  ON "agent_learning_prompt_dismissals" ("owner_user_id");
