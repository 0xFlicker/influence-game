/**
 * @influence/engine — public API
 *
 * Re-exports everything downstream packages need.
 */

// Core types
export * from "./types";
export {
  recordDecisionRepair,
  sanitizeRepairValue,
} from "./engine-fallback";
export type {
  DecisionRepairContext,
  DecisionRepairRecord,
  DecisionRepairSink,
} from "./engine-fallback";
export * from "./alliance-introductions";
export * from "./alliance-introduction-presentation";
export * from "./diary-highlights";
export * from "./diary-highlight-presentation";
export * from "./empower-revote-rules";
export * from "./retrospective";
export * from "./retrospective-progress";
export * from "./retrospective-failure";
export * from "./retrospective-budget";
export * from "./retrospective-context";
export * from "./retrospective-invocation";
export * from "./fixtures/retrospective-agent";
export * from "./influence-retrospective";
export * from "./werewolf/retrospective";
export {
  costHouseProviderUsage,
  costHouseSummaryGame,
} from "./house-summary-accounting";
export type {
  HouseSummaryBoundaryCost,
  HouseSummaryCostLine,
  HouseSummaryCostResult,
  HouseSummaryGameCost,
} from "./house-summary-accounting";
export { AGENT_PROFILE_LIMITS } from "./agent-profile-contract";
export {
  HOUSE_SUMMARY_ACTOR_COORDINATES,
  isHouseSummaryActorCoordinate,
} from "./house-summary-frontier";
export type { HouseSummaryActorCoordinate } from "./house-summary-frontier";
export {HOUSE_RESULT_EVENTS,selectHouseResultEvent} from "./house-summary-frontier";
export * from "./player-belief-ledger";
export * from "./round-digest";
export {
  LEGACY_ENGINE_DRAINED_CUTOVER_CODE,
  LegacyEngineDrainedCutoverError,
  isLegacyPreCutoverContinuityCapsule,
} from "./player-continuity";

// Game state
export { GameState, createUUID } from "./game-state";
export { ContextBuilder } from "./context-builder";
export { TranscriptLogger } from "./transcript-logger";
export type { GameStateOptions } from "./game-state";

// Official huddle outcome compact projection / authorization
export {
  actorAuthorizedForHuddleOutcome,
  authorizedCompactHuddleOutcomesForActor,
  decodeLegacyAllianceHuddleOutcomeV1,
  formatAllianceHuddleFact,
  formatAllianceHuddleFacts,
  hasRecallParticipantSnapshot,
  normalizeAllianceHuddleOutcome,
  toCompactAllianceHuddleOutcome,
  withParticipantSnapshotFromSession,
} from "./alliance-huddle-outcome";
export type {
  AllianceHuddlePlayerName,
  LegacyAllianceHuddleOutcomeV1Metadata,
} from "./alliance-huddle-outcome";

// Selective context recall (pure compiler)
export {
  RECALL_BUDGET_ENVELOPES,
  RECALL_PROMOTION_TOKEN_REDUCTION_TARGET,
  RECALL_RECEIPT_FORBIDDEN_CONTENT_MARKERS,
  buildRecallEvidenceBoundaryKey,
  collectAuthorizedCandidates,
  compileRecallPlan,
  compileRecallSeedTerms,
  emptyRecallContinuitySnapshot,
  estimateTokensFromChars,
  evaluateRecallPromotionCase,
  expectedProtectedCoverageFromInputs,
  isActorAuthorizedDialogueCandidate,
  isStructuralRecallEvaluationJson,
  measureStructuredChars,
  projectAuthorizedCandidate,
  projectBoardContractFacts,
  projectProtectedHuddleOutcomes,
  renderHistoricalEvidenceSection,
  renderHotActiveRoomSection,
  renderProtectedHuddleOutcomesSection,
  scoreAndRankCandidates,
  serializeRecallPlan,
  serializeRecallPlanReceipt,
  toStructuralRecallPlanReceipt,
  tokenizeRecallText,
} from "./context-recall-plan";
export type {
  CompileRecallPlanParams,
  ProjectedRecallCandidate,
  RecallBudgetEnvelope,
  RecallPlanSelectionExplanation,
  RecallPromotionCaseInput,
  RecallPromotionCaseResult,
  RecallProtectedCoverageExpectation,
  ScoredRecallCandidate,
} from "./context-recall-plan";

// Canonical accepted domain events and projections
export { CanonicalEventLog } from "./canonical-event-log";
export type { CanonicalEventListener } from "./canonical-event-log";
export {
  ACCEPTED_ACTION_REGISTRY,
  acceptedActionRegistryEntry,
  acceptedActionSourcePointerMatches,
  assertCanonicalGameEvent,
  canonicalEventIsVisibleTo,
  isSupportedCanonicalPayloadVersion,
  validateCanonicalGameEvent,
} from "./canonical-events";
export type {
  CanonicalEventEnvelope,
  CanonicalEventQueryMode,
  CanonicalEventSource,
  CanonicalEventVisibility,
  CanonicalGameEvent,
  CanonicalGameEventType,
  CanonicalSourcePointer,
  CanonicalSourcePointerKind,
  AcceptedActionSourcePointerMatch,
  EndgameSpeechKind,
  FormalSpeechProvenance,
  JudgmentSpeechKind,
  JudgmentSpeechProvenance,
  AnyFormatResolutionPayload,
  FormatResolutionAggregate,
  FormatResolutionPayload,
  FormatResolutionPayloadV1,
  FormatResolutionPayloadV2,
} from "./canonical-events";
export {
  projectFormatBallotPresentation,
  projectViewerDecisionEvent,
  reconstructSafetyBouncePrefix,
} from "./viewer-decision-events";
export type {
  ReconstructSafetyBouncePrefixOptions,
  SafetyBounceCompletion,
  SafetyBouncePrefix,
  SafetyBouncePrefixDiagnostic,
  SafetyBouncePrefixDiagnosticCode,
  SafetyBounceRosterPlayer,
  ViewerDecisionEvent,
  ViewerDecisionEventBase,
  ViewerDecisionEventType,
  FormatBallotPresentationStatus,
  ProjectedFormatBallotEntry,
  ProjectedFormatBallotPresentation,
  ProjectFormatBallotPresentationOptions,
  ViewerFormatResolutionPayload,
} from "./viewer-decision-events";
export {
  buildFormalSpeechCorrelationKey,
  commitAcceptedFormalSpeech,
  createAcceptedFormalSpeech,
  formalSpeechDisplayText,
  formalSpeechLaneForKind,
  ENDGAME_SPEECH_EVENT_TYPE,
  ENDGAME_SPEECH_KINDS,
  FORMAL_SPEECH_KINDS,
  FORMAL_SPEECH_VOCABULARY,
  JUDGMENT_SPEECH_EVENT_TYPE,
  JUDGMENT_SPEECH_KINDS,
} from "./accepted-formal-speech";
export type {
  AcceptedFormalSpeech,
  CommitAcceptedFormalSpeechResult,
  CreateAcceptedFormalSpeechInput,
  FormalSpeechAgentTurnInput,
  FormalSpeechKind,
  FormalSpeechLane,
  FormalSpeechPresentation,
  FormalSpeechVocabulary,
} from "./accepted-formal-speech";
export {
  applyCanonicalEvent,
  createEmptyProjection,
  replayCanonicalEvents,
} from "./game-projection";
export type {
  CanonicalGameProjection,
  ProjectedPlayer,
  ProjectedRoomAllocation,
} from "./game-projection";
export {
  buildCompletedGameResults,
  buildCompletedGameResultsRound,
  buildCompletedGameResultsSummary,
} from "./completed-game-results";
export type {
  BuildCompletedGameResultsOptions,
  CompletedGameResultsAvailabilityStatus,
  CompletedGameResultsCompactJury,
  CompletedGameResultsDiagnostic,
  CompletedGameResultsElimination,
  CompletedGameResultsEndgameElimination,
  CompletedGameResultsEndgameVoteEntry,
  CompletedGameResultsFormatRecap,
  CompletedGameResultsFormatScoring,
  CompletedGameResultsJury,
  CompletedGameResultsJuryVoteCount,
  CompletedGameResultsJuryVoteEntry,
  CompletedGameResultsMajorityEliminationScore,
  CompletedGameResultsPlayer,
  CompletedGameResultsRead,
  CompletedGameResultsRound,
  CompletedGameResultsRoundRead,
  CompletedGameResultsRoundSummary,
  CompletedGameResultsSafetyBounceRecap,
  CompletedGameResultsSafetyBounceScore,
  CompletedGameResultsSaveOrEliminateScore,
  CompletedGameResultsSource,
  CompletedGameResultsSummaryRead,
  CompletedGameResultsTerminalFallback,
  CompletedGameResultsVoteBombScore,
  CompletedGameResultsVotePattern,
} from "./completed-game-results";
export { buildPostgameAnalysisProjection } from "./postgame-analysis";
export type {
  BuildPostgameAnalysisOptions,
  PostgameAllianceOutcomeSummary,
  PostgameAllianceSummary,
  PostgameAllianceSummaryEntry,
  PostgameAnalysisDetailLevel,
  PostgameAnalysisDiagnostic,
  PostgameAnalysisEvidenceRef,
  PostgameAnalysisProjection,
  PostgameBootOrderEntry,
  PostgameDerivedText,
  PostgameDerivedVoteCohort,
  PostgameDerivationConfidence,
  PostgameFinalVote,
  PostgameHighlightedElimination,
  PostgameHighlightedEliminationReason,
  PostgameJuryBreakdown,
  PostgameJuryVoteEntry,
  PostgameMomentumSegment,
  PostgamePlayerFormatBallotByRound,
  PostgamePlayerGameSummary,
  PostgamePlayerMajorityAlignment,
  PostgamePlayerShape,
  PostgamePlayerShapeValue,
  PostgamePlayerVoteByRound,
  PostgameRoundAllianceActivity,
  PostgameRoundSummary,
  PostgameTurningPoint,
  PostgameTurningPointType,
  PostgameVoteCount,
} from "./postgame-analysis";
export { buildHouseHighlightsProjection } from "./postgame-highlights";
export type {
  BuildHouseHighlightsOptions,
  HouseHighlightCategory,
  HouseHighlightDeepLink,
  HouseHighlightReceipt,
  HouseHighlightReceiptTier,
  HouseHighlightsCandidateDiagnostic,
  HouseHighlightsCut,
  HouseHighlightsProjection,
  HouseHighlightsState,
  HouseHighlightSceneCard,
  HouseHighlightBackdropCategory,
  HouseHighlightShareFraming,
  HouseHighlightTruthOverlay,
  HouseHighlightVisualBackdrop,
  HouseHighlightVisualBrief,
  HouseHighlightVisualBriefDiagnostics,
  HouseHighlightVisualCard,
  HouseHighlightVisualCardFact,
  HouseHighlightVisualCardFactKind,
  HouseHighlightVisualCardTemplate,
  HouseHighlightVisualSlot,
  HouseHighlightVisualSlotKey,
  HouseHighlightVisualSlotSource,
  HouseHighlightVisualType,
  PlayerRef,
} from "./postgame-highlights";
export {
  HOUSE_HIGHLIGHTS_TRAILER_MANIFEST_VERSION,
  HOUSE_HIGHLIGHTS_TRAILER_MEDIA_TYPE,
  HOUSE_HIGHLIGHTS_TRAILER_TIMING_CONTRACT_VERSION,
  HOUSE_HIGHLIGHTS_TRAILER_WIDTH,
  HOUSE_HIGHLIGHTS_TRAILER_HEIGHT,
  HOUSE_HIGHLIGHTS_TRAILER_FPS,
  HOUSE_HIGHLIGHTS_TRAILER_CAST_SECONDS,
  HOUSE_HIGHLIGHTS_TRAILER_SCENE_SECONDS,
  HOUSE_HIGHLIGHTS_TRAILER_FINAL_VOTE_SECONDS,
  HOUSE_HIGHLIGHTS_TRAILER_WINNER_SECONDS,
  HOUSE_HIGHLIGHTS_TRAILER_PLAYER_RESULT_SECONDS,
  assertHouseHighlightsTrailerManifest,
  buildHouseHighlightsTrailerCueSheet,
  buildHouseHighlightsTrailerManifest,
  parseHouseHighlightsTrailerManifest,
  serializeHouseHighlightsTrailerManifest,
  validateHouseHighlightsTrailerManifest,
} from "./postgame-media/house-highlights-trailer-manifest";
export { hashHouseHighlightsTrailerManifest } from "./postgame-media/house-highlights-trailer-manifest-hash";
export type {
  HouseHighlightsTrailerAgent,
  HouseHighlightsTrailerAgentStatus,
  HouseHighlightsTrailerCueSegment,
  HouseHighlightsTrailerCueSegmentKind,
  HouseHighlightsTrailerCueSheet,
  HouseHighlightsTrailerFact,
  HouseHighlightsTrailerFinalVote,
  HouseHighlightsTrailerFinalVoteGroup,
  HouseHighlightsTrailerManifest,
  InfluenceTrailerManifest,
  HouseHighlightsTrailerManifestBuildInput,
  HouseHighlightsTrailerManifestErrorCode,
  HouseHighlightsTrailerManifestValidationResult,
  HouseHighlightsTrailerHighlightsResponse,
  HouseHighlightsTrailerPlayerRef,
  HouseHighlightsTrailerPlayerResult,
  HouseHighlightsTrailerResultsResponse,
  HouseHighlightsTrailerSourcePlayer,
  HouseHighlightsTrailerSourceRound,
  HouseHighlightsTrailerSourceScene,
  HouseHighlightsTrailerScenelet,
} from "./postgame-media/house-highlights-trailer-manifest";
export { HouseHighlightsTrailerManifestError } from "./postgame-media/house-highlights-trailer-manifest";
export { buildPostVotePressureProjection } from "./post-vote-pressure";
export type {
  PostVotePressurePlayer,
  PostVotePressureProjection,
  PostVotePressureStatus,
} from "./post-vote-pressure";
export { resolveGameKernel } from "./game-kernel";
export type {
  GameKernel,
  GameKernelContradictionDiagnostic,
  GameKernelSource,
  ResolveGameKernelOptions,
  ResolveGameKernelResult,
} from "./game-kernel";
export {
  buildRevealedRoundFacts,
  replayCanonicalEventsWithRounds,
  snapshotRoundFactsProjection,
} from "./revealed-round-facts";
export type {
  BuildRevealedRoundFactsOptions,
  CanonicalReplayWithRounds,
  RoundFactsProjectionContext,
  RevealedCanonicalFactsStatus,
  RevealedCouncilFacts,
  RevealedCouncilVoteLedgerEntry,
  RevealedEndgameFacts,
  RevealedEndgameVoteEntry,
  RevealedExposureBenchEntry,
  RevealedExposureResolutionSummary,
  RevealedFactsDiagnosticSeverity,
  RevealedFactsStatus,
  RevealedFormatBallotEntry,
  RevealedFormatBallotPresentation,
  RevealedFormatBouncePointer,
  RevealedFormatFacts,
  RevealedMajorityEliminationFacts,
  RevealedPlayerRef,
  RevealedPowerActionSummary,
  RevealedPowerFacts,
  RevealedRoundFacts,
  RevealedRoundFactsAvailability,
  RevealedRoundFactsDiagnostic,
  RevealedRoundFactsRead,
  RevealedSafetyBounceFacts,
  RevealedSaveOrEliminateFacts,
  RevealedStandardVoteFacts,
  RevealedVoteBombFacts,
  RevealedVoteCount,
  RevealedVoteLedgerEntry,
} from "./revealed-round-facts";
export {
  createGameMcpServer,
  GameMcpJsonRpcServer,
  GameMcpReadModel,
  MCP_FORMAT_FACT_TYPES,
  runStdioGameMcpServer,
  toGameMcpFormatSurface,
} from "./game-mcp";
export type {
  GameMcpEventFilter,
  GameMcpEventResult,
  GameMcpGameFilter,
  GameMcpGameSummary,
  GameMcpLinkedRecords,
  GameMcpLogRecord,
  GameMcpSearchOptions,
  GameMcpSearchResult,
  GameMcpSessionFilter,
  GameMcpSessionStatus,
  GameMcpSessionSummary,
  GameMcpSourceCitation,
  GameMcpSourceKind,
  GameMcpFormatSurface,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./game-mcp";
export {
  EDGE_SMOKE_DUSK_EXPECTED,
  EDGE_SMOKE_DUSK_GAME_ID,
  EDGE_SMOKE_DUSK_PLAYERS,
  createEdgeSmokeDuskEvents,
} from "./fixtures/edge-smoke-dusk";

// Event bus
export { GameEventBus } from "./event-bus";

// Phase machine
export { createPhaseMachine } from "./phase-machine";
export type {
  PhaseMachineContext,
  PhaseMachineInput,
  PhaseMachineEvent,
  PhaseMachineEmitted,
  PhaseMachine,
} from "./phase-machine";

// Game runner
export { GameRunner } from "./game-runner";
export type { ActorWitnessV1, AgentResponse, AgentTurnEvent, AllianceAction, AllianceActionBase, AllianceActionKind, AllianceActionOpportunity, AllianceActionOpportunityTerms, AllianceAmendAction, AllianceCounterAction, AlliancePassAction, AllianceProposalAction, AllianceProposalResponseAction, CheckpointBoundaryIdentityV1, CurrentAccusationRecordV1, CurrentAccusationsAccumulatorV1, EmpowerRevoteAction, FormatDecisionFallbackReason, FormatDecisionProvenance, GameCheckpointCapsule, GameCheckpointKind, GameRunnerOptions, IAgent, MingleInboxReplay, MingleIntentAction, MingleIntentSummary, MinglePreferredRoomSize, MingleTurnAction, PhaseAccumulatorRegistryV1, PhaseContext, PlayerContinuityCapsule, PowerLobbyExposure, PrivateDecisionTrace, PrivateDecisionTraceActor, PrivateDecisionTraceActorRole, PrivateDecisionTraceBoundary, PrivateDecisionTraceContext, PrivateDecisionTraceMessage, PrivateDecisionTraceToolCall, PrivateTraceSink, PromptReuseReceipt, ProviderReasoningSummary, ProviderReasoningSummaryMode, RuntimeSnapshotV1, StrategicLens, StrategicDecisionMetadata, TargetDecision, TokenCostCursor, TranscriptDialogueContext, TranscriptDialogueContextV1, TranscriptDialogueKind, TranscriptEntry, TranscriptWatermarkV1, RecallPromptClass, RecallContinuitySnapshot, RecallBoardContractFacts, RecallProtectedHuddleOutcome, RecallHotMessage, RecallHistoryDialogueEvidence, RecallPlanBudgetLedger, RecallPlanProtectedLane, RecallPlanHotLane, RecallPlanHistoryLane, RecallPlanReceipt, RecallPlan, GameStreamEvent, GameStateSnapshot } from "./game-runner";
export type {
  DurableGameTurnCommittedV1,
  DurableGameTurnInitializationV1,
  DurableGameTurnPlanV1,
  DurableGameTurnSnapshotV1,
  DurableGameTurnStore,
  DurableProviderTurnBinding,
  HouseGameplaySummaryContext,
  HouseGameplaySummaryResult,
  HouseNarrativeTurnContext,
  HouseSummaryAttemptResult,
  HouseSummaryEmittedResult,
  HouseSummaryFailedResult,
  HouseSummaryModelSkippedResult,
} from "./game-runner.types";
export {
  HOUSE_NARRATIVE_CONTINUITY_VERSION,
  HOUSE_PRIVATE_NARRATIVE_NOTEBOOK_MAX_CHARACTERS,
  appendRecentHouseNarrativeBeat,
  compileHouseNarrationContext,
  createEmptyHouseNarrativeContinuity,
  parseHouseNarrativeContinuity,
} from "./house-summary-frontier";
export type {
  HouseBeatClass,
  HouseBeatStatus,
  HouseNarrationCanonicalEvent,
  HouseNarrationContext,
  HouseNarrationDiaryEntry,
  HouseNarrationDialogue,
  HouseNarrationProjection,
  HouseNarrativeBeat,
  HouseNarrativeContinuityV2,
  HouseProviderUsage,
  HouseSummaryBoundary,
  HouseSummaryPhaseTelemetry,
} from "./house-summary-frontier";
export {
  HOUSE_LONG_FORM_SUMMARY_MAX_CHARACTERS,
  HOUSE_LONG_FORM_SUMMARY_SCHEMA,
  decodeAcceptedHouseLongForm,
  decodeHouseLongFormProvider,
} from "./house-long-form";
export {
  DURABLE_GAME_TURN_CONTRACT_VERSION,
  HOUSE_OPERATIONS_V1,
  PARALLEL_BATCH_KINDS,
  RULES_OPERATIONS_V1,
  RUNTIME_ACTOR_COORDINATES,
  SERIAL_ACTOR_LANES,
  assertGameExecutionStateV1,
  assertGameTurnCommitDraftV1,
  assertGameTurnHeadsV1,
  assertGameTurnIntentV1,
  durableProviderSemanticCoordinateForSubcall,
  validateGameExecutionStateV1,
  validateGameTurnCommitDraftV1,
  validateGameTurnIntentV1,
} from "./durable-game-turn";
export type {
  CommittedCanonicalEventV1,
  DurableContractValidationResult,
  DurableJsonObject,
  DurableJsonPrimitive,
  DurableJsonValue,
  AllianceProgressV1,
  DiaryExchangeV1,
  DiaryInterviewProgressV1,
  DiaryInterviewRoleV1,
  DiaryInterviewStatusV1,
  DiaryProgressV1,
  FormatProgressStageV1,
  FormatProgressV1,
  GameExecutionCursorV1,
  GameExecutionRetryV1,
  GameExecutionStateV1,
  GameExecutionStatusV1,
  GamePublicationDraftV1,
  GamePublicationPayloadV1,
  GamePublicationV1,
  GameTurnBranchKindV1,
  GameTurnBranchV1,
  GameTurnCanonicalEventDraftV1,
  GameTurnCommitDraftV1,
  GameTurnCommitResultV1,
  GameTurnHeadsV1,
  GameTurnIntentV1,
  GameTurnNextExecutionV1,
  GameTurnProviderSubcallV1,
  GameTurnTranscriptDraftV1,
  HouseOperationV1,
  HuddleProgressV1,
  MingleProgressV1,
  ParallelBatchKind,
  RulesOperationV1,
  RuntimeActorCoordinate,
  SafetyBounceProgressV1,
  SerialActorLane,
} from "./durable-game-turn";
export {
  PLAYER_CONTINUITY_CAPSULE_VERSION,
  parsePlayerContinuityCapsule,
  validatePlayerContinuitySetForRecovery,
} from "./game-runner";
export { PromptReuseAggregate, PromptReuseCollector, RecallPlanReceiptAggregate } from "./prompt-reuse";
export type { RecallPlanReceiptAggregateSnapshot } from "./prompt-reuse";
export { comparePromptScenarioReports, runPromptScenario } from "./prompt-scenario-lab";
export type {
  PromptScenario,
  PromptScenarioAction,
  PromptScenarioComparison,
  PromptScenarioStructuralReport,
} from "./prompt-scenario-lab";
export type { LaunchFormatId } from "./formats";
export {
  DEFAULT_FORMAT_MANIFEST,
  LEGACY_FORMAT_MANIFEST,
  LAUNCH_FORMAT_IDS,
  isLaunchFormatId,
  isRegisteredFormatId,
  resolveFormatManifest,
  displayNameForFormat,
} from "./formats";
export {
  projectTwoNamesRound,
  validateTwoNamesCanonicalPrefixes,
  type TwoNamesLifecycleStage,
  type TwoNamesRoundProjection,
} from "./formats/two-names-events";
export {
  FORMAT_PRESENTATION_METADATA,
  formatPresentationMetadata,
} from "./format-presentation-metadata";
export type {
  LaunchFormatPresentationMetadata,
} from "./format-presentation-metadata";
export {
  ENDGAME_STARTING_PLAYER_COUNT,
  FORMAT_SELECTION_METADATA,
  canFormatAppearInStandardRounds,
  isFormatEligibleForSelection,
} from "./format-selection-policy";
export type {
  FormatSelectionEligibilityContext,
  FormatSelectionMetadata,
} from "./format-selection-policy";
export {
  FORMAT_SURFACE_IDS,
  canonicalFormatIdForSurface,
  formatSurfaceId,
} from "./format-vocabulary";
export type { FormatSurfaceId } from "./format-vocabulary";
export {
  buildMingleInboxReplayFromTranscript,
  hydrateMingleInboxFromReplay,
  mingleInboxSessionForResumeTarget,
} from "./mingle-inbox-replay";
export type { MingleInboxReplaySession } from "./mingle-inbox-replay";
export {
  buildFormatKernelStateForResume,
  currentRoundFromEvents,
  formatManifestFromCanonicalEvents,
  isFormatResumeCoordinate,
  resolveEmpoweredIdForRound,
  validateFormatResumePrerequisites,
} from "./format-recovery";
export type { FormatResumeCoordinate } from "./format-recovery";
export {
  accumulatorProof,
  buildActorWitness,
  buildCurrentAccusationsAccumulator,
  buildPhaseAccumulatorRegistry,
  buildRuntimeSnapshotV1,
  buildTranscriptWatermark,
  createEngineBoundaryPlaceholder,
  requiredPhaseBoundaryAccumulatorIds,
  sealBoundaryIdentity,
} from "./runtime-snapshot";
export { PHASE_BOUNDARY_ACCUMULATOR_IDS, PHASE_BOUNDARY_RESUME_ACTOR_COORDINATES } from "./game-runner.types";
export type { AccumulatorEntryV1, AccumulatorEntryStatusV1, AccumulatorProofV1, GameRunnerResumeActorCoordinate, PhaseBoundaryAccumulatorId } from "./game-runner.types";

// Agent
export { InfluenceAgent, createAgentCast } from "./agent";
export type { InfluenceAgentOptions, Personality } from "./agent";

// House interviewer
export { LLMHouseInterviewer, TemplateHouseInterviewer } from "./house-interviewer";
export type {
  IHouseInterviewer,
  DiaryRoomContext,
  FollowUpResult,
  HouseAllianceProposerCandidate,
  HouseAllianceProposerSelectionContext,
  HouseAllianceProposerSelectionItem,
  HouseAllianceProposerSelectionResult,
  LLMHouseInterviewerOptions,
} from "./house-interviewer";

// House personas
export {
  HOUSE_AGENT_NAMES,
  getHousePortraitGender,
  getHousePortraitKey,
  HOUSE_PORTRAIT_KEYS,
  getHousePersonaDetails,
  isReservedHouseAgentName,
  HOUSE_CAST,
  pickHouseCast,
  restoreHouseCast,
  HouseCastCapacityError,
  HOUSE_PERSONA_KEYS,
} from "./house-personas";

// LLM provider configuration
export { lmStudioTimeoutMs } from "./local-inference";
export {
  createFlexProcessingFetch,
  createLlmClientFromEnv,
  createLlmProviderRuntimesFromEnv,
  describeLlmProvider,
  listLlmClientModelIds,
  normalizeOpenAIRequestServiceTier,
  resolveOpenAIReasoningSummaryMode,
} from "./llm-client";
export { GoogleProviderAdapter, googleAccounting } from "./google-provider-adapter";
export type {
  FlexProcessingFetchOptions,
  FlexProcessingObserver,
  FlexTransportDispatchIntent,
  FlexTransportTerminalOutcome,
  GoogleRequestServiceTier,
  LlmClientConfig,
  LlmNativeClient,
  LlmProviderRuntime,
  OpenAIReasoningSummaryMode,
  OpenAIRequestServiceTier,
} from "./llm-client";
export {
  PROVIDER_ATTEMPT_HEADER,
  ProviderAcceptedValueIntegrityError,
  ProviderAttemptError,
  ProviderCallBudgetExhaustedError,
  ProviderCircuitOpenError,
  ProviderJournalEntryExhaustedError,
  ProviderUnavailableError,
  ProviderDeferredError,
  isProviderAvailabilityFailure,
  isFlexCapacityFailure,
  FLEX_COOLDOWN_MS,
  MAX_FLEX_COOLDOWN_MS,
  ProviderExecutionCoordinator,
  createProviderEvidenceFetch,
  classifyProviderError,
  mergeProviderAccounting,
  providerAcceptedDecisionId,
  sanitizeProviderEvidence,
} from "./provider-execution";
export {
  PROVIDER_SAFETY_ID_PATTERN,
  gameSafetyIdentifier,
  normalizeProviderSafetyId,
} from "./provider-safety-id";
export {
  createProviderAdapter,
  executeModelInvocation,
} from "./provider-adapters";
export {
  ExactStructuredOutputRegistry,
  createExactStructuredOutputArtifact,
  measureLengthFeedback,
  formatLengthRepairAssistantMessage,
  formatLengthRepairFollowUp,
  formatLengthRepairNote,
  compileProviderNormalizer,
  exactStructuredOutputRegistry,
  validateExactStructuredValue,
  parseStructuredDocument,
} from "./structured-output";
export type {
  ExactStructuredOutputArtifact,
  ExactStructuredOutputArtifactInput,
  ExactStructuredOutputResult,
  StructuredDomainDecodeResult,
  StructuredOutputValidationIssue,
} from "./structured-output";
export type {
  LlmProviderAdapter,
  ModelAssistantContinuation,
  ModelInvocation,
  ModelInvocationMessage,
  ModelInvocationResult,
  ProviderModelOutcome,
  ProviderNativeRequest,
  ProviderRuntimeDescriptor,
} from "./model-invocation";
export {
  REASONING_OUTPUT_TOKEN_FLOORS,
  DEFAULT_REASONING_OUTPUT_TOKEN_FLOOR,
  reasoningOutputTokenFloor,
  resolveProviderOutputTokenLimit,
} from "./reasoning-output-budget";
export type {
  ExecuteProviderCallOptions,
  ExecuteProviderManifestCallOptions,
  ProviderManifestCallEntry,
  ProviderManifestCallResult,
  ProviderAttemptFailureKind,
  ProviderAttemptFailureOutcome,
  ProviderAttemptAccountingFacts,
  ProviderAttemptDisposition,
  ProviderAttemptIntent,
  ProviderAttemptOutcome,
  ProviderAttemptRecord,
  ProviderCapturedResponse,
  ProviderPendingValidation,
  LengthFeedback,
  ProviderAttemptUsageFacts,
  ProviderAttemptCheckpoint,
  ProviderAttemptContinuationIntent,
  ProviderAcceptedResult,
  ProviderAcceptedValueValidation,
  ProviderCandidateValidation,
  ProviderDispatchRequestOptions,
  ProviderExecutionCoordinatorOptions,
  ProviderExecutionHooks,
  ProviderTerminalReceipt,
  ProviderLogicalCallCoordinate,
  ProviderSemanticCoordinateV1,
  ProviderPreparedRequest,
  ProviderUnavailableKind,
  SanitizedProviderRequestEvidence,
  SanitizedProviderResponseEvidence,
  SanitizedProviderTransportExchange,
} from "./provider-execution";
export {
  assertProviderSemanticCoordinate,
  canonicalProviderSemanticCoordinate,
  durableProviderLogicalCallId,
  providerLogicalCallId,
  providerActionCoordinate,
  providerSemanticCoordinateHash,
} from "./provider-execution";
export {
  MODEL_CATALOG,
  DEFAULT_MODEL_CATALOG_ID,
  DEFAULT_MODEL_ID,
  MODEL_REASONING_EFFORTS,
  MODEL_REASONING_POLICIES,
  MAX_PROVIDER_ENTRY_CALLS_PER_GAME,
  MAX_PROVIDER_MANIFEST_CALLS_PER_GAME,
  MAX_PROVIDER_MANIFEST_ENTRIES,
  PROVIDER_PROFILES,
  gameReadyCatalogEntries,
  formatGameModelSelectionLabel,
  formatModelReasoningPolicy,
  formatResolvedModelSelectionLabel,
  inferModelCapabilities,
  modelCatalogEntryById,
  normalizeGameModelSelection,
  normalizeProviderManifest,
  parseProviderManifestEntry,
  normalizeReasoningPolicy,
  providerProfileById,
  resolveCatalogIdForModel,
  resolveModelSelection,
  resolveProviderManifest,
  resolveProviderManifestFromGameConfig,
} from "./model-catalog";
export type {
  GameModelSelection,
  GameProviderManifest,
  GameProviderManifestEntry,
  ModelCatalogEntry,
  ModelEvaluationStatus,
  ModelReasoningEffort,
  ModelReasoningPolicy,
  ModelRequestCapabilities,
  ProviderProfile,
  ProviderProfileId,
  ResolvedModelSelection,
  ResolvedProviderManifestEntry,
} from "./model-catalog";

// Token tracking
export {
  TokenTracker,
  estimateCost,
  estimateCostForKnownModel,
  estimateCostAllModels,
  estimateCostAllModelsForFlexRun,
  estimateTierAwareOpenAICost,
  parseOpenAIServiceTier,
  MODEL_PRICING,
  OPENAI_FLEX_MODEL_PRICING,
} from "./token-tracker";
export type { TokenUsage, ModelPricing, CostEstimate, OpenAIServiceTier, ServiceTierUsage, TierAwareCostEstimate } from "./token-tracker";
export {
  GPT_5_6_LUNA_FLEX_RATE_CARD,
  GPT_5_6_LUNA_STANDARD_RATE_CARD,
  projectTokenCost,
  projectedSavingsFraction,
} from "./token-cost-projection";
export type { CostedTokenRequest, TokenCostProjection, TokenCostRateCard } from "./token-cost-projection";
export { computeMingleRoomCount } from "./mingle-turn-execution";
export { mingleWindowRooms } from "./phases/mingle";

export { DEFAULT_CONVERSATION_POLICY } from "./conversation-policy";
export { conversationPolicy, beginConversation, isSpectatorHuddleSpeech, huddleSessionId } from "./open-conversation";

export {
  EvaluationBudget,
  withEvaluationBudget,
  createEvaluationEmbeddingBudgetGuard,
} from "./evaluation-budget";
export {
  withLocalTaskBudget,
  localTaskBudgetPath,
  localTaskBudgetIdentity,
  reserveLocalTaskAudio,
  reserveLocalTaskEmbedding,
  settleLocalTaskEmbedding,
} from "./local-task-budget";

export * from "./game-model-routing";
export * from "./claude-routing";
export * from "./grok-routing";

export * from "./model-route-metadata";

export * from "./model-routing-report";
export { ContextSourceConflictError, contextSourceHash } from "./context-adaptation";
export * from "./seat-memory-index";
export * from "./seat-tool-bridge";
export * from "./aws-oidc-auth";
