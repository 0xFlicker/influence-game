import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { renderToString } from "react-dom/server";
import type { WatchProgressRecord } from "@influence/engine/watch-tracking";
import {
  computeWatchProgressUpdate,
  readLocalWatchProgress,
  readSessionWatchProgress,
  resolveInitialWatchTarget,
  writeLocalWatchProgress,
  writeSessionWatchProgress,
} from "../lib/watch-progress";
import { MomentReactions } from "../components/watch/moment-reactions";
import { GameCard } from "../components/games/game-card";

function makeRecord(overrides: Partial<WatchProgressRecord> = {}): WatchProgressRecord {
  return {
    gameId: "game-1",
    gameKind: "influence",
    cueKey: "cue-5",
    elapsedMs: 2400,
    canonicalSequence: 12,
    cursor: null,
    audience: null,
    progressRatio: 0.45,
    completed: false,
    followingLive: false,
    updatedAtMs: 1_797_500_000_000,
    ...overrides,
  };
}

describe("watch progress resolution and dead zones", () => {
  test("follows strict priority: explicit link > sessionStorage > newest of local/server", () => {
    const session = makeRecord({ cueKey: "session-cue", updatedAtMs: 1_000 });
    const local = makeRecord({ cueKey: "local-cue", updatedAtMs: 2_000 });
    const server = makeRecord({ cueKey: "server-cue", updatedAtMs: 3_000 });

    expect(
      resolveInitialWatchTarget({ explicitLink: true, session, local, server, live: false }),
    ).toEqual({ kind: "explicit" });

    // Same-tab reload prefers tab session even if another tab/device wrote a newer singleton.
    expect(
      resolveInitialWatchTarget({ explicitLink: false, session, local, server, live: false }),
    ).toEqual({ kind: "session", record: session });

    // Fresh tab merges local and server by updatedAtMs (LWW).
    expect(
      resolveInitialWatchTarget({ explicitLink: false, session: null, local, server, live: false }),
    ).toEqual({ kind: "singleton", record: server });

    const newerLocal = makeRecord({ cueKey: "local-newer", updatedAtMs: 4_000 });
    expect(
      resolveInitialWatchTarget({ explicitLink: false, session: null, local: newerLocal, server, live: false }),
    ).toEqual({ kind: "singleton", record: newerLocal });
  });

  test("resets completed replays to beginning while preserving Werewolf preferred audience", () => {
    const completedWolf = makeRecord({
      gameKind: "werewolf",
      cueKey: null,
      elapsedMs: 0,
      audience: "omniscient",
      progressRatio: 1,
      completed: true,
    });
    expect(
      resolveInitialWatchTarget({ explicitLink: false, session: null, local: completedWolf, server: null, live: false }),
    ).toEqual({ kind: "beginning", preferredAudience: "omniscient" });
  });

  test("handles live games: session reload restores spot, fresh visit rejoins live edge if followingLive else resumes spoiler-safe", () => {
    const behindLive = makeRecord({ cueKey: "round-2-cue", followingLive: false });
    const atLiveEdge = makeRecord({ cueKey: "round-4-cue", followingLive: true });

    // Same-tab reload while live always restores tab spot.
    expect(
      resolveInitialWatchTarget({ explicitLink: false, session: atLiveEdge, local: null, server: null, live: true }),
    ).toEqual({ kind: "session", record: atLiveEdge });

    // Fresh visit when previously following live rejoins live edge.
    expect(
      resolveInitialWatchTarget({ explicitLink: false, session: null, local: atLiveEdge, server: null, live: true }),
    ).toEqual({ kind: "live_edge", preferredAudience: null });

    // Fresh visit when paused/rewound behind live resumes spoiler-safe.
    expect(
      resolveInitialWatchTarget({ explicitLink: false, session: null, local: behindLive, server: null, live: true }),
    ).toEqual({ kind: "singleton", record: behindLive });
  });

  test("applies start and completion dead zones cleanly", () => {
    // Under 5s on cue 0 without explicit seek -> ignored
    expect(
      computeWatchProgressUpdate({
        gameId: "game-1",
        gameKind: "influence",
        cueKey: "cue-0",
        elapsedMs: 2_500,
        canonicalSequence: 1,
        cursor: null,
        audience: null,
        cueIndex: 0,
        cueCount: 20,
        frame: 75,
        frameCount: 3000,
        totalDurationMs: 100_000,
        waitingAtTail: false,
        live: false,
        followingLive: false,
        hasUserSeeked: false,
        nowMs: 1_000,
      }),
    ).toBeNull();

    // Past 95% of replay -> marks completed & clears cueKey
    const completed = computeWatchProgressUpdate({
      gameId: "game-1",
      gameKind: "influence",
      cueKey: "cue-19",
      elapsedMs: 3_000,
      canonicalSequence: 99,
      cursor: null,
      audience: null,
      cueIndex: 19,
      cueCount: 20,
      frame: 2900,
      frameCount: 3000,
      totalDurationMs: 100_000,
      waitingAtTail: false,
      live: false,
      followingLive: false,
      hasUserSeeked: false,
      nowMs: 2_000,
    });
    expect(completed).toMatchObject({
      completed: true,
      progressRatio: 1,
      cueKey: null,
      elapsedMs: 0,
    });

    // Live game at tail never marks completed, records followingLive: true
    const liveAtTail = computeWatchProgressUpdate({
      gameId: "game-1",
      gameKind: "influence",
      cueKey: "cue-10",
      elapsedMs: 1_500,
      canonicalSequence: 50,
      cursor: null,
      audience: null,
      cueIndex: 10,
      cueCount: 11,
      frame: 900,
      frameCount: 900,
      totalDurationMs: 30_000,
      waitingAtTail: true,
      live: true,
      followingLive: true,
      hasUserSeeked: false,
      nowMs: 3_000,
    });
    expect(liveAtTail).toMatchObject({
      completed: false,
      followingLive: true,
      cueKey: "cue-10",
    });
  });
});

describe("MomentReactions and GameCard progress bar markup", () => {
  test("MomentReactions renders stateless thumb controls with accessible labels and no visible toast text", () => {
    const html = renderToString(<MomentReactions onReact={() => {}} />);
    expect(html).toContain('aria-label="Like this moment"');
    expect(html).toContain('aria-label="Dislike this moment"');
    expect(html).toContain('data-moment-reaction="up"');
    expect(html).toContain('data-moment-reaction="down"');
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toContain("You liked this moment");
  });

  test("GameCard renders YouTube-style bottom progress bar when watchProgress is provided", () => {
    const withProgress = renderToString(
      <GameCard
        title="Episode One"
        href="/games/ep-1"
        status="completed"
        statusLabel="Completed"
        gameKind="influence"
        description="Test episode"
        meta={<span>6 agents</span>}
        artwork={<div />}
        watchProgress={{ progressRatio: 0.64, completed: false }}
      />,
    );
    expect(withProgress).toContain('role="progressbar"');
    expect(withProgress).toContain('aria-valuenow="64"');
    expect(withProgress).toContain("width:64%");

    const withoutProgress = renderToString(
      <GameCard
        title="Episode Two"
        href="/games/ep-2"
        status="completed"
        statusLabel="Completed"
        gameKind="influence"
        description="Test episode"
        meta={<span>6 agents</span>}
        artwork={<div />}
      />,
    );
    expect(withoutProgress).not.toContain('role="progressbar"');
  });

  test("MomentReactions spawns floating wiggle particles on repeated clicks and storage isolates viewer scopes", async () => {
    if (process.env.WATCH_TRACKING_DOM_TEST !== "1") {
      const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
        env: { ...process.env, WATCH_TRACKING_DOM_TEST: "1" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
      return;
    }

    const { Window } = await import("happy-dom");
    const dom = new Window({ url: "https://thehouse.game/games/test-ep/replay" });
    const keys = [
      "window",
      "document",
      "navigator",
      "location",
      "localStorage",
      "sessionStorage",
      "HTMLElement",
      "Element",
      "Node",
      "Event",
      "StorageEvent",
    ] as const;
    const originals = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    for (const k of keys) {
      Object.defineProperty(globalThis, k, {
        configurable: true,
        value: k === "window" ? dom : dom[k],
      });
    }

    try {
      // Viewer scope isolation + LWW guard
      writeLocalWatchProgress(makeRecord({ gameId: "g1", cueKey: "u1-cue", updatedAtMs: 5_000 }), "user:u1");
      writeLocalWatchProgress(makeRecord({ gameId: "g1", cueKey: "u1-stale", updatedAtMs: 4_000 }), "user:u1");
      writeLocalWatchProgress(makeRecord({ gameId: "g1", cueKey: "u2-cue", updatedAtMs: 3_000 }), "user:u2");
      writeSessionWatchProgress(makeRecord({ gameId: "g1", cueKey: "tab-cue", updatedAtMs: 2_000 }), "user:u1");

      expect(readLocalWatchProgress("g1", "user:u1")?.cueKey).toBe("u1-cue");
      expect(readLocalWatchProgress("g1", "user:u2")?.cueKey).toBe("u2-cue");
      expect(readLocalWatchProgress("g1", "anon")).toBeNull();
      expect(readSessionWatchProgress("g1", "user:u1")?.cueKey).toBe("tab-cue");
      expect(readSessionWatchProgress("g1", "user:u2")).toBeNull();

      // Interactive MomentReactions click & floating particle check
      const { createRoot } = await import("react-dom/client");
      const { act } = await import("react");
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      const clicks: Array<"up" | "down"> = [];

      await act(async () => {
        root.render(<MomentReactions onReact={(s) => clicks.push(s)} />);
      });

      const upBtn = container.querySelector<HTMLButtonElement>('[data-moment-reaction="up"]')!;
      const downBtn = container.querySelector<HTMLButtonElement>('[data-moment-reaction="down"]')!;
      expect(upBtn).toBeTruthy();
      expect(downBtn).toBeTruthy();

      await act(async () => {
        upBtn.click();
        upBtn.click();
        downBtn.click();
      });

      expect(clicks).toEqual(["up", "up", "down"]);
      expect(container.querySelectorAll('[data-moment-reaction-particle="up"]').length).toBe(2);
      expect(container.querySelectorAll('[data-moment-reaction-particle="down"]').length).toBe(1);
      expect(upBtn.getAttribute("aria-pressed")).toBeNull();
      expect(downBtn.getAttribute("aria-pressed")).toBeNull();

      await act(async () => {
        root.unmount();
      });
    } finally {
      for (const [k, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
      await dom.close();
    }
  });
});
