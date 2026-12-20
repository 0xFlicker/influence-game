import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import { parseGameVisibility } from "@influence/engine/game-visibility";
import { schema, type DrizzleDB } from "../db/index.js";

export function storedGameVisibility(config: string) {
  const value: unknown = JSON.parse(config);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid game configuration");
  return parseGameVisibility("visibility" in value ? value.visibility : undefined);
}

/** Unsupported stored data stays inaccessible, including to ordinary operator viewing. */
export function isViewerGame(game: { id: string; gameKind: string; config: string; hiddenAt?: string | null } | undefined): boolean {
  if (!game || !isOrdinaryGameKind(game.gameKind) || (game.hiddenAt !== null && game.hiddenAt !== undefined)) return false;
  try { storedGameVisibility(game.config); return true; }
  catch (error) { console.error(`[game-visibility] Invalid configuration for ${game.id}:`, error instanceof Error ? error.message : error); return false; }
}

/** Apply before limits, counts and cursors, including for unlisted and Producer lists. */
export function ordinaryGameFilter() {
  return inArray(schema.games.gameKind, ["influence", "werewolf"]);
}

/** Operator/producer-authorized inspection surfaces (private traces, operator thinking). */
export function operatorInspectionGameFilter() {
  return inArray(schema.games.gameKind, ["influence", "werewolf", "puzzler"]);
}

export function isOperatorInspectionGameKind(gameKind: string): gameKind is "influence" | "werewolf" | "puzzler" {
  return gameKind === "influence" || gameKind === "werewolf" || gameKind === "puzzler";
}

export function publicGameFilter() {
  const { config, hiddenAt } = schema.games;
  return and(ordinaryGameFilter(), isNull(hiddenAt), sql`public.public_game_is_public(${config})`);
}

export async function viewerGameAvailable(db: DrizzleDB, id: string): Promise<boolean> {
  const [game] = await db.select({ id: schema.games.id, gameKind: schema.games.gameKind, config: schema.games.config, hiddenAt: schema.games.hiddenAt }).from(schema.games)
    .where(or(eq(schema.games.id, id), eq(schema.games.slug, id)));
  return isViewerGame(game);
}
