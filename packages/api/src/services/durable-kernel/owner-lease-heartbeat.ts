import type {
  DurableGameKind,
  OwnerLeaseHeartbeatHandle,
} from "@influence/engine/durable-kernel";
import type { DrizzleDB } from "../../db/index.js";
import { renewGameRunOwner } from "../game-ownership.js";

export interface StartDurableOwnerLeaseHeartbeatOptions {
  readonly gameId: string;
  readonly ownerEpoch: string;
  readonly gameKind: DurableGameKind;
  readonly intervalMs: number;
  readonly leaseMs?: number;
  readonly signal?: AbortSignal;
  /** Default true so renewal timers never pin idle event loops or test runners. */
  readonly unref?: boolean;
  readonly onLeaseLost?: (error: unknown) => Promise<void> | void;
  /** Optional custom renewal function for isolated unit/contract tests. */
  readonly renew?: (
    db: DrizzleDB,
    gameId: string,
    ownerEpoch: string,
    options?: { leaseMs?: number },
  ) => Promise<unknown>;
}

/**
 * Unified per-run owner-lease renewal heartbeat shared by Influence, Werewolf,
 * and Puzzler. Runs strictly during an active owned game (zero idle polling)
 * and stops immediately on lease loss, abort, or explicit `stop()`.
 */
export function startDurableOwnerLeaseHeartbeat(
  db: DrizzleDB,
  options: StartDurableOwnerLeaseHeartbeatOptions,
): OwnerLeaseHeartbeatHandle {
  const renew = options.renew ?? renewGameRunOwner;
  let stopped = false;
  let leaseLost = false;
  let lastError: unknown;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };

  const timer = setInterval(() => {
    if (stopped || options.signal?.aborted) {
      if (options.signal?.aborted) stop();
      return;
    }
    const renewOpts = options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {};
    void renew(db, options.gameId, options.ownerEpoch, renewOpts).catch(async (error) => {
      if (stopped || options.signal?.aborted) return;
      leaseLost = true;
      lastError = error;
      stop();
      await options.onLeaseLost?.(error);
    });
  }, options.intervalMs);

  if (options.unref !== false && typeof timer.unref === "function") {
    timer.unref();
  }

  return {
    stop,
    get leaseLost() {
      return leaseLost;
    },
    get error() {
      return lastError;
    },
  };
}
