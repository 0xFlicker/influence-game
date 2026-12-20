import {compileTiming, sampleTiming, type CompiledTiming, type TimingInput} from "../../lib/replay-export/timing";
/** One shared clock; game adapters own interpretation, ordering and speech timing. */
import {thoughtTiming, thoughtContentTime, thoughtSpeechBoundaries, sampleThought, type ThoughtTiming, type SpeechBoundaries} from "./thinking-timing";
export type {SpeechBoundaries} from "./thinking-timing";
export interface WatchPages {
  cueKey: string;
  part: "thinking" | "speech";
  starts: readonly number[];
  /** A newly mounted layout must finish measurement before it can be skipped. */
  ready?: boolean;
  /** Local rendered speech time is source content time minus this offset. */
  contentOffsetMs: number;
  readingDurationMs: number;
  fadeMs: number;
  /** Explicit progress supplied by the scene, sampled at the registered clock. */
  progress?: {value: number; timelineMs: number; contentMs: number; durationMs: number; clock: "timeline" | "content"};
}
export interface WatchCue { key: string; baseDurationMs: number; minimumDurationMs?:number; readingHold?:true; minimumThinkingMs?:number; thinkingOnly?: true }
export interface WatchPolicy<C extends WatchCue> {
  position(cue: C): number | null;
  /** Authored title sequences can retain real-time pacing before readable cast cards. */
  playbackSpeed?(cue: C, requestedSpeed: number): number;
  speech(cue: C | null): SpeechBoundaries | null;
  /** Readable landing point shared by direct seeks and arrow-key cue steps. */
  scrubAtMs?(cue: C): number;
  isCatchUp(cue: C): boolean;
  acceptAtWatermark(cue: C, watermark: number): boolean;
  reconcile(cues: C[], active: C | null): C[];
}
export interface PresentationClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): number;
  clearTimeout(timerId: number): void;
}

export interface PresentationAnimationControlAdapter {
  pause(): void;
  resume(): void;
  complete(): void;
  setSpeed(speed: number): void;
}

interface PresentationDirectorState<C extends WatchCue> {
  cues: readonly C[];
  cursor: number;
  isPlaying: boolean;
  followTail: boolean;
  waitingAtTail: boolean;
  endedNaturally: boolean;
  speed: number;
  hydrationWatermark: number | null;
  reducedMotion: boolean;
}

type PresentationDirectorAction<C extends WatchCue> =
  | { type: "load"; cues: readonly C[]; cursor?: number }
  | { type: "append"; cues: readonly C[]; cursor?: number }
  | { type: "set_playing"; isPlaying: boolean }
  | { type: "set_follow_tail"; followTail: boolean }
  | { type: "set_waiting_at_tail"; waitingAtTail: boolean }
  | { type: "set_ended_naturally"; endedNaturally: boolean }
  | { type: "set_cursor"; cursor: number }
  | { type: "set_speed"; speed: number }
  | { type: "set_reduced_motion"; reducedMotion: boolean }
  | { type: "hydrate"; cues: readonly C[]; cursor: number; watermark: number | null }
  | { type: "reset_round"; cues: readonly C[] };

export interface PresentationDirectorSnapshot {
  cueKeys: readonly string[];
  cursor: number;
  activeKey: string | null;
  position: number | null;
  isPlaying: boolean;
  followTail: boolean;
  waitingAtTail: boolean;
  endedNaturally: boolean;
  speed: number;
  hydrationWatermark: number | null;
  bufferedCount: number;
  reducedMotion: boolean;
}

export interface CreatePresentationDirectorOptions<C extends WatchCue> {
  policy: WatchPolicy<C>;
  clock?: PresentationClock;
  animation?: PresentationAnimationControlAdapter;
  reducedMotion?: boolean;
  followTail?: boolean;
}

const NOOP_ANIMATION: PresentationAnimationControlAdapter = {
  pause() {},
  resume() {},
  complete() {},
  setSpeed() {},
};

function reducePresentationDirectorState<C extends WatchCue>(
  state: PresentationDirectorState<C>,
  action: PresentationDirectorAction<C>,
): PresentationDirectorState<C> {
  switch (action.type) {
    case "load":
      return {
        ...state,
        cues: action.cues,
        cursor: clampCursor(action.cursor ?? 0, action.cues),
        endedNaturally: false,
      };
    case "append":
      return {
        ...state,
        cues: action.cues,
        cursor: clampCursor(action.cursor ?? state.cursor, action.cues),
      };
    case "set_playing":
      return {
        ...state,
        isPlaying: action.isPlaying,
        ...(action.isPlaying ? { endedNaturally: false } : {}),
      };
    case "set_follow_tail":
      return { ...state, followTail: action.followTail };
    case "set_waiting_at_tail":
      return { ...state, waitingAtTail: action.waitingAtTail };
    case "set_ended_naturally":
      return { ...state, endedNaturally: action.endedNaturally };
    case "set_cursor":
      return { ...state, cursor: clampCursor(action.cursor, state.cues), endedNaturally: false };
    case "set_speed":
      return { ...state, speed: action.speed };
    case "set_reduced_motion":
      return { ...state, reducedMotion: action.reducedMotion };
    case "hydrate":
      return {
        ...state,
        cues: action.cues,
        cursor: clampCursor(action.cursor, action.cues),
        hydrationWatermark: action.watermark,
        waitingAtTail: false,
        endedNaturally: false,
      };
    case "reset_round":
      return {
        ...state,
        cues: action.cues,
        cursor: clampCursor(0, action.cues),
        hydrationWatermark: null,
        waitingAtTail: false,
        endedNaturally: false,
      };
  }
}

export class PresentationDirector<C extends WatchCue> {
  private readonly policy: WatchPolicy<C>;
  private state: PresentationDirectorState<C>;
  private cueKeys: readonly string[] = [];
  private readonly clock: PresentationClock;
  private animation: PresentationAnimationControlAdapter;
  private readonly listeners = new Set<() => void>();
  private timerId: number | null = null;
  private scheduledAt = 0;
  private remainingBaseMs = 0;
  private disposed = false;
  private ready = true;
  private thinkingPending = false;
  private thought: (ThoughtTiming & {key: string}) | null = null;
  private thoughts = new Map<string, string | null>();
  private thinkingEnabled = true;
  private recordings = new Map<string, {speechMs?:number;thinkingMs?:number}>();
  private cuesByKey = new Map<string, C>();
  private recordedTimings = new Map<string, {cue: C | null; recording: {speechMs?:number;thinkingMs?:number}; text: string | null; input: TimingInput; timing: CompiledTiming}>();
  private timingRevision = 0;
  private pages = new Map<symbol, WatchPages>();
  registerPages(owner: symbol, pages: WatchPages): () => void {
    this.pages.set(owner, pages);
    return () => {if (this.pages.get(owner) === pages) this.pages.delete(owner);};
  }
  getTimingRevision(): number { return this.timingRevision; }
  private audioPending = false;
  private commentaryHeld = false;
  /** Hold the shared cue clock without changing operator play intent or music. */
  setCommentaryHeld(held:boolean) {
    if(this.commentaryHeld===held)return;
    this.captureRemainingTime();this.clearTimer();this.commentaryHeld=held;this.ensureTimer();
    for(const listener of this.listeners)listener();
  }
  setAudioPending(pending:boolean) {
    if (this.audioPending === pending) return;
    this.captureRemainingTime(); this.clearTimer(); this.audioPending = pending; this.ensureTimer();
    for (const listener of this.listeners) listener();
  }
  setRecordings(key:string, recording:{speechMs?:number;thinkingMs?:number}) {
    const old = this.recordings.get(key);
    if (old?.speechMs === recording.speechMs && old?.thinkingMs === recording.thinkingMs) return;
    for (const value of Object.values(recording)) if (!Number.isFinite(value) || value <= 0) throw new Error("Invalid recorded duration");
    const active = this.getActiveCue()?.key === key;
    const elapsed = active ? this.getTimelineElapsedBaseMs() : 0;
    const content = active && this.contentSeekKey === key ? this.contentTime(elapsed) : null;
    if (active) { this.captureRemainingTime(); this.clearTimer(); }
    this.recordings.set(key,recording);
    if (!recording.speechMs && !recording.thinkingMs) this.recordedTimings.delete(key);
    this.timingRevision++;
    if (active) {
      const timing = this.recordedTiming(this.getActiveCue(),this.getThinkingText(key));
      this.thought = timing?.thought ? {key,...timing.thought} : null;
      const position = content === null ? elapsed : this.timelineForContent(content);
      this.remainingBaseMs = Math.max(0,this.activeDurationMs()-position);
      if (content !== null) this.exactSeek = {elapsedMs:position,hadThought:this.thought !== null};
      this.ensureTimer();
    }
    for (const listener of this.listeners) listener();
  }
  private recordedTiming(cue:C|null,text:string|null) {
    const recording = cue && this.recordings.get(cue.key);
    if (!cue || !recording || !recording.speechMs && !recording.thinkingMs) return null;
    const cached = this.recordedTimings.get(cue.key);
    if (cached?.cue === cue && cached.recording === recording && cached.text === text) return cached.timing;
    const speech = this.policy.speech(cue);
    const input: TimingInput = {key:cue.key,baseDurationMs:cue.thinkingOnly ? 0 : cue.baseDurationMs,
      minimumDurationMs:cue.minimumDurationMs,
      readingHold:cue.readingHold,
      minimumThinkingMs:cue.minimumThinkingMs,
      kind:cue.thinkingOnly ? "thinking" : speech ? "speech" : "scene",speech,thinking:text,
      ...(speech && recording.speechMs && {recording:{assetId:"speech",durationMs:recording.speechMs}}),
      ...(text && recording.thinkingMs && (cue.thinkingOnly ? {recording:{assetId:"thinking",durationMs:recording.thinkingMs}} : {thinkingRecording:{assetId:"thinking",durationMs:recording.thinkingMs}})),
    };
    const timing = compileTiming([input],{ending:"finish-score",overrides:{}},30)[0]!;
    this.recordedTimings.set(cue.key, {cue, recording, text, input, timing});
    return timing;
  }
  getRecordedDuration(key:string) {
    // Window eviction must not shorten already-known timeline coordinates.
    const cue = this.cuesByKey.get(key), text = this.getThinkingText(key);
    if (cue) return this.recordedTiming(cue,text)?.endMs ?? null;
    const cached = this.recordedTimings.get(key);
    if (!cached || cached.input.kind === "thinking" && !text) return null;
    if (cached.text !== text) {
      cached.timing = compileTiming([{...cached.input, thinking:text}], {ending:"finish-score",overrides:{}},30)[0]!;
      cached.text = text;
    }
    return cached.timing.endMs;
  }
  getAudioPosition() {
    const cue = this.getActiveCue(), recording = cue && this.recordings.get(cue.key);
    if (!cue || !recording) return null;
    const timing = this.recordedTiming(cue,this.getThinkingText(cue.key));
    if (!timing) return null;
    const elapsed = this.getTimelineElapsedBaseMs();
    if (timing.thought && recording.thinkingMs) {
      const start = timing.thought.insertAt + timing.thought.readAtMs;
      if (elapsed >= start && elapsed < start+recording.thinkingMs) return {part:"thinking" as const,offsetMs:elapsed-start};
    }
    if (timing.recording && recording.speechMs && !cue.thinkingOnly && elapsed >= timing.recording.startMs && elapsed < timing.recording.startMs+recording.speechMs)
      return {part:"speech" as const,offsetMs:elapsed-timing.recording.startMs};
    return null;
  }
  private exactSeek: {elapsedMs: number; hadThought: boolean} | null = null;
  private contentSeekKey: string | null = null;

  getThinkingText(key: string): string | null { return this.thinkingEnabled ? this.thoughts.get(key) ?? null : null; }

  setThinkingEnabled(enabled: boolean): void {
    if (enabled === this.thinkingEnabled) return;
    const elapsedMs = this.getElapsedBaseMs();
    this.thinkingEnabled = enabled;
    this.timingRevision++;
    const key = this.getActiveCue()?.key;
    if (key) {
      this.exactSeek = {elapsedMs, hadThought: false};
      if (!enabled || this.thoughts.has(key)) this.setThinking(key, enabled ? this.thoughts.get(key) ?? null : null);
    }
    for (const listener of this.listeners) listener();
  }

  setThinkingPending(key: string, pending: boolean): void {
    if (key !== this.getActiveCue()?.key || this.thinkingPending === pending) return;
    this.captureRemainingTime(); this.clearTimer(); this.thinkingPending = pending; this.ensureTimer();
    for (const listener of this.listeners) listener();
  }

  setThinking(key: string, text: string | null): void {
    if (key !== this.getActiveCue()?.key) return;
    this.setThinkingPending(key, false);
    const normalized = text?.trim() || null;
    if (this.thinkingEnabled && this.thoughts.get(key) !== normalized) this.timingRevision++;
    if ((!normalized && !this.thought) || this.thought?.text === normalized) {
      if (this.thinkingEnabled) this.thoughts.set(key, normalized);
      this.exactSeek = null; return;
    }
    this.captureRemainingTime(); this.clearTimer();
    // Recorded duration reads the thought cache. Capture the old position before
    // extending that duration, otherwise late text jumps straight to insertAt
    // and skips the camera's establishing motion in live playback.
    const contentElapsed = this.getElapsedBaseMs();
    if (this.thinkingEnabled) this.thoughts.set(key, normalized);
    const speech = this.policy.speech(this.getActiveCue());
    const timing = this.recordedTiming(this.getActiveCue(),normalized)?.thought ?? thoughtTiming(normalized, speech);
    this.thought = timing ? {key, ...timing} : null;
    this.manualTransition = null; this.exitReadingPositionMs = null;
    const seek = this.exactSeek;
    const position = seek ? seek.elapsedMs + (!seek.hadThought && this.thought && seek.elapsedMs >= this.thought.insertAt ? this.thought.duration : 0)
      : this.thought ? Math.min(contentElapsed, this.thought.insertAt) : contentElapsed;
    this.remainingBaseMs = Math.max(0, this.activeDurationMs() - position);
    this.exactSeek = null;
    this.ensureTimer();
    for (const listener of this.listeners) listener();
  }

  getThinkingFrame() {
    const thought = this.thought;
    if (!thought || thought.key !== this.getActiveCue()?.key) return null;
    return this.state.waitingAtTail ? null : sampleThought(this.getTimelineElapsedBaseMs(), thought);
  }

  private contentTime(elapsed: number): number {
    const cue = this.getActiveCue();
    const timing = this.recordedTiming(cue,cue ? this.getThinkingText(cue.key) : null);
    return timing ? sampleTiming(timing,elapsed).elapsedMs : thoughtContentTime(elapsed, this.thought);
  }

  private speechBoundaries() {
    const cue = this.getActiveCue();
    const timing = this.recordedTiming(cue,cue ? this.getThinkingText(cue.key) : null);
    return timing ? timing.speech : thoughtSpeechBoundaries(this.policy.speech(cue), this.thought);
  }


  setReady(key: string, ready: boolean): void {
    if (key !== this.getActiveCue()?.key || this.ready === ready) return;
    this.captureRemainingTime();
    this.clearTimer();
    this.ready = ready;
    this.ensureTimer();
    for (const listener of this.listeners) listener();
  }
  private waitingAtHydrationWatermark = false;
  private hasPlayed = false;
  private navigationRevision = 0;
  private manualTransition: { stopAtMs: number; advance: boolean } | null = null;
  private exitReadingPositionMs: number | null = null;

  /** Explicit seeks cut camera motion; timed and click-driven speech may pan. */
  getNavigationRevision(): number { return this.navigationRevision; }

  /** Click-requested fades run to a boundary even while playback is paused. */
  isAnimating(): boolean { return this.timerId !== null; }

  /** Skipping reading time must fade the visible page, not flash the final page. */
  getSpeechElapsedBaseMs(): number { return this.contentTime(this.exitReadingPositionMs ?? this.getTimelineElapsedBaseMs()); }

  constructor({
    clock = browserClock(),
    animation = NOOP_ANIMATION,
    reducedMotion = false,
    followTail = false,
    policy,
  }: CreatePresentationDirectorOptions<C>) {
    this.policy = policy;
    this.clock = clock;
    this.animation = animation;
    this.state = {
      cues: [],
      cursor: 0,
      isPlaying: false,
      followTail,
      waitingAtTail: false,
      endedNaturally: false,
      speed: 1,
      hydrationWatermark: null,
      reducedMotion,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot(): PresentationDirectorSnapshot {
    const cue = this.state.cues[this.state.cursor] ?? null;
    return {
      cueKeys: this.cueKeys,
      cursor: this.state.cursor,
      activeKey: cue?.key ?? null,
      position: cue ? this.policy.position(cue) : null,
      isPlaying: this.state.isPlaying,
      followTail: this.state.followTail,
      waitingAtTail: this.state.waitingAtTail,
      endedNaturally: this.state.endedNaturally,
      speed: this.state.speed,
      hydrationWatermark: this.state.hydrationWatermark,
      bufferedCount: Math.max(0, this.state.cues.length - this.state.cursor - 1),
      reducedMotion: this.state.reducedMotion,
    };
  };

  getCues(): readonly C[] { return this.state.cues; }

  getActiveCue(): C | null {
    return this.state.cues[this.state.cursor] ?? null;
  }

  private getPlaybackSpeed(): number {
    const cue = this.getActiveCue();
    return cue ? this.policy.playbackSpeed?.(cue, this.state.speed) ?? this.state.speed : this.state.speed;
  }

  /** Base presentation time for timed overlays; freezes on pause and follows the active cue rate. */
  getElapsedBaseMs(): number { return this.contentTime(this.getTimelineElapsedBaseMs()); }

  getTimelineElapsedBaseMs(): number {
    const duration = this.activeDurationMs();
    const elapsed = this.timerId === null ? 0 : Math.max(0, this.clock.now() - this.scheduledAt) * this.getPlaybackSpeed();
    return Math.max(0, Math.min(duration, duration - this.remainingBaseMs + elapsed));
  }

  load(cues: readonly C[], cursor = 0): void {
    if (this.disposed) return;
    const canonical = canonicalizeCues(cues);
    if (sameCueKeys(this.state.cues, canonical)) {
      if (canonical.some((cue, index) => cue.baseDurationMs !== this.state.cues[index]?.baseDurationMs)) {
        const elapsed = this.getTimelineElapsedBaseMs();
        this.clearTimer();
        this.apply({type: "load", cues: canonical, cursor: this.state.cursor});
        this.remainingBaseMs = Math.max(0, this.activeDurationMs() - elapsed);
      }
      this.ensureTimer();
      return;
    }
    const wasPlaying = this.state.isPlaying;
    this.clearTimer();
    this.manualTransition = null;
    this.exitReadingPositionMs = null;
    this.waitingAtHydrationWatermark = false;
    this.apply({ type: "load", cues: canonical, cursor });
    this.apply({ type: "set_waiting_at_tail", waitingAtTail: false });
    this.remainingBaseMs = this.activeDurationMs();
    if (wasPlaying) this.ensureTimer();
  }

  append(cues: readonly C[]): void {
    if (this.disposed || cues.length === 0) return;
    const existingKeys = new Set(this.state.cues.map((cue) => cue.key));
    const activeKey = this.getActiveCue()?.key;
    const incoming = this.policy.reconcile(canonicalizeCues(cues), this.getActiveCue());
    // Reconcile the complete chronological timeline, including backfilled history.
    const nextCues = incoming;
    if (activeKey && !nextCues.some((cue) => cue.key === activeKey)) return;
    let nextCursor = Math.max(0, nextCues.findIndex((cue) => cue.key === activeKey));
    const retimed = nextCues[nextCursor]?.baseDurationMs !== this.getActiveCue()?.baseDurationMs;
    const retainedElapsed = this.getTimelineElapsedBaseMs();
    const watermark = this.state.hydrationWatermark;
    const firstNewIndex = nextCues.findIndex((cue, index) =>
      index > nextCursor
      && !existingKeys.has(cue.key)
      && !this.policy.isCatchUp(cue)
      && (watermark === null || this.policy.position(cue) === null
        || (this.policy.position(cue) ?? 0) > watermark
        || this.policy.acceptAtWatermark(cue, watermark)),
    );
    if (firstNewIndex >= 0 && this.state.isPlaying
      && (this.waitingAtHydrationWatermark || this.state.waitingAtTail)) {
      nextCursor = firstNewIndex;
      this.exitReadingPositionMs = null;
      this.waitingAtHydrationWatermark = false;
      this.remainingBaseMs = this.recordedTiming(nextCues[nextCursor] ?? null,this.getThinkingText(nextCues[nextCursor]!.key))?.endMs ?? cueDurationMs(nextCues[nextCursor]);
      this.apply({ type: "set_waiting_at_tail", waitingAtTail: false });
    }
    if (retimed) this.clearTimer();
    this.apply({ type: "append", cues: nextCues, cursor: nextCursor });
    if (retimed && this.getActiveCue()?.key === activeKey) this.remainingBaseMs = Math.max(0, this.activeDurationMs() - retainedElapsed);
    const wasAnimating = this.timerId !== null;
    this.ensureTimer();
    if (!wasAnimating && this.timerId !== null) {
      for (const listener of this.listeners) listener();
    }
  }

  play(): void {
    if (this.disposed || this.state.cues.length === 0) return;
    if (this.manualTransition) {
      this.captureRemainingTime();
      this.clearTimer();
      this.manualTransition = null;
    }
    if (!this.state.isPlaying) {
      this.apply({ type: "set_playing", isPlaying: true });
      if (this.hasPlayed) {
        this.animation.resume();
      } else {
        this.hasPlayed = true;
      }
    }
    if (this.waitingAtHydrationWatermark) {
      const next = this.state.cues.findIndex((cue, index) => index > this.state.cursor
        && !this.policy.isCatchUp(cue));
      if (next >= 0) {
        this.waitingAtHydrationWatermark = false;
        this.exitReadingPositionMs = null;
        this.apply({ type: "set_cursor", cursor: next });
        this.remainingBaseMs = this.activeDurationMs();
      }
    }
    if (
      this.state.waitingAtTail
      && this.state.cursor + 1 < this.state.cues.length
    ) {
      this.exitReadingPositionMs = null;
      this.apply({ type: "set_cursor", cursor: this.state.cursor + 1 });
      this.apply({ type: "set_waiting_at_tail", waitingAtTail: false });
      this.remainingBaseMs = this.activeDurationMs();
    }
    if (this.remainingBaseMs <= 0 && !this.state.waitingAtTail) {
      this.remainingBaseMs = this.activeDurationMs();
    }
    const wasAnimating = this.timerId !== null;
    this.ensureTimer();
    if (!wasAnimating && this.timerId !== null) {
      for (const listener of this.listeners) listener();
    }
  }

  pause(): void {
    if (this.disposed || !this.state.isPlaying) return;
    this.captureRemainingTime();
    this.clearTimer();
    this.apply({ type: "set_playing", isPlaying: false });
    this.animation.pause();
  }

  manualAdvance(): void {
    if (this.disposed || this.state.cues.length === 0) return;
    // Repeated clicks cannot discard either fade or the clear scene between lines.
    if (this.manualTransition) return;
    if (this.state.waitingAtTail || this.waitingAtHydrationWatermark) {
      if (this.state.cursor + 1 >= this.state.cues.length) return;
      this.waitingAtHydrationWatermark = false;
      this.apply({ type: "set_waiting_at_tail", waitingAtTail: false });
      this.advanceOne();
      const nextSpeech = this.speechBoundaries();
      if (!this.state.isPlaying && nextSpeech) this.transitionWhilePaused(0, nextSpeech.readAtMs);
      return;
    }
    if (this.thought) {
      const elapsed = this.getTimelineElapsedBaseMs();
      const start = this.thought.insertAt;
      const read = start + this.thought.readAtMs;
      const hide = start + this.thought.hideAtMs;
      const end = start + this.thought.duration;
      if (elapsed < read) {
        if (!this.state.isPlaying) this.transitionWhilePaused(Math.max(elapsed, start), read);
        else if (elapsed < start) this.positionWithinCue(start);
        return;
      }
      if (elapsed < end) {
        if (elapsed >= read && elapsed < hide && this.advancePage("thinking")) return;
        if (!this.state.isPlaying) this.transitionWhilePaused(Math.max(elapsed, hide), end);
        else if (elapsed < hide) this.positionWithinCue(hide);
        return;
      }
    }
    const speech = this.speechBoundaries();
    if (speech) {
      const elapsed = this.getTimelineElapsedBaseMs();
      if (elapsed < speech.readAtMs) {
        if (this.state.isPlaying) {
          if (elapsed < speech.showAtMs) this.positionWithinCue(speech.showAtMs);
        } else {
          this.transitionWhilePaused(Math.max(elapsed, speech.showAtMs), speech.readAtMs);
        }
        return;
      }
      if (elapsed < speech.hiddenAtMs) {
        if (elapsed >= speech.readAtMs && elapsed < speech.hideAtMs && this.advancePage("speech")) return;
        this.exitReadingPositionMs ??= elapsed;
        if (this.state.isPlaying) {
          if (elapsed < speech.hideAtMs) this.positionWithinCue(speech.hideAtMs);
        } else {
          this.transitionWhilePaused(Math.max(elapsed, speech.hideAtMs), speech.hiddenAtMs);
        }
        return;
      }
      if (this.state.isPlaying) return;
      // Keep the final image available for a snapshot until more content exists.
      if (this.state.cursor + 1 >= this.state.cues.length) return;
      this.transitionWhilePaused(elapsed, this.activeDurationMs(), true);
      return;
    }
    this.navigationRevision++;
    this.animation.complete();
    this.advanceOne(true);
  }

  /** Use the actual measured page schedule to seek on the same sampled clock. */
  private advancePage(part: WatchPages["part"]): boolean {
    const cue = this.getActiveCue();
    const pages = [...this.pages.values()].findLast(value => value.cueKey === cue?.key && value.part === part);
    if (!cue || !pages) return false;
    if (pages.ready === false) return true;
    if (pages.starts.length < 2) return false;
    const now = this.getTimelineElapsedBaseMs();
    const thought = this.thought;
    const speech = this.speechBoundaries();
    let progress: number;
    let toTimeline: (fraction: number) => number;
    if (part === "thinking" && thought) {
      const start = thought.insertAt + thought.readAtMs, duration = thought.hideAtMs - thought.readAtMs;
      progress = (now - start) / duration;
      toTimeline = fraction => start + fraction * duration;
    } else if (part === "speech" && speech && pages.progress) {
      const {value, timelineMs, contentMs, durationMs, clock} = pages.progress;
      if (!(durationMs > 0)) return false;
      const current = clock === "timeline" ? now : this.contentTime(now);
      const initial = clock === "timeline" ? timelineMs : contentMs;
      progress = value + (current - initial) / durationMs;
      toTimeline = fraction => {
        const target = current + (fraction - progress) * durationMs;
        if (clock === "timeline") return target;
        let low = now, high = speech.hideAtMs;
        for (let i = 0; i < 32; i++) {const middle = (low + high) / 2; if (this.contentTime(middle) < target) low = middle; else high = middle;}
        return high;
      };
    } else if (part === "speech" && speech) {
      progress = (this.contentTime(now) - pages.contentOffsetMs - pages.fadeMs) / pages.readingDurationMs;
      toTimeline = fraction => {
        const target = pages.contentOffsetMs + pages.fadeMs + fraction * pages.readingDurationMs;
        let low = now, high = speech.hideAtMs;
        for (let i = 0; i < 32; i++) {const middle = (low + high) / 2; if (this.contentTime(middle) < target) low = middle; else high = middle;}
        return high;
      };
    } else return false;
    const page = Math.max(0, pages.starts.findLastIndex(start => start <= Math.max(0, Math.min(1, progress))));
    const next = pages.starts[page + 1];
    if (next === undefined) return false;
    this.exitReadingPositionMs = null;
    this.positionWithinCue(Math.min(this.activeDurationMs(), toTimeline(next) + 0.1));
    return true;
  }

  private transitionWhilePaused(fromMs: number, stopAtMs: number, advance = false): void {
    this.clearTimer();
    this.manualTransition = { stopAtMs, advance };
    this.positionWithinCue(fromMs);
  }

  private positionWithinCue(elapsedMs: number): void {
    this.clearTimer();
    this.remainingBaseMs = Math.max(0, this.activeDurationMs() - elapsedMs);
    this.ensureTimer();
    for (const listener of this.listeners) listener();
  }

  setSpeed(speed: number): void {
    if (this.disposed || !Number.isFinite(speed) || speed <= 0 || speed === this.state.speed) {
      return;
    }
    this.captureRemainingTime();
    this.clearTimer();
    this.apply({ type: "set_speed", speed });
    this.animation.setSpeed(speed);
    const wasAnimating = this.timerId !== null;
    this.ensureTimer();
    if (!wasAnimating && this.timerId !== null) {
      for (const listener of this.listeners) listener();
    }
  }

  setReducedMotion(reducedMotion: boolean): void {
    if (this.disposed || reducedMotion === this.state.reducedMotion) return;
    this.apply({ type: "set_reduced_motion", reducedMotion });
  }

  setFollowTail(followTail: boolean): void {
    if (this.disposed || followTail === this.state.followTail) return;
    const wasWaitingAtTail = this.state.waitingAtTail;
    this.apply({ type: "set_follow_tail", followTail });
    if (!followTail && wasWaitingAtTail) {
      this.apply({ type: "set_waiting_at_tail", waitingAtTail: false });
      this.apply({ type: "set_ended_naturally", endedNaturally: true });
      if (this.state.isPlaying) {
        this.apply({ type: "set_playing", isPlaying: false });
      }
    }
  }

  /** Restore an already-consumed live boundary without replaying its last cue. */
  holdAtTail(cursor: number, playing: boolean): void {
    if (this.disposed || !this.state.cues.length) return;
    this.seek(cursor, this.activeDurationMs());
    this.clearTimer();
    this.remainingBaseMs = 0;
    this.apply({type:"set_follow_tail", followTail:true});
    this.apply({type:"set_waiting_at_tail", waitingAtTail:true});
    this.apply({type:"set_playing", isPlaying:playing});
  }

  setAnimationAdapter(animation: PresentationAnimationControlAdapter): void {
    if (this.disposed) return;
    this.animation = animation;
    this.animation.setSpeed(this.state.speed);
  }

  /** Explicit elapsed time is used when restarting authored media from its first frame. */
  seek(cursor: number, elapsedMs?: number): void {
    if (elapsedMs !== undefined && (!Number.isFinite(elapsedMs) || elapsedMs < 0)) throw new Error("Invalid seek time");
    this.exactSeek = null;
    this.contentSeekKey = null;
    this.navigationRevision++;
    if (this.disposed || this.state.cues.length === 0) return;
    this.clearTimer();
    this.manualTransition = null;
    this.exitReadingPositionMs = null;
    this.waitingAtHydrationWatermark = false;
    // A seek is an immediate cut. Complete retained entrance effects before
    // publishing the next cue so the old scene cannot animate over the new one.
    this.animation.complete();
    this.apply({ type: "set_waiting_at_tail", waitingAtTail: false });
    this.apply({ type: "set_cursor", cursor });
    this.positionWithinCue(elapsedMs ?? (this.thought ? 0 : this.policy.scrubAtMs?.(this.state.cues[cursor]!) ?? this.speechBoundaries()?.showAtMs ?? 0));
  }

  /** A frame seek retains its local time if optional thinking finishes loading later. */
  seekTimeline(cursor: number, elapsedMs: number, includesThinking = false): void {
    this.seek(cursor, elapsedMs);
    this.exactSeek = {elapsedMs, hadThought: includesThinking || this.thought !== null};
    const cue = this.getActiveCue();
    if (includesThinking && cue && this.policy.speech(cue) && !this.thoughts.has(cue.key)) this.setThinkingPending(cue.key, true);
  }

  /** Seek the source picture/speech clock, preserving the position when an
   * optional thought is already cached or arrives after the seek. */
  seekContent(cursor: number, elapsedMs: number): void {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) throw new Error("Invalid seek time");
    this.seek(cursor, 0);
    const position = this.timelineForContent(elapsedMs);
    this.seekTimeline(cursor, position, Boolean(this.thought));
    this.contentSeekKey = this.getActiveCue()?.key ?? null;
  }

  private timelineForContent(elapsedMs:number): number {
    const thought = this.thought;
    const duration = this.activeDurationMs();
    let low = thought && elapsedMs >= thought.insertAt ? thought.insertAt + thought.duration : 0;
    let high = duration;
    for (let i = 0; i < 36; i++) {const middle = (low + high) / 2; if (this.contentTime(middle) < elapsedMs) low = middle; else high = middle;}
    return high;
  }

  reconnect(cues: readonly C[]): void {
    if (this.disposed) return;
    const wasWaitingAtTail = this.state.waitingAtTail;
    const canonical = this.policy.reconcile(canonicalizeCues(cues), this.getActiveCue());
    const activeKey = this.state.cues[this.state.cursor]?.key;
    const retainedCursor = activeKey ? canonical.findIndex((cue) => cue.key === activeKey) : -1;
    const cursor = retainedCursor >= 0 ? retainedCursor : Math.max(0, canonical.length - 1);
    const watermark = highestPosition(canonical, this.policy);
    this.captureRemainingTime();
    this.clearTimer();
    this.apply({ type: "hydrate", cues: canonical, cursor, watermark });
    if (wasWaitingAtTail && retainedCursor >= 0) {
      this.apply({ type: "set_waiting_at_tail", waitingAtTail: true });
    }
    if (retainedCursor < 0) this.remainingBaseMs = 0;
    if (retainedCursor < 0) {
      this.manualTransition = null;
      this.exitReadingPositionMs = null;
    }
    this.waitingAtHydrationWatermark = retainedCursor < 0;
    if (this.manualTransition) this.ensureTimer();
  }

  resetRound(cues: readonly C[]): void {
    if (this.disposed) return;
    const canonical = canonicalizeCues(cues);
    this.clearTimer();
    this.manualTransition = null;
    this.exitReadingPositionMs = null;
    this.apply({ type: "reset_round", cues: canonical });
    this.remainingBaseMs = this.activeDurationMs();
    this.waitingAtHydrationWatermark = false;
    const wasAnimating = this.timerId !== null;
    this.ensureTimer();
    if (!wasAnimating && this.timerId !== null) {
      for (const listener of this.listeners) listener();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    // Freeze active elapsed time before clearing the timer so unmount tracking
    // flushes read the viewer's exact mid-cue position rather than 0 ms.
    this.captureRemainingTime();
    this.disposed = true;
    this.clearTimer();
    this.manualTransition = null;
    this.listeners.clear();
  }

  activate(): void {
    this.disposed = false;
  }

  private advanceOne(manual = false): void {
    this.clearTimer();
    const nextCursor = this.state.cursor + 1;
    if (nextCursor >= this.state.cues.length) {
      this.remainingBaseMs = 0;
      if (this.state.followTail) {
        this.apply({ type: "set_waiting_at_tail", waitingAtTail: true });
      } else {
        if (!manual) {
          this.apply({ type: "set_ended_naturally", endedNaturally: true });
        }
        this.apply({ type: "set_playing", isPlaying: false });
      }
      return;
    }
    this.apply({ type: "set_cursor", cursor: nextCursor });
    this.exitReadingPositionMs = null;
    this.positionWithinCue(manual ? this.policy.scrubAtMs?.(this.state.cues[nextCursor]!) ?? this.speechBoundaries()?.showAtMs ?? 0 : 0);
  }

  private activeDurationMs(): number {
    const cue = this.getActiveCue();
    return this.recordedTiming(cue,cue ? this.getThinkingText(cue.key) : null)?.endMs ?? cueDurationMs(cue ?? undefined) + (this.thought?.duration ?? 0);
  }

  private ensureTimer(): void {
    if (
      this.disposed
      || !this.ready
      || this.thinkingPending
      || this.audioPending
      || this.commentaryHeld
      || this.timerId !== null
      || (!this.state.isPlaying && !this.manualTransition)
      || this.state.waitingAtTail
      || this.waitingAtHydrationWatermark
      || !this.state.cues[this.state.cursor]
    ) {
      return;
    }
    if (this.remainingBaseMs < 0) this.remainingBaseMs = 0;
    const transition = this.manualTransition;
    const remainingMs = transition
      ? Math.max(0, transition.stopAtMs - (this.activeDurationMs() - this.remainingBaseMs))
      : this.remainingBaseMs;
    this.scheduledAt = this.clock.now();
    this.timerId = this.clock.setTimeout(
      () => {
        this.timerId = null;
        if (transition) {
          this.manualTransition = null;
          this.remainingBaseMs = Math.max(0, this.activeDurationMs() - transition.stopAtMs);
          if (transition.advance) {
            this.advanceOne();
            const nextSpeech = this.speechBoundaries();
            if (nextSpeech) this.transitionWhilePaused(0, nextSpeech.readAtMs);
          }
          for (const listener of this.listeners) listener();
          return;
        }
        this.remainingBaseMs = 0;
        this.advanceOne();
      },
      remainingMs / this.getPlaybackSpeed(),
    );
  }

  private captureRemainingTime(): void {
    if (this.timerId === null) return;
    const elapsedRealMs = Math.max(0, this.clock.now() - this.scheduledAt);
    this.remainingBaseMs = Math.max(
      0,
      this.remainingBaseMs - elapsedRealMs * this.getPlaybackSpeed(),
    );
  }

  private clearTimer(): void {
    if (this.timerId === null) return;
    this.clock.clearTimeout(this.timerId);
    this.timerId = null;
  }

  private apply(action: PresentationDirectorAction<C>): void {
    const next = reducePresentationDirectorState<C>(this.state, action);
    if (next === this.state) return;
    if (next.cues !== this.state.cues) {
      this.cueKeys = next.cues.map((cue) => cue.key);
      this.cuesByKey = new Map(next.cues.map(cue => [cue.key, cue]));
      // Keep compact timing after window eviction, not entire game snapshots.
      for (const [key, cached] of this.recordedTimings) if (!this.cuesByKey.has(key)) cached.cue = null;
      this.timingRevision++;
    }
    if (next.cues[next.cursor]?.key !== this.state.cues[this.state.cursor]?.key) {
      this.ready = true; this.exactSeek = null; this.contentSeekKey = null;
      const cue = next.cues[next.cursor];
      // A zero-speech thought shot must wait for its saved text before its timer
      // can advance. The view releases this fence on success, absence or error.
      this.thinkingPending = Boolean(cue?.thinkingOnly && this.thinkingEnabled && !this.thoughts.has(cue.key));
      const timing = cue ? this.recordedTiming(cue,this.getThinkingText(cue.key))?.thought ?? thoughtTiming(this.getThinkingText(cue.key), this.policy.speech(cue)) : null;
      this.thought = timing && cue ? {key: cue.key, ...timing} : null;
    }
    this.state = next;
    for (const listener of this.listeners) listener();
  }
}

function cueDurationMs<C extends WatchCue>(cue: C | undefined): number {
  if (!cue) return 0;
  return Math.max(0, cue.baseDurationMs);
}

function canonicalizeCues<C extends WatchCue>(cues: readonly C[]): C[] {
  const byKey = new Map<string, C>();
  for (const cue of cues) {
    if (!byKey.has(cue.key)) byKey.set(cue.key, cue);
  }
  return [...byKey.values()];
}

function highestPosition<C extends WatchCue>(cues: readonly C[], policy: WatchPolicy<C>): number | null {
  let highest: number | null = null;
  for (const cue of cues) {
    const position = policy.position(cue);
    if (position === null) continue;
    highest = highest === null ? position : Math.max(highest, position);
  }
  return highest;
}

function sameCueKeys<C extends WatchCue>(
  left: readonly C[],
  right: readonly C[],
): boolean {
  return left.length === right.length
    && left.every((cue, index) => cue.key === right[index]?.key);
}

function clampCursor<C extends WatchCue>(cursor: number, cues: readonly C[]): number {
  if (cues.length === 0) return 0;
  return Math.max(0, Math.min(cursor, cues.length - 1));
}

function browserClock(): PresentationClock {
  return {
    now: () => performance.now(),
    setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
    clearTimeout: (timerId) => window.clearTimeout(timerId),
  };
}

