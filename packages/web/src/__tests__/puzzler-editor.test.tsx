import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { AdminSessionProvider } from "@/app/admin/admin-session";
import { setApiBase } from "@/lib/api";
import type {
  PuzzlerBuild,
  PuzzlerBuildActivityResponse,
  PuzzlerBuildList,
  PuzzlerRecordingSummary,
  PuzzlerSource,
  PuzzlerVersion,
} from "@/lib/puzzler-api";
import { useBuildLiveFeed } from "@/components/games/puzzler/build-session-shared";
import { PuzzlerPresentationStudio } from "@/components/games/puzzler/puzzler-presentation-studio";

const routerCalls: string[] = [];
let mockSearchParams = new URLSearchParams();

mock.module("next/navigation", () => ({
  useRouter: () => ({ push: (href: string) => { routerCalls.push(href); }, replace: (href: string) => { routerCalls.push(href); } }),
  useSearchParams: () => mockSearchParams,
  usePathname: () => "/admin/puzzler/games/poisoned-chalice/presentation",
}));

const globals = [
  "window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node", "File", "FileReader",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "ResizeObserver",
] as const;
const saved = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const originalFetch = globalThis.fetch;

let dom: Window;
let client: QueryClient;

beforeEach(() => {
  routerCalls.length = 0;
  mockSearchParams = new URLSearchParams();
  dom = new Window({ url: "http://localhost:3001/admin/puzzler/games/poisoned-chalice/presentation" });
  const bindings = {
    getComputedStyle: dom.getComputedStyle.bind(dom),
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  };
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: Reflect.get(bindings, key) ?? dom[key] });
  }
  Object.defineProperty(dom.document, "fonts", { configurable: true, value: { ready: Promise.resolve() } });
  setApiBase("");
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  await client.cancelQueries();
  await act(async () => cleanup());
  client.clear();
  dom.close();
  globalThis.fetch = originalFetch;
  for (const key of globals) {
    const desc = saved.get(key);
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const version: PuzzlerVersion = {
  digest: "sha256:" + "a".repeat(64),
  competitionId: "comp-1",
  slug: "poisoned-chalice",
  title: "Poisoned Chalice",
  version: 2,
  status: "qualified",
  checked: true,
  checkedOutcome: { kind: "ranking" },
  playerCount: 2,
  criteriaId: "chalice-score",
  tiePolicyId: "chalice-order",
};

const match: PuzzlerRecordingSummary = {
  gameId: "game-1",
  name: "Match 1",
  status: "completed",
  head: 12,
  failure: null,
  createdAt: "2026-12-17T20:00:00Z",
  canRelease: false,
};

const source: PuzzlerSource = {
  gameId: "game-1",
  versionDigest: version.digest,
  rendererDigest: "sha256:" + "b".repeat(64),
  sourceDigest: "sha256:" + "c".repeat(64),
  audience: { kind: "combined" },
  status: "completed",
  seats: [
    { id: "p1", name: "Shemo Zara", avatarUrl: null, fullBodyReferenceUrl: null },
    { id: "p2", name: "Tabark", avatarUrl: null, fullBodyReferenceUrl: null },
  ],
  moments: [
    { id: "event-1-1", ordinal: 1, scene: { kind: "rules", title: "Poisoned Chalice", rules: ["Two cups are placed."] } },
    { id: "event-2-1", ordinal: 2, scene: { kind: "play", title: "Round 1", action: "Offer", actorId: "p1", text: "Shemo places two cups." } },
  ],
};

test("PuzzlerPresentationStudio uses zero native selects, collects editable/removable annotation pills in the bottom composer, and submits one unified presentation edit", async () => {
  const postedBodies: unknown[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/presentation-revisions")) {
      return Response.json({
        versionDigest: version.digest,
        active: "original",
        generation: 0,
        revisions: [{ id: "original", label: "Original", sourceDigest: source.sourceDigest, published: true, everPublished: true }],
      });
    }
    if (url.includes("/api/puzzler/game-1/source")) {
      return Response.json(source);
    }
    if (url.includes("/moment-snapshot")) {
      return new Response(null, { status: 204 });
    }
    if (url.includes("/api/admin/puzzler/builds")) {
      const list: PuzzlerBuildList = {
        builds: [],
        available: true,
        model: "openai:gpt-6.3-astra",
        eligibleModels: [
          { catalogId: "openai:gpt-6.3-astra", modelId: "gpt-6.3-astra", displayName: "OpenAI gpt-6.3-astra", providerProfileId: "openai", supportsImageInput: true },
        ],
        defaultModels: {
          planning: "openai:gpt-6.3-astra",
          engine: "openai:gpt-6.3-astra",
          rendering: "openai:gpt-6.3-astra",
          validator: "openai:gpt-6.3-astra",
        },
        defaultReasoning: { planning: "medium", engine: "medium", rendering: "medium", validator: "medium" },
      };
      return Response.json(list);
    }
    if (url.includes("/api/admin/puzzler/presentation-edits") && init?.method === "POST") {
      postedBodies.push(JSON.parse(String(init.body)));
      return Response.json({
        id: "edit-build-42",
        kind: "presentation_edit",
        stage: "authoring",
        createdAt: new Date().toISOString(),
        versionDigest: version.digest,
        brief: "Show both cups",
        seatCount: 2,
        outcome: { kind: "ranking" },
        backgroundId: "influence/rooms-v1/lobby",
        maxBuildAttempts: 3,
        attempt: 0,
        estimatedCostUsd: 0,
        unpricedAttempts: 0,
      }, { status: 202 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }, { preconnect: originalFetch.preconnect });

  const mounted = render(
    <QueryClientProvider client={client}>
      <AdminSessionProvider scope="op-1">
        <PuzzlerPresentationStudio slug="poisoned-chalice" version={version} matches={[match]} builds={[]} />
      </AdminSessionProvider>
    </QueryClientProvider>,
  );

  await waitFor(() => expect(mounted.getByRole("button", { name: /Annotate & mark up/i })).toBeDefined());
  // Strictly zero raw HTML <select> elements anywhere in the studio!
  expect(mounted.container.querySelectorAll("select")).toHaveLength(0);

  // Switch to moment #2 and open the annotation modal.
  fireEvent.click(mounted.getByRole("button", { name: /#2/i }));
  fireEvent.click(mounted.getByRole("button", { name: /Annotate & mark up \(#2\)/i }));
  await waitFor(() => expect(mounted.getByRole("dialog", { name: /Annotate moment 2/i })).toBeDefined());

  // Add a note for moment #2 and save -> drops as an annotation pill in the bottom composer!
  const modalNote = mounted.getByLabelText(/Annotation note for Moment #2/i);
  fireEvent.focus(modalNote);
  fireEvent.input(modalNote, { target: { value: "Show both face-down cups clearly here." } });
  fireEvent.click(mounted.getByRole("button", { name: "Add annotation" }));

  await waitFor(() => expect(mounted.getByText(/Show both face-down cups clearly here\./)).toBeDefined());

  // Clicking the pill re-opens the modal to edit the annotation in place!
  fireEvent.click(mounted.getByTitle("Click to edit annotation or markup"));
  await waitFor(() => expect(mounted.getByRole("dialog", { name: /Annotate moment 2/i })).toBeDefined());
  const editNote = mounted.getByLabelText(/Annotation note for Moment #2/i);
  fireEvent.focus(editNote);
  fireEvent.input(editNote, { target: { value: "Show both cups + owner labels." } });
  fireEvent.click(mounted.getByRole("button", { name: "Update annotation" }));
  await waitFor(() => expect(mounted.getByText(/Show both cups \+ owner labels\./)).toBeDefined());

  // Add general guidance in the bottom composer and submit the full batch!
  const composer = mounted.getByPlaceholderText(/Add overall guidance to go with your collected moment annotations/i);
  fireEvent.focus(composer);
  fireEvent.input(composer, { target: { value: "Keep discard count visible every round." } });
  fireEvent.click(mounted.getByRole("button", { name: /Update presentation \(1 annotation\)/i }));

  await waitFor(() => expect(postedBodies).toHaveLength(1));
  expect(postedBodies[0]).toMatchObject({
    gameId: "game-1",
    versionDigest: version.digest,
    baseRevision: "original",
    generalFeedback: "Keep discard count visible every round.",
    annotations: [
      { momentId: "event-2-1", ordinal: 2, note: "Show both cups + owner labels." },
    ],
    model: "openai:gpt-6.3-astra",
    reasoning: "medium",
  });
  expect(routerCalls).toContain("/admin/puzzler/builds/edit-build-42");
});

test("PuzzlerPresentationStudio lets dropdown override initial ?match= param, binds edit requests to displayed revision, and resets cleanly on version switch", async () => {
  mockSearchParams = new URLSearchParams("match=game-1&revision=r1");
  const match2: PuzzlerRecordingSummary = { ...match, gameId: "game-2", name: "Match 2" };
  const proposalSource: PuzzlerSource = {
    ...source,
    sourceDigest: "sha256:" + "d".repeat(64),
  };
  const match2Source: PuzzlerSource = {
    ...source,
    gameId: "game-2",
    sourceDigest: "sha256:" + "e".repeat(64),
  };
  const postedBodies: unknown[] = [];

  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/game-1/presentation-revisions")) {
      return Response.json({
        versionDigest: version.digest,
        active: "original",
        generation: 0,
        revisions: [
          { id: "original", label: "Original", sourceDigest: source.sourceDigest, published: true, everPublished: true },
          { id: "r1", label: "Presentation edit 1", sourceDigest: proposalSource.sourceDigest, published: false, everPublished: false },
        ],
      });
    }
    if (url.includes("/game-2/presentation-revisions")) {
      return Response.json({
        versionDigest: version.digest,
        active: "original",
        generation: 0,
        revisions: [
          { id: "original", label: "Original", sourceDigest: match2Source.sourceDigest, published: true, everPublished: true },
        ],
      });
    }
    if (url.includes("/game-v3/presentation-revisions")) {
      return Response.json({
        versionDigest: "sha256:" + "f".repeat(64),
        active: "original",
        generation: 0,
        revisions: [
          { id: "original", label: "Original", sourceDigest: "sha256:" + "9".repeat(64), published: true, everPublished: true },
        ],
      });
    }
    if (url.includes("/api/puzzler/game-1/source") && url.includes("revision=r1")) {
      return Response.json(proposalSource);
    }
    if (url.includes("/api/puzzler/game-1/source")) {
      return Response.json(source);
    }
    if (url.includes("/api/puzzler/game-2/source")) {
      return Response.json(match2Source);
    }
    if (url.includes("/api/puzzler/game-v3/source")) {
      return Response.json({ ...source, gameId: "game-v3", versionDigest: "sha256:" + "f".repeat(64), sourceDigest: "sha256:" + "9".repeat(64) });
    }
    if (url.includes("/api/admin/puzzler/builds")) {
      const list: PuzzlerBuildList = {
        builds: [],
        available: true,
        model: "openai:gpt-6.3-astra",
        eligibleModels: [
          { catalogId: "openai:gpt-6.3-astra", modelId: "gpt-6.3-astra", displayName: "OpenAI gpt-6.3-astra", providerProfileId: "openai", supportsImageInput: true },
        ],
        defaultModels: {
          planning: "openai:gpt-6.3-astra",
          engine: "openai:gpt-6.3-astra",
          rendering: "openai:gpt-6.3-astra",
          validator: "openai:gpt-6.3-astra",
        },
        defaultReasoning: { planning: "medium", engine: "medium", rendering: "medium", validator: "medium" },
      };
      return Response.json(list);
    }
    if (url.includes("/api/admin/puzzler/presentation-edits") && init?.method === "POST") {
      postedBodies.push(JSON.parse(String(init.body)));
      return Response.json({
        id: "edit-build-43",
        kind: "presentation_edit",
        stage: "authoring",
        createdAt: new Date().toISOString(),
        versionDigest: version.digest,
        brief: "Edit published",
        seatCount: 2,
        outcome: { kind: "ranking" },
        backgroundId: "influence/rooms-v1/lobby",
        maxBuildAttempts: 3,
        attempt: 0,
        estimatedCostUsd: 0,
        unpricedAttempts: 0,
      }, { status: 202 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }, { preconnect: originalFetch.preconnect });

  const mounted = render(
    <QueryClientProvider client={client}>
      <AdminSessionProvider scope="op-1">
        <PuzzlerPresentationStudio slug="poisoned-chalice" version={version} matches={[match, match2]} builds={[]} />
      </AdminSessionProvider>
    </QueryClientProvider>,
  );

  await waitFor(() => expect(mounted.getByRole("button", { name: "Published" })).toBeDefined());
  fireEvent.click(mounted.getByRole("button", { name: "Published" }));
  const composer = mounted.container.querySelector("textarea")!;
  fireEvent.focus(composer);
  fireEvent.input(composer, { target: { value: "Refine published board layout." } });
  fireEvent.click(mounted.getByRole("button", { name: /Update presentation/i }));
  await waitFor(() => expect(postedBodies).toHaveLength(1));
  expect(postedBodies[0]).toMatchObject({
    gameId: "game-1",
    baseRevision: "original",
    sourceDigest: source.sourceDigest,
  });

  fireEvent.click(mounted.getByRole("combobox", { name: "Completed match" }));
  const match2Option = await waitFor(() => mounted.getByRole("option", { name: /Match 2/i }));
  fireEvent.click(match2Option);
  await waitFor(() => expect(mounted.getByRole("combobox", { name: "Completed match" }).textContent).toContain("Match 2"));

  const version3: PuzzlerVersion = {
    ...version,
    digest: "sha256:" + "f".repeat(64),
    version: 3,
  };
  const v3Match: PuzzlerRecordingSummary = { ...match, gameId: "game-v3", name: "V3 Match" };
  mounted.rerender(
    <QueryClientProvider client={client}>
      <AdminSessionProvider scope="op-1">
        <PuzzlerPresentationStudio
          key={version3.digest}
          slug="poisoned-chalice"
          version={version3}
          matches={[]}
          loadingMatches
          builds={[]}
        />
      </AdminSessionProvider>
    </QueryClientProvider>,
  );
  expect(mounted.getByText(/Loading match recordings/i)).toBeDefined();

  mounted.rerender(
    <QueryClientProvider client={client}>
      <AdminSessionProvider scope="op-1">
        <PuzzlerPresentationStudio
          key={version3.digest}
          slug="poisoned-chalice"
          version={version3}
          matches={[v3Match]}
          loadingMatches={false}
          builds={[]}
        />
      </AdminSessionProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(mounted.getByRole("combobox", { name: "Completed match" }).textContent).toContain("V3 Match"));
  await waitFor(() => expect(mounted.getByRole("button", { name: /Annotate & mark up/i })).toBeDefined());
});

test("F-008: useBuildLiveFeed keeps newer SSE snapshot when an earlier in-flight activity poll resolves late", async () => {
  const originalEventSource = globalThis.EventSource;
  const sseListeners = new Map<string, Array<(ev: MessageEvent) => void>>();
  let sseOpened = false;
  const emitSse = (type: string, data = "{}") => {
    for (const listener of sseListeners.get(type) ?? []) {
      listener({ data } as MessageEvent);
    }
  };

  class MockEventSource {
    constructor() {
      sseOpened = true;
    }
    addEventListener(type: string, listener: EventListener) {
      const list = sseListeners.get(type) ?? [];
      list.push(listener as (ev: MessageEvent) => void);
      sseListeners.set(type, list);
    }
    close() {
      sseListeners.clear();
    }
  }

  let resolvePoll!: (res: Response) => void;
  const pollDeferred = new Promise<Response>(resolve => {
    resolvePoll = resolve;
  });

  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: MockEventSource });
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/activity")) return pollDeferred;
    return Response.json({});
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const activeBuild: PuzzlerBuild = {
    id: "build-sse-race",
    kind: "game",
    stage: "authoring",
    brief: "Race check",
    seatCount: 4,
    outcome: { kind: "ranking" },
    backgroundId: "influence/rooms-v1/lobby",
    maxBuildAttempts: 2,
    attempt: 1,
    estimatedCostUsd: 0,
    unpricedAttempts: 0,
    createdAt: "2026-12-20T00:00:00Z",
  };

  function Harness() {
    const feed = useBuildLiveFeed(activeBuild, true, () => {});
    return (
      <ul data-testid="feed">
        {feed.entries.map(e => <li key={e.id}>{e.title}</li>)}
      </ul>
    );
  }

  try {
    const view = render(
      <QueryClientProvider client={client}>
        <Harness />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(sseOpened).toBe(true));

    const ssePayload: PuzzlerBuildActivityResponse = {
      buildId: activeBuild.id,
      updatedAt: "2026-12-20T00:02:00Z",
      entries: [
        { id: "e-1", at: "2026-12-20T00:00:01Z", stage: "authoring", kind: "stage", status: "completed", title: "Step 1" },
        { id: "e-2", at: "2026-12-20T00:02:00Z", stage: "authoring", kind: "stage", status: "in_progress", title: "Fresh SSE Step 2" },
      ],
      queuedSteering: null,
    };
    act(() => {
      emitSse("open");
      emitSse("snapshot", JSON.stringify({ activity: ssePayload }));
    });
    await waitFor(() => expect(view.getByText("Fresh SSE Step 2")).toBeDefined());

    // Resolve the OLDER in-flight HTTP GET after the newer SSE snapshot already arrived.
    const stalePollPayload: PuzzlerBuildActivityResponse = {
      buildId: activeBuild.id,
      updatedAt: "2026-12-20T00:00:01Z",
      entries: [
        { id: "e-1", at: "2026-12-20T00:00:01Z", stage: "authoring", kind: "stage", status: "completed", title: "Step 1" },
      ],
      queuedSteering: null,
    };
    await act(async () => {
      resolvePoll(Response.json(stalePollPayload));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(view.getByText("Fresh SSE Step 2")).toBeDefined();
  } finally {
    if (originalEventSource) {
      Object.defineProperty(globalThis, "EventSource", { configurable: true, value: originalEventSource });
    } else {
      Reflect.deleteProperty(globalThis, "EventSource");
    }
  }
});

test("F-009 & F-010: edition mutations target originating match cache and markup modal pins displayed fallback revision", async () => {
  const match2: PuzzlerRecordingSummary = { ...match, gameId: "game-2", name: "Match 2" };
  const sourceM2: PuzzlerSource = { ...source, gameId: "game-2", sourceDigest: "sha256:" + "8".repeat(64) };
  const proposedSourceM1: PuzzlerSource = {
    ...source,
    sourceDigest: "sha256:" + "d".repeat(64),
    moments: [
      { id: "event-1-1", ordinal: 1, scene: { kind: "rules", title: "Poisoned Chalice (r2)", rules: ["Updated rules."] } },
      { id: "event-2-1", ordinal: 2, scene: { kind: "play", title: "Round 1 (r2)", action: "Offer", actorId: "p1", text: "Updated." } },
    ],
  };

  let resolveProposedM1!: (res: Response) => void;
  const proposedM1Deferred = new Promise<Response>(resolve => {
    resolveProposedM1 = resolve;
  });
  let resolvePublishM1!: (res: Response) => void;
  const publishM1Deferred = new Promise<Response>(resolve => {
    resolvePublishM1 = resolve;
  });
  let resolveEditM2!: (res: Response) => void;
  const editM2Deferred = new Promise<Response>(resolve => {
    resolveEditM2 = resolve;
  });

  const snapshotUrls: string[] = [];
  const postedEdits: Array<Record<string, unknown>> = [];

  mockSearchParams = new URLSearchParams("match=game-1&revision=r2");

  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/matches/game-1/presentation-revisions/publish")) {
      return publishM1Deferred;
    }
    if (url.includes("/matches/game-1/presentation-revisions")) {
      return Response.json({
        versionDigest: version.digest,
        active: "original",
        generation: 1,
        revisions: [
          { id: "original", label: "Original", sourceDigest: source.sourceDigest, published: true, everPublished: true },
          { id: "r2", label: "Proposal r2", sourceDigest: proposedSourceM1.sourceDigest, published: false, everPublished: false },
        ],
      });
    }
    if (url.includes("/matches/game-2/presentation-revisions")) {
      return Response.json({
        versionDigest: version.digest,
        active: "original",
        generation: 2,
        revisions: [
          { id: "original", label: "Original", sourceDigest: sourceM2.sourceDigest, published: true, everPublished: true },
          { id: "r2", label: "Proposal r2", sourceDigest: "sha256:" + "7".repeat(64), published: false, everPublished: false },
        ],
      });
    }
    if (url.includes("/api/puzzler/game-1/source") && url.includes("revision=r2")) {
      return proposedM1Deferred;
    }
    if (url.includes("/api/puzzler/game-1/source")) {
      return Response.json(source);
    }
    if (url.includes("/api/puzzler/game-2/source")) {
      return Response.json(sourceM2);
    }
    if (url.includes("/moment-snapshot")) {
      snapshotUrls.push(url);
      return new Response(null, { status: 204 });
    }
    if (url.includes("/presentation-edit") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
      postedEdits.push(parsed);
      if (parsed.gameId === "game-2") return editM2Deferred;
      return Response.json({ id: "edit-pinned-1", stage: "authoring" }, { status: 201 });
    }
    if (url.includes("/builds")) {
      const list: PuzzlerBuildList = {
        available: true,
        model: "openai:gpt-6.3-astra",
        builds: [],
        eligibleModels: [],
        defaultModels: { planning: "", engine: "", rendering: "", validator: "" },
      };
      return Response.json(list);
    }
    return Response.json({});
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const mounted = render(
    <QueryClientProvider client={client}>
      <AdminSessionProvider scope="op-1">
        <PuzzlerPresentationStudio slug="poisoned-chalice" version={version} matches={[match, match2]} builds={[]} />
      </AdminSessionProvider>
    </QueryClientProvider>,
  );

  // F-010: r2 source is still pending, so the player falls back to the published "original" source.
  // Opening the markup modal MUST request the snapshot for revision=original (matching the displayed frame).
  await waitFor(() => expect(mounted.getByRole("button", { name: /Annotate & mark up/i })).toBeDefined());
  fireEvent.click(mounted.getByRole("button", { name: /Annotate & mark up/i }));
  await waitFor(() => expect(snapshotUrls.length).toBeGreaterThan(0));
  expect(snapshotUrls[0]).toContain("revision=original");
  expect(snapshotUrls[0]).not.toContain("revision=r2");

  const modalNote = mounted.getByLabelText(/Annotation note for Moment #1/i);
  fireEvent.focus(modalNote);
  fireEvent.input(modalNote, { target: { value: "Fix original cup spacing" } });
  fireEvent.click(mounted.getByRole("button", { name: "Add annotation" }));

  // Now resolve the in-flight r2 proposal source AFTER saving the annotation captured on "original".
  await act(async () => {
    resolveProposedM1(Response.json(proposedSourceM1));
    await Promise.resolve();
  });
  await waitFor(() => expect(mounted.getByRole("button", { name: /Publish proposal/i })).toBeDefined());

  // F-011: Attempting to annotate a moment on hydrated "r2" while existing annotations belong to "original"
  // MUST explain the mismatch explicitly and preserve the existing "original" annotation intact!
  fireEvent.click(mounted.getByRole("button", { name: /#2/i }));
  fireEvent.click(mounted.getByRole("button", { name: /Annotate & mark up \(#2\)/i }));
  await waitFor(() => expect(mounted.getByRole("alert").textContent).toContain('bound to edition "original"'));
  expect(mounted.getByText(/Fix original cup spacing/)).toBeDefined();

  // Submitting the edit MUST still bind baseRevision + sourceDigest to "original" (where the annotation was captured!).
  fireEvent.click(mounted.getByRole("button", { name: /Update presentation/i }));
  await waitFor(() => expect(postedEdits).toHaveLength(1));
  expect(postedEdits[0]).toMatchObject({
    gameId: "game-1",
    baseRevision: "original",
    sourceDigest: source.sourceDigest,
  });

  // F-009: Start publishing r2 on Match 1, switch dropdown to Match 2 BEFORE publish completes, then resolve publish.
  fireEvent.click(mounted.getByRole("button", { name: /Publish proposal/i }));
  fireEvent.click(mounted.getByRole("button", { name: /Confirm publish/i }));

  fireEvent.click(mounted.getByRole("combobox", { name: "Completed match" }));
  fireEvent.click(await waitFor(() => mounted.getByRole("option", { name: /Match 2/i })));
  await waitFor(() => expect(mounted.getByRole("combobox", { name: "Completed match" }).textContent).toContain("Match 2"));

  await act(async () => {
    resolvePublishM1(
      Response.json({
        versionDigest: version.digest,
        active: "r2",
        generation: 2,
        revisions: [
          { id: "original", label: "Original", sourceDigest: source.sourceDigest, published: false, everPublished: true },
          { id: "r2", label: "Proposal r2", sourceDigest: proposedSourceM1.sourceDigest, published: true, everPublished: true },
        ],
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  // Match 1's editions cache received the published response; Match 2's editions cache was NOT overwritten!
  const match1Cache = client.getQueryData<{ active: string; generation: number }>([
    "admin",
    "op-1",
    "puzzler-editions",
    "game-1",
  ]);
  const match2Cache = client.getQueryData<{ active: string; generation: number }>([
    "admin",
    "op-1",
    "puzzler-editions",
    "game-2",
  ]);
  expect(match1Cache?.active).toBe("r2");
  expect(match2Cache?.active).toBe("original");

  // Deferred edit submission on Match 2 followed by switching to a different version must NOT push a stale route!
  const routerCountBefore = routerCalls.length;
  const composerM2 = mounted.container.querySelector("textarea")!;
  fireEvent.focus(composerM2);
  fireEvent.input(composerM2, { target: { value: "Slow edit on match 2" } });
  fireEvent.click(mounted.getByRole("button", { name: /Update presentation/i }));
  await waitFor(() => expect(postedEdits).toHaveLength(2));

  const version3: PuzzlerVersion = { ...version, digest: "sha256:" + "9".repeat(64), version: 3 };
  mounted.rerender(
    <QueryClientProvider client={client}>
      <AdminSessionProvider scope="op-1">
        <PuzzlerPresentationStudio key={version3.digest} slug="poisoned-chalice" version={version3} matches={[]} builds={[]} />
      </AdminSessionProvider>
    </QueryClientProvider>,
  );

  await act(async () => {
    resolveEditM2(Response.json({ id: "edit-stale-m2", stage: "authoring" }, { status: 201 }));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(routerCalls.length).toBe(routerCountBefore);
});

test("F-012: pending reference image upload success or failure started on Match 1 cannot leak into Match 2", async () => {
  const match2: PuzzlerRecordingSummary = { ...match, gameId: "game-2", name: "Match 2" };
  const sourceM2: PuzzlerSource = { ...source, gameId: "game-2", sourceDigest: "sha256:" + "8".repeat(64) };
  const uploadResolvers: Array<{ resolve: (res: Response) => void; reject: (err: Error) => void }> = [];
  const submittedBodies: Array<Record<string, unknown>> = [];

  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/matches/game-1/presentation-revisions")) {
      return Response.json({
        versionDigest: version.digest,
        active: "original",
        generation: 1,
        revisions: [{ id: "original", label: "Original", sourceDigest: source.sourceDigest, published: true, everPublished: true }],
      });
    }
    if (url.includes("/matches/game-2/presentation-revisions")) {
      return Response.json({
        versionDigest: version.digest,
        active: "original",
        generation: 1,
        revisions: [{ id: "original", label: "Original", sourceDigest: sourceM2.sourceDigest, published: true, everPublished: true }],
      });
    }
    if (url.includes("/api/puzzler/game-1/source")) return Response.json(source);
    if (url.includes("/api/puzzler/game-2/source")) return Response.json(sourceM2);
    if (url.includes("/attachments") && init?.method === "POST") {
      return new Promise<Response>((resolve, reject) => {
        uploadResolvers.push({ resolve, reject });
      });
    }
    if (url.includes("/presentation-edit") && init?.method === "POST") {
      submittedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ id: "edit-m2-clean", stage: "authoring" }, { status: 201 });
    }
    if (url.includes("/builds")) {
      const list: PuzzlerBuildList = {
        available: true,
        model: "openai:gpt-6.3-astra",
        builds: [],
        eligibleModels: [],
        defaultModels: { planning: "", engine: "", rendering: "", validator: "" },
      };
      return Response.json(list);
    }
    return Response.json({});
  }, { preconnect: originalFetch.preconnect }) as typeof fetch;

  const mounted = render(
    <QueryClientProvider client={client}>
      <AdminSessionProvider scope="op-1">
        <PuzzlerPresentationStudio slug="poisoned-chalice" version={version} matches={[match, match2]} builds={[]} />
      </AdminSessionProvider>
    </QueryClientProvider>,
  );

  await waitFor(() => expect(mounted.getByRole("button", { name: /Annotate & mark up/i })).toBeDefined());
  const fileInput = mounted.container.querySelector('input[type="file"]') as HTMLInputElement;
  expect(fileInput).toBeTruthy();

  // Start TWO deferred uploads on Match 1 (one will succeed, one will reject after switching to Match 2).
  const fileA = new File([new Uint8Array([137, 80, 78, 71])], "match1-ref-ok.png", { type: "image/png" });
  const fileB = new File([new Uint8Array([137, 80, 78, 71])], "match1-ref-fail.png", { type: "image/png" });
  fireEvent.change(fileInput, { target: { files: [fileA] } });
  fireEvent.change(fileInput, { target: { files: [fileB] } });
  await waitFor(() => expect(uploadResolvers).toHaveLength(2));

  // Switch to Match 2 BEFORE either upload settles.
  fireEvent.click(mounted.getByRole("combobox", { name: "Completed match" }));
  fireEvent.click(await waitFor(() => mounted.getByRole("option", { name: /Match 2/i })));
  await waitFor(() => expect(mounted.getByRole("combobox", { name: "Completed match" }).textContent).toContain("Match 2"));

  // Settle Match 1's upload #1 (success) and upload #2 (failure).
  await act(async () => {
    uploadResolvers[0]!.resolve(Response.json({ token: "tok-match1-stale", sha256: "sha256:" + "1".repeat(64) }));
    uploadResolvers[1]!.reject(new Error("Match 1 upload failed"));
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  // Match 2's composer MUST NOT receive Match 1's reference pill or Match 1's upload error!
  expect(mounted.queryByText("match1-ref-ok.png")).toBeNull();
  expect(mounted.queryByRole("alert")).toBeNull();

  const composer = mounted.container.querySelector("textarea")!;
  fireEvent.focus(composer);
  fireEvent.input(composer, { target: { value: "Clean edit for match 2 only" } });
  fireEvent.click(mounted.getByRole("button", { name: /Update presentation/i }));
  await waitFor(() => expect(submittedBodies).toHaveLength(1));
  expect(submittedBodies[0]).toMatchObject({ gameId: "game-2" });
  expect(submittedBodies[0]!.referenceImages).toBeUndefined();

  // F-014: Pressing Enter while a reference image upload is pending on Match 2 MUST NOT submit early;
  // once the upload finishes, pressing Enter submits the edit INCLUDING the completed attachment.
  const fileM2 = new File([new Uint8Array([137, 80, 78, 71])], "match2-ref.png", { type: "image/png" });
  fireEvent.change(fileInput, { target: { files: [fileM2] } });
  await waitFor(() => expect(uploadResolvers).toHaveLength(3));

  fireEvent.focus(composer);
  fireEvent.input(composer, { target: { value: "Use this Match 2 reference image." } });
  fireEvent.keyDown(composer, { key: "Enter", shiftKey: false });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(submittedBodies).toHaveLength(1);

  await act(async () => {
    uploadResolvers[2]!.resolve(Response.json({ token: "tok-match2-ready", sha256: "sha256:" + "2".repeat(64) }));
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  await waitFor(() => expect(mounted.getByText("match2-ref.png")).toBeDefined());

  fireEvent.keyDown(composer, { key: "Enter", shiftKey: false });
  await waitFor(() => expect(submittedBodies).toHaveLength(2));
  expect(submittedBodies[1]).toMatchObject({
    gameId: "game-2",
    generalFeedback: "Use this Match 2 reference image.",
    referenceImages: [{ label: "match2-ref.png", token: "tok-match2-ready" }],
  });
});
