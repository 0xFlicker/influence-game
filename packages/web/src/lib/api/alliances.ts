import type { AllianceHuddleFactAtom as EngineAllianceHuddleFactAtom } from "@influence/engine";
import { gamePathSegment } from "../game-links";
import { apiFetch } from "./transport";
import type { GameStatus, PhaseKey } from "./watch-state";

export interface PublicAlliancePlayerRead {
  id: string;
  name: string;
  agentProfileId?: string;
}

export interface PublicAllianceTermsRead {
  name: string;
  memberIds: string[];
  memberNames: string[];
  purpose: string;
  timebox: string | null;
}

export interface PublicAllianceProposalRead {
  lineageId: string;
  allianceId: string;
  name: string;
  status: string;
  proposedRound: number;
  proposedPhase?: PhaseKey | null;
  resolvedRound?: number;
  resolvedPhase?: PhaseKey | null;
  memberNames: string[];
  currentVersionId: string;
  currentTerms: PublicAllianceTermsRead;
  proposer: { id: string; name: string };
  responses: Array<{ player: { id: string; name: string }; response: string }>;
  finalResult: string;
}

export interface PublicAllianceOutcomeRead {
  id: string;
  round: number;
  window: string;
  facts: EngineAllianceHuddleFactAtom[];
}

export interface PublicAllianceConsequenceRead {
  type: "alliance_member_cut";
  round: number;
  description: string;
  confidence: string;
  playerNames: string[];
}

export interface PublicAllianceRecordRead extends PublicAllianceTermsRead {
  id: string;
  status: string;
  createdRound: number;
  createdPhase?: PhaseKey | null;
  updatedRound: number;
  updatedPhase?: PhaseKey | null;
  huddleOutcomeCount: number;
  latestOutcome?: PublicAllianceOutcomeRead;
  consequences: PublicAllianceConsequenceRead[];
}

export interface PublicAllianceHuddleRead {
  allianceId: string;
  allianceName: string;
  round: number;
  phase?: PhaseKey | null;
  window: string;
  pass: number;
  speakers: Array<{ id: string; name: string }>;
  messages: Array<{ from: { id?: string; name: string }; text: string; timestamp: number }>;
  outcome?: PublicAllianceOutcomeRead;
}

export interface PublicAllianceFactsRead {
  summary: {
    proposalCount: number;
    activeAllianceCount: number;
    closedAllianceCount: number;
    archivedAllianceCount: number;
    huddleCount: number;
    latestHuddleRound: number | null;
  };
  proposals: PublicAllianceProposalRead[];
  alliances: PublicAllianceRecordRead[];
  huddles: PublicAllianceHuddleRead[];
}

export interface PublicGameAlliancesResponse {
  ok: true;
  schemaVersion: 1;
  game: {
    id: string;
    slug: string;
    status: GameStatus;
    createdAt: string;
    startedAt?: string;
    endedAt?: string;
  };
  players: PublicAlliancePlayerRead[];
  allianceFacts: PublicAllianceFactsRead;
  availability: {
    status: "available";
    eventLogStatus: string;
    transcriptStatus: "available" | "not_available";
    diagnostics: Array<{ code: string; severity: "info" | "warning"; message: string }>;
  };
}

export async function getGameAlliances(
  gameIdOrSlug: string,
  cutoff?: { throughEventSequence: number; throughTranscriptSequence: number },
): Promise<PublicGameAlliancesResponse> {
  const query = cutoff
    ? new URLSearchParams({
        throughEventSequence: String(cutoff.throughEventSequence),
        throughTranscriptSequence: String(cutoff.throughTranscriptSequence),
      })
    : null;
  return apiFetch(`/api/games/${gamePathSegment(gameIdOrSlug)}/alliances${query ? `?${query}` : ""}`);
}
