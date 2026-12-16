import { and, eq } from "drizzle-orm";
import { ProviderDeferredError } from "@influence/engine";
import { schema, type DrizzleDB } from "../../db";
import { renewGameRunOwner } from "../game-ownership";
import { deferProviderGame } from "../provider-game-retry";
import { readJson } from "../payload-storage";
import { restoreCompetitionPackage } from "../competitions/package-storage";
import { assertModelMatch } from "./journal";
import { readPuzzlerSceneSource } from "./scene-source";
import { interruptPuzzlerMatch, type PuzzlerFailureContext } from "./failure";
import { executionDeadline, PuzzlerTimeoutError, remainingExecutionTime } from "./execution-window";
import { initializePackageMatch, loadPackageAdmission, preparePackageDecision, submitPackageDecision, verifyPackageHistory } from "./package-runtime";

const running = new Map<string, { promise: Promise<void>; controller: AbortController }>();
class PuzzlerShutdownError extends Error {}
export function isPuzzlerRunning(gameId: string): boolean { return running.has(gameId); }
export async function waitForPuzzlerCompletion(gameId: string): Promise<void> { await running.get(gameId)?.promise; }
export function stopPuzzler(gameId: string): void { running.get(gameId)?.controller.abort(new Error("Puzzler execution stopped; current opportunity retained")); }
export function activePuzzlerCount(): number { return running.size; }
export async function stopAllPuzzler(): Promise<void> {
  for (const entry of running.values()) entry.controller.abort(new PuzzlerShutdownError("Puzzler host shutdown; current opportunity retained"));
  await Promise.allSettled([...running.values()].map(entry => entry.promise));
}

async function runPuzzlerMatch(db: DrizzleDB, gameId: string, ownerEpoch: string): Promise<void> {
  const prior = running.get(gameId); if (prior) return prior.promise;
  const controller = new AbortController();
  const promise = execute(db, gameId, controller, ownerEpoch);
  running.set(gameId, { promise, controller });
  try { await promise; } finally { running.delete(gameId); }
}
async function execute(db: DrizzleDB, gameId: string, controller: AbortController, epoch: string) {
  const { signal } = controller;
  let installed: Awaited<ReturnType<typeof restoreCompetitionPackage>> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let leaseError: unknown;
  let context: PuzzlerFailureContext = { stage: "load_config" };
  const heartbeat = setInterval(() => {
    if (!signal.aborted) void renewGameRunOwner(db, gameId, epoch, { leaseMs: 120_000 }).catch(error => { leaseError = error; });
  }, 20_000);
  try {
    const [game] = await db.select({ config: schema.games.config }).from(schema.games).where(eq(schema.games.id, gameId));
    const config = game && JSON.parse(game.config) as { puzzlerSdk?: number; executionPolicy?: string; executionDeadlineMs?: number };
    if (config?.puzzlerSdk !== 3 || config.executionPolicy !== "models") throw new Error("Puzzler requires a model execution policy");
    const deadline = executionDeadline(config.executionDeadlineMs);
    timeout = setTimeout(() => controller.abort(new PuzzlerTimeoutError()), remainingExecutionTime(deadline));
    context = { stage: "load_admission" };
    const { row, input } = await loadPackageAdmission(db, gameId);
    assertModelMatch(input);
    context = { stage: "restore_package" };
    installed = await restoreCompetitionPackage(db, row.versionDigest, input.purpose);
    const run = { db, gameId, epoch, input, artifact: installed, signal, deadline };
    if (row.head === 0) {
      context = { stage: "initialize" };
      await initializePackageMatch(run);
    } else {
      context = { stage: "verify_history" };
      await verifyPackageHistory(run);
    }
    for (;;) {
      signal.throwIfAborted(); if (leaseError) throw leaseError;
      context = { stage: "prepare_decision" };
      const plan = await preparePackageDecision(run);
      if (!plan) break;
      context = { stage: "provider_decision", slot: plan.slot, actorId: plan.actorId };
      const [turn] = await db.select().from(schema.puzzlerTurns).where(and(eq(schema.puzzlerTurns.gameId, gameId), eq(schema.puzzlerTurns.slot, plan.slot)));
      let candidate: unknown;
      let thinking: string | undefined;
      if (turn?.status === "captured" && turn.evidence) {
        const captured = await readJson(turn.evidence) as { candidate: unknown; thinking?: string };
        candidate = captured.candidate;
        thinking = typeof captured.thinking === "string" ? captured.thinking : undefined;
      } else {
        const executed = await (await import("./package-provider")).executePackageProviderDecision(run, plan);
        candidate = executed.decision;
        thinking = executed.thinking;
      }
      signal.throwIfAborted(); if (leaseError) throw leaseError;
      context = { stage: "submit_decision", slot: plan.slot, actorId: plan.actorId };
      await submitPackageDecision(run, plan, candidate, thinking);
    }
    // The result closed the lease. A projection failure must not replay paid turns.
    clearInterval(heartbeat);
    clearTimeout(timeout);
    if (signal.aborted) return;
    try { await readPuzzlerSceneSource(db, gameId, { kind: "combined" }, installed); }
    catch (error) { console.error("[puzzler] replay warmup failed, Watch will resume from the last stored page", { gameId, error }); }
  } catch (error) {
    const shutdown = signal.reason instanceof PuzzlerShutdownError;
    // Provider cancellation may wrap the original timeout in a transport error.
    const failure = signal.reason instanceof PuzzlerTimeoutError ? signal.reason : error;
    if (!shutdown && !leaseError && failure instanceof ProviderDeferredError) {
      const outcome = await deferProviderGame(db, gameId, epoch, failure);
      if (outcome === "deferred") return;
      if (outcome === "suspended") {
        await interruptPuzzlerMatch(db, gameId, epoch, failure, "failure", context, { allowSuspendedOwner: true });
      }
      throw error;
    }
    await interruptPuzzlerMatch(db, gameId, epoch, failure, shutdown ? "shutdown" : "failure", context);
    // Let the shared worker enqueue its continuation while the game remains in progress.
    if (!shutdown && !(failure instanceof PuzzlerTimeoutError)) throw error;
  } finally {
    clearTimeout(timeout);
    clearInterval(heartbeat);
    await installed?.dispose();
  }
}

export function startPuzzlerRuntime(db: DrizzleDB, gameId: string, ownerEpoch: string): void {
  void runPuzzlerMatch(db, gameId, ownerEpoch).catch(error => console.error("[puzzler] adopted run interrupted", error));
}
