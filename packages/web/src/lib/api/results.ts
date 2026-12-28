import type {
  CompletedGameResultsAvailabilityStatus as EngineCompletedGameResultsAvailabilityStatus,
  CompletedGameResultsElimination as EngineCompletedGameResultsElimination,
  CompletedGameResultsEndgameElimination as EngineCompletedGameResultsEndgameElimination,
  CompletedGameResultsFormatRecap as EngineCompletedGameResultsFormatRecap,
  CompletedGameResultsFormatScoring as EngineCompletedGameResultsFormatScoring,
  CompletedGameResultsJury as EngineCompletedGameResultsJury,
  CompletedGameResultsPlayer as EngineCompletedGameResultsPlayer,
  CompletedGameResultsRead as EngineCompletedGameResultsRead,
  CompletedGameResultsSource as EngineCompletedGameResultsSource,
  RetrospectiveOutcomeSource,
  RetrospectiveProgress,
  RevealedPlayerRef as EngineRevealedPlayerRef,
} from "@influence/engine";
import type { WerewolfResultPlayer, WerewolfResults } from "@influence/engine/werewolf/results-contract";
import { gamePathSegment } from "../game-links";
import type { GameDetail } from "./game-viewer";
import type { EpisodePresentation } from "./media";
import { apiFetch } from "./transport";
import type {
  GameKernel,
  GameKernelContradictionDiagnostic,
  GameKernelSource,
  GameStatus,
} from "./watch-state";

/** The results endpoint returns the engine's canonical-event-derived read model verbatim. */
export type CompletedGameResultsSource = EngineCompletedGameResultsSource;
export type CompletedGameResultsAvailabilityStatus = EngineCompletedGameResultsAvailabilityStatus;
export type CompletedGameResultsPlayerRef = EngineRevealedPlayerRef;
export type CompletedGameResultsPlayer = EngineCompletedGameResultsPlayer;
export type CompletedGameResultsElimination = EngineCompletedGameResultsElimination;
export type CompletedGameResultsEndgameElimination = EngineCompletedGameResultsEndgameElimination;
export type CompletedGameResultsFormatRecap = EngineCompletedGameResultsFormatRecap;
export type CompletedGameResultsFormatScoring = EngineCompletedGameResultsFormatScoring;
export type CompletedGameResultsJury = EngineCompletedGameResultsJury;
export type CompletedGameResultsRead = EngineCompletedGameResultsRead;

export interface CompletedGameResultsResponse {
  gameKind: "influence";
  ok: true;
  schemaVersion: 3;
  game: {
    id: string;
    slug: string;
    status: GameStatus;
    completedAt?: string;
    gameKernel?: GameKernel;
    gameKernelSource?: GameKernelSource;
    gameKernelDiagnostics?: GameKernelContradictionDiagnostic[];
  };
  results: CompletedGameResultsRead;
  retrospective: RetrospectiveProgress;
}

export interface WerewolfCompletedResultsResponse {
  ok: true;
  gameKind: "werewolf";
  schemaVersion: 2;
  game: {
    id: string;
    slug: string;
    status: GameStatus;
    completedAt: string | null;
    episode?: EpisodePresentation;
  };
  retrospective: RetrospectiveProgress;
  results: WerewolfResults & {
    players: Array<WerewolfResultPlayer & { avatarUrl: string }>;
  };
}
export type HouseGameResultsResponse = CompletedGameResultsResponse | WerewolfCompletedResultsResponse;
export async function getHouseGameResults(
  gameIdOrSlug: string,
  signal?: AbortSignal,
): Promise<HouseGameResultsResponse> {
  return apiFetch(`/api/games/${gamePathSegment(gameIdOrSlug)}/results`, { signal, cache: "no-store" });
}
export interface GameRetrospectiveResponse {
  schemaVersion: 1;
  gameKind: "influence" | "werewolf";
  game: {
    id: string;
    slug: string;
    gameKind: "influence" | "werewolf";
    status: GameDetail["status"];
    createdAt: string;
    href: string;
  };
  source: { sequence: number; hash: string };
  outcome: RetrospectiveOutcomeSource;
  initialized: boolean;
  progress: RetrospectiveProgress;
  speakers: Array<{
    actorId: string;
    name: string;
    ordinal: number;
    avatarUrl: string | null;
    part:
      | { gameKind: "influence"; won: boolean; eliminatedRound: number | null }
      | {
          gameKind: "werewolf";
          role: "werewolf" | "villager" | "seer" | "doctor" | "hunter";
          won: boolean;
          alive: boolean;
          eliminatedDay: number | null;
          eliminatedBy: "night" | "vote" | null;
        };
  }>;
  statements: Array<{ actorId: string; ordinal: number; eventSequence: number; speech: string; href: string }>;
  nextCursor: string | null;
  pollCursor: string | null;
  recovery: {
    expectedHead: { sequence: number; hash: string };
    expectedFailureId: string | null;
    reasonCode: string;
  } | null;
  resultsHref: string;
  contentTrust: "untrusted_game_authored";
}
export async function getGameRetrospective(
  gameIdOrSlug: string,
  signal?: AbortSignal,
): Promise<GameRetrospectiveResponse> {
  return apiFetch(`/api/games/${gamePathSegment(gameIdOrSlug)}/retrospective`, { signal, cache: "no-store" });
}
export async function resumeGameRetrospective(input: {
  gameIdOrSlug: string;
  gameKind: "influence" | "werewolf";
  expectedHead: { sequence: number; hash: string };
  expectedFailureId: string | null;
  idempotencyKey: string;
}): Promise<{
  schemaVersion: 1;
  gameId: string;
  gameKind: "influence" | "werewolf";
  status: GameDetail["status"];
  alreadyResumed: boolean;
}> {
  return apiFetch(`/api/games/${gamePathSegment(input.gameIdOrSlug)}/retrospective/resume`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}
export async function getCompletedGameResults(gameIdOrSlug: string): Promise<CompletedGameResultsResponse> {
  const result = await getHouseGameResults(gameIdOrSlug);
  if (result.gameKind !== "influence") throw new Error("Expected Influence results");
  return result;
}
