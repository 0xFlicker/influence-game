"use client";
import type {ReplayShareState} from "@/lib/replay-share";
import {useWatchAnalytics} from "@/components/watch/use-watch-analytics";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import type {WerewolfAudience} from "@influence/engine/werewolf/observation";
import type {WerewolfWatchWindow} from "@influence/engine/werewolf/watch-contract";
import {ApiError} from "@/lib/api";
import {getWerewolfWatch, getWerewolfWatchPosition} from "@/lib/werewolf-api";
import {useWatchDirector} from "@/components/watch/use-watch-director";
import {werewolfMusic} from "./werewolf-music";
import {contiguousWerewolfWindows, consumedSilentTail, werewolfCues, werewolfMomentCues, werewolfScrubStops} from "./werewolf-watch-model";

import {isOpeningCue, werewolfOpening, werewolfPlaybackPolicy, type WerewolfOpeningCue, type WerewolfPlaybackCue} from "./werewolf-opening";
import type {InitialWatchResumeDecision} from "@/lib/watch-progress";

/** One mounted session per game. Cached head data is never the active snapshot. */
export function useWerewolfWatch(slug: string, initialAudience: WerewolfAudience, cutoff: string, startCursor?: number, title?: string, shared?:ReplayShareState, anonymous = false, initiallyPaused = false, startStep?: number, startCue?: string, initialWatchDecision?: InitialWatchResumeDecision, initialThinking = false) {
  const [audience, setAudience] = useState(initialAudience);
  const bootCursor = useRef(startCursor).current;
  const bootStep = useRef(startStep).current;
  const bootCue = useRef(startCue).current;
  const bootThinking = useRef(initialThinking).current;
  const clock = useWatchDirector(werewolfPlaybackPolicy);
  const {director} = clock;
  const opening = useRef<WerewolfOpeningCue[]>([]);
  const frozenTitle = useRef(title);
  const firstPlayable = useRef<number | null>(null);
  const withOpening = useCallback((cues: WerewolfPlaybackCue[]) => [...opening.current, ...cues], []);
  const momentOf = (cue: WerewolfPlaybackCue | null) => cue && !isOpeningCue(cue) ? cue.moment : null;
  const windows = useRef(new Map<number, WerewolfWatchWindow>());
  const [data, setData] = useState<WerewolfWatchWindow | null>(null);
  const getWatchId = useWatchAnalytics(director, slug, "werewolf", anonymous || !data ? null : ["in_progress", "suspended"].includes(data.status) ? "live" : "replay");
  const [error, setError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(true);
  const [tail, setTail] = useState<WerewolfWatchWindow["moments"][number] | null>(null);
  const [follow, setFollow] = useState(!initiallyPaused);
  const request = useRef<AbortController | null>(null);
  const switching = useRef(false);
  const intent = useRef(0);
  const target = useRef(startCursor ?? 1);
  const playIntent = useRef(!initiallyPaused);
  const awaitingInitialCue = useRef(true);
  const [revision, setRevision] = useState(0);
  const [navigationRevision, setNavigationRevision] = useState(0);
  const openingPreloads = useRef(new Map<string, HTMLImageElement>());
  useEffect(() => {
    for (const cue of opening.current) {
      const src = cue.opening.player?.imageUrl;
      if (src && !openingPreloads.current.has(src)) {const image = document.createElement("img"); image.src = src; openingPreloads.current.set(src, image);}
    }
  }, [revision]);
  const commitWindow = useCallback((value: WerewolfWatchWindow, active: number) => {
    // Validate overlaps before replacing a refreshed window.
    werewolfCues([...windows.current.values(), value]);
    windows.current.set(value.fromCursor, value);
    const anchor = momentOf(director.getActiveCue())?.cursor;
    const pinned = anchor === undefined ? null : Math.floor((anchor - 1) / 32) * 32 + 1;
    const keys = [...windows.current.keys()].sort((a,b) => a === pinned ? -1 : b === pinned ? 1 : Math.abs(a-active) - Math.abs(b-active));
    for (const key of keys.slice(3)) windows.current.delete(key);
    setData(value); setRevision(n => n + 1);
  }, [director]);
  const seek = useCallback(async (position: number, play = playIntent.current, previous = false, initial = false, step = 0, openingStep?: number, elapsedMs?: number, seekKey?: string, gracefulResume?: { cueKey: string | null; elapsedMs: number }) => {
    switching.current = false;
    playIntent.current = play;
    awaitingInitialCue.current = initial;
    target.current = position;
    setNavigationRevision(n => n + 1);
    const generation = ++intent.current;
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    director.pause(); setFollow(play); setPreparing(true); setError(null);
    try {
      let resolvedPosition = position;
      let resolvedGraceful = gracefulResume;
      let jumpingToLiveEdge = false;
      let prefetchedHead: WerewolfWatchWindow | null = null;
      if (
        initial
        && !shared
        && bootCursor === undefined
        && !bootCue
        && (initialWatchDecision?.kind === "session" || initialWatchDecision?.kind === "singleton")
      ) {
        const saved = initialWatchDecision.record;
        if (saved.audience && saved.audience !== audience && saved.cursor !== null) {
          try {
            const translated = await getWerewolfWatchPosition(
              slug,
              saved.audience,
              audience,
              saved.cursor,
              saved.cueKey ?? `${saved.gameId}:${saved.audience}:${saved.cursor}`,
              controller.signal,
              anonymous,
            );
            if (controller.signal.aborted || generation !== intent.current) return;
            if (translated.cursor) {
              resolvedPosition = translated.cursor;
              resolvedGraceful = {
                cueKey: translated.key ?? null,
                elapsedMs: translated.exact ? saved.elapsedMs : 0,
              };
            }
          } catch {
            // Fall back cleanly to start if cross-audience translation fails.
          }
        } else if (saved.cursor !== null || saved.cueKey) {
          resolvedPosition = saved.cursor ?? 1;
          resolvedGraceful = { cueKey: saved.cueKey, elapsedMs: saved.elapsedMs };
        }
      } else if (
        initial
        && !shared
        && bootCursor === undefined
        && !bootCue
        && initialWatchDecision?.kind === "live_edge"
      ) {
        const head = await getWerewolfWatch(slug, audience, 1, controller.signal, cutoff, anonymous);
        if (controller.signal.aborted || generation !== intent.current) return;
        prefetchedHead = head;
        opening.current = werewolfOpening(head, frozenTitle.current);
        firstPlayable.current ??= werewolfCues([head])[0]?.moment.cursor ?? null;
        commitWindow(head, head.latestCursor || 1);
        if (head.status === "in_progress" && head.latestCursor > 1) {
          resolvedPosition = head.latestCursor;
          jumpingToLiveEdge = true;
        }
      }
      if (!opening.current.length && resolvedPosition > 32) {
        const head = await getWerewolfWatch(slug, audience, 1, controller.signal, cutoff, anonymous);
        if (controller.signal.aborted || generation !== intent.current) return;
        opening.current = werewolfOpening(head, frozenTitle.current);
        commitWindow(head, resolvedPosition);
      }
      const effectivePrevious = previous || jumpingToLiveEdge;
      let next = Math.max(1, resolvedPosition), window: WerewolfWatchWindow;
      for (;;) {
        const start = Math.floor((next - 1) / 32) * 32 + 1;
        window = start === 1 && prefetchedHead
          ? prefetchedHead
          : await getWerewolfWatch(slug, audience, start, controller.signal, cutoff, anonymous);
        prefetchedHead = null;
        if (controller.signal.aborted || generation !== intent.current) return;
        if (initial && bootCursor !== undefined && bootCursor > window.latestCursor) throw new Error("This replay moment is not available.");
        if (next > window.latestCursor && window.latestCursor > 0) { next = window.latestCursor; continue; }
        commitWindow(window, next);
        if (!opening.current.length && window.fromCursor === 1) opening.current = werewolfOpening(window, frozenTitle.current);
        if (resolvedPosition === 1) firstPlayable.current ??= werewolfCues([window])[0]?.moment.cursor ?? null;
        const cues = werewolfCues(contiguousWerewolfWindows([...windows.current.values()], next));
        const selected = effectivePrevious ? cues.findLastIndex(cue => cue.moment.cursor <= next) : cues.findIndex(cue => cue.moment.cursor >= next);
        if (selected >= 0) {
          awaitingInitialCue.current = false;
          const offset = Math.min(step, cues.filter(cue => cue.moment.cursor === cues[selected]!.moment.cursor).length - 1);
          director.load(withOpening(cues));
          const isResumingSaved = Boolean(initial && resolvedGraceful);
          const bypassOpening = isResumingSaved || jumpingToLiveEdge;
          director.seek(openingStep !== undefined ? Math.max(0, Math.min(opening.current.length - 1, openingStep)) :
            initial && bootCursor === undefined && !bypassOpening ? 0 : opening.current.length + selected + offset, initial && bootCursor === undefined && !bypassOpening || openingStep === 0 && play ? 0 : undefined);
          if (elapsedMs !== undefined) {
            const exact = seekKey ? director.getSnapshot().cueKeys.indexOf(seekKey) : director.getSnapshot().cursor;
            if (exact < 0) throw new Error("This replay frame is no longer available.");
            director.seekTimeline(exact, elapsedMs);
          }
          if (initial && shared) {
            const exact = shared.cue ? director.getSnapshot().cueKeys.indexOf(shared.cue) : director.getSnapshot().cursor;
            if (exact < 0) throw new Error("This replay moment is no longer available.");
            director.setSpeed(shared.speed);
            director.setThinkingEnabled(audience === "omniscient" && shared.thinking);
            director.seekTimeline(exact, shared.time * 1000, audience === "omniscient" && shared.thinking);
          } else if (initial && bootCue) {
            const exact = director.getSnapshot().cueKeys.indexOf(bootCue);
            if (exact >= 0) director.seek(exact, 0);
          } else if (isResumingSaved && resolvedGraceful) {
            const exact = resolvedGraceful.cueKey
              ? director.getSnapshot().cueKeys.indexOf(resolvedGraceful.cueKey)
              : -1;
            if (exact >= 0) {
              const thinkingOn = audience === "omniscient" && bootThinking;
              director.setThinkingEnabled(thinkingOn);
              director.seekTimeline(exact, resolvedGraceful.elapsedMs, thinkingOn);
            } else if (resolvedGraceful.elapsedMs > 0) {
              director.seek(opening.current.length + selected + offset, 0);
            }
          }
          setTail(null);
          // Tail is always a scheduler holding state, even for terminal games.
          director.setFollowTail(true);
          if (playIntent.current) director.play();
          break;
        }
        if (effectivePrevious && window.fromCursor > 1) {next = window.fromCursor - 1; continue;}
        if (!effectivePrevious && window.throughCursor < window.latestCursor) { next = window.throughCursor + 1; continue; }
        director.load(withOpening([])); setTail(window.moments.at(-1) ?? null);
        if (opening.current.length && (openingStep !== undefined || initial && bootCursor === undefined)) {
          director.seek(openingStep ?? 0, play ? 0 : undefined); director.setFollowTail(true); if (playIntent.current) director.play();
        }
        break;
      }
    } catch (cause) {
      if (!controller.signal.aborted && cause instanceof ApiError && [401,403,404].includes(cause.status)) { playIntent.current = false; setFollow(false); director.pause(); director.load([]); windows.current.clear(); setData(null); setTail(null); }
      if (!controller.signal.aborted && generation === intent.current) setError(cause instanceof Error ? cause.message : "Could not prepare replay");
    } finally { if (!controller.signal.aborted && generation === intent.current) setPreparing(false); }
  }, [slug, audience, cutoff, commitWindow, director, bootCursor, bootCue, bootThinking, withOpening, shared, anonymous, initialWatchDecision]);
  const cancel = useCallback(() => { intent.current++; request.current?.abort(); switching.current = false; }, []);
  const bootSeek = useRef(seek);
  bootSeek.current = seek;
  useEffect(() => {
    void bootSeek.current(bootCursor ?? 1, playIntent.current, false, true, bootStep ?? 0);
    return cancel;
  }, [bootCursor, bootStep, cancel]);

  const switchAudience = useCallback(async (nextAudience: WerewolfAudience, thinking: boolean) => {
    if (nextAudience === audience) {
      if (switching.current) {cancel();setPreparing(false);if (playIntent.current) director.play();}
      return false;
    }
    const current = director.getActiveCue();
    const atBoundary = director.getSnapshot().waitingAtTail || !current;
    const boundaryCursor = Math.max(tail?.cursor ?? 0, momentOf(current)?.cursor ?? 0);
    if (!current && !data) return false;
    const elapsed = director.getElapsedBaseMs();
    const thought = director.getThinkingFrame() !== null;
    const generation = ++intent.current;
    switching.current = true;
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    director.pause(); setPreparing(true); setError(null);
    try {
      const position = atBoundary && boundaryCursor && data
        ? await getWerewolfWatchPosition(slug, audience, nextAudience, boundaryCursor, `${data.gameId}:${audience}:${boundaryCursor}:boundary`, controller.signal, anonymous)
        : current && !isOpeningCue(current) ? await getWerewolfWatchPosition(slug, audience, nextAudience, current.moment.cursor, current.key, controller.signal, anonymous) : null;
      if (controller.signal.aborted || generation !== intent.current) return false;
      const head = await getWerewolfWatch(slug, nextAudience, 1, controller.signal, cutoff, anonymous);
      if (controller.signal.aborted || generation !== intent.current) return false;
      const newOpening = werewolfOpening(head, frozenTitle.current);
      const targetCursor = position?.cursor ?? 1;
      const start = Math.floor((targetCursor - 1) / 32) * 32 + 1;
      const targetWindow = start === 1 ? head : await getWerewolfWatch(slug, nextAudience, start, controller.signal, cutoff, anonymous);
      if (controller.signal.aborted || generation !== intent.current) return false;
      if (atBoundary) {
        const boundaryCursor = position?.boundaryCursor ?? null;
        const boundaryStart = boundaryCursor ? Math.floor((boundaryCursor - 1) / 32) * 32 + 1 : 1;
        const boundaryWindow = boundaryStart === 1 ? head : boundaryStart === start ? targetWindow : await getWerewolfWatch(slug, nextAudience, boundaryStart, controller.signal, cutoff, anonymous);
        if (controller.signal.aborted || generation !== intent.current) return false;
        const boundary = boundaryCursor ? boundaryWindow.moments.find(moment => moment.cursor === boundaryCursor) : null;
        if (boundaryCursor && !boundary) throw new Error("This replay moment is not available.");
        const all = [...newOpening, ...werewolfCues([targetWindow])];
        const index = position?.key ? all.findIndex(cue => cue.key === position.key) : -1;
        if (position?.key && index < 0) throw new Error("This replay moment is not available.");
        windows.current.clear(); windows.current.set(head.fromCursor, head); windows.current.set(targetWindow.fromCursor, targetWindow);
        windows.current.set(boundaryWindow.fromCursor, boundaryWindow);
        opening.current = newOpening; firstPlayable.current = werewolfCues([head])[0]?.moment.cursor ?? null;
        awaitingInitialCue.current = boundaryCursor === null;
        setTail(boundary ?? null); setData(boundaryWindow); setRevision(value => value + 1); setNavigationRevision(value => value + 1);
        setAudience(nextAudience); director.load(index < 0 ? [] : all); director.setThinkingEnabled(nextAudience === "omniscient" && thinking);
        if (index >= 0) director.holdAtTail(index, playIntent.current);
        target.current = boundaryCursor ?? 1;
        return true;
      }
      const cues = werewolfCues([targetWindow]);
      const all = [...newOpening, ...cues];
      const key = current && isOpeningCue(current) ? current.key : position?.key ?? newOpening[0]?.key;
      const index = all.findIndex(cue => cue.key === key);
      if (index < 0) throw new Error("This replay moment is not available.");
      const targetCue = all[index]!;
      const sourceLead = current && !isOpeningCue(current) ? current.transformation?.durationMs ?? 0 : 0;
      const targetLead = !isOpeningCue(targetCue) ? targetCue.transformation?.durationMs ?? 0 : 0;
      windows.current.clear(); windows.current.set(head.fromCursor, head); windows.current.set(targetWindow.fromCursor, targetWindow);
      opening.current = newOpening; firstPlayable.current = werewolfCues([head])[0]?.moment.cursor ?? null;
      setTail(null); setData(targetWindow); setRevision(value => value + 1); setNavigationRevision(value => value + 1);
      setAudience(nextAudience);
      director.load(all);
      director.setThinkingEnabled(nextAudience === "omniscient" && thinking);
      if (position && !position.exact || thought && nextAudience === "mystery") director.seek(index);
      else director.seekContent(index, Math.max(0, elapsed - sourceLead + targetLead));
      director.setFollowTail(true);
      if (playIntent.current) director.play();
      target.current = targetCursor;
      return true;
    } catch (cause) {
      if (!controller.signal.aborted && generation === intent.current) {
        if (cause instanceof ApiError && [401,403,404].includes(cause.status)) {
          playIntent.current = false; setFollow(false); director.load([]); windows.current.clear(); setData(null); setTail(null);
        } else {
          if (playIntent.current) director.play();
          setError(cause instanceof Error ? cause.message : "Could not prepare replay");
        }
      }
      return false;
    } finally { if (!controller.signal.aborted && generation === intent.current) {switching.current = false;setPreparing(false);} }
  }, [audience, slug, cutoff, director, anonymous, cancel, data, tail]);
  const playbackCue = director.getActiveCue();
  const openingCue = isOpeningCue(playbackCue) ? playbackCue : null;
  const activeCue = playbackCue && !isOpeningCue(playbackCue) ? playbackCue : null;
  const holding = clock.snapshot.waitingAtTail || (!preparing && !error && Boolean(data) && !playbackCue);
  const activeCursor = holding ? Math.max(activeCue?.moment.cursor ?? 1, tail?.cursor ?? 1) : activeCue?.moment.cursor ?? 1;
  // Only a playing/following session consumes new silent history. Paused inspectors stay frozen.
  useEffect(() => {
    if (preparing || !holding || !follow || activeCue && !clock.snapshot.isPlaying) return;
    const consumed = consumedSilentTail(contiguousWerewolfWindows([...windows.current.values()], activeCursor), activeCursor);
    if (consumed) setTail(consumed);
  }, [preparing, holding, follow, activeCue, clock.snapshot.isPlaying, activeCursor, revision]);
  const latestCursor = data?.latestCursor, status = data?.status;
  // Prefetch one neighboring window, poll only while live. Neither operation seeks.
  useEffect(() => {
    if (latestCursor === undefined || preparing) return;
    const controller = new AbortController();
    let busy = false;
    const refresh = async () => {
      if (busy) return;
      busy = true;
      const generation = intent.current;
      try {
        const currentStart = Math.floor((activeCursor - 1) / 32) * 32 + 1;
        const nextStart = currentStart + 32;
        const nearEnd = activeCursor >= currentStart + 23 || director.getSnapshot().waitingAtTail || !director.getActiveCue();
        const from = nearEnd && latestCursor >= nextStart ? nextStart : currentStart;
        const terminal = status !== "in_progress" && status !== "suspended";
        if (terminal && !nearEnd) return;
        const cached = terminal ? windows.current.get(from) : undefined;
        const value = cached ?? await getWerewolfWatch(slug, audience, from, controller.signal, cutoff, anonymous);
        if (controller.signal.aborted || intent.current !== generation) return;
        if (!cached) commitWindow(value, activeCursor);
        const cues = werewolfCues(contiguousWerewolfWindows([...windows.current.values()], activeCursor));
        if (!director.getActiveCue() && awaitingInitialCue.current && cues.some(cue => cue.moment.cursor >= activeCursor)) {
          void seek(activeCursor, playIntent.current, false, true); return;
        }
        // The last spoken cue may have fallen outside the cache after a long consumed silent stretch.
        if (holding && follow && !cues.some(cue => cue.key === director.getActiveCue()?.key) && cues.some(cue => cue.moment.cursor > activeCursor)) {
          void seek(activeCursor + 1, true); return;
        }
        // An empty director can represent a deliberate silent seek. Do not resurrect older speech.
        if (director.getActiveCue()) director.append(withOpening(cues));
      } catch (cause) {
        if (!controller.signal.aborted && intent.current === generation) {
          if (cause instanceof ApiError && [401,403,404].includes(cause.status)) {playIntent.current = false;setFollow(false);director.pause();director.load([]);windows.current.clear();setData(null);setTail(null);}
          setError(cause instanceof Error ? cause.message : "Could not refresh replay");
        }
      }
      finally { busy = false; }
    };
    void refresh();
    const shouldPoll = status === "in_progress" || status === "suspended";
    const poll = () => {
      if (!document.hidden) void refresh();
    };
    const timer = shouldPoll ? setInterval(poll, 3000) : null;
    if (shouldPoll) document.addEventListener("visibilitychange", poll);
    return () => {
      controller.abort();
      if (timer) clearInterval(timer);
      if (shouldPoll) document.removeEventListener("visibilitychange", poll);
    };
  }, [activeCursor, holding, latestCursor, status, preparing, slug, audience, cutoff, director, commitWindow, follow, seek, withOpening, anonymous]);
  const buffered = [...windows.current.values()];
  const active = openingCue ? buffered.find(w => w.fromCursor === 1)?.moments[0] ?? null : holding && tail && tail.cursor >= (activeCue?.moment.cursor ?? 0) ? tail : activeCue?.moment ?? tail;
  const playback = useMemo(() => data?.playback ?? [], [data?.playback]);
  const scrubStops = useMemo(() => werewolfScrubStops(playback), [playback]);
  const neighborCues = useMemo(() => {
    // Window revisions change on fetch/seek, not on every animation frame.
    void revision;
    return werewolfCues(contiguousWerewolfWindows([...windows.current.values()], activeCursor));
  }, [revision, activeCursor]);
  const neighborIndex = neighborCues.findIndex(cue => cue.key === activeCue?.key);
  const previousCue = neighborIndex > 0 ? neighborCues[neighborIndex - 1] : undefined;
  const nextCue = neighborIndex >= 0 ? neighborCues[neighborIndex + 1] : undefined;
  const activeStep = activeCue ? werewolfMomentCues(activeCue.moment).findIndex(cue => cue.key === activeCue.key) : 0;
  const exactStop = scrubStops.findIndex(stop => stop.cursor === active?.cursor && stop.step === Math.max(0, activeStep));
  const gameScrubPosition = exactStop >= 0 ? exactStop : Math.max(0, scrubStops.findLastIndex(stop => stop.cursor <= activeCursor));
  const continueAtEnd = werewolfMusic(active)?.continueAtEnd === true;
  useEffect(() => {
    // Preserve user play intent while the victory score finishes over the final frame.
    if (!openingCue && !continueAtEnd && !preparing && holding && data && data.status !== "in_progress" && !data.visualPaused && activeCursor >= data.latestCursor) {playIntent.current = false; setFollow(false); director.pause();}
  }, [openingCue, continueAtEnd, preparing, holding, data, activeCursor, director]);
  const media = Object.assign({}, ...buffered.map(w => w.media)) as WerewolfWatchWindow["media"];
  void revision;
  const seekOpening = (step: number) => {
    if (openingCue && !preparing) {
      setNavigationRevision(n => n + 1); director.seek(Math.max(0,Math.min(opening.current.length - 1,step)), step === 0 && playIntent.current ? 0 : undefined); return;
    }
    return seek(1, playIntent.current, false, false, 0, step);
  };
  const timingCues = useMemo(() => [
    ...opening.current,
    ...playback.flatMap(row => row.keys.map((key, step) => ({key, baseDurationMs: row.durationsMs[step]!, cursor: row.cursor, step}))),
    ...(data?.status === "completed" && data.navigation.at(-1)?.chapterId === "retrospective" && data.playback.length
      ? [{key: `${data.gameId}:${data.audience}:${data.playback.at(-1)!.cursor}:reprise`, baseDurationMs: 4200, cursor: data.playback.at(-1)!.cursor, step: 1}] : []),
  ], [data, playback]);
  const seekTiming = async (key: string, elapsedMs: number) => {
    const openingIndex = opening.current.findIndex(cue => cue.key === key);
    const stop = timingCues.find(cue => cue.key === key);
    if (!stop) return;
    const loaded = director.getSnapshot().cueKeys.indexOf(key);
    if (loaded >= 0 && !preparing) {
      cancel(); setNavigationRevision(n => n + 1); setTail(null);
      director.seekTimeline(loaded, elapsedMs);
      return;
    }
    if (openingIndex >= 0) return seek(1, playIntent.current, false, false, 0, openingIndex, elapsedMs);
    if ("cursor" in stop) await seek(stop.cursor, playIntent.current, false, false, stop.step, undefined, elapsedMs, key);
  };
  const latestPlayableCursor = playback.at(-1)?.cursor ?? 0;
  const latestWindowLoaded = Boolean(data && data.latestCursor > 0 && data.throughCursor >= data.latestCursor);
  const atLiveFrontier = Boolean(
    data
    && data.status === "in_progress"
    && data.latestCursor > 0
    && (
      activeCursor >= data.latestCursor
      || (latestWindowLoaded && clock.snapshot.waitingAtTail && (latestPlayableCursor === 0 || activeCursor >= latestPlayableCursor))
    ),
  );
  return {...clock, getWatchId, audience, switchAudience, previousCue, nextCue, timingCues, seekTiming, openingCue, openingCount: opening.current.length, seekOpening, data, active, activeCursor, atLiveFrontier, media, preparing, error, follow, holding, seek, navigationRevision, activeStep, scrubPosition: openingCue ? opening.current.findIndex(c => c.key === openingCue.key) : opening.current.length + gameScrubPosition, scrubCount: opening.current.length + scrubStops.length,
    retry: () => void seek(target.current,playIntent.current,false,awaitingInitialCue.current),
    pause: () => {playIntent.current = false;setFollow(false);director.pause();},
    toggle: () => { playIntent.current = !playIntent.current; setFollow(playIntent.current); if (!playIntent.current) director.pause(); else if (!preparing) director.play(); },
    previous: () => {
      const current = director.getSnapshot().cursor;
      if (current > 0 && (openingCue || current > opening.current.length || activeCursor === firstPlayable.current)) {setNavigationRevision(n => n + 1); cancel(); setPreparing(false); setError(null); director.pause(); setFollow(playIntent.current); setTail(null); director.seek(current - 1); if (playIntent.current) director.play(); target.current = momentOf(director.getActiveCue())?.cursor ?? 1;}
      else void seek(Math.max(1, activeCursor - 1), playIntent.current, true);
    },
    goLive: () => void seek(data?.latestCursor ?? 1, true, true),
  };
}
