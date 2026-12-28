import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  unique,
  integer,
  uniqueIndex,
  check,
  bigint,
  timestamp,
  boolean,
  primaryKey,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";
import { games } from "./games.js";

// Paid visual requests retain their pixels and receipts atomically. These are
// source artifacts; public scene publication is a separate verified operation.
export const visualOperationEvents = pgTable("visual_operation_events", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  eventKey: text("event_key").notNull(),
  event: jsonb("event").notNull().$type<import("@influence/engine/visual-mode").VisualOperationEvent>(),
  evidence: payloadColumn("evidence_object", "json-gzip").$type<StoredPayload<import("../../services/visual-diagnostics").VisualFailureEvidence>>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("visual_operation_events", { evidence: [table.evidence, "json-gzip"] }),unique("visual_operation_events_key_unique").on(table.gameId, table.eventKey)]);

export const visualRenderOperations = pgTable("visual_render_operations", {
  id: text("id").primaryKey(),
  gameId: text("game_id").references(() => games.id, { onDelete: "cascade" }),
  userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
  operationKey: text("operation_key").notNull(),
  repairJobId: text("repair_job_id"),
  sceneId: text("scene_id").references(() => visualScenes.id),
  inputHash: text("input_hash").notNull(),
  request: payloadColumn("request_object", "json-gzip").$type<StoredPayload<Record<string, unknown>>>(),
  budgetStartGeneration: integer("budget_start_generation").notNull().default(1),
  generation: integer("generation").notNull().default(1),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("visual_render_operations", { request: [table.request, "json-gzip"] }),
  unique("visual_render_operations_key_unique").on(table.gameId, table.operationKey),
  uniqueIndex("visual_render_operations_user_key_unique").on(table.userId, table.operationKey),
  check("visual_render_operations_owner_check", sql`(${table.gameId} IS NOT NULL) <> (${table.userId} IS NOT NULL)`),
]);

export const visualRenderAttempts = pgTable("visual_render_attempts", {
  id: text("id").primaryKey(),
  operationId: text("operation_id").notNull().references(() => visualRenderOperations.id, { onDelete: "cascade" }),
  generation: integer("generation").notNull(),
  provider: text("provider").notNull().$type<"openai" | "xai" | "google">(),
  model: text("model").notNull(),
  requestHash: text("request_hash").notNull(),
  receipt: jsonb("receipt").$type<import("../../services/visual-image-provider.js").VisualImageReceipt>(),
  image: payloadColumn("image_object", "binary").$type<StoredPayload<Buffer>>(),
  imageHash: text("image_hash"),
  localization: jsonb("localization").$type<import("@influence/engine/visual-localization").VisualLocalization>(),
  /** Null means not yet priced; it must never be reported as zero spend. */
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  reconciliation: jsonb("reconciliation").$type<{ operatorId: string; note: string; at: string }>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  finishedAt: text("finished_at"),
}, (table) => [
  ...payloadChecks("visual_render_attempts", { image: [table.image, "binary"] }),
  unique("visual_render_attempts_dispatch_unique").on(table.operationId, table.generation, table.provider),
  check("visual_render_attempts_generation_check", sql`${table.generation} > 0`),
  check("visual_render_attempts_provider_check", sql`${table.provider} IN ('openai', 'xai', 'google')`),
  check("visual_render_attempts_image_check", sql`(${table.image} IS NULL) = (${table.imageHash} IS NULL)`),
  check("visual_render_attempts_cost_check", sql`${table.costMicrousd} IS NULL OR ${table.costMicrousd} >= 0`),
]);

export const visualArtifacts = pgTable("visual_artifacts", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  contentHash: text("content_hash").notNull(),
  image: payloadColumn("image_object", "binary").notNull().$type<StoredPayload<Buffer>>(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("visual_artifacts", { image: [table.image, "binary"] }),unique("visual_artifacts_content_unique").on(table.gameId, table.contentHash)]);

/** Verified character derivatives. Original match-frozen cast is never overwritten. */
export const visualCharacterVariants = pgTable("visual_character_variants", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  playerId: text("player_id").notNull(),
  sourceArtifactId: text("source_artifact_id").notNull().references(() => visualArtifacts.id),
  artifactId: text("artifact_id").notNull().references(() => visualArtifacts.id),
  revision: text("revision").notNull(),
  generation: text("generation").notNull(),
  head: jsonb("head").notNull().$type<import("@influence/engine/character-portrait").HeadRectangle>(),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, table => [unique("visual_character_variants_identity_unique").on(table.gameId, table.playerId, table.sourceArtifactId, table.revision, table.generation)]);

/** Private, source-bound derivatives; never publish secret wolf forms as profile art. */
export const visualCharacterCutouts = pgTable("visual_character_cutouts", {
  sourceArtifactId: text("source_artifact_id").primaryKey().references(() => visualArtifacts.id, { onDelete: "cascade" }),
  artifactId: text("artifact_id").notNull().references(() => visualArtifacts.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const visualScenes = pgTable("visual_scenes", {
  id: text("id").primaryKey(),
  gameId: text("game_id").notNull().references(() => games.id, { onDelete: "cascade" }),
  roomId: text("room_id").notNull().$type<import("@influence/engine/visual-mode").VisualRoomId>(),
  boundarySequence: integer("boundary_sequence").notNull(),
  renderRevision: integer("render_revision").notNull().default(0),
  afterDialogueSequence: integer("after_dialogue_sequence").notNull().default(0),
  plan: jsonb("plan").notNull().$type<import("@influence/engine/visual-scene-plan").VisualScenePlan>(),
  planHash: text("plan_hash").notNull(),
  status: text("status").notNull().$type<"preparing" | "ready" | "failed">().default("preparing"),
  imageArtifactId: text("image_artifact_id").references(() => visualArtifacts.id),
  annotatedArtifactId: text("annotated_artifact_id").references(() => visualArtifacts.id),
  candidateArtifactId: text("candidate_artifact_id").references(() => visualArtifacts.id),
  repairBudgetUsed: boolean("repair_budget_used").notNull().default(false),
  repairMode: text("repair_mode").notNull().default("regenerate").$type<"regenerate" | "verify">(),
  anchors: jsonb("anchors").$type<import("@influence/engine/visual-mode").VisualPlayerAnchor[]>(),
  shots: jsonb("shots").$type<import("@influence/engine/visual-mode").VisualShotPresentation<import("@influence/engine/visual-mode").StoredVisualShot>>(),
  failure: text("failure"),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
}, (table) => [
  unique("visual_scenes_boundary_unique").on(table.gameId, table.roomId, table.boundarySequence),
  check("visual_scenes_status_check", sql`${table.status} IN ('preparing', 'ready', 'failed')`),
  check("visual_scenes_ready_check", sql`${table.status} <> 'ready' OR (${table.imageArtifactId} IS NOT NULL AND ${table.annotatedArtifactId} IS NOT NULL AND ${table.anchors} IS NOT NULL)`),
]);

export const visualGameAssets = pgTable("visual_game_assets", {
  gameId: text("game_id").primaryKey().references(() => games.id, { onDelete: "cascade" }),
  profiles: jsonb("profiles").notNull().$type<import("@influence/engine/visual-mode").FrozenVisualProfile[]>(),
  cast: jsonb("cast").notNull().$type<import("@influence/engine/visual-scene-plan").VisualCastMember[]>().default(sql`'[]'::jsonb`),
  portraits: jsonb("portraits").notNull().$type<Record<string, string>>().default(sql`'{}'::jsonb`),
  backgrounds: jsonb("backgrounds").notNull().$type<Partial<Record<import("@influence/engine/visual-mode").VisualRoomBackgroundKey, string>>>().default(sql`'{}'::jsonb`),
  status: text("status").notNull().$type<"preparing" | "ready" | "failed">().default("preparing"),
  failure: text("failure"),
}, (table) => [check("visual_game_assets_status_check", sql`${table.status} IN ('preparing', 'ready', 'failed')`)]);

export const visualRoomLibrary = pgTable("visual_room_library", {
  roomId: text("room_id").notNull().$type<import("@influence/engine/visual-mode").VisualRoomId>(),
  version: integer("version").notNull(),
  image: payloadColumn("image_object", "binary").notNull().$type<StoredPayload<Buffer>>(),
}, (table) => [
  ...payloadChecks("visual_room_library", { image: [table.image, "binary"] }),primaryKey({ columns: [table.roomId, table.version] })]);

/** Media jobs never own or advance a game turn. */
export const visualRepairJobs = pgTable("visual_repair_jobs", {
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id),
  sceneId: text("scene_id").references(() => visualScenes.id), version: integer("version").notNull(),
  operatorId: text("operator_id").notNull(), mode: text("mode").notNull().$type<"regenerate" | "harmonize" | "verify" | "continue" | "review" | "forms">(),
  plan: jsonb("plan").notNull().$type<import("@influence/engine/visual-scene-plan").VisualScenePlan>(),
  renderContext: payloadColumn("render_context_object", "json-gzip").notNull().$type<StoredPayload<{ style: string; roomName: string; roomDirection: string; imageModel?: import("@influence/engine/visual-mode").VisualImageModelId }>>(),
  candidateArtifactId: text("candidate_artifact_id"),
  sourceImageId: text("source_image_id"), reusePrefix: text("reuse_prefix"),
  sourceVersionId: text("source_version_id").references((): AnyPgColumn => visualMediaVersions.id),
  status: text("status").notNull().$type<"queued" | "rendering" | "verifying" | "ready" | "failed" | "needs_reconciliation">(),
  step: text("step").notNull().default("queued"), failure: text("failure"),
  owner: text("owner"), leaseUntil: text("lease_until"), fallbackUsed: boolean("fallback_used").notNull().default(false),
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  autoPublishVerified: boolean("auto_publish_verified").notNull().default(false),
  createdAt: text("created_at").notNull(), startedAt: text("started_at"), finishedAt: text("finished_at"),
}, (t) => [
  ...payloadChecks("visual_repair_jobs", { renderContext: [t.renderContext, "json-gzip"] }),check("visual_repair_jobs_mode_check",sql`${t.mode} IN ('regenerate','harmonize','verify','continue','review','forms')`), check("visual_repair_job_target", sql`(${t.mode} = 'forms' AND ${t.sceneId} IS NULL) OR (${t.mode} <> 'forms' AND ${t.sceneId} IS NOT NULL)`), check("visual_repair_jobs_cost_microusd_check", sql`${t.costMicrousd} IS NULL OR ${t.costMicrousd} >= 0`), unique("visual_repair_version_unique").on(t.sceneId, t.version),
  uniqueIndex("visual_repair_active_unique").on(t.sceneId).where(sql`${t.status} IN ('queued','rendering','verifying')`)]);

export const visualMediaVersions = pgTable("visual_media_versions", {
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id), sceneId: text("scene_id").notNull().references(() => visualScenes.id),
  jobId: text("job_id").references(() => visualRepairJobs.id), version: integer("version").notNull(),
  plan: jsonb("plan").notNull().$type<import("@influence/engine/visual-scene-plan").VisualScenePlan>(),
  imageArtifactId: text("image_artifact_id").notNull().references(() => visualArtifacts.id),
  annotatedArtifactId: text("annotated_artifact_id").notNull().references(() => visualArtifacts.id),
  localization: jsonb("localization").notNull().$type<import("@influence/engine/visual-localization").VisualLocalization>(),
  shots: jsonb("shots").$type<import("@influence/engine/visual-mode").VisualShotPresentation<import("@influence/engine/visual-mode").StoredVisualShot>>(),
  verificationVersion: text("verification_version").notNull(), createdAt: text("created_at").notNull(),
}, (t) => [unique("visual_media_version_unique").on(t.sceneId, t.version)]);

export const visualMediaPublications = pgTable("visual_media_publications", {
  audience: text("audience").notNull().default("public").$type<"public" | "private">(),
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id), sceneId: text("scene_id").notNull().references(() => visualScenes.id),
  versionId: text("version_id").notNull().references(() => visualMediaVersions.id), revision: integer("revision").notNull(),
  operatorId: text("operator_id").notNull(), createdAt: text("created_at").notNull(),
}, (t) => [unique("visual_media_publication_unique").on(t.sceneId, t.revision), check("visual_media_publication_audience_check", sql`${t.audience} IN ('public', 'private')`)]);

export const visualMediaRequests = pgTable("visual_media_requests", {
  id: text("id").primaryKey(), gameId: text("game_id").notNull().references(() => games.id),
  operatorId: text("operator_id").notNull(), requestId: text("request_id").notNull(), inputHash: text("input_hash").notNull(),
  sceneId: text("scene_id"),
  action: text("action"),
  // Historical metadata from the storage cutover. Fresh regeneration does not consult it.
  acknowledgedAttemptIds: jsonb("acknowledged_attempt_ids").notNull().default(sql`'[]'::jsonb`).$type<string[]>(),
  input: payloadColumn("input_object", "json-gzip").notNull().$type<StoredPayload<Record<string, unknown>>>(),
  receipt: jsonb("receipt").notNull().$type<{ accepted: boolean; code: string; message: string; jobId?: string; versionId?: string; version?: number; publicationId?: string }>(),
  createdAt: text("created_at").notNull(),
}, (t) => [
  ...payloadChecks("visual_media_requests", { input: [t.input, "json-gzip"] }),unique("visual_media_request_unique").on(t.gameId,t.operatorId,t.requestId)]);
