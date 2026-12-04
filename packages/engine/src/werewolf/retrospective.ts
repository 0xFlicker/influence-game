import { canonicalJson } from "@influence/prompt-lab-protocol";
import { createRetrospectiveDefinition, RetrospectiveContractError, type RetrospectiveInputV1, type RetrospectiveOutcomeSource } from "../retrospective";
import { appendRetrospectiveSection, freezeRetrospectiveGame, type RetrospectiveCapacityPolicy } from "../retrospective-context";
import { werewolfRetrospectivePerspective } from "./retrospective-perspective";
import { werewolfRetrospectiveSpeakerIds } from "./retrospective-order";
import { sameStringArray } from "./clone";
import { applyWerewolfEvent } from "./rules";
import type { WerewolfEvent, WerewolfPhase, WerewolfState } from "./types";

function werewolfFact(event: WerewolfEvent, projectionVersion: 1 | 2 | 3): unknown {
  switch (event.type) {
    case "werewolf.started": return { config: { rulesVersion: event.payload.config.rulesVersion, preset: event.payload.config.preset,
      maxDays: event.payload.config.maxDays, setup: event.payload.config.setup ?? null }, players: event.payload.players.map(player => ({ id: player.id, name: player.name, ...(player.gender !== undefined && { gender: player.gender }), role: event.payload.roles[player.id] })) };
    case "werewolf.phase_started": return { phase: event.payload.phase, day: event.payload.day };
    case "werewolf.action_accepted": {
      const { actorId, action, decision, fallback } = event.payload;
      if (decision.kind === "speaking_priority") throw new RetrospectiveContractError("Private scheduling decisions do not belong in retrospective context");
      return { actorId, action, unavailable: fallback !== null, ...(projectionVersion >= 3 && decision.kind === "item_use" ? { itemId: decision.itemId, targetId: decision.targetId } : {}), ...(decision.kind === "target" || decision.kind === "spoken_target" || projectionVersion >= 2 && decision.kind === "solo_target" ? { targetId: decision.targetId, ...(decision.kind === "spoken_target" || decision.kind === "solo_target" ? { passed: decision.text === null } : {}) }
        : { passed: decision.text === null, ...(decision.kind === "opening" ? { recipientIds: decision.recipientIds } : {}), ...(decision.kind === "conversation" ? { recipientId: decision.recipientId, replyToContributionId: decision.replyToContributionId } : {}) }) };
    }
    case "werewolf.pack_vote_resolved": return { attempt: event.payload.attempt,
      ballots: event.payload.ballots.map(({ voterId, targetId }) => ({ voterId, targetId })), targetId: event.payload.targetId, endReason: event.payload.endReason };
    case "werewolf.night_resolved": return { attackTargetId: event.payload.attackTargetId, protectedId: event.payload.protectedId,
      ...(projectionVersion >= 3 && event.payload.snipe !== undefined ? { snipe: event.payload.snipe } : {}),
      killedId: event.payload.killedId, result: event.payload.killedId || projectionVersion >= 3 && event.payload.snipe?.killedId ? "death" : event.payload.attackTargetId === null ? "no_attack"
        : event.payload.attackTargetId === event.payload.protectedId ? "doctor_save" : "no_death", investigation: event.payload.investigation ? {
        seerId: event.payload.investigation.seerId, targetId: event.payload.investigation.targetId, isWolf: event.payload.investigation.isWolf,
      } : null };
    case "werewolf.day_vote_resolved": {
      const highest = Math.max(0, ...Object.values(event.payload.totals));
      const tied = Object.entries(event.payload.totals).filter(([, count]) => count === highest).map(([id]) => id);
      return { thread: event.payload.thread, voteMode: event.payload.voteMode,
      ballots: event.payload.ballots.map(({ voterId, targetId, unavailable }) => ({ voterId, targetId, unavailable })), totals: event.payload.totals,
      requiredVotes: event.payload.requiredVotes, dayEnded: event.payload.dayEnded, eliminatedId: event.payload.eliminatedId,
      result: event.payload.eliminatedId ? "elimination" : event.payload.voteMode === "majority" ? "no_majority"
        : highest === 0 ? "no_votes_no_elimination" : "tie_no_elimination", tiedPlayerIds: tied.length > 1 ? tied : [] };
    }
    case "werewolf.completed": return { faction: event.payload.faction, winnerIds: event.payload.winnerIds, reason: event.payload.reason };
    case "werewolf.retrospective_started":
    case "werewolf.retrospective_statement_recorded":
    case "werewolf.retrospective_completed": throw new RetrospectiveContractError("Retrospective cannot be part of its own source account");
  }
  const unhandled: never = event;
  throw new RetrospectiveContractError(`Unsupported retrospective event: ${String(unhandled)}`);
}

interface ReplayedWerewolfRetrospective {
  final: WerewolfState;
  outcome: RetrospectiveOutcomeSource;
  prefix: readonly WerewolfEvent[];
  original: WerewolfState;
  speakerIds: string[];
  wolfIds: string[];
  dayByIndex: number[];
  phaseByIndex: WerewolfPhase[];
}

function replayForRetrospective(events: readonly WerewolfEvent[]): ReplayedWerewolfRetrospective {
  let state: WerewolfState | null = null;
  let original: WerewolfState | null = null;
  const dayByIndex: number[] = [];
  const phaseByIndex: WerewolfPhase[] = [];
  for (const event of events) {
    state = applyWerewolfEvent(state, event);
    if (!original) {
      dayByIndex.push(state.day);
      phaseByIndex.push(state.phase);
      if (state.retrospectiveOutcomeSource && event.sequence === state.retrospectiveOutcomeSource.eventSequence) {
        original = state;
      }
    }
  }
  if (!state) throw new Error("Werewolf event history is empty");
  const outcome = state.retrospectiveOutcomeSource;
  if (!outcome || !original) throw new RetrospectiveContractError("Werewolf retrospective requires its canonical outcome");
  const prefix = events.slice(0, outcome.eventSequence);
  const existingSpeakerIds = state.retrospective?.definition.speakerIds;
  const legacySpeakerIds = werewolfRetrospectiveSpeakerIds(original, 1);
  const speakerIds = existingSpeakerIds && sameStringArray(existingSpeakerIds, legacySpeakerIds)
    ? legacySpeakerIds
    : werewolfRetrospectiveSpeakerIds(original, 2);
  const wolfIds = original.players.filter(player => original.roles[player.id] === "werewolf").map(player => player.id);
  return { final: state, outcome, prefix, original, speakerIds, wolfIds, dayByIndex, phaseByIndex };
}

export function compileWerewolfRetrospective(events: readonly WerewolfEvent[]) {
  const replayed = replayForRetrospective(events);
  const current = compileProjection(replayed, 3);
  if (!current.definition || canonicalJson(createRetrospectiveDefinition(current.input, current.speakerIds)) === canonicalJson(current.definition)) return current;
  const preItems = compileProjection(replayed, 2);
  if (canonicalJson(createRetrospectiveDefinition(preItems.input, preItems.speakerIds)) === canonicalJson(preItems.definition)) return preItems;
  // Frozen inputs and prepared speaker contexts predate solo-target provenance.
  // Adopt that exact original contract only when its complete definition matches.
  const historical = compileProjection(replayed, 1);
  if (canonicalJson(createRetrospectiveDefinition(historical.input, historical.speakerIds)) === canonicalJson(historical.definition)) return historical;
  throw new RetrospectiveContractError("Retrospective source/order differs from the already frozen definition");
}

function compileProjection(replayed: ReplayedWerewolfRetrospective, projectionVersion: 1 | 2 | 3) {
  const { final, outcome, prefix, original, speakerIds, wolfIds, dayByIndex, phaseByIndex } = replayed;
  const input: RetrospectiveInputV1 = { version: 1, outcome, sections: [], dialogue: [] };
  for (let i = 0; i < prefix.length; i++) {
    const event = prefix[i]!;
    if (event.type === "werewolf.action_accepted" && event.payload.action === "speaking_priority") continue;
    appendRetrospectiveSection(input.sections, `day:${dayByIndex[i]!}/${phaseByIndex[i]!}`, event.sequence,
      `${event.type} ${canonicalJson(werewolfFact(event, projectionVersion))}`);
    if (event.type === "werewolf.action_accepted" && event.payload.decision.kind !== "target" && event.payload.decision.kind !== "speaking_priority" && event.payload.decision.text !== null) {
      const packOnly = event.payload.action === "pack_talk" || event.payload.action === "pack_propose";
      const privateAside = projectionVersion >= 2 && (event.payload.decision.kind === "solo_target" || event.payload.decision.kind === "item_use");
      input.dialogue.push({ eventSequence: event.sequence, source: { kind: "canonical_event", sequence: event.sequence },
        actorId: event.payload.actorId, scope: privateAside ? "private" : packOnly ? "pack" : "public",
        audiencePlayerIds: privateAside ? [event.payload.actorId] : packOnly ? [...wolfIds] : [],
        text: event.payload.decision.text });
    }
  }
  return { input, speakerIds, speakers: original.players.map(player => ({
    id: player.id, name: player.name, personality: player.personality, backstory: player.backstory, strategy: player.strategy,
    werewolfPerspective: werewolfRetrospectivePerspective(prefix, original, player.id, projectionVersion === 1 ? 1 : 2),
  })), definition: final.retrospective?.definition ?? null };
}

export function freezeWerewolfRetrospective(options: { events: readonly WerewolfEvent[]; capacities: RetrospectiveCapacityPolicy }) {
  const source = compileWerewolfRetrospective(options.events);
  return freezeRetrospectiveGame(source.input, source.speakerIds, source.speakers, source.definition, options.capacities);
}
