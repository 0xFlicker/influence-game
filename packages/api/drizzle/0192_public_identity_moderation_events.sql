CREATE TABLE "public_identity_moderation_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
	"surface" text NOT NULL,
	"outcome" text NOT NULL,
	"attempted_display_name" text,
	"attempted_handle" text,
	"flagged_categories" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"max_category_score" double precision,
	"failure_reason" text,
	"created_at" text DEFAULT now()::text NOT NULL,
	CONSTRAINT "public_identity_moderation_events_surface_check" CHECK ("surface" IN ('signup_gate', 'onboarding', 'profile_edit')),
	CONSTRAINT "public_identity_moderation_events_outcome_check" CHECK ("outcome" IN ('rejected', 'unavailable'))
);--> statement-breakpoint
CREATE INDEX "public_identity_moderation_events_created_at_idx" ON "public_identity_moderation_events" ("created_at", "id");--> statement-breakpoint
CREATE INDEX "public_identity_moderation_events_user_id_created_at_idx" ON "public_identity_moderation_events" ("user_id", "created_at");
