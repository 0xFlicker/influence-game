/**
 * Unified House Durable Game Kernel Contract.
 *
 * Provides one game-agnostic durable execution contract across Influence,
 * Werewolf, and Puzzler while preserving each game kind's exact rules
 * authority, checkpoint schema, and event log compatibility.
 */

export const DURABLE_GAME_KINDS = ["influence", "werewolf", "puzzler"] as const;
export type DurableGameKind = (typeof DURABLE_GAME_KINDS)[number];

/** Canonical frontier coordinate for any durable House game. */
export interface DurableCheckpointCursor {
  readonly gameId: string;
  readonly gameKind: DurableGameKind;
  readonly ownerEpoch: string;
  readonly eventSequence: number;
  readonly checkpointHash?: string | null;
  readonly revision?: number;
  readonly cursorVersion: number;
}

export type ActorObservationScope = "public" | "actor_private" | "group_private";

/**
 * Strictly actor-scoped observation passed to a contestant decision step.
 * Private information from other seats must never cross this boundary.
 */
export interface ActorObservation<
  TActorId extends string = string,
  TVisibleState = unknown,
  TVisibleContext = unknown,
> {
  readonly gameId: string;
  readonly gameKind: DurableGameKind;
  readonly actorId: TActorId;
  readonly eventSequence: number;
  readonly visibilityScope: ActorObservationScope;
  readonly visibleState: TVisibleState;
  readonly visibleContext: TVisibleContext;
}

export type StructuredDecisionFailureCode =
  | "non_json"
  | "malformed_json"
  | "ambiguous_json"
  | "empty_object"
  | "schema_mismatch"
  | "rules_illegal";

export type StructuredDecisionValidationResult<TOutput> =
  | { readonly ok: true; readonly value: TOutput }
  | {
      readonly ok: false;
      readonly code: StructuredDecisionFailureCode;
      readonly reason: string;
      readonly retryable: boolean;
    };

/**
 * Strict structured output contract for any model turn affecting control flow,
 * game state, continuity, or later context.
 */
export interface StrictStructuredDecisionContract<TOutput, TFallbackContext = unknown> {
  readonly schemaName: string;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly onMalformed: "retry_then_fallback" | "retry_then_fail";
  readonly validate: (candidate: unknown) => StructuredDecisionValidationResult<TOutput>;
  readonly legalFallback?: (context: TFallbackContext) => TOutput;
}

export type StructuredDecisionResolution<TOutput> =
  | { readonly status: "accepted"; readonly value: TOutput }
  | {
      readonly status: "retry";
      readonly code: StructuredDecisionFailureCode;
      readonly reason: string;
      readonly attempt: number;
      readonly maxAttempts: number;
    }
  | {
      readonly status: "fallback";
      readonly value: TOutput;
      readonly code: StructuredDecisionFailureCode;
      readonly reason: string;
    }
  | {
      readonly status: "failed";
      readonly code: StructuredDecisionFailureCode;
      readonly reason: string;
    };

/**
 * Operator wall-clock execution window safeguard.
 * Distinct from contestant turn/content allowances and never reset by worker restart.
 */
export interface ExecutionWindowPolicy {
  readonly deadlineMs: number;
  readonly windowMs?: number;
  readonly distinctFromTurnAllowance: true;
}

/**
 * Optional pre-request soft provider budget snapshot.
 * The last admitted call may cross the threshold; missing cost evidence is
 * tracked separately rather than silently zeroed.
 */
export interface SoftBudgetSnapshot {
  readonly maxProviderCostUsd: number;
  readonly recordedActualMicrousd: number;
  readonly recordedEstimatedMicrousd: number;
  readonly missingCostEvidenceCount: number;
}

export interface SoftBudgetEvaluation {
  readonly admitted: boolean;
  readonly recordedUsd: number;
  readonly remainingUsd: number;
  readonly missingCostEvidenceCount: number;
}

/**
 * Large-context adaptation directive.
 * Games must never fail, suspend, cancel, or require repair solely because
 * context input is large or exceeds an estimated byte/token budget.
 */
export interface ContextAdaptationInput {
  readonly estimatedTokens: number;
  readonly maxInputTokens: number;
  readonly providerContextLimitHit?: boolean;
  readonly hasLargerContextRoute?: boolean;
  readonly allowSummarization?: boolean;
}

export interface ContextAdaptationDirective {
  readonly strategy: "route_larger_context" | "compact" | "summarize";
  readonly reason: "input_size_budget" | "provider_context_limit";
  readonly targetTokens: number;
  readonly preserveCanonicalAuthority: true;
  readonly neverFailOnSizeAlone: true;
}

/** Active owner-lease renewal handle attached to a running game execution. */
export interface OwnerLeaseHeartbeatHandle {
  stop(): void;
  readonly leaseLost: boolean;
  readonly error: unknown;
}

/** Shared preemption & lease-fencing state observed inside durable step loops. */
export interface DurablePreemptionFence {
  readonly signal: AbortSignal;
  isShutdown(): boolean;
  isTimeout(): boolean;
  isLeaseLost(): boolean;
  leaseError(): unknown;
  throwIfFenced(): void;
}

export interface DurableStepPlan<
  TActorId extends string = string,
  TContext = unknown,
  TPayload = unknown,
> {
  readonly slot: string | number;
  readonly action: string;
  readonly actorId: TActorId | null;
  readonly baseEventSequence: number;
  readonly observation?: ActorObservation<TActorId, unknown, TContext>;
  readonly payload: TPayload;
}

export type DurableStepCommitResult =
  | { readonly kind: "committed"; readonly nextEventSequence?: number; readonly terminal?: boolean }
  | { readonly kind: "already_committed"; readonly nextEventSequence?: number; readonly terminal?: boolean }
  | { readonly kind: "completed"; readonly finalEventSequence?: number }
  | { readonly kind: "deferred"; readonly reason: string }
  | { readonly kind: "paused"; readonly reason: string };

export interface DurableKernelRunContext {
  readonly gameId: string;
  readonly gameKind: DurableGameKind;
  readonly ownerEpoch: string;
  readonly fence: DurablePreemptionFence;
  readonly executionWindow?: ExecutionWindowPolicy;
  readonly checkSoftBudget?: () => Promise<void> | void;
  readonly onStageChange?: (stage: DurableKernelStageInfo) => void;
}

export interface DurableKernelStageInfo {
  readonly stage:
    | "bootstrap"
    | "next_step"
    | "execute_step"
    | "commit_step"
    | "completed";
  readonly slot?: string | number;
  readonly actorId?: string | null;
  readonly action?: string;
}

/**
 * Game-agnostic durable execution adapter implemented per game kind
 * (Influence, Werewolf, Puzzler) while preserving each game's exact rules engine.
 */
export interface DurableGameKernelAdapter<
  TState,
  TPlan extends DurableStepPlan = DurableStepPlan,
  TDecision = unknown,
> {
  readonly gameKind: DurableGameKind;
  readonly gameId: string;
  readonly ownerEpoch: string;
  bootstrap(ctx: DurableKernelRunContext): Promise<TState>;
  nextStep(state: TState, ctx: DurableKernelRunContext): Promise<TPlan | null>;
  executeStep(state: TState, plan: TPlan, ctx: DurableKernelRunContext): Promise<TDecision>;
  commitStep(
    state: TState,
    plan: TPlan,
    decision: TDecision,
    ctx: DurableKernelRunContext,
  ): Promise<DurableStepCommitResult>;
  onCompleted?(state: TState, ctx: DurableKernelRunContext): Promise<void>;
  dispose?(state: TState | undefined): Promise<void>;
}

export type DurableKernelLoopOutcome =
  | { readonly status: "completed"; readonly stepsExecuted: number }
  | { readonly status: "deferred"; readonly reason: string; readonly stepsExecuted: number }
  | { readonly status: "paused"; readonly reason: string; readonly stepsExecuted: number };
