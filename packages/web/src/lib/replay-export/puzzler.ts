import { mkdir, writeFile, readFile, cp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { bundle } from "@remotion/bundler";
import { renderMedia, selectComposition } from "@remotion/renderer";
import { puzzlerSourcePath, puzzlerRendererPath } from "../puzzler-replay-paths";
import type { PuzzlerSource } from "../puzzler-api";
import type { PuzzlerRenderer } from "../../components/games/puzzler/load-renderer";
import type { PuzzlerRenderInput } from "../../remotion/house-replay";
import { readPuzzlerSourceResponse } from "@influence/engine/puzzler/source-read";
import { resolvePublicMediaUrl } from "../public-media-delivery";
import { writeHouseStylesheet } from "./house-styles";

export interface PuzzlerSelection { sourceDigest: string; gameId: string; audience: "combined" | "public" | "operator"; selectedIds: string[]; width: number; height: number }
export interface PreparedPuzzler { schema: "house.puzzler-export.v1"; sourceDigest: string; rendererDigest: string; input: PuzzlerRenderInput; assets: { path: string; sha256: string; byteLength: number }[] }
const hash = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Freeze authorized source, selected moments, cast images and exact trusted renderer before Chromium. */
export async function preparePuzzlerExport(options: { apiOrigin: string; token: string; gameId: string; audience: "combined" | "public" | "operator"; directory: string; selection?: PuzzlerSelection; width?: number; height?: number }): Promise<PreparedPuzzler> {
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
  if (options.selection && (options.selection.sourceDigest !== source.sourceDigest || options.selection.gameId !== source.gameId || options.selection.audience !== options.audience)) throw new Error("Selection does not match this frozen source; refresh explicitly before exporting");
  const selectedIds = options.selection?.selectedIds;
  if (selectedIds && (!selectedIds.length || new Set(selectedIds).size !== selectedIds.length || selectedIds.some(id => !source.moments.some(moment => moment.id === id)))) throw new Error("Selection contains unknown, duplicate or no moments");
  const selected = {
    ...source,
    moments: source.moments.filter(moment => !selectedIds || selectedIds.includes(moment.id)),
    seats: structuredClone(source.seats),
    ...(source.assets ? {assets: structuredClone(source.assets)} : {}),
  };
  const width = options.selection?.width ?? options.width ?? 1280; const height = options.selection?.height ?? options.height ?? 720;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 240 || height < 200 || width % 2 || height % 2) throw new Error("Puzzler video requires even pixel dimensions of at least 240 by 200");
  await mkdir(join(options.directory, "assets"), { recursive: true });
  const assets: PreparedPuzzler["assets"] = [];
  const renderer = await fetchBytes(puzzlerRendererPath(source.gameId));
  if (hash(renderer) !== source.rendererDigest) throw new Error("Pinned renderer hash mismatch");
  const rendererName = `assets/renderer-${source.rendererDigest.slice(7)}.mjs`;
  await writeFile(join(options.directory, rendererName), renderer);
  assets.push({ path: rendererName, sha256: source.rendererDigest, byteLength: renderer.byteLength });
  const downloaded = new Map<string, string>();
  async function freezeImage(sourceUrl: string | null): Promise<string | null> {
    if (!sourceUrl) return null;
    let path = downloaded.get(sourceUrl);
    if (!path) { const bytes = await fetchBytes(sourceUrl); const digest = hash(bytes); path = `assets/image-${digest.slice(7)}`; await writeFile(join(options.directory, path), bytes); assets.push({ path, sha256: digest, byteLength: bytes.byteLength }); downloaded.set(sourceUrl, path); }
    return path;
  }
  for (const seat of selected.seats) {
    seat.avatarUrl = await freezeImage(seat.avatarUrl);
    seat.fullBodyReferenceUrl = await freezeImage(seat.fullBodyReferenceUrl);
    if (seat.headPosition) seat.headPosition = { ...seat.headPosition, sourceUrl: (await freezeImage(seat.headPosition.sourceUrl))! };
    if (seat.portraitCrop) seat.portraitCrop = { ...seat.portraitCrop, sourceUrl: (await freezeImage(seat.portraitCrop.sourceUrl))! };
  }
  for (const asset of selected.assets ?? []) {
    const bytes = await fetchBytes(asset.url);
    if (hash(bytes) !== asset.sha256 || bytes.byteLength !== asset.byteLength) throw new Error("Pinned game asset integrity failed");
    const path = `assets/image-${asset.sha256.slice(7)}`;
    await writeFile(join(options.directory, path), bytes);
    if (!assets.some(item => item.path === path)) assets.push({path, sha256: asset.sha256, byteLength: asset.byteLength});
    asset.url = path;
  }
  // This is the retained House-built renderer, never a candidate rule/presentation bundle.
  const retained = await import(pathToFileURL(join(options.directory, rendererName)).href) as PuzzlerRenderer;
  if (retained.rendererProtocolVersion !== 1 || typeof retained.preparePuzzlerTimeline !== "function") throw new Error("Unsupported retained renderer");
  const timeline = retained.preparePuzzlerTimeline(selected, width, height);
  const prepared: PreparedPuzzler = { schema: "house.puzzler-export.v1", sourceDigest: source.sourceDigest, rendererDigest: source.rendererDigest, assets, input: { puzzler: { source: selected, rendererUrl: rendererName, rendererDigest: source.rendererDigest }, width, height, fps: 30, durationInFrames: Math.ceil(timeline.durationMs * .03) } };
  await writeFile(join(options.directory, "puzzler-manifest.json"), JSON.stringify(prepared, null, 2));
  return prepared;
}

export async function bundlePuzzlerExport(manifest: PreparedPuzzler, directory: string): Promise<string> {
  for (const asset of manifest.assets) { const bytes = new Uint8Array(await readFile(join(directory, asset.path))); if (bytes.byteLength !== asset.byteLength || hash(bytes) !== asset.sha256) throw new Error("Puzzler bundle asset integrity failed"); }
  const webRoot = resolve(import.meta.dir, "../../..");
  const stylesheet = await writeHouseStylesheet(directory);
  const entry = resolve(directory, "puzzler-entry.tsx");
  await writeFile(entry, `import ${JSON.stringify(stylesheet)};\nimport ${JSON.stringify(join(webRoot, "src/remotion/house-replay/index.tsx"))};\n`);
  const serveUrl = await bundle({ entryPoint: entry, ignoreRegisterRootWarning: true, rootDir: webRoot, publicDir: resolve(directory, "assets"), outDir: resolve(directory, "render-app"), webpackOverride: config => {
    for (const rule of config.module?.rules ?? []) if (rule && typeof rule === "object" && Array.isArray(rule.use))
      for (const loader of rule.use) if (loader && typeof loader === "object" && loader.loader?.includes("css-loader")) loader.options = { ...(typeof loader.options === "object" ? loader.options : {}), url: false };
    return { ...config, resolve: { ...config.resolve, alias: { ...config.resolve?.alias, "@": join(webRoot, "src") } } };
  } });
  await mkdir(join(serveUrl, "public", "assets"), { recursive: true });
  await cp(join(directory, "assets"), join(serveUrl, "public", "assets"), { recursive: true });
  return serveUrl;
}
export const PUZZLER_EXPORT_CRF = 15;
// Avoid a lossy JPEG pass before H.264 encodes portrait edges and dialogue.
export const PUZZLER_EXPORT_IMAGE_FORMAT = "png";
export async function renderPuzzlerExport(manifest: PreparedPuzzler, directory: string, output: string, frameRange?: [number, number]): Promise<void> {
  const serveUrl = await bundlePuzzlerExport(manifest, directory);
  const browserExecutable = process.env.REPLAY_BROWSER_EXECUTABLE;
  const composition = await selectComposition({ serveUrl, id: "PuzzlerReplay", inputProps: manifest.input, browserExecutable, timeoutInMilliseconds: 60_000 });
  await renderMedia({ composition, serveUrl, inputProps: manifest.input, outputLocation: output, codec: "h264", crf: PUZZLER_EXPORT_CRF, imageFormat: PUZZLER_EXPORT_IMAGE_FORMAT, concurrency: 1, browserExecutable, timeoutInMilliseconds: 60_000, ...(frameRange ? { frameRange } : {}) });
}
