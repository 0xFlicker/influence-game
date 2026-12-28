import type {
  RevealedCanonicalFactsStatus as EngineRevealedCanonicalFactsStatus,
  RevealedFactsStatus as EngineRevealedFactsStatus,
  RevealedRoundFacts as EngineRevealedRoundFacts,
  RevealedRoundFactsAvailability as EngineRevealedRoundFactsAvailability,
} from "@influence/engine";
import { gamePathSegment } from "../game-links";
import { anonymousApiFetch, apiFetch } from "./transport";
import type { GameStatus } from "./watch-state";

export type CognitiveArtifactType = "reasoning" | "thinking" | "strategy";
export type CognitiveArtifactActorRole = "player" | "juror" | "house" | "system" | "producer";

export interface CognitiveArtifactIndexEntry {
  id: string;
  uri: string;
  gameId: string;
  artifactType: CognitiveArtifactType;
  actorRole: CognitiveArtifactActorRole;
  actorPlayerId?: string;
  actorUserId?: string;
  actorAgentProfileId?: string;
  action: string;
  phase?: string;
  round?: number;
  eventSequence?: number;
  visibilityStatus: "active" | "capture_degraded";
  redactionStatus: "active" | "expired" | "redacted";
  payloadByteLength: number;
  createdAt: string;
}

export type CognitiveArtifactListResult =
  | {
      ok: true;
      game: {
        id: string;
        slug: string;
        status: GameStatus;
        cognitiveArtifactCaptureVersion: number;
      };
      artifacts: CognitiveArtifactIndexEntry[];
    }
  | {
      ok: false;
      status: "denied" | "not_found" | "not_captured_for_game";
      error: string;
    };

export type CognitiveArtifactReadResult =
  | {
      ok: true;
      game: {
        id: string;
        slug: string;
        status: GameStatus;
        cognitiveArtifactCaptureVersion: number;
      };
      artifact: CognitiveArtifactIndexEntry & { payload: Record<string, unknown> };
    }
  | {
      ok: false;
      status:
        | "denied"
        | "not_found"
        | "not_captured"
        | "not_captured_for_game"
        | "capture_degraded"
        | "expired"
        | "redacted";
      error: string;
      game?: {
        id: string;
        slug: string;
        status: GameStatus;
        cognitiveArtifactCaptureVersion: number;
      };
      artifact?: CognitiveArtifactIndexEntry;
    };

export async function listCognitiveArtifacts(
  gameIdOrSlug: string,
  params: {
    artifactType?: CognitiveArtifactType;
    actorPlayerId?: string;
    limit?: number;
  } = {},
): Promise<CognitiveArtifactListResult> {
  const search = new URLSearchParams();
  if (params.artifactType) search.set("artifactType", params.artifactType);
  if (params.actorPlayerId) search.set("actorPlayerId", params.actorPlayerId);
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  const query = search.toString();
  return apiFetch(`/api/games/${gamePathSegment(gameIdOrSlug)}/cognitive-artifacts${query ? `?${query}` : ""}`);
}

export async function readCognitiveArtifact(
  gameIdOrSlug: string,
  artifactId: string,
  params: {
    artifactType?: CognitiveArtifactType;
    actorRole?: CognitiveArtifactActorRole;
    actorPlayerId?: string;
  } = {},
): Promise<CognitiveArtifactReadResult> {
  const search = new URLSearchParams();
  if (params.artifactType) search.set("artifactType", params.artifactType);
  if (params.actorRole) search.set("actorRole", params.actorRole);
  if (params.actorPlayerId) search.set("actorPlayerId", params.actorPlayerId);
  const query = search.toString();
  return apiFetch(
    `/api/games/${gamePathSegment(gameIdOrSlug)}/cognitive-artifacts/${encodeURIComponent(artifactId)}${query ? `?${query}` : ""}`,
  );
}

export type PublicWatchIntelligenceSectionStatus = "available" | "select_player" | "unavailable";
export type PublicWatchIntelligenceCardKind = "thinking" | "strategy";
export type PublicWatchIntelligenceCardSource = "cognitive_artifact" | "transcript";
export type PublicWatchIntelligenceCardContext = "current_phase" | "current_round" | "recent";
export type RevealedFactsStatus = EngineRevealedFactsStatus;
export type RevealedCanonicalFactsStatus = EngineRevealedCanonicalFactsStatus;

export interface PublicWatchIntelligenceCard {
  id: string;
  kind: PublicWatchIntelligenceCardKind;
  source: PublicWatchIntelligenceCardSource;
  actorPlayerId: string;
  title: string;
  text: string;
  context: PublicWatchIntelligenceCardContext;
  round?: number;
  phase?: string;
  action?: string;
  eventSequence?: number;
  createdAt?: string;
}

export interface PublicWatchIntelligenceSection {
  status: PublicWatchIntelligenceSectionStatus;
  cards: PublicWatchIntelligenceCard[];
  reason?: string;
}

/** Canonical-event-derived round facts; the engine owns this dual-kernel shape. */
export type PublicWatchIntelligenceRoundFacts = EngineRevealedRoundFacts;

export interface PublicWatchIntelligenceReceipts {
  status: "available" | "unavailable";
  canonicalGameFacts: {
    roundFacts: PublicWatchIntelligenceRoundFacts;
    availability: EngineRevealedRoundFactsAvailability;
  };
  reason?: string;
}

export type PublicWatchIntelligenceResult =
  | {
      ok: true;
      schemaVersion: 1;
      game: {
        id: string;
        slug: string;
        status: GameStatus;
      };
      context: {
        selectedPlayerId?: string;
        selectedPlayerName?: string;
        round: number;
        phase: string;
        source: string;
      };
      intelligence: {
        thinking: PublicWatchIntelligenceSection;
        strategy: PublicWatchIntelligenceSection;
        receipts: PublicWatchIntelligenceReceipts;
      };
    }
  | {
      ok: false;
      status: "not_found";
      error: string;
    };

export async function getPublicWatchIntelligence(
  gameIdOrSlug: string,
  params: {
    actorPlayerId?: string;
    round?: number;
    phase?: string;
    limit?: number;
    throughEventSequence?: number;
    throughTranscriptSequence?: number;
  } = {},
  signal?: AbortSignal,
  anonymous = false,
): Promise<PublicWatchIntelligenceResult> {
  const search = new URLSearchParams();
  if (params.actorPlayerId) search.set("actorPlayerId", params.actorPlayerId);
  if (params.round !== undefined) search.set("round", String(params.round));
  if (params.phase) search.set("phase", params.phase);
  if (params.limit !== undefined) search.set("limit", String(params.limit));
  if (params.throughEventSequence !== undefined)
    search.set("throughEventSequence", String(params.throughEventSequence));
  if (params.throughTranscriptSequence !== undefined)
    search.set("throughTranscriptSequence", String(params.throughTranscriptSequence));
  const query = search.toString();
  return (anonymous ? anonymousApiFetch : apiFetch)(
    `/api/games/${gamePathSegment(gameIdOrSlug)}/watch-intelligence${query ? `?${query}` : ""}`,
    { signal, cache: "no-store" },
  );
}
