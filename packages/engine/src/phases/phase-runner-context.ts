/**
 * Shared context interface passed to all phase handler functions.
 * Provides access to game state, agents, logging, and context building.
 */

import type { createActor } from "xstate";
import type { GameState } from "../game-state";
import type { CanonicalSourcePointer } from "../canonical-events";
import type { TranscriptLogger } from "../transcript-logger";
import type {
  ContextBuilder,
  PhaseContextBuildExtra,
  PhaseContextRoomInfo,
} from "../context-builder";
import { emptyRecallContinuitySnapshot } from "../context-recall-plan";
import type { DiaryRoom } from "../diary-room";
import type { IHouseInterviewer } from "../house-interviewer";
import type { createPhaseMachine } from "../phase-machine";
import type { UUID, GameConfig, Phase } from "../types";
import type {
  IAgent,
  PhaseContext,
  RecallPromptClass,
  StrategicDecisionMetadata,
} from "../game-runner.types";
import type { CognitionTurnApplicationResult } from "../player-belief-ledger";
import type { FormatPressureProjection } from "../format-pressure";
import type { LaunchFormatId } from "../formats";

export type PhaseActor = ReturnType<typeof createActor<ReturnType<typeof createPhaseMachine>>>;

export interface FormatKernelState {
  offeredFormats: [LaunchFormatId, LaunchFormatId] | null;
  selectedFormat: LaunchFormatId | null;
  pressure: FormatPressureProjection | null;
  lastSelectedFormat: LaunchFormatId | null;
}

export interface PhaseRunnerContext {
  gameState: GameState;
  agents: Map<UUID, IAgent>;
  config: GameConfig;
  logger: TranscriptLogger;
  contextBuilder: ContextBuilder;
  diaryRoom: DiaryRoom;
  houseInterviewer: IHouseInterviewer;
  mingleInbox: Map<UUID, Array<{ from: string; text: string }>>;
  formatKernelState: FormatKernelState;
  eliminationOrder: string[];
  eliminationOrderPlayerIds?: UUID[];
  beforeAcceptedCommit?: () => Promise<void> | void;
  onDecisionRepair?: import("../engine-fallback").DecisionRepairSink;
  random?: () => number;
}

export function agentTurnSourcePointer(
  actorId: UUID,
  action: string,
  round: number,
  phase: Phase,
  turnPass?: number,
  decisionId?: UUID,
  engineFallback?: StrategicDecisionMetadata["engineFallback"],
): CanonicalSourcePointer {
  return {
    kind: "agent_turn",
    actorId,
    action,
    round,
    phase,
    ...(turnPass != null ? { turnPass } : {}),
    ...(decisionId ? { decisionId } : {}),
    ...(engineFallback ? { engineFallback } : {}),
  };
}

export async function assertCanAcceptCommit(ctx: PhaseRunnerContext): Promise<void> {
  await ctx.beforeAcceptedCommit?.();
}

export function transcriptThinkingFor(
  agent: IAgent,
  thinking?: string,
  reasoningContext?: string,
  metadata?: StrategicDecisionMetadata,
): { thinking?: string; reasoningContext?: string; decisionId?: string } {
  const decisionId = metadata?.engineFallback
    ? undefined
    : metadata?.decisionId ?? agent.getLastPrivateDecisionId?.();
  return {
    ...(thinking && { thinking }),
    ...(reasoningContext && { reasoningContext }),
    ...(decisionId && { decisionId }),
  };
}

const cognitionResultsByCandidate = new WeakMap<object, CognitionTurnApplicationResult>();

export function strategicDecisionResponse(
  metadata?: StrategicDecisionMetadata,
): {
  message?: string;
  decisionId?: UUID;
  engineFallback?: StrategicDecisionMetadata["engineFallback"];
  cognitionResult?: CognitionTurnApplicationResult;
} {
  if (!metadata) return {};
  const cognitionResult = cognitionResultsByCandidate.get(metadata);
  return {
    ...(metadata.decisionMessage && !metadata.engineFallback ? { message: metadata.decisionMessage } : {}),
    ...(metadata.decisionId ? { decisionId: metadata.decisionId } : {}),
    ...(metadata.engineFallback ? { engineFallback: metadata.engineFallback } : {}),
    ...(cognitionResult ? { cognitionResult } : {}),
  };
}

/**
 * The only active-game private cognition mutation seam. Call after the existing
 * ownership guard and mechanic acceptance decision, never from model decoding.
 */
export function resolveActionStrategyCandidate(
  agent: IAgent,
  candidate: StrategicDecisionMetadata,
  gameplayAccepted: boolean,
): CognitionTurnApplicationResult | undefined {
  if (!gameplayAccepted || candidate.engineFallback) {
    return undefined;
  }
  const result = agent.commitCognitionCandidate?.(candidate);
  if (result) cognitionResultsByCandidate.set(candidate, result);
  return result;
}

/**
 * Build PhaseContext with classified Recall Plan for one agent call (U3 / KTD1+KTD4).
 * Obtains a fresh continuity snapshot from the agent boundary — phase code never reads agent memory.
 * Defaults to ordinary_speech when promptClass is omitted.
 */
export function prepareAgentPhaseContext(
  ctx: PhaseRunnerContext,
  agent: IAgent,
  agentId: UUID,
  phase: Phase,
  promptClass: RecallPromptClass = "ordinary_speech",
  extra?: PhaseContextBuildExtra,
  isEliminated?: boolean,
  roomInfo?: PhaseContextRoomInfo,
): PhaseContext {
  const continuity = agent.getRecallContinuitySnapshot?.() ?? emptyRecallContinuitySnapshot();
  return ctx.contextBuilder.buildPhaseContextForAgentCall({
    agentId,
    phase,
    promptClass,
    continuity,
    extra,
    isEliminated,
    roomInfo,
  });
}
