import { expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fileURLToPath } from "node:url";
import type { SavedAgent } from "@/lib/api";
import type { AgentRosterQuota } from "@/lib/billing-api";
import type { InfluenceAuthState } from "@/hooks/use-auth";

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

test("AgentRosterLimitStage & AgentCreateContent handle pagination, swipe, Escape-safe archive, quota recovery, and creation handoff", async () => {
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
  let listAgentsOverride: (() => Promise<SavedAgent[]>) | null = null;
  let shouldFailQuota = false;
  let quotaFetcherOverride:
    | ((signal?: AbortSignal) => Promise<AgentRosterQuota>)
    | null = null;
  let quotaPlan: "free" | "game_master" = "free";
  let quotaLimit = 2;
  let deleteHandler: ((id: string) => Promise<{ ok: boolean }>) | null = null;
  const deletedIds: string[] = [];

  mock.module("next/navigation", () => ({
    useRouter: () => ({
      push: () => {},
      replace: () => {},
      back: () => {},
      prefetch: () => {},
    }),
    usePathname: () => "/agents/create",
    useSearchParams: () => new URLSearchParams(),
  }));

  const actualApi = await import("@/lib/api");
  mock.module("@/lib/api", () => ({
    ...actualApi,
    listAgents: async () => {
      if (listAgentsOverride) {
        return listAgentsOverride();
      }
      if (shouldFailList) {
        throw new Error("Network unavailable");
      }
      return agentsFixture;
    },
    deleteAgent: async (id: string) => {
      if (deleteHandler) {
        return deleteHandler(id);
      }
      deletedIds.push(id);
      agentsFixture = agentsFixture.filter((agent) => agent.id !== id);
      return { ok: true };
    },
  }));

  const actualBillingApi = await import("@/lib/billing-api");
  mock.module("@/lib/billing-api", () => ({
    ...actualBillingApi,
    getAgentRosterQuota: async (signal?: AbortSignal): Promise<AgentRosterQuota> => {
      if (quotaFetcherOverride) {
        return quotaFetcherOverride(signal);
      }
      if (shouldFailQuota) {
        throw new Error("Quota service temporarily unavailable");
      }
      const activeCount = agentsFixture.length;
      return {
        activeCount,
        limit: quotaLimit,
        remaining: Math.max(0, quotaLimit - activeCount),
        canCreate: activeCount < quotaLimit,
        unlimited: false,
        planId: quotaPlan,
        grandfatheredOverLimit: activeCount > quotaLimit,
      };
    },
  }));

  mock.module("@/app/dashboard/agents/agent-form", () => ({
    AgentForm: ({ title }: { title: string }) => (
      <div data-testid="mock-agent-form">{title}</div>
    ),
  }));

  const { InfluenceAuthContext } = await import("@/hooks/use-auth");
  const { markHouseWaking, resetHouseWakeForTests } = await import("@/lib/house-wake");
  const { AgentRosterLimitStage, resolveRosterStagePageSize } = await import(
    "@/app/dashboard/agents/agent-roster-limit-stage"
  );
  const { AgentCreateContent } = await import(
    "@/app/dashboard/agents/agent-create-content"
  );

  const authState = {
    authenticated: true,
    ready: true,
    account: { id: "user-1", publicId: "pub-1", roles: ["user"] },
  } as unknown as InfluenceAuthState;

  try {
    // 1. Responsive page-size helper
    expect(resolveRosterStagePageSize(390)).toBe(1);
    expect(resolveRosterStagePageSize(639)).toBe(1);
    expect(resolveRosterStagePageSize(640)).toBe(2);
    expect(resolveRosterStagePageSize(959)).toBe(2);
    expect(resolveRosterStagePageSize(960)).toBe(3);
    expect(resolveRosterStagePageSize(1440)).toBe(3);

    // 2. Desktop (1280px) with 5 agents: pagination, keyboard isolation (F-003), long unbroken name (F-004), grandfathered copy (F-006)
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1280,
    });
    const longUnbrokenName = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // 32 chars max
    agentsFixture = [
      makeAgent(1),
      makeAgent(2),
      makeAgent(3),
      makeAgent(4, { name: longUnbrokenName }),
      makeAgent(5),
    ];

    const freeQuota5: AgentRosterQuota = {
      activeCount: 5,
      limit: 2,
      remaining: 0,
      canCreate: false,
      unlimited: false,
      planId: "free",
      grandfatheredOverLimit: true,
    };

    const unitClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });
    let user1StandaloneQuotaFetches = 0;
    let user1NestedChildQuotaFetches = 0;
    let otherUserStandaloneQuotaFetches = 0;
    await unitClient.fetchQuery({
      queryKey: ["agent-roster-quota", "user-1"],
      queryFn: async () => {
        user1StandaloneQuotaFetches += 1;
        return freeQuota5;
      },
    });
    await unitClient.fetchQuery({
      queryKey: ["agent-roster-quota", "user-1", "extra"],
      queryFn: async () => {
        user1NestedChildQuotaFetches += 1;
        return freeQuota5;
      },
    });
    await unitClient.fetchQuery({
      queryKey: ["agent-roster-quota", "other-user"],
      queryFn: async () => {
        otherUserStandaloneQuotaFetches += 1;
        return freeQuota5;
      },
    });
    const invalidatedTuples: unknown[][] = [];
    const origInvalidate = unitClient.invalidateQueries.bind(unitClient);
    unitClient.invalidateQueries = ((filters?: { queryKey?: readonly unknown[] }) => {
      if (filters?.queryKey) {
        invalidatedTuples.push([...filters.queryKey]);
      }
      return origInvalidate(filters);
    }) as typeof unitClient.invalidateQueries;

    const desktopView = render(
      <QueryClientProvider client={unitClient}>
        <AgentRosterLimitStage quota={freeQuota5} accountId="user-1" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(desktopView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    });
    expect(desktopView.getByText(/Agent Roster · 5 of 2 free slots/i)).toBeTruthy();
    // F-006: accurate grandfathered intro count (needs 4 archives from 5 on 2-slot plan)
    expect(desktopView.getByText(/or archive 4 agents below to open a slot/i)).toBeTruthy();
    expect(desktopView.getByText("Showing 1–3 of 5")).toBeTruthy();

    // F-003: viewport has explicit region role, and ArrowRight on nested archive button does NOT steal focus / turn page
    const viewport = desktopView.getByTestId("roster-limit-cast-viewport");
    expect(viewport.getAttribute("role")).toBe("region");
    const nestedArchiveBtn = desktopView.getByLabelText("Archive Competitor 1");
    // F-006: grandfathered multi-archive tooltip does not promise an immediate free slot
    expect(nestedArchiveBtn.getAttribute("title")).toBe("Archive Competitor 1");
    fireEvent.keyDown(nestedArchiveBtn, { key: "ArrowRight" });
    expect(desktopView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    expect(desktopView.queryByTestId("roster-limit-agent-agent-4")).toBeNull();

    // ArrowRight directly on the viewport container navigates to page 2
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(desktopView.getByTestId("roster-limit-agent-agent-4")).toBeTruthy();
    expect(desktopView.getByTestId("roster-limit-agent-agent-5")).toBeTruthy();

    // ArrowLeft directly on viewport returns to page 1, then Next button returns to page 2
    fireEvent.keyDown(viewport, { key: "ArrowLeft" });
    expect(desktopView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    fireEvent.click(desktopView.getAllByLabelText("Next cast page")[0]!);
    expect(desktopView.getByTestId("roster-limit-agent-agent-4")).toBeTruthy();

    // F-001 & F-004 & F-005: Delayed 409 DELETE + Escape pressed mid-flight MUST keep dialog open & show error
    let rejectDelete!: (err: Error) => void;
    deleteHandler = () =>
      new Promise((_, reject) => {
        rejectDelete = reject;
      });
    fireEvent.click(desktopView.getByLabelText(`Archive ${longUnbrokenName}`));
    const dialog = desktopView.getByRole("dialog", { hidden: true });
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(desktopView.getByText(`Archive ${longUnbrokenName}?`)).toBeTruthy();

    fireEvent.click(desktopView.getByText("Archive agent"));
    await waitFor(() => {
      expect(desktopView.getByText("Archiving…")).toBeTruthy();
    });

    // Simulate browser Escape key (cancelable + Chromium 3rd-Escape noncancelable cancel + forced close) while pending
    const cancelEvent = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancelEvent);
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(dialog.getAttribute("closedby")).toBe("none");

    const nonCancelableEscape = new Event("cancel", { cancelable: false });
    dialog.dispatchEvent(nonCancelableEscape);
    dialog.removeAttribute("open");
    dialog.dispatchEvent(new Event("close"));
    // Non-dismissible dialog must immediately re-open rather than staying stranded closed
    expect(dialog.hasAttribute("open")).toBe(true);

    // Server returns 409 conflict -> dialog remains open with error visible and allows retry
    await act(async () => {
      rejectDelete(new actualApi.ApiError(409, "Agent is currently in an active game."));
    });
    await waitFor(() => {
      expect(
        desktopView.getByText("Agent is currently in an active game."),
      ).toBeTruthy();
    });
    expect(dialog.hasAttribute("open")).toBe(true);

    // Retry DELETE and succeed -> exact account-scoped quota refetch + cast/collection invalidation (other-user untouched)
    deleteHandler = null;
    fireEvent.click(desktopView.getByText("Archive agent"));
    await waitFor(() => {
      expect(deletedIds).toEqual(["agent-4"]);
    });
    await waitFor(() => {
      expect(
        desktopView.getByText(
          new RegExp(`Archived ${longUnbrokenName}\\. Archive 3 more agents or upgrade`, "i"),
        ),
      ).toBeTruthy();
    });
    expect(user1StandaloneQuotaFetches).toBe(2);
    expect(user1NestedChildQuotaFetches).toBe(1);
    expect(otherUserStandaloneQuotaFetches).toBe(1);
    expect(invalidatedTuples).toContainEqual(["agent-roster-limit-cast", "user-1"]);
    expect(invalidatedTuples).toContainEqual(["agent-collection", "user-1"]);

    await act(async () => {
      cleanup();
    });

    // 3. F-006: Free account grandfathered at 10 active agents does NOT promise upgrade alone opens a slot
    const freeQuota10: AgentRosterQuota = {
      activeCount: 10,
      limit: 2,
      remaining: 0,
      canCreate: false,
      unlimited: false,
      planId: "free",
      grandfatheredOverLimit: true,
    };
    agentsFixture = Array.from({ length: 10 }, (_, idx) => makeAgent(idx + 1));
    const overTenClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const overTenView = render(
      <QueryClientProvider client={overTenClient}>
        <AgentRosterLimitStage quota={freeQuota10} accountId="user-1" />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(overTenView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    });
    expect(overTenView.container.textContent).toMatch(
      /Archive 9 below to open a free slot, or upgrade to Game Master Pass for a 10-agent roster limit/i,
    );
    await act(async () => {
      cleanup();
    });

    // 4. Mobile (390px) with 4 agents -> 1 per page + horizontal touch swipe (ignores vertical scroll)
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 390,
    });
    agentsFixture = [1, 2, 3, 4].map((n) => makeAgent(n));

    const mobileClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const mobileView = render(
      <QueryClientProvider client={mobileClient}>
        <AgentRosterLimitStage quota={freeQuota5} accountId="user-2" />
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

    await act(async () => {
      cleanup();
    });

    // 5. F-002 & F-005 Integration: AgentCreateContent end-to-end quota-gated creation transition & failed quota refresh recovery
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1280,
    });
    quotaPlan = "free";
    quotaLimit = 2;
    agentsFixture = [makeAgent(1), makeAgent(2), makeAgent(3)]; // Grandfathered 3 of 2
    shouldFailQuota = false;
    deletedIds.length = 0;

    const integrationClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });
    const otherAccountQuota: AgentRosterQuota = {
      activeCount: 9,
      limit: 10,
      remaining: 1,
      canCreate: true,
      unlimited: false,
      planId: "game_master",
      grandfatheredOverLimit: false,
    };
    integrationClient.setQueryData(
      ["agent-roster-quota", "other-user"],
      otherAccountQuota,
    );
    const parentView = render(
      <QueryClientProvider client={integrationClient}>
        <InfluenceAuthContext.Provider value={authState}>
          <AgentCreateContent />
        </InfluenceAuthContext.Provider>
      </QueryClientProvider>,
    );

    // Initially blocked at 3 of 2 -> renders Option A stage, not AgentForm
    await waitFor(() => {
      expect(parentView.getByText(/Agent Roster · 3 of 2 free slots/i)).toBeTruthy();
      expect(parentView.getByLabelText("Archive Competitor 3")).toBeTruthy();
    });
    expect(parentView.queryByTestId("mock-agent-form")).toBeNull();
    expect(
      integrationClient.getQueryData<AgentRosterQuota>(["agent-roster-quota", "user-1"])
        ?.activeCount,
    ).toBe(3);

    // Archive 1st agent (3 -> 2): stays blocked on stage at 2 of 2, and other-user quota cache stays isolated!
    fireEvent.click(parentView.getByLabelText("Archive Competitor 3"));
    expect(parentView.getByText(/still need to archive 1 more agent/i)).toBeTruthy();
    fireEvent.click(parentView.getByText("Archive agent"));
    await waitFor(() => {
      expect(parentView.getByText(/Agent Roster · 2 of 2 free slots/i)).toBeTruthy();
    });
    expect(parentView.queryByTestId("mock-agent-form")).toBeNull();
    expect(
      integrationClient.getQueryData<AgentRosterQuota>(["agent-roster-quota", "user-1"])
        ?.activeCount,
    ).toBe(2);
    expect(
      integrationClient.getQueryData<AgentRosterQuota>(["agent-roster-quota", "other-user"]),
    ).toEqual(otherAccountQuota);
    expect(
      integrationClient.getQueryState(["agent-roster-quota", "other-user"])?.isInvalidated,
    ).toBe(false);
    // At exact 2/2 limit, tooltip accurately promises freeing a slot
    expect(
      parentView.getByLabelText("Archive Competitor 2").getAttribute("title"),
    ).toBe("Archive Competitor 2 to free a slot");

    // Archive 2nd agent (2 -> 1), but simulate quota refresh failure (F-002)!
    shouldFailQuota = true;
    fireEvent.click(parentView.getByLabelText("Archive Competitor 2"));
    expect(
      parentView.getByText("Game history is retained. Archiving frees a roster slot immediately."),
    ).toBeTruthy();
    fireEvent.click(parentView.getByText("Archive agent"));
    await waitFor(() => {
      expect(
        parentView.getByText(
          /Archived Competitor 2, but we couldn’t refresh your roster quota/i,
        ),
      ).toBeTruthy();
    });
    // Remaining archive buttons MUST be disabled while quota refresh is stale
    expect(
      (parentView.getByLabelText("Archive Competitor 1") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(parentView.queryByTestId("mock-agent-form")).toBeNull();

    // F-002 remount check: navigate away & return while quota query is still failing -> recovery protection MUST persist!
    await act(async () => {
      parentView.unmount();
    });
    const remountedView = render(
      <QueryClientProvider client={integrationClient}>
        <InfluenceAuthContext.Provider value={authState}>
          <AgentCreateContent />
        </InfluenceAuthContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(
        remountedView.getByText(/couldn’t refresh your latest roster quota/i),
      ).toBeTruthy();
      expect(
        (remountedView.getByLabelText("Archive Competitor 1") as HTMLButtonElement).disabled,
      ).toBe(true);
    });

    // Recover quota refresh after remount -> AgentCreateContent immediately transitions into AgentForm!
    shouldFailQuota = false;
    fireEvent.click(remountedView.getByText("Retry quota check"));
    await waitFor(() => {
      expect(remountedView.getByTestId("mock-agent-form")).toBeTruthy();
    });
    expect(remountedView.queryByText("Your roster is full")).toBeNull();
    expect(
      integrationClient.getQueryData<AgentRosterQuota>(["agent-roster-quota", "user-1"])
        ?.canCreate,
    ).toBe(true);
    expect(
      integrationClient.getQueryData<AgentRosterQuota>(["agent-roster-quota", "other-user"]),
    ).toEqual(otherAccountQuota);
    expect(
      integrationClient.getQueryState(["agent-roster-quota", "other-user"])?.isInvalidated,
    ).toBe(false);

    await act(async () => {
      cleanup();
    });

    // 5b. F-002 interrupted post-archive quota refresh + remount while revalidation is in flight
    quotaPlan = "free";
    quotaLimit = 2;
    agentsFixture = [makeAgent(1), makeAgent(2)];
    shouldFailQuota = false;
    quotaFetcherOverride = null;
    const interruptedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });
    const firstMount = render(
      <QueryClientProvider client={interruptedClient}>
        <InfluenceAuthContext.Provider value={authState}>
          <AgentCreateContent />
        </InfluenceAuthContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(firstMount.getByLabelText("Archive Competitor 2")).toBeTruthy();
    });

    // Hold post-archive quota refetch open with AbortSignal support, then unmount mid-flight
    let postArchiveRequestStarted!: () => void;
    const postArchiveStartedPromise = new Promise<void>((resolve) => {
      postArchiveRequestStarted = resolve;
    });
    quotaFetcherOverride = (signal) =>
      new Promise<AgentRosterQuota>((_resolve, reject) => {
        postArchiveRequestStarted();
        signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });

    fireEvent.click(firstMount.getByLabelText("Archive Competitor 2"));
    fireEvent.click(firstMount.getByText("Archive agent"));
    await postArchiveStartedPromise;

    // Unmount while quota refresh is still pending -> TanStack cancels request and keeps cached blocked quota
    await act(async () => {
      firstMount.unmount();
    });

    // Remount with a held revalidation request -> archive button MUST be disabled while quota is revalidating!
    let resolveRemountQuota!: (quota: AgentRosterQuota) => void;
    quotaFetcherOverride = () =>
      new Promise<AgentRosterQuota>((resolve) => {
        resolveRemountQuota = resolve;
      });
    const remountDuringCheck = render(
      <QueryClientProvider client={interruptedClient}>
        <InfluenceAuthContext.Provider value={authState}>
          <AgentCreateContent />
        </InfluenceAuthContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(remountDuringCheck.getByLabelText("Archive Competitor 1")).toBeTruthy();
    });
    expect(
      (remountDuringCheck.getByLabelText("Archive Competitor 1") as HTMLButtonElement).disabled,
    ).toBe(true);

    // Once remount quota resolves to 1/2 (canCreate: true), AgentForm unlocks cleanly
    await act(async () => {
      resolveRemountQuota({
        activeCount: 1,
        limit: 2,
        remaining: 1,
        canCreate: true,
        unlimited: false,
        planId: "free",
        grandfatheredOverLimit: false,
      });
    });
    await waitFor(() => {
      expect(remountDuringCheck.getByTestId("mock-agent-form")).toBeTruthy();
    });
    quotaFetcherOverride = null;

    await act(async () => {
      cleanup();
    });

    // 5c. F-008: Background quota failure while archive confirmation modal is open surfaces retry inside dialog
    agentsFixture = [makeAgent(1), makeAgent(2)];
    shouldFailQuota = false;
    const modalStaleClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const modalStaleView = render(
      <QueryClientProvider client={modalStaleClient}>
        <InfluenceAuthContext.Provider value={authState}>
          <AgentCreateContent />
        </InfluenceAuthContext.Provider>
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(modalStaleView.getByLabelText("Archive Competitor 2")).toBeTruthy();
    });
    fireEvent.click(modalStaleView.getByLabelText("Archive Competitor 2"));
    const openConfirmDialog = modalStaleView.getByRole("dialog", { hidden: true });
    expect(openConfirmDialog.hasAttribute("open")).toBe(true);

    // Trigger a failing background quota refetch while confirmation dialog is open
    shouldFailQuota = true;
    await act(async () => {
      await modalStaleClient.refetchQueries({
        queryKey: ["agent-roster-quota", "user-1"],
        exact: true,
      });
    });
    await waitFor(() => {
      expect(openConfirmDialog.textContent).toMatch(/couldn’t refresh your latest roster quota/i);
      expect(openConfirmDialog.textContent).toMatch(/Retry quota check/i);
    });
    expect(openConfirmDialog.textContent).not.toMatch(/Archive agent/);

    // F-009: Hold cast refetch pending after quota retry succeeds -> dialog MUST keep disabled "Checking quota…" (never expose enabled "Archive agent")
    shouldFailQuota = false;
    deletedIds.length = 0;
    let castRefetchStarted!: () => void;
    const castRefetchStartedPromise = new Promise<void>((resolve) => {
      castRefetchStarted = resolve;
    });
    let resolveCastRefetch!: (agents: SavedAgent[]) => void;
    listAgentsOverride = () =>
      new Promise<SavedAgent[]>((resolve) => {
        castRefetchStarted();
        resolveCastRefetch = resolve;
      });

    const dialogRetryBtn = Array.from(openConfirmDialog.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Retry quota check",
    )!;
    fireEvent.click(dialogRetryBtn);
    await castRefetchStartedPromise;

    await waitFor(() => {
      expect(openConfirmDialog.textContent).toMatch(/Checking quota…/);
    });
    expect(openConfirmDialog.textContent).not.toMatch(/Archive agent/);
    const checkingBtn = Array.from(openConfirmDialog.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Checking quota…",
    ) as HTMLButtonElement | undefined;
    expect(checkingBtn?.disabled).toBe(true);
    expect(openConfirmDialog.getAttribute("closedby")).toBe("none");

    // Once cast refetch settles, dialog closes cleanly without deleting any agent
    listAgentsOverride = null;
    await act(async () => {
      resolveCastRefetch(agentsFixture);
    });
    await waitFor(() => {
      expect(modalStaleView.queryByRole("dialog", { hidden: true })).toBeNull();
    });
    expect(deletedIds).toEqual([]);

    await act(async () => {
      cleanup();
    });

    // 6. Paid Game Master Pass (10 of 10) -> hides Upgrade CTA, archives 10th agent on page 4 -> unlocks AgentForm!
    quotaPlan = "game_master";
    quotaLimit = 10;
    agentsFixture = Array.from({ length: 10 }, (_, idx) => makeAgent(idx + 1));
    const gmClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const gmView = render(
      <QueryClientProvider client={gmClient}>
        <InfluenceAuthContext.Provider value={authState}>
          <AgentCreateContent />
        </InfluenceAuthContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(gmView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    });
    expect(gmView.getByText(/Agent Roster · 10 of 10 slots/i)).toBeTruthy();
    expect(gmView.queryByText("Upgrade to Game Master Pass")).toBeNull();

    // Jump to page 4 (only Competitor 10)
    fireEvent.click(gmView.getAllByLabelText("Go to page 4 of 4")[0]!);
    expect(gmView.getByTestId("roster-limit-agent-agent-10")).toBeTruthy();

    // Archive Competitor 10 -> transitions directly to AgentForm (9 of 10)!
    fireEvent.click(gmView.getByLabelText("Archive Competitor 10"));
    fireEvent.click(gmView.getByText("Archive agent"));
    await waitFor(() => {
      expect(gmView.getByTestId("mock-agent-form")).toBeTruthy();
    });

    await act(async () => {
      cleanup();
    });

    // 7. Cast cold-start progression (initial -> waking -> extended) & 503 database_waking error recovery
    resetHouseWakeForTests();
    let resolveColdStartCast!: (agents: SavedAgent[]) => void;
    listAgentsOverride = () =>
      new Promise<SavedAgent[]>((resolve) => {
        resolveColdStartCast = resolve;
      });
    const coldStartClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const coldStartView = render(
      <QueryClientProvider client={coldStartClient}>
        <AgentRosterLimitStage
          quota={freeQuota5}
          accountId="user-cold"
          coldStartThresholds={{ wakingMs: 5000, extendedMs: 40 }}
        />
      </QueryClientProvider>,
    );
    const loadingRegion = coldStartView.getByTestId("roster-limit-cast-loading");
    expect(loadingRegion.getAttribute("data-wait-stage")).toBe("initial");
    expect(coldStartView.getByTestId("house-loading-bar")).toBeTruthy();

    // Explicit 503 database_waking signal via markHouseWaking() promotes immediately to waking
    await act(async () => {
      markHouseWaking();
    });
    expect(loadingRegion.getAttribute("data-wait-stage")).toBe("waking");
    expect(coldStartView.getByTestId("house-wake-notice")).toBeTruthy();
    expect(coldStartView.getByText("Waking The House…")).toBeTruthy();

    // Extended wake threshold promotes smoothly in place
    await waitFor(() => {
      expect(loadingRegion.getAttribute("data-wait-stage")).toBe("extended");
      expect(coldStartView.getByText("Almost ready…")).toBeTruthy();
    });

    // Resolving listAgents hydrates the cast inside the reserved stage
    listAgentsOverride = null;
    await act(async () => {
      resolveColdStartCast([makeAgent(1)]);
    });
    await waitFor(() => {
      expect(coldStartView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    });
    resetHouseWakeForTests();
    await act(async () => {
      cleanup();
    });

    // 7b. Cast 503 database_waking error & generic error recovery via HouseColdStartError
    listAgentsOverride = async () => {
      throw new actualApi.ApiError(503, "Database is waking", "database_waking");
    };
    const errorClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const errorView = render(
      <QueryClientProvider client={errorClient}>
        <AgentRosterLimitStage quota={freeQuota5} accountId="user-4" />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      const errorCard = errorView.getByTestId("house-cold-start-error");
      expect(errorCard.getAttribute("data-waking")).toBe("true");
      expect(errorView.getByText("The House is still waking up.")).toBeTruthy();
    });

    listAgentsOverride = null;
    shouldFailList = false;
    agentsFixture = [makeAgent(1)];
    await act(async () => {
      fireEvent.click(errorView.getByText("Try again"));
    });
    await waitFor(() => {
      expect(errorView.getByTestId("roster-limit-agent-agent-1")).toBeTruthy();
    });
  } finally {
    resetHouseWakeForTests();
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
}, 20_000);
