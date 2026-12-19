import { DurableShutdownError } from "@influence/engine/durable-kernel";

export interface SharedGameWorkerShutdownInput {
  abortAllGames: () => Promise<void>;
  stopSyncTimers?: () => void;
  stopAncillaryWorkers?: () => Promise<void>;
  onScanError?: (error: unknown) => void;
}

export interface SharedGameWorkerLifecycleCoordinator {
  readonly signal: AbortSignal;
  isStopping(): boolean;
  runAdoptionScan<T>(scanFn: (signal: AbortSignal) => Promise<T>): Promise<T | null>;
  stop(input: SharedGameWorkerShutdownInput): Promise<void>;
}

/**
 * Coordinates durable game adoption scans with synchronous game-worker shutdown.
 *
 * Ensures that:
 * 1. Both adoption scans and their `startGame(...)` callbacks receive a single
 *    cancellable `signal` bound to both startup cancellation and `stop()`.
 * 2. Calling `stop()` synchronously flips `stopping`, aborts `signal`, and
 *    initiates `abortAllGames()` BEFORE awaiting ancillary workers or any
 *    in-flight adoption scan, then drains everything together.
 */
export function createSharedGameWorkerLifecycleCoordinator(
  parentSignal?: AbortSignal,
): SharedGameWorkerLifecycleCoordinator {
  const shutdownController = new AbortController();
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, shutdownController.signal])
    : shutdownController.signal;

  let stopping = false;
  let inFlightScan: Promise<unknown> | null = null;
  let stopPromise: Promise<void> | null = null;

  return {
    signal,
    isStopping: () => stopping || signal.aborted,
    runAdoptionScan<T>(scanFn: (scanSignal: AbortSignal) => Promise<T>): Promise<T | null> {
      if (stopping || signal.aborted) {
        return Promise.resolve(null);
      }
      if (inFlightScan) {
        return inFlightScan as Promise<T | null>;
      }
      const next = scanFn(signal).finally(() => {
        if (inFlightScan === next) {
          inFlightScan = null;
        }
      });
      inFlightScan = next;
      return next;
    },
    stop(input: SharedGameWorkerShutdownInput): Promise<void> {
      if (stopPromise) return stopPromise;
      stopping = true;
      if (!shutdownController.signal.aborted) {
        shutdownController.abort(new DurableShutdownError("Game worker is stopping"));
      }
      input.stopSyncTimers?.();
      // Initiate game cancellation synchronously on tick 0 so blocked construction or
      // ancillary worker drains can never starve active/starting games of shutdown signal.
      const gamesDrain = input.abortAllGames();
      const scanDrain = inFlightScan
        ? inFlightScan.catch((error) => {
            input.onScanError?.(error);
          })
        : Promise.resolve();
      const ancillaryDrain = input.stopAncillaryWorkers
        ? input.stopAncillaryWorkers()
        : Promise.resolve();

      stopPromise = Promise.all([gamesDrain, scanDrain, ancillaryDrain]).then(() => undefined);
      return stopPromise;
    },
  };
}
