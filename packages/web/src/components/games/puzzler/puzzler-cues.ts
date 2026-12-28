import type { SceneMoment, SceneRecipe } from "@influence/engine/competitions/scene";
import { puzzlerNarratorText } from "@influence/engine/puzzler/narrator-text";
import { visualSpeechReadingMs } from "@influence/engine/visual-speech";
import type { PuzzlerAudience, PuzzlerSource } from "../../../lib/puzzler-api";
import type { CachedAsset } from "../../../lib/replay-export/assets";
import { compileAudio, type AudioSchedule } from "../../../lib/replay-export/audio";
import type { ExportCue, PuzzlerBoardMode } from "../../../lib/replay-export/cues";
import { withCanonicalIR } from "../../../lib/replay-export/presentation-ir";
import type { ReplayManifest } from "../../../lib/replay-export/manifest";
import type { SpeechAlignment } from "../../../lib/replay-export/speech";
import {
  compileTiming,
  parseTimingProfile,
  type CompiledTiming,
  type SpeechRecording,
  type TimingProfile,
} from "../../../lib/replay-export/timing";
import { DEFAULT_ROOM_BACKDROP } from "../../../app/games/[slug]/components/stage-backdrop";
import { PUZZLER_MUSIC, puzzlerMusic } from "./puzzler-music";
import { sceneConversationCaption, sceneMomentLabel, sceneName } from "./scene-timing";

export type { PuzzlerBoardMode };

export interface PuzzlerAudioClipEntry {
  /** Audio URL or frozen bundle asset path (`assets/...`). */
  assetId: string;
  durationMs: number;
  alignment?: SpeechAlignment[];
}

export interface PuzzlerAudioManifest {
  clips: Readonly<Record<string, PuzzlerAudioClipEntry>>;
}

export interface PuzzlerCuesOptions {
  /** Optional subset of moment IDs (supports bare `moment.id`, `${moment.id}:thinking`, and `${moment.id}:narrator`). */
  selectedIds?: readonly string[];
  /** Enable pre-speech / pre-action ThinkingFocus beats (automatically ignored for `public` audience). */
  thinking?: boolean;
  /** Responsive/export board panel visibility override. */
  boardMode?: PuzzlerBoardMode;
  /** Optional TTS audio manifest keyed by `moment.id`, `${moment.id}:thinking`, `${moment.id}:narrator`. */
  audioManifest?: PuzzlerAudioManifest | null;
  /** Fallback room backdrop URL when a moment has no explicit background asset. */
  fallbackBackgroundUrl?: string;
}

export interface PuzzlerManifestOptions extends PuzzlerCuesOptions {
  width: number;
  height: number;
  fps?: number;
  reducedMotion?: boolean;
  music?: boolean;
  musicVolume?: number;
  profile?: TimingProfile;
  /** Extra frozen or pre-probed assets (e.g. local export bundle audio/image dimensions). */
  assets?: Record<string, CachedAsset>;
  /** Override duration lookup for Puzzler music tracks (defaults to published v1 manifest durations). */
  musicDurationsMs?: Partial<Record<keyof typeof PUZZLER_MUSIC, number>>;
  /** Optional frozen bundle paths (`assets/...`) for Puzzler music tracks when preparing offline exports. */
  musicAssetPaths?: Partial<Record<keyof typeof PUZZLER_MUSIC, string>>;
}

export const PUZZLER_MUSIC_DURATIONS_MS: Readonly<Record<keyof typeof PUZZLER_MUSIC, number>> = {
  rules: 149_880,
  conversation: 149_040,
  play: 149_800,
  results: 94_520,
};

const PUZZLER_SPEECH_ESTABLISH_MS = 200;
const PUZZLER_SPEECH_FADE_MS = 200;
const PUZZLER_SPEECH_HOLD_MS = 100;
const PUZZLER_MIN_PLAY_MS = 4500;
const PUZZLER_MIN_RULES_MS = 4000;
const PUZZLER_MIN_RESULTS_MS = 5000;

export function puzzlerSpeechClipKey(momentId: string): string {
  return momentId;
}

export function puzzlerThinkingClipKey(momentId: string): string {
  return `${momentId}:thinking`;
}

export function puzzlerNarratorClipKey(momentId: string): string {
  return `${momentId}:narrator`;
}

export function resolvePuzzlerBackgroundUrl(
  source: PuzzlerSource,
  scene: SceneRecipe,
  fallbackBackgroundUrl = DEFAULT_ROOM_BACKDROP,
): string {
  if (scene.backgroundAssetId) {
    const matched = source.assets?.find((asset) => asset.id === scene.backgroundAssetId);
    if (matched?.url) return matched.url;
  }
  const firstAsset = source.assets?.[0];
  if (firstAsset?.url) return firstAsset.url;
  return fallbackBackgroundUrl;
}

export function isPuzzlerPublicAudience(audience: PuzzlerAudience | null | undefined): boolean {
  return audience?.kind === "public";
}

function validThinkingText(moment: SceneMoment, allowThinking: boolean): string | null {
  if (!allowThinking || !moment.thinking) return null;
  const text = moment.thinking.text.trim();
  if (!text) return null;
  if (moment.scene.kind === "conversation") {
    return moment.speech && moment.thinking.actorId === moment.speech.speakerId ? text : null;
  }
  if (moment.scene.kind === "play") {
    return moment.scene.actorId && moment.thinking.actorId === moment.scene.actorId ? text : null;
  }
  return null;
}

function resolveClip(
  audioManifest: PuzzlerAudioManifest | null | undefined,
  ...keys: string[]
): PuzzlerAudioClipEntry | undefined {
  if (!audioManifest) return undefined;
  for (const key of keys) {
    const entry = audioManifest.clips[key];
    if (entry && Number.isFinite(entry.durationMs) && entry.durationMs > 0) {
      return entry;
    }
  }
  return undefined;
}

function toSpeechRecording(entry?: PuzzlerAudioClipEntry): SpeechRecording | undefined {
  return entry ? { assetId: entry.assetId, durationMs: entry.durationMs } : undefined;
}

function resultsNarrationText(moment: SceneMoment, source: PuzzlerSource): string {
  const result = moment.result;
  if (!result || !result.orderedPlayerIds.length) return moment.scene.title || "Final standings.";
  if (result.outcome.kind === "selection") {
    const names = result.outcome.playerIds.map((id) => sceneName(source, id, moment.scene));
    if (names.length === 1) return `${names[0]} is selected.`;
    return `Selected: ${names.join(", ")}.`;
  }
  const winner = sceneName(source, result.orderedPlayerIds[0]!, moment.scene);
  return `${winner} takes first place.`;
}

function buildThoughtOnlyCue(
  source: PuzzlerSource,
  moment: SceneMoment,
  thoughtText: string,
  boardMode: PuzzlerBoardMode,
  backgroundUrl: string,
  thinkingClip?: PuzzlerAudioClipEntry,
): ExportCue {
  const actorId = moment.thinking?.actorId ?? moment.speech?.speakerId ?? (moment.scene.kind === "play" ? moment.scene.actorId : undefined);
  const actorName = actorId ? sceneName(source, actorId, moment.scene) : "Contestant";
  const thoughtCatalogId = puzzlerThinkingClipKey(moment.id);
  return {
    momentId: thoughtCatalogId,
    ...(moment.speech ? { previousRoomSpeakerId: moment.speech.previousSpeakerId } : {}),
    timing: {
      key: thoughtCatalogId,
      baseDurationMs: 1,
      kind: "thinking",
      speech: null,
      thinking: thoughtText,
      sourceElapsedMs: PUZZLER_SPEECH_ESTABLISH_MS,
      recording: toSpeechRecording(thinkingClip),
    },
    picture: {
      kind: "puzzler",
      gameId: source.gameId,
      moment,
      seats: source.seats,
      backgroundUrl,
      boardMode,
      thoughtOnly: true,
    },
    label: `${actorName} · Thinking`,
    source: { kind: "puzzler", momentId: moment.id, ordinal: moment.ordinal },
    speech: null,
    music: puzzlerMusic(source.gameId, moment),
    ...(thinkingClip?.alignment ? { alignment: thinkingClip.alignment } : {}),
  };
}

function stripMomentThinking(moment: SceneMoment): SceneMoment {
  if (!moment.thinking) return moment;
  const clean: SceneMoment = { ...moment };
  delete clean.thinking;
  return clean;
}

function buildMomentCue(
  source: PuzzlerSource,
  moment: SceneMoment,
  options: {
    timingKey?: string;
    allowThinking: boolean;
    boardMode: PuzzlerBoardMode;
    backgroundUrl: string;
    audioManifest?: PuzzlerAudioManifest | null;
    speechEstablished?: boolean;
  },
): ExportCue {
  const { allowThinking, boardMode, backgroundUrl, audioManifest, speechEstablished } = options;
  const timingKey = options.timingKey ?? moment.id;
  const thoughtText = validThinkingText(moment, allowThinking);
  const thinkingClip = thoughtText
    ? resolveClip(audioManifest, puzzlerThinkingClipKey(moment.id))
    : undefined;
  const music = puzzlerMusic(source.gameId, moment);
  const label = sceneMomentLabel(moment, source);
  const seatNames = new Map(source.seats.map((seat) => [seat.id, seat.name]));
  const pictureMoment = allowThinking ? moment : stripMomentThinking(moment);
  const basePicture = {
    kind: "puzzler" as const,
    gameId: source.gameId,
    moment: pictureMoment,
    seats: source.seats,
    backgroundUrl,
    boardMode,
  };
  const cueSource = { kind: "puzzler" as const, momentId: moment.id, ordinal: moment.ordinal };

  if (moment.scene.kind === "conversation" && moment.speech) {
    // Strict Wave 1 spoken timing: ONLY spoken message text drives unvoiced reading duration,
    // NEVER player count, names, titles, captions, context blocks, or inventories.
    const speechTextOnly = moment.speech.text;
    const readingMs = Math.max(1200, visualSpeechReadingMs(speechTextOnly));
    const showAtMs = PUZZLER_SPEECH_ESTABLISH_MS;
    const readAtMs = showAtMs + PUZZLER_SPEECH_FADE_MS;
    const hideAtMs = readAtMs + readingMs;
    const hiddenAtMs = hideAtMs + PUZZLER_SPEECH_FADE_MS;
    const baseDurationMs = hiddenAtMs + PUZZLER_SPEECH_HOLD_MS;
    const speechClip = resolveClip(audioManifest, puzzlerSpeechClipKey(moment.id));
    const speakerName = sceneName(source, moment.speech.speakerId, moment.scene);
    const caption = sceneConversationCaption(moment, source);

    return {
      momentId: timingKey,
      previousRoomSpeakerId: moment.speech.previousSpeakerId,
      timing: {
        key: timingKey,
        baseDurationMs,
        kind: "speech",
        speech: { showAtMs, readAtMs, hideAtMs, hiddenAtMs },
        thinking: thoughtText,
        ...(speechEstablished ? { speechEstablished: true as const } : {}),
        ...(speechClip ? { recording: toSpeechRecording(speechClip) } : {}),
        ...(thinkingClip ? { thinkingRecording: toSpeechRecording(thinkingClip) } : {}),
      },
      picture: basePicture,
      label: caption ? `${speakerName} · ${caption}` : label,
      source: cueSource,
      speech: {
        messageId: moment.id,
        speakerId: moment.speech.speakerId,
        speaker: speakerName,
        text: speechTextOnly,
      },
      music,
      ...(speechClip?.alignment ? { alignment: speechClip.alignment } : {}),
    };
  }

  if (moment.scene.kind === "play") {
    const summaryText = moment.scene.text?.trim() ?? "";
    const narratorText = puzzlerNarratorText(moment, seatNames);
    const narratorClip = resolveClip(
      audioManifest,
      puzzlerNarratorClipKey(moment.id),
      moment.id,
    );
    const readableCopy = [moment.scene.action, summaryText].filter(Boolean).join(". ");
    const roomNames = moment.movement?.members.map(id => seatNames.get(id) ?? id).join(" ");
    const minimumDurationMs = roomNames ? Math.max(PUZZLER_MIN_PLAY_MS,
      visualSpeechReadingMs(`${readableCopy} ${roomNames}`)) : PUZZLER_MIN_PLAY_MS;
    const readingMs = Math.max(minimumDurationMs, visualSpeechReadingMs(readableCopy));
    const hasNarratorAudio = Boolean(narratorClip);
    const speechBounds = hasNarratorAudio
      ? { showAtMs: 0, readAtMs: 0, hideAtMs: readingMs, hiddenAtMs: readingMs }
      : null;

    return {
      momentId: timingKey,
      timing: {
        key: timingKey,
        baseDurationMs: readingMs,
        minimumDurationMs,
        kind: "scene",
        speech: speechBounds,
        thinking: thoughtText,
        ...(narratorClip ? { recording: toSpeechRecording(narratorClip) } : {}),
        ...(thinkingClip ? { thinkingRecording: toSpeechRecording(thinkingClip) } : {}),
      },
      picture: basePicture,
      label,
      source: cueSource,
      speech:
        hasNarratorAudio && narratorText
          ? {
              messageId: puzzlerNarratorClipKey(moment.id),
              speakerId: null,
              speaker: "The House",
              text: narratorText,
            }
          : null,
      music,
      ...(narratorClip?.alignment ? { alignment: narratorClip.alignment } : {}),
    };
  }

  if (moment.scene.kind === "rules") {
    const rulesText = moment.scene.rules.join(" ");
    const narratorText = puzzlerNarratorText(moment, seatNames) ?? rulesText;
    const narratorClip = resolveClip(
      audioManifest,
      puzzlerNarratorClipKey(moment.id),
      moment.id,
    );
    const readingMs = Math.max(PUZZLER_MIN_RULES_MS, visualSpeechReadingMs(rulesText));
    const hasNarratorAudio = Boolean(narratorClip);

    return {
      momentId: timingKey,
      timing: {
        key: timingKey,
        baseDurationMs: readingMs,
        minimumDurationMs: PUZZLER_MIN_RULES_MS,
        kind: "scene",
        speech: hasNarratorAudio
          ? { showAtMs: 0, readAtMs: 0, hideAtMs: readingMs, hiddenAtMs: readingMs }
          : null,
        thinking: null,
        ...(narratorClip ? { recording: toSpeechRecording(narratorClip) } : {}),
      },
      picture: basePicture,
      label,
      source: cueSource,
      speech: hasNarratorAudio
        ? {
            messageId: puzzlerNarratorClipKey(moment.id),
            speakerId: null,
            speaker: "The House",
            text: narratorText,
          }
        : null,
      music,
      ...(narratorClip?.alignment ? { alignment: narratorClip.alignment } : {}),
    };
  }

  // results
  const announcement = puzzlerNarratorText(moment, seatNames) ?? resultsNarrationText(moment, source);
  const narratorClip = resolveClip(
    audioManifest,
    puzzlerNarratorClipKey(moment.id),
    moment.id,
  );
  const placementPagesMinMs =
    Math.ceil(Math.max(0, (moment.result?.orderedPlayerIds.length ?? source.seats.length) - 1) / 3) * 2000;
  const minResultsMs = Math.max(PUZZLER_MIN_RESULTS_MS, placementPagesMinMs);
  const readingMs = Math.max(minResultsMs, visualSpeechReadingMs(announcement));
  const hasNarratorAudio = Boolean(narratorClip);

  return {
    momentId: timingKey,
    timing: {
      key: timingKey,
      baseDurationMs: readingMs,
      minimumDurationMs: minResultsMs,
      readingHold: true,
      kind: "result",
      speech: hasNarratorAudio
        ? { showAtMs: 0, readAtMs: 0, hideAtMs: readingMs, hiddenAtMs: readingMs }
        : null,
      thinking: null,
      ...(narratorClip ? { recording: toSpeechRecording(narratorClip) } : {}),
    },
    picture: basePicture,
    label,
    source: cueSource,
    speech: hasNarratorAudio
      ? {
          messageId: puzzlerNarratorClipKey(moment.id),
          speakerId: null,
          speaker: "The House",
          text: announcement,
        }
      : null,
    music,
    ...(narratorClip?.alignment ? { alignment: narratorClip.alignment } : {}),
  };
}

/**
 * Compile a materialized `PuzzlerSource` into unified HouseReplay `ExportCue[]`.
 * Supports full sequences, moment-subset cuts, Studio `${moment.id}:narrator` cuts,
 * and isolated `${moment.id}:thinking` thought-only cuts.
 */
export function buildPuzzlerExportCues(
  source: PuzzlerSource,
  options: PuzzlerCuesOptions = {},
): ExportCue[] {
  const boardMode = options.boardMode ?? "auto";
  const allowThinking = Boolean(options.thinking) && !isPuzzlerPublicAudience(source.audience);
  const fallbackBg = options.fallbackBackgroundUrl ?? DEFAULT_ROOM_BACKDROP;
  const momentsById = new Map(source.moments.map((moment) => [moment.id, moment]));

  if (options.selectedIds) {
    const seen = new Set<string>();
    const seenScenes = new Set<string>();
    const cues: ExportCue[] = [];
    for (const rawId of options.selectedIds) {
      if (seen.has(rawId)) {
        throw new Error(`Selected cut contains duplicate moment id: ${rawId}`);
      }
      seen.add(rawId);

      if (rawId.endsWith(":thinking")) {
        const baseId = rawId.slice(0, -":thinking".length);
        const moment = momentsById.get(baseId);
        if (!moment) throw new Error(`Selected cut references unknown moment: ${rawId}`);
        const thoughtText = validThinkingText(moment, !isPuzzlerPublicAudience(source.audience));
        if (!thoughtText) {
          throw new Error(`Selected thinking moment has no authorized thought: ${rawId}`);
        }
        const thinkingClip = resolveClip(options.audioManifest, rawId);
        cues.push(
          buildThoughtOnlyCue(
            source,
            moment,
            thoughtText,
            boardMode,
            resolvePuzzlerBackgroundUrl(source, moment.scene, fallbackBg),
            thinkingClip,
          ),
        );
        continue;
      }

      const isNarratorId = rawId.endsWith(":narrator");
      const baseId = isNarratorId ? rawId.slice(0, -":narrator".length) : rawId;
      const moment = momentsById.get(baseId);
      if (!moment) throw new Error(`Selected cut references unknown moment: ${rawId}`);
      if (isNarratorId && moment.scene.kind === "conversation") {
        throw new Error(`Selected narrator moment is not a narrated scene: ${rawId}`);
      }
      if (seenScenes.has(moment.id)) {
        throw new Error(`Selected cut contains duplicate moment id: ${rawId}`);
      }
      seenScenes.add(moment.id);
      const precededByOwnThought =
        cues.at(-1)?.timing.key === puzzlerThinkingClipKey(moment.id);
      cues.push(
        buildMomentCue(source, moment, {
          timingKey: rawId,
          allowThinking: allowThinking && !precededByOwnThought,
          boardMode,
          backgroundUrl: resolvePuzzlerBackgroundUrl(source, moment.scene, fallbackBg),
          audioManifest: options.audioManifest,
          speechEstablished: precededByOwnThought,
        }),
      );
    }
    return cues.map(withCanonicalIR);
  }

  return source.moments.map((moment) =>
    withCanonicalIR(
      buildMomentCue(source, moment, {
        allowThinking,
        boardMode,
        backgroundUrl: resolvePuzzlerBackgroundUrl(source, moment.scene, fallbackBg),
        audioManifest: options.audioManifest,
      }),
    ),
  );
}

function buildAudioAssets(
  cues: readonly ExportCue[],
  options: PuzzlerManifestOptions,
): Record<string, CachedAsset> {
  const assets: Record<string, CachedAsset> = { ...(options.assets ?? {}) };
  const durations = { ...PUZZLER_MUSIC_DURATIONS_MS, ...(options.musicDurationsMs ?? {}) };

  const addAudio = (assetId: string, durationMs: number) => {
    if (!assets[assetId]) {
      assets[assetId] = {
        path: assetId,
        sha256: assetId,
        mediaType: "audio",
        durationMs,
      };
    }
  };

  for (const [kind, track] of Object.entries(PUZZLER_MUSIC) as [
    keyof typeof PUZZLER_MUSIC,
    (typeof PUZZLER_MUSIC)[keyof typeof PUZZLER_MUSIC],
  ][]) {
    addAudio(options.musicAssetPaths?.[kind] ?? track.src, durations[kind]);
  }

  for (const cue of cues) {
    if (cue.timing.recording) {
      addAudio(cue.timing.recording.assetId, cue.timing.recording.durationMs);
    }
    if (cue.timing.thinkingRecording) {
      addAudio(cue.timing.thinkingRecording.assetId, cue.timing.thinkingRecording.durationMs);
    }
  }
  return assets;
}

export interface CompiledPuzzlerReplay {
  cues: ExportCue[];
  timeline: CompiledTiming[];
  audio: AudioSchedule;
  manifest: ReplayManifest;
}

/**
 * Compile a complete `ReplayManifest` for Puzzler consumable directly by `HouseReplay` (`ReplayFrame`).
 */
export function buildPuzzlerReplayManifest(
  source: PuzzlerSource,
  options: PuzzlerManifestOptions,
): CompiledPuzzlerReplay {
  const fps = options.fps ?? 30;
  const profile = options.profile ?? parseTimingProfile({ ending: { holdMs: 1200 } });
  const rawCues = buildPuzzlerExportCues(source, options);
  const cues = rawCues.map((cue) => {
    if (!options.music) return { ...cue, music: null };
    if (!cue.music || !options.musicAssetPaths || cue.picture.kind !== "puzzler") return cue;
    const frozenSrc = options.musicAssetPaths[cue.picture.moment.scene.kind];
    return frozenSrc ? { ...cue, music: { ...cue.music, src: frozenSrc } } : cue;
  });
  const assets = buildAudioAssets(cues, options);
  const timeline = cues.length > 0 ? compileTiming(cues.map((cue) => cue.timing), profile, fps) : [];
  const audio: AudioSchedule =
    timeline.length > 0
      ? compileAudio(
          cues,
          timeline,
          assets,
          profile,
          options.music ?? false,
          options.musicVolume ?? 0.3,
        )
      : { clips: [], durationMs: 0 };

  const untilFrame = Math.max(1, Math.ceil((audio.durationMs * fps) / 1000));
  const audience =
    source.audience.kind === "seat" ? "operator" : source.audience.kind;
  const hasThinking = cues.some(
    (cue) =>
      cue.timing.kind === "thinking" ||
      Boolean(cue.timing.thinking) ||
      (cue.picture.kind === "puzzler" && Boolean(cue.picture.thoughtOnly)),
  );

  const manifest: ReplayManifest = {
    schema: "house.replay-export",
    version: 2,
    game: {
      id: source.gameId,
      slug: source.gameId,
      kind: "puzzler",
      audience,
    },
    width: options.width,
    height: options.height,
    fps,
    reducedMotion: options.reducedMotion ?? false,
    thinking: hasThinking,
    profile,
    cues,
    timeline,
    assets,
    staticFiles: {},
    boundary: {
      ...(source.sourceDigest.startsWith("sha256:") && source.sourceDigest.length === 71
        ? { sourceHash: source.sourceDigest }
        : {}),
    },
    audio,
    range: { fromFrame: 0, untilFrame },
    revision: source.sourceDigest,
    dirty: false,
  };

  return { cues, timeline, audio, manifest };
}
