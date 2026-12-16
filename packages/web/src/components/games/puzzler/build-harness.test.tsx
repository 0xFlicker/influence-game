import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { HouseSelect } from "@/components/house-select";
import type { PuzzlerBuild, PuzzlerBuilderModel } from "@/lib/puzzler-api";
import { buildDraft, BuildForm, buildRequest } from "./build-form";
import { buildDisplayName, BuildSessionSummaryCard } from "./build-session-console";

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
  // Header is visible in the menu, but is NOT rendered as a selectable/unselectable option!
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
  // Zero unstyled native <select> elements in the build form!
  expect(mounted.container.querySelectorAll("select")).toHaveLength(0);
  expect(mounted.getByRole("combobox", { name: "Engine implementation reasoning effort" })).toBeDefined();
  expect(mounted.getByRole("combobox", { name: "Workspace timeout" })).toBeDefined();
});

test("BuildSessionSummaryCard displays inferred sessionTitle (never raw prompt prefix) and opens fullscreen console", () => {
  const onOpen = mock();
  const onControl = mock();
  const build: PuzzlerBuild = {
    id: "2ad4afbc5a0c3ca7ec58",
    createdAt: new Date(Date.now() - 120_000).toISOString(),
    stage: "authoring",
    authoringPhase: "engine",
    sessionTitle: "Holdout Bluff Protocol",
    brief: "HOLD",
    seatCount: 4,
    outcome: { kind: "ranking" },
    backgroundId: "influence/rooms-v1/lobby",
    maxBuildAttempts: 2,
    maxBuildCostUsd: 5,
    maxWorkspaceMinutes: 45,
    attempt: 1,
    estimatedCostUsd: 0.89,
    unpricedAttempts: 0,
    live: {
      sessionTitle: "Holdout Bluff Protocol",
      workspaceId: "sess_1",
      workspaceStatus: "active",
      workspaceDeadlineAt: new Date(Date.now() + 25 * 60_000).toISOString(),
      activeModel: "openai:gpt-6.1-terra",
      activeReasoning: "high",
      liveStep: "Running: ./house test",
      liveLastCommand: "./house test",
      liveItemCount: 12,
      liveSpendUsd: 0.89,
      liveTokens: { prompt: 12000, cached: 4000, completion: 1800, reasoning: 600 },
      hasActivityLog: true,
      hasTrace: false,
      hasWipSnapshot: false,
      updatedAt: new Date().toISOString(),
    },
  };
  expect(buildDisplayName(build)).toBe("Holdout Bluff Protocol");
  const mounted = render(
    <BuildSessionSummaryCard
      build={build}
      entries={[
        { id: "c1", at: new Date().toISOString(), stage: "authoring", kind: "command", status: "in_progress", title: "./house test", command: "./house test" },
      ]}
      streamConnected={true}
      busy={false}
      onControl={onControl}
      onOpenConsole={onOpen}
    />,
  );
  expect(mounted.getByText("Live SSE", { exact: false })).toBeDefined();
  fireEvent.click(mounted.getByRole("button", { name: "+15m" }));
  expect(onControl).toHaveBeenCalledWith({ action: "extend_time", addMinutes: 15 });
  fireEvent.click(mounted.getByRole("button", { name: /Open full console/i }));
  expect(onOpen).toHaveBeenCalledWith("stream");
});
