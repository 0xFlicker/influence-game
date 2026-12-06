import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { SeasonsContent } from "../app/seasons/seasons-content";
import { SeasonLoadingState } from "../app/seasons/season-loading-state";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { ApiError, DATABASE_WAKING_ERROR_CODE, apiFetch } from "../lib/api";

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

const activeSeason = {
  id: "s1",
  slug: "season-one",
  name: "Season 1",
  status: "active" as const,
  ratedPool: "free" as const,
  admissionStartsAt: null,
  admissionClosesAt: null,
  finalizedAt: null,
};

const enrollment = {
  agentsEntered: 15,
  seatsPerDraw: 12,
  nextDrawAt: "2026-11-28T00:00:00.000Z",
};

function wakingResponse(retryAfterSeconds = 0) {
  return Response.json(
    {
      error: "The House is waking up. Please try again in a moment.",
      code: DATABASE_WAKING_ERROR_CODE,
      retryable: true,
    },
    {
      status: 503,
      headers: { "Retry-After": String(retryAfterSeconds) },
    },
  );
}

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

function mountSeasons(authenticated = false) {
  return render(
    <InfluenceAuthContext.Provider
      value={{
        ready: true,
        authenticated,
        account: authenticated ? { id: "owner" } : null,
      } as InfluenceAuthState}
    >
      <SeasonsContent />
    </InfluenceAuthContext.Provider>,
  );
}

describe("apiFetch database-wake cold-start retry", () => {
  test("automatically retries GET requests on 503 database_waking and resolves once awake", async () => {
    let attempts = 0;
    globalThis.fetch = Object.assign(
      async () => {
        attempts += 1;
        if (attempts <= 2) return wakingResponse(0);
        return Response.json({ schemaVersion: 1, seasons: [activeSeason] });
      },
      { preconnect: originalFetch.preconnect },
    );

    const payload = await apiFetch<{ schemaVersion: 1; seasons: typeof activeSeason[] }>("/api/seasons");
    expect(attempts).toBe(3);
    expect(payload.seasons).toHaveLength(1);
  });

  test("never auto-retries non-idempotent POST requests on 503 database_waking", async () => {
    let attempts = 0;
    globalThis.fetch = Object.assign(
      async () => {
        attempts += 1;
        return wakingResponse(0);
      },
      { preconnect: originalFetch.preconnect },
    );

    let thrown: unknown;
    try {
      await apiFetch("/api/free-queue/join", {
        method: "POST",
        body: JSON.stringify({ agentProfileId: "a1" }),
      });
    } catch (error) {
      thrown = error;
    }
    expect(attempts).toBe(1);
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).status).toBe(503);
    expect((thrown as ApiError).code).toBe(DATABASE_WAKING_ERROR_CODE);
  });

  test("does not auto-retry generic HTML 503 responses", async () => {
    let attempts = 0;
    globalThis.fetch = Object.assign(
      async () => {
        attempts += 1;
        return new Response("<html><body>Service Unavailable</body></html>", {
          status: 503,
          headers: { "Content-Type": "text/html" },
        });
      },
      { preconnect: originalFetch.preconnect },
    );

    await expect(apiFetch("/api/seasons")).rejects.toThrow("Request failed (HTTP 503).");
    expect(attempts).toBe(1);
  });
});

describe("Seasons page cold-start waiting and recovery experience", () => {
  test("progresses calmly from initial opening to waking and extended reassurance while loading", async () => {
    const view = render(
      <SeasonLoadingState phase="seasons" thresholds={{ wakingMs: 25, extendedMs: 220 }} />,
    );

    const root = view.getByTestId("season-loading-state");
    expect(root.getAttribute("data-wait-stage")).toBe("initial");
    expect(view.getByRole("status").textContent).toContain("Opening the season…");

    await waitFor(
      () => {
        expect(root.getAttribute("data-wait-stage")).toBe("waking");
        expect(view.getByRole("status").textContent).toContain("Waking The House…");
        expect(view.getByRole("status").textContent).toContain("rests between visits");
      },
      { interval: 10 },
    );

    await waitFor(
      () => {
        expect(root.getAttribute("data-wait-stage")).toBe("extended");
        expect(view.getByRole("status").textContent).toContain("Almost ready…");
      },
      { interval: 10 },
    );
  });

  test("recovers seamlessly from 503 database_waking on cold load without flashing an error", async () => {
    let seasonCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/seasons") {
          seasonCalls += 1;
          if (seasonCalls === 1) return wakingResponse(0);
          return Response.json({ schemaVersion: 1, seasons: [activeSeason] });
        }
        if (path === "/api/seasons/season-one") {
          return Response.json({
            schemaVersion: 2,
            season: activeSeason,
            enrollment,
            agentStandings: [],
            architectStandings: [],
            honors: null,
            championships: [],
          });
        }
        if (path === "/api/seasons/season-one/games") return Response.json({ games: [] });
        if (path === "/api/free-queue") return Response.json({ acceptingSeasonId: "s1", userEntry: null });
        throw new Error(`Unexpected request ${path}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = mountSeasons(false);
    expect(view.getByTestId("season-loading-state")).toBeTruthy();

    await waitFor(() => {
      expect(view.getByRole("heading", { name: "Season 1" })).toBeTruthy();
    });
    expect(seasonCalls).toBe(2);
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.queryByText("No season has been announced yet.")).toBeNull();
  });

  test("shows a clear wake recovery state (never a false empty-season claim) when retries are exhausted, and retries in place", async () => {
    let failInitial = true;
    let seasonCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/seasons") {
          seasonCalls += 1;
          if (failInitial) return wakingResponse(0);
          return Response.json({ schemaVersion: 1, seasons: [activeSeason] });
        }
        if (path === "/api/seasons/season-one") {
          return Response.json({
            schemaVersion: 2,
            season: activeSeason,
            enrollment,
            agentStandings: [],
            architectStandings: [],
            honors: null,
            championships: [],
          });
        }
        if (path === "/api/seasons/season-one/games") return Response.json({ games: [] });
        if (path === "/api/free-queue") return Response.json({ acceptingSeasonId: "s1", userEntry: null });
        throw new Error(`Unexpected request ${path}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = mountSeasons(false);
    const alert = await view.findByTestId("season-load-error");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.getAttribute("data-waking")).toBe("true");
    expect(alert.textContent).toContain("The House is still waking up.");
    expect(view.queryByText("No season has been announced yet.")).toBeNull();
    expect(seasonCalls).toBe(3);

    failInitial = false;
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Try again" }));
    });
    await waitFor(() => {
      expect(view.getByRole("heading", { name: "Season 1" })).toBeTruthy();
    });
    expect(view.queryByTestId("season-load-error")).toBeNull();
  });

  test("renders the empty-season invitation only when the season index genuinely returns zero seasons", async () => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/seasons") return Response.json({ schemaVersion: 1, seasons: [] });
        throw new Error(`Unexpected request ${path}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = mountSeasons(false);
    await waitFor(() => {
      expect(view.getByText("No season has been announced yet.")).toBeTruthy();
    });
    expect(view.queryByTestId("season-load-error")).toBeNull();
  });

  test("keeps the loaded season on screen when authentication finishes hydrating on cold load", async () => {
    let dashboardCalls = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/seasons") return Response.json({ schemaVersion: 1, seasons: [activeSeason] });
        if (path === "/api/seasons/season-one") {
          dashboardCalls += 1;
          return Response.json({
            schemaVersion: 2,
            season: activeSeason,
            enrollment,
            agentStandings: [],
            architectStandings: [],
            honors: null,
            championships: [],
          });
        }
        if (path === "/api/seasons/season-one/games") return Response.json({ games: [] });
        if (path === "/api/free-queue") return Response.json({ acceptingSeasonId: "s1", userEntry: null });
        if (path === "/api/agent-profiles") return Response.json([]);
        throw new Error(`Unexpected request ${path}`);
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = mountSeasons(false);
    await waitFor(() => {
      expect(view.getByRole("heading", { name: "Season 1" })).toBeTruthy();
    });
    expect(dashboardCalls).toBe(1);

    // Auth finishes hydrating after the public season already appeared:
    // keep the season visible without resetting back to the loading shell.
    view.rerender(
      <InfluenceAuthContext.Provider
        value={{
          ready: true,
          authenticated: true,
          account: { id: "owner" },
        } as InfluenceAuthState}
      >
        <SeasonsContent />
      </InfluenceAuthContext.Provider>,
    );

    expect(view.queryByTestId("season-loading-state")).toBeNull();
    expect(view.getByRole("heading", { name: "Season 1" })).toBeTruthy();
    await waitFor(() => {
      expect(dashboardCalls).toBe(2);
    });
  });
});
