import type { HOUSE_CAST } from "@influence/engine/house-personas";
import type { HouseCommission, OutcomeRequirement } from "@influence/engine/competitions/result";
import type { CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import type { CharacterHeadPosition, PortraitCrop } from "@influence/engine/character-portrait";
import type { ModelRateCard } from "@influence/engine/model-route-metadata";
import { apiFetch, resolveApiUrl, type ProviderModelInventory } from "./api";
import { readPuzzlerSourceResponse } from "@influence/engine/puzzler/source-read";
import { puzzlerSourcePath } from "./puzzler-replay-paths";

export interface PuzzlerCastMember { id: string; name: string; avatarUrl: string | null; fullBodyReferenceUrl: string | null; headPosition?: CharacterHeadPosition | null; portraitCrop?: PortraitCrop | null }
export interface PuzzlerAsset { id: string; role: "background"; sha256: string; byteLength: number; mimeType: string; width: number; height: number; provenance: {kind: "library"; libraryId: string} | {kind: "generated"; jobId: string; requestDigest: string}; url: string }
export type PuzzlerAudience = { kind: "combined" | "public" | "operator" } | { kind: "seat"; playerId: string };
export interface PuzzlerSource { gameId: string; versionDigest: string; rendererDigest: string; sourceDigest: string; audience: PuzzlerAudience; status: string; seats: PuzzlerCastMember[]; moments: SceneMoment[]; assets?: PuzzlerAsset[] }
export interface PuzzlerVersionRoom {
  id: string;
  mimeType: string;
  width: number;
  height: number;
  provenance: PuzzlerAsset["provenance"];
  url: string;
}
export interface PuzzlerVersionMatchStats {
  total: number;
  running: number;
  interrupted: number;
  completed: number;
}
export interface PuzzlerVersion {
  digest: string;
  competitionId: string;
  slug?: string;
  createdAt?: string;
  title: string;
  version: number;
  status: "candidate" | "qualified" | "rejected";
  checked: boolean;
  checkedOutcome: HouseCommission["outcome"] | null;
  playerCount: number;
  criteriaId: string;
  tiePolicyId: string;
  rooms?: PuzzlerVersionRoom[];
  matchStats?: PuzzlerVersionMatchStats;
}
export const canPlayPuzzlerVersion = (version?: PuzzlerVersion) => version?.status === "qualified" ||
  Boolean(version?.status === "candidate" && version.checked && version.checkedOutcome);
export type HouseCastPersona = (typeof HOUSE_CAST)[number]["personality"];
export type PuzzlerSeatChoice =
  | { model: string; agentProfileId: string }
  | { model: string; housePersona: HouseCastPersona };
export interface PuzzlerCreateInput {
  requestId: string;
  versionDigest: string;
  seed: string;
  commission: HouseCommission;
  seats: PuzzlerSeatChoice[];
  maxProviderCostUsd?: number;
  qualification?: boolean;
  reasoningEffort?: PuzzlerBuildReasoningEffort;
  fallbackModel?: string;
}
export const getPuzzlerLibrary = (signal?: AbortSignal) => apiFetch<{ versions: PuzzlerVersion[] }>("/api/admin/puzzler/library", { signal });
export const getPuzzlerModels = (signal?: AbortSignal) => apiFetch<ProviderModelInventory>("/api/admin/puzzler/models", { signal });
export const createPuzzler = (input: PuzzlerCreateInput) => apiFetch<{ gameId: string }>("/api/admin/puzzler/matches", { method: "POST", body: JSON.stringify(input) });
export const runPuzzler = (id: string) => apiFetch<{ gameId: string; status: string }>(`/api/admin/puzzler/matches/${encodeURIComponent(id)}/run`, { method: "POST", body: JSON.stringify({ policy: "models" }) });
export async function getPuzzlerSource(id: string, audience: "combined" | "public" | "operator", signal?: AbortSignal, revision?: string): Promise<PuzzlerSource> {
  const path = puzzlerSourcePath(id, audience, revision);
  const response = await readPuzzlerSourceResponse(sequence => apiFetch(sequence ? path + "&sequence=" + sequence : path, { signal, cache: "no-store" }, async result => result), signal);
  const source = await response.json() as PuzzlerSource;
  return { ...source, ...(source.assets ? {assets: source.assets.map(asset => ({...asset, url: resolveApiUrl(asset.url)}))} : {}), seats: source.seats.map(seat => ({ ...seat, avatarUrl: seat.avatarUrl ? resolveApiUrl(seat.avatarUrl) : null, fullBodyReferenceUrl: seat.fullBodyReferenceUrl ? resolveApiUrl(seat.fullBodyReferenceUrl) : null, portraitCrop: seat.portraitCrop ? { ...seat.portraitCrop, sourceUrl: resolveApiUrl(seat.portraitCrop.sourceUrl) } : null, headPosition: seat.headPosition ? { ...seat.headPosition, sourceUrl: resolveApiUrl(seat.headPosition.sourceUrl) } : null })) };
}

const libraryPath = "/api/admin/puzzler";
const versionPath = (digest: string) => `${libraryPath}/versions/${encodeURIComponent(digest)}`;
export const revisionsPath = (gameId: string) => `${libraryPath}/matches/${encodeURIComponent(gameId)}/presentation-revisions`;
export const presentationEditsPath = `${libraryPath}/presentation-edits`;
export const presentationEditAttachmentsPath = `${presentationEditsPath}/attachments`;
export function momentSnapshotUrl(gameId: string, params: {
  momentId: string;
  revision?: string;
  audience?: "combined" | "public";
  width?: number;
  height?: number;
}) {
  const query = new URLSearchParams({ momentId: params.momentId });
  if (params.revision) query.set("revision", params.revision);
  if (params.audience) query.set("audience", params.audience);
  if (params.width) query.set("width", String(params.width));
  if (params.height) query.set("height", String(params.height));
  return resolveApiUrl(`${libraryPath}/matches/${encodeURIComponent(gameId)}/moment-snapshot?${query}`);
}
export interface PresentationEdition {
  id: string; label: string; sourceDigest: string | null; published: boolean; everPublished: boolean; buildId?: string;
}
export interface PresentationEditions {
  versionDigest: string; active: string; generation: number; revisions: PresentationEdition[];
}
export interface UploadedPresentationAttachment {
  token: string;
  mimeType: string;
  width: number;
  height: number;
  byteLength: number;
}
export interface PresentationEditAnnotationPayload {
  momentId: string;
  ordinal?: number;
  label?: string;
  note: string;
  markupToken?: string;
}
export interface PresentationEditCreatePayload {
  requestId: string;
  gameId: string;
  versionDigest: string;
  baseRevision: string;
  sourceDigest: string;
  audience?: "combined" | "public";
  generalFeedback?: string;
  annotations?: PresentationEditAnnotationPayload[];
  referenceImages?: Array<{ label: string; token: string }>;
  model?: string;
  reasoning?: PuzzlerBuildReasoningEffort;
  maxWorkspaceMinutes?: number;
  maxBuildCostUsd?: number;
}
export const getPresentationEditions = (gameId: string, signal: AbortSignal) =>
  apiFetch<PresentationEditions>(revisionsPath(gameId), {signal, cache: "no-store"});
export const uploadPresentationAttachment = (blob: Blob, signal?: AbortSignal) =>
  apiFetch<UploadedPresentationAttachment>(presentationEditAttachmentsPath, {
    method: "POST",
    headers: { "Content-Type": blob.type || "image/png" },
    body: blob,
    signal,
  });
export const createPresentationEdit = (payload: PresentationEditCreatePayload) =>
  apiFetch<PuzzlerBuild>(presentationEditsPath, {
    method: "POST",
    body: JSON.stringify(payload),
  });
export const updatePresentation = (gameId: string, action: "publish" | "discard", review: {
  revisionId: string; expectedGeneration: number; expectedVersionDigest: string; sourceDigest: string;
}) => apiFetch<PresentationEditions>(`${revisionsPath(gameId)}/${action}`, {method: "POST", body: JSON.stringify(review)});
export const buildsPath = `${libraryPath}/builds`;
export const buildPath = (id: string) => `${buildsPath}/${encodeURIComponent(id)}`;
export const buildControlsPath = (id: string) => `${buildPath(id)}/controls`;
export const buildActivityPath = (id: string) => `${buildPath(id)}/activity`;
export const buildTracePath = (id: string) => `${buildPath(id)}/trace`;
export const buildStreamPath = (id: string) => `${buildPath(id)}/stream`;
export const checkpointsPath = (id: string) => `${buildPath(id)}/checkpoints`;
export interface BuildCheckpoint {
  key?: string;
  attempt: number;
  kind?: "submission" | "wip";
  createdAt: string;
  files: string[];
  changes: { added: string[]; changed: string[]; removed: string[] };
}
export interface DraftFiles { files: {path: string; content: string}[] }
export const versionBriefPath = (digest: string) => `${versionPath(digest)}/brief`;
export const builderModelsPath = `${libraryPath}/builder-models`;
export const regenerateVersionRoomsPath = (digest: string) => `${versionPath(digest)}/regenerate-rooms`;

export type PuzzlerBuildReasoningEffort = "low" | "medium" | "high";

export interface PuzzlerBuildRoleReasoning {
  planning: PuzzlerBuildReasoningEffort;
  engine: PuzzlerBuildReasoningEffort;
  rendering: PuzzlerBuildReasoningEffort;
  validator: PuzzlerBuildReasoningEffort;
}

export interface PuzzlerBuilderModel {
  catalogId: string;
  modelId: string;
  displayName: string;
  providerProfileId: "openai";
  supportsImageInput: boolean;
  rateCard?: ModelRateCard;
}

export interface PuzzlerBuildRoleModels {
  planning: string;
  engine: string;
  rendering: string;
  validator: string;
}

export type PuzzlerBuildCostPhase =
  | "naming"
  | "planning"
  | "audit"
  | "engine"
  | "engine_critic"
  | "rendering"
  | "visual_critic"
  | "room_backgrounds"
  | "qualification_playtest";

export interface PuzzlerBuildPhaseCostEntry {
  phase: PuzzlerBuildCostPhase;
  model: string;
  calls: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  estimatedCostUsd: number;
  reportedSpendUsd: number | null;
  effectiveCostUsd?: number;
  unpricedCalls: number;
}

export type PuzzlerBuildWorkspaceStatus = "active" | "warm_paused" | "warm_timeout" | "closed" | "expired";

export interface PuzzlerBuildLiveSummary {
  sessionTitle?: string;
  workspaceId?: string;
  workspaceStatus?: PuzzlerBuildWorkspaceStatus;
  workspaceDeadlineAt?: string;
  workspaceExpiresAt?: string;
  maxBuildCostUsdOverride?: number | null;
  pauseRequested?: boolean;
  activeModel?: string;
  activeReasoning?: PuzzlerBuildReasoningEffort;
  liveStep?: string;
  liveLastCommand?: string;
  liveItemCount: number;
  liveSpendUsd: number;
  liveTokens: {
    prompt: number;
    cached: number;
    completion: number;
    reasoning: number;
  };
  lastActivityAt?: string;
  hasActivityLog: boolean;
  hasTrace: boolean;
  hasWipSnapshot: boolean;
  wipSnapshotAt?: string;
  updatedAt: string;
}

export type PuzzlerBuildActivityKind =
  | "stage"
  | "command"
  | "reasoning"
  | "message"
  | "tool"
  | "snapshot"
  | "control"
  | "diagnostic";

export interface PuzzlerBuildActivityImage {
  id: string;
  label: string;
  caption?: string;
  viewport?: "desktop" | "portrait";
  width?: number;
  height?: number;
  url: string;
}

export interface PuzzlerBuildActivityEntry {
  id: string;
  at: string;
  stage: string;
  phase?: string;
  turnId?: string;
  kind: PuzzlerBuildActivityKind;
  status: "in_progress" | "completed" | "failed" | "incomplete" | "info";
  title: string;
  command?: string;
  cwd?: string;
  exitCode?: number | null;
  durationMs?: number | null;
  output?: string;
  text?: string;
  images?: PuzzlerBuildActivityImage[];
}

export interface PuzzlerQueuedSteering {
  steeringNote?: string;
  nextModel?: string;
  nextReasoning?: PuzzlerBuildReasoningEffort;
  autoContinue?: boolean;
  requestedAt?: string;
}

export interface PuzzlerBuildActivityResponse {
  buildId: string;
  updatedAt: string;
  entries: PuzzlerBuildActivityEntry[];
  live?: PuzzlerBuildLiveSummary;
  queuedSteering?: PuzzlerQueuedSteering | null;
}

export interface PuzzlerBuildTraceResponse {
  version: 1;
  updatedAt: string;
  sessionId?: string;
  traces: Array<{ id: string; capturedAt: string; payload: unknown }>;
  receipts: Array<{
    turnId?: string;
    phase: string;
    capturedAt: string;
    model?: string;
    status?: string;
    spendConsumedCents?: number | null;
    usage?: unknown;
  }>;
}

export type PuzzlerBuildControlPayload =
  | { action: "extend_time"; addMinutes: number }
  | { action: "update_budget"; maxBuildCostUsd: number | null }
  | { action: "pause" }
  | {
      action: "steer" | "queue_steer";
      steeringNote: string;
      model?: string;
      reasoning?: PuzzlerBuildReasoningEffort;
    }
  | { action: "clear_queued_steer" }
  | {
      action: "continue";
      addMinutes?: number;
      maxBuildCostUsd?: number | null;
      model?: string;
      reasoning?: PuzzlerBuildReasoningEffort;
      steeringNote?: string;
    }
  | { action: "discard_workspace" };

export const getPuzzlerBuild = (id: string, signal?: AbortSignal) =>
  apiFetch<PuzzlerBuild>(buildPath(id), { signal, cache: "no-store" });

export const applyPuzzlerBuildControl = (id: string, payload: PuzzlerBuildControlPayload) =>
  apiFetch<PuzzlerBuild>(buildControlsPath(id), {
    method: "POST",
    body: JSON.stringify(payload),
  });

export const getPuzzlerBuildActivity = (id: string, signal?: AbortSignal) =>
  apiFetch<PuzzlerBuildActivityResponse>(buildActivityPath(id), { signal, cache: "no-store" });

export const getPuzzlerBuildTrace = (id: string, signal?: AbortSignal) =>
  apiFetch<PuzzlerBuildTraceResponse>(buildTracePath(id), { signal, cache: "no-store" });

export interface PuzzlerRoomAssetSummary {
  id: string;
  label: string;
  purpose: string;
  sha256: string;
  mimeType: string;
  width: number;
  height: number;
  provenance: PuzzlerAsset["provenance"];
}

export interface PuzzlerRoomRegenerationResult {
  versionDigest: string;
  regenerationId: string;
  rooms: PuzzlerRoomAssetSummary[];
  estimatedCostUsd: number;
  unpricedCalls: number;
  failures: string[];
}

export const getPuzzlerBuilderModels = (signal?: AbortSignal) =>
  apiFetch<{ models: PuzzlerBuilderModel[]; defaults: PuzzlerBuildRoleModels | null }>(builderModelsPath, { signal });

export const regeneratePuzzlerVersionRooms = (versionDigest: string, backgroundId?: CompetitionBackgroundId) =>
  apiFetch<PuzzlerRoomRegenerationResult>(regenerateVersionRoomsPath(versionDigest), {
    method: "POST",
    body: JSON.stringify(backgroundId ? { backgroundId } : {}),
  });

export interface PuzzlerBuildSettings {
  brief: string; seatCount: number; outcome: OutcomeRequirement; backgroundId: CompetitionBackgroundId;
}
export interface PuzzlerVersionBrief extends PuzzlerBuildSettings { rules: string[] }
export interface PuzzlerBuildRequest extends PuzzlerBuildSettings {
  requestId: string;
  maxBuildAttempts: number;
  maxBuildCostUsd?: number;
  maxWorkspaceMinutes?: number;
  baseVersionDigest?: string;
  referenceVersionDigest?: string;
  models?: PuzzlerBuildRoleModels;
  reasoning?: PuzzlerBuildRoleReasoning;
}
export interface PuzzlerPresentationEditSummary {
  gameId: string;
  versionDigest: string;
  baseRevision: string;
  sourceDigest: string;
  audience: "combined" | "public";
  generalFeedback?: string;
  annotationCount: number;
  annotations: Array<{
    momentId: string;
    ordinal?: number;
    label?: string;
    note: string;
    hasMarkupImage: boolean;
  }>;
  referenceImageCount: number;
  revisionId?: string;
  revisions?: Array<{ revisionId: string; createdAt: string }>;
}

export interface PuzzlerBuild extends Omit<PuzzlerBuildRequest, "requestId"> {
  id: string; createdAt: string;
  kind?: "game" | "presentation_edit";
  stage: "designing" | "specifying_tests" | "authoring" | "compiling" | "checking" | "review_ready" | "needs_revision" | "interrupted" | "failed" | "cancelled";
  authoringPhase?: "engine" | "engine_critic" | "rendering" | "visual_critic";
  versionDigest?: string;
  sessionTitle?: string;
  title?: string;
  presentationEdit?: PuzzlerPresentationEditSummary;
  rules?: string[]; diagnostic?: string;
  checks?: {id: string; rules: string[]; steps: string[]}[];
  resume?: {buildId: string; attempt: number; kind?: "submission" | "wip"; feedback?: string};
  changes?: {
    rules: { before?: string; after?: string }[];
    checks: { added: string[]; changed: string[]; removed: string[] };
  };
  attempt: number; estimatedCostUsd: number; unpricedAttempts: number;
  costBreakdown?: PuzzlerBuildPhaseCostEntry[];
  rooms?: PuzzlerRoomAssetSummary[];
  live?: PuzzlerBuildLiveSummary;
}
export interface PuzzlerBuildList {
  builds: PuzzlerBuild[];
  available: boolean;
  model: string;
  eligibleModels?: PuzzlerBuilderModel[];
  defaultModels?: PuzzlerBuildRoleModels;
  defaultReasoning?: PuzzlerBuildRoleReasoning;
  defaultWorkspaceMinutes?: number;
  unreadable?: number;
}
export interface PuzzlerPackageJob {
  id: string; kind: "install" | "qualify"; stage: "queued" | "running" | "ready" | "failed";
  sourceDigest: string; versionDigest: string | null; gameId: string | null; error: string | null;
}
const MiB = 1024 * 1024;
export const MAX_PUZZLER_PACKAGE_BYTES = 32 * MiB;
export async function importPuzzlerPackage(file: File, signal?: AbortSignal) {
  if (file.size > MAX_PUZZLER_PACKAGE_BYTES) throw new Error("Choose a plugin ZIP up to 32 MiB.");
  const path = `${libraryPath}/packages`;
  // Larger binaries would exceed Lambda's request envelope after base64 encoding.
  if (file.size <= 4 * MiB) return apiFetch<PuzzlerPackageJob>(`${path}/import`, {
    method: "POST", headers: { "Content-Type": "application/zip" }, body: file, signal,
  });
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
  const body = JSON.stringify({byteLength: file.size, sha256});
  signal?.throwIfAborted();
  const upload = await apiFetch<{uploadUrl: string; headers: Record<string, string>}>(`${path}/upload`, {
    method: "POST", body, signal,
  });
  signal?.throwIfAborted();
  // Only the two House calls carry account credentials. Never report the signed URL.
  const result = await fetch(upload.uploadUrl, {
    method: "PUT", body: file, headers: upload.headers, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal,
  }).catch(() => { throw new Error("Plugin upload interrupted. Select the ZIP again to retry."); });
  if (!result.ok) throw new Error("Plugin upload failed. Select the ZIP again to retry.");
  signal?.throwIfAborted();
  return apiFetch<PuzzlerPackageJob>(`${path}/import-staged`, {method: "POST", body, signal});
}
export async function getPuzzlerPackageJobs(signal?: AbortSignal, tracked?: string) {
  const { jobs } = await apiFetch<{ jobs: PuzzlerPackageJob[] }>(`${libraryPath}/package-jobs`, { signal });
  if (!tracked) return { jobs };
  // A retry keeps its original job ID and can fall outside the latest 50.
  const active = jobs.find(job => job.id === tracked) ??
    await apiFetch<PuzzlerPackageJob>(`${libraryPath}/package-jobs/${encodeURIComponent(tracked)}`, { signal });
  return { jobs: [active, ...jobs.filter(job => job.id !== tracked)] };
}
export const qualifyPuzzlerPackage = (version: string) =>
  apiFetch<PuzzlerPackageJob>(`${versionPath(version)}/qualify`, { method: "POST" });
export const releasePuzzlerPackage = (version: string, gameId: string) =>
  apiFetch<unknown>(`${versionPath(version)}/release`, { method: "POST", body: JSON.stringify({ gameId }) });
export type PuzzlerPackageDownload =
  | { kind: "url"; downloadUrl: string; filename: string; byteLength: number; expiresInSeconds: number }
  | { kind: "blob"; blob: Blob };
export const downloadPuzzlerPackage = (version: string) =>
  apiFetch<PuzzlerPackageDownload>(
    `${versionPath(version)}/export`,
    { headers: { Accept: "application/json, application/zip" } },
    async (response) => {
      const contentType = response.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType === "application/json") {
        const data = await response.json() as {
          downloadUrl: string;
          filename: string;
          byteLength: number;
          expiresInSeconds: number;
        };
        return { kind: "url", ...data };
      }
      return { kind: "blob", blob: await response.blob() };
    },
  );
export interface PuzzlerDiagnosticError {
  name?: string;
  message?: string;
  stack?: string;
  code?: string;
  status?: number;
  privateDiagnostics?: unknown;
  providerAttempt?: unknown;
  cause?: PuzzlerDiagnosticError;
}
export interface PuzzlerFailureDiagnostic {
  id: string;
  createdAt: string;
  ownerEpoch: string;
  sourceHead: number;
  reason: string | null;
  context: { stage?: string; slot?: string; actorId?: string } | null;
  error: PuzzlerDiagnosticError | null;
  evidenceUnavailable: boolean;
  evidenceError?: string;
}
export interface PuzzlerRunOwnerDiagnostic {
  ownerEpoch: string;
  status: string;
  processId: string | null;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string | null;
  closedAt: string | null;
  lastPersistedEventSequence: number;
  failureReason: string | null;
}
export interface PuzzlerProviderAttemptDiagnostic {
  id: string;
  logicalCallId: string;
  actorId: string | null;
  actorName: string;
  action: string;
  slot: string | null;
  subcallOrdinal: number | null;
  attemptOrdinal: number;
  status: string;
  catalogId: string | null;
  providerProfileId: string;
  modelName: string;
  transport: string;
  outcomeKind: string | null;
  outcomeMessage: string | null;
  disposition: string | null;
  retryable: boolean | null;
  latencyMs: number | null;
  providerRequestId: string | null;
  startedAt: string;
  completedAt: string | null;
  indeterminateAt: string | null;
  indeterminateReason: string | null;
}
export interface PuzzlerProviderRetryDiagnostic {
  logicalCallId: string;
  attempt: number;
  readyAt: string;
  code: string;
  pending: boolean;
}
export interface PuzzlerMatchDiagnostics {
  gameId: string;
  slug: string;
  versionDigest: string;
  status: "ready" | "running" | "interrupted" | "completed";
  gameStatus: string;
  head: number;
  failure: string | null;
  purpose: "play" | "qualification" | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  executionDeadlineMs: number | null;
  maxProviderCostUsd: number | null;
  reasoningEffort?: PuzzlerBuildReasoningEffort | null;
  fallbackModel?: string | null;
  providerRetry?: PuzzlerProviderRetryDiagnostic | null;
  admissionError: string | null;
  seats: Array<{ id: string; name: string; model: string; fallbackModels?: string[]; providerProfileId: string | null }>;
  cost: {
    actualCostUsd: number;
    estimatedCostUsd: number;
    callCount: number;
    failedCallCount: number;
    unpricedCallCount: number;
  };
  failures: PuzzlerFailureDiagnostic[];
  runOwners: PuzzlerRunOwnerDiagnostic[];
  providerAttempts: PuzzlerProviderAttemptDiagnostic[];
  turns: Array<{ slot: string; baseHead: number; status: string }>;
}
export const getPuzzlerMatchDiagnostics = (id: string, signal?: AbortSignal) =>
  apiFetch<PuzzlerMatchDiagnostics>(`${libraryPath}/matches/${encodeURIComponent(id)}/diagnostics`, { signal, cache: "no-store" });
export interface PuzzlerRecordingSummary {
  gameId: string;
  name: string;
  status: "ready" | "running" | "interrupted" | "completed";
  head?: number;
  failure: string | null;
  failureCount?: number;
  createdAt: string;
  canRelease: boolean;
}
export const getPuzzlerRecordings = (version: string, signal?: AbortSignal) =>
  apiFetch<{ matches: PuzzlerRecordingSummary[] }>(`${versionPath(version)}/recordings`, { signal });
