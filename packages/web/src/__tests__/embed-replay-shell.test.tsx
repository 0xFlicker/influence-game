import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import type { PublishedHouseCut } from "@influence/engine/house-cuts/publication";
import { useEffect, type ComponentProps } from "react";
import type { EmbeddedReplay } from "../components/watch/embedded-replay";
import { EmbedReplayShell } from "../components/watch/embed-replay-shell";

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
  const { onReady } = props;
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
    />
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

    // Ready message emitted once
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.data).toEqual({
      type: "thehouse:embed:ready",
      slug: "neat-black-orb",
      gameKind: "influence",
      title: "Neat Black Orb",
      canonicalUrl: "https://thehouse.game/games/neat-black-orb/replay",
    });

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
});
