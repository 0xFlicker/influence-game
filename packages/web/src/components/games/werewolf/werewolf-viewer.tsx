"use client";
import type {AudioWatchCoordinate} from "@influence/engine/audio-watch";
import type {WerewolfPlaybackCue} from "./werewolf-opening";
import {werewolfFollowPosition,werewolfFollowRevealAtMs,werewolfCommentaryReady,werewolfPlaybackConcluded} from "./werewolf-follow-position";
import {useGamePlayback,useIsFollowPlayer} from "@/components/watch/game-playback";
import {useWatchVoice} from "@/components/watch/use-watch-voice";
import {WatchClock} from "@/components/watch/watch-clock";
import {useWatchTimeline} from "@/components/watch/use-watch-timeline";
import {useCallback, useEffect, useRef, useState} from "react";
import type {WerewolfAudience} from "@influence/engine/werewolf/observation";
import type {WerewolfWatchWindow} from "@influence/engine/werewolf/watch-contract";
import {GamePlayerAvatarPreview} from "@/components/game-player-avatar-preview";
import {WatchShell, ShellHeader} from "@/components/watch/watch-shell";
import {CastRail} from "@/components/watch/watch-cast";
import {WatchInspector, InspectorSection} from "@/components/watch/watch-inspector";
import {speechMusicVolume} from "@/components/watch/watch-music";
import {useWatchMusic} from "@/components/watch/use-watch-music";
import {werewolfMusic} from "./werewolf-music";
import {WatchTransport} from "@/components/watch/watch-transport";
import {usePlayerFullscreen} from "@/components/watch/use-player-fullscreen";
import {WatchThinking} from "@/components/watch/watch-thinking";
import {ItemBadges} from "@/components/watch/item-badges";
import {useWatchPreferences, type WatchPreferenceScope} from "@/components/watch/use-watch-preferences";
import {WatchWaiting} from "@/components/watch/watch-waiting";
import {anonymousApiFetch, apiFetch} from "@/lib/api";
import type {WerewolfThinking as ThinkingData} from "@influence/engine/werewolf/thinking";
import {useWatchKeyboard} from "@/components/watch/use-watch-keyboard";
import {getWerewolfWatch, stopWerewolf} from "@/lib/werewolf-api";
import dynamic from "next/dynamic";
import {useReplayShare} from "@/components/watch/use-replay-share";
import {replayShareHref, type ReplayShareState} from "@/lib/replay-share";
const WerewolfOperator = dynamic(() => import("./werewolf-operator").then(m => m.WerewolfOperator));
import {useWerewolfWatch} from "./use-werewolf-watch";
import {adjacentWerewolfPosition} from "./werewolf-watch-model";
import {WerewolfWatchStage} from "./werewolf-watch-stage";
import {WerewolfDecisions} from "./werewolf-decisions";
import Link from "next/link";
import {gameReplayHref, gameResultsHref, werewolfMomentHref} from "@/lib/game-links";
import {WerewolfOpeningFrame} from "./werewolf-opening-frame";
import {isOpeningCue} from "./werewolf-opening";
import {useOpeningAudio} from "./use-opening-audio";
import {werewolfCueMoment} from "./werewolf-watch-model";
import {replayMoment} from "./replay-moment";
import {
  useInitialWatchProgress,
  useMomentReactionBatcher,
  useWatchProgressTracking,
  useWatchViewerScope,
} from "@/components/watch/use-watch-tracking";
import type {InitialWatchResumeDecision} from "@/lib/watch-progress";

type WerewolfViewerProps = {
  gameId?: string;
  initialStatus?: string;
  initialWatchDecision?: InitialWatchResumeDecision | null;
  slug: string;
  title?: string;
  audience: WerewolfAudience;
  onAudienceChange?: (audience:WerewolfAudience)=>void;
  preferenceScope?: WatchPreferenceScope;
  startCursor?: number;
  startStep?: number;
  startCue?: string;
  jumpRequest?: { id: number; cursor: number; step?: number; cue?: string };
  chromeTheme?: "dark" | "light";
  readOnlyEmbed?: boolean;
  externalMuted?: { muted: boolean; version: number };
  onReady?: () => void;
  onPositionChange?: (position: { cursor?: number; day?: number; phase?: string }) => void;
  /** Pre-resolved entry share state from parent WerewolfEntry so account switches never reread history.replaceState URLs. */
  initialShare?: { ready: boolean; state?: ReplayShareState; preferences?: ReplayShareState; error?: string };
  embedded?:boolean;
  contained?:boolean;
};
export function WerewolfViewer(props:WerewolfViewerProps) {
  const hookShare = useReplayShare(props.preferenceScope !== "production" && !props.initialShare);
  const shared = props.initialShare ?? hookShare;
  if (!shared.ready) return <WatchWaiting label="Preparing the player…" />;
  return <WerewolfPrepared key={props.slug} {...props} share={{state:shared.state,preferences:shared.preferences,error:shared.error}} />;
}
function WerewolfPrepared({gameId, initialStatus, initialWatchDecision, slug, title, audience, onAudienceChange, preferenceScope = "viewer", startCursor, startStep, startCue, jumpRequest, chromeTheme = "dark", readOnlyEmbed = false, externalMuted, onReady, onPositionChange, embedded = false, contained = false, share}:WerewolfViewerProps & {share:{state?:ReplayShareState;preferences?:ReplayShareState;error?:string}}) {
  const [initialShare] = useState(() => share);
  const preferences = useWatchPreferences(preferenceScope, initialShare.preferences, embedded);
  const trackingEnabled = !embedded && !readOnlyEmbed && preferenceScope !== "production";
  const explicitLink = Boolean(initialShare.state || startCursor !== undefined || startCue !== undefined);
  const viewerScope = useWatchViewerScope();
  const initialWatch = useInitialWatchProgress(
    gameId,
    trackingEnabled,
    initialStatus === "in_progress",
    explicitLink,
    initialWatchDecision,
  );
  const [publication] = useState(() => new Date().toISOString());
  if (initialShare.error) return <p role="alert">{initialShare.error}</p>;
  if (!preferences.ready || !initialWatch.ready) return <WatchWaiting label="Preparing the player…" />;
  const sessionKey = trackingEnabled ? `${slug}:${viewerScope}` : slug;
  return <WerewolfSession key={sessionKey} gameId={gameId} preferenceScope={preferenceScope} initialWatchDecision={initialWatch.decision} contained={contained} embedded={embedded} readOnlyEmbed={readOnlyEmbed} chromeTheme={chromeTheme} externalMuted={externalMuted} onReady={onReady} onPositionChange={onPositionChange} jumpRequest={jumpRequest} shared={initialShare.state} startCursor={startCursor} startStep={startStep} startCue={startCue} preferences={preferences} slug={slug} title={title} initialAudience={audience} onAudienceChange={onAudienceChange} cutoff={publication} />;
}
function WerewolfSession({gameId: initialGameId, preferenceScope, initialWatchDecision, slug, title, initialAudience, onAudienceChange, cutoff, preferences, startCursor, startStep, startCue, jumpRequest, chromeTheme, readOnlyEmbed, externalMuted, onReady, onPositionChange, embedded, contained, shared}: {gameId?: string; preferenceScope: WatchPreferenceScope; initialWatchDecision: InitialWatchResumeDecision; slug: string; title?: string; initialAudience: WerewolfAudience; onAudienceChange?: (audience:WerewolfAudience)=>void; cutoff: string; preferences: ReturnType<typeof useWatchPreferences>; startCursor?:number; startStep?:number; startCue?:string; jumpRequest?:{ id: number; cursor: number; step?: number; cue?: string }; chromeTheme: "dark" | "light"; readOnlyEmbed: boolean; externalMuted?: { muted: boolean; version: number }; onReady?: () => void; onPositionChange?: (position: { cursor?: number; day?: number; phase?: string }) => void; embedded:boolean; contained:boolean; shared?:ReplayShareState}) {
  const followed=useIsFollowPlayer();
  const {thinking, setThinking} = preferences;
  const watch = useWerewolfWatch(slug, initialAudience, cutoff, startCursor, title, shared, embedded, followed, startStep, startCue, initialWatchDecision, thinking);
  const {audience} = watch;
  const {director, snapshot, data, active} = watch;
  const frame = useRef<HTMLDivElement>(null);
  const fullscreen = usePlayerFullscreen(frame,followed);
  const [selected, setSelected] = useState<string | null>(null);
  const timeline = useWatchTimeline(director, watch.timingCues, audience === "omniscient" && thinking);
  const effectiveGameId = data?.gameId ?? initialGameId ?? null;
  const isLiveGame = data?.status === "in_progress";
  const trackingEnabled = !embedded && !readOnlyEmbed && preferenceScope !== "production" && Boolean(effectiveGameId);
  const reactionsEnabled = !embedded && !readOnlyEmbed && preferenceScope !== "production" && Boolean(effectiveGameId);
  const werewolfEndStateRef = useRef<{
    isTerminalGame: boolean;
    lastTimelineCueKey: string | null;
    lastPlayableCursor: number;
    latestCursor: number;
    throughLatest: boolean;
    activeCursor: number;
  }>({
    isTerminalGame: false,
    lastTimelineCueKey: null,
    lastPlayableCursor: 0,
    latestCursor: 0,
    throughLatest: false,
    activeCursor: 1,
  });
  useEffect(() => {
    werewolfEndStateRef.current = {
      isTerminalGame: Boolean(
        data && data.status !== "in_progress" && data.status !== "suspended" && !data.visualPaused,
      ),
      lastTimelineCueKey: watch.timingCues.at(-1)?.key ?? null,
      lastPlayableCursor: data?.playback.at(-1)?.cursor ?? 0,
      latestCursor: data?.latestCursor ?? 0,
      throughLatest: Boolean(data && data.latestCursor > 0 && data.throughCursor >= data.latestCursor),
      activeCursor: watch.activeCursor,
    };
  }, [data, watch.timingCues, watch.activeCursor]);
  useWatchProgressTracking({
    enabled: trackingEnabled,
    director,
    timeline,
    gameId: effectiveGameId,
    gameKind: "werewolf",
    live: isLiveGame,
    audience,
    getCueMetadata: (cueItem) => {
      const snap = director.getSnapshot();
      const cueCursor = cueItem && !isOpeningCue(cueItem) ? cueItem.moment.cursor : null;
      const endState = werewolfEndStateRef.current;
      const frontierCursor = snap.waitingAtTail
        ? Math.max(cueCursor ?? 0, endState.activeCursor)
        : (cueCursor ?? 0);
      const atEpisodeEnd =
        endState.isTerminalGame
        && (snap.waitingAtTail || snap.endedNaturally)
        && (
          (endState.lastTimelineCueKey !== null && snap.activeKey === endState.lastTimelineCueKey)
          || (
            endState.throughLatest
            && endState.lastPlayableCursor > 0
            && frontierCursor >= endState.lastPlayableCursor
          )
        );
      const atLiveFrontier =
        isLiveGame
        && endState.latestCursor > 0
        && (
          frontierCursor >= endState.latestCursor
          || (
            endState.throughLatest
            && snap.waitingAtTail
            && (endState.lastPlayableCursor === 0 || frontierCursor >= endState.lastPlayableCursor)
          )
        );
      return {
        canonicalSequence: null,
        cursor: cueCursor,
        followingLive: atLiveFrontier,
        canComplete: endState.isTerminalGame,
        atEpisodeEnd,
      };
    },
  });
  const handleMomentReaction = useMomentReactionBatcher({
    enabled: reactionsEnabled,
    director,
    gameId: effectiveGameId,
    analyticsGameId: slug,
    getWatchId: watch.getWatchId,
    gameKind: "werewolf",
    playbackMode: data?.status === "in_progress" || data?.status === "suspended" ? "live" : "replay",
    audience,
    getActivePart: (cueItem, isThinking) => {
      if (!cueItem) return "scene";
      if (isOpeningCue(cueItem)) return "opening";
      if (isThinking) return "thinking";
      if (werewolfCueMoment(cueItem).spoken) return "speech";
      return "scene";
    },
  });
  const [transcript, setTranscript] = useState(false);
  const [stopping, setStopping] = useState(false), [stopError, setStopError] = useState<string | null>(null);
  const cursor = active?.cursor ?? 1;
  const playbackCue = director.getActiveCue();
  const cue = playbackCue && !isOpeningCue(playbackCue) ? playbackCue : null;
  const eliminatedAtReveal = cue?.ballot && cue.moment.entry.kind === "vote" ? cue.moment.entry.result.eliminatedId : null;
  const players = (active?.snapshot.players ?? []).map(player => player.id === eliminatedAtReveal ? {...player, alive:true} : player);
  const selectedId = selected ?? players[0]?.id;
  const identity = data?.players.find(player => player.id === selectedId);
  const person = players.find(player => player.id === selectedId);
  const coordinateForCue=useCallback((candidate:WerewolfPlaybackCue):AudioWatchCoordinate|null=>{
    if (isOpeningCue(candidate) || candidate.ballot?.complete || candidate.ballot && candidate.moment.entry.kind !== "ballot" || candidate.reprise) return null;
    const line=werewolfCueMoment(candidate);
    return {kind:"werewolf",cursor:candidate.moment.cursor,actorId:line.house ? null : line.actor?.id ?? null,part:"speech",
      ...(candidate.nightAction && {action:candidate.nightAction.kind})};
  },[]);
  const concluded=useCallback(()=>{
    return werewolfPlaybackConcluded(director.getActiveCue(),data?.status);
  },[director,data?.status]);
  const commentaryReady=useCallback(()=>werewolfCommentaryReady(director),[director]);
  const {onSpeech:onHouseSpeech,houseSpeaking,houseHolding}=useGamePlayback({id:data?.gameId ?? "",slug,kind:"werewolf"},()=>werewolfFollowPosition(playbackCue,audience),data?.players ?? [],{director,commentaryReady,concluded,revealAtMs:werewolfFollowRevealAtMs(playbackCue)});
  const [userMuted, setUserMuted] = useState(true);
  const [muteOverride, setMuteOverride] = useState<{ version: number; muted: boolean } | null>(null);
  const externalMuteVersion = externalMuted?.version ?? 0;
  const masterMuted = muteOverride !== null && muteOverride.version === externalMuteVersion
    ? muteOverride.muted
    : externalMuted?.muted === true
      ? true
      : userMuted;
  const voice = useWatchVoice({suspended:houseHolding,masterMuted,director,gameId:data?.gameId ?? "",audience,thinking:audience === "omniscient" && thinking,live:data?.status === "in_progress",onPause:watch.pause,
    coordinate:playbackCue ? coordinateForCue(playbackCue) : null,coordinateForCue,onSpeech:onHouseSpeech});
  const ambient = useWatchMusic({navigationRevision:watch.navigationRevision, section: watch.openingCue ? null : werewolfMusic(watch.holding && data?.status === "in_progress" && cue ? cue.moment : active), playing: watch.follow && !watch.openingCue,
    muted: masterMuted || preferences.musicMuted, volume: speechMusicVolume(preferences.musicVolume, voice.speaking && !voice.muted && voice.volume > 0, houseSpeaking), preparing: watch.preparing,
    holding: watch.holding, live: data?.status === "in_progress"});
  const openingAudio = useOpeningAudio({cue:watch.openingCue, director, playing:snapshot.isPlaying && !watch.preparing && !watch.holding,
    muted:masterMuted || preferences.musicMuted, volume:speechMusicVolume(preferences.musicVolume, voice.speaking && !voice.muted && voice.volume > 0, houseSpeaking), speed:snapshot.speed});
  const music = watch.openingCue ? openingAudio : ambient;
  const suspendMusic = music.suspend;
  useEffect(() => {
    if (masterMuted) suspendMusic();
  }, [masterMuted, suspendMusic]);
  const readyNotifiedRef = useRef(false);
  useEffect(() => {
    if (!onReady || readyNotifiedRef.current || !data || watch.preparing) return;
    readyNotifiedRef.current = true;
    onReady();
  }, [onReady, data, watch.preparing]);
  const activeCursor = active?.cursor;
  const activeDay = active?.snapshot.day;
  const activePhase = active?.snapshot.phase;
  useEffect(() => {
    if (!onPositionChange || activeCursor === undefined) return;
    onPositionChange({ cursor: activeCursor, day: activeDay, phase: activePhase });
  }, [onPositionChange, activeCursor, activeDay, activePhase]);
  const lastJumpIdRef = useRef<number | null>(null);
  const seekWatch = watch.seek;
  const seekOpeningWatch = watch.seekOpening;
  useEffect(() => {
    if (!jumpRequest || jumpRequest.id === lastJumpIdRef.current || !data) return;
    lastJumpIdRef.current = jumpRequest.id;
    suspendMusic();
    if (jumpRequest.cursor <= 0) {
      void seekOpeningWatch(0);
    } else {
      void seekWatch(jumpRequest.cursor, true, false, false, jumpRequest.step ?? 0, undefined, undefined, jumpRequest.cue);
    }
  }, [jumpRequest, data, suspendMusic, seekWatch, seekOpeningWatch]);
  const unlockMusic = (muted?: boolean) => {
    if (snapshot.isPlaying) voice.resume();
    ambient.unlock(muted); openingAudio.unlock(muted);
  };
  const toggle = () => {if (watch.follow) music.suspend(); else {voice.resume();if (!masterMuted && !preferences.musicMuted) {ambient.unlock(); openingAudio.unlock();}} watch.toggle();};
  const seek = (position: number) => { music.suspend(); void watch.seek(position); };
  const adjacent = (direction: -1 | 1, kind: "scene" | "chapter") => {
    if (watch.openingCue) {music.suspend(); if (direction === 1 && snapshot.cursor === watch.openingCount - 1) void watch.seek(1); else void watch.seekOpening(snapshot.cursor + direction); return;}
    if (direction === -1 && watch.scrubPosition === watch.openingCount) {music.suspend(); void watch.seekOpening(watch.openingCount - 1); return;}
    const target = adjacentWerewolfPosition(data?.navigation ?? [], cursor, direction, kind, watch.activeStep);
    music.suspend(); void watch.seek(target.cursor, undefined, false, false, target.step);
  };
  const back = () => {music.suspend(); watch.previous();};
  useWatchKeyboard({toggle, advance: () => director.manualAdvance(), back, previousChapter: () => adjacent(-1,"scene"), nextChapter: () => adjacent(1,"scene"), speed: value => director.setSpeed(value)});
  const contribution = cue ? werewolfCueMoment(cue) : null;
  const performer = contribution?.spoken ? contribution?.actor : undefined;
  const thinkingCursor = cue?.moment.cursor;
  const gameId = data?.gameId;
  const actorId = performer?.id;
  const loadThinking = useCallback(async (signal: AbortSignal) => {
    if (audience !== "omniscient" || !gameId || !actorId || !thinkingCursor) return null;
    const result = await (embedded ? anonymousApiFetch : apiFetch)<ThinkingData>(`/api/werewolf/${encodeURIComponent(gameId)}/thinking?audience=omniscient&cursor=${thinkingCursor}`, {signal, cache:"no-store"});
    return result.entries.filter(entry => entry.cursor === thinkingCursor && entry.actorId === actorId).map(entry => entry.thinking).join("\n\n") || null;
  }, [audience, gameId, actorId, thinkingCursor, embedded]);
  const cast = {counts: {totalPlayers: players.length}, phaseLabel: active ? `Day ${active.snapshot.day} · ${active.snapshot.phase}` : "Preparing", players: players.map(player => {
    const frozen = data?.players.find(p => p.id === player.id);
    const avatar = {name: player.name, avatarUrl: frozen?.avatarUrl ?? undefined, personaKey: player.personaKey ?? undefined, persona: player.personaKey ?? "", modelPreference: frozen?.modelPreference};
    return {id: player.id, name: player.name, isSelected: player.id === selectedId, statusLabel: player.alive ? "Alive" : "Out", statusClass: player.alive ? "border border-emerald-400/20 bg-emerald-400/10 text-emerald-200" : "border border-rose-400/20 bg-rose-400/10 text-rose-200", portrait: <GamePlayerAvatarPreview player={avatar} size="8" />, smallPortrait: <GamePlayerAvatarPreview player={avatar} size="6" />, tags: player.role || player.items?.length ? <span className="inline-flex items-center gap-1.5 text-[10px] text-white/45">{player.role}<ItemBadges items={player.items} /></span> : null};
  })};
  const header = {matchTitle: title ?? slug, roundLabel: active ? active.chapterId === "introduction" ? "Introductions" : active.chapterId === "ending" ? "Ending" : `Cycle ${active.snapshot.day}` : "Preparing", connectionLabel: data?.visualPaused ? "Paused for visuals" : data?.status === "in_progress" ? watch.follow ? "Following live" : "Live game" : data?.status ?? "Loading", counts: {alivePlayers: players.filter(p => p.alive).length, eliminatedPlayers: players.filter(p => !p.alive).length}};
  const inspect = <WatchInspector hero={identity && <div className="border-b border-white/10 p-4"><h2 className="text-xl text-white/90">{identity.name}</h2><p className="mt-1 text-xs text-white/50">{person?.role && <>{person.role} · </>}{person?.alive ? "Alive" : "Eliminated"}</p></div>} sections={[
    {id:"overview", label:"Overview", content:<InspectorSection title="Character" section={{cards: identity ? [{id:identity.id,title:identity.personaKey ?? identity.name,meta:person?.role ?? "",body:[identity.personality,identity.backstory].filter(Boolean).join("\n\n")}] : [],reason:"Choose a player."}} />},
    {id:"decisions",label:"Decisions",content: active && selectedId ? <WerewolfDecisions gameId={active.snapshot.gameId} slug={slug} audience={audience} cursor={cursor} players={players} actorId={selectedId} onSeek={seek} /> : null},
  ]} />;
  return <WatchShell contained={contained} embedded={embedded} mode="replay" header={<ShellHeader model={header} gamePath={slug} showResultsCta={false} exitHref="/games" gameKind="werewolf" />}
    cast={<CastRail model={cast} onSelectPlayer={setSelected} />}
    inspector={<div className="hidden min-h-0 xl:block">{inspect}</div>}
    theater={<section className={`flex min-h-0 flex-1 flex-col overflow-hidden ${readOnlyEmbed ? "bg-black" : "rounded-lg border border-white/10 bg-black/45"}`}>
      {voice.error && <div role="alert">{voice.error}</div>}
      {watch.error && <div role="alert" className="shrink-0 p-2 text-xs text-amber-100">{watch.error} <button onClick={watch.retry}>Retry</button></div>}
      {stopError && <p role="alert" className="shrink-0 p-2 text-xs text-amber-100">{stopError}</p>}
      {(data?.status === "cancelled" || data?.status === "suspended") && <p role="status" className="shrink-0 p-2 text-xs text-amber-100">{data.status === "cancelled" ? "An operator stopped this game." : data.visualPaused ? "Paused for visual repair. An operator must resume the game." : "This game stopped after an execution error."} Committed play remains available.</p>}
      <div ref={frame} data-player-fullscreen={fullscreen.fullscreen || undefined} data-player-theater={fullscreen.theater || undefined} className="relative flex min-h-0 flex-1 flex-col bg-black text-white [color-scheme:dark]" style={fullscreen.expanded ? {position:"fixed",inset:0,width:"100vw",height:"100dvh",maxWidth:"none",maxHeight:"none",margin:0,padding:0,border:0,zIndex:1000} : undefined}>
        {embedded && !readOnlyEmbed && <span className="pointer-events-none absolute left-3 top-3 z-30 rounded bg-black/70 px-2 py-1 text-[10px] text-white/75">Werewolf · {audience === "omniscient" ? "Omniscient · Spoilers" : "Mystery"}</span>}
        <WatchClock director={director}>{elapsed => watch.openingCue ? <div className="relative min-h-0 flex-1" onClick={event => {if (!(event.target instanceof Element) || !event.target.closest("button")) director.manualAdvance();}}>
          <WerewolfOpeningFrame cue={watch.openingCue} elapsedMs={elapsed} navigationRevision={director.getNavigationRevision()} playing={snapshot.isPlaying && !watch.preparing && !watch.holding} speed={snapshot.speed} reduced={snapshot.reducedMotion} browserLoading />
          <button type="button" className="absolute right-4 top-4 rounded border border-white/20 bg-black/60 px-3 py-2 text-xs text-white/80" onClick={() => {music.suspend(); void watch.seek(1);}}>Skip opening</button>
        </div> : <WatchThinking director={director} cueKey={cue?.key ?? null} enabled={audience === "omniscient" && thinking} speaker={performer?.name ?? "Player"} roleLabel={audience === "omniscient" ? performer?.role ?? undefined : undefined} itemLabels={audience === "omniscient" ? performer?.items : undefined} load={loadThinking}>
        <WerewolfWatchStage houseNarration={voice.getHouseNarration()} hideHouseCaption={voice.houseNarrationAvailable} previousCue={watch.previousCue} previousScene={watch.previousCue?.moment.mediaKey ? watch.media[watch.previousCue.moment.mediaKey] ?? null : null} nextCue={watch.nextCue} navigationRevision={watch.navigationRevision} contextLabel={cue ? replayMoment({...cue.moment.snapshot, entries:[cue.moment.entry]}).title : undefined} cue={cue} scene={cue?.moment.mediaKey ? watch.media[cue.moment.mediaKey] ?? null : null} elapsed={elapsed} reduced={snapshot.reducedMotion} director={director} holding={watch.holding} preparing={watch.preparing} error={watch.error} status={data?.status} />
        </WatchThinking>}</WatchClock>
        {watch.preparing && (watch.openingCue || cue) && <p role="status" className="absolute right-3 top-2 text-xs text-white/40">Preparing…</p>}
        {!embedded && active?.entry.kind === "result" && <Link className="self-center rounded-lg border border-white/20 px-4 py-2 text-sm text-white" href={gameResultsHref(slug)}>View final results</Link>}
        <div data-replay-controls className={`shrink-0 border-t ${fullscreen.expanded ? "border-white/5 bg-black/70" : chromeTheme === "light" ? "border-black/10 bg-[#f7f6f3] text-zinc-900 [color-scheme:light]" : "border-white/5 bg-black/70"} ${readOnlyEmbed ? "px-2 py-1.5 sm:px-3" : "px-1 py-2 sm:px-3"}`}>
          <WatchTransport audience={data ? {value:audience,onChange:next => {setTranscript(false);void watch.switchAudience(next,thinking).then(changed => {
            if (!changed) return;
            onAudienceChange?.(next);
            if (!embedded) {
              const current = director.getActiveCue();
              const href = current && !isOpeningCue(current) ? werewolfMomentHref(slug,next,current.moment.cursor) : gameReplayHref(slug,undefined,next);
              const target = current ? replayShareHref(href,current.key,director.getTimelineElapsedBaseMs(),director.getSnapshot().speed,{...preferences,thinking:next === "omniscient" && thinking}) : href;
              const updated = new URL(target, window.location.origin), prior = new URL(window.location.href);
              for (const [name,value] of prior.searchParams) if (!["audience","cursor","cue","t","speed","thinking","muted","volume"].includes(name)) updated.searchParams.append(name,value);
              window.history.replaceState(window.history.state,"",`${updated.pathname}${updated.search}${updated.hash}`);
            }
          });}} : undefined} getShareHref={readOnlyEmbed ? undefined : () => {
            const current = director.getActiveCue();
            const href = current && !isOpeningCue(current) ? werewolfMomentHref(slug,audience,current.moment.cursor) : gameReplayHref(slug,undefined,audience);
            return current ? replayShareHref(href,current.key,director.getTimelineElapsedBaseMs(),director.getSnapshot().speed,{...preferences,thinking:audience === "omniscient" && thinking}) : href;
          }} theme={fullscreen.expanded ? "dark" : chromeTheme} hideTheater={readOnlyEmbed} touchTargets={readOnlyEmbed} fullscreen={fullscreen.fullscreen} theater={fullscreen.theater} theaterButton={fullscreen.theaterButton} toggleTheater={fullscreen.toggleTheater} fullscreenButton={fullscreen.button} toggleFullscreen={fullscreen.toggle} fullscreenError={fullscreen.error} isPlaying={watch.follow} togglePlay={toggle} audio={{muted:masterMuted,onMute:() => {const nextMuted = !masterMuted; setUserMuted(nextMuted); setMuteOverride({version:externalMuteVersion, muted:nextMuted}); unlockMusic(nextMuted || preferences.musicMuted);}}}
          voice={voice.available ? {muted:voice.muted,volume:voice.volume,onMute:() => voice.setMuted(!voice.muted),onVolume:voice.setVolume} : undefined}
          music={{muted:preferences.musicMuted,volume:preferences.musicVolume,status:music.status,onMute:() => {preferences.setMusicMuted(!preferences.musicMuted);unlockMusic(masterMuted || !preferences.musicMuted);},onVolume:preferences.setMusicVolume,retry:() => unlockMusic(masterMuted || preferences.musicMuted)}} onScrubStart={() => {ambient.beginScrub(); openingAudio.beginScrub();}} onScrubEnd={() => {ambient.endScrub(); openingAudio.endScrub();}} speed={snapshot.speed} onSpeed={value => director.setSpeed(value)} goToBeginning={() => {music.restart(); void watch.seekOpening(0);}} goToPrevScene={() => adjacent(-1,"scene")} onSeek={frame => {const target = timeline.target(frame); if (target) {music.suspend();return watch.seekTiming(target.key, target.elapsedMs);}}} timeline={timeline} goToNextScene={() => adjacent(1,"scene")} goToEnd={() => {music.suspend(); if (data?.status === "in_progress") watch.goLive(); else seek(data?.latestCursor ?? 1);}} live={data?.status === "in_progress"} cursor={watch.scrubPosition} count={watch.scrubCount} settings={!embedded && <div className="flex flex-col items-start gap-3 text-sm text-white/80">
        {active?.snapshot.outcome ? <Link href={gameResultsHref(slug)}>View results · Spoilers</Link> : null}
        <button onClick={() => setTranscript(value => !value)}>Transcript</button>
        {data?.status === "in_progress" && <WerewolfOperator busy={stopping} onStop={async () => {
          setStopping(true); setStopError(null);
          try { await stopWerewolf(data.gameId); }
          catch (cause) { setStopError(cause instanceof Error ? cause.message : "Could not stop game."); }
          finally { setStopping(false); }
        }} />}
      </div>} thinking={audience === "omniscient" ? {enabled:thinking,onChange:setThinking} : undefined} onMomentReaction={reactionsEnabled ? handleMomentReaction : undefined} />
        </div>
      {transcript && <div role="dialog" aria-modal="true" aria-label="Game transcript" className="absolute inset-4 z-40 flex flex-col overflow-hidden rounded-xl border border-white/20 bg-black p-4"><button className="self-end" onClick={() => setTranscript(false)}>Close transcript</button><RawTranscript key={`${cursor}`} slug={slug} audience={audience} cutoff={cutoff} cursor={cursor} /></div>}
      </div>
    </section>} />;
}
function RawTranscript({slug,audience,cutoff,cursor}: {slug:string;audience:WerewolfAudience;cutoff:string;cursor:number}) {
  const [start,setStart] = useState(Math.max(1,cursor-31));
  const [read,setRead] = useState<WerewolfWatchWindow | null>(null);
  const [error,setError] = useState<string | null>(null);
  useEffect(() => {const controller = new AbortController();void getWerewolfWatch(slug,audience,start,controller.signal,cutoff).then(value => {if(!controller.signal.aborted)setRead(value);}).catch(cause => {if(!controller.signal.aborted)setError(String(cause));});return () => controller.abort();},[slug,audience,start,cutoff]);
  return <><h2>Transcript through moment {cursor}</h2>{error && <p role="alert">{error}</p>}<ol className="flex-1 space-y-4 overflow-y-auto py-4">{read?.fromCursor === start && read.moments.filter(m=>m.cursor<=cursor).map(m=>{const line=replayMoment({...m.snapshot,entries:[m.entry]});return <li key={m.cursor}><p className="text-xs text-white/40">{line.title} · {line.speaker}</p><p>{line.text}</p>{line.cue && <p className="text-xs text-white/40">{line.cue}</p>}</li>;})}</ol><div className="flex gap-4"><button disabled={start===1} onClick={()=>setStart(Math.max(1,start-32))}>Earlier</button><button disabled={start+32>cursor} onClick={()=>setStart(start+32)}>Later</button></div></>;
}
