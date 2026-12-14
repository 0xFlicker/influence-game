"use client";

import {characterImageError} from "@/components/character/image-error";
import {useLayoutEffect,useRef,useState} from "react";
import type {AcceptedVisualScene} from "@influence/engine/visual-mode";
import {useSampledStage} from "@/components/watch/sampled-stage";
import {useSceneThinking} from "@/components/watch/watch-thinking";
import {TimedSpeech} from "./timed-speech";
import {VisualSceneView, type SceneComposition} from "./visual-scene-view";
import type {PortraitRoom} from "./portrait-room";
import {sceneSpeechDurationMs} from "./scene-speech-timing";
import {DEFAULT_ROOM_BACKDROP} from "./stage-backdrop";

type RoomProps = Parameters<typeof PortraitRoom>[0];
type Player = RoomProps["beat"]["participants"][number];
type Dimensions = {width:number;height:number};

const ROOM_WIDTH = 1600;
const ROOM_HEIGHT = 900;

/**
 * Presentation coordinates only; these never become accepted scenes or model observations.
 *
 * Keeps the room a true 16:9 (1600x900) stage locked 1:1 to the room backdrop (no parallax drift):
 * - Every player stays realistically human-sized (~48–60% of stage height) firmly on the floor.
 * - Casts of 5+ arrange into two staggered, naturally overlapping rows (back row peeking cleanly
 *   between front-row shoulders, painted back-to-front so every face remains unobstructed).
 * - On narrow/portrait screens, VisualSceneView smoothly pans the unified 16:9 room + cast to
 *   center the active speaker just like Visual Mode.
 */
export function composeRoomCast(players: readonly Player[], images: Record<string, Dimensions>, _viewport?: Dimensions): SceneComposition {
  void _viewport;
  const count = players.length;
  const twoRows = count >= 5;
  const backCount = twoRows ? Math.ceil(count / 2) : 0;
  const frontCount = twoRows ? count - backCount : count;

  // Compute staggered X centers per row so back-row heads sit cleanly in the gaps between front-row players.
  const backCenters: number[] = [];
  const frontCenters: number[] = [];
  if (!twoRows) {
    const step = count === 2 ? 480 : count === 3 ? 390 : 350;
    const span = count > 1 ? (count - 1) * step : 0;
    const start = (ROOM_WIDTH - span) / 2;
    for (let i = 0; i < count; i++) frontCenters.push(start + i * step);
  } else {
    // Spread across [margin .. ROOM_WIDTH - margin] with a half-step stagger between rows.
    const margin = count >= 11 ? 145 : count >= 9 ? 175 : 210;
    const usable = ROOM_WIDTH - margin * 2;
    if (backCount > frontCount) {
      // Odd cast (e.g. 5=3+2, 7=4+3, 9=5+4, 11=6+5): front sits directly in the midpoints of back.
      const step = backCount > 1 ? usable / (backCount - 1) : 0;
      for (let i = 0; i < backCount; i++) backCenters.push(margin + i * step);
      for (let i = 0; i < frontCount; i++) frontCenters.push(margin + (i + 0.5) * step);
    } else {
      // Even cast (e.g. 6=3+3, 8=4+4, 10=5+5, 12=6+6): back & front offset symmetrically by half a step.
      const step = usable / (backCount - 0.5);
      for (let i = 0; i < backCount; i++) backCenters.push(margin + i * step);
      for (let i = 0; i < frontCount; i++) frontCenters.push(margin + (i + 0.5) * step);
    }
  }

  // Keep every player realistically scaled relative to the room regardless of cast count.
  const frontBodyHeight = count <= 4 ? 535 : count <= 8 ? 520 : 500;
  const backBodyHeight = count <= 8 ? 460 : 438;
  const frontFloor = 842;
  const backFloor = 768;

  // Emit back row first, then front row so front cutouts naturally overlap back legs/shoulders.
  const cast = players.map((player, index) => {
    const isBack = twoRows && index < backCount;
    const rowIndex = isBack ? index : index - backCount;
    const center = isBack ? backCenters[rowIndex]! : frontCenters[rowIndex]!;
    const bodyHeight = isBack ? backBodyHeight : frontBodyHeight;
    const floor = isBack ? backFloor : frontFloor;
    const source = player.fullBodyReferenceUrl!;
    const dimensions = images[source];
    const maxCutoutWidth = count >= 10 ? 330 : 380;
    const width = dimensions ? Math.min(maxCutoutWidth, bodyHeight * dimensions.width / dimensions.height) : 0;
    const actualHeight = dimensions ? width * dimensions.height / dimensions.width : 0;
    const frame = { left: center - width / 2, top: floor - actualHeight, width, height: actualHeight };
    const head = player.headRectangle ?? { x: .4, y: .04, width: .2, height: .16 };
    return {
      id: player.id,
      name: player.name,
      items: player.items,
      source,
      frame,
      labelTop: frame.top,
      head: {
        x: (frame.left + head.x * width) / ROOM_WIDTH,
        y: (frame.top + head.y * actualHeight) / ROOM_HEIGHT,
        width: head.width * width / ROOM_WIDTH,
        height: head.height * actualHeight / ROOM_HEIGHT,
      },
    };
  });

  return { width: ROOM_WIDTH, height: ROOM_HEIGHT, ready: cast.every(player => Boolean(images[player.source])), cast };
}

/** A DOM composite uses the exact Visual Mode camera, thought focus and speech renderer. */
export function ComposedRoom({beat, backgroundUrl = DEFAULT_ROOM_BACKDROP, onImageReady, onReadyChange, hideSpeech, paginateLargeCast: _paginateLargeCast, previousSpeakerId = null, ...props}: RoomProps) {
  void _paginateLargeCast;
  const sampled = useSampledStage();
  const thought = useSceneThinking();
  const [missing,setMissing] = useState<string|null>(null);
  const [loaded,setLoaded] = useState<Record<string,Dimensions>>({});
  const frame=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    const element=frame.current;if(!element)return;
    const observer=new ResizeObserver(()=>{});observer.observe(element);return()=>observer.disconnect();
  },[]);
  if (missing && (missing===backgroundUrl || beat.participants.some(player => player.fullBodyReferenceUrl === missing))) throw new Error(`Frozen room image is missing: ${missing}`);
  const images = {...loaded,...sampled?.images};
  const actor = beat.participants.find(player => player.id === beat.speech.playerId);
  const duration=sceneSpeechDurationMs(beat.speech.text);
  const visible = beat.participants;
  const composition: SceneComposition = {
    ...composeRoomCast(visible, images),
    fitCast: false,
    panoramic: true,
    floor: true,
  };
  const scene: AcceptedVisualScene = {
    id: `composed:${backgroundUrl}:${visible.map(player=>player.id).join(":")}`,
    roomId: "lobby",
    version: 1,
    imageUrl: backgroundUrl,
    annotatedImageUrl: "",
    participantIds: visible.map(player=>player.id),
    anchors: composition.cast.map((player,index) => ({playerId:player.id,label:index+1,confidence:"clear" as const,head:player.head})),
  };
  const roomProgress=thought ? thought.elapsedMs/Math.max(1,thought.durationMs) : Math.max(0,(props.readingElapsedMs-650)/Math.max(1,duration-1050));
  return <section ref={frame} aria-label={beat.roomLabel ?? "Mingle room"} data-composed-room className="relative flex min-h-0 flex-1 flex-col">
    {/* eslint-disable @next/next/no-img-element -- frozen cutouts must expose natural dimensions before shared camera layout */}
    {beat.participants.filter(player => !sampled?.images[player.fullBodyReferenceUrl!]).map(player => <img key={player.id} src={player.fullBodyReferenceUrl!} alt="" aria-hidden="true" data-composed-preload
      className="hidden" onError={event => void characterImageError(event,() => setMissing(player.fullBodyReferenceUrl!))} onLoad={event => {
        const {naturalWidth:width,naturalHeight:height} = event.currentTarget;
        setLoaded(previous => previous[player.fullBodyReferenceUrl!]?.width === width && previous[player.fullBodyReferenceUrl!]?.height === height
          ? previous : {...previous,[player.fullBodyReferenceUrl!]:{width,height}});
      }} />)}
    <VisualSceneView {...props} controlsInset={props.controlsInset} previousFocusPlayerId={previousSpeakerId} speechDurationMs={duration} scene={scene} composition={composition} focusPlayerId={beat.speech.playerId ?? undefined} focusActor={actor}
      speech={hideSpeech ? null : {...beat.speech,portrait:actor}} onReadyChange={ready => {onReadyChange?.(ready); if (ready) onImageReady?.();}} />
    <div data-room-context-label className="pointer-events-none absolute inset-x-0 top-2 h-4 text-center text-xs font-medium text-[#e6ce9a]">
      <TimedSpeech literal text={beat.roomLabel ?? `Mingle${beat.roomNumber === null ? "" : ` · Room ${beat.roomNumber}`}`} elapsedMs={props.readingElapsedMs} progress={roomProgress} pageCounter={false} className="h-full text-xs leading-4"/>
    </div>
  </section>;
}
