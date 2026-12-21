import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import {
  STUDIO_SESSION_ID_HEADER,
  isValidStudioSessionId,
  type StudioSessionSpendSummary,
} from "@influence/engine/credit-metering";
import { VOCAL_CUE_TOKENS } from "@influence/engine/audio-delivery";
import type { ProductionCatalog, ProductionMoment } from "@influence/engine/production-moments";
import type {
  AudioClipTakesResponse,
  StudioMediaEnqueueResponse,
  StudioMediaPlanResponse,
  StudioTaskQueueResponse,
} from "@influence/engine/production-studio-contracts";
import { useRef, useState } from "react";
import { setApiBase } from "../lib/api";
import {
  getStudioSessionId,
  getStudioSessionSpendSnapshot,
  resetStudioSessionId,
  resetStudioSessionStateForTests,
  setStudioSpendWarningCredits,
  updateStudioSessionSpend,
} from "../lib/studio-session";
import {
  fetchStudioTasks,
  formatStudioTaskCreditBadge,
  formatStudioTaskProgress,
} from "../lib/production-studio-tasks";
import {
  buildPreviewAudioMetadata,
  builtinHouseImageAssets,
} from "../lib/production-studio";
import { compilePresentation, type PresentationMoment } from "../lib/replay-export/presentation";
import { parseTimingProfile } from "../lib/replay-export/timing";
import type { ExportCue } from "../lib/replay-export/cues";
import type { ReplayManifest } from "../lib/replay-export/manifest";
import { PreviewAssetProvider, PreviewAssetStore } from "../remotion/house-replay/preview-asset-context";
import { AdminSession, AdminSessionProvider } from "../app/admin/admin-session";
import { StudioSessionSpendPill } from "../app/admin/production/studio-session-spend";
import { StudioMediaPlannerModal } from "../app/admin/production/studio-media-planner-modal";
import {
  StudioAudioRetakeCard,
  applyVoiceDirectionPreset,
  audioClipTakesRefetchInterval,
  insertVocalCueToken,
} from "../app/admin/production/studio-audio-retake-card";
import { StudioBeatBrowser } from "../app/admin/production/studio-beat-browser";
import { StudioInspector } from "../app/admin/production/studio-inspector";
import { initialRecipe } from "../app/admin/production/studio-cut-rules";
import { StudioTaskDrawer } from "../app/admin/production/studio-task-drawer";
import { ProductionPreview } from "../app/admin/production/production-preview";

const originalFetch = globalThis.fetch;
const originalAudio = globalThis.Audio;
const globals = [
  "window",
  "document",
  "navigator",
  "localStorage",
  "sessionStorage",
  "Element",
  "HTMLElement",
  "HTMLDialogElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "Node",
  "Event",
  "InputEvent",
  "CustomEvent",
  "ResizeObserver",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "getComputedStyle",
] as const;
const savedGlobals = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
let dom: Window;

function installDom() {
  dom = new Window({ url: "http://localhost" });
  const mockFonts = { status: "loaded", ready: Promise.resolve() };
  Object.defineProperty(dom.document, "fonts", { configurable: true, value: mockFonts });
  for (const key of globals) {
    if (key === "ResizeObserver") {
      class StubResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      Object.defineProperty(globalThis, key, { configurable: true, value: StubResizeObserver });
      continue;
    }
    if (key === "requestAnimationFrame") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
      });
      continue;
    }
    if (key === "cancelAnimationFrame") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: (id: number) => clearTimeout(id),
      });
      continue;
    }
    if (key === "getComputedStyle") {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: dom.getComputedStyle.bind(dom),
      });
      continue;
    }
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "window" ? dom : dom[key as keyof Window],
    });
  }
  setApiBase("");
}

function typeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  element.focus();
  fireEvent.input(element, { target: { value } });
  fireEvent.keyUp(element, { key: "a" });
}

function makeWrapper(scope = "phase2-test") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    client,
    Wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>
        <AdminSessionProvider scope={scope}>{children}</AdminSessionProvider>
      </QueryClientProvider>
    ),
  };
}

function makeSpeechCue(id: string, text: string, speaker = "Arden"): ExportCue {
  return {
    momentId: id,
    label: `Round 1 · Lobby · ${speaker}`,
    source: { kind: "influence", eventSequence: 1, transcriptId: 1 },
    speech: {
      messageId: `msg-${id}`,
      speakerId: "p1",
      speaker,
      text,
    },
    music: null,
    timing: {
      key: id,
      kind: "scene",
      baseDurationMs: 2500,
      speech: { showAtMs: 200, readAtMs: 500, hideAtMs: 2100, hiddenAtMs: 2400 },
      thinking: null,
    },
    picture: {
      kind: "influence",
      cue: {
        source: "classic",
        kind: "classic_transcript",
        key: id,
        canonicalSequence: 1,
        round: 1,
        phase: "LOBBY",
        stage: "done",
        baseDurationMs: 2500,
        sceneIndex: 0,
        messageIndex: 0,
        speechPresentation: "solo",
      },
      beat: {
        kind: "portrait",
        purpose: "Conversation",
        player: { id: "p1", name: speaker, persona: "", fullBodyReferenceUrl: undefined, avatarUrl: undefined },
        speech: { id: `msg-${id}`, playerId: "p1", speaker, text },
      },
      rooms: [],
      roster: [{ id: "p1", name: speaker, persona: "", fullBodyReferenceUrl: undefined, avatarUrl: undefined }],
      ledger: null,
    },
  };
}

function makeMoment(id: string, kind: ProductionMoment["kind"] = "speech"): ProductionMoment {
  return {
    id,
    sourceKey: `sk-${id}`,
    source: { kind: "influence-transcript", transcriptId: id },
    part: kind === "thinking" ? { kind: "thinking", actorId: "p1" } : { kind: "speech" },
    kind,
    order: { anchor: 1, offset: 0 },
    semanticOrder: 0,
    actorId: "p1",
    chapter: { unit: "round", index: 1, phase: "LOBBY", label: "Round 1 · Lobby" },
    defaultIncluded: true,
  };
}

beforeEach(() => {
  resetStudioSessionStateForTests();
  installDom();
});

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  globalThis.Audio = originalAudio;
  resetStudioSessionStateForTests();
  dom.close();
  for (const key of globals) {
    const desc = savedGlobals.get(key);
    if (desc) Object.defineProperty(globalThis, key, desc);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("Phase 2 Studio UI — Session Spend Counter", () => {
  test("manages sessionStorage UUID, renders settled/held/unpriced/uncertain/warning states, piggyback updates, Reset, and zero idle polling", async () => {
    const initialSessionId = getStudioSessionId();
    expect(isValidStudioSessionId(initialSessionId)).toBe(true);
    expect(getStudioSessionId()).toBe(initialSessionId);

    const requestedUrls: string[] = [];
    const requestedHeaders: Record<string, string>[] = [];

    let serverSummary: StudioSessionSpendSummary = {
      sessionId: initialSessionId,
      heldMillicredits: 12_000,
      settledMillicredits: 42_400,
      providerCostMicrousd: 212_000,
      activeHolds: 1,
      unpricedCount: 1,
      uncertainCount: 0,
      byKind: {
        visual_scene: {
          heldMillicredits: 12_000,
          settledMillicredits: 30_000,
          providerCostMicrousd: 150_000,
          count: 3,
          unpricedCount: 1,
          uncertainCount: 0,
        },
        audio_clip_retake: {
          heldMillicredits: 0,
          settledMillicredits: 12_400,
          providerCostMicrousd: 62_000,
          count: 2,
          unpricedCount: 0,
          uncertainCount: 0,
        },
      },
    };

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        requestedUrls.push(url);
        requestedHeaders.push((init?.headers as Record<string, string>) ?? {});
        const parsed = new URL(url, "http://localhost");
        const querySessionId = parsed.searchParams.get("sessionId") ?? initialSessionId;
        if (querySessionId !== serverSummary.sessionId) {
          return Response.json({
            sessionId: querySessionId,
            heldMillicredits: 0,
            settledMillicredits: 0,
            providerCostMicrousd: 0,
            activeHolds: 0,
            unpricedCount: 0,
            uncertainCount: 0,
            byKind: {},
          });
        }
        return Response.json(serverSummary);
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const { Wrapper } = makeWrapper("spend-pill");
    const view = render(
      <Wrapper>
        <StudioSessionSpendPill />
      </Wrapper>,
    );

    // Initial mount hydration with X-Studio-Session-Id header
    await waitFor(() => {
      expect(view.getByText(/Session: 42\.4 cr \(\$0\.42\)/)).toBeTruthy();
    });
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toBe(`/api/admin/production/session-spend?sessionId=${initialSessionId}`);
    expect(requestedHeaders[0]?.[STUDIO_SESSION_ID_HEADER]).toBe(initialSessionId);

    // Held chip + Unpriced indicator
    const pill = view.getByRole("button", { name: /Session: 42\.4 cr/i });
    expect(within(pill).getByText("+12 cr held")).toBeTruthy();
    expect(within(pill).getByText("Unpriced")).toBeTruthy();
    expect(pill.getAttribute("data-warning")).toBeNull();

    // Open popover and inspect COGS + byKind breakdown
    fireEvent.click(pill);
    const popover = await waitFor(() => view.getByRole("dialog", { name: "Session spend" }));
    expect(within(popover).getByText("$0.21")).toBeTruthy();
    expect(within(popover).getByText("Visual Scenes")).toBeTruthy();
    expect(within(popover).getByText("Audio Retakes")).toBeTruthy();

    // Set soft warning threshold below settled+held (42.4 + 12 = 54.4 cr -> threshold 50 cr triggers warning-amber)
    const thresholdInput = within(popover).getByLabelText("Soft warning threshold in credits") as HTMLInputElement;
    typeValue(thresholdInput, "50");
    await waitFor(() => {
      expect(pill.getAttribute("data-warning")).toBe("true");
    });
    expect(within(popover).getByText(/reached your 50 cr warning threshold/i)).toBeTruthy();

    // Piggyback update from an active mutation / task poll updates UI immediately without extra GET
    const countBeforePiggyback = requestedUrls.length;
    act(() => {
      updateStudioSessionSpend({
        ...serverSummary,
        heldMillicredits: 0,
        activeHolds: 0,
        settledMillicredits: 60_000,
        uncertainCount: 1,
        unpricedCount: 0,
      });
    });
    await waitFor(() => {
      expect(view.getByText(/Session: 60 cr \(\$0\.60\)/)).toBeTruthy();
    });
    expect(within(pill).queryByText(/\+.*held/)).toBeNull();
    expect(within(pill).getByText("Uncertain")).toBeTruthy();
    expect(requestedUrls.length).toBe(countBeforePiggyback);

    // Aurora 0-ACU guard: window focus when activeHolds === 0 MUST NOT fetch
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(requestedUrls.length).toBe(countBeforePiggyback);

    // Window focus when activeHolds > 0 DOES refresh spend
    act(() => {
      updateStudioSessionSpend({
        ...serverSummary,
        heldMillicredits: 5_000,
        activeHolds: 1,
      });
    });
    serverSummary = { ...serverSummary, heldMillicredits: 0, activeHolds: 0, settledMillicredits: 70_000 };
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(requestedUrls.length).toBe(countBeforePiggyback + 1);
      expect(view.getByText(/Session: 70 cr \(\$0\.70\)/)).toBeTruthy();
    });

    // Reset session rotates UUID and resets display to 0 cr
    fireEvent.click(within(popover).getByRole("button", { name: "Reset session" }));
    await waitFor(() => {
      expect(getStudioSessionId()).not.toBe(initialSessionId);
      expect(view.getByText(/Session: 0 cr \(\$0\.00\)/)).toBeTruthy();
    });
    expect(pill.getAttribute("data-warning")).toBeNull();

    act(() => {
      setStudioSpendWarningCredits(null);
      resetStudioSessionId();
    });
  });

  test("AdminSession.execute attaches X-Studio-Session-Id and ingests piggybacked sessionSpend", async () => {
    const sessionId = getStudioSessionId();
    let seenHeader: string | undefined;
    globalThis.fetch = Object.assign(
      async (_input: string | URL | Request, init?: RequestInit) => {
        seenHeader = (init?.headers as Record<string, string> | undefined)?.[STUDIO_SESSION_ID_HEADER];
        return Response.json({
          ok: true,
          sessionSpend: {
            sessionId,
            heldMillicredits: 4_000,
            settledMillicredits: 8_000,
            providerCostMicrousd: 40_000,
            activeHolds: 1,
            unpricedCount: 0,
            uncertainCount: 0,
            byKind: {},
          },
        });
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const session = new AdminSession("header-test");
    await session.execute("op:render", "/api/admin/production/games/g1/render-orders", { test: true });
    expect(seenHeader).toBe(sessionId);
    expect(getStudioSessionSpendSnapshot().summary.settledMillicredits).toBe(8_000);
    expect(getStudioSessionSpendSnapshot().summary.heldMillicredits).toBe(4_000);
  });
});

describe("Phase 2 Studio UI — Selection Media Planner Modal & Bulk Entry Point", () => {
  test("StudioBeatBrowser Bulk Action Bar exposes Generate Media while keeping multi-select active", () => {
    const m1 = makeMoment("m-1");
    const m2 = makeMoment("m-2");
    const catalog: ProductionCatalog = { gameId: "g1", gameKind: "influence", audience: "public", moments: [m1, m2] };
    const presentationById = new Map<string, PresentationMoment>([
      ["m-1", { id: "m-1", segments: [makeSpeechCue("m-1", "Line one.")] }],
      ["m-2", { id: "m-2", segments: [makeSpeechCue("m-2", "Line two.")] }],
    ]);
    let plannerIds: readonly string[] = [];

    function Harness() {
      const searchRef = useRef<HTMLInputElement>(null);
      const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(["m-1", "m-2"]));
      return (
        <div>
          <span data-testid="selected-count">{selected.size}</span>
          <StudioBeatBrowser
            view="source"
            audience="public"
            thinking
            moments={catalog.moments}
            presentationById={presentationById}
            timingById={new Map()}
            annotations={{}}
            includedSet={new Set(["m-1", "m-2"])}
            recipe={initialRecipe(true)}
            selectionError={null}
            cutDurationFrames={300}
            fps={30}
            activeId="m-1"
            inspectedId="m-1"
            following
            search=""
            onSearchChange={() => {}}
            searchInputRef={searchRef}
            characterShortcuts
            bulkBusy={false}
            selectedMomentIds={selected}
            onSelectedMomentIdsChange={setSelected}
            onInspectMoment={() => {}}
            onSeekMoment={() => {}}
            onToggleBeatInclusion={() => {}}
            onToggleChapterScope={() => {}}
            onScopeToChapters={() => {}}
            onBulkInclusion={() => {}}
            onBulkTag={async () => {}}
            onOpenMediaPlanner={(ids) => {
              plannerIds = ids;
            }}
            onChangeView={() => {}}
            onOpenAudienceSettings={() => {}}
          />
        </div>
      );
    }

    const view = render(<Harness />);
    const generateBtn = view.getByRole("button", { name: /Generate Media/i });
    fireEvent.click(generateBtn);

    expect(plannerIds).toEqual(["m-1", "m-2"]);
    // Multi-select remains active after opening Media Planner
    expect(view.getByTestId("selected-count").textContent).toBe("2");
  });

  test("StudioInspector Beat tab exposes Generate Visuals + Audio, Chapter planner, and Voice direction & retakes quick actions", () => {
    const m1 = makeMoment("m-1");
    const m2 = makeMoment("m-2");
    const cue1 = makeSpeechCue("m-1", "We need a clear plan.");
    const presentation: PresentationMoment[] = [
      { id: "m-1", segments: [cue1] },
      { id: "m-2", segments: [makeSpeechCue("m-2", "Agreed.")] },
    ];
    const presentationById = new Map(presentation.map((item) => [item.id, item]));
    const plannerCalls: Array<{ ids: readonly string[]; label?: string }> = [];
    const tabChanges: Array<"beat" | "rules" | "visual" | "audio"> = [];

    const { Wrapper } = makeWrapper("beat-inspector-quick");
    function Harness() {
      const ref = useRef<HTMLElement>(null);
      return (
        <StudioInspector
          inspectorRef={ref}
          tab="beat"
          onTabChange={(next) => {
            tabChanges.push(next);
          }}
          game={{
            id: "g1",
            slug: "g1",
            gameKind: "influence",
            status: "completed",
            createdAt: "2026-12-13T10:00:00.000Z",
            hidden: false,
            playerCount: 6,
            title: "Test Episode",
            namingStatus: null,
            needsAttention: false,
            recovery: null,
            capabilities: {
              visualRead: true,
              sceneRepair: true,
              editorial: true,
              policy: true,
              resume: false,
              influenceRecovery: false,
              formRepair: false,
              episodeRead: true,
              episodeEdit: true,
              trailerRead: false,
              trailerRender: false,
            },
          }}
          audience="public"
          sourceThinking
          loaded={{
            snapshot: {
              sourceHash: "sha256:s1",
              throughEventSequence: 1,
              throughCursor: null,
              publicationCutoff: "2026-12-13T10:00:00.000Z",
            } as unknown as import("../lib/production-studio").ProductionSnapshot,
            status: "completed",
            title: "Test Episode",
            catalog: { gameId: "g1", gameKind: "influence", audience: "public", moments: [m1, m2] },
            presentation,
            annotations: [],
          }}
          inspected={m1}
          annotation={{ momentId: "m-1", tags: {}, revision: 0 }}
          includedInCut
          onToggleBeatInclusion={() => {}}
          following
          onFollowCurrent={() => {}}
          characterShortcuts
          keyboardAvailable={() => true}
          isCurrentWorkspace={() => true}
          onPin={() => {}}
          onSavedAnnotation={() => {}}
          recipe={initialRecipe(true)}
          onRecipeChange={() => {}}
          availableKinds={["speech"]}
          availableScopes={[]}
          selectionError={null}
          selectedCount={2}
          cutDurationFrames={300}
          fps={30}
          cutNeedsReview={false}
          refreshing={false}
          onRefreshTags={async () => {}}
          onWatchCut={() => {}}
          contextSceneId={null}
          cursorSceneContext={{
            sceneId: null,
            roomId: "lobby",
            roomLabel: "Lobby",
            round: 1,
            eventSequence: 1,
            transcriptSequence: 1,
            werewolfCursor: null,
            participantIds: ["p1"],
            actorId: "p1",
            isDiary: false,
            isHuddle: false,
            purpose: null,
          }}
          onRefreshPublishedVisuals={async () => {}}
          onOpenRecovery={() => {}}
          audioStatusLabel="No voice track yet"
          audioError={null}
          onReloadAudio={() => {}}
          importingRecordings={false}
          speechImport={null}
          onImportRecordings={async () => {}}
          onRemoveLocalRecordings={() => {}}
          presentationById={presentationById}
          chapterMomentIds={["m-1", "m-2"]}
          onOpenMediaPlanner={(ids, label) => {
            plannerCalls.push({ ids, label });
          }}
        />
      );
    }

    const view = render(
      <Wrapper>
        <Harness />
      </Wrapper>,
    );

    fireEvent.click(view.getByRole("button", { name: /Generate Visuals \+ Audio/i }));
    fireEvent.click(view.getByRole("button", { name: /Chapter \(2\)/i }));
    expect(plannerCalls).toEqual([
      { ids: ["m-1"], label: "Current beat (Arden)" },
      { ids: ["m-1", "m-2"], label: "Round 1 · Lobby (2 beats)" },
    ]);

    fireEvent.click(view.getByRole("button", { name: /Voice direction & retakes/i }));
    expect(tabChanges).toEqual(["audio"]);
  });

  test("StudioMediaPlannerModal plans, reacts to toggles (autoPublishVerified, includeStaleVisuals, geminiDeliveryMode), and dispatches enqueue", async () => {
    const sessionId = getStudioSessionId();
    const planRequests: Record<string, unknown>[] = [];
    let enqueuePayload: Record<string, unknown> | null = null;
    let enqueueSessionHeader: string | undefined;

    const basePlan: StudioMediaPlanResponse = {
      planHash: "sha256:plan-abc",
      momentCount: 4,
      visuals: {
        requested: true,
        missingScenes: [
          {
            key: "scene-lobby-1",
            previewHash: "sha256:s1",
            sceneId: null,
            roomId: "lobby",
            roomName: "Lobby",
            round: 1,
            status: "missing",
            momentIds: ["m1", "m2"],
            quote: {
              minMillicredits: 20_000,
              maxHoldMillicredits: 40_000,
              estimatedProviderCostMicrousd: 100_000,
              unpriced: false,
              pricingSource: "visual-catalog-v1",
              itemCount: 1,
            },
          },
        ],
        staleScenes: [
          {
            key: "scene-mingle-1",
            previewHash: "sha256:s2",
            sceneId: "sc-2",
            roomId: "mingle-1",
            roomName: "Garden nook",
            round: 1,
            status: "stale",
            momentIds: ["m3"],
            quote: {
              minMillicredits: 20_000,
              maxHoldMillicredits: 40_000,
              estimatedProviderCostMicrousd: 100_000,
              unpriced: false,
              pricingSource: "visual-catalog-v1",
              itemCount: 1,
            },
          },
        ],
        activeScenes: [],
        readyScenes: [],
        nonSceneMomentCount: 1,
        quote: {
          minMillicredits: 20_000,
          maxHoldMillicredits: 40_000,
          estimatedProviderCostMicrousd: 100_000,
          unpriced: false,
          pricingSource: "visual-catalog-v1",
          itemCount: 1,
        },
      },
      audio: {
        requested: true,
        unvoicedMomentIds: ["m1", "m2"],
        voicedMomentIds: ["m3"],
        nonSpeakableMomentIds: ["m4"],
        activeTrackId: "track-1",
        activeTrackStatus: "ready",
        hasGeminiClips: true,
        quote: {
          minMillicredits: 5_000,
          maxHoldMillicredits: 10_000,
          estimatedProviderCostMicrousd: 25_000,
          unpriced: true,
          pricingSource: "tts-catalog-v1",
          itemCount: 2,
        },
      },
      totalQuote: {
        minMillicredits: 25_000,
        maxHoldMillicredits: 50_000,
        estimatedProviderCostMicrousd: 125_000,
        unpriced: true,
        pricingSource: "combined-v1",
        itemCount: 3,
      },
    };

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/media/plan")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          planRequests.push(body);
          return Response.json(basePlan);
        }
        if (url.endsWith("/media/enqueue")) {
          enqueuePayload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          enqueueSessionHeader = (init?.headers as Record<string, string> | undefined)?.[STUDIO_SESSION_ID_HEADER];
          const res: StudioMediaEnqueueResponse = {
            queuedVisualJobs: [
              { sceneKey: "scene-lobby-1", sceneId: null, jobId: "vj-1", status: "queued" },
              { sceneKey: "scene-mingle-1", sceneId: "sc-2", jobId: "vj-2", status: "queued" },
            ],
            skippedVisualScenes: [],
            audioTrackId: "track-1",
            audioCoverage: "partial",
            audioQueuedClipCount: 2,
            sessionSpend: {
              sessionId,
              heldMillicredits: 90_000,
              settledMillicredits: 0,
              providerCostMicrousd: 0,
              activeHolds: 3,
              unpricedCount: 1,
              uncertainCount: 0,
              byKind: {},
            },
          };
          return Response.json(res);
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const { Wrapper } = makeWrapper("media-planner");
    let enqueuedResult: StudioMediaEnqueueResponse | null = null;
    const view = render(
      <Wrapper>
        <StudioMediaPlannerModal
          open
          gameId="g1"
          audience="public"
          thinking
          momentIds={["m1", "m2", "m3", "m4"]}
          selectionLabel="4 selected beats"
          onClose={() => {}}
          onEnqueued={(result) => {
            enqueuedResult = result;
          }}
        />
      </Wrapper>,
    );

    // Wait for initial plan hydration
    await waitFor(() => {
      expect(view.getByText("1 solo/diary beat does not use room scenes.")).toBeTruthy();
    });
    expect(planRequests.length).toBe(1);
    expect(planRequests[0]?.autoPublishVerified).toBe(false);
    expect(view.getByText(/25 cr – 50 cr/)).toBeTruthy();
    expect(view.getByText(/Unpriced/, { selector: "[data-studio-planner-unpriced]" })).toBeTruthy();

    // Auto-publish verified visuals defaults to false
    const autoPublishCheckbox = view.getByLabelText(/Auto-publish verified visuals/i) as HTMLInputElement;
    expect(autoPublishCheckbox.checked).toBe(false);
    fireEvent.click(autoPublishCheckbox);
    await waitFor(() => {
      expect(planRequests.some((req) => req.autoPublishVerified === true)).toBe(true);
    });

    // Include stale visuals adds stale scene quote (+20..40 cr -> 45..90 cr total)
    const staleCheckbox = view.getByLabelText(/Include stale visuals \(1\)/i) as HTMLInputElement;
    fireEvent.click(staleCheckbox);
    await waitFor(() => {
      expect(view.getByText(/45 cr – 90 cr/)).toBeTruthy();
    });

    // Switch Gemini delivery mode to batch
    const geminiTrigger = view.getByRole("combobox", { name: /Gemini TTS delivery mode/i });
    fireEvent.click(geminiTrigger);
    const batchOption = await waitFor(() => view.getByRole("option", { name: /Batch API/i }));
    fireEvent.click(batchOption);
    await waitFor(() => {
      expect(planRequests.some((req) => req.geminiDeliveryMode === "batch")).toBe(true);
    });

    // Dispatch Queue Generation
    fireEvent.click(view.getByRole("button", { name: /Queue Generation/i }));
    await waitFor(() => {
      expect(enqueuedResult).not.toBeNull();
    });
    expect(enqueueSessionHeader).toBe(sessionId);
    expect(enqueuePayload).toMatchObject({
      planHash: "sha256:plan-abc",
      momentIds: ["m1", "m2", "m3", "m4"],
      visuals: true,
      audio: true,
      autoPublishVerified: true,
      includeStaleVisuals: true,
      geminiDeliveryMode: "batch",
    });
    expect(getStudioSessionSpendSnapshot().summary.heldMillicredits).toBe(90_000);
  });
});

describe("Phase 2 Studio UI — Voice Direction, Retake, A/B Switcher & Player Hot-Swap", () => {
  test("pure helpers apply presets and insert vocal cues cleanly without deleting spoken words", () => {
    let style = applyVoiceDirectionPreset("", "whispered, guarded, paranoid, tense undertone");
    expect(style).toBe("whispered, guarded, paranoid, tense undertone");
    style = applyVoiceDirectionPreset(style, "urgent, rushed, breathless, high stakes");
    expect(style).toBe("whispered, guarded, paranoid, tense undertone; urgent, rushed, breathless, high stakes");
    // Clicking an active preset toggles it off
    style = applyVoiceDirectionPreset(style, "whispered, guarded, paranoid, tense undertone");
    expect(style).toBe("urgent, rushed, breathless, high stakes");

    const sighToken = VOCAL_CUE_TOKENS.find((item) => item.id === "sigh")!;
    // Inline cue at non-collapsed selection inserts BEFORE selection instead of erasing words
    const inserted = insertVocalCueToken("I trust nobody here.", sighToken, 2, 7);
    expect(inserted.text).toBe("I <sigh> trust nobody here.");

    const whisperToken = VOCAL_CUE_TOKENS.find((item) => item.id === "whisper")!;
    const wrapped = insertVocalCueToken("I trust nobody here.", whisperToken, 0, 14);
    expect(wrapped.text).toBe("<whisper>I trust nobody</whisper> here.");

    // Aurora 0-ACU polling guard on takes query
    expect(audioClipTakesRefetchInterval(undefined)).toBe(false);
    expect(
      audioClipTakesRefetchInterval({
        momentId: "m1",
        clipId: "c1",
        acceptedText: "Hello",
        speakerName: "Arden",
        defaultVoiceId: "google-kore",
        defaultProvider: "gemini",
        activeVersionId: "v1",
        activeRetakeJob: null,
        takes: [],
      }),
    ).toBe(false);
    expect(
      audioClipTakesRefetchInterval({
        momentId: "m1",
        clipId: "c1",
        acceptedText: "Hello",
        speakerName: "Arden",
        defaultVoiceId: "google-kore",
        defaultProvider: "gemini",
        activeVersionId: "v1",
        activeRetakeJob: { id: "j1", status: "running", createdAt: "2026-12-13T10:00:00.000Z" },
        takes: [],
      }),
    ).toBe(3000);
  });

  test("StudioAudioRetakeCard enforces canonical-word lock, inserts vocal cues, pauses preview on A/B audition, and activates take", async () => {
    const sessionId = getStudioSessionId();
    const audioInstances: Array<{ src: string; played: boolean; paused: boolean }> = [];
    class MockAudio {
      src: string;
      played = false;
      paused = false;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(src = "") {
        this.src = src;
        audioInstances.push(this);
      }
      play() {
        this.played = true;
        this.paused = false;
        return Promise.resolve();
      }
      pause() {
        this.paused = true;
      }
      removeAttribute(name: string) {
        if (name === "src") this.src = "";
      }
      load() {}
    }
    globalThis.Audio = MockAudio as unknown as typeof Audio;

    const takesResponse: AudioClipTakesResponse = {
      momentId: "m-retake",
      clipId: "clip-1",
      acceptedText: "We have to vote together tonight.",
      speakerName: "Arden",
      defaultVoiceId: "google-kore",
      defaultProvider: "gemini",
      activeVersionId: "v1",
      activeRetakeJob: null,
      takes: [
        {
          versionId: "v1",
          clipId: "clip-1",
          momentId: "m-retake",
          sourceHash: "sha256:h1",
          active: true,
          isOriginal: true,
          createdAt: "2026-12-13T10:00:00.000Z",
          durationMs: 2800,
          contentType: "audio/mpeg",
          audioUrl: "https://cdn.example.com/takes/v1.mp3",
          direction: null,
          costMicrousd: 15_000,
          billedMillicredits: 3_000,
          unpriced: false,
        },
        {
          versionId: "v2",
          clipId: "clip-1",
          momentId: "m-retake",
          sourceHash: "sha256:h2",
          active: false,
          isOriginal: false,
          createdAt: "2026-12-13T10:05:00.000Z",
          durationMs: 3100,
          contentType: "audio/mpeg",
          audioUrl: "https://cdn.example.com/takes/v2.mp3",
          direction: {
            style: "whispered, guarded, paranoid, tense undertone",
            vocalCuesApplied: true,
            provider: "gemini",
            voiceId: "google-kore",
          },
          costMicrousd: null,
          billedMillicredits: null,
          unpriced: true,
        },
      ],
    };

    const retakeBodies: Record<string, unknown>[] = [];
    const activateBodies: Record<string, unknown>[] = [];

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/audio/clips/m-retake/takes")) {
          return Response.json(takesResponse);
        }
        if (url.endsWith("/audio/clips/retake")) {
          retakeBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return Response.json({
            jobId: "retake-job-1",
            status: "queued",
            momentIds: ["m-retake"],
            quote: {
              minMillicredits: 2_000,
              maxHoldMillicredits: 4_000,
              estimatedProviderCostMicrousd: 10_000,
              unpriced: false,
              pricingSource: "gemini-tts-v1",
              itemCount: 1,
            },
            sessionSpend: {
              sessionId,
              heldMillicredits: 4_000,
              settledMillicredits: 0,
              providerCostMicrousd: 0,
              activeHolds: 1,
              unpricedCount: 0,
              uncertainCount: 0,
              byKind: {},
            },
          });
        }
        if (url.endsWith("/audio/clips/m-retake/activate")) {
          activateBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return Response.json({
            momentId: "m-retake",
            clipId: "clip-1",
            activeVersionId: "v2",
            publicationVersion: "pub-2",
            audioUrl: "https://cdn.example.com/takes/v2.mp3",
            durationMs: 3100,
            sessionSpend: {
              sessionId,
              heldMillicredits: 0,
              settledMillicredits: 4_000,
              providerCostMicrousd: 20_000,
              activeHolds: 0,
              unpricedCount: 0,
              uncertainCount: 0,
              byKind: {},
            },
          });
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    let previewPauseCalls = 0;
    let activatedPayload: { activeVersionId: string; audioUrl: string; previousAudioUrl: string | null } | null = null;
    const { Wrapper } = makeWrapper("retake-card");
    const cue = makeSpeechCue("m-retake", "We have to vote together tonight.");

    const view = render(
      <Wrapper>
        <StudioAudioRetakeCard
          gameId="g1"
          moment={makeMoment("m-retake")}
          momentCue={cue}
          onPausePreview={() => {
            previewPauseCalls++;
          }}
          onActivatedTake={(payload) => {
            activatedPayload = {
              activeVersionId: payload.activeVersionId,
              audioUrl: payload.audioUrl,
              previousAudioUrl: payload.previousAudioUrl,
            };
          }}
        />
      </Wrapper>,
    );

    // Wait for takes list & locked text
    await waitFor(() => {
      expect(view.getByText("Original")).toBeTruthy();
      expect(view.getByText("Take #1")).toBeTruthy();
    });
    expect(view.getByText("3 cr")).toBeTruthy();
    expect(view.getByText("Unpriced")).toBeTruthy();
    expect(view.getByText("Vocal cues")).toBeTruthy();

    // Altering a spoken word shows inline canonical-word-lock validation error and disables submit
    const cuesTextarea = view.getByLabelText("Cue-annotated spoken text") as HTMLTextAreaElement;
    typeValue(cuesTextarea, "We have to vote differently tonight.");
    const errorEl = await waitFor(() => view.getByRole("alert"));
    expect(errorEl.textContent).toContain("exact accepted words");
    const submitBtn = view.getByRole("button", { name: "Regenerate clip" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Reset text restores accepted text and clears validation error
    const resetButtons = view.getAllByRole("button", { name: "Reset text" });
    fireEvent.click(resetButtons[0]!);
    await waitFor(() => {
      expect(cuesTextarea.value).toBe("We have to vote together tonight.");
      expect(submitBtn.disabled).toBe(false);
    });

    // Click mood preset chip and vocal cue button, then submit retake
    fireEvent.click(view.getByRole("button", { name: "Whispered / Paranoid" }));
    cuesTextarea.setSelectionRange(0, 0);
    fireEvent.click(view.getByRole("button", { name: "<sigh>" }));
    expect(cuesTextarea.value).toBe("<sigh> We have to vote together tonight.");

    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(retakeBodies.length).toBe(1);
    });
    expect(retakeBodies[0]).toMatchObject({
      momentIds: ["m-retake"],
      provider: "gemini",
      serviceTier: "standard",
      autoActivate: true,
      direction: {
        style: "whispered, guarded, paranoid, tense undertone",
        vocalCuesText: "<sigh> We have to vote together tonight.",
      },
    });
    expect(getStudioSessionSpendSnapshot().summary.heldMillicredits).toBe(4_000);

    // Audition Take #1 pauses main Stage <Player> first and plays isolated HTMLAudioElement
    fireEvent.click(view.getByRole("button", { name: "Play Take #1" }));
    await waitFor(() => {
      expect(audioInstances.length).toBe(1);
      expect(audioInstances[0]?.played).toBe(true);
    });
    expect(previewPauseCalls).toBe(1);
    expect(audioInstances[0]?.src).toBe("https://cdn.example.com/takes/v2.mp3");

    // Activate Take #1 stops audition, pauses preview, posts activate, and invokes hot-swap handler
    fireEvent.click(view.getByRole("button", { name: "Activate Take #1" }));
    await waitFor(() => {
      expect(activatedPayload).toEqual({
        activeVersionId: "v2",
        audioUrl: "https://cdn.example.com/takes/v2.mp3",
        previousAudioUrl: "https://cdn.example.com/takes/v1.mp3",
      });
    });
    expect(audioInstances[0]?.paused).toBe(true);
    expect(activateBodies[0]).toEqual({ versionId: "v2" });
    expect(getStudioSessionSpendSnapshot().summary.settledMillicredits).toBe(4_000);
  });

  test("StudioAudioRetakeCard switches to batch-retake mode when multiple beats are selected", async () => {
    let retakeBody: Record<string, unknown> | null = null;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/audio/clips/retake")) {
          retakeBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return Response.json({
            jobId: "retake-batch-1",
            status: "queued",
            momentIds: ["m-1", "m-2"],
            quote: {
              minMillicredits: 4_000,
              maxHoldMillicredits: 8_000,
              estimatedProviderCostMicrousd: 20_000,
              unpriced: false,
              pricingSource: "gemini-tts-v1",
              itemCount: 2,
            },
          });
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const presentationById = new Map<string, PresentationMoment>([
      ["m-1", { id: "m-1", segments: [makeSpeechCue("m-1", "First line.")] }],
      ["m-2", { id: "m-2", segments: [makeSpeechCue("m-2", "Second line.")] }],
    ]);
    const { Wrapper } = makeWrapper("retake-batch");
    const view = render(
      <Wrapper>
        <StudioAudioRetakeCard
          gameId="g1"
          moment={makeMoment("m-1")}
          momentCue={makeSpeechCue("m-1", "First line.")}
          selectedMomentIds={["m-1", "m-2"]}
          presentationById={presentationById}
          onPausePreview={() => {}}
          onActivatedTake={() => {}}
        />
      </Wrapper>,
    );

    expect(view.getByText(/Batch retake · 2 of 2 selected beats speakable/i)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Urgent / Rushed" }));
    fireEvent.click(view.getByRole("button", { name: "Regenerate 2 selected clips" }));
    await waitFor(() => {
      expect(retakeBody).not.toBeNull();
    });
    expect(retakeBody).toMatchObject({
      momentIds: ["m-1", "m-2"],
      autoActivate: false,
      direction: {
        style: "urgent, rushed, breathless, high stakes",
      },
    });
  });

  test("StudioAudioRetakeCard threads active Studio audience through takes, retake, and activate requests", async () => {
    const requestedUrls: string[] = [];
    const retakeBodies: Array<Record<string, unknown>> = [];
    const activateBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes("/audio/clips/m-dawn/takes")) {
          return Response.json({
            momentId: "m-dawn",
            clipId: "clip-dawn-mystery",
            acceptedText: "Everyone survived the night.",
            speakerName: "The House",
            defaultVoiceId: "google-kore",
            defaultProvider: "gemini",
            activeVersionId: "v1-mystery",
            activeRetakeJob: null,
            takes: [
              {
                versionId: "v1-mystery",
                clipId: "clip-dawn-mystery",
                momentId: "m-dawn",
                sourceHash: "sha-mystery",
                active: true,
                isOriginal: true,
                createdAt: "2026-10-25T00:00:00.000Z",
                durationMs: 1800,
                contentType: "audio/mpeg",
                audioUrl: "/api/admin/production/games/g1/audio/v1-mystery?audience=mystery&thinking=off",
                direction: null,
                costMicrousd: 1000,
                billedMillicredits: 200,
                unpriced: false,
              },
              {
                versionId: "v2-mystery",
                clipId: "clip-dawn-mystery",
                momentId: "m-dawn",
                sourceHash: "sha-mystery",
                active: false,
                isOriginal: false,
                createdAt: "2026-10-25T00:01:00.000Z",
                durationMs: 1950,
                contentType: "audio/mpeg",
                audioUrl: "/api/admin/production/games/g1/audio/v2-mystery?audience=mystery&thinking=off",
                direction: { style: "Quiet suspense", vocalCuesApplied: false },
                costMicrousd: 1200,
                billedMillicredits: 240,
                unpriced: false,
              },
            ],
          });
        }
        if (url.endsWith("/audio/clips/retake")) {
          retakeBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return Response.json({
            jobId: "retake-mystery-1",
            status: "queued",
            momentIds: ["m-dawn"],
            quote: {
              minMillicredits: 2_000,
              maxHoldMillicredits: 4_000,
              estimatedProviderCostMicrousd: 10_000,
              unpriced: false,
              pricingSource: "gemini-tts-v1",
              itemCount: 1,
            },
          });
        }
        if (url.endsWith("/audio/clips/m-dawn/activate")) {
          activateBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return Response.json({
            momentId: "m-dawn",
            clipId: "clip-dawn-mystery",
            activeVersionId: "v2-mystery",
            publicationVersion: "pub-mystery-2",
            audioUrl: "/api/admin/production/games/g1/audio/v2-mystery?audience=mystery&thinking=off",
            durationMs: 1950,
          });
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const { Wrapper } = makeWrapper("retake-audience-mystery");
    const view = render(
      <Wrapper>
        <StudioAudioRetakeCard
          gameId="g1"
          audience="mystery"
          moment={makeMoment("m-dawn")}
          momentCue={makeSpeechCue("m-dawn", "Everyone survived the night.")}
          onPausePreview={() => {}}
          onActivatedTake={() => {}}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(view.getByText("Take #1")).toBeTruthy();
    });
    expect(requestedUrls.some((url) => url.includes("/audio/clips/m-dawn/takes?audience=mystery"))).toBe(true);

    fireEvent.click(view.getByRole("button", { name: "Regenerate clip" }));
    await waitFor(() => {
      expect(retakeBodies).toHaveLength(1);
    });
    expect(retakeBodies[0]).toMatchObject({
      momentIds: ["m-dawn"],
      audience: "mystery",
    });

    fireEvent.click(view.getByRole("button", { name: "Activate Take #1" }));
    await waitFor(() => {
      expect(activateBodies).toHaveLength(1);
    });
    expect(activateBodies[0]).toEqual({
      versionId: "v2-mystery",
      audience: "mystery",
    });
  });

  test("F-007: deferred retake and activation completions ignore stale UI notices and preview callbacks after switching audience or beat", async () => {
    let resolveRetake!: (value: Response) => void;
    let resolveActivate!: (value: Response) => void;
    const retakeDeferred = new Promise<Response>((resolve) => {
      resolveRetake = resolve;
    });
    const activateDeferred = new Promise<Response>((resolve) => {
      resolveActivate = resolve;
    });

    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/audio/clips/m-dawn/takes?audience=mystery")) {
          return Response.json({
            momentId: "m-dawn",
            clipId: "clip-dawn-mystery",
            acceptedText: "Everyone survived the night.",
            speakerName: "The House",
            defaultVoiceId: "google-kore",
            defaultProvider: "gemini",
            activeVersionId: "v1-mystery",
            activeRetakeJob: null,
            takes: [
              {
                versionId: "v1-mystery",
                clipId: "clip-dawn-mystery",
                momentId: "m-dawn",
                sourceHash: "sha-mystery",
                active: true,
                isOriginal: true,
                createdAt: "2026-10-25T00:00:00.000Z",
                durationMs: 1800,
                contentType: "audio/mpeg",
                audioUrl: "/api/admin/production/games/g1/audio/v1-mystery?audience=mystery&thinking=off",
                direction: null,
                costMicrousd: 1000,
                billedMillicredits: 200,
                unpriced: false,
              },
            ],
          });
        }
        if (url.includes("/audio/clips/m-dawn/takes?audience=omniscient")) {
          return Response.json({
            momentId: "m-dawn",
            clipId: "clip-dawn-omni",
            acceptedText: "The Doctor saved Alice.",
            speakerName: "The House",
            defaultVoiceId: "google-kore",
            defaultProvider: "gemini",
            activeVersionId: "v1-omni",
            activeRetakeJob: null,
            takes: [
              {
                versionId: "v1-omni",
                clipId: "clip-dawn-omni",
                momentId: "m-dawn",
                sourceHash: "sha-omni",
                active: true,
                isOriginal: true,
                createdAt: "2026-10-25T00:00:00.000Z",
                durationMs: 1800,
                contentType: "audio/mpeg",
                audioUrl: "/api/admin/production/games/g1/audio/v1-omni?audience=omniscient&thinking=off",
                direction: null,
                costMicrousd: 1000,
                billedMillicredits: 200,
                unpriced: false,
              },
              {
                versionId: "v2-omni",
                clipId: "clip-dawn-omni",
                momentId: "m-dawn",
                sourceHash: "sha-omni",
                active: false,
                isOriginal: false,
                createdAt: "2026-10-25T00:01:00.000Z",
                durationMs: 1900,
                contentType: "audio/mpeg",
                audioUrl: "/api/admin/production/games/g1/audio/v2-omni?audience=omniscient&thinking=off",
                direction: { style: "Tense", vocalCuesApplied: false },
                costMicrousd: 1000,
                billedMillicredits: 200,
                unpriced: false,
              },
            ],
          });
        }
        if (url.includes("/audio/clips/m-other/takes")) {
          return Response.json({
            momentId: "m-other",
            clipId: "clip-other",
            acceptedText: "Another spoken line.",
            speakerName: "Ada",
            defaultVoiceId: "google-kore",
            defaultProvider: "gemini",
            activeVersionId: "v1-other",
            activeRetakeJob: null,
            takes: [],
          });
        }
        if (url.endsWith("/audio/clips/retake")) {
          return retakeDeferred;
        }
        if (url.endsWith("/audio/clips/m-dawn/activate")) {
          return activateDeferred;
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    let retakeQueuedCalls = 0;
    let activatedTakeCalls = 0;
    const { Wrapper } = makeWrapper("retake-stale-context");
    const view = render(
      <Wrapper>
        <StudioAudioRetakeCard
          gameId="g1"
          audience="mystery"
          moment={makeMoment("m-dawn")}
          momentCue={makeSpeechCue("m-dawn", "Everyone survived the night.")}
          onPausePreview={() => {}}
          onActivatedTake={() => {
            activatedTakeCalls++;
          }}
          onRetakeQueued={() => {
            retakeQueuedCalls++;
          }}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(view.getAllByText("Everyone survived the night.").length).toBeGreaterThan(0);
    });

    // Start Mystery retake, then switch audience to Omniscient BEFORE the retake resolves.
    fireEvent.click(view.getByRole("button", { name: "Regenerate clip" }));
    view.rerender(
      <Wrapper>
        <StudioAudioRetakeCard
          gameId="g1"
          audience="omniscient"
          moment={makeMoment("m-dawn")}
          momentCue={makeSpeechCue("m-dawn", "The Doctor saved Alice.")}
          onPausePreview={() => {}}
          onActivatedTake={() => {
            activatedTakeCalls++;
          }}
          onRetakeQueued={() => {
            retakeQueuedCalls++;
          }}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(view.getByText("Take #1")).toBeTruthy();
    });

    // Resolve the stale Mystery retake -> must NOT fire onRetakeQueued or display stale notice on Omniscient.
    await act(async () => {
      resolveRetake(
        Response.json({
          jobId: "retake-stale-1",
          status: "queued",
          momentIds: ["m-dawn"],
          quote: {
            minMillicredits: 2_000,
            maxHoldMillicredits: 4_000,
            estimatedProviderCostMicrousd: 10_000,
            unpriced: false,
            pricingSource: "gemini-tts-v1",
            itemCount: 1,
          },
        }),
      );
      await Promise.resolve();
    });
    expect(retakeQueuedCalls).toBe(0);
    expect(view.queryByText(/Queued retake/i)).toBeNull();

    // Start activation on (m-dawn, omniscient), then switch to beat m-other BEFORE activation resolves.
    fireEvent.click(view.getByRole("button", { name: "Activate Take #1" }));
    view.rerender(
      <Wrapper>
        <StudioAudioRetakeCard
          gameId="g1"
          audience="omniscient"
          moment={makeMoment("m-other")}
          momentCue={makeSpeechCue("m-other", "Another spoken line.")}
          onPausePreview={() => {}}
          onActivatedTake={() => {
            activatedTakeCalls++;
          }}
          onRetakeQueued={() => {
            retakeQueuedCalls++;
          }}
        />
      </Wrapper>,
    );
    await waitFor(() => {
      expect(view.getAllByText("Another spoken line.").length).toBeGreaterThan(0);
    });

    await act(async () => {
      resolveActivate(
        Response.json({
          momentId: "m-dawn",
          clipId: "clip-dawn-omni",
          activeVersionId: "v2-omni",
          publicationVersion: "pub-omni-2",
          audioUrl: "/api/admin/production/games/g1/audio/v2-omni?audience=omniscient&thinking=off",
          durationMs: 1900,
        }),
      );
      await Promise.resolve();
    });
    expect(activatedTakeCalls).toBe(0);
    expect(view.queryByText(/Activated take in preview/i)).toBeNull();
  });

  test("F-007: deferred batch retake ignores stale UI notices and callbacks after batch membership changes while keeping the same inspected beat", async () => {
    let resolveBatchRetake!: (value: Response) => void;
    const batchRetakeDeferred = new Promise<Response>((resolve) => {
      resolveBatchRetake = resolve;
    });
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        if (String(input).endsWith("/audio/clips/retake")) {
          return batchRetakeDeferred;
        }
        return Response.json({});
      },
      { preconnect: originalFetch.preconnect },
    ) as typeof fetch;

    const presentationById = new Map<string, PresentationMoment>([
      ["m-1", { id: "m-1", segments: [makeSpeechCue("m-1", "Line one.")] }],
      ["m-2", { id: "m-2", segments: [makeSpeechCue("m-2", "Line two.")] }],
      ["m-3", { id: "m-3", segments: [makeSpeechCue("m-3", "Line three.")] }],
    ]);
    let retakeQueuedCalls = 0;
    const { Wrapper } = makeWrapper("retake-batch-membership-race");
    const view = render(
      <Wrapper>
        <StudioAudioRetakeCard
          gameId="g1"
          audience="omniscient"
          moment={makeMoment("m-1")}
          momentCue={makeSpeechCue("m-1", "Line one.")}
          selectedMomentIds={["m-1", "m-2"]}
          presentationById={presentationById}
          onPausePreview={() => {}}
          onActivatedTake={() => {}}
          onRetakeQueued={() => {
            retakeQueuedCalls++;
          }}
        />
      </Wrapper>,
    );

    // Queue batch retake for [m-1, m-2], then swap checked membership to [m-1, m-3] while keeping m-1 inspected.
    fireEvent.click(view.getByRole("button", { name: "Regenerate 2 selected clips" }));
    view.rerender(
      <Wrapper>
        <StudioAudioRetakeCard
          gameId="g1"
          audience="omniscient"
          moment={makeMoment("m-1")}
          momentCue={makeSpeechCue("m-1", "Line one.")}
          selectedMomentIds={["m-1", "m-3"]}
          presentationById={presentationById}
          onPausePreview={() => {}}
          onActivatedTake={() => {}}
          onRetakeQueued={() => {
            retakeQueuedCalls++;
          }}
        />
      </Wrapper>,
    );

    await act(async () => {
      resolveBatchRetake(
        Response.json({
          jobId: "retake-batch-stale-1",
          status: "queued",
          momentIds: ["m-1", "m-2"],
          quote: {
            minMillicredits: 4_000,
            maxHoldMillicredits: 8_000,
            estimatedProviderCostMicrousd: 20_000,
            unpriced: false,
            pricingSource: "gemini-tts-v1",
            itemCount: 2,
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(retakeQueuedCalls).toBe(0);
    expect(view.queryByText(/Queued retake/i)).toBeNull();
  });

  test("activating a replacement audio take hot-swaps ProductionPreview audio WITHOUT remounting <Player>", async () => {
    const store = new PreviewAssetStore(builtinHouseImageAssets());
    const baseMoment: PresentationMoment = {
      id: "m-swap",
      segments: [makeSpeechCue("m-swap", "Hold the line.")],
    };
    const trackV1 = {
      id: "track-1",
      clips: [
        {
          momentId: "m-swap",
          speakerId: "p1",
          textHash: "sha256:t1",
          versionId: "v1",
          sha256: "sha256:a1",
          durationMs: 2400,
          url: "https://cdn.example.com/audio/v1.mp3",
        },
      ],
    };
    const trackV2 = {
      id: "track-1",
      clips: [
        {
          momentId: "m-swap",
          speakerId: "p1",
          textHash: "sha256:t1",
          versionId: "v2",
          sha256: "sha256:a2",
          durationMs: 3100,
          url: "https://cdn.example.com/audio/v2.mp3",
        },
      ],
    };

    function HotSwapHarness() {
      const [track, setTrack] = useState(trackV1);
      const anchorRef = useRef<{ momentId: string; offsetMs: number } | { momentId: string; at: "content" } | null>({
        momentId: "m-swap",
        offsetMs: 600,
      });
      const meta = buildPreviewAudioMetadata([baseMoment], track);
      const compiled = compilePresentation({
        source: meta.source,
        selectedIds: ["m-swap"],
        profile: parseTimingProfile(),
        fps: 30,
        assets: meta.assets,
        music: false,
        volume: 0.3,
      });
      const manifest: ReplayManifest = {
        schema: "house.replay-export",
        version: 2,
        game: { id: "g1", slug: "g1", kind: "influence" },
        width: 1280,
        height: 720,
        fps: 30,
        reducedMotion: false,
        profile: parseTimingProfile(),
        thinking: true,
        cues: compiled.cues,
        timeline: compiled.timeline,
        audio: compiled.audio,
        assets: meta.assets,
        staticFiles: {},
        boundary: { eventSequence: 1, publicationCutoff: "2026-12-13T10:00:00.000Z" },
        range: { fromFrame: 0, untilFrame: Math.max(1, Math.ceil((compiled.audio.durationMs * 30) / 1000)) },
        // Mirrors production-workspace.tsx stableAudioRev = "published"
        revision: "sha256:src-1:published",
        dirty: false,
      };
      return (
        <PreviewAssetProvider store={store}>
          <button
            type="button"
            onClick={() => {
              store.evict(["https://cdn.example.com/audio/v1.mp3"]);
              store.merge({
                "https://cdn.example.com/audio/v2.mp3": {
                  path: "blob:v2-audio",
                  sha256: "sha256:a2",
                  durationMs: 3100,
                  mediaType: "audio",
                },
              });
              setTrack(trackV2);
            }}
          >
            Hot-swap take v2
          </button>
          <ProductionPreview
            base={manifest}
            source={meta.source}
            selectedIds={["m-swap"]}
            view="source"
            compiled={compiled}
            onActiveMomentChange={() => {}}
            onViewChange={() => {}}
            emptyLabel="Empty"
            readAnchor={() => anchorRef.current}
            onAnchorChange={(next) => {
              anchorRef.current = next;
            }}
            playback={{ muted: true, volume: 0.5 }}
            onPlaybackChange={() => {}}
            renderLayout={(monitor, transport) => (
              <div>
                {monitor}
                {transport}
              </div>
            )}
            onOpenHints={() => {}}
            characterShortcuts
            keyboardAvailable={() => true}
          />
        </PreviewAssetProvider>
      );
    }

    const view = render(<HotSwapHarness />);
    const previewRoot = view.container.querySelector("[data-production-preview]") as HTMLElement;
    const playerHostBefore = previewRoot.querySelector("[data-preview-moment]")?.firstElementChild;
    expect(playerHostBefore).toBeTruthy();
    expect(previewRoot.getAttribute("data-preview-revision")).toBe("sha256:src-1:published");

    // Trigger hot-swap from v1 -> v2
    fireEvent.click(view.getByRole("button", { name: "Hot-swap take v2" }));

    await waitFor(() => {
      expect(store.getSnapshot().assets["https://cdn.example.com/audio/v1.mp3"]).toBeUndefined();
      expect(store.getSnapshot().assets["https://cdn.example.com/audio/v2.mp3"]?.path).toBe("blob:v2-audio");
    });

    // Exact same <Player> DOM host instance remained mounted (zero remount!)
    const playerHostAfter = previewRoot.querySelector("[data-preview-moment]")?.firstElementChild;
    expect(playerHostAfter).toBe(playerHostBefore);
    expect(previewRoot.getAttribute("data-preview-revision")).toBe("sha256:src-1:published");
  });
});

describe("Phase 2 Studio UI — Task Drawer Retakes, Credit Pills & Spend Piggyback", () => {
  test("renders audio_clip_retake tasks, clip progress, credit/unpriced badges, jump-to-beat audio, and ingests piggybacked sessionSpend", async () => {
    const sessionId = getStudioSessionId();
    const queueResponse: StudioTaskQueueResponse = {
      tasks: [
        {
          id: "task-retake-1",
          kind: "audio_clip_retake",
          gameId: "g1",
          status: "running",
          target: { momentId: "m-retake-7", label: "Arden · Round 1 Lobby" },
          progress: { completed: 1, total: 3, pct: 33, step: "synthesizing_take" },
          costUsd: 0.02,
          budgetUsd: 0.1,
          costMicrousd: 20_000,
          billedMillicredits: 4_000,
          unpriced: false,
          failure: null,
          retryable: false,
          cancellable: false,
          createdAt: "2026-12-13T10:00:00.000Z",
          updatedAt: "2026-12-13T10:01:00.000Z",
        },
        {
          id: "task-visual-2",
          kind: "visual_scene",
          gameId: "g1",
          status: "succeeded",
          target: { sceneKey: "lobby-1", label: "Lobby" },
          progress: { completed: 1, total: 1, pct: 100, step: "verified" },
          costUsd: null,
          budgetUsd: null,
          costMicrousd: null,
          billedMillicredits: null,
          unpriced: true,
          failure: null,
          retryable: false,
          cancellable: false,
          createdAt: "2026-12-13T10:00:00.000Z",
          updatedAt: "2026-12-13T10:02:00.000Z",
        },
      ],
      summary: { active: 1, failed: 0, needsReconciliation: 0, succeeded: 1 },
      stalePins: { visualsBehind: false, audioBehind: false },
      sessionSpend: {
        sessionId,
        heldMillicredits: 4_000,
        settledMillicredits: 16_000,
        providerCostMicrousd: 80_000,
        activeHolds: 1,
        unpricedCount: 1,
        uncertainCount: 0,
        byKind: {},
      },
    };

    // fetchStudioTasks decodes & pushes piggybacked sessionSpend into live store
    const decoded = await fetchStudioTasks(async () => queueResponse as never, { gameId: "g1" });
    expect(formatStudioTaskProgress(decoded.tasks[0]!)).toBe("1/3 clips · 33% · synthesizing take");
    expect(formatStudioTaskCreditBadge(decoded.tasks[0]!)).toEqual({ label: "4 cr", unpriced: false });
    expect(formatStudioTaskCreditBadge(decoded.tasks[1]!)).toEqual({ label: "Unpriced", unpriced: true });
    expect(getStudioSessionSpendSnapshot().summary.settledMillicredits).toBe(16_000);
    expect(getStudioSessionSpendSnapshot().summary.heldMillicredits).toBe(4_000);

    // Render StudioTaskDrawer and verify audio_clip_retake card, credit pills, warning banner, and jump callback
    let jumpedMomentId: string | undefined;
    let dismissedWarning = false;
    const { Wrapper } = makeWrapper("task-drawer");
    const view = render(
      <Wrapper>
        <StudioTaskDrawer
          open
          gameId="g1"
          data={decoded}
          isFetching={false}
          error={null}
          warningBanner="Voice audio was not queued: Insufficient credits"
          onDismissWarning={() => {
            dismissedWarning = true;
          }}
          refreshingPins={false}
          onRefreshQueue={async () => {}}
          onRefreshPins={async () => {}}
          onClose={() => {}}
          onJumpToAudioBeat={(momentId) => {
            jumpedMomentId = momentId;
          }}
        />
      </Wrapper>,
    );

    expect(view.getByText("Partial media queue notice")).toBeTruthy();
    expect(view.getByText("Voice audio was not queued: Insufficient credits")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Dismiss notice" }));
    expect(dismissedWarning).toBe(true);

    expect(view.getByText("Audio Retake")).toBeTruthy();
    expect(view.getByText("1/3 clips · 33% · synthesizing take")).toBeTruthy();
    expect(view.getByText("4 cr")).toBeTruthy();
    expect(view.getByText("Unpriced")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Open beat audio" }));
    expect(jumpedMomentId).toBe("m-retake-7");
  });

  test("top command bar gives session spend a dedicated non-overlapping track on desktop and wrap-safe mobile rows", () => {
    const css = readFileSync(
      resolve(import.meta.dir, "../app/admin/production/workspace.module.css"),
      "utf8",
    );
    // Desktop: left takes flexible 1fr while center, credit, and actions get independent auto tracks
    expect(css).toContain('grid-template-columns: minmax(0, 1fr) auto auto auto;');
    expect(css).toContain('grid-template-areas: "left center credit actions";');
    expect(css).not.toContain("grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);");
    // Action buttons (including Diary Room) never wrap onto two lines
    expect(css).toMatch(/\.studio \.commands > button\s*\{[^}]*white-space:\s*nowrap;/);
    // Medium screens split cleanly into two non-overlapping rows (left+actions, center+credit)
    expect(css).toContain('@media (max-width: 1279px)');
    expect(css).toContain('"left actions"');
    expect(css).toContain('"center credit"');
    // Mobile <= 700px uses flex-wrap with overflow: visible so title and spend pill never clip off-screen
    expect(css).toMatch(
      /@media \(max-width: 700px\)[\s\S]*?\.commandBar\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;[^}]*overflow:\s*visible;/,
    );
    expect(css).not.toMatch(/\.sessionSpendMain\s*\{[^}]*max-width:\s*118px;/);
  });
});
