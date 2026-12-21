"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { HeadRectangle } from "@influence/engine/character-portrait";
import { getFormatRegistration } from "@influence/engine/format-rules";
import { resolveAgentAvatarUrl } from "@/components/agent-avatar";
import { characterImageError } from "@/components/character/image-error";
import { HouseMessage } from "@/components/watch/house-message";
import { useSampledStage } from "@/components/watch/sampled-stage";
import { stageDissolveProgress } from "@/components/watch/stage-dissolve";
import { INFLUENCE_ROOMS } from "./influence-rooms";
import { layoutSoloPresentation } from "./solo-presentation-layout";
import { RoomBackdrop } from "./stage-backdrop";
import backdropStyles from "./stage-backdrop.module.css";
import type { FormatPresentationRosterPlayer, FormatResolutionPresentation } from "./types";

export interface EliminationHouseMessage {
  text: string;
  elapsedMs: number;
  logoUrl?: string;
}

export interface EliminationCardContent {
  eyebrow: string;
  headline: string;
  facts: readonly string[];
  dataFormatCue?: string;
  dataResolutionKind?: string;
}

/** Build structured fact lines for a format elimination from accepted resolution metadata only. */
export function formatEliminationFactLines(
  resolution: FormatResolutionPresentation | null | undefined,
  playerId: string,
): string[] {
  if (!resolution) return [];
  const aggregate = resolution.aggregate;
  const facts = aggregate.capability === "sealed_elim" || aggregate.capability === "two_names"
    ? aggregate.totals[playerId] === undefined ? "Vote total unavailable" : `${aggregate.totals[playerId]} votes`
    : aggregate.capability === "sealed_polarity"
      ? aggregate.nets[playerId] === undefined ? "Totals unavailable" : `${aggregate.savesReceived[playerId]} saves · ${aggregate.eliminateReceived[playerId]} exits · net ${aggregate.nets[playerId]}`
      : aggregate.vulnerablePlayerIds.length === 1 ? "Automatic exit · no final ballot"
        : aggregate.voteTotals[playerId] === undefined ? "Vote total unavailable" : `${aggregate.voteTotals[playerId]} final votes`;
  const registration = getFormatRegistration(resolution.formatId);
  const rule = registration.capability === "sealed_elim"
    ? registration.presentation.scoring === "highest_even" && aggregate.capability === "sealed_elim" && Object.values(aggregate.totals).every((total) => total % 2 !== 0)
      ? "All totals odd · Empowered chooses"
      : { highest_total: "Highest total exits", fewest_positive: "Fewest positive votes exits", highest_even: "Highest qualifying even total exits" }[registration.presentation.scoring]
    : aggregate.capability === "sealed_polarity"
      ? "Lowest net score exits"
      : aggregate.capability === "two_names"
        ? "Higher nominee total exits"
        : "Final vulnerable vote";
  return [facts, rule, ...(resolution.tiebreakerId ? ["Resolved by a deciding vote"] : [])];
}

/**
 * Shared bottom-anchored voting results & optional House summary card positioned
 * over the exiting player's feet. Reused verbatim by the outgoing fade-away handoff
 * into Farewell thinking/speech so there is zero layout jump across beats.
 */
export function EliminationOverlayCard({
  eyebrow,
  headline,
  facts = [],
  houseMessage = null,
  controlsInset = 0,
  opacity = 1,
  stageHeight = 720,
  pointerEventsNone = false,
  dataFormatCue,
  dataResolutionKind,
}: {
  eyebrow: string;
  headline: string;
  facts?: readonly string[];
  houseMessage?: EliminationHouseMessage | null;
  controlsInset?: number;
  opacity?: number;
  stageHeight?: number;
  pointerEventsNone?: boolean;
  dataFormatCue?: string;
  dataResolutionKind?: string;
}) {
  if (opacity <= 0) return null;
  const available = Math.max(0, stageHeight - controlsInset);
  const compactShort = available > 0 && available < 320;
  const houseHeight = compactShort
    ? 58
    : Math.max(76, Math.min(136, Math.round(available * 0.2)));

  return (
    <div
      data-elimination-overlay
      data-format-cue={dataFormatCue}
      data-resolution-kind={dataResolutionKind}
      aria-hidden={pointerEventsNone || undefined}
      className={`${pointerEventsNone ? "pointer-events-none" : ""} absolute inset-x-0 z-20 flex justify-center px-3 sm:px-6`}
      style={{
        bottom: controlsInset + (compactShort ? 6 : 12),
        opacity,
      }}
    >
      <div className={`flex w-full max-w-3xl flex-col ${houseMessage ? (compactShort ? "gap-3" : "gap-4") : "gap-1.5"}`}>
        {houseMessage ? (
          <>
            <div
              data-elimination-results-card
              className={`rounded-xl border border-rose-300/25 bg-black/80 text-center text-white shadow-xl backdrop-blur-sm ${
                compactShort ? "px-2.5 py-1" : "px-4 py-2"
              }`}
            >
              <div className="flex flex-wrap items-baseline justify-center gap-x-2 gap-y-0.5">
                <span className="text-[10px] font-semibold uppercase tracking-[0.2em] text-rose-200/80">
                  {eyebrow}
                </span>
                <h2
                  className={`font-semibold leading-tight text-white [overflow-wrap:anywhere] ${
                    compactShort ? "text-xs" : "text-sm sm:text-base"
                  }`}
                >
                  {headline}
                </h2>
              </div>
              {facts.length > 0 && (
                <p
                  className={`mt-0.5 text-white/75 [overflow-wrap:anywhere] ${
                    compactShort ? "text-[10px] leading-tight" : "text-xs"
                  }`}
                >
                  {facts.join(" · ")}
                </p>
              )}
            </div>
            <div className="w-full shrink-0" style={{ height: houseHeight }}>
              <HouseMessage
                text={houseMessage.text}
                elapsedMs={houseMessage.elapsedMs}
                logoUrl={houseMessage.logoUrl}
                compact={compactShort}
              />
            </div>
          </>
        ) : (
          <div
            data-elimination-results-card
            className={`rounded-2xl border border-rose-300/30 bg-black/80 text-center text-white shadow-2xl backdrop-blur-sm ${
              compactShort ? "px-3 py-1.5" : "px-4 py-3 sm:px-6 sm:py-3.5"
            }`}
          >
            <p className="text-[10px] font-semibold uppercase tracking-[0.24em] text-rose-200/80">
              {eyebrow}
            </p>
            <h2
              className={`mt-1 font-semibold leading-tight text-white [overflow-wrap:anywhere] ${
                compactShort ? "text-base" : "text-xl sm:text-2xl"
              }`}
            >
              {headline}
            </h2>
            {facts.length > 0 && (
              <p
                className={`mt-1.5 text-white/80 [overflow-wrap:anywhere] ${
                  compactShort ? "text-xs leading-tight" : "text-xs sm:text-sm"
                }`}
              >
                {facts.join(" · ")}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Full-body exit announcement and post-farewell exited House result stage.
 * Uses the exact same `layoutSoloPresentation` geometry as `SoloPresentation`
 * (Farewell thinking & final speech) so the exiting player never changes size
 * or position across announcement -> thinking -> final speech -> post-farewell summary.
 */
export function EliminationStage({
  player,
  eyebrow,
  headline,
  facts = [],
  houseMessage = null,
  exited = false,
  animateExitFromColor = false,
  elapsedMs = 0,
  paused = false,
  reducedMotion = false,
  controlsInset = 0,
  backgroundUrl = INFLUENCE_ROOMS.council,
  dataFormatCue,
  dataResolutionKind,
  onReadyChange,
}: {
  player: Omit<FormatPresentationRosterPlayer, "avatarUrl" | "personaKey"> & {
    avatarUrl?: string | null;
    personaKey?: string | null;
    headRectangle?: HeadRectangle;
  };
  eyebrow: string;
  headline: string;
  facts?: readonly string[];
  houseMessage?: EliminationHouseMessage | null;
  /** Post-farewell / final House summary beat: desaturate and gently dim the exited player. */
  exited?: boolean;
  /** Smoothly animate color -> grayscale and bottom card fade-in when immediately following Farewell. */
  animateExitFromColor?: boolean;
  elapsedMs?: number;
  paused?: boolean;
  reducedMotion?: boolean;
  controlsInset?: number;
  backgroundUrl?: string;
  dataFormatCue?: string;
  dataResolutionKind?: string;
  onReadyChange?: (ready: boolean) => void;
}) {
  const sampled = useSampledStage();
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

  useLayoutEffect(() => {
    onReadyChange?.(imageKnown);
  }, [imageKnown, onReadyChange]);

  useEffect(() => {
    if (!source) onReadyChange?.(true);
  }, [source, onReadyChange]);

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
    imageWidth,
    imageHeight,
    Boolean(fullBody),
    controlsInset,
    440,
    player.headRectangle,
    true,
    false,
    0,
    "centered",
  );

  const exitProgress = !exited
    ? 0
    : animateExitFromColor
      ? stageDissolveProgress(elapsedMs, paused, reducedMotion)
      : 1;
  const cardOpacity = exited && animateExitFromColor ? exitProgress : 1;
  const filter = exitProgress > 0
    ? `grayscale(${exitProgress}) brightness(${1 - 0.25 * exitProgress}) contrast(${1 - 0.05 * exitProgress})`
    : undefined;

  return (
    <section
      ref={frame}
      data-result-stage
      data-elimination-stage
      data-elimination-player={player.id}
      data-elimination-exited={exited ? "true" : "false"}
      data-solo-image={fullBody ? "full-body" : "portrait"}
      aria-label={headline}
      className="relative min-h-0 w-full flex-1 overflow-hidden bg-black text-white"
    >
      <RoomBackdrop source={backgroundUrl} resilient />
      {/* eslint-disable-next-line @next/next/no-img-element -- frozen match character art matching SoloPresentation coordinates */}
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
          fullBody
            ? `object-contain ${backdropStyles.featheredBody} drop-shadow-[0_12px_12px_rgba(0,0,0,0.5)]`
            : "rounded-full object-cover shadow-2xl ring-1 ring-white/30"
        }`}
        style={{ ...geometry.image, ...(filter ? { filter } : {}) }}
      />
      <EliminationOverlayCard
        eyebrow={eyebrow}
        headline={headline}
        facts={facts}
        houseMessage={houseMessage}
        controlsInset={controlsInset}
        opacity={cardOpacity}
        stageHeight={size.height > 0 ? size.height : 720}
        dataFormatCue={dataFormatCue}
        dataResolutionKind={dataResolutionKind}
      />
    </section>
  );
}
