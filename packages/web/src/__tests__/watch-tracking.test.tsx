import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
import { clearAuthToken, setApiBase, setAuthToken } from "../lib/api";
import { MomentReactions } from "../components/watch/moment-reactions";
import { GameCard } from "../components/games/game-card";
import { PresentationDirector, type WatchCue, type WatchPolicy } from "../components/watch/watch-director";
import { useWatchProgressTracking } from "../components/watch/use-watch-tracking";
import { useCardWatchProgress, WatchProgressProvider } from "../components/watch/watch-progress-context";
import type { WatchTimeline } from "../components/watch/use-watch-timeline";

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

  test("DramaticReplayViewer enables watch tracking on normal in-page MatchWatchShell layout and disables it on external embeds/Studio", () => {
    const dramaticSource = readFileSync(
      new URL("../app/games/[slug]/components/dramatic-replay-viewer.tsx", import.meta.url),
      "utf8",
    );
    expect(dramaticSource).not.toContain("!props.embedded");
    expect(dramaticSource).not.toContain("!embedded && !readOnlyEmbed");
    expect(dramaticSource).toContain('const trackingEnabled = !props.anonymous && !props.readOnlyEmbed && props.preferenceScope !== "production"');
    expect(dramaticSource).toContain('const reactionsEnabled = !anonymous && !readOnlyEmbed && preferenceScope !== "production"');

    const werewolfSource = readFileSync(
      new URL("../components/games/werewolf/werewolf-viewer.tsx", import.meta.url),
      "utf8",
    );
    expect(werewolfSource).toContain('const reactionsEnabled = !embedded && !readOnlyEmbed && preferenceScope !== "production" && Boolean(effectiveGameId)');
  });

  test("MomentReactions spawns floating wiggle particles, paused seeks persist exact elapsedMs, replay tail flushes once, and WatchProgressProvider re-fetches on scope change", async () => {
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
      "CustomEvent",
      "StorageEvent",
    ] as const;
    const originals = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    const originalActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    const originalFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    for (const k of keys) {
      Object.defineProperty(globalThis, k, {
        configurable: true,
        value: k === "window" ? dom : dom[k],
      });
    }

    const makeJwt = (sub: string) => {
      const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
      const payload = Buffer.from(
        JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
      ).toString("base64url");
      return `${header}.${payload}.sig`;
    };

    try {
      setApiBase("https://thehouse.game");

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

      // Paused director.seekTimeline(1, 7000) persists settled elapsedMs (7000, not intermediate 0),
      // and parking idle at replay tail flushes completion only once.
      const policy: WatchPolicy<WatchCue> = {
        position: () => null,
        speech: () => null,
        isCatchUp: () => false,
        acceptAtWatermark: () => true,
        reconcile: (cues) => cues,
      };
      const director = new PresentationDirector({ policy });
      const cues: WatchCue[] = [
        { key: "cue-0", baseDurationMs: 10_000 },
        { key: "cue-1", baseDurationMs: 10_000 },
        { key: "cue-2", baseDurationMs: 10_000 },
      ];
      director.load(cues, 0);
      const timeline: WatchTimeline = {
        fps: 30,
        frameCount: 900,
        getFrame: () => {
          const snap = director.getSnapshot();
          const base = snap.cursor * 300;
          return Math.min(900, Math.round(base + (director.getTimelineElapsedBaseMs() / 1000) * 30));
        },
        subscribe: () => () => {},
        target: () => null,
      };

      function TrackerHarness() {
        useWatchProgressTracking({
          enabled: true,
          director,
          timeline,
          gameId: "g-paused-seek",
          gameKind: "influence",
          live: false,
          getCueMetadata: () => ({ canonicalSequence: 10, cursor: null, followingLive: false }),
        });
        return null;
      }

      clearAuthToken();
      await act(async () => {
        root.render(<TrackerHarness />);
      });

      // Seek while paused to cue-1 at 7000ms
      await act(async () => {
        director.seekTimeline(1, 7000);
        await Promise.resolve();
        await Promise.resolve();
      });

      const savedPaused = readLocalWatchProgress("g-paused-seek", "anon");
      expect(savedPaused?.cueKey).toBe("cue-1");
      expect(savedPaused?.elapsedMs).toBe(7000);
      expect(readSessionWatchProgress("g-paused-seek", "anon")?.elapsedMs).toBe(7000);

      // Move to replay tail; completion flushes once and must not clobber a newer write from another tab.
      await act(async () => {
        director.holdAtTail(2, false);
        await Promise.resolve();
        await Promise.resolve();
      });
      const completedRecord = readLocalWatchProgress("g-paused-seek", "anon");
      expect(completedRecord?.completed).toBe(true);
      expect(completedRecord?.progressRatio).toBe(1);

      // Another tab rewatches cue-0 at a newer timestamp; parked tail tab ticks must not overwrite it.
      const newerOtherTab = makeRecord({
        gameId: "g-paused-seek",
        cueKey: "cue-0",
        elapsedMs: 6000,
        progressRatio: 0.2,
        completed: false,
        updatedAtMs: Date.now() + 60_000,
      });
      writeLocalWatchProgress(newerOtherTab, "anon");
      await new Promise((resolve) => setTimeout(resolve, 650));
      const afterIdleTick = readLocalWatchProgress("g-paused-seek", "anon");
      expect(afterIdleTick?.completed).toBe(false);
      expect(afterIdleTick?.cueKey).toBe("cue-0");
      expect(afterIdleTick?.elapsedMs).toBe(6000);

      // Boot-time load + programmatic seek(0, 0) must NOT set hasUserSeeked or clobber
      // a previously completed episode during the 5-second start dead zone.
      const bootDirector = new PresentationDirector({ policy });
      const bootTimeline: WatchTimeline = {
        fps: 30,
        frameCount: 900,
        getFrame: () => Math.round((bootDirector.getTimelineElapsedBaseMs() / 1000) * 30),
        subscribe: () => () => {},
        target: () => null,
      };
      writeLocalWatchProgress(
        makeRecord({
          gameId: "g-boot-deadzone",
          cueKey: null,
          elapsedMs: 0,
          progressRatio: 1,
          completed: true,
          updatedAtMs: Date.now() - 10_000,
        }),
        "anon",
      );
      function BootHarness() {
        useWatchProgressTracking({
          enabled: true,
          director: bootDirector,
          timeline: bootTimeline,
          gameId: "g-boot-deadzone",
          gameKind: "influence",
          live: false,
          getCueMetadata: () => ({ canonicalSequence: 1, cursor: null, followingLive: false }),
        });
        return null;
      }
      await act(async () => {
        root.render(<BootHarness />);
      });
      await act(async () => {
        bootDirector.load(cues);
        bootDirector.seek(0, 0);
        await Promise.resolve();
        await Promise.resolve();
      });
      // Still completed (boot seek did not overwrite completed state with near-zero progress).
      expect(readLocalWatchProgress("g-boot-deadzone", "anon")?.completed).toBe(true);

      // Mid-episode buffered waitingAtTail (atEpisodeEnd: false) must NOT flush completion.
      const bufferDirector = new PresentationDirector({ policy });
      bufferDirector.load(cues, 0);
      function BufferTailHarness() {
        useWatchProgressTracking({
          enabled: true,
          director: bufferDirector,
          timeline: {
            fps: 30,
            frameCount: 3000,
            getFrame: () => 600,
            subscribe: () => () => {},
            target: () => null,
          },
          gameId: "g-buffer-tail",
          gameKind: "werewolf",
          live: false,
          audience: "mystery",
          getCueMetadata: () => ({
            canonicalSequence: null,
            cursor: 32,
            followingLive: false,
            atEpisodeEnd: false,
          }),
        });
        return null;
      }
      await act(async () => {
        root.render(<BufferTailHarness />);
      });
      await act(async () => {
        bufferDirector.seekTimeline(1, 3000);
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        bufferDirector.holdAtTail(1, false);
        await Promise.resolve();
        await Promise.resolve();
      });
      const bufferedRecord = readLocalWatchProgress("g-buffer-tail", "anon");
      expect(bufferedRecord?.completed).toBe(false);
      expect(bufferedRecord?.cueKey).toBe("cue-1");
      expect(bufferedRecord?.cursor).toBe(32);

      // WatchProgressProvider re-fetches mounted cards on scope change AND chunks >100 cards.
      const batchRequests: Array<{ auth: string | null; gameIds: string[] }> = [];
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/watch/progress/batch")) {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            const auth = headers.Authorization ?? headers.authorization ?? null;
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { gameIds?: string[] };
            const ids = parsed.gameIds ?? [];
            batchRequests.push({ auth, gameIds: ids });
            const isUserB = auth?.includes(makeJwt("user-b"));
            const items: Record<string, unknown> = {};
            for (const id of ids) {
              items[id] = {
                gameId: id,
                progressRatio: isUserB ? 0.82 : 0.35,
                completed: false,
                audience: null,
                updatedAtMs: Date.now() + (isUserB ? 2000 : 1000),
              };
            }
            return new Response(
              JSON.stringify({ items }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
        { preconnect: originalFetch.preconnect },
      ) as typeof fetch;

      function CardProbe({ id }: { id: string }) {
        const progress = useCardWatchProgress(id, true);
        return <div data-card={id} data-progress={progress ? String(Math.round(progress.progressRatio * 100)) : "none"} />;
      }

      setAuthToken(makeJwt("user-a"));
      await act(async () => {
        root.render(
          <WatchProgressProvider>
            <CardProbe id="g-scope" />
          </WatchProgressProvider>,
        );
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await act(async () => {
        await Promise.resolve();
      });
      expect(batchRequests.length).toBe(1);
      expect(batchRequests[0]?.gameIds).toEqual(["g-scope"]);
      expect(container.querySelector('[data-card="g-scope"]')?.getAttribute("data-progress")).toBe("35");

      // Log out without unmounting the card
      await act(async () => {
        clearAuthToken();
        window.dispatchEvent(new Event("auth:session-cleared"));
      });
      expect(container.querySelector('[data-card="g-scope"]')?.getAttribute("data-progress")).toBe("none");

      // Sign in as user-b without unmounting the card -> fresh batch request fires
      await act(async () => {
        setAuthToken(makeJwt("user-b"));
        window.dispatchEvent(new Event("auth:session-ready"));
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await act(async () => {
        await Promise.resolve();
      });
      expect(batchRequests.length).toBe(2);
      expect(batchRequests[1]?.gameIds).toEqual(["g-scope"]);
      expect(container.querySelector('[data-card="g-scope"]')?.getAttribute("data-progress")).toBe("82");

      // Registering 105 cards together splits into 100 + 5 batches so card #105 is not dropped.
      batchRequests.length = 0;
      const manyIds = Array.from({ length: 105 }, (_, i) => `g-many-${i}`);
      await act(async () => {
        root.render(
          <WatchProgressProvider>
            {manyIds.map((id) => (
              <CardProbe key={id} id={id} />
            ))}
          </WatchProgressProvider>,
        );
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await act(async () => {
        await Promise.resolve();
      });
      expect(batchRequests.map((r) => r.gameIds.length)).toEqual([100, 5]);
      expect(container.querySelector('[data-card="g-many-104"]')?.getAttribute("data-progress")).toBe("82");

      await act(async () => {
        root.unmount();
      });
    } finally {
      clearAuthToken();
      globalThis.fetch = originalFetch;
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = originalActEnv;
      for (const [k, desc] of originals) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
      await dom.close();
    }
  });
});
