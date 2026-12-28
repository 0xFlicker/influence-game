import { sql } from "drizzle-orm";
import {
  pgTable,
  uuid,
  text,
  integer,
  bigint,
  timestamp,
  unique,
  uniqueIndex,
  index,
  check,
  jsonb,
  primaryKey,
  boolean,
} from "drizzle-orm/pg-core";
import type { StoredPayload } from "../../services/payload-storage.js";
import { payloadColumn, payloadChecks } from "../payload-column.js";
import { users } from "./accounts.js";
import { games } from "./games.js";

export type PostgameMediaType = "house_highlights_trailer";

export type PostgameMediaStatus =
  | "waiting_inputs"
  | "waiting_music"
  | "queued"
  | "claimed"
  | "rendering"
  | "composing"
  | "uploading"
  | "ready"
  | "failed";

export type PostgameMediaAuditAction =
  | "completion_reconcile"
  | "backfill"
  | "rerender";

export type PostgameMediaAuditOutcome =
  | "queued"
  | "waiting_inputs"
  | "suppressed"
  | "failed"
  | "denied";

export interface PostgameMediaPreviewMetadata {
  title: string;
  description: string;
}

export interface PostgameMediaVideoArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  width: number;
  height: number;
}

export interface PostgameMediaPosterArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  altText: string;
}

export interface PostgameMediaCaptionsArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  language: string;
  label: string;
}

export interface PostgameMediaManifestArtifact {
  publicUrl: string;
  objectKey: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}

export interface PostgameMediaArtifactMetadata {
  preview: PostgameMediaPreviewMetadata;
  video: PostgameMediaVideoArtifact;
  poster: PostgameMediaPosterArtifact;
  captions: PostgameMediaCaptionsArtifact;
  manifest: PostgameMediaManifestArtifact;
  storage: {
    provider: string;
    bucket: string;
  };
}

export type PostgameMediaArtifactKind =
  | "video"
  | "poster"
  | "captions"
  | "metadata";

export interface PostgameMediaUploadTargetMetadata {
  targetId: string;
  attemptNumber: number;
  artifactVersion: string;
  artifact: PostgameMediaArtifactKind;
  filename: string;
  objectKey: string;
  publicUrl: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}

// ---------------------------------------------------------------------------
// Postgame Media (durable House Highlights render state)
// ---------------------------------------------------------------------------

export interface RenderPrepareInput {
  version: 1;
  descriptor: import("@influence/engine/production-moments/export").ProductionExportDescriptor;
  files: import("@influence/engine/render-job").RenderFile[];
  requestHash: string;
}

export const renderJobs = pgTable("render_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  gameId: text("game_id").notNull().references(() => games.id),
  requestedBy: text("requested_by").references(() => users.id),
  requestKey: text("request_key").notNull(),
  requestHash: text("request_hash").notNull(),
  executionId: uuid("execution_id").notNull().defaultRandom(),
  workload: text("workload").notNull().$type<"trailer" | "studio-export">(),
  sourceRenderVersion: integer("source_render_version"),
  input: payloadColumn("input_object", "json-gzip").$type<StoredPayload<import("@influence/engine/render-job").RenderInput>>(),
  prepareInput: payloadColumn("prepare_input_object", "json-gzip").$type<StoredPayload<RenderPrepareInput>>(),
  receipt: payloadColumn("receipt_object", "json-gzip").$type<StoredPayload<Record<string,unknown>>>(),
  state: text("state").notNull().default("uploading_inputs").$type<import("@influence/engine/render-job").RenderJobState>(),
  rendererDigest: text("renderer_digest").notNull(),
  attempt: integer("attempt").notNull().default(0),
  leaseHash: text("lease_hash"),
  leaseExpiresAt: text("lease_expires_at"),
  workerId: text("worker_id"),
  batchId: text("batch_id"),
  progress: integer("progress").notNull().default(0),
  failure: text("failure"),
  outputKey: text("output_key"),
  outputHash: text("output_hash"),
  outputBytes: bigint("output_bytes", {mode:"number"}),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  costMicrousd: bigint("cost_microusd", { mode: "number" }),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  updatedAt: text("updated_at").notNull().default(sql`now()::text`),
}, t => [unique("render_jobs_request_idx").on(t.requestedBy,t.requestKey).nullsNotDistinct(),
  uniqueIndex("render_jobs_trailer_version_idx").on(t.gameId,t.sourceRenderVersion).where(sql`${t.workload}='trailer'`),
  index("render_jobs_state_idx").on(t.state,t.createdAt),
  ...payloadChecks("render_jobs", {input:[t.input,"json-gzip"],prepareInput:[t.prepareInput,"json-gzip"],receipt:[t.receipt,"json-gzip"]}),
  check("render_jobs_workload_check",sql`${t.workload} IN ('trailer','studio-export')`),
  check("render_jobs_state_check",sql`${t.state} IN ('preparing','uploading_inputs','queued','rendering','uploading','verifying','succeeded','failed','cancelled')`),
  check("render_jobs_input_state_check",sql`(${t.state} IN ('preparing','failed','cancelled') OR ${t.input} IS NOT NULL) AND (${t.state} <> 'preparing' OR ${t.prepareInput} IS NOT NULL)`),
  check("render_jobs_cost_microusd_check", sql`${t.costMicrousd} IS NULL OR ${t.costMicrousd} >= 0`),
]);

export const gamePostgameMedia = pgTable("game_postgame_media", {
  gameId: text("game_id")
    .notNull()
    .references(() => games.id),
  mediaType: text("media_type").notNull().$type<PostgameMediaType>(),
  status: text("status").notNull().$type<PostgameMediaStatus>().default("queued"),
  renderVersion: integer("render_version").notNull().default(1),
  artifactVersion: text("artifact_version"),
  attemptNumber: integer("attempt_number").notNull().default(1),
  workerIdHash: text("worker_id_hash"),
  leaseTokenHash: text("lease_token_hash"),
  leaseExpiresAt: text("lease_expires_at"),
  claimedAt: text("claimed_at"),
  attemptStartedAt: text("attempt_started_at"),
  attemptFinishedAt: text("attempt_finished_at"),
  failureCategory: text("failure_category"),
  failureMessage: text("failure_message"),
  renderDurationMs: integer("render_duration_ms"),
  renderInputSnapshot: payloadColumn("render_input_snapshot_object", "json-gzip")
    .$type<StoredPayload<unknown>>(),
  renderInputSnapshotHash: text("render_input_snapshot_hash"),
  renderInputSnapshotVersion: integer("render_input_snapshot_version"),
  rendererVersion: text("renderer_version"),
  timingContractVersion: text("timing_contract_version"),
  musicAssetId: text("music_asset_id"),
  artifactMetadata: jsonb("artifact_metadata").$type<PostgameMediaArtifactMetadata>(),
  uploadTargetMetadata: jsonb("upload_target_metadata")
    .$type<PostgameMediaUploadTargetMetadata[]>(),
  cueMetadata: jsonb("cue_metadata").$type<Record<string, unknown>>(),
  diagnostics: jsonb("diagnostics").$type<Record<string, unknown>>(),
  currentReadyRenderVersion: integer("current_ready_render_version"),
  currentReadyDurationMs: integer("current_ready_duration_ms"),
  currentReadyArtifactMetadata: jsonb("current_ready_artifact_metadata")
    .$type<PostgameMediaArtifactMetadata>(),
  currentReadyPublishedAt: text("current_ready_published_at"),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
  updatedAt: text("updated_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  ...payloadChecks("game_postgame_media", { renderInputSnapshot: [table.renderInputSnapshot, "json-gzip"] }),
  primaryKey({ columns: [table.gameId, table.mediaType] }),
  index("game_postgame_media_status_idx").on(table.status, table.updatedAt),
  check("game_postgame_media_type_check", sql`${table.mediaType} IN ('house_highlights_trailer')`),
  check("game_postgame_media_status_check", sql`${table.status} IN ('waiting_inputs', 'waiting_music', 'queued', 'claimed', 'rendering', 'composing', 'uploading', 'ready', 'failed')`),
  check("game_postgame_media_render_version_check", sql`${table.renderVersion} > 0 AND ${table.attemptNumber} > 0`),
  check("game_postgame_media_duration_check", sql`${table.renderDurationMs} IS NULL OR ${table.renderDurationMs} >= 0`),
  check("game_postgame_media_snapshot_provenance_check", sql`
    (${table.renderInputSnapshot} IS NULL
      AND ${table.renderInputSnapshotHash} IS NULL
      AND ${table.renderInputSnapshotVersion} IS NULL
      AND ${table.artifactVersion} IS NULL
      AND ${table.rendererVersion} IS NULL
      AND ${table.timingContractVersion} IS NULL
      AND ${table.musicAssetId} IS NULL)
    OR (${table.renderInputSnapshot} IS NOT NULL
      AND ${table.renderInputSnapshotHash} IS NOT NULL
      AND ${table.renderInputSnapshotVersion} > 0
      AND ${table.artifactVersion} IS NOT NULL
      AND ${table.rendererVersion} IS NOT NULL
      AND ${table.timingContractVersion} IS NOT NULL
      AND ${table.musicAssetId} IS NOT NULL)
  `),
  check("game_postgame_media_current_ready_check", sql`
    (${table.currentReadyRenderVersion} IS NULL
      AND ${table.currentReadyDurationMs} IS NULL
      AND ${table.currentReadyArtifactMetadata} IS NULL
      AND ${table.currentReadyPublishedAt} IS NULL)
    OR (${table.currentReadyRenderVersion} IS NOT NULL
      AND ${table.currentReadyDurationMs} IS NOT NULL
      AND ${table.currentReadyArtifactMetadata} IS NOT NULL
      AND ${table.currentReadyPublishedAt} IS NOT NULL)
  `),
]);

export const gamePostgameMediaAuditEvents = pgTable("game_postgame_media_audit_events", {
  id: text("id").primaryKey(),
  gameId: text("game_id").references(() => games.id),
  actorUserId: text("actor_user_id").references(() => users.id),
  action: text("action").notNull().$type<PostgameMediaAuditAction>(),
  outcome: text("outcome").notNull().$type<PostgameMediaAuditOutcome>(),
  reason: text("reason"),
  source: text("source").notNull(),
  previousRenderVersion: integer("previous_render_version"),
  currentRenderVersion: integer("current_render_version"),
  safeMetadata: jsonb("safe_metadata").$type<Record<string, unknown>>(),
  createdAt: text("created_at")
    .notNull()
    .default(sql`now()::text`),
}, (table) => [
  index("game_postgame_media_audit_game_idx").on(table.gameId, table.createdAt),
  index("game_postgame_media_audit_actor_idx").on(table.actorUserId, table.createdAt),
  check("game_postgame_media_audit_action_check", sql`${table.action} IN ('completion_reconcile', 'backfill', 'rerender')`),
  check("game_postgame_media_audit_outcome_check", sql`${table.outcome} IN ('queued', 'waiting_inputs', 'suppressed', 'failed', 'denied')`),
]);

// A wake is delivery bookkeeping only; game_postgame_media owns every render job.
export const postgameMediaWakeOutbox = pgTable("postgame_media_wake_outbox", {
  id: text("id").primaryKey().default(sql`gen_random_uuid()::text`),
  createdAt: text("created_at").notNull().default(sql`now()::text`),
  deliveredAt: text("delivered_at"),
}, table => [index("postgame_media_wake_pending_idx").on(table.createdAt).where(sql`${table.deliveredAt} IS NULL`)]);

export const postgameMediaRenderRelease = pgTable("postgame_media_render_release", {
  id: integer("id").primaryKey(),
  generation: text("generation"),
  workerDigest: text("worker_digest"),
  mode: text("mode").$type<"local" | "remote">().notNull().default("local"),
  draining: boolean("draining").notNull().default(false),
}, table => [check("postgame_media_render_release_singleton", sql`${table.id} = 1`)]);

export const postgameMediaRenderGenerations = pgTable("postgame_media_render_generations", {
  generation: text("generation").primaryKey(),
  workerDigest: text("worker_digest").notNull(),
});
