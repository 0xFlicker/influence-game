import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  bigint,
  customType,
  timestamp,
  primaryKey,
  index,
  check,
} from "drizzle-orm/pg-core";
import { games } from "./games.js";

// ---------------------------------------------------------------------------
// Agent Memories (operational, per-game)
// ---------------------------------------------------------------------------

export const agentMemories = pgTable("agent_memories", {
  id: text("id").primaryKey(), // UUID
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  agentId: text("agent_id").notNull(), // game_player id
  round: integer("round").notNull(),
  memoryType: text("memory_type").notNull(), // ally, threat, note, vote_history, reflection
  subject: text("subject"), // player name or null
  content: text("content").notNull(),
  createdAt: bigint("created_at", { mode: "number" })
    .notNull()
    .default(sql`(extract(epoch from now()))::bigint`),
});

export const MEMORY_EMBEDDING_DIMENSIONS = 256 as const;

const halfvec256 = customType<{ data: number[]; driverData: string }>({
  dataType() {
    return `halfvec(${MEMORY_EMBEDDING_DIMENSIONS})`;
  },
  toDriver(value) {
    if (!Array.isArray(value) || value.length !== MEMORY_EMBEDDING_DIMENSIONS || value.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
      throw new Error(`Expected finite ${MEMORY_EMBEDDING_DIMENSIONS}-dimensional embedding vector`);
    }
    return `[${value.join(",")}]`;
  },
  fromDriver(value) {
    if (typeof value !== "string") {
      throw new Error("Expected pgvector string representation from driver");
    }
    const trimmed = value.trim();
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
      throw new Error("Malformed pgvector literal");
    }
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => Number(part));
  },
});

const tsvectorColumn = customType<{ data: string; driverData: string }>({
  dataType() {
    return "tsvector";
  },
  toDriver(value) {
    return value;
  },
  fromDriver(value) {
    return String(value);
  },
});

export type GameMemoryIndexScope = "public" | "mingle" | "huddle" | "diary";

export const gameMemoryIndex = pgTable(
  "game_memory_index",
  {
    gameId: text("game_id")
      .notNull()
      .references(() => games.id, { onDelete: "cascade" }),
    entrySequence: integer("entry_sequence").notNull(),
    round: integer("round").notNull(),
    phase: text("phase").notNull(),
    scope: text("scope").$type<GameMemoryIndexScope>().notNull(),
    speakerPlayerId: text("speaker_player_id"),
    audiencePlayerIds: text("audience_player_ids").array(),
    mentionedPlayerIds: text("mentioned_player_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    lexicalTokens: tsvectorColumn("lexical_tokens").notNull(),
    embedding: halfvec256("embedding"),
    embeddingModel: text("embedding_model"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ name: "game_memory_index_pk", columns: [table.gameId, table.entrySequence] }),
    index("game_memory_index_game_round_idx").on(table.gameId, table.round, table.entrySequence),
    check("game_memory_index_entry_sequence_check", sql`${table.entrySequence} >= 1`),
    check("game_memory_index_scope_check", sql`${table.scope} IN ('public', 'mingle', 'huddle', 'diary')`),
    check(
      "game_memory_index_audience_privacy_check",
      sql`(${table.scope} = 'public' AND ${table.audiencePlayerIds} IS NULL) OR (${table.scope} IN ('mingle', 'huddle', 'diary') AND ${table.audiencePlayerIds} IS NOT NULL AND cardinality(${table.audiencePlayerIds}) >= 1)`,
    ),
    check(
      "game_memory_index_embedding_model_check",
      sql`(${table.embedding} IS NULL) = (${table.embeddingModel} IS NULL)`,
    ),
  ],
);
