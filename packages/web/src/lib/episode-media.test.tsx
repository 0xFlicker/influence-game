import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { EpisodeLanding } from "../app/games/episode-landing";
import { WerewolfEntry } from "../components/games/werewolf/werewolf-entry";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import type { EpisodePreview, GameDetail, PublicPostgameMediaResponse } from "./api";
import type { WerewolfLobbyData } from "./werewolf-api";
import {
  ACTIVE_TRAILER_POLL_INTERVAL_MS,
  isActivePostgameMediaJob,
  startBoundedVisibilityPoll,
} from "./episode-media";

const domKeys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "sessionStorage",
  "localStorage",
  "matchMedia",
  "IntersectionObserver",
] as const;

const savedGlobals = new Map(
  domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
const originalFetch = globalThis.fetch;
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
let dom: Window;

function setDocumentVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function completedInfluenceGame(slug = "waiting-inputs-game"): GameDetail {
  return {
    id: "game-1",
    slug,
    status: "completed",
    currentRound: 4,
    maxRounds: 8,
    currentPhase: "END",
    playerCount: 8,
    players: [],
    modelLabel: "OpenAI gpt-5-mini · Adaptive",
    visibility: "public",
    createdAt: "2026-12-08T00:00:00.000Z",
  };
}

function episodePreview(mediaStatus: Exclude<PublicPostgameMediaResponse["status"], "ready">): EpisodePreview {
  return {
    episode: {
      title: "Waiting Inputs Episode",
      description: "A completed game whose trailer inputs are not ready.",
      episodeNumber: 4,
      cast: [],
      coverUrl: null,
      status: "ready",
      locked: false,
      revision: 1,
      frameOrder: [],
    },
    frames: [],
    media: {
      schemaVersion: 1,
      mediaType: "house_highlights_trailer",
      status: mediaStatus,
    },
  };
}

function completedWerewolfGame(slug = "werewolf-waiting-inputs"): WerewolfLobbyData {
  return {
    id: "wolf-1",
    slug,
    gameKind: "werewolf",
    status: "completed",
    visibility: "public",
    started: true,
    playerCount: 6,
    players: [],
    modelLabel: "OpenAI gpt-5-mini",
    createdAt: "2026-12-08T00:00:00.000Z",
    episode: {
      title: "Lanterns and Lies",
      description: "Six strangers gather in the mist.",
      cast: [],
      coverUrl: null,
    },
  } as unknown as WerewolfLobbyData;
}

const anonymousAuth = {
  ready: true,
  authenticated: false,
  account: null,
  openSignIn: () => {},
} as InfluenceAuthState;

beforeEach(() => {
  dom = new Window({ url: "http://localhost/games/waiting-inputs-game" });
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : (dom as unknown as Record<string, unknown>)[key],
    });
  }
  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => originalSetTimeout(resolve, 0));
  });
  dom.close();
  globalThis.fetch = originalFetch;
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  for (const key of domKeys) {
    const descriptor = savedGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("postgame trailer polling discipline", () => {
  test("isActivePostgameMediaJob is true only for queued and rendering, never waiting_inputs", () => {
    expect(isActivePostgameMediaJob({ status: "queued" })).toBe(true);
    expect(isActivePostgameMediaJob({ status: "rendering" })).toBe(true);
    expect(isActivePostgameMediaJob({ status: "waiting_inputs" })).toBe(false);
    expect(isActivePostgameMediaJob({ status: "waiting_music" })).toBe(false);
    expect(isActivePostgameMediaJob({ status: "not_requested" })).toBe(false);
    expect(isActivePostgameMediaJob({ status: "failed" })).toBe(false);
    expect(isActivePostgameMediaJob({ status: "ready" })).toBe(false);
    expect(isActivePostgameMediaJob(undefined)).toBe(false);
  });

  test("startBoundedVisibilityPoll pauses while hidden, resumes when visible, and stops after maxPolls", async () => {
    let calls = 0;
    let exhausted = 0;

    const stop = startBoundedVisibilityPoll({
      immediate: true,
      intervalMs: 25,
      maxPolls: 2,
      onExhausted: () => {
        exhausted += 1;
      },
      load: async () => {
        calls += 1;
        return true;
      },
    });

    await waitFor(() => expect(calls).toBe(1));

    // Hide the tab before the next scheduled interval fires.
    setDocumentVisibility("hidden");
    await new Promise((resolve) => originalSetTimeout(resolve, 60));
    expect(calls).toBe(1);
    expect(exhausted).toBe(0);

    // Returning to the tab performs the bounded second poll, then stops at maxPolls.
    setDocumentVisibility("visible");
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() => expect(exhausted).toBe(1));

    await new Promise((resolve) => originalSetTimeout(resolve, 60));
    expect(calls).toBe(2);
    stop();
  });

  test("EpisodeLanding does not fetch or schedule polling when SSR initialPreview is waiting_inputs", async () => {
    const requestedUrls: string[] = [];
    const tenSecondTimers: number[] = [];

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        requestedUrls.push(String(input));
        return Response.json(episodePreview("waiting_inputs"));
      },
      { preconnect: originalFetch.preconnect },
    );
    globalThis.setTimeout = ((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === ACTIVE_TRAILER_POLL_INTERVAL_MS) tenSecondTimers.push(delay);
      return originalSetTimeout(callback, delay, ...args);
    }) as typeof setTimeout;

    render(
      <InfluenceAuthContext.Provider value={anonymousAuth}>
        <EpisodeLanding
          slug="waiting-inputs-game"
          initialGame={completedInfluenceGame()}
          initialPreview={episodePreview("waiting_inputs")}
        />
      </InfluenceAuthContext.Provider>,
    );

    await new Promise((resolve) => originalSetTimeout(resolve, 25));
    expect(requestedUrls).toEqual([]);
    expect(tenSecondTimers).toEqual([]);
  });

  test("EpisodeLanding fetches once without initialPreview and does not poll when response is waiting_inputs", async () => {
    const requestedUrls: string[] = [];
    const activeTenSecondTimers = new Set<ReturnType<typeof setTimeout>>();

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        requestedUrls.push(String(input));
        return Response.json(episodePreview("waiting_inputs"));
      },
      { preconnect: originalFetch.preconnect },
    );
    globalThis.setTimeout = ((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const id = originalSetTimeout(callback, delay, ...args);
      if (delay === ACTIVE_TRAILER_POLL_INTERVAL_MS) activeTenSecondTimers.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) activeTenSecondTimers.delete(id);
      return originalClearTimeout(id);
    }) as typeof clearTimeout;

    render(
      <InfluenceAuthContext.Provider value={anonymousAuth}>
        <EpisodeLanding
          slug="waiting-inputs-game"
          initialGame={completedInfluenceGame()}
        />
      </InfluenceAuthContext.Provider>,
    );

    await waitFor(() => expect(requestedUrls).toHaveLength(1));
    await new Promise((resolve) => originalSetTimeout(resolve, 25));
    expect(requestedUrls).toHaveLength(1);
    expect(activeTenSecondTimers.size).toBe(0);
  });

  test("EpisodeLanding defers polling for SSR queued media and cancels timer when tab is hidden", async () => {
    const requestedUrls: string[] = [];
    let activeTenSecondTimers = 0;
    const trackedIds = new Set<ReturnType<typeof setTimeout>>();

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        requestedUrls.push(String(input));
        return Response.json(episodePreview("queued"));
      },
      { preconnect: originalFetch.preconnect },
    );
    globalThis.setTimeout = ((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const id = originalSetTimeout(callback, delay, ...args);
      if (delay === ACTIVE_TRAILER_POLL_INTERVAL_MS) {
        trackedIds.add(id);
        activeTenSecondTimers += 1;
      }
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined && trackedIds.delete(id)) {
        activeTenSecondTimers -= 1;
      }
      return originalClearTimeout(id);
    }) as typeof clearTimeout;

    render(
      <InfluenceAuthContext.Provider value={anonymousAuth}>
        <EpisodeLanding
          slug="queued-game"
          initialGame={completedInfluenceGame("queued-game")}
          initialPreview={episodePreview("queued")}
        />
      </InfluenceAuthContext.Provider>,
    );

    // SSR already supplied the queued preview: no immediate duplicate fetch, one visible poll timer.
    await new Promise((resolve) => originalSetTimeout(resolve, 10));
    expect(requestedUrls).toEqual([]);
    expect(activeTenSecondTimers).toBe(1);

    // Hiding the tab immediately clears the scheduled background timer.
    act(() => {
      setDocumentVisibility("hidden");
    });
    expect(activeTenSecondTimers).toBe(0);
  });

  test("WerewolfEntry does not fetch or schedule polling when initialMedia or fetched media is waiting_inputs", async () => {
    const requestedUrls: string[] = [];
    const activeTenSecondTimers = new Set<ReturnType<typeof setTimeout>>();

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        requestedUrls.push(String(input));
        return Response.json({
          schemaVersion: 1,
          mediaType: "house_highlights_trailer",
          status: "waiting_inputs",
        });
      },
      { preconnect: originalFetch.preconnect },
    );
    globalThis.setTimeout = ((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      const id = originalSetTimeout(callback, delay, ...args);
      if (delay === ACTIVE_TRAILER_POLL_INTERVAL_MS) activeTenSecondTimers.add(id);
      return id;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) activeTenSecondTimers.delete(id);
      return originalClearTimeout(id);
    }) as typeof clearTimeout;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const ssrView = render(
      <QueryClientProvider client={queryClient}>
        <InfluenceAuthContext.Provider value={anonymousAuth}>
          <WerewolfEntry
            slug="werewolf-waiting-inputs"
            initialGame={completedWerewolfGame()}
            initialMedia={{
              schemaVersion: 1,
              mediaType: "house_highlights_trailer",
              status: "waiting_inputs",
            }}
          />
        </InfluenceAuthContext.Provider>
      </QueryClientProvider>,
    );

    await new Promise((resolve) => originalSetTimeout(resolve, 25));
    expect(requestedUrls).toEqual([]);
    expect(activeTenSecondTimers.size).toBe(0);
    ssrView.unmount();

    // Without SSR initialMedia, fetches once and still does not poll on waiting_inputs.
    render(
      <QueryClientProvider client={queryClient}>
        <InfluenceAuthContext.Provider value={anonymousAuth}>
          <WerewolfEntry
            slug="werewolf-waiting-inputs"
            initialGame={completedWerewolfGame()}
          />
        </InfluenceAuthContext.Provider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(requestedUrls.some((url) => url.includes("/postgame/media"))).toBe(true),
    );
    await new Promise((resolve) => originalSetTimeout(resolve, 25));
    expect(requestedUrls.filter((url) => url.includes("/postgame/media"))).toHaveLength(1);
    expect(activeTenSecondTimers.size).toBe(0);
  });
});
