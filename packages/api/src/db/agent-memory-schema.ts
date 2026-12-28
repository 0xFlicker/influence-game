import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import type {
  AgentMemoryGameKind,
  AgentMemoryNotebookDocument,
} from "@influence/engine/agent-memory-contract";
import type { StoredPayload } from "../services/payload-storage.js";
import { payloadChecks, payloadColumn } from "./payload-column.js";
import { users } from "./schema/accounts.js";
import { agentProfiles } from "./schema/agents.js";
import { games } from "./schema/games.js";

export type AgentMemoryCompactionJobStatus =
  | "queued"
  | "processing"
  | "completed"
  | "failed"
  | "skipped";

/**
 * Relational metadata for an agent's Cross-Game Memory Notebook.
 * The compacted notebook JSON body lives strictly in private object storage (`notebook_object`).
 */
export const agentMemoryNotebooks = pgTable(
  "agent_memory_notebooks",
  {
    agentProfileId: text("agent_profile_id")
      .primaryKey()
      .references(() => agentProfiles.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id),
    version: integer("version").notNull().default(0),
    v2WriteSeq: integer("v2_write_seq").notNull().default(0),
    compactedGameCount: integer("compacted_game_count").notNull().default(0),
    pendingInfluenceCount: integer("pending_influence_count").notNull().default(0),
    pendingWerewolfCount: integer("pending_werewolf_count").notNull().default(0),
    lastCompactedGameId: text("last_compacted_game_id").references(() => games.id, {
      onDelete: "set null",
    }),
    lastCompactedAt: timestamp("last_compacted_at", {
      withTimezone: true,
      mode: "string",
    }),
    notebook: payloadColumn("notebook_object", "json-gzip").$type<
      StoredPayload<AgentMemoryNotebookDocument>
    >(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("agent_memory_notebooks_owner_idx").on(t.ownerUserId, t.updatedAt),
    check("agent_memory_notebooks_version_check", sql`${t.version} >= 0`),
    check(
      "agent_memory_notebooks_compacted_count_check",
      sql`${t.compactedGameCount} >= 0`,
    ),
    ...payloadChecks("agent_memory_notebooks", {
      notebook: [t.notebook, "json-gzip"],
    }),
  ],
);

/**
 * Durable, idempotent post-game compaction jobs for Game Master Pass agents with Memory enabled.
 * One deterministic job per (agent_profile_id, game_id).
 */
export const agentMemoryCompactionJobs = pgTable(
  "agent_memory_compaction_jobs",
  {
    id: text("id").primaryKey(),
    agentProfileId: text("agent_profile_id")
      .notNull()
      .references(() => agentProfiles.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id),
    gameId: text("game_id")
      .notNull()
      .references(() => games.id, { onDelete: "cascade" }),
    gameKind: text("game_kind").$type<AgentMemoryGameKind>().notNull(),
    status: text("status")
      .$type<AgentMemoryCompactionJobStatus>()
      .notNull()
      .default("queued"),
    attempt: integer("attempt").notNull().default(0),
    leaseId: text("lease_id"),
    leaseUntil: timestamp("lease_until", { withTimezone: true, mode: "string" }),
    modelUsed: text("model_used"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "string",
    }),
  },
  (t) => [
    unique("agent_memory_compaction_jobs_agent_game_unique").on(
      t.agentProfileId,
      t.gameId,
    ),
    index("agent_memory_compaction_jobs_agent_created_idx").on(
      t.agentProfileId,
      t.createdAt,
    ),
    index("agent_memory_compaction_jobs_status_idx").on(t.status, t.updatedAt),
    check(
      "agent_memory_compaction_jobs_game_kind_check",
      sql`${t.gameKind} IN ('influence', 'werewolf')`,
    ),
    check(
      "agent_memory_compaction_jobs_status_check",
      sql`${t.status} IN ('queued', 'processing', 'completed', 'failed', 'skipped')`,
    ),
    check("agent_memory_compaction_jobs_attempt_check", sql`${t.attempt} >= 0`),
  ],
);

/**
 * Relational index mapping quoting agents to referenced player-owned opponent profiles
 * so opponent visibility/moderation/artwork changes invalidate quoting public snapshots.
 */
export const agentMemoryPublicQuoteOpponents = pgTable(
  "agent_memory_public_quote_opponents",
  {
    agentProfileId: text("agent_profile_id")
      .notNull()
      .references(() => agentProfiles.id, { onDelete: "cascade" }),
    opponentProfileId: text("opponent_profile_id")
      .notNull()
      .references(() => agentProfiles.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({
      name: "agent_memory_public_quote_opponents_pk",
      columns: [t.agentProfileId, t.opponentProfileId],
    }),
    index("agent_memory_public_quote_opponents_opp_idx").on(t.opponentProfileId),
  ],
);
