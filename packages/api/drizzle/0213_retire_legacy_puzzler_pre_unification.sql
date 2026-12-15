-- Retire pre-unification Puzzler matches, competitions, builds, and their
-- Puzzler-scoped runtime/audio/render records prior to the unified House
-- presentation, audio/music, thinking, and multi-model builder rollout.
-- Strictly excludes Influence and Werewolf games (`game_kind = 'puzzler'` only).
-- Idempotent when zero pre-unification Puzzler rows exist.

UPDATE "game_audio_clips"
SET "active_version_id" = NULL
WHERE "track_id" IN (
  SELECT "id" FROM "game_audio_tracks"
  WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler')
);
--> statement-breakpoint
UPDATE "game_audio_tracks"
SET "predecessor_id" = NULL
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_audio_tracks"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "puzzler_package_jobs";
--> statement-breakpoint
DELETE FROM "competition_build_events";
--> statement-breakpoint
DELETE FROM "competition_builds";
--> statement-breakpoint
DELETE FROM "puzzler_presentation_feedback";
--> statement-breakpoint
DELETE FROM "puzzler_replay_jobs";
--> statement-breakpoint
DELETE FROM "puzzler_presenter_sources";
--> statement-breakpoint
DELETE FROM "puzzler_presentation_sources";
--> statement-breakpoint
DELETE FROM "puzzler_presentation_publications";
--> statement-breakpoint
DELETE FROM "puzzler_presentation_revisions";
--> statement-breakpoint
DELETE FROM "puzzler_result_members";
--> statement-breakpoint
DELETE FROM "puzzler_results";
--> statement-breakpoint
DELETE FROM "puzzler_queries";
--> statement-breakpoint
DELETE FROM "puzzler_turns";
--> statement-breakpoint
DELETE FROM "puzzler_failures";
--> statement-breakpoint
DELETE FROM "puzzler_events";
--> statement-breakpoint
DELETE FROM "puzzler_seats";
--> statement-breakpoint
DELETE FROM "puzzler_matches";
--> statement-breakpoint
DELETE FROM "puzzler_version_publications";
--> statement-breakpoint
DELETE FROM "puzzler_version_presenters";
--> statement-breakpoint
DELETE FROM "competition_package_operations"
WHERE "version_digest" IS NOT NULL;
--> statement-breakpoint
DELETE FROM "competition_versions";
--> statement-breakpoint
DELETE FROM "competitions";
--> statement-breakpoint
UPDATE "provider_health_states"
SET "last_attempt_id" = NULL
WHERE "last_attempt_id" IN (
  SELECT "id" FROM "provider_call_attempts"
  WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler')
);
--> statement-breakpoint
UPDATE "provider_health_events"
SET "attempt_id" = NULL
WHERE "attempt_id" IN (
  SELECT "id" FROM "provider_call_attempts"
  WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler')
);
--> statement-breakpoint
DELETE FROM "provider_attempt_evidence_outbox"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "provider_call_attempts"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "provider_logical_calls"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_provider_spend_entries"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_evidence_manifest_reads"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_evidence_manifests"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_cognitive_artifact_reads"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_cognitive_artifacts"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_prompt_reuse_applied_sources"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_prompt_reuse_rollups"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_cost_reconciliations"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_cost_accounting_audit_events"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_cost_rollups"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "render_jobs"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_postgame_media_audit_events"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_postgame_media"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "visual_media_publications"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "visual_media_versions"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "visual_media_requests"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "visual_repair_jobs"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_asset_operations"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_assets"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_publications"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_turns"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_execution_states"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_transcript_states"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_completion_settlement_attempts"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_completion_settlements"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_checkpoints"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_events"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_watch_state_summaries"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_players"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "transcripts"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_results"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "agent_memories"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "game_run_owners"
WHERE "game_id" IN (SELECT "id" FROM "games" WHERE "game_kind" = 'puzzler');
--> statement-breakpoint
DELETE FROM "games"
WHERE "game_kind" = 'puzzler';
