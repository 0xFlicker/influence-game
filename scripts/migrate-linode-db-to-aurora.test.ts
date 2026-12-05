import { describe, expect, test } from "bun:test";
import {
  filterPgRestoreTocList,
  validateCutoverS3Prefix,
  verifyRestoredTableRowCounts,
} from "../packages/api/src/scripts/restore-database-from-s3";
import {
  parseDbCutoverArgs,
  resolveLinodeSshHost,
} from "./migrate-linode-db-to-aurora";

describe("Linode -> Aurora database cutover tooling", () => {
  test("parses staging args and requires explicit --confirm-prod for production", () => {
    expect(parseDbCutoverArgs(["--environment", "staging"], {})).toEqual({
      environment: "staging",
      awsProfile: "falsefloor-agents",
      awsRegion: "us-west-1",
      allowNonemptyTarget: false,
      allowActiveGames: false,
      allowLiveRehearsal: false,
      confirmProd: false,
    });

    expect(
      parseDbCutoverArgs(["--environment", "staging", "--allow-live-rehearsal"], {}),
    ).toMatchObject({
      environment: "staging",
      allowLiveRehearsal: true,
    });

    expect(() =>
      parseDbCutoverArgs(["--environment", "prod", "--confirm-prod", "--allow-live-rehearsal"], {}),
    ).toThrow(/only permitted on staging/);

    expect(() => parseDbCutoverArgs(["--environment", "prod"], {})).toThrow(
      /requires explicit --confirm-prod/,
    );

    expect(
      parseDbCutoverArgs(["--environment", "prod", "--confirm-prod"], {}),
    ).toMatchObject({
      environment: "prod",
      confirmProd: true,
    });
    expect(resolveLinodeSshHost("staging")).toBe("root@influence-staging.tail8a79ed.ts.net");
    expect(resolveLinodeSshHost("prod")).toBe("root@influence-prod.tail8a79ed.ts.net");
  });

  test("enforces safe _db-cutover/<runId> S3 prefixes", () => {
    expect(validateCutoverS3Prefix("_db-cutover/staging-123-abc")).toBe(
      "_db-cutover/staging-123-abc",
    );
    expect(() => validateCutoverS3Prefix("public/dump")).toThrow();
    expect(() => validateCutoverS3Prefix("_db-cutover/../other")).toThrow();
    expect(() => validateCutoverS3Prefix("_db-cutover/trailing/")).toThrow();
  });

  test("verifies exact table row parity while permitting forward migration/RBAC seed additions", () => {
    const expected = {
      "public.games": 72,
      "public.agent_profiles": 24,
      "drizzle.__drizzle_migrations": 110,
      "public.role_permissions": 18,
    };
    const actual = {
      "public.games": 72,
      "public.agent_profiles": 24,
      "drizzle.__drizzle_migrations": 112,
      "public.role_permissions": 18,
      "public.new_branch_table": 0,
    };
    const summary = verifyRestoredTableRowCounts(expected, actual);
    expect(summary.verifiedTables).toBe(4);
    expect(summary.totalSourceRows).toBe(224);
    expect(summary.seedDeltaTables).toEqual({
      "drizzle.__drizzle_migrations": { source: 110, target: 112 },
    });

    expect(() =>
      verifyRestoredTableRowCounts(expected, { ...actual, "public.games": 71 }),
    ).toThrow(/public\.games/);
  });

  test("filters SCHEMA public TOC entry while retaining drizzle schema and pgvector tables", () => {
    const sampleToc = [
      "; Archive created at 2026-12-04",
      "6; 2615 2200 SCHEMA - public postgres",
      "7; 2615 16389 SCHEMA - drizzle postgres",
      "225; 1259 24501 TABLE public game_memory_index postgres",
    ].join("\n");
    const filtered = filterPgRestoreTocList(sampleToc);
    expect(filtered).not.toContain("SCHEMA - public");
    expect(filtered).toContain("SCHEMA - drizzle");
    expect(filtered).toContain("TABLE public game_memory_index");
  });
});
