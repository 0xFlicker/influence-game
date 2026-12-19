import type { DurableGameKind } from "@influence/engine/durable-kernel";

export interface RegisteredDurableGameRun {
  readonly gameId: string;
  readonly gameKind: DurableGameKind;
  readonly ownerEpoch?: string;
  readonly startedAt: Date;
  readonly promise: Promise<void>;
  readonly abort: (reason?: unknown) => void;
}

/**
 * Single process-wide active-run registry across Influence, Werewolf, and Puzzler.
 *
 * Eliminates duplicated active Maps across game runners while preserving
 * per-game-kind queries, targeted abort, graceful SIGTERM shutdown, and
 * test cleanup guarantees.
 */
export class DurableGameRunRegistry {
  private readonly active = new Map<string, RegisteredDurableGameRun>();
  private readonly starting = new Map<string, DurableGameKind>();

  markStarting(gameId: string, gameKind: DurableGameKind): void {
    this.starting.set(gameId, gameKind);
  }

  clearStarting(gameId: string): void {
    this.starting.delete(gameId);
  }

  isStarting(gameId: string, gameKind?: DurableGameKind): boolean {
    const kind = this.starting.get(gameId);
    if (!kind) return false;
    return gameKind ? kind === gameKind : true;
  }

  register(entry: RegisteredDurableGameRun): void {
    this.active.set(entry.gameId, entry);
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
    for (const [id, kind] of this.starting.entries()) {
      if (kind === gameKind && !this.active.has(id)) total += 1;
    }
    return total;
  }

  listActive(gameKind?: DurableGameKind): RegisteredDurableGameRun[] {
    const entries = [...this.active.values()];
    return gameKind ? entries.filter((entry) => entry.gameKind === gameKind) : entries;
  }

  abort(gameId: string, reason?: unknown, gameKind?: DurableGameKind): boolean {
    const entry = this.get(gameId, gameKind);
    if (!entry) return false;
    entry.abort(reason);
    return true;
  }

  async abortAll(
    options: {
      gameKind?: DurableGameKind;
      reason?: unknown | ((entry: RegisteredDurableGameRun) => unknown);
    } = {},
  ): Promise<void> {
    const entries = this.listActive(options.gameKind);
    for (const entry of entries) {
      const reason =
        typeof options.reason === "function"
          ? (options.reason as (item: RegisteredDurableGameRun) => unknown)(entry)
          : options.reason;
      entry.abort(reason);
    }
    await Promise.allSettled(entries.map((entry) => entry.promise));
  }

  async waitForCompletion(gameId: string, gameKind?: DurableGameKind): Promise<void> {
    const entry = this.get(gameId, gameKind);
    if (entry) {
      await entry.promise;
    }
  }
}

export const houseGameRunRegistry = new DurableGameRunRegistry();
