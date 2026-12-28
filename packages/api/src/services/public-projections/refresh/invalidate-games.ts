import { eq, inArray } from "drizzle-orm";
import { schema } from "../../../db/index.js";
import { defaultCanonicalCollectionSpecs } from "../games/collections.js";
import {
  purgeCompletedGameViewProjections,
  purgePublicNonCompletedGameProjections,
} from "../games/purge.js";
import { affectsHomepage } from "../games/views.js";
import { PROJECTION_KEYS } from "../keys.js";
import { resolveGameProfileParticipants } from "../profiles/participants.js";
import { isValidProjectionSlug } from "../store/contract.js";
import { type InvalidationContext, type TransitionOf, resolveGameContext } from "./context.js";

export async function invalidateChangedGame(
  { db, store, keys }: InvalidationContext,
  transition: TransitionOf<"game_changed">,
): Promise<void> {
  const targetedViews = transition.views && transition.views.length > 0 ? transition.views : null;
  const includeEpisodeMetadata = Boolean(targetedViews?.includes("episode"));
  if (targetedViews) {
    await purgeCompletedGameViewProjections(store, {
      gameId: transition.gameId,
      gameSlug: transition.gameSlug,
      includeEntry: includeEpisodeMetadata,
      views: targetedViews,
      bestEffort: true,
    });
    if (
      includeEpisodeMetadata
      || targetedViews.includes("detail")
      || targetedViews.includes("werewolf-lobby")
    ) {
      await purgePublicNonCompletedGameProjections(store, {
        gameId: transition.gameId,
        gameSlug: transition.gameSlug,
        bestEffort: true,
      });
    }
    if (targetedViews.includes("media") || includeEpisodeMetadata) {
      keys.add(PROJECTION_KEYS.postgameTrailersIndex);
    }
    if (targetedViews.some(affectsHomepage)) {
      keys.add(PROJECTION_KEYS.homepageScenes);
    }
    if (includeEpisodeMetadata) {
      keys.add(PROJECTION_KEYS.gamesOverviewDefault);
      keys.add(PROJECTION_KEYS.gamesCatalog);
      keys.add(PROJECTION_KEYS.gamesRecentlyFinished);
    }
  } else {
    if (transition.rewarmCompleted) {
      await purgeCompletedGameViewProjections(store, {
        gameId: transition.gameId,
        gameSlug: transition.gameSlug,
        includeEntry: false,
        bestEffort: true,
      });
    }
    await purgePublicNonCompletedGameProjections(store, {
      gameId: transition.gameId,
      gameSlug: transition.gameSlug,
      bestEffort: true,
    });
    keys.add(PROJECTION_KEYS.gamesOverviewDefault);
    keys.add(PROJECTION_KEYS.gamesCatalog);
    keys.add(PROJECTION_KEYS.homepageScenes);
    for (const spec of defaultCanonicalCollectionSpecs([])) {
      keys.add(PROJECTION_KEYS.gamesCollection(spec.key));
    }
    if (transition.seasonId && isValidProjectionSlug(transition.seasonId)) {
      keys.add(PROJECTION_KEYS.gamesCollection(`season-influence-${transition.seasonId}`));
    }
  }
  try {
    const gameCtx = await resolveGameContext(
      db,
      transition.gameId,
      transition.gameSlug,
      transition.seasonId,
    );
    if (gameCtx.id || gameCtx.slug) {
      if (targetedViews) {
        await purgeCompletedGameViewProjections(store, {
          gameId: gameCtx.id,
          gameSlug: gameCtx.slug,
          includeEntry: includeEpisodeMetadata,
          views: targetedViews,
          bestEffort: true,
        });
        if (
          includeEpisodeMetadata
          || targetedViews.includes("detail")
          || targetedViews.includes("werewolf-lobby")
        ) {
          await purgePublicNonCompletedGameProjections(store, {
            gameId: gameCtx.id,
            gameSlug: gameCtx.slug,
            bestEffort: true,
          });
        }
      } else {
        if (transition.rewarmCompleted || gameCtx.status === "completed") {
          await purgeCompletedGameViewProjections(store, {
            gameId: gameCtx.id,
            gameSlug: gameCtx.slug,
            includeEntry: false,
            bestEffort: true,
          });
        }
        await purgePublicNonCompletedGameProjections(store, {
          gameId: gameCtx.id,
          gameSlug: gameCtx.slug,
          bestEffort: true,
        });
      }
    }
  } catch {
    // Best-effort lookup; still delete all statically known keys below.
  }
}

export async function invalidateFinalGame(
  { db, store, keys, addPlayerPublicId }: InvalidationContext,
  transition: TransitionOf<"game_hidden" | "game_completed">,
): Promise<void> {
  await purgeCompletedGameViewProjections(store, {
    gameId: transition.gameId,
    gameSlug: transition.gameSlug,
    includeEntry: true,
    bestEffort: true,
  });
  await purgePublicNonCompletedGameProjections(store, {
    gameId: transition.gameId,
    gameSlug: transition.gameSlug,
    bestEffort: true,
  });
  keys.add(PROJECTION_KEYS.gamesOverviewDefault);
  keys.add(PROJECTION_KEYS.gamesCatalog);
  keys.add(PROJECTION_KEYS.gamesRecentlyFinished);
  keys.add(PROJECTION_KEYS.homepageScenes);
  keys.add(PROJECTION_KEYS.postgameTrailersIndex);
  keys.add(PROJECTION_KEYS.seasonsDefaultBundle);
  if (transition.kind === "game_hidden") {
    // Every season bundle embeds the global publicQueue.todayGame, so hiding
    // any game invalidates seasons/index.json (expanding all cached season
    // bundles under the "season-bundle" lock) even when the owning season resolves.
    keys.add(PROJECTION_KEYS.seasonsIndex);
  }
  keys.add(PROJECTION_KEYS.leaderboardGlobal);
  for (const spec of defaultCanonicalCollectionSpecs([])) {
    keys.add(PROJECTION_KEYS.gamesCollection(spec.key));
  }
  if (transition.seasonId && isValidProjectionSlug(transition.seasonId)) {
    keys.add(PROJECTION_KEYS.gamesCollection(`season-influence-${transition.seasonId}`));
  }
  try {
    const gameCtx = await resolveGameContext(
      db,
      transition.gameId,
      transition.gameSlug,
      transition.seasonId,
    );
    if (gameCtx.id || gameCtx.slug) {
      await purgeCompletedGameViewProjections(store, {
        gameId: gameCtx.id,
        gameSlug: gameCtx.slug,
        includeEntry: true,
        bestEffort: true,
      });
      await purgePublicNonCompletedGameProjections(store, {
        gameId: gameCtx.id,
        gameSlug: gameCtx.slug,
        bestEffort: true,
      });
    }
    if (gameCtx.seasonId) {
      if (isValidProjectionSlug(gameCtx.seasonId)) {
        keys.add(PROJECTION_KEYS.gamesCollection(`season-influence-${gameCtx.seasonId}`));
      }
      try {
        const [season] = await db
          .select({ slug: schema.seasons.slug })
          .from(schema.seasons)
          .where(eq(schema.seasons.id, gameCtx.seasonId))
          .limit(1);
        if (season?.slug && isValidProjectionSlug(season.slug)) {
          keys.add(PROJECTION_KEYS.seasonBundleBySlug(season.slug));
          keys.add(PROJECTION_KEYS.seasonReceiptTotalsBySlug(season.slug));
        } else {
          // Season slug could not be resolved from DB; invalidate seasonsIndex
          // under lock so cached-index expansion purges affected bundles too.
          keys.add(PROJECTION_KEYS.seasonsIndex);
        }
      } catch {
        // Persistent schema.seasons failure: invalidate seasonsIndex under the
        // "season-bundle" lock so cached-index expansion removes all season
        // bundles and hidden games cannot remain readable via season routes.
        keys.add(PROJECTION_KEYS.seasonsIndex);
      }
    }
    if (gameCtx.id) {
      const participants = await resolveGameProfileParticipants(db, gameCtx.id);
      for (const agentId of participants.agentIds) {
        keys.add(PROJECTION_KEYS.agentProfileById(agentId));
      }
      if (participants.userIds.length > 0) {
        const users = await db
          .select({ publicId: schema.users.publicId })
          .from(schema.users)
          .where(inArray(schema.users.id, participants.userIds));
        for (const user of users) addPlayerPublicId(user.publicId);
      }
    }
  } catch {
    // Context lookup failed so we cannot tell whether the hidden/completed game
    // belonged to a season; invalidate seasonsIndex under lock as a safe bound.
    keys.add(PROJECTION_KEYS.seasonsIndex);
  }
}
