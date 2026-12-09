"use client";

import {characterImageError} from "@/components/character/image-error";
import {useLayoutEffect,useRef,useState} from "react";
import type {AcceptedVisualScene} from "@influence/engine/visual-mode";
import {useSampledStage} from "@/components/watch/sampled-stage";
import {useSceneThinking} from "@/components/watch/watch-thinking";
import {TimedSpeech} from "./timed-speech";
import {VisualSceneView, type SceneComposition} from "./visual-scene-view";
import type {PortraitRoom} from "./portrait-room";
import {portraitRoomPage,portraitRoomPageCount,roomSpeechDurationMs,PORTRAIT_ROOM_PAGE_SIZE} from "./portrait-room-pagination";
import {DEFAULT_ROOM_BACKDROP} from "./stage-backdrop";

type RoomProps = Parameters<typeof PortraitRoom>[0];
type Player = RoomProps["beat"]["participants"][number];
type Dimensions = {width:number;height:number};

/** Presentation coordinates only; these never become accepted scenes or model observations. */
export function composeRoomCast(players: readonly Player[], images: Record<string, Dimensions>, viewport?: Dimensions): SceneComposition {
  const columns = Math.min(4, players.length), rows = Math.ceil(players.length / columns);
  const roomHeight = viewport && viewport.width > 0 && viewport.height > 0 ? 1600 * viewport.height / viewport.width : 900;
  const height = viewport ? Math.min(roomHeight * (rows === 1 ? .48 : .34), rows === 1 ? 1100 : 680) : Math.min(570, 660 / Math.max(1, rows) * 1.2);
  const cast = players.map((player,index) => {
    const row = Math.floor(index / columns), count = Math.min(columns, players.length - row * columns);
    const depth = rows - row - 1;
    const slot = 1440 / (count + (rows > 1 ? .5 : 0));
    const source = player.fullBodyReferenceUrl!;
    const dimensions = images[source];
    const bodyHeight = height / (1 + depth * (viewport ? .18 : .28));
    const width = dimensions ? Math.min(slot * .85, bodyHeight * dimensions.width / dimensions.height) : 0;
    const actualHeight = dimensions ? width * dimensions.height / dimensions.width : 0;
    // Alternate floor positions; distant rows recede toward the central vanishing point.
    const stagger = rows > 1 ? (row % 2 ? .25 : -.25) : 0;
    const center = 800 + slot * (index % columns - (count - 1) / 2 + stagger) / (1 + depth * .08);
    const floor = viewport ? roomHeight * .91 - depth * roomHeight * .10 : 790 - depth * 170;
    const frame = {left:center - width / 2,
      top:floor - actualHeight, width, height:actualHeight};
    const head = player.headRectangle ?? {x:.4,y:.04,width:.2,height:.16};
    return {id:player.id,name:player.name,items:player.items,source,frame,labelTop:viewport ? frame.top : floor-bodyHeight,
      head:{x:(frame.left + head.x * width)/1600,y:(frame.top + head.y * actualHeight)/roomHeight,
        width:head.width * width/1600,height:head.height * actualHeight/roomHeight}};
  });
  return {width:1600,height:roomHeight,ready:cast.every(player => images[player.source]),cast};
}

/** A DOM composite uses the exact Visual Mode camera, thought focus and speech renderer. */
export function ComposedRoom({beat, backgroundUrl = DEFAULT_ROOM_BACKDROP, onImageReady, onReadyChange, hideSpeech, paginateLargeCast, previousSpeakerId = null, ...props}: RoomProps) {
  const sampled = useSampledStage();
  const thought = useSceneThinking();
  const [missing,setMissing] = useState<string|null>(null);
  const [loaded,setLoaded] = useState<Record<string,Dimensions>>({});
  const frame=useRef<HTMLElement>(null);
  const [size,setSize]=useState({width:0,height:0});
  useLayoutEffect(()=>{
    const element=frame.current;if(!element)return;
    const measure=()=>setSize(previous=>previous.width===element.clientWidth && previous.height===element.clientHeight ? previous : {width:element.clientWidth,height:element.clientHeight});
    measure();const observer=new ResizeObserver(measure);observer.observe(element);return()=>observer.disconnect();
  },[]);
  if (missing && (missing===backgroundUrl || beat.participants.some(player => player.fullBodyReferenceUrl === missing))) throw new Error(`Frozen room image is missing: ${missing}`);
  const images = {...loaded,...sampled?.images};
  const ensemble = beat.participants.length > 8;
  const available=Math.max(0,size.height-props.controlsInset);
  const actor = beat.participants.find(player => player.id === beat.speech.playerId);
  const duration=roomSpeechDurationMs(beat.speech.text,beat.participants.length,Boolean(paginateLargeCast));
  const paged=ensemble && !thought && size.width>0 && (size.width<320 || available<240) && Boolean(actor);
  const page=paged ? portraitRoomPage(props.readingElapsedMs,duration,beat.participants.length) : 0;
  const guests=actor ? beat.participants.filter(player=>player.id!==actor.id) : [];
  const visible=paged && actor ? [actor,...guests.slice(page*PORTRAIT_ROOM_PAGE_SIZE,(page+1)*PORTRAIT_ROOM_PAGE_SIZE)] : beat.participants;
  const floor=beat.participants.length>4 || size.width>0 && available>size.width*.7;
  const composition = {...composeRoomCast(visible,images,floor ? {width:size.width,height:available} : undefined),fitCast:visible.length>1,ensemble,floor};
  const scene: AcceptedVisualScene = {id:`composed:${backgroundUrl}:${visible.map(player=>player.id).join(":")}`,
    roomId:"lobby",version:1,imageUrl:backgroundUrl,annotatedImageUrl:"",participantIds:visible.map(player=>player.id),
    anchors:composition.cast.map((player,index) => ({playerId:player.id,label:index+1,confidence:"clear" as const,head:player.head}))};
  const roomProgress=thought ? thought.elapsedMs/Math.max(1,thought.durationMs) : Math.max(0,(props.readingElapsedMs-650)/Math.max(1,duration-1050));
  return <section ref={frame} aria-label={beat.roomLabel ?? "Mingle room"} data-composed-room data-cast-page={paged ? page : undefined} data-cast-pages={paged ? portraitRoomPageCount(beat.participants.length) : undefined} style={{paddingBottom:floor ? props.controlsInset : 0}} className="relative flex min-h-0 flex-1 flex-col">
    {/* eslint-disable @next/next/no-img-element -- frozen cutouts must expose natural dimensions before shared camera layout */}
    {beat.participants.map(player => <img key={player.id} src={player.fullBodyReferenceUrl!} alt="" aria-hidden="true" data-composed-preload
      className="hidden" onError={event => void characterImageError(event,() => setMissing(player.fullBodyReferenceUrl!))} onLoad={event => {
        const {naturalWidth:width,naturalHeight:height} = event.currentTarget;
        setLoaded(previous => previous[player.fullBodyReferenceUrl!]?.width === width && previous[player.fullBodyReferenceUrl!]?.height === height
          ? previous : {...previous,[player.fullBodyReferenceUrl!]:{width,height}});
      }} />)}
    <VisualSceneView {...props} controlsInset={floor ? 0 : props.controlsInset} previousFocusPlayerId={previousSpeakerId} speechDurationMs={duration} scene={scene} composition={composition} focusPlayerId={beat.speech.playerId ?? undefined} focusActor={actor}
      speech={hideSpeech ? null : {...beat.speech,portrait:actor}} onReadyChange={ready => {onReadyChange?.(ready); if (ready) onImageReady?.();}} />
    <div data-room-context-label className={`pointer-events-none absolute inset-x-0 h-4 text-center text-xs font-medium text-[#e6ce9a] ${composition.fitCast ? "top-0" : "top-3"}`}>
      <TimedSpeech literal text={beat.roomLabel ?? `Mingle${beat.roomNumber === null ? "" : ` · Room ${beat.roomNumber}`}`} elapsedMs={props.readingElapsedMs} progress={roomProgress} pageCounter={false} className="h-full text-xs leading-4"/>
    </div>
  </section>;
}
