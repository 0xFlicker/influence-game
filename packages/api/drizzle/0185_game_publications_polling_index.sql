ALTER TABLE "game_publications" ADD COLUMN IF NOT EXISTS "mutation_xid" xid8 NOT NULL DEFAULT pg_current_xact_id();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "game_publications_stamp_mutation_xid"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.mutation_xid := pg_current_xact_id();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "game_publications_stamp_mutation_xid_trg" ON "game_publications";
--> statement-breakpoint
CREATE TRIGGER "game_publications_stamp_mutation_xid_trg"
  BEFORE INSERT OR UPDATE ON "game_publications"
  FOR EACH ROW
  EXECUTE FUNCTION "game_publications_stamp_mutation_xid"();
--> statement-breakpoint
DROP INDEX IF EXISTS "game_publications_available_idx";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "game_publications_game_sequence_available_idx"
  ON "game_publications" USING btree ("game_id", "publication_sequence", "available_at")
  WHERE "available_at" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "game_publications_mutation_xid_idx"
  ON "game_publications" USING btree ("mutation_xid", "game_id", "available_at")
  WHERE "available_at" IS NOT NULL;
