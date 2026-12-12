import { cache } from "react";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { fetchServerGameCard, getServerGameMetadata, getServerPostgameMediaCached, ServerApiError } from "./server-api";
import { gameHref } from "./game-links";
import { playerCardMetadata, resultsCardMetadata, type ReplaySearch } from "./player-card";
import { normalizePublicMediaUrl } from "./trailer-seo";

export const getPlayerCardGame = cache((slug: string) => fetchServerGameCard(slug));

async function cardOrigin(): Promise<string> {
  const origin = process.env.WEB_BASE_URL?.trim();
  if (origin) return origin;
  if (process.env.NODE_ENV === "production") return "https://thehouse.game";
  const request = await headers();
  return `${request.get("x-forwarded-proto") ?? "http"}://${request.get("host") ?? "localhost:3001"}`;
}

export async function getPlayerCardMetadata(
  slug: string,
  search: ReplaySearch = {},
  sequence?: string,
  options: { includeWatchVideo?: boolean } = {},
): Promise<Metadata> {
  try {
    const game = await getServerGameMetadata(slug);
    const metadata = playerCardMetadata(game, await cardOrigin(), search, sequence);
    if (!options.includeWatchVideo || game.status !== "completed" || game.visibility !== "public") {
      return metadata;
    }

    let media;
    try {
      media = await getServerPostgameMediaCached(game.slug);
    } catch {
      return metadata;
    }
    if (media.status !== "ready") return metadata;
    if (typeof media.publishedAt !== "string" || !Number.isFinite(Date.parse(media.publishedAt))) {
      return metadata;
    }
    const videoUrl = normalizePublicMediaUrl(media.video.url);
    const posterUrl = normalizePublicMediaUrl(media.poster.url);
    if (!videoUrl || !posterUrl) return metadata;

    const existingImages = Array.isArray(metadata.openGraph?.images)
      ? metadata.openGraph.images
      : metadata.openGraph?.images
        ? [metadata.openGraph.images]
        : [];

    return {
      ...metadata,
      robots: {
        index: true,
        follow: true,
        "max-image-preview": "large",
        "max-video-preview": -1,
      },
      openGraph: {
        ...metadata.openGraph,
        url: gameHref(game.slug),
        images: [
          ...existingImages,
          { url: posterUrl, alt: media.poster.altText },
        ],
        videos: [{
          url: videoUrl,
          secureUrl: videoUrl,
          type: media.video.contentType,
          width: media.video.width,
          height: media.video.height,
        }],
      },
    };
  } catch (error) {
    if (!(error instanceof ServerApiError && error.status === 404)) console.error("[PlayerCard] Metadata unavailable", error);
    return { title: "Replay — The House", description: "Watch the game in the House player.", robots: { index: false, follow: false }, twitter: { card: "summary", title: "The House" } };
  }
}

export async function getResultsCardMetadata(slug: string): Promise<Metadata> {
  try { return resultsCardMetadata(await getServerGameMetadata(slug), await cardOrigin()); }
  catch (error) {
    if (!(error instanceof ServerApiError && error.status === 404)) console.error("[ResultsCard] Metadata unavailable", error);
    return { title: "Results — The House", description: "View game results at The House.", robots: { index: false, follow: false } };
  }
}
