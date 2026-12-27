import type { HouseParticipation, WerewolfParticipationRecord } from "@influence/engine/house-participation";
import type { PublicAward } from "../championship";
import type { AuthenticatedPublicIdentity } from "./session-types";
import { apiFetch } from "./transport";

export type PersonaKey =
  | "honest"
  | "strategic"
  | "deceptive"
  | "paranoid"
  | "social"
  | "aggressive"
  | "loyalist"
  | "observer"
  | "diplomat"
  | "wildcard"
  | "contrarian"
  | "provocateur"
  | "martyr";

export interface PublicPlayerIdentityRef {
  publicId: string;
  handle: string | null;
  displayName: string;
}

export interface PublicAgentPreview {
  profileHref?: string;
  awards?: PublicAward[];
  name: string;
  avatarUrl: string | null;
  role: null | {
    key: PersonaKey;
    label: string;
  };
  competition: {
    gamesPlayed: number;
    wins: number;
    winRate: number;
  };
}

export interface PublicAgentImpressionQuote {
  id: string;
  opponentName: string;
  opponentAvatarUrl: string | null;
  opponentProfileHref: string | null;
  gameSlug: string;
  gameTitle: string | null;
  gameKind: "influence" | "werewolf";
  stance: "helped" | "hindered";
  quote: string;
  createdAt: string;
}

export interface PublicAgentProfile extends PublicAgentPreview {
  profileHref: string;
  fullBodyImageUrl: string | null;
  owner: PublicPlayerIdentityRef | null;
  werewolfRecord: WerewolfParticipationRecord;
  awards: PublicAward[];
  recentResults: HouseParticipation[];
  publicImpressions?: PublicAgentImpressionQuote[];
}

export interface PublicRosterAgent extends PublicAgentPreview {
  fullBodyImageUrl: string | null;
  werewolfRecord: WerewolfParticipationRecord;
}
export type PublicAgentProfileEnvelope =
  | { schemaVersion: 1; status: "found"; profile: PublicAgentProfile }
  | { schemaVersion: 1; status: "not_found" };

export interface PublicReplayAgentPreview extends PublicAgentPreview {
  owner?: PublicPlayerIdentityRef | null;
}

export interface PublicPlayerProfile {
  awards?: PublicAward[];
  identity: PublicPlayerIdentityRef;
  currentSeason: null | {
    season: {
      slug: string;
      name: string;
      status: "active" | "closing" | "final";
    };
    architectStanding: null | {
      rank: number;
      totalPointsHundredths: number;
      wins: number;
      contributions: Array<{
        agentName: string;
        sourcePoints: number;
        weightPercent: 100 | 50 | 25;
        weightedPointsHundredths: number;
      }>;
    };
    honors: {
      agentChampion: boolean;
      architectChampion: boolean;
    };
  };
  career: {
    rating: number;
    peakRating: number;
    gamesPlayed: number;
    wins: number;
    winRate: number;
  };
  recentResults: HouseParticipation[];
  werewolfRecord: WerewolfParticipationRecord;
  agents: PublicRosterAgent[];
}

export interface PublicPlayerHistoryPage {
  identity: PublicPlayerIdentityRef;
  items: HouseParticipation[];
  nextCursor: string | null;
}

export type PublicPlayerProfileEnvelope =
  | {
      schemaVersion: 1;
      status: "found";
      profile: PublicPlayerProfile;
    }
  | {
      schemaVersion: 1;
      status: "not_found";
    };

export type PlayerGameResult = HouseParticipation;

export async function getPlayerGames(): Promise<PlayerGameResult[]> {
  return apiFetch("/api/player/games");
}

export async function getPlayerGamesPage(
  cursor?: string,
  limit = 20,
  game: "all" | "influence" | "werewolf" = "all",
): Promise<{ items: PlayerGameResult[]; nextCursor: string | null }> {
  const params = new URLSearchParams({ limit: String(limit), game });
  if (cursor) params.set("cursor", cursor);
  return apiFetch(`/api/player/games-page?${params}`);
}

export interface PlayerProfile extends AuthenticatedPublicIdentity {
  awards?: PublicAward[];
  id: string;
  walletAddress: string | null;
  rating: number;
  gamesPlayed: number;
  gamesWon: number;
  peakRating: number;
  lastGameAt: string | null;
  createdAt: string;
}

export async function getProfile(): Promise<PlayerProfile> {
  return apiFetch("/api/profile");
}

export async function deleteMyAccount(): Promise<{
  status: "deleted";
  deletedAt: string;
  providerCleanup: "pending";
}> {
  return apiFetch("/api/account", { method: "DELETE", body: JSON.stringify({ confirmation: "DELETE" }) });
}

export async function updateProfile(displayName: string, handle: string): Promise<PlayerProfile> {
  return apiFetch("/api/profile", {
    method: "PATCH",
    body: JSON.stringify({ displayName, handle }),
  });
}

export async function suggestProfileHandle(displayName: string): Promise<string> {
  const result = await apiFetch<{ suggestion: string }>(
    `/api/profile/handle-suggestion?displayName=${encodeURIComponent(displayName)}`,
  );
  return result.suggestion;
}
