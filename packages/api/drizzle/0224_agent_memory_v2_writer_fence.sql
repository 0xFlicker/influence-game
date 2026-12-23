ALTER TABLE "agent_memory_notebooks"
  ADD COLUMN IF NOT EXISTS "v2_write_seq" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE "agent_memory_notebooks"
  SET "v2_write_seq" = 1
  WHERE "v2_write_seq" = 0;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "enforce_agent_memory_v2_writer"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."v2_write_seq" < 1 THEN
      RAISE EXCEPTION 'agent_memory_v2_writer_required: legacy v1 writer cannot insert notebook row'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW."v2_write_seq" <= OLD."v2_write_seq" THEN
      RAISE EXCEPTION 'agent_memory_v2_writer_required: legacy v1 writer cannot overwrite v2 notebook row'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "agent_memory_notebooks_v2_writer_fence" ON "agent_memory_notebooks";
--> statement-breakpoint
CREATE TRIGGER "agent_memory_notebooks_v2_writer_fence"
  BEFORE INSERT OR UPDATE ON "agent_memory_notebooks"
  FOR EACH ROW
  EXECUTE FUNCTION "enforce_agent_memory_v2_writer"();
