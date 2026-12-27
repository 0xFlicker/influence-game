import { getConversionSessionId } from "../product-analytics";
import type { LeaderboardEntry, SeasonIdentity } from "./standings";
import { apiFetch } from "./transport";
import type { GameStatus, KernelHealthSummary } from "./watch-state";

export interface FreeQueueStatus {
  acceptingSeasonId?: string | null;
  nextDrawAt?: string;
  queuedCount: number;
  nextGameAt: string; // ISO datetime of the next weekly scheduled start
  userEntry: {
    agentProfileId: string;
    agentName: string;
    joinedAt: string;
  } | null;
  eligibility?: "eligible" | "temporarily-ineligible" | "absent" | null;
  ineligibilityReason?: "moderation" | "active-game" | null;
  promptEligible?: boolean;
  relevantGame?: {
    id: string;
    slug: string;
    status: "waiting" | "in_progress" | "suspended";
  } | null;
  todayGame: {
    id: string;
    slug: string;
    status: GameStatus;
    season?: Pick<SeasonIdentity, "id" | "slug" | "name">;
    kernelHealth?: KernelHealthSummary;
  } | null;
}

interface FreeQueueStatusResponse {
  acceptingSeasonId?: string | null;
  nextDrawAt?: string;
  count?: number;
  queuedCount?: number;
  nextGameTime?: string;
  nextGameAt?: string;
  userEntry?: FreeQueueStatus["userEntry"];
  todayGame?: FreeQueueStatus["todayGame"];
  eligibility?: FreeQueueStatus["eligibility"];
  ineligibilityReason?: FreeQueueStatus["ineligibilityReason"];
  promptEligible?: boolean;
  relevantGame?: FreeQueueStatus["relevantGame"];
}

export interface AdminFreeQueueEntry {
  userId: string;
  ownerLabel: string;
  agentProfileId: string;
  agentName: string;
  joinedAt: string;
  consecutiveMisses: number;
  status: "eligible" | "in-game";
  activeGame: { id: string; slug: string; status: GameStatus } | null;
  lastGame: { id: string; slug: string; status: GameStatus; createdAt: string } | null;
}

export interface AdminFreeQueueStatus {
  eligibleCount: number;
  availableHumanSeats: 12;
  longestWaitSince: string | null;
  waitingGame: { id: string; slug: string; status: "waiting" } | null;
  entries: AdminFreeQueueEntry[];
}

export type FreeQueueDrawResult =
  | {
      drawn: true;
      gameId: string;
      gameSlug: string;
      playersDrawn: number;
      totalPlayers: number;
      supersededGameCount: number;
      rated: boolean;
      seasonId: string | null;
    }
  | {
      drawn: false;
      reason: string;
      gameId?: undefined;
      gameSlug?: undefined;
    }
  | {
      drawn: false;
      reason: string;
      gameId: string;
      gameSlug: string;
    };

export interface FreeQueueStartResult {
  started: true;
  gameId: string;
  gameSlug: string;
  players: number;
}

export async function getFreeQueueStatus(signal?: AbortSignal): Promise<FreeQueueStatus> {
  const status = await apiFetch<FreeQueueStatusResponse>("/api/free-queue", signal ? { signal } : undefined);

  return {
    acceptingSeasonId: status.acceptingSeasonId ?? null,
    nextDrawAt: status.nextDrawAt,
    queuedCount: status.queuedCount ?? status.count ?? 0,
    nextGameAt: status.nextGameAt ?? status.nextGameTime ?? new Date().toISOString(),
    userEntry: status.userEntry ?? null,
    eligibility: status.eligibility ?? null,
    ineligibilityReason: status.ineligibilityReason ?? null,
    promptEligible: status.promptEligible ?? false,
    relevantGame: status.relevantGame ?? null,
    todayGame: status.todayGame ?? null,
  };
}

export async function joinFreeQueue(agentProfileId: string, expectedSeasonId?: string): Promise<void> {
  await apiFetch("/api/free-queue/join", {
    method: "POST",
    body: JSON.stringify({ agentProfileId, expectedSeasonId, posthogSessionId: getConversionSessionId() }),
  });
  if (typeof window !== "undefined" && typeof window.CustomEvent === "function") {
    window.dispatchEvent(new window.CustomEvent("house:enrolled", { detail: { source: "season_queue" } }));
  }
}

export async function leaveFreeQueue(expectedSeasonId?: string): Promise<void> {
  const query = expectedSeasonId ? `?expectedSeasonId=${encodeURIComponent(expectedSeasonId)}` : "";
  await apiFetch(`/api/free-queue/leave${query}`, { method: "DELETE" });
}

export async function getFreeQueueLeaderboard(): Promise<LeaderboardEntry[]> {
  return apiFetch("/api/free-queue/leaderboard");
}

export async function getAdminFreeQueue(): Promise<AdminFreeQueueStatus> {
  return apiFetch("/api/admin/free-queue");
}

export async function drawFreeQueueGame(idempotencyKey: string): Promise<FreeQueueDrawResult> {
  return apiFetch("/api/free-queue/draw", {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
  });
}

export async function startFreeQueueGame(gameId: string): Promise<FreeQueueStartResult> {
  return apiFetch(`/api/free-queue/start?gameId=${encodeURIComponent(gameId)}`, {
    method: "POST",
  });
}

export async function removeAdminFreeQueueEntry(userId: string): Promise<void> {
  await apiFetch(`/api/admin/free-queue/${encodeURIComponent(userId)}`, { method: "DELETE" });
}

export interface PublicQueueSnapshot {
  acceptingSeasonId: string | null;
  count: number;
  nextDrawAt: string;
  nextGameTime: string;
  todayGame: FreeQueueStatus["todayGame"];
}

export function publicQueueToFreeQueueStatus(publicQueue: PublicQueueSnapshot): FreeQueueStatus {
  return {
    acceptingSeasonId: publicQueue.acceptingSeasonId,
    nextDrawAt: publicQueue.nextDrawAt,
    queuedCount: publicQueue.count,
    nextGameAt: publicQueue.nextGameTime,
    userEntry: null,
    eligibility: null,
    ineligibilityReason: null,
    promptEligible: false,
    relevantGame: null,
    todayGame: publicQueue.todayGame,
  };
}
