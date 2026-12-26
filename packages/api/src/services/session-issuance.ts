import { bootstrapSysop } from "../db/rbac-seed.js";
import { and, eq, isNull } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { getPermissionsForUser } from "../db/rbac.js";
import { createSessionToken } from "../middleware/auth.js";
import type { CloudUserAuthSnapshot } from "../lib/aws-dynamodb-auth-state.js";
import {
  computeWalletOnlyConnection,
  hasConnectedAccountEmail,
  hashWebUserAgent,
  projectCredentialAuthState,
  projectSnapshotAnalyticsPreference,
  projectSnapshotLegalAcceptance,
  projectSnapshotWalletOnlyConnection,
  type PublicAnalyticsPreference,
} from "./auth-state-sync.js";
import { projectAuthenticatedPublicIdentity } from "./authenticated-public-identity.js";
import type { AuthenticatedAccount } from "./account-authentication.js";
import { projectCurrentLegalAcceptance } from "./legal-acceptance.js";

export type SessionProjectionDB = Pick<DrizzleDB, "select" | "transaction">;

export async function projectLoginMethods(
  db: Pick<DrizzleDB, "select">,
  userId: string,
) {
  const credentials = await db
    .select({ provider: schema.authenticationCredentials.provider })
    .from(schema.authenticationCredentials)
    .where(and(
      eq(schema.authenticationCredentials.userId, userId),
      isNull(schema.authenticationCredentials.retiredAt),
    ));
  const providers = new Set(credentials.map((credential) => credential.provider));
  return {
    privy: providers.has("privy"),
    emailPassword: providers.has("clerk"),
    farcaster: providers.has("farcaster"),
  };
}

/**
 * Zero-DB session projection directly from a verified `CloudUserAuthSnapshot`
 * (used on zero-wake DynamoDB refresh rotations without touching Aurora).
 */
export async function issueInfluenceSessionFromSnapshot(
  snapshot: CloudUserAuthSnapshot,
  options?: { authenticatedAt?: number; requestUserAgent?: string | null },
) {
  const legal = projectSnapshotLegalAcceptance(snapshot);
  const token = await createSessionToken(snapshot.userId, {
    roles: snapshot.roles,
    permissions: snapshot.permissions,
    legalAcceptance: legal.accepted
      ? {
        termsVersion: legal.termsVersion,
        privacyVersion: legal.privacyVersion,
      }
      : null,
    ...(options?.authenticatedAt !== undefined
      ? { authenticatedAt: options.authenticatedAt }
      : {}),
  });

  return {
    token,
    user: {
      id: snapshot.userId,
      walletAddress: snapshot.walletAddress,
      ...projectAuthenticatedPublicIdentity({
        publicId: snapshot.publicId,
        handle: snapshot.handle,
        displayName: snapshot.displayName,
        walletAddress: snapshot.walletAddress,
        createdAt: snapshot.createdAt,
      }),
      roles: snapshot.roles,
      permissions: snapshot.permissions,
      loginMethods: snapshot.loginMethods,
      ...projectSnapshotWalletOnlyConnection(snapshot),
      legal,
      analyticsPreference: projectSnapshotAnalyticsPreference(snapshot, options?.requestUserAgent),
    },
  };
}

/**
 * One post-commit session projection for every login provider. Roles and
 * permissions remain Influence data and are never accepted from Clerk/Privy.
 */
export async function issueInfluenceSession(
  db: SessionProjectionDB,
  user: AuthenticatedAccount,
  options?: { authenticatedAt?: number; requestUserAgent?: string | null },
) {
  await bootstrapSysop(db);
  const [resolved, credentialState, hasConnectedEmail, legal, [analyticsPref]] = await Promise.all([
    getPermissionsForUser(db, user.id),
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
      .limit(1),
  ]);
  const token = await createSessionToken(user.id, {
    ...resolved,
    legalAcceptance: legal.accepted
      ? {
        termsVersion: legal.termsVersion,
        privacyVersion: legal.privacyVersion,
      }
      : null,
    ...(options?.authenticatedAt !== undefined
      ? { authenticatedAt: options.authenticatedAt }
      : {}),
  });

  const analyticsPreference: PublicAnalyticsPreference | null = analyticsPref
    ? {
      analytics: analyticsPref.analytics === true,
      advertising: analyticsPref.advertising === true,
      version: analyticsPref.updatedAt,
      analyticsExplicit: analyticsPref.analyticsExplicit === true,
      advertisingExplicit: analyticsPref.advertisingExplicit === true,
      ...(options?.requestUserAgent !== undefined
        ? {
          webUserAgentSynced: analyticsPref.advertising !== true
            || hashWebUserAgent(analyticsPref.webUserAgent) === hashWebUserAgent(options.requestUserAgent),
        }
        : {}),
    }
    : null;

  return {
    token,
    user: {
      id: user.id,
      walletAddress: user.walletAddress,
      ...projectAuthenticatedPublicIdentity(user),
      roles: resolved.roles,
      permissions: resolved.permissions,
      loginMethods: credentialState.loginMethods,
      ...computeWalletOnlyConnection({
        privyLoginWallets: credentialState.privyLoginWallets,
        hasConnectedEmail,
        loginMethods: credentialState.loginMethods,
      }),
      legal,
      analyticsPreference,
    },
  };
}
