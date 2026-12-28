import { sql } from "drizzle-orm";
import { bigint, check, foreignKey, index, integer, pgTable, primaryKey, text, timestamp, unique } from "drizzle-orm/pg-core";
import { users } from "./schema/accounts.js";
import { agentProfiles } from "./schema/agents.js";
import { games } from "./schema/games.js";
import { payloadColumn, payloadChecks } from "./payload-column";

/** Metadata is relational; every package, checkpoint and evidence body is an immutable object. */
export const competitions = pgTable("competitions", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull().references(() => users.id),
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  specification: payloadColumn("specification_object", "text-gzip").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => payloadChecks("competitions", { specification: [t.specification, "text-gzip"] }));

export const competitionRuntimeArtifacts = pgTable("competition_runtime_artifacts", {
  digest: text("digest").primaryKey(),
  kind: text("kind").notNull().$type<"build" | "runtime" | "renderer" | "author">(),
  platform: text("platform").notNull(),
  body: payloadColumn("body_object", "binary").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [...payloadChecks("competition_runtime_artifacts", { body: [t.body, "binary"] }),
  check("competition_artifact_kind_check", sql`${t.kind} IN ('build','runtime','renderer','author')`)]);

export const competitionVersions = pgTable("competition_versions", {
  digest: text("digest").primaryKey(),
  competitionId: text("competition_id").notNull().references(() => competitions.id),
  version: integer("version").notNull(),
  status: text("status").notNull().$type<"candidate" | "qualified" | "rejected">(),
  manifest: payloadColumn("manifest_object", "json-gzip").notNull(),
  files: payloadColumn("files_object", "json-gzip").notNull(),
  qualification: payloadColumn("qualification_object", "json-gzip"),
  portableArchive: payloadColumn("portable_archive_object", "binary"),
  portableSourceDigest: text("portable_source_digest"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [...payloadChecks("competition_versions", { manifest: [t.manifest, "json-gzip"], files: [t.files, "json-gzip"], qualification: [t.qualification, "json-gzip"], portableArchive: [t.portableArchive, "binary"] }),
  index("competition_portable_source_lookup").on(t.portableSourceDigest),
  check("competition_portable_source_pair", sql`(${t.portableArchive} is null) = (${t.portableSourceDigest} is null)`),
  unique("competition_version_number_unique").on(t.competitionId, t.version),
  check("competition_version_status_check", sql`${t.status} IN ('candidate','qualified','rejected')`),
  check("competition_version_qualification_check", sql`${t.status} != 'qualified' OR ${t.qualification} IS NOT NULL`)]);

export const competitionPackageOperations = pgTable("competition_package_operations", {
  id: text("id").primaryKey(),
  actorId: text("actor_id").notNull().references(() => users.id),
  fingerprint: text("fingerprint").notNull(),
  ownerEpoch: text("owner_epoch"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  stage: text("stage").notNull().$type<"building" | "checking" | "ready" | "failed">(),
  versionDigest: text("version_digest").references(() => competitionVersions.digest),
  evidence: payloadColumn("evidence_object", "json-gzip"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [...payloadChecks("competition_package_operations", { evidence: [t.evidence, "json-gzip"] }),
  check("competition_operation_stage_check", sql`${t.stage} IN ('building','checking','ready','failed')`)]);

export const puzzlerMatches = pgTable("puzzler_matches", {
  gameId: text("game_id").primaryKey().references(() => games.id),
  versionDigest: text("version_digest").notNull().references(() => competitionVersions.digest),
  requestId: text("request_id").notNull(),
  requestHash: text("request_hash").notNull(),
  ownerId: text("owner_id").notNull().references(() => users.id),
  head: integer("head").notNull().default(0),
  headHash: text("head_hash").notNull(),
  commissionHash: text("commission_hash").notNull(),
  status: text("status").notNull().$type<"ready" | "running" | "interrupted" | "completed">(),
  input: payloadColumn("input_object", "json-gzip").notNull(),
  checkpoint: payloadColumn("checkpoint_object", "json-gzip").notNull(),
  failure: text("failure"),
}, t => [...payloadChecks("puzzler_matches", { input: [t.input, "json-gzip"], checkpoint: [t.checkpoint, "json-gzip"] }),
  unique("puzzler_request_unique").on(t.ownerId, t.requestId),
  check("puzzler_head_check", sql`${t.head} >= 0`),
  check("puzzler_status_check", sql`${t.status} IN ('ready','running','interrupted','completed')`)]);

export const puzzlerSeats = pgTable("puzzler_seats", {
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  seatId: text("seat_id").notNull(),
  ordinal: integer("ordinal").notNull(),
  agentProfileId: text("agent_profile_id").references(() => agentProfiles.id),
  ownerId: text("owner_id").references(() => users.id),
  frozen: payloadColumn("frozen_object", "json-gzip").notNull(),
}, t => [...payloadChecks("puzzler_seats", { frozen: [t.frozen, "json-gzip"] }),
  primaryKey({ columns: [t.gameId, t.seatId] }), unique("puzzler_seat_ordinal_unique").on(t.gameId, t.ordinal)]);

export const puzzlerEvents = pgTable("puzzler_events", {
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  sequence: integer("sequence").notNull(),
  priorHash: text("prior_hash").notNull(),
  eventHash: text("event_hash").notNull(),
  kind: text("kind").notNull().$type<"initialized" | "domain" | "communication" | "result">(),
  body: payloadColumn("body_object", "json-gzip").notNull(),
  checkpoint: payloadColumn("checkpoint_object", "json-gzip").notNull(),
}, t => [...payloadChecks("puzzler_events", { body: [t.body, "json-gzip"], checkpoint: [t.checkpoint, "json-gzip"] }),
  primaryKey({ columns: [t.gameId, t.sequence] }), unique("puzzler_event_hash_unique").on(t.gameId, t.eventHash)]);

export const puzzlerTurns = pgTable("puzzler_turns", {
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  slot: text("slot").notNull(),
  baseHead: integer("base_head").notNull(),
  inputHash: text("input_hash").notNull(),
  status: text("status").notNull().$type<"prepared" | "captured" | "accepted">(),
  plan: payloadColumn("plan_object", "json-gzip").notNull(),
  evidence: payloadColumn("evidence_object", "json-gzip"),
  receipt: payloadColumn("receipt_object", "json-gzip"),
}, t => [...payloadChecks("puzzler_turns", { plan: [t.plan, "json-gzip"], evidence: [t.evidence, "json-gzip"], receipt: [t.receipt, "json-gzip"] }),
  primaryKey({ columns: [t.gameId, t.slot] }), index("puzzler_turn_head_idx").on(t.gameId, t.baseHead),
  check("puzzler_turn_status_check", sql`${t.status} IN ('prepared','captured','accepted')`)]);

export const puzzlerResults = pgTable("puzzler_results", {
  gameId: text("game_id").primaryKey().references(() => puzzlerMatches.gameId),
  commissionHash: text("commission_hash").notNull(),
  sourceHead: integer("source_head").notNull(),
  body: payloadColumn("body_object", "json-gzip").notNull(),
}, t => payloadChecks("puzzler_results", { body: [t.body, "json-gzip"] }));

export const puzzlerResultMembers = pgTable("puzzler_result_members", {
  gameId: text("game_id").notNull().references(() => puzzlerResults.gameId),
  seatId: text("seat_id").notNull(),
  rank: integer("rank"),
}, t => [primaryKey({ columns: [t.gameId, t.seatId] }), unique("puzzler_result_rank_unique").on(t.gameId, t.rank)]);

export const puzzlerQueries = pgTable("puzzler_queries", {
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  slot: text("slot").notNull(),
  ordinal: integer("ordinal").notNull(),
  inputHash: text("input_hash").notNull(),
  receipt: payloadColumn("receipt_object", "json-gzip").notNull(),
}, t => [...payloadChecks("puzzler_queries", { receipt: [t.receipt, "json-gzip"] }), primaryKey({ columns: [t.gameId, t.slot, t.ordinal] }), check("puzzler_query_ordinal_check", sql`${t.ordinal} BETWEEN 1 AND 2`)]);

export const puzzlerFailures = pgTable("puzzler_failures", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  ownerEpoch: text("owner_epoch").notNull(),
  sourceHead: integer("source_head").notNull(),
  evidence: payloadColumn("evidence_object", "json-gzip").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [...payloadChecks("puzzler_failures", { evidence: [t.evidence, "json-gzip"] }), index("puzzler_failures_game_idx").on(t.gameId)]);

export const puzzlerPresentationSources = pgTable("puzzler_presentation_sources", {
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  audienceKey: text("audience_key").notNull(),
  versionDigest: text("version_digest").notNull().references(() => competitionVersions.digest),
  sourceHead: integer("source_head").notNull(),
  sourceHeadHash: text("source_head_hash").notNull(),
  sourceDigest: text("source_digest"),
  body: payloadColumn("body_object", "json-gzip").notNull(),
}, t => [...payloadChecks("puzzler_presentation_sources", { body: [t.body, "json-gzip"] }), primaryKey({ columns: [t.gameId, t.audienceKey, t.sourceHead] }),
  index("puzzler_source_pin_idx").on(t.gameId, t.audienceKey, t.versionDigest, t.sourceDigest, t.sourceHead)]);

/** Completed combined-audience editions retain private authoring inputs separately from the audience-safe picture. */
export const puzzlerPresentationRevisions = pgTable("puzzler_presentation_revisions", {
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  revision: integer("revision").notNull(),
  label: text("label").notNull(),
  actorId: text("actor_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  headHash: text("head_hash").notNull(),
  originalSourceDigest: text("original_source_digest").notNull(),
  sourceDigest: text("source_digest").notNull(),
  rendererDigest: text("renderer_digest").notNull().references(() => competitionRuntimeArtifacts.digest),
  presenterDigest: text("presenter_digest").notNull(),
  source: payloadColumn("source_object", "json-gzip").notNull(),
  authoring: payloadColumn("authoring_object", "json-gzip").notNull(),
  presenter: payloadColumn("presenter_object", "binary").notNull(),
}, t => [...payloadChecks("puzzler_presentation_revisions", {
  source: [t.source, "json-gzip"], authoring: [t.authoring, "json-gzip"], presenter: [t.presenter, "binary"],
}), primaryKey({ columns: [t.gameId, t.revision] }), index("puzzler_revision_source_idx").on(t.gameId, t.sourceDigest),
check("puzzler_revision_number_check", sql`${t.revision} > 0`)]);

/** An append-only sequence makes publication and restoring the original auditable and compare-and-swap safe. */
export const puzzlerPresentationPublications = pgTable("puzzler_presentation_publications", {
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  generation: integer("generation").notNull(),
  revision: integer("revision"),
  actorId: text("actor_id").notNull().references(() => users.id),
  publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.gameId, t.generation] }),
  foreignKey({ columns: [t.gameId, t.revision], foreignColumns: [puzzlerPresentationRevisions.gameId, puzzlerPresentationRevisions.revision], name: "puzzler_publication_revision_fk" }),
  check("puzzler_publication_generation_check", sql`${t.generation} > 0`)]);

/** A reusable presenter belongs to the frozen gameplay package. The example and validation are evidence. */
export const puzzlerVersionPresenters = pgTable("puzzler_version_presenters", {
  versionDigest: text("version_digest").notNull().references(() => competitionVersions.digest),
  revision: integer("revision").notNull(),
  label: text("label").notNull(),
  actorId: text("actor_id").notNull().references(() => users.id),
  feedbackJobId: text("feedback_job_id"),
  discardedAt: timestamp("discarded_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  rendererDigest: text("renderer_digest").notNull().references(() => competitionRuntimeArtifacts.digest),
  presenterDigest: text("presenter_digest").notNull(),
  authoring: payloadColumn("authoring_object", "json-gzip").notNull(),
  presenter: payloadColumn("presenter_object", "binary").notNull(),
}, t => [...payloadChecks("puzzler_version_presenters", { authoring: [t.authoring, "json-gzip"], presenter: [t.presenter, "binary"] }),
  primaryKey({ columns: [t.versionDigest, t.revision] }),
  unique("puzzler_version_presenter_feedback_unique").on(t.versionDigest, t.feedbackJobId),
  check("puzzler_version_presenter_revision_check", sql`${t.revision} > 0`)]);

export const puzzlerVersionPublications = pgTable("puzzler_version_publications", {
  versionDigest: text("version_digest").notNull().references(() => competitionVersions.digest),
  generation: integer("generation").notNull(),
  revision: integer("revision"),
  actorId: text("actor_id").notNull().references(() => users.id),
  publishedAt: timestamp("published_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.versionDigest, t.generation] }),
  foreignKey({ columns: [t.versionDigest, t.revision], foreignColumns: [puzzlerVersionPresenters.versionDigest, puzzlerVersionPresenters.revision], name: "puzzler_version_publication_fk" }),
  check("puzzler_version_publication_generation_check", sql`${t.generation} > 0`)]);

export const puzzlerPresenterSources = pgTable("puzzler_presenter_sources", {
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  versionDigest: text("version_digest").notNull(),
  revision: integer("revision").notNull(),
  audienceKey: text("audience_key").notNull(),
  sourceHead: integer("source_head").notNull(),
  sourceHeadHash: text("source_head_hash").notNull(),
  sourceDigest: text("source_digest").notNull(),
  body: payloadColumn("body_object", "json-gzip").notNull(),
}, t => [...payloadChecks("puzzler_presenter_sources", { body: [t.body, "json-gzip"] }),
  primaryKey({ columns: [t.gameId, t.versionDigest, t.revision, t.audienceKey, t.sourceHead] }),
  foreignKey({ columns: [t.versionDigest, t.revision], foreignColumns: [puzzlerVersionPresenters.versionDigest, puzzlerVersionPresenters.revision], name: "puzzler_presenter_source_fk" }),
  index("puzzler_presenter_source_pin_idx").on(t.gameId, t.audienceKey, t.sourceDigest)]);

/** One wakeup per frozen source. Projection bodies live in the two source stores above. */
export const puzzlerReplayJobs = pgTable("puzzler_replay_jobs", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull(),
  versionDigest: text("version_digest").notNull().references(() => competitionVersions.digest),
  revision: integer("revision"),
  head: integer("source_head").notNull(),
  headHash: text("source_head_hash").notNull(),
  audience: text("audience").notNull().$type<"combined" | "public" | "operator" | "seat">(),
  playerId: text("player_id"),
  stage: text("stage").notNull().$type<"queued" | "running" | "ready" | "failed">(),
  failures: integer("failures").notNull().default(0),
  ownerEpoch: text("owner_epoch"),
  leaseUntil: timestamp("lease_until", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  foreignKey({ columns: [t.gameId, t.head], foreignColumns: [puzzlerEvents.gameId, puzzlerEvents.sequence], name: "puzzler_replay_event_fk" }),
  foreignKey({ columns: [t.versionDigest, t.revision], foreignColumns: [puzzlerVersionPresenters.versionDigest, puzzlerVersionPresenters.revision], name: "puzzler_replay_revision_fk" }),
  index("puzzler_replay_claim").on(t.stage, t.leaseUntil, t.createdAt),
  index("puzzler_replay_recording").on(t.gameId, t.head),
  check("puzzler_replay_stage", sql`${t.stage} in ('queued','running','ready','failed')`),
  check("puzzler_replay_lease", sql`(${t.stage} = 'running') = (${t.ownerEpoch} is not null) and (${t.ownerEpoch} is null) = (${t.leaseUntil} is null)`),
  check("puzzler_replay_audience", sql`${t.audience} in ('combined','public','operator','seat') and (${t.audience} = 'seat') = (${t.playerId} is not null)`),
]);

export type CompetitionBuildStage = "designing" | "specifying_tests" | "authoring" | "compiling" | "checking" | "trialing" | "review_ready" | "needs_revision" | "interrupted" | "failed" | "cancelled";
/** The operator request and every generated document live in verified object storage. */
export const competitionBuilds = pgTable("competition_builds", {
  id: text("id").primaryKey(),
  ownerId: text("owner_id").notNull().references(() => users.id),
  requestId: text("request_id").notNull(),
  requestHash: text("request_hash").notNull(),
  stage: text("stage").notNull().$type<CompetitionBuildStage>(),
  head: integer("head").notNull().default(0),
  ownerEpoch: text("owner_epoch"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  input: payloadColumn("input_object", "json-gzip").notNull(),
  checkpoint: payloadColumn("checkpoint_object", "json-gzip").notNull(),
  versionDigest: text("version_digest").references(() => competitionVersions.digest),
  trialGameId: text("trial_game_id").references(() => games.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [...payloadChecks("competition_builds", { input: [t.input, "json-gzip"], checkpoint: [t.checkpoint, "json-gzip"] }),
  unique("competition_build_request_unique").on(t.ownerId, t.requestId),
  check("competition_build_stage_check", sql`${t.stage} IN ('designing','specifying_tests','authoring','compiling','checking','trialing','review_ready','needs_revision','interrupted','failed','cancelled')`),
  check("competition_build_head_check", sql`${t.head} >= 0`),
]);

export const competitionBuildEvents = pgTable("competition_build_events", {
  buildId: text("build_id").notNull().references(() => competitionBuilds.id),
  sequence: integer("sequence").notNull(),
  ownerEpoch: text("owner_epoch").notNull(),
  stage: text("stage").notNull().$type<CompetitionBuildStage>(),
  body: payloadColumn("body_object", "json-gzip").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [...payloadChecks("competition_build_events", { body: [t.body, "json-gzip"] }), primaryKey({ columns: [t.buildId, t.sequence] })]);

export type CompetitionBuildWorkspaceStatus = "active" | "warm_paused" | "warm_timeout" | "closed" | "expired";

/**
 * Operational live telemetry, live-extendable workspace controls, and object-storage pointers
 * for an active or parked Puzzler build. Decoupled from `competition_builds.head` CAS so
 * operator controls and live worker telemetry never collide with stage checkpoints.
 */
export const competitionBuildRuntime = pgTable("competition_build_runtime", {
  buildId: text("build_id").primaryKey().references(() => competitionBuilds.id, { onDelete: "cascade" }),
  sessionTitle: text("session_title"),
  workspaceId: text("workspace_id"),
  workspaceStatus: text("workspace_status").$type<CompetitionBuildWorkspaceStatus>(),
  workspaceDeadlineAt: timestamp("workspace_deadline_at", { withTimezone: true }),
  workspaceExpiresAt: timestamp("workspace_expires_at", { withTimezone: true }),
  maxBuildCostMicrousd: bigint("max_build_cost_microusd", { mode: "number" }),
  pauseRequestedAt: timestamp("pause_requested_at", { withTimezone: true }),
  activeModel: text("active_model"),
  activeReasoning: text("active_reasoning"),
  liveStep: text("live_step"),
  liveLastCommand: text("live_last_command"),
  liveItemCount: integer("live_item_count").notNull().default(0),
  liveSpendMicrousd: bigint("live_spend_microusd", { mode: "number" }).notNull().default(0),
  livePromptTokens: integer("live_prompt_tokens").notNull().default(0),
  liveCachedTokens: integer("live_cached_tokens").notNull().default(0),
  liveCompletionTokens: integer("live_completion_tokens").notNull().default(0),
  liveReasoningTokens: integer("live_reasoning_tokens").notNull().default(0),
  lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
  activity: payloadColumn("activity_object", "json-gzip"),
  trace: payloadColumn("trace_object", "json-gzip"),
  wipSnapshot: payloadColumn("wip_snapshot_object", "json-gzip"),
  wipSnapshotAt: timestamp("wip_snapshot_at", { withTimezone: true }),
  controls: payloadColumn("controls_object", "json-gzip"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...payloadChecks("competition_build_runtime", {
    activity: [t.activity, "json-gzip"],
    trace: [t.trace, "json-gzip"],
    wipSnapshot: [t.wipSnapshot, "json-gzip"],
    controls: [t.controls, "json-gzip"],
  }),
  check("competition_build_runtime_workspace_status_check", sql`${t.workspaceStatus} IS NULL OR ${t.workspaceStatus} IN ('active','warm_paused','warm_timeout','closed','expired')`),
  check("competition_build_runtime_item_count_check", sql`${t.liveItemCount} >= 0`),
  check("competition_build_runtime_spend_check", sql`${t.liveSpendMicrousd} >= 0`),
]);

export type PresentationFeedbackStatus = "queued" | "running" | "ready" | "failed";
export const puzzlerPresentationFeedback = pgTable("puzzler_presentation_feedback", {
  id: text("id").primaryKey(),
  actorId: text("actor_id").notNull().references(() => users.id),
  requestId: text("request_id").notNull(),
  requestHash: text("request_hash").notNull(),
  versionDigest: text("version_digest").notNull().references(() => competitionVersions.digest),
  gameId: text("game_id").notNull().references(() => puzzlerMatches.gameId),
  input: payloadColumn("input_object", "json-gzip").notNull(),
  candidate: payloadColumn("candidate_object", "json-gzip"),
  evidence: payloadColumn("evidence_object", "json-gzip"),
  status: text("status").notNull().$type<PresentationFeedbackStatus>(),
  ownerEpoch: text("owner_epoch"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  revisionId: text("revision_id"),
  failure: text("failure"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, t => [
  ...payloadChecks("puzzler_presentation_feedback", { input: [t.input, "json-gzip"], candidate: [t.candidate, "json-gzip"], evidence: [t.evidence, "json-gzip"] }),
  unique("puzzler_feedback_request_unique").on(t.actorId, t.requestId),
  index("puzzler_feedback_version_idx").on(t.versionDigest, t.createdAt),
  index("puzzler_feedback_claim_idx").on(t.status, t.leaseExpiresAt, t.createdAt),
  check("puzzler_feedback_status_check", sql`${t.status} IN ('queued','running','ready','failed')`),
]);
