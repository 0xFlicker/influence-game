CREATE INDEX IF NOT EXISTS "users_created_at_idx" ON "users" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_profiles_created_at_idx" ON "agent_profiles" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_profiles_updated_at_idx" ON "agent_profiles" USING btree ("updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "account_text_operations_created_at_idx" ON "account_text_operations" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "account_text_operations_user_created_idx" ON "account_text_operations" USING btree ("user_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "anonymous_text_operations_created_at_idx" ON "anonymous_text_operations" USING btree ("created_at");
