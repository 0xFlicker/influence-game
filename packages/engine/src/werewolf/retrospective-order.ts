import { hashCanonicalJson } from "@influence/prompt-lab-protocol";
import { seededRandom } from "../seeded-random";
import { sameStringArray } from "./clone";
import type { WerewolfState } from "./types";

/**
 * Dedicated local RNG; never advances the gameplay opening ring or cursor.
 *
 * Order v2 (default) partitions shuffled survivors so surviving non-winners speak
 * before surviving winners ("final say" at parity), while preserving chronological
 * deaths first. Order v1 is retained only to validate/replay already-frozen historical
 * `werewolf.retrospective_started` definitions.
 */
export function werewolfRetrospectiveSpeakerIds(state: WerewolfState, orderVersion: 1 | 2 = 2): string[] {
  if (!state.retrospectiveOutcomeSource) throw new Error("Werewolf retrospective order requires its canonical outcome");
  const deaths = state.history.flatMap(entry => entry.kind === "night" ? [entry.result.killedId, entry.result.snipe?.killedId].filter((id, index, ids): id is string => Boolean(id) && ids.indexOf(id) === index)
    : entry.kind === "vote" && entry.result.eliminatedId ? [entry.result.eliminatedId] : []);
  const survivors = [...state.aliveIds];
  const draw = seededRandom(hashCanonicalJson({ purpose: "retrospective-survivors.v1", gameId: state.gameId,
    seed: state.seed, outcomeHash: state.retrospectiveOutcomeSource.eventHash }));
  for (let index = survivors.length - 1; index > 0; index--) {
    const other = Math.floor(draw() * (index + 1));
    [survivors[index], survivors[other]] = [survivors[other]!, survivors[index]!];
  }
  if (orderVersion === 1 || !state.outcome || state.outcome.winnerIds.length === 0) {
    return [...deaths, ...survivors];
  }
  const winners = new Set(state.outcome.winnerIds);
  const nonWinningSurvivors = survivors.filter(id => !winners.has(id));
  const winningSurvivors = survivors.filter(id => winners.has(id));
  return [...deaths, ...nonWinningSurvivors, ...winningSurvivors];
}

export function isValidWerewolfRetrospectiveSpeakerOrder(state: WerewolfState, speakerIds: readonly string[]): boolean {
  return sameStringArray(speakerIds, werewolfRetrospectiveSpeakerIds(state, 2))
    || sameStringArray(speakerIds, werewolfRetrospectiveSpeakerIds(state, 1));
}
