import { sql, and, eq, desc } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { getGameSeasonIdentityMap, type GameSeasonIdentity } from "../../../lib/game-season.js";
import { readChampionship } from "../../championships.js";
import { getNextDailyFreeDrawAt, getNextFreeGameTime } from "../../free-game-schedule.js";
import { getRedactedKernelHealth } from "../../game-kernel-health.js";
import { publicGameFilter } from "../../game-visibility.js";
import {
  type PublicSeasonIdentity,
  listPublicSeasons,
  getPublicSeasonDashboard,
  getPublicSeasonGames,
  readSeasonEnrollment,
} from "../../season-read-model.js";
import { getActiveSeason } from "../../seasons.js";
import type {
  PublicQueueSnapshot,
  PublicSeasonsIndexSnapshot,
  PublicSeasonBundleSnapshot,
  PublicChampionshipSnapshot,
} from "../snapshots.js";

// ---------------------------------------------------------------------------
// Builders (PostgreSQL -> canonical public snapshot JSON)
// ---------------------------------------------------------------------------

export function pickDefaultSeason(
  seasons: PublicSeasonIdentity[],
  requestedSlug?: string | null,
): PublicSeasonIdentity | null {
  return (requestedSlug
    ? seasons.find((s) => s.slug === requestedSlug || s.id === requestedSlug)
    : undefined)
    ?? seasons.find((s) => s.status === "active")
    ?? seasons.find((s) => s.status === "closing")
    ?? seasons.find((s) => Boolean(s.finalizedAt))
    ?? seasons[0]
    ?? null;
}

function nextAdmissionBoundary(
  seasons: PublicSeasonIdentity[],
  nowMs: number,
): string | null {
  let earliestMs: number | null = null;
  for (const season of seasons) {
    if (season.status !== "active") continue;
    for (const ts of [season.admissionStartsAt, season.admissionClosesAt]) {
      if (!ts) continue;
      const parsed = Date.parse(ts);
      if (Number.isFinite(parsed) && parsed > nowMs) {
        if (earliestMs === null || parsed < earliestMs) earliestMs = parsed;
      }
    }
  }
  return earliestMs !== null ? new Date(earliestMs).toISOString() : null;
}

export async function buildPublicQueueSnapshot(
  db: DrizzleDB,
  now: Date,
): Promise<PublicQueueSnapshot> {
  const nowIso = now.toISOString();
  const [activeSeason, countRows, todayGameRows] = await Promise.all([
    getActiveSeason(db, nowIso),
    db.select({ count: sql<number>`count(*)::int` }).from(schema.freeGameQueue),
    db
      .select({
        id: schema.games.id,
        slug: schema.games.slug,
        status: schema.games.status,
        seasonId: schema.games.seasonId,
        createdAt: schema.games.createdAt,
      })
      .from(schema.games)
      .where(and(eq(schema.games.trackType, "free"), publicGameFilter()))
      .orderBy(desc(schema.games.createdAt))
      .limit(1),
  ]);

  const todayGame = todayGameRows[0] ?? null;
  const [seasonById, kernelHealth] = todayGame
    ? await Promise.all([
        getGameSeasonIdentityMap(db, [todayGame.seasonId]),
        getRedactedKernelHealth(db, todayGame.id),
      ])
    : [new Map<string, GameSeasonIdentity>(), undefined];

  return {
    acceptingSeasonId: activeSeason?.id ?? null,
    count: countRows[0]?.count ?? 0,
    nextDrawAt: getNextDailyFreeDrawAt(now),
    nextGameTime: getNextFreeGameTime(now),
    todayGame: todayGame
      ? {
          id: todayGame.id,
          slug: todayGame.slug,
          status: todayGame.status,
          ...(todayGame.seasonId && seasonById.get(todayGame.seasonId)
            ? { season: seasonById.get(todayGame.seasonId) }
            : {}),
          kernelHealth,
        }
      : null,
  };
}

export async function buildPublicSeasonsIndexSnapshot(
  db: DrizzleDB,
  now = new Date(),
): Promise<PublicSeasonsIndexSnapshot> {
  const seasons = await listPublicSeasons(db);
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    seasons,
  };
}

export async function buildPublicSeasonBundleSnapshot(
  db: DrizzleDB,
  requestedSlug?: string | null,
  options: {
    now?: Date;
    preloadedSeasons?: PublicSeasonIdentity[];
    preloadedPublicQueue?: PublicQueueSnapshot;
  } = {},
): Promise<{
  snapshot: PublicSeasonBundleSnapshot;
  matchedRequestedSlug: boolean;
  isDefaultSeason: boolean;
}> {
  const now = options.now ?? new Date();
  const [seasons, publicQueue] = await Promise.all([
    options.preloadedSeasons ? Promise.resolve(options.preloadedSeasons) : listPublicSeasons(db),
    options.preloadedPublicQueue
      ? Promise.resolve(options.preloadedPublicQueue)
      : buildPublicQueueSnapshot(db, now),
  ]);

  const defaultSelected = pickDefaultSeason(seasons, null);
  const selected = pickDefaultSeason(seasons, requestedSlug);
  const matchedRequestedSlug = Boolean(
    requestedSlug && seasons.some((season) => season.slug === requestedSlug || season.id === requestedSlug),
  );
  const isDefaultSeason = (selected?.slug ?? null) === (defaultSelected?.slug ?? null);

  if (!selected) {
    return {
      snapshot: {
        schemaVersion: 2,
        generatedAt: now.toISOString(),
        admissionBoundaryAt: nextAdmissionBoundary(seasons, now.getTime()),
        seasons,
        selectedSlug: null,
        dashboard: null,
        games: [],
        gamesNextCursor: null,
        championships: [],
        publicQueue,
      },
      matchedRequestedSlug,
      isDefaultSeason,
    };
  }

  const [dashboard, gamesResult] = await Promise.all([
    getPublicSeasonDashboard(db, selected.slug),
    getPublicSeasonGames(db, selected.slug),
  ]);

  const [enrollment, championships] = await Promise.all([
    dashboard ? readSeasonEnrollment(db, dashboard.season, false, now) : Promise.resolve(null),
    dashboard
      ? Promise.all(
          (dashboard.championships ?? []).map((event) => readChampionship(db, event.slug)),
        ).then((rows) =>
          rows.filter((event): event is PublicChampionshipSnapshot => event !== null),
        )
      : Promise.resolve([]),
  ]);

  return {
    snapshot: {
      schemaVersion: 2,
      generatedAt: now.toISOString(),
      admissionBoundaryAt: nextAdmissionBoundary(seasons, now.getTime()),
      seasons,
      selectedSlug: selected.slug,
      dashboard: dashboard ? { ...dashboard, enrollment } : null,
      games: gamesResult?.games ?? [],
      gamesNextCursor: gamesResult?.nextCursor ?? null,
      championships,
      publicQueue,
    },
    matchedRequestedSlug,
    isDefaultSeason,
  };
}

// ---------------------------------------------------------------------------
// Read-through helpers (S3 first -> 0 DB queries on hit -> DB wake + backfill on miss)
// ---------------------------------------------------------------------------

export function applyFreshSeasonBundleClock(
  snapshot: PublicSeasonBundleSnapshot,
  now: Date,
): PublicSeasonBundleSnapshot {
  const nextDrawAt = getNextDailyFreeDrawAt(now);
  const nextGameTime = getNextFreeGameTime(now);
  return {
    ...snapshot,
    publicQueue: {
      ...snapshot.publicQueue,
      nextDrawAt,
      nextGameTime,
    },
    dashboard: snapshot.dashboard
      ? {
          ...snapshot.dashboard,
          enrollment: snapshot.dashboard.enrollment
            ? {
                ...snapshot.dashboard.enrollment,
                nextDrawAt,
              }
            : null,
        }
      : null,
  };
}

export function isSeasonBundleExpiredByAdmissionBoundary(
  snapshot: PublicSeasonBundleSnapshot,
  nowMs: number,
): boolean {
  if (!snapshot.admissionBoundaryAt) return false;
  const boundaryMs = Date.parse(snapshot.admissionBoundaryAt);
  return Number.isFinite(boundaryMs) && nowMs >= boundaryMs;
}
