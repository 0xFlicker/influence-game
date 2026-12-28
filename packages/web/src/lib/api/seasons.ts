import type { GameProviderManifest } from "@influence/engine/model-catalog";
import type { ChampionshipView } from "../championship";
import { resolveApiUrl } from "./base";
import type { PublicQueueSnapshot } from "./free-queue";
import type { PublicPlayerIdentityRef } from "./profiles";
import type { AgentSeasonStanding, ArchitectSeasonStanding, SeasonIdentity } from "./standings";
import { anonymousApiFetch, apiFetch } from "./transport";
import type { GameStatus } from "./watch-state";

export interface SeasonEnrollment {
  agentsEntered: number;
  seatsPerDraw: number;
  nextDrawAt: string;
}

export interface SeasonOpeningQueue {
  eligibleAgents: number;
  agents: Array<{
    id: string;
    name: string;
    architectName: string;
    fullBodyImageUrl: string | null;
    avatarUrl: string | null;
  }>;
}

export interface SeasonDashboard {
  championships?: Array<{ slug: string; name: string; status: string }>;
  schemaVersion: 1 | 2;
  season: SeasonIdentity;
  enrollment: (SeasonEnrollment & { openingQueue?: SeasonOpeningQueue }) | null;
  agentStandings: AgentSeasonStanding[];
  architectStandings: ArchitectSeasonStanding[];
  honors: null | {
    agentChampion: {
      agentId: string;
      agentName: string;
      owner?: PublicPlayerIdentityRef | null;
      ownerName: string | null;
      points: number;
    };
    architectChampion: {
      owner?: PublicPlayerIdentityRef | null;
      ownerName: string | null;
      pointsHundredths: number;
      contributions: Array<Record<string, unknown>>;
    };
  };
}

export interface CompetitionReceipt {
  gameId: string;
  gameSlug: string | null;
  agentId: string;
  agentName: string;
  owner?: PublicPlayerIdentityRef | null;
  ownerName: string | null;
  lobbySize: number;
  placement: number | null;
  basePoints: number;
  fieldBonus: number;
  totalPoints: number;
  eligibilityStatus: "eligible" | "ineligible";
  eligibilityReason: string | null;
  accountRatingDelta: number | null;
  earnedAt: string;
}

export interface GameCompetitionReceipt extends CompetitionReceipt {
  seasonTotalPoints: number;
}

export interface OwnedCompetitionReceipt extends Omit<CompetitionReceipt, "owner"> {
  ownerId: string;
  revisionId: string;
}

export interface AgentSeasonAnalysis {
  schemaVersion: 1;
  season: SeasonIdentity;
  agent: { id: string; name: string };
  summary: {
    totalPoints: number;
    gamesPlayed: number;
    wins: number;
    averagePlacement: number | null;
    placementDistribution: Record<string, number>;
  };
  revisions: Array<{
    revisionId: string;
    ordinal: number;
    gamesPlayed: number;
    wins: number;
    totalPoints: number;
    averagePlacement: number | null;
  }>;
  receipts: OwnedCompetitionReceipt[];
}

export interface ProducerSeasonDiagnostics {
  schemaVersion: 1;
  seasonId: string;
  season: {
    status: SeasonIdentity["status"];
  };
  enrollment: (SeasonEnrollment & { eligibleAgents?: number }) | null;
  readiness: {
    assignedGames: number;
    nonTerminalGames: number;
    unsettledOwnedSeats: number;
    canFinalize: boolean;
  };
  ratings: Array<{
    agentProfileId: string;
    effectiveRevisionId: string;
    mu: number;
    sigma: number;
    gamesPlayed: number;
    ratingPolicyVersion: string;
  }>;
  ratingEvents: Array<{
    id: string;
    eventType: "initialization" | "revision_recalibration" | "game_result";
    agentProfileId: string;
    agentRevisionId: string;
    beforeMu: number | null;
    beforeSigma: number | null;
    afterMu: number;
    afterSigma: number;
    ratingPolicyVersion: string;
    revisionPolicyVersion: string | null;
    evidence: Record<string, unknown>;
    createdAt: string;
  }>;
  ratingSnapshots: Array<{
    id: string;
    gameId: string;
    agentProfileId: string;
    agentRevisionId: string;
    mu: number;
    sigma: number;
    ratingPolicyVersion: string;
    capturedAt: string;
  }>;
  receiptEvidence: Array<{
    receiptId: string;
    ratingPolicyVersion: string;
    pregameRating: Record<string, unknown>;
    postgameRating: Record<string, unknown> | null;
    opponentRatings: Array<Record<string, unknown>>;
    fieldStrengthEvidence: Record<string, unknown>;
  }>;
  revisions: Array<{
    id: string;
    agentProfileId: string;
    ordinal: number;
    magnitude: "initial" | "small" | "material" | "execution";
    fingerprint: string;
    behaviorSnapshot: Record<string, unknown>;
    effectiveRuntimeSnapshot: Record<string, unknown>;
    createdAt: string;
  }>;
}

export interface PublicSeasonGameSummary {
  id: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  status: GameStatus;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface PublicSeasonBundle {
  schemaVersion: 2;
  generatedAt: string;
  seasons: SeasonIdentity[];
  selectedSlug: string | null;
  dashboard: SeasonDashboard | null;
  games: PublicSeasonGameSummary[];
  championships: ChampionshipView[];
  publicQueue: PublicQueueSnapshot;
}

export async function listPublicSeasonsSnapshot(signal?: AbortSignal): Promise<SeasonIdentity[]> {
  const response = await anonymousApiFetch<{ schemaVersion: 1; seasons: SeasonIdentity[] }>("/api/seasons", {
    signal,
  });
  return response.seasons;
}

export async function getPublicSeasonBundle(
  seasonSlug?: string | null,
  signal?: AbortSignal,
): Promise<PublicSeasonBundle> {
  const query = seasonSlug ? `?season=${encodeURIComponent(seasonSlug)}` : "";
  return anonymousApiFetch<PublicSeasonBundle>(`/api/seasons/bundle${query}`, { signal });
}

export async function listSeasons(signal?: AbortSignal): Promise<SeasonIdentity[]> {
  const response = await apiFetch<{ schemaVersion: 1; seasons: SeasonIdentity[] }>("/api/seasons", { signal });
  return response.seasons;
}

export async function getSeasonDashboard(idOrSlug: string, signal?: AbortSignal): Promise<SeasonDashboard> {
  return apiFetch(`/api/seasons/${encodeURIComponent(idOrSlug)}`, signal ? { signal } : undefined);
}

export async function getAgentSeasonAnalysis(
  seasonIdOrSlug: string,
  agentId: string,
): Promise<AgentSeasonAnalysis> {
  return apiFetch(`/api/seasons/${encodeURIComponent(seasonIdOrSlug)}/agents/${encodeURIComponent(agentId)}`);
}

export function agentSeasonExportUrl(seasonIdOrSlug: string, format: "json" | "csv", agentId?: string): string {
  const query = new URLSearchParams({ format });
  if (agentId) query.set("agentId", agentId);
  return resolveApiUrl(`/api/seasons/${encodeURIComponent(seasonIdOrSlug)}/export?${query}`);
}

export async function getProducerSeasonDiagnostics(idOrSlug: string): Promise<ProducerSeasonDiagnostics> {
  return apiFetch(`/api/admin/seasons/${encodeURIComponent(idOrSlug)}/diagnostics`);
}

export async function getAdminSeasonModelManifest(seasonId: string): Promise<GameProviderManifest | null> {
  const response = await apiFetch<{ schemaVersion: 1; modelManifest: GameProviderManifest | null }>(
    `/api/admin/seasons/${encodeURIComponent(seasonId)}/model-manifest`,
  );
  return response.modelManifest;
}

export async function updateAdminSeasonModelManifest(
  seasonId: string,
  modelManifest: GameProviderManifest | null,
): Promise<GameProviderManifest | null> {
  const response = await apiFetch<{ schemaVersion: 1; modelManifest: GameProviderManifest | null }>(
    `/api/admin/seasons/${encodeURIComponent(seasonId)}/model-manifest`,
    { method: "PUT", body: JSON.stringify({ modelManifest }) },
  );
  return response.modelManifest;
}

export async function createAdminSeason(input: {
  slug: string;
  name: string;
  admissionStartsAt?: string | null;
  admissionClosesAt?: string | null;
}): Promise<SeasonIdentity> {
  const response = await apiFetch<{ schemaVersion: 1; season: SeasonIdentity }>("/api/admin/seasons", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return response.season;
}

export async function closeAdminSeason(id: string): Promise<SeasonIdentity> {
  const response = await apiFetch<{ schemaVersion: 1; season: SeasonIdentity }>(
    `/api/admin/seasons/${encodeURIComponent(id)}/close`,
    {
      method: "POST",
    },
  );
  return response.season;
}

export async function reconcileAdminSeasonAwards(id: string): Promise<void> {
  await apiFetch(`/api/admin/seasons/${encodeURIComponent(id)}/awards/reconcile`, { method: "POST" });
}

export async function finalizeAdminSeason(id: string): Promise<void> {
  await apiFetch(`/api/admin/seasons/${encodeURIComponent(id)}/finalize`, { method: "POST" });
}
