import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// Keep `mock.module` replacements isolated from the rest of the web test suite (WEB-6).
if (process.env.MCP_OAUTH_AUTHORIZE_UI_TEST !== "1") {
  test("McpOAuthAuthorizeClient UI and retry contracts run in an isolated process", async () => {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, MCP_OAUTH_AUTHORIZE_UI_TEST: "1" },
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
  const { afterEach, beforeEach, describe, mock } = await import("bun:test");
  const { useState } = await import("react");
  const { act, cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
  const { Window } = await import("happy-dom");
  const { InfluenceAuthContext } = await import("../hooks/use-auth");
  type InfluenceAuthState = import("../hooks/use-auth").InfluenceAuthState;
  const { MiniAppContext } = await import("../components/farcaster-miniapp-provider");
  type MiniAppState = import("../components/farcaster-miniapp-provider").MiniAppState;
  const { RuntimeConfigProvider } = await import("../lib/runtime-config");
  type PublicRuntimeConfig = import("../lib/runtime-config").PublicRuntimeConfig;
  const {
    ApiError,
    authorizeMcpOAuth,
    clearAuthToken,
    DATABASE_WAKING_ERROR_CODE,
    storeAuthToken,
  } = await import("../lib/api");
  type AuthMe = import("../lib/api").AuthMe;
  type McpOAuthAuthorizePreview = import("../lib/api").McpOAuthAuthorizePreview;
  const { resetHouseWakeForTests } = await import("../lib/house-wake");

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

  const originalOAuthParams = {
    response_type: "code",
    client_id: "influence-game-mcp-local",
    redirect_uri: "http://127.0.0.1:34567/oauth/callback",
    resource: "http://127.0.0.1:3000/mcp",
    scope: "agents:read games:read producer",
    state: "state-123",
    code_challenge: "challenge-123",
    code_challenge_method: "S256",
  } as const;
  let mockSearchParams = new URLSearchParams(originalOAuthParams);

  mock.module("next/navigation", () => ({
    useSearchParams: () => mockSearchParams,
    usePathname: () => "/oauth/mcp/authorize",
    useRouter: () => ({ push() {}, replace() {}, prefetch() {}, back() {} }),
  }));

  mock.module("@/components/authentication-wrapper", () => ({
    AuthenticationWrapper: ({
      presentation,
      surface,
    }: {
      presentation?: string;
      surface?: string;
    }) => (
      <div
        data-testid="inline-auth-wrapper"
        data-presentation={presentation}
        data-surface={surface}
      >
        Inline Sign In Form
      </div>
    ),
  }));

  const { McpOAuthAuthorizeClient } = await import(
    "../app/oauth/mcp/authorize/authorize-client"
  );

  const sampleUser1: AuthMe = {
    id: "user-1",
    publicId: "pub-1",
    handle: "flick",
    walletAddress: null,
    displayName: "Flick",
    publicIdentityOnboarding: { state: "complete", diagnosticCode: null },
    isAdmin: false,
    roles: ["player"],
    permissions: ["create_agent"],
    loginMethods: { privy: false, emailPassword: true, farcaster: false },
    legal: {
      termsVersion: "2026-11-12",
      privacyVersion: "2026-12-11",
      accepted: true,
      acceptedAt: "2026-12-11T00:00:00.000Z",
    },
  };

  const sampleUser2: AuthMe = {
    ...sampleUser1,
    id: "user-2",
    publicId: "pub-2",
    handle: "producer2",
    displayName: "Producer Two",
    roles: ["player", "producer"],
  };

  const multiScopePreview: McpOAuthAuthorizePreview = {
    clientId: originalOAuthParams.client_id,
    redirectUri: originalOAuthParams.redirect_uri,
    resource: originalOAuthParams.resource,
    scope: "agents:read games:read",
    authProfile: "subject",
    requestedScopes: [],
    grantableScopes: [
      {
        scope: "agents:read",
        label: "Read agents",
        description: "Read owned agents.",
        group: "agents",
        requiredScopes: [],
      },
      {
        scope: "games:read",
        label: "Read games",
        description: "Read accessible games.",
        group: "games",
        requiredScopes: [],
      },
    ],
    blockedScopes: [],
    defaultSelectedScopes: ["agents:read", "games:read"],
    selectedScopes: ["agents:read", "games:read"],
    hasProducerRole: false,
    expiresIn: 300,
    walletAddress: null,
  };

  function makeRuntimeConfig(overrides: Partial<PublicRuntimeConfig> = {}): PublicRuntimeConfig {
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
      ...overrides,
    };
  }

  function makeAuthState(overrides: Partial<InfluenceAuthState> = {}): InfluenceAuthState {
    return {
      ready: true,
      authenticated: true,
      account: sampleUser1,
      tokenClaims: null,
      hydrationError: false,
      openSignIn: () => undefined,
      openCreateAccount: () => undefined,
      openPrivySignIn: () => undefined,
      resetPrivyIdentity: async () => undefined,
      requestPrivyProof: async () => null,
      beginAuthenticationAttempt: () => ({ id: 1, generation: "g" }),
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
      ...overrides,
    };
  }

  function wakingResponse(retryAfter = "0", retryable = true): Response {
    return new Response(
      JSON.stringify({
        error: "The House is waking up.",
        code: DATABASE_WAKING_ERROR_CODE,
        retryable,
      }),
      {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": retryAfter,
        },
      },
    );
  }

  describe("McpOAuthAuthorizeClient activity indicator, sign-out recovery, cancellation, scope preservation, and retry policy", () => {
    const originalFetch = globalThis.fetch;
    let dom: InstanceType<typeof Window>;

    beforeEach(() => {
      resetHouseWakeForTests();
      mockSearchParams = new URLSearchParams(originalOAuthParams);
      dom = new Window({ url: "http://127.0.0.1:3000/oauth/mcp/authorize" });
      for (const key of domKeys) {
        Object.defineProperty(globalThis, key, {
          configurable: true,
          value: key === "window" ? dom : dom[key],
        });
      }
      storeAuthToken("test-oauth-session-token");
      globalThis.fetch = (async () =>
        new Response(JSON.stringify(multiScopePreview), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;
    });

    afterEach(async () => {
      await act(async () => {
        cleanup();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      clearAuthToken();
      globalThis.fetch = originalFetch;
      resetHouseWakeForTests();
      for (const key of domKeys) {
        const desc = savedDescriptors.get(key);
        if (desc) Object.defineProperty(globalThis, key, desc);
        else Reflect.deleteProperty(globalThis, key);
      }
      dom.close();
    });

    test("renders HouseActionWakeStatus activity indicator while checking authorization", () => {
      globalThis.fetch = (() => new Promise(() => undefined)) as unknown as typeof fetch;

      const view = render(
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider value={makeAuthState()}>
            <McpOAuthAuthorizeClient />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>,
      );

      const status = view.getByTestId("house-action-wake-status");
      expect(status.getAttribute("role")).toBe("status");
      expect(status.textContent).toContain("Checking authorization");
    });

    test("handles delayed auth-context sign-out without re-inspecting old account, stays signed out, and resumes original OAuth params on second account (WEB-1, WEB-2)", async () => {
      const inspectBodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/api/oauth/mcp/authorize")) {
          return new Response(JSON.stringify(makeRuntimeConfig()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        inspectBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify(multiScopePreview), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const logoutCalls = { count: 0 };
      const handleLogout = async () => {
        // Resolves BEFORE auth context updates (simulating delayed propagation).
        logoutCalls.count += 1;
      };

      const renderHarness = (authenticated: boolean, account: AuthMe | null) => (
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider
            value={makeAuthState({
              authenticated,
              account,
              logout: handleLogout,
            })}
          >
            <McpOAuthAuthorizeClient />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>
      );

      const view = render(renderHarness(true, sampleUser1));
      await waitFor(() => {
        expect(view.getByText("Approve")).toBeTruthy();
      });
      expect(inspectBodies.length).toBe(1);

      // Click Sign out: logout() resolves, but auth context hasn't propagated yet!
      fireEvent.click(view.getByRole("button", { name: "Sign out" }));
      await waitFor(() => {
        expect(logoutCalls.count).toBe(1);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      // Must remain in Signing out… and NEVER restart inspection for user-1!
      expect(view.getByText("Signing out…")).toBeTruthy();
      expect(inspectBodies.length).toBe(1);

      // Now auth context confirms sign-out -> inline sign-in mounts and stays mounted!
      await act(async () => {
        view.rerender(renderHarness(false, null));
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(view.getByTestId("inline-auth-wrapper")).toBeTruthy();
      expect(inspectBodies.length).toBe(1);

      // Now user signs in as account #2 -> inspection resumes with EXACT original OAuth params!
      await act(async () => {
        view.rerender(renderHarness(true, sampleUser2));
      });
      await waitFor(() => {
        expect(inspectBodies.length).toBe(2);
        expect(view.getAllByText("Producer Two").length).toBeGreaterThanOrEqual(1);
      });
      expect(inspectBodies[1]).toMatchObject({
        ...originalOAuthParams,
        decision: "inspect",
      });
    });

    test("handles rejected logout explicitly with a recoverable error instead of showing sign-in or re-inspecting (WEB-1)", async () => {
      let inspectCount = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/api/oauth/mcp/authorize")) {
          return new Response(JSON.stringify(makeRuntimeConfig()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        inspectCount += 1;
        return new Response(JSON.stringify(multiScopePreview), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const view = render(
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider
            value={makeAuthState({
              logout: async () => {
                throw new Error("Could not reach sign-out endpoint");
              },
            })}
          >
            <McpOAuthAuthorizeClient />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>,
      );

      await waitFor(() => {
        expect(view.getByText("Approve")).toBeTruthy();
      });
      expect(inspectCount).toBe(1);

      fireEvent.click(view.getByRole("button", { name: "Sign out" }));
      await waitFor(() => {
        expect(view.getByText("Sign-out Failed")).toBeTruthy();
        expect(view.getByText("Could not reach sign-out endpoint")).toBeTruthy();
      });
      expect(view.queryByTestId("inline-auth-wrapper")).toBeNull();
      expect(view.getByRole("button", { name: "Try signing out again" })).toBeTruthy();
      expect(inspectCount).toBe(1);
    });

    test("aborts in-flight inspection and wake retry backoff when user signs out (WEB-3)", async () => {
      let inspectAttempts = 0;
      let capturedSignal: AbortSignal | null | undefined;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/api/oauth/mcp/authorize")) {
          return new Response(JSON.stringify(makeRuntimeConfig()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        inspectAttempts += 1;
        capturedSignal = init?.signal;
        // Return 503 database_waking with a 100ms Retry-After delay so apiFetch sits in waitForRetryDelay.
        return wakingResponse("0.1", true);
      }) as unknown as typeof fetch;

      function SignOutDuringBackoffHarness() {
        const [authenticated, setAuthenticated] = useState(true);
        const [account, setAccount] = useState<AuthMe | null>(sampleUser1);
        return (
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider
              value={makeAuthState({
                authenticated,
                account,
                logout: async () => {
                  setAuthenticated(false);
                  setAccount(null);
                },
              })}
            >
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>
        );
      }

      const view = render(<SignOutDuringBackoffHarness />);
      await waitFor(() => {
        expect(inspectAttempts).toBe(1);
      });

      // Sign out while apiFetch is waiting for the wake retry timer
      fireEvent.click(view.getByRole("button", { name: "Sign out" }));
      await waitFor(() => {
        expect(view.getByTestId("inline-auth-wrapper")).toBeTruthy();
      });
      expect(capturedSignal?.aborted).toBe(true);

      // Wait past the 100ms Retry-After window to prove no second inspection fetch ever fires
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 160));
      });
      expect(inspectAttempts).toBe(1);
    });

    test("preserves narrowed scope selection across a failed approval and retry, and resets on account switch (WEB-5)", async () => {
      const postedBodies: Array<Record<string, unknown>> = [];
      let approveAttempts = 0;
      let redirectedTo: string | null = null;
      const originalAssign = window.location.assign.bind(window.location);
      Object.defineProperty(window.location, "assign", {
        configurable: true,
        value: (url: string) => {
          redirectedTo = url;
        },
      });

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/api/oauth/mcp/authorize")) {
          return new Response(JSON.stringify(makeRuntimeConfig()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedBodies.push(body);
        if (body.decision === "inspect") {
          return new Response(JSON.stringify(multiScopePreview), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        approveAttempts += 1;
        if (approveAttempts === 1) {
          return wakingResponse("0", true);
        }
        return new Response(
          JSON.stringify({ redirectTo: "http://127.0.0.1:34567/oauth/callback?code=ok&state=state-123" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      const renderScopeHarness = (account: AuthMe) => (
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider value={makeAuthState({ account })}>
            <McpOAuthAuthorizeClient />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>
      );

      try {
        const view = render(renderScopeHarness(sampleUser1));
        await waitFor(() => {
          expect(view.getByText("Read games")).toBeTruthy();
        });

        // Uncheck "Read games" to narrow grant to ["agents:read"] only
        const checkboxes = view.getAllByRole("checkbox") as HTMLInputElement[];
        expect(checkboxes.length).toBe(2);
        expect(checkboxes[0]!.checked).toBe(true);
        expect(checkboxes[1]!.checked).toBe(true);
        fireEvent.click(checkboxes[1]!);
        expect(checkboxes[1]!.checked).toBe(false);

        // First Approve fails with transient 503 waking error
        fireEvent.click(view.getByRole("button", { name: "Approve" }));
        await waitFor(() => {
          expect(view.getByText("The House is still waking up")).toBeTruthy();
        });

        // Click Try again -> re-inspection completes, and narrowed scope MUST still be preserved!
        fireEvent.click(view.getByRole("button", { name: "Try again" }));
        await waitFor(() => {
          expect(view.getByRole("button", { name: "Approve" })).toBeTruthy();
        });
        const retryCheckboxes = view.getAllByRole("checkbox") as HTMLInputElement[];
        expect(retryCheckboxes[0]!.checked).toBe(true);
        expect(retryCheckboxes[1]!.checked).toBe(false);

        // Second Approve submits the narrowed selected_scope ("agents:read"), NOT both scopes!
        fireEvent.click(view.getByRole("button", { name: "Approve" }));
        await waitFor(() => {
          expect(redirectedTo).toBe("http://127.0.0.1:34567/oauth/callback?code=ok&state=state-123");
        });
        const secondApprove = postedBodies.filter((b) => b.decision === "approve")[1];
        expect(secondApprove?.selected_scope).toBe("agents:read");

        // Switching to a second account resets scope selection back to server defaults (both checked)
        await act(async () => {
          view.rerender(renderScopeHarness(sampleUser2));
        });
        await waitFor(() => {
          expect(view.getAllByText("Producer Two").length).toBeGreaterThanOrEqual(1);
        });
        const account2Checkboxes = view.getAllByRole("checkbox") as HTMLInputElement[];
        expect(account2Checkboxes[0]!.checked).toBe(true);
        expect(account2Checkboxes[1]!.checked).toBe(true);
      } finally {
        Object.defineProperty(window.location, "assign", {
          configurable: true,
          value: originalAssign,
        });
      }
    });

    test("keeps scopes unchecked and Approve disabled when previously selected scopes disappear on retry (WEB-5)", async () => {
      const postedBodies: Array<Record<string, unknown>> = [];
      let inspectCalls = 0;
      let redirectedTo: string | null = null;
      const originalAssign = window.location.assign.bind(window.location);
      Object.defineProperty(window.location, "assign", {
        configurable: true,
        value: (url: string) => {
          redirectedTo = url;
        },
      });

      const narrowedServerPreview: McpOAuthAuthorizePreview = {
        ...multiScopePreview,
        scope: "agents:read",
        grantableScopes: [multiScopePreview.grantableScopes[0]!],
        defaultSelectedScopes: ["agents:read"],
        selectedScopes: ["agents:read"],
      };

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/api/oauth/mcp/authorize")) {
          return new Response(JSON.stringify(makeRuntimeConfig()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedBodies.push(body);
        if (body.decision === "inspect") {
          inspectCalls += 1;
          return new Response(
            JSON.stringify(inspectCalls === 1 ? multiScopePreview : narrowedServerPreview),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (postedBodies.filter((b) => b.decision === "approve").length === 1) {
          return wakingResponse("0", true);
        }
        return new Response(
          JSON.stringify({ redirectTo: "http://127.0.0.1:34567/oauth/callback?code=explicit&state=state-123" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      try {
        const view = render(
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider value={makeAuthState()}>
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>,
        );
        await waitFor(() => {
          expect(view.getByText("Read games")).toBeTruthy();
        });

        // Uncheck "agents:read" so ONLY "games:read" is selected.
        const initialCheckboxes = view.getAllByRole("checkbox") as HTMLInputElement[];
        expect(initialCheckboxes.length).toBe(2);
        fireEvent.click(initialCheckboxes[0]!);
        expect(initialCheckboxes[0]!.checked).toBe(false);
        expect(initialCheckboxes[1]!.checked).toBe(true);

        // First Approve fails with transient 503 waking error.
        fireEvent.click(view.getByRole("button", { name: "Approve" }));
        await waitFor(() => {
          expect(view.getByText("The House is still waking up")).toBeTruthy();
        });

        // Retry inspection now returns ONLY "agents:read" as grantable (the previously selected
        // "games:read" disappeared). "agents:read" MUST remain unchecked and Approve MUST stay disabled!
        fireEvent.click(view.getByRole("button", { name: "Try again" }));
        await waitFor(() => {
          expect(view.getByRole("button", { name: "Approve" })).toBeTruthy();
        });
        const refreshedCheckboxes = view.getAllByRole("checkbox") as HTMLInputElement[];
        expect(refreshedCheckboxes.length).toBe(1);
        expect(refreshedCheckboxes[0]!.checked).toBe(false);
        const approveButton = view.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
        expect(approveButton.disabled).toBe(true);

        // Only after the user explicitly checks "agents:read" does Approve enable and submit.
        fireEvent.click(refreshedCheckboxes[0]!);
        expect(refreshedCheckboxes[0]!.checked).toBe(true);
        expect(approveButton.disabled).toBe(false);
        fireEvent.click(approveButton);
        await waitFor(() => {
          expect(redirectedTo).toBe("http://127.0.0.1:34567/oauth/callback?code=explicit&state=state-123");
        });
        const secondApprove = postedBodies.filter((b) => b.decision === "approve")[1];
        expect(secondApprove?.selected_scope).toBe("agents:read");
      } finally {
        Object.defineProperty(window.location, "assign", {
          configurable: true,
          value: originalAssign,
        });
      }
    });

    test("runs exactly one new inspection on direct authenticated Account A to Account B replacement during pending sign-out (WEB-11)", async () => {
      let inspectCount = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/api/oauth/mcp/authorize")) {
          return new Response(JSON.stringify(makeRuntimeConfig()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (body.decision === "inspect") inspectCount += 1;
        return new Response(JSON.stringify(multiScopePreview), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      const renderDirectSwitchHarness = (account: AuthMe) => (
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider
            value={makeAuthState({
              authenticated: true,
              account,
              logout: async () => undefined,
            })}
          >
            <McpOAuthAuthorizeClient />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>
      );

      const view = render(renderDirectSwitchHarness(sampleUser1));
      await waitFor(() => {
        expect(view.getByText("Approve")).toBeTruthy();
      });
      expect(inspectCount).toBe(1);

      // Click Sign out so signOutTransition enters "pending" while auth context still holds user-1.
      fireEvent.click(view.getByRole("button", { name: "Sign out" }));
      await waitFor(() => {
        expect(view.getByText("Signing out…")).toBeTruthy();
      });
      expect(inspectCount).toBe(1);

      // Directly replace authenticated account with sampleUser2 without an intermediate signed-out render.
      await act(async () => {
        view.rerender(renderDirectSwitchHarness(sampleUser2));
      });
      await waitFor(() => {
        expect(view.getAllByText("Producer Two").length).toBeGreaterThanOrEqual(1);
        expect(view.getByRole("button", { name: "Approve" })).toBeTruthy();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      // Must have started ONLY ONE new inspection for Account B (total = 2, never 3).
      expect(inspectCount).toBe(2);
    });

    test("offers Sign out and switch account on 403 MCP Role Required screen", async () => {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: "access_denied", error_description: "Producer role required." }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;

      const view = render(
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider value={makeAuthState()}>
            <McpOAuthAuthorizeClient />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>,
      );

      await waitFor(() => {
        expect(view.getByText("MCP Role Required")).toBeTruthy();
      });

      expect(view.getByRole("button", { name: "Sign out and switch account" })).toBeTruthy();
    });

    test("switches accounts from a 403 manage-images denial without losing the OAuth request, then approves as producer", async () => {
      const assetRequestParams = {
        ...originalOAuthParams,
        scope: "assets:manage",
        state: "asset-state-456",
        code_challenge: "asset-challenge-789",
      };
      mockSearchParams = new URLSearchParams(assetRequestParams);

      const manageImagesPreview: McpOAuthAuthorizePreview = {
        ...multiScopePreview,
        scope: "assets:manage",
        grantableScopes: [
          {
            scope: "assets:manage",
            label: "Manage game images",
            description: "Upload, update, replace, and delete game images.",
            group: "assets",
            requiredScopes: [],
          },
        ],
        defaultSelectedScopes: [],
        selectedScopes: [],
        hasProducerRole: true,
      };
      const recordedRequests: Array<{ authHeader: string; body: Record<string, unknown> }> = [];
      const assignedRedirects: string[] = [];
      Object.defineProperty(window, "location", {
        configurable: true,
        value: {
          ...window.location,
          assign: (url: string) => {
            assignedRedirects.push(url);
          },
        },
      });
      let resolveLogout!: () => void;
      const logoutPromise = new Promise<void>((resolve) => {
        resolveLogout = resolve;
      });

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/api/oauth/mcp/authorize")) {
          return new Response(JSON.stringify(makeRuntimeConfig()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const authHeader = new Headers(init?.headers).get("Authorization") ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        recordedRequests.push({ authHeader, body });
        if (body.decision === "inspect") {
          if (authHeader === "Bearer producer-token") {
            return new Response(JSON.stringify(manageImagesPreview), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              error: "access_denied",
              error_description: "No requested MCP scopes are grantable by the current user",
            }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            redirectTo: "http://127.0.0.1:34567/oauth/callback?code=asset-code-1&state=asset-state-456",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      let signInAsProducer!: () => void;
      function DeniedSwitchHarness() {
        const [authenticated, setAuthenticated] = useState(true);
        const [loggingOut, setLoggingOut] = useState(false);
        const [account, setAccount] = useState<AuthMe | null>(sampleUser1);
        signInAsProducer = () => {
          storeAuthToken("producer-token");
          setAuthenticated(true);
          setAccount(sampleUser2);
        };
        return (
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider
              value={makeAuthState({
                authenticated,
                loggingOut,
                account,
                logout: async () => {
                  setLoggingOut(true);
                  clearAuthToken();
                  setAuthenticated(false);
                  setAccount(null);
                  try {
                    await logoutPromise;
                  } finally {
                    setLoggingOut(false);
                  }
                },
              })}
            >
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>
        );
      }

      const view = render(<DeniedSwitchHarness />);
      await waitFor(() => {
        expect(view.getByRole("button", { name: "Sign out and switch account" })).toBeTruthy();
      });

      fireEvent.click(view.getByRole("button", { name: "Sign out and switch account" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(view.getByText("Signing out…")).toBeTruthy();
      expect(view.queryByTestId("inline-auth-wrapper")).toBeNull();

      await act(async () => {
        resolveLogout();
        await logoutPromise;
      });
      await waitFor(() => {
        expect(view.getByTestId("inline-auth-wrapper")).toBeTruthy();
      });

      // Sign in as the producer account on the same OAuth page and verify inspect succeeds.
      await act(async () => {
        signInAsProducer();
      });
      await waitFor(() => {
        expect(view.getByText("Manage game images")).toBeTruthy();
      });

      // Explicit opt-in: Approve starts disabled until Manage game images is checked.
      const approveButton = view.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
      expect(approveButton.disabled).toBe(true);
      fireEvent.click(view.getByRole("checkbox"));
      expect(approveButton.disabled).toBe(false);
      fireEvent.click(approveButton);

      await waitFor(() => {
        expect(assignedRedirects).toEqual([
          "http://127.0.0.1:34567/oauth/callback?code=asset-code-1&state=asset-state-456",
        ]);
      });

      expect(recordedRequests).toEqual([
        {
          authHeader: "Bearer test-oauth-session-token",
          body: {
            ...assetRequestParams,
            decision: "inspect",
          },
        },
        {
          authHeader: "Bearer producer-token",
          body: {
            ...assetRequestParams,
            decision: "inspect",
          },
        },
        {
          authHeader: "Bearer producer-token",
          body: {
            ...assetRequestParams,
            decision: "approve",
            selected_scope: "assets:manage",
          },
        },
      ]);
    });

    test("waits for external loggingOut settlement before mounting inline auth", async () => {
      const renderWithLoggingOut = (loggingOut: boolean) => (
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider
            value={makeAuthState({
              authenticated: false,
              account: null,
              loggingOut,
            })}
          >
            <McpOAuthAuthorizeClient />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>
      );

      const view = render(renderWithLoggingOut(true));
      expect(view.getByText("Signing out…")).toBeTruthy();
      expect(view.queryByTestId("inline-auth-wrapper")).toBeNull();

      view.rerender(renderWithLoggingOut(false));
      await waitFor(() => {
        expect(view.getByTestId("inline-auth-wrapper")).toBeTruthy();
      });
    });

    test("renders onboarding context + embedded inline sign-in/sign-up when signed out, and Switch account waits for provider logout settlement before mounting inline auth", async () => {
      let resolveProviderLogout!: () => void;
      const logoutPromise = new Promise<void>((resolve) => {
        resolveProviderLogout = resolve;
      });
      const inspectCalls: Array<Record<string, unknown>> = [];

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.includes("/api/oauth/mcp/authorize")) {
          return new Response(JSON.stringify(makeRuntimeConfig()), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        inspectCalls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            ...multiScopePreview,
            blockedScopes: [
              {
                scope: "producer",
                label: "Producer tools",
                description: "Studio production access.",
                group: "developer",
                requiredScopes: [],
                reason: "Producer role is required.",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as unknown as typeof fetch;

      function ProviderLogoutRaceHarness() {
        const [authenticated, setAuthenticated] = useState(true);
        const [account, setAccount] = useState<AuthMe | null>(sampleUser1);
        return (
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider
              value={makeAuthState({
                authenticated,
                account,
                logout: async () => {
                  // Simulate InfluenceSessionCoordinator clearing local state immediately
                  // while Clerk/Privy provider logouts are still settling.
                  setAuthenticated(false);
                  setAccount(null);
                  await logoutPromise;
                },
              })}
            >
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>
        );
      }

      const view = render(<ProviderLogoutRaceHarness />);
      await waitFor(() => {
        expect(view.getByRole("button", { name: "Switch account" })).toBeTruthy();
      });
      expect(view.getByText("Not available on this account")).toBeTruthy();
      expect(view.getByRole("button", { name: "Switch to another account" })).toBeTruthy();

      // Click Switch account: local auth clears immediately, but provider logout has not resolved yet!
      fireEvent.click(view.getByRole("button", { name: "Switch account" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      expect(view.getByText("Signing out…")).toBeTruthy();
      expect(view.queryByTestId("inline-auth-wrapper")).toBeNull();

      // Once provider logout settles, the unified embedded Sign in / Create account panel mounts.
      await act(async () => {
        resolveProviderLogout();
        await Promise.resolve();
      });
      await waitFor(() => {
        const inline = view.getByTestId("inline-auth-wrapper");
        expect(inline.getAttribute("data-presentation")).toBe("inline");
        expect(inline.getAttribute("data-surface")).toBe("embedded");
      });
      expect(view.getByText(/Sign in or create a free House account/)).toBeTruthy();
      expect(view.getByText("Local MCP Client")).toBeTruthy();
      expect(inspectCalls.length).toBe(1);
    });

    test("keeps OAuth onboarding copy accurate when MANAGED_AUTH_MODE is existing-only", () => {
      const view = render(
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig({ MANAGED_AUTH_MODE: "existing-only" })}>
          <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: false, account: null })}>
            <McpOAuthAuthorizeClient />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>,
      );

      expect(view.getByText(/Sign in to your House account or continue with Privy to connect/)).toBeTruthy();
      expect(view.queryByText(/create a free House account/i)).toBeNull();
      expect(view.getByRole("status").textContent).toContain("New email/password sign-ups are temporarily paused");
    });

    test("handles confirmed Farcaster Mini App and failed host detection cleanly in OAuth flow", async () => {
      let quickAuthCalls = 0;
      let retryDetectionCalls = 0;

      const confirmedMiniApp: MiniAppState = {
        status: "miniapp",
        isMiniApp: true,
        modeHint: true,
        suppressWebsiteAuthChrome: true,
        contextUser: { fid: 99, username: "miniuser" },
        error: null,
        markReady: async () => undefined,
        retryDetection: () => { retryDetectionCalls += 1; },
      };

      // 1. Authenticated confirmed Mini App hides Sign out / Switch account controls.
      const view = render(
        <MiniAppContext.Provider value={confirmedMiniApp}>
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: true, account: sampleUser1 })}>
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>
        </MiniAppContext.Provider>,
      );

      await waitFor(() => {
        expect(view.getByRole("button", { name: "Approve" })).toBeTruthy();
      });
      expect(view.queryByRole("button", { name: "Sign out" })).toBeNull();
      expect(view.queryByRole("button", { name: "Switch account" })).toBeNull();
      expect(view.getByText("Review your selected permissions before approving.")).toBeTruthy();

      // 2. Signed-out confirmed Mini App exposes recoverable Quick Auth retry (fail -> succeed).
      view.rerender(
        <MiniAppContext.Provider value={confirmedMiniApp}>
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider
              value={makeAuthState({
                authenticated: false,
                account: null,
                runFarcasterMiniAppLogin: async () => {
                  quickAuthCalls += 1;
                  return quickAuthCalls === 1 ? "failed" : "authenticated";
                },
              })}
            >
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>
        </MiniAppContext.Provider>,
      );

      expect(view.queryByTestId("inline-auth-wrapper")).toBeNull();
      expect(view.queryByText(/Privy/i)).toBeNull();
      expect(view.getByText(/Farcaster House account/)).toBeTruthy();
      fireEvent.click(view.getByRole("button", { name: "Continue with Farcaster" }));
      await waitFor(() => {
        expect(quickAuthCalls).toBe(1);
        expect(view.getByRole("alert").textContent).toContain("Could not finish Farcaster sign-in");
      });
      fireEvent.click(view.getByRole("button", { name: "Continue with Farcaster" }));
      await waitFor(() => {
        expect(quickAuthCalls).toBe(2);
        expect(view.queryByRole("alert")).toBeNull();
      });

      // 3. Rejected Farcaster host detection (status: "error") shows recoverable error + retry instead of infinite connecting.
      const failedDetectionMiniApp: MiniAppState = {
        status: "error",
        isMiniApp: false,
        modeHint: true,
        suppressWebsiteAuthChrome: true,
        contextUser: null,
        error: "Mini App host detection timed out",
        markReady: async () => undefined,
        retryDetection: () => { retryDetectionCalls += 1; },
      };

      view.rerender(
        <MiniAppContext.Provider value={failedDetectionMiniApp}>
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: false, account: null })}>
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>
        </MiniAppContext.Provider>,
      );

      expect(view.queryByTestId("inline-auth-wrapper")).toBeNull();
      expect(view.queryByText("Connecting with Farcaster…")).toBeNull();
      expect(view.queryByText(/Privy/i)).toBeNull();
      expect(view.getByText(/Farcaster House account/)).toBeTruthy();
      expect(view.getByRole("alert").textContent).toContain("Mini App host detection timed out");
      fireEvent.click(view.getByRole("button", { name: "Retry Farcaster connection" }));
      expect(retryDetectionCalls).toBe(1);
    });

    test("leaves Signing out cleanly when the same account session is restored before OAuth provider logout settles", async () => {
      let resolveLogout!: () => void;
      const logoutDone = new Promise<void>((resolve) => { resolveLogout = resolve; });

      function RestoredSessionOAuthHarness() {
        const [authenticated, setAuthenticated] = useState(true);
        const [account, setAccount] = useState<AuthMe | null>(sampleUser1);
        return (
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider
              value={makeAuthState({
                authenticated,
                account,
                logout: async () => {
                  setAuthenticated(false);
                  setAccount(null);
                  await Promise.resolve();
                  setAuthenticated(true);
                  setAccount(sampleUser1);
                  await logoutDone;
                },
              })}
            >
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>
        );
      }

      const view = render(<RestoredSessionOAuthHarness />);
      await waitFor(() => {
        expect(view.getByRole("button", { name: "Approve" })).toBeTruthy();
      });

      fireEvent.click(view.getByRole("button", { name: "Switch account" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(view.getByText("Signing out…")).toBeTruthy();

      await act(async () => {
        resolveLogout();
        await logoutDone;
      });
      await waitFor(() => {
        expect(view.getByRole("button", { name: "Approve" })).toBeTruthy();
      });
    });

    test("exits Signing out cleanly when auth:session-cleared and same-account restoration occur within one batched update before logout resolves", async () => {
      let resolveLogout!: () => void;
      const logoutDone = new Promise<void>((resolve) => { resolveLogout = resolve; });

      function BatchedRestoredOAuthHarness() {
        const [authenticated, setAuthenticated] = useState(true);
        const [account, setAccount] = useState<AuthMe | null>(sampleUser1);
        return (
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider
              value={makeAuthState({
                authenticated,
                account,
                logout: async () => {
                  // Dispatch auth:session-cleared and restore the same account in a single React batch
                  // so the effect never renders an intermediate authenticated=false frame.
                  window.dispatchEvent(new CustomEvent("auth:session-cleared"));
                  setAuthenticated(false);
                  setAccount(null);
                  setAuthenticated(true);
                  setAccount(sampleUser1);
                  await logoutDone;
                },
              })}
            >
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>
        );
      }

      const view = render(<BatchedRestoredOAuthHarness />);
      await waitFor(() => {
        expect(view.getByRole("button", { name: "Approve" })).toBeTruthy();
      });

      fireEvent.click(view.getByRole("button", { name: "Switch account" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(view.getByText("Signing out…")).toBeTruthy();

      await act(async () => {
        resolveLogout();
        await logoutDone;
      });
      await waitFor(() => {
        expect(view.queryByText("Signing out…")).toBeNull();
        expect(view.getByRole("button", { name: "Approve" })).toBeTruthy();
      });
    });

    test("enforces typed wake-retry eligibility across all 4 OAuth decisions, retry exhaustion, retryable: false, and backoff abort (WEB-4)", async () => {
      const request = {
        response_type: "code" as const,
        client_id: originalOAuthParams.client_id,
        redirect_uri: originalOAuthParams.redirect_uri,
        resource: originalOAuthParams.resource,
        scope: originalOAuthParams.scope,
        state: originalOAuthParams.state,
        code_challenge: originalOAuthParams.code_challenge,
        code_challenge_method: "S256" as const,
      };

      // 1. decision: "inspect" retries on retryable 503 database_waking and succeeds
      let attempts = 0;
      globalThis.fetch = (async () => {
        attempts += 1;
        if (attempts === 1) return wakingResponse("0", true);
        return new Response(JSON.stringify(multiScopePreview), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;
      const recovered = await authorizeMcpOAuth(request, "inspect");
      expect("grantableScopes" in recovered).toBe(true);
      expect(attempts).toBe(2);

      // 2. decision: "inspect" exhausts MAX_DATABASE_WAKE_RETRIES (3 total attempts) and throws ApiError(503)
      attempts = 0;
      globalThis.fetch = (async () => {
        attempts += 1;
        return wakingResponse("0", true);
      }) as unknown as typeof fetch;
      await expect(authorizeMcpOAuth(request, "inspect")).rejects.toBeInstanceOf(ApiError);
      expect(attempts).toBe(3);

      // 3. decision: "inspect" does NOT retry when retryable: false
      attempts = 0;
      globalThis.fetch = (async () => {
        attempts += 1;
        return wakingResponse("0", false);
      }) as unknown as typeof fetch;
      await expect(authorizeMcpOAuth(request, "inspect")).rejects.toBeInstanceOf(ApiError);
      expect(attempts).toBe(1);

      // 4. decision: "inspect" aborts cleanly during retry backoff without issuing another fetch
      attempts = 0;
      const controller = new AbortController();
      globalThis.fetch = (async () => {
        attempts += 1;
        setTimeout(() => controller.abort(), 15);
        return wakingResponse("1", true);
      }) as unknown as typeof fetch;
      await expect(
        authorizeMcpOAuth(request, "inspect", undefined, { signal: controller.signal }),
      ).rejects.toThrow();
      expect(attempts).toBe(1);

      // 5. Mutating decisions ("approve", "deny", "cancel") NEVER auto-retry on 503 database_waking!
      for (const decision of ["approve", "deny", "cancel"] as const) {
        attempts = 0;
        globalThis.fetch = (async () => {
          attempts += 1;
          return wakingResponse("0", true);
        }) as unknown as typeof fetch;
        await expect(
          authorizeMcpOAuth(
            request,
            decision,
            decision === "approve" ? ["agents:read"] : undefined,
          ),
        ).rejects.toBeInstanceOf(ApiError);
        expect(attempts).toBe(1);
      }
    });

    test("shows only House profile details in OAuth connection panels and hides wallet (including tooltips) for email, Privy-email, Farcaster, and named wallet-only accounts", async () => {
      const embeddedWallet = "0x1111111111111111111111111111111111111111";
      const externalLoginWallet = "0x2222222222222222222222222222222222222222";
      const assertNoWalletTitles = (container: HTMLElement) => {
        const titles = Array.from(container.querySelectorAll("[title]"))
          .map((element) => element.getAttribute("title") ?? "");
        for (const title of titles) {
          expect(title).not.toMatch(/0x[0-9a-f]{4,}/i);
          expect(title).not.toMatch(/wallet/i);
        }
      };
      const renderForAccount = (account: AuthMe, miniApp?: MiniAppState) => {
        const tree = (
          <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
            <InfluenceAuthContext.Provider value={makeAuthState({ account })}>
              <McpOAuthAuthorizeClient />
            </InfluenceAuthContext.Provider>
          </RuntimeConfigProvider>
        );
        return render(
          miniApp ? <MiniAppContext.Provider value={miniApp}>{tree}</MiniAppContext.Provider> : tree,
        );
      };

      // 1. Standard email/password account (no wallet): never shows "Wallet", "No wallet", or wallet tooltips.
      const emailView = renderForAccount({
        ...sampleUser1,
        walletAddress: null,
        walletOnlyConnection: false,
        walletOnlyLoginAddress: null,
      });
      await waitFor(() => {
        expect(emailView.getByRole("button", { name: "Approve" })).toBeTruthy();
      });
      expect(emailView.getAllByText("Flick").length).toBeGreaterThanOrEqual(1);
      expect(emailView.getAllByText("@flick").length).toBeGreaterThanOrEqual(1);
      expect(emailView.container.textContent).not.toMatch(/wallet/i);
      assertNoWalletTitles(emailView.container);

      // 2. Privy user WITH connected email and an embedded wallet: never shows wallet or tooltip even when unnamed.
      cleanup();
      const privyEmailView = renderForAccount({
        ...sampleUser1,
        displayName: "Anonymous",
        handle: null,
        walletAddress: embeddedWallet,
        loginMethods: { privy: true, emailPassword: false, farcaster: false },
        walletOnlyConnection: false,
        walletOnlyLoginAddress: null,
      });
      await waitFor(() => {
        expect(privyEmailView.getByRole("button", { name: "Approve" })).toBeTruthy();
      });
      expect(privyEmailView.getAllByText("Your House account").length).toBeGreaterThanOrEqual(1);
      expect(privyEmailView.container.textContent).not.toMatch(/wallet/i);
      expect(privyEmailView.container.textContent).not.toContain("0x1111");
      assertNoWalletTitles(privyEmailView.container);

      // 3. Farcaster Mini App user with attached primary EOA: never shows wallet or tooltip even when unnamed.
      cleanup();
      const farcasterMiniApp: MiniAppState = {
        status: "miniapp",
        isMiniApp: true,
        modeHint: true,
        suppressWebsiteAuthChrome: true,
        contextUser: { fid: 99, username: "miniuser" },
        error: null,
        markReady: async () => undefined,
      };
      const farcasterView = renderForAccount({
        ...sampleUser1,
        displayName: "Anonymous",
        handle: null,
        walletAddress: embeddedWallet,
        loginMethods: { privy: false, emailPassword: false, farcaster: true },
        walletOnlyConnection: false,
        walletOnlyLoginAddress: null,
      }, farcasterMiniApp);
      await waitFor(() => {
        expect(farcasterView.getByRole("button", { name: "Approve" })).toBeTruthy();
      });
      expect(farcasterView.getAllByText("Your House account").length).toBeGreaterThanOrEqual(1);
      expect(farcasterView.container.textContent).not.toMatch(/wallet/i);
      expect(farcasterView.container.textContent).not.toContain("0x1111");
      assertNoWalletTitles(farcasterView.container);

      // 4. Privy wallet-only user who HAS set a House profile: shows only House profile name/handle, never wallet or tooltip.
      cleanup();
      const namedWalletOnlyView = renderForAccount({
        ...sampleUser1,
        displayName: "Flick",
        handle: "flick",
        walletAddress: embeddedWallet,
        loginMethods: { privy: true, emailPassword: false, farcaster: false },
        walletOnlyConnection: true,
        walletOnlyLoginAddress: externalLoginWallet,
      });
      await waitFor(() => {
        expect(namedWalletOnlyView.getByRole("button", { name: "Approve" })).toBeTruthy();
      });
      expect(namedWalletOnlyView.getAllByText("Flick").length).toBeGreaterThanOrEqual(1);
      expect(namedWalletOnlyView.getAllByText("@flick").length).toBeGreaterThanOrEqual(1);
      expect(namedWalletOnlyView.container.textContent).not.toMatch(/wallet/i);
      expect(namedWalletOnlyView.container.textContent).not.toContain("0x1111");
      expect(namedWalletOnlyView.container.textContent).not.toContain("0x2222");
      assertNoWalletTitles(namedWalletOnlyView.container);

      // 5. Privy wallet-only user with NO connected email AND no custom House profile:
      //    falls back ONLY to the verified external login wallet (never the embedded wallet) with exact full-address tooltips.
      cleanup();
      const unnamedWalletOnlyView = renderForAccount({
        ...sampleUser1,
        publicId: "a1b2c3d4-0000-4000-8000-000000000001",
        displayName: "House Guest",
        handle: "guest-a1b2c3d4",
        walletAddress: embeddedWallet,
        loginMethods: { privy: true, emailPassword: false, farcaster: false },
        walletOnlyConnection: true,
        walletOnlyLoginAddress: externalLoginWallet,
      });
      await waitFor(() => {
        expect(unnamedWalletOnlyView.getByRole("button", { name: "Approve" })).toBeTruthy();
      });
      expect(unnamedWalletOnlyView.getAllByText("0x2222…2222").length).toBe(3);
      expect(unnamedWalletOnlyView.container.textContent).not.toContain("0x1111");
      expect(unnamedWalletOnlyView.container.textContent).not.toMatch(/\bwallet\b/i);
      const walletTitles = Array.from(unnamedWalletOnlyView.container.querySelectorAll("[title]"))
        .map((element) => element.getAttribute("title"));
      expect(walletTitles).toEqual([
        externalLoginWallet,
        externalLoginWallet,
        externalLoginWallet,
      ]);
    });
  });
}
