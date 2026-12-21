import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { useEffect, useLayoutEffect, useRef } from "react";
import {
  CreatorBarTransitionProvider,
  useCreatorBarTransition,
} from "../components/creator-bar-transition";

let mockPathname = "/";
mock.module("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

const domKeys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "requestAnimationFrame",
  "cancelAnimationFrame",
] as const;

const savedDescriptors = new Map(
  domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);

let happyWindow: Window;

function mockRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
  el.getBoundingClientRect = () =>
    ({
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }) as DOMRect;
}

function setReducedMotion(matches: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? matches : false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  mockPathname = "/";
  happyWindow = new Window({ url: "http://localhost:3000/" });
  for (const key of domKeys) {
    if (key === "requestAnimationFrame") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number,
      });
    } else if (key === "cancelAnimationFrame") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: (id: number) => clearTimeout(id),
      });
    } else {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: key === "window" ? happyWindow : happyWindow[key],
      });
    }
  }
  setReducedMotion(false);
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  happyWindow.close();
  for (const key of domKeys) {
    const desc = savedDescriptors.get(key);
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("CreatorBarTransitionProvider", () => {
  test("glides the AI bar from source page rect to /agents/create composer rect and cleans up on settle", async () => {
    const apiBox: { current: ReturnType<typeof useCreatorBarTransition> | null } = { current: null };
    const sourceEl = document.createElement("div");
    mockRect(sourceEl, { left: 200, top: 480, width: 800, height: 58 });

    function SourceHarness() {
      const ctx = useCreatorBarTransition();
      useEffect(() => {
        apiBox.current = ctx;
      }, [ctx]);
      return <div data-source-hidden={String(ctx.isSourceHidden)} />;
    }

    function TargetHarness() {
      const ctx = useCreatorBarTransition();
      const ref = useRef<HTMLDivElement>(null);
      useEffect(() => {
        apiBox.current = ctx;
      }, [ctx]);
      useLayoutEffect(() => {
        if (ref.current) {
          mockRect(ref.current, { left: 200, top: 760, width: 800, height: 58 });
        }
        ctx.registerTarget(ref.current);
        return () => ctx.registerTarget(null);
      }, [ctx]);
      return <div ref={ref} data-target-hidden={String(ctx.isTargetHidden)} />;
    }

    const view = render(
      <CreatorBarTransitionProvider>
        <SourceHarness />
      </CreatorBarTransitionProvider>,
    );

    let started = false;
    act(() => {
      started = apiBox.current!.startHandoff(sourceEl, {
        placeholder: "Opening…",
        targetPlaceholder: "Generating…",
      });
    });
    expect(started).toBe(true);
    expect(document.documentElement.dataset.creatorTransition).toBe("exiting");
    expect(view.container.querySelector('[data-source-hidden="true"]')).toBeTruthy();
    const overlay = view.container.querySelector("[data-creator-bar-overlay]") as HTMLElement;
    expect(overlay).toBeTruthy();
    expect(overlay.style.top).toBe("480px");
    expect(overlay.textContent).toContain("Opening…");

    // Navigate to /agents/create and mount target composer
    mockPathname = "/agents/create";
    view.rerender(
      <CreatorBarTransitionProvider>
        <TargetHarness />
      </CreatorBarTransitionProvider>,
    );

    await waitFor(() => {
      expect(document.documentElement.dataset.creatorTransition).toBe("entering");
      const gliding = view.container.querySelector('[data-phase="gliding"]') as HTMLElement | null;
      expect(gliding).toBeTruthy();
      expect(gliding!.style.transform).toBe("translate3d(0px, 280px, 0)");
      expect(gliding!.textContent).toContain("Generating…");
    });

    // After glide settles (~460ms), overlay unmounts and real target composer becomes visible
    await waitFor(
      () => {
        expect(view.container.querySelector("[data-creator-bar-overlay]")).toBeNull();
        expect(document.documentElement.dataset.creatorTransition).toBeUndefined();
        expect(view.container.querySelector('[data-target-hidden="false"]')).toBeTruthy();
      },
      { timeout: 1200 },
    );
  });

  test("skips floating handoff under prefers-reduced-motion and cancels if route leaves flow", () => {
    const apiBox: { current: ReturnType<typeof useCreatorBarTransition> | null } = { current: null };
    const sourceEl = document.createElement("div");
    mockRect(sourceEl, { left: 200, top: 480, width: 800, height: 58 });

    function Harness() {
      const ctx = useCreatorBarTransition();
      useEffect(() => {
        apiBox.current = ctx;
      }, [ctx]);
      return null;
    }

    const view = render(
      <CreatorBarTransitionProvider>
        <Harness />
      </CreatorBarTransitionProvider>,
    );

    setReducedMotion(true);
    expect(apiBox.current!.startHandoff(sourceEl)).toBe(false);
    expect(view.container.querySelector("[data-creator-bar-overlay]")).toBeNull();

    setReducedMotion(false);
    act(() => {
      expect(apiBox.current!.startHandoff(sourceEl)).toBe(true);
    });
    expect(view.container.querySelector("[data-creator-bar-overlay]")).toBeTruthy();

    // Navigating to an unrelated route immediately cancels the handoff
    mockPathname = "/games";
    view.rerender(
      <CreatorBarTransitionProvider>
        <Harness />
      </CreatorBarTransitionProvider>,
    );
    expect(view.container.querySelector("[data-creator-bar-overlay]")).toBeNull();
    expect(document.documentElement.dataset.creatorTransition).toBeUndefined();
  });
});
