import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { fileURLToPath } from "node:url";
import {
  useAgentGenerations,
  type AgentGeneration,
} from "../app/dashboard/agents/agent-generations";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { setApiBase } from "../lib/api";

const originalFetch = globalThis.fetch;
const originalSetInterval = globalThis.setInterval;
const originalClearInterval = globalThis.clearInterval;
const globalKeys = [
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
const savedGlobals = new Map(
  globalKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);

let dom: Window;
let intervalCallbacks: Map<number, () => void>;
let nextIntervalId: number;
let hiddenValue: boolean;

function setDocumentHidden(hidden: boolean) {
  hiddenValue = hidden;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hiddenValue,
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hiddenValue ? "hidden" : "visible"),
  });
}

beforeEach(() => {
  dom = new Window({ url: "http://localhost/dashboard/agents" });
  for (const key of globalKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key],
    });
  }
  setApiBase("");
  dom.localStorage.setItem("influence_session", "test-session");
  hiddenValue = false;
  setDocumentHidden(false);
  intervalCallbacks = new Map();
  nextIntervalId = 1;
  const fakeSetInterval = ((fn: () => void, delay?: number) => {
    if (delay === 2000) {
      const id = nextIntervalId++;
      intervalCallbacks.set(id, fn);
      return id;
    }
    return originalSetInterval(fn, delay);
  }) as unknown as typeof window.setInterval;
  const fakeClearInterval = ((id?: number) => {
    if (typeof id === "number" && intervalCallbacks.has(id)) {
      intervalCallbacks.delete(id);
      return;
    }
    originalClearInterval(id);
  }) as unknown as typeof window.clearInterval;
  window.setInterval = fakeSetInterval;
  window.clearInterval = fakeClearInterval;
  globalThis.setInterval = fakeSetInterval;
  globalThis.clearInterval = fakeClearInterval;
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  globalThis.setInterval = originalSetInterval;
  globalThis.clearInterval = originalClearInterval;
  dom.close();
  globalThis.fetch = originalFetch;
  for (const key of globalKeys) {
    const descriptor = savedGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function makeGeneration(overrides: Partial<AgentGeneration> = {}): AgentGeneration {
  return {
    id: "gen-1",
    source: "reference",
    name: "Mina",
    agentId: "agent-1",
    draftScope: null,
    status: "running",
    stage: "generating",
    createdAt: "2026-12-16T00:00:00.000Z",
    blocksGeneration: true,
    ...overrides,
  };
}

describe("idle background polling guards", () => {
  test("useAgentGenerations checks once on page load and never polls when idle or settled", async () => {
    let calls = 0;
    let payload: AgentGeneration[] = [];

    globalThis.fetch = Object.assign(
      async () => {
        calls += 1;
        return Response.json(payload);
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    function Harness() {
      const hook = useAgentGenerations();
      return (
        <div>
          <div data-testid="count">{hook.rows.length}</div>
          <div data-testid="loading">{String(hook.loading)}</div>
          <button type="button" onClick={hook.refresh}>
            refresh
          </button>
        </div>
      );
    }

    const auth = {
      ready: true,
      authenticated: true,
      account: { id: "acct-1" },
    } as InfluenceAuthState;

    const view = render(
      <InfluenceAuthContext.Provider value={auth}>
        <Harness />
      </InfluenceAuthContext.Provider>,
    );

    await waitFor(() => expect(calls).toBe(1));
    await waitFor(() => expect(view.getByTestId("loading").textContent).toBe("false"));
    expect(intervalCallbacks.size).toBe(0);

    // Focus/visibility transitions on an idle page must not trigger extra fetches.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(calls).toBe(1);
    expect(intervalCallbacks.size).toBe(0);

    // Settled rows (ready / stopped) also do not poll.
    payload = [
      makeGeneration({ id: "gen-ready", status: "ready", blocksGeneration: false }),
      makeGeneration({ id: "gen-stopped", status: "stopped", blocksGeneration: false }),
    ];
    fireEvent.click(view.getByRole("button", { name: "refresh" }));
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(view.getByTestId("count").textContent).toBe("2"));
    expect(intervalCallbacks.size).toBe(0);
  });

  test("useAgentGenerations polls only while active and visible, skips hidden tabs, and stops once settled", async () => {
    let calls = 0;
    let payload: AgentGeneration[] = [makeGeneration({ status: "queued" })];

    globalThis.fetch = Object.assign(
      async () => {
        calls += 1;
        return Response.json(payload);
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    function Harness() {
      const hook = useAgentGenerations();
      return <div data-testid="status">{hook.rows[0]?.status ?? "none"}</div>;
    }

    const auth = {
      ready: true,
      authenticated: true,
      account: { id: "acct-1" },
    } as InfluenceAuthState;

    const view = render(
      <InfluenceAuthContext.Provider value={auth}>
        <Harness />
      </InfluenceAuthContext.Provider>,
    );

    // Page load sees a queued generation and arms a single 2s polling interval.
    await waitFor(() => expect(calls).toBe(1));
    await waitFor(() => expect(intervalCallbacks.size).toBe(1));

    // While hidden, scheduled interval ticks must not hit the API.
    setDocumentHidden(true);
    await act(async () => {
      for (const cb of [...intervalCallbacks.values()]) cb();
    });
    expect(calls).toBe(1);

    // Returning to foreground immediately catches up via visibilitychange.
    payload = [makeGeneration({ status: "running" })];
    setDocumentHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(view.getByTestId("status").textContent).toBe("running"));
    expect(intervalCallbacks.size).toBe(1);

    // Next visible tick observes completion -> polling stops immediately.
    payload = [makeGeneration({ status: "ready", blocksGeneration: false })];
    await act(async () => {
      for (const cb of [...intervalCallbacks.values()]) cb();
    });
    await waitFor(() => expect(calls).toBe(3));
    await waitFor(() => expect(view.getByTestId("status").textContent).toBe("ready"));
    await waitFor(() => expect(intervalCallbacks.size).toBe(0));
  });

  test("useAgentGenerations suspends polling after repeated errors or 401 until explicit refresh", async () => {
    let calls = 0;
    let statusCode = 200;
    let payload: AgentGeneration[] = [makeGeneration({ status: "running" })];

    globalThis.fetch = Object.assign(
      async () => {
        calls += 1;
        if (statusCode !== 200) {
          return Response.json({ error: "Unauthorized" }, { status: statusCode });
        }
        return Response.json(payload);
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    function Harness() {
      const hook = useAgentGenerations();
      return (
        <button type="button" onClick={hook.refresh}>
          refresh
        </button>
      );
    }

    const auth = {
      ready: true,
      authenticated: true,
      account: { id: "acct-1" },
    } as InfluenceAuthState;

    const view = render(
      <InfluenceAuthContext.Provider value={auth}>
        <Harness />
      </InfluenceAuthContext.Provider>,
    );

    await waitFor(() => expect(calls).toBe(1));
    await waitFor(() => expect(intervalCallbacks.size).toBe(1));

    // Auth failure immediately suspends polling instead of looping forever.
    statusCode = 401;
    await act(async () => {
      for (const cb of [...intervalCallbacks.values()]) cb();
    });
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(intervalCallbacks.size).toBe(0));

    // Explicit refresh clears the suspension once auth recovers.
    statusCode = 200;
    payload = [makeGeneration({ status: "running" })];
    fireEvent.click(view.getByRole("button", { name: "refresh" }));
    await waitFor(() => expect(calls).toBe(3));
    await waitFor(() => expect(intervalCallbacks.size).toBe(1));
  });

  test("useAdminRead supports data-driven refetchInterval and disables background polling", async () => {
    if (process.env.ADMIN_READ_POLLING_TEST !== "1") {
      const child = Bun.spawn(
        [process.execPath, "test", fileURLToPath(import.meta.url), "-t", "useAdminRead supports data-driven refetchInterval"],
        {
          env: { ...process.env, ADMIN_READ_POLLING_TEST: "1" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, errors: code ? stdout + stderr : "" }).toEqual({
        code: 0,
        errors: "",
      });
      return;
    }

    const { focusManager, QueryClient, QueryClientProvider } = await import(
      "@tanstack/react-query"
    );
    const { AdminSessionProvider, useAdminRead } = await import(
      "../app/admin/admin-session"
    );
    focusManager.setFocused(true);

    let calls = 0;
    let active = false;
    globalThis.fetch = Object.assign(
      async () => {
        calls += 1;
        return Response.json({ active });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function AdminHarness() {
      const read = useAdminRead<{ active: boolean }>(
        "/api/admin/werewolf",
        (data) => (data?.active ? 50 : false),
      );
      return <div data-testid="admin-state">{String(read.data?.active ?? "loading")}</div>;
    }

    try {
      const view = render(
        <QueryClientProvider client={client}>
          <AdminSessionProvider scope="test">
            <AdminHarness />
          </AdminSessionProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => expect(view.getByTestId("admin-state").textContent).toBe("false"));
      expect(calls).toBe(1);

      // Wait >3 intervals to confirm no idle polling occurs.
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(calls).toBe(1);

      // Once data reports active work while visible, polling resumes until settled again.
      active = true;
      await client.invalidateQueries();
      await waitFor(() => expect(view.getByTestId("admin-state").textContent).toBe("true"));
      await waitFor(() => expect(calls).toBeGreaterThanOrEqual(3));

      // When the tab goes hidden, background polling pauses even while work is active.
      setDocumentHidden(true);
      focusManager.setFocused(false);
      const callsWhileHidden = calls;
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(calls).toBe(callsWhileHidden);

      // Returning to foreground resumes polling, and settling stops it cleanly.
      active = false;
      setDocumentHidden(false);
      focusManager.setFocused(true);
      await waitFor(() => expect(view.getByTestId("admin-state").textContent).toBe("false"));
      const settledCalls = calls;
      await new Promise((resolve) => setTimeout(resolve, 180));
      expect(calls).toBe(settledCalls);
    } finally {
      focusManager.setFocused(undefined);
      client.clear();
    }
  });
});
