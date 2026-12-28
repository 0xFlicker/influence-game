import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { users } from "./schema/accounts.js";
import { competitionVersions, puzzlerMatches } from "./puzzler-schema";
import { payloadChecks, payloadColumn } from "./payload-column";

export const puzzlerPackageJobs = pgTable("puzzler_package_jobs", {
  id: text("id").primaryKey(),
  kind: text("kind").$type<"install" | "qualify">().notNull(),
  stage: text("stage").$type<"queued" | "running" | "ready" | "failed">().notNull(),
  actorId: text("actor_id").notNull().references(() => users.id),
  sourceDigest: text("source_digest").notNull(),
  baseDigest: text("base_digest").notNull(),
  archive: payloadColumn("archive_object", "binary").notNull(),
  versionDigest: text("version_digest").references(() => competitionVersions.digest),
  gameId: text("game_id").references(() => puzzlerMatches.gameId),
  evidence: payloadColumn("evidence_object", "json-gzip"),
  error: text("error"),
  lease: text("lease"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...payloadChecks("puzzler_package_jobs", { archive: [t.archive,"binary"], evidence: [t.evidence,"json-gzip"] }),
  uniqueIndex("puzzler_package_install_identity").on(t.sourceDigest).where(sql`${t.kind} = 'install'`),
  uniqueIndex("puzzler_package_qualify_identity").on(t.sourceDigest,t.versionDigest).where(sql`${t.kind} = 'qualify'`),
  index("puzzler_package_job_claim").on(t.stage,t.leaseUntil,t.createdAt),
  index("puzzler_package_job_version").on(t.versionDigest,t.kind),
  index("puzzler_package_job_base").on(t.baseDigest,t.kind),
  check("puzzler_package_job_kind", sql`${t.kind} in ('install','qualify')`),
  check("puzzler_package_qualify_version", sql`${t.kind} <> 'qualify' or ${t.versionDigest} is not null`),
  check("puzzler_package_job_stage", sql`${t.stage} in ('queued','running','ready','failed')`),
]);
