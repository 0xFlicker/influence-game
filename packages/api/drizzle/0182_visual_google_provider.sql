ALTER TABLE "visual_render_attempts" DROP CONSTRAINT IF EXISTS "visual_render_attempts_provider_check";--> statement-breakpoint
ALTER TABLE "visual_render_attempts" ADD CONSTRAINT "visual_render_attempts_provider_check" CHECK ("provider" IN ('openai', 'xai', 'google'));
