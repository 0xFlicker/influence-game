export const COMPLETED_GAME_VIEW_NAMES = [
  "detail",
  "results",
  "episode",
  "cuts-default",
  "cuts-public",
  "cuts-mystery",
  "cuts-omniscient",
  "highlights",
  "postgame-analysis",
  "season-receipts",
  "media",
  "alliances",
  "alliances-playback",
  "retrospective",
  "visual",
  "transcript",
  "presentation",
  "replay-frames-full",
  "replay-frames-presentation",
  "watch-intelligence",
  "watch-intelligence-playback",
  "card-portraits",
  "audio-public-off",
  "audio-public-on",
  "audio-mystery-off",
  "audio-omniscient-off",
  "audio-omniscient-on",
  "werewolf-lobby",
  "werewolf-view-mystery",
  "werewolf-view-omniscient",
  "werewolf-watch-mystery",
  "werewolf-watch-omniscient",
  "werewolf-presentation-mystery",
  "werewolf-presentation-omniscient",
  "werewolf-media",
  "werewolf-watch-positions",
  "werewolf-thinking-omniscient",
  "werewolf-decisions-mystery",
  "werewolf-decisions-omniscient",
  "werewolf-characters",
  "visual-artifacts",
  "assets",
] as const;

export const IDENTITY_BEARING_COMPLETED_GAME_VIEWS = [
  "detail",
  "season-receipts",
  "alliances-playback",
  "watch-intelligence-playback",
  "card-portraits",
  "replay-frames-full",
  "replay-frames-presentation",
  "presentation",
  "werewolf-lobby",
  "werewolf-view-mystery",
  "werewolf-view-omniscient",
  "werewolf-watch-mystery",
  "werewolf-watch-omniscient",
  "werewolf-presentation-mystery",
  "werewolf-presentation-omniscient",
] as const satisfies readonly CompletedGameViewName[];

export type CompletedGameViewName = (typeof COMPLETED_GAME_VIEW_NAMES)[number];

/** Refresh and failed-refresh cleanup must agree on which edits change homepage previews. */
export function affectsHomepage(view: CompletedGameViewName): boolean {
  return view === "episode" || view.startsWith("cuts-") || view.startsWith("audio");
}

/** Completed-game views that embed episode title, description, or cover metadata. */
export const EPISODE_DEPENDENT_COMPLETED_GAME_VIEWS = [
  "episode",
  "detail",
  "postgame-analysis",
  "results",
  "werewolf-lobby",
] as const satisfies readonly CompletedGameViewName[];

/** Idle public non-completed (`waiting`/`cancelled`) page views cached under `games/public-entries/*`. */
export const PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES = [
  "detail",
  "werewolf-lobby",
] as const;

export type PublicNonCompletedGameViewName = (typeof PUBLIC_NON_COMPLETED_GAME_VIEW_NAMES)[number];
