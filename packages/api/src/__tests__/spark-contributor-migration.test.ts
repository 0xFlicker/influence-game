import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDB } from "./test-utils";
import { gameModelPolicy, sealGameModelRouting, type ModelReasoningPolicy } from "@influence/engine";

test("Spark 1.3 Contributor migration upgrades mutable preferences, waiting games, active seasons, and lifecycle defaults while preserving frozen/championship history and remaining idempotent", async () => {
  const db = await setupTestDB();
  const namespace = `spark_ember_${randomUUID().replaceAll("-", "")}`;
  const tables = [
    "games",
    "agent_profiles",
    "game_players",
    "werewolf_lobby_seats",
    "seasons",
    "app_settings",
    "championship_matches",
    "championship_match_attempts",
  ];
  let migration = await Bun.file(new URL("../../drizzle/0213_upgrade_muse_spark_1_3_contributor_to_ember_1_1.sql", import.meta.url)).text();
  for (const table of tables) migration = migration.replaceAll(`"${table}"`, `"${namespace}"."${table}"`);

  const choice = (model: string, reasoningPolicy: ModelReasoningPolicy = "high") => ({ catalogId: model, reasoningPolicy });
  const old = choice("meta-muse:muse-spark-1.3-contributor");
  const upgraded = choice("meta-muse:muse-ember-1.1");
  const routing = {
    version: 1,
    defaultManifest: [old, { ...choice("meta-muse:muse-ember-1.1", "low"), maxCallsPerGame: 3 }, { ...choice("openai:gpt-6-luna", "medium"), maxCallsPerGame: 7 }],
    houseManifest: [old],
    overrides: { override: choice("meta-muse:muse-spark-1.3-contributor", "low") },
    excludedCatalogIds: ["meta-muse:muse-ember-1.1", "meta-muse:muse-spark-1.3-contributor", "katana:kimi-k3"],
  };
  const config = { modelRouting: routing, modelSelection: old, providerManifest: [old], unrelated: "meta-muse:muse-spark-1.3-contributor" };
  const excludedOnlyConfig = {
    modelRouting: {
      version: 1,
      defaultManifest: [choice("openai:gpt-6-luna", "medium")],
      houseManifest: [choice("openai:gpt-6-luna", "medium")],
      overrides: {},
      excludedCatalogIds: ["meta-muse:muse-spark-1.3-contributor", "meta-muse:muse-ember-1.1"],
    },
  };

  await db.execute(sql.raw(`CREATE SCHEMA "${namespace}";
    CREATE TABLE "${namespace}"."games" (id text PRIMARY KEY, status text, config text);
    CREATE TABLE "${namespace}"."agent_profiles" (id text PRIMARY KEY, model_preference jsonb);
    CREATE TABLE "${namespace}"."game_players" (id text PRIMARY KEY, game_id text, model_preference jsonb);
    CREATE TABLE "${namespace}"."werewolf_lobby_seats" (id text PRIMARY KEY, game_id text, model_preference jsonb);
    CREATE TABLE "${namespace}"."seasons" (id text PRIMARY KEY, status text, model_manifest jsonb);
    CREATE TABLE "${namespace}"."app_settings" (key text PRIMARY KEY, value text);
    CREATE TABLE "${namespace}"."championship_matches" (id text PRIMARY KEY, game_id text);
    CREATE TABLE "${namespace}"."championship_match_attempts" (game_id text PRIMARY KEY);`));

  const table = (name: string) => sql.raw(`"${namespace}"."${name}"`);
  const snapshot = async () => {
    const result: Record<string, unknown[]> = {};
    for (const name of tables) result[name] = [...await db.execute(sql`SELECT * FROM ${table(name)} ORDER BY 1`)];
    return result;
  };
  const apply = async () => db.transaction(async tx => {
    for (const statement of migration.split("--> statement-breakpoint")) await tx.execute(sql.raw(statement));
  });

  try {
    for (const [id, status] of [
      ["waiting", "waiting"],
      ["waitingExcludedOnly", "waiting"],
      ["waitingSeatConflict", "waiting"],
      ["running", "in_progress"],
      ["done", "completed"],
      ["paused", "suspended"],
      ["sealed", "waiting"],
      ["frozenOnly", "waiting"],
      ["champMatch", "waiting"],
      ["champAttempt", "waiting"],
    ]) {
      const stored = id === "frozenOnly"
        ? { modelRouting: { ...routing, frozenRoutes: {} } }
        : id === "sealed"
          ? { modelRouting: { ...routing, contestants: {} } }
          : id === "waitingExcludedOnly" || id === "waitingSeatConflict"
            ? excludedOnlyConfig
            : config;
      await db.execute(sql`INSERT INTO ${table("games")} VALUES (${id}, ${status}, ${JSON.stringify(stored)})`);
      for (const name of ["game_players", "werewolf_lobby_seats"]) {
        const seatPref = id === "waitingExcludedOnly" ? choice("openai:gpt-6-luna", "medium") : old;
        await db.execute(sql`INSERT INTO ${table(name)} VALUES (${id}, ${id}, ${JSON.stringify(seatPref)}::jsonb)`);
      }
    }
    await db.execute(sql`INSERT INTO ${table("championship_matches")} VALUES ('m1', 'champMatch')`);
    await db.execute(sql`INSERT INTO ${table("championship_match_attempts")} VALUES ('champAttempt')`);

    await db.execute(sql`INSERT INTO ${table("agent_profiles")} VALUES ('spark-high', ${JSON.stringify(old)}::jsonb)`);
    await db.execute(sql`INSERT INTO ${table("agent_profiles")} VALUES ('spark-low', ${JSON.stringify(choice("meta-muse:muse-spark-1.3-contributor", "low"))}::jsonb)`);
    await db.execute(sql`INSERT INTO ${table("agent_profiles")} VALUES ('default-agent', '"default"'::jsonb)`);
    await db.execute(sql`INSERT INTO ${table("agent_profiles")} VALUES ('other-agent', ${JSON.stringify(choice("openai:gpt-6-luna", "medium"))}::jsonb)`);

    await db.execute(sql`INSERT INTO ${table("seasons")} VALUES ('s-active', 'active', ${JSON.stringify([old, choice("meta-muse:muse-ember-1.1", "low")])}::jsonb)`);
    await db.execute(sql`INSERT INTO ${table("seasons")} VALUES ('s-final', 'final', ${JSON.stringify([old])}::jsonb)`);

    const lifecycleSettings = {
      cutoffs: { "openai:gpt-5-nano": { cutoffDate: "2026-12-01", replacementCatalogId: "openai:gpt-6-luna", approvedAt: "2026-11-24T00:00:00Z", approvedBy: "admin", previewId: "p1" } },
      defaultManifest: [old, { ...choice("meta-muse:muse-ember-1.1", "low"), maxCallsPerGame: 5 }, { ...choice("openai:gpt-6-luna", "medium"), maxCallsPerGame: 10 }],
    };
    await db.execute(sql`INSERT INTO ${table("app_settings")} VALUES ('model_lifecycle', ${JSON.stringify(lifecycleSettings)})`);
    await db.execute(sql`INSERT INTO ${table("app_settings")} VALUES ('unrelated_setting', ${JSON.stringify({ model: "meta-muse:muse-spark-1.3-contributor" })})`);

    const before = await snapshot();
    await apply();
    const after = await snapshot();

    const mutableGameIds = new Set(["waiting", "waitingSeatConflict"]);
    for (const name of ["games", "game_players", "werewolf_lobby_seats"]) {
      for (const row of before[name] as Array<{ id: string }>) {
        if (!mutableGameIds.has(row.id)) expect(after[name]).toContainEqual(row);
      }
    }

    const games = new Map((after.games as Array<{ id: string; config: string }>).map(row => [row.id, JSON.parse(row.config)]));
    const updated = games.get("waiting");
    expect(updated.unrelated).toBe(config.unrelated);
    expect(updated.modelSelection).toEqual(upgraded);
    expect(updated.providerManifest).toEqual([upgraded]);
    expect(updated.modelRouting.defaultManifest).toEqual([upgraded, { ...choice("openai:gpt-6-luna", "medium"), maxCallsPerGame: 7 }]);
    expect(updated.modelRouting.houseManifest).toEqual([upgraded]);
    expect(updated.modelRouting.overrides.override).toEqual(choice("meta-muse:muse-ember-1.1", "low"));
    // Ember 1.1 exclusion cleared because route/seats now use Ember 1.1, while historical Spark Contributor exclusion stays intact.
    expect(updated.modelRouting.excludedCatalogIds).toEqual(["meta-muse:muse-spark-1.3-contributor", "katana:kimi-k3"]);
    expect(() => sealGameModelRouting(gameModelPolicy(updated), [{ id: "override" }])).not.toThrow();

    // Waiting game with no Spark Contributor routes/seats preserves both exclusions untouched.
    expect(games.get("waitingExcludedOnly").modelRouting.excludedCatalogIds).toEqual(["meta-muse:muse-spark-1.3-contributor", "meta-muse:muse-ember-1.1"]);

    // Waiting game where only an enrolled seat upgraded to Ember 1.1 clears Ember 1.1 exclusion so the lobby can seal cleanly.
    const seatConflict = games.get("waitingSeatConflict");
    expect(seatConflict.modelRouting.excludedCatalogIds).toEqual(["meta-muse:muse-spark-1.3-contributor"]);
    expect(() => sealGameModelRouting(gameModelPolicy(seatConflict), [{ id: "waitingSeatConflict", preference: upgraded }])).not.toThrow();

    for (const name of ["game_players", "werewolf_lobby_seats"]) {
      expect(after[name]).toContainEqual({ id: "waiting", game_id: "waiting", model_preference: upgraded });
      expect(after[name]).toContainEqual({ id: "waitingSeatConflict", game_id: "waitingSeatConflict", model_preference: upgraded });
    }

    const profiles = new Map((after.agent_profiles as Array<{ id: string; model_preference: unknown }>).map(row => [row.id, row.model_preference]));
    expect(profiles.get("spark-high")).toEqual(upgraded);
    expect(profiles.get("spark-low")).toEqual(choice("meta-muse:muse-ember-1.1", "low"));
    expect(profiles.get("default-agent")).toBe("default");
    expect(profiles.get("other-agent")).toEqual(choice("openai:gpt-6-luna", "medium"));

    const seasons = new Map((after.seasons as Array<{ id: string; model_manifest: unknown }>).map(row => [row.id, row.model_manifest]));
    expect(seasons.get("s-active")).toEqual([upgraded]);
    expect(seasons.get("s-final")).toEqual([old]);

    const settings = new Map((after.app_settings as Array<{ key: string; value: string }>).map(row => [row.key, JSON.parse(row.value)]));
    expect(settings.get("model_lifecycle")).toEqual({
      cutoffs: lifecycleSettings.cutoffs,
      defaultManifest: [upgraded, { ...choice("openai:gpt-6-luna", "medium"), maxCallsPerGame: 10 }],
    });
    expect(settings.get("unrelated_setting")).toEqual({ model: "meta-muse:muse-spark-1.3-contributor" });

    // Idempotent on re-run.
    await apply();
    expect(await snapshot()).toEqual(after);
  } finally {
    await db.execute(sql.raw(`DROP SCHEMA "${namespace}" CASCADE`));
  }
});
