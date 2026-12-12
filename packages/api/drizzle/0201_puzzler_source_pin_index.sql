ALTER TABLE puzzler_presentation_sources ADD COLUMN source_digest text;
--> statement-breakpoint
CREATE INDEX puzzler_source_pin_idx ON puzzler_presentation_sources (game_id, audience_key, version_digest, source_digest, source_head);
