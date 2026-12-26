import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import { ClerkInstanceContext, InitialStateProvider } from "@clerk/shared/react";
import { ClerkAPIResponseError } from "@clerk/react/errors";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Window } from "happy-dom";
import type { ContextType } from "react";
import { ClerkPasswordFlow } from "../components/clerk-password-flow";
import { InfluenceAuthContext, type InfluenceAuthState } from "../hooks/use-auth";
import { setApiBase } from "../lib/api";
import {
  CLERK_SIGN_OUT_PENDING_KEY,
  clerkSignOutSessionPendingKey,
  resetClerkSignOutStateForTests,
  signOutClerkInPlace,
} from "../lib/clerk-sign-out";

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalNavigator = globalThis.navigator;
const originalFetch = globalThis.fetch;
let dom: Window;
let requests: string[];
let completed: boolean;
let current: boolean;
let accountMissing: boolean;
let getToken: () => Promise<string>;
let providerCalls: string[];
let signOutFails: boolean;

beforeEach(() => {
  dom = new Window({ url: "http://localhost/games" });
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom });
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.document });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.navigator });
  requests = [];
  providerCalls = [];
  signOutFails = false;
  completed = false;
  current = true;
  accountMissing = false;
  getToken = async () => "verified-provider-token";
  setApiBase("");
  globalThis.fetch = (async (url) => {
    requests.push(String(url));
    return accountMissing
      ? Response.json({ error: "Finish account setup", code: "ACCOUNT_CREATION_REQUIRED" }, { status: 409 })
      : Response.json({ token: "house-token", user: {} });
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  resetClerkSignOutStateForTests();
  dom.close();
  globalThis.fetch = originalFetch;
  Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  Object.defineProperty(globalThis, "document", { configurable: true, value: originalDocument });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
  setApiBase("");
});

function mountRecovery(
  newSignup = false,
  passwordErrorCode = "session_exists",
  showExistingSession = true,
  extraClientSessions: Array<{ id: string }> = [],
) {
  const session = {
    id: "session-owner",
    status: "active",
    user: { primaryEmailAddress: { emailAddress: "owner@example.test", verification: { status: "verified" } } },
    getToken: () => getToken(),
  };
  const signInSnapshot = {
    signIn: {
      reset: async () => { providerCalls.push("reset-sign-in"); return { error: null }; },
      password: async () => {
        providerCalls.push("password");
        if (passwordErrorCode === "session_exists") clerk.session = session;
        return { error: new ClerkAPIResponseError("Provider rejected request", {
      status: 400, data: [{ code: passwordErrorCode, message: "Provider rejected request" }],
    }) }; } },
    errors: { fields: {} }, fetchStatus: "idle",
  };
  // A completed signup must not force account creation before the API resolves identity.
  const signUp = {
    reset: async () => { providerCalls.push("reset-sign-up"); signUp.status = "missing_requirements"; return { error: null }; },
    status: newSignup ? "missing_requirements" : "complete",
    password: async () => ({ error: null }),
    verifications: {
      sendEmailCode: async () => ({ error: null }),
      verifyEmailCode: async () => { signUp.status = "complete"; return { error: null }; },
    },
    finalize: async () => {
      clerk.session = session;
      return { error: null };
    },
  };
  const signUpSnapshot = { signUp, errors: { fields: {} }, fetchStatus: "idle" };
  const activeSession = newSignup || !showExistingSession ? null : session;
  const clerk = {
    loaded: true,
    isSignedIn: true,
    session: activeSession,
    client: {
      sessions: [
        ...(activeSession ? [activeSession] : []),
        ...extraClientSessions,
      ],
    },
    signOut: async (
      callbackOrOptions?: (() => void | Promise<unknown>) | { sessionId?: string; redirectUrl?: string },
      maybeOptions?: { sessionId?: string; redirectUrl?: string },
    ) => {
      const hasCallback = typeof callbackOrOptions === "function";
      const options = hasCallback ? maybeOptions : callbackOrOptions;
      if (!hasCallback) {
        throw new Error("Expected no-redirect signOut callback to stay on the current page");
      }
      providerCalls.push(`sign-out:${options?.sessionId ?? ""}`);
      if (signOutFails) throw new Error("Could not switch accounts. Try again.");
      await callbackOrOptions();
      if (options?.sessionId) {
        clerk.client.sessions = clerk.client.sessions.filter((entry) => entry.id !== options.sessionId);
      } else {
        clerk.client.sessions = [];
      }
      clerk.session = clerk.client.sessions.find((entry) => entry.id === session.id)
        ? session
        : null;
      clerk.__internal_lastEmittedResources.session = clerk.session;
    },
    addListener: () => () => {},
    __internal_lastEmittedResources: { session: newSignup || !showExistingSession ? null : session },
    __internal_state: {
      signInSignal: () => signInSnapshot,
      signUpSignal: () => signUpSnapshot,
      __internal_effect: () => () => {},
    },
  };
  const auth: InfluenceAuthState = {
    ready: true, authenticated: false, account: null, hydrationError: false,
    openSignIn() {}, openCreateAccount() {}, openPrivySignIn() {},
    resetPrivyIdentity: async () => {}, requestPrivyProof: async () => null,
    beginAuthenticationAttempt: () => ({ generation: "test" }),
    isAuthenticationAttemptCurrent: () => current,
    cancelAuthenticationAttempt() { current = false; },
    completeAuthenticationAttempt: async (_attempt, exchange) => { await exchange(); return current; },
    runFarcasterMiniAppLogin: async () => "failed", logout: async () => {},
    needsInvite: false, dismissInvite() {}, submitInvite: async () => {}, inviteError: null, submittingInvite: false,
  };
  return render(
    <ClerkInstanceContext.Provider value={{ value: clerk } as unknown as ContextType<typeof ClerkInstanceContext>}>
      <InitialStateProvider initialState={undefined}>
      <InfluenceAuthContext.Provider value={auth}>
        <ClerkPasswordFlow intent={newSignup ? "create_account" : "sign_in"} initialEmail="owner@example.test" mode="full" attempt={{ generation: "test" }}
          onIntentChange={() => {}} onComplete={() => { completed = true; }} onCancel={() => {}} onContinueWithPrivy={() => {}} />
      </InfluenceAuthContext.Provider>
      </InitialStateProvider>
    </ClerkInstanceContext.Provider>,
  );
}

describe("rendered Clerk session recovery", () => {
  test("signup verifies the code, finalizes the provider session, then creates the House session", async () => {
    const view = mountRecovery(true);
    await act(async () => {
      fireEvent.change(view.getByLabelText("Password"), { target: { value: "test-password" } });
      fireEvent.click(view.getByRole("checkbox"));
    });
    await act(async () => { fireEvent.submit(view.getByRole("button", { name: "Create account" }).closest("form")!); });
    expect(view.getByRole("heading", { name: "Verify your email" })).toBeDefined();
    expect(view.container.querySelectorAll("#clerk-captcha").length).toBe(1);
    await act(async () => {
      fireEvent.change(view.getByLabelText("Verification code"), { target: { value: "123456" } });
    });
    await act(async () => { fireEvent.submit(view.getByRole("button", { name: "Verify code" }).closest("form")!); });
    expect(completed).toBeTrue();
    expect(requests).toEqual(["/api/auth/managed/create"]);
  });

  test("the production session_exists response completes login for the submitted identity", async () => {
    const view = mountRecovery(false, "session_exists", false);
    await act(async () => { fireEvent.submit(view.getByRole("button", { name: "Sign in with email" }).closest("form")!); });
    expect(completed).toBeTrue();
    expect(requests).toEqual(["/api/auth/managed/exchange"]);
  });

  test("a non-field password error clears the progress text and restores submission", async () => {
    const view = mountRecovery(false, "rate_limit_exceeded", false);
    await act(async () => { fireEvent.submit(view.getByRole("button", { name: "Sign in with email" }).closest("form")!); });
    expect(view.getByRole("alert").textContent).toBe("Provider rejected request");
    expect(view.getByRole("status").textContent).toBe("");
    expect(view.getByLabelText("Password").hasAttribute("disabled")).toBeFalse();
    expect(completed).toBeFalse();
    expect(requests).toEqual([]);
  });

  test("reload recovery exchanges a verified session without password or server action", async () => {
    const view = mountRecovery();
    expect(view.container.querySelectorAll("#clerk-captcha").length).toBe(1);
    expect(view.queryByLabelText("Email")).toBeNull();
    expect(view.queryByLabelText("Password")).toBeNull();
    expect(view.queryByRole("button", { name: "Continue with Privy" })).toBeNull();
    expect(view.getByRole("button", { name: "Use another account" })).toBeDefined();
    expect(requests).toEqual([]);
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Continue as owner@example.test" })); });
    expect(completed).toBeTrue();
    expect(requests).toEqual(["/api/auth/managed/exchange"]);
    expect(view.getByRole("status").textContent).toBe("Signed in.");
  });

  test("Use another account signs out the selected session and shows an empty form", async () => {
    const view = mountRecovery();
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Use another account" })); });
    expect(providerCalls).toEqual(["sign-out:session-owner", "reset-sign-in", "reset-sign-up"]);
    expect((view.getByLabelText("Email") as HTMLInputElement).value).toBe("");
    expect((view.getByLabelText("Password") as HTMLInputElement).value).toBe("");
    expect(view.queryByRole("button", { name: "Continue as owner@example.test" })).toBeNull();
    expect(view.getByRole("button", { name: "Continue with Privy" })).toBeDefined();
    expect(requests).toEqual([]);
  });

  test("a failed account switch keeps recovery available and displays the error", async () => {
    signOutFails = true;
    const view = mountRecovery();
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Use another account" })); });
    expect(view.getByRole("alert").textContent).toBe("Could not switch accounts. Try again.");
    expect(view.queryByLabelText("Password")).toBeNull();
    expect(view.getByRole("button", { name: "Use another account" }).hasAttribute("disabled")).toBeFalse();
    expect(providerCalls).toEqual(["sign-out:session-owner"]);
  });

  test("incomplete House logout blocks Continue as previous account and requires explicit Finish signing out cleanup", async () => {
    // Simulate Clerk load timing out during House logout before Clerk loads with the previous session.
    const slowClerk = {
      loaded: false,
      status: "loading" as const,
      on() {},
      off() {},
      signOut: async () => {},
    };
    await expect(
      signOutClerkInPlace(slowClerk, { loadTimeoutMs: 10, totalTimeoutMs: 20 }),
    ).rejects.toThrow("Clerk did not finish loading before sign-out.");

    const view = mountRecovery();
    // Previous account recovery MUST be blocked — no passwordless Continue as button!
    expect(view.queryByRole("button", { name: "Continue as owner@example.test" })).toBeNull();
    expect(view.getByRole("heading", { name: "Finish signing out" })).toBeDefined();

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Finish signing out" }));
    });
    expect(providerCalls).toEqual(["sign-out:", "reset-sign-in", "reset-sign-up"]);
    expect(view.getByLabelText("Email")).toBeDefined();
    expect(view.getByLabelText("Password")).toBeDefined();
    expect(requests).toEqual([]);
  });

  test("in-flight timed-out Clerk sign-out offers Reload page recovery, preserves persisted marker, and unlocks cleanly once settlement completes", async () => {
    let resolveSlowSignOut!: () => void;
    const slowDone = new Promise<void>((resolve) => {
      resolveSlowSignOut = resolve;
    });
    const slowClerk = {
      loaded: true,
      status: "ready" as const,
      session: { id: "session-owner" },
      signOut: async (cb?: () => void | Promise<unknown>) => {
        await slowDone;
        await cb?.();
        slowClerk.session = null as unknown as { id: string };
      },
    };
    await expect(
      signOutClerkInPlace(slowClerk, { loadTimeoutMs: 10, totalTimeoutMs: 15 }),
    ).rejects.toThrow("Clerk sign-out timed out.");

    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("timeout");
    const view = mountRecovery(false, "session_exists", false);
    expect(view.getByRole("heading", { name: "Sign-out is taking longer than expected" })).toBeDefined();
    expect(view.getByRole("button", { name: "Reload page" })).toBeDefined();
    expect(view.queryByRole("button", { name: "Finish signing out" })).toBeNull();
    expect(view.queryByLabelText("Email")).toBeNull();
    expect(view.queryByRole("button", { name: "Continue as owner@example.test" })).toBeNull();

    await act(async () => {
      resolveSlowSignOut();
      await slowDone;
    });
    await waitFor(() => {
      expect(view.getByLabelText("Email")).toBeDefined();
      expect(view.getByLabelText("Password")).toBeDefined();
    });
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
  });

  test("persisted incomplete sign-out marker after reload still blocks Continue as previous account", async () => {
    // Simulate landing back on the page after Reload page with the persisted marker still in localStorage.
    window.localStorage.setItem(CLERK_SIGN_OUT_PENDING_KEY, "load_error");

    const view = mountRecovery();
    expect(view.queryByRole("button", { name: "Continue as owner@example.test" })).toBeNull();
    expect(view.getByRole("heading", { name: "Finish signing out" })).toBeDefined();

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Finish signing out" }));
    });
    expect(providerCalls).toEqual(["sign-out:", "reset-sign-in", "reset-sign-up"]);
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
    expect(view.getByLabelText("Email")).toBeDefined();
  });

  test("stalled Use another account switch blocks Continue as previous account, shows Reload page, and persists marker until settled", async () => {
    let resolveDeferredSignOut!: () => void;
    const deferredSignOut = new Promise<void>((resolve) => {
      resolveDeferredSignOut = resolve;
    });
    let expireSignOutTimeout: (() => void) | undefined;
    const originalSetTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
      if (typeof delay === "number" && delay >= 2_000 && delay <= 2_500) {
        expireSignOutTimeout = callback;
      }
      return originalSetTimeout(callback, delay);
    }) as typeof setTimeout);

    try {
      const session = {
        id: "session-owner",
        status: "active",
        user: { primaryEmailAddress: { emailAddress: "owner@example.test", verification: { status: "verified" } } },
        getToken: () => getToken(),
      };
      const signInSnapshot = {
        signIn: { reset: async () => ({ error: null }) },
        errors: { fields: {} },
        fetchStatus: "idle",
      };
      const signUpSnapshot = {
        signUp: { reset: async () => ({ error: null }) },
        errors: { fields: {} },
        fetchStatus: "idle",
      };
      const clerk = {
        loaded: true,
        isSignedIn: true,
        session: session as typeof session | null,
        signOut: async (callback?: () => void | Promise<unknown>) => {
          await deferredSignOut;
          await callback?.();
          clerk.session = null;
          clerk.__internal_lastEmittedResources.session = null;
        },
        addListener: () => () => {},
        __internal_lastEmittedResources: { session: session as typeof session | null },
        __internal_state: {
          signInSignal: () => signInSnapshot,
          signUpSignal: () => signUpSnapshot,
          __internal_effect: () => () => {},
        },
      };
      const auth: InfluenceAuthState = {
        ready: true, authenticated: false, account: null, hydrationError: false,
        openSignIn() {}, openCreateAccount() {}, openPrivySignIn() {},
        resetPrivyIdentity: async () => {}, requestPrivyProof: async () => null,
        beginAuthenticationAttempt: () => ({ generation: "test" }),
        isAuthenticationAttemptCurrent: () => true,
        cancelAuthenticationAttempt() {},
        completeAuthenticationAttempt: async (_attempt, exchange) => { await exchange(); return true; },
        runFarcasterMiniAppLogin: async () => "failed", logout: async () => {},
        needsInvite: false, dismissInvite() {}, submitInvite: async () => {}, inviteError: null, submittingInvite: false,
      };

      const view = render(
        <ClerkInstanceContext.Provider value={{ value: clerk } as unknown as ContextType<typeof ClerkInstanceContext>}>
          <InitialStateProvider initialState={undefined}>
            <InfluenceAuthContext.Provider value={auth}>
              <ClerkPasswordFlow
                intent="sign_in"
                initialEmail="owner@example.test"
                mode="full"
                attempt={{ generation: "test" }}
                onIntentChange={() => {}}
                onComplete={() => {}}
                onCancel={() => {}}
                onContinueWithPrivy={() => {}}
              />
            </InfluenceAuthContext.Provider>
          </InitialStateProvider>
        </ClerkInstanceContext.Provider>,
      );

      await act(async () => {
        fireEvent.click(view.getByRole("button", { name: "Use another account" }));
        await Promise.resolve();
      });
      expect(expireSignOutTimeout).toBeDefined();

      // Expire the coordinated sign-out deadline while Clerk's session-specific signOut is still hanging.
      await act(async () => {
        expireSignOutTimeout?.();
        await Promise.resolve();
      });
      timer.mockRestore();

      expect(view.getByRole("heading", { name: "Sign-out is taking longer than expected" })).toBeDefined();
      expect(view.getByRole("button", { name: "Reload page" })).toBeDefined();
      expect(view.queryByRole("button", { name: "Continue as owner@example.test" })).toBeNull();
      expect(view.queryByRole("button", { name: "Use another account" })).toBeNull();
      expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("session-owner"))).toBe("timeout");
      expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();

      // If the deferred sign-out eventually completes, both persisted marker and UI unlock cleanly.
      await act(async () => {
        resolveDeferredSignOut();
        await deferredSignOut;
      });
      await waitFor(() => {
        expect(view.getByLabelText("Email")).toBeDefined();
        expect(view.getByLabelText("Password")).toBeDefined();
      });
      expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("session-owner"))).toBeNull();
      expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBeNull();
    } finally {
      timer.mockRestore();
    }
  });

  test("reload clears a completed targeted marker when another session is active, while keeping active targeted or full-logout markers blocked", async () => {
    // 1. Targeted marker for removed session-a clears on reload when only session-owner (B) remains.
    window.localStorage.setItem(clerkSignOutSessionPendingKey("session-a"), "timeout");
    const targetedView = mountRecovery();
    await waitFor(() => {
      expect(targetedView.getByRole("button", { name: "Continue as owner@example.test" })).toBeDefined();
    });
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("session-a"))).toBeNull();
    targetedView.unmount();

    // 2. Targeted marker for still-present session-a stays blocked when session-owner (B) is active alongside session-a.
    window.localStorage.setItem(clerkSignOutSessionPendingKey("session-a"), "timeout");
    const stillPresentView = mountRecovery(false, "session_exists", true, [{ id: "session-a" }]);
    expect(stillPresentView.queryByRole("button", { name: "Continue as owner@example.test" })).toBeNull();
    expect(stillPresentView.getByRole("heading", { name: "Finish signing out" })).toBeDefined();
    expect(window.localStorage.getItem(clerkSignOutSessionPendingKey("session-a"))).toBe("timeout");
    stillPresentView.unmount();
    resetClerkSignOutStateForTests();

    // 3. Full-logout marker still blocks Continue as owner@example.test when session-owner (B) is active.
    window.localStorage.setItem(CLERK_SIGN_OUT_PENDING_KEY, "timeout");
    const fullView = mountRecovery();
    expect(fullView.queryByRole("button", { name: "Continue as owner@example.test" })).toBeNull();
    expect(fullView.getByRole("heading", { name: "Finish signing out" })).toBeDefined();
    expect(window.localStorage.getItem(CLERK_SIGN_OUT_PENDING_KEY)).toBe("timeout");
  });

  test("a verified provider identity still needs consent before creating a House account", async () => {
    accountMissing = true;
    const view = mountRecovery();
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Continue as owner@example.test" })); });
    expect(completed).toBeFalse();
    expect(requests).toEqual(["/api/auth/managed/exchange"]);
    expect(view.getByRole("button", { name: "Create account" }).hasAttribute("disabled")).toBeTrue();
    expect(view.getByRole("checkbox").hasAttribute("required")).toBeTrue();
  });

  test("stalled recovery offers reload without starting another operation", async () => {
    getToken = () => new Promise(() => {});
    let expire: (() => void) | undefined;
    const originalSetTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
      if (delay === 30_000) expire = callback;
      return originalSetTimeout(callback, delay);
    }) as typeof setTimeout);
    try {
      const view = mountRecovery();
      await act(async () => { fireEvent.click(view.getByRole("button", { name: "Continue as owner@example.test" })); });
      expect(expire).toBeDefined();
      await act(async () => { expire?.(); });
      expect(view.getByRole("button", { name: "Reload sign-in" }).hasAttribute("disabled")).toBeFalse();
      expect(view.getByRole("alert").textContent).toContain("Reload to try again");
      expect(requests).toEqual([]);
      expect(completed).toBeFalse();
    } finally {
      timer.mockRestore();
    }
  });

  test("a cancelled attempt cannot exchange a late token", async () => {
    let resolve: (token: string) => void = () => {};
    getToken = () => new Promise((done) => { resolve = done; });
    const view = mountRecovery();
    await act(async () => { fireEvent.click(view.getByRole("button", { name: "Continue as owner@example.test" })); });
    current = false;
    await act(async () => { resolve("late-token"); });
    expect(requests).toEqual([]);
    expect(completed).toBeFalse();
  });

function installObservedMutationHarness(targetWindow: Window) {
  type Entry = { target: Node; callback: MutationCallback; active: boolean };
  const entries: Entry[] = [];
  const TestMutationObserver = class {
    private readonly callback: MutationCallback;
    private readonly owned: Entry[] = [];
    constructor(callback: MutationCallback) {
      this.callback = callback;
    }
    observe(target: Node) {
      const entry: Entry = { target, callback: this.callback, active: true };
      this.owned.push(entry);
      entries.push(entry);
    }
    disconnect() {
      for (const entry of this.owned) entry.active = false;
    }
    takeRecords() {
      return [];
    }
  };
  Object.defineProperty(targetWindow, "MutationObserver", {
    configurable: true,
    value: TestMutationObserver,
  });
  return {
    entries,
    notify(target: Node) {
      for (const entry of entries) {
        if (entry.active && entry.target === target) {
          entry.callback([], {} as MutationObserver);
        }
      }
    },
  };
}

  test("replaces the compact activity indicator in-place when Clerk mounts Turnstile inside #clerk-captcha", async () => {
    const observers = installObservedMutationHarness(dom);
    let resolvePassword: ((value: { error: null }) => void) | undefined;
    const signUp = {
      reset: async () => ({ error: null }),
      status: "missing_requirements",
      password: () => new Promise<{ error: null }>((resolve) => {
        resolvePassword = resolve;
      }),
      verifications: {
        sendEmailCode: async () => ({ error: null }),
        verifyEmailCode: async () => ({ error: null }),
      },
      finalize: async () => ({ error: null }),
    };
    const signInSnapshot = { signIn: {}, errors: { fields: {} }, fetchStatus: "idle" };
    const signUpSnapshot = { signUp, errors: { fields: {} }, fetchStatus: "idle" };
    const clerk = {
      loaded: true,
      isSignedIn: false,
      session: null,
      signOut: async () => {},
      addListener: () => () => {},
      __internal_lastEmittedResources: { session: null },
      __internal_state: {
        signInSignal: () => signInSnapshot,
        signUpSignal: () => signUpSnapshot,
        __internal_effect: () => () => {},
      },
    };
    const auth: InfluenceAuthState = {
      ready: true, authenticated: false, account: null, hydrationError: false,
      openSignIn() {}, openCreateAccount() {}, openPrivySignIn() {},
      resetPrivyIdentity: async () => {}, requestPrivyProof: async () => null,
      beginAuthenticationAttempt: () => ({ generation: "test" }),
      isAuthenticationAttemptCurrent: () => true,
      cancelAuthenticationAttempt() {},
      completeAuthenticationAttempt: async (_attempt, exchange) => { await exchange(); return true; },
      runFarcasterMiniAppLogin: async () => "failed", logout: async () => {},
      needsInvite: false, dismissInvite() {}, submitInvite: async () => {}, inviteError: null, submittingInvite: false,
    };

    const view = render(
      <ClerkInstanceContext.Provider value={{ value: clerk } as unknown as ContextType<typeof ClerkInstanceContext>}>
        <InitialStateProvider initialState={undefined}>
          <InfluenceAuthContext.Provider value={auth}>
            <ClerkPasswordFlow
              intent="create_account"
              initialEmail="new@example.test"
              mode="full"
              hidePrimaryHeading
              attempt={{ generation: "test" }}
              onIntentChange={() => {}}
              onComplete={() => {}}
              onCancel={() => {}}
              onContinueWithPrivy={() => {}}
            />
          </InfluenceAuthContext.Provider>
        </InitialStateProvider>
      </ClerkInstanceContext.Provider>,
    );

    const heading = view.getByRole("heading", { name: "Create account" });
    expect(heading.className).toContain("sr-only");

    await act(async () => {
      fireEvent.change(view.getByLabelText("Password"), { target: { value: "strong-password-123" } });
      fireEvent.click(view.getByRole("checkbox"));
    });
    await act(async () => {
      fireEvent.submit(view.getByRole("button", { name: "Create account" }).closest("form")!);
    });

    const dock = view.getByTestId("auth-status-dock");
    expect(dock.getAttribute("data-captcha-visible")).toBe("false");
    expect(view.getByTestId("house-action-wake-status").getAttribute("data-compact")).toBe("true");

    const captcha = view.container.querySelector("#clerk-captcha") as HTMLDivElement;
    expect(captcha).toBeTruthy();
    await act(async () => {
      const iframe = document.createElement("iframe");
      iframe.setAttribute("height", "65");
      captcha.appendChild(iframe);
      observers.notify(captcha);
    });

    await waitFor(() => {
      expect(dock.getAttribute("data-captcha-visible")).toBe("true");
      expect(view.queryByTestId("house-action-wake-status")).toBeNull();
    });

    await act(async () => {
      captcha.innerHTML = "";
      observers.notify(captcha);
      resolvePassword?.({ error: null });
    });

    await waitFor(() => {
      expect(view.getByRole("heading", { name: "Verify your email" })).toBeDefined();
    });
    expect(view.container.querySelectorAll("#clerk-captcha").length).toBe(1);
  });

  test("rebinds captcha observers after switching away from the recovery panel", async () => {
    const observers = installObservedMutationHarness(dom);
    let resolvePassword: ((value: { error: null }) => void) | undefined;
    const session = {
      id: "session-owner",
      status: "active",
      user: { primaryEmailAddress: { emailAddress: "owner@example.test", verification: { status: "verified" } } },
      getToken: async () => "verified-provider-token",
    };
    const signIn = {
      reset: async () => ({ error: null }),
      password: () => new Promise<{ error: null }>((resolve) => {
        resolvePassword = resolve;
      }),
    };
    const signUp = {
      reset: async () => ({ error: null }),
      status: "missing_requirements",
      password: async () => ({ error: null }),
      verifications: {
        sendEmailCode: async () => ({ error: null }),
        verifyEmailCode: async () => ({ error: null }),
      },
      finalize: async () => ({ error: null }),
    };
    const signInSnapshot = { signIn, errors: { fields: {} }, fetchStatus: "idle" };
    const signUpSnapshot = { signUp, errors: { fields: {} }, fetchStatus: "idle" };
    const clerk = {
      loaded: true,
      isSignedIn: true,
      session: session as typeof session | null,
      signOut: async () => {
        clerk.session = null;
        clerk.__internal_lastEmittedResources.session = null;
      },
      addListener: () => () => {},
      __internal_lastEmittedResources: { session: session as typeof session | null },
      __internal_state: {
        signInSignal: () => signInSnapshot,
        signUpSignal: () => signUpSnapshot,
        __internal_effect: () => () => {},
      },
    };
    const auth: InfluenceAuthState = {
      ready: true, authenticated: false, account: null, hydrationError: false,
      openSignIn() {}, openCreateAccount() {}, openPrivySignIn() {},
      resetPrivyIdentity: async () => {}, requestPrivyProof: async () => null,
      beginAuthenticationAttempt: () => ({ generation: "test" }),
      isAuthenticationAttemptCurrent: () => true,
      cancelAuthenticationAttempt() {},
      completeAuthenticationAttempt: async (_attempt, exchange) => { await exchange(); return true; },
      runFarcasterMiniAppLogin: async () => "failed", logout: async () => {},
      needsInvite: false, dismissInvite() {}, submitInvite: async () => {}, inviteError: null, submittingInvite: false,
    };

    const view = render(
      <ClerkInstanceContext.Provider value={{ value: clerk } as unknown as ContextType<typeof ClerkInstanceContext>}>
        <InitialStateProvider initialState={undefined}>
          <InfluenceAuthContext.Provider value={auth}>
            <ClerkPasswordFlow
              intent="sign_in"
              initialEmail="owner@example.test"
              mode="full"
              attempt={{ generation: "test" }}
              onIntentChange={() => {}}
              onComplete={() => {}}
              onCancel={() => {}}
              onContinueWithPrivy={() => {}}
            />
          </InfluenceAuthContext.Provider>
        </InitialStateProvider>
      </ClerkInstanceContext.Provider>,
    );

    const recoveryCaptcha = view.container.querySelector("#clerk-captcha");
    expect(recoveryCaptcha).toBeTruthy();

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Use another account" }));
    });
    await waitFor(() => {
      expect(view.getByLabelText("Email")).toBeDefined();
    });

    await act(async () => {
      fireEvent.change(view.getByLabelText("Email"), { target: { value: "other@example.test" } });
      fireEvent.change(view.getByLabelText("Password"), { target: { value: "other-password-123" } });
    });
    await act(async () => {
      fireEvent.submit(view.getByRole("button", { name: "Sign in with email" }).closest("form")!);
    });

    const credentialsCaptcha = view.container.querySelector("#clerk-captcha") as HTMLDivElement;
    expect(credentialsCaptcha).toBeTruthy();
    expect(credentialsCaptcha).not.toBe(recoveryCaptcha);
    expect(observers.entries.some((entry) => entry.target === recoveryCaptcha && !entry.active)).toBeTrue();
    expect(observers.entries.some((entry) => entry.target === credentialsCaptcha && entry.active)).toBeTrue();
    expect(view.getByTestId("house-action-wake-status")).toBeDefined();

    await act(async () => {
      const iframe = document.createElement("iframe");
      iframe.setAttribute("height", "65");
      credentialsCaptcha.appendChild(iframe);
      observers.notify(credentialsCaptcha);
    });

    await waitFor(() => {
      expect(view.getByTestId("auth-status-dock").getAttribute("data-captcha-visible")).toBe("true");
      expect(view.queryByTestId("house-action-wake-status")).toBeNull();
    });

    await act(async () => {
      resolvePassword?.({ error: null });
    });
  });
});
