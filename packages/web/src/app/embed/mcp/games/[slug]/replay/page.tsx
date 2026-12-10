import { Suspense } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  buildCanonicalReplayUrl,
  isEmbedPlayableStatus,
  parseEmbedTheme,
  type EmbedSearchParams,
  type EmbedTheme,
} from "@/lib/embed-contract";
import {
  canonicalEmbedOrigin,
  loadEmbedGame,
  loadEmbedReplayState,
} from "@/lib/embed-game-loader";
import { isServerDatabaseWakingError } from "@/lib/server-api";
import { EmbedReplayShell } from "@/components/watch/embed-replay-shell";
import { EmbedEmptyState } from "@/components/watch/embed-empty-state";
import { EmbedLoadingState } from "@/components/watch/embed-loading-state";
import { EmbedRetryState } from "@/components/watch/embed-retry-state";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Replay — The House",
  robots: { index: false, follow: false },
};

async function McpEmbedGameReplayContent({
  slug,
  search,
  fallbackTheme,
}: {
  slug: string;
  search: EmbedSearchParams;
  fallbackTheme: EmbedTheme;
}) {
  const origin = canonicalEmbedOrigin();
  let game;
  try {
    game = await loadEmbedGame(slug);
  } catch (error) {
    if (isServerDatabaseWakingError(error)) {
      return (
        <EmbedRetryState
          waking
          theme={fallbackTheme}
          canonicalHref={`${origin}/games/${encodeURIComponent(slug)}`}
          canonicalLabel="Open on The House ↗"
        />
      );
    }
    throw error;
  }

  if (!game) {
    notFound();
  }

  const canonicalFallbackHref = buildCanonicalReplayUrl(origin, game.slug, game.gameKind);

  if (!isEmbedPlayableStatus(game.status)) {
    return (
      <EmbedEmptyState
        eyebrow={game.gameKind === "werewolf" ? "Werewolf · The House" : "Influence · The House"}
        title="Replay not ready yet"
        description="This match has not started yet. Check back once gameplay begins."
        theme={fallbackTheme}
        canonicalHref={`${origin}/games/${encodeURIComponent(game.slug)}`}
        canonicalLabel="Open on The House ↗"
      />
    );
  }

  let loaded;
  try {
    loaded = await loadEmbedReplayState(game, search);
  } catch (error) {
    return (
      <EmbedEmptyState
        role="alert"
        eyebrow={game.gameKind === "werewolf" ? "Werewolf · The House" : "Influence · The House"}
        title="Invalid replay link"
        description={error instanceof Error ? error.message : "This replay link has an unsupported parameter."}
        theme={fallbackTheme}
        canonicalHref={canonicalFallbackHref}
        canonicalLabel="Watch on The House ↗"
      />
    );
  }

  return (
    <EmbedReplayShell
      game={game}
      initialAudience={loaded.parsed.audience}
      initialTheme={loaded.parsed.theme}
      initialView={loaded.parsed.view}
      chromeMode={loaded.parsed.chromeMode}
      cutsMode={loaded.parsed.cutsMode}
      initialCutId={loaded.matchedCut?.id}
      initialCuts={loaded.initialCuts}
      startSequence={loaded.startSequence}
      startCursor={loaded.startCursor}
      startStep={loaded.startStep}
      startCue={loaded.startCue}
      canonicalOrigin={origin}
      extraAllowedOrigins={[]}
      embedSurface="mcp"
    />
  );
}

export default async function McpEmbedGameReplayPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<EmbedSearchParams>;
}) {
  const [{ slug }, search] = await Promise.all([params, searchParams]);
  const fallbackTheme = parseEmbedTheme(search.theme);

  return (
    <Suspense fallback={<EmbedLoadingState theme={fallbackTheme} />}>
      <McpEmbedGameReplayContent
        slug={slug}
        search={search}
        fallbackTheme={fallbackTheme}
      />
    </Suspense>
  );
}
