CREATE TABLE IF NOT EXISTS billing_comp_passes (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id),
  plan_id text NOT NULL DEFAULT 'game_master' CHECK (plan_id = 'game_master'),
  months integer NOT NULL CHECK (months >= 1 AND months <= 36),
  credits_granted integer NOT NULL DEFAULT 0 CHECK (credits_granted >= 0),
  starts_at timestamp with time zone NOT NULL,
  expires_at timestamp with time zone NOT NULL CHECK (expires_at > starts_at),
  granted_by_user_id text NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  revoked_at timestamp with time zone,
  revoked_by_user_id text REFERENCES users(id),
  revoked_reason text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_comp_passes_user_active_idx
  ON billing_comp_passes (user_id, expires_at DESC)
  WHERE revoked_at IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS billing_comp_passes_user_created_idx
  ON billing_comp_passes (user_id, created_at DESC);
