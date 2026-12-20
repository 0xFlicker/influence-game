import { readEpisodePresentations, type EpisodePresentation } from "./episode-presentation.js";
import { asc, eq, or } from "drizzle-orm";
import {
  replayWerewolfForResults,
  type WerewolfResultsProjectionMode,
} from "@influence/engine/werewolf/results";
import type { WerewolfResultPlayer, WerewolfResults } from "@influence/engine/werewolf/results-contract";
import { werewolfExecutionFinished } from "@influence/engine/werewolf";
import { retrospectiveProgress } from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import {
  getCompletedGameResults,
  getCompletedGameResultsRound,
  getCompletedGameResultsSummary,
  hasCompletedGameResults,
} from "./completed-game-results.js";
import type { PersistedGameEventsRead } from "./game-event-read-model.js";
import { isViewerGame } from "./game-visibility.js";

type ResultsTx = Pick<DrizzleDB, "select" | "selectDistinctOn">;

export interface PreloadedHouseResultsInputs {
  game?: typeof schema.games.$inferSelect;
  influenceEvents?: PersistedGameEventsRead;
  werewolfEventRows?: Array<typeof schema.werewolfEvents.$inferSelect>;
}

async function loadWerewolfValidated(
  tx: ResultsTx,
  game: typeof schema.games.$inferSelect,
  mode: WerewolfResultsProjectionMode,
  preloadedRows?: Array<typeof schema.werewolfEvents.$inferSelect>,
) {
  const rows = preloadedRows ?? await tx.select().from(schema.werewolfEvents).where(eq(schema.werewolfEvents.gameId, game.id)).orderBy(asc(schema.werewolfEvents.sequence));
  try {
    const events = new Array<typeof rows[number]["event"]>(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.event.gameId !== game.id || row.sequence !== row.event.sequence) {
        throw new Error("Stored Werewolf event identity mismatch");
      }
      events[i] = row.event;
    }
    const projected = events.length ? replayWerewolfForResults(events, mode) : null;
    const state = projected?.state ?? null;
    if (!state?.outcome) {
      return {
        ok: false as const,
        status: game.status === "completed" ? "unavailable" as const : "not_completed" as const,
        gameStatus: game.status,
        error: "Results are available after the canonical outcome is recorded.",
      };
    }
    if (game.status === "completed" && !werewolfExecutionFinished(state)) {
      throw new Error("Completed execution has no retrospective completion proof");
    }
    if (!projected?.source) {
      throw new Error("Werewolf history has no completed outcome");
    }
    return { ok: true as const, state, projected };
  } catch (error) {
    console.error(`[werewolf-results] Invalid completed history for ${game.id}:`, error);
    return {
      ok: false as const,
      status: "unavailable" as const,
      error: "Results are unavailable for this game. Try again later.",
    };
  }
}

function withWerewolfAvatarUrls(gameId: string, cursor: number, players: WerewolfResultPlayer[]) {
  const encodedGameId = encodeURIComponent(gameId);
  return players.map((player) => ({
    ...player,
    avatarUrl: `/api/werewolf/${encodedGameId}/characters/${encodeURIComponent(player.id)}?audience=omniscient&cursor=${cursor}`,
  }));
}

export interface HouseGameResultsAccessOptions {
  /** Allow active producers to inspect hidden ordinary games. Non-producers must never pass true. */
  includeHidden?: boolean;
}

/** Shared read boundary; game-specific projections own outcome semantics. */
export async function readHouseGameResults(
  db: DrizzleDB,
  idOrSlug: string,
  options?: HouseGameResultsAccessOptions,
) {
  return db.transaction(
    (tx) => readHouseGameResultsInTransaction(tx, idOrSlug, undefined, options),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/** Reuse a caller-owned snapshot when composing several House reads. */
export async function readHouseGameResultsInTransaction(
  tx: ResultsTx,
  idOrSlug: string,
  episode?: EpisodePresentation,
  options?: HouseGameResultsAccessOptions,
) {
  const [game] = await tx.select().from(schema.games).where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug))).limit(1);
  const includeHidden = options?.includeHidden === true;
  if (!game || !isViewerGame(includeHidden ? { ...game, hiddenAt: null } : game)) {
    return { ok: false as const, status: "not_found" as const, error: "Game not found" };
  }
  if (game.gameKind === "influence") {
    const result = await getCompletedGameResults(tx, game.id, game);
    return result.ok ? { ...result, gameKind: "influence" as const } : result;
  }
  if (game.gameKind !== "werewolf") return { ok: false as const, status: "unavailable" as const, error: "Unsupported game kind" };
  const loaded = await loadWerewolfValidated(tx, game, { kind: "full" });
  if (!loaded.ok) return loaded;
  const { state, projected } = loaded;
  const source = projected.source!;
  const outcome = structuredClone(state.outcome!);
  const results: WerewolfResults = {
    rulesVersion: state.config.rulesVersion,
    day: state.day,
    maxDays: state.config.maxDays,
    outcome,
    source,
    players: projected.players,
    recap: projected.recap,
  };
  const players = withWerewolfAvatarUrls(game.id, source.cursor, results.players);
  return {
    ok: true as const,
    gameKind: "werewolf" as const,
    schemaVersion: 2 as const,
    game: {
      id: game.id,
      slug: game.slug,
      status: game.status,
      completedAt: game.endedAt,
      episode: episode ?? (await readEpisodePresentations(tx, [game])).get(game.id)!,
    },
    results: { ...results, players },
    retrospective: retrospectiveProgress(state.retrospectiveOutcomeSource, state.retrospective, state.players.length, werewolfExecutionFinished(state)),
  };
}

/** Compact summary reader reusing a single validated projection without building per-round details or vote patterns. */
export async function readHouseGameResultsSummary(db: DrizzleDB, idOrSlug: string) {
  return db.transaction(tx => readHouseGameResultsSummaryInTransaction(tx, idOrSlug), { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function readHouseGameResultsSummaryInTransaction(
  tx: ResultsTx,
  idOrSlug: string,
  episode?: EpisodePresentation,
  preloaded?: PreloadedHouseResultsInputs,
) {
  const game = preloaded?.game ?? (await tx.select().from(schema.games).where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug))).limit(1))[0];
  if (!game || !isViewerGame(game)) return { ok: false as const, status: "not_found" as const, error: "Game not found" };
  if (game.gameKind === "influence") {
    const result = await getCompletedGameResultsSummary(tx, game.id, game, preloaded?.influenceEvents);
    return result.ok ? { ...result, gameKind: "influence" as const } : result;
  }
  if (game.gameKind !== "werewolf") return { ok: false as const, status: "unavailable" as const, error: "Unsupported game kind" };
  const loaded = await loadWerewolfValidated(tx, game, { kind: "summary" }, preloaded?.werewolfEventRows);
  if (!loaded.ok) return loaded;
  const { state, projected } = loaded;
  const source = projected.source!;
  const outcome = structuredClone(state.outcome!);
  const players = withWerewolfAvatarUrls(game.id, source.cursor, projected.players);
  return {
    ok: true as const,
    gameKind: "werewolf" as const,
    schemaVersion: 2 as const,
    game: {
      id: game.id,
      slug: game.slug,
      status: game.status,
      completedAt: game.endedAt,
      episode: episode ?? (await readEpisodePresentations(tx, [game])).get(game.id)!,
    },
    results: {
      rulesVersion: state.config.rulesVersion,
      day: state.day,
      maxDays: state.config.maxDays,
      outcome,
      source,
      players,
      rounds: projected.rounds,
    },
    retrospective: retrospectiveProgress(state.retrospectiveOutcomeSource, state.retrospective, state.players.length, werewolfExecutionFinished(state)),
  };
}

/** Selected-round (Influence) or selected-day (Werewolf) detail reader reusing one validated projection. */
export async function readHouseGameResultsRound(db: DrizzleDB, idOrSlug: string, round: number) {
  return db.transaction(tx => readHouseGameResultsRoundInTransaction(tx, idOrSlug, round), { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function readHouseGameResultsRoundInTransaction(tx: ResultsTx, idOrSlug: string, round: number, episode?: EpisodePresentation) {
  const [game] = await tx.select().from(schema.games).where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug))).limit(1);
  if (!game || !isViewerGame(game)) return { ok: false as const, status: "not_found" as const, error: "Game not found" };
  if (game.gameKind === "influence") {
    const result = await getCompletedGameResultsRound(tx, game.id, round, game);
    return result.ok ? { ...result, gameKind: "influence" as const } : result;
  }
  if (game.gameKind !== "werewolf") return { ok: false as const, status: "unavailable" as const, error: "Unsupported game kind" };
  const loaded = await loadWerewolfValidated(tx, game, { kind: "day", day: round });
  if (!loaded.ok) return loaded;
  const { state, projected } = loaded;
  return {
    ok: true as const,
    gameKind: "werewolf" as const,
    schemaVersion: 2 as const,
    game: {
      id: game.id,
      slug: game.slug,
      status: game.status,
      completedAt: game.endedAt,
      episode: episode ?? (await readEpisodePresentations(tx, [game])).get(game.id)!,
    },
    entries: projected.recap,
    retrospective: retrospectiveProgress(state.retrospectiveOutcomeSource, state.retrospective, state.players.length, werewolfExecutionFinished(state)),
  };
}

/** Lightweight availability check validating canonical outcome and completion proof without constructing detail payloads. */
export async function hasHouseGameResults(db: DrizzleDB, idOrSlug: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [game] = await tx.select().from(schema.games).where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug))).limit(1);
    if (!game || !isViewerGame(game)) return false;
    if (game.gameKind === "influence") return hasCompletedGameResults(tx, game.id, game);
    if (game.gameKind !== "werewolf") return false;
    return (await loadWerewolfValidated(tx, game, { kind: "availability" })).ok;
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
