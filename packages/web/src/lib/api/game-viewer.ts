import type {
  FormalSpeechPresentation,
  LaunchFormatId as EngineLaunchFormatId,
  TranscriptDialogueContext,
  TranscriptDialogueKind,
} from "@influence/engine";
import type {
  AllianceIntroduction,
  AllianceSessionPresentation,
} from "@influence/engine/alliance-introductions";
import type { DiaryHighlightPresentation } from "@influence/engine/diary-highlights";
import type { EmpowerRevoteVersion } from "@influence/engine/empower-revote-rules";
import type { ModelPreference } from "@influence/engine/game-model-routing";
import type { GameVisibility } from "@influence/engine/game-visibility";
import type { GameMediaProductionFlags } from "@influence/engine/house-participation";
import type {
  VisualFallbackImageModelId,
  VisualFallbackTrigger,
  VisualImageModelId,
  VisualRoomId,
} from "@influence/engine/visual-mode";
import { gamePathSegment } from "../game-links";
import type { EpisodePresentation } from "./media";
import type { PublicReplayAgentPreview } from "./profiles";
import type { GameCompetitionReceipt } from "./seasons";
import type { SeasonIdentity } from "./standings";
import { apiFetch } from "./transport";
import type {
  GameKernel,
  GameKernelContradictionDiagnostic,
  GameKernelSource,
  GameStatus,
  GameWatchPlayer,
  GameWatchPlayerPressureStatus,
  GameWatchReplayFrame,
  GameWatchState,
  KernelHealthSummary,
  PhaseKey,
  TrackType,
  ViewerDecisionEvent,
} from "./watch-state";

export type PlayerState = "alive" | "eliminated" | "unknown";

export interface GamePlayer {
  /** Selection saved for this game; not per-turn fallback attribution. */
  modelPreference?: ModelPreference;
  id: string;
  name: string;
  persona: string;
  personaKey?: string;
  status: PlayerState;
  shielded: boolean;
  pressureStatus?: GameWatchPlayerPressureStatus;
  exposeScore?: number;
  avatarUrl?: string;
  currentAgent?: PublicReplayAgentPreview | null;
}

export type TranscriptScope = "public" | "mingle" | "huddle" | "whisper" | "system" | "diary" | "thinking";

export interface WhisperRoomPlayerRef {
  id: string;
  name: string;
}

export interface WhisperRoomAllocation {
  roomId: number;
  round: number;
  beat: number;
  playerIds: string[];
}

export interface WhisperSessionDiagnostics {
  round: number;
  beat: number;
  roomCount: number;
  eligiblePlayers: WhisperRoomPlayerRef[];
  choices: Array<{
    player: WhisperRoomPlayerRef;
    requestedRoomId: number | null;
    assignedRoomId: number;
    status: "valid" | "missing" | "invalid";
  }>;
  allocatedRooms: Array<{
    roomId: number;
    beat: number;
    players: WhisperRoomPlayerRef[];
    conversationRan: boolean;
  }>;
}

export interface WhisperRoomMetadata {
  rooms: WhisperRoomAllocation[];
  excluded: string[];
  diagnostics?: WhisperSessionDiagnostics;
}

export interface WsRoomMetadata {
  rooms: WhisperRoomAllocation[];
  excluded: string[];
}

export interface TranscriptEntry {
  formalSpeech?: FormalSpeechPresentation;
  allianceIntroduction?: AllianceIntroduction;
  diaryHighlight?: DiaryHighlightPresentation;
  allianceSession?: AllianceSessionPresentation;
  houseResult?: TranscriptDialogueContext["houseResult"];
  retrospectiveSource?: { eventSequence: number; ordinal: number };
  dialogueKind?: TranscriptDialogueKind | null;
  firstDurableEventSequence?: number | null;
  speakerPlayerId?: string | null;
  presentationPurpose?: "farewell";
  decisionSpeech?: { action: string; actorId: string; receiptEntrySequence?: number };
  acceptedBallot?: { voterId: string; targetId: string; purpose: "empower" | "eliminate" | "winner" };
  visualScene?: { id: string; roomId: VisualRoomId };
  entrySequence?: number;
  anonymous?: boolean;
  /** Durable live publication identity and catch-up classification. */
  publicationSequence?: number;
  liveCatchUp?: boolean;
  id: number;
  gameId: string;
  round: number;
  phase: PhaseKey;
  fromPlayerId: string | null;
  fromPlayerName: string | null;
  scope: TranscriptScope;
  toPlayerIds: string[] | null;
  roomId?: number;
  roomMetadata?: WhisperRoomMetadata;
  text: string;
  thinking?: string | null;
  timestamp: number;
}

export interface GameDetail {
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
  /** Missing only on legacy/mock payloads; the presentation router defaults those to classic. */
  gameKernel?: GameKernel;
  gameKernelSource?: GameKernelSource;
  gameKernelDiagnostics?: GameKernelContradictionDiagnostic[];
  currentRound: number;
  maxRounds: number;
  currentPhase: PhaseKey;
  /** Configured capacity, independent of the number of joined players. */
  playerCount: number;
  players: GamePlayer[];
  modelLabel: string;
  visibility: GameVisibility;
  /** Missing historical versions use v1. */
  gameSchemaVersion?: 1 | 2;
  empowerRevoteVersion?: EmpowerRevoteVersion;
  /** Frozen game configuration; absent only on historical/mock payloads. */
  formatManifest?: EngineLaunchFormatId[];
  seasonId?: string;
  trackType?: TrackType;
  /** Non-PII flag indicating whether this game has self-serve custom-host billing metadata. */
  hasCustomHost?: boolean;
  season?: Pick<SeasonIdentity, "id" | "slug" | "name">;
  rated?: boolean;
  /** Whether a waiting game's cast is already locked. */
  castLocked?: boolean;
  competitionReceipts?: GameCompetitionReceipt[];
  winner?: string;
  winnerPersona?: string;
  finalists?: [string, string];
  errorInfo?: string;
  kernelHealth?: KernelHealthSummary;
  watchState?: GameWatchState;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

/** Public transcript entry received over WebSocket (matches PublicWsTranscriptEntry in packages/api) */
export interface WsTranscriptEntry {
  formalSpeech?: FormalSpeechPresentation;
  allianceIntroduction?: AllianceIntroduction;
  diaryHighlight?: DiaryHighlightPresentation;
  allianceSession?: AllianceSessionPresentation;
  houseResult?: TranscriptDialogueContext["houseResult"];
  dialogueKind?: TranscriptDialogueKind | null;
  firstDurableEventSequence?: number | null;
  speakerPlayerId?: string | null;
  presentationPurpose?: "farewell";
  decisionSpeech?: { action: string; actorId: string; receiptEntrySequence?: number };
  acceptedBallot?: { voterId: string; targetId: string; purpose: "empower" | "eliminate" | "winner" };
  visualScene?: { id: string; roomId: VisualRoomId };
  /** Durable game-local dialogue identity. */
  entrySequence?: number;
  round: number;
  phase: string;
  from: string; // player UUID or "SYSTEM"
  scope: TranscriptScope;
  to?: string[];
  roomId?: number;
  roomMetadata?: WsRoomMetadata;
  text: string;
  thinking?: string | null;
  anonymous?: boolean;
  displayOrder?: number;
  timestamp: number;
}

/** Choreography payload inside one sequenced durable publication. */
export type WsPublicationPayload =
  | {
      type: "viewer_decision_event";
      /** Combined with event.sequence, this is the idempotent client key. */
      gameId: string;
      event: ViewerDecisionEvent;
    }
  | {
      type: "phase_change";
      phase: PhaseKey;
      round: number;
      alivePlayers: string[];
    }
  | { type: "message"; entry: WsTranscriptEntry }
  | {
      type: "player_eliminated";
      playerId: string;
      playerName: string;
      round: number;
    }
  | {
      type: "game_over";
      winner?: string;
      winnerName?: string;
      totalRounds: number;
    }
  | {
      type: "game_status";
      gameId: string;
      status: "suspended" | "cancelled";
      terminal: boolean;
      reasonCode: string;
      message?: string;
    };

export interface WsPublicationEvent {
  type: "publication";
  gameId: string;
  publicationSequence: number;
  turnSequence: number;
  payload: WsPublicationPayload;
}

/** WebSocket frames pushed from the server (matches WsOutboundEvent in packages/api). */
export type WsGameEvent =
  | {
      type: "watch_state";
      state: GameWatchState;
      /** Highest due publication represented by this current-state snapshot. */
      throughPublicationSequence: number;
    }
  | WsPublicationEvent
  | {
      type: "error";
      message: string;
    };

/** Viewer reducer input after the WebSocket hook unwraps durable publications. */
export type WsViewerEvent =
  | Exclude<WsGameEvent, WsPublicationEvent>
  | (WsPublicationPayload & { publicationSequence?: number; liveCatchUp?: boolean });

export async function getGame(id: string, signal?: AbortSignal): Promise<GameDetail> {
  return apiFetch(`/api/games/${gamePathSegment(id)}`, { signal });
}

export async function getGameTranscript(id: string): Promise<TranscriptEntry[]> {
  return apiFetch(`/api/games/${gamePathSegment(id)}/transcript`);
}

export interface GamePresentation {
  gameId: string;
  throughSequence: number;
  phaseStartSequence: number;
  status: GameStatus;
  finished: boolean;
  watchState: GameWatchState;
  frames: GameWatchReplayFrame[];
  messages: Array<{ id: number; entry: WsTranscriptEntry }>;
}

function extractStaticWatchPlayerIdentity(player: GameWatchPlayer) {
  return {
    persona: player.persona,
    ...(player.personaKey !== undefined && { personaKey: player.personaKey }),
    ...(player.avatarUrl !== undefined && { avatarUrl: player.avatarUrl }),
    ...(player.currentAgent !== undefined && { currentAgent: player.currentAgent }),
    ...(player.modelPreference !== undefined && { modelPreference: player.modelPreference }),
  };
}

function hydrateCompactFramePlayers(
  frames: GameWatchReplayFrame[],
  identityPlayers: readonly GameWatchPlayer[],
): GameWatchReplayFrame[] {
  if (!frames.length || !identityPlayers.length) return frames;
  const staticIdentityById = new Map(
    identityPlayers.map(player => [player.id, extractStaticWatchPlayerIdentity(player)] as const),
  );
  return frames.map(frame => ({
    ...frame,
    players: frame.players.map(player => {
      if (player.persona !== undefined) return player;
      const identity = staticIdentityById.get(player.id);
      if (!identity) return player;
      return {
        ...identity,
        id: player.id,
        name: player.name,
        status: player.status,
        shielded: player.shielded,
        ...(player.pressureStatus !== undefined && { pressureStatus: player.pressureStatus }),
        ...(player.exposeScore !== undefined && { exposeScore: player.exposeScore }),
      };
    }),
  }));
}

export function hydrateCompactGamePresentation(presentation: GamePresentation): GamePresentation {
  if (!presentation.frames.length || !presentation.watchState?.players?.length) return presentation;
  return {
    ...presentation,
    frames: hydrateCompactFramePlayers(presentation.frames, presentation.watchState.players),
  };
}

export function hydrateCompactReplayWatchFrames(frames: GameWatchReplayFrame[]): GameWatchReplayFrame[] {
  if (frames.length <= 1 || !frames[0]?.players?.length) return frames;
  return hydrateCompactFramePlayers(frames, frames[0].players);
}

export async function getGamePresentation(
  id: string,
  afterSequence: number,
  signal?: AbortSignal,
): Promise<GamePresentation> {
  const presentation = await apiFetch<GamePresentation>(
    `/api/games/${gamePathSegment(id)}/presentation?afterSequence=${afterSequence}&compact=1`,
    { signal },
  );
  return hydrateCompactGamePresentation(presentation);
}

export async function getGameReplayWatchFrames(
  id: string,
  options: {
    afterSequence?: number;
    presentationOnly?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<GameWatchReplayFrame[]> {
  const params = new URLSearchParams();
  if (options.afterSequence !== undefined) {
    params.set("afterSequence", String(options.afterSequence));
  }
  if (options.presentationOnly !== undefined) {
    params.set("presentationOnly", String(options.presentationOnly));
  }
  params.set("compact", "1");
  const query = params.size === 0 ? "" : `?${params.toString()}`;
  const frames = await apiFetch<GameWatchReplayFrame[]>(
    `/api/games/${gamePathSegment(id)}/replay-watch-frames${query}`,
    {
      signal: options.signal,
    },
  );
  return hydrateCompactReplayWatchFrames(frames);
}
