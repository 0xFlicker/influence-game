import {resolveInfluenceGameDecisionVersion} from "./influence-game-schema";
import { beginAllianceHuddleWindow, advanceHuddleConversation, emitAllianceIntroductions } from "./phases/alliances";
import { conversationPolicy } from "./open-conversation";
import { seededRandom } from "./seeded-random";
import { hashCanonicalJson } from "@influence/prompt-lab-protocol";
import { freezeInfluenceRetrospective } from "./influence-retrospective";
import { throwRetrospectiveFailure } from "./retrospective-failure";
import { materializeRetrospectiveContext, preflightRetrospectiveContext, type FrozenRetrospectiveGame } from "./retrospective-context";
import { assertRetrospectiveInputBinding, retrospectiveCompletionProof, type RetrospectiveInputV1 } from "./retrospective";
import { durableProviderLogicalCallId, providerLogicalCallId } from "./provider-execution";
import { beginMingleWindow, advanceMingleWindow, finishMingleWindow, mingleWindowRooms } from "./phases/mingle";
import { prepareFormatMinglePressure, startSafetyBounce, advanceSafetyBounce, safetyBounceBoard, safetyBounceBallotResult, collectSafetyBounceBallots } from "./phases/format-kernel";
/**
 * Influence Game - Game Runner
 *
 * Orchestrates the phase machine, game state, event bus, and agents.
 * Drives the full game loop from INIT to END, including endgame stages.
 *
 * Phase logic is delegated to extracted modules in ./phases/.
 * Logging is handled by TranscriptLogger.
 * Context building is handled by ContextBuilder.
 * Diary room / thinking is handled by DiaryRoom.
 */

import { createActor } from "xstate";
import { GameEventBus } from "./event-bus";
import { GameState } from "./game-state";
import type { CanonicalEventListener } from "./canonical-event-log";
import type { CanonicalGameEvent } from "./canonical-events";
import type { CanonicalGameProjection } from "./game-projection";
import { createPhaseMachine } from "./phase-machine";
import { TemplateHouseInterviewer } from "./house-interviewer";
import type { IHouseInterviewer } from "./house-interviewer";
import type { UUID, GameConfig } from "./types";
import { Phase, PlayerStatus, computeMaxRounds } from "./types";
import {
  buildMingleInboxReplayFromTranscript,
  hydrateMingleInboxFromReplay,
  mingleInboxSessionForResumeTarget,
} from "./mingle-inbox-replay";
import {
  buildFormatKernelStateForResume,
  isFormatResumeCoordinate,
  resolveEmpoweredIdForRound,
  validateFormatResumePrerequisites,
} from "./format-recovery";
import { resolveFormatManifest } from "./formats";

// Re-export types from the extracted module for backward compatibility
export type { ActorWitnessV1, AgentCallOptions, AgentResponse, AgentTurnEvent, AllianceAction, AllianceActionBase, AllianceActionKind, AllianceActionOpportunity, AllianceActionOpportunityTerms, AllianceAmendAction, AllianceCounterAction, AllianceHuddlePromptContext, AllianceHuddleTurnAction, AlliancePassAction, AllianceProposalAction, AllianceProposalResponseAction, BoundaryCertificate, CandidateChoiceRequest, CandidateSelectionDecision, CheckpointBoundaryIdentityV1, CurrentAccusationRecordV1, CurrentAccusationsAccumulatorV1, EliminationContext, EliminationVoteDisclosure, EmpowerRevoteAction, FormatDecisionFallbackReason, FormatDecisionProvenance, GameCheckpointCapsule, GameCheckpointKind, GameRunnerOptions, GameStreamEvent, GameStateSnapshot, HouseGameplaySummaryContext, HouseGameplaySummaryResult, HouseSummaryKind, IAgent, MingleInboxReplay, MingleIntentAction, MingleIntentSummary, MinglePreferredRoomSize, MingleTurnAction, PhaseAccumulatorRegistryV1, PhaseContext, PlayerAllianceContext, PlayerAllianceContextAlliance, PlayerAllianceContextProposal, PlayerAllianceContextTerms, PlayerContinuityCapsule, PowerActionDecision, PowerActionOptions, PowerLobbyExposure, PrivateDecisionTrace, PrivateDecisionTraceActor, PrivateDecisionTraceActorRole, PrivateDecisionTraceBoundary, PrivateDecisionTraceContext, PrivateDecisionTraceMessage, PrivateDecisionTraceToolCall, PrivateTraceSink, PromptReuseReceipt, ProviderReasoningSummary, ProviderReasoningSummaryMode, RecentDecisionContextEntry, RuntimeSnapshotV1, StrategicLens, StrategicDecisionMetadata, TargetDecision, TokenCostCursor, TranscriptDialogueContext, TranscriptDialogueContextV1, TranscriptDialogueKind, TranscriptEntry, TranscriptWatermarkV1, RecallPromptClass, RecallContinuitySnapshot, RecallBoardContractFacts, RecallProtectedHuddleOutcome, RecallHotMessage, RecallHistoryDialogueEvidence, RecallPlanBudgetLedger, RecallPlanProtectedLane, RecallPlanHotLane, RecallPlanHistoryLane, RecallPlanReceipt, RecallPlan, TwoNamesInitialNamesDecision, TwoNamesOverrideDecision, TwoNamesTargetDecision } from "./game-runner.types";
export type {
  HouseNarrativeTurnContext,
  HouseSummaryAttemptResult,
  HouseSummaryEmittedResult,
  HouseSummaryFailedResult,
  HouseSummaryModelSkippedResult,
} from "./game-runner.types";
export type {
  DurableGameTurnCommittedV1,
  DurableGameTurnInitializationV1,
  DurableGameTurnPlanV1,
  DurableGameTurnSnapshotV1,
  DurableGameTurnStore,
  DurableProviderTurnBinding,
} from "./game-runner.types";
export { PLAYER_CONTINUITY_CAPSULE_VERSION } from "./game-runner.types";
export {
  HOUSE_NARRATIVE_CONTINUITY_VERSION,
  HOUSE_PRIVATE_NARRATIVE_NOTEBOOK_MAX_CHARACTERS,
  appendRecentHouseNarrativeBeat,
  compileHouseNarrationContext,
  createEmptyHouseNarrativeContinuity,
  isHouseSummaryActorCoordinate,
} from "./house-summary-frontier";
export type {
  HouseBeatClass,
  HouseBeatStatus,
  HouseNarrationContext,
  HouseNarrativeBeat,
  HouseNarrativeContinuityV2,
  HouseProviderUsage,
  HouseSummaryBoundary,
  HouseSummaryPhaseTelemetry,
  HouseSummaryActorCoordinate,
} from "./house-summary-frontier";
export {
  parsePlayerContinuityCapsule,
  validatePlayerContinuitySetForRecovery,
} from "./player-continuity";
import type { AccumulatorEntryV1, BoundaryCertificate, CheckpointBoundaryIdentityV1, CurrentAccusationRecordV1, CurrentAccusationsAccumulatorV1, GameCheckpointCapsule, GameCheckpointKind, GameRunnerOptions, GameRunnerResumeActorCoordinate, GameStreamEvent, GameStateSnapshot, HouseCoveredWindow, HouseSummaryAttemptResult, IAgent, PlayerContinuityCapsule, RuntimeSnapshotV1, TranscriptEntry } from "./game-runner.types";
import type { TokenTracker } from "./token-tracker";
import type {
  DurableGameTurnCommittedV1,
  DurableGameTurnSnapshotV1,
  DurableGameTurnStore,
} from "./game-runner.types";
import type {
  GameExecutionCursorV1,
  GameTurnIntentV1,
} from "./durable-game-turn";
import { durableProviderSemanticCoordinateForSubcall } from "./durable-game-turn";
import {
  buildTurnCommitDraft,
  capturePlayerContinuity,
  collectStagedEffects,
  createDurableTurnIntent,
  createStagedAgents,
  toDurableJsonObject,
  type DurableTurnIntentInput,
  type StagedTurnEffects,
} from "./durable-game-runner";
import {
  HOUSE_PRIVATE_NARRATIVE_NOTEBOOK_MAX_CHARACTERS,
  appendRecentHouseNarrativeBeat,
  compileHouseNarrationContext,
  createEmptyHouseNarrativeContinuity,
  houseSummaryCharacterLimit,
  isHouseSummaryActorCoordinate,
  isBoundedHouseAuthoredText,
  parseHouseNarrativeContinuity,
  type HouseBeatClass,
  type HouseNarrativeContinuityV2,
  type HouseSummaryActorCoordinate,
  type HouseSummaryBoundary,
  type HouseSummaryPhaseTelemetry,
} from "./house-summary-frontier";
import {
  accumulatorProof,
  buildActorWitness,
  buildCurrentAccusationsAccumulator,
  buildPhaseAccumulatorRegistry,
  buildRuntimeSnapshotV1,
  buildTranscriptWatermark,
  createEngineBoundaryPlaceholder,
  requiredPhaseBoundaryAccumulatorIds,
} from "./runtime-snapshot";

// Internal modules
import { TranscriptLogger } from "./transcript-logger";
import { ContextBuilder } from "./context-builder";
import { DiaryRoom } from "./diary-room";
import type { FormatKernelState, PhaseRunnerContext, PhaseActor } from "./phases";
import {
  runIntroductionPhase,
  runLobbyPhase, runReckoningLobby, runTribunalLobby,
  runAllianceFormationPhase, runAllianceHuddleWindow,
  runMinglePhase,
  runVotePhase, runReckoningVote, runTribunalVote,
  runFormatMenuPhase, runFormatPickPhase, runFormatMinglePhase, runFormatResolvePhase,
  runPowerPhase,
  runRevealPhase, runCouncilPhase,
  runReckoningPlea,
  runTribunalAccusation, runTribunalDefense,
  runJudgmentOpening, runJudgmentJuryQuestions, runJudgmentClosing, runJudgmentJuryVote,
} from "./phases";
import {
  applyIntroductionBatch,
  collectIntroductionBatch,
} from "./phases/introduction";
import {
  beginEndgameLobby,
  beginLobbyPhase,
  runLobbyConversationTurn,
  beginLobbyConversation,
} from "./phases/lobby";
import {
  applyEmpowerRevoteBatch,
  applyEmpowerVoteBatch,
  collectEmpowerRevoteBatch,
  collectEmpowerVoteBatch,
  finishEmpowerVote,
  resolveEmpowerRevote,
  tallyEmpowerVote,
} from "./phases/vote";
import {
  runTwoNamesBallots,
  beginTwoNamesMingleWindow,
  finishTwoNamesMingleWindow,
  runTwoNamesOverrideTransition,
  runTwoNamesPlea,
  runTwoNamesResolution,
  runTwoNamesSetup,
} from "./phases/two-names";
import { projectTwoNamesRound } from "./formats/two-names-events";
import { resolveTwoNames } from "./formats/two-names";

// ---------------------------------------------------------------------------
// Game Runner
// ---------------------------------------------------------------------------

function houseSummaryBoundariesEqual(
  left: HouseSummaryBoundary,
  right: HouseSummaryBoundary,
): boolean {
  return left.version === right.version
    && left.id === right.id
    && left.gameId === right.gameId
    && left.actorCoordinate === right.actorCoordinate
    && left.round === right.round
    && left.phase === right.phase
    && left.beatClass === right.beatClass
    && left.canonicalHead === right.canonicalHead
    && left.dialogueHead === right.dialogueHead;
}

interface DurableHouseBeatInput {
  actorCoordinate: HouseSummaryActorCoordinate;
  phase: Phase;
  beatClass: HouseBeatClass;
  roundMilestone: boolean;
}

interface DurablePhaseTurnInput extends DurableTurnIntentInput {
  houseBeat?: DurableHouseBeatInput;
  retrospectiveInput?: RetrospectiveInputV1;
}

export class GameRunner {
  private readonly bus = new GameEventBus();
  private gameState: GameState;
  private readonly machine: ReturnType<typeof createPhaseMachine>;
  private readonly config: GameConfig;
  private readonly agents: Map<UUID, IAgent>;
  private logger: TranscriptLogger;
  private contextBuilder: ContextBuilder;
  private diaryRoom: DiaryRoom;
  private readonly houseInterviewer: IHouseInterviewer;
  private readonly formatKernelState: FormatKernelState = {
    offeredFormats: null,
    selectedFormat: null,
    pressure: null,
    lastSelectedFormat: null,
  };
  private readonly durableEventSink?: GameRunnerOptions["durableEventSink"];
  private readonly durableCheckpointSink?: GameRunnerOptions["durableCheckpointSink"];
  private readonly beforeAcceptedCommit?: GameRunnerOptions["beforeAcceptedCommit"];
  private readonly onDecisionRepair?: GameRunnerOptions["onDecisionRepair"];
  private readonly tokenTracker?: TokenTracker;
  private readonly resumeFrom?: GameRunnerOptions["resumeFrom"];
  private readonly random?: () => number;
  private readonly durableTurnStore?: DurableGameTurnStore;
  private readonly prepareVisualTurn?: GameRunnerOptions["prepareVisualTurn"];
  private readonly prepareVisualBoundary?: GameRunnerOptions["prepareVisualBoundary"];
  private readonly prepareCommitContinuity?: GameRunnerOptions["prepareCommitContinuity"];
  private durableTurnSnapshot: DurableGameTurnSnapshotV1 | null = null;
  private frozenRetrospective: FrozenRetrospectiveGame | null = null;
  private readonly retrospectiveCancellation = new AbortController();
  private readonly localDialogueAnchors = new Map<number, number>();
  private agentsStarted = false;
  private durablePreparation: Promise<void> | null = null;
  private streamListener?: (event: GameStreamEvent) => void;
  private readonly canonicalEventListeners = new Set<CanonicalEventListener>();
  private flushedCanonicalSequence = 0;
  private terminalStreamReleased = false;
  private terminalOutcomeDurablyAccepted = false;
  private readonly writtenCheckpointKeys = new Set<string>();
  private readonly houseSummaryTelemetry: HouseSummaryPhaseTelemetry[] = [];
  private houseNarrativeContinuity: HouseNarrativeContinuityV2;
  /** Mingle room messages keyed by recipient */
  private mingleInbox = new Map<UUID, Array<{ from: string; text: string }>>();
  /** Optional dense embeddings keyed by dialogue entrySequence */
  private readonly memoryEmbeddings = new Map<number, readonly number[]>();
  /** Optional dense query embeddings keyed by contestant actorId for passive RecallPlan ranking */
  private readonly actorQueryEmbeddings = new Map<UUID, readonly number[]>();
  /** Optional frozen document-vector sequence allowlists keyed by contestant actorId */
  private readonly actorAllowedEmbeddedSequences = new Map<UUID, readonly number[]>();
  /** Ordered list of eliminated player names */
  private readonly eliminationOrder: string[] = [];
  /** Canonical player IDs in elimination order, independent of display names. */
  private readonly eliminationOrderPlayerIds: UUID[] = [];
  /** When true, the game loop will exit at the next phase boundary. */
  private _aborted = false;
  /** Total number of players at game start */
  private readonly totalPlayerCount: number;
  /** Accusations stored for the defense phase */
  private readonly _currentAccusations = new Map<UUID, { accuserId: UUID; accuserName: string; text: string }>();

  constructor(
    agents: IAgent[],
    config: GameConfig,
    houseInterviewer?: IHouseInterviewer,
    options: GameRunnerOptions = {},
  ) {
    const scaledMaxRounds = computeMaxRounds(agents.length);
    const maxRounds = options.maxRoundsMode === "exact"
      ? config.maxRounds
      : Math.max(config.maxRounds, scaledMaxRounds);
    this.totalPlayerCount = agents.length;
    this.agents = new Map(agents.map((a) => [a.id, a]));
    const gameStateOptions = options.gameId ? { gameId: options.gameId } : {};
    this.resumeFrom = options.resumeFrom ?? options.durableUpgradeFrom;
    this.gameState = this.resumeFrom
      ? GameState.fromCanonicalEvents(this.resumeFrom.canonicalEvents)
      : new GameState(agents.map((a) => ({ id: a.id, name: a.name, ...(a.gender !== undefined && { gender: a.gender }) })), {
          ...gameStateOptions,
          formatManifest: resolveFormatManifest(config.formatManifest),
          empowerRevoteVersion: config.empowerRevoteVersion,
          gameSchemaVersion: config.gameSchemaVersion,
        });
    this.houseNarrativeContinuity = createEmptyHouseNarrativeContinuity(this.gameState.gameId);
    this.config = {
      ...config,
      conversationPolicy: conversationPolicy(config.conversationPolicy),
      maxRounds,
      formatManifest: [...this.gameState.formatManifest],
      empowerRevoteVersion: this.gameState.empowerRevoteVersion,
      gameSchemaVersion: this.gameState.gameSchemaVersion,
      ...(this.gameState.gameSchemaVersion >= 2 && {decisionContractVersion: resolveInfluenceGameDecisionVersion(this.gameState.gameSchemaVersion, config.decisionContractVersion ?? 3)}),
    };
    this.random = options.random;
    if (this.resumeFrom) {
      for (const event of this.resumeFrom.canonicalEvents) {
        if (event.type !== "player.eliminated") continue;
        this.eliminationOrderPlayerIds.push(event.payload.playerId);
        this.eliminationOrder.push(event.payload.playerName);
      }
      this.hydrateFormatKernelStateFromEvents(
        this.resumeFrom.canonicalEvents,
        this.resumeFrom.actorCoordinate,
      );
    }
    this.machine = createPhaseMachine();
    this.houseInterviewer = houseInterviewer ?? new TemplateHouseInterviewer();
    if (options.durableTurnStore && (options.durableEventSink || options.durableCheckpointSink || options.resumeFrom)) {
      throw new Error(
        "durableTurnStore replaces phase-boundary resume, durableEventSink, and durableCheckpointSink",
      );
    }
    this.durableTurnStore = options.durableTurnStore;
    if ((options.prepareVisualTurn || options.prepareVisualBoundary) && !options.durableTurnStore) {
      throw new Error("Visual Mode requires durable turn authority");
    }
    this.prepareVisualTurn = options.prepareVisualTurn;
    this.prepareVisualBoundary = options.prepareVisualBoundary;
    this.prepareCommitContinuity = options.prepareCommitContinuity;
    this.durableEventSink = options.durableEventSink;
    this.durableCheckpointSink = options.durableCheckpointSink;
    this.beforeAcceptedCommit = options.beforeAcceptedCommit;
    this.onDecisionRepair = options.onDecisionRepair;
    this.tokenTracker = options.tokenTracker;
    if (this.resumeFrom) {
      this.flushedCanonicalSequence = this.resumeFrom.lastEventSequence;
      this.writtenCheckpointKeys.add(`initial:${this.flushedCanonicalSequence}`);
      this.writtenCheckpointKeys.add(`phase_boundary:${this.flushedCanonicalSequence}`);
      const parsedHouseContinuity = parseHouseNarrativeContinuity(
        this.resumeFrom.houseNarrativeContinuityCapsule,
      );
      if (parsedHouseContinuity.status !== "valid"
          || parsedHouseContinuity.value.gameId !== this.gameState.gameId) {
        throw new Error("Resume House narrative continuity is invalid or belongs to another game.");
      }
      this.houseNarrativeContinuity = parsedHouseContinuity.value;
      if (this.resumeFrom.tokenCostCursor) {
        this.tokenTracker?.loadCursor(this.resumeFrom.tokenCostCursor);
      }
      if (this.resumeFrom.currentAccusations) {
        this.hydrateCurrentAccusations(this.resumeFrom.currentAccusations);
      }
    }

    // Initialize extracted modules
    this.logger = new TranscriptLogger(this.gameState);
    if (this.resumeFrom) {
      this.logger.seed(this.resumeFrom.transcriptReplay);
      for (const entry of this.resumeFrom.transcriptReplay) if (entry.entrySequence !== undefined) {
        this.localDialogueAnchors.set(entry.entrySequence, this.resumeFrom.lastEventSequence);
      }
      hydrateMingleInboxFromReplay(this.mingleInbox, this.resumeFrom.mingleInboxReplay);
      const canonicalHead = this.gameState.getCanonicalEvents().at(-1)?.sequence ?? 0;
      const dialogueHead = this.logger.transcript.reduce(
        (head, entry) => Math.max(head, entry.entrySequence ?? 0),
        0,
      );
      this.houseNarrativeContinuity.examinedCanonicalHead = Math.max(
        this.houseNarrativeContinuity.examinedCanonicalHead,
        canonicalHead,
      );
      this.houseNarrativeContinuity.examinedDialogueHead = Math.max(
        this.houseNarrativeContinuity.examinedDialogueHead,
        dialogueHead,
      );
    }
    this.contextBuilder = new ContextBuilder(
      this.gameState,
      this.logger,
      this.mingleInbox,
      this.totalPlayerCount,
    );
    // Format pressure must attach after ContextBuilder exists so resumed pick/mingle/resolve
    // contexts see the same event-derived card as a live game.
    if (this.formatKernelState.pressure) {
      this.contextBuilder.currentFormatPressure = this.formatKernelState.pressure;
    }
    this.diaryRoom = new DiaryRoom(
      this.gameState,
      this.logger,
      this.contextBuilder,
      this.agents,
      this.config,
      this.houseInterviewer,
      this.beforeAcceptedCommit,
    );
    if (this.durableEventSink) {
      this.logger.beginStreamBuffering();
    }
  }

  get transcriptLog(): readonly TranscriptEntry[] {
    return this.logger.transcript;
  }

  /** Content-free per-boundary House summary provider/cadence telemetry. */
  get houseSummaryPhaseTelemetry(): readonly HouseSummaryPhaseTelemetry[] {
    return this.houseSummaryTelemetry;
  }

  get diaryLog(): ReadonlyArray<{ round: number; precedingPhase: Phase; agentId: UUID; agentName: string; question: string; answer: string }> {
    return this.diaryRoom.diaryEntries;
  }

  get thinkingLog(): ReadonlyArray<{ round: number; phase: Phase; agentId: UUID; agentName: string; text: string }> {
    return this.diaryRoom.thinkingEntries;
  }

  /** Register a listener for real-time game events (for WebSocket streaming). */
  setStreamListener(listener: (event: GameStreamEvent) => void): void {
    this.streamListener = listener;
    this.logger.setStreamListener(listener);
  }

  /** Attach or refresh dense dialogue embeddings keyed by transcript `entrySequence`. */
  setMemoryEmbeddings(embeddingsBySequence: ReadonlyMap<number, readonly number[]>): void {
    for (const [seq, vec] of embeddingsBySequence) {
      this.memoryEmbeddings.set(seq, vec);
    }
    this.contextBuilder.setMemoryEmbeddings(embeddingsBySequence);
  }

  /** Sorted canonical `entrySequence` IDs currently backed by dense document vectors in memory. */
  getMemoryEmbeddingSequences(): number[] {
    return [...this.memoryEmbeddings.keys()].sort((a, b) => a - b);
  }

  /** Union of canonical `entrySequence` IDs required by restored continuity capsules for the active turn. */
  getRequiredPassiveEmbeddedSequences(): Set<number> {
    const out = new Set<number>();
    for (const seqs of this.actorAllowedEmbeddedSequences.values()) {
      for (const seq of seqs) out.add(seq);
    }
    return out;
  }

  /** Attach or clear an actor's frozen document-vector sequence allowlist. */
  setActorAllowedEmbeddedSequences(
    actorId: UUID,
    sequences: readonly number[] | null | undefined,
  ): void {
    if (Array.isArray(sequences)) {
      this.actorAllowedEmbeddedSequences.set(actorId, [...sequences]);
    } else {
      this.actorAllowedEmbeddedSequences.delete(actorId);
    }
    this.contextBuilder.setActorAllowedEmbeddedSequences(actorId, sequences);
  }

  /** Attach or clear an actor's dense query embedding for passive `RecallPlan` hybrid scoring. */
  setActorQueryEmbedding(actorId: UUID, embedding: readonly number[] | null): void {
    if (embedding) this.actorQueryEmbeddings.set(actorId, embedding);
    else this.actorQueryEmbeddings.delete(actorId);
    this.contextBuilder.setActorQueryEmbedding(actorId, embedding);
  }

  /**
   * Build deterministic, typed passive-recall query strings for each active contestant/juror
   * from board roles, shared alliances, typed belief stances, and recent room/public dialogue.
   */
  getPassiveRecallQueriesByActor(): ReadonlyMap<
    UUID,
    { round: number; phase: Phase; queryText: string }
  > {
    return this.buildPassiveRecallQueriesForContext(
      this.gameState,
      this.logger,
      this.contextBuilder,
      this.agents,
    );
  }

  private buildPassiveRecallQueriesForContext(
    gameState: GameState,
    logger: TranscriptLogger,
    contextBuilder: ContextBuilder,
    agents: ReadonlyMap<UUID, IAgent>,
  ): ReadonlyMap<UUID, { round: number; phase: Phase; queryText: string }> {
    const out = new Map<UUID, { round: number; phase: Phase; queryText: string }>();
    const activeIds = new Set<UUID>([
      ...gameState.getAlivePlayerIds(),
      ...contextBuilder.getActiveJury().map((j) => j.playerId),
    ]);
    const phase = logger.transcript.at(-1)?.phase ?? Phase.LOBBY;
    const round = gameState.round;
    const aliveIds = new Set<UUID>(gameState.getAlivePlayerIds());

    const finalistIds =
      gameState.endgameStage === "judgment" ? gameState.getAlivePlayerIds() : [];

    for (const actorId of activeIds) {
      const agent = agents.get(actorId);
      const continuity = agent?.getRecallContinuitySnapshot?.();
      const baseCtx = contextBuilder.buildPassiveRecallContextInputs(actorId);
      const segments: string[] = [`R${round} ${phase}`];

      if (baseCtx.empoweredId) {
        segments.push(`empowered ${gameState.getPlayerName(baseCtx.empoweredId)}`);
      }
      for (const cid of baseCtx.councilCandidates ?? []) {
        segments.push(`council ${gameState.getPlayerName(cid)}`);
      }
      for (const fid of finalistIds) {
        segments.push(`finalist ${gameState.getPlayerName(fid)}`);
      }
      if (baseCtx.allianceContext) {
        for (const alliance of baseCtx.allianceContext.activeAlliances) {
          segments.push(`alliance ${alliance.name} ${alliance.memberNames.join(" ")}`);
        }
      }
      if (continuity) {
        if (continuity.beliefLedger.posture) {
          segments.push(`posture ${continuity.beliefLedger.posture}`);
        }
        for (const entry of continuity.beliefLedger.entries) {
          if (!aliveIds.has(entry.targetPlayerId)) continue;
          if (entry.stance !== "neutral") {
            segments.push(`${entry.stance} ${entry.targetPlayerName}`);
          }
        }
      }
      for (const hot of (baseCtx.mingleMessages ?? []).slice(-3)) {
        segments.push(`${hot.from}: ${hot.text}`);
      }
      for (const pub of (baseCtx.publicTranscriptContext ?? []).slice(-3)) {
        segments.push(`${pub.from}: ${pub.text}`);
      }
      segments.push("promise deal commitment alliance target vote");

      const queryText = segments.join(" | ").slice(0, 1200).trim();
      if (queryText.length > 0) {
        out.set(actorId, { round, phase, queryText });
      }
    }
    return out;
  }

  /**
   * Publish the terminal stream only after the caller has durably settled the
   * completed game. Durable runs retain jury/finale events until this boundary
   * so a failed settlement cannot reveal an outcome the read models still hold
   * as non-final.
   */
  releaseTerminalStream(): void {
    if (!this.durableEventSink || this.terminalStreamReleased) return;
    this.terminalStreamReleased = true;
    this.logger.flushStreamBuffer();
    const winner = this.gameState.getWinner();
    this.logger.emitStream({
      type: "game_over",
      winner: winner?.id,
      winnerName: winner?.name,
      totalRounds: this.gameState.round,
    });
  }

  /** Register a listener for canonical accepted domain events. */
  setCanonicalEventListener(listener: CanonicalEventListener): () => void {
    if (!this.durableTurnStore) {
      return this.gameState.subscribeCanonicalEvents(listener, { replayExisting: true });
    }
    this.canonicalEventListeners.add(listener);
    for (const event of this.gameState.getCanonicalEvents()) listener(structuredClone(event));
    return () => this.canonicalEventListeners.delete(listener);
  }

  /** Read the canonical accepted domain events emitted so far. */
  getCanonicalEvents(): readonly CanonicalGameEvent[] {
    return this.gameState.getCanonicalEvents();
  }

  /** Read the live domain projection used by replay parity tests. */
  getDomainProjection(): CanonicalGameProjection {
    return this.gameState.getDomainProjection();
  }

  /** Get a snapshot of the current game state (for late-joining observers). */
  getStateSnapshot(): GameStateSnapshot {
    const allPlayers = this.gameState.getAllPlayers();
    return {
      gameId: this.gameState.gameId,
      round: this.gameState.round,
      alivePlayers: allPlayers
        .filter((p) => p.status === PlayerStatus.ALIVE)
        .map((p) => ({ id: p.id, name: p.name, shielded: p.shielded })),
      eliminatedPlayers: allPlayers
        .filter((p) => p.status === PlayerStatus.ELIMINATED)
        .map((p) => ({ id: p.id, name: p.name })),
      transcript: [...this.logger.transcript],
    };
  }

  /** Signal the game to stop at the next phase boundary. */
  abort(): void {
    this.retrospectiveCancellation.abort(new Error("Game run aborted"));
    this._aborted = true;
  }

  /** Whether the runner has been asked to stop before normal completion. */
  get aborted(): boolean {
    return this._aborted;
  }

  // ---------------------------------------------------------------------------
  // Main entry point
  // ---------------------------------------------------------------------------

  /**
   * Establish durable execution authority before background work begins.
   * Repeated and concurrent calls share the same initialization attempt, and
   * the explicit roster bootstrap is committed before this method returns.
   */
  async prepareDurableExecution(): Promise<void> {
    if (!this.durableTurnStore) {
      throw new Error("prepareDurableExecution requires a durable turn store");
    }
    if (this.durablePreparation) return this.durablePreparation;
    const preparation = this.prepareDurableExecutionInternal();
    this.durablePreparation = preparation;
    try {
      await preparation;
    } catch (error) {
      if (this.durablePreparation === preparation) this.durablePreparation = null;
      throw error;
    }
  }

  private startAgentsForGame(): void {
    if (this.agentsStarted) return;
    const players = this.gameState.getAllPlayers().map((player) => ({
      id: player.id,
      name: player.name,
      gender: player.gender,
    }));
    for (const agent of this.agents.values()) {
      agent.onGameStart(this.gameState.gameId, players);
    }
    this.agentsStarted = true;
  }

  private async prepareDurableExecutionInternal(): Promise<void> {
    const store = this.durableTurnStore;
    if (!store) throw new Error("Durable execution preparation requires a turn store");

    if (!this.durableTurnSnapshot) {
      const durable = await store.load(this.gameState.gameId);
      if (durable) {
        this.durableTurnSnapshot = structuredClone(durable);
        if (durable.canonicalEvents.length > 0) {
          this.installDurableSnapshot(durable, { publish: false });
        } else if (
          durable.execution.cursor.kind !== "rules"
          || durable.execution.cursor.operation !== "bootstrap_roster"
        ) {
          throw new Error("Empty durable game frontier is not at bootstrap_roster");
        }
      }
    }

    this.startAgentsForGame();

    if (!this.durableTurnSnapshot) {
      if (this.resumeFrom && this.durableTurnStore) {
        const upgradeActor = createActor(this.machine, {
          input: {
            gameId: this.gameState.gameId,
            playerIds: this.gameState.getAllPlayers().map((player) => player.id),
            maxRounds: this.config.maxRounds,
          },
        });
        upgradeActor.start();
        try {
          await this.hydratePhaseActorForResume(
            upgradeActor,
            this.resumeFrom.actorCoordinate,
          );
          this.durableTurnSnapshot = await store.initialize({
            version: 1,
            gameId: this.gameState.gameId,
            xstateSnapshot: toDurableJsonObject(upgradeActor.getPersistedSnapshot()),
            cursor: {
              version: 1,
              kind: "phase_enter",
              actor: this.resumeFrom.actorCoordinate,
            },
            playerContinuityCapsules: [...(this.resumeFrom.playerContinuityCapsules ?? [])]
              .map((capsule) => structuredClone(capsule)),
            houseNarrativeContinuity: structuredClone(
              this.resumeFrom.houseNarrativeContinuityCapsule,
            ),
            canonicalEvents: this.resumeFrom.canonicalEvents.map((event) => structuredClone(event)),
            transcriptEntries: this.resumeFrom.transcriptReplay.map((entry) => structuredClone(entry)),
          });
          this.installDurableSnapshot(this.durableTurnSnapshot, { publish: false });
        } finally {
          upgradeActor.stop();
        }
      }
    }

    if (!this.durableTurnSnapshot) {
      const players = this.gameState.getAllPlayers().map((player) => ({
        id: player.id,
        name: player.name,
      }));
      const bootstrapActor = createActor(this.machine, {
        input: {
          gameId: this.gameState.gameId,
          playerIds: players.map((player) => player.id),
          maxRounds: this.config.maxRounds,
        },
      });
      bootstrapActor.start();
      try {
        bootstrapActor.send({ type: "PHASE_COMPLETE" });
        await this.tickPhaseActor();
        this.durableTurnSnapshot = await store.initialize({
          version: 1,
          gameId: this.gameState.gameId,
          xstateSnapshot: toDurableJsonObject(bootstrapActor.getPersistedSnapshot()),
          cursor: { version: 1, kind: "rules", operation: "bootstrap_roster" },
          playerContinuityCapsules: capturePlayerContinuity(this.agents),
          houseNarrativeContinuity: structuredClone(this.houseNarrativeContinuity),
          canonicalEvents: [],
          transcriptEntries: [],
        });
      } finally {
        bootstrapActor.stop();
      }
    }

    if (
      this.durableTurnSnapshot.execution.cursor.kind === "rules"
      && this.durableTurnSnapshot.execution.cursor.operation === "bootstrap_roster"
    ) {
      await this.commitDurableRosterBootstrap();
    }
  }

  async run(): Promise<{
    winner?: UUID;
    winnerName?: string;
    rounds: number;
    transcript: TranscriptEntry[];
    eliminationOrder: string[];
    rankedPlayerIds: UUID[];
  }> {
    const gameId = this.gameState.gameId;
    let allPlayers = this.gameState.getAllPlayers().map((p) => ({ id: p.id, name: p.name }));

    await this.flushDurableEvents({
      continueBuffering: true,
      checkpointKind: "initial",
      phase: Phase.INIT,
    });

    if (!this.durableTurnStore) this.startAgentsForGame();

    if (this.durableTurnStore) {
      await this.prepareDurableExecution();
      allPlayers = this.gameState.getAllPlayers().map((player) => ({
        id: player.id,
        name: player.name,
      }));
    }

    if (!this.durableTurnStore && this.resumeFrom?.playerContinuityCapsules?.length) {
      const livingPlayerNames = this.gameState.getAlivePlayers().map((player) => player.name);
      for (const capsule of this.resumeFrom.playerContinuityCapsules) {
        const agent = this.agents.get(capsule.playerId);
        if (!agent?.restoreContinuityCapsule) {
          throw new Error(`Missing agent for continuity capsule ${capsule.playerName}/${capsule.playerId}`);
        }
        agent.restoreContinuityCapsule(capsule, { livingPlayerNames });
      }
    }

    if (this.durableTurnStore) {
      await this.runDurableGameLoop();
    } else {
      const actor = createActor(this.machine, {
        input: {
          gameId,
          playerIds: allPlayers.map((player) => player.id),
          maxRounds: this.config.maxRounds,
        },
      });
      actor.start();
      try {
        await this.runGameLoop(actor);
      } finally {
        actor.stop();
      }
    }
    this.bus.complete();

    if (this._aborted && (this.durableEventSink || this.durableTurnStore)) {
      this.logger.dropStreamBuffer();
      throw new Error("Game run aborted");
    }

    await this.flushDurableEvents({
      continueBuffering: false,
      releaseStream: false,
      checkpointKind: "terminal",
      phase: Phase.END,
    });

    const winner = this.gameState.getWinner();
    const finalistIds = this.gameState.getAllPlayers()
      .filter((player) => player.status === PlayerStatus.ALIVE && player.id !== winner?.id)
      .map((player) => player.id);
    const rankedPlayerIds = [
      ...(winner ? [winner.id] : []),
      ...finalistIds,
      ...[...this.eliminationOrderPlayerIds].reverse(),
    ];
    if (!this.durableEventSink && !this.durableTurnStore) {
      this.logger.emitStream({
        type: "game_over",
        winner: winner?.id,
        winnerName: winner?.name,
        totalRounds: this.gameState.round,
      });
    }
    return {
      winner: winner?.id,
      winnerName: winner?.name,
      rounds: this.gameState.round,
      transcript: this.logger.transcript,
      eliminationOrder: [...this.eliminationOrder],
      rankedPlayerIds,
    };
  }

  // ---------------------------------------------------------------------------
  // Game loop
  // ---------------------------------------------------------------------------

  private buildPhaseRunnerContext(): PhaseRunnerContext {
    return {
      gameState: this.gameState,
      agents: this.agents,
      config: this.config,
      logger: this.logger,
      contextBuilder: this.contextBuilder,
      diaryRoom: this.diaryRoom,
      houseInterviewer: this.houseInterviewer,
      mingleInbox: this.mingleInbox,
      formatKernelState: this.formatKernelState,
      eliminationOrder: this.eliminationOrder,
      eliminationOrderPlayerIds: this.eliminationOrderPlayerIds,
      beforeAcceptedCommit: this.beforeAcceptedCommit,
      onDecisionRepair: this.onDecisionRepair,
      random: this.random,
    };
  }

  private async flushDurableEvents(options: {
    continueBuffering: boolean;
    releaseStream?: boolean;
    checkpointKind?: GameCheckpointKind;
    phase?: Phase;
    phaseActor?: PhaseActor;
  }): Promise<void> {
    if (!this.durableEventSink) return;

    const pendingEvents = this.gameState
      .getCanonicalEvents()
      .filter((event) => event.sequence > this.flushedCanonicalSequence);
    const acceptsTerminalOutcome = pendingEvents.some(
      (event) => event.type === "jury.winner_determined",
    );
    const releaseStream = options.releaseStream !== false
      && !this.terminalOutcomeDurablyAccepted
      && !acceptsTerminalOutcome;

    try {
      if (pendingEvents.length > 0) {
        await this.durableEventSink(pendingEvents);
        this.flushedCanonicalSequence = pendingEvents[pendingEvents.length - 1]!.sequence;
        if (acceptsTerminalOutcome) {
          this.terminalOutcomeDurablyAccepted = true;
        }
      }
      const checkpointedStreamBuffer = releaseStream && options.checkpointKind
        ? this.logger.takeStreamBufferForCheckpoint()
        : null;
      if (options.checkpointKind) {
        await this.writeCheckpoint(options.checkpointKind, options.phase, options.phaseActor);
      }
      if (releaseStream) {
        if (checkpointedStreamBuffer) {
          this.logger.releaseCheckpointedStreamBuffer(checkpointedStreamBuffer);
        } else {
          this.logger.flushStreamBuffer();
        }
      }
      if (options.continueBuffering && releaseStream) {
        this.logger.beginStreamBuffering();
      }
    } catch (error) {
      this.logger.dropStreamBuffer();
      throw error;
    }
  }

  private hydrateCurrentAccusations(capsule: CurrentAccusationsAccumulatorV1): void {
    if (capsule.version !== 1) {
      throw new Error("Phase-boundary resume currentAccusations capsule has unsupported version");
    }
    if (capsule.boundary.boundarySequence !== this.resumeFrom?.lastEventSequence) {
      throw new Error("Phase-boundary resume currentAccusations boundary does not match resume event head");
    }
    const alivePlayerIds = new Set(this.gameState.getAlivePlayers().map((player) => player.id));
    this._currentAccusations.clear();
    for (const item of capsule.items) {
      if (!alivePlayerIds.has(item.targetId) || !alivePlayerIds.has(item.accuserId)) {
        throw new Error("Phase-boundary resume currentAccusations references a non-active player");
      }
      if (item.accusation.trim().length === 0) {
        throw new Error("Phase-boundary resume currentAccusations contains an empty accusation");
      }
      this._currentAccusations.set(item.targetId, {
        accuserId: item.accuserId,
        accuserName: item.accuserName,
        text: item.accusation,
      });
    }
  }

  /**
   * Reconstruct format-kernel runtime state for resume.
   * Anti-repeat history always comes from durable format.selected evidence.
   * Active menu/selection/pressure are restored only for format phase-entry targets.
   */
  private hydrateFormatKernelStateFromEvents(
    events: readonly CanonicalGameEvent[],
    actorCoordinate: string,
  ): void {
    if (isFormatResumeCoordinate(actorCoordinate)) {
      const reason = validateFormatResumePrerequisites(actorCoordinate, events);
      if (reason) {
        throw new Error(`Phase-boundary resume rejected format prefix: ${reason}`);
      }
    }
    const hydrated = buildFormatKernelStateForResume({
      actorCoordinate,
      canonicalEvents: events,
      getPlayerName: (id) => this.gameState.getPlayerName(id),
    });
    this.formatKernelState.offeredFormats = hydrated.offeredFormats;
    this.formatKernelState.selectedFormat = hydrated.selectedFormat;
    this.formatKernelState.pressure = hydrated.pressure;
    this.formatKernelState.lastSelectedFormat = hydrated.lastSelectedFormat;
  }

  private buildCurrentAccusationsPayload(
    boundary: CheckpointBoundaryIdentityV1,
  ): CurrentAccusationsAccumulatorV1 {
    const items: CurrentAccusationRecordV1[] = [...this._currentAccusations.entries()]
      .map(([targetId, accusation]) => ({
        targetId,
        targetName: this.gameState.getPlayerName(targetId),
        accuserId: accusation.accuserId,
        accuserName: accusation.accuserName,
        accusation: accusation.text,
      }))
      .sort((left, right) => left.targetId.localeCompare(right.targetId));
    return buildCurrentAccusationsAccumulator({ boundary, items });
  }

  private buildPhaseBoundaryAccumulators(boundary: CheckpointBoundaryIdentityV1): AccumulatorEntryV1[] {
    const mingleInboxSize = [...this.mingleInbox.values()].reduce((sum, inbox) => sum + inbox.length, 0);
    const streamBufferDrained = this.logger.isStreamBufferEmpty();
    const accusationsSize = this._currentAccusations.size;

    return requiredPhaseBoundaryAccumulatorIds().map((id) => {
      switch (id) {
        case "mingleInbox":
          return mingleInboxSize === 0
            ? { id, status: "empty" as const, proof: accumulatorProof("empty_at_boundary", "no mingle inbox messages at boundary") }
            : { id, status: "blocked" as const };
        case "transcriptStreamBuffer":
          return streamBufferDrained
            ? { id, status: "drained" as const, proof: accumulatorProof("drained_at_boundary", "stream buffer flushed before checkpoint") }
            : { id, status: "blocked" as const };
        case "currentAccusations":
          return accusationsSize === 0
            ? { id, status: "empty" as const, proof: accumulatorProof("empty_at_boundary", "no active accusations at boundary") }
            : {
                id,
                status: "captured" as const,
                proof: accumulatorProof("captured_at_boundary", "structured current accusations captured for tribunal defense"),
                payload: this.buildCurrentAccusationsPayload(boundary),
              };
        default:
          return { id, status: "malformed" as const };
      }
    });
  }

  private buildTranscriptReplay(): NonNullable<GameCheckpointCapsule["transcriptReplay"]> {
    return {
      version: 2,
      entries: this.logger.transcript.map((entry) => {
        const safeEntry = { ...entry };
        delete safeEntry.thinking;
        delete safeEntry.reasoningContext;
        return structuredClone(safeEntry) as TranscriptEntry;
      }),
    };
  }

  /**
   * Product-dialogue-only projection for checkpoint-aligned durable watermarking.
   * Diary/thinking and any row without a positive entrySequence are excluded.
   */
  private buildProductDialogueProjection(): TranscriptEntry[] {
    return this.logger.transcript
      .filter(
        (entry) =>
          typeof entry.entrySequence === "number" &&
          entry.entrySequence >= 1 &&
          (entry.scope === "public" ||
            entry.scope === "mingle" ||
            entry.scope === "huddle" ||
            entry.scope === "whisper" ||
            entry.scope === "system"),
      )
      .map((entry) => {
        const safeEntry = { ...entry };
        delete safeEntry.thinking;
        delete safeEntry.reasoningContext;
        return structuredClone(safeEntry) as TranscriptEntry;
      });
  }

  private phaseForActorCoordinate(coordinate: string): Phase | undefined {
    switch (coordinate) {
      case "introduction":
        return Phase.INTRODUCTION;
      case "lobby":
      case "reckoning_lobby":
      case "tribunal_lobby":
        return Phase.LOBBY;
      case "mingle_i":
        return Phase.MINGLE_I;
      case "pre_vote_huddle":
        return Phase.PRE_VOTE_HUDDLE;
      case "vote":
      case "empower_runoff":
      case "reckoning_vote":
      case "tribunal_vote":
        return Phase.VOTE;
      case "format_menu":
        return Phase.FORMAT_MENU;
      case "format_pick":
        return Phase.FORMAT_PICK;
      case "format_mingle":
        return Phase.FORMAT_MINGLE;
      case "format_resolve":
      case "safety_bounce":
        return Phase.FORMAT_RESOLVE;
      case "post_vote_mingle":
        return Phase.POST_VOTE_MINGLE;
      case "power":
        return Phase.POWER;
      case "reveal":
        return Phase.REVEAL;
      case "pre_council_huddle":
        return Phase.PRE_COUNCIL_HUDDLE;
      case "council":
        return Phase.COUNCIL;
      case "reckoning_plea":
        return Phase.PLEA;
      case "tribunal_accusation":
        return Phase.ACCUSATION;
      case "tribunal_defense":
        return Phase.DEFENSE;
      case "judgment_opening":
        return Phase.OPENING_STATEMENTS;
      case "judgment_jury_questions":
        return Phase.JURY_QUESTIONS;
      case "judgment_closing":
        return Phase.CLOSING_ARGUMENTS;
      case "judgment_jury_vote":
        return Phase.JURY_VOTE;
      default:
        return undefined;
    }
  }

  private async writeCheckpoint(
    kind: GameCheckpointKind,
    phase?: Phase,
    phaseActor?: PhaseActor,
  ): Promise<void> {
    if (!this.durableCheckpointSink) return;

    const canonicalEvents = this.gameState.getCanonicalEvents();
    const lastEvent = canonicalEvents.findLast((event) => event.sequence <= this.flushedCanonicalSequence);
    const checkpointPhase = phase ?? lastEvent?.phase ?? Phase.INIT;
    const actorSnapshot = phaseActor?.getSnapshot();
    const actorCoordinate = actorSnapshot ? String(actorSnapshot.value) : "none";
    const checkpointKey = `${kind}:${this.flushedCanonicalSequence}:${actorCoordinate}`;
    if (this.writtenCheckpointKeys.has(checkpointKey)) return;

    const projection = this.getDomainProjection();
    const allPlayers = this.gameState.getAllPlayers();
    const alivePlayerCount = allPlayers.filter((player) => player.status === PlayerStatus.ALIVE).length;
    const eliminatedPlayerCount = allPlayers.length - alivePlayerCount;

    const aliveAgents = this.gameState.getAlivePlayers()
      .map((player) => this.agents.get(player.id))
      .filter((agent): agent is IAgent => agent != null);
    const playerContinuityCapsules: PlayerContinuityCapsule[] = [];
    for (const ag of aliveAgents) {
      const partial = ag.getContinuityCapsule?.() ?? null;
      if (partial) {
        playerContinuityCapsules.push({
          playerId: ag.id,
          playerName: ag.name,
          ...partial,
        });
      }
    }
    let tokenCursor = this.tokenTracker?.toCursor() ?? null;
    const transcriptEntryCount = this.logger.transcript.length;
    const hasRuntimeSnapshot = phaseActor != null && kind === "phase_boundary";

    const boundaryCertificate: BoundaryCertificate = {
      gameId: this.gameState.gameId,
      boundarySequence: this.flushedCanonicalSequence,
      checkpointReason: kind,
      phase: checkpointPhase,
      round: this.gameState.round,
      eventCommitReceipt: null,
      noPendingEffectsAsserted: true,
    };

    let runtimeSnapshot: RuntimeSnapshotV1 | null = null;
    if (hasRuntimeSnapshot) {
      if (!actorSnapshot) {
        throw new Error("Phase-boundary checkpoint missing phase actor snapshot");
      }
      const boundary = createEngineBoundaryPlaceholder({
        boundarySequence: this.flushedCanonicalSequence,
        checkpointKind: kind,
        phase: checkpointPhase,
        round: this.gameState.round,
      });
      tokenCursor = tokenCursor ? { ...tokenCursor, boundary } : null;
      const actorWitness = buildActorWitness({
        boundary,
        actorCoordinate: String(actorSnapshot.value),
        actorStatus: actorSnapshot.status === "done" ? "done" : "active",
        round: this.gameState.round,
        phase: checkpointPhase,
        alivePlayerIds: this.gameState.getAlivePlayers().map((player) => player.id),
      });
      const accumulatorRegistry = buildPhaseAccumulatorRegistry({
        boundary,
        entries: this.buildPhaseBoundaryAccumulators(boundary),
      });
      const transcriptWatermark = buildTranscriptWatermark({
        boundary,
        lastCanonicalSequence: this.flushedCanonicalSequence,
        entryCount: transcriptEntryCount,
        boundaryDigest: `transcript-boundary:${this.flushedCanonicalSequence}:${transcriptEntryCount}`,
      });
      runtimeSnapshot = buildRuntimeSnapshotV1({
        boundary,
        actorWitness,
        accumulatorRegistry,
        transcriptWatermark,
      });
    }

    const transcriptCursor = runtimeSnapshot
      ? {
          entries: transcriptEntryCount,
          version: 1,
          durableBoundary: true,
          boundaryDigest: runtimeSnapshot.transcriptWatermark.boundaryDigest,
          lastCanonicalSequence: this.flushedCanonicalSequence,
        }
      : { entries: transcriptEntryCount };

    await this.durableCheckpointSink({
      gameId: this.gameState.gameId,
      lastEventSequence: this.flushedCanonicalSequence,
      checkpointKind: kind,
      phase: checkpointPhase,
      round: this.gameState.round,
      eventCount: canonicalEvents.length,
      projection,
      state: {
        gameId: this.gameState.gameId,
        round: this.gameState.round,
        alivePlayerCount,
        eliminatedPlayerCount,
      },
      projectionSummary: {
        gameId: projection.gameId,
        lastSequence: projection.lastSequence,
        round: projection.round,
        phase: projection.phase,
        alivePlayerCount,
        eliminatedPlayerCount,
        roomAllocationRounds: Object.keys(projection.roomAllocations).length,
        roundResultCount: projection.roundResults.length,
      },
      boundaryCertificate,
      playerContinuityCapsules,
      houseNarrativeContinuityCapsule: structuredClone(this.houseNarrativeContinuity),
      transcriptReplay: hasRuntimeSnapshot ? this.buildTranscriptReplay() : null,
      // Transient write input for API product-dialogue watermark; not player-facing.
      productDialogueProjection: this.buildProductDialogueProjection(),
      runtimeSnapshot,
      transcriptCursor,
      tokenCostCursor: tokenCursor,
    });
    this.writtenCheckpointKeys.add(checkpointKey);
  }

  private installDurableSnapshot(
    snapshot: DurableGameTurnSnapshotV1,
    options: { publish: boolean; stagedStreamEvents?: readonly GameStreamEvent[] },
  ): void {
    const previousEventHead = this.gameState.getCanonicalEvents().at(-1)?.sequence ?? 0;
    this.durableTurnSnapshot = structuredClone(snapshot);
    this.gameState = GameState.fromCanonicalEvents(snapshot.canonicalEvents);
    this.startAgentsForGame();
    this.logger = new TranscriptLogger(this.gameState);
    this.logger.seed(snapshot.transcriptEntries);
    if (this.streamListener) this.logger.setStreamListener(this.streamListener);

    this.mingleInbox.clear();
    const actorCoordinate = this.actorCoordinateFromDurableSnapshot(snapshot);
    hydrateMingleInboxFromReplay(
      this.mingleInbox,
      buildMingleInboxReplayFromTranscript({
        transcriptReplay: this.durableMingleTranscript(snapshot),
        players: this.gameState.getAllPlayers().map((player) => ({
          id: player.id,
          name: player.name,
        })),
        session: snapshot.execution.cursor.kind === "mingle" ? "format_mingle" : mingleInboxSessionForResumeTarget(actorCoordinate),
      }),
    );
    this.contextBuilder = new ContextBuilder(
      this.gameState,
      this.logger,
      this.mingleInbox,
      this.totalPlayerCount,
    );
    this.hydrateDurableContextBuilder(
      this.contextBuilder,
      this.gameState,
      snapshot.canonicalEvents,
    );
    const hydratedFormatState = buildFormatKernelStateForResume({
      actorCoordinate,
      canonicalEvents: snapshot.canonicalEvents,
      getPlayerName: (id) => this.gameState.getPlayerName(id),
    });
    this.formatKernelState.offeredFormats = hydratedFormatState.offeredFormats;
    this.formatKernelState.selectedFormat = hydratedFormatState.selectedFormat;
    this.formatKernelState.pressure = hydratedFormatState.pressure;
    this.formatKernelState.lastSelectedFormat = hydratedFormatState.lastSelectedFormat;
    this.contextBuilder.currentFormatPressure = hydratedFormatState.pressure;
    this.diaryRoom = new DiaryRoom(
      this.gameState,
      this.logger,
      this.contextBuilder,
      this.agents,
      this.config,
      this.houseInterviewer,
      this.beforeAcceptedCommit,
    );

    const livingPlayerNames = this.gameState.getAlivePlayers().map((player) => player.name);
    this.actorQueryEmbeddings.clear();
    this.actorAllowedEmbeddedSequences.clear();
    for (const capsule of snapshot.execution.playerContinuityCapsules) {
      const agent = this.agents.get(capsule.playerId);
      if (!agent?.restoreContinuityCapsule) {
        throw new Error(`Missing agent for durable continuity ${capsule.playerName}/${capsule.playerId}`);
      }
      agent.restoreContinuityCapsule(capsule, { livingPlayerNames });
      if (capsule.passiveQueryEmbedding && capsule.passiveQueryEmbedding.length > 0) {
        this.setActorQueryEmbedding(capsule.playerId, capsule.passiveQueryEmbedding);
      } else {
        this.contextBuilder.setActorQueryEmbedding(capsule.playerId, null);
      }
      this.setActorAllowedEmbeddedSequences(capsule.playerId, capsule.passiveEmbeddedSequences);
    }
    this.houseNarrativeContinuity = snapshot.execution.houseNarrativeContinuity
      ? structuredClone(snapshot.execution.houseNarrativeContinuity)
      : createEmptyHouseNarrativeContinuity(this.gameState.gameId);

    this.eliminationOrder.length = 0;
    this.eliminationOrderPlayerIds.length = 0;
    for (const event of snapshot.canonicalEvents) {
      if (event.type !== "player.eliminated") continue;
      this.eliminationOrderPlayerIds.push(event.payload.playerId);
      this.eliminationOrder.push(event.payload.playerName);
    }

    if (!options.publish) return;
    for (const event of snapshot.canonicalEvents) {
      if (event.sequence <= previousEventHead) continue;
      for (const listener of this.canonicalEventListeners) {
        listener(structuredClone(event));
      }
    }
    for (const event of options.stagedStreamEvents ?? []) {
      this.logger.emitStream(structuredClone(event));
    }
  }

  private async commitDurableRosterBootstrap(): Promise<void> {
    const store = this.durableTurnStore;
    const base = this.durableTurnSnapshot;
    if (!store || !base) throw new Error("Roster bootstrap requires initialized durable authority");
    if (base.canonicalEvents.length !== 0 || base.execution.heads.eventSequence !== 0) {
      throw new Error("Roster bootstrap requires an empty committed canonical frontier");
    }
    const rosterEvents = [...this.gameState.getCanonicalEvents()];
    if (rosterEvents.length !== 1 || rosterEvents[0]?.type !== "game.roster_initialized") {
      throw new Error("Roster bootstrap requires exactly one constructor roster event");
    }
    const requestedIntent = createDurableTurnIntent(base.execution, {
      branch: "engine",
      action: "bootstrap-roster",
      actorIds: this.gameState.getAllPlayers().map((player) => player.id),
    });
    const planned = await store.planNextTurn(requestedIntent);
    if (planned.status === "committed") {
      this.installDurableSnapshot(planned.snapshot, { publish: false });
      return;
    }
    const effects: StagedTurnEffects = {
      canonicalEvents: rosterEvents,
      transcriptEntries: [],
      streamEvents: [],
      playerContinuityCapsules: capturePlayerContinuity(this.agents),
      acceptedProviderCallIds: [],
    };
    const draft = buildTurnCommitDraft({
      base,
      intent: planned.intent,
      nextCursor: { version: 1, kind: "phase_enter", actor: "introduction" },
      xstateSnapshot: structuredClone(base.execution.xstateSnapshot),
      houseNarrativeContinuity: structuredClone(this.houseNarrativeContinuity),
      effects,
    });
    let committed: DurableGameTurnCommittedV1;
    try {
      committed = await store.commitTurn(draft);
    } catch (error) {
      const retried = await store.planNextTurn(planned.intent);
      if (retried.status !== "committed") throw error;
      committed = retried;
    }
    this.installDurableSnapshot(committed.snapshot, { publish: true });
  }

  private actorCoordinateFromDurableSnapshot(snapshot: DurableGameTurnSnapshotV1): string {
    const value = snapshot.execution.xstateSnapshot.value;
    if (typeof value !== "string") {
      throw new Error("Durable XState snapshot does not contain a scalar actor coordinate");
    }
    return value;
  }

  private requireDurableSnapshot(): DurableGameTurnSnapshotV1 {
    if (!this.durableTurnSnapshot) {
      throw new Error("Durable execution snapshot is not initialized");
    }
    return this.durableTurnSnapshot;
  }

  private hydrateDurableContextBuilder(
    contextBuilder: ContextBuilder,
    gameState: GameState,
    canonicalEvents: readonly CanonicalGameEvent[],
  ): void {
    const revoteByRoundAndVoter = new Map<string, UUID>();
    for (const event of canonicalEvents) {
      if (event.type !== "vote.empower_revote_cast") continue;
      revoteByRoundAndVoter.set(`${event.round}:${event.payload.voterId}`, event.payload.target);
    }
    contextBuilder.revealVoteLedgerEntries(canonicalEvents.flatMap((event) => {
      if (event.type !== "vote.cast") return [];
      const revoteTargetId = revoteByRoundAndVoter.get(`${event.round}:${event.payload.voterId}`);
      return [{
        round: event.round,
        voterId: event.payload.voterId,
        voterName: gameState.getPlayerName(event.payload.voterId),
        empowerTargetId: event.payload.empowerTarget,
        empowerTargetName: gameState.getPlayerName(event.payload.empowerTarget),
        ...(revoteTargetId ? {
          revoteEmpowerTargetId: revoteTargetId,
          revoteEmpowerTargetName: gameState.getPlayerName(revoteTargetId),
        } : {}),
      }];
    }));
    if (this.memoryEmbeddings.size > 0) {
      contextBuilder.setMemoryEmbeddings(this.memoryEmbeddings);
    }
    for (const [actorId, vec] of this.actorQueryEmbeddings) {
      contextBuilder.setActorQueryEmbedding(actorId, vec);
    }
    for (const [actorId, seqs] of this.actorAllowedEmbeddedSequences) {
      contextBuilder.setActorAllowedEmbeddedSequences(actorId, seqs);
    }
  }

  private durableMingleTranscript(snapshot: DurableGameTurnSnapshotV1): readonly TranscriptEntry[] {
    const cursor = snapshot.execution.cursor;
    if (cursor.kind !== "mingle") return snapshot.transcriptEntries;
    if (cursor.progress.inboxStartIndex > snapshot.transcriptEntries.length) throw new Error("Mingle inbox boundary exceeds committed transcript");
    return snapshot.transcriptEntries.slice(cursor.progress.inboxStartIndex);
  }

  private createDurableScratch(
    intent: GameTurnIntentV1,
    boundProviderActorIds: ReadonlySet<string>,
    visualEvents: readonly import("./visual-mode").VisualOperationEvent[] = [],
  ): {
    actor: PhaseActor;
    context: PhaseRunnerContext;
    readEffects: () => StagedTurnEffects;
    stop: () => void;
  } {
    const base = this.durableTurnSnapshot;
    if (!base) throw new Error("Durable turn execution requires a committed base snapshot");
    const gameState = GameState.fromCanonicalEvents(base.canonicalEvents);
    for (const event of visualEvents) gameState.recordVisualOperation(event);
    const logger = new TranscriptLogger(gameState);
    logger.seed(base.transcriptEntries);
    const streamEvents: GameStreamEvent[] = [];
    logger.setStreamListener((event) => streamEvents.push(structuredClone(event)));
    const stagedAgents = createStagedAgents(
      this.agents,
      base.execution.playerContinuityCapsules,
      intent.providerSubcalls.filter(
        (subcall) => subcall.actorId !== null && boundProviderActorIds.has(subcall.actorId),
      ),
      intent.turnId,
      this.prepareVisualTurn ? { prepare: this.prepareVisualTurn, committed: base,
        recordVisualContext: (context) => logger.setVisualSceneForSpeaker(context.selfId, context.visual?.presentationScene ?? (context.visual?.room ? { id: context.visual.room.scene.id, roomId: context.visual.room.scene.roomId } : undefined)),
        recordCue: (context, turnId, cue) => gameState.recordVisualCue({
          playerId: context.selfId, turnId, cue,
          sceneId: context.visual?.room?.scene.id ?? null, roomId: context.visual?.observableRoom?.roomId ?? context.visual?.room?.scene.roomId ?? null,
          arrangementKey: context.visual?.observableRoom?.arrangementKey,
        }, context.phase),
      } : undefined,
    );
    const actorCoordinate = this.actorCoordinateFromDurableSnapshot(base);
    const mingleInbox = new Map<UUID, Array<{ from: string; text: string }>>();
    hydrateMingleInboxFromReplay(
      mingleInbox,
      buildMingleInboxReplayFromTranscript({
        transcriptReplay: this.durableMingleTranscript(base),
        players: gameState.getAllPlayers().map((player) => ({
          id: player.id,
          name: player.name,
        })),
        session: base.execution.cursor.kind === "mingle" ? "format_mingle" : mingleInboxSessionForResumeTarget(actorCoordinate),
      }),
    );
    const contextBuilder = new ContextBuilder(
      gameState,
      logger,
      mingleInbox,
      this.totalPlayerCount,
    );
    this.hydrateDurableContextBuilder(
      contextBuilder,
      gameState,
      base.canonicalEvents,
    );
    for (const capsule of base.execution.playerContinuityCapsules) {
      if (capsule.passiveQueryEmbedding && capsule.passiveQueryEmbedding.length > 0) {
        contextBuilder.setActorQueryEmbedding(capsule.playerId, capsule.passiveQueryEmbedding);
      } else {
        contextBuilder.setActorQueryEmbedding(capsule.playerId, null);
      }
      contextBuilder.setActorAllowedEmbeddedSequences(
        capsule.playerId,
        capsule.passiveEmbeddedSequences,
      );
    }
    const formatKernelState = buildFormatKernelStateForResume({
      actorCoordinate,
      canonicalEvents: base.canonicalEvents,
      getPlayerName: (id) => gameState.getPlayerName(id),
    });
    contextBuilder.currentFormatPressure = formatKernelState.pressure;
    const diaryRoom = new DiaryRoom(
      gameState,
      logger,
      contextBuilder,
      stagedAgents.agents,
      this.config,
      this.houseInterviewer,
      this.beforeAcceptedCommit,
    );
    const actor = createActor(this.machine, {
      input: {
        gameId: gameState.gameId,
        playerIds: gameState.getAllPlayers().map((player) => player.id),
        maxRounds: this.config.maxRounds,
      },
      snapshot: base.execution.xstateSnapshot as never,
    });
    actor.start();
    const context: PhaseRunnerContext = {
      gameState,
      agents: stagedAgents.agents,
      config: this.config,
      logger,
      contextBuilder,
      diaryRoom,
      houseInterviewer: this.houseInterviewer,
      mingleInbox,
      formatKernelState,
      eliminationOrder: [...this.eliminationOrder],
      eliminationOrderPlayerIds: [...this.eliminationOrderPlayerIds],
      beforeAcceptedCommit: this.beforeAcceptedCommit,
      onDecisionRepair: this.onDecisionRepair,
      random: seededRandom(intent.seed),
    };
    return {
      actor,
      context,
      readEffects: () => collectStagedEffects({
        base,
        canonicalEvents: gameState.getCanonicalEvents(),
        transcriptEntries: logger.transcript,
        streamEvents,
        playerContinuityCapsules: stagedAgents.readContinuity(),
        acceptedProviderCallIds: stagedAgents.readAcceptedProviderCallIds(),
      }),
      stop: () => { stagedAgents.stop(); actor.stop(); },
    };
  }

  private async executeDurableTurn(
    input: DurablePhaseTurnInput,
    execute: (
      context: PhaseRunnerContext,
      actor: PhaseActor,
    ) => Promise<GameExecutionCursorV1>,
  ): Promise<void> {
    const store = this.durableTurnStore;
    const base = this.durableTurnSnapshot;
    if (!store || !base) throw new Error("Durable turn coordinator is not initialized");
    const visualEvents = base.execution.cursor.kind === "retrospective" ? [] : await this.prepareVisualBoundary?.(structuredClone(base));
    if (this._aborted) throw new Error("Game run aborted");
    const requestedIntent = createDurableTurnIntent(base.execution, input);
    const planned = await store.planNextTurn(requestedIntent);
    if (planned.status === "committed") {
      this.installDurableSnapshot(planned.snapshot, { publish: false });
      return;
    }
    const intent = planned.intent;
    const boundAgents: IAgent[] = [];
    const boundProviderActorIds = new Set<string>();
    for (const subcall of intent.providerSubcalls) {
      if (!subcall.actorId) continue;
      const agent = this.agents.get(subcall.actorId);
      if (!agent?.setDurableProviderTurnBinding) continue;
      agent.setDurableProviderTurnBinding({
        turnId: intent.turnId,
        subcallSlot: subcall.slot,
        semanticCoordinate: structuredClone(
          durableProviderSemanticCoordinateForSubcall(intent.turnId, subcall),
        ),
      });
      boundAgents.push(agent);
      boundProviderActorIds.add(subcall.actorId);
    }
    this.houseInterviewer.setDurableProviderTurnBindings?.(
      intent.providerSubcalls
        .filter((subcall) => subcall.actorId === null)
        .map((subcall) => ({
          action: subcall.action,
          turnId: intent.turnId,
          subcallSlot: subcall.slot,
          semanticCoordinate: structuredClone(
            durableProviderSemanticCoordinateForSubcall(intent.turnId, subcall),
          ),
        })),
    );
    let scratch: ReturnType<GameRunner["createDurableScratch"]>;
    try {
      scratch = this.createDurableScratch(intent, boundProviderActorIds, visualEvents ?? []);
    } catch (error) {
      for (const agent of boundAgents) agent.setDurableProviderTurnBinding?.(null);
      this.houseInterviewer.setDurableProviderTurnBindings?.([]);
      throw error;
    }
    let effects: StagedTurnEffects;
    let nextCursor: GameExecutionCursorV1;
    let nextHouseNarrativeContinuity = base.execution.houseNarrativeContinuity
      ? structuredClone(base.execution.houseNarrativeContinuity)
      : createEmptyHouseNarrativeContinuity(base.execution.gameId);
    let xstateSnapshot;
    try {
      nextCursor = await execute(scratch.context, scratch.actor);
      if (input.houseBeat) {
        nextHouseNarrativeContinuity = await this.emitHousePhaseBeatForContext(
          scratch.context,
          nextHouseNarrativeContinuity,
          input.houseBeat,
        );
      }
      await this.tickPhaseActor();
      if (
        this.prepareCommitContinuity
        && nextCursor.kind !== "retrospective"
        && nextCursor.kind !== "terminal"
      ) {
        const queriesByActor = this.buildPassiveRecallQueriesForContext(
          scratch.context.gameState,
          scratch.context.logger,
          scratch.context.contextBuilder,
          scratch.context.agents,
        );
        await this.prepareCommitContinuity({
          turnSequence: intent.turnSequence,
          baseDialogueSequence: base.execution.heads.dialogueSequence,
          committedTranscriptEntries: base.transcriptEntries,
          stagedTranscriptEntries: scratch.context.logger.transcript.slice(
            base.transcriptEntries.length,
          ),
          queriesByActor,
          agents: scratch.context.agents,
        });
      }
      effects = scratch.readEffects();
      xstateSnapshot = toDurableJsonObject(scratch.actor.getPersistedSnapshot());
    } finally {
      scratch.stop();
      for (const agent of boundAgents) agent.setDurableProviderTurnBinding?.(null);
      this.houseInterviewer.setDurableProviderTurnBindings?.([]);
    }
    const draft = buildTurnCommitDraft({
      base,
      intent,
      nextCursor,
      xstateSnapshot,
      houseNarrativeContinuity: nextHouseNarrativeContinuity,
      effects,
    });
    let committed: DurableGameTurnCommittedV1;
    try {
      committed = await store.commitTurn(draft, input.retrospectiveInput);
    } catch (error) {
      const retriedPlan = await store.planNextTurn(intent);
      if (retriedPlan.status !== "committed") throw error;
      committed = retriedPlan;
    }
    this.installDurableSnapshot(committed.snapshot, {
      publish: true,
      stagedStreamEvents: effects.streamEvents,
    });
  }

  private isDurableConvertedActorCoordinate(value: string): boolean {
    return value === "introduction"
      || value === "lobby"
      || value === "vote"
      || value === "format_menu"
      || value === "format_pick"
      || value === "safety_bounce"
      || value === "format_mingle"
      || value === "format_resolve"
      || value === "reckoning_lobby"
      || value === "reckoning_plea"
      || value === "reckoning_vote"
      || value === "tribunal_lobby"
      || value === "tribunal_accusation"
      || value === "tribunal_defense"
      || value === "tribunal_vote"
      || value === "judgment_opening"
      || value === "judgment_jury_questions"
      || value === "judgment_closing"
      || value === "judgment_jury_vote";
  }

  private cursorWithDiaryHighlights(
    ctx: PhaseRunnerContext,
    precedingPhase: Phase,
    nextCursor: GameExecutionCursorV1,
  ): GameExecutionCursorV1 {
    if (
      nextCursor.kind === "phase_enter"
      && this.config.enableHouseRoundSummaries !== false
      && this.houseInterviewer.selectDiaryHighlights
      && ctx.diaryRoom.getSessionCandidates(precedingPhase, ctx.gameState.round).length > 0
    ) {
      return {
        version: 1,
        kind: "diary_highlights",
        precedingPhase,
        round: ctx.gameState.round,
        stage: "curate",
        remaining: [],
        nextActor: nextCursor.actor,
      };
    }
    return nextCursor;
  }

  private cursorAfterFormatResolve(actor: PhaseActor): GameExecutionCursorV1 {
    const coordinate = String(actor.getSnapshot().value);
    switch (coordinate) {
      case "lobby":
      case "reckoning_lobby":
      case "tribunal_lobby":
      case "judgment_opening":
        return { version: 1, kind: "phase_enter", actor: coordinate };
      case "retrospective":
        return { version: 1, kind: "retrospective", stage: "initialize" };
      case "end":
        return { version: 1, kind: "terminal", stage: "commit_game" };
      default:
        throw new Error(`Format resolve ended at unexpected actor coordinate ${coordinate}`);
    }
  }

  private cursorAfterEndgamePhase(
    actor: PhaseActor,
    expected: readonly string[],
  ): GameExecutionCursorV1 {
    const coordinate = String(actor.getSnapshot().value);
    if (coordinate === "retrospective") {
      return { version: 1, kind: "retrospective", stage: "initialize" };
    }
    if (!expected.includes(coordinate)) {
      throw new Error(`Endgame phase ended at unexpected actor coordinate ${coordinate}`);
    }
    return {
      version: 1,
      kind: "phase_enter",
      actor: coordinate as Extract<GameExecutionCursorV1, { kind: "phase_enter" }>['actor'],
    };
  }

  private tribunalAccusationsFromCanonical(
    gameState: GameState,
  ): Map<UUID, { accuserId: UUID; accuserName: string; text: string }> {
    const accusations = new Map<UUID, { accuserId: UUID; accuserName: string; text: string }>();
    for (const event of gameState.getCanonicalEvents()) {
      if (
        event.type !== "endgame.speech_recorded"
        || event.round !== gameState.round
        || event.phase !== Phase.ACCUSATION
        || event.payload.speechKind !== "accusation"
        || !event.payload.targetId
      ) {
        continue;
      }
      accusations.set(event.payload.targetId, {
        accuserId: event.payload.playerId,
        accuserName: gameState.getPlayerName(event.payload.playerId),
        text: event.payload.text,
      });
    }
    return accusations;
  }

  private async runDurableConvertedPhase(phase: string): Promise<void> {
    while (this.actorCoordinateFromDurableSnapshot(this.requireDurableSnapshot()) === phase && !this._aborted) {
      const base = this.durableTurnSnapshot;
      if (!base) throw new Error("Converted phase has no durable execution snapshot");
      const cursor = base.execution.cursor;

      if (cursor.kind === "diary_highlights") {
        if (cursor.stage === "curate") {
          await this.executeDurableTurn({
            branch: "engine",
            action: "house-diary-highlights",
            actorIds: [],
            providerActions: [{
              actorId: null,
              action: "house-diary-highlights",
              contractId: "house-diary-highlights-v1",
            }],
          }, async (ctx) => {
            const selectedIds = await ctx.diaryRoom.selectSessionHighlights(ctx, cursor.precedingPhase, cursor.round);
            if (selectedIds.length === 0) {
              return { version: 1, kind: "phase_enter", actor: cursor.nextActor };
            }
            await ctx.diaryRoom.emitSelectedHighlight(cursor.precedingPhase, cursor.round, selectedIds[0]!);
            if (selectedIds.length === 1) {
              return { version: 1, kind: "phase_enter", actor: cursor.nextActor };
            }
            return {
              ...cursor,
              stage: "emit",
              remaining: selectedIds.slice(1),
            };
          });
          continue;
        }
        await this.executeDurableTurn({
          branch: "engine",
          action: "diary-highlight-emit",
          actorIds: [],
          providerActions: [],
        }, async (ctx) => {
          const nextId = cursor.remaining[0];
          if (nextId) {
            await ctx.diaryRoom.emitSelectedHighlight(cursor.precedingPhase, cursor.round, nextId);
          }
          if (cursor.remaining.length <= 1) {
            return { version: 1, kind: "phase_enter", actor: cursor.nextActor };
          }
          return {
            ...cursor,
            remaining: cursor.remaining.slice(1),
          };
        });
        continue;
      }

      if (phase === "introduction" && cursor.kind === "phase_enter" && cursor.actor === "introduction") {
        const actorIds = this.gameState.getAlivePlayerIds();
        await this.executeDurableTurn({
          branch: "parallel_provider_batch",
          action: "introduction",
          actorIds,
          houseBeat: this.requireHouseBeat("introduction"),
          providerActions: actorIds.map((actorId) => ({
            actorId,
            action: "introduction",
            contractId: "agent-introduction-v1",
          })),
        }, async (ctx, scratchActor) => {
          ctx.logger.emitPhaseChange(Phase.INTRODUCTION);
          ctx.logger.logSystem("=== INTRODUCTION PHASE ===", Phase.INTRODUCTION);
          const batch = await collectIntroductionBatch(ctx);
          await applyIntroductionBatch(ctx, batch);
          await ctx.diaryRoom.runDiaryRoom(Phase.INTRODUCTION);
          scratchActor.send({
            type: "UPDATE_ALIVE_PLAYERS",
            aliveIds: ctx.gameState.getAlivePlayerIds(),
          });
          scratchActor.send({ type: "PHASE_COMPLETE" });
          return this.cursorWithDiaryHighlights(ctx, Phase.INTRODUCTION, { version: 1, kind: "phase_enter", actor: "lobby" });
        });
        continue;
      }

      if (phase === "lobby" && cursor.kind === "phase_enter" && cursor.actor === "lobby") {
        const actorIds = this.gameState.getAlivePlayerIds();
        await this.executeDurableTurn({
          branch: "engine",
          action: "round-start",
          actorIds,
        }, async (ctx) => {
          await beginLobbyPhase(ctx);
          return {
            version: 1,
            kind: "lobby_conversation",
            conversation: beginLobbyConversation(ctx),
          };
        });
        continue;
      }

      if (["lobby", "reckoning_lobby", "tribunal_lobby"].includes(phase) && cursor.kind === "lobby_conversation") {
        const playerId = cursor.conversation.nextActorId;
        await this.executeDurableTurn({ branch: "single_provider", action: "lobby-speech", actorIds: [playerId],
          providerActions: [{ actorId: playerId, action: "lobby", contractId: "agent-lobby-conversation-v1" }],
        }, async (ctx) => {
          const conversation = await runLobbyConversationTurn(ctx, cursor.conversation);
          return conversation.ended ? { version: 1, kind: "rules", operation: "phase_close" } : { ...cursor, conversation };
        });
        continue;
      }

      if (["lobby", "reckoning_lobby", "tribunal_lobby"].includes(phase) && cursor.kind === "rules" && cursor.operation === "phase_close") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "lobby-close",
          houseBeat: this.requireHouseBeat(phase === "lobby" ? "lobby" : phase === "reckoning_lobby" ? "reckoning_lobby" : "tribunal_lobby"),
        }, async (_ctx, scratchActor) => {
          scratchActor.send({ type: "PHASE_COMPLETE" });
          return { version: 1, kind: "phase_enter", actor: phase === "lobby" ? "vote" : phase === "reckoning_lobby" ? "reckoning_plea" : "tribunal_accusation" };
        });
        continue;
      }

      if (phase === "vote" && cursor.kind === "phase_enter" && cursor.actor === "vote") {
        const actorIds = this.gameState.getAlivePlayerIds();
        await this.executeDurableTurn({
          branch: "parallel_provider_batch",
          action: "empower-vote",
          actorIds,
          providerActions: actorIds.map((actorId) => ({
            actorId,
            action: "vote",
            contractId: "agent-empower-vote-v1",
          })),
        }, async (ctx) => {
          ctx.logger.emitPhaseChange(Phase.VOTE);
          ctx.logger.logSystem("=== VOTE PHASE ===", Phase.VOTE);
          const batch = await collectEmpowerVoteBatch(ctx);
          await applyEmpowerVoteBatch(ctx, batch);
          return { version: 1, kind: "rules", operation: "empower_tally" };
        });
        continue;
      }

      if (phase === "vote" && cursor.kind === "rules" && cursor.operation === "empower_tally") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "empower-tally",
          houseBeat: this.requireHouseBeat("empower_runoff"),
        }, async (ctx) => {
          const tally = await tallyEmpowerVote(ctx);
          return tally.tied
            ? { version: 1, kind: "parallel_batch", batch: "empower_revote" }
            : { version: 1, kind: "rules", operation: "empower_resolve" };
        });
        continue;
      }

      if (phase === "vote" && cursor.kind === "parallel_batch" && cursor.batch === "empower_revote") {
        const tallyEvent = [...this.gameState.getCanonicalEvents()].reverse().find(
          (event) => event.type === "vote.empower_tally_resolved" && event.round === this.gameState.round,
        );
        if (!tallyEvent || tallyEvent.type !== "vote.empower_tally_resolved" || !tallyEvent.payload.tied) {
          throw new Error("Empower re-vote cursor is missing a tied tally event");
        }
        const tied = [...tallyEvent.payload.tied];
        const actorIds = this.gameState.getAlivePlayerIds().filter((id) => !tied.includes(id));
        await this.executeDurableTurn({
          branch: "parallel_provider_batch",
          action: "empower-revote",
          actorIds,
          targetIds: tied,
          providerActions: actorIds.map((actorId) => ({
            actorId,
            action: "empower-revote",
            contractId: "agent-empower-revote-v1",
          })),
        }, async (ctx) => {
          const batch = await collectEmpowerRevoteBatch(ctx, tied);
          await applyEmpowerRevoteBatch(ctx, tied, batch);
          return { version: 1, kind: "rules", operation: "empower_resolve" };
        });
        continue;
      }

      if (phase === "vote" && cursor.kind === "rules" && cursor.operation === "empower_resolve") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "empower-resolve",
          houseBeat: this.requireHouseBeat("vote"),
        }, async (ctx, scratchActor) => {
          const tallyEvent = [...ctx.gameState.getCanonicalEvents()].reverse().find(
            (event) => event.type === "vote.empower_tally_resolved" && event.round === ctx.gameState.round,
          );
          if (!tallyEvent || tallyEvent.type !== "vote.empower_tally_resolved") {
            throw new Error("Empower resolve cursor is missing its tally event");
          }
          const empoweredId = tallyEvent.payload.tied
            ? await resolveEmpowerRevote(ctx, tallyEvent.payload.tied, ctx.random)
            : ctx.gameState.empoweredId;
          if (!empoweredId) throw new Error("Empower resolve produced no empowered player");
          finishEmpowerVote(ctx, empoweredId);
          scratchActor.send({ type: "VOTES_TALLIED", empoweredId });
          scratchActor.send({ type: "PHASE_COMPLETE" });
          return { version: 1, kind: "phase_enter", actor: "format_menu" };
        });
        continue;
      }

      if (phase === "format_menu" && cursor.kind === "phase_enter" && cursor.actor === "format_menu") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "format-menu",
          actorIds: this.gameState.empoweredId ? [this.gameState.empoweredId] : [],
          houseBeat: this.requireHouseBeat("format_menu"),
        }, async (ctx, scratchActor) => {
          await runFormatMenuPhase(ctx, scratchActor);
          return { version: 1, kind: "phase_enter", actor: "format_pick" };
        });
        continue;
      }

      if (phase === "format_pick" && cursor.kind === "phase_enter" && cursor.actor === "format_pick") {
        const empoweredId = this.gameState.empoweredId;
        if (!empoweredId) throw new Error("Format pick cursor has no empowered player");
        const alreadySelected = this.gameState.getCanonicalEvents().some(
          (event) => event.type === "format.selected" && event.round === this.gameState.round,
        );
        await this.executeDurableTurn({
          branch: alreadySelected ? "engine" : "single_provider",
          action: "format-pick",
          actorIds: [empoweredId],
          houseBeat: this.requireHouseBeat("format_pick"),
          providerActions: alreadySelected ? [] : [{
            actorId: empoweredId,
            action: "format-pick",
            contractId: "agent-format-pick-v1",
          }],
        }, async (ctx, scratchActor) => {
          await runFormatPickPhase(ctx, scratchActor);
          if (ctx.gameState.gameSchemaVersion >= 2 && ctx.formatKernelState.selectedFormat === "safety_bounce") {
            return { version: 1, kind: "safety_bounce", stage: "draw" };
          }
          return ctx.formatKernelState.selectedFormat === "two_names"
            ? {
                version: 1,
                kind: "two_names",
                progress: { version: 1, stage: "setup", pleaIndex: 0 },
              }
            : { version: 1, kind: "phase_enter", actor: "format_mingle" };
        });
        continue;
      }

      if (phase === "safety_bounce" && cursor.kind === "safety_bounce" && cursor.stage !== "resolve") {
        const actorId = cursor.stage === "pointer" ? safetyBounceBoard(this.buildPhaseRunnerContext()).nextActorId : null;
        await this.executeDurableTurn({
          branch: actorId ? "single_provider" : "engine",
          action: actorId ? "safety-bounce-pointer" : "safety-bounce-draw",
          actorIds: actorId ? [actorId] : [],
          providerActions: actorId ? [{ actorId, action: "bounce-pointer", contractId: "agent-bounce-pointer-v3" }] : [],
        }, async (ctx, scratchActor) => {
          if (cursor.stage === "draw") await startSafetyBounce(ctx);
          else await advanceSafetyBounce(ctx);
          if (safetyBounceBoard(ctx).nextActorId === null) {
            scratchActor.send({ type: "PHASE_COMPLETE" });
            return { version: 1, kind: "phase_enter", actor: "format_mingle" };
          }
          return { version: 1, kind: "safety_bounce", stage: "pointer" };
        });
        continue;
      }

      if (phase === "format_mingle" && cursor.kind === "two_names" && cursor.progress.stage === "setup") {
        const empoweredId = this.gameState.empoweredId;
        if (!empoweredId) throw new Error("Two Names setup cursor has no Empowered player");
        await this.executeDurableTurn({
          branch: "single_provider",
          action: "two-names-setup",
          actorIds: [empoweredId],
          targetIds: this.gameState.getAlivePlayerIds().filter((id) => id !== empoweredId),
          providerActions: [{
            actorId: empoweredId,
            action: "format-two-names-initial-names",
            contractId: "agent-two-names-initial-names-v1",
          }],
        }, async (ctx) => {
          await runTwoNamesSetup(ctx);
          return {
            version: 1,
            kind: "two_names",
            progress: { version: 1, stage: "initial_mingle", pleaIndex: 0 },
          };
        });
        continue;
      }

      if (phase === "format_mingle" && cursor.kind === "two_names" && cursor.progress.stage === "initial_mingle") {
        await this.executeDurableTurn({
          branch: "engine", action: "two-names-initial-mingle", actorIds: this.gameState.getAlivePlayerIds(), handles: ["initial_names"],
          providerActions: [{ actorId: null, action: "house-mingle-assignment", contractId: "house-mingle-assignment-v1" }],
        }, async (ctx) => {
          beginTwoNamesMingleWindow(ctx, "initial_names");
          const window = await beginMingleWindow(ctx, Phase.FORMAT_MINGLE);
          if (window) ctx.gameState.recordRoomAllocations(mingleWindowRooms(window), [], [], window.phase);
          return { version: 1, kind: "mingle", progress: { version: 1, completion: "two_names_override", inboxStartIndex: ctx.logger.transcript.length, window } };
        });
        continue;
      }

      if (phase === "format_mingle" && cursor.kind === "two_names" && cursor.progress.stage === "override") {
        const current = projectTwoNamesRound(
          this.gameState.getCanonicalEvents(),
          this.gameState.round,
          this.gameState.getAlivePlayerIds(),
        );
        if (!current?.overrideHolderId) throw new Error("Two Names Override cursor is missing its holder");
        await this.executeDurableTurn({
          branch: "single_provider",
          action: "two-names-override-transition",
          actorIds: [...new Set([current.overrideHolderId, current.empoweredId])],
          targetIds: current.initialNomineeIds ? [...current.initialNomineeIds] : [],
          providerActions: [
            {
              actorId: current.overrideHolderId,
              action: "format-two-names-override",
              contractId: "agent-two-names-override-v1",
            },
            {
              actorId: current.empoweredId,
              action: "format-two-names-replacement",
              contractId: "agent-two-names-replacement-v1",
            },
          ],
        }, async (ctx, scratchActor) => {
          const outcome = await runTwoNamesOverrideTransition(ctx);
          if (outcome === "used") {
            return {
              version: 1,
              kind: "two_names",
              progress: { version: 1, stage: "final_mingle", pleaIndex: 0 },
            };
          }
          scratchActor.send({ type: "PHASE_COMPLETE" });
          await new Promise((resolve) => setTimeout(resolve, 0));
          return {
            version: 1,
            kind: "two_names",
            progress: { version: 1, stage: "plea", pleaIndex: 0 },
          };
        });
        continue;
      }

      if (phase === "format_mingle" && cursor.kind === "two_names" && cursor.progress.stage === "final_mingle") {
        await this.executeDurableTurn({
          branch: "engine", action: "two-names-final-mingle", actorIds: this.gameState.getAlivePlayerIds(), handles: ["final_names"],
          providerActions: [{ actorId: null, action: "house-mingle-assignment", contractId: "house-mingle-assignment-v1" }],
        }, async (ctx) => {
          beginTwoNamesMingleWindow(ctx, "final_names");
          const window = await beginMingleWindow(ctx, Phase.FORMAT_MINGLE);
          if (window) ctx.gameState.recordRoomAllocations(mingleWindowRooms(window), [], [], window.phase);
          return { version: 1, kind: "mingle", progress: { version: 1, completion: "two_names_plea", inboxStartIndex: ctx.logger.transcript.length, window } };
        });
        continue;
      }

      if (phase === "format_mingle" && cursor.kind === "phase_enter" && cursor.actor === "format_mingle") {
        await this.executeDurableTurn({
          branch: "engine", action: "format-mingle", actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("format_mingle"),
          providerActions: [{ actorId: null, action: "house-mingle-assignment", contractId: "house-mingle-assignment-v1" }],
        }, async (ctx) => {
          prepareFormatMinglePressure(ctx);
          const window = await beginMingleWindow(ctx, Phase.FORMAT_MINGLE);
          if (window) ctx.gameState.recordRoomAllocations(mingleWindowRooms(window), [], [], window.phase);
          return { version: 1, kind: "mingle", progress: { version: 1, completion: "format_resolve", inboxStartIndex: ctx.logger.transcript.length, window } };
        });
        continue;
      }

      if (phase === "format_mingle" && cursor.kind === "mingle") {
        const { window, completion, inboxStartIndex } = cursor.progress;
        if (window && window.nextBeat <= window.beats) {
          const speakerId = window.opened ? window.conversations.find(conversation => conversation && !conversation.ended)?.nextActorId
            ?? (window.nextBeat < window.beats ? window.alivePlayers.find(player => !Object.hasOwn(window.movementIntents, player.id))?.id : undefined) : undefined;
          await this.executeDurableTurn({
            branch: speakerId ? "single_provider" : "engine", action: `mingle-beat-${window.nextBeat}`, actorIds: speakerId ? [speakerId] : this.gameState.getAlivePlayerIds(),
            providerActions: speakerId ? [{ actorId: speakerId, action: "mingle-turn", contractId: "agent-mingle-conversation-v1" }] : [],
          }, async (ctx) => {
            const next = await advanceMingleWindow(ctx, window);
            if (next.nextBeat !== window.nextBeat && next.nextBeat <= next.beats) ctx.gameState.recordRoomAllocations(mingleWindowRooms(next), [], [], next.phase);
            return { version: 1, kind: "mingle", progress: { version: 1, completion, inboxStartIndex, window: next } };
          });
        } else {
          await this.executeDurableTurn({
            branch: "engine", action: `mingle-complete-${completion}`, actorIds: this.gameState.getAlivePlayerIds(),
            providerActions: [
              { actorId: null, action: "house-alliance-proposer-selection", contractId: "house-alliance-proposer-selection-v1" },
              { actorId: null, action: "house-alliance-huddle-schedule", contractId: "house-alliance-huddle-schedule-v1" },
            ],
          }, async (ctx) => {
            if (window) await finishMingleWindow(ctx, window);
            await runAllianceFormationPhase(ctx);
            const progress = await beginAllianceHuddleWindow(ctx, Phase.FORMAT_MINGLE);
            return { version: 1, kind: "huddle_conversation", completion, progress };
          });
        }
        continue;
      }

      if (phase === "format_mingle" && cursor.kind === "huddle_conversation") {
        const speakerId = cursor.progress.conversation && !cursor.progress.conversation.ended ? cursor.progress.conversation.nextActorId : undefined;
        await this.executeDurableTurn({ branch: speakerId ? "single_provider" : "engine", action: "huddle-conversation", actorIds: speakerId ? [speakerId] : [],
          providerActions: speakerId ? [{ actorId: speakerId, action: "alliance-huddle-turn", contractId: "agent-huddle-conversation-v1" }] : [],
        }, async (ctx) => {
          if (cursor.progress.index < cursor.progress.scheduleIds.length) return { ...cursor, progress: await advanceHuddleConversation(ctx, cursor.progress) };
          return { version: 1, kind: "alliance_introductions", completion: cursor.completion, scheduleIds: [...cursor.progress.scheduleIds], authored: false };
        });
        continue;
      }

      if (phase === "format_mingle" && cursor.kind === "alliance_introductions") {
        await this.executeDurableTurn({ branch: "engine", action: cursor.authored ? "alliance-social-complete" : "house-alliance-introductions", actorIds: [],
          providerActions: !cursor.authored && cursor.scheduleIds.length > 0
            ? [{ actorId: null, action: "house-alliance-introductions", contractId: "house-alliance-introductions-v1" }] : [],
        }, async (ctx, scratchActor) => {
          if (!cursor.authored) {
            await emitAllianceIntroductions(ctx, cursor.scheduleIds, Phase.FORMAT_MINGLE);
            return { ...cursor, authored: true };
          }
          if (cursor.completion === "format_resolve") {
            scratchActor.send({ type: "PHASE_COMPLETE" });
            await new Promise(resolve => setTimeout(resolve, 0));
            return { version: 1, kind: "phase_enter", actor: "format_resolve" };
          }
          await finishTwoNamesMingleWindow(ctx, scratchActor, cursor.completion === "two_names_override" ? "initial_names" : "final_names", true);
          if (cursor.completion === "two_names_plea") { scratchActor.send({ type: "PHASE_COMPLETE" }); await new Promise(resolve => setTimeout(resolve, 0)); }
          return { version: 1, kind: "two_names", progress: { version: 1, stage: cursor.completion === "two_names_override" ? "override" : "plea", pleaIndex: 0 } };
        });
        continue;
      }

      if (phase === "format_resolve" && cursor.kind === "two_names" && cursor.progress.stage === "plea") {
        const current = projectTwoNamesRound(
          this.gameState.getCanonicalEvents(),
          this.gameState.round,
          this.gameState.getAlivePlayerIds(),
        );
        if (cursor.progress.pleaIndex > 1) {
          throw new Error("Two Names plea cursor is missing its ordered finalist");
        }
        const ordinal = cursor.progress.pleaIndex as 0 | 1;
        const finalistId = current?.finalistPlayerIds?.[ordinal];
        if (!finalistId) throw new Error("Two Names plea cursor is missing its ordered finalist");
        await this.executeDurableTurn({
          branch: "single_provider",
          action: `two-names-plea-${ordinal + 1}`,
          actorIds: [finalistId],
          providerActions: [{
            actorId: finalistId,
            action: "format-two-names-plea",
            contractId: "agent-two-names-plea-v1",
          }],
        }, async (ctx) => {
          await runTwoNamesPlea(ctx, ordinal);
          return ordinal === 0
            ? {
                version: 1,
                kind: "two_names",
                progress: { version: 1, stage: "plea", pleaIndex: 1 },
              }
            : {
                version: 1,
                kind: "two_names",
                progress: { version: 1, stage: "ballots", pleaIndex: 2 },
              };
        });
        continue;
      }

      if (phase === "format_resolve" && cursor.kind === "two_names" && cursor.progress.stage === "ballots") {
        const current = projectTwoNamesRound(
          this.gameState.getCanonicalEvents(),
          this.gameState.round,
          this.gameState.getAlivePlayerIds(),
        );
        if (!current?.finalistPlayerIds) throw new Error("Two Names ballot cursor is missing finalists");
        await this.executeDurableTurn({
          branch: "parallel_provider_batch",
          action: "two-names-ballots",
          actorIds: current.eligibleVoterIds,
          targetIds: [...current.finalistPlayerIds],
          providerActions: current.eligibleVoterIds.map((actorId) => ({
            actorId,
            action: "format-two-names-ballot",
            contractId: "agent-two-names-ballot-v1",
          })),
        }, async (ctx) => {
          await runTwoNamesBallots(ctx);
          const accepted = projectTwoNamesRound(
            ctx.gameState.getCanonicalEvents(),
            ctx.gameState.round,
            ctx.gameState.getAlivePlayerIds(),
          );
          if (!accepted?.finalistPlayerIds) throw new Error("Two Names ballots did not preserve finalists");
          const outcome = resolveTwoNames(
            accepted.finalistPlayerIds,
            accepted.eligibleVoterIds,
            accepted.ballots,
          );
          return {
            version: 1,
            kind: "two_names",
            progress: {
              version: 1,
              stage: outcome.kind === "tie" ? "tiebreak" : "resolve",
              pleaIndex: 2,
            },
          };
        });
        continue;
      }

      if (
        phase === "format_resolve"
        && cursor.kind === "two_names"
        && (cursor.progress.stage === "tiebreak" || cursor.progress.stage === "resolve")
      ) {
        const current = projectTwoNamesRound(
          this.gameState.getCanonicalEvents(),
          this.gameState.round,
          this.gameState.getAlivePlayerIds(),
        );
        if (!current?.finalistPlayerIds) throw new Error("Two Names resolution cursor is missing finalists");
        const tied = cursor.progress.stage === "tiebreak";
        await this.executeDurableTurn({
          branch: tied ? "single_provider" : "engine",
          action: tied ? "two-names-tiebreak-and-resolve" : "two-names-resolve",
          actorIds: [current.empoweredId],
          targetIds: [...current.finalistPlayerIds],
          providerActions: tied ? [{
            actorId: current.empoweredId,
            action: "format-two-names-tiebreak",
            contractId: "agent-two-names-tiebreak-v1",
          }] : [],
          houseBeat: this.requireHouseBeat("format_resolve"),
        }, async (ctx, scratchActor) => {
          await runTwoNamesResolution(ctx, scratchActor);
          if (this.config.diaryRoomAfterPhases?.includes(Phase.FORMAT_RESOLVE)) {
            await ctx.diaryRoom.runDiaryRoom(Phase.FORMAT_RESOLVE);
            return this.cursorWithDiaryHighlights(ctx, Phase.FORMAT_RESOLVE, this.cursorAfterFormatResolve(scratchActor));
          }
          return this.cursorAfterFormatResolve(scratchActor);
        });
        continue;
      }

      if (phase === "format_resolve" && cursor.kind === "phase_enter" && cursor.actor === "format_resolve"
        && this.gameState.gameSchemaVersion >= 2 && this.formatKernelState.selectedFormat === "safety_bounce") {
        const actorIds = safetyBounceBoard(this.buildPhaseRunnerContext()).vulnerable.length > 1 ? this.gameState.getAlivePlayerIds() : [];
        await this.executeDurableTurn({
          branch: "engine", action: "safety-bounce-ballots", actorIds,
          providerActions: actorIds.map(actorId => ({ actorId, action: "format-safety-bounce-vote", contractId: "agent-safety-bounce-vote-v3" })),
        }, async ctx => {
          await collectSafetyBounceBallots(ctx);
          return { version: 1, kind: "safety_bounce", stage: "resolve" };
        });
        continue;
      }

      if (phase === "format_resolve" && ((cursor.kind === "phase_enter" && cursor.actor === "format_resolve") || (cursor.kind === "safety_bounce" && cursor.stage === "resolve"))) {
        await this.executeDurableTurn({
          branch: "engine",
          action: "format-resolve",
          ...(cursor.kind === "safety_bounce" && {providerActions: safetyBounceBallotResult(this.buildPhaseRunnerContext()).result.kind === "tie"
            ? [{actorId: this.gameState.empoweredId!, action: "format-tiebreak", contractId: "agent-format-tiebreak-v3"}] : []}),
          actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("format_resolve"),
        }, async (ctx, scratchActor) => {
          await runFormatResolvePhase(ctx, scratchActor);
          if (this.config.diaryRoomAfterPhases?.includes(Phase.FORMAT_RESOLVE)) {
            await ctx.diaryRoom.runDiaryRoom(Phase.FORMAT_RESOLVE);
            return this.cursorWithDiaryHighlights(ctx, Phase.FORMAT_RESOLVE, this.cursorAfterFormatResolve(scratchActor));
          }
          return this.cursorAfterFormatResolve(scratchActor);
        });
        continue;
      }

      if (phase === "reckoning_lobby" && cursor.kind === "phase_enter" && cursor.actor === "reckoning_lobby") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "reckoning-lobby",
          actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("reckoning_lobby"),
        }, async (ctx) => {
          await beginEndgameLobby(ctx, "reckoning");
          return { version: 1, kind: "lobby_conversation", conversation: beginLobbyConversation(ctx) };
        });
        continue;
      }

      if (phase === "reckoning_plea" && cursor.kind === "phase_enter" && cursor.actor === "reckoning_plea") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "reckoning-plea",
          actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("reckoning_plea"),
        }, async (ctx, scratchActor) => {
          await runReckoningPlea(ctx, scratchActor);
          return this.cursorAfterEndgamePhase(scratchActor, ["reckoning_vote"]);
        });
        continue;
      }

      if (phase === "reckoning_vote" && cursor.kind === "phase_enter" && cursor.actor === "reckoning_vote") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "reckoning-vote",
          actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("reckoning_vote"),
        }, async (ctx, scratchActor) => {
          await runReckoningVote(ctx, scratchActor);
          return this.cursorAfterEndgamePhase(scratchActor, ["tribunal_lobby"]);
        });
        continue;
      }

      if (phase === "tribunal_lobby" && cursor.kind === "phase_enter" && cursor.actor === "tribunal_lobby") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "tribunal-lobby",
          actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("tribunal_lobby"),
        }, async (ctx) => {
          await beginEndgameLobby(ctx, "tribunal");
          return { version: 1, kind: "lobby_conversation", conversation: beginLobbyConversation(ctx) };
        });
        continue;
      }

      if (phase === "tribunal_accusation" && cursor.kind === "phase_enter" && cursor.actor === "tribunal_accusation") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "tribunal-accusation",
          actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("tribunal_accusation"),
        }, async (ctx, scratchActor) => {
          await runTribunalAccusation(ctx, scratchActor, new Map());
          return this.cursorAfterEndgamePhase(scratchActor, ["tribunal_defense"]);
        });
        continue;
      }

      if (phase === "tribunal_defense" && cursor.kind === "phase_enter" && cursor.actor === "tribunal_defense") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "tribunal-defense",
          actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("tribunal_defense"),
        }, async (ctx, scratchActor) => {
          const accusations = this.tribunalAccusationsFromCanonical(ctx.gameState);
          await runTribunalDefense(ctx, scratchActor, accusations);
          return this.cursorAfterEndgamePhase(scratchActor, ["tribunal_vote"]);
        });
        continue;
      }

      if (phase === "tribunal_vote" && cursor.kind === "phase_enter" && cursor.actor === "tribunal_vote") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "tribunal-vote",
          actorIds: [...this.agents.keys()],
          houseBeat: this.requireHouseBeat("tribunal_vote"),
        }, async (ctx, scratchActor) => {
          await runTribunalVote(ctx, scratchActor);
          return this.cursorAfterEndgamePhase(scratchActor, ["judgment_opening"]);
        });
        continue;
      }

      if (phase === "judgment_opening" && cursor.kind === "phase_enter" && cursor.actor === "judgment_opening") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "judgment-opening",
          actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("judgment_opening"),
        }, async (ctx, scratchActor) => {
          await runJudgmentOpening(ctx, scratchActor);
          await ctx.diaryRoom.runDiaryRoom(Phase.OPENING_STATEMENTS);
          return this.cursorWithDiaryHighlights(
            ctx,
            Phase.OPENING_STATEMENTS,
            this.cursorAfterEndgamePhase(scratchActor, ["judgment_jury_questions"]),
          );
        });
        continue;
      }

      if (phase === "judgment_jury_questions" && cursor.kind === "phase_enter" && cursor.actor === "judgment_jury_questions") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "judgment-jury-questions",
          actorIds: [...this.agents.keys()],
          houseBeat: this.requireHouseBeat("judgment_jury_questions"),
        }, async (ctx, scratchActor) => {
          await runJudgmentJuryQuestions(ctx, scratchActor);
          return this.cursorAfterEndgamePhase(scratchActor, ["judgment_closing"]);
        });
        continue;
      }

      if (phase === "judgment_closing" && cursor.kind === "phase_enter" && cursor.actor === "judgment_closing") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "judgment-closing",
          actorIds: this.gameState.getAlivePlayerIds(),
          houseBeat: this.requireHouseBeat("judgment_closing"),
        }, async (ctx, scratchActor) => {
          await runJudgmentClosing(ctx, scratchActor);
          return this.cursorAfterEndgamePhase(scratchActor, ["judgment_jury_vote"]);
        });
        continue;
      }

      if (phase === "judgment_jury_vote" && cursor.kind === "phase_enter" && cursor.actor === "judgment_jury_vote") {
        await this.executeDurableTurn({
          branch: "engine",
          action: "judgment-jury-vote",
          actorIds: [...this.agents.keys()],
          houseBeat: this.requireHouseBeat("judgment_jury_vote"),
        }, async (ctx, scratchActor) => {
          await runJudgmentJuryVote(ctx, scratchActor);
          return this.cursorAfterEndgamePhase(scratchActor, []);
        });
        continue;
      }

      throw new Error(`Durable cursor ${cursor.kind} is invalid for actor coordinate ${phase}`);
    }
  }

  private async runDurableGameLoop(): Promise<void> {
    while (!this._aborted) {
      const snapshot = this.requireDurableSnapshot();
      if (snapshot.execution.cursor.kind === "terminal") return;
      if (snapshot.execution.cursor.kind === "retrospective") {
        if (this.actorCoordinateFromDurableSnapshot(snapshot) !== "retrospective") throw new Error("Retrospective cursor has a different machine state");
        await this.runDurableRetrospective();
        continue;
      }
      const coordinate = this.actorCoordinateFromDurableSnapshot(snapshot);
      if (!this.isDurableConvertedActorCoordinate(coordinate)) {
        throw new Error(
          `Durable execution reached unconverted cursor ${JSON.stringify(snapshot.execution.cursor)} at actor ${coordinate}`,
        );
      }
      await this.runDurableConvertedPhase(coordinate);
      await this.tickPhaseActor();
    }
  }

  private async initializeRetrospective(source: {
    transcriptThroughSequence: number;
    dialogueAnchors: Array<{ entrySequence: number; eventSequence: number }>;
  }): Promise<FrozenRetrospectiveGame> {
    try {
    const setups = [];
    for (const agent of this.agents.values()) setups.push(await agent.prepareRetrospectiveSetup(this.retrospectiveCancellation.signal));
    const budgets = new Map<string, number | null>();
    const effectiveModelIds = new Set<string>();
    for (const setup of setups) {
      for (const id of setup.capacities.effectiveModelIds) effectiveModelIds.add(id);
      for (const model of setup.capacities.models) budgets.set(model.modelId,
        model.maxContextBytes === null ? budgets.get(model.modelId) ?? null
          : Math.min(budgets.get(model.modelId) ?? Infinity, model.maxContextBytes));
    }
    const frozen = freezeInfluenceRetrospective({ events: this.gameState.getCanonicalEvents(), transcript: this.logger.transcript,
      ...source, seats: setups.map(({ speaker }) => ({ id: speaker.id, name: speaker.name, personality: speaker.personality,
        backstory: speaker.backstory, influenceStrategy: speaker.strategy })),
      capacities: { effectiveModelIds: [...effectiveModelIds], models: [...budgets].map(([modelId, maxContextBytes]) => ({ modelId, maxContextBytes })) } });
    for (const setup of setups) preflightRetrospectiveContext(frozen, setup.capacities);
    return frozen;
    } catch (error) { throwRetrospectiveFailure(error, "initialize", this.retrospectiveCancellation.signal); }
  }

  private async runDurableRetrospective(): Promise<void> {
    const base = this.requireDurableSnapshot();
    const cursor = base.execution.cursor;
    if (cursor.kind !== "retrospective" || !this.durableTurnStore) throw new Error("Retrospective requires its durable cursor");
    if (cursor.stage === "initialize") {
      const source = await this.durableTurnStore.readRetrospectiveSource(base.execution.gameId);
      if (source.input) throw new Error("Uninitialized retrospective already has an input");
      const frozen = await this.initializeRetrospective(source);
      await this.executeDurableTurn({ branch: "engine", action: "retrospective-initialize", retrospectiveInput: frozen.input }, async ctx => {
        ctx.logger.emitPhaseChange(Phase.RETROSPECTIVE);
        ctx.gameState.recordRetrospective("retrospective.started", frozen.definition);
        return { version: 1, kind: "retrospective", stage: "statement", definitionHash: frozen.definition.definitionHash, ordinal: 0 };
      });
      this.frozenRetrospective = frozen;
      return;
    }
    const state = this.gameState.getDomainProjection().retrospective;
    if (!state || state.definition.definitionHash !== cursor.definitionHash || state.completedAtEventSequence !== null) throw new Error("Retrospective cursor differs from its accepted prefix");
    if (!this.frozenRetrospective) {
      const source = await this.durableTurnStore.readRetrospectiveSource(base.execution.gameId);
      if (!source.input) throw new Error("Retrospective has no frozen input");
      assertRetrospectiveInputBinding(source.input, state.definition);
      this.frozenRetrospective = { input: source.input, definition: state.definition,
        speakers: [...this.agents.values()].map(agent => agent.getRetrospectiveSpeaker()) };
    }
    if (cursor.stage === "complete") {
      await this.executeDurableTurn({ branch: "engine", action: "retrospective-complete" }, async (ctx, actor) => {
        ctx.gameState.recordRetrospective("retrospective.completed", retrospectiveCompletionProof(state));
        actor.send({ type: "RETROSPECTIVE_COMPLETE" });
        ctx.logger.emitPhaseChange(Phase.END);
        return { version: 1, kind: "terminal", stage: "commit_game" };
      });
      return;
    }
    if (cursor.ordinal !== state.statements.length) throw new Error("Retrospective cursor skipped a statement");
    const context = materializeRetrospectiveContext(this.frozenRetrospective, state);
    const turnId = `${base.execution.gameId}:turn:${base.execution.heads.turnSequence + 1}`;
    await this.executeDurableTurn({ branch: "single_provider", action: "retrospective-statement", actorIds: [context.self.id],
      providerActions: [{ actorId: context.self.id, action: "retrospective-statement", contractId: "retrospective.v1" }] }, async ctx => {
      await this.acceptRetrospectiveStatement(ctx, this.frozenRetrospective!, durableProviderLogicalCallId({ gameId: base.execution.gameId, turnId, subcallSlot: 1 }));
      const ordinal = cursor.ordinal + 1;
      return ordinal === state.definition.speakerIds.length
        ? { version: 1, kind: "retrospective", stage: "complete", definitionHash: cursor.definitionHash }
        : { version: 1, kind: "retrospective", stage: "statement", definitionHash: cursor.definitionHash, ordinal };
    });
  }

  private async acceptRetrospectiveStatement(ctx: PhaseRunnerContext, frozen: FrozenRetrospectiveGame, plannedCallId?: string): Promise<void> {
    const state = ctx.gameState.getDomainProjection().retrospective;
    if (!state) throw new Error("Retrospective statement has no definition");
    const context = materializeRetrospectiveContext(frozen, state);
    const agent = ctx.agents.get(context.self.id);
    if (!agent) throw new Error("Original retrospective contestant is unavailable");
    const phase = ctx.contextBuilder.buildPhaseContext(agent.id, Phase.RETROSPECTIVE, undefined, true);
    const callId = plannedCallId ?? providerLogicalCallId(ctx.gameState.gameId, {
      actor: { id: agent.id, name: agent.name, role: "player" }, action: "retrospective-statement",
      phase: Phase.RETROSPECTIVE, round: ctx.gameState.round,
      semantic: phase.providerSemanticCoordinate ?? { version: 1, kind: "phase_call", phase: Phase.RETROSPECTIVE,
        round: ctx.gameState.round, canonicalEventSequence: phase.providerCallBoundaryEventSequence ?? 0, callSlot: context.request.ordinal + 1 },
    });
    const response = await agent.getRetrospectiveStatement(phase, context, { signal: this.retrospectiveCancellation.signal })
      .catch(error => throwRetrospectiveFailure(error, "statement", this.retrospectiveCancellation.signal));
    if (this._aborted) throw new Error("Game run aborted");
    await ctx.beforeAcceptedCommit?.();
    const dialogueSequence = ctx.logger.nextProductDialogueSequence;
    ctx.gameState.recordRetrospective("retrospective.statement_recorded", { version: 1,
      definitionHash: state.definition.definitionHash, actorId: agent.id, ordinal: context.request.ordinal,
      priorStatementsHash: context.request.priorStatementsHash, requestHash: hashCanonicalJson(context.request), providerLogicalCallId: callId,
      speech: response.speech }, [{ kind: "transcript_entry", sequence: dialogueSequence, actorId: agent.id }]);
    ctx.logger.logPublic(agent.id, response.speech, Phase.RETROSPECTIVE);
  }

  private async runLocalRetrospective(ctx: PhaseRunnerContext, actor: PhaseActor): Promise<void> {
    const outcome = ctx.gameState.getDomainProjection().retrospectiveOutcomeSource;
    if (!outcome) throw new Error("Retrospective requires an accepted competitive outcome");
    const frozen = await this.initializeRetrospective({ transcriptThroughSequence: Math.max(0, ...ctx.logger.transcript.map(entry => entry.entrySequence ?? 0)),
      dialogueAnchors: [...this.localDialogueAnchors].map(([entrySequence, eventSequence]) => ({ entrySequence, eventSequence: Math.min(eventSequence, outcome.eventSequence) })) });
    this.frozenRetrospective = frozen;
    ctx.logger.emitPhaseChange(Phase.RETROSPECTIVE);
    ctx.gameState.recordRetrospective("retrospective.started", frozen.definition);
    await this.flushDurableEvents({ continueBuffering: true });
    for (let ordinal = 0; ordinal < frozen.definition.speakerIds.length; ordinal++) {
      await this.acceptRetrospectiveStatement(ctx, frozen);
      await this.flushDurableEvents({ continueBuffering: true });
    }
    ctx.gameState.recordRetrospective("retrospective.completed", retrospectiveCompletionProof(ctx.gameState.getDomainProjection().retrospective!));
    actor.send({ type: "RETROSPECTIVE_COMPLETE" });
    ctx.logger.emitPhaseChange(Phase.END);
  }

  private async runGameLoop(actor: PhaseActor): Promise<void> {
    let done = false;
    let lastLoopKey = "";
    let repeatedLoopCount = 0;
    const maxRepeatedLoopCount = 25;

    const completionPromise = new Promise<void>((resolve) => {
      actor.subscribe((snapshot) => {
        if (snapshot.status === "done") {
          done = true;
          resolve();
        }
      });
    });

    if (this.resumeFrom?.kind === "phase_boundary") {
      await this.hydratePhaseActorForResume(actor, this.resumeFrom.actorCoordinate);
    } else {
      // Advance past INIT
      actor.send({ type: "PHASE_COMPLETE" });
    }
    await new Promise((r) => setTimeout(r, 0));

    while (!done && !this._aborted) {
      const snapshot = actor.getSnapshot();
      const state = snapshot.value as string;
      const loopKey = `${state}:${this.gameState.round}:${this.logger.transcript.length}`;
      if (loopKey === lastLoopKey) {
        repeatedLoopCount += 1;
        if (repeatedLoopCount >= maxRepeatedLoopCount) {
          throw new Error(`Game loop stalled in phase-machine state "${state}" after ${repeatedLoopCount} unchanged iterations`);
        }
      } else {
        lastLoopKey = loopKey;
        repeatedLoopCount = 0;
      }

      const prc = this.buildPhaseRunnerContext();
      // --- Normal round phases ---
      if (state === "introduction") {
        await runIntroductionPhase(prc, actor);
        await this.diaryRoom.runDiaryRoom(Phase.INTRODUCTION);
        await this.diaryRoom.curateAndEmitHighlights(prc, Phase.INTRODUCTION);
      } else if (state === "lobby") {
        await runLobbyPhase(prc, actor);
      } else if (state === "vote") {
        await runVotePhase(prc, actor, () => this.emitHousePhaseBeat("empower_runoff", Phase.VOTE, "ordinary"));
      } else if (state === "format_menu") {
        await runFormatMenuPhase(prc, actor);
      } else if (state === "format_pick") {
        await runFormatPickPhase(prc, actor);
      } else if (state === "safety_bounce") {
        await startSafetyBounce(prc);
        while (safetyBounceBoard(prc).nextActorId !== null) await advanceSafetyBounce(prc);
        actor.send({ type: "PHASE_COMPLETE" });
      } else if (state === "format_mingle") {
        await runFormatMinglePhase(prc, actor, { completePhase: false });
        if (prc.formatKernelState.selectedFormat !== "two_names") {
          await runAllianceFormationPhase(prc);
          await runAllianceHuddleWindow(prc, actor, Phase.FORMAT_MINGLE);
        }
      } else if (state === "format_resolve") {
        if (this.gameState.gameSchemaVersion >= 2 && prc.formatKernelState.selectedFormat === "safety_bounce") await collectSafetyBounceBallots(prc);
        await runFormatResolvePhase(prc, actor);
        await this.runConfiguredDiaryRoom(Phase.FORMAT_RESOLVE);

        // Legacy classic path (not on default transitions; resume/old logs only)
      } else if (state === "post_vote_mingle") {
        await runMinglePhase(prc, actor, { phase: Phase.POST_VOTE_MINGLE });
      } else if (state === "power") {
        await runPowerPhase(prc, actor);
      } else if (state === "reveal") {
        await runRevealPhase(prc, actor);
      } else if (state === "pre_council_huddle") {
        await runAllianceHuddleWindow(prc, actor, Phase.PRE_COUNCIL_HUDDLE);
      } else if (state === "council") {
        await runCouncilPhase(prc, actor);
        await this.runConfiguredDiaryRoom(Phase.COUNCIL);

        // --- THE RECKONING (4 -> 3) ---
      } else if (state === "reckoning_lobby") {
        await runReckoningLobby(prc, actor);
      } else if (state === "reckoning_plea") {
        await runReckoningPlea(prc, actor);
      } else if (state === "reckoning_vote") {
        await runReckoningVote(prc, actor);

        // --- THE TRIBUNAL (3 -> 2) ---
      } else if (state === "tribunal_lobby") {
        await runTribunalLobby(prc, actor);
      } else if (state === "tribunal_accusation") {
        await runTribunalAccusation(prc, actor, this._currentAccusations);
      } else if (state === "tribunal_defense") {
        await runTribunalDefense(prc, actor, this._currentAccusations);
        this._currentAccusations.clear();
      } else if (state === "tribunal_vote") {
        await runTribunalVote(prc, actor);

        // --- THE JUDGMENT (2 finalists) ---
      } else if (state === "judgment_opening") {
        await runJudgmentOpening(prc, actor);
        await this.diaryRoom.runDiaryRoom(Phase.OPENING_STATEMENTS);
        await this.diaryRoom.curateAndEmitHighlights(prc, Phase.OPENING_STATEMENTS);
      } else if (state === "judgment_jury_questions") {
        await runJudgmentJuryQuestions(prc, actor);
      } else if (state === "judgment_closing") {
        await runJudgmentClosing(prc, actor);
      } else if (state === "judgment_jury_vote") {
        await runJudgmentJuryVote(prc, actor);

      } else if (state === "retrospective") {
        await this.runLocalRetrospective(prc, actor);
      } else if (state === "checkGameOver") {
        await new Promise((r) => setTimeout(r, 10));
      } else if (state === "end" || done) {
        break;
      } else {
        throw new Error(`Game loop reached unknown phase-machine state "${state}"`);
      }

      await new Promise((r) => setTimeout(r, 0));
      if (this._aborted && (this.durableEventSink || this.durableTurnStore)) {
        this.logger.dropStreamBuffer();
        throw new Error("Game run aborted");
      }
      await this.flushDurableEvents({
        continueBuffering: true,
        releaseStream: false,
      });

      const houseBeat = this.houseBeatForActorCoordinate(state);
      if (houseBeat) {
        await this.emitHousePhaseBeat(
          houseBeat.actorCoordinate,
          houseBeat.phase,
          houseBeat.beatClass,
          houseBeat.roundMilestone,
        );
      }
      await this.flushDurableEvents({
        continueBuffering: true,
        checkpointKind: "phase_boundary",
        phase: this.phaseForActorCoordinate(String(actor.getSnapshot().value))
          ?? this.gameState.getCanonicalEvents().at(-1)?.phase
          ?? Phase.INIT,
        phaseActor: actor,
      });
      const boundary = this.gameState.getCanonicalEvents().at(-1)?.sequence ?? 0;
      for (const entry of this.logger.transcript) if (entry.entrySequence !== undefined && !this.localDialogueAnchors.has(entry.entrySequence)) {
        this.localDialogueAnchors.set(entry.entrySequence, boundary);
      }
    }

    if (!this._aborted) {
      await completionPromise;
    }
  }

  private async tickPhaseActor(): Promise<void> {
    await new Promise((r) => setTimeout(r, 0));
  }

  private async completeResumePhase(actor: PhaseActor): Promise<void> {
    actor.send({ type: "PHASE_COMPLETE" });
    await this.tickPhaseActor();
  }

  private updateResumeAlivePlayers(actor: PhaseActor): void {
    actor.send({
      type: "UPDATE_ALIVE_PLAYERS",
      aliveIds: this.gameState.getAlivePlayers().map((player) => player.id),
    });
  }

  private assertResumeActorState(actor: PhaseActor, expected: GameRunnerResumeActorCoordinate): void {
    const actual = String(actor.getSnapshot().value);
    if (actual !== expected) {
      throw new Error(`Phase-boundary resume expected actor coordinate "${expected}" but hydrated "${actual}"`);
    }
  }

  private assertResumeActorRound(actor: PhaseActor, expectedRound: number): void {
    const actualRound = Number(actor.getSnapshot().context.round);
    if (actualRound !== expectedRound) {
      throw new Error(
        `Phase-boundary resume expected actor round ${expectedRound} but hydrated ${actualRound}`,
      );
    }
  }

  private latestCanonicalEvent<TType extends CanonicalGameEvent["type"]>(
    type: TType,
  ): Extract<CanonicalGameEvent, { type: TType }> | null {
    const events = this.resumeFrom?.canonicalEvents ?? [];
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const event = events[i];
      if (event?.type === type) {
        return event as Extract<CanonicalGameEvent, { type: TType }>;
      }
    }
    return null;
  }

  private hasCanonicalEvent(type: CanonicalGameEvent["type"]): boolean {
    return Boolean(this.resumeFrom?.canonicalEvents.some((event) => event.type === type));
  }

  private resumeEmpoweredId(round: number = this.gameState.round): UUID {
    const events = this.resumeFrom?.canonicalEvents ?? [];
    const empoweredId = resolveEmpoweredIdForRound(events, round);
    if (empoweredId) return empoweredId;

    // Fallback for pre-format coordinates that only require any resolved empower.
    const setEvent = this.latestCanonicalEvent("vote.empowered_set");
    if (setEvent) return setEvent.payload.empowered;

    const tallyEvent = this.latestCanonicalEvent("vote.empower_tally_resolved");
    if (tallyEvent?.payload.tied === null) return tallyEvent.payload.empowered;

    throw new Error("Phase-boundary resume missing resolved empowered player");
  }

  /**
   * Non-effectfully walk one completed standard round from format_menu through the
   * next lobby entry so actor.context.round catches up to durable gameState.round.
   */
  private async advanceResumeThroughCompletedFormatRound(actor: PhaseActor): Promise<void> {
    await this.completeResumePhase(actor); // format_menu → format_pick
    await this.completeResumePhase(actor); // format_pick → format_mingle
    await this.completeResumePhase(actor); // format_mingle → format_resolve
    await this.completeResumePhase(actor); // format_resolve → checkGameOver → lobby/endgame
  }

  /**
   * From lobby of the current actor round, walk to format_menu of that same round.
   */
  private async advanceResumeFromLobbyToFormatMenu(
    actor: PhaseActor,
    round: number,
  ): Promise<void> {
    await this.completeResumePhase(actor); // lobby → vote
    const empoweredId = this.resumeEmpoweredId(round);
    actor.send({ type: "VOTES_TALLIED", empoweredId });
    await this.completeResumePhase(actor); // vote → format_menu
  }

  private resumeCandidateResolution(): {
    candidates: [UUID, UUID] | null;
    autoEliminated: UUID | null;
  } {
    const event = this.latestCanonicalEvent("power.candidates_resolved");
    if (!event) {
      throw new Error("Phase-boundary resume missing power candidate resolution");
    }
    return {
      candidates: event.payload.candidates ? [...event.payload.candidates] : null,
      autoEliminated: event.payload.autoEliminated,
    };
  }

  private async hydratePhaseActorForResume(
    actor: PhaseActor,
    target: GameRunnerResumeActorCoordinate,
  ): Promise<void> {
    if (target === "mingle_i" || target === "pre_vote_huddle") {
      throw new Error(`Phase-boundary resume coordinate "${target}" retired with the pre-format social window`);
    }
    await this.completeResumePhase(actor);
    this.updateResumeAlivePlayers(actor);
    await this.completeResumePhase(actor);
    if (target === "lobby") {
      this.assertResumeActorState(actor, target);
      return;
    }

    if (!this.hasCanonicalEvent("round.started")) {
      throw new Error(`Phase-boundary resume to "${target}" missing round.started event`);
    }
    await this.completeResumePhase(actor);
    if (target === "vote") {
      this.assertResumeActorState(actor, target);
      return;
    }

    // Format phase-entry targets need actor.context.round to match durable gameState.round
    // so maxRounds game-over cannot under-count after multi-round resume. Endgame targets
    // keep the pre-existing single format walk + alive-count entry (they do not depend on
    // mid-format maxRounds equality the same way).
    const isFormatTarget =
      target === "format_menu" ||
      target === "format_pick" ||
      target === "format_mingle" ||
      target === "format_resolve";

    if (isFormatTarget) {
      {
        const roundOneEmpoweredId = this.resumeEmpoweredId(1);
        actor.send({ type: "VOTES_TALLIED", empoweredId: roundOneEmpoweredId });
        await this.completeResumePhase(actor); // vote → format_menu (round 1)
      }

      const targetRound = this.gameState.round;
      let actorRound = Number(actor.getSnapshot().context.round);
      while (actorRound < targetRound) {
        await this.advanceResumeThroughCompletedFormatRound(actor);
        const after = String(actor.getSnapshot().value);
        if (after !== "lobby") {
          throw new Error(
            `Phase-boundary resume catch-up expected lobby while advancing to round ${targetRound}, hydrated "${after}"`,
          );
        }
        actorRound = Number(actor.getSnapshot().context.round);
        await this.advanceResumeFromLobbyToFormatMenu(actor, actorRound);
        actorRound = Number(actor.getSnapshot().context.round);
      }

      // Non-effectful mid-round walk to the format phase-entry target.
      if (target === "format_menu") {
        this.assertResumeActorState(actor, target);
        this.assertResumeActorRound(actor, targetRound);
        return;
      }
      if (target === "format_pick") {
        await this.completeResumePhase(actor); // format_menu → format_pick
        this.assertResumeActorState(actor, target);
        this.assertResumeActorRound(actor, targetRound);
        return;
      }
      if (target === "format_mingle") {
        await this.completeResumePhase(actor); // format_menu → format_pick
        await this.completeResumePhase(actor); // format_pick → format_mingle
        this.assertResumeActorState(actor, target);
        this.assertResumeActorRound(actor, targetRound);
        return;
      }
      // format_resolve
      await this.completeResumePhase(actor); // format_menu → format_pick
      await this.completeResumePhase(actor); // format_pick → format_mingle
      await this.completeResumePhase(actor); // format_mingle → format_resolve
      this.assertResumeActorState(actor, target);
      this.assertResumeActorRound(actor, targetRound);
      return;
    }

    // Endgame / post-elim resume after format kernel: single non-effectful format walk,
    // then alive-count checkGameOver (pre-existing endgame hydration contract).
    const empoweredId = this.resumeEmpoweredId();
    actor.send({ type: "VOTES_TALLIED", empoweredId });
    await this.completeResumePhase(actor); // vote → format_menu

    const isEndgameTarget =
      target.startsWith("reckoning_") ||
      target.startsWith("tribunal_") ||
      target.startsWith("judgment_");
    if (isEndgameTarget || target === "post_vote_mingle" || target === "power" || target === "reveal" || target === "pre_council_huddle" || target === "council") {
      await this.completeResumePhase(actor); // format_menu → format_pick
      await this.completeResumePhase(actor); // format_pick → format_mingle
      await this.completeResumePhase(actor); // format_mingle → format_resolve
      this.updateResumeAlivePlayers(actor);
      await this.completeResumePhase(actor); // format_resolve → checkGameOver → endgame/lobby
      if (isEndgameTarget) {
        // fall through to endgame stage walk below
      } else if (target === "post_vote_mingle" || target === "power" || target === "reveal" || target === "pre_council_huddle" || target === "council") {
        throw new Error(
          `Phase-boundary resume to classic coordinate "${target}" is not supported after format-kernel cutover.`,
        );
      }
    }

    if (
      target === "reckoning_lobby" ||
      target === "tribunal_lobby" ||
      target === "judgment_opening"
    ) {
      this.assertResumeActorState(actor, target);
      return;
    }

    if (target === "reckoning_plea" || target === "reckoning_vote") {
      this.assertResumeActorState(actor, "reckoning_lobby");
      await this.completeResumePhase(actor);
      if (target === "reckoning_plea") {
        this.assertResumeActorState(actor, target);
        return;
      }
      await this.completeResumePhase(actor);
      this.assertResumeActorState(actor, target);
      return;
    }

    if (target === "tribunal_accusation" || target === "tribunal_defense" || target === "tribunal_vote") {
      this.assertResumeActorState(actor, "tribunal_lobby");
      await this.completeResumePhase(actor);
      if (target === "tribunal_accusation") {
        this.assertResumeActorState(actor, target);
        return;
      }
      await this.completeResumePhase(actor);
      if (target === "tribunal_defense") {
        this.assertResumeActorState(actor, target);
        return;
      }
      await this.completeResumePhase(actor);
      this.assertResumeActorState(actor, target);
      return;
    }

    if (
      target === "judgment_jury_questions" ||
      target === "judgment_closing" ||
      target === "judgment_jury_vote"
    ) {
      this.assertResumeActorState(actor, "judgment_opening");
      await this.completeResumePhase(actor);
      if (target === "judgment_jury_questions") {
        this.assertResumeActorState(actor, target);
        return;
      }
      await this.completeResumePhase(actor);
      if (target === "judgment_closing") {
        this.assertResumeActorState(actor, target);
        return;
      }
      await this.completeResumePhase(actor);
      this.assertResumeActorState(actor, target);
      return;
    }

    this.assertResumeActorState(actor, target);
  }

  private houseRoundSummariesEnabled(): boolean {
    return this.config.enableHouseRoundSummaries !== false;
  }

  private houseLongFormSummariesEnabled(): boolean {
    return this.config.enableHouseLongFormSummaries === true;
  }

  private houseBeatForActorCoordinate(
    actorCoordinate: string,
  ): {
    actorCoordinate: HouseSummaryActorCoordinate;
    phase: Phase;
    beatClass: HouseBeatClass;
    roundMilestone: boolean;
  } | null {
    if (!isHouseSummaryActorCoordinate(actorCoordinate)) return null;
    const phase = this.phaseForActorCoordinate(actorCoordinate);
    if (!phase) return null;
    if (actorCoordinate === "power") {
      const automaticElimination = this.gameState.councilCandidates === null;
      return {
        actorCoordinate,
        phase,
        beatClass: automaticElimination ? "milestone" : "ordinary",
        roundMilestone: automaticElimination,
      };
    }
    const roundMilestone = actorCoordinate === "format_resolve" || actorCoordinate === "council";
    const endgameMilestone = actorCoordinate === "reckoning_vote"
      || actorCoordinate === "tribunal_vote"
      || actorCoordinate === "judgment_jury_vote";
    return {
      actorCoordinate,
      phase,
      beatClass: roundMilestone || endgameMilestone ? "milestone" : "ordinary",
      roundMilestone,
    };
  }

  private requireHouseBeat(actorCoordinate: string): DurableHouseBeatInput {
    const beat = this.houseBeatForActorCoordinate(actorCoordinate);
    if (!beat) {
      throw new Error(`Missing House cadence metadata for ${actorCoordinate}`);
    }
    return beat;
  }

  private emitHousePhaseTelemetry(
    telemetry: HouseSummaryPhaseTelemetry,
    logger: TranscriptLogger = this.logger,
  ): void {
    this.houseSummaryTelemetry.push(telemetry);
    logger.emitAgentTurn({
      phase: telemetry.phase,
      action: "house-summary-phase-telemetry",
      actor: { name: "House", role: "house" },
      visibility: "private",
      response: { telemetry },
      scope: "thinking",
    });
  }

  private buildHousePhaseTelemetry(
    result: HouseSummaryAttemptResult,
    pendingDelta: HouseSummaryPhaseTelemetry["pendingDelta"],
  ): HouseSummaryPhaseTelemetry {
    return {
      version: 2,
      boundaryId: result.boundary.id,
      actorCoordinate: result.boundary.actorCoordinate,
      round: result.boundary.round,
      phase: result.boundary.phase,
      beatClass: result.boundary.beatClass,
      status: result.status,
      providerCalls: result.providerCalls,
      usageAvailable: result.usage.every((entry) => (
        entry.responseId !== null
        && entry.serviceTier !== null
        && entry.promptTokens !== null
        && entry.cachedTokens !== null
        && entry.cacheWriteTokens !== null
        && entry.completionTokens !== null
        && entry.reasoningTokens !== null
        && entry.totalTokens !== null
      )),
      usage: result.usage.map((entry) => ({ ...entry })),
      pendingDelta,
    };
  }

  private async emitHousePhaseBeat(
    actorCoordinate: HouseSummaryActorCoordinate,
    phase: Phase,
    beatClass: HouseBeatClass,
    roundMilestone = false,
  ): Promise<void> {
    this.houseNarrativeContinuity = await this.emitHousePhaseBeatForContext(
      this.buildPhaseRunnerContext(),
      this.houseNarrativeContinuity,
      { actorCoordinate, phase, beatClass, roundMilestone },
    );
  }

  private async emitHousePhaseBeatForContext(
    context: PhaseRunnerContext,
    initialContinuity: HouseNarrativeContinuityV2,
    beat: DurableHouseBeatInput,
  ): Promise<HouseNarrativeContinuityV2> {
    const { actorCoordinate, phase, beatClass, roundMilestone } = beat;
    const continuity = structuredClone(initialContinuity);
    const round = context.gameState.round;
    if (!this.houseRoundSummariesEnabled()) {
      return continuity;
    }
    const projection = context.gameState.getDomainProjection();
    const events = context.gameState.getCanonicalEvents();
    if (actorCoordinate === "empower_runoff" && !events.some(event => event.round === round && event.type === "vote.empower_tally_resolved" && event.payload.method === "tie_pending")) return continuity;
    const narrationContext = compileHouseNarrationContext({
      playerGendersById: Object.fromEntries(context.gameState.getAllPlayers().map(player => [player.id, player.gender ?? null])),
      empowerRevoteVersion: context.gameState.empowerRevoteVersion,
      actorCoordinate,
      round,
      phase,
      beatClass,
      events,
      projection,
      transcript: context.logger.dialogueEntriesAfter(
        continuity.examinedDialogueHead,
      ),
      diaryEntries: context.diaryRoom.diaryEntries,
      afterCanonicalSequence: continuity.examinedCanonicalHead,
      afterDialogueSequence: continuity.examinedDialogueHead,
    });

    if (!narrationContext.material) {
      continuity.examinedCanonicalHead = narrationContext.boundary.canonicalHead;
      continuity.examinedDialogueHead = narrationContext.boundary.dialogueHead;
      this.emitHousePhaseTelemetry({
        version: 2,
        boundaryId: narrationContext.boundary.id,
        actorCoordinate,
        round,
        phase,
        beatClass,
        status: "preflight_skipped",
        providerCalls: 0,
        usageAvailable: true,
        usage: [],
        pendingDelta: "none",
      }, context.logger);
      return continuity;
    }

    const isFirstRoundMilestone = roundMilestone && !continuity.recentBeats.some(
      (priorBeat) => priorBeat.boundary.round === round && priorBeat.boundary.beatClass === "milestone",
    );
    const hadPendingDelta = continuity.pendingDeltaCarry === 1;
    let result: HouseSummaryAttemptResult = await context.houseInterviewer.generateHouseSummary({
      narrationContext,
      continuity,
    });

    if (result.status === "emitted") {
      const maxSummaryCharacters = houseSummaryCharacterLimit(beatClass);
      const validSummary = result.beat === null || (
        houseSummaryBoundariesEqual(result.beat.boundary, narrationContext.boundary)
        && result.beat.version === 2
        && isBoundedHouseAuthoredText(result.beat.publicSummary, maxSummaryCharacters)
      );
      const validNotebook = result.privateNarrativeNotebook === null
        || isBoundedHouseAuthoredText(
          result.privateNarrativeNotebook,
          HOUSE_PRIVATE_NARRATIVE_NOTEBOOK_MAX_CHARACTERS,
        );
      const failureReason = !houseSummaryBoundariesEqual(result.boundary, narrationContext.boundary)
        ? "house_summary_boundary_mismatch"
        : result.beat === null && result.privateNarrativeNotebook === null
          ? "empty_house_narrative_update"
          : !validSummary
            ? "house_summary_presentation_invalid"
            : !validNotebook
              ? "house_notebook_presentation_invalid"
              : null;
      if (failureReason !== null) {
        result = {
          status: "failed",
          reason: failureReason,
          boundary: narrationContext.boundary,
          providerCalls: result.providerCalls,
          usage: result.usage.map((entry) => ({ ...entry })),
          ...(result.thinking ? { thinking: result.thinking } : {}),
          ...(result.reasoningContext ? { reasoningContext: result.reasoningContext } : {}),
        };
      }
    }

    let pendingDelta: HouseSummaryPhaseTelemetry["pendingDelta"] = "none";
    if (result.status === "emitted") {
      if (result.beat) {
        const publicSummary = result.beat.publicSummary;
        context.logger.emitAgentTurn({
          phase,
          action: "house-mc-summary",
          actor: { name: "House", role: "house" },
          visibility: "system",
          response: { summary: publicSummary },
          scope: "system",
          text: publicSummary,
        });
        context.logger.logSystem(publicSummary, phase, undefined, undefined, "house_summary", undefined,
          narrationContext.resultFocus ? {eventSequence: narrationContext.resultFocus.sequence, authoringRevision: "results-mc-v1"} : undefined);
      }
      const acceptedBeat = result.beat ? structuredClone(result.beat) : null;
      const nextContinuity: HouseNarrativeContinuityV2 = {
        version: 2,
        gameId: context.gameState.gameId,
        recentBeats: acceptedBeat
          ? appendRecentHouseNarrativeBeat(continuity.recentBeats, acceptedBeat)
          : continuity.recentBeats.map((priorBeat) => structuredClone(priorBeat)),
        privateNarrativeNotebook: result.privateNarrativeNotebook
          ?? continuity.privateNarrativeNotebook,
        examinedCanonicalHead: narrationContext.boundary.canonicalHead,
        examinedDialogueHead: context.logger.dialogueHead,
        pendingDeltaCarry: 0,
      };
      Object.assign(continuity, nextContinuity);
      pendingDelta = hadPendingDelta ? "carried" : "none";
    } else if (result.status === "model_skipped") {
      continuity.examinedCanonicalHead = narrationContext.boundary.canonicalHead;
      continuity.examinedDialogueHead = narrationContext.boundary.dialogueHead;
      continuity.pendingDeltaCarry = 0;
      pendingDelta = hadPendingDelta ? "dropped" : "none";
    } else if (hadPendingDelta) {
      continuity.examinedCanonicalHead = narrationContext.boundary.canonicalHead;
      continuity.examinedDialogueHead = narrationContext.boundary.dialogueHead;
      continuity.pendingDeltaCarry = 0;
      pendingDelta = "dropped";
    } else {
      continuity.pendingDeltaCarry = 1;
      pendingDelta = "carried";
    }
    this.emitHousePhaseTelemetry(
      this.buildHousePhaseTelemetry(result, pendingDelta),
      context.logger,
    );

    if (isFirstRoundMilestone && this.houseLongFormSummariesEnabled()) {
      await this.emitHouseLongFormSummary(context, continuity, phase, narrationContext);
    }
    return continuity;
  }

  private async emitHouseLongFormSummary(
    context: PhaseRunnerContext,
    continuity: HouseNarrativeContinuityV2,
    phase: Phase,
    narrationContext: import("./house-summary-frontier").HouseNarrationContext,
  ): Promise<void> {
    const coveredWindow: HouseCoveredWindow = {
      fromRound: 1,
      toRound: context.gameState.round,
      toPhase: phase,
    };
    const summary = await context.houseInterviewer.generateLongFormGameplaySummary({
      gameId: context.gameState.gameId,
      round: context.gameState.round,
      phase,
      kind: "long-form",
      coveredWindow,
      narrationContext,
      recentPublicBeats: continuity.recentBeats.map((priorBeat) => structuredClone(priorBeat)),
      privateNarrativeNotebook: continuity.privateNarrativeNotebook,
    });
    if (!summary) return;
    context.logger.emitAgentTurn({
      phase,
      action: "house-long-form-summary",
      actor: { name: "House", role: "house" },
      visibility: "private",
      response: {
        summary: summary.summary,
        kind: summary.kind,
        coveredWindow: summary.coveredWindow,
      },
      thinking: summary.thinking,
      reasoningContext: summary.reasoningContext,
      scope: "system",
      text: summary.summary,
    });
  }

  private async runConfiguredDiaryRoom(phase: Phase): Promise<void> {
    if (!this.config.diaryRoomAfterPhases?.includes(phase)) {
      return;
    }
    await this.diaryRoom.runDiaryRoom(phase);
    await this.diaryRoom.curateAndEmitHighlights(this.buildPhaseRunnerContext(), phase);
  }
}
