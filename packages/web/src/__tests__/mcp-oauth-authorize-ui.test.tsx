import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { RuntimeConfigProvider, type PublicRuntimeConfig } from "../lib/runtime-config";
import {
  clearAuthToken,
  DATABASE_WAKING_ERROR_CODE,
  storeAuthToken,
  type AuthMe,
  type McpOAuthAuthorizePreview,
} from "../lib/api";
import { resetHouseWakeForTests } from "../lib/house-wake";

const domKeys = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "localStorage",
  "sessionStorage",
] as const;
const savedDescriptors = new Map(
  domKeys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);

const mockSearchParams = new URLSearchParams({
  response_type: "code",
  client_id: "influence-game-mcp-local",
  redirect_uri: "http://127.0.0.1:34567/oauth/callback",
  resource: "http://127.0.0.1:3000/mcp",
  scope: "agents:read games:read producer",
  state: "state-123",
  code_challenge: "challenge-123",
  code_challenge_method: "S256",
});

mock.module("next/navigation", () => ({
  useSearchParams: () => mockSearchParams,
  usePathname: () => "/oauth/mcp/authorize",
  useRouter: () => ({ push() {}, replace() {}, prefetch() {}, back() {} }),
}));

mock.module("@/components/authentication-wrapper", () => ({
  AuthenticationWrapper: ({ presentation }: { presentation?: string }) => (
    <div data-testid="inline-auth-wrapper" data-presentation={presentation}>
      Inline Sign In Form
    </div>
  ),
}));

import { McpOAuthAuthorizeClient } from "../app/oauth/mcp/authorize/authorize-client";

const sampleUser: AuthMe = {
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

const samplePreview: McpOAuthAuthorizePreview = {
  clientId: "influence-game-mcp-local",
  redirectUri: "http://127.0.0.1:34567/oauth/callback",
  resource: "http://127.0.0.1:3000/mcp",
  scope: "agents:read",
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
  ],
  blockedScopes: [],
  defaultSelectedScopes: ["agents:read"],
  selectedScopes: ["agents:read"],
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
    account: sampleUser,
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

describe("McpOAuthAuthorizeClient activity indicator and sign-in/sign-out", () => {
  const originalFetch = globalThis.fetch;
  let dom: Window;

  beforeEach(() => {
    resetHouseWakeForTests();
    dom = new Window({ url: "http://127.0.0.1:3000/oauth/mcp/authorize" });
    for (const key of domKeys) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: key === "window" ? dom : dom[key],
      });
    }
    storeAuthToken("test-oauth-session-token");
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(samplePreview), {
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

  test("shows Sign out button when signed in and switches in-place to inline sign-in", async () => {
    let logoutCalled = 0;
    const auth = makeAuthState({
      logout: async () => {
        logoutCalled += 1;
      },
    });

    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={auth}>
          <McpOAuthAuthorizeClient />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    await waitFor(() => {
      expect(view.getByText("Approve")).toBeTruthy();
    });

    const signOutButton = view.getByRole("button", { name: "Sign out" });
    fireEvent.click(signOutButton);

    await waitFor(() => {
      expect(logoutCalled).toBe(1);
      expect(view.getByTestId("inline-auth-wrapper")).toBeTruthy();
    });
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

  test("auto-retries POST /api/oauth/mcp/authorize inspect on 503 database_waking and recovers seamlessly", async () => {
    let attempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes("/api/oauth/mcp/authorize")) {
        return new Response(JSON.stringify(makeRuntimeConfig()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      attempts += 1;
      if (attempts === 1) {
        return new Response(
          JSON.stringify({
            error: "The House is waking up.",
            code: DATABASE_WAKING_ERROR_CODE,
          }),
          {
            status: 503,
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "0",
            },
          },
        );
      }
      return new Response(JSON.stringify(samplePreview), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState()}>
          <McpOAuthAuthorizeClient />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    await waitFor(() => {
      expect(attempts).toBe(2);
      expect(view.getByText("Approve")).toBeTruthy();
    });
  });
});
