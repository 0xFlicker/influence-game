import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { HouseSelect } from "@/components/house-select";
import type { PuzzlerBuild, PuzzlerBuilderModel } from "@/lib/puzzler-api";
import { buildDraft, BuildForm, buildRequest } from "./build-form";
import { buildDisplayName } from "./build-session-shared";

const globals = ["window", "document", "navigator", "HTMLElement", "Element", "Node", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver"] as const;
const original = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let window: Window;

beforeEach(() => {
  window = new Window({ url: "http://localhost" });
  const values = {
    window, document: window.document, navigator: window.navigator,
    HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window), ResizeObserver: window.ResizeObserver,
  };
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: values[key] });
});

afterEach(async () => {
  await act(async () => cleanup());
  window.close();
  for (const key of globals) {
    const descriptor = original.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("HouseSelect renders menuHeader as a non-option header and selects options cleanly", async () => {
  const onChange = mock();
  const mounted = render(
    <HouseSelect
      ariaLabel="Build sessions"
      menuHeader="Recent sessions (2)"
      value="b1"
      options={[
        { value: "b1", label: "Shadow Auction", badge: "Ready for review", badgeTone: "emerald" },
        { value: "b2", label: "Holdout Protocol", badge: "Needs action", badgeTone: "amber" },
      ]}
      onChange={onChange}
    />,
  );
  const trigger = mounted.getByRole("combobox", { name: "Build sessions" });
  fireEvent.mouseDown(trigger);
  fireEvent.click(trigger);
  await waitFor(() => expect(mounted.getAllByRole("option")).toHaveLength(2));
  expect(mounted.getByText("Recent sessions (2)")).toBeDefined();
  const opts = mounted.getAllByRole("option");
  expect(opts.map(el => el.textContent)).toEqual([
    expect.stringContaining("Shadow Auction"),
    expect.stringContaining("Holdout Protocol"),
  ]);
  fireEvent.click(opts[1]!);
  expect(onChange).toHaveBeenCalledWith("b2");
});

test("BuildForm defaults to 45m workspace window and medium per-stage reasoning, and serializes both", () => {
  const eligible: PuzzlerBuilderModel[] = [
    { catalogId: "openai:gpt-6.1-terra", modelId: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", providerProfileId: "openai", supportsImageInput: true },
    { catalogId: "openai:gpt-6.3-astra", modelId: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", providerProfileId: "openai", supportsImageInput: true },
  ];
  const defaultModels = {
    planning: "openai:gpt-6.1-terra",
    engine: "openai:gpt-6.1-terra",
    rendering: "openai:gpt-6.3-astra",
    validator: "openai:gpt-6.1-terra",
  };
  let draft = buildDraft(undefined, undefined, defaultModels);
  expect(draft.maxWorkspaceMinutes).toBe(45);
  expect(draft.reasoning).toEqual({ planning: "medium", engine: "medium", rendering: "medium", validator: "medium" });

  draft = { ...draft, brief: "A hidden-bid negotiation game", maxWorkspaceMinutes: 90, reasoning: { ...draft.reasoning, engine: "high" } };
  const req = buildRequest(draft);
  expect(req.maxWorkspaceMinutes).toBe(90);
  expect(req.reasoning).toEqual({ planning: "medium", engine: "high", rendering: "medium", validator: "medium" });

  const mounted = render(
    <BuildForm
      draft={draft}
      examples={[]}
      model="openai:gpt-6.1-terra"
      eligibleModels={eligible}
      defaultModels={defaultModels}
      submitting={false}
      unknown={false}
      onChange={() => {}}
      onSubmit={() => {}}
      onDiscard={() => {}}
    />,
  );
  expect(mounted.container.querySelectorAll("select")).toHaveLength(0);
  expect(mounted.getByRole("combobox", { name: "Engine implementation reasoning effort" })).toBeDefined();
  expect(mounted.getByRole("combobox", { name: "Workspace timeout" })).toBeDefined();
});

test("buildDisplayName prefers sessionTitle and falls back cleanly for presentation_edit builds", () => {
  const base: PuzzlerBuild = {
    id: "2ad4afbc5a0c3ca7ec58",
    kind: "presentation_edit",
    createdAt: new Date().toISOString(),
    stage: "review_ready",
    authoringPhase: "rendering",
    brief: "Show both cups",
    seatCount: 2,
    outcome: { kind: "ranking" },
    backgroundId: "influence/rooms-v1/lobby",
    maxBuildAttempts: 3,
    maxWorkspaceMinutes: 45,
    attempt: 1,
    estimatedCostUsd: 0.42,
    unpricedAttempts: 0,
  };
  expect(buildDisplayName(base)).toBe("Presentation edit session");
  expect(buildDisplayName({ ...base, sessionTitle: "Poisoned Chalice · Presentation (2 moments)" })).toBe(
    "Poisoned Chalice · Presentation (2 moments)",
  );
});
