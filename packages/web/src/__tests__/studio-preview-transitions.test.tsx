import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Player, type PlayerRef } from "@remotion/player";
import { Window } from "happy-dom";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { createRef } from "react";
import { INFLUENCE_ROOMS } from "../app/games/[slug]/components/influence-rooms";
import { SoloPresentation } from "../app/games/[slug]/components/solo-presentation";
import { VisualPresentationFrame, type VisualPresentationBeat } from "../app/games/[slug]/components/visual-presentation";
import { SampledStageProvider } from "../components/watch/sampled-stage";
import { BUILTIN_HOUSE_IMAGE_DIMENSIONS } from "../lib/builtin-house-images";
import {
  buildPreviewAudioMetadata,
  builtinHouseImageAssets,
  collectPreviewCastImageUrls,
  preparePreviewCastMedia,
  preparePreviewMediaWindow,
  type PreviewMediaCache,
} from "../lib/production-studio";
import type { CachedAsset } from "../lib/replay-export/assets";
import type { ExportCue } from "../lib/replay-export/cues";
import type { ReplayManifest } from "../lib/replay-export/manifest";
import { compilePresentation, type PresentationMoment } from "../lib/replay-export/presentation";
import { parseTimingProfile } from "../lib/replay-export/timing";
import { ReplayFrame } from "../remotion/house-replay/frame";
import { PreviewAssetProvider, PreviewAssetStore } from "../remotion/house-replay/preview-asset-context";

/** Pure-JS binary header reader for PNG, JPEG, and WebP dimensions on disk. */
function readImageDimensions(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath);
  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // WebP: RIFF .... WEBP followed by VP8X / VP8L / VP8 chunk
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      return {
        width: 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16)),
        height: 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16)),
      };
    }
    if (chunk === "VP8L") {
      const bits = buf.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >> 14) & 0x3fff) + 1,
      };
    }
    if (chunk === "VP8 ") {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff,
      };
    }
  }
  // JPEG: walk markers until SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      const marker = buf[offset++]!;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = buf.readUInt16BE(offset);
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        return {
          height: buf.readUInt16BE(offset + 3),
          width: buf.readUInt16BE(offset + 5),
        };
      }
      offset += length;
    }
  }
  throw new Error(`Could not decode image dimensions from ${filePath}`);
}

function listVisualImages(dir: string, publicRoot: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...listVisualImages(full, publicRoot));
    } else if ([".jpg", ".jpeg", ".png", ".webp"].includes(extname(full).toLowerCase())) {
      results.push(`/${relative(publicRoot, full).replaceAll("\\", "/")}`);
    }
  }
  return results.sort();
}

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "Element",
  "HTMLElement",
  "HTMLImageElement",
  "Node",
  "Event",
  "CustomEvent",
  "ResizeObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "getComputedStyle",
] as const;

const savedGlobals = new Map<string, PropertyDescriptor | undefined>(
  DOM_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);

let dom: Window;
let savedClientWidth: PropertyDescriptor | undefined;
let savedClientHeight: PropertyDescriptor | undefined;

function installDom() {
  dom = new Window({ url: "http://localhost" });
  const mockFonts = { status: "loaded", ready: Promise.resolve() };
  Object.defineProperty(dom.document, "fonts", { configurable: true, value: mockFonts });
  for (const key of DOM_GLOBALS) {
    if (key === "ResizeObserver") {
      class StubResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      Object.defineProperty(globalThis, key, { configurable: true, value: StubResizeObserver });
      continue;
    }
    if (key === "requestAnimationFrame") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
      });
      continue;
    }
    if (key === "cancelAnimationFrame") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: (id: number) => clearTimeout(id),
      });
      continue;
    }
    if (key === "getComputedStyle") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: dom.getComputedStyle.bind(dom),
      });
      continue;
    }
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key as keyof Window],
    });
  }
  savedClientWidth = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, "clientWidth");
  savedClientHeight = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, "clientHeight");
  Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1280 });
  Object.defineProperty(dom.HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 720 });
}

async function teardownDom() {
  await act(async () => cleanup());
  if (savedClientWidth) Object.defineProperty(dom.HTMLElement.prototype, "clientWidth", savedClientWidth);
  else Reflect.deleteProperty(dom.HTMLElement.prototype, "clientWidth");
  if (savedClientHeight) Object.defineProperty(dom.HTMLElement.prototype, "clientHeight", savedClientHeight);
  else Reflect.deleteProperty(dom.HTMLElement.prototype, "clientHeight");
  dom.close();
  for (const key of DOM_GLOBALS) {
    const desc = savedGlobals.get(key);
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
}

function makePrivateSceneMoments(count: number): PresentationMoment[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `scene-moment-${index}`;
    const sceneUrl = `/api/admin/production/games/test-game/visual/scenes/scene-${index}/v1/image`;
    const cue: ExportCue = {
      momentId: id,
      label: `Round 1 · Mingle · Cue ${index}`,
      source: { kind: "influence", eventSequence: index + 1, transcriptId: index + 1 },
      speech: {
        messageId: `msg-${index}`,
        speakerId: "p1",
        speaker: "Arden",
        text: `Statement ${index} in room.`,
      },
      music: null,
      timing: {
        key: id,
        kind: "scene",
        baseDurationMs: 2000,
        speech: { showAtMs: 200, readAtMs: 500, hideAtMs: 1600, hiddenAtMs: 1900 },
        thinking: null,
      },
      picture: {
        kind: "influence",
        cue: {
          source: "classic",
          kind: "classic_transcript",
          key: id,
          canonicalSequence: index + 1,
          round: 1,
          phase: "FORMAT_MINGLE",
          stage: "done",
          baseDurationMs: 2000,
          sceneIndex: index,
          messageIndex: index,
          speechPresentation: "scene",
        },
        beat: {
          kind: "scene",
          sceneId: `scene-${index}`,
          roomId: "mingle-1",
          speech: {
            id: `msg-${index}`,
            playerId: "p1",
            speaker: "Arden",
            text: `Statement ${index} in room.`,
          },
        },
        rooms: [
          {
            id: `scene-${index}`,
            roomId: "mingle-1",
            version: 1,
            imageUrl: sceneUrl,
            annotatedImageUrl: "",
            participantIds: ["p1", "p2"],
            anchors: [
              { playerId: "p1", label: 1, confidence: "clear", head: { x: 0.35, y: 0.2, width: 0.12, height: 0.18 } },
            ],
          },
        ],
        roster: [
          { id: "p1", name: "Arden", persona: "", fullBodyReferenceUrl: "/cast/arden-full.png", avatarUrl: "/cast/arden.png" },
          { id: "p2", name: "Marlow", persona: "", fullBodyReferenceUrl: "/cast/marlow-full.png", avatarUrl: "/cast/marlow.png" },
        ],
        ledger: null,
      },
    };
    return { id, segments: [cue] };
  });
}

describe("Studio preview transition black-frame prevention", () => {
  beforeEach(() => installDom());
  afterEach(async () => teardownDom());

  test("BUILTIN_HOUSE_IMAGE_DIMENSIONS matches every static visual asset on disk with exact pixel dimensions", () => {
    const publicRoot = resolve(import.meta.dir, "../../public");
    const visualRoot = join(publicRoot, "visual");
    const diskImages = listVisualImages(visualRoot, publicRoot);
    const catalogKeys = Object.keys(BUILTIN_HOUSE_IMAGE_DIMENSIONS).sort();

    expect(catalogKeys).toEqual(diskImages);
    for (const urlPath of diskImages) {
      const actual = readImageDimensions(join(publicRoot, urlPath.slice(1)));
      expect(BUILTIN_HOUSE_IMAGE_DIMENSIONS[urlPath]).toEqual(actual);
    }

    const builtinAssets = builtinHouseImageAssets();
    expect(builtinAssets[INFLUENCE_ROOMS.lobby]).toEqual({
      path: INFLUENCE_ROOMS.lobby,
      sha256: "builtin-preview",
      mediaType: "image",
      width: 1672,
      height: 941,
    });
    expect(builtinAssets[INFLUENCE_ROOMS.diary]).toEqual({
      path: INFLUENCE_ROOMS.diary,
      sha256: "builtin-preview",
      mediaType: "image",
      width: 1344,
      height: 756,
    });

    const previewMeta = buildPreviewAudioMetadata(makePrivateSceneMoments(2), null);
    expect(previewMeta.assets[INFLUENCE_ROOMS.lobby]?.width).toBe(1672);
    expect(previewMeta.assets[INFLUENCE_ROOMS.diary]?.height).toBe(756);
    expect(previewMeta.assets["/visual/werewolf/votes-v1/town-square.jpg"]?.width).toBe(1672);
    expect(previewMeta.assets["/visual/solo-studio-backdrop.webp"]).toMatchObject({ width: 768, height: 1152 });
  });

  test("SoloPresentation reads sampled.images synchronously on render #1 with exact aspect ratio and zero loading flash", async () => {
    const readiness: boolean[] = [];
    const announced: Array<string | null> = [];
    const beat: Extract<VisualPresentationBeat, { kind: "portrait" }> = {
      kind: "portrait",
      purpose: "Introduction",
      player: {
        id: "p1",
        name: "Arden",
        persona: "",
        fullBodyReferenceUrl: "/cast/arden-square.png",
      },
      speech: { id: "intro-1", playerId: "p1", speaker: "Arden", text: "Ready to play." },
    };

    // 1000x1000 (1:1 aspect ratio) differs sharply from the default 2:3 fallback when width/height are 0.
    const view = render(
      <SampledStageProvider
        value={{
          images: { "/cast/arden-square.png": { width: 1000, height: 1000 } },
          previousScene: null,
          previousSpeaker: null,
          firstInScene: true,
        }}
      >
        <SoloPresentation
          beat={beat}
          elapsedMs={0}
          backgroundUrl={INFLUENCE_ROOMS.lobby}
          onReadyChange={(ready) => readiness.push(ready)}
          onImageReady={(src) => announced.push(src)}
        />
      </SampledStageProvider>,
    );

    expect(readiness).toEqual([true]);
    expect(announced).toEqual(["/cast/arden-square.png"]);
    const img = view.container.querySelector<HTMLImageElement>("[data-solo-portrait]")!;
    const width = parseFloat(img.style.width);
    const height = parseFloat(img.style.height);
    expect(width).toBeGreaterThan(100);
    expect(height).toBeGreaterThan(100);
    expect(Math.abs(width / height - 1)).toBeLessThan(0.01);
    await act(async () => {
      await Promise.resolve();
    });
  });

  test("StageCrossDissolve from ComposedRoom to SoloPresentation mounts with zero data-scene-loading on frame 0", async () => {
    const lobbyBeat: VisualPresentationBeat = {
      kind: "portrait-room",
      roomNumber: null,
      roomLabel: "Lobby",
      participants: [
        { id: "p1", name: "Arden", persona: "", fullBodyReferenceUrl: "/cast/arden-full.png" },
        { id: "p2", name: "Marlow", persona: "", fullBodyReferenceUrl: "/cast/marlow-full.png" },
      ],
      speech: { id: "lobby-1", playerId: "p1", speaker: "Arden", text: "Let us talk." },
    };
    const voteBeat: VisualPresentationBeat = {
      kind: "portrait",
      purpose: "Ballot",
      ballotPurpose: "empower",
      player: { id: "p2", name: "Marlow", persona: "", fullBodyReferenceUrl: "/cast/marlow-full.png" },
      speech: { id: "vote-1", playerId: "p2", speaker: "Marlow", text: "I empower Arden." },
    };

    const view = render(
      <SampledStageProvider
        value={{
          images: {
            ...BUILTIN_HOUSE_IMAGE_DIMENSIONS,
            "/cast/arden-full.png": { width: 800, height: 1200 },
            "/cast/marlow-full.png": { width: 800, height: 1200 },
          },
          previousScene: null,
          previousSpeaker: "p1",
          firstInScene: true,
        }}
      >
        <VisualPresentationFrame
          beat={voteBeat}
          previousBeat={lobbyBeat}
          rooms={[]}
          previousRooms={[]}
          elapsedMs={0}
          fullscreen
          controlsInset={0}
        />
      </SampledStageProvider>,
    );

    expect(view.container.querySelector("[data-stage-dissolve]")).not.toBeNull();
    expect(view.container.querySelector("[data-scene-loading]")).toBeNull();
    // Outgoing ComposedRoom renders full room + cast immediately on render #1 without hidden preload markers.
    const outgoing = view.container.querySelector("[data-stage-dissolve-outgoing]")!;
    expect(outgoing.querySelector("[data-room-backdrop]")?.getAttribute("data-room-backdrop")).toBe(INFLUENCE_ROOMS.lobby);
    expect(outgoing.querySelectorAll("[data-room-player]")).toHaveLength(2);
    expect(outgoing.querySelectorAll("[data-composed-preload]")).toHaveLength(0);
    // Incoming SoloPresentation already has non-zero geometry on frame 0.
    const incomingPortrait = view.container.querySelector<HTMLImageElement>("[data-stage-dissolve-incoming] [data-solo-portrait]")!;
    expect(parseFloat(incomingPortrait.style.width)).toBeGreaterThan(100);
    await act(async () => {
      await Promise.resolve();
    });
  });

  test("PreviewAssetStore streams resolved cues 5..12 into ReplayFrame without mutating manifest/inputProps or flashing black", async () => {
    const moments = makePrivateSceneMoments(16);
    const compiled = compilePresentation({
      source: moments,
      selectedIds: moments.map((m) => m.id),
      profile: parseTimingProfile({ ending: { holdMs: 0 } }),
      fps: 30,
      assets: builtinHouseImageAssets(),
      music: false,
      volume: 0,
    });
    const manifest: ReplayManifest = {
      schema: "house.replay-export",
      version: 2,
      game: { id: "test-game", slug: "test-game", kind: "influence" },
      width: 1280,
      height: 720,
      fps: 30,
      reducedMotion: false,
      thinking: false,
      profile: parseTimingProfile({ ending: { holdMs: 0 } }),
      cues: compiled.cues,
      timeline: compiled.timeline,
      audio: compiled.audio,
      assets: builtinHouseImageAssets(),
      staticFiles: {},
      boundary: {},
      range: { fromFrame: 0, untilFrame: Math.max(1, Math.ceil((compiled.audio.durationMs * 30) / 1000)) },
      revision: "rev-stable",
      dirty: false,
    };

    const sceneUrl = (idx: number) => `/api/admin/production/games/test-game/visual/scenes/scene-${idx}/v1/image`;
    const blobFor = (idx: number) => `blob:http://localhost/scene-${idx}`;
    const store = new PreviewAssetStore({
      ...builtinHouseImageAssets(),
      [sceneUrl(0)]: { path: blobFor(0), sha256: "browser-preview", mediaType: "image", width: 1600, height: 900 },
    });

    // Freeze inputProps so any mutation would throw and prove manifest/inputProps identity never churns.
    const stableInputProps = Object.freeze({ manifest, preview: true });
    const playerRef = createRef<PlayerRef>();
    const view = render(
      <PreviewAssetProvider store={store}>
        <Player
          ref={playerRef}
          component={ReplayFrame}
          inputProps={stableInputProps}
          durationInFrames={manifest.range.untilFrame}
          compositionWidth={1280}
          compositionHeight={720}
          fps={30}
          controls={false}
          numberOfSharedAudioTags={0}
        />
      </PreviewAssetProvider>,
    );

    // Cue 0 renders immediately with its blob URL and zero scene-loading state.
    await waitFor(() => {
      const layerImg = view.container.querySelector<HTMLImageElement>("[data-scene-layer] img");
      expect(layerImg?.getAttribute("src")).toBe(blobFor(0));
    });
    expect(view.container.querySelector("[data-scene-loading]")).toBeNull();

    // Simulate sliding-window prefetch resolving cues 5..12 while still at cue 0 (never deferred!).
    const batch5to12: Record<string, CachedAsset> = {};
    for (let i = 5; i <= 12; i++) {
      batch5to12[sceneUrl(i)] = {
        path: blobFor(i),
        sha256: "browser-preview",
        mediaType: "image",
        width: 1600,
        height: 900,
      };
    }
    await act(async () => {
      store.merge(batch5to12);
    });

    // Seek to cue 6 and cue 10 WITHOUT ever changing manifest or inputProps.
    const cue6MidFrame = Math.floor((compiled.timeline[6]!.startFrame + compiled.timeline[6]!.endFrame) / 2);
    await act(async () => {
      playerRef.current!.seekTo(cue6MidFrame);
    });
    await waitFor(() => {
      const layerImg = view.container.querySelector<HTMLImageElement>("[data-scene-layer] img");
      expect(layerImg?.getAttribute("src")).toBe(blobFor(6));
    });
    expect(view.container.querySelector("[data-scene-loading]")).toBeNull();

    const cue10MidFrame = Math.floor((compiled.timeline[10]!.startFrame + compiled.timeline[10]!.endFrame) / 2);
    await act(async () => {
      playerRef.current!.seekTo(cue10MidFrame);
    });
    await waitFor(() => {
      const layerImg = view.container.querySelector<HTMLImageElement>("[data-scene-layer] img");
      expect(layerImg?.getAttribute("src")).toBe(blobFor(10));
    });
    expect(view.container.querySelector("[data-scene-loading]")).toBeNull();

    // Jump directly to uncached private cue 15: stage holds cue 10's resolved picture (no black unmount!)
    // while marking data-scene-loading, then immediately swaps to cue 15 once the store resolves it.
    const cue15MidFrame = Math.floor((compiled.timeline[15]!.startFrame + compiled.timeline[15]!.endFrame) / 2);
    await act(async () => {
      playerRef.current!.seekTo(cue15MidFrame);
    });
    await waitFor(() => {
      expect(view.container.querySelector("[data-influence-stage]")?.hasAttribute("data-scene-loading")).toBe(true);
    });
    // Still displaying cue 10's resolved picture instead of empty black stage!
    expect(view.container.querySelector<HTMLImageElement>("[data-scene-layer] img")?.getAttribute("src")).toBe(blobFor(10));

    await act(async () => {
      store.merge({
        [sceneUrl(15)]: {
          path: blobFor(15),
          sha256: "browser-preview",
          mediaType: "image",
          width: 1600,
          height: 900,
        },
      });
    });
    await waitFor(() => {
      expect(view.container.querySelector("[data-scene-loading]")).toBeNull();
      expect(view.container.querySelector<HTMLImageElement>("[data-scene-layer] img")?.getAttribute("src")).toBe(blobFor(15));
    });
  });

  test("collectPreviewCastImageUrls and preparePreviewCastMedia prioritize cast cutouts across the full game and notify incrementally", async () => {
    const moments = makePrivateSceneMoments(20);
    const cues = moments.map((m) => m.segments[0]!);
    const castUrls = collectPreviewCastImageUrls(cues);
    expect(castUrls).toEqual([
      "/cast/arden-full.png",
      "/cast/arden.png",
      "/cast/marlow-full.png",
      "/cast/marlow.png",
    ]);

    const cache: PreviewMediaCache = { assets: new Map(), urls: new Map() };
    const ready: string[] = [];
    await preparePreviewCastMedia(cues, {
      signal: new AbortController().signal,
      cache,
      concurrency: 4,
      probe: async () => ({ width: 800, height: 1200 }),
      onAssetReady: (url) => ready.push(url),
    });
    expect(ready.sort()).toEqual([...castUrls].sort());
    expect(cache.assets.get("/cast/arden-full.png")).toMatchObject({ width: 800, height: 1200, mediaType: "image" });

    // preparePreviewMediaWindow also streams incremental onAssetReady callbacks as each scene resolves.
    const windowReady: string[] = [];
    const windowCache: PreviewMediaCache = { assets: new Map(), urls: new Map() };
    try {
      await preparePreviewMediaWindow(cues, 8, {
        signal: new AbortController().signal,
        cache: windowCache,
        radius: 2,
        concurrency: 2,
        includeMusic: false,
        privateOnly: true,
        privateMedia: {
          urls: windowCache.urls,
          read: async (url) => new Blob([new TextEncoder().encode(url)], { type: "image/png" }),
        },
        probe: async () => ({ width: 1600, height: 900 }),
        onAssetReady: (url) => windowReady.push(url),
      });
      expect(windowReady).toHaveLength(5);
      expect(windowReady[0]).toContain("scene-8");
    } finally {
      windowCache.urls.forEach((url) => URL.revokeObjectURL(url));
    }
  });
});
