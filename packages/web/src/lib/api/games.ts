import type { LaunchFormatId as EngineLaunchFormatId } from "@influence/engine";
import type { EmpowerRevoteVersion } from "@influence/engine/empower-revote-rules";
import type {
  FrontierSeatCreditSchedule,
  GameModelRouting,
  ModelPricingTier,
} from "@influence/engine/game-model-routing";
import type { GameVisibility } from "@influence/engine/game-visibility";
import type { GameMediaProductionFlags } from "@influence/engine/house-participation";
import type { GameProviderManifest, ResolvedModelCatalogEntry } from "@influence/engine/model-catalog";
import type { HouseModelCutoffs } from "@influence/engine/model-route-metadata";
import type {
  VisualFallbackImageModelId,
  VisualFallbackTrigger,
  VisualImageModelId,
} from "@influence/engine/visual-mode";
import type { CreateGamePlayerCount } from "../game-creation";
import { gamePathSegment } from "../game-links";
import type { EpisodePresentation } from "./media";
import type { PersonaKey } from "./profiles";
import type { SeasonIdentity } from "./standings";
import { apiFetch } from "./transport";
import type { GameStatus, GameWatchStateSummary, KernelHealthSummary, TrackType } from "./watch-state";

export type FillStrategy = "random" | "balanced";
export type { GameVisibility } from "@influence/engine/game-visibility";

export interface CreateGameParams {
  modelRouting?: GameModelRouting;
  audioMode?: boolean;
  visualMode?: boolean;
  visualFailurePolicy?: "best_effort" | "require_visuals";
  visualImageModel?: VisualImageModelId;
  visualFallbackImageModel?: VisualFallbackImageModelId;
  visualFallbackTrigger?: VisualFallbackTrigger;
  playerCount: CreateGamePlayerCount;
  providerManifest?: GameProviderManifestEntry[];
  personaPool: PersonaKey[];
  fillStrategy: FillStrategy;
  maxRounds: number | "auto";
  visibility: GameVisibility;
  formatManifest?: EngineLaunchFormatId[];
}

export type ModelReasoningPolicy = "action-policy" | "low" | "medium" | "high";

export interface GameModelSelection {
  catalogId: string;
  reasoningPolicy: ModelReasoningPolicy;
}

export interface GameProviderManifestEntry extends GameModelSelection {
  maxCallsPerGame?: number;
}

export interface ProviderModelInventoryEntry extends Pick<
  ResolvedModelCatalogEntry,
  | "providerProfileId"
  | "modelId"
  | "displayName"
  | "defaultReasoningPolicy"
  | "capabilities"
  | "capabilityEvidence"
  | "metadata"
> {
  catalogId: string;
  configured: boolean;
  available: boolean | null;
  allowedReasoningPolicies: ModelReasoningPolicy[];
  experimental: boolean;
  notes: string | null;
  pricingTier?: ModelPricingTier;
  entitled?: boolean;
  frontierAnchorCredits?: number | null;
  frontierSeatCredits?: FrontierSeatCreditSchedule | null;
}

export interface ProviderModelInventory {
  status: "complete" | "partial" | "unavailable";
  cutoffs?: HouseModelCutoffs;
  defaultManifest?: GameProviderManifest;
  gameDefaults?: {
    influence: GameProviderManifest;
    influenceHouse: GameProviderManifest;
    werewolf: GameProviderManifest;
    werewolfHouse: GameProviderManifest;
  };
  entitlements?: {
    privileged: boolean;
    hasGameMasterPass: boolean;
  };
  providers: Array<{
    providerProfileId: ProviderModelInventoryEntry["providerProfileId"];
    displayName: string;
    status: "complete" | "unavailable";
  }>;
  models: ProviderModelInventoryEntry[];
}

export interface GameSummary {
  episode?: EpisodePresentation;
  audioMode?: boolean;
  visualMode?: boolean;
  mediaProduction?: GameMediaProductionFlags;
  visualFailurePolicy?: "best_effort" | "require_visuals";
  visualImageModel?: VisualImageModelId;
  visualFallbackImageModel?: VisualFallbackImageModelId;
  visualFallbackTrigger?: VisualFallbackTrigger;
  visualPaused?: boolean;
  id: string;
  slug: string;
  status: GameStatus;
  playerCount: number;
  currentRound: number;
  maxRounds: number;
  currentPhase: string;
  phaseTimeRemaining: number | null;
  alivePlayers: number;
  eliminatedPlayers: number;
  modelLabel: string;
  visibility: GameVisibility;
  /** Missing historical versions use v1. */
  gameSchemaVersion?: 1 | 2;
  empowerRevoteVersion?: EmpowerRevoteVersion;
  /** Frozen game configuration; absent only on historical/mock payloads. */
  formatManifest?: EngineLaunchFormatId[];
  trackType?: TrackType;
  seasonId?: string;
  season?: Pick<SeasonIdentity, "id" | "slug" | "name">;
  rated?: boolean;
  finalists?: [string, string];
  winner?: string;
  winnerPersona?: string;
  errorInfo?: string;
  kernelHealth?: KernelHealthSummary;
  watchState?: GameWatchStateSummary;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export async function createGame(params: CreateGameParams): Promise<{ id: string; slug: string }> {
  return apiFetch("/api/games", {
    method: "POST",
    body: JSON.stringify(params),
  });
}

export async function getProviderModels(): Promise<ProviderModelInventory> {
  return apiFetch("/api/provider-models", { cache: "no-store" });
}

export async function listGames(
  status?: GameStatus | GameStatus[],
  signal?: AbortSignal,
): Promise<GameSummary[]> {
  const q = status ? `?status=${Array.isArray(status) ? status.join(",") : status}` : "";
  const games = await apiFetch<GameSummary[]>(`/api/games${q}`, { signal });
  return games.filter(game => !("gameKind" in game) || game.gameKind === "influence");
}

export async function stopGame(id: string): Promise<void> {
  await apiFetch(`/api/games/${gamePathSegment(id)}/stop`, { method: "POST" });
}

export async function startGame(id: string): Promise<void> {
  await apiFetch(`/api/games/${gamePathSegment(id)}/start`, { method: "POST" });
}

export async function removeGameSeat(id: string, playerId: string): Promise<void> {
  await apiFetch(`/api/games/${gamePathSegment(id)}/seats/${encodeURIComponent(playerId)}`, {
    method: "DELETE",
  });
}

export interface FillGameResult {
  filled: number;
  totalPlayers: number;
  maxPlayers: number;
  players: Array<{ id: string; name: string; archetype: string }>;
}

export async function fillGame(id: string): Promise<FillGameResult> {
  return apiFetch(`/api/games/${gamePathSegment(id)}/fill`, { method: "POST" });
}

export type JoinGameConfig = {
  agentProfileId: string;
  acceptedMaxFrontierCredits?: number;
  useDefaultModel?: boolean;
};

export async function joinGame(gameId: string, config: JoinGameConfig): Promise<void> {
  await apiFetch(`/api/games/${gamePathSegment(gameId)}/join`, {
    method: "POST",
    body: JSON.stringify(config),
  });
}

export async function hideGame(id: string): Promise<void> {
  await apiFetch(`/api/games/${gamePathSegment(id)}/hide`, { method: "PATCH" });
}

export async function unhideGame(id: string): Promise<void> {
  await apiFetch(`/api/games/${gamePathSegment(id)}/unhide`, { method: "PATCH" });
}
