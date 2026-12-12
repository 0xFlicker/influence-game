CREATE TABLE "game_decision_repairs" (
  "id" text PRIMARY KEY NOT NULL,
  "game_id" text NOT NULL REFERENCES "games"("id") ON DELETE CASCADE,
  "owner_epoch" text,
  "round" integer NOT NULL,
  "phase" text NOT NULL,
  "actor_id" text NOT NULL,
  "actor_name" text,
  "action" text NOT NULL,
  "reason" text NOT NULL,
  "repaired_fields" jsonb NOT NULL,
  "original_invalid_value" jsonb,
  "chosen_repair" jsonb NOT NULL,
  "model" text,
  "seed" text NOT NULL,
  "recorded_at" text NOT NULL DEFAULT now()::text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "game_decision_repairs_game_seed_unique" ON "game_decision_repairs" ("game_id", "seed");
--> statement-breakpoint
CREATE INDEX "game_decision_repairs_game_round_idx" ON "game_decision_repairs" ("game_id", "round", "recorded_at");
