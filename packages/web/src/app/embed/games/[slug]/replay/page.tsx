import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { HouseCutsResponse } from "@influence/engine/house-cuts/publication";
import { serverApiFetch, ServerApiError } from "@/lib/server-api";
import type { PlayerCardMetadataGame } from "@/lib/player-card";
import {
  buildCanonicalReplayUrl,
  parseCutReplayTarget,
  parseEmbedReplayParams,
  parseEmbedTheme,
  parseExtraEmbedOrigins,
  type EmbedSearchParams,
} from "@/lib/embed-contract";
import { EmbedReplayShell } from "@/components/watch/embed-replay-shell";
import { EmbedEmptyState } from "@/components/watch/embed-empty-state";

export const dynamic = "force-dynamic";

function canonicalOrigin(): string {
  const configured = process.env.WEB_BASE_URL?.trim();
  return configured ? configured.replace(/\/+$/, "") : "https://thehouse.game";
}

async function loadPublicEmbedGame(slug: string): Promise<PlayerCardMetadataGame | null> {
  try {
    const game = await serverApiFetch<PlayerCardMetadataGame>(
      `/api/game-entries/${encodeURIComponent(slug)}/card?view=metadata`,
      { cache: "no-store" },
    );
    if (game.visibility !== "public") return null;
    return game;
  } catch (error) {
    if (error instanceof ServerApiError && [401, 403, 404].includes(error.status)) {
      return null;
    }
    throw error;
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  try {
    const game = await loadPublicEmbedGame(slug);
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

export default async function EmbedGameReplayPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<EmbedSearchParams>;
}) {
  const [{ slug }, search] = await Promise.all([params, searchParams]);
  const fallbackTheme = parseEmbedTheme(search.theme);
  const game = await loadPublicEmbedGame(slug);
  if (!game) {
    notFound();
  }

  const origin = canonicalOrigin();
  const canonicalFallbackHref = buildCanonicalReplayUrl(origin, game.slug, game.gameKind);

  if (game.status !== "completed") {
    return (
      <EmbedEmptyState
        eyebrow={game.gameKind === "werewolf" ? "Werewolf · The House" : "Influence · The House"}
        title="Replay not ready yet"
        description="Only completed public matches can be watched inside this embed."
        theme={fallbackTheme}
        canonicalHref={`${origin}/games/${encodeURIComponent(game.slug)}`}
        canonicalLabel="Open on The House ↗"
      />
    );
  }

  let parsed;
  try {
    parsed = parseEmbedReplayParams(search, game.gameKind);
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

  let cutsResponse: HouseCutsResponse | null = null;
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

  return (
    <EmbedReplayShell
      game={game}
      initialAudience={parsed.audience}
      initialTheme={parsed.theme}
      initialView={parsed.view}
      cutsMode={parsed.cutsMode}
      initialCutId={matchedCut?.id}
      initialCuts={initialCuts}
      startSequence={startSequence}
      startCursor={startCursor}
      startStep={parsed.startStep}
      startCue={startCue}
      canonicalOrigin={origin}
      extraAllowedOrigins={parseExtraEmbedOrigins(process.env.EMBED_FRAME_ANCESTORS)}
    />
  );
}
