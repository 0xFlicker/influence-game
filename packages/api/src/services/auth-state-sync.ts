import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import { getPermissionsForUser, hasProductionRole } from "../db/rbac.js";
import {
  getCloudAuthStateTransport,
  isCloudAuthStateActive,
  type CloudMcpOAuthAccessToken,
  type CloudMcpOAuthClient,
  type CloudMcpOAuthRefreshToken,
  type CloudTokenFamilyState,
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

const ZERO_WALLET_ADDRESS = "0x0000000000000000000000000000000000000000";
const RETROSPECTIVE_RECOVERY_ROLES = new Set(["sysop", "admin", "producer"]);

const ACTIVE_USER_SNAPSHOT_TTL_SECONDS = 30 * 24 * 60 * 60;
const REVOKED_USER_SNAPSHOT_TTL_SECONDS = 95 * 24 * 60 * 60;
const TOKEN_TTL_GRACE_SECONDS = 7 * 24 * 60 * 60;
const ACCESS_TOKEN_TTL_GRACE_SECONDS = 60 * 60;
const OWNER_LEARNING_PENDING_TTL_SECONDS = 30 * 24 * 60 * 60;

export function ttlForUserSnapshot(
  snapshot: Pick<CloudUserAuthSnapshot, "deletedAt" | "bannedAt" | "revokedBeforeMs">,
  nowMs = Date.now(),
): number {
  const durationSeconds = (
    snapshot.deletedAt !== null
    || snapshot.bannedAt !== null
    || snapshot.revokedBeforeMs > 0
  )
    ? REVOKED_USER_SNAPSHOT_TTL_SECONDS
    : ACTIVE_USER_SNAPSHOT_TTL_SECONDS;
  return Math.floor(nowMs / 1000) + durationSeconds;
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

async function projectLoginMethodsLocal(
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
      displayName: schema.users.displayName,
      createdAt: schema.users.createdAt,
      deletedAt: schema.users.deletedAt,
      bannedAt: schema.users.bannedAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId));

  if (!user) return null;

  const [[service], rbac, legal, loginMethods] = await Promise.all([
    db
      .select({ enabled: schema.servicePrincipals.enabled })
      .from(schema.servicePrincipals)
      .where(eq(schema.servicePrincipals.userId, user.id)),
    getPermissionsForUser(db, user.id),
    projectCurrentLegalAcceptance(db, user.id),
    projectLoginMethodsLocal(db, user.id),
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
    loginMethods,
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

  const nowMs = options.nowMs ?? Date.now();
  await transport.putUserSnapshot(fresh, ttlForUserSnapshot(fresh, nowMs));
  return fresh;
}

export async function syncUserAuthSnapshotToCloud(
  db: Pick<DrizzleDB, "select">,
  userId: string,
  options: {
    revokedBeforeMs?: number;
    clearOwnerLearningMcp?: boolean;
    nowMs?: number;
    strict?: boolean;
  } = {},
): Promise<CloudUserAuthSnapshot | null> {
  const transport = getCloudAuthStateTransport();
  if (!transport) return null;

  const nowMs = options.nowMs ?? Date.now();
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const existing = await transport.getUserSnapshot(userId).catch(() => null);
      const mergedRevokedBeforeMs = Math.max(
        existing?.revokedBeforeMs ?? 0,
        options.revokedBeforeMs ?? 0,
      );
      const snapshot = await loadUserAuthSnapshotFromDb(db, userId, {
        existingRevokedBeforeMs: mergedRevokedBeforeMs,
        nowMs,
      });
      if (snapshot) {
        await transport.putUserSnapshot(snapshot, ttlForUserSnapshot(snapshot, nowMs));
      }
      if (options.clearOwnerLearningMcp) {
        await transport.clearOwnerLearningActiveMcp(userId);
      }
      return snapshot;
    } catch (error) {
      lastError = error;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
  }
  console.error(
    "[auth-state-sync] Failed to synchronize user auth snapshot to DynamoDB:",
    userId,
    lastError instanceof Error ? lastError.message : lastError,
  );
  if (options.strict) throw lastError;
  return null;
}

export async function putDirectUserAuthSnapshotToCloud(
  snapshot: CloudUserAuthSnapshot,
  options: { clearOwnerLearningMcp?: boolean; nowMs?: number } = {},
): Promise<void> {
  const transport = getCloudAuthStateTransport();
  if (!transport) return;
  const nowMs = options.nowMs ?? Date.now();
  try {
    const existing = await transport.getUserSnapshot(snapshot.userId).catch(() => null);
    const merged: CloudUserAuthSnapshot = {
      ...snapshot,
      revokedBeforeMs: Math.max(existing?.revokedBeforeMs ?? 0, snapshot.revokedBeforeMs),
      updatedAtMs: nowMs,
    };
    await transport.putUserSnapshot(merged, ttlForUserSnapshot(merged, nowMs));
    if (options.clearOwnerLearningMcp) {
      await transport.clearOwnerLearningActiveMcp(snapshot.userId);
    }
  } catch (error) {
    console.error(
      "[auth-state-sync] Failed to write user auth snapshot to DynamoDB:",
      snapshot.userId,
      error instanceof Error ? error.message : error,
    );
  }
}

export async function recordOwnerLearningPendingOfferInCloud(
  userId: string,
  nowMs = Date.now(),
): Promise<void> {
  const transport = getCloudAuthStateTransport();
  if (!transport) return;
  try {
    await transport.setOwnerLearningPendingOffer(
      userId,
      nowMs,
      Math.floor(nowMs / 1000) + OWNER_LEARNING_PENDING_TTL_SECONDS,
    );
  } catch (error) {
    console.warn(
      "[auth-state-sync] Failed to record pending owner-learning MCP offer in DynamoDB:",
      userId,
      error instanceof Error ? error.message : error,
    );
  }
}

export async function recordOwnerLearningActiveMcpInCloud(
  userId: string,
  scope: string,
  expiresAtIso: string,
): Promise<void> {
  const transport = getCloudAuthStateTransport();
  if (!transport) return;
  const parsed = parseMcpOAuthScopeSet(scope);
  if (!parsed || !OWNER_LEARNING_MCP_READ_SCOPES.every((required) => parsed.has(required))) {
    return;
  }
  const expiresAtMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return;
  try {
    await transport.setOwnerLearningActiveMcp(
      { userId, expiresAtMs, scopes: [...parsed] },
      Math.ceil(expiresAtMs / 1000) + ACCESS_TOKEN_TTL_GRACE_SECONDS,
    );
  } catch (error) {
    console.warn(
      "[auth-state-sync] Failed to record active owner-learning MCP token marker:",
      userId,
      error instanceof Error ? error.message : error,
    );
  }
}

export interface AuthStateBackfillSummary {
  skipped: boolean;
  users: number;
  mcpClients: number;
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

export async function backfillCloudAuthStateFromDb(
  db: DrizzleDB,
  options: { now?: Date; force?: boolean } = {},
): Promise<AuthStateBackfillSummary> {
  const transport = getCloudAuthStateTransport();
  if (!transport) {
    return {
      skipped: true,
      users: 0,
      mcpClients: 0,
      mcpRefreshTokens: 0,
      mcpAccessTokens: 0,
      webRefreshTokens: 0,
      pendingOwnerLearningOffers: 0,
    };
  }

  if (!options.force && await transport.isSeeded()) {
    return {
      skipped: true,
      users: 0,
      mcpClients: 0,
      mcpRefreshTokens: 0,
      mcpAccessTokens: 0,
      webRefreshTokens: 0,
      pendingOwnerLearningOffers: 0,
    };
  }

  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  // 1. Registered MCP OAuth clients
  const clients = await db.select().from(schema.mcpOauthClients);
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
    await transport.putMcpClient(doc);
  });

  // 2. Unexpired MCP refresh tokens & their token families
  const mcpRefreshRows = await db
    .select()
    .from(schema.mcpOauthRefreshTokens)
    .where(gt(schema.mcpOauthRefreshTokens.expiresAt, nowIso));

  const mcpFamilyRevoked = new Map<string, { userId: string; revokedAt: string | null; maxExpMs: number }>();
  for (const row of mcpRefreshRows) {
    const expMs = Date.parse(row.expiresAt) || nowMs;
    const prev = mcpFamilyRevoked.get(row.tokenFamilyId);
    mcpFamilyRevoked.set(row.tokenFamilyId, {
      userId: row.userId,
      revokedAt: prev?.revokedAt ?? row.revokedAt ?? null,
      maxExpMs: Math.max(prev?.maxExpMs ?? 0, expMs),
    });
  }

  const writtenMcpFamilies = new Set<string>();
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
    let familyPayload: { state: CloudTokenFamilyState; ttlEpochSeconds: number } | undefined;
    if (!writtenMcpFamilies.has(row.tokenFamilyId)) {
      writtenMcpFamilies.add(row.tokenFamilyId);
      const fam = mcpFamilyRevoked.get(row.tokenFamilyId)!;
      familyPayload = {
        state: {
          familyId: row.tokenFamilyId,
          userId: fam.userId,
          revokedAt: fam.revokedAt,
          createdAtMs: doc.createdAtMs,
        },
        ttlEpochSeconds: Math.ceil(fam.maxExpMs / 1000) + TOKEN_TTL_GRACE_SECONDS,
      };
    }
    await transport.putMcpRefreshToken(doc, ttl, familyPayload);
  });

  // 3. Unexpired non-revoked MCP access tokens
  const mcpAccessRows = await db
    .select()
    .from(schema.mcpOauthAccessTokens)
    .where(and(
      isNull(schema.mcpOauthAccessTokens.revokedAt),
      gt(schema.mcpOauthAccessTokens.expiresAt, nowIso),
    ));

  await runWithConcurrency(mcpAccessRows, 10, async (row) => {
    const expMs = Date.parse(row.expiresAt) || nowMs;
    const ttl = Math.ceil(expMs / 1000) + ACCESS_TOKEN_TTL_GRACE_SECONDS;
    if (row.refreshTokenFamilyId && !writtenMcpFamilies.has(row.refreshTokenFamilyId)) {
      writtenMcpFamilies.add(row.refreshTokenFamilyId);
      const [revokedSibling] = await db
        .select({ revokedAt: schema.mcpOauthRefreshTokens.revokedAt })
        .from(schema.mcpOauthRefreshTokens)
        .where(and(
          eq(schema.mcpOauthRefreshTokens.tokenFamilyId, row.refreshTokenFamilyId),
          sql`${schema.mcpOauthRefreshTokens.revokedAt} IS NOT NULL`,
        ))
        .limit(1);
      await transport.putMcpFamily(
        {
          familyId: row.refreshTokenFamilyId,
          userId: row.userId,
          revokedAt: revokedSibling?.revokedAt ?? null,
          createdAtMs: Date.parse(row.createdAt) || nowMs,
        },
        ttl,
      );
    }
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
    await transport.putMcpAccessToken(doc, ttl);
    await recordOwnerLearningActiveMcpInCloud(row.userId, row.scope, row.expiresAt);
  });

  // 4. Unexpired web session refresh tokens & families
  const webRefreshRows = await db
    .select()
    .from(schema.userSessionRefreshTokens)
    .where(gt(schema.userSessionRefreshTokens.expiresAt, now));

  const webFamilyInfo = new Map<string, { userId: string; revokedAt: string | null; maxExpMs: number }>();
  for (const row of webRefreshRows) {
    const expMs = row.expiresAt.getTime();
    const prev = webFamilyInfo.get(row.tokenFamilyId);
    webFamilyInfo.set(row.tokenFamilyId, {
      userId: row.userId,
      revokedAt: prev?.revokedAt ?? (row.revokedAt ? row.revokedAt.toISOString() : null),
      maxExpMs: Math.max(prev?.maxExpMs ?? 0, expMs),
    });
  }

  await runWithConcurrency(webRefreshRows, 10, async (row) => {
    const expMs = row.expiresAt.getTime();
    const ttl = Math.ceil(expMs / 1000) + TOKEN_TTL_GRACE_SECONDS;
    const fam = webFamilyInfo.get(row.tokenFamilyId)!;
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
    await transport.putWebRefreshToken(doc, ttl, {
      state: {
        familyId: row.tokenFamilyId,
        userId: fam.userId,
        revokedAt: fam.revokedAt,
        createdAtMs: doc.createdAtMs,
      },
      ttlEpochSeconds: Math.ceil(fam.maxExpMs / 1000) + TOKEN_TTL_GRACE_SECONDS,
    });
  });

  // 5. All user auth-eligibility snapshots
  const userIds = await db.select({ id: schema.users.id }).from(schema.users);
  let syncedUsers = 0;
  await runWithConcurrency(userIds, 10, async ({ id }) => {
    const existing = await transport.getUserSnapshot(id).catch(() => null);
    const snapshot = await loadUserAuthSnapshotFromDb(db, id, {
      existingRevokedBeforeMs: existing?.revokedBeforeMs ?? 0,
      nowMs,
    });
    if (snapshot) {
      await transport.putUserSnapshot(snapshot, ttlForUserSnapshot(snapshot, nowMs));
      syncedUsers += 1;
    }
  });

  // 6. Pending owner-learning MCP offers (so mcp_connected still fires on first MCP call)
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

  await runWithConcurrency(pendingOffers, 10, async ({ ownerUserId }) => {
    await recordOwnerLearningPendingOfferInCloud(ownerUserId, nowMs);
  });

  await transport.markSeeded(nowMs);

  return {
    skipped: false,
    users: syncedUsers,
    mcpClients: clients.length,
    mcpRefreshTokens: mcpRefreshRows.length,
    mcpAccessTokens: mcpAccessRows.length,
    webRefreshTokens: webRefreshRows.length,
    pendingOwnerLearningOffers: pendingOffers.length,
  };
}

export async function ensureCloudAuthStateSeeded(
  db: DrizzleDB,
): Promise<AuthStateBackfillSummary | null> {
  if (!isCloudAuthStateActive()) return null;
  return backfillCloudAuthStateFromDb(db, { force: false });
}
