import type { Metadata } from "next";
import type { HouseCutsResponse } from "@influence/engine/house-cuts/publication";
import { parseReplayAudience } from "@influence/engine/game-links";
import { serverApiFetch } from "@/lib/server-api";
import type { PlayerCardGame } from "@/lib/player-card";
import { decodePagedGamesPage, type PagedGameItem } from "@/lib/paged-games";
import {
  parseEmbedTheme,
  parseEmbedView,
  parseExtraEmbedOrigins,
  parseFeaturedSlugsParam,
  type EmbedAudience,
  type EmbedGameKind,
  type EmbedSearchParams,
} from "@/lib/embed-contract";
import { EmbedFeaturedShell, type FeaturedEmbedMatch } from "@/components/watch/embed-featured-shell";
import { EmbedEmptyState } from "@/components/watch/embed-empty-state";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Featured Replays — The House",
  robots: { index: false, follow: false },
};

function canonicalOrigin(): string {
  const configured = process.env.WEB_BASE_URL?.trim();
  return configured ? configured.replace(/\/+$/, "") : "https://thehouse.game";
}

async function fetchPublicCard(slug: string): Promise<PlayerCardGame | null> {
  try {
    const card = await serverApiFetch<PlayerCardGame>(
      `/api/game-entries/${encodeURIComponent(slug)}/card`,
      { cache: "no-store", signal: AbortSignal.timeout(4000) },
    );
    if (card.visibility !== "public" || card.status !== "completed") return null;
    return card;
  } catch {
    return null;
  }
}

async function fetchPublicCompletedByKind(kind: EmbedGameKind, limit: number): Promise<PagedGameItem[]> {
  try {
    const raw = await serverApiFetch<unknown>(
      `/api/public-games/page?kind=${kind}&status=completed&limit=${limit}`,
      { cache: "no-store", signal: AbortSignal.timeout(4000) },
    );
    return decodePagedGamesPage(raw).items;
  } catch {
    return [];
  }
}

async function fetchCutsForMatch(slug: string, audience: EmbedAudience) {
  try {
    const res = await serverApiFetch<HouseCutsResponse>(
      `/api/games/${encodeURIComponent(slug)}/cuts?audience=${encodeURIComponent(audience)}`,
      { cache: "no-store", signal: AbortSignal.timeout(3000) },
    );
    return res.publication?.cuts ?? [];
  } catch {
    return [];
  }
}

export default async function EmbedFeaturedPage({
  searchParams,
}: {
  searchParams: Promise<EmbedSearchParams>;
}) {
  const search = await searchParams;
  const theme = parseEmbedTheme(search.theme);
  const view = parseEmbedView(search.view);
  const gameFilter: "all" | EmbedGameKind =
    search.game === "influence" || search.game === "werewolf" ? search.game : "all";
  const parsedAudience = parseReplayAudience(search.audience);
  const werewolfAudience = parsedAudience === "omniscient" ? "omniscient" : "mystery";
  const requestedSlugs = parseFeaturedSlugsParam(search.slugs, 8);
  const origin = canonicalOrigin();

  let candidates: Array<{
    game: Pick<PlayerCardGame, "id" | "slug" | "gameKind" | "status" | "title">;
    castNames: string[];
  }> = [];

  if (requestedSlugs.length > 0) {
    const cards = await Promise.all(requestedSlugs.map(fetchPublicCard));
    candidates = cards
      .filter((card): card is PlayerCardGame => card !== null)
      .map(card => ({
        game: card,
        castNames: card.cast.map(member => member.name),
      }));
  } else {
    const [influenceItems, werewolfItems] = await Promise.all([
      gameFilter === "werewolf" ? Promise.resolve([]) : fetchPublicCompletedByKind("influence", 3),
      gameFilter === "influence" ? Promise.resolve([]) : fetchPublicCompletedByKind("werewolf", 3),
    ]);
    const interleaved: PagedGameItem[] = [];
    const maxLen = Math.max(influenceItems.length, werewolfItems.length);
    for (let i = 0; i < maxLen; i++) {
      if (influenceItems[i]) interleaved.push(influenceItems[i]!);
      if (werewolfItems[i]) interleaved.push(werewolfItems[i]!);
    }
    candidates = interleaved
      .filter(item => item.game.status === "completed")
      .slice(0, 6)
      .map(item => ({
        game: {
          id: item.game.id,
          slug: item.game.slug,
          gameKind: item.kind,
          status: item.game.status,
          title: item.game.episode?.title ?? item.game.slug,
        },
        castNames: (item.game.episode?.cast ?? []).map(member => member.name),
      }));
  }

  if (candidates.length === 0) {
    return (
      <EmbedEmptyState
        title="No featured replays available"
        description="Completed public Influence and Werewolf replays will appear here once ready."
        theme={theme}
        canonicalHref={`${origin}/games`}
        canonicalLabel="Browse The House ↗"
      />
    );
  }

  const matches: FeaturedEmbedMatch[] = await Promise.all(
    candidates.map(async candidate => {
      const audience: EmbedAudience =
        candidate.game.gameKind === "werewolf" ? werewolfAudience : "public";
      const cuts = await fetchCutsForMatch(candidate.game.slug, audience);
      return {
        game: candidate.game,
        castNames: candidate.castNames,
        audience,
        cuts,
      };
    }),
  );

  return (
    <EmbedFeaturedShell
      matches={matches}
      initialTheme={theme}
      initialView={view}
      initialFilter={gameFilter}
      canonicalOrigin={origin}
      extraAllowedOrigins={parseExtraEmbedOrigins(process.env.EMBED_FRAME_ANCESTORS)}
    />
  );
}
