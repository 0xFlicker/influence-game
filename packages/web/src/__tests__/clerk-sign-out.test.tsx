import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Window } from "happy-dom";
import { signOutClerkInPlace, type ClerkSignOutTarget } from "../lib/clerk-sign-out";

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
  signOutDelayMs?: number;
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

      if (initial?.signOutDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, initial.signOutDelayMs));
      }

      let navigatedTo: string | null = null;
      if (callback) {
        await callback();
      } else {
        navigatedTo = options?.redirectUrl || "/";
      }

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
    expect(window.location.href).toBe(requestUrl);
  });

  test("keeps local CLI access requests in place and supports targeted sessionId sign-out", async () => {
    const cliUrl =
      "https://thehouse.game/auth/cli?apiOrigin=https%3A%2F%2Fapi.thehouse.game&callbackUrl=http%3A%2F%2F127.0.0.1%3A42761%2Fcli-session&state=cli-state";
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
    const promise = signOutClerkInPlace(clerk, { loadTimeoutMs: 500 }).then(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    expect(clerk.calls).toHaveLength(0);
    expect(clerk.listenerCount()).toBe(1);

    clerk.emitStatus("ready", true);
    await promise;

    expect(settled).toBe(true);
    expect(clerk.listenerCount()).toBe(0);
    expect(clerk.calls).toEqual([
      {
        callbackProvided: true,
        options: { redirectUrl: requestUrl },
        navigatedTo: null,
      },
    ]);
  });

  test("exits cleanly when Clerk fails to load or times out without queueing a stale signOut", async () => {
    setBrowserUrl("https://thehouse.game/oauth/mcp/authorize?scope=assets%3Amanage");

    const errored = createRealisticClerkDouble({ loaded: false, status: "loading" });
    const erroredPromise = signOutClerkInPlace(errored, { loadTimeoutMs: 500 });
    errored.emitStatus("error", false);
    await erroredPromise;
    expect(errored.calls).toHaveLength(0);
    expect(errored.listenerCount()).toBe(0);

    const timedOut = createRealisticClerkDouble({ loaded: false, status: "loading" });
    await signOutClerkInPlace(timedOut, { loadTimeoutMs: 20 });
    expect(timedOut.calls).toHaveLength(0);
    expect(timedOut.listenerCount()).toBe(0);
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
    expect(passwordFlowSource).toContain("signOutClerkInPlace(clerk, { sessionId: session.id })");
  });
});
