import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { HOUSE_AGENT_NAMES, HOUSE_CAST, isReservedHouseAgentName } from "@influence/engine";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { inspectReleaseMigrationFiles } from "../db/migrate.js";
import { agentProfiles } from "../db/schema.js";
import {
  ALL_AGENT_ARCHETYPE_KEYS,
  ALL_AGENT_ARCHETYPES,
  HOUSE_ONLY_AGENT_ARCHETYPES,
  USER_SELECTABLE_AGENT_ARCHETYPE_KEYS,
  USER_SELECTABLE_AGENT_ARCHETYPES,
  formatUserSelectableAgentArchetypeKeys,
  getUserSelectableAgentArchetype,
  isUserSelectableAgentArchetype,
} from "../services/agent-archetypes.js";
import { isReservedAgentProfileName } from "../services/agent-profile-names.js";

function extractQuotedLiterals(sqlText: string): string[] {
  return [...sqlText.matchAll(/'([^']+)'/g)].map((match) => match[1]!).sort();
}

describe("agent archetype catalog", () => {
  test("defines the current user-selectable profile archetypes", () => {
    expect(USER_SELECTABLE_AGENT_ARCHETYPE_KEYS).toEqual([
      "honest",
      "strategic",
      "deceptive",
      "paranoid",
      "social",
      "aggressive",
      "loyalist",
      "observer",
      "diplomat",
      "wildcard",
      "contrarian",
      "provocateur",
      "martyr",
    ]);
    expect(USER_SELECTABLE_AGENT_ARCHETYPE_KEYS).not.toContain("broker");
  });

  test("keeps validation and display text on the same keys", () => {
    expect(formatUserSelectableAgentArchetypeKeys()).toBe(
      USER_SELECTABLE_AGENT_ARCHETYPE_KEYS.join(", "),
    );

    for (const archetype of USER_SELECTABLE_AGENT_ARCHETYPES) {
      expect(isUserSelectableAgentArchetype(archetype.key)).toBe(true);
      expect(getUserSelectableAgentArchetype(archetype.key)).toEqual(archetype);
      expect(archetype.label).toBeTruthy();
      expect(archetype.description).toBeTruthy();
      expect(archetype.creationHint).toBeTruthy();
      expect(archetype.strategyHint).toBeTruthy();
    }

    expect(isUserSelectableAgentArchetype("broker")).toBe(false);
    expect(getUserSelectableAgentArchetype("broker")).toBeNull();
  });

  test("includes House-only archetypes in ALL_AGENT_ARCHETYPES in exact sync with HOUSE_CAST", () => {
    expect(ALL_AGENT_ARCHETYPES).toHaveLength(14);
    expect(HOUSE_ONLY_AGENT_ARCHETYPES.map((archetype) => archetype.key)).toEqual(["broker"]);
    expect([...ALL_AGENT_ARCHETYPE_KEYS].sort()).toEqual(
      HOUSE_CAST.map((member) => member.personality).sort(),
    );

    for (const archetype of ALL_AGENT_ARCHETYPES) {
      expect(archetype.houseOnly).toBe(!isUserSelectableAgentArchetype(archetype.key));
      expect(archetype.label).toBeTruthy();
      expect(archetype.description).toBeTruthy();
      expect(archetype.creationHint).toBeTruthy();
      expect(archetype.strategyHint).toBeTruthy();
    }
  });

  test("keeps HOUSE_CAST, HOUSE_AGENT_NAMES, Drizzle check constraint, and migration SQL in exact sync", () => {
    const normalizedHouseNames = HOUSE_AGENT_NAMES.map((name) => name.toLowerCase()).sort();
    expect(new Set(normalizedHouseNames).size).toBe(normalizedHouseNames.length);

    for (const member of HOUSE_CAST) {
      expect(normalizedHouseNames).toContain(member.name.toLowerCase());
      expect(isReservedHouseAgentName(member.name)).toBe(true);
      expect(isReservedAgentProfileName(member.name)).toBe(true);
    }

    const reservedCheck = getTableConfig(agentProfiles).checks.find(
      (constraint) => constraint.name === "agent_profiles_name_not_house_reserved",
    );
    expect(reservedCheck).toBeDefined();
    const compiledCheckSql = new PgDialect().sqlToQuery(reservedCheck!.value).sql;
    expect(extractQuotedLiterals(compiledCheckSql)).toEqual(normalizedHouseNames);

    const migrationPath = path.resolve(
      import.meta.dir,
      "../../drizzle/0214_sync_house_reserved_agent_names.sql",
    );
    const migrationSql = readFileSync(migrationPath, "utf8");
    const checkClause = migrationSql.slice(migrationSql.indexOf("CHECK ("));
    expect(extractQuotedLiterals(checkClause)).toEqual(normalizedHouseNames);
    expect(inspectReleaseMigrationFiles([migrationPath])).toEqual([]);
  });
});
