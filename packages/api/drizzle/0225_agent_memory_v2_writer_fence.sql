ALTER TABLE "agent_memory_notebooks"
  ADD COLUMN IF NOT EXISTS "v2_write_seq" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "enforce_agent_memory_v2_writer"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- Untouched legacy v1 rows (OLD.v2_write_seq = 0) remain writable by in-flight v1 workers
  -- during migration-first rollouts so queued paid jobs never exhaust retries before v2 compute deploys (F-018).
  -- Once v2 writes a notebook (OLD.v2_write_seq >= 1), any legacy writer omitting v2_write_seq advancement
  -- is atomically rejected to prevent erasing v2 pending notes, public quotes, or counts (F-014).
  IF OLD."v2_write_seq" >= 1 AND NEW."v2_write_seq" <= OLD."v2_write_seq" THEN
    RAISE EXCEPTION 'agent_memory_v2_writer_required: legacy v1 writer cannot overwrite v2 notebook row'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "agent_memory_notebooks_v2_writer_fence" ON "agent_memory_notebooks";
--> statement-breakpoint
-- Scoped strictly to protected notebook/version/count columns so PostgreSQL ON DELETE SET NULL
-- on last_compacted_game_id succeeds cleanly when deleting a referenced game (F-017).
CREATE TRIGGER "agent_memory_notebooks_v2_writer_fence"
  BEFORE UPDATE OF "version", "compacted_game_count", "pending_influence_count", "pending_werewolf_count", "notebook_object", "v2_write_seq"
  ON "agent_memory_notebooks"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_agent_memory_v2_writer"();
