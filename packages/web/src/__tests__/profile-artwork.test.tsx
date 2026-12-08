import { afterEach, beforeEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { Window } from "happy-dom";
import { ProfileArtwork } from "../app/agents/[id]/profile-artwork";
import {
  publicAgentArtworkSrcSet,
  publicAgentArtworkUrlAtWidth,
} from "../lib/public-agent-artwork";

const globalKeys = ["window", "document", "navigator", "HTMLElement", "HTMLImageElement", "Element", "Node", "Event"] as const;
const saved = new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let dom: Window;

beforeEach(() => {
  dom = new Window({ url: "http://localhost" });
  for (const key of globalKeys) {
    Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : dom[key] });
  }
});

afterEach(() => {
  cleanup();
  dom.close();
  for (const key of globalKeys) {
    const descriptor = saved.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

test("publicAgentArtworkSrcSet appends allowlisted widths only to public agent art routes", () => {
  const versioned = "/api/public/agents/atlas-1/art?kind=full-body&v=0123456789abcdef";
  expect(publicAgentArtworkUrlAtWidth(versioned, 400)).toBe(
    "/api/public/agents/atlas-1/art?kind=full-body&v=0123456789abcdef&w=400",
  );
  expect(publicAgentArtworkSrcSet(versioned, [256, 400, 800])).toBe([
    "/api/public/agents/atlas-1/art?kind=full-body&v=0123456789abcdef&w=256 256w",
    "/api/public/agents/atlas-1/art?kind=full-body&v=0123456789abcdef&w=400 400w",
    "/api/public/agents/atlas-1/art?kind=full-body&v=0123456789abcdef&w=800 800w",
  ].join(", "));
  expect(publicAgentArtworkSrcSet("https://assets.thehouse.game/pfp/atlas.png")).toBeUndefined();
  expect(publicAgentArtworkSrcSet("/avatars/personas/strategic.png")).toBeUndefined();
});

test("ProfileArtwork renders responsive srcSet and does not reassign img.src across parent re-renders", () => {
  const fullBodyImageUrl = "/api/public/agents/carousel-atlas/art?kind=full-body&v=0123456789abcdef";
  const settled: HTMLImageElement[] = [];
  const view = render(
    <ProfileArtwork
      name="Atlas E2E"
      avatarUrl="/avatars/personas/strategic.png"
      fullBodyImageUrl={fullBodyImageUrl}
      role={{ key: "strategic", label: "Strategic" }}
      decorative
      fetchPriority="high"
      onSettled={image => settled.push(image)}
    />,
  );

  const img = view.container.querySelector("img") as HTMLImageElement;
  expect(img).toBeTruthy();
  expect(img.getAttribute("src")).toBe(fullBodyImageUrl);
  expect(img.getAttribute("srcset")).toContain("&w=256 256w");
  expect(img.getAttribute("srcset")).toContain("&w=400 400w");
  expect(img.getAttribute("srcset")).toContain("&w=800 800w");
  expect(img.getAttribute("sizes")).toBeTruthy();

  let srcAssignments = 0;
  const protoDescriptor = Object.getOwnPropertyDescriptor(dom.HTMLImageElement.prototype, "src");
  Object.defineProperty(img, "src", {
    configurable: true,
    get() {
      return protoDescriptor?.get?.call(this) ?? this.getAttribute("src") ?? "";
    },
    set(value: string) {
      srcAssignments++;
      protoDescriptor?.set?.call(this, value);
    },
  });

  fireEvent.load(img);
  expect(settled).toHaveLength(1);

  // Re-render with fresh inline onSettled callbacks and changing props
  // (as AgentCarousel does on mount/autoplay/hover/tap).
  view.rerender(
    <ProfileArtwork
      name="Atlas E2E"
      avatarUrl="/avatars/personas/strategic.png"
      fullBodyImageUrl={fullBodyImageUrl}
      role={{ key: "strategic", label: "Strategic" }}
      decorative
      fetchPriority="auto"
      onSettled={image => settled.push(image)}
    />,
  );
  view.rerender(
    <ProfileArtwork
      name="Atlas E2E"
      avatarUrl="/avatars/personas/strategic.png"
      fullBodyImageUrl={fullBodyImageUrl}
      role={{ key: "strategic", label: "Strategic" }}
      decorative
      fetchPriority="high"
      onSettled={image => settled.push(image)}
    />,
  );

  expect(srcAssignments).toBe(0);
  expect(view.container.querySelector("img")).toBe(img);
});

test("ProfileArtwork falls back to portrait when full-body artwork errors", () => {
  const fullBodyImageUrl = "/api/public/agents/carousel-atlas/art?kind=full-body&v=0123456789abcdef";
  const settled: HTMLImageElement[] = [];
  const view = render(
    <ProfileArtwork
      name="Atlas E2E"
      avatarUrl="/avatars/personas/strategic.png"
      fullBodyImageUrl={fullBodyImageUrl}
      role={{ key: "strategic", label: "Strategic" }}
      onSettled={image => settled.push(image)}
    />,
  );

  const bodyImg = view.container.querySelector("img") as HTMLImageElement;
  expect(bodyImg.getAttribute("src")).toBe(fullBodyImageUrl);
  fireEvent.error(bodyImg);
  const portraitImg = view.container.querySelector("img[data-profile-portrait]") as HTMLImageElement;
  expect(portraitImg).toBeTruthy();
  expect(portraitImg.getAttribute("src")).toBe("/avatars/personas/strategic.png");

  fireEvent.load(portraitImg);
  expect(settled).toEqual([portraitImg]);
});
