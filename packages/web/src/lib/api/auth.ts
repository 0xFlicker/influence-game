import { getConversionSessionId } from "../product-analytics";
import { requestSignupStep, waitForCampaignRedemption } from "../signup-verification";
import { authenticationTrackingPreferences, prepareSignupAttribution, signupAttribution } from "./attribution";
import { ApiError } from "./errors";
import { postVerificationProof } from "./http";
import { getAuthToken, setAuthToken } from "./session";
import type { AuthMe, InfluenceSessionResult } from "./session-types";
import { apiFetch, providerAuthFetch } from "./transport";

export const PRESENTED_LEGAL_ACCEPTANCE = {
  acceptTerms: true,
  termsVersion: "2026-11-12",
  privacyVersion: "2026-12-11",
  deploymentSha: process.env.NEXT_PUBLIC_GIT_SHA ?? "unknown",
} as const;

export type PresentedLegalAcceptance = typeof PRESENTED_LEGAL_ACCEPTANCE;

export type SignupAvailability = { available: boolean; nextAvailableAt: string | null; rate: number };

export async function getSignupAvailability(signal?: AbortSignal): Promise<SignupAvailability> {
  await waitForCampaignRedemption();
  return providerAuthFetch("/api/auth/signup-availability", {
    credentials: "include",
    cache: "no-store",
    signal,
  });
}

export async function warmSignupHumanVerification(
  turnstileToken: string,
  signal?: AbortSignal,
): Promise<{ verified: true; signupProof: string; db: "warm" | "waking" }> {
  return postVerificationProof("/api/auth/signup-warm", turnstileToken, signal);
}

async function signupFetch<T>(
  path: string,
  body: () => { token: string } & Record<string, unknown>,
  headers?: Record<string, string>,
  refreshToken?: () => Promise<string>,
): Promise<T> {
  await waitForCampaignRedemption();
  await prepareSignupAttribution();
  let turnstileToken: string | undefined;
  let refreshedToken: string | undefined;
  for (;;) {
    try {
      // A visitor can change tracking choices in another tab while waiting.
      const current = body();
      return await providerAuthFetch<T>(path, {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({ ...current, token: refreshedToken ?? current.token, turnstileToken }),
      });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (
        !["SIGNUP_VERIFICATION_REQUIRED", "SIGNUP_VERIFICATION_UNAVAILABLE", "SIGNUP_LIMIT_REACHED"].includes(
          error.code ?? "",
        )
      )
        throw error;
      if (error.code === "SIGNUP_LIMIT_REACHED") {
        const next = error.payload?.nextAvailableAt;
        await requestSignupStep({
          kind: "availability",
          nextAvailableAt: typeof next === "string" ? next : undefined,
        });
        turnstileToken = undefined;
      } else {
        turnstileToken = await requestSignupStep({
          kind: "verification",
          notice:
            error.code === "SIGNUP_VERIFICATION_UNAVAILABLE"
              ? "Human verification is temporarily unavailable. Try again."
              : turnstileToken
                ? "Complete a fresh human verification."
                : undefined,
        });
      }
      if (refreshToken) refreshedToken = await refreshToken();
    }
  }
}

export type PrivyAuthenticationRequest =
  | { intent: "sign_in" }
  | {
      intent: "create_account";
      legalAcceptance: PresentedLegalAcceptance;
      inviteCode?: string;
    };

export async function getMe(): Promise<AuthMe> {
  return apiFetch("/api/auth/me");
}

export async function loginWithPrivyToken(
  privyToken: string,
  request: PrivyAuthenticationRequest,
  refreshToken?: () => Promise<string>,
): Promise<{
  token: string;
  user: Omit<AuthMe, "isAdmin">;
}> {
  const body = () => ({
    token: privyToken,
    intent: request.intent,
    ...authenticationTrackingPreferences(),
    ...(request.intent === "create_account"
      ? {
          ...(request.inviteCode ? { inviteCode: request.inviteCode } : {}),
          ...request.legalAcceptance,
          posthogSessionId: getConversionSessionId(),
          // First-touch campaign attribution (identities only, never prompt
          // text). The server re-validates every field; absent stays unknown.
          attribution: signupAttribution(),
        }
      : {}),
  });
  return request.intent === "create_account"
    ? signupFetch("/api/auth/login", body, undefined, refreshToken)
    : providerAuthFetch("/api/auth/login", {
        method: "POST",
        credentials: "include",
        body: JSON.stringify(body()),
      });
}

export async function loginWithFarcasterToken(
  farcasterToken: string,
  inviteCode?: string,
  refreshToken?: () => Promise<string>,
): Promise<{
  token: string;
  user: Omit<AuthMe, "isAdmin">;
}> {
  return signupFetch(
    "/api/auth/farcaster/login",
    () => ({
      token: farcasterToken,
      inviteCode,
      ...authenticationTrackingPreferences(),
      attribution: signupAttribution(),
      posthogSessionId: getConversionSessionId(),
    }),
    undefined,
    refreshToken,
  );
}

export async function exchangeManagedAuthentication(
  token: string,
  correlationId?: string,
): Promise<InfluenceSessionResult> {
  return providerAuthFetch("/api/auth/managed/exchange", {
    method: "POST",
    credentials: "include",
    headers: correlationId ? { "x-correlation-id": correlationId } : undefined,
    body: JSON.stringify({ token }),
  });
}

export async function createManagedAuthentication(
  token: string,
  correlationId?: string,
  inviteCode?: string,
  refreshToken?: () => Promise<string>,
): Promise<InfluenceSessionResult> {
  return signupFetch(
    "/api/auth/managed/create",
    () => ({
      token,
      ...(inviteCode ? { inviteCode } : {}),
      ...PRESENTED_LEGAL_ACCEPTANCE,
      posthogSessionId: getConversionSessionId(),
      ...authenticationTrackingPreferences(),
      attribution: signupAttribution(),
    }),
    correlationId ? { "x-correlation-id": correlationId } : undefined,
    refreshToken,
  );
}

export async function acceptCurrentLegalTerms(): Promise<AuthMe["legal"]> {
  const influenceToken = getAuthToken();
  if (!influenceToken) throw new Error("Authentication required");
  const session = await acceptCurrentLegalTermsForSession(influenceToken);
  if (getAuthToken() !== influenceToken) {
    throw new Error("Your session changed before acceptance finished. Sign in again.");
  }
  setAuthToken(session.token);
  return session.user.legal;
}

export async function acceptCurrentLegalTermsForSession(
  influenceToken: string,
): Promise<InfluenceSessionResult> {
  return providerAuthFetch("/api/auth/legal-acceptance", {
    method: "POST",
    credentials: "include",
    headers: { Authorization: `Bearer ${influenceToken}` },
    body: JSON.stringify(PRESENTED_LEGAL_ACCEPTANCE),
  });
}

export async function linkManagedAuthentication(
  token: string,
  privyToken?: string,
  correlationId?: string,
): Promise<InfluenceSessionResult> {
  const influenceToken = getAuthToken();
  return providerAuthFetch("/api/auth/managed/link", {
    method: "POST",
    credentials: "include",
    headers: {
      ...(influenceToken ? { Authorization: `Bearer ${influenceToken}` } : {}),
      ...(correlationId ? { "x-correlation-id": correlationId } : {}),
    },
    body: JSON.stringify({
      token,
      confirm: true,
      ...(privyToken ? { privyToken } : {}),
    }),
  });
}

export async function linkPrivyAuthentication(
  privyToken: string,
  influenceToken: string,
  correlationId?: string,
): Promise<InfluenceSessionResult> {
  return providerAuthFetch("/api/auth/privy/link", {
    method: "POST",
    credentials: "include",
    headers: {
      Authorization: `Bearer ${influenceToken}`,
      ...(correlationId ? { "x-correlation-id": correlationId } : {}),
    },
    body: JSON.stringify({
      token: privyToken,
      confirm: true,
    }),
  });
}

export async function checkInviteRequired(): Promise<{ required: boolean }> {
  return apiFetch("/api/auth/invite-required");
}
