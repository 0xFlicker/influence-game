import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { AdminSessionProvider } from "@/app/admin/admin-session";
import { InfluenceAuthContext, type InfluenceAuthState } from "@/hooks/use-auth";
import { setApiBase } from "@/lib/api";
import type { PuzzlerBuild, PuzzlerBuildActivityEntry, PuzzlerBuildActivityResponse, PuzzlerVersion } from "@/lib/puzzler-api";
import { SessionImageLightbox } from "./build-image-lightbox";
import { formatElapsedHuman, groupBuildActivityTurns, PuzzlerBuildSessionPage } from "./build-session-harness";
import { groupPuzzlerGames, PuzzlerDirectory } from "./puzzler-directory";
import { PuzzlerGameWorkspace } from "./puzzler-game-workspace";

let currentPathname = "/admin/puzzler";
let currentSearchParams = new URLSearchParams();
const routerCalls: Array<{ kind: "push" | "replace"; href: string }> = [];

mock.module("next/navigation", () => ({
  usePathname: () => currentPathname,
  useSearchParams: () => currentSearchParams,
  useRouter: () => ({
    push: (href: string) => { routerCalls.push({ kind: "push", href }); },
    replace: (href: string) => { routerCalls.push({ kind: "replace", href }); },
  }),
}));

const originalFetch = globalThis.fetch;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
const globals = [
  "window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver",
] as const;
const saved = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));

let dom: Window;
let client: QueryClient;

beforeEach(() => {
  currentPathname = "/admin/puzzler";
  currentSearchParams = new URLSearchParams();
  routerCalls.length = 0;
  dom = new Window({ url: "http://localhost:3001/admin/puzzler" });
  const bindings = {
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  };
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: Reflect.get(bindings, key) ?? dom[key] });
  }
  setApiBase("");
  URL.createObjectURL = () => "blob:mock-admin-image";
  URL.revokeObjectURL = () => {};
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await act(async () => cleanup());
  client.clear();
  dom.close();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  for (const key of globals) {
    const descriptor = saved.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function mountWithAuth(ui: React.ReactNode, handler: (path: string, method: string, body: unknown) => unknown) {
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, options?: RequestInit) => {
    const path = String(url);
    const method = options?.method ?? "GET";
    const body = options?.body ? JSON.parse(String(options.body)) : null;
    const value = handler(path, method, body);
    if (value instanceof Response) return value;
    if (value !== undefined) return Response.json(value);
    throw new Error(`Unexpected request: ${method} ${path}`);
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const auth = {
    ready: true,
    authenticated: true,
    account: { id: "operator", roles: ["puzzlemaster"], permissions: ["manage_competitions"] },
  } as InfluenceAuthState;

  return render(
    <QueryClientProvider client={client}>
      <InfluenceAuthContext.Provider value={auth}>
        <AdminSessionProvider scope="redesign-test">
          {ui}
        </AdminSessionProvider>
      </InfluenceAuthContext.Provider>
    </QueryClientProvider>,
  );
}

const sampleVersions: PuzzlerVersion[] = [
  {
    competitionId: "hold-game",
    slug: "hold",
    digest: "sha256:hold-v2",
    title: "HOLD",
    version: 2,
    status: "qualified",
    checked: true,
    checkedOutcome: { kind: "ranking" },
    playerCount: 4,
    criteriaId: "hold-score",
    tiePolicyId: "remaining-credits",
    rooms: [{
      id: "main_arena",
      url: "/api/admin/puzzler/versions/sha256%3Ahold-v2/rooms/main_arena",
      width: 1280,
      height: 720,
      mimeType: "image/png",
      provenance: { kind: "generated", jobId: "job-1", requestDigest: "sha256:abc" },
    }],
    matchStats: { total: 3, running: 1, interrupted: 0, completed: 2 },
    createdAt: "2026-12-16T10:00:00Z",
  },
  {
    competitionId: "hold-game",
    slug: "hold",
    digest: "sha256:hold-v1",
    title: "HOLD",
    version: 1,
    status: "candidate",
    checked: true,
    checkedOutcome: { kind: "ranking" },
    playerCount: 4,
    criteriaId: "hold-score",
    tiePolicyId: "remaining-credits",
    rooms: [],
    matchStats: { total: 1, running: 0, interrupted: 0, completed: 1 },
    createdAt: "2026-12-15T10:00:00Z",
  },
];

describe("Puzzler directory & game workspace redesign", () => {
  test("groupPuzzlerGames collapses versions by competition and aggregates match totals", () => {
    const groups = groupPuzzlerGames(sampleVersions);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.slug).toBe("hold");
    expect(groups[0]?.latest.version).toBe(2);
    expect(groups[0]?.versions).toHaveLength(2);
    expect(groups[0]?.totalMatches).toBe(4);
    expect(groups[0]?.runningMatches).toBe(1);
    expect(groups[0]?.interruptedMatches).toBe(0);
    expect(groups[0]?.completedMatches).toBe(3);
  });

  test("PuzzlerDirectory renders grouped game rows with deep links and supports Sessions tab", async () => {
    const build: PuzzlerBuild = {
      id: "build-hold-1",
      createdAt: "2026-12-16T09:00:00Z",
      stage: "review_ready",
      sessionTitle: "Holdout Bluff Protocol",
      brief: "HOLD",
      seatCount: 4,
      outcome: { kind: "ranking" },
      backgroundId: "influence/rooms-v1/lobby",
      maxBuildAttempts: 2,
      attempt: 1,
      estimatedCostUsd: 3.12,
      unpricedAttempts: 0,
      versionDigest: "sha256:hold-v2",
      title: "HOLD",
    };

    const view = mountWithAuth(<PuzzlerDirectory />, (path, method) => {
      if (method === "GET" && path === "/api/admin/puzzler/library") return { versions: sampleVersions };
      if (method === "GET" && path === "/api/admin/puzzler/builds") return { builds: [build], available: true };
      if (method === "GET" && path.includes("/rooms/")) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });
      return undefined;
    });

    await waitFor(() => expect(view.getByText("HOLD")).toBeDefined());
    expect(view.getByText(/4 matches/)).toBeDefined();
    expect(view.getByText(/2 versions/)).toBeDefined();
    const gameLinks = view.getAllByRole("link", { name: /HOLD/i });
    expect(gameLinks.length).toBeGreaterThanOrEqual(1);
    expect(gameLinks[0]!.getAttribute("href")).toBe("/admin/puzzler/games/hold");

    // Switch to Sessions tab updates URL to ?tab=sessions without an RSC round-trip
    fireEvent.click(view.getByRole("tab", { name: /Sessions/i }));
    expect(window.location.search).toContain("tab=sessions");

    // Mounting directly on ?tab=sessions renders the deep-linkable sessions list
    await act(async () => cleanup());
    currentSearchParams = new URLSearchParams("tab=sessions");
    const sessionsView = mountWithAuth(<PuzzlerDirectory />, (path, method) => {
      if (method === "GET" && path === "/api/admin/puzzler/library") return { versions: sampleVersions };
      if (method === "GET" && path === "/api/admin/puzzler/builds") return { builds: [build], available: true };
      return undefined;
    });
    await waitFor(() => expect(sessionsView.getByText("Holdout Bluff Protocol")).toBeDefined());
    const sessionLinks = sessionsView.getAllByRole("link", { name: /Holdout Bluff Protocol|Open session/i });
    expect(sessionLinks.some(a => a.getAttribute("href") === "/admin/puzzler/builds/build-hold-1")).toBe(true);
  });

  test("PuzzlerGameWorkspace renders Overview with rules, room thumbnails, and tab links", async () => {
    currentPathname = "/admin/puzzler/games/hold";
    const view = mountWithAuth(
      <PuzzlerGameWorkspace slug="hold">{null}</PuzzlerGameWorkspace>,
      (path, method) => {
        if (method === "GET" && path === "/api/admin/puzzler/library") return { versions: sampleVersions };
        if (method === "GET" && path === "/api/admin/puzzler/builds") return { builds: [], available: true };
        if (method === "GET" && path.includes("/recordings")) return { matches: [] };
        if (method === "GET" && path.includes("/brief")) return { title: "HOLD", brief: "Blind all-pay auction.", rules: ["Maximize your own final rank.", "Each seat starts with 500 credits."] };
        if (method === "GET" && path === "/api/admin/puzzler/models") return { defaultManifest: [], models: [], cutoffs: {} };
        if (method === "GET" && path === "/api/agent-profiles") return [];
        if (method === "GET" && path.includes("/rooms/")) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });
        return undefined;
      },
    );

    await waitFor(() => expect(view.getByRole("heading", { name: "HOLD" })).toBeDefined());
    await waitFor(() => expect(view.getByText("Maximize your own final rank.")).toBeDefined());
    expect(view.getByRole("link", { name: "Overview" }).getAttribute("href")).toBe("/admin/puzzler/games/hold");
    expect(view.getByRole("link", { name: /Matches/ }).getAttribute("href")).toBe("/admin/puzzler/games/hold/matches");
    expect(view.getByRole("link", { name: "Play" }).getAttribute("href")).toBe("/admin/puzzler/games/hold/play");
    expect(view.getByRole("link", { name: /Builds/ }).getAttribute("href")).toBe("/admin/puzzler/games/hold/builds");
    expect(view.getByRole("button", { name: /main arena/i })).toBeDefined();

    // Switching tabs updates browser history in-place without triggering an RSC Suspense navigation
    fireEvent.click(view.getByRole("link", { name: /Matches/ }));
    expect(window.location.pathname).toBe("/admin/puzzler/games/hold/matches");
  });
});

describe("Codex build session harness", () => {
  test("groupBuildActivityTurns splits steering turns, tracks command counts, and isolates final note", () => {
    const build: PuzzlerBuild = {
      id: "b1",
      createdAt: "2026-12-16T10:00:00Z",
      stage: "review_ready",
      sessionTitle: "Blind Auction Bluff",
      brief: "Build a 4-player blind auction game.",
      seatCount: 4,
      outcome: { kind: "ranking" },
      backgroundId: "influence/rooms-v1/lobby",
      maxBuildAttempts: 2,
      attempt: 1,
      estimatedCostUsd: 2.5,
      unpricedAttempts: 0,
    };
    const entries: PuzzlerBuildActivityEntry[] = [
      { id: "c1", at: "2026-12-16T10:00:10Z", stage: "authoring", phase: "engine", kind: "command", status: "completed", title: "./house test", command: "./house test", exitCode: 0, durationMs: 1200 },
      { id: "m1", at: "2026-12-16T10:01:00Z", stage: "authoring", phase: "engine", kind: "message", status: "completed", title: "Agent note", text: "Implemented the rules engine." },
      { id: "diag1", at: "2026-12-16T10:01:10Z", stage: "checking", phase: "rendering", kind: "diagnostic", status: "failed", title: "Gate 2 failed · routing back to Codex", text: "Invalid presentation.ts scene schema." },
      { id: "control:steer:1700000000", at: "2026-12-16T10:02:00Z", stage: "authoring", kind: "control", status: "completed", title: "Operator steered session", text: "Show last-round bids on the board." },
      { id: "c2", at: "2026-12-16T10:02:15Z", stage: "authoring", phase: "rendering", kind: "command", status: "completed", title: "./house check", command: "./house check", exitCode: 0, durationMs: 2500 },
      { id: "m2", at: "2026-12-16T10:03:05Z", stage: "authoring", phase: "rendering", kind: "message", status: "completed", title: "Agent note", text: "Added last-round bid column to the ledger." },
    ];

    const turns = groupBuildActivityTurns(build, entries);
    expect(turns).toHaveLength(2);
    expect(turns[0]?.inputBubble?.text).toBe("Build a 4-player blind auction game.");
    expect(turns[0]?.commandCount).toBe(1);
    expect(turns[0]?.finalMessage?.text).toBe("Implemented the rules engine.");
    expect(turns[0]?.diagnostics).toHaveLength(1);
    expect(turns[0]?.diagnostics[0]?.text).toBe("Invalid presentation.ts scene schema.");
    expect(turns[0]?.running).toBe(false);

    expect(turns[1]?.inputBubble?.text).toBe("Show last-round bids on the board.");
    expect(turns[1]?.commandCount).toBe(1);
    expect(turns[1]?.finalMessage?.text).toBe("Added last-round bid column to the ledger.");
    expect(formatElapsedHuman(605_000)).toBe("10m 5s");
  });

  test("PuzzlerBuildSessionPage shows latest command while running, auto-collapses finished turns, opens image lightbox, and handles Enter/Ctrl+Enter/Shift+Enter", async () => {
    currentPathname = "/admin/puzzler/builds/build-live-1";
    const controlsSent: Array<Record<string, unknown>> = [];

    const liveBuild: PuzzlerBuild = {
      id: "build-live-1",
      createdAt: "2026-12-16T10:00:00Z",
      stage: "authoring",
      authoringPhase: "rendering",
      sessionTitle: "Holdout Bluff",
      brief: "Create HOLD.",
      seatCount: 4,
      outcome: { kind: "ranking" },
      backgroundId: "influence/rooms-v1/lobby",
      maxBuildAttempts: 2,
      maxWorkspaceMinutes: 45,
      attempt: 1,
      estimatedCostUsd: 1.45,
      unpricedAttempts: 0,
      live: {
        sessionTitle: "Holdout Bluff",
        workspaceId: "ws-1",
        workspaceStatus: "active",
        workspaceDeadlineAt: new Date(Date.now() + 20 * 60_000).toISOString(),
        activeModel: "openai:gpt-6.3-astra",
        activeReasoning: "medium",
        liveStep: "Running: ./house check",
        liveLastCommand: "./house check",
        liveItemCount: 5,
        liveSpendUsd: 1.45,
        liveTokens: { prompt: 1000, cached: 0, completion: 500, reasoning: 100 },
        hasActivityLog: true,
        hasTrace: false,
        hasWipSnapshot: false,
        updatedAt: new Date().toISOString(),
      },
    };

    const activity: PuzzlerBuildActivityResponse = {
      buildId: "build-live-1",
      updatedAt: "2026-12-16T10:04:00Z",
      queuedSteering: { steeringNote: "Keep the ledger compact.", autoContinue: false },
      entries: [
        { id: "c0", at: "2026-12-16T10:00:10Z", stage: "authoring", phase: "engine", kind: "command", status: "completed", title: "cat brief.json", command: "cat brief.json", exitCode: 0, durationMs: 200 },
        { id: "m0", at: "2026-12-16T10:01:00Z", stage: "authoring", phase: "engine", kind: "message", status: "completed", title: "Agent note", text: "Engine pass finished cleanly." },
        { id: "control:steer:1700000001", at: "2026-12-16T10:02:00Z", stage: "authoring", kind: "control", status: "completed", title: "Operator steered session", text: "Upgrade the scoreboard visuals." },
        { id: "c1", at: "2026-12-16T10:02:10Z", stage: "authoring", phase: "rendering", kind: "command", status: "completed", title: "ls source/", command: "ls source/", exitCode: 0, durationMs: 100 },
        { id: "c2", at: "2026-12-16T10:02:40Z", stage: "authoring", phase: "rendering", kind: "command", status: "in_progress", title: "./house check", command: "./house check" },
        {
          id: "vc-1",
          at: "2026-12-16T10:02:50Z",
          stage: "checking",
          phase: "visual_critic",
          kind: "stage",
          status: "completed",
          title: "Captured preview render",
          images: [{
            id: "img-1",
            label: "Round 2 · Desktop (1280×720)",
            viewport: "desktop",
            width: 1280,
            height: 720,
            url: "/api/admin/puzzler/builds/build-live-1/images/img-1",
          }],
        },
      ],
    };

    const view = mountWithAuth(
      <PuzzlerBuildSessionPage buildId="build-live-1" />,
      (path, method, body) => {
        if (method === "GET" && path === "/api/admin/puzzler/builds/build-live-1") return liveBuild;
        if (method === "GET" && path === "/api/admin/puzzler/builds/build-live-1/activity") return activity;
        if (method === "GET" && path === "/api/admin/puzzler/builds") return { builds: [liveBuild], available: true, eligibleModels: [] };
        if (method === "GET" && path === "/api/admin/puzzler/library") return { versions: sampleVersions };
        if (method === "GET" && path.includes("/images/")) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });
        if (method === "POST" && path === "/api/admin/puzzler/builds/build-live-1/controls") {
          controlsSent.push(body as Record<string, unknown>);
          return liveBuild;
        }
        return undefined;
      },
    );

    await waitFor(() => expect(view.getByText("Holdout Bluff")).toBeDefined());

    // Turn 1 (finished) is collapsed to "Worked for ..." with plain-text final response visible
    await waitFor(() => expect(view.getByText(/Worked for/i)).toBeDefined());
    expect(view.getByText("Engine pass finished cleanly.")).toBeDefined();
    expect(view.queryByText("cat brief.json")).toBeNull();

    // Expanding finished turn reveals its command
    fireEvent.click(view.getByText(/Worked for/i));
    expect(view.getByText("cat brief.json")).toBeDefined();

    // Turn 2 (active) shows latest command ("./house check") and hides earlier command ("ls source/") until expanded
    expect(view.getByText("./house check")).toBeDefined();
    expect(view.queryByText("ls source/")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: /Show \d+ earlier step/i }));
    expect(view.getByText("ls source/")).toBeDefined();

    // Queued steering indicator renders with Clear button
    expect(view.getByText("Keep the ledger compact.")).toBeDefined();
    fireEvent.click(view.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(controlsSent[0]).toEqual({ action: "clear_queued_steer" }));

    // Inline visual critic thumbnail opens lightbox
    const thumbBtn = view.getByRole("button", { name: /Round 2 · Desktop/i });
    fireEvent.click(thumbBtn);
    await waitFor(() => expect(view.getByRole("dialog", { name: /Round 2 · Desktop/i })).toBeDefined());
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(view.queryByRole("dialog")).toBeNull());

    // Composer keyboard ergonomics: Shift+Enter does NOT send; Ctrl+Enter queues; Enter steers immediately
    const textarea = view.getByRole("textbox", { name: "Steer Codex session" }) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.disabled).toBe(false);
      expect(view.getByRole("button", { name: "Steer" })).toBeDefined();
    });
    await act(async () => {
      fireEvent.focus(textarea);
      fireEvent.input(textarea, { target: { value: "Line one" } });
    });
    await waitFor(() => expect((view.getByRole("button", { name: "Queue" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(controlsSent).toHaveLength(1);

    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    });
    await waitFor(() => expect(controlsSent.length).toBeGreaterThanOrEqual(2));
    expect(controlsSent[1]).toMatchObject({ action: "queue_steer", steeringNote: "Line one" });
    await waitFor(() => {
      expect(textarea.value).toBe("");
      expect(textarea.disabled).toBe(false);
      expect(view.getByRole("button", { name: "Steer" })).toBeDefined();
    });

    await act(async () => {
      fireEvent.input(textarea, { target: { value: "Pivot right now" } });
    });
    await waitFor(() => expect((view.getByRole("button", { name: "Steer" }) as HTMLButtonElement).disabled).toBe(false));
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter" });
    });
    await waitFor(() => expect(controlsSent.length).toBeGreaterThanOrEqual(3));
    expect(controlsSent[2]).toMatchObject({ action: "steer", steeringNote: "Pivot right now" });
  });

  test("SessionImageLightbox navigates multiple images with ArrowRight/ArrowLeft and closes on Escape", async () => {
    const onIndexChange = mock();
    const onClose = mock();
    globalThis.fetch = Object.assign(async () => new Response(new Uint8Array([137, 80, 78, 71]), {
      headers: { "Content-Type": "image/png" },
    }), { preconnect: originalFetch.preconnect }) as typeof fetch;

    const mounted = render(
      <SessionImageLightbox
        images={[
          { id: "a", label: "Desktop", url: "/api/admin/puzzler/builds/b/images/a", viewport: "desktop" },
          { id: "b", label: "Portrait", url: "/api/admin/puzzler/builds/b/images/b", viewport: "portrait" },
        ]}
        index={0}
        onIndexChange={onIndexChange}
        onClose={onClose}
      />,
    );
    expect(mounted.getByText("Desktop")).toBeDefined();
    expect(mounted.getByText("1 / 2")).toBeDefined();
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(onIndexChange).toHaveBeenCalledWith(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
