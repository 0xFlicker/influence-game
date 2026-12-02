import { applyWerewolfEvent } from "./rules";
import { cloneDayResult, cloneNightResult, cloneOutcome } from "./clone";
import type { WerewolfConfig, WerewolfEvent, WerewolfOutcome, WerewolfState } from "./types";
import type { WerewolfResultSource, WerewolfResultRecap, WerewolfResultPlayer, WerewolfResults } from "./results-contract";

export interface WerewolfResultRoundSummary {
  day: number;
  kind: "night" | "vote";
  source: WerewolfResultSource;
  eliminatedId: string | null;
  snipeKilledId?: string;
}

export interface WerewolfResultsSummary {
  rulesVersion: WerewolfConfig["rulesVersion"];
  day: number;
  maxDays: number;
  outcome: WerewolfOutcome;
  source: WerewolfResultSource;
  players: WerewolfResultPlayer[];
  rounds: WerewolfResultRoundSummary[];
}

export type WerewolfResultsProjectionMode =
  | { kind: "full" }
  | { kind: "summary" }
  | { kind: "day"; day: number }
  | { kind: "availability" };

export interface WerewolfValidatedOutcomeState {
  state: WerewolfState | null;
  source: WerewolfResultSource | null;
  players: WerewolfResultPlayer[];
  recap: WerewolfResultRecap[];
  rounds: WerewolfResultRoundSummary[];
}

function buildPlayers(
  final: WerewolfState,
  outcome: WerewolfOutcome,
  eliminations: ReadonlyMap<string, NonNullable<WerewolfResultPlayer["elimination"]>>,
): WerewolfResultPlayer[] {
  const winners = new Set(outcome.winnerIds);
  const alive = new Set(final.aliveIds);
  return final.players.map((player) => {
    const role = final.roles[player.id]!;
    return {
      id: player.id,
      name: player.name,
      role,
      faction: role === "werewolf" ? "wolves" : "village",
      won: winners.has(player.id),
      alive: alive.has(player.id),
      elimination: eliminations.get(player.id) ?? null,
    };
  });
}

/**
 * Single-pass validated Werewolf history replay for results readers.
 * Preserves version-specific reducers and omniscient watch cursor progression without
 * replaying history twice or cloning unneeded round payloads on compact/day/availability reads.
 */
export function replayWerewolfForResults(
  events: readonly WerewolfEvent[],
  mode: WerewolfResultsProjectionMode = { kind: "full" },
): WerewolfValidatedOutcomeState {
  let state: WerewolfState | null = null;
  let cursor = 0;
  let source: WerewolfResultSource | null = null;
  let failedPackDay: number | null = null;

  const needPlayers = mode.kind === "full" || mode.kind === "summary";
  const needFullRecap = mode.kind === "full";
  const targetDay = mode.kind === "day" ? mode.day : null;
  const needSummaryRounds = mode.kind === "summary";

  const recap: WerewolfResultRecap[] = [];
  const rounds: WerewolfResultRoundSummary[] = [];
  const eliminations = new Map<string, NonNullable<WerewolfResultPlayer["elimination"]>>();

  for (const event of events) {
    const prevHistoryLen = state?.history.length ?? 0;
    state = applyWerewolfEvent(state, event);
    const added = state.history.length - prevHistoryLen;
    if (added > 1) throw new Error("Watch event requires explicit multi-entry staging");
    if (added === 1) cursor++;

    const reference: WerewolfResultSource = { sequence: event.sequence, cursor };
    if (event.type === "werewolf.pack_vote_resolved" && event.payload.endReason === "attempt_limit") {
      failedPackDay = state.day;
    } else if (event.type === "werewolf.night_resolved") {
      const payload = event.payload;
      if (needFullRecap || (targetDay !== null && state.day === targetDay)) {
        const result = cloneNightResult(payload);
        recap.push({
          id: `event-${event.sequence}`,
          day: state.day,
          source: reference,
          kind: "night",
          result,
          noAttackReason: result.attackTargetId === null && failedPackDay === state.day ? "no_agreement" : null,
        });
      }
      if (needSummaryRounds) {
        rounds.push({
          day: state.day,
          kind: "night",
          source: reference,
          eliminatedId: payload.killedId,
          ...(payload.snipe?.killedId ? { snipeKilledId: payload.snipe.killedId } : {}),
        });
      }
      if (needPlayers) {
        if (payload.killedId) eliminations.set(payload.killedId, { day: state.day, kind: "night", source: reference });
        if (payload.snipe?.killedId) eliminations.set(payload.snipe.killedId, { day: state.day, kind: "night", source: reference });
      }
    } else if (event.type === "werewolf.day_vote_resolved") {
      const payload = event.payload;
      if (needFullRecap || (targetDay !== null && state.day === targetDay)) {
        const result = cloneDayResult(payload);
        recap.push({
          id: `event-${event.sequence}`,
          day: state.day,
          source: reference,
          kind: "vote",
          result,
        });
      }
      if (needSummaryRounds) {
        rounds.push({
          day: state.day,
          kind: "vote",
          source: reference,
          eliminatedId: payload.eliminatedId,
        });
      }
      if (needPlayers && payload.eliminatedId) {
        eliminations.set(payload.eliminatedId, { day: state.day, kind: "vote", source: reference });
      }
    } else if (event.type === "werewolf.completed") {
      source = reference;
    }
  }

  const players = needPlayers && state?.outcome ? buildPlayers(state, state.outcome, eliminations) : [];
  return { state, source, players, recap, rounds };
}

/** Spoiler-explicit completed facts. No accepted decisions, strategy, seed or thinking escape. */
export function buildWerewolfResults(events: readonly WerewolfEvent[]): WerewolfResults {
  const projected = replayWerewolfForResults(events, { kind: "full" });
  if (!projected.state?.outcome || !projected.source) {
    throw new Error("Werewolf history has no completed outcome");
  }
  return {
    rulesVersion: projected.state.config.rulesVersion,
    day: projected.state.day,
    maxDays: projected.state.config.maxDays,
    outcome: cloneOutcome(projected.state.outcome),
    source: projected.source,
    players: projected.players,
    recap: projected.recap,
  };
}

/** Compact Werewolf results summary without cloning per-day night/vote payloads. */
export function buildWerewolfResultsSummary(events: readonly WerewolfEvent[]): WerewolfResultsSummary {
  const projected = replayWerewolfForResults(events, { kind: "summary" });
  if (!projected.state?.outcome || !projected.source) {
    throw new Error("Werewolf history has no completed outcome");
  }
  return {
    rulesVersion: projected.state.config.rulesVersion,
    day: projected.state.day,
    maxDays: projected.state.config.maxDays,
    outcome: cloneOutcome(projected.state.outcome),
    source: projected.source,
    players: projected.players,
    rounds: projected.rounds,
  };
}

/** Single-day Werewolf recap detail reusing one validated history replay. */
export function buildWerewolfResultsDay(events: readonly WerewolfEvent[], day: number): {
  source: WerewolfResultSource;
  entries: WerewolfResultRecap[];
} {
  const projected = replayWerewolfForResults(events, { kind: "day", day });
  if (!projected.state?.outcome || !projected.source) {
    throw new Error("Werewolf history has no completed outcome");
  }
  return {
    source: projected.source,
    entries: projected.recap,
  };
}
