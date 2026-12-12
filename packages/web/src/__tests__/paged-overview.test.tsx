import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window as HappyDOMWindow } from "happy-dom";
import { HybridGamesBrowser } from "../app/games/hybrid-games-browser";
import { PagedGamesInitial } from "../app/games/paged-server";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import type { SeasonIdentity } from "../lib/api";
import { markHouseWaking, resetHouseWakeForTests } from "../lib/house-wake";

const saved = new Map(["window", "document", "navigator", "localStorage", "IntersectionObserver", "ResizeObserver"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const originalFetch = globalThis.fetch;
let dom: HappyDOMWindow;
afterEach(async () => {
  await act(async () => { cleanup(); }); resetHouseWakeForTests(); dom?.close(); globalThis.fetch = originalFetch;
  for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
});

const wolf = (id: string, status: string) => ({ kind: "werewolf", game: { id, slug: id, gameKind: "werewolf", status, playerCount: 6, joinedPlayers: 6, modelLabel: "model", createdAt: "2026-01-01", episode: { title: id, cast: [] } } });
const house = (id: string, status: string, seasonId?: string) => ({ kind: "influence", game: { id, slug: id, status, seasonId, playerCount: 6, alivePlayers: 1, modelLabel: "model", visibility: "public", createdAt: "2026-01-01", episode: { title: id, cast: [] } } });

test("overview snapshot hydrates all shelves in one zero-DB read without per-shelf fetches", async () => {
  const requests: string[] = [];
  const activeSeason = { id: "s1", slug: "season-one", name: "Season one", status: "active" };
  globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url.pathname);
    expect(init?.credentials).toBe("omit");
    if (url.pathname === "/api/public-games/overview") {
      return Promise.resolve(Response.json({
        schemaVersion: 1,
        generatedAt: "2026-12-06T00:00:00.000Z",
        seasons: [activeSeason],
        pages: {
          "status=waiting&category=all&limit=8&kind=all&collection=all": { items: [
            { kind: "future", game: { id: "unknown" } },
            { kind: "puzzler", game: { id: "restricted" } },
            { kind: "influence", game: { id: "mismatched", gameKind: "puzzler" } },
            wolf("open-w", "waiting"),
          ], nextCursor: null },
          "status=nonwaiting&category=all&limit=8&kind=puzzler&collection=all": { items: [], nextCursor: null },
          "status=nonwaiting&category=all&limit=8&kind=influence&collection=season&season=s1": { items: [house("season-1", "completed", "s1")], nextCursor: null },
          "status=nonwaiting&category=all&limit=8&kind=werewolf&collection=all": { items: [wolf("wolf-1", "completed")], nextCursor: null },
          "status=nonwaiting&category=all&limit=8&kind=influence&collection=all&excludeSeason=s1": { items: [house("house-1", "completed")], nextCursor: null },
        },
      }));
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const element = await PagedGamesInitial();
  expect(requests).toEqual(["/api/public-games/overview"]);
  expect(element.props.initialSeasons).toEqual([activeSeason]);
  const pages = element.props.initialOverview as Record<string, Promise<{ items: unknown[] } | undefined>>;
  expect(Object.keys(pages)).toHaveLength(4);
  expect(Object.keys(pages).some(key => key.includes("puzzler"))).toBe(false);
  const firstPage = await Object.values(pages)[0];
  expect(firstPage?.items).toEqual([wolf("open-w", "waiting")]);
});

test("independent shelf reads start before seasons when overview snapshot is unavailable", async () => {
  const seasons = Promise.withResolvers<Response>();
  const reads: Array<{ url: URL; page: ReturnType<typeof Promise.withResolvers<Response>> }> = [];
  globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(init?.credentials).toBe("omit");
    if (url.pathname === "/api/public-games/overview") {
      return Promise.resolve(Response.json({ error: "Unavailable" }, { status: 503 }));
    }
    if (url.pathname === "/api/seasons") return seasons.promise;
    const page = Promise.withResolvers<Response>();
    reads.push({ url, page });
    return page.promise;
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  const shell = PagedGamesInitial();
  // Let the snapshot fallback tick before asserting per-shelf reads have started.
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    expect(reads.map(({ url }) => [url.searchParams.get("kind"), url.searchParams.get("status")])).toEqual([
      ["all", "waiting"],
      ["werewolf", "nonwaiting"],
    ]);
    seasons.resolve(Response.json({ seasons: [{ id: "s1", slug: "season-one", name: "Season one", status: "active" }] }));
    const element = await shell;
    expect(reads).toHaveLength(4);
    expect(reads[2]?.url.searchParams.get("season")).toBe("s1");
    expect(reads[3]?.url.searchParams.get("excludeSeason")).toBe("s1");
    expect(Object.keys(element.props.initialOverview)).toHaveLength(4);
  } finally {
    seasons.resolve(Response.json({ seasons: [] }));
    await shell;
    for (const { page } of reads) page.resolve(Response.json({ items: [], nextCursor: null }));
  }
});

test("overview shelves stay bounded and link to complete collections", async () => {
  dom = new HappyDOMWindow({ url: "http://localhost/games" });
  for (const key of ["window", "document", "navigator", "localStorage"] as const) Object.defineProperty(globalThis, key, { configurable: true, value: dom[key] });
  class Observer { observe() {} disconnect() {} unobserve() {} }
  for (const key of ["IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: Observer });
  const calls: URL[] = [];
  globalThis.fetch = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost"); calls.push(url); expect(init?.credentials).toBe("omit");
    expect(url.searchParams.get("limit")).toBe("8");
    expect(url.searchParams.has("q")).toBe(false);
    const kind = url.searchParams.get("kind"), status = url.searchParams.get("status"), collection = url.searchParams.get("collection");
    if (status === "waiting") return Promise.resolve(Response.json({ items: [wolf("Open wolf", "waiting"), house("Open house", "waiting")], nextCursor: null }));
    expect(status).toBe("nonwaiting");
    if (collection === "season") return Promise.resolve(Response.json({ items: [house("Season finished", "completed", "s1")], nextCursor: null }));
    if (kind === "werewolf") return Promise.resolve(Response.json({ items: [wolf("Wolf finished", "completed")], nextCursor: null }));
    expect(url.searchParams.get("excludeSeason")).toBe("s1"); return Promise.resolve(Response.json({ items: [], nextCursor: "next" }));
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;
  const auth = { ready: true, authenticated: false, account: null, hydrationError: false } as InfluenceAuthState;
  const seasons = [{ id: "s1", slug: "season-one", name: "Season one", status: "active" }] as SeasonIdentity[];
  const view = render(<InfluenceAuthContext.Provider value={auth}><HybridGamesBrowser initialSeasons={seasons} /></InfluenceAuthContext.Provider>);
  await view.findByText("Season finished"); await view.findByText("Wolf finished");
  expect(view.getAllByText("Open wolf")).toHaveLength(1); expect(view.getAllByText("Open house")).toHaveLength(1);
  expect(view.queryByText("Season open")).toBeNull();
  expect(calls).toHaveLength(4);
  const hrefs = view.getAllByRole("link", { name: "View all" }).map(link => link.getAttribute("href"));
  expect(hrefs).toContain("/games/status/open");
  expect(hrefs).toContain("/games/type/influence");
  expect(view.queryByRole("button", { name: /load more|refresh games/i })).toBeNull();
  expect(view.queryByText(/games can change/i)).toBeNull();
  expect(calls.some(url => url.searchParams.has("cursor"))).toBe(false);
  fireEvent.change(view.getByLabelText("Game status"), { target: { value: "waiting" } });
  expect(calls).toHaveLength(4);
  expect(view.queryByText("Wolf finished")).toBeNull();
});

test("later overview shelves retain cold-start wake feedback when the first shelf resolves empty", async () => {
  dom = new HappyDOMWindow({ url: "http://localhost/games" });
  for (const key of ["window", "document", "navigator", "localStorage"] as const) Object.defineProperty(globalThis, key, { configurable: true, value: dom[key] });
  class Observer { observe() {} disconnect() {} unobserve() {} }
  for (const key of ["IntersectionObserver", "ResizeObserver"]) Object.defineProperty(globalThis, key, { configurable: true, value: Observer });
  resetHouseWakeForTests();

  const slowSeasonShelf = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    const status = url.searchParams.get("status");
    const collection = url.searchParams.get("collection");
    const kind = url.searchParams.get("kind");
    // Shelf 0 ("Open") resolves empty immediately so its skeleton unmounts.
    if (status === "waiting") return Promise.resolve(Response.json({ items: [], nextCursor: null }));
    // Shelf 1 ("Season one") stays pending during cold start.
    if (collection === "season") return slowSeasonShelf.promise;
    if (kind === "werewolf") return Promise.resolve(Response.json({ items: [wolf("Wolf ready", "completed")], nextCursor: null }));
    return Promise.resolve(Response.json({ items: [house("House ready", "completed")], nextCursor: null }));
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const auth = { ready: true, authenticated: false, account: null, hydrationError: false } as InfluenceAuthState;
  const seasons = [{ id: "s1", slug: "season-one", name: "Season one", status: "active" }] as SeasonIdentity[];
  const view = render(<InfluenceAuthContext.Provider value={auth}><HybridGamesBrowser initialSeasons={seasons} /></InfluenceAuthContext.Provider>);

  // Wait for shelf 0 (empty) and shelves 2 & 3 (ready) to settle while shelf 1 is still loading.
  await view.findByText("Wolf ready");
  await view.findByText("House ready");
  expect(view.queryByTestId("house-loading-bar")).toBeNull();
  expect(view.getByRole("status", { name: "Loading Active season games" })).toBeTruthy();

  act(() => {
    markHouseWaking();
  });

  await waitFor(() => {
    const notice = view.getByTestId("house-wake-notice");
    expect(notice.getAttribute("data-wait-stage")).toBe("waking");
    expect(notice.textContent).toContain("Waking The House…");
  });

  // Resolve the remaining slow shelf and verify the wake notice clears cleanly.
  slowSeasonShelf.resolve(Response.json({ items: [house("Season arrived", "completed", "s1")], nextCursor: null }));
  await view.findByText("Season arrived");
  expect(view.queryByTestId("house-wake-notice")).toBeNull();
});
