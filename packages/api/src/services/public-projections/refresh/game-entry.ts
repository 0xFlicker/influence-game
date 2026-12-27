import type { DrizzleDB } from "../../../db/index.js";
import { buildPublicGameEntryMetadata } from "../games/entry.js";
import { publishGameProjection } from "../games/id-index.js";
import {
  purgeCompletedGameViewProjections,
  purgePublicNonCompletedGameProjections,
} from "../games/purge.js";
import type { CompletedGameViewName } from "../games/views.js";
import { PROJECTION_KEYS } from "../keys.js";
import { withGameProjectionLock } from "../locks.js";
import { isValidProjectionSlug } from "../store/contract.js";
import type { GameTransition, RefreshContext, resolveGameContext } from "./context.js";
import type { WarmPlan } from "./warm.js";

type Coordinates = { gameId?: string | null; gameSlug?: string | null };

/** A rename or a late transition can leave cached views at both coordinates. */
async function purgeEntries(ctx: RefreshContext, first: Coordinates, second: Coordinates) {
  const targets = [first];
  if (
    (second.gameId && second.gameId !== first.gameId)
    || (second.gameSlug && second.gameSlug !== first.gameSlug)
  ) {
    targets.push(second);
  }
  for (const { gameId, gameSlug } of targets) {
    ctx.deletedKeys.push(...await purgeCompletedGameViewProjections(ctx.store, {
      gameId, gameSlug, includeEntry: true,
    }));
    ctx.deletedKeys.push(...await purgePublicNonCompletedGameProjections(ctx.store, { gameId, gameSlug }));
  }
}

/**
 * Purge or rebuild under the same game lock used by cache misses. A hide must
 * revoke direct reads before any aggregate rebuild. Warming runs after commit.
 */
export async function syncGameEntry(
  ctx: RefreshContext,
  transition: GameTransition,
  game: Awaited<ReturnType<typeof resolveGameContext>>,
  requestedViews: CompletedGameViewName[] | null,
): Promise<WarmPlan> {
  const { db, store, now, deletedKeys, updatedKeys } = ctx;
  const resolved = { gameId: game.id ?? transition.gameId, gameSlug: game.slug ?? transition.gameSlug };
  const lookupId = resolved.gameId ?? resolved.gameSlug;
  if (!lookupId) return { mode: "none" };

  const sync = async (tx: Pick<DrizzleDB, "select">): Promise<WarmPlan> => {
    if (transition.kind === "game_hidden") {
      await purgeEntries(ctx, transition, resolved);
      return { mode: "none" };
    }
    const entry = await buildPublicGameEntryMetadata(tx, lookupId, now);
    if (!entry || !isValidProjectionSlug(entry.snapshot.slug)
      || !(entry.isCompletedPublic || entry.isIdlePublicNonCompleted)) {
      await purgeEntries(ctx, resolved, transition);
      return { mode: "none" };
    }

    const { snapshot, gameRow } = entry;
    const target = { gameId: gameRow.id, gameSlug: snapshot.slug };
    const publication = {
      strictWrite: true,
      onWritten: (keys: readonly string[]) => updatedKeys.push(...keys),
    };
    if (entry.isCompletedPublic) {
      deletedKeys.push(...await purgeCompletedGameViewProjections(store, {
        ...target,
        views: requestedViews ?? undefined,
        includeEntry: false,
      }));
      await publishGameProjection(store, gameRow, PROJECTION_KEYS.completedGameEntry(snapshot.slug), snapshot, publication);
      deletedKeys.push(...await purgePublicNonCompletedGameProjections(store, {
        ...target,
        bestEffort: requestedViews !== null,
      }));
      if (requestedViews) return { mode: "targeted", gameId: gameRow.id, views: requestedViews };
      if (transition.kind === "game_completed" || transition.rewarmCompleted) {
        return { mode: "full", gameId: gameRow.id };
      }
      return { mode: "none" };
    }

    deletedKeys.push(...await purgeCompletedGameViewProjections(store, { ...target, includeEntry: true }));
    await publishGameProjection(store, gameRow, PROJECTION_KEYS.publicNonCompletedGameEntry(snapshot.slug), snapshot, publication);
    deletedKeys.push(...await purgePublicNonCompletedGameProjections(store, { ...target, viewsOnly: true }));
    return { mode: "idle", gameId: gameRow.id };
  };

  return resolved.gameId ? withGameProjectionLock(db, resolved.gameId, sync) : sync(db);
}
