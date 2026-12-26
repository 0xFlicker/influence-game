import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { AGENT_EDITOR_DRAFT_VERSION } from "../app/dashboard/agents/agent-editor-storage";
import { readCampaignIdea } from "../components/campaigns/season-one-entry";
import {
  HouseNextActionContext,
  type HouseNextActionContextValue,
} from "../components/cta/house-next-action-context";
import { HouseNextActionDock } from "../components/cta/house-next-action-ui";
import { HomepageAiBar } from "../components/home/homepage-ai-bar";
import { HomepageBroadcastStage } from "../components/home/homepage-broadcast-stage";
import { HomepageHero } from "../components/home/homepage-hero";
import {
  getPreloadedAudioObjectUrl,
  preloadAudioUrl,
  preloadSceneAssets,
  resetHomepageScenePreloaderForTests,
  setActiveHomepageAudioObjectUrl,
  setHomepageAudioLoaderForTests,
  setHomepageImageLoaderForTests,
  type PreloadedImageResult,
} from "../components/home/homepage-scene-preloader";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import type { PublicHomepageScenesSnapshot } from "../lib/api";
import { RuntimeConfigProvider } from "../lib/runtime-config";

const pushedRoutes: string[] = [];
mock.module("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => pushedRoutes.push(href),
    replace: (href: string) => pushedRoutes.push(href),
  }),
}));

const BASE_RUNTIME_CONFIG = {
  TURNSTILE_SITE_KEY: "",
  PRIVY_APP_ID: "",
  CLERK_PUBLISHABLE_KEY: "",
  MANAGED_AUTH_MODE: "full" as const,
  API_URL: "",
  WS_URL: "",
  MCP_OAUTH_RESOURCE_URI: "",
  ADMIN_ADDRESS: "",
  EPHEMERAL: false,
  EPHEMERAL_PR: "",
};

const SAMPLE_SCENES: PublicHomepageScenesSnapshot = {
  schemaVersion: 2,
  generatedAt: "2026-12-06T12:00:00.000Z",
  influence: [
    {
      id: "inf-1:cut-1",
      gameId: "inf-1",
      gameSlug: "abacus-spill",
      gameKind: "influence",
      gameTitle: "Abacus, Static, and Spill",
      cutTitle: "The Abacus Deal",
      phaseLabel: "Round 3 · Mingle",
      replayHref: "/games/abacus-spill/replay?seq=10",
      completedAt: "2026-12-06T12:00:00.000Z",
      backdropUrl: "/home/influence-home-background.png",
      actors: [
        { playerId: "p1", name: "Claudia", avatarUrl: "/avatars/claudia-avatar.png", cutoutUrl: "/avatars/claudia-cutout.png", personaKey: "claudia" },
        { playerId: "p2", name: "Milo", avatarUrl: "/avatars/milo.png", cutoutUrl: "/avatars/milo.png", personaKey: "milo" },
      ],
      beats: [
        {
          id: "i:dialogue:10",
          speakerId: "p1",
          speakerName: "Claudia",
          thinking: "Lock his vote before revealing mine.",
          speech: "Tell me where your first vote goes.",
          audioUrl: "/api/games/inf-1/audio/v1?audience=public&thinking=off",
        },
        {
          id: "i:dialogue:11",
          speakerId: "p2",
          speakerName: "Milo",
          thinking: "She might flip tomorrow.",
          speech: "Deal. We survive tonight together.",
          audioUrl: "/api/games/inf-1/audio/v2?audience=public&thinking=off",
        },
      ],
    },
  ],
  werewolf: [
    {
      id: "wolf-1:wcut-1",
      gameId: "wolf-1",
      gameSlug: "hazy-ruby-sand",
      gameKind: "werewolf",
      gameTitle: "Hazy Ruby Sand",
      cutTitle: "The Seer Claim",
      phaseLabel: "Day 1 · Village",
      replayHref: "/games/hazy-ruby-sand/replay?mode=mystery&cursor=3",
      completedAt: "2026-12-06T15:00:00.000Z",
      backdropUrl: "/visual/werewolf/rooms-v1/village-hall.webp",
      actors: [
        { playerId: "w1", name: "Kaiya", avatarUrl: "/avatars/kaiya.png", cutoutUrl: "/avatars/kaiya.png", personaKey: "kaiya" },
        { playerId: "w2", name: "Marlow", avatarUrl: "/avatars/marlow.png", cutoutUrl: "/avatars/marlow.png", personaKey: "marlow" },
      ],
      beats: [
        {
          id: "w:2",
          speakerId: "w1",
          speakerName: "Kaiya",
          thinking: null,
          speech: "I checked Marlow last night. He is a wolf.",
          audioUrl: null,
        },
      ],
    },
  ],
};

function makeAuthState(opts: {
  ready?: boolean;
  authenticated?: boolean;
  userId?: string | null;
  withHydratedAccount?: boolean;
} = {}): InfluenceAuthState {
  const authenticated = opts.authenticated ?? false;
  const userId = opts.userId ?? (authenticated ? "u-1" : null);
  return {
    ready: opts.ready ?? true,
    authenticated,
    token: authenticated ? `tok-${userId}` : null,
    tokenClaims: authenticated && userId ? { userId } : null,
    account: authenticated && opts.withHydratedAccount && userId ? { id: userId } : null,
    login: async () => {},
    logout: async () => {},
    openSignIn: () => {},
    refreshAccount: async () => {},
  } as unknown as InfluenceAuthState;
}

const domKeys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLTextAreaElement",
  "Element",
  "Node",
  "Event",
  "InputEvent",
  "KeyboardEvent",
  "PointerEvent",
  "sessionStorage",
] as const;

const savedDescriptors = new Map(
  domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
const originalFetch = globalThis.fetch;

let happyWindow: Window;

beforeEach(() => {
  resetHomepageScenePreloaderForTests();
  pushedRoutes.length = 0;
  happyWindow = new Window({ url: "https://thehouse.game/" });
  for (const key of domKeys) {
    const val =
      key === "window"
        ? happyWindow
        : key === "PointerEvent"
          ? happyWindow.PointerEvent ?? happyWindow.MouseEvent
          : happyWindow[key];
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: val,
    });
  }
  globalThis.fetch = Object.assign(
    async () => new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } }),
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  globalThis.fetch = originalFetch;
  resetHomepageScenePreloaderForTests();
  happyWindow.close();
  for (const key of domKeys) {
    const descriptor = savedDescriptors.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function clickStageSide(container: HTMLElement, side: "left" | "right") {
  const stage = container.querySelector("section") as HTMLElement;
  stage.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 1200, height: 680, right: 1200, bottom: 680, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  fireEvent.click(stage, { clientX: side === "right" ? 960 : 240, clientY: 320 });
}

function installFakeWindowTimers() {
  const origSetTimeout = window.setTimeout;
  const origClearTimeout = window.clearTimeout;
  let nextId = 1;
  let now = 0;
  const scheduled = new Map<number, { fireAt: number; fn: () => void }>();

  window.setTimeout = ((fn: TimerHandler, delay?: number) => {
    const id = nextId++;
    const ms = Math.max(0, Number(delay ?? 0));
    scheduled.set(id, {
      fireAt: now + ms,
      fn: typeof fn === "function" ? (fn as () => void) : () => {},
    });
    return id;
  }) as unknown as typeof window.setTimeout;

  window.clearTimeout = ((id?: number) => {
    if (typeof id === "number") scheduled.delete(id);
  }) as unknown as typeof window.clearTimeout;

  const advanceBy = (ms: number) => {
    const target = now + ms;
    while (true) {
      let nextEntry: [number, { fireAt: number; fn: () => void }] | null = null;
      for (const entry of scheduled.entries()) {
        if (entry[1].fireAt <= target && (!nextEntry || entry[1].fireAt < nextEntry[1].fireAt)) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      const [id, entry] = nextEntry;
      scheduled.delete(id);
      now = entry.fireAt;
      act(() => {
        entry.fn();
      });
    }
    now = target;
  };

  return {
    advanceBy,
    restore: () => {
      window.setTimeout = origSetTimeout;
      window.clearTimeout = origClearTimeout;
    },
  };
}

describe("HomepageBroadcastStage", () => {
  test("renders minimal Watch/Pause/Mute controls, supports left/right stage click, mobile swipe, keyboard arrows, and switches cleanly to Werewolf", () => {
    const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);

    // Sub-phase 1: Head-attached thought bubble + trailing thought dots + minimal 3-control bar
    expect(view.getByText("Claudia thinks")).toBeTruthy();
    expect(view.getByText(/Lock his vote before revealing mine/)).toBeTruthy();
    const stageImgs = Array.from(view.container.querySelectorAll("img"));
    expect(stageImgs.length).toBeGreaterThanOrEqual(3);
    expect(stageImgs[0]?.getAttribute("decoding")).toBe("sync");
    expect(view.getByAltText("Claudia").getAttribute("decoding")).toBe("sync");
    expect(view.getByAltText("Milo").getAttribute("decoding")).toBe("sync");
    expect(view.container.querySelectorAll("[data-thought-tail]").length).toBe(3);
    expect(view.container.querySelector("[data-in-scene-thinking]")).toBeTruthy();
    expect(view.getByRole("link", { name: /Watch/ }).getAttribute("href")).toBe(
      "/games/abacus-spill/replay?seq=10",
    );
    expect(view.getByRole("button", { name: "Pause scenes" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Unmute scene audio" })).toBeTruthy();
    // Removed busy chrome from active stage footer
    expect(view.queryByRole("button", { name: "Previous moment" })).toBeNull();
    expect(view.queryByRole("button", { name: "Next moment" })).toBeNull();
    expect(view.queryByRole("group", { name: "Scenes" })).toBeNull();
    expect(view.queryByRole("link", { name: /All games/ })).toBeNull();

    // Right-side click advances to Claudia's speech bubble with diamond caret
    clickStageSide(view.container, "right");
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
    expect(view.container.querySelector("[data-speech-bubble]")).toBeTruthy();
    expect(view.container.querySelector("[data-speech-tail]")).toBeTruthy();

    // Touch swipe left advances to Milo thinks (without double-firing on synthetic click)
    const stage = view.container.querySelector("section") as HTMLElement;
    stage.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 390, height: 610, right: 390, bottom: 610, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    fireEvent.pointerDown(stage, { pointerId: 1, pointerType: "touch", clientX: 300, clientY: 260, button: 0 });
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "touch", clientX: 180, clientY: 265, button: 0 });
    fireEvent.click(stage, { clientX: 180, clientY: 265 });
    expect(view.getByText("Milo thinks")).toBeTruthy();

    // Vertical scroll drag does not step forward/backward
    fireEvent.pointerDown(stage, { pointerId: 2, pointerType: "touch", clientX: 200, clientY: 420, button: 0 });
    fireEvent.pointerUp(stage, { pointerId: 2, pointerType: "touch", clientX: 210, clientY: 240, button: 0 });
    expect(view.getByText("Milo thinks")).toBeTruthy();

    // ArrowRight keyboard navigation advances to Milo speaks; swipe right goes back to Milo thinks
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    expect(view.getByText(/Deal\. We survive tonight together/)).toBeTruthy();
    fireEvent.pointerDown(stage, { pointerId: 3, pointerType: "touch", clientX: 100, clientY: 260, button: 0 });
    fireEvent.pointerUp(stage, { pointerId: 3, pointerType: "touch", clientX: 220, clientY: 262, button: 0 });
    expect(view.getByText("Milo thinks")).toBeTruthy();

    // Switch to Werewolf button (aria-pressed) — mystery mode has no thought bubble, goes straight to speech bubble with caret
    const wolfBtn = view.getByRole("button", { name: "Werewolf" });
    fireEvent.click(wolfBtn);
    expect(wolfBtn.getAttribute("aria-pressed")).toBe("true");
    expect(view.getByText(/I checked Marlow last night/)).toBeTruthy();
    expect(view.container.querySelector("[data-in-scene-thinking]")).toBeNull();
    expect(view.container.querySelector("[data-speech-tail]")).toBeTruthy();
    expect(view.getByRole("link", { name: /Watch/ }).getAttribute("href")).toBe(
      "/games/hazy-ruby-sand/replay?mode=mystery&cursor=3",
    );
  });

  test("left-side click wraps to last beat in single-scene and crosses to preceding scene's final beat (F-018)", () => {
    const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);
    // Starting at beat 0 thinking -> left click wraps to beat 1 speaking (Milo)
    clickStageSide(view.container, "left");
    expect(view.getByText(/Deal\. We survive tonight together/)).toBeTruthy();
    // Left click again steps to Milo's thinking
    clickStageSide(view.container, "left");
    expect(view.getByText("Milo thinks")).toBeTruthy();
    // Left click again steps to Claudia's speaking
    clickStageSide(view.container, "left");
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
  });

  test("reduced-motion allows explicit audio playback after stepping without auto-advancing on ended (F-010)", () => {
    const prevMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    try {
      const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);
      const audioEl = view.container.querySelector("audio")!;
      let playCalls = 0;
      audioEl.play = () => {
        playCalls += 1;
        return Promise.resolve();
      };
      audioEl.pause = () => {};

      // Step to speaking sub-phase via right-side click (sets paused=true internally)
      clickStageSide(view.container, "right");
      expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();

      // Explicit unmute still plays audio even under reduced-motion + manual step
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      expect(playCalls).toBe(1);

      // Audio ended must NOT auto-advance under reduced-motion
      fireEvent.ended(audioEl);
      expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
    } finally {
      window.matchMedia = prevMatchMedia;
    }
  });

  test("consumes pending audio completion when Play resumes after manual pause, preserves position on visibility change, and never silently pauses on hover, focus, or kind switch (F-022, F-027)", () => {
    // 1. Manual pause -> audio ends -> Play resumes and consumes completion once
    const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);
    const audioEl = view.container.querySelector("audio")!;
    audioEl.play = () => Promise.resolve();
    audioEl.pause = () => {};

    clickStageSide(view.container, "right");
    // Left/right stage clicks keep playback active (only the Pause button pauses).
    expect(view.getByRole("button", { name: "Pause scenes" }).getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(view.getByRole("button", { name: "Pause scenes" }));
    fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();

    // Tab hide/show preserves nonzero playback position (F-027)
    audioEl.currentTime = 1.75;
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    fireEvent(document, new Event("visibilitychange"));
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    fireEvent(document, new Event("visibilitychange"));
    expect(audioEl.currentTime).toBe(1.75);

    fireEvent.ended(audioEl);
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();

    // Stepping back to thinking rewinds audio currentTime to 0 and clears stale ended state;
    // stepping forward again while paused stays paused and replays from the opening.
    audioEl.currentTime = 2.1;
    clickStageSide(view.container, "left");
    expect(view.getByText("Claudia thinks")).toBeTruthy();
    expect(audioEl.currentTime).toBe(0);
    clickStageSide(view.container, "right");
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
    expect(audioEl.currentTime).toBe(0);
    fireEvent.click(view.getByRole("button", { name: "Play scenes" }));
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();

    // Pause manually -> audio ends -> pressing Play immediately consumes ended audio and advances
    fireEvent.click(view.getByRole("button", { name: "Pause scenes" }));
    fireEvent.ended(audioEl);
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Play scenes" }));
    expect(view.getByText("Milo thinks")).toBeTruthy();

    // 2. Hovering over the stage must NOT silently pause advancement when audio ends
    clickStageSide(view.container, "right");
    expect(view.getByText(/Deal\. We survive tonight together/)).toBeTruthy();
    const stageSection = view.container.querySelector("section")!;
    fireEvent.mouseEnter(stageSection);
    fireEvent.ended(audioEl);
    expect(view.getByText("Claudia thinks")).toBeTruthy();

    // 3. Focusing Watch link must NOT silently pause advancement when audio ends
    clickStageSide(view.container, "right");
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
    const watchLink = view.getByRole("link", { name: /Watch/ });
    fireEvent.focus(watchLink);
    fireEvent.ended(audioEl);
    expect(view.getByText("Milo thinks")).toBeTruthy();
  });

  test("anchors speech caret and thought-tail dots to measured headRectangle and handles wide cutouts vs avatar fallbacks (F-029, F-032)", () => {
    const makeSceneWithRect = (headRectangle: { x: number; y: number; width: number; height: number }): PublicHomepageScenesSnapshot => ({
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          actors: [
            {
              ...SAMPLE_SCENES.influence[0]!.actors[0]!,
              headRectangle,
            },
            SAMPLE_SCENES.influence[0]!.actors[1]!,
          ],
        },
      ],
    });

    const attachGeometry = (container: HTMLElement) => {
      const castLayer = container.querySelector("[data-cast-layer]") as HTMLDivElement;
      const bubbleAnchor = container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
      const activeActor = container.querySelector('[data-active="true"]') as HTMLDivElement;
      castLayer.getBoundingClientRect = () =>
        ({ left: 0, top: 64, width: 1280, height: 646, right: 1280, bottom: 710, x: 0, y: 64, toJSON: () => ({}) }) as DOMRect;
      bubbleAnchor.getBoundingClientRect = () =>
        ({ left: 40, top: 86, width: 1200, height: 474, right: 1240, bottom: 560, x: 40, y: 86, toJSON: () => ({}) }) as DOMRect;
      Object.defineProperty(activeActor, "offsetWidth", { configurable: true, value: 420 });
      Object.defineProperty(activeActor, "offsetHeight", { configurable: true, value: 568 });
      return { bubbleAnchor };
    };

    // Independent expected headY calculator matching CSS active transform (scale 1.06, translateY 0, origin 50% / center center of castLayer, object-position: center center)
    const expectedHeadY = (renderedH: number, rectY: number, rectH: number, actorH = 568) => {
      const imgTop = (actorH - renderedH) / 2;
      const localHeadY = imgTop + (rectY + rectH / 2) * renderedH;
      const originY = 64 + 646 / 2;
      const screenY = originY + (localHeadY - actorH * 0.5) * 1.06;
      return screenY - 86;
    };

    // 1. Wide cutout (1200x1000 -> rendered 420x350) honors its approved headRectangle (F-029, F-032)
    const viewHigh = render(<HomepageBroadcastStage initialScenes={makeSceneWithRect({ x: 0.4, y: 0.05, width: 0.2, height: 0.14 })} />);
    const { bubbleAnchor: anchorHigh } = attachGeometry(viewHigh.container);
    const imgHigh = viewHigh.getByAltText("Claudia") as HTMLImageElement;
    Object.defineProperty(imgHigh, "naturalWidth", { configurable: true, value: 1200 });
    Object.defineProperty(imgHigh, "naturalHeight", { configurable: true, value: 1000 });
    fireEvent.load(imgHigh);
    const expectedHighY = expectedHeadY(350, 0.05, 0.14);
    const highDots = Array.from(anchorHigh.querySelectorAll("[data-thought-tail]")) as HTMLElement[];
    expect(highDots.length).toBeGreaterThanOrEqual(2);
    const highDotCenterY = Number.parseFloat(highDots[0]!.style.top) + Number.parseFloat(highDots[0]!.style.height) / 2;
    expect(Math.abs(highDotCenterY - expectedHighY)).toBeLessThan(2);

    clickStageSide(viewHigh.container, "right");
    const highSlot = anchorHigh.querySelector('[data-side="right"]') as HTMLElement;
    const highTail = anchorHigh.querySelector("[data-speech-tail]") as HTMLElement;
    const highCaretCenterY = Number.parseFloat(highSlot.style.top) + 2 + Number.parseFloat(highTail.style.top) + 8;
    expect(Math.abs(highCaretCenterY - expectedHighY)).toBeLessThan(2);
    viewHigh.unmount();

    // 2. Lower headRectangle shifts both thought-tail dots and [data-speech-tail] center to the independent expected headY (F-032)
    const viewLow = render(<HomepageBroadcastStage initialScenes={makeSceneWithRect({ x: 0.4, y: 0.22, width: 0.2, height: 0.14 })} />);
    const { bubbleAnchor: anchorLow } = attachGeometry(viewLow.container);
    const imgLow = viewLow.getByAltText("Claudia") as HTMLImageElement;
    Object.defineProperty(imgLow, "naturalWidth", { configurable: true, value: 1200 });
    Object.defineProperty(imgLow, "naturalHeight", { configurable: true, value: 1000 });
    fireEvent.load(imgLow);
    const expectedLowY = expectedHeadY(350, 0.22, 0.14);
    const lowDots = Array.from(anchorLow.querySelectorAll("[data-thought-tail]")) as HTMLElement[];
    expect(lowDots.length).toBeGreaterThanOrEqual(2);
    const lowDotCenterY = Number.parseFloat(lowDots[0]!.style.top) + Number.parseFloat(lowDots[0]!.style.height) / 2;
    expect(Math.abs(lowDotCenterY - expectedLowY)).toBeLessThan(2);

    clickStageSide(viewLow.container, "right");
    const slot = anchorLow.querySelector('[data-side="right"]') as HTMLElement;
    const tailEl = anchorLow.querySelector("[data-speech-tail]") as HTMLElement;
    expect(tailEl).toBeTruthy();
    const caretCenterY = Number.parseFloat(slot.style.top) + 2 + Number.parseFloat(tailEl.style.top) + 8;
    expect(Math.abs(caretCenterY - expectedLowY)).toBeLessThan(2);

    // 3. Fallback to narrow avatar after cutout error ignores failed cutout's headRectangle (F-029)
    //    and marks .stageActorFrame with data-portrait-fallback="true" so bust portraits feather softly
    //    while full-body cutouts stay crisp (no mask fade).
    expect(imgLow.closest("[data-portrait-fallback]")).toBeNull();
    fireEvent.error(imgLow);
    const fallbackAvatar = viewLow.getByAltText("Claudia") as HTMLImageElement;
    expect(fallbackAvatar.closest('[data-portrait-fallback="true"]')).toBeTruthy();
    Object.defineProperty(fallbackAvatar, "naturalWidth", { configurable: true, value: 600 });
    Object.defineProperty(fallbackAvatar, "naturalHeight", { configurable: true, value: 900 });
    fireEvent.load(fallbackAvatar);
    const expectedAvatarY = expectedHeadY(568, 0.22, 0.44);
    const avatarSlot = anchorLow.querySelector('[data-side="right"]') as HTMLElement;
    const avatarTail = anchorLow.querySelector("[data-speech-tail]") as HTMLElement;
    const avatarCaretCenterY = Number.parseFloat(avatarSlot.style.top) + 2 + Number.parseFloat(avatarTail.style.top) + 8;
    expect(Math.abs(avatarCaretCenterY - expectedAvatarY)).toBeLessThan(2);
    viewLow.unmount();

    // 4. Narrow avatar-only actors (identical cutoutUrl === avatarUrl AND cutoutUrl: null) use portrait geometry (F-029)
    for (const cutoutUrl of ["/avatars/narrow.png", null]) {
      const avatarOnlySnap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            actors: [
              { playerId: "p1", name: "Claudia", avatarUrl: "/avatars/narrow.png", cutoutUrl, personaKey: "claudia", headRectangle: null },
              SAMPLE_SCENES.influence[0]!.actors[1]!,
            ],
          },
        ],
      };
      const viewAv = render(<HomepageBroadcastStage initialScenes={avatarOnlySnap} />);
      const { bubbleAnchor: avAnchor } = attachGeometry(viewAv.container);
      const avImg = viewAv.getByAltText("Claudia") as HTMLImageElement;
      Object.defineProperty(avImg, "naturalWidth", { configurable: true, value: 600 });
      Object.defineProperty(avImg, "naturalHeight", { configurable: true, value: 900 });
      fireEvent.load(avImg);
      clickStageSide(viewAv.container, "right");
      const avSlot = avAnchor.querySelector('[data-side="right"]') as HTMLElement;
      const avTail = avAnchor.querySelector("[data-speech-tail]") as HTMLElement;
      const avCaretY = Number.parseFloat(avSlot.style.top) + 2 + Number.parseFloat(avTail.style.top) + 8;
      expect(Math.abs(avCaretY - expectedAvatarY)).toBeLessThan(2);
      viewAv.unmount();
    }

    // 5. Cramped desktop (~730px) holds data-bubble-top="true" across BOTH thinking and speaking,
    //    tracks real observed elements on ResizeObserver, remeasures actor-only height changes,
    //    and converges without oscillation at the 920x750 narrow-avatar and 730x580 off-center cutout thresholds (F-028, F-033)
    const observers: Array<{ observed: Set<Element>; cb: () => void }> = [];
    const dispatchResizeFor = (target: Element) => {
      act(() => {
        for (const entry of observers) {
          if (entry.observed.has(target)) entry.cb();
        }
      });
    };
    const prevResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockResizeObserver {
      private entry: { observed: Set<Element>; cb: () => void };
      constructor(cb: ResizeObserverCallback) {
        this.entry = {
          observed: new Set(),
          cb: () => cb([], this as unknown as ResizeObserver),
        };
        observers.push(this.entry);
      }
      observe(el: Element) {
        this.entry.observed.add(el);
      }
      unobserve(el: Element) {
        this.entry.observed.delete(el);
      }
      disconnect() {
        this.entry.observed.clear();
      }
    } as unknown as typeof ResizeObserver;

    try {
      const threeCastCentered: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            actors: [
              SAMPLE_SCENES.influence[0]!.actors[1]!,
              SAMPLE_SCENES.influence[0]!.actors[0]!,
              { playerId: "p3", name: "Iris", avatarUrl: "/avatars/iris.png", cutoutUrl: "/avatars/iris.png", personaKey: "iris" },
            ],
          },
        ],
      };
      const viewCramped = render(<HomepageBroadcastStage initialScenes={threeCastCentered} />);
      const crampedCast = viewCramped.container.querySelector("[data-cast-layer]") as HTMLDivElement;
      const crampedAnchor = viewCramped.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
      const crampedActor = viewCramped.container.querySelector('[data-active="true"]') as HTMLDivElement;
      let width = 730;
      let actorHeight = 426;
      crampedCast.getBoundingClientRect = () =>
        ({ left: 0, top: 64, width, height: 646, right: width, bottom: 710, x: 0, y: 64, toJSON: () => ({}) }) as DOMRect;
      crampedAnchor.getBoundingClientRect = () =>
        ({ left: 20, top: 86, width: width - 40, height: 474, right: width - 20, bottom: 560, x: 20, y: 86, toJSON: () => ({}) }) as DOMRect;
      Object.defineProperty(crampedActor, "offsetWidth", { configurable: true, get: () => 280 });
      Object.defineProperty(crampedActor, "offsetHeight", { configurable: true, get: () => actorHeight });

      const crampedImg = viewCramped.getByAltText("Claudia") as HTMLImageElement;
      Object.defineProperty(crampedImg, "naturalWidth", { configurable: true, value: 800 });
      Object.defineProperty(crampedImg, "naturalHeight", { configurable: true, value: 1400 });
      fireEvent.load(crampedImg);
      expect(viewCramped.container.querySelector('section[data-bubble-below="true"]')).toBeTruthy();

      // Stepping from thinking to speaking keeps below-head placement stable (no below <-> beside actor jump, F-028)
      clickStageSide(viewCramped.container, "right");
      expect(viewCramped.container.querySelector('section[data-bubble-below="true"]')).toBeTruthy();
      expect(crampedAnchor.querySelector('[data-side="below"]')).toBeTruthy();

      // Resizing cast layer to wide (1280px) exits below-head mode; dispatching an actor-only resize event updates caret to 88% headY (F-033)
      width = 1280;
      dispatchResizeFor(crampedCast);
      expect(viewCramped.container.querySelector('section[data-bubble-below="true"]')).toBeNull();
      actorHeight = 568;
      dispatchResizeFor(crampedActor);
      const wideSlot = crampedAnchor.querySelector('[data-side="right"]') as HTMLElement;
      const wideTail = crampedAnchor.querySelector("[data-speech-tail]") as HTMLElement;
      const wideCaretCenterY = Number.parseFloat(wideSlot.style.top) + 2 + Number.parseFloat(wideTail.style.top) + 8;
      // 800x1400 cutout in 280x568 -> renderedH = 280 / (800/1400) = 490, DEFAULT_CUTOUT_HEAD y=0.03, h=0.14
      const expectedWideY = expectedHeadY(490, 0.03, 0.14, 568);
      expect(Math.abs(wideCaretCenterY - expectedWideY)).toBeLessThan(2);
      viewCramped.unmount();

      // 6. Centered narrow-avatar threshold (860x830, 796px anchor, 450x1000 avatar) straddles 220px threshold:
      //    - Changing cast bounds (64/80 -> 78/80) on below-mode toggle must NOT oscillate (F-001, F-033)
      //    - Centered 720px below-bubble (slotOffsetX = 38px) must align BOTH thinking dots and speech caret
      //      directly under the speaker's head after accounting for slotOffsetX and 2px frame border (F-005)
      const narrowAvatarCentered: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            actors: [
              SAMPLE_SCENES.influence[0]!.actors[1]!,
              { playerId: "p1", name: "Claudia", avatarUrl: "/avatars/tall-avatar.png", cutoutUrl: null, personaKey: "claudia", headRectangle: null },
              { playerId: "p3", name: "Iris", avatarUrl: "/avatars/iris.png", cutoutUrl: "/avatars/iris.png", personaKey: "iris" },
            ],
          },
        ],
      };
      const viewThresh = render(<HomepageBroadcastStage initialScenes={narrowAvatarCentered} />);
      const threshStage = viewThresh.container.querySelector("section") as HTMLElement;
      const threshCast = viewThresh.container.querySelector("[data-cast-layer]") as HTMLDivElement;
      const threshAnchor = viewThresh.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
      const threshActor = viewThresh.container.querySelector('[data-active="true"]') as HTMLDivElement;
      threshStage.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 860, height: 830, right: 860, bottom: 830, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      // Reflect real CSS cast inset shift when data-bubble-below toggles (64/80 -> 78/80)
      threshCast.getBoundingClientRect = () => {
        const isBelow = threshStage.getAttribute("data-bubble-below") === "true";
        const top = isBelow ? 78 : 64;
        const height = 830 - top - 80;
        return { left: 0, top, width: 860, height, right: 860, bottom: top + height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      };
      threshAnchor.getBoundingClientRect = () =>
        ({ left: 32, top: 86, width: 796, height: 500, right: 828, bottom: 586, x: 32, y: 86, toJSON: () => ({}) }) as DOMRect;
      Object.defineProperty(threshActor, "offsetWidth", { configurable: true, value: 360 });
      Object.defineProperty(threshActor, "offsetHeight", {
        configurable: true,
        get: () => (threshStage.getAttribute("data-bubble-below") === "true" ? 672 : 645),
      });
      const threshImg = viewThresh.getByAltText("Claudia") as HTMLImageElement;
      Object.defineProperty(threshImg, "naturalWidth", { configurable: true, value: 450 });
      Object.defineProperty(threshImg, "naturalHeight", { configurable: true, value: 1000 });
      fireEvent.load(threshImg);
      expect(threshStage.getAttribute("data-bubble-below")).toBe("true");

      // Dispatch cast + actor ResizeObserver callbacks after inset shift: must remain stably in below mode
      dispatchResizeFor(threshCast);
      dispatchResizeFor(threshActor);
      expect(threshStage.getAttribute("data-bubble-below")).toBe("true");
      dispatchResizeFor(threshCast);
      expect(threshStage.getAttribute("data-bubble-below")).toBe("true");

      // F-005: anchorWidth = 796, centered below slot max-width = 720 -> slotOffsetX = (796 - 720) / 2 = 38px.
      // Centered actor is at x = 860 * 0.5 = 430 -> anchor-relative headX = 430 - 32 = 398 -> local headX = 398 - 38 = 360px.
      const expectedSlotOffsetX = (796 - 720) / 2;
      const expectedAnchorHeadX = 860 * 0.5 - 32;
      const threshSlotThinking = threshAnchor.querySelector('[data-side="below"]') as HTMLElement;
      const thoughtSpotX = Number.parseFloat(threshSlotThinking.style.getPropertyValue("--spot-x"));
      expect(Math.abs(expectedSlotOffsetX + thoughtSpotX - expectedAnchorHeadX)).toBeLessThan(1.5);

      // Step to speaking: HouseSpeechFrame caret center is slotOffsetX + 2 (border) + left + 8 (half 16px caret)
      clickStageSide(viewThresh.container, "right");
      const threshSpeechTail = threshAnchor.querySelector("[data-speech-tail]") as HTMLElement;
      const caretCenterInAnchor =
        expectedSlotOffsetX + 2 + Number.parseFloat(threshSpeechTail.style.left) + 8;
      expect(Math.abs(caretCenterInAnchor - expectedAnchorHeadX)).toBeLessThan(1.5);
      viewThresh.unmount();

      // 6b. Exact F-001 / F-006 threshold scenario: 748x763 viewport -> 694px stage (after 69px header),
      //     centered thinking speaker, 1:2 cutout with head width 0.28 and uncapped rendered width (< 280px).
      //     Under the old cast-dependent calculation, toggling 64/80 (castH=550) -> 78/80 (castH=536) crossed 220px
      //     (219.67px < 220 < 220.68px). The stage-invariant calculation must stay stably in below mode.
      const f001Snap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            actors: [
              SAMPLE_SCENES.influence[0]!.actors[1]!,
              {
                ...SAMPLE_SCENES.influence[0]!.actors[0]!,
                headRectangle: { x: 0.36, y: 0.04, width: 0.28, height: 0.14 },
              },
              { playerId: "p3", name: "Iris", avatarUrl: "/avatars/iris.png", cutoutUrl: "/avatars/iris.png", personaKey: "iris" },
            ],
          },
        ],
      };
      const viewF001 = render(<HomepageBroadcastStage initialScenes={f001Snap} />);
      const f001Stage = viewF001.container.querySelector("section") as HTMLElement;
      const f001Cast = viewF001.container.querySelector("[data-cast-layer]") as HTMLDivElement;
      const f001Anchor = viewF001.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
      const f001Actor = viewF001.container.querySelector('[data-active="true"]') as HTMLDivElement;
      const f001StageH = 694; // 763px viewport minus 69px header
      const f001AnchorLeft = 22.44;
      const f001AnchorW = 748 - f001AnchorLeft * 2;
      // Independently confirm the fixture straddles 220px under the old cast-dependent math (F-006)
      const oldBesideRoom =
        f001AnchorW - ((748 * 0.5 - f001AnchorLeft) + 0.28 * ((f001StageH - 64 - 80) * 0.94 * 0.5) * 1.06 * 0.52 + 80) - 12;
      const oldBelowRoom =
        f001AnchorW - ((748 * 0.5 - f001AnchorLeft) + 0.28 * ((f001StageH - 78 - 80) * 0.94 * 0.5) * 1.06 * 0.52 + 80) - 12;
      expect(oldBesideRoom).toBeLessThan(220);
      expect(oldBelowRoom).toBeGreaterThanOrEqual(220);

      f001Stage.getBoundingClientRect = () =>
        ({ left: 0, top: 69, width: 748, height: f001StageH, right: 748, bottom: 763, x: 0, y: 69, toJSON: () => ({}) }) as DOMRect;
      f001Cast.getBoundingClientRect = () => {
        const isBelow = f001Stage.getAttribute("data-bubble-below") === "true";
        const top = isBelow ? 78 : 64;
        const height = f001StageH - top - 80;
        return { left: 0, top: 69 + top, width: 748, height, right: 748, bottom: 69 + top + height, x: 0, y: 69 + top, toJSON: () => ({}) } as DOMRect;
      };
      f001Anchor.getBoundingClientRect = () =>
        ({ left: f001AnchorLeft, top: 155, width: f001AnchorW, height: 440, right: 748 - f001AnchorLeft, bottom: 595, x: f001AnchorLeft, y: 155, toJSON: () => ({}) }) as DOMRect;
      Object.defineProperty(f001Actor, "offsetWidth", { configurable: true, value: 280 });
      Object.defineProperty(f001Actor, "offsetHeight", {
        configurable: true,
        get: () => (f001Stage.getAttribute("data-bubble-below") === "true" ? f001StageH - 78 - 80 : Math.round((f001StageH - 64 - 80) * 0.94)),
      });
      const f001Img = viewF001.getByAltText("Claudia") as HTMLImageElement;
      Object.defineProperty(f001Img, "naturalWidth", { configurable: true, value: 500 });
      Object.defineProperty(f001Img, "naturalHeight", { configurable: true, value: 1000 });
      fireEvent.load(f001Img);
      expect(f001Stage.getAttribute("data-bubble-below")).toBe("true");
      // Assert after EVERY individual callback so paired callbacks cannot hide below <-> beside oscillation (F-006)
      for (let i = 0; i < 4; i++) {
        dispatchResizeFor(f001Cast);
        expect(f001Stage.getAttribute("data-bubble-below")).toBe("true");
        dispatchResizeFor(f001Actor);
        expect(f001Stage.getAttribute("data-bubble-below")).toBe("true");
      }
      viewF001.unmount();

      // 7. Off-center headRectangle cutout (660x660 stage, slot 40%, 400x1000 cutout, x=0.52, width=0.32)
      //    must also stay stably in below mode when cast insets & actor height change (F-033)
      const offCenterFourCast: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            actors: [
              SAMPLE_SCENES.influence[0]!.actors[1]!,
              {
                ...SAMPLE_SCENES.influence[0]!.actors[0]!,
                headRectangle: { x: 0.52, y: 0.04, width: 0.32, height: 0.16 },
              },
              { playerId: "p3", name: "Iris", avatarUrl: "/avatars/iris.png", cutoutUrl: "/avatars/iris.png", personaKey: "iris" },
              { playerId: "p4", name: "Nora", avatarUrl: "/avatars/nora.png", cutoutUrl: "/avatars/nora.png", personaKey: "nora" },
            ],
          },
        ],
      };
      const viewOffCenter = render(<HomepageBroadcastStage initialScenes={offCenterFourCast} />);
      const offStage = viewOffCenter.container.querySelector("section") as HTMLElement;
      const offCast = viewOffCenter.container.querySelector("[data-cast-layer]") as HTMLDivElement;
      const offAnchor = viewOffCenter.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
      const offActor = viewOffCenter.container.querySelector('[data-active="true"]') as HTMLDivElement;
      offStage.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 660, height: 660, right: 660, bottom: 660, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      offCast.getBoundingClientRect = () => {
        const isBelow = offStage.getAttribute("data-bubble-below") === "true";
        const top = isBelow ? 78 : 64;
        const height = 660 - top - 80;
        return { left: 0, top, width: 660, height, right: 660, bottom: top + height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
      };
      offAnchor.getBoundingClientRect = () =>
        ({ left: 22, top: 86, width: 616, height: 416, right: 638, bottom: 502, x: 22, y: 86, toJSON: () => ({}) }) as DOMRect;
      Object.defineProperty(offActor, "offsetWidth", { configurable: true, value: 280 });
      Object.defineProperty(offActor, "offsetHeight", {
        configurable: true,
        get: () => (offStage.getAttribute("data-bubble-below") === "true" ? 502 : 485),
      });
      const offImg = viewOffCenter.getByAltText("Claudia") as HTMLImageElement;
      Object.defineProperty(offImg, "naturalWidth", { configurable: true, value: 400 });
      Object.defineProperty(offImg, "naturalHeight", { configurable: true, value: 1000 });
      fireEvent.load(offImg);
      expect(offStage.getAttribute("data-bubble-below")).toBe("true");

      dispatchResizeFor(offCast);
      dispatchResizeFor(offActor);
      expect(offStage.getAttribute("data-bubble-below")).toBe("true");
      dispatchResizeFor(offCast);
      expect(offStage.getAttribute("data-bubble-below")).toBe("true");
    } finally {
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });

  test("renders mobile head bubble below top-pinned heads with upward caret/dots and head clearance (F-023)", () => {
    const prevMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width: 720px"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    try {
      const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);
      expect(view.container.querySelector('section[data-bubble-below="true"]')).toBeTruthy();
      const bubbleAnchor = view.container.querySelector("[data-bubble-anchor]") as HTMLElement;
      expect(bubbleAnchor).toBeTruthy();
      expect(bubbleAnchor.style.getPropertyValue("--below-head-clearance")).toMatch(/^\d+px$/);
      const thinkingEl = bubbleAnchor.querySelector("[data-in-scene-thinking]");
      expect(thinkingEl).toBeTruthy();
      expect(bubbleAnchor.querySelector('[data-side="below"]')).toBeTruthy();
      // Top bar precedes bubble anchor in DOM order inside the HUD flex column
      const topBar = view.getByRole("heading", { level: 1 }).closest("div")!;
      expect(Boolean(topBar.compareDocumentPosition(bubbleAnchor) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

      // Step to speaking sub-phase: upward-pointing speech caret renders on the top edge of the bubble
      clickStageSide(view.container, "right");
      expect(bubbleAnchor.querySelector("[data-speech-bubble]")).toBeTruthy();
      const tailEl = bubbleAnchor.querySelector("[data-speech-tail]") as HTMLElement;
      expect(tailEl).toBeTruthy();
      expect(tailEl.style.top).toBe("-8px");
      expect(tailEl.style.borderTopWidth).toBe("2px");
      expect(tailEl.style.borderLeftWidth).toBe("2px");
      view.unmount();

      // Verify HomepageHero mounts the sticky AI bar as the trailing child of <main> (after below-the-fold sections)
      // and publishes its measured height onto --ai-dock-height so playback controls clear saved drafts & safe area (F-003)
      const prevResizeObserver = globalThis.ResizeObserver;
      let dockObserverCb: (() => void) | null = null;
      const stageObservers: Array<{ observed: Set<Element>; cb: () => void }> = [];
      globalThis.ResizeObserver = class MockDockResizeObserver {
        private entry: { observed: Set<Element>; cb: () => void };
        constructor(cb: ResizeObserverCallback) {
          this.entry = {
            observed: new Set(),
            cb: () => cb([], this as unknown as ResizeObserver),
          };
          stageObservers.push(this.entry);
        }
        observe(el: Element) {
          this.entry.observed.add(el);
          if (!dockObserverCb && el.querySelector("#home-character-idea")) {
            dockObserverCb = this.entry.cb;
          }
        }
        unobserve(el: Element) {
          this.entry.observed.delete(el);
        }
        disconnect() {
          this.entry.observed.clear();
        }
      } as unknown as typeof ResizeObserver;

      try {
        const fullHome = render(
          <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
            <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: false })}>
              <HomepageHero initialScenes={SAMPLE_SCENES} recentUpdates={[]} />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>,
        );
        const mainEl = fullHome.container.querySelector("main")!;
        const gamesSection = fullHome.getByLabelText("Games at The House");
        const aiInput = fullHome.getByLabelText("Make your contestant");
        expect(Boolean(gamesSection.compareDocumentPosition(aiInput) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
        expect(mainEl.lastElementChild?.contains(aiInput)).toBe(true);

        const dockEl = mainEl.lastElementChild as HTMLElement;
        let mockDockHeight = 128; // e.g., composer + saved draft pill + safe-area inset
        dockEl.getBoundingClientRect = () =>
          ({ left: 0, top: 716, width: 390, height: mockDockHeight, right: 390, bottom: 844, x: 0, y: 716, toJSON: () => ({}) }) as DOMRect;
        const prevInnerWidth = window.innerWidth;
        const prevInnerHeight = window.innerHeight;
        Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
        Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
        act(() => {
          dockObserverCb?.();
        });
        expect(mainEl.style.getPropertyValue("--ai-dock-height")).toBe("128px");
        expect(mainEl.getAttribute("data-dock-flow")).toBeNull();

        mockDockHeight = 156; // multiline expansion on tall mobile still fits sticky
        act(() => {
          dockObserverCb?.();
        });
        expect(mainEl.style.getPropertyValue("--ai-dock-height")).toBe("156px");
        expect(mainEl.getAttribute("data-dock-flow")).toBeNull();

        // F-008 & F-012: Landscape phone (844x390) with expanded 164px dock switches dock to static document flow
        // so playback controls and Ideas popover are never obscured by a sticky composer or pushed above y=0.
        // F-013: Only scroll the dock into view when a control inside the dock holds keyboard focus.
        const scrollCalls: Array<{ top: number; behavior?: string }> = [];
        const prevScrollTo = window.scrollTo;
        window.scrollTo = ((arg: ScrollToOptions | number) => {
          if (typeof arg === "object" && arg !== null) {
            scrollCalls.push({ top: arg.top ?? 0, behavior: arg.behavior });
          }
        }) as unknown as typeof window.scrollTo;
        try {
          Object.defineProperty(window, "innerWidth", { configurable: true, value: 844 });
          Object.defineProperty(window, "innerHeight", { configurable: true, value: 390 });
          mockDockHeight = 164;
          let mockDockTop = 1383;
          dockEl.getBoundingClientRect = () =>
            ({ left: 0, top: mockDockTop, width: 844, height: mockDockHeight, right: 844, bottom: mockDockTop + mockDockHeight, x: 0, y: mockDockTop, toJSON: () => ({}) }) as DOMRect;
          // Unfocused transition must NOT scroll the page
          (document.activeElement as HTMLElement | null)?.blur?.();
          act(() => {
            dockObserverCb?.();
          });
          expect(mainEl.getAttribute("data-dock-flow")).toBe("static");
          expect(scrollCalls.length).toBe(0);

          // Expanding back to normal desktop height restores sticky docking
          Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
          Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
          mockDockHeight = 82;
          mockDockTop = 818;
          act(() => {
            dockObserverCb?.();
          });
          expect(mainEl.getAttribute("data-dock-flow")).toBeNull();

          // Focused transition at 844x600 with 144px consent banner (usableBottom = 456) scrolls the offscreen
          // composer back into view above the consent banner (F-013)
          document.documentElement.style.setProperty("--consent-banner-height", "144px");
          Object.defineProperty(window, "innerWidth", { configurable: true, value: 844 });
          Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
          mockDockHeight = 164;
          mockDockTop = 1383;
          aiInput.focus();
          act(() => {
            dockObserverCb?.();
          });
          expect(mainEl.getAttribute("data-dock-flow")).toBe("static");
          expect(scrollCalls.length).toBe(1);
          // bottom = 1383 + 164 = 1547; usableBottom = 600 - 144 = 456 -> targetTop = 1547 - 456 + 12 = 1103
          expect(scrollCalls[0]!.top).toBe(1103);

          // F-015: Opening Ideas while ALREADY in static flow with a visible first option must preserve
          // data-dock-flow="static" and NOT trigger a spurious scrollTo.
          const ideasBtn = fullHome.getByRole("button", { name: "Ideas" });
          fireEvent.click(ideasBtn);
          expect(mainEl.getAttribute("data-dock-flow")).toBe("static");
          expect(fullHome.getByRole("dialog", { name: "Character ideas" })).toBeTruthy();
          expect(scrollCalls.length).toBe(1);
          fireEvent.click(fullHome.getByRole("button", { name: "Close ideas" }));

          // F-016 & F-017: Opening inline Ideas AND tabbing across rows in static flow must scroll
          // obscured options cleanly above the consent banner (and back down if Shift+Tab hits an above-viewport option),
          // while leaving already-visible options un-scrolled.
          const prevGetBoundingClientRect = Element.prototype.getBoundingClientRect;
          let optionRectsByIndex: Record<number, { top: number; bottom: number }> = {
            0: { top: 380, bottom: 440 },
            1: { top: 100, bottom: 160 },
            4: { top: 438, bottom: 510 },
          };
          Element.prototype.getBoundingClientRect = function patchedRect() {
            if (this.tagName === "BUTTON" && this.hasAttribute("aria-pressed") && this.closest('[role="dialog"]')) {
              const all = Array.from(this.closest('[role="dialog"]')!.querySelectorAll('button[aria-pressed]'));
              const idx = all.indexOf(this);
              const bounds = optionRectsByIndex[idx];
              if (bounds) {
                return { left: 20, top: bounds.top, width: 340, height: bounds.bottom - bounds.top, right: 360, bottom: bounds.bottom, x: 20, y: bounds.top, toJSON: () => ({}) } as DOMRect;
              }
            }
            return prevGetBoundingClientRect.call(this);
          };
          try {
            Object.defineProperty(window, "innerHeight", { configurable: true, value: 510 });
            act(() => {
              window.dispatchEvent(new Event("resize"));
            });
            fireEvent.click(ideasBtn);
            expect(scrollCalls.length).toBe(2);
            // First option at 380..440 vs usableBottom = 510 - 144 = 366 -> delta = 440 - 366 + 12 = 86
            expect(scrollCalls[1]!.top).toBe(86);

            const optionBtns = Array.from(
              fullHome.getByRole("dialog", { name: "Character ideas" }).querySelectorAll("button[aria-pressed]"),
            ) as HTMLElement[];
            // Focusing already-visible option #1 (100..160) must NOT scroll
            fireEvent.focus(optionBtns[1]!);
            expect(scrollCalls.length).toBe(2);

            // Tabbing to row-3 option #4 obscured behind consent banner (438..510) scrolls it into view
            fireEvent.focus(optionBtns[4]!);
            expect(scrollCalls.length).toBe(3);
            expect(scrollCalls[2]!.top).toBe(510 - 366 + 12);

            // Shift+Tabbing back to an above-viewport option (-40..20) scrolls upward cleanly
            optionRectsByIndex = { ...optionRectsByIndex, 0: { top: -40, bottom: 20 } };
            const prevScrollY = window.scrollY;
            Object.defineProperty(window, "scrollY", { configurable: true, value: 200 });
            fireEvent.focus(optionBtns[0]!);
            expect(scrollCalls.length).toBe(4);
            expect(scrollCalls[3]!.top).toBe(200 - 40 - 12);
            Object.defineProperty(window, "scrollY", { configurable: true, value: prevScrollY });

            // F-018: Forward Tab out of the Ideas dialog onto composer controls (trigger, textarea, submit)
            // obscured behind the consent banner also scrolls each focused control into view.
            const submitBtn = fullHome.getByRole("button", { name: "Create contestant" });
            const origTriggerRect = ideasBtn.getBoundingClientRect;
            const origInputRect = aiInput.getBoundingClientRect;
            const origSubmitRect = submitBtn.getBoundingClientRect;
            ideasBtn.getBoundingClientRect = () =>
              ({ left: 16, top: 389, width: 80, height: 38, right: 96, bottom: 427, x: 16, y: 389, toJSON: () => ({}) }) as DOMRect;
            aiInput.getBoundingClientRect = () =>
              ({ left: 106, top: 389, width: 500, height: 38, right: 606, bottom: 427, x: 106, y: 389, toJSON: () => ({}) }) as DOMRect;
            submitBtn.getBoundingClientRect = () =>
              ({ left: 616, top: 389, width: 38, height: 38, right: 654, bottom: 427, x: 616, y: 389, toJSON: () => ({}) }) as DOMRect;
            try {
              fireEvent.focus(ideasBtn);
              expect(scrollCalls.length).toBe(5);
              expect(scrollCalls[4]!.top).toBe(427 - 366 + 12);
              fireEvent.focus(aiInput);
              expect(scrollCalls.length).toBe(6);
              expect(scrollCalls[5]!.top).toBe(427 - 366 + 12);
              fireEvent.focus(submitBtn);
              expect(scrollCalls.length).toBe(7);
              expect(scrollCalls[6]!.top).toBe(427 - 366 + 12);
            } finally {
              ideasBtn.getBoundingClientRect = origTriggerRect;
              aiInput.getBoundingClientRect = origInputRect;
              submitBtn.getBoundingClientRect = origSubmitRect;
            }

            fireEvent.click(fullHome.getByRole("button", { name: "Close ideas" }));
          } finally {
            Element.prototype.getBoundingClientRect = prevGetBoundingClientRect;
          }

          // F-022: Reverse-tabbing focus out of the Ideas popover onto a link outside the composer
          // (no-draft Connect MCP link) closes Ideas without stealing focus from the destination.
          fireEvent.click(ideasBtn);
          expect(fullHome.getByRole("dialog", { name: "Character ideas" })).toBeTruthy();
          const mcpLink = fullHome.getByRole("link", { name: "Connect MCP" });
          act(() => {
            mcpLink.focus();
          });
          expect(fullHome.queryByRole("dialog", { name: "Character ideas" })).toBeNull();
          expect(document.activeElement).toBe(mcpLink);

          // F-022 with saved draft: focusing the Continue draft link closes Ideas without stealing focus.
          window.sessionStorage.setItem(
            "influence:agent-editor:4:anonymous:create",
            JSON.stringify({
              version: 4,
              savedAt: "2026-12-23T00:00:00.000Z",
              current: { name: "Nova", personality: "Sharp tactician" },
            }),
          );
          try {
            const draftHome = render(
              <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
                <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: false })}>
                  <HomepageHero initialScenes={SAMPLE_SCENES} recentUpdates={[]} />
                </InfluenceAuthContext.Provider>
              </RuntimeConfigProvider>,
            );
            const draftIdeasBtn = draftHome.container.querySelector('button[aria-label="Ideas"]') as HTMLElement;
            fireEvent.click(draftIdeasBtn);
            expect(draftHome.container.querySelector('[role="dialog"][aria-label="Character ideas"]')).toBeTruthy();
            const draftLink = draftHome.container.querySelector("[data-home-draft-pill] a") as HTMLElement;
            act(() => {
              draftLink.focus();
            });
            expect(draftHome.container.querySelector('[role="dialog"][aria-label="Character ideas"]')).toBeNull();
            expect(document.activeElement).toBe(draftLink);
            draftHome.unmount();
          } finally {
            window.sessionStorage.removeItem("influence:agent-editor:4:anonymous:create");
          }

          // F-019: Compact boundaries (375x534 and 375x558 with 171px consent banner and 82px dock)
          // switch to static flow (< 69 + 292 + 82 + 8 = 451px); sticky resumes once 292px HUD fits (>= 622px).
          document.documentElement.style.setProperty("--consent-banner-height", "171px");
          Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
          Object.defineProperty(window, "innerHeight", { configurable: true, value: 558 });
          mockDockHeight = 82;
          act(() => {
            window.dispatchEvent(new Event("resize"));
          });
          expect(mainEl.getAttribute("data-dock-flow")).toBe("static");

          // F-020: Multiline growth of an already-focused textarea in static flow rechecks visibility
          // and scrolls it back above the consent banner when its bottom grows behind the banner.
          aiInput.focus();
          const origGrowthRect = aiInput.getBoundingClientRect;
          aiInput.getBoundingClientRect = () =>
            ({ left: 16, top: 320, width: 320, height: 120, right: 336, bottom: 440, x: 16, y: 320, toJSON: () => ({}) }) as DOMRect;
          try {
            fireEvent.input(aiInput, { target: { value: "Line 1\nLine 2\nLine 3\nLine 4" } });
            // usableBottom = 558 - 171 = 387; bottom = 440 -> delta = 440 - 387 + 12 = 65
            expect(scrollCalls.length).toBe(8);
            expect(scrollCalls[7]!.top).toBe(65);
          } finally {
            aiInput.getBoundingClientRect = origGrowthRect;
          }
          document.documentElement.style.removeProperty("--consent-banner-height");

          // F-021: In sticky mode, focusing a below-the-fold link obscured behind the sticky dock
          // (e.g. Watch link in Games section at y=830..854 on 1440x900 with 82px dock -> usableBottom = 818)
          // scrolls it cleanly above the sticky dock and publishes root scroll-padding-bottom.
          Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
          Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
          mockDockHeight = 82;
          act(() => {
            window.dispatchEvent(new Event("resize"));
          });
          expect(mainEl.getAttribute("data-dock-flow")).toBeNull();
          expect(document.documentElement.style.scrollPaddingBottom).toBe("98px");
          const gameLink = gamesSection.querySelector("a") as HTMLElement;
          const origLinkRect = gameLink.getBoundingClientRect;
          let linkBounds = { top: 830, bottom: 854 };
          gameLink.getBoundingClientRect = () =>
            ({ left: 40, top: linkBounds.top, width: 80, height: linkBounds.bottom - linkBounds.top, right: 120, bottom: linkBounds.bottom, x: 40, y: linkBounds.top, toJSON: () => ({}) }) as DOMRect;
          try {
            gameLink.focus();
            expect(scrollCalls.length).toBe(9);
            // bottom = 854, usableBottom = 900 - 82 = 818 -> delta = 854 - 818 + 12 = 48
            expect(scrollCalls[8]!.top).toBe(48);

            // Already-visible focused link causes ZERO scroll during a sticky-to-sticky resize
            linkBounds = { top: 200, bottom: 224 };
            Object.defineProperty(window, "innerHeight", { configurable: true, value: 860 });
            act(() => {
              window.dispatchEvent(new Event("resize"));
            });
            expect(scrollCalls.length).toBe(9);

            // Shrinking viewport while link remains focused (no new focusin) so sticky dock covers it
            // (720 - 82 = 638 usableBottom, link at 660..684) rechecks and scrolls it clear (F-021)
            linkBounds = { top: 660, bottom: 684 };
            Object.defineProperty(window, "innerHeight", { configurable: true, value: 720 });
            act(() => {
              window.dispatchEvent(new Event("resize"));
            });
            expect(scrollCalls.length).toBe(10);
            expect(scrollCalls[9]!.top).toBe(684 - 638 + 12);
          } finally {
            gameLink.getBoundingClientRect = origLinkRect;
          }

          // F-014: Resizing across the 520px CSS breakpoint (844x530 -> 844x510, no consent banner)
          // must also trigger static flow AND restore scroll for the focused textarea.
          Object.defineProperty(window, "innerWidth", { configurable: true, value: 844 });
          Object.defineProperty(window, "innerHeight", { configurable: true, value: 530 });
          mockDockHeight = 82;
          mockDockTop = 448;
          act(() => {
            window.dispatchEvent(new Event("resize"));
          });
          expect(mainEl.getAttribute("data-dock-flow")).toBeNull();

          Object.defineProperty(window, "innerHeight", { configurable: true, value: 510 });
          mockDockTop = 1403;
          aiInput.focus();
          act(() => {
            window.dispatchEvent(new Event("resize"));
          });
          expect(mainEl.getAttribute("data-dock-flow")).toBe("static");
          expect(scrollCalls.length).toBe(11);
          // bottom = 1403 + 82 = 1485; usableBottom = 510 -> targetTop = 1485 - 510 + 12 = 987
          expect(scrollCalls[10]!.top).toBe(987);

          // F-024: While ALREADY in static flow (510px), a consent banner appearing (144px -> usableBottom = 366)
          // or viewport shrinking obscures the focused textarea (ending at 427px) and must restore its visibility.
          const origStaticInputRect = aiInput.getBoundingClientRect;
          aiInput.getBoundingClientRect = () =>
            ({ left: 106, top: 389, width: 500, height: 38, right: 606, bottom: 427, x: 106, y: 389, toJSON: () => ({}) }) as DOMRect;
          try {
            document.documentElement.style.setProperty("--consent-banner-height", "144px");
            act(() => {
              window.dispatchEvent(new Event("resize"));
            });
            expect(scrollCalls.length).toBe(12);
            // bottom = 427, usableBottom = 510 - 144 = 366 -> delta = 427 - 366 + 12 = 73
            expect(scrollCalls[11]!.top).toBe(73);

            // Further viewport shrink (510 -> 460 -> usableBottom = 316) also rechecks the focused textarea
            Object.defineProperty(window, "innerHeight", { configurable: true, value: 460 });
            act(() => {
              window.dispatchEvent(new Event("resize"));
            });
            expect(scrollCalls.length).toBe(13);
            expect(scrollCalls[12]!.top).toBe(427 - 316 + 12);
            document.documentElement.style.removeProperty("--consent-banner-height");

            // F-025: Width-only responsive reflow in static flow (720x510 -> 721x510, no consent banner)
            // pushing a focused playback control below the viewport scrolls it back into view, while
            // unchanged dimensions cause zero incidental scrolling.
            const watchLink = fullHome.container.querySelector("section a") as HTMLElement;
            const origWatchRect = watchLink.getBoundingClientRect;
            let watchBounds = { top: 430, bottom: 466 };
            watchLink.getBoundingClientRect = () =>
              ({ left: 260, top: watchBounds.top, width: 90, height: 36, right: 350, bottom: watchBounds.bottom, x: 260, y: watchBounds.top, toJSON: () => ({}) }) as DOMRect;
            try {
              Object.defineProperty(window, "innerWidth", { configurable: true, value: 720 });
              Object.defineProperty(window, "innerHeight", { configurable: true, value: 510 });
              act(() => {
                window.dispatchEvent(new Event("resize"));
              });
              watchLink.focus();
              expect(scrollCalls.length).toBe(13);

              // Crossing 720 -> 721 widens to desktop 580px min stage height, pushing Watch to 590..626
              watchBounds = { top: 590, bottom: 626 };
              Object.defineProperty(window, "innerWidth", { configurable: true, value: 721 });
              act(() => {
                window.dispatchEvent(new Event("resize"));
              });
              expect(scrollCalls.length).toBe(14);
              expect(scrollCalls[13]!.top).toBe(626 - 510 + 12);

              // Unchanged dimensions (721x510) keep Watch outside the viewport and still do NOT trigger
              // incidental scrolling on ordinary re-sync (proves viewport-gated restoration, F-028)
              act(() => {
                dockObserverCb?.();
              });
              expect(scrollCalls.length).toBe(14);

              // F-026: Intermediate tablet width (750x530 with 100px consent and 86px dock -> 263px HUD
              // < 300px stacked-footer threshold) stays in static flow so thinking bubbles never hit footer.
              document.documentElement.style.setProperty("--consent-banner-height", "100px");
              Object.defineProperty(window, "innerWidth", { configurable: true, value: 750 });
              Object.defineProperty(window, "innerHeight", { configurable: true, value: 530 });
              mockDockHeight = 86;
              act(() => {
                window.dispatchEvent(new Event("resize"));
              });
              expect(mainEl.getAttribute("data-dock-flow")).toBe("static");

              // F-027: Dock growth forcing sticky -> static without viewport changes still scrolls
              // a focused non-dock control back above the consent banner.
              document.documentElement.style.setProperty("--consent-banner-height", "96px");
              Object.defineProperty(window, "innerWidth", { configurable: true, value: 750 });
              Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
              mockDockHeight = 82;
              watchBounds = { top: 200, bottom: 236 };
              act(() => {
                window.dispatchEvent(new Event("resize"));
              });
              expect(mainEl.getAttribute("data-dock-flow")).toBeNull();
              const callsBeforeDockGrowth = scrollCalls.length;
              mockDockHeight = 160;
              watchBounds = { top: 530, bottom: 566 };
              act(() => {
                dockObserverCb?.();
              });
              expect(mainEl.getAttribute("data-dock-flow")).toBe("static");
              expect(scrollCalls.length).toBe(callsBeforeDockGrowth + 1);
              expect(scrollCalls[callsBeforeDockGrowth]!.top).toBe(566 - (600 - 96) + 12);
              document.documentElement.style.removeProperty("--consent-banner-height");
            } finally {
              watchLink.getBoundingClientRect = origWatchRect;
            }
          } finally {
            aiInput.getBoundingClientRect = origStaticInputRect;
          }
        } finally {
          window.scrollTo = prevScrollTo;
        }

        Object.defineProperty(window, "innerWidth", { configurable: true, value: prevInnerWidth });
        Object.defineProperty(window, "innerHeight", { configurable: true, value: prevInnerHeight });
        fullHome.unmount();

        // F-002: Square 1:1 avatar on a short 390x600 mobile viewport (and with open consent banner)
        // scales down via --below-actor-scale so neither the bubble nor upward thought dots/speech caret
        // ever cover the speaker's face, while staying strictly above the footer.
        const squareAvatarSnap: PublicHomepageScenesSnapshot = {
          ...SAMPLE_SCENES,
          influence: [
            {
              ...SAMPLE_SCENES.influence[0]!,
              actors: [
                {
                  playerId: "p1",
                  name: "Claudia",
                  avatarUrl: "/avatars/square.png",
                  cutoutUrl: null,
                  personaKey: "claudia",
                  headRectangle: null,
                },
                SAMPLE_SCENES.influence[0]!.actors[1]!,
              ],
            },
          ],
        };
        const viewSq = render(<HomepageBroadcastStage initialScenes={squareAvatarSnap} />);
        const sqStage = viewSq.container.querySelector("section") as HTMLElement;
        const sqCast = viewSq.container.querySelector("[data-cast-layer]") as HTMLDivElement;
        const sqAnchor = viewSq.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
        const sqActor = viewSq.container.querySelector('[data-active="true"]') as HTMLDivElement;
        let sqAnchorHeight = 326; // Start before dock growth (scale = 1)
        sqStage.getBoundingClientRect = () =>
          ({ left: 0, top: 0, width: 390, height: 531, right: 390, bottom: 531, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
        sqCast.getBoundingClientRect = () =>
          ({ left: 0, top: 96, width: 390, height: 357, right: 390, bottom: 453, x: 0, y: 96, toJSON: () => ({}) }) as DOMRect;
        sqAnchor.getBoundingClientRect = () =>
          ({ left: 16, top: 128, width: 358, height: sqAnchorHeight, right: 374, bottom: 128 + sqAnchorHeight, x: 16, y: 128, toJSON: () => ({}) }) as DOMRect;
        Object.defineProperty(sqActor, "offsetWidth", { configurable: true, value: 304 });
        Object.defineProperty(sqActor, "offsetHeight", { configurable: true, value: 357 });
        const sqImg = viewSq.getByAltText("Claudia") as HTMLImageElement;
        Object.defineProperty(sqImg, "naturalWidth", { configurable: true, value: 1000 });
        Object.defineProperty(sqImg, "naturalHeight", { configurable: true, value: 1000 });
        fireEvent.load(sqImg);
        expect(sqActor.getAttribute("data-below-pin-top")).toBe("true");
        expect(sqStage.getAttribute("data-below-pin-top")).toBeNull();
        expect(Number.parseFloat(sqCast.style.getPropertyValue("--below-actor-scale"))).toBe(1);
        // F-006: Centered origin + translateY = (renderedH * scale - boxH) / 2 = (304 * 1 - 357) / 2 = -26.5px
        expect(Number.parseFloat(sqCast.style.getPropertyValue("--below-actor-translate-y"))).toBeCloseTo(-26.5, 2);

        // Simulate dock growth shrinking anchorHeight from 326 -> 290 while thinking stays active (F-002):
        // --below-actor-scale and --below-head-clearance update together on the same tick.
        sqAnchorHeight = 290;
        act(() => {
          for (const entry of stageObservers) {
            if (entry.observed.has(sqAnchor)) entry.cb();
          }
        });

        const scaleThinking = Number.parseFloat(sqCast.style.getPropertyValue("--below-actor-scale"));
        expect(scaleThinking).toBeGreaterThan(0.28);
        expect(scaleThinking).toBeLessThan(1);
        const translateYThinking = Number.parseFloat(sqCast.style.getPropertyValue("--below-actor-translate-y"));
        // Verify centered origin + translateY places image top flush at cast top (0) and chin at scaledChinScreenY (F-006)
        expect(translateYThinking).toBeCloseTo((304 * scaleThinking - 357) / 2, 1);
        const scaledChinScreenY = 96 + (0.22 + 0.44) * 304 * scaleThinking;
        const thinkingClearance = Number.parseFloat(sqAnchor.style.getPropertyValue("--below-head-clearance"));
        const thinkingBubbleTopY = 128 + thinkingClearance;
        // Upward thought dots span 37px above the bubble border; their top must stay strictly below the chin
        expect(thinkingBubbleTopY - 37).toBeGreaterThanOrEqual(scaledChinScreenY);
        // Remaining anchor height stays >= 96px + 10px bottom breathing room (strictly above footer at 418)
        expect(418 - thinkingBubbleTopY).toBeGreaterThanOrEqual(106);

        // Stepping to speaking holds the exact same portrait scale and keeps the 8px speech caret below the chin
        clickStageSide(viewSq.container, "right");
        const scaleSpeaking = Number.parseFloat(sqCast.style.getPropertyValue("--below-actor-scale"));
        expect(scaleSpeaking).toBeCloseTo(scaleThinking, 3);
        const speechClearance = Number.parseFloat(sqAnchor.style.getPropertyValue("--below-head-clearance"));
        const speechBubbleTopY = 128 + speechClearance;
        expect(speechBubbleTopY - 8).toBeGreaterThanOrEqual(scaledChinScreenY);
        expect(418 - speechBubbleTopY).toBeGreaterThanOrEqual(106);
        viewSq.unmount();

        // Full-body cutouts on mobile (390x844, including 2:3 wider cutout where imgTop > 0) stay center-framed
        // (no data-below-pin-top) for symmetric 2.5D depth zoom, and bubble clearance accounts for centered imgTop
        // so the bubble sits cleanly below the speaker's chin.
        const twoCutoutSnap: PublicHomepageScenesSnapshot = {
          ...SAMPLE_SCENES,
          influence: [
            {
              ...SAMPLE_SCENES.influence[0]!,
              actors: [
                SAMPLE_SCENES.influence[0]!.actors[0]!,
                {
                  playerId: "p2",
                  name: "Milo",
                  avatarUrl: "/avatars/milo-avatar.png",
                  cutoutUrl: "/avatars/milo-cutout.png",
                  personaKey: "milo",
                },
              ],
            },
          ],
        };
        const viewCenteredZoom = render(<HomepageBroadcastStage initialScenes={twoCutoutSnap} />);
        const czStage = viewCenteredZoom.container.querySelector("section") as HTMLElement;
        const czCast = viewCenteredZoom.container.querySelector("[data-cast-layer]") as HTMLDivElement;
        const czAnchor = viewCenteredZoom.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
        const czActor = viewCenteredZoom.container.querySelector('[data-active="true"]') as HTMLDivElement;
        czStage.getBoundingClientRect = () =>
          ({ left: 0, top: 69, width: 390, height: 693, right: 390, bottom: 762, x: 0, y: 69, toJSON: () => ({}) }) as DOMRect;
        czCast.getBoundingClientRect = () =>
          ({ left: 0, top: 165, width: 390, height: 519, right: 390, bottom: 684, x: 0, y: 165, toJSON: () => ({}) }) as DOMRect;
        czAnchor.getBoundingClientRect = () =>
          ({ left: 16, top: 165, width: 358, height: 470, right: 374, bottom: 635, x: 16, y: 165, toJSON: () => ({}) }) as DOMRect;
        Object.defineProperty(czActor, "offsetWidth", { configurable: true, value: 304 });
        Object.defineProperty(czActor, "offsetHeight", { configurable: true, value: 519 });
        const czImg = viewCenteredZoom.getByAltText("Claudia") as HTMLImageElement;
        // 2:3 full-body cutout -> rendered 304x456 inside 304x519 -> centered imgTop = 31.5px
        Object.defineProperty(czImg, "naturalWidth", { configurable: true, value: 1000 });
        Object.defineProperty(czImg, "naturalHeight", { configurable: true, value: 1500 });
        fireEvent.load(czImg);
        expect(czStage.getAttribute("data-bubble-below")).toBe("true");
        expect(czActor.getAttribute("data-below-pin-top")).toBeNull();
        expect(Number.parseFloat(czCast.style.getPropertyValue("--below-actor-scale"))).toBe(1);
        expect(Number.parseFloat(czCast.style.getPropertyValue("--below-actor-translate-y"))).toBe(0);
        const czImgTop = (519 - 304 / (1000 / 1500)) / 2; // 31.5
        const czExpectedChin = czImgTop + (0.03 + 0.14) * (304 / (1000 / 1500));
        const czClearance = Number.parseFloat(czAnchor.style.getPropertyValue("--below-head-clearance"));
        expect(czClearance).toBe(Math.ceil(czExpectedChin + 44));

        // F-001, F-005, F-007: Initial beat and settled same-speaker thinking -> speaking stay immediate (no data-await-zoom),
        // while switching to another centered speaker holds data-await-zoom="true" on the ORIGINAL 240ms timer across both
        // rapid thinking -> speaking navigation and ResizeObserver updates, then clears once settled.
        const initialSlot = czAnchor.querySelector('[data-side="below"]') as HTMLElement;
        expect(initialSlot.getAttribute("data-await-zoom")).toBeNull();
        clickStageSide(viewCenteredZoom.container, "right"); // Claudia thinking -> Claudia speaking (settled)
        expect((czAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBeNull();
        const czSecondActor = viewCenteredZoom.container.querySelector('[data-active="false"]') as HTMLDivElement;
        Object.defineProperty(czSecondActor, "offsetWidth", { configurable: true, value: 304 });
        Object.defineProperty(czSecondActor, "offsetHeight", { configurable: true, value: 519 });
        const czSecondImg = viewCenteredZoom.getByAltText("Milo") as HTMLImageElement;
        Object.defineProperty(czSecondImg, "naturalWidth", { configurable: true, value: 1000 });
        Object.defineProperty(czSecondImg, "naturalHeight", { configurable: true, value: 1500 });
        fireEvent.load(czSecondImg);
        const queuedZoomTimers: Array<{ cb: () => void; ms: number; cleared: boolean }> = [];
        const prevSetTimeout = window.setTimeout;
        const prevClearTimeout = window.clearTimeout;
        window.setTimeout = ((cb: TimerHandler, ms?: number) => {
          const entry = { cb: typeof cb === "function" ? (cb as () => void) : () => {}, ms: Number(ms ?? 0), cleared: false };
          queuedZoomTimers.push(entry);
          return queuedZoomTimers.length as unknown as ReturnType<typeof window.setTimeout>;
        }) as unknown as typeof window.setTimeout;
        window.clearTimeout = ((id: number) => {
          const entry = queuedZoomTimers[id - 1];
          if (entry) entry.cleared = true;
        }) as unknown as typeof window.clearTimeout;
        try {
          clickStageSide(viewCenteredZoom.container, "right"); // Claudia speaking -> Milo thinking (speaker switch!)
          expect((czAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBe("true");
          // Capture the ORIGINAL 240ms zoom timer immediately after the speaker switch (F-007)
          const zoomTimer = queuedZoomTimers.find((entry) => entry.ms === 240 && !entry.cleared);
          expect(zoomTimer).toBeTruthy();
          const zoomTimerCountAfterSwitch = queuedZoomTimers.filter((entry) => entry.ms === 240).length;
          // Rapid navigation to Milo speaking BEFORE the 240ms timer fires must preserve the SAME timer
          clickStageSide(viewCenteredZoom.container, "right");
          expect((czAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBe("true");
          expect(zoomTimer!.cleared).toBe(false);
          expect(queuedZoomTimers.filter((entry) => entry.ms === 240).length).toBe(zoomTimerCountAfterSwitch);
          // F-005: Repeated ResizeObserver measurements during an active hold must NOT cancel/restart the 240ms timer
          czAnchor.getBoundingClientRect = () =>
            ({ left: 16, top: 165, width: 358, height: 460, right: 374, bottom: 625, x: 16, y: 165, toJSON: () => ({}) }) as DOMRect;
          let matchedAnchorObserver = false;
          act(() => {
            for (const entry of stageObservers) {
              if (entry.observed.has(czAnchor)) {
                matchedAnchorObserver = true;
                entry.cb();
              }
            }
          });
          expect(matchedAnchorObserver).toBe(true);
          expect(zoomTimer!.cleared).toBe(false);
          expect(queuedZoomTimers.filter((entry) => entry.ms === 240).length).toBe(zoomTimerCountAfterSwitch);
          // Once the original 240ms zoom-in timer settles, data-await-zoom clears cleanly
          act(() => {
            zoomTimer!.cb();
          });
          expect((czAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBeNull();
          // Subsequent same-speaker transition after zoom settled stays immediate (no new 240ms hold)
          clickStageSide(viewCenteredZoom.container, "left"); // Milo speaking -> Milo thinking (already settled)
          expect((czAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBeNull();
        } finally {
          window.setTimeout = prevSetTimeout;
          window.clearTimeout = prevClearTimeout;
        }
        viewCenteredZoom.unmount();

        // F-003: Opening speech-only beat on both centered (single-actor) and side-entering (two-actor) scenes
        // renders immediate clearance with zero vertical entrance offset (data-enter="center" / "left" / "right").
        for (const actors of [
          [twoCutoutSnap.influence[0]!.actors[0]!],
          twoCutoutSnap.influence[0]!.actors,
        ]) {
          const speechFirstSnap: PublicHomepageScenesSnapshot = {
            ...twoCutoutSnap,
            influence: [
              {
                ...twoCutoutSnap.influence[0]!,
                actors,
                beats: [
                  {
                    ...twoCutoutSnap.influence[0]!.beats[0]!,
                    thinking: null,
                    speech: "Opening line straight to speech.",
                  },
                ],
              },
            ],
          };
          const viewEntry = render(<HomepageBroadcastStage initialScenes={speechFirstSnap} />);
          const entryStage = viewEntry.container.querySelector("section") as HTMLElement;
          const entryCast = viewEntry.container.querySelector("[data-cast-layer]") as HTMLDivElement;
          const entryAnchor = viewEntry.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
          const entryActor = viewEntry.container.querySelector('[data-active="true"]') as HTMLDivElement;
          entryStage.getBoundingClientRect = () =>
            ({ left: 0, top: 69, width: 390, height: 693, right: 390, bottom: 762, x: 0, y: 69, toJSON: () => ({}) }) as DOMRect;
          entryCast.getBoundingClientRect = () =>
            ({ left: 0, top: 165, width: 390, height: 519, right: 390, bottom: 684, x: 0, y: 165, toJSON: () => ({}) }) as DOMRect;
          entryAnchor.getBoundingClientRect = () =>
            ({ left: 16, top: 165, width: 358, height: 470, right: 374, bottom: 635, x: 16, y: 165, toJSON: () => ({}) }) as DOMRect;
          Object.defineProperty(entryActor, "offsetWidth", { configurable: true, value: 304 });
          Object.defineProperty(entryActor, "offsetHeight", { configurable: true, value: 519 });
          const entryImg = viewEntry.getByAltText("Claudia") as HTMLImageElement;
          Object.defineProperty(entryImg, "naturalWidth", { configurable: true, value: 1000 });
          Object.defineProperty(entryImg, "naturalHeight", { configurable: true, value: 1500 });
          fireEvent.load(entryImg);
          expect(entryStage.getAttribute("data-bubble-below")).toBe("true");
          expect(entryActor.getAttribute("data-enter")).toBe(actors.length === 1 ? "center" : "left");
          expect(entryActor.getAttribute("data-below-pin-top")).toBeNull();
          const entrySlot = entryAnchor.querySelector('[data-side="below"]') as HTMLElement;
          expect(entrySlot.getAttribute("data-await-zoom")).toBeNull();
          const entryClearance = Number.parseFloat(entryAnchor.style.getPropertyValue("--below-head-clearance"));
          expect(entryClearance).toBe(Math.ceil(czExpectedChin + 20));
          viewEntry.unmount();
        }

        // F-002 & F-006: Mixed full-body cutout + square-avatar cast switching speakers in BOTH directions must keep
        // data-below-pin-top scoped strictly to the active square-avatar speaker so background full-body actors
        // retain centered 2.5D depth framing and outgoing pinned actors interpolate smoothly from centered origin.
        const mixedCastSnap: PublicHomepageScenesSnapshot = {
          ...SAMPLE_SCENES,
          influence: [
            {
              ...SAMPLE_SCENES.influence[0]!,
              actors: [
                SAMPLE_SCENES.influence[0]!.actors[0]!,
                {
                  playerId: "p2",
                  name: "Milo",
                  avatarUrl: "/avatars/milo-square.png",
                  cutoutUrl: null,
                  personaKey: "milo",
                  headRectangle: null,
                },
              ],
            },
          ],
        };
        const viewMixed = render(<HomepageBroadcastStage initialScenes={mixedCastSnap} />);
        const mixedStage = viewMixed.container.querySelector("section") as HTMLElement;
        const mixedCast = viewMixed.container.querySelector("[data-cast-layer]") as HTMLDivElement;
        const mixedAnchor = viewMixed.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
        const mixedActors = Array.from(mixedCast.children) as HTMLDivElement[];
        const mixedFullBodyActor = mixedActors[0]!;
        const mixedSquareActor = mixedActors[1]!;
        mixedStage.getBoundingClientRect = () =>
          ({ left: 0, top: 69, width: 390, height: 531, right: 390, bottom: 600, x: 0, y: 69, toJSON: () => ({}) }) as DOMRect;
        mixedCast.getBoundingClientRect = () =>
          ({ left: 0, top: 165, width: 390, height: 357, right: 390, bottom: 522, x: 0, y: 165, toJSON: () => ({}) }) as DOMRect;
        mixedAnchor.getBoundingClientRect = () =>
          ({ left: 16, top: 197, width: 358, height: 290, right: 374, bottom: 487, x: 16, y: 197, toJSON: () => ({}) }) as DOMRect;
        for (const el of mixedActors) {
          Object.defineProperty(el, "offsetWidth", { configurable: true, value: 304 });
          Object.defineProperty(el, "offsetHeight", { configurable: true, value: 357 });
        }
        const mixedFullImg = viewMixed.getByAltText("Claudia") as HTMLImageElement;
        Object.defineProperty(mixedFullImg, "naturalWidth", { configurable: true, value: 1000 });
        Object.defineProperty(mixedFullImg, "naturalHeight", { configurable: true, value: 1500 });
        fireEvent.load(mixedFullImg);
        const mixedSquareImg = viewMixed.getByAltText("Milo") as HTMLImageElement;
        Object.defineProperty(mixedSquareImg, "naturalWidth", { configurable: true, value: 1000 });
        Object.defineProperty(mixedSquareImg, "naturalHeight", { configurable: true, value: 1000 });
        fireEvent.load(mixedSquareImg);

        // Beat 1: Full-body Claudia is active -> neither actor is top-pinned
        expect(mixedFullBodyActor.getAttribute("data-active")).toBe("true");
        expect(mixedFullBodyActor.getAttribute("data-below-pin-top")).toBeNull();
        expect(mixedSquareActor.getAttribute("data-below-pin-top")).toBeNull();

        // Advance to Beat 2: Square-avatar Milo becomes active -> ONLY Milo gets data-below-pin-top="true",
        // while background full-body Claudia stays center-framed (data-below-pin-top === null).
        clickStageSide(viewMixed.container, "right"); // Claudia speaking
        clickStageSide(viewMixed.container, "right"); // Milo thinking
        expect(mixedSquareActor.getAttribute("data-active")).toBe("true");
        expect(mixedSquareActor.getAttribute("data-below-pin-top")).toBe("true");
        expect(mixedFullBodyActor.getAttribute("data-active")).toBe("false");
        expect(mixedFullBodyActor.getAttribute("data-below-pin-top")).toBeNull();
        expect((mixedAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBeNull();

        // Reverse back from top-pinned square Milo to centered full-body Claudia (F-001 + F-002):
        // Milo's outgoing top-pin measurement must NOT prematurely clear Claudia's 240ms zoom hold!
        const mixedTimers: Array<{ cb: () => void; ms: number; cleared: boolean }> = [];
        const origMixedSetTimeout = window.setTimeout;
        const origMixedClearTimeout = window.clearTimeout;
        window.setTimeout = ((cb: TimerHandler, ms?: number) => {
          const entry = { cb: typeof cb === "function" ? (cb as () => void) : () => {}, ms: Number(ms ?? 0), cleared: false };
          mixedTimers.push(entry);
          return mixedTimers.length as unknown as ReturnType<typeof window.setTimeout>;
        }) as unknown as typeof window.setTimeout;
        window.clearTimeout = ((id: number) => {
          const entry = mixedTimers[id - 1];
          if (entry) entry.cleared = true;
        }) as unknown as typeof window.clearTimeout;
        try {
          clickStageSide(viewMixed.container, "left"); // back to Claudia speaking
          expect(mixedFullBodyActor.getAttribute("data-active")).toBe("true");
          expect(mixedFullBodyActor.getAttribute("data-below-pin-top")).toBeNull();
          expect(mixedSquareActor.getAttribute("data-below-pin-top")).toBeNull();
          expect((mixedAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBe("true");
          const returnZoomTimer = mixedTimers.find((entry) => entry.ms === 240 && !entry.cleared);
          expect(returnZoomTimer).toBeTruthy();
          act(() => {
            returnZoomTimer!.cb();
          });
          expect((mixedAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBeNull();
        } finally {
          window.setTimeout = origMixedSetTimeout;
          window.clearTimeout = origMixedClearTimeout;
        }
        viewMixed.unmount();

        // F-001 (desktop placement switch): 3-actor desktop viewport (730px) where outer speaker (left, 20%)
        // fits a beside-head bubble, then switches to centered full-body speaker (50%) requiring below placement.
        // The outgoing speaker's stale beside placement must NOT prematurely clear the incoming 240ms zoom hold.
        const prevDesktopMatchMedia = window.matchMedia;
        window.matchMedia = ((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        })) as unknown as typeof window.matchMedia;
        try {
          const desktopThreeCastSnap: PublicHomepageScenesSnapshot = {
            ...SAMPLE_SCENES,
            influence: [
              {
                ...SAMPLE_SCENES.influence[0]!,
                actors: [
                  SAMPLE_SCENES.influence[0]!.actors[0]!, // p1 Claudia at 20% (beside fits on right)
                  {
                    playerId: "p2",
                    name: "Milo",
                    avatarUrl: "/avatars/milo-avatar.png",
                    cutoutUrl: "/avatars/milo-cutout.png",
                    personaKey: "milo",
                  }, // p2 Milo at 50% (centered -> below placement)
                  {
                    playerId: "p3",
                    name: "Iris",
                    avatarUrl: "/avatars/iris-avatar.png",
                    cutoutUrl: "/avatars/iris-cutout.png",
                    personaKey: "iris",
                  }, // p3 Iris at 80%
                ],
              },
            ],
          };
          const viewDeskSwitch = render(<HomepageBroadcastStage initialScenes={desktopThreeCastSnap} />);
          const dsStage = viewDeskSwitch.container.querySelector("section") as HTMLElement;
          const dsCast = viewDeskSwitch.container.querySelector("[data-cast-layer]") as HTMLDivElement;
          const dsAnchor = viewDeskSwitch.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
          const dsActors = Array.from(dsCast.children) as HTMLDivElement[];
          dsStage.getBoundingClientRect = () =>
            ({ left: 0, top: 69, width: 730, height: 694, right: 730, bottom: 763, x: 0, y: 69, toJSON: () => ({}) }) as DOMRect;
          dsCast.getBoundingClientRect = () => {
            const isBelow = dsStage.getAttribute("data-bubble-below") === "true";
            const top = isBelow ? 78 : 64;
            const height = 694 - top - 80;
            return { left: 0, top: 69 + top, width: 730, height, right: 730, bottom: 69 + top + height, x: 0, y: 69 + top, toJSON: () => ({}) } as DOMRect;
          };
          dsAnchor.getBoundingClientRect = () =>
            ({ left: 24, top: 155, width: 682, height: 470, right: 706, bottom: 625, x: 24, y: 155, toJSON: () => ({}) }) as DOMRect;
          for (const el of dsActors) {
            Object.defineProperty(el, "offsetWidth", { configurable: true, value: 280 });
            Object.defineProperty(el, "offsetHeight", {
              configurable: true,
              get: () => (dsStage.getAttribute("data-bubble-below") === "true" ? 536 : 517),
            });
          }
          for (const name of ["Claudia", "Milo", "Iris"]) {
            const img = viewDeskSwitch.getByAltText(name) as HTMLImageElement;
            Object.defineProperty(img, "naturalWidth", { configurable: true, value: 1000 });
            Object.defineProperty(img, "naturalHeight", { configurable: true, value: 1500 });
            fireEvent.load(img);
          }

          // Beat 1: Outer speaker Claudia uses beside placement (right)
          expect(dsStage.getAttribute("data-bubble-below")).toBeNull();
          expect(dsAnchor.querySelector('[data-side="right"]')).toBeTruthy();

          const dsTimers: Array<{ cb: () => void; ms: number; cleared: boolean }> = [];
          const origDsSetTimeout = window.setTimeout;
          const origDsClearTimeout = window.clearTimeout;
          window.setTimeout = ((cb: TimerHandler, ms?: number) => {
            const entry = { cb: typeof cb === "function" ? (cb as () => void) : () => {}, ms: Number(ms ?? 0), cleared: false };
            dsTimers.push(entry);
            return dsTimers.length as unknown as ReturnType<typeof window.setTimeout>;
          }) as unknown as typeof window.setTimeout;
          window.clearTimeout = ((id: number) => {
            const entry = dsTimers[id - 1];
            if (entry) entry.cleared = true;
          }) as unknown as typeof window.clearTimeout;
          try {
            clickStageSide(viewDeskSwitch.container, "right"); // Claudia speaking (still beside)
            expect(dsStage.getAttribute("data-bubble-below")).toBeNull();
            clickStageSide(viewDeskSwitch.container, "right"); // Milo thinking (centered -> below, bottom-planted!)
            expect(dsStage.getAttribute("data-bubble-below")).toBe("true");
            expect(dsActors[1]!.getAttribute("data-below-pin-top")).toBeNull();
            expect((dsAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBe("true");
            const activeZoomTimer = dsTimers.find((entry) => entry.ms === 240 && !entry.cleared);
            expect(activeZoomTimer).toBeTruthy();
            act(() => {
              activeZoomTimer!.cb();
            });
            expect((dsAnchor.querySelector('[data-side="below"]') as HTMLElement).getAttribute("data-await-zoom")).toBeNull();
          } finally {
            window.setTimeout = origDsSetTimeout;
            window.clearTimeout = origDsClearTimeout;
          }
          viewDeskSwitch.unmount();
        } finally {
          window.matchMedia = prevDesktopMatchMedia;
        }

        // F-019: Square 1:1 avatar at 375x704 sticky boundary (155px anchor > 145px cutoff, 290px portrait)
        // cannot fit regular 0.28 min scale + 44px gap + 96px bubble, so it selects cramped styling directly
        // and clears BOTH the scaled chin and the stacked mobile footer with room for at least a 64px bubble.
        const viewSqBoundary = render(<HomepageBroadcastStage initialScenes={squareAvatarSnap} />);
        const sqbStage = viewSqBoundary.container.querySelector("section") as HTMLElement;
        const sqbCast = viewSqBoundary.container.querySelector("[data-cast-layer]") as HTMLDivElement;
        const sqbAnchor = viewSqBoundary.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
        const sqbActor = viewSqBoundary.container.querySelector('[data-active="true"]') as HTMLDivElement;
        sqbStage.getBoundingClientRect = () =>
          ({ left: 0, top: 69, width: 375, height: 464, right: 375, bottom: 533, x: 0, y: 69, toJSON: () => ({}) }) as DOMRect;
        sqbCast.getBoundingClientRect = () =>
          ({ left: 0, top: 165, width: 375, height: 290, right: 375, bottom: 455, x: 0, y: 165, toJSON: () => ({}) }) as DOMRect;
        sqbAnchor.getBoundingClientRect = () =>
          ({ left: 16, top: 158, width: 343, height: 155, right: 359, bottom: 313, x: 16, y: 158, toJSON: () => ({}) }) as DOMRect;
        Object.defineProperty(sqbActor, "offsetWidth", { configurable: true, value: 290 });
        Object.defineProperty(sqbActor, "offsetHeight", { configurable: true, value: 290 });
        const sqbImg = viewSqBoundary.getByAltText("Claudia") as HTMLImageElement;
        Object.defineProperty(sqbImg, "naturalWidth", { configurable: true, value: 1000 });
        Object.defineProperty(sqbImg, "naturalHeight", { configurable: true, value: 1000 });
        fireEvent.load(sqbImg);

        expect(sqbStage.getAttribute("data-cramped-below")).toBe("true");
        const sqbScale = Number.parseFloat(sqbCast.style.getPropertyValue("--below-actor-scale"));
        const sqbChinY = 165 + (0.22 + 0.44) * 290 * sqbScale;
        const sqbClearance = Number.parseFloat(sqbAnchor.style.getPropertyValue("--below-head-clearance"));
        const sqbBubbleTopY = 158 + sqbClearance;
        // Cramped upward thought dots are 25px tall; must stay strictly below scaled chin
        expect(sqbBubbleTopY - 25).toBeGreaterThanOrEqual(sqbChinY);
        // Remaining space above footer (y=313) accommodates at least a 64px single-line bubble + 6px pad
        expect(313 - sqbBubbleTopY).toBeGreaterThanOrEqual(70);
        viewSqBoundary.unmount();

        // F-007 & F-010: Cramped mobile viewport (anchorHeight = 110px) must reserve at least one full body line
        // (>= Math.ceil(13 * 1.4)) so ordinary short dialogue never splits character-by-character in either phase,
        // and verify distinct thinking -> speaking transition explicitly.
        const shortCrampedSnap: PublicHomepageScenesSnapshot = {
          ...SAMPLE_SCENES,
          influence: [
            {
              ...SAMPLE_SCENES.influence[0]!,
              beats: [
                {
                  ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                  thinking: "I trust Nova.",
                  speech: "Count me in.",
                },
              ],
            },
          ],
        };
        const viewCrampedShort = render(<HomepageBroadcastStage initialScenes={shortCrampedSnap} />);
        const csStage = viewCrampedShort.container.querySelector("section") as HTMLElement;
        const csCast = viewCrampedShort.container.querySelector("[data-cast-layer]") as HTMLDivElement;
        const csAnchor = viewCrampedShort.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
        const csActor = viewCrampedShort.container.querySelector('[data-active="true"]') as HTMLDivElement;
        csStage.getBoundingClientRect = () =>
          ({ left: 0, top: 69, width: 390, height: 363, right: 390, bottom: 432, x: 0, y: 69, toJSON: () => ({}) }) as DOMRect;
        csCast.getBoundingClientRect = () =>
          ({ left: 0, top: 145, width: 390, height: 209, right: 390, bottom: 354, x: 0, y: 145, toJSON: () => ({}) }) as DOMRect;
        csAnchor.getBoundingClientRect = () =>
          ({ left: 16, top: 145, width: 358, height: 110, right: 374, bottom: 255, x: 16, y: 145, toJSON: () => ({}) }) as DOMRect;
        Object.defineProperty(csActor, "offsetWidth", { configurable: true, value: 304 });
        Object.defineProperty(csActor, "offsetHeight", { configurable: true, value: 209 });
        const csImg = viewCrampedShort.getByAltText("Claudia") as HTMLImageElement;
        Object.defineProperty(csImg, "naturalWidth", { configurable: true, value: 560 });
        Object.defineProperty(csImg, "naturalHeight", { configurable: true, value: 1000 });
        fireEvent.load(csImg);

        expect(csStage.getAttribute("data-cramped-below")).toBe("true");
        expect(csStage.getAttribute("data-subphase")).toBe("thinking");
        expect(viewCrampedShort.getByText("I trust Nova.")).toBeTruthy();
        expect(viewCrampedShort.container.querySelector("[data-bubble-page-indicator]")).toBeNull();

        clickStageSide(viewCrampedShort.container, "right");
        expect(csStage.getAttribute("data-subphase")).toBe("speaking");
        expect(viewCrampedShort.getByText("Count me in.")).toBeTruthy();
        expect(viewCrampedShort.container.querySelector("[data-bubble-page-indicator]")).toBeNull();
        viewCrampedShort.unmount();

        // F-008: Landscape phone (844x390, desktop breakpoint) with short 115px anchor height must bound
        // beside-head pagination by available anchor height instead of forcing 180px behind the footer.
        const prevLandscapeMatchMedia = window.matchMedia;
        window.matchMedia = ((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
          dispatchEvent: () => false,
        })) as unknown as typeof window.matchMedia;
        try {
          const longLandscapeText =
            "Look around this room before you lock your ballots because the three people whispering in the corner already settled the order for the next two eliminations. "
            + "If you hand them another free round right now, nobody outside that pact gets a second chance to flip the numbers before the finale begins.";
          const landscapeSnap: PublicHomepageScenesSnapshot = {
            ...SAMPLE_SCENES,
            influence: [
              {
                ...SAMPLE_SCENES.influence[0]!,
                beats: [
                  {
                    ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                    thinking: longLandscapeText,
                    speech: longLandscapeText,
                  },
                ],
              },
            ],
          };
          const viewLand = render(<HomepageBroadcastStage initialScenes={landscapeSnap} />);
          const landStage = viewLand.container.querySelector("section") as HTMLElement;
          const landCast = viewLand.container.querySelector("[data-cast-layer]") as HTMLDivElement;
          const landAnchor = viewLand.container.querySelector("[data-bubble-anchor]") as HTMLDivElement;
          const landActor = viewLand.container.querySelector('[data-active="true"]') as HTMLDivElement;
          landStage.getBoundingClientRect = () =>
            ({ left: 0, top: 69, width: 844, height: 580, right: 844, bottom: 649, x: 0, y: 69, toJSON: () => ({}) }) as DOMRect;
          landCast.getBoundingClientRect = () =>
            ({ left: 0, top: 133, width: 844, height: 436, right: 844, bottom: 569, x: 0, y: 133, toJSON: () => ({}) }) as DOMRect;
          landAnchor.getBoundingClientRect = () =>
            ({ left: 25, top: 140, width: 794, height: 115, right: 819, bottom: 255, x: 25, y: 140, toJSON: () => ({}) }) as DOMRect;
          Object.defineProperty(landActor, "offsetWidth", { configurable: true, value: 287 });
          Object.defineProperty(landActor, "offsetHeight", { configurable: true, value: 410 });
          const landImg = viewLand.getByAltText("Claudia") as HTMLImageElement;
          Object.defineProperty(landImg, "naturalWidth", { configurable: true, value: 560 });
          Object.defineProperty(landImg, "naturalHeight", { configurable: true, value: 1000 });
          fireEvent.load(landImg);

          expect(landStage.getAttribute("data-bubble-below")).toBeNull();
          expect(landStage.getAttribute("data-cramped-bubble")).toBe("true");
          // Must paginate inside the ~107px available height rather than rendering 180px+ behind the footer
          const landPageIndicator = viewLand.container.querySelector("[data-bubble-page-indicator]");
          expect(landPageIndicator?.textContent).toMatch(/^1\/[2-9]\d*$/);
          const landSlot = landAnchor.querySelector('[data-side="right"]') as HTMLElement;
          const landSlotTop = Number.parseFloat(landSlot.style.top);
          expect(landSlotTop).toBe(4);
          // Even at an expanded-composer / consent-banner 88px anchor (guaranteed >= 144px in CSS via --stage-min-hud-h),
          // the clamped top + cramped bubble floor (64px) remains strictly within the anchor above the footer.
          expect(landSlotTop + 64).toBeLessThanOrEqual(115);
          viewLand.unmount();
        } finally {
          window.matchMedia = prevLandscapeMatchMedia;
        }
      } finally {
        globalThis.ResizeObserver = prevResizeObserver;
      }
    } finally {
      window.matchMedia = prevMatchMedia;
    }
  });

  test("renders full unclipped long messages in a wider desktop bubble and paginates overflow cleanly across timed, audio-synced, and manual navigation", () => {
    const mediumThinking =
      "I saw the exit coming the moment Lyra framed it as a clean count, and I tried to split that trust before it hardened. "
      + "With no stage left for me, I want my last line to sound gracious while making every remaining player question whether they are next on the chopping block tonight.";
    const mediumSpeech =
      "Look around this room before you lock your ballots because the three people whispering in the corner already settled the order for the next two eliminations. "
      + "If you hand them another free round right now, nobody outside that pact gets a second chance to flip the numbers before the finale begins.";
    const longSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          beats: [
            {
              ...SAMPLE_SCENES.influence[0]!.beats[0]!,
              thinking: mediumThinking,
              speech: mediumSpeech,
            },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={longSnapshot} />);
    const thoughtP = view.getByText(mediumThinking);
    expect(thoughtP.getAttribute("data-dense")).toBe("true");
    // Comfortably fits on a single desktop page without ellipsis clipping or pagination counter.
    expect(view.container.querySelector("[data-bubble-page-indicator]")).toBeNull();

    clickStageSide(view.container, "right");
    const speechP = view.getByText(mediumSpeech);
    expect(speechP.getAttribute("data-dense")).toBe("true");
    expect(view.container.querySelector("[data-bubble-page-indicator]")).toBeNull();
    view.unmount();

    // Very long message on compact mobile viewport falls back to clean sentence-boundary pagination
    // (zero clipping, zero scrollbars) synced to timers, audio progress, and manual stepping.
    const prevMatchMedia = window.matchMedia;
    const timers = installFakeWindowTimers();
    try {
      window.matchMedia = ((query: string) => ({
        matches: query.includes("max-width: 720px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      const sentenceA = "First sentence lays out the alliance math clearly for every listener in the room.";
      const sentenceB = "Second sentence explains why the swing vote cannot trust the center trio after round two.";
      const sentenceC = "Third sentence reveals the quiet deal made in the hallway before the bell rang.";
      const sentenceD = "Fourth sentence warns that waiting one more round hands the crown away immediately.";
      const sentenceE = "Fifth sentence seals the closing pitch with an unmistakable final call to action.";
      const veryLongSpeech = `${sentenceA} ${sentenceB} ${sentenceC} ${sentenceD} ${sentenceE} ${sentenceA} ${sentenceB} ${sentenceE}`;

      const paginatedSnapshot: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: veryLongSpeech,
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/long-speech?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const mobileView = render(<HomepageBroadcastStage initialScenes={paginatedSnapshot} />);
      const indicator = mobileView.container.querySelector("[data-bubble-page-indicator]");
      expect(indicator).toBeTruthy();
      expect(indicator!.textContent).toMatch(/^1\/[2-9]\d*$/);
      const totalPages = Number(indicator!.textContent!.split("/")[1]);
      expect(totalPages).toBeGreaterThanOrEqual(2);

      // Timed playback advances automatically through pages without clipping any text.
      const seenPages: string[] = [];
      const readCurrentPage = () =>
        mobileView.container.querySelector("blockquote p")?.textContent ?? "";
      seenPages.push(readCurrentPage());
      for (let i = 1; i < totalPages; i++) {
        timers.advanceBy(15000);
        expect(mobileView.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(
          `${i + 1}/${totalPages}`,
        );
        seenPages.push(readCurrentPage());
      }
      // Joining all pages reproduces the full unclipped message with zero "..." truncation.
      expect(seenPages.join("").replace(/\s+/g, " ").trim()).toBe(veryLongSpeech);

      // Wrapping on a single-beat stage returns cleanly to page 1.
      timers.advanceBy(15000);
      expect(mobileView.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(
        `1/${totalPages}`,
      );

      // Verify compact speech frame renders matching 12px 16px padding (F-003).
      const compactSpeechFrame = mobileView.container.querySelector("[data-speech-bubble]") as HTMLElement;
      expect(compactSpeechFrame.style.padding).toBe("12px 16px");

      // Audio-synced pagination updates page index as audio.currentTime advances across audio.duration.
      const audioEl = mobileView.container.querySelector("audio")!;
      let currentTimeVal = 0;
      let playCount = 0;
      let pauseCount = 0;
      Object.defineProperty(audioEl, "duration", { configurable: true, get: () => 20 });
      Object.defineProperty(audioEl, "currentTime", {
        configurable: true,
        get: () => currentTimeVal,
        set: (v: number) => {
          currentTimeVal = v;
        },
      });
      audioEl.play = () => {
        playCount += 1;
        return Promise.resolve();
      };
      audioEl.pause = () => {
        pauseCount += 1;
      };
      fireEvent.click(mobileView.getByRole("button", { name: "Unmute scene audio" }));
      expect(playCount).toBe(1);
      currentTimeVal = 19;
      fireEvent.timeUpdate(audioEl);
      expect(mobileView.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(
        `${totalPages}/${totalPages}`,
      );

      // Single-beat paginated audio completion wraps cleanly back to page 1, rewinds, and replays (F-001).
      fireEvent.ended(audioEl);
      expect(mobileView.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(
        `1/${totalPages}`,
      );
      expect(currentTimeVal).toBe(0);
      expect(playCount).toBe(2);

      // Move to last page, then manually step backward -> pauses audio at selected page boundary, ignores stale ended,
      // and pressing Play resumes cleanly from that selected page (F-001, F-002).
      currentTimeVal = 19;
      fireEvent.timeUpdate(audioEl);
      // Explicit Pause + manual page step holds the selected page without stale timeupdate/ended advancing.
      fireEvent.click(mobileView.getByRole("button", { name: "Pause scenes" }));
      const pausesBeforeStep = pauseCount;
      clickStageSide(mobileView.container, "left");
      expect(mobileView.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(
        `${totalPages - 1}/${totalPages}`,
      );
      expect(currentTimeVal).toBeLessThan(19);
      expect(pauseCount).toBeGreaterThan(pausesBeforeStep);

      // Stale timeupdate/ended while held on manual page cannot advance or strand playback.
      const soughtTime = currentTimeVal;
      fireEvent.timeUpdate(audioEl);
      fireEvent.ended(audioEl);
      expect(mobileView.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(
        `${totalPages - 1}/${totalPages}`,
      );

      fireEvent.click(mobileView.getByRole("button", { name: "Play scenes" }));
      expect(playCount).toBe(3);
      expect(currentTimeVal).toBeCloseTo(soughtTime, 2);
      expect(mobileView.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(
        `${totalPages - 1}/${totalPages}`,
      );
    } finally {
      timers.restore();
      window.matchMedia = prevMatchMedia;
    }
  });

  test("keeps multi-beat paginated audio synchronized across manual seek and Play resume without skipping unread pages (F-002)", () => {
    const prevMatchMedia = window.matchMedia;
    try {
      window.matchMedia = ((query: string) => ({
        matches: query.includes("max-width: 720px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      const longBeat1 =
        "Beat one first paragraph explains the vote math across every alliance in the house tonight. "
        + "Beat one second paragraph details the quiet hallway promise that could flip the whole round. "
        + "Beat one third paragraph warns that hesitation hands control straight to the dominant pair. "
        + "Beat one fourth paragraph closes with a pointed question for every remaining voter in earshot. "
        + "Beat one fifth paragraph reinforces the exact count before anyone can walk away from the deal.";

      const multiBeatSnapshot: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: longBeat1,
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/mb-1?audience=public&thinking=on",
              },
              {
                ...SAMPLE_SCENES.influence[0]!.beats[1]!,
                thinking: null,
                speech: "Beat two short reply.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/mb-2?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={multiBeatSnapshot} />);
      const audioEl = view.container.querySelector("audio")!;
      let currentTimeVal = 0;
      const playedSrcs: string[] = [];
      let pauseCount = 0;
      Object.defineProperty(audioEl, "duration", { configurable: true, get: () => 20 });
      Object.defineProperty(audioEl, "currentTime", {
        configurable: true,
        get: () => currentTimeVal,
        set: (v: number) => {
          currentTimeVal = v;
        },
      });
      audioEl.play = () => {
        playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
        return Promise.resolve();
      };
      audioEl.pause = () => {
        pauseCount += 1;
      };

      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      const indicator = view.container.querySelector("[data-bubble-page-indicator]")!;
      const totalPages = Number(indicator.textContent!.split("/")[1]);
      expect(totalPages).toBeGreaterThanOrEqual(2);

      // Advance audio to final page, explicitly pause, then step backward manually.
      currentTimeVal = 19;
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`${totalPages}/${totalPages}`);

      fireEvent.click(view.getByRole("button", { name: "Pause scenes" }));
      const pausesBefore = pauseCount;
      clickStageSide(view.container, "left");
      expect(pauseCount).toBeGreaterThan(pausesBefore);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`${totalPages - 1}/${totalPages}`);

      // Simulated background timeupdate + ended while paused/held must NOT skip to beat 2 on Play.
      currentTimeVal = 19.5;
      fireEvent.timeUpdate(audioEl);
      fireEvent.ended(audioEl);
      expect(view.queryByText("Beat two short reply.")).toBeNull();

      // Pressing Play resumes Beat 1 from the selected page instead of consuming stale completion and skipping to Beat 2.
      fireEvent.click(view.getByRole("button", { name: "Play scenes" }));
      expect(view.queryByText("Beat two short reply.")).toBeNull();
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`${totalPages - 1}/${totalPages}`);
      expect(playedSrcs.at(-1)).toBe("/api/games/inf-1/audio/mb-1?audience=public&thinking=on");
      expect(currentTimeVal).toBeLessThan(19);

      // Only once Beat 1 finishes after resuming does it advance cleanly into Beat 2.
      fireEvent.ended(audioEl);
      expect(view.getByText("Beat two short reply.")).toBeTruthy();
      expect(playedSrcs.at(-1)).toBe("/api/games/inf-1/audio/mb-2?audience=public&thinking=on");

      // Manually stepping back into multi-page Beat 1 keeps playback running (does not pause):
      // captions follow timeupdate across pages cleanly.
      clickStageSide(view.container, "left");
      expect(view.getByRole("button", { name: "Pause scenes" })).toBeTruthy();
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`1/${totalPages}`);
      currentTimeVal = 19;
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`${totalPages}/${totalPages}`);

      // Pressing Pause directly during active multi-page playback also keeps captions synced with the playing audio.
      fireEvent.click(view.getByRole("button", { name: "Pause scenes" }));
      currentTimeVal = 0.5;
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`1/${totalPages}`);
      currentTimeVal = 19;
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`${totalPages}/${totalPages}`);
    } finally {
      window.matchMedia = prevMatchMedia;
    }
  });

  test("starts a newly transitioned paginated clip on page 1 without inheriting the outgoing clip's currentTime (F-007)", () => {
    const prevMatchMedia = window.matchMedia;
    try {
      window.matchMedia = ((query: string) => ({
        matches: query.includes("max-width: 720px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      const longBeat1 =
        "Outgoing beat paragraph one sets the stage for the first half of the vote debate across the house. "
        + "Outgoing beat paragraph two expands on the trust split across the alliance table before council. "
        + "Outgoing beat paragraph three adds more reasoning so compact mobile splits multiple pages cleanly. "
        + "Outgoing beat paragraph four warns every swing voter about the looming tiebreaker tonight. "
        + "Outgoing beat paragraph five finishes the first player's full argument before the transition.";
      const longBeat2 =
        "Incoming beat paragraph one MUST appear immediately on page one after the transition completes. "
        + "Incoming beat paragraph two adds context about the rival alliance meeting in the courtyard. "
        + "Incoming beat paragraph three continues explaining why the second speaker cannot fold yet. "
        + "Incoming beat paragraph four lays out the counter-offer for the remaining players in the room. "
        + "Incoming beat paragraph five closes the second speaker's speech cleanly on the final page.";

      const twoPaginatedSnapshot: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: longBeat1,
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/pag-1?audience=public&thinking=on",
              },
              {
                ...SAMPLE_SCENES.influence[0]!.beats[1]!,
                thinking: null,
                speech: longBeat2,
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/pag-2?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={twoPaginatedSnapshot} />);
      const audioEl = view.container.querySelector("audio")!;
      let currentTimeVal = 0;
      let endedVal = false;
      Object.defineProperty(audioEl, "duration", { configurable: true, get: () => 20 });
      Object.defineProperty(audioEl, "ended", { configurable: true, get: () => endedVal });
      Object.defineProperty(audioEl, "currentTime", {
        configurable: true,
        get: () => currentTimeVal,
        set: (v: number) => {
          currentTimeVal = v;
        },
      });
      audioEl.play = () => {
        const src = audioEl.getAttribute("src") ?? audioEl.src;
        // Simulate delayed playback start/buffering on beat 2 (no immediate timeupdate).
        if (src.includes("pag-2")) {
          return new Promise<void>(() => {});
        }
        return Promise.resolve();
      };
      audioEl.pause = () => {};

      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      currentTimeVal = 19.5;
      fireEvent.timeUpdate(audioEl);
      const beat1Indicator = view.container.querySelector("[data-bubble-page-indicator]")!.textContent!;
      expect(beat1Indicator).toMatch(/^([2-9]\d*)\/\1$/);

      // End Beat 1 while currentTime is near the end -> Beat 2 must start on page 1 (NOT inherit Beat 1's final page).
      endedVal = true;
      fireEvent.ended(audioEl);
      const beat2Indicator = view.container.querySelector("[data-bubble-page-indicator]")!.textContent!;
      expect(beat2Indicator).toMatch(/^1\/[2-9]\d*$/);
      expect(view.container.querySelector("blockquote p")?.textContent).toContain("Incoming beat paragraph one");
    } finally {
      window.matchMedia = prevMatchMedia;
    }
  });

  test("retains a manually selected page across Play resume before audio metadata loads and seeks once duration becomes finite (F-010)", () => {
    const prevMatchMedia = window.matchMedia;
    try {
      window.matchMedia = ((query: string) => ({
        matches: query.includes("max-width: 720px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      const longSpeech =
        "Metadata pending paragraph one explains the opening vote count across every seat in the room. "
        + "Metadata pending paragraph two details the quiet deal struck before the doors closed tonight. "
        + "Metadata pending paragraph three pushes the remaining text cleanly onto page two on mobile. "
        + "Metadata pending paragraph four holds the closing argument that must remain visible on resume. "
        + "Metadata pending paragraph five reinforces the alliance count before ballots lock in.";

      const snap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: longSpeech,
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/meta-late?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={snap} />);
      const audioEl = view.container.querySelector("audio")!;
      let durationVal = Number.NaN;
      let currentTimeVal = 0;
      Object.defineProperty(audioEl, "duration", { configurable: true, get: () => durationVal });
      Object.defineProperty(audioEl, "currentTime", {
        configurable: true,
        get: () => currentTimeVal,
        set: (v: number) => {
          currentTimeVal = v;
        },
      });
      audioEl.play = () => Promise.resolve();
      audioEl.pause = () => {};

      // Unmute while duration is still NaN, step manually to page 2 (stays playing!), and verify deferred seek.
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      const totalPages = Number(view.container.querySelector("[data-bubble-page-indicator]")!.textContent!.split("/")[1]);
      expect(totalPages).toBeGreaterThanOrEqual(2);

      clickStageSide(view.container, "right");
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`2/${totalPages}`);
      expect(view.getByRole("button", { name: "Pause scenes" })).toBeTruthy();

      // Early timeupdate at currentTime=0 before metadata loads must NOT snap back to page 1.
      currentTimeVal = 0;
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`2/${totalPages}`);

      // Once duration becomes finite (loadedmetadata), audio seeks to page 2's start offset and stays on page 2.
      durationVal = 20;
      fireEvent.loadedMetadata(audioEl);
      expect(currentTimeVal).toBeGreaterThan(0);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`2/${totalPages}`);

      // Subsequent timeupdate at the sought position keeps page 2 active cleanly.
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`2/${totalPages}`);

      // Reverse ordering while paused (F-011): metadata arrives BEFORE Play is pressed.
      fireEvent.click(view.getByRole("button", { name: "Pause scenes" }));
      clickStageSide(view.container, "left");
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`1/${totalPages}`);
      durationVal = Number.NaN;
      clickStageSide(view.container, "right");
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`2/${totalPages}`);
      durationVal = 20;
      fireEvent.loadedMetadata(audioEl);
      fireEvent.click(view.getByRole("button", { name: "Play scenes" }));
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`2/${totalPages}`);
    } finally {
      window.matchMedia = prevMatchMedia;
    }
  });

  test("preserves unread reading position across viewport repagination and measures real DOM probes including wrapped headers and font settlement (F-003, F-004, F-006)", async () => {
    const prevMatchMedia = window.matchMedia;
    const prevGetRect = Element.prototype.getBoundingClientRect;
    const prevFonts = Object.getOwnPropertyDescriptor(document, "fonts");
    let compact = true;
    const compactListeners: Array<() => void> = [];
    let fontScale = 1;
    let resolveFonts!: () => void;
    const fontsReadyPromise = new Promise<void>((resolve) => {
      resolveFonts = resolve;
    });

    try {
      window.matchMedia = ((query: string) => ({
        get matches() {
          return query.includes("max-width: 720px") ? compact : false;
        },
        media: query,
        onchange: null,
        addEventListener: (_event: string, cb: () => void) => {
          if (query.includes("max-width: 720px")) compactListeners.push(cb);
        },
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      // Simulate realistic browser layout geometry on the offscreen measurement probe (header + body).
      Element.prototype.getBoundingClientRect = function mockProbeRect(): DOMRect {
        if (this instanceof HTMLElement && this.parentElement?.dataset.homepageMeasureProbe === "true") {
          const width = Number.parseFloat(this.style.width) || 300;
          if (this.dataset.probeRole === "header") {
            const titleText = this.firstElementChild?.textContent ?? "";
            const counterEl = this.children[1] as HTMLElement | undefined;
            const counterReserve = counterEl && counterEl.style.display !== "none" ? 50 : 0;
            const avail = Math.max(80, width - counterReserve);
            const charsPerLine = Math.max(10, Math.floor(avail / (8 * fontScale)));
            const lines = Math.max(1, Math.ceil(titleText.length / charsPerLine));
            const h = lines * 18;
            return { left: 0, top: 0, width, height: h, right: width, bottom: h, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
          }
          if (this.dataset.probeRole === "body") {
            const text = this.textContent ?? "";
            const fontSize = Number.parseFloat(this.style.fontSize) || 13;
            const lineHeight = Number.parseFloat(this.style.lineHeight) || 1.4;
            const charsPerLine = Math.max(12, Math.floor(width / (fontSize * 0.62 * fontScale)));
            const lines = Math.max(1, Math.ceil(text.length / charsPerLine));
            const h = lines * fontSize * lineHeight;
            return { left: 0, top: 0, width, height: h, right: width, bottom: h, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
          }
        }
        return prevGetRect.call(this);
      };

      Object.defineProperty(document, "fonts", {
        configurable: true,
        value: { ready: fontsReadyPromise },
      });

      const longSpeaker = "Archduchess Seraphina-Katarina of the Northern Observatory";
      const page1Lead = "Opening premise lays out the exact four-vote ledger across the room.";
      const midAnchor = "CRITICAL_UNREAD_MARKER_AT_MIDPOINT explains the hidden tiebreaker.";
      const longCopy =
        `${page1Lead} Additional context fills the upper lines of the mobile bubble cleanly so a page split happens right before the midpoint. `
        + `Extra hallway recap details fill out the remainder of the opening page so every line on compact mobile is occupied cleanly. `
        + `More background detail about yesterday's huddle pushes the marker cleanly onto page two on compact mobile screens. `
        + `${midAnchor} Final sentences close out the pitch with unmistakable clarity for every remaining player in the house.`;

      const snapshot: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                speakerName: longSpeaker,
                thinking: null,
                speech: longCopy,
                thinkingAudioUrl: null,
                audioUrl: null,
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={snapshot} />);
      const initialIndicator = view.container.querySelector("[data-bubble-page-indicator]")!;
      expect(initialIndicator).toBeTruthy();
      const compactTotal = Number(initialIndicator.textContent!.split("/")[1]);
      expect(compactTotal).toBeGreaterThanOrEqual(2);

      // Step forward cleanly with a bounded loop until the midpoint marker is on screen on compact mobile (F-009).
      let foundMarker = (view.container.querySelector("blockquote p")?.textContent ?? "").includes(
        "CRITICAL_UNREAD_MARKER_AT_MIDPOINT",
      );
      for (let step = 0; !foundMarker && step < compactTotal; step++) {
        clickStageSide(view.container, "right");
        foundMarker = (view.container.querySelector("blockquote p")?.textContent ?? "").includes(
          "CRITICAL_UNREAD_MARKER_AT_MIDPOINT",
        );
      }
      expect(foundMarker).toBe(true);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).not.toMatch(/^1\//);
      const mobilePageText = view.container.querySelector("blockquote p")!.textContent!;
      expect(mobilePageText).toContain("CRITICAL_UNREAD_MARKER_AT_MIDPOINT");

      // Widen viewport to desktop -> repagination preserves reading position without skipping unread marker (F-004).
      compact = false;
      act(() => {
        for (const cb of compactListeners) cb();
      });
      const widenedText = view.container.querySelector("blockquote p")!.textContent!;
      expect(widenedText).toContain("CRITICAL_UNREAD_MARKER_AT_MIDPOINT");

      // Return to compact mobile and settle viewport BEFORE changing fontScale so only document.fonts.ready triggers re-measurement (F-008).
      compact = true;
      act(() => {
        for (const cb of compactListeners) cb();
      });
      const preFontIndicator = view.container.querySelector("[data-bubble-page-indicator]")!;
      const preFontTotal = Number(preFontIndicator.textContent!.split("/")[1]);
      const preFontPageText = view.container.querySelector("blockquote p")!.textContent!;
      const preFontLeadingWords = preFontPageText.trim().split(/\s+/).slice(0, 4).join(" ");
      expect(preFontPageText).toContain("CRITICAL_UNREAD_MARKER_AT_MIDPOINT");

      // Now increase fontScale with viewport fixed and resolve fonts.ready -> strictly increases page count
      // while preserving the reader's current starting reading offset without skipping unread text.
      fontScale = 1.4;
      await act(async () => {
        resolveFonts();
        await fontsReadyPromise;
      });
      const postFontIndicator = view.container.querySelector("[data-bubble-page-indicator]")!;
      const postFontTotal = Number(postFontIndicator.textContent!.split("/")[1]);
      expect(postFontTotal).toBeGreaterThan(preFontTotal);
      expect(view.container.querySelector("blockquote p")?.textContent).toContain(preFontLeadingWords);
    } finally {
      Element.prototype.getBoundingClientRect = prevGetRect;
      window.matchMedia = prevMatchMedia;
      if (prevFonts) Object.defineProperty(document, "fonts", prevFonts);
      else Reflect.deleteProperty(document, "fonts");
    }
  });

  test("falls back from cutout to avatar to monogram initials without infinite retry loops (F-003)", () => {
    const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);
    const claudiaImg = view.getByAltText("Claudia") as HTMLImageElement;
    expect(claudiaImg.getAttribute("src")).toBe("/avatars/claudia-cutout.png");

    // 1st failure: falls back to avatarUrl
    fireEvent.error(claudiaImg);
    const fallbackImg = view.getByAltText("Claudia") as HTMLImageElement;
    expect(fallbackImg.getAttribute("src")).toBe("/avatars/claudia-avatar.png");

    // 2nd failure: stops retrying images and renders initials monogram
    fireEvent.error(fallbackImg);
    expect(view.queryByAltText("Claudia")).toBeNull();
    expect(view.getByText("CL")).toBeTruthy();
  });

  test("ignores stale audio play rejections after switching beats (F-011)", async () => {
    const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);
    const audioEl = view.container.querySelector("audio")!;
    let rejectFirst!: (reason?: unknown) => void;
    let playCall = 0;
    audioEl.play = () => {
      playCall += 1;
      if (playCall === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return Promise.resolve();
    };
    audioEl.pause = () => {};

    // Advance to speaking sub-phase so audio starts playing on beat 1 (stage click keeps playing)
    clickStageSide(view.container, "right");

    const audioToggle = view.getByRole("button", { name: "Unmute scene audio" });
    fireEvent.click(audioToggle);
    expect(audioToggle.getAttribute("aria-pressed")).toBe("true");

    // Advance to beat 2 speaking before first play promise rejects
    clickStageSide(view.container, "right");
    clickStageSide(view.container, "right");

    await act(async () => {
      rejectFirst(new Error("stale failure"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Audio must remain enabled for the newer beat
    expect(view.getByRole("button", { name: "Mute scene audio" }).getAttribute("aria-pressed")).toBe("true");
  });

  test("shows clean empty stage with zero hardcoded dev characters when env has no ready cuts", () => {
    const emptySnapshot: PublicHomepageScenesSnapshot = {
      schemaVersion: 2,
      generatedAt: "2026-12-06T12:00:00.000Z",
      influence: [],
      werewolf: [],
    };
    const view = render(<HomepageBroadcastStage initialScenes={emptySnapshot} />);

    expect(view.getByText("The stage is set.")).toBeTruthy();
    expect(view.queryByText(/Thinking ·/)).toBeNull();
    expect(view.queryByText("Marlow Reed")).toBeNull();
    expect(view.queryByText("Vivienne Ashcombe")).toBeNull();
  });

  test("preserves distinct loading, waking-error recovery, and genuine empty states when SSR returns null", async () => {
    let attempt = 0;
    globalThis.fetch = Object.assign(
      async () => {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ error: "Server unavailable" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(SAMPLE_SCENES), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = render(<HomepageBroadcastStage initialScenes={null} />);

    // Initial cold state shows HouseWakeNotice bar instead of falsely showing the empty catalog state
    expect(view.container.querySelector('[data-stage-status="loading"]')).toBeTruthy();
    expect(view.queryByText("The stage is set.")).toBeNull();

    // Failed fetch surfaces alert recovery state with Try again button (never falls through to empty)
    const alert = await view.findByRole("alert");
    expect(alert.getAttribute("data-testid")).toBe("house-cold-start-error");
    expect(view.queryByText("The stage is set.")).toBeNull();

    // Clicking Try again recovers cleanly into the live broadcast stage
    fireEvent.click(view.getByRole("button", { name: "Try again" }));
    expect(await view.findByText("Claudia thinks")).toBeTruthy();
  });

  test("renders SSR server HTML with curated thought bubble, cold loading bar, and genuine empty fallback cleanly (F-017)", () => {
    const populatedHtml = renderToStaticMarkup(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <HomepageHero initialScenes={SAMPLE_SCENES} recentUpdates={[]} />
      </RuntimeConfigProvider>,
    );
    expect(populatedHtml).toContain("Lock his vote before revealing mine.");
    expect(populatedHtml).toContain("data-in-scene-thinking");
    expect(populatedHtml).toContain("/games/abacus-spill/replay?seq=10");

    // SSR null (cold miss/timeout) renders the HouseWakeNotice loading bar rather than claiming an empty catalog
    const coldLoadingHtml = renderToStaticMarkup(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <HomepageHero initialScenes={null} recentUpdates={[]} />
      </RuntimeConfigProvider>,
    );
    expect(coldLoadingHtml).toContain("Opening stage");
    expect(coldLoadingHtml).not.toContain("The stage is set.");

    // Genuine empty snapshot renders the approved empty stage
    const emptyHtml = renderToStaticMarkup(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <HomepageHero
          initialScenes={{
            schemaVersion: 2,
            generatedAt: "2026-12-06T12:00:00.000Z",
            influence: [],
            werewolf: [],
          }}
          recentUpdates={[]}
        />
      </RuntimeConfigProvider>,
    );
    expect(emptyHtml).toContain("The stage is set.");
  });

  test("protects first load by waiting for initial scene assets to settle before sequential neighborhood preloading", async () => {
    const requestedUrls: string[] = [];
    const pendingByUrl = new Map<string, Array<(res: PreloadedImageResult) => void>>();
    setHomepageImageLoaderForTests(
      (url) =>
        new Promise<PreloadedImageResult>((resolve) => {
          requestedUrls.push(url);
          const list = pendingByUrl.get(url) ?? [];
          list.push(resolve);
          pendingByUrl.set(url, list);
        }),
    );

    const resolveUrl = async (url: string, res: PreloadedImageResult = { status: "ready", width: 800, height: 1200 }) => {
      await act(async () => {
        for (const fn of pendingByUrl.get(url) ?? []) fn(res);
        pendingByUrl.delete(url);
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    const multiSceneSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "inf-s0",
          backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
          beats: [{ ...SAMPLE_SCENES.influence[0]!.beats[0]!, thinking: null }],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "inf-s1",
          backdropUrl: "/visual/influence/rooms-v1/council.jpg",
          actors: [
            { playerId: "s1-p1", name: "Sera", avatarUrl: "/avatars/sera-a.png", cutoutUrl: "/avatars/sera-c.png", personaKey: "sera" },
          ],
          beats: [
            { id: "s1:b0", speakerId: "s1-p1", speakerName: "Sera", thinking: null, speech: "Scene one speech.", audioUrl: null },
          ],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "inf-s2",
          backdropUrl: "/visual/influence/rooms-v1/empower.jpg",
          actors: [
            { playerId: "s2-p1", name: "Orion", avatarUrl: "/avatars/orion-a.png", cutoutUrl: "/avatars/orion-c.png", personaKey: "orion" },
          ],
          beats: [
            { id: "s2:b0", speakerId: "s2-p1", speakerName: "Orion", thinking: null, speech: "Scene two speech.", audioUrl: null },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={multiSceneSnapshot} />);

    // First-load protection: zero background prefetches fire before ALL initial scene assets settle.
    expect(requestedUrls).toEqual([]);

    // Active hero backdrop and active speaker prioritize first-load fetching.
    const backdropImg = view.container.querySelector("img[src='/visual/influence/rooms-v1/lobby.jpg']") as HTMLImageElement;
    const claudiaImg = view.getByAltText("Claudia") as HTMLImageElement;
    const miloImg = view.getByAltText("Milo") as HTMLImageElement;
    expect(backdropImg.getAttribute("fetchpriority")).toBe("high");
    expect(claudiaImg.getAttribute("fetchpriority")).toBe("high");

    // Partial settlement (backdrop + only 1 of 2 actors) must NOT start speculative prefetch yet (F-007).
    fireEvent.load(backdropImg);
    fireEvent.load(claudiaImg);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(requestedUrls).toEqual([]);

    // Settle the final Scene 0 DOM image -> background preloader starts Scene 1 first (not Scene 2 or Werewolf yet).
    fireEvent.load(miloImg);

    await waitFor(() => {
      expect(requestedUrls).toContain("/visual/influence/rooms-v1/council.jpg");
      expect(requestedUrls).toContain("/avatars/sera-c.png");
    });
    expect(requestedUrls).not.toContain("/visual/influence/rooms-v1/empower.jpg");
    expect(requestedUrls).not.toContain("/visual/werewolf/rooms-v1/village-hall.webp");

    // Once Scene 1 settles, preloader moves sequentially to Werewolf Scene 0.
    await resolveUrl("/visual/influence/rooms-v1/council.jpg");
    await resolveUrl("/avatars/sera-c.png");
    await waitFor(() => {
      expect(requestedUrls).toContain("/visual/werewolf/rooms-v1/village-hall.webp");
      expect(requestedUrls).toContain("/avatars/kaiya.png");
      expect(requestedUrls).toContain("/avatars/marlow.png");
    });
  });

  test("starts speculative preloading after the 1400ms first-load safety cap when an initial actor stays unresolved (F-007)", async () => {
    const requestedUrls: string[] = [];
    setHomepageImageLoaderForTests(async (url) => {
      requestedUrls.push(url);
      return { status: "ready", width: 800, height: 1200 };
    });

    const twoSceneSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "inf-cap-s0",
          backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
          beats: [{ ...SAMPLE_SCENES.influence[0]!.beats[0]!, thinking: null }],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "inf-cap-s1",
          backdropUrl: "/visual/influence/rooms-v1/council.jpg",
          actors: [
            { playerId: "cap-p1", name: "Sera", avatarUrl: "/avatars/sera-a.png", cutoutUrl: "/avatars/sera-c.png", personaKey: "sera" },
          ],
          beats: [
            { id: "cap-s1:b0", speakerId: "cap-p1", speakerName: "Sera", thinking: null, speech: "Safety cap scene.", audioUrl: null },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={twoSceneSnapshot} />);
    const backdropImg = view.container.querySelector("img[src='/visual/influence/rooms-v1/lobby.jpg']") as HTMLImageElement;
    const claudiaImg = view.getByAltText("Claudia") as HTMLImageElement;

    // Leave Milo unresolved; partial settlement alone must not trigger prefetch.
    fireEvent.load(backdropImg);
    fireEvent.load(claudiaImg);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(requestedUrls).toEqual([]);

    // After the 1400ms safety cap elapses, speculative prefetch begins cleanly.
    await waitFor(
      () => {
        expect(requestedUrls).toContain("/visual/influence/rooms-v1/council.jpg");
        expect(requestedUrls).toContain("/avatars/sera-c.png");
      },
      { timeout: 2200 },
    );
  });

  test("debounces rapid clicks across uncached scenes and waits until all backdrop and cast assets load before atomic swap", async () => {
    const requestedUrls: string[] = [];
    const pendingByUrl = new Map<string, Array<(res: PreloadedImageResult) => void>>();
    setHomepageImageLoaderForTests(
      (url) =>
        new Promise<PreloadedImageResult>((resolve) => {
          requestedUrls.push(url);
          const list = pendingByUrl.get(url) ?? [];
          list.push(resolve);
          pendingByUrl.set(url, list);
        }),
    );

    const resolveUrl = async (url: string, res: PreloadedImageResult = { status: "ready", width: 800, height: 1200 }) => {
      await act(async () => {
        for (const fn of pendingByUrl.get(url) ?? []) fn(res);
        pendingByUrl.delete(url);
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    const multiSceneSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "inf-s0",
          backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
          beats: [
            { id: "s0:b0", speakerId: "p1", speakerName: "Claudia", thinking: "Initial thought.", speech: "Initial speech.", audioUrl: null },
          ],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "inf-s1",
          backdropUrl: "/visual/influence/rooms-v1/mingle-2.jpg",
          actors: [
            { playerId: "s1-p1", name: "Sera", avatarUrl: "/avatars/sera-a.png", cutoutUrl: "/avatars/sera-c.png", personaKey: "sera" },
          ],
          beats: [
            { id: "s1:b0", speakerId: "s1-p1", speakerName: "Sera", thinking: null, speech: "Skipped scene one text.", audioUrl: null },
          ],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "inf-s2",
          backdropUrl: "/visual/influence/rooms-v1/council.jpg",
          actors: [
            { playerId: "s2-p1", name: "Orion", avatarUrl: "/avatars/orion-a.png", cutoutUrl: "/avatars/orion-c.png", personaKey: "orion" },
            { playerId: "s2-p2", name: "Lyra", avatarUrl: "/avatars/lyra-a.png", cutoutUrl: "/avatars/lyra-c.png", personaKey: "lyra" },
          ],
          beats: [
            { id: "s2:b0", speakerId: "s2-p1", speakerName: "Orion", thinking: null, speech: "Landed scene two text.", audioUrl: null },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={multiSceneSnapshot} />);

    // Same-scene step (thinking -> speaking) is still 0ms instantaneous.
    clickStageSide(view.container, "right");
    expect(view.getByText("Initial speech.")).toBeTruthy();
    expect(requestedUrls).toEqual([]);

    // Rapidly click right TWICE within the debounce window (Scene 0 -> Scene 1 -> Scene 2).
    clickStageSide(view.container, "right");
    clickStageSide(view.container, "right");

    // Current Scene 0 remains intact; neither skipped Scene 1 nor uncached Scene 2 text flashes early.
    expect(view.getByText("Initial speech.")).toBeTruthy();
    expect(view.queryByText("Skipped scene one text.")).toBeNull();
    expect(view.queryByText("Landed scene two text.")).toBeNull();
    expect(requestedUrls).toEqual([]);

    // After the 120ms debounce window, ONLY Scene 2's assets are requested (skipped Scene 1 is never fetched).
    await waitFor(
      () => {
        expect(requestedUrls).toContain("/visual/influence/rooms-v1/council.jpg");
        expect(requestedUrls).toContain("/avatars/orion-c.png");
        expect(requestedUrls).toContain("/avatars/lyra-c.png");
      },
      { timeout: 500 },
    );
    expect(requestedUrls).not.toContain("/visual/influence/rooms-v1/mingle-2.jpg");
    expect(requestedUrls).not.toContain("/avatars/sera-c.png");

    // Partial completion (backdrop + only 1 of 2 actors loaded) must NOT render text early.
    await resolveUrl("/visual/influence/rooms-v1/council.jpg");
    await resolveUrl("/avatars/orion-c.png");
    expect(view.getByText("Initial speech.")).toBeTruthy();
    expect(view.queryByText("Landed scene two text.")).toBeNull();

    // Resolving the final actor commits the entire Scene 2 atomically (backdrop + both actors + text).
    await resolveUrl("/avatars/lyra-c.png");
    await waitFor(() => {
      expect(view.getByText("Landed scene two text.")).toBeTruthy();
    });
    expect(view.getByAltText("Orion").getAttribute("src")).toBe("/avatars/orion-c.png");
    expect(view.getByAltText("Lyra").getAttribute("src")).toBe("/avatars/lyra-c.png");
    expect(view.container.querySelector("img[src='/visual/influence/rooms-v1/council.jpg']")).toBeTruthy();
  });

  test("resolves cutout-to-avatar fallback during preload before switching kinds and bounds hung images with a timeout", async () => {
    const requestedUrls: string[] = [];
    setHomepageImageLoaderForTests(async (url) => {
      requestedUrls.push(url);
      if (url === "/avatars/kaiya-broken-cutout.png") {
        return { status: "error", width: 0, height: 0 };
      }
      if (url === "/avatars/hung.png") {
        return new Promise<PreloadedImageResult>(() => {});
      }
      return { status: "ready", width: 512, height: 512 };
    });

    const fallbackSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      werewolf: [
        {
          ...SAMPLE_SCENES.werewolf[0]!,
          actors: [
            {
              playerId: "w1",
              name: "Kaiya",
              avatarUrl: "/avatars/kaiya-avatar.png",
              cutoutUrl: "/avatars/kaiya-broken-cutout.png",
              personaKey: "kaiya",
            },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={fallbackSnapshot} />);
    const wolfBtn = view.getByRole("button", { name: "Werewolf" });
    fireEvent.click(wolfBtn);

    // Tab immediately reflects pressed state while Werewolf scene preloads.
    expect(wolfBtn.getAttribute("aria-pressed")).toBe("true");

    await waitFor(() => {
      expect(view.getByText(/I checked Marlow last night/)).toBeTruthy();
    });

    // Broken cutout was already resolved to avatarUrl during preload -> <img> mounts directly on avatarUrl.
    expect(requestedUrls).toContain("/avatars/kaiya-broken-cutout.png");
    expect(requestedUrls).toContain("/avatars/kaiya-avatar.png");
    expect(view.getByAltText("Kaiya").getAttribute("src")).toBe("/avatars/kaiya-avatar.png");

    // Hung asset respects bounded timeout so transitions can never stall forever.
    const timedOut = await preloadSceneAssets(
      {
        ...fallbackSnapshot.werewolf[0]!,
        id: "hung-scene",
        backdropUrl: "/avatars/hung.png",
        actors: [],
      },
      { timeoutMs: 25 },
    );
    expect(timedOut).toBe(false);
  });

  test("superseding an in-flight preload ignores stale completion so the latest target stays committed (F-006)", async () => {
    const requestedUrls: string[] = [];
    const pendingByUrl = new Map<string, Array<(res: PreloadedImageResult) => void>>();
    setHomepageImageLoaderForTests(
      (url) =>
        new Promise<PreloadedImageResult>((resolve) => {
          requestedUrls.push(url);
          const list = pendingByUrl.get(url) ?? [];
          list.push(resolve);
          pendingByUrl.set(url, list);
        }),
    );

    const resolveUrl = async (url: string, res: PreloadedImageResult = { status: "ready", width: 800, height: 1200 }) => {
      await act(async () => {
        for (const fn of pendingByUrl.get(url) ?? []) fn(res);
        pendingByUrl.delete(url);
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    const threeSceneSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "sup-s0",
          backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
          beats: [{ id: "sup0:b0", speakerId: "p1", speakerName: "Claudia", thinking: null, speech: "Scene zero text.", audioUrl: null }],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "sup-s1",
          backdropUrl: "/visual/influence/rooms-v1/mingle-2.jpg",
          actors: [{ playerId: "s1-p1", name: "Sera", avatarUrl: "/avatars/sera-a.png", cutoutUrl: "/avatars/sera-c.png", personaKey: "sera" }],
          beats: [{ id: "sup1:b0", speakerId: "s1-p1", speakerName: "Sera", thinking: null, speech: "Stale scene one text.", audioUrl: null }],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "sup-s2",
          backdropUrl: "/visual/influence/rooms-v1/council.jpg",
          actors: [{ playerId: "s2-p1", name: "Orion", avatarUrl: "/avatars/orion-a.png", cutoutUrl: "/avatars/orion-c.png", personaKey: "orion" }],
          beats: [{ id: "sup2:b0", speakerId: "s2-p1", speakerName: "Orion", thinking: null, speech: "Newest scene two text.", audioUrl: null }],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={threeSceneSnapshot} />);

    // Click to Scene 1 and let its debounce expire so Scene 1's preload is genuinely in flight.
    clickStageSide(view.container, "right");
    await waitFor(
      () => {
        expect(requestedUrls).toContain("/visual/influence/rooms-v1/mingle-2.jpg");
        expect(requestedUrls).toContain("/avatars/sera-c.png");
      },
      { timeout: 500 },
    );

    // Supersede with click to Scene 2 while Scene 1 is still loading.
    clickStageSide(view.container, "right");
    await waitFor(
      () => {
        expect(requestedUrls).toContain("/visual/influence/rooms-v1/council.jpg");
        expect(requestedUrls).toContain("/avatars/orion-c.png");
      },
      { timeout: 500 },
    );

    // Resolve newer Scene 2 first -> commits Scene 2 cleanly.
    await resolveUrl("/visual/influence/rooms-v1/council.jpg");
    await resolveUrl("/avatars/orion-c.png");
    await waitFor(() => {
      expect(view.getByText("Newest scene two text.")).toBeTruthy();
    });
    expect(view.container.querySelector("section")?.getAttribute("data-scene-loading")).toBeNull();

    // Now resolve the superseded Scene 1 late -> Scene 2 must remain intact.
    await resolveUrl("/visual/influence/rooms-v1/mingle-2.jpg");
    await resolveUrl("/avatars/sera-c.png");
    expect(view.getByText("Newest scene two text.")).toBeTruthy();
    expect(view.queryByText("Stale scene one text.")).toBeNull();
    expect(view.getByAltText("Orion").getAttribute("src")).toBe("/avatars/orion-c.png");
  });

  test("recovers from a hung target image at the stage timeout, clears loading state, and keeps navigation working (F-005)", async () => {
    setHomepageImageLoaderForTests((url) => {
      if (url === "/avatars/hung-stage-cutout.png") {
        return new Promise<PreloadedImageResult>(() => {});
      }
      return Promise.resolve({ status: "ready", width: 800, height: 1200 });
    });

    const hungSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      werewolf: [
        {
          ...SAMPLE_SCENES.werewolf[0]!,
          id: "wolf-hung",
          actors: [
            { playerId: "w-hung", name: "HungWolf", avatarUrl: null, cutoutUrl: "/avatars/hung-stage-cutout.png", personaKey: "hung" },
          ],
          beats: [{ id: "wh:1", speakerId: "w-hung", speakerName: "HungWolf", thinking: null, speech: "Recovered after timeout.", audioUrl: null }],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={hungSnapshot} />);
    const stage = view.container.querySelector("section") as HTMLElement;

    // Switch to Werewolf whose actor image hangs forever.
    fireEvent.click(view.getByRole("button", { name: "Werewolf" }));
    expect(view.getByText(/Lock his vote before revealing mine/)).toBeTruthy();

    // After 180ms grace delay, subtle loading hint activates while old scene stays visible.
    await waitFor(
      () => {
        expect(stage.getAttribute("data-scene-loading")).toBe("true");
      },
      { timeout: 600 },
    );
    expect(view.queryByText("Recovered after timeout.")).toBeNull();

    // At the 1800ms stage timeout deadline, the target commits and loading hint clears.
    await waitFor(
      () => {
        expect(view.getByText("Recovered after timeout.")).toBeTruthy();
      },
      { timeout: 2600 },
    );
    expect(stage.getAttribute("data-scene-loading")).toBeNull();

    // Subsequent navigation back to Influence still works cleanly.
    fireEvent.click(view.getByRole("button", { name: "Influence" }));
    await waitFor(() => {
      expect(view.getByText(/Lock his vote before revealing mine/)).toBeTruthy();
    });
  });

  test("preserves paused audio completion when reversing an uncached pending transition so Play advances (F-001)", async () => {
    const pendingByUrl = new Map<string, Array<(res: PreloadedImageResult) => void>>();
    setHomepageImageLoaderForTests(
      (url) =>
        new Promise<PreloadedImageResult>((resolve) => {
          const list = pendingByUrl.get(url) ?? [];
          list.push(resolve);
          pendingByUrl.set(url, list);
        }),
    );
    const resolveAll = async () => {
      await act(async () => {
        for (const list of pendingByUrl.values()) {
          for (const fn of list) fn({ status: "ready", width: 800, height: 1200 });
        }
        pendingByUrl.clear();
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    const audioSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "aud-s0",
          backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
          beats: [
            {
              id: "aud0:b0",
              speakerId: "p1",
              speakerName: "Claudia",
              thinking: null,
              speech: "Final spoken clip of scene zero.",
              audioUrl: "/api/games/inf-1/audio/v1?audience=public&thinking=off",
            },
          ],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "aud-s1",
          backdropUrl: "/visual/influence/rooms-v1/council.jpg",
          actors: [{ playerId: "s1-p1", name: "Sera", avatarUrl: "/avatars/sera-a.png", cutoutUrl: "/avatars/sera-c.png", personaKey: "sera" }],
          beats: [{ id: "aud1:b0", speakerId: "s1-p1", speakerName: "Sera", thinking: null, speech: "Next scene after play.", audioUrl: null }],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={audioSnapshot} />);
    const audioEl = view.container.querySelector("audio")!;
    audioEl.play = () => Promise.resolve();
    audioEl.pause = () => {};

    // Enable audio, pause, and let the final clip of Scene 0 end while paused.
    fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
    fireEvent.click(view.getByRole("button", { name: "Pause scenes" }));
    fireEvent.ended(audioEl);

    // Click forward to uncached Scene 1 and immediately click backward before debounce expires.
    clickStageSide(view.container, "right");
    clickStageSide(view.container, "left");
    expect(view.getByText("Final spoken clip of scene zero.")).toBeTruthy();

    // Pressing Play must consume the preserved audioEndedKey and advance into Scene 1 once loaded.
    fireEvent.click(view.getByRole("button", { name: "Play scenes" }));
    await waitFor(() => {
      expect(pendingByUrl.size).toBeGreaterThan(0);
    });
    await resolveAll();
    await waitFor(() => {
      expect(view.getByText("Next scene after play.")).toBeTruthy();
    });
  });

  test("cancels an in-flight automatic scene transition when the visitor presses Pause (F-002)", async () => {
    const pendingByUrl = new Map<string, Array<(res: PreloadedImageResult) => void>>();
    setHomepageImageLoaderForTests(
      (url) =>
        new Promise<PreloadedImageResult>((resolve) => {
          const list = pendingByUrl.get(url) ?? [];
          list.push(resolve);
          pendingByUrl.set(url, list);
        }),
    );
    const resolveAll = async () => {
      await act(async () => {
        for (const list of pendingByUrl.values()) {
          for (const fn of list) fn({ status: "ready", width: 800, height: 1200 });
        }
        pendingByUrl.clear();
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    const autoSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "auto-s0",
          backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
          beats: [
            {
              id: "auto0:b0",
              speakerId: "p1",
              speakerName: "Claudia",
              thinking: null,
              speech: "Paused scene stays visible.",
              audioUrl: "/api/games/inf-1/audio/v1?audience=public&thinking=off",
            },
          ],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "auto-s1",
          backdropUrl: "/visual/influence/rooms-v1/council.jpg",
          actors: [{ playerId: "s1-p1", name: "Sera", avatarUrl: "/avatars/sera-a.png", cutoutUrl: "/avatars/sera-c.png", personaKey: "sera" }],
          beats: [{ id: "auto1:b0", speakerId: "s1-p1", speakerName: "Sera", thinking: null, speech: "Autoplay target scene.", audioUrl: null }],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={autoSnapshot} />);
    const audioEl = view.container.querySelector("audio")!;
    audioEl.play = () => Promise.resolve();
    audioEl.pause = () => {};

    // Unmute and end Scene 0's clip -> triggers an automatic transition to uncached Scene 1.
    fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
    fireEvent.ended(audioEl);
    await waitFor(() => {
      expect(pendingByUrl.has("/visual/influence/rooms-v1/council.jpg")).toBe(true);
    });

    // Visitor presses Pause before Scene 1 finishes loading.
    fireEvent.click(view.getByRole("button", { name: "Pause scenes" }));

    // Even after Scene 1's assets finish loading, the paused Scene 0 must remain visible.
    await resolveAll();
    expect(view.getByText("Paused scene stays visible.")).toBeTruthy();
    expect(view.queryByText("Autoplay target scene.")).toBeNull();

    // Resuming Play immediately advances into the now-cached Scene 1.
    fireEvent.click(view.getByRole("button", { name: "Play scenes" }));
    await waitFor(() => {
      expect(view.getByText("Autoplay target scene.")).toBeTruthy();
    });
  });

  test("speculative preload queue moves past a hung next-scene image to preload other game kind and previous scene (F-003)", async () => {
    const requestedUrls: string[] = [];
    setHomepageImageLoaderForTests((url) => {
      requestedUrls.push(url);
      if (url === "/avatars/hung-next-cutout.png") {
        return new Promise<PreloadedImageResult>(() => {});
      }
      return Promise.resolve({ status: "ready", width: 800, height: 1200 });
    });

    const queueSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "q-s0",
          backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
          beats: [{ ...SAMPLE_SCENES.influence[0]!.beats[0]!, thinking: null }],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "q-s1",
          backdropUrl: "/visual/influence/rooms-v1/mingle-3.jpg",
          actors: [{ playerId: "q1-p1", name: "HungNext", avatarUrl: null, cutoutUrl: "/avatars/hung-next-cutout.png", personaKey: "hn" }],
          beats: [{ id: "q1:b0", speakerId: "q1-p1", speakerName: "HungNext", thinking: null, speech: "Hung next.", audioUrl: null }],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "q-s2",
          backdropUrl: "/visual/influence/rooms-v1/empower.jpg",
          actors: [{ playerId: "q2-p1", name: "PrevActor", avatarUrl: null, cutoutUrl: "/avatars/prev-actor.png", personaKey: "pa" }],
          beats: [{ id: "q2:b0", speakerId: "q2-p1", speakerName: "PrevActor", thinking: null, speech: "Prev scene.", audioUrl: null }],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={queueSnapshot} />);

    // Settle initial Scene 0 immediately.
    fireEvent.load(view.container.querySelector("img[src='/visual/influence/rooms-v1/lobby.jpg']")!);
    fireEvent.load(view.getByAltText("Claudia"));
    fireEvent.load(view.getByAltText("Milo"));

    // Scene 1 starts preloading first and hangs on /avatars/hung-next-cutout.png.
    await waitFor(() => {
      expect(requestedUrls).toContain("/avatars/hung-next-cutout.png");
    });

    // After the bounded speculative timeout, the queue advances to Werewolf[0] and prev Scene 2.
    await waitFor(
      () => {
        expect(requestedUrls).toContain("/visual/werewolf/rooms-v1/village-hall.webp");
        expect(requestedUrls).toContain("/visual/influence/rooms-v1/empower.jpg");
        expect(requestedUrls).toContain("/avatars/prev-actor.png");
      },
      { timeout: 3000 },
    );
  });

  test("keeps a single steady backdrop img node across scene transitions with no cross-dissolve layer", () => {
    const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);
    const initialImgs = view.container.querySelectorAll("img[alt='']");
    expect(initialImgs).toHaveLength(1);
    const persistentBackdropNode = initialImgs[0]!;
    expect(persistentBackdropNode.getAttribute("src")).toBe("/home/influence-home-background.png");

    // Switching to Werewolf swaps src on the exact same persistent <img> node without adding a second dissolve layer.
    fireEvent.click(view.getByRole("button", { name: "Werewolf" }));
    const nextImgs = view.container.querySelectorAll("img[alt='']");
    expect(nextImgs).toHaveLength(1);
    expect(nextImgs[0]).toBe(persistentBackdropNode);
    expect(nextImgs[0]?.getAttribute("src")).toBe("/visual/werewolf/rooms-v1/village-hall.webp");
    expect(nextImgs[0]?.getAttribute("data-pending-load")).toBeNull();
  });

  test("hides stale previous room if a stalled destination backdrop commits after preload timeout, then reveals on load (F-001)", async () => {
    setHomepageImageLoaderForTests((url) => {
      if (url === "/visual/werewolf/rooms-v1/stalled-village.webp") {
        return new Promise<PreloadedImageResult>(() => {});
      }
      return Promise.resolve({ status: "ready", width: 1672, height: 941 });
    });

    const stalledBackdropSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      werewolf: [
        {
          ...SAMPLE_SCENES.werewolf[0]!,
          id: "wolf-stalled-bg",
          backdropUrl: "/visual/werewolf/rooms-v1/stalled-village.webp",
          beats: [{ id: "wsb:1", speakerId: "w1", speakerName: "Kaiya", thinking: null, speech: "Werewolf after stalled backdrop.", audioUrl: null }],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={stalledBackdropSnapshot} />);
    const backdropImg = view.container.querySelector("img[alt='']") as HTMLImageElement;
    // Initial SSR backdrop is immediately visible (never gated by data-pending-load).
    expect(backdropImg.getAttribute("data-pending-load")).toBeNull();

    // Switch to Werewolf whose backdrop stalls past the 1800ms preload timeout.
    fireEvent.click(view.getByRole("button", { name: "Werewolf" }));
    await waitFor(
      () => {
        expect(view.getByText("Werewolf after stalled backdrop.")).toBeTruthy();
      },
      { timeout: 2600 },
    );

    // Same persistent <img> node hides the stale Influence bitmap until the destination backdrop finishes loading.
    expect(view.container.querySelectorAll("img[alt='']")).toHaveLength(1);
    expect(backdropImg.getAttribute("src")).toBe("/visual/werewolf/rooms-v1/stalled-village.webp");
    expect(backdropImg.getAttribute("data-pending-load")).toBe("true");

    // Once the destination backdrop loads, it becomes visible immediately.
    fireEvent.load(backdropImg);
    expect(backdropImg.getAttribute("data-pending-load")).toBeNull();
  });

  test("keeps stale previous room hidden after a failed backdrop preload until the visible img settles (F-002)", async () => {
    setHomepageImageLoaderForTests(async (url) => {
      if (url === "/visual/werewolf/rooms-v1/failed-village.webp") {
        return { status: "error", width: 0, height: 0 };
      }
      return { status: "ready", width: 1672, height: 941 };
    });

    const failedBackdropSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      werewolf: [
        {
          ...SAMPLE_SCENES.werewolf[0]!,
          id: "wolf-failed-bg",
          backdropUrl: "/visual/werewolf/rooms-v1/failed-village.webp",
          beats: [{ id: "wfb:1", speakerId: "w1", speakerName: "Kaiya", thinking: null, speech: "Werewolf after failed backdrop preload.", audioUrl: null }],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={failedBackdropSnapshot} />);
    const backdropImg = view.container.querySelector("img[alt='']") as HTMLImageElement;

    // Switch to Werewolf: preload errors terminally so transition commits promptly,
    // while stale Influence bitmap remains hidden until the visible <img> resolves or errors.
    fireEvent.click(view.getByRole("button", { name: "Werewolf" }));
    await waitFor(() => {
      expect(view.getByText("Werewolf after failed backdrop preload.")).toBeTruthy();
    });
    expect(backdropImg.getAttribute("src")).toBe("/visual/werewolf/rooms-v1/failed-village.webp");
    expect(backdropImg.getAttribute("data-pending-load")).toBe("true");

    // Once the visible <img> settles on error (or load), pending state clears.
    fireEvent.error(backdropImg);
    expect(backdropImg.getAttribute("data-pending-load")).toBeNull();
  });

  test("does not replay a completed audio clip on visibility restoration while resuming an uncached transition (F-008)", async () => {
    const pendingByUrl = new Map<string, Array<(res: PreloadedImageResult) => void>>();
    setHomepageImageLoaderForTests(
      (url) =>
        new Promise<PreloadedImageResult>((resolve) => {
          const list = pendingByUrl.get(url) ?? [];
          list.push(resolve);
          pendingByUrl.set(url, list);
        }),
    );
    const resolveAll = async () => {
      await act(async () => {
        for (const list of pendingByUrl.values()) {
          for (const fn of list) fn({ status: "ready", width: 800, height: 1200 });
        }
        pendingByUrl.clear();
        await new Promise((r) => setTimeout(r, 0));
      });
    };

    const audioSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "vis-s0",
          backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
          beats: [
            {
              id: "vis0:b0",
              speakerId: "p1",
              speakerName: "Claudia",
              thinking: null,
              speech: "Completed audio clip.",
              audioUrl: "/api/games/inf-1/audio/v1?audience=public&thinking=off",
            },
          ],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "vis-s1",
          backdropUrl: "/visual/influence/rooms-v1/council.jpg",
          actors: [{ playerId: "s1-p1", name: "Sera", avatarUrl: "/avatars/sera-a.png", cutoutUrl: "/avatars/sera-c.png", personaKey: "sera" }],
          beats: [{ id: "vis1:b0", speakerId: "s1-p1", speakerName: "Sera", thinking: null, speech: "Resumed next scene.", audioUrl: null }],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={audioSnapshot} />);
    const audioEl = view.container.querySelector("audio")!;
    let playCalls = 0;
    audioEl.play = () => {
      playCalls += 1;
      return Promise.resolve();
    };
    audioEl.pause = () => {};

    // Unmute -> plays clip once (playCalls === 1), then clip ends and starts uncached Scene 1 transition.
    fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
    expect(playCalls).toBe(1);
    fireEvent.ended(audioEl);
    await waitFor(() => {
      expect(pendingByUrl.has("/visual/influence/rooms-v1/council.jpg")).toBe(true);
    });

    // Hide tab (cancels auto transition while preserving audioEndedKey) and restore tab.
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    fireEvent(document, new Event("visibilitychange"));
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    fireEvent(document, new Event("visibilitychange"));

    // Completed clip must NOT call play() again; resolving Scene 1 commits cleanly.
    expect(playCalls).toBe(1);
    await resolveAll();
    await waitFor(() => {
      expect(view.getByText("Resumed next scene.")).toBeTruthy();
    });
    expect(playCalls).toBe(1);
  });

  test("activates thinking audio synchronously during Unmute click dispatch, keeps playback running while hovered/focused on Unmute, and advances through thinking -> speaking clips", () => {
    const thinkingAudioSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          beats: [
            {
              ...SAMPLE_SCENES.influence[0]!.beats[0]!,
              thinkingAudioUrl: "/api/games/inf-1/audio/v1-think?audience=public&thinking=on",
              audioUrl: "/api/games/inf-1/audio/v1-speech?audience=public&thinking=on",
            },
            {
              ...SAMPLE_SCENES.influence[0]!.beats[1]!,
              thinkingAudioUrl: "/api/games/inf-1/audio/v2-think?audience=public&thinking=on",
              audioUrl: "/api/games/inf-1/audio/v2-speech?audience=public&thinking=on",
            },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={thinkingAudioSnapshot} />);
    const stage = view.container.querySelector("section")!;
    const audioEl = view.container.querySelector("audio")!;
    const unmuteBtn = view.getByRole("button", { name: "Unmute scene audio" });
    const playedEvents: Array<{ src: string; pressedBeforeCommit: string | null }> = [];
    audioEl.play = () => {
      playedEvents.push({
        src: audioEl.getAttribute("src") ?? audioEl.src,
        pressedBeforeCommit: unmuteBtn.getAttribute("aria-pressed"),
      });
      return Promise.resolve();
    };
    audioEl.pause = () => {};

    // Simulate desktop visitor moving cursor onto stage, focusing Unmute, and clicking Unmute on thinking sub-phase.
    fireEvent.mouseEnter(stage);
    fireEvent.focus(unmuteBtn);

    let playedDuringClickDispatch: string[] = [];
    const onWindowClick = () => {
      playedDuringClickDispatch = playedEvents.map((e) => e.src);
    };
    window.addEventListener("click", onWindowClick);
    try {
      fireEvent.click(unmuteBtn);
    } finally {
      window.removeEventListener("click", onWindowClick);
    }

    // Play MUST happen synchronously during click dispatch (before React commits state / flushes useEffect),
    // and must NOT trigger a duplicate play in the post-commit useEffect.
    expect(playedDuringClickDispatch).toEqual([
      "/api/games/inf-1/audio/v1-think?audience=public&thinking=on",
    ]);
    expect(playedEvents).toEqual([
      {
        src: "/api/games/inf-1/audio/v1-think?audience=public&thinking=on",
        pressedBeforeCommit: "false",
      },
    ]);
    expect(view.getByText("Claudia thinks")).toBeTruthy();

    // Ending thinking audio must advance immediately to speaking even though pointer/focus stayed on Unmute.
    fireEvent.ended(audioEl);
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
    expect(playedEvents.map((e) => e.src)).toEqual([
      "/api/games/inf-1/audio/v1-think?audience=public&thinking=on",
      "/api/games/inf-1/audio/v1-speech?audience=public&thinking=on",
    ]);

    // Ending speaking audio advances into Milo's thinking clip automatically.
    fireEvent.ended(audioEl);
    expect(view.getByText("Milo thinks")).toBeTruthy();
    expect(playedEvents.at(-1)?.src).toBe("/api/games/inf-1/audio/v2-think?audience=public&thinking=on");

    // Leaving and re-entering the stage must NOT silently pause advancement.
    fireEvent.mouseLeave(stage);
    fireEvent.mouseEnter(stage);
    fireEvent.ended(audioEl);
    expect(view.getByText(/Deal\. We survive tonight together/)).toBeTruthy();
  });

  test("unlocks audio synchronously with a muted silent clip when unmuted on a text-only thinking beat and hands off audibly to speaking", async () => {
    setHomepageImageLoaderForTests(async () => ({ status: "ready", width: 800, height: 1200 }));
    const timers = installFakeWindowTimers();
    try {
      const textOnlyThinkingSnapshot: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/v1-speech?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={textOnlyThinkingSnapshot} />);
      const audioEl = view.container.querySelector("audio")!;
      const unmuteBtn = view.getByRole("button", { name: "Unmute scene audio" });
      const playCalls: Array<{ src: string; muted: boolean; pressed: string | null }> = [];
      let pauseCount = 0;
      audioEl.play = () => {
        playCalls.push({
          src: audioEl.getAttribute("src") ?? audioEl.src,
          muted: audioEl.muted,
          pressed: unmuteBtn.getAttribute("aria-pressed"),
        });
        return Promise.resolve();
      };
      audioEl.pause = () => {
        pauseCount += 1;
      };

      let callsDuringClickDispatch = 0;
      const onWindowClick = () => {
        callsDuringClickDispatch = playCalls.length;
      };
      window.addEventListener("click", onWindowClick);
      try {
        fireEvent.click(unmuteBtn);
      } finally {
        window.removeEventListener("click", onWindowClick);
      }

      // Silent unlock runs synchronously during the click gesture with muted=true.
      expect(callsDuringClickDispatch).toBe(1);
      expect(playCalls).toHaveLength(1);
      expect(playCalls[0]!.src.startsWith("data:audio/wav;base64,")).toBe(true);
      expect(playCalls[0]!.muted).toBe(true);
      expect(playCalls[0]!.pressed).toBe("false");

      // Flush unlock Promise resolution -> element pauses and unmutes for subsequent clips.
      await act(async () => {
        await Promise.resolve();
      });
      expect(pauseCount).toBeGreaterThanOrEqual(1);
      expect(audioEl.muted).toBe(false);

      // Reading timer advances from text-only thinking to audible speaking clip.
      timers.advanceBy(8000);
      expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
      expect(playCalls).toHaveLength(2);
      expect(playCalls[1]).toEqual({
        src: "/api/games/inf-1/audio/v1-speech?audience=public&thinking=on",
        muted: false,
        pressed: "true",
      });
    } finally {
      timers.restore();
    }
  });

  test("ignores touch-simulated mouseEnter after tapping Unmute and automatically recovers from NotAllowedError, media errors, and non-NotAllowedError rejections", async () => {
    const timers = installFakeWindowTimers();
    try {
      const twoBeatSnapshot: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinkingAudioUrl: "/api/games/inf-1/audio/v1-think?audience=public&thinking=on",
                audioUrl: "/api/games/inf-1/audio/v1-speech?audience=public&thinking=on",
              },
              {
                ...SAMPLE_SCENES.influence[0]!.beats[1]!,
                thinkingAudioUrl: "/api/games/inf-1/audio/v2-think?audience=public&thinking=on",
                audioUrl: "/api/games/inf-1/audio/v2-speech?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={twoBeatSnapshot} />);
      const stage = view.container.querySelector("section")!;
      const audioEl = view.container.querySelector("audio")!;
      let nextPlayBehavior: "not-allowed" | "not-supported" | "ok" = "not-allowed";
      const playedSrcs: string[] = [];
      audioEl.play = () => {
        playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
        if (nextPlayBehavior === "not-allowed") {
          const err = new Error("Autoplay blocked");
          err.name = "NotAllowedError";
          return Promise.reject(err);
        }
        if (nextPlayBehavior === "not-supported") {
          const err = new Error("Unsupported media source");
          err.name = "NotSupportedError";
          return Promise.reject(err);
        }
        return Promise.resolve();
      };
      audioEl.pause = () => {};

      // 1. NotAllowedError cleanly re-mutes so timed playback resumes instead of stranding the stage.
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      await waitFor(() => {
        expect(view.getByRole("button", { name: "Unmute scene audio" }).getAttribute("aria-pressed")).toBe("false");
      });

      // 2. Touch tap followed by synthetic mouseEnter AFTER the click must NOT cancel hoverOverridePlay or freeze playback.
      nextPlayBehavior = "ok";
      fireEvent.pointerDown(stage, { pointerId: 9, pointerType: "touch", clientX: 300, clientY: 600, button: 0 });
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      fireEvent.mouseEnter(stage);
      expect(view.getByRole("button", { name: "Mute scene audio" }).getAttribute("aria-pressed")).toBe("true");

      // 3. Per-clip media error on Beat 1 thinking keeps audioEnabled=true and advances AUTOMATICALLY via reading timer (no manual click).
      nextPlayBehavior = "not-supported";
      fireEvent.error(audioEl);
      expect(view.getByRole("button", { name: "Mute scene audio" }).getAttribute("aria-pressed")).toBe("true");
      timers.advanceBy(8000);
      expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
      expect(playedSrcs.at(-1)).toBe("/api/games/inf-1/audio/v1-speech?audience=public&thinking=on");

      // 4. Non-NotAllowedError play() rejection on Beat 1 speaking keeps audioEnabled=true and advances AUTOMATICALLY via reading timer into Beat 2 thinking.
      await act(async () => {
        await Promise.resolve();
      });
      expect(view.getByRole("button", { name: "Mute scene audio" }).getAttribute("aria-pressed")).toBe("true");
      nextPlayBehavior = "ok";
      timers.advanceBy(8000);
      expect(view.getByText("Milo thinks")).toBeTruthy();
      expect(playedSrcs.at(-1)).toBe("/api/games/inf-1/audio/v2-think?audience=public&thinking=on");

      // 5. And Beat 2 thinking audio completion still advances automatically (confirming post-click touch mouseEnter did not set hovered=true).
      fireEvent.ended(audioEl);
      expect(view.getByText(/Deal\. We survive tonight together/)).toBeTruthy();
      expect(playedSrcs.at(-1)).toBe("/api/games/inf-1/audio/v2-speech?audience=public&thinking=on");
    } finally {
      timers.restore();
    }
  });

  test("recovers automatically when buffering audio stalls with paused=false and an unresolved play() promise, then plays the next clip", () => {
    setHomepageImageLoaderForTests(async () => ({ status: "ready", width: 800, height: 1200 }));
    const timers = installFakeWindowTimers();
    try {
      const stalledSnapshot: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinkingAudioUrl: "/api/games/inf-1/audio/v1-think-stall?audience=public&thinking=on",
                audioUrl: "/api/games/inf-1/audio/v1-speech-ok?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={stalledSnapshot} />);
      const audioEl = view.container.querySelector("audio")!;
      let pausedState = true;
      let currentTimeState = 0;
      Object.defineProperty(audioEl, "paused", {
        configurable: true,
        get: () => pausedState,
      });
      Object.defineProperty(audioEl, "ended", {
        configurable: true,
        get: () => false,
      });
      Object.defineProperty(audioEl, "currentTime", {
        configurable: true,
        get: () => currentTimeState,
        set: (value: number) => {
          currentTimeState = value;
        },
      });

      const playedSrcs: string[] = [];
      let pauseCalls = 0;
      audioEl.play = () => {
        const src = audioEl.getAttribute("src") ?? audioEl.src;
        playedSrcs.push(src);
        pausedState = false;
        if (src.includes("v1-think-stall")) {
          // Simulate browser buffering forever: paused=false, ended=false, currentTime=0, unresolved play() promise.
          return new Promise<void>(() => {});
        }
        return Promise.resolve();
      };
      audioEl.pause = () => {
        pausedState = true;
        pauseCalls += 1;
      };

      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      expect(playedSrcs).toEqual(["/api/games/inf-1/audio/v1-think-stall?audience=public&thinking=on"]);
      expect(audioEl.paused).toBe(false);
      expect(audioEl.currentTime).toBe(0);

      // Pausing before 6s cancels the stall watchdog so paused clips never spuriously fail.
      timers.advanceBy(4000);
      fireEvent.click(view.getByRole("button", { name: "Pause scenes" }));
      timers.advanceBy(10000);
      expect(view.getByText("Claudia thinks")).toBeTruthy();

      // Resuming starts a fresh 6s watchdog window; still waiting just before 6s expires.
      fireEvent.click(view.getByRole("button", { name: "Play scenes" }));
      timers.advanceBy(5999);
      expect(view.getByText("Claudia thinks")).toBeTruthy();

      // At 6000ms, stall guard marks only the stalled thinking clip failed, pauses it, and starts reading timer.
      timers.advanceBy(1);
      expect(pauseCalls).toBeGreaterThanOrEqual(1);
      expect(view.getByRole("button", { name: "Mute scene audio" }).getAttribute("aria-pressed")).toBe("true");
      expect(view.getByText("Claudia thinks")).toBeTruthy();

      // After the reading interval, stage automatically advances to speaking and plays the next clip cleanly.
      timers.advanceBy(8000);
      expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
      expect(playedSrcs).toEqual([
        "/api/games/inf-1/audio/v1-think-stall?audience=public&thinking=on",
        "/api/games/inf-1/audio/v1-speech-ok?audience=public&thinking=on",
      ]);

      // Normal continuous playback (advancing currentTime periodically) NEVER falsely trips the watchdog,
      // while a subsequent mid-clip stall (stops advancing with paused=false) DOES recover after 6000ms (F-005).
      currentTimeState = 0.5;
      fireEvent.timeUpdate(audioEl);
      timers.advanceBy(4000);
      currentTimeState = 4.5;
      fireEvent.timeUpdate(audioEl);
      timers.advanceBy(4000);
      expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();

      // Now stall mid-clip at currentTime=4.5 with paused=false: after 6000ms without further progress,
      // watchdog marks the stalled clip failed and resumes timed fallback cleanly.
      timers.advanceBy(6000);
      expect(pauseCalls).toBeGreaterThanOrEqual(2);
      timers.advanceBy(8000);
      expect(view.getByText("Claudia thinks")).toBeTruthy();
    } finally {
      timers.restore();
    }
  });

  test("continues advancing across consecutive text-only beats with identical speech (F-004)", () => {
    const timers = installFakeWindowTimers();
    try {
      const identicalTextSnapshot: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                id: "same-1",
                speakerId: "p1",
                speakerName: "Claudia",
                thinking: null,
                speech: "I agree.",
                thinkingAudioUrl: null,
                audioUrl: null,
              },
              {
                id: "same-2",
                speakerId: "p2",
                speakerName: "Milo",
                thinking: null,
                speech: "I agree.",
                thinkingAudioUrl: null,
                audioUrl: null,
              },
              {
                id: "distinct-3",
                speakerId: "p1",
                speakerName: "Claudia",
                thinking: null,
                speech: "Then we lock the vote now.",
                thinkingAudioUrl: null,
                audioUrl: null,
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={identicalTextSnapshot} />);
      expect(view.container.querySelector("[data-speaker-name]")?.textContent).toBe("Claudia");
      expect(view.getByText("I agree.")).toBeTruthy();

      // Advance from beat 1 ("Claudia": "I agree.") -> beat 2 ("Milo": "I agree.").
      timers.advanceBy(6000);
      expect(view.container.querySelector("[data-speaker-name]")?.textContent).toBe("Milo");
      expect(view.getByText("I agree.")).toBeTruthy();

      // Advance from beat 2 ("Milo": "I agree.") -> beat 3 ("Claudia": "Then we lock the vote now.").
      timers.advanceBy(6000);
      expect(view.container.querySelector("[data-speaker-name]")?.textContent).toBe("Claudia");
      expect(view.getByText("Then we lock the vote now.")).toBeTruthy();
    } finally {
      timers.restore();
    }
  });

  test("prefetches upcoming audio clips sequentially only after Unmute, plays warm blob URLs immediately, and aborts on Mute without poisoning cache", async () => {
    const requestedUrls: string[] = [];
    const signalsByUrl = new Map<string, AbortSignal | undefined>();
    const resolvers = new Map<string, (res: { status: "ready" | "error"; objectUrl: string | null }) => void>();
    setHomepageAudioLoaderForTests(
      (url, signal) =>
        new Promise((resolve) => {
          requestedUrls.push(url);
          signalsByUrl.set(url, signal);
          resolvers.set(url, resolve);
        }),
    );

    const audioPrefetchSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          beats: [
            {
              ...SAMPLE_SCENES.influence[0]!.beats[0]!,
              thinkingAudioUrl: "/api/games/inf-1/audio/p1-think?audience=public&thinking=on",
              audioUrl: "/api/games/inf-1/audio/p1-speech?audience=public&thinking=on",
            },
            {
              ...SAMPLE_SCENES.influence[0]!.beats[1]!,
              thinkingAudioUrl: "/api/games/inf-1/audio/p2-think?audience=public&thinking=on",
              audioUrl: "/api/games/inf-1/audio/p2-speech?audience=public&thinking=on",
            },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={audioPrefetchSnapshot} />);
    const audioEl = view.container.querySelector("audio")!;
    const playedSrcs: string[] = [];
    audioEl.play = () => {
      playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
      return Promise.resolve();
    };
    audioEl.pause = () => {};

    // While muted: preload="none" and ZERO audio bytes prefetched.
    expect(audioEl.getAttribute("preload")).toBe("none");
    expect(requestedUrls).toEqual([]);

    // Unmute -> switches preload="auto", plays active clip directly, and starts sequential prefetch of upcoming clips.
    fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
    expect(audioEl.getAttribute("preload")).toBe("auto");
    expect(playedSrcs).toEqual(["/api/games/inf-1/audio/p1-think?audience=public&thinking=on"]);
    await waitFor(() => {
      expect(requestedUrls).toEqual(["/api/games/inf-1/audio/p1-speech?audience=public&thinking=on"]);
    });

    // Resolve beat 1 speech -> preloader immediately moves sequentially to beat 2 thinking.
    await act(async () => {
      resolvers.get("/api/games/inf-1/audio/p1-speech?audience=public&thinking=on")!({
        status: "ready",
        objectUrl: "blob:https://thehouse.game/warm-p1-speech",
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(requestedUrls).toEqual([
        "/api/games/inf-1/audio/p1-speech?audience=public&thinking=on",
        "/api/games/inf-1/audio/p2-think?audience=public&thinking=on",
      ]);
    });

    // When beat 1 thinking ends, beat 1 speech plays straight from the warm blob: URL (0ms cold fetch).
    let currentTimeVal = 0;
    Object.defineProperty(audioEl, "currentTime", {
      configurable: true,
      get: () => currentTimeVal,
      set: (v: number) => {
        currentTimeVal = v;
      },
    });
    let srcAssignments = 0;
    let currentSrcVal = audioEl.src;
    Object.defineProperty(audioEl, "src", {
      configurable: true,
      get: () => currentSrcVal,
      set: (v: string) => {
        srcAssignments += 1;
        currentSrcVal = v;
        audioEl.setAttribute("src", v);
      },
    });

    fireEvent.ended(audioEl);
    expect(playedSrcs.at(-1)).toBe("blob:https://thehouse.game/warm-p1-speech");
    const assignmentsAfterWarmStart = srcAssignments;

    // Advance playback position on the warm blob, then Mute and immediately Unmute BEFORE settling
    // the aborted prefetch (F-001 + F-002):
    // - Mute/Unmute must resume at currentTime=4.2 without reassigning src or rewinding (F-001).
    // - Unmute before old aborted loader settles must start a fresh replacement prefetch immediately,
    //   and late resolution of the old aborted request must NOT overwrite or drop the replacement (F-002).
    currentTimeVal = 4.2;
    const firstP2ThinkResolver = resolvers.get("/api/games/inf-1/audio/p2-think?audience=public&thinking=on")!;
    const inflightSignal = signalsByUrl.get("/api/games/inf-1/audio/p2-think?audience=public&thinking=on");
    fireEvent.click(view.getByRole("button", { name: "Mute scene audio" }));
    expect(inflightSignal?.aborted).toBe(true);
    expect(audioEl.getAttribute("preload")).toBe("none");

    fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
    expect(srcAssignments).toBe(assignmentsAfterWarmStart);
    expect(currentTimeVal).toBe(4.2);

    await waitFor(() => {
      expect(
        requestedUrls.filter((u) => u === "/api/games/inf-1/audio/p2-think?audience=public&thinking=on").length,
      ).toBe(2);
    });
    const replacementP2ThinkResolver = resolvers.get("/api/games/inf-1/audio/p2-think?audience=public&thinking=on")!;

    // Resolve the replacement cleanly, then resolve the stale aborted request afterward -> replacement stays cached.
    await act(async () => {
      replacementP2ThinkResolver({
        status: "ready",
        objectUrl: "blob:https://thehouse.game/fresh-p2-think",
      });
      firstP2ThinkResolver({
        status: "ready",
        objectUrl: "blob:https://thehouse.game/stale-aborted-p2-think",
      });
      await Promise.resolve();
    });
    expect(getPreloadedAudioObjectUrl("/api/games/inf-1/audio/p2-think?audience=public&thinking=on")).toBe(
      "blob:https://thehouse.game/fresh-p2-think",
    );
  });

  test("serializes speculative audio downloads across rapid navigation, prioritizes pending scene transitions, and aborts evicted loading entries (F-003, F-004)", async () => {
    const pendingImages = new Map<string, Array<(res: PreloadedImageResult) => void>>();
    setHomepageImageLoaderForTests(
      (url) =>
        new Promise<PreloadedImageResult>((resolve) => {
          const list = pendingImages.get(url) ?? [];
          list.push(resolve);
          pendingImages.set(url, list);
        }),
    );

    const activeSignals = new Map<string, AbortSignal | undefined>();
    const audioOrder: string[] = [];
    const audioResolvers = new Map<string, (res: { status: "ready" | "error"; objectUrl: string | null }) => void>();
    let liveDownloads = 0;
    let maxConcurrentDownloads = 0;
    setHomepageAudioLoaderForTests(
      (url, signal) =>
        new Promise((resolve) => {
          audioOrder.push(url);
          activeSignals.set(url, signal);
          liveDownloads += 1;
          maxConcurrentDownloads = Math.max(maxConcurrentDownloads, liveDownloads);
          const done = (res: { status: "ready" | "error"; objectUrl: string | null }) => {
            liveDownloads -= 1;
            resolve(res);
          };
          signal?.addEventListener("abort", () => done({ status: "error", objectUrl: null }), { once: true });
          audioResolvers.set(url, done);
        }),
    );

    const multiKindSnapshot: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          beats: [
            {
              ...SAMPLE_SCENES.influence[0]!.beats[0]!,
              thinkingAudioUrl: "/api/games/inf-1/audio/inf-b1-think?audience=public&thinking=on",
              audioUrl: "/api/games/inf-1/audio/inf-b1-speech?audience=public&thinking=on",
            },
            {
              ...SAMPLE_SCENES.influence[0]!.beats[1]!,
              thinkingAudioUrl: "/api/games/inf-1/audio/inf-b2-think?audience=public&thinking=on",
              audioUrl: "/api/games/inf-1/audio/inf-b2-speech?audience=public&thinking=on",
            },
          ],
        },
      ],
      werewolf: [
        {
          ...SAMPLE_SCENES.werewolf[0]!,
          beats: [
            {
              ...SAMPLE_SCENES.werewolf[0]!.beats[0]!,
              audioUrl: "/api/games/wolf-1/audio/wolf-b1-speech?audience=mystery&thinking=off",
              thinkingAudioUrl: null,
            },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={multiKindSnapshot} />);
    const audioEl = view.container.querySelector("audio")!;
    const playedSrcs: string[] = [];
    audioEl.play = () => {
      playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
      return Promise.resolve();
    };
    audioEl.pause = () => {};

    fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
    await waitFor(() => {
      expect(audioOrder).toEqual(["/api/games/inf-1/audio/inf-b1-speech?audience=public&thinking=on"]);
    });

    // Switch to Werewolf while Werewolf's images remain pending:
    // - Obsolete Influence prefetch aborts immediately (F-003).
    // - Destination Werewolf's VERY FIRST clip is prioritized and prefetched while images load (F-004).
    fireEvent.click(view.getByRole("button", { name: "Werewolf" }));
    expect(activeSignals.get("/api/games/inf-1/audio/inf-b1-speech?audience=public&thinking=on")?.aborted).toBe(true);
    await waitFor(() => {
      expect(audioOrder).toContain("/api/games/wolf-1/audio/wolf-b1-speech?audience=mystery&thinking=off");
    });
    expect(maxConcurrentDownloads).toBe(1);

    // Finish warming Werewolf's first clip, then let Werewolf's images finish -> plays warm blob immediately!
    await act(async () => {
      audioResolvers.get("/api/games/wolf-1/audio/wolf-b1-speech?audience=mystery&thinking=off")!({
        status: "ready",
        objectUrl: "blob:https://thehouse.game/warm-wolf-b1",
      });
      for (const list of pendingImages.values()) {
        for (const fn of list) fn({ status: "ready", width: 800, height: 1200 });
      }
      pendingImages.clear();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(playedSrcs.at(-1)).toBe("blob:https://thehouse.game/warm-wolf-b1");
    });

    // Evicting an unresolved loading entry past MAX_AUDIO_CACHE_ENTRIES (16) aborts its request (F-003).
    let evictedLoadingSignal: AbortSignal | undefined;
    setHomepageAudioLoaderForTests((url, signal) => {
      if (url === "/api/games/evict/audio/slow-0") {
        evictedLoadingSignal = signal;
        return new Promise(() => {});
      }
      return Promise.resolve({ status: "ready", objectUrl: `blob:https://thehouse.game/${encodeURIComponent(url)}` });
    });
    void preloadAudioUrl("/api/games/evict/audio/slow-0");
    for (let i = 1; i <= 17; i++) {
      await preloadAudioUrl(`/api/games/evict/audio/fast-${i}`);
    }
    expect(evictedLoadingSignal?.aborted).toBe(true);
  });

  test("preempts a lower-priority speculative download when navigating backward to an uncached scene with overlapping queues (F-004)", async () => {
    const pendingImages = new Map<string, Array<(res: PreloadedImageResult) => void>>();
    setHomepageImageLoaderForTests(
      (url) =>
        new Promise<PreloadedImageResult>((resolve) => {
          const list = pendingImages.get(url) ?? [];
          list.push(resolve);
          pendingImages.set(url, list);
        }),
    );

    const signals = new Map<string, AbortSignal | undefined>();
    const requested: string[] = [];
    const resolvers = new Map<string, (res: { status: "ready" | "error"; objectUrl: string | null }) => void>();
    setHomepageAudioLoaderForTests(
      (url, signal) =>
        new Promise((resolve) => {
          requested.push(url);
          signals.set(url, signal);
          const done = (res: { status: "ready" | "error"; objectUrl: string | null }) => resolve(res);
          signal?.addEventListener("abort", () => done({ status: "error", objectUrl: null }), { once: true });
          resolvers.set(url, done);
        }),
    );

    const twoSceneSnap: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "scene-a",
          backdropUrl: "/visual/influence/rooms-v1/lobby.jpg",
          beats: [
            {
              ...SAMPLE_SCENES.influence[0]!.beats[0]!,
              thinking: null,
              speech: "Scene A beat 1.",
              thinkingAudioUrl: null,
              audioUrl: "/api/games/inf-1/audio/a1?audience=public&thinking=on",
            },
            {
              ...SAMPLE_SCENES.influence[0]!.beats[1]!,
              thinking: null,
              speech: "Scene A beat 2.",
              thinkingAudioUrl: null,
              audioUrl: "/api/games/inf-1/audio/a2?audience=public&thinking=on",
            },
          ],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "scene-z",
          backdropUrl: "/visual/influence/rooms-v1/council.jpg",
          actors: [{ playerId: "z1", name: "Zara", avatarUrl: "/avatars/zara.png", cutoutUrl: "/avatars/zara.png", personaKey: "zara" }],
          beats: [
            {
              id: "z-b1",
              speakerId: "z1",
              speakerName: "Zara",
              thinking: null,
              speech: "Scene Z final speech.",
              thinkingAudioUrl: null,
              audioUrl: "/api/games/inf-2/audio/z1?audience=public&thinking=on",
            },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={twoSceneSnap} />);
    const audioEl = view.container.querySelector("audio")!;
    const playedSrcs: string[] = [];
    audioEl.play = () => {
      playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
      return Promise.resolve();
    };
    audioEl.pause = () => {};

    // Unmute on Scene A beat 1 -> starts downloading Scene A beat 2 ("a2").
    fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
    await waitFor(() => {
      expect(requested).toEqual(["/api/games/inf-1/audio/a2?audience=public&thinking=on"]);
    });

    // Click left to jump backward into uncached Scene Z (whose queue is [z1, a2] — overlapping on a2!):
    // Lower-priority "a2" MUST be preempted so pending destination's first clip "z1" starts immediately!
    clickStageSide(view.container, "left");
    expect(signals.get("/api/games/inf-1/audio/a2?audience=public&thinking=on")?.aborted).toBe(true);
    await waitFor(() => {
      expect(requested).toContain("/api/games/inf-2/audio/z1?audience=public&thinking=on");
    });

    // Warm z1 while Scene Z images are still pending, wait for the 120ms navigation debounce to queue
    // Scene Z's images, then let images settle -> Scene Z plays warm blob!
    await waitFor(() => {
      expect(pendingImages.has("/visual/influence/rooms-v1/council.jpg")).toBe(true);
      expect(pendingImages.has("/avatars/zara.png")).toBe(true);
    });
    await act(async () => {
      resolvers.get("/api/games/inf-2/audio/z1?audience=public&thinking=on")!({
        status: "ready",
        objectUrl: "blob:https://thehouse.game/warm-z1",
      });
      for (const list of pendingImages.values()) {
        for (const fn of list) fn({ status: "ready", width: 800, height: 1200 });
      }
      pendingImages.clear();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(playedSrcs.at(-1)).toBe("blob:https://thehouse.game/warm-z1");
    });
  });

  test("attributes delayed media errors from a muted retained source to the old clip without invalidating or failing the new beat (F-006)", async () => {
    const origRevoke = URL.revokeObjectURL;
    const revokedUrls: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    try {
      setHomepageAudioLoaderForTests(async (url) => ({
        status: "ready",
        objectUrl: `blob:https://thehouse.game/${encodeURIComponent(url)}`,
      }));

      const clip1Url = "/api/games/inf-1/audio/delayed-1?audience=public&thinking=on";
      const clip2Url = "/api/games/inf-1/audio/delayed-2?audience=public&thinking=on";
      const warm1 = await preloadAudioUrl(clip1Url);
      const warm2 = await preloadAudioUrl(clip2Url);
      expect(warm1.status).toBe("ready");
      expect(warm2.status).toBe("ready");

      const twoClipSnap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: "First warm clip.",
                thinkingAudioUrl: null,
                audioUrl: clip1Url,
              },
              {
                ...SAMPLE_SCENES.influence[0]!.beats[1]!,
                thinking: null,
                speech: "Second warm clip.",
                thinkingAudioUrl: null,
                audioUrl: clip2Url,
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={twoClipSnap} />);
      const audioEl = view.container.querySelector("audio")!;
      const playedSrcs: string[] = [];
      audioEl.play = () => {
        playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
        return Promise.resolve();
      };
      audioEl.pause = () => {};

      // Unmute on Beat 1 (loads warm1), then Mute (retains warm1), then step to Beat 2 while muted.
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      expect(playedSrcs[0]).toBe(warm1.objectUrl!);
      fireEvent.click(view.getByRole("button", { name: "Mute scene audio" }));
      clickStageSide(view.container, "right");
      expect(view.getByText("Second warm clip.")).toBeTruthy();

      // Delayed error arrives from retained Beat 1 source:
      // Must invalidate & revoke Beat 1's blob, preserve Beat 2's warm blob, and NOT mark Beat 2 failed.
      fireEvent.error(audioEl);
      expect(getPreloadedAudioObjectUrl(clip1Url)).toBeNull();
      expect(revokedUrls).toContain(warm1.objectUrl!);
      expect(getPreloadedAudioObjectUrl(clip2Url)).toBe(warm2.objectUrl!);
      expect(revokedUrls).not.toContain(warm2.objectUrl!);

      // Unmuting on Beat 2 immediately plays Beat 2's intact warm blob!
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      expect(playedSrcs.at(-1)).toBe(warm2.objectUrl!);
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("invalidates and revokes a retained warm blob on delayed media error after navigating to a silent subphase (F-007)", async () => {
    const origRevoke = URL.revokeObjectURL;
    const revokedUrls: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    try {
      setHomepageAudioLoaderForTests(async (url) => ({
        status: "ready",
        objectUrl: `blob:https://thehouse.game/${encodeURIComponent(url)}`,
      }));

      const clip1Url = "/api/games/inf-1/audio/silent-neighbor-1?audience=public&thinking=on";
      const warm1 = await preloadAudioUrl(clip1Url);
      expect(warm1.status).toBe("ready");

      const voicedThenSilentSnap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: "Voiced first beat.",
                thinkingAudioUrl: null,
                audioUrl: clip1Url,
              },
              {
                ...SAMPLE_SCENES.influence[0]!.beats[1]!,
                thinking: null,
                speech: "Silent second beat.",
                thinkingAudioUrl: null,
                audioUrl: null,
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={voicedThenSilentSnap} />);
      const audioEl = view.container.querySelector("audio")!;
      const playedSrcs: string[] = [];
      audioEl.play = () => {
        playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
        return Promise.resolve();
      };
      audioEl.pause = () => {};

      // Unmute on Beat 1 (loads warm1), mute (retains warm1), then advance to silent Beat 2.
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      expect(playedSrcs[0]).toBe(warm1.objectUrl!);
      fireEvent.click(view.getByRole("button", { name: "Mute scene audio" }));
      clickStageSide(view.container, "right");
      expect(view.getByText("Silent second beat.")).toBeTruthy();

      // Delayed error arrives while on the silent subphase:
      // Retained Beat 1 blob must still be attributed, invalidated, and revoked cleanly.
      fireEvent.error(audioEl);
      expect(getPreloadedAudioObjectUrl(clip1Url)).toBeNull();
      expect(revokedUrls).toContain(warm1.objectUrl!);

      // Returning to Beat 1 and unmuting must NOT reuse the invalidated blob URL.
      clickStageSide(view.container, "left");
      expect(view.getByText("Voiced first beat.")).toBeTruthy();
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      expect(playedSrcs.at(-1)).toBe(clip1Url);
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("supports multi-page timeupdate, deferred metadata seek, and media error invalidation/revocation on warm blob URLs (F-005)", async () => {
    const prevMatchMedia = window.matchMedia;
    const origRevoke = URL.revokeObjectURL;
    const revokedUrls: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    const timers = installFakeWindowTimers();
    try {
      window.matchMedia = ((query: string) => ({
        matches: query.includes("max-width: 720px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      let loadCount = 0;
      setHomepageAudioLoaderForTests(async () => {
        loadCount += 1;
        return {
          status: "ready",
          objectUrl: `blob:https://thehouse.game/warm-long-${loadCount}`,
        };
      });

      const longSpeech =
        "Warm blob paragraph one establishes the alliance vote math for everyone listening in the room. "
        + "Warm blob paragraph two explains the backroom deal that splits the center pair before voting. "
        + "Warm blob paragraph three pushes the text onto page two on compact mobile screens cleanly. "
        + "Warm blob paragraph four closes the pitch with unmistakable clarity for the final tally. "
        + "Warm blob paragraph five locks in the final commitment before ballots close tonight.";

      const warmBlobUrl = "/api/games/inf-1/audio/warm-long?audience=public&thinking=on";
      await preloadAudioUrl(warmBlobUrl);
      expect(getPreloadedAudioObjectUrl(warmBlobUrl)).toBe("blob:https://thehouse.game/warm-long-1");

      const snap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: longSpeech,
                thinkingAudioUrl: null,
                audioUrl: warmBlobUrl,
              },
              {
                ...SAMPLE_SCENES.influence[0]!.beats[1]!,
                thinking: null,
                speech: "Short follow-up beat.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/short-next?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={snap} />);
      const audioEl = view.container.querySelector("audio")!;
      let durationVal = Number.NaN;
      let currentTimeVal = 0;
      const playedSrcs: string[] = [];
      Object.defineProperty(audioEl, "duration", { configurable: true, get: () => durationVal });
      Object.defineProperty(audioEl, "currentTime", {
        configurable: true,
        get: () => currentTimeVal,
        set: (v: number) => {
          currentTimeVal = v;
        },
      });
      audioEl.play = () => {
        playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
        return Promise.resolve();
      };
      audioEl.pause = () => {};

      // Unmute plays warm blob immediately.
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      expect(playedSrcs[0]).toBe("blob:https://thehouse.game/warm-long-1");
      const totalPages = Number(view.container.querySelector("[data-bubble-page-indicator]")!.textContent!.split("/")[1]);
      expect(totalPages).toBeGreaterThanOrEqual(2);

      // Step to page 2 while duration=NaN (stays playing!), then resolve loadedmetadata + timeupdate -> blob identity matches!
      clickStageSide(view.container, "right");
      expect(view.getByRole("button", { name: "Pause scenes" })).toBeTruthy();
      durationVal = 20;
      fireEvent.loadedMetadata(audioEl);
      expect(currentTimeVal).toBeGreaterThan(0);
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`2/${totalPages}`);

      // Advance via timeupdate to final page on warm blob.
      currentTimeVal = 19.5;
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`${totalPages}/${totalPages}`);

      // Media error on the warm blob invalidates cache, revokes the broken blob URL, and falls back to timed advance.
      fireEvent.error(audioEl);
      expect(getPreloadedAudioObjectUrl(warmBlobUrl)).toBeNull();
      expect(revokedUrls).toContain("blob:https://thehouse.game/warm-long-1");

      timers.advanceBy(6000);
      expect(view.getByText("Short follow-up beat.")).toBeTruthy();

      // Fresh preload fetches a new blob cleanly rather than serving the failed one.
      const retried = await preloadAudioUrl(warmBlobUrl);
      expect(retried).toEqual({ status: "ready", objectUrl: "blob:https://thehouse.game/warm-long-3" });
    } finally {
      timers.restore();
      URL.revokeObjectURL = origRevoke;
      window.matchMedia = prevMatchMedia;
    }
  });

  test("protects actively playing preloaded audio blob URLs from LRU eviction until playback releases them", async () => {
    const origRevoke = URL.revokeObjectURL;
    const revokedUrls: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    try {
      setHomepageAudioLoaderForTests(async (url) => ({
        status: "ready",
        objectUrl: `blob:https://thehouse.game/${encodeURIComponent(url)}`,
      }));

      const first = await preloadAudioUrl("/api/games/g/audio/clip-0");
      expect(first.status).toBe("ready");
      setActiveHomepageAudioObjectUrl(first.objectUrl);

      // Fill past MAX_AUDIO_CACHE_ENTRIES (16) -> clip-0 is protected and must NOT be revoked while active.
      for (let i = 1; i <= 18; i++) {
        await preloadAudioUrl(`/api/games/g/audio/clip-${i}`);
      }
      expect(revokedUrls).not.toContain(first.objectUrl!);
      expect(revokedUrls.length).toBeGreaterThanOrEqual(2);

      // Releasing active protection allows normal lifecycle cleanup cleanly.
      setActiveHomepageAudioObjectUrl(null);
      await preloadAudioUrl("/api/games/g/audio/clip-19");
      expect(revokedUrls).toContain(first.objectUrl!);
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });

  test("adopts an in-flight audio prefetch instead of aborting and restarting when advancing into it, and recovers if an adopted prefetch stalls", async () => {
    setHomepageImageLoaderForTests(async () => ({ status: "ready", width: 800, height: 1200 }));
    const timers = installFakeWindowTimers();
    const requested: string[] = [];
    const signals = new Map<string, AbortSignal | undefined>();
    const resolvers = new Map<string, (res: { status: "ready" | "error"; objectUrl: string | null }) => void>();
    setHomepageAudioLoaderForTests(
      (url, signal) =>
        new Promise((resolve) => {
          requested.push(url);
          signals.set(url, signal);
          resolvers.set(url, resolve);
        }),
    );

    try {
      const threeBeatSnap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: "Beat one opening.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/adopt-1?audience=public&thinking=on",
              },
              {
                ...SAMPLE_SCENES.influence[0]!.beats[1]!,
                thinking: null,
                speech: "Beat two adopted.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/adopt-2?audience=public&thinking=on",
              },
              {
                id: "b3",
                speakerId: "p1",
                speakerName: "Claudia",
                thinking: null,
                speech: "Beat three stalled prefetch.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/adopt-3?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={threeBeatSnap} />);
      const audioEl = view.container.querySelector("audio")!;
      let endedVal = false;
      Object.defineProperty(audioEl, "ended", { configurable: true, get: () => endedVal });
      const playedSrcs: string[] = [];
      audioEl.play = () => {
        endedVal = false;
        playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
        return Promise.resolve();
      };
      audioEl.pause = () => {};

      // Unmute on Beat 1 -> plays adopt-1 and starts background prefetch for adopt-2.
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      expect(playedSrcs).toEqual(["/api/games/inf-1/audio/adopt-1?audience=public&thinking=on"]);
      await waitFor(() => {
        expect(requested).toEqual(["/api/games/inf-1/audio/adopt-2?audience=public&thinking=on"]);
      });

      // Beat 1 ends BEFORE adopt-2 finishes downloading:
      // adopt-2 MUST NOT be aborted or re-requested as a duplicate canonical fetch!
      endedVal = true;
      fireEvent.ended(audioEl);
      expect(view.getByText("Beat two adopted.")).toBeTruthy();
      expect(signals.get("/api/games/inf-1/audio/adopt-2?audience=public&thinking=on")?.aborted).toBe(false);
      expect(playedSrcs).toHaveLength(1);
      expect(requested).toEqual(["/api/games/inf-1/audio/adopt-2?audience=public&thinking=on"]);

      // Once adopt-2 resolves, <audio> immediately plays its warm blob and the worker advances to adopt-3.
      await act(async () => {
        resolvers.get("/api/games/inf-1/audio/adopt-2?audience=public&thinking=on")!({
          status: "ready",
          objectUrl: "blob:https://thehouse.game/warm-adopt-2",
        });
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(playedSrcs).toEqual([
          "/api/games/inf-1/audio/adopt-1?audience=public&thinking=on",
          "blob:https://thehouse.game/warm-adopt-2",
        ]);
        expect(requested).toContain("/api/games/inf-1/audio/adopt-3?audience=public&thinking=on");
      });

      // Now advance into Beat 3 while adopt-3 hangs forever (with audio.ended still true from Beat 2):
      // the 6s stall watchdog must fail Beat 3, abort the hung adopt-3 prefetch, and advance via reading timer!
      endedVal = true;
      fireEvent.ended(audioEl);
      expect(view.getByText("Beat three stalled prefetch.")).toBeTruthy();
      expect(signals.get("/api/games/inf-1/audio/adopt-3?audience=public&thinking=on")?.aborted).toBe(false);

      timers.advanceBy(6000);
      expect(signals.get("/api/games/inf-1/audio/adopt-3?audience=public&thinking=on")?.aborted).toBe(true);
      timers.advanceBy(5000);
      expect(view.getByText("Beat one opening.")).toBeTruthy();
    } finally {
      timers.restore();
    }
  });

  test("continues advancing automatically from a voiced scene to a silent scene and after switching game kinds without hover/focus hangs", async () => {
    setHomepageImageLoaderForTests(async () => ({ status: "ready", width: 800, height: 1200 }));
    const timers = installFakeWindowTimers();
    try {
      const mixedSnap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            id: "scene-voiced",
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: "Voiced scene final line.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/voiced-1?audience=public&thinking=on",
              },
            ],
          },
          {
            ...SAMPLE_SCENES.influence[0]!,
            id: "scene-silent",
            beats: [
              {
                id: "s-b1",
                speakerId: "p2",
                speakerName: "Milo",
                thinking: null,
                speech: "Silent scene first line.",
                thinkingAudioUrl: null,
                audioUrl: null,
              },
              {
                id: "s-b2",
                speakerId: "p1",
                speakerName: "Claudia",
                thinking: null,
                speech: "Silent scene second line.",
                thinkingAudioUrl: null,
                audioUrl: null,
              },
            ],
          },
        ],
        werewolf: [
          {
            ...SAMPLE_SCENES.werewolf[0]!,
            beats: [
              {
                id: "w-b1",
                speakerId: "w1",
                speakerName: "Gideon",
                thinking: null,
                speech: "Werewolf first line.",
                thinkingAudioUrl: null,
                audioUrl: null,
              },
              {
                id: "w-b2",
                speakerId: "w1",
                speakerName: "Gideon",
                thinking: null,
                speech: "Werewolf second line.",
                thinkingAudioUrl: null,
                audioUrl: null,
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={mixedSnap} />);
      const stage = view.container.querySelector("section")!;
      const audioEl = view.container.querySelector("audio")!;
      audioEl.play = () => Promise.resolve();
      audioEl.pause = () => {};

      // Hover over stage, unmute, leave & re-enter stage -> voiced scene still transitions into silent scene!
      fireEvent.mouseEnter(stage);
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      fireEvent.mouseLeave(stage);
      fireEvent.mouseEnter(stage);

      fireEvent.ended(audioEl);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.getByText("Silent scene first line.")).toBeTruthy();

      // Silent scene advances automatically even while pointer remains hovered on the hero!
      timers.advanceBy(8000);
      expect(view.getByText("Silent scene second line.")).toBeTruthy();

      // Clicking right advances without pausing playback.
      clickStageSide(view.container, "right");
      timers.advanceBy(200);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.getByText("Voiced scene final line.")).toBeTruthy();
      expect(view.getByRole("button", { name: "Pause scenes" }).getAttribute("aria-pressed")).toBe("false");

      // Switching to Werewolf (leaving focus on the Werewolf button!) still advances automatically.
      const werewolfBtn = view.getByRole("button", { name: "Werewolf" });
      fireEvent.focus(werewolfBtn);
      fireEvent.click(werewolfBtn);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.getByText("Werewolf first line.")).toBeTruthy();
      timers.advanceBy(8000);
      expect(view.getByText("Werewolf second line.")).toBeTruthy();
    } finally {
      timers.restore();
    }
  });

  test("defers page seeks during in-flight audio adoption instead of seeking the outgoing clip (F-001)", async () => {
    const prevMatchMedia = window.matchMedia;
    const resolvers = new Map<string, (res: { status: "ready" | "error"; objectUrl: string | null }) => void>();
    setHomepageAudioLoaderForTests(
      (url) =>
        new Promise((resolve) => {
          resolvers.set(url, resolve);
        }),
    );
    try {
      window.matchMedia = ((query: string) => ({
        matches: query.includes("max-width: 720px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      const longBeat2 =
        "Adopted beat paragraph one opens the second speech across multiple pages on compact mobile screens tonight. "
        + "Adopted beat paragraph two lays out the full alliance count and hidden vote split across every seat at council. "
        + "Adopted beat paragraph three adds extra hallway context so the remaining copy spills squarely onto page two. "
        + "Adopted beat paragraph four carries the second half of the pitch that must stay active cleanly after adoption. "
        + "Adopted beat paragraph five details the fallback plan if a swing voter breaks rank before the doors close. "
        + "Adopted beat paragraph six finishes the closing statement with unmistakable clarity before ballots lock in.";

      const snap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: "Short outgoing beat.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/f001-1?audience=public&thinking=on",
              },
              {
                ...SAMPLE_SCENES.influence[0]!.beats[1]!,
                thinking: null,
                speech: longBeat2,
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/f001-2?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={snap} />);
      const audioEl = view.container.querySelector("audio")!;
      let currentTimeVal = 0;
      let durationVal = 20; // Finite duration on outgoing Beat 1
      let currentSrcVal = "";
      Object.defineProperty(audioEl, "duration", { configurable: true, get: () => durationVal });
      Object.defineProperty(audioEl, "currentTime", {
        configurable: true,
        get: () => currentTimeVal,
        set: (v: number) => {
          currentTimeVal = v;
        },
      });
      Object.defineProperty(audioEl, "src", {
        configurable: true,
        get: () => currentSrcVal,
        set: (v: string) => {
          currentSrcVal = v.startsWith("http") || v.startsWith("blob:") ? v : new URL(v, window.location.origin).href;
          audioEl.setAttribute("src", v);
          // Simulate browser resetting metadata & currentTime when a new blob attaches.
          currentTimeVal = 0;
          durationVal = Number.NaN;
        },
      });
      audioEl.play = () => Promise.resolve();
      audioEl.pause = () => {};

      // Unmute on Beat 1 -> prefetch for Beat 2 starts in-flight; simulate loaded finite metadata on outgoing Beat 1 (F-007).
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      durationVal = 20;
      await waitFor(() => {
        expect(resolvers.has("/api/games/inf-1/audio/f001-2?audience=public&thinking=on")).toBe(true);
      });

      // Advance to Beat 2 while f001-2 is still in-flight (outgoing Beat 1 genuinely has finite duration=20!).
      fireEvent.ended(audioEl);
      expect(audioEl.duration).toBe(20);
      const totalPages = Number(view.container.querySelector("[data-bubble-page-indicator]")!.textContent!.split("/")[1]);
      expect(totalPages).toBeGreaterThanOrEqual(2);

      // Step to page 2 BEFORE f001-2 finishes downloading -> must NOT seek outgoing Beat 1!
      clickStageSide(view.container, "right");
      expect(currentTimeVal).toBe(0);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`2/${totalPages}`);

      // Resolve f001-2 -> incoming blob attaches, metadata arrives, seeks cleanly to page 2!
      await act(async () => {
        resolvers.get("/api/games/inf-1/audio/f001-2?audience=public&thinking=on")!({
          status: "ready",
          objectUrl: "blob:https://thehouse.game/f001-2",
        });
        await Promise.resolve();
      });
      expect(audioEl.getAttribute("src")).toBe("blob:https://thehouse.game/f001-2");
      durationVal = 24;
      fireEvent.loadedMetadata(audioEl);
      expect(currentTimeVal).toBeGreaterThan(0);
      fireEvent.timeUpdate(audioEl);
      expect(view.container.querySelector("[data-bubble-page-indicator]")?.textContent).toBe(`2/${totalPages}`);
    } finally {
      window.matchMedia = prevMatchMedia;
    }
  });

  test("does not restart outgoing canonical clip when pending navigation preempts an adopted download, and recovers if navigation cancels (F-002)", async () => {
    const pendingImages = new Map<string, Array<(r: { status: "ready" | "error"; width: number; height: number }) => void>>();
    setHomepageImageLoaderForTests(
      (url) =>
        new Promise((resolve) => {
          if (url === "/home/influence-home-background.png" || url === "/avatars/claudia-cutout.png" || url === "/avatars/milo.png") {
            resolve({ status: "ready", width: 800, height: 1200 });
            return;
          }
          const list = pendingImages.get(url) ?? [];
          list.push(resolve);
          pendingImages.set(url, list);
        }),
    );

    const requested: string[] = [];
    const signals = new Map<string, AbortSignal | undefined>();
    const resolvers = new Map<string, (res: { status: "ready" | "error"; objectUrl: string | null }) => void>();
    setHomepageAudioLoaderForTests(
      (url, signal) =>
        new Promise((resolve) => {
          requested.push(url);
          signals.set(url, signal);
          resolvers.set(url, resolve);
        }),
    );

    const twoSceneSnap: PublicHomepageScenesSnapshot = {
      ...SAMPLE_SCENES,
      influence: [
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "scene-a",
          beats: [
            {
              ...SAMPLE_SCENES.influence[0]!.beats[0]!,
              thinking: null,
              speech: "Scene A beat 1.",
              thinkingAudioUrl: null,
              audioUrl: "/api/games/inf-1/audio/f002-a1?audience=public&thinking=on",
            },
            {
              ...SAMPLE_SCENES.influence[0]!.beats[1]!,
              thinking: null,
              speech: "Scene A beat 2.",
              thinkingAudioUrl: null,
              audioUrl: "/api/games/inf-1/audio/f002-a2?audience=public&thinking=on",
            },
          ],
        },
        {
          ...SAMPLE_SCENES.influence[0]!,
          id: "scene-b",
          backdropUrl: "/visual/influence/rooms-v1/vault.jpg",
          actors: [{ playerId: "b1", name: "Nora", avatarUrl: "/avatars/nora.png", cutoutUrl: "/avatars/nora.png", personaKey: "nora" }],
          beats: [
            {
              id: "b-b1",
              speakerId: "b1",
              speakerName: "Nora",
              thinking: null,
              speech: "Scene B opening.",
              thinkingAudioUrl: null,
              audioUrl: "/api/games/inf-2/audio/f002-b1?audience=public&thinking=on",
            },
          ],
        },
      ],
    };

    const view = render(<HomepageBroadcastStage initialScenes={twoSceneSnap} />);
    const audioEl = view.container.querySelector("audio")!;
    const playedSrcs: string[] = [];
    audioEl.play = () => {
      playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
      return Promise.resolve();
    };
    audioEl.pause = () => {};

    // Unmute on Scene A beat 1 -> starts downloading f002-a2.
    fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
    await waitFor(() => {
      expect(requested).toEqual(["/api/games/inf-1/audio/f002-a2?audience=public&thinking=on"]);
    });

    // Advance to Scene A beat 2 -> adopts in-flight f002-a2.
    fireEvent.ended(audioEl);
    expect(view.getByText("Scene A beat 2.")).toBeTruthy();
    expect(playedSrcs).toEqual(["/api/games/inf-1/audio/f002-a1?audience=public&thinking=on"]);

    // Click right into uncached Scene B while f002-a2 is still being adopted:
    // Prefetch aborts f002-a2 in favor of f002-b1, and adoption MUST NOT restart canonical f002-a2!
    clickStageSide(view.container, "right");
    expect(signals.get("/api/games/inf-1/audio/f002-a2?audience=public&thinking=on")?.aborted).toBe(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(playedSrcs).toEqual(["/api/games/inf-1/audio/f002-a1?audience=public&thinking=on"]);

    // Reversing back to Scene A beat 2 cancels pending Scene B and re-evaluates playback for beat 2!
    clickStageSide(view.container, "left");
    await waitFor(() => {
      expect(playedSrcs.at(-1)).toBe("/api/games/inf-1/audio/f002-a2?audience=public&thinking=on");
    });

    // Now navigate to Scene B again and let Scene B's images + audio finish -> plays Scene B's warm blob cleanly.
    clickStageSide(view.container, "right");
    await waitFor(() => {
      expect(pendingImages.has("/visual/influence/rooms-v1/vault.jpg")).toBe(true);
      expect(resolvers.has("/api/games/inf-2/audio/f002-b1?audience=public&thinking=on")).toBe(true);
    });
    await act(async () => {
      resolvers.get("/api/games/inf-2/audio/f002-b1?audience=public&thinking=on")!({
        status: "ready",
        objectUrl: "blob:https://thehouse.game/f002-b1",
      });
      for (const list of pendingImages.values()) {
        for (const fn of list) fn({ status: "ready", width: 800, height: 1200 });
      }
      pendingImages.clear();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(playedSrcs.at(-1)).toBe("blob:https://thehouse.game/f002-b1");
    });
  });

  test("bounds stalled adopted downloads under explicit Pause and reduced-motion without advancing the scene, and handles error fallback & late cancellation cleanly (F-003, F-004, F-005)", async () => {
    const origRevoke = URL.revokeObjectURL;
    const revokedUrls: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };
    const prevMatchMedia = window.matchMedia;
    const timers = installFakeWindowTimers();
    const requested: string[] = [];
    const signals = new Map<string, AbortSignal | undefined>();
    const resolvers = new Map<string, (res: { status: "ready" | "error"; objectUrl: string | null }) => void>();
    setHomepageAudioLoaderForTests(
      (url, signal) =>
        new Promise((resolve) => {
          requested.push(url);
          signals.set(url, signal);
          resolvers.set(url, resolve);
        }),
    );

    try {
      const snap: PublicHomepageScenesSnapshot = {
        ...SAMPLE_SCENES,
        influence: [
          {
            ...SAMPLE_SCENES.influence[0]!,
            beats: [
              {
                ...SAMPLE_SCENES.influence[0]!.beats[0]!,
                thinking: null,
                speech: "Clip one.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/f003-1?audience=public&thinking=on",
              },
              {
                ...SAMPLE_SCENES.influence[0]!.beats[1]!,
                thinking: null,
                speech: "Clip two hung while paused.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/f003-2?audience=public&thinking=on",
              },
              {
                id: "b3",
                speakerId: "p1",
                speakerName: "Claudia",
                thinking: null,
                speech: "Clip three error fallback.",
                thinkingAudioUrl: null,
                audioUrl: "/api/games/inf-1/audio/f003-3?audience=public&thinking=on",
              },
            ],
          },
        ],
      };

      const view = render(<HomepageBroadcastStage initialScenes={snap} />);
      const audioEl = view.container.querySelector("audio")!;
      const playedSrcs: string[] = [];
      audioEl.play = () => {
        playedSrcs.push(audioEl.getAttribute("src") ?? audioEl.src);
        return Promise.resolve();
      };
      audioEl.pause = () => {};

      // 1. Explicit Pause + hung adopted download (F-003): must bound at 6s, abort prefetch, release worker, and fall back to canonical playback without advancing.
      fireEvent.click(view.getByRole("button", { name: "Unmute scene audio" }));
      await waitFor(() => {
        expect(requested).toEqual(["/api/games/inf-1/audio/f003-2?audience=public&thinking=on"]);
      });
      fireEvent.click(view.getByRole("button", { name: "Pause scenes" }));
      clickStageSide(view.container, "right");
      expect(view.getByText("Clip two hung while paused.")).toBeTruthy();
      expect(playedSrcs).toEqual(["/api/games/inf-1/audio/f003-1?audience=public&thinking=on"]);

      timers.advanceBy(6000);
      expect(signals.get("/api/games/inf-1/audio/f003-2?audience=public&thinking=on")?.aborted).toBe(true);
      expect(playedSrcs.at(-1)).toBe("/api/games/inf-1/audio/f003-2?audience=public&thinking=on");
      // Scene stays paused on Clip two (no unintended advance) and worker moves on to f003-3!
      expect(view.getByText("Clip two hung while paused.")).toBeTruthy();
      await waitFor(() => {
        expect(requested).toContain("/api/games/inf-1/audio/f003-3?audience=public&thinking=on");
      });

      // Late completion of aborted f003-2 loader must revoke its late blob and NOT restart playback (F-005).
      const playCountBeforeLate = playedSrcs.length;
      await act(async () => {
        resolvers.get("/api/games/inf-1/audio/f003-2?audience=public&thinking=on")!({
          status: "ready",
          objectUrl: "blob:https://thehouse.game/late-f003-2",
        });
        await Promise.resolve();
      });
      expect(revokedUrls).toContain("blob:https://thehouse.game/late-f003-2");
      expect(playedSrcs).toHaveLength(playCountBeforeLate);
      expect(getPreloadedAudioObjectUrl("/api/games/inf-1/audio/f003-2?audience=public&thinking=on")).toBeNull();

      // 2. Genuine download error on adopted f003-3 falls back cleanly to canonical URL once and advances on ended (F-004).
      fireEvent.click(view.getByRole("button", { name: "Play scenes" }));
      clickStageSide(view.container, "right");
      expect(view.getByText("Clip three error fallback.")).toBeTruthy();
      await act(async () => {
        resolvers.get("/api/games/inf-1/audio/f003-3?audience=public&thinking=on")!({
          status: "error",
          objectUrl: null,
        });
        await Promise.resolve();
      });
      expect(playedSrcs.at(-1)).toBe("/api/games/inf-1/audio/f003-3?audience=public&thinking=on");
      expect(getPreloadedAudioObjectUrl("/api/games/inf-1/audio/f003-3?audience=public&thinking=on")).toBeNull();
      fireEvent.ended(audioEl);
      expect(view.getByText("Clip one.")).toBeTruthy();

      // 3. Reduced-motion + hung adopted download (F-003): bounds at 6s and recovers canonically without advancing.
      view.unmount();
      resetHomepageScenePreloaderForTests();
      requested.length = 0;
      signals.clear();
      resolvers.clear();
      setHomepageAudioLoaderForTests(
        (url, signal) =>
          new Promise((resolve) => {
            requested.push(url);
            signals.set(url, signal);
            resolvers.set(url, resolve);
          }),
      );
      window.matchMedia = ((query: string) => ({
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      const rmView = render(<HomepageBroadcastStage initialScenes={snap} />);
      const rmAudio = rmView.container.querySelector("audio")!;
      const rmPlayed: string[] = [];
      rmAudio.play = () => {
        rmPlayed.push(rmAudio.getAttribute("src") ?? rmAudio.src);
        return Promise.resolve();
      };
      rmAudio.pause = () => {};

      fireEvent.click(rmView.getByRole("button", { name: "Unmute scene audio" }));
      await waitFor(() => {
        expect(requested).toEqual(["/api/games/inf-1/audio/f003-2?audience=public&thinking=on"]);
      });
      clickStageSide(rmView.container, "right");
      expect(rmView.getByText("Clip two hung while paused.")).toBeTruthy();

      timers.advanceBy(6000);
      expect(signals.get("/api/games/inf-1/audio/f003-2?audience=public&thinking=on")?.aborted).toBe(true);
      expect(rmPlayed.at(-1)).toBe("/api/games/inf-1/audio/f003-2?audience=public&thinking=on");
      expect(rmView.getByText("Clip two hung while paused.")).toBeTruthy();

      // 4. Pause -> Play -> Pause across the 6s adoption deadline still enforces the deadline cleanly (F-003).
      rmView.unmount();
      resetHomepageScenePreloaderForTests();
      requested.length = 0;
      signals.clear();
      resolvers.clear();
      setHomepageAudioLoaderForTests(
        (url, signal) =>
          new Promise((resolve) => {
            requested.push(url);
            signals.set(url, signal);
            resolvers.set(url, resolve);
          }),
      );
      window.matchMedia = prevMatchMedia;

      const toggleView = render(<HomepageBroadcastStage initialScenes={snap} />);
      const toggleAudio = toggleView.container.querySelector("audio")!;
      toggleAudio.play = () => Promise.resolve();
      toggleAudio.pause = () => {};
      fireEvent.click(toggleView.getByRole("button", { name: "Unmute scene audio" }));
      await waitFor(() => {
        expect(requested).toEqual(["/api/games/inf-1/audio/f003-2?audience=public&thinking=on"]);
      });
      fireEvent.ended(toggleAudio);
      expect(toggleView.getByText("Clip two hung while paused.")).toBeTruthy();
      timers.advanceBy(2000);
      fireEvent.click(toggleView.getByRole("button", { name: "Pause scenes" }));
      timers.advanceBy(1000);
      fireEvent.click(toggleView.getByRole("button", { name: "Play scenes" }));
      // At t=6000ms (while playing after resume), the original adoption deadline MUST still fire,
      // abort the hung prefetch, and fail Beat 2 cleanly (never stranded if paused again at t=7000ms)!
      timers.advanceBy(3000);
      expect(signals.get("/api/games/inf-1/audio/f003-2?audience=public&thinking=on")?.aborted).toBe(true);

      // 5. Paused manual page flip during an adopted download aborts the held prefetch and releases the worker (F-006).
      toggleView.unmount();
      resetHomepageScenePreloaderForTests();
      requested.length = 0;
      signals.clear();
      resolvers.clear();
      setHomepageAudioLoaderForTests(
        (url, signal) =>
          new Promise((resolve) => {
            requested.push(url);
            signals.set(url, signal);
            resolvers.set(url, resolve);
          }),
      );
      window.matchMedia = ((query: string) => ({
        matches: query.includes("max-width: 720px"),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;

      const longHoldSpeech =
        "Paused hold paragraph one opens the multi-page speech across compact mobile screens tonight. "
        + "Paused hold paragraph two lays out the full alliance count and hidden vote split across council. "
        + "Paused hold paragraph three pushes the remaining copy squarely onto page two on compact mobile. "
        + "Paused hold paragraph four carries the second half that must stay held cleanly while paused. "
        + "Paused hold paragraph five details the fallback plan if a swing voter breaks rank before close. "
        + "Paused hold paragraph six finishes the closing statement with unmistakable clarity tonight.";

      const holdSnap: PublicHomepageScenesSnapshot = {
        ...snap,
        influence: [
          {
            ...snap.influence[0]!,
            beats: [
              snap.influence[0]!.beats[0]!,
              { ...snap.influence[0]!.beats[1]!, speech: longHoldSpeech },
              snap.influence[0]!.beats[2]!,
            ],
          },
        ],
      };

      const holdView = render(<HomepageBroadcastStage initialScenes={holdSnap} />);
      const holdAudio = holdView.container.querySelector("audio")!;
      const holdPlayed: string[] = [];
      holdAudio.play = () => {
        holdPlayed.push(holdAudio.getAttribute("src") ?? holdAudio.src);
        return Promise.resolve();
      };
      holdAudio.pause = () => {};

      fireEvent.click(holdView.getByRole("button", { name: "Unmute scene audio" }));
      await waitFor(() => {
        expect(requested).toEqual(["/api/games/inf-1/audio/f003-2?audience=public&thinking=on"]);
      });
      fireEvent.click(holdView.getByRole("button", { name: "Pause scenes" }));
      clickStageSide(holdView.container, "right");
      expect(signals.get("/api/games/inf-1/audio/f003-2?audience=public&thinking=on")?.aborted).toBe(false);

      // Flip to page 2 while paused -> sets audioHoldPageKey -> aborts hung f003-2 and releases worker to f003-3 without playing!
      clickStageSide(holdView.container, "right");
      expect(signals.get("/api/games/inf-1/audio/f003-2?audience=public&thinking=on")?.aborted).toBe(true);
      await waitFor(() => {
        expect(requested).toContain("/api/games/inf-1/audio/f003-3?audience=public&thinking=on");
      });
      expect(holdPlayed).toEqual(["/api/games/inf-1/audio/f003-1?audience=public&thinking=on"]);
    } finally {
      timers.restore();
      window.matchMedia = prevMatchMedia;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe("HomepageAiBar", () => {
  test("picks a spark from Ideas, manages Escape focus, and routes directly into /agents/create?idea=<id>", async () => {
    const view = render(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: false })}>
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    const ideasTrigger = view.getByRole("button", { name: "Ideas" });
    fireEvent.click(ideasTrigger);
    const dialog = view.getByRole("dialog", { name: "Character ideas" });
    const sparkButtons = dialog.querySelectorAll("button[aria-pressed]");
    expect(sparkButtons.length).toBeGreaterThan(0);

    // Escape closes dialog and restores focus to trigger (F-016)
    fireEvent.keyDown(document, { key: "Escape" });
    expect(view.queryByRole("dialog", { name: "Character ideas" })).toBeNull();
    expect(document.activeElement).toBe(ideasTrigger);

    // Reopen, pick spark, and submit
    fireEvent.click(ideasTrigger);
    const reopened = view.getByRole("dialog", { name: "Character ideas" });
    fireEvent.click(reopened.querySelectorAll("button[aria-pressed]")[0]!);

    const textarea = view.getByLabelText("Make your contestant") as HTMLTextAreaElement;
    expect(textarea.value.length).toBeGreaterThan(10);
    const chosenText = textarea.value;
    // Simulate a multi-line expanded textarea before submit; entering busy must reset inline height so "Opening…" aligns with Ideas
    textarea.style.height = "64px";

    fireEvent.click(view.getByRole("button", { name: "Create contestant" }));

    await waitFor(() => {
      expect(pushedRoutes).toHaveLength(1);
    });
    expect(textarea.style.height).toBe("");

    const dest = new URL(pushedRoutes[0]!, "https://thehouse.game");
    expect(dest.pathname).toBe("/agents/create");
    expect(dest.searchParams.get("flow")).toBeNull();
    const ideaId = dest.searchParams.get("idea");
    expect(ideaId).toBeTruthy();
    expect(readCampaignIdea(ideaId!)?.text).toBe(chosenText);
  });

  test("clears account A remote draft immediately on switching to account B (F-002)", async () => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/api/agent-profiles/drafts")) {
          return new Response(
            JSON.stringify([
              { scope: "create:manage:none", name: "", updatedAt: "2026-12-07T12:00:00.000Z" },
              { scope: "create", name: "Alice Draft", updatedAt: "2026-12-06T12:00:00.000Z" },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.endsWith("/api/agent-profiles/drafts/create%3Amanage%3Anone")) {
          return new Response(
            JSON.stringify({
              version: "v5",
              document: {
                version: AGENT_EDITOR_DRAFT_VERSION,
                savedAt: "2026-12-07T12:00:00.000Z",
                current: { name: "", personality: "" },
                conversation: { input: "Legacy unsent prompt only", messages: [] },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            version: "v4",
            document: {
              version: AGENT_EDITOR_DRAFT_VERSION,
              savedAt: "2026-12-06T12:00:00.000Z",
              current: { name: "Alice Draft", personality: "Sharp schemer" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = render(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({ authenticated: true, userId: "user-a", withHydratedAccount: true })}
        >
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(await view.findByText(/Continue Alice Draft/)).toBeTruthy();

    // Switch to account B whose fetch fails — account A's draft must vanish immediately
    globalThis.fetch = Object.assign(
      async () => new Response("error", { status: 500 }),
      { preconnect: originalFetch.preconnect },
    );
    view.rerender(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({ authenticated: true, userId: "user-b", withHydratedAccount: true })}
        >
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.queryByText(/Continue Alice Draft/)).toBeNull();
  });

  test("locks submitted idea during pending auth verification and cancels delayed navigation on unmount (F-012, F-013)", async () => {
    // 1. F-012: Capture original text while authReady=false and close Ideas dialog
    const view = render(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider value={makeAuthState({ ready: false, authenticated: false })}>
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    const textarea = view.getByLabelText("Make your contestant") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "A quiet librarian with knives" } });
    fireEvent.click(view.getByRole("button", { name: "Ideas" }));
    expect(view.getByRole("dialog", { name: "Character ideas" })).toBeTruthy();

    // Submit while auth is not ready -> popover closes immediately and locks submission
    fireEvent.click(view.getByRole("button", { name: "Create contestant" }));
    expect(view.queryByRole("dialog", { name: "Character ideas" })).toBeNull();

    // Auth finishes loading -> proceeds with exact original text
    view.rerender(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider value={makeAuthState({ ready: true, authenticated: false })}>
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    await waitFor(() => expect(pushedRoutes).toHaveLength(1));
    const ideaId = new URL(pushedRoutes[0]!, "https://thehouse.game").searchParams.get("idea")!;
    expect(readCampaignIdea(ideaId)?.text).toBe("A quiet librarian with knives");
    view.unmount();

    // 2. F-013: Unmounting during transition delay prevents storage write & router push
    pushedRoutes.length = 0;
    const beforeStorageCount = sessionStorage.length;
    const view2 = render(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider value={makeAuthState({ ready: true, authenticated: false })}>
          <HomepageAiBar onTransitionStart={() => {}} />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );
    const textarea2 = view2.getByLabelText("Make your contestant") as HTMLTextAreaElement;
    fireEvent.input(textarea2, { target: { value: "Unmount test contestant" } });
    fireEvent.click(view2.getByRole("button", { name: "Create contestant" }));
    view2.unmount();

    await new Promise((resolve) => setTimeout(resolve, 230));
    expect(pushedRoutes).toHaveLength(0);
    expect(sessionStorage.length).toBe(beforeStorageCount);
  });

  test("never mounts Turnstile on the homepage and hands off the prompt directly to /agents/create with transition", async () => {
    let renderCalls = 0;
    const win = window as unknown as { turnstile?: unknown };
    const previousTurnstile = win.turnstile;
    win.turnstile = {
      render() {
        renderCalls += 1;
        return `home-widget-${renderCalls}`;
      },
      remove() {},
    };

    try {
      let transitionStarts = 0;
      const view = render(
        <RuntimeConfigProvider
          initialConfig={{ ...BASE_RUNTIME_CONFIG, TURNSTILE_SITE_KEY: "site-key-1" }}
        >
          <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: false })}>
            <HomepageAiBar onTransitionStart={() => { transitionStarts += 1; }} />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>,
      );

      await act(async () => {
        await Promise.resolve();
      });
      expect(renderCalls).toBe(0);
      expect(view.container.querySelector("[data-anonymous-human-check]")).toBeNull();

      const textarea = view.getByLabelText("Make your contestant") as HTMLTextAreaElement;
      fireEvent.input(textarea, { target: { value: "A charming saboteur with a velvet ledger" } });
      fireEvent.keyDown(textarea, { key: "Enter" });

      await waitFor(() => expect(pushedRoutes).toHaveLength(1));
      expect(transitionStarts).toBe(1);
      expect(renderCalls).toBe(0);
      const ideaId = new URL(pushedRoutes[0]!, "https://thehouse.game").searchParams.get("idea")!;
      expect(readCampaignIdea(ideaId)).toEqual({
        text: "A charming saboteur with a velvet ledger",
        autoStart: true,
      });
    } finally {
      if (previousTurnstile === undefined) {
        delete win.turnstile;
      } else {
        win.turnstile = previousTurnstile;
      }
    }
  });

  test("ignores unrelated root style mutations, skips redundant writes, and preserves scrollPaddingBottom across shared CTA dock cleanup", () => {
    const prevMutationObserver = globalThis.MutationObserver;
    const prevResizeObserver = globalThis.ResizeObserver;
    const prevInnerWidth = window.innerWidth;
    const prevInnerHeight = window.innerHeight;
    const mutationObserverState: {
      target: Node | null;
      options: MutationObserverInit | undefined;
      disconnected: boolean;
    } = {
      target: null,
      options: undefined,
      disconnected: false,
    };
    let observerCallback: (() => void) | null = null;
    const resizeCallbacks = new Map<Element, () => void>();

    globalThis.MutationObserver = class MockMutationObserver {
      constructor(cb: MutationCallback) {
        observerCallback = () => {
          if (!mutationObserverState.disconnected && mutationObserverState.target === document.documentElement) {
            cb([], this as unknown as MutationObserver);
          }
        };
      }
      observe(target: Node, options?: MutationObserverInit) {
        mutationObserverState.target = target;
        mutationObserverState.options = options;
        mutationObserverState.disconnected = false;
      }
      disconnect() {
        mutationObserverState.disconnected = true;
      }
      takeRecords() { return []; }
    } as unknown as typeof MutationObserver;

    globalThis.ResizeObserver = class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        resizeCallbacks.set(target, () => this.cb([], this as unknown as ResizeObserver));
      }
      unobserve(target: Element) {
        resizeCallbacks.delete(target);
      }
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });

    const rootStyle = document.documentElement.style;
    const origScrollPaddingDesc = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(rootStyle),
      "scrollPaddingBottom",
    );
    let scrollPaddingWrites = 0;
    let backingScrollPadding = rootStyle.scrollPaddingBottom;
    Object.defineProperty(rootStyle, "scrollPaddingBottom", {
      configurable: true,
      get() {
        return origScrollPaddingDesc?.get
          ? origScrollPaddingDesc.get.call(rootStyle)
          : backingScrollPadding;
      },
      set(val: string) {
        scrollPaddingWrites += 1;
        backingScrollPadding = val;
        origScrollPaddingDesc?.set?.call(rootStyle, val);
      },
    });

    const makeCtaCtx = (showAction: boolean): HouseNextActionContextValue => ({
      authenticated: true,
      summary: null,
      eligibleReview: null,
      productionTasks: null,
      pushEnv: {
        supported: false,
        isIos: false,
        isStandalone: false,
        requiresIosHomeScreen: false,
        permission: "default",
      },
      currentBrowserSubscribed: false,
      vapidPublicKey: "",
      selectAction: ({ placement }) =>
        placement === "dock" && showAction ? { kind: "create_first_agent" } : null,
      enablePush: async () => ({ status: "unsupported", error: "unsupported" }),
      endPushRecovery: () => {},
      dismissAction: () => {},
      refresh: () => {},
      openProductionTasks: () => {},
      openProfileOnboarding: null,
    });

    try {
      const renderTree = (showAiBar: boolean, showCtaDock: boolean) => (
        <HouseNextActionContext.Provider value={makeCtaCtx(showCtaDock)}>
          <main>
            <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
              <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: true })}>
                {showAiBar && <HomepageAiBar />}
              </InfluenceAuthContext.Provider>
            </RuntimeConfigProvider>
          </main>
          <HouseNextActionDock />
        </HouseNextActionContext.Provider>
      );

      const view = render(renderTree(true, false));
      expect(mutationObserverState.target).toBe(document.documentElement);
      expect(mutationObserverState.options).toEqual({ attributes: true, attributeFilter: ["style"] });

      const mainEl = view.container.querySelector("main") as HTMLElement;
      const origSetProperty = mainEl.style.setProperty.bind(mainEl.style);
      let dockHeightWrites = 0;
      mainEl.style.setProperty = (prop: string, val: string | null, priority?: string) => {
        if (prop === "--ai-dock-height") dockHeightWrites += 1;
        origSetProperty(prop, val, priority);
      };

      const dockEl = view.container.querySelector("main > div") as HTMLElement;
      dockEl.getBoundingClientRect = () =>
        ({ left: 0, top: 818, width: 1440, height: 82, right: 1440, bottom: 900, x: 0, y: 818, toJSON: () => ({}) }) as DOMRect;

      act(() => {
        resizeCallbacks.get(dockEl)?.();
      });
      expect(dockHeightWrites).toBe(1);
      expect(document.documentElement.style.scrollPaddingBottom).toBe("98px");
      const writesAfterFirstSync = scrollPaddingWrites;

      // Repeated ResizeObserver callbacks with unchanged dock height skip BOTH --ai-dock-height
      // and scrollPaddingBottom writes.
      act(() => {
        resizeCallbacks.get(dockEl)?.();
      });
      expect(dockHeightWrites).toBe(1);
      expect(scrollPaddingWrites).toBe(writesAfterFirstSync);

      // Mounting HouseNextActionDock combines both contributions with max(...) without triggering
      // HomepageAiBar's consentObserver to clobber it.
      view.rerender(renderTree(true, true));
      const ctaSection = view.container.querySelector("section") as HTMLElement;
      expect(ctaSection).toBeTruthy();
      ctaSection.getBoundingClientRect = () =>
        ({ left: 1084, top: 736, width: 340, height: 148, right: 1424, bottom: 884, x: 1084, y: 736, toJSON: () => ({}) }) as DOMRect;
      act(() => {
        resizeCallbacks.get(ctaSection)?.();
        observerCallback?.();
      });
      expect(document.documentElement.style.scrollPaddingBottom).toBe(
        "max(98px, calc(180px + env(safe-area-inset-bottom)))",
      );
      expect(dockHeightWrites).toBe(1);

      // Consent banner appearing while CTA dock is mounted updates HomepageAiBar's contribution
      // cleanly to 218px inside max(...).
      document.documentElement.style.setProperty("--consent-banner-height", "120px");
      act(() => {
        observerCallback?.();
      });
      expect(document.documentElement.style.scrollPaddingBottom).toBe(
        "max(218px, calc(180px + env(safe-area-inset-bottom)))",
      );

      // Dismissing HouseNextActionDock removes ONLY its contribution and keeps HomepageAiBar's
      // updated 218px clearance instead of restoring a stale mount-time 98px snapshot (F-001).
      view.rerender(renderTree(true, false));
      expect(document.documentElement.style.scrollPaddingBottom).toBe("218px");

      // Re-mounting CTA dock and unmounting HomepageAiBar leaves CTA dock's clearance intact.
      view.rerender(renderTree(true, true));
      const ctaSection2 = view.container.querySelector("section") as HTMLElement;
      ctaSection2.getBoundingClientRect = () =>
        ({ left: 1084, top: 736, width: 340, height: 148, right: 1424, bottom: 884, x: 1084, y: 736, toJSON: () => ({}) }) as DOMRect;
      act(() => {
        resizeCallbacks.get(ctaSection2)?.();
      });
      expect(document.documentElement.style.scrollPaddingBottom).toBe(
        "max(218px, calc(180px + env(safe-area-inset-bottom)))",
      );

      view.rerender(renderTree(false, true));
      expect(mutationObserverState.disconnected).toBe(true);
      expect(document.documentElement.style.scrollPaddingBottom).toBe(
        "calc(180px + env(safe-area-inset-bottom))",
      );

      // Dismissing the final dock restores baseline (empty).
      view.rerender(renderTree(false, false));
      expect(document.documentElement.style.scrollPaddingBottom).toBe("");

      document.documentElement.style.removeProperty("--consent-banner-height");
      view.unmount();
    } finally {
      Reflect.deleteProperty(rootStyle, "scrollPaddingBottom");
      globalThis.MutationObserver = prevMutationObserver;
      globalThis.ResizeObserver = prevResizeObserver;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevInnerWidth });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: prevInnerHeight });
    }
  });
});
