import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { ResumeGameButton } from "../app/admin/resume-game-button";
import { setApiBase } from "../lib/api";

const originalFetch = globalThis.fetch;
const names = ["window", "document", "navigator", "localStorage", "HTMLElement", "Node", "Event", "CustomEvent"] as const;
const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
let dom: Window;

beforeEach(() => {
  dom = new Window({ url: "http://localhost" });
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, value: dom[name] });
  setApiBase("");
});

afterEach(async () => {
  await act(async () => cleanup());
  dom.close();
  globalThis.fetch = originalFetch;
  for (const name of names) {
    const value = saved.get(name);
    if (value) Object.defineProperty(globalThis, name, value);
    else Reflect.deleteProperty(globalThis, name);
  }
});

test("resume stays mounted after 503 launch failure and resubmits the exact same game", async () => {
  const paths: string[] = [];
  const resumedIds: string[] = [];
  globalThis.fetch = (async (url) => {
    paths.push(String(url));
    return paths.length === 1
      ? Response.json({ error: "Game resumed; launch is pending." }, { status: 503 })
      : Response.json({ gameId: "suspended-game", status: "in_progress", alreadyResumed: true, launchPending: false });
  }) as typeof fetch;

  const view = render(<ResumeGameButton gameId="suspended-game" onResumed={(id) => { resumedIds.push(id); }} />);
  const button = view.getByRole("button", { name: "Resume game" }) as HTMLButtonElement;
  button.focus();
  fireEvent.click(button);

  await waitFor(() => expect(view.getByRole("alert").textContent).toContain("Request failed (HTTP 503)."));
  expect(resumedIds).toEqual([]);
  expect(view.getByRole("button")).toBe(button);

  fireEvent.click(button);
  await waitFor(() => expect(resumedIds).toEqual(["suspended-game"]));
  expect(paths).toEqual(["/api/admin/games/suspended-game/resume", "/api/admin/games/suspended-game/resume"]);
  expect(view.queryByRole("alert")).toBeNull();
});
