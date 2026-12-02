import {
  applyCanonicalEvent,
  type CanonicalGameProjection,
  type CanonicalReplayWithRounds,
  createEmptyProjection,
  retrospectiveProgress, type RetrospectiveProgress,
  type RoundFactsProjectionContext,
  snapshotRoundFactsProjection,
} from "@influence/engine";
import type {
  PersistedEventDiagnostic,
  PersistedGameEventsRead,
} from "./game-event-read-model.js";

export type ProjectionReplayStatus = "empty" | "complete" | "incomplete" | "failed";

export interface ProjectionReplayDiagnostic {
  code: "projection_replay_failed";
  severity: "error";
  message: string;
  sequence?: number;
}

export interface DurablePlayerStatusSummary {
  totalCount: number;
  aliveCount: number;
  eliminatedCount: number;
  players: Array<{
    id: string;
    name: string;
    status: "alive" | "eliminated";
    shielded: boolean;
  }>;
  aliveIds: string[];
  eliminatedIds: string[];
  aliveNames: string[];
  eliminatedNames: string[];
}

export interface DurableVoteStateSummary {
  empowerVotes: Record<string, string>;
  exposeVotes: Record<string, string>;
  councilVotes: Record<string, string>;
  endgameEliminationVotes: Record<string, string>;
  juryVotes: Record<string, string>;
  empoweredId: string | null;
  empoweredName: string | null;
  councilCandidates: [string, string] | null;
  councilCandidateNames: [string, string] | null;
  candidateResolution: CanonicalGameProjection["candidateResolution"];
  powerAction: CanonicalGameProjection["powerAction"];
}

export interface DurableProjectionSummary {
  gameId: string;
  lastSequence: number;
  round: number;
  phase: CanonicalGameProjection["phase"];
  selectedFormatId: CanonicalGameProjection["selectedFormatId"];
  formatMenu: CanonicalGameProjection["formatMenu"];
  players: DurablePlayerStatusSummary;
  voteState: DurableVoteStateSummary;
  acceptedOutcomes: CanonicalGameProjection["acceptedOutcomes"];
  winner: {
    id: string;
    name: string;
    method: string;
  } | null;
  retrospective: RetrospectiveProgress;
}

export interface PersistedGameProjectionRead {
  status: ProjectionReplayStatus;
  summary: DurableProjectionSummary | null;
  replayedEventCount: number;
  diagnostics: Array<PersistedEventDiagnostic | ProjectionReplayDiagnostic>;
}

function nameFor(projection: CanonicalGameProjection, playerId: string | null): string | null {
  if (!playerId) return null;
  return projection.players[playerId]?.name ?? playerId;
}

function summarizePlayers(projection: CanonicalGameProjection): DurablePlayerStatusSummary {
  const players = projection.playerOrder
    .map((playerId) => projection.players[playerId])
    .filter((player): player is NonNullable<typeof player> => player !== undefined);
  const alive = players.filter((player) => player.status !== "eliminated");
  const eliminated = players.filter((player) => player.status === "eliminated");

  return {
    totalCount: players.length,
    aliveCount: alive.length,
    eliminatedCount: eliminated.length,
    players: players.map((player) => ({
      id: player.id,
      name: player.name,
      status: player.status === "eliminated" ? "eliminated" : "alive",
      shielded: player.shielded,
    })),
    aliveIds: alive.map((player) => player.id),
    eliminatedIds: eliminated.map((player) => player.id),
    aliveNames: alive.map((player) => player.name),
    eliminatedNames: eliminated.map((player) => player.name),
  };
}

export function summarizeCanonicalProjection(
  projection: CanonicalGameProjection,
): DurableProjectionSummary {
  const councilCandidates = projection.councilCandidates
    ? [projection.councilCandidates[0], projection.councilCandidates[1]] satisfies [string, string]
    : null;
  const councilCandidateNames = councilCandidates
    ? [
        nameFor(projection, councilCandidates[0]) ?? councilCandidates[0],
        nameFor(projection, councilCandidates[1]) ?? councilCandidates[1],
      ] satisfies [string, string]
    : null;
  const winnerId = projection.acceptedOutcomes.juryWinner?.winnerId ?? null;

  return {
    gameId: projection.gameId,
    lastSequence: projection.lastSequence,
    round: projection.round,
    phase: projection.phase,
    selectedFormatId: projection.selectedFormatId,
    formatMenu: projection.formatMenu
      ? {
          empoweredId: projection.formatMenu.empoweredId,
          offeredFormatIds: [
            projection.formatMenu.offeredFormatIds[0],
            projection.formatMenu.offeredFormatIds[1],
          ],
          selectedFormatId: projection.formatMenu.selectedFormatId,
        }
      : null,
    players: summarizePlayers(projection),
    voteState: {
      empowerVotes: { ...projection.currentVoteTally.empowerVotes },
      exposeVotes: { ...projection.currentVoteTally.exposeVotes },
      councilVotes: { ...projection.currentCouncilTally.votes },
      endgameEliminationVotes: { ...projection.endgameEliminationTally.votes },
      juryVotes: { ...projection.juryVoteTally.votes },
      empoweredId: projection.empoweredId,
      empoweredName: nameFor(projection, projection.empoweredId),
      councilCandidates,
      councilCandidateNames,
      candidateResolution: projection.candidateResolution
        ? {
            exposeScores: { ...projection.candidateResolution.exposeScores },
            candidates: projection.candidateResolution.candidates
              ? [projection.candidateResolution.candidates[0], projection.candidateResolution.candidates[1]]
              : null,
            autoEliminated: projection.candidateResolution.autoEliminated,
            shieldGranted: projection.candidateResolution.shieldGranted,
            method: projection.candidateResolution.method,
            ...(projection.candidateResolution.initialResolution
              ? { initialResolution: { ...projection.candidateResolution.initialResolution } }
              : {}),
            ...(projection.candidateResolution.shieldReplacement
              ? { shieldReplacement: { ...projection.candidateResolution.shieldReplacement } }
              : {}),
          }
        : null,
      powerAction: projection.powerAction ? { ...projection.powerAction } : null,
    },
    acceptedOutcomes: {
      councilEliminations: projection.acceptedOutcomes.councilEliminations.map((outcome) => ({ ...outcome })),
      endgameEliminations: projection.acceptedOutcomes.endgameEliminations.map((outcome) => ({ ...outcome })),
      juryWinner: projection.acceptedOutcomes.juryWinner
        ? { ...projection.acceptedOutcomes.juryWinner }
        : null,
    },
    retrospective: retrospectiveProgress(projection.retrospectiveOutcomeSource, projection.retrospective, projection.playerOrder.length),
    winner: winnerId
      ? {
          id: winnerId,
          name: nameFor(projection, winnerId) ?? winnerId,
          method: projection.acceptedOutcomes.juryWinner?.method ?? "unknown",
        }
      : null,
  };
}

export interface PersistedGameProjectionReplay {
  status: ProjectionReplayStatus;
  projection: CanonicalGameProjection | null;
  roundReplay: CanonicalReplayWithRounds | null;
  replayedEventCount: number;
  diagnostics: Array<PersistedEventDiagnostic | ProjectionReplayDiagnostic>;
}

/**
 * Single-pass canonical replay over persisted events returning the validated projection
 * (and optional per-round snapshots/event buckets) so callers never replay history again.
 */
export function replayPersistedGameProjection(
  persistedEvents: PersistedGameEventsRead,
  options?: { collectRoundSnapshots?: boolean },
): PersistedGameProjectionReplay {
  const diagnostics: Array<PersistedEventDiagnostic | ProjectionReplayDiagnostic> = [
    ...persistedEvents.diagnostics,
  ];

  if (persistedEvents.status === "empty") {
    return {
      status: "empty",
      projection: null,
      roundReplay: null,
      replayedEventCount: 0,
      diagnostics,
    };
  }

  if (persistedEvents.events.length === 0) {
    return {
      status: "failed",
      projection: null,
      roundReplay: null,
      replayedEventCount: 0,
      diagnostics,
    };
  }

  const collectRoundSnapshots = Boolean(options?.collectRoundSnapshots);
  const projection = createEmptyProjection(persistedEvents.gameId);
  const roundEvents = collectRoundSnapshots ? new Map<number, typeof persistedEvents.events[number]["envelope"][]>() : null;
  const roundSnapshots = collectRoundSnapshots ? new Map<number, RoundFactsProjectionContext>() : null;
  let maxRound = -Infinity;
  let monotonicRounds = true;
  let activePositiveRound = 0;
  let replayedEventCount = 0;

  try {
    for (const row of persistedEvents.events) {
      const event = row.envelope;
      if (collectRoundSnapshots) {
        if (event.round < maxRound) {
          monotonicRounds = false;
          roundSnapshots!.clear();
        } else {
          if (monotonicRounds && activePositiveRound > 0 && event.round > activePositiveRound) {
            roundSnapshots!.set(activePositiveRound, snapshotRoundFactsProjection(projection));
          }
          maxRound = event.round;
        }
      }

      applyCanonicalEvent(projection, event);
      replayedEventCount += 1;

      if (collectRoundSnapshots && event.round > 0) {
        let bucket = roundEvents!.get(event.round);
        if (!bucket) {
          bucket = [];
          roundEvents!.set(event.round, bucket);
        }
        bucket.push(event);
        if (monotonicRounds) {
          activePositiveRound = event.round;
        }
      }
    }

    if (collectRoundSnapshots && monotonicRounds && activePositiveRound > 0) {
      roundSnapshots!.set(activePositiveRound, snapshotRoundFactsProjection(projection));
    }

    const roundReplay: CanonicalReplayWithRounds | null = collectRoundSnapshots
      ? {
          projection,
          monotonicRounds,
          roundNumbers: [...roundEvents!.keys()].sort((left, right) => left - right),
          roundEvents: roundEvents!,
          roundSnapshots: roundSnapshots!,
        }
      : null;

    return {
      status: persistedEvents.status === "complete" ? "complete" : "incomplete",
      projection,
      roundReplay,
      replayedEventCount,
      diagnostics,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    diagnostics.push({
      code: "projection_replay_failed",
      severity: "error",
      message,
      sequence: persistedEvents.events[replayedEventCount]?.sequence,
    });
    return {
      status: "failed",
      projection: null,
      roundReplay: null,
      replayedEventCount,
      diagnostics,
    };
  }
}

export function getPersistedGameProjection(
  persistedEvents: PersistedGameEventsRead,
): PersistedGameProjectionRead {
  const replayed = replayPersistedGameProjection(persistedEvents);
  return {
    status: replayed.status,
    summary: replayed.projection ? summarizeCanonicalProjection(replayed.projection) : null,
    replayedEventCount: replayed.replayedEventCount,
    diagnostics: replayed.diagnostics,
  };
}

/**
 * Keep sealed jury ballots private until the canonical outcome exists.
 * Settlement governs execution completion, rather than public outcome facts.
 */
export function getPersistedGamePublicProjection(
  persistedEvents: PersistedGameEventsRead,
): PersistedGameProjectionRead {
  const terminalOutcomeSequence = persistedEvents.events.find(
    (event) => event.envelope.type === "jury.winner_determined",
  )?.sequence;
  const safeEvents = terminalOutcomeSequence === undefined
    ? persistedEvents.events.filter(event => event.envelope.type !== "jury.vote_cast") : persistedEvents.events;
  return getPersistedGameProjection({
    ...persistedEvents,
    events: safeEvents,
  });
}
