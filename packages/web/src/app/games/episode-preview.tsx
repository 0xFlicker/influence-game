"use client";

import { GameCard } from "@/components/games/game-card";
import Image from "next/image";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CastPreview } from "@/components/games/cast-preview";
import { getEpisodePreview, resolveApiUrl, type EpisodeFrame, type EpisodePreview, type GameSummary, type ReadyPostgameMediaResponse } from "@/lib/api";
import type { WerewolfGameSummary } from "@/lib/werewolf-api";
import { WEREWOLF_CARD_ART } from "@/lib/game-art";
import { gameHref, gameReplayHref, gameResultsHref } from "@/lib/game-links";
import { gameDisplayName } from "@/lib/game-identity";
import { episodeSoundEnabled, playEpisodeVideo, rememberEpisodeSound, requestEpisodePlayback } from "@/lib/episode-media";
import { formatDurationLabel } from "@/lib/trailer-seo";
import "./episodes.css";
import {WerewolfWatchChoices} from "@/components/games/werewolf/werewolf-watch-choices";
import { useCardWatchProgress } from "@/components/watch/watch-progress-context";
import { ProductionUpgradeModal } from "@/components/billing/production-upgrade-modal";
import { useHouseNextAction } from "@/components/cta/house-next-action-context";
import { useCanUpgradeMedia } from "@/hooks/use-can-upgrade-media";
import { isMediaUpgradeable } from "@/lib/production-upgrade-api";

type LibraryGame = GameSummary | WerewolfGameSummary;
const INFLUENCE_CARD_ART = "/house-highlights/generated/alliance-formation.jpg";

/** Cast pages are ordinary slideshow frames, including large public alliance groups. */
export function castSlideshowFrames(frames: EpisodeFrame[]): EpisodeFrame[] {
  return frames.flatMap(frame => {
    if (frame.kind !== "cast" || !frame.players || frame.players.length <= 4) return [frame];
    const pages: EpisodeFrame[] = [];
    for (let i = 0; i < frame.players.length; i += 4) pages.push({ ...frame, id: `${frame.id}:page:${i}`, players: frame.players.slice(i, i + 4) });
    return pages;
  });
}

export function episodeFallbackFrames(game: { episode?: Pick<NonNullable<GameSummary["episode"]>, "cast" | "coverUrl"> }): EpisodeFrame[] {
  const imageUrl = game.episode?.coverUrl ?? undefined;
  const cast = game.episode?.cast ?? [];
  const frames: EpisodeFrame[] = [];
  for (let i = 0; i < cast.length; i += 4) frames.push({ id: `cast:${i}`, kind: "cast", label: "Meet the cast", players: cast.slice(i, i + 4), imageUrl });
  if (!frames.length) frames.push({ id: "cover", kind: "scene", label: "The House presents", imageUrl });
  return frames;
}

export function EpisodeArtwork({ frames, title, backgroundUrl = INFLUENCE_CARD_ART }: { frames: EpisodeFrame[]; title: string; backgroundUrl?: string }) {
  const artwork = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [touchVisible, setTouchVisible] = useState(false);
  useEffect(() => {
    const element = artwork.current;
    if (!element) return;
    const touch = window.matchMedia("(hover: none), (pointer: coarse)");
    let visible = false;
    let scrolling = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => setTouchVisible(touch.matches && visible && !scrolling);
    const observer = new IntersectionObserver(([entry]) => { visible = !!entry?.isIntersecting; update(); });
    observer.observe(element);
    const onScroll = () => {
      scrolling = true; update();
      clearTimeout(timer);
      timer = setTimeout(() => { scrolling = false; update(); }, 200);
    };
    window.addEventListener("scroll", onScroll, true);
    touch.addEventListener("change", update);
    return () => { observer.disconnect(); clearTimeout(timer); window.removeEventListener("scroll", onScroll, true); touch.removeEventListener("change", update); };
  }, []);
  const active = hovered || touchVisible;
  const [frameId, setFrameId] = useState(() => frames.find(frame => frame.id.startsWith("cast:"))?.id ?? frames[0]?.id);
  const index = Math.max(0, frames.findIndex(frame => frame.id === frameId));
  const frame = frames[index];
  useEffect(() => {
    if (!active || frames.length < 2) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: ReturnType<typeof setInterval> | undefined;
    const update = () => {
      clearInterval(timer);
      if (!document.hidden && !motion.matches) timer = setInterval(() => {
        if (!document.hidden && !motion.matches) setFrameId(id => frames[(frames.findIndex(frame => frame.id === id) + 1) % frames.length]?.id);
      }, 4200);
    };
    update();
    document.addEventListener("visibilitychange", update);
    motion.addEventListener("change", update);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", update); motion.removeEventListener("change", update); };
  }, [active, frames]);
  return <div ref={artwork} className={`episode-artwork ${active ? "is-playing" : ""}`} aria-label={`${title} preview`}
    onPointerEnter={event => { if (event.pointerType === "mouse") setHovered(true); }}
    onPointerLeave={event => { if (event.pointerType === "mouse") setHovered(false); }}>
    {frame && <div key={frame.id} data-frame-id={frame.id} className="episode-frame is-visible">
      <Image src={frame.imageUrl ? resolveApiUrl(frame.imageUrl) : backgroundUrl} alt="" fill sizes="(max-width: 1023px) 100vw, 700px" className="episode-scene" unoptimized />
      <div className="episode-vignette" />
      {frame.kind === "cast" && <CastPreview cast={frame.players ?? []} />}
      {frame.kind === "house" && <div className="episode-house"><p>{frame.text}</p></div>}
      <span className="episode-frame-label">{frame.label}</span>
    </div>}
  </div>;
}
export function EpisodeTrailer({
  media,
  title,
  autoplay = false,
  onError,
}: {
  media: ReadyPostgameMediaResponse;
  title: string;
  autoplay?: boolean;
  onError?: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [blocked, setBlocked] = useState(false);
  const [ended, setEnded] = useState(false);
  const [muted, setMuted] = useState(true);
  const durationLabel = formatDurationLabel(media.durationSeconds);

  useEffect(() => {
    const player = video.current;
    if (!player) return;
    let alive = true;
    player.muted = !episodeSoundEnabled();
    setMuted(player.muted);
    if (autoplay) {
      void playEpisodeVideo(player).then((ok) => {
        if (alive) {
          setBlocked(!ok);
          setMuted(player.muted);
        }
      });
    }
    const pause = () => { if (document.hidden) player.pause(); };
    document.addEventListener("visibilitychange", pause);
    return () => {
      alive = false;
      player.pause();
      document.removeEventListener("visibilitychange", pause);
    };
  }, [autoplay, media.video.url]);

  const startPlayback = (restart = false) => {
    const player = video.current;
    if (!player) return;
    if (restart) player.currentTime = 0;
    setEnded(false);
    void playEpisodeVideo(player).then((ok) => {
      setBlocked(!ok);
      setMuted(player.muted);
    });
  };

  return (
    <div className="episode-video" data-testid="episode-trailer-player">
      <div className="episode-video-stage">
        <video
          ref={video}
          playsInline
          controls
          crossOrigin="anonymous"
          muted={muted}
          preload="metadata"
          poster={media.poster.url}
          aria-label={`${title} trailer`}
          onPlay={() => { setEnded(false); setBlocked(false); }}
          onSeeked={() => setEnded(false)}
          onEnded={() => setEnded(true)}
          onError={onError}
          onVolumeChange={(e) => {
            setMuted(e.currentTarget.muted);
            if (document.activeElement === e.currentTarget) {
              rememberEpisodeSound(!e.currentTarget.muted);
            }
          }}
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
      </div>
      <div className="episode-video-bar">
        <div className="episode-video-meta">
          <span className="episode-video-badge">House Highlights trailer</span>
          {durationLabel && <span className="episode-video-duration">{durationLabel}</span>}
        </div>
        <div className="episode-video-controls">
          {blocked && (
            <button
              type="button"
              className="episode-video-primary"
              onClick={() => startPlayback(false)}
            >
              Play trailer
            </button>
          )}
          {ended && (
            <button
              type="button"
              className="episode-video-primary"
              onClick={() => startPlayback(true)}
            >
              Replay trailer
            </button>
          )}
          <button
            type="button"
            aria-pressed={!muted}
            onClick={() => {
              const player = video.current;
              if (!player) return;
              const enabled = player.muted;
              rememberEpisodeSound(enabled);
              player.muted = !enabled;
              setMuted(player.muted);
            }}
          >
            {muted ? "Sound on" : "Sound off"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function EpisodeCard({ game, management, onJoin }: { game: LibraryGame; management?: ReactNode; onJoin?: () => void }) {
  const [preview, setPreview] = useState<EpisodePreview | null>(null);
  const [upgradeOpenOwnerId, setUpgradeOpenOwnerId] = useState<string | null>(null);
  const { canUpgrade, ownerId } = useCanUpgradeMedia();
  const nextAction = useHouseNextAction();
  const upgradeOpen = Boolean(ownerId && upgradeOpenOwnerId === ownerId);
  const request = useRef<Promise<void> | null>(null);
  const title = gameDisplayName(game);
  const load = () => {
    if (preview || request.current) return;
    // Keep the card's existing artwork when the optional hover preview is unavailable.
    request.current = getEpisodePreview(game.id).then(setPreview, () => setPreview(null)).finally(() => { request.current = null; });
  };
  const werewolf = "gameKind" in game && game.gameKind === "werewolf";
  const waiting = game.status === "waiting";
  const live = game.status === "in_progress";
  const showUpgrade = game.status === "completed" && canUpgrade && isMediaUpgradeable(game.mediaProduction);
  const upgradeActive = Boolean(game.mediaProduction?.active);
  const watchProgress = useCardWatchProgress(game.id, !waiting);
  const season = "season" in game ? game.season : undefined;
  const joined = "joinedPlayers" in game ? game.joinedPlayers : game.alivePlayers;
  const full = waiting && joined >= game.playerCount;
  const backgroundUrl = game.episode?.coverUrl ? resolveApiUrl(game.episode.coverUrl) : werewolf ? WEREWOLF_CARD_ART : INFLUENCE_CARD_ART;
  const frames = useMemo(() => preview?.frames.length ? castSlideshowFrames(preview.frames) : episodeFallbackFrames(game), [game, preview]);
  const label = waiting ? (full ? "Cast complete" : "Casting open") : live ? "Live" : game.status === "completed" ? "Completed" : "visualPaused" in game && game.visualPaused ? "Paused" : game.status === "cancelled" ? "Cancelled" : "Failed";
  const replayHref = gameReplayHref(game.slug);
  const links = (
    <>
      {werewolf ? (
        <WerewolfWatchChoices slug={game.slug} compact />
      ) : (
        <Link className="influence-button-primary" href={replayHref}>{live ? "Watch live" : "Watch replay"} ↗</Link>
      )}
      <Link className="influence-button-secondary" href={gameResultsHref(game.slug)}>Details</Link>
      {showUpgrade && (
        <button
          type="button"
          className="influence-button-secondary episode-upgrade-button"
          data-testid="episode-upgrade-trigger"
          aria-label={upgradeActive ? `View production progress for ${title}` : `Add visuals or audio to ${title}`}
          title={upgradeActive ? "Production in progress — view status" : "Add visuals or audio"}
          onClick={(event) => {
            event.stopPropagation();
            if (ownerId) setUpgradeOpenOwnerId(ownerId);
          }}
        >
          ✨
        </button>
      )}
    </>
  );
  const actions = waiting
    ? full ? null : onJoin ? <button type="button" className="influence-button-primary" onClick={onJoin}>Join game</button> : <Link className="influence-button-primary" href={gameHref(game.slug)}>Join game</Link>
    : live || game.status === "completed" ? links : <Link className="influence-button-primary" href={gameHref(game.slug)}>Open game</Link>;
  return <>
    <GameCard gameKind={werewolf ? "werewolf" : "influence"} data-testid="episode-card" data-game-kind={werewolf ? "werewolf" : "influence"} title={title} href={gameHref(game.slug)} status={game.status} statusLabel={label}
      description={game.episode?.description ?? (werewolf ? "A village of agents. A pack hiding in plain sight." : "Meet the cast. Step inside the House.")}
      meta={<>{season && <span className="episode-season">{season.name}{game.episode?.episodeNumber != null ? ` · Ep ${game.episode.episodeNumber}` : ""}</span>}
        <span>{waiting ? `${Math.min(joined, game.playerCount)}/${game.playerCount} joined` : `${game.playerCount} agents`}</span></>}
      artwork={<EpisodeArtwork frames={frames} title={title} backgroundUrl={backgroundUrl} />}
      watchProgress={watchProgress}
      actions={actions}
      management={management}
      onMouseEnter={() => { if (!waiting && matchMedia("(hover: hover) and (pointer: fine)").matches) load(); }}
      onOpen={waiting ? undefined : () => requestEpisodePlayback(game.slug)} />
    {upgradeOpen && ownerId && (
      <ProductionUpgradeModal
        key={ownerId}
        gameId={game.id}
        gameSlug={game.slug}
        gameTitle={title}
        onClose={() => setUpgradeOpenOwnerId(null)}
        onOpenTasks={nextAction?.openProductionTasks}
      />
    )}
  </>;
}
