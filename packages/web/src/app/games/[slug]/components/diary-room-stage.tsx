"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { validHeadRectangle, type HeadRectangle } from "@influence/engine/character-portrait";
import { selectVisualShot, type AcceptedVisualScene } from "@influence/engine/visual-mode";
import { resolveAgentAvatarUrl } from "@/components/agent-avatar";
import { characterImageError } from "@/components/character/image-error";
import { HouseSpeechFrame } from "@/components/watch/house-speech-frame";
import { useSampledStage } from "@/components/watch/sampled-stage";
import { SpeechBubble } from "@/components/watch/speech-bubble";
import { thinkingFocus, ThinkingFocusOverlay } from "@/components/watch/thinking-focus";
import { useBubbleTypography } from "@/components/watch/use-bubble-typography";
import { useSceneThinking } from "@/components/watch/watch-thinking";
import { INFLUENCE_ROOMS } from "./influence-rooms";
import { SCENE_SPEECH_START_MS, sceneSpeechOpacity } from "./scene-speech-timing";
import {
  SOLO_IMAGE_FADE_MS,
  soloPresentationDurationMs,
  soloPresentationMotion,
} from "./solo-presentation-timing";
import { RoomBackdrop, StageBackdrop, sceneBackdropSources } from "./stage-backdrop";
import backdropStyles from "./stage-backdrop.module.css";
import { TimedSpeech } from "./timed-speech";
import { VisualSceneView } from "./visual-scene-view";
import { frameVisualScene, placeSceneBubble, type SceneFrame } from "./visual-scene-layout";
import { SceneImage } from "./scene-image";
import type { VisualPresentationBeat } from "./visual-presentation";

const HOUSE_GOLD_BORDER = "rgba(230, 206, 154, 0.85)";
const HOUSE_BUBBLE_BG = "rgba(0, 0, 0, 0.9)";
const DEFAULT_FULL_BODY_HEAD: HeadRectangle = { x: 0.38, y: 0.05, width: 0.24, height: 0.16 };
const DEFAULT_PORTRAIT_HEAD: HeadRectangle = { x: 0.24, y: 0.12, width: 0.52, height: 0.52 };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export interface CenteredDiaryLayout {
  image: SceneFrame;
  head: SceneFrame;
  /** Answer speech bubble region attached to the centered player's head. */
  answerSide: "right" | "above";
  answerBox: SceneFrame;
  /** House question bubble region centered below the player with offscreen bottom caret. */
  houseBox: SceneFrame;
}

/**
 * Pure geometry for Standard-mode Diary Room beats (Question, Thinking, and Answer).
 *
 * Guarantees:
 * - Contestant is horizontally centered in the velvet-curtained Diary Room at identical
 *   coordinates across Question, Thinking, and Answer (zero horizontal or vertical jump).
 * - Answer bubble attaches its caret directly to the contestant's head (beside the head
 *   on landscape stages, directly above the head on portrait/narrow stages).
 * - House question bubble sits centered below the contestant near the bottom edge with
 *   an offscreen bottom caret and never covers the contestant's face.
 */
export function layoutCenteredDiaryStage(
  width: number,
  height: number,
  imageWidth: number,
  imageHeight: number,
  fullBody: boolean,
  controlsInset: number,
  head?: HeadRectangle,
): CenteredDiaryLayout {
  const margin = 12;
  const caretPad = 14;
  const headGap = 16;
  const available = Math.max(0, height - controlsInset);

  if (width <= 0 || available <= 0) {
    const empty: SceneFrame = { left: 0, top: 0, width: 0, height: 0 };
    return { image: empty, head: empty, answerSide: "above", answerBox: empty, houseBox: empty };
  }

  const floorPad = Math.min(controlsInset > 0 ? 8 : 6, available / 2);

  if (!fullBody) {
    const landscape = width >= 560 && available >= 220;
    const diameter = landscape
      ? clamp(Math.min(available * 0.44, width * 0.24, 240), 96, 240)
      : clamp(Math.min(available * 0.34, width * 0.5, 200), 84, 200);
    const imageTop = landscape
      ? Math.max(margin, available * 0.34 - diameter / 2)
      : Math.max(margin + 128, available * 0.5 - diameter / 2);
    const image: SceneFrame = {
      left: (width - diameter) / 2,
      top: clamp(imageTop, margin, Math.max(margin, available - floorPad - diameter)),
      width: diameter,
      height: diameter,
    };
    const headFrame: SceneFrame = {
      left: image.left + image.width * DEFAULT_PORTRAIT_HEAD.x,
      top: image.top + image.height * DEFAULT_PORTRAIT_HEAD.y,
      width: image.width * DEFAULT_PORTRAIT_HEAD.width,
      height: image.height * DEFAULT_PORTRAIT_HEAD.height,
    };
    const rightStart = image.left + image.width + headGap;
    const rightSpace = width - rightStart - margin;
    const answerSide: "right" | "above" = landscape && rightSpace >= 220 ? "right" : "above";
    const answerBox: SceneFrame = answerSide === "right"
      ? {
          left: rightStart,
          top: margin,
          width: Math.min(520, rightSpace),
          height: Math.max(0, Math.min(360, available - margin * 2)),
        }
      : {
          left: margin,
          top: margin,
          width: Math.max(0, width - margin * 2),
          height: Math.max(0, image.top - headGap - margin),
        };
    const houseTopFloor = image.top + image.height + 14;
    const houseAvailHeight = Math.max(0, available - caretPad - houseTopFloor);
    const houseWidth = Math.max(0, Math.min(760, width - margin * 2));
    const houseHeight = Math.max(0, Math.min(230, houseAvailHeight));
    const houseBox: SceneFrame = {
      left: (width - houseWidth) / 2,
      top: Math.max(houseTopFloor, available - caretPad - houseHeight),
      width: houseWidth,
      height: houseHeight,
    };
    return { image, head: headFrame, answerSide, answerBox, houseBox };
  }

  const ratio = imageWidth > 0 && imageHeight > 0 ? imageWidth / imageHeight : 2 / 3;
  const measured = validHeadRectangle(head) ? head : DEFAULT_FULL_BODY_HEAD;

  // Compute landscape centered standing dimensions first, then check whether right-of-head
  // fits a comfortable speech column (>= 220px). If not (portrait/narrow), reserve space
  // above the centered contestant's head so Answer sits above their head on the same axes.
  const landscapeMaxH = Math.max(0, available * 0.88 - floorPad);
  const landscapeMaxW = Math.max(0, width * 0.44);
  const landscapeH = Math.min(landscapeMaxH, landscapeMaxW / ratio);
  const landscapeW = landscapeH * ratio;
  const landscapeLeft = (width - landscapeW) / 2;
  const landscapeHeadRight = landscapeLeft + landscapeW * (measured.x + measured.width);
  const landscapeRightSpace = width - (landscapeHeadRight + headGap) - margin;

  const answerSide: "right" | "above" = width >= 560 && landscapeRightSpace >= 220 ? "right" : "above";

  let image: SceneFrame;
  if (answerSide === "right") {
    image = {
      left: landscapeLeft,
      top: Math.max(margin, available - floorPad - landscapeH),
      width: landscapeW,
      height: landscapeH,
    };
  } else {
    const topReserve = Math.max(132, Math.min(280, available * 0.38));
    const artHeight = Math.max(100, available - margin - floorPad - topReserve - headGap);
    const artWidth = Math.max(0, width - margin * 2);
    const h = Math.min(artHeight, artWidth / ratio);
    const w = h * ratio;
    image = {
      left: (width - w) / 2,
      top: Math.max(margin, available - floorPad - h),
      width: w,
      height: h,
    };
  }

  const headFrame: SceneFrame = {
    left: image.left + image.width * measured.x,
    top: image.top + image.height * measured.y,
    width: image.width * measured.width,
    height: image.height * measured.height,
  };

  const answerBox: SceneFrame = answerSide === "right"
    ? {
        left: headFrame.left + headFrame.width + headGap,
        top: margin,
        width: Math.max(0, Math.min(540, width - (headFrame.left + headFrame.width + headGap) - margin)),
        height: Math.max(0, Math.min(380, available - margin * 2)),
      }
    : {
        left: margin,
        top: margin,
        width: Math.max(0, width - margin * 2),
        height: Math.max(0, image.top - headGap - margin),
      };

  // House question bubble sits centered below the contestant near the bottom edge,
  // strictly below their face/head so their expression stays unobstructed.
  const houseMinTop = Math.min(Math.max(margin, available - caretPad - 108), headFrame.top + headFrame.height + 14);
  const houseWidth = Math.max(0, Math.min(760, width - margin * 2));
  const houseMaxHeight = Math.min(230, Math.max(116, available * 0.36));
  const houseHeight = Math.max(0, Math.min(houseMaxHeight, available - caretPad - houseMinTop));
  const houseBox: SceneFrame = {
    left: (width - houseWidth) / 2,
    top: Math.max(houseMinTop, available - caretPad - houseHeight),
    width: houseWidth,
    height: houseHeight,
  };

  return { image, head: headFrame, answerSide, answerBox, houseBox };
}

/**
 * Pure opacity curve for the Diary Room contestant image across Question and Answer beats.
 *
 * - Question: fades IN on entry unless continuing from the same actor, and NEVER fades OUT
 *   at the end (stays at opacity 1 into the player's Thinking / Answer beat).
 * - Answer: skips fade-IN when continuing from the same actor (Question or Thinking), and
 *   fades OUT cleanly at the end of the Answer.
 */
export function diaryContestantOpacity(input: {
  role: "question" | "answer";
  text: string;
  elapsedMs: number;
  paused: boolean;
  reducedMotion: boolean;
  continuedFromSamePlayer: boolean;
  speechPresentation: "solo" | "scene";
}): number {
  if (input.reducedMotion || input.speechPresentation === "scene") return 1;
  const duration = soloPresentationDurationMs(input.text);
  const time = input.paused && input.elapsedMs === 0 ? SOLO_IMAGE_FADE_MS : input.elapsedMs;
  if (time < 0) return input.continuedFromSamePlayer ? 1 : 0;

  const enterOpacity = input.continuedFromSamePlayer
    ? 1
    : clamp(time / SOLO_IMAGE_FADE_MS, 0, 1);

  if (input.role === "question") {
    // Hold character at full opacity through the end of the House question so there is
    // zero fade-out/fade-in flicker when transitioning into Thinking or Answer.
    return enterOpacity;
  }

  if (time >= duration) return 0;
  const exitOpacity = clamp((duration - time) / SOLO_IMAGE_FADE_MS, 0, 1);
  return Math.min(enterOpacity, exitOpacity);
}

/**
 * Shared Diary Room producer beat stage for Viewer, Studio Source, Studio Selected cut,
 * and Remotion video export.
 *
 * - Standard mode: contestant stands centered full-body on the floor of the velvet-curtained Diary Room.
 * - Visual mode: contestant is rendered seated in the Diary Room chair (reused across sessions).
 * - House question: House-branded bubble below the contestant with House logo and offscreen bottom caret.
 * - Contestant answer: speech bubble with caret attached directly to the contestant's head.
 */
export function DiaryRoomStage({
  beat,
  elapsedMs,
  readingElapsedMs = elapsedMs,
  paused = false,
  reducedMotion = false,
  controlsInset = 0,
  speechPresentation = "solo",
  navigationRevision = 0,
  previousActorId = null,
  logoUrl = "/logo.png",
  hideSpeech = false,
  onReadyChange,
}: {
  beat: Extract<VisualPresentationBeat, { kind: "diary-highlight" }>;
  elapsedMs: number;
  readingElapsedMs?: number;
  paused?: boolean;
  reducedMotion?: boolean;
  controlsInset?: number;
  speechPresentation?: "solo" | "scene";
  navigationRevision?: number;
  previousActorId?: string | null;
  logoUrl?: string;
  hideSpeech?: boolean;
  onReadyChange?: (ready: boolean) => void;
}) {
  const caption = beat.isJuror ? "Diary Room · Juror" : "Diary Room";

  if (beat.scene) {
    if (beat.role === "answer") {
      return (
        <div data-diary-room-stage="visual-answer" className="relative flex min-h-0 w-full flex-1 flex-col">
          <VisualSceneView
            scene={beat.scene}
            speech={hideSpeech ? null : { ...beat.speech, formalLabel: caption }}
            focusPlayerId={beat.player.id}
            focusActor={beat.player}
            elapsedMs={elapsedMs}
            readingElapsedMs={readingElapsedMs}
            paused={paused}
            reducedMotion={reducedMotion}
            controlsInset={controlsInset}
            speechPresentation={speechPresentation}
            navigationRevision={navigationRevision}
            onReadyChange={onReadyChange}
          />
        </div>
      );
    }

    return (
      <VisualDiaryHouseQuestion
        beat={beat}
        scene={beat.scene}
        caption={caption}
        elapsedMs={elapsedMs}
        readingElapsedMs={readingElapsedMs}
        paused={paused}
        reducedMotion={reducedMotion}
        controlsInset={controlsInset}
        logoUrl={logoUrl}
        hideSpeech={hideSpeech}
        onReadyChange={onReadyChange}
      />
    );
  }

  return (
    <StandardDiaryStage
      role={beat.role}
      player={beat.player}
      speech={beat.speech}
      caption={caption}
      elapsedMs={elapsedMs}
      readingElapsedMs={readingElapsedMs}
      paused={paused}
      reducedMotion={reducedMotion}
      controlsInset={controlsInset}
      speechPresentation={speechPresentation}
      previousActorId={previousActorId}
      logoUrl={logoUrl}
      hideSpeech={hideSpeech}
      forcedImageOpacity={hideSpeech ? 1 : undefined}
      onReadyChange={onReadyChange}
    />
  );
}

/**
 * Shared Thinking-only stage for Standard-mode Diary Room moments in Studio and Remotion export.
 * Uses the exact same centered full-body layout as StandardDiaryStage so Question -> Thinking -> Answer
 * shares identical character coordinates across every surface.
 */
export function StandardDiaryThinkingStage({
  actor,
  elapsedMs,
  reducedMotion = false,
  controlsInset = 0,
  onReadyChange,
}: {
  actor: Extract<VisualPresentationBeat, { kind: "diary-highlight" }>["player"];
  elapsedMs: number;
  reducedMotion?: boolean;
  controlsInset?: number;
  onReadyChange?: (ready: boolean) => void;
}) {
  return (
    <StandardDiaryStage
      role="answer"
      player={actor}
      speech={{ id: actor.id, playerId: actor.id, speaker: actor.name, text: "" }}
      caption="Diary Room"
      elapsedMs={elapsedMs}
      readingElapsedMs={elapsedMs}
      paused={false}
      reducedMotion={reducedMotion}
      controlsInset={controlsInset}
      speechPresentation="solo"
      previousActorId={actor.id}
      logoUrl="/logo.png"
      hideSpeech
      forcedImageOpacity={1}
      onReadyChange={onReadyChange}
    />
  );
}

function StandardDiaryStage({
  role,
  player,
  speech,
  caption,
  elapsedMs,
  readingElapsedMs,
  paused,
  reducedMotion,
  controlsInset,
  speechPresentation,
  previousActorId,
  logoUrl,
  hideSpeech = false,
  forcedImageOpacity,
  onReadyChange,
}: {
  role: "question" | "answer";
  player: Extract<VisualPresentationBeat, { kind: "diary-highlight" }>["player"];
  speech: Extract<VisualPresentationBeat, { kind: "diary-highlight" }>["speech"];
  caption: string;
  elapsedMs: number;
  readingElapsedMs: number;
  paused: boolean;
  reducedMotion: boolean;
  controlsInset: number;
  speechPresentation: "solo" | "scene";
  previousActorId: string | null;
  logoUrl: string;
  hideSpeech?: boolean;
  forcedImageOpacity?: number;
  onReadyChange?: (ready: boolean) => void;
}) {
  const sampled = useSampledStage();
  const thought = useSceneThinking();
  const effectivePreviousActorId = sampled ? sampled.continuedActorId : previousActorId;
  const continuedFromSamePlayer = effectivePreviousActorId === player.id;

  const motion = role === "answer" && speechPresentation === "scene"
    ? {
        imageOpacity: 1,
        speechOpacity: sceneSpeechOpacity(speech.text, elapsedMs, reducedMotion),
        speechElapsedMs: elapsedMs - SCENE_SPEECH_START_MS,
      }
    : soloPresentationMotion(speech.text, elapsedMs, paused, reducedMotion);

  const portraitOpacity = forcedImageOpacity ?? (thought
    ? 1
    : diaryContestantOpacity({
        role,
        text: speech.text,
        elapsedMs,
        paused,
        reducedMotion,
        continuedFromSamePlayer,
        speechPresentation,
      }));

  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(new Set());
  const fullBody = player.fullBodyReferenceUrl && !failedImages.has(player.fullBodyReferenceUrl)
    ? player.fullBodyReferenceUrl
    : null;
  const portrait = resolveAgentAvatarUrl(player.avatarUrl, player.persona, player.name, player.personaKey);
  const source = fullBody ?? (failedImages.has(portrait)
    ? resolveAgentAvatarUrl(null, player.persona, player.name, player.personaKey)
    : portrait);

  const frame = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [loaded, setLoaded] = useState({ source: "", width: 0, height: 0 });
  const [missing, setMissing] = useState<string | null>(null);
  if (missing === source) throw new Error(`Character image could not be loaded: ${source}`);

  const known = sampled?.images[source];
  const effectiveLoaded = known ? { source, ...known } : loaded;
  const imageKnown = effectiveLoaded.source === source && effectiveLoaded.width > 0 && effectiveLoaded.height > 0;
  useLayoutEffect(() => {
    onReadyChange?.(imageKnown);
  }, [imageKnown, onReadyChange]);

  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => setSize((previous) =>
      previous.width === element.clientWidth && previous.height === element.clientHeight
        ? previous
        : { width: element.clientWidth, height: element.clientHeight },
    );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const layout = layoutCenteredDiaryStage(
    size.width,
    size.height,
    imageKnown ? effectiveLoaded.width : 0,
    imageKnown ? effectiveLoaded.height : 0,
    Boolean(fullBody),
    controlsInset,
    player.headRectangle,
  );

  const stageAvailable = Math.max(0, size.height - controlsInset);
  const compact = stageAvailable < 300 || (size.width < 480 && stageAvailable < 340);
  const focus = thinkingFocus(
    size.width,
    stageAvailable,
    layout.head,
    thought?.focus ?? 0,
    !fullBody,
    reducedMotion,
  );

  const speechBox = role === "question" ? layout.houseBox : layout.answerBox;
  const headerParts = role === "question"
    ? ["The House", caption]
    : [player.name, caption];
  const speechFit = useBubbleTypography(
    frame,
    hideSpeech ? "" : speech.text,
    speechBox,
    "speech",
    compact,
    undefined,
    headerParts,
    role === "question" ? 32 : 0,
  );
  const fittedWidth = speechFit.typography?.width ?? speechBox.width;
  const fittedHeight = speechFit.typography?.height ?? speechBox.height;

  const margin = 12;
  const caretPad = 14;
  const headCenterX = layout.head.left + layout.head.width / 2;
  const headCenterY = layout.head.top + layout.head.height / 2;

  let bubble: SceneFrame;
  let tail: { side: "left" | "top" | "bottom"; style: React.CSSProperties };

  if (role === "question") {
    bubble = {
      left: Math.max(margin, (size.width - fittedWidth) / 2),
      top: Math.max(margin, stageAvailable - caretPad - fittedHeight),
      width: fittedWidth,
      height: fittedHeight,
    };
    tail = {
      side: "bottom",
      style: { left: clamp(fittedWidth / 2 - 8, 16, Math.max(16, fittedWidth - 28)) },
    };
  } else if (layout.answerSide === "right") {
    const desiredTop = headCenterY - Math.min(44, fittedHeight * 0.32);
    bubble = {
      left: layout.answerBox.left,
      top: clamp(desiredTop, margin, Math.max(margin, stageAvailable - margin - fittedHeight)),
      width: fittedWidth,
      height: fittedHeight,
    };
    tail = {
      side: "left",
      style: { top: clamp(headCenterY - bubble.top - 8, 16, Math.max(16, fittedHeight - 28)) },
    };
  } else {
    bubble = {
      left: Math.max(margin, (size.width - fittedWidth) / 2),
      top: Math.max(margin, layout.answerBox.top + (layout.answerBox.height - fittedHeight)),
      width: fittedWidth,
      height: fittedHeight,
    };
    tail = {
      side: "bottom",
      style: { left: clamp(headCenterX - bubble.left - 8, 16, Math.max(16, fittedWidth - 28)) },
    };
  }

  const speechElapsedMs = role === "answer" && speechPresentation === "scene"
    ? readingElapsedMs - SCENE_SPEECH_START_MS
    : soloPresentationMotion(speech.text, readingElapsedMs).speechElapsedMs;

  return (
    <section
      ref={frame}
      aria-label={role === "question" ? `Diary Room Question for ${player.name}` : `Diary: ${player.name}`}
      data-diary-room-stage={role === "question" ? "standard-question" : "standard-answer"}
      data-solo-image={fullBody ? "full-body" : "portrait"}
      className="relative min-h-0 w-full flex-1 overflow-hidden bg-black"
    >
      <div data-thinking-camera className="absolute inset-0" style={focus.backgroundStyle}>
        <RoomBackdrop source={INFLUENCE_ROOMS.diary} />
        <div data-thinking-foreground className="absolute inset-0" style={focus.relativeForegroundStyle}>
          {/* eslint-disable-next-line @next/next/no-img-element -- frozen full-body contestant art */}
          <img
            data-solo-portrait
            key={source}
            src={source}
            alt={player.name}
            onLoad={(event) => {
              setLoaded({
                source,
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              });
            }}
            onError={(event) =>
              void characterImageError(
                event,
                () => {
                  if (source === resolveAgentAvatarUrl(null, player.persona, player.name, player.personaKey)) {
                    setMissing(source);
                    return;
                  }
                  setFailedImages((previous) => new Set(previous).add(source));
                },
                () => setMissing(source),
              )
            }
            className={`absolute max-w-none ${fullBody ? `object-contain ${backdropStyles.featheredBody}` : "rounded-full object-cover shadow-2xl ring-1 ring-white/30"}`}
            style={{ ...layout.image, opacity: portraitOpacity }}
          />
        </div>
      </div>

      {!thought && !hideSpeech && motion.speechOpacity > 0 && (
        role === "question" ? (
          <HouseDiaryQuestionBubble
            logoUrl={logoUrl}
            caption={caption}
            text={speech.text}
            box={bubble}
            opacity={motion.speechOpacity}
            typography={speechFit.typography}
            padding={speechFit.padding}
            headerStyle={speechFit.headerStyle}
            elapsedMs={speechElapsedMs}
            tail={{ side: "bottom", style: tail.style }}
          />
        ) : (
          <SpeechBubble
            speaker={player.name}
            caption={caption}
            text={speech.text}
            box={bubble}
            opacity={motion.speechOpacity}
            typography={speechFit.typography}
            padding={speechFit.padding}
            headerStyle={speechFit.headerStyle}
            elapsedMs={speechElapsedMs}
            tail={tail}
          />
        )
      )}

      <ThinkingFocusOverlay frame={frame} layout={focus} />
    </section>
  );
}

function VisualDiaryHouseQuestion({
  beat,
  scene: roomScene,
  caption,
  elapsedMs,
  readingElapsedMs,
  paused,
  reducedMotion,
  controlsInset,
  logoUrl,
  hideSpeech = false,
  onReadyChange,
}: {
  beat: Extract<VisualPresentationBeat, { kind: "diary-highlight" }>;
  scene: AcceptedVisualScene;
  caption: string;
  elapsedMs: number;
  readingElapsedMs: number;
  paused: boolean;
  reducedMotion: boolean;
  controlsInset: number;
  logoUrl: string;
  hideSpeech?: boolean;
  onReadyChange?: (ready: boolean) => void;
}) {
  const { player, speech } = beat;
  const sampled = useSampledStage();
  const shot = roomScene.shots ? selectVisualShot(roomScene.shots, player.id) : null;
  const scene = shot ? { ...roomScene, imageUrl: shot.imageUrl, anchors: shot.anchors } : roomScene;
  const anchor = scene.anchors.find((item) => item.playerId === player.id && item.confidence === "clear");

  const frameRef = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [browserLoaded, setLoaded] = useState({ url: "", width: 0, height: 0 });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  useLayoutEffect(() => {
    const element = frameRef.current;
    if (!element) return;
    const measure = () => setSize((previous) =>
      previous.width === element.clientWidth && previous.height === element.clientHeight
        ? previous
        : { width: element.clientWidth, height: element.clientHeight },
    );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const known = sampled?.images[scene.imageUrl];
  const loaded = known ? { url: scene.imageUrl, ...known } : browserLoaded;
  const imageFailed = failedUrl === scene.imageUrl;
  const imageKnown = loaded.url === scene.imageUrl || imageFailed;
  useLayoutEffect(() => {
    onReadyChange?.(imageKnown);
  }, [imageKnown, onReadyChange]);

  const head = imageFailed ? undefined : anchor?.head;
  const available = Math.max(0, size.height - controlsInset);
  let framing = frameVisualScene(size.width, size.height, imageKnown ? loaded.width : 0, imageKnown ? loaded.height : 0, head);
  if (head && placeSceneBubble(size.width, available, framing, head).height < 110) {
    framing = frameVisualScene(size.width, size.height, loaded.width, loaded.height);
  }

  const margin = 12;
  const caretPad = 14;
  const headTopPx = head ? framing.top + head.y * framing.height : 0;
  const headBottomPx = head ? framing.top + (head.y + head.height) * framing.height : 0;
  const belowSpace = head ? Math.max(0, available - caretPad - (headBottomPx + 14)) : Math.max(0, available - caretPad - margin);
  const aboveSpace = head ? Math.max(0, headTopPx - 14 - caretPad) : 0;
  // Prefer placing The House's question cleanly below the seated player with a bottom offscreen caret;
  // only fall back above if a low head anchor leaves less than 110px below.
  const placeBelow = !head || belowSpace >= 110 || belowSpace >= aboveSpace;

  const boxWidth = Math.max(0, Math.min(760, size.width - margin * 2));
  const maxBoxHeight = Math.min(230, Math.max(116, available * 0.36));
  const boxHeight = Math.max(0, Math.min(maxBoxHeight, placeBelow ? belowSpace : aboveSpace));
  const speechBox: SceneFrame = {
    left: (size.width - boxWidth) / 2,
    top: placeBelow ? Math.max(margin, available - caretPad - boxHeight) : caretPad,
    width: boxWidth,
    height: boxHeight,
  };

  const speechFit = useBubbleTypography(
    frameRef,
    speech.text,
    speechBox,
    "speech",
    available < 300,
    undefined,
    ["The House", caption],
    32,
  );
  const fittedWidth = speechFit.typography?.width ?? speechBox.width;
  const fittedHeight = speechFit.typography?.height ?? speechBox.height;

  const bubble: SceneFrame = {
    left: Math.max(margin, (size.width - fittedWidth) / 2),
    top: placeBelow
      ? Math.max(margin, available - caretPad - fittedHeight)
      : caretPad,
    width: fittedWidth,
    height: fittedHeight,
  };

  const offscreenSide: "top" | "bottom" = placeBelow ? "bottom" : "top";
  const tailStyle = { left: clamp(fittedWidth / 2 - 8, 16, Math.max(16, fittedWidth - 28)) };

  const motion = soloPresentationMotion(speech.text, elapsedMs, paused, reducedMotion);
  const layer = {
    url: imageKnown && !imageFailed ? scene.imageUrl : "",
    frame: framing,
    opacity: 1,
    blur: 0,
    exiting: false,
    focusX: head ? head.x + head.width / 2 : 0.5,
    panelTreatment: "separate" as const,
    shots: roomScene.shots,
  };

  return (
    <section
      ref={frameRef}
      aria-label={`Diary Room Question for ${player.name}`}
      data-diary-room-stage="visual-question"
      data-scene-loading={!imageKnown || undefined}
      className="relative min-h-0 w-full flex-1 overflow-hidden bg-black"
    >
      <div className="absolute inset-0">
        {layer.url && (
          <div data-backdrop-layer className="pointer-events-none absolute inset-0">
            <StageBackdrop
              source={layer.url}
              frame={layer.frame}
              panelTreatment="separate"
              {...sceneBackdropSources(layer.url, layer.shots)}
            />
          </div>
        )}
        {!imageKnown && (
          /* eslint-disable-next-line @next/next/no-img-element -- preload diary chair scene before paint */
          <img
            data-scene-preload
            key={scene.imageUrl}
            src={scene.imageUrl}
            alt=""
            aria-hidden="true"
            className="hidden"
            onError={() => setFailedUrl(scene.imageUrl)}
            onLoad={(event) => {
              setLoaded({
                url: scene.imageUrl,
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              });
            }}
          />
        )}
        <SceneImage layers={[layer]} failedUrl={failedUrl} />
      </div>
      {!hideSpeech && imageKnown && motion.speechOpacity > 0 && (
        <HouseDiaryQuestionBubble
          logoUrl={logoUrl}
          caption={caption}
          text={speech.text}
          box={bubble}
          opacity={motion.speechOpacity}
          typography={speechFit.typography}
          padding={speechFit.padding}
          headerStyle={speechFit.headerStyle}
          elapsedMs={soloPresentationMotion(speech.text, readingElapsedMs).speechElapsedMs}
          tail={{ side: offscreenSide, style: tailStyle }}
        />
      )}
    </section>
  );
}

function HouseDiaryQuestionBubble({
  logoUrl,
  caption,
  text,
  box,
  opacity,
  typography,
  padding,
  headerStyle,
  elapsedMs,
  tail,
}: {
  logoUrl: string;
  caption: string;
  text: string;
  box: SceneFrame;
  opacity: number;
  typography?: ReturnType<typeof useBubbleTypography>["typography"];
  padding: number;
  headerStyle?: ReturnType<typeof useBubbleTypography>["headerStyle"];
  elapsedMs: number;
  tail: { side: "right" | "top" | "bottom"; style: React.CSSProperties };
}) {
  return (
    <HouseSpeechFrame
      dataHouseQuestion
      offscreenCaret={tail.side}
      borderColor={HOUSE_GOLD_BORDER}
      background={HOUSE_BUBBLE_BG}
      style={{ ...box, opacity, padding }}
      tail={tail}
    >
      <div
        style={headerStyle}
        className={`mb-2 flex shrink-0 items-center gap-2 text-base leading-5 ${typography && typography.pages.length > 1 && !typography.footerHeight ? "pr-12" : ""}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- bundled House brand logo shared with Studio and Remotion exports */}
        <img
          src={logoUrl}
          alt="The House"
          data-diary-house-logo
          style={{ width: "1.2em", height: "1.2em" }}
          className="shrink-0 object-contain"
        />
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 font-semibold [overflow-wrap:anywhere]">
          <span data-speaker-name className="min-w-0 text-[#e6ce9a] [overflow-wrap:anywhere]">
            The House
          </span>
          <span className="min-w-0 font-normal text-white/55 [overflow-wrap:anywhere]">
            {caption}
          </span>
        </div>
      </div>
      <blockquote className="flex min-h-0 flex-1 flex-col">
        <TimedSpeech advancePart="speech" text={text} elapsedMs={elapsedMs} typography={typography} />
      </blockquote>
    </HouseSpeechFrame>
  );
}
