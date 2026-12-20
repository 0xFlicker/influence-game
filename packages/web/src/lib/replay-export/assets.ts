import { createHash } from "node:crypto";
import { copyFile, link, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { resolve, relative, sep } from "node:path";
import { spawn } from "node:child_process";
import { resolvePublicMediaUrl } from "../public-media-delivery";

export const sha256 = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export interface TrustedAudioMetadata {
  sha256: string;
  durationMs: number;
  sampleRate?: number;
}

/**
 * Pure-TS container header sanity check for verified internal audio assets (MP3, WAV, Ogg, FLAC, M4A).
 * Returns true only when bytes begin with a recognized decodable audio container header; otherwise
 * callers fall back to `ffprobe` so corrupt/non-audio payloads always fail closed.
 */
export function hasValidAudioContainerHeader(bytes: Uint8Array): boolean {
  const len = bytes.byteLength;
  if (len < 12) return false;
  // MP3 with ID3v2 tag
  if (
    bytes[0] === 0x49 &&
    bytes[1] === 0x44 &&
    bytes[2] === 0x33 &&
    bytes[3]! < 0xff &&
    bytes[4]! < 0xff &&
    (bytes[6]! & 0x80) === 0 &&
    (bytes[7]! & 0x80) === 0 &&
    (bytes[8]! & 0x80) === 0 &&
    (bytes[9]! & 0x80) === 0
  ) {
    const tagSize =
      ((bytes[6]! & 0x7f) << 21) |
      ((bytes[7]! & 0x7f) << 14) |
      ((bytes[8]! & 0x7f) << 7) |
      (bytes[9]! & 0x7f);
    return len >= 10 + tagSize + 4;
  }
  // Raw MPEG audio frame sync (MP3 / MP2)
  if (
    bytes[0] === 0xff &&
    (bytes[1]! & 0xe0) === 0xe0 &&
    ((bytes[1]! >> 3) & 0x03) !== 1 && // valid MPEG version
    ((bytes[1]! >> 1) & 0x03) !== 0 && // valid layer
    ((bytes[2]! >> 4) & 0x0f) !== 0x0f && // valid bitrate index
    ((bytes[2]! >> 2) & 0x03) !== 0x03 // valid sample rate index
  ) {
    return true;
  }
  // RIFF WAVE
  if (
    len >= 44 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return true;
  }
  // Ogg / Opus
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return true;
  }
  // FLAC
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
    return true;
  }
  // MP4 / M4A (`....ftyp`)
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return true;
  }
  return false;
}

/**
 * Pure-TS header parser for static PNG, JPEG, and WebP images.
 * Avoids spawning `ffprobe` for static images while falling back to `ffprobe`
 * for animated PNG/WebP, videos, SVGs, or any unrecognized format.
 */
export function parseStaticImageDimensions(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const len = bytes.byteLength;
  if (len < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);

  // PNG: 8-byte signature + IHDR chunk (reject animated PNGs carrying an acTL chunk).
  if (
    len >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const ihdrLen = view.getUint32(8, false);
    if (
      ihdrLen >= 13 &&
      bytes[12] === 0x49 &&
      bytes[13] === 0x48 &&
      bytes[14] === 0x44 &&
      bytes[15] === 0x52
    ) {
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width < 1 || height < 1 || width > 65535 || height > 65535) return null;
      // Scan chunk headers until IDAT/IEND to ensure this is not an APNG (`acTL`).
      let offset = 8;
      while (offset + 12 <= len) {
        const chunkLen = view.getUint32(offset, false);
        const type =
          String.fromCharCode(
            bytes[offset + 4]!,
            bytes[offset + 5]!,
            bytes[offset + 6]!,
            bytes[offset + 7]!,
          );
        if (type === "acTL") return null;
        if (type === "IDAT" || type === "IEND") return { width, height };
        const nextOffset = offset + 12 + chunkLen;
        if (nextOffset <= offset || nextOffset > len) break;
        offset = nextOffset;
      }
      return { width, height };
    }
    return null;
  }

  // JPEG: SOI (FF D8) -> scan markers for SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15.
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= len) {
      while (offset < len && bytes[offset] === 0xff) offset++;
      if (offset >= len) break;
      const marker = bytes[offset]!;
      offset++;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > len) break;
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > len) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = view.getUint16(offset + 3, false);
        const width = view.getUint16(offset + 5, false);
        if (width >= 1 && height >= 1 && width <= 65535 && height <= 65535) {
          return { width, height };
        }
        return null;
      }
      offset += segLen;
    }
    return null;
  }

  // WebP: RIFF....WEBP (VP8, VP8L, or non-animated VP8X).
  if (
    len >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
    if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      if (width >= 1 && height >= 1) return { width, height };
    } else if (chunk === "VP8L" && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width >= 1 && height >= 1) return { width, height };
    } else if (chunk === "VP8X") {
      const flags = bytes[20]!;
      if ((flags & 0x02) !== 0) return null; // Animated WebP -> fall back to ffprobe
      const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
      const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
      if (width >= 1 && height >= 1 && width <= 65535 && height <= 65535) {
        return { width, height };
      }
    }
  }

  return null;
}

/** Collect unique URL fields matched by `ReplayAssets.freeze` for bounded-concurrency prefetching. */
export function collectFreezableUrls(value: unknown): string[] {
  const urls = new Set<string>();
  const walk = (item: unknown, key = "", parent = "") => {
    if (
      typeof item === "string" &&
      (/url$|^src$/i.test(key) ||
        /wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent)) &&
      /^(https?:\/\/|\/)/.test(item)
    ) {
      urls.add(item);
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) walk(child, key, parent);
      return;
    }
    if (item && typeof item === "object") {
      for (const [name, child] of Object.entries(item)) walk(child, name, key);
    }
  };
  walk(value);
  return [...urls];
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(Math.trunc(concurrency) || 1, items.length));
  let nextIndex = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (!failed) {
        signal?.throwIfAborted();
        const index = nextIndex++;
        if (index >= items.length) return;
        try {
          await worker(items[index]!, index);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
}

const stageArtHashCache = new Map<string, string>();

async function linkOrCopyFile(source: string, destination: string): Promise<void> {
  try {
    await link(source, destination);
    return;
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code === "EEXIST") {
      await rm(destination, { force: true });
      try {
        await link(source, destination);
        return;
      } catch {
        // Fall through to copyFile on cross-device or unsupported link.
      }
    }
  }
  await copyFile(source, destination);
}
export interface CachedAsset {
  path: string;
  sha256: string;
  mediaType: "image" | "audio" | "video";
  width?: number;
  height?: number;
  durationMs?: number;
  sampleRate?: number;
}
export interface Probe {
  streams: {
    codec_type: string;
    codec_name: string;
    width?: number;
    height?: number;
    sample_rate?: string;
    duration?: string;
    nb_frames?: string;
  }[];
  format: { duration?: string };
}
export function runProcess(
  command: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((accept, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    let output = "",
      error = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      error = (error + chunk).slice(-4000);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? accept(output)
        : reject(new Error(`${command} exited ${code}: ${error}`)),
    );
  });
}
export async function probe(
  path: string,
  signal?: AbortSignal,
): Promise<Probe> {
  return JSON.parse(
    await runProcess(
      "ffprobe",
      ["-v", "error", "-show_streams", "-show_format", "-of", "json", path],
      signal,
    ),
  );
}
export function bundlePath(root: string, path: string) {
  const resolved = resolve(root, path),
    inside = relative(root, resolved);
  if (
    !inside ||
    inside === ".." ||
    inside.startsWith(`..${sep}`) ||
    inside.startsWith(sep)
  )
    throw new Error("Asset must be inside the bundle");
  return resolved;
}
/** Redirects never inherit the API credential on another origin. */
export async function fetchReplay(
  url: URL,
  api: URL,
  token: string | undefined,
  signal: AbortSignal,
  fetcher:typeof fetch=fetch,
  init?: { method?: "GET" | "POST"; body?: unknown },
): Promise<Response> {
  const isPost = init?.method === "POST";
  for (let redirect = 0; redirect < 6; redirect++) {
    // Resolve before deciding whether this request may receive the API token.
    url = new URL(resolvePublicMediaUrl(url.toString()));
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      throw new Error("Unsupported asset URL");
    const headers: Record<string, string> =
      token && url.origin === api.origin
        ? { Authorization: `Bearer ${token}` }
        : {};
    if (isPost) headers["Content-Type"] = "application/json";
    const response = await fetcher(url, {
      ...(isPost ? { method: "POST", body: JSON.stringify(init.body) } : {}),
      headers,
      redirect: "manual",
      signal,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (isPost) throw new Error(`Replay POST redirected (${response.status}) at ${url.origin}${url.pathname}`);
      const location = response.headers.get("location");
      if (!location) throw new Error("Asset redirect has no location");
      url = new URL(location, url);
      continue;
    }
    if (!response.ok)
      throw new Error(
        `Replay read failed (${response.status}) at ${url.origin}${url.pathname}`,
      );
    return response;
  }
  throw new Error("Too many asset redirects");
}

export class ReplayAssets {
  readonly table: Record<string, CachedAsset> = {};
  private sources = new Map<string, string>();
  private inflight = new Map<string, Promise<string>>();
  constructor(
    private root: string,
    private publicRoot: string,
    private api: URL,
    private signal: AbortSignal,
    private token?: string,
    private fetcher:typeof fetch=fetch,
  ) {}
  async cache(
    source: string,
    local = false,
    trustedAudio?: TrustedAudioMetadata,
  ): Promise<string> {
    const found = this.sources.get(source);
    if (found) return found;
    const pending = this.inflight.get(source);
    if (pending) return pending;
    const task = this.cacheUncached(source, local, trustedAudio);
    this.inflight.set(source, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(source);
    }
  }
  async prefetch(sources: Iterable<string>, concurrency = 10): Promise<void> {
    const unique = [...new Set(sources)].filter((source) => !this.sources.has(source));
    await runWithConcurrency(
      unique,
      concurrency,
      async (source) => {
        await this.cache(source);
      },
      this.signal,
    );
  }
  private async cacheUncached(
    source: string,
    local: boolean,
    trustedAudio?: TrustedAudioMetadata,
  ): Promise<string> {
    const found = this.sources.get(source);
    if (found) return found;
    let bytes: Uint8Array;
    if (local || (source.startsWith("/") && !source.startsWith("/api/")))
      bytes = await readFile(
        local ? source : bundlePath(this.publicRoot, source.slice(1)),
      );
    else {
      const response = await fetchReplay(
        new URL(source, this.api),
        this.api,
        this.token,
        AbortSignal.any([this.signal, AbortSignal.timeout(60000)]),
        this.fetcher,
      );
      if (!/^(image|audio|video)\//.test(response.headers.get("content-type") ?? ""))
        throw new Error("Selected replay asset is not image/audio/video content");
      const chunks: Uint8Array[] = [];
      let length = 0;
      if (!response.body) throw new Error("Asset has no body");
      const reader = response.body.getReader();
      try {
        while (true) {
          const { value: chunk, done } = await reader.read();
          if (done) break;
          length += chunk.length;
          if (length > 128 * 1024 * 1024)
            throw new Error("Replay asset exceeds 128 MiB");
          chunks.push(chunk);
        }
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }
      bytes = Buffer.concat(chunks);
    }
    const hash = sha256(bytes),
      path = `assets/${hash}`;
    await mkdir(resolve(this.root, "assets"), { recursive: true });
    const absolute = bundlePath(this.root, path);
    await writeFile(absolute, bytes);

    // Trust verified internal audio metadata (verified at ingestion) without spawning `ffprobe`,
    // while keeping strict content-hash + container-header checks and retaining `ffprobe` for
    // unrecognized containers and local user-uploaded recordings.
    if (
      !local &&
      trustedAudio &&
      Number.isFinite(trustedAudio.durationMs) &&
      trustedAudio.durationMs > 0
    ) {
      if (hash !== trustedAudio.sha256) {
        throw new Error("Generated audio failed integrity validation");
      }
      if (hasValidAudioContainerHeader(bytes)) {
        this.table[path] = {
          path,
          sha256: hash,
          mediaType: "audio",
          durationMs: trustedAudio.durationMs,
          ...(trustedAudio.sampleRate ? { sampleRate: trustedAudio.sampleRate } : {}),
        };
        this.sources.set(source, path);
        return path;
      }
    }

    // Parse static PNG/JPEG/WebP dimensions in-process instead of spawning `ffprobe`.
    if (!local) {
      const staticImage = parseStaticImageDimensions(bytes);
      if (staticImage) {
        this.table[path] = {
          path,
          sha256: hash,
          mediaType: "image",
          width: staticImage.width,
          height: staticImage.height,
        };
        this.sources.set(source, path);
        return path;
      }
    }

    const info = await probe(
      absolute,
      AbortSignal.any([this.signal, AbortSignal.timeout(30000)]),
    );
    const image = info.streams.find((s) => s.codec_type === "video");
    const audio = info.streams.find((s) => s.codec_type === "audio");
    const durationMs = Number(info.format.duration) * 1000;
    const movingImage = image && Number.isFinite(durationMs) && durationMs > 0;
    const asset: CachedAsset = image
      ? {
          path,
          sha256: hash,
          mediaType: movingImage ? "video" : "image",
          ...(movingImage ? { durationMs } : {}),
          width: image.width,
          height: image.height,
        }
      : {
          path,
          sha256: hash,
          mediaType: "audio",
          durationMs,
          sampleRate: Number(audio?.sample_rate),
        };
    if (
      image
        ? !image.width || !image.height
        : !audio || !Number.isFinite(asset.durationMs) || asset.durationMs! <= 0
    )
      throw new Error(`Undecodable asset ${hash}`);
    this.table[path] = asset;
    this.sources.set(source, path);
    return path;
  }
  /** Walk typed presentation data, caching URL fields and URL-valued media maps only. */
  async freeze<T>(value: T): Promise<T> {
    const walk = async (
      item: unknown,
      key = "",
      parent = "",
    ): Promise<unknown> => {
      if (
        typeof item === "string" &&
        (/url$|^src$/i.test(key) ||
          /wolfForms|portraits|fullBodies|fullBodyReferences/.test(parent)) &&
        /^(https?:\/\/|\/)/.test(item)
      )
        return this.cache(item);
      if (Array.isArray(item)) {
        const result: unknown[] = [];
        for (const child of item) result.push(await walk(child, key, parent));
        return result;
      }
      if (item && typeof item === "object") {
        const entries: [string, unknown][] = [];
        for (const [name, child] of Object.entries(item))
          entries.push([name, await walk(child, name, key)]);
        return Object.fromEntries(entries);
      }
      return item;
    };
    return (await walk(value)) as T;
  }
}

/** Freeze the stage's built-in art too; rerenders must not read a changed public tree. */
export async function snapshotStageArt(
  publicRoot: string,
  root: string,
): Promise<Record<string, string>> {
  const entries: Array<{ relPath: string; source: string; mtimeMs: number; size: number }> = [];
  async function collect(path: string) {
    const source = bundlePath(publicRoot, path);
    const info = await stat(source);
    if (info.isDirectory()) {
      const names = (await readdir(source)).sort();
      for (const name of names) await collect(`${path}/${name}`);
      return;
    }
    entries.push({ relPath: path, source, mtimeMs: info.mtimeMs, size: info.size });
  }
  for (const path of [
    "avatars/personas",
    "visual",
    "logo.png",
    "house-highlights",
  ]) {
    await collect(path);
  }
  const createdDirs = new Set<string>();
  const files: Record<string, string> = {};
  await runWithConcurrency(entries, 16, async ({ relPath, source, mtimeMs, size }) => {
    const destination = bundlePath(root, `static/${relPath}`);
    const parentDir = resolve(destination, "..");
    if (!createdDirs.has(parentDir)) {
      await mkdir(parentDir, { recursive: true });
      createdDirs.add(parentDir);
    }
    await linkOrCopyFile(source, destination);
    const cacheKey = `${source}:${mtimeMs}:${size}`;
    let digest = stageArtHashCache.get(cacheKey);
    if (!digest) {
      digest = sha256(await readFile(source));
      stageArtHashCache.set(cacheKey, digest);
    }
    files[`static/${relPath}`] = digest;
  });
  return files;
}
