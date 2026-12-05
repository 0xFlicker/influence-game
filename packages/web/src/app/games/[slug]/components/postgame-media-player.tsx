"use client";
import { HouseShareButton } from "@/components/house-share-button";
import Link from "next/link";
import { gameHref, gameTrailerHref } from "@/lib/game-links";
import type { PublicPostgameMediaResponse } from "@/lib/api";
type ReadyPostgameMedia = Extract<PublicPostgameMediaResponse, { status: "ready" }>;

export function PostgameMediaPlayer({
  gameId,
  media,
  titleAs = "h2",
  dedicatedPage = false,
  publicGame,
}: {
  gameId: string;
  media: ReadyPostgameMedia;
  titleAs?: "h1" | "h2";
  dedicatedPage?: boolean;
  publicGame: boolean;
}) {
  const Title = titleAs;
  const shareHref = publicGame ? gameTrailerHref(gameId) : gameHref(gameId);
  return (
    <section
      className="overflow-hidden rounded-lg border border-white/10 bg-white/[0.04]"
      aria-labelledby="postgame-trailer-title"
      data-testid="postgame-media-player"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-4 sm:px-5">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-[0.16em] text-white/35">
            House Highlights trailer
          </div>
          <Title id="postgame-trailer-title" className={`mt-1 font-semibold text-white ${dedicatedPage ? "text-2xl sm:text-3xl" : "text-lg"}`}>
            {media.preview.title}
          </Title>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-white/55">
            {media.preview.description}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {!dedicatedPage && publicGame && <Link href={shareHref} className="text-sm font-medium text-red-100 underline decoration-red-100/40 underline-offset-4 hover:decoration-red-100">
            Watch trailer page
          </Link>}
          <HouseShareButton href={shareHref} label="Share trailer" title={media.preview.title} text={media.preview.description} />
        </div>
      </div>

      <video
        className="block aspect-video w-full bg-black"
        controls
        preload="metadata"
        crossOrigin="anonymous"
        playsInline
        poster={media.poster.url}
        aria-label={`${media.preview.title} trailer`}
      >
        <source src={media.video.url} type={media.video.contentType} />
        <track
          kind="captions"
          src={media.captions.url}
          srcLang={media.captions.language}
          label={media.captions.label}
        />
        Your browser does not support video playback.
      </video>


    </section>
  );
}
