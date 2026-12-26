"use client";

import { SignupAdmission } from "@/components/signup-admission";
import { ProductAnalytics } from "@/components/product-analytics";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { ClerkProvider, useClerk } from "@clerk/react";
import { usePathname } from "next/navigation";
import { AuthenticationWrapper } from "@/components/authentication-wrapper";
import { isLayeredAuthE2EAdapterEnabled } from "@/lib/e2e-layered-auth";
import {
  RuntimeConfigProvider,
  useRuntimeConfig,
  type PublicRuntimeConfig,
} from "@/lib/runtime-config";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  getAuthToken,
  type AuthenticatedPublicIdentity,
} from "@/lib/api";
import { InfluenceAuthProvider, useAuth } from "@/hooks/use-auth";
import { signOutClerkInPlace } from "@/lib/clerk-sign-out";
import { isE2EMode } from "@/lib/wallet-adapter";
import { InviteCodeModal } from "@/components/invite-code-modal";
import { PublicIdentityOnboarding } from "@/components/public-identity-onboarding";
import { LegalAcceptancePrompt } from "@/components/legal-acceptance-prompt";
import {
  classifyAuthenticatedIdentityPayload,
  identityDismissalKey,
  identityPromptDecision,
  currentIdentitySavePublicId,
} from "@/components/public-identity-onboarding-model";
import { MiniAppProvider } from "@/components/farcaster-miniapp-provider";
import { FarcasterMiniAppAuthBootstrap } from "@/components/farcaster-miniapp-auth-bootstrap";
import { HouseNextActionProvider } from "@/components/cta/house-next-action-provider";
import { HouseNextActionDock } from "@/components/cta/house-next-action-ui";
import { CreatorBarTransitionProvider } from "@/components/creator-bar-transition";

const queryClient = new QueryClient();

// ---------------------------------------------------------------------------
// E2E auth context — signals e2e mode to auth gates
// ---------------------------------------------------------------------------

interface E2EAuthState {
  isE2E: boolean;
  authenticated: boolean;
  ready: boolean;
}

const E2EAuthContext = createContext<E2EAuthState>({
  isE2E: false,
  authenticated: false,
  ready: false,
});

export function useE2EAuth(): E2EAuthState {
  return useContext(E2EAuthContext);
}

function subscribeToE2EMode(): () => void {
  return () => {};
}

function useIsE2EMode(): boolean {
  const configured = process.env.NODE_ENV !== "production"
    && process.env.NEXT_PUBLIC_E2E_AUTH === "true";
  return useSyncExternalStore(
    subscribeToE2EMode,
    () => configured || isE2EMode(),
    () => configured,
  );
}

// ---------------------------------------------------------------------------
// Invite code context — prompts new users for invite code
// ---------------------------------------------------------------------------

interface InviteState {
  needsInvite: boolean;
  dismissInvite: () => void;
  submitInvite: (code: string) => Promise<void>;
  inviteError: string | null;
  submitting: boolean;
  logout: () => Promise<void>;
}

const InviteContext = createContext<InviteState>({
  needsInvite: false,
  dismissInvite: () => {},
  submitInvite: async () => {},
  inviteError: null,
  submitting: false,
  logout: async () => {},
});

export function useInvite(): InviteState {
  return useContext(InviteContext);
}

const PublicIdentityContext = createContext<AuthenticatedPublicIdentity | null>(null);

export function useAuthenticatedPublicIdentity(): AuthenticatedPublicIdentity | null {
  return useContext(PublicIdentityContext);
}

// ---------------------------------------------------------------------------
// AuthExperience — Influence-session-owned onboarding
// ---------------------------------------------------------------------------

function AuthExperience({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const {
    authenticated,
    account,
    needsInvite,
    dismissInvite,
    submitInvite,
    inviteError,
    submittingInvite,
    logout,
  } = useAuth();
  const [identity, setIdentity] = useState<AuthenticatedPublicIdentity | null>(null);
  const [identityDismissed, setIdentityDismissed] = useState(false);
  const [explicitDeferrableIdentityOpen, setExplicitDeferrableIdentityOpen] = useState(false);
  const [legalAcceptanceOverridePublicId, setLegalAcceptanceOverridePublicId] =
    useState<string | null>(null);
  const identityPublicIdRef = useRef<string | null>(null);
  const identityRef = useRef<AuthenticatedPublicIdentity | null>(null);
  const identityDismissedRef = useRef(false);
  const signedIn = authenticated;
  const signedInRef = useRef(signedIn);

  useLayoutEffect(() => {
    signedInRef.current = signedIn;
    identityRef.current = identity;
    identityDismissedRef.current = identityDismissed;
  }, [identity, identityDismissed, signedIn]);

  const syncIdentity = useCallback((value: unknown, resolved = value != null) => {
    const payload = resolved
      ? classifyAuthenticatedIdentityPayload(value)
      : { kind: "invalid" as const };
    const next = payload.kind === "current" ? payload.identity : null;
    const previousPublicId = identityPublicIdRef.current;
    const nextPublicId = next?.publicId ?? null;

    if (previousPublicId && previousPublicId !== nextPublicId) {
      sessionStorage.removeItem(identityDismissalKey(previousPublicId));
    }
    if (previousPublicId && nextPublicId && previousPublicId !== nextPublicId) {
      sessionStorage.removeItem(identityDismissalKey(nextPublicId));
    }

    identityPublicIdRef.current = nextPublicId;
    setIdentity(next);
    setExplicitDeferrableIdentityOpen(false);
    setIdentityDismissed(nextPublicId
      ? sessionStorage.getItem(identityDismissalKey(nextPublicId)) === "true"
      : false);
  }, []);

  useEffect(() => {
    if (!authenticated) {
      setLegalAcceptanceOverridePublicId(null);
      syncIdentity(null, false);
      return;
    }
    if (account) {
      syncIdentity(account, true);
    }
  }, [account, authenticated, syncIdentity]);

  useEffect(() => {
    function handleIdentityUpdated(event: Event) {
      const identity = (event as CustomEvent<AuthenticatedPublicIdentity>).detail;
      if (identity?.publicId) syncIdentity(identity, true);
    }
    function handleAgentCreated() {
      if (
        identityRef.current?.publicIdentityOnboarding.state === "deferrable"
        && !identityDismissedRef.current
      ) {
        setExplicitDeferrableIdentityOpen(true);
      }
    }
    window.addEventListener("auth:identity-updated", handleIdentityUpdated);
    window.addEventListener("house:agent-created", handleAgentCreated);
    return () => {
      window.removeEventListener("auth:identity-updated", handleIdentityUpdated);
      window.removeEventListener("house:agent-created", handleAgentCreated);
    };
  }, [syncIdentity]);

  const inviteState = useMemo<InviteState>(() => ({
    needsInvite,
    dismissInvite,
    submitInvite,
    inviteError,
    submitting: submittingInvite,
    logout,
  }), [
    needsInvite,
    dismissInvite,
    submitInvite,
    inviteError,
    submittingInvite,
    logout,
  ]);

  const promptDecision = identityPromptDecision({
    signedIn,
    needsInvite,
    identityState: identity?.publicIdentityOnboarding.state ?? null,
    dismissed: identityDismissed,
  });

  function dismissIdentityForSession() {
    if (!identity || identity.publicIdentityOnboarding.state !== "deferrable") return;
    sessionStorage.setItem(identityDismissalKey(identity.publicId), "true");
    setIdentityDismissed(true);
    setExplicitDeferrableIdentityOpen(false);
  }

  const handleIdentitySaved = useCallback((
    updatedIdentity: AuthenticatedPublicIdentity,
  ) => {
    const currentPublicId = currentIdentitySavePublicId({
      signedIn: signedInRef.current,
      currentPublicId: identityPublicIdRef.current,
      savedPublicId: updatedIdentity.publicId,
    });
    if (currentPublicId === null) return;
    syncIdentity(updatedIdentity, true);
  }, [syncIdentity]);

  const requiresLegalAcceptance = signedIn
    && account
    && !account.legal.accepted
    && pathname !== "/terms"
    && pathname !== "/privacy"
    && legalAcceptanceOverridePublicId !== account.publicId;

  if (requiresLegalAcceptance) {
    return (
      <LegalAcceptancePrompt
        onAccepted={() => setLegalAcceptanceOverridePublicId(account.publicId)}
        onLogout={logout}
      />
    );
  }

  return (
    <InviteContext.Provider value={inviteState}>
      <PublicIdentityContext.Provider value={identity}>
        <HouseNextActionProvider
          onOpenProfileOnboarding={
            identity?.publicIdentityOnboarding.state === "deferrable"
              ? () => setExplicitDeferrableIdentityOpen(true)
              : undefined
          }
        >
          <CreatorBarTransitionProvider>
            <div className="contents">
              {children}
            </div>
          </CreatorBarTransitionProvider>
          <HouseNextActionDock />
          <InviteCodeModal />
          {(promptDecision === "identity-required"
            || (explicitDeferrableIdentityOpen && identity?.publicIdentityOnboarding.state === "deferrable"))
            && identity && (
              <PublicIdentityOnboarding
                identity={identity}
                onSaved={handleIdentitySaved}
                onDismiss={dismissIdentityForSession}
              />
            )}
        </HouseNextActionProvider>
      </PublicIdentityContext.Provider>
    </InviteContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

// Dummy Privy app ID for e2e mode (Privy SDK requires a non-empty string)
const E2E_PRIVY_APP_ID = "e2e-test-privy-app-id-001";

function ClerkInfluenceAuth({
  children,
  managedAuthMode,
  privyAppId,
}: {
  children: React.ReactNode;
  managedAuthMode: "existing-only" | "full";
  privyAppId: string;
}) {
  const clerk = useClerk();
  const clerkLogout = useCallback(async () => {
    await signOutClerkInPlace(clerk);
  }, [clerk]);
  return (
    <InfluenceAuthProvider clerkLogout={clerkLogout} managedAuthEnabled privyAppId={privyAppId}>
      <><ProductAnalytics /><AuthExperience>{children}</AuthExperience></>
      <AuthenticationWrapper managedAuthMode={managedAuthMode} />
    </InfluenceAuthProvider>
  );
}

function InfluenceAuthLayer({
  children,
  managedAuthMode,
  clerkPublishableKey,
  privyAppId,
}: {
  children: React.ReactNode;
  managedAuthMode: PublicRuntimeConfig["MANAGED_AUTH_MODE"];
  clerkPublishableKey: string;
  privyAppId: string;
}) {
  if (isLayeredAuthE2EAdapterEnabled()) {
    return (
      <InfluenceAuthProvider managedAuthEnabled privyAppId={privyAppId}>
        <><ProductAnalytics /><AuthExperience>{children}</AuthExperience></>
        <AuthenticationWrapper managedAuthMode={managedAuthMode} />
      </InfluenceAuthProvider>
    );
  }
  if (managedAuthMode === "disabled") {
    return (
      <InfluenceAuthProvider managedAuthEnabled privyAppId={privyAppId}>
        <><ProductAnalytics /><AuthExperience>{children}</AuthExperience></>
        <AuthenticationWrapper managedAuthMode="disabled" />
      </InfluenceAuthProvider>
    );
  }
  return (
    <ClerkProvider publishableKey={clerkPublishableKey}>
      <ClerkInfluenceAuth managedAuthMode={managedAuthMode} privyAppId={privyAppId}>
        {children}
      </ClerkInfluenceAuth>
    </ClerkProvider>
  );
}

export function Providers({
  children,
  initialRuntimeConfig,
}: {
  children: React.ReactNode;
  initialRuntimeConfig?: PublicRuntimeConfig;
}) {
  return (
    <RuntimeConfigProvider initialConfig={initialRuntimeConfig}>
      <InnerProviders>{children}</InnerProviders>
    </RuntimeConfigProvider>
  );
}

function InnerProviders({ children }: { children: React.ReactNode }) {
  const runtimeConfig = useRuntimeConfig();
  const e2e = useIsE2EMode();

  const privyAppId = e2e
    ? E2E_PRIVY_APP_ID
    : runtimeConfig.PRIVY_APP_ID || process.env.NEXT_PUBLIC_PRIVY_APP_ID;

  const e2eAuth = useMemo<E2EAuthState>(() => {
    if (!e2e) return { isE2E: false, authenticated: false, ready: false };
    const hasToken =
      typeof window !== "undefined" && !!getAuthToken();
    return { isE2E: true, authenticated: hasToken, ready: true };
  }, [e2e]);

  return (
    <MiniAppProvider>
      <E2EAuthContext.Provider value={e2eAuth}>
        <QueryClientProvider client={queryClient}>
          <SignupAdmission>
            <InfluenceAuthLayer
              managedAuthMode={runtimeConfig.MANAGED_AUTH_MODE}
              clerkPublishableKey={runtimeConfig.CLERK_PUBLISHABLE_KEY}
              privyAppId={privyAppId ?? ""}
            >
              <FarcasterMiniAppAuthBootstrap />
              {children}
            </InfluenceAuthLayer>
          </SignupAdmission>
        </QueryClientProvider>
      </E2EAuthContext.Provider>
    </MiniAppProvider>
  );
}
