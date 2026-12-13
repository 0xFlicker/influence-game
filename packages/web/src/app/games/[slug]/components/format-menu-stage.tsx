"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { validHeadRectangle } from "@influence/engine/character-portrait";
import { formatPresentationMetadata, type LaunchFormatId } from "@influence/engine/format-presentation-metadata";
import { resolveAgentAvatarUrl } from "@/components/agent-avatar";
import { characterImageError } from "@/components/character/image-error";
import { HouseMessage } from "@/components/watch/house-message";
import { useSampledStage } from "@/components/watch/sampled-stage";
import { SpeechBubble } from "@/components/watch/speech-bubble";
import { stageDissolveProgress } from "@/components/watch/stage-dissolve";
import { thinkingFocus, ThinkingFocusOverlay } from "@/components/watch/thinking-focus";
import { useBubbleTypography } from "@/components/watch/use-bubble-typography";
import { useSceneThinking } from "@/components/watch/watch-thinking";
import { INFLUENCE_ROOMS } from "./influence-rooms";
import { SCENE_SPEECH_START_MS, sceneSpeechOpacity } from "./scene-speech-timing";
import { layoutSoloPresentation } from "./solo-presentation-layout";
import { SOLO_IMAGE_FADE_MS, soloPresentationMotion } from "./solo-presentation-timing";
import { RoomBackdrop } from "./stage-backdrop";
import backdropStyles from "./stage-backdrop.module.css";
import type { FormatPresentationRosterPlayer } from "./types";

export interface FormatMenuHouseMessage {
  text: string;
  elapsedMs: number;
  logoUrl?: string;
}

export interface FormatMenuSpeech {
  text: string;
  elapsedMs: number;
  readingElapsedMs?: number;
  paused?: boolean;
  reducedMotion?: boolean;
  speechPresentation?: "solo" | "scene";
  continuousImage?: boolean;
  holdTailImage?: boolean;
  onReadyChange?: (ready: boolean) => void;
}

export interface FormatMenuHandoff {
  elapsedMs: number;
  paused: boolean;
  reducedMotion: boolean;
  /** Outgoing Empowered tally UI chrome (rendered with hideArt so the character is never duplicated). */
  outgoingUi: ReactNode;
}

/** Match the centered grounded Empowered tally character position so the player glides smoothly into place. */
export function empowerResultCharacterFrame(
  width: number,
  height: number,
  controlsInset: number,
  imageWidth: number,
  imageHeight: number,
) {
  const available = Math.max(0, height - controlsInset);
  const ratio = imageWidth > 0 && imageHeight > 0 ? imageWidth / imageHeight : 2 / 3;
  const wide = width >= 500 && available < 400 && width > available * 2;
  const bottom = Math.max(0, height - controlsInset);
  if (wide) {
    const colW = Math.max(80, (width - 24) * (2 / 3));
    const headerAndIdentity = available < 300 ? 72 : 88;
    const artH = Math.max(40, available - 8 - headerAndIdentity);
    const h = Math.min(artH, Math.min(320, colW - 16) / ratio);
    const w = h * ratio;
    return { left: 8 + (colW - w) / 2, top: Math.max(0, bottom - h), width: w, height: h };
  }
  const houseTrack = Math.max(86, available * 0.28);
  const headerAndIdentity = width < 480 ? 84 : 92;
  const artH = Math.max(40, available - (16 + houseTrack) - headerAndIdentity);
  const h = Math.min(artH, Math.min(320, width - 32) / ratio);
  const w = h * ratio;
  return { left: (width - w) / 2, top: Math.max(0, bottom - h), width: w, height: h };
}

function lerp(from: number, to: number, t: number) {
  return from + (to - from) * t;
}

/**
 * Unified full-size Empowered format selection stage across all 3 beats:
 * Beat 1: House offers two formats (glides single Empowered player from prior tally beat without ghosting).
 * Beat 2: Empowered speaks their format choice (head-anchored speech caret, format cards stay on screen).
 * Beat 3: Format selected (same full-size Empowered player; chosen card illuminates in place).
 */
export function FormatMenuStage({
  player,
  offeredFormatIds,
  selectedFormatId = null,
  repeatPick = false,
  houseMessage = null,
  speech = null,
  handoff = null,
  controlsInset = 0,
  backgroundUrl,
  onReadyChange,
}: {
  player: Omit<FormatPresentationRosterPlayer, "avatarUrl" | "personaKey"> & {
    avatarUrl?: string | null;
    personaKey?: string | null;
  };
  offeredFormatIds: readonly [LaunchFormatId, LaunchFormatId];
  selectedFormatId?: LaunchFormatId | null;
  repeatPick?: boolean;
  houseMessage?: FormatMenuHouseMessage | null;
  speech?: FormatMenuSpeech | null;
  handoff?: FormatMenuHandoff | null;
  controlsInset?: number;
  backgroundUrl?: string | null;
  onReadyChange?: (ready: boolean) => void;
}) {
  const sampled = useSampledStage();
  const thought = useSceneThinking();
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(new Set());
  const fullBody = player.fullBodyReferenceUrl && !failedImages.has(player.fullBodyReferenceUrl)
    ? player.fullBodyReferenceUrl
    : null;
  const portrait = resolveAgentAvatarUrl(player.avatarUrl, player.persona ?? "", player.name, player.personaKey);
  const source = fullBody ?? (failedImages.has(portrait)
    ? resolveAgentAvatarUrl(null, player.persona ?? "", player.name, player.personaKey)
    : portrait);

  const frame = useRef<HTMLElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [loaded, setLoaded] = useState({ source: "", width: 0, height: 0 });
  const [missing, setMissing] = useState<string | null>(null);
  if (missing === source) throw new Error(`Character image could not be loaded: ${source}`);

  const sampledDims = sampled?.images[source];
  const imageWidth = loaded.source === source && loaded.width > 0 ? loaded.width : sampledDims?.width ?? 0;
  const imageHeight = loaded.source === source && loaded.height > 0 ? loaded.height : sampledDims?.height ?? 0;
  const imageKnown = (loaded.source === source && loaded.width > 0 && loaded.height > 0) || Boolean(sampledDims);
  const readyCallback = speech?.onReadyChange ?? onReadyChange;
  useLayoutEffect(() => {
    readyCallback?.(imageKnown);
  }, [imageKnown, readyCallback]);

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

  useEffect(() => {
    if (!source) readyCallback?.(true);
  }, [source, readyCallback]);

  const width = size.width > 0 ? size.width : 1280;
  const height = size.height > 0 ? size.height : 720;
  const available = Math.max(0, height - controlsInset);
  const bottomBound = Math.max(0, height - controlsInset);
  const beside = width >= 760 || (width >= 480 && available < 320);
  const compactTiny = width < 480 && available < 320;
  const useFullBody = Boolean(fullBody) && !compactTiny;

  // Desktop uses exact SoloPresentation full-size coordinates on the left;
  // mobile portrait reserves the exact SoloPresentation head-above-speech region
  // so the speaker's speech bubble ALWAYS sits directly above their head with
  // a downward caret pointing straight at their head, while format cards sit at bottom.
  const geometry = layoutSoloPresentation(
    width,
    height,
    imageWidth,
    imageHeight,
    useFullBody,
    controlsInset,
    beside ? 440 : Math.min(230, Math.max(136, available * 0.34)),
    player.headRectangle,
    true,
    false,
    0,
    "side-by-side",
  );

  // Smooth single-character glide from prior Empowered tally beat (never cross-dissolve the same player).
  const handoffProgress = handoff && !thought
    ? stageDissolveProgress(handoff.elapsedMs, handoff.paused, handoff.reducedMotion)
    : 1;
  const animatingHandoff = Boolean(handoff && !thought && handoffProgress < 1 && useFullBody);
  const fromFrame = animatingHandoff
    ? empowerResultCharacterFrame(width, height, controlsInset, imageWidth, imageHeight)
    : geometry.image;
  const characterFrame = animatingHandoff
    ? {
        left: lerp(fromFrame.left, geometry.image.left, handoffProgress),
        top: lerp(fromFrame.top, geometry.image.top, handoffProgress),
        width: lerp(fromFrame.width, geometry.image.width, handoffProgress),
        height: lerp(fromFrame.height, geometry.image.height, handoffProgress),
      }
    : geometry.image;

  const headRect = validHeadRectangle(player.headRectangle)
    ? player.headRectangle
    : { x: 0.4, y: 0.04, width: 0.2, height: 0.16 };
  const face = useFullBody ? headRect : { x: 0.24, y: 0.12, width: 0.52, height: 0.52 };
  const focus = thinkingFocus(
    width,
    available,
    {
      left: characterFrame.left + characterFrame.width * face.x,
      top: characterFrame.top + characterFrame.height * face.y,
      width: characterFrame.width * face.width,
      height: characterFrame.height * face.height,
    },
    thought?.focus ?? 0,
    !useFullBody,
    speech?.reducedMotion ?? false,
  );

  const speechElapsedMs = speech?.elapsedMs ?? 0;
  const speechReadingMs = speech?.readingElapsedMs ?? speechElapsedMs;
  const speechMotion = speech
    ? speech.speechPresentation === "scene"
      ? {
          imageOpacity: 1,
          speechOpacity: sceneSpeechOpacity(speech.text, speechElapsedMs, speech.reducedMotion ?? false),
          speechElapsedMs: speechElapsedMs - SCENE_SPEECH_START_MS,
        }
      : soloPresentationMotion(
          speech.text,
          speechElapsedMs,
          speech.paused ?? false,
          speech.reducedMotion ?? false,
        )
    : null;
  const continued = sampled?.continuedActorId === player.id || Boolean(speech?.continuousImage);
  const rawImageOpacity = !speech || !speechMotion || animatingHandoff
    ? 1
    : speech.holdTailImage && speechElapsedMs >= SOLO_IMAGE_FADE_MS
      ? 1
      : continued && speechElapsedMs < SOLO_IMAGE_FADE_MS
        ? 1
        : speechMotion.imageOpacity;

  // Head coordinates for strict head-anchored speech caret on BOTH desktop and mobile portrait.
  const headFrame = {
    left: characterFrame.left + characterFrame.width * headRect.x,
    top: characterFrame.top + characterFrame.height * headRect.y,
    width: characterFrame.width * headRect.width,
    height: characterFrame.height * headRect.height,
  };
  const headCenterX = headFrame.left + headFrame.width / 2;
  const headCenterY = headFrame.top + headFrame.height / 2;
  const headRight = useFullBody
    ? headFrame.left + headFrame.width
    : characterFrame.left + characterFrame.width;

  // Desktop tall (>= 460px): speech bubble starts right beside the speaker's HEAD
  // (overlapping only the empty transparent PNG margin, never floating far from the face),
  // format cards anchored in lower-right (fixed across all 3 beats), HouseMessage in bottom-right.
  // Desktop short (< 460px): speech bubble right beside the speaker's HEAD with compact
  // cards tucked below during speech so cards never bleed behind the bubble.
  // Mobile portrait: speech bubble / HouseMessage at TOP above head (caret pointing down to head),
  // format cards pinned cleanly at bottom overlay across all 3 beats.
  const desktopTall = beside && available >= 460;
  const desktopHouseHeight = desktopTall
    ? Math.max(96, Math.min(180, Math.round(available * 0.25)))
    : Math.max(86, Math.min(148, Math.round(available * 0.38)));

  const headGap = 14;
  const besideSpeechLeft = Math.min(geometry.bubble.left, headRight + headGap);
  const panelRight = geometry.bubble.left + geometry.bubble.width;
  const besideSpeechWidth = Math.max(
    180,
    Math.min(720, Math.max(geometry.bubble.width, Math.min(width - 16, panelRight) - besideSpeechLeft)),
  );
  const desktopCardsReserve = 16 + desktopHouseHeight + 12 + 168;
  const shortCardsReserve = available >= 290 ? 120 : 0;
  const compactPanel = !desktopTall;
  const speechBox = beside
    ? {
        left: besideSpeechLeft,
        top: 12,
        width: besideSpeechWidth,
        height: desktopTall
          ? Math.max(150, Math.min(440, available - desktopCardsReserve - 24))
          : Math.max(116, Math.min(geometry.bubble.height, available - shortCardsReserve - 20)),
      }
    : geometry.bubble;
  const speechHeaderParts = speech ? [player.name, "Format choice"] : [];
  const speechFit = useBubbleTypography(
    frame,
    speech?.text ?? "",
    speechBox,
    "speech",
    available < 300 || (width < 480 && available < 340),
    undefined,
    speechHeaderParts,
  );
  const fittedWidth = speechFit.typography?.width ?? speechBox.width;
  const fittedHeight = speechFit.typography?.height ?? speechBox.height;
  const maxSpeechTop = desktopTall
    ? Math.max(12, bottomBound - desktopCardsReserve - 12 - fittedHeight)
    : Math.max(12, bottomBound - shortCardsReserve - 12 - fittedHeight);
  const bubble = beside
    ? {
        left: speechBox.left,
        top: Math.max(12, Math.min(maxSpeechTop, headCenterY - 40)),
        width: fittedWidth,
        height: fittedHeight,
      }
    : {
        left: speechBox.left + (speechBox.width - fittedWidth) / 2,
        top: geometry.above
          ? Math.max(8, speechBox.top + (speechBox.height - fittedHeight))
          : speechBox.top,
        width: fittedWidth,
        height: fittedHeight,
      };
  const tailLeft = Math.max(16, Math.min(bubble.width - 16, headCenterX - bubble.left));
  const tailTop = Math.max(16, Math.min(bubble.height - 16, headCenterY - bubble.top));

  const panelStyle = desktopTall
    ? {
        left: geometry.bubble.left,
        width: geometry.bubble.width,
        bottom: controlsInset + 16 + desktopHouseHeight + 12,
      }
    : beside
      ? speech
        ? {
            left: geometry.bubble.left,
            width: geometry.bubble.width,
            bottom: controlsInset + 8,
          }
        : {
            left: geometry.bubble.left,
            width: geometry.bubble.width,
            top: available < 320 ? 8 : 14,
          }
      : {
          left: 10,
          right: 10,
          bottom: controlsInset + 8,
        };
  const incomingUiOpacity = animatingHandoff ? handoffProgress : 1;
  const panelOpacity = beside && !desktopTall && Boolean(speech) && available < 290
    ? incomingUiOpacity * 0.22
    : incomingUiOpacity;

  const houseStyle = beside
    ? {
        left: geometry.bubble.left,
        width: geometry.bubble.width,
        bottom: controlsInset + (available < 360 ? 8 : 16),
        height: desktopHouseHeight,
      }
    : {
        left: 10,
        right: 10,
        top: 8,
        height: Math.max(86, Math.min(200, Math.max(86, geometry.image.top - 16))),
      };

  const selectedMetadata = selectedFormatId ? formatPresentationMetadata(selectedFormatId) : null;

  return (
    <section
      ref={frame}
      data-format-cue={selectedFormatId ? "format_selected" : "format_menu"}
      data-format-menu-stage
      data-format-handoff={animatingHandoff ? "empower-to-menu" : undefined}
      data-format-announcement={repeatPick && selectedFormatId ? selectedFormatId : undefined}
      aria-label={selectedFormatId ? `Format selected: ${selectedMetadata?.displayName ?? selectedFormatId}` : "House format offer"}
      className="relative min-h-0 w-full flex-1 overflow-hidden bg-black text-white"
    >
      <div data-thinking-camera className="absolute inset-0" style={focus.backgroundStyle}>
        {backgroundUrl !== null && <RoomBackdrop source={backgroundUrl ?? INFLUENCE_ROOMS.council} resilient />}
        <div data-thinking-foreground className="absolute inset-0" style={focus.relativeForegroundStyle}>
          {/* eslint-disable-next-line @next/next/no-img-element -- match-frozen full-body character artwork */}
          <img
            data-solo-portrait
            data-format-menu-fullbody={useFullBody ? "" : undefined}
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
                  if (source === resolveAgentAvatarUrl(null, player.persona ?? "", player.name, player.personaKey)) {
                    setMissing(source);
                    return;
                  }
                  setFailedImages((previous) => new Set(previous).add(source));
                },
                () => setMissing(source),
              )
            }
            className={`absolute max-w-none ${
              useFullBody
                ? `object-contain ${backdropStyles.featheredBody} drop-shadow-[0_12px_12px_rgba(0,0,0,0.5)]`
                : "rounded-full object-cover shadow-2xl ring-1 ring-white/30"
            }`}
            style={{ ...characterFrame, opacity: rawImageOpacity }}
          />
        </div>
      </div>

      {/* Outgoing Empowered tally UI fading out cleanly while the single player glides into place */}
      {animatingHandoff && handoff && (
        <div
          data-stage-dissolve-outgoing
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-10 flex min-h-0 flex-col overflow-hidden"
          style={{ opacity: 1 - handoffProgress }}
        >
          {handoff.outgoingUi}
        </div>
      )}

      {!thought && !speech && !compactTiny && beside && (
        <div
          className="pointer-events-none absolute left-4 top-3 z-10 rounded-lg border border-amber-200/25 bg-black/55 px-3 py-1.5 backdrop-blur-sm [text-shadow:0_1px_6px_black]"
          style={{ opacity: incomingUiOpacity }}
          aria-label={`Empowered: ${player.name}`}
        >
          <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-amber-200">Empowered</p>
          <p className="text-sm font-semibold leading-tight text-white">{player.name}</p>
        </div>
      )}

      {/* Persistent Format Offer / Selection Panel — stays mounted at one fixed spot across all 3 beats */}
      {!thought && (
        <div
          style={{ ...panelStyle, opacity: panelOpacity }}
          className={`absolute z-10 rounded-2xl border border-white/15 bg-black/75 backdrop-blur-sm ${
            !compactPanel ? "px-5 py-4" : "px-3 py-2"
          }`}
        >
          <header className={beside ? (compactPanel ? "mb-1.5" : "mb-3") : "mb-1.5 text-center"}>
            <h2
              className={`font-semibold leading-tight text-white [text-wrap:balance] ${
                !compactPanel ? "text-xl lg:text-2xl" : "text-sm"
              }`}
            >
              {selectedFormatId ? "Format selected" : "The House offers two formats"}
            </h2>
            {available >= 300 && (
              <p className="mt-0.5 text-xs text-white/65">
                {selectedMetadata
                  ? `${player.name} chooses ${selectedMetadata.displayName}.`
                  : `${player.name} chooses the round format.`}
              </p>
            )}
          </header>
          <div role="group" aria-label="House format offer" className="grid grid-cols-2 gap-2 sm:gap-3">
            {offeredFormatIds.map((id) => {
              const metadata = formatPresentationMetadata(id);
              const cardState = !selectedFormatId
                ? "offered"
                : selectedFormatId === id
                  ? "selected"
                  : "unselected";
              const isSelected = cardState === "selected";
              const isUnselected = cardState === "unselected";
              return (
                <article
                  key={id}
                  data-format-card={id}
                  data-card-state={cardState}
                  data-selection-stage={selectedFormatId ? "choice_legible" : "offer"}
                  data-unselected-fade={isUnselected ? "deferred" : "not-applicable"}
                  aria-current={isSelected ? "true" : undefined}
                  className={`flex min-w-0 flex-col items-center justify-center rounded-xl border text-center transition-colors ${
                    !compactPanel ? "min-h-14 px-3 py-2.5" : "px-2 py-1.5"
                  } ${
                    isSelected
                      ? "border-cyan-200/80 bg-cyan-300/18 text-white ring-1 ring-cyan-200/40 shadow-[0_0_24px_rgba(103,232,249,0.2)]"
                      : isUnselected
                        ? "border-white/10 bg-white/[0.02] text-white/55 opacity-40"
                        : "border-white/20 bg-white/[0.05] text-white"
                  }`}
                >
                  {selectedFormatId && (
                    <p
                      className={`mb-0.5 text-[9px] font-semibold uppercase tracking-[0.16em] ${
                        isSelected ? "text-cyan-100" : "text-white/45"
                      }`}
                    >
                      {isSelected ? "Selected" : "Not selected"}
                    </p>
                  )}
                  <h3
                    className={`font-semibold leading-snug [overflow-wrap:anywhere] ${
                      !compactPanel ? "text-base lg:text-lg" : "text-xs"
                    }`}
                  >
                    {metadata.displayName}
                  </h3>
                </article>
              );
            })}
          </div>
        </div>
      )}

      {/* Beat 1 (and optional Beat 3) House narration — bottom-right on desktop, top above head on portrait */}
      {!thought && houseMessage && (
        <div className="absolute z-20 flex flex-col" style={{ ...houseStyle, opacity: incomingUiOpacity }}>
          <HouseMessage
            text={houseMessage.text}
            elapsedMs={houseMessage.elapsedMs}
            logoUrl={houseMessage.logoUrl}
            compact={available < 260}
          />
        </div>
      )}

      {/* Beat 2 Empowered player's format choice speech bubble — ALWAYS caret-anchored to the speaker's head */}
      {!thought && speech && speechMotion && speechMotion.speechOpacity > 0 && (
        <SpeechBubble
          speaker={player.name}
          caption="Format choice"
          text={speech.text}
          box={bubble}
          opacity={speechMotion.speechOpacity}
          typography={speechFit.typography}
          padding={speechFit.padding}
          headerStyle={speechFit.headerStyle}
          elapsedMs={
            speech.speechPresentation === "scene"
              ? speechReadingMs - SCENE_SPEECH_START_MS
              : soloPresentationMotion(speech.text, speechReadingMs).speechElapsedMs
          }
          tail={
            beside
              ? { side: "left", style: { top: tailTop - 8 } }
              : { side: geometry.above ? "bottom" : "top", style: { left: tailLeft - 8 } }
          }
        />
      )}

      <ThinkingFocusOverlay frame={frame} layout={focus} />
    </section>
  );
}
