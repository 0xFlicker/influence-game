LOCK TABLE "agent_profiles" IN EXCLUSIVE MODE;
LOCK TABLE "games", "game_players", "agent_moderation_reviews", "moderation_claims", "agent_screenings" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TEMPORARY TABLE "agent_profile_name_occupied_0214" (
  "normalized_name" text PRIMARY KEY
) ON COMMIT DROP;
--> statement-breakpoint
CREATE TEMPORARY TABLE "agent_profile_name_repairs_0214" (
  "profile_id" text PRIMARY KEY,
  "new_name" text NOT NULL
) ON COMMIT DROP;
--> statement-breakpoint
CREATE TEMPORARY TABLE "agent_profile_superseded_reviews_0214" (
  "review_id" text PRIMARY KEY,
  "content_revision_id" text NOT NULL,
  "profile_id" text NOT NULL
) ON COMMIT DROP;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION pg_temp.try_parse_agent_persona_0214(value text)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
AS $$
BEGIN
  RETURN value::jsonb;
EXCEPTION WHEN others THEN
  RETURN NULL;
END $$;
--> statement-breakpoint
INSERT INTO "agent_profile_name_occupied_0214" ("normalized_name") VALUES
  ('atlas'), ('vera'), ('finn'), ('mira'), ('rex'),
  ('lyra'), ('kael'), ('echo'), ('sage'), ('jace'),
  ('nyx'), ('orion'), ('zara'), ('riven'), ('luna'),
  ('thane'), ('iris'), ('cyrus'), ('wren'), ('dax'),
  ('rune'), ('vex')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "agent_profile_name_occupied_0214" ("normalized_name")
SELECT DISTINCT lower(btrim("name"))
FROM "agent_profiles"
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO "agent_profile_name_occupied_0214" ("normalized_name")
SELECT DISTINCT lower(btrim(parsed.persona->>'name'))
FROM "game_players" player
JOIN "games" game ON game."id" = player."game_id"
CROSS JOIN LATERAL (
  SELECT pg_temp.try_parse_agent_persona_0214(player."persona") AS persona
) parsed
WHERE player."agent_profile_id" IS NULL
  AND game."status" = 'waiting'
  AND game."started_at" IS NULL
  AND jsonb_typeof(parsed.persona) = 'object'
  AND nullif(btrim(parsed.persona->>'name'), '') IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DO $$
DECLARE
  profile record;
  suffix_ordinal integer;
  suffix_text text;
  candidate_name text;
BEGIN
  FOR profile IN
    WITH house_names(normalized_name, canonical_name) AS (
      VALUES
        ('atlas', 'Atlas'), ('vera', 'Vera'), ('finn', 'Finn'), ('mira', 'Mira'), ('rex', 'Rex'),
        ('lyra', 'Lyra'), ('kael', 'Kael'), ('echo', 'Echo'), ('sage', 'Sage'), ('jace', 'Jace'),
        ('nyx', 'Nyx'), ('orion', 'Orion'), ('zara', 'Zara'), ('riven', 'Riven'), ('luna', 'Luna'),
        ('thane', 'Thane'), ('iris', 'Iris'), ('cyrus', 'Cyrus'), ('wren', 'Wren'), ('dax', 'Dax'),
        ('rune', 'Rune'), ('vex', 'Vex')
    )
    SELECT
      p."id",
      house.canonical_name AS base_name
    FROM "agent_profiles" p
    JOIN house_names house
      ON house.normalized_name = lower(btrim(p."name"))
    ORDER BY house.normalized_name ASC, p."created_at" ASC, p."id" ASC
  LOOP
    suffix_ordinal := 2;

    LOOP
      suffix_text :=
        repeat('M', suffix_ordinal / 1000)
        || (ARRAY['', 'C', 'CC', 'CCC', 'CD', 'D', 'DC', 'DCC', 'DCCC', 'CM'])[((suffix_ordinal % 1000) / 100) + 1]
        || (ARRAY['', 'X', 'XX', 'XXX', 'XL', 'L', 'LX', 'LXX', 'LXXX', 'XC'])[((suffix_ordinal % 100) / 10) + 1]
        || (ARRAY['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX'])[(suffix_ordinal % 10) + 1];
      candidate_name := concat_ws(
        ' ',
        nullif(rtrim(left(profile.base_name, greatest(0, 80 - char_length(suffix_text) - 1))), ''),
        suffix_text
      );

      IF NOT EXISTS (
        SELECT 1
        FROM "agent_profile_name_occupied_0214"
        WHERE "normalized_name" = lower(btrim(candidate_name))
      ) THEN
        INSERT INTO "agent_profile_name_occupied_0214" ("normalized_name")
        VALUES (lower(btrim(candidate_name)));
        EXIT;
      END IF;

      suffix_ordinal := suffix_ordinal + 1;
    END LOOP;

    UPDATE "agent_profiles"
    SET "name" = candidate_name
    WHERE "id" = profile."id";

    INSERT INTO "agent_profile_name_repairs_0214" ("profile_id", "new_name")
    VALUES (profile."id", candidate_name);
  END LOOP;
END $$;
--> statement-breakpoint
UPDATE "game_players" player
SET "persona" = jsonb_set(
  pg_temp.try_parse_agent_persona_0214(player."persona"),
  '{name}',
  to_jsonb(repair."new_name"),
  true
)::text
FROM "agent_profile_name_repairs_0214" repair, "games" game
WHERE player."agent_profile_id" = repair."profile_id"
  AND game."id" = player."game_id"
  AND game."status" = 'waiting'
  AND game."started_at" IS NULL
  AND jsonb_typeof(pg_temp.try_parse_agent_persona_0214(player."persona")) = 'object';
--> statement-breakpoint
-- Explicitly supersede unflagged ordinary pending submissions belonging to repaired
-- profiles without mutating immutable agent_content_revisions snapshots.
WITH superseded AS (
  UPDATE "agent_moderation_reviews" review
  SET "status" = 'superseded',
      "version" = review."version" + 1
  FROM "agent_content_revisions" revision,
       "agent_profiles" profile,
       "agent_profile_name_repairs_0214" repair
  WHERE review."content_revision_id" = revision."id"
    AND revision."agent_profile_id" = profile."id"
    AND profile."id" = repair."profile_id"
    AND revision."id" IS DISTINCT FROM profile."content_revision_id"
    AND review."status" = 'pending'
    AND review."route" = 'ordinary'
    AND review."disposition" = 'allowed'
    AND NOT review."flagged"
    AND review."cycle" = 1
  RETURNING review."id" AS "review_id", review."content_revision_id", profile."id" AS "profile_id"
)
INSERT INTO "agent_profile_superseded_reviews_0214" ("review_id", "content_revision_id", "profile_id")
SELECT "review_id", "content_revision_id", "profile_id"
FROM superseded;
--> statement-breakpoint
DELETE FROM "moderation_claims"
WHERE "review_id" IN (
  SELECT "review_id"
  FROM "agent_profile_superseded_reviews_0214"
);
--> statement-breakpoint
UPDATE "agent_screenings" screening
SET "failure_code" = coalesce(screening."failure_code", 'publication_reserved_name')
WHERE screening."content_revision_id" IN (
  SELECT "content_revision_id"
  FROM "agent_profile_superseded_reviews_0214"
);
--> statement-breakpoint
-- Reconcile publication pointers on already-published repaired profiles back to their
-- published revision; unpublished profiles keep latest_content_revision_id non-null so
-- availability remains withheld until the owner submits a non-reserved name.
UPDATE "agent_profiles" profile
SET "latest_content_revision_id" = CASE
      WHEN profile."content_revision_id" IS NOT NULL THEN profile."content_revision_id"
      ELSE profile."latest_content_revision_id"
    END,
    "moderation_version" = profile."moderation_version" + 1
WHERE profile."latest_content_revision_id" IN (
  SELECT "content_revision_id"
  FROM "agent_profile_superseded_reviews_0214"
);
--> statement-breakpoint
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
  );
