import type { CanonicalGameEvent } from "../canonical-events";
import { buildFormalSpeechCorrelationKey } from "../accepted-formal-speech";
import { resolveGameKernel, type GameKernel } from "../game-kernel";
import type { TranscriptEntry } from "../game-runner.types";
import { replayCanonicalEvents } from "../game-projection";
import { gameReplayMomentHref, gameReplaySequenceHref } from "../game-links";
import { TWO_NAMES_PUBLIC_DECISION_ACTIONS } from "../influence-decision-speech";
import { isInfluenceProductionSocialTranscript, isInfluenceProductionStoryDialogue } from "../production-moments/influence-source";
import { Phase } from "../types";
import { cutSource, type CutEvidence } from "./source";

export interface InfluenceCutDialogueEntry extends TranscriptEntry {
  firstDurableEventSequence?: number | null;
}

export interface InfluenceCutSourceOptions {
  gameKernel?: GameKernel | null;
}

const ATTACHED_FORMAT_DECISION_ACTIONS = new Set<string>([
  "bounce-pointer",
  "format-tiebreak",
  "format-two-names-tiebreak",
  ...TWO_NAMES_PUBLIC_DECISION_ACTIONS,
]);

function resolveAttachedFormatDecisionCue(
  events: readonly CanonicalGameEvent[],
  gameId: string,
  round: number,
  action: string,
  actorId: string,
): { sequence: number; cueKey: string } | null {
  const matches: Array<{ sequence: number; cueKey: string }> = [];
  for (const event of events) {
    if (event.round !== round) continue;
    if (action === "bounce-pointer" && event.type === "format.safety_bounce_pointer" && event.payload.actorId === actorId) {
      matches.push({ sequence: event.sequence, cueKey: `${gameId}:${event.sequence}:bounce-pointer` });
    } else if ((action === "format-tiebreak" || action === "format-two-names-tiebreak") && event.type === "format.resolved" && event.payload.tiebreakerId === actorId) {
      matches.push({ sequence: event.sequence, cueKey: `${gameId}:${event.sequence}:tiebreak` });
    } else if (action === "format-two-names-initial-names" && event.type === "format.two_names_setup" && event.payload.empoweredId === actorId) {
      matches.push({ sequence: event.sequence, cueKey: `${gameId}:${event.sequence}:two-names-nominees` });
    } else if (
      action === "format-two-names-override"
      && (event.type === "format.two_names_override_declined" || event.type === "format.two_names_override_used")
      && event.payload.overrideHolderId === actorId
    ) {
      const suffix = event.type === "format.two_names_override_declined" ? "two-names-override-declined" : "two-names-removed";
      matches.push({ sequence: event.sequence, cueKey: `${gameId}:${event.sequence}:${suffix}` });
    } else if (action === "format-two-names-replacement" && event.type === "format.two_names_replacement_named" && event.payload.empoweredId === actorId) {
      matches.push({ sequence: event.sequence, cueKey: `${gameId}:${event.sequence}:two-names-replacement` });
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}

function resolveInfluenceDialogueReplayHref(
  entry: InfluenceCutDialogueEntry,
  context: {
    events: readonly CanonicalGameEvent[];
    eventBySequence: ReadonlyMap<number, CanonicalGameEvent>;
    gameId: string;
    kernel: GameKernel;
    slug: string;
  },
): string | null {
  const { events, eventBySequence, gameId, kernel, slug } = context;
  const linked = events.find(e => e.sourcePointers.some(p =>
    p.kind === "transcript_entry" && p.sequence === entry.entrySequence && p.actorId === entry.speakerPlayerId));
  if (linked) return gameReplaySequenceHref(slug, linked.sequence);

  const correlationKey = entry.dialogueContext?.formalSpeechCorrelationKey;
  if (correlationKey) {
    const correlated = events.filter(e => {
      if (e.visibility !== "public" || e.round !== entry.round || e.phase !== entry.phase) return false;
      if (e.type !== "endgame.speech_recorded" && e.type !== "judgment.speech_recorded") return false;
      if (e.payload.playerId !== entry.speakerPlayerId) return false;
      if (entry.firstDurableEventSequence != null && e.sequence > entry.firstDurableEventSequence) return false;
      const eventKey = e.type === "endgame.speech_recorded"
        ? e.payload.correlationKey
        : buildFormalSpeechCorrelationKey({
            kind: e.payload.speechKind,
            playerId: e.payload.playerId,
            round: e.round,
            phase: e.phase,
            counterpartId: e.payload.addresseeId,
          });
      return eventKey === correlationKey;
    });
    if (correlated.length === 1) return gameReplaySequenceHref(slug, correlated[0]!.sequence);
  }

  const decisionSpeech = entry.dialogueContext?.decisionSpeech;
  if (kernel === "format" && decisionSpeech && ATTACHED_FORMAT_DECISION_ACTIONS.has(decisionSpeech.action)) {
    if (decisionSpeech.actorId !== entry.speakerPlayerId) return null;
    const target = resolveAttachedFormatDecisionCue(events, gameId, entry.round, decisionSpeech.action, decisionSpeech.actorId);
    return target ? gameReplayMomentHref(slug, target.sequence, target.cueKey) : null;
  }

  if (
    kernel === "format"
    && entry.phase === Phase.FORMAT_RESOLVE
    && !decisionSpeech
    && entry.dialogueContext?.presentationPurpose !== "farewell"
  ) {
    const pleas = events.filter(
      (e): e is Extract<CanonicalGameEvent, { type: "format.two_names_plea_recorded" }> =>
        e.type === "format.two_names_plea_recorded"
        && e.round === entry.round
        && e.payload.speakerId === entry.speakerPlayerId
        && e.payload.status === "accepted"
        && (entry.firstDurableEventSequence == null || e.sequence <= entry.firstDurableEventSequence),
    );
    if (pleas.length === 1) {
      const plea = pleas[0]!;
      return gameReplayMomentHref(slug, plea.sequence, `${gameId}:${plea.sequence}:two-names-plea-${plea.payload.ordinal}`);
    }
    return null;
  }

  const presentationEntry = {
    scope: entry.scope,
    phase: entry.phase,
    speakerPlayerId: entry.speakerPlayerId,
    fromPlayerId: entry.speakerPlayerId,
    dialogueKind: entry.dialogueKind ?? null,
    presentationPurpose: entry.dialogueContext?.presentationPurpose,
    decisionSpeech,
    anonymous: entry.anonymous,
  };
  const isClassicCue = isInfluenceProductionStoryDialogue(presentationEntry)
    && (kernel !== "format" || isInfluenceProductionSocialTranscript(presentationEntry));
  if (
    isClassicCue
    && entry.firstDurableEventSequence != null
    && Number.isSafeInteger(entry.firstDurableEventSequence)
    && eventBySequence.has(entry.firstDurableEventSequence)
  ) {
    return gameReplayMomentHref(slug, entry.firstDurableEventSequence, `classic:${entry.entrySequence}:done`);
  }

  return null;
}

function influenceDialogueGroup(round: number, phase: Phase, tribunalRounds: ReadonlySet<number>): string {
  switch (phase) {
    case Phase.INTRODUCTION:
      return `round:${round}:introduction`;
    case Phase.LOBBY:
    case Phase.RUMOR:
      return `round:${round}:lobby`;
    case Phase.ACCUSATION:
    case Phase.DEFENSE:
      return `round:${round}:tribunal`;
    case Phase.OPENING_STATEMENTS:
    case Phase.JURY_QUESTIONS:
    case Phase.CLOSING_ARGUMENTS:
      return `round:${round}:judgment`;
    case Phase.RETROSPECTIVE:
      return `round:${round}:retrospective`;
    default:
      return tribunalRounds.has(round) && phase === Phase.VOTE
        ? `round:${round}:tribunal`
        : `round:${round}:resolution`;
  }
}

/** Public dialogue only in v1. Private Mingle/huddle policy is deliberately not inferred. */
export function influenceCutSource(
  events: readonly CanonicalGameEvent[],
  transcript: readonly InfluenceCutDialogueEntry[],
  slug: string,
  options?: InfluenceCutSourceOptions,
) {
  replayCanonicalEvents(events);
  const roster = events.find(e => e.type === "game.roster_initialized");
  const terminal = events.find(e => e.type === "jury.winner_determined");
  if (!roster || !terminal) throw new Error("House Cuts require a complete Influence game");
  const kernel = resolveGameKernel({ stored: options?.gameKernel, events }).kernel;
  const eventBySequence = new Map(events.map(event => [event.sequence, event] as const));
  const cast = roster.payload.players.map(p => ({ id: p.id, name: p.name }));
  const tribunalRounds = new Set(
    transcript
      .filter(entry => entry.scope === "public" && (entry.phase === Phase.ACCUSATION || entry.phase === Phase.DEFENSE))
      .map(entry => entry.round),
  );
  const evidence: CutEvidence[] = [];
  for (const entry of transcript) {
    if (entry.scope !== "public") continue;
    // Do not infer speaker identity from a display name or parse system narration.
    if (!entry.speakerPlayerId || !entry.entrySequence || !cast.some(p => p.id === entry.speakerPlayerId)) throw new Error("Public dialogue lacks stable speaker/sequence");
    if (!entry.text.trim()) continue;
    const replayHref = resolveInfluenceDialogueReplayHref(entry, {
      events,
      eventBySequence,
      gameId: roster.gameId,
      kernel,
      slug,
    });
    evidence.push({ id: `i:dialogue:${entry.entrySequence}`, group: influenceDialogueGroup(entry.round, entry.phase, tribunalRounds), label: `Round ${entry.round}`,
      position: entry.entrySequence, participantIds: [entry.speakerPlayerId],
      replayHref,
      content: { kind: "dialogue", speakerId: entry.speakerPlayerId, text: entry.text } });
  }
  // A small exact fact vocabulary suffices for the prototype. Never copy raw envelopes.
  for (const event of events) {
    if (event.type !== "player.eliminated" && event.type !== "jury.winner_determined") continue;
    const actorId = event.type === "player.eliminated" ? event.payload.playerId : event.payload.winnerId;
    const group = event.type === "jury.winner_determined"
      ? `round:${event.round}:judgment`
      : tribunalRounds.has(event.round)
        ? `round:${event.round}:tribunal`
        : `round:${event.round}:resolution`;
    evidence.push({ id: `i:event:${event.sequence}`, group, label: `Round ${event.round}`,
      position: event.sequence, participantIds: [actorId], replayHref: gameReplaySequenceHref(slug, event.sequence),
      content: { kind: "fact", value: { type: event.type, playerId: actorId } } });
  }
  // Transcript positions and canonical sequences are independent; group by round/phase,
  // retaining input order within each group rather than comparing those coordinates.
  const groupRound = (e: CutEvidence) => Number(e.group.split(":")[1]);
  evidence.sort((a, b) => groupRound(a) - groupRound(b));
  return cutSource({ game: { id: roster.gameId, slug, kind: "influence" }, audience: "public", cast, evidence,
    limitations: ["Public dialogue plus elimination/winner facts only; Mingle, whispers, huddles and thinking are not included.",
      "Dialogue without exact canonical correlation has no moment link; never substitute its transcript index."] });
}
