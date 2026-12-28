import type {
  GameKernel as EngineGameKernel,
  GameKernelContradictionDiagnostic as EngineGameKernelContradictionDiagnostic,
  GameKernelSource as EngineGameKernelSource,
  Phase as EnginePhase,
  RetrospectiveProgress,
  ViewerDecisionEvent as EngineViewerDecisionEvent,
} from "@influence/engine";
import type { ModelPreference } from "@influence/engine/game-model-routing";
import type { PublicReplayAgentPreview } from "./profiles";

/** Viewer-safe canonical decisions shared by live websocket and replay v3 transport. */
export type ViewerDecisionEvent = EngineViewerDecisionEvent;
export type GameKernel = EngineGameKernel;
export type GameKernelSource = EngineGameKernelSource;
export type GameKernelContradictionDiagnostic = EngineGameKernelContradictionDiagnostic;

export type GameStatus = "waiting" | "in_progress" | "completed" | "cancelled" | "suspended";
export type TrackType = "custom" | "free";
export type KernelHealthStatus = "healthy" | "degraded" | "suspended" | "unknown";

export type GameWatchStateSource =
  | "durable_projection"
  | "degraded"
  | "best_available_terminal_result"
  | "pre_kernel_empty";
export type GameWatchProjectionAvailability = "available" | "degraded" | "unavailable";
export type GameWatchPlayerStatus = "alive" | "eliminated" | "unknown";
export type GameWatchPlayerPressureStatus =
  | "empowered"
  | "locked_at_risk"
  | "empowered_selected"
  | "selectable_exposed"
  | "replacement_risk"
  | "fallback_risk";
export type GameWatchDiagnosticCode =
  | "duplicate_sequence"
  | "hash_mismatch"
  | "invalid_envelope"
  | "metadata_mismatch"
  | "projection_replay_failed"
  | "sequence_gap"
  | "unsupported_payload_version"
  | "wrong_game";

export interface KernelHealthSummary {
  status: KernelHealthStatus;
  lastPersistedEventSequence: number;
  durableEventCount: number;
  checkpointCount: number;
  evidenceManifestCount: number;
  hasDurableEvents: boolean;
  hasCheckpoints: boolean;
  hasEvidenceManifests: boolean;
}

export interface GameWatchDiagnosticSummary {
  code: GameWatchDiagnosticCode;
  severity: "error";
  message: string;
  sequence?: number;
  eventType?: string;
}

export interface GameWatchEventCursor {
  sequence: number;
  source: "trusted_prefix" | "none";
  eventType?: string;
  createdAt?: string;
}

export interface GameWatchProjectionState {
  availability: GameWatchProjectionAvailability;
  eventLogStatus: "empty" | "complete" | "invalid";
  projectionStatus: "empty" | "complete" | "incomplete" | "failed";
  eventCount: number;
  trustedEventCount: number;
  validPrefixLength: number;
  lastTrustedSequence: number;
  firstInvalidSequence?: number;
  persistedHead?: {
    sequence: number;
    eventType: string;
    createdAt: string;
  };
  diagnostics: GameWatchDiagnosticSummary[];
}

export interface GameWatchPlayer {
  modelPreference?: ModelPreference;
  id: string;
  name: string;
  persona: string;
  personaKey?: string;
  status: GameWatchPlayerStatus;
  shielded: boolean;
  pressureStatus?: GameWatchPlayerPressureStatus;
  exposeScore?: number;
  avatarUrl?: string;
  currentAgent?: PublicReplayAgentPreview | null;
}

export interface GameWatchFinalState {
  status: "not_final" | "final";
  winner?: {
    id: string;
    name: string;
    method?: string;
    source: "durable_projection" | "degraded" | "best_available_terminal_result";
  };
  roundsPlayed?: number;
}

export interface GameWatchState {
  schemaVersion: 6;
  gameId: string;
  slug: string;
  status: GameStatus;
  /** Added in schema v5. Missing legacy watch states preserve classic routing. */
  gameKernel?: GameKernel;
  gameKernelSource?: GameKernelSource;
  gameKernelDiagnostics?: GameKernelContradictionDiagnostic[];
  source: GameWatchStateSource;
  currentRound: number;
  currentPhase: string;
  maxRounds: number;
  eventCursor: GameWatchEventCursor;
  projection: GameWatchProjectionState;
  players: GameWatchPlayer[];
  counts: {
    totalPlayers: number;
    alivePlayers: number;
    eliminatedPlayers: number;
    unknownPlayers: number;
  };
  final: GameWatchFinalState;
  retrospective: RetrospectiveProgress;
  winner?: {
    id: string;
    name: string;
    method?: string;
  };
}

export interface GameWatchReplayFrame {
  /** v1/v2 frames remain readable; v3 adds a viewer-safe canonical decision. */
  schemaVersion: 1 | 2 | 3;
  gameId: string;
  slug: string;
  sequence: number;
  eventType: string;
  timestamp: number;
  round: number;
  phase: PhaseKey;
  players: GameWatchPlayer[];
  counts: GameWatchState["counts"];
  viewerDecisionEvent?: ViewerDecisionEvent;
}

export type GameWatchStateSummary = Omit<GameWatchState, "players" | "schemaVersion" | "retrospective"> & {
  schemaVersion: 4 | 6;
};

/** Engine phase names plus the web-only suspended transport state. */
export type PhaseKey = `${EnginePhase}` | "SUSPENDED";
