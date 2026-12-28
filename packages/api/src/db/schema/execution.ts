import type {
  GameExecutionStatusV1,
  Phase,
  DurableJsonObject,
  GameExecutionCursorV1,
  PlayerContinuityCapsule,
  HouseNarrativeContinuityV2,
  GameExecutionRetryV1,
  GameTurnIntentV1,
  GameTurnCommitResultV1,
  GamePublicationPayloadV1,
} from "@influence/engine";
import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  jsonb,
  uniqueIndex,
  index,
  check,
  foreignKey,
  unique,
  customType,
  serial,
} from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { games } from "./games.js";

// ---------------------------------------------------------------------------
// Durable Game Run Kernel
// ---------------------------------------------------------------------------

export type DurableRunSource = "api" | "simulation_import";

export type GameRunOwnerStatus = "active" | "closed" | "revoked" | "expired";

export type KernelHealthStatus = "healthy" | "degraded" | "suspended";

export const gameRunOwners = pgTable("game_run_owners", {
  id: text("id").primaryKey(), // UUID
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch").notNull(), // Durable stale-writer rejection token
  status: text("status").notNull().$type<GameRunOwnerStatus>().default("active"),
  runSource: text("run_source").notNull().$type<DurableRunSource>().default("api"),
  processId: text("process_id"),
  acquiredAt: text("acquired_at")
    .notNull()
    .default(sql`now()::text`),
  heartbeatAt: text("heartbeat_at")
    .notNull()
    .default(sql`now()::text`),
  expiresAt: text("expires_at"),
  closedAt: text("closed_at"),
  revokedAt: text("revoked_at"),
  lastPersistedEventSequence: integer("last_persisted_event_sequence").notNull().default(0),
  kernelHealth: text("kernel_health").notNull().$type<KernelHealthStatus>().default("healthy"),
  failureReason: text("failure_reason"),
  failureDetails: jsonb("failure_details").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_run_owners_owner_epoch_unique").on(table.ownerEpoch),
  uniqueIndex("game_run_owners_game_owner_epoch_unique").on(table.gameId, table.ownerEpoch),
  uniqueIndex("game_run_owners_one_active_per_game")
    .on(table.gameId)
    .where(sql`${table.status} = 'active'`),
  index("game_run_owners_game_id_idx").on(table.gameId),
  check("game_run_owners_status_check", sql`${table.status} IN ('active', 'closed', 'revoked', 'expired')`),
  check("game_run_owners_run_source_check", sql`${table.runSource} IN ('api', 'simulation_import')`),
  check("game_run_owners_kernel_health_check", sql`${table.kernelHealth} IN ('healthy', 'degraded', 'suspended')`),
  check("game_run_owners_last_persisted_event_sequence_check", sql`${table.lastPersistedEventSequence} >= 0`),
]);

/** One authoritative committed program counter per durable game. */
export const gameExecutionStates = pgTable("game_execution_states", {
  gameId: text("game_id")
    .primaryKey()
    .references(() => games.id, { onDelete: "cascade" }),
  contractVersion: integer("contract_version").notNull().default(1),
  ownerEpoch: text("owner_epoch").notNull(),
  status: text("status").notNull().$type<GameExecutionStatusV1>().default("ready"),
  committedTurnSequence: integer("committed_turn_sequence").notNull().default(0),
  eventHeadSequence: integer("event_head_sequence").notNull().default(0),
  eventHeadHash: text("event_head_hash"),
  dialogueHeadSequence: integer("dialogue_head_sequence").notNull().default(0),
  publicationHeadSequence: integer("publication_head_sequence").notNull().default(0),
  lastPresentationPhase: text("last_presentation_phase").$type<Phase>(),
  nextPublicationAvailableAt: text("next_publication_available_at"),
  xstateSnapshot: jsonb("xstate_snapshot").notNull().$type<DurableJsonObject>(),
  executionCursor: jsonb("execution_cursor").notNull().$type<GameExecutionCursorV1>(),
  playerContinuityCapsules: jsonb("player_continuity_capsules")
    .notNull()
    .$type<PlayerContinuityCapsule[]>()
    .default(sql`'[]'::jsonb`),
  houseNarrativeContinuity: jsonb("house_narrative_continuity")
    .$type<HouseNarrativeContinuityV2>(),
  retryState: jsonb("retry_state").$type<GameExecutionRetryV1>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  foreignKey({
    name: "game_execution_states_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check("game_execution_states_contract_version_check", sql`${table.contractVersion} = 1`),
  check("game_execution_states_status_check", sql`${table.status} IN ('ready', 'waiting_retry', 'terminal', 'repair_required')`),
  check("game_execution_states_heads_check", sql`
    ${table.committedTurnSequence} >= 0
    AND ${table.eventHeadSequence} >= 0
    AND ${table.dialogueHeadSequence} >= 0
    AND ${table.publicationHeadSequence} >= 0
  `),
  check("game_execution_states_event_hash_check", sql`
    (${table.eventHeadSequence} = 0 AND ${table.eventHeadHash} IS NULL)
    OR (
      ${table.eventHeadSequence} > 0
      AND ${table.eventHeadHash} ~ '^sha256:[0-9a-f]{64}$'
    )
  `),
  check("game_execution_states_retry_check", sql`
    (${table.status} = 'waiting_retry' AND ${table.retryState} IS NOT NULL)
    OR (${table.status} <> 'waiting_retry' AND ${table.retryState} IS NULL)
  `),
]);

/** Immutable planned intent and its optional single atomic commit. */
export const gameTurns = pgTable("game_turns", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  contractVersion: integer("contract_version").notNull().default(1),
  turnSequence: integer("turn_sequence").notNull(),
  status: text("status").notNull().$type<"planned" | "committed">().default("planned"),
  plannedOwnerEpoch: text("planned_owner_epoch").notNull(),
  committedOwnerEpoch: text("committed_owner_epoch"),
  baseEventSequence: integer("base_event_sequence").notNull(),
  baseDialogueSequence: integer("base_dialogue_sequence").notNull(),
  basePublicationSequence: integer("base_publication_sequence").notNull(),
  intent: payloadColumn("intent_object", "json-gzip").notNull().$type<StoredPayload<GameTurnIntentV1>>(),
  intentHash: text("intent_hash").notNull(),
  effectHash: text("effect_hash"),
  commitResult: payloadColumn("commit_result_object", "json-gzip").$type<StoredPayload<GameTurnCommitResultV1>>(),
  plannedAt: text("planned_at").notNull().default(sql`now()::text`),
  committedAt: text("committed_at"),
}, (table) => [
  ...payloadChecks("game_turns", { intent: [table.intent, "json-gzip"], commitResult: [table.commitResult, "json-gzip"] }),
  unique("game_turns_game_id_id_unique").on(table.gameId, table.id),
  uniqueIndex("game_turns_game_sequence_unique").on(table.gameId, table.turnSequence),
  uniqueIndex("game_turns_one_planned_per_game")
    .on(table.gameId)
    .where(sql`${table.status} = 'planned'`),
  index("game_turns_game_status_idx").on(table.gameId, table.status),
  foreignKey({
    name: "game_turns_planned_owner_fk",
    columns: [table.gameId, table.plannedOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_turns_committed_owner_fk",
    columns: [table.gameId, table.committedOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check("game_turns_contract_version_check", sql`${table.contractVersion} = 1`),
  check("game_turns_sequence_check", sql`${table.turnSequence} > 0`),
  check("game_turns_base_heads_check", sql`
    ${table.baseEventSequence} >= 0
    AND ${table.baseDialogueSequence} >= 0
    AND ${table.basePublicationSequence} >= 0
  `),
  check("game_turns_hashes_check", sql`
    ${table.intentHash} ~ '^sha256:[0-9a-f]{64}$'
    AND (${table.effectHash} IS NULL OR ${table.effectHash} ~ '^sha256:[0-9a-f]{64}$')
  `),
  check("game_turns_commit_shape_check", sql`
    (
      ${table.status} = 'planned'
      AND ${table.committedOwnerEpoch} IS NULL
      AND ${table.effectHash} IS NULL
      AND ${table.commitResult} IS NULL
      AND ${table.committedAt} IS NULL
    ) OR (
      ${table.status} = 'committed'
      AND ${table.committedOwnerEpoch} IS NOT NULL
      AND ${table.effectHash} IS NOT NULL
      AND ${table.commitResult} IS NOT NULL
      AND ${table.committedAt} IS NOT NULL
    )
  `),
]);

const xid8Column = customType<{ data: string; driverData: string }>({
  dataType() {
    return "xid8";
  },
});

/** Ordered, durable viewer feed. Null availableAt holds terminal output. */
export const gamePublications = pgTable("game_publications", {
  id: serial("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  publicationSequence: integer("publication_sequence").notNull(),
  turnId: text("turn_id").notNull(),
  turnSequence: integer("turn_sequence").notNull(),
  turnPublicationOrdinal: integer("turn_publication_ordinal").notNull(),
  contractVersion: integer("contract_version").notNull().default(1),
  kind: text("kind")
    .notNull()
    .$type<"canonical_event" | "transcript_entry" | "completion">(),
  payload: jsonb("payload").notNull().$type<GamePublicationPayloadV1>(),
  availableAt: text("available_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  /** Transaction ID stamped by trigger on insert/update for MVCC-safe delta polling. */
  mutationXid: xid8Column("mutation_xid").notNull().default(sql`pg_current_xact_id()`),
}, (table) => [
  uniqueIndex("game_publications_game_sequence_unique").on(table.gameId, table.publicationSequence),
  uniqueIndex("game_publications_turn_ordinal_unique").on(table.turnId, table.turnPublicationOrdinal),
  index("game_publications_available_idx")
    .on(table.gameId, table.publicationSequence, table.availableAt)
    .where(sql`${table.availableAt} IS NOT NULL`),
  index("game_publications_due_idx").on(table.availableAt, table.gameId, table.publicationSequence),
  index("game_publications_mutation_xid_idx")
    .on(table.mutationXid, table.gameId, table.availableAt)
    .where(sql`${table.availableAt} IS NOT NULL`),
  foreignKey({
    name: "game_publications_game_turn_fk",
    columns: [table.gameId, table.turnId],
    foreignColumns: [gameTurns.gameId, gameTurns.id],
  }),
  check("game_publications_contract_version_check", sql`${table.contractVersion} = 1`),
  check("game_publications_sequence_check", sql`
    ${table.publicationSequence} > 0
    AND ${table.turnSequence} > 0
    AND ${table.turnPublicationOrdinal} > 0
  `),
  check("game_publications_kind_check", sql`${table.kind} IN ('canonical_event', 'transcript_entry', 'completion')`),
]);

export const gameEvents = pgTable("game_events", {
  id: serial("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  sequence: integer("sequence").notNull(),
  eventType: text("event_type").notNull(),
  eventHash: text("event_hash").notNull(),
  ownerEpoch: text("owner_epoch")
    .notNull()
    .references(() => gameRunOwners.ownerEpoch),
  visibility: text("visibility").notNull(),
  payloadVersion: integer("payload_version").notNull().default(1),
  runSource: text("run_source").notNull().$type<DurableRunSource>().default("api"),
  sourcePointers: jsonb("source_pointers").$type<ReadonlyArray<Record<string, unknown>>>(),
  envelope: jsonb("envelope").notNull().$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_events_game_id_sequence_unique").on(table.gameId, table.sequence),
  index("game_events_game_id_idx").on(table.gameId),
  index("game_events_event_type_idx").on(table.eventType),
  foreignKey({
    name: "game_events_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check("game_events_sequence_positive_check", sql`${table.sequence} > 0`),
  check("game_events_visibility_check", sql`${table.visibility} IN ('public', 'player', 'producer', 'system')`),
  check("game_events_run_source_check", sql`${table.runSource} IN ('api', 'simulation_import')`),
  check("game_events_envelope_game_id_check", sql`${table.envelope} ? 'gameId' AND (${table.envelope}->>'gameId') = ${table.gameId}`),
  check("game_events_envelope_sequence_check", sql`${table.envelope} ? 'sequence' AND ((${table.envelope}->>'sequence')::integer) = ${table.sequence}`),
  check("game_events_envelope_type_check", sql`${table.envelope} ? 'type' AND (${table.envelope}->>'type') = ${table.eventType}`),
  check("game_events_envelope_payload_version_check", sql`${table.envelope} ? 'payloadVersion' AND ((${table.envelope}->>'payloadVersion')::integer) = ${table.payloadVersion}`),
]);
