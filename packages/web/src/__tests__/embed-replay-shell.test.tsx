import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import type { PublishedHouseCut } from "@influence/engine/house-cuts/publication";
import { useEffect, type ComponentProps } from "react";
import type { EmbeddedReplay } from "../components/watch/embedded-replay";
import { EmbedReplayShell } from "../components/watch/embed-replay-shell";
import { EmbedLoadingState } from "../components/watch/embed-loading-state";

const domKeys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MessageEvent",
  "localStorage",
  "sessionStorage",
] as const;

const savedGlobals = new Map(
  domKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);

let dom: Window;

function MockPlayer(props: ComponentProps<typeof EmbeddedReplay>) {
  const { onReady, onAudienceChange, onPositionChange } = props;
  useEffect(() => {
    onReady?.();
  }, [onReady]);
  return (
    <div
      data-testid="mock-embedded-replay"
      data-chrome-theme={String(props.chromeTheme)}
      data-readonly={String(props.readOnlyEmbed)}
      data-external-muted={String(props.externalMuted?.muted)}
      data-jump={JSON.stringify(props.jumpRequest ?? null)}
    >
      {onPositionChange ? (
        <button
          type="button"
          onClick={() => onPositionChange({ sequence: 241, round: 7, phase: "VOTE" })}
        >
          Scrub To R7
        </button>
      ) : null}
      {onAudienceChange ? (
        <>
          <button type="button" onClick={() => onAudienceChange("mystery")}>
            Switch to Mystery
          </button>
          <button type="button" onClick={() => onAudienceChange("omniscient")}>
            Switch to Omniscient
          </button>
        </>
      ) : null}
    </div>
  );
}

const sampleCuts: PublishedHouseCut[] = [
  {
    id: "cut-1",
    title: "Zero Votes, One Door",
    context: "Spark's first big decision sends Kimi home.",
    angle: "The room didn't decide; Spark did.",
    payoff: null,
    quotes: [],
    participants: [
      { id: "p1", name: "Meta Spark" },
      { id: "p2", name: "Kimi K3" },
    ],
    sourceRefs: ["i:dialogue:145"],
    replayHref: "/games/neat-black-orb/replay/288?cue=game%3A288%3Atiebreak",
  },
  {
    id: "cut-2",
    title: "I Should Have Told You I'd Settled",
    context: "Grok confronts Spark at the final vote.",
    angle: "Honest apology.",
    payoff: null,
    quotes: [],
    participants: [{ id: "p3", name: "Grok 4.6" }],
    sourceRefs: ["i:dialogue:782"],
    replayHref: "/games/neat-black-orb/replay/1419",
  },
];

beforeEach(() => {
  dom = new Window({ url: "https://thehouse.game/embed/games/neat-black-orb/replay" });
  for (const key of domKeys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: (dom as unknown as Record<string, unknown>)[key],
    });
  }
});

afterEach(() => {
  cleanup();
  void dom.happyDOM.close();
  for (const key of domKeys) {
    const descriptor = savedGlobals.get(key);
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      delete (globalThis as Record<string, unknown>)[key];
    }
  }
});

describe("EmbedReplayShell", () => {
  test("renders chromeless top bar, House Cuts switcher, canonical link, and syncs allowed postMessage config only", async () => {
    const posted: Array<{ data: unknown; targetOrigin: string }> = [];
    const fakeParent = {
      postMessage: (data: unknown, targetOrigin: string) => {
        posted.push({ data, targetOrigin });
      },
    };
    Object.defineProperty(window, "parent", { configurable: true, value: fakeParent });

    const view = render(
      <EmbedReplayShell
        game={{
          id: "game-1",
          slug: "neat-black-orb",
          gameKind: "influence",
          status: "completed",
          title: "Neat Black Orb",
        }}
        initialAudience="public"
        initialTheme="dark"
        initialView="default"
        cutsMode="auto"
        initialCuts={sampleCuts}
        canonicalOrigin="https://thehouse.game"
        extraAllowedOrigins={["https://preview.flick.ing"]}
        playerComponent={MockPlayer}
      />,
    );

    // Top bar content and canonical escape link
    expect(view.getByRole("heading", { level: 1, name: "Neat Black Orb" })).toBeTruthy();
    expect(view.getByText("Influence")).toBeTruthy();
    const canonicalLink = view.getByRole("link", { name: /Watch on The House/i }) as HTMLAnchorElement;
    expect(canonicalLink.href).toBe("https://thehouse.game/games/neat-black-orb/replay");
    expect(canonicalLink.target).toBe("_blank");
    expect(canonicalLink.rel).toContain("noopener");

    // Ready message emitted once alongside initial live state sync
    const readyMessages = () => posted.filter(entry => (entry.data as { type?: string } | null)?.type === "thehouse:embed:ready");
    const stateMessages = () => posted.filter(entry => (entry.data as { type?: string } | null)?.type === "thehouse:embed:state");
    await waitFor(() => expect(readyMessages()).toHaveLength(1));
    expect(readyMessages()[0]?.data).toEqual({
      type: "thehouse:embed:ready",
      slug: "neat-black-orb",
      gameKind: "influence",
      title: "Neat Black Orb",
      canonicalUrl: "https://thehouse.game/games/neat-black-orb/replay",
    });
    expect(stateMessages().at(-1)?.data).toEqual({
      type: "thehouse:embed:state",
      slug: "neat-black-orb",
      gameKind: "influence",
      audience: "public",
      canonicalUrl: "https://thehouse.game/games/neat-black-orb/replay",
    });

    // Live scrubbing updates canonical URL and posts updated thehouse:embed:state
    fireEvent.click(view.getByRole("button", { name: "Scrub To R7" }));
    await waitFor(() => {
      expect(stateMessages().at(-1)?.data).toEqual({
        type: "thehouse:embed:state",
        slug: "neat-black-orb",
        gameKind: "influence",
        audience: "public",
        sequence: 241,
        round: 7,
        phase: "VOTE",
        canonicalUrl: "https://thehouse.game/games/neat-black-orb/replay/241",
      });
    });
    expect((view.getByRole("link", { name: /Watch on The House/i }) as HTMLAnchorElement).href).toBe(
      "https://thehouse.game/games/neat-black-orb/replay/241",
    );

    // Open House Cuts switcher: mounts OUTSIDE data-embed-stage, then jumps to Cut 1
    fireEvent.click(view.getByRole("button", { name: /House Cuts \(2 moments\)/i }));
    const cutsDialog = view.getByRole("dialog", { name: "House Cuts moments" });
    expect(cutsDialog).toBeTruthy();
    const stageEl = view.container.querySelector("[data-embed-stage]");
    expect(stageEl?.contains(cutsDialog)).toBe(false);
    fireEvent.click(view.getByText("Zero Votes, One Door"));

    // Drawer closes, jumpRequest propagates, canonical URL updates to the cut moment
    expect(view.queryByRole("dialog", { name: "House Cuts moments" })).toBeNull();
    const player = view.getByTestId("mock-embedded-replay");
    expect(JSON.parse(player.getAttribute("data-jump")!)).toEqual({
      id: 1,
      sequence: 288,
      cue: "game:288:tiebreak",
    });
    expect((view.getByRole("link", { name: /Watch on The House/i }) as HTMLAnchorElement).href).toBe(
      "https://thehouse.game/games/neat-black-orb/replay/288?cue=game%3A288%3Atiebreak",
    );
    await waitFor(() => {
      expect(stateMessages().at(-1)?.data).toEqual({
        type: "thehouse:embed:state",
        slug: "neat-black-orb",
        gameKind: "influence",
        audience: "public",
        sequence: 288,
        activeCutId: "cut-1",
        canonicalUrl: "https://thehouse.game/games/neat-black-orb/replay/288?cue=game%3A288%3Atiebreak",
      });
    });

    // Disallowed origin message is ignored
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example",
          source: fakeParent as unknown as MessageEventSource,
          data: { type: "thehouse:embed:config", theme: "light", muted: true },
        }),
      );
    });
    expect(view.container.querySelector("[data-embed-root]")?.getAttribute("data-embed-theme")).toBe("dark");

    // Allowed origin message updates theme + muted live
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://www.flick.ing",
          source: fakeParent as unknown as MessageEventSource,
          data: { type: "thehouse:embed:config", theme: "light", muted: true },
        }),
      );
    });
    await waitFor(() => {
      expect(view.container.querySelector("[data-embed-root]")?.getAttribute("data-embed-theme")).toBe("light");
    });
    expect(view.getByTestId("mock-embedded-replay").getAttribute("data-chrome-theme")).toBe("light");
    expect(view.getByTestId("mock-embedded-replay").getAttribute("data-external-muted")).toBe("true");
  });

  test("paginates many House Cuts cleanly outside the stage without scroll containers", () => {
    const manyCuts: PublishedHouseCut[] = Array.from({ length: 6 }, (_, index) => ({
      id: `cut-${index + 1}`,
      title: `Standout Moment ${index + 1}`,
      context: "A long contextual recap describing the alliance shift and vote math.",
      angle: "Turning point.",
      payoff: null,
      quotes: [],
      participants: [{ id: `p${index + 1}`, name: `Player ${index + 1}` }],
      sourceRefs: [`i:event:${index + 1}`],
      replayHref: `/games/neat-black-orb/replay/${index + 1}`,
    }));

    const view = render(
      <EmbedReplayShell
        game={{
          id: "game-1",
          slug: "neat-black-orb",
          gameKind: "influence",
          status: "completed",
          title: "Neat Black Orb",
        }}
        initialAudience="public"
        initialTheme="dark"
        initialView="compact"
        cutsMode="open"
        initialCuts={manyCuts}
        canonicalOrigin="https://thehouse.game"
        extraAllowedOrigins={[]}
        playerComponent={MockPlayer}
      />,
    );

    const dialog = view.getByRole("dialog", { name: "House Cuts moments" });
    expect(view.container.querySelector("[data-embed-stage]")?.contains(dialog)).toBe(false);
    expect(view.getByText("Standout Moment 1")).toBeTruthy();
    expect(view.queryByText("Standout Moment 6")).toBeNull();

    fireEvent.click(view.getByRole("button", { name: "Next" }));
    expect(view.getByText("Standout Moment 6")).toBeTruthy();
    fireEvent.click(view.getByText("Standout Moment 6"));
    expect(view.queryByRole("dialog", { name: "House Cuts moments" })).toBeNull();
    expect(JSON.parse(view.getByTestId("mock-embedded-replay").getAttribute("data-jump")!)).toEqual({
      id: 1,
      sequence: 6,
    });
  });

  test("clears prior Werewolf audience cuts immediately and ignores stale out-of-order fetches", async () => {
    const omniscientCut: PublishedHouseCut = {
      id: "omni-1",
      title: "Secret Wolf Pack Plan",
      context: "The wolves privately pick their Night 1 victim.",
      angle: "Full spoilers.",
      payoff: null,
      quotes: [],
      participants: [{ id: "w1", name: "Gemini Pro" }],
      sourceRefs: ["w:11"],
      replayHref: "/games/grim-amber-coal/replay?audience=omniscient&cursor=11",
    };
    const mysteryCut: PublishedHouseCut = {
      id: "myst-1",
      title: "The Counterclaim Comes After the Lock",
      context: "Day 2 public ballot pressure.",
      angle: "Spoiler-safe.",
      payoff: null,
      quotes: [],
      participants: [{ id: "w2", name: "GPT Sol" }],
      sourceRefs: ["w:71"],
      replayHref: "/games/grim-amber-coal/replay?audience=mystery&cursor=71",
    };

    const requests: Array<{
      url: string;
      signal?: AbortSignal | null;
      resolve: (res: Response) => void;
    }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>(resolve => {
        requests.push({ url: String(input), signal: init?.signal, resolve });
      })) as typeof fetch;

    try {
      const view = render(
        <EmbedReplayShell
          game={{
            id: "ww-1",
            slug: "grim-amber-coal",
            gameKind: "werewolf",
            status: "completed",
            title: "Grim Amber Coal",
          }}
          initialAudience="omniscient"
          initialTheme="dark"
          initialView="default"
          cutsMode="auto"
          initialCuts={[omniscientCut]}
          canonicalOrigin="https://thehouse.game"
          extraAllowedOrigins={[]}
          playerComponent={MockPlayer}
        />,
      );

      // Initially Omniscient cut is available.
      expect(view.getByRole("button", { name: /House Cuts \(1 moments\)/i })).toBeTruthy();

      // Switch Omniscient -> Mystery: stale Omniscient cuts vanish IMMEDIATELY while fetch is pending.
      fireEvent.click(view.getByRole("button", { name: "Switch to Mystery" }));
      expect(view.queryByRole("button", { name: /House Cuts/i })).toBeNull();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toContain("/cuts?audience=mystery");

      // Rapidly switch Mystery -> Omniscient -> Mystery; older requests must be aborted.
      fireEvent.click(view.getByRole("button", { name: "Switch to Omniscient" }));
      expect(requests).toHaveLength(2);
      expect(requests[0]?.signal?.aborted).toBe(true);
      expect(requests[1]?.url).toContain("/cuts?audience=omniscient");

      fireEvent.click(view.getByRole("button", { name: "Switch to Mystery" }));
      expect(requests).toHaveLength(3);
      expect(requests[1]?.signal?.aborted).toBe(true);
      expect(requests[2]?.url).toContain("/cuts?audience=mystery");

      // Resolve the latest Mystery fetch first.
      await act(async () => {
        requests[2]!.resolve(
          Response.json({
            game: { id: "ww-1", slug: "grim-amber-coal", kind: "werewolf" },
            audience: "mystery",
            status: "ready",
            publication: { version: "v1", audience: "mystery", cuts: [mysteryCut] },
          }),
        );
      });
      await waitFor(() => {
        expect(view.getByRole("button", { name: /House Cuts \(1 moments\)/i })).toBeTruthy();
      });

      // Even if the older Omniscient response resolves late, it must NOT overwrite Mystery cuts.
      await act(async () => {
        requests[1]!.resolve(
          Response.json({
            game: { id: "ww-1", slug: "grim-amber-coal", kind: "werewolf" },
            audience: "omniscient",
            status: "ready",
            publication: { version: "v1", audience: "omniscient", cuts: [omniscientCut] },
          }),
        );
      });

      fireEvent.click(view.getByRole("button", { name: /House Cuts \(1 moments\)/i }));
      expect(view.getByText("The Counterclaim Comes After the Lock")).toBeTruthy();
      expect(view.queryByText("Secret Wolf Pack Plan")).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("mcp embed surface accepts theme, mute, and jump postMessages from opaque sandbox parent", async () => {
    const posted: Array<{ data: unknown; targetOrigin: string }> = [];
    const fakeParent = {
      postMessage: (data: unknown, targetOrigin: string) => {
        posted.push({ data, targetOrigin });
      },
    };
    Object.defineProperty(window, "parent", { configurable: true, value: fakeParent });

    const view = render(
      <EmbedReplayShell
        game={{
          id: "game-1",
          slug: "neat-black-orb",
          gameKind: "influence",
          status: "in_progress",
          title: "Neat Black Orb",
        }}
        initialAudience="public"
        initialTheme="dark"
        initialView="default"
        cutsMode="auto"
        initialCuts={sampleCuts}
        canonicalOrigin="https://thehouse.game"
        extraAllowedOrigins={[]}
        embedSurface="mcp"
        playerComponent={MockPlayer}
      />,
    );

    const readyMessages = () => posted.filter(entry => (entry.data as { type?: string } | null)?.type === "thehouse:embed:ready");
    const stateMessages = () => posted.filter(entry => (entry.data as { type?: string } | null)?.type === "thehouse:embed:state");
    await waitFor(() => expect(readyMessages()).toHaveLength(1));
    expect(readyMessages()[0]?.targetOrigin).toBe("*");
    expect(stateMessages().at(-1)?.targetOrigin).toBe("*");

    // Reject messages from a non-parent window even on MCP surface
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: {} as unknown as MessageEventSource,
          data: { type: "thehouse:embed:config", theme: "light" },
        }),
      );
    });
    expect(view.getByTestId("mock-embedded-replay").getAttribute("data-chrome-theme")).toBe("dark");

    // Accept theme + jump from the immediate parent on an opaque ("null") sandbox origin
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: fakeParent as unknown as MessageEventSource,
          data: { type: "thehouse:embed:config", theme: "light", muted: true, jump: { cutId: "cut-2" } },
        }),
      );
    });
    const player = view.getByTestId("mock-embedded-replay");
    expect(player.getAttribute("data-chrome-theme")).toBe("light");
    expect(player.getAttribute("data-external-muted")).toBe("true");
    expect(JSON.parse(player.getAttribute("data-jump") ?? "null")).toMatchObject({ sequence: 1419 });
  });

  test("minimal chrome mode hides duplicate topBar on MCP embeds and syncs House Cuts drawer over postMessage", async () => {
    const posted: Array<{ data: unknown; targetOrigin: string }> = [];
    const fakeParent = {
      postMessage: (data: unknown, targetOrigin: string) => {
        posted.push({ data, targetOrigin });
      },
    };
    Object.defineProperty(window, "parent", { configurable: true, value: fakeParent });

    const view = render(
      <EmbedReplayShell
        game={{
          id: "game-1",
          slug: "neat-black-orb",
          gameKind: "influence",
          status: "completed",
          title: "Favors, Questions, and Fine Print",
        }}
        initialAudience="public"
        initialTheme="dark"
        initialView="default"
        chromeMode="minimal"
        cutsMode="auto"
        initialCuts={sampleCuts}
        canonicalOrigin="https://thehouse.game"
        extraAllowedOrigins={[]}
        embedSurface="mcp"
        playerComponent={MockPlayer}
      />,
    );

    expect(view.container.querySelector("[data-embed-root]")?.getAttribute("data-embed-chrome")).toBe("minimal");
    expect(view.container.querySelector("[data-embed-topbar]")).toBeNull();

    const stateMessages = () => posted.filter(entry => (entry.data as { type?: string } | null)?.type === "thehouse:embed:state");
    await waitFor(() => {
      expect(stateMessages().at(-1)?.data).toMatchObject({
        type: "thehouse:embed:state",
        cutsCount: 2,
        cutsOpen: false,
      });
    });

    // Parent toggles House Cuts drawer open over postMessage
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: fakeParent as unknown as MessageEventSource,
          data: { type: "thehouse:embed:config", cutsOpen: "toggle" },
        }),
      );
    });
    expect(view.getByRole("dialog", { name: "House Cuts moments" })).toBeTruthy();
    await waitFor(() => {
      expect(stateMessages().at(-1)?.data).toMatchObject({
        type: "thehouse:embed:state",
        cutsCount: 2,
        cutsOpen: true,
      });
    });

    // Explicit false closes the drawer
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: fakeParent as unknown as MessageEventSource,
          data: { type: "thehouse:embed:config", cutsOpen: false },
        }),
      );
    });
    expect(view.queryByRole("dialog", { name: "House Cuts moments" })).toBeNull();
    view.unmount();

    // Featured gallery drill-down (with onBack) keeps topBar visible even if minimal is passed
    const withBack = render(
      <EmbedReplayShell
        game={{
          id: "game-1",
          slug: "neat-black-orb",
          gameKind: "influence",
          status: "completed",
          title: "Favors, Questions, and Fine Print",
        }}
        initialAudience="public"
        initialTheme="dark"
        initialView="default"
        chromeMode="minimal"
        cutsMode="auto"
        initialCuts={sampleCuts}
        canonicalOrigin="https://thehouse.game"
        extraAllowedOrigins={[]}
        embedSurface="mcp"
        onBack={() => {}}
        playerComponent={MockPlayer}
      />,
    );
    expect(withBack.container.querySelector("[data-embed-root]")?.getAttribute("data-embed-chrome")).toBe("default");
    expect(withBack.container.querySelector("[data-embed-topbar]")).not.toBeNull();
  });

  test("EmbedLoadingState renders a geometry-reserved waking-aware loading shell", () => {
    const view = render(<EmbedLoadingState theme="dark" />);
    const main = view.container.querySelector("main");
    expect(main?.getAttribute("data-embed-state")).toBe("loading");
    expect(main?.getAttribute("aria-busy")).toBe("true");
    expect(view.getByTestId("house-cold-start-state").getAttribute("data-wait-stage")).toBe("initial");
    expect(view.getByText("Opening replay…")).toBeTruthy();
  });
});
