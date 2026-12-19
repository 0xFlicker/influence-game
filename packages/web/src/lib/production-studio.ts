import {
  BUILTIN_HOUSE_IMAGE_DIMENSIONS,
  getPrewarmedBuiltinImage,
  prewarmBuiltinHouseImages,
} from "./builtin-house-images";
import { getHousePortraitKey, HOUSE_PORTRAIT_KEYS } from "@influence/engine/house-personas";
export { BUILTIN_HOUSE_IMAGE_DIMENSIONS, prewarmBuiltinHouseImages };
import type { ProductionCatalog } from "@influence/engine/production-moments";
import type { ProductionRecording } from "@influence/engine/production-moments/recordings";
import type { PublishedAudioClip, PublishedAudioTrack } from "@influence/engine/audio-track";
import type { CachedAsset } from "./replay-export/assets";
import { withCanonicalIR } from "./replay-export/presentation-ir";
import type { ExportCue } from "./replay-export/cues";
import { attachCueRecording, recordingIdentity } from "./replay-export/generated-audio";
import { resolveApiUrl, type GameStatus } from "./api";
import { resolvePublicMediaUrl, type PublicMediaDelivery } from "./public-media-delivery";
import { bindInfluenceProductionPresentation, bindWerewolfProductionPresentation } from "./replay-export/production-presentation";
import type { PuzzlerSource } from "./puzzler-api";
import { buildPuzzlerExportCues, PUZZLER_MUSIC_DURATIONS_MS } from "../components/games/puzzler/puzzler-cues";
import { PUZZLER_MUSIC } from "../components/games/puzzler/puzzler-music";
import type { PresentationMoment } from "./replay-export/presentation";
import { loadProductionReplaySource, type ProductionSnapshot, type ProductionAnnotation, type ProductionSourceInput } from "./replay-export/production-source";
import type { ReadReplayJsonInit } from "./replay-export/source";
export type { ProductionSnapshot } from "./replay-export/production-source";
export type MomentAnnotation = ProductionAnnotation;

export const DEFAULT_PREVIEW_CONCURRENCY = 6;
export const MAX_PREVIEW_CONCURRENCY = 8;
export const DEFAULT_PREVIEW_WINDOW_RADIUS = 10;

/** Known immutable v1 House score and opening audio durations so preview compiles synchronously. */
const BUILTIN_HOUSE_AUDIO_DURATIONS_MS: Readonly<Record<string, number>> = {
  "/music/influence/v1/an-invitation-to-power.mp3": 163_200,
  "/music/influence/v1/good-company.mp3": 218_520,
  "/music/influence/v1/terms-and-conditions.mp3": 199_600,
  "/music/influence/v1/names-on-the-table.mp3": 199_200,
  "/music/influence/v1/the-empty-chair.mp3": 207_840,
  "/music/influence/v1/the-last-word.mp3": 159_200,
  "/music/werewolf/v1/lantern-to-fang-v1.mp3": 194_080,
  "/music/werewolf/v1/the-circle-closes-v1.mp3": 163_520,
  "/music/werewolf/v1/wolves-at-the-festival-v1.mp3": 193_560,
  "/music/werewolf/v1/lanterns-still-burning-v1.mp3": 177_680,
  "/visual/werewolf/opening-v1/lantern-shadows.mp3": 187_400,
  "/visual/werewolf/opening-v1/lantern-effects.mp3": 5_184,
  "/visual/werewolf/opening-v1/door-effects.mp3": 5_184,
  [PUZZLER_MUSIC.rules.src]: PUZZLER_MUSIC_DURATIONS_MS.rules,
  [PUZZLER_MUSIC.conversation.src]: PUZZLER_MUSIC_DURATIONS_MS.conversation,
  [PUZZLER_MUSIC.play.src]: PUZZLER_MUSIC_DURATIONS_MS.play,
  [PUZZLER_MUSIC.results.src]: PUZZLER_MUSIC_DURATIONS_MS.results,
};

const PERSONA_PORTRAIT_KEYS: ReadonlySet<string> = new Set(HOUSE_PORTRAIT_KEYS);
const MAX_DECODED_IMAGE_CACHE = 128;

export function builtinHouseImageAssets(): Record<string, CachedAsset> {
  const assets: Record<string, CachedAsset> = {};
  for (const [path, dimensions] of Object.entries(BUILTIN_HOUSE_IMAGE_DIMENSIONS)) {
    assets[path] = {
      path,
      sha256: "builtin-preview",
      mediaType: "image",
      width: dimensions.width,
      height: dimensions.height,
    };
  }
  return assets;
}

export interface ProductionCapabilities {
  visualRead: boolean; sceneRepair: boolean; editorial: boolean; policy: boolean; resume: boolean;
  influenceRecovery: boolean; formRepair: boolean; episodeRead: boolean; episodeEdit: boolean; trailerRead: boolean; trailerRender: boolean;
}
export interface ProductionLibraryGame {
  id: string; slug: string; gameKind: "influence" | "werewolf" | "puzzler"; status: GameStatus;
  createdAt: string; hidden: boolean; playerCount: number; title: string | null; namingStatus: string | null;
  needsAttention: boolean; recovery: "influence" | "scene" | "form" | "visual" | null; capabilities: ProductionCapabilities;
}
export interface ProductionLibraryPage { items: ProductionLibraryGame[]; skippedInvalidPauses: number; nextCursor: string | null }
export const productionGameRoot = (gameId: string) => `/api/admin/production/games/${encodeURIComponent(gameId)}`;
export interface LoadedProductionSource {
  snapshot: ProductionSnapshot; status: "completed" | "suspended"; title?: string;
  catalog: ProductionCatalog; presentation: PresentationMoment[]; annotations: MomentAnnotation[];
  puzzlerSource?: PuzzlerSource;
}

export function bindPuzzlerProductionPresentation(
  puzzlerSource: PuzzlerSource,
  catalog: ProductionCatalog,
  boardMode: "auto" | "show" | "hide" = "auto",
  fallbackBackgroundUrl?: string,
): PresentationMoment[] {
  const ids = catalog.moments.map(moment => moment.id);
  const cues = buildPuzzlerExportCues(puzzlerSource, {
    selectedIds: ids,
    thinking: false,
    boardMode,
    ...(fallbackBackgroundUrl !== undefined ? { fallbackBackgroundUrl } : {}),
  });
  return catalog.moments.map((moment, index) => {
    const cue = cues[index]!;
    // Strip selection-dependent speechEstablished from unbound source segments;
    // compilePresentation derives it strictly from the final selected sequence.
    const { speechEstablished: _selectionDependent, ...cleanTiming } = cue.timing;
    void _selectionDependent;
    return {
      id: moment.id,
      segments: [withCanonicalIR({ ...cue, momentId: moment.id, timing: cleanTiming })],
    };
  });
}

export interface PreviewMediaCache {
  assets: Map<string, CachedAsset>;
  urls: Map<string, string>;
  /** Optional bounded decoded HTMLImageElement refs to keep active cast/room bitmaps hot in browser memory cache. */
  decodedImages?: Map<string, HTMLImageElement>;
}

export interface PreviewMediaProgress {
  loaded: number;
  total: number;
  windowStart: number;
  windowEnd: number;
}

export interface PreviewAudioAssetMetadata extends CachedAsset {
  url: string;
  mediaType: "audio";
  durationMs: number;
}

export interface PreviewAudioMetadataResult {
  source: PresentationMoment[];
  assets: Record<string, CachedAsset>;
  metadata: Record<string, PreviewAudioAssetMetadata>;
  recordings: ProductionRecording[];
  clips: PublishedAudioClip[];
  clipIndexByMomentId: Record<string, number>;
}

export interface PreparePreviewMediaWindowOptions {
  signal: AbortSignal;
  cache: PreviewMediaCache;
  privateMedia?: {
    read: (url: string, signal: AbortSignal) => Promise<Blob>;
    urls: Map<string, string>;
  };
  /** Number of cues before and after activeCueIndex to load (default 10). */
  radius?: number;
  /** Bounded concurrent loads (default 6, clamped to 1..8). */
  concurrency?: number;
  /** Also probe any static music/effect tracks referenced in cues (default true). */
  includeMusic?: boolean;
  /** Only resolve private authenticated blobs and music tracks, skipping public image DOM probes. */
  privateOnly?: boolean;
  /** Optional public media delivery config for resolving legacy public media URLs. */
  publicDelivery?: PublicMediaDelivery | null;
  /** Optional probe override (defaults to browser Image/HTMLMediaElement metadata probe). */
  probe?: (url: string, type: "image" | "audio" | "video", signal: AbortSignal) => Promise<Pick<CachedAsset, "width" | "height" | "durationMs">>;
  onAssetReady?: (url: string, asset: CachedAsset, progress: PreviewMediaProgress) => void;
  onProgress?: (progress: PreviewMediaProgress) => void;
}

export interface PreparePreviewCastMediaOptions {
  signal: AbortSignal;
  cache: PreviewMediaCache;
  privateMedia?: {
    read: (url: string, signal: AbortSignal) => Promise<Blob>;
    urls: Map<string, string>;
  };
  /** Bounded concurrent loads (default 6, clamped to 1..8). */
  concurrency?: number;
  /** Maximum distinct cast image URLs to preload on initial burst (default 48). */
  maxUrls?: number;
  /** Optional public media delivery config for resolving legacy public media URLs. */
  publicDelivery?: PublicMediaDelivery | null;
  /** Optional probe override (defaults to browser Image metadata probe). */
  probe?: (url: string, type: "image", signal: AbortSignal) => Promise<Pick<CachedAsset, "width" | "height">>;
  onAssetReady?: (url: string, asset: CachedAsset) => void;
}

export interface PreparePreviewMediaWindowResult {
  windowStart: number;
  windowEnd: number;
  assets: Record<string, CachedAsset>;
  resolved: Record<string, CachedAsset>;
  urls: Record<string, string>;
  loaded: number;
  total: number;
}

export interface PrefetchPreviewAudioWindowOptions {
  signal: AbortSignal;
  cache: PreviewMediaCache;
  read: (url: string, signal: AbortSignal) => Promise<Blob>;
  /** Number of clips before and after activeIndex to prefetch (default 10). */
  radius?: number;
  /** Bounded concurrent downloads (default 6, clamped to 1..8). */
  concurrency?: number;
  /** Verify SHA-256 of downloaded bytes against clip.sha256 (default true). */
  verifySha256?: boolean;
  onClipReady?: (clip: PublishedAudioClip, asset: CachedAsset, progress: PreviewMediaProgress) => void;
  onProgress?: (progress: PreviewMediaProgress) => void;
}

export interface PrefetchPreviewAudioWindowResult {
  windowStart: number;
  windowEnd: number;
  assets: Record<string, CachedAsset>;
  resolved: Record<string, CachedAsset>;
  urls: Record<string, string>;
  loaded: number;
  total: number;
}

function clampConcurrency(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_PREVIEW_CONCURRENCY;
  return Math.max(1, Math.min(MAX_PREVIEW_CONCURRENCY, Math.trunc(value)));
}

function defaultUrlOrigin(): string {
  return typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://localhost";
}

export function isPrivateProductionMediaUrl(url: string): boolean {
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) return false;
  try {
    const pathname = new URL(url, defaultUrlOrigin()).pathname;
    return pathname.startsWith("/api/admin/production/") || pathname.startsWith("/api/puzzler/");
  } catch {
    return false;
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  task: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (!items.length) return;
  const workerCount = Math.min(clampConcurrency(concurrency), items.length);
  let nextIndex = 0;
  let failed = false;
  const worker = async () => {
    while (!failed) {
      signal?.throwIfAborted();
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        await task(items[index]!, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

function prioritizedWindowIndices(length: number, activeIndex: number, radius: number): {
  windowStart: number;
  windowEnd: number;
  order: number[];
} {
  if (length <= 0) return { windowStart: 0, windowEnd: -1, order: [] };
  const clampedActive = Math.max(0, Math.min(length - 1, Math.trunc(activeIndex)));
  const clampedRadius = Math.max(0, Math.trunc(radius));
  const windowStart = Math.max(0, clampedActive - clampedRadius);
  const windowEnd = Math.min(length - 1, clampedActive + clampedRadius);
  const order: number[] = [clampedActive];
  for (let delta = 1; delta <= clampedRadius; delta++) {
    if (clampedActive + delta <= windowEnd) order.push(clampedActive + delta);
    if (clampedActive - delta >= windowStart) order.push(clampedActive - delta);
  }
  return { windowStart, windowEnd, order };
}

function collectMediaUrls(
  value: unknown,
  media: Map<string, "image" | "audio" | "video">,
  publicDelivery?: PublicMediaDelivery | null,
  key = "",
  parent = "",
): unknown {
  if (typeof value === "string" && (/url$|^src$/i.test(key) || /wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent)) && /^(https?:\/\/|\/)/.test(value)) {
    const url = value.startsWith("/api/") ? resolveApiUrl(value) : resolvePublicMediaUrl(value, publicDelivery);
    const type = /music|effect/i.test(key) || key === "src" && parent === "music" ? "audio" : /video/i.test(key) ? "video" : "image";
    if (!media.has(url)) media.set(url, type);
    return url;
  }
  if (Array.isArray(value)) return value.map(child => collectMediaUrls(child, media, publicDelivery, key, parent));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, collectMediaUrls(child, media, publicDelivery, name, key)]));
  }
  return value;
}

function collectStaticAudioUrls(cues: readonly ExportCue[]): Set<string> {
  const urls = new Set<string>();
  for (const cue of cues) {
    if (cue.music?.src) urls.add(cue.music.src);
    if (cue.picture.kind === "influence-opening") {
      if (cue.picture.cue.opening.musicUrl) urls.add(cue.picture.cue.opening.musicUrl);
    } else if (cue.picture.kind === "werewolf-opening") {
      if (cue.picture.cue.opening.musicUrl) urls.add(cue.picture.cue.opening.musicUrl);
      if (cue.picture.cue.opening.effectUrl) urls.add(cue.picture.cue.opening.effectUrl);
    }
  }
  return urls;
}

function retainDecodedImage(
  cache: Map<string, HTMLImageElement> | undefined,
  key: string,
  image: HTMLImageElement,
): void {
  if (!cache) return;
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= MAX_DECODED_IMAGE_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, image);
}

function normalizeCastPersonaAvatar(
  personaKey: string | null | undefined,
  persona: string | null | undefined,
  name: string | null | undefined,
): string | null {
  if (!name) return null;
  const fromKey = personaKey?.trim().toLowerCase();
  const fromPersona = persona?.trim().toLowerCase();
  const resolved =
    (fromKey && PERSONA_PORTRAIT_KEYS.has(fromKey) ? fromKey : null) ??
    (fromPersona && PERSONA_PORTRAIT_KEYS.has(fromPersona) ? fromPersona : null) ??
    getHousePortraitKey(name);
  return `/avatars/personas/${resolved}.png`;
}

function resolvePreviewImageUrl(raw: string, publicDelivery?: PublicMediaDelivery | null): string | null {
  if (!raw || !/^(https?:\/\/|\/)/.test(raw)) return null;
  return raw.startsWith("/api/") ? resolveApiUrl(raw) : resolvePublicMediaUrl(raw, publicDelivery);
}

/**
 * Collect the bounded set of cast character art (full-body cutouts, headshots, fallback persona avatars,
 * and Werewolf wolf forms) across cues so initial Studio preload eliminates frame-0 black flashes in
 * ComposedRoom, SoloPresentation, VotePresentation, and DiaryRoomStage for the whole game.
 */
export function collectPreviewCastImageUrls(
  cues: readonly ExportCue[],
  publicDelivery?: PublicMediaDelivery | null,
  maxUrls = 48,
): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined) => {
    if (!raw || urls.length >= maxUrls) return;
    const resolved = resolvePreviewImageUrl(raw, publicDelivery);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    urls.push(resolved);
  };
  const addPlayer = (player: {
    fullBodyReferenceUrl?: string | null;
    avatarUrl?: string | null;
    persona?: string | null;
    personaKey?: string | null;
    name?: string | null;
  } | null | undefined) => {
    if (!player) return;
    // Prioritize full-body cutouts first so ComposedRoom & SoloPresentation are ready immediately.
    if (player.fullBodyReferenceUrl) add(player.fullBodyReferenceUrl);
    if (player.avatarUrl) add(player.avatarUrl);
    else add(normalizeCastPersonaAvatar(player.personaKey, player.persona, player.name));
  };

  for (const cue of cues) {
    if (urls.length >= maxUrls) break;
    const picture = cue.picture;
    if (picture.kind === "influence") {
      for (const player of picture.roster) addPlayer(player);
      const beat = picture.beat;
      if (beat) {
        if (beat.kind === "portrait" || beat.kind === "diary-highlight" || beat.kind === "two-names-decision") {
          addPlayer(beat.player);
        } else if (beat.kind === "portrait-room" || beat.kind === "alliance-introduction") {
          for (const participant of beat.participants) addPlayer(participant);
        } else if (beat.kind === "elimination-result") {
          addPlayer(beat.player);
        } else if (beat.kind === "canonical-result") {
          for (const player of beat.players) addPlayer(player);
        } else if (
          beat.kind === "safety-chain" ||
          beat.kind === "format-result" ||
          beat.kind === "two-names-stage" ||
          beat.kind === "nominee-selection" ||
          beat.kind === "safety-bounce" ||
          beat.kind === "winner"
        ) {
          if ("roster" in beat && Array.isArray(beat.roster)) {
            for (const player of beat.roster) addPlayer(player);
          }
        }
      }
    } else if (picture.kind === "thinking") {
      addPlayer(picture.actor);
      if (picture.room) {
        for (const player of picture.room.players) addPlayer(player);
      }
      if (picture.chain) {
        for (const player of picture.chain.roster) addPlayer(player);
      }
      if (picture.transformation) {
        for (const wolf of picture.transformation.wolves) {
          add(wolf.originalUrl);
          add(wolf.wolfUrl);
        }
      }
    } else if (picture.kind === "werewolf") {
      for (const player of picture.cue.moment.snapshot.players) addPlayer(player);
      if (picture.cue.moment.wolfForms) {
        for (const url of Object.values(picture.cue.moment.wolfForms)) add(url);
      }
    } else if (picture.kind === "influence-opening") {
      add(picture.fullBodyUrl);
      add(picture.portraitUrl);
      add(picture.fallbackPortraitUrl);
      add(picture.cue.opening.player?.avatarUrl);
    } else if (picture.kind === "werewolf-opening") {
      add(picture.cue.opening.player?.imageUrl);
    } else if (picture.kind === "puzzler") {
      add(picture.backgroundUrl);
      for (const seat of picture.seats) addPlayer(seat);
    }
  }
  return urls;
}

async function probeBrowserMedia(
  source: string,
  originalUrl: string,
  type: "image" | "audio" | "video",
  signal: AbortSignal,
  decodedImageCache?: Map<string, HTMLImageElement>,
): Promise<Pick<CachedAsset, "width" | "height" | "durationMs">> {
  if (type === "image") {
    const warmed = decodedImageCache?.get(source) ?? getPrewarmedBuiltinImage(source);
    if (warmed && warmed.complete && warmed.naturalWidth > 0 && warmed.naturalHeight > 0) {
      return { width: warmed.naturalWidth, height: warmed.naturalHeight };
    }
  }
  const element = type === "image" ? new Image() : document.createElement(type === "video" ? "video" : "audio");
  if (element instanceof HTMLMediaElement) element.preload = "metadata";
  await new Promise<void>((accept, reject) => {
    const timeout = setTimeout(() => done(new Error(`Media metadata timed out: ${originalUrl}`)), 30_000);
    const done = (error?: Error) => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", aborted);
      element.onload = null;
      element.onerror = null;
      if (element instanceof HTMLMediaElement) element.onloadedmetadata = null;
      if (error) {
        element.removeAttribute("src");
        if (element instanceof HTMLMediaElement) element.load();
        reject(error);
      } else accept();
    };
    const aborted = () => done(new DOMException("Preparation cancelled", "AbortError"));
    signal.addEventListener("abort", aborted, { once: true });
    element.onerror = () => done(new Error(`Media could not load: ${originalUrl}`));
    if (element instanceof HTMLImageElement) element.onload = () => done();
    else element.onloadedmetadata = () => done();
    element.src = source;
  });
  signal.throwIfAborted();
  if (element instanceof HTMLImageElement) {
    if (typeof element.decode === "function") {
      try {
        await element.decode();
      } catch {
        // Ignore decode failures after a successful load event (e.g. headless/non-visual DOMs).
      }
      signal.throwIfAborted();
    }
    retainDecodedImage(decodedImageCache, source, element);
    return { width: element.naturalWidth, height: element.naturalHeight };
  }
  const durationMs = element.duration * 1000;
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    element.removeAttribute("src");
    element.load();
    throw new Error(`Media has no finite duration: ${originalUrl}`);
  }
  const dimensions = element instanceof HTMLVideoElement
    ? { width: element.videoWidth, height: element.videoHeight }
    : {};
  element.removeAttribute("src");
  element.load();
  return { durationMs, ...dimensions };
}

function snapshotCacheAssets(cache: PreviewMediaCache): Record<string, CachedAsset> {
  const result: Record<string, CachedAsset> = {};
  for (const [key, asset] of cache.assets) {
    result[key] = asset;
    if (asset.path !== key) result[asset.path] = asset;
  }
  return result;
}

/** Canonical paging and moment binding are shared with the exporter. */
export async function loadProductionStudioSource(read: <T>(url: string, signal: AbortSignal, init?: ReadReplayJsonInit) => Promise<T>, input: ProductionSourceInput & {signal: AbortSignal}): Promise<LoadedProductionSource> {
  const loaded = await loadProductionReplaySource((url, init) => read(url, input.signal, init), input);
  input.signal.throwIfAborted();
  const presentation: PresentationMoment[] = loaded.source.kind === "werewolf"
    ? await bindWerewolfProductionPresentation({source: loaded.source, catalog: loaded.catalog, provenance: loaded.provenance, thoughts: loaded.thoughts})
    : loaded.source.kind === "puzzler"
      ? bindPuzzlerProductionPresentation(loaded.source.puzzlerSource, loaded.catalog, "auto")
      : await bindInfluenceProductionPresentation({source: loaded.source, catalog: loaded.catalog, thoughts: loaded.acceptedThoughts});
  input.signal.throwIfAborted();
  return {
    snapshot: loaded.snapshot,
    status: loaded.status,
    title: loaded.title,
    catalog: loaded.catalog,
    presentation,
    annotations: loaded.annotations,
    ...(loaded.source.kind === "puzzler" ? { puzzlerSource: loaded.source.puzzlerSource } : {}),
  };
}

/** Only library filters return to the library; no signed media, drafts or arbitrary navigation targets. */
export function productionLibraryFilters(params: URLSearchParams): URLSearchParams {
  const result = new URLSearchParams();
  for (const key of ["kind", "status", "search", "attention"]) {
    const value = params.get(key);
    if (value && value.length <= 200) result.set(key, value);
  }
  return result;
}

/**
 * Synchronously binds published audio metadata and built-in static House score durations
 * without downloading or hashing MP3 blobs upfront so Studio can compile and mount immediately.
 */
export function buildPreviewAudioMetadata(
  moments: readonly PresentationMoment[],
  track: PublishedAudioTrack | null,
  options?: {
    selectedIds?: readonly string[];
    resolvedAssets?: ReadonlyMap<string, CachedAsset>;
  },
): PreviewAudioMetadataResult {
  const selected = options?.selectedIds ? new Set(options.selectedIds) : null;
  const clipsByMoment = new Map(track?.clips.map(clip => [clip.momentId, clip]));
  const assets: Record<string, CachedAsset> = builtinHouseImageAssets();
  const metadata: Record<string, PreviewAudioAssetMetadata> = {};
  const recordings: ProductionRecording[] = [];
  const clips: PublishedAudioClip[] = [];
  const clipIndexByMomentId: Record<string, number> = {};

  for (const url of collectStaticAudioUrls(moments.flatMap(moment => moment.segments))) {
    const existing = options?.resolvedAssets?.get(url);
    if (existing) {
      assets[url] = existing;
      continue;
    }
    const durationMs = BUILTIN_HOUSE_AUDIO_DURATIONS_MS[url];
    if (durationMs !== undefined) {
      assets[url] = { path: url, sha256: "builtin-preview", mediaType: "audio", durationMs };
    }
  }

  const source = moments.map((moment): PresentationMoment => {
    if (selected && !selected.has(moment.id)) return moment;
    const clip = clipsByMoment.get(moment.id);
    if (!clip || !Number.isFinite(clip.durationMs) || clip.durationMs <= 0) return moment;
    const candidates = moment.segments.filter(cue => recordingIdentity(cue));
    if (candidates.length !== 1) return moment;
    const cue = candidates[0]!, identity = recordingIdentity(cue)!;
    if (identity.speakerId !== clip.speakerId) return moment;
    const resolved = options?.resolvedAssets?.get(clip.url);
    const meta: PreviewAudioAssetMetadata = {
      path: resolved?.path ?? clip.url,
      url: clip.url,
      sha256: clip.sha256,
      durationMs: clip.durationMs,
      mediaType: "audio",
    };
    metadata[clip.url] = meta;
    assets[clip.url] = meta;
    if (meta.path !== clip.url) assets[meta.path] = meta;
    clipIndexByMomentId[moment.id] = clips.length;
    clips.push(clip);
    recordings.push({
      momentId: moment.id,
      messageId: identity.messageId,
      speakerId: clip.speakerId,
      textHash: clip.textHash,
      sha256: clip.sha256,
      durationMs: clip.durationMs,
      versionId: clip.versionId,
    });
    return {
      ...moment,
      segments: moment.segments.map(segment =>
        segment === cue ? attachCueRecording(segment, identity, clip.url, clip.durationMs) : segment,
      ),
    };
  });

  return { source, assets, metadata, recordings, clips, clipIndexByMomentId };
}

/** Find the audio clip index closest to the active cue for sliding-window prefetching. */
export function findNearestPreviewClipIndex(
  cues: readonly ExportCue[],
  activeCueIndex: number,
  clipIndexByMomentId: Readonly<Record<string, number>>,
): number {
  if (!cues.length) return 0;
  const clamped = Math.max(0, Math.min(cues.length - 1, Math.trunc(activeCueIndex)));
  const maxOffset = Math.max(clamped, cues.length - 1 - clamped);
  for (let delta = 0; delta <= maxOffset; delta++) {
    for (const candidate of delta === 0 ? [clamped] : [clamped + delta, clamped - delta]) {
      const momentId = cues[candidate]?.momentId;
      if (momentId !== undefined && clipIndexByMomentId[momentId] !== undefined) {
        return clipIndexByMomentId[momentId]!;
      }
    }
  }
  return 0;
}

/** Protected audio uses the same authenticated reads and source-scoped URL disposal as imagery. */
export async function prepareProductionAudio(clip: PublishedAudioClip, signal: AbortSignal,
  cache: PreviewMediaCache,
  read: (url: string, signal: AbortSignal) => Promise<Blob>): Promise<CachedAsset> {
  signal.throwIfAborted();
  const cached = cache.assets.get(clip.url);
  if (cached && (!isPrivateProductionMediaUrl(cached.path) || cache.urls.has(clip.url))) return cached;
  const blob = await read(clip.url, signal);
  const bytes = await blob.arrayBuffer();
  const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2,"0")).join("");
  signal.throwIfAborted();
  if (sha256 !== clip.sha256) throw new Error("Generated audio failed integrity validation");
  const raced = cache.assets.get(clip.url);
  if (raced && (!isPrivateProductionMediaUrl(raced.path) || cache.urls.has(clip.url))) return raced;
  const path = URL.createObjectURL(blob);
  const asset: CachedAsset = {path, sha256, durationMs: clip.durationMs, mediaType: "audio"};
  cache.urls.set(clip.url, path); cache.assets.set(clip.url, asset);
  return asset;
}

/**
 * Bounded-concurrency sliding-window media loader around the active cue index.
 * Resolves private authenticated imagery/video and probes metadata without blocking initial Player mount.
 */
export async function preparePreviewMediaWindow(
  cues: readonly ExportCue[],
  activeCueIndex: number,
  options: PreparePreviewMediaWindowOptions,
): Promise<PreparePreviewMediaWindowResult> {
  const { signal, cache, privateMedia, publicDelivery, radius = DEFAULT_PREVIEW_WINDOW_RADIUS, concurrency = DEFAULT_PREVIEW_CONCURRENCY, includeMusic = true, privateOnly = false, probe, onAssetReady, onProgress } = options;
  signal.throwIfAborted();
  if (!cues.length) {
    return {
      windowStart: 0,
      windowEnd: -1,
      assets: snapshotCacheAssets(cache),
      resolved: {},
      urls: Object.fromEntries(cache.urls),
      loaded: 0,
      total: 0,
    };
  }
  const { windowStart, windowEnd, order } = prioritizedWindowIndices(cues.length, activeCueIndex, radius);
  const media = new Map<string, "image" | "audio" | "video">();
  for (const index of order) {
    collectMediaUrls(cues[index], media, publicDelivery);
  }
  if (includeMusic) {
    for (const src of collectStaticAudioUrls(cues)) {
      const url = src.startsWith("/api/") ? resolveApiUrl(src) : resolvePublicMediaUrl(src, publicDelivery);
      if (!media.has(url)) media.set(url, "audio");
    }
  }
  const items = [...media.entries()].filter(
    ([url, type]) =>
      (includeMusic || type !== "audio") &&
      (!privateOnly || type === "audio" || isPrivateProductionMediaUrl(url)),
  );
  const total = items.length;
  let loaded = 0;
  const resolved: Record<string, CachedAsset> = {};
  const pending: Array<[string, "image" | "audio" | "video"]> = [];
  for (const entry of items) {
    const [url] = entry;
    const cached = cache.assets.get(url);
    if (cached && (!isPrivateProductionMediaUrl(cached.path) || cache.urls.has(url))) {
      loaded++;
    } else {
      pending.push(entry);
    }
  }
  if (loaded > 0 || total === 0) {
    onProgress?.({ loaded, total, windowStart, windowEnd });
  }
  const urlStore = privateMedia?.urls ?? cache.urls;
  await runWithConcurrency(pending, concurrency, signal, async ([url, type]) => {
    signal.throwIfAborted();
    const cached = cache.assets.get(url);
    if (cached && (!isPrivateProductionMediaUrl(cached.path) || cache.urls.has(url))) {
      loaded++;
      onProgress?.({ loaded, total, windowStart, windowEnd });
      return;
    }
    let source = url;
    if (isPrivateProductionMediaUrl(url)) {
      if (!privateMedia) throw new Error("Private media requires the administration session");
      source = urlStore.get(url) ?? cache.urls.get(url) ?? "";
      if (!source) {
        const target = new URL(url, defaultUrlOrigin());
        const blob = await privateMedia.read(`${target.pathname}${target.search}`, signal);
        signal.throwIfAborted();
        source = urlStore.get(url) ?? cache.urls.get(url) ?? URL.createObjectURL(blob);
        urlStore.set(url, source);
        cache.urls.set(url, source);
      }
    }
    const probed = probe
      ? await probe(source, type, signal)
      : await probeBrowserMedia(source, url, type, signal, cache.decodedImages);
    signal.throwIfAborted();
    const asset: CachedAsset = {
      path: source,
      sha256: "browser-preview",
      mediaType: type,
      ...(probed.width !== undefined ? { width: probed.width } : {}),
      ...(probed.height !== undefined ? { height: probed.height } : {}),
      ...(probed.durationMs !== undefined ? { durationMs: probed.durationMs } : {}),
    };
    cache.assets.set(url, asset);
    resolved[url] = asset;
    loaded++;
    const progress: PreviewMediaProgress = { loaded, total, windowStart, windowEnd };
    onAssetReady?.(url, asset, progress);
    onProgress?.(progress);
  });
  return {
    windowStart,
    windowEnd,
    assets: snapshotCacheAssets(cache),
    resolved,
    urls: Object.fromEntries(cache.urls),
    loaded,
    total,
  };
}

/**
 * Prioritized initial background burst that preloads the game's bounded set of cast cutouts,
 * portraits, and wolf forms so ComposedRoom, SoloPresentation, VotePresentation, and DiaryRoomStage
 * have exact sampled dimensions and hot decoded bitmaps across the entire episode.
 */
export async function preparePreviewCastMedia(
  cues: readonly ExportCue[],
  options: PreparePreviewCastMediaOptions,
): Promise<Record<string, CachedAsset>> {
  const {
    signal,
    cache,
    privateMedia,
    publicDelivery,
    concurrency = DEFAULT_PREVIEW_CONCURRENCY,
    maxUrls = 48,
    probe,
    onAssetReady,
  } = options;
  signal.throwIfAborted();
  const urls = collectPreviewCastImageUrls(cues, publicDelivery, maxUrls);
  const resolved: Record<string, CachedAsset> = {};
  const pending: string[] = [];
  for (const url of urls) {
    const cached = cache.assets.get(url);
    if (cached && (!isPrivateProductionMediaUrl(cached.path) || cache.urls.has(url))) {
      resolved[url] = cached;
    } else {
      pending.push(url);
    }
  }
  const urlStore = privateMedia?.urls ?? cache.urls;
  await runWithConcurrency(pending, concurrency, signal, async (url) => {
    signal.throwIfAborted();
    const cached = cache.assets.get(url);
    if (cached && (!isPrivateProductionMediaUrl(cached.path) || cache.urls.has(url))) {
      resolved[url] = cached;
      return;
    }
    try {
      let source = url;
      if (isPrivateProductionMediaUrl(url)) {
        if (!privateMedia) return;
        source = urlStore.get(url) ?? cache.urls.get(url) ?? "";
        if (!source) {
          const target = new URL(url, defaultUrlOrigin());
          const blob = await privateMedia.read(`${target.pathname}${target.search}`, signal);
          signal.throwIfAborted();
          source = urlStore.get(url) ?? cache.urls.get(url) ?? URL.createObjectURL(blob);
          urlStore.set(url, source);
          cache.urls.set(url, source);
        }
      }
      const probed = probe
        ? await probe(source, "image", signal)
        : await probeBrowserMedia(source, url, "image", signal, cache.decodedImages);
      signal.throwIfAborted();
      const asset: CachedAsset = {
        path: source,
        sha256: "browser-preview",
        mediaType: "image",
        ...(probed.width !== undefined ? { width: probed.width } : {}),
        ...(probed.height !== undefined ? { height: probed.height } : {}),
      };
      cache.assets.set(url, asset);
      resolved[url] = asset;
      onAssetReady?.(url, asset);
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        throw error;
      }
      // Best-effort cast burst: an unavailable optional avatar falls back via stage error handling.
    }
  });
  return resolved;
}

/**
 * Bounded-concurrency sliding-window audio prefetch around the active clip index.
 * Downloads authenticated voice MP3s into ObjectURLs with SHA-256 verification and
 * notifies callers incrementally without remounting the Player.
 */
export async function prefetchPreviewAudioWindow(
  clips: readonly PublishedAudioClip[],
  activeIndex: number,
  options: PrefetchPreviewAudioWindowOptions,
): Promise<PrefetchPreviewAudioWindowResult> {
  const { signal, cache, read, radius = DEFAULT_PREVIEW_WINDOW_RADIUS, concurrency = DEFAULT_PREVIEW_CONCURRENCY, verifySha256 = true, onClipReady, onProgress } = options;
  signal.throwIfAborted();
  if (!clips.length) {
    return {
      windowStart: 0,
      windowEnd: -1,
      assets: snapshotCacheAssets(cache),
      resolved: {},
      urls: Object.fromEntries(cache.urls),
      loaded: 0,
      total: 0,
    };
  }
  const { windowStart, windowEnd, order } = prioritizedWindowIndices(clips.length, activeIndex, radius);
  const windowClips = order.map(index => clips[index]!);
  const total = windowClips.length;
  let loaded = 0;
  const resolved: Record<string, CachedAsset> = {};
  const pending: PublishedAudioClip[] = [];
  for (const clip of windowClips) {
    const cached = cache.assets.get(clip.url);
    if (cached && (!isPrivateProductionMediaUrl(cached.path) || cache.urls.has(clip.url))) {
      loaded++;
    } else {
      pending.push(clip);
    }
  }
  if (loaded > 0 || total === 0) {
    onProgress?.({ loaded, total, windowStart, windowEnd });
  }
  await runWithConcurrency(pending, concurrency, signal, async (clip) => {
    signal.throwIfAborted();
    let asset: CachedAsset;
    if (verifySha256) {
      asset = await prepareProductionAudio(clip, signal, cache, read);
    } else {
      const cached = cache.assets.get(clip.url);
      if (cached && (!isPrivateProductionMediaUrl(cached.path) || cache.urls.has(clip.url))) {
        asset = cached;
      } else {
        const blob = await read(clip.url, signal);
        signal.throwIfAborted();
        const raced = cache.assets.get(clip.url);
        if (raced && (!isPrivateProductionMediaUrl(raced.path) || cache.urls.has(clip.url))) {
          asset = raced;
        } else {
          const path = URL.createObjectURL(blob);
          asset = { path, sha256: clip.sha256, durationMs: clip.durationMs, mediaType: "audio" };
          cache.urls.set(clip.url, path);
          cache.assets.set(clip.url, asset);
        }
      }
    }
    signal.throwIfAborted();
    resolved[clip.url] = asset;
    loaded++;
    const progress: PreviewMediaProgress = { loaded, total, windowStart, windowEnd };
    onClipReady?.(clip, asset, progress);
    onProgress?.(progress);
  });
  return {
    windowStart,
    windowEnd,
    assets: snapshotCacheAssets(cache),
    resolved,
    urls: Object.fromEntries(cache.urls),
    loaded,
    total,
  };
}

/** Preparation is browser-owned metadata only. Playback remains in Remotion. */
export async function prepareProductionAssets(cues: readonly ExportCue[], signal: AbortSignal, cache = new Map<string, CachedAsset>(), privateMedia?: {
  read: (url: string, signal: AbortSignal) => Promise<Blob>; urls: Map<string, string>;
}, publicDelivery?: PublicMediaDelivery | null, options?: { concurrency?: number }): Promise<{cues: ExportCue[]; assets: Record<string, CachedAsset>}> {
  const media = new Map<string, "image" | "audio" | "video">();
  let prepared = collectMediaUrls(cues, media, publicDelivery) as ExportCue[];
  // Recordings have a semantic asset reference rather than a URL-named field.
  for (const cue of prepared) if (cue.timing.recording) {
    const recording = cue.timing.recording;
    const url = recording.assetId.startsWith("/api/") ? resolveApiUrl(recording.assetId) : resolvePublicMediaUrl(recording.assetId, publicDelivery);
    recording.assetId = url;
    if (!media.has(url)) media.set(url, "audio");
  }
  const mediaEntries = [...media.entries()];
  const orderedEntries: Array<[string, CachedAsset] | undefined> = new Array(mediaEntries.length);
  await runWithConcurrency(mediaEntries, options?.concurrency ?? DEFAULT_PREVIEW_CONCURRENCY, signal, async ([url, type], index) => {
    signal.throwIfAborted();
    const cached = cache.get(url);
    if (cached) {
      orderedEntries[index] = [cached.path, cached];
      return;
    }
    let source = url;
    if (isPrivateProductionMediaUrl(url)) {
      if (!privateMedia) throw new Error("Private media requires the administration session");
      source = privateMedia.urls.get(url) ?? "";
      if (!source) {
        const target = new URL(url, defaultUrlOrigin());
        const blob = await privateMedia.read(`${target.pathname}${target.search}`, signal);
        signal.throwIfAborted();
        source = privateMedia.urls.get(url) ?? URL.createObjectURL(blob);
        privateMedia.urls.set(url, source);
      }
    }
    const probed = await probeBrowserMedia(source, url, type, signal);
    signal.throwIfAborted();
    const asset: CachedAsset = {
      path: source,
      sha256: "browser-preview",
      mediaType: type,
      ...(probed.width !== undefined ? { width: probed.width } : {}),
      ...(probed.height !== undefined ? { height: probed.height } : {}),
      ...(probed.durationMs !== undefined ? { durationMs: probed.durationMs } : {}),
    };
    cache.set(url, asset);
    orderedEntries[index] = [source, asset];
  });
  const entries = orderedEntries.filter((entry): entry is [string, CachedAsset] => entry !== undefined);
  const privateUrl = (value: unknown): unknown => typeof value === "string" ? privateMedia?.urls.get(value) ?? value
    : Array.isArray(value) ? value.map(privateUrl) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, privateUrl(child)])) : value;
  prepared = privateUrl(prepared) as ExportCue[];
  return {cues: prepared, assets: Object.fromEntries(entries)};
}
