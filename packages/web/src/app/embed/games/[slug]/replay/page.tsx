import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  buildCanonicalReplayUrl,
  isEmbedPlayableStatus,
  parseEmbedTheme,
  parseExtraEmbedOrigins,
  type EmbedSearchParams,
} from "@/lib/embed-contract";
import {
  buildEmbedReplayMetadata,
  canonicalEmbedOrigin,
  loadEmbedGame,
  loadEmbedReplayState,
} from "@/lib/embed-game-loader";
import { EmbedReplayShell } from "@/components/watch/embed-replay-shell";
import { EmbedEmptyState } from "@/components/watch/embed-empty-state";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  return buildEmbedReplayMetadata(slug);
}

export default async function EmbedGameReplayPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<EmbedSearchParams>;
}) {
  const [{ slug }, search] = await Promise.all([params, searchParams]);
  const fallbackTheme = parseEmbedTheme(search.theme);
  const game = await loadEmbedGame(slug);
  if (!game) {
    notFound();
  }

  const origin = canonicalEmbedOrigin();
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
      cutsMode={loaded.parsed.cutsMode}
      initialCutId={loaded.matchedCut?.id}
      initialCuts={loaded.initialCuts}
      startSequence={loaded.startSequence}
      startCursor={loaded.startCursor}
      startStep={loaded.startStep}
      startCue={loaded.startCue}
      canonicalOrigin={origin}
      extraAllowedOrigins={parseExtraEmbedOrigins(process.env.EMBED_FRAME_ANCESTORS)}
      embedSurface="web"
    />
  );
}
