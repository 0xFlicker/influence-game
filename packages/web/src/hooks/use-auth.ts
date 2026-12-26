"use client";

import {
  createContext,
  Fragment,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { usePathname } from "next/navigation";
import { AdminWalletAddressContext, usePrivyRuntime } from "./use-privy-runtime";
import {
  ApiError,
  clearAuthRefreshHint,
  clearAuthToken,
  getAuthToken,
  getMe,
  hasAuthRefreshHint,
  loginWithFarcasterToken,
  loginWithPrivyToken,
  logoutInfluenceSession,
  setAuthRefreshHint,
  singleFlightRefreshSession,
  type InfluenceSessionResult,
  type PrivyAuthenticationRequest,
  storeAuthToken,
  type AuthMe,
} from "@/lib/api";
import {
  InfluenceSessionCoordinator,
  ProviderAuthenticationSettlement,
  type AuthSessionEvent,
  type AuthSessionPersistence,
  type AuthSessionRemoteMessage,
  type AuthSessionTransport,
  type ProviderAuthenticationAttempt,
} from "@/lib/auth-session-coordinator";
import { isLayeredAuthE2EAdapterEnabled } from "@/lib/e2e-layered-auth";
import { observeAuthSession } from "@/lib/auth-switch-coordination";
import { unsubscribeCurrentBrowserPush } from "@/lib/browser-notifications";
import { currentPrivyProof } from "@/lib/privy-proof";
import type { DecodedSessionTokenClaims } from "@/lib/session-token";

const AUTH_GENERATION_KEY = "influence_auth_generation";
const AUTH_BROADCAST_KEY = "influence_auth_broadcast";
const AUTH_CHANNEL = "influence_auth";

/**
 * Public marketing and discovery routes where a locally stored, unexpired JWT
 * is sufficient to render accurate navigation chrome (including role/permission
 * links) without calling `/api/auth/me` and waking Aurora.
 */
export function isPassivePublicAuthRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return (
    pathname === "/"
    || pathname === "/season-1"
    || pathname.startsWith("/season-1/")
    || pathname === "/games"
    || pathname === "/games/public"
    || pathname === "/games/free"
    || pathname.startsWith("/games/type/")
    || pathname === "/rules"
    || pathname === "/about"
    || pathname === "/updates"
    || pathname.startsWith("/updates/")
    || pathname === "/get-mcp"
    || pathname === "/terms"
  );
}

type SessionAccountInput = Omit<AuthMe, "isAdmin"> | AuthMe;

declare global {
  interface Window {
    __INFLUENCE_E2E_AUTH__?: {
      privyToken?: string | null;
      walletProofToken?: string | null;
    };
  }
}

export interface InfluenceSessionResponse {
  token: string;
  user: SessionAccountInput;
}

export type PrivyAuthenticationOutcome =
  | { kind: "completed" }
  | { kind: "cancelled" }
  | { kind: "provider_error"; message: string }
  | { kind: "account_creation_required" }
  | { kind: "account_already_exists" }
  | { kind: "link_required"; token: string };

export function classifyPrivyLoginError(
  error: string,
): PrivyAuthenticationOutcome {
  return error === "exited_auth_flow"
    ? { kind: "cancelled" }
    : {
      kind: "provider_error",
      message: "Could not continue with Privy. Try again.",
    };
}

export interface InfluenceAuthState {
  ready: boolean;
  authenticated: boolean;
  account: AuthMe | null;
  tokenClaims?: DecodedSessionTokenClaims | null;
  ensureHydrated?: () => Promise<void>;
  hydrationError: boolean;
  openSignIn: () => void;
  openCreateAccount: () => void;
  openPrivySignIn: (
    onSettled?: (outcome: PrivyAuthenticationOutcome) => void,
    request?: PrivyAuthenticationRequest,
    onOpen?: () => void,
  ) => void;
  resetPrivyIdentity: () => Promise<void>;
  requestPrivyProof: () => Promise<string | null>;
  beginAuthenticationAttempt: () => ProviderAuthenticationAttempt;
  isAuthenticationAttemptCurrent: (
    attempt: ProviderAuthenticationAttempt,
  ) => boolean;
  cancelAuthenticationAttempt: () => void;
  completeAuthenticationAttempt: (
    attempt: ProviderAuthenticationAttempt,
    exchange: () => Promise<InfluenceSessionResponse>,
  ) => Promise<boolean>;
  /** Mini App path: Quick Auth → Influence session (invite-aware). */
  runFarcasterMiniAppLogin: () => Promise<"authenticated" | "invite" | "failed">;
  logout: () => Promise<void>;
  loggingOut?: boolean;
  /** Reads the live coordinator authentication state synchronously (safe across unmounts). */
  isAuthenticatedNow?: () => boolean;
  needsInvite: boolean;
  dismissInvite: () => void;
  submitInvite: (code: string) => Promise<void>;
  inviteError: string | null;
  submittingInvite: boolean;
}

export const InfluenceAuthContext =
  createContext<InfluenceAuthState | null>(null);

function normalizeSessionAccount(user: SessionAccountInput): AuthMe {
  if ("isAdmin" in user) return user;
  return {
    ...user,
    isAdmin:
      user.roles.includes("sysop")
      || user.roles.includes("admin")
      || user.permissions.includes("view_admin"),
  };
}

function createGeneration(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function createBrowserPersistence(): AuthSessionPersistence {
  return {
    getToken: getAuthToken,
    setToken: storeAuthToken,
    clearToken: clearAuthToken,
    getGeneration: () => {
      if (typeof window === "undefined") return "initial";
      return localStorage.getItem(AUTH_GENERATION_KEY) ?? "initial";
    },
    setGeneration: (generation) => {
      if (typeof window === "undefined") return;
      localStorage.setItem(AUTH_GENERATION_KEY, generation);
    },
    hasRefreshHint: hasAuthRefreshHint,
    setRefreshHint: setAuthRefreshHint,
    clearRefreshHint: clearAuthRefreshHint,
  };
}

function parseRemoteMessage(value: unknown): AuthSessionRemoteMessage | null {
  if (!value || typeof value !== "object") return null;
  const message = value as Partial<AuthSessionRemoteMessage>;
  if (
    typeof message.generation !== "string"
    || typeof message.sourceId !== "string"
    || (
      message.transition !== "attempt"
      && message.transition !== "logout"
      && message.transition !== "expired"
      && message.transition !== "refreshed"
    )
  ) {
    return null;
  }
  return message as AuthSessionRemoteMessage;
}

function createBrowserTransport(): AuthSessionTransport {
  let channel: BroadcastChannel | null = null;
  function ensureChannel(): BroadcastChannel | null {
    if (
      !channel
      && typeof window !== "undefined"
      && "BroadcastChannel" in window
    ) {
      channel = new BroadcastChannel(AUTH_CHANNEL);
    }
    return channel;
  }

  return {
    publish(message) {
      if (typeof window === "undefined") return;
      ensureChannel()?.postMessage(message);
      localStorage.setItem(AUTH_BROADCAST_KEY, JSON.stringify(message));
    },
    subscribe(listener) {
      if (typeof window === "undefined") return () => {};
      const subscribedChannel = ensureChannel();
      const onChannelMessage = (event: MessageEvent<unknown>) => {
        const message = parseRemoteMessage(event.data);
        if (message) listener(message);
      };
      const onStorage = (event: StorageEvent) => {
        if (event.key !== AUTH_BROADCAST_KEY || !event.newValue) return;
        try {
          const message = parseRemoteMessage(JSON.parse(event.newValue));
          if (message) listener(message);
        } catch {
          // Ignore unrelated or malformed cross-tab storage values.
        }
      };
      subscribedChannel?.addEventListener("message", onChannelMessage);
      window.addEventListener("storage", onStorage);
      return () => {
        subscribedChannel?.removeEventListener("message", onChannelMessage);
        subscribedChannel?.close();
        if (channel === subscribedChannel) channel = null;
        window.removeEventListener("storage", onStorage);
      };
    },
  };
}

function emitAuthEvent(event: AuthSessionEvent): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(event, {
      detail: event === "auth:expired" ? { coordinated: true } : undefined,
    }),
  );
}

export function InfluenceAuthProvider({
  children,
  clerkLogout,
  managedAuthEnabled = false,
  privyAppId,
}: {
  children: React.ReactNode;
  clerkLogout?: () => Promise<unknown>;
  managedAuthEnabled?: boolean;
  privyAppId: string;
}) {
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const admin = pathname === "/admin" || pathname.startsWith("/admin/");
  const { Runtime, load, onReady } = usePrivyRuntime(privyAppId);
  const [walletAddress, setWalletAddress] = useState<string>();
  const getAccessToken = useCallback(async () => (await load()).getAccessToken(), [load]);
  const privyLogout = useCallback(async () => (await load()).logout(), [load]);
  const privyLogoutRef = useRef(privyLogout);
  const clerkLogoutRef = useRef(clerkLogout);
  privyLogoutRef.current = privyLogout;
  clerkLogoutRef.current = clerkLogout;

  useEffect(() => {
    if (admin && !isLayeredAuthE2EAdapterEnabled()) {
      void load().catch(() => console.warn("[InfluenceAuth] Admin wallet unavailable"));
    }
  }, [admin, load]);

  const [coordinator] = useState(() =>
    new InfluenceSessionCoordinator<AuthMe>({
      persistence: createBrowserPersistence(),
      transport: createBrowserTransport(),
      hydrate: getMe,
      refresh: async (options) => {
        const result = await singleFlightRefreshSession(options);
        if (!result) return null;
        return {
          token: result.token,
          account: normalizeSessionAccount(result.user),
        };
      },
      serverLogout: logoutInfluenceSession,
      providerLogouts: [
        async () => {
          if (isLayeredAuthE2EAdapterEnabled()) return;
          await privyLogoutRef.current();
        },
        async () => {
          await clerkLogoutRef.current?.();
        },
      ],
      emit: emitAuthEvent,
      createGeneration,
      deferHydrate: () => isPassivePublicAuthRoute(pathnameRef.current),
    }));
  const [snapshot, setSnapshot] = useState(coordinator.getSnapshot);
  const [tokenClaims, setTokenClaims] = useState(coordinator.getTokenClaims);
  const pendingPrivyAttempt = useRef<ProviderAuthenticationAttempt | null>(null);
  const pendingPrivyToken = useRef<string | null>(null);
  const pendingPrivyRequest = useRef<PrivyAuthenticationRequest | null>(null);
  const pendingPrivyPurpose = useRef<"authentication" | "proof" | null>(null);
  const pendingPrivyProofResolution = useRef<
    ((token: string | null) => void) | null
  >(null);
  const pendingFarcasterAttempt = useRef<ProviderAuthenticationAttempt | null>(
    null,
  );
  const pendingFarcasterToken = useRef<string | null>(null);
  const privyResetPromise = useRef<Promise<void> | null>(null);
  const [privyAuthenticationSettlement] = useState(
    () => new ProviderAuthenticationSettlement<PrivyAuthenticationOutcome>({
      kind: "cancelled",
    }),
  );
  const [needsInvite, setNeedsInvite] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [submittingInvite, setSubmittingInvite] = useState(false);
  const [loggingOutCount, setLoggingOutCount] = useState(0);

  const completeAuthenticationAttempt = useCallback(async (
    attempt: ProviderAuthenticationAttempt,
    exchange: () => Promise<InfluenceSessionResponse>,
  ) => coordinator.completeProviderAttempt(attempt, async () => {
    const result = await exchange();
    return {
      token: result.token,
      account: normalizeSessionAccount(result.user),
    };
  }), [coordinator]);

  const completePrivyLoginRef = useRef<() => Promise<void>>(async () => {});
  const onPrivyComplete = useCallback(() => { void completePrivyLoginRef.current(); }, []);
  const onPrivyError = useCallback((error: string) => {
    const purpose = pendingPrivyPurpose.current;
    if (!purpose) return;
    pendingPrivyProofResolution.current?.(null);
    pendingPrivyProofResolution.current = null;
    pendingPrivyPurpose.current = null;
    pendingPrivyAttempt.current = null;
    pendingPrivyToken.current = null;
    pendingPrivyRequest.current = null;
    if (purpose === "authentication") {
      coordinator.cancelProviderAttempt();
      privyAuthenticationSettlement.settle(classifyPrivyLoginError(error));
    }
  }, [coordinator, privyAuthenticationSettlement]);

  const completePrivyAttempt = useCallback(async (
    existingProviderToken?: string | null,
  ) => {
    if (pendingPrivyPurpose.current === "proof") {
      const resolveProof = pendingPrivyProofResolution.current;
      let providerToken: string | null = null;
      try {
        providerToken = await getAccessToken();
      } catch (error) {
        console.error("[InfluenceAuth] Privy proof retrieval failed:", error);
      }
      if (
        pendingPrivyProofResolution.current !== resolveProof
        || pendingPrivyPurpose.current !== "proof"
      ) {
        return;
      }
      pendingPrivyProofResolution.current = null;
      pendingPrivyPurpose.current = null;
      resolveProof?.(providerToken);
      return;
    }
    const attempt = pendingPrivyAttempt.current;
    const request = pendingPrivyRequest.current;
    if (!attempt || !request) return;
    let providerToken = existingProviderToken ?? null;
    let verifiedProviderToken: string | null = null;
    const isCurrentAuthenticationAttempt = () => (
      pendingPrivyAttempt.current === attempt
      && pendingPrivyPurpose.current === "authentication"
    );
    try {
      providerToken ??= await getAccessToken();
      if (!isCurrentAuthenticationAttempt()) return;
      if (!providerToken) {
        pendingPrivyAttempt.current = null;
        pendingPrivyPurpose.current = null;
        pendingPrivyRequest.current = null;
        coordinator.cancelProviderAttempt();
        privyAuthenticationSettlement.settle({ kind: "cancelled" });
        return;
      }
      verifiedProviderToken = providerToken;
      const token = verifiedProviderToken;
      const completed = await completeAuthenticationAttempt(
        attempt,
        () => loginWithPrivyToken(token, request, async () => {
          if (!isCurrentAuthenticationAttempt()) throw new Error("Signup verification was cancelled.");
          return isLayeredAuthE2EAdapterEnabled() ? token : await getAccessToken() ?? token;
        }),
      );
      if (!isCurrentAuthenticationAttempt()) return;
      if (completed) {
        setNeedsInvite(false);
        setInviteError(null);
      }
      pendingPrivyAttempt.current = null;
      pendingPrivyToken.current = null;
      pendingPrivyRequest.current = null;
      pendingPrivyPurpose.current = null;
      privyAuthenticationSettlement.settle({
        kind: completed ? "completed" : "cancelled",
      });
    } catch (error) {
      if (!isCurrentAuthenticationAttempt()) return;
      if (
        error instanceof ApiError
        && error.code === "INVITE_REQUIRED"
        && verifiedProviderToken
      ) {
        pendingPrivyToken.current = verifiedProviderToken;
        setNeedsInvite(true);
        return;
      }
      if (
        error instanceof ApiError
        && error.code === "ACCOUNT_CREATION_REQUIRED"
      ) {
        pendingPrivyAttempt.current = null;
        pendingPrivyToken.current = null;
        pendingPrivyRequest.current = null;
        pendingPrivyPurpose.current = null;
        coordinator.cancelProviderAttempt();
        privyAuthenticationSettlement.settle({
          kind: "account_creation_required",
        });
        return;
      }
      if (
        error instanceof ApiError
        && error.code === "ACCOUNT_ALREADY_EXISTS"
      ) {
        pendingPrivyAttempt.current = null;
        pendingPrivyToken.current = null;
        pendingPrivyRequest.current = null;
        pendingPrivyPurpose.current = null;
        coordinator.cancelProviderAttempt();
        privyAuthenticationSettlement.settle({
          kind: "account_already_exists",
        });
        return;
      }
      if (
        error instanceof ApiError
        && error.code === "ACCOUNT_LINK_REQUIRED"
        && verifiedProviderToken
      ) {
        pendingPrivyAttempt.current = null;
        pendingPrivyToken.current = null;
        pendingPrivyRequest.current = null;
        pendingPrivyPurpose.current = null;
        coordinator.cancelProviderAttempt();
        privyAuthenticationSettlement.settle({
          kind: "link_required",
          token: verifiedProviderToken,
        });
        return;
      }
      pendingPrivyAttempt.current = null;
      pendingPrivyToken.current = null;
      pendingPrivyRequest.current = null;
      pendingPrivyPurpose.current = null;
      coordinator.cancelProviderAttempt();
      privyAuthenticationSettlement.settle({
        kind: "provider_error",
        message: error instanceof ApiError
          && error.code === "AUTH_PROVIDER_UNAVAILABLE"
          ? "Privy is temporarily unavailable. Try again."
          : "Could not continue with Privy. Try again.",
      });
      console.error("[InfluenceAuth] Privy exchange failed:", error);
    }
  }, [
    completeAuthenticationAttempt,
    coordinator,
    getAccessToken,
    privyAuthenticationSettlement,
  ]);
  completePrivyLoginRef.current = completePrivyAttempt;

  useEffect(() => {
    coordinator.start();
    const unsubscribe = coordinator.subscribe(() => {
      const nextSnapshot = coordinator.getSnapshot();
      observeAuthSession(nextSnapshot.authenticated, nextSnapshot.account?.id ?? null);
      setSnapshot(nextSnapshot);
      setTokenClaims(coordinator.getTokenClaims());
    });
    void coordinator.bootstrap();

    const handleExpired = (event: Event) => {
      const detail = (event as CustomEvent<{ coordinated?: boolean }>).detail;
      if (detail?.coordinated) return;
      void coordinator.expire();
    };
    const handleSessionReady = () => {
      if (
        !coordinator.getSnapshot().authenticated
        && getAuthToken()
      ) {
        void coordinator.bootstrap();
      }
    };
    const handleSessionRefreshed = (event: Event) => {
      const detail = (event as CustomEvent<InfluenceSessionResult>).detail;
      if (!detail?.token || !detail.user) return;
      coordinator.applyRefreshedSession({
        token: detail.token,
        account: normalizeSessionAccount(detail.user),
      });
    };
    window.addEventListener("auth:expired", handleExpired);
    window.addEventListener("auth:session-ready", handleSessionReady);
    window.addEventListener("auth:session-refreshed", handleSessionRefreshed);
    return () => {
      window.removeEventListener("auth:expired", handleExpired);
      window.removeEventListener("auth:session-ready", handleSessionReady);
      window.removeEventListener("auth:session-refreshed", handleSessionRefreshed);
      unsubscribe();
      coordinator.destroy();
    };
  }, [coordinator]);

  useEffect(() => {
    if (
      snapshot.ready
      && snapshot.authenticated
      && !snapshot.account
      && !snapshot.hydrationError
      && !isPassivePublicAuthRoute(pathname)
    ) {
      void coordinator.ensureHydrated();
    }
  }, [
    coordinator,
    pathname,
    snapshot.ready,
    snapshot.account,
    snapshot.authenticated,
    snapshot.hydrationError,
  ]);

  const beginAuthenticationAttempt = useCallback(
    () => coordinator.beginProviderAttempt(),
    [coordinator],
  );
  const isAuthenticationAttemptCurrent = useCallback(
    (attempt: ProviderAuthenticationAttempt) => (
      coordinator.isProviderAttemptCurrent(attempt)
    ),
    [coordinator],
  );

  const runFarcasterMiniAppLogin = useCallback(async (): Promise<
    "authenticated" | "invite" | "failed"
  > => {
    const attempt = coordinator.beginProviderAttempt();
    pendingFarcasterAttempt.current = attempt;
    pendingFarcasterToken.current = null;
    try {
      const mod = await import("@farcaster/miniapp-sdk");
      const { token } = await mod.sdk.quickAuth.getToken();
      pendingFarcasterToken.current = token;
      const completed = await completeAuthenticationAttempt(
        attempt,
        () => loginWithFarcasterToken(token, undefined, async () => (await mod.sdk.quickAuth.getToken()).token),
      );
      if (completed) {
        pendingFarcasterAttempt.current = null;
        pendingFarcasterToken.current = null;
        setNeedsInvite(false);
        setInviteError(null);
        return "authenticated";
      }
      pendingFarcasterAttempt.current = null;
      pendingFarcasterToken.current = null;
      return "failed";
    } catch (error) {
      if (
        error instanceof ApiError
        && error.code === "INVITE_REQUIRED"
        && pendingFarcasterToken.current
      ) {
        setNeedsInvite(true);
        return "invite";
      }
      pendingFarcasterAttempt.current = null;
      pendingFarcasterToken.current = null;
      coordinator.cancelProviderAttempt();
      console.warn("[InfluenceAuth] Farcaster exchange failed:", error);
      return "failed";
    }
  }, [completeAuthenticationAttempt, coordinator]);

  const cancelAuthenticationAttempt = useCallback(() => {
    pendingPrivyProofResolution.current?.(null);
    pendingPrivyProofResolution.current = null;
    pendingPrivyPurpose.current = null;
    pendingPrivyAttempt.current = null;
    pendingPrivyToken.current = null;
    pendingFarcasterAttempt.current = null;
    pendingFarcasterToken.current = null;
    pendingPrivyRequest.current = null;
    coordinator.cancelProviderAttempt();
    privyAuthenticationSettlement.settle({ kind: "cancelled" });
  }, [coordinator, privyAuthenticationSettlement]);

  const openPrivySignIn = useCallback((
    onSettled?: (outcome: PrivyAuthenticationOutcome) => void,
    request: PrivyAuthenticationRequest = { intent: "sign_in" },
    onOpen?: () => void,
  ) => {
    privyAuthenticationSettlement.begin(onSettled);
    if (privyResetPromise.current) {
      privyAuthenticationSettlement.settle({
        kind: "provider_error",
        message: "Privy is still signing out. Try again in a moment.",
      });
      return;
    }
    pendingPrivyProofResolution.current?.(null);
    pendingPrivyProofResolution.current = null;
    pendingPrivyPurpose.current = "authentication";
    pendingPrivyAttempt.current = coordinator.beginProviderAttempt();
    pendingPrivyToken.current = null;
    pendingPrivyRequest.current = request;
    setNeedsInvite(false);
    setInviteError(null);
    const attempt = pendingPrivyAttempt.current;
    if (isLayeredAuthE2EAdapterEnabled()) {
      const providerToken = window.__INFLUENCE_E2E_AUTH__?.privyToken ?? null;
      void Promise.resolve().then(async () => {
        if (!attempt || !providerToken) {
          if (
            pendingPrivyAttempt.current !== attempt
            || pendingPrivyPurpose.current !== "authentication"
          ) {
            return;
          }
          pendingPrivyAttempt.current = null;
          pendingPrivyPurpose.current = null;
          pendingPrivyRequest.current = null;
          coordinator.cancelProviderAttempt();
          privyAuthenticationSettlement.settle({ kind: "cancelled" });
          return;
        }
        if (
          pendingPrivyAttempt.current !== attempt
          || pendingPrivyPurpose.current !== "authentication"
        ) {
          return;
        }
        await completePrivyAttempt(providerToken);
      });
      return;
    }
    const isCurrent = () => pendingPrivyAttempt.current === attempt
      && pendingPrivyPurpose.current === "authentication";
    void load().then(async (runtime) => {
      if (!isCurrent()) return;
      const providerToken = await currentPrivyProof(runtime.getAccessToken);
      if (!isCurrent()) return;
      if (providerToken) await completePrivyAttempt(providerToken);
      else {
        onOpen?.();
        runtime.login();
      }
    }).catch(() => {
      if (isCurrent()) onPrivyError("privy_unavailable");
    });
  }, [
    completePrivyAttempt,
    coordinator,
    load,
    onPrivyError,
    privyAuthenticationSettlement,
  ]);

  const resetPrivyIdentity = useCallback(async () => {
    pendingPrivyProofResolution.current?.(null);
    pendingPrivyProofResolution.current = null;
    pendingPrivyPurpose.current = null;
    pendingPrivyAttempt.current = null;
    pendingPrivyToken.current = null;
    pendingPrivyRequest.current = null;
    coordinator.cancelProviderAttempt();
    privyAuthenticationSettlement.settle({ kind: "cancelled" });
    setNeedsInvite(false);
    setInviteError(null);
    setSubmittingInvite(false);
    if (isLayeredAuthE2EAdapterEnabled()) {
      if (window.__INFLUENCE_E2E_AUTH__) {
        window.__INFLUENCE_E2E_AUTH__.privyToken = null;
      }
      return;
    }
    const reset = privyResetPromise.current ?? privyLogoutRef.current();
    if (!privyResetPromise.current) {
      privyResetPromise.current = reset;
      void reset.finally(() => {
        if (privyResetPromise.current === reset) {
          privyResetPromise.current = null;
        }
      }).catch(() => {});
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        reset,
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error("Privy sign-out is taking longer than expected.")),
            5_000,
          );
        }),
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }, [coordinator, privyAuthenticationSettlement]);

  const requestPrivyProof = useCallback(() => {
    if (isLayeredAuthE2EAdapterEnabled()) {
      return Promise.resolve(
        window.__INFLUENCE_E2E_AUTH__?.walletProofToken ?? null,
      );
    }
    pendingPrivyProofResolution.current?.(null);
    pendingPrivyPurpose.current = "proof";
    pendingPrivyAttempt.current = null;
    pendingPrivyToken.current = null;
    pendingPrivyRequest.current = null;
    return new Promise<string | null>((resolve) => {
      pendingPrivyProofResolution.current = resolve;
      const isCurrent = () => pendingPrivyProofResolution.current === resolve
        && pendingPrivyPurpose.current === "proof";
      void load().then(async (runtime) => {
        if (!isCurrent()) return;
        const providerToken = await currentPrivyProof(runtime.getAccessToken);
        if (!isCurrent()) return;
        if (providerToken) {
          pendingPrivyProofResolution.current = null;
          pendingPrivyPurpose.current = null;
          resolve(providerToken);
        } else {
          runtime.login();
        }
      }).catch(() => {
        if (isCurrent()) onPrivyError("privy_unavailable");
      });
    });
  }, [load, onPrivyError]);

  const openSignIn = useCallback(() => {
    if (!managedAuthEnabled) {
      openPrivySignIn();
      return;
    }
    window.dispatchEvent(new CustomEvent("auth:open-sign-in"));
  }, [managedAuthEnabled, openPrivySignIn]);

  const openCreateAccount = useCallback(() => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("auth:open-create-account"));
    }
  }, []);

  const logout = useCallback(async () => {
    setLoggingOutCount((count) => count + 1);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("auth:logout-started"));
    }
    try {
      pendingPrivyProofResolution.current?.(null);
      pendingPrivyProofResolution.current = null;
      pendingPrivyPurpose.current = null;
      pendingPrivyAttempt.current = null;
      pendingPrivyToken.current = null;
      pendingPrivyRequest.current = null;
      privyAuthenticationSettlement.settle({ kind: "cancelled" });
      setNeedsInvite(false);
      setInviteError(null);
      setSubmittingInvite(false);
      // Disassociate browser push subscription while the bearer token is still present,
      // bounded so sign-out is never delayed if the Service Worker or network stalls.
      await Promise.race([
        unsubscribeCurrentBrowserPush().catch(() => {}),
        new Promise<void>((resolve) => {
          setTimeout(resolve, 2000);
        }),
      ]);
      await coordinator.logout();
    } finally {
      setLoggingOutCount((count) => Math.max(0, count - 1));
    }
  }, [coordinator, privyAuthenticationSettlement]);

  const dismissInvite = useCallback(() => {
    pendingPrivyAttempt.current = null;
    pendingPrivyToken.current = null;
    pendingPrivyRequest.current = null;
    pendingPrivyPurpose.current = null;
    pendingFarcasterAttempt.current = null;
    pendingFarcasterToken.current = null;
    coordinator.cancelProviderAttempt();
    privyAuthenticationSettlement.settle({ kind: "cancelled" });
    setNeedsInvite(false);
    setInviteError(null);
    setSubmittingInvite(false);
  }, [coordinator, privyAuthenticationSettlement]);

  const submitInvite = useCallback(async (code: string) => {
    const farcasterAttempt = pendingFarcasterAttempt.current;
    const farcasterToken = pendingFarcasterToken.current;
    if (farcasterAttempt && farcasterToken) {
      const isCurrentFarcasterInvite = () => (
        pendingFarcasterAttempt.current === farcasterAttempt
        && pendingFarcasterToken.current === farcasterToken
      );
      setSubmittingInvite(true);
      setInviteError(null);
      try {
        const completed = await completeAuthenticationAttempt(
          farcasterAttempt,
          () => loginWithFarcasterToken(farcasterToken, code, async () => (await (await import("@farcaster/miniapp-sdk")).sdk.quickAuth.getToken()).token),
        );
        if (!isCurrentFarcasterInvite()) return;
        if (completed) {
          setNeedsInvite(false);
          pendingFarcasterAttempt.current = null;
          pendingFarcasterToken.current = null;
        }
      } catch (error) {
        if (!isCurrentFarcasterInvite()) return;
        setInviteError(
          error instanceof ApiError
            ? error.message || "Invalid invite code"
            : "Something went wrong. Try again.",
        );
      } finally {
        if (isCurrentFarcasterInvite()) setSubmittingInvite(false);
      }
      return;
    }

    const attempt = pendingPrivyAttempt.current;
    const providerToken = pendingPrivyToken.current;
    const request = pendingPrivyRequest.current;
    if (!attempt || !providerToken || request?.intent !== "create_account") return;
    const isCurrentInviteAttempt = () => (
      pendingPrivyAttempt.current === attempt
      && pendingPrivyToken.current === providerToken
      && pendingPrivyRequest.current === request
      && pendingPrivyPurpose.current === "authentication"
    );
    setSubmittingInvite(true);
    setInviteError(null);
    try {
      const completed = await completeAuthenticationAttempt(
        attempt,
        () => loginWithPrivyToken(
          providerToken,
          { ...request, inviteCode: code },
          async () => {
            if (!isCurrentInviteAttempt()) throw new Error("Signup verification was cancelled.");
            return isLayeredAuthE2EAdapterEnabled() ? providerToken : await getAccessToken() ?? providerToken;
          },
        ),
      );
      if (!isCurrentInviteAttempt()) return;
      if (completed) {
        setNeedsInvite(false);
        pendingPrivyAttempt.current = null;
        pendingPrivyToken.current = null;
        pendingPrivyRequest.current = null;
        pendingPrivyPurpose.current = null;
        privyAuthenticationSettlement.settle({ kind: "completed" });
      }
    } catch (error) {
      if (!isCurrentInviteAttempt()) return;
      if (
        error instanceof ApiError
        && error.code === "ACCOUNT_LINK_REQUIRED"
        && providerToken
      ) {
        setNeedsInvite(false);
        pendingPrivyAttempt.current = null;
        pendingPrivyToken.current = null;
        pendingPrivyRequest.current = null;
        pendingPrivyPurpose.current = null;
        coordinator.cancelProviderAttempt();
        privyAuthenticationSettlement.settle({
          kind: "link_required",
          token: providerToken,
        });
        return;
      }
      setInviteError(
        error instanceof ApiError
          ? error.message || "Invalid invite code"
          : "Something went wrong. Try again.",
      );
    } finally {
      if (isCurrentInviteAttempt()) setSubmittingInvite(false);
    }
  }, [
    completeAuthenticationAttempt,
    coordinator,
    getAccessToken,
    privyAuthenticationSettlement,
  ]);

  const ensureHydrated = useCallback(
    () => coordinator.ensureHydrated(),
    [coordinator],
  );
  const isAuthenticatedNow = useCallback(
    () => coordinator.getSnapshot().authenticated,
    [coordinator],
  );

  return createElement(
    InfluenceAuthContext.Provider,
    {
      value: {
        ...snapshot,
        tokenClaims,
        ensureHydrated,
        openSignIn,
        openCreateAccount,
        openPrivySignIn,
        resetPrivyIdentity,
        requestPrivyProof,
        beginAuthenticationAttempt,
        isAuthenticationAttemptCurrent,
        cancelAuthenticationAttempt,
        completeAuthenticationAttempt,
        runFarcasterMiniAppLogin,
        logout,
        loggingOut: loggingOutCount > 0,
        isAuthenticatedNow,
        needsInvite,
        dismissInvite,
        submitInvite,
        inviteError,
        submittingInvite,
      },
    },
    createElement(Fragment, null,
      createElement(AdminWalletAddressContext.Provider, { value: walletAddress }, children),
      Runtime && createElement(Runtime, {
        appId: privyAppId,
        admin,
        onReady,
        onComplete: onPrivyComplete,
        onError: onPrivyError,
        onAddress: setWalletAddress,
      }),
    ),
  );
}

export function useAuth(): InfluenceAuthState {
  const context = useContext(InfluenceAuthContext);
  if (!context) {
    throw new Error("useAuth must be used within InfluenceAuthProvider");
  }
  return context;
}

export { AUTH_GENERATION_KEY };
