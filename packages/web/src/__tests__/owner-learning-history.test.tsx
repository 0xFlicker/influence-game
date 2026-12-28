import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { OwnerLearningHistory } from "../app/dashboard/agents/[id]/review/owner-learning-history";
import { clearAuthToken, setAuthToken } from "../lib/api";
import { resetHouseWakeForTests } from "../lib/house-wake";

const domKeys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "CustomEvent",
  "localStorage",
  "sessionStorage",
] as const;
const savedDescriptors = new Map(
  domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
const originalFetch = globalThis.fetch;

let dom: Window;

beforeEach(() => {
  resetHouseWakeForTests();
  dom = new Window({ url: "http://localhost:3000/dashboard/agents/agent-1" });
  Object.defineProperty(globalThis, "window", { value: dom, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: dom.document, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true, writable: true });
  Object.defineProperty(globalThis, "HTMLElement", { value: dom.HTMLElement, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Element", { value: dom.Element, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Node", { value: dom.Node, configurable: true, writable: true });
  Object.defineProperty(globalThis, "Event", { value: dom.Event, configurable: true, writable: true });
  Object.defineProperty(globalThis, "CustomEvent", { value: dom.CustomEvent, configurable: true, writable: true });
  Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true, writable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: dom.sessionStorage, configurable: true, writable: true });
  setAuthToken("test-token");
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  clearAuthToken();
  resetHouseWakeForTests();
  globalThis.fetch = originalFetch;
  for (const key of domKeys) {
    const saved = savedDescriptors.get(key);
    if (saved) Object.defineProperty(globalThis, key, saved);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.close();
});

describe("OwnerLearningHistory", () => {
  test("replaces history on account change and ignores a late result for the first owner", async () => {
    function token(sub: string, revision: number) {
      const claims = { sub, revision, exp: Math.floor(Date.now() / 1000) + 3600 };
      return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
    }
    const first = Promise.withResolvers<Response>();
    let calls = 0;
    globalThis.fetch = Object.assign(async () => {
      calls++;
      if (calls === 1) return first.promise;
      return Response.json({ reviews: [] });
    }, { preconnect: originalFetch.preconnect });
    setAuthToken(token("alice", 1));
    const view = render(<OwnerLearningHistory agentId="agent-1" />);
    await waitFor(() => expect(calls).toBe(1));
    await act(async () => { setAuthToken(token("bob", 1)); });
    await waitFor(() => view.getByTestId("owner-learning-history-empty"));
    await act(async () => {
      setAuthToken(token("bob", 2));
      first.resolve(Response.json({ error: "First owner's error" }, { status: 500 }));
      await first.promise;
    });
    expect(calls).toBe(2);
    expect(view.getByTestId("owner-learning-history-empty")).toBeTruthy();
    expect(view.queryByTestId("owner-learning-history-error")).toBeNull();
  });

  test("shows a recoverable error state instead of empty history on failure and reloads on retry", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: "Upstream unavailable" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        reviews: [{
          id: "rev-1",
          gameKind: "influence",
          reviewScope: "strategy_only",
          modelTier: "balanced",
          selectedModel: "openai:gpt-6.1-terra",
          analysisStatus: "ready",
          resolution: "applied",
          stage: "complete",
          selectedGameCount: 3,
          createdAt: "2026-08-04T01:00:00.000Z",
          completedAt: "2026-08-04T01:01:00.000Z",
          resolvedAt: "2026-08-04T01:02:00.000Z",
          diagnosisPreview: "Over-committed early in round 2 before checking the counter-bloc.",
          appliedFields: ["strategyStyle"],
        }],
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = render(<OwnerLearningHistory agentId="agent-1" agentName="Milo Ledger" />);

    const errorAlert = await waitFor(() => view.getByTestId("owner-learning-history-error"));
    expect(errorAlert.getAttribute("data-waking")).toBe("false");
    expect(errorAlert.textContent).toContain("Could not load coaching reviews.");
    expect(view.queryByTestId("owner-learning-history-empty")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Try again" }));

    const list = await waitFor(() => view.getByTestId("owner-learning-history-list"));
    expect(list.textContent).toContain("Over-committed early in round 2");
    expect(calls).toBe(2);
  });

  test("distinguishes 503 database_waking errors from genuine empty history", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      code: "database_waking",
      retryable: true,
      error: "Database is waking up",
    }), {
      status: 503,
      headers: { "content-type": "application/json", "retry-after": "0" },
    })) as unknown as typeof fetch;

    const view = render(<OwnerLearningHistory agentId="agent-1" agentName="Milo Ledger" />);

    const errorAlert = await waitFor(() => view.getByTestId("owner-learning-history-error"));
    expect(errorAlert.getAttribute("data-waking")).toBe("true");
    expect(errorAlert.textContent).toContain("The House is still waking up.");
    expect(view.queryByTestId("owner-learning-history-empty")).toBeNull();
  });

  test("renders the empty state only when the history request succeeds with zero reviews", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ reviews: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;

    const view = render(<OwnerLearningHistory agentId="agent-1" agentName="Milo Ledger" />);

    const emptyState = await waitFor(() => view.getByTestId("owner-learning-history-empty"));
    expect(emptyState.textContent).toContain("No coaching reviews yet.");
  });
});
