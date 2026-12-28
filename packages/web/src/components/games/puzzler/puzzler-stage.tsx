"use client";
/* eslint-disable @next/next/no-img-element -- Frozen Puzzler artwork must render identically across viewer, Studio, and Remotion exports. */

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { SceneBlock, SceneMoment } from "@influence/engine/competitions/scene";
import type { PuzzlerCastMember } from "../../../lib/puzzler-api";
import type { ExportPicture, PuzzlerBoardMode } from "../../../lib/replay-export/cues";
import { DEFAULT_ROOM_BACKDROP, RoomBackdrop } from "../../../app/games/[slug]/components/stage-backdrop";
import { TimedSpeech } from "../../../app/games/[slug]/components/timed-speech";
import { sceneCameraProgress, type SceneFrame } from "../../../app/games/[slug]/components/visual-scene-layout";
import { HousePortrait } from "../../watch/house-conversation";
import { HouseSpeechFrame } from "../../watch/house-speech-frame";
import { StageCrossDissolve } from "../../watch/stage-cross-dissolve";
import { stageDissolveProgress } from "../../watch/stage-dissolve";
import { thinkingFocus, ThinkingFocusOverlay } from "../../watch/thinking-focus";
import { useBubbleTypography } from "../../watch/use-bubble-typography";
import { useSampledStage } from "../../watch/sampled-stage";
import { useSceneThinking } from "../../watch/watch-thinking";
import { PuzzlerBoardPanel, PuzzlerSceneBlockView } from "./puzzler-board-panel";
import {
  puzzlerSeatBadge,
  puzzlerSeatColor,
  puzzlerSeatName,
  puzzlerSeatSymbol,
} from "./puzzler-svg-board";
import { sceneConversationCaption, sceneTextPages } from "./scene-timing";

export type PuzzlerPicture = Extract<ExportPicture, { kind: "puzzler" }>;

const ROOM_WIDTH = 1600;
const ROOM_HEIGHT = 900;

export interface PuzzlerLiveUiOverride {
  /** Interactive mobile Board tab override (live viewer chrome only, never set during export). */
  mobileBoardOverride: boolean | null;
}

const PuzzlerLiveUiContext = createContext<PuzzlerLiveUiOverride | null>(null);

export function PuzzlerLiveUiProvider({
  mobileBoardOverride,
  children,
}: {
  mobileBoardOverride: boolean | null;
  children: React.ReactNode;
}) {
  const value = useMemo(() => ({ mobileBoardOverride }), [mobileBoardOverride]);
  return <PuzzlerLiveUiContext.Provider value={value}>{children}</PuzzlerLiveUiContext.Provider>;
}

export function isPuzzlerNarrowViewport(width: number, height: number): boolean {
  return width < 680 || height > width;
}

export function hasPuzzlerBoardContent(moment: SceneMoment): boolean {
  if (moment.movement) return false;
  const scene = moment.scene;
  switch (scene.kind) {
    case "play":
      return Boolean(scene.main || scene.context || scene.inventory || scene.text);
    case "conversation":
      return Boolean(scene.context || scene.inventory);
    case "rules":
      return Boolean(scene.rules.length > 0 || scene.context);
    case "results":
      return Boolean(scene.details);
  }
}

export function resolvePuzzlerBoardVisible({
  kind,
  hasBoard,
  isNarrow,
  boardMode,
  mobileBoardOverride = null,
}: {
  kind: SceneMoment["scene"]["kind"];
  hasBoard: boolean;
  isNarrow: boolean;
  boardMode: PuzzlerBoardMode;
  mobileBoardOverride?: boolean | null;
}): boolean {
  if (!hasBoard) return false;
  if (isNarrow && mobileBoardOverride !== null) return mobileBoardOverride;
  if (boardMode === "show") return true;
  if (boardMode === "hide") return false;
  // Auto policy:
  // - Wide 16:9: show docked board whenever content exists (prominent on play/rules, compact on conversation).
  // - Narrow / Portrait: auto-show on play/rules/results, auto-hide on conversation for full-body focus.
  if (!isNarrow) return true;
  return kind !== "conversation";
}

function puzzlerRoomIdentity(picture: PuzzlerPicture | null | undefined): string | null {
  if (!picture) return null;
  const { moment, backgroundUrl } = picture;
  if (moment.scene.kind !== "conversation" || !moment.speech) return null;
  return JSON.stringify([
    backgroundUrl ?? DEFAULT_ROOM_BACKDROP,
    moment.speech.channelKind,
    moment.speech.participants,
  ]);
}

export function shouldCrossDissolvePuzzler(
  previous: PuzzlerPicture | null | undefined,
  current: PuzzlerPicture | null | undefined,
): boolean {
  if (!previous || !current) return false;
  if (previous.moment.id === current.moment.id) return false;
  const prevRoom = puzzlerRoomIdentity(previous);
  const currRoom = puzzlerRoomIdentity(current);
  if (prevRoom && currRoom && prevRoom === currRoom) return false;
  return true;
}

interface PlacedCastMember {
  seat: PuzzlerCastMember;
  isBack: boolean;
  centerX: number;
  floorY: number;
  width: number;
  height: number;
  left: number;
  top: number;
  head: SceneFrame;
  color: string;
}

/** Staggered perspective floor rows on a true 16:9 (1600x900) room canvas. */
export function layoutPuzzlerRoomCast(
  seats: readonly PuzzlerCastMember[],
  allSeats: readonly PuzzlerCastMember[] = seats,
): PlacedCastMember[] {
  const count = seats.length;
  if (count === 0) return [];
  const twoRows = count >= 5;
  const backCount = twoRows ? Math.ceil(count / 2) : 0;
  const frontCount = twoRows ? count - backCount : count;

  const backCenters: number[] = [];
  const frontCenters: number[] = [];
  if (!twoRows) {
    const step = count === 1 ? 0 : count === 2 ? 480 : count === 3 ? 390 : 340;
    const span = count > 1 ? (count - 1) * step : 0;
    const start = (ROOM_WIDTH - span) / 2;
    for (let i = 0; i < count; i++) frontCenters.push(start + i * step);
  } else {
    const margin = count >= 11 ? 150 : count >= 9 ? 180 : 220;
    const usable = ROOM_WIDTH - margin * 2;
    if (backCount > frontCount) {
      const step = backCount > 1 ? usable / (backCount - 1) : 0;
      for (let i = 0; i < backCount; i++) backCenters.push(margin + i * step);
      for (let i = 0; i < frontCount; i++) frontCenters.push(margin + (i + 0.5) * step);
    } else {
      const step = usable / Math.max(1, backCount - 0.5);
      for (let i = 0; i < backCount; i++) backCenters.push(margin + i * step);
      for (let i = 0; i < frontCount; i++) frontCenters.push(margin + (i + 0.5) * step);
    }
  }

  const frontBodyHeight = count <= 4 ? 495 : count <= 8 ? 475 : 455;
  const backBodyHeight = count <= 8 ? 425 : 405;
  const frontFloor = 872;
  const backFloor = 796;
  const defaultAspectRatio = 2 / 3; // Standard House 1024x1536 full-body transparent cutout aspect

  return seats.map((seat, index) => {
    const isBack = twoRows && index < backCount;
    const rowIndex = isBack ? index : index - backCount;
    const centerX = isBack ? backCenters[rowIndex]! : frontCenters[rowIndex]!;
    const boxHeight = isBack ? backBodyHeight : frontBodyHeight;
    const imageAspect =
      seat.headPosition && seat.headPosition.sourceWidth > 0 && seat.headPosition.sourceHeight > 0
        ? seat.headPosition.sourceWidth / seat.headPosition.sourceHeight
        : defaultAspectRatio;
    const boxWidth = Math.min(count >= 10 ? 320 : 380, boxHeight * imageAspect);
    const floorY = isBack ? backFloor : frontFloor;
    const left = centerX - boxWidth / 2;
    const top = floorY - boxHeight;
    // Match `object-fit: contain; object-position: 50% 100%` so head rect aligns exactly with the rendered face.
    const drawScale = Math.min(boxWidth / imageAspect, boxHeight);
    const drawHeight = drawScale;
    const drawWidth = drawScale * imageAspect;
    const drawLeft = left + (boxWidth - drawWidth) / 2;
    const drawTop = top + (boxHeight - drawHeight);
    const rect = seat.headPosition?.rect ?? { x: 0.36, y: 0.04, width: 0.28, height: 0.17 };
    const head: SceneFrame = {
      left: drawLeft + rect.x * drawWidth,
      top: drawTop + rect.y * drawHeight,
      width: rect.width * drawWidth,
      height: rect.height * drawHeight,
    };
    return {
      seat,
      isBack,
      centerX,
      floorY,
      width: boxWidth,
      height: boxHeight,
      left,
      top,
      head,
      color: puzzlerSeatColor(allSeats, seat.id),
    };
  });
}

function filterInventoryForParticipants(
  inventory: Extract<SceneBlock, { kind: "inventory" }> | undefined,
  participants?: readonly string[],
): Extract<SceneBlock, { kind: "inventory" }> | undefined {
  if (!inventory) return undefined;
  if (!participants) return inventory;
  const filtered = inventory.owners.filter((owner) => participants.includes(owner.playerId));
  return filtered.length > 0 ? { ...inventory, owners: filtered } : undefined;
}

function CharacterCutout({
  member,
  active,
  dimmed,
  label,
}: {
  member: PlacedCastMember;
  active: boolean;
  dimmed: boolean;
  label?: string;
}) {
  const [failedBody, setFailedBody] = useState<string | null>(null);
  const fullBodyUrl =
    member.seat.fullBodyReferenceUrl && member.seat.fullBodyReferenceUrl !== failedBody
      ? member.seat.fullBodyReferenceUrl
      : null;

  return (
    <div
      data-room-player={member.seat.id}
      data-active-speaker={active ? "true" : undefined}
      style={{
        position: "absolute",
        left: member.left,
        top: member.top,
        width: member.width,
        height: member.height,
        zIndex: active ? 40 : member.isBack ? 10 : 25,
        transform: active ? "scale(1.04)" : undefined,
        transformOrigin: "50% 100%",
        filter: active
          ? "drop-shadow(0 12px 24px rgba(0,0,0,0.65)) brightness(1.06)"
          : dimmed
            ? "brightness(0.76) saturate(0.9)"
            : "drop-shadow(0 8px 18px rgba(0,0,0,0.5))",
        transition: "none",
      }}
    >
      {fullBodyUrl ? (
        <img
          src={fullBodyUrl}
          alt={member.seat.name}
          draggable={false}
          onError={() => setFailedBody(fullBodyUrl)}
          style={{
            width: "100%",
            height: "100%",
            objectFit: "contain",
            objectPosition: "50% 100%",
            display: "block",
          }}
        />
      ) : (
        <div
          data-portrait-fallback="true"
          className="flex h-full w-full flex-col items-center justify-end pb-6"
        >
          <div
            className="relative overflow-hidden rounded-full bg-[#1d1c27] shadow-2xl"
            style={{
              width: Math.min(member.width * 0.72, 190),
              height: Math.min(member.width * 0.72, 190),
              border: `4px solid ${active ? "#f2d28f" : member.color}`,
            }}
          >
            {member.seat.avatarUrl || member.seat.portraitCrop ? (
              <HousePortrait source={member.seat} />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-5xl font-bold text-white">
                {puzzlerSeatSymbol([member.seat], member.seat.id)}
              </div>
            )}
          </div>
          <span
            className="mt-2 rounded-full bg-black/75 px-3 py-1 text-base font-semibold text-white"
            style={{ border: `2px solid ${member.color}` }}
          >
            {member.seat.name}
          </span>
        </div>
      )}
      {label && (
        <div
          data-scene-player-label="true"
          style={{
            position: "absolute",
            left: "50%",
            bottom: 8,
            transform: "translateX(-50%)",
            whiteSpace: "nowrap",
            padding: "2px 10px",
            borderRadius: 999,
            fontSize: 18,
            fontWeight: 650,
            color: member.color,
            background: "rgba(11,11,19,0.88)",
            border: `2px solid ${member.color}`,
          }}
        >
          {label}
        </div>
      )}
    </div>
  );
}

interface ComposedRoomCanvasProps {
  backgroundUrl: string;
  seats: readonly PuzzlerCastMember[];
  allSeats: readonly PuzzlerCastMember[];
  activeActorId: string | null;
  previousActorId: string | null;
  playerLabels?: readonly { playerId: string; label: string }[];
  roomLabel?: string;
  speech?: {
    speakerId: string;
    speakerName: string;
    caption: string;
    text: string;
    elapsedMs: number;
    opacity: number;
    borderColor: string;
  } | null;
  elapsedMs: number;
  /** Monotonic local cue clock (never freezes during thinking so room pan never snaps back when thinking ends). */
  cueElapsedMs?: number;
  /** True when a pre-speech / pre-action thought follows the 200 ms establish beat. */
  hasPreThought?: boolean;
  reducedMotion: boolean;
  outgoingDissolve?: boolean;
  viewport: { width: number; height: number };
}

function ComposedRoomCanvas({
  backgroundUrl,
  seats,
  allSeats,
  activeActorId,
  previousActorId,
  playerLabels,
  roomLabel,
  speech,
  elapsedMs,
  cueElapsedMs,
  hasPreThought = false,
  reducedMotion,
  outgoingDissolve = false,
  viewport,
}: ComposedRoomCanvasProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState<{ width: number; height: number }>({
    width: viewport.width,
    height: viewport.height,
  });

  useLayoutEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        setMeasured((prev) =>
          prev.width === el.clientWidth && prev.height === el.clientHeight
            ? prev
            : { width: el.clientWidth, height: el.clientHeight },
        );
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const width = measured.width > 0 ? measured.width : viewport.width;
  const height = measured.height > 0 ? measured.height : viewport.height;
  const thought = useSceneThinking();

  const placed = useMemo(() => layoutPuzzlerRoomCast(seats, allSeats), [seats, allSeats]);
  const activeMember = placed.find((m) => m.seat.id === activeActorId) ?? placed[0] ?? null;
  const previousMember =
    previousActorId && previousActorId !== activeActorId
      ? placed.find((m) => m.seat.id === previousActorId) ?? null
      : null;

  // Cover-fit true 16:9 (1600x900) room onto the available viewport and pan horizontally
  // on narrow/portrait viewports to keep the active speaker centered without shrinking cast.
  const scale = Math.max(width / ROOM_WIDTH, height / ROOM_HEIGHT);
  const roomDisplayWidth = ROOM_WIDTH * scale;
  const roomDisplayHeight = ROOM_HEIGHT * scale;
  const extraX = Math.max(0, roomDisplayWidth - width);
  const extraY = Math.max(0, roomDisplayHeight - height);

  const panForMember = (member: PlacedCastMember | null): number => {
    if (!member || extraX <= 0) return 0.5;
    const desiredLeft = member.centerX * scale - width / 2;
    return Math.max(0, Math.min(1, desiredLeft / extraX));
  };

  const targetPan = panForMember(activeMember);
  const startPan = previousMember ? panForMember(previousMember) : targetPan;
  // Drive room pan strictly from the monotonic cue clock; on cues with a pre-speech thought,
  // settle the pan within the 200 ms establish beat so thinking zoom starts from a stationary
  // target with zero competing pan or mid-zoom side flip.
  const cameraElapsedMs = cueElapsedMs ?? elapsedMs;
  const panDurationMs = hasPreThought ? 200 : 450;
  const cameraProgress = reducedMotion ? 1 : sceneCameraProgress(cameraElapsedMs, panDurationMs);
  const panRatio = startPan + (targetPan - startPan) * cameraProgress;
  const offsetX = -panRatio * extraX;
  const offsetY = -extraY; // Pin floor bottom edge cleanly

  const activeHeadScreen: SceneFrame = activeMember
    ? {
        left: offsetX + activeMember.head.left * scale,
        top: offsetY + activeMember.head.top * scale,
        width: Math.max(24, activeMember.head.width * scale),
        height: Math.max(24, activeMember.head.height * scale),
      }
    : {
        left: width * 0.4,
        top: height * 0.22,
        width: width * 0.2,
        height: height * 0.2,
      };

  // Lock faceSide from the settled (targetPan) head position so faceOnRight can never flip mid-zoom.
  const settledOffsetX = -targetPan * extraX;
  const settledHeadCenterX = activeMember
    ? settledOffsetX + (activeMember.head.left + activeMember.head.width / 2) * scale
    : width / 2;
  const faceSide: "left" | "right" = settledHeadCenterX > width / 2 ? "right" : "left";

  const hasPortraitFallback = Boolean(activeMember && !activeMember.seat.fullBodyReferenceUrl);
  const focus = thinkingFocus(
    width,
    height,
    activeHeadScreen,
    thought?.focus ?? 0,
    hasPortraitFallback,
    reducedMotion,
    faceSide,
    height < 360,
    true,
  );

  // Head-anchored speech bubble placement: strictly bounded above the speaker's (and room's) heads
  // so bubbles never drop down over faces; falls back beside the head on very short wide viewports.
  const margin = 14;
  const bubbleTopFloor = roomLabel ? 30 : 14;
  const headCenterX = activeHeadScreen.left + activeHeadScreen.width / 2;
  const headTop = activeHeadScreen.top;
  const headRight = activeHeadScreen.left + activeHeadScreen.width;
  const headLeft = activeHeadScreen.left;
  const highestVisibleHeadTop = placed.length > 0
    ? Math.min(...placed.map((m) => offsetY + m.head.top * scale))
    : headTop;
  const clearAboveAllHeads = highestVisibleHeadTop - 12 - bubbleTopFloor;
  const safeBottom = clearAboveAllHeads >= 112
    ? Math.min(headTop - 16, highestVisibleHeadTop - 12)
    : headTop - 16;
  const spaceAbove = Math.max(0, safeBottom - bubbleTopFloor);
  const placeBeside = spaceAbove < 104 && width >= 460;
  const placeOnRight = headCenterX < width / 2;

  let bubbleBox: SceneFrame;
  let tailSide: "bottom" | "left" | "right";
  if (placeBeside) {
    const sideWidth = Math.max(
      180,
      Math.min(
        520,
        placeOnRight ? width - headRight - 28 : headLeft - 28,
      ),
    );
    const sideHeight = Math.max(96, Math.min(height - 64, 240));
    const sideLeft = placeOnRight
      ? Math.min(width - sideWidth - margin, headRight + 16)
      : Math.max(margin, headLeft - sideWidth - 16);
    const sideTop = Math.max(
      34,
      Math.min(height - sideHeight - margin, headTop - 16),
    );
    bubbleBox = { left: sideLeft, top: sideTop, width: sideWidth, height: sideHeight };
    tailSide = placeOnRight ? "left" : "right";
  } else {
    const maxBubbleWidth = Math.max(200, Math.min(720, width - margin * 2));
    const maxBubbleHeight = Math.max(64, Math.min(230, spaceAbove));
    const centeredLeft = Math.max(
      margin,
      Math.min(width - maxBubbleWidth - margin, headCenterX - maxBubbleWidth / 2),
    );
    const top = Math.max(bubbleTopFloor, safeBottom - maxBubbleHeight);
    bubbleBox = { left: centeredLeft, top, width: maxBubbleWidth, height: maxBubbleHeight };
    tailSide = "bottom";
  }

  const speechSeatBadge = speech ? puzzlerSeatBadge(allSeats, speech.speakerId) : "";
  const headerParts = speech
    ? [speechSeatBadge || null, speech.speakerName, speech.caption || null]
    : undefined;
  const speechFit = useBubbleTypography(
    frameRef,
    speech?.text ?? "",
    bubbleBox,
    "speech",
    height < 340 || width < 420 || bubbleBox.height < 130,
    undefined,
    headerParts,
  );
  const fittedWidth = speechFit.typography?.width ?? bubbleBox.width;
  const fittedHeight = Math.min(bubbleBox.height, speechFit.typography?.height ?? bubbleBox.height);

  const finalBubble: SceneFrame = placeBeside
    ? {
        ...bubbleBox,
        width: fittedWidth,
        height: fittedHeight,
        left: placeOnRight
          ? bubbleBox.left
          : bubbleBox.left + bubbleBox.width - fittedWidth,
      }
    : {
        ...bubbleBox,
        width: fittedWidth,
        height: fittedHeight,
        left: Math.max(
          margin,
          Math.min(width - fittedWidth - margin, headCenterX - fittedWidth / 2),
        ),
        top: Math.max(bubbleTopFloor, safeBottom - fittedHeight),
      };

  const tailStyle: CSSProperties =
    tailSide === "bottom"
      ? {
          left: Math.max(
            18,
            Math.min(finalBubble.width - 34, headCenterX - finalBubble.left - 8),
          ),
        }
      : {
          top: Math.max(
            18,
            Math.min(finalBubble.height - 34, headTop + activeHeadScreen.height * 0.4 - finalBubble.top - 8),
          ),
        };

  const showSpeech = Boolean(speech && !thought && !outgoingDissolve && speech.opacity > 0);
  const activeSeatColor = activeActorId ? puzzlerSeatColor(allSeats, activeActorId) : "#efdaa7";

  return (
    <div
      ref={frameRef}
      data-composed-room="true"
      className="relative h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden bg-[#090911]"
    >
      {/* Distant room background layer: strictly edge-pinned under ThinkingFocus */}
      <div
        data-thinking-camera="true"
        data-scene-background="true"
        className="absolute inset-0"
        style={focus.backgroundStyle}
      >
        <RoomBackdrop
          source={backgroundUrl}
          resilient
          panRatio={panRatio}
          panOverscan={1}
          viewport={{ width, height }}
        />

        {/* Foreground full-body character layer with layered 3D parallax */}
        <div
          data-thinking-foreground="true"
          className="absolute inset-0"
          style={focus.relativeForegroundStyle}
        >
          <div
            style={{
              position: "absolute",
              left: offsetX,
              top: offsetY,
              width: ROOM_WIDTH,
              height: ROOM_HEIGHT,
              transformOrigin: "0 0",
              transform: `scale(${scale})`,
            }}
          >
            {placed.map((member) => {
              const badge = playerLabels?.find((entry) => entry.playerId === member.seat.id)?.label;
              const isActive = member.seat.id === activeActorId;
              return (
                <CharacterCutout
                  key={member.seat.id}
                  member={member}
                  active={isActive}
                  dimmed={Boolean(activeActorId && !isActive && seats.length > 1)}
                  label={badge}
                />
              );
            })}
          </div>
        </div>
      </div>

      {roomLabel && (
        <div
          data-room-context-label="true"
          style={{ opacity: thought ? Math.max(0, 1 - thought.focus * 2) : 1 }}
          className="pointer-events-none absolute inset-x-3 top-2 z-20 truncate text-center text-xs font-medium tracking-wide text-[#e6ce9a] drop-shadow"
        >
          {roomLabel}
        </div>
      )}

      {showSpeech && speech && (
        <HouseSpeechFrame
          borderColor={speech.borderColor || activeSeatColor}
          background="rgba(8, 9, 16, 0.92)"
          tail={{ side: tailSide, style: tailStyle }}
          style={{
            left: finalBubble.left,
            top: finalBubble.top,
            width: finalBubble.width,
            height: finalBubble.height,
            padding: speechFit.padding,
            opacity: speech.opacity,
          }}
        >
          <div
            style={speechFit.headerStyle}
            className="flex shrink-0 flex-wrap items-center gap-x-2 font-semibold text-white/90"
          >
            {speechSeatBadge && (
              <span
                data-speech-seat-badge="true"
                className="inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 font-mono text-[0.78em] font-bold leading-none tabular-nums"
                style={{
                  color: speech.borderColor || activeSeatColor,
                  border: `1px solid ${speech.borderColor || activeSeatColor}`,
                  background: "rgba(255,255,255,0.06)",
                }}
              >
                {speechSeatBadge}
              </span>
            )}
            <span style={{ color: speech.borderColor || activeSeatColor }}>
              {speech.speakerName}
            </span>
            {speech.caption && (
              <span
                data-conversation-caption="true"
                className="text-xs font-normal text-white/65"
              >
                {speech.caption}
              </span>
            )}
          </div>
          <TimedSpeech
            advancePart="speech"
            text={speech.text}
            elapsedMs={speech.elapsedMs}
            typography={speechFit.typography}
            className="text-base leading-relaxed text-[#f7f4ee]"
          />
        </HouseSpeechFrame>
      )}

      <ThinkingFocusOverlay frame={frameRef} layout={focus} wrapSpeaker />
    </div>
  );
}

function PuzzlerResultsStage({
  picture,
  elapsedMs,
  durationMs,
  viewport,
  showDetailsBoard,
}: {
  picture: PuzzlerPicture;
  elapsedMs: number;
  durationMs: number;
  viewport: { width: number; height: number };
  showDetailsBoard: boolean;
}) {
  const { moment, seats, backgroundUrl } = picture;
  const result = moment.result;
  const orderedIds = result?.orderedPlayerIds ?? seats.map((s) => s.id);
  const selectedIds = new Set(
    result?.outcome.kind === "selection" ? result.outcome.playerIds : orderedIds.slice(0, 1),
  );
  const orderedSeats = orderedIds
    .map((id) => seats.find((seat) => seat.id === id))
    .filter((seat): seat is PuzzlerCastMember => Boolean(seat));
  const heroSeat = orderedSeats[0] ?? seats[0] ?? null;
  const remaining = orderedSeats.slice(1);
  const isNarrow = isPuzzlerNarrowViewport(viewport.width, viewport.height);
  const perPage = isNarrow ? 3 : 6;
  const pageCount = Math.max(1, Math.ceil(remaining.length / perPage));
  const progress = durationMs > 0 ? Math.max(0, Math.min(0.999999, elapsedMs / durationMs)) : 0;
  const page = Math.min(pageCount - 1, Math.floor(progress * pageCount));
  const visibleRemaining = remaining.slice(page * perPage, (page + 1) * perPage);
  const [failedHeroBody, setFailedHeroBody] = useState<string | null>(null);
  const heroBody =
    heroSeat?.fullBodyReferenceUrl && heroSeat.fullBodyReferenceUrl !== failedHeroBody
      ? heroSeat.fullBodyReferenceUrl
      : null;

  const detailsBlock = moment.scene.kind === "results" ? moment.scene.details : undefined;

  return (
    <section
      aria-label="Final standings"
      data-winner-scene="true"
      data-puzzler-results="true"
      className="relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-[#090911]"
    >
      <div data-scene-background="true" className="absolute inset-0">
        <RoomBackdrop source={backgroundUrl ?? DEFAULT_ROOM_BACKDROP} resilient />
      </div>
      <div className="relative z-10 flex h-full min-h-0 w-full flex-col gap-3 overflow-hidden p-4 sm:p-6">
        <header className="shrink-0">
          <p className="text-xs font-semibold uppercase tracking-[0.22em] text-[#f1ca83]">
            {result?.outcome.kind === "selection" ? "Selected" : "Final Standings"}
          </p>
          <h2
            data-scene-title="true"
            className="mt-1 break-words text-xl font-semibold text-white sm:text-3xl [overflow-wrap:anywhere]"
          >
            {heroSeat
              ? result?.outcome.kind === "selection" && selectedIds.size > 1
                ? orderedSeats
                    .filter((s) => selectedIds.has(s.id))
                    .map((s) => s.name)
                    .join(" & ")
                : `${heroSeat.name} leads ${moment.scene.title}`
              : moment.scene.title}
          </h2>
        </header>

        <div
          className={`flex min-h-0 flex-1 gap-4 overflow-hidden ${isNarrow ? "flex-col" : "flex-row items-end"}`}
        >
          {heroSeat && (
            <div
              data-winner-hero="true"
              className={`relative flex min-h-0 shrink-0 items-end justify-center overflow-hidden ${isNarrow ? "h-[40%] w-full" : "h-full w-[34%]"}`}
            >
              {heroBody ? (
                <img
                  src={heroBody}
                  alt={heroSeat.name}
                  draggable={false}
                  onError={() => setFailedHeroBody(heroBody)}
                  className="h-full max-h-full w-auto max-w-full object-contain object-bottom drop-shadow-[0_14px_28px_rgba(0,0,0,0.7)]"
                />
              ) : (
                <div
                  className="relative size-36 overflow-hidden rounded-full border-4 bg-[#1c1b26] shadow-2xl"
                  style={{ borderColor: puzzlerSeatColor(seats, heroSeat.id) }}
                >
                  <HousePortrait source={heroSeat} />
                </div>
              )}
              <span
                className="absolute bottom-2 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/85 px-3 py-1 text-xs font-semibold text-[#f1ca83]"
                style={{ border: "2px solid #f1ca83" }}
              >
                #1 · {puzzlerSeatName(seats, heroSeat.id, moment.scene.playerLabels)}
              </span>
            </div>
          )}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col justify-end gap-3 overflow-hidden">
            {showDetailsBoard && detailsBlock && (
              <div className="min-h-0 flex-1 overflow-hidden">
                <PuzzlerBoardPanel
                  title="Match Summary"
                  primaryBlock={detailsBlock}
                  seats={seats}
                  playerLabels={moment.scene.playerLabels}
                  compact={isNarrow}
                  progress={progress}
                />
              </div>
            )}

            {visibleRemaining.length > 0 && (
              <div data-winner-standings="true" className="shrink-0 overflow-hidden">
                <div className="mb-1.5 flex items-center justify-between text-xs font-medium uppercase tracking-wider text-white/65">
                  <span>Placements</span>
                  {pageCount > 1 && (
                    <span className="tabular-nums">
                      {page + 1} / {pageCount}
                    </span>
                  )}
                </div>
                <ol
                  data-scene-ranking="true"
                  className="flex flex-wrap items-end gap-2.5 overflow-hidden"
                >
                  {visibleRemaining.map((seat) => {
                    const rank = orderedIds.indexOf(seat.id) + 1;
                    const color = puzzlerSeatColor(seats, seat.id);
                    const isSelected = selectedIds.has(seat.id);
                    const tileSize = rank <= 3 ? 64 : 52;
                    return (
                      <li
                        key={seat.id}
                        value={rank}
                        data-winner-player={seat.id}
                        data-placement={rank}
                        className="flex w-24 shrink-0 flex-col items-center gap-1 rounded-xl border border-white/15 bg-black/65 p-2 text-center"
                      >
                        <div
                          className="relative"
                          style={{
                            width: tileSize,
                            height: tileSize,
                          }}
                        >
                          <div
                            className="h-full w-full overflow-hidden rounded-full bg-[#242331]"
                            style={{
                              border: `2px solid ${isSelected ? "#f1ca83" : color}`,
                            }}
                          >
                            {seat.avatarUrl || seat.fullBodyReferenceUrl || seat.portraitCrop ? (
                              <HousePortrait source={seat} />
                            ) : (
                              <span className="flex h-full w-full items-center justify-center text-lg font-bold text-white">
                                {puzzlerSeatSymbol(seats, seat.id)}
                              </span>
                            )}
                          </div>
                          <span className="absolute -bottom-1 -right-1 rounded-full border border-[#f1ca83]/50 bg-black/90 px-1.5 py-0.5 text-[10px] font-bold leading-none tabular-nums text-[#f1ca83]">
                            #{rank}
                          </span>
                        </div>
                        <p className="w-full break-words text-xs font-medium leading-tight text-white [overflow-wrap:anywhere]">
                          {seat.name}
                        </p>
                        {isSelected && (
                          <span className="rounded bg-[#f1ca83]/20 px-1.5 py-0.5 text-[10px] font-semibold text-[#f1ca83]">
                            Selected
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ol>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export interface PaginatedPuzzlerRule {
  index: number;
  text: string;
}

/**
 * Deterministically pack numbered rules onto bounded pages based on viewport size.
 * Preserves explicit line breaks inside each rule, uses 2 columns on wide screens
 * to eliminate wasted space, and never relies on scrollbars.
 */
export function paginatePuzzlerRules(
  rules: readonly string[],
  viewport: { width: number; height: number },
  hasContext = false,
): { columns: 1 | 2; pages: PaginatedPuzzlerRule[][] } {
  const cleaned = rules
    .map((rule, idx) => ({ index: idx + 1, text: rule.replace(/\r\n?/g, "\n").trim() }))
    .filter((entry) => entry.text.length > 0);
  if (cleaned.length === 0) return { columns: 1, pages: [] };

  const isNarrow = isPuzzlerNarrowViewport(viewport.width, viewport.height);
  const columns: 1 | 2 = !isNarrow && viewport.width >= 880 && viewport.height >= 440 && cleaned.length >= 4 ? 2 : 1;
  const panelWidth = Math.min(1152, Math.max(240, viewport.width - (isNarrow ? 24 : 56)));
  const panelHeight = Math.max(180, viewport.height * (isNarrow ? 0.9 : 0.9) - (hasContext ? 180 : 108));
  const colWidth = columns === 2 ? (panelWidth - 68) / 2 : panelWidth - 48;
  const lineHeightPx = isNarrow ? 18 : 20;
  const charsPerLine = Math.max(24, Math.floor((colWidth - 46) / (isNarrow ? 6.8 : 7.3)));
  const maxLinesPerCol = Math.max(6, Math.floor(panelHeight / lineHeightPx));
  const pageLineBudget = maxLinesPerCol * columns;

  const estimateLines = (text: string): number => {
    const segments = text.split("\n");
    let lines = 0;
    for (const seg of segments) {
      lines += Math.max(1, Math.ceil(seg.length / charsPerLine));
    }
    return lines + 1.35; // Account for card padding & vertical gap
  };

  // Split any single giant rule that exceeds an entire column budget into readable chunks.
  const entries: PaginatedPuzzlerRule[] = [];
  const maxSingleRuleChars = Math.max(180, Math.floor((maxLinesPerCol - 1.5) * charsPerLine));
  for (const item of cleaned) {
    if (estimateLines(item.text) <= maxLinesPerCol || item.text.length <= maxSingleRuleChars) {
      entries.push(item);
      continue;
    }
    const words = item.text.split(/\s+/u);
    let buf = "";
    for (const word of words) {
      if (!buf) buf = word;
      else if (buf.length + 1 + word.length <= maxSingleRuleChars) buf = `${buf} ${word}`;
      else {
        entries.push({ index: item.index, text: buf });
        buf = word;
      }
    }
    if (buf) entries.push({ index: item.index, text: buf });
  }

  const pages: PaginatedPuzzlerRule[][] = [];
  let current: PaginatedPuzzlerRule[] = [];
  let usedLines = 0;
  for (const entry of entries) {
    const cost = estimateLines(entry.text);
    // In 2-column mode balance against total line budget (with slight slack so columns stay within maxLinesPerCol).
    const effectiveBudget = columns === 2 ? pageLineBudget * 0.9 : pageLineBudget;
    if (current.length > 0 && usedLines + cost > effectiveBudget) {
      pages.push(current);
      current = [entry];
      usedLines = cost;
    } else {
      current.push(entry);
      usedLines += cost;
    }
  }
  if (current.length > 0) pages.push(current);
  return { columns, pages };
}

function PuzzlerRulesStage({
  picture,
  elapsedMs,
  durationMs,
  reducedMotion,
  viewport,
  boardVisible,
}: {
  picture: PuzzlerPicture;
  elapsedMs: number;
  durationMs: number;
  reducedMotion: boolean;
  viewport: { width: number; height: number };
  boardVisible: boolean;
}) {
  const { moment, seats, backgroundUrl = DEFAULT_ROOM_BACKDROP } = picture;
  const scene = moment.scene;
  if (scene.kind !== "rules") return null;
  const isNarrow = isPuzzlerNarrowViewport(viewport.width, viewport.height);
  const progress = durationMs > 0 ? Math.max(0, Math.min(0.999999, elapsedMs / durationMs)) : 0;
  const rawRules = scene.rules.length > 0 ? scene.rules : [scene.title];
  const { columns, pages } = paginatePuzzlerRules(rawRules, viewport, Boolean(scene.context));
  const pageCount = Math.max(1, pages.length);
  const pageIndex = Math.min(pageCount - 1, Math.floor(progress * pageCount));
  const visibleRules = pages[pageIndex] ?? [];

  return (
    <div
      data-puzzler-rules="true"
      className="relative flex h-full min-h-0 w-full overflow-hidden bg-[#090911]"
    >
      <div className="absolute inset-0 opacity-60">
        <ComposedRoomCanvas
          backgroundUrl={backgroundUrl}
          seats={seats}
          allSeats={seats}
          activeActorId={null}
          previousActorId={null}
          playerLabels={scene.playerLabels}
          elapsedMs={elapsedMs}
          reducedMotion={reducedMotion}
          outgoingDissolve
          viewport={viewport}
        />
      </div>
      {boardVisible && (
        <div className="relative z-20 flex h-full min-h-0 w-full items-center justify-center p-3 sm:p-5">
          <section
            data-puzzler-board-panel="true"
            data-puzzler-rules-card="true"
            aria-label={`${scene.title} rules`}
            className={`flex h-full max-h-[92%] w-full max-w-6xl min-h-0 flex-col gap-2.5 overflow-hidden rounded-2xl border-2 border-white/25 bg-[#0c0d16]/92 shadow-2xl backdrop-blur-sm ${isNarrow ? "p-3" : "p-5"}`}
          >
            <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2">
              <h3
                data-scene-title="true"
                className={`min-w-0 break-words font-semibold text-[#f7f4ee] [overflow-wrap:anywhere] ${isNarrow ? "text-sm" : "text-base"}`}
              >
                {scene.title}
              </h3>
              <div className="flex shrink-0 items-center gap-2">
                {pageCount > 1 && (
                  <span
                    data-rules-page-indicator="true"
                    className="rounded-full border border-white/15 bg-white/[0.06] px-2 py-0.5 text-[11px] font-medium tabular-nums text-white/75"
                  >
                    {pageIndex + 1} / {pageCount}
                  </span>
                )}
                <span
                  data-scene-action="true"
                  className="shrink-0 rounded-full border border-[#efdaa7] px-2.5 py-0.5 text-[11px] font-semibold leading-tight text-[#efdaa7]"
                >
                  Rules
                </span>
              </div>
            </header>

            <ol
              data-puzzler-rules-list="true"
              className={`grid min-h-0 flex-1 content-start gap-2.5 overflow-hidden ${columns === 2 ? "grid-cols-2 gap-x-4" : "grid-cols-1"}`}
            >
              {visibleRules.map((entry, idx) => (
                <li
                  key={`${entry.index}-${idx}`}
                  value={entry.index}
                  className="flex min-w-0 items-start gap-2.5 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2"
                >
                  <span className="mt-0.5 shrink-0 rounded-md border border-[#efdaa7]/35 bg-[#efdaa7]/10 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-[#efdaa7]">
                    {entry.index}
                  </span>
                  <p
                    className={`min-w-0 whitespace-pre-wrap break-words text-[#f5f1e8] [overflow-wrap:anywhere] ${isNarrow ? "text-xs leading-[1.45]" : "text-[13px] leading-[1.48]"}`}
                  >
                    {entry.text}
                  </p>
                </li>
              ))}
            </ol>

            {scene.context && (
              <div
                data-scene-context="true"
                className="shrink-0 overflow-hidden rounded-lg border border-white/10 bg-black/35 px-3 py-2"
              >
                <PuzzlerSceneBlockView
                  block={scene.context}
                  seats={seats}
                  playerLabels={scene.playerLabels}
                  compact
                  progress={progress}
                />
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

function PuzzlerMomentView({
  picture,
  previousSpeakerId,
  elapsedMs,
  cueElapsedMs,
  durationMs,
  reducedMotion,
  outgoingDissolve = false,
  viewport,
  mobileBoardOverride,
}: {
  picture: PuzzlerPicture;
  previousSpeakerId: string | null;
  elapsedMs: number;
  cueElapsedMs?: number;
  durationMs: number;
  reducedMotion: boolean;
  outgoingDissolve?: boolean;
  viewport: { width: number; height: number };
  mobileBoardOverride: boolean | null;
}) {
  const thought = useSceneThinking();
  const { moment, seats, backgroundUrl = DEFAULT_ROOM_BACKDROP, boardMode, thoughtOnly } = picture;
  const { scene, speech } = moment;
  const isNarrow = isPuzzlerNarrowViewport(viewport.width, viewport.height);
  const hasBoard = hasPuzzlerBoardContent(moment);
  const boardVisible = resolvePuzzlerBoardVisible({
    kind: scene.kind,
    hasBoard,
    isNarrow,
    boardMode,
    mobileBoardOverride,
  });
  const progress = durationMs > 0 ? Math.max(0, Math.min(0.9999, elapsedMs / durationMs)) : 0;

  if (scene.kind === "results") {
    return (
      <PuzzlerResultsStage
        picture={picture}
        elapsedMs={elapsedMs}
        durationMs={durationMs}
        viewport={viewport}
        showDetailsBoard={boardVisible}
      />
    );
  }

  if (scene.kind === "rules") {
    return (
      <PuzzlerRulesStage
        picture={picture}
        elapsedMs={elapsedMs}
        durationMs={durationMs}
        reducedMotion={reducedMotion}
        viewport={viewport}
        boardVisible={boardVisible}
      />
    );
  }

  if (scene.kind === "conversation" && speech) {
    const participantSeats = speech.participants
      .map((id) => seats.find((seat) => seat.id === id))
      .filter((seat): seat is PuzzlerCastMember => Boolean(seat));
    const roomSeats = participantSeats.length > 0 ? participantSeats : seats;
    const speakerName = puzzlerSeatName(seats, speech.speakerId, scene.playerLabels);
    const caption = sceneConversationCaption(
      moment,
      {
        gameId: picture.gameId,
        versionDigest: "",
        rendererDigest: "",
        sourceDigest: "",
        audience: { kind: "combined" },
        status: "completed",
        seats: [...seats],
        moments: [moment],
      },
    );
    const inventory = filterInventoryForParticipants(scene.inventory, speech.participants);
    const primaryBoardBlock = scene.context ?? inventory;
    const secondaryInventory = scene.context ? inventory : undefined;
    const hideBoardForThought = Boolean(thoughtOnly);
    const showDockedBoard = boardVisible && !hideBoardForThought && Boolean(primaryBoardBlock);
    const boardDimOpacity = thought ? Math.max(0.35, 1 - thought.focus * 0.65) : 1;

    const speechShowAt = 200;
    const speechFade = 200;
    const speechOpacity = thoughtOnly
      ? 0
      : reducedMotion
        ? elapsedMs >= speechShowAt
          ? 1
          : 0
        : Math.max(0, Math.min(1, (elapsedMs - speechShowAt) / speechFade));
    const roomViewport =
      showDockedBoard && !isNarrow
        ? { width: Math.round(viewport.width * 0.68), height: viewport.height }
        : viewport;

    return (
      <div
        data-puzzler-conversation="true"
        className={`relative flex h-full min-h-0 w-full overflow-hidden bg-[#090911] ${isNarrow ? "flex-col" : "flex-row"}`}
      >
        <div
          className={`relative min-h-0 min-w-0 overflow-hidden ${showDockedBoard ? (isNarrow ? "h-[54%] w-full shrink-0" : "h-full flex-1") : "h-full w-full flex-1"}`}
        >
          <ComposedRoomCanvas
            backgroundUrl={backgroundUrl}
            seats={roomSeats}
            allSeats={seats}
            activeActorId={speech.speakerId}
            previousActorId={previousSpeakerId ?? speech.previousSpeakerId}
            playerLabels={scene.playerLabels}
            roomLabel={`${scene.title} · ${caption}`}
            speech={
              thoughtOnly
                ? null
                : {
                    speakerId: speech.speakerId,
                    speakerName,
                    caption,
                    text: speech.text,
                    elapsedMs: Math.max(0, elapsedMs - speechShowAt),
                    opacity: speechOpacity,
                    borderColor: puzzlerSeatColor(seats, speech.speakerId),
                  }
            }
            elapsedMs={elapsedMs}
            cueElapsedMs={cueElapsedMs}
            hasPreThought={Boolean(moment.thinking && !thoughtOnly)}
            reducedMotion={reducedMotion}
            outgoingDissolve={outgoingDissolve}
            viewport={roomViewport}
          />
        </div>
        {showDockedBoard && primaryBoardBlock && (
          <aside
            data-puzzler-board-dock="true"
            style={boardDimOpacity < 1 ? { opacity: boardDimOpacity } : undefined}
            className={`min-h-0 shrink-0 overflow-hidden bg-[#080912]/95 p-2.5 ${isNarrow ? "h-[46%] w-full border-t border-white/15" : "h-full w-[32%] min-w-[240px] max-w-[440px] border-l border-white/15"}`}
          >
            <PuzzlerBoardPanel
              title={scene.title}
              primaryBlock={primaryBoardBlock}
              inventory={secondaryInventory}
              seats={seats}
              playerLabels={scene.playerLabels}
              compact
              progress={progress}
            />
          </aside>
        )}
      </div>
    );
  }

  if (scene.kind !== "play") return null;

  if (moment.movement) {
    const { players, members } = moment.movement;
    const cast = members.map(id => seats.find(seat => seat.id === id)!);
    const font = Math.max(14, Math.min(26, Math.round(viewport.height / 26), Math.round(viewport.width / 32)));
    const width = Math.min(viewport.width - 28, 840);
    const names = cast.map(seat => seat.name).join("  ·  ");
    const pages = sceneTextPages(`${scene.text}\n${names}`, width - 42, Math.max(48, viewport.height * 0.24), font);
    const page = Math.floor(progress * pages.length);
    return (
      <div data-mingle-movement className="relative h-full w-full overflow-hidden">
        <ComposedRoomCanvas
          backgroundUrl={backgroundUrl}
          seats={cast}
          allSeats={seats}
          activeActorId={players[0]!}
          previousActorId={null}
          elapsedMs={elapsedMs}
          cueElapsedMs={cueElapsedMs}
          reducedMotion={reducedMotion}
          outgoingDissolve={outgoingDissolve}
          viewport={viewport}
        />
        <div
          className="absolute left-1/2 top-[5%] -translate-x-1/2 rounded-xl border border-[#efdaa7]/60 bg-[#0c0b13]/95 px-4 py-2 text-center text-white shadow-lg"
          style={{ width, fontSize: font, lineHeight: 1.3 }}
        >
          <div className="mb-1 font-semibold tracking-wide text-[#efdaa7]" style={{ fontSize: Math.max(12, font * 0.75) }}>
            {scene.title} · {scene.action}{pages.length > 1 && ` · ${page + 1}/${pages.length}`}
          </div>
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{pages[page]}</div>
        </div>
      </div>
    );
  }

  // scene.kind === "play"
  const actorId = scene.actorId ?? null;
  const actorSeat = actorId ? seats.find((seat) => seat.id === actorId) ?? null : null;
  const playSeats = actorSeat ? [actorSeat] : seats;
  const hideBoardForThought = Boolean(thoughtOnly);
  const showPlayBoard = boardVisible && !hideBoardForThought;
  const playBoardDimOpacity = thought ? Math.max(0.35, 1 - thought.focus * 0.65) : 1;
  const primaryBlock = scene.main ?? scene.context;
  const secondaryBlock = scene.main ? scene.context : undefined;
  const roomViewport =
    showPlayBoard && !isNarrow
      ? { width: Math.round(viewport.width * 0.44), height: viewport.height }
      : viewport;

  const actorName = actorSeat ? puzzlerSeatName(seats, actorSeat.id, scene.playerLabels) : "";
  const trimmedTitle = scene.title.trim();
  const playPanelTitle = actorName
    ? trimmedTitle && trimmedTitle.toLowerCase() !== actorName.toLowerCase() && !trimmedTitle.toLowerCase().includes(actorName.toLowerCase())
      ? `${trimmedTitle} · ${actorName}`
      : actorName
    : scene.title;

  return (
    <div
      data-puzzler-play="true"
      className={`relative flex h-full min-h-0 w-full overflow-hidden bg-[#090911] ${isNarrow ? "flex-col" : "flex-row"}`}
    >
      <div
        className={`relative min-h-0 min-w-0 overflow-hidden ${showPlayBoard ? (isNarrow ? "h-[36%] w-full shrink-0" : "h-full w-[44%] shrink-0") : "h-full w-full flex-1"}`}
      >
        <ComposedRoomCanvas
          backgroundUrl={backgroundUrl}
          seats={playSeats}
          allSeats={seats}
          activeActorId={actorId}
          previousActorId={null}
          playerLabels={scene.playerLabels}
          roomLabel={
            actorSeat
              ? `${actorName} · ${scene.action}`
              : `${scene.title} · ${scene.action}`
          }
          elapsedMs={elapsedMs}
          cueElapsedMs={cueElapsedMs}
          hasPreThought={Boolean(moment.thinking && !thoughtOnly)}
          reducedMotion={reducedMotion}
          outgoingDissolve={outgoingDissolve}
          viewport={roomViewport}
        />
      </div>

      {showPlayBoard && (
        <div
          data-puzzler-board-stage="true"
          style={playBoardDimOpacity < 1 ? { opacity: playBoardDimOpacity } : undefined}
          className={`min-h-0 min-w-0 flex-1 overflow-hidden bg-[#080912]/90 p-3 ${isNarrow ? "border-t border-white/15" : "border-l border-white/15"}`}
        >
          <PuzzlerBoardPanel
            title={playPanelTitle}
            actionBadge={scene.action}
            actionColor={actorId ? puzzlerSeatColor(seats, actorId) : "#efdaa7"}
            copy={scene.text}
            primaryBlock={primaryBlock}
            secondaryBlock={secondaryBlock}
            inventory={scene.inventory}
            seats={seats}
            playerLabels={scene.playerLabels}
            compact={isNarrow}
            progress={progress}
          />
        </div>
      )}
    </div>
  );
}

export interface PuzzlerStageProps {
  picture: PuzzlerPicture;
  previousPicture?: PuzzlerPicture | null;
  elapsedMs: number;
  /** Monotonic local cue clock (advances through pre-speech/pre-action thinking so cross-dissolves never stall). */
  cueElapsedMs?: number;
  durationMs: number;
  reducedMotion?: boolean;
  /** Explicit stage viewport dimensions (provided by HouseReplay/ReplayManifest for deterministic frame-0 layout). */
  viewport?: { width: number; height: number };
}

/**
 * Unified HouseReplay stage for Puzzler across live Watch, Production Studio, and Remotion video export.
 * Supports composed full-body rooms, 450 ms StageCrossDissolve, ThinkingFocus layered zoom,
 * declarative SVG + upgraded board primitives, responsive collapsible board, and House standings.
 */
export function PuzzlerStage({
  picture,
  previousPicture = null,
  elapsedMs,
  cueElapsedMs,
  durationMs,
  reducedMotion = false,
  viewport = { width: 1280, height: 720 },
}: PuzzlerStageProps) {
  const sampled = useSampledStage();
  const thought = useSceneThinking();
  const liveUi = useContext(PuzzlerLiveUiContext);
  const mobileBoardOverride = liveUi?.mobileBoardOverride ?? null;

  const shouldDissolve = shouldCrossDissolvePuzzler(previousPicture, picture);
  const baseDissolveMs = cueElapsedMs ?? (thought && thought.focus > 0.25 ? 10_000 : elapsedMs);
  // Complete cross-dissolve inside the 200 ms establish window on cues with pre-speech/pre-action thinking
  // so thinking zoom-in never overlaps with an outgoing scene dissolve.
  const dissolveElapsedMs =
    picture.moment.thinking && !picture.thoughtOnly && cueElapsedMs !== undefined
      ? baseDissolveMs * (450 / 200)
      : baseDissolveMs;
  const dissolveProgress = shouldDissolve
    ? stageDissolveProgress(dissolveElapsedMs, false, reducedMotion)
    : 1;

  const incoming = (
    <PuzzlerMomentView
      picture={picture}
      previousSpeakerId={sampled?.previousSpeaker ?? null}
      elapsedMs={elapsedMs}
      cueElapsedMs={cueElapsedMs}
      durationMs={durationMs}
      reducedMotion={reducedMotion}
      viewport={viewport}
      mobileBoardOverride={mobileBoardOverride}
    />
  );

  const outgoing =
    shouldDissolve && previousPicture ? (
      <PuzzlerMomentView
        picture={previousPicture}
        previousSpeakerId={null}
        elapsedMs={10_000}
        durationMs={10_000}
        reducedMotion
        outgoingDissolve
        viewport={viewport}
        mobileBoardOverride={mobileBoardOverride}
      />
    ) : null;

  return (
    <div
      data-puzzler-frame="true"
      data-scene-kind={picture.moment.scene.kind}
      data-scene-id={picture.moment.id}
      data-board-mode={picture.boardMode}
      className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[#090911] text-[#f7f4ee]"
    >
      <StageCrossDissolve
        progress={dissolveProgress}
        outgoing={outgoing}
        incoming={incoming}
      />
    </div>
  );
}
