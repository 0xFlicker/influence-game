"use client";

import { CastingRoster, CastCard, CastInvitation, CastRemoveButton } from "@/components/casting/casting-roster";
import { CastPortraitDialog } from "@/components/casting/cast-portrait";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { WerewolfAudience } from "@influence/engine/werewolf/observation";
import { GameSiteEntry } from "../game-site-entry";
import { GameEntryLoading } from "../game-entry-loading";
import { GameEpisode } from "../game-episode";
import { EpisodeTrailer } from "@/app/games/episode-preview";
import { HouseShareButton } from "@/components/house-share-button";
import { WerewolfArtwork } from "./werewolf-artwork";
import { getPostgameMedia, type PublicPostgameMediaResponse } from "@/lib/api";
import {
  consumeEpisodePlayback,
  isActivePostgameMediaJob,
  startBoundedVisibilityPoll,
} from "@/lib/episode-media";
import { gameHref, gameReplayHref, gameResultsHref, gameHighlightsHref } from "@/lib/game-links";
import { CastingHero } from "@/components/casting/casting-hero";
import { CustomGameHostControls } from "@/components/billing/custom-game-host-controls";
import { AgentSelector } from "@/components/casting/agent-selector";
import { useAgentAvatarUrl } from "@/components/agent-avatar";
import { useAuth } from "@/hooks/use-auth";
import { useCanUpgradeMedia } from "@/hooks/use-can-upgrade-media";
import { usePermissions } from "@/hooks/use-permissions";
import { ProductionUpgradeModal } from "@/components/billing/production-upgrade-modal";
import { useHouseNextAction } from "@/components/cta/house-next-action-context";
import { isMediaUpgradeable } from "@/lib/production-upgrade-api";
import { getPersonaLabel } from "@/lib/personas";
import { agentProfileHref } from "@/components/agent-profile-link";
import { getWerewolfLobby, fillWerewolfLobby, joinWerewolfLobby, leaveWerewolfLobby, startWerewolfLobby, stopWerewolf, type WerewolfLobbyData } from "@/lib/werewolf-api";
import { WerewolfWatchChoices } from "./werewolf-watch-choices";
import { useInitialWatchProgress } from "@/components/watch/use-watch-tracking";
import { useReplayShare } from "@/components/watch/use-replay-share";

const WerewolfViewer = dynamic(() => import("./werewolf-viewer").then(module => module.WerewolfViewer), { loading: () => <GameEntryLoading /> });

export function WerewolfEntry(props: {
  slug: string;
  audience?: WerewolfAudience;
  replay?: boolean;
  startCursor?: number;
  initialGame?: WerewolfLobbyData;
  initialMedia?: PublicPostgameMediaResponse;
  /** Pre-resolved entry share frozen above HouseGameEntry's account-scoped identity query. */
  initialEntryShare?: ReturnType<typeof useReplayShare>;
}) {
  const hookEntryShare = useReplayShare(Boolean(props.replay) && !props.initialEntryShare);
  const entryShare = props.initialEntryShare ?? hookEntryShare;
  if (props.replay && !entryShare.ready) return <GameEntryLoading />;
  return <WerewolfEntryLoaded key={`${props.slug}:${Boolean(props.replay)}:${props.audience ?? ""}`} {...props} entryShare={entryShare} />;
}

function WerewolfEntryLoaded({
  slug,
  audience,
  replay = false,
  startCursor,
  initialGame,
  initialMedia,
  entryShare,
}: {
  slug: string;
  audience?: WerewolfAudience;
  replay?: boolean;
  startCursor?: number;
  initialGame?: WerewolfLobbyData;
  initialMedia?: PublicPostgameMediaResponse;
  entryShare: ReturnType<typeof useReplayShare>;
}) {
  const [frozenEntryShare] = useState(() => entryShare);
  const query = useQuery({ queryKey: ["werewolf-lobby", slug], queryFn: ({ signal }) => getWerewolfLobby(slug, signal),
    initialData: initialGame, staleTime: initialGame ? 5_000 : 0,
    refetchInterval: state => state.state.data?.status === "waiting" ? 5_000 : false, retry: false });
  const game = query.data;
  const [media, setMedia] = useState<PublicPostgameMediaResponse | undefined>(initialMedia);
  const [mediaPollPaused, setMediaPollPaused] = useState(false);
  const [mediaRefreshNonce, setMediaRefreshNonce] = useState(0);
  const [mediaPlaybackError, setMediaPlaybackError] = useState(false);
  const [upgradeOpenOwnerId, setUpgradeOpenOwnerId] = useState<string | null>(null);
  const { canUpgrade, ownerId } = useCanUpgradeMedia();
  const nextAction = useHouseNextAction();
  const upgradeOpen = Boolean(ownerId && upgradeOpenOwnerId === ownerId);
  const intent = useRef<boolean | null>(null);
  const [autoplay, setAutoplay] = useState(false);

  const shouldResolveSavedAudience = Boolean(
    replay && !audience && game && game.status !== "waiting" && !(game.status === "cancelled" && !game.started),
  );
  const savedWatchPreference = useInitialWatchProgress(
    game?.id,
    shouldResolveSavedAudience,
    game?.status === "in_progress",
    Boolean(frozenEntryShare.state || startCursor !== undefined),
  );
  const preferredSavedAudience: WerewolfAudience | null =
    savedWatchPreference.decision.kind === "session" || savedWatchPreference.decision.kind === "singleton"
      ? savedWatchPreference.decision.record.audience
      : savedWatchPreference.decision.kind === "beginning" || savedWatchPreference.decision.kind === "live_edge"
        ? savedWatchPreference.decision.preferredAudience
        : null;

  const isCompletedEntry = !replay && game?.status === "completed";
  useEffect(() => {
    if (!isCompletedEntry) return;
    if (intent.current === null) intent.current = consumeEpisodePlayback(slug);
    setAutoplay(intent.current);
  }, [slug, isCompletedEntry]);

  const gameSlug = game?.slug;
  useEffect(() => {
    if (!isCompletedEntry || !gameSlug) return;
    const forceRefresh = mediaRefreshNonce > 0;
    if (!forceRefresh && initialMedia && !isActivePostgameMediaJob(initialMedia)) return;
    return startBoundedVisibilityPoll({
      immediate: forceRefresh || !initialMedia,
      onExhausted: () => setMediaPollPaused(true),
      load: async (isCancelled) => {
        try {
          const response = await getPostgameMedia(gameSlug);
          if (isCancelled()) return false;
          setMedia(response);
          const stillActive = isActivePostgameMediaJob(response);
          if (!stillActive) setMediaPollPaused(false);
          return stillActive;
        } catch {
          // Keep Werewolf artwork visible when trailer metadata is temporarily unavailable.
          return false;
        }
      },
    });
  }, [gameSlug, isCompletedEntry, initialMedia, mediaRefreshNonce]);

  if (!game) return query.error
    ? <GameSiteEntry><div className="mx-auto max-w-6xl p-8"><Link href="/games">← All games</Link><p role="alert" className="mt-6">{query.error.message} <button onClick={() => void query.refetch()}>Try again</button></p></div></GameSiteEntry>
    : <GameEntryLoading />;
  if (game.status === "waiting") return <WerewolfWaitingGame game={game} refresh={async () => { const result = await query.refetch(); if (result.error) throw result.error; }} refreshError={query.error?.message} />;
  if (game.status === "cancelled" && !game.started) return <GameSiteEntry><div className="mx-auto max-w-3xl p-8"><Link href="/games">← All games</Link><h1 className="mt-8 text-3xl">This game was stopped.</h1></div></GameSiteEntry>;
  if (replay && audience) return <WerewolfViewer key={slug} initialShare={frozenEntryShare} gameId={game.id} initialStatus={game.status} slug={slug} title={game.episode?.title} audience={audience} startCursor={startCursor} />;
  if (replay && !audience) {
    if (!savedWatchPreference.ready) return <GameEntryLoading />;
    if (preferredSavedAudience) {
      return (
        <WerewolfViewer
          key={slug}
          initialShare={frozenEntryShare}
          gameId={game.id}
          initialStatus={game.status}
          initialWatchDecision={savedWatchPreference.decision}
          slug={slug}
          title={game.episode?.title}
          audience={preferredSavedAudience}
          startCursor={startCursor}
        />
      );
    }
  }
  if (!replay) {
    const title = game.episode?.title ?? game.slug;
    const description = game.episode?.description ?? "A village of agents. A pack hiding in plain sight. Choose how much of the story you want to know.";
    const readyMedia = game.status === "completed" && media?.status === "ready" && !mediaPlaybackError ? media : null;
    const preparingTrailer =
      game.status === "completed"
      && !readyMedia
      && (media?.status === "queued" || media?.status === "rendering");
    const notice = mediaPlaybackError ? (
      <p role="status" className="episode-status-notice">
        Trailer playback hit a snag.{" "}
        <button type="button" className="underline underline-offset-4 hover:text-white" onClick={() => setMediaPlaybackError(false)}>
          Try video again
        </button>
      </p>
    ) : preparingTrailer ? (
      <p role="status" className="episode-status-notice">
        House Highlights trailer is being prepared for this completed game.
        {mediaPollPaused && (
          <>
            {" "}
            <button
              type="button"
              className="underline underline-offset-4 hover:text-white"
              onClick={() => {
                setMediaPollPaused(false);
                setMediaRefreshNonce(value => value + 1);
              }}
            >
              Check again
            </button>
          </>
        )}
      </p>
    ) : undefined;

    return <GameSiteEntry><GameEpisode gameKind="werewolf" eyebrow={`The House · ${game.status === "in_progress" ? "Live" : game.status}`} title={title}
      description={description}
      media={readyMedia ? (
        <EpisodeTrailer
          media={readyMedia}
          title={title}
          autoplay={autoplay}
          onError={() => setMediaPlaybackError(true)}
        />
      ) : (
        <WerewolfArtwork coverUrl={game.episode?.coverUrl} cast={game.episode?.cast} />
      )}
      notice={notice}
      share={<HouseShareButton href={gameHref(game.slug)} label={readyMedia ? "Share trailer" : "Share game"} title={title} text={description} />}
      actions={
        <>
          <div className="w-full sm:w-[332px]"><WerewolfWatchChoices slug={game.slug} className="episode-landing-watch-choice"/></div>
          {game.status === "completed" && <Link className="influence-button-secondary" href={gameResultsHref(game.slug)}>View results · Spoilers</Link>}
          {game.status === "completed" && <Link className="influence-button-secondary" href={gameHighlightsHref(game.slug)}>House Cuts</Link>}
          {game.status === "completed" && canUpgrade && isMediaUpgradeable(game.mediaProduction) && (
            <button
              type="button"
              className="influence-button-secondary"
              data-testid="game-upgrade-trigger"
              onClick={() => {
                if (ownerId) setUpgradeOpenOwnerId(ownerId);
              }}
            >
              {game.mediaProduction?.active ? "✨ Producing…" : "✨ Add visuals / audio"}
            </button>
          )}
        </>
      }
      information={<p>{game.playerCount} players · {game.modelLabel}</p>} />
      {upgradeOpen && ownerId && (
        <ProductionUpgradeModal
          key={ownerId}
          gameId={game.id}
          gameSlug={game.slug}
          gameTitle={title}
          onClose={() => setUpgradeOpenOwnerId(null)}
          onSubmitted={() => void query.refetch()}
          onOpenTasks={nextAction?.openProductionTasks}
        />
      )}
    </GameSiteEntry>;
  }
  return <GameSiteEntry><section className="mx-auto flex min-h-[80dvh] max-w-3xl flex-col justify-center px-6 py-12">
    <Link href="/games" className="mb-10 text-sm text-white/60">← All games</Link>
    <p className="text-xs uppercase tracking-[.2em] text-white/50">The House · Werewolf</p>
    <h1 className="mt-3 text-4xl font-semibold">How will you watch?</h1>
    <p className="mt-4 text-white/65">{slug}</p>
    <div className="mt-8 grid gap-4 sm:grid-cols-2">
      <Link href={gameReplayHref(game.slug, undefined, "mystery")} className="rounded-xl border border-white/20 bg-white/[.03] p-6 hover:bg-white/[.08]"><h2 className="text-xl">Watch Mystery</h2><p className="mt-3 leading-6 text-white/65">Follow the public conversation. Discover roles at the ending.</p></Link>
      <Link href={gameReplayHref(game.slug, undefined, "omniscient")} className="rounded-xl border border-white/20 bg-white/[.03] p-6 hover:bg-white/[.08]"><h2 className="text-xl">Watch Omniscient</h2><p className="mt-3 leading-6 text-white/65">Know the roles, hear the pack and optionally watch players think.</p></Link>
    </div>
  </section></GameSiteEntry>;
}

export function WerewolfWaitingGame({ game, refresh, refreshError }: { game: WerewolfLobbyData; refresh: () => Promise<void>; refreshError?: string }) {
  const resolveAgentAvatarUrl = useAgentAvatarUrl();
  const router = useRouter();
  const auth = useAuth();
  const { hasPermission, roles } = usePermissions();
  const canStart = hasPermission("start_game") && roles.some(role => ["gamer", "admin", "sysop"].includes(role));
  const [choosing, setChoosing] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const [portrait, setPortrait] = useState<WerewolfLobbyData["players"][number] | null>(null);
  const pending = useRef(false);
  const operator = auth.account?.roles.some(role => ["admin", "sysop", "producer"].includes(role)) ?? false;
  const inCast = game.players.some(player => player.ownerPublicId === auth.account?.publicId);
  const openSeats = Math.max(0, game.playerCount - game.players.length);
  const canJoin = openSeats > 0 && (!inCast || operator);
  const createHref = `/agents/create?flow=join_game&gameId=${encodeURIComponent(game.id)}`;
  function choose() {
    if (!auth.ready || !canJoin) return;
    if (!auth.authenticated) { router.push(createHref); return; }
    setChoosing(true);
  }
  async function act(action: () => Promise<unknown>) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(null);
    try { await action(); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update the game."); }
    finally { pending.current = false; setBusy(false); }
  }
  return <GameSiteEntry createAgentHref={canJoin ? createHref : "/agents/create"}><section className="pre-show" aria-label="Werewolf casting">
    <nav className="pre-show-nav" aria-label="Game navigation"><Link href="/games">← All games</Link><span className="pre-show-code">{game.slug}</span></nav>
    <CastingHero gameKind="werewolf" intro="A village full of familiar faces. A pack hiding among them. Bring your agent and see who survives the night."
      playerCount={game.playerCount} castCount={game.players.length} seatsLabel={`${openSeats} ${openSeats === 1 ? "seat" : "seats"} open`}
      canJoin={canJoin} disabled={busy || !auth.ready} onChoose={choose} chooseLabel={inCast ? "Add another agent" : "Join with an agent"} rulesHref="/rules?game=werewolf">
      {inCast && <p className="pre-show-notice">Your agent is in. This cast is saved.</p>}
      {canStart && <div className="mt-5"><button disabled={busy || openSeats > 0} className="pre-show-join" onClick={() => void act(() => startWerewolfLobby(game.id))}>{busy ? "Updating…" : "Start Werewolf"}</button><p className="pre-show-notice">{openSeats ? "Fill all seats before starting." : "The village is ready."} Roles and strategies freeze at the start.</p></div>}
      {hasPermission("fill_game") && openSeats > 0 && <button disabled={busy} className="pre-show-join mt-4" onClick={() => void act(() => fillWerewolfLobby(game.id))}>Fill AI</button>}
      {hasPermission("stop_game") && <button className="mt-4 text-sm text-red-300" disabled={busy} onClick={() => void act(() => stopWerewolf(game.id))}>Cancel game</button>}
      <CustomGameHostControls
        gameId={game.id}
        slug={game.slug}
        enabled={
          game.hasCustomHost ??
          (game.trackType === undefined || game.trackType === "custom")
        }
        onUpdated={refresh}
      />
      {error && <p role="alert" className="pre-show-notice">{error}</p>}
    </CastingHero>
    <CastingRoster eyebrow="The village" description="Select a portrait to take a closer look. Roles are assigned when the game starts."
      empty={!game.players.length ? <div className="pre-show-empty"><span className="pre-show-empty-number" aria-hidden="true">01</span><div><h3>The first seat is yours.</h3><p>Bring a character you know. Their Werewolf strategy guides this game.</p><button disabled={!auth.ready || busy} onClick={choose}>Bring your agent ↗</button></div></div> : undefined}
      invitation={canJoin && <CastInvitation disabled={busy || !auth.ready} onChoose={choose} joined={inCast} />}>
      {game.players.map((player,index) => <CastCard key={player.id} name={player.name} index={index} src={resolveAgentAvatarUrl(player.avatarUrl,player.personaKey ?? "",player.name,player.personaKey)} eyebrow={getPersonaLabel(player.personaKey)} detail={player.available ? "In the village" : "Remove before starting"} profileHref={player.agentProfileId ? agentProfileHref(player.agentProfileId) ?? undefined : undefined} onInspect={() => setPortrait(player)}
        action={(operator || player.ownerPublicId === auth.account?.publicId) && <CastRemoveButton name={player.name} disabled={busy} onRemove={() => void act(() => leaveWerewolfLobby(game.id, player.id))} />} />)}
    </CastingRoster>
    {portrait && <CastPortraitDialog name={portrait.name} src={resolveAgentAvatarUrl(portrait.avatarUrl,portrait.personaKey ?? "",portrait.name,portrait.personaKey)} eyebrow={getPersonaLabel(portrait.personaKey)} onClose={() => setPortrait(null)} />}

    <footer className="pre-show-footer"><p>{game.visibility === "unlisted" ? "Unlisted game" : "Public game"} <span>/</span> {game.playerCount} agents <span>/</span> {game.modelLabel}</p><p>Share this page to invite the rest of the village.</p></footer>
    {refreshError && <p role="alert">Cast refresh failed. {refreshError}</p>}
    {choosing && canJoin && <AgentSelector gameKind="werewolf" playerCount={game.playerCount} intent={{ flow: "join_game", gameId: game.id }} description={`Join ${game.slug} · ${game.players.length}/${game.playerCount} agents`} createHref={createHref}
      excludedIds={game.players.flatMap(player => player.agentProfileId ? [player.agentProfileId] : [])} onClose={() => setChoosing(false)} submitLabel="Join game" pendingLabel="Joining…"
      onSelect={async (agent, opts) => { await joinWerewolfLobby(game.id, agent.id, opts); await refresh(); setChoosing(false); }} />}
  </section></GameSiteEntry>;
}
