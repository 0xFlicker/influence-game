import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import {
  selectProductionMoments,
  type ProductionCatalog,
  type ProductionMoment,
  type ProductionRecipe,
  type ProductionTags,
} from "@influence/engine/production-moments";
import type { StudioTaskQueueResponse } from "@influence/engine/production-studio-contracts";
import { renderStateLabels } from "../lib/render-jobs";
import {
  STUDIO_TASKS_POLL_MS,
  buildStudioTasksUrl,
  fetchStudioTasks,
  formatStudioTaskProgress,
  studioTasksRefetchInterval,
  submitBulkMomentAnnotations,
} from "../lib/production-studio-tasks";
import {
  applyBulkRecipeInclusion,
  buildChapterTree,
  toggleRecipeBeatInclusion,
  toggleRecipeChapterScope,
  toggleRecipeExcludeLabel,
} from "../app/admin/production/studio-chapters";
import { StudioCutRules, initialRecipe, recipeSummary } from "../app/admin/production/studio-cut-rules";
import { StudioTaskDrawer, useStudioTaskQueue } from "../app/admin/production/studio-task-drawer";
import { StudioBeatBrowser } from "../app/admin/production/studio-beat-browser";
import { AdminSessionProvider } from "../app/admin/admin-session";
import type { PresentationMoment } from "../lib/replay-export/presentation";
import { useRef } from "react";

const globals = ["window", "document", "navigator", "localStorage", "Element", "HTMLElement", "Node", "Event"] as const;
const savedGlobals = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let dom: Window;

beforeEach(() => {
  dom = new Window({ url: "http://localhost" });
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? dom : dom[key] });
  }
});

afterEach(async () => {
  await act(async () => cleanup());
  dom.close();
  for (const key of globals) {
    const desc = savedGlobals.get(key);
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function makeCatalog(): ProductionCatalog {
  const moments: ProductionMoment[] = [
    {
      id: "m-r1-speech",
      sourceKey: "s1",
      source: { kind: "influence-transcript", transcriptId: "t1" },
      part: { kind: "speech" },
      kind: "speech",
      order: { anchor: 1, offset: 0 },
      semanticOrder: 0,
      actorId: "p1",
      chapter: { unit: "round", index: 1, phase: "LOBBY", label: "Round 1 · Lobby" },
      defaultIncluded: true,
    },
    {
      id: "m-r1-think",
      sourceKey: "s2",
      source: { kind: "influence-transcript", transcriptId: "t1" },
      part: { kind: "thinking", actorId: "p1" },
      kind: "thinking",
      order: { anchor: 1, offset: 1 },
      semanticOrder: 1,
      actorId: "p1",
      chapter: { unit: "round", index: 1, phase: "LOBBY", label: "Round 1 · Lobby" },
      defaultIncluded: true,
    },
    {
      id: "m-r2-diary",
      sourceKey: "s3",
      source: { kind: "influence-transcript", transcriptId: "t2" },
      part: { kind: "speech" },
      kind: "speech",
      order: { anchor: 2, offset: 0 },
      semanticOrder: 0,
      actorId: "p2",
      chapter: { unit: "round", index: 2, phase: "DIARY_ROOM", label: "Round 2 · Diary Room" },
      defaultIncluded: true,
    },
    {
      id: "m-r2-speech",
      sourceKey: "s4",
      source: { kind: "influence-transcript", transcriptId: "t3" },
      part: { kind: "speech" },
      kind: "speech",
      order: { anchor: 3, offset: 0 },
      semanticOrder: 0,
      actorId: "p2",
      chapter: { unit: "round", index: 2, phase: "MINGLE", roomId: "room-a", label: "Round 2 · Mingle · Room A" },
      defaultIncluded: true,
    },
  ];
  return { gameId: "g1", gameKind: "influence", audience: "public", moments };
}

describe("Phase 1 Unified Neon Studio Deck", () => {
  test("renderStateLabels includes preparing state", () => {
    expect(renderStateLabels.preparing).toBe("Preparing");
  });

  test("Aurora auto-pause safe task polling disables polling when active === 0 and polls at 4s when active > 0", () => {
    expect(studioTasksRefetchInterval(undefined)).toBe(false);
    const idle: StudioTaskQueueResponse = {
      tasks: [],
      summary: { active: 0, failed: 2, needsReconciliation: 1, succeeded: 5 },
      stalePins: { visualsBehind: false, audioBehind: false },
    };
    expect(studioTasksRefetchInterval(idle)).toBe(false);

    const active: StudioTaskQueueResponse = {
      ...idle,
      summary: { active: 1, failed: 0, needsReconciliation: 0, succeeded: 5 },
    };
    expect(studioTasksRefetchInterval(active)).toBe(STUDIO_TASKS_POLL_MS);
    expect(STUDIO_TASKS_POLL_MS).toBe(4000);
  });

  test("buildStudioTasksUrl, fetchStudioTasks, and submitBulkMomentAnnotations validate & decode strict contracts", async () => {
    const url = buildStudioTasksUrl({
      gameId: "game-1",
      status: "active",
      kind: "audio_track",
      limit: 20,
      visualPublishedCutoff: "2026-12-13T10:00:00.000Z",
      audioUpdatedCutoff: "2026-12-13T10:05:00.000Z",
    });
    expect(url).toContain("/api/admin/production/tasks?");
    expect(url).toContain("gameId=game-1");
    expect(url).toContain("status=active");
    expect(url).toContain("kind=audio_track");
    expect(url).toContain("visualPublishedCutoff=");
    expect(url).toContain("audioUpdatedCutoff=");

    const payload: StudioTaskQueueResponse = {
      tasks: [
        {
          id: "t-audio-1",
          kind: "audio_track",
          gameId: "game-1",
          status: "running",
          target: { trackId: "tr-1", label: "Omniscient track" },
          progress: { completed: 42, total: 128, pct: 33, step: "synthesizing" },
          costUsd: 0.42,
          budgetUsd: 2.0,
          failure: null,
          retryable: false,
          cancellable: false,
          createdAt: "2026-12-13T10:00:00.000Z",
          updatedAt: "2026-12-13T10:02:00.000Z",
        },
      ],
      summary: { active: 1, failed: 0, needsReconciliation: 0, succeeded: 0 },
      stalePins: { visualsBehind: true, audioBehind: false, latestVisualPublishedAt: "2026-12-13T10:01:00.000Z" },
    };

    const decoded = await fetchStudioTasks(async () => payload as never, { gameId: "game-1" });
    expect(decoded.summary.active).toBe(1);
    expect(decoded.stalePins.visualsBehind).toBe(true);
    expect(formatStudioTaskProgress(decoded.tasks[0]!)).toBe("42/128 clips · 33% · synthesizing");

    let executedUrl = "";
    let executedBody: Record<string, unknown> = {};
    const bulkRes = await submitBulkMomentAnnotations(
      async (_key, targetUrl, body) => {
        executedUrl = targetUrl;
        executedBody = body;
        return {
          annotations: [{ momentId: "m-r1-speech", tags: { "label.smart": "true" }, revision: 2 }],
          updatedCount: 1,
        } as never;
      },
      "game-1",
      {
        snapshot: { sourceHash: "sha256:test" },
        audience: "public",
        thinking: true,
        momentIds: ["m-r1-speech"],
        addTags: { "label.smart": "true" },
        expectedRevisions: { "m-r1-speech": 1 },
      },
    );
    expect(executedUrl).toBe("/api/admin/production/games/game-1/annotations/bulk");
    expect(executedBody.momentIds).toEqual(["m-r1-speech"]);
    expect(bulkRes?.updatedCount).toBe(1);
  });

  test("compositional & subtractive cut rules support scopes, diary, excludeLabels, includeIds, excludeIds, and hard thinking gate", () => {
    const catalog = makeCatalog();
    const annotations: Record<string, ProductionTags> = {
      "m-r1-speech": { "label.mistake": "true" },
      "m-r2-diary": { "label.smart": "true" },
    };

    // Start from initial recipe (curated Diary Room answer is speech with DIARY_ROOM chapter)
    let recipe = initialRecipe(true);
    expect(selectProductionMoments(catalog, recipe, annotations).map((m) => m.id)).toEqual([
      "m-r1-speech",
      "m-r2-diary",
      "m-r2-speech",
    ]);

    // Scope to Round 2
    recipe = toggleRecipeChapterScope(recipe, { unit: "round", index: 2 });
    expect(selectProductionMoments(catalog, recipe, annotations).map((m) => m.id)).toEqual([
      "m-r2-diary",
      "m-r2-speech",
    ]);
    expect(recipeSummary(recipe)).toContain("1 chapter scoped");

    // Scope specifically to Round 2 Diary Room
    recipe = toggleRecipeChapterScope(initialRecipe(true), { unit: "round", index: 2, phase: "DIARY_ROOM" });
    expect(selectProductionMoments(catalog, recipe, annotations).map((m) => m.id)).toEqual([
      "m-r2-diary",
    ]);

    // Clear scope, test subtractive excludeLabels ("mistake" removes m-r1-speech)
    recipe = toggleRecipeChapterScope(recipe, { unit: "round", index: 2, phase: "DIARY_ROOM" });
    recipe = toggleRecipeExcludeLabel(recipe, "mistake");
    expect(selectProductionMoments(catalog, recipe, annotations).map((m) => m.id)).toEqual([
      "m-r2-diary",
      "m-r2-speech",
    ]);
    expect(recipeSummary(recipe)).toContain("Excluding Mistake");

    // Explicit include overrides excludeLabels; explicit exclude wins over everything
    recipe = toggleRecipeBeatInclusion(recipe, catalog, annotations, "m-r1-speech", false);
    expect(recipe.includeIds).toEqual(["m-r1-speech"]);
    expect(selectProductionMoments(catalog, recipe, annotations).map((m) => m.id)).toContain("m-r1-speech");

    recipe = toggleRecipeBeatInclusion(recipe, catalog, annotations, "m-r2-speech", true);
    expect(recipe.excludeIds).toEqual(["m-r2-speech"]);
    expect(selectProductionMoments(catalog, recipe, annotations).map((m) => m.id)).not.toContain("m-r2-speech");

    // Toggling m-r2-speech back in removes it cleanly from excludeIds without polluting includeIds
    recipe = toggleRecipeBeatInclusion(recipe, catalog, annotations, "m-r2-speech", false);
    expect(recipe.excludeIds).toBeUndefined();
    expect(recipe.includeIds).toEqual(["m-r1-speech"]);

    // Hard privacy gate: thinking: false rejects including thinking beats via bulk inclusion
    const noThinking: ProductionRecipe = { ...initialRecipe(false), base: "empty", policies: { speech: { mode: "none" } } };
    const afterBulk = applyBulkRecipeInclusion(noThinking, catalog, annotations, ["m-r1-think", "m-r2-diary"], true);
    expect(afterBulk.includeIds).toEqual(["m-r2-diary"]);

    // Chapter tree counts
    const tree = buildChapterTree(catalog.moments, new Set(["m-r1-speech", "m-r2-diary"]));
    expect(tree).toHaveLength(2);
    expect(tree[0]!.label).toBe("Round 1");
    expect(tree[0]!.includedCount).toBe(1);
    expect(tree[0]!.totalCount).toBe(2);
    expect(tree[1]!.leaves).toHaveLength(2);
  });

  test("StudioCutRules renders Diary Room curation trigger, Exclude by label, Chapter scope chips, and Per-beat overrides", () => {
    let latest: ProductionRecipe = {
      ...initialRecipe(true),
      scopes: [{ unit: "round", index: 2, phase: "MINGLE" }],
      excludeLabels: ["mistake"],
      includeIds: ["m-r2-diary"],
      excludeIds: ["m-r1-speech"],
    };
    let diaryOpened = 0;
    const view = render(
      <StudioCutRules
        recipe={latest}
        onChange={(next) => { latest = next; }}
        kinds={["thinking", "speech", "scene", "opening", "result"]}
        availableScopes={[{ scope: { unit: "round", index: 2, phase: "MINGLE" }, label: "Round 2 · Mingle" }]}
        onOpenDiaryCuration={() => { diaryOpened++; }}
      />,
    );
    expect(view.getByText("Diary Room highlights")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Open Diary Room curation" }));
    expect(diaryOpened).toBe(1);
    expect(view.getByText("Round 2 · Mingle")).toBeTruthy();
    expect(view.getByText("+1 pinned")).toBeTruthy();
    expect(view.getByText("−1 excluded")).toBeTruthy();
    fireEvent.click(view.getByRole("checkbox", { name: "Exclude beats marked Aggressive" }));
    expect(latest.excludeLabels).toEqual(["mistake", "aggressive"]);
    fireEvent.click(view.getByRole("button", { name: "Clear pinned" }));
    expect(latest.includeIds).toBeUndefined();
  });

  test("StudioTaskDrawer renders clip progress, Stale Pins banner, and stays idle when summary.active === 0", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const originalFetch = globalThis.fetch;
    let reads = 0;
    const idlePayload: StudioTaskQueueResponse = {
      tasks: [
        {
          id: "task-1",
          kind: "audio_track",
          gameId: "g1",
          status: "succeeded",
          target: { trackId: "tr-1", label: "Public voices" },
          progress: { completed: 80, total: 80, pct: 100, step: "published" },
          costUsd: 0.72,
          budgetUsd: 1.5,
          failure: null,
          retryable: false,
          cancellable: false,
          createdAt: "2026-12-13T10:00:00.000Z",
          updatedAt: "2026-12-13T10:03:00.000Z",
        },
      ],
      summary: { active: 0, failed: 0, needsReconciliation: 0, succeeded: 1 },
      stalePins: { visualsBehind: true, audioBehind: false, latestVisualPublishedAt: "2026-12-13T10:04:00.000Z" },
    };

    globalThis.fetch = Object.assign(async () => {
      reads++;
      return Response.json(idlePayload);
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;

    let refreshedPins = 0;
    function Harness() {
      const q = useStudioTaskQueue({ gameId: "g1" }, true);
      return (
        <StudioTaskDrawer
          open
          gameId="g1"
          data={q.data}
          isFetching={q.isFetching}
          error={q.error}
          refreshingPins={false}
          onRefreshQueue={() => q.refetch()}
          onRefreshPins={async () => { refreshedPins++; }}
          onClose={() => {}}
        />
      );
    }

    try {
      const view = render(
        <QueryClientProvider client={client}>
          <AdminSessionProvider scope="test">
            <Harness />
          </AdminSessionProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => expect(view.getByText("80/80 clips · 100% · published")).toBeTruthy());
      expect(view.getByText("Idle · live polling paused")).toBeTruthy();
      expect(view.getByText("New published media ready")).toBeTruthy();
      fireEvent.click(view.getByRole("button", { name: "Refresh Studio pins" }));
      expect(refreshedPins).toBe(1);
      expect(reads).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
      client.clear();
    }
  });

  test("StudioBeatBrowser virtualizes 450 beats cleanly and supports multi-select bulk actions", async () => {
    const moments: ProductionMoment[] = Array.from({ length: 450 }, (_, idx) => ({
      id: `beat-${idx}`,
      sourceKey: `sk-${idx}`,
      source: { kind: "influence-transcript", transcriptId: `tr-${idx}` },
      part: { kind: "speech" },
      kind: "speech",
      order: { anchor: idx + 1, offset: 0 },
      semanticOrder: 0,
      actorId: `p${(idx % 4) + 1}`,
      chapter: {
        unit: "round",
        index: Math.floor(idx / 90) + 1,
        phase: idx % 5 === 0 ? "DIARY_ROOM" : "MINGLE",
        label: `Round ${Math.floor(idx / 90) + 1} · ${idx % 5 === 0 ? "Diary" : "Mingle"}`,
      },
      defaultIncluded: idx % 5 !== 0,
    }));
    const includedSet = new Set(moments.filter((m) => m.defaultIncluded).map((m) => m.id));
    const presentationById = new Map<string, PresentationMoment>();
    const timingById = new Map(moments.map((m, idx) => [m.id, { startFrame: idx * 30, endFrame: (idx + 1) * 30 }]));
    const toggled: string[] = [];
    const bulkIncluded: string[][] = [];
    const bulkTagged: Array<{ ids: readonly string[]; label: string }> = [];

    function BrowserHarness() {
      const searchRef = useRef<HTMLInputElement>(null);
      return (
        <StudioBeatBrowser
          view="source"
          audience="public"
          thinking
          moments={moments}
          presentationById={presentationById}
          timingById={timingById}
          annotations={{}}
          includedSet={includedSet}
          recipe={initialRecipe(true)}
          selectionError={null}
          cutDurationFrames={360 * 30}
          fps={30}
          activeId="beat-0"
          inspectedId="beat-0"
          following={false}
          search=""
          onSearchChange={() => {}}
          searchInputRef={searchRef}
          characterShortcuts
          bulkBusy={false}
          onInspectMoment={() => {}}
          onSeekMoment={() => {}}
          onToggleBeatInclusion={(id) => toggled.push(id)}
          onToggleChapterScope={() => {}}
          onScopeToChapters={() => {}}
          onBulkInclusion={(ids) => bulkIncluded.push([...ids])}
          onBulkTag={async (ids, label) => { bulkTagged.push({ ids, label }); }}
          onChangeView={() => {}}
          onOpenAudienceSettings={() => {}}
        />
      );
    }

    const view = render(<BrowserHarness />);
    // Virtualization: out of 450 beats, only a small window (~17-25 rows) should mount in the DOM!
    const mountedRows = view.container.querySelectorAll("[data-moment-id]");
    expect(mountedRows.length).toBeGreaterThan(5);
    expect(mountedRows.length).toBeLessThan(40);

    // 1-click Exclude toggle on row 1
    const firstRow = mountedRows[0]!;
    fireEvent.click(firstRow.querySelector('button[aria-label="Include beat in cut"], button[aria-label="Exclude beat from cut"]')!);
    expect(toggled).toEqual(["beat-0"]);

    // Multi-select checkboxes reveal floating Bulk Action Bar
    const checkboxes = view.container.querySelectorAll<HTMLInputElement>('[data-moment-id] input[type="checkbox"]');
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);
    expect(view.getByText("2 selected")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "+Smart" }));
    expect(bulkTagged).toEqual([{ ids: ["beat-0", "beat-1"], label: "smart" }]);

    fireEvent.click(view.getByRole("button", { name: "Include" }));
    expect(bulkIncluded).toEqual([["beat-0", "beat-1"]]);
  });

  test("StudioTaskDrawer Retry on failed render_export fetches executionId via GET /api/admin/renders/:id before POST /retry", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const failedRenderQueue: StudioTaskQueueResponse = {
      tasks: [
        {
          id: "render-task-9",
          kind: "render_export",
          gameId: "g1",
          status: "failed",
          target: { jobId: "job-uuid-123", workload: "studio-export", label: "Studio export" },
          progress: { completed: 0, total: 100, pct: 0, step: "failed" },
          costUsd: null,
          budgetUsd: null,
          failure: "worker_failed",
          retryable: true,
          cancellable: false,
          createdAt: "2026-12-13T10:00:00.000Z",
          updatedAt: "2026-12-13T10:05:00.000Z",
        },
      ],
      summary: { active: 0, failed: 1, needsReconciliation: 0, succeeded: 0 },
      stalePins: { visualsBehind: false, audioBehind: false },
    };

    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, ...(init?.body ? { body: String(init.body) } : {}) });
      if (url.endsWith("/api/admin/renders/job-uuid-123") && method === "GET") {
        return Response.json({ id: "job-uuid-123", executionId: "exec-uuid-456", state: "failed" });
      }
      if (url.endsWith("/api/admin/renders/job-uuid-123/retry") && method === "POST") {
        return Response.json({ id: "job-uuid-123", executionId: "exec-uuid-789", state: "queued" });
      }
      return Response.json(failedRenderQueue);
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;

    let refreshCount = 0;
    try {
      const view = render(
        <QueryClientProvider client={client}>
          <AdminSessionProvider scope="retry-test">
            <StudioTaskDrawer
              open
              gameId="g1"
              data={failedRenderQueue}
              isFetching={false}
              error={null}
              refreshingPins={false}
              onRefreshQueue={async () => { refreshCount++; }}
              onRefreshPins={async () => {}}
              onClose={() => {}}
            />
          </AdminSessionProvider>
        </QueryClientProvider>,
      );

      fireEvent.click(view.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(refreshCount).toBe(1));

      expect(calls).toEqual([
        { url: "/api/admin/renders/job-uuid-123", method: "GET" },
        {
          url: "/api/admin/renders/job-uuid-123/retry",
          method: "POST",
          body: JSON.stringify({ executionId: "exec-uuid-456" }),
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
      client.clear();
    }
  });

  test("StudioBeatBrowser collapses Macro Chapter Map by default on narrow viewports (<=700px)", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes("700px"),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    const moments: ProductionMoment[] = [
      {
        id: "m1",
        sourceKey: "sk-1",
        source: { kind: "influence-transcript", transcriptId: "tr-1" },
        part: { kind: "speech" },
        kind: "speech",
        order: { anchor: 1, offset: 0 },
        semanticOrder: 0,
        actorId: "p1",
        chapter: { unit: "round", index: 1, phase: "MINGLE", label: "Round 1 · Mingle" },
        defaultIncluded: true,
      },
    ];
    function NarrowHarness() {
      const searchRef = useRef<HTMLInputElement>(null);
      return (
        <StudioBeatBrowser
          view="source"
          audience="public"
          thinking
          moments={moments}
          presentationById={new Map<string, PresentationMoment>()}
          timingById={new Map([["m1", { startFrame: 0, endFrame: 30 }]])}
          annotations={{}}
          includedSet={new Set(["m1"])}
          recipe={initialRecipe(true)}
          selectionError={null}
          cutDurationFrames={30}
          fps={30}
          activeId="m1"
          inspectedId="m1"
          following={false}
          search=""
          onSearchChange={() => {}}
          searchInputRef={searchRef}
          characterShortcuts
          bulkBusy={false}
          onInspectMoment={() => {}}
          onSeekMoment={() => {}}
          onToggleBeatInclusion={() => {}}
          onToggleChapterScope={() => {}}
          onScopeToChapters={() => {}}
          onBulkInclusion={() => {}}
          onBulkTag={async () => {}}
          onChangeView={() => {}}
          onOpenAudienceSettings={() => {}}
        />
      );
    }
    try {
      const view = render(<NarrowHarness />);
      const toggle = view.getByRole("button", { name: /Chapters/ });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(view.queryByRole("region", { name: "Macro chapter map" })).toBeNull();
      expect(view.container.querySelector('[data-moment-id="m1"]')).toBeTruthy();

      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(view.getByRole("region", { name: "Macro chapter map" })).toBeTruthy();
    } finally {
      Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
    }
  });
});
