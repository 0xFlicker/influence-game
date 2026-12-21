import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { readCampaignIdea } from "../components/campaigns/season-one-entry";
import { HomepageAiBar } from "../components/home/homepage-ai-bar";
import { HomepageBroadcastStage } from "../components/home/homepage-broadcast-stage";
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
        { playerId: "p1", name: "Claudia", avatarUrl: "/avatars/claudia.png", cutoutUrl: "/avatars/claudia.png", personaKey: "claudia" },
        { playerId: "p2", name: "Milo", avatarUrl: "/avatars/milo.png", cutoutUrl: "/avatars/milo.png", personaKey: "milo" },
      ],
      beats: [
        {
          id: "i:dialogue:10",
          speakerId: "p1",
          speakerName: "Claudia",
          thinking: "Lock his vote before revealing mine.",
          speech: "Tell me where your first vote goes.",
          audioUrl: null,
        },
        {
          id: "i:dialogue:11",
          speakerId: "p2",
          speakerName: "Milo",
          thinking: "She might flip tomorrow.",
          speech: "Deal. We survive tonight together.",
          audioUrl: null,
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

function makeAuthState(authenticated = false): InfluenceAuthState {
  return {
    ready: true,
    authenticated,
    token: authenticated ? "tok" : null,
    tokenClaims: authenticated ? { userId: "u-1" } : null,
    account: null,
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
});

afterEach(async () => {
  await act(async () => {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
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

    // Switch to Werewolf tab
    fireEvent.click(view.getByRole("tab", { name: "Werewolf" }));
    expect(view.getByText(/I checked Marlow last night/)).toBeTruthy();
    expect(view.queryByText(/Thinking ·/)).toBeNull();
    expect(view.getByRole("link", { name: /Watch/ }).getAttribute("href")).toBe(
      "/games/hazy-ruby-sand/replay?mode=mystery&cursor=3",
    );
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
});

describe("HomepageAiBar", () => {
  test("picks a spark from Ideas and routes directly into /agents/create?idea=<id>", async () => {
    const view = render(
      <RuntimeConfigProvider
        initialConfig={{
          TURNSTILE_SITE_KEY: "",
          PRIVY_APP_ID: "",
          CLERK_PUBLISHABLE_KEY: "",
          MANAGED_AUTH_MODE: "full",
          API_URL: "",
          WS_URL: "",
          MCP_OAUTH_RESOURCE_URI: "",
          ADMIN_ADDRESS: "",
          EPHEMERAL: false,
          EPHEMERAL_PR: "",
        }}
      >
        <InfluenceAuthContext.Provider value={makeAuthState(false)}>
          <HomepageAiBar />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    // Open Ideas popover and pick first spark
    fireEvent.click(view.getByRole("button", { name: "Ideas" }));
    const dialog = view.getByRole("dialog", { name: "Character ideas" });
    const sparkButtons = dialog.querySelectorAll("button[aria-pressed]");
    expect(sparkButtons.length).toBeGreaterThan(0);
    fireEvent.click(sparkButtons[0]!);

    const textarea = view.getByLabelText("Make your contestant") as HTMLTextAreaElement;
    expect(textarea.value.length).toBeGreaterThan(10);
    const chosenText = textarea.value;

    // Submit form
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
});
