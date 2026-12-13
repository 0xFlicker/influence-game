import type { VisualPresentationBeat } from "./visual-presentation";
import type { VoteLedgerState } from "./vote-ledger-model";

export function resultRoom(phase: string): string {
  return ["VOTE", "FORMAT_MENU", "FORMAT_PICK"].includes(phase) ? INFLUENCE_ROOMS.empower
    : ["FORMAT_RESOLVE", "COUNCIL", "POWER", "REVEAL", "PLEA", "ACCUSATION", "DEFENSE"].includes(phase)
      ? INFLUENCE_ROOMS.council : INFLUENCE_ROOMS.lobby;
}

/** Static environments for portrait staging; accepted visual-mode scenes keep their own art. */
export const INFLUENCE_ROOMS = {
  lobby: "/visual/influence/rooms-v1/lobby.jpg",
  mingle: [
    "/visual/influence/rooms-v1/mingle-1.jpg",
    "/visual/influence/rooms-v1/mingle-2.jpg",
    "/visual/influence/rooms-v1/mingle-3.jpg",
    "/visual/influence/rooms-v1/mingle-4.jpg",
    "/visual/influence/rooms-v1/mingle-5.jpg",
  ],
  empower: "/visual/influence/rooms-v1/empower.jpg",
  council: "/visual/influence/rooms-v1/council.jpg",
  diary: "/visual/influence/rooms-v1/diary.jpg",
} as const;

/** Select from structured room/ballot identity, never the displayed caption or speech. */
export function influenceRoomBackground(beat: VisualPresentationBeat, ledger?: VoteLedgerState | null): string | undefined {
  if (beat.kind === "diary-highlight") return INFLUENCE_ROOMS.diary;
  if (beat.kind === "two-names-decision" || beat.kind === "nominee-selection" || beat.kind === "safety-chain") return INFLUENCE_ROOMS.council;
  if (beat.kind === "portrait-room") {
    return beat.roomNumber === null ? INFLUENCE_ROOMS.lobby
      : INFLUENCE_ROOMS.mingle[beat.roomNumber - 1] ?? INFLUENCE_ROOMS.lobby;
  }
  if (beat.kind !== "portrait") return undefined;
  if (beat.purpose === "Decision" || beat.purpose === "Plea" || beat.purpose === "Farewell") return beat.ballotPurpose === "empower" ? INFLUENCE_ROOMS.empower : INFLUENCE_ROOMS.council;
  if (beat.purpose === "Introduction") return INFLUENCE_ROOMS.lobby;
  if (beat.purpose === "Ballot") return (beat.ballotPurpose ?? ledger?.current.choice) === "empower"
    ? INFLUENCE_ROOMS.empower : INFLUENCE_ROOMS.council;
  switch (beat.purpose) {
    case "Diary": return INFLUENCE_ROOMS.diary;
    case "Retrospective": return INFLUENCE_ROOMS.lobby;
    case "Conversation": return INFLUENCE_ROOMS.lobby;
    case "Night decision": return INFLUENCE_ROOMS.council;
    default: { const unsupported: never = beat.purpose; throw new Error(`Unsupported portrait purpose: ${unsupported}`); }
  }
}
