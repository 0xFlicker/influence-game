export type PublicIdentityOnboardingState = "complete" | "required" | "deferrable";

export interface AuthenticatedPublicIdentity {
  publicId: string;
  handle: string | null;
  displayName: string;
  publicIdentityOnboarding: {
    state: PublicIdentityOnboardingState;
    diagnosticCode: "created_at_missing" | "created_at_invalid" | "created_at_timezone_required" | null;
  };
}

export interface AuthMeAnalyticsPreference {
  analytics: boolean;
  advertising: boolean;
  version: string;
  analyticsExplicit?: boolean;
  advertisingExplicit?: boolean;
  webUserAgentSynced?: boolean;
}

export interface AuthMe extends AuthenticatedPublicIdentity {
  id: string;
  walletAddress: string | null;
  isAdmin: boolean;
  roles: string[];
  permissions: string[];
  loginMethods: {
    privy: boolean;
    emailPassword: boolean;
    farcaster?: boolean;
  };
  /** True only when a verified external wallet is the user's sole connection (e.g., Privy without a connected email). */
  walletOnlyConnection?: boolean;
  /** Verified external login wallet address ONLY when `walletOnlyConnection` is true; never an embedded product wallet. */
  walletOnlyLoginAddress?: string | null;
  legal: {
    termsVersion: string;
    privacyVersion: string;
    accepted: boolean;
    acceptedAt: string | null;
  };
  analyticsPreference?: AuthMeAnalyticsPreference | null;
}

export type InfluenceSessionResult = {
  token: string;
  user: Omit<AuthMe, "isAdmin">;
};
