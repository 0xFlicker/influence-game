import { validateCanonicalPresentationCueIR } from "@influence/engine/presentation-ir";
import type { ProductionFrameRange } from "@influence/engine/production-moments/settings";
import { assertNoPrivateFields } from "./source";
import type { ExportCue } from "./cues";
import {
  canonicalCueIREquals,
  compileExportCueIR,
  hasPuzzlerPublicPrivateEvidence,
  hasWerewolfCueMysteryPrivateEvidence,
} from "./presentation-ir";
import type { CompiledTiming, TimingProfile } from "./timing";
import type { AudioSchedule } from "./audio";
import type { CachedAsset } from "./assets";
export interface ReplayManifest {
  pages?: Record<string, string[]>;
  layouts?: Record<
    string,
    import("../../components/watch/bubble-typography").BubbleTypography
  >;
  schema: "house.replay-export";
  version: 2;
  game: {
    id: string;
    slug: string;
    kind: "influence" | "werewolf" | "puzzler";
    audience?: "mystery" | "omniscient" | "public" | "combined" | "operator";
  };
  width: number;
  height: number;
  fps: number;
  reducedMotion: boolean;
  thinking: boolean;
  profile: TimingProfile;
  cues: ExportCue[];
  timeline: CompiledTiming[];
  assets: Record<string, CachedAsset>;
  staticFiles: Record<string, string>;
  boundary: {
    sourceHash?: string;
    selectionHash?: string;
    eventSequence?: number;
    transcriptCount?: number;
    cursor?: number;
    publicationCutoff?: string;
    publications?: Record<string, number>;
  };
  audio: AudioSchedule;
  range: { fromFrame: number; untilFrame: number };
  revision: string;
  dirty: boolean;
}
export function clampPresentationRange(
  totalFrames: number,
  range?: ProductionFrameRange,
): ProductionFrameRange {
  if (!Number.isSafeInteger(totalFrames) || totalFrames < 1) {
    throw new Error("Replay timeline must contain at least one frame");
  }
  if (!range) return { fromFrame: 0, untilFrame: totalFrames };
  if (
    !Number.isSafeInteger(range.fromFrame) ||
    !Number.isSafeInteger(range.untilFrame) ||
    range.fromFrame < 0 ||
    range.untilFrame <= range.fromFrame
  ) {
    throw new Error("Invalid presentation frame range");
  }
  const untilFrame = Math.min(totalFrames, Math.max(1, range.untilFrame));
  const fromFrame = Math.min(untilFrame - 1, Math.max(0, range.fromFrame));
  return { fromFrame, untilFrame };
}

export function cueIndexAt(
  timeline: readonly CompiledTiming[],
  timeMs: number,
): number {
  let low = 0,
    high = timeline.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (timeline[mid]!.startMs <= timeMs) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Loaded local bundles are data, never arbitrary paths or network instructions. */
export function validateManifest(value: ReplayManifest): void {
  if (
    !value ||
    value.schema !== "house.replay-export" ||
    value.version !== 2 ||
    !Array.isArray(value.cues) ||
    !value.cues.length ||
    value.cues.length !== value.timeline?.length ||
    !value.staticFiles ||
    !value.assets
  )
    throw new Error("Invalid or obsolete replay bundle; re-prepare it from the game with the current exporter");
  if (
    ![value.width, value.height].every(
      (n) => Number.isSafeInteger(n) && n >= 128 && n <= 7680 && n % 2 === 0,
    ) ||
    !Number.isSafeInteger(value.fps) ||
    value.fps < 1 ||
    value.fps > 120
  )
    throw new Error("Invalid bundle dimensions/FPS");
  const disallowPrivate =
    value.game.audience === "mystery" ||
    (value.game.kind === "puzzler" && value.game.audience === "public");
  if (disallowPrivate) {
    if (value.thinking) throw new Error("Mystery cannot enable thinking");
    assertNoPrivateFields(value.cues.map((cue) => cue.picture));
  }
  for (const hash of [value.boundary.sourceHash,value.boundary.selectionHash])
    if (hash !== undefined && !/^sha256:[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid production source/selection checksum");
  const keys = new Set<string>();
  const authorizedSpeechClips: Array<{ asset: string; startMs: number; endMs: number }> = [];
  const authorizedMusicAssets = new Set<string>();
  const authorizedEffectAssets = new Set<string>();
  let boundary = 0;
  for (const [index, cue] of value.cues.entries()) {
    const time = value.timeline[index]!;
    if (
      keys.has(cue.timing.key) ||
      time.key !== cue.timing.key ||
      time.startMs !== boundary ||
      !Number.isFinite(time.endMs) ||
      time.endMs <= time.startMs ||
      time.startFrame !== Math.ceil((time.startMs * value.fps) / 1000) ||
      time.endFrame !== Math.ceil((time.endMs * value.fps) / 1000) ||
      !time.segments.length
    )
      throw new Error("Invalid or discontinuous bundle timeline");
    keys.add(time.key);
    boundary = time.endMs;
    const expectedIr = compileExportCueIR(cue);
    if (cue.ir !== undefined && !canonicalCueIREquals(cue.ir, expectedIr)) {
      throw new Error("Manifest cue IR does not match current cue fields");
    }
    if (cue.picture.kind !== value.game.kind && !(value.game.kind === "werewolf" && cue.picture.kind === "werewolf-opening")
      && !(value.game.kind === "influence" && cue.picture.kind === "influence-opening")
      && !(cue.picture.kind === "thinking" && cue.picture.gameKind === value.game.kind))
      throw new Error("Mixed game kinds in bundle");
    if (value.game.audience === "mystery" && cue.picture.kind === "werewolf") {
      if (
        cue.timing.thinking ||
        cue.timing.thinkingRecording ||
        hasWerewolfCueMysteryPrivateEvidence(cue.picture.cue)
      )
        throw new Error("Mystery bundle contains private evidence");
    }
    if (
      value.game.kind === "puzzler" &&
      value.game.audience === "public" &&
      cue.picture.kind === "puzzler" &&
      (cue.picture.thoughtOnly ||
        hasPuzzlerPublicPrivateEvidence(cue.picture.moment, cue.picture.seats))
    ) {
      throw new Error("Public Puzzler bundle contains private evidence");
    }
    if (disallowPrivate) {
      if (
        cue.picture.kind === "thinking" ||
        cue.timing.thinking ||
        cue.timing.thinkingRecording ||
        (cue.picture.kind === "puzzler" && (cue.picture.thoughtOnly || cue.picture.moment.thinking))
      ) {
        throw new Error("Mystery bundle contains private thinking");
      }
      if (
        (time.thought !== null && time.thought !== undefined) ||
        time.thinkingRecording !== undefined ||
        time.segments.some((segment) => segment.kind === "thinking")
      ) {
        throw new Error("Mystery bundle timeline contains private thinking");
      }
      if (time.recording) {
        if (
          !cue.timing.recording ||
          time.recording.assetId !== cue.timing.recording.assetId ||
          time.recording.durationMs !== cue.timing.recording.durationMs ||
          !Number.isFinite(time.recording.startMs) ||
          !Number.isFinite(time.recording.durationMs) ||
          time.recording.durationMs <= 0 ||
          time.recording.startMs < time.startMs ||
          time.recording.startMs + time.recording.durationMs > time.endMs
        ) {
          throw new Error("Restricted bundle timeline contains unauthorized recording");
        }
        authorizedSpeechClips.push({
          asset: time.recording.assetId,
          startMs: time.recording.startMs,
          endMs: time.recording.startMs + time.recording.durationMs,
        });
      } else if (cue.timing.recording) {
        throw new Error("Restricted bundle timeline is missing cue recording");
      }
      if (cue.music?.src) authorizedMusicAssets.add(cue.music.src);
      if (cue.picture.kind === "influence-opening" && cue.picture.cue.opening.musicUrl) {
        authorizedMusicAssets.add(cue.picture.cue.opening.musicUrl);
      }
      if (cue.picture.kind === "werewolf-opening") {
        if (cue.picture.cue.opening.musicUrl) {
          authorizedMusicAssets.add(cue.picture.cue.opening.musicUrl);
        }
        if (cue.picture.cue.opening.effectUrl) {
          authorizedEffectAssets.add(cue.picture.cue.opening.effectUrl);
        }
      }
    }
    validateCanonicalPresentationCueIR(expectedIr, { gameKind: value.game.kind, disallowPrivate });
  }
  if (
    !Number.isFinite(value.audio?.durationMs) ||
    value.audio.durationMs < boundary
  )
    throw new Error("Invalid bundle duration");
  const totalFrames = Math.ceil((value.audio.durationMs * value.fps) / 1000);
  if (
    !value.range ||
    !Number.isSafeInteger(value.range.fromFrame) ||
    !Number.isSafeInteger(value.range.untilFrame) ||
    value.range.fromFrame < 0 ||
    value.range.untilFrame <= value.range.fromFrame ||
    value.range.untilFrame > totalFrames
  )
    throw new Error("Invalid bundle frame range");
  if (!Array.isArray(value.audio.clips))
    throw new Error("Invalid bundle audio schedule");
  const scheduledSpeechClips: Array<{ asset: string; startMs: number; endMs: number; offsetMs: number }> = [];
  for (const clip of value.audio.clips) {
    if (
      (clip.purpose !== "music" && clip.purpose !== "speech" && clip.purpose !== "effects") ||
      !value.assets[clip.asset] ||
      ![
        clip.startMs,
        clip.endMs,
        clip.offsetMs,
        clip.gain,
        clip.fadeInMs,
        clip.fadeOutMs,
      ].every(Number.isFinite) ||
      clip.startMs < 0 ||
      clip.endMs <= clip.startMs ||
      clip.endMs > value.audio.durationMs ||
      clip.offsetMs < 0 ||
      clip.gain < 0 ||
      clip.gain > 1
    )
      throw new Error("Invalid bundle audio clip");
    if (disallowPrivate) {
      if (clip.purpose === "speech") {
        scheduledSpeechClips.push({
          asset: clip.asset,
          startMs: clip.startMs,
          endMs: clip.endMs,
          offsetMs: clip.offsetMs,
        });
      } else if (clip.purpose === "music" && !authorizedMusicAssets.has(clip.asset)) {
        throw new Error("Restricted bundle audio schedule contains unauthorized music clip");
      } else if (clip.purpose === "effects" && !authorizedEffectAssets.has(clip.asset)) {
        throw new Error("Restricted bundle audio schedule contains unauthorized effects clip");
      }
    }
  }
  if (disallowPrivate) {
    if (scheduledSpeechClips.length !== authorizedSpeechClips.length) {
      throw new Error("Restricted bundle audio schedule contains unauthorized speech clip");
    }
    const compareClip = (
      a: { asset: string; startMs: number; endMs: number },
      b: { asset: string; startMs: number; endMs: number },
    ) => a.startMs - b.startMs || a.endMs - b.endMs || a.asset.localeCompare(b.asset);
    const sortedActual = [...scheduledSpeechClips].sort(compareClip);
    const sortedExpected = [...authorizedSpeechClips].sort(compareClip);
    for (let i = 0; i < sortedActual.length; i += 1) {
      const actual = sortedActual[i]!;
      const expected = sortedExpected[i]!;
      if (
        actual.asset !== expected.asset ||
        actual.startMs !== expected.startMs ||
        actual.endMs !== expected.endMs ||
        actual.offsetMs !== 0
      ) {
        throw new Error("Restricted bundle audio schedule does not match authorized speech timeline");
      }
    }
  }
  const walk = (item: unknown, key = "", parent = "") => {
    if (
      typeof item === "string" &&
      (/url$|^src$/i.test(key) ||
        /wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent)) &&
      item &&
      !item.startsWith("assets/")
    )
      throw new Error("Bundle contains an unfrozen media URL");
    if (Array.isArray(item)) item.forEach((child) => walk(child, key, parent));
    else if (item && typeof item === "object")
      for (const [name, child] of Object.entries(item)) walk(child, name, key);
  };
  walk(value.cues);
}
