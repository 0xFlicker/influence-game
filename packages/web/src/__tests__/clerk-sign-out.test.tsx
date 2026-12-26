import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Window } from "happy-dom";
import {
  buildSafeClerkRedirectUrl,
  CLERK_SIGN_OUT_PENDING_KEY,
  clerkSignOutSessionPendingKey,
  clearIncompleteClerkSignOutIfNoSession,
  createClerkSignOutController,
  getClerkSignOutState,
  resetClerkSignOutStateForTests,
  signOutClerkInPlace,
  subscribeClerkSignOutState,
  type ClerkSignOutTarget,
} from "../lib/clerk-sign-out";

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
let dom: InstanceType<typeof Window> | null = null;

function setBrowserUrl(url: string) {
  dom?.close();
  dom = new Window({ url });
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.document });
}

afterEach(() => {
  resetClerkSignOutStateForTests();
  dom?.close();
  dom = null;
  Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
});

type SignOutCall = {
  callbackProvided: boolean;
  options?: { sessionId?: string; redirectUrl?: string };
  navigatedTo: string | null;
};

/**
 * Mirrors `@clerk/clerk-js` `Clerk.prototype.signOut`: omitting a callback
 * triggers `this.navigate(options?.redirectUrl || "/")`, which is what dropped
 * users onto the homepage and lost OAuth/CLI request query parameters.
 */
function createRealisticClerkDouble(initial?: {
  loaded?: boolean;
  status?: "degraded" | "error" | "loading" | "ready";
  sessionId?: string | null;
  signOutDelayMs?: number;
  signOutPromise?: () => Promise<void>;
  failSignOut?: Error;
}) {
  const calls: SignOutCall[] = [];
  const listeners = new Set<(status: "degraded" | "error" | "loading" | "ready") => void>();
  let latestStatus: "degraded" | "error" | "loading" | "ready" | undefined = initial?.status;

  const clerk: ClerkSignOutTarget & {
    emitStatus: (status: "degraded" | "error" | "loading" | "ready", loaded?: boolean) => void;
    listenerCount: () => number;
    calls: SignOutCall[];
  } = {
    loaded: initial?.loaded ?? true,
    status: initial?.status ?? "ready",
    session: initial?.sessionId === null ? null : { id: initial?.sessionId ?? "sess_1" },
    calls,
    listenerCount: () => listeners.size,
    emitStatus(status, loaded) {
      latestStatus = status;
      clerk.status = status;
      if (loaded !== undefined) clerk.loaded = loaded;
      for (const listener of [...listeners]) {
        listener(status);
      }
    },
    on(event, handler, opt) {
      if (event !== "status") return;
      listeners.add(handler);
      if (opt?.notify && latestStatus !== undefined) {
        handler(latestStatus);
      }
    },
    off(event, handler) {
      if (event !== "status") return;
      listeners.delete(handler);
    },
    async signOut(callbackOrOptions?: unknown, maybeOptions?: { sessionId?: string; redirectUrl?: string }) {
      const callback = typeof callbackOrOptions === "function"
        ? (callbackOrOptions as () => void | Promise<unknown>)
        : undefined;
      const options = typeof callbackOrOptions === "object" && callbackOrOptions !== null
        ? (callbackOrOptions as { sessionId?: string; redirectUrl?: string })
        : maybeOptions;

      if (initial?.signOutPromise) {
        await initial.signOutPromise();
      } else if (initial?.signOutDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, initial.signOutDelayMs));
      }

      if (initial?.failSignOut) {
        calls.push({
          callbackProvided: Boolean(callback),
          options,
          navigatedTo: null,
        });
        throw initial.failSignOut;
      }

      let navigatedTo: string | null = null;
      if (callback) {
        await callback();
      } else {
        navigatedTo = options?.redirectUrl || "/";
      }

      clerk.session = null;
      calls.push({
        callbackProvided: Boolean(callback),
        options,
        navigatedTo,
      });
    },
  };

  return clerk;
}

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      results.push(...collectSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".test.tsx")) {
      results.push(full);
    }
  }
  return results;
}

describe("signOutClerkInPlace", () => {
  test("keeps MCP OAuth asset-management requests in place without navigating to homepage", async () => {
    const requestUrl =
      "https://thehouse.game/oauth/mcp/authorize?response_type=code&client_id=influence-game-mcp-local&redirect_uri=http%3A%2F%2F127.0.0.1%3A41234%2Fcallback&scope=assets%3Amanage&state=state-1&code_challenge=abc&code_challenge_method=S256";
    setBrowserUrl(requestUrl);
    const clerk = createRealisticClerkDouble();

    await signOutClerkInPlace(clerk);

    expect(clerk.calls).toEqual([
      {
        callbackProvided: true,
        options: { redirectUrl: requestUrl },
        navigatedTo: null,
      },
    ]);
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
    expect(window.location.href).toBe(requestUrl);
  });

  test("keeps local CLI access requests in place and supports targeted sessionId sign-out", async () => {
    const cliUrl =
      "https://thehouse.game/auth/cli?api=https%3A%2F%2Fapi.thehouse.game&callback=http%3A%2F%2F127.0.0.1%3A42761%2Fcli-session&state=cli-state";
    setBrowserUrl(cliUrl);
    const clerk = createRealisticClerkDouble();

    await signOutClerkInPlace(clerk, { sessionId: "sess_current" });

    expect(clerk.calls).toEqual([
      {
        callbackProvided: true,
        options: { sessionId: "sess_current", redirectUrl: cliUrl },
        navigatedTo: null,
      },
    ]);
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
  });

  test("strips sensitive URL fragments and unrelated query params from the fallback redirectUrl", async () => {
    const pairingSecret = "a".repeat(64);
    const operatorFollowUrl =
      `https://thehouse.game/admin/follow?debug=1&token=secret#housePort=4444&pair=${pairingSecret}`;
    setBrowserUrl(operatorFollowUrl);
    const clerk = createRealisticClerkDouble();

    await signOutClerkInPlace(clerk);

    expect(clerk.calls).toEqual([
      {
        callbackProvided: true,
        options: { redirectUrl: "https://thehouse.game/admin/follow" },
        navigatedTo: null,
      },
    ]);
    expect(clerk.calls[0]!.options?.redirectUrl).not.toContain(pairingSecret);
    expect(clerk.calls[0]!.options?.redirectUrl).not.toContain("secret");

    // Access-request routes keep ONLY their allowlisted params and still strip fragments and extra params.
    expect(
      buildSafeClerkRedirectUrl(
        "https://thehouse.game/oauth/mcp/authorize?response_type=code&client_id=c1&redirect_uri=http%3A%2F%2F127.0.0.1%2Fcb&scope=assets%3Amanage&state=s1&code_challenge=ch1&code_challenge_method=S256&extra=dropme#frag=dropme",
      ),
    ).toBe(
      "https://thehouse.game/oauth/mcp/authorize?response_type=code&client_id=c1&redirect_uri=http%3A%2F%2F127.0.0.1%2Fcb&scope=assets%3Amanage&state=s1&code_challenge=ch1&code_challenge_method=S256",
    );
    expect(
      buildSafeClerkRedirectUrl(
        "https://thehouse.game/auth/cli?api=https%3A%2F%2Fapi.thehouse.game&callback=http%3A%2F%2F127.0.0.1%3A9000%2Fcb&state=st1&unrelated=drop#pair=drop",
      ),
    ).toBe(
      "https://thehouse.game/auth/cli?api=https%3A%2F%2Fapi.thehouse.game&callback=http%3A%2F%2F127.0.0.1%3A9000%2Fcb&state=st1",
    );

    // Double-slash pathnames must stay strictly on the original origin (never scheme-relative redirect).
    const doubleSlashSafe = buildSafeClerkRedirectUrl(
      "https://house.example//other.example/path?foo=bar#secret",
    );
    expect(doubleSlashSafe).toBe("https://house.example//other.example/path");
    expect(new URL(doubleSlashSafe!).origin).toBe("https://house.example");
  });

  test("waits for a loading Clerk instance to become ready and awaits its signOut settlement", async () => {
    const requestUrl = "https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage";
    setBrowserUrl(requestUrl);
    const clerk = createRealisticClerkDouble({
      loaded: false,
      status: "loading",
      signOutDelayMs: 15,
    });

    let settled = false;
    const promise = signOutClerkInPlace(clerk, { loadTimeoutMs: 500, totalTimeoutMs: 1_000 }).then(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    expect(getClerkSignOutState()).toEqual({ status: "signing_out" });
    expect(clerk.calls).toHaveLength(0);
    expect(clerk.listenerCount()).toBe(1);

    clerk.emitStatus("ready", true);
    await promise;

    expect(settled).toBe(true);
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
    expect(clerk.listenerCount()).toBe(0);
    expect(clerk.calls).toEqual([
      {
        callbackProvided: true,
        options: { redirectUrl: requestUrl },
        navigatedTo: null,
      },
    ]);
  });

  test("marks incomplete and rejects on Clerk load failure or load timeout without queueing a late signOut", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");

    const errored = createRealisticClerkDouble({ loaded: false, status: "loading" });
    const erroredPromise = signOutClerkInPlace(errored, { loadTimeoutMs: 500, totalTimeoutMs: 1_000 });
    errored.emitStatus("error", false);
    await expect(erroredPromise).rejects.toThrow("Clerk failed to load before sign-out.");
    expect(errored.calls).toHaveLength(0);
    expect(errored.listenerCount()).toBe(0);
    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "load_error",
      inFlight: false,
    });

    const timedOut = createRealisticClerkDouble({ loaded: false, status: "loading" });
    await expect(
      signOutClerkInPlace(timedOut, { loadTimeoutMs: 20, totalTimeoutMs: 40 }),
    ).rejects.toThrow("Clerk did not finish loading before sign-out.");
    expect(timedOut.calls).toHaveLength(0);
    expect(timedOut.listenerCount()).toBe(0);
    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "load_timeout",
      inFlight: false,
    });

    // Late Clerk load with an active session must NOT trigger an automatic sign-out or clear incomplete.
    timedOut.emitStatus("ready", true);
    expect(timedOut.calls).toHaveLength(0);
    clearIncompleteClerkSignOutIfNoSession(timedOut);
    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "load_timeout",
      inFlight: false,
    });

    // Once Clerk confirms no session exists, incomplete state clears cleanly.
    timedOut.session = null;
    clearIncompleteClerkSignOutIfNoSession(timedOut);
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
  });

  test("marks incomplete when provider signOut rejects or exceeds the coordinated deadline, then auto-clears when in-flight signOut settles", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");

    // 1. Provider rejection marks incomplete and rethrows.
    const failing = createRealisticClerkDouble({
      failSignOut: new Error("Clerk unavailable"),
    });
    await expect(signOutClerkInPlace(failing)).rejects.toThrow("Clerk unavailable");
    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "sign_out_failed",
      inFlight: false,
    });

    // 2. Slow sign-out exceeding totalTimeoutMs marks in-flight timeout and auto-clears when it resolves.
    let resolveSlowSignOut!: () => void;
    const slowSignOutDone = new Promise<void>((resolve) => {
      resolveSlowSignOut = resolve;
    });
    const slow = createRealisticClerkDouble({
      signOutPromise: () => slowSignOutDone,
    });
    const observedStates: string[] = [];
    const unsubscribe = subscribeClerkSignOutState(() => {
      const state = getClerkSignOutState();
      observedStates.push(
        state.status === "incomplete" ? `${state.status}:${state.reason}:${state.inFlight}` : state.status,
      );
    });
    try {
      await expect(
        signOutClerkInPlace(slow, { loadTimeoutMs: 20, totalTimeoutMs: 25 }),
      ).rejects.toThrow("Clerk sign-out timed out.");
      expect(getClerkSignOutState()).toEqual({
        status: "incomplete",
        reason: "timeout",
        inFlight: true,
      });

      // Even if a single-flight retry also times out while waiting, late completion still clears state cleanly.
      await expect(
        signOutClerkInPlace(slow, { loadTimeoutMs: 10, totalTimeoutMs: 15 }),
      ).rejects.toThrow("Clerk sign-out timed out.");
      expect(getClerkSignOutState()).toEqual({
        status: "incomplete",
        reason: "timeout",
        inFlight: true,
      });

      // Single-flight retry while still in-flight awaits the existing call instead of issuing a second signOut.
      const retryPromise = signOutClerkInPlace(slow, { loadTimeoutMs: 500, totalTimeoutMs: 500 });
      resolveSlowSignOut();
      await retryPromise;

      expect(slow.calls).toHaveLength(1);
      expect(getClerkSignOutState()).toEqual({ status: "idle" });
      expect(observedStates).toContain("incomplete:timeout:true");
      expect(observedStates.at(-1)).toBe("idle");
    } finally {
      unsubscribe();
    }
  });

  test("persists the incomplete cleanup marker across a fresh module load after reload", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    const errored = createRealisticClerkDouble({ loaded: false, status: "loading" });
    const erroredPromise = signOutClerkInPlace(errored, { loadTimeoutMs: 500, totalTimeoutMs: 1_000 });
    errored.emitStatus("error", false);
    await expect(erroredPromise).rejects.toThrow("Clerk failed to load before sign-out.");
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("load_error");

    // Fresh controller simulates a page reload with completely reset in-memory state sharing localStorage.
    const reloadedController = createClerkSignOutController();
    expect(reloadedController.getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "load_error",
      inFlight: false,
    });

    // If Clerk still has a session after reload, the marker remains protected until cleanup succeeds.
    const reloadedClerk = createRealisticClerkDouble({ loaded: true, sessionId: "sess_prev" });
    reloadedController.clearIncompleteClerkSignOutIfNoSession(reloadedClerk);
    expect(reloadedController.getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "load_error",
      inFlight: false,
    });

    // Completing sign-out clears both in-memory and persisted state.
    await reloadedController.signOutClerkInPlace(reloadedClerk);
    expect(reloadedController.getClerkSignOutState()).toEqual({ status: "idle" });
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
  });

  test("single-flights simultaneous same-turn signOut calls without prematurely returning to idle", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    let resolveProvider!: () => void;
    const providerDone = new Promise<void>((resolve) => {
      resolveProvider = resolve;
    });
    let providerInvocations = 0;
    const clerk = createRealisticClerkDouble({
      loaded: true,
      sessionId: "sess_same_turn",
      signOutPromise: () => {
        providerInvocations += 1;
        return providerDone;
      },
    });

    const first = signOutClerkInPlace(clerk, { loadTimeoutMs: 500, totalTimeoutMs: 500 });
    const second = signOutClerkInPlace(clerk, { loadTimeoutMs: 500, totalTimeoutMs: 500 });

    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(providerInvocations).toBe(1);
    expect(getClerkSignOutState()).toEqual({ status: "signing_out" });

    resolveProvider();
    await Promise.all([first, second]);

    expect(providerInvocations).toBe(1);
    expect(clerk.calls).toHaveLength(1);
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
  });

  test("routes concurrent retries after an unsatisfied targeted signOut through one shared replacement operation", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    let resolveTargeted!: () => void;
    let resolveFull!: () => void;
    const targetedDone = new Promise<void>((resolve) => { resolveTargeted = resolve; });
    const fullDone = new Promise<void>((resolve) => { resolveFull = resolve; });
    const sessions: Array<{ id: string }> = [{ id: "sess-1" }, { id: "sess-2" }];
    let providerCalls = 0;

    const clerk: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessions[0],
      client: { sessions },
      async signOut(callback, options) {
        providerCalls += 1;
        if (options?.sessionId === "sess-1") {
          await targetedDone;
          sessions.splice(0, 1);
          clerk.session = sessions[0] ?? null;
        } else {
          await fullDone;
          sessions.length = 0;
          clerk.session = null;
        }
        await callback?.();
      },
    };

    const targeted = signOutClerkInPlace(clerk, {
      sessionId: "sess-1",
      trackIncomplete: false,
      loadTimeoutMs: 500,
      totalTimeoutMs: 500,
    });
    const fullA = signOutClerkInPlace(clerk, { loadTimeoutMs: 500, totalTimeoutMs: 500 });
    const fullB = signOutClerkInPlace(clerk, { loadTimeoutMs: 500, totalTimeoutMs: 500 });

    resolveTargeted();
    await targeted;
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Exactly ONE replacement full sign-out (total 2 calls, never 3) and state MUST NOT drop to idle yet.
    expect(providerCalls).toBe(2);
    expect(getClerkSignOutState()).toEqual({ status: "signing_out" });
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("timeout");

    resolveFull();
    await Promise.all([fullA, fullB]);

    expect(providerCalls).toBe(2);
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
  });

  test("routes concurrent retries after a timed-out rejection through one shared replacement operation", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    let rejectFirst!: (reason: Error) => void;
    let resolveReplacement!: () => void;
    const firstPromise = new Promise<void>((_, reject) => { rejectFirst = reject; });
    const replacementPromise = new Promise<void>((resolve) => { resolveReplacement = resolve; });
    let providerCalls = 0;

    const clerk: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: { id: "sess-1" },
      async signOut(callback) {
        providerCalls += 1;
        if (providerCalls === 1) {
          await firstPromise;
        } else {
          await replacementPromise;
          clerk.session = null;
        }
        await callback?.();
      },
    };

    await expect(
      signOutClerkInPlace(clerk, { loadTimeoutMs: 10, totalTimeoutMs: 15 }),
    ).rejects.toThrow("Clerk sign-out timed out.");
    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "timeout",
      inFlight: true,
    });

    const retryA = signOutClerkInPlace(clerk, { loadTimeoutMs: 500, totalTimeoutMs: 500 });
    const retryB = signOutClerkInPlace(clerk, { loadTimeoutMs: 500, totalTimeoutMs: 500 });

    rejectFirst(new Error("transient network error"));
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Both waiting retries must coalesce into a single replacement signOut (2 total calls, never 3).
    expect(providerCalls).toBe(2);
    expect(getClerkSignOutState()).toEqual({ status: "signing_out" });

    resolveReplacement();
    await Promise.all([retryA, retryB]);

    expect(providerCalls).toBe(2);
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
  });

  test("clears in-flight timeout state when a late targeted signOut removes its session while another session remains", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    let resolveTargeted!: () => void;
    const targetedDone = new Promise<void>((resolve) => { resolveTargeted = resolve; });
    const sessions: Array<{ id: string }> = [{ id: "sess-a" }, { id: "sess-b" }];

    const clerk: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessions[0],
      client: { sessions },
      async signOut(callback, options) {
        expect(options?.sessionId).toBe("sess-a");
        await targetedDone;
        sessions.splice(0, 1);
        clerk.session = sessions[0] ?? null;
        await callback?.();
      },
    };

    await expect(
      signOutClerkInPlace(clerk, {
        sessionId: "sess-a",
        trackIncomplete: false,
        loadTimeoutMs: 10,
        totalTimeoutMs: 15,
      }),
    ).rejects.toThrow("Clerk sign-out timed out.");
    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "timeout",
      inFlight: true,
    });
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-a"))).toBe("timeout");
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();

    resolveTargeted();
    await targetedDone;
    await new Promise((resolve) => setTimeout(resolve, 10));

    // sess-a is removed and no full logout is pending, so state returns cleanly to idle even with sess-b remaining.
    expect(clerk.session?.id).toBe("sess-b");
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-a"))).toBeNull();
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
  });

  test("transitions out of inFlight to actionable incomplete recovery if a timed-out full logout joined a targeted signOut that leaves sessions", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    let resolveTargeted!: () => void;
    const targetedDone = new Promise<void>((resolve) => { resolveTargeted = resolve; });
    const sessions: Array<{ id: string }> = [{ id: "sess-a" }, { id: "sess-b" }];

    const clerk: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessions[0],
      client: { sessions },
      async signOut(callback, options) {
        if (options?.sessionId === "sess-a") {
          await targetedDone;
          sessions.splice(0, 1);
          clerk.session = sessions[0] ?? null;
        } else {
          sessions.length = 0;
          clerk.session = null;
        }
        await callback?.();
      },
    };

    const targeted = signOutClerkInPlace(clerk, {
      sessionId: "sess-a",
      trackIncomplete: false,
      loadTimeoutMs: 10,
      totalTimeoutMs: 15,
    });
    const full = signOutClerkInPlace(clerk, {
      loadTimeoutMs: 10,
      totalTimeoutMs: 15,
    });

    const [targetedError, fullError] = await Promise.all([
      targeted.then(() => null, (error: unknown) => error),
      full.then(() => null, (error: unknown) => error),
    ]);
    expect(targetedError).toBeInstanceOf(Error);
    expect((targetedError as Error).message).toBe("Clerk sign-out timed out.");
    expect(fullError).toBeInstanceOf(Error);
    expect((fullError as Error).message).toBe("Clerk sign-out timed out.");
    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "timeout",
      inFlight: true,
    });

    // Late targeted completion removes sess-a while sess-b remains; inFlight must drop to false so Finish signing out is actionable.
    resolveTargeted();
    await targetedDone;
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "timeout",
      inFlight: false,
    });
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("timeout");

    // Completing the follow-up full sign-out clears sess-b and returns to idle.
    await signOutClerkInPlace(clerk, { loadTimeoutMs: 500, totalTimeoutMs: 500 });
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
  });

  test("preserves an outstanding full-logout marker across chained targeted replacements while another session remains", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    let resolveA!: () => void;
    let resolveB!: () => void;
    const doneA = new Promise<void>((resolve) => { resolveA = resolve; });
    const doneB = new Promise<void>((resolve) => { resolveB = resolve; });
    const sessions: Array<{ id: string }> = [{ id: "sess-a" }, { id: "sess-b" }, { id: "sess-c" }];

    const clerk: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessions[0],
      client: { sessions },
      async signOut(callback, options) {
        if (options?.sessionId === "sess-a") {
          await doneA;
          const idx = sessions.findIndex((s) => s.id === "sess-a");
          if (idx >= 0) sessions.splice(idx, 1);
          clerk.session = sessions[0] ?? null;
        } else if (options?.sessionId === "sess-b") {
          await doneB;
          const idx = sessions.findIndex((s) => s.id === "sess-b");
          if (idx >= 0) sessions.splice(idx, 1);
          clerk.session = sessions[0] ?? null;
        } else {
          sessions.length = 0;
          clerk.session = null;
        }
        await callback?.();
      },
    };

    const targetedA = signOutClerkInPlace(clerk, {
      sessionId: "sess-a",
      trackIncomplete: false,
      loadTimeoutMs: 500,
      totalTimeoutMs: 500,
    });
    const targetedB = signOutClerkInPlace(clerk, {
      sessionId: "sess-b",
      trackIncomplete: false,
      loadTimeoutMs: 500,
      totalTimeoutMs: 500,
    });
    const timedOutFull = signOutClerkInPlace(clerk, {
      loadTimeoutMs: 10,
      totalTimeoutMs: 15,
    });

    await expect(timedOutFull).rejects.toThrow("Clerk sign-out timed out.");
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("timeout");

    // A settles -> B reserves its own replacement targeted operation and completes -> C still remains!
    resolveA();
    await targetedA;
    resolveB();
    await targetedB;
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(sessions.map((s) => s.id)).toEqual(["sess-c"]);
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("timeout");
    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "timeout",
      inFlight: false,
    });
  });

  test("targeted switch in a separate module instance does not erase another tab's failed full-logout marker while sessions remain", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    const sessions: Array<{ id: string }> = [{ id: "sess-a" }, { id: "sess-b" }];

    // Tab 1 fails a full logout, persisting the full-logout marker.
    const tab1Clerk = createRealisticClerkDouble({
      loaded: true,
      sessionId: "sess-a",
      failSignOut: new Error("tab-1 failure"),
    });
    await expect(signOutClerkInPlace(tab1Clerk)).rejects.toThrow("tab-1 failure");
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("sign_out_failed");

    // Tab 2 (independent controller sharing localStorage) completes a targeted switch for sess-a while sess-b remains.
    const tab2Controller = createClerkSignOutController();
    const tab2Clerk: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessions[0],
      client: { sessions },
      async signOut(callback, options) {
        expect(options?.sessionId).toBe("sess-a");
        sessions.splice(0, 1);
        tab2Clerk.session = sessions[0] ?? null;
        await callback?.();
      },
    };

    await tab2Controller.signOutClerkInPlace(tab2Clerk, {
      sessionId: "sess-a",
      trackIncomplete: false,
      loadTimeoutMs: 500,
      totalTimeoutMs: 500,
    });

    expect(sessions.map((s) => s.id)).toEqual(["sess-b"]);
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("sign_out_failed");
    expect(tab2Controller.getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "sign_out_failed",
      inFlight: false,
    });
  });

  test("interleaving a cross-tab full-logout marker write during targeted cleanup never deletes the full marker", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    const sessions: Array<{ id: string }> = [{ id: "sess-a" }, { id: "sess-b" }];
    const backing = new Map<string, string>([
      [clerkSignOutSessionPendingKey("sess-a"), "timeout"],
    ]);
    const removedKeys: string[] = [];

    // Simulate another tab writing the full-logout marker concurrently as targeted cleanup removes sess-a's key.
    const interleavedStorage = {
      get length() {
        return backing.size;
      },
      key(index: number) {
        return [...backing.keys()][index] ?? null;
      },
      getItem(key: string) {
        return backing.get(key) ?? null;
      },
      setItem(key: string, value: string) {
        backing.set(key, value);
      },
      removeItem(key: string) {
        removedKeys.push(key);
        backing.delete(key);
        if (key === clerkSignOutSessionPendingKey("sess-a")) {
          backing.set(CLERK_SIGN_OUT_PENDING_KEY, "sign_out_failed");
        }
      },
      clear() {
        backing.clear();
      },
    };
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      value: interleavedStorage,
    });

    const clerk: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessions[0],
      client: { sessions },
      async signOut(callback, options) {
        expect(options?.sessionId).toBe("sess-a");
        sessions.splice(0, 1);
        clerk.session = sessions[0] ?? null;
        await callback?.();
      },
    };

    await signOutClerkInPlace(clerk, {
      sessionId: "sess-a",
      trackIncomplete: false,
      loadTimeoutMs: 500,
      totalTimeoutMs: 500,
    });

    expect(removedKeys).toEqual([clerkSignOutSessionPendingKey("sess-a")]);
    expect(backing.get(CLERK_SIGN_OUT_PENDING_KEY)).toBe("sign_out_failed");
    expect(backing.has(clerkSignOutSessionPendingKey("sess-a"))).toBe(false);
    expect(getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "sign_out_failed",
      inFlight: false,
    });
  });

  test("independent tabs timing out on distinct targeted sessions keep disjoint markers when only one completes", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    const sessions: Array<{ id: string }> = [{ id: "sess-a" }, { id: "sess-b" }, { id: "sess-c" }];

    const tab1 = createClerkSignOutController();
    const tab2 = createClerkSignOutController();

    const hangA = new Promise<void>(() => {});
    let resolveB!: () => void;
    const doneB = new Promise<void>((resolve) => { resolveB = resolve; });

    const clerkA: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessions[0],
      client: { sessions },
      async signOut() {
        await hangA;
      },
    };
    const clerkB: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessions[1],
      client: { sessions },
      async signOut(callback) {
        await doneB;
        const idx = sessions.findIndex((s) => s.id === "sess-b");
        if (idx >= 0) sessions.splice(idx, 1);
        clerkB.session = sessions[0] ?? null;
        await callback?.();
      },
    };

    await expect(
      tab1.signOutClerkInPlace(clerkA, {
        sessionId: "sess-a",
        trackIncomplete: false,
        loadTimeoutMs: 10,
        totalTimeoutMs: 15,
      }),
    ).rejects.toThrow("Clerk sign-out timed out.");
    await expect(
      tab2.signOutClerkInPlace(clerkB, {
        sessionId: "sess-b",
        trackIncomplete: false,
        loadTimeoutMs: 10,
        totalTimeoutMs: 15,
      }),
    ).rejects.toThrow("Clerk sign-out timed out.");

    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-a"))).toBe("timeout");
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-b"))).toBe("timeout");

    // Tab 2 finishes signing out sess-b while sess-a and sess-c remain.
    resolveB();
    await doneB;
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-b"))).toBeNull();
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-a"))).toBe("timeout");

    // A fresh reloaded controller still sees protected incomplete state because sess-a remains pending.
    const reloaded = createClerkSignOutController();
    expect(reloaded.getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "timeout",
      inFlight: false,
    });
  });

  test("targeted completion with an empty local session snapshot never deletes another tab's failed full-logout marker", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    const tabA = createClerkSignOutController();
    const tabB = createClerkSignOutController();

    // Separate per-tab Clerk session snapshots: Tab A only knows about sess-a; Tab B holds sess-b.
    const sessionsA: Array<{ id: string }> = [{ id: "sess-a" }];
    const sessionsB: Array<{ id: string }> = [{ id: "sess-b" }];
    let failTabB = true;

    const clerkA: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessionsA[0],
      client: { sessions: sessionsA },
      async signOut(callback, options) {
        expect(options?.sessionId).toBe("sess-a");
        sessionsA.length = 0;
        clerkA.session = null;
        await callback?.();
      },
    };
    const clerkB: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessionsB[0],
      client: { sessions: sessionsB },
      async signOut(callback) {
        if (failTabB) throw new Error("tab-b full sign-out failed");
        sessionsB.length = 0;
        clerkB.session = null;
        await callback?.();
      },
    };

    // Tab B records a failed full logout while sess-b remains active.
    await expect(tabB.signOutClerkInPlace(clerkB)).rejects.toThrow("tab-b full sign-out failed");
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("sign_out_failed");

    // Tab A finishes a targeted switch and its local session list becomes empty.
    await tabA.signOutClerkInPlace(clerkA, {
      sessionId: "sess-a",
      trackIncomplete: false,
      loadTimeoutMs: 500,
      totalTimeoutMs: 500,
    });

    expect(sessionsA).toEqual([]);
    expect(clerkA.session).toBeNull();
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("sign_out_failed");
    expect(tabA.getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "sign_out_failed",
      inFlight: false,
    });
    const reloaded = createClerkSignOutController();
    expect(reloaded.getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "sign_out_failed",
      inFlight: false,
    });

    // Once Tab B completes the full logout, both controllers and a fresh reload return to idle.
    failTabB = false;
    await tabB.signOutClerkInPlace(clerkB);
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
    expect(tabB.getClerkSignOutState()).toEqual({ status: "idle" });
    expect(tabA.getClerkSignOutState()).toEqual({ status: "idle" });
    expect(createClerkSignOutController().getClerkSignOutState()).toEqual({ status: "idle" });
  });

  test("targeted completion with an empty local session snapshot never deletes another tab's pending targeted timeout marker", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    const tabA = createClerkSignOutController();
    const tabB = createClerkSignOutController();

    // Separate per-tab Clerk session snapshots: Tab A only has sess-a, Tab B only has sess-b.
    const sessionsA: Array<{ id: string }> = [{ id: "sess-a" }];
    const sessionsB: Array<{ id: string }> = [{ id: "sess-b" }];

    let resolveA!: () => void;
    const doneA = new Promise<void>((resolve) => { resolveA = resolve; });
    const hangB = new Promise<void>(() => {});

    const clerkA: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessionsA[0],
      client: { sessions: sessionsA },
      async signOut(callback, options) {
        expect(options?.sessionId).toBe("sess-a");
        await doneA;
        sessionsA.length = 0;
        clerkA.session = null;
        await callback?.();
      },
    };
    const clerkB: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessionsB[0],
      client: { sessions: sessionsB },
      async signOut() {
        await hangB;
      },
    };

    await expect(
      tabA.signOutClerkInPlace(clerkA, {
        sessionId: "sess-a",
        trackIncomplete: false,
        loadTimeoutMs: 10,
        totalTimeoutMs: 15,
      }),
    ).rejects.toThrow("Clerk sign-out timed out.");
    await expect(
      tabB.signOutClerkInPlace(clerkB, {
        sessionId: "sess-b",
        trackIncomplete: false,
        loadTimeoutMs: 10,
        totalTimeoutMs: 15,
      }),
    ).rejects.toThrow("Clerk sign-out timed out.");

    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-a"))).toBe("timeout");
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-b"))).toBe("timeout");

    // Tab A finishes signing out sess-a, emptying its local session snapshot while Tab B is still pending.
    resolveA();
    await doneA;
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(sessionsA).toEqual([]);
    expect(clerkA.session).toBeNull();
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-a"))).toBeNull();
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-b"))).toBe("timeout");
    expect(tabA.getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "timeout",
      inFlight: false,
    });
    expect(createClerkSignOutController().getClerkSignOutState()).toEqual({
      status: "incomplete",
      reason: "timeout",
      inFlight: false,
    });
  });

  test("a full logout joining a targeted switch for the only local session still executes a real full signOut", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");
    let resolveTargeted!: () => void;
    const doneTargeted = new Promise<void>((resolve) => { resolveTargeted = resolve; });
    const sessions: Array<{ id: string }> = [{ id: "sess-only" }];
    const recordedSessionIds: Array<string | undefined> = [];

    const clerk: ClerkSignOutTarget = {
      loaded: true,
      status: "ready",
      session: sessions[0],
      client: { sessions },
      async signOut(callback, options) {
        recordedSessionIds.push(options?.sessionId);
        if (options?.sessionId === "sess-only") {
          await doneTargeted;
          sessions.length = 0;
          clerk.session = null;
        }
        await callback?.();
      },
    };

    const targeted = signOutClerkInPlace(clerk, {
      sessionId: "sess-only",
      trackIncomplete: false,
      loadTimeoutMs: 500,
      totalTimeoutMs: 500,
    });
    const full = signOutClerkInPlace(clerk, {
      loadTimeoutMs: 500,
      totalTimeoutMs: 500,
    });

    resolveTargeted();
    await Promise.all([targeted, full]);

    expect(recordedSessionIds).toEqual(["sess-only", undefined]);
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("sess-only"))).toBeNull();
    expect(getClerkSignOutState()).toEqual({ status: "idle" });
  });

  test("omits redirectUrl on non-HTTP(S) URLs while still passing a no-redirect callback", async () => {
    setBrowserUrl("about:blank");
    const clerk = createRealisticClerkDouble();

    await signOutClerkInPlace(clerk);

    expect(clerk.calls).toEqual([
      {
        callbackProvided: true,
        options: undefined,
        navigatedTo: null,
      },
    ]);
  });

  test("every production Clerk signOut call goes through signOutClerkInPlace", () => {
    const srcRoot = join(import.meta.dir, "..");
    const directSignOutCallers: string[] = [];

    for (const filePath of collectSourceFiles(srcRoot)) {
      const rel = relative(srcRoot, filePath);
      if (rel === "lib/clerk-sign-out.ts") continue;
      const content = readFileSync(filePath, "utf8");
      if (/\bclerk\.signOut\s*\(/.test(content)) {
        directSignOutCallers.push(rel);
      }
    }

    expect(directSignOutCallers).toEqual([]);
    const providersSource = readFileSync(join(srcRoot, "app/providers.tsx"), "utf8");
    const passwordFlowSource = readFileSync(join(srcRoot, "components/clerk-password-flow.tsx"), "utf8");
    expect(providersSource).toContain("signOutClerkInPlace(clerk)");
    expect(passwordFlowSource).toContain("signOutClerkInPlace(clerk, {");
  });
});
