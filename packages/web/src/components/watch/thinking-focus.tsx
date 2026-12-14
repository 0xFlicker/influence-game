"use client";
import type {CSSProperties, RefObject} from "react";
import type {SceneFrame} from "@/app/games/[slug]/components/visual-scene-layout";
import {ThoughtBubble, useSceneThinking} from "./watch-thinking";
import {useBubbleTypography} from "./use-bubble-typography";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/**
 * Screen-space layered camera for thinking shots: normal framing is unchanged outside a thought shot.
 *
 * When a stage separates background and foreground layers (`layered = true`, the default for
 * composed/solo/diary/format stages), the distant background scales slower with depth parallax and
 * stays strictly pinned to all four viewport edges (zero top/bottom/side letterboxing), while the
 * foreground character translates down and scales up into the spotlight for a realistic 3D dolly-in.
 *
 * When a stage renders a single baked scene (`layered = false`, e.g. Visual Mode), `mediaStyle`
 * clamps to all four viewport edges and updates `head` to match so there is still zero letterboxing.
 */
export function thinkingFocus(
  width: number,
  height: number,
  face: SceneFrame,
  progress: number,
  portrait = false,
  reducedMotion = false,
  faceSide?: "left" | "right",
  fitShortFrame = false,
  layered = true,
) {
  const margin = 20, gap = 24;
  const compact = fitShortFrame && height < 340 && width >= height;
  const beside = (width >= 640 || compact) && width >= height;
  const faceOnRight = beside && (faceSide ? faceSide === "right" : face.left + face.width / 2 > width / 2);
  const square = Math.max(0, Math.min(beside ? width * (compact ? .3 : .48) : width - margin * 2, beside ? height - margin * 2 : height * .48));
  const textWidth = Math.max(0, Math.min(760, beside ? width - square - gap - margin * 2 : width - margin * 2));
  const left = beside ? (width - square - gap - textWidth) / 2 : (width - square) / 2;
  const top = beside ? (height - square) / 2 : margin;
  const target = {x:left + (faceOnRight ? textWidth + gap : 0) + square / 2, y:top + square * .46};
  const source = {x:face.left + face.width / 2, y:face.top + face.height / 2};
  const zoom = Math.max(1.12, Math.min(portrait ? 1.65 : 7, square * .58 / Math.max(1, face.width, face.height)));
  const amount = reducedMotion ? (progress > 0 ? 1 : 0) : progress;
  const scale = 1 + (zoom - 1) * amount;
  const rawX = (target.x - source.x * zoom) * amount;
  const rawY = (target.y - source.y * zoom) * amount;

  const minX = Math.min(0, width - width * scale);
  const minY = Math.min(0, height - height * scale);
  const x = layered ? rawX : clamp(rawX, minX, 0);
  const y = layered ? rawY : clamp(rawY, minY, 0);
  const head = {x:source.x * scale + x, y:source.y * scale + y};

  // Distant background depth plane: slower dolly zoom + strictly edge-pinned (zero letterboxing).
  const bgDepth = 0.42;
  const bgZoom = 1 + Math.max(0.18, (zoom - 1) * bgDepth);
  const bgScale = 1 + (bgZoom - 1) * amount;
  const rawBgX = (target.x - source.x * bgZoom) * amount * bgDepth + (width / 2) * (1 - bgScale) * (1 - bgDepth);
  const rawBgY = (target.y - source.y * bgZoom) * amount * bgDepth + (height / 2) * (1 - bgScale) * (1 - bgDepth);
  const bgX = clamp(rawBgX, Math.min(0, width - width * bgScale), 0);
  const bgY = clamp(rawBgY, Math.min(0, height - height * bgScale), 0);

  // Nested foreground transform relative to the background camera so T_bg * T_rel = T_fg exactly.
  const relScale = scale / bgScale;
  const relX = (x - bgX) / bgScale;
  const relY = (y - bgY) / bgScale;

  const box: SceneFrame = {left:beside ? faceOnRight ? left : left + square + gap : margin, top:beside ? Math.max(margin,(height - Math.min(480,height - margin * 2)) / 2) : top + square + gap,
    width:textWidth, height:Math.max(0,beside ? Math.min(480,height - margin * 2) : height - (top + square + gap) - margin)};
  // Reduced motion cuts to a still close-up instead of animating the camera.
  const radius = Math.max(24, Math.max(face.width,face.height) * scale * .7);
  const mediaStyle: CSSProperties = {transformOrigin:"0 0", transform:`translate(${x}px, ${y}px) scale(${scale})`};
  const backgroundStyle: CSSProperties = {transformOrigin:"0 0", transform:`translate(${bgX}px, ${bgY}px) scale(${bgScale})`};
  const relativeForegroundStyle: CSSProperties = {transformOrigin:"0 0", transform:`translate(${relX}px, ${relY}px) scale(${relScale})`};
  return {
    box,
    head,
    radius,
    mediaStyle,
    backgroundStyle,
    relativeForegroundStyle,
    backgroundTransform: { x: bgX, y: bgY, scale: bgScale },
    foregroundTransform: { x, y, scale },
    progress,
    faceOnRight,
  };
}
export type ThinkingFocusLayout = ReturnType<typeof thinkingFocus>;

export function ThinkingFocusOverlay({frame, layout, wrapSpeaker = false}: {wrapSpeaker?:boolean;frame: RefObject<HTMLElement | null>; layout: ThinkingFocusLayout}) {
  const thought = useSceneThinking();
  const headerParts = thought
    ? [`••• ${thought.speaker} thinks`, thought.roleLabel, thought.itemLabels?.length ? { kind: "items" as const, items: thought.itemLabels } : null]
    : undefined;
  const fit = useBubbleTypography(frame, thought?.text ?? "", layout.box, "thought", layout.box.height < 180, undefined, headerParts);
  if (!thought) return null;
  const {head, radius} = layout;
  const fittedWidth = fit.typography?.width ?? layout.box.width;
  const box = {...layout.box,width:fittedWidth,height:fit.typography?.height ?? layout.box.height,
    left:layout.box.left + (layout.faceOnRight ? layout.box.width - fittedWidth : 0)};
  return <>
    <div aria-hidden="true" data-thinking-vignette className="pointer-events-none absolute inset-0 z-[175]"
      style={{opacity:thought.focus,background:`radial-gradient(circle at ${head.x}px ${head.y}px, transparent 0, transparent ${radius * .65}px, rgba(4,6,14,.55) ${radius * 1.1}px, rgba(4,6,14,.94) ${radius * 1.9}px)`}} />
    <div aria-hidden="true" className="pointer-events-none absolute z-[176] rounded-full"
      style={{left:head.x-radius,top:head.y-radius,width:radius*2,height:radius*2,opacity:thought.focus*.3,
        boxShadow:`0 0 ${radius*.4}px rgba(213,226,255,.28), inset 0 0 ${radius*.3}px rgba(213,226,255,.12)`}} />
    {thought.opacity > 0 && <ThoughtBubble wrapSpeaker={wrapSpeaker} box={box} head={{x:head.x + (layout.faceOnRight ? -1 : 1)*radius*.75,y:head.y}} typography={fit.typography} padding={fit.padding} headerStyle={fit.headerStyle} />}
  </>;
}
