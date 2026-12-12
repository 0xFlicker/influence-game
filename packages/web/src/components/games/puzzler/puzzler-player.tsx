"use client";
import { useEffect, useMemo, useState, useRef, type Ref } from "react";
import { Player, type PlayerRef } from "@remotion/player";
import {useMergeRefs} from "@floating-ui/react";
import type { PuzzlerSource } from "../../../lib/puzzler-api";
import { resolveApiUrl } from "../../../lib/api";
import { puzzlerRendererPath } from "../../../lib/puzzler-replay-paths";
import { loadPuzzlerRenderer, type PuzzlerRenderer } from "./load-renderer";
import { PuzzlerMovie, type PuzzlerMovieProps } from "./puzzler-movie";
import {WatchTransport} from "../../watch/watch-transport";
import {usePlayerFullscreen} from "../../watch/use-player-fullscreen";
import {useWatchKeyboard} from "../../watch/use-watch-keyboard";
import type {WatchTimeline} from "../../watch/use-watch-timeline";
import type { SceneTimeline } from "./scene-timing";

// Preserve exact movie-frame boundaries after the millisecond round trip.
const startFrame = (milliseconds: number) => Math.ceil(milliseconds * .03 - 1e-7);

function ControlledPuzzler({timeline, inputProps, playerRef, controls, initialFrame}: {
  timeline: SceneTimeline; inputProps: PuzzlerMovieProps; playerRef?: Ref<PlayerRef>; controls: boolean; initialFrame: number;
}) {
  const frame = useRef<HTMLDivElement>(null), fullscreen = usePlayerFullscreen(frame);
  const player = useRef<PlayerRef | null>(null), ref = useMergeRefs([player, playerRef]);
  const [playing, setPlaying] = useState(false), [muted, setMuted] = useState(false), [speed, setSpeed] = useState(1), [cursor, setCursor] = useState(0), [ended, setEnded] = useState(false);
  const frameCount = Math.max(1, Math.ceil(timeline.durationMs * .03));
  const sceneStarts = useMemo(() => timeline.pages.filter((page, index) => !index || page.momentId !== timeline.pages[index - 1]!.momentId).map(page => startFrame(page.startMs)), [timeline]);
  const clock = useMemo<WatchTimeline>(() => ({fps: 30, frameCount, getFrame: () => player.current?.getCurrentFrame() ?? 0,
    subscribe: sample => { const host = player.current; if (!host) return () => undefined; host.addEventListener("frameupdate", sample); return () => host.removeEventListener("frameupdate", sample); },
    target: value => {const index = timeline.pages.findIndex(page => startFrame(page.endMs) > value); const page = timeline.pages[index]; return page ? {key: page.momentId, index, elapsedMs: Math.max(0, value / .03 - page.startMs)} : null;},
  }), [frameCount, timeline]);
  useEffect(() => {
    const host = player.current; if (!host) return;
    const update = () => {setMuted(host.isMuted()); setCursor(Math.max(0, sceneStarts.findLastIndex(start => start <= host.getCurrentFrame())));};
    const started = () => {setPlaying(true); setEnded(false);}, stopped = () => setPlaying(false);
    const finished = () => {setPlaying(false); setEnded(true); update();};
    host.addEventListener("frameupdate", update); host.addEventListener("play", started); host.addEventListener("pause", stopped); host.addEventListener("ended", finished); host.addEventListener("mutechange", update);
    update();
    return () => {host.removeEventListener("frameupdate", update); host.removeEventListener("play", started); host.removeEventListener("pause", stopped); host.removeEventListener("ended", finished); host.removeEventListener("mutechange", update);};
  }, [sceneStarts, frameCount]);
  const seek = (value: number) => {setEnded(false); player.current?.seekTo(Math.max(0, Math.min(frameCount - 1, Math.round(value))));};
  const adjacent = (direction: number) => seek(sceneStarts[Math.max(0, Math.min(sceneStarts.length - 1, cursor + direction))] ?? 0);
  const toggle = () => {
    const host = player.current; if (!host) return;
    if (host.isPlaying()) host.pause();
    else {if (ended || host.getCurrentFrame() >= frameCount - 1) host.seekTo(0); setEnded(false); host.play();}
  };
  const advance = () => {
    const next = timeline.pages.find(page => startFrame(page.startMs) > (player.current?.getCurrentFrame() ?? 0));
    seek(next ? startFrame(next.startMs) : frameCount - 1);
  };
  const back = () => {
    const currentFrame = player.current?.getCurrentFrame() ?? 0;
    const currentPage = timeline.pages.findLastIndex(page => startFrame(page.startMs) <= currentFrame);
    seek(startFrame(timeline.pages[Math.max(0, currentPage - 1)]?.startMs ?? 0));
  };
  useWatchKeyboard({toggle, advance, back, previousChapter: () => adjacent(-1), nextChapter: () => adjacent(1), speed: setSpeed}, controls);
  return <div ref={frame} data-puzzler-player data-player-fullscreen={fullscreen.fullscreen || undefined} data-player-theater={fullscreen.theater || undefined} className="min-w-0 bg-black text-white" style={{display: "flex", flexDirection: "column", ...(fullscreen.expanded ? {position: "fixed", inset: 0, width: "100vw", height: "100dvh", maxWidth: "none", maxHeight: "none", margin: 0, padding: 0, border: 0, zIndex: 1000} : {})}}>
    <div data-puzzler-picture onClick={controls ? advance : undefined} style={{minHeight: 0, ...(fullscreen.expanded ? {flex: "1 1 auto"} : {})}}>
      <Player ref={ref} component={PuzzlerMovie} inputProps={inputProps} compositionWidth={timeline.width} compositionHeight={timeline.height} fps={30} durationInFrames={frameCount} initialFrame={Math.min(initialFrame, frameCount - 1)} controls={false} clickToPlay={false} moveToBeginningWhenEnded={false} playbackRate={speed} style={{width: "100%", ...(fullscreen.expanded ? {height: "100%"} : {aspectRatio: `${timeline.width}/${timeline.height}`})}} acknowledgeRemotionLicense />
    </div>
    {controls && <div data-replay-controls style={{flexShrink: 0}} className="border-t border-white/10 bg-black/90 px-1 py-2 sm:px-3">
      <WatchTransport theater={fullscreen.theater} theaterButton={fullscreen.theaterButton} toggleTheater={fullscreen.toggleTheater} fullscreen={fullscreen.fullscreen} fullscreenButton={fullscreen.button} toggleFullscreen={fullscreen.toggle} fullscreenError={fullscreen.error}
        audio={{muted, onMute: () => muted ? player.current?.unmute() : player.current?.mute()}} isPlaying={playing} togglePlay={toggle} speed={speed} onSpeed={setSpeed}
        goToBeginning={() => seek(0)} goToPrevScene={() => adjacent(-1)} onSeek={seek} goToNextScene={() => adjacent(1)} goToEnd={() => seek(frameCount - 1)} timeline={clock} live={false} cursor={cursor} count={sceneStarts.length} />
    </div>}
  </div>;
}

export function PuzzlerPlayer({ source, selectedIds, width: requestedWidth, height: requestedHeight, playerRef, controls = true, onGeometry, onMoment, initialFrame = 0 }: {
  source: PuzzlerSource; selectedIds?: string[]; width?: number; height?: number; playerRef?: Ref<PlayerRef>; controls?: boolean;
  onGeometry?: (geometry: { width: number; height: number }) => void;
  onMoment?: PuzzlerMovieProps["onMoment"]; initialFrame?: number;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState({ width: 1280, height: 720 });
  useEffect(() => {
    const target = container.current; if (!target || requestedWidth && requestedHeight) return;
    const measure = () => {
      const width = Math.max(240, Math.floor(target.getBoundingClientRect().width / 2) * 2);
      const height = Math.max(200, Math.floor(Math.min(window.innerHeight * .8, width >= 600 ? width * 9 / 16 : 700) / 2) * 2);
      setGeometry(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    const observer = new ResizeObserver(measure); observer.observe(target); window.addEventListener("resize", measure);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, [requestedWidth, requestedHeight]);
  const width = requestedWidth ?? geometry.width, height = requestedHeight ?? geometry.height;
  useEffect(() => { onGeometry?.({ width, height }); }, [onGeometry, width, height]);
  const [loaded, setLoaded] = useState<{identity: string; renderer: PuzzlerRenderer} | null>(null);
  const [failure, setFailure] = useState<{identity: string; message: string} | null>(null);
  const rendererUrl = resolveApiUrl(puzzlerRendererPath(source.gameId));
  const identity = `${rendererUrl}:${source.rendererDigest}`;
  const renderer = loaded?.identity === identity ? loaded.renderer : null;
  const error = failure?.identity === identity ? failure.message : null;
  useEffect(() => {
    let active = true;
    loadPuzzlerRenderer(rendererUrl, source.rendererDigest).then(value => { if (active) { setLoaded({identity, renderer: value}); setFailure(null); } }, cause => { if (active) setFailure({identity, message: cause instanceof Error ? cause.message : "Renderer unavailable"}); });
    return () => { active = false; };
  }, [rendererUrl, source.rendererDigest, identity]);
  const cutSource = useMemo(() => selectedIds ? { ...source, moments: source.moments.filter(moment => selectedIds.includes(moment.id)) } : source, [source, selectedIds]);
  const timeline = useMemo(() => renderer && renderer.preparePuzzlerTimeline(cutSource, width, height), [renderer, cutSource, width, height]);
  const inputProps = useMemo(() => ({ source: cutSource, rendererUrl, rendererDigest: source.rendererDigest, onMoment }), [cutSource, source.rendererDigest, rendererUrl, onMoment]);
  const content = error ? <p role="alert" className="p-6 text-red-200">{error}</p> : !timeline ? <p role="status" className="p-6 text-white/60">Preparing the saved game picture…</p> : !timeline.pages.length ? <p className="p-6 text-white/60">Choose at least one accepted moment to preview.</p> : <ControlledPuzzler key={`${source.sourceDigest}:${selectedIds?.join(",") ?? "all"}`} timeline={timeline} inputProps={inputProps} playerRef={playerRef} controls={controls} initialFrame={initialFrame} />;
  return <div ref={container} className="w-full">{content}</div>;
}
