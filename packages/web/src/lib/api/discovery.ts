import { isOrdinaryGameKind } from "@influence/engine/game-availability";
import type { EpisodeCast } from "./media";
import { anonymousApiFetch } from "./transport";

export interface RecentlyFinishedGame {
  id: string;
  slug: string;
  gameKind: "influence" | "werewolf";
  completedAt: string;
  title: string;
  cast: EpisodeCast[];
}

export async function listRecentlyFinishedGames(signal?: AbortSignal): Promise<RecentlyFinishedGame[]> {
  const games = await anonymousApiFetch<RecentlyFinishedGame[]>("/api/games/recently-finished", { signal });
  return games.filter(game => isOrdinaryGameKind(game.gameKind));
}

export interface HomepageSceneBeat {
  id: string;
  speakerId: string;
  speakerName: string;
  thinking: string | null;
  speech: string;
  audioUrl: string | null;
  thinkingAudioUrl?: string | null;
}

export interface HomepageHeadRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HomepageSceneActor {
  playerId: string;
  name: string;
  avatarUrl: string | null;
  cutoutUrl: string | null;
  personaKey: string | null;
  headRectangle?: HomepageHeadRectangle | null;
}

export interface HomepageCuratedScene {
  id: string;
  gameId: string;
  gameSlug: string;
  gameKind: "influence" | "werewolf";
  gameTitle: string;
  cutTitle: string;
  phaseLabel: string;
  replayHref: string;
  completedAt: string;
  backdropUrl: string;
  actors: HomepageSceneActor[];
  beats: HomepageSceneBeat[];
}

export interface PublicHomepageScenesSnapshot {
  schemaVersion: 2;
  generatedAt: string;
  influence: HomepageCuratedScene[];
  werewolf: HomepageCuratedScene[];
}

export async function getHomepageScenes(signal?: AbortSignal): Promise<PublicHomepageScenesSnapshot> {
  return anonymousApiFetch<PublicHomepageScenesSnapshot>("/api/homepage/scenes", { signal });
}
