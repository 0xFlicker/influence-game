/**
 * Auth routes.
 *
 * Privy and managed-provider verification converge on one Influence session.
 * Account creation and linking remain separate, explicit mutations.
 */

import { createHmac } from "node:crypto";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  admitSignup, CAMPAIGN_COOKIE, computeSignupAvailabilityFromBucketState,
  createLocalDevSignupProofDigest, hasActiveCampaignSessionZeroDb, HUMAN_SESSION_COOKIE,
  isLocalDevTurnstileDisabled, isValidCampaignCookieFormat, issueCampaignSession, issueCampaignSessionZeroDb,
  mintSignedSignupProof, SignupAdmissionError, signupAvailability,
  verifySignedHumanSession, verifySignedSignupProof, verifySignupHuman,
} from "../services/signup-admission.js";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { and, eq, sql } from "drizzle-orm";
import { deleteAccount, ProtectedAccountError } from "../services/account-deletion.js";
import {
  verifyPrivyToken,
  getPrivyUser,
  requireAuth,
  verifySessionToken,
  type AuthEnv,
} from "../middleware/auth.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import { consumeCloudFixedWindowRateLimit } from "../lib/aws-dynamodb-rate-limits.js";
import { PROJECTION_HEADER } from "../lib/public-projection-http.js";
import {
  DATABASE_STATE_HEADER,
  authStateUnavailableResponse,
  databaseWakingResponse,
  type DatabaseWakeStatus,
} from "../middleware/database-wake.js";
import { markApiFailure } from "../middleware/request-diagnostics.js";
import {
  ACCOUNT_CREATION_MODERATION_UNAVAILABLE_MESSAGE,
  checkPublicIdentityModerationAvailable,
  recordPublicIdentityModerationEvent,
  type ModerationAvailabilityCheck,
} from "../services/public-identity-moderation.js";
import {
  readPublicInviteRequiredProjection,
  readPublicSignupBucketProjection,
  refreshPublicProjectionsBestEffort,
  type PublicProjectionStore,
} from "../services/public-read-projections.js";
import { extractBearerToken } from "../game-mcp/auth.js";
import { isInviteRequired, redeemInviteCode } from "../lib/invite-codes.js";
import { projectAuthenticatedPublicIdentity } from "../services/authenticated-public-identity.js";
import {
  recordAuthenticationTracking,
  requestPosthogSessionId,
  syncAnalyticsPreference,
} from "../services/campaign-conversions.js";
import {
  createClerkAuthenticationVerifier,
  createClerkSdkDependencies,
  createDefaultFarcasterAuthenticationVerifier,
  createPrivyAuthenticationVerifier,
  type ClerkAuthenticationProviderVerifier,
  type FarcasterAuthenticationProviderVerifier,
  type VerifiedProviderEvidence,
} from "../services/authentication-providers.js";
import {
  createManagedAccountAuthentication,
  exchangeExistingAccountAuthentication,
  linkManagedAuthenticationCredential,
  linkPrivyAuthenticationCredential,
  resolveAccountAuthentication,
  type AccountAuthenticationOutcome,
} from "../services/account-authentication.js";
import {
  issueInfluenceSession,
  issueInfluenceSessionFromSnapshot,
} from "../services/session-issuance.js";
import {
  issueCloudWebSessionRefreshToken,
  issueWebSessionRefreshToken,
  loadActiveHumanAccount,
  mirrorIssuedWebRefreshTokenToCloud,
  revokeWebSessionRefreshToken,
  revokeWebSessionRefreshTokenInTx,
  rotateWebSessionRefreshToken,
  WEB_SESSION_REFRESH_COOKIE,
} from "../services/web-session-refresh.js";
import {
  isCloudAuthStateActive,
  isDynamoAuthUnavailableError,
  type CloudUserAuthSnapshot,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  computeWalletOnlyConnection,
  hasConnectedAccountEmail,
  hashWebUserAgent,
  isSnapshotActiveHuman,
  projectCredentialAuthState,
  projectSnapshotAnalyticsPreference,
  projectSnapshotLegalAcceptance,
  projectSnapshotWalletOnlyConnection,
  resolveUserAuthSnapshot,
  syncUserAuthSnapshotToCloud,
  type PublicAnalyticsPreference,
} from "../services/auth-state-sync.js";
import {
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
  hasCurrentLegalAcceptanceVersions,
  normalizeDeploymentSha,
  projectCurrentLegalAcceptance,
  recordCurrentLegalAcceptance,
} from "../services/legal-acceptance.js";
import {
  readAnonymousProviderSafetyIdCookie,
  readAnonymousVisitorHash,
} from "../services/provider-safety-id.js";

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export type ManagedAuthMode = "disabled" | "existing-only" | "full";

interface AuthRouteDependencies {
  verifyPrivyToken?: typeof verifyPrivyToken;
  getPrivyUser?: typeof getPrivyUser;
  clerkVerifier?: ClerkAuthenticationProviderVerifier;
  farcasterVerifier?: FarcasterAuthenticationProviderVerifier;
  /** Hostname used for Quick Auth JWT domain verification (no protocol). */
  farcasterAuthDomain?: string;
  isInviteRequired?: typeof isInviteRequired;
  redeemInviteCode?: typeof redeemInviteCode;
  compatibilityBridgeEnabled?: boolean;
  managedAuthMode?: ManagedAuthMode;
  managedRateLimits?: {
    preVerification: number;
    postVerification: number;
    windowMs: number;
  };
  privyTimeoutMs?: number;
  verifySignupHuman?: typeof verifySignupHuman;
  checkModerationAvailable?: ModerationAvailabilityCheck;
  now?: () => number;
  ensureDatabaseReady?: () => Promise<"warm" | "woken">;
  onDatabaseWakeFailure?: () => void;
  getDatabaseWakeStatus?: () => DatabaseWakeStatus;
  store?: PublicProjectionStore;
}

/** Unknown regional permission must not become a persisted rejection. */
function requestedAnalytics(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** GPC signals opt-out of advertising measurement / sharing, not first-party analytics. */
function requestedAdvertising(c: Context, value: unknown): boolean | undefined {
  if (c.req.header("Sec-GPC") === "1") return false;
  return typeof value === "boolean" ? value : undefined;
}

export function createAuthRoutes(
  db: DrizzleDB,
  dependencies: AuthRouteDependencies = {},
) {
  const app = new Hono<AuthEnv>();
  app.onError((error, c) => {
    if (error instanceof SignupAdmissionError) {
      c.header("Cache-Control", "private, no-store");
      if (error.nextAvailableAt) {
        c.header("Retry-After", String(Math.max(1, Math.ceil((Date.parse(error.nextAvailableAt) - Date.now()) / 1000))));
      }
      return c.json({ code: error.code, error: error.message, nextAvailableAt: error.nextAvailableAt }, error.status);
    }
    if (isTransientDatabaseWakeError(error)) {
      dependencies.onDatabaseWakeFailure?.();
      return databaseWakingResponse(c, error);
    }
    if (isDynamoAuthUnavailableError(error)) {
      return authStateUnavailableResponse(c, error);
    }
    console.error("[auth] Auth request failed");
    return c.json({ error: "Authentication is temporarily unavailable" }, 500);
  });

  const nowMs = dependencies.now ?? Date.now;
  const checkModerationAvailable = dependencies.checkModerationAvailable ?? checkPublicIdentityModerationAvailable;
  const projectionReadOptions = {
    ...(dependencies.ensureDatabaseReady ? { ensureDatabaseReady: dependencies.ensureDatabaseReady } : {}),
    ...(dependencies.store ? { store: dependencies.store } : {}),
  };

  async function ensureAuthDbReady(c: Context): Promise<"warm" | "woken"> {
    const dbState = dependencies.ensureDatabaseReady ? await dependencies.ensureDatabaseReady() : "warm";
    c.header(DATABASE_STATE_HEADER, dbState);
    return dbState;
  }

  /**
   * Short-circuits unverified new-account probes using S3 projections before
   * touching PostgreSQL so bots/scanners without Turnstile proof never wake a
   * 0-ACU Aurora cluster. Preserves exact precedence: 429 full -> 403 invite ->
   * 403 SIGNUP_VERIFICATION_REQUIRED.
   */
  async function preflightUnverifiedSignup(
    c: Context,
    inviteCode: unknown,
  ): Promise<Response | null> {
    if (!dependencies.store) {
      return null;
    }
    const bucketResult = await readPublicSignupBucketProjection(db, projectionReadOptions);
    const availability = computeSignupAvailabilityFromBucketState(bucketResult.data.bucket, nowMs());
    if (!availability.available) {
      throw new SignupAdmissionError("SIGNUP_LIMIT_REACHED", "Signups are full.", 429, availability.nextAvailableAt!);
    }
    const required = dependencies.isInviteRequired
      ? await dependencies.isInviteRequired(db)
      : (await readPublicInviteRequiredProjection(db, projectionReadOptions)).data.required;
    if (required && typeof inviteCode !== "string") {
      return c.json({
        error: "Invite code required",
        code: "INVITE_REQUIRED",
      }, 403);
    }
    throw new SignupAdmissionError(
      "SIGNUP_VERIFICATION_REQUIRED",
      "Complete human verification to create an account.",
      403,
    );
  }

  async function enforceRequestGpcOnAnalyticsPreference(
    c: Context,
    userId: string,
    pref: PublicAnalyticsPreference | null,
  ): Promise<PublicAnalyticsPreference | null> {
    if (!pref || !pref.advertising || c.req.header("Sec-GPC") !== "1") {
      return pref;
    }
    await dependencies.ensureDatabaseReady?.();
    const saved = await db.transaction(async (tx) => {
      const allowed = await syncAnalyticsPreference(
        tx,
        userId,
        pref.analytics,
        false,
        pref.version,
        false,
        false,
        false,
      );
      const [row] = await tx
        .select({
          analytics: schema.userAnalyticsPreferences.analytics,
          advertising: schema.userAnalyticsPreferences.advertising,
          analyticsExplicit: schema.userAnalyticsPreferences.analyticsExplicit,
          advertisingExplicit: schema.userAnalyticsPreferences.advertisingExplicit,
          updatedAt: schema.userAnalyticsPreferences.updatedAt,
        })
        .from(schema.userAnalyticsPreferences)
        .where(eq(schema.userAnalyticsPreferences.userId, userId))
        .limit(1);
      return {
        analytics: allowed,
        advertising: row?.advertising === true,
        version: row?.updatedAt ?? pref.version,
        analyticsExplicit: row?.analyticsExplicit === true,
        advertisingExplicit: row?.advertisingExplicit === true,
        webUserAgentSynced: true,
      } satisfies PublicAnalyticsPreference;
    });
    if (isCloudAuthStateActive()) {
      await syncUserAuthSnapshotToCloud(db, userId);
    }
    return saved;
  }

  async function issueBrowserSessionResponse(
    c: Context,
    user: Parameters<typeof issueInfluenceSession>[1],
    options?: { authenticatedAt?: number; revokeCookieToken?: string },
  ): Promise<Response> {
    const now = new Date(nowMs());
    const authenticatedAtSeconds = options?.authenticatedAt ?? Math.floor(now.getTime() / 1000);
    const requestUserAgent = c.req.header("User-Agent") ?? null;
    let session: Awaited<ReturnType<typeof issueInfluenceSession>>;
    let refresh: Awaited<ReturnType<typeof issueWebSessionRefreshToken>>;
    try {
      const issued = await db.transaction(async (tx) => {
        if (options?.revokeCookieToken) {
          await revokeWebSessionRefreshTokenInTx(tx, options.revokeCookieToken, { now });
        }
        const projected = await issueInfluenceSession(tx, user, {
          authenticatedAt: authenticatedAtSeconds,
          requestUserAgent,
        });
        const issuedRefresh = await issueWebSessionRefreshToken(tx, user.id, {
          authenticatedAt: new Date(authenticatedAtSeconds * 1000),
          now,
        });
        return { session: projected, refresh: issuedRefresh };
      });
      session = issued.session;
      refresh = issued.refresh;
    } catch (err) {
      if (isCloudAuthStateActive()) {
        try {
          await syncUserAuthSnapshotToCloud(db, user.id, { nowMs: now.getTime() });
        } catch (syncErr) {
          console.error(
            "[auth] Failed to synchronize user snapshot after SQL session issuance failure:",
            syncErr instanceof Error ? syncErr.message : syncErr,
          );
        }
      }
      throw err;
    }
    if (isCloudAuthStateActive()) {
      try {
        await syncUserAuthSnapshotToCloud(db, user.id, { nowMs: now.getTime() });
        if (options?.revokeCookieToken) {
          await revokeWebSessionRefreshToken(db, options.revokeCookieToken, { now });
        }
        await mirrorIssuedWebRefreshTokenToCloud(refresh, user.id, {
          authenticatedAt: new Date(authenticatedAtSeconds * 1000),
          now,
        });
      } catch (err) {
        console.error("[auth] Failed to persist session to DynamoDB auth state:", err instanceof Error ? err.message : err);
        return authStateUnavailableResponse(c, err);
      }
    }
    try {
      session.user.analyticsPreference = await enforceRequestGpcOnAnalyticsPreference(
        c,
        user.id,
        session.user.analyticsPreference,
      );
    } catch (err) {
      if (isDynamoAuthUnavailableError(err)) {
        return authStateUnavailableResponse(c, err);
      }
      throw err;
    }
    c.header("Cache-Control", "private, no-store");
    setWebRefreshCookie(c, refresh.refreshToken, refresh.maxAge);
    return c.json(session);
  }

  async function issueBrowserSessionResponseFromSnapshot(
    c: Context,
    snapshot: CloudUserAuthSnapshot,
    options?: { authenticatedAt?: number; revokeCookieToken?: string },
  ): Promise<Response> {
    const now = new Date(nowMs());
    const authenticatedAtSeconds = options?.authenticatedAt ?? Math.floor(now.getTime() / 1000);
    const requestUserAgent = c.req.header("User-Agent") ?? null;
    if (options?.revokeCookieToken) {
      await revokeWebSessionRefreshToken(db, options.revokeCookieToken, {
        now,
        ensureDatabaseReady: dependencies.ensureDatabaseReady,
      });
    }
    const session = await issueInfluenceSessionFromSnapshot(snapshot, {
      authenticatedAt: authenticatedAtSeconds,
      requestUserAgent,
    });
    try {
      session.user.analyticsPreference = await enforceRequestGpcOnAnalyticsPreference(
        c,
        snapshot.userId,
        session.user.analyticsPreference,
      );
    } catch (err) {
      if (isDynamoAuthUnavailableError(err)) {
        return authStateUnavailableResponse(c, err);
      }
      throw err;
    }
    const refresh = await issueCloudWebSessionRefreshToken(snapshot.userId, {
      authenticatedAt: new Date(authenticatedAtSeconds * 1000),
      now,
    });
    c.header("Cache-Control", "private, no-store");
    setWebRefreshCookie(c, refresh.refreshToken, refresh.maxAge);
    return c.json(session);
  }

  app.get("/api/auth/signup-availability", async c => {
    c.header("Cache-Control", "private, no-store");
    const campaignCookie = getCookie(c, CAMPAIGN_COOKIE);
    try {
      if (!campaignCookie) {
        const result = await readPublicSignupBucketProjection(db, projectionReadOptions);
        c.header(PROJECTION_HEADER, result.source);
        c.header(DATABASE_STATE_HEADER, result.dbState);
        return c.json(computeSignupAvailabilityFromBucketState(result.data.bucket, nowMs()));
      }
      const cloudCampaignActive = await hasActiveCampaignSessionZeroDb(campaignCookie, nowMs());
      if (cloudCampaignActive === true) {
        const result = await readPublicSignupBucketProjection(db, projectionReadOptions);
        c.header(PROJECTION_HEADER, result.source);
        c.header(DATABASE_STATE_HEADER, result.dbState);
        return c.json({ rate: result.data.bucket.rate, available: true, nextAvailableAt: null });
      }
      if (cloudCampaignActive === false) {
        const result = await readPublicSignupBucketProjection(db, projectionReadOptions);
        const bucketAvailability = computeSignupAvailabilityFromBucketState(result.data.bucket, nowMs());
        if (bucketAvailability.available || !isValidCampaignCookieFormat(campaignCookie)) {
          c.header(PROJECTION_HEADER, result.source);
          c.header(DATABASE_STATE_HEADER, result.dbState);
          return c.json(bucketAvailability);
        }
        // Ordinary bucket is closed and a well-formed campaign cookie missed DynamoDB
        // (e.g., pre-deployment SQL-only session or transient mirror write failure): verify in SQL.
      }
      const dbState = dependencies.ensureDatabaseReady ? await dependencies.ensureDatabaseReady() : "warm";
      c.header(PROJECTION_HEADER, "miss");
      c.header(DATABASE_STATE_HEADER, dbState);
      return c.json(await signupAvailability(db, campaignCookie));
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        dependencies.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  app.post("/api/auth/signup-campaign/session", async c => {
    c.header("Cache-Control", "private, no-store");
    const body = await parseJsonBody(c, "campaign session");
    const existingCookie = getCookie(c, CAMPAIGN_COOKIE);
    try {
      const zeroDb = await issueCampaignSessionZeroDb(body?.code, existingCookie, nowMs());
      if (zeroDb.hit) {
        c.header(DATABASE_STATE_HEADER, "bypassed");
        if (!zeroDb.session) return c.json({ error: "This signup campaign is unavailable." }, 404);
        if (!zeroDb.session.existing) setCookie(c, CAMPAIGN_COOKIE, zeroDb.session.token, {
          httpOnly: true, sameSite: "Lax", secure: process.env.NODE_ENV === "production",
          path: "/api", maxAge: zeroDb.session.maxAge,
        });
        return c.json({ available: true });
      }
      const dbState = dependencies.ensureDatabaseReady ? await dependencies.ensureDatabaseReady() : "warm";
      c.header(DATABASE_STATE_HEADER, dbState);
      const session = await issueCampaignSession(db, body?.code, existingCookie);
      if (!session) return c.json({ error: "This signup campaign is unavailable." }, 404);
      if (!session.existing) setCookie(c, CAMPAIGN_COOKIE, session.token, {
        httpOnly: true, sameSite: "Lax", secure: process.env.NODE_ENV === "production",
        path: "/api", maxAge: session.maxAge,
      });
      return c.json({ available: true });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        dependencies.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  app.post("/api/auth/signup-warm", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const limited = await enforcePreVerificationLimit(c, managedRateLimiter);
    if (limited) return limited;
    const rawBody = await parseJsonBody(c, "POST /api/auth/signup-warm");
    if (!rawBody || Array.isArray(rawBody)) {
      return c.json({ error: "Invalid request" }, 400);
    }
    const keys = Object.keys(rawBody);
    if (keys.length !== 1 || keys[0] !== "turnstileToken") {
      return c.json({ error: "Invalid request" }, 400);
    }
    const rawToken = rawBody.turnstileToken;
    if (typeof rawToken !== "string" || rawToken.length === 0 || rawToken.length > 2048 || rawToken.startsWith("hsp1.")) {
      throw new SignupAdmissionError(
        "SIGNUP_VERIFICATION_REQUIRED",
        "Complete human verification to create an account.",
        403,
      );
    }
    const proofDigest = await (dependencies.verifySignupHuman ?? verifySignupHuman)(rawToken);
    const signupProof = mintSignedSignupProof(proofDigest, nowMs());

    // Human verification just cleared: wake PostgreSQL in the background ASAP so
    // Aurora is already warming before the user clicks Create account.
    const currentDbStatus = dependencies.getDatabaseWakeStatus?.().db ?? "warm";
    if (dependencies.ensureDatabaseReady && currentDbStatus !== "warm") {
      void dependencies.ensureDatabaseReady().catch(() => {
        dependencies.onDatabaseWakeFailure?.();
      });
    }
    return c.json({
      verified: true,
      signupProof,
      db: currentDbStatus === "warm" ? "warm" : "waking",
    });
  });

  async function prepareSignup(c: Context, token: unknown) {
    const campaign = getCookie(c, CAMPAIGN_COOKIE);
    const hasSubmittedToken = typeof token === "string" && token.length > 0 && token.length <= 2048;
    const humanSessionCookie = getCookie(c, HUMAN_SESSION_COOKIE);
    const visitorHash = humanSessionCookie || (hasSubmittedToken && token.startsWith("hhs1."))
      ? await readAnonymousVisitorHash(c)
      : null;
    let result: string | SignupAdmissionError = new SignupAdmissionError(
      "SIGNUP_VERIFICATION_REQUIRED", "Complete human verification to create an account.", 403);
    if (hasSubmittedToken) {
      try {
        if (token.startsWith("hhs1.")) {
          const signedSession = verifySignedHumanSession(token, visitorHash, nowMs());
          if (!signedSession) {
            throw new SignupAdmissionError(
              "SIGNUP_VERIFICATION_REQUIRED",
              "Complete a fresh human verification.",
              403,
            );
          }
          const allowed = await managedRateLimiter.takeSignupProof(signedSession.jti);
          if (!allowed) {
            throw new SignupAdmissionError(
              "SIGNUP_VERIFICATION_REQUIRED",
              "Complete a fresh human verification.",
              403,
            );
          }
          result = signedSession.jti;
        } else {
          const signedDigest = verifySignedSignupProof(token, nowMs());
          if (signedDigest !== null) {
            const allowed = await managedRateLimiter.takeSignupProof(signedDigest);
            if (!allowed) {
              throw new SignupAdmissionError(
                "SIGNUP_VERIFICATION_REQUIRED",
                "Complete a fresh human verification.",
                403,
              );
            }
            result = signedDigest;
          } else {
            result = await (dependencies.verifySignupHuman ?? verifySignupHuman)(token);
          }
        }
      } catch (error) {
        if (!(error instanceof SignupAdmissionError)) throw error;
        result = error;
      }
    } else if (humanSessionCookie) {
      const verifiedSession = verifySignedHumanSession(humanSessionCookie, visitorHash, nowMs());
      if (verifiedSession) {
        const allowed = await managedRateLimiter.takeSignupProof(verifiedSession.jti);
        if (allowed) {
          result = verifiedSession.jti;
        }
      } else if (!dependencies.verifySignupHuman && isLocalDevTurnstileDisabled()) {
        result = createLocalDevSignupProofDigest();
      }
    } else if (!dependencies.verifySignupHuman && isLocalDevTurnstileDisabled()) {
      result = createLocalDevSignupProofDigest();
    }
    let moderationChecked = false;
    let moderationAvailable = true;
    type SignupTransaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
    async function runModerationAvailabilityCheck(): Promise<boolean> {
      const startedAt = Date.now();
      const available = await checkModerationAvailable();
      if (!available) {
        markApiFailure(c, "app_unavailable");
        await recordPublicIdentityModerationEvent(db, {
          userId: null,
          surface: "signup_gate",
          outcome: "unavailable",
          failureReason: "moderation_endpoint_unavailable",
          durationMs: Date.now() - startedAt,
        });
      }
      return available;
    }
    return {
      hasSubmittedToken,
      hasCampaignCookie: Boolean(campaign),
      verifiedHumanProof: typeof result === "string",
      verificationError: typeof result === "string" ? null : result,
      ensureModerationAvailable: async (provider: "clerk" | "privy" | "farcaster", subject: string) => {
        if (typeof result !== "string" || moderationChecked) return;
        const precheck = await precheckNewSignupForModeration(db, provider, subject, result);
        if (precheck.proofConsumed) {
          result = new SignupAdmissionError(
            "SIGNUP_VERIFICATION_REQUIRED",
            "Complete a fresh human verification.",
            403,
          );
          return;
        }
        if (!precheck.shouldCheckModeration) {
          return;
        }
        moderationChecked = true;
        moderationAvailable = await runModerationAvailabilityCheck();
        if (!moderationAvailable) {
          result = new SignupAdmissionError(
            "MODERATION_UNAVAILABLE",
            ACCOUNT_CREATION_MODERATION_UNAVAILABLE_MESSAGE,
            503,
          );
        }
      },
      checkInviteRequired: async (tx: SignupTransaction) => {
        const status = await signupAvailability(tx, campaign);
        if (!status.available) throw new SignupAdmissionError(
          "SIGNUP_LIMIT_REACHED", "Signups are full.", 429, status.nextAvailableAt!);
        return inviteIsRequired(tx);
      },
      commit: async (tx: SignupTransaction) => {
        if (typeof result !== "string") throw result;
        if (!moderationChecked) {
          moderationChecked = true;
          moderationAvailable = await runModerationAvailabilityCheck();
        }
        if (!moderationAvailable) {
          throw new SignupAdmissionError(
            "MODERATION_UNAVAILABLE",
            ACCOUNT_CREATION_MODERATION_UNAVAILABLE_MESSAGE,
            503,
          );
        }
        await admitSignup(tx, result, campaign);
      },
    };
  }

  app.delete("/api/account", requireAuth(db, { allowPendingLegalAcceptance: true }), async c => {
    const body = await parseJsonBody(c, "DELETE /api/account");
    if (!body || Array.isArray(body) || body.confirmation !== "DELETE" || Object.keys(body).length !== 1) {
      return c.json({ error: "Confirm account deletion by typing DELETE" }, 400);
    }
    const session = await verifySessionToken(c.req.header("Authorization")!.slice(7));
    if (!session || session.authenticatedAt < nowMs() / 1000 - 600) {
      return c.json({ error: "Sign out and sign in again before deleting your account.", code: "REAUTH_REQUIRED" }, 403);
    }
    c.header("Cache-Control", "no-store");
    try {
      const result = await deleteAccount(db, c.get("user").id);
      clearWebRefreshCookie(c);
      return c.json({ ...result, status: "deleted", providerCleanup: "pending" }, 202);
    } catch (error) {
      if (!(error instanceof ProtectedAccountError)) throw error;
      return c.json({ error: error.message }, 403);
    }
  });
  const verifyPrivyAccessToken = dependencies.verifyPrivyToken ?? verifyPrivyToken;
  const loadPrivyUser = dependencies.getPrivyUser ?? getPrivyUser;
  const inviteIsRequired = dependencies.isInviteRequired ?? isInviteRequired;
  const redeemCode = dependencies.redeemInviteCode ?? redeemInviteCode;
  const compatibilityBridgeEnabled = dependencies.compatibilityBridgeEnabled
    ?? readPrivyCompatibilityBridgeEnabled();
  const managedAuthMode = dependencies.managedAuthMode ?? readManagedAuthMode();
  const clerkVerifier = dependencies.clerkVerifier
    ?? createConfiguredClerkVerifier(managedAuthMode);
  const privyVerifier = createPrivyAuthenticationVerifier({
    verifyAccessToken: verifyPrivyAccessToken,
    loadUser: loadPrivyUser,
    timeoutMs: dependencies.privyTimeoutMs,
  });
  const farcasterVerifier = dependencies.farcasterVerifier
    ?? createDefaultFarcasterAuthenticationVerifier();
  const managedRateLimiter = new AuthRateLimiter(
    dependencies.managedRateLimits ?? {
      preVerification: 30,
      postVerification: 20,
      windowMs: 60_000,
    },
    dependencies.now ?? Date.now,
  );

  // -------------------------------------------------------------------------
  // POST /api/auth/login — exchange Privy token for session JWT
  // -------------------------------------------------------------------------

  app.post("/api/auth/login", async (c) => {
    const request = await readStrictTokenRequest(c, [
      "token",
      "intent",
      "inviteCode",
      "acceptTerms",
      "termsVersion",
      "privacyVersion",
      "deploymentSha",
      "turnstileToken",
      "attribution",
      "analytics",
      "analyticsExplicit",
      "posthogSessionId",
      "advertising",
      "advertisingExplicit",
    ]);
    if (!request.ok) return request.response;
    const { body } = request;
    if (body.intent !== "sign_in" && body.intent !== "create_account") {
      return c.json({ error: "Invalid request" }, 400);
    }
    const legalConsent = readCurrentLegalConsent(body);
    if (
      (
        body.intent === "sign_in"
        && (legalConsent !== "absent" || body.inviteCode !== undefined)
      )
      || (body.intent === "create_account" && legalConsent !== "accepted")
    ) {
      return staleLegalVersionResponse(c);
    }

    const preLimited = await enforcePreVerificationLimit(c, managedRateLimiter);
    if (preLimited) return preLimited;

    const verification = await privyVerifier.verify(body.token);
    if (verification.status === "invalid") {
      return c.json({ error: "Invalid Privy token" }, 401);
    }
    const subject = verification.status === "verified"
      ? verification.evidence.subject
      : verification.subject;
    if (subject === null) {
      return c.json({
        error: "Authentication provider profile is temporarily unavailable",
        code: "AUTH_PROVIDER_UNAVAILABLE",
      }, 503);
    }

    const provider = verification.status === "verified"
      ? verification.evidence.provider
      : verification.provider;
    const postLimited = await enforcePostVerificationLimit(c, managedRateLimiter, `${provider}:${subject}`);
    if (postLimited) return postLimited;

    const signup = await prepareSignup(c, body.intent === "create_account" ? body.turnstileToken : undefined);
    if (body.intent === "create_account") {
      if (!signup.verifiedHumanProof && !signup.hasSubmittedToken && !signup.hasCampaignCookie) {
        const preflight = await preflightUnverifiedSignup(c, body.inviteCode);
        if (preflight) return preflight;
      }
      if (!signup.verifiedHumanProof && signup.hasSubmittedToken && signup.verificationError) {
        throw signup.verificationError;
      }
      await ensureAuthDbReady(c);
      await signup.ensureModerationAvailable(provider, subject);
    } else {
      await ensureAuthDbReady(c);
    }
    const preferredProviderSafetyId = body.intent === "create_account"
      ? await readAnonymousProviderSafetyIdCookie(c)
      : undefined;
    const authentication = await resolveAccountAuthentication(db, {
      provider,
      subject,
      evidence: verification.status === "verified" ? verification.evidence : null,
      compatibilityBridgeEnabled,
      allowAccountCreation: body.intent === "create_account",
      preferredProviderSafetyId,
      checkInviteRequired: signup.checkInviteRequired,
      redeemInvite: typeof body.inviteCode === "string"
        ? (tx, userId) => redeemCode(tx, body.inviteCode!, userId)
        : undefined,
      beforeCommit: body.intent === "create_account"
        ? async (tx, userId) => {
          await signup.commit(tx);
          await recordCurrentLegalAcceptance(tx, userId, "account_creation", body.deploymentSha as string);
        }
        : undefined,
    });

    if (authentication.status === "profile_unavailable") {
      return c.json({
        error: "Authentication provider profile is temporarily unavailable",
        code: "AUTH_PROVIDER_UNAVAILABLE",
      }, 503);
    }
    if (authentication.status === "link_required") {
      return c.json({
        error: "This sign-in method must be linked to the existing account",
        code: "ACCOUNT_LINK_REQUIRED",
      }, 409);
    }
    if (authentication.status === "invite_required") {
      return c.json({
        error: "Invite code required",
        code: "INVITE_REQUIRED",
      }, 403);
    }
    if (authentication.status === "invalid_invite") {
      return c.json({
        error: "Invalid or already used invite code",
        code: "INVALID_INVITE_CODE",
      }, 403);
    }
    if (authentication.status === "support_blocked") {
      return c.json({
        error: "This account needs support before it can sign in",
        code: "ACCOUNT_SUPPORT_REQUIRED",
      }, 409);
    }
    if (
      authentication.status === "setup_incomplete"
      || authentication.status === "reauth_required"
    ) {
      if (authentication.status === "setup_incomplete") {
        return c.json({
          error: "This verified sign-in is not connected to a House account",
          code: "ACCOUNT_CREATION_REQUIRED",
        }, 409);
      }
      return c.json({
        error: "Authentication could not be completed",
        code: "ACCOUNT_SUPPORT_REQUIRED",
      }, 409);
    }
    if (body.intent === "create_account" && !authentication.created) {
      return accountAlreadyExistsResponse(c);
    }
    if (authentication.created) {
      await refreshPublicProjectionsBestEffort(
        db,
        { kind: "auth_settings_changed" },
        dependencies.store ? { store: dependencies.store } : {},
      );
    }
    await recordAuthenticationTracking(db, {
      userId: authentication.user.id, publicId: authentication.user.publicId,
      created: authentication.created, analytics: requestedAnalytics(body.analytics), analyticsExplicit: body.analyticsExplicit, advertising: requestedAdvertising(c, body.advertising), advertisingExplicit: body.advertisingExplicit, attribution: body.attribution, userAgent: c.req.header("User-Agent"),
      posthogSessionId: requestPosthogSessionId(c.req.raw.headers, body.posthogSessionId),
    });
    return issueBrowserSessionResponse(c, authentication.user);
  });

  // -------------------------------------------------------------------------
  // POST /api/auth/farcaster/login — exchange Quick Auth JWT for session JWT
  // -------------------------------------------------------------------------

  app.post("/api/auth/farcaster/login", async (c) => {
    const request = await readStrictTokenRequest(c, ["token", "inviteCode", "turnstileToken",
      "analytics", "analyticsExplicit", "advertising", "advertisingExplicit", "attribution", "posthogSessionId"]);
    if (!request.ok) return request.response;
    const { body } = request;

    const domain = resolveFarcasterAuthDomain(
      dependencies.farcasterAuthDomain,
      c.req.header("x-forwarded-host") ?? c.req.header("host"),
      c.req.url,
    );
    if (!domain) {
      return c.json({
        error: "Farcaster auth domain is not configured",
        code: "AUTH_PROVIDER_UNAVAILABLE",
      }, 503);
    }

    const preLimited = await enforcePreVerificationLimit(c, managedRateLimiter);
    if (preLimited) return preLimited;

    const verification = await farcasterVerifier.verify(body.token, domain);
    if (verification.status === "invalid") {
      return c.json({ error: "Invalid Farcaster token" }, 401);
    }
    if (verification.status === "profile_unavailable") {
      return c.json({
        error: "Authentication provider profile is temporarily unavailable",
        code: "AUTH_PROVIDER_UNAVAILABLE",
      }, 503);
    }
    const postLimited = await enforcePostVerificationLimit(
      c,
      managedRateLimiter,
      `${verification.evidence.provider}:${verification.evidence.subject}`,
    );
    if (postLimited) return postLimited;

    const signup = await prepareSignup(c, body.turnstileToken);
    if (!signup.verifiedHumanProof && signup.hasSubmittedToken && signup.verificationError) {
      throw signup.verificationError;
    }
    await ensureAuthDbReady(c);
    await signup.ensureModerationAvailable(
      verification.evidence.provider,
      verification.evidence.subject,
    );
    const preferredProviderSafetyId = await readAnonymousProviderSafetyIdCookie(c);
    const authentication = await resolveAccountAuthentication(db, {
      provider: verification.evidence.provider,
      subject: verification.evidence.subject,
      evidence: verification.evidence,
      compatibilityBridgeEnabled: true,
      preferredProviderSafetyId,
      beforeCommit: signup.commit,
      checkInviteRequired: signup.checkInviteRequired,
      redeemInvite: typeof body.inviteCode === "string"
        ? (tx, userId) => redeemCode(tx, body.inviteCode as string, userId)
        : undefined,
    });

    if (authentication.status === "profile_unavailable") {
      return c.json({
        error: "Authentication provider profile is temporarily unavailable",
        code: "AUTH_PROVIDER_UNAVAILABLE",
      }, 503);
    }
    if (authentication.status === "link_required") {
      return c.json({
        error: "This sign-in method must be linked to the existing account",
        code: "ACCOUNT_LINK_REQUIRED",
      }, 409);
    }
    if (authentication.status === "invite_required") {
      return c.json({
        error: "Invite code required",
        code: "INVITE_REQUIRED",
      }, 403);
    }
    if (authentication.status === "invalid_invite") {
      return c.json({
        error: "Invalid or already used invite code",
        code: "INVALID_INVITE_CODE",
      }, 403);
    }
    if (
      authentication.status === "support_blocked"
      || authentication.status === "setup_incomplete"
      || authentication.status === "reauth_required"
    ) {
      return c.json({
        error: "This account needs support before it can sign in",
        code: "ACCOUNT_SUPPORT_REQUIRED",
      }, 409);
    }
    if (authentication.created) {
      await refreshPublicProjectionsBestEffort(
        db,
        { kind: "auth_settings_changed" },
        dependencies.store ? { store: dependencies.store } : {},
      );
      await recordAuthenticationTracking(db, {
        userId: authentication.user.id, publicId: authentication.user.publicId,
        created: authentication.created, analytics: requestedAnalytics(body.analytics), analyticsExplicit: body.analyticsExplicit,
        advertising: requestedAdvertising(c, body.advertising), advertisingExplicit: body.advertisingExplicit,
        attribution: body.attribution, userAgent: c.req.header("User-Agent"),
        posthogSessionId: requestPosthogSessionId(c.req.raw.headers, body.posthogSessionId),
      });
    }
    return issueBrowserSessionResponse(c, authentication.user);
  });

  app.post("/api/auth/managed/exchange", async (c) => {
    const availability = managedRouteAvailability(c, managedAuthMode, clerkVerifier);
    if (availability) return availability;
    const request = await readStrictTokenRequest(c, ["token"]);
    if (!request.ok) return request.response;
    const verification = await verifyManagedEvidence(
      c,
      clerkVerifier!,
      managedRateLimiter,
      request.body.token,
    );
    if (!verification.ok) return verification.response;

    return managedOutcomeResponse(
      c,
      await exchangeExistingAccountAuthentication(db, verification.evidence),
      issueBrowserSessionResponse,
    );
  });

  app.post("/api/auth/managed/create", async (c) => {
    const availability = managedMutationAvailability(
      c,
      managedAuthMode,
      clerkVerifier,
    );
    if (availability) return availability;
    const request = await readStrictTokenRequest(
      c,
      [
        "token",
        "inviteCode",
        "acceptTerms",
        "termsVersion",
        "privacyVersion",
        "deploymentSha",
        "turnstileToken",
        "attribution",
        "analytics",
        "analyticsExplicit",
        "posthogSessionId",
        "advertising",
        "advertisingExplicit",
      ],
      "acceptTerms",
    );
    if (!request.ok) return request.response;
    if (readCurrentLegalConsent(request.body) !== "accepted") {
      return staleLegalVersionResponse(c);
    }
    const verification = await verifyManagedEvidence(
      c,
      clerkVerifier!,
      managedRateLimiter,
      request.body.token,
    );
    if (!verification.ok) return verification.response;

    const signup = await prepareSignup(c, request.body.turnstileToken);
    if (!signup.verifiedHumanProof && !signup.hasSubmittedToken && !signup.hasCampaignCookie) {
      const preflight = await preflightUnverifiedSignup(c, request.body.inviteCode);
      if (preflight) return preflight;
    }
    if (!signup.verifiedHumanProof && signup.hasSubmittedToken && signup.verificationError) {
      throw signup.verificationError;
    }
    await ensureAuthDbReady(c);
    await signup.ensureModerationAvailable(
      verification.evidence.provider,
      verification.evidence.subject,
    );
    const preferredProviderSafetyId = await readAnonymousProviderSafetyIdCookie(c);
    const outcome = await createManagedAccountAuthentication(
      db,
      verification.evidence,
      {
        preferredProviderSafetyId,
        checkInviteRequired: signup.checkInviteRequired,
        redeemInvite: typeof request.body.inviteCode === "string"
          ? (tx, userId) => redeemCode(
            tx,
            request.body.inviteCode!,
            userId,
          )
          : undefined,
        beforeCommit: async (tx, userId) => {
          await signup.commit(tx);
          await recordCurrentLegalAcceptance(tx, userId, "account_creation", request.body.deploymentSha!);
        },
      },
    );
    if (outcome.status === "authenticated" && !outcome.created) {
      return accountAlreadyExistsResponse(c);
    }
    if (outcome.status === "authenticated" && outcome.created) {
      await refreshPublicProjectionsBestEffort(
        db,
        { kind: "auth_settings_changed" },
        dependencies.store ? { store: dependencies.store } : {},
      );
      await recordAuthenticationTracking(db, {
        userId: outcome.user.id, publicId: outcome.user.publicId, created: true,
        analytics: requestedAnalytics(request.body.analytics), analyticsExplicit: request.body.analyticsExplicit, advertising: requestedAdvertising(c, request.body.advertising), advertisingExplicit: request.body.advertisingExplicit, attribution: request.body.attribution, userAgent: c.req.header("User-Agent"),
        posthogSessionId: requestPosthogSessionId(c.req.raw.headers, request.body.posthogSessionId),
      });
    }
    if (outcome.status === "invite_required") {
      return c.json({
        error: "Invite code required",
        code: "INVITE_REQUIRED",
      }, 403);
    }
    if (outcome.status === "invalid_invite") {
      return c.json({
        error: "Invalid or already used invite code",
        code: "INVALID_INVITE_CODE",
      }, 403);
    }
    return managedOutcomeResponse(c, outcome, issueBrowserSessionResponse);
  });

  app.post("/api/auth/managed/link", async (c) => {
    const availability = managedMutationAvailability(
      c,
      managedAuthMode,
      clerkVerifier,
    );
    if (availability) return availability;
    const request = await readStrictTokenRequest(
      c,
      ["token", "privyToken", "confirm"],
      "confirm",
    );
    if (!request.ok) return request.response;
    const influenceSession = await readInfluenceSession(c, db);
    if (influenceSession.status === "legal_acceptance_required") {
      return legalAcceptanceRequiredResponse(c);
    }
    const influenceUserId = influenceSession.status === "authenticated"
      ? influenceSession.userId
      : null;
    const verification = await verifyManagedEvidence(
      c,
      clerkVerifier!,
      managedRateLimiter,
      request.body.token,
      (evidence) => influenceUserId ?? evidence.subject,
    );
    if (!verification.ok) return verification.response;

    let ownerEvidence;
    if (request.body.privyToken) {
      const ownerVerification = await privyVerifier.verify(request.body.privyToken);
      if (ownerVerification.status === "profile_unavailable") {
        return c.json({
          error: "Authentication provider is temporarily unavailable",
          code: "AUTH_PROVIDER_UNAVAILABLE",
        }, 503);
      }
      if (ownerVerification.status !== "verified") {
        return c.json({
          error: "Wallet reauthentication is required",
          code: "WALLET_REAUTH_REQUIRED",
        }, 401);
      }
      ownerEvidence = ownerVerification.evidence;
    }

    return managedOutcomeResponse(
      c,
      await linkManagedAuthenticationCredential(db, {
        userId: influenceUserId ?? undefined,
        evidence: verification.evidence,
        privyOwnerEvidence: ownerEvidence,
      }),
      issueBrowserSessionResponse,
    );
  });

  app.post("/api/auth/privy/link", async (c) => {
    const availability = managedMutationAvailability(
      c,
      managedAuthMode,
      clerkVerifier,
    );
    if (availability) return availability;
    const influenceSession = await readInfluenceSession(c, db);
    if (influenceSession.status === "legal_acceptance_required") {
      return legalAcceptanceRequiredResponse(c);
    }
    if (influenceSession.status !== "authenticated") {
      return c.json({
        error: "Authentication required",
        code: "INFLUENCE_AUTH_REQUIRED",
      }, 401);
    }
    const influenceUserId = influenceSession.userId;
    const request = await readStrictTokenRequest(
      c,
      ["token", "confirm"],
      "confirm",
    );
    if (!request.ok) return request.response;
    const verification = await privyVerifier.verify(request.body.token);
    if (verification.status === "profile_unavailable") {
      return c.json({
        error: "Authentication provider is temporarily unavailable",
        code: "AUTH_PROVIDER_UNAVAILABLE",
      }, 503);
    }
    if (verification.status !== "verified") {
      return c.json({
        error: "Privy reauthentication is required",
        code: "PRIVY_REAUTH_REQUIRED",
      }, 401);
    }
    return managedOutcomeResponse(
      c,
      await linkPrivyAuthenticationCredential(db, {
        userId: influenceUserId,
        evidence: verification.evidence,
      }),
      issueBrowserSessionResponse,
    );
  });

  // -------------------------------------------------------------------------
  // GET /api/auth/check-invite — check if invite codes are required
  // -------------------------------------------------------------------------

  app.get("/api/auth/invite-required", async (c) => {
    c.header("Cache-Control", "private, no-store");
    try {
      if (dependencies.isInviteRequired) {
        const required = await inviteIsRequired(db);
        return c.json({ required });
      }
      const result = await readPublicInviteRequiredProjection(db, projectionReadOptions);
      c.header(PROJECTION_HEADER, result.source);
      c.header(DATABASE_STATE_HEADER, result.dbState);
      return c.json({ required: result.data.required });
    } catch (error) {
      if (isTransientDatabaseWakeError(error)) {
        dependencies.onDatabaseWakeFailure?.();
        return databaseWakingResponse(c, error);
      }
      throw error;
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/auth/me — get current authenticated user
  // -------------------------------------------------------------------------

  app.get("/api/auth/me", requireAuth(db, {
    allowPendingLegalAcceptance: true,
    ensureDatabaseReady: dependencies.ensureDatabaseReady,
  }), async (c) => {
    const user = c.get("authContextUser");
    const snapshot = c.get("authSnapshot");
    const roles = c.get("userRoles") ?? [];
    const permissions = c.get("userPermissions") ?? [];
    const requestUserAgent = c.req.header("User-Agent") ?? null;
    const requestUaHash = hashWebUserAgent(requestUserAgent);

    let loginMethods: CloudUserAuthSnapshot["loginMethods"];
    let walletOnlyConnection: boolean;
    let walletOnlyLoginAddress: string | null;
    let legal: ReturnType<typeof projectSnapshotLegalAcceptance>;
    let analyticsPreference: PublicAnalyticsPreference | null;

    if (snapshot) {
      loginMethods = snapshot.loginMethods;
      const walletOnly = projectSnapshotWalletOnlyConnection(snapshot);
      walletOnlyConnection = walletOnly.walletOnlyConnection;
      walletOnlyLoginAddress = walletOnly.walletOnlyLoginAddress;
      legal = projectSnapshotLegalAcceptance(snapshot);
      try {
        analyticsPreference = await enforceRequestGpcOnAnalyticsPreference(
          c,
          user.id,
          projectSnapshotAnalyticsPreference(snapshot, requestUserAgent),
        );
      } catch (error) {
        if (isDynamoAuthUnavailableError(error)) {
          return authStateUnavailableResponse(c, error);
        }
        throw error;
      }
    } else {
      const [credentialState, hasConnectedEmail, currentLegal, prefRow] = await Promise.all([
        projectCredentialAuthState(db, user.id),
        hasConnectedAccountEmail(db, user.id),
        projectCurrentLegalAcceptance(db, user.id),
        db
          .select({
            analytics: schema.userAnalyticsPreferences.analytics,
            advertising: schema.userAnalyticsPreferences.advertising,
            analyticsExplicit: schema.userAnalyticsPreferences.analyticsExplicit,
            advertisingExplicit: schema.userAnalyticsPreferences.advertisingExplicit,
            updatedAt: schema.userAnalyticsPreferences.updatedAt,
            webUserAgent: schema.userAnalyticsPreferences.webUserAgent,
          })
          .from(schema.userAnalyticsPreferences)
          .where(eq(schema.userAnalyticsPreferences.userId, user.id))
          .limit(1)
          .then((rows) => rows[0] ?? null),
      ]);
      loginMethods = credentialState.loginMethods;
      const walletOnly = computeWalletOnlyConnection({
        privyLoginWallets: credentialState.privyLoginWallets,
        hasConnectedEmail,
        loginMethods: credentialState.loginMethods,
      });
      walletOnlyConnection = walletOnly.walletOnlyConnection;
      walletOnlyLoginAddress = walletOnly.walletOnlyLoginAddress;
      legal = currentLegal;
      const initialPref: PublicAnalyticsPreference | null = prefRow
        ? {
          analytics: prefRow.analytics === true,
          advertising: prefRow.advertising === true,
          version: prefRow.updatedAt,
          analyticsExplicit: prefRow.analyticsExplicit === true,
          advertisingExplicit: prefRow.advertisingExplicit === true,
          webUserAgentSynced: prefRow.advertising !== true
            || hashWebUserAgent(prefRow.webUserAgent) === requestUaHash,
        }
        : null;
      analyticsPreference = await enforceRequestGpcOnAnalyticsPreference(c, user.id, initialPref);
    }

    const isAdmin =
      roles.includes("sysop") ||
      roles.includes("admin") ||
      permissions.includes("view_admin");

    return c.json({
      id: user.id,
      walletAddress: user.walletAddress,
      ...projectAuthenticatedPublicIdentity(user),
      isAdmin,
      roles,
      permissions,
      loginMethods,
      walletOnlyConnection,
      walletOnlyLoginAddress,
      legal,
      analyticsPreference,
    });
  });

  // -------------------------------------------------------------------------
  // POST /api/auth/refresh — rotate refresh cookie into a fresh session JWT
  // -------------------------------------------------------------------------

  app.post("/api/auth/refresh", async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!isTrustedCookieAuthOrigin(c)) {
      return c.json({
        error: "Invalid request origin",
        code: "AUTH_ORIGIN_FORBIDDEN",
      }, 403);
    }

    const refreshBody = await readOptionalRefreshRequest(c);
    if (!refreshBody.ok) return refreshBody.response;
    const { expectedUserId, rebind } = refreshBody.body;

    const now = new Date(nowMs());
    const cookieToken = getCookie(c, WEB_SESSION_REFRESH_COOKIE);
    const bearer = extractBearerToken(c.req.header("Authorization"));

    // Explicit cookie rebind after a superseded cross-tab/in-flight login
    // exchange: verify the active Bearer JWT, revoke any mismatched stale
    // cookie family, and mint a fresh refresh cookie bound to the active user.
    if (rebind) {
      if (!bearer) {
        return c.json({
          error: "Authentication required",
          code: "SESSION_REFRESH_MISSING",
        }, 401);
      }
      const session = await verifySessionToken(bearer);
      if (!session) {
        return c.json({
          error: "Invalid or expired session",
          code: "SESSION_REFRESH_INVALID",
        }, 401);
      }
      if (expectedUserId && session.userId !== expectedUserId) {
        return c.json({
          error: "Refresh session does not match active account",
          code: "SESSION_REFRESH_ACCOUNT_MISMATCH",
        }, 401);
      }
      if (isCloudAuthStateActive()) {
        const snapshot = await resolveUserAuthSnapshot(db, session.userId, {
          ensureDatabaseReady: dependencies.ensureDatabaseReady,
          nowMs: now.getTime(),
        });
        if (
          !isSnapshotActiveHuman(snapshot)
          || (snapshot.revokedBeforeMs > 0 && session.issuedAt < Math.floor(snapshot.revokedBeforeMs / 1000))
        ) {
          return c.json({
            error: "Invalid or expired session",
            code: "SESSION_REFRESH_INVALID",
          }, 401);
        }
        return issueBrowserSessionResponseFromSnapshot(c, snapshot, {
          authenticatedAt: session.authenticatedAt,
          revokeCookieToken: cookieToken,
        });
      }
      const account = await loadActiveHumanAccount(db, session.userId);
      if (!account) {
        return c.json({
          error: "Invalid or expired session",
          code: "SESSION_REFRESH_INVALID",
        }, 401);
      }
      return issueBrowserSessionResponse(c, account, {
        authenticatedAt: session.authenticatedAt,
        revokeCookieToken: cookieToken,
      });
    }

    if (cookieToken) {
      let rotated;
      try {
        rotated = await rotateWebSessionRefreshToken(db, cookieToken, {
          nowFn: nowMs,
          expectedUserId,
          ensureDatabaseReady: dependencies.ensureDatabaseReady,
          requestUserAgent: c.req.header("User-Agent") ?? null,
        });
      } catch (err) {
        if (isDynamoAuthUnavailableError(err)) {
          return authStateUnavailableResponse(c, err);
        }
        throw err;
      }
      if (rotated.status === "ok") {
        if (rotated.refreshToken) {
          setWebRefreshCookie(c, rotated.refreshToken, rotated.maxAge);
        }
        try {
          rotated.session.user.analyticsPreference = await enforceRequestGpcOnAnalyticsPreference(
            c,
            rotated.session.user.id,
            rotated.session.user.analyticsPreference,
          );
        } catch (err) {
          if (isDynamoAuthUnavailableError(err)) {
            return authStateUnavailableResponse(c, err);
          }
          throw err;
        }
        return c.json(rotated.session);
      }
      if (rotated.status === "account_mismatch") {
        // Never switch the active browser session to another user's stale cookie.
        // If the caller also presented a valid Bearer JWT for expectedUserId,
        // revoke the mismatched stale cookie and rebind cleanly.
        if (bearer) {
          const session = await verifySessionToken(bearer);
          if (session && (!expectedUserId || session.userId === expectedUserId)) {
            if (isCloudAuthStateActive()) {
              const snapshot = await resolveUserAuthSnapshot(db, session.userId, {
                ensureDatabaseReady: dependencies.ensureDatabaseReady,
                nowMs: now.getTime(),
              });
              if (
                isSnapshotActiveHuman(snapshot)
                && !(snapshot.revokedBeforeMs > 0 && session.issuedAt < Math.floor(snapshot.revokedBeforeMs / 1000))
              ) {
                return issueBrowserSessionResponseFromSnapshot(c, snapshot, {
                  authenticatedAt: session.authenticatedAt,
                  revokeCookieToken: cookieToken,
                });
              }
            } else {
              const account = await loadActiveHumanAccount(db, session.userId);
              if (account) {
                return issueBrowserSessionResponse(c, account, {
                  authenticatedAt: session.authenticatedAt,
                  revokeCookieToken: cookieToken,
                });
              }
            }
          }
        }
        clearWebRefreshCookie(c);
        return c.json({
          error: "Refresh session does not match active account",
          code: "SESSION_REFRESH_ACCOUNT_MISMATCH",
        }, 401);
      }
      clearWebRefreshCookie(c);
      const code = rotated.status === "reused"
        ? "SESSION_REFRESH_REUSED"
        : rotated.status === "expired"
          ? "SESSION_REFRESH_EXPIRED"
          : "SESSION_REFRESH_INVALID";
      return c.json({ error: "Invalid or expired session", code }, 401);
    }

    // Seamless one-time upgrade for active pre-refresh sessions: if the caller
    // has no refresh cookie yet but holds a valid unexpired Bearer session JWT,
    // establish a refresh token family while preserving its original auth_time.
    if (bearer) {
      const session = await verifySessionToken(bearer);
      if (session) {
        if (expectedUserId && session.userId !== expectedUserId) {
          return c.json({
            error: "Refresh session does not match active account",
            code: "SESSION_REFRESH_ACCOUNT_MISMATCH",
          }, 401);
        }
        if (isCloudAuthStateActive()) {
          const snapshot = await resolveUserAuthSnapshot(db, session.userId, {
            ensureDatabaseReady: dependencies.ensureDatabaseReady,
            nowMs: now.getTime(),
          });
          if (
            isSnapshotActiveHuman(snapshot)
            && !(snapshot.revokedBeforeMs > 0 && session.issuedAt < Math.floor(snapshot.revokedBeforeMs / 1000))
          ) {
            return issueBrowserSessionResponseFromSnapshot(c, snapshot, {
              authenticatedAt: session.authenticatedAt,
            });
          }
        } else {
          const account = await loadActiveHumanAccount(db, session.userId);
          if (account) {
            return issueBrowserSessionResponse(c, account, {
              authenticatedAt: session.authenticatedAt,
            });
          }
        }
      }
    }

    return c.json({
      error: "Refresh session not found",
      code: "SESSION_REFRESH_MISSING",
    }, 401);
  });

  // -------------------------------------------------------------------------
  // POST /api/auth/logout — revoke refresh token family and clear cookie
  // -------------------------------------------------------------------------

  app.post("/api/auth/logout", async (c) => {
    c.header("Cache-Control", "private, no-store");
    if (!isTrustedCookieAuthOrigin(c)) {
      return c.json({
        error: "Invalid request origin",
        code: "AUTH_ORIGIN_FORBIDDEN",
      }, 403);
    }
    const cookieToken = getCookie(c, WEB_SESSION_REFRESH_COOKIE);
    clearWebRefreshCookie(c);
    if (cookieToken) {
      await revokeWebSessionRefreshToken(db, cookieToken, {
        now: new Date(nowMs()),
        ensureDatabaseReady: dependencies.ensureDatabaseReady,
      });
    }
    return c.json({ ok: true });
  });

  app.post("/api/auth/legal-acceptance", requireAuth(db, {
    allowPendingLegalAcceptance: true,
  }), async (c) => {
    const body = await parseJsonBody(c, "POST /api/auth/legal-acceptance");
    if (
      !body
      || typeof body !== "object"
      || Array.isArray(body)
      || Object.keys(body).length !== 4
      || body.acceptTerms !== true
      || readCurrentLegalConsent(body) !== "accepted"
    ) {
      return staleLegalVersionResponse(c);
    }
    const user = c.get("authContextUser");
    const currentSession = await verifySessionToken(c.req.header("Authorization")!.slice(7));
    await recordCurrentLegalAcceptance(
      db,
      user.id,
      "existing_account",
      body.deploymentSha as string,
    );
    try {
      await syncUserAuthSnapshotToCloud(db, user.id);
    } catch (error) {
      if (isDynamoAuthUnavailableError(error)) {
        return authStateUnavailableResponse(c, error);
      }
      throw error;
    }
    return c.json(await issueInfluenceSession(db, user, {
      ...(currentSession ? { authenticatedAt: currentSession.authenticatedAt } : {}),
    }));
  });

  return app;
}

export function readManagedAuthMode(
  value = process.env.MANAGED_AUTH_MODE,
): ManagedAuthMode {
  const mode = value?.trim() || "disabled";
  if (mode === "disabled" || mode === "existing-only" || mode === "full") {
    return mode;
  }
  throw new Error(
    'MANAGED_AUTH_MODE must be one of "disabled", "existing-only", or "full"',
  );
}

function createConfiguredClerkVerifier(
  mode: ManagedAuthMode,
): ClerkAuthenticationProviderVerifier | undefined {
  if (mode === "disabled") return undefined;
  const secretKey = process.env.CLERK_SECRET_KEY?.trim();
  const publishableKey = process.env.CLERK_PUBLISHABLE_KEY?.trim();
  const jwtKey = process.env.CLERK_JWT_KEY?.trim();
  const authorizedParties = process.env.CLERK_AUTHORIZED_PARTIES
    ?.split(",")
    .map((party) => party.trim())
    .filter(Boolean);
  if (!secretKey || !publishableKey || !jwtKey || !authorizedParties?.length) {
    return undefined;
  }
  return createClerkAuthenticationVerifier(createClerkSdkDependencies({
    secretKey,
    publishableKey,
    jwtKey,
    authorizedParties,
  }));
}

async function readInfluenceSession(
  c: Context,
  db: DrizzleDB,
): Promise<
  | { status: "absent" }
  | { status: "legal_acceptance_required" }
  | { status: "authenticated"; userId: string }
> {
  const token = extractBearerToken(c.req.header("Authorization"));
  if (!token) return { status: "absent" };
  const session = await verifySessionToken(token);
  if (!session) return { status: "absent" };
  const [user] = await db.select({ deletedAt: schema.users.deletedAt, bannedAt: schema.users.bannedAt }).from(schema.users).where(eq(schema.users.id, session.userId));
  if (!user || user.deletedAt || user.bannedAt) return { status: "absent" };
  if (hasCurrentLegalAcceptanceVersions(session.legalAcceptance)) {
    return { status: "authenticated", userId: session.userId };
  }
  const legal = await projectCurrentLegalAcceptance(db, session.userId);
  return legal.accepted
    ? { status: "authenticated", userId: session.userId }
    : { status: "legal_acceptance_required" };
}

type StrictAuthBody = {
  token: string;
  intent?: "sign_in" | "create_account";
  inviteCode?: string;
  turnstileToken?: unknown;
  privyToken?: string;
  confirm?: true;
  acceptTerms?: true;
  termsVersion?: string;
  privacyVersion?: string;
  deploymentSha?: string;
  attribution?: unknown;
  analytics?: unknown;
  analyticsExplicit?: unknown;
  posthogSessionId?: unknown;
  advertising?: unknown;
  advertisingExplicit?: unknown;
};

async function readStrictTokenRequest(
  c: Context,
  allowedKeys: Array<keyof StrictAuthBody>,
  requiredTrueKey?: "confirm" | "acceptTerms",
): Promise<
  | { ok: true; body: StrictAuthBody }
  | { ok: false; response: Response }
> {
  const declaredLength = Number(c.req.header("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > 16_384) {
    return { ok: false, response: c.json({ error: "Request is too large" }, 413) };
  }
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  if (new TextEncoder().encode(text).byteLength > 16_384) {
    return { ok: false, response: c.json({ error: "Request is too large" }, 413) };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !allowedKeys.includes(key as keyof StrictAuthBody))) {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  if (
    typeof body.token !== "string"
    || body.token.length === 0
    || body.token.length > 8_192
    || (
      body.intent !== undefined
      && body.intent !== "sign_in"
      && body.intent !== "create_account"
    )
    || (
      body.inviteCode !== undefined
      && (
        typeof body.inviteCode !== "string"
        || body.inviteCode.length === 0
        || body.inviteCode.length > 256
      )
    )
    || (
      body.privyToken !== undefined
      && (
        typeof body.privyToken !== "string"
        || body.privyToken.length === 0
        || body.privyToken.length > 8_192
      )
    )
    || (requiredTrueKey && body[requiredTrueKey] !== true)
  ) {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  return {
    ok: true,
    body: {
      token: body.token,
      turnstileToken: body.turnstileToken,
      intent: body.intent as "sign_in" | "create_account" | undefined,
      inviteCode: body.inviteCode as string | undefined,
      privyToken: body.privyToken as string | undefined,
      confirm: body.confirm as true | undefined,
      acceptTerms: body.acceptTerms as true | undefined,
      termsVersion: body.termsVersion as string | undefined,
      privacyVersion: body.privacyVersion as string | undefined,
      deploymentSha: body.deploymentSha as string | undefined,
      attribution: body.attribution,
      analytics: body.analytics,
      analyticsExplicit: body.analyticsExplicit,
      posthogSessionId: body.posthogSessionId,
      advertising: body.advertising,
      advertisingExplicit: body.advertisingExplicit,
    },
  };
}

function readCurrentLegalConsent(
  body: {
    acceptTerms?: unknown;
    termsVersion?: unknown;
    privacyVersion?: unknown;
    deploymentSha?: unknown;
  },
): "accepted" | "absent" | "invalid" {
  const hasLegalFields = body.acceptTerms !== undefined
    || body.termsVersion !== undefined
    || body.privacyVersion !== undefined
    || body.deploymentSha !== undefined;
  if (!hasLegalFields) return "absent";
  return body.acceptTerms === true
    && body.termsVersion === CURRENT_TERMS_VERSION
    && body.privacyVersion === CURRENT_PRIVACY_VERSION
    && normalizeDeploymentSha(body.deploymentSha) !== null
    ? "accepted"
    : "invalid";
}

function staleLegalVersionResponse(c: Context): Response {
  return c.json({
    error: "The current Terms and Privacy Policy versions must be accepted",
    code: "LEGAL_VERSION_MISMATCH",
    termsVersion: CURRENT_TERMS_VERSION,
    privacyVersion: CURRENT_PRIVACY_VERSION,
  }, 400);
}

function accountAlreadyExistsResponse(c: Context): Response {
  return c.json({
    error: "This sign-in is already connected to a House account",
    code: "ACCOUNT_ALREADY_EXISTS",
  }, 409);
}

function legalAcceptanceRequiredResponse(c: Context): Response {
  return c.json({
    error: "Current Terms and Privacy Policy acceptance is required",
    code: "LEGAL_ACCEPTANCE_REQUIRED",
  }, 403);
}

function managedRouteAvailability(
  c: Context,
  mode: ManagedAuthMode,
  verifier: ClerkAuthenticationProviderVerifier | undefined,
): Response | null {
  if (mode === "disabled") {
    return c.json({ error: "Not found" }, 404);
  }
  if (!verifier) {
    return c.json({
      error: "Managed authentication is unavailable",
      code: "MANAGED_AUTH_UNAVAILABLE",
    }, 503);
  }
  return null;
}

function managedMutationAvailability(
  c: Context,
  mode: ManagedAuthMode,
  verifier: ClerkAuthenticationProviderVerifier | undefined,
): Response | null {
  const routeAvailability = managedRouteAvailability(c, mode, verifier);
  if (routeAvailability) return routeAvailability;
  if (mode !== "full") {
    return c.json({
      error: "Managed account changes are unavailable",
      code: "MANAGED_AUTH_MUTATION_DISABLED",
    }, 403);
  }
  return null;
}

function managedVerificationFailure(
  c: Context,
  verification: Exclude<
    Awaited<ReturnType<ClerkAuthenticationProviderVerifier["verify"]>>,
    { status: "verified" }
  >,
): Response {
  switch (verification.status) {
    case "profile_unavailable":
      return c.json({
        error: "Authentication provider is temporarily unavailable",
        code: "AUTH_PROVIDER_UNAVAILABLE",
      }, 503);
    case "setup_incomplete":
      return c.json({
        error: "Authentication setup is incomplete",
        code: "MANAGED_AUTH_SETUP_INCOMPLETE",
      }, 409);
    case "locked":
      return c.json({
        error: "Authentication is unavailable",
        code: "MANAGED_AUTH_LOCKED",
      }, 423);
    case "invalid":
      return c.json({
        error: "Authentication failed",
        code: "MANAGED_AUTH_FAILED",
      }, 401);
  }
}

async function verifyManagedEvidence(
  c: Context,
  verifier: ClerkAuthenticationProviderVerifier,
  limiter: AuthRateLimiter,
  token: string,
  postVerificationKey: (evidence: VerifiedProviderEvidence) => string =
    (evidence) => evidence.subject,
): Promise<
  | { ok: true; evidence: VerifiedProviderEvidence }
  | { ok: false; response: Response }
> {
  const limited = await enforcePreVerificationLimit(c, limiter);
  if (limited) return { ok: false, response: limited };

  const verification = await verifier.verify(token);
  if (verification.status !== "verified") {
    return {
      ok: false,
      response: managedVerificationFailure(c, verification),
    };
  }

  const postLimited = await enforcePostVerificationLimit(
    c,
    limiter,
    postVerificationKey(verification.evidence),
  );
  return postLimited
    ? { ok: false, response: postLimited }
    : { ok: true, evidence: verification.evidence };
}

async function managedOutcomeResponse(
  c: Context,
  outcome: AccountAuthenticationOutcome,
  issueSession: (
    c: Context,
    user: Parameters<typeof issueInfluenceSession>[1],
  ) => Promise<Response>,
): Promise<Response> {
  switch (outcome.status) {
    case "authenticated":
      return issueSession(c, outcome.user);
    case "link_required":
      return c.json({
        error: "Explicit account linking confirmation is required",
        code: "ACCOUNT_LINK_CONFIRMATION_REQUIRED",
      }, 409);
    case "setup_incomplete":
      return c.json({
        error: "This verified sign-in is not connected to a House account",
        code: "ACCOUNT_CREATION_REQUIRED",
      }, 409);
    case "reauth_required":
      return c.json({
        error: "Wallet reauthentication is required",
        code: "WALLET_REAUTH_REQUIRED",
      }, 401);
    case "profile_unavailable":
      return c.json({
        error: "Authentication provider is temporarily unavailable",
        code: "AUTH_PROVIDER_UNAVAILABLE",
      }, 503);
    case "support_blocked":
      return c.json({
        error: "This account needs support before it can sign in",
        code: "ACCOUNT_SUPPORT_REQUIRED",
      }, 409);
    case "invite_required":
    case "invalid_invite":
      return c.json({
        error: "Account setup is unavailable",
        code: "ACCOUNT_SETUP_UNAVAILABLE",
      }, 403);
  }
}

class AuthRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private static readonly MAX_BUCKETS = 10_000;

  constructor(
    private readonly limits: {
      preVerification: number;
      postVerification: number;
      windowMs: number;
    },
    private readonly now: () => number,
  ) {}

  async take(kind: "pre" | "post", key: string): Promise<number | null> {
    const now = this.now();
    const bucketKey = `${kind}:${key}`;
    const limit = kind === "pre"
      ? this.limits.preVerification
      : this.limits.postVerification;
    const cloudResult = await consumeCloudFixedWindowRateLimit(
      { key: `auth:${bucketKey}`, limit, windowMs: this.limits.windowMs },
      { nowMs: now },
    );
    if (cloudResult) {
      return cloudResult.allowed ? null : cloudResult.retryAfterSeconds;
    }
    let bucket = this.buckets.get(bucketKey);
    if (!bucket || bucket.resetAt <= now) {
      this.makeRoom(now);
      bucket = { count: 0, resetAt: now + this.limits.windowMs };
      this.buckets.set(bucketKey, bucket);
    }
    if (bucket.count >= limit) {
      return Math.max(1, Math.ceil((bucket.resetAt - now) / 1_000));
    }
    bucket.count += 1;
    return null;
  }

  private static readonly SIGNUP_PROOF_MAX_PRESENTATIONS = 6;
  private static readonly SIGNUP_PROOF_WINDOW_MS = 5 * 60_000;

  async takeSignupProof(proofDigest: string): Promise<boolean> {
    const now = this.now();
    const bucketKey = `hsp:${proofDigest.slice(0, 32)}`;
    const cloudResult = await consumeCloudFixedWindowRateLimit(
      {
        key: `auth:${bucketKey}`,
        limit: AuthRateLimiter.SIGNUP_PROOF_MAX_PRESENTATIONS,
        windowMs: AuthRateLimiter.SIGNUP_PROOF_WINDOW_MS,
      },
      { nowMs: now },
    );
    if (cloudResult) {
      return cloudResult.allowed;
    }
    let bucket = this.buckets.get(bucketKey);
    if (!bucket || bucket.resetAt <= now) {
      this.makeRoom(now);
      bucket = { count: 0, resetAt: now + AuthRateLimiter.SIGNUP_PROOF_WINDOW_MS };
      this.buckets.set(bucketKey, bucket);
    }
    if (bucket.count >= AuthRateLimiter.SIGNUP_PROOF_MAX_PRESENTATIONS) {
      return false;
    }
    bucket.count += 1;
    return true;
  }

  private makeRoom(now: number): void {
    if (this.buckets.size < AuthRateLimiter.MAX_BUCKETS) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    while (this.buckets.size >= AuthRateLimiter.MAX_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value as string | undefined;
      if (!oldestKey) break;
      this.buckets.delete(oldestKey);
    }
  }
}

async function enforcePreVerificationLimit(
  c: Context,
  limiter: AuthRateLimiter,
): Promise<Response | null> {
  const source = c.req.header("cf-connecting-ip")
    ?? c.req.header("x-forwarded-for")?.split(",")[0]?.trim()
    ?? "unknown";
  return rateLimitResponse(c, await limiter.take("pre", privacyBucket(source)));
}

async function enforcePostVerificationLimit(
  c: Context,
  limiter: AuthRateLimiter,
  subjectOrUserId: string,
): Promise<Response | null> {
  return rateLimitResponse(
    c,
    await limiter.take("post", privacyBucket(subjectOrUserId)),
  );
}

function privacyBucket(value: string): string {
  return createHmac(
    "sha256",
    process.env.JWT_SECRET ?? "managed-auth-rate-limit",
  ).update(value).digest("base64url").slice(0, 24);
}

async function precheckNewSignupForModeration(
  db: DrizzleDB,
  provider: "clerk" | "privy" | "farcaster",
  subject: string,
  proofDigest: string,
): Promise<{ shouldCheckModeration: boolean; proofConsumed: boolean }> {
  const [existingCred] = await db
    .select({ id: schema.authenticationCredentials.id })
    .from(schema.authenticationCredentials)
    .where(and(
      eq(schema.authenticationCredentials.provider, provider),
      eq(schema.authenticationCredentials.providerSubject, subject),
    ))
    .limit(1);
  if (existingCred) {
    return { shouldCheckModeration: false, proofConsumed: false };
  }
  const existingProof = await db.execute<{ digest: string }>(sql`
    SELECT digest FROM signup_human_proofs
    WHERE digest = ${proofDigest} AND expires_at > clock_timestamp()
    LIMIT 1
  `);
  if (existingProof.length > 0) {
    return { shouldCheckModeration: false, proofConsumed: true };
  }
  return { shouldCheckModeration: true, proofConsumed: false };
}

function rateLimitResponse(
  c: Context,
  retryAfter: number | null,
): Response | null {
  if (retryAfter === null) return null;
  c.header("Retry-After", String(retryAfter));
  return c.json({
    error: "Too many authentication attempts",
    code: "AUTH_RATE_LIMITED",
  }, 429);
}

/**
 * The bridge is intentionally on by default during inventory rollout. After a
 * zero final delta, set PRIVY_COMPATIBILITY_BRIDGE_ENABLED=false so an
 * unbound legacy row cannot authenticate through subject/wallet inference.
 */
export function readPrivyCompatibilityBridgeEnabled(
  value = process.env.PRIVY_COMPATIBILITY_BRIDGE_ENABLED,
): boolean {
  if (value === undefined || value.trim() === "") return true;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(
    'PRIVY_COMPATIBILITY_BRIDGE_ENABLED must be "true" or "false"',
  );
}

function hostFromHeader(hostHeader: string | undefined): string | undefined {
  const host = hostHeader?.trim().toLowerCase();
  if (!host) return undefined;
  if (host.startsWith("[")) {
    const closingBracket = host.indexOf("]");
    return closingBracket === -1 ? host : host.slice(0, closingBracket + 1);
  }
  return host.split(":")[0];
}

function hostFromUrl(requestUrl: string | undefined): string | undefined {
  if (!requestUrl) return undefined;
  try {
    return new URL(requestUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Quick Auth JWT `domain` must match the Mini App host exactly.
 * Prefer WEB_BASE_URL / explicit override; fall back to request Host.
 */
export function resolveFarcasterAuthDomain(
  explicit: string | undefined,
  hostHeader: string | undefined,
  requestUrl?: string,
): string | null {
  const fromExplicit = explicit?.trim().toLowerCase();
  if (fromExplicit) {
    return stripPort(fromExplicit.replace(/^https?:\/\//, "").split("/")[0] ?? "");
  }
  const fromEnv = process.env.WEB_BASE_URL?.trim();
  if (fromEnv) {
    try {
      return new URL(fromEnv).hostname.toLowerCase();
    } catch {
      // fall through
    }
  }
  return hostFromHeader(hostHeader) ?? hostFromUrl(requestUrl) ?? null;
}

const LOOPBACK_COOKIE_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isSecureCookieRequest(c: Context): boolean {
  const forwardedProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  if (forwardedProto === "https") return true;
  if (forwardedProto === "http") return false;
  try {
    const url = new URL(c.req.url);
    if (url.protocol === "https:") return true;
    if (LOOPBACK_COOKIE_HOSTS.has(url.hostname.toLowerCase())) return false;
  } catch {
    // fall through
  }
  return process.env.NODE_ENV === "production";
}

function setWebRefreshCookie(c: Context, token: string, maxAge: number): void {
  setCookie(c, WEB_SESSION_REFRESH_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecureCookieRequest(c),
    path: "/api/auth",
    maxAge,
  });
}

function clearWebRefreshCookie(c: Context): void {
  deleteCookie(c, WEB_SESSION_REFRESH_COOKIE, {
    httpOnly: true,
    sameSite: "Lax",
    secure: isSecureCookieRequest(c),
    path: "/api/auth",
  });
}

function configuredAllowedAuthOrigins(): Set<string> {
  const origins = new Set<string>();
  const rawList = [
    process.env.CORS_ORIGINS ?? "",
    process.env.CORS_ORIGIN ?? "",
    process.env.WEB_BASE_URL ?? "",
  ].join(",");
  for (const entry of rawList.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin.toLowerCase());
      }
    } catch {
      // ignore invalid entries
    }
  }
  return origins;
}

async function readOptionalRefreshRequest(
  c: Context,
): Promise<
  | { ok: true; body: { expectedUserId?: string; rebind?: boolean } }
  | { ok: false; response: Response }
> {
  const declaredLength = Number(c.req.header("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > 4_096) {
    return { ok: false, response: c.json({ error: "Request is too large" }, 413) };
  }
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  if (!text.trim()) {
    return { ok: true, body: {} };
  }
  if (new TextEncoder().encode(text).byteLength > 4_096) {
    return { ok: false, response: c.json({ error: "Request is too large" }, 413) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  const record = parsed as Record<string, unknown>;
  const allowed = new Set(["expectedUserId", "rebind"]);
  if (Object.keys(record).some((key) => !allowed.has(key))) {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  if (
    record.expectedUserId !== undefined
    && (
      typeof record.expectedUserId !== "string"
      || record.expectedUserId.length === 0
      || record.expectedUserId.length > 128
    )
  ) {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  if (record.rebind !== undefined && typeof record.rebind !== "boolean") {
    return { ok: false, response: c.json({ error: "Invalid request" }, 400) };
  }
  return {
    ok: true,
    body: {
      expectedUserId: record.expectedUserId as string | undefined,
      rebind: record.rebind as boolean | undefined,
    },
  };
}

function isTrustedCookieAuthOrigin(c: Context): boolean {
  const secFetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") return false;

  const originHeader = c.req.header("origin")?.trim();
  if (!originHeader) return true;

  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    return false;
  }

  const normalizedOrigin = originUrl.origin.toLowerCase();
  if (configuredAllowedAuthOrigins().has(normalizedOrigin)) {
    return true;
  }

  const rawRequestHost = (c.req.header("x-forwarded-host") ?? c.req.header("host"))
    ?.split(",")[0]?.trim().toLowerCase()
    ?? (() => {
      try { return new URL(c.req.url).host.toLowerCase(); } catch { return undefined; }
    })();
  const requestHost = hostFromHeader(rawRequestHost) ?? hostFromUrl(c.req.url);
  const originHost = originUrl.hostname.toLowerCase();
  if (rawRequestHost && originUrl.host.toLowerCase() === rawRequestHost) {
    const expectedHttps = isSecureCookieRequest(c);
    if (expectedHttps ? originUrl.protocol === "https:" : true) {
      return true;
    }
  }

  if (
    process.env.NODE_ENV !== "production"
    && requestHost
    && LOOPBACK_COOKIE_HOSTS.has(requestHost)
    && LOOPBACK_COOKIE_HOSTS.has(originHost)
  ) {
    return true;
  }

  return false;
}

function stripPort(host: string): string | null {
  if (!host) return null;
  if (host.startsWith("[")) {
    const closingBracket = host.indexOf("]");
    return closingBracket === -1 ? host : host.slice(0, closingBracket + 1);
  }
  return host.split(":")[0] || null;
}
