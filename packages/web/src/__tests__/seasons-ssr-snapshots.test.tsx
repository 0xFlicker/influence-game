import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { SeasonsContent } from "../app/seasons/seasons-content";
import { SeasonLoadingState } from "../app/seasons/season-loading-state";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { markHouseWaking, resetHouseWakeForTests } from "../lib/house-wake";
import {
  listRecentlyFinishedGames,
  type PublicSeasonBundle,
} from "../lib/api";

const domKeys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "localStorage",
  "sessionStorage",
] as const;
const savedDescriptors = new Map(
  domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
const originalFetch = globalThis.fetch;

let dom: Window;

const seasonOne = {
  id: "s1",
  slug: "season-one",
  name: "Season 1",
  status: "active" as const,
  ratedPool: "free" as const,
  admissionStartsAt: null,
  admissionClosesAt: null,
  finalizedAt: null,
};

const seasonZero = {
  id: "s0",
  slug: "season-zero",
  name: "Season 0",
  status: "final" as const,
  ratedPool: "free" as const,
  admissionStartsAt: null,
  admissionClosesAt: null,
  finalizedAt: "2026-11-30T00:00:00.000Z",
};

const sampleBundle: PublicSeasonBundle = {
  schemaVersion: 2,
  generatedAt: "2026-12-06T12:00:00.000Z",
  seasons: [seasonOne, seasonZero],
  selectedSlug: "season-one",
  dashboard: {
    schemaVersion: 2,
    season: seasonOne,
    enrollment: {
      agentsEntered: 14,
      seatsPerDraw: 12,
      nextDrawAt: "2026-12-07T00:00:00.000Z",
    },
    agentStandings: [],
    architectStandings: [],
    honors: null,
    championships: [],
  },
  games: [],
  championships: [],
  publicQueue: {
    acceptingSeasonId: "s1",
    count: 14,
    nextDrawAt: "2026-12-07T00:00:00.000Z",
    nextGameTime: "2026-12-07T01:00:00.000Z",
    todayGame: null,
  },
};

beforeEach(() => {
  dom = new Window({ url: "http://localhost/seasons" });
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key],
    });
  }
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  globalThis.fetch = originalFetch;
  for (const key of domKeys) {
    const desc = savedDescriptors.get(key);
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
  dom.close();
});

describe("SSR public snapshots & zero-DB hydration", () => {
  test("anonymous /seasons with SSR initialBundle renders immediately with zero client fetches", async () => {
    const requests: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        requests.push(String(input));
        throw new Error(`Unexpected client fetch: ${String(input)}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = render(
      <InfluenceAuthContext.Provider
        value={{ ready: true, authenticated: false, account: null } as InfluenceAuthState}
      >
        <SeasonsContent initialBundle={sampleBundle} />
      </InfluenceAuthContext.Provider>,
    );

    expect(view.getByRole("heading", { name: "Season 1" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Sign in to join" })).toBeTruthy();
    expect(view.getByRole("region", { name: "Season enrollment" }).textContent).toContain("14");
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(requests).toEqual([]);
  });

  test("authenticated /seasons keeps SSR page visible immediately while hydrating only user-scoped roster and queue", async () => {
    const requests: string[] = [];
    const freeQueueDeferred = Promise.withResolvers<Response>();
    const agentsDeferred = Promise.withResolvers<Response>();

    globalThis.fetch = Object.assign(
      (input: string | URL | Request) => {
        const pathname = new URL(String(input), "http://localhost").pathname;
        requests.push(pathname);
        if (pathname === "/api/free-queue") return freeQueueDeferred.promise;
        if (pathname === "/api/agent-profiles") return agentsDeferred.promise;
        if (pathname.includes("/visual-update")) {
          return Promise.resolve(Response.json({ needsUpdate: false, job: null }));
        }
        throw new Error(`Unexpected request: ${pathname}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = render(
      <InfluenceAuthContext.Provider
        value={{ ready: true, authenticated: true, account: { id: "user-1" } } as InfluenceAuthState}
      >
        <SeasonsContent initialBundle={sampleBundle} />
      </InfluenceAuthContext.Provider>,
    );

    // Public season page is already rendered immediately while user roster hydrates in background.
    expect(view.getByRole("heading", { name: "Season 1" })).toBeTruthy();
    expect(view.getByText("Checking your roster…")).toBeTruthy();
    expect(view.queryByRole("link", { name: "Create agent" })).toBeNull();
    expect(view.getByTestId("season-agent-preview-loading")).toBeTruthy();

    // Direct entry grid keeps strictly 6 fixed children even when cold-start waking promotes.
    const hero = view.getByTestId("season-entry-hero");
    const directEntry = hero.querySelector("h1")?.nextElementSibling;
    expect(directEntry?.children.length).toBe(6);

    try {
      act(() => {
        markHouseWaking();
      });
      await waitFor(() => {
        expect(view.getByTestId("house-wake-notice")).toBeTruthy();
      });
      expect(directEntry?.children.length).toBe(6);
    } finally {
      resetHouseWakeForTests();
    }

    await waitFor(() => {
      expect(requests).toEqual(["/api/free-queue", "/api/agent-profiles"]);
    });

    await act(async () => {
      freeQueueDeferred.resolve(
        Response.json({
          acceptingSeasonId: "s1",
          count: 14,
          userEntry: null,
          nextDrawAt: "2026-12-07T00:00:00.000Z",
          nextGameTime: "2026-12-07T01:00:00.000Z",
          todayGame: null,
        }),
      );
      agentsDeferred.resolve(
        Response.json([
          {
            id: "a1",
            name: "Vesper",
            createdAt: "2026-12-01T00:00:00.000Z",
            avatarUrl: "/vesper.png",
            transparentBodyUrl: "/vesper-body.png",
            fullBodyReferenceUrl: "/vesper-body.png",
            personality: "",
            visualDesign: "Coat",
            performanceInstructions: "Sharp",
            gamesPlayed: 0,
            gamesWon: 0,
          },
        ]),
      );
    });

    await waitFor(() => {
      expect(view.getByRole("button", { name: "Join Season 1" })).toBeTruthy();
    });
  });

  test("switching seasons in snapshot mode fetches one public snapshot bundle and preserves zero-DB anonymous browsing", async () => {
    const requests: string[] = [];
    const seasonZeroBundle: PublicSeasonBundle = {
      ...sampleBundle,
      selectedSlug: "season-zero",
      dashboard: {
        schemaVersion: 2,
        season: seasonZero,
        enrollment: null,
        agentStandings: [],
        architectStandings: [],
        honors: null,
        championships: [],
      },
    };

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        requests.push(`${url.pathname}${url.search}`);
        expect(init?.credentials).toBe("omit");
        if (url.pathname === "/api/public/snapshots/seasons/bundle") {
          return Response.json(seasonZeroBundle);
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = render(
      <InfluenceAuthContext.Provider
        value={{ ready: true, authenticated: false, account: null } as InfluenceAuthState}
      >
        <SeasonsContent initialBundle={sampleBundle} />
      </InfluenceAuthContext.Provider>,
    );

    await act(async () => {
      fireEvent.change(view.getByRole("combobox", { name: "Choose a season" }), {
        target: { value: "season-zero" },
      });
    });

    await waitFor(() => {
      expect(view.getByRole("heading", { name: "Season 0" })).toBeTruthy();
    });
    expect(requests).toEqual(["/api/public/snapshots/seasons/bundle?season=season-zero"]);
  });

  test("SSR cold-miss handoff (initialBundle={null}) renders loading state and loads via public snapshot bundle", async () => {
    const requests: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = new URL(String(input), "http://localhost");
        requests.push(url.pathname);
        if (url.pathname === "/api/public/snapshots/seasons/bundle") {
          return Response.json(sampleBundle);
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = render(
      <InfluenceAuthContext.Provider
        value={{ ready: true, authenticated: false, account: null } as InfluenceAuthState}
      >
        <SeasonsContent initialBundle={null} />
      </InfluenceAuthContext.Provider>,
    );

    const loadingState = view.getByTestId("season-loading-state");
    expect(loadingState.getAttribute("data-intake-expected")).toBe("true");
    expect(loadingState.querySelector("svg")).toBeTruthy();

    await waitFor(() => {
      expect(view.getByRole("heading", { name: "Season 1" })).toBeTruthy();
    });
    expect(requests).toEqual(["/api/public/snapshots/seasons/bundle"]);
  });

  test("SeasonLoadingState drops agent-art headroom when switching to a closed/final season", () => {
    const view = render(
      <SeasonLoadingState phase="details" seasonName="Season 0" intakeExpected={false} />,
    );
    const root = view.getByTestId("season-loading-state");
    expect(root.getAttribute("data-intake-expected")).toBe("false");
    expect(view.queryByText("Season enrollment")).toBeNull();
  });

  test("listRecentlyFinishedGames calls the anonymous S3 snapshot endpoint", async () => {
    const seen: Array<{ url: string; credentials?: RequestCredentials }> = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(input), credentials: init?.credentials });
        return Response.json({
          schemaVersion: 1,
          generatedAt: "2026-12-06T12:00:00.000Z",
          games: [
            {
              id: "g1",
              slug: "crimson-crown",
              gameKind: "influence",
              completedAt: "2026-12-05T11:00:00.000Z",
              title: "The Crimson Crown",
              cast: [],
            },
          ],
        });
      },
      { preconnect: originalFetch.preconnect },
    );

    const games = await listRecentlyFinishedGames();
    expect(games).toHaveLength(1);
    expect(games[0]?.slug).toBe("crimson-crown");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toEndWith("/api/public/snapshots/games/recently-finished");
    expect(seen[0]?.credentials).toBe("omit");
  });

  test("(site)/layout generateMetadata avoids dynamic headers() when WEB_BASE_URL is configured", async () => {
    const prevBase = process.env.WEB_BASE_URL;
    process.env.WEB_BASE_URL = "https://thehouse.game";
    try {
      // Outside a Next.js request AsyncLocalStorage context, calling headers() throws.
      // Passing with WEB_BASE_URL set proves headers() was not called and static pages stay cacheable.
      const { generateMetadata } = await import("../app/(site)/layout");
      const meta = await generateMetadata();
      expect(meta.metadataBase?.toString()).toBe("https://thehouse.game/");
    } finally {
      if (prevBase === undefined) delete process.env.WEB_BASE_URL;
      else process.env.WEB_BASE_URL = prevBase;
    }
  });
});
