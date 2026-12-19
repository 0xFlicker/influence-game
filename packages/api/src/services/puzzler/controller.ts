import { and, eq } from "drizzle-orm";
import { ProviderDeferredError } from "@influence/engine";
import {
  DurableExecutionWindowError,
  DurableShutdownError,
  createDurablePreemptionFence,
  runDurableKernelLoop,
  type DurableGameKernelAdapter,
  type DurableStepPlan,
} from "@influence/engine/durable-kernel";
import { schema, type DrizzleDB } from "../../db";
import { readJson } from "../payload-storage";
import { restoreCompetitionPackage } from "../competitions/package-storage";
import {
  handleDurableProviderDeferral,
  houseGameRunRegistry,
  startDurableOwnerLeaseHeartbeat,
} from "../durable-kernel/index.js";
import { assertModelMatch } from "./journal";
import { readPuzzlerSceneSource } from "./scene-source";
import { interruptPuzzlerMatch, type PuzzlerFailureContext } from "./failure";
import {
  PUZZLER_EXECUTION_WINDOW_MS,
  PuzzlerTimeoutError,
  executionDeadline,
  remainingExecutionTime,
} from "./execution-window";
import {
  initializePackageMatch,
  loadPackageAdmission,
  preparePackageDecision,
  submitPackageDecision,
  verifyPackageHistory,
  type PackageDecisionPlan,
} from "./package-runtime";

class PuzzlerShutdownError extends DurableShutdownError {
  constructor(message = "Puzzler host shutdown; current opportunity retained") {
    super(message);
    this.name = "PuzzlerShutdownError";
  }
}

export function isPuzzlerRunning(gameId: string): boolean {
  return houseGameRunRegistry.isRunning(gameId, "puzzler");
}

export async function waitForPuzzlerCompletion(gameId: string): Promise<void> {
  await houseGameRunRegistry.waitForCompletion(gameId, "puzzler");
}

export function stopPuzzler(gameId: string): void {
  houseGameRunRegistry.abort(
    gameId,
    new Error("Puzzler execution stopped; current opportunity retained"),
    "puzzler",
  );
}

export function activePuzzlerCount(): number {
  return houseGameRunRegistry.count("puzzler");
}

export async function stopAllPuzzler(): Promise<void> {
  await houseGameRunRegistry.abortAll({
    gameKind: "puzzler",
    reason: () => new PuzzlerShutdownError(),
  });
}

type PackageRunContext = Parameters<typeof initializePackageMatch>[0];

interface PuzzlerKernelState {
  readonly run: PackageRunContext;
  readonly installed: Awaited<ReturnType<typeof restoreCompetitionPackage>>;
}

type PuzzlerKernelStepPlan = DurableStepPlan<string, unknown, PackageDecisionPlan>;

interface PuzzlerKernelDecision {
  readonly candidate: unknown;
  readonly thinking?: string;
}

async function runPuzzlerMatch(db: DrizzleDB, gameId: string, ownerEpoch: string): Promise<void> {
  const prior = houseGameRunRegistry.get(gameId, "puzzler");
  if (prior) return prior.promise;
  const controller = new AbortController();
  const promise = execute(db, gameId, controller, ownerEpoch);
  houseGameRunRegistry.register({
    gameId,
    gameKind: "puzzler",
    ownerEpoch,
    startedAt: new Date(),
    promise,
    abort: (reason) =>
      controller.abort(
        reason ?? new Error("Puzzler execution stopped; current opportunity retained"),
      ),
  });
  try {
    await promise;
  } finally {
    houseGameRunRegistry.unregister(gameId, promise);
  }
}

async function execute(db: DrizzleDB, gameId: string, controller: AbortController, epoch: string) {
  const { signal } = controller;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let context: PuzzlerFailureContext = { stage: "load_config" };

  const heartbeat = startDurableOwnerLeaseHeartbeat(db, {
    gameId,
    ownerEpoch: epoch,
    gameKind: "puzzler",
    leaseMs: 120_000,
    intervalMs: 20_000,
    signal,
  });

  const fence = createDurablePreemptionFence({
    signal,
    getLeaseError: () => heartbeat.error,
    isShutdownReason: (reason) => reason instanceof DurableShutdownError,
    isTimeoutReason: (reason) => reason instanceof DurableExecutionWindowError,
  });

  try {
    const [game] = await db
      .select({ config: schema.games.config })
      .from(schema.games)
      .where(eq(schema.games.id, gameId));
    const config =
      game &&
      (JSON.parse(game.config) as {
        puzzlerSdk?: number;
        executionPolicy?: string;
        executionDeadlineMs?: number;
      });
    if (config?.puzzlerSdk !== 3 || config.executionPolicy !== "models") {
      throw new Error("Puzzler requires a model execution policy");
    }
    const deadline = executionDeadline(config.executionDeadlineMs);
    timeout = setTimeout(() => controller.abort(new PuzzlerTimeoutError()), remainingExecutionTime(deadline));

    const adapter: DurableGameKernelAdapter<
      PuzzlerKernelState,
      PuzzlerKernelStepPlan,
      PuzzlerKernelDecision
    > = {
      gameKind: "puzzler",
      gameId,
      ownerEpoch: epoch,

      async bootstrap(): Promise<PuzzlerKernelState> {
        context = { stage: "load_admission" };
        const { row, input } = await loadPackageAdmission(db, gameId);
        assertModelMatch(input);
        context = { stage: "restore_package" };
        const installed = await restoreCompetitionPackage(db, row.versionDigest, input.purpose);
        const run: PackageRunContext = {
          db,
          gameId,
          epoch,
          input,
          artifact: installed,
          signal,
          deadline,
        };
        try {
          if (row.head === 0) {
            context = { stage: "initialize" };
            await initializePackageMatch(run);
          } else {
            context = { stage: "verify_history" };
            await verifyPackageHistory(run);
          }
          return { run, installed };
        } catch (error) {
          await installed.dispose();
          throw error;
        }
      },

      async nextStep(state): Promise<PuzzlerKernelStepPlan | null> {
        context = { stage: "prepare_decision" };
        const plan = await preparePackageDecision(state.run);
        if (!plan) return null;
        return {
          slot: plan.slot,
          action: plan.kind,
          actorId: plan.actorId,
          baseEventSequence: plan.queryCount,
          payload: plan,
        };
      },

      async executeStep(state, stepPlan): Promise<PuzzlerKernelDecision> {
        const plan = stepPlan.payload;
        context = { stage: "provider_decision", slot: plan.slot, actorId: plan.actorId };
        const [turn] = await db
          .select()
          .from(schema.puzzlerTurns)
          .where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, plan.slot)));
        if (turn?.status === "captured" && turn.evidence) {
          const captured = (await readJson(turn.evidence)) as {
            candidate: unknown;
            thinking?: string;
          };
          return {
            candidate: captured.candidate,
            thinking: typeof captured.thinking === "string" ? captured.thinking : undefined,
          };
        }
        const executed = await (await import("./package-provider")).executePackageProviderDecision(
          state.run,
          plan,
        );
        return { candidate: executed.decision, thinking: executed.thinking };
      },

      async commitStep(state, stepPlan, decision) {
        const plan = stepPlan.payload;
        context = { stage: "submit_decision", slot: plan.slot, actorId: plan.actorId };
        await submitPackageDecision(state.run, plan, decision.candidate, decision.thinking);
        return { kind: "committed" };
      },

      async onCompleted(state) {
        try {
          await readPuzzlerSceneSource(db, gameId, { kind: "combined" }, state.installed);
        } catch (error) {
          console.error(
            "[puzzler] replay warmup failed, Watch will resume from the last stored page",
            { gameId, error },
          );
        }
      },

      async dispose(state) {
        await state?.installed.dispose();
      },
    };

    await runDurableKernelLoop(adapter, {
      fence,
      executionWindow: {
        deadlineMs: deadline,
        windowMs: PUZZLER_EXECUTION_WINDOW_MS,
        distinctFromTurnAllowance: true,
      },
      createTimeoutError: () => new PuzzlerTimeoutError(),
      beforeOnCompleted: () => {
        // The result closed the lease. A projection failure must not replay paid turns.
        heartbeat.stop();
        clearTimeout(timeout);
      },
    });
  } catch (error) {
    const shutdown = fence.isShutdown();
    // Provider cancellation may wrap the original timeout in a transport error.
    const failure = signal.reason instanceof PuzzlerTimeoutError ? signal.reason : error;
    if (failure instanceof ProviderDeferredError) {
      const outcome = await handleDurableProviderDeferral(db, {
        gameId,
        ownerEpoch: epoch,
        error: failure,
        aborted: shutdown,
        leaseLost: heartbeat.leaseLost,
      });
      if (outcome === "deferred") return;
      if (outcome === "suspended") {
        await interruptPuzzlerMatch(db, gameId, epoch, failure, "failure", context, {
          allowSuspendedOwner: true,
        });
        throw error;
      }
      if (outcome === "noop") {
        throw error;
      }
    }
    await interruptPuzzlerMatch(
      db,
      gameId,
      epoch,
      failure,
      shutdown ? "shutdown" : "failure",
      context,
    );
    // Let the shared worker enqueue its continuation while the game remains in progress.
    if (!shutdown && !(failure instanceof PuzzlerTimeoutError)) throw error;
  } finally {
    clearTimeout(timeout);
    heartbeat.stop();
  }
}

export function startPuzzlerRuntime(db: DrizzleDB, gameId: string, ownerEpoch: string): void {
  void runPuzzlerMatch(db, gameId, ownerEpoch).catch((error) =>
    console.error("[puzzler] adopted run interrupted", error),
  );
}
