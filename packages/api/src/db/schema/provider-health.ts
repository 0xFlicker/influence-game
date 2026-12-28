import type { ProviderAttemptRecord } from "@influence/engine";
import { sql } from "drizzle-orm";
import { pgTable, text, integer, index, check, uniqueIndex, uuid, jsonb } from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { providerCallAttempts } from "./provider-journal.js";

export type ProviderHealthScopeKind = "provider" | "entry";

export type ProviderHealthState = "closed" | "open" | "probing";

export type ProviderHealthReason =
  | "rate_limit"
  | "authentication"
  | "configuration"
  | "service_error"
  | "transport_timeout"
  | "transport_error";

export type ProviderHealthEventKind =
  | "cooldown_expired"
  | "failure_recorded"
  | "success_recorded"
  | "opened"
  | "probe_started"
  | "probe_expired"
  | "probe_succeeded"
  | "probe_failed";

// ---------------------------------------------------------------------------
// Provider health (durable circuit-breaker authority)
// ---------------------------------------------------------------------------

export const providerHealthStates = pgTable("provider_health_states", {
  scopeKey: text("scope_key").primaryKey(),
  scopeKind: text("scope_kind").notNull().$type<ProviderHealthScopeKind>(),
  providerProfileId: text("provider_profile_id").notNull(),
  catalogId: text("catalog_id"),
  state: text("state").notNull().$type<ProviderHealthState>().default("closed"),
  reason: text("reason").$type<ProviderHealthReason>(),
  revision: integer("revision").notNull().default(1),
  consecutiveFailureCount: integer("consecutive_failure_count").notNull().default(0),
  windowStartedAt: text("window_started_at"),
  openedAt: text("opened_at"),
  cooldownUntil: text("cooldown_until"),
  lastFailureAt: text("last_failure_at"),
  lastSuccessAt: text("last_success_at"),
  lastAttemptId: text("last_attempt_id").references(() => providerCallAttempts.id),
  lastProbeEvidenceId: text("last_probe_evidence_id"),
  probeLeaseToken: text("probe_lease_token"),
  probeLeaseOwner: text("probe_lease_owner"),
  probeLeaseExpiresAt: text("probe_lease_expires_at"),
  lastProbeAt: text("last_probe_at"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("provider_health_states_provider_idx").on(table.providerProfileId, table.state),
  index("provider_health_states_catalog_idx").on(table.catalogId, table.state),
  check("provider_health_states_scope_check", sql`${table.scopeKind} IN ('provider', 'entry')`),
  check("provider_health_states_state_check", sql`${table.state} IN ('closed', 'open', 'probing')`),
  check("provider_health_states_reason_check", sql`${table.reason} IS NULL OR ${table.reason} IN ('authentication', 'configuration', 'service_error', 'transport_timeout', 'transport_error', 'rate_limit')`),
  check("provider_health_states_counts_check", sql`${table.revision} > 0 AND ${table.consecutiveFailureCount} >= 0`),
  check("provider_health_states_scope_shape_check", sql`
    (${table.scopeKind} = 'provider' AND ${table.catalogId} IS NULL)
    OR (${table.scopeKind} = 'entry' AND ${table.catalogId} IS NOT NULL)
  `),
  check("provider_health_states_probe_shape_check", sql`
    (
      ${table.state} = 'probing'
      AND ${table.probeLeaseToken} IS NOT NULL
      AND ${table.probeLeaseOwner} IS NOT NULL
      AND ${table.probeLeaseExpiresAt} IS NOT NULL
    ) OR (
      ${table.state} <> 'probing'
      AND ${table.probeLeaseToken} IS NULL
      AND ${table.probeLeaseOwner} IS NULL
      AND ${table.probeLeaseExpiresAt} IS NULL
    )
  `),
]);

/**
 * Exact coordinator-sanitized evidence for one fenced health probe. This is
 * operationally private and is exposed only through current admin/sysop or
 * producer MCP authority; public game surfaces never join this table.
 */
export const providerHealthProbeEvidence = pgTable("provider_health_probe_evidence", {
  id: text("id").primaryKey(),
  scopeKey: text("scope_key")
    .notNull()
    .references(() => providerHealthStates.scopeKey),
  leaseRevision: integer("lease_revision").notNull(),
  recordSha256: text("record_sha256").notNull(),
  record: payloadColumn("record_object", "json-gzip").notNull().$type<StoredPayload<ProviderAttemptRecord>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("provider_health_probe_evidence", { record: [table.record, "json-gzip"] }),
  uniqueIndex("provider_health_probe_evidence_scope_revision_idx")
    .on(table.scopeKey, table.leaseRevision),
  check("provider_health_probe_evidence_revision_check", sql`${table.leaseRevision} > 0`),
  check("provider_health_probe_evidence_hash_check", sql`${table.recordSha256} LIKE 'sha256:%'`),
]);

export const providerHealthEvents = pgTable("provider_health_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  scopeKey: text("scope_key")
    .notNull()
    .references(() => providerHealthStates.scopeKey),
  eventKind: text("event_kind").notNull().$type<ProviderHealthEventKind>(),
  fromState: text("from_state").$type<ProviderHealthState>(),
  toState: text("to_state").notNull().$type<ProviderHealthState>(),
  reason: text("reason").$type<ProviderHealthReason>(),
  revision: integer("revision").notNull(),
  attemptId: text("attempt_id").references(() => providerCallAttempts.id),
  actor: text("actor"),
  safeMetadata: jsonb("safe_metadata").$type<Record<string, unknown>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  index("provider_health_events_scope_idx").on(table.scopeKey, table.createdAt),
  check("provider_health_events_kind_check", sql`${table.eventKind} IN ('failure_recorded', 'success_recorded', 'opened', 'probe_started', 'probe_expired', 'probe_succeeded', 'probe_failed', 'cooldown_expired')`),
  check("provider_health_events_state_check", sql`
    (${table.fromState} IS NULL OR ${table.fromState} IN ('closed', 'open', 'probing'))
    AND ${table.toState} IN ('closed', 'open', 'probing')
  `),
  check("provider_health_events_reason_check", sql`${table.reason} IS NULL OR ${table.reason} IN ('authentication', 'configuration', 'service_error', 'transport_timeout', 'transport_error', 'rate_limit')`),
  check("provider_health_events_revision_check", sql`${table.revision} > 0`),
]);
