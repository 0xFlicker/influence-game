import { expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { useLayoutEffect } from "react";
import type { ViewedMoment } from "../components/games/puzzler/puzzler-movie";
import { act, cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { clearAuthToken, setApiBase, storeAuthToken } from "../lib/api";

test("Puzzler operator access follows the current session across administration, Watch and Results", async () => {
  // Scope Next route mocks to this process. Player layout is independent of the access decision.
  if (process.env.PUZZLER_SESSION_TEST_CHILD !== "1") {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, PUZZLER_SESSION_TEST_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
    return;
  }
  const dom = new Window({ url: "https://staging.thehouse.game/admin/puzzler" });
  dom.document.cookie = "house_staging_gate=staging-fixture";
  for (const key of ["window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node", "Event", "CustomEvent"] as const) {
    Object.defineProperty(globalThis, key, { configurable: true, value: dom[key] });
  }
  let path = "/admin/puzzler";
  mock.module("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(), usePathname: () => path }));
  mock.module("@/components/farcaster-miniapp-provider", () => ({ useMiniApp: () => ({ isMiniApp: false }) }));
  mock.module("@/components/games/puzzler/puzzler-player", () => ({
    PuzzlerPlayer: function Player({ selectedIds, onMoment }: { selectedIds?: string[]; onMoment: (moment: ViewedMoment | null) => void }) {
      const momentId = selectedIds?.[0] ?? "first";
      useLayoutEffect(() => {
        onMoment({momentId, sourceDigest: "sha256:fixture"});
        return () => onMoment(null);
      }, [onMoment, momentId]);
      return <div>{selectedIds?.join(",") ?? "Whole recording"}</div>;
    },
  }));
  const { readPuzzlerBytes } = await import("../components/games/puzzler/load-renderer");
  const { AdminShell } = await import("../app/admin/admin-shell");
  const { HouseGameEntry } = await import("../components/games/house-game-entry");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const requests: string[] = [];
  let allowed = false;
  setApiBase("");
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = new URL(String(input), dom.location.origin);
    const headers = new Headers(init?.headers);
    if (requestUrl.origin !== dom.location.origin) {
      expect(headers.has("authorization")).toBe(false);
      expect(headers.has("x-house-staging-gate")).toBe(false);
      return new Response("offline");
    }
    expect(headers.get("x-house-staging-gate")).toBe("staging-fixture");
    const url = requestUrl.pathname + requestUrl.search;
    requests.push(url);
    const operator = allowed && new Headers(init?.headers).get("authorization") === "Bearer operator";
    if (!operator) return Response.json({ error: "Unavailable" }, { status: url.endsWith("/access") ? 403 : 404 });
    if (url === "/api/puzzler/recording/renderer" || url === "/api/puzzler/recording/assets/room") return new Response("pinned");
    if (url === "/api/admin/puzzler/access") return Response.json({ allowed: true });
    if (url === "/api/game-entries/ferry" || url === "/api/game-entries/recording") {
      return Response.json({ id: "recording", slug: "ferry", gameKind: "puzzler", visibility: "unlisted" });
    }
    if (url === "/api/game-entries/broken") {
      return Response.json({ id: "broken", slug: "broken", gameKind: "puzzler", visibility: "unlisted" });
    }
    if (url === "/api/puzzler/broken/source?audience=combined") {
      return Response.json({ error: "Match interrupted before the first event. Resume from the library." }, { status: 409 });
    }
    if (url === "/api/admin/puzzler/matches/broken/diagnostics") {
      return Response.json({
        gameId: "broken",
        slug: "puzzler-broken",
        versionDigest: "sha256:fixture",
        status: "interrupted",
        gameStatus: "suspended",
        head: 0,
        failure: "Execution interrupted. Accepted play and the unfinished opportunity are retained; review the saved diagnostics before resuming.",
        purpose: "qualification",
        createdAt: "2026-12-13T00:00:00.000Z",
        startedAt: "2026-12-13T00:00:01.000Z",
        endedAt: null,
        executionDeadlineMs: null,
        maxProviderCostUsd: null,
        admissionError: null,
        seats: [],
        cost: { actualCostUsd: 0, estimatedCostUsd: 0, callCount: 0, failedCallCount: 0, unpricedCallCount: 0 },
        failures: [{
          id: "fail-1",
          createdAt: "2026-12-13T00:00:02.000Z",
          ownerEpoch: "epoch-broken",
          sourceHead: 0,
          reason: "failure",
          context: { stage: "restore_package" },
          error: { name: "Error", message: "Pinned competition runtime is unavailable" },
          evidenceUnavailable: false,
        }],
        runOwners: [],
        providerAttempts: [],
        turns: [],
      });
    }
    if (url === "/api/puzzler/recording/source?audience=combined") return Response.json({
      sourceDigest: "sha256:fixture", status: "completed", seats: [], moments: [
        { id: "first", scene: { kind: "play", title: "Night Ferry" } },
        { id: "last", scene: { kind: "results" } },
      ],
    });
    throw new Error("Unexpected request " + url);
  }, { preconnect: globalThis.fetch.preconnect }) as typeof fetch;

  const ui = (id: "guest" | "producer" | "operator" | "deferred-operator") => {
    if (id === "guest") clearAuthToken();
    else storeAuthToken(id);
    const auth = id === "deferred-operator"
      ? ({
        authenticated: true,
        ready: true,
        account: null,
        tokenClaims: {
          userId: "operator",
          roles: ["puzzlemaster"],
          permissions: ["manage_competitions"],
        },
      } as InfluenceAuthState)
      : ({ authenticated: id !== "guest", ready: true, account: id === "guest" ? null : {
        id, roles: id === "producer" ? ["producer"] : ["puzzlemaster"],
        permissions: id === "operator" ? ["manage_competitions"] : [],
      } } as InfluenceAuthState);
    return <QueryClientProvider client={client}><InfluenceAuthContext.Provider value={auth}>
      {path.startsWith("/admin")
        ? <AdminShell><div>Competition workspace</div></AdminShell>
        : <HouseGameEntry slug={path.split("/")[2]!} mode={path.endsWith("/results") ? "results" : "entry"} initialStatus={404} />}
    </InfluenceAuthContext.Provider></QueryClientProvider>;
  };
  try {
    const view = render(ui("producer"));
    expect(view.queryByText("Competition workspace")).toBeNull();
    expect(requests).toEqual([]);
    view.rerender(ui("operator"));
    await view.findByText("You do not have access to this administration section.");
    expect(view.queryByText("Competition workspace")).toBeNull();
    expect(view.queryByText("Puzzler")).toBeNull();
    allowed = true;
    await act(() => client.refetchQueries({ queryKey: ["puzzler-access"] }));
    await view.findByText("Competition workspace");
    expect(view.getAllByText("Puzzler").length).toBeGreaterThan(0);
    // Navigating across Puzzler sub-routes keeps AdminShell mounted (no loading flash/cache wipe) while re-verifying access.
    const accessCallsBeforeNav = requests.filter(url => url === "/api/admin/puzzler/access").length;
    path = "/admin/puzzler/games/ferry/matches";
    view.rerender(ui("operator"));
    expect(view.queryByText("Connecting to administration…")).toBeNull();
    expect(view.getByText("Competition workspace")).toBeDefined();
    await act(async () => { await Promise.resolve(); });
    expect(requests.filter(url => url === "/api/admin/puzzler/access").length).toBeGreaterThan(accessCallsBeforeNav);

    // Deferred operator session (account null, permissions from tokenClaims) still resolves Puzzler access.
    view.rerender(ui("deferred-operator"));
    await view.findByText("Competition workspace");
    expect(view.getAllByText("Puzzler").length).toBeGreaterThan(0);
    allowed = false;
    await act(() => client.refetchQueries({ queryKey: ["puzzler-access"] }));
    await view.findByText("You do not have access to this administration section.");
    expect(view.queryByText("Competition workspace")).toBeNull();

    path = "/games/ferry";
    view.rerender(ui("guest"));
    await view.findByText("Game not found");
    expect(requests.some(url => url.includes("/source"))).toBe(false);
    allowed = true;
    view.rerender(ui("operator"));
    await view.findByText("Whole recording");
    for (const file of ["renderer", "assets/room"]) {
      const bytes = await readPuzzlerBytes("/api/puzzler/recording/" + file);
      expect(new TextDecoder().decode(bytes)).toBe("pinned");
    }
    const offline = await readPuzzlerBytes("https://static.example/assets/renderer.mjs");
    expect(new TextDecoder().decode(offline)).toBe("offline");
    expect(view.getByRole("link", { name: "Results" }).getAttribute("href")).toBe("/games/ferry/results");
    expect(view.getByRole("link", {name: "Edit this moment"}).getAttribute("href")).toBe(
      "/admin/puzzler/editor/recording?moment=first&revision=sha256%3Afixture&audience=combined");
    path = "/games/recording/results";
    view.rerender(ui("operator"));
    await view.findByText("last");
    expect(view.getByRole("link", { name: "Watch" }).getAttribute("href")).toBe("/games/ferry");
    expect(view.getByRole("link", {name: "Edit this moment"}).getAttribute("href")).toBe(
      "/admin/puzzler/editor/recording?moment=last&revision=sha256%3Afixture&audience=combined");
    path = "/games/broken/results";
    view.rerender(ui("operator"));
    await view.findByText(/Match interrupted before the first event/);
    await view.findByText(/Pinned competition runtime is unavailable/);
    allowed = false;
    await act(() => client.refetchQueries({ queryKey: ["house-entry"] }));
    await view.findByText("Game not found");
    expect(view.queryByText("Night Ferry")).toBeNull();
    view.rerender(ui("guest"));
    expect(view.queryByText("last")).toBeNull();
    await view.findByText("Game not found");
    expect(requests.filter(url => url.includes("/source"))).toHaveLength(3);
  } finally {
    cleanup();
    client.clear();
    dom.close();
  }
});
