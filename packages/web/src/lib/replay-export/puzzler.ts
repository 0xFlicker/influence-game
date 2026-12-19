import { mkdir, writeFile, readFile, cp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";
import { puzzlerSourcePath } from "../puzzler-replay-paths";
import type { PuzzlerSource } from "../puzzler-api";
import {
  buildPuzzlerReplayManifest,
  type PuzzlerAudioManifest,
  type PuzzlerBoardMode,
} from "../../components/games/puzzler/puzzler-cues";
import { DEFAULT_ROOM_BACKDROP } from "../../app/games/[slug]/components/stage-backdrop";
import { PUZZLER_MUSIC } from "../../components/games/puzzler/puzzler-music";
import { readPuzzlerSourceResponse } from "@influence/engine/puzzler/source-read";
import { resolvePublicMediaUrl } from "../public-media-delivery";
import type { CachedAsset } from "./assets";
import { validateManifest, type ReplayManifest } from "./manifest";
import { writeHouseStylesheet } from "./house-styles";

export interface PuzzlerSelection {
  sourceDigest: string;
  gameId: string;
  audience: "combined" | "public" | "operator";
  selectedIds: string[];
  width: number;
  height: number;
  boardMode?: PuzzlerBoardMode;
  thinking?: boolean;
  music?: boolean;
  volume?: number;
}

export interface PreparedPuzzler {
  schema: "house.puzzler-export.v2";
  sourceDigest: string;
  rendererDigest: string;
  input: { manifest: ReplayManifest };
  assets: { path: string; sha256: string; byteLength: number }[];
}

const hash = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

interface PublishedAudioTrackResponse {
  id: string;
  clips: Array<{
    momentId: string;
    versionId: string;
    sha256: string;
    durationMs: number;
    url: string;
  }>;
}

/** Freeze authorized source, selected moments, cast/room/audio assets, and unified HouseReplay manifest before Chromium. */
export async function preparePuzzlerExport(options: {
  apiOrigin: string;
  token: string;
  gameId: string;
  audience: "combined" | "public" | "operator";
  directory: string;
  selection?: PuzzlerSelection;
  width?: number;
  height?: number;
  thinking?: boolean;
  boardMode?: PuzzlerBoardMode;
  music?: boolean;
  volume?: number;
}): Promise<PreparedPuzzler> {
  if (!options.token) throw new Error("Export requires an authenticated operator session");
  const origin = new URL(options.apiOrigin).origin;
  function request(path: string): Promise<Response> {
    const url = new URL(resolvePublicMediaUrl(new URL(path, origin).toString()));
    const headers = url.origin === origin ? { Authorization: `Bearer ${options.token}` } : undefined;
    return fetch(url, { headers, redirect: "error" });
  }
  async function fetchBytes(path: string): Promise<Uint8Array> {
    const response = await request(path);
    if (!response.ok) throw new Error(`Puzzler export asset read failed (${response.status})`);
    return new Uint8Array(await response.arrayBuffer());
  }
  const path = puzzlerSourcePath(options.gameId, options.audience, options.selection?.sourceDigest);
  const response = await readPuzzlerSourceResponse(sequence => request(sequence ? path + "&sequence=" + sequence : path));
  if (!response.ok) throw new Error(`Puzzler export source read failed (${response.status})`);
  const source = await response.json() as PuzzlerSource;
  if (
    options.selection &&
    (options.selection.sourceDigest !== source.sourceDigest ||
      options.selection.gameId !== source.gameId ||
      options.selection.audience !== options.audience)
  ) {
    throw new Error("Selection does not match this frozen source; refresh explicitly before exporting");
  }
  const selectedIds = options.selection?.selectedIds;
  if (
    selectedIds &&
    (!selectedIds.length ||
      new Set(selectedIds).size !== selectedIds.length ||
      selectedIds.some(id => !source.moments.some(moment => moment.id === id)))
  ) {
    throw new Error("Selection contains unknown, duplicate or no moments");
  }

  const selected: PuzzlerSource = {
    ...source,
    moments: source.moments.filter(moment => !selectedIds || selectedIds.includes(moment.id)),
    seats: structuredClone(source.seats),
    ...(source.assets ? { assets: structuredClone(source.assets) } : {}),
  };
  const width = options.selection?.width ?? options.width ?? 1280;
  const height = options.selection?.height ?? options.height ?? 720;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 240 || height < 200 || width % 2 || height % 2) {
    throw new Error("Puzzler video requires even pixel dimensions of at least 240 by 200");
  }

  await mkdir(join(options.directory, "assets"), { recursive: true });
  const assets: PreparedPuzzler["assets"] = [];
  const cachedAssets: Record<string, CachedAsset> = {};
  const downloaded = new Map<string, string>();

  async function freezeImage(sourceUrl: string | null, widthHint = 512, heightHint = 512): Promise<string | null> {
    if (!sourceUrl) return null;
    let rel = downloaded.get(sourceUrl);
    if (!rel) {
      const bytes = await fetchBytes(sourceUrl);
      const digest = hash(bytes);
      rel = `assets/image-${digest.slice(7)}`;
      await writeFile(join(options.directory, rel), bytes);
      if (!assets.some(item => item.path === rel)) {
        assets.push({ path: rel, sha256: digest, byteLength: bytes.byteLength });
      }
      cachedAssets[rel] = {
        path: rel,
        sha256: digest,
        mediaType: "image",
        width: widthHint,
        height: heightHint,
      };
      downloaded.set(sourceUrl, rel);
    }
    return rel;
  }

  for (const seat of selected.seats) {
    seat.avatarUrl = await freezeImage(seat.avatarUrl, 512, 512);
    seat.fullBodyReferenceUrl = await freezeImage(seat.fullBodyReferenceUrl, 1024, 1536);
    if (seat.headPosition) {
      seat.headPosition = {
        ...seat.headPosition,
        sourceUrl: (await freezeImage(seat.headPosition.sourceUrl, seat.headPosition.sourceWidth, seat.headPosition.sourceHeight))!,
      };
    }
    if (seat.portraitCrop) {
      seat.portraitCrop = {
        ...seat.portraitCrop,
        sourceUrl: (await freezeImage(seat.portraitCrop.sourceUrl, 512, 512))!,
      };
    }
  }
  for (const asset of selected.assets ?? []) {
    const bytes = await fetchBytes(asset.url);
    if (hash(bytes) !== asset.sha256 || bytes.byteLength !== asset.byteLength) {
      throw new Error("Pinned game asset integrity failed");
    }
    const rel = `assets/image-${asset.sha256.slice(7)}`;
    await writeFile(join(options.directory, rel), bytes);
    if (!assets.some(item => item.path === rel)) {
      assets.push({ path: rel, sha256: asset.sha256, byteLength: asset.byteLength });
    }
    cachedAssets[rel] = {
      path: rel,
      sha256: asset.sha256,
      mediaType: "image",
      width: asset.width,
      height: asset.height,
    };
    asset.url = rel;
  }

  const thinking = options.audience === "public"
    ? false
    : (options.selection?.thinking ?? options.thinking ?? false);
  const boardMode = options.selection?.boardMode ?? options.boardMode ?? "auto";
  const musicEnabled = options.selection?.music ?? options.music ?? false;
  const musicVolume = options.selection?.volume ?? options.volume ?? 0.3;

  // Freeze published House TTS clips when available so local CLI exports match Studio and Cloud Batch timing.
  let audioManifest: PuzzlerAudioManifest | null = null;
  try {
    const prodAudience = options.audience === "public" ? "public" : "omniscient";
    const audioRes = await request(
      `/api/admin/production/games/${encodeURIComponent(source.gameId)}/audio/manifest?audience=${prodAudience}&thinking=${thinking ? "on" : "off"}`,
    );
    if (audioRes.ok) {
      const publication = (await audioRes.json()) as PublishedAudioTrackResponse | null;
      if (publication?.clips?.length) {
        const clips: PuzzlerAudioManifest["clips"] = {};
        for (const clip of publication.clips) {
          const bytes = await fetchBytes(clip.url);
          const digest = hash(bytes);
          const rel = `assets/audio-${digest.slice(7)}.mp3`;
          await writeFile(join(options.directory, rel), bytes);
          if (!assets.some(item => item.path === rel)) {
            assets.push({ path: rel, sha256: digest, byteLength: bytes.byteLength });
          }
          cachedAssets[rel] = {
            path: rel,
            sha256: digest,
            mediaType: "audio",
            durationMs: clip.durationMs,
          };
          (clips as Record<string, { assetId: string; durationMs: number }>)[clip.momentId] = {
            assetId: rel,
            durationMs: clip.durationMs,
          };
        }
        if (Object.keys(clips).length > 0) {
          audioManifest = { clips };
        }
      }
    }
  } catch {
    // Unvoiced local exports continue cleanly with text-reading durations.
  }

  const webRoot = resolve(import.meta.dir, "../../..");
  let fallbackBackgroundUrl: string | undefined;
  if (!(selected.assets && selected.assets.length > 0)) {
    const fallbackDiskPath = join(webRoot, "public", DEFAULT_ROOM_BACKDROP.replace(/^\/+/, ""));
    const bytes = new Uint8Array(await readFile(fallbackDiskPath));
    const digest = hash(bytes);
    const rel = `assets/image-room-default-${digest.slice(7, 23)}.jpg`;
    await writeFile(join(options.directory, rel), bytes);
    if (!assets.some(item => item.path === rel)) {
      assets.push({ path: rel, sha256: digest, byteLength: bytes.byteLength });
    }
    cachedAssets[rel] = {
      path: rel,
      sha256: digest,
      mediaType: "image",
      width: 1536,
      height: 864,
    };
    fallbackBackgroundUrl = rel;
  }

  // Freeze House Puzzler instrumental beds into the export bundle when music is requested.
  const musicAssetPaths: Partial<Record<keyof typeof PUZZLER_MUSIC, string>> = {};
  if (musicEnabled) {
    for (const [kind, track] of Object.entries(PUZZLER_MUSIC) as [
      keyof typeof PUZZLER_MUSIC,
      (typeof PUZZLER_MUSIC)[keyof typeof PUZZLER_MUSIC],
    ][]) {
      const diskPath = join(webRoot, "public", track.src.replace(/^\/+/, ""));
      const bytes = new Uint8Array(await readFile(diskPath));
      const digest = hash(bytes);
      const rel = `assets/music-${kind}-${digest.slice(7, 23)}.mp3`;
      await writeFile(join(options.directory, rel), bytes);
      if (!assets.some(item => item.path === rel)) {
        assets.push({ path: rel, sha256: digest, byteLength: bytes.byteLength });
      }
      musicAssetPaths[kind] = rel;
    }
  }

  const compiled = buildPuzzlerReplayManifest(selected, {
    selectedIds,
    thinking,
    boardMode,
    width,
    height,
    fps: 30,
    music: musicEnabled,
    musicVolume,
    assets: cachedAssets,
    ...(fallbackBackgroundUrl ? { fallbackBackgroundUrl } : {}),
    ...(musicEnabled ? { musicAssetPaths } : {}),
    audioManifest,
  });
  validateManifest(compiled.manifest);

  const prepared: PreparedPuzzler = {
    schema: "house.puzzler-export.v2",
    sourceDigest: source.sourceDigest,
    rendererDigest: source.rendererDigest,
    assets,
    input: { manifest: compiled.manifest },
  };
  await writeFile(join(options.directory, "puzzler-manifest.json"), JSON.stringify(prepared, null, 2));
  return prepared;
}

export async function bundlePuzzlerExport(manifest: PreparedPuzzler, directory: string): Promise<string> {
  for (const asset of manifest.assets) {
    const bytes = new Uint8Array(await readFile(join(directory, asset.path)));
    if (bytes.byteLength !== asset.byteLength || hash(bytes) !== asset.sha256) {
      throw new Error("Puzzler bundle asset integrity failed");
    }
  }
  const webRoot = resolve(import.meta.dir, "../../..");
  const stylesheet = await writeHouseStylesheet(directory);
  const entry = resolve(directory, "puzzler-entry.tsx");
  await writeFile(entry, `import ${JSON.stringify(stylesheet)};\nimport ${JSON.stringify(join(webRoot, "src/remotion/house-replay/index.tsx"))};\n`);
  const serveUrl = await bundle({
    entryPoint: entry,
    ignoreRegisterRootWarning: true,
    rootDir: webRoot,
    publicDir: resolve(directory, "assets"),
    outDir: resolve(directory, "render-app"),
    webpackOverride: config => {
      for (const rule of config.module?.rules ?? []) {
        if (rule && typeof rule === "object" && Array.isArray(rule.use)) {
          for (const loader of rule.use) {
            if (loader && typeof loader === "object" && loader.loader?.includes("css-loader")) {
              loader.options = { ...(typeof loader.options === "object" ? loader.options : {}), url: false };
            }
          }
        }
      }
      return {
        ...config,
        resolve: { ...config.resolve, alias: { ...config.resolve?.alias, "@": join(webRoot, "src") } },
      };
    },
  });
  await mkdir(join(serveUrl, "public", "assets"), { recursive: true });
  await cp(join(directory, "assets"), join(serveUrl, "public", "assets"), { recursive: true });
  return serveUrl;
}

export const PUZZLER_EXPORT_CRF = 15;
// Avoid a lossy JPEG pass before H.264 encodes portrait edges and dialogue.
export const PUZZLER_EXPORT_IMAGE_FORMAT = "png";

export async function renderPuzzlerExport(
  prepared: PreparedPuzzler,
  directory: string,
  output: string,
  frameRange?: [number, number],
): Promise<void> {
  const serveUrl = await bundlePuzzlerExport(prepared, directory);
  const browserExecutable = process.env.REPLAY_BROWSER_EXECUTABLE;
  const composition = await selectComposition({
    serveUrl,
    id: "HouseReplay",
    inputProps: prepared.input,
    browserExecutable,
    timeoutInMilliseconds: 60_000,
  });
  await renderMedia({
    composition,
    serveUrl,
    inputProps: prepared.input,
    outputLocation: output,
    codec: "h264",
    crf: PUZZLER_EXPORT_CRF,
    imageFormat: PUZZLER_EXPORT_IMAGE_FORMAT,
    concurrency: 1,
    browserExecutable,
    timeoutInMilliseconds: 60_000,
    ...(frameRange ? { frameRange } : {}),
  });
}
