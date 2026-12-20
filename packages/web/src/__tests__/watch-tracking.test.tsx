import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToString } from "react-dom/server";
import type { WatchProgressRecord } from "@influence/engine/watch-tracking";
import {
  computeWatchProgressUpdate,
  parseRetryAfterMs,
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
import {
  useInitialWatchProgress,
  useMomentReactionBatcher,
  useWatchProgressTracking,
} from "../components/watch/use-watch-tracking";
import { DramaticReplayViewer } from "../app/games/[slug]/components/dramatic-replay-viewer";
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
      const child = Bun.spawn(
        [
          process.execPath,
          "test",
          fileURLToPath(import.meta.url),
          "-t",
          "MomentReactions spawns floating wiggle particles",
        ],
        {
          env: { ...process.env, WATCH_TRACKING_DOM_TEST: "1" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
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
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "matchMedia",
      "ResizeObserver",
    ] as const;
    const originals = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    const originalActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    const originalFetch = globalThis.fetch;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const rafIds = new Set<ReturnType<typeof setTimeout>>();
    for (const k of keys) {
      let value: unknown;
      if (k === "window") value = dom;
      else if (k === "requestAnimationFrame") {
        value = (cb: FrameRequestCallback) => {
          const handle = setTimeout(() => {
            rafIds.delete(handle);
            cb(performance.now());
          }, 16);
          rafIds.add(handle);
          return Number(handle);
        };
      }
      else if (k === "cancelAnimationFrame") {
        value = (id: number) => {
          clearTimeout(id);
        };
      }
      else if (k === "matchMedia") value = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      else if (k === "ResizeObserver") value = class { observe() {} disconnect() {} };
      else value = dom[k];
      Object.defineProperty(globalThis, k, {
        configurable: true,
        value,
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
      const { act, useEffect } = await import("react");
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
      const userAJwt = makeJwt("user-a");
      const userBJwt = makeJwt("user-b");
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
            const isUserB = auth?.includes(userBJwt);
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

      setAuthToken(userAJwt);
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
        setAuthToken(userBJwt);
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

      // WP-05: Suspended (non-terminal) game at >=95% MUST NOT mark completed=true.
      const suspendedProgress = computeWatchProgressUpdate({
        gameId: "g-suspended",
        gameKind: "werewolf",
        cueKey: "w:96",
        elapsedMs: 1200,
        canonicalSequence: null,
        cursor: 96,
        audience: "mystery",
        cueIndex: 95,
        cueCount: 100,
        frame: 960,
        frameCount: 1000,
        totalDurationMs: 60_000,
        waitingAtTail: false,
        canComplete: false,
        live: false,
        followingLive: false,
        hasUserSeeked: false,
        nowMs: 1_797_600_000_000,
      });
      expect(suspendedProgress?.completed).toBe(false);
      expect(suspendedProgress?.cueKey).toBe("w:96");
      expect(suspendedProgress?.cursor).toBe(96);

      // WP-02 & WP-07: Deterministic clock proves:
      //  (a) Unmount after director.dispose() preserves exact mid-cue elapsedMs (not 0 ms)
      //  (b) Short (<20s) non-following Influence director reaching natural end flushes completed=true,
      //      while a paused seek near the end stays resumable.
      let fakeNow = 10_000;
      let nextTimerId = 1;
      const timers = new Map<number, { fireAt: number; cb: () => void }>();
      const fakeClock = {
        now: () => fakeNow,
        setTimeout: (cb: () => void, delayMs: number) => {
          const id = nextTimerId++;
          timers.set(id, { fireAt: fakeNow + delayMs, cb });
          return id;
        },
        clearTimeout: (id: number) => {
          timers.delete(id);
        },
      };
      const advanceClock = (ms: number) => {
        const target = fakeNow + ms;
        while (true) {
          let soonestId: number | null = null;
          let soonestAt = target + 1;
          for (const [id, entry] of timers.entries()) {
            if (entry.fireAt <= target && entry.fireAt < soonestAt) {
              soonestAt = entry.fireAt;
              soonestId = id;
            }
          }
          if (soonestId === null) break;
          const entry = timers.get(soonestId)!;
          timers.delete(soonestId);
          fakeNow = entry.fireAt;
          entry.cb();
        }
        fakeNow = target;
      };

      const shortDirector = new PresentationDirector<WatchCue>({
        policy,
        clock: fakeClock,
        followTail: false,
      });
      shortDirector.load(
        [
          { key: "short-0", baseDurationMs: 6_000 },
          { key: "short-1", baseDurationMs: 6_000 },
        ],
        0,
      );

      clearAuthToken();
      function ShortEndHarness({ dir, gid }: { dir: PresentationDirector<WatchCue>; gid: string }) {
        useEffect(() => () => dir.dispose(), [dir]);
        useWatchProgressTracking({
          enabled: true,
          director: dir,
          timeline: {
            fps: 30,
            frameCount: 360, // 12 seconds (<20s)
            getFrame: () => Math.round((dir.getSnapshot().cursor * 6000 + dir.getTimelineElapsedBaseMs()) * 0.03),
            subscribe: () => () => {},
            target: () => null,
          },
          gameId: gid,
          gameKind: "influence",
          live: false,
          getCueMetadata: () => ({
            canonicalSequence: dir.getSnapshot().cursor + 1,
            cursor: null,
            followingLive: false,
            canComplete: true,
            atEpisodeEnd:
              (dir.getSnapshot().endedNaturally || dir.getSnapshot().waitingAtTail)
              && dir.getSnapshot().cursor >= 1,
          }),
        });
        return null;
      }

      // First: seek while paused near the end -> must remain resumable (NOT completed).
      await act(async () => {
        root.render(<ShortEndHarness dir={shortDirector} gid="g-short-paused" />);
      });
      await act(async () => {
        shortDirector.seekTimeline(1, 5_500);
        await Promise.resolve();
        await Promise.resolve();
      });
      const pausedNearEnd = readLocalWatchProgress("g-short-paused", "anon");
      expect(pausedNearEnd?.completed).toBe(false);
      expect(pausedNearEnd?.cueKey).toBe("short-1");
      expect(pausedNearEnd?.elapsedMs).toBe(5_500);

      // Second: play to natural end on <20s non-following director -> endedNaturally flushes completed=true.
      await act(async () => {
        shortDirector.play();
        advanceClock(700);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(shortDirector.getSnapshot().endedNaturally).toBe(true);
      expect(readLocalWatchProgress("g-short-paused", "anon")?.completed).toBe(true);

      // Third (WP-02): unmount during active mid-cue playback after director.dispose() runs first ->
      // preserves exact 4,500 ms offset instead of rewinding to 0 ms.
      const unmountDirector = new PresentationDirector<WatchCue>({
        policy,
        clock: fakeClock,
        followTail: false,
      });
      unmountDirector.load(
        [
          { key: "um-0", baseDurationMs: 10_000 },
          { key: "um-1", baseDurationMs: 10_000 },
        ],
        0,
      );
      await act(async () => {
        root.render(<ShortEndHarness dir={unmountDirector} gid="g-unmount-offset" />);
      });
      await act(async () => {
        unmountDirector.seek(1, 0);
        unmountDirector.play();
        advanceClock(4_500);
        await Promise.resolve();
      });
      await act(async () => {
        root.render(<div />);
      });
      const unmountedRecord = readLocalWatchProgress("g-unmount-offset", "anon");
      expect(unmountedRecord?.cueKey).toBe("um-1");
      expect(unmountedRecord?.elapsedMs).toBe(4_500);
      expect(readSessionWatchProgress("g-unmount-offset", "anon")?.elapsedMs).toBe(4_500);

      // WP-03 & WP-06: Account switch during in-flight initial progress lookup aborts User A and loads User B;
      // switching during active playback never writes User A's progress into User B's scope;
      // preResolvedDecision skips duplicate server lookups.
      let resolveUserAFetch!: (res: Response) => void;
      const serverProgressSaves: Array<{ auth: string | null; cueKey: string | null }> = [];
      let progressFetchCount = 0;
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const headers = (init?.headers ?? {}) as Record<string, string>;
          const auth = headers.Authorization ?? headers.authorization ?? null;
          if (url.includes("/api/watch/progress/") && (init?.method ?? "GET") === "GET") {
            progressFetchCount++;
            if (auth?.includes(userAJwt)) {
              return new Promise<Response>((resolve) => {
                resolveUserAFetch = resolve;
              });
            }
            return new Response(
              JSON.stringify({
                progress: makeRecord({
                  gameId: "g-switch",
                  cueKey: "user-b-cue",
                  elapsedMs: 3_300,
                  updatedAtMs: Date.now() + 5_000,
                }),
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (url.includes("/api/watch/progress/") && init?.method === "POST") {
            const body = JSON.parse(String(init.body ?? "{}")) as { cueKey?: string | null };
            serverProgressSaves.push({ auth, cueKey: body.cueKey ?? null });
            return new Response(JSON.stringify({ ok: true, saved: true }), { status: 200 });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
        { preconnect: originalFetch.preconnect },
      ) as typeof fetch;

      function InitialProbe({
        gid,
        preResolved,
      }: {
        gid: string;
        preResolved?: ReturnType<typeof resolveInitialWatchTarget> | null;
      }) {
        const res = useInitialWatchProgress(gid, true, false, false, preResolved);
        const cue =
          res.decision.kind === "session" || res.decision.kind === "singleton"
            ? res.decision.record.cueKey
            : res.decision.kind;
        return <div data-init-ready={String(res.ready)} data-init-cue={cue ?? ""} />;
      }

      setAuthToken(userAJwt);
      await act(async () => {
        root.render(<InitialProbe gid="g-switch" />);
      });
      expect(container.querySelector("[data-init-ready]")?.getAttribute("data-init-ready")).toBe("false");
      // Switch to User B while User A's lookup is still pending.
      await act(async () => {
        setAuthToken(makeJwt("user-b"));
        window.dispatchEvent(new Event("auth:session-ready"));
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      await act(async () => {
        resolveUserAFetch(
          new Response(
            JSON.stringify({
              progress: makeRecord({ gameId: "g-switch", cueKey: "user-a-stale-cue", elapsedMs: 900 }),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector("[data-init-ready]")?.getAttribute("data-init-ready")).toBe("true");
      expect(container.querySelector("[data-init-cue]")?.getAttribute("data-init-cue")).toBe("user-b-cue");

      // WP-06: preResolvedDecision resolves immediately without a second server lookup.
      const fetchesBeforePreResolved = progressFetchCount;
      const preResolved = resolveInitialWatchTarget({
        explicitLink: false,
        session: null,
        local: null,
        server: makeRecord({ gameId: "g-preresolved", cueKey: "pre-cue", audience: "omniscient" }),
        live: false,
      });
      await act(async () => {
        root.render(<InitialProbe gid="g-preresolved" preResolved={preResolved} />);
      });
      expect(progressFetchCount).toBe(fetchesBeforePreResolved);
      expect(container.querySelector("[data-init-ready]")?.getAttribute("data-init-ready")).toBe("true");
      expect(container.querySelector("[data-init-cue]")?.getAttribute("data-init-cue")).toBe("pre-cue");

      // WP-03: Active playback under User A switched to User B flushes User A's dirty spot strictly to User A.
      const scopeDir = new PresentationDirector<WatchCue>({
        policy,
        clock: fakeClock,
        followTail: false,
      });
      scopeDir.load([{ key: "uA-0", baseDurationMs: 10_000 }, { key: "uA-1", baseDurationMs: 10_000 }], 0);
      setAuthToken(userAJwt);
      await act(async () => {
        root.render(<ShortEndHarness dir={scopeDir} gid="g-acct-switch" />);
      });
      await act(async () => {
        scopeDir.seekTimeline(1, 2_500);
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        setAuthToken(makeJwt("user-b"));
        window.dispatchEvent(new Event("auth:session-ready"));
        await Promise.resolve();
      });
      expect(readLocalWatchProgress("g-acct-switch", "user:user-a")?.cueKey).toBe("uA-1");
      expect(readLocalWatchProgress("g-acct-switch", "user:user-b")).toBeNull();
      expect(serverProgressSaves.every((entry) => entry.auth?.includes(userAJwt))).toBe(true);

      // WP-08: Transition-based active view timer does not inflate brief bursts across 500ms ticks
      // and respects hidden tab transitions accurately.
      const origPerfNow = performance.now.bind(performance);
      let mockPerfNow = 100_000;
      Object.defineProperty(performance, "now", { configurable: true, value: () => mockPerfNow });
      const sentViews: Array<{ activeSeconds: number }> = [];
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/watch/view")) {
            sentViews.push(JSON.parse(String(init?.body ?? "{}")) as { activeSeconds: number });
          }
          return new Response(JSON.stringify({ counted: true }), { status: 200 });
        },
        { preconnect: originalFetch.preconnect },
      ) as typeof fetch;

      try {
        clearAuthToken();
        const viewDir = new PresentationDirector<WatchCue>({
          policy,
          clock: fakeClock,
          followTail: false,
        });
        viewDir.load([{ key: "v-0", baseDurationMs: 20_000 }], 0);
        function ViewTimerHarness() {
          useWatchProgressTracking({
            enabled: true,
            director: viewDir,
            timeline: {
              fps: 30,
              frameCount: 180, // 6s short clip -> requiredActiveSecondsForView = 3s
              getFrame: () => 10,
              subscribe: () => () => {},
              target: () => null,
            },
            gameId: "g-view-timer",
            gameKind: "influence",
            live: false,
            getCueMetadata: () => ({ canonicalSequence: 1, cursor: null, followingLive: false }),
          });
          return null;
        }
        await act(async () => {
          root.render(<ViewTimerHarness />);
        });
        // 4 brief play/pause bursts of 200ms each (0.8s total) with long paused gaps MUST NOT reach 3s threshold.
        for (let i = 0; i < 4; i++) {
          await act(async () => {
            mockPerfNow += 2_000; // paused gap
            viewDir.play();
            mockPerfNow += 200; // brief play
            viewDir.pause();
            await Promise.resolve();
          });
        }
        expect(sentViews).toHaveLength(0);

        // Hidden tab playback for 5,000ms MUST NOT count toward active view time.
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
        await act(async () => {
          viewDir.play();
          mockPerfNow += 5_000;
          viewDir.pause();
          await Promise.resolve();
        });
        expect(sentViews).toHaveLength(0);

        // Visible continuous playback for 2,300ms (total 0.8 + 2.3 = 3.1s >= 3.0s) triggers exactly one view.
        Object.defineProperty(document, "hidden", { configurable: true, value: false });
        document.dispatchEvent(new Event("visibilitychange"));
        await act(async () => {
          viewDir.play();
          mockPerfNow += 2_300;
          viewDir.pause();
          await Promise.resolve();
        });
        expect(sentViews).toHaveLength(1);
        expect(sentViews[0]!.activeSeconds).toBeGreaterThanOrEqual(3);
        expect(sentViews[0]!.activeSeconds).toBeLessThan(3.5);
      } finally {
        Object.defineProperty(document, "hidden", { configurable: true, value: false });
        Object.defineProperty(performance, "now", { configurable: true, value: origPerfNow });
      }

      // WP-01: Behind-live Influence resume MUST NOT render the live-edge spoiler on first paint
      // (client mount before or after passive effects).
      clearAuthToken();
      const liveGameId = "g-live-nosp";
      writeSessionWatchProgress(
        makeRecord({
          gameId: liveGameId,
          gameKind: "influence",
          cueKey: "classic:1:done",
          canonicalSequence: 1,
          elapsedMs: 1_500,
          followingLive: false,
          updatedAtMs: Date.now(),
        }),
        "anon",
      );
      const seenDomSnapshots: string[] = [];
      const observer = new dom.MutationObserver(() => {
        seenDomSnapshots.push(container.textContent ?? "");
      });
      observer.observe(container as unknown as Parameters<typeof observer.observe>[0], {
        childList: true,
        subtree: true,
        characterData: true,
      });
      await act(async () => {
        root.render(
          <DramaticReplayViewer
            live
            presentationHydrationStatus="ready"
            game={{
              id: liveGameId,
              slug: "live-nosp",
              status: "in_progress",
              visibility: "public",
              currentRound: 2,
              maxRounds: 4,
              currentPhase: "VOTE",
              playerCount: 2,
              players: [],
              modelLabel: "test",
              createdAt: "2026-10-06T00:00:00.000Z",
            }}
            players={[
              { id: "p1", name: "Alice", persona: "Strategist", status: "alive", shielded: false },
              { id: "p2", name: "Bob", persona: "Diplomat", status: "alive", shielded: false },
            ]}
            messages={[
              {
                id: 1,
                gameId: liveGameId,
                round: 1,
                phase: "INTRODUCTION",
                fromPlayerId: "p1",
                fromPlayerName: "Alice",
                toPlayerIds: null,
                scope: "public",
                text: "EARLY_SAFE_OPENING_LINE",
                timestamp: 1000,
              },
              {
                id: 2,
                gameId: liveGameId,
                round: 2,
                phase: "VOTE",
                fromPlayerId: "p2",
                fromPlayerName: "Bob",
                toPlayerIds: null,
                scope: "public",
                text: "LATE_LIVE_SPOILER_ELIMINATION",
                timestamp: 2000,
              },
            ]}
          />,
        );
      });
      observer.disconnect();
      seenDomSnapshots.push(container.textContent ?? "");
      expect(seenDomSnapshots.some((text) => text.includes("LATE_LIVE_SPOILER_ELIMINATION") || text.includes("VOTE PHASE"))).toBe(false);
      expect(container.textContent ?? "").toContain("Round 1");

      // UC-04: Consecutive keyboard/click activations of the same thumb produce distinct
      // sr-only live-region announcements while keeping buttons stateless with no visible toast.
      const a11yReactions: string[] = [];
      await act(async () => {
        root.render(<MomentReactions onReact={(s) => a11yReactions.push(s)} />);
      });
      const a11yUp = container.querySelector('[data-moment-reaction="up"]') as HTMLButtonElement;
      const a11yDown = container.querySelector('[data-moment-reaction="down"]') as HTMLButtonElement;
      const statusRegion = container.querySelector('[role="status"]') as HTMLElement;
      expect(a11yUp.getAttribute("aria-pressed")).toBeNull();
      expect(statusRegion.className).toContain("sr-only");
      const announcements: string[] = [];
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          a11yUp.focus();
          a11yUp.dispatchEvent(new Event("keydown", { bubbles: true }));
          a11yUp.click();
        });
        announcements.push(statusRegion.textContent ?? "");
      }
      expect(announcements).toEqual([
        "Liked this moment",
        "Liked this moment (2)",
        "Liked this moment (3)",
      ]);
      await act(async () => {
        a11yDown.focus();
        a11yDown.dispatchEvent(new Event("keydown", { bubbles: true }));
        a11yDown.click();
      });
      expect(statusRegion.textContent).toBe("Disliked this moment");
      await act(async () => {
        a11yDown.click();
      });
      expect(statusRegion.textContent).toBe("Disliked this moment (2)");
      expect(a11yReactions).toEqual(["up", "up", "up", "down", "down"]);

      // UC-02: Delayed first submission + opposite sentiment + immediate pagehide MUST deliver
      // both bursts with keepalive=true and strictly increasing clientSeq for the same clientSessionId,
      // and MUST also drain queued bursts waiting behind an in-flight request.
      const reactionFetches: Array<{ body: Record<string, unknown>; keepalive: boolean | undefined }> = [];
      let resolveDelayedFirst: (() => void) | null = null;
      let fetchCallIdx = 0;
      globalThis.fetch = Object.assign(
        (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/watch/moment-reaction")) {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            reactionFetches.push({ body: parsed, keepalive: init?.keepalive });
            fetchCallIdx += 1;
            if (fetchCallIdx === 1) {
              return new Promise<Response>((resolve) => {
                resolveDelayedFirst = () =>
                  resolve(new Response(JSON.stringify({ recorded: true }), { status: 200 }));
              });
            }
            return Promise.resolve(new Response(JSON.stringify({ recorded: true }), { status: 200 }));
          }
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        },
        { preconnect: originalFetch.preconnect },
      ) as typeof fetch;

      const rxDirector = new PresentationDirector<WatchCue>({ policy, followTail: false });
      rxDirector.load([
        { key: "rx-cue-0", baseDurationMs: 4000 },
        { key: "rx-cue-1", baseDurationMs: 4000 },
      ]);
      function ReactionBatcherHarness() {
        const react = useMomentReactionBatcher({
          enabled: true,
          director: rxDirector,
          gameId: "g-rx-order",
          gameKind: "influence",
          playbackMode: "replay",
          getActivePart: () => "speech",
        });
        return (
          <div>
            <button type="button" data-rx-btn="up" onClick={() => react("up")}>up</button>
            <button type="button" data-rx-btn="down" onClick={() => react("down")}>down</button>
          </div>
        );
      }
      await act(async () => {
        root.render(<ReactionBatcherHarness />);
      });
      const rxUpBtn = container.querySelector('[data-rx-btn="up"]') as HTMLButtonElement;
      const rxDownBtn = container.querySelector('[data-rx-btn="down"]') as HTMLButtonElement;
      // Tap up (pending), then immediately tap down (flushes up in-flight & delayed; down sits pending),
      // then move to cue-1 and tap up (queues down behind delayed up, cue-1 up pending), then pagehide!
      await act(async () => {
        rxUpBtn.click();
        rxDownBtn.click();
        rxDirector.seek(1, 0);
        rxUpBtn.click();
      });
      // Only the first delayed request is currently dispatched while the others are queued/pending.
      expect(reactionFetches).toHaveLength(1);
      expect(reactionFetches[0]!.keepalive).toBe(true);
      expect(reactionFetches[0]!.body).toMatchObject({ cueKey: "rx-cue-0", sentiment: "up", clientSeq: 1 });

      // Immediate pagehide while first submission is still unresolved drains both queued & pending synchronously.
      await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
      });
      expect(reactionFetches).toHaveLength(3);
      expect(reactionFetches.every((req) => req.keepalive === true)).toBe(true);
      const sessionIds = new Set(reactionFetches.map((req) => req.body.clientSessionId));
      expect(sessionIds.size).toBe(1);
      expect(reactionFetches.map((req) => [req.body.cueKey, req.body.sentiment, req.body.clientSeq])).toEqual([
        ["rx-cue-0", "up", 1],
        ["rx-cue-0", "down", 2],
        ["rx-cue-1", "up", 3],
      ]);
      // UC-08: Verify cumulative run tracking (same-sentiment bursts accumulate clientRunTapCount
      // within a run while tapCount stays incremental, and sentiment flip increments clientRunId).
      expect(reactionFetches.map((req) => [req.body.clientRunId, req.body.clientRunTapCount, req.body.tapCount])).toEqual([
        [1, 1, 1],
        [2, 1, 1],
        [1, 1, 1],
      ]);
      // Resolving the delayed first request afterward must not duplicate any already-drained bursts.
      await act(async () => {
        resolveDelayedFirst?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(reactionFetches).toHaveLength(3);

      // Same-sentiment consecutive bursts (3 up flushed, then 2 more up flushed) carry cumulative clientRunTapCount=3 then 5
      // with identical clientRunId=1 while tapCount deltas stay 3 then 2.
      reactionFetches.length = 0;
      await act(async () => {
        rxDirector.seek(0, 0);
        rxUpBtn.click();
        rxUpBtn.click();
        rxUpBtn.click();
        window.dispatchEvent(new Event("pagehide"));
      });
      await act(async () => {
        rxUpBtn.click();
        rxUpBtn.click();
        window.dispatchEvent(new Event("pagehide"));
      });
      expect(reactionFetches.map((req) => [req.body.sentiment, req.body.tapCount, req.body.clientRunId, req.body.clientRunTapCount])).toEqual([
        ["up", 3, 3, 3],
        ["up", 2, 3, 5],
      ]);

      // WP-09: Authenticated tab hidden during the opening 5-second dead zone (where forced visibility
      // flush intentionally returns null) MUST consume dirty state so hidden playback advancing to
      // natural end NEVER overwrites Tab 2's foreground progress on visible tick, pagehide, or unmount.
      setAuthToken(userAJwt);
      let hiddenPutCount = 0;
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/api/watch/progress/g-hidden-end") && init?.method === "PUT") {
            hiddenPutCount += 1;
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
        { preconnect: originalFetch.preconnect },
      ) as typeof fetch;

      const hiddenDir = new PresentationDirector<WatchCue>({
        policy,
        clock: fakeClock,
        followTail: false,
      });
      hiddenDir.load([
        { key: "hc-0", baseDurationMs: 4000 },
        { key: "hc-1", baseDurationMs: 4000 },
      ]);
      function HiddenEndHarness() {
        useWatchProgressTracking({
          enabled: true,
          director: hiddenDir,
          timeline: {
            fps: 30,
            frameCount: 240,
            getFrame: () => Math.min(239, Math.round((hiddenDir.getSnapshot().cursor * 4000 + hiddenDir.getElapsedBaseMs()) / 1000 * 30)),
            subscribe: () => () => {},
            target: () => null,
          },
          gameId: "g-hidden-end",
          gameKind: "influence",
          live: false,
          getCueMetadata: () => {
            const snap = hiddenDir.getSnapshot();
            return {
              canonicalSequence: snap.cursor + 1,
              cursor: null,
              followingLive: false,
              canComplete: true,
              atEpisodeEnd: snap.endedNaturally && snap.cursor >= 1,
            };
          },
        });
        return null;
      }
      await act(async () => {
        root.render(<HiddenEndHarness />);
      });
      // Visible playback for 1.5s inside the 5s opening dead zone (dirty via cue-0 playback, buildRecord() -> null),
      // then switch away (hide Tab 1).
      await act(async () => {
        hiddenDir.play();
        advanceClock(1500);
        await Promise.resolve();
      });
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });
      // Tab 2 (foreground) writes realistic resumable progress at Date.now() while Tab 1 is hidden.
      const tab2Timestamp = Date.now();
      writeLocalWatchProgress(
        makeRecord({
          gameId: "g-hidden-end",
          gameKind: "influence",
          cueKey: "hc-0",
          elapsedMs: 1234,
          completed: false,
          progressRatio: 0.15,
          updatedAtMs: tab2Timestamp,
        }),
        "user:user-a",
      );
      hiddenPutCount = 0;
      // Tab 1's hidden director reaches natural completion.
      await act(async () => {
        advanceClock(8_000);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(hiddenDir.getSnapshot().endedNaturally).toBe(true);
      expect(hiddenPutCount).toBe(0);
      expect(readLocalWatchProgress("g-hidden-end", "user:user-a")).toMatchObject({
        cueKey: "hc-0",
        elapsedMs: 1234,
        completed: false,
        updatedAtMs: tab2Timestamp,
      });
      // Returning to Tab 1 + waiting past a visible 500ms interval tick + pagehide + unmount
      // MUST NOT overwrite local or server progress with a stale hidden completion.
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await new Promise((resolve) => setTimeout(resolve, 600));
        window.dispatchEvent(new Event("pagehide"));
        root.render(<div />);
        await Promise.resolve();
      });
      expect(hiddenPutCount).toBe(0);
      expect(readLocalWatchProgress("g-hidden-end", "user:user-a")).toMatchObject({
        cueKey: "hc-0",
        elapsedMs: 1234,
        completed: false,
        updatedAtMs: tab2Timestamp,
      });
      clearAuthToken();

      // WP-03: Mounted DramaticReplayViewer remounts and applies the next viewer's resume target
      // on A -> B switch (with existing sessionStorage progress) AND A -> anonymous logout so
      // continued playback never saves account A's position into account B or anonymous.
      const scopeSwitchGameId = "g-mounted-switch";
      writeSessionWatchProgress(
        makeRecord({
          gameId: scopeSwitchGameId,
          gameKind: "influence",
          cueKey: "classic:2:done",
          canonicalSequence: 2,
          elapsedMs: 1_800,
          updatedAtMs: Date.now() + 1_000,
        }),
        "user:user-a",
      );
      writeSessionWatchProgress(
        makeRecord({
          gameId: scopeSwitchGameId,
          gameKind: "influence",
          cueKey: "classic:1:done",
          canonicalSequence: 1,
          elapsedMs: 600,
          updatedAtMs: Date.now() + 2_000,
        }),
        "user:user-b",
      );
      setAuthToken(userAJwt);
      const switchViewerProps = {
        live: false,
        presentationHydrationStatus: "ready" as const,
        game: {
          id: scopeSwitchGameId,
          slug: "mounted-switch",
          status: "completed" as const,
          visibility: "public" as const,
          currentRound: 2,
          maxRounds: 4,
          currentPhase: "END" as const,
          playerCount: 2,
          players: [],
          modelLabel: "test",
          createdAt: "2026-10-06T00:00:00.000Z",
        },
        players: [
          { id: "p1", name: "Alice", persona: "Strategist", status: "alive" as const, shielded: false },
          { id: "p2", name: "Bob", persona: "Diplomat", status: "alive" as const, shielded: false },
        ],
        messages: [
          {
            id: 1,
            gameId: scopeSwitchGameId,
            round: 1,
            phase: "INTRODUCTION" as const,
            fromPlayerId: "p1",
            fromPlayerName: "Alice",
            toPlayerIds: null,
            scope: "public" as const,
            text: "ACCOUNT_B_ROUND_ONE_LINE",
            timestamp: 1000,
          },
          {
            id: 2,
            gameId: scopeSwitchGameId,
            round: 2,
            phase: "VOTE" as const,
            fromPlayerId: "p2",
            fromPlayerName: "Bob",
            toPlayerIds: null,
            scope: "public" as const,
            text: "ACCOUNT_A_ROUND_TWO_LINE",
            timestamp: 2000,
          },
        ],
      };
      await act(async () => {
        root.render(<DramaticReplayViewer {...switchViewerProps} />);
      });
      expect(container.textContent ?? "").toContain("Round 2");

      // Switch to user-b (who already has sessionStorage progress at Round 1) -> viewer MUST remount
      // and resume Round 1 instead of staying at user-a's Round 2; triggering a flush persists Round 1 only.
      await act(async () => {
        setAuthToken(userBJwt);
        window.dispatchEvent(new Event("auth:session-ready"));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent ?? "").toContain("Round 1");
      await act(async () => {
        window.dispatchEvent(new Event("pagehide"));
        await Promise.resolve();
      });
      expect(readSessionWatchProgress(scopeSwitchGameId, "user:user-b")?.canonicalSequence).toBe(1);

      // Logout to anonymous -> viewer MUST remount cleanly at the beginning (opening 0:00);
      // skipping intro into Round 1 and flushing must never inherit or persist user-a's Round 2.
      await act(async () => {
        clearAuthToken();
        window.dispatchEvent(new Event("auth:session-cleared"));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.textContent ?? "").toContain("THE HOUSE");
      expect(container.textContent ?? "").not.toContain("Round 2");
      expect(container.textContent ?? "").not.toContain("ACCOUNT_A_ROUND_TWO_LINE");
      const skipIntroBtn = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("Skip intro"));
      if (skipIntroBtn) {
        await act(async () => {
          skipIntroBtn.click();
          await Promise.resolve();
          await Promise.resolve();
          window.dispatchEvent(new Event("pagehide"));
          await Promise.resolve();
        });
      }
      expect(readSessionWatchProgress(scopeSwitchGameId, "anon")?.canonicalSequence ?? null).not.toBe(2);
      expect(readLocalWatchProgress(scopeSwitchGameId, "anon")?.canonicalSequence ?? null).not.toBe(2);

      await act(async () => {
        root.unmount();
      });
    } finally {
      for (const handle of rafIds) clearTimeout(handle);
      rafIds.clear();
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

  test("enforces aggregate 10-tap cap per cue across sentiments and joins watch_moment_reacted to watch_id, position, and canonical game_id for Influence and Werewolf", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { mock } from "bun:test";
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/games/test-match" });
          for (const name of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "Node", "Event"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          const analyticsEvents = [];
          mock.module("@/lib/product-analytics", () => ({
            analyticsActive: () => true,
            analyticsTelemetryActive: () => true,
            getConversionSessionId: () => undefined,
            captureRequestFailure: () => {},
            markReportedRequest: () => {},
            analyticsOperation: () => null,
            measureProductRequest: (_op, request) => request(),
            subscribeAnalyticsActivity: () => () => {},
            captureProductEvent: (event, properties) => {
              analyticsEvents.push({ event, properties });
            },
          }));

          const firstPartyRequests = [];
          globalThis.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.includes("/api/watch/moment-reaction")) {
              firstPartyRequests.push({
                body: JSON.parse(String(init?.body ?? "{}")),
                keepalive: init?.keepalive,
              });
            }
            return new Response(JSON.stringify({ recorded: true }), { status: 200 });
          };

          const { createElement } = await import("react");
          const { render, act, cleanup } = await import("@testing-library/react");
          const { PresentationDirector } = await import("./src/components/watch/watch-director");
          const { useWatchAnalytics } = await import("./src/components/watch/use-watch-analytics");
          const { useMomentReactionBatcher } = await import("./src/components/watch/use-watch-tracking");

          const policy = {
            position: (cue) => cue.pos,
            speech: () => null,
            isCatchUp: () => false,
            acceptAtWatermark: () => true,
            reconcile: (cues) => cues,
          };

          // 1. Influence: UUID game_id in both first-party & PostHog, matching watch_id + position,
          //    AND mixed-sentiment aggregate 10-tap cap (6 up + 6 down => 6 up + 4 down = 10 total).
          const infDirector = new PresentationDirector({ policy, followTail: false });
          infDirector.load([{ key: "inf:cue:7", baseDurationMs: 5000, pos: 7 }]);
          let infReact = null;
          function InfluenceHarness() {
            const getWatchId = useWatchAnalytics(infDirector, "inf-uuid-123", "influence", "replay");
            infReact = useMomentReactionBatcher({
              enabled: true,
              director: infDirector,
              gameId: "inf-uuid-123",
              analyticsGameId: "inf-uuid-123",
              getWatchId,
              gameKind: "influence",
              playbackMode: "replay",
              getActivePart: () => "speech",
            });
            return null;
          }
          await act(async () => { render(createElement(InfluenceHarness)); });
          await act(async () => {
            for (let i = 0; i < 6; i++) infReact("up");
            for (let i = 0; i < 6; i++) infReact("down");
            window.dispatchEvent(new dom.Event("pagehide"));
          });
          await act(async () => cleanup());

          const infOpened = analyticsEvents.find((e) => e.event === "watch_opened" && e.properties.game_kind === "influence");
          assert.ok(infOpened && typeof infOpened.properties.watch_id === "string");
          const infReactions = analyticsEvents.filter((e) => e.event === "watch_moment_reacted" && e.properties.game_kind === "influence");
          const infFirstParty = firstPartyRequests.filter((r) => r.body.gameKind === "influence");
          assert.equal(infReactions.length, 2);
          assert.equal(infFirstParty.length, 2);
          assert.equal(infFirstParty.reduce((sum, r) => sum + r.body.tapCount, 0), 10);
          assert.equal(infReactions.reduce((sum, e) => sum + e.properties.tap_count, 0), 10);
          assert.deepEqual(infFirstParty.map((r) => [r.body.sentiment, r.body.tapCount]), [["up", 6], ["down", 4]]);
          for (const ev of infReactions) {
            assert.equal(ev.properties.game_id, "inf-uuid-123");
            assert.equal(ev.properties.watch_id, infOpened.properties.watch_id);
            assert.equal(ev.properties.position, 7);
          }

          // 2. Werewolf: UUID gameId for first-party persistence, slug game_id for PostHog,
          //    matching watch_id and canonical cursor position.
          const wolfDirector = new PresentationDirector({ policy, followTail: false });
          wolfDirector.load([{ key: "wolf:mystery:14", baseDurationMs: 4000, pos: 14 }]);
          let wolfReact = null;
          function WerewolfHarness() {
            const getWatchId = useWatchAnalytics(wolfDirector, "shadow-hollow-slug", "werewolf", "live");
            wolfReact = useMomentReactionBatcher({
              enabled: true,
              director: wolfDirector,
              gameId: "wolf-uuid-999",
              analyticsGameId: "shadow-hollow-slug",
              getWatchId,
              gameKind: "werewolf",
              playbackMode: "live",
              audience: "mystery",
              getActivePart: () => "speech",
            });
            return null;
          }
          await act(async () => { render(createElement(WerewolfHarness)); });
          await act(async () => {
            wolfReact("up");
            wolfReact("up");
            window.dispatchEvent(new dom.Event("pagehide"));
          });
          await act(async () => cleanup());

          const wolfOpened = analyticsEvents.find((e) => e.event === "watch_opened" && e.properties.game_kind === "werewolf");
          assert.ok(wolfOpened && typeof wolfOpened.properties.watch_id === "string");
          const wolfReaction = analyticsEvents.find((e) => e.event === "watch_moment_reacted" && e.properties.game_kind === "werewolf");
          const wolfFirstParty = firstPartyRequests.find((r) => r.body.gameKind === "werewolf");
          assert.equal(wolfFirstParty.body.gameId, "wolf-uuid-999");
          assert.equal(wolfFirstParty.body.tapCount, 2);
          assert.equal(wolfReaction.properties.game_id, "shadow-hollow-slug");
          assert.equal(wolfReaction.properties.watch_id, wolfOpened.properties.watch_id);
          assert.equal(wolfReaction.properties.position, 14);
          assert.equal(wolfReaction.properties.audience, "mystery");
          assert.equal(wolfReaction.properties.watch_mode, "live");

          await dom.close();
          process.exit(0);
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("HouseGameEntry + Werewolf account switch preserves original entry share across client-resolved identity unmount and resumes incoming account's saved position", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { mock } from "bun:test";
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/games/wolf-switch-slug/replay" });
          for (const name of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "CustomEvent", "history", "location", "matchMedia", "ResizeObserver", "IntersectionObserver"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }
          globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 16);
          globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

          mock.module("next/navigation", () => ({
            useRouter: () => ({ push: () => {}, replace: () => {} }),
            usePathname: () => "/games/wolf-switch-slug/replay",
            useSearchParams: () => new URLSearchParams(""),
          }));
          mock.module("next/link", () => ({
            default: ({ href, children, ...rest }) => createElement("a", { href, ...rest }, children),
            useLinkStatus: () => ({ pending: false }),
          }));
          mock.module("@/lib/product-analytics", () => ({
            analyticsActive: () => false,
            analyticsTelemetryActive: () => false,
            getConversionSessionId: () => undefined,
            captureRequestFailure: () => {},
            markReportedRequest: () => {},
            analyticsOperation: () => null,
            measureProductRequest: (_op, request) => request(),
            subscribeAnalyticsActivity: () => () => {},
            captureProductEvent: () => {},
          }));

          const makeJwt = (sub) => {
            const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
            const p = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
            return h + "." + p + ".sig";
          };
          const jwtA = makeJwt("wolf-user-a");
          const jwtB = makeJwt("wolf-user-b");

          const players = [{ id: "p1", name: "Ada", avatarUrl: null, personaKey: null, alive: true }];
          const makeWindow = (audience, fromCursor) => {
            const moments = [1, 2].map((cursor) => ({
              cursor,
              entry: {
                kind: "speech",
                day: cursor,
                actorId: "p1",
                audience: "public",
                text: audience.toUpperCase() + "_SPEECH_CURSOR_" + cursor,
                cue: null,
              },
              snapshot: {
                gameId: "wolf-switch-id",
                rulesVersion: 14,
                preset: "one_wolf",
                audience,
                day: cursor,
                maxDays: 5,
                phase: "day",
                discussion: null,
                cursor,
                players,
                outcome: null,
              },
              chapterId: "day:" + cursor,
              sceneId: "scene:" + cursor,
              mediaKey: null,
            }));
            return {
              gameId: "wolf-switch-id",
              slug: "wolf-switch-slug",
              status: "completed",
              audience,
              rulesVersion: 14,
              publicationCutoff: "2026-10-06T00:00:00.000Z",
              latestCursor: 2,
              fromCursor,
              throughCursor: 2,
              players: players.map((p) => ({ ...p, personality: "", backstory: "" })),
              moments,
              navigation: [],
              playback: [1, 2].map((cursor) => ({
                cursor,
                steps: 1,
                durationsMs: [4000],
                keys: ["wolf-switch-id:" + audience + ":" + cursor],
              })),
              media: {},
            };
          };

          const lobbyPayload = {
            id: "wolf-switch-id",
            slug: "wolf-switch-slug",
            gameKind: "werewolf",
            status: "completed",
            visibility: "public",
            started: true,
            playerCount: 6,
            modelLabel: "test",
            preset: "one_wolf",
            players: [],
            episode: { title: "Wolf Test", description: "desc" },
          };

          const watchRequests = [];
          let entryFetchCount = 0;
          let resolveAccountBEntry = null;
          globalThis.fetch = async (input) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (url.includes("/api/game-entries/wolf-switch-slug")) {
              entryFetchCount += 1;
              if (entryFetchCount === 2) {
                // Delay Account B's client identity lookup so HouseGameEntry renders GameEntryLoading
                // and unmounts WerewolfEntry completely while window.location.search holds A's URL.
                await new Promise((resolve) => {
                  resolveAccountBEntry = resolve;
                });
              }
              return new Response(JSON.stringify({
                id: "wolf-switch-id",
                slug: "wolf-switch-slug",
                gameKind: "werewolf",
                visibility: "public",
              }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            if (url.includes("/api/watch/progress/wolf-switch-id")) {
              // Account B has server-only progress at cursor 1 (mystery).
              return new Response(JSON.stringify({
                progress: {
                  gameId: "wolf-switch-id",
                  gameKind: "werewolf",
                  cueKey: "wolf-switch-id:mystery:1",
                  elapsedMs: 1500,
                  canonicalSequence: null,
                  cursor: 1,
                  audience: "mystery",
                  progressRatio: 0.1,
                  completed: false,
                  followingLive: false,
                  updatedAtMs: Date.now(),
                },
              }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            if (url.includes("/audio") || url.includes("/voice")) {
              return new Response(JSON.stringify({ status: "none", segments: [] }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            if (url.includes("/watch")) {
              watchRequests.push(url);
              const parsed = new URL(url, "http://localhost");
              const aud = parsed.searchParams.get("audience") || "mystery";
              const from = Number(parsed.searchParams.get("fromCursor") || "1");
              return new Response(JSON.stringify(makeWindow(aud, from)), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            if (url.includes("/api/werewolf/wolf-switch-slug")) {
              return new Response(JSON.stringify(lobbyPayload), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            if (url.includes("/position")) {
              return new Response(JSON.stringify({ cursor: 2, key: "wolf-switch-id:omniscient:2" }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          };

          const { createElement } = await import("react");
          const { render, act, cleanup, waitFor } = await import("@testing-library/react");
          const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
          const { setAuthToken } = await import("./src/lib/api");
          const { writeSessionWatchProgress } = await import("./src/lib/watch-progress");
          const { InfluenceAuthContext } = await import("./src/hooks/use-auth");
          const { HouseGameEntry } = await import("./src/components/games/house-game-entry");

          writeSessionWatchProgress({
            gameId: "wolf-switch-id",
            gameKind: "werewolf",
            cueKey: "wolf-switch-id:mystery:2",
            elapsedMs: 1500,
            canonicalSequence: null,
            cursor: 2,
            audience: "mystery",
            progressRatio: 0.7,
            completed: false,
            followingLive: false,
            updatedAtMs: Date.now() - 1000,
          }, "user:wolf-user-a");

          const makeAuthState = (userId) => ({
            ready: true,
            authenticated: true,
            account: { id: userId, publicId: userId, roles: ["gamer"], permissions: [] },
            tokenClaims: null,
            hydrationError: false,
            refresh: async () => {},
            openSignIn: () => {},
            signOut: async () => {},
          });

          setAuthToken(jwtA);
          const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

          // Mount HouseGameEntry WITHOUT initial identity (client-resolved metadata bootstrap fallback).
          let view;
          const renderTree = (authValue) =>
            createElement(
              QueryClientProvider,
              { client: queryClient },
              createElement(
                InfluenceAuthContext.Provider,
                { value: authValue },
                createElement(HouseGameEntry, {
                  slug: "wolf-switch-slug",
                  mode: "replay",
                  initialStatus: 503,
                }),
              ),
            );

          await act(async () => {
            view = render(renderTree(makeAuthState("wolf-user-a")));
          });
          await waitFor(() => {
            const text = view.container.textContent || "";
            assert.ok(text.includes("MYSTERY_SPEECH_CURSOR_2"), "Expected Account A cursor 2, got: " + text);
          });

          // Simulate Account A switching audiences (mutates window.location.search via history.replaceState).
          window.history.replaceState(
            window.history.state,
            "",
            "/games/wolf-switch-slug/replay/omniscient?cursor=2&cue=wolf-switch-id%3Aomniscient%3A2&t=1.5",
          );
          assert.ok(window.location.search.includes("cue=wolf-switch-id"));

          // Switch to Account B -> HouseGameEntry re-queries client identity (delayed) and unmounts WerewolfEntry!
          watchRequests.length = 0;
          await act(async () => {
            setAuthToken(jwtB);
            view.rerender(renderTree(makeAuthState("wolf-user-b")));
            window.dispatchEvent(new dom.Event("auth:session-ready"));
            await Promise.resolve();
          });
          // Confirm WerewolfEntry + stage actually unmounted into GameEntryLoading while B's identity fetch is pending.
          await waitFor(() => {
            assert.equal(entryFetchCount, 2);
            assert.equal(view.container.querySelector("[data-werewolf-stage]"), null);
          });
          assert.ok(resolveAccountBEntry, "Expected delayed Account B identity resolver");

          // Release Account B's identity fetch -> HouseGameEntry remounts WerewolfEntry with frozen original share
          // so Account B resumes at Account B's saved cursor 1 (mystery), NOT Account A's cursor 2 omniscient URL!
          await act(async () => {
            resolveAccountBEntry();
            await Promise.resolve();
          });
          await waitFor(() => {
            const text = view.container.textContent || "";
            assert.ok(text.includes("MYSTERY_SPEECH_CURSOR_1"), "Expected Account B cursor 1, got: " + text);
          });
          const stage = view.container.querySelector("[data-werewolf-stage]");
          assert.equal(stage?.getAttribute("data-cursor"), "1");
          assert.ok(watchRequests.some((u) => u.includes("audience=mystery")));
          assert.ok(!watchRequests.some((u) => u.includes("audience=omniscient")));
          assert.ok(!(view.container.textContent || "").includes("OMNISCIENT_SPEECH_CURSOR_2"));
          assert.ok(!(view.container.textContent || "").includes("MYSTERY_SPEECH_CURSOR_2"));

          await act(async () => cleanup());
          queryClient.clear();
          await dom.close();
          process.exit(0);
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("WatchProgressProvider requeues failed card batches with bounded retry/backoff and allows remount recovery after exhaustion", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/games" });
          for (const name of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "CustomEvent"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          const makeJwt = (sub) => {
            const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
            const p = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
            return h + "." + p + ".sig";
          };

          const { createElement } = await import("react");
          const { render, act, cleanup, waitFor } = await import("@testing-library/react");
          const { setAuthToken } = await import("./src/lib/api");
          const { WatchProgressProvider, useCardWatchProgress } = await import("./src/components/watch/watch-progress-context");

          setAuthToken(makeJwt("batch-retry-user"));

          let transientCalls = 0;
          let exhaustedCalls = 0;
          let allowExhaustedRecover = false;
          globalThis.fetch = async (_input, init) => {
            const parsed = JSON.parse(String(init?.body ?? "{}"));
            const ids = parsed.gameIds || [];
            if (ids.includes("game-transient-503")) {
              transientCalls += 1;
              if (transientCalls === 1) {
                return new Response(JSON.stringify({ error: "incomplete" }), {
                  status: 503,
                  headers: { "Content-Type": "application/json", "Retry-After": "0" },
                });
              }
              return new Response(JSON.stringify({
                items: {
                  "game-transient-503": {
                    gameId: "game-transient-503",
                    progressRatio: 0.65,
                    completed: false,
                    audience: null,
                    updatedAtMs: Date.now(),
                  },
                },
              }), { status: 200, headers: { "Content-Type": "application/json" } });
            }
            if (ids.includes("game-exhausted-503")) {
              exhaustedCalls += 1;
              if (!allowExhaustedRecover) {
                return new Response(JSON.stringify({ error: "still failing" }), {
                  status: 503,
                  headers: { "Content-Type": "application/json", "Retry-After": "0" },
                });
              }
              return new Response(JSON.stringify({
                items: {
                  "game-exhausted-503": {
                    gameId: "game-exhausted-503",
                    progressRatio: 0.8,
                    completed: false,
                    audience: null,
                    updatedAtMs: Date.now(),
                  },
                },
              }), { status: 200, headers: { "Content-Type": "application/json" } });
            }
            return new Response(JSON.stringify({ items: {} }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          };

          function CardProbe({ gameId }) {
            const summary = useCardWatchProgress(gameId, true);
            return createElement("div", { "data-card": gameId }, summary ? String(Math.round(summary.progressRatio * 100)) : "none");
          }

          // (1) Transient 503 retries automatically with backoff and hydrates 65%.
          let view;
          await act(async () => {
            view = render(
              createElement(
                WatchProgressProvider,
                null,
                createElement(CardProbe, { gameId: "game-transient-503" }),
              ),
            );
          });
          await waitFor(() => {
            assert.equal(view.container.querySelector("[data-card='game-transient-503']")?.textContent, "65");
          }, { timeout: 2500 });
          assert.equal(transientCalls, 2);

          // (2) Persistent 503 stops after bounded retry limit (1 initial + 3 retries = 4 calls),
          //     and does NOT leave the ID stuck in requestedIdsRef so remounting recovers cleanly!
          await act(async () => {
            view.rerender(
              createElement(
                WatchProgressProvider,
                null,
                createElement(CardProbe, { gameId: "game-exhausted-503" }),
              ),
            );
          });
          await waitFor(() => {
            assert.equal(exhaustedCalls, 4);
          }, { timeout: 4000 });
          // Wait briefly to verify no unbounded 5th attempt fires.
          await new Promise((r) => setTimeout(r, 400));
          assert.equal(exhaustedCalls, 4);

          // Unmount the card while keeping the same WatchProgressProvider mounted, recover server, and remount card!
          allowExhaustedRecover = true;
          await act(async () => {
            view.rerender(createElement(WatchProgressProvider, null, createElement("span", null, "idle")));
          });
          await act(async () => {
            view.rerender(
              createElement(
                WatchProgressProvider,
                null,
                createElement(CardProbe, { gameId: "game-exhausted-503" }),
              ),
            );
          });
          await waitFor(() => {
            assert.equal(view.container.querySelector("[data-card='game-exhausted-503']")?.textContent, "80");
          }, { timeout: 2000 });
          assert.equal(exhaustedCalls, 5);

          await act(async () => cleanup());
          await dom.close();
          process.exit(0);
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("parseRetryAfterMs preserves minute-long quota resets and parses HTTP-date headers", () => {
    const now = Date.UTC(2026, 11, 20, 2, 0, 0);
    expect(parseRetryAfterMs("0", now)).toBe(0);
    expect(parseRetryAfterMs("45", now)).toBe(45_000);
    expect(parseRetryAfterMs("60", now)).toBe(60_000);
    expect(parseRetryAfterMs("600", now)).toBe(120_000);
    expect(parseRetryAfterMs(new Date(now + 55_000).toUTCString(), now)).toBe(55_000);
    expect(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfterMs("not-a-date", now)).toBeUndefined();
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
  });

  test("WatchProgressProvider honors long 429 Retry-After resets instead of capping retries at 5s", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/games" });
          for (const name of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "CustomEvent"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          let fakeNow = 1_800_000_000_000;
          Date.now = () => fakeNow;

          const scheduledTimers = [];
          let nextTimerId = 1;
          dom.setTimeout = (cb, ms = 0) => {
            const id = nextTimerId++;
            scheduledTimers.push({ id, cb, delay: Number(ms), cleared: false });
            return id;
          };
          dom.clearTimeout = (id) => {
            const entry = scheduledTimers.find((t) => t.id === id);
            if (entry) entry.cleared = true;
          };

          const makeJwt = (sub) => {
            const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
            const p = Buffer.from(JSON.stringify({ sub, exp: Math.floor(fakeNow / 1000) + 3600 })).toString("base64url");
            return h + "." + p + ".sig";
          };

          const { createElement } = await import("react");
          const { render, act, cleanup } = await import("@testing-library/react");
          const { setAuthToken } = await import("./src/lib/api");
          const { WatchProgressProvider, useCardWatchProgress } = await import("./src/components/watch/watch-progress-context");

          setAuthToken(makeJwt("quota-retry-user"));

          const calls = [];
          globalThis.fetch = async (_input, init) => {
            const parsed = JSON.parse(String(init?.body ?? "{}"));
            calls.push(parsed.gameIds);
            if (calls.length === 1) {
              return new Response(JSON.stringify({ error: "Too many watch progress read requests" }), {
                status: 429,
                headers: { "Content-Type": "application/json", "Retry-After": "45" },
              });
            }
            const items = {};
            for (const id of parsed.gameIds) {
              items[id] = {
                gameId: id,
                progressRatio: id === "game-quota-1" ? 0.72 : 0.34,
                completed: false,
                audience: null,
                updatedAtMs: fakeNow,
              };
            }
            return new Response(JSON.stringify({ items }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          };

          function CardProbe({ gameId }) {
            const summary = useCardWatchProgress(gameId, true);
            return createElement("div", { "data-card": gameId }, summary ? String(Math.round(summary.progressRatio * 100)) : "none");
          }

          let view;
          await act(async () => {
            view = render(
              createElement(
                WatchProgressProvider,
                null,
                createElement(CardProbe, { gameId: "game-quota-1" }),
              ),
            );
          });

          // Initial active 50ms debounce timer fires first batch -> receives 429 with Retry-After: 45.
          const activeInitial = scheduledTimers.filter((t) => !t.cleared);
          assert.equal(activeInitial.length, 1);
          assert.equal(activeInitial[0].delay, 50);
          await act(async () => {
            fakeNow += 50;
            activeInitial[0].cleared = true;
            activeInitial[0].cb();
            await Promise.resolve();
            await Promise.resolve();
          });
          assert.equal(calls.length, 1);

          // Retry timer MUST honor the full 45_000ms Retry-After delay (not capped to 5_000ms).
          const activeAfter429 = scheduledTimers.filter((t) => !t.cleared);
          assert.equal(activeAfter429.length, 1);
          const retryTimer = activeAfter429[0];
          assert.equal(retryTimer.delay, 45_000);

          // Mounting another card while rate-limited schedules against the active cooldown,
          // instead of firing an immediate 50ms request that burns quota/retries.
          fakeNow += 2_000;
          await act(async () => {
            view.rerender(
              createElement(
                WatchProgressProvider,
                null,
                createElement(CardProbe, { gameId: "game-quota-1" }),
                createElement(CardProbe, { gameId: "game-quota-2" }),
              ),
            );
          });
          const activeAfterSecond = scheduledTimers.filter((t) => !t.cleared);
          assert.equal(activeAfterSecond.length, 2);
          const secondCardTimer = activeAfterSecond[1];
          assert.equal(secondCardTimer.delay, 43_000);
          assert.equal(calls.length, 1);

          // Advance past the 45s quota reset and fire timers -> both cards hydrate in one batch!
          fakeNow += 43_000;
          await act(async () => {
            retryTimer.cleared = true;
            retryTimer.cb();
            secondCardTimer.cleared = true;
            secondCardTimer.cb();
            await Promise.resolve();
            await Promise.resolve();
          });
          assert.equal(calls.length, 2);
          assert.deepEqual([...calls[1]].sort(), ["game-quota-1", "game-quota-2"]);
          assert.equal(view.container.querySelector("[data-card='game-quota-1']")?.textContent, "72");
          assert.equal(view.container.querySelector("[data-card='game-quota-2']")?.textContent, "34");

          await act(async () => cleanup());
          await dom.close();
          process.exit(0);
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("useWatchProgressTracking adopts rotated same-user JWTs on auth:session-refreshed without borrowing a different account's token on switch", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/games/g-rotate" });
          for (const name of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "CustomEvent"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          let fakeNow = 1_800_000_000_000;
          const makeJwt = (sub, expSeconds, jti) => {
            const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
            const p = Buffer.from(JSON.stringify({ sub, exp: expSeconds, jti })).toString("base64url");
            return h + "." + p + ".sig";
          };

          const { createElement } = await import("react");
          const { render, act, cleanup } = await import("@testing-library/react");
          const { setAuthToken } = await import("./src/lib/api");
          const { PresentationDirector } = await import("./src/components/watch/watch-director");
          const { useWatchProgressTracking } = await import("./src/components/watch/use-watch-tracking");

          const nowSec = Math.floor(Date.now() / 1000);
          // Token 1 is valid at mount (expires in 120s), Token 2 is rotated replacement (expires in 3600s),
          // Token 3 belongs to a different account (bob).
          const aliceJwt1 = makeJwt("alice", nowSec + 120, "tok-1");
          const aliceJwt2 = makeJwt("alice", nowSec + 3600, "tok-2");
          const bobJwt = makeJwt("bob", nowSec + 3600, "tok-bob");

          setAuthToken(aliceJwt1);

          const progressRequests = [];
          globalThis.fetch = async (input, init) => {
            const url = String(input);
            if (url.includes("/api/watch/progress/")) {
              progressRequests.push({
                url,
                auth: init?.headers?.Authorization ?? null,
                body: JSON.parse(String(init?.body ?? "{}")),
              });
            }
            return new Response(JSON.stringify({ ok: true, saved: true }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          };

          const policy = {
            position: () => null,
            speech: () => null,
            isCatchUp: () => false,
            acceptAtWatermark: () => true,
            reconcile: (cues) => cues,
          };
          const director = new PresentationDirector({ policy });
          const cues = [
            { key: "cue-0", baseDurationMs: 10_000 },
            { key: "cue-1", baseDurationMs: 10_000 },
            { key: "cue-2", baseDurationMs: 10_000 },
          ];
          director.load(cues, 0);
          const timeline = {
            fps: 30,
            frameCount: 900,
            getFrame: () => director.getSnapshot().cursor * 300,
            subscribe: () => () => {},
            target: () => null,
          };

          let effectMountCount = 0;
          function Harness() {
            useWatchProgressTracking({
              enabled: true,
              director,
              timeline,
              gameId: "g-rotate",
              gameKind: "influence",
              live: false,
              getCueMetadata: () => ({ canonicalSequence: 5, cursor: null, followingLive: false }),
            });
            effectMountCount += 1;
            return null;
          }

          await act(async () => {
            render(createElement(Harness));
          });

          // Simulate same-user token rotation while player stays mounted (emits auth:session-refreshed).
          await act(async () => {
            setAuthToken(aliceJwt2);
            dom.dispatchEvent(new dom.CustomEvent("auth:session-refreshed", { detail: { token: aliceJwt2 } }));
            await Promise.resolve();
          });

          // Advance Date.now past aliceJwt1's expiry (+180s) while aliceJwt2 is still valid!
          const origNow = Date.now;
          Date.now = () => (nowSec + 180) * 1000;
          try {
            // User seeks while paused -> forces server progress flush. MUST use rotated aliceJwt2!
            await act(async () => {
              director.seekTimeline(1, 5000);
              await Promise.resolve();
              await Promise.resolve();
            });
            assert.equal(progressRequests.length, 1);
            assert.equal(progressRequests[0].auth, "Bearer " + aliceJwt2);

            // Now user switches to Bob before Alice's dirty state flushes on unmount/cleanup.
            // Seek cue-2 while still Alice, then switch global token to Bob and trigger auth change.
            await act(async () => {
              director.play();
              director.seekTimeline(2, 4000);
              await Promise.resolve();
              await Promise.resolve();
            });
            // Switch to Bob -> triggers cleanup flush for Alice! Must use aliceJwt2, NEVER bobJwt!
            await act(async () => {
              setAuthToken(bobJwt);
              dom.dispatchEvent(new dom.Event("auth:session-ready"));
              await Promise.resolve();
              await Promise.resolve();
            });
            assert.ok(progressRequests.length >= 2, "expected unmount flush on account switch");
            assert.equal(progressRequests[progressRequests.length - 1].auth, "Bearer " + aliceJwt2);
          } finally {
            Date.now = origNow;
          }

          await act(async () => cleanup());
          await dom.close();
          process.exit(0);
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("WatchProgressProvider retries mounted cards when a delayed old-token 401 arrives after same-scope auth:session-refreshed", () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
          import { strict as assert } from "node:assert";
          import { Window } from "happy-dom";

          const dom = new Window({ url: "http://localhost/games" });
          for (const name of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "Element", "Node", "Event", "CustomEvent"]) {
            Object.defineProperty(globalThis, name, { configurable: true, value: name === "window" ? dom : dom[name] });
          }

          const nowSec = Math.floor(Date.now() / 1000);
          const makeJwt = (sub, jti) => {
            const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
            const p = Buffer.from(JSON.stringify({ sub, exp: nowSec + 3600, jti })).toString("base64url");
            return h + "." + p + ".sig";
          };

          const oldToken = makeJwt("alice", "old-batch-jwt");
          const newToken = makeJwt("alice", "new-batch-jwt");

          const { createElement } = await import("react");
          const { render, act, cleanup, waitFor } = await import("@testing-library/react");
          const { setAuthToken } = await import("./src/lib/api");
          const { WatchProgressProvider, useCardWatchProgress } = await import("./src/components/watch/watch-progress-context");

          setAuthToken(oldToken);

          let resolveFirstFetch;
          const seenAuthHeaders = [];
          globalThis.fetch = (_input, init) => {
            const auth = init?.headers?.Authorization ?? null;
            seenAuthHeaders.push(auth);
            if (seenAuthHeaders.length === 1) {
              return new Promise((resolve) => {
                resolveFirstFetch = resolve;
              });
            }
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  items: {
                    "game-rotated-batch": {
                      gameId: "game-rotated-batch",
                      progressRatio: 0.58,
                      completed: false,
                      audience: null,
                      updatedAtMs: Date.now(),
                    },
                  },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            );
          };

          function CardProbe({ gameId }) {
            const summary = useCardWatchProgress(gameId, true);
            return createElement("div", { "data-card": gameId }, summary ? String(Math.round(summary.progressRatio * 100)) : "none");
          }

          let view;
          await act(async () => {
            view = render(
              createElement(
                WatchProgressProvider,
                null,
                createElement(CardProbe, { gameId: "game-rotated-batch" }),
              ),
            );
          });

          // Wait until the first batch request is in flight with oldToken.
          await waitFor(() => {
            assert.equal(seenAuthHeaders.length, 1);
            assert.equal(seenAuthHeaders[0], "Bearer " + oldToken);
          }, { timeout: 2000 });

          // Same-user token rotates while the old-token batch is still in flight!
          await act(async () => {
            setAuthToken(newToken);
            dom.dispatchEvent(new dom.CustomEvent("auth:session-refreshed", { detail: { token: newToken } }));
          });

          // Now the delayed old-token batch resolves with 401 -> MUST requeue and retry with newToken!
          await act(async () => {
            resolveFirstFetch(
              new Response(JSON.stringify({ error: "Invalid or expired session" }), {
                status: 401,
                headers: { "Content-Type": "application/json" },
              }),
            );
            await Promise.resolve();
          });

          await waitFor(() => {
            assert.equal(view.container.querySelector("[data-card='game-rotated-batch']")?.textContent, "58");
          }, { timeout: 2000 });
          assert.deepEqual(seenAuthHeaders, ["Bearer " + oldToken, "Bearer " + newToken]);

          await act(async () => cleanup());
          await dom.close();
          process.exit(0);
        `,
      ],
      { cwd: resolve(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
    );
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });
});
