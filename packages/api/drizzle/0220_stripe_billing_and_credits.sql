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

CREATE TABLE IF NOT EXISTS credit_wallets (
  user_id text PRIMARY KEY REFERENCES users(id),
  monthly_balance integer NOT NULL DEFAULT 0 CHECK (monthly_balance >= 0),
  purchased_grant integer NOT NULL DEFAULT 0 CHECK (purchased_grant >= 0),
  monthly_allowance_cap integer NOT NULL DEFAULT 0 CHECK (monthly_allowance_cap >= 0),
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS credit_reservations (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id),
  reason text NOT NULL,
  total_credits integer NOT NULL CHECK (total_credits > 0),
  monthly_debited integer NOT NULL DEFAULT 0 CHECK (monthly_debited >= 0),
  purchased_debited integer NOT NULL DEFAULT 0 CHECK (purchased_debited >= 0),
  refunded_monthly integer NOT NULL DEFAULT 0,
  refunded_purchased integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved', 'settled', 'refunded', 'partially_refunded')),
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CONSTRAINT credit_reservations_split_sum CHECK (monthly_debited + purchased_debited = total_credits),
  CONSTRAINT credit_reservations_refund_bounds CHECK (
    refunded_monthly >= 0
    AND refunded_monthly <= monthly_debited
    AND refunded_purchased >= 0
    AND refunded_purchased <= purchased_debited
  )
);
CREATE INDEX IF NOT EXISTS credit_reservations_user_state_idx
  ON credit_reservations (user_id, state, created_at);

CREATE TABLE IF NOT EXISTS house_credit_ledger_entries (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id),
  entry_type text NOT NULL CHECK (
    entry_type IN (
      'subscription_grant',
      'pack_purchase',
      'reservation_debit',
      'reservation_refund',
      'early_exit_rebate',
      'subscription_expired',
      'admin_grant',
      'admin_adjustment'
    )
  ),
  monthly_delta integer NOT NULL DEFAULT 0,
  purchased_delta integer NOT NULL DEFAULT 0,
  monthly_balance_after integer NOT NULL,
  purchased_grant_after integer NOT NULL,
  reference_id text,
  description text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS house_credit_ledger_entries_user_created_idx
  ON house_credit_ledger_entries (user_id, created_at);
