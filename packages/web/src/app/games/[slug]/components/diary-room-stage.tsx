"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { selectVisualShot, type AcceptedVisualScene } from "@influence/engine/visual-mode";
import { resolveAgentAvatarUrl } from "@/components/agent-avatar";
import { characterImageError } from "@/components/character/image-error";
import { HouseSpeechFrame } from "@/components/watch/house-speech-frame";
import { useSampledStage } from "@/components/watch/sampled-stage";
import { useBubbleTypography } from "@/components/watch/use-bubble-typography";
import { INFLUENCE_ROOMS } from "./influence-rooms";
import { SoloPresentation } from "./solo-presentation";
import { layoutSoloPresentation } from "./solo-presentation-layout";
import { SOLO_IMAGE_FADE_MS, soloPresentationMotion } from "./solo-presentation-timing";
import { RoomBackdrop, StageBackdrop, sceneBackdropSources } from "./stage-backdrop";
import backdropStyles from "./stage-backdrop.module.css";
import { TimedSpeech } from "./timed-speech";
import { VisualSceneView } from "./visual-scene-view";
import { frameVisualScene, placeSceneBubble, type SceneFrame } from "./visual-scene-layout";
import { SceneImage } from "./scene-image";
import type { VisualPresentationBeat } from "./visual-presentation";

const HOUSE_GOLD_BORDER = "rgba(230, 206, 154, 0.85)";
const HOUSE_BUBBLE_BG = "rgba(0, 0, 0, 0.9)";

/**
 * Shared Diary Room producer beat stage for Viewer, Studio Source, Studio Selected cut,
 * and Remotion video export.
 *
 * - Standard mode: contestant stands full-body on the floor of the velvet-curtained Diary Room.
 * - Visual mode: contestant is rendered seated in the Diary Room chair (reused across sessions).
 * - House question: House-branded bubble with House logo and caret pointing OFFSCREEN.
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
  logoUrl = "/logo.png",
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
  logoUrl?: string;
  onReadyChange?: (ready: boolean) => void;
}) {
  const caption = beat.isJuror ? "Diary Room · Juror" : "Diary Room";

  if (beat.role === "answer") {
    if (beat.scene) {
      return (
        <div data-diary-room-stage="visual-answer" className="relative flex min-h-0 w-full flex-1 flex-col">
          <VisualSceneView
            scene={beat.scene}
            speech={{ ...beat.speech, formalLabel: beat.isJuror ? "Diary Room · Juror" : "Diary Room" }}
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
      <div data-diary-room-stage="standard-answer" className="relative flex min-h-0 w-full flex-1 flex-col">
        <SoloPresentation
          backgroundUrl={INFLUENCE_ROOMS.diary}
          beat={{
            kind: "portrait",
            purpose: "Diary",
            caption,
            player: beat.player,
            speech: beat.speech,
          }}
          elapsedMs={elapsedMs}
          readingElapsedMs={readingElapsedMs}
          paused={paused}
          reducedMotion={reducedMotion}
          controlsInset={controlsInset}
          speechPresentation={speechPresentation}
          onReadyChange={onReadyChange}
          continuousImage
        />
      </div>
    );
  }

  if (beat.scene) {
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
        onReadyChange={onReadyChange}
      />
    );
  }

  return (
    <StandardDiaryHouseQuestion
      beat={beat}
      caption={caption}
      elapsedMs={elapsedMs}
      readingElapsedMs={readingElapsedMs}
      paused={paused}
      reducedMotion={reducedMotion}
      controlsInset={controlsInset}
      logoUrl={logoUrl}
      onReadyChange={onReadyChange}
    />
  );
}

function StandardDiaryHouseQuestion({
  beat,
  caption,
  elapsedMs,
  readingElapsedMs,
  paused,
  reducedMotion,
  controlsInset,
  logoUrl,
  onReadyChange,
}: {
  beat: Extract<VisualPresentationBeat, { kind: "diary-highlight" }>;
  caption: string;
  elapsedMs: number;
  readingElapsedMs: number;
  paused: boolean;
  reducedMotion: boolean;
  controlsInset: number;
  logoUrl: string;
  onReadyChange?: (ready: boolean) => void;
}) {
  const { player, speech } = beat;
  const sampled = useSampledStage();
  const motion = soloPresentationMotion(speech.text, elapsedMs, paused, reducedMotion);
  const portraitOpacity = sampled?.continuedActorId === player.id && elapsedMs < SOLO_IMAGE_FADE_MS
    ? 1
    : motion.imageOpacity;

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

  const geometry = layoutSoloPresentation(
    size.width,
    size.height,
    imageKnown ? effectiveLoaded.width : 0,
    imageKnown ? effectiveLoaded.height : 0,
    Boolean(fullBody),
    controlsInset,
    440,
    player.headRectangle,
    true,
    false,
    0,
  );
  const stageAvailable = Math.max(0, size.height - controlsInset);
  const caretPad = 14;
  // Reserve room on the outer frame edge so the offscreen-pointing caret is never clipped.
  const speechBox: SceneFrame = geometry.beside
    ? {
        ...geometry.bubble,
        width: Math.max(0, Math.min(geometry.bubble.width, size.width - geometry.bubble.left - caretPad)),
      }
    : {
        ...geometry.bubble,
        top: Math.max(caretPad, geometry.bubble.top),
        height: Math.max(0, geometry.bubble.height - Math.max(0, caretPad - geometry.bubble.top)),
      };

  const headerParts = ["The House", caption];
  const speechFit = useBubbleTypography(
    frame,
    speech.text,
    speechBox,
    "speech",
    stageAvailable < 300 || (size.width < 480 && stageAvailable < 340),
    undefined,
    headerParts,
    32,
  );
  const fittedWidth = speechFit.typography?.width ?? speechBox.width;
  const fittedHeight = speechFit.typography?.height ?? speechBox.height;

  const minRightColumnLeft = geometry.image.left + geometry.image.width + 16;
  const bubble: SceneFrame = geometry.beside
    ? {
        left: Math.max(
          minRightColumnLeft,
          size.width - fittedWidth - caretPad,
        ),
        top: Math.max(12, Math.min(stageAvailable - fittedHeight - 12, speechBox.top)),
        width: fittedWidth,
        height: fittedHeight,
      }
    : {
        left: speechBox.left + (speechBox.width - fittedWidth) / 2,
        top: Math.max(caretPad, speechBox.top + (speechBox.height - fittedHeight)),
        width: fittedWidth,
        height: fittedHeight,
      };

  const offscreenSide: "right" | "top" = geometry.beside ? "right" : "top";
  const tailStyle = offscreenSide === "right"
    ? { top: Math.max(16, Math.min(bubble.height - 28, bubble.height * 0.35)) }
    : { left: Math.max(16, Math.min(bubble.width - 28, bubble.width / 2 - 8)) };

  return (
    <section
      ref={frame}
      aria-label={`Diary Room Question for ${player.name}`}
      data-diary-room-stage="standard-question"
      data-solo-image={fullBody ? "full-body" : "portrait"}
      className="relative min-h-0 w-full flex-1 overflow-hidden bg-black"
    >
      <div className="absolute inset-0">
        <RoomBackdrop source={INFLUENCE_ROOMS.diary} />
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
          style={{ ...geometry.image, opacity: portraitOpacity }}
        />
      </div>
      {motion.speechOpacity > 0 && (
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
  let rawBubble = placeSceneBubble(size.width, available, framing, head);
  if (head && rawBubble.height < 110) {
    framing = frameVisualScene(size.width, size.height, loaded.width, loaded.height);
    rawBubble = placeSceneBubble(size.width, available, framing, undefined);
  }

  const caretPad = 14;
  const speechBox: SceneFrame = {
    left: Math.max(caretPad, rawBubble.left),
    top: Math.max(caretPad, rawBubble.top),
    width: Math.max(0, Math.min(rawBubble.width, size.width - Math.max(caretPad, rawBubble.left) - caretPad)),
    height: Math.max(0, Math.min(rawBubble.height, available - Math.max(caretPad, rawBubble.top) - caretPad)),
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

  // Position clear of the seated player's head, flush near the outer edge for the offscreen caret.
  const placeBelow = rawBubble.below;
  const bubble: SceneFrame = {
    left: Math.max(caretPad, size.width - fittedWidth - caretPad),
    top: placeBelow
      ? Math.max(caretPad, Math.min(available - fittedHeight - caretPad, speechBox.top))
      : Math.max(caretPad, speechBox.top + (speechBox.height - fittedHeight)),
    width: fittedWidth,
    height: fittedHeight,
  };

  // Caret always points OFFSCREEN (right edge on wide stages, or top/bottom outer edge away from the head).
  const offscreenSide: "right" | "top" | "bottom" = size.width >= 600
    ? "right"
    : placeBelow
      ? "bottom"
      : "top";
  const tailStyle = offscreenSide === "right"
    ? { top: Math.max(16, Math.min(bubble.height - 28, bubble.height * 0.35)) }
    : { left: Math.max(16, Math.min(bubble.width - 28, bubble.width / 2 - 8)) };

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
      {imageKnown && motion.speechOpacity > 0 && (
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
