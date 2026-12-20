import type postgres from "postgres";
import { quoteIdentifier } from "./postgres-test-runner-lib.js";

export type AdminConn = Awaited<ReturnType<ReturnType<typeof postgres>["reserve"]>>;

export const SLOT_STATE_CLEAN = "influence-slot:clean";
export const SLOT_STATE_DIRTY = "influence-slot:dirty";
export const GC_LOCK_NS = 0x494e4647; // "INFG" — shared while active, exclusive during stale-DB GC

export async function getDatabaseInfo(
  conn: AdminConn,
  databaseName: string,
): Promise<{ exists: boolean; comment: string | null; activeConnections: number }> {
  const rows = await conn<{ comment: string | null; active_connections: string }[]>`
    SELECT
      shobj_description(d.oid, 'pg_database') AS comment,
      (SELECT count(*)::text FROM pg_stat_activity a WHERE a.datname = d.datname) AS active_connections
    FROM pg_database d
    WHERE d.datname = ${databaseName}
  `;
  const row = rows[0];
  if (!row) return { exists: false, comment: null, activeConnections: 0 };
  return {
    exists: true,
    comment: row.comment,
    activeConnections: Number(row.active_connections),
  };
}

/**
 * Prepare a leased slot database for a shard:
 * - If a surviving child from a previously killed runner is still connected,
 *   return `false` so the caller tries another slot without interfering.
 * - If the slot exists and is marked clean, mark it dirty and reuse it (0ms).
 * - If the slot is missing or was left dirty (e.g., interrupted/failed shard
 *   that may have installed test triggers or schema fixtures), bound retired
 *   databases to at most 1 per slot (`influence_test_dirty_<key>_<slotId>`),
 *   retire via instant catalog rename, and rebuild fresh from the template.
 */
export async function prepareSlotDatabase(params: {
  conn: AdminConn;
  slotDbName: string;
  slotId: number;
  templateDbName: string;
  templateKey: string;
  templateLockNamespace: number;
  templateLockId: number;
}): Promise<boolean> {
  const {
    conn,
    slotDbName,
    slotId,
    templateDbName,
    templateKey,
    templateLockNamespace,
    templateLockId,
  } = params;

  const info = await getDatabaseInfo(conn, slotDbName);
  if (info.exists && info.activeConnections > 0) {
    return false;
  }

  if (info.exists && info.comment === SLOT_STATE_CLEAN) {
    await conn.unsafe(
      `COMMENT ON DATABASE ${quoteIdentifier(slotDbName)} IS '${SLOT_STATE_DIRTY}'`,
    );
    return true;
  }

  await conn`SELECT pg_advisory_lock(${templateLockNamespace}, ${templateLockId})`;
  try {
    const freshInfo = await getDatabaseInfo(conn, slotDbName);
    if (freshInfo.exists && freshInfo.activeConnections > 0) {
      return false;
    }
    if (freshInfo.exists) {
      const retiredName = `influence_test_dirty_${templateKey}_${slotId}`;
      const retiredInfo = await getDatabaseInfo(conn, retiredName);
      if (retiredInfo.exists) {
        if (retiredInfo.activeConnections > 0) return false;
        await conn.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(retiredName)}`);
      }
      await conn.unsafe(
        `ALTER DATABASE ${quoteIdentifier(slotDbName)} RENAME TO ${quoteIdentifier(retiredName)}`,
      );
    }
    await conn.unsafe(
      `CREATE DATABASE ${quoteIdentifier(slotDbName)} TEMPLATE ${quoteIdentifier(templateDbName)}`,
    );
    await conn.unsafe(
      `ALTER DATABASE ${quoteIdentifier(slotDbName)} SET synchronous_commit = off`,
    );
    await conn.unsafe(
      `COMMENT ON DATABASE ${quoteIdentifier(slotDbName)} IS '${SLOT_STATE_DIRTY}'`,
    );
    return true;
  } finally {
    await conn`SELECT pg_advisory_unlock(${templateLockNamespace}, ${templateLockId})`;
  }
}

export async function markSlotClean(conn: AdminConn, slotDbName: string): Promise<void> {
  await conn.unsafe(
    `COMMENT ON DATABASE ${quoteIdentifier(slotDbName)} IS '${SLOT_STATE_CLEAN}'`,
  );
}

export async function tryLeaseAvailableSlot(params: {
  conn: AdminConn;
  maxClusterSlots: number;
  inProcessLeasedSlots: Set<number>;
  slotLockNamespace: number;
  templateDbName: string;
  templateKey: string;
  templateLockNamespace: number;
  templateLockId: number;
}): Promise<{ slotId: number; dbName: string } | null> {
  const {
    conn,
    maxClusterSlots,
    inProcessLeasedSlots,
    slotLockNamespace,
    templateDbName,
    templateKey,
    templateLockNamespace,
    templateLockId,
  } = params;

  for (let slotId = 0; slotId < maxClusterSlots; slotId += 1) {
    if (inProcessLeasedSlots.has(slotId)) continue;
    const [row] = await conn<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_lock(${slotLockNamespace}, ${slotId}) AS acquired
    `;
    if (!row?.acquired) continue;

    inProcessLeasedSlots.add(slotId);
    const dbName = `influence_test_slot_${templateKey}_${slotId}`;
    try {
      const ready = await prepareSlotDatabase({
        conn,
        slotDbName: dbName,
        slotId,
        templateDbName,
        templateKey,
        templateLockNamespace,
        templateLockId,
      });
      if (!ready) {
        inProcessLeasedSlots.delete(slotId);
        await conn`SELECT pg_advisory_unlock(${slotLockNamespace}, ${slotId})`;
        continue;
      }
    } catch (error) {
      inProcessLeasedSlots.delete(slotId);
      await conn`SELECT pg_advisory_unlock(${slotLockNamespace}, ${slotId})`;
      throw error;
    }
    return { slotId, dbName };
  }
  return null;
}

export async function releaseSlotLease(params: {
  conn: AdminConn;
  slotId: number;
  dbName: string;
  cleanExit: boolean;
  inProcessLeasedSlots: Set<number>;
  slotLockNamespace: number;
}): Promise<void> {
  const { conn, slotId, dbName, cleanExit, inProcessLeasedSlots, slotLockNamespace } = params;
  if (!inProcessLeasedSlots.has(slotId)) return;
  try {
    if (cleanExit) {
      await markSlotClean(conn, dbName);
    }
  } finally {
    inProcessLeasedSlots.delete(slotId);
    await conn`SELECT pg_advisory_unlock(${slotLockNamespace}, ${slotId})`;
  }
}
