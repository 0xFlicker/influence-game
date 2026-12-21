/**
 * Bounded in-memory LRU cache for immutable production source snapshots and
 * content-addressed clip authorization metadata.
 *
 * Callers must validate game existence/status and any out-of-band mutable fields
 * before serving a cached snapshot, and invalidate by `gameId` on explicit
 * publication refreshes.
 */
interface CacheEntry<V> {
  value: V;
  gameId: string | null;
  expiresAt: number;
}

export interface BoundedLruStats {
  hits: number;
  misses: number;
  size: number;
}

export class BoundedLruCache<V> {
  private readonly entries = new Map<string, CacheEntry<V>>();
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
  ) {}

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
    // Refresh recency order in JS Map (insertion order = LRU -> MRU).
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key: string, value: V, gameId: string | null = null): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, {
      value,
      gameId,
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  invalidateGame(gameId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.gameId === gameId) {
        this.entries.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
  }

  stats(): BoundedLruStats {
    return {
      hits: this.hits,
      misses: this.misses,
      size: this.entries.size,
    };
  }
}
