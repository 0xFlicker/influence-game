import React, { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { ClerkInstanceContext, InitialStateProvider } from "@clerk/shared/react";
import { AuthenticationWrapper } from "../../components/authentication-wrapper";
import { OnboardingSignupGate } from "../../components/onboarding-signup-gate";
import { SignupAdmission } from "../../components/signup-admission";
import { InfluenceAuthContext, type InfluenceAuthState } from "../../hooks/use-auth";
import { RuntimeConfigProvider } from "../../lib/runtime-config";
import { markHouseWaking, resetHouseWakeForTests } from "../../lib/house-wake";

declare global {
  interface Window {
    __authLayoutFixture?: {
      openSignIn: () => void;
      openCreateAccount: () => void;
      mountFakeTurnstile: () => void;
      clearFakeTurnstile: () => void;
      markWaking: () => void;
      resetWake: () => void;
    };
  }
}

const signInSnapshot = {
  signIn: {
    reset: async () => ({ error: null }),
    password: () => new Promise(() => {}),
  },
  errors: { fields: {} },
  fetchStatus: "idle",
};

const signUpSnapshot = {
  signUp: {
    reset: async () => ({ error: null }),
    status: "missing_requirements",
    password: () => new Promise(() => {}),
    verifications: {
      sendEmailCode: async () => ({ error: null }),
      verifyEmailCode: async () => ({ error: null }),
    },
    finalize: async () => ({ error: null }),
  },
  errors: { fields: {} },
  fetchStatus: "idle",
};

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
  ready: true,
  authenticated: false,
  account: null,
  hydrationError: false,
  openSignIn() {
    window.dispatchEvent(new CustomEvent("auth:open-sign-in"));
  },
  openCreateAccount() {
    window.dispatchEvent(new CustomEvent("auth:open-create-account"));
  },
  openPrivySignIn() {},
  resetPrivyIdentity: async () => {},
  requestPrivyProof: async () => null,
  beginAuthenticationAttempt: () => ({ generation: `gen-${Date.now()}-${Math.random()}` }),
  isAuthenticationAttemptCurrent: () => true,
  cancelAuthenticationAttempt() {},
  completeAuthenticationAttempt: async (_attempt, exchange) => {
    await exchange();
    return true;
  },
  runFarcasterMiniAppLogin: async () => "failed",
  logout: async () => {},
  needsInvite: false,
  dismissInvite() {},
  submitInvite: async () => {},
  inviteError: null,
  submittingInvite: false,
};

window.__authLayoutFixture = {
  openSignIn: () => window.dispatchEvent(new CustomEvent("auth:open-sign-in")),
  openCreateAccount: () => window.dispatchEvent(new CustomEvent("auth:open-create-account")),
  mountFakeTurnstile: () => {
    const el = document.getElementById("clerk-captcha");
    if (!el) return;
    el.innerHTML = "";
    const widget = document.createElement("div");
    widget.dataset.captchaVisible = "true";
    widget.style.width = "300px";
    widget.style.height = "65px";
    widget.style.borderRadius = "6px";
    widget.style.background = "#232325";
    widget.style.border = "1px solid #444";
    widget.style.display = "flex";
    widget.style.alignItems = "center";
    widget.style.justifyContent = "space-between";
    widget.style.padding = "0 14px";
    widget.style.color = "#e5e7eb";
    widget.style.fontSize = "13px";
    widget.innerHTML = `
      <span style="display:flex;align-items:center;gap:10px;">
        <span style="width:22px;height:22px;border:2px solid #9ca3af;border-radius:3px;display:inline-block;"></span>
        <span>Verify you are human</span>
      </span>
      <span style="font-size:10px;color:#f59e0b;font-weight:700;text-align:right;line-height:1.2;">CLOUDFLARE<br/><span style="color:#9ca3af;font-weight:400;">Turnstile</span></span>
    `;
    el.appendChild(widget);
  },
  clearFakeTurnstile: () => {
    const el = document.getElementById("clerk-captcha");
    if (el) el.innerHTML = "";
  },
  markWaking: () => markHouseWaking(),
  resetWake: () => resetHouseWakeForTests(),
};

function App() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get("mode") ?? "modal-signin";

  useEffect(() => {
    if (mode === "modal-signup") {
      window.dispatchEvent(new CustomEvent("auth:open-create-account"));
    } else if (mode === "modal-signin") {
      window.dispatchEvent(new CustomEvent("auth:open-sign-in"));
    }
  }, [mode]);

  return (
    <RuntimeConfigProvider
      initialConfig={{
        API_URL: "http://localhost:3001",
        WS_URL: "ws://localhost:3001",
        MANAGED_AUTH_MODE: "full",
        CLERK_PUBLISHABLE_KEY: "pk_test_fixture",
        TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
        PRIVY_APP_ID: "",
        MCP_OAUTH_RESOURCE_URI: "",
        ADMIN_ADDRESS: "",
        EPHEMERAL: false,
        EPHEMERAL_PR: "",
      }}
    >
      <ClerkInstanceContext.Provider value={{ value: clerk } as unknown as React.ContextType<typeof ClerkInstanceContext>}>
        <InitialStateProvider initialState={undefined}>
          <InfluenceAuthContext.Provider value={auth}>
            <SignupAdmission>
              {mode === "onboarding" ? (
                <div className="min-h-screen bg-[#050508]">
                  <header className="flex h-[56px] items-center border-b border-white/10 bg-[#08070d]/90 px-4 text-xs uppercase tracking-[0.2em] text-amber-200/80">
                    The House
                  </header>
                  <OnboardingSignupGate
                    characterName="Vesper Vale"
                    archetypeLabel="The Velvet Strategist"
                    visualPrepassStatus="ready"
                    onBackToLook={() => {}}
                    onComplete={() => {}}
                  />
                </div>
              ) : (
                <div className="min-h-screen bg-[#050508]">
                  <AuthenticationWrapper managedAuthMode="full" />
                </div>
              )}
            </SignupAdmission>
          </InfluenceAuthContext.Provider>
        </InitialStateProvider>
      </ClerkInstanceContext.Provider>
    </RuntimeConfigProvider>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
