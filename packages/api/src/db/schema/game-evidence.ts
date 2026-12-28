import type { RetrospectiveInputV1 } from "@influence/engine";
import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  timestamp,
  check,
  jsonb,
  uniqueIndex,
  index,
  foreignKey,
  serial,
} from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";
import { agentProfiles } from "./agents.js";
import { gameRunOwners, gameEvents } from "./execution.js";
import { games, gamePlayers } from "./games.js";

/** One frozen private context per game; canonical history owns all speech/progress. */
export const gameRetrospectiveInputs = pgTable("game_retrospective_inputs", {
  gameId: text("game_id").primaryKey().references(() => games.id, { onDelete: "cascade" }),
  contractVersion: integer("contract_version").notNull().default(1),
  outcomeEventSequence: integer("outcome_event_sequence").notNull(),
  outcomeEventHash: text("outcome_event_hash").notNull(),
  inputHash: text("input_hash").notNull(),
  input: payloadColumn("input_object", "json-gzip").notNull().$type<StoredPayload<RetrospectiveInputV1>>(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  ...payloadChecks("game_retrospective_inputs", { input: [table.input, "json-gzip"] }),
  check("game_retrospective_inputs_version_check", sql`${table.contractVersion} = 1`),
  check("game_retrospective_inputs_source_check", sql`${table.outcomeEventSequence} > 0 AND ${table.outcomeEventHash} ~ '^sha256:[0-9a-f]{64}$' AND ${table.inputHash} ~ '^sha256:[0-9a-f]{64}$'`),

]);

export type EvidenceRedactionStatus = "active" | "expired" | "redacted";

export type CognitiveArtifactType = "reasoning" | "thinking" | "strategy";

export type CognitiveArtifactActorRole = "player" | "juror" | "house" | "system" | "producer";

export type CognitiveArtifactVisibilityStatus = "active" | "capture_degraded";

export type CognitiveArtifactReadOutcome =
  | "allowed"
  | "denied"
  | "not_captured"
  | "not_captured_for_game"
  | "capture_degraded"
  | "expired"
  | "redacted";

export const gameCheckpoints = pgTable("game_checkpoints", {
  id: text("id").primaryKey(), // UUID
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch")
    .notNull()
    .references(() => gameRunOwners.ownerEpoch),
  lastEventSequence: integer("last_event_sequence").notNull(),
  checkpointKind: text("checkpoint_kind").notNull().default("phase_boundary"),
  actorCoordinate: text("actor_coordinate").notNull().default("none"),
  phase: text("phase"),
  round: integer("round"),
  eventHeadHash: text("event_head_hash").notNull(),
  projectionHash: text("projection_hash").notNull(),
  snapshot: payloadColumn("snapshot_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  transcriptCursor: jsonb("transcript_cursor").$type<Record<string, unknown>>(),
  tokenCostCursor: jsonb("token_cost_cursor").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("game_checkpoints", { snapshot: [table.snapshot, "json-gzip"] }),
  uniqueIndex("game_checkpoints_boundary_unique").on(
    table.gameId,
    table.lastEventSequence,
    table.checkpointKind,
    table.actorCoordinate,
  ),
  index("game_checkpoints_game_id_idx").on(table.gameId),
  foreignKey({
    name: "game_checkpoints_game_owner_fk",
    columns: [table.gameId, table.ownerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_checkpoints_event_boundary_fk",
    columns: [table.gameId, table.lastEventSequence],
    foreignColumns: [gameEvents.gameId, gameEvents.sequence],
  }),
  check("game_checkpoints_checkpoint_kind_check", sql`${table.checkpointKind} IN ('initial', 'phase_boundary', 'terminal')`),
  check("game_checkpoints_last_event_sequence_check", sql`${table.lastEventSequence} >= 0`),
]);

export const gameEvidenceManifests = pgTable("game_evidence_manifests", {
  id: text("id").primaryKey(), // UUID
  /** Immutable insertion XID for cursor snapshot visibility; historical rows remain null. */
  indexInsertXid: text("index_insert_xid").default(sql`pg_current_xact_id()::text`),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch")
    .notNull(),
  authorityKind: text("authority_kind").$type<"game" | "episode_copy">().notNull().default("game"),
  gameOwnerEpoch: text("game_owner_epoch").generatedAlwaysAs(sql`CASE WHEN authority_kind = 'game' THEN owner_epoch END`),
  eventSequence: integer("event_sequence"),
  decisionId: text("decision_id"),
  evidenceType: text("evidence_type").notNull(),
  retentionClass: text("retention_class").notNull().default("debug"),
  accessScope: text("access_scope").notNull().default("producer_admin"),
  redactionStatus: text("redaction_status").notNull().$type<EvidenceRedactionStatus>().default("active"),
  expiresAt: text("expires_at"),
  redactedAt: text("redacted_at"),
  storageProvider: text("storage_provider"),
  storageBucket: text("storage_bucket"),
  storageKey: text("storage_key"),
  sourcePointers: jsonb("source_pointers").$type<ReadonlyArray<Record<string, unknown>>>(),
  metadata: jsonb("metadata").notNull().$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  check("game_evidence_manifests_authority_kind_check", sql`${table.authorityKind} IN ('game', 'episode_copy')`),
  index("game_evidence_manifests_game_id_idx").on(table.gameId),
  index("game_evidence_manifests_event_sequence_idx").on(table.gameId, table.eventSequence),
  index("game_evidence_manifests_game_owner_decision_id_idx").on(
    table.gameId,
    table.ownerEpoch,
    table.decisionId,
  ),
  foreignKey({
    name: "game_evidence_owner_epoch_fk",
    columns: [table.gameOwnerEpoch],
    foreignColumns: [gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_evidence_manifests_game_owner_fk",
    columns: [table.gameId, table.gameOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  foreignKey({
    name: "game_evidence_manifests_event_boundary_fk",
    columns: [table.gameId, table.eventSequence],
    foreignColumns: [gameEvents.gameId, gameEvents.sequence],
  }),
  check("game_evidence_manifests_retention_class_check", sql`${table.retentionClass} IN ('debug', 'audit', 'legal_hold')`),
  check("game_evidence_manifests_access_scope_check", sql`${table.accessScope} IN ('producer_admin')`),
  check("game_evidence_manifests_redaction_status_check", sql`${table.redactionStatus} IN ('active', 'expired', 'redacted')`),
  check("game_evidence_manifests_event_sequence_check", sql`${table.eventSequence} IS NULL OR ${table.eventSequence} > 0`),
]);

export const gameEvidenceManifestReads = pgTable("game_evidence_manifest_reads", {
  id: serial("id").primaryKey(),
  manifestId: text("manifest_id")
    .notNull(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  accessorUserId: text("accessor_user_id").references(() => users.id),
  accessorRole: text("accessor_role"),
  purpose: text("purpose").notNull(),
  outcome: text("outcome").notNull(),
  readAt: text("read_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_evidence_manifest_reads_manifest_id_idx").on(table.manifestId),
  index("game_evidence_manifest_reads_game_id_idx").on(table.gameId),
  foreignKey({
    name: "evidence_reads_manifest_fk",
    columns: [table.manifestId],
    foreignColumns: [gameEvidenceManifests.id],
  }),
  check("game_evidence_manifest_reads_outcome_check", sql`${table.outcome} IN ('allowed', 'denied', 'expired', 'redacted')`),
]);

// ---------------------------------------------------------------------------
// Producer-only decision fallback and repair ledger (R5)
// ---------------------------------------------------------------------------

export const gameDecisionRepairs = pgTable("game_decision_repairs", {
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id, { onDelete: "cascade" }),
  ownerEpoch: text("owner_epoch"),
  round: integer("round").notNull(),
  phase: text("phase").notNull(),
  actorId: text("actor_id").notNull(),
  actorName: text("actor_name"),
  action: text("action").notNull(),
  reason: text("reason").notNull(),
  repairedFields: jsonb("repaired_fields").notNull().$type<string[]>(),
  originalInvalidValue: jsonb("original_invalid_value"),
  chosenRepair: jsonb("chosen_repair").notNull(),
  model: text("model"),
  seed: text("seed").notNull(),
  recordedAt: text("recorded_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  uniqueIndex("game_decision_repairs_game_seed_unique").on(table.gameId, table.seed),
  index("game_decision_repairs_game_round_idx").on(table.gameId, table.round, table.recordedAt),
]);

// ---------------------------------------------------------------------------
// Cognitive Artifacts (user-facing split decision artifacts, new games only)
// ---------------------------------------------------------------------------

export const gameCognitiveArtifacts = pgTable("game_cognitive_artifacts", {
  id: text("id").primaryKey(), // UUID
  /** Immutable insertion XID for cursor snapshot visibility; historical rows remain null. */
  indexInsertXid: text("index_insert_xid").default(sql`pg_current_xact_id()::text`),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  captureVersion: integer("capture_version").notNull().default(1),
  eventSequence: integer("event_sequence"),
  /**
   * Durable private-decision id shared with dialogue modern capture for narrative
   * exact correlation. Nullable; never backfilled on historical rows.
   */
  decisionId: text("decision_id"),
  artifactType: text("artifact_type").notNull().$type<CognitiveArtifactType>(),
  actorRole: text("actor_role").notNull().$type<CognitiveArtifactActorRole>(),
  actorPlayerId: text("actor_player_id").references(() => gamePlayers.id),
  actorUserId: text("actor_user_id").references(() => users.id),
  actorAgentProfileId: text("actor_agent_profile_id").references(() => agentProfiles.id),
  action: text("action").notNull(),
  phase: text("phase"),
  round: integer("round"),
  visibilityStatus: text("visibility_status").notNull().$type<CognitiveArtifactVisibilityStatus>().default("active"),
  payloadByteLength: integer("payload_byte_length").notNull(),
  payload: payloadColumn("payload_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  diagnostics: jsonb("diagnostics").$type<Record<string, unknown>>(),
  retentionClass: text("retention_class").notNull().default("debug"),
  redactionStatus: text("redaction_status").notNull().$type<EvidenceRedactionStatus>().default("active"),
  expiresAt: text("expires_at"),
  redactedAt: text("redacted_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("game_cognitive_artifacts", { payload: [table.payload, "json-gzip"] }),
  index("game_cognitive_artifacts_game_type_actor_idx").on(table.gameId, table.artifactType, table.actorPlayerId),
  index("game_cognitive_artifacts_game_phase_round_idx").on(table.gameId, table.phase, table.round),
  index("game_cognitive_artifacts_game_action_idx").on(table.gameId, table.action),
  index("game_cognitive_artifacts_event_sequence_idx").on(table.gameId, table.eventSequence),
  index("game_cognitive_artifacts_game_decision_id_idx").on(table.gameId, table.decisionId),
  foreignKey({
    name: "game_cognitive_artifacts_event_boundary_fk",
    columns: [table.gameId, table.eventSequence],
    foreignColumns: [gameEvents.gameId, gameEvents.sequence],
  }),
  check("game_cognitive_artifacts_capture_version_check", sql`${table.captureVersion} > 0`),
  check("game_cognitive_artifacts_artifact_type_check", sql`${table.artifactType} IN ('reasoning', 'thinking', 'strategy')`),
  check("game_cognitive_artifacts_actor_role_check", sql`${table.actorRole} IN ('player', 'juror', 'house', 'system', 'producer')`),
  check("game_cognitive_artifacts_visibility_status_check", sql`${table.visibilityStatus} IN ('active', 'capture_degraded')`),
  check("game_cognitive_artifacts_retention_class_check", sql`${table.retentionClass} IN ('debug', 'audit', 'legal_hold')`),
  check("game_cognitive_artifacts_redaction_status_check", sql`${table.redactionStatus} IN ('active', 'expired', 'redacted')`),
  check("game_cognitive_artifacts_event_sequence_check", sql`${table.eventSequence} IS NULL OR ${table.eventSequence} > 0`),
  check("game_cognitive_artifacts_round_check", sql`${table.round} IS NULL OR ${table.round} >= 0`),
  check("game_cognitive_artifacts_payload_byte_length_check", sql`${table.payloadByteLength} >= 0`),
]);

export const gameCognitiveArtifactReads = pgTable("game_cognitive_artifact_reads", {
  id: serial("id").primaryKey(),
  artifactId: text("artifact_id"),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  actorPlayerId: text("actor_player_id").references(() => gamePlayers.id),
  artifactType: text("artifact_type").$type<CognitiveArtifactType>(),
  accessorUserId: text("accessor_user_id").references(() => users.id),
  authProfile: text("auth_profile"),
  purpose: text("purpose").notNull(),
  outcome: text("outcome").notNull().$type<CognitiveArtifactReadOutcome>(),
  denialReason: text("denial_reason"),
  readAt: text("read_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_cognitive_artifact_reads_artifact_id_idx").on(table.artifactId),
  index("game_cognitive_artifact_reads_game_id_idx").on(table.gameId),
  index("game_cognitive_artifact_reads_accessor_user_id_idx").on(table.accessorUserId),
  foreignKey({
    name: "cognitive_artifact_reads_artifact_fk",
    columns: [table.artifactId],
    foreignColumns: [gameCognitiveArtifacts.id],
  }),
  check("game_cognitive_artifact_reads_artifact_type_check", sql`${table.artifactType} IS NULL OR ${table.artifactType} IN ('reasoning', 'thinking', 'strategy')`),
  check("game_cognitive_artifact_reads_outcome_check", sql`${table.outcome} IN ('allowed', 'denied', 'not_captured', 'not_captured_for_game', 'capture_degraded', 'expired', 'redacted')`),
]);
