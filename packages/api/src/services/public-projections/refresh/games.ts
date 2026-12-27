import { eq } from "drizzle-orm";
import { schema } from "../../../db/index.js";
import { isViewerGame, storedGameVisibility } from "../../game-visibility.js";
import { listPublicSeasons } from "../../season-read-model.js";
import { refreshPublicGamesCatalogSnapshot } from "../games/catalog.js";
import { refreshPublicGamesCollectionSnapshots } from "../games/collections.js";
import { affectsHomepage } from "../games/views.js";
import { resolveGameProfileParticipants } from "../profiles/participants.js";
import {
  type RefreshContext,
  type TransitionOf,
  type GameTransition,
  resolveGameContext,
} from "./context.js";
import { syncGameEntry } from "./game-entry.js";
import { refreshSeasonBundles } from "./seasons.js";
import {
  refreshGamesOverview,
  refreshRecentlyFinished,
  refreshHomepageScenes,
  refreshPostgameTrailers,
  refreshLeaderboard,
  refreshProfileSet,
} from "./snapshots.js";
import { warmGame } from "./warm.js";

export async function refreshLiveSummary(
  ctx: RefreshContext,
  transition: TransitionOf<"game_live_summary_changed">,
): Promise<void> {
  const { db, store, now, updatedKeys } = ctx;
  const [game] = await db
    .select({
      id: schema.games.id,
      gameKind: schema.games.gameKind,
      hiddenAt: schema.games.hiddenAt,
      config: schema.games.config,
    })
    .from(schema.games)
    .where(eq(schema.games.id, transition.gameId))
    .limit(1);
  if (!game || !isViewerGame(game) || storedGameVisibility(game.config) !== "public") {
    return;
  }
  const seasons = await listPublicSeasons(db);
  const [, collectionKeys, catalogKeys] = await Promise.all([
    refreshGamesOverview(ctx),
    refreshPublicGamesCollectionSnapshots(db, store, seasons, now),
    refreshPublicGamesCatalogSnapshot(db, store, now),
  ]);
  updatedKeys.push(...collectionKeys, ...catalogKeys);
}

export async function refreshGame(
  ctx: RefreshContext,
  transition: GameTransition,
): Promise<void> {
  const { db, store, now, updatedKeys } = ctx;
  const gameCtx = await resolveGameContext(
    db,
    transition.gameId,
    transition.gameSlug,
    transition.seasonId,
  );
  const requestedViews =
    transition.kind === "game_changed" && transition.views && transition.views.length > 0
      ? [...new Set(transition.views)]
      : null;
  const warmPlan = await syncGameEntry(ctx, transition, gameCtx, requestedViews);

  const seasons = await listPublicSeasons(db);

  const targetedHomepageView = !requestedViews || requestedViews.some(affectsHomepage);
  const shouldRefreshHomepageScenes =
    transition.kind === "game_completed"
    || transition.kind === "game_hidden"
    || !gameCtx.id
    || (gameCtx.status === "completed" && targetedHomepageView);

  const [, , , , collectionKeys, catalogKeys] = await Promise.all([
    refreshGamesOverview(ctx),
    refreshRecentlyFinished(ctx),
    shouldRefreshHomepageScenes ? refreshHomepageScenes(ctx) : Promise.resolve(),
    refreshPostgameTrailers(ctx),
    refreshPublicGamesCollectionSnapshots(db, store, seasons, now),
    refreshPublicGamesCatalogSnapshot(db, store, now),
  ]);
  updatedKeys.push(...collectionKeys, ...catalogKeys);

  await refreshSeasonBundles(ctx, (season) =>
    transition.kind === "game_hidden"
    || season.status === "active"
    || season.id === gameCtx.seasonId,
  );

  if (
    gameCtx.id
    && (
      transition.kind === "game_completed"
      || transition.kind === "game_hidden"
      || (gameCtx.status === "completed" && (!requestedViews || requestedViews.includes("episode")))
    )
  ) {
    const shouldRefreshLeaderboard = !requestedViews;
    const [participants] = await Promise.all([
      resolveGameProfileParticipants(db, gameCtx.id),
      shouldRefreshLeaderboard ? refreshLeaderboard(ctx) : Promise.resolve(),
    ]);
    await refreshProfileSet(ctx, participants.agentIds, participants.userIds);
  }

  await warmGame(ctx, warmPlan);
}
