CREATE TABLE IF NOT EXISTS "agent_memory_public_quote_opponents" (
  "agent_profile_id" text NOT NULL REFERENCES "agent_profiles"("id") ON DELETE CASCADE,
  "opponent_profile_id" text NOT NULL REFERENCES "agent_profiles"("id") ON DELETE CASCADE,
  CONSTRAINT "agent_memory_public_quote_opponents_pk" PRIMARY KEY ("agent_profile_id", "opponent_profile_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_memory_public_quote_opponents_opp_idx"
  ON "agent_memory_public_quote_opponents" ("opponent_profile_id");
