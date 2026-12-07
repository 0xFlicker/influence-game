import { publicAccountAwards } from "./awards.js";
import { summarizeWerewolfParticipation, type HouseParticipation, type ParticipationFilter, type WerewolfParticipationRecord } from "@influence/engine/house-participation";
import { readHouseParticipation } from "./house-participation.js";
import type { DrizzleDB } from "../db/index.js";
import {
  getPublicPlayerCompetitionFacts,
  type PublicAgentPreview,
  type PublicPlayerCompetitionFacts,
} from "./public-agent-preview.js";
import {
  resolvePublicPlayer,
  type PublicPlayerIdentityRef,
  type ResolvedPublicPlayer,
} from "./public-player-identity.js";
import {
  getCurrentPublicSeasonDashboard,
  type PublicSeasonDashboard,
} from "./season-read-model.js";

export interface PublicPlayerProfile {
  awards: Awaited<ReturnType<typeof publicAccountAwards>>;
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
  agents: Array<PublicAgentPreview & { fullBodyImageUrl: string | null; werewolfRecord: WerewolfParticipationRecord }>;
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

export const PUBLIC_PLAYER_NOT_FOUND = {
  schemaVersion: 1,
  status: "not_found",
} as const satisfies PublicPlayerProfileEnvelope;

export function projectPlayerCurrentSeason(
  publicId: string,
  currentSeasonDashboard: Pick<PublicSeasonDashboard, "season" | "architectStandings" | "honors"> | null,
): PublicPlayerProfile["currentSeason"] {
  if (!currentSeasonDashboard) return null;
  const status = currentSeasonDashboard.season.status;
  if (status !== "active" && status !== "closing" && status !== "final") {
    return null;
  }
  const normalizedPublicId = publicId.toLowerCase();
  const architectStanding = currentSeasonDashboard.architectStandings
    .find((standing) => standing.owner?.publicId?.toLowerCase() === normalizedPublicId) ?? null;

  return {
    season: {
      slug: currentSeasonDashboard.season.slug,
      name: currentSeasonDashboard.season.name,
      status,
    },
    architectStanding: architectStanding
      ? {
          rank: architectStanding.rank,
          totalPointsHundredths: architectStanding.totalPointsHundredths,
          wins: architectStanding.wins,
          contributions: architectStanding.contributions.map((contribution) => ({
            agentName: contribution.agentName,
            sourcePoints: contribution.sourcePoints,
            weightPercent: contribution.weightPercent,
            weightedPointsHundredths: contribution.weightedPointsHundredths,
          })),
        }
      : null,
    honors: {
      agentChampion:
        currentSeasonDashboard.honors?.agentChampion.owner?.publicId?.toLowerCase()
          === normalizedPublicId,
      architectChampion:
        currentSeasonDashboard.honors?.architectChampion.owner?.publicId?.toLowerCase()
          === normalizedPublicId,
    },
  };
}

export function assemblePublicPlayerProfile(input: {
  player: ResolvedPublicPlayer;
  competition: PublicPlayerCompetitionFacts;
  currentSeasonDashboard: PublicSeasonDashboard | null;
  recentResults: HouseParticipation[];
  recentWerewolfResults: HouseParticipation[];
  awards: Awaited<ReturnType<typeof publicAccountAwards>>;
}): PublicPlayerProfile {
  const { player, competition, currentSeasonDashboard, recentResults, recentWerewolfResults, awards } = input;
  const gamesPlayed = player.career.gamesPlayed;

  return {
    awards,
    identity: player.identity,
    currentSeason: projectPlayerCurrentSeason(player.identity.publicId, currentSeasonDashboard),
    career: {
      rating: player.career.rating,
      peakRating: player.career.peakRating,
      gamesPlayed,
      wins: player.career.wins,
      winRate: gamesPlayed > 0 ? player.career.wins / gamesPlayed : 0,
    },
    recentResults,
    werewolfRecord: summarizeWerewolfParticipation(recentWerewolfResults),
    agents: competition.agents.map(agent => ({
      ...agent,
      werewolfRecord: summarizeWerewolfParticipation(recentWerewolfResults.filter(entry => `/agents/${encodeURIComponent(entry.agentProfileId ?? "")}` === agent.profileHref)),
    })),
  };
}

export async function getPublicPlayerProfile(
  db: DrizzleDB,
  identifier: string,
  gameKind: ParticipationFilter = "all",
): Promise<PublicPlayerProfileEnvelope> {
  const player = await resolvePublicPlayer(db, identifier);
  if (!player) return PUBLIC_PLAYER_NOT_FOUND;

  const recentWerewolfRead = readHouseParticipation(db, player.internalUserId, { publicOnly: true, gameKind: "werewolf", limit: 20 });
  const [competition, currentSeasonDashboard, recentResults, recentWerewolfResults, awards] = await Promise.all([
    getPublicPlayerCompetitionFacts(db, player.internalUserId),
    getCurrentPublicSeasonDashboard(db),
    gameKind === "werewolf"
      ? recentWerewolfRead.then((entries) => entries.slice(0, 5))
      : readHouseParticipation(db, player.internalUserId, { publicOnly: true, gameKind, limit: 5 }),
    recentWerewolfRead,
    publicAccountAwards(db, player.internalUserId),
  ]);

  return {
    schemaVersion: 1,
    status: "found",
    profile: assemblePublicPlayerProfile({
      player,
      competition,
      currentSeasonDashboard,
      recentResults,
      recentWerewolfResults,
      awards,
    }),
  };
}
