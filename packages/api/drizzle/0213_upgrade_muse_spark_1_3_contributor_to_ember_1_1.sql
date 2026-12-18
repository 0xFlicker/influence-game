-- Upgrade mutable Meta Muse Spark 1.3 Contributor selections to Meta Muse
-- Ember 1.1 ahead of Meta's 2026-12-16 Contributor mode retirement. Accepted
-- events, provider evidence, championship games, frozen running/completed
-- games, and their seat snapshots retain their actual routes.
LOCK TABLE "games", "agent_profiles", "game_players", "werewolf_lobby_seats", "seasons", "app_settings" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE FUNCTION pg_temp.upgrade_spark_contributor_selection(value jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  result jsonb;
  child jsonb;
  item record;
  seen text[] := ARRAY[]::text[];
  identity text;
BEGIN
  IF jsonb_typeof(value) = 'string' THEN
    IF value #>> '{}' = 'meta-muse:muse-spark-1.3-contributor' THEN
      RETURN to_jsonb('meta-muse:muse-ember-1.1'::text);
    END IF;
  ELSIF jsonb_typeof(value) = 'object' THEN
    result := '{}'::jsonb;
    FOR item IN SELECT key, val FROM jsonb_each(value) AS fields(key, val) LOOP
      -- An exclusion on Spark Contributor must not become an exclusion on Ember 1.1.
      IF item.key = 'excludedCatalogIds' THEN
        result := result || jsonb_build_object(item.key, item.val);
      ELSE
        result := result || jsonb_build_object(item.key, pg_temp.upgrade_spark_contributor_selection(item.val));
      END IF;
    END LOOP;
    RETURN result;
  ELSIF jsonb_typeof(value) = 'array' THEN
    result := '[]'::jsonb;
    FOR item IN SELECT val FROM jsonb_array_elements(value) AS items(val) LOOP
      child := pg_temp.upgrade_spark_contributor_selection(item.val);
      identity := CASE WHEN jsonb_typeof(child) = 'string' THEN child #>> '{}' ELSE child->>'catalogId' END;
      -- When Spark Contributor and Ember 1.1 collapse to one route, keep the
      -- earliest entry and its reasoning/budget. Never increase a fallback
      -- allowance during cutover.
      IF identity IS NULL OR NOT identity = ANY(seen) THEN
        result := result || jsonb_build_array(child);
        IF identity IS NOT NULL THEN seen := array_append(seen, identity); END IF;
      END IF;
    END LOOP;
    RETURN result;
  END IF;
  RETURN value;
END;
$$;
--> statement-breakpoint
UPDATE "agent_profiles"
SET model_preference = pg_temp.upgrade_spark_contributor_selection(model_preference)
WHERE model_preference IS DISTINCT FROM pg_temp.upgrade_spark_contributor_selection(model_preference);
--> statement-breakpoint
UPDATE "game_players" AS seat
SET model_preference = pg_temp.upgrade_spark_contributor_selection(seat.model_preference)
FROM "games" AS game
WHERE seat.game_id = game.id AND game.status = 'waiting'
  AND NOT (game.config::jsonb->'modelRouting' ? 'contestants') IS TRUE
  AND NOT (game.config::jsonb->'modelRouting' ? 'frozenRoutes') IS TRUE
  AND NOT EXISTS (SELECT 1 FROM "championship_matches" WHERE game_id = game.id)
  AND NOT EXISTS (SELECT 1 FROM "championship_match_attempts" WHERE game_id = game.id)
  AND seat.model_preference IS DISTINCT FROM pg_temp.upgrade_spark_contributor_selection(seat.model_preference);
--> statement-breakpoint
UPDATE "werewolf_lobby_seats" AS seat
SET model_preference = pg_temp.upgrade_spark_contributor_selection(seat.model_preference)
FROM "games" AS game
WHERE seat.game_id = game.id AND game.status = 'waiting'
  AND NOT (game.config::jsonb->'modelRouting' ? 'contestants') IS TRUE
  AND NOT (game.config::jsonb->'modelRouting' ? 'frozenRoutes') IS TRUE
  AND NOT EXISTS (SELECT 1 FROM "championship_matches" WHERE game_id = game.id)
  AND NOT EXISTS (SELECT 1 FROM "championship_match_attempts" WHERE game_id = game.id)
  AND seat.model_preference IS DISTINCT FROM pg_temp.upgrade_spark_contributor_selection(seat.model_preference);
--> statement-breakpoint
UPDATE "games" AS game
SET config = (
  SELECT jsonb_object_agg(key, CASE WHEN key IN ('modelSelection', 'providerManifest', 'modelRouting')
    THEN pg_temp.upgrade_spark_contributor_selection(value) ELSE value END)::text
  FROM jsonb_each(game.config::jsonb)
)
WHERE status = 'waiting'
  AND NOT (config::jsonb->'modelRouting' ? 'contestants') IS TRUE
  AND NOT (config::jsonb->'modelRouting' ? 'frozenRoutes') IS TRUE
  AND NOT EXISTS (SELECT 1 FROM "championship_matches" WHERE game_id = game.id)
  AND NOT EXISTS (SELECT 1 FROM "championship_match_attempts" WHERE game_id = game.id)
  AND EXISTS (SELECT 1 FROM jsonb_each(game.config::jsonb) WHERE key IN ('modelSelection', 'providerManifest', 'modelRouting')
    AND value IS DISTINCT FROM pg_temp.upgrade_spark_contributor_selection(value));
--> statement-breakpoint
-- Explicit enrolled choices take precedence if a waiting lobby excluded Ember 1.1.
UPDATE "games" AS game
SET config = jsonb_set(config::jsonb, '{modelRouting,excludedCatalogIds}', (
  SELECT coalesce(jsonb_agg(exclusion), '[]'::jsonb)
  FROM jsonb_array_elements(config::jsonb #> '{modelRouting,excludedCatalogIds}') AS exclusions(exclusion)
  WHERE exclusion #>> '{}' <> 'meta-muse:muse-ember-1.1'
    OR (NOT jsonb_path_query_array(config::jsonb->'modelRouting', '$.**.catalogId') @> jsonb_build_array(exclusion)
      AND NOT EXISTS (SELECT 1 FROM "game_players" WHERE game_id = game.id AND model_preference->'catalogId' = exclusion)
      AND NOT EXISTS (SELECT 1 FROM "werewolf_lobby_seats" WHERE game_id = game.id AND model_preference->'catalogId' = exclusion))
))::text
WHERE status = 'waiting'
  AND NOT (config::jsonb->'modelRouting' ? 'contestants') IS TRUE
  AND NOT (config::jsonb->'modelRouting' ? 'frozenRoutes') IS TRUE
  AND NOT EXISTS (SELECT 1 FROM "championship_matches" WHERE game_id = game.id)
  AND NOT EXISTS (SELECT 1 FROM "championship_match_attempts" WHERE game_id = game.id)
  AND jsonb_typeof(config::jsonb #> '{modelRouting,excludedCatalogIds}') = 'array'
  AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(config::jsonb #> '{modelRouting,excludedCatalogIds}') AS exclusions(id)
    WHERE id = 'meta-muse:muse-ember-1.1')
  AND (jsonb_path_query_array(config::jsonb->'modelRouting', '$.**.catalogId') @> jsonb_build_array('meta-muse:muse-ember-1.1'::text)
    OR EXISTS (SELECT 1 FROM "game_players" WHERE game_id = game.id AND model_preference->>'catalogId' = 'meta-muse:muse-ember-1.1')
    OR EXISTS (SELECT 1 FROM "werewolf_lobby_seats" WHERE game_id = game.id AND model_preference->>'catalogId' = 'meta-muse:muse-ember-1.1'));
--> statement-breakpoint
UPDATE "seasons"
SET model_manifest = pg_temp.upgrade_spark_contributor_selection(model_manifest)
WHERE status = 'active'
  AND model_manifest IS NOT NULL
  AND model_manifest IS DISTINCT FROM pg_temp.upgrade_spark_contributor_selection(model_manifest);
--> statement-breakpoint
UPDATE "app_settings"
SET value = jsonb_set(
  value::jsonb,
  '{defaultManifest}',
  pg_temp.upgrade_spark_contributor_selection(value::jsonb->'defaultManifest')
)::text
WHERE key = 'model_lifecycle'
  AND jsonb_typeof(value::jsonb->'defaultManifest') = 'array'
  AND value::jsonb->'defaultManifest' IS DISTINCT FROM pg_temp.upgrade_spark_contributor_selection(value::jsonb->'defaultManifest');
--> statement-breakpoint
DROP FUNCTION pg_temp.upgrade_spark_contributor_selection(jsonb);
