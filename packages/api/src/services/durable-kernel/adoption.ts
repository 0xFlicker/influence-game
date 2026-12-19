import type { GameExecutionStateV1 } from "@influence/engine";
import type { DurableGameKind } from "@influence/engine/durable-kernel";
import type { DrizzleDB } from "../../db/index.js";
import type { SupportedRecoveryResumeInput } from "../game-recovery-support.js";
import {
  adoptDurableGameRunOwner,
  adoptPreDurableGameRunOwner,
  adoptUninitializedDurableGameRunOwner,
} from "../game-ownership.js";
import { getSupportedDurableActiveGameUpgrade } from "../game-recovery.js";
import { claimWerewolfGame } from "../werewolf-games.js";
import { claimPuzzler } from "../puzzler/journal.js";

export interface DurableAdoptionCandidateRow {
  readonly gameId: string;
  readonly gameKind: string;
  readonly config: string;
  readonly executionGameId: string | null;
  readonly executionStatus: string | null;
}

export type DurableAdoptionSkipReason =
  | "missing_execution_state"
  | "repair_required"
  | "legacy_engine_drained_cutover"
  | "adoption_conflict";

export type DurableGameAdoptionClaimResult =
  | {
      readonly kind: "claimed";
      readonly gameKind: DurableGameKind;
      readonly ownerEpoch: string;
      readonly executionState: GameExecutionStateV1 | null;
      readonly upgradeFrom?: SupportedRecoveryResumeInput;
    }
  | {
      readonly kind: "skip";
      readonly reason: DurableAdoptionSkipReason;
      readonly detail?: string;
    }
  | {
      readonly kind: "ignore";
    };

/**
 * Unified per-game-kind adoption claim dispatcher shared by startup & worker
 * wakeup recovery (`startup-durable-games.ts`).
 */
export async function claimAdoptedDurableGame(
  db: DrizzleDB,
  row: DurableAdoptionCandidateRow,
  options: { readonly processId?: string } = {},
): Promise<DurableGameAdoptionClaimResult> {
  if (row.gameKind === "puzzler") {
    try {
      const parsed = JSON.parse(row.config) as { puzzlerSdk?: unknown };
      if (parsed?.puzzlerSdk !== 3) return { kind: "ignore" };
      const ownerEpoch = await claimPuzzler(db, row.gameId, {
        processId: options.processId,
      });
      return {
        kind: "claimed",
        gameKind: "puzzler",
        ownerEpoch,
        executionState: null,
      };
    } catch (error) {
      return {
        kind: "skip",
        reason: "adoption_conflict",
        detail: error instanceof Error ? error.message : "Puzzler adoption failed",
      };
    }
  }

  if (row.gameKind === "werewolf") {
    const claim = await claimWerewolfGame(db, row.gameId, options.processId);
    if (claim.ok) {
      return {
        kind: "claimed",
        gameKind: "werewolf",
        ownerEpoch: claim.claim.ownerEpoch,
        executionState: claim.claim.executionState,
      };
    }
    return {
      kind: "skip",
      reason: "adoption_conflict",
      detail: claim.error,
    };
  }

  if (row.gameKind !== "influence") {
    return { kind: "ignore" };
  }

  if (!row.executionGameId) {
    const claim = await adoptUninitializedDurableGameRunOwner(db, row.gameId, {
      ...(options.processId && { processId: options.processId }),
    });
    if (!claim.ok) {
      if (claim.code === "nonempty_frontier") {
        const upgrade = await getSupportedDurableActiveGameUpgrade(db, row.gameId);
        if (upgrade.ok) {
          const upgradeClaim = await adoptPreDurableGameRunOwner(
            db,
            row.gameId,
            upgrade.resumeFrom.lastEventSequence,
            { ...(options.processId && { processId: options.processId }) },
          );
          if (upgradeClaim.ok) {
            return {
              kind: "claimed",
              gameKind: "influence",
              ownerEpoch: upgradeClaim.claim.ownerEpoch,
              executionState: upgradeClaim.claim.executionState,
              upgradeFrom: upgrade.resumeFrom,
            };
          }
          return {
            kind: "skip",
            reason: "adoption_conflict",
            detail: upgradeClaim.error,
          };
        }
      }
      return {
        kind: "skip",
        reason:
          claim.code === "game_owned" || claim.code === "execution_state_exists"
            ? "adoption_conflict"
            : "missing_execution_state",
        detail: claim.error,
      };
    }
    return {
      kind: "claimed",
      gameKind: "influence",
      ownerEpoch: claim.claim.ownerEpoch,
      executionState: claim.claim.executionState,
    };
  }

  if (row.executionStatus === "repair_required") {
    return { kind: "skip", reason: "repair_required" };
  }

  const claim = await adoptDurableGameRunOwner(db, row.gameId, {
    ...(options.processId && { processId: options.processId }),
  });
  if (!claim.ok) {
    return {
      kind: "skip",
      reason:
        claim.code === "missing_execution_state"
          ? "missing_execution_state"
          : claim.code === "legacy_engine_drained_cutover"
            ? "legacy_engine_drained_cutover"
            : claim.code === "invalid_execution_state"
              ? "repair_required"
              : "adoption_conflict",
      detail: claim.error,
    };
  }

  return {
    kind: "claimed",
    gameKind: "influence",
    ownerEpoch: claim.claim.ownerEpoch,
    executionState: claim.claim.executionState,
  };
}
