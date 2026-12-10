import { and, eq, isNull, or } from "drizzle-orm";
import type { WerewolfAudience } from "@influence/engine/werewolf/observation";
import {
  projectWerewolfDecisions,
  type WerewolfDecisionEntry,
  type WerewolfDecisions,
} from "@influence/engine/werewolf/decisions";
import { schema, type DrizzleDB } from "../db/index.js";
import { isCompletedGameAudioSettled } from "./audio-frontier.js";
import { isViewerGame } from "./game-visibility.js";
import { readWerewolfEvents, WerewolfGameError } from "./werewolf-games.js";
import { readWerewolfThinking } from "./werewolf-thinking.js";

export async function readWerewolfDecisions(db: DrizzleDB, id: string, audience: string, cursor: number, actorId: string): Promise<WerewolfDecisions> {
  if (audience !== "mystery" && audience !== "omniscient") throw new WerewolfGameError("Choose mystery or omniscient", 400);
  if (!Number.isSafeInteger(cursor) || cursor < 1 || !actorId.trim()) throw new WerewolfGameError("Choose a player and replay position", 400);
  const [game] = await db.select().from(schema.games).where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game)) throw new WerewolfGameError("Game not found", 404);
  const events = await readWerewolfEvents(db, game.id);
  if (!events.find(event => event.type === "werewolf.started")?.payload.players.some(player => player.id === actorId)) throw new WerewolfGameError("Player not found", 404);
  const result = projectWerewolfDecisions(events, audience, cursor, actorId);
  // Never read private evidence for Mystery, including at the ending.
  if (audience === "omniscient" && result.entries.length) {
    const thinking = await readWerewolfThinking(db, game.id, audience, result.cursor, {
      actorId,
      preloadedGame: game,
      preloadedEvents: events,
    });
    const byKey = new Map<string, string>();
    for (const item of thinking.entries) {
      const key = `${item.cursor}:${item.action}`;
      if (!byKey.has(key)) byKey.set(key, item.thinking);
    }
    for (const entry of result.entries) {
      const recorded = byKey.get(`${entry.cursor}:${entry.action}`);
      if (recorded !== undefined) entry.thinking = recorded;
    }
  }
  return result;
}

export interface CompletedWerewolfDecisionsProjection {
  latestCursor: number;
  byActor: Record<string, WerewolfDecisionEntry[]>;
}

export function sliceCompletedWerewolfDecisions(
  projection: CompletedWerewolfDecisionsProjection,
  cursor: number,
  actorId: string,
): WerewolfDecisions {
  if (!Object.hasOwn(projection.byActor, actorId)) {
    throw new WerewolfGameError("Player not found", 404);
  }
  const effectiveCursor = Math.min(cursor, projection.latestCursor);
  return {
    cursor: effectiveCursor,
    entries: projection.byActor[actorId]!.filter((entry) => entry.cursor <= effectiveCursor),
  };
}

/**
 * Builds the full per-audience completed public Werewolf decisions projection.
 * Mystery projections never read or touch private thinking evidence.
 */
export async function buildCompletedWerewolfDecisionsProjection(
  db: Pick<DrizzleDB, "select">,
  id: string,
  audience: WerewolfAudience,
): Promise<{ payload: CompletedWerewolfDecisionsProjection | null; shouldCache: boolean }> {
  const [game] = await db
    .select()
    .from(schema.games)
    .where(and(eq(schema.games.gameKind, "werewolf"), isNull(schema.games.hiddenAt), or(eq(schema.games.id, id), eq(schema.games.slug, id))));
  if (!game || !isViewerGame(game) || game.status !== "completed" || !game.startedAt) {
    return { payload: null, shouldCache: false };
  }
  if (!(await isCompletedGameAudioSettled(db, game))) {
    return { payload: null, shouldCache: false };
  }
  const events = await readWerewolfEvents(db, game.id);
  const openingPlayers = events.find((event) => event.type === "werewolf.started")?.payload.players ?? [];
  if (openingPlayers.length === 0) {
    return { payload: null, shouldCache: false };
  }

  // Never read private evidence for Mystery, including at the ending.
  const thinkingByActorKey = new Map<string, string>();
  if (audience === "omniscient") {
    const thinking = await readWerewolfThinking(db, game.id, "omniscient", undefined, {
      preloadedGame: game,
      preloadedEvents: events,
    });
    for (const item of thinking.entries) {
      const key = `${item.actorId}:${item.cursor}:${item.action}`;
      if (!thinkingByActorKey.has(key)) thinkingByActorKey.set(key, item.thinking);
    }
  }

  let latestCursor = 0;
  const byActor: Record<string, WerewolfDecisionEntry[]> = {};
  for (const player of openingPlayers) {
    const result = projectWerewolfDecisions(events, audience, Number.MAX_SAFE_INTEGER, player.id);
    if (result.cursor > latestCursor) latestCursor = result.cursor;
    if (audience === "omniscient") {
      for (const entry of result.entries) {
        const recorded = thinkingByActorKey.get(`${player.id}:${entry.cursor}:${entry.action}`);
        if (recorded !== undefined) entry.thinking = recorded;
      }
    }
    byActor[player.id] = result.entries;
  }

  return {
    payload: { latestCursor, byActor },
    shouldCache: true,
  };
}
