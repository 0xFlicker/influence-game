import { afterEach, describe, expect, it } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Window } from "happy-dom";
import {
  measureRelativeStageRect,
  VotePresentation,
} from "../app/games/[slug]/components/vote-presentation";
import { soloPresentationDurationMs } from "../app/games/[slug]/components/solo-presentation-timing";
import { votePresentationTiming } from "../app/games/[slug]/components/vote-presentation-timing";
import type { SceneFrame } from "../app/games/[slug]/components/visual-scene-layout";
import type { VoteLedgerState } from "../app/games/[slug]/components/vote-ledger-model";
import type { FormatPresentationRosterPlayer } from "../app/games/[slug]/components/types";

let restoreDOM: (() => Promise<void>) | undefined;

function installDOM(options?: { captureObservers?: ResizeObserverCallback[] }) {
  const dom = new Window({ url: "http://localhost" });
  Object.defineProperty(dom.document, "fonts", {
    configurable: true,
    value: { ready: Promise.resolve() },
  });

  class TestResizeObserver implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      options?.captureObservers?.push(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const keys = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "Element",
    "Node",
    "Event",
    "ResizeObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "getComputedStyle",
  ] as const;
  const descriptors = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));

  for (const key of keys) {
    const value =
      key === "window"
        ? dom
        : key === "ResizeObserver"
          ? TestResizeObserver
          : key === "getComputedStyle"
            ? dom.getComputedStyle.bind(dom)
            : key === "requestAnimationFrame"
              ? dom.requestAnimationFrame.bind(dom)
              : key === "cancelAnimationFrame"
                ? dom.cancelAnimationFrame.bind(dom)
                : dom[key];
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }

  restoreDOM = async () => {
    await act(async () => {
      cleanup();
    });
    await dom.close();
    for (const key of keys) {
      const descriptor = descriptors.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };

  return dom;
}

afterEach(async () => {
  await restoreDOM?.();
  restoreDOM = undefined;
});

function makeDomRect(rect: SceneFrame): DOMRect {
  return {
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON() {
      return rect;
    },
  };
}

function mockElementGeometry(
  element: HTMLElement,
  options: { clientWidth?: number; clientHeight?: number; rect: SceneFrame },
) {
  if (options.clientWidth !== undefined) {
    Object.defineProperty(element, "clientWidth", {
      configurable: true,
      value: options.clientWidth,
    });
  }
  if (options.clientHeight !== undefined) {
    Object.defineProperty(element, "clientHeight", {
      configurable: true,
      value: options.clientHeight,
    });
  }
  element.getBoundingClientRect = () => makeDomRect(options.rect);
}

function scaleRectFromOrigin(
  origin: { left: number; top: number },
  logical: SceneFrame,
  scaleX: number,
  scaleY = scaleX,
): SceneFrame {
  return {
    left: origin.left + logical.left * scaleX,
    top: origin.top + logical.top * scaleY,
    width: logical.width * scaleX,
    height: logical.height * scaleY,
  };
}

const LOGICAL_STAGE = { width: 1280, height: 720 };
const LOGICAL_FROM: SceneFrame = { left: 490, top: 224, width: 300, height: 496 };
const LOGICAL_TO: SceneFrame = { left: 842, top: 68, width: 24, height: 24 };

const ROSTER = [
  {
    id: "atlas",
    name: "Atlas",
    persona: "strategic",
    avatarUrl: "/avatars/personas/strategic.png",
    fullBodyReferenceUrl: "/avatars/personas/full-body-v1/strategic.webp",
  },
  {
    id: "lyra",
    name: "Lyra",
    persona: "diplomat",
    avatarUrl: "/avatars/personas/diplomat.png",
    fullBodyReferenceUrl: "/avatars/personas/full-body-v1/diplomat.webp",
  },
] as const satisfies readonly FormatPresentationRosterPlayer[];

const LEDGER: VoteLedgerState = {
  title: "Empower vote",
  votes: [{ voterId: "atlas", targetId: "lyra", choice: "empower" }],
  current: { voterId: "atlas", targetId: "lyra", choice: "empower" },
  total: 2,
  polarity: false,
};

const BEAT = {
  kind: "portrait" as const,
  purpose: "Ballot" as const,
  player: ROSTER[0]!,
  speech: {
    id: "ballot-atlas-1",
    playerId: "atlas",
    speaker: "Atlas",
    text: "Lyra",
  },
};

describe("measureRelativeStageRect", () => {
  it("normalizes CSS-scaled Studio Player bounding rects identically to 1:1 unscaled coordinates", () => {
    installDOM();
    const root = document.createElement("div");
    const fromEl = document.createElement("img");
    const toEl = document.createElement("span");

    const unscaledOrigin = { left: 40, top: 24 };
    mockElementGeometry(root, {
      clientWidth: LOGICAL_STAGE.width,
      clientHeight: LOGICAL_STAGE.height,
      rect: { ...unscaledOrigin, ...LOGICAL_STAGE },
    });
    mockElementGeometry(fromEl, {
      rect: scaleRectFromOrigin(unscaledOrigin, LOGICAL_FROM, 1),
    });
    mockElementGeometry(toEl, {
      rect: scaleRectFromOrigin(unscaledOrigin, LOGICAL_TO, 1),
    });
    const unscaledFrom = measureRelativeStageRect(root, fromEl);
    const unscaledTo = measureRelativeStageRect(root, toEl);

    const scale = 0.55;
    const scaledOrigin = { left: 210, top: 96 };
    mockElementGeometry(root, {
      clientWidth: LOGICAL_STAGE.width,
      clientHeight: LOGICAL_STAGE.height,
      rect: {
        left: scaledOrigin.left,
        top: scaledOrigin.top,
        width: LOGICAL_STAGE.width * scale,
        height: LOGICAL_STAGE.height * scale,
      },
    });
    mockElementGeometry(fromEl, {
      rect: scaleRectFromOrigin(scaledOrigin, LOGICAL_FROM, scale),
    });
    mockElementGeometry(toEl, {
      rect: scaleRectFromOrigin(scaledOrigin, LOGICAL_TO, scale),
    });
    const scaledFrom = measureRelativeStageRect(root, fromEl);
    const scaledTo = measureRelativeStageRect(root, toEl);

    expect(unscaledFrom).toEqual(LOGICAL_FROM);
    expect(unscaledTo).toEqual(LOGICAL_TO);

    expect(scaledFrom.left).toBeCloseTo(unscaledFrom.left, 6);
    expect(scaledFrom.top).toBeCloseTo(unscaledFrom.top, 6);
    expect(scaledFrom.width).toBeCloseTo(unscaledFrom.width, 6);
    expect(scaledFrom.height).toBeCloseTo(unscaledFrom.height, 6);

    expect(scaledTo.left).toBeCloseTo(unscaledTo.left, 6);
    expect(scaledTo.top).toBeCloseTo(unscaledTo.top, 6);
    expect(scaledTo.width).toBeCloseTo(unscaledTo.width, 6);
    expect(scaledTo.height).toBeCloseTo(unscaledTo.height, 6);
  });

  it("falls back to scale 1 when stage client dimensions or bounding box are zero", () => {
    installDOM();
    const root = document.createElement("div");
    const child = document.createElement("div");

    mockElementGeometry(root, {
      clientWidth: 0,
      clientHeight: 0,
      rect: { left: 10, top: 20, width: 0, height: 0 },
    });
    mockElementGeometry(child, {
      rect: { left: 30, top: 50, width: 100, height: 80 },
    });

    expect(measureRelativeStageRect(root, child)).toEqual({
      left: 20,
      top: 30,
      width: 100,
      height: 80,
    });
  });
});

describe("VotePresentation flight coordinates inside scaled Studio Player", () => {
  function renderBallotAtScale(options: { scale: number; elapsedMs: number; origin: { left: number; top: number } }) {
    installDOM();
    const view = render(
      <VotePresentation
        beat={BEAT}
        ledger={LEDGER}
        roster={ROSTER}
        elapsedMs={options.elapsedMs}
      />,
    );

    const root = view.container.querySelector<HTMLElement>("[data-vote-presentation]");
    const portrait = view.container.querySelector<HTMLImageElement>("[data-solo-portrait]");
    const destination = view.container.querySelector<HTMLElement>(
      '[data-ledger-current="true"] [data-voter-portrait]',
    );
    expect(root).not.toBeNull();
    expect(portrait).not.toBeNull();
    expect(destination).not.toBeNull();

    mockElementGeometry(root!, {
      clientWidth: LOGICAL_STAGE.width,
      clientHeight: LOGICAL_STAGE.height,
      rect: {
        left: options.origin.left,
        top: options.origin.top,
        width: LOGICAL_STAGE.width * options.scale,
        height: LOGICAL_STAGE.height * options.scale,
      },
    });
    mockElementGeometry(portrait!, {
      rect: scaleRectFromOrigin(options.origin, LOGICAL_FROM, options.scale),
    });
    mockElementGeometry(destination!, {
      rect: scaleRectFromOrigin(options.origin, LOGICAL_TO, options.scale),
    });
    Object.defineProperty(portrait!, "naturalWidth", { configurable: true, value: 600 });
    Object.defineProperty(portrait!, "naturalHeight", { configurable: true, value: 1000 });

    // Loading the portrait triggers onImageReady -> useLayoutEffect runs measure() immediately
    // even when ResizeObserver does not fire a callback.
    act(() => {
      fireEvent.load(portrait!);
    });

    const flying = view.container.querySelector<HTMLElement>("[data-ballot-collection]");
    expect(flying).not.toBeNull();
    return {
      left: Number.parseFloat(flying!.style.left),
      top: Number.parseFloat(flying!.style.top),
      width: Number.parseFloat(flying!.style.width),
      height: Number.parseFloat(flying!.style.height),
    };
  }

  it("renders [data-ballot-collection] at identical logical coordinates at scale=0.55 and scale=1", async () => {
    const duration = soloPresentationDurationMs(BEAT.speech.text);
    const midFlightMs = duration - 375;
    const timing = votePresentationTiming(midFlightMs, duration);
    expect(timing.revealed).toBe(true);
    expect(timing.progress).toBeGreaterThan(0);
    expect(timing.progress).toBeLessThan(1);

    const expectedMidFrame = {
      left: LOGICAL_FROM.left + (LOGICAL_TO.left - LOGICAL_FROM.left) * timing.progress,
      top:
        LOGICAL_FROM.top +
        (LOGICAL_TO.top - LOGICAL_FROM.top) * timing.progress -
        Math.sin(timing.progress * Math.PI) * 48,
      width: LOGICAL_FROM.width + (LOGICAL_TO.width - LOGICAL_FROM.width) * timing.progress,
      height: LOGICAL_FROM.height + (LOGICAL_TO.height - LOGICAL_FROM.height) * timing.progress,
    };

    const unscaled = renderBallotAtScale({
      scale: 1,
      elapsedMs: midFlightMs,
      origin: { left: 0, top: 0 },
    });
    await restoreDOM?.();
    restoreDOM = undefined;

    const scaled = renderBallotAtScale({
      scale: 0.55,
      elapsedMs: midFlightMs,
      origin: { left: 240, top: 112 },
    });

    expect(unscaled.left).toBeCloseTo(expectedMidFrame.left, 4);
    expect(unscaled.top).toBeCloseTo(expectedMidFrame.top, 4);
    expect(unscaled.width).toBeCloseTo(expectedMidFrame.width, 4);
    expect(unscaled.height).toBeCloseTo(expectedMidFrame.height, 4);

    expect(scaled.left).toBeCloseTo(unscaled.left, 4);
    expect(scaled.top).toBeCloseTo(unscaled.top, 4);
    expect(scaled.width).toBeCloseTo(unscaled.width, 4);
    expect(scaled.height).toBeCloseTo(unscaled.height, 4);
  });

  it("lands [data-ballot-collection] at the exact unscaled logical ledger target near progress=1 under scale=0.55", () => {
    const duration = soloPresentationDurationMs(BEAT.speech.text);
    const arrivalMs = duration - 1;
    const timing = votePresentationTiming(arrivalMs, duration);
    expect(timing.progress).toBeGreaterThan(0.99);
    expect(timing.progress).toBeLessThan(1);

    const scaledArrival = renderBallotAtScale({
      scale: 0.55,
      elapsedMs: arrivalMs,
      origin: { left: 240, top: 112 },
    });

    const expectedArrival = {
      left: LOGICAL_FROM.left + (LOGICAL_TO.left - LOGICAL_FROM.left) * timing.progress,
      top:
        LOGICAL_FROM.top +
        (LOGICAL_TO.top - LOGICAL_FROM.top) * timing.progress -
        Math.sin(timing.progress * Math.PI) * 48,
      width: LOGICAL_FROM.width + (LOGICAL_TO.width - LOGICAL_FROM.width) * timing.progress,
      height: LOGICAL_FROM.height + (LOGICAL_TO.height - LOGICAL_FROM.height) * timing.progress,
    };

    expect(scaledArrival.left).toBeCloseTo(expectedArrival.left, 4);
    expect(scaledArrival.top).toBeCloseTo(expectedArrival.top, 4);
    expect(scaledArrival.width).toBeCloseTo(expectedArrival.width, 4);
    expect(scaledArrival.height).toBeCloseTo(expectedArrival.height, 4);

    // Near progress=1, the flying portrait converges on the exact unscaled ledger target (842, 68, 24x24),
    // not the double-scaled position (~463, ~37, 13.2x13.2).
    expect(Math.abs(scaledArrival.left - LOGICAL_TO.left)).toBeLessThan(1);
    expect(Math.abs(scaledArrival.top - LOGICAL_TO.top)).toBeLessThan(1);
    expect(Math.abs(scaledArrival.width - LOGICAL_TO.width)).toBeLessThan(1);
    expect(Math.abs(scaledArrival.height - LOGICAL_TO.height)).toBeLessThan(1);
  });

  it("re-measures normalized logical coordinates when ResizeObserver fires after a layout update", () => {
    const observers: ResizeObserverCallback[] = [];
    installDOM({ captureObservers: observers });
    const duration = soloPresentationDurationMs(BEAT.speech.text);
    const arrivalMs = duration - 1;
    const timing = votePresentationTiming(arrivalMs, duration);
    const scale = 0.55;
    const origin = { left: 180, top: 88 };

    const view = render(
      <VotePresentation
        beat={BEAT}
        ledger={LEDGER}
        roster={ROSTER}
        elapsedMs={arrivalMs}
      />,
    );

    const root = view.container.querySelector<HTMLElement>("[data-vote-presentation]")!;
    const portrait = view.container.querySelector<HTMLImageElement>("[data-solo-portrait]")!;
    const destination = view.container.querySelector<HTMLElement>(
      '[data-ledger-current="true"] [data-voter-portrait]',
    )!;

    mockElementGeometry(root, {
      clientWidth: LOGICAL_STAGE.width,
      clientHeight: LOGICAL_STAGE.height,
      rect: {
        left: origin.left,
        top: origin.top,
        width: LOGICAL_STAGE.width * scale,
        height: LOGICAL_STAGE.height * scale,
      },
    });
    mockElementGeometry(portrait, {
      rect: scaleRectFromOrigin(origin, LOGICAL_FROM, scale),
    });
    mockElementGeometry(destination, {
      rect: scaleRectFromOrigin(origin, LOGICAL_TO, scale),
    });
    Object.defineProperty(portrait, "naturalWidth", { configurable: true, value: 600 });
    Object.defineProperty(portrait, "naturalHeight", { configurable: true, value: 1000 });

    act(() => {
      fireEvent.load(portrait);
    });

    const movedTo: SceneFrame = { left: 960, top: 92, width: 28, height: 28 };
    mockElementGeometry(destination, {
      rect: scaleRectFromOrigin(origin, movedTo, scale),
    });

    const observerStub: ResizeObserver = {
      observe() {},
      unobserve() {},
      disconnect() {},
    };
    act(() => {
      for (const callback of observers) callback([], observerStub);
    });

    const flying = view.container.querySelector<HTMLElement>("[data-ballot-collection]")!;
    const expectedLeft = LOGICAL_FROM.left + (movedTo.left - LOGICAL_FROM.left) * timing.progress;
    const expectedTop =
      LOGICAL_FROM.top +
      (movedTo.top - LOGICAL_FROM.top) * timing.progress -
      Math.sin(timing.progress * Math.PI) * 48;
    expect(Number.parseFloat(flying.style.left)).toBeCloseTo(expectedLeft, 4);
    expect(Number.parseFloat(flying.style.top)).toBeCloseTo(expectedTop, 4);
    expect(Number.parseFloat(flying.style.width)).toBeCloseTo(
      LOGICAL_FROM.width + (movedTo.width - LOGICAL_FROM.width) * timing.progress,
      4,
    );
    expect(Number.parseFloat(flying.style.height)).toBeCloseTo(
      LOGICAL_FROM.height + (movedTo.height - LOGICAL_FROM.height) * timing.progress,
      4,
    );
  });
});
