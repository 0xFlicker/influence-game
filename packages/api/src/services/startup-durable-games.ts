import { and, asc, eq } from "drizzle-orm";
import type { GameExecutionStateV1 } from "@influence/engine";
import type { SupportedRecoveryResumeInput } from "./game-recovery-support.js";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { relinquishDurableGameRunOwner } from "./game-ownership.js";
import { claimAdoptedDurableGame } from "./durable-kernel/index.js";

export interface StartAdoptedDurableGameInput {
  gameId: string;
  ownerEpoch: string;
  executionState: GameExecutionStateV1 | null;
  upgradeFrom?: SupportedRecoveryResumeInput;
  signal?: AbortSignal;
}

export type StartAdoptedDurableGame = (
  input: StartAdoptedDurableGameInput,
) => Promise<void> | void;

export type DurableGameStartupSkipReason =
  | "already_running"
  | "start_backoff"
  | "missing_execution_state"
  | "repair_required"
  | "legacy_engine_drained_cutover"
  | "adoption_conflict"
  | "start_failed";

export interface DurableGameStartupResult {
  scanned: number;
  adopted: string[];
  skipped: Array<{
    gameId: string;
    reason: DurableGameStartupSkipReason;
    detail?: string;
  }>;
}

/**
 * Restart every current-contract in-progress game (Influence, Werewolf, and
 * Puzzler) from its committed frontier via the unified durable kernel adoption
 * dispatcher. Ordinary reloads never change the game to suspended.
 */
export async function adoptInProgressDurableGamesOnStartup(
  db: DrizzleDB,
  options: {
    start: StartAdoptedDurableGame;
    /** Explicit wakeup: never discover or claim unrelated games. */
    gameId?: string;
    signal?: AbortSignal;
    processId?: string;
    isAlreadyRunning?: (gameId: string) => boolean;
    canAttemptStart?: (gameId: string) => boolean;
    onStartSucceeded?: (gameId: string) => void;
    onStartFailed?: (gameId: string) => void;
  },
): Promise<DurableGameStartupResult> {
  const rows = await db
    .select({
      gameId: schema.games.id,
      gameKind: schema.games.gameKind,
      config: schema.games.config,
      executionGameId: schema.gameExecutionStates.gameId,
      executionStatus: schema.gameExecutionStates.status,
    })
    .from(schema.games)
    .leftJoin(
      schema.gameExecutionStates,
      eq(schema.gameExecutionStates.gameId, schema.games.id),
    )
    .where(
      and(
        eq(schema.games.status, "in_progress"),
        options.gameId ? eq(schema.games.id, options.gameId) : undefined,
      ),
    )
    .orderBy(asc(schema.games.id));

  const adopted: string[] = [];
  const skipped: DurableGameStartupResult["skipped"] = [];

  for (const row of rows) {
    options.signal?.throwIfAborted();
    if (options.isAlreadyRunning?.(row.gameId)) {
      skipped.push({ gameId: row.gameId, reason: "already_running" });
      continue;
    }
    if (options.canAttemptStart && !options.canAttemptStart(row.gameId)) {
      skipped.push({ gameId: row.gameId, reason: "start_backoff" });
      continue;
    }

    const claim = await claimAdoptedDurableGame(db, row, {
      ...(options.processId && { processId: options.processId }),
    });
    if (claim.kind === "ignore") continue;
    if (claim.kind === "skip") {
      skipped.push({
        gameId: row.gameId,
        reason: claim.reason,
        ...(claim.detail !== undefined ? { detail: claim.detail } : {}),
      });
      continue;
    }

    try {
      // A signal can arrive while the ownership transaction is in flight.
      // Release that claim through the normal failure path before construction.
      options.signal?.throwIfAborted();
      await options.start({
        gameId: row.gameId,
        ownerEpoch: claim.ownerEpoch,
        executionState: claim.executionState,
        ...(claim.upgradeFrom && { upgradeFrom: claim.upgradeFrom }),
        ...(options.signal && { signal: options.signal }),
      });
      adopted.push(row.gameId);
      options.onStartSucceeded?.(row.gameId);
    } catch (error) {
      await relinquishDurableGameRunOwner(
        db,
        row.gameId,
        claim.ownerEpoch,
        "restart_start_failed",
      );
      skipped.push({
        gameId: row.gameId,
        reason: "start_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
      options.onStartFailed?.(row.gameId);
    }
  }

  return { scanned: rows.length, adopted, skipped };
}
