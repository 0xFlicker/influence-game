import { sql, desc } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../db/index.js";
import { publicAwardDefinitions } from "../awards.js";
import { publicPlayerLinkIdentity, publicPlayerDisplayName } from "../public-player-identity.js";
import { jsonProjection, type ProjectionStoreReadOptions, type ProjectionReadResult } from "./contracts.js";
import { GAME_PROJECTION_KEYS } from "./keys.js";
import { withSnapshotProjectionLock } from "./locks.js";
import { tryStoreGetJson, tryStorePutJson } from "./store/json.js";

// ---------------------------------------------------------------------------
// Global Leaderboard & Award Definitions
// ---------------------------------------------------------------------------

export interface PublicLeaderboardEntry {
  rank: number;
  player: ReturnType<typeof publicPlayerLinkIdentity>;
  displayName: string;
  rating: number;
  gamesPlayed: number;
  gamesWon: number;
  winRate: number;
  peakRating: number;
}

export interface PublicLeaderboardSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  entries: PublicLeaderboardEntry[];
}

function isLeaderboardSnapshot(value: unknown): value is PublicLeaderboardSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.schemaVersion === 1 && Array.isArray(r.entries);
}

export async function buildPublicLeaderboardSnapshot(
  db: Pick<DrizzleDB, "select">,
  now = new Date(),
): Promise<PublicLeaderboardSnapshot> {
  const rows = await db
    .select({
      id: schema.users.id,
      publicId: schema.users.publicId,
      handle: schema.users.handle,
      displayName: schema.users.displayName,
      walletAddress: schema.users.walletAddress,
      rating: schema.users.rating,
      gamesPlayed: schema.users.gamesPlayed,
      gamesWon: schema.users.gamesWon,
      peakRating: schema.users.peakRating,
    })
    .from(schema.users)
    .where(sql`${schema.users.deletedAt} IS NULL`)
    .orderBy(desc(schema.users.rating))
    .limit(100);

  const entries: PublicLeaderboardEntry[] = rows
    .filter((row) => row.gamesPlayed > 0)
    .map((r, i) => ({
      rank: i + 1,
      player: publicPlayerLinkIdentity(r),
      displayName: publicPlayerDisplayName(r),
      rating: r.rating,
      gamesPlayed: r.gamesPlayed,
      gamesWon: r.gamesWon,
      winRate: r.gamesPlayed > 0 ? r.gamesWon / r.gamesPlayed : 0,
      peakRating: r.peakRating,
    }));

  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    entries,
  };
}

export async function readPublicLeaderboardSnapshot(
  db: DrizzleDB,
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<PublicLeaderboardEntry[]>> {
  const { store } = options;
  const cached = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.leaderboardGlobal,
    isLeaderboardSnapshot,
  );
  if (cached) {
    return jsonProjection(cached.entries, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  if (store.backend !== "disabled") {
    return withSnapshotProjectionLock(db, "leaderboard-global", async (tx) => {
      const snapshot = await buildPublicLeaderboardSnapshot(
        tx,
        options.now?.() ?? new Date(),
      );
      await tryStorePutJson(store, GAME_PROJECTION_KEYS.leaderboardGlobal, snapshot);
      return jsonProjection(snapshot.entries, { source: "miss", dbState, cacheablePublic: true });
    });
  }
  const snapshot = await buildPublicLeaderboardSnapshot(db, options.now?.() ?? new Date());
  return jsonProjection(snapshot.entries, { source: "miss", dbState, cacheablePublic: true });
}

export interface PublicAwardDefinitionsSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  definitions: Awaited<ReturnType<typeof publicAwardDefinitions>>;
}

function isAwardDefinitionsSnapshot(value: unknown): value is PublicAwardDefinitionsSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return r.schemaVersion === 1 && Array.isArray(r.definitions);
}

export async function buildPublicAwardDefinitionsSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<PublicAwardDefinitionsSnapshot> {
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    definitions: await publicAwardDefinitions(db),
  };
}

export async function readPublicAwardDefinitionsSnapshot(
  db: DrizzleDB,
  options: ProjectionStoreReadOptions,
): Promise<ProjectionReadResult<{ definitions: PublicAwardDefinitionsSnapshot["definitions"] }>> {
  const { store } = options;
  const cached = await tryStoreGetJson(
    store,
    GAME_PROJECTION_KEYS.awardDefinitions,
    isAwardDefinitionsSnapshot,
  );
  if (cached) {
    const data = { definitions: cached.definitions };
    return jsonProjection(data, { source: "hit", dbState: "bypassed", cacheablePublic: true });
  }

  const dbState = options.ensureDatabaseReady ? await options.ensureDatabaseReady() : "warm";
  const snapshot = await buildPublicAwardDefinitionsSnapshot(db, options.now?.() ?? new Date());
  await tryStorePutJson(store, GAME_PROJECTION_KEYS.awardDefinitions, snapshot);
  const data = { definitions: snapshot.definitions };
  return jsonProjection(data, { source: "miss", dbState, cacheablePublic: true });
}
