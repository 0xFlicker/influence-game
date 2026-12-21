import { expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fileURLToPath } from "node:url";

test("AgentEditContent opens normal edits in Guided mode and strategy review edits in Advanced mode", async () => {
  if (process.env.AGENT_EDIT_MODE_TEST !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, AGENT_EDIT_MODE_TEST: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
    return;
  }

  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "http://localhost/dashboard/agents/agent-1/edit" });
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
  const saved = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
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

  const navigation = await import("next/navigation");
  mock.module("next/navigation", () => ({
    ...navigation,
    useRouter: () => ({ push: () => {}, replace: () => {} }),
  }));

  const { InfluenceAuthContext } = await import("../hooks/use-auth");
  const { AgentEditContent } = await import("../app/dashboard/agents/agent-edit-content");

  const oldFetch = globalThis.fetch;
  const agentPayload = {
    id: "agent-1",
    name: "Shemo Zara",
    personality: "Warm, sly, and unhurried.",
    backstory: "Spent decades performing close-up magic.",
    strategyStyle: "Guides the room quietly.",
    werewolfStrategyStyle: "Tests claims calmly.",
    personaKey: "deceiver",
    gender: "female",
    performanceInstructions: "Relaxed posture.",
    visualDesign: "Warm cloak and pointed wizard hat.",
    avatarUrl: "/avatars/personas/deceiver.png",
    fullBodyReferenceUrl: "/avatars/personas/full-body-v1/deceiver.webp",
    latestContentRevisionId: "rev-1",
    profileRevisionId: "prof-rev-1",
    gamesPlayed: 2,
    gamesWon: 1,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
  const reviewPayload = {
    id: "review-1",
    agentProfileId: "agent-1",
    resolution: null,
    applyDisposition: "available",
    result: {
      proposal: {
        field: "strategyStyle",
        before: "Guides the room quietly.",
        after: "Guides the room quietly and locks early alliances.",
      },
    },
  };

  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("review-1")) return Response.json(reviewPayload);
      if (url.includes("/api/agent-profiles/drafts/")) return Response.json(null);
      if (url.includes("/api/agent-profiles/generations")) return Response.json([]);
      if (url.includes("/api/agent-profiles/agent-1")) return Response.json(agentPayload);
      if (url.includes("/api/provider-models")) return Response.json({ status: "complete", models: [] });
      return Response.json({});
    },
    { preconnect: oldFetch.preconnect },
  ) as typeof fetch;

  dom.localStorage.setItem("influence_session", "test-token");
  const auth = {
    ready: true,
    authenticated: true,
    account: { id: "owner-1", publicId: "11111111-1111-4111-8111-111111111111" },
  } as import("../hooks/use-auth").InfluenceAuthState;

  const renderWithProviders = (ui: React.ReactElement) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={queryClient}>
        <InfluenceAuthContext.Provider value={auth}>{ui}</InfluenceAuthContext.Provider>
      </QueryClientProvider>,
    );
  };

  try {
    const normalView = renderWithProviders(<AgentEditContent agentId="agent-1" />);
    await waitFor(() => {
      const workspace = normalView.container.querySelector("[data-agent-workspace]");
      expect(workspace?.getAttribute("data-mode")).toBe("guided");
    });
    expect(normalView.getByRole("button", { name: "Guided" }).getAttribute("aria-pressed")).toBe("true");
    expect(normalView.getByRole("button", { name: "Advanced" }).getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(normalView.getByRole("button", { name: "Advanced" }));
    await waitFor(() => {
      const workspace = normalView.container.querySelector("[data-agent-workspace]");
      expect(workspace?.getAttribute("data-mode")).toBe("advanced");
    });

    await act(async () => cleanup());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const reviewView = renderWithProviders(
      <AgentEditContent agentId="agent-1" sourceReviewId="review-1" />,
    );
    await waitFor(() => {
      const workspace = reviewView.container.querySelector("[data-agent-workspace]");
      expect(workspace?.getAttribute("data-mode")).toBe("advanced");
    });
    expect(reviewView.getByRole("button", { name: "Advanced" }).getAttribute("aria-pressed")).toBe("true");
    expect(reviewView.getByRole("button", { name: "Guided" }).getAttribute("aria-pressed")).toBe("false");
  } finally {
    await act(async () => cleanup());
    await new Promise((resolve) => setTimeout(resolve, 0));
    globalThis.fetch = oldFetch;
    dom.close();
    for (const key of globals) {
      const descriptor = saved.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
