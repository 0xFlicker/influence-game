"use client";
import { GameEpisode } from "@/components/games/game-episode";
import { GameSiteEntry } from "@/components/games/game-site-entry";
import { GameEntryError, GameEntryLoading } from "@/components/games/game-entry-loading";
import { HouseShareButton } from "@/components/house-share-button";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import {
  getEpisodePreview,
  getGame,
  isDatabaseWakingError,
  type EpisodePreview,
  type GameDetail,
  type PublicPostgameMediaResponse,
} from "@/lib/api";
import { gameHref, gameHighlightsHref, gameReplayHref, gameResultsHref } from "@/lib/game-links";
import { consumeEpisodePlayback } from "@/lib/episode-media";
import { gameDisplayName } from "@/lib/game-identity";
import { useAuth } from "@/hooks/use-auth";
import { EpisodeArtwork, EpisodeTrailer, episodeFallbackFrames } from "./episode-preview";
import { GamePreShow, gamePreShowJoinState } from "./[slug]/components/game-pre-show";

const GameViewer = dynamic(() => import("./[slug]/game-viewer").then(module => module.GameViewer), { loading: () => <GameEntryLoading /> });

function InfluenceLobby({ initialGame }: { initialGame: GameDetail }) {
  const [game, setGame] = useState(initialGame);
  const { account } = useAuth();
  useEffect(() => { setGame(initialGame); }, [initialGame]);
  if (game.status !== "waiting") return <GameViewer gameId={game.slug} initialGame={game} />;
  return <GameSiteEntry createAgentHref={gamePreShowJoinState(game, account).createHref}>
    <GamePreShow game={game} onGameUpdated={setGame} />
  </GameSiteEntry>;
}

function isTransientPreview(preview: EpisodePreview | undefined): boolean {
  if (!preview) return true;
  if (preview.episode.status === "queued" || preview.episode.status === "generating") return true;
  return (
    preview.media.status === "waiting_inputs"
    || preview.media.status === "queued"
    || preview.media.status === "rendering"
  );
}

export function EpisodeLanding({
  slug,
  initialGame,
  initialPreview,
  initialMedia,
}: {
  slug: string;
  initialGame?: GameDetail;
  initialPreview?: EpisodePreview;
  initialMedia?: PublicPostgameMediaResponse;
}) {
  const [game, setGame] = useState(initialGame);
  const [preview, setPreview] = useState<EpisodePreview | null>(initialPreview ?? null);
  const [gameError, setGameError] = useState(false);
  const [gameErrorWaking, setGameErrorWaking] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [previewError, setPreviewError] = useState(false);
  const [mediaPlaybackError, setMediaPlaybackError] = useState(false);
  const intent = useRef<boolean | null>(null);
  const [autoplay, setAutoplay] = useState(false);

  useEffect(() => {
    if (intent.current === null) intent.current = consumeEpisodePlayback(slug);
    setAutoplay(intent.current);
    if (initialGame?.status === "waiting" || (initialGame?.status === "completed" && attempt === 0)) {
      setGame(initialGame);
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]);
    void getGame(slug, signal).then(value => {
      if (!controller.signal.aborted) {
        setGame(value);
        setGameError(false);
        setGameErrorWaking(false);
      }
    }, err => {
      if (!controller.signal.aborted) {
        setGameError(true);
        setGameErrorWaking(isDatabaseWakingError(err));
      }
    });
    return () => controller.abort();
  }, [slug, initialGame, attempt]);

  const showEpisode = !!game && game.status !== "waiting";
  useEffect(() => {
    if (!showEpisode) return;
    if (initialPreview && !isTransientPreview(initialPreview)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loadPreview = () => {
      void getEpisodePreview(slug).then(value => {
        if (!active) return;
        setPreview(value);
        setPreviewError(false);
        if (
          value.media.status === "queued"
          || value.media.status === "rendering"
          || value.media.status === "waiting_inputs"
        ) {
          timer = setTimeout(loadPreview, 10_000);
        }
      }, () => {
        if (active) setPreviewError(true);
      });
    };
    loadPreview();
    return () => { active = false; clearTimeout(timer); };
  }, [slug, showEpisode, initialPreview]);

  if (!game) return gameError ? <GameEntryError waking={gameErrorWaking} onRetry={() => {
    setGameError(false);
    setGameErrorWaking(false);
    setAttempt(value => value + 1);
  }} /> : <GameEntryLoading />;
  if (game.status === "waiting") return <InfluenceLobby initialGame={game} />;

  const summary = { ...game, playerCount: game.players.length, episode: preview?.episode ?? game.episode };
  const title = gameDisplayName(summary);
  const description = summary.episode?.description ?? "Watch the House trailer, replay the game unspoiled, or inspect the full results.";
  const frames = preview?.frames.length ? preview.frames : episodeFallbackFrames(summary);
  const activeMedia = preview?.media ?? initialMedia;
  const readyMedia = activeMedia?.status === "ready" && !mediaPlaybackError ? activeMedia : null;
  const preparingTrailer =
    !readyMedia
    && game.status === "completed"
    && (activeMedia?.status === "queued" || activeMedia?.status === "rendering");

  const notice = previewError || gameError ? (
    <p role="status" className="episode-status-notice">
      Preview unavailable. The game viewing options are still available.
    </p>
  ) : mediaPlaybackError ? (
    <p role="status" className="episode-status-notice">
      Trailer playback hit a snag.{" "}
      <button type="button" className="underline underline-offset-4 hover:text-white" onClick={() => setMediaPlaybackError(false)}>
        Try video again
      </button>
    </p>
  ) : preparingTrailer ? (
    <p role="status" className="episode-status-notice">
      House Highlights trailer is being prepared for this completed game.
    </p>
  ) : undefined;

  return (
    <GameSiteEntry>
      <GameEpisode
        gameKind="influence"
        eyebrow={`${game.season?.name ?? "Influence"}${summary.episode?.episodeNumber ? ` · Episode ${summary.episode.episodeNumber}` : ""} · ${game.status === "in_progress" ? "Live" : game.status}`}
        title={title}
        description={description}
        media={readyMedia ? (
          <EpisodeTrailer
            media={readyMedia}
            title={title}
            autoplay={autoplay}
            onError={() => setMediaPlaybackError(true)}
          />
        ) : (
          <EpisodeArtwork title={title} frames={frames} />
        )}
        notice={notice}
        share={
          <HouseShareButton
            href={gameHref(game.slug)}
            label={readyMedia ? "Share trailer" : "Share game"}
            title={title}
            text={description}
          />
        }
        actions={
          <>
            <Link className="influence-button-primary" href={gameReplayHref(slug)}>
              {game.status === "in_progress" ? "Watch live" : "Watch Replay"}
            </Link>
            <Link className="influence-button-secondary" href={gameResultsHref(slug)}>
              See Results
            </Link>
            {game.status === "completed" && (
              <Link className="influence-button-secondary" href={gameHighlightsHref(slug)}>
                House Highlights
              </Link>
            )}
          </>
        }
        information={
          <p>
            Code words: {game.slug} · {game.players.length} Agents · {game.modelLabel} · Round {game.currentRound}/{game.maxRounds} · {game.currentPhase}
          </p>
        }
      />
    </GameSiteEntry>
  );
}
