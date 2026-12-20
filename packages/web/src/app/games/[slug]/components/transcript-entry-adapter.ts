import type { PhaseKey, TranscriptEntry, TranscriptScope, WsTranscriptEntry } from "@/lib/api";

/**
 * Convert a WebSocket transcript payload to a display-ready `TranscriptEntry`.
 * Shared across classic and format-kernel Influence live streams without
 * routing through the frozen legacy classic regex parsers in `message-parsing.ts`.
 */
export function wsEntryToTranscriptEntry(
  entry: WsTranscriptEntry,
  gameId: string,
  id: number,
): TranscriptEntry {
  return {
    id,
    entrySequence: entry.entrySequence,
    dialogueKind: entry.dialogueKind,
    allianceIntroduction: entry.allianceIntroduction,
    diaryHighlight: entry.diaryHighlight,
    allianceSession: entry.allianceSession,
    firstDurableEventSequence: entry.firstDurableEventSequence,
    speakerPlayerId: entry.speakerPlayerId,
    presentationPurpose: entry.presentationPurpose,
    acceptedBallot: entry.acceptedBallot,
    houseResult: entry.houseResult,
    decisionSpeech: entry.decisionSpeech,
    formalSpeech: entry.formalSpeech,
    visualScene: entry.visualScene,
    anonymous: entry.anonymous,
    gameId,
    round: entry.round,
    phase: entry.phase as PhaseKey,
    fromPlayerId: entry.from === "SYSTEM" || entry.from === "House" ? null : entry.from,
    fromPlayerName: null, // resolved by MessageBubble via player lookup
    scope: entry.scope as TranscriptScope,
    toPlayerIds: entry.to ?? null,
    roomId: entry.roomId,
    roomMetadata: entry.roomMetadata,
    text: entry.text,
    thinking: entry.thinking ?? null,
    timestamp: entry.timestamp,
  };
}
