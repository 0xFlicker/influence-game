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
  invalidateStudioTasks,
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
import {
  matchCursorScene,
  resolveSceneRef,
  resolveSceneStatus,
  staticRoomPlateUrl,
  type CursorSceneContext,
  type SceneSummary,
} from "../app/admin/production/production-scenes";
import {
  StudioWorkspaceLayout,
  studioAspectRatio,
  studioGeometry,
} from "../app/admin/production/studio-workspace-layout";
import { HouseSpeechFrame } from "../components/watch/house-speech-frame";
import { useMissingProductionScene } from "../app/admin/production-recovery-tools";
import { AdminSessionProvider } from "../app/admin/admin-session";
import type { PresentationMoment } from "../lib/replay-export/presentation";
import { useRef, useState } from "react";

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

  test("StudioBeatBrowser multi-select preserves selection after bulk actions, supports Shift-range and Cmd/Ctrl-toggle, and clears on plain click", () => {
    const moments: ProductionMoment[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `beat-${idx}`,
      sourceKey: `sk-${idx}`,
      source: { kind: "influence-transcript", transcriptId: `tr-${idx}` },
      part: { kind: "speech" },
      kind: "speech",
      order: { anchor: idx + 1, offset: 0 },
      semanticOrder: 0,
      actorId: `p${(idx % 3) + 1}`,
      chapter: { unit: "round", index: 1, phase: "MINGLE", label: "Round 1 · Mingle" },
      defaultIncluded: true,
    }));
    const inspected: string[] = [];
    const includedCalls: Array<{ ids: readonly string[]; include: boolean }> = [];
    const scopedCalls: number[] = [];
    let latestListed: readonly string[] = [];

    function ControlledBrowser() {
      const searchRef = useRef<HTMLInputElement>(null);
      const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
      const [inspectedId, setInspectedId] = useState("beat-1");
      return (
        <StudioBeatBrowser
          view="source"
          audience="public"
          thinking
          moments={moments}
          presentationById={new Map<string, PresentationMoment>()}
          timingById={new Map(moments.map((m, idx) => [m.id, { startFrame: idx * 30, endFrame: (idx + 1) * 30 }]))}
          annotations={{}}
          includedSet={new Set(moments.map((m) => m.id))}
          recipe={initialRecipe(true)}
          selectionError={null}
          cutDurationFrames={240}
          fps={30}
          activeId={inspectedId}
          inspectedId={inspectedId}
          following={false}
          search=""
          onSearchChange={() => {}}
          searchInputRef={searchRef}
          characterShortcuts
          bulkBusy={false}
          selectedMomentIds={selected}
          onSelectedMomentIdsChange={setSelected}
          onListedMomentIdsChange={(ids) => {
            latestListed = ids;
          }}
          onInspectMoment={(id) => {
            inspected.push(id);
            setInspectedId(id);
          }}
          onSeekMoment={() => {}}
          onToggleBeatInclusion={() => {}}
          onToggleChapterScope={() => {}}
          onScopeToChapters={(scopes) => {
            scopedCalls.push(scopes.length);
          }}
          onBulkInclusion={(ids, include) => {
            includedCalls.push({ ids: [...ids], include });
          }}
          onBulkTag={async () => {}}
          onChangeView={() => {}}
          onOpenAudienceSettings={() => {}}
        />
      );
    }

    const view = render(<ControlledBrowser />);
    expect(latestListed).toEqual(moments.map((m) => m.id));

    const rowButton = (id: string) =>
      view.container.querySelector<HTMLButtonElement>(`[data-moment-id="${id}"] > button:first-child`)!;

    // Shift+click without prior click anchors from currently inspected beat (beat-1 -> beat-4)
    fireEvent.click(rowButton("beat-4"), { shiftKey: true });
    expect(view.getByText("4 selected")).toBeTruthy();

    // Cmd/Ctrl+click toggles an individual beat without clearing the existing range
    fireEvent.click(rowButton("beat-6"), { metaKey: true });
    expect(view.getByText("5 selected")).toBeTruthy();
    fireEvent.click(rowButton("beat-6"), { ctrlKey: true });
    expect(view.getByText("4 selected")).toBeTruthy();

    // Bulk Exclude, Include, and Scope KEEP multi-select active!
    fireEvent.click(view.getByRole("button", { name: "Exclude" }));
    expect(includedCalls[0]).toEqual({ ids: ["beat-1", "beat-2", "beat-3", "beat-4"], include: false });
    expect(view.getByText("4 selected")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Include" }));
    expect(includedCalls[1]).toEqual({ ids: ["beat-1", "beat-2", "beat-3", "beat-4"], include: true });
    expect(view.getByText("4 selected")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: /Scope \(1\)/ }));
    expect(scopedCalls).toEqual([1]);
    expect(view.getByText("4 selected")).toBeTruthy();

    // Plain click on a beat row clears multi-select, sets new range anchor, and inspects/seeks that beat
    fireEvent.click(rowButton("beat-2"));
    expect(inspected).toEqual(["beat-2"]);
    expect(view.queryByRole("region", { name: "Bulk beat actions" })).toBeNull();

    // Next Shift+click uses the plain-clicked beat-2 as anchor (beat-2..beat-5)
    fireEvent.click(rowButton("beat-5"), { shiftKey: true });
    expect(view.getByText("4 selected")).toBeTruthy();
  });

  test("invalidateStudioTasks targets matching scope/game tasks and StudioTaskDrawer visual cards jump on click", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidated: string[] = [];
    const originalInvalidate = client.invalidateQueries.bind(client);
    client.setQueryData(["admin", "scope-a", "/api/admin/production/tasks?gameId=g1"], { tasks: [] });
    client.setQueryData(["admin", "scope-a", "/api/admin/production/tasks?gameId=g2"], { tasks: [] });
    client.setQueryData(["admin", "scope-a", "/api/admin/production/tasks"], { tasks: [] });
    client.setQueryData(["admin", "scope-b", "/api/admin/production/tasks?gameId=g1"], { tasks: [] });

    await invalidateStudioTasks(
      {
        invalidateQueries: async (filters) => {
          for (const query of client.getQueryCache().getAll()) {
            if (filters?.predicate?.(query)) {
              invalidated.push(`${String(query.queryKey[1])}:${String(query.queryKey[2])}`);
            }
          }
          return originalInvalidate(filters);
        },
      },
      "scope-a",
      "g1",
    );
    expect(invalidated).toEqual([
      "scope-a:/api/admin/production/tasks?gameId=g1",
      "scope-a:/api/admin/production/tasks",
    ]);

    const jumped: Array<string | undefined> = [];
    const visualQueue: StudioTaskQueueResponse = {
      tasks: [
        {
          id: "visual:job-1",
          kind: "visual_scene",
          gameId: "g1",
          status: "running",
          target: { sceneKey: "scene-uuid-42", jobId: "job-1", label: "Scene mingle-2 (#12 v1)" },
          progress: { completed: 0, total: 1, pct: 40, step: "rendering" },
          costUsd: null,
          budgetUsd: null,
          failure: null,
          retryable: false,
          cancellable: false,
          createdAt: "2026-12-13T10:00:00.000Z",
          updatedAt: "2026-12-13T10:01:00.000Z",
        },
      ],
      summary: { active: 1, failed: 0, needsReconciliation: 0, succeeded: 0 },
      stalePins: { visualsBehind: false, audioBehind: false },
    };

    const view = render(
      <QueryClientProvider client={client}>
        <AdminSessionProvider scope="scope-a">
          <StudioTaskDrawer
            open
            gameId="g1"
            data={visualQueue}
            isFetching={false}
            error={null}
            refreshingPins={false}
            onRefreshQueue={async () => {}}
            onRefreshPins={async () => {}}
            onClose={() => {}}
            onJumpToVisual={(sceneKey) => jumped.push(sceneKey)}
          />
        </AdminSessionProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(view.getByText("Scene mingle-2 (#12 v1)"));
    expect(jumped).toEqual(["scene-uuid-42"]);
    client.clear();
  });

  test("cursor-locked Visual Inspector matches generated and missing scenes, resolves sceneKey/sceneId refs, and syncs live task status", () => {
    const scenes: SceneSummary[] = [
      {
        key: "key-lobby-r1",
        previewHash: "h1",
        sceneId: "scene-lobby-1",
        roomId: "lobby",
        roomName: "Lobby",
        round: 1,
        boundarySequence: 2,
        afterDialogueSequence: 0,
        participants: [
          { id: "p1", name: "Arden" },
          { id: "p2", name: "Mira" },
        ],
        available: true,
        originalFailed: false,
        latestVersion: 1,
        publishedVersion: 1,
        activeJob: null,
        attention: false,
      },
      {
        key: "key-mingle-2-missing",
        previewHash: "h2",
        sceneId: null,
        roomId: "mingle-2",
        roomName: "Kitchen corner",
        round: 2,
        boundarySequence: 14,
        afterDialogueSequence: 18,
        participants: [
          { id: "p1", name: "Arden" },
          { id: "p3", name: "Soren" },
        ],
        available: false,
        originalFailed: false,
        latestVersion: null,
        publishedVersion: null,
        activeJob: null,
        attention: false,
      },
      {
        key: "key-diary-p2-missing",
        previewHash: "h3",
        sceneId: null,
        roomId: "diary",
        roomName: "Diary Room · Mira",
        round: 2,
        boundarySequence: -2,
        afterDialogueSequence: 0,
        participants: [{ id: "p2", name: "Mira" }],
        available: false,
        originalFailed: false,
        latestVersion: null,
        publishedVersion: null,
        activeJob: null,
        attention: false,
      },
      {
        key: "key-huddle-missing",
        previewHash: "h4",
        sceneId: null,
        roomId: "mingle-5",
        roomName: "Alliance huddle · Iron Pact",
        round: 2,
        boundarySequence: 20,
        afterDialogueSequence: 25,
        participants: [
          { id: "p2", name: "Mira" },
          { id: "p3", name: "Soren" },
        ],
        available: false,
        originalFailed: false,
        latestVersion: null,
        publishedVersion: null,
        activeJob: null,
        attention: false,
      },
    ];

    const emptyCtx: CursorSceneContext = {
      sceneId: null,
      roomId: null,
      roomLabel: null,
      round: null,
      eventSequence: null,
      transcriptSequence: null,
      werewolfCursor: null,
      participantIds: [],
      actorId: null,
      isDiary: false,
      isHuddle: false,
      purpose: null,
    };

    // 1. Exact sceneId match
    expect(matchCursorScene(scenes, { ...emptyCtx, sceneId: "scene-lobby-1" })?.key).toBe("key-lobby-r1");
    // 2. Missing mingle scene matched by roomId + round + sequence + cast
    expect(
      matchCursorScene(scenes, {
        ...emptyCtx,
        roomId: "mingle-2",
        round: 2,
        transcriptSequence: 21,
        participantIds: ["p1", "p3"],
        actorId: "p1",
      })?.key,
    ).toBe("key-mingle-2-missing");
    // 3. Missing diary scene matched by actorId
    expect(
      matchCursorScene(scenes, {
        ...emptyCtx,
        roomId: "diary",
        isDiary: true,
        actorId: "p2",
        participantIds: ["p2"],
      })?.key,
    ).toBe("key-diary-p2-missing");
    // 4. Missing alliance huddle matched by isHuddle + cast
    expect(
      matchCursorScene(scenes, {
        ...emptyCtx,
        roomId: "mingle-5",
        isHuddle: true,
        round: 2,
        transcriptSequence: 27,
        participantIds: ["p2", "p3"],
      })?.key,
    ).toBe("key-huddle-missing");

    // resolveSceneRef accepts both catalog key and sceneId (from Task Drawer)
    expect(resolveSceneRef(scenes, "key-mingle-2-missing")?.key).toBe("key-mingle-2-missing");
    expect(resolveSceneRef(scenes, "scene-lobby-1")?.key).toBe("key-lobby-r1");

    // resolveSceneStatus reflects published, missing, and live rendering task status
    expect(resolveSceneStatus(scenes[0]!, undefined, undefined, undefined, undefined).label).toBe("Published");
    expect(resolveSceneStatus(scenes[1]!, undefined, undefined, undefined, undefined).label).toBe("Missing");
    const liveTask = {
      id: "visual:j2",
      kind: "visual_scene" as const,
      gameId: "g1",
      status: "running" as const,
      target: { sceneKey: "key-mingle-2-missing", jobId: "j2", label: "Kitchen corner" },
      progress: { completed: 0, total: 1, pct: 40, step: "generating_image" },
      costUsd: null,
      budgetUsd: null,
      failure: null,
      retryable: false,
      cancellable: false,
      createdAt: "2026-12-13T10:00:00.000Z",
      updatedAt: "2026-12-13T10:01:00.000Z",
    };
    const activeStatus = resolveSceneStatus(scenes[1]!, undefined, undefined, undefined, liveTask);
    expect(activeStatus.label).toBe("Rendering");
    expect(activeStatus.active).toBe(true);
    expect(activeStatus.step).toBe("generating_image");

    expect(staticRoomPlateUrl("influence", "mingle-2")).toBe("/visual/influence/rooms-v1/mingle-2.jpg");
    expect(staticRoomPlateUrl("werewolf", "lobby", "village")).toBe("/visual/werewolf/rooms-v1/village-hall.webp");
  });

  test("per-scene useMissingProductionScene keys allow concurrent multi-scene queuing without cross-scene blocking", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const originalFetch = globalThis.fetch;
    const queuedKeys: string[] = [];
    let releaseA: ((value: Response) => void) | undefined;

    globalThis.fetch = Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { key?: string };
        queuedKeys.push(body.key ?? "");
        if (body.key === "scene-a") {
          return new Promise<Response>((resolve) => {
            releaseA = resolve;
          });
        }
        return Response.json({ accepted: true, code: "queued" });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    function DualSceneQueue() {
      const a = useMissingProductionScene("g1", async () => {}, "scene-a");
      const b = useMissingProductionScene("g1", async () => {}, "scene-b");
      return (
        <div>
          <button
            type="button"
            disabled={a.operation?.phase === "submitting"}
            onClick={() => void a.render({ key: "scene-a", previewHash: "ha" })}
          >
            Queue A
          </button>
          <button
            type="button"
            disabled={b.operation?.phase === "submitting"}
            onClick={() => void b.render({ key: "scene-b", previewHash: "hb" })}
          >
            Queue B
          </button>
          <span data-testid="phase-a">{a.operation?.phase ?? "idle"}</span>
          <span data-testid="phase-b">{b.operation?.phase ?? "idle"}</span>
        </div>
      );
    }

    try {
      const view = render(
        <QueryClientProvider client={client}>
          <AdminSessionProvider scope="concurrent-visuals">
            <DualSceneQueue />
          </AdminSessionProvider>
        </QueryClientProvider>,
      );

      // Start Scene A (stays in-flight)
      fireEvent.click(view.getByRole("button", { name: "Queue A" }));
      expect(view.getByTestId("phase-a").textContent).toBe("submitting");
      // Scene B MUST remain enabled and queue immediately!
      expect((view.getByRole("button", { name: "Queue B" }) as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(view.getByRole("button", { name: "Queue B" }));
      await waitFor(() => expect(view.getByTestId("phase-b").textContent).toBe("accepted"));
      expect(queuedKeys).toEqual(["scene-a", "scene-b"]);

      await act(async () => releaseA!(Response.json({ accepted: true, code: "queued" })));
      await waitFor(() => expect(view.getByTestId("phase-a").textContent).toBe("accepted"));
    } finally {
      globalThis.fetch = originalFetch;
      client.clear();
    }
  });

  test("shared studioGeometry and studioAspectRatio preserve exact Viewer/Studio/Export dimensions", () => {
    expect(studioGeometry("16:9", 1280)).toEqual({ width: 1280, height: 720 });
    expect(studioGeometry("1:1", 1280)).toEqual({ width: 1280, height: 1280 });
    expect(studioGeometry("9:16", 1280)).toEqual({ width: 720, height: 1280 });
    expect(studioGeometry("9:16", 1920)).toEqual({ width: 1080, height: 1920 });
    expect(studioAspectRatio(1280, 720)).toBe("16:9");
    expect(studioAspectRatio(1280, 1280)).toBe("1:1");
    expect(studioAspectRatio(720, 1280)).toBe("9:16");
  });

  test("HouseSpeechFrame updates tail borders across sides without React shorthand/longhand style conflicts", () => {
    const errors: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const view = render(
        <HouseSpeechFrame tail={{ side: "right", style: { top: 24 } }}>
          <span>Hello</span>
        </HouseSpeechFrame>,
      );
      const tail = () => view.container.querySelector("[data-speech-tail]") as HTMLSpanElement;
      expect(tail().style.borderRightWidth).toBe("2px");
      expect(tail().style.borderTopWidth).toBe("2px");
      expect(tail().style.borderLeftWidth).toBe("0px");
      expect(tail().style.borderBottomWidth).toBe("0px");

      view.rerender(
        <HouseSpeechFrame tail={{ side: "left", style: { top: 24 } }}>
          <span>Hello</span>
        </HouseSpeechFrame>,
      );
      expect(tail().style.borderLeftWidth).toBe("2px");
      expect(tail().style.borderBottomWidth).toBe("2px");
      expect(tail().style.borderRightWidth).toBe("0px");
      expect(tail().style.borderTopWidth).toBe("0px");

      view.rerender(
        <HouseSpeechFrame tail={{ side: "bottom", style: { left: 40 } }}>
          <span>Hello</span>
        </HouseSpeechFrame>,
      );
      expect(tail().style.borderRightWidth).toBe("2px");
      expect(tail().style.borderBottomWidth).toBe("2px");
      expect(tail().style.borderLeftWidth).toBe("0px");
      expect(tail().style.borderTopWidth).toBe("0px");

      view.rerender(
        <HouseSpeechFrame tail={{ side: "top", style: { left: 40 } }}>
          <span>Hello</span>
        </HouseSpeechFrame>,
      );
      expect(tail().style.borderLeftWidth).toBe("2px");
      expect(tail().style.borderTopWidth).toBe("2px");
      expect(tail().style.borderRightWidth).toBe("0px");
      expect(tail().style.borderBottomWidth).toBe("0px");

      expect(errors).toEqual([]);
    } finally {
      console.error = originalError;
    }
  });

  test("StudioWorkspaceLayout collapses rails explicitly without remounting monitor host", async () => {
    const originalMatchMedia = window.matchMedia;
    const originalGlobalMatchMedia = Object.getOwnPropertyDescriptor(globalThis, "matchMedia");
    const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
    const originalGetComputedStyle = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
    const originalDOMRect = Object.getOwnPropertyDescriptor(globalThis, "DOMRect");
    const mockMatchMedia = (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(window, "matchMedia", { configurable: true, value: mockMatchMedia });
    Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: mockMatchMedia });
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: MockResizeObserver });
    Object.defineProperty(globalThis, "getComputedStyle", {
      configurable: true,
      value: window.getComputedStyle.bind(window),
    });
    Object.defineProperty(globalThis, "DOMRect", { configurable: true, value: dom.DOMRect });
    const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get() {
        return (this as HTMLElement).getAttribute("role") === "separator" ? 7 : 640;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get() {
        return (this as HTMLElement).getAttribute("role") === "separator" ? 7 : 540;
      },
    });
    try {
      const renderLayout = (leftCollapsed: boolean, rightCollapsed: boolean) => (
        <StudioWorkspaceLayout
          browser={<div data-testid="beats-rail">Beats</div>}
          monitor={<div data-testid="monitor-host">Stage</div>}
          properties={<div data-testid="inspector-rail">Inspector</div>}
          transport={<div data-testid="timeline-rail">Timeline</div>}
          mobilePanel="moments"
          panelControls={null}
          resetSignal={0}
          leftCollapsed={leftCollapsed}
          rightCollapsed={rightCollapsed}
        />
      );
      const view = render(renderLayout(false, false));
      const initialMonitor = view.getByTestId("monitor-host");
      const leftSep = () => view.getByRole("separator", { name: "Resize chapters and center stage" });
      const rightSep = () => view.getByRole("separator", { name: "Resize center stage and inspector" });
      const panelShare = (id: string) =>
        Number((view.container.querySelector(`[data-testid="${id}"]`) as HTMLElement).style.flexGrow);
      expect(view.container.querySelector("[data-left-collapsed]")).toBeNull();
      expect(view.container.querySelector("[data-right-collapsed]")).toBeNull();
      expect(leftSep().getAttribute("aria-disabled")).toBeNull();
      expect(rightSep().getAttribute("aria-disabled")).toBeNull();
      expect(Math.round(panelShare("moments"))).toBe(23);
      expect(Math.round(panelShare("preview"))).toBe(54);
      expect(Math.round(panelShare("inspector"))).toBe(23);

      // 1. Hide left -> Show left restores exact 23 | 54 | 23
      view.rerender(renderLayout(true, false));
      expect(view.getByTestId("monitor-host")).toBe(initialMonitor);
      expect(view.container.querySelector('[data-left-collapsed="true"]')).toBeTruthy();
      expect(leftSep().getAttribute("aria-disabled")).toBe("true");
      expect(rightSep().getAttribute("aria-disabled")).toBeNull();
      await waitFor(() => {
        expect(Math.round(panelShare("moments"))).toBe(0);
        expect(Math.round(panelShare("preview"))).toBe(77);
        expect(Math.round(panelShare("inspector"))).toBe(23);
      });

      view.rerender(renderLayout(false, false));
      await waitFor(() => {
        expect(Math.round(panelShare("moments"))).toBe(23);
        expect(Math.round(panelShare("preview"))).toBe(54);
        expect(Math.round(panelShare("inspector"))).toBe(23);
      });
      expect(view.getByTestId("monitor-host")).toBe(initialMonitor);

      // 2. Hide right -> Show right restores exact 23 | 54 | 23
      view.rerender(renderLayout(false, true));
      await waitFor(() => {
        expect(Math.round(panelShare("moments"))).toBe(23);
        expect(Math.round(panelShare("preview"))).toBe(77);
        expect(Math.round(panelShare("inspector"))).toBe(0);
      });
      expect(view.getByTestId("monitor-host")).toBe(initialMonitor);

      view.rerender(renderLayout(false, false));
      await waitFor(() => {
        expect(Math.round(panelShare("moments"))).toBe(23);
        expect(Math.round(panelShare("preview"))).toBe(54);
        expect(Math.round(panelShare("inspector"))).toBe(23);
      });
      expect(view.getByTestId("monitor-host")).toBe(initialMonitor);

      // 3. Stage Focus (both hidden) -> Restore restores exact 23 | 54 | 23
      view.rerender(renderLayout(true, true));
      expect(view.getByTestId("monitor-host")).toBe(initialMonitor);
      expect(view.container.querySelector('[data-left-collapsed="true"]')).toBeTruthy();
      expect(view.container.querySelector('[data-right-collapsed="true"]')).toBeTruthy();
      expect(leftSep().getAttribute("aria-disabled")).toBe("true");
      expect(rightSep().getAttribute("aria-disabled")).toBe("true");
      await waitFor(() => {
        expect(Math.round(panelShare("moments"))).toBe(0);
        expect(Math.round(panelShare("preview"))).toBe(100);
        expect(Math.round(panelShare("inspector"))).toBe(0);
      });

      view.rerender(renderLayout(false, false));
      await waitFor(() => {
        expect(Math.round(panelShare("moments"))).toBe(23);
        expect(Math.round(panelShare("preview"))).toBe(54);
        expect(Math.round(panelShare("inspector"))).toBe(23);
      });
      expect(view.getByTestId("monitor-host")).toBe(initialMonitor);
      expect(view.container.querySelector("[data-left-collapsed]")).toBeNull();
      expect(view.container.querySelector("[data-right-collapsed]")).toBeNull();
      expect(leftSep().getAttribute("aria-disabled")).toBeNull();
      expect(rightSep().getAttribute("aria-disabled")).toBeNull();
    } finally {
      if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalOffsetWidth);
      else Reflect.deleteProperty(HTMLElement.prototype, "offsetWidth");
      if (originalOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", originalOffsetHeight);
      else Reflect.deleteProperty(HTMLElement.prototype, "offsetHeight");
      Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
      if (originalGlobalMatchMedia) Object.defineProperty(globalThis, "matchMedia", originalGlobalMatchMedia);
      else Reflect.deleteProperty(globalThis, "matchMedia");
      if (originalResizeObserver) Object.defineProperty(globalThis, "ResizeObserver", originalResizeObserver);
      else Reflect.deleteProperty(globalThis, "ResizeObserver");
      if (originalGetComputedStyle) Object.defineProperty(globalThis, "getComputedStyle", originalGetComputedStyle);
      else Reflect.deleteProperty(globalThis, "getComputedStyle");
      if (originalDOMRect) Object.defineProperty(globalThis, "DOMRect", originalDOMRect);
      else Reflect.deleteProperty(globalThis, "DOMRect");
    }
  });
});
