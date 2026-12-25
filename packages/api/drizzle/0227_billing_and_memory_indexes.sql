-- Additive indexes for Agent Brain compaction worker claim, account deletion/ban
-- teardown, and FK cascade/set-null scans (G-MEM-010).
CREATE INDEX IF NOT EXISTS "agent_memory_compaction_jobs_game_id_idx"
  ON "agent_memory_compaction_jobs" ("game_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_compaction_jobs_owner_status_idx"
  ON "agent_memory_compaction_jobs" ("owner_user_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_compaction_jobs_claimable_created_idx"
  ON "agent_memory_compaction_jobs" ("created_at")
  WHERE "status" IN ('queued', 'processing');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_notebooks_last_compacted_game_idx"
  ON "agent_memory_notebooks" ("last_compacted_game_id")
  WHERE "last_compacted_game_id" IS NOT NULL;
