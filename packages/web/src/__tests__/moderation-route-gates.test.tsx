import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

// Keep `mock.module` isolated from the rest of the web test suite (WEB-6).
if (process.env.MODERATION_ROUTE_GATES_TEST !== "1") {
  test("Moderation and recovery route components enforce their authorization boundaries", async () => {
    const child = Bun.spawn([process.execPath, "test", fileURLToPath(import.meta.url)], {
      env: { ...process.env, MODERATION_ROUTE_GATES_TEST: "1" },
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
  const { act, cleanup, render } = await import("@testing-library/react");
  const { Window } = await import("happy-dom");
  const { InfluenceAuthContext } = await import("../hooks/use-auth");
  type InfluenceAuthState = import("../hooks/use-auth").InfluenceAuthState;
  const { RuntimeConfigProvider } = await import("../lib/runtime-config");
  type PublicRuntimeConfig = import("../lib/runtime-config").PublicRuntimeConfig;
  type AuthMe = import("../lib/api").AuthMe;

  mock.module("next/navigation", () => ({
    usePathname: () => "/moderation",
  }));
  mock.module("@/app/moderation/moderation-inbox", () => ({
    ModerationInbox: () => <div data-testid="moderation-inbox-workspace">Moderation Inbox Workspace</div>,
  }));
  mock.module("@/app/moderation/recovery/recovery", () => ({
    Recovery: () => <div data-testid="moderation-recovery-workspace">Moderation Recovery Workspace</div>,
  }));

  const { default: ModerationPage } = await import("../app/(site)/moderation/page");
  const { default: RecoveryPage } = await import("../app/(site)/moderation/recovery/page");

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

  const adminWithoutUndoUser: AuthMe = {
    ...playerUser,
    id: "user-admin-no-undo",
    publicId: "pub-admin-no-undo",
    handle: "adminnoundo",
    displayName: "Admin Without Undo",
    isAdmin: true,
    roles: ["player", "admin"],
    permissions: ["join_game", "review_agent_content", "view_admin"],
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

  function makeAuthState(authenticated: boolean, account: AuthMe | null): InfluenceAuthState {
    return {
      ready: true,
      authenticated,
      account,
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
    dom = new Window({ url: "https://thehouse.game/moderation" });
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

  test("ModerationPage blocks logged-out visitors and players, and admits moderators", () => {
    const loggedOut = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState(false, null)}>
          <ModerationPage />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );
    expect(loggedOut.getByRole("heading", { name: "Moderator sign-in required." })).toBeTruthy();
    expect(loggedOut.queryByTestId("moderation-inbox-workspace")).toBeNull();

    loggedOut.rerender(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState(true, playerUser)}>
          <ModerationPage />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );
    expect(loggedOut.getByRole("heading", { name: "Moderator access required." })).toBeTruthy();
    expect(loggedOut.getByRole("button", { name: "Switch account" })).toBeTruthy();
    expect(loggedOut.queryByTestId("moderation-inbox-workspace")).toBeNull();

    loggedOut.rerender(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState(true, moderatorUser)}>
          <ModerationPage />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );
    expect(loggedOut.getByTestId("moderation-inbox-workspace")).toBeTruthy();
  });

  test("RecoveryPage blocks players, moderators, and admins missing undo_moderation, and admits full admin recovery operators", () => {
    const view = render(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState(true, playerUser)}>
          <RecoveryPage />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );
    expect(view.getByRole("heading", { name: "Admin recovery access required." })).toBeTruthy();
    expect(view.getByRole("button", { name: "Switch account" })).toBeTruthy();
    expect(view.queryByTestId("moderation-recovery-workspace")).toBeNull();

    view.rerender(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState(true, moderatorUser)}>
          <RecoveryPage />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );
    expect(view.getByRole("heading", { name: "Admin recovery access required." })).toBeTruthy();
    expect(view.queryByTestId("moderation-recovery-workspace")).toBeNull();

    view.rerender(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState(true, adminWithoutUndoUser)}>
          <RecoveryPage />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );
    expect(view.getByRole("heading", { name: "Admin recovery access required." })).toBeTruthy();
    expect(view.queryByTestId("moderation-recovery-workspace")).toBeNull();

    view.rerender(
      <RuntimeConfigProvider initialConfig={makeRuntimeConfig()}>
        <InfluenceAuthContext.Provider value={makeAuthState(true, adminRecoveryUser)}>
          <RecoveryPage />
        </InfluenceAuthContext.Provider>
      </RuntimeConfigProvider>,
    );
    expect(view.getByTestId("moderation-recovery-workspace")).toBeTruthy();
  });
}
