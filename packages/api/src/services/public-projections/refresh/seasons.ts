import { and, eq, inArray } from "drizzle-orm";
import { type DrizzleDB, schema } from "../../../db/index.js";
import { type PublicSeasonIdentity, listPublicSeasons } from "../../season-read-model.js";
import { refreshPublicChampionshipSnapshots } from "../championships.js";
import { refreshPublicGamesCatalogSnapshot } from "../games/catalog.js";
import { refreshPublicGamesCollectionSnapshots } from "../games/collections.js";
import { purgePublicNonCompletedGameViewsForGames } from "../games/purge.js";
import { PROJECTION_KEYS } from "../keys.js";
import { withSnapshotProjectionLock } from "../locks.js";
import {
  resolveSeasonProfileParticipants,
  resolveChampionshipAwardProfileParticipants,
} from "../profiles/participants.js";
import {
  buildPublicQueueSnapshot,
  pickDefaultSeason,
  buildPublicSeasonBundleSnapshot,
} from "../seasons/build.js";
import { tryReadPublicSeasonsIndexFromStore } from "../seasons/index-snapshot.js";
import { buildSeasonReceiptTotalsSnapshot } from "../seasons/receipts.js";
import type { PublicSeasonsIndexSnapshot } from "../snapshots.js";
import { isValidProjectionSlug } from "../store/contract.js";
import type { RefreshContext, TransitionOf } from "./context.js";
import { refreshAuth, refreshAwards, refreshBilling } from "./settings.js";
import {
  refreshGamesOverview,
  refreshRecentlyFinished,
  refreshHomepageScenes,
  refreshLeaderboard,
  refreshPostgameTrailers,
  refreshProfileSet,
} from "./snapshots.js";

/** Select targets from the locked catalog. An empty result can be a real removal. */
export async function refreshSeasonBundles(
  ctx: RefreshContext,
  include: (season: PublicSeasonIdentity) => boolean = () => true,
): Promise<PublicSeasonIdentity[]> {
  const { db, store, now, put } = ctx;
  return withSnapshotProjectionLock(db, "season-bundle", async (tx) => {
    const txDb = tx as unknown as DrizzleDB;
    const seasons = await listPublicSeasons(txDb);
    const publicQueue = await buildPublicQueueSnapshot(txDb, now);
    const inputs = { now, preloadedSeasons: seasons, preloadedPublicQueue: publicQueue };
    const hadSeasonsIndex = (await tryReadPublicSeasonsIndexFromStore({ store })) !== null;
    const defaultTarget = pickDefaultSeason(seasons, null);
    if (defaultTarget) {
      for (const season of seasons) {
        const { slug } = season;
        if (!isValidProjectionSlug(slug)) continue;
        if (slug !== defaultTarget.slug && !include(season)) {
          // A missing index invalidates all old bundles, even those outside this refresh.
          if (!hadSeasonsIndex) {
            await store.delete(PROJECTION_KEYS.seasonBundleBySlug(slug));
            await store.delete(PROJECTION_KEYS.seasonReceiptTotalsBySlug(slug));
          }
          continue;
        }
        const built = await buildPublicSeasonBundleSnapshot(txDb, slug, inputs);
        await put(PROJECTION_KEYS.seasonBundleBySlug(slug), built.snapshot);
        if (built.isDefaultSeason) {
          await put(PROJECTION_KEYS.seasonsDefaultBundle, built.snapshot);
        }
        if (built.snapshot.dashboard?.season.id) {
          const totals = await buildSeasonReceiptTotalsSnapshot(
            txDb,
            built.snapshot.dashboard.season.id,
            slug,
            now,
          );
          await put(PROJECTION_KEYS.seasonReceiptTotalsBySlug(slug), totals);
        }
      }
    } else {
      const empty = await buildPublicSeasonBundleSnapshot(txDb, null, inputs);
      await put(PROJECTION_KEYS.seasonsDefaultBundle, empty.snapshot);
    }
    await put(PROJECTION_KEYS.seasonsIndex, {
      schemaVersion: 1,
      generatedAt: now.toISOString(),
      seasons,
    } satisfies PublicSeasonsIndexSnapshot);
    return seasons;
  });
}

export async function refreshQueue(ctx: RefreshContext): Promise<void> {
  await refreshSeasonBundles(ctx, (season) => season.status === "active");
}

export async function refreshCompetitions(
  ctx: RefreshContext,
  transition: TransitionOf<"season_changed" | "championship_changed" | "all">,
): Promise<void> {
  const { db, store, now, updatedKeys, deletedKeys, recordCounts } = ctx;
  const seasons = await refreshSeasonBundles(ctx);
  recordCounts(
    await refreshPublicChampionshipSnapshots(db, store, {
      now,
      eventId: transition.kind === "championship_changed" ? transition.eventId : null,
    }),
  );
  if (transition.kind !== "championship_changed") {
    const [, , , collectionKeys, catalogKeys] = await Promise.all([
      refreshGamesOverview(ctx),
      refreshRecentlyFinished(ctx),
      refreshHomepageScenes(ctx),
      refreshPublicGamesCollectionSnapshots(db, store, seasons, now),
      refreshPublicGamesCatalogSnapshot(db, store, now),
    ]);
    updatedKeys.push(...collectionKeys, ...catalogKeys);
  }
  if (transition.kind === "all") {
    await Promise.all([
      refreshLeaderboard(ctx),
      refreshPostgameTrailers(ctx),
      refreshAwards(ctx),
      refreshAuth(ctx),
      refreshBilling(ctx, { kind: "billing_catalog_changed" }),
    ]);
  }
  if (transition.kind === "season_changed") {
    const targetSeasonId =
      transition.seasonId
      ?? (transition.seasonSlug
        ? seasons.find((season) => season.slug === transition.seasonSlug)?.id ?? null
        : null);
    if (targetSeasonId) {
      const [participants, idleSeasonGames] = await Promise.all([
        resolveSeasonProfileParticipants(db, targetSeasonId),
        db
          .select({ id: schema.games.id, slug: schema.games.slug })
          .from(schema.games)
          .where(
            and(
              eq(schema.games.seasonId, targetSeasonId),
              inArray(schema.games.status, ["waiting", "cancelled"]),
            ),
          ),
      ]);
      await refreshProfileSet(ctx, participants.agentIds, participants.userIds);
      deletedKeys.push(
        ...(await purgePublicNonCompletedGameViewsForGames(db, store, idleSeasonGames)),
      );
    }
  } else if (transition.kind === "championship_changed") {
    const [matchGames, attemptGames] = await Promise.all([
      db
        .selectDistinct({ id: schema.games.id, slug: schema.games.slug })
        .from(schema.championshipMatches)
        .innerJoin(schema.games, eq(schema.championshipMatches.gameId, schema.games.id))
        .where(inArray(schema.games.status, ["waiting", "cancelled"])),
      db
        .selectDistinct({ id: schema.games.id, slug: schema.games.slug })
        .from(schema.championshipMatchAttempts)
        .innerJoin(schema.games, eq(schema.championshipMatchAttempts.gameId, schema.games.id))
        .where(inArray(schema.games.status, ["waiting", "cancelled"])),
    ]);
    deletedKeys.push(
      ...(await purgePublicNonCompletedGameViewsForGames(db, store, [
        ...matchGames,
        ...attemptGames,
      ])),
    );
    if (transition.eventId) {
      const participants = await resolveChampionshipAwardProfileParticipants(
        db,
        transition.eventId,
      );
      await refreshProfileSet(ctx, participants.agentIds, participants.userIds);
    }
  }
}
