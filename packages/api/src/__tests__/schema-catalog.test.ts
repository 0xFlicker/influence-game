import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import * as schema from "../db/schema.js";

test("every table declared in a schema domain is registered in the Drizzle catalog", async () => {
  const directory = join(import.meta.dir, "../db/schema");
  const catalog: Record<string, unknown> = schema;
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".ts")) continue;
    const domain = await import(join(directory, file));
    for (const [name, value] of Object.entries(domain)) {
      if (is(value, PgTable)) expect(catalog[name], `${file} exports unregistered table ${name}`).toBe(value);
    }
  }
});

test("each SQL table has one definition and every foreign key resolves to a registered table", () => {
  const tables = new Map<string, PgTable>();
  for (const value of Object.values(schema)) {
    if (!is(value, PgTable)) continue;
    const { name } = getTableConfig(value);
    expect(tables.has(name), `Duplicate definition of ${name}`).toBe(false);
    tables.set(name, value);
  }
  expect(tables.size).toBeGreaterThan(0);
  for (const [name, table] of tables) {
    for (const key of getTableConfig(table).foreignKeys) {
      const { foreignTable } = key.reference();
      const target = getTableConfig(foreignTable).name;
      expect(tables.get(target), `${name} references unregistered table ${target}`).toBe(foreignTable);
    }
  }
});
