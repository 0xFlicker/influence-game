-- Browser push notifications: account preferences, per-device subscriptions, and durable delivery outbox.

CREATE TABLE IF NOT EXISTS "user_notification_preferences" (
  "user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "browser_push_enabled" boolean DEFAULT true NOT NULL,
  "game_results_mode" text DEFAULT 'all' NOT NULL,
  "seasonal_draw_enabled" boolean DEFAULT true NOT NULL,
  "review_ready_enabled" boolean DEFAULT true NOT NULL,
  "review_reminders_enabled" boolean DEFAULT true NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "user_notification_preferences_game_results_mode_check"
    CHECK ("game_results_mode" IN ('off', 'all', 'top_3', 'wins_only'))
);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "push_subscriptions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "endpoint" text NOT NULL UNIQUE,
  "p256dh" text NOT NULL,
  "auth" text NOT NULL,
  "device_label" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_delivered_at" timestamp with time zone,
  "consecutive_failures" integer DEFAULT 0 NOT NULL,
  "disabled_at" timestamp with time zone
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "push_subscriptions_active_user_idx"
  ON "push_subscriptions" ("user_id")
  WHERE "disabled_at" IS NULL;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "notification_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "category" text NOT NULL,
  "dedupe_key" text NOT NULL,
  "game_id" text REFERENCES "games"("id") ON DELETE SET NULL,
  "payload_json" jsonb NOT NULL,
  "state" text DEFAULT 'pending' NOT NULL,
  "lease" uuid,
  "lease_until" timestamp with time zone,
  "attempts" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_error" text,
  "delivered_subscription_ids" text[] DEFAULT ARRAY[]::text[] NOT NULL,
  "sent_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "notification_deliveries_dedupe_unique"
    UNIQUE ("user_id", "category", "dedupe_key"),
  CONSTRAINT "notification_deliveries_category_check"
    CHECK ("category" IN ('game_finished', 'seasonal_draw', 'review_ready', 'review_reminder')),
  CONSTRAINT "notification_deliveries_state_check"
    CHECK ("state" IN ('pending', 'sending', 'delivered', 'suppressed', 'failed'))
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "notification_deliveries_pending_idx"
  ON "notification_deliveries" ("next_attempt_at", "created_at")
  WHERE "state" = 'pending';--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "notification_deliveries_user_recent_idx"
  ON "notification_deliveries" ("user_id", "category", "sent_at" DESC)
  WHERE "state" = 'delivered';
