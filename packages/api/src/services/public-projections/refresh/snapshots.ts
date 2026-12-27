import type { DrizzleDB } from "../../../db/index.js";
import { buildPublicHomepageScenesSnapshot } from "../../homepage-scenes.js";
import { isValidPublicAgentId } from "../../public-agent-profile.js";
import { buildPublicGamesOverviewSnapshot, buildPublicRecentlyFinishedSnapshot } from "../discovery.js";
import { PROJECTION_KEYS } from "../keys.js";
import { withSnapshotProjectionLock } from "../locks.js";
import { refreshAgentProfileProjection, refreshPlayerProfileProjection } from "../profiles/refresh.js";
import { buildPublicLeaderboardSnapshot } from "../rankings.js";
import { buildPublicPostgameTrailersSnapshot } from "../trailers.js";
import type { RefreshContext } from "./context.js";

export async function refreshProfileSet(
  ctx: RefreshContext,
  agentIds: readonly string[],
  userIds: readonly string[],
): Promise<void> {
  const { db, store, now, recordCounts } = ctx;
  const uniqueAgents = [...new Set(agentIds.filter((id) => isValidPublicAgentId(id)))];
  const uniqueUsers = [...new Set(userIds.filter(Boolean))];
  for (const agentId of uniqueAgents) {
    recordCounts(await refreshAgentProfileProjection(db, store, agentId, now));
  }
  for (const userId of uniqueUsers) {
    recordCounts(await refreshPlayerProfileProjection(db, store, { userId }, now));
  }
}

export async function refreshGamesOverview(ctx: RefreshContext): Promise<void> {
  const { db, now, put } = ctx;
  await withSnapshotProjectionLock(db, "games-overview", async (tx) => {
    const overview = await buildPublicGamesOverviewSnapshot(tx as unknown as DrizzleDB, { now });
    await put(PROJECTION_KEYS.gamesOverviewDefault, overview);
  });
}

export async function refreshRecentlyFinished(ctx: RefreshContext): Promise<void> {
  const { db, now, put } = ctx;
  await withSnapshotProjectionLock(db, "games-recently-finished", async (tx) => {
    const recent = await buildPublicRecentlyFinishedSnapshot(tx, now);
    await put(PROJECTION_KEYS.gamesRecentlyFinished, recent);
  });
}

export async function refreshHomepageScenes(ctx: RefreshContext): Promise<void> {
  const { db, now, put } = ctx;
  await withSnapshotProjectionLock(db, "homepage-scenes", async (tx) => {
    const scenes = await buildPublicHomepageScenesSnapshot(tx as unknown as DrizzleDB, now);
    await put(PROJECTION_KEYS.homepageScenes, scenes);
  });
}

export async function refreshPostgameTrailers(ctx: RefreshContext): Promise<void> {
  const { db, now, put } = ctx;
  await withSnapshotProjectionLock(db, "postgame-trailers-index", async (tx) => {
    const trailers = await buildPublicPostgameTrailersSnapshot(tx, now);
    await put(PROJECTION_KEYS.postgameTrailersIndex, trailers);
  });
}

export async function refreshLeaderboard(ctx: RefreshContext): Promise<void> {
  const { db, now, put } = ctx;
  await withSnapshotProjectionLock(db, "leaderboard-global", async (tx) => {
    const leaderboard = await buildPublicLeaderboardSnapshot(tx, now);
    await put(PROJECTION_KEYS.leaderboardGlobal, leaderboard);
  });
}
