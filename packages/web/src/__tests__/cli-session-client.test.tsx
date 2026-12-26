import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { fileURLToPath } from "node:url";
import { AUTH_TOKEN_KEY, setApiBase } from "../lib/api";

if (process.env.HOUSE_CLI_SESSION_CLIENT_TEST !== "1") {
  test("CLI browser consent and session cancellation", async () => {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, HOUSE_CLI_SESSION_CLIENT_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, errors: code ? stdout + stderr : "" }).toEqual({ code: 0, errors: "" });
  });
} else {
  const originalFetch = globalThis.fetch;
  const names = ["window", "document", "navigator", "localStorage", "HTMLElement", "Node", "Event", "CustomEvent", "StorageEvent"] as const;
  const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  let dom: Window, authenticated: boolean, ready: boolean, loggingOut: boolean, accountId: string, signIns: number, createAccounts: number, logouts: number;
  let logoutHook: (() => Promise<void>) | null = null;
  mock.module("next/navigation", () => ({
    usePathname: () => "/auth/cli",
  }));
  mock.module("@/hooks/use-auth", () => ({
    AUTH_GENERATION_KEY: "influence_auth_generation",
    useAuth: () => ({
      ready,
      authenticated,
      loggingOut,
      account: authenticated
        ? {
          id: accountId,
          displayName: accountId === "operator-2" ? "Second Operator" : "Studio Operator",
          isAdmin: false,
          roles: ["producer"],
          permissions: [],
        }
        : null,
      openSignIn: () => { signIns++; },
      openCreateAccount: () => { createAccounts++; },
      logout: async () => {
        logouts++;
        if (logoutHook) {
          await logoutHook();
          return;
        }
        authenticated = false;
        localStorage.removeItem(AUTH_TOKEN_KEY);
      },
    }),
  }));
  const { resetAccountSwitchesForTests } = await import("../lib/auth-switch-coordination");
  const { Nav } = await import("../components/nav");
  const { RuntimeConfigProvider } = await import("../lib/runtime-config");
  const { CliSessionClient } = await import("../app/auth/cli/cli-session-client");
  const request = { apiOrigin: "https://api.house.example", callbackUrl: "http://127.0.0.1:42761/cli-session", state: "x".repeat(43) };
  const authGenerationKey = "influence_auth_generation";
  type Read = { url: string; options?: RequestInit };
  function respond(handler: (url: string, options?: RequestInit) => Promise<Response>) {
    globalThis.fetch = Object.assign((input: RequestInfo | URL, options?: RequestInit) => handler(String(input), options), { preconnect: originalFetch.preconnect }) as typeof fetch;
  }
  beforeEach(() => {
    dom = new Window({ url: "https://house.example/auth/cli" });
    for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, value: dom[name] });
    authenticated = true; ready = true; loggingOut = false; accountId = "operator"; signIns = 0; createAccounts = 0; logouts = 0; logoutHook = null;
    localStorage.setItem(AUTH_TOKEN_KEY, "private-app-jwt"); localStorage.setItem(authGenerationKey, "generation-one");
    setApiBase("https://house.example");
  });
  afterEach(async () => {
    await act(async () => cleanup()); resetAccountSwitchesForTests(); dom.close(); globalThis.fetch = originalFetch;
    for (const name of names) { const descriptor = saved.get(name); if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); }
  });

  test("browser sends nothing before consent, validates API identity, then sends only a POST body to the loopback terminal", async () => {
    const reads: Read[] = [];
    respond(async (url, options) => { reads.push({ url, options }); return Response.json(url.endsWith("/auth/me") ? { id: "operator", roles: ["producer", "sysop"] } : { ok: true }); });
    const view = render(<CliSessionClient request={request} />);
    expect(view.getByText(request.apiOrigin)).toBeTruthy(); expect(reads).toHaveLength(0);
    fireEvent.click(view.getByRole("button", { name: "Authorize local CLI" }));
    await waitFor(() => expect(view.getByText(/CLI authorized. Return to your terminal/)).toBeTruthy());
    expect(reads.map(read => read.url)).toEqual(["https://house.example/api/auth/me", request.callbackUrl]);
    expect(new Headers(reads[0]!.options?.headers).get("Authorization")).toBe("Bearer private-app-jwt");
    expect(reads[1]!.options).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
    expect(new Headers(reads[1]!.options?.headers).get("Authorization")).toBeNull();
    expect(JSON.parse(String(reads[1]!.options?.body))).toEqual({ apiOrigin: request.apiOrigin, state: request.state, token: "private-app-jwt" });
    expect(reads.every(read => !read.url.includes("private-app-jwt"))).toBe(true);
    expect(document.body.textContent).not.toContain("private-app-jwt");
    expect(localStorage.length).toBe(2);
  });

  test("absent session uses the existing sign-in surface and still requires consent after login", async () => {
    authenticated = false; localStorage.removeItem(AUTH_TOKEN_KEY);
    const reads: Read[] = []; respond(async (url, options) => { reads.push({ url, options }); return Response.json({ id: "operator" }); });
    const view = render(<CliSessionClient request={request} />);
    await waitFor(() => expect(signIns).toBe(1));
    expect(view.getByRole("button", { name: "Open sign in" })).toBeTruthy(); expect(reads).toHaveLength(0);
    authenticated = true; localStorage.setItem(AUTH_TOKEN_KEY, "new-session"); view.rerender(<CliSessionClient request={request} />);
    expect(view.getByRole("button", { name: "Authorize local CLI" })).toBeTruthy(); expect(reads).toHaveLength(0);
  });

  test("API expiry returns to normal sign-in without releasing credentials to a terminal", async () => {
    let expired = 0; window.addEventListener("auth:expired", () => { expired++; });
    const reads: Read[] = []; respond(async (url, options) => { reads.push({ url, options }); return Response.json({ error: "Expired" }, { status: 401 }); });
    const view = render(<CliSessionClient request={request} />);
    fireEvent.click(view.getByRole("button", { name: "Authorize local CLI" }));
    await waitFor(() => expect(expired).toBe(1));
    authenticated = false; localStorage.removeItem(AUTH_TOKEN_KEY); view.rerender(<CliSessionClient request={request} />);
    expect(view.getByRole("button", { name: "Open sign in" })).toBeTruthy();
    expect(reads).toHaveLength(1); expect(reads[0]!.url).toBe("https://house.example/api/auth/me");
  });

  test("a mismatched API account cannot release credentials to a terminal", async () => {
    const reads: Read[] = []; respond(async (url, options) => { reads.push({ url, options }); return Response.json({ id: "someone-else" }); });
    const view = render(<CliSessionClient request={request} />);
    fireEvent.click(view.getByRole("button", { name: "Authorize local CLI" }));
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("different account"));
    expect(reads).toHaveLength(1); expect(reads[0]!.url).toBe("https://house.example/api/auth/me");
  });

  test("auth generation replacement fences a late API read even when its mocked response ignores cancellation", async () => {
    let resolveRead!: (response: Response) => void;
    const reads: Read[] = []; respond(async (url, options) => { reads.push({ url, options }); return new Promise<Response>(resolve => { resolveRead = resolve; }); });
    const view = render(<CliSessionClient request={request} />);
    fireEvent.click(view.getByRole("button", { name: "Authorize local CLI" }));
    await waitFor(() => expect(reads).toHaveLength(1));
    localStorage.setItem(authGenerationKey, "generation-two"); localStorage.setItem(AUTH_TOKEN_KEY, "replacement-session");
    await act(async () => { resolveRead(Response.json({ id: "operator" })); });
    expect(reads).toHaveLength(1); expect(view.queryByText(/CLI authorized/)).toBeNull();
    expect(view.getByRole("button", { name: "Authorize local CLI" })).toBeTruthy();
  });

  test("sign-out aborts a pending callback and its late acknowledgement cannot report success", async () => {
    let resolveCallback!: (response: Response) => void;
    const reads: Read[] = [];
    respond(async (url, options) => { reads.push({ url, options }); return url.endsWith("/auth/me") ? Response.json({ id: "operator" }) : new Promise<Response>(resolve => { resolveCallback = resolve; }); });
    const view = render(<CliSessionClient request={request} />);
    fireEvent.click(view.getByRole("button", { name: "Authorize local CLI" }));
    await waitFor(() => expect(reads).toHaveLength(2));
    authenticated = false; localStorage.removeItem(AUTH_TOKEN_KEY); localStorage.setItem(authGenerationKey, "signed-out");
    await act(async () => { window.dispatchEvent(new CustomEvent("auth:session-cleared")); view.rerender(<CliSessionClient request={request} />); resolveCallback(Response.json({ ok: true })); });
    expect(reads[1]!.options?.signal?.aborted).toBe(true); expect(view.queryByText(/CLI authorized/)).toBeNull();
    expect(view.getByRole("button", { name: "Open sign in" })).toBeTruthy();
  });

  test("closed terminal failure remains recoverable with explicit retry", async () => {
    let callbacks = 0;
    respond(async url => { if (url.endsWith("/auth/me")) return Response.json({ id: "operator" }); callbacks++; if (callbacks === 1) throw new TypeError("Failed to fetch"); return Response.json({ ok: true }); });
    const view = render(<CliSessionClient request={request} />);
    fireEvent.click(view.getByRole("button", { name: "Authorize local CLI" }));
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("Could not reach the waiting terminal"));
    expect(callbacks).toBe(1); fireEvent.click(view.getByRole("button", { name: "Retry authorization" }));
    await waitFor(() => expect(view.getByText(/CLI authorized/)).toBeTruthy()); expect(callbacks).toBe(2);
  });

  test("unmount aborts a pending API request and prevents callback delivery", async () => {
    let resolveRead!: (response: Response) => void;
    const reads: Read[] = []; respond(async (url, options) => { reads.push({ url, options }); return new Promise<Response>(resolve => { resolveRead = resolve; }); });
    const view = render(<CliSessionClient request={request} />);
    fireEvent.click(view.getByRole("button", { name: "Authorize local CLI" }));
    await waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => { view.unmount(); resolveRead(Response.json({ id: "operator" })); });
    expect(reads[0]!.options?.signal?.aborted).toBe(true); expect(reads).toHaveLength(1);
  });

  test("signed-out CLI consent also offers Create account, and deferred-logout account switch opens sign-in exactly once after settlement", async () => {
    authenticated = false; localStorage.removeItem(AUTH_TOKEN_KEY);
    const reads: Read[] = [];
    respond(async (url, options) => { reads.push({ url, options }); return Response.json({ id: "operator" }); });
    const view = render(<CliSessionClient request={request} />);
    await waitFor(() => expect(signIns).toBe(1));
    fireEvent.click(view.getByRole("button", { name: "Create account" }));
    expect(createAccounts).toBe(1);
    expect(reads).toHaveLength(0);

    // Paused signup mode hides Create account and explains the pause.
    view.rerender(
      <RuntimeConfigProvider
        initialConfig={{
          MANAGED_AUTH_MODE: "existing-only",
          API_URL: "https://house.example",
          WS_URL: "wss://house.example",
          MCP_OAUTH_RESOURCE_URI: "",
          ADMIN_ADDRESS: "",
          PRIVY_APP_ID: "",
          CLERK_PUBLISHABLE_KEY: "pk_test",
          EPHEMERAL: false,
          EPHEMERAL_PR: "",
        }}
      >
        <CliSessionClient request={request} />
      </RuntimeConfigProvider>,
    );
    expect(view.queryByRole("button", { name: "Create account" })).toBeNull();
    expect(view.getByText(/temporarily paused/)).toBeTruthy();
  });

  test("switching accounts from an initially authenticated CLI page with Nav mounted suppresses Nav sign-in until logout settles and opens auth once", async () => {
    let resolveLogout!: () => void;
    const logoutDone = new Promise<void>((resolve) => { resolveLogout = resolve; });
    const view = render(
      <>
        <Nav />
        <CliSessionClient request={request} />
      </>,
    );

    logoutHook = async () => {
      // Simulate AuthSessionCoordinator clearing authenticated synchronously BEFORE provider logout settles.
      authenticated = false;
      localStorage.removeItem(AUTH_TOKEN_KEY);
      view.rerender(
        <>
          <Nav />
          <CliSessionClient request={request} />
        </>,
      );
      await logoutDone;
    };

    expect(view.getByRole("button", { name: "Switch account" })).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Switch account" }));
    await waitFor(() => expect(logouts).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    // Both the CLI card and Nav must stay in signing-out state (no competing Nav Sign in button) while logout is pending.
    expect(view.getByText(/Signing out so you can switch accounts/)).toBeTruthy();
    expect(view.queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(view.getAllByText("Signing out…").length).toBeGreaterThanOrEqual(1);
    expect(signIns).toBe(0);

    await act(async () => {
      resolveLogout();
      await logoutDone;
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(signIns).toBe(1);
  });

  test("switching accounts on CLI suppresses scheduled sign-in if another authentication entry supersedes it during logout", async () => {
    let resolveLogout!: () => void;
    const logoutDone = new Promise<void>((resolve) => { resolveLogout = resolve; });
    const view = render(<CliSessionClient request={request} />);

    logoutHook = async () => {
      authenticated = false;
      localStorage.removeItem(AUTH_TOKEN_KEY);
      view.rerender(<CliSessionClient request={request} />);
      // Simulate another entry point starting sign-in while logout is still pending.
      window.dispatchEvent(new CustomEvent("auth:open-sign-in"));
      await logoutDone;
    };

    fireEvent.click(view.getByRole("button", { name: "Switch account" }));
    await waitFor(() => expect(logouts).toBe(1));
    await act(async () => {
      resolveLogout();
      await logoutDone;
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(signIns).toBe(0);
    expect(view.getByRole("button", { name: "Open sign in" })).toBeTruthy();
  });

  test("switching accounts on CLI clears pending state without opening auth when a replacement session arrives before logout settles", async () => {
    for (const replacementAccountId of ["operator-2", "operator"]) {
      let resolveLogout!: () => void;
      const logoutDone = new Promise<void>((resolve) => { resolveLogout = resolve; });
      authenticated = true;
      accountId = "operator";
      signIns = 0;
      logouts = 0;
      localStorage.setItem(AUTH_TOKEN_KEY, "private-app-jwt");

      const view = render(<CliSessionClient request={request} />);
      logoutHook = async () => {
        // authenticated transitions true -> false -> true (cross-tab refreshed/replacement session) before provider logout resolves.
        authenticated = false;
        localStorage.removeItem(AUTH_TOKEN_KEY);
        view.rerender(<CliSessionClient request={request} />);
        await Promise.resolve();
        authenticated = true;
        accountId = replacementAccountId;
        localStorage.setItem(AUTH_TOKEN_KEY, "replacement-app-jwt");
        view.rerender(<CliSessionClient request={request} />);
        await logoutDone;
      };

      fireEvent.click(view.getByRole("button", { name: "Switch account" }));
      await waitFor(() => expect(logouts).toBe(1));
      await act(async () => {
        resolveLogout();
        await logoutDone;
        await new Promise((resolve) => setTimeout(resolve, 25));
      });

      expect(view.queryByText(/Signing out so you can switch accounts/)).toBeNull();
      expect(view.getByRole("button", { name: "Authorize local CLI" })).toBeTruthy();
      expect(signIns).toBe(0);
      await act(async () => cleanup());
    }
  });

  test("clicking Sign out in Nav on the CLI page waits for logout settlement before opening sign-in", async () => {
    let resolveLogout!: () => void;
    const logoutDone = new Promise<void>((resolve) => { resolveLogout = resolve; });
    const view = render(
      <>
        <Nav />
        <CliSessionClient request={request} />
      </>,
    );

    logoutHook = async () => {
      loggingOut = true;
      authenticated = false;
      localStorage.removeItem(AUTH_TOKEN_KEY);
      view.rerender(
        <>
          <Nav />
          <CliSessionClient request={request} />
        </>,
      );
      try {
        await logoutDone;
      } finally {
        loggingOut = false;
        view.rerender(
          <>
            <Nav />
            <CliSessionClient request={request} />
          </>,
        );
      }
    };

    fireEvent.click(view.getAllByRole("button", { name: "Sign out" })[0]!);
    await waitFor(() => expect(logouts).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(signIns).toBe(0);
    expect(view.queryByRole("button", { name: "Open sign in" })).toBeNull();
    expect(view.getAllByText("Signing out…").length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      resolveLogout();
      await logoutDone;
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(signIns).toBe(1);
    expect(view.getByRole("button", { name: "Open sign in" })).toBeTruthy();
  });

  test("clicking Sign out in Nav while /api/auth/me is pending aborts and blocks callback delivery even before the token is cleared", async () => {
    let resolveMe!: (response: Response) => void;
    let resolveLogout!: () => void;
    const logoutDone = new Promise<void>((resolve) => { resolveLogout = resolve; });
    const reads: Read[] = [];
    respond(async (url, options) => {
      reads.push({ url, options });
      if (url.endsWith("/auth/me")) {
        return new Promise<Response>((resolve) => { resolveMe = resolve; });
      }
      return Response.json({ ok: true });
    });

    const view = render(
      <>
        <Nav />
        <CliSessionClient request={request} />
      </>,
    );

    logoutHook = async () => {
      // Simulate useAuth().logout() setting loggingOut=true while browser push
      // unsubscribe is still running and BEFORE coordinator.logout() clears token/generation.
      loggingOut = true;
      window.dispatchEvent(new CustomEvent("auth:logout-started"));
      view.rerender(
        <>
          <Nav />
          <CliSessionClient request={request} />
        </>,
      );
      await logoutDone;
      authenticated = false;
      loggingOut = false;
      localStorage.removeItem(AUTH_TOKEN_KEY);
      view.rerender(
        <>
          <Nav />
          <CliSessionClient request={request} />
        </>,
      );
    };

    fireEvent.click(view.getByRole("button", { name: "Authorize local CLI" }));
    await waitFor(() => expect(reads).toHaveLength(1));

    // Click Nav Sign out while /api/auth/me is still pending and token/generation remain intact.
    fireEvent.click(view.getAllByRole("button", { name: "Sign out" })[0]!);
    await waitFor(() => expect(logouts).toBe(1));
    expect(reads[0]!.options?.signal?.aborted).toBe(true);
    expect(localStorage.getItem(AUTH_TOKEN_KEY)).toBe("private-app-jwt");

    // Even if /api/auth/me ignores abort and resolves with the previous user, no callback POST may occur.
    await act(async () => {
      resolveMe(Response.json({ id: "operator", roles: ["producer"] }));
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(reads).toHaveLength(1);
    expect(view.queryByText(/CLI authorized/)).toBeNull();

    await act(async () => {
      resolveLogout();
      await logoutDone;
    });
  });
}
