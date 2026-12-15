import type { SceneMoment, SceneRecipe } from "@influence/engine/competitions/scene";
import type { MusicSection } from "../../watch/watch-music";

const root = "/music/puzzler/v1";

export const PUZZLER_MUSIC = {
  rules: { src: `${root}/rules-intro-v1.mp3`, title: "House Briefing" },
  conversation: { src: `${root}/conversation-v1.mp3`, title: "Parlor Gambit" },
  play: { src: `${root}/strategy-play-v1.mp3`, title: "Calculated Move" },
  results: { src: `${root}/results-v1.mp3`, title: "Final Standing" },
} as const;

export type PuzzlerMusicKind = SceneRecipe["kind"];

const TRACK_BY_KIND: Record<PuzzlerMusicKind, keyof typeof PUZZLER_MUSIC> = {
  rules: "rules",
  conversation: "conversation",
  play: "play",
  results: "results",
};

/** Only the visible moment selects the score; latest match status or standings are not inputs. */
export function puzzlerMusic(
  gameId: string,
  moment: Pick<SceneMoment, "scene"> | null | undefined,
): MusicSection | null {
  if (!moment) return null;
  const track = TRACK_BY_KIND[moment.scene.kind];
  if (!track) return null;
  const isResults = track === "results";
  return {
    key: `${gameId}:${track}`,
    ...PUZZLER_MUSIC[track],
    repeat: !isResults,
    continueAtEnd: isResults,
  };
}
