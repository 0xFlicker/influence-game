import {
  thoughtTiming,
  sampleThought,
  type SpeechBoundaries,
  type ThoughtTiming,
} from "../../components/watch/thinking-timing";

import type {TimingProfile} from "@influence/engine/production-moments/settings";
export {parseTimingProfile,type TimingAdjustments,type TimingProfile} from "@influence/engine/production-moments/settings";
export interface SpeechRecording {
  assetId: string;
  durationMs: number;
}
export interface TimingInput {
  key: string;
  baseDurationMs: number;
  minimumDurationMs?: number;
  readingHold?: true;
  minimumThinkingMs?: number;
  kind: "opening" | "thinking" | "speech" | "ballot" | "tally" | "scene" | "result";
  speech: SpeechBoundaries | null;
  thinking: string | null;
  /** Silent framing position for an independently selected thought. */
  sourceElapsedMs?: number;
  /** Canonical entrance before the room settles for a standalone thought. */
  thinkingLeadInMs?: number;
  /** Settle the room turn before starting a standalone thought close-up. */
  thinkingEstablishMs?: number;
  /** The selected thought already played this response's entrance and room setup. */
  speechEstablished?: true;
  recording?: SpeechRecording;
  thinkingRecording?: SpeechRecording;
}
export interface TimeSegment {
  kind:
    | "establish"
    | "entrance"
    | "reading"
    | "exit"
    | "hold"
    | "thinking"
    | "gap";
  startMs: number;
  endMs: number;
  sourceStartMs: number;
  sourceEndMs: number;
}
export interface CompiledTiming {
  key: string;
  startMs: number;
  endMs: number;
  startFrame: number;
  endFrame: number;
  segments: TimeSegment[];
  thought: ThoughtTiming | null;
  speech: SpeechBoundaries | null;
  recording?: SpeechRecording & { startMs: number };
  thinkingRecording?: SpeechRecording & { startMs: number };
}

/** Compile absolute boundaries before rounding. No drift from per-cue frame rounding. */
export function compileTiming(
  inputs: readonly TimingInput[],
  profile: TimingProfile,
  fps: number,
): CompiledTiming[] {
  if (!Number.isSafeInteger(fps) || fps < 1 || fps > 120)
    throw new Error("FPS must be an integer from 1 to 120");
  const cueKeys = new Set(inputs.map((cue) => cue.key));
  if (cueKeys.size !== inputs.length) throw new Error("Duplicate cue keys");
  for (const key of Object.keys(profile.overrides))
    if (!cueKeys.has(key)) throw new Error(`Unknown override cue: ${key}`);
  let cursor = 0;
  return inputs.map((input) => {
    if (!Number.isFinite(input.baseDurationMs) || input.baseDurationMs < 0 || input.baseDurationMs === 0 && input.kind !== "thinking")
      throw new Error(`Invalid duration: ${input.key}`);
    const settings = { ...profile, ...profile.overrides[input.key] };
    const speech = input.speech;
    if (
      speech &&
      !(
        0 <= speech.showAtMs &&
        speech.showAtMs <= speech.readAtMs &&
        speech.readAtMs <= speech.hideAtMs &&
        speech.hideAtMs <= speech.hiddenAtMs &&
        speech.hiddenAtMs <= input.baseDurationMs
      )
    )
      throw new Error(`Invalid speech boundaries: ${input.key}`);
    if (
      input.recording &&
      (!speech && input.kind !== "thinking" ||
        !Number.isFinite(input.recording.durationMs) ||
        input.recording.durationMs <= 0)
    )
      throw new Error(
        `Recording requires a spoken cue and positive duration: ${input.key}`,
      );
    if (
      input.thinkingRecording &&
      (!Number.isFinite(input.thinkingRecording.durationMs) ||
        input.thinkingRecording.durationMs <= 0)
    )
      throw new Error(
        `Thinking recording requires a positive duration: ${input.key}`,
      );
    if (input.kind === "thinking" && (!input.thinking?.trim() || speech))
      throw new Error(`Thinking moment requires thought text without speech: ${input.key}`);
    const segments: TimeSegment[] = [];
    let time = 0;
    const add = (
      kind: TimeSegment["kind"],
      from: number,
      to: number,
      duration: number,
    ) => {
      if (!Number.isFinite(duration) || duration < 0)
        throw new Error(`Invalid ${kind} duration: ${input.key}`);
      segments.push({
        kind,
        startMs: time,
        endMs: time + duration,
        sourceStartMs: from,
        sourceEndMs: to,
      });
      time += duration;
    };
    const motion = settings.motionScale ?? 1;
    let thought = thoughtTiming(input.thinking, speech, {readingRate: settings.thinkingRate, motionScale: motion, minimumReadingMs:input.minimumThinkingMs});
    const thinkingRecording = input.kind === "thinking" ? input.recording : input.thinkingRecording;
    if (thought && thinkingRecording) {
      const delta = Math.max(thinkingRecording.durationMs, input.minimumThinkingMs ?? 0) - (thought.hideAtMs - thought.readAtMs);
      thought = {...thought, hideAtMs: thought.hideAtMs + delta, returnAtMs: thought.returnAtMs + delta, duration: thought.duration + delta};
    }
    const thoughtDuration = thought?.duration ?? 0;
    const addThought = () => {
      if (thought)
        add("thinking", input.sourceElapsedMs ?? thought.insertAt, input.sourceElapsedMs ?? thought.insertAt, thoughtDuration);
    };
    if (speech) {
      if (!input.speechEstablished) add(
        "establish",
        0,
        speech.showAtMs,
        settings.establishingHoldMs ?? speech.showAtMs * motion,
      );
      addThought();
      add(
        "entrance",
        speech.showAtMs,
        speech.readAtMs,
        (speech.readAtMs - speech.showAtMs) * motion,
      );
      const reading = speech.hideAtMs - speech.readAtMs;
      add(
        "reading",
        speech.readAtMs,
        speech.hideAtMs,
        input.recording
          ? Math.max(input.recording.durationMs, input.readingHold ? input.minimumDurationMs ?? 0 : 0)
          : Math.max(input.readingHold ? input.minimumDurationMs ?? 0 : 0,
              Math.min(3000, reading),
              reading / (settings.readingRate ?? 1),
            ),
      );
      add(
        "exit",
        speech.hideAtMs,
        speech.hiddenAtMs,
        (speech.hiddenAtMs - speech.hideAtMs) * motion,
      );
      add(
        "hold",
        speech.hiddenAtMs,
        input.baseDurationMs,
        settings.postSpeechHoldMs ?? input.baseDurationMs - speech.hiddenAtMs,
      );
      add(
        "gap",
        input.baseDurationMs,
        input.baseDurationMs,
        settings.conversationGapMs ?? 0,
      );
    } else if (input.kind === "thinking") {
      const lead = input.thinkingLeadInMs ?? 0;
      if (lead) add("establish",0,lead,lead * motion);
      if (input.thinkingEstablishMs) add("establish",lead,input.sourceElapsedMs ?? lead + input.thinkingEstablishMs,settings.establishingHoldMs ?? input.thinkingEstablishMs * motion);
      addThought();
    } else {
      addThought();
      const duration =
        input.kind === "opening" ? input.baseDurationMs : input.kind === "ballot"
          ? (settings.ballotHoldMs ?? input.baseDurationMs)
          : input.kind === "tally"
            ? (settings.tallyHoldMs ?? input.baseDurationMs)
            : input.readingHold ? Math.max(input.baseDurationMs * motion, input.minimumDurationMs ?? 0) : input.baseDurationMs * motion;
      add("hold", 0, input.baseDurationMs, duration);
    }
    if (input.minimumDurationMs !== undefined) {
      if (!Number.isFinite(input.minimumDurationMs) || input.minimumDurationMs < 0) throw new Error(`Invalid reading minimum: ${input.key}`);
      if (time < input.minimumDurationMs) add("hold",input.baseDurationMs,input.baseDurationMs,input.minimumDurationMs-time);
    }
    if (time <= 0 || !Number.isFinite(cursor + time))
      throw new Error(`Cue has no finite playable duration: ${input.key}`);
    const thoughtSegment = segments.find(
      (segment) => segment.kind === "thinking",
    );
    const actualThought =
      thought && thoughtSegment
        ? {
            ...thought,
            insertAt: thoughtSegment.startMs,
            duration: thoughtDuration,
          }
        : null;
    const boundary = (kind: TimeSegment["kind"], edge: "startMs" | "endMs") =>
      segments.find((s) => s.kind === kind)![edge];
    const compiledSpeech = speech
      ? {
          showAtMs: boundary("entrance", "startMs"),
          readAtMs: boundary("reading", "startMs"),
          hideAtMs: boundary("reading", "endMs"),
          hiddenAtMs: boundary("exit", "endMs"),
        }
      : null;
    const startMs = cursor;
    cursor += time;
    return {
      key: input.key,
      startMs,
      endMs: cursor,
      startFrame: Math.ceil((startMs * fps) / 1000),
      endFrame: Math.ceil((cursor * fps) / 1000),
      segments,
      thought: actualThought,
      speech: compiledSpeech,
      ...(input.recording && (compiledSpeech || actualThought)
        ? {
            recording: {
              ...input.recording,
              startMs: startMs + (compiledSpeech?.readAtMs ?? actualThought!.insertAt + actualThought!.readAtMs),
            },
          }
        : {}),
      ...(input.thinkingRecording && input.kind !== "thinking" && actualThought
        ? {
            thinkingRecording: {
              ...input.thinkingRecording,
              startMs: startMs + actualThought.insertAt + actualThought.readAtMs,
            },
          }
        : {}),
    };
  });
}

/** Convert edited timing to the source stage's clock without stretching a speech recording. */
export function sampleTiming(cue: CompiledTiming, absoluteMs: number) {
  const local = Math.max(
    0,
    Math.min(cue.endMs - cue.startMs, absoluteMs - cue.startMs),
  );
  const segment =
    cue.segments.find((s) => local >= s.startMs && local < s.endMs) ??
    cue.segments.at(-1)!;
  const fraction =
    segment.endMs === segment.startMs
      ? 1
      : Math.max(
          0,
          Math.min(
            1,
            (local - segment.startMs) / (segment.endMs - segment.startMs),
          ),
        );
  const elapsedMs =
    segment.sourceStartMs +
    fraction * (segment.sourceEndMs - segment.sourceStartMs);
  return { elapsedMs, thought: sampleThought(local, cue.thought) };
}
