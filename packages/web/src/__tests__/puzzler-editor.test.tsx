import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { AdminSessionProvider } from "@/app/admin/admin-session";
import { setApiBase } from "@/lib/api";
import type { PuzzlerBuildList, PuzzlerRecordingSummary, PuzzlerSource, PuzzlerVersion } from "@/lib/puzzler-api";
import { PuzzlerPresentationStudio } from "@/components/games/puzzler/puzzler-presentation-studio";

const routerCalls: string[] = [];
let mockSearchParams = new URLSearchParams();

mock.module("next/navigation", () => ({
  useRouter: () => ({ push: (href: string) => { routerCalls.push(href); }, replace: (href: string) => { routerCalls.push(href); } }),
  useSearchParams: () => mockSearchParams,
  usePathname: () => "/admin/puzzler/games/poisoned-chalice/presentation",
}));

const globals = [
  "window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node",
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

test("PuzzlerPresentationStudio lets dropdown override initial ?match= param and binds edit requests to displayed revision when comparing Published", async () => {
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

  // Comparison bar appears for proposal r1; switch view to Published and submit -> must bind baseRevision: "original" with published sourceDigest!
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

  // Switching match dropdown to Match 2 must stick rather than reverting to ?match=game-1!
  fireEvent.click(mounted.getByRole("combobox", { name: "Completed match" }));
  const match2Option = await waitFor(() => mounted.getByRole("option", { name: /Match 2/i }));
  fireEvent.click(match2Option);
  await waitFor(() => expect(mounted.getByRole("combobox", { name: "Completed match" }).textContent).toContain("Match 2"));

  // Switching to a new package version resets stale match/revision selections cleanly.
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
