ALTER TABLE "werewolf_turns" ADD COLUMN "recalled_mode" text;
--> statement-breakpoint
ALTER TABLE "werewolf_turns" ADD COLUMN "recalled_event_sequences" integer[];
--> statement-breakpoint
ALTER TABLE "werewolf_turns" ADD CONSTRAINT "werewolf_turns_recall_state_check" CHECK (
  ("recalled_mode" IS NULL) = ("recalled_event_sequences" IS NULL)
  AND ("recalled_mode" IS NULL OR "recalled_mode" IN ('external', 'local_fallback'))
);
