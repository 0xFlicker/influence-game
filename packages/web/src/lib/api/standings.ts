import type { PublicPlayerIdentityRef } from "./profiles";
import { apiFetch } from "./transport";

export interface SeasonIdentity {
  id: string;
  slug: string;
  name: string;
  status: "active" | "closing" | "final";
  ratedPool: "free";
  admissionStartsAt: string | null;
  admissionClosesAt: string | null;
  finalizedAt: string | null;
}

export interface AgentSeasonStanding {
  rank: number;
  agentId: string;
  agentName: string;
  owner?: PublicPlayerIdentityRef | null;
  ownerName: string | null;
  totalPoints: number;
  gamesPlayed: number;
  wins: number;
  runnerUpFinishes: number;
  averageNormalizedPlacement: number;
}

export interface ArchitectSeasonStanding {
  rank: number;
  owner?: PublicPlayerIdentityRef | null;
  ownerName: string | null;
  totalPointsHundredths: number;
  wins: number;
  contributions: Array<{
    agentId: string;
    agentName: string;
    sourcePoints: number;
    weightPercent: 100 | 50 | 25;
    weightedPointsHundredths: number;
  }>;
}

export interface LeaderboardEntry {
  rank: number;
  player?: PublicPlayerIdentityRef | null;
  displayName: string;
  rating: number;
  gamesPlayed: number;
  gamesWon: number;
  winRate: number;
  peakRating: number;
}

export type FreeTrackLeaderboardEntry = LeaderboardEntry;

export async function getLeaderboard(): Promise<LeaderboardEntry[]> {
  return apiFetch("/api/leaderboard");
}
