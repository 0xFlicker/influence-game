import { notFound } from "next/navigation";
import { HouseGameEntry, type HouseGameEntryProps } from "@/components/games/house-game-entry";
import type { EpisodePreview, PublicPostgameMediaResponse } from "@/lib/api";
import {
  getServerEpisodePreview,
  getServerGame,
  getServerGameMetadata,
  getServerPostgameMediaCached,
  getServerWerewolfLobby,
  ServerApiError,
} from "@/lib/server-api";
import { buildTrailerVideoObject, serializeJsonLd } from "@/lib/trailer-seo";

const bootstrapOptions = (): RequestInit => ({ signal: AbortSignal.timeout(1500) });

export async function HouseGameRoute(props: Omit<HouseGameEntryProps, "identity" | "initialStatus">) {
  let metadata;
  try {
    metadata = await getServerGameMetadata(props.slug);
  } catch (error) {
    return <HouseGameEntry {...props} initialStatus={error instanceof ServerApiError ? error.status : 503} />;
  }
  const identity = {
    id: metadata.id,
    slug: metadata.slug,
    gameKind: metadata.gameKind,
    visibility: metadata.visibility,
  };

  if (identity.gameKind === "werewolf") {
    if (props.startSequence !== undefined) notFound();
    let initialWerewolfLobby;
    let initialPostgameMedia: PublicPostgameMediaResponse | undefined;
    if (props.mode === "entry") {
      const [lobbyResult, mediaResult] = await Promise.allSettled([
        getServerWerewolfLobby(identity.slug, bootstrapOptions()),
        metadata.status === "completed"
          ? getServerPostgameMediaCached(identity.slug)
          : Promise.resolve(undefined),
      ]);
      if (lobbyResult.status === "fulfilled") {
        initialWerewolfLobby = lobbyResult.value;
      } else {
        console.error("[HouseEntry] Werewolf lobby preparation failed", lobbyResult.reason);
      }
      if (mediaResult.status === "fulfilled") {
        initialPostgameMedia = mediaResult.value;
      }
    }
    const videoObject =
      props.mode === "entry"
      && metadata.status === "completed"
      && metadata.visibility === "public"
      && initialPostgameMedia?.status === "ready"
        ? buildTrailerVideoObject({
            slug: identity.slug,
            gameKind: "werewolf",
            gameTitle: initialWerewolfLobby?.episode?.title ?? metadata.title,
            media: initialPostgameMedia,
          })
        : null;
    const entry = (
      <HouseGameEntry
        {...props}
        identity={identity}
        initialWerewolfLobby={initialWerewolfLobby}
        initialPostgameMedia={initialPostgameMedia}
      />
    );
    return videoObject ? (
      <>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(videoObject) }}
        />
        {entry}
      </>
    ) : entry;
  }

  let initialGame;
  let initialPreview: EpisodePreview | undefined;
  let initialPostgameMedia: PublicPostgameMediaResponse | undefined;
  if (props.mode !== "highlights" && props.mode !== "replay") {
    const shouldFetchEpisode = props.mode === "entry" && metadata.status === "completed";
    const [gameResult, previewResult] = await Promise.allSettled([
      getServerGame(identity.slug, bootstrapOptions()),
      shouldFetchEpisode
        ? getServerEpisodePreview(identity.slug, bootstrapOptions())
        : Promise.resolve(undefined),
    ]);
    if (gameResult.status === "fulfilled") {
      initialGame = gameResult.value;
    } else {
      console.error("[HouseEntry] Game preparation failed", gameResult.reason);
    }
    if (previewResult.status === "fulfilled") {
      initialPreview = previewResult.value;
    } else if (shouldFetchEpisode && metadata.visibility === "public") {
      try {
        initialPostgameMedia = await getServerPostgameMediaCached(identity.slug);
      } catch {
        // Client EpisodeLanding will retry loading the episode preview.
      }
    }
  }

  const readyMedia =
    initialPreview?.media.status === "ready"
      ? initialPreview.media
      : initialPostgameMedia?.status === "ready"
        ? initialPostgameMedia
        : undefined;
  const videoObject =
    props.mode === "entry"
    && metadata.status === "completed"
    && metadata.visibility === "public"
    && readyMedia
      ? buildTrailerVideoObject({
          slug: identity.slug,
          gameKind: "influence",
          gameTitle: initialPreview?.episode?.title ?? initialGame?.episode?.title ?? metadata.title,
          media: readyMedia,
        })
      : null;

  const entry = (
    <HouseGameEntry
      {...props}
      identity={identity}
      initialGame={initialGame}
      initialPreview={initialPreview}
      initialPostgameMedia={initialPostgameMedia}
    />
  );
  return videoObject ? (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(videoObject) }}
      />
      {entry}
    </>
  ) : entry;
}
