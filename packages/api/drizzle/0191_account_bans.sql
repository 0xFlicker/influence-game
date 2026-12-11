ALTER TABLE "users" ADD COLUMN "banned_at" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "banned_by_user_id" text REFERENCES "users"("id");--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ban_reason" text;--> statement-breakpoint
CREATE TABLE "banned_identities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"value" text NOT NULL,
	"user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
	"reason" text NOT NULL,
	"banned_by_user_id" text NOT NULL REFERENCES "users"("id"),
	"created_at" text DEFAULT now()::text NOT NULL,
	"provider_ban_applied_at" text,
	"revoked_at" text,
	"revoked_by_user_id" text REFERENCES "users"("id"),
	CONSTRAINT "banned_identities_kind_check" CHECK ("kind" IN ('clerk', 'privy', 'farcaster', 'email_hash')),
	CONSTRAINT "banned_identities_value_nonempty_check" CHECK (btrim("value") <> ''),
	CONSTRAINT "banned_identities_reason_nonempty_check" CHECK (btrim("reason") <> '')
);--> statement-breakpoint
CREATE UNIQUE INDEX "banned_identities_active_kind_value_unique" ON "banned_identities" ("kind", "value") WHERE "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "banned_identities_user_id_idx" ON "banned_identities" ("user_id");--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_users_claimed_handle_clear() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.handle IS NOT NULL AND NEW.handle IS NULL AND NEW.deleted_at IS NULL AND NEW.banned_at IS NULL THEN
    RAISE EXCEPTION 'a claimed users.handle cannot return to null'
      USING ERRCODE = '23514', CONSTRAINT = 'users_handle_claimed_not_null';
  END IF;
  RETURN NEW;
END;
$$;
