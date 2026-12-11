ALTER TABLE "game_audio_tracks" ADD COLUMN "gemini_delivery_mode" text DEFAULT 'flex' NOT NULL;--> statement-breakpoint
ALTER TABLE "game_audio_tracks" ADD COLUMN "gemini_batch_state" jsonb;--> statement-breakpoint
ALTER TABLE "game_audio_tracks" ADD CONSTRAINT "audio_tracks_gemini_delivery_mode" CHECK ("gemini_delivery_mode" in ('flex','flex_fallback','standard','batch'));
