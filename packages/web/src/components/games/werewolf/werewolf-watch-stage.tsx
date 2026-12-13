"use client";
import { publicMediaDeliveryView } from "@/lib/public-media-delivery";
import { usePublicMediaDelivery } from "@/lib/public-media-delivery-context";
import {werewolfPortraitRoom, werewolfBackdrop} from "./werewolf-room-presentation";
import {WerewolfEnding} from "./werewolf-ending";
import {WEREWOLF_ROOMS} from "./werewolf-rooms";
import {HouseResultLayout} from "@/components/watch/house-result-layout";
import {HouseNarration, type NarrationWindow} from "@/components/watch/house-narration";
import {HouseMessage} from "@/components/watch/house-message";
import {WerewolfVoteOutcome} from "./werewolf-vote-outcome";
import {WerewolfTransformationStage} from "./werewolf-transformation-stage";
import {WerewolfNightOutcome} from "./werewolf-night-outcome";
import {WerewolfRoleStage} from "./werewolf-role-stage";
import {WerewolfHuntStage} from "./werewolf-hunt-stage";
import {WatchBuffering, WatchWaiting} from "@/components/watch/watch-waiting";
import {useMemo, useCallback, useEffect, useLayoutEffect, useState, type ReactNode} from "react";
import type {AcceptedVisualScene} from "@influence/engine/visual-mode";
import {selectVisualShot} from "@influence/engine/visual-mode";
import type {PresentationDirector} from "@/components/watch/watch-director";
import {VisualSceneView} from "@/app/games/[slug]/components/visual-scene-view";
import {PortraitRoom} from "@/app/games/[slug]/components/portrait-room";
import {VotePresentation} from "@/app/games/[slug]/components/vote-presentation";
import type {VisualPresentationBeat} from "@/app/games/[slug]/components/visual-presentation";
import {RoomBackdrop} from "@/app/games/[slug]/components/stage-backdrop";
import {werewolfCueMoment, werewolfHouseCentered, werewolfTransformationCast, type WerewolfWatchCue} from "./werewolf-watch-model";
import {StageCrossDissolve} from "@/components/watch/stage-cross-dissolve";
import {shouldCrossDissolveWerewolf, stageDissolveProgress} from "@/components/watch/stage-dissolve";
import {SceneThinkingProvider, useSceneThinking} from "@/components/watch/watch-thinking";
import {replayMoment} from "./replay-moment";
import {WerewolfSoloShot} from "./werewolf-solo-shot";
import {SOLO_EXIT_MS} from "@/app/games/[slug]/components/solo-presentation-timing";
import {SCENE_EXIT_HOLD_MS, VISUAL_SPEECH_FADE_MS} from "@influence/engine/visual-speech";

const ignoreReadiness = () => {};
type Neighbors = {previousCue?: WerewolfWatchCue; previousScene?: AcceptedVisualScene | null; nextCue?: WerewolfWatchCue; hideHouseCaption?: boolean};

/** Shared result/caption geometry for the viewer, Studio and offline frames. */
export function WerewolfHouseLayout({cue, previousCue, previousScene = null, elapsed, readingElapsed = elapsed, holding = false, outgoingDissolve = false, paused = false, reduced = false, narration, logoUrl, children}: {
  cue:WerewolfWatchCue; previousCue?:WerewolfWatchCue; previousScene?:AcceptedVisualScene | null; elapsed:number; readingElapsed?:number; holding?:boolean; outgoingDissolve?:boolean; paused?:boolean; reduced?:boolean;
  narration?:NarrationWindow | null; logoUrl?:string; children:ReactNode;
}) {
  const thought = useSceneThinking();
  const moment = werewolfCueMoment(cue);
  const showHouse = moment.house && !cue.ballot && (!holding || cue.moment.entry.kind === "result")
    && !(cue.transformation && elapsed < cue.transformation.durationMs);
  const grounded = Boolean(
    (!cue.ballot && cue.moment.entry.kind === "vote" && cue.moment.entry.result.eliminatedId)
    || (!cue.nightAction && cue.moment.entry.kind === "night" && (cue.moment.entry.killedId || cue.moment.entry.snipeKilledId))
    || (cue.nightAction && !cue.nightDecision),
  );
  const currentNode = showHouse
    ? <><RoomBackdrop source={cue.moment.entry.kind === "vote" ? WEREWOLF_ROOMS.vote : werewolfBackdrop(cue)} />
      <HouseResultLayout grounded={grounded} text={moment.text} logoUrl={logoUrl} elapsedMs={Math.max(0, readingElapsed - (cue.transformation?.durationMs ?? 0))}
        progress={narration ? narration.elapsedMs / narration.durationMs : undefined} progressDurationMs={narration?.durationMs}>{children}</HouseResultLayout></>
    : <>{children}</>;
  if (outgoingDissolve) return currentNode;
  const canDissolve = !thought && shouldCrossDissolveWerewolf(previousCue, cue);
  const dissolveProgress = canDissolve ? stageDissolveProgress(elapsed, paused, reduced) : 1;
  const outgoingElapsed = previousCue ? Math.max(0, previousCue.baseDurationMs - 1) : 0;
  const outgoingNode = canDissolve && dissolveProgress < 1 && previousCue ? (
    <SceneThinkingProvider thought={null}>
      <WerewolfHouseLayout cue={previousCue} elapsed={outgoingElapsed} readingElapsed={outgoingElapsed} holding outgoingDissolve paused reduced logoUrl={logoUrl}>
        <WerewolfContentFrame compactResults hideHouseCaption outgoingDissolve cue={previousCue} scene={previousScene} elapsed={outgoingElapsed} readingElapsed={outgoingElapsed} paused reduced />
      </WerewolfHouseLayout>
    </SceneThinkingProvider>
  ) : null;
  return <StageCrossDissolve progress={dissolveProgress} outgoing={outgoingNode} incoming={currentNode} />;
}

export function WerewolfWatchStage({cue, scene, elapsed, reduced, director, holding, preparing = false, error = null, status, contextLabel, navigationRevision = 0, previousCue, previousScene = null, nextCue, houseNarration, hideHouseCaption}: Neighbors & {houseNarration?: NarrationWindow | null; cue: WerewolfWatchCue | null; scene: AcceptedVisualScene | null; elapsed: number; reduced: boolean; director: Pick<PresentationDirector<WerewolfWatchCue>, "manualAdvance" | "setReady" | "getSpeechElapsedBaseMs" | "getSnapshot">; holding: boolean; preparing?: boolean; error?: string | null; status?: string; contextLabel?: string; navigationRevision?: number}) {
  const moment = cue ? werewolfCueMoment(cue) : null;
  const holdingSolo = holding && cue && moment?.actor && !cue.ballot && !cue.nightAction && cue.moment.entry.kind !== "night" && cue.moment.entry.kind !== "vote" && !werewolfPortraitRoom(cue);
  const holdingRoomSpeech = holding && cue && moment?.spoken && werewolfPortraitRoom(cue);
  const stageElapsed = cue && (holdingSolo || holdingRoomSpeech) ? Math.min(elapsed, Math.max(0, cue.baseDurationMs - (holdingSolo ? SOLO_EXIT_MS : SCENE_EXIT_HOLD_MS + VISUAL_SPEECH_FADE_MS) - 1)) : elapsed;
  const narration = hideHouseCaption ? houseNarration : null;
  const waitingLabel = preparing
    ? "Preparing the village…"
    : error
      ? "Could not load this scene."
      : status === "in_progress"
        ? "Waiting for the next scene…"
        : status === "suspended"
          ? "Game paused. Waiting for the House…"
          : holding
            ? "End of available conversation"
            : "Preparing the village…";
  const sceneContent = cue && moment ? <SceneContent hideHouseCaption previousCue={previousCue} nextCue={nextCue} key={scene ? `${scene.id}:${scene.version}` : "portrait"} navigationRevision={navigationRevision} cue={cue} moment={moment} scene={scene} elapsed={stageElapsed} freezeReading={Boolean(holdingSolo || holdingRoomSpeech)} reduced={reduced} director={director} /> : <WatchWaiting label={waitingLabel} />;
  return <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-black" data-werewolf-stage data-cursor={cue?.moment.cursor} data-elapsed={Math.floor(elapsed)} onClick={event => {if (!(event.target instanceof Element) || !event.target.closest("button,a,input,select,summary")) director.manualAdvance();}}>
    <div className="z-20 shrink-0 truncate border-b border-white/10 bg-black/80 px-4 py-2 text-xs text-white/60" data-watch-context>{cue?.nightAction ? `Night ${cue.moment.snapshot.day} · ${cue.nightAction.kind === "hunt" ? "The hunt" : cue.nightAction.kind === "protect" ? "Doctor" : cue.nightAction.kind === "snipe" ? "Hunter · Snipe" : "Seer"}` : contextLabel ?? moment?.title ?? "The village"}</div>
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      {cue ? <WerewolfHouseLayout cue={cue} previousCue={previousCue} previousScene={previousScene} elapsed={elapsed} readingElapsed={director.getSpeechElapsedBaseMs()} holding={holding} paused={!director.getSnapshot().isPlaying} reduced={reduced} narration={narration}>{sceneContent}</WerewolfHouseLayout> : sceneContent}
      {cue && holding && status === "in_progress" && director.getSnapshot().isPlaying && <WatchBuffering />}
    </div>
  </div>;
}
function SceneContent({cue, moment, scene, elapsed, freezeReading, reduced, director, navigationRevision, previousCue, nextCue, hideHouseCaption}: Neighbors & {navigationRevision: number; cue: WerewolfWatchCue; moment: ReturnType<typeof replayMoment>; scene: AcceptedVisualScene | null; elapsed: number; freezeReading: boolean; reduced: boolean; director: Pick<PresentationDirector<WerewolfWatchCue>, "manualAdvance" | "setReady" | "getSpeechElapsedBaseMs" | "getSnapshot">}) {
  const shot = scene?.shots ? selectVisualShot(scene.shots, moment.actor?.id) : null;
  const covered = Boolean(scene && moment.actor && (shot ? shot.visibleParticipantIds.includes(moment.actor.id) : scene.anchors.some(anchor => anchor.playerId === moment.actor?.id && anchor.confidence === "clear")));
  const readinessKey = `${cue.key}:${shot?.imageUrl ?? scene?.imageUrl ?? moment.actor?.avatarUrl ?? "none"}`;
  const initialReady = cue.nightDecision ? !moment.actor?.avatarUrl : !cue.nightAction && cue.moment.entry.kind === "night" ? true : cue.transformation && elapsed < cue.transformation.durationMs ? false : cue.nightAction ? cue.nightAction.kind !== "hunt" || !scene : !covered && !moment.actor?.avatarUrl;
  const [readiness, setReadiness] = useState({key: readinessKey, ready: initialReady, timedOut: false});
  if (readiness.key !== readinessKey) setReadiness({key: readinessKey, ready: initialReady, timedOut: false});
  const ready = readiness.key === readinessKey ? readiness.ready : initialReady;
  const timedOut = readiness.key === readinessKey && readiness.timedOut;
  const onReady = useCallback((value: boolean) => {
    setReadiness(current => current.key === readinessKey && current.ready !== value ? {...current, ready: value} : current);
  }, [readinessKey]);
  useLayoutEffect(() => { director.setReady(cue.key, ready); }, [director, cue.key, ready]);
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => setReadiness(current => current.key === readinessKey ? {...current, timedOut: true, ready: true} : current), 8000);
    return () => clearTimeout(timer);
  }, [readinessKey, ready]);
  return <WerewolfContentFrame compactResults hideHouseCaption={hideHouseCaption} previousCue={previousCue} nextCue={nextCue} cue={cue} scene={scene} elapsed={elapsed} reduced={reduced} navigationRevision={navigationRevision}
    timedOut={timedOut} readingElapsed={freezeReading || moment.retrospective ? Math.min(director.getSpeechElapsedBaseMs(), elapsed) : director.getSpeechElapsedBaseMs()} paused={!director.getSnapshot().isPlaying} onReady={onReady ?? ignoreReadiness} />;
}

/** Content only: browser readiness and export preparation own loading independently. */
export function WerewolfContentFrame({compactResults = false, outgoingDissolve = false, cue: sourceCue, scene: sourceScene, elapsed, reduced, navigationRevision = 0, timedOut = false, readingElapsed: readingTime = elapsed, paused = false, onReady, previousCue: sourcePreviousCue, nextCue: sourceNextCue, hideHouseCaption}: Neighbors & {
  compactResults?:boolean; outgoingDissolve?:boolean; cue: WerewolfWatchCue; scene: AcceptedVisualScene | null; elapsed: number; reduced: boolean;
  navigationRevision?: number; timedOut?: boolean; readingElapsed?: number; paused?: boolean; onReady?: (ready: boolean) => void;
}) {
  const publicDelivery = usePublicMediaDelivery();
  const {cue, scene, previousCue, nextCue} = useMemo(() => publicMediaDeliveryView({cue:sourceCue, scene:sourceScene, previousCue:sourcePreviousCue, nextCue:sourceNextCue}, publicDelivery), [sourceCue, sourceScene, sourcePreviousCue, sourceNextCue, publicDelivery]);
  const moment = werewolfCueMoment(cue);
  const shot = scene?.shots ? selectVisualShot(scene.shots, moment.actor?.id) : null;
  const covered = Boolean(scene && moment.actor && (shot ? shot.visibleParticipantIds.includes(moment.actor.id) : scene.anchors.some(anchor => anchor.playerId === moment.actor?.id && anchor.confidence === "clear")));
  const visual = !cue.nightAction && !moment.retrospective && !cue.ballot && covered && scene && !timedOut;
  const sourceActor = cue.ballot ? cue.moment.snapshot.players.find(p => p.id === cue.ballot?.current.voterId) : moment.actor;
  const actor = sourceActor && moment.pack && cue.moment.wolfForms?.[sourceActor.id]
    ? {...sourceActor, fullBodyReferenceUrl: cue.moment.wolfForms[sourceActor.id]} : sourceActor;
  const lead = cue.transformation?.durationMs ?? 0;
  const sceneElapsed = Math.max(0, elapsed - lead);
  const readingElapsed = Math.max(0, readingTime - lead);
  const text = cue.moment.entry.kind === "ballot" ? moment.spoken ? moment.text : "" : cue.ballot ? cue.moment.snapshot.players.find(p => p.id === cue.ballot?.current.targetId)?.name ?? "" : moment.text;
  const backgroundUrl = werewolfBackdrop(cue);
  if (cue.reprise) return <WerewolfEnding compact={compactResults} snapshot={cue.moment.snapshot} backgroundUrl={backgroundUrl} />;
  const beat: Extract<VisualPresentationBeat, {kind:"portrait"}> | null = actor ? {
    kind:"portrait", purpose: cue.nightDecision ? "Night decision" : moment.retrospective ? "Retrospective" : cue.ballot ? "Ballot" : cue.moment.chapterId === "introduction" ? "Introduction" : moment.spoken ? "Conversation" : "Farewell",
    caption: cue.nightDecision ? "Tonight’s choice" : moment.retrospective ? `Retrospective · ${moment.part ?? "Contestant"}` : cue.ballot ? "Vote to eliminate" : cue.moment.chapterId === "introduction" ? "Introduction" : moment.spoken ? moment.pack ? "Pack conversation" : "Conversation" : "",
    roleLabel: cue.moment.snapshot.audience === "omniscient" || moment.retrospective ? actor.role ?? undefined : undefined,
    player: {...actor, persona: ""},
    speech: {id:cue.key, playerId:actor.id, speaker:actor.name, text, portrait:{avatarUrl:actor.avatarUrl, persona:""}},
  } : null;
  const room = werewolfPortraitRoom(cue);
  const previousMoment = previousCue ? werewolfCueMoment(previousCue) : null;
  const previousEntry = previousCue?.moment.entry;
  const previousRoomSpeech = previousEntry && previousMoment?.spoken && !previousMoment.retrospective
    && (previousEntry.kind === "discussion" || previousEntry.kind === "conversation" || previousEntry.kind === "proposal" || previousEntry.kind === "speech" && previousMoment.pack);
  const previousRoomSpeakerId = previousRoomSpeech && previousMoment.pack === moment.pack && previousEntry.day === cue.moment.entry.day
    && room?.participants.some(player => player.id === previousMoment.actor?.id) ? previousMoment.actor!.id : null;
  const sharedBackdrop = Boolean(hideHouseCaption && moment.house);
  if (cue.transformation && elapsed < lead) return <WerewolfTransformationStage wolves={werewolfTransformationCast(cue)} elapsed={elapsed} reduced={reduced} onReady={onReady} />;
  if (!cue.nightAction && cue.moment.entry.kind === "night" && (cue.moment.entry.killedId || cue.moment.entry.snipeKilledId)) return <WerewolfNightOutcome compact={compactResults} cue={cue} elapsed={elapsed} reduced={reduced} hideCaption={sharedBackdrop} sharedBackdrop={sharedBackdrop} />;
  if (!cue.ballot && cue.moment.entry.kind === "vote" && cue.moment.entry.result.eliminatedId) return <WerewolfVoteOutcome compact={compactResults} cue={cue} elapsed={elapsed} reduced={reduced} hideCaption={hideHouseCaption} sharedBackdrop={sharedBackdrop} onReady={onReady} />;
  if (cue.nightAction?.kind === "hunt") return <WerewolfHuntStage cue={cue} scene={timedOut ? null : scene} sharedBackdrop={sharedBackdrop} onReady={onReady ?? ignoreReadiness} />;
  if (cue.nightAction && !cue.nightDecision) return <WerewolfRoleStage action={cue.nightAction} players={cue.moment.snapshot.players} sharedBackdrop={sharedBackdrop} />;
  if (cue.ballot && beat) return <VotePresentation backgroundUrl={backgroundUrl} beat={beat} ledger={cue.ballot}
    roster={cue.moment.snapshot.players.map(p => ({id:p.id, name:p.name, persona:"", avatarUrl:p.avatarUrl ?? undefined}))}
    elapsedMs={sceneElapsed} readingElapsedMs={readingElapsed} reducedMotion={reduced}
    paused={paused} staticSpeech={cue.moment.entry.kind !== "ballot"} silent={cue.moment.entry.kind === "ballot" ? !moment.spoken : cue.ballot.current.targetId === null} hideSpeech={outgoingDissolve} onImageReady={() => onReady?.(true)} />;
  return <>
    {visual ? <VisualSceneView paused={paused} navigationRevision={navigationRevision} scene={scene} focusPlayerId={moment.actor?.id} fitShortThought={Boolean(cue.transformation)} speech={!outgoingDissolve && moment.spoken && moment.actor ? {id: cue.key, playerId: moment.actor.id, speaker: moment.speaker, text: moment.text, portrait: {avatarUrl: moment.actor.avatarUrl, persona: "", personaKey: moment.actor.personaKey}} : null} elapsedMs={sceneElapsed} readingElapsedMs={readingElapsed} reducedMotion={reduced} onReadyChange={onReady} /> : room ? <PortraitRoom navigationRevision={navigationRevision} paused={paused} onReadyChange={onReady} previousSpeakerId={previousRoomSpeakerId} floorPerspective backgroundUrl={backgroundUrl} beat={room} elapsedMs={sceneElapsed} readingElapsedMs={readingElapsed} reducedMotion={reduced} controlsInset={0} speechPresentation="scene" hideSpeech={outgoingDissolve} onImageReady={() => onReady?.(true)} /> : beat ? <WerewolfSoloShot cue={cue} previousCue={previousCue} nextCue={nextCue} backgroundUrl={backgroundUrl} beat={beat} elapsedMs={sceneElapsed} readingElapsedMs={readingElapsed}
      paused={paused} compactSideBySide={moment.pack} speechPresentation={moment.retrospective || cue.nightDecision ? "solo" : "scene"} reducedMotion={reduced} hideSpeech={outgoingDissolve || !moment.spoken || moment.house} reserveSpeechSpace={moment.spoken && !moment.house} onImageReady={() => onReady?.(true)} /> : <RoomBackdrop source={backgroundUrl} />}
    {moment.house && !hideHouseCaption && !cue.ballot && <HouseNarration centered={werewolfHouseCentered(cue)} text={moment.text} window={{elapsedMs: sceneElapsed, durationMs: Math.max(cue.baseDurationMs, sceneElapsed + 1)}} />}
    {!moment.spoken && !moment.house && <div className="absolute inset-x-4 top-1/2 -translate-y-1/2 mx-auto h-[60%] max-w-xl text-center">
      <HouseMessage text={[moment.text,...moment.details].join("\n")} elapsedMs={sceneElapsed} />
    </div>}
  </>;
}
