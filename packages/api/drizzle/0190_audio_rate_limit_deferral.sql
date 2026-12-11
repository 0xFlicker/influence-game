ALTER TABLE "game_audio_tracks" ADD COLUMN "retry_after_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "game_audio_clips" ADD COLUMN "rate_limit_retries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "game_audio_clips" ADD CONSTRAINT "audio_clips_rate_limit_retries" CHECK ("rate_limit_retries" >= 0);
