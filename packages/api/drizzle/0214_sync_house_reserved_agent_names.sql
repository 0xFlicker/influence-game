ALTER TABLE "agent_profiles"
  DROP CONSTRAINT IF EXISTS "agent_profiles_name_not_house_reserved";
--> statement-breakpoint
ALTER TABLE "agent_profiles"
  ADD CONSTRAINT "agent_profiles_name_not_house_reserved"
  CHECK (
    lower(btrim("name")) NOT IN (
      'atlas', 'vera', 'finn', 'mira', 'rex',
      'lyra', 'kael', 'echo', 'sage', 'jace',
      'nyx', 'orion', 'zara', 'riven', 'luna',
      'thane', 'iris', 'cyrus', 'wren', 'dax',
      'rune', 'vex'
    )
  ) NOT VALID;
