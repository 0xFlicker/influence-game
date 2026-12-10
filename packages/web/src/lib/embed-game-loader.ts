import type { Metadata } from "next";
import type { HouseCutsResponse } from "@influence/engine/house-cuts/publication";
import { serverApiFetch, ServerApiError } from "@/lib/server-api";
import type { PlayerCardMetadataGame } from "@/lib/player-card";
import {
  isEmbedVisibleGame,
  parseCutReplayTarget,
  parseEmbedReplayParams,
  type EmbedSearchParams,
  type ParsedEmbedReplayParams,
} from "@/lib/embed-contract";
import type { PublishedHouseCut } from "@influence/engine/house-cuts/publication";

export function canonicalEmbedOrigin(): string {
  const configured = process.env.WEB_BASE_URL?.trim();
  return configured ? configured.replace(/\/+$/, "") : "https://thehouse.game";
}

/**
 * Loads a direct-slug embeddable game (`public` or `unlisted`). Hidden or unknown
 * games return `null` (handled as 404 by the route).
 */
export async function loadEmbedGame(slug: string): Promise<PlayerCardMetadataGame | null> {
  try {
    const game = await serverApiFetch<PlayerCardMetadataGame>(
      `/api/game-entries/${encodeURIComponent(slug)}/card?view=metadata`,
      { cache: "no-store" },
    );
    if (!isEmbedVisibleGame(game.visibility)) return null;
    return game;
  } catch (error) {
    if (error instanceof ServerApiError && [401, 403, 404].includes(error.status)) {
      return null;
    }
    throw error;
  }
}

export async function buildEmbedReplayMetadata(slug: string): Promise<Metadata> {
  try {
    const game = await loadEmbedGame(slug);
    if (!game) {
      return {
        title: "Replay unavailable — The House",
        robots: { index: false, follow: false },
      };
    }
    const kindLabel = game.gameKind === "werewolf" ? "Werewolf" : "Influence";
    return {
      title: `${game.title} — ${kindLabel} · The House`,
      robots: { index: false, follow: false },
    };
  } catch {
    return {
      title: "Replay — The House",
      robots: { index: false, follow: false },
    };
  }
}

export interface LoadedEmbedReplayState {
  parsed: ParsedEmbedReplayParams;
  initialCuts: PublishedHouseCut[];
  matchedCut?: PublishedHouseCut;
  startSequence?: number;
  startCursor?: number;
  startStep?: number;
  startCue?: string;
}

export async function loadEmbedReplayState(
  game: PlayerCardMetadataGame,
  search: EmbedSearchParams,
): Promise<LoadedEmbedReplayState> {
  const parsed = parseEmbedReplayParams(search, game.gameKind);
  let cutsResponse: HouseCutsResponse | null = null;
  if (game.status === "completed") {
    try {
      cutsResponse = await serverApiFetch<HouseCutsResponse>(
        `/api/games/${encodeURIComponent(game.slug)}/cuts?audience=${encodeURIComponent(parsed.audience)}`,
        {
          cache: "no-store",
          signal: AbortSignal.timeout(4000),
        },
      );
    } catch {
      cutsResponse = null;
    }
  }

  const initialCuts = cutsResponse?.publication?.cuts ?? [];
  const matchedCut = parsed.cutId
    ? initialCuts.find(cut => cut.id === parsed.cutId)
    : undefined;
  const cutTarget = matchedCut
    ? parseCutReplayTarget(matchedCut.replayHref, game.gameKind)
    : null;

  const startSequence =
    parsed.startSequence ?? (game.gameKind === "influence" ? cutTarget?.sequence : undefined);
  const startCursor =
    parsed.startCursor ?? (game.gameKind === "werewolf" ? cutTarget?.cursor : undefined);
  const startCue = parsed.share?.cue ?? cutTarget?.cue;

  return {
    parsed,
    initialCuts,
    matchedCut,
    startSequence,
    startCursor,
    startStep: parsed.startStep,
    startCue,
  };
}
