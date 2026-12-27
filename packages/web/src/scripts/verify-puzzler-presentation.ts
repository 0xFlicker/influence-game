/** Provider-free picture, thinking, SVG board, Studio Source, Studio Selected Cut, and export parity through unified HouseReplay. */
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { bundle } from "@remotion/bundler";
import { openBrowser, renderMedia, renderStill, selectComposition } from "@remotion/renderer";
import { mingleMovementScene, type SceneBlock, type SceneMoment } from "@influence/engine/competitions/scene";
import { assembleProductionCatalog, type ProductionSource } from "@influence/engine/production-moments";
import { buildPuzzlerReplayManifest, type PuzzlerBoardMode } from "../components/games/puzzler/puzzler-cues";
import { bindPuzzlerProductionPresentation } from "../lib/production-studio";
import { runProcess, sha256, type CachedAsset } from "../lib/replay-export/assets";
import { writeHouseStylesheet } from "../lib/replay-export/house-styles";
import { validateManifest } from "../lib/replay-export/manifest";
import { compilePresentation } from "../lib/replay-export/presentation";
import { parseTimingProfile } from "../lib/replay-export/timing";
import type { PuzzlerSource } from "../lib/puzzler-api";
import { assertPlayerNeverRemounted } from "./puzzler-mount-probe";
import { puzzlerSceneFixture } from "./puzzler-scene-fixture";

const webRoot = resolve(import.meta.dir, "../..");
const root = resolve(webRoot, "../..");
const output = resolve(process.argv[2] ?? join(root, ".renders", `puzzler-house-replay-${Date.now()}`));
await mkdir(output, { recursive: true });

const background = await readFile(join(webRoot, "public/visual/influence/rooms-v1/lobby.jpg"));
const baseSource = puzzlerSceneFixture(`sha256:${"0".repeat(64)}`, {
  id: "lobby",
  role: "background",
  sha256: `sha256:${sha256(background)}`,
  byteLength: background.length,
  mimeType: "image/jpeg",
  width: 1672,
  height: 941,
  provenance: { kind: "library", libraryId: "influence/rooms-v1/lobby" },
  url: "/api/puzzler/fixture/assets/lobby",
});

const svgBoard: SceneBlock = {
  kind: "svg",
  viewBox: { width: 320, height: 200 },
  title: "River Crossing Track",
  elements: [
    { kind: "rect", x: 10, y: 10, width: 300, height: 180, rx: 12, fill: "#181a28", stroke: "#efdaa7", strokeWidth: 2 },
    { kind: "line", x1: 40, y1: 100, x2: 280, y2: 100, stroke: "#8a859c", strokeWidth: 3, strokeDasharray: "6 4" },
    { kind: "circle", cx: 80, cy: 100, r: 18, seatColorOf: "p1", stroke: "#0c0d16", strokeWidth: 2 },
    { kind: "text", x: 80, y: 100, seatSymbolOf: "p1", fontSize: 16, fontWeight: "bold", textAnchor: "middle", dominantBaseline: "central", fill: "#100f17" },
    { kind: "circle", cx: 220, cy: 100, r: 18, seatColorOf: "p2", stroke: "#0c0d16", strokeWidth: 2 },
    { kind: "text", x: 220, y: 100, seatNameOf: "p2", fontSize: 12, textAnchor: "middle", fill: "#f7f4ee" },
  ],
};

const zonesBoard: SceneBlock = {
  kind: "zones",
  zones: [
    {
      label: "North Bridge",
      value: "3 / 5",
      emphasis: true,
      meter: { value: 3, target: 5 },
      entries: [{ label: "Toll leader", playerId: "p1", value: "+2" }],
    },
    {
      label: "South Ferry",
      value: "2 / 5",
      entries: [{ label: "Reserve", playerId: "p2", value: "1" }],
    },
  ],
};

// Enrich fixture with declarative SVG + zones + thinking for full four-consumer parity coverage.
const augmentedMoments: SceneMoment[] = baseSource.moments.map((moment) => {
  if (moment.id === "moment-3") {
    return {
      ...moment,
      thinking: {
        actorId: "p1",
        text: "If Briar accepts the blue card now, I can lock the northern ferry before round two.",
      },
    };
  }
  if (moment.id === "wall-move") {
    return {
      ...moment,
      thinking: {
        actorId: "p4",
        text: "Stepping to F5 keeps the stair piece ready for the bell opening.",
      },
    };
  }
  return moment;
});

augmentedMoments.splice(2, 0, {
  id: "svg-play",
  ordinal: 3,
  scene: {
    kind: "play",
    title: "River Crossing",
    action: "Advance Token",
    actorId: "p1",
    text: "Aster moved across the dashed river track.",
    main: svgBoard,
    context: zonesBoard,
    backgroundAssetId: "lobby",
  },
  thinking: {
    actorId: "p1",
    text: "Advancing early pressures Briar to spend a reserve card.",
  },
});

// Same cast, then a breakaway, a private line, and a third member joining.
// Each accepted speech carries its own cast, including when earlier cues are omitted.
function mingleLine(id: string, participants: string[], speakerId: string, text: string): SceneMoment {
  return {
    id, ordinal: 0, scene: { kind: "conversation", title: "Mingle", backgroundAssetId: "lobby" },
    speech: { speakerId, participants, text, channelKind: "group", previousSpeakerId: null, addressedPlayerId: null, replyToPlayerId: null },
  };
}
const negotiation = augmentedMoments.findIndex(moment => moment.id === "moment-3");
augmentedMoments.splice(negotiation, 0,
  mingleLine("mingle-shared", baseSource.seats.map(seat => seat.id), "p1",
    "Before the ferry leaves, can anyone offer a blue card? I have enough coins to pay for two crossings. If we can agree on a price here, we might all get across before the river rises."),
  mingleLine("mingle-breakaway", ["p1", "p2"], "p2", "Let’s agree on the price before we bring anyone else in."),
);
augmentedMoments.splice(negotiation + 3, 0,
  { id: "mingle-movement", ordinal: 0, ...mingleMovementScene(
    [{ id: "g1", members: ["p3", "p5", "p6"] }, { id: "g2", members: ["p1", "p2", "p4"] }],
    { groupId: "g2", players: ["p4"] }, baseSource.seats, "lobby",
  ) },
  mingleLine("mingle-joined", ["p1", "p2", "p4"], "p4", "I have the last key. What are you offering?"),
);

const source: PuzzlerSource = {
  ...baseSource,
  moments: augmentedMoments.map((moment, idx) => ({ ...moment, ordinal: idx + 1 })),
};

function assembleFixtureCatalog(puzzlerSource: PuzzlerSource) {
  const sources: ProductionSource[] = puzzlerSource.moments.map((moment) => {
    const actorId =
      moment.scene.kind === "conversation"
        ? moment.speech?.speakerId
        : moment.scene.kind === "play"
          ? moment.scene.actorId
          : undefined;
    const thinking = moment.thinking?.text.trim() ? moment.thinking.text : null;
    return {
      kind: "puzzler-moment",
      momentId: moment.id,
      eventSequence: moment.ordinal,
      momentKind: moment.scene.kind,
      order: { anchor: moment.ordinal, offset: moment.ordinal },
      ...(actorId !== undefined ? { actorId } : {}),
      ...(thinking !== null ? { thinking, defaultThinking: true } : {}),
    };
  });
  return assembleProductionCatalog({
    gameId: puzzlerSource.gameId,
    gameKind: "puzzler",
    audience: "omniscient",
    sources,
  });
}

const stylesheet = await writeHouseStylesheet(output);
const viewerEntry = join(output, "viewer-entry.tsx");
await writeFile(
  viewerEntry,
  `import ${JSON.stringify(stylesheet)};\nimport ${JSON.stringify(join(import.meta.dir, "puzzler-parity-frame.tsx"))};\n`,
);
const remotionEntry = join(output, "remotion-entry.tsx");
await writeFile(
  remotionEntry,
  `import ${JSON.stringify(stylesheet)};\nimport ${JSON.stringify(join(webRoot, "src/remotion/house-replay/index.tsx"))};\n`,
);

type BundleInput = Exclude<Parameters<typeof bundle>[0], string>;
const webpackOverride: NonNullable<BundleInput["webpackOverride"]> = (config) => {
  for (const rule of config.module?.rules ?? []) {
    if (rule && typeof rule === "object" && Array.isArray(rule.use)) {
      for (const loader of rule.use) {
        if (loader && typeof loader === "object" && "loader" in loader && loader.loader?.includes("css-loader")) {
          loader.options = { ...(typeof loader.options === "object" ? loader.options : {}), url: false };
        }
      }
    }
  }
  return {
    ...config,
    experiments: { ...config.experiments, topLevelAwait: true },
    resolve: { ...config.resolve, alias: { ...config.resolve?.alias, "@": join(webRoot, "src") } },
  };
};

const app = await bundle({
  entryPoint: viewerEntry,
  rootDir: webRoot,
  publicDir: null,
  outDir: join(output, "browser-app"),
  ignoreRegisterRootWarning: true,
  webpackOverride,
});

const exportAssetsDir = join(output, "export-assets");
await mkdir(join(exportAssetsDir, "assets"), { recursive: true });
await writeFile(join(exportAssetsDir, "assets/lobby.jpg"), background);
const frozenAssets: Record<string, CachedAsset> = {
  "assets/lobby.jpg": {
    path: "assets/lobby.jpg",
    sha256: `sha256:${sha256(background)}`,
    mediaType: "image",
    width: 1672,
    height: 941,
  },
};

const exportSource: PuzzlerSource = structuredClone(source);
if (exportSource.assets?.[0]) exportSource.assets[0].url = "assets/lobby.jpg";
for (const seat of exportSource.seats) {
  const freezePublic = async (url: string | null): Promise<string | null> => {
    if (!url || !url.startsWith("/")) return url;
    const bytes = await readFile(join(webRoot, "public", url));
    const digest = sha256(bytes);
    const rel = `assets/img-${digest.slice(0, 16)}.png`;
    await writeFile(join(exportAssetsDir, rel), bytes);
    frozenAssets[rel] = { path: rel, sha256: `sha256:${digest}`, mediaType: "image", width: 512, height: 512 };
    return rel;
  };
  seat.avatarUrl = await freezePublic(seat.avatarUrl);
  seat.fullBodyReferenceUrl = await freezePublic(seat.fullBodyReferenceUrl);
  if (seat.portraitCrop) seat.portraitCrop.sourceUrl = (await freezePublic(seat.portraitCrop.sourceUrl))!;
  if (seat.headPosition) seat.headPosition.sourceUrl = (await freezePublic(seat.headPosition.sourceUrl))!;
}

const exportCatalog = assembleFixtureCatalog(exportSource);
const studioExportPresentation = bindPuzzlerProductionPresentation(exportSource, exportCatalog, "auto");
const parityProfile = parseTimingProfile({ ending: { holdMs: 1200 } });

const serveUrl = await bundle({
  entryPoint: remotionEntry,
  rootDir: webRoot,
  publicDir: join(webRoot, "public"),
  outDir: join(output, "remotion-app"),
  ignoreRegisterRootWarning: true,
  webpackOverride,
});
await mkdir(join(serveUrl, "public", "assets"), { recursive: true });
await cp(join(exportAssetsDir, "assets"), join(serveUrl, "public", "assets"), { recursive: true });

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { headers });
    const path = new URL(request.url).pathname;
    if (path === "/api/puzzler/fixture/assets/lobby") {
      return new Response(background, { headers: { ...headers, "Content-Type": "image/jpeg" } });
    }
    if (path === "/api/puzzler/fixture/source") return Response.json(source, { headers });
    return new Response(null, { status: 404, headers });
  },
});

const apiOrigin = `http://127.0.0.1:${api.port}`;
let input: {
  mode?: "viewer" | "studio-source" | "studio-cut";
  source: PuzzlerSource;
  width: number;
  height: number;
  apiOrigin: string;
  selectedIds?: string[];
  thinking?: boolean;
  boardMode?: PuzzlerBoardMode;
} = { mode: "viewer", source, width: 640, height: 360, apiOrigin };

const web = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/case.json") return Response.json(input);
    if (path === "/") {
      return new Response(
        '<!doctype html><html><body style="margin:0"><div id="root"></div><script src="/bundle.js"></script></body></html>',
        { headers: { "Content-Type": "text/html" } },
      );
    }
    const isPublic = path === "/logo.png" || path.startsWith("/avatars/") || path.startsWith("/visual/") || path.startsWith("/music/");
    return new Response(Bun.file(join(isPublic ? join(webRoot, "public") : app, path)));
  },
});
const origin = `http://127.0.0.1:${web.port}`;
for (const seat of source.seats) {
  if (seat.avatarUrl) seat.avatarUrl = origin + seat.avatarUrl;
  if (seat.fullBodyReferenceUrl) seat.fullBodyReferenceUrl = origin + seat.fullBodyReferenceUrl;
  if (seat.portraitCrop) seat.portraitCrop.sourceUrl = origin + seat.portraitCrop.sourceUrl;
  if (seat.headPosition) seat.headPosition.sourceUrl = origin + seat.headPosition.sourceUrl;
}

const executable = process.env.REPLAY_BROWSER_EXECUTABLE ?? chromium.executablePath();
process.env.REPLAY_BROWSER_EXECUTABLE = executable;
const browser = await chromium.launch({ executablePath: executable, headless: true });
const remotion = await openBrowser("chrome", { browserExecutable: executable });

async function auditNoScroll(page: Page) {
  const problems = await page.locator("[data-puzzler-frame]").evaluate((rootEl) => {
    const issues: string[] = [];
    for (const element of rootEl.querySelectorAll("*")) {
      const style = getComputedStyle(element);
      if (style.overflowX === "auto" || style.overflowX === "scroll" || style.overflowY === "auto" || style.overflowY === "scroll") {
        issues.push(`scrollable container: ${element.tagName}`);
      }
    }
    return issues;
  });
  if (problems.length) throw new Error(problems.join("; "));
}

async function difference(a: string, b: string) {
  const paths = [join(output, "a.rgb"), join(output, "b.rgb")];
  for (const [index, image] of [a, b].entries()) {
    await runProcess("ffmpeg", ["-y", "-v", "error", "-i", image, "-pix_fmt", "rgb24", "-f", "rawvideo", paths[index]!]);
  }
  const [actual, expected] = await Promise.all(paths.map((path) => readFile(path)));
  if (actual!.length !== expected!.length) throw new Error("Picture dimensions differ");
  return actual!.reduce((sum, value, index) => sum + Math.abs(value - expected![index]!), 0) / actual!.length;
}

async function captureSurface(options: {
  caseId: string;
  surface: "viewer" | "studio-source" | "studio-cut";
  width: number;
  height: number;
  selectedIds?: string[];
  thinking?: boolean;
  boardMode?: PuzzlerBoardMode;
  sampleFrame: number;
  lastFrame: number;
  outputPath: string;
}) {
  input = {
    mode: options.surface,
    source,
    width: options.width,
    height: options.height,
    apiOrigin,
    selectedIds: options.selectedIds,
    thinking: options.thinking,
    boardMode: options.boardMode,
  };
  const page = await browser.newPage({ viewport: { width: options.width, height: options.height } });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  try {
    await page.goto(origin);
    await page.locator("[data-puzzler-frame]").waitFor({ timeout: 15_000 });
    await page.waitForFunction(() => {
      const imgs = [...document.querySelectorAll("img")];
      return imgs.every((img) => img.complete && img.naturalWidth > 0);
    }, undefined, { timeout: 15_000 });

    const waitForFrame = async (target: number) => {
      await page.evaluate((frame) => window.puzzlerSeek(frame), target);
      await page.locator(`[data-composition-frame="${target}"]`).waitFor({ timeout: 10_000 });
      await page.waitForFunction(
        (expected) => {
          const imgs = [...document.querySelectorAll("img")];
          const ready = imgs.every((img) => img.complete && img.naturalWidth > 0);
          const state = window.puzzlerState();
          return ready && state.frame === expected;
        },
        target,
        { timeout: 10_000 },
      );
      await page.waitForTimeout(120);
    };

    // Keep the player mounted across forward seek, tail seek, backward seek to 0, and return to sampleFrame;
    // compare pixels before and after the backward seek to detect any history-dependent state drift.
    const beforePath = options.outputPath.replace(/\.png$/, "-before-reverse.png");
    await waitForFrame(options.sampleFrame);
    await auditNoScroll(page);
    if (options.caseId.startsWith("mingle-")) {
      const id = options.caseId === "mingle-full" ? "mingle-breakaway" : options.caseId;
      const moment = source.moments.find(entry => entry.id === id)!;
      const expected = moment.movement?.members ?? moment.speech!.participants;
      const actual = await page.locator(`[data-scene-id="${id}"] [data-room-player]`)
        .evaluateAll(nodes => nodes.map(node => node.getAttribute("data-room-player")));
      if (JSON.stringify(actual.sort()) !== JSON.stringify([...expected].sort())) {
        throw new Error(`[${options.caseId}:${options.surface}] Expected cast ${expected}, found ${actual}`);
      }
    }
    await page.locator("[data-puzzler-picture]").screenshot({ path: beforePath });

    await waitForFrame(options.lastFrame);
    await waitForFrame(0);
    await waitForFrame(options.sampleFrame);
    await auditNoScroll(page);
    await page.locator("[data-puzzler-picture]").screenshot({ path: options.outputPath });

    const state = await page.evaluate(() => window.puzzlerState());
    assertPlayerNeverRemounted(`${options.caseId}:${options.surface}`, state.mount);
    if (state.frame !== options.sampleFrame) {
      throw new Error(`[${options.caseId}:${options.surface}] Displayed frame ${state.frame} != expected ${options.sampleFrame}`);
    }
    const reverseSeekDelta = await difference(beforePath, options.outputPath);
    if (reverseSeekDelta > 0.05) {
      throw new Error(`[${options.caseId}:${options.surface}] Reverse-seek pixel drift ${reverseSeekDelta}`);
    }
    if (errors.length) throw new Error(`[${options.caseId}:${options.surface}] ${errors.join("; ")}`);
    return {
      reverseSeekDelta,
      mountCount: state.mount.mountCount,
      sameInstance: state.mount.sameInstance,
    };
  } finally {
    await page.close();
  }
}

const comparisons: object[] = [];
const clips: { caseId: string; path: string; difference: number }[] = [];

const sourceThinkingOffIds = exportCatalog.moments.filter((m) => m.kind !== "thinking").map((m) => m.id);
const sourceThinkingOnIds = exportCatalog.moments.map((m) => m.id);

const cases: {
  id: string;
  studioSurface: "studio-source" | "studio-cut";
  selectedIds: string[];
  viewerSelectedIds?: string[];
  thinking?: boolean;
  boardMode?: PuzzlerBoardMode;
  expectSpeechEstablished?: { cueIndex: number; value: boolean };
  sampleAtCue?: number;
  geometries: readonly (readonly [number, number])[];
}[] = [
  {
    id: "mingle-full",
    studioSurface: "studio-source",
    selectedIds: sourceThinkingOffIds,
    viewerSelectedIds: sourceThinkingOffIds,
    sampleAtCue: sourceThinkingOffIds.indexOf("mingle-breakaway"),
    geometries: [[1280, 720]],
  },
  {
    id: "mingle-shared",
    studioSurface: "studio-cut",
    selectedIds: ["mingle-shared"],
    viewerSelectedIds: ["mingle-shared"],
    geometries: [[640, 360], [316, 674]],
  },
  {
    id: "mingle-movement",
    studioSurface: "studio-cut",
    selectedIds: ["mingle-movement:narrator"],
    viewerSelectedIds: ["mingle-movement:narrator"],
    geometries: [[1280, 720], [640, 360], [316, 674]],
  },
  {
    id: "mingle-joined",
    studioSurface: "studio-cut",
    selectedIds: ["mingle-joined"],
    viewerSelectedIds: ["mingle-joined"],
    geometries: [[640, 360], [1280, 720], [316, 674]],
  },
  {
    id: "studio-source-full",
    studioSurface: "studio-source",
    selectedIds: sourceThinkingOffIds,
    viewerSelectedIds: sourceThinkingOffIds,
    thinking: false,
    boardMode: "auto",
    expectSpeechEstablished: { cueIndex: sourceThinkingOffIds.indexOf("moment-3"), value: false },
    sampleAtCue: sourceThinkingOffIds.indexOf("moment-3"),
    geometries: [[1280, 720]],
  },
  {
    id: "studio-source-thinking",
    studioSurface: "studio-source",
    selectedIds: sourceThinkingOnIds,
    viewerSelectedIds: sourceThinkingOnIds,
    thinking: true,
    boardMode: "auto",
    expectSpeechEstablished: { cueIndex: sourceThinkingOnIds.indexOf("moment-3"), value: true },
    sampleAtCue: sourceThinkingOnIds.indexOf("moment-3:thinking"),
    geometries: [[1280, 720]],
  },
  {
    id: "svg-play",
    studioSurface: "studio-cut",
    selectedIds: ["svg-play:narrator"],
    viewerSelectedIds: ["svg-play:narrator"],
    thinking: false,
    boardMode: "auto",
    geometries: [[1280, 720], [640, 360], [316, 674]],
  },
  {
    id: "conversation-response-only-omitted-thought",
    studioSurface: "studio-cut",
    selectedIds: ["moment-3"],
    viewerSelectedIds: ["moment-3"],
    thinking: false,
    boardMode: "auto",
    expectSpeechEstablished: { cueIndex: 0, value: false },
    geometries: [[1280, 720], [316, 674], [720, 1280]],
  },
  {
    id: "conversation-adjacent-thought-response",
    studioSurface: "studio-cut",
    selectedIds: ["moment-3:thinking", "moment-3"],
    viewerSelectedIds: ["moment-3:thinking", "moment-3"],
    thinking: false,
    boardMode: "auto",
    expectSpeechEstablished: { cueIndex: 1, value: true },
    sampleAtCue: 1,
    geometries: [[1280, 720]],
  },
  {
    id: "conversation-thought-only",
    studioSurface: "studio-cut",
    selectedIds: ["moment-3:thinking"],
    viewerSelectedIds: ["moment-3:thinking"],
    thinking: true,
    boardMode: "auto",
    geometries: [[1280, 720], [316, 674]],
  },
  {
    id: "play-thought-only",
    studioSurface: "studio-cut",
    selectedIds: ["wall-move:thinking"],
    viewerSelectedIds: ["wall-move:thinking"],
    thinking: true,
    boardMode: "auto",
    geometries: [[1280, 720], [640, 360]],
  },
  {
    id: "results-standings",
    studioSurface: "studio-cut",
    selectedIds: ["moment-6:narrator"],
    viewerSelectedIds: ["moment-6:narrator"],
    thinking: false,
    boardMode: "auto",
    geometries: [[1280, 720], [316, 674]],
  },
];

try {
  for (const testCase of cases) {
    // Assert exact Studio compilePresentation vs direct export timeline & speechEstablished parity
    const studioCompiled = compilePresentation({
      source: studioExportPresentation,
      selectedIds: testCase.selectedIds,
      profile: parityProfile,
      fps: 30,
      assets: frozenAssets,
      music: false,
    });

    for (const [width, height] of testCase.geometries) {
      const compiled = buildPuzzlerReplayManifest(exportSource, {
        selectedIds: testCase.selectedIds,
        thinking: false,
        boardMode: testCase.boardMode,
        profile: parityProfile,
        width,
        height,
        fps: 30,
        music: false,
        assets: frozenAssets,
      });
      validateManifest(compiled.manifest);

      if (JSON.stringify(studioCompiled.timeline) !== JSON.stringify(compiled.manifest.timeline)) {
        throw new Error(
          `[${testCase.id}] Studio timeline diverged from direct export:\nStudio=${JSON.stringify(studioCompiled.timeline)}\nExport=${JSON.stringify(compiled.manifest.timeline)}`,
        );
      }
      if (studioCompiled.audio.durationMs !== compiled.manifest.audio.durationMs) {
        throw new Error(
          `[${testCase.id}] Studio duration (${studioCompiled.audio.durationMs}ms) != Export (${compiled.manifest.audio.durationMs}ms)`,
        );
      }
      if (testCase.expectSpeechEstablished) {
        const { cueIndex, value } = testCase.expectSpeechEstablished;
        const actualStudio = Boolean(studioCompiled.cues[cueIndex]?.timing.speechEstablished);
        const actualExport = Boolean(compiled.manifest.cues[cueIndex]?.timing.speechEstablished);
        const firstSeg = studioCompiled.timeline[cueIndex]?.segments[0]?.kind;
        if (actualStudio !== value || actualExport !== value || firstSeg !== (value ? "entrance" : "establish")) {
          throw new Error(
            `[${testCase.id}] speechEstablished mismatch at cue ${cueIndex}: studio=${actualStudio} export=${actualExport} firstSeg=${firstSeg}`,
          );
        }
      }

      const composition = await selectComposition({
        serveUrl,
        id: "HouseReplay",
        inputProps: { manifest: compiled.manifest },
        puppeteerInstance: remotion,
      });

      const targetCueIdx = testCase.sampleAtCue ?? 0;
      const targetTime = compiled.manifest.timeline[targetCueIdx]!;
      const cueDurationFrames = Math.max(1, targetTime.endFrame - targetTime.startFrame);
      const sampleFrame = Math.min(
        Math.max(0, composition.durationInFrames - 1),
        targetTime.startFrame +
          (targetTime.thought
            ? Math.min(cueDurationFrames - 1, Math.max(35, Math.floor(cueDurationFrames * 0.45)))
            : Math.min(20, cueDurationFrames - 1)),
      );
      const lastFrame = Math.max(0, (compiled.manifest.timeline.at(-1)?.endFrame ?? composition.durationInFrames) - 1);
      const stem = join(output, `${testCase.id}-${width}x${height}`);

      // Render Export frame via Remotion
      await renderStill({
        serveUrl,
        composition,
        inputProps: { manifest: compiled.manifest },
        frame: sampleFrame,
        output: `${stem}-export.png`,
        puppeteerInstance: remotion,
      });

      // Render Studio (Source or Selected Cut) via actual ProductionPreview + compilePresentation (single mount across reverse seek)
      const studioProof = await captureSurface({
        caseId: testCase.id,
        surface: testCase.studioSurface,
        width,
        height,
        selectedIds: testCase.selectedIds,
        thinking: testCase.thinking,
        boardMode: testCase.boardMode,
        sampleFrame,
        lastFrame,
        outputPath: `${stem}-${testCase.studioSurface}.png`,
      });
      const studioDelta = await difference(`${stem}-${testCase.studioSurface}.png`, `${stem}-export.png`);
      if (studioDelta > 4.0) {
        throw new Error(`[${testCase.id} ${width}x${height}] ${testCase.studioSurface} vs export pixel delta ${studioDelta}`);
      }

      // Render Viewer via PuzzlerPlayer (single mount across reverse seek)
      const viewerProof = await captureSurface({
        caseId: testCase.id,
        surface: "viewer",
        width,
        height,
        selectedIds: testCase.viewerSelectedIds,
        thinking: false,
        boardMode: testCase.boardMode,
        sampleFrame,
        lastFrame,
        outputPath: `${stem}-viewer.png`,
      });
      const viewerDelta = await difference(`${stem}-viewer.png`, `${stem}-export.png`);
      if (viewerDelta > 4.0) {
        throw new Error(`[${testCase.id} ${width}x${height}] viewer vs export pixel delta ${viewerDelta}`);
      }

      comparisons.push({
        caseId: testCase.id,
        studioSurface: testCase.studioSurface,
        width,
        height,
        frame: sampleFrame,
        durationInFrames: composition.durationInFrames,
        studioDurationMs: studioCompiled.audio.durationMs,
        exportDurationMs: compiled.manifest.audio.durationMs,
        studioDelta,
        studioReverseSeekDelta: studioProof.reverseSeekDelta,
        studioMountCount: studioProof.mountCount,
        studioSameInstance: studioProof.sameInstance,
        viewerDelta,
        viewerReverseSeekDelta: viewerProof.reverseSeekDelta,
        viewerMountCount: viewerProof.mountCount,
        viewerSameInstance: viewerProof.sameInstance,
      });

      if (width === 640 && ["svg-play", "mingle-joined", "mingle-movement"].includes(testCase.id)) {
        const mp4 = `${stem}.mp4`;
        const decoded = `${stem}-decoded.png`;
        await renderMedia({
          composition,
          serveUrl,
          inputProps: { manifest: compiled.manifest },
          outputLocation: mp4,
          codec: "h264",
          crf: 15,
          imageFormat: "png",
          concurrency: 1,
          puppeteerInstance: remotion,
          frameRange: [0, Math.min(29, composition.durationInFrames - 1)],
        });
        await runProcess("ffmpeg", ["-y", "-v", "error", "-i", mp4, "-vf", `select=eq(n\\,${sampleFrame})`, "-frames:v", "1", decoded]);
        const clipDelta = await difference(`${stem}-export.png`, decoded);
        if (clipDelta > 3.5) throw new Error(`Encoded clip frame differs by ${clipDelta}`);
        clips.push({ caseId: testCase.id, path: mp4, difference: clipDelta });
      }
    }
  }
  await writeFile(join(output, "proof.json"), JSON.stringify({ comparisons, clips }, null, 2));
  console.log(JSON.stringify({ output, comparisons: comparisons.length, clips }));
} finally {
  await Promise.all([browser.close(), remotion.close({ silent: true })]);
  web.stop(true);
  api.stop(true);
}
