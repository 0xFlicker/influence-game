import { createHash, randomUUID } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { getPermissionsForUser, hasProductionRole } from "../db/rbac.js";
import {
  DynamoAuthUnavailableError,
  getCloudAuthStateTransport,
  isCloudAuthStateActive,
  isDynamoAuthUnavailableError,
  type CloudMcpOAuthAccessToken,
  type CloudMcpOAuthAuthorizationCode,
  type CloudMcpOAuthClient,
  type CloudMcpOAuthRefreshToken,
  type CloudOwnerLearningActiveMcpGrant,
  type CloudTokenFamilyState,
  type CloudUserAnalyticsPreferenceSnapshot,
  type CloudUserAuthSnapshot,
  type CloudWebRefreshToken,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
  currentLegalAcceptanceVersions,
  projectCurrentLegalAcceptance,
} from "./legal-acceptance.js";
import { OWNER_LEARNING_MCP_READ_SCOPES } from "./owner-learning-mcp-policy.js";
import { parseMcpOAuthScopeSet } from "./mcp-scope-policy.js";
import { stableJson } from "./stable-hash.js";
import { enqueueAsyncJobWithOutboxFallback } from "./cloud-job-dispatcher.js";
import {
  backfillGlobalCloudShellStateFromDb,
  syncUserOwnerLearningBestEffort,
} from "./shell-state-sync.js";

const ZERO_WALLET_ADDRESS = "0x0000000000000000000000000000000000000000";
const RETROSPECTIVE_RECOVERY_ROLES = new Set(["sysop", "admin", "producer"]);

const TOKEN_TTL_GRACE_SECONDS = 7 * 24 * 60 * 60;
const ACCESS_TOKEN_TTL_GRACE_SECONDS = 60 * 60;
const AUTH_CODE_TTL_GRACE_SECONDS = 60 * 60;
const OWNER_LEARNING_PENDING_TTL_SECONDS = 30 * 24 * 60 * 60;
const SYNC_RETRY_DELAYS_MS = [25, 75, 175] as const;
const GRANT_CAS_RETRY_DELAYS_MS = [15, 35, 75, 125, 200] as const;
const OWNER_LEARNING_EMPTY_MARKER_TTL_SECONDS = 60 * 60;

export function ownerLearningMcpAccessGrantKey(accessTokenId: string): string {
  return `at:${accessTokenId}`;
}

export function isSnapshotActiveUser(snapshot: CloudUserAuthSnapshot | null): snapshot is CloudUserAuthSnapshot {
  return snapshot !== null && snapshot.deletedAt === null && snapshot.bannedAt === null;
}

export function isSnapshotServiceAccount(snapshot: CloudUserAuthSnapshot): boolean {
  return (
    snapshot.isServicePrincipal
    || snapshot.walletAddress?.toLowerCase() === ZERO_WALLET_ADDRESS
  );
}

export function isSnapshotActiveHuman(snapshot: CloudUserAuthSnapshot | null): snapshot is CloudUserAuthSnapshot {
  return isSnapshotActiveUser(snapshot) && !isSnapshotServiceAccount(snapshot);
}

export function isTokenIssuedAfterUserRevocation(
  snapshot: CloudUserAuthSnapshot,
  tokenCreatedAtMs: number,
): boolean {
  if (snapshot.revokedBeforeMs <= 0) return true;
  return tokenCreatedAtMs >= snapshot.revokedBeforeMs;
}

export function hashWebUserAgent(userAgent: unknown): string | null {
  const normalized = typeof userAgent === "string"
    && userAgent.length > 0
    && userAgent.length <= 1024
    && !/[\x00-\x1f\x7f]/.test(userAgent)
    ? userAgent
    : null;
  if (!normalized) return null;
  return createHash("sha256").update(normalized).digest("hex").slice(0, 24);
}

export function hashAttributionTouch(touch: unknown): string | null {
  if (!touch || typeof touch !== "object" || Array.isArray(touch)) return null;
  return createHash("sha256").update(stableJson(touch)).digest("hex").slice(0, 24);
}

export interface PublicAnalyticsPreference {
  analytics: boolean;
  advertising: boolean;
  version: string;
  analyticsExplicit?: boolean;
  advertisingExplicit?: boolean;
  webUserAgentSynced?: boolean;
}

export function projectSnapshotAnalyticsPreference(
  snapshot: CloudUserAuthSnapshot | null | undefined,
  currentUserAgent?: string | null,
): PublicAnalyticsPreference | null {
  const pref = snapshot?.analyticsPreference;
  if (!pref) return null;
  const webUserAgentSynced = currentUserAgent === undefined
    ? undefined
    : !pref.advertising || (
      pref.webUserAgentHash !== undefined
      && pref.webUserAgentHash === hashWebUserAgent(currentUserAgent)
    );
  return {
    analytics: pref.analytics,
    advertising: pref.advertising,
    version: pref.version,
    ...(pref.analyticsExplicit !== undefined ? { analyticsExplicit: pref.analyticsExplicit } : {}),
    ...(pref.advertisingExplicit !== undefined ? { advertisingExplicit: pref.advertisingExplicit } : {}),
    ...(webUserAgentSynced !== undefined ? { webUserAgentSynced } : {}),
  };
}

export function projectSnapshotLegalAcceptance(snapshot: CloudUserAuthSnapshot) {
  const current = currentLegalAcceptanceVersions();
  const accepted = snapshot.legalAcceptance !== null
    && snapshot.legalAcceptance.termsVersion === CURRENT_TERMS_VERSION
    && snapshot.legalAcceptance.privacyVersion === CURRENT_PRIVACY_VERSION;
  return {
    ...current,
    accepted,
    acceptedAt: accepted ? snapshot.legalAcceptance!.acceptedAt : null,
  };
}

export function projectSnapshotMcpCapabilities(snapshot: CloudUserAuthSnapshot | null) {
  const activeUser = isSnapshotActiveUser(snapshot);
  if (!activeUser) {
    return {
      activeUser: false,
      hasProducerRole: false,
      hasModerationRole: false,
      hasGameAssetPermission: false,
      hasRetrospectiveRecoveryAccess: false,
      hasCompetitionAccess: false,
    };
  }
  const hasProducerRole = snapshot.roles.includes("producer");
  const hasModerationRole = snapshot.permissions.includes("review_agent_content");
  const hasGameAssetPermission =
    hasProductionRole(snapshot.roles) && snapshot.permissions.includes("manage_game_assets");
  const hasRetrospectiveRecoveryAccess =
    snapshot.permissions.includes("resume_game_retrospective")
    && snapshot.roles.some((role) => RETROSPECTIVE_RECOVERY_ROLES.has(role));
  const hasCompetitionAccess = snapshot.permissions.includes("manage_competitions");
  return {
    activeUser: true,
    hasProducerRole,
    hasModerationRole,
    hasGameAssetPermission,
    hasRetrospectiveRecoveryAccess,
    hasCompetitionAccess,
  };
}

export async function projectCredentialAuthState(
  db: Pick<DrizzleDB, "select">,
  userId: string,
): Promise<{
  loginMethods: {
    privy: boolean;
    emailPassword: boolean;
    farcaster: boolean;
  };
  privyLoginWallets: string[];
}> {
  const credentials = await db
    .select({
      provider: schema.authenticationCredentials.provider,
      loginWalletAddress: schema.authenticationCredentials.loginWalletAddress,
    })
    .from(schema.authenticationCredentials)
    .where(and(
      eq(schema.authenticationCredentials.userId, userId),
      isNull(schema.authenticationCredentials.retiredAt),
    ));
  const providers = new Set(credentials.map((credential) => credential.provider));
  const privyLoginWallets = credentials
    .filter((credential) => credential.provider === "privy" && typeof credential.loginWalletAddress === "string")
    .map((credential) => credential.loginWalletAddress!);
  return {
    loginMethods: {
      privy: providers.has("privy"),
      emailPassword: providers.has("clerk"),
      farcaster: providers.has("farcaster"),
    },
    privyLoginWallets,
  };
}

export function computeWalletOnlyConnection(input: {
  privyLoginWallets: readonly string[];
  hasConnectedEmail: boolean;
  loginMethods: {
    privy: boolean;
    emailPassword: boolean;
    farcaster?: boolean;
  };
}): {
  walletOnlyConnection: boolean;
  walletOnlyLoginAddress: string | null;
} {
  if (
    !input.loginMethods.privy
    || input.loginMethods.emailPassword
    || input.loginMethods.farcaster
    || input.hasConnectedEmail
  ) {
    return {
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    };
  }
  const normalizedWallets = [...new Set(
    input.privyLoginWallets
      .map((address) => address.trim().toLowerCase())
      .filter((address) => address.length > 0 && address !== ZERO_WALLET_ADDRESS),
  )];
  if (normalizedWallets.length !== 1) {
    return {
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    };
  }
  return {
    walletOnlyConnection: true,
    walletOnlyLoginAddress: normalizedWallets[0]!,
  };
}

export function projectSnapshotWalletOnlyConnection(
  snapshot: CloudUserAuthSnapshot,
): {
  walletOnlyConnection: boolean;
  walletOnlyLoginAddress: string | null;
} {
  const normalized = snapshot.walletOnlyLoginAddress?.trim().toLowerCase() ?? null;
  if (
    snapshot.walletOnlyConnection === true
    && snapshot.loginMethods.privy
    && !snapshot.loginMethods.emailPassword
    && !snapshot.loginMethods.farcaster
    && normalized
    && normalized !== ZERO_WALLET_ADDRESS
  ) {
    return {
      walletOnlyConnection: true,
      walletOnlyLoginAddress: normalized,
    };
  }
  return {
    walletOnlyConnection: false,
    walletOnlyLoginAddress: null,
  };
}

export async function hasConnectedAccountEmail(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  legacyEmailHash?: string | null,
): Promise<boolean> {
  if (legacyEmailHash) return true;
  const [activeClaim, userRow] = await Promise.all([
    db
      .select({ emailHash: schema.verifiedEmailClaims.emailHash })
      .from(schema.verifiedEmailClaims)
      .where(and(
        eq(schema.verifiedEmailClaims.userId, userId),
        eq(schema.verifiedEmailClaims.state, "active"),
      ))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    legacyEmailHash === undefined
      ? db
        .select({ legacyEmailHash: schema.users.legacyEmailHash })
        .from(schema.users)
        .where(eq(schema.users.id, userId))
        .limit(1)
        .then((rows) => rows[0] ?? null)
      : Promise.resolve(null),
  ]);
  return Boolean(activeClaim) || Boolean(userRow?.legacyEmailHash);
}

export async function loadUserAuthSnapshotFromDb(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  options: { existingRevokedBeforeMs?: number; nowMs?: number } = {},
): Promise<CloudUserAuthSnapshot | null> {
  const [user] = await db
    .select({
      id: schema.users.id,
      publicId: schema.users.publicId,
      handle: schema.users.handle,
      walletAddress: schema.users.walletAddress,
      legacyEmailHash: schema.users.legacyEmailHash,
      displayName: schema.users.displayName,
      createdAt: schema.users.createdAt,
      deletedAt: schema.users.deletedAt,
      bannedAt: schema.users.bannedAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId));

  if (!user) return null;

  const [[service], rbac, legal, credentialState, hasConnectedEmail, [analyticsPref], [attributionRow]] = await Promise.all([
    db
      .select({ enabled: schema.servicePrincipals.enabled })
      .from(schema.servicePrincipals)
      .where(eq(schema.servicePrincipals.userId, user.id)),
    getPermissionsForUser(db, user.id),
    projectCurrentLegalAcceptance(db, user.id),
    projectCredentialAuthState(db, user.id),
    hasConnectedAccountEmail(db, user.id, user.legacyEmailHash),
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
    db
      .select({
        lastTouch: schema.userCampaignAttribution.lastTouch,
      })
      .from(schema.userCampaignAttribution)
      .where(eq(schema.userCampaignAttribution.userId, user.id))
      .limit(1),
  ]);

  const nowMs = options.nowMs ?? Date.now();
  const bannedOrDeletedMs = Math.max(
    user.bannedAt ? (Date.parse(user.bannedAt) || 0) : 0,
    user.deletedAt ? (Date.parse(user.deletedAt) || 0) : 0,
  );
  const revokedBeforeMs = Math.max(
    options.existingRevokedBeforeMs ?? 0,
    bannedOrDeletedMs,
  );
  const analyticsPreference: CloudUserAnalyticsPreferenceSnapshot | null = analyticsPref
    ? {
      analytics: analyticsPref.analytics === true,
      advertising: analyticsPref.advertising === true,
      version: analyticsPref.updatedAt,
      analyticsExplicit: analyticsPref.analyticsExplicit === true,
      advertisingExplicit: analyticsPref.advertisingExplicit === true,
      webUserAgentHash: hashWebUserAgent(analyticsPref.webUserAgent),
      lastAttributionTouchHash: hashAttributionTouch(attributionRow?.lastTouch ?? null),
    }
    : null;

  return {
    userId: user.id,
    publicId: user.publicId,
    handle: user.handle,
    walletAddress: user.walletAddress,
    displayName: user.displayName,
    createdAt: user.createdAt,
    deletedAt: user.deletedAt,
    bannedAt: user.bannedAt,
    isServicePrincipal: Boolean(service),
    servicePrincipalEnabled: service?.enabled ?? false,
    roles: rbac.roles,
    permissions: rbac.permissions,
    legalAcceptance: legal.accepted && legal.acceptedAt
      ? {
        termsVersion: legal.termsVersion,
        privacyVersion: legal.privacyVersion,
        acceptedAt: legal.acceptedAt,
      }
      : null,
    loginMethods: credentialState.loginMethods,
    ...computeWalletOnlyConnection({
      privyLoginWallets: credentialState.privyLoginWallets,
      hasConnectedEmail,
      loginMethods: credentialState.loginMethods,
    }),
    analyticsPreference,
    revokedBeforeMs,
    updatedAtMs: nowMs,
  };
}

export async function resolveUserAuthSnapshot(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  options: {
    ensureDatabaseReady?: () => Promise<unknown>;
    nowMs?: number;
  } = {},
): Promise<CloudUserAuthSnapshot | null> {
  const transport = getCloudAuthStateTransport();
  if (!transport) {
    return loadUserAuthSnapshotFromDb(db, userId, { nowMs: options.nowMs });
  }

  const cached = await transport.getUserSnapshot(userId);
  if (cached) return cached;

  await options.ensureDatabaseReady?.();
  const fresh = await loadUserAuthSnapshotFromDb(db, userId, { nowMs: options.nowMs });
  if (!fresh) return null;

  // Insert only if absent so a concurrent ban/mutation cannot be overwritten.
  const written = await transport.putUserSnapshot(
    { ...fresh, revision: 1 },
    { expectedRevision: null, expectedRevokedBeforeMs: null },
  );
  if (!written) {
    const latest = await transport.getUserSnapshot(userId);
    if (latest) return latest;
  }
  return { ...fresh, revision: 1 };
}

async function upsertUserSnapshotWithMonotonicWatermark(
  buildSnapshot: (existing: CloudUserAuthSnapshot | null) => Promise<CloudUserAuthSnapshot | null>,
  userId: string,
  options: {
    clearOwnerLearningMcp?: boolean;
    skipIfExistingNewerThanMs?: number;
    revokedBeforeMsForReconciliation?: number;
    enqueueReconciliationOnFailure?: boolean;
  } = {},
): Promise<CloudUserAuthSnapshot | null> {
  const transport = getCloudAuthStateTransport();
  if (!transport) return null;

  let lastError: unknown = null;
  for (let attempt = 0; attempt <= SYNC_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      // Never convert a read failure into `null` — doing so could lose `revokedBeforeMs`.
      const existing = await transport.getUserSnapshot(userId);
      if (
        options.skipIfExistingNewerThanMs !== undefined
        && existing !== null
        && existing.updatedAtMs > options.skipIfExistingNewerThanMs
      ) {
        return existing;
      }
      const next = await buildSnapshot(existing);
      if (next) {
        const expectedRevision = existing ? (existing.revision ?? 0) : null;
        const expectedRevokedBeforeMs = existing ? existing.revokedBeforeMs : null;
        const nextRevision = existing ? (existing.revision ?? 0) + 1 : 1;
        const nextUpdatedAtMs = existing
          ? Math.max(next.updatedAtMs, existing.updatedAtMs + 1)
          : next.updatedAtMs;
        const nextWithRevision: CloudUserAuthSnapshot = {
          ...next,
          updatedAtMs: nextUpdatedAtMs,
          revision: nextRevision,
        };
        const written = await transport.putUserSnapshot(nextWithRevision, {
          expectedRevision,
          expectedRevokedBeforeMs,
        });
        if (!written) {
          lastError = new Error(`Optimistic concurrency conflict updating user snapshot ${userId}`);
          if (attempt < SYNC_RETRY_DELAYS_MS.length) {
            await new Promise((resolve) => setTimeout(resolve, SYNC_RETRY_DELAYS_MS[attempt]!));
            continue;
          }
          break;
        }
        if (options.clearOwnerLearningMcp) {
          // Pass the monotonic revocation cutoff; clearAllOwnerLearningActiveMcpGrantsInCloud
          // re-evaluates live user eligibility on every CAS attempt after reading the marker
          // so an overlapping unban + fresh post-unban grant is never erased (RUN-24, RUN-25, SEC-13).
          const cutoffMs = Math.max(
            nextWithRevision.revokedBeforeMs,
            options.revokedBeforeMsForReconciliation ?? 0,
          );
          await clearAllOwnerLearningActiveMcpGrantsInCloud(userId, nextUpdatedAtMs, {
            strict: true,
            enqueueReconciliationOnFailure: false,
            ...(cutoffMs > 0 ? { revokedBeforeMs: cutoffMs } : {}),
          });
        }
        return nextWithRevision;
      }
      if (options.clearOwnerLearningMcp) {
        const cutoffMs = options.revokedBeforeMsForReconciliation;
        await clearAllOwnerLearningActiveMcpGrantsInCloud(userId, Date.now(), {
          strict: true,
          enqueueReconciliationOnFailure: false,
          ...(cutoffMs !== undefined && cutoffMs > 0 ? { revokedBeforeMs: cutoffMs } : {}),
        });
      }
      return next;
    } catch (error) {
      if (isDynamoAuthUnavailableError(error)) {
        lastError = error;
      } else {
        lastError = error;
      }
      if (attempt < SYNC_RETRY_DELAYS_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, SYNC_RETRY_DELAYS_MS[attempt]!));
        continue;
      }
    }
  }

  console.error(
    "[auth-state-sync] Failed to synchronize user auth snapshot to DynamoDB:",
    userId,
    lastError instanceof Error ? lastError.message : lastError,
  );
  if (options.enqueueReconciliationOnFailure !== false) {
    try {
      await enqueueAsyncJobWithOutboxFallback("auth_state_snapshot_sync", userId, {
        payload: {
          ...(options.revokedBeforeMsForReconciliation !== undefined
            ? { revokedBeforeMs: options.revokedBeforeMsForReconciliation }
            : {}),
          ...(options.clearOwnerLearningMcp ? { clearOwnerLearningMcp: true } : {}),
        },
      });
    } catch (enqueueError) {
      console.error(
        "[auth-state-sync] Failed to persist reconciliation job for user snapshot:",
        userId,
        enqueueError instanceof Error ? enqueueError.message : enqueueError,
      );
    }
  }
  throw new DynamoAuthUnavailableError(
    `Failed to synchronize auth state for user ${userId}`,
    lastError,
  );
}

export async function syncUserAuthSnapshotToCloud(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  options: {
    revokedBeforeMs?: number;
    clearOwnerLearningMcp?: boolean;
    nowMs?: number;
    enqueueReconciliationOnFailure?: boolean;
  } = {},
): Promise<CloudUserAuthSnapshot | null> {
  if (!isCloudAuthStateActive()) return null;
  let previousRoles: string[] | null = null;
  const synced = await upsertUserSnapshotWithMonotonicWatermark(
    async (existing) => {
      previousRoles = existing ? existing.roles : null;
      const mergedRevokedBeforeMs = Math.max(
        existing?.revokedBeforeMs ?? 0,
        options.revokedBeforeMs ?? 0,
      );
      return loadUserAuthSnapshotFromDb(db, userId, {
        existingRevokedBeforeMs: mergedRevokedBeforeMs,
        nowMs: options.nowMs ?? Date.now(),
      });
    },
    userId,
    {
      clearOwnerLearningMcp: options.clearOwnerLearningMcp,
      revokedBeforeMsForReconciliation: options.revokedBeforeMs,
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
    },
  );
  if (synced && previousRoles !== null) {
    const prevSet = new Set(previousRoles);
    const rolesChanged =
      prevSet.size !== synced.roles.length
      || synced.roles.some((role) => !prevSet.has(role));
    if (rolesChanged && "execute" in db) {
      await syncUserOwnerLearningBestEffort(db as DrizzleDB, userId);
    }
  }
  return synced;
}

export async function recordOwnerLearningPendingOfferInCloud(
  userId: string,
  nowMs = Date.now(),
  options: { strict?: boolean } = {},
): Promise<boolean> {
  const transport = getCloudAuthStateTransport();
  if (!transport) return false;
  try {
    await transport.setOwnerLearningPendingOffer(
      userId,
      randomUUID(),
      nowMs,
      Math.floor(nowMs / 1000) + OWNER_LEARNING_PENDING_TTL_SECONDS,
    );
    return true;
  } catch (error) {
    console.warn(
      "[auth-state-sync] Failed to record pending owner-learning MCP offer in DynamoDB:",
      userId,
      error instanceof Error ? error.message : error,
    );
    if (options.strict) {
      throw new DynamoAuthUnavailableError(
        `Failed to record pending owner-learning offer for user ${userId}`,
        error,
      );
    }
    return false;
  }
}

async function verifyMcpAccessGrantLiveInCloud(
  transport: ReturnType<typeof getCloudAuthStateTransport> & object,
  tokenHash: string,
  nowMs: number,
): Promise<{
  active: true;
  expiresAtMs: number;
  familyId: string | null;
  createdAtMs: number;
} | { active: false }> {
  const live = await transport.getMcpAccessTokenBundle({ tokenHash });
  const liveToken = live.token;
  const liveExpMs = liveToken ? Date.parse(liveToken.expiresAt) : NaN;
  const liveFamActive = !liveToken?.refreshTokenFamilyId
    || Boolean(live.family && !live.family.revokedAt);
  // Apply the same active-user and issuance-watermark checks used by MCP introspection
  // so delayed grant recording or backfill never restores grants invalidated by a ban,
  // account deletion, or retained post-unban revocation watermark (SEC-11, RUN-22).
  const liveUserActive = !live.user
    || (
      isSnapshotActiveUser(live.user)
      && isTokenIssuedAfterUserRevocation(live.user, liveToken?.createdAtMs ?? 0)
    );
  if (
    liveToken
    && !liveToken.revokedAt
    && Number.isFinite(liveExpMs)
    && liveExpMs > nowMs
    && liveFamActive
    && liveUserActive
  ) {
    return {
      active: true,
      expiresAtMs: liveExpMs,
      familyId: liveToken.refreshTokenFamilyId,
      createdAtMs: liveToken.createdAtMs,
    };
  }
  return { active: false };
}

async function mutateOwnerLearningActiveMcpGrants(
  userId: string,
  readNowMs: () => number,
  mutate: (
    liveGrants: Record<string, CloudOwnerLearningActiveMcpGrant>,
    transport: ReturnType<typeof getCloudAuthStateTransport> & object,
    checkNowMs: number,
  ) => Promise<Record<string, CloudOwnerLearningActiveMcpGrant>> | Record<string, CloudOwnerLearningActiveMcpGrant>,
  options: {
    strict?: boolean;
    actionLabel: string;
    writeEmptyVersionTombstone?: boolean;
    reconciliationPayload?: Record<string, unknown>;
    enqueueReconciliationOnFailure?: boolean;
  },
): Promise<void> {
  const transport = getCloudAuthStateTransport();
  if (!transport) return;

  let lastError: unknown = null;
  for (let attempt = 0; attempt <= GRANT_CAS_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      const checkNowMs = readNowMs();
      const existing = await transport.getOwnerLearningActiveMcp(userId);
      const liveGrants: Record<string, CloudOwnerLearningActiveMcpGrant> = {};
      for (const [key, entry] of Object.entries(existing?.grants ?? {})) {
        if (entry && typeof entry.expiresAtMs === "number" && entry.expiresAtMs > checkNowMs) {
          liveGrants[key] = { ...entry };
        }
      }
      const nextGrants = await mutate(liveGrants, transport, checkNowMs);
      const activeEntries = Object.entries(nextGrants).filter(
        ([, entry]) => entry && typeof entry.expiresAtMs === "number" && entry.expiresAtMs > checkNowMs,
      );

      if (activeEntries.length === 0) {
        if (!existing && !options.writeEmptyVersionTombstone) {
          return;
        }
        // Retain a versioned empty marker with a fresh unique UUID version (never reusing
        // revision numbers across delete/recreate, and blocking concurrent stale writers
        // that previously observed an absent or older marker — SEC-8, SEC-10, RUN-15, RUN-17, RUN-21).
        const emptyTtl = Math.floor(checkNowMs / 1000) + OWNER_LEARNING_EMPTY_MARKER_TTL_SECONDS;
        const written = await transport.setOwnerLearningActiveMcp(
          { userId, version: randomUUID(), grants: {} },
          emptyTtl,
          { expectedVersion: existing ? existing.version : null },
        );
        if (written) return;
      } else {
        const sanitized: Record<string, CloudOwnerLearningActiveMcpGrant> = Object.fromEntries(activeEntries);
        const maxExpMs = Math.max(...activeEntries.map(([, entry]) => entry.expiresAtMs));
        const written = await transport.setOwnerLearningActiveMcp(
          { userId, version: randomUUID(), grants: sanitized },
          Math.ceil(maxExpMs / 1000) + ACCESS_TOKEN_TTL_GRACE_SECONDS,
          { expectedVersion: existing ? existing.version : null },
        );
        if (written) return;
      }

      lastError = new Error(`Version conflict updating owner-learning MCP grants for ${userId}`);
    } catch (error) {
      lastError = error;
    }

    if (attempt < GRANT_CAS_RETRY_DELAYS_MS.length) {
      const delay = GRANT_CAS_RETRY_DELAYS_MS[attempt]!;
      const jitter = Math.floor(Math.random() * Math.max(5, Math.floor(delay / 2)));
      await new Promise((resolve) => setTimeout(resolve, delay + jitter));
    }
  }

  console.warn(
    `[auth-state-sync] Failed to ${options.actionLabel} active owner-learning MCP grant:`,
    userId,
    lastError instanceof Error ? lastError.message : lastError,
  );
  if (options.reconciliationPayload && options.enqueueReconciliationOnFailure !== false) {
    try {
      await enqueueAsyncJobWithOutboxFallback("auth_state_owner_learning_sync", userId, {
        payload: options.reconciliationPayload,
      });
    } catch (enqueueError) {
      console.error(
        `[auth-state-sync] Failed to enqueue owner-learning grant reconciliation for ${userId}:`,
        enqueueError instanceof Error ? enqueueError.message : enqueueError,
      );
    }
  }
  if (options.strict) {
    throw new DynamoAuthUnavailableError(
      `Failed to ${options.actionLabel} active owner-learning MCP grant for user ${userId}`,
      lastError,
    );
  }
}

export async function recordOwnerLearningActiveMcpGrantInCloud(
  userId: string,
  accessTokenId: string,
  tokenHash: string,
  familyId: string | null,
  scope: string,
  expiresAtIso: string,
  options: {
    nowMs?: number;
    strict?: boolean;
    enqueueReconciliationOnFailure?: boolean;
  } = {},
): Promise<void> {
  const parsed = parseMcpOAuthScopeSet(scope);
  if (!parsed || !OWNER_LEARNING_MCP_READ_SCOPES.every((required) => parsed.has(required))) {
    return;
  }
  const initialNowMs = options.nowMs ?? Date.now();
  const expiresAtMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= initialNowMs) return;

  const key = ownerLearningMcpAccessGrantKey(accessTokenId);
  await mutateOwnerLearningActiveMcpGrants(
    userId,
    () => options.nowMs ?? Date.now(),
    async (liveGrants, transport, checkNowMs) => {
      // Re-verify live DynamoDB token + family state AFTER reading the marker on every
      // CAS attempt so a concurrent family/token revocation cannot be overwritten (RUN-21).
      const verified = await verifyMcpAccessGrantLiveInCloud(transport, tokenHash, checkNowMs);
      if (!verified.active) {
        delete liveGrants[key];
        return liveGrants;
      }
      const existingExp = liveGrants[key]?.expiresAtMs ?? 0;
      liveGrants[key] = {
        expiresAtMs: Math.max(existingExp, expiresAtMs, verified.expiresAtMs),
        familyId: verified.familyId ?? familyId,
        createdAtMs: verified.createdAtMs,
      };
      return liveGrants;
    },
    {
      strict: options.strict,
      actionLabel: "record",
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
      reconciliationPayload: {
        action: "record",
        accessTokenId,
        tokenHash,
        familyId,
        scope,
        expiresAtIso,
      },
    },
  );
}

export async function removeOwnerLearningActiveMcpAccessGrantInCloud(
  userId: string,
  accessTokenId: string,
  nowMs?: number,
  options: { strict?: boolean; enqueueReconciliationOnFailure?: boolean } = {},
): Promise<void> {
  const key = ownerLearningMcpAccessGrantKey(accessTokenId);
  await mutateOwnerLearningActiveMcpGrants(
    userId,
    () => nowMs ?? Date.now(),
    (liveGrants) => {
      delete liveGrants[key];
      return liveGrants;
    },
    {
      strict: options.strict,
      actionLabel: "remove",
      writeEmptyVersionTombstone: true,
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
      reconciliationPayload: {
        action: "remove_access",
        accessTokenId,
      },
    },
  );
}

export async function removeOwnerLearningActiveMcpFamilyGrantsInCloud(
  userId: string,
  familyId: string,
  nowMs?: number,
  options: { strict?: boolean; enqueueReconciliationOnFailure?: boolean } = {},
): Promise<void> {
  await mutateOwnerLearningActiveMcpGrants(
    userId,
    () => nowMs ?? Date.now(),
    (liveGrants) => {
      for (const [key, entry] of Object.entries(liveGrants)) {
        if (entry.familyId === familyId) {
          delete liveGrants[key];
        }
      }
      return liveGrants;
    },
    {
      strict: options.strict,
      actionLabel: "remove family",
      writeEmptyVersionTombstone: true,
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
      reconciliationPayload: {
        action: "remove_family",
        familyId,
      },
    },
  );
}

export async function clearAllOwnerLearningActiveMcpGrantsInCloud(
  userId: string,
  nowMs?: number,
  options: {
    strict?: boolean;
    enqueueReconciliationOnFailure?: boolean;
    /**
     * Revocation cutoff preserved across retries. On every CAS attempt AFTER reading
     * the marker, live user eligibility is re-evaluated from DynamoDB: if the user is
     * currently banned/deleted all grants are cleared; if an overlapping unban made
     * the user active again, only grants issued before `max(liveUser.revokedBeforeMs,
     * revokedBeforeMs)` (or missing `createdAtMs`) are pruned so fresh post-unban
     * grants survive (RUN-24, RUN-25, SEC-13).
     */
    revokedBeforeMs?: number;
  } = {},
): Promise<void> {
  const cutoffMs = options.revokedBeforeMs;
  await mutateOwnerLearningActiveMcpGrants(
    userId,
    () => nowMs ?? Date.now(),
    async (liveGrants, activeTransport) => {
      const liveUser = await activeTransport.getUserSnapshot(userId);
      if (liveUser && isSnapshotActiveUser(liveUser)) {
        const effectiveCutoffMs = Math.max(liveUser.revokedBeforeMs, cutoffMs ?? 0);
        if (effectiveCutoffMs > 0) {
          for (const [key, entry] of Object.entries(liveGrants)) {
            if (entry.createdAtMs === undefined || entry.createdAtMs < effectiveCutoffMs) {
              delete liveGrants[key];
            }
          }
        }
        return liveGrants;
      }
      return {};
    },
    {
      strict: options.strict,
      actionLabel: "clear all",
      writeEmptyVersionTombstone: true,
      enqueueReconciliationOnFailure: options.enqueueReconciliationOnFailure,
      reconciliationPayload: {
        action: "clear_all",
        ...(cutoffMs !== undefined && cutoffMs > 0 ? { revokedBeforeMs: cutoffMs } : {}),
      },
    },
  );
}

export interface AuthStateBackfillSummary {
  skipped: boolean;
  users: number;
  mcpClients: number;
  mcpAuthCodes: number;
  mcpRefreshTokens: number;
  mcpAccessTokens: number;
  webRefreshTokens: number;
  pendingOwnerLearningOffers: number;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index]!;
      index += 1;
      await worker(current);
    }
  });
  await Promise.all(workers);
}

/**
 * Non-destructive, conditional monotonic import of PostgreSQL auth state into
 * DynamoDB (`HouseAuthState-{env}`). Never overwrites newer DynamoDB rotations,
 * revocations, or user snapshots, making interrupted retries and `--reconcile`
 * runs safe against live traffic.
 */
export async function backfillCloudAuthStateFromDb(
  db: DrizzleDB,
  options: { now?: Date; reconcile?: boolean } = {},
): Promise<AuthStateBackfillSummary> {
  const transport = getCloudAuthStateTransport();
  if (!transport) {
    return {
      skipped: true,
      users: 0,
      mcpClients: 0,
      mcpAuthCodes: 0,
      mcpRefreshTokens: 0,
      mcpAccessTokens: 0,
      webRefreshTokens: 0,
      pendingOwnerLearningOffers: 0,
    };
  }

  if (!options.reconcile && await transport.isSeeded()) {
    return {
      skipped: true,
      users: 0,
      mcpClients: 0,
      mcpAuthCodes: 0,
      mcpRefreshTokens: 0,
      mcpAccessTokens: 0,
      webRefreshTokens: 0,
      pendingOwnerLearningOffers: 0,
    };
  }

  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  // 1. Registered MCP OAuth clients (conditional insert-if-absent)
  const clients = await db.select().from(schema.mcpOauthClients);
  let importedClients = 0;
  await runWithConcurrency(clients, 10, async (client) => {
    const doc: CloudMcpOAuthClient = {
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUris: client.redirectUris,
      grantTypes: client.grantTypes,
      responseTypes: client.responseTypes,
      scope: client.scope,
      tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
      clientUri: client.clientUri,
      logoUri: client.logoUri,
      tosUri: client.tosUri,
      policyUri: client.policyUri,
      createdAt: client.createdAt,
    };
    if (await transport.putMcpClientIfAbsent(doc)) importedClients += 1;
  });

  // 2. Unexpired MCP authorization codes (preserves 5-minute in-flight consent flows)
  const authCodeRows = await db
    .select()
    .from(schema.mcpOauthAuthorizationCodes)
    .where(gt(schema.mcpOauthAuthorizationCodes.expiresAt, nowIso));
  let importedAuthCodes = 0;
  await runWithConcurrency(authCodeRows, 10, async (row) => {
    const expMs = Date.parse(row.expiresAt) || nowMs;
    const ttl = Math.ceil(expMs / 1000) + AUTH_CODE_TTL_GRACE_SECONDS;
    const doc: CloudMcpOAuthAuthorizationCode = {
      id: row.id,
      codeHash: row.codeHash,
      userId: row.userId,
      walletAddress: row.walletAddress,
      clientId: row.clientId,
      redirectUri: row.redirectUri,
      resourceUri: row.resourceUri,
      scope: row.scope,
      codeChallenge: row.codeChallenge,
      codeChallengeMethod: row.codeChallengeMethod,
      expiresAt: row.expiresAt,
      usedAt: row.usedAt,
      createdAt: row.createdAt,
    };
    if (await transport.putMcpAuthorizationCodeIfAbsent(doc, ttl)) importedAuthCodes += 1;
  });

  // 3. Unexpired MCP refresh tokens: aggregate & write each family ONCE monotonically,
  //    then import token items conditionally without overwriting live rotations.
  const mcpRefreshRows = await db
    .select()
    .from(schema.mcpOauthRefreshTokens)
    .where(gt(schema.mcpOauthRefreshTokens.expiresAt, nowIso));

  const mcpFamilies = new Map<string, { state: CloudTokenFamilyState; maxExpMs: number }>();
  for (const row of mcpRefreshRows) {
    const expMs = Date.parse(row.expiresAt) || nowMs;
    const createdAtMs = Date.parse(row.createdAt) || nowMs;
    const prev = mcpFamilies.get(row.tokenFamilyId);
    mcpFamilies.set(row.tokenFamilyId, {
      state: {
        familyId: row.tokenFamilyId,
        userId: row.userId,
        revokedAt: prev?.state.revokedAt ?? row.revokedAt ?? null,
        createdAtMs: Math.min(prev?.state.createdAtMs ?? createdAtMs, createdAtMs),
      },
      maxExpMs: Math.max(prev?.maxExpMs ?? 0, expMs),
    });
  }

  const revokedMcpFamilies = new Set<string>();
  await runWithConcurrency([...mcpFamilies.values()], 10, async (entry) => {
    const ttl = Math.ceil(entry.maxExpMs / 1000) + TOKEN_TTL_GRACE_SECONDS;
    const effective = await transport.putFamilyMonotonic("mcp", entry.state, ttl);
    if (effective.revokedAt) {
      revokedMcpFamilies.add(entry.state.familyId);
    }
  });

  let importedMcpRefresh = 0;
  await runWithConcurrency(mcpRefreshRows, 10, async (row) => {
    const expMs = Date.parse(row.expiresAt) || nowMs;
    const ttl = Math.ceil(expMs / 1000) + TOKEN_TTL_GRACE_SECONDS;
    const doc: CloudMcpOAuthRefreshToken = {
      id: row.id,
      tokenHash: row.tokenHash,
      tokenFamilyId: row.tokenFamilyId,
      userId: row.userId,
      walletAddress: row.walletAddress,
      clientId: row.clientId,
      resourceUri: row.resourceUri,
      scope: row.scope,
      audience: row.audience,
      purpose: row.purpose,
      expiresAt: row.expiresAt,
      replacedAt: row.replacedAt,
      revokedAt: row.revokedAt,
      reusedAt: row.reusedAt,
      createdAtMs: Date.parse(row.createdAt) || nowMs,
    };
    if (await transport.putMcpRefreshTokenIfAbsent(doc, ttl)) importedMcpRefresh += 1;
  });

  // 4. Unexpired non-revoked MCP access tokens + deterministic owner-learning grant aggregation
  const mcpAccessRows = await db
    .select()
    .from(schema.mcpOauthAccessTokens)
    .where(and(
      isNull(schema.mcpOauthAccessTokens.revokedAt),
      gt(schema.mcpOauthAccessTokens.expiresAt, nowIso),
    ));

  // Ensure any access-token family not present in unexpired refresh rows is written ONCE first.
  const orphanAccessFamilies = new Map<string, { userId: string; maxExpMs: number; createdAtMs: number }>();
  for (const row of mcpAccessRows) {
    if (!row.refreshTokenFamilyId || mcpFamilies.has(row.refreshTokenFamilyId)) continue;
    const expMs = Date.parse(row.expiresAt) || nowMs;
    const createdAtMs = Date.parse(row.createdAt) || nowMs;
    const prev = orphanAccessFamilies.get(row.refreshTokenFamilyId);
    orphanAccessFamilies.set(row.refreshTokenFamilyId, {
      userId: row.userId,
      maxExpMs: Math.max(prev?.maxExpMs ?? 0, expMs),
      createdAtMs: Math.min(prev?.createdAtMs ?? createdAtMs, createdAtMs),
    });
  }
  await runWithConcurrency([...orphanAccessFamilies.entries()], 10, async ([familyId, info]) => {
    const [revokedSibling] = await db
      .select({ revokedAt: schema.mcpOauthRefreshTokens.revokedAt })
      .from(schema.mcpOauthRefreshTokens)
      .where(and(
        eq(schema.mcpOauthRefreshTokens.tokenFamilyId, familyId),
        sql`${schema.mcpOauthRefreshTokens.revokedAt} IS NOT NULL`,
      ))
      .limit(1);
    const ttl = Math.ceil(info.maxExpMs / 1000) + ACCESS_TOKEN_TTL_GRACE_SECONDS;
    const effective = await transport.putFamilyMonotonic(
      "mcp",
      {
        familyId,
        userId: info.userId,
        revokedAt: revokedSibling?.revokedAt ?? null,
        createdAtMs: info.createdAtMs,
      },
      ttl,
    );
    if (effective.revokedAt) {
      revokedMcpFamilies.add(familyId);
    }
  });

  const ownerLearningGrantsByUser = new Map<
    string,
    Record<string, CloudOwnerLearningActiveMcpGrant & { tokenHash: string }>
  >();
  let importedMcpAccess = 0;
  await runWithConcurrency(mcpAccessRows, 10, async (row) => {
    const expMs = Date.parse(row.expiresAt) || nowMs;
    const ttl = Math.ceil(expMs / 1000) + ACCESS_TOKEN_TTL_GRACE_SECONDS;
    const doc: CloudMcpOAuthAccessToken = {
      id: row.id,
      tokenHash: row.tokenHash,
      userId: row.userId,
      walletAddress: row.walletAddress,
      clientId: row.clientId,
      resourceUri: row.resourceUri,
      scope: row.scope,
      audience: row.audience,
      purpose: row.purpose,
      refreshTokenId: row.refreshTokenId,
      refreshTokenFamilyId: row.refreshTokenFamilyId,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      createdAtMs: Date.parse(row.createdAt) || nowMs,
    };
    const inserted = await transport.putMcpAccessTokenIfAbsent(doc, ttl);
    if (inserted) importedMcpAccess += 1;

    const parsedScopes = parseMcpOAuthScopeSet(row.scope);
    if (
      expMs > nowMs
      && parsedScopes
      && OWNER_LEARNING_MCP_READ_SCOPES.every((required) => parsedScopes.has(required))
    ) {
      let effectivelyActive = false;
      if (inserted) {
        const famRevoked = row.refreshTokenFamilyId
          ? revokedMcpFamilies.has(row.refreshTokenFamilyId)
          : false;
        effectivelyActive = !famRevoked;
      } else {
        // Token already exists in DynamoDB: inspect effective live DynamoDB token + family state
        // so reconciliation never resurrects a grant that was already revoked live in DynamoDB.
        const live = await transport.getMcpAccessTokenBundle({ tokenHash: row.tokenHash });
        const liveToken = live.token;
        const liveExpMs = liveToken ? Date.parse(liveToken.expiresAt) : NaN;
        const liveFamActive = !liveToken?.refreshTokenFamilyId
          || Boolean(live.family && !live.family.revokedAt);
        effectivelyActive = Boolean(
          liveToken
          && !liveToken.revokedAt
          && Number.isFinite(liveExpMs)
          && liveExpMs > nowMs
          && liveFamActive,
        );
      }
      if (effectivelyActive) {
        const grants = ownerLearningGrantsByUser.get(row.userId) ?? {};
        const key = ownerLearningMcpAccessGrantKey(row.id);
        const prev = grants[key];
        grants[key] = {
          tokenHash: row.tokenHash,
          expiresAtMs: Math.max(prev?.expiresAtMs ?? 0, expMs),
          familyId: row.refreshTokenFamilyId,
        };
        ownerLearningGrantsByUser.set(row.userId, grants);
      }
    }
  });

  // 4b. Sync all user auth-eligibility snapshots BEFORE finalizing owner-learning active MCP
  //     grants so verifyMcpAccessGrantLiveInCloud always observes authoritative banned/deleted
  //     and revokedBeforeMs state during initial backfill and --reconcile (SEC-11, RUN-22).
  const userIds = await db.select({ id: schema.users.id }).from(schema.users);
  let syncedUsers = 0;
  await runWithConcurrency(userIds, 10, async ({ id }) => {
    const result = await upsertUserSnapshotWithMonotonicWatermark(
      async (existing) => loadUserAuthSnapshotFromDb(db, id, {
        existingRevokedBeforeMs: existing?.revokedBeforeMs ?? 0,
        nowMs: Math.max(nowMs, Date.now()),
      }),
      id,
      {
        skipIfExistingNewerThanMs: nowMs,
        enqueueReconciliationOnFailure: false,
      },
    );
    if (result) syncedUsers += 1;
  });

  // Merge aggregated owner-learning active MCP grants strictly under version CAS,
  // re-verifying every candidate token/family/user bundle INSIDE each CAS attempt AFTER reading
  // the marker so a concurrent live revocation (including when the marker was previously
  // absent) or user ban/watermark triggers a version conflict and is never resurrected
  // (SEC-10, SEC-11, RUN-17, RUN-22).
  await runWithConcurrency([...ownerLearningGrantsByUser.entries()], 10, async ([userId, grants]) => {
    await mutateOwnerLearningActiveMcpGrants(
      userId,
      () => Math.max(nowMs, Date.now()),
      async (liveGrants, activeTransport, checkNowMs) => {
        for (const [k, entry] of Object.entries(grants)) {
          const verified = await verifyMcpAccessGrantLiveInCloud(
            activeTransport,
            entry.tokenHash,
            checkNowMs,
          );
          if (verified.active) {
            const prev = liveGrants[k];
            liveGrants[k] = {
              expiresAtMs: Math.max(prev?.expiresAtMs ?? 0, entry.expiresAtMs, verified.expiresAtMs),
              familyId: verified.familyId ?? entry.familyId,
              createdAtMs: verified.createdAtMs,
            };
          } else {
            delete liveGrants[k];
          }
        }
        return liveGrants;
      },
      {
        strict: true,
        actionLabel: "backfill",
        enqueueReconciliationOnFailure: false,
      },
    );
  });

  // 5. Unexpired web session refresh tokens: aggregate & write each family ONCE monotonically,
  //    then import individual token rows independently (no shared-family transaction conflicts).
  const webRefreshRows = await db
    .select()
    .from(schema.userSessionRefreshTokens)
    .where(gt(schema.userSessionRefreshTokens.expiresAt, now));

  const webFamilies = new Map<string, { state: CloudTokenFamilyState; maxExpMs: number }>();
  for (const row of webRefreshRows) {
    const expMs = row.expiresAt.getTime();
    const createdAtMs = row.createdAt.getTime();
    const prev = webFamilies.get(row.tokenFamilyId);
    webFamilies.set(row.tokenFamilyId, {
      state: {
        familyId: row.tokenFamilyId,
        userId: row.userId,
        revokedAt: prev?.state.revokedAt ?? (row.revokedAt ? row.revokedAt.toISOString() : null),
        createdAtMs: Math.min(prev?.state.createdAtMs ?? createdAtMs, createdAtMs),
      },
      maxExpMs: Math.max(prev?.maxExpMs ?? 0, expMs),
    });
  }

  await runWithConcurrency([...webFamilies.values()], 10, async (entry) => {
    const ttl = Math.ceil(entry.maxExpMs / 1000) + TOKEN_TTL_GRACE_SECONDS;
    await transport.putFamilyMonotonic("web", entry.state, ttl);
  });

  let importedWebRefresh = 0;
  await runWithConcurrency(webRefreshRows, 10, async (row) => {
    const expMs = row.expiresAt.getTime();
    const ttl = Math.ceil(expMs / 1000) + TOKEN_TTL_GRACE_SECONDS;
    const doc: CloudWebRefreshToken = {
      id: row.id,
      tokenHash: row.tokenHash,
      tokenFamilyId: row.tokenFamilyId,
      userId: row.userId,
      authenticatedAtMs: row.authenticatedAt.getTime(),
      expiresAtMs: expMs,
      replacedAtMs: row.replacedAt ? row.replacedAt.getTime() : null,
      revokedAtMs: row.revokedAt ? row.revokedAt.getTime() : null,
      reusedAtMs: row.reusedAt ? row.reusedAt.getTime() : null,
      createdAtMs: row.createdAt.getTime(),
    };
    if (await transport.putWebRefreshTokenIfAbsent(doc, ttl)) importedWebRefresh += 1;
  });

  // 7. Pending owner-learning MCP offers (strict writes before markSeeded!)
  const pendingOffers = await db
    .selectDistinct({ ownerUserId: schema.agentLearningEvents.ownerUserId })
    .from(schema.agentLearningEvents)
    .where(and(
      eq(schema.agentLearningEvents.kind, "mcp_offer_viewed"),
      sql`${schema.agentLearningEvents.payload}->>'connectionState' = 'not_connected'`,
      sql`NOT EXISTS (
        SELECT 1
        FROM agent_learning_events connected
        WHERE connected.owner_user_id = ${schema.agentLearningEvents.ownerUserId}
          AND connected.review_id = ${schema.agentLearningEvents.reviewId}
          AND connected.kind = 'mcp_connected'
      )`,
    ));

  let writtenPendingOffers = 0;
  await runWithConcurrency(pendingOffers, 10, async ({ ownerUserId }) => {
    const written = await recordOwnerLearningPendingOfferInCloud(ownerUserId, nowMs, { strict: true });
    if (written) writtenPendingOffers += 1;
  });

  // 8. Global zero-wake shell metadata (moderation pending count + active season).
  await backfillGlobalCloudShellStateFromDb(db, {
    nowMs,
    reconcile: options.reconcile === true,
  });

  await transport.markSeeded(nowMs);

  return {
    skipped: false,
    users: syncedUsers,
    mcpClients: importedClients,
    mcpAuthCodes: importedAuthCodes,
    mcpRefreshTokens: importedMcpRefresh,
    mcpAccessTokens: importedMcpAccess,
    webRefreshTokens: importedWebRefresh,
    pendingOwnerLearningOffers: writtenPendingOffers,
  };
}

export async function ensureCloudAuthStateSeeded(
  db: DrizzleDB,
): Promise<AuthStateBackfillSummary | null> {
  if (!isCloudAuthStateActive()) return null;
  return backfillCloudAuthStateFromDb(db, { reconcile: false });
}
