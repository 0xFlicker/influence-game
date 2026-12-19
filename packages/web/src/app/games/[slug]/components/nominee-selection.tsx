"use client";

import {characterImageError} from "@/components/character/image-error";
import {validHeadRectangle, type HeadRectangle} from "@influence/engine/character-portrait";
import type {VisualSpeech} from "./visual-scene-view";
import type {SceneFrame} from "./visual-scene-layout";
import {TimedSpeech} from "./timed-speech";
import {soloPresentationMotion} from "./solo-presentation-timing";
import {FitPresentation} from "./fit-presentation";
import {useLayoutEffect, useRef, useState} from "react";
import {AgentAvatar} from "@/components/agent-avatar";
import type {GamePlayer} from "@/lib/api";
import {useSampledStage} from "@/components/watch/sampled-stage";
import {useSceneThinking} from "@/components/watch/watch-thinking";
import {thinkingFocus, ThinkingFocusOverlay} from "@/components/watch/thinking-focus";
import {INFLUENCE_ROOMS} from "./influence-rooms";
import {RoomBackdrop} from "./stage-backdrop";
import {chainCharacterHead} from "./safety-chain";

const DEFAULT_HEAD: HeadRectangle = {x: .38, y: .05, width: .24, height: .16};

export interface NomineeSelectionBeat {
  kind: "nominee-selection";
  chooser: GamePlayer & {fullBodyReferenceUrl?: string | null; headRectangle?: HeadRectangle};
  nominees: GamePlayer[];
  selectedId: string | null;
  speech?: VisualSpeech;
}

/** Deterministic fallback art box matching the CSS grid when layout has not settled (e.g., SSR/unit DOM). */
export function fallbackNomineeChooserArea(width: number, height: number): SceneFrame {
  if (width >= 640) {
    const padX = 24, padTop = 24, gap = 24, headerH = 52;
    const colWidth = Math.max(40, (width - padX * 2 - gap) / 2.4);
    return {left: padX, top: padTop + headerH, width: colWidth, height: Math.max(40, height - padTop - headerH)};
  }
  const padX = 16, padTop = 12, gap = 12, headerH = 44;
  const rowHeight = Math.max(40, (height - padTop - gap) / 2);
  return {left: padX, top: padTop + headerH, width: Math.max(40, width - padX * 2), height: Math.max(40, rowHeight - headerH)};
}

function measureRelativeArea(root: HTMLElement, target: HTMLElement, width: number, height: number): SceneFrame {
  const clientWidth = target.clientWidth;
  const clientHeight = target.clientHeight;
  if (clientWidth <= 0 || clientHeight <= 0 || (clientWidth >= width && clientHeight >= height)) {
    return fallbackNomineeChooserArea(width, height);
  }
  let left = 0, top = 0;
  let current: HTMLElement | null = target;
  while (current && current !== root) {
    left += current.offsetLeft;
    top += current.offsetTop;
    current = current.offsetParent instanceof HTMLElement ? current.offsetParent : null;
  }
  if (current !== root) return fallbackNomineeChooserArea(width, height);
  return {left, top, width: clientWidth, height: clientHeight};
}

/** Existing art only. Selection is a recorded decision, never a random animation result. */
export function NomineeSelection({beat, elapsedMs, reducedMotion = false, controlsInset = 0}: {
  beat: NomineeSelectionBeat; elapsedMs: number; reducedMotion?: boolean; controlsInset?: number;
}) {
  const sampled = useSampledStage();
  const [failedBody, setFailedBody] = useState<string | null>(null);
  const [loaded, setLoaded] = useState({source: "", width: 0, height: 0});
  const thought = useSceneThinking();
  const body = beat.chooser.fullBodyReferenceUrl;
  const activeBody = body && body !== failedBody ? body : null;
  const marked = !thought && beat.selectedId !== null && (reducedMotion || elapsedMs >= 650);
  const eliminated = marked && (reducedMotion || elapsedMs >= 1600);
  const exitProgress = reducedMotion ? 1 : Math.max(0, Math.min(1, (elapsedMs - 1000) / 600));
  const motion = soloPresentationMotion(beat.speech?.text ?? "", elapsedMs, false, reducedMotion);
  const selected = beat.nominees.find(player => player.id === beat.selectedId);

  const frame = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const artRef = useRef<HTMLDivElement>(null);
  const avatarRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({width: 0, height: 0});
  const [area, setArea] = useState<SceneFrame>({left: 0, top: 0, width: 0, height: 0});
  const [avatarSize, setAvatarSize] = useState({width: 128, height: 128});

  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => setSize(previous => previous.width === element.clientWidth && previous.height === element.clientHeight
      ? previous : {width: element.clientWidth, height: element.clientHeight});
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const stageAvailable = Math.max(0, size.height - controlsInset);
  useLayoutEffect(() => {
    const root = stageRef.current;
    const target = artRef.current;
    if (!root || !target || size.width <= 0 || stageAvailable <= 0) return;
    // Measure untransformed offset/client dimensions so camera zoom never feeds back into its own target.
    const next = measureRelativeArea(root, target, size.width, stageAvailable);
    setArea(previous => previous.left === next.left && previous.top === next.top && previous.width === next.width && previous.height === next.height
      ? previous : next);
    if (!activeBody && avatarRef.current) {
      const w = avatarRef.current.offsetWidth || 128;
      const h = avatarRef.current.offsetHeight || 128;
      const clampedW = Math.min(next.width, w);
      const clampedH = Math.min(next.height, h);
      setAvatarSize(previous => previous.width === clampedW && previous.height === clampedH ? previous : {width: clampedW, height: clampedH});
    }
  }, [size.width, stageAvailable, activeBody, beat.chooser.id, beat.chooser.name]);

  const sampledDims = activeBody ? sampled?.images[activeBody] : undefined;
  const imageWidth = activeBody
    ? (loaded.source === activeBody && loaded.width > 0 ? loaded.width : sampledDims?.width ?? 2)
    : avatarSize.width;
  const imageHeight = activeBody
    ? (loaded.source === activeBody && loaded.height > 0 ? loaded.height : sampledDims?.height ?? 3)
    : avatarSize.height;
  const head = validHeadRectangle(beat.chooser.headRectangle) ? beat.chooser.headRectangle : DEFAULT_HEAD;
  const effectiveArea = area.width > 0 && area.height > 0 ? area : fallbackNomineeChooserArea(size.width, stageAvailable);
  const face = chainCharacterHead(effectiveArea, {width: imageWidth, height: imageHeight}, Boolean(activeBody), head);
  const focus = thinkingFocus(size.width, stageAvailable, face, thought?.focus ?? 0, !activeBody, reducedMotion, undefined, true);

  return <section ref={frame} data-nominee-selection className="relative min-h-0 w-full flex-1 overflow-hidden bg-black text-white">
    <div data-thinking-camera className="absolute inset-0" style={focus.backgroundStyle}>
      <RoomBackdrop source={INFLUENCE_ROOMS.council} />
      <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-black/50" />
      <div data-thinking-foreground className="absolute inset-0" style={focus.relativeForegroundStyle}>
        <div ref={stageRef} style={{bottom: controlsInset}} className="absolute inset-x-0 top-0 grid grid-rows-[minmax(0,1fr)_minmax(0,1fr)] gap-3 px-4 pt-3 pb-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] sm:grid-rows-1 sm:gap-6 sm:px-6 sm:pt-6 sm:pb-0">
          <div className="relative flex min-h-0 flex-col items-center justify-end overflow-hidden">
            <div className="mb-2 shrink-0 text-center" style={{opacity: thought ? Math.max(0, 1 - thought.focus) : 1}}>
              <p className="text-base font-semibold leading-tight text-white sm:text-lg">{beat.chooser.name}</p>
              <p className="text-[10px] uppercase tracking-widest text-amber-200 sm:text-xs">Empowered · deciding vote</p>
            </div>
            <div ref={artRef} data-nominee-chooser-art className="relative min-h-0 w-full flex-1">
              {activeBody ?
                /* eslint-disable-next-line @next/next/no-img-element -- frozen character art with portrait fallback */
                <img
                  data-nominee-chooser-body
                  src={activeBody}
                  alt={beat.chooser.name}
                  onLoad={event => {
                    setLoaded({source: activeBody, width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight});
                  }}
                  onError={event => void characterImageError(event, () => setFailedBody(activeBody))}
                  className="absolute inset-0 h-full w-full object-contain object-bottom drop-shadow-[0_12px_12px_rgba(0,0,0,0.5)]"
                />
                : <div className="absolute inset-0 flex items-center justify-center"><div ref={avatarRef}><AgentAvatar {...beat.chooser} size="32" /></div></div>}
            </div>
            {!thought && beat.speech && motion.speechOpacity > 0 && <blockquote data-speech-bubble className="absolute bottom-4 left-2 right-2 flex h-[44%] min-h-0 flex-col rounded-2xl border-2 border-white/60 bg-black/90 p-3 text-white sm:bottom-6 sm:h-[40%] sm:p-4" style={{opacity: motion.speechOpacity}}><TimedSpeech advancePart="speech" text={beat.speech.text} elapsedMs={motion.speechElapsedMs} /></blockquote>}
          </div>
          <FitPresentation enabled>
            <header><p className="text-xs uppercase tracking-[.2em] text-amber-200">The nominee pool</p>
              <h2 className="mt-2 text-xl font-semibold text-white sm:text-2xl">{marked && selected ? `${selected.name} is chosen` : `${beat.chooser.name} chooses who leaves`}</h2>
              <p className="mt-1 text-xs text-white/60">{marked ? "The deciding vote" : "These players qualify under this round’s rules."}</p>
            </header>
            <ul className="mt-3 grid gap-3" style={{gridTemplateColumns: `repeat(${Math.min(3, beat.nominees.length)}, minmax(0, 1fr))`}}>
              {beat.nominees.map(player => {
                const chosen = marked && player.id === beat.selectedId;
                return <li key={player.id} data-nominee={player.id} data-selected={chosen} data-eliminated={chosen && eliminated}
                  className={`flex min-w-0 flex-col items-center gap-2 rounded-xl border p-3 ${chosen ? "border-red-400 bg-red-950/60" : "border-white/15 bg-white/5"}`}>
                  <div className="relative" style={{opacity: chosen ? 1 - .6 * exitProgress : 1, transform: chosen ? `scale(${1 - .06 * exitProgress})` : "none"}}>
                    <AgentAvatar {...player} size="16" />
                    {chosen && <span style={{opacity: exitProgress, transform: `scale(${.75 + .25 * exitProgress})`}} aria-label={eliminated ? "Eliminated" : "Selected"} className="absolute inset-0 flex items-center justify-center text-6xl font-light text-red-400">×</span>}
                  </div>
                  <span className="max-w-full truncate text-center text-sm font-semibold text-white" title={player.name}>{player.name}</span>
                  <span className={`text-[10px] uppercase tracking-wider ${chosen ? "text-red-300" : "text-amber-100"}`}>{chosen && eliminated ? "Out" : chosen ? "Chosen" : "Nominee"}</span>
                </li>;
              })}
            </ul>
          </FitPresentation>
        </div>
      </div>
    </div>
    <ThinkingFocusOverlay frame={frame} layout={focus} />
  </section>;
}
