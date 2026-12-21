import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  calculateMigrationSet,
  inspectReleaseMigrationFiles,
  inspectReleaseMigrationSql,
} from "../db/migrate.js";

describe("release migration identity", () => {
  test("keeps already-published provider migrations byte-identical", () => {
    const publishedMigrations = new Map([
      [
        "0058_gorgeous_infant_terrible.sql",
        "6d0b1c986c4d6f053debc8c06535359c2bac9389d4d4f099324dfe8131238791",
      ],
      [
        "0059_sealed_provider_manifest.sql",
        "2202f1d0d3a67e7358720bf0eed1e5f8dc431aa910adbf6bebd0519a09f90c80",
      ],
      [
        "0128_game_model_routing.sql",
        "a9e4cb9e7e3fd01f8d1f6fa888cf8f1c454e2550d5ab05f31acf9b09b00aa8c4",
      ],
    ]);

    for (const [file, expectedHash] of publishedMigrations) {
      const migration = readFileSync(
        path.resolve(import.meta.dir, "../../drizzle", file),
      );
      expect(createHash("sha256").update(migration).digest("hex")).toBe(
        expectedHash,
      );
    }
  });

  test("is deterministic, path-sensitive, and compatible with the release-manifest format", () => {
    const root = mkdtempSync(path.join(tmpdir(), "influence-migration-set-"));
    const migrations = path.join(root, "drizzle");
    mkdirSync(path.join(migrations, "meta"), { recursive: true });
    writeFileSync(
      path.join(migrations, "0001_additive.sql"),
      "CREATE TABLE example (id uuid);\n",
    );
    writeFileSync(path.join(migrations, "meta", "journal.json"), "{}\n");

    const first = calculateMigrationSet(migrations);
    const repeated = calculateMigrationSet(migrations);
    writeFileSync(
      path.join(migrations, "meta", "journal.json"),
      '{"changed":true}\n',
    );
    const changed = calculateMigrationSet(migrations);

    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(repeated).toBe(first);
    expect(changed).not.toBe(first);
  });

  test("the current admission migration remains additive", () => {
    const migration = path.resolve(
      import.meta.dir,
      "../../drizzle/0058_gorgeous_infant_terrible.sql",
    );
    expect(readFileSync(migration, "utf8").length).toBeGreaterThan(0);
    expect(inspectReleaseMigrationFiles([migration])).toEqual([]);
  });

  test("the provider-resilience runtime migrations remain additive", () => {
    const migrations = [
      "0058_gorgeous_infant_terrible.sql",
      "0059_sealed_provider_manifest.sql",
      "0060_provider_health.sql",
      "0061_provider_resilience_runtime_upgrade.sql",
      "0062_provider_native_transports.sql",
      "0070_durable_game_turns.sql",
      "0071_durable_game_turn_pacing.sql",
      "0072_provider_logical_call_ordinal_bigint.sql",
      "0075_provider_semantic_coordinates.sql",
    ].map((file) => path.resolve(import.meta.dir, "../../drizzle", file));
    for (const migration of migrations) {
      expect(readFileSync(migration, "utf8").length).toBeGreaterThan(0);
    }
    expect(inspectReleaseMigrationFiles(migrations)).toEqual([]);
  });

  test("the Werewolf integration migrations pass the release policy", () => {
    const migrations = [
      "0105_werewolf.sql", "0106_visual_publication_audience.sql",
      "0107_werewolf_lobbies.sql", "0108_house_owner_learning.sql",
      "0109_house_cuts.sql", "0110_visual_character_variants.sql",
      "0111_immutable_visual_character_variants.sql", "0112_werewolf_visual_recovery.sql",
    ].map(file => path.resolve(import.meta.dir, "../../drizzle", file));
    expect(inspectReleaseMigrationFiles(migrations)).toEqual([]);
  });
});

describe("expand-contract release migration policy", () => {
  test("allows only the exact reviewed House journal authority upgrade", () => {
    const migration = path.resolve(import.meta.dir, "../../drizzle/0129_provider_journal_house_authority.sql");
    const sql = readFileSync(migration, "utf8");
    expect(inspectReleaseMigrationFiles([migration])).toEqual([]);
    expect(inspectReleaseMigrationSql(migration, `${sql}\nALTER TABLE games DROP CONSTRAINT games_game_kind_check;`)).toContainEqual(
      expect.objectContaining({ rule: "drop-constraint" }),
    );
  });

  test("allows only the exact reviewed obsolete-review lease cleanup", () => {
    const migration = path.resolve(import.meta.dir, "../../drizzle/0127_close_unscreened_superseded_reviews.sql");
    const sql = readFileSync(migration, "utf8");
    expect(inspectReleaseMigrationFiles([migration])).toEqual([]);
    for (const [file, content] of [
      ["unreviewed.sql", sql],
      [migration, sql.replace("AND NOT review.flagged", "")],
      [migration, `${sql}\nDELETE FROM agent_moderation_reviews;`],
      [migration, sql.replace("WHERE review_id IN (SELECT id FROM agent_moderation_reviews WHERE status = 'superseded')", "")],
    ] as const) {
      expect(inspectReleaseMigrationSql(file, content)).toContainEqual(
        expect.objectContaining({ rule: "delete" }),
      );
    }
  });

  test("allows only the exact reviewed reserved-name sync claim cleanup", () => {
    const migration = path.resolve(import.meta.dir, "../../drizzle/0214_sync_house_reserved_agent_names.sql");
    const sql = readFileSync(migration, "utf8");
    expect(inspectReleaseMigrationFiles([migration])).toEqual([]);
    for (const [file, content] of [
      ["unreviewed.sql", sql],
      [migration, `${sql}\nDELETE FROM agent_moderation_reviews;`],
      [migration, sql.replace('AND NOT review."flagged"', "")],
    ] as const) {
      expect(inspectReleaseMigrationSql(file, content)).toContainEqual(
        expect.objectContaining({ rule: "delete" }),
      );
    }
  });

  test("allows only the exact reviewed retrospective size-gate removal", () => {
    const migration = path.resolve(import.meta.dir, "../../drizzle/0118_retrospective_input_size.sql");
    const sql = readFileSync(migration, "utf8");
    expect(inspectReleaseMigrationFiles([migration])).toEqual([]);
    for (const [file, content] of [
      ["unreviewed.sql", sql],
      [migration, sql.replace("game_retrospective_inputs_size_check", "game_retrospective_inputs_source_check")],
      [migration, `${sql}\nALTER TABLE games DROP CONSTRAINT games_game_kind_check;`],
    ] as const) {
      expect(inspectReleaseMigrationSql(file, content)).toContainEqual(
        expect.objectContaining({ rule: "drop-constraint" }),
      );
    }
  });

  test("allows only the exact reviewed House owner-learning constraint removals", () => {
    const migration = path.resolve(import.meta.dir, "../../drizzle/0108_house_owner_learning.sql");
    const sql = readFileSync(migration, "utf8");
    expect(inspectReleaseMigrationFiles([migration])).toEqual([]);
    for (const [file, content] of [
      ["unreviewed.sql", sql],
      [migration, `${sql}\nALTER TABLE games DROP CONSTRAINT games_game_kind_check;`],
      [migration, sql.replace("agent_learning_reviews DROP CONSTRAINT", "games DROP CONSTRAINT")],
      [migration, `${sql}\nDROP TABLE games;`],
    ] as const) {
      expect(inspectReleaseMigrationSql(file, content)).toContainEqual(
        expect.objectContaining({ rule: "drop-constraint" }),
      );
    }
    expect(inspectReleaseMigrationSql(migration, `${sql}\nDROP TABLE games;`)).toContainEqual(
      expect.objectContaining({ rule: "drop-table" }),
    );
  });

  test("allows only the exact reviewed archived address_roles table drop", () => {
    const migration = path.resolve(import.meta.dir, "../../drizzle/0195_drop_address_roles.sql");
    const sql = readFileSync(migration, "utf8");
    expect(inspectReleaseMigrationFiles([migration])).toEqual([]);
    for (const [file, content] of [
      ["unreviewed.sql", sql],
      [migration, `${sql}\nDROP TABLE games;`],
      [migration, sql.replace("address_roles", "account_roles")],
    ] as const) {
      expect(inspectReleaseMigrationSql(file, content)).toContainEqual(
        expect.objectContaining({ rule: "drop-table" }),
      );
    }
  });

  test("allows additive tables, columns, indexes, and nullable widening", () => {
    expect(
      inspectReleaseMigrationSql(
        "additive.sql",
        `
      CREATE TABLE release_receipts (id uuid PRIMARY KEY);
      ALTER TABLE games ADD COLUMN release_id uuid;
      ALTER TABLE games ALTER COLUMN legacy_note DROP NOT NULL;
      CREATE INDEX release_receipts_id_idx ON release_receipts (id);
    `,
      ),
    ).toEqual([]);
  });

  test("allows an integer column to widen to bigint", () => {
    expect(
      inspectReleaseMigrationSql(
        "widen-integer.sql",
        'ALTER TABLE "provider_logical_calls" ALTER COLUMN "logical_call_ordinal" TYPE bigint;',
      ),
    ).toEqual([]);
  });

  test("still rejects another type change bundled with a bigint widening", () => {
    expect(
      inspectReleaseMigrationSql(
        "mixed-type-changes.sql",
        `
          ALTER TABLE games
            ALTER COLUMN ordinal TYPE bigint,
            ALTER COLUMN slug TYPE varchar(80);
        `,
      ),
    ).toEqual([
      expect.objectContaining({
        rule: "narrow-type",
        file: "mixed-type-changes.sql",
      }),
    ]);
  });

  test("requires a default when an added column is immediately NOT NULL", () => {
    expect(
      inspectReleaseMigrationSql(
        "unsafe-not-null.sql",
        "ALTER TABLE games ADD COLUMN release_id uuid NOT NULL;",
      ),
    ).toEqual([
      expect.objectContaining({
        rule: "add-not-null-without-default",
        file: "unsafe-not-null.sql",
      }),
    ]);
    expect(
      inspectReleaseMigrationSql(
        "safe-not-null.sql",
        "ALTER TABLE games ADD COLUMN release_state text DEFAULT 'pending' NOT NULL;",
      ),
    ).toEqual([]);
  });

  test("allows a named check constraint to be replaced for a compatible widening", () => {
    expect(
      inspectReleaseMigrationSql(
        "widen-check.sql",
        `
      ALTER TABLE provider_calls DROP CONSTRAINT provider_calls_outcome_check;
      ALTER TABLE provider_calls ADD CONSTRAINT provider_calls_outcome_check
        CHECK (outcome IN ('usable', 'request_error'));
    `,
      ),
    ).toEqual([]);
  });

  test("allows a same-named index replacement", () => {
    expect(
      inspectReleaseMigrationSql(
        "replace-index.sql",
        `
      DROP INDEX agent_learning_review_calls_ordinal_unique;
      CREATE UNIQUE INDEX agent_learning_review_calls_ordinal_unique
        ON agent_learning_review_calls (review_id, ordinal, attempt_ordinal);
    `,
      ),
    ).toEqual([]);
  });

  test("rejects DROP, rename, narrowing, truncation, and data deletion", () => {
    const cases = [
      ["drop-column", "ALTER TABLE games DROP COLUMN legacy_note;"],
      [
        "drop-constraint",
        "ALTER TABLE games DROP CONSTRAINT games_status_check;",
      ],
      ["drop-index", "DROP INDEX games_slug_unique;"],
      ["rename-column", "ALTER TABLE games RENAME COLUMN slug TO game_slug;"],
      ["rename-table", "ALTER TABLE games RENAME TO archived_games;"],
      ["narrow-type", "ALTER TABLE games ALTER COLUMN slug TYPE varchar(80);"],
      ["set-not-null", "ALTER TABLE games ALTER COLUMN slug SET NOT NULL;"],
      ["drop-default", "ALTER TABLE games ALTER COLUMN status DROP DEFAULT;"],
      ["truncate", "TRUNCATE TABLE game_events;"],
      ["delete", "DELETE FROM game_events;"],
    ] as const;

    for (const [rule, sql] of cases) {
      expect(inspectReleaseMigrationSql(`${rule}.sql`, sql)).toEqual([
        expect.objectContaining({ rule, file: `${rule}.sql` }),
      ]);
    }
  });

  test("ignores policy words inside SQL comments", () => {
    expect(
      inspectReleaseMigrationSql(
        "comments.sql",
        `
      -- Do not DROP COLUMN while the prior release is a rollback target.
      /* A future migration may RENAME COLUMN after contraction. */
      ALTER TABLE games ADD COLUMN release_note text;
    `,
      ),
    ).toEqual([]);
  });
});

test("only the exact reviewed maintenance cutover SQL bypasses rolling-schema rules", () => {
  for (const name of ["0119_private_payload_storage.sql", "0120_private_auxiliary_documents.sql", "0121_visual_request_query_metadata.sql", "0122_text_operation_query_metadata.sql"]) {
    const body = readFileSync(path.resolve(import.meta.dir, "../../drizzle", name), "utf8");
    expect(inspectReleaseMigrationSql(name, body)).toEqual([]);
    expect(inspectReleaseMigrationSql(name, `${body}\nALTER TABLE games DROP COLUMN config;`)).not.toEqual([]);
    expect(inspectReleaseMigrationSql("unreviewed.sql", body)).not.toEqual([]);
    expect(inspectReleaseMigrationSql(name, body.replace("writers-stopped", "unchecked"))).not.toEqual([]);
  }
});


test("accepts the exact reviewed query metadata materialization files", () => {
  for (const name of ["0121_visual_request_query_metadata.sql", "0122_text_operation_query_metadata.sql"]) {
    expect(inspectReleaseMigrationFiles([path.resolve(import.meta.dir, "../../drizzle", name)])).toEqual([]);
  }
});

test("championship half-point widening is pinned and does not authorize other type changes", () => {
  const file = "0147_championship_half_points.sql";
  const migration = readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), "utf8");
  expect(inspectReleaseMigrationSql(file, migration)).toEqual([]);
  expect(inspectReleaseMigrationSql(file, migration + "\nALTER TABLE users ALTER COLUMN id TYPE integer;").some(row => row.rule === "narrow-type")).toBe(true);
  expect(inspectReleaseMigrationSql("unreviewed.sql", migration).some(row => row.rule === "narrow-type")).toBe(true);
});


test("championship correction upgrade permits only the exact reviewed SQL", () => {
  const file = "0150_championship_corrections.sql";
  const migration = readFileSync(new URL(`../../drizzle/${file}`, import.meta.url), "utf8");
  expect(inspectReleaseMigrationSql(file, migration)).toEqual([]);
  for (const changed of [migration + "\nALTER TABLE games DROP CONSTRAINT games_pkey;",
    migration.replace("SET NOT NULL", "DROP DEFAULT"),
    migration.replace("entry_id,revision", "entry_id")]) {
    expect(inspectReleaseMigrationSql(file, changed).length).toBeGreaterThan(0);
  }
  expect(inspectReleaseMigrationSql("unreviewed.sql", migration).map(row => row.rule))
    .toEqual(expect.arrayContaining(["drop-constraint", "set-not-null"]));
});

test.each(["0202_competition_authoring.sql", "0209_puzzler_game_source.sql"])("only the reviewed Puzzler constraint replacement passes for %s", file => {
  const sql = readFileSync(path.resolve(import.meta.dir, "../../drizzle", file), "utf8");
  expect(inspectReleaseMigrationSql(file, sql)).toEqual([]);
  expect(inspectReleaseMigrationSql(file, sql + "\n-- another revision")).toContainEqual(
    expect.objectContaining({ rule: "drop-constraint" }),
  );
});

test("rejects unconditional Puzzler deletion migrations in the release migration chain", () => {
  expect(
    inspectReleaseMigrationSql(
      "0214_retire_legacy_puzzler_pre_unification.sql",
      'DELETE FROM "games" WHERE "game_kind" = \'puzzler\';',
    ),
  ).toContainEqual(expect.objectContaining({ rule: "delete" }));
});

test("branch migrations 0217-0219 pass release migration policy with zero violations", () => {
  const migrations = [
    "0217_puzzler_build_runtime.sql",
    "0218_render_jobs_preparing.sql",
    "0219_studio_metering_and_media.sql",
  ].map((file) => path.resolve(import.meta.dir, "../../drizzle", file));
  expect(inspectReleaseMigrationFiles(migrations)).toEqual([]);
});
