ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "provider_safety_id" text NOT NULL DEFAULT ('u_' || replace(gen_random_uuid()::text, '-', ''));
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "users_provider_safety_id_unique"
  ON "users" USING btree ("provider_safety_id");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'users_provider_safety_id_check'
  ) THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "users_provider_safety_id_check"
      CHECK ("provider_safety_id" ~ '^u_[a-f0-9]{32}$');
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "anonymous_text_operations"
  ADD COLUMN IF NOT EXISTS "provider_safety_id" text;
