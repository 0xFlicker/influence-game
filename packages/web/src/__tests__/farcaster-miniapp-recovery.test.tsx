import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// Keep `mock.module("@farcaster/miniapp-sdk")` isolated from the rest of the web test suite (WEB-6).
if (process.env.FARCASTER_MINIAPP_RECOVERY_TEST !== "1") {
  test("MiniAppProvider detection retry lifecycle recovers from host detection failure to confirmed Mini App", async () => {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, FARCASTER_MINIAPP_RECOVERY_TEST: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, output: code ? `${stdout}\n${stderr}` : "" }).toEqual({
      code: 0,
      output: "",
    });
  });
} else {
  const { afterEach, beforeEach, mock } = await import("bun:test");
  const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
  const { Window } = await import("happy-dom");

  let detectCalls = 0;
  let resolveSecondProbe: ((value: boolean) => void) | null = null;

  mock.module("@farcaster/miniapp-sdk", () => ({
    sdk: {
      isInMiniApp: async () => {
        detectCalls += 1;
        if (detectCalls === 1) {
          throw new Error("Mini App host bridge unavailable");
        }
        return new Promise<boolean>((resolve) => {
          resolveSecondProbe = resolve;
        });
      },
      context: Promise.resolve({
        user: {
          fid: 777,
          username: "recoveredmini",
          displayName: "Recovered Mini",
        },
      }),
      actions: {
        ready: async () => undefined,
      },
      quickAuth: {
        getToken: async () => ({ token: "fc-token" }),
      },
    },
  }));

  const { MiniAppProvider } = await import("../components/farcaster-miniapp-provider");
  const { AuthGate } = await import("../components/auth-gate");
  const { InfluenceAuthContext } = await import("../hooks/use-auth");
  type InfluenceAuthState = import("../hooks/use-auth").InfluenceAuthState;
  const { RuntimeConfigProvider } = await import("../lib/runtime-config");
  type PublicRuntimeConfig = import("../lib/runtime-config").PublicRuntimeConfig;

  const domKeys = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "Element",
    "Node",
    "Event",
    "CustomEvent",
    "localStorage",
    "sessionStorage",
  ] as const;
  const savedDescriptors = new Map(
    domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );

  function makeRuntimeConfig(): PublicRuntimeConfig {
    return {
      MANAGED_AUTH_MODE: "full",
      API_URL: "http://127.0.0.1:3000",
      WS_URL: "ws://127.0.0.1:3000",
      MCP_OAUTH_RESOURCE_URI: "http://127.0.0.1:3000/mcp",
      ADMIN_ADDRESS: "",
      PRIVY_APP_ID: "",
      CLERK_PUBLISHABLE_KEY: "pk_test",
      TURNSTILE_SITE_KEY: "",
      EPHEMERAL: false,
      EPHEMERAL_PR: "",
    };
  }

  function makeAuthState(): InfluenceAuthState {
    return {
      ready: true,
      authenticated: false,
      account: null,
      tokenClaims: null,
      hydrationError: false,
      openSignIn: () => undefined,
      openCreateAccount: () => undefined,
      openPrivySignIn: () => undefined,
      resetPrivyIdentity: async () => undefined,
      requestPrivyProof: async () => null,
      beginAuthenticationAttempt: () => ({ generation: "g" }),
      isAuthenticationAttemptCurrent: () => true,
      cancelAuthenticationAttempt: () => undefined,
      completeAuthenticationAttempt: async () => true,
      runFarcasterMiniAppLogin: async () => "authenticated",
      logout: async () => undefined,
      needsInvite: false,
      dismissInvite: () => undefined,
      submitInvite: async () => undefined,
      inviteError: null,
      submittingInvite: false,
    };
  }

  let dom: InstanceType<typeof Window>;

  beforeEach(() => {
    detectCalls = 0;
    resolveSecondProbe = null;
    dom = new Window({ url: "https://thehouse.game/dashboard?app=mini" });
    for (const key of domKeys) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: key === "window" ? dom : dom[key],
      });
    }
  });

  afterEach(async () => {
    await act(async () => {
      cleanup();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    for (const key of domKeys) {
      const desc = savedDescriptors.get(key);
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.close();
  });

  test("retrying detection transitions MiniAppProvider from error -> probing -> confirmed miniapp while keeping website auth hidden", async () => {
    const view = render(
      <MiniAppProvider>
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider value={makeAuthState()}>
            <AuthGate preset="dashboard">
              <p>Dashboard</p>
            </AuthGate>
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>
      </MiniAppProvider>,
    );

    // 1. First detection rejects -> provider enters status="error" with modeHint=true -> shows accessible alert + retry.
    await waitFor(() => {
      expect(detectCalls).toBe(1);
      expect(view.getByRole("alert").textContent).toContain("Mini App host bridge unavailable");
    });
    expect(view.queryByRole("button", { name: /^Sign in/ })).toBeNull();
    expect(view.queryByRole("button", { name: /Create a free account/ })).toBeNull();

    // 2. Clicking retry clears the alert and transitions back into active probing.
    fireEvent.click(view.getByRole("button", { name: "Retry Farcaster connection" }));
    await waitFor(() => {
      expect(detectCalls).toBe(2);
      expect(view.queryByRole("alert")).toBeNull();
      expect(view.getByText("Connecting with Farcaster…")).toBeTruthy();
    });
    expect(view.queryByRole("button", { name: /^Sign in/ })).toBeNull();

    // 3. Second probe confirms host -> confirmed Mini App UI appears and website auth stays hidden.
    await act(async () => {
      resolveSecondProbe?.(true);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.getByRole("button", { name: "Continue with Farcaster" })).toBeTruthy();
    });
    expect(view.queryByRole("alert")).toBeNull();
    expect(view.queryByRole("button", { name: /^Sign in/ })).toBeNull();
    expect(view.queryByRole("button", { name: /Create a free account/ })).toBeNull();
  });
}
