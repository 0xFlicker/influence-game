-- Phase 2 Studio credit metering, SQL cost rollups, and Wave 3 selective media/retake schema.
-- Strictly additive: zero historical blob migrations, all added columns nullable or safely defaulted.

ALTER TABLE game_audio_attempts ADD COLUMN IF NOT EXISTS cost_microusd bigint;
--> statement-breakpoint
ALTER TABLE game_audio_attempts DROP CONSTRAINT IF EXISTS game_audio_attempts_cost_microusd_check;
--> statement-breakpoint
ALTER TABLE game_audio_attempts ADD CONSTRAINT game_audio_attempts_cost_microusd_check CHECK (cost_microusd IS NULL OR cost_microusd >= 0);
--> statement-breakpoint
ALTER TABLE game_audio_attempts ADD COLUMN IF NOT EXISTS provider text;
--> statement-breakpoint
ALTER TABLE game_audio_attempts ADD COLUMN IF NOT EXISTS service_tier text;
--> statement-breakpoint

ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
--> statement-breakpoint
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS finished_at timestamptz;
--> statement-breakpoint
ALTER TABLE render_jobs ADD COLUMN IF NOT EXISTS cost_microusd bigint;
--> statement-breakpoint
ALTER TABLE render_jobs DROP CONSTRAINT IF EXISTS render_jobs_cost_microusd_check;
--> statement-breakpoint
ALTER TABLE render_jobs ADD CONSTRAINT render_jobs_cost_microusd_check CHECK (cost_microusd IS NULL OR cost_microusd >= 0);
--> statement-breakpoint

ALTER TABLE house_cut_jobs ADD COLUMN IF NOT EXISTS requested_by text;
--> statement-breakpoint
ALTER TABLE house_cut_jobs ADD COLUMN IF NOT EXISTS cost_microusd bigint;
--> statement-breakpoint
ALTER TABLE house_cut_jobs DROP CONSTRAINT IF EXISTS house_cut_jobs_cost_microusd_check;
--> statement-breakpoint
ALTER TABLE house_cut_jobs ADD CONSTRAINT house_cut_jobs_cost_microusd_check CHECK (cost_microusd IS NULL OR cost_microusd >= 0);
--> statement-breakpoint

ALTER TABLE visual_repair_jobs ADD COLUMN IF NOT EXISTS cost_microusd bigint;
--> statement-breakpoint
ALTER TABLE visual_repair_jobs DROP CONSTRAINT IF EXISTS visual_repair_jobs_cost_microusd_check;
--> statement-breakpoint
ALTER TABLE visual_repair_jobs ADD CONSTRAINT visual_repair_jobs_cost_microusd_check CHECK (cost_microusd IS NULL OR cost_microusd >= 0);
--> statement-breakpoint
ALTER TABLE visual_repair_jobs ADD COLUMN IF NOT EXISTS auto_publish_verified boolean NOT NULL DEFAULT false;
--> statement-breakpoint

ALTER TABLE game_audio_tracks ADD COLUMN IF NOT EXISTS coverage text NOT NULL DEFAULT 'full';
--> statement-breakpoint
ALTER TABLE game_audio_tracks DROP CONSTRAINT IF EXISTS audio_tracks_coverage_check;
--> statement-breakpoint
ALTER TABLE game_audio_tracks ADD CONSTRAINT audio_tracks_coverage_check CHECK (coverage IN ('full', 'partial'));
--> statement-breakpoint

ALTER TABLE game_audio_versions ADD COLUMN IF NOT EXISTS recipe_object jsonb;
--> statement-breakpoint
ALTER TABLE game_audio_versions DROP CONSTRAINT IF EXISTS payload_05d771d05ffb_check;
--> statement-breakpoint
ALTER TABLE game_audio_versions ADD CONSTRAINT payload_05d771d05ffb_check CHECK (recipe_object IS NULL OR ((
  jsonb_typeof(recipe_object) = 'object'
  AND recipe_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']
  AND (recipe_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb
  AND recipe_object->>'storage' = 'private-payload-v1' AND recipe_object->>'codec' = 'json-gzip'
  AND recipe_object->>'sha256' ~ '^[a-f0-9]{64}$' AND recipe_object->>'storedSha256' ~ '^[a-f0-9]{64}$'
  AND recipe_object->>'key' = 'payloads/v1/json-gzip/' || (recipe_object->>'sha256')
  AND jsonb_typeof(recipe_object->'byteLength') = 'number' AND (recipe_object->>'byteLength')::bigint >= 0
  AND jsonb_typeof(recipe_object->'storedByteLength') = 'number' AND (recipe_object->>'storedByteLength')::bigint >= 0
) IS TRUE));
--> statement-breakpoint
ALTER TABLE game_audio_versions ADD COLUMN IF NOT EXISTS direction_meta jsonb;
--> statement-breakpoint
ALTER TABLE game_audio_versions ADD COLUMN IF NOT EXISTS cost_microusd bigint;
--> statement-breakpoint
ALTER TABLE game_audio_versions DROP CONSTRAINT IF EXISTS game_audio_versions_cost_microusd_check;
--> statement-breakpoint
ALTER TABLE game_audio_versions ADD CONSTRAINT game_audio_versions_cost_microusd_check CHECK (cost_microusd IS NULL OR cost_microusd >= 0);
--> statement-breakpoint
ALTER TABLE game_audio_versions ADD COLUMN IF NOT EXISTS unpriced boolean NOT NULL DEFAULT false;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS audio_clip_retake_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  game_id text NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  track_id uuid REFERENCES game_audio_tracks(id) ON DELETE SET NULL,
  operator_id text NOT NULL,
  request_id text NOT NULL,
  studio_session_id uuid,
  status text NOT NULL DEFAULT 'queued',
  moment_count integer NOT NULL,
  primary_moment_id text,
  completed_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  provider text,
  service_tier text,
  auto_activate boolean NOT NULL DEFAULT true,
  request_payload_object jsonb,
  cost_microusd bigint,
  failure text,
  lease_until timestamptz,
  owner text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT audio_clip_retake_jobs_request_unique UNIQUE (game_id, operator_id, request_id),
  CONSTRAINT audio_clip_retake_jobs_status_check CHECK (status IN ('queued', 'running', 'ready', 'failed')),
  CONSTRAINT audio_clip_retake_jobs_moment_count_check CHECK (moment_count > 0),
  CONSTRAINT audio_clip_retake_jobs_completed_count_check CHECK (completed_count >= 0),
  CONSTRAINT audio_clip_retake_jobs_failed_count_check CHECK (failed_count >= 0),
  CONSTRAINT audio_clip_retake_jobs_cost_microusd_check CHECK (cost_microusd IS NULL OR cost_microusd >= 0),
  CONSTRAINT payload_2d7d2f79cade_check CHECK (request_payload_object IS NULL OR ((
    jsonb_typeof(request_payload_object) = 'object'
    AND request_payload_object ?& ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']
    AND (request_payload_object - ARRAY['storage','key','codec','sha256','byteLength','storedSha256','storedByteLength']) = '{}'::jsonb
    AND request_payload_object->>'storage' = 'private-payload-v1' AND request_payload_object->>'codec' = 'json-gzip'
    AND request_payload_object->>'sha256' ~ '^[a-f0-9]{64}$' AND request_payload_object->>'storedSha256' ~ '^[a-f0-9]{64}$'
    AND request_payload_object->>'key' = 'payloads/v1/json-gzip/' || (request_payload_object->>'sha256')
    AND jsonb_typeof(request_payload_object->'byteLength') = 'number' AND (request_payload_object->>'byteLength')::bigint >= 0
    AND jsonb_typeof(request_payload_object->'storedByteLength') = 'number' AND (request_payload_object->>'storedByteLength')::bigint >= 0
  ) IS TRUE))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS audio_clip_retake_jobs_game_status_idx
  ON audio_clip_retake_jobs (game_id, status, updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS audio_clip_retake_jobs_status_lease_idx
  ON audio_clip_retake_jobs (status, lease_until);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS credit_accounts (
  user_id text PRIMARY KEY,
  tier text NOT NULL DEFAULT 'free',
  billing_mode text NOT NULL DEFAULT 'credit_enforced',
  purchased_millicredits bigint NOT NULL DEFAULT 0,
  grant_millicredits bigint NOT NULL DEFAULT 0,
  held_millicredits bigint NOT NULL DEFAULT 0,
  monthly_allowance_millicredits bigint NOT NULL DEFAULT 0,
  period_start timestamptz NOT NULL DEFAULT now(),
  stripe_customer_id text,
  paused boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT credit_accounts_tier_check CHECK (tier IN ('free', 'pro_viewer', 'producer')),
  CONSTRAINT credit_accounts_billing_mode_check CHECK (billing_mode IN ('credit_enforced', 'admin_metered', 'exempt')),
  CONSTRAINT credit_accounts_purchased_check CHECK (purchased_millicredits >= 0),
  CONSTRAINT credit_accounts_grant_check CHECK (grant_millicredits >= 0),
  CONSTRAINT credit_accounts_held_check CHECK (held_millicredits >= 0),
  CONSTRAINT credit_accounts_monthly_allowance_check CHECK (monthly_allowance_millicredits >= 0),
  CONSTRAINT credit_accounts_version_check CHECK (version >= 0)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS credit_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE,
  user_id text NOT NULL,
  studio_session_id uuid,
  game_id text REFERENCES games(id) ON DELETE SET NULL,
  operation_kind text NOT NULL,
  target_id text NOT NULL,
  held_millicredits bigint NOT NULL,
  state text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CONSTRAINT credit_holds_operation_kind_check CHECK (operation_kind IN ('visual_scene', 'audio_track', 'audio_clip_retake', 'render_export', 'render_trailer', 'house_cut', 'episode_name', 'studio_copilot')),
  CONSTRAINT credit_holds_held_millicredits_check CHECK (held_millicredits >= 0),
  CONSTRAINT credit_holds_state_check CHECK (state IN ('held', 'captured', 'released', 'uncertain'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS credit_holds_user_session_state_idx
  ON credit_holds (user_id, studio_session_id, state);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS credit_holds_operation_target_idx
  ON credit_holds (operation_kind, target_id);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS credit_ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  studio_session_id uuid,
  hold_id uuid REFERENCES credit_holds(id) ON DELETE RESTRICT,
  game_id text,
  operation_kind text NOT NULL,
  target_id text NOT NULL,
  entry_type text NOT NULL,
  provider_cost_microusd bigint,
  billed_millicredits bigint NOT NULL,
  unpriced boolean NOT NULL DEFAULT false,
  pricing_source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT credit_ledger_entries_operation_kind_check CHECK (operation_kind IN ('visual_scene', 'audio_track', 'audio_clip_retake', 'render_export', 'render_trailer', 'house_cut', 'episode_name', 'studio_copilot')),
  CONSTRAINT credit_ledger_entries_entry_type_check CHECK (entry_type IN ('purchase', 'grant', 'debit', 'refund', 'adjustment', 'admin_telemetry')),
  CONSTRAINT credit_ledger_entries_provider_cost_check CHECK (provider_cost_microusd IS NULL OR provider_cost_microusd >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS credit_ledger_entries_user_session_created_idx
  ON credit_ledger_entries (user_id, studio_session_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS credit_ledger_entries_operation_target_idx
  ON credit_ledger_entries (operation_kind, target_id);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS credit_ledger_entries_hold_settlement_unique
  ON credit_ledger_entries (hold_id)
  WHERE hold_id IS NOT NULL AND entry_type IN ('debit', 'admin_telemetry');
--> statement-breakpoint

CREATE OR REPLACE FUNCTION reject_credit_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'credit_ledger_entries is append-only';
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS credit_ledger_entries_append_only ON credit_ledger_entries;
--> statement-breakpoint
CREATE TRIGGER credit_ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON credit_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION reject_credit_ledger_mutation();
