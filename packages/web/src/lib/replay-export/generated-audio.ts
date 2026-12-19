import type { PublishedAudioTrack } from "@influence/engine/audio-track";
import { puzzlerNarratorText } from "@influence/engine/puzzler/narrator-text";
import type { ProductionRecording } from "@influence/engine/production-moments/recordings";
import type { PresentationMoment } from "./presentation";
import type { CachedAsset } from "./assets";
import type { ExportCue } from "./cues";

export function recordingIdentity(cue: ExportCue) {
  if (cue.speech) return cue.speech;
  if (cue.picture.kind === "thinking" && cue.timing.thinking && cue.momentId) return {
    messageId: cue.momentId, speakerId: cue.picture.actor.id, text: cue.timing.thinking,
  };
  if (cue.picture.kind === "puzzler" && cue.momentId) {
    if (cue.picture.thoughtOnly && cue.timing.thinking) {
      const speakerId =
        cue.picture.moment.thinking?.actorId ??
        cue.picture.moment.speech?.speakerId ??
        (cue.picture.moment.scene.kind === "play" ? cue.picture.moment.scene.actorId ?? null : null);
      if (speakerId) {
        return { messageId: cue.momentId, speakerId, text: cue.timing.thinking };
      }
    }
    if (!cue.picture.thoughtOnly && cue.picture.moment.scene.kind !== "conversation") {
      const seatNames = new Map(cue.picture.seats.map((seat) => [seat.id, seat.name]));
      const text = puzzlerNarratorText(cue.picture.moment, seatNames);
      if (text) {
        return { messageId: cue.momentId, speakerId: null, text };
      }
    }
  }
  return null;
}
const DEFAULT_AUDIO_CONCURRENCY = 6;
const MAX_AUDIO_CONCURRENCY = 8;

function clampConcurrency(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_AUDIO_CONCURRENCY;
  return Math.max(1, Math.min(MAX_AUDIO_CONCURRENCY, Math.trunc(value)));
}

export function attachCueRecording(
  segment: ExportCue,
  identity: NonNullable<ReturnType<typeof recordingIdentity>>,
  assetId: string,
  durationMs: number,
): ExportCue {
  const needsNarratorSpeechBounds =
    segment.timing.kind !== "thinking"
    && segment.timing.speech === null
    && segment.picture.kind === "puzzler"
    && !segment.picture.thoughtOnly;
  return {
    ...segment,
    ...(needsNarratorSpeechBounds && !segment.speech
      ? {
          speech: {
            messageId: identity.messageId,
            speakerId: identity.speakerId,
            speaker: "The House",
            text: identity.text,
          },
        }
      : {}),
    timing: {
      ...segment.timing,
      ...(needsNarratorSpeechBounds
        ? {
            speech: {
              showAtMs: 0,
              readAtMs: 0,
              hideAtMs: segment.timing.baseDurationMs,
              hiddenAtMs: segment.timing.baseDurationMs,
            },
          }
        : {}),
      recording: { assetId, durationMs },
    },
  };
}

/** Both Studio and CLI bind the exact version to accepted text before preparing media. */
export async function attachGeneratedAudio(input: {
  source: readonly PresentationMoment[]; selectedIds: readonly string[]; publication: PublishedAudioTrack | null;
  hash: (text: string) => string | Promise<string>;
  asset: (clip: PublishedAudioTrack["clips"][number]) => Promise<CachedAsset>;
  signal?: AbortSignal; frozen?: readonly ProductionRecording[];
  concurrency?: number;
}) {
  const selected = new Set(input.selectedIds), assets: Record<string, CachedAsset> = {}, recordings: ProductionRecording[] = [];
  const clips = new Map(input.publication?.clips.map(clip => [clip.momentId, clip]));
  const frozen = new Map(input.frozen?.filter(r => r.versionId).map(r => [r.momentId, r]));
  for (const id of frozen.keys()) if (!clips.has(id)) throw new Error("Frozen audio version is unavailable for this audience");
  interface AudioBindingTask {
    sourceIndex: number;
    moment: PresentationMoment;
    cue: ExportCue;
    identity: NonNullable<ReturnType<typeof recordingIdentity>>;
    clip: PublishedAudioTrack["clips"][number];
  }
  const tasks: AudioBindingTask[] = [];
  for (const [sourceIndex, moment] of input.source.entries()) {
    input.signal?.throwIfAborted();
    const clip = selected.has(moment.id) ? clips.get(moment.id) : undefined;
    if (!clip || input.frozen && !frozen.has(moment.id)) continue;
    const candidates = moment.segments.filter(cue => recordingIdentity(cue));
    if (candidates.length !== 1) throw new Error(`Audio moment lacks one unambiguous accepted line: ${moment.id}`);
    const cue = candidates[0]!, identity = recordingIdentity(cue)!;
    if (identity.speakerId !== clip.speakerId) throw new Error("Generated audio text or speaker changed");
    const expected = frozen.get(moment.id);
    if (expected && (expected.versionId !== clip.versionId || expected.sha256 !== clip.sha256 || expected.textHash !== clip.textHash || expected.speakerId !== clip.speakerId || expected.durationMs !== clip.durationMs)) throw new Error("Frozen audio version changed");
    tasks.push({ sourceIndex, moment, cue, identity, clip });
  }
  const results: Array<{ asset: CachedAsset; task: AudioBindingTask } | undefined> = new Array(tasks.length);
  if (tasks.length > 0) {
    const workerCount = Math.min(clampConcurrency(input.concurrency), tasks.length);
    let nextIndex = 0;
    let failed = false;
    const worker = async () => {
      while (!failed) {
        input.signal?.throwIfAborted();
        const taskIndex = nextIndex++;
        if (taskIndex >= tasks.length) return;
        const task = tasks[taskIndex]!;
        const { cue, identity, clip } = task;
        if (await input.hash(cue.speech?.recordingText ?? identity.text) !== clip.textHash) {
          failed = true;
          throw new Error("Generated audio text or speaker changed");
        }
        input.signal?.throwIfAborted();
        const asset = await input.asset(clip);
        input.signal?.throwIfAborted();
        if (asset.sha256 !== clip.sha256 || asset.mediaType !== "audio" || !asset.durationMs || Math.abs(asset.durationMs - clip.durationMs) > 50) {
          failed = true;
          throw new Error("Generated audio failed integrity validation");
        }
        results[taskIndex] = { asset, task };
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }
  const boundBySourceIndex = new Map<number, { asset: CachedAsset; task: AudioBindingTask }>();
  for (const item of results) {
    if (!item) continue;
    boundBySourceIndex.set(item.task.sourceIndex, item);
  }
  const source: PresentationMoment[] = input.source.map((moment, sourceIndex) => {
    const bound = boundBySourceIndex.get(sourceIndex);
    if (!bound) return moment;
    const { asset, task: { cue, identity, clip } } = bound;
    assets[asset.path] = asset;
    recordings.push({
      momentId: moment.id, messageId: identity.messageId, speakerId: clip.speakerId, textHash: clip.textHash,
      sha256: clip.sha256, durationMs: clip.durationMs, versionId: clip.versionId,
    });
    return {
      ...moment,
      segments: moment.segments.map(segment =>
        segment === cue ? attachCueRecording(segment, identity, asset.path, clip.durationMs) : segment,
      ),
    };
  });
  return { source, assets, recordings };
}
