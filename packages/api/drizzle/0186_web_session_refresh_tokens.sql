CREATE TABLE IF NOT EXISTS "user_session_refresh_tokens" (
  "id" text PRIMARY KEY NOT NULL,
  "token_hash" text NOT NULL UNIQUE,
  "token_family_id" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "authenticated_at" timestamptz NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "revoked_at" timestamptz,
  "replaced_at" timestamptz,
  "reused_at" timestamptz,
  "last_used_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "user_session_refresh_tokens_token_hash_check" CHECK ("token_hash" ~ '^sha256:[0-9a-f]{64}$'),
  CONSTRAINT "user_session_refresh_tokens_expiry_check" CHECK ("expires_at" > "created_at")
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "user_session_refresh_tokens_token_hash_unique"
  ON "user_session_refresh_tokens" USING btree ("token_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_session_refresh_tokens_token_family_id_idx"
  ON "user_session_refresh_tokens" USING btree ("token_family_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_session_refresh_tokens_user_id_idx"
  ON "user_session_refresh_tokens" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_session_refresh_tokens_expires_at_idx"
  ON "user_session_refresh_tokens" USING btree ("expires_at");
