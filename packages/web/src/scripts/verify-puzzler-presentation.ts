/** Provider-free picture and cut parity through the normal Puzzler adapters. */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "@playwright/test";
import { bundle } from "@remotion/bundler";
import { openBrowser, renderStill, selectComposition } from "@remotion/renderer";
import { bundlePuzzlerExport, preparePuzzlerExport, renderPuzzlerExport } from "../lib/replay-export/puzzler";
import { runProcess, sha256 } from "../lib/replay-export/assets";
import { writeHouseStylesheet } from "../lib/replay-export/house-styles";
import type { PuzzlerRenderer } from "../components/games/puzzler/load-renderer";
import { puzzlerSceneFixture } from "./puzzler-scene-fixture";

const webRoot = resolve(import.meta.dir, "../.."), root = resolve(webRoot, "../..");
const output = resolve(process.argv[2] ?? join(root, ".renders", `puzzler-scenes-${Date.now()}`));
await mkdir(output, { recursive: true });
const { buildTrustedPuzzlerRenderer } = (await import(pathToFileURL(join(root, "packages/api/src/services/puzzler/renderer-build.ts")).href)
  ) as { buildTrustedPuzzlerRenderer: (root: string) => Promise<{ bytes: Uint8Array; digest: string }> };
const artifact = await buildTrustedPuzzlerRenderer(root);
const artifactPath = join(output, "renderer.mjs");
await writeFile(artifactPath, artifact.bytes);
const renderer = await import(pathToFileURL(artifactPath).href) as PuzzlerRenderer;
const background = await readFile(join(webRoot, "public/visual/influence/rooms-v1/lobby.jpg"));
const source = puzzlerSceneFixture(artifact.digest, { id: "lobby", role: "background", sha256: `sha256:${sha256(background)}`,
  byteLength: background.length, mimeType: "image/jpeg", width: 1672, height: 941, provenance: { kind: "library", libraryId: "influence/rooms-v1/lobby" },
  url: "/api/puzzler/fixture/assets/lobby" });
const stylesheet = await writeHouseStylesheet(output), entry = join(output, "viewer-entry.tsx");
await writeFile(entry, `import ${JSON.stringify(stylesheet)};\nimport ${JSON.stringify(join(import.meta.dir, "puzzler-parity-frame.tsx"))};\n`);
const app = await bundle({ entryPoint: entry, rootDir: webRoot, publicDir: null, outDir: join(output, "browser-app"), ignoreRegisterRootWarning: true,
  webpackOverride: config => {
    for (const rule of config.module?.rules ?? []) if (rule && typeof rule === "object" && Array.isArray(rule.use)) for (const loader of rule.use) {
      if (loader && typeof loader === "object" && "loader" in loader && loader.loader?.includes("css-loader")) loader.options = { ...(typeof loader.options === "object" ? loader.options : {}), url: false };
    }
    return { ...config, experiments: { ...config.experiments, topLevelAwait: true }, resolve: { ...config.resolve, alias: { ...config.resolve?.alias, "@": join(webRoot, "src") } } };
  } });
const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, OPTIONS" };
const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  if (request.method === "OPTIONS") return new Response(null, { headers });
  if (request.headers.get("authorization") !== "Bearer synthetic-proof-only") return new Response(null, { status: 401, headers });
  const path = new URL(request.url).pathname;
  if (path === "/api/puzzler/fixture/renderer") return new Response(new Uint8Array(artifact.bytes).buffer, { headers: { ...headers, "Content-Type": "text/javascript" } });
  if (path === "/api/puzzler/fixture/assets/lobby") return new Response(background, { headers: { ...headers, "Content-Type": "image/jpeg" } });
  if (path === "/api/puzzler/fixture/source") return Response.json(source, { headers });
  return new Response(null, { status: 404, headers });
} });
const apiOrigin = `http://127.0.0.1:${api.port}`;
let input: { source: typeof source; width: number; height: number; apiOrigin: string; selectedIds?: string[] } = { source, width: 640, height: 360, apiOrigin };
const web = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  const path = new URL(request.url).pathname;
  if (path === "/case.json") return Response.json(input);
  if (path === "/") return new Response('<!doctype html><html><body style="margin:0"><div id="root"></div><script src="/bundle.js"></script></body></html>', { headers: { "Content-Type": "text/html" } });
  return new Response(Bun.file(join(path.startsWith("/avatars/") ? join(webRoot, "public") : app, path)));
} });
const origin = `http://127.0.0.1:${web.port}`;
for (const seat of source.seats) {
  if (seat.avatarUrl) seat.avatarUrl = origin + seat.avatarUrl;
  if (seat.fullBodyReferenceUrl) seat.fullBodyReferenceUrl = origin + seat.fullBodyReferenceUrl;
  if (seat.portraitCrop) seat.portraitCrop.sourceUrl = origin + seat.portraitCrop.sourceUrl;
  if (seat.headPosition) {
    const path = seat.headPosition.sourceUrl;
    const bytes = await readFile(join(webRoot, "public", path));
    if (sha256(bytes) !== seat.headPosition.sourceHash) throw new Error("Fixture art differs from the frozen head-position source");
    seat.headPosition.sourceUrl = origin + path;
  }
}
const executable = process.env.REPLAY_BROWSER_EXECUTABLE ?? chromium.executablePath();
process.env.REPLAY_BROWSER_EXECUTABLE = executable;
const browser = await chromium.launch({ executablePath: executable, headless: true });
const remotion = await openBrowser("chrome", { browserExecutable: executable });
const comparisons: object[] = [];
const prepared = await preparePuzzlerExport({ apiOrigin, token: "synthetic-proof-only", gameId: source.gameId,
  audience: "combined", directory: join(output, "prepared") });
const bundled = await bundlePuzzlerExport(prepared, join(output, "prepared"));
const clips: { momentId: string; path: string; frame: number; difference: number }[] = [];

function frameAt(milliseconds: number) { return Math.round(milliseconds * .03); }

async function openPicture(width: number, height: number, selectedIds?: string[]) {
  input = { source, width, height, apiOrigin, selectedIds };
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(origin);
  await page.locator("[data-puzzler-frame]").waitFor();
  return page;
}

async function seek(page: Page, frame: number, index: number) {
  await page.evaluate(frame => window.puzzlerSeek(frame), frame);
  try {
    await page.waitForFunction(index => document.querySelector("[data-puzzler-frame]")?.getAttribute("data-page-index") === String(index), index, { timeout: 10000 });
  } catch (cause) {
    const state = await page.evaluate(() => ({ ...window.puzzlerState(), body: document.body.innerText.slice(0, 180),
      page: document.querySelector("[data-puzzler-frame]")?.getAttribute("data-page-index") }));
    throw new Error(`Seek to frame ${frame}, page ${index} failed: ${JSON.stringify(state)}`, { cause });
  }
}

async function audit(page: Page) {
  const problems = await page.locator("[data-puzzler-frame]").evaluate(root => {
    const problems: string[] = [], bounds = root.getBoundingClientRect();
    for (const element of root.querySelectorAll("*")) {
      const style = getComputedStyle(element);
      if ([style.overflowX, style.overflowY].some(value => value === "auto" || value === "scroll")) problems.push("scrollable picture");
    }
    for (const element of root.querySelectorAll("[data-scene-title],[data-scene-copy],[data-scene-grid],[data-scene-block-text],[data-scene-inventory],[data-scene-table],[data-scene-ranking],[data-conversation-caption],[data-conversation-name]")) {
      const box = element.getBoundingClientRect();
      const name = element.getAttributeNames().find(name => name.startsWith("data-"));
      if (box.left < bounds.left - .5 || box.top < bounds.top - .5 || box.right > bounds.right + .5 || box.bottom > bounds.bottom + .5) problems.push(`${name} outside picture`);
      if (element.clientWidth && element.scrollWidth > element.clientWidth + 1 || element.clientHeight && element.scrollHeight > element.clientHeight + 1) problems.push(`${name} overflows box`);
    }
    const momentId = root.getAttribute("data-scene-id");
    if (momentId === "wall-move" || momentId === "wall-report") {
      const grid = root.querySelector("[data-scene-grid]"), copy = root.querySelector("[data-scene-copy]"), legend = root.querySelector("[data-scene-context]");
      if (!grid || !copy?.textContent?.trim() || !legend?.textContent?.trim()) problems.push("Missing board, move or legend on a wall play");
      if (grid && bounds.width >= 640) {
        const box = grid.getBoundingClientRect();
        if (Math.min(box.width, box.height) < bounds.height * .45) problems.push("The board occupies less than 45% of picture height");
      }
      const owners = [...root.querySelectorAll("[data-scene-inventory]")];
      if (owners.map(owner => owner.getAttribute("data-scene-inventory")).join() !== "seat-2,seat-3,seat-4,seat-5") problems.push("Wall inventories must appear together");
      const regions = [grid, copy, legend, ...owners].flatMap(element => element ? [element.getBoundingClientRect()] : []);
      for (const [i, a] of regions.entries()) {
        if (regions.slice(i + 1).some(b => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)) {
          problems.push("Board, copy, legend or inventories overlap");
        }
      }
      if (bounds.width >= 640) {
        if (momentId === "wall-move" && copy?.textContent !== "West stepped to F5.") problems.push("Move caption changed");
        if (legend?.textContent !== "N North · E East · S South · W West · * bell · # wall · . empty") problems.push("Incomplete board legend");
        for (const owner of owners) {
          const pieces = [...owner.querySelectorAll('svg[role="img"]')].map(piece => piece.getAttribute("aria-label"));
          if (pieces.join() !== "Bar,Elbow,Stair") problems.push("Incomplete wall inventory");
        }
      }
    }
    return problems;
  });
  if (problems.length) throw new Error(problems.join(", "));
}

async function difference(a: string, b: string) {
  const paths = [join(output, "a.rgb"), join(output, "b.rgb")];
  for (const [index, image] of [a, b].entries()) await runProcess("ffmpeg", ["-y", "-v", "error", "-i", image, "-pix_fmt", "rgb24", "-f", "rawvideo", paths[index]!]);
  const [actual, expected] = await Promise.all(paths.map(path => readFile(path)));
  if (actual!.length !== expected!.length) throw new Error("Picture dimensions differ");
  return actual!.reduce((sum, value, index) => sum + Math.abs(value - expected![index]!), 0) / actual!.length;
}

try {
  for (const [width, height] of [[240, 200], [316, 674], [640, 360], [1280, 720]] as const) {
    const full = renderer.preparePuzzlerTimeline(source, width, height);
    const viewer = await openPicture(width, height);
    try {
      for (const [index, page] of full.pages.entries()) {
        await seek(viewer, frameAt(page.startMs) + 15, index);
        try { await audit(viewer); }
        catch (error) {
          await viewer.locator("[data-puzzler-frame]").screenshot({ path: join(output, `${width}x${height}-${page.momentId}-failure.png`) });
          throw new Error(`${width}x${height} ${page.momentId} page ${index}: ${error instanceof Error ? error.message : error}`);
        }
      }
      for (const moment of source.moments.toReversed()) {
        const index = full.pages.findIndex(page => page.momentId === moment.id);
        const last = full.pages.findLastIndex(page => page.momentId === moment.id);
        if (moment.id === "wall-move" && width >= 640 && index !== last) throw new Error("A short wall move consumes multiple advances");
        const prefix = join(output, `${width}x${height}-${moment.id}`);
        const cutExport = await preparePuzzlerExport({ apiOrigin, token: "synthetic-proof-only", gameId: source.gameId, audience: "combined",
          directory: join(output, "cuts", `${width}x${height}-${moment.id}`), selection: { sourceDigest: source.sourceDigest,
            gameId: source.gameId, audience: "combined", selectedIds: [moment.id], width, height } });
        if (cutExport.input.puzzler.source.moments.length !== 1) throw new Error("Cut retained omitted moments");
        const composition = await selectComposition({ serveUrl: bundled, id: "PuzzlerReplay", inputProps: cutExport.input, puppeteerInstance: remotion });
        // Start the isolated long report directly on its last page, then seek backward.
        const samples = moment.id === "wall-report" && last !== index ? [last, index] : [index];
        const cut = await openPicture(width, height, [moment.id]);
        try {
          for (const pageIndex of samples) {
            const frame = frameAt(full.pages[pageIndex]!.startMs) + 15;
            const localFrame = frame - frameAt(full.pages[index]!.startMs);
            const stem = pageIndex === index ? prefix : `${prefix}-last`;
            await seek(viewer, frame, pageIndex);
            await viewer.locator("[data-puzzler-frame]").screenshot({ path: `${stem}-viewer.png` });
            await seek(cut, localFrame, pageIndex - index);
            await audit(cut);
            await cut.locator("[data-puzzler-frame]").screenshot({ path: `${stem}-studio.png` });
            await renderStill({ serveUrl: bundled, composition, inputProps: cutExport.input, frame: localFrame, output: `${stem}-export.png`, puppeteerInstance: remotion });
            const studioDifference = await difference(`${stem}-viewer.png`, `${stem}-studio.png`);
            const exportDifference = await difference(`${stem}-studio.png`, `${stem}-export.png`);
            if (studioDifference > .15 || exportDifference > .15) throw new Error(`Scene parity failed for ${stem}: ${studioDifference}/${exportDifference}`);
            comparisons.push({ momentId: moment.id, kind: moment.scene.kind, frame, localFrame, width, height, studioDifference, exportDifference });
          }
        } finally { await cut.close(); }
        if (width === 640 && (moment.id === "moment-3" || moment.id === "wall-move")) {
          const path = `${prefix}.mp4`, decoded = `${prefix}-decoded.png`;
          await renderPuzzlerExport(cutExport, join(output, "cuts", `${width}x${height}-${moment.id}`), path, [0, 29]);
          await runProcess("ffmpeg", ["-y", "-v", "error", "-i", path, "-vf", "select=eq(n\\,15)", "-frames:v", "1", decoded]);
          const delta = await difference(`${prefix}-export.png`, decoded);
          if (delta > 3) throw new Error(`Encoded frame differs by ${delta}`);
          clips.push({ momentId: moment.id, path, difference: delta, frame: 15 });
        }
      }
    } finally { await viewer.close(); }
  }
  if (clips.length !== 2) throw new Error("Both the move and conversation require encoded proof");
  await writeFile(join(output, "proof.json"), JSON.stringify({ rendererDigest: artifact.digest, comparisons, clips }, null, 2));
  console.log(JSON.stringify({ output, comparisons: comparisons.length, clips }));
} finally {
  await Promise.all([browser.close(), remotion.close({ silent: true })]);
  web.stop(true); api.stop(true);
}
