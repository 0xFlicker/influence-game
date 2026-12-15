import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { Window } from "happy-dom";
import type { SceneSvgBlock } from "@influence/engine/competitions/scene";
import type { PuzzlerCastMember, PuzzlerSource } from "../../../lib/puzzler-api";
import {
  PuzzlerSvgBoard,
  puzzlerSeatColor,
  puzzlerSeatName,
  puzzlerSeatSymbol,
  sanitizeSvgColor,
  sanitizeSvgTransform,
} from "./puzzler-svg-board";
import { SceneStage } from "./scene-stage";
import { prepareSceneTimeline } from "./scene-timing";

const seats: PuzzlerCastMember[] = [
  { id: "p1", name: "Aster", avatarUrl: null, fullBodyReferenceUrl: null },
  { id: "p2", name: "Briar", avatarUrl: null, fullBodyReferenceUrl: null },
  { id: "p3", name: "Cinder", avatarUrl: null, fullBodyReferenceUrl: null },
];

const globals = [
  "window",
  "document",
  "navigator",
  "Element",
  "HTMLElement",
  "SVGElement",
  "Node",
  "Event",
] as const;
let saved = new Map<(typeof globals)[number], PropertyDescriptor | undefined>();
let dom: Window | null = null;

beforeEach(() => {
  saved = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  dom = new Window({ url: "http://localhost:3000" });
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: dom[key] });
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

describe("PuzzlerSvgBoard", () => {
  test("renders all safe SVG primitives inside viewBox and resolves seat bindings", () => {
    const block: SceneSvgBlock = {
      kind: "svg",
      viewBox: { width: 400, height: 240 },
      title: "Hex Arena",
      elements: [
        { kind: "rect", x: 10, y: 10, width: 380, height: 220, rx: 8, fill: "#181924", stroke: "#efdaa7", strokeWidth: 2 },
        { kind: "circle", cx: 80, cy: 120, r: 20, seatColorOf: "p1", stroke: "#101018", strokeWidth: 2 },
        { kind: "ellipse", cx: 200, cy: 120, rx: 30, ry: 16, fill: "rgba(145, 191, 245, 0.4)" },
        { kind: "line", x1: 100, y1: 120, x2: 170, y2: 120, seatColorOf: "p2", strokeWidth: 3, strokeDasharray: "4 2" },
        { kind: "polyline", points: [{ x: 20, y: 20 }, { x: 40, y: 40 }, { x: 60, y: 20 }], seatColorOf: "p3", strokeWidth: 2 },
        { kind: "polygon", points: [{ x: 280, y: 80 }, { x: 320, y: 120 }, { x: 280, y: 160 }], fill: "#8ed6ad" },
        { kind: "path", d: "M 20 200 L 380 200", stroke: "#ffffff", strokeWidth: 1 },
        {
          kind: "g",
          transform: "translate(10, 5)",
          children: [
            { kind: "text", x: 80, y: 120, seatSymbolOf: "p1", seatNameOf: "p1", fontSize: 14, fontWeight: "bold", textAnchor: "middle" },
            { kind: "text", x: 200, y: 180, text: "Round 2", fontSize: 12 },
          ],
        },
      ],
    };

    const view = render(
      <PuzzlerSvgBoard
        block={block}
        seats={seats}
        playerLabels={[{ playerId: "p1", label: "Captain" }]}
      />,
    );

    const svg = view.getByRole("img", { name: "Hex Arena" });
    expect(svg.getAttribute("viewBox")).toBe("0 0 400 240");
    expect(svg.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");
    expect(svg.querySelector("rect")?.getAttribute("fill")).toBe("#181924");
    expect(svg.querySelector("circle")?.getAttribute("fill")).toBe(puzzlerSeatColor(seats, "p1"));
    expect(svg.querySelector("ellipse")?.getAttribute("rx")).toBe("30");
    expect(svg.querySelector("line")?.getAttribute("stroke")).toBe(puzzlerSeatColor(seats, "p2"));
    expect(svg.querySelector("polyline")?.getAttribute("stroke")).toBe(puzzlerSeatColor(seats, "p3"));
    expect(svg.querySelector("polygon")?.getAttribute("points")).toBe("280,80 320,120 280,160");
    expect(svg.querySelector("path")?.getAttribute("d")).toBe("M 20 200 L 380 200");
    expect(svg.querySelector("g")?.getAttribute("transform")).toBe("translate(10, 5)");

    const texts = Array.from(svg.querySelectorAll("text")).map((node) => node.textContent);
    expect(texts).toContain(`${puzzlerSeatSymbol(seats, "p1")} ${puzzlerSeatName(seats, "p1", [{ playerId: "p1", label: "Captain" }])}`);
    expect(texts).toContain("Round 2");
  });

  test("sanitizes unsafe colors, transforms, paths, and text in defense-in-depth", () => {
    expect(sanitizeSvgColor("url(https://evil.example/x)")).toBeUndefined();
    expect(sanitizeSvgColor("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeSvgColor("#abc123")).toBe("#abc123");
    expect(sanitizeSvgTransform("translate(10, 20) rotate(45)")).toBe("translate(10, 20) rotate(45)");
    expect(sanitizeSvgTransform("expression(alert(1))")).toBeUndefined();

    const unsafeBlock: SceneSvgBlock = {
      kind: "svg",
      viewBox: { width: 200, height: 100 },
      title: "Safe Board",
      elements: [
        { kind: "path", d: "javascript:alert(1)" },
        { kind: "text", x: 10, y: 20, text: "<script>alert(1)</script>" },
        { kind: "rect", x: 10, y: 10, width: 50, height: 50, fill: "url(#bad)", transform: "bad(1)" },
      ],
    };

    const view = render(<PuzzlerSvgBoard block={unsafeBlock} seats={seats} />);
    const svg = view.getByRole("img", { name: "Safe Board" });
    expect(svg.querySelector("path")).toBeNull();
    expect(svg.querySelector("text")).toBeNull();
    const rect = svg.querySelector("rect");
    expect(rect).not.toBeNull();
    expect(rect?.getAttribute("fill")).toBeNull();
    expect(rect?.getAttribute("transform")).toBeNull();
  });

  test("SceneStage renders declarative svg blocks for Codex preview compatibility", () => {
    const source: PuzzlerSource = {
      gameId: "preview-svg",
      versionDigest: `sha256:${"1".repeat(64)}`,
      rendererDigest: `sha256:${"0".repeat(64)}`,
      sourceDigest: `sha256:${"2".repeat(64)}`,
      audience: { kind: "combined" },
      status: "completed",
      seats,
      moments: [
        {
          id: "svg-1",
          ordinal: 1,
          scene: {
            kind: "play",
            title: "Track Game",
            action: "Advance",
            actorId: "p1",
            main: {
              kind: "svg",
              viewBox: { width: 300, height: 150 },
              title: "Bridge Track",
              elements: [
                { kind: "circle", cx: 150, cy: 75, r: 24, seatColorOf: "p1" },
              ],
            },
          },
        },
      ],
    };

    const timeline = prepareSceneTimeline(source, 640, 360);
    const view = render(<SceneStage timeline={timeline} elapsedMs={0} />);
    const svg = view.getByRole("img", { name: "Bridge Track" });
    expect(svg.getAttribute("data-scene-svg")).toBe("true");
    expect(svg.querySelector("circle")?.getAttribute("fill")).toBe(puzzlerSeatColor(seats, "p1"));
  });
});
