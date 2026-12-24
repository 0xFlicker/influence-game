CREATE TABLE IF NOT EXISTS billing_catalog_items (
  id text PRIMARY KEY,
  catalog_key text NOT NULL,
  stripe_mode text NOT NULL CHECK (stripe_mode IN ('test', 'live')),
  kind text NOT NULL CHECK (kind IN ('subscription', 'credit_pack')),
  plan_id text,
  name text NOT NULL,
  description text NOT NULL,
  stripe_product_id text NOT NULL,
  stripe_price_id text NOT NULL,
  unit_amount_cents integer NOT NULL CHECK (unit_amount_cents >= 0),
  currency text NOT NULL DEFAULT 'usd',
  credits_granted integer NOT NULL CHECK (credits_granted >= 0),
  rollover_cap_multiplier integer NOT NULL DEFAULT 2 CHECK (rollover_cap_multiplier >= 1),
  active_for_checkout boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_catalog_items_mode_price_idx
  ON billing_catalog_items (stripe_mode, stripe_price_id);
CREATE UNIQUE INDEX IF NOT EXISTS billing_catalog_items_active_key_idx
  ON billing_catalog_items (stripe_mode, catalog_key)
  WHERE active_for_checkout = true;

CREATE TABLE IF NOT EXISTS billing_customers (
  user_id text NOT NULL REFERENCES users(id),
  stripe_mode text NOT NULL CHECK (stripe_mode IN ('test', 'live')),
  stripe_customer_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, stripe_mode),
  CONSTRAINT billing_customers_mode_customer_unique UNIQUE (stripe_mode, stripe_customer_id)
);

CREATE TABLE IF NOT EXISTS billing_checkout_operations (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id),
  stripe_mode text NOT NULL CHECK (stripe_mode IN ('test', 'live')),
  idempotency_key text NOT NULL,
  catalog_item_id text NOT NULL REFERENCES billing_catalog_items(id),
  kind text NOT NULL CHECK (kind IN ('subscription', 'credit_pack')),
  expected_amount_cents integer NOT NULL,
  expected_currency text NOT NULL,
  credits_granted integer NOT NULL,
  request_params jsonb NOT NULL,
  stripe_session_id text,
  stripe_session_url text,
  stripe_payment_intent_id text,
  stripe_subscription_id text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'open', 'processing', 'completed', 'expired', 'failed')),
  fulfilled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT billing_checkout_ops_user_idem_unique UNIQUE (user_id, idempotency_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_checkout_ops_mode_session_idx
  ON billing_checkout_operations (stripe_mode, stripe_session_id)
  WHERE stripe_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS billing_checkout_ops_user_created_idx
  ON billing_checkout_operations (user_id, created_at);

CREATE TABLE IF NOT EXISTS billing_subscriptions (
  stripe_subscription_id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id),
  stripe_mode text NOT NULL CHECK (stripe_mode IN ('test', 'live')),
  stripe_customer_id text NOT NULL,
  stripe_product_id text NOT NULL,
  stripe_price_id text NOT NULL,
  plan_id text NOT NULL,
  status text NOT NULL,
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  canceled_at timestamptz,
  last_synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS billing_subscriptions_user_mode_idx
  ON billing_subscriptions (user_id, stripe_mode);
CREATE INDEX IF NOT EXISTS billing_subscriptions_customer_idx
  ON billing_subscriptions (stripe_mode, stripe_customer_id);

CREATE TABLE IF NOT EXISTS billing_webhook_events (
  stripe_event_id text PRIMARY KEY,
  stripe_mode text NOT NULL CHECK (stripe_mode IN ('test', 'live')),
  event_type text NOT NULL,
  object_id text,
  payload_hash text NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS billing_webhook_events_type_idx
  ON billing_webhook_events (event_type, processed_at);

-- Unified credit reservations for whole-credit gameplay, custom hosting, and review holds
-- backed by the single `credit_accounts` wallet introduced in 0219.
CREATE TABLE IF NOT EXISTS credit_reservations (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  total_credits integer NOT NULL CHECK (total_credits > 0),
  monthly_debited integer NOT NULL DEFAULT 0 CHECK (monthly_debited >= 0),
  purchased_debited integer NOT NULL DEFAULT 0 CHECK (purchased_debited >= 0),
  monthly_debited_millicredits bigint NOT NULL DEFAULT 0 CHECK (monthly_debited_millicredits >= 0),
  purchased_debited_millicredits bigint NOT NULL DEFAULT 0 CHECK (purchased_debited_millicredits >= 0),
  refunded_monthly integer NOT NULL DEFAULT 0 CHECK (refunded_monthly >= 0),
  refunded_purchased integer NOT NULL DEFAULT 0 CHECK (refunded_purchased >= 0),
  refunded_monthly_millicredits bigint NOT NULL DEFAULT 0 CHECK (refunded_monthly_millicredits >= 0),
  refunded_purchased_millicredits bigint NOT NULL DEFAULT 0 CHECK (refunded_purchased_millicredits >= 0),
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved', 'settled', 'refunded', 'partially_refunded')),
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CONSTRAINT credit_reservations_split_sum CHECK (monthly_debited + purchased_debited = total_credits),
  CONSTRAINT credit_reservations_mc_split_sum CHECK (
    monthly_debited_millicredits + purchased_debited_millicredits = (total_credits::bigint * 1000)
  ),
  CONSTRAINT credit_reservations_refund_bounds CHECK (
    refunded_monthly >= 0
    AND refunded_monthly <= monthly_debited
    AND refunded_purchased >= 0
    AND refunded_purchased <= purchased_debited
    AND refunded_monthly_millicredits >= 0
    AND refunded_monthly_millicredits <= monthly_debited_millicredits
    AND refunded_purchased_millicredits >= 0
    AND refunded_purchased_millicredits <= purchased_debited_millicredits
  )
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS credit_reservations_user_state_idx
  ON credit_reservations (user_id, state, created_at);
--> statement-breakpoint

-- Additively extend `credit_accounts` so subscription expiration tracks the exact
-- expired grant millicredits backing active Studio holds independently from future renewals,
-- and automatically sweeps leftovers when those holds close.
ALTER TABLE credit_accounts ADD COLUMN IF NOT EXISTS protected_expired_grant_millicredits bigint NOT NULL DEFAULT 0;
ALTER TABLE credit_accounts ADD COLUMN IF NOT EXISTS protected_expired_grant_cutoff_at timestamptz;
--> statement-breakpoint

-- Additively extend the append-only `credit_ledger_entries` table (from 0219) so Stripe
-- purchases, monthly Game Master Pass grants, gameplay/hosting/review reservations, and
-- Studio production metering all share ONE wallet (`credit_accounts`) and ONE ledger.
ALTER TABLE credit_ledger_entries ADD COLUMN IF NOT EXISTS idempotency_key text;
--> statement-breakpoint
ALTER TABLE credit_ledger_entries ADD COLUMN IF NOT EXISTS description text;
--> statement-breakpoint
ALTER TABLE credit_ledger_entries ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE credit_ledger_entries ADD COLUMN IF NOT EXISTS monthly_delta_millicredits bigint;
--> statement-breakpoint
ALTER TABLE credit_ledger_entries ADD COLUMN IF NOT EXISTS purchased_delta_millicredits bigint;
--> statement-breakpoint
ALTER TABLE credit_ledger_entries ADD COLUMN IF NOT EXISTS grant_balance_after_millicredits bigint;
--> statement-breakpoint
ALTER TABLE credit_ledger_entries ADD COLUMN IF NOT EXISTS purchased_balance_after_millicredits bigint;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS credit_ledger_entries_idempotency_key_unique
  ON credit_ledger_entries (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS credit_ledger_entries_user_created_idx
  ON credit_ledger_entries (user_id, created_at DESC);
--> statement-breakpoint
ALTER TABLE credit_ledger_entries DROP CONSTRAINT IF EXISTS credit_ledger_entries_operation_kind_check;
--> statement-breakpoint
ALTER TABLE credit_ledger_entries ADD CONSTRAINT credit_ledger_entries_operation_kind_check CHECK (
  operation_kind IN (
    'visual_scene',
    'audio_track',
    'audio_clip_retake',
    'render_export',
    'render_trailer',
    'house_cut',
    'episode_name',
    'studio_copilot',
    'subscription_grant',
    'credit_pack',
    'subscription_expiration',
    'frontier_seat',
    'custom_game_host',
    'owner_learning_review',
    'early_exit_rebate',
    'admin_grant'
  )
) NOT VALID;
--> statement-breakpoint
ALTER TABLE credit_ledger_entries VALIDATE CONSTRAINT credit_ledger_entries_operation_kind_check;
--> statement-breakpoint

-- Persist explicit Frontier seat price authorization on agent profiles and admitted
-- lobby seats so post-selection tier/price changes can never silently bill owners.
ALTER TABLE agent_profiles ADD COLUMN IF NOT EXISTS model_preference_max_frontier_anchor integer;
--> statement-breakpoint
ALTER TABLE game_players ADD COLUMN IF NOT EXISTS authorized_frontier_credits integer;
--> statement-breakpoint
ALTER TABLE werewolf_lobby_seats ADD COLUMN IF NOT EXISTS authorized_frontier_credits integer;
