import type { Metadata } from "next";
import { parseReplayAudience } from "@influence/engine/game-links";
import {
  parseEmbedTheme,
  parseEmbedView,
  parseFeaturedSlugsParam,
  type EmbedGameKind,
  type EmbedSearchParams,
} from "@/lib/embed-contract";
import { canonicalEmbedOrigin } from "@/lib/embed-game-loader";
import { loadFeaturedEmbedMatches } from "@/lib/embed-featured-loader";
import { EmbedFeaturedShell } from "@/components/watch/embed-featured-shell";
import { EmbedEmptyState } from "@/components/watch/embed-empty-state";
import { EmbedRetryState } from "@/components/watch/embed-retry-state";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Featured Replays — The House",
  robots: { index: false, follow: false },
};

export default async function McpEmbedFeaturedPage({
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
  const origin = canonicalEmbedOrigin();

  const result = await loadFeaturedEmbedMatches({
    requestedSlugs,
    gameFilter,
    werewolfAudience,
  });

  if (result.status === "waking" || result.status === "error") {
    return (
      <EmbedRetryState
        waking={result.status === "waking"}
        theme={theme}
        canonicalHref={`${origin}/games`}
        canonicalLabel="Browse The House ↗"
      />
    );
  }

  if (result.status === "empty") {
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

  return (
    <EmbedFeaturedShell
      matches={result.matches}
      initialTheme={theme}
      initialView={view}
      initialFilter={gameFilter}
      canonicalOrigin={origin}
      extraAllowedOrigins={[]}
      embedSurface="mcp"
    />
  );
}
