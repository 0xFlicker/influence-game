import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Window } from "happy-dom";
import type { SceneMoment } from "@influence/engine/competitions/scene";
import type { PuzzlerCastMember, PuzzlerSource } from "../lib/puzzler-api";
import { SceneThinkingProvider } from "../components/watch/watch-thinking";
import { SampledStageProvider } from "../components/watch/sampled-stage";
import {
  PuzzlerLiveUiProvider,
  PuzzlerStage,
  hasPuzzlerBoardContent,
  isPuzzlerNarrowViewport,
  layoutPuzzlerRoomCast,
  paginatePuzzlerRules,
  resolvePuzzlerBoardVisible,
  shouldCrossDissolvePuzzler,
  type PuzzlerPicture,
} from "../components/games/puzzler/puzzler-stage";
import { PuzzlerBoardPanel, splitTextPages } from "../components/games/puzzler/puzzler-board-panel";
import { buildPuzzlerReplayManifest, type PuzzlerAudioManifest } from "../components/games/puzzler/puzzler-cues";
import {
  nextPuzzlerAdvanceFrame,
  planPuzzlerManualAdvance,
  prevPuzzlerBackFrame,
  resolvePuzzlerLiveMusicSection,
  useAuthenticatedPuzzlerAudio,
} from "../components/games/puzzler/puzzler-player";
import { sampleTiming } from "../lib/replay-export/timing";

const seats: PuzzlerCastMember[] = [
  { id: "p1", name: "Aster", avatarUrl: "/avatars/p1.png", fullBodyReferenceUrl: "/bodies/p1.png" },
  { id: "p2", name: "Briar", avatarUrl: "/avatars/p2.png", fullBodyReferenceUrl: "/bodies/p2.png" },
  { id: "p3", name: "Cinder", avatarUrl: "/avatars/p3.png", fullBodyReferenceUrl: "/bodies/p3.png" },
  { id: "p4", name: "Dara", avatarUrl: "/avatars/p4.png", fullBodyReferenceUrl: "/bodies/p4.png" },
  { id: "p5", name: "Ember", avatarUrl: "/avatars/p5.png", fullBodyReferenceUrl: null },
];

const playMoment: SceneMoment = {
  id: "play-1",
  ordinal: 2,
  scene: {
    kind: "play",
    title: "River Crossing",
    action: "Advance",
    actorId: "p1",
    text: "Aster crossed the northern bridge.",
    backgroundAssetId: "arena",
    main: {
      kind: "svg",
      viewBox: { width: 320, height: 180 },
      title: "Bridge Map",
      elements: [
        { kind: "rect", x: 10, y: 10, width: 300, height: 160, fill: "#181a28", stroke: "#efdaa7" },
        { kind: "circle", cx: 120, cy: 90, r: 18, seatColorOf: "p1" },
      ],
    },
    context: {
      kind: "zones",
      zones: [{ label: "Bridge", value: "2/4", emphasis: true, entries: [{ label: "Lead", playerId: "p1", value: "+1" }] }],
    },
    inventory: {
      kind: "inventory",
      owners: [{ playerId: "p1", items: [{ label: "Coins", count: 4 }] }],
    },
  },
  thinking: {
    actorId: "p1",
    text: "Crossing now forces Briar to spend a toll coin.",
  },
};

const conversationMoment: SceneMoment = {
  id: "conv-1",
  ordinal: 3,
  scene: {
    kind: "conversation",
    title: "Parlor",
    backgroundAssetId: "lounge",
    context: { kind: "table", columns: ["Seat", "Gold"], rows: [["Aster", 4], ["Briar", 3]] },
    inventory: {
      kind: "inventory",
      owners: [
        { playerId: "p1", items: [{ label: "Coins", count: 4 }] },
        { playerId: "p2", items: [{ label: "Coins", count: 3 }] },
      ],
    },
  },
  speech: {
    speakerId: "p1",
    previousSpeakerId: "p2",
    channelKind: "lobby",
    participants: ["p1", "p2", "p3", "p4", "p5"],
    text: "Let us trade before the toll rises.",
    addressedPlayerId: "p2",
    replyToPlayerId: null,
  },
  thinking: {
    actorId: "p1",
    text: "I will offer two coins only if Briar opens the south gate.",
  },
};

const resultsMoment: SceneMoment = {
  id: "results-1",
  ordinal: 4,
  scene: {
    kind: "results",
    title: "River Crossing",
    details: { kind: "text", text: "Aster finished two turns ahead." },
  },
  result: {
    orderedPlayerIds: ["p1", "p2", "p3", "p4", "p5"],
    outcome: { kind: "selection", playerIds: ["p1", "p2"] },
  },
};

function assertNoScrollableContainers(root: HTMLElement) {
  const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
  for (const el of nodes) {
    const className = typeof el.className === "string" ? el.className : "";
    expect(className).not.toMatch(/\boverflow(?:-[xy])?-(?:auto|scroll)\b/);
    const style = el.getAttribute("style") ?? "";
    expect(style).not.toMatch(/overflow(?:-[xy])?\s*:\s*(?:auto|scroll)/i);
  }
}

const globals = [
  "window",
  "document",
  "navigator",
  "Element",
  "HTMLElement",
  "SVGElement",
  "Node",
  "Event",
  "ResizeObserver",
  "getComputedStyle",
] as const;
let saved = new Map<(typeof globals)[number], PropertyDescriptor | undefined>();
let dom: Window | null = null;

beforeEach(() => {
  saved = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  dom = new Window({ url: "http://localhost:3000" });
  const bindings: Partial<Record<(typeof globals)[number], unknown>> = {
    getComputedStyle: dom.getComputedStyle.bind(dom),
  };
  for (const key of globals) {
    if (key in bindings || key in dom) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: key in bindings ? bindings[key] : dom[key],
      });
    }
  }
  Object.defineProperty(dom.document, "fonts", {
    configurable: true,
    value: { status: "loaded", ready: Promise.resolve() },
  });
  if (typeof globalThis.ResizeObserver === "undefined") {
    Object.defineProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    });
  }
});

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  dom?.close();
  dom = null;
  for (const key of globals) {
    const descriptor = saved.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("PuzzlerStage composed full-body rooms, ThinkingFocus, and responsive collapsible board", () => {
  test("layouts 5+ seats onto two staggered perspective floor rows", () => {
    const placed = layoutPuzzlerRoomCast(seats);
    expect(placed).toHaveLength(5);
    expect(placed.filter((p) => p.isBack)).toHaveLength(3);
    expect(placed.filter((p) => !p.isBack)).toHaveLength(2);
    expect(placed[0]!.floorY).toBeLessThan(placed[3]!.floorY);
    expect(placed[0]!.height).toBeLessThan(placed[3]!.height);
  });

  test("renders composed full-body room, portrait fallback, head-anchored HouseSpeechFrame, and docked board on 16:9 wide", () => {
    const picture: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "g1",
      moment: conversationMoment,
      seats,
      backgroundUrl: "/visual/influence/rooms-v1/lobby.jpg",
      boardMode: "auto",
    };

    const view = render(
      <SampledStageProvider
        value={{
          images: {},
          previousScene: null,
          previousSpeaker: "p2",
          firstInScene: false,
        }}
      >
        <PuzzlerStage picture={picture} elapsedMs={600} durationMs={4000} viewport={{ width: 1280, height: 720 }} />
      </SampledStageProvider>,
    );

    const frame = view.container.querySelector<HTMLElement>("[data-puzzler-frame]")!;
    expect(frame).not.toBeNull();
    assertNoScrollableContainers(frame);

    // Composed room + RoomBackdrop + full-body cutouts + graceful portrait fallback for p5.
    expect(frame.querySelector("[data-composed-room]")).not.toBeNull();
    expect(frame.querySelector("[data-room-backdrop]")).not.toBeNull();
    expect(frame.querySelector('[data-room-player="p1"] img')?.getAttribute("src")).toBe("/bodies/p1.png");
    expect(frame.querySelector('[data-room-player="p5"] [data-portrait-fallback]')).not.toBeNull();

    // Head-anchored HouseSpeechFrame + docked board panel on 16:9 wide.
    expect(frame.querySelector("[data-speech-bubble]")).not.toBeNull();
    expect(frame.querySelector("[data-speech-tail]")).not.toBeNull();
    expect(frame.querySelector("[data-puzzler-board-dock]")).not.toBeNull();
  });

  test("auto-collapses board on narrow/portrait conversation beats, auto-expands on play beats, and honors boardMode & mobile Board tab override", () => {
    expect(isPuzzlerNarrowViewport(360, 640)).toBe(true);
    expect(isPuzzlerNarrowViewport(1280, 720)).toBe(false);
    expect(hasPuzzlerBoardContent(conversationMoment)).toBe(true);
    expect(hasPuzzlerBoardContent(playMoment)).toBe(true);

    expect(resolvePuzzlerBoardVisible({ kind: "conversation", hasBoard: true, isNarrow: true, boardMode: "auto" })).toBe(false);
    expect(resolvePuzzlerBoardVisible({ kind: "play", hasBoard: true, isNarrow: true, boardMode: "auto" })).toBe(true);
    expect(resolvePuzzlerBoardVisible({ kind: "conversation", hasBoard: true, isNarrow: true, boardMode: "show" })).toBe(true);
    expect(resolvePuzzlerBoardVisible({ kind: "play", hasBoard: true, isNarrow: true, boardMode: "hide" })).toBe(false);
    expect(resolvePuzzlerBoardVisible({ kind: "conversation", hasBoard: true, isNarrow: true, boardMode: "auto", mobileBoardOverride: true })).toBe(true);

    const convPicture: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "g1",
      moment: conversationMoment,
      seats,
      backgroundUrl: "/visual/influence/rooms-v1/lobby.jpg",
      boardMode: "auto",
    };

    // Portrait conversation auto-hides board by default for full-body readability.
    const collapsed = render(
      <PuzzlerStage picture={convPicture} elapsedMs={600} durationMs={4000} viewport={{ width: 360, height: 640 }} />,
    );
    expect(collapsed.container.querySelector("[data-puzzler-board-dock]")).toBeNull();
    assertNoScrollableContainers(collapsed.container.querySelector<HTMLElement>("[data-puzzler-frame]")!);

    // Mobile Board tab override expands board cleanly with zero scrolling.
    collapsed.rerender(
      <PuzzlerLiveUiProvider mobileBoardOverride={true}>
        <PuzzlerStage picture={convPicture} elapsedMs={600} durationMs={4000} viewport={{ width: 360, height: 640 }} />
      </PuzzlerLiveUiProvider>,
    );
    expect(collapsed.container.querySelector("[data-puzzler-board-dock]")).not.toBeNull();
    assertNoScrollableContainers(collapsed.container.querySelector<HTMLElement>("[data-puzzler-frame]")!);

    // Portrait play auto-expands board (showing SVG + zones + inventory).
    const playPicture: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "g1",
      moment: playMoment,
      seats,
      backgroundUrl: "/visual/influence/rooms-v1/lobby.jpg",
      boardMode: "auto",
    };
    const playView = render(
      <PuzzlerStage picture={playPicture} elapsedMs={600} durationMs={4000} viewport={{ width: 360, height: 640 }} />,
    );
    expect(playView.container.querySelector("[data-puzzler-board-stage]")).not.toBeNull();
    expect(playView.container.querySelector("[data-scene-svg]")).not.toBeNull();
    assertNoScrollableContainers(playView.container.querySelector<HTMLElement>("[data-puzzler-frame]")!);
  });

  test("reuses House ThinkingFocus layered scale + zoom (pinned top edge) for both conversation and play thoughts", () => {
    for (const moment of [conversationMoment, playMoment]) {
      const picture: PuzzlerPicture = {
        kind: "puzzler",
        gameId: "g1",
        moment,
        seats,
        backgroundUrl: "/visual/influence/rooms-v1/lobby.jpg",
        boardMode: "auto",
      };
      const view = render(
        <SceneThinkingProvider
          thought={{
            text: moment.thinking!.text,
            speaker: "Aster",
            elapsedMs: 500,
            durationMs: 2800,
            opacity: 1,
            focus: 1,
          }}
        >
          <PuzzlerStage picture={picture} elapsedMs={200} durationMs={4000} viewport={{ width: 1280, height: 720 }} />
        </SceneThinkingProvider>,
      );

      const camera = view.container.querySelector<HTMLElement>("[data-thinking-camera]");
      const foreground = view.container.querySelector<HTMLElement>("[data-thinking-foreground]");
      const vignette = view.container.querySelector<HTMLElement>("[data-thinking-vignette]");
      const thoughtBubble = view.container.querySelector<HTMLElement>("[data-in-scene-thinking]");
      expect(camera).not.toBeNull();
      expect(foreground).not.toBeNull();
      expect(vignette).not.toBeNull();
      expect(thoughtBubble).not.toBeNull();
      expect(thoughtBubble?.textContent).toContain("Aster thinks");
      // Background camera transform stays edge-pinned (zero top letterboxing: translateY <= 0).
      const match = /translate\(([-0-9.]+)px,\s*([-0-9.]+)px\)/.exec(camera!.style.transform);
      expect(match).not.toBeNull();
      expect(Number(match![2])).toBeLessThanOrEqual(0);
      // Speech bubble is suppressed during thinking close-up.
      expect(view.container.querySelector("[data-speech-bubble]")).toBeNull();
      assertNoScrollableContainers(view.container.querySelector<HTMLElement>("[data-puzzler-frame]")!);
      view.unmount();
    }
  });

  test("cross-dissolves across room/phase changes and suppresses outgoing speech while staying continuous in-place for same-room turns", () => {
    const playPic: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "g1",
      moment: playMoment,
      seats,
      backgroundUrl: "/rooms/arena.jpg",
      boardMode: "auto",
    };
    const convPic1: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "g1",
      moment: conversationMoment,
      seats,
      backgroundUrl: "/rooms/lounge.jpg",
      boardMode: "auto",
    };
    const convPic2: PuzzlerPicture = {
      ...convPic1,
      moment: {
        ...conversationMoment,
        id: "conv-2",
        speech: { ...conversationMoment.speech!, speakerId: "p2", previousSpeakerId: "p1", text: "Deal." },
      },
    };

    expect(shouldCrossDissolvePuzzler(playPic, convPic1)).toBe(true);
    expect(shouldCrossDissolvePuzzler(convPic1, convPic2)).toBe(false);

    // Mid-dissolve (elapsedMs = 150 < 450) renders StageCrossDissolve outgoing layer cleanly.
    const dissolving = render(
      <PuzzlerStage
        picture={playPic}
        previousPicture={convPic1}
        elapsedMs={150}
        durationMs={4000}
        viewport={{ width: 1280, height: 720 }}
      />,
    );
    expect(dissolving.container.querySelector("[data-stage-dissolve]")).not.toBeNull();
    const outgoing = dissolving.container.querySelector("[data-stage-dissolve-outgoing]");
    expect(outgoing).not.toBeNull();
    expect(outgoing?.querySelector("[data-speech-bubble]")).toBeNull();
  });

  test("renders House ranked standings results scene with hero winner, placement tiles, and zero scrollbars", () => {
    const resultsPic: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "g1",
      moment: resultsMoment,
      seats,
      backgroundUrl: "/visual/influence/rooms-v1/lobby.jpg",
      boardMode: "auto",
    };
    const view = render(
      <PuzzlerStage picture={resultsPic} elapsedMs={1000} durationMs={5000} viewport={{ width: 1280, height: 720 }} />,
    );
    const frame = view.container.querySelector<HTMLElement>("[data-puzzler-frame]")!;
    expect(frame.querySelector("[data-winner-scene]")).not.toBeNull();
    expect(frame.querySelector("[data-winner-hero]")).not.toBeNull();
    expect(frame.querySelector("[data-winner-standings]")).not.toBeNull();
    expect(frame.querySelectorAll("[data-winner-player]").length).toBeGreaterThan(0);
    assertNoScrollableContainers(frame);
  });

  test("PuzzlerBoardPanel renders every SceneBlock kind cleanly with zero scrollable containers", () => {
    const blocks = [
      playMoment.scene.kind === "play" ? playMoment.scene.main! : undefined,
      { kind: "grid" as const, width: 4, height: 4, coordinates: true, cells: [{ column: 0, row: 0, ownerId: "p1", highlight: true }] },
      playMoment.scene.kind === "play" ? playMoment.scene.context! : undefined,
      conversationMoment.scene.kind === "conversation" ? conversationMoment.scene.context! : undefined,
      playMoment.scene.kind === "play" ? playMoment.scene.inventory! : undefined,
      { kind: "text" as const, text: "A concise tactical briefing for the room." },
    ];

    for (const block of blocks) {
      const view = render(
        <PuzzlerBoardPanel title="Board Check" primaryBlock={block} seats={seats} progress={0.5} />,
      );
      assertNoScrollableContainers(view.container.querySelector<HTMLElement>("[data-puzzler-board-panel]")!);
      view.unmount();
    }
  });

  test("live mobile Board tab interactive toggle works without touching exported frames", () => {
    const source: PuzzlerSource = {
      gameId: "mobile-tab",
      versionDigest: `sha256:${"1".repeat(64)}`,
      rendererDigest: `sha256:${"0".repeat(64)}`,
      sourceDigest: `sha256:${"3".repeat(64)}`,
      audience: { kind: "combined" },
      status: "completed",
      seats,
      moments: [conversationMoment],
    };
    const manifest = buildPuzzlerReplayManifest(source, { width: 360, height: 640, boardMode: "auto" }).manifest;
    const convPic = manifest.cues[0]!.picture as PuzzlerPicture;

    let open = false;
    const Harness = () => {
      return (
        <div>
          <button
            type="button"
            data-puzzler-board-tab="true"
            aria-expanded={open}
            onClick={() => {
              open = !open;
            }}
          >
            {open ? "Hide board" : "Board"}
          </button>
          <PuzzlerLiveUiProvider mobileBoardOverride={open}>
            <PuzzlerStage picture={convPic} elapsedMs={500} durationMs={3000} viewport={{ width: 360, height: 640 }} />
          </PuzzlerLiveUiProvider>
        </div>
      );
    };

    const view = render(<Harness />);
    expect(view.container.querySelector("[data-puzzler-board-dock]")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Board" }));
    view.rerender(<Harness />);
    expect(view.container.querySelector("[data-puzzler-board-dock]")).not.toBeNull();
    assertNoScrollableContainers(view.container.querySelector<HTMLElement>("[data-puzzler-frame]")!);
  });

  test("multi-page board reaches its final page on source clock even after a long pre-action thought", () => {
    const multiRowPlay: SceneMoment = {
      id: "play-long-thought",
      ordinal: 1,
      scene: {
        kind: "play",
        title: "Ledger Audit",
        action: "Reveal",
        actorId: "p1",
        text: "Aster revealed the full ledger.",
        main: {
          kind: "table",
          columns: ["Entry", "Score"],
          rows: Array.from({ length: 16 }, (_, idx) => [`Row ${idx + 1}`, idx + 1]),
        },
      },
      thinking: {
        actorId: "p1",
        text: "This is a deliberately long pre-action thought that lasts well over six seconds so that compiled cue duration is much longer than baseDurationMs while board pagination must still reach page two cleanly.",
      },
    };
    const source: PuzzlerSource = {
      gameId: "thought-pagination",
      versionDigest: `sha256:${"1".repeat(64)}`,
      rendererDigest: `sha256:${"0".repeat(64)}`,
      sourceDigest: `sha256:${"4".repeat(64)}`,
      audience: { kind: "combined" },
      status: "completed",
      seats,
      moments: [multiRowPlay],
    };
    const compiled = buildPuzzlerReplayManifest(source, { width: 1280, height: 720, thinking: true });
    const cue = compiled.cues[0]!;
    const timing = compiled.timeline[0]!;
    expect(timing.endMs - timing.startMs).toBeGreaterThan(cue.timing.baseDurationMs * 2);

    // Sample near the end of the play hold segment (using source clock duration = baseDurationMs, matching ReplayFrame).
    const nearEndSample = sampleTiming(timing, timing.endMs - 100);
    expect(nearEndSample.thought).toBeNull();
    const view = render(
      <PuzzlerStage
        picture={cue.picture as PuzzlerPicture}
        elapsedMs={nearEndSample.elapsedMs}
        durationMs={cue.timing.baseDurationMs}
        viewport={{ width: 1280, height: 720 }}
      />,
    );
    expect(view.container.textContent).toContain("Row 16");
    expect(view.container.textContent).toContain("2 / 2");
    assertNoScrollableContainers(view.container.querySelector<HTMLElement>("[data-puzzler-frame]")!);
  });

  test("10-player narrow portrait results scene visits every placement page cleanly across durationMs", () => {
    const tenSeats: PuzzlerCastMember[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `p${idx + 1}`,
      name: `Contestant ${idx + 1}`,
      avatarUrl: `/avatars/p${idx + 1}.png`,
      fullBodyReferenceUrl: `/bodies/p${idx + 1}.png`,
    }));
    const tenResults: SceneMoment = {
      id: "res-10",
      ordinal: 1,
      scene: { kind: "results", title: "Grand Tournament" },
      result: {
        orderedPlayerIds: tenSeats.map((s) => s.id),
        outcome: { kind: "ranking", orderedPlayerIds: tenSeats.map((s) => s.id) },
      },
    };
    const pic: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "ten-seat",
      moment: tenResults,
      seats: tenSeats,
      backgroundUrl: "/visual/influence/rooms-v1/lobby.jpg",
      boardMode: "auto",
    };

    const durationMs = 6000;
    // Remaining = 9 seats (#2..#10), narrow perPage = 3 => 3 pages visited at t=500, t=2500, t=5500.
    const seen = new Set<string>();
    for (const elapsedMs of [500, 2500, 5500]) {
      const view = render(
        <PuzzlerStage picture={pic} elapsedMs={elapsedMs} durationMs={durationMs} viewport={{ width: 360, height: 640 }} />,
      );
      for (const el of Array.from(view.container.querySelectorAll<HTMLElement>("[data-winner-player]"))) {
        const id = el.getAttribute("data-winner-player");
        if (id) seen.add(id);
      }
      assertNoScrollableContainers(view.container.querySelector<HTMLElement>("[data-puzzler-frame]")!);
      view.unmount();
    }
    for (let rank = 2; rank <= 10; rank++) {
      expect(seen.has(`p${rank}`)).toBe(true);
    }
  });

  test("useAuthenticatedPuzzlerAudio fetches Studio audio publication and resolves authenticated blob clips for PuzzlerPlayer consumers", async () => {
    const requestedUrls: string[] = [];
    const revokedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;

    let blobCounter = 0;
    URL.createObjectURL = () => `blob:puzzler-audio-${++blobCounter}`;
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/audio/manifest")) {
        return new Response(
          JSON.stringify({
            id: "track-1",
            clips: [
              {
                momentId: "conv-1",
                versionId: "ver-1",
                durationMs: 6_400,
                url: "/api/admin/production/games/game-audio-1/audio/ver-1?audience=omniscient&thinking=on",
              },
              {
                momentId: "conv-1:thinking",
                versionId: "ver-2",
                durationMs: 3_200,
                url: "/api/admin/production/games/game-audio-1/audio/ver-2?audience=omniscient&thinking=on",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(new Uint8Array([0x49, 0x44, 0x33]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }) as typeof fetch;

    try {
      function Harness({ explicit }: { explicit?: PuzzlerAudioManifest | null }) {
        const manifest = useAuthenticatedPuzzlerAudio("game-audio-1", "omniscient", true, explicit);
        return <div data-manifest={manifest ? JSON.stringify(manifest) : ""} />;
      }

      // Explicit null skips network fetch completely (used by offline parity proof)
      const skipped = render(<Harness explicit={null} />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(requestedUrls).toEqual([]);
      skipped.unmount();

      // Default (undefined) auto-loads Studio audio manifest + clip blobs
      const view = render(<Harness />);
      let latestManifest: PuzzlerAudioManifest | null = null;
      for (let i = 0; i < 10 && !latestManifest; i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        const raw = view.container.querySelector("[data-manifest]")?.getAttribute("data-manifest");
        if (raw) latestManifest = JSON.parse(raw) as PuzzlerAudioManifest;
      }
      expect(requestedUrls.some((u) => u.includes("/api/admin/production/games/game-audio-1/audio/manifest?audience=omniscient&thinking=on"))).toBe(true);
      expect(latestManifest).not.toBeNull();
      expect(latestManifest!.clips["conv-1"]).toEqual({
        assetId: "blob:puzzler-audio-1",
        durationMs: 6_400,
      });
      expect(latestManifest!.clips["conv-1:thinking"]).toEqual({
        assetId: "blob:puzzler-audio-2",
        durationMs: 3_200,
      });

      // Compiled manifest uses exact audio recording durations (not text estimate)
      const audioSource: PuzzlerSource = {
        gameId: "game-audio-1",
        versionDigest: `sha256:${"a".repeat(64)}`,
        rendererDigest: `sha256:${"b".repeat(64)}`,
        sourceDigest: `sha256:${"c".repeat(64)}`,
        status: "completed",
        audience: { kind: "combined" },
        seats: seats.slice(0, 2),
        moments: [conversationMoment],
        assets: [],
      };
      const voiced = buildPuzzlerReplayManifest(audioSource, {
        width: 1280,
        height: 720,
        thinking: true,
        audioManifest: latestManifest,
      });
      expect(voiced.cues[0]?.timing.recording?.durationMs).toBe(6_400);
      expect(voiced.cues[0]?.timing.thinkingRecording?.durationMs).toBe(3_200);

      view.unmount();
      expect(revokedUrls).toEqual(["blob:puzzler-audio-1", "blob:puzzler-audio-2"]);
    } finally {
      globalThis.fetch = originalFetch;
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  test("Rules scene preserves line breaks, packs multi-rule sets densely in 2 columns on 16:9, and never lingers over first thinking beat", () => {
    const twelveRules = Array.from(
      { length: 12 },
      (_, idx) => `Rule ${idx + 1}: Maximize your final rank across 12 rounds.\nSub-note: Ties break on remaining credits.`,
    );
    const rulesMoment: SceneMoment = {
      id: "rules-hold",
      ordinal: 0,
      scene: {
        kind: "rules",
        title: "HOLD · Blind all-pay auction",
        rules: twelveRules,
      },
    };
    const rulesPic: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "g1",
      moment: rulesMoment,
      seats: seats.slice(0, 4),
      backgroundUrl: "/rooms/arena.jpg",
      boardMode: "auto",
    };

    // splitTextPages preserves explicit line breaks instead of collapsing them into spaces
    const split = splitTextPages("Line one.\nLine two.\n\nLine three.", 200);
    expect(split).toEqual(["Line one.\nLine two.\n\nLine three."]);

    // 12 substantial rules fit into <= 3 dense 2-column pages on 1280x720 (instead of 11 tiny 3-line pages)
    const packed = paginatePuzzlerRules(twelveRules, { width: 1280, height: 686 });
    expect(packed.columns).toBe(2);
    expect(packed.pages.length).toBeLessThanOrEqual(3);
    expect(packed.pages.flat()).toHaveLength(12);

    const rulesView = render(
      <PuzzlerStage picture={rulesPic} elapsedMs={0} durationMs={12_000} viewport={{ width: 1280, height: 686 }} />,
    );
    const ruleItems = rulesView.container.querySelectorAll("[data-puzzler-rules-list] > li");
    expect(ruleItems.length).toBeGreaterThanOrEqual(4);
    expect(ruleItems[0]?.textContent).toContain("Sub-note:");
    assertNoScrollableContainers(rulesView.container.querySelector<HTMLElement>("[data-puzzler-frame]")!);
    rulesView.unmount();

    // Rules -> first conversation thinking beat: cueElapsedMs >= 450 finishes dissolve even while source elapsedMs stays frozen at 200ms
    const convPic: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "g1",
      moment: conversationMoment,
      seats: seats.slice(0, 4),
      backgroundUrl: "/rooms/lounge.jpg",
      boardMode: "auto",
    };
    const thinkingAfterRules = render(
      <SceneThinkingProvider
        thought={{
          text: conversationMoment.thinking!.text,
          speaker: "Aster",
          elapsedMs: 600,
          durationMs: 3200,
          opacity: 1,
          focus: 1,
        }}
      >
        <PuzzlerStage
          picture={convPic}
          previousPicture={rulesPic}
          elapsedMs={200}
          cueElapsedMs={800}
          durationMs={4000}
          viewport={{ width: 1280, height: 686 }}
        />
      </SceneThinkingProvider>,
    );
    expect(thinkingAfterRules.container.querySelector("[data-stage-dissolve-outgoing]")).toBeNull();
    expect(thinkingAfterRules.container.querySelector("[data-puzzler-rules]")).toBeNull();
    // Docked board stays mounted (dimmed, not unmounted) during thinking focus so room width never jumps
    const dockedBoard = thinkingAfterRules.container.querySelector<HTMLElement>("[data-puzzler-board-dock]");
    expect(dockedBoard).not.toBeNull();
    expect(Number(dockedBoard!.style.opacity)).toBeLessThan(1);
    thinkingAfterRules.unmount();
  });

  test("tap-to-advance steps cleanly through rules pages, thinking beats, and spoken/play beats without skipping", () => {
    const rulesMoment: SceneMoment = {
      id: "rules-step",
      ordinal: 0,
      scene: {
        kind: "rules",
        title: "HOLD",
        rules: Array.from({ length: 12 }, (_, idx) => `Rule ${idx + 1}: ${"Detailed clause explaining auction payouts and tiebreakers. ".repeat(3)}`),
      },
    };
    const source: PuzzlerSource = {
      gameId: "step-test",
      versionDigest: `sha256:${"a".repeat(64)}`,
      rendererDigest: `sha256:${"b".repeat(64)}`,
      sourceDigest: `sha256:${"c".repeat(64)}`,
      status: "completed",
      audience: { kind: "combined" },
      seats: seats.slice(0, 4),
      moments: [rulesMoment, conversationMoment, playMoment],
      assets: [],
    };
    const { manifest } = buildPuzzlerReplayManifest(source, { width: 1280, height: 720, thinking: true });

    // Paused stepping visits: rules page 2 -> conv thinking -> conv speech -> play thinking -> play board
    const rulesTimeline = manifest.timeline[0]!;
    const convTimeline = manifest.timeline[1]!;
    const playTimeline = manifest.timeline[2]!;
    let frame = 0;
    const step1 = nextPuzzlerAdvanceFrame(manifest, frame, false);
    expect(step1).toBeGreaterThan(0);
    expect((step1 * 1000) / manifest.fps).toBeLessThan(rulesTimeline.endMs);

    // Step past remaining rules pages into conv thinking
    frame = step1;
    while ((frame * 1000) / manifest.fps < convTimeline.startMs) {
      frame = nextPuzzlerAdvanceFrame(manifest, frame, false);
    }
    const convThoughtSample = sampleTiming(convTimeline, (frame * 1000) / manifest.fps);
    expect(convThoughtSample.thought).not.toBeNull();
    expect(convThoughtSample.thought!.opacity).toBeGreaterThan(0.5);

    // Next tap steps from conv thinking -> conv speech (never skips to playMoment!)
    const speechFrame = nextPuzzlerAdvanceFrame(manifest, frame, false);
    const speechMs = (speechFrame * 1000) / manifest.fps;
    expect(speechMs).toBeGreaterThanOrEqual(convTimeline.startMs + convTimeline.speech!.readAtMs);
    expect(speechMs).toBeLessThan(playTimeline.startMs);
    expect(sampleTiming(convTimeline, speechMs).thought).toBeNull();

    // Stepping backward from speech returns to conv thinking
    const backToThought = prevPuzzlerBackFrame(manifest, speechFrame, false);
    expect(sampleTiming(convTimeline, (backToThought * 1000) / manifest.fps).thought).not.toBeNull();

    // While paused on speech: tap 1 plays the speech exit fade (hideAtMs -> hiddenAtMs), tap 2 advances into play thinking
    const speechExitAction = planPuzzlerManualAdvance(manifest, speechFrame, false);
    expect(speechExitAction).not.toBeNull();
    expect(speechExitAction!.pauseAtFrame).toBeGreaterThan(speechExitAction!.seekFrame);
    const afterSpeechExitFrame = speechExitAction!.pauseAtFrame!;
    const playThoughtFrame = nextPuzzlerAdvanceFrame(manifest, afterSpeechExitFrame, false);
    expect(sampleTiming(playTimeline, (playThoughtFrame * 1000) / manifest.fps).thought).not.toBeNull();
    const playBoardFrame = nextPuzzlerAdvanceFrame(manifest, playThoughtFrame, false);
    expect(sampleTiming(playTimeline, (playBoardFrame * 1000) / manifest.fps).thought).toBeNull();

    // While PLAYING: tapping during thinking jumps to thought.hideAtMs (exit zoom-out), NOT straight to next cue;
    // tapping during speech jumps to speech.hideAtMs (speech exit fade), and tapping mid-exit returns null.
    const playingThoughtExit = planPuzzlerManualAdvance(manifest, frame, true);
    expect(playingThoughtExit).not.toBeNull();
    expect(playingThoughtExit!.pauseAtFrame).toBeUndefined();
    const thoughtExitMs = (playingThoughtExit!.seekFrame * 1000) / manifest.fps;
    expect(thoughtExitMs).toBeGreaterThanOrEqual(convTimeline.startMs + convTimeline.thought!.insertAt + convTimeline.thought!.hideAtMs - 40);
    expect(thoughtExitMs).toBeLessThan(convTimeline.startMs + convTimeline.speech!.showAtMs);
    expect(planPuzzlerManualAdvance(manifest, playingThoughtExit!.seekFrame, true)).toBeNull();

    const playingSpeechExit = planPuzzlerManualAdvance(manifest, speechFrame, true);
    expect(playingSpeechExit).not.toBeNull();
    expect(playingSpeechExit!.pauseAtFrame).toBeUndefined();
    const speechExitMs = (playingSpeechExit!.seekFrame * 1000) / manifest.fps;
    expect(speechExitMs).toBeGreaterThanOrEqual(convTimeline.startMs + convTimeline.speech!.hideAtMs - 40);
    expect(speechExitMs).toBeLessThan(playTimeline.startMs);
    expect(planPuzzlerManualAdvance(manifest, playingSpeechExit!.seekFrame, true)).toBeNull();
  });

  test("speech bubble clears all character heads and room pan never snaps backward when thinking ends", () => {
    const fourSeats = seats.slice(0, 4);
    const convPic: PuzzlerPicture = {
      kind: "puzzler",
      gameId: "g1",
      moment: {
        ...conversationMoment,
        speech: {
          ...conversationMoment.speech!,
          participants: fourSeats.map((s) => s.id),
          speakerId: "p2",
          previousSpeakerId: "p1",
          text: "Last round ended in a solo win, not the quarter-share we discussed. No grievance—just a useful reminder that cheap agreements are optional. What are people actually willing to spend this time?",
        },
      },
      seats: fourSeats,
      backgroundUrl: "/rooms/lounge.jpg",
      boardMode: "auto",
    };

    const viewport = { width: 1280, height: 686 };
    const placed = layoutPuzzlerRoomCast(fourSeats);
    const roomWidth = Math.round(viewport.width * 0.68);
    const scale = Math.max(roomWidth / 1600, viewport.height / 900);
    const speakerHeadTop = placed[1]!.head.top * scale;

    // 1. Speech bubble stays strictly above speaker head (never covering faces) and shows host seat badge
    const speechView = render(
      <PuzzlerStage
        picture={convPic}
        elapsedMs={1200}
        cueElapsedMs={4200}
        durationMs={6000}
        viewport={viewport}
      />,
    );
    const bubble = speechView.container.querySelector<HTMLElement>("[data-speech-bubble]");
    expect(bubble).not.toBeNull();
    const speechSeatBadge = speechView.container.querySelector<HTMLElement>("[data-speech-seat-badge]");
    expect(speechSeatBadge?.textContent).toBe("■ 2");
    // Standing full-body cutouts stay uncluttered when no explicit playerLabels are set
    expect(speechView.container.querySelector("[data-scene-player-label]")).toBeNull();
    const bubbleTop = Number.parseFloat(bubble!.style.top);
    const bubbleHeight = Number.parseFloat(bubble!.style.height);
    expect(bubbleTop + bubbleHeight).toBeLessThanOrEqual(speakerHeadTop - 10);
    speechView.unmount();

    // SVG board panel includes compact seat legend linking seat symbol/number to cast names
    const svgBoardView = render(
      <PuzzlerBoardPanel
        title="HOLD"
        primaryBlock={{
          kind: "svg",
          title: "Scoreboard",
          viewBox: { width: 300, height: 200 },
          elements: [{ kind: "rect", x: 0, y: 0, width: 300, height: 200, fill: "#111111" }],
        }}
        seats={fourSeats}
      />,
    );
    const legend = svgBoardView.container.querySelector<HTMLElement>("[data-puzzler-seat-legend]");
    expect(legend).not.toBeNull();
    expect(legend!.textContent).toContain("● 1");
    expect(legend!.textContent).toContain("Aster");
    expect(legend!.textContent).toContain("◆ 4");
    expect(legend!.textContent).toContain("Dara");
    assertNoScrollableContainers(svgBoardView.container.querySelector<HTMLElement>("[data-puzzler-board-panel]")!);
    svgBoardView.unmount();

    // 2. Room pan settles cleanly by 200ms (start of thinking zoom) and stays identical mid-zoom and after thinking ends
    const readRoomLeft = (container: HTMLElement): string => {
      const fg = container.querySelector<HTMLElement>("[data-thinking-foreground] > div");
      return fg?.style.left ?? "";
    };
    const startOfThought = render(
      <SceneThinkingProvider
        thought={{
          text: "Thinking...",
          speaker: "Briar",
          elapsedMs: 0,
          durationMs: 3600,
          opacity: 0,
          focus: 0.05,
        }}
      >
        <PuzzlerStage
          picture={convPic}
          elapsedMs={200}
          cueElapsedMs={200}
          durationMs={6000}
          viewport={viewport}
        />
      </SceneThinkingProvider>,
    );
    const leftAtThoughtStart = readRoomLeft(startOfThought.container);
    startOfThought.unmount();

    const midZoomIn = render(
      <SceneThinkingProvider
        thought={{
          text: "Thinking...",
          speaker: "Briar",
          elapsedMs: 150,
          durationMs: 3600,
          opacity: 0,
          focus: 0.5,
        }}
      >
        <PuzzlerStage
          picture={convPic}
          elapsedMs={200}
          cueElapsedMs={350}
          durationMs={6000}
          viewport={viewport}
        />
      </SceneThinkingProvider>,
    );
    const leftMidZoom = readRoomLeft(midZoomIn.container);
    midZoomIn.unmount();

    const firstFrameAfterThought = render(
      <PuzzlerStage
        picture={convPic}
        elapsedMs={200}
        cueElapsedMs={3850}
        durationMs={6000}
        viewport={viewport}
      />,
    );
    const leftAfterThought = readRoomLeft(firstFrameAfterThought.container);
    firstFrameAfterThought.unmount();

    expect(leftAtThoughtStart).not.toBe("");
    expect(leftMidZoom).toBe(leftAtThoughtStart);
    expect(leftAfterThought).toBe(leftAtThoughtStart);
  });

  test("live interactive playback resolves Puzzler music sections even when manifest omits Remotion music clips", () => {
    const rulesMoment: SceneMoment = {
      id: "m-rules",
      ordinal: 0,
      scene: { kind: "rules", title: "HOLD", rules: ["Bid smart."] },
    };
    const resultsMoment: SceneMoment = {
      id: "m-results",
      ordinal: 3,
      scene: { kind: "results", title: "Standings" },
      result: {
        orderedPlayerIds: ["p1", "p2", "p3", "p4"],
        outcome: { kind: "ranking", orderedPlayerIds: ["p1", "p2", "p3", "p4"] },
      },
    };
    const source: PuzzlerSource = {
      gameId: "music-live-test",
      versionDigest: `sha256:${"a".repeat(64)}`,
      rendererDigest: `sha256:${"b".repeat(64)}`,
      sourceDigest: `sha256:${"c".repeat(64)}`,
      status: "completed",
      audience: { kind: "combined" },
      seats: seats.slice(0, 4),
      moments: [rulesMoment, conversationMoment, playMoment, resultsMoment],
      assets: [],
    };
    const { manifest } = buildPuzzlerReplayManifest(source, {
      width: 1280,
      height: 720,
      thinking: true,
      music: false,
    });

    // Remotion manifest carries no frame-locked music clips in live interactive preview
    expect(manifest.audio.clips.filter((clip) => clip.purpose === "music")).toHaveLength(0);
    expect(manifest.cues.every((cue) => cue.music === null)).toBe(true);

    // Interactive useWatchMusic still resolves the House Puzzler track for each visible scene kind
    expect(resolvePuzzlerLiveMusicSection(manifest, 0, true)?.src).toBe("/music/puzzler/v1/rules-intro-v1.mp3");
    expect(resolvePuzzlerLiveMusicSection(manifest, 1, true)?.src).toBe("/music/puzzler/v1/conversation-v1.mp3");
    expect(resolvePuzzlerLiveMusicSection(manifest, 2, true)?.src).toBe("/music/puzzler/v1/strategy-play-v2.mp3");
    expect(resolvePuzzlerLiveMusicSection(manifest, 3, true)?.src).toBe("/music/puzzler/v1/results-v1.mp3");
    expect(resolvePuzzlerLiveMusicSection(manifest, 3, true)?.continueAtEnd).toBe(true);
    expect(resolvePuzzlerLiveMusicSection(manifest, 0, false)).toBeNull();
  });
});
