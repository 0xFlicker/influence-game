import type { GameMediaProductionFlags } from "@influence/engine/house-participation";
import { apiFetch } from "./api";

export const HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT = "house:production-upgrade-changed";

export function dispatchHouseProductionUpgradeChanged(detail?: {
  gameId?: string;
  gameSlug?: string;
}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(HOUSE_PRODUCTION_UPGRADE_CHANGED_EVENT, { detail }));
}

export function isMediaUpgradeable(flags?: GameMediaProductionFlags | null): boolean {
  if (!flags) return true;
  if (flags.active) return true;
  return !(flags.visualsReady && flags.audioReady);
}

export interface ProductionUpgradeVisualStatus {
  totalScenes: number;
  readyScenes: number;
  activeScenes: number;
  missingScenes: number;
  failedScenes: number;
  alreadyComplete: boolean;
  inProgress: boolean;
  credits: number;
  estimatedMillicredits: number;
  maxHoldMillicredits: number;
}

export interface ProductionUpgradeAudioStatus {
  totalMoments: number;
  voicedMoments: number;
  unvoicedMoments: number;
  readyClips?: number;
  totalClips?: number;
  activeTrackId: string | null;
  activeTrackStatus: "queued" | "running" | "failed" | "ready" | null;
  alreadyComplete: boolean;
  inProgress: boolean;
  credits: number;
  estimatedMillicredits: number;
  maxHoldMillicredits: number;
}

export interface ProductionUpgradeQuoteResponse {
  gameId: string;
  gameSlug: string;
  gameKind: "influence" | "werewolf";
  gameTitle: string;
  planHash: string;
  visuals: ProductionUpgradeVisualStatus;
  audio: ProductionUpgradeAudioStatus;
  combinedCredits: number;
  alreadyComplete: boolean;
  anyActive: boolean;
  operatorExempt: boolean;
  wallet: {
    totalCredits: number;
    monthlyBalance: number;
    purchasedGrant: number;
    paused: boolean;
  };
}

export interface EnqueueProductionUpgradeInput {
  includeVisuals: boolean;
  includeAudio: boolean;
  planHash: string;
  requestId: string;
}

export interface EnqueueProductionUpgradeResponse {
  ok: true;
  gameId: string;
  gameSlug: string;
  queuedVisualCount: number;
  skippedVisualCount: number;
  queuedAudioClipCount: number;
  audioTrackId: string | null;
  audioError?: {
    code: "insufficient_credits" | "account_paused" | "conflict" | "interrupted";
    message: string;
  };
  wallet: {
    totalCredits: number;
    monthlyBalance: number;
    purchasedGrant: number;
  };
}

export interface UserProductionTaskItem {
  gameId: string;
  gameSlug: string;
  gameKind: "influence" | "werewolf";
  gameTitle: string;
  status: "active" | "ready" | "failed";
  reconciling?: boolean;
  refundedAutomatically?: boolean;
  visuals: {
    total: number;
    ready: number;
    active: number;
    failed: number;
  } | null;
  audio: {
    status: "queued" | "running" | "ready" | "failed";
    readyClips?: number;
    totalClips?: number;
  } | null;
  updatedAt: string;
}

export interface UserProductionTasksResponse {
  tasks: UserProductionTaskItem[];
  activeCount: number;
}

export async function getProductionUpgradeQuote(
  gameIdOrSlug: string,
  signal?: AbortSignal,
): Promise<ProductionUpgradeQuoteResponse> {
  return apiFetch<ProductionUpgradeQuoteResponse>(
    `/api/games/${encodeURIComponent(gameIdOrSlug)}/production-upgrade/quote`,
    { cache: "no-store", signal },
  );
}

export async function enqueueProductionUpgrade(
  gameIdOrSlug: string,
  input: EnqueueProductionUpgradeInput,
): Promise<EnqueueProductionUpgradeResponse> {
  return apiFetch<EnqueueProductionUpgradeResponse>(
    `/api/games/${encodeURIComponent(gameIdOrSlug)}/production-upgrade`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
}

export async function getUserProductionTasks(
  signal?: AbortSignal,
): Promise<UserProductionTasksResponse> {
  return apiFetch<UserProductionTasksResponse>("/api/billing/production-tasks", {
    cache: "no-store",
    signal,
  });
}
