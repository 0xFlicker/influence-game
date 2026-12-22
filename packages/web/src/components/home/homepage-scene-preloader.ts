import type { HomepageCuratedScene, HomepageSceneActor } from "@/lib/api";

export interface PreloadedImageResult {
  readonly status: "ready" | "error";
  readonly width: number;
  readonly height: number;
}

export type HomepageImageLoader = (url: string) => Promise<PreloadedImageResult>;

export interface PreloadedAudioResult {
  readonly status: "ready" | "error";
  readonly objectUrl: string | null;
}

export type HomepageAudioLoader = (url: string, signal?: AbortSignal) => Promise<PreloadedAudioResult>;

interface CacheEntry {
  status: "loading" | "ready" | "error";
  width: number;
  height: number;
  promise: Promise<PreloadedImageResult>;
  /** Retained decoded HTMLImageElement so Blink/WebKit keeps the bitmap warm for frame-0 paint. */
  image?: HTMLImageElement;
}

interface AudioCacheEntry {
  status: "loading" | "ready";
  objectUrl: string | null;
  abortController: AbortController | null;
  promise: Promise<PreloadedAudioResult>;
}

const MAX_CACHE_ENTRIES = 128;
const MAX_AUDIO_CACHE_ENTRIES = 16;
const imageCache = new Map<string, CacheEntry>();
const audioCache = new Map<string, AudioCacheEntry>();
const pendingRevokeObjectUrls = new Set<string>();
let activeProtectedAudioObjectUrl: string | null = null;
let audioCacheGeneration = 0;
let customLoaderForTests: HomepageImageLoader | null = null;
let customAudioLoaderForTests: HomepageAudioLoader | null = null;

function defaultBrowserPreloadAvailable(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined" || typeof Image === "undefined") {
    return false;
  }
  if (typeof navigator !== "undefined" && /HappyDOM|jsdom/i.test(navigator.userAgent)) {
    return false;
  }
  return true;
}

/** True when real browser image preloading (or an injected test loader) is active. */
export function isHomepagePreloadingEnabled(): boolean {
  return customLoaderForTests !== null || defaultBrowserPreloadAvailable();
}

/** True when real browser audio preloading (or an injected test audio loader) is active. */
export function isHomepageAudioPreloadingEnabled(): boolean {
  return customAudioLoaderForTests !== null || defaultBrowserPreloadAvailable();
}

/** Respect Data Saver / extremely slow 2G hints for speculative background prefetch (explicit clicks still preload). */
export function shouldSkipSpeculativePrefetch(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  }).connection;
  if (!conn) return false;
  return Boolean(conn.saveData || conn.effectiveType === "slow-2g");
}

function touchCacheEntry(url: string, entry: CacheEntry): void {
  imageCache.delete(url);
  imageCache.set(url, entry);
  while (imageCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = imageCache.keys().next().value;
    if (oldestKey === undefined) break;
    imageCache.delete(oldestKey);
  }
}

function loadViaBrowserImage(url: string): { promise: Promise<PreloadedImageResult>; image: HTMLImageElement } {
  const image = new Image();
  image.decoding = "async";

  const promise = new Promise<PreloadedImageResult>((resolve) => {
    let settled = false;
    const finish = (result: PreloadedImageResult) => {
      if (settled) return;
      settled = true;
      image.onload = null;
      image.onerror = null;
      resolve(result);
    };

    const settleLoaded = () => {
      const dims = () => ({
        status: "ready" as const,
        width: image.naturalWidth,
        height: image.naturalHeight,
      });
      if (typeof image.decode === "function") {
        void image
          .decode()
          .then(() => finish(dims()))
          .catch(() => {
            // If load succeeded with valid dimensions, treat decode rejection (e.g. SVG/animated edge case) as ready.
            if (image.naturalWidth > 0 && image.naturalHeight > 0) {
              finish(dims());
            } else {
              finish({ status: "error", width: 0, height: 0 });
            }
          });
      } else {
        finish(dims());
      }
    };

    image.onload = settleLoaded;
    image.onerror = () => finish({ status: "error", width: 0, height: 0 });
    image.src = url;

    if (image.complete && image.naturalWidth > 0) {
      settleLoaded();
    }
  });

  return { promise, image };
}

/** Preload and decode a single image URL, deduplicating concurrent requests. */
export function preloadImageUrl(url: string): Promise<PreloadedImageResult> {
  if (!url) return Promise.resolve({ status: "error", width: 0, height: 0 });
  if (!isHomepagePreloadingEnabled()) {
    return Promise.resolve({ status: "ready", width: 0, height: 0 });
  }

  const existing = imageCache.get(url);
  if (existing) {
    touchCacheEntry(url, existing);
    return existing.promise;
  }

  let rawPromise: Promise<PreloadedImageResult>;
  let image: HTMLImageElement | undefined;
  if (customLoaderForTests) {
    rawPromise = customLoaderForTests(url).catch(() => ({ status: "error" as const, width: 0, height: 0 }));
  } else {
    const loaded = loadViaBrowserImage(url);
    rawPromise = loaded.promise;
    image = loaded.image;
  }

  const entry: CacheEntry = {
    status: "loading",
    width: 0,
    height: 0,
    promise: rawPromise.then((result) => {
      entry.status = result.status;
      entry.width = result.width;
      entry.height = result.height;
      if (result.status === "error") {
        entry.image = undefined;
      }
      return result;
    }),
    image,
  };

  touchCacheEntry(url, entry);
  return entry.promise;
}

/** Record an image that was already loaded directly by a visible DOM <img> element. */
export function recordLoadedImageUrl(url: string, width: number, height: number): void {
  if (!url || !isHomepagePreloadingEnabled()) return;
  const existing = imageCache.get(url);
  if (existing && existing.status === "ready" && existing.width === width && existing.height === height) {
    touchCacheEntry(url, existing);
    return;
  }
  const result: PreloadedImageResult = { status: "ready", width, height };
  touchCacheEntry(url, {
    status: "ready",
    width,
    height,
    promise: Promise.resolve(result),
    image: existing?.image,
  });
}

/** Record an image URL that errored on a visible DOM <img> element so preloaders skip retrying it. */
export function recordErroredImageUrl(url: string): void {
  if (!url || !isHomepagePreloadingEnabled()) return;
  const result: PreloadedImageResult = { status: "error", width: 0, height: 0 };
  touchCacheEntry(url, {
    status: "error",
    width: 0,
    height: 0,
    promise: Promise.resolve(result),
  });
}

export function getActorImageCandidates(actor: HomepageSceneActor): string[] {
  const urls: string[] = [];
  if (actor.cutoutUrl) urls.push(actor.cutoutUrl);
  if (actor.avatarUrl && !urls.includes(actor.avatarUrl)) urls.push(actor.avatarUrl);
  return urls;
}

/**
 * Returns the first candidate URL that is either ready or not yet known to have failed.
 * Returns null if all candidate URLs have failed (caller should render monogram initials).
 */
export function getPreferredActorImageSrc(actor: HomepageSceneActor): {
  src: string | null;
  candidateIndex: number;
} {
  const candidates = getActorImageCandidates(actor);
  if (candidates.length === 0) return { src: null, candidateIndex: 0 };
  if (!isHomepagePreloadingEnabled()) return { src: candidates[0]!, candidateIndex: 0 };

  for (let i = 0; i < candidates.length; i += 1) {
    const entry = imageCache.get(candidates[i]!);
    if (!entry || entry.status !== "error") {
      return { src: candidates[i]!, candidateIndex: i };
    }
  }
  return { src: null, candidateIndex: candidates.length };
}

/** Returns cached natural dimensions for an actor's resolved image, enabling frame-0 head anchoring. */
export function getPreloadedActorDimensions(
  actor: HomepageSceneActor | null,
): { src: string; width: number; height: number } | undefined {
  if (!actor) return undefined;
  for (const url of getActorImageCandidates(actor)) {
    const entry = imageCache.get(url);
    if (entry && entry.status === "ready" && entry.width > 0 && entry.height > 0) {
      return { src: url, width: entry.width, height: entry.height };
    }
  }
  return undefined;
}

async function preloadActorAssets(actor: HomepageSceneActor): Promise<void> {
  const candidates = getActorImageCandidates(actor);
  for (const url of candidates) {
    const result = await preloadImageUrl(url);
    if (result.status === "ready") return;
  }
}

function isActorSettled(actor: HomepageSceneActor): boolean {
  const candidates = getActorImageCandidates(actor);
  if (candidates.length === 0) return true;
  for (const url of candidates) {
    const entry = imageCache.get(url);
    if (!entry || entry.status === "loading") return false;
    if (entry.status === "ready") return true;
  }
  // All candidates failed -> monogram fallback is ready immediately.
  return true;
}

/** Synchronous check: true when a single image URL has a ready decoded bitmap or preloading is disabled. */
export function isImageUrlReady(url: string | null | undefined): boolean {
  if (!url || !isHomepagePreloadingEnabled()) return true;
  const entry = imageCache.get(url);
  return Boolean(entry && entry.status === "ready");
}

/** Synchronous check: true when every backdrop and cast image for this scene is decoded and ready. */
export function isSceneAssetsReady(scene: HomepageCuratedScene | null | undefined): boolean {
  if (!scene || !isHomepagePreloadingEnabled()) return true;
  if (scene.backdropUrl) {
    const bgEntry = imageCache.get(scene.backdropUrl);
    if (!bgEntry || bgEntry.status === "loading") return false;
  }
  return scene.actors.every(isActorSettled);
}

/**
 * Preloads and decodes a scene's backdrop and all cast figures (including cutout -> avatar
 * fallback resolution) in parallel so the scene can transition onto stage atomically in 1 frame.
 */
export async function preloadSceneAssets(
  scene: HomepageCuratedScene | null | undefined,
  options?: { timeoutMs?: number },
): Promise<boolean> {
  if (!scene || !isHomepagePreloadingEnabled()) return true;
  if (isSceneAssetsReady(scene)) return true;

  const tasks: Promise<unknown>[] = [];
  if (scene.backdropUrl) {
    tasks.push(preloadImageUrl(scene.backdropUrl));
  }
  for (const actor of scene.actors) {
    tasks.push(preloadActorAssets(actor));
  }

  const allLoaded = Promise.all(tasks).then(() => true);
  const timeoutMs = options?.timeoutMs;
  if (!timeoutMs || timeoutMs <= 0) {
    return allLoaded;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, timeoutMs);
    void allLoaded.then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function revokeObjectUrlSafely(objectUrl: string | null): void {
  if (!objectUrl) return;
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Ignore synthetic or already-revoked object URLs.
    }
  }
}

function flushPendingRevocations(): void {
  for (const url of [...pendingRevokeObjectUrls]) {
    if (url === activeProtectedAudioObjectUrl) continue;
    pendingRevokeObjectUrls.delete(url);
    revokeObjectUrlSafely(url);
  }
}

function releaseAudioObjectUrl(objectUrl: string | null): void {
  if (!objectUrl) return;
  if (objectUrl === activeProtectedAudioObjectUrl) {
    pendingRevokeObjectUrls.add(objectUrl);
    return;
  }
  revokeObjectUrlSafely(objectUrl);
}

function touchAudioCacheEntry(url: string, entry: AudioCacheEntry): void {
  audioCache.delete(url);
  audioCache.set(url, entry);
  while (audioCache.size > MAX_AUDIO_CACHE_ENTRIES) {
    // Evict the oldest entry that is not currently protected by active playback.
    let evictKey: string | undefined;
    for (const [candidateKey, candidateEntry] of audioCache.entries()) {
      if (candidateEntry.objectUrl && candidateEntry.objectUrl === activeProtectedAudioObjectUrl) {
        continue;
      }
      evictKey = candidateKey;
      break;
    }
    if (evictKey === undefined) break;
    const evicted = audioCache.get(evictKey);
    audioCache.delete(evictKey);
    if (evicted?.status === "loading") {
      evicted.abortController?.abort();
    }
    if (evicted?.objectUrl) {
      releaseAudioObjectUrl(evicted.objectUrl);
    }
  }
}

async function loadViaBrowserAudio(url: string, signal?: AbortSignal): Promise<PreloadedAudioResult> {
  if (typeof fetch !== "function" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
    return { status: "error", objectUrl: null };
  }
  try {
    const response = await fetch(url, { credentials: "same-origin", signal });
    if (!response.ok) return { status: "error", objectUrl: null };
    const blob = await response.blob();
    if (signal?.aborted || blob.size <= 0) {
      return { status: "error", objectUrl: null };
    }
    const objectUrl = URL.createObjectURL(blob);
    return { status: "ready", objectUrl };
  } catch {
    return { status: "error", objectUrl: null };
  }
}

/**
 * Protects a preloaded blob URL while <audio> is actively playing it and flushes any
 * previously evicted blob URLs that are no longer in use.
 */
export function setActiveHomepageAudioObjectUrl(objectUrl: string | null): void {
  activeProtectedAudioObjectUrl = objectUrl;
  flushPendingRevocations();
}

/** Synchronous lookup for a preloaded audio blob URL (returns null if not yet warm). */
export function getPreloadedAudioObjectUrl(url: string | null | undefined): string | null {
  if (!url || !isHomepageAudioPreloadingEnabled()) return null;
  const entry = audioCache.get(url);
  if (!entry || entry.status !== "ready" || !entry.objectUrl) return null;
  touchAudioCacheEntry(url, entry);
  return entry.objectUrl;
}

/** Synchronous lookup for an active, non-aborted in-flight audio preload promise. */
export function getInFlightAudioPreload(
  url: string | null | undefined,
): Promise<PreloadedAudioResult> | null {
  if (!url || !isHomepageAudioPreloadingEnabled()) return null;
  const entry = audioCache.get(url);
  if (!entry || entry.status !== "loading" || entry.abortController?.signal.aborted) {
    return null;
  }
  touchAudioCacheEntry(url, entry);
  return entry.promise;
}

/** Evict a cached audio URL (e.g. if playback reports a media error) so a retry fetches fresh bytes. */
export function invalidatePreloadedAudioUrl(url: string | null | undefined): void {
  if (!url) return;
  const entry = audioCache.get(url);
  if (!entry) return;
  audioCache.delete(url);
  if (entry.status === "loading") {
    entry.abortController?.abort();
  }
  if (entry.objectUrl) {
    releaseAudioObjectUrl(entry.objectUrl);
  }
}

/**
 * Prefetch a single homepage voice clip into a bounded in-memory blob URL cache so the next
 * beat starts at 0ms across Chrome, Safari/WebKit, and Firefox without Range-cache misses.
 * Transient failures and aborted prefetches are removed synchronously and never cached as errors.
 */
export function preloadAudioUrl(
  url: string,
  options?: { signal?: AbortSignal },
): Promise<PreloadedAudioResult> {
  if (!url || !isHomepageAudioPreloadingEnabled() || options?.signal?.aborted) {
    return Promise.resolve({ status: "error", objectUrl: null });
  }
  const existing = audioCache.get(url);
  if (existing) {
    if (existing.status === "loading" && existing.abortController?.signal.aborted) {
      audioCache.delete(url);
    } else {
      touchAudioCacheEntry(url, existing);
      return existing.promise;
    }
  }

  const generation = audioCacheGeneration;
  const entryController = new AbortController();
  const loader = customAudioLoaderForTests ?? loadViaBrowserAudio;

  const entry: AudioCacheEntry = {
    status: "loading",
    objectUrl: null,
    abortController: entryController,
    promise: Promise.resolve({ status: "error", objectUrl: null }),
  };
  const callerSignal = options?.signal;
  const onCallerAbort = () => {
    entryController.abort();
    if (audioCache.get(url) === entry && entry.status === "loading") {
      audioCache.delete(url);
    }
  };
  if (callerSignal) {
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const rawPromise = loader(url, entryController.signal).catch(
    (): PreloadedAudioResult => ({ status: "error", objectUrl: null }),
  );

  entry.promise = new Promise<PreloadedAudioResult>((resolve) => {
    let settled = false;
    const finish = (result: PreloadedAudioResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const onEntryAbort = () => {
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
      if (audioCache.get(url) === entry && entry.status === "loading") {
        audioCache.delete(url);
      }
      finish({ status: "error", objectUrl: null });
    };
    entryController.signal.addEventListener("abort", onEntryAbort, { once: true });

    void rawPromise.then((result) => {
      entryController.signal.removeEventListener("abort", onEntryAbort);
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
      const stillCurrent =
        audioCacheGeneration === generation
        && audioCache.get(url) === entry
        && !entryController.signal.aborted;
      if (!stillCurrent || result.status !== "ready" || !result.objectUrl) {
        if (audioCache.get(url) === entry) {
          audioCache.delete(url);
        }
        if (result.objectUrl) {
          releaseAudioObjectUrl(result.objectUrl);
        }
        finish({ status: "error", objectUrl: null });
        return;
      }
      entry.status = "ready";
      entry.objectUrl = result.objectUrl;
      entry.abortController = null;
      touchAudioCacheEntry(url, entry);
      finish(result);
    });
  });

  touchAudioCacheEntry(url, entry);
  return entry.promise;
}

/** Test-only hooks for deterministic image & audio preload, debounce, and fallback verification. */
export function setHomepageImageLoaderForTests(loader: HomepageImageLoader | null): void {
  customLoaderForTests = loader;
}

export function setHomepageAudioLoaderForTests(loader: HomepageAudioLoader | null): void {
  customAudioLoaderForTests = loader;
}

export function resetHomepageScenePreloaderForTests(): void {
  imageCache.clear();
  customLoaderForTests = null;
  audioCacheGeneration += 1;
  activeProtectedAudioObjectUrl = null;
  for (const entry of audioCache.values()) {
    if (entry.status === "loading") {
      entry.abortController?.abort();
    }
    revokeObjectUrlSafely(entry.objectUrl);
  }
  audioCache.clear();
  for (const url of pendingRevokeObjectUrls) {
    revokeObjectUrlSafely(url);
  }
  pendingRevokeObjectUrls.clear();
  customAudioLoaderForTests = null;
}
