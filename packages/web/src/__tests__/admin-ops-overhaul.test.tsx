import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window as HappyDOMWindow } from "happy-dom";
import { AgentsAdminPanel } from "../app/admin/agents-admin-panel";
import { ModerationNavLink } from "../components/nav";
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
    cleanup();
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
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          pendingCount: 0,
          ordinaryPendingCount: 0,
          escalatedPendingCount: 0,
          flaggedPendingCount: 0,
          scope: "ordinary",
          asOf: "2026-12-23T00:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mounted = render(
      <QueryClientProvider client={client}>
        <ModerationNavLink onClick={() => {}} enabled />
      </QueryClientProvider>,
    );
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

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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
});
