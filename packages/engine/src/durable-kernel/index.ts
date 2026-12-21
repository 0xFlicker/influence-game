export {
  DURABLE_GAME_KINDS,
  type ActorObservation,
  type ActorObservationScope,
  type ContextAdaptationDirective,
  type ContextAdaptationInput,
  type DurableCheckpointCursor,
  type DurableGameKernelAdapter,
  type DurableGameKind,
  type DurableKernelLoopOutcome,
  type DurableKernelRunContext,
  type DurableKernelStageInfo,
  type DurablePreemptionFence,
  type DurableStepCommitResult,
  type DurableStepPlan,
  type ExecutionWindowPolicy,
  type OwnerLeaseHeartbeatHandle,
  type SoftBudgetEvaluation,
  type SoftBudgetSnapshot,
  type StrictStructuredDecisionContract,
  type StructuredDecisionFailureCode,
  type StructuredDecisionResolution,
  type StructuredDecisionValidationResult,
} from "./types";

export {
  DurableExecutionWindowError,
  DurableLeaseLostError,
  DurableShutdownError,
  DurableSoftBudgetError,
  assertExecutionWindowRemaining,
  assertSoftBudgetAdmitted,
  createDurablePreemptionFence,
  decodeStrictSingleJsonValue,
  evaluateContextAdaptation,
  evaluateSoftBudgetThreshold,
  evaluateStructuredDecision,
  validateExecutionDeadline,
} from "./fences";

export {
  runDurableKernelLoop,
  type DurableKernelLoopOptions,
} from "./coordinator";
