import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window as HappyDOMWindow } from "happy-dom";
import { AgentsAdminPanel } from "../app/admin/agents-admin-panel";
import { computeModerationNavScope, ModerationNavLink } from "../components/nav";
import { setApiBase, type AdminAgent } from "../lib/api";

const originals = {
  fetch: globalThis.fetch,
  window: globalThis.window,
  document: globalThis.document,
  navigator: globalThis.navigator,
  localStorage: globalThis.localStorage,
  Element: globalThis.Element,
  HTMLElement: globalThis.HTMLElement,
};
let dom: HappyDOMWindow | null = null;
const activeClients: QueryClient[] = [];

function createTestQueryClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  activeClients.push(client);
  return client;
}

function setupDom(url = "http://localhost/admin/agents") {
  dom = new HappyDOMWindow({ url });
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.navigator });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.localStorage });
  Object.defineProperty(globalThis, "Element", { configurable: true, value: dom.Element });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: dom.HTMLElement });
}

afterEach(async () => {
  await act(async () => {
    for (const client of activeClients) {
      await client.cancelQueries();
      client.clear();
    }
    activeClients.length = 0;
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  globalThis.fetch = originals.fetch;
  setApiBase("");
  for (const name of [
    "window",
    "document",
    "navigator",
    "localStorage",
    "Element",
    "HTMLElement",
  ] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, value: originals[name] });
  }
  dom?.close();
  dom = null;
});

describe("ModerationNavLink pending badge", () => {
  test("hides badge when pendingCount is 0", async () => {
    setupDom("http://localhost/admin/games");
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response(
        JSON.stringify({
          pendingCount: 0,
          ordinaryPendingCount: 0,
          escalatedPendingCount: 0,
          flaggedPendingCount: 0,
          scope: "ordinary",
          asOf: "2026-12-23T00:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const client = createTestQueryClient();
    const mounted = render(
      <QueryClientProvider client={client}>
        <ModerationNavLink onClick={() => {}} enabled />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(fetched).toBe(true));
    await waitFor(() =>
      expect(mounted.getByRole("link", { name: "Moderation" })).not.toBeNull(),
    );
    expect(mounted.container.querySelector("[data-moderation-pending-badge]")).toBeNull();
  });

  test("renders count badge and accessible label when items are pending", async () => {
    setupDom("http://localhost/admin/games");
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          pendingCount: 7,
          ordinaryPendingCount: 5,
          escalatedPendingCount: 2,
          flaggedPendingCount: 1,
          scope: "all_queues",
          asOf: "2026-12-23T00:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const client = createTestQueryClient();
    const mounted = render(
      <QueryClientProvider client={client}>
        <ModerationNavLink onClick={() => {}} enabled />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(
        mounted.container.querySelector("[data-moderation-pending-badge]")?.textContent,
      ).toBe("7"),
    );
    expect(
      mounted.getByRole("link", { name: "Moderation (7 pending items to review)" }),
    ).not.toBeNull();
  });

  test("caps displayed badge text at 99+", async () => {
    setupDom("http://localhost/admin/games");
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          pendingCount: 124,
          ordinaryPendingCount: 124,
          escalatedPendingCount: 0,
          flaggedPendingCount: 3,
          scope: "ordinary",
          asOf: "2026-12-23T00:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const client = createTestQueryClient();
    const mounted = render(
      <QueryClientProvider client={client}>
        <ModerationNavLink onClick={() => {}} enabled />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(
        mounted.container.querySelector("[data-moderation-pending-badge]")?.textContent,
      ).toBe("99+"),
    );
  });

  test("isolates cached moderation counts across principal scope switches", async () => {
    setupDom("http://localhost/admin/games");
    let call = 0;
    globalThis.fetch = (async () => {
      call += 1;
      const payload = call === 1
        ? {
            pendingCount: 9,
            ordinaryPendingCount: 2,
            escalatedPendingCount: 7,
            flaggedPendingCount: 1,
            scope: "all_queues",
            asOf: "2026-12-23T00:00:00Z",
          }
        : {
            pendingCount: 2,
            ordinaryPendingCount: 2,
            escalatedPendingCount: 0,
            flaggedPendingCount: 0,
            scope: "ordinary",
            asOf: "2026-12-23T00:00:00Z",
          };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const client = createTestQueryClient();
    const mounted = render(
      <QueryClientProvider client={client}>
        <ModerationNavLink onClick={() => {}} enabled principalScope="admin-1:admin:esc" />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(mounted.container.querySelector("[data-moderation-pending-badge]")?.textContent).toBe("9"),
    );

    mounted.rerender(
      <QueryClientProvider client={client}>
        <ModerationNavLink onClick={() => {}} enabled principalScope="mod-2:moderator:ord" />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(mounted.container.querySelector("[data-moderation-pending-badge]")?.textContent).toBe("2"),
    );

    // Same admin account & role losing review_moderation_escalations changes scope key
    const withEsc = computeModerationNavScope("admin-1", ["admin"], ["review_agent_content", "review_moderation_escalations"]);
    const withoutEsc = computeModerationNavScope("admin-1", ["admin"], ["review_agent_content"]);
    expect(withEsc).not.toBe(withoutEsc);
    expect(withEsc.endsWith(":esc")).toBe(true);
    expect(withoutEsc.endsWith(":ord")).toBe(true);
  });
});

describe("AgentsAdminPanel filters and cross-links", () => {
  test("supports ?owner= deep-link filtering and links to owner account and moderation review", async () => {
    setupDom("http://localhost/admin/agents?owner=pub-owner-1");
    const agents: AdminAgent[] = [
      {
        id: "agent-1",
        userId: "user-1",
        name: "Cipher",
        publicProfileAvailable: true,
        backstory: null,
        personality: "Sharp",
        strategyStyle: null,
        personaKey: "strategic",
        avatarUrl: null,
        gamesPlayed: 4,
        gamesWon: 2,
        ownerWallet: null,
        ownerDisplayName: "Alice",
        ownerPublicId: "pub-owner-1",
        ownerHandle: "alice",
        moderationStatus: "pending",
        pendingModerationReviewId: "rev-42",
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-22T00:00:00Z",
      },
      {
        id: "agent-2",
        userId: "user-2",
        name: "Bramble",
        publicProfileAvailable: true,
        backstory: null,
        personality: "Calm",
        strategyStyle: null,
        personaKey: "honest",
        avatarUrl: null,
        gamesPlayed: 1,
        gamesWon: 0,
        ownerWallet: null,
        ownerDisplayName: "Bob",
        ownerPublicId: "pub-owner-2",
        ownerHandle: "bob",
        moderationStatus: "approved",
        pendingModerationReviewId: null,
        createdAt: "2026-12-21T00:00:00Z",
        updatedAt: "2026-12-21T00:00:00Z",
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/admin/anonymous-overview")) {
        return new Response(
          JSON.stringify({
            last24h: { text_requests: 4, visitors: 2, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
            last7d: { text_requests: 12, visitors: 6, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
            last30d: { text_requests: 30, visitors: 15, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
            source: "postgres",
            truncated: false,
            asOf: "2026-12-23T00:00:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(agents), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const mounted = render(<AgentsAdminPanel />);
    await waitFor(() => expect(mounted.getByRole("table")).not.toBeNull());
    const table = mounted.getByRole("table");

    // Pre-filtered to pub-owner-1 -> only Cipher visible
    expect(within(table).getByText("Cipher")).not.toBeNull();
    expect(within(table).queryByText("Bramble")).toBeNull();

    // Cross-links exist
    const ownerLink = within(table).getByRole("link", { name: "Alice" });
    expect(ownerLink.getAttribute("href")).toBe("/admin/users/pub-owner-1");
    const modLink = within(table).getByRole("link", { name: "Pending review →" });
    expect(modLink.getAttribute("href")).toBe("/moderation?review=rev-42");

    // Clear owner filter -> both agents appear
    fireEvent.click(mounted.getByRole("button", { name: "Clear owner filter" }));
    await waitFor(() => expect(within(table).getByText("Bramble")).not.toBeNull());
  });

  test("Created recently and Played (7d) KPI cards filter strictly by their own dates", async () => {
    setupDom("http://localhost/admin/agents");
    const now = Date.now();
    const recentIso = new Date(now - 2 * 3_600_000).toISOString();
    const oldIso = new Date(now - 40 * 86_400_000).toISOString();
    const agents: AdminAgent[] = [
      {
        id: "new-agent",
        userId: "u1",
        name: "NewlyCreated",
        publicProfileAvailable: true,
        backstory: null,
        personality: "",
        strategyStyle: null,
        personaKey: null,
        avatarUrl: null,
        gamesPlayed: 0,
        gamesWon: 0,
        ownerWallet: null,
        ownerDisplayName: "Alice",
        ownerPublicId: "pub-1",
        lastGameAt: null,
        lastActivityAt: recentIso,
        createdAt: recentIso,
        updatedAt: recentIso,
      },
      {
        id: "played-agent",
        userId: "u2",
        name: "RecentlyPlayedOld",
        publicProfileAvailable: true,
        backstory: null,
        personality: "",
        strategyStyle: null,
        personaKey: null,
        avatarUrl: null,
        gamesPlayed: 3,
        gamesWon: 1,
        ownerWallet: null,
        ownerDisplayName: "Bob",
        ownerPublicId: "pub-2",
        lastGameAt: recentIso,
        lastActivityAt: recentIso,
        createdAt: oldIso,
        updatedAt: oldIso,
      },
      {
        id: "edited-only-agent",
        userId: "u3",
        name: "EditedOnlyOld",
        publicProfileAvailable: true,
        backstory: null,
        personality: "",
        strategyStyle: null,
        personaKey: null,
        avatarUrl: null,
        gamesPlayed: 0,
        gamesWon: 0,
        ownerWallet: null,
        ownerDisplayName: "Cara",
        ownerPublicId: "pub-3",
        lastGameAt: null,
        lastActivityAt: recentIso,
        createdAt: oldIso,
        updatedAt: recentIso,
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/admin/anonymous-overview")) {
        return new Response(
          JSON.stringify({
            last24h: { text_requests: 0, visitors: 0, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
            last7d: { text_requests: 0, visitors: 0, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
            last30d: { text_requests: 0, visitors: 0, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
            source: "postgres",
            truncated: false,
            asOf: recentIso,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(agents), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const mounted = render(<AgentsAdminPanel />);
    await waitFor(() => expect(mounted.getByRole("table")).not.toBeNull());
    const table = mounted.getByRole("table");

    fireEvent.click(mounted.getByRole("button", { name: /Created recently/i }));
    expect(within(table).getByText("NewlyCreated")).not.toBeNull();
    expect(within(table).queryByText("RecentlyPlayedOld")).toBeNull();
    expect(within(table).queryByText("EditedOnlyOld")).toBeNull();

    fireEvent.click(mounted.getByRole("button", { name: /Played \(7d\)/i }));
    expect(within(table).getByText("RecentlyPlayedOld")).not.toBeNull();
    expect(within(table).queryByText("NewlyCreated")).toBeNull();
    expect(within(table).queryByText("EditedOnlyOld")).toBeNull();
  });

  test("clears stale anonymous KPI count and shows Unavailable when a refresh fails", async () => {
    setupDom("http://localhost/admin/agents");
    let overviewCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/admin/anonymous-overview")) {
        overviewCalls += 1;
        if (overviewCalls === 1) {
          return new Response(
            JSON.stringify({
              last24h: { text_requests: 3, visitors: 2, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
              last7d: { text_requests: 19, visitors: 8, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
              last30d: { text_requests: 40, visitors: 20, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
              source: "postgres",
              truncated: false,
              asOf: "2026-12-23T00:00:00Z",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: "Upstream timeout" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const mounted = render(<AgentsAdminPanel />);
    await waitFor(() => expect(mounted.getByText("19")).not.toBeNull());

    fireEvent.click(mounted.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(mounted.getByText("Unavailable")).not.toBeNull());
    expect(mounted.queryByText("19")).toBeNull();
  });

  test("reserves KPI strip footprint while loading and sorts mixed Postgres/ISO activity timestamps chronologically", async () => {
    setupDom("http://localhost/admin/agents");
    let resolveAgents: ((value: Response) => void) | null = null;
    const agents: AdminAgent[] = [
      {
        id: "older-iso",
        userId: "u1",
        name: "OlderIsoAgent",
        publicProfileAvailable: true,
        backstory: null,
        personality: "",
        strategyStyle: null,
        personaKey: null,
        avatarUrl: null,
        gamesPlayed: 0,
        gamesWon: 0,
        ownerWallet: null,
        ownerDisplayName: "Alice",
        ownerPublicId: "pub-1",
        lastActivityAt: "2026-12-23T10:00:00.000Z",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-23T10:00:00.000Z",
      },
      {
        id: "newer-pg",
        userId: "u2",
        name: "NewerPgAgent",
        publicProfileAvailable: true,
        backstory: null,
        personality: "",
        strategyStyle: null,
        personaKey: null,
        avatarUrl: null,
        gamesPlayed: 1,
        gamesWon: 0,
        ownerWallet: null,
        ownerDisplayName: "Bob",
        ownerPublicId: "pub-2",
        lastActivityAt: "2026-12-23 20:00:00+00",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-23 20:00:00+00",
      },
    ];

    globalThis.fetch = ((input: RequestInfo | URL) => {
      if (String(input).includes("/api/admin/anonymous-overview")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              last24h: { text_requests: 0, visitors: 0, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
              last7d: { text_requests: 0, visitors: 0, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
              last30d: { text_requests: 0, visitors: 0, failures: 0, pending: 0, unpriced: 0, estimated_microusd: 0, last_activity: null },
              source: "postgres",
              truncated: false,
              asOf: "2026-12-23T20:00:00.000Z",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return new Promise<Response>((resolve) => {
        resolveAgents = resolve;
      });
    }) as unknown as typeof fetch;

    const mounted = render(<AgentsAdminPanel />);
    // KPI placeholder strip is rendered immediately while loading
    expect(mounted.getByLabelText("Loading summary metrics")).not.toBeNull();

    await act(async () => {
      resolveAgents?.(
        new Response(JSON.stringify(agents), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    });
    await waitFor(() => expect(mounted.getByRole("table")).not.toBeNull());

    fireEvent.click(mounted.getByRole("button", { name: "Recent activity" }));
    const table = mounted.getByRole("table");
    const renderedNames = Array.from(table.querySelectorAll("tbody tr td:first-child a")).map((el) =>
      el.textContent?.trim(),
    );
    expect(renderedNames).toEqual(["NewerPgAgent", "OlderIsoAgent"]);
  });
});
