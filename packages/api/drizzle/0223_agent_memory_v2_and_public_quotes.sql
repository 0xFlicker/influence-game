ALTER TABLE "agent_profiles" ADD COLUMN IF NOT EXISTS "memory_auto_apply" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD COLUMN IF NOT EXISTS "public_impressions_enabled" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_memory_notebooks" ADD COLUMN IF NOT EXISTS "pending_influence_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_memory_notebooks" ADD COLUMN IF NOT EXISTS "pending_werewolf_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_learning_reviews" ADD COLUMN IF NOT EXISTS "included_memory_note_ids" jsonb;
