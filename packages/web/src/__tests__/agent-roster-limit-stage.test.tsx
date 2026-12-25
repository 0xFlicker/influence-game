import { expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fileURLToPath } from "node:url";
import type { SavedAgent } from "@/lib/api";
import type { AgentRosterQuota } from "@/lib/billing-api";

function makeAgent(index: number, overrides: Partial<SavedAgent> = {}): SavedAgent {
  return {
    id: `agent-${index}`,
    name: `Competitor ${index}`,
    backstory: "A careful strategist.",
    personality: "Composed",
    strategyStyle: "Strategic",
    personaKey: "strategist",
    avatarUrl: `/avatars/agent-${index}.png`,
    fullBodyReferenceUrl: `/avatars/agent-${index}-full.png`,
    transparentBodyUrl: `/avatars/agent-${index}-cutout.png`,
    transparentAvatarUrl: null,
    voiceId: null,
    modelPreference: "default",
    profileHref: `/agents/agent-${index}`,
    ...overrides,
  } as SavedAgent;
}

test("AgentRosterLimitStage renders unboxed Option A stage with responsive pagination, touch swipe, and (x) archive confirmation", async () => {
  if (process.env.AGENT_ROSTER_LIMIT_STAGE_TEST !== "1") {
    const child = Bun.spawn(
      [process.execPath, "test", fileURLToPath(import.meta.url)],
      {
        env: { ...process.env, AGENT_ROSTER_LIMIT_STAGE_TEST: "1" },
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

  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "http://localhost/agents/create" });
  const globals = [
    "window",
    "document",
    "navigator",
    "localStorage",
    "sessionStorage",
    "Element",
    "HTMLElement",
    "SVGElement",
    "HTMLButtonElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLDialogElement",
    "Node",
    "Event",
    "CustomEvent",
    "KeyboardEvent",
    "MouseEvent",
    "MutationObserver",
    "ResizeObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ] as const;
  const saved = new Map(
    globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  for (const key of globals) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value:
        key === "ResizeObserver"
          ? class {
              observe() {}
              unobserve() {}
              disconnect() {}
            }
          : dom[key as keyof typeof dom],
    });
  }

  // Ensure HTMLDialogElement showModal/close work under happy-dom
  const dialogProto = dom.HTMLDialogElement.prototype as unknown as {
    showModal?: () => void;
    close?: () => void;
  };
  if (typeof dialogProto.showModal !== "function") {
    dialogProto.showModal = function (this: HTMLElement) {
      this.setAttribute("open", "");
    };
  }
  if (typeof dialogProto.close !== "function") {
    dialogProto.close = function (this: HTMLElement) {
      this.removeAttribute("open");
    };
  }

  let agentsFixture: SavedAgent[] = [];
  let shouldFailList = false;
  const deletedIds: string[] = [];

  const actualApi = await import("@/lib/api");
  mock.module("@/lib/api", () => ({
    ...actualApi,
    listAgents: async () => {
      if (shouldFailList) {
        throw new Error("Network unavailable");
      }
      return agentsFixture;
    },
    deleteAgent: async (id: string) => {
      deletedIds.push(id);
      agentsFixture = agentsFixture.filter((agent) => agent.id !== id);
      return { ok: true };
    },
  }));

  const { AgentRosterLimitStage, resolveRosterStagePageSize } = await import(
    "@/app/dashboard/agents/agent-roster-limit-stage"
  );

  try {
    // 1. Responsive page-size helper
    expect(resolveRosterStagePageSize(390)).toBe(1);
    expect(resolveRosterStagePageSize(639)).toBe(1);
    expect(resolveRosterStagePageSize(640)).toBe(2);
    expect(resolveRosterStagePageSize(959)).toBe(2);
    expect(resolveRosterStagePageSize(960)).toBe(3);
    expect(resolveRosterStagePageSize(1440)).toBe(3);

    // 2. Desktop (1280px) with 5 agents & grandfathered free quota (5 of 2 free slots)
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1280,
    });
    agentsFixture = [1, 2, 3, 4, 5].map((n) => makeAgent(n));

    const freeQuota: AgentRosterQuota = {
      activeCount: 5,
      limit: 2,
      remaining: 0,
      canCreate: false,
      unlimited: false,
      planId: "free",
      grandfatheredOverLimit: true,
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidatedKeys: string[] = [];
    const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
    queryClient.invalidateQueries = ((filters?: { queryKey?: readonly unknown[] }) => {
      if (filters?.queryKey) {
        invalidatedKeys.push(String(filters.queryKey[0]));
      }
      return origInvalidate(filters);
    }) as typeof queryClient.invalidateQueries;

    const desktopView = render(
      <QueryClientProvider client={queryClient}>
        <AgentRosterLimitStage quota={freeQuota} accountId="user-1" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(desktopView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    });
    expect(desktopView.getByText(/Agent Roster · 5 of 2 free slots/i)).toBeTruthy();
    expect(desktopView.getByText("Your roster is full")).toBeTruthy();
    expect(desktopView.getByText("Upgrade to Game Master Pass")).toBeTruthy();
    expect(desktopView.getByText("Showing 1–3 of 5")).toBeTruthy();
    expect(desktopView.queryByTestId("roster-limit-agent-agent-4")).toBeNull();

    // Next page via desktop pagination button
    const nextButtons = desktopView.getAllByLabelText("Next cast page");
    fireEvent.click(nextButtons[0]!);
    expect(desktopView.getByTestId("roster-limit-agent-agent-4")).toBeTruthy();
    expect(desktopView.getByTestId("roster-limit-agent-agent-5")).toBeTruthy();
    expect(desktopView.queryByTestId("roster-limit-agent-agent-1")).toBeNull();

    // Keyboard ArrowLeft navigates back to page 1
    const viewport = desktopView.getByTestId("roster-limit-cast-viewport");
    fireEvent.keyDown(viewport, { key: "ArrowLeft" });
    expect(desktopView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();

    // Keyboard ArrowRight navigates to page 2
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(desktopView.getByTestId("roster-limit-agent-agent-4")).toBeTruthy();

    // Click top-right (×) Archive button on Competitor 4 -> opens honest grandfathered confirmation
    fireEvent.click(desktopView.getByLabelText("Archive Competitor 4"));
    expect(desktopView.getByText("Archive Competitor 4?")).toBeTruthy();
    expect(desktopView.getByText(/need to archive 3 more agents/i)).toBeTruthy();

    // Confirm archive -> deletes agent, shows notice, invalidates quota & cast queries
    fireEvent.click(desktopView.getByText("Archive agent"));
    await waitFor(() => {
      expect(deletedIds).toEqual(["agent-4"]);
    });
    await waitFor(() => {
      expect(
        desktopView.getByText(
          /Archived Competitor 4\. Archive 3 more agents or upgrade to Game Master Pass/i,
        ),
      ).toBeTruthy();
    });
    expect(invalidatedKeys).toContain("agent-roster-quota");
    expect(invalidatedKeys).toContain("agent-roster-limit-cast");
    expect(invalidatedKeys).toContain("agent-collection");

    cleanup();

    // 3. Mobile (390px) with 4 agents -> 1 per page + horizontal touch swipe (ignores vertical scroll)
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 390,
    });
    agentsFixture = [1, 2, 3, 4].map((n) => makeAgent(n));

    const mobileClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const mobileView = render(
      <QueryClientProvider client={mobileClient}>
        <AgentRosterLimitStage quota={freeQuota} accountId="user-2" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(mobileView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    });
    expect(mobileView.queryByTestId("roster-limit-agent-agent-2")).toBeNull();
    expect(mobileView.getByText("Showing 1–1 of 4")).toBeTruthy();

    const mobileViewport = mobileView.getByTestId("roster-limit-cast-viewport");

    // Vertical scroll gesture should NOT change page
    fireEvent.touchStart(mobileViewport, {
      touches: [{ clientX: 200, clientY: 300 }],
    });
    fireEvent.touchEnd(mobileViewport, {
      changedTouches: [{ clientX: 150, clientY: 160 }],
    });
    expect(mobileView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();

    // Horizontal swipe left advances to agent 2
    fireEvent.touchStart(mobileViewport, {
      touches: [{ clientX: 260, clientY: 220 }],
    });
    fireEvent.touchEnd(mobileViewport, {
      changedTouches: [{ clientX: 160, clientY: 228 }],
    });
    expect(mobileView.getByTestId("roster-limit-agent-agent-2")).toBeTruthy();
    expect(mobileView.queryByTestId("roster-limit-agent-agent-1")).toBeNull();

    // Horizontal swipe right returns to agent 1
    fireEvent.touchStart(mobileViewport, {
      touches: [{ clientX: 140, clientY: 220 }],
    });
    fireEvent.touchEnd(mobileViewport, {
      changedTouches: [{ clientX: 245, clientY: 215 }],
    });
    expect(mobileView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();

    cleanup();

    // 4. Paid Game Master Pass (10 of 10 slots) hides Upgrade CTA & clamps page when last page empties
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1280,
    });
    agentsFixture = Array.from({ length: 10 }, (_, idx) => makeAgent(idx + 1));
    const gmQuota: AgentRosterQuota = {
      activeCount: 10,
      limit: 10,
      remaining: 0,
      canCreate: false,
      unlimited: false,
      planId: "game_master",
      grandfatheredOverLimit: false,
    };
    const gmClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const gmView = render(
      <QueryClientProvider client={gmClient}>
        <AgentRosterLimitStage quota={gmQuota} accountId="user-3" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(gmView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    });
    expect(gmView.getByText(/Agent Roster · 10 of 10 slots/i)).toBeTruthy();
    expect(gmView.queryByText("Upgrade to Game Master Pass")).toBeNull();

    // Jump to page 4 (only Competitor 10)
    const page4Dot = gmView.getAllByLabelText("Go to page 4 of 4")[0]!;
    fireEvent.click(page4Dot);
    expect(gmView.getByTestId("roster-limit-agent-agent-10")).toBeTruthy();

    // Archive Competitor 10 -> clamps cleanly back to page 3 (Competitors 7, 8, 9)
    fireEvent.click(gmView.getByLabelText("Archive Competitor 10"));
    expect(
      gmView.getByText("Game history is retained. Archiving frees a roster slot immediately."),
    ).toBeTruthy();
    fireEvent.click(gmView.getByText("Archive agent"));
    await waitFor(() => {
      expect(gmView.getByTestId("roster-limit-agent-agent-9")).toBeTruthy();
    });

    cleanup();

    // 5. Error & retry state
    shouldFailList = true;
    const errorClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const errorView = render(
      <QueryClientProvider client={errorClient}>
        <AgentRosterLimitStage quota={freeQuota} accountId="user-4" />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(
        errorView.getByText("We couldn’t load your active agents right now."),
      ).toBeTruthy();
    });

    shouldFailList = false;
    agentsFixture = [makeAgent(1)];
    await act(async () => {
      fireEvent.click(errorView.getByText("Retry loading cast"));
    });
    await waitFor(() => {
      expect(errorView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    });
  } finally {
    await act(async () => {
      cleanup();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const key of globals) {
      const descriptor = saved.get(key);
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
  }
});
