import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { setupTestDB } from "./test-utils";
import { gameModelPolicy, sealGameModelRouting } from "@influence/engine";

test("Ember 1.1 migration upgrades mutable agent preferences, waiting games, and active seasons while preserving frozen/championship history and remaining idempotent", async () => {
  const db = await setupTestDB();
  const namespace = `ember_${randomUUID().replaceAll("-", "")}`;
  const tables = [
    "games",
    "agent_profiles",
    "game_players",
    "werewolf_lobby_seats",
    "seasons",
    "championship_matches",
    "championship_match_attempts",
  ];
  let migration = await Bun.file(new URL("../../drizzle/0188_upgrade_muse_ember_1_1.sql", import.meta.url)).text();
  for (const table of tables) migration = migration.replaceAll(`"${table}"`, `"${namespace}"."${table}"`);

  const choice = (model: string, reasoningPolicy = "high") => ({ catalogId: model, reasoningPolicy });
  const old = choice("meta-muse:muse-ember-1.0");
  const upgraded = choice("meta-muse:muse-ember-1.1");
  const routing = {
    version: 1,
    defaultManifest: [old, { ...choice("meta-muse:muse-ember-1.1", "low"), maxCallsPerGame: 3 }, { ...choice("openai:gpt-6-luna", "medium"), maxCallsPerGame: 7 }],
    houseManifest: [old],
    overrides: { override: choice("meta-muse:muse-ember-1.0", "low") },
    excludedCatalogIds: ["meta-muse:muse-ember-1.1", "katana:kimi-k3"],
  };
  const config = { modelRouting: routing, modelSelection: old, providerManifest: [old], unrelated: "meta-muse:muse-ember-1.0" };

  await db.execute(sql.raw(`CREATE SCHEMA "${namespace}";
    CREATE TABLE "${namespace}"."games" (id text PRIMARY KEY, status text, config text);
    CREATE TABLE "${namespace}"."agent_profiles" (id text PRIMARY KEY, model_preference jsonb);
    CREATE TABLE "${namespace}"."game_players" (id text PRIMARY KEY, game_id text, model_preference jsonb);
    CREATE TABLE "${namespace}"."werewolf_lobby_seats" (id text PRIMARY KEY, game_id text, model_preference jsonb);
    CREATE TABLE "${namespace}"."seasons" (id text PRIMARY KEY, status text, model_manifest jsonb);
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
          : config;
      await db.execute(sql`INSERT INTO ${table("games")} VALUES (${id}, ${status}, ${JSON.stringify(stored)})`);
      for (const name of ["game_players", "werewolf_lobby_seats"]) {
        await db.execute(sql`INSERT INTO ${table(name)} VALUES (${id}, ${id}, ${JSON.stringify(old)}::jsonb)`);
      }
    }
    await db.execute(sql`INSERT INTO ${table("championship_matches")} VALUES ('m1', 'champMatch')`);
    await db.execute(sql`INSERT INTO ${table("championship_match_attempts")} VALUES ('champAttempt')`);

    await db.execute(sql`INSERT INTO ${table("agent_profiles")} VALUES ('ember-high', ${JSON.stringify(old)}::jsonb)`);
    await db.execute(sql`INSERT INTO ${table("agent_profiles")} VALUES ('ember-low', ${JSON.stringify(choice("meta-muse:muse-ember-1.0", "low"))}::jsonb)`);
    await db.execute(sql`INSERT INTO ${table("agent_profiles")} VALUES ('default-agent', '"default"'::jsonb)`);
    await db.execute(sql`INSERT INTO ${table("agent_profiles")} VALUES ('other-agent', ${JSON.stringify(choice("openai:gpt-6-luna", "medium"))}::jsonb)`);

    await db.execute(sql`INSERT INTO ${table("seasons")} VALUES ('s-active', 'active', ${JSON.stringify([old, choice("meta-muse:muse-ember-1.1", "low")])}::jsonb)`);
    await db.execute(sql`INSERT INTO ${table("seasons")} VALUES ('s-final', 'final', ${JSON.stringify([old])}::jsonb)`);

    const before = await snapshot();
    await apply();
    const after = await snapshot();

    for (const name of ["games", "game_players", "werewolf_lobby_seats"]) {
      for (const row of before[name] as Array<{ id: string }>) {
        if (row.id !== "waiting") expect(after[name]).toContainEqual(row);
      }
    }

    const games = await db.execute<{ config: string }>(sql`SELECT config FROM ${table("games")} WHERE id = 'waiting'`);
    const updated = JSON.parse(games[0]!.config);
    expect(updated.unrelated).toBe(config.unrelated);
    expect(updated.modelSelection).toEqual(upgraded);
    expect(updated.providerManifest).toEqual([upgraded]);
    expect(updated.modelRouting.defaultManifest).toEqual([upgraded, { ...choice("openai:gpt-6-luna", "medium"), maxCallsPerGame: 7 }]);
    expect(updated.modelRouting.houseManifest).toEqual([upgraded]);
    expect(updated.modelRouting.overrides.override).toEqual(choice("meta-muse:muse-ember-1.1", "low"));
    expect(updated.modelRouting.excludedCatalogIds).toEqual(["katana:kimi-k3"]);
    expect(() => sealGameModelRouting(gameModelPolicy(updated), [{ id: "override" }])).not.toThrow();

    for (const name of ["game_players", "werewolf_lobby_seats"]) {
      expect(after[name]).toContainEqual({ id: "waiting", game_id: "waiting", model_preference: upgraded });
    }

    const profiles = new Map((after.agent_profiles as Array<{ id: string; model_preference: unknown }>).map(row => [row.id, row.model_preference]));
    expect(profiles.get("ember-high")).toEqual(upgraded);
    expect(profiles.get("ember-low")).toEqual(choice("meta-muse:muse-ember-1.1", "low"));
    expect(profiles.get("default-agent")).toBe("default");
    expect(profiles.get("other-agent")).toEqual(choice("openai:gpt-6-luna", "medium"));

    const seasons = new Map((after.seasons as Array<{ id: string; model_manifest: unknown }>).map(row => [row.id, row.model_manifest]));
    expect(seasons.get("s-active")).toEqual([upgraded]);
    expect(seasons.get("s-final")).toEqual([old]);

    // Idempotent on re-run.
    await apply();
    expect(await snapshot()).toEqual(after);
  } finally {
    await db.execute(sql.raw(`DROP SCHEMA "${namespace}" CASCADE`));
  }
});
