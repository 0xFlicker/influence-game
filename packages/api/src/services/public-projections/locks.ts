import { sql } from "drizzle-orm";
import type { DrizzleDB } from "../../db/index.js";

export type ProjectionTx = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

/**
 * Serializes PostgreSQL-backed completed-game projection backfills and
 * visibility/change purges for a single game across processes and Lambdas.
 *
 * Ordinary S3 cache hits never enter this lock and never touch PostgreSQL.
 * Cache-miss writers and `game_hidden` / `game_changed` purges share this
 * lock and recheck committed visibility inside the transaction so an
 * overlapping cache-miss read can never resurrect a hidden game's projections.
 */
export async function withGameProjectionLock<T>(
  db: DrizzleDB,
  gameId: string,
  fn: (tx: ProjectionTx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('public-game-projection'), hashtext(${gameId}))`,
    );
    return fn(tx);
  });
}

export async function withChampionshipProjectionLock<T>(
  db: DrizzleDB,
  eventId: string,
  fn: (tx: ProjectionTx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('public-championship-projection'), hashtext(${eventId}))`,
    );
    return fn(tx);
  });
}

/**
 * Serializes PostgreSQL-backed aggregate/collection snapshot builds and S3
 * writes with transition refreshes (`game_hidden`, `game_completed`,
 * `player_visibility_changed`, etc.) per logical snapshot key.
 *
 * Ordinary S3 cache hits never enter this lock and never touch PostgreSQL.
 * Cache-miss backfills and transition refreshes both read PostgreSQL and write
 * S3 inside the same advisory lock so an older reader that started before a
 * hide committed can never overwrite the refreshed snapshot with hidden data.
 */
export async function withSnapshotProjectionLock<T>(
  db: DrizzleDB,
  snapshotLockKey: string,
  fn: (tx: ProjectionTx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('public-snapshot-projection'), hashtext(${snapshotLockKey}))`,
    );
    return fn(tx);
  });
}

// A locked build must reuse the transaction for history queries and SET LOCAL.
export type ProfileRead =
  | { db: DrizzleDB; inTransaction?: false }
  | { db: ProjectionTx; inTransaction: true };

/**
 * Serializes all PostgreSQL-backed profile snapshot builds, backfills, refreshes,
 * and visibility purges for a single entity across processes/Lambdas.
 *
 * Ordinary S3 cache hits never enter this lock and never touch PostgreSQL.
 * Cache-miss backfills and post-commit mutation refreshes share the same
 * per-entity lock so an older reader or delayed background refresh can never
 * overwrite a completed visibility transition (archive, moderation rejection,
 * account deletion, or handle rename).
 */
export async function withProfileProjectionLock<T>(
  db: DrizzleDB,
  scope: "agent" | "player",
  entityId: string,
  fn: (tx: ProjectionTx) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('public-profile-projection'), hashtext(${`${scope}:${entityId}`}))`,
    );
    return fn(tx);
  });
}
