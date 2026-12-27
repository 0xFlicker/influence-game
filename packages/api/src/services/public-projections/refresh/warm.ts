import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { eq } from "drizzle-orm";
import { schema } from "../../../db/index.js";
import { readEpisodeCast } from "../../episode-presentation.js";
import { isViewerGame, storedGameVisibility } from "../../game-visibility.js";
import { isCacheableIdlePublicNonCompletedGame } from "../games/idle.js";
import type { CompletedGameViewName } from "../games/views.js";
import { PROJECTION_KEYS } from "../keys.js";
import { isValidProjectionSlug } from "../store/contract.js";
import type { RefreshContext, TransitionOf } from "./context.js";

export type WarmPlan =
  | { mode: "none" }
  | { mode: "idle"; gameId: string }
  | { mode: "full"; gameId: string }
  | { mode: "targeted"; gameId: string; views: CompletedGameViewName[] };

/** Recheck the row after the entry lock is released. A queued warm may be obsolete. */
export async function warmGame(ctx: RefreshContext, plan: WarmPlan): Promise<void> {
  if (plan.mode === "none") return;
  const { db, store, updatedKeys } = ctx;
  const [game] = await db.select().from(schema.games).where(eq(schema.games.id, plan.gameId)).limit(1);
  if (!game || !isViewerGame(game)) return;
  const warmer = await import("../../completed-game-projection-warmer.js");

  if (plan.mode === "idle") {
    if (!isCacheableIdlePublicNonCompletedGame(game)) return;
    const warmed = await warmer.warmIdlePublicNonCompletedGameProjections(db, game, {
      store,
      skipEntryWrite: true,
      skipCardPortraits: true,
      bestEffort: true,
    });
    if (warmed.viewWritten && isValidProjectionSlug(game.slug)) {
      updatedKeys.push(PROJECTION_KEYS.publicNonCompletedGameView(
        game.slug, game.gameKind === "werewolf" ? "werewolf-lobby" : "detail",
      ));
    }
    return;
  }

  if (game.status !== "completed" || game.hiddenAt || storedGameVisibility(game.config) !== "public") return;
  if (plan.mode === "full") {
    await warmer.warmCompletedGameProjections(db, game, { store, skipEntryWrite: true, bestEffort: true });
  } else if (plan.views.length > 0) {
    const warmed = await warmer.warmTargetedCompletedGameViews(db, game, plan.views, { store, bestEffort: true });
    updatedKeys.push(...warmed);
  }
}

export async function warmPortraits(
  ctx: RefreshContext,
  transition: TransitionOf<"game_card_portraits_warm">,
): Promise<void> {
  const { db, store, updatedKeys } = ctx;
  if (!transition.gameId) return;
  const [fullGame] = await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      seasonId: schema.games.seasonId,
      gameKind: schema.games.gameKind,
      status: schema.games.status,
      hiddenAt: schema.games.hiddenAt,
      config: schema.games.config,
    })
    .from(schema.games)
    .where(eq(schema.games.id, transition.gameId))
    .limit(1);
  if (!fullGame || !isViewerGame(fullGame) || !isOrdinaryGameKind(fullGame.gameKind)) {
    return;
  }
  const isCompletedPublic =
    fullGame.status === "completed"
    && !fullGame.hiddenAt
    && storedGameVisibility(fullGame.config) === "public";
  const isIdlePublic = isCacheableIdlePublicNonCompletedGame(fullGame);
  if (!isCompletedPublic && !isIdlePublic) {
    return;
  }
  const openingCast = (await readEpisodeCast(db, [fullGame])).get(fullGame.id) ?? [];
  if (openingCast.length === 0) {
    return;
  }
  const { warmOpeningCastCardPortraits } = await import("../../game-card-portraits.js");
  const warmed = await warmOpeningCastCardPortraits(db, fullGame, openingCast, {
    store,
    budgetMs: 45_000,
    perSlotTimeoutMs: 10_000,
    throwOnIncomplete: true,
  });
  if (warmed && isValidProjectionSlug(fullGame.slug)) {
    updatedKeys.push(
      isCompletedPublic
        ? PROJECTION_KEYS.completedGameView(fullGame.slug, "card-portraits")
        : PROJECTION_KEYS.publicNonCompletedGameCardPortraits(fullGame.slug),
    );
  }
}
