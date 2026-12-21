import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { AuthGate } from "../components/auth-gate";
import {
  HouseActionWakeStatus,
  HouseColdStartState,
  HouseWakeNotice,
  useColdStartStage,
} from "../components/cold-start/house-cold-start";
import { GameEntryError, GameEntryLoading } from "../components/games/game-entry-loading";
import { SeasonsContent } from "../app/seasons/seasons-content";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import {
  DATABASE_WAKING_ERROR_CODE,
  anonymousApiFetch,
  apiFetch,
  providerAuthFetch,
  updateProfile,
} from "../lib/api";
import {
  beginHouseRequest,
  configureHouseWakeThresholdsForTests,
  getHouseWakeSnapshot,
  markHouseWaking,
  resetHouseWakeForTests,
} from "../lib/house-wake";
import {
  ServerApiError,
  isServerDatabaseWakingError,
  serverApiFetch,
} from "../lib/server-api";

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
const savedGlobals = new Map(
  domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
const originalFetch = globalThis.fetch;
const originalSetInterval = globalThis.setInterval;
let dom: Window;

function wakingResponse(retryAfter = 0): Response {
  return Response.json(
    {
      error: "The House is waking up. Please try again in a moment.",
      code: DATABASE_WAKING_ERROR_CODE,
      retryable: true,
    },
    {
      status: 503,
      headers: {
        "Retry-After": String(retryAfter),
        "X-House-Db-State": "waking",
      },
    },
  );
}

beforeEach(() => {
  dom = new Window({ url: "http://localhost/games" });
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key],
    });
  }
  resetHouseWakeForTests();
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  resetHouseWakeForTests();
  dom.close();
  globalThis.fetch = originalFetch;
  globalThis.setInterval = originalSetInterval;
  for (const key of domKeys) {
    const descriptor = savedGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("global House cold-start wake tracker and anonymousApiFetch", () => {
  test("anonymousApiFetch retries GET on 503 database_waking with credentials:omit and updates global wake state", async () => {
    let attempts = 0;
    const seenCredentials: Array<RequestCredentials | undefined> = [];
    let observedWakingDuringRetry = false;

    globalThis.fetch = Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        attempts += 1;
        seenCredentials.push(init?.credentials);
        if (attempts === 1) return wakingResponse(0);
        observedWakingDuringRetry = getHouseWakeSnapshot().explicitWaking;
        return Response.json({ items: [], nextCursor: null });
      },
      { preconnect: originalFetch.preconnect },
    );

    const data = await anonymousApiFetch<{ items: unknown[]; nextCursor: null }>(
      "/api/public-games/page?limit=20",
    );
    expect(data).toEqual({ items: [], nextCursor: null });
    expect(attempts).toBe(2);
    expect(seenCredentials).toEqual(["omit", "omit"]);
    expect(observedWakingDuringRetry).toBe(true);
    expect(getHouseWakeSnapshot()).toEqual({
      phase: "idle",
      waking: false,
      explicitWaking: false,
      inFlightCount: 0,
    });
  });

  test("ignores zero-DB paths and advances in-flight DB requests through loading -> waking -> extended", async () => {
    configureHouseWakeThresholdsForTests({ wakingMs: 25, extendedMs: 180 });

    const endHealth = beginHouseRequest("/api/health");
    const endWakeStatus = beginHouseRequest("/api/wake-status");
    expect(getHouseWakeSnapshot().inFlightCount).toBe(0);
    expect(getHouseWakeSnapshot().phase).toBe("idle");
    endHealth();
    endWakeStatus();

    const endDb = beginHouseRequest("/api/seasons");
    expect(getHouseWakeSnapshot().phase).toBe("loading");
    expect(getHouseWakeSnapshot().waking).toBe(false);

    await waitFor(
      () => {
        expect(getHouseWakeSnapshot().phase).toBe("waking");
        expect(getHouseWakeSnapshot().waking).toBe(true);
      },
      { interval: 10 },
    );

    await waitFor(
      () => {
        expect(getHouseWakeSnapshot().phase).toBe("extended");
      },
      { interval: 10 },
    );

    endDb();
    expect(getHouseWakeSnapshot().phase).toBe("idle");
    expect(getHouseWakeSnapshot().waking).toBe(false);
  });

  test("serverApiFetch preserves database_waking code on ServerApiError", async () => {
    globalThis.fetch = Object.assign(async () => wakingResponse(3), {
      preconnect: originalFetch.preconnect,
    });

    let caught: unknown;
    try {
      await serverApiFetch("/api/championships/season-1");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ServerApiError);
    expect(isServerDatabaseWakingError(caught)).toBe(true);
    expect((caught as ServerApiError).status).toBe(503);
    expect((caught as ServerApiError).retryable).toBe(true);
  });
});

describe("shared cold-start UI primitives and polling discipline", () => {
  test("HouseColdStartState stays minimal on initial load and promotes immediately when explicit waking fires", async () => {
    const view = render(
      <HouseColdStartState
        eyebrow="Your dashboard"
        title="Opening your dashboard…"
        detail="Loading your agents and game history."
        thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }}
      />,
    );

    const root = view.getByTestId("house-cold-start-state");
    expect(root.getAttribute("data-wait-stage")).toBe("initial");
    expect(view.queryByTestId("house-cold-start-badge")).toBeNull();
    expect(view.getByRole("heading", { name: "Opening your dashboard…" })).toBeTruthy();

    act(() => {
      markHouseWaking();
    });

    await waitFor(() => {
      expect(root.getAttribute("data-wait-stage")).toBe("waking");
    });
    expect(view.getByTestId("house-cold-start-badge").textContent).toContain("Cold start");
    expect(view.getByRole("heading", { name: "Waking The House…" })).toBeTruthy();
    // Bespoke chamber-lantern SVG emblem and 3-beat cadence replace the old looping progress bar.
    expect(root.querySelector("svg")).toBeTruthy();
    expect(root.querySelectorAll("ol li")).toHaveLength(3);
    // Inactive stage headings and copy are reserved via data-reserve-a/b for 0px reflow on mobile word wraps.
    const reserveSlots = root.querySelectorAll("[data-reserve-a][data-reserve-b]");
    expect(reserveSlots).toHaveLength(2);
    expect(reserveSlots[0]?.getAttribute("data-reserve-a")).toBe("Opening your dashboard…");
    expect(reserveSlots[0]?.getAttribute("data-reserve-b")).toBe("Almost ready…");
  });

  test("HouseWakeNotice bar and slot variants reserve a stable container across initial -> waking transitions", async () => {
    const barView = render(
      <HouseWakeNotice
        active
        variant="bar"
        subject="the game library"
        initialLabel="Loading the game library…"
        thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }}
      />,
    );
    const barInitial = barView.getByTestId("house-loading-bar");
    expect(barInitial.getAttribute("data-wait-stage")).toBe("initial");
    expect(barInitial.querySelector("svg")).toBeTruthy();

    act(() => {
      markHouseWaking();
    });

    await waitFor(() => {
      expect(barView.getByTestId("house-wake-notice").getAttribute("data-wait-stage")).toBe("waking");
    });
    expect(barView.queryByTestId("house-loading-bar")).toBeNull();
    cleanup();
    resetHouseWakeForTests();

    const slotView = render(
      <HouseWakeNotice
        active
        variant="slot"
        subject="your roster"
        thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }}
      />,
    );
    expect(slotView.getByTestId("house-slot-status").getAttribute("data-wait-stage")).toBe("initial");

    act(() => {
      markHouseWaking();
    });

    await waitFor(() => {
      expect(slotView.getByTestId("house-wake-notice").getAttribute("data-wait-stage")).toBe("waking");
    });
    cleanup();
    resetHouseWakeForTests();

    const inlineView = render(
      <HouseWakeNotice
        active
        variant="inline"
        subject="werewolf games"
        thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }}
      />,
    );
    const inlineInitial = inlineView.getByTestId("house-inline-status");
    expect(inlineInitial.getAttribute("data-wait-stage")).toBe("initial");
    const inlineSlot = inlineInitial.querySelector("[data-reserve-a][data-reserve-b]");
    expect(inlineSlot?.getAttribute("data-reserve-a")).toBe("Waking The House…");
    expect(inlineSlot?.getAttribute("data-reserve-b")).toBe("Almost ready…");

    act(() => {
      markHouseWaking();
    });

    await waitFor(() => {
      const inlineWaking = inlineView.getByTestId("house-wake-notice");
      expect(inlineWaking.getAttribute("data-wait-stage")).toBe("waking");
      expect(inlineWaking.textContent).toContain("Waking The House…");
    });
  });

  test("useColdStartStage resets localStage between loading cycles so subsequent warm requests do not flash waking", async () => {
    function StageProbe({ active }: { active: boolean }) {
      const stage = useColdStartStage(active, { wakingMs: 30, extendedMs: 500 });
      return <div data-testid="stage-probe" data-stage={stage}>{stage}</div>;
    }

    const view = render(<StageProbe active />);
    expect(view.getByTestId("stage-probe").getAttribute("data-stage")).toBe("initial");

    // First cycle takes long enough to enter the local waking stage.
    await waitFor(
      () => {
        expect(view.getByTestId("stage-probe").getAttribute("data-stage")).toBe("waking");
      },
      { interval: 10 },
    );

    // First load finishes.
    view.rerender(<StageProbe active={false} />);
    expect(view.getByTestId("stage-probe").getAttribute("data-stage")).toBe("initial");

    // Second (warm) loading cycle begins — must start fresh at "initial", not stale "waking".
    view.rerender(<StageProbe active />);
    expect(view.getByTestId("stage-probe").getAttribute("data-stage")).toBe("initial");

    // If the second cycle also runs long, it promotes normally on its own fresh timer.
    await waitFor(
      () => {
        expect(view.getByTestId("stage-probe").getAttribute("data-stage")).toBe("waking");
      },
      { interval: 10 },
    );
  });

  test("HouseWakeNotice stays hidden during warm loads and appears when waking", async () => {
    const view = render(
      <HouseWakeNotice
        active
        subject="the game library"
        thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }}
      />,
    );

    expect(view.queryByTestId("house-wake-notice")).toBeNull();

    act(() => {
      markHouseWaking();
    });

    const notice = await view.findByTestId("house-wake-notice");
    expect(notice.getAttribute("data-wait-stage")).toBe("waking");
    expect(notice.textContent).toContain("Waking The House…");
    expect(notice.textContent).toContain("Bringing the game library online");
  });

  test("AuthGate renders the first-class cold-start loading state while session hydrates", async () => {
    const auth = {
      ready: false,
      authenticated: false,
      account: null,
      openSignIn: () => {},
    } as InfluenceAuthState;

    const view = render(
      <InfluenceAuthContext.Provider value={auth}>
        <AuthGate>
          <p>Protected</p>
        </AuthGate>
      </InfluenceAuthContext.Provider>,
    );

    expect(view.getByTestId("house-cold-start-state")).toBeTruthy();
    expect(view.getByRole("heading", { name: "Opening your House account…" })).toBeTruthy();

    act(() => {
      markHouseWaking();
    });
    await waitFor(() => {
      expect(view.getByTestId("house-cold-start-badge")).toBeTruthy();
    });
  });

  test("GameEntryLoading mirrors the media-first GameEpisode layout and promotes wake status in place", async () => {
    const view = render(
      <InfluenceAuthContext.Provider
        value={{ ready: true, authenticated: false, account: null } as InfluenceAuthState}
      >
        <GameEntryLoading thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }} />
      </InfluenceAuthContext.Provider>,
    );

    const section = view.getByRole("status", { name: "Loading game" });
    const bar = view.getByTestId("game-entry-loading-bar");
    const media = view.getByTestId("game-entry-loading-media");
    const stage = view.getByTestId("game-entry-loading-stage");
    const status = view.getByTestId("game-entry-loading-status");
    const header = view.getByTestId("game-entry-loading-header");
    const actions = view.getByTestId("game-entry-loading-actions");

    expect(section.className).toContain("episode-landing");
    expect(bar.contains(view.getByRole("link", { name: "← All games" }))).toBe(true);
    expect(media.contains(stage)).toBe(true);
    expect(media.contains(status)).toBe(true);
    // Media-first order: watch bar -> 16:9 media -> title/description header -> action buttons.
    expect(Boolean(bar.compareDocumentPosition(media) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(media.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(Boolean(header.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(view.getByTestId("house-loading-bar").getAttribute("data-wait-stage")).toBe("initial");

    act(() => {
      markHouseWaking();
    });

    await waitFor(() => {
      expect(view.getByTestId("house-wake-notice").getAttribute("data-wait-stage")).toBe("waking");
    });
  });

  test("GameEntryError renders tailored cold-start recovery copy when waking is true", () => {
    let retries = 0;
    const view = render(
      <InfluenceAuthContext.Provider
        value={{ ready: true, authenticated: false, account: null } as InfluenceAuthState}
      >
        <GameEntryError
          waking
          onRetry={() => {
            retries += 1;
          }}
        />
      </InfluenceAuthContext.Provider>,
    );

    const card = view.getByTestId("house-cold-start-error");
    expect(card.getAttribute("data-waking")).toBe("true");
    expect(view.getByRole("heading", { name: "The House is still waking up." })).toBeTruthy();
    view.getByRole("button", { name: "Try again" }).click();
    expect(retries).toBe(1);
  });

  test("SeasonsContent does not register an idle 15-second background polling interval", async () => {
    let fifteenSecondIntervals = 0;
    const spyInterval = ((
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay === 15_000) fifteenSecondIntervals += 1;
      return originalSetInterval(callback, delay, ...args);
    }) as typeof setInterval;
    globalThis.setInterval = spyInterval;
    dom.setInterval = spyInterval;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/seasons") {
          return Response.json({
            schemaVersion: 1,
            seasons: [{ id: "s1", slug: "season-1", name: "Season 1", status: "active" }],
          });
        }
        if (path === "/api/seasons/season-1") {
          return Response.json({
            schemaVersion: 2,
            season: { id: "s1", slug: "season-1", name: "Season 1", status: "active" },
            enrollment: {
              agentsEntered: 15,
              seatsPerDraw: 12,
              nextDrawAt: "2026-11-28T00:00:00.000Z",
            },
            agentStandings: [],
            architectStandings: [],
            honors: null,
            championships: [],
          });
        }
        if (path === "/api/seasons/season-1/games") return Response.json({ games: [] });
        if (path === "/api/free-queue") return Response.json({ acceptingSeasonId: "s1", userEntry: null });
        throw new Error(`Unexpected request ${path}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = render(
      <InfluenceAuthContext.Provider
        value={{ ready: true, authenticated: false, account: null } as InfluenceAuthState}
      >
        <SeasonsContent />
      </InfluenceAuthContext.Provider>,
    );

    await waitFor(() => {
      expect(view.getByRole("heading", { name: "Season 1" })).toBeTruthy();
    });
    expect(fifteenSecondIntervals).toBe(0);

    // Ensure apiFetch still works cleanly after explicit wake cycle.
    const ping = await apiFetch<{ schemaVersion: number; seasons: unknown[] }>("/api/seasons");
    expect(ping.seasons).toHaveLength(1);
  });

  test("HouseActionWakeStatus renders a 3-step waker cadence with zero-reflow slots and promotes immediately on waking", async () => {
    const view = render(
      <HouseActionWakeStatus
        active
        steps={["Checking your name", "Waking The House", "Reserving handle"]}
        initialTitle="Checking your name…"
        initialDetail="Verifying your display name and @handle."
        thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }}
      />,
    );
    const card = view.getByTestId("house-action-wake-status");
    expect(card.getAttribute("data-wait-stage")).toBe("initial");
    expect(card.querySelector("svg")).toBeTruthy();
    expect(card.textContent).toContain("Checking your name");
    expect(card.textContent).toContain("Waking The House");
    expect(card.textContent).toContain("Reserving handle");
    const slots = card.querySelectorAll("[data-reserve-a][data-reserve-b]");
    expect(slots.length).toBe(2);

    act(() => {
      markHouseWaking();
    });

    await waitFor(() => {
      expect(view.getByTestId("house-action-wake-status").getAttribute("data-wait-stage")).toBe("waking");
      expect(view.getByTestId("house-action-wake-status").textContent).toContain("Cold start");
    });

    cleanup();
    resetHouseWakeForTests();

    const reserved = render(
      <HouseActionWakeStatus
        active={false}
        reserveSpace
        steps={["Checking your name", "Waking The House", "Updating profile"]}
        initialTitle="Checking your name…"
        initialDetail="Verifying your display name and @handle."
        idleContent={<p role="alert">Please pick a different name.</p>}
        thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }}
      />,
    );
    expect(reserved.getByTestId("house-action-wake-slot").getAttribute("data-active")).toBe("false");
    expect(reserved.queryByTestId("house-action-wake-status")).toBeNull();
    expect(reserved.getByRole("alert").textContent).toBe("Please pick a different name.");

    reserved.rerender(
      <HouseActionWakeStatus
        active
        reserveSpace
        steps={["Checking your name", "Waking The House", "Updating profile"]}
        initialTitle="Checking your name…"
        initialDetail="Verifying your display name and @handle."
        idleContent={<p role="alert">Please pick a different name.</p>}
        thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }}
      />,
    );
    expect(reserved.getByTestId("house-action-wake-slot").getAttribute("data-active")).toBe("true");
    expect(reserved.getByTestId("house-action-wake-status")).toBeTruthy();
    expect(reserved.queryByRole("alert")).toBeNull();

    cleanup();
    resetHouseWakeForTests();

    const compact = render(
      <HouseActionWakeStatus
        active
        compact
        reserveSpace
        steps={["Verifying credentials", "Waking The House", "Creating account"]}
        initialTitle="Creating your account…"
        initialDetail="Opening your seat at The House."
        thresholds={{ wakingMs: 60_000, extendedMs: 120_000 }}
      />,
    );
    const compactSlot = compact.getByTestId("house-action-wake-slot");
    const compactCard = compact.getByTestId("house-action-wake-status");
    expect(compactSlot.getAttribute("data-compact")).toBe("true");
    expect(compactCard.getAttribute("data-compact")).toBe("true");
    expect(compactCard.querySelector("svg")).toBeTruthy();
    expect(compactCard.querySelector("ol")).toBeNull();

    act(() => {
      markHouseWaking();
    });

    await waitFor(() => {
      expect(compact.getByTestId("house-action-wake-status").getAttribute("data-wait-stage")).toBe("waking");
      expect(compact.getByTestId("house-action-wake-status").textContent).toContain("Cold start");
    });
  });

  test("providerAuthFetch and PATCH /api/profile promote HouseWake and retry on 503 database_waking", async () => {
    let authAttempts = 0;
    let profileAttempts = 0;
    let sawWakingDuringAuth = false;
    let sawWakingDuringProfile = false;

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/auth/managed/create") {
          authAttempts += 1;
          if (authAttempts === 1) {
            return new Response(
              JSON.stringify({ code: DATABASE_WAKING_ERROR_CODE, error: "Waking up", retryable: true }),
              { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "0" } },
            );
          }
          sawWakingDuringAuth = getHouseWakeSnapshot().waking;
          return Response.json({ token: "jwt", user: { publicId: "u1" } });
        }
        if (path === "/api/profile") {
          profileAttempts += 1;
          if (profileAttempts === 1) {
            return new Response(
              JSON.stringify({ code: DATABASE_WAKING_ERROR_CODE, error: "Waking up", retryable: true }),
              { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "0" } },
            );
          }
          sawWakingDuringProfile = getHouseWakeSnapshot().waking;
          return Response.json({
            id: "u1",
            publicId: "u1",
            displayName: "Aria Vance",
            handle: "aria-vance",
            publicIdentityOnboarding: { state: "complete", diagnosticCode: null },
          });
        }
        throw new Error(`Unexpected request ${path}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const created = await providerAuthFetch<{ token: string }>("/api/auth/managed/create", {
      method: "POST",
      body: JSON.stringify({ token: "clerk-jwt" }),
    });
    expect(created.token).toBe("jwt");
    expect(authAttempts).toBe(2);
    expect(sawWakingDuringAuth).toBe(true);

    const updated = await updateProfile("Aria Vance", "aria-vance");
    expect(updated.handle).toBe("aria-vance");
    expect(profileAttempts).toBe(2);
    expect(sawWakingDuringProfile).toBe(true);
  });
});
