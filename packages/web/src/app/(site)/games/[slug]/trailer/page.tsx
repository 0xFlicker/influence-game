import { cache } from "react";
import Link from "next/link";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PostgameMediaPlayer } from "@/app/games/[slug]/components/postgame-media-player";
import { gameHref, gameTrailerHref } from "@/lib/game-links";
import { getServerGameMetadata, getServerPostgameMedia, ServerApiError } from "@/lib/server-api";

interface Props {
  params: Promise<{ slug: string }>;
}

const trailerPageData = cache(async (slug: string) => {
  let game;
  try {
    game = await getServerGameMetadata(slug);
  } catch (error) {
    if (error instanceof ServerApiError && error.status === 404) return null;
    throw error;
  }
  if (game.status !== "completed" || game.visibility !== "public") return null;

  let media;
  try {
    media = await getServerPostgameMedia(game.slug, { cache: "no-store", credentials: "omit" });
  } catch (error) {
    if (error instanceof ServerApiError && error.status === 404) return null;
    throw error;
  }
  if (media.status !== "ready") return null;
  return { game, media };
});

function durationIso8601(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  let milliseconds = Math.round(seconds * 1_000);
  const hours = Math.floor(milliseconds / 3_600_000);
  milliseconds %= 3_600_000;
  const minutes = Math.floor(milliseconds / 60_000);
  milliseconds %= 60_000;
  const wholeSeconds = Math.floor(milliseconds / 1_000);
  const fraction = String(milliseconds % 1_000).padStart(3, "0").replace(/0+$/, "");
  const duration = [
    hours ? `${hours}H` : "",
    minutes ? `${minutes}M` : "",
    wholeSeconds || fraction || (!hours && !minutes) ? `${wholeSeconds}${fraction ? `.${fraction}` : ""}S` : "",
  ].join("");
  return `PT${duration}`;
}

function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const data = await trailerPageData((await params).slug);
  if (!data) return { robots: { index: false, follow: false } };

  const { game, media } = data;
  const canonical = gameTrailerHref(game.slug);
  const title = `${media.preview.title} trailer — The House`;
  const description = media.preview.description;
  const poster = {
    url: media.poster.url,
    alt: media.poster.altText,
  };

  return {
    title,
    description,
    alternates: { canonical },
    robots: { index: true, follow: true },
    openGraph: {
      title,
      description,
      url: canonical,
      siteName: "The House",
      type: "video.other",
      images: [poster],
      videos: [{
        url: media.video.url,
        secureUrl: media.video.url,
        type: media.video.contentType,
        width: media.video.width,
        height: media.video.height,
      }],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: [media.poster.url],
    },
  };
}

export default async function TrailerWatchPage({ params }: Props) {
  const data = await trailerPageData((await params).slug);
  if (!data) notFound();

  const { game, media } = data;
  const duration = durationIso8601(media.durationSeconds);
  const videoObject = {
    "@context": "https://schema.org",
    "@type": "VideoObject",
    name: media.preview.title,
    description: media.preview.description,
    thumbnailUrl: [media.poster.url],
    uploadDate: media.publishedAt,
    ...(duration ? { duration } : {}),
    contentUrl: media.video.url,
  };

  return (
    <main className="mx-auto w-full max-w-6xl px-4 pb-16 pt-8 sm:px-6 sm:pt-12" data-testid="trailer-watch-page">
      <div className="mx-auto max-w-5xl">
        <PostgameMediaPlayer gameId={game.slug} media={media} titleAs="h1" dedicatedPage publicGame />
        <p className="mt-5 text-sm text-white/60">
          From <Link className="font-medium text-white underline decoration-white/30 underline-offset-4 hover:decoration-white" href={gameHref(game.slug)}>{game.title}</Link>
        </p>
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(videoObject) }} />
      </div>
    </main>
  );
}
