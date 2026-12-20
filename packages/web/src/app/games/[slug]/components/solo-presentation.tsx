"use client";

import {characterImageError} from "@/components/character/image-error";
import {validHeadRectangle} from "@influence/engine/character-portrait";
import {useSampledStage} from "@/components/watch/sampled-stage";
import {useBubbleTypography} from "@/components/watch/use-bubble-typography";
import {useSceneThinking} from "@/components/watch/watch-thinking";
import {thinkingFocus, ThinkingFocusOverlay} from "@/components/watch/thinking-focus";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { resolveAgentAvatarUrl } from "@/components/agent-avatar";
import {SpeechBubble} from "@/components/watch/speech-bubble";
import type { VisualPresentationBeat } from "./visual-presentation";
import { layoutSoloPresentation } from "./solo-presentation-layout";
import { SOLO_IMAGE_FADE_MS, soloPresentationMotion } from "./solo-presentation-timing";
import { SCENE_SPEECH_START_MS, sceneSpeechOpacity } from "./scene-speech-timing";
import { DEFAULT_ROOM_BACKDROP, RoomBackdrop } from "./stage-backdrop";
import backdropStyles from "./stage-backdrop.module.css";

/** Frozen character art, never a generated talking-head clip or an inferred crop. */
export function SoloPresentation({ beat, elapsedMs, readingElapsedMs = elapsedMs, paused = false, reducedMotion = false, controlsInset = 0, topInset = 0, speechPresentation = "solo", imageOpacity, onImageReady, onReadyChange, continuousImage = false, backgroundUrl, hideSpeech = false, reserveSpeechSpace = !hideSpeech, staticSpeech = false, compactSideBySide = false, renderOverlay }: {
  beat: Extract<VisualPresentationBeat, { kind: "portrait" }>;
  elapsedMs: number;
  readingElapsedMs?: number;
  paused?: boolean;
  reducedMotion?: boolean;
  controlsInset?: number;
  topInset?: number;
  speechPresentation?: "solo" | "scene";
  /** The ballot collection takes over these exact pixels at the end of its reveal. */
  imageOpacity?: number;
  hideSpeech?: boolean;
  /** Keep the character anchored when hiding only the outgoing speech bubble. */
  reserveSpeechSpace?: boolean;
  backgroundUrl?: string;
  /** Canonical ballot labels are short receipt facts, not timed dialogue pages. */
  staticSpeech?: boolean;
  /** Keep full-body pack art legible in short, narrow players. */
  compactSideBySide?: boolean;
  /** Optional stage-anchored overlay (e.g. fading-out voting results card during Elimination -> Farewell handoff). */
  renderOverlay?: (stageHeight: number) => ReactNode;
  onImageReady?: (source: string | null) => void;
  onReadyChange?: (ready: boolean) => void;
  continuousImage?: boolean;
}) {
  const { player, speech } = beat;
  const sampled = useSampledStage();
  const motion = speechPresentation === "scene"
    ? { imageOpacity: 1, speechOpacity: sceneSpeechOpacity(speech.text, elapsedMs, reducedMotion), speechElapsedMs: elapsedMs - SCENE_SPEECH_START_MS }
    : soloPresentationMotion(speech.text, elapsedMs, paused, reducedMotion);
  const portraitOpacity = sampled?.continuedActorId === player.id && elapsedMs < SOLO_IMAGE_FADE_MS
    ? 1 : motion.imageOpacity;
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(new Set());
  const fullBody = player.fullBodyReferenceUrl && !failedImages.has(player.fullBodyReferenceUrl) ? player.fullBodyReferenceUrl : null;
  const portrait = resolveAgentAvatarUrl(player.avatarUrl, player.persona, player.name, player.personaKey);
  const source = fullBody ?? (failedImages.has(portrait) ? resolveAgentAvatarUrl(null, player.persona, player.name, player.personaKey) : portrait);
  const frame = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [loaded, setLoaded] = useState({ source: "", width: 0, height: 0 });
  const [missing,setMissing] = useState<string|null>(null);
  if (missing === source) throw new Error(`Character image could not be loaded: ${source}`);
  const known = sampled?.images[source];
  const effectiveLoaded = loaded.source === source && loaded.width > 0 && loaded.height > 0
    ? loaded
    : known && known.width > 0 && known.height > 0
      ? { source, width: known.width, height: known.height }
      : loaded;
  const imageKnown = effectiveLoaded.source === source && effectiveLoaded.width > 0 && effectiveLoaded.height > 0;
  useLayoutEffect(()=>{onReadyChange?.(imageKnown);},[imageKnown,onReadyChange]);
  // A retained or sampled-stage image may not fire a fresh load event on mount or cue change.
  // Announce the resolved source synchronously before paint so ballot flights and readiness match frame 0.
  useLayoutEffect(() => {
    if (imageKnown) onImageReady?.(source);
  }, [imageKnown, source, onImageReady]);
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => setSize(previous => previous.width === element.clientWidth && previous.height === element.clientHeight
      ? previous : { width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const thought = useSceneThinking();
  const geometry = layoutSoloPresentation(size.width, size.height, imageKnown ? effectiveLoaded.width : 0,
    imageKnown ? effectiveLoaded.height : 0, Boolean(fullBody), controlsInset, 440, player.headRectangle, reserveSpeechSpace, compactSideBySide, topInset);
  const headRect = validHeadRectangle(player.headRectangle) ? player.headRectangle : {x:.38, y:.05, width:.24, height:.16};
  const topBound = Math.max(0, topInset);
  const stageAvailable = Math.max(0, size.height - controlsInset);
  const available = Math.max(0, stageAvailable - topBound);
  const face = fullBody ? headRect : {x:.24,y:.12,width:.52,height:.52};
  const focus = thinkingFocus(size.width, stageAvailable, {left:geometry.image.left + geometry.image.width * face.x,
    top:geometry.image.top + geometry.image.height * face.y, width:geometry.image.width * face.width, height:geometry.image.height * face.height},
    thought?.focus ?? 0, !fullBody, reducedMotion, undefined, true);
  const speechBox = geometry.bubble;
  const headerParts = speech.formalLabel
    ? [player.name, speech.formalLabel]
    : compactSideBySide
      ? [player.name, beat.roleLabel ?? beat.caption ?? beat.purpose]
      : [player.name, beat.roleLabel, player.items?.length ? { kind: "items" as const, items: player.items } : null, beat.caption ?? beat.purpose];
  const speechFit = useBubbleTypography(frame, speech.text, speechBox, "speech", available < 300 || size.width < 480 && available < 340,
    undefined, headerParts);
  const fittedSpeechWidth = speechFit.typography?.width ?? speechBox.width;
  const fittedSpeechHeight = speechFit.typography?.height ?? speechBox.height;
  const bubbleTop = geometry.beside && fullBody
    ? Math.max(topBound + 12, Math.min(stageAvailable - 12 - fittedSpeechHeight, geometry.headCenterY - Math.min(44, fittedSpeechHeight * .35)))
    : geometry.above
      ? Math.max(topBound + 8, speechBox.top + (speechBox.height - fittedSpeechHeight))
      : fullBody
        ? Math.max(speechBox.top, speechBox.top + (speechBox.height - fittedSpeechHeight))
        : speechBox.top;
  const bubble = {...speechBox, width:fittedSpeechWidth, height:fittedSpeechHeight,
    left:speechBox.left + (geometry.beside ? 0 : (speechBox.width - fittedSpeechWidth) / 2),
    top:bubbleTop};
  const tailLeft = Math.max(16, Math.min(bubble.width - 16, geometry.headCenterX - bubble.left));
  const tailTop = Math.max(16, Math.min(bubble.height - 16, geometry.headCenterY - bubble.top));
  return <section ref={frame} aria-label={`${beat.purpose}: ${player.name}`} data-solo-image={fullBody ? "full-body" : "portrait"}
    className="relative min-h-0 w-full flex-1 overflow-hidden bg-black">
    <div data-thinking-camera className="absolute inset-0" style={focus.backgroundStyle}>
      <RoomBackdrop source={backgroundUrl ?? DEFAULT_ROOM_BACKDROP} />
      <div data-thinking-foreground className="absolute inset-0" style={focus.relativeForegroundStyle}>
        {/* eslint-disable-next-line @next/next/no-img-element -- frozen game image, with a static portrait only when full-body art is unavailable */}
        <img data-solo-portrait data-head-x={face.x} data-head-y={face.y} data-head-width={face.width} data-head-height={face.height} key={source} src={source} alt={player.name}
          onLoad={event => {
            setLoaded({ source, width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight });
            onImageReady?.(source);
          }}
          onError={event => void characterImageError(event, () => {
            if (source === resolveAgentAvatarUrl(null, player.persona, player.name, player.personaKey)) {setMissing(source);return;}
            setFailedImages(previous => new Set(previous).add(source));
            onImageReady?.(null);
          }, () => setMissing(source))}
          className={`absolute max-w-none ${fullBody ? `object-contain ${backdropStyles.featheredBody}` : "rounded-full object-cover shadow-2xl ring-1 ring-white/30"}`} style={{ ...geometry.image, opacity: imageOpacity ?? (continuousImage ? 1 : portraitOpacity) }} />
      </div>
    </div>
    {!thought && !hideSpeech && motion.speechOpacity > 0 && <SpeechBubble wrapSpeaker={compactSideBySide} speaker={player.name} formalLabel={speech.formalLabel} caption={beat.caption ?? beat.purpose} roleLabel={beat.roleLabel} itemLabels={player.items}
      text={speech.text} box={bubble} opacity={motion.speechOpacity} typography={speechFit.typography} padding={speechFit.padding} headerStyle={speechFit.headerStyle} staticSpeech={staticSpeech}
      elapsedMs={speechPresentation === "scene" ? readingElapsedMs - SCENE_SPEECH_START_MS : soloPresentationMotion(speech.text, readingElapsedMs).speechElapsedMs}
      tail={{side:geometry.beside ? "left" : geometry.above ? "bottom" : "top",style:geometry.beside ? {top:(fullBody ? tailTop : bubble.height / 2) - 8} : {left:tailLeft - 8}}}/>}
    {renderOverlay?.(size.height > 0 ? size.height : 720)}
    <ThinkingFocusOverlay frame={frame} layout={focus} />
  </section>;
}
