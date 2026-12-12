import type { HouseCommission, OutcomeRequirement } from "@influence/engine/competitions/result";
import type { CompetitionBackgroundId } from "@influence/engine/competitions/backgrounds";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import type { CharacterHeadPosition, PortraitCrop } from "@influence/engine/character-portrait";
import { apiFetch, resolveApiUrl, type ProviderModelInventory } from "./api";
import { readPuzzlerSourceResponse } from "@influence/engine/puzzler/source-read";
import { puzzlerSourcePath } from "./puzzler-replay-paths";

export interface PuzzlerCastMember { id: string; name: string; avatarUrl: string | null; fullBodyReferenceUrl: string | null; headPosition?: CharacterHeadPosition | null; portraitCrop?: PortraitCrop | null }
export interface PuzzlerAsset { id: string; role: "background"; sha256: string; byteLength: number; mimeType: string; width: number; height: number; provenance: {kind: "library"; libraryId: string} | {kind: "generated"; jobId: string; requestDigest: string}; url: string }
export type PuzzlerAudience = { kind: "combined" | "public" | "operator" } | { kind: "seat"; playerId: string };
export interface PuzzlerSource { gameId: string; versionDigest: string; rendererDigest: string; sourceDigest: string; audience: PuzzlerAudience; status: string; seats: PuzzlerCastMember[]; moments: SceneMoment[]; assets?: PuzzlerAsset[] }
export interface PuzzlerVersion { digest: string; competitionId: string; title: string; version: number; status: "candidate" | "qualified" | "rejected"; checked: boolean; checkedOutcome: HouseCommission["outcome"] | null; playerCount: number; criteriaId: string; tiePolicyId: string }
export const canPlayPuzzlerVersion = (version?: PuzzlerVersion) => version?.status === "qualified" ||
  Boolean(version?.status === "candidate" && version.checked && version.checkedOutcome);
export interface PuzzlerCreateInput { requestId: string; versionDigest: string; seed: string; commission: HouseCommission; seats: { id: string; name: string; model: string; agentProfileId: string }[]; maxProviderCostUsd?: number; qualification?: boolean }
export const getPuzzlerLibrary = (signal?: AbortSignal) => apiFetch<{ versions: PuzzlerVersion[] }>("/api/admin/puzzler/library", { signal });
export const getPuzzlerModels = (signal?: AbortSignal) => apiFetch<ProviderModelInventory>("/api/admin/puzzler/models", { signal });
export const createPuzzler = (input: PuzzlerCreateInput) => apiFetch<{ gameId: string }>("/api/admin/puzzler/matches", { method: "POST", body: JSON.stringify(input) });
export const runPuzzler = (id: string) => apiFetch<{ gameId: string; status: string }>(`/api/admin/puzzler/matches/${encodeURIComponent(id)}/run`, { method: "POST", body: JSON.stringify({ policy: "models" }) });
export async function getPuzzlerSource(id: string, audience: "combined" | "public" | "operator", signal?: AbortSignal): Promise<PuzzlerSource> {
  const path = puzzlerSourcePath(id, audience);
  const response = await readPuzzlerSourceResponse(() => apiFetch(path, { signal, cache: "no-store" }, async result => result), signal);
  const source = await response.json() as PuzzlerSource;
  return { ...source, ...(source.assets ? {assets: source.assets.map(asset => ({...asset, url: resolveApiUrl(asset.url)}))} : {}), seats: source.seats.map(seat => ({ ...seat, avatarUrl: seat.avatarUrl ? resolveApiUrl(seat.avatarUrl) : null, fullBodyReferenceUrl: seat.fullBodyReferenceUrl ? resolveApiUrl(seat.fullBodyReferenceUrl) : null, portraitCrop: seat.portraitCrop ? { ...seat.portraitCrop, sourceUrl: resolveApiUrl(seat.portraitCrop.sourceUrl) } : null, headPosition: seat.headPosition ? { ...seat.headPosition, sourceUrl: resolveApiUrl(seat.headPosition.sourceUrl) } : null })) };
}

const libraryPath = "/api/admin/puzzler";
const versionPath = (digest: string) => `${libraryPath}/versions/${encodeURIComponent(digest)}`;
export const buildsPath = `${libraryPath}/builds`;
export const buildPath = (id: string) => `${buildsPath}/${encodeURIComponent(id)}`;
export const versionBriefPath = (digest: string) => `${versionPath(digest)}/brief`;
export interface PuzzlerBuildSettings {
  brief: string; seatCount: number; outcome: OutcomeRequirement; backgroundId: CompetitionBackgroundId;
}
export interface PuzzlerVersionBrief extends PuzzlerBuildSettings { rules: string[] }
export interface PuzzlerBuildRequest extends PuzzlerBuildSettings {
  requestId: string; maxBuildAttempts: number; maxBuildCostUsd?: number; baseVersionDigest?: string;
}
export interface PuzzlerBuild extends Omit<PuzzlerBuildRequest, "requestId"> {
  id: string; createdAt: string;
  stage: "designing" | "specifying_tests" | "authoring" | "compiling" | "checking" | "review_ready" | "needs_revision" | "failed" | "cancelled";
  versionDigest?: string; title?: string; rules?: string[]; diagnostic?: string;
  changes?: {
    rules: { before?: string; after?: string }[];
    checks: { added: string[]; changed: string[]; removed: string[] };
  };
  attempt: number; estimatedCostUsd: number; unpricedAttempts: number;
}
export interface PuzzlerBuildList { builds: PuzzlerBuild[]; available: boolean; model: string; unreadable?: number }
export interface PuzzlerPackageJob {
  id: string; kind: "install" | "qualify"; stage: "queued" | "running" | "ready" | "failed";
  sourceDigest: string; versionDigest: string | null; gameId: string | null; error: string | null;
}
export const importPuzzlerPackage = (file: File) =>
  apiFetch<PuzzlerPackageJob>(`${libraryPath}/packages/import`, { method: "POST", headers: { "Content-Type": "application/zip" }, body: file });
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
export const downloadPuzzlerPackage = (version: string) =>
  apiFetch<Blob>(`${versionPath(version)}/export`, {}, response => response.blob());
export const getPuzzlerRecordings = (version: string, signal?: AbortSignal) =>
  apiFetch<{ matches: { gameId: string; name: string; status: "ready" | "running" | "interrupted" | "completed"; failure: string | null; createdAt: string; canRelease: boolean }[] }>(`${versionPath(version)}/recordings`, { signal });
