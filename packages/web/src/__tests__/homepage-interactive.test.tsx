import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { AGENT_EDITOR_DRAFT_VERSION } from "../app/dashboard/agents/agent-editor-storage";
import { readCampaignIdea } from "../components/campaigns/season-one-entry";
import { HomepageAiBar } from "../components/home/homepage-ai-bar";
import { HomepageBroadcastStage } from "../components/home/homepage-broadcast-stage";
import { HomepageHero } from "../components/home/homepage-hero";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import type { PublicHomepageScenesSnapshot } from "../lib/api";
import { RuntimeConfigProvider } from "../lib/runtime-config";

const pushedRoutes: string[] = [];
mock.module("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => pushedRoutes.push(href),
    replace: (href: string) => pushedRoutes.push(href),
  }),
}));

const BASE_RUNTIME_CONFIG = {
  TURNSTILE_SITE_KEY: "",
  PRIVY_APP_ID: "",
  CLERK_PUBLISHABLE_KEY: "",
  MANAGED_AUTH_MODE: "full" as const,
  API_URL: "",
  WS_URL: "",
  MCP_OAUTH_RESOURCE_URI: "",
  ADMIN_ADDRESS: "",
  EPHEMERAL: false,
  EPHEMERAL_PR: "",
};

const SAMPLE_SCENES: PublicHomepageScenesSnapshot = {
  schemaVersion: 1,
  generatedAt: "2026-12-06T12:00:00.000Z",
  influence: [
    {
      id: "inf-1:cut-1",
      gameId: "inf-1",
      gameSlug: "abacus-spill",
      gameKind: "influence",
      gameTitle: "Abacus, Static, and Spill",
      cutTitle: "The Abacus Deal",
      phaseLabel: "Round 3 · Mingle",
      replayHref: "/games/abacus-spill/replay?seq=10",
      completedAt: "2026-12-06T12:00:00.000Z",
      backdropUrl: "/home/influence-home-background.png",
      actors: [
        { playerId: "p1", name: "Claudia", avatarUrl: "/avatars/claudia-avatar.png", cutoutUrl: "/avatars/claudia-cutout.png", personaKey: "claudia" },
        { playerId: "p2", name: "Milo", avatarUrl: "/avatars/milo.png", cutoutUrl: "/avatars/milo.png", personaKey: "milo" },
      ],
      beats: [
        {
          id: "i:dialogue:10",
          speakerId: "p1",
          speakerName: "Claudia",
          thinking: "Lock his vote before revealing mine.",
          speech: "Tell me where your first vote goes.",
          audioUrl: "/api/games/inf-1/audio/v1?audience=public&thinking=off",
        },
        {
          id: "i:dialogue:11",
          speakerId: "p2",
          speakerName: "Milo",
          thinking: "She might flip tomorrow.",
          speech: "Deal. We survive tonight together.",
          audioUrl: "/api/games/inf-1/audio/v2?audience=public&thinking=off",
        },
      ],
    },
  ],
  werewolf: [
    {
      id: "wolf-1:wcut-1",
      gameId: "wolf-1",
      gameSlug: "hazy-ruby-sand",
      gameKind: "werewolf",
      gameTitle: "Hazy Ruby Sand",
      cutTitle: "The Seer Claim",
      phaseLabel: "Day 1 · Village",
      replayHref: "/games/hazy-ruby-sand/replay?mode=mystery&cursor=3",
      completedAt: "2026-12-06T15:00:00.000Z",
      backdropUrl: "/visual/werewolf/rooms-v1/village-hall.webp",
      actors: [
        { playerId: "w1", name: "Kaiya", avatarUrl: "/avatars/kaiya.png", cutoutUrl: "/avatars/kaiya.png", personaKey: "kaiya" },
        { playerId: "w2", name: "Marlow", avatarUrl: "/avatars/marlow.png", cutoutUrl: "/avatars/marlow.png", personaKey: "marlow" },
      ],
      beats: [
        {
          id: "w:2",
          speakerId: "w1",
          speakerName: "Kaiya",
          thinking: null,
          speech: "I checked Marlow last night. He is a wolf.",
          audioUrl: null,
        },
      ],
    },
  ],
};

function makeAuthState(opts: {
  ready?: boolean;
  authenticated?: boolean;
  userId?: string | null;
  withHydratedAccount?: boolean;
} = {}): InfluenceAuthState {
  const authenticated = opts.authenticated ?? false;
  const userId = opts.userId ?? (authenticated ? "u-1" : null);
  return {
    ready: opts.ready ?? true,
    authenticated,
    token: authenticated ? `tok-${userId}` : null,
    tokenClaims: authenticated && userId ? { userId } : null,
    account: authenticated && opts.withHydratedAccount && userId ? { id: userId } : null,
    login: async () => {},
    logout: async () => {},
    openSignIn: () => {},
    refreshAccount: async () => {},
  } as unknown as InfluenceAuthState;
}

const domKeys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLTextAreaElement",
  "Element",
  "Node",
  "Event",
  "InputEvent",
  "KeyboardEvent",
  "PointerEvent",
  "sessionStorage",
] as const;

const savedDescriptors = new Map(
  domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
const originalFetch = globalThis.fetch;

let happyWindow: Window;

beforeEach(() => {
  pushedRoutes.length = 0;
  happyWindow = new Window({ url: "https://thehouse.game/" });
  for (const key of domKeys) {
    const val =
      key === "window"
        ? happyWindow
        : key === "PointerEvent"
          ? happyWindow.PointerEvent ?? happyWindow.MouseEvent
          : happyWindow[key];
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: val,
    });
  }
  globalThis.fetch = Object.assign(
    async () => new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } }),
    { preconnect: originalFetch.preconnect },
  );
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  globalThis.fetch = originalFetch;
  happyWindow.close();
  for (const key of domKeys) {
    const descriptor = savedDescriptors.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

describe("HomepageBroadcastStage", () => {
  test("renders SSR Influence scene with Thinking + Said and switches cleanly to Werewolf", () => {
    const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);

    expect(view.getByText(/Thinking · Claudia/)).toBeTruthy();
    expect(view.getByText(/Lock his vote before revealing mine/)).toBeTruthy();
    expect(view.getByText(/Tell me where your first vote goes/)).toBeTruthy();
    expect(view.getByRole("link", { name: /Watch/ }).getAttribute("href")).toBe(
      "/games/abacus-spill/replay?seq=10",
    );

    // Single-scene multi-beat Influence game still exposes Next moment control
    fireEvent.click(view.getByRole("button", { name: "Next moment" }));
    expect(view.getByText(/Deal\. We survive tonight together/)).toBeTruthy();

    // Switch to Werewolf button (aria-pressed)
    const wolfBtn = view.getByRole("button", { name: "Werewolf" });
    fireEvent.click(wolfBtn);
    expect(wolfBtn.getAttribute("aria-pressed")).toBe("true");
    expect(view.getByText(/I checked Marlow last night/)).toBeTruthy();
    expect(view.queryByText(/Thinking ·/)).toBeNull();
    expect(view.getByRole("link", { name: /Watch/ }).getAttribute("href")).toBe(
      "/games/hazy-ruby-sand/replay?mode=mystery&cursor=3",
    );
  });

  test("falls back from cutout to avatar to monogram initials without infinite retry loops (F-003)", () => {
    const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);
    const claudiaImg = view.getByAltText("Claudia") as HTMLImageElement;
    expect(claudiaImg.getAttribute("src")).toBe("/avatars/claudia-cutout.png");

    // 1st failure: falls back to avatarUrl
    fireEvent.error(claudiaImg);
    const fallbackImg = view.getByAltText("Claudia") as HTMLImageElement;
    expect(fallbackImg.getAttribute("src")).toBe("/avatars/claudia-avatar.png");

    // 2nd failure: stops retrying images and renders initials monogram
    fireEvent.error(fallbackImg);
    expect(view.queryByAltText("Claudia")).toBeNull();
    expect(view.getByText("CL")).toBeTruthy();
  });

  test("ignores stale audio play rejections after switching beats (F-011)", async () => {
    const view = render(<HomepageBroadcastStage initialScenes={SAMPLE_SCENES} />);
    const audioEl = view.container.querySelector("audio")!;
    let rejectFirst!: (reason?: unknown) => void;
    let playCall = 0;
    audioEl.play = () => {
      playCall += 1;
      if (playCall === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      return Promise.resolve();
    };
    audioEl.pause = () => {};

    const audioToggle = view.getByRole("button", { name: "Unmute scene audio" });
    fireEvent.click(audioToggle);
    expect(audioToggle.getAttribute("aria-pressed")).toBe("true");

    // Switch beat before first play promise rejects
    fireEvent.click(view.getByRole("button", { name: "Next moment" }));
    fireEvent.click(view.getByRole("button", { name: "Play scenes" }));

    await act(async () => {
      rejectFirst(new Error("stale failure"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Audio must remain enabled for the newer beat
    expect(view.getByRole("button", { name: "Mute scene audio" }).getAttribute("aria-pressed")).toBe("true");
  });

  test("shows clean empty stage with zero hardcoded dev characters when env has no ready cuts", () => {
    const emptySnapshot: PublicHomepageScenesSnapshot = {
      schemaVersion: 1,
      generatedAt: "2026-12-06T12:00:00.000Z",
      influence: [],
      werewolf: [],
    };
    const view = render(<HomepageBroadcastStage initialScenes={emptySnapshot} />);

    expect(view.getByText("The stage is set.")).toBeTruthy();
    expect(view.queryByText(/Thinking ·/)).toBeNull();
    expect(view.queryByText("Marlow Reed")).toBeNull();
    expect(view.queryByText("Vivienne Ashcombe")).toBeNull();
  });

  test("renders SSR server HTML with curated quote and empty fallback cleanly (F-017)", () => {
    const populatedHtml = renderToStaticMarkup(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <HomepageHero initialScenes={SAMPLE_SCENES} recentUpdates={[]} />
      </RuntimeConfigProvider>,
    );
    expect(populatedHtml).toContain("Tell me where your first vote goes.");
    expect(populatedHtml).toContain("/games/abacus-spill/replay?seq=10");

    const emptyHtml = renderToStaticMarkup(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <HomepageHero initialScenes={null} recentUpdates={[]} />
      </RuntimeConfigProvider>,
    );
    expect(emptyHtml).toContain("The stage is set.");
  });
});

describe("HomepageAiBar", () => {
  test("picks a spark from Ideas, manages Escape focus, and routes directly into /agents/create?idea=<id>", async () => {
    const view = render(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: false })}>
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    const ideasTrigger = view.getByRole("button", { name: "Ideas" });
    fireEvent.click(ideasTrigger);
    const dialog = view.getByRole("dialog", { name: "Character ideas" });
    const sparkButtons = dialog.querySelectorAll("button[aria-pressed]");
    expect(sparkButtons.length).toBeGreaterThan(0);

    // Escape closes dialog and restores focus to trigger (F-016)
    fireEvent.keyDown(document, { key: "Escape" });
    expect(view.queryByRole("dialog", { name: "Character ideas" })).toBeNull();
    expect(document.activeElement).toBe(ideasTrigger);

    // Reopen, pick spark, and submit
    fireEvent.click(ideasTrigger);
    const reopened = view.getByRole("dialog", { name: "Character ideas" });
    fireEvent.click(reopened.querySelectorAll("button[aria-pressed]")[0]!);

    const textarea = view.getByLabelText("Make your contestant") as HTMLTextAreaElement;
    expect(textarea.value.length).toBeGreaterThan(10);
    const chosenText = textarea.value;

    fireEvent.click(view.getByRole("button", { name: "Create contestant" }));

    await waitFor(() => {
      expect(pushedRoutes).toHaveLength(1);
    });

    const dest = new URL(pushedRoutes[0]!, "https://thehouse.game");
    expect(dest.pathname).toBe("/agents/create");
    expect(dest.searchParams.get("flow")).toBeNull();
    const ideaId = dest.searchParams.get("idea");
    expect(ideaId).toBeTruthy();
    expect(readCampaignIdea(ideaId!)?.text).toBe(chosenText);
  });

  test("clears account A remote draft immediately on switching to account B (F-002)", async () => {
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/api/agent-profiles/drafts")) {
          return new Response(
            JSON.stringify([{ scope: "create", name: "Alice Draft", updatedAt: "2026-12-06T12:00:00.000Z" }]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            version: "v4",
            document: {
              version: AGENT_EDITOR_DRAFT_VERSION,
              savedAt: "2026-12-06T12:00:00.000Z",
              current: { name: "Alice Draft", personality: "Sharp schemer" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      { preconnect: originalFetch.preconnect },
    );

    const view = render(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({ authenticated: true, userId: "user-a", withHydratedAccount: true })}
        >
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(await view.findByText(/Continue Alice Draft/)).toBeTruthy();

    // Switch to account B whose fetch fails — account A's draft must vanish immediately
    globalThis.fetch = Object.assign(
      async () => new Response("error", { status: 500 }),
      { preconnect: originalFetch.preconnect },
    );
    view.rerender(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({ authenticated: true, userId: "user-b", withHydratedAccount: true })}
        >
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.queryByText(/Continue Alice Draft/)).toBeNull();
  });

  test("locks submitted idea during pending auth verification and cancels delayed navigation on unmount (F-012, F-013)", async () => {
    // 1. F-012: Capture original text while authReady=false and close Ideas dialog
    const view = render(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider value={makeAuthState({ ready: false, authenticated: false })}>
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    const textarea = view.getByLabelText("Make your contestant") as HTMLTextAreaElement;
    fireEvent.input(textarea, { target: { value: "A quiet librarian with knives" } });
    fireEvent.click(view.getByRole("button", { name: "Ideas" }));
    expect(view.getByRole("dialog", { name: "Character ideas" })).toBeTruthy();

    // Submit while auth is not ready -> popover closes immediately and locks submission
    fireEvent.click(view.getByRole("button", { name: "Create contestant" }));
    expect(view.queryByRole("dialog", { name: "Character ideas" })).toBeNull();

    // Auth finishes loading -> proceeds with exact original text
    view.rerender(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider value={makeAuthState({ ready: true, authenticated: false })}>
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    await waitFor(() => expect(pushedRoutes).toHaveLength(1));
    const ideaId = new URL(pushedRoutes[0]!, "https://thehouse.game").searchParams.get("idea")!;
    expect(readCampaignIdea(ideaId)?.text).toBe("A quiet librarian with knives");
    view.unmount();

    // 2. F-013: Unmounting during transition delay prevents storage write & router push
    pushedRoutes.length = 0;
    const beforeStorageCount = sessionStorage.length;
    const view2 = render(
      <RuntimeConfigProvider initialConfig={BASE_RUNTIME_CONFIG}>
        <InfluenceAuthContext.Provider value={makeAuthState({ ready: true, authenticated: false })}>
          <HomepageAiBar onTransitionStart={() => {}} />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );
    const textarea2 = view2.getByLabelText("Make your contestant") as HTMLTextAreaElement;
    fireEvent.input(textarea2, { target: { value: "Unmount test contestant" } });
    fireEvent.click(view2.getByRole("button", { name: "Create contestant" }));
    view2.unmount();

    await new Promise((resolve) => setTimeout(resolve, 230));
    expect(pushedRoutes).toHaveLength(0);
    expect(sessionStorage.length).toBe(beforeStorageCount);
  });
});
