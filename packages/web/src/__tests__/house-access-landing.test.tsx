import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useState } from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { AuthGate } from "../components/auth-gate";
import { AdminGate } from "../components/admin-gate";
import { AuthenticationRoute } from "../components/authentication-route";
import { AuthenticationWrapper } from "../components/authentication-wrapper";
import { MiniAppContext, type MiniAppState } from "../components/farcaster-miniapp-provider";
import { PermissionPageGate } from "../components/permission-page-gate";
import { QueueSection } from "../app/games/free/free-game-content";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { RuntimeConfigProvider, type PublicRuntimeConfig } from "../lib/runtime-config";
import type { AuthMe } from "../lib/api";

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

const playerUser: AuthMe = {
  id: "user-player",
  publicId: "pub-player",
  handle: "playerone",
  walletAddress: null,
  displayName: "Player One",
  publicIdentityOnboarding: { state: "complete", diagnosticCode: null },
  isAdmin: false,
  roles: ["player"],
  permissions: ["join_game"],
  loginMethods: { privy: false, emailPassword: true, farcaster: false },
  legal: {
    termsVersion: "2026-11-12",
    privacyVersion: "2026-12-11",
    accepted: true,
    acceptedAt: "2026-12-11T00:00:00.000Z",
  },
};

const moderatorUser: AuthMe = {
  ...playerUser,
  id: "user-mod",
  publicId: "pub-mod",
  handle: "housemod",
  displayName: "House Moderator",
  roles: ["player", "moderator"],
  permissions: ["join_game", "review_agent_content"],
};

const adminRecoveryUser: AuthMe = {
  ...playerUser,
  id: "user-admin",
  publicId: "pub-admin",
  handle: "houseadmin",
  displayName: "House Admin",
  isAdmin: true,
  roles: ["player", "admin"],
  permissions: ["join_game", "review_agent_content", "undo_moderation", "view_admin"],
};

const confirmedMiniAppState: MiniAppState = {
  status: "miniapp",
  isMiniApp: true,
  modeHint: true,
  suppressWebsiteAuthChrome: true,
  contextUser: { fid: 42, username: "miniplayer" },
  error: null,
  markReady: async () => undefined,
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
    ...overrides,
  };
}

describe("House access landing, onboarding gates, and account switching", () => {
  let dom: InstanceType<typeof Window>;

  beforeEach(() => {
    dom = new Window({ url: "https://thehouse.game/games/new" });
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

  test("PermissionPageGate offers both Create a free account and Sign in on /games/new when logged out", () => {
    let signInClicks = 0;
    let createClicks = 0;

    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({
            openSignIn: () => { signInClicks += 1; },
            openCreateAccount: () => { createClicks += 1; },
          })}
        >
          <PermissionPageGate
            permission="create_game"
            accessPreset="create_game"
            deniedTitle="Game-operator access required."
            deniedMessage="Hosting custom matches requires the Game Operator role."
          >
            <p>Create Game Form</p>
          </PermissionPageGate>
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.getByRole("heading", { name: "Stage a game inside The House." })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: /Create a free account/ }));
    fireEvent.click(view.getByRole("button", { name: "Sign in" }));
    expect(createClicks).toBe(1);
    expect(signInClicks).toBe(1);
    expect(view.getByRole("link", { name: /Try the character creator/ }).getAttribute("href")).toBe("/agents/create");
    expect(view.getByRole("link", { name: /Watch games/ }).getAttribute("href")).toBe("/games");
  });

  test("PermissionPageGate lets signed-in users without permission switch accounts", async () => {
    const calls: string[] = [];

    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({
            authenticated: true,
            account: playerUser,
            logout: async () => { calls.push("logout"); },
            openSignIn: () => { calls.push("openSignIn"); },
          })}
        >
          <PermissionPageGate
            permission="create_game"
            deniedTitle="Game-operator access required."
            deniedMessage="Hosting custom matches requires the Game Operator role."
          >
            <p>Create Game Form</p>
          </PermissionPageGate>
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.getByRole("heading", { name: "Game-operator access required." })).toBeTruthy();
    expect(view.getByText("Player One")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Switch account" }));
    await waitFor(() => {
      expect(calls).toEqual(["logout", "openSignIn"]);
    });
  });

  test("PermissionPageGate enforces distinct moderation inbox and admin recovery boundaries", () => {
    const renderModerationGates = (account: AuthMe) => (
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState({ authenticated: true, account })}>
          <div>
            <PermissionPageGate
              permission="review_agent_content"
              accessPreset="moderation"
              deniedTitle="Moderator access required."
              deniedMessage="Review queues require moderator access."
            >
              <p>Moderation Inbox Content</p>
            </PermissionPageGate>
            <PermissionPageGate
              permission="undo_moderation"
              requiredPermissions={["review_agent_content", "undo_moderation"]}
              requiredRoles={["admin", "sysop"]}
              accessPreset="moderation"
              deniedTitle="Admin recovery access required."
              deniedMessage="Recovery requires admin access."
            >
              <p>Admin Recovery Content</p>
            </PermissionPageGate>
          </div>
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>
    );

    // Ordinary player is denied both with Switch account available.
    const view = render(renderModerationGates(playerUser));
    expect(view.getByRole("heading", { name: "Moderator access required." })).toBeTruthy();
    expect(view.getByRole("heading", { name: "Admin recovery access required." })).toBeTruthy();
    expect(view.queryByText("Moderation Inbox Content")).toBeNull();
    expect(view.queryByText("Admin Recovery Content")).toBeNull();

    // Moderator can access inbox, but is denied recovery.
    view.rerender(renderModerationGates(moderatorUser));
    expect(view.getByText("Moderation Inbox Content")).toBeTruthy();
    expect(view.getByRole("heading", { name: "Admin recovery access required." })).toBeTruthy();
    expect(view.queryByText("Admin Recovery Content")).toBeNull();

    // Admin with both permissions can access both.
    view.rerender(renderModerationGates(adminRecoveryUser));
    expect(view.getByText("Moderation Inbox Content")).toBeTruthy();
    expect(view.getByText("Admin Recovery Content")).toBeTruthy();
  });

  test("AuthGate renders onboarding presets with Sign up + Sign in and keeps moderation restricted", () => {
    let createClicks = 0;
    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({
            openCreateAccount: () => { createClicks += 1; },
          })}
        >
          <AuthGate preset="agents">
            <p>Agents</p>
          </AuthGate>
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.getByRole("heading", { name: "Meet the cast. Build your own." })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: /Create a free account/ }));
    expect(createClicks).toBe(1);
    expect(view.getByRole("button", { name: "Sign in" })).toBeTruthy();

    view.rerender(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState()}>
          <AuthGate preset="moderation">
            <p>Moderation</p>
          </AuthGate>
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.getByRole("heading", { name: "Moderator sign-in required." })).toBeTruthy();
    expect(view.queryByRole("button", { name: /Create a free account/ })).toBeNull();
    expect(view.getByRole("button", { name: /Sign in/ })).toBeTruthy();
  });

  test("AuthGate and QueueSection hide Create account cleanly when sign-ups are paused", () => {
    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig({ MANAGED_AUTH_MODE: "existing-only" })}>
        <InfluenceAuthContext.Provider value={makeAuthState()}>
          <div>
            <AuthGate preset="dashboard">
              <p>Dashboard</p>
            </AuthGate>
            <QueueSection
              queueStatus={null}
              agents={[]}
              authenticated={false}
              login={() => undefined}
              onJoin={async () => undefined}
              onLeave={async () => undefined}
              actionLoading={false}
              actionError={null}
            />
          </div>
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.queryByRole("button", { name: /Create a free account/ })).toBeNull();
    expect(view.queryByRole("button", { name: "Create account" })).toBeNull();
    expect(view.getByRole("status").textContent).toContain("temporarily paused");
    expect(view.getByText(/Sign in to queue your agent/)).toBeTruthy();
  });

  test("AdminGate uses the restricted operator landing and allows account switching on denied access", async () => {
    const calls: string[] = [];
    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({
            authenticated: false,
            openSignIn: () => { calls.push("openSignIn"); },
          })}
        >
          <AdminGate>
            <p>Admin</p>
          </AdminGate>
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.getByRole("heading", { name: "Operator sign-in required." })).toBeTruthy();
    expect(view.queryByRole("button", { name: /Create a free account/ })).toBeNull();

    view.rerender(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({
            authenticated: true,
            account: playerUser,
            logout: async () => { calls.push("logout"); },
            openSignIn: () => { calls.push("openSignIn"); },
          })}
        >
          <AdminGate>
            <p>Admin</p>
          </AdminGate>
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.getByRole("heading", { name: "Access denied." })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Switch account" }));
    await waitFor(() => {
      expect(calls).toEqual(["logout", "openSignIn"]);
    });
  });

  test("AuthenticationRoute supports /sign-up across full, disabled (Privy-only), and existing-only modes", async () => {
    let createCalls = 0;

    // 1. Disabled (Privy-only) mode still allows account creation and opens it automatically.
    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig({ MANAGED_AUTH_MODE: "disabled", CLERK_PUBLISHABLE_KEY: "" })}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({
            openCreateAccount: () => { createCalls += 1; },
          })}
        >
          <AuthenticationRoute intent="create_account" />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    await waitFor(() => {
      expect(createCalls).toBe(1);
    });
    expect(view.getByText(/Privy email or wallet/)).toBeTruthy();
    expect(view.getByRole("button", { name: /Create a free account/ })).toBeTruthy();

    // 2. Existing-only mode pauses sign-up cleanly and does not auto-open create_account.
    cleanup();
    createCalls = 0;
    const paused = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig({ MANAGED_AUTH_MODE: "existing-only" })}>
        <InfluenceAuthContext.Provider
          value={makeAuthState({
            openCreateAccount: () => { createCalls += 1; },
          })}
        >
          <AuthenticationRoute intent="create_account" />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(createCalls).toBe(0);
    expect(paused.queryByRole("button", { name: /Create a free account/ })).toBeNull();
    expect(paused.getByRole("button", { name: /Sign in/ })).toBeTruthy();
  });

  test("AuthenticationRoute deferred account switch waits for logout settlement and opens auth exactly once", async () => {
    let resolveLogout!: () => void;
    const logoutPromise = new Promise<void>((resolve) => { resolveLogout = resolve; });
    const events: string[] = [];

    function DeferredAuthRouteHarness() {
      const [authenticated, setAuthenticated] = useState(true);
      const [account, setAccount] = useState<AuthMe | null>(playerUser);
      return (
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider
            value={makeAuthState({
              authenticated,
              account,
              openSignIn: () => { events.push("openSignIn"); },
              logout: async () => {
                events.push("logout:start");
                // Clear authenticated synchronously before provider logout settles.
                setAuthenticated(false);
                setAccount(null);
                await logoutPromise;
                events.push("logout:settled");
              },
            })}
          >
            <AuthenticationRoute intent="sign_in" />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>
      );
    }

    const view = render(<DeferredAuthRouteHarness />);
    expect(view.getByRole("heading", { name: "You’re already inside The House." })).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Switch account" }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    // Must stay in "Signing out…" and NOT call openSignIn before logout settles!
    expect(view.getByRole("heading", { name: "Signing out…" })).toBeTruthy();
    expect(events).toEqual(["logout:start"]);

    await act(async () => {
      resolveLogout();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(events).toEqual(["logout:start", "logout:settled", "openSignIn"]);
    });
  });

  test("confirmed Farcaster Mini App hides website Switch account and offers recoverable Quick Auth retry when signed out", async () => {
    let quickAuthAttempts = 0;

    // 1. Authenticated Mini App user on /sign-in does not see Switch account.
    const view = render(
      <MiniAppContext.Provider value={confirmedMiniAppState}>
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider
            value={makeAuthState({
              authenticated: true,
              account: playerUser,
            })}
          >
            <AuthenticationRoute intent="sign_in" />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>
      </MiniAppContext.Provider>,
    );

    expect(view.queryByRole("button", { name: "Switch account" })).toBeNull();
    expect(view.getByText(/Farcaster session is active/)).toBeTruthy();

    // 2. Unauthenticated Mini App user on AuthGate gets a recoverable Farcaster button + error feedback.
    view.rerender(
      <MiniAppContext.Provider value={confirmedMiniAppState}>
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
          <InfluenceAuthContext.Provider
            value={makeAuthState({
              authenticated: false,
              account: null,
              runFarcasterMiniAppLogin: async () => {
                quickAuthAttempts += 1;
                return "failed";
              },
            })}
          >
            <AuthGate preset="dashboard">
              <p>Dashboard</p>
            </AuthGate>
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>
      </MiniAppContext.Provider>,
    );

    expect(view.queryByRole("button", { name: /Create a free account/ })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Continue with Farcaster" }));
    await waitFor(() => {
      expect(quickAuthAttempts).toBe(1);
      expect(view.getByRole("alert").textContent).toContain("Could not finish Farcaster sign-in");
    });
  });

  test("AuthenticationWrapper in disabled (Privy-only) mode gates create_account on availability and legal consent", async () => {
    const originalFetch = globalThis.fetch;
    const privyRequests: unknown[] = [];
    let availabilityResponse = { available: true, rate: 1, nextAvailableAt: null as string | null };

    globalThis.fetch = (async () =>
      new Response(JSON.stringify(availabilityResponse), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    try {
      const view = render(
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig({ MANAGED_AUTH_MODE: "disabled", CLERK_PUBLISHABLE_KEY: "" })}>
          <InfluenceAuthContext.Provider
            value={makeAuthState({
              openPrivySignIn: (_onSettled, request) => {
                privyRequests.push(request);
              },
            })}
          >
            <AuthenticationWrapper
              managedAuthMode="disabled"
              presentation="inline"
              initialIntent="create_account"
            />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>,
      );

      await waitFor(() => {
        expect(view.getByRole("button", { name: "Continue with Privy" })).toBeTruthy();
      });

      const continueButton = view.getByRole("button", { name: "Continue with Privy" }) as HTMLButtonElement;
      expect(continueButton.disabled).toBe(true);
      fireEvent.click(view.getByRole("checkbox"));
      expect(continueButton.disabled).toBe(false);
      fireEvent.click(continueButton);
      expect(privyRequests).toEqual([
        expect.objectContaining({ intent: "create_account" }),
      ]);

      // When signups are full, Privy-only create_account respects SignupAvailabilityGate.
      cleanup();
      availabilityResponse = {
        available: false,
        rate: 0,
        nextAvailableAt: new Date(Date.now() + 3_600_000).toISOString(),
      };
      const full = render(
        <RuntimeConfigProvider initialConfig={makeRuntimeConfig({ MANAGED_AUTH_MODE: "disabled", CLERK_PUBLISHABLE_KEY: "" })}>
          <InfluenceAuthContext.Provider value={makeAuthState()}>
            <AuthenticationWrapper
              managedAuthMode="disabled"
              presentation="inline"
              initialIntent="create_account"
            />
          </InfluenceAuthContext.Provider>
        </RuntimeConfigProvider>,
      );

      await waitFor(() => {
        expect(full.getByRole("status").textContent).toContain("Signups are full.");
      });
      expect(full.queryByRole("button", { name: "Continue with Privy" })).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
