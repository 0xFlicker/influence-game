import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import { AuthGate } from "../components/auth-gate";
import { AdminGate } from "../components/admin-gate";
import { AuthenticationRoute } from "../components/authentication-route";
import { PermissionPageGate } from "../components/permission-page-gate";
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

  test("AuthGate hides Create account cleanly when sign-ups are paused (existing-only)", () => {
    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig({ MANAGED_AUTH_MODE: "existing-only" })}>
        <InfluenceAuthContext.Provider value={makeAuthState()}>
          <AuthGate preset="dashboard">
            <p>Dashboard</p>
          </AuthGate>
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.queryByRole("button", { name: /Create a free account/ })).toBeNull();
    expect(view.getByRole("button", { name: /Sign in/ })).toBeTruthy();
    expect(view.getByRole("status").textContent).toContain("temporarily paused");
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

  test("AuthenticationRoute uses The House copy and supports switching accounts when already signed in", async () => {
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
          <AuthenticationRoute intent="sign_in" />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );

    expect(view.getByRole("heading", { name: "You’re already inside The House." })).toBeTruthy();
    expect(view.getByText("Player One")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Switch account" }));
    await waitFor(() => {
      expect(calls).toEqual(["logout", "openSignIn"]);
    });
  });
});
