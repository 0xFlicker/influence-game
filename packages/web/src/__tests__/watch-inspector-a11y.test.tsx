import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Window as HappyDOMWindow } from "happy-dom";
import { WatchInspector } from "../components/watch/watch-inspector";

const originals = {
  window: globalThis.window,
  document: globalThis.document,
  navigator: globalThis.navigator,
  Element: globalThis.Element,
  HTMLElement: globalThis.HTMLElement,
};
let dom: HappyDOMWindow | null = null;

function setupDom() {
  dom = new HappyDOMWindow({ url: "http://localhost/games/test-slug" });
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.navigator });
  Object.defineProperty(globalThis, "Element", { configurable: true, value: dom.Element });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: dom.HTMLElement });
}

afterEach(async () => {
  await act(async () => { cleanup(); });
  for (const name of ["window", "document", "navigator", "Element", "HTMLElement"] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, value: originals[name] });
  }
  dom?.close();
  dom = null;
});

const sections = [
  { id: "overview", label: "Overview", content: <div>Overview content</div> },
  { id: "thinking", label: "Thinking", content: <div>Thinking content</div> },
  { id: "strategy", label: "Strategy", content: <div>Strategy content</div> },
];

test("WatchInspector links tabs to tabpanel and supports roving arrow/Home/End keyboard navigation", () => {
  setupDom();
  const mounted = render(<WatchInspector hero={<div>Hero</div>} sections={sections} />);

  const tablist = mounted.getByRole("tablist", { name: "Inspector sections" });
  expect(tablist).not.toBeNull();

  const overview = mounted.getByRole("tab", { name: "Overview" });
  const thinking = mounted.getByRole("tab", { name: "Thinking" });
  const strategy = mounted.getByRole("tab", { name: "Strategy" });

  expect(overview.getAttribute("aria-selected")).toBe("true");
  expect(overview.getAttribute("tabindex")).toBe("0");
  expect(thinking.getAttribute("aria-selected")).toBe("false");
  expect(thinking.getAttribute("tabindex")).toBe("-1");
  expect(strategy.getAttribute("aria-selected")).toBe("false");
  expect(strategy.getAttribute("tabindex")).toBe("-1");

  const initialPanel = mounted.getByRole("tabpanel");
  expect(initialPanel.getAttribute("id")).toBe(overview.getAttribute("aria-controls"));
  expect(initialPanel.getAttribute("aria-labelledby")).toBe(overview.getAttribute("id"));
  expect(initialPanel.textContent).toContain("Overview content");

  // ArrowRight moves selection and DOM focus to Thinking
  overview.focus();
  fireEvent.keyDown(overview, { key: "ArrowRight" });
  expect(document.activeElement).toBe(thinking);
  expect(thinking.getAttribute("aria-selected")).toBe("true");
  expect(thinking.getAttribute("tabindex")).toBe("0");
  expect(overview.getAttribute("tabindex")).toBe("-1");
  const thinkingPanel = mounted.getByRole("tabpanel");
  expect(thinkingPanel.getAttribute("id")).toBe(thinking.getAttribute("aria-controls"));
  expect(thinkingPanel.getAttribute("aria-labelledby")).toBe(thinking.getAttribute("id"));
  expect(thinkingPanel.textContent).toContain("Thinking content");

  // End jumps to Strategy and moves focus
  fireEvent.keyDown(thinking, { key: "End" });
  expect(document.activeElement).toBe(strategy);
  expect(strategy.getAttribute("aria-selected")).toBe("true");
  expect(strategy.getAttribute("tabindex")).toBe("0");
  expect(mounted.getByRole("tabpanel").textContent).toContain("Strategy content");

  // ArrowRight wraps from Strategy back to Overview
  fireEvent.keyDown(strategy, { key: "ArrowRight" });
  expect(document.activeElement).toBe(overview);
  expect(overview.getAttribute("aria-selected")).toBe("true");

  // ArrowLeft wraps from Overview to Strategy
  fireEvent.keyDown(overview, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(strategy);
  expect(strategy.getAttribute("aria-selected")).toBe("true");

  // Home jumps to Overview
  fireEvent.keyDown(strategy, { key: "Home" });
  expect(document.activeElement).toBe(overview);
  expect(overview.getAttribute("aria-selected")).toBe("true");
  expect(mounted.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(overview.getAttribute("id"));
});

test("WatchInspector falls back to first section when overview is absent and scopes IDs per instance", () => {
  setupDom();
  const customSections = [
    { id: "character", label: "Character", content: <div>Character card</div> },
    { id: "notes", label: "Notes", content: <div>Notes card</div> },
  ];
  const mounted = render(
    <div>
      <WatchInspector hero={null} sections={customSections} />
      <WatchInspector hero={null} sections={customSections} />
    </div>,
  );
  const characterTabs = mounted.getAllByRole("tab", { name: "Character" });
  expect(characterTabs).toHaveLength(2);
  expect(characterTabs[0]!.getAttribute("aria-selected")).toBe("true");
  expect(characterTabs[0]!.getAttribute("tabindex")).toBe("0");
  expect(characterTabs[0]!.getAttribute("id")).not.toBe(characterTabs[1]!.getAttribute("id"));
  expect(characterTabs[0]!.getAttribute("aria-controls")).not.toBe(characterTabs[1]!.getAttribute("aria-controls"));
});
