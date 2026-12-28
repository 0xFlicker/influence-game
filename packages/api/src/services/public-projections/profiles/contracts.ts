import type { HouseParticipation } from "@influence/engine/house-participation";
import type { PublicParticipationEntryWithCursor } from "../../house-participation.js";
import type { PublicAgentProfileData } from "../../public-agent-profile.js";
import type { PublicPlayerIdentityRef } from "../../public-player-identity.js";
import type { PublicPlayerProfile } from "../../public-player-profile.js";

export interface PublicAgentProfileSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  agentId: string;
  profile: PublicAgentProfileData;
  recentResultsByGameKind: {
    all: HouseParticipation[];
    influence: HouseParticipation[];
    werewolf: HouseParticipation[];
  };
}

export interface PublicAgentCardEnvelope {
  schemaVersion: 1;
  status: "found";
  profile: {
    name: string;
    avatarUrl: string | null;
    profileHref: string;
    awards: PublicAgentProfileData["awards"];
  };
}

export interface PublicAgentArtworkSourceSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  agentId: string;
  name: string;
  personaKey: string;
  contentRevisionId: string | null;
  portraitUrl: string | null;
  bodyUrl: string | null;
  fullBodyUrl: string | null;
}

export interface PublicPlayerProfileSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  publicId: string;
  profile: PublicPlayerProfile;
  recentResultsByGameKind: {
    all: HouseParticipation[];
    influence: HouseParticipation[];
    werewolf: HouseParticipation[];
  };
}

export interface PublicPlayerHistoryPageData {
  items: HouseParticipation[];
  nextCursor: string | null;
}

export interface PublicPlayerHistorySnapshot {
  schemaVersion: 1;
  generatedAt: string;
  publicId: string;
  identity: PublicPlayerIdentityRef;
  pagesByGameKind: {
    all: PublicPlayerHistoryPageData;
    influence: PublicPlayerHistoryPageData;
    werewolf: PublicPlayerHistoryPageData;
  };
  allEntries?: PublicParticipationEntryWithCursor[];
}

export interface PublicPlayerHandlePointerSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  handle: string;
  publicId: string;
}

export interface ProfileRefreshMutationCounts {
  updatedKeys: string[];
  deletedKeys: string[];
}
