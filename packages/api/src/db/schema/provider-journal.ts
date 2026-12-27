import type { ProviderAttemptAccountingFacts } from "@influence/engine";
import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  jsonb,
  boolean,
  check,
  uniqueIndex,
  index,
  foreignKey,
} from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { gameTurns, gameRunOwners } from "./execution.js";
import { gameEvidenceManifests } from "./game-evidence.js";
import { games } from "./games.js";

// ---------------------------------------------------------------------------
// Provider call journal (authoritative dispatch and attempt reconciliation)
// ---------------------------------------------------------------------------

export type ProviderCallRateLimitOutcome =
  | "pending"
  | "recovered"
  | "exhausted";

export type ProviderCallAttemptStatus = "reserved" | "indeterminate" | "response_captured" | "pending_validation" | "terminal";

export type ProviderAttemptEvidenceState =
  | "pending"
  | "not_required"
  | "stored"
  | "aggregated"
  | "degraded";

export type ProviderAttemptSpendProjectionState =
  | "pending"
  | "projected"
  | "failed";

/** One stable semantic logical call. Its id is a deterministic coordinate hash. */
export const providerLogicalCalls = pgTable("provider_logical_calls", {
  preferredCatalogId: text("preferred_catalog_id"),
  id: text("id").primaryKey(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  actorId: text("actor_id"),
  actorName: text("actor_name").notNull(),
  actorRole: text("actor_role").notNull(),
  action: text("action").notNull(),
  phase: text("phase"),
  round: integer("round"),
  semanticCoordinate: jsonb("semantic_coordinate").$type<unknown>().notNull(),
  semanticCoordinateHash: text("semantic_coordinate_hash").notNull(),
  nextAttemptOrdinal: integer("next_attempt_ordinal").notNull().default(1),
  rateLimitCount: integer("rate_limit_count").notNull().default(0),
  rateLimitOutcome: text("rate_limit_outcome").$type<ProviderCallRateLimitOutcome>(),
  rateLimitTerminalReason: text("rate_limit_terminal_reason"),
  diagnosticsDegraded: boolean("diagnostics_degraded").notNull().default(false),
  evidenceFailureCount: integer("evidence_failure_count").notNull().default(0),
  acceptedAttemptId: text("accepted_attempt_id"),
  acceptedCatalogId: text("accepted_catalog_id"),
  acceptedValue: payloadColumn("accepted_value_object", "json-gzip").$type<StoredPayload<unknown>>(),
  acceptedValueSha256: text("accepted_value_sha256"),
  audioDelivery: payloadColumn("audio_delivery_object", "json-gzip").$type<StoredPayload<import("@influence/engine/audio-delivery").AcceptedAudioDelivery>>(),
  acceptedAt: text("accepted_at"),
  canonicalEventSequence: integer("canonical_event_sequence"),
  canonicalCommittedAt: text("canonical_committed_at"),
  gameTurnId: text("game_turn_id"),
  gameTurnSubcallSlot: integer("game_turn_subcall_slot"),
  gameTurnCommittedAt: text("game_turn_committed_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("provider_logical_calls", { acceptedValue: [table.acceptedValue, "json-gzip"], audioDelivery: [table.audioDelivery, "json-gzip"] }),
  check("provider_logical_calls_audio_delivery_accepted", sql`${table.audioDelivery} IS NULL OR ${table.acceptedAttemptId} IS NOT NULL`),
  uniqueIndex("provider_logical_calls_id_game_unique").on(table.id, table.gameId),
  index("provider_logical_calls_game_idx").on(table.gameId, table.createdAt),
  uniqueIndex("provider_logical_calls_turn_slot_unique")
    .on(table.gameTurnId, table.gameTurnSubcallSlot)
    .where(sql`${table.gameTurnId} IS NOT NULL`),
  foreignKey({
    name: "provider_logical_calls_game_turn_fk",
    columns: [table.gameId, table.gameTurnId],
    foreignColumns: [gameTurns.gameId, gameTurns.id],
  }),
  check(
    "provider_logical_calls_actor_role_check",
    sql`${table.actorRole} IN ('player', 'juror', 'house', 'system', 'producer')`,
  ),
  check("provider_logical_calls_ordinal_check", sql`${table.nextAttemptOrdinal} > 0`),
  check(
    "provider_logical_calls_round_check",
    sql`${table.round} IS NULL OR ${table.round} >= 0`,
  ),
  check(
    "provider_logical_calls_rate_limit_check",
    sql`
      ${table.rateLimitCount} >= 0
      AND ${table.evidenceFailureCount} >= 0
      AND (
        (${table.rateLimitCount} = 0 AND ${table.rateLimitOutcome} IS NULL AND ${table.rateLimitTerminalReason} IS NULL)
        OR (${table.rateLimitCount} > 0 AND ${table.rateLimitOutcome} IN ('pending', 'recovered', 'exhausted'))
      )
      AND (${table.rateLimitOutcome} = 'exhausted' OR ${table.rateLimitTerminalReason} IS NULL)
    `,
  ),
  check(
    "provider_logical_calls_accepted_shape_check",
    sql`
      (
        ${table.acceptedAttemptId} IS NULL
        AND ${table.acceptedCatalogId} IS NULL
        AND ${table.acceptedValue} IS NULL
        AND ${table.acceptedValueSha256} IS NULL
        AND ${table.acceptedAt} IS NULL
        AND ${table.canonicalEventSequence} IS NULL
        AND ${table.canonicalCommittedAt} IS NULL
      ) OR (
        ${table.acceptedAttemptId} IS NOT NULL
        AND ${table.acceptedCatalogId} IS NOT NULL
        AND ${table.acceptedValue} IS NOT NULL
        AND ${table.acceptedValueSha256} LIKE 'sha256:%'
        AND ${table.acceptedAt} IS NOT NULL
        AND (
          (${table.canonicalEventSequence} IS NULL AND ${table.canonicalCommittedAt} IS NULL)
          OR (${table.canonicalEventSequence} > 0 AND ${table.canonicalCommittedAt} IS NOT NULL)
        )
      )
    `,
  ),
  check(
    "provider_logical_calls_game_turn_shape_check",
    sql`
      (
        ${table.gameTurnId} IS NULL
        AND ${table.gameTurnSubcallSlot} IS NULL
        AND ${table.gameTurnCommittedAt} IS NULL
      ) OR (
        ${table.gameTurnId} IS NOT NULL
        AND ${table.gameTurnSubcallSlot} > 0
      )
    `,
  ),
]);

/** One dispatch reservation and terminal fact set per logical call ordinal. */
export const providerCallAttempts = pgTable("provider_call_attempts", {
  id: text("id").primaryKey(),
  logicalCallId: text("logical_call_id").notNull(),
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  ownerEpoch: text("owner_epoch").notNull(),
  authorityKind: text("authority_kind").$type<"game" | "episode_copy">().notNull().default("game"),
  gameOwnerEpoch: text("game_owner_epoch").generatedAlwaysAs(sql`CASE WHEN authority_kind = 'game' THEN owner_epoch END`),
  attemptOrdinal: integer("attempt_ordinal").notNull(),
  transportAttemptId: text("transport_attempt_id").notNull(),
  contextSourceHash: text("context_source_hash"),
  contextRevision: integer("context_revision"),
  reservationHash: text("reservation_hash").notNull(),
  terminalHash: text("terminal_hash"),
  status: text("status").notNull().$type<ProviderCallAttemptStatus>().default("reserved"),
  responseCapture: payloadColumn("response_capture_object", "json-gzip").$type<StoredPayload<import("@influence/engine").ProviderCapturedResponse>>(),
  responseCaptureHash: text("response_capture_hash"),
  responseCapturedAt: text("response_captured_at"),
  decodedCandidate: payloadColumn("decoded_candidate_object", "json-gzip").$type<StoredPayload<import("@influence/engine").ProviderCandidateValidation<unknown>>>(),
  candidateHash: text("candidate_hash"),
  validationClaimId: text("validation_claim_id"),
  validationOwnerEpoch: text("validation_owner_epoch"),
  transport: text("request_shape").notNull(),
  providerProfileId: text("provider_profile_id").notNull(),
  catalogId: text("catalog_id"),
  fallbackBudgetKey: text("fallback_budget_key"),
  rateCard: jsonb("rate_card").$type<import("@influence/engine").ModelRateCard>(),
  modelName: text("model_name").notNull(),
  startedAt: text("started_at").notNull(),
  indeterminateAt: text("indeterminate_at"),
  indeterminateReason: text("indeterminate_reason"),
  completedAt: text("completed_at"),
  latencyMs: integer("latency_ms"),
  outcomeKind: text("outcome_kind"),
  outcomeMessage: text("outcome_message"),
  retryable: boolean("retryable"),
  disposition: text("disposition"),
  providerRequestId: text("provider_request_id"),
  accounting: jsonb("accounting").$type<ProviderAttemptAccountingFacts>(),
  evidenceState: text("evidence_state")
    .notNull()
    .$type<ProviderAttemptEvidenceState>()
    .default("not_required"),
  evidenceManifestId: text("evidence_manifest_id")
    .references(() => gameEvidenceManifests.id),
  evidenceError: text("evidence_error"),
  spendProjectionState: text("spend_projection_state")
    .notNull()
    .$type<ProviderAttemptSpendProjectionState>()
    .default("pending"),
  spendProjectionError: text("spend_projection_error"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  check("provider_call_attempts_authority_kind_check", sql`${table.authorityKind} IN ('game', 'episode_copy')`),
  ...payloadChecks("provider_call_attempts", { responseCapture: [table.responseCapture, "json-gzip"], decodedCandidate: [table.decodedCandidate, "json-gzip"] }),
  check("provider_call_attempts_capture_shape_check", sql`
    ((${table.responseCapture} IS NULL AND ${table.responseCaptureHash} IS NULL AND ${table.responseCapturedAt} IS NULL)
      OR (${table.responseCapture} IS NOT NULL AND ${table.responseCaptureHash} ~ '^sha256:[a-f0-9]{64}$' AND ${table.responseCapturedAt} IS NOT NULL))
    AND ((${table.decodedCandidate} IS NULL AND ${table.candidateHash} IS NULL)
      OR (${table.responseCapture} IS NOT NULL AND ${table.decodedCandidate} IS NOT NULL AND ${table.candidateHash} ~ '^sha256:[a-f0-9]{64}$'))
    AND ((${table.validationClaimId} IS NULL AND ${table.validationOwnerEpoch} IS NULL)
      OR (${table.responseCapture} IS NOT NULL AND ${table.validationClaimId} IS NOT NULL AND ${table.validationOwnerEpoch} IS NOT NULL))
    AND (${table.status} NOT IN ('response_captured','pending_validation') OR ${table.responseCapture} IS NOT NULL)
    AND (${table.status} <> 'pending_validation' OR (${table.decodedCandidate} IS NOT NULL AND ${table.validationClaimId} IS NOT NULL))
  `),
  uniqueIndex("provider_call_attempts_id_game_unique").on(table.id, table.gameId),
  uniqueIndex("provider_call_attempts_call_ordinal_unique")
    .on(table.logicalCallId, table.attemptOrdinal),
  uniqueIndex("provider_call_attempts_transport_id_unique")
    .on(table.transportAttemptId),
  index("provider_call_attempts_game_idx").on(table.gameId, table.createdAt),
  index("provider_attempt_fallback_budget_idx").on(table.gameId, table.fallbackBudgetKey).where(sql`${table.fallbackBudgetKey} IS NOT NULL`),
  index("provider_call_attempts_game_catalog_idx")
    .on(table.gameId, table.catalogId),
  index("provider_call_attempts_projection_idx")
    .on(table.spendProjectionState, table.updatedAt),
  index("provider_call_attempts_evidence_idx")
    .on(table.evidenceState, table.updatedAt),
  foreignKey({
    name: "provider_call_attempts_logical_call_game_fk",
    columns: [table.logicalCallId, table.gameId],
    foreignColumns: [providerLogicalCalls.id, providerLogicalCalls.gameId],
  }),
  foreignKey({
    name: "provider_call_attempts_game_owner_fk",
    columns: [table.gameId, table.gameOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check("provider_call_attempts_context_check", sql`(${table.contextSourceHash} IS NULL AND ${table.contextRevision} IS NULL) OR (${table.contextSourceHash} IS NOT NULL AND ${table.contextRevision} IS NOT NULL AND ${table.contextSourceHash} ~ '^sha256:[a-f0-9]{64}$' AND ${table.contextRevision} BETWEEN 0 AND 3)`),
  check(
    "provider_call_attempts_ordinal_check",
    sql`${table.attemptOrdinal} > 0`,
  ),
  check(
    "provider_call_attempts_status_check",
    sql`${table.status} IN ('reserved', 'indeterminate', 'response_captured', 'pending_validation', 'terminal')`,
  ),
  check(
    "provider_call_attempts_request_shape_check",
    sql`${table.transport} IN ('chat_completions', 'responses')
      OR (
        char_length(${table.transport}) BETWEEN 3 AND 80
        AND ${table.transport} ~ '^[a-z][a-z0-9-]*([.][a-z][a-z0-9_-]*)+$'
      )`,
  ),
  check(
    "provider_call_attempts_outcome_check",
    sql`${table.outcomeKind} IS NULL OR ${table.outcomeKind} IN (
      'usable', 'refusal', 'rate_limit', 'service_error',
      'transport_timeout', 'transport_error', 'authentication',
      'configuration', 'request_error', 'context_overflow', 'cancellation', 'empty_output', 'malformed_output',
      'wrong_tool', 'undecodable_structured_output'
    )`,
  ),
  check(
    "provider_call_attempts_disposition_check",
    sql`${table.disposition} IS NULL OR ${table.disposition} IN ('accepted', 'retry_scheduled', 'exhausted')`,
  ),
  check(
    "provider_call_attempts_evidence_state_check",
    sql`${table.evidenceState} IN ('pending', 'not_required', 'stored', 'aggregated', 'degraded')`,
  ),
  check(
    "provider_call_attempts_spend_state_check",
    sql`${table.spendProjectionState} IN ('pending', 'projected', 'failed')`,
  ),
  check(
    "provider_call_attempts_terminal_shape_check",
    sql`
      (
        ${table.status} = 'reserved'
        AND ${table.terminalHash} IS NULL
        AND ${table.indeterminateAt} IS NULL
        AND ${table.indeterminateReason} IS NULL
        AND ${table.completedAt} IS NULL
        AND ${table.outcomeKind} IS NULL
        AND ${table.disposition} IS NULL
      ) OR (
        ${table.status} = 'indeterminate'
        AND ${table.terminalHash} IS NULL
        AND ${table.indeterminateAt} IS NOT NULL
        AND ${table.indeterminateReason} = 'owner_lost_before_terminal'
        AND ${table.completedAt} IS NULL
        AND ${table.outcomeKind} IS NULL
        AND ${table.disposition} IS NULL
      ) OR (
        ${table.status} IN ('response_captured','pending_validation')
        AND ${table.terminalHash} IS NULL
        AND ${table.completedAt} IS NOT NULL
        AND ${table.outcomeKind} IS NULL
        AND ${table.disposition} IS NULL
        AND ${table.latencyMs} >= 0
      ) OR (
        ${table.status} = 'terminal'
        AND ${table.terminalHash} IS NOT NULL
        AND ${table.completedAt} IS NOT NULL
        AND ${table.outcomeKind} IS NOT NULL
        AND ${table.disposition} IS NOT NULL
        AND ${table.latencyMs} >= 0
      )
    `,
  ),
]);

/**
 * Durable exact-evidence handoff. The private payload is removed only after a
 * deterministic object and manifest are linked to the terminal attempt.
 */
export const providerAttemptEvidenceOutbox = pgTable("provider_attempt_evidence_outbox", {
  attemptId: text("attempt_id").primaryKey(),
  logicalCallId: text("logical_call_id").notNull(),
  gameId: text("game_id").notNull(),
  ownerEpoch: text("owner_epoch").notNull(),
  authorityKind: text("authority_kind").$type<"game" | "episode_copy">().notNull().default("game"),
  gameOwnerEpoch: text("game_owner_epoch").generatedAlwaysAs(sql`CASE WHEN authority_kind = 'game' THEN owner_epoch END`),
  body: payloadColumn("body_object", "text-gzip").notNull().$type<StoredPayload<string>>(),
  bodySha256: text("body_sha256").notNull(),
  byteLength: integer("byte_length").notNull(),
  storageKey: text("storage_key").notNull(),
  manifestId: text("manifest_id").notNull(),
  manifestMetadata: jsonb("manifest_metadata")
    .$type<Record<string, unknown>>()
    .notNull(),
  reconciliationAttemptCount: integer("reconciliation_attempt_count").notNull().default(0),
  nextReconciliationAt: text("next_reconciliation_at").notNull().default(sql`now()::text`),
  claimToken: text("claim_token"),
  claimExpiresAt: text("claim_expires_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  check("provider_attempt_evidence_outbox_authority_kind_check", sql`${table.authorityKind} IN ('game', 'episode_copy')`),
  ...payloadChecks("provider_attempt_evidence_outbox", { body: [table.body, "text-gzip"] }),
  index("provider_attempt_evidence_outbox_ready_idx")
    .on(table.nextReconciliationAt, table.claimExpiresAt, table.createdAt),
  foreignKey({
    name: "provider_attempt_evidence_outbox_attempt_game_fk",
    columns: [table.attemptId, table.gameId],
    foreignColumns: [providerCallAttempts.id, providerCallAttempts.gameId],
  }),
  foreignKey({
    name: "provider_attempt_evidence_outbox_logical_call_game_fk",
    columns: [table.logicalCallId, table.gameId],
    foreignColumns: [providerLogicalCalls.id, providerLogicalCalls.gameId],
  }),
  foreignKey({
    name: "provider_attempt_evidence_outbox_game_owner_fk",
    columns: [table.gameId, table.gameOwnerEpoch],
    foreignColumns: [gameRunOwners.gameId, gameRunOwners.ownerEpoch],
  }),
  check(
    "provider_attempt_evidence_outbox_shape_check",
    sql`
      ${table.byteLength} > 0
      AND ${table.bodySha256} LIKE 'sha256:%'
      AND ${table.reconciliationAttemptCount} >= 0
      AND (
        (${table.claimToken} IS NULL AND ${table.claimExpiresAt} IS NULL)
        OR (${table.claimToken} IS NOT NULL AND ${table.claimExpiresAt} IS NOT NULL)
      )
    `,
  ),
]);
