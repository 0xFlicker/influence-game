import {
  validateProductionTags,
  type ProductionAudience,
  type ProductionTags,
} from "./production-moments/index";
import type { RenderJobState, RenderWorkload } from "./render-job";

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
const MAX_REVISION = 2147483647;
const RESERVED_TAG_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_TAG_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const VALID_AUDIENCES: readonly ProductionAudience[] = ["public", "mystery", "omniscient"] as const;
const VALID_WORKLOADS: readonly RenderWorkload[] = ["trailer", "studio-export"] as const;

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
  return value;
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
      "costUsd", "budgetUsd", "failure", "retryable", "cancellable", "createdAt", "updatedAt", "latestPublicationCutoff",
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
  assertAllowedKeys(record, ["tasks", "summary", "stalePins", "nextCursor"], ["tasks", "summary", "stalePins"], "Studio task queue response");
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
  return {
    tasks,
    summary,
    stalePins,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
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
