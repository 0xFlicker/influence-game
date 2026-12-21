import { assertExecutionWindowRemaining } from "./fences";
import type {
  DurableGameKernelAdapter,
  DurableKernelLoopOutcome,
  DurableKernelRunContext,
  DurableKernelStageInfo,
  DurablePreemptionFence,
  DurableStepPlan,
  ExecutionWindowPolicy,
} from "./types";

export interface DurableKernelLoopOptions {
  readonly fence: DurablePreemptionFence;
  readonly executionWindow?: ExecutionWindowPolicy;
  readonly createTimeoutError?: () => Error;
  readonly checkSoftBudget?: () => Promise<void> | void;
  readonly onStageChange?: (stage: DurableKernelStageInfo) => void;
  /** Optional hook called immediately after the step loop exits naturally, before `onCompleted`. */
  readonly beforeOnCompleted?: () => Promise<void> | void;
}

/**
 * Game-agnostic durable step loop.
 *
 * Enforces owner-lease, abort/SIGTERM preemption, and execution-window fences
 * around every step boundary (`bootstrap` -> `nextStep` -> `executeStep` -> `commitStep`),
 * invokes `onCompleted` once the frontier reaches terminal completion, and
 * guarantees `dispose` cleanup on all exit paths.
 */
export async function runDurableKernelLoop<
  TState,
  TPlan extends DurableStepPlan,
  TDecision,
>(
  adapter: DurableGameKernelAdapter<TState, TPlan, TDecision>,
  options: DurableKernelLoopOptions,
): Promise<DurableKernelLoopOutcome> {
  const ctx: DurableKernelRunContext = {
    gameId: adapter.gameId,
    gameKind: adapter.gameKind,
    ownerEpoch: adapter.ownerEpoch,
    fence: options.fence,
    ...(options.executionWindow ? { executionWindow: options.executionWindow } : {}),
    ...(options.checkSoftBudget ? { checkSoftBudget: options.checkSoftBudget } : {}),
    ...(options.onStageChange ? { onStageChange: options.onStageChange } : {}),
  };

  const checkAllFences = () => {
    options.fence.throwIfFenced();
    if (options.executionWindow) {
      assertExecutionWindowRemaining(
        options.executionWindow.deadlineMs,
        Date.now(),
        options.createTimeoutError,
      );
    }
  };

  let state: TState | undefined;
  let stepsExecuted = 0;

  try {
    checkAllFences();
    options.onStageChange?.({ stage: "bootstrap" });
    state = await adapter.bootstrap(ctx);

    for (;;) {
      checkAllFences();
      options.onStageChange?.({ stage: "next_step" });
      const plan = await adapter.nextStep(state, ctx);
      if (!plan) {
        break;
      }

      checkAllFences();
      options.onStageChange?.({
        stage: "execute_step",
        slot: plan.slot,
        actorId: plan.actorId,
        action: plan.action,
      });
      if (options.checkSoftBudget) {
        await options.checkSoftBudget();
      }
      const decision = await adapter.executeStep(state, plan, ctx);

      checkAllFences();
      options.onStageChange?.({
        stage: "commit_step",
        slot: plan.slot,
        actorId: plan.actorId,
        action: plan.action,
      });
      const committed = await adapter.commitStep(state, plan, decision, ctx);
      stepsExecuted += 1;

      if (committed.kind === "deferred") {
        return { status: "deferred", reason: committed.reason, stepsExecuted };
      }
      if (committed.kind === "paused") {
        return { status: "paused", reason: committed.reason, stepsExecuted };
      }
      if (committed.kind === "completed" || committed.terminal) {
        break;
      }
    }

    await options.beforeOnCompleted?.();
    if (!options.fence.signal.aborted && !options.fence.isLeaseLost()) {
      options.onStageChange?.({ stage: "completed" });
      await adapter.onCompleted?.(state, ctx);
    }
    return { status: "completed", stepsExecuted };
  } finally {
    await adapter.dispose?.(state);
  }
}
