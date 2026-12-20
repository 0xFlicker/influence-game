import {
  decodeAudioClipDirection,
  type AudioClipDirection,
} from "./audio-delivery";
import {
  decodeCreditQuote,
  decodeStudioSessionSpendSummary,
  type CreditQuote,
  type StudioSessionSpendSummary,
} from "./credit-metering";
import {
  validateProductionTags,
  type ProductionAudience,
  type ProductionTags,
} from "./production-moments/index";
import type { RenderJobState, RenderWorkload } from "./render-job";
import { isVisualImageModelId, type VisualImageModelId } from "./visual-mode";
import { stockVoiceById, type StockVoiceId } from "./voice-catalog";

export const STUDIO_TASK_KINDS = [
  "visual_scene",
  "audio_track",
  "audio_clip_retake",
  "render_export",
  "render_trailer",
  "house_cut",
  "episode_name",
] as const;
export type StudioTaskKind = typeof STUDIO_TASK_KINDS[number];

export const STUDIO_TASK_STATUSES = [
  "preparing",
  "queued",
  "running",
  "waiting_external",
  "verifying",
  "succeeded",
  "failed",
  "needs_reconciliation",
  "cancelled",
] as const;
export type StudioTaskStatus = typeof STUDIO_TASK_STATUSES[number];

export const ACTIVE_STUDIO_TASK_STATUSES: readonly StudioTaskStatus[] = [
  "preparing",
  "queued",
  "running",
  "waiting_external",
  "verifying",
] as const;

export const BULK_ANNOTATION_MAX_MOMENTS = 500;
export const STUDIO_MEDIA_PLAN_MAX_MOMENTS = 500;
export const STUDIO_BATCH_VISUAL_MAX_SCENES = 500;
export const STUDIO_AUDIO_RETAKE_MAX_MOMENTS = 500;
const STUDIO_AUDIO_TAKES_MAX_ITEMS = 200;
const MAX_REVISION = 2147483647;
const RESERVED_TAG_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_TAG_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const VALID_AUDIENCES: readonly ProductionAudience[] = ["public", "mystery", "omniscient"] as const;
const VALID_WORKLOADS: readonly RenderWorkload[] = ["trailer", "studio-export"] as const;

export const STUDIO_GEMINI_DELIVERY_MODES = ["standard", "batch"] as const;
export type StudioGeminiDeliveryMode = typeof STUDIO_GEMINI_DELIVERY_MODES[number];

export const STUDIO_AUDIO_COVERAGES = ["partial", "full"] as const;
export type StudioAudioCoverage = typeof STUDIO_AUDIO_COVERAGES[number];

export const STUDIO_MEDIA_PLAN_SCENE_STATUSES = ["missing", "stale", "active", "ready"] as const;
export type StudioMediaPlanSceneStatus = typeof STUDIO_MEDIA_PLAN_SCENE_STATUSES[number];

export const AUDIO_RETAKE_PROVIDERS = ["gemini", "xai"] as const;
export type AudioRetakeProvider = typeof AUDIO_RETAKE_PROVIDERS[number];

export const AUDIO_RETAKE_SERVICE_TIERS = ["standard", "flex"] as const;
export type AudioRetakeServiceTier = typeof AUDIO_RETAKE_SERVICE_TIERS[number];

export const AUDIO_RETAKE_JOB_STATUSES = ["queued", "running", "succeeded", "failed"] as const;
export type AudioRetakeJobStatus = typeof AUDIO_RETAKE_JOB_STATUSES[number];

export interface StudioTaskTarget {
  sceneKey?: string;
  trackId?: string;
  clipId?: string;
  momentId?: string;
  audience?: ProductionAudience;
  workload?: RenderWorkload;
  jobId?: string;
  label?: string;
}

export interface StudioTaskProgress {
  completed: number;
  total: number | null;
  pct: number | null;
  step: string | null;
}

export interface StudioTaskItem {
  id: string;
  kind: StudioTaskKind;
  gameId: string;
  gameSlug?: string;
  gameTitle?: string | null;
  status: StudioTaskStatus;
  target: StudioTaskTarget;
  progress: StudioTaskProgress;
  costUsd: number | null;
  budgetUsd: number | null;
  costMicrousd?: number | null;
  billedMillicredits?: number | null;
  unpriced?: boolean;
  failure: string | null;
  retryable: boolean;
  cancellable: boolean;
  createdAt: string;
  updatedAt: string;
  latestPublicationCutoff?: string | null;
}

export interface StudioTaskQueueSummary {
  active: number;
  failed: number;
  needsReconciliation: number;
  succeeded: number;
}

export interface StudioStalePins {
  visualsBehind: boolean;
  audioBehind: boolean;
  latestVisualPublishedAt?: string;
  latestAudioUpdatedAt?: string;
}

export interface StudioTaskQueueResponse {
  tasks: StudioTaskItem[];
  summary: StudioTaskQueueSummary;
  stalePins: StudioStalePins;
  nextCursor?: string | null;
  sessionSpend?: StudioSessionSpendSummary;
}

export interface MomentAnnotationRecord {
  momentId: string;
  tags: ProductionTags;
  revision: number;
}

export interface BulkMomentAnnotationRequest {
  snapshot: Record<string, unknown>;
  audience: ProductionAudience;
  thinking: boolean;
  momentIds: readonly string[];
  addTags?: ProductionTags;
  removeTagKeys?: readonly string[];
  expectedRevisions?: Readonly<Record<string, number>>;
}

export interface BulkMomentAnnotationResponse {
  annotations: MomentAnnotationRecord[];
  updatedCount: number;
  conflicts?: MomentAnnotationRecord[];
}

export function isStudioTaskKind(value: unknown): value is StudioTaskKind {
  return typeof value === "string" && (STUDIO_TASK_KINDS as readonly string[]).includes(value);
}

export function isStudioTaskStatus(value: unknown): value is StudioTaskStatus {
  return typeof value === "string" && (STUDIO_TASK_STATUSES as readonly string[]).includes(value);
}

export function isActiveStudioTaskStatus(status: StudioTaskStatus): boolean {
  return (ACTIVE_STUDIO_TASK_STATUSES as readonly string[]).includes(status);
}

export function mapRenderJobStateToStudioTaskStatus(state: RenderJobState): StudioTaskStatus {
  switch (state) {
    case "preparing": return "preparing";
    case "uploading_inputs":
    case "queued": return "queued";
    case "rendering":
    case "uploading": return "running";
    case "verifying": return "verifying";
    case "succeeded": return "succeeded";
    case "failed": return "failed";
    case "cancelled": return "cancelled";
  }
}

export function summarizeStudioTasks(tasks: readonly StudioTaskItem[]): StudioTaskQueueSummary {
  let active = 0;
  let failed = 0;
  let needsReconciliation = 0;
  let succeeded = 0;
  for (const task of tasks) {
    if (isActiveStudioTaskStatus(task.status)) active++;
    else if (task.status === "failed") failed++;
    else if (task.status === "needs_reconciliation") needsReconciliation++;
    else if (task.status === "succeeded") succeeded++;
  }
  return { active, failed, needsReconciliation, succeeded };
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(`${label} must be a plain object`);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], required: readonly string[], label: string): void {
  const keys = Object.keys(record);
  if (keys.some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(record, key))) {
    throw new Error(`Invalid ${label} fields`);
  }
}

function boundedString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maxLength) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function isoTimestamp(value: unknown, label: string): string {
  const text = boundedString(value, label, 64);
  if (!Number.isFinite(Date.parse(text))) throw new Error(`Invalid ${label}`);
  return text;
}

function nonNegativeFiniteOrNull(value: unknown, label: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`Invalid ${label}`);
  return value;
}

function nonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`);
  return value === 0 ? 0 : value;
}

function nonNegativeIntOrNull(value: unknown, label: string): number | null {
  if (value === null) return null;
  return nonNegativeInt(value, label);
}

function nonNegativeFinite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`Invalid ${label}`);
  return value === 0 ? 0 : value;
}

function nonEmptyTrimmedString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new Error(`Invalid ${label}`);
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > maxLength) throw new Error(`Invalid ${label}`);
  return trimmed;
}

function decodeAudience(value: unknown, label: string): ProductionAudience {
  if (typeof value !== "string" || !(VALID_AUDIENCES as readonly string[]).includes(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value as ProductionAudience;
}

function decodeGeminiDeliveryMode(value: unknown, label: string): StudioGeminiDeliveryMode {
  if (typeof value !== "string" || !(STUDIO_GEMINI_DELIVERY_MODES as readonly string[]).includes(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value as StudioGeminiDeliveryMode;
}

function decodeAudioCoverage(value: unknown, label: string): StudioAudioCoverage {
  if (typeof value !== "string" || !(STUDIO_AUDIO_COVERAGES as readonly string[]).includes(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value as StudioAudioCoverage;
}

function decodeMomentIdList(
  value: unknown,
  label: string,
  options: { minLength: number; maxLength: number; deduplicate?: boolean },
): string[] {
  if (!Array.isArray(value) || value.length < options.minLength || value.length > options.maxLength) {
    throw new Error(`Invalid ${label} (requires ${options.minLength}–${options.maxLength} moment IDs)`);
  }
  const parsed = value.map(item => boundedString(item, `${label} entry`, 8192));
  return options.deduplicate ? Array.from(new Set(parsed)) : parsed;
}

function decodeStudioTaskTarget(value: unknown): StudioTaskTarget {
  const record = plainRecord(value, "Studio task target");
  assertAllowedKeys(record, ["sceneKey", "trackId", "clipId", "momentId", "audience", "workload", "jobId", "label"], [], "Studio task target");
  const result: StudioTaskTarget = {};
  if (record.sceneKey !== undefined) result.sceneKey = boundedString(record.sceneKey, "task sceneKey", 256);
  if (record.trackId !== undefined) result.trackId = boundedString(record.trackId, "task trackId", 256);
  if (record.clipId !== undefined) result.clipId = boundedString(record.clipId, "task clipId", 256);
  if (record.momentId !== undefined) result.momentId = boundedString(record.momentId, "task momentId", 8192);
  if (record.audience !== undefined) {
    if (typeof record.audience !== "string" || !(VALID_AUDIENCES as readonly string[]).includes(record.audience)) {
      throw new Error("Invalid task audience");
    }
    result.audience = record.audience as ProductionAudience;
  }
  if (record.workload !== undefined) {
    if (typeof record.workload !== "string" || !(VALID_WORKLOADS as readonly string[]).includes(record.workload)) {
      throw new Error("Invalid task workload");
    }
    result.workload = record.workload as RenderWorkload;
  }
  if (record.jobId !== undefined) result.jobId = boundedString(record.jobId, "task jobId", 256);
  if (record.label !== undefined) result.label = boundedString(record.label, "task label", 300);
  return result;
}

function decodeStudioTaskProgress(value: unknown): StudioTaskProgress {
  const record = plainRecord(value, "Studio task progress");
  assertAllowedKeys(record, ["completed", "total", "pct", "step"], ["completed", "total", "pct", "step"], "Studio task progress");
  const completed = nonNegativeInt(record.completed, "task progress completed");
  const total = record.total === null ? null : nonNegativeInt(record.total, "task progress total");
  let pct: number | null = null;
  if (record.pct !== null) {
    if (typeof record.pct !== "number" || !Number.isFinite(record.pct) || record.pct < 0 || record.pct > 100) {
      throw new Error("Invalid task progress pct");
    }
    pct = record.pct;
  }
  const step = record.step === null ? null : boundedString(record.step, "task progress step", 256);
  return { completed, total, pct, step };
}

export function decodeStudioTaskItem(value: unknown): StudioTaskItem {
  const record = plainRecord(value, "Studio task item");
  assertAllowedKeys(
    record,
    [
      "id", "kind", "gameId", "gameSlug", "gameTitle", "status", "target", "progress",
      "costUsd", "budgetUsd", "costMicrousd", "billedMillicredits", "unpriced",
      "failure", "retryable", "cancellable", "createdAt", "updatedAt", "latestPublicationCutoff",
    ],
    ["id", "kind", "gameId", "status", "target", "progress", "costUsd", "budgetUsd", "failure", "retryable", "cancellable", "createdAt", "updatedAt"],
    "Studio task item",
  );
  if (!isStudioTaskKind(record.kind)) throw new Error("Invalid Studio task kind");
  if (!isStudioTaskStatus(record.status)) throw new Error("Invalid Studio task status");
  if (typeof record.retryable !== "boolean" || typeof record.cancellable !== "boolean") {
    throw new Error("Invalid Studio task action flags");
  }
  const failure = record.failure === null ? null : boundedString(record.failure, "task failure", 2000);
  const gameSlug = record.gameSlug !== undefined ? boundedString(record.gameSlug, "task gameSlug", 200) : undefined;
  let gameTitle: string | null | undefined;
  if (record.gameTitle !== undefined) {
    gameTitle = record.gameTitle === null ? null : boundedString(record.gameTitle, "task gameTitle", 300);
  }
  const costMicrousd = record.costMicrousd !== undefined
    ? nonNegativeIntOrNull(record.costMicrousd, "task costMicrousd")
    : undefined;
  const billedMillicredits = record.billedMillicredits !== undefined
    ? nonNegativeIntOrNull(record.billedMillicredits, "task billedMillicredits")
    : undefined;
  let unpriced: boolean | undefined;
  if (record.unpriced !== undefined) {
    if (typeof record.unpriced !== "boolean") throw new Error("Invalid task unpriced flag");
    unpriced = record.unpriced;
  }
  let latestPublicationCutoff: string | null | undefined;
  if (record.latestPublicationCutoff !== undefined) {
    latestPublicationCutoff = record.latestPublicationCutoff === null
      ? null
      : isoTimestamp(record.latestPublicationCutoff, "task latestPublicationCutoff");
  }
  return {
    id: boundedString(record.id, "task id", 256),
    kind: record.kind,
    gameId: boundedString(record.gameId, "task gameId", 200),
    ...(gameSlug !== undefined ? { gameSlug } : {}),
    ...(gameTitle !== undefined ? { gameTitle } : {}),
    status: record.status,
    target: decodeStudioTaskTarget(record.target),
    progress: decodeStudioTaskProgress(record.progress),
    costUsd: nonNegativeFiniteOrNull(record.costUsd, "task costUsd"),
    budgetUsd: nonNegativeFiniteOrNull(record.budgetUsd, "task budgetUsd"),
    ...(costMicrousd !== undefined ? { costMicrousd } : {}),
    ...(billedMillicredits !== undefined ? { billedMillicredits } : {}),
    ...(unpriced !== undefined ? { unpriced } : {}),
    failure,
    retryable: record.retryable,
    cancellable: record.cancellable,
    createdAt: isoTimestamp(record.createdAt, "task createdAt"),
    updatedAt: isoTimestamp(record.updatedAt, "task updatedAt"),
    ...(latestPublicationCutoff !== undefined ? { latestPublicationCutoff } : {}),
  };
}

export function decodeStudioTaskQueueResponse(value: unknown): StudioTaskQueueResponse {
  const record = plainRecord(value, "Studio task queue response");
  assertAllowedKeys(record, ["tasks", "summary", "stalePins", "nextCursor", "sessionSpend"], ["tasks", "summary", "stalePins"], "Studio task queue response");
  if (!Array.isArray(record.tasks) || record.tasks.length > 500) throw new Error("Invalid Studio task queue list");
  const tasks = record.tasks.map(decodeStudioTaskItem);
  const summaryRecord = plainRecord(record.summary, "Studio task summary");
  assertAllowedKeys(summaryRecord, ["active", "failed", "needsReconciliation", "succeeded"], ["active", "failed", "needsReconciliation", "succeeded"], "Studio task summary");
  const summary: StudioTaskQueueSummary = {
    active: nonNegativeInt(summaryRecord.active, "summary active"),
    failed: nonNegativeInt(summaryRecord.failed, "summary failed"),
    needsReconciliation: nonNegativeInt(summaryRecord.needsReconciliation, "summary needsReconciliation"),
    succeeded: nonNegativeInt(summaryRecord.succeeded, "summary succeeded"),
  };
  const pinsRecord = plainRecord(record.stalePins, "Studio stale pins");
  assertAllowedKeys(pinsRecord, ["visualsBehind", "audioBehind", "latestVisualPublishedAt", "latestAudioUpdatedAt"], ["visualsBehind", "audioBehind"], "Studio stale pins");
  if (typeof pinsRecord.visualsBehind !== "boolean" || typeof pinsRecord.audioBehind !== "boolean") {
    throw new Error("Invalid Studio stale pin flags");
  }
  const latestVisualPublishedAt = pinsRecord.latestVisualPublishedAt !== undefined
    ? isoTimestamp(pinsRecord.latestVisualPublishedAt, "latestVisualPublishedAt")
    : undefined;
  const latestAudioUpdatedAt = pinsRecord.latestAudioUpdatedAt !== undefined
    ? isoTimestamp(pinsRecord.latestAudioUpdatedAt, "latestAudioUpdatedAt")
    : undefined;
  const stalePins: StudioStalePins = {
    visualsBehind: pinsRecord.visualsBehind,
    audioBehind: pinsRecord.audioBehind,
    ...(latestVisualPublishedAt !== undefined ? { latestVisualPublishedAt } : {}),
    ...(latestAudioUpdatedAt !== undefined ? { latestAudioUpdatedAt } : {}),
  };
  let nextCursor: string | null | undefined;
  if (record.nextCursor !== undefined) {
    nextCursor = record.nextCursor === null ? null : boundedString(record.nextCursor, "nextCursor", 512);
  }
  const sessionSpend = record.sessionSpend !== undefined
    ? decodeStudioSessionSpendSummary(record.sessionSpend)
    : undefined;
  return {
    tasks,
    summary,
    stalePins,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(sessionSpend !== undefined ? { sessionSpend } : {}),
  };
}

function decodeMomentAnnotationRecord(value: unknown): MomentAnnotationRecord {
  const record = plainRecord(value, "Moment annotation");
  assertAllowedKeys(record, ["momentId", "tags", "revision"], ["momentId", "tags", "revision"], "Moment annotation");
  const revision = nonNegativeInt(record.revision, "annotation revision");
  if (revision > MAX_REVISION) throw new Error("Invalid annotation revision");
  return {
    momentId: boundedString(record.momentId, "annotation momentId", 8192),
    tags: validateProductionTags(record.tags),
    revision,
  };
}

export function decodeBulkMomentAnnotationRequest(value: unknown): BulkMomentAnnotationRequest {
  const record = plainRecord(value, "Bulk annotation request");
  assertAllowedKeys(
    record,
    ["snapshot", "audience", "thinking", "momentIds", "addTags", "removeTagKeys", "expectedRevisions"],
    ["snapshot", "audience", "thinking", "momentIds"],
    "Bulk annotation request",
  );
  const snapshot = plainRecord(record.snapshot, "Bulk annotation snapshot");
  if (typeof record.audience !== "string" || !(VALID_AUDIENCES as readonly string[]).includes(record.audience)) {
    throw new Error("Invalid bulk annotation audience");
  }
  const audience = record.audience as ProductionAudience;
  if (typeof record.thinking !== "boolean") throw new Error("Bulk annotation requires boolean thinking");
  if (audience === "mystery" && record.thinking) throw new Error("Mystery cannot include private thinking");
  if (!Array.isArray(record.momentIds) || record.momentIds.length < 1 || record.momentIds.length > BULK_ANNOTATION_MAX_MOMENTS) {
    throw new Error(`Bulk annotation requires 1–${BULK_ANNOTATION_MAX_MOMENTS} moment IDs`);
  }
  const momentIds = record.momentIds.map(id => boundedString(id, "bulk annotation momentId", 8192));
  const momentIdSet = new Set(momentIds);
  if (momentIdSet.size !== momentIds.length) throw new Error("Bulk annotation momentIds must be unique");

  const addTags = record.addTags !== undefined ? validateProductionTags(record.addTags, true) : undefined;
  let removeTagKeys: string[] | undefined;
  if (record.removeTagKeys !== undefined) {
    if (!Array.isArray(record.removeTagKeys) || record.removeTagKeys.length < 1 || record.removeTagKeys.length > 32) {
      throw new Error("Bulk annotation removeTagKeys requires 1–32 unique valid keys");
    }
    removeTagKeys = record.removeTagKeys.map(key => {
      if (typeof key !== "string" || !VALID_TAG_KEY.test(key) || RESERVED_TAG_KEYS.has(key)) {
        throw new Error(`Invalid bulk annotation tag key ${String(key)}`);
      }
      return key;
    });
    if (new Set(removeTagKeys).size !== removeTagKeys.length) {
      throw new Error("Bulk annotation removeTagKeys must be unique");
    }
  }
  if (!addTags && !removeTagKeys) {
    throw new Error("Bulk annotation requires addTags or removeTagKeys");
  }
  if (addTags && removeTagKeys && removeTagKeys.some(key => Object.hasOwn(addTags, key))) {
    throw new Error("Bulk annotation cannot both add and remove the same tag key");
  }

  let expectedRevisions: Record<string, number> | undefined;
  if (record.expectedRevisions !== undefined) {
    const revRecord = plainRecord(record.expectedRevisions, "Bulk annotation expectedRevisions");
    const entries = Object.entries(revRecord);
    if (entries.length > BULK_ANNOTATION_MAX_MOMENTS) {
      throw new Error("Too many expectedRevisions entries");
    }
    const parsed: Record<string, number> = Object.create(null);
    for (const [momentId, rev] of entries) {
      if (!momentIdSet.has(momentId)) {
        throw new Error(`Unexpected expectedRevisions key ${momentId}`);
      }
      const n = nonNegativeInt(rev, `expected revision for ${momentId}`);
      if (n >= MAX_REVISION) throw new Error(`Invalid expected revision for ${momentId}`);
      parsed[momentId] = n;
    }
    if (entries.length > 0) expectedRevisions = parsed;
  }

  return {
    snapshot,
    audience,
    thinking: record.thinking,
    momentIds,
    ...(addTags !== undefined ? { addTags } : {}),
    ...(removeTagKeys !== undefined ? { removeTagKeys } : {}),
    ...(expectedRevisions !== undefined ? { expectedRevisions } : {}),
  };
}

export function decodeBulkMomentAnnotationResponse(value: unknown): BulkMomentAnnotationResponse {
  const record = plainRecord(value, "Bulk annotation response");
  assertAllowedKeys(record, ["annotations", "updatedCount", "conflicts"], ["annotations", "updatedCount"], "Bulk annotation response");
  if (!Array.isArray(record.annotations) || record.annotations.length > BULK_ANNOTATION_MAX_MOMENTS) {
    throw new Error("Invalid bulk annotation response list");
  }
  const annotations = record.annotations.map(decodeMomentAnnotationRecord);
  const updatedCount = nonNegativeInt(record.updatedCount, "bulk annotation updatedCount");
  let conflicts: MomentAnnotationRecord[] | undefined;
  if (record.conflicts !== undefined) {
    if (!Array.isArray(record.conflicts) || record.conflicts.length > BULK_ANNOTATION_MAX_MOMENTS) {
      throw new Error("Invalid bulk annotation conflicts list");
    }
    conflicts = record.conflicts.map(decodeMomentAnnotationRecord);
  }
  return {
    annotations,
    updatedCount,
    ...(conflicts && conflicts.length > 0 ? { conflicts } : {}),
  };
}

export function applyBulkAnnotationPatch(
  existing: ProductionTags,
  patch: Pick<BulkMomentAnnotationRequest, "addTags" | "removeTagKeys">,
): ProductionTags {
  const next: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(validateProductionTags(existing))) {
    next[key] = value;
  }
  if (patch.removeTagKeys) {
    for (const key of patch.removeTagKeys) {
      if (typeof key !== "string" || !VALID_TAG_KEY.test(key) || RESERVED_TAG_KEYS.has(key)) {
        throw new Error(`Invalid bulk annotation tag key ${String(key)}`);
      }
      delete next[key];
    }
  }
  if (patch.addTags) {
    for (const [key, value] of Object.entries(validateProductionTags(patch.addTags, true))) {
      next[key] = value;
    }
  }
  return validateProductionTags(next);
}

// ============================================================================
// Phase 2 Studio Media Planner, Batch Visuals, Sparse Audio & Clip Retakes
// ============================================================================

export interface StudioMediaPlanRequest {
  momentIds: string[];
  audience: ProductionAudience;
  thinking: boolean;
  visuals: boolean;
  audio: boolean;
  imageModel?: VisualImageModelId;
  geminiDeliveryMode?: StudioGeminiDeliveryMode;
  autoPublishVerified?: boolean;
}

export interface StudioMediaPlanSceneItem {
  key: string;
  previewHash: string;
  sceneId: string | null;
  roomId: string;
  roomName: string;
  round: number | null;
  status: StudioMediaPlanSceneStatus;
  momentIds: string[];
  quote: CreditQuote;
}

export interface StudioMediaPlanVisualsSummary {
  requested: boolean;
  missingScenes: StudioMediaPlanSceneItem[];
  staleScenes: StudioMediaPlanSceneItem[];
  activeScenes: StudioMediaPlanSceneItem[];
  readyScenes: StudioMediaPlanSceneItem[];
  nonSceneMomentCount: number;
  quote: CreditQuote;
}

export interface StudioMediaPlanAudioSummary {
  requested: boolean;
  unvoicedMomentIds: string[];
  voicedMomentIds: string[];
  nonSpeakableMomentIds: string[];
  activeTrackId: string | null;
  activeTrackStatus: string | null;
  hasGeminiClips: boolean;
  quote: CreditQuote;
}

export interface StudioMediaPlanResponse {
  planHash: string;
  momentCount: number;
  visuals: StudioMediaPlanVisualsSummary;
  audio: StudioMediaPlanAudioSummary;
  totalQuote: CreditQuote;
}

export interface StudioMediaEnqueueRequest {
  planHash: string;
  requestId: string;
  momentIds: string[];
  audience: ProductionAudience;
  thinking: boolean;
  visuals: boolean;
  audio: boolean;
  imageModel?: VisualImageModelId;
  geminiDeliveryMode?: StudioGeminiDeliveryMode;
  autoPublishVerified?: boolean;
  includeStaleVisuals?: boolean;
}

export interface StudioMediaEnqueueVisualJobItem {
  sceneKey: string;
  sceneId: string | null;
  jobId: string;
  status: string;
}

export interface StudioMediaEnqueueSkippedSceneItem {
  sceneKey: string;
  reason: string;
}

export type StudioMediaEnqueueAudioErrorCode = "insufficient_credits" | "account_paused" | "conflict";

export interface StudioMediaEnqueueAudioError {
  code: StudioMediaEnqueueAudioErrorCode;
  message: string;
  availableMillicredits?: number;
  requiredMillicredits?: number;
}

export interface StudioMediaEnqueueResponse {
  queuedVisualJobs: StudioMediaEnqueueVisualJobItem[];
  skippedVisualScenes: StudioMediaEnqueueSkippedSceneItem[];
  audioTrackId: string | null;
  audioCoverage: StudioAudioCoverage | null;
  audioQueuedClipCount: number;
  audioError?: StudioMediaEnqueueAudioError;
  sessionSpend?: StudioSessionSpendSummary;
}

export interface BatchVisualEnqueueSceneInput {
  key: string;
  previewHash: string;
  sceneId?: string | null;
}

export interface BatchVisualEnqueueRequest {
  requestId: string;
  scenes: BatchVisualEnqueueSceneInput[];
  imageModel?: VisualImageModelId;
  autoPublishVerified?: boolean;
}

export interface BatchVisualQueuedItem {
  sceneKey: string;
  sceneId: string | null;
  jobId: string;
  version: number;
}

export interface BatchVisualSkippedItem {
  sceneKey: string;
  code: string;
  message: string;
}

export interface BatchVisualEnqueueResponse {
  queued: BatchVisualQueuedItem[];
  skipped: BatchVisualSkippedItem[];
  sessionSpend?: StudioSessionSpendSummary;
}

export interface SparseAudioGenerateRequest {
  requestId: string;
  coverage: StudioAudioCoverage;
  momentIds?: string[];
  geminiDeliveryMode?: StudioGeminiDeliveryMode;
}

export interface SparseAudioGenerateResponse {
  trackId: string;
  coverage: StudioAudioCoverage;
  queuedClipCount: number;
  totalClipCount: number;
  reusedClipCount: number;
  sessionSpend?: StudioSessionSpendSummary;
}

export interface AudioClipTakeDirectionMeta {
  style?: string;
  vocalCuesApplied?: boolean;
  vocalCuesText?: string;
  voiceId?: string;
  provider?: string;
  serviceTier?: string;
}

export interface AudioClipTakeItem {
  versionId: string;
  clipId: string;
  momentId: string;
  sourceHash: string;
  active: boolean;
  isOriginal: boolean;
  createdAt: string;
  durationMs: number;
  contentType: string;
  audioUrl: string;
  direction: AudioClipTakeDirectionMeta | null;
  costMicrousd: number | null;
  billedMillicredits: number | null;
  unpriced: boolean;
}

export interface AudioClipTakesResponse {
  momentId: string;
  clipId: string | null;
  acceptedText: string;
  speakerName: string;
  defaultVoiceId: string | null;
  defaultProvider: AudioRetakeProvider | null;
  activeVersionId: string | null;
  activeRetakeJob: { id: string; status: string; createdAt: string } | null;
  takes: AudioClipTakeItem[];
}

export interface AudioClipRetakeRequest {
  requestId: string;
  momentIds: string[];
  audience?: ProductionAudience;
  direction?: AudioClipDirection;
  provider?: AudioRetakeProvider;
  serviceTier?: AudioRetakeServiceTier;
  voiceId?: StockVoiceId;
  autoActivate?: boolean;
}

export interface AudioClipRetakeResponse {
  jobId: string;
  status: AudioRetakeJobStatus;
  momentIds: string[];
  quote: CreditQuote;
  sessionSpend?: StudioSessionSpendSummary;
}

export interface AudioClipActivateRequest {
  versionId: string;
  audience?: ProductionAudience;
}

export interface AudioClipActivateResponse {
  momentId: string;
  clipId: string;
  activeVersionId: string;
  publicationVersion: string;
  audioUrl: string;
  durationMs: number;
  sessionSpend?: StudioSessionSpendSummary;
}

export function decodeStudioMediaPlanRequest(value: unknown): StudioMediaPlanRequest {
  const record = plainRecord(value, "Studio media plan request");
  assertAllowedKeys(
    record,
    ["momentIds", "audience", "thinking", "visuals", "audio", "imageModel", "geminiDeliveryMode", "autoPublishVerified"],
    ["momentIds", "audience", "thinking", "visuals", "audio"],
    "Studio media plan request",
  );
  const momentIds = decodeMomentIdList(record.momentIds, "media plan momentIds", {
    minLength: 1,
    maxLength: STUDIO_MEDIA_PLAN_MAX_MOMENTS,
    deduplicate: true,
  });
  const audience = decodeAudience(record.audience, "media plan audience");
  if (typeof record.thinking !== "boolean") throw new Error("Media plan requires boolean thinking");
  if (audience === "mystery" && record.thinking) throw new Error("Mystery cannot include private thinking");
  if (typeof record.visuals !== "boolean" || typeof record.audio !== "boolean") {
    throw new Error("Media plan requires boolean visuals and audio flags");
  }
  let imageModel: VisualImageModelId | undefined;
  if (record.imageModel !== undefined) {
    if (!isVisualImageModelId(record.imageModel)) throw new Error("Invalid media plan imageModel");
    imageModel = record.imageModel;
  }
  const geminiDeliveryMode = record.geminiDeliveryMode !== undefined
    ? decodeGeminiDeliveryMode(record.geminiDeliveryMode, "media plan geminiDeliveryMode")
    : undefined;
  let autoPublishVerified: boolean | undefined;
  if (record.autoPublishVerified !== undefined) {
    if (typeof record.autoPublishVerified !== "boolean") throw new Error("Invalid media plan autoPublishVerified");
    autoPublishVerified = record.autoPublishVerified;
  }
  return {
    momentIds,
    audience,
    thinking: record.thinking,
    visuals: record.visuals,
    audio: record.audio,
    ...(imageModel !== undefined ? { imageModel } : {}),
    ...(geminiDeliveryMode !== undefined ? { geminiDeliveryMode } : {}),
    ...(autoPublishVerified !== undefined ? { autoPublishVerified } : {}),
  };
}

export function decodeStudioMediaPlanSceneItem(value: unknown): StudioMediaPlanSceneItem {
  const record = plainRecord(value, "Studio media plan scene item");
  assertAllowedKeys(
    record,
    ["key", "previewHash", "sceneId", "roomId", "roomName", "round", "status", "momentIds", "quote"],
    ["key", "previewHash", "sceneId", "roomId", "roomName", "round", "status", "momentIds", "quote"],
    "Studio media plan scene item",
  );
  if (
    typeof record.status !== "string"
    || !(STUDIO_MEDIA_PLAN_SCENE_STATUSES as readonly string[]).includes(record.status)
  ) {
    throw new Error("Invalid media plan scene status");
  }
  return {
    key: boundedString(record.key, "scene key", 256),
    previewHash: boundedString(record.previewHash, "scene previewHash", 256),
    sceneId: record.sceneId === null ? null : boundedString(record.sceneId, "scene sceneId", 256),
    roomId: boundedString(record.roomId, "scene roomId", 256),
    roomName: boundedString(record.roomName, "scene roomName", 300),
    round: nonNegativeIntOrNull(record.round, "scene round"),
    status: record.status as StudioMediaPlanSceneStatus,
    momentIds: decodeMomentIdList(record.momentIds, "scene momentIds", {
      minLength: 1,
      maxLength: STUDIO_MEDIA_PLAN_MAX_MOMENTS,
    }),
    quote: decodeCreditQuote(record.quote),
  };
}

function decodeSceneItemList(value: unknown, label: string): StudioMediaPlanSceneItem[] {
  if (!Array.isArray(value) || value.length > STUDIO_BATCH_VISUAL_MAX_SCENES) {
    throw new Error(`Invalid ${label}`);
  }
  return value.map(decodeStudioMediaPlanSceneItem);
}

export function decodeStudioMediaPlanResponse(value: unknown): StudioMediaPlanResponse {
  const record = plainRecord(value, "Studio media plan response");
  assertAllowedKeys(
    record,
    ["planHash", "momentCount", "visuals", "audio", "totalQuote"],
    ["planHash", "momentCount", "visuals", "audio", "totalQuote"],
    "Studio media plan response",
  );
  const momentCount = nonNegativeInt(record.momentCount, "media plan momentCount");
  if (momentCount > STUDIO_MEDIA_PLAN_MAX_MOMENTS) throw new Error("Invalid media plan momentCount");

  const visualsRecord = plainRecord(record.visuals, "Studio media plan visuals");
  assertAllowedKeys(
    visualsRecord,
    ["requested", "missingScenes", "staleScenes", "activeScenes", "readyScenes", "nonSceneMomentCount", "quote"],
    ["requested", "missingScenes", "staleScenes", "activeScenes", "readyScenes", "nonSceneMomentCount", "quote"],
    "Studio media plan visuals",
  );
  if (typeof visualsRecord.requested !== "boolean") throw new Error("Invalid media plan visuals requested flag");
  const visuals: StudioMediaPlanVisualsSummary = {
    requested: visualsRecord.requested,
    missingScenes: decodeSceneItemList(visualsRecord.missingScenes, "media plan missingScenes"),
    staleScenes: decodeSceneItemList(visualsRecord.staleScenes, "media plan staleScenes"),
    activeScenes: decodeSceneItemList(visualsRecord.activeScenes, "media plan activeScenes"),
    readyScenes: decodeSceneItemList(visualsRecord.readyScenes, "media plan readyScenes"),
    nonSceneMomentCount: nonNegativeInt(visualsRecord.nonSceneMomentCount, "media plan nonSceneMomentCount"),
    quote: decodeCreditQuote(visualsRecord.quote),
  };

  const audioRecord = plainRecord(record.audio, "Studio media plan audio");
  assertAllowedKeys(
    audioRecord,
    [
      "requested", "unvoicedMomentIds", "voicedMomentIds", "nonSpeakableMomentIds",
      "activeTrackId", "activeTrackStatus", "hasGeminiClips", "quote",
    ],
    [
      "requested", "unvoicedMomentIds", "voicedMomentIds", "nonSpeakableMomentIds",
      "activeTrackId", "activeTrackStatus", "hasGeminiClips", "quote",
    ],
    "Studio media plan audio",
  );
  if (typeof audioRecord.requested !== "boolean" || typeof audioRecord.hasGeminiClips !== "boolean") {
    throw new Error("Invalid media plan audio flags");
  }
  const audio: StudioMediaPlanAudioSummary = {
    requested: audioRecord.requested,
    unvoicedMomentIds: decodeMomentIdList(audioRecord.unvoicedMomentIds, "audio unvoicedMomentIds", {
      minLength: 0,
      maxLength: STUDIO_MEDIA_PLAN_MAX_MOMENTS,
    }),
    voicedMomentIds: decodeMomentIdList(audioRecord.voicedMomentIds, "audio voicedMomentIds", {
      minLength: 0,
      maxLength: STUDIO_MEDIA_PLAN_MAX_MOMENTS,
    }),
    nonSpeakableMomentIds: decodeMomentIdList(audioRecord.nonSpeakableMomentIds, "audio nonSpeakableMomentIds", {
      minLength: 0,
      maxLength: STUDIO_MEDIA_PLAN_MAX_MOMENTS,
    }),
    activeTrackId: audioRecord.activeTrackId === null ? null : boundedString(audioRecord.activeTrackId, "audio activeTrackId", 256),
    activeTrackStatus: audioRecord.activeTrackStatus === null ? null : boundedString(audioRecord.activeTrackStatus, "audio activeTrackStatus", 128),
    hasGeminiClips: audioRecord.hasGeminiClips,
    quote: decodeCreditQuote(audioRecord.quote),
  };

  return {
    planHash: boundedString(record.planHash, "media plan planHash", 256),
    momentCount,
    visuals,
    audio,
    totalQuote: decodeCreditQuote(record.totalQuote),
  };
}

export function decodeStudioMediaEnqueueRequest(value: unknown): StudioMediaEnqueueRequest {
  const record = plainRecord(value, "Studio media enqueue request");
  assertAllowedKeys(
    record,
    [
      "planHash", "requestId", "momentIds", "audience", "thinking", "visuals", "audio",
      "imageModel", "geminiDeliveryMode", "autoPublishVerified", "includeStaleVisuals",
    ],
    ["planHash", "requestId", "momentIds", "audience", "thinking", "visuals", "audio"],
    "Studio media enqueue request",
  );
  const planHash = nonEmptyTrimmedString(record.planHash, "media enqueue planHash", 256);
  const requestId = nonEmptyTrimmedString(record.requestId, "media enqueue requestId", 256);
  const momentIds = decodeMomentIdList(record.momentIds, "media enqueue momentIds", {
    minLength: 1,
    maxLength: STUDIO_MEDIA_PLAN_MAX_MOMENTS,
    deduplicate: true,
  });
  const audience = decodeAudience(record.audience, "media enqueue audience");
  if (typeof record.thinking !== "boolean") throw new Error("Media enqueue requires boolean thinking");
  if (audience === "mystery" && record.thinking) throw new Error("Mystery cannot include private thinking");
  if (typeof record.visuals !== "boolean" || typeof record.audio !== "boolean") {
    throw new Error("Media enqueue requires boolean visuals and audio flags");
  }
  if (!record.visuals && !record.audio) {
    throw new Error("Media enqueue must request visuals, audio, or both");
  }
  let imageModel: VisualImageModelId | undefined;
  if (record.imageModel !== undefined) {
    if (!isVisualImageModelId(record.imageModel)) throw new Error("Invalid media enqueue imageModel");
    imageModel = record.imageModel;
  }
  const geminiDeliveryMode = record.geminiDeliveryMode !== undefined
    ? decodeGeminiDeliveryMode(record.geminiDeliveryMode, "media enqueue geminiDeliveryMode")
    : undefined;
  let autoPublishVerified: boolean | undefined;
  if (record.autoPublishVerified !== undefined) {
    if (typeof record.autoPublishVerified !== "boolean") throw new Error("Invalid media enqueue autoPublishVerified");
    autoPublishVerified = record.autoPublishVerified;
  }
  let includeStaleVisuals: boolean | undefined;
  if (record.includeStaleVisuals !== undefined) {
    if (typeof record.includeStaleVisuals !== "boolean") throw new Error("Invalid media enqueue includeStaleVisuals");
    includeStaleVisuals = record.includeStaleVisuals;
  }
  return {
    planHash,
    requestId,
    momentIds,
    audience,
    thinking: record.thinking,
    visuals: record.visuals,
    audio: record.audio,
    ...(imageModel !== undefined ? { imageModel } : {}),
    ...(geminiDeliveryMode !== undefined ? { geminiDeliveryMode } : {}),
    ...(autoPublishVerified !== undefined ? { autoPublishVerified } : {}),
    ...(includeStaleVisuals !== undefined ? { includeStaleVisuals } : {}),
  };
}

export function decodeStudioMediaEnqueueResponse(value: unknown): StudioMediaEnqueueResponse {
  const record = plainRecord(value, "Studio media enqueue response");
  assertAllowedKeys(
    record,
    ["queuedVisualJobs", "skippedVisualScenes", "audioTrackId", "audioCoverage", "audioQueuedClipCount", "audioError", "sessionSpend"],
    ["queuedVisualJobs", "skippedVisualScenes", "audioTrackId", "audioCoverage", "audioQueuedClipCount"],
    "Studio media enqueue response",
  );
  if (!Array.isArray(record.queuedVisualJobs) || record.queuedVisualJobs.length > STUDIO_BATCH_VISUAL_MAX_SCENES) {
    throw new Error("Invalid media enqueue queuedVisualJobs");
  }
  const queuedVisualJobs: StudioMediaEnqueueVisualJobItem[] = record.queuedVisualJobs.map((item) => {
    const entry = plainRecord(item, "queued visual job");
    assertAllowedKeys(entry, ["sceneKey", "sceneId", "jobId", "status"], ["sceneKey", "sceneId", "jobId", "status"], "queued visual job");
    return {
      sceneKey: boundedString(entry.sceneKey, "queued visual sceneKey", 256),
      sceneId: entry.sceneId === null ? null : boundedString(entry.sceneId, "queued visual sceneId", 256),
      jobId: boundedString(entry.jobId, "queued visual jobId", 256),
      status: boundedString(entry.status, "queued visual status", 128),
    };
  });
  if (!Array.isArray(record.skippedVisualScenes) || record.skippedVisualScenes.length > STUDIO_BATCH_VISUAL_MAX_SCENES) {
    throw new Error("Invalid media enqueue skippedVisualScenes");
  }
  const skippedVisualScenes: StudioMediaEnqueueSkippedSceneItem[] = record.skippedVisualScenes.map((item) => {
    const entry = plainRecord(item, "skipped visual scene");
    assertAllowedKeys(entry, ["sceneKey", "reason"], ["sceneKey", "reason"], "skipped visual scene");
    return {
      sceneKey: boundedString(entry.sceneKey, "skipped visual sceneKey", 256),
      reason: boundedString(entry.reason, "skipped visual reason", 500),
    };
  });
  const audioTrackId = record.audioTrackId === null ? null : boundedString(record.audioTrackId, "media enqueue audioTrackId", 256);
  const audioCoverage = record.audioCoverage === null ? null : decodeAudioCoverage(record.audioCoverage, "media enqueue audioCoverage");
  const audioQueuedClipCount = nonNegativeInt(record.audioQueuedClipCount, "media enqueue audioQueuedClipCount");
  let audioError: StudioMediaEnqueueAudioError | undefined;
  if (record.audioError !== undefined) {
    const err = plainRecord(record.audioError, "media enqueue audioError");
    assertAllowedKeys(
      err,
      ["code", "message", "availableMillicredits", "requiredMillicredits"],
      ["code", "message"],
      "media enqueue audioError",
    );
    if (err.code !== "insufficient_credits" && err.code !== "account_paused" && err.code !== "conflict") {
      throw new Error("Invalid media enqueue audioError code");
    }
    const availableMillicredits =
      err.availableMillicredits !== undefined
        ? nonNegativeInt(err.availableMillicredits, "media enqueue audioError availableMillicredits")
        : undefined;
    const requiredMillicredits =
      err.requiredMillicredits !== undefined
        ? nonNegativeInt(err.requiredMillicredits, "media enqueue audioError requiredMillicredits")
        : undefined;
    audioError = {
      code: err.code,
      message: boundedString(err.message, "media enqueue audioError message", 500),
      ...(availableMillicredits !== undefined ? { availableMillicredits } : {}),
      ...(requiredMillicredits !== undefined ? { requiredMillicredits } : {}),
    };
  }
  const sessionSpend = record.sessionSpend !== undefined ? decodeStudioSessionSpendSummary(record.sessionSpend) : undefined;
  return {
    queuedVisualJobs,
    skippedVisualScenes,
    audioTrackId,
    audioCoverage,
    audioQueuedClipCount,
    ...(audioError !== undefined ? { audioError } : {}),
    ...(sessionSpend !== undefined ? { sessionSpend } : {}),
  };
}

export function decodeBatchVisualEnqueueRequest(value: unknown): BatchVisualEnqueueRequest {
  const record = plainRecord(value, "Batch visual enqueue request");
  assertAllowedKeys(
    record,
    ["requestId", "scenes", "imageModel", "autoPublishVerified"],
    ["requestId", "scenes"],
    "Batch visual enqueue request",
  );
  const requestId = nonEmptyTrimmedString(record.requestId, "batch visual requestId", 256);
  if (!Array.isArray(record.scenes) || record.scenes.length < 1 || record.scenes.length > STUDIO_BATCH_VISUAL_MAX_SCENES) {
    throw new Error(`Batch visual enqueue requires 1–${STUDIO_BATCH_VISUAL_MAX_SCENES} scenes`);
  }
  const seenKeys = new Set<string>();
  const scenes: BatchVisualEnqueueSceneInput[] = record.scenes.map((item) => {
    const entry = plainRecord(item, "batch visual scene");
    assertAllowedKeys(entry, ["key", "previewHash", "sceneId"], ["key", "previewHash"], "batch visual scene");
    const key = boundedString(entry.key, "batch visual scene key", 256);
    if (seenKeys.has(key)) throw new Error(`Duplicate batch visual scene key ${key}`);
    seenKeys.add(key);
    const previewHash = boundedString(entry.previewHash, "batch visual previewHash", 256);
    let sceneId: string | null | undefined;
    if (entry.sceneId !== undefined) {
      sceneId = entry.sceneId === null ? null : boundedString(entry.sceneId, "batch visual sceneId", 256);
    }
    return {
      key,
      previewHash,
      ...(sceneId !== undefined ? { sceneId } : {}),
    };
  });
  let imageModel: VisualImageModelId | undefined;
  if (record.imageModel !== undefined) {
    if (!isVisualImageModelId(record.imageModel)) throw new Error("Invalid batch visual imageModel");
    imageModel = record.imageModel;
  }
  let autoPublishVerified: boolean | undefined;
  if (record.autoPublishVerified !== undefined) {
    if (typeof record.autoPublishVerified !== "boolean") throw new Error("Invalid batch visual autoPublishVerified");
    autoPublishVerified = record.autoPublishVerified;
  }
  return {
    requestId,
    scenes,
    ...(imageModel !== undefined ? { imageModel } : {}),
    ...(autoPublishVerified !== undefined ? { autoPublishVerified } : {}),
  };
}

export function decodeBatchVisualEnqueueResponse(value: unknown): BatchVisualEnqueueResponse {
  const record = plainRecord(value, "Batch visual enqueue response");
  assertAllowedKeys(
    record,
    ["queued", "skipped", "sessionSpend"],
    ["queued", "skipped"],
    "Batch visual enqueue response",
  );
  if (!Array.isArray(record.queued) || record.queued.length > STUDIO_BATCH_VISUAL_MAX_SCENES) {
    throw new Error("Invalid batch visual queued list");
  }
  const queued: BatchVisualQueuedItem[] = record.queued.map((item) => {
    const entry = plainRecord(item, "batch visual queued item");
    assertAllowedKeys(entry, ["sceneKey", "sceneId", "jobId", "version"], ["sceneKey", "sceneId", "jobId", "version"], "batch visual queued item");
    return {
      sceneKey: boundedString(entry.sceneKey, "batch visual queued sceneKey", 256),
      sceneId: entry.sceneId === null ? null : boundedString(entry.sceneId, "batch visual queued sceneId", 256),
      jobId: boundedString(entry.jobId, "batch visual queued jobId", 256),
      version: nonNegativeInt(entry.version, "batch visual queued version"),
    };
  });
  if (!Array.isArray(record.skipped) || record.skipped.length > STUDIO_BATCH_VISUAL_MAX_SCENES) {
    throw new Error("Invalid batch visual skipped list");
  }
  const skipped: BatchVisualSkippedItem[] = record.skipped.map((item) => {
    const entry = plainRecord(item, "batch visual skipped item");
    assertAllowedKeys(entry, ["sceneKey", "code", "message"], ["sceneKey", "code", "message"], "batch visual skipped item");
    return {
      sceneKey: boundedString(entry.sceneKey, "batch visual skipped sceneKey", 256),
      code: boundedString(entry.code, "batch visual skipped code", 128),
      message: boundedString(entry.message, "batch visual skipped message", 500),
    };
  });
  const sessionSpend = record.sessionSpend !== undefined ? decodeStudioSessionSpendSummary(record.sessionSpend) : undefined;
  return {
    queued,
    skipped,
    ...(sessionSpend !== undefined ? { sessionSpend } : {}),
  };
}

export function decodeSparseAudioGenerateRequest(value: unknown): SparseAudioGenerateRequest {
  const record = plainRecord(value, "Sparse audio generate request");
  assertAllowedKeys(
    record,
    ["requestId", "coverage", "momentIds", "geminiDeliveryMode"],
    ["requestId", "coverage"],
    "Sparse audio generate request",
  );
  const requestId = nonEmptyTrimmedString(record.requestId, "sparse audio requestId", 256);
  const coverage = decodeAudioCoverage(record.coverage, "sparse audio coverage");
  let momentIds: string[] | undefined;
  if (record.momentIds !== undefined) {
    momentIds = decodeMomentIdList(record.momentIds, "sparse audio momentIds", {
      minLength: 1,
      maxLength: STUDIO_MEDIA_PLAN_MAX_MOMENTS,
      deduplicate: true,
    });
  }
  if (coverage === "partial" && (!momentIds || momentIds.length < 1)) {
    throw new Error("Partial audio coverage requires at least one momentId");
  }
  const geminiDeliveryMode = record.geminiDeliveryMode !== undefined
    ? decodeGeminiDeliveryMode(record.geminiDeliveryMode, "sparse audio geminiDeliveryMode")
    : undefined;
  return {
    requestId,
    coverage,
    ...(momentIds !== undefined ? { momentIds } : {}),
    ...(geminiDeliveryMode !== undefined ? { geminiDeliveryMode } : {}),
  };
}

export function decodeSparseAudioGenerateResponse(value: unknown): SparseAudioGenerateResponse {
  const record = plainRecord(value, "Sparse audio generate response");
  assertAllowedKeys(
    record,
    ["trackId", "coverage", "queuedClipCount", "totalClipCount", "reusedClipCount", "sessionSpend"],
    ["trackId", "coverage", "queuedClipCount", "totalClipCount", "reusedClipCount"],
    "Sparse audio generate response",
  );
  const sessionSpend = record.sessionSpend !== undefined ? decodeStudioSessionSpendSummary(record.sessionSpend) : undefined;
  return {
    trackId: boundedString(record.trackId, "sparse audio trackId", 256),
    coverage: decodeAudioCoverage(record.coverage, "sparse audio coverage"),
    queuedClipCount: nonNegativeInt(record.queuedClipCount, "sparse audio queuedClipCount"),
    totalClipCount: nonNegativeInt(record.totalClipCount, "sparse audio totalClipCount"),
    reusedClipCount: nonNegativeInt(record.reusedClipCount, "sparse audio reusedClipCount"),
    ...(sessionSpend !== undefined ? { sessionSpend } : {}),
  };
}

function decodeAudioClipTakeDirectionMeta(value: unknown): AudioClipTakeDirectionMeta {
  const record = plainRecord(value, "Audio clip take direction meta");
  assertAllowedKeys(
    record,
    ["style", "vocalCuesApplied", "vocalCuesText", "voiceId", "provider", "serviceTier"],
    [],
    "Audio clip take direction meta",
  );
  const result: AudioClipTakeDirectionMeta = {};
  if (record.style !== undefined) result.style = boundedString(record.style, "take direction style", 1000);
  if (record.vocalCuesApplied !== undefined) {
    if (typeof record.vocalCuesApplied !== "boolean") throw new Error("Invalid take direction vocalCuesApplied");
    result.vocalCuesApplied = record.vocalCuesApplied;
  }
  if (record.vocalCuesText !== undefined) result.vocalCuesText = boundedString(record.vocalCuesText, "take direction vocalCuesText", 20_000);
  if (record.voiceId !== undefined) result.voiceId = boundedString(record.voiceId, "take direction voiceId", 128);
  if (record.provider !== undefined) result.provider = boundedString(record.provider, "take direction provider", 64);
  if (record.serviceTier !== undefined) result.serviceTier = boundedString(record.serviceTier, "take direction serviceTier", 64);
  return result;
}

export function decodeAudioClipTakeItem(value: unknown): AudioClipTakeItem {
  const record = plainRecord(value, "Audio clip take item");
  assertAllowedKeys(
    record,
    [
      "versionId", "clipId", "momentId", "sourceHash", "active", "isOriginal",
      "createdAt", "durationMs", "contentType", "audioUrl", "direction",
      "costMicrousd", "billedMillicredits", "unpriced",
    ],
    [
      "versionId", "clipId", "momentId", "sourceHash", "active", "isOriginal",
      "createdAt", "durationMs", "contentType", "audioUrl", "direction",
      "costMicrousd", "billedMillicredits", "unpriced",
    ],
    "Audio clip take item",
  );
  if (
    typeof record.active !== "boolean"
    || typeof record.isOriginal !== "boolean"
    || typeof record.unpriced !== "boolean"
  ) {
    throw new Error("Invalid audio clip take boolean flags");
  }
  return {
    versionId: boundedString(record.versionId, "take versionId", 256),
    clipId: boundedString(record.clipId, "take clipId", 256),
    momentId: boundedString(record.momentId, "take momentId", 8192),
    sourceHash: boundedString(record.sourceHash, "take sourceHash", 256),
    active: record.active,
    isOriginal: record.isOriginal,
    createdAt: isoTimestamp(record.createdAt, "take createdAt"),
    durationMs: nonNegativeFinite(record.durationMs, "take durationMs"),
    contentType: boundedString(record.contentType, "take contentType", 128),
    audioUrl: boundedString(record.audioUrl, "take audioUrl", 2048),
    direction: record.direction === null ? null : decodeAudioClipTakeDirectionMeta(record.direction),
    costMicrousd: nonNegativeIntOrNull(record.costMicrousd, "take costMicrousd"),
    billedMillicredits: nonNegativeIntOrNull(record.billedMillicredits, "take billedMillicredits"),
    unpriced: record.unpriced,
  };
}

export function decodeAudioClipTakesResponse(value: unknown): AudioClipTakesResponse {
  const record = plainRecord(value, "Audio clip takes response");
  assertAllowedKeys(
    record,
    [
      "momentId", "clipId", "acceptedText", "speakerName", "defaultVoiceId",
      "defaultProvider", "activeVersionId", "activeRetakeJob", "takes",
    ],
    [
      "momentId", "clipId", "acceptedText", "speakerName", "defaultVoiceId",
      "defaultProvider", "activeVersionId", "activeRetakeJob", "takes",
    ],
    "Audio clip takes response",
  );
  if (typeof record.acceptedText !== "string" || record.acceptedText.length > 20_000) {
    throw new Error("Invalid audio clip takes acceptedText");
  }
  let defaultProvider: AudioRetakeProvider | null = null;
  if (record.defaultProvider !== null) {
    if (
      typeof record.defaultProvider !== "string"
      || !(AUDIO_RETAKE_PROVIDERS as readonly string[]).includes(record.defaultProvider)
    ) {
      throw new Error("Invalid audio clip takes defaultProvider");
    }
    defaultProvider = record.defaultProvider as AudioRetakeProvider;
  }
  let activeRetakeJob: { id: string; status: string; createdAt: string } | null = null;
  if (record.activeRetakeJob !== null) {
    const jobRecord = plainRecord(record.activeRetakeJob, "active retake job");
    assertAllowedKeys(jobRecord, ["id", "status", "createdAt"], ["id", "status", "createdAt"], "active retake job");
    activeRetakeJob = {
      id: boundedString(jobRecord.id, "activeRetakeJob id", 256),
      status: boundedString(jobRecord.status, "activeRetakeJob status", 128),
      createdAt: isoTimestamp(jobRecord.createdAt, "activeRetakeJob createdAt"),
    };
  }
  if (!Array.isArray(record.takes) || record.takes.length > STUDIO_AUDIO_TAKES_MAX_ITEMS) {
    throw new Error("Invalid audio clip takes list");
  }
  return {
    momentId: boundedString(record.momentId, "takes momentId", 8192),
    clipId: record.clipId === null ? null : boundedString(record.clipId, "takes clipId", 256),
    acceptedText: record.acceptedText,
    speakerName: boundedString(record.speakerName, "takes speakerName", 300),
    defaultVoiceId: record.defaultVoiceId === null ? null : boundedString(record.defaultVoiceId, "takes defaultVoiceId", 128),
    defaultProvider,
    activeVersionId: record.activeVersionId === null ? null : boundedString(record.activeVersionId, "takes activeVersionId", 256),
    activeRetakeJob,
    takes: record.takes.map(decodeAudioClipTakeItem),
  };
}

export function decodeAudioClipRetakeRequest(value: unknown): AudioClipRetakeRequest {
  const record = plainRecord(value, "Audio clip retake request");
  assertAllowedKeys(
    record,
    ["requestId", "momentIds", "audience", "direction", "provider", "serviceTier", "voiceId", "autoActivate"],
    ["requestId", "momentIds"],
    "Audio clip retake request",
  );
  const requestId = nonEmptyTrimmedString(record.requestId, "audio retake requestId", 256);
  const momentIds = decodeMomentIdList(record.momentIds, "audio retake momentIds", {
    minLength: 1,
    maxLength: STUDIO_AUDIO_RETAKE_MAX_MOMENTS,
    deduplicate: true,
  });
  const audience = record.audience !== undefined ? decodeAudience(record.audience, "audio retake audience") : undefined;
  const direction = record.direction !== undefined ? decodeAudioClipDirection(record.direction) : undefined;
  let provider: AudioRetakeProvider | undefined;
  if (record.provider !== undefined) {
    if (
      typeof record.provider !== "string"
      || !(AUDIO_RETAKE_PROVIDERS as readonly string[]).includes(record.provider)
    ) {
      throw new Error("Invalid audio retake provider");
    }
    provider = record.provider as AudioRetakeProvider;
  }
  let serviceTier: AudioRetakeServiceTier | undefined;
  if (record.serviceTier !== undefined) {
    if (
      typeof record.serviceTier !== "string"
      || !(AUDIO_RETAKE_SERVICE_TIERS as readonly string[]).includes(record.serviceTier)
    ) {
      throw new Error("Invalid audio retake serviceTier");
    }
    serviceTier = record.serviceTier as AudioRetakeServiceTier;
  }
  let voiceId: StockVoiceId | undefined;
  if (record.voiceId !== undefined) {
    if (typeof record.voiceId !== "string") throw new Error("Invalid audio retake voiceId");
    const voice = stockVoiceById(record.voiceId.trim());
    if (!voice) throw new Error(`Unknown audio retake voiceId: ${record.voiceId}`);
    voiceId = voice.id;
  }
  if (voiceId && direction?.voiceId && voiceId !== direction.voiceId) {
    throw new Error("Conflicting voiceId in audio retake request and direction");
  }
  const effectiveVoiceId = voiceId ?? direction?.voiceId;
  if (provider && effectiveVoiceId) {
    const voice = stockVoiceById(effectiveVoiceId)!;
    const expectedVoiceProvider = provider === "gemini" ? "google" : "xai";
    if (voice.provider !== expectedVoiceProvider) {
      throw new Error(`Voice ${effectiveVoiceId} is incompatible with provider ${provider}`);
    }
  }
  let autoActivate: boolean | undefined;
  if (record.autoActivate !== undefined) {
    if (typeof record.autoActivate !== "boolean") throw new Error("Invalid audio retake autoActivate");
    autoActivate = record.autoActivate;
  }
  return {
    requestId,
    momentIds,
    ...(audience !== undefined ? { audience } : {}),
    ...(direction !== undefined ? { direction } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(voiceId !== undefined ? { voiceId } : {}),
    ...(autoActivate !== undefined ? { autoActivate } : {}),
  };
}

export function decodeAudioClipRetakeResponse(value: unknown): AudioClipRetakeResponse {
  const record = plainRecord(value, "Audio clip retake response");
  assertAllowedKeys(
    record,
    ["jobId", "status", "momentIds", "quote", "sessionSpend"],
    ["jobId", "status", "momentIds", "quote"],
    "Audio clip retake response",
  );
  if (
    typeof record.status !== "string"
    || !(AUDIO_RETAKE_JOB_STATUSES as readonly string[]).includes(record.status)
  ) {
    throw new Error("Invalid audio retake job status");
  }
  const sessionSpend = record.sessionSpend !== undefined ? decodeStudioSessionSpendSummary(record.sessionSpend) : undefined;
  return {
    jobId: boundedString(record.jobId, "audio retake jobId", 256),
    status: record.status as AudioRetakeJobStatus,
    momentIds: decodeMomentIdList(record.momentIds, "audio retake response momentIds", {
      minLength: 1,
      maxLength: STUDIO_AUDIO_RETAKE_MAX_MOMENTS,
    }),
    quote: decodeCreditQuote(record.quote),
    ...(sessionSpend !== undefined ? { sessionSpend } : {}),
  };
}

export function decodeAudioClipActivateRequest(value: unknown): AudioClipActivateRequest {
  const record = plainRecord(value, "Audio clip activate request");
  assertAllowedKeys(record, ["versionId", "audience"], ["versionId"], "Audio clip activate request");
  const audience = record.audience !== undefined ? decodeAudience(record.audience, "audio activate audience") : undefined;
  return {
    versionId: nonEmptyTrimmedString(record.versionId, "audio activate versionId", 256),
    ...(audience !== undefined ? { audience } : {}),
  };
}

export function decodeAudioClipActivateResponse(value: unknown): AudioClipActivateResponse {
  const record = plainRecord(value, "Audio clip activate response");
  assertAllowedKeys(
    record,
    ["momentId", "clipId", "activeVersionId", "publicationVersion", "audioUrl", "durationMs", "sessionSpend"],
    ["momentId", "clipId", "activeVersionId", "publicationVersion", "audioUrl", "durationMs"],
    "Audio clip activate response",
  );
  const sessionSpend = record.sessionSpend !== undefined ? decodeStudioSessionSpendSummary(record.sessionSpend) : undefined;
  return {
    momentId: boundedString(record.momentId, "audio activate momentId", 8192),
    clipId: boundedString(record.clipId, "audio activate clipId", 256),
    activeVersionId: boundedString(record.activeVersionId, "audio activate activeVersionId", 256),
    publicationVersion: boundedString(record.publicationVersion, "audio activate publicationVersion", 256),
    audioUrl: boundedString(record.audioUrl, "audio activate audioUrl", 2048),
    durationMs: nonNegativeFinite(record.durationMs, "audio activate durationMs"),
    ...(sessionSpend !== undefined ? { sessionSpend } : {}),
  };
}
