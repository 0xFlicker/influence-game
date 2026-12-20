import { describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { HOUSE_AGENT_NAMES } from "@influence/engine";
import { eq, sql } from "drizzle-orm";
import { createDB, schema, type DrizzleDB } from "../db/index.js";
import {
  contentSnapshot,
  readOwnerContent,
} from "../services/agent-content-submissions.js";
import {
  createOwnedAgentProfile,
  updateOwnedAgentProfile,
} from "../services/agent-profile-management.js";
import {
  publishScreenedAgent,
  reconcileScreenedAgents,
} from "../services/agent-screening-publication.js";
import { SCREENING_POLICY_VERSION } from "../services/agent-screening-policy.js";
import { loadPayloads, storeFields } from "../services/payload-storage.js";
import { sha256StableJson } from "../services/stable-hash.js";
import { acceptTestAgent, setupTestDB } from "./test-utils.js";

const DEFERRED_PREFLIGHT_PATH = new URL("../../drizzle/0036_global_agent_name_uniqueness.sql", import.meta.url);
const DROP_INDEX_PATH = new URL("../../drizzle/0037_defer_agent_name_uniqueness.sql", import.meta.url);
const REPAIR_PATH = new URL("../../drizzle/0038_repair_agent_name_uniqueness.sql", import.meta.url);
const SYNC_RESERVED_NAMES_PATH = new URL("../../drizzle/0214_sync_house_reserved_agent_names.sql", import.meta.url);
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL
  ?? "postgresql://influence:influence@127.0.0.1:54320/influence_test";

describe("global agent-name uniqueness repair migration", () => {
  test("repairs normalized and House collisions while preserving identity and historical state", async () => {
    const db = await setupTestDB();
    const testSchema = uniqueSchema("agent_name_repair");
    const longName = "A".repeat(80);
    await createMigrationFixture(db, testSchema);
    await db.execute(sql.raw(`
      INSERT INTO "${testSchema}"."agent_profiles"
        ("id", "user_id", "name", "current_revision_id", "games_played", "games_won", "created_at", "updated_at")
      VALUES
        ('lyra-old', 'user-a', 'Lyra', 'revision-lyra', 7, 2, '2025-01-01T00:00:00Z', '2025-06-01T00:00:00Z'),
        ('lyra-new', 'user-b', '  LYRA  ', NULL, 1, 0, '2025-02-01T00:00:00Z', '2025-06-02T00:00:00Z'),
        ('rook-old', 'user-c', 'Rook', NULL, 0, 0, '2025-01-01T00:00:00Z', '2025-06-03T00:00:00Z'),
        ('rook-new', 'user-d', ' rook ', NULL, 0, 0, '2025-02-01T00:00:00Z', '2025-06-04T00:00:00Z'),
        ('rook-suffix', 'user-e', 'Rook II', NULL, 0, 0, '2025-03-01T00:00:00Z', '2025-06-05T00:00:00Z'),
        ('crow-1', 'user-f', 'Crow', NULL, 0, 0, '2025-01-01T00:00:00Z', '2025-06-06T00:00:00Z'),
        ('crow-2', 'user-g', 'CROW', NULL, 0, 0, '2025-02-01T00:00:00Z', '2025-06-07T00:00:00Z'),
        ('crow-3', 'user-h', ' crow ', NULL, 0, 0, '2025-03-01T00:00:00Z', '2025-06-08T00:00:00Z'),
        ('crow-4', 'user-i', 'Crow', NULL, 0, 0, '2025-04-01T00:00:00Z', '2025-06-09T00:00:00Z'),
        ('crow-5', 'user-j', 'Crow', NULL, 0, 0, '2025-05-01T00:00:00Z', '2025-06-10T00:00:00Z'),
        ('long-old', 'user-k', '${longName}', NULL, 0, 0, '2025-01-01T00:00:00Z', '2025-06-11T00:00:00Z'),
        ('long-new', 'user-l', '${longName}', NULL, 0, 0, '2025-02-01T00:00:00Z', '2025-06-12T00:00:00Z'),
        ('chronos-old', 'user-m', 'Chronos', NULL, 0, 0, '2025-01-01T01:00:00Z', '2025-06-13T00:00:00Z'),
        ('chronos-new', 'user-n', 'chronos', NULL, 0, 0, '2025-01-01 23:00:00+00', '2025-06-14T00:00:00Z'),
        ('tie-a', 'user-o', 'Tiebreak', NULL, 0, 0, '2025-01-02T00:00:00Z', '2025-06-15T00:00:00Z'),
        ('tie-b', 'user-p', 'tiebreak', NULL, 0, 0, '2025-01-02T00:00:00Z', '2025-06-16T00:00:00Z');

      INSERT INTO "${testSchema}"."games" ("id", "status", "started_at") VALUES
        ('waiting-game', 'waiting', NULL),
        ('started-waiting-game', 'waiting', '2025-07-01T00:00:00Z'),
        ('active-game', 'in_progress', '2025-07-01T00:00:00Z'),
        ('completed-game', 'completed', '2025-07-01T00:00:00Z'),
        ('cancelled-game', 'cancelled', NULL),
        ('suspended-game', 'suspended', '2025-07-01T00:00:00Z'),
        ('malformed-waiting-game', 'waiting', NULL),
        ('scalar-waiting-game', 'waiting', NULL);

      INSERT INTO "${testSchema}"."game_players"
        ("id", "game_id", "agent_profile_id", "agent_revision_id", "persona", "joined_at")
      SELECT
        'seat-' || "id",
        "id",
        'lyra-old',
        'revision-lyra',
        '{"name":"Lyra","personality":"Patient","strategyHints":"Observe"}',
        '2025-06-15T00:00:00Z'
      FROM "${testSchema}"."games";

      INSERT INTO "${testSchema}"."game_players"
        ("id", "game_id", "agent_profile_id", "agent_revision_id", "persona", "joined_at")
      VALUES (
        'seat-unowned-name-conflict',
        'waiting-game',
        NULL,
        NULL,
        '{"name":"Lyra II","personality":"Historical unowned seat"}',
        '2025-06-15T00:00:00Z'
      );

      UPDATE "${testSchema}"."game_players"
      SET "persona" = 'not-json'
      WHERE "game_id" = 'malformed-waiting-game';
      UPDATE "${testSchema}"."game_players"
      SET "persona" = '"legacy-scalar"'
      WHERE "game_id" = 'scalar-waiting-game';

      INSERT INTO "${testSchema}"."agent_revisions" ("id", "agent_profile_id", "fingerprint")
      VALUES ('revision-lyra', 'lyra-old', 'fingerprint-before');
      INSERT INTO "${testSchema}"."agent_competition_ratings" ("agent_profile_id", "mu", "sigma")
      VALUES ('lyra-old', 27.5, 7.25);
      INSERT INTO "${testSchema}"."free_game_queue" ("agent_profile_id", "entered_at")
      VALUES ('lyra-old', '2025-06-10T00:00:00Z');
    `));

    try {
      await applyDeferredMigrations(db, testSchema);
      await applyRepairMigration(db, testSchema);

      const names = await db.execute(sql.raw(`
        SELECT "id", "name"
        FROM "${testSchema}"."agent_profiles"
        ORDER BY "id"
      `));
      const byId = Object.fromEntries([...names].map((row) => [row.id, row.name]));
      expect(byId).toMatchObject({
        "lyra-old": "Lyra III",
        "lyra-new": "Lyra IV",
        "rook-old": "Rook",
        "rook-new": "Rook III",
        "rook-suffix": "Rook II",
        "crow-1": "Crow",
        "crow-2": "Crow II",
        "crow-3": "Crow III",
        "crow-4": "Crow IV",
        "crow-5": "Crow V",
        "long-old": longName,
        "chronos-old": "Chronos",
        "chronos-new": "Chronos II",
        "tie-a": "Tiebreak",
        "tie-b": "Tiebreak II",
      });
      expect(typeof byId["long-new"]).toBe("string");
      expect((byId["long-new"] as string).endsWith(" II")).toBe(true);
      expect((byId["long-new"] as string).length).toBe(80);

      const profile = await db.execute(sql.raw(`
        SELECT "user_id", "current_revision_id", "games_played", "games_won", "created_at", "updated_at"
        FROM "${testSchema}"."agent_profiles"
        WHERE "id" = 'lyra-old'
      `));
      expect(profile[0]).toEqual({
        user_id: "user-a",
        current_revision_id: "revision-lyra",
        games_played: 7,
        games_won: 2,
        created_at: "2025-01-01T00:00:00Z",
        updated_at: "2025-06-01T00:00:00Z",
      });

      const seats = await db.execute(sql.raw(`
        SELECT game."id" AS "game_id", player."agent_revision_id", player."joined_at", player."persona"
        FROM "${testSchema}"."game_players" player
        JOIN "${testSchema}"."games" game ON game."id" = player."game_id"
        WHERE player."agent_profile_id" = 'lyra-old'
        ORDER BY game."id"
      `));
      const seatNames = Object.fromEntries([...seats].map((seat) => [
        seat.game_id,
        seat.game_id === "malformed-waiting-game" || seat.game_id === "scalar-waiting-game"
          ? seat.persona
          : (JSON.parse(seat.persona as string) as { name: string }).name,
      ]));
      expect(seatNames).toEqual({
        "active-game": "Lyra",
        "cancelled-game": "Lyra",
        "completed-game": "Lyra",
        "malformed-waiting-game": "not-json",
        "scalar-waiting-game": '"legacy-scalar"',
        "started-waiting-game": "Lyra",
        "suspended-game": "Lyra",
        "waiting-game": "Lyra III",
      });
      expect([...seats].every((seat) => seat.agent_revision_id === "revision-lyra")).toBe(true);
      expect([...seats].every((seat) => seat.joined_at === "2025-06-15T00:00:00Z")).toBe(true);
      const unownedSeat = await db.execute(sql.raw(`
        SELECT "persona"
        FROM "${testSchema}"."game_players"
        WHERE "id" = 'seat-unowned-name-conflict'
      `));
      expect(JSON.parse(unownedSeat[0]!.persona as string).name).toBe("Lyra II");

      const preserved = await db.execute(sql.raw(`
        SELECT
          (SELECT count(*)::int FROM "${testSchema}"."agent_profiles") AS profiles,
          (SELECT count(*)::int FROM "${testSchema}"."agent_revisions") AS revisions,
          (SELECT count(*)::int FROM "${testSchema}"."agent_competition_ratings") AS ratings,
          (SELECT count(*)::int FROM "${testSchema}"."free_game_queue") AS queue_entries,
          (SELECT "fingerprint" FROM "${testSchema}"."agent_revisions" WHERE "id" = 'revision-lyra') AS fingerprint,
          (SELECT "mu" FROM "${testSchema}"."agent_competition_ratings" WHERE "agent_profile_id" = 'lyra-old') AS mu,
          (SELECT "sigma" FROM "${testSchema}"."agent_competition_ratings" WHERE "agent_profile_id" = 'lyra-old') AS sigma
      `));
      expect(preserved[0]).toEqual({
        profiles: 16,
        revisions: 1,
        ratings: 1,
        queue_entries: 1,
        fingerprint: "fingerprint-before",
        mu: 27.5,
        sigma: 7.25,
      });
    } finally {
      await db.execute(sql.raw(`DROP SCHEMA "${testSchema}" CASCADE`));
    }
  });

  test("installs database authority for normalized uniqueness and every House name", async () => {
    const db = await setupTestDB();
    const testSchema = uniqueSchema("agent_name_constraints");
    await createMigrationFixture(db, testSchema);

    try {
      await applyRepairMigration(db, testSchema);
      await applyReservedNameSyncMigration(db, testSchema);

      await db.execute(sql.raw(`
        INSERT INTO "${testSchema}"."agent_profiles"
          ("id", "user_id", "name", "created_at", "updated_at")
        VALUES ('unique-profile', 'user-a', 'Distinct Name', '2025-01-01', '2025-01-01')
      `));
      await expectRejected(db, `
        INSERT INTO "${testSchema}"."agent_profiles"
          ("id", "user_id", "name", "created_at", "updated_at")
        VALUES ('duplicate-profile', 'user-b', '  DISTINCT NAME  ', '2025-01-02', '2025-01-02')
      `);

      for (const [index, houseName] of HOUSE_AGENT_NAMES.entries()) {
        await expectRejected(db, `
          INSERT INTO "${testSchema}"."agent_profiles"
            ("id", "user_id", "name", "created_at", "updated_at")
          VALUES ('house-${index}', 'user-${index}', '  ${houseName.toUpperCase()}  ', '2025-01-02', '2025-01-02')
        `);
      }

      const reservedNames = await db.execute<{ reserved_name: string }>(sql.raw(`
        SELECT matches[1] AS reserved_name
        FROM pg_constraint constraint_record
        JOIN pg_namespace namespace_record
          ON namespace_record.oid = constraint_record.connamespace
        CROSS JOIN LATERAL regexp_matches(
          pg_get_constraintdef(constraint_record.oid),
          '''([^'']+)''',
          'g'
        ) matches
        WHERE namespace_record.nspname = '${testSchema}'
          AND constraint_record.conname = 'agent_profiles_name_not_house_reserved'
        ORDER BY matches[1]
      `));
      expect([...reservedNames].map((row) => row.reserved_name)).toEqual(
        HOUSE_AGENT_NAMES.map((name) => name.toLowerCase()).sort(),
      );

      const authority = await db.execute(sql.raw(`
        SELECT
          EXISTS (
            SELECT 1 FROM pg_indexes
            WHERE schemaname = '${testSchema}'
              AND indexname = 'agent_profiles_normalized_name_unique'
          ) AS unique_index,
          EXISTS (
            SELECT 1
            FROM pg_constraint constraint_record
            JOIN pg_namespace namespace_record
              ON namespace_record.oid = constraint_record.connamespace
            WHERE namespace_record.nspname = '${testSchema}'
              AND constraint_record.conname = 'agent_profiles_name_not_house_reserved'
          ) AS house_constraint
      `));
      expect(authority[0]).toEqual({ unique_index: true, house_constraint: true });
    } finally {
      await db.execute(sql.raw(`DROP SCHEMA "${testSchema}" CASCADE`));
    }
  });

  test("0214 repairs legacy Rune and Vex profiles while preserving frozen history and unblocking settlement updates", async () => {
    const db = await setupTestDB();
    const testSchema = uniqueSchema("agent_name_sync_repair");
    await createMigrationFixture(db, testSchema);

    try {
      await applyRepairMigration(db, testSchema);
      await db.execute(sql.raw(`
        INSERT INTO "${testSchema}"."agent_profiles"
          ("id", "user_id", "name", "games_played", "games_won", "created_at", "updated_at")
        VALUES
          ('legacy-vex', 'user-legacy-a', 'Vex', 3, 1, '2025-01-01', '2025-01-01'),
          ('existing-vex-ii', 'user-legacy-b', 'Vex II', 0, 0, '2025-01-02', '2025-01-02'),
          ('legacy-rune', 'user-legacy-c', '  rune  ', 2, 0, '2025-01-03', '2025-01-03');

        INSERT INTO "${testSchema}"."games" ("id", "status", "started_at") VALUES
          ('waiting-vex-game', 'waiting', NULL),
          ('completed-vex-game', 'completed', '2025-02-01T00:00:00Z');

        INSERT INTO "${testSchema}"."game_players"
          ("id", "game_id", "agent_profile_id", "agent_revision_id", "persona", "joined_at")
        VALUES
          ('seat-waiting', 'waiting-vex-game', 'legacy-vex', NULL, '{"name":"Vex","personality":"Bold"}', '2025-01-10T00:00:00Z'),
          ('seat-completed', 'completed-vex-game', 'legacy-vex', NULL, '{"name":"Vex","personality":"Bold"}', '2025-01-10T00:00:00Z');
      `));

      await applyReservedNameSyncMigration(db, testSchema);

      const profiles = await db.execute<{ id: string; name: string }>(sql.raw(`
        SELECT "id", "name"
        FROM "${testSchema}"."agent_profiles"
        ORDER BY "id"
      `));
      expect(Object.fromEntries([...profiles].map((row) => [row.id, row.name]))).toEqual({
        "existing-vex-ii": "Vex II",
        "legacy-rune": "Rune II",
        "legacy-vex": "Vex III",
      });

      const seats = await db.execute<{ id: string; persona: string }>(sql.raw(`
        SELECT "id", "persona"
        FROM "${testSchema}"."game_players"
        ORDER BY "id"
      `));
      expect(Object.fromEntries([...seats].map((row) => [row.id, JSON.parse(row.persona).name]))).toEqual({
        "seat-completed": "Vex",
        "seat-waiting": "Vex III",
      });

      // Settlement increments and profile archiving must succeed without tripping the check constraint.
      await db.execute(sql.raw(`
        UPDATE "${testSchema}"."agent_profiles"
        SET "games_played" = "games_played" + 1, "games_won" = "games_won" + 1, "updated_at" = '2026-01-01T00:00:00Z'
        WHERE "id" IN ('legacy-vex', 'legacy-rune');
        UPDATE "${testSchema}"."agent_profiles"
        SET "archived_at" = '2026-01-02T00:00:00Z'
        WHERE "id" = 'legacy-vex';
      `));

      const updated = await db.execute<{ id: string; games_played: number; archived_at: string | null }>(sql.raw(`
        SELECT "id", "games_played", "archived_at"
        FROM "${testSchema}"."agent_profiles"
        WHERE "id" IN ('legacy-vex', 'legacy-rune')
        ORDER BY "id"
      `));
      expect([...updated]).toEqual([
        { id: "legacy-rune", games_played: 3, archived_at: null },
        { id: "legacy-vex", games_played: 4, archived_at: "2026-01-02T00:00:00Z" },
      ]);

      const constraintValidity = await db.execute<{ convalidated: boolean }>(sql.raw(`
        SELECT constraint_record.convalidated
        FROM pg_constraint constraint_record
        JOIN pg_namespace namespace_record
          ON namespace_record.oid = constraint_record.connamespace
        WHERE namespace_record.nspname = '${testSchema}'
          AND constraint_record.conname = 'agent_profiles_name_not_house_reserved'
      `));
      expect(constraintValidity[0]).toEqual({ convalidated: true });

      for (const candidate of ["Rune", " rune ", "VEX", " vex "]) {
        await expectRejected(db, `
          INSERT INTO "${testSchema}"."agent_profiles"
            ("id", "user_id", "name", "created_at", "updated_at")
          VALUES ('reject-${randomUUID()}', 'user-new', '${candidate}', '2025-01-02', '2025-01-02')
        `);
        await expectRejected(db, `
          UPDATE "${testSchema}"."agent_profiles"
          SET "name" = '${candidate}'
          WHERE "id" = 'legacy-vex'
        `);
      }
    } finally {
      await db.execute(sql.raw(`DROP SCHEMA "${testSchema}" CASCADE`));
    }
  });

  test("0038 and 0214 succeed sequentially inside a single transaction like fresh serialized migrations (F-012)", async () => {
    const db = await setupTestDB();
    const testSchema = uniqueSchema("agent_name_same_tx");
    await createMigrationFixture(db, testSchema);

    try {
      await db.execute(sql.raw(`
        INSERT INTO "${testSchema}"."agent_profiles"
          ("id", "user_id", "name", "created_at", "updated_at")
        VALUES
          ('legacy-lyra', 'user-a', 'Lyra', '2025-01-01', '2025-01-01'),
          ('legacy-vex', 'user-b', 'Vex', '2025-01-02', '2025-01-02');
      `));

      const repairStatements = (await Bun.file(REPAIR_PATH).text())
        .replaceAll('"agent_profiles"', `"${testSchema}"."agent_profiles"`)
        .replaceAll('"game_players"', `"${testSchema}"."game_players"`)
        .replaceAll('"games"', `"${testSchema}"."games"`)
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean);
      const syncStatements = (await Bun.file(SYNC_RESERVED_NAMES_PATH).text())
        .replaceAll('"agent_profiles"', `"${testSchema}"."agent_profiles"`)
        .replaceAll('"game_players"', `"${testSchema}"."game_players"`)
        .replaceAll('"games"', `"${testSchema}"."games"`)
        .replaceAll('"agent_content_revisions"', `"${testSchema}"."agent_content_revisions"`)
        .replaceAll('"agent_moderation_reviews"', `"${testSchema}"."agent_moderation_reviews"`)
        .replaceAll('"moderation_claims"', `"${testSchema}"."moderation_claims"`)
        .replaceAll('"agent_screenings"', `"${testSchema}"."agent_screenings"`)
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean);

      await db.transaction(async (tx) => {
        for (const statement of [...repairStatements, ...syncStatements]) {
          await tx.execute(sql.raw(statement));
        }
      });

      const profiles = await db.execute<{ id: string; name: string }>(sql.raw(`
        SELECT "id", "name"
        FROM "${testSchema}"."agent_profiles"
        ORDER BY "id"
      `));
      expect(Object.fromEntries([...profiles].map((row) => [row.id, row.name]))).toEqual({
        "legacy-lyra": "Lyra II",
        "legacy-vex": "Vex II",
      });
    } finally {
      await db.execute(sql.raw(`DROP SCHEMA "${testSchema}" CASCADE`));
    }
  });

  test("0214 supersedes pending ordinary submissions for repaired Rune/Vex profiles without mutating immutable snapshots", async () => {
    const db = await setupTestDB();
    const testSchema = uniqueSchema("agent_name_sync_submissions");
    await createMigrationFixture(db, testSchema);

    try {
      await applyRepairMigration(db, testSchema);
      await db.execute(sql.raw(`
        INSERT INTO "${testSchema}"."agent_profiles"
          ("id", "user_id", "name", "content_revision_id", "latest_content_revision_id", "moderation_version", "created_at", "updated_at")
        VALUES
          ('published-rune', 'user-a', 'Rune', 'rev-rune-pub', 'rev-rune-pending', 2, '2025-01-01', '2025-01-01'),
          ('unpublished-vex', 'user-b', '  VEX ', NULL, 'rev-vex-pending', 1, '2025-01-02', '2025-01-02'),
          ('flagged-rune-edit', 'user-c', 'Rune II', 'rev-ok-pub', 'rev-ok-pending', 1, '2025-01-03', '2025-01-03');

        INSERT INTO "${testSchema}"."agent_content_revisions"
          ("id", "agent_profile_id", "fingerprint")
        VALUES
          ('rev-rune-pub', 'published-rune', 'fp-rune-pub'),
          ('rev-rune-pending', 'published-rune', 'fp-rune-pending'),
          ('rev-rune-flagged', 'published-rune', 'fp-rune-flagged'),
          ('rev-vex-pending', 'unpublished-vex', 'fp-vex-pending'),
          ('rev-ok-pub', 'flagged-rune-edit', 'fp-ok-pub'),
          ('rev-ok-pending', 'flagged-rune-edit', 'fp-ok-pending');

        INSERT INTO "${testSchema}"."agent_moderation_reviews"
          ("id", "content_revision_id", "status", "route", "disposition", "version", "cycle", "flagged", "held")
        VALUES
          ('review-rune-pub', 'rev-rune-pub', 'resolved', 'ordinary', 'allowed', 1, 1, false, false),
          ('review-rune-pending', 'rev-rune-pending', 'pending', 'ordinary', 'allowed', 0, 1, false, true),
          ('review-rune-flagged', 'rev-rune-flagged', 'pending', 'ordinary', 'allowed', 1, 1, true, true),
          ('review-vex-pending', 'rev-vex-pending', 'pending', 'ordinary', 'allowed', 0, 1, false, true),
          ('review-ok-pending', 'rev-ok-pending', 'pending', 'ordinary', 'allowed', 0, 1, false, true);

        INSERT INTO "${testSchema}"."moderation_claims"
          ("reviewer_id", "review_id")
        VALUES
          ('mod-1', 'review-vex-pending'),
          ('mod-2', 'review-rune-flagged');

        INSERT INTO "${testSchema}"."agent_screenings"
          ("id", "content_revision_id", "policy_version", "status", "recommendation", "failure_code")
        VALUES
          ('scr-rune-pending', 'rev-rune-pending', 'house-agent-v1', 'completed', 'no_concern', NULL),
          ('scr-vex-pending', 'rev-vex-pending', 'house-agent-v1', 'pending', NULL, NULL),
          ('scr-ok-pending', 'rev-ok-pending', 'house-agent-v1', 'completed', 'no_concern', NULL);
      `));

      // Migration must succeed even with immutability trigger active on agent_content_revisions.
      await applyReservedNameSyncMigration(db, testSchema);

      const profiles = await db.execute<{
        id: string;
        name: string;
        content_revision_id: string | null;
        latest_content_revision_id: string | null;
        moderation_version: number;
      }>(sql.raw(`
        SELECT "id", "name", "content_revision_id", "latest_content_revision_id", "moderation_version"
        FROM "${testSchema}"."agent_profiles"
        ORDER BY "id"
      `));
      expect([...profiles]).toEqual([
        {
          id: "flagged-rune-edit",
          name: "Rune II",
          content_revision_id: "rev-ok-pub",
          latest_content_revision_id: "rev-ok-pending",
          moderation_version: 1,
        },
        {
          id: "published-rune",
          name: "Rune III",
          content_revision_id: "rev-rune-pub",
          latest_content_revision_id: "rev-rune-pub",
          moderation_version: 3,
        },
        {
          id: "unpublished-vex",
          name: "Vex II",
          content_revision_id: null,
          latest_content_revision_id: "rev-vex-pending",
          moderation_version: 2,
        },
      ]);

      const reviews = await db.execute<{
        id: string;
        status: string;
        version: number;
        flagged: boolean;
      }>(sql.raw(`
        SELECT "id", "status", "version", "flagged"
        FROM "${testSchema}"."agent_moderation_reviews"
        ORDER BY "id"
      `));
      expect([...reviews]).toEqual([
        { id: "review-ok-pending", status: "pending", version: 0, flagged: false },
        { id: "review-rune-flagged", status: "pending", version: 1, flagged: true },
        { id: "review-rune-pending", status: "superseded", version: 1, flagged: false },
        { id: "review-rune-pub", status: "resolved", version: 1, flagged: false },
        { id: "review-vex-pending", status: "superseded", version: 1, flagged: false },
      ]);

      // Claim on superseded review is released; claim on preserved flagged review remains.
      const claims = await db.execute<{ reviewer_id: string; review_id: string }>(sql.raw(`
        SELECT "reviewer_id", "review_id"
        FROM "${testSchema}"."moderation_claims"
        ORDER BY "reviewer_id"
      `));
      expect([...claims]).toEqual([{ reviewer_id: "mod-2", review_id: "review-rune-flagged" }]);

      const screenings = await db.execute<{ id: string; failure_code: string | null }>(sql.raw(`
        SELECT "id", "failure_code"
        FROM "${testSchema}"."agent_screenings"
        ORDER BY "id"
      `));
      expect([...screenings]).toEqual([
        { id: "scr-ok-pending", failure_code: null },
        { id: "scr-rune-pending", failure_code: "publication_reserved_name" },
        { id: "scr-vex-pending", failure_code: "publication_reserved_name" },
      ]);

      // Immutable historical revisions remain completely intact.
      const revisions = await db.execute<{ id: string; fingerprint: string }>(sql.raw(`
        SELECT "id", "fingerprint"
        FROM "${testSchema}"."agent_content_revisions"
        ORDER BY "id"
      `));
      expect([...revisions]).toHaveLength(6);
    } finally {
      await db.execute(sql.raw(`DROP SCHEMA "${testSchema}" CASCADE`));
    }
  });

  test("publishScreenedAgent supersedes pending reserved-name drafts without mutating snapshots or tripping constraints, and allows clean recovery edits", async () => {
    const db = await setupTestDB();
    const ownerId = `reserved-draft-owner-${randomUUID()}`;
    await db.insert(schema.users).values({ id: ownerId });

    // Case 1: Published non-reserved profile ("Nova") with a pending draft whose snapshot requests "Rune".
    const published = await createOwnedAgentProfile(
      db,
      { userId: ownerId },
      { name: "Nova", personality: "Calm and analytical" },
    );
    await acceptTestAgent(db, published.profile.id);
    const [novaProfile] = await db
      .select()
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, published.profile.id));
    expect(novaProfile).toBeDefined();

    const reservedDraftRevId = randomUUID();
    const reservedDraftReviewId = randomUUID();
    const reservedDraftSnapshot = {
      ...contentSnapshot(novaProfile!),
      name: "  Rune  ",
      personality: "Updated draft personality",
      assets: {},
    };
    const reservedDraftFingerprint = sha256StableJson(reservedDraftSnapshot);
    await db.insert(schema.agentContentRevisions).values(
      await storeFields(
        {
          id: reservedDraftRevId,
          agentProfileId: novaProfile!.id,
          userId: ownerId,
          competitiveRevisionId: novaProfile!.currentRevisionId,
          parentRevisionId: novaProfile!.contentRevisionId,
          ancestryKnown: true,
          fingerprint: reservedDraftFingerprint,
          snapshot: reservedDraftSnapshot,
        },
        { snapshot: "json-gzip" },
      ),
    );
    await db.insert(schema.agentModerationReviews).values({
      id: reservedDraftReviewId,
      contentRevisionId: reservedDraftRevId,
      status: "pending",
      held: true,
    });
    await db.insert(schema.agentScreenings).values({
      id: randomUUID(),
      contentRevisionId: reservedDraftRevId,
      policyVersion: SCREENING_POLICY_VERSION,
      status: "completed",
      recommendation: "no_concern",
    });
    await db
      .update(schema.agentProfiles)
      .set({ latestContentRevisionId: reservedDraftRevId })
      .where(eq(schema.agentProfiles.id, novaProfile!.id));

    // Case 2: Unpublished profile renamed to "Vex II" whose pending snapshot still requests "Vex".
    const unpublished = await createOwnedAgentProfile(
      db,
      { userId: ownerId },
      { name: "Vex II", personality: "Sharp tactician" },
    );
    const [vexProfile] = await db
      .select()
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, unpublished.profile.id));
    const vexReservedRevId = randomUUID();
    const vexReservedReviewId = randomUUID();
    const vexReservedSnapshot = {
      ...contentSnapshot(vexProfile!),
      name: "Vex",
      assets: {},
    };
    await db.insert(schema.agentContentRevisions).values(
      await storeFields(
        {
          id: vexReservedRevId,
          agentProfileId: vexProfile!.id,
          userId: ownerId,
          competitiveRevisionId: vexProfile!.currentRevisionId,
          parentRevisionId: vexProfile!.latestContentRevisionId,
          ancestryKnown: true,
          fingerprint: sha256StableJson(vexReservedSnapshot),
          snapshot: vexReservedSnapshot,
        },
        { snapshot: "json-gzip" },
      ),
    );
    await db.insert(schema.agentModerationReviews).values({
      id: vexReservedReviewId,
      contentRevisionId: vexReservedRevId,
      status: "pending",
      held: true,
    });
    await db.insert(schema.agentScreenings).values({
      id: randomUUID(),
      contentRevisionId: vexReservedRevId,
      policyVersion: SCREENING_POLICY_VERSION,
      status: "completed",
      recommendation: "no_concern",
    });
    await db
      .update(schema.agentProfiles)
      .set({ latestContentRevisionId: vexReservedRevId })
      .where(eq(schema.agentProfiles.id, vexProfile!.id));

    // Reconciling screened agents must NOT throw or violate the reserved-name constraint.
    await reconcileScreenedAgents(db);

    const [novaAfter] = await db
      .select()
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, novaProfile!.id));
    expect(novaAfter?.name).toBe("Nova");
    expect(novaAfter?.contentRevisionId).toBe(novaProfile!.contentRevisionId);

    const [novaReview] = await db
      .select()
      .from(schema.agentModerationReviews)
      .where(eq(schema.agentModerationReviews.id, reservedDraftReviewId));
    expect(novaReview).toMatchObject({ status: "superseded", version: 1, held: true });

    const [novaScreening] = await db
      .select()
      .from(schema.agentScreenings)
      .where(eq(schema.agentScreenings.contentRevisionId, reservedDraftRevId));
    expect(novaScreening?.failureCode).toBe("publication_reserved_name");

    // Immutable historical snapshot must remain completely untouched.
    const [storedNovaDraft] = await loadPayloads(
      db
        .select()
        .from(schema.agentContentRevisions)
        .where(eq(schema.agentContentRevisions.id, reservedDraftRevId)),
    );
    expect(storedNovaDraft?.snapshot.name).toBe("  Rune  ");
    expect(storedNovaDraft?.fingerprint).toBe(reservedDraftFingerprint);

    // Owner view surfaces a clear recovery message and stays held (unpublished stays withheld).
    const novaOwnerView = await readOwnerContent(db, novaAfter!);
    expect(novaOwnerView.reviewState).toBe("held");
    expect(novaOwnerView.reviewMessage).toContain("reserved House name");
    expect(novaOwnerView.submitted?.status).toBe("superseded");

    const [vexAfter] = await db
      .select()
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, vexProfile!.id));
    expect(vexAfter?.name).toBe("Vex II");
    expect(vexAfter?.contentRevisionId).toBeNull();
    const vexOwnerView = await readOwnerContent(db, vexAfter!);
    expect(vexOwnerView.availability).toBe("withheld");
    expect(vexOwnerView.reviewState).toBe("held");
    expect(vexOwnerView.reviewMessage).toContain("reserved House name");

    // Submitting a follow-up edit with a non-reserved name publishes cleanly without ancestor blocks.
    const recovered = await updateOwnedAgentProfile(
      db,
      { userId: ownerId },
      novaProfile!.id,
      { name: "Nova Prime", personality: "Updated draft personality" },
    );
    const recoveredRevId = recovered.receipt.contentRevisionId!;
    await db
      .update(schema.agentScreenings)
      .set({ status: "completed", recommendation: "no_concern" })
      .where(eq(schema.agentScreenings.contentRevisionId, recoveredRevId));
    const publishResult = await publishScreenedAgent(db, recoveredRevId);
    expect(publishResult?.profile.name).toBe("Nova Prime");
    expect(publishResult?.profile.contentRevisionId).toBe(recoveredRevId);
  });

  test("converges after an earlier unique index was applied and then deferred", async () => {
    const db = await setupTestDB();
    const testSchema = uniqueSchema("agent_name_migration_state");
    await createMigrationFixture(db, testSchema);
    await db.execute(sql.raw(`
      INSERT INTO "${testSchema}"."agent_profiles"
        ("id", "user_id", "name", "created_at", "updated_at")
      VALUES ('profile-a', 'user-a', 'Existing', '2025-01-01', '2025-01-01');
      CREATE UNIQUE INDEX "agent_profiles_normalized_name_unique"
        ON "${testSchema}"."agent_profiles" (lower(btrim("name")));
    `));

    try {
      await applyDeferredMigrations(db, testSchema);
      await db.execute(sql.raw(`
        INSERT INTO "${testSchema}"."agent_profiles"
          ("id", "user_id", "name", "created_at", "updated_at")
        VALUES ('profile-b', 'user-b', ' existing ', '2025-02-01', '2025-02-01')
      `));
      await applyRepairMigration(db, testSchema);

      const rows = await db.execute(sql.raw(`
        SELECT "id", "name"
        FROM "${testSchema}"."agent_profiles"
        ORDER BY "id"
      `));
      expect([...rows]).toEqual([
        { id: "profile-a", name: "Existing" },
        { id: "profile-b", name: "Existing II" },
      ]);

      await expectRejected(db, `
        INSERT INTO "${testSchema}"."agent_profiles"
          ("id", "user_id", "name", "created_at", "updated_at")
        VALUES ('profile-c', 'user-c', 'EXISTING', '2025-03-01', '2025-03-01')
      `);
    } finally {
      await db.execute(sql.raw(`DROP SCHEMA "${testSchema}" CASCADE`));
    }
  });

  test("waits for profile writers before acquiring weaker roster locks", async () => {
    const db = await setupTestDB();
    const blockerDb = createDB(TEST_DATABASE_URL);
    const migrationDb = createDB(TEST_DATABASE_URL);
    const testSchema = uniqueSchema("agent_name_lock_order");
    await createMigrationFixture(db, testSchema);
    const blockerReady = Promise.withResolvers<void>();
    const releaseBlocker = Promise.withResolvers<void>();
    const blocker = blockerDb.transaction(async (tx) => {
      await tx.execute(sql.raw(`
        LOCK TABLE "${testSchema}"."agent_profiles" IN ROW EXCLUSIVE MODE
      `));
      blockerReady.resolve();
      await releaseBlocker.promise;
    });
    let migration: Promise<void> | undefined;

    try {
      await blockerReady.promise;
      migration = applyRepairMigration(migrationDb, testSchema);
      const lockState = await waitForProfileNamespaceLock(db, testSchema);
      expect(lockState.roster_locks_acquired).toBe(false);
    } finally {
      releaseBlocker.resolve();
      await blocker;
      await migration;
      await db.execute(sql.raw(`DROP SCHEMA "${testSchema}" CASCADE`));
    }
  });
});

function uniqueSchema(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

async function createMigrationFixture(db: DrizzleDB, testSchema: string): Promise<void> {
  await db.execute(sql.raw(`
    CREATE SCHEMA "${testSchema}";
    CREATE TABLE "${testSchema}"."agent_profiles" (
      "id" text PRIMARY KEY,
      "user_id" text NOT NULL,
      "name" text NOT NULL,
      "current_revision_id" text,
      "content_revision_id" text,
      "latest_content_revision_id" text,
      "moderation_version" integer NOT NULL DEFAULT 0,
      "archived_at" text,
      "games_played" integer NOT NULL DEFAULT 0,
      "games_won" integer NOT NULL DEFAULT 0,
      "created_at" text NOT NULL,
      "updated_at" text NOT NULL
    );
    CREATE TABLE "${testSchema}"."agent_content_revisions" (
      "id" text PRIMARY KEY,
      "agent_profile_id" text NOT NULL,
      "fingerprint" text NOT NULL
    );
    CREATE FUNCTION "${testSchema}".reject_revision_mutation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      RAISE EXCEPTION 'agent_content_revisions is immutable';
    END $$;
    CREATE TRIGGER agent_content_revisions_immutable
      BEFORE UPDATE OR DELETE ON "${testSchema}"."agent_content_revisions"
      FOR EACH ROW EXECUTE FUNCTION "${testSchema}".reject_revision_mutation();
    CREATE TABLE "${testSchema}"."agent_moderation_reviews" (
      "id" text PRIMARY KEY,
      "content_revision_id" text NOT NULL,
      "status" text NOT NULL DEFAULT 'pending',
      "route" text NOT NULL DEFAULT 'ordinary',
      "disposition" text NOT NULL DEFAULT 'allowed',
      "version" integer NOT NULL DEFAULT 0,
      "cycle" integer NOT NULL DEFAULT 1,
      "flagged" boolean NOT NULL DEFAULT false,
      "held" boolean NOT NULL DEFAULT false
    );
    CREATE TABLE "${testSchema}"."moderation_claims" (
      "reviewer_id" text PRIMARY KEY,
      "review_id" text NOT NULL
    );
    CREATE TABLE "${testSchema}"."agent_screenings" (
      "id" text PRIMARY KEY,
      "content_revision_id" text NOT NULL,
      "policy_version" text NOT NULL,
      "status" text NOT NULL DEFAULT 'pending',
      "recommendation" text,
      "failure_code" text
    );
    CREATE TABLE "${testSchema}"."games" (
      "id" text PRIMARY KEY,
      "status" text NOT NULL,
      "started_at" text
    );
    CREATE TABLE "${testSchema}"."game_players" (
      "id" text PRIMARY KEY,
      "game_id" text NOT NULL,
      "agent_profile_id" text,
      "agent_revision_id" text,
      "persona" text NOT NULL,
      "joined_at" text NOT NULL
    );
    CREATE TABLE "${testSchema}"."agent_revisions" (
      "id" text PRIMARY KEY,
      "agent_profile_id" text NOT NULL,
      "fingerprint" text NOT NULL
    );
    CREATE TABLE "${testSchema}"."agent_competition_ratings" (
      "agent_profile_id" text PRIMARY KEY,
      "mu" double precision NOT NULL,
      "sigma" double precision NOT NULL
    );
    CREATE TABLE "${testSchema}"."free_game_queue" (
      "agent_profile_id" text PRIMARY KEY,
      "entered_at" text NOT NULL
    );
  `));
}

async function applyDeferredMigrations(db: DrizzleDB, testSchema: string): Promise<void> {
  await db.execute(sql.raw(await Bun.file(DEFERRED_PREFLIGHT_PATH).text()));
  const dropIndex = (await Bun.file(DROP_INDEX_PATH).text()).replace(
    '"agent_profiles_normalized_name_unique"',
    `"${testSchema}"."agent_profiles_normalized_name_unique"`,
  );
  await db.execute(sql.raw(dropIndex));
}

async function applyRepairMigration(db: DrizzleDB, testSchema: string): Promise<void> {
  const scopedMigration = (await Bun.file(REPAIR_PATH).text())
    .replaceAll('"agent_profiles"', `"${testSchema}"."agent_profiles"`)
    .replaceAll('"game_players"', `"${testSchema}"."game_players"`)
    .replaceAll('"games"', `"${testSchema}"."games"`);
  const statements = scopedMigration
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);

  await db.transaction(async (tx) => {
    for (const statement of statements) {
      await tx.execute(sql.raw(statement));
    }
  });
}

async function applyReservedNameSyncMigration(db: DrizzleDB, testSchema: string): Promise<void> {
  const scopedMigration = (await Bun.file(SYNC_RESERVED_NAMES_PATH).text())
    .replaceAll('"agent_profiles"', `"${testSchema}"."agent_profiles"`)
    .replaceAll('"game_players"', `"${testSchema}"."game_players"`)
    .replaceAll('"games"', `"${testSchema}"."games"`)
    .replaceAll('"agent_content_revisions"', `"${testSchema}"."agent_content_revisions"`)
    .replaceAll('"agent_moderation_reviews"', `"${testSchema}"."agent_moderation_reviews"`)
    .replaceAll('"moderation_claims"', `"${testSchema}"."moderation_claims"`)
    .replaceAll('"agent_screenings"', `"${testSchema}"."agent_screenings"`);
  const statements = scopedMigration
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);

  await db.transaction(async (tx) => {
    for (const statement of statements) {
      await tx.execute(sql.raw(statement));
    }
  });
}

async function expectRejected(db: DrizzleDB, statement: string): Promise<void> {
  let rejected = false;
  try {
    await db.execute(sql.raw(statement));
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
}

async function waitForProfileNamespaceLock(
  db: DrizzleDB,
  testSchema: string,
): Promise<{ roster_locks_acquired: boolean }> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const rows = await db.execute<{ roster_locks_acquired: boolean }>(sql.raw(`
      SELECT EXISTS (
        SELECT 1
        FROM pg_locks roster_lock
        JOIN pg_class roster_relation ON roster_relation.oid = roster_lock.relation
        JOIN pg_namespace roster_namespace ON roster_namespace.oid = roster_relation.relnamespace
        WHERE roster_lock.pid = waiting_lock.pid
          AND roster_lock.granted
          AND roster_lock.mode = 'ShareRowExclusiveLock'
          AND roster_namespace.nspname = '${testSchema}'
          AND roster_relation.relname IN ('games', 'game_players')
      ) AS roster_locks_acquired
      FROM pg_locks waiting_lock
      JOIN pg_class profile_relation ON profile_relation.oid = waiting_lock.relation
      JOIN pg_namespace profile_namespace ON profile_namespace.oid = profile_relation.relnamespace
      WHERE NOT waiting_lock.granted
        AND waiting_lock.mode = 'ExclusiveLock'
        AND profile_namespace.nspname = '${testSchema}'
        AND profile_relation.relname = 'agent_profiles'
      LIMIT 1
    `));
    if (rows[0]) return rows[0];
    await Bun.sleep(20);
  }
  throw new Error("Migration did not wait on the profile namespace lock");
}
