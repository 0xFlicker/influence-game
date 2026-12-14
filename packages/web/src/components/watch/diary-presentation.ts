import { isInfluenceProductionDiaryDialogue } from "@influence/engine/production-moments/influence-source";
import { visualSpeechDurationMs } from "@influence/engine/visual-speech";
import type { AcceptedVisualScene } from "@influence/engine/visual-mode";
import type { GamePlayer, TranscriptEntry } from "@/lib/api";
import { INFLUENCE_ROOMS } from "@/app/games/[slug]/components/influence-rooms";
import {
  SOLO_EXIT_MS,
  SOLO_READ_START_MS,
  SOLO_SPEECH_FADE_MS,
  SOLO_SPEECH_START_MS,
  soloPresentationDurationMs,
} from "@/app/games/[slug]/components/solo-presentation-timing";
import type { VisualPresentationBeat } from "@/app/games/[slug]/components/visual-presentation";
import {
  resolveTranscriptPlayer,
  type VisualWatchData,
} from "@/app/games/[slug]/components/visual-watch-model";
import type { SpeechBoundaries } from "./thinking-timing";

export const DIARY_ROOM_LABEL = "Diary Room";
export const DIARY_ROOM_BACKDROP = INFLUENCE_ROOMS.mingle[4];

export type DiaryTranscriptFields = Pick<
  TranscriptEntry,
  "scope" | "speakerPlayerId" | "fromPlayerId" | "toPlayerIds" | "anonymous"
>;

/** Structured House diary prompt detection — mirrors influence-source.ts without prose parsing. */
export function isDiaryHousePrompt(message: DiaryTranscriptFields): boolean {
  return (
    isInfluenceProductionDiaryDialogue(message) &&
    (message.speakerPlayerId === null ||
      (message.speakerPlayerId === undefined &&
        typeof message.fromPlayerId === "string" &&
        (message.fromPlayerId === "House" ||
          message.fromPlayerId.startsWith("House ->"))))
  );
}

export function diaryPresentationContextLabel(round: number): string {
  return Number.isSafeInteger(round) && round > 0
    ? `Round ${round} · ${DIARY_ROOM_LABEL}`
    : DIARY_ROOM_LABEL;
}

export function diaryPresentationDurationMs(
  message: Pick<TranscriptEntry, "text"> & DiaryTranscriptFields,
): number {
  return isDiaryHousePrompt(message)
    ? visualSpeechDurationMs(message.text)
    : soloPresentationDurationMs(message.text);
}

/** Shared sampled-clock speech boundaries for Diary Room prompts and contestant confessionals. */
export function diarySpeechBoundaries(
  message: DiaryTranscriptFields,
  baseDurationMs: number,
): SpeechBoundaries {
  if (isDiaryHousePrompt(message)) {
    return {
      showAtMs: 0,
      readAtMs: 0,
      hideAtMs: baseDurationMs,
      hiddenAtMs: baseDurationMs,
    };
  }
  const hideAtMs = baseDurationMs - SOLO_EXIT_MS;
  return {
    showAtMs: SOLO_SPEECH_START_MS,
    readAtMs: SOLO_READ_START_MS,
    hideAtMs,
    hiddenAtMs: hideAtMs + SOLO_SPEECH_FADE_MS,
  };
}

export interface DiaryPresentationResult {
  rooms: AcceptedVisualScene[];
  beat: VisualPresentationBeat;
  isHousePrompt: boolean;
  speakerId: string | null;
  speakerName: string;
}

/**
 * Shared Diary Room visual beat builder for Viewer, Studio Source, Selected Cut, and exports.
 * Contestant entries render in solo confessional framing with floor-anchored full-body art
 * (or portrait fallback), a 2px high-contrast bubble outline, and the "Diary Room" formal label.
 */
export function diaryPresentationBeat(input: {
  message: TranscriptEntry;
  cueKey: string;
  players: readonly GamePlayer[];
  visual: VisualWatchData;
}): DiaryPresentationResult {
  const { message, cueKey, players, visual } = input;
  if (isDiaryHousePrompt(message)) {
    return {
      rooms: [],
      beat: {
        kind: "house",
        text: message.text,
        backgroundUrl: DIARY_ROOM_BACKDROP,
      },
      isHousePrompt: true,
      speakerId: null,
      speakerName: "The House",
    };
  }
  const speakerToken = message.anonymous
    ? null
    : (message.speakerPlayerId ?? message.fromPlayerId ?? null);
  const player = resolveTranscriptPlayer(speakerToken, players);
  const speakerId = player?.id ?? speakerToken;
  const speakerName =
    player?.name ?? message.fromPlayerName ?? speakerToken ?? "Contestant";
  return {
    rooms: [],
    beat: {
      kind: "portrait",
      purpose: "Diary",
      caption: DIARY_ROOM_LABEL,
      player: player
        ? {
            ...player,
            avatarUrl: visual.portraits[player.id] ?? player.avatarUrl,
            fullBodyReferenceUrl: visual.fullBodies?.[player.id],
            headRectangle: visual.fullBodyHeads?.[player.id],
          }
        : {
            id: speakerId ?? cueKey,
            name: speakerName,
            persona: "",
          },
      speech: {
        id: cueKey,
        playerId: player ? player.id : null,
        speaker: speakerName,
        text: message.text,
        formalLabel: DIARY_ROOM_LABEL,
      },
    },
    isHousePrompt: false,
    speakerId,
    speakerName,
  };
}
