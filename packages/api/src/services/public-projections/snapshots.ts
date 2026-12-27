import type { HouseGameKind } from "@influence/engine/game-availability";
import type { GameSeasonIdentity } from "../../lib/game-season.js";
import type { PublicGamesPageResult } from "../../routes/public-games-page.js";
import { readChampionship } from "../championships.js";
import { getRedactedKernelHealth } from "../game-kernel-health.js";
import type { PublicPostgameTrailerIndexItem } from "../postgame-media.js";
import {
  type PublicSeasonIdentity,
  type PublicSeasonDashboard,
  readSeasonEnrollment,
} from "../season-read-model.js";

// ---------------------------------------------------------------------------
// Projection document shapes
// ---------------------------------------------------------------------------

export interface PublicSeasonsIndexSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  seasons: PublicSeasonIdentity[];
}

export interface PublicPostgameTrailersIndexSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  trailers: PublicPostgameTrailerIndexItem[];
}

export type PublicSeasonDashboardWithEnrollment = PublicSeasonDashboard & {
  enrollment: Awaited<ReturnType<typeof readSeasonEnrollment>>;
};

export interface PublicSeasonGameSummary {
  id: string;
  slug: string;
  gameKind: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export type PublicChampionshipSnapshot = NonNullable<
  Awaited<ReturnType<typeof readChampionship>>
>;

export interface PublicQueueSnapshot {
  acceptingSeasonId: string | null;
  count: number;
  nextDrawAt: string;
  nextGameTime: string;
  todayGame: {
    id: string;
    slug: string;
    status: string;
    season?: GameSeasonIdentity;
    kernelHealth?: Awaited<ReturnType<typeof getRedactedKernelHealth>>;
  } | null;
}

export interface PublicSeasonBundleSnapshot {
  schemaVersion: 2;
  generatedAt: string;
  /** Earliest future admissionStartsAt / admissionClosesAt boundary among active seasons; null if none. */
  admissionBoundaryAt: string | null;
  seasons: PublicSeasonIdentity[];
  selectedSlug: string | null;
  dashboard: PublicSeasonDashboardWithEnrollment | null;
  games: PublicSeasonGameSummary[];
  /** Cursor for fetching additional season games beyond the default 24-game bundle page; omitted on legacy snapshots. */
  gamesNextCursor?: string | null;
  championships: PublicChampionshipSnapshot[];
  publicQueue: PublicQueueSnapshot;
}

export interface PublicGamesOverviewSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  seasons: PublicSeasonIdentity[];
  pages: Record<string, PublicGamesPageResult>;
}

export interface PublicRecentlyFinishedGameSnapshot {
  id: string;
  slug: string;
  gameKind: HouseGameKind;
  completedAt: string | null;
  title: string;
  cast: Array<{
    id: string;
    name: string;
    avatarUrl: string | null;
    personaKey: string | null;
  }>;
}

export interface PublicRecentlyFinishedSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  games: PublicRecentlyFinishedGameSnapshot[];
}

export interface PublicGameEntryMetadataSnapshot {
  schemaVersion: 1;
  generatedAt: string;
  id: string;
  slug: string;
  gameKind: HouseGameKind;
  status: string;
  visibility: "public" | "unlisted";
  title: string;
  description: string;
  coverUrl: string | null;
  /** Opening cast (top 4) for social share cards; optional for backwards compatibility with earlier snapshots. */
  cast?: Array<{ id: string; name: string }>;
}
