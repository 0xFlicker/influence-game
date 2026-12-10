import { eq, or } from "drizzle-orm";
import {
  buildCompletedGameResults,
  buildCompletedGameResultsRound,
  buildCompletedGameResultsSummary,
  resolveGameKernel,
  retrospectiveProgress, Phase,
  type CanonicalGameEvent,
  type CanonicalReplayWithRounds,
  type RetrospectiveProgress,
  type CompletedGameResultsRead,
  type CompletedGameResultsRound,
  type CompletedGameResultsSummaryRead,
  type GameKernel,
  type GameKernelContradictionDiagnostic,
  type GameKernelSource,
} from "@influence/engine";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import type { GameStatus } from "../db/schema.js";
import { getPersistedGameEvents, type PersistedGameEventsRead } from "./game-event-read-model.js";
import { readHouseGameTitles } from "./house-game-access.js";
import { replayPersistedGameProjection } from "./game-projection-read-model.js";

type CompletedResultsDB = Pick<DrizzleDB, "select">;

export type CompletedGameResultsReadStatus =
  | "not_found"
  | "not_completed"
  | "unavailable";

export interface CompletedGameResultsGameHeader {
  id: string;
  slug: string;
  title?: string;
  status: GameStatus;
  completedAt?: string;
  gameKernel: GameKernel;
  gameKernelSource: GameKernelSource;
  gameKernelDiagnostics: GameKernelContradictionDiagnostic[];
}

export type CompletedGameResultsServiceResult =
  | {
      ok: true;
      schemaVersion: 3;
      game: {
        id: string;
        slug: string;
        title?: string;
        status: GameStatus;
        completedAt?: string;
        gameKernel: GameKernel;
        gameKernelSource: GameKernelSource;
        gameKernelDiagnostics: GameKernelContradictionDiagnostic[];
      };
      results: CompletedGameResultsRead;
      retrospective: RetrospectiveProgress;
    }
  | {
      ok: false;
      status: CompletedGameResultsReadStatus;
      error: string;
    };

export type CompletedGameResultsSummaryServiceResult =
  | {
      ok: true;
      schemaVersion: 3;
      game: CompletedGameResultsGameHeader;
      results: CompletedGameResultsSummaryRead;
      retrospective: RetrospectiveProgress;
    }
  | {
      ok: false;
      status: CompletedGameResultsReadStatus;
      error: string;
    };

export type CompletedGameResultsRoundServiceResult =
  | {
      ok: true;
      schemaVersion: 3;
      game: CompletedGameResultsGameHeader;
      round: CompletedGameResultsRound | null;
      retrospective: RetrospectiveProgress;
    }
  | {
      ok: false;
      status: CompletedGameResultsReadStatus;
      error: string;
    };

export type CompletedGameRow = Pick<typeof schema.games.$inferSelect, "id" | "slug" | "status" | "endedAt" | "gameKernel">;

interface ValidatedInfluenceResultsState {
  gameHeader: CompletedGameResultsGameHeader;
  events: CanonicalGameEvent[];
  eventLogStatus: string;
  projectionStatus: string;
  roundReplay: CanonicalReplayWithRounds;
  retrospective: RetrospectiveProgress;
}

async function loadValidatedInfluenceResultsState(
  db: CompletedResultsDB,
  idOrSlug: string,
  options: {
    collectRoundSnapshots: boolean;
    preloadedGame?: CompletedGameRow;
    preloadedEvents?: PersistedGameEventsRead;
  },
): Promise<{ ok: true; state: ValidatedInfluenceResultsState } | { ok: false; status: CompletedGameResultsReadStatus; error: string }> {
  const game = options.preloadedGame ?? await loadGame(db, idOrSlug);
  if (!game) {
    return { ok: false, status: "not_found", error: "Game not found" };
  }
  const [persistedEvents, title] = await Promise.all([
    options.preloadedEvents !== undefined
      ? Promise.resolve(options.preloadedEvents)
      : getPersistedGameEvents(db, game.id),
    readHouseGameTitles(db, [game.id]).then((titles) => titles.get(game.id)),
  ]);
  const replayed = replayPersistedGameProjection(persistedEvents, {
    collectRoundSnapshots: options.collectRoundSnapshots,
  });
  if (persistedEvents.status === "invalid" || replayed.status === "failed") {
    return { ok: false, status: "unavailable", error: "Canonical results failed validation." };
  }
  const canonical = replayed.projection;
  if (!canonical?.retrospectiveOutcomeSource) {
    return {
      ok: false,
      status: game.status === "completed" ? "unavailable" : "not_completed",
      error: "Results are available after the canonical outcome is recorded.",
    };
  }
  const events = persistedEvents.events.map((event) => event.envelope);
  const enteredRetrospective = Boolean(canonical.retrospective) || events.some(event => event.phase === Phase.RETROSPECTIVE);
  const retrospective = retrospectiveProgress(
    canonical.retrospectiveOutcomeSource,
    canonical.retrospective,
    canonical.playerOrder.length,
    game.status === "completed" && !enteredRetrospective,
  );
  if (game.status === "completed" && enteredRetrospective && (retrospective.status !== "completed" || canonical.phase !== Phase.END)) {
    return { ok: false, status: "unavailable", error: "Completed execution has no retrospective completion proof." };
  }
  const kernel = resolveGameKernel({ stored: game.gameKernel, events });
  const gameHeader: CompletedGameResultsGameHeader = {
    id: game.id,
    slug: game.slug,
    ...(title ? { title } : {}),
    status: game.status,
    ...(game.endedAt && { completedAt: game.endedAt }),
    gameKernel: kernel.kernel,
    gameKernelSource: kernel.source,
    gameKernelDiagnostics: kernel.diagnostics,
  };

  return {
    ok: true,
    state: {
      gameHeader,
      events,
      eventLogStatus: persistedEvents.status,
      projectionStatus: replayed.status,
      roundReplay: replayed.roundReplay ?? {
        projection: canonical,
        monotonicRounds: false,
        roundNumbers: [],
        roundEvents: new Map(),
        roundSnapshots: new Map(),
      },
      retrospective,
    },
  };
}

export async function getCompletedGameResults(
  db: CompletedResultsDB,
  idOrSlug: string,
  preloadedGame?: CompletedGameRow,
): Promise<CompletedGameResultsServiceResult> {
  const loaded = await loadValidatedInfluenceResultsState(db, idOrSlug, {
    collectRoundSnapshots: true,
    preloadedGame,
  });
  if (!loaded.ok) return loaded;

  const { gameHeader, events, eventLogStatus, projectionStatus, roundReplay, retrospective } = loaded.state;
  const results = buildCompletedGameResults({
    events,
    eventLogStatus,
    projectionStatus,
    gameKernel: gameHeader.gameKernel,
    validatedReplay: roundReplay,
  });

  if (results.availability.status === "unavailable") {
    return {
      ok: false,
      status: "unavailable",
      error: "Completed results are not available for this game.",
    };
  }

  return {
    ok: true,
    schemaVersion: 3,
    game: gameHeader,
    results,
    retrospective,
  };
}

export async function getCompletedGameResultsSummary(
  db: CompletedResultsDB,
  idOrSlug: string,
  preloadedGame?: CompletedGameRow,
  preloadedEvents?: PersistedGameEventsRead,
): Promise<CompletedGameResultsSummaryServiceResult> {
  const loaded = await loadValidatedInfluenceResultsState(db, idOrSlug, {
    collectRoundSnapshots: true,
    preloadedGame,
    preloadedEvents,
  });
  if (!loaded.ok) return loaded;

  const { gameHeader, events, eventLogStatus, projectionStatus, roundReplay, retrospective } = loaded.state;
  const results = buildCompletedGameResultsSummary({
    events,
    eventLogStatus,
    projectionStatus,
    gameKernel: gameHeader.gameKernel,
    validatedReplay: roundReplay,
  });

  if (results.availability.status === "unavailable") {
    return {
      ok: false,
      status: "unavailable",
      error: "Completed results are not available for this game.",
    };
  }

  return {
    ok: true,
    schemaVersion: 3,
    game: gameHeader,
    results,
    retrospective,
  };
}

export async function getCompletedGameResultsRound(
  db: CompletedResultsDB,
  idOrSlug: string,
  round: number,
  preloadedGame?: CompletedGameRow,
): Promise<CompletedGameResultsRoundServiceResult> {
  const loaded = await loadValidatedInfluenceResultsState(db, idOrSlug, {
    collectRoundSnapshots: true,
    preloadedGame,
  });
  if (!loaded.ok) return loaded;

  const { gameHeader, events, eventLogStatus, projectionStatus, roundReplay, retrospective } = loaded.state;
  const roundRead = buildCompletedGameResultsRound({
    events,
    round,
    eventLogStatus,
    projectionStatus,
    gameKernel: gameHeader.gameKernel,
    validatedReplay: roundReplay,
  });

  if (roundRead.availability.status === "unavailable") {
    return {
      ok: false,
      status: "unavailable",
      error: "Completed results are not available for this game.",
    };
  }

  return {
    ok: true,
    schemaVersion: 3,
    game: gameHeader,
    round: roundRead.round,
    retrospective,
  };
}

export async function hasCompletedGameResults(
  db: CompletedResultsDB,
  idOrSlug: string,
  preloadedGame?: CompletedGameRow,
): Promise<boolean> {
  const loaded = await loadValidatedInfluenceResultsState(db, idOrSlug, {
    collectRoundSnapshots: false,
    preloadedGame,
  });
  return loaded.ok;
}

async function loadGame(db: CompletedResultsDB, idOrSlug: string): Promise<CompletedGameRow | null> {
  return (await db
    .select({
      id: schema.games.id,
      slug: schema.games.slug,
      status: schema.games.status,
      endedAt: schema.games.endedAt,
      gameKernel: schema.games.gameKernel,
    })
    .from(schema.games)
    .where(or(eq(schema.games.id, idOrSlug), eq(schema.games.slug, idOrSlug)))
    .limit(1))[0] ?? null;
}
