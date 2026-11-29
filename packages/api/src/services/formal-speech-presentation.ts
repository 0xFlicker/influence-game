import { buildFormalSpeechCorrelationKey, Phase, type CanonicalGameEvent, type FormalSpeechPresentation } from "@influence/engine";
import type { schema } from "../db/index.js";

type FormalSpeechEvent = Extract<CanonicalGameEvent, { type: "endgame.speech_recorded" | "judgment.speech_recorded" }>;
type SpeechRow = Pick<typeof schema.transcripts.$inferSelect,
  "entrySequence" | "firstDurableEventSequence" | "phase" | "round" | "scope" | "safeContext" | "speakerPlayerId" | "fromPlayerId">;

export function isLabeledFormalSpeechRow(row: SpeechRow): boolean {
  return row.scope === "public" && !row.safeContext?.anonymous && (row.entrySequence !== null || Boolean(row.safeContext?.formalSpeechCorrelationKey))
    && (row.phase === Phase.ACCUSATION || row.phase === Phase.DEFENSE || row.phase === Phase.JURY_QUESTIONS);
}

/** Source pointers and earlier recorded correlation keys bind accepted speech to its caption. */
export function indexFormalSpeech(events: readonly CanonicalGameEvent[]) {
  const byEntry = new Map<number, FormalSpeechEvent | null>();
  const byCorrelation = new Map<string, FormalSpeechEvent | null>();
  for (const event of events) {
    if (event.visibility !== "public" || (event.type !== "endgame.speech_recorded" && event.type !== "judgment.speech_recorded")) continue;
    let linked = false;
    for (const pointer of event.sourcePointers) {
      if (pointer.kind !== "transcript_entry" || pointer.sequence === undefined || pointer.actorId !== event.payload.playerId) continue;
      byEntry.set(pointer.sequence, byEntry.has(pointer.sequence) ? null : event);
      linked = true;
    }
    if (linked || !event.phase) continue;
    const key = event.type === "endgame.speech_recorded" ? event.payload.correlationKey : buildFormalSpeechCorrelationKey({
      kind: event.payload.speechKind, playerId: event.payload.playerId, round: event.round, phase: event.phase, counterpartId: event.payload.addresseeId,
    });
    byCorrelation.set(key, byCorrelation.has(key) ? null : event);
  }
  return (row: SpeechRow): FormalSpeechPresentation | undefined => {
    if (!isLabeledFormalSpeechRow(row)) return;
    const key = row.safeContext?.formalSpeechCorrelationKey;
    const pointer = row.entrySequence === null ? undefined : byEntry.get(row.entrySequence);
    const event = pointer === undefined && key ? byCorrelation.get(key) : pointer;
    if (!event || event.round !== row.round || event.phase !== row.phase
      || event.payload.playerId !== (row.speakerPlayerId ?? row.fromPlayerId)
      || row.firstDurableEventSequence !== null && event.sequence > row.firstDurableEventSequence) return;
    const { speechKind, text } = event.payload;
    if (event.type === "endgame.speech_recorded") {
      if (speechKind === "defense") return { kind: speechKind, text };
      if (speechKind === "accusation") return { kind: speechKind, text, targetId: event.payload.targetId };
    } else if (speechKind === "jury_question" || speechKind === "jury_answer") {
      return { kind: speechKind, text, targetId: event.payload.addresseeId };
    }
  };
}
