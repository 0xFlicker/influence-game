import type { Phase } from "@influence/engine";
import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  integer,
  timestamp,
  primaryKey,
  check,
  boolean,
  uuid,
  bigint,
  unique,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";
import { games } from "./games.js";

/** Sparse editorial metadata; canonical history and cut projects do not live here. */
export const productionMomentAnnotations = pgTable("production_moment_annotations", {
  gameId: text("game_id").notNull().references(() => games.id, {onDelete:"cascade"}),
  momentKey: text("moment_key").notNull(),
  tags: jsonb("tags").notNull().$type<Record<string,string>>(),
  revision: integer("revision").notNull(),
  updatedById: text("updated_by_id").notNull().references(() => users.id),
  updatedAt: timestamp("updated_at", {withTimezone:true}).notNull().defaultNow(),
}, table => [
  primaryKey({columns:[table.gameId,table.momentKey]}),
  check("production_moment_annotations_revision_positive",sql`${table.revision} > 0`),
  check("production_moment_annotations_tags_object",sql`jsonb_typeof(${table.tags}) = 'object'`),
]);

/** Editorial packaging is independent of canonical game state. */
export const gameEpisodePresentations = pgTable("game_episode_presentations", {
  gameId: text("game_id").primaryKey().references(() => games.id, { onDelete: "cascade" }),
  title: text("title"),
  description: text("description"),
  coverUrl: text("cover_url"),
  frameOrder: jsonb("frame_order").notNull().$type<string[]>().default(sql`'[]'::jsonb`),
  locked: boolean("locked").notNull().default(false),
  revision: integer("revision").notNull().default(0),
  status: text("status").notNull().$type<"queued" | "generating" | "ready" | "failed">().default("queued"),
  leaseToken: text("lease_token"),
  leaseUntil: text("lease_until"),
  failure: text("failure"),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, table => [check("episode_status_check", sql`${table.status} IN ('queued','generating','ready','failed')`)]);

/** Bounded automatic editorial jobs. Public reads expose only the publication. */
export const houseCutJobs = pgTable("house_cut_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  audience: text("audience").$type<"public" | "mystery" | "omniscient">().notNull(),
  status: text("status").$type<"queued" | "running" | "ready" | "failed">().notNull().default("queued"),
  source: payloadColumn("source_object", "json-gzip").$type<StoredPayload<import("@influence/engine/house-cuts/source").CutSource>>(),
  journal: payloadColumn("journal_object", "json-gzip").$type<StoredPayload<import("@influence/engine/house-cuts/trial").CutTrialJournal>>(),
  publication: payloadColumn("publication_object", "json-gzip").$type<StoredPayload<import("@influence/engine/house-cuts/publication").HouseCutsPublication>>(),
  leaseToken: uuid("lease_token"), leaseUntil: timestamp("lease_until", { withTimezone: true }),
  failure: text("failure"),
  requestedBy: text("requested_by"),
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...payloadChecks("house_cut_jobs", { source: [t.source, "json-gzip"], journal: [t.journal, "json-gzip"], publication: [t.publication, "json-gzip"] }),unique("house_cut_game_audience").on(t.gameId, t.audience),
  check("house_cut_audience", sql`${t.audience} IN ('public','mystery','omniscient')`),
  check("house_cut_status", sql`${t.status} IN ('queued','running','ready','failed')`),
  check("house_cut_jobs_cost_microusd_check", sql`${t.costMicrousd} IS NULL OR ${t.costMicrousd} >= 0`)]);

export type DiaryHighlightPublicationSource = "producer" | "house_backfill";

export interface PublishedDiaryHighlightEntry {
  highlightId: string;
  questionTranscriptId: number;
  answerTranscriptId: number;
  playerId: string;
  round: number;
  precedingPhase: Phase;
  exchangeIndex: number;
  isJuror?: boolean;
}

export const gameDiaryHighlightPublications = pgTable("game_diary_highlight_publications", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
  source: text("source").notNull().$type<DiaryHighlightPublicationSource>(),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  entries: jsonb("entries").$type<PublishedDiaryHighlightEntry[]>().notNull().default(sql`'[]'::jsonb`),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_diary_highlight_publications_game_revision_unique").on(table.gameId, table.revision),
  index("game_diary_highlight_publications_game_created_idx").on(table.gameId, table.createdAt),
  check("game_diary_highlight_publications_revision_positive_check", sql`${table.revision} > 0`),
  check("game_diary_highlight_publications_source_check", sql`${table.source} IN ('producer', 'house_backfill')`),
]);
