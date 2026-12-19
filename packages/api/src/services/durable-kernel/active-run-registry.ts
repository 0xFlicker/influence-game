import type { DurableGameKind } from "@influence/engine/durable-kernel";

export interface RegisteredDurableGameRun {
  readonly gameId: string;
  readonly gameKind: DurableGameKind;
  readonly ownerEpoch?: string;
  readonly startedAt: Date;
  readonly promise: Promise<void>;
  readonly abort: (reason?: unknown) => void;
}

export interface StartingDurableGameReservation {
  readonly gameId: string;
  readonly gameKind: DurableGameKind;
  readonly signal: AbortSignal;
  readonly promise: Promise<void>;
  readonly abort: (reason?: unknown) => void;
  readonly setGameKind: (gameKind: DurableGameKind) => void;
  readonly finish: () => void;
}

export type AbortReasonFactory =
  | ((target: { readonly gameId: string; readonly gameKind: DurableGameKind }) => unknown)
  | Error
  | string
  | undefined;

interface ActiveShutdownState {
  readonly gameKind?: DurableGameKind;
  readonly resolveReason: (target: { readonly gameId: string; readonly gameKind: DurableGameKind }) => unknown;
}

interface InternalStartingReservation {
  readonly gameId: string;
  gameKind: DurableGameKind;
  readonly controller: AbortController;
  readonly promise: Promise<void>;
  readonly finish: () => void;
  finished: boolean;
}

function resolveAbortReason(
  reason: AbortReasonFactory,
  target: { readonly gameId: string; readonly gameKind: DurableGameKind },
): unknown {
  return typeof reason === "function"
    ? (reason as (item: { readonly gameId: string; readonly gameKind: DurableGameKind }) => unknown)(target)
    : reason;
}

/**
 * Single process-wide active-run registry across Influence, Werewolf, and Puzzler.
 *
 * Tracks both active runs AND in-flight async startup reservations so SIGTERM
 * shutdown, targeted aborts, and completion waits cover the full startup-to-exit
 * lifecycle without race windows.
 */
export class DurableGameRunRegistry {
  private readonly active = new Map<string, RegisteredDurableGameRun>();
  private readonly starting = new Map<string, InternalStartingReservation>();
  private readonly activeShutdowns = new Set<ActiveShutdownState>();

  private findMatchingShutdown(gameKind: DurableGameKind): ActiveShutdownState | undefined {
    for (const shutdown of this.activeShutdowns) {
      if (!shutdown.gameKind || shutdown.gameKind === gameKind) {
        return shutdown;
      }
    }
    return undefined;
  }

  beginStarting(
    gameId: string,
    gameKind: DurableGameKind,
    options?: { signal?: AbortSignal },
  ): StartingDurableGameReservation {
    const controller = new AbortController();
    let resolvePromise!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolvePromise = resolve;
    });

    const onExternalAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(options?.signal?.reason);
      }
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        controller.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const internal: InternalStartingReservation = {
      gameId,
      gameKind,
      controller,
      promise,
      finished: false,
      finish: () => {
        if (internal.finished) return;
        internal.finished = true;
        options?.signal?.removeEventListener("abort", onExternalAbort);
        if (this.starting.get(gameId) === internal) {
          this.starting.delete(gameId);
        }
        resolvePromise();
      },
    };

    this.starting.set(gameId, internal);

    // Inherit any in-flight shutdown immediately so startup cannot race past SIGTERM.
    const pendingShutdown = this.findMatchingShutdown(gameKind);
    if (pendingShutdown && !controller.signal.aborted) {
      controller.abort(pendingShutdown.resolveReason({ gameId, gameKind }));
    }

    return {
      gameId,
      get gameKind() {
        return internal.gameKind;
      },
      signal: controller.signal,
      promise,
      abort: (reason?: unknown) => {
        if (!controller.signal.aborted) {
          controller.abort(reason);
        }
      },
      setGameKind: (nextKind: DurableGameKind) => {
        internal.gameKind = nextKind;
        const matchingShutdown = this.findMatchingShutdown(nextKind);
        if (matchingShutdown && !controller.signal.aborted) {
          controller.abort(matchingShutdown.resolveReason({ gameId, gameKind: nextKind }));
        }
      },
      finish: internal.finish,
    };
  }

  markStarting(gameId: string, gameKind: DurableGameKind): void {
    this.beginStarting(gameId, gameKind);
  }

  clearStarting(gameId: string): void {
    this.starting.get(gameId)?.finish();
  }

  isStarting(gameId: string, gameKind?: DurableGameKind): boolean {
    const reservation = this.starting.get(gameId);
    if (!reservation) return false;
    return gameKind ? reservation.gameKind === gameKind : true;
  }

  register(entry: RegisteredDurableGameRun): void {
    this.active.set(entry.gameId, entry);
    // Transfer any targeted or external startup cancellation synchronously before returning.
    const startingReservation = this.starting.get(entry.gameId);
    if (startingReservation?.controller.signal.aborted) {
      entry.abort(startingReservation.controller.signal.reason);
      return;
    }
    // Any run registering while a matching shutdown is draining inherits that exact shutdown reason.
    const pendingShutdown = this.findMatchingShutdown(entry.gameKind);
    if (pendingShutdown) {
      entry.abort(
        pendingShutdown.resolveReason({ gameId: entry.gameId, gameKind: entry.gameKind }),
      );
    }
  }

  unregister(gameId: string, expectedPromise?: Promise<void>): void {
    if (!expectedPromise) {
      this.active.delete(gameId);
      return;
    }
    const existing = this.active.get(gameId);
    if (existing?.promise === expectedPromise) {
      this.active.delete(gameId);
    }
  }

  get(gameId: string, gameKind?: DurableGameKind): RegisteredDurableGameRun | undefined {
    const entry = this.active.get(gameId);
    if (!entry) return undefined;
    if (gameKind && entry.gameKind !== gameKind) return undefined;
    return entry;
  }

  isRunning(gameId: string, gameKind?: DurableGameKind): boolean {
    return this.isStarting(gameId, gameKind) || this.get(gameId, gameKind) !== undefined;
  }

  count(gameKind?: DurableGameKind): number {
    if (!gameKind) {
      let total = this.active.size;
      for (const id of this.starting.keys()) {
        if (!this.active.has(id)) total += 1;
      }
      return total;
    }
    let total = 0;
    for (const entry of this.active.values()) {
      if (entry.gameKind === gameKind) total += 1;
    }
    for (const [id, reservation] of this.starting.entries()) {
      if (reservation.gameKind === gameKind && !this.active.has(id)) total += 1;
    }
    return total;
  }

  listActive(gameKind?: DurableGameKind): RegisteredDurableGameRun[] {
    const entries = [...this.active.values()];
    return gameKind ? entries.filter((entry) => entry.gameKind === gameKind) : entries;
  }

  private listStarting(gameKind?: DurableGameKind): InternalStartingReservation[] {
    const reservations = [...this.starting.values()];
    return gameKind
      ? reservations.filter((reservation) => reservation.gameKind === gameKind)
      : reservations;
  }

  abort(gameId: string, reason?: unknown, gameKind?: DurableGameKind): boolean {
    let aborted = false;
    const entry = this.get(gameId, gameKind);
    if (entry) {
      entry.abort(reason);
      aborted = true;
    }
    const reservation = this.starting.get(gameId);
    if (reservation && (!gameKind || reservation.gameKind === gameKind)) {
      if (!reservation.controller.signal.aborted) {
        reservation.controller.abort(reason);
      }
      aborted = true;
    }
    return aborted;
  }

  async abortAll(
    options: {
      gameKind?: DurableGameKind;
      reason?: AbortReasonFactory;
    } = {},
  ): Promise<void> {
    const shutdownState: ActiveShutdownState = {
      gameKind: options.gameKind,
      resolveReason: (target) => resolveAbortReason(options.reason, target),
    };
    this.activeShutdowns.add(shutdownState);
    try {
      const signaled = new Set<Promise<void>>();
      while (true) {
        const activeEntries = this.listActive(options.gameKind);
        const startingEntries = this.listStarting(options.gameKind);
        const promises: Promise<void>[] = [];

        for (const entry of activeEntries) {
          if (!signaled.has(entry.promise)) {
            signaled.add(entry.promise);
            entry.abort(shutdownState.resolveReason({ gameId: entry.gameId, gameKind: entry.gameKind }));
          }
          promises.push(entry.promise);
        }
        for (const reservation of startingEntries) {
          if (!signaled.has(reservation.promise)) {
            signaled.add(reservation.promise);
            if (!reservation.controller.signal.aborted) {
              reservation.controller.abort(
                shutdownState.resolveReason({
                  gameId: reservation.gameId,
                  gameKind: reservation.gameKind,
                }),
              );
            }
          }
          promises.push(reservation.promise);
        }

        if (promises.length === 0) break;
        await Promise.allSettled(promises);
        // Break if nothing remaining changed state to avoid infinite spin on misbehaving mocks.
        const nextActive = this.listActive(options.gameKind).filter((e) => !signaled.has(e.promise));
        const nextStarting = this.listStarting(options.gameKind).filter((r) => !signaled.has(r.promise));
        if (nextActive.length === 0 && nextStarting.length === 0) break;
      }
    } finally {
      this.activeShutdowns.delete(shutdownState);
    }
  }

  async waitForCompletion(gameId: string, gameKind?: DurableGameKind): Promise<void> {
    const awaited = new Set<Promise<void>>();
    while (true) {
      const reservation = this.starting.get(gameId);
      if (reservation && (!gameKind || reservation.gameKind === gameKind) && !awaited.has(reservation.promise)) {
        awaited.add(reservation.promise);
        await reservation.promise;
        continue;
      }
      const entry = this.get(gameId, gameKind);
      if (entry && !awaited.has(entry.promise)) {
        awaited.add(entry.promise);
        await entry.promise;
        continue;
      }
      break;
    }
  }
}

export const houseGameRunRegistry = new DurableGameRunRegistry();
