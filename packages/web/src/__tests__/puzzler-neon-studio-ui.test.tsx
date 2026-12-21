import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import { assembleProductionCatalog } from "@influence/engine/production-moments";
import type { ProductionBoardMode } from "@influence/engine/production-moments/settings";
import type { StudioMediaPlanResponse } from "@influence/engine/production-studio-contracts";
import type { PuzzlerSource } from "../lib/puzzler-api";
import { setApiBase } from "../lib/api";
import {
  bindPuzzlerProductionPresentation,
  buildPreviewAudioMetadata,
  type LoadedProductionSource,
  type ProductionLibraryGame,
} from "../lib/production-studio";
import { recordingIdentity } from "../lib/replay-export/generated-audio";
import { AdminSessionProvider } from "../app/admin/admin-session";
import { StudioMediaPlannerModal } from "../app/admin/production/studio-media-planner-modal";
import { StudioInspector } from "../app/admin/production/studio-inspector";
import { StudioOpsDrawer } from "../app/admin/production/studio-ops-drawer";
import { initialRecipe } from "../app/admin/production/studio-cut-rules";
import { compilePresentation } from "../lib/replay-export/presentation";
import { loadProductionReplaySource } from "../lib/replay-export/production-source";
import { parseTimingProfile } from "../lib/replay-export/timing";

const originalFetch = globalThis.fetch;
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
      value: (dom as unknown as Record<string, unknown>)[key],
    });
  }
  if (!("showModal" in dom.HTMLDialogElement.prototype)) {
    Object.defineProperty(dom.HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    });
  }
  if (!("close" in dom.HTMLDialogElement.prototype)) {
    Object.defineProperty(dom.HTMLDialogElement.prototype, "close", {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.removeAttribute("open");
      },
    });
  }
}

function restoreDom() {
  cleanup();
  dom?.happyDOM?.close();
  for (const [key, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, key, desc);
    else delete (globalThis as Record<string, unknown>)[key];
  }
}

function createPuzzlerFixture(): {
  game: ProductionLibraryGame;
  loaded: LoadedProductionSource;
  puzzlerSource: PuzzlerSource;
} {
  const puzzlerSource: PuzzlerSource = {
    gameId: "puzzler-ui-1",
    versionDigest: `sha256:${"1".repeat(64)}`,
    rendererDigest: `sha256:${"2".repeat(64)}`,
    sourceDigest: `sha256:${"3".repeat(64)}`,
    status: "completed",
    audience: { kind: "combined" },
    seats: [
      { id: "p1", name: "Aria", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
      { id: "p2", name: "Bram", avatarUrl: null, fullBodyReferenceUrl: null, headPosition: null, portraitCrop: null },
    ],
    assets: [],
    moments: [
      {
        id: "event-1-1",
        ordinal: 1,
        scene: {
          kind: "rules",
          title: "Signal Auction",
          rules: ["Bid secretly for seat priority.", "Highest reserve claims first turn."],
        },
      },
      {
        id: "event-2-1",
        ordinal: 2,
        scene: {
          kind: "conversation",
          title: "Floor",
        },
        speech: {
          speakerId: "p1",
          previousSpeakerId: null,
          channelKind: "lobby",
          participants: ["p1", "p2"],
          text: "I will open with a steady bid.",
          addressedPlayerId: null,
          replyToPlayerId: null,
        },
        thinking: {
          actorId: "p1",
          text: "Hold back two tokens for the final draw.",
        },
      },
    ],
  };

  const catalog = assembleProductionCatalog({
    gameId: "puzzler-ui-1",
    gameKind: "puzzler",
    audience: "omniscient",
    sources: [
      {
        kind: "puzzler-moment",
        momentId: "event-1-1",
        eventSequence: 1,
        momentKind: "rules",
        order: { anchor: 1, offset: 1 },
      },
      {
        kind: "puzzler-moment",
        momentId: "event-2-1",
        eventSequence: 2,
        momentKind: "conversation",
        order: { anchor: 2, offset: 2 },
        actorId: "p1",
        thinking: "Hold back two tokens for the final draw.",
        defaultThinking: true,
      },
    ],
  });

  const presentation = bindPuzzlerProductionPresentation(puzzlerSource, catalog, "auto");
  const loaded: LoadedProductionSource = {
    snapshot: {
      projectionVersion: 1,
      gameId: "puzzler-ui-1",
      gameKind: "puzzler",
      audience: "omniscient",
      thinking: true,
      throughEventSequence: 3,
      versionDigest: puzzlerSource.versionDigest,
      sourceDigest: puzzlerSource.sourceDigest,
      publicationCutoff: "2026-12-01T00:00:00.000Z",
      sourceHash: `sha256:${"4".repeat(64)}`,
    },
    status: "completed",
    title: "Signal Auction",
    catalog,
    presentation,
    annotations: [],
    puzzlerSource,
  };

  const game: ProductionLibraryGame = {
    id: "puzzler-ui-1",
    slug: "signal-auction-1",
    gameKind: "puzzler",
    status: "completed",
    createdAt: "2026-12-01T00:00:00.000Z",
    hidden: true,
    playerCount: 2,
    title: "Signal Auction",
    namingStatus: null,
    needsAttention: false,
    recovery: null,
    capabilities: {
      visualRead: false,
      sceneRepair: false,
      editorial: true,
      policy: false,
      resume: false,
      influenceRecovery: false,
      formRepair: false,
      episodeRead: false,
      episodeEdit: false,
      trailerRead: false,
      trailerRender: false,
    },
  };

  return { game, loaded, puzzlerSource };
}

describe("Puzzler × Neon Producer Studio UI", () => {
  beforeEach(() => {
    installDom();
    setApiBase("http://localhost");
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await new Promise((resolve) => setTimeout(resolve, 0));
    restoreDom();
  });

  test("bindPuzzlerProductionPresentation + recordingIdentity + buildPreviewAudioMetadata support speech, thinking, narrator, and boardMode", () => {
    const { loaded, puzzlerSource } = createPuzzlerFixture();
    expect(loaded.presentation.map((m) => m.id)).toEqual([
      "event-1-1:narrator",
      "event-2-1:thinking",
      "event-2-1",
    ]);

    const narratorRec = recordingIdentity(loaded.presentation[0]!.segments[0]!);
    expect(narratorRec?.speakerId).toBeNull();
    expect(narratorRec?.text).toContain("Bid secretly");

    const thinkingRec = recordingIdentity(loaded.presentation[1]!.segments[0]!);
    expect(thinkingRec).toEqual({
      messageId: "event-2-1:thinking",
      speakerId: "p1",
      text: "Hold back two tokens for the final draw.",
    });

    const speechRec = recordingIdentity(loaded.presentation[2]!.segments[0]!);
    expect(speechRec).toEqual({
      messageId: "event-2-1",
      speakerId: "p1",
      speaker: "Aria",
      text: "I will open with a steady bid.",
    });

    // boardMode propagates into compiled Puzzler cues cleanly
    const shown = bindPuzzlerProductionPresentation(puzzlerSource, loaded.catalog, "show");
    for (const moment of shown) {
      const pic = moment.segments[0]!.picture;
      expect(pic.kind).toBe("puzzler");
      if (pic.kind === "puzzler") expect(pic.boardMode).toBe("show");
    }

    // buildPreviewAudioMetadata attaches all 3 Puzzler beat types synchronously
    const meta = buildPreviewAudioMetadata(loaded.presentation, {
      id: "track-puzzler-1",
      clips: [
        {
          momentId: "event-1-1:narrator",
          speakerId: null,
          textHash: "a".repeat(64),
          versionId: "v-narrator",
          sha256: "1".repeat(64),
          durationMs: 2200,
          url: "/api/admin/production/games/puzzler-ui-1/audio/v-narrator?audience=omniscient&thinking=on",
        },
        {
          momentId: "event-2-1:thinking",
          speakerId: "p1",
          textHash: "b".repeat(64),
          versionId: "v-think",
          sha256: "2".repeat(64),
          durationMs: 1800,
          url: "/api/admin/production/games/puzzler-ui-1/audio/v-think?audience=omniscient&thinking=on",
        },
        {
          momentId: "event-2-1",
          speakerId: "p1",
          textHash: "c".repeat(64),
          versionId: "v-speech",
          sha256: "3".repeat(64),
          durationMs: 1600,
          url: "/api/admin/production/games/puzzler-ui-1/audio/v-speech?audience=omniscient&thinking=on",
        },
      ],
    });
    expect(meta.clips).toHaveLength(3);
    expect(meta.source[0]!.segments[0]!.timing.recording?.durationMs).toBe(2200);
    expect(meta.source[1]!.segments[0]!.timing.recording?.durationMs).toBe(1800);
    expect(meta.source[2]!.segments[0]!.timing.recording?.durationMs).toBe(1600);
    expect(meta.source[0]!.segments[0]!.timing.speech).not.toBeNull();
    expect(meta.source[0]!.segments[0]!.speech?.speaker).toBe("The House");

    // Regression: compilePresentation must accept Puzzler narrator/thinking/speech recordings
    // without throwing "Recording requires a spoken cue and positive duration"
    const compiled = compilePresentation({
      source: meta.source,
      selectedIds: ["event-1-1:narrator", "event-2-1:thinking", "event-2-1"],
      profile: parseTimingProfile({}),
      fps: 30,
      assets: {},
      music: false,
    });
    expect(compiled.moments).toHaveLength(3);
    expect(compiled.audio.clips).toHaveLength(3);
    expect(compiled.timeline.every((t) => t.endFrame > t.startFrame)).toBe(true);
  });

  test("loadProductionReplaySource for Puzzler requests limit <= 100 matching API window bounds", async () => {
    const { loaded, puzzlerSource } = createPuzzlerFixture();
    const bodies: Array<Record<string, unknown>> = [];
    const result = await loadProductionReplaySource(
      async <T,>(_path: string, init?: { method?: string; body?: unknown }): Promise<T> => {
        if (init?.body && typeof init.body === "object") {
          bodies.push(init.body as Record<string, unknown>);
        }
        return {
          snapshot: loaded.snapshot,
          status: loaded.status,
          title: loaded.title,
          catalog: loaded.catalog,
          puzzlerSource,
          annotations: [],
          totalMoments: loaded.catalog.moments.length,
          nextOffset: null,
        } as T;
      },
      {
        gameId: "puzzler-ui-1",
        gameKind: "puzzler",
        audience: "omniscient",
        thinking: true,
      },
    );
    expect(result.title).toBe("Signal Auction");
    expect(bodies).toHaveLength(1);
    expect(Number(bodies[0]!.limit)).toBeGreaterThanOrEqual(1);
    expect(Number(bodies[0]!.limit)).toBeLessThanOrEqual(100);
  });

  test("StudioMediaPlannerModal with gameKind='puzzler' focuses on Voice Audio and disables Visual Scenes", async () => {
    const planRequests: unknown[] = [];
    const planResponse: StudioMediaPlanResponse = {
      planHash: "f".repeat(64),
      momentCount: 2,
      visuals: {
        requested: false,
        missingScenes: [],
        staleScenes: [],
        activeScenes: [],
        readyScenes: [],
        nonSceneMomentCount: 2,
        quote: {
          minMillicredits: 0,
          maxHoldMillicredits: 0,
          estimatedProviderCostMicrousd: 0,
          unpriced: false,
          pricingSource: "none",
          itemCount: 0,
        },
      },
      audio: {
        requested: true,
        unvoicedMomentIds: ["event-2-1:thinking", "event-2-1"],
        voicedMomentIds: [],
        nonSpeakableMomentIds: [],
        activeTrackId: null,
        activeTrackStatus: null,
        hasGeminiClips: true,
        quote: {
          minMillicredits: 400,
          maxHoldMillicredits: 800,
          estimatedProviderCostMicrousd: 2000,
          unpriced: false,
          pricingSource: "audio-tts-gemini-standard",
          itemCount: 2,
        },
      },
      totalQuote: {
        minMillicredits: 400,
        maxHoldMillicredits: 800,
        estimatedProviderCostMicrousd: 2000,
        unpriced: false,
        pricingSource: "audio-tts-gemini-standard",
        itemCount: 2,
      },
    };

    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) planRequests.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(planResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <AdminSessionProvider scope="puzzler-test">
          <StudioMediaPlannerModal
            open
            gameId="puzzler-ui-1"
            gameKind="puzzler"
            audience="omniscient"
            thinking
            momentIds={["event-2-1:thinking", "event-2-1"]}
            onClose={() => {}}
            onEnqueued={() => {}}
          />
        </AdminSessionProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(planRequests.length).toBeGreaterThan(0);
    });
    expect(view.getByText("Generate Voice Audio")).toBeTruthy();
    expect(view.getByText(/Puzzler room artwork is authored per game version/i)).toBeTruthy();
    expect((planRequests[0] as { visuals: boolean; audio: boolean }).visuals).toBe(false);
    expect((planRequests[0] as { visuals: boolean; audio: boolean }).audio).toBe(true);
  });

  test("StudioInspector and StudioOpsDrawer expose Puzzler boardMode controls and resolve Puzzler thought/narrator copy", async () => {
    const { game, loaded } = createPuzzlerFixture();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const boardModeChanges: ProductionBoardMode[] = [];

    const thinkingMoment = loaded.catalog.moments[1]!;
    const inspector = render(
      <QueryClientProvider client={queryClient}>
        <AdminSessionProvider scope="puzzler-inspector-test">
          <StudioInspector
            inspectorRef={{ current: null }}
            tab="beat"
            onTabChange={() => {}}
            game={game}
            audience="omniscient"
            sourceThinking
            loaded={loaded}
            inspected={thinkingMoment}
            annotation={{ momentId: thinkingMoment.id, tags: {}, revision: 0 }}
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
            availableKinds={["scene", "thinking", "speech"]}
            availableScopes={[]}
            selectionError={null}
            selectedCount={3}
            cutDurationFrames={180}
            fps={30}
            cutNeedsReview={false}
            refreshing={false}
            onRefreshTags={async () => {}}
            onWatchCut={() => {}}
            contextSceneId={null}
            onRefreshPublishedVisuals={async () => {}}
            onOpenRecovery={() => {}}
            boardMode="auto"
            onBoardModeChange={(next) => boardModeChanges.push(next)}
            audioStatusLabel="No voice track yet"
            audioError={null}
            onReloadAudio={() => {}}
            importingRecordings={false}
            speechImport={null}
            onImportRecordings={async () => {}}
            onRemoveLocalRecordings={() => {}}
          />
        </AdminSessionProvider>
      </QueryClientProvider>,
    );

    // Beat tab resolves Aria as speaker and displays thinking copy + Stage & Board card
    expect(inspector.getByText("Aria")).toBeTruthy();
    expect(inspector.getByText("Hold back two tokens for the final draw.")).toBeTruthy();
    expect(inspector.getByText("Stage & Board")).toBeTruthy();

    // Switch to Visual tab: renders Puzzler stage card + boardMode selector (not Influence/Werewolf scene repair)
    inspector.rerender(
      <QueryClientProvider client={queryClient}>
        <AdminSessionProvider scope="puzzler-inspector-test">
          <StudioInspector
            inspectorRef={{ current: null }}
            tab="visual"
            onTabChange={() => {}}
            game={game}
            audience="omniscient"
            sourceThinking
            loaded={loaded}
            inspected={thinkingMoment}
            annotation={{ momentId: thinkingMoment.id, tags: {}, revision: 0 }}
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
            availableKinds={["scene", "thinking", "speech"]}
            availableScopes={[]}
            selectionError={null}
            selectedCount={3}
            cutDurationFrames={180}
            fps={30}
            cutNeedsReview={false}
            refreshing={false}
            onRefreshTags={async () => {}}
            onWatchCut={() => {}}
            contextSceneId={null}
            onRefreshPublishedVisuals={async () => {}}
            onOpenRecovery={() => {}}
            boardMode="auto"
            onBoardModeChange={(next) => boardModeChanges.push(next)}
            audioStatusLabel="No voice track yet"
            audioError={null}
            onReloadAudio={() => {}}
            importingRecordings={false}
            speechImport={null}
            onImportRecordings={async () => {}}
            onRemoveLocalRecordings={() => {}}
          />
        </AdminSessionProvider>
      </QueryClientProvider>,
    );

    expect(inspector.getByText(/Puzzler room artwork and presenter overlays/i)).toBeTruthy();
    expect(inspector.getByText("Board visibility")).toBeTruthy();
    const inspectorBoardTrigger = inspector.getAllByRole("combobox").find((node) =>
      node.textContent?.includes("Auto (show when active)"),
    );
    expect(inspectorBoardTrigger).toBeTruthy();
    await act(async () => {
      fireEvent.click(inspectorBoardTrigger!);
    });
    await act(async () => {
      fireEvent.click(inspector.getByRole("option", { name: "Hide board" }));
    });
    expect(boardModeChanges).toEqual(["hide"]);
    await act(async () => {
      inspector.unmount();
    });

    // StudioOpsDrawer Presentation section also surfaces Board visibility for Puzzler
    const updatedSettings: Array<{ boardMode?: ProductionBoardMode }> = [];
    const ops = render(
      <StudioOpsDrawer
        section="presentation"
        onSelectSection={() => {}}
        onClose={() => {}}
        game={game}
        audience="public"
        loaded={loaded}
        view="source"
        onChangeView={() => {}}
        settings={{
          width: 1280,
          height: 720,
          fps: 30,
          reducedMotion: false,
          music: true,
          volume: 0.3,
          boardMode: "auto",
          profile: parseTimingProfile(),
        }}
        onUpdateSettings={(next) => updatedSettings.push(next)}
        onTimingChange={() => {}}
        scopeControls={null}
        onPauseForControlChange={() => {}}
        onResetLayout={() => {}}
        characterShortcuts
        onCharacterShortcutsChange={() => {}}
        selectedCount={3}
        cutDurationFrames={180}
        hasBase
        selectionError={null}
        cutConflict={false}
        cutNeedsReview={false}
        reviewPending={false}
        refreshing={false}
        onRefreshTags={async () => {}}
        onReviewRefreshedCut={() => {}}
        selectionOperation={undefined}
        cloudOperation={undefined}
        cloudBusy={false}
        exportCommand={null}
        onDownloadSelection={async () => {}}
        onOrderCloudRender={async () => {}}
        gamePanels={{}}
        notice={null}
      />,
    );

    expect(ops.getByText(/Thinking is unavailable in Public/i)).toBeTruthy();
    const boardSelectTrigger = ops.getAllByRole("combobox").find((node) =>
      node.textContent?.includes("Auto (show when active)"),
    );
    expect(boardSelectTrigger).toBeTruthy();
    await act(async () => {
      fireEvent.click(boardSelectTrigger!);
    });
    const showOption = ops.getByRole("option", { name: "Always show board" });
    await act(async () => {
      fireEvent.click(showOption);
    });
    expect(updatedSettings.at(-1)?.boardMode).toBe("show");
    await act(async () => {
      ops.unmount();
    });
  });
});
