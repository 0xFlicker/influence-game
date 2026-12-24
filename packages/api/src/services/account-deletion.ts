import { and, eq, isNull, sql } from "drizzle-orm";
import { schema, type DrizzleDB } from "../db/index.js";
import { getPermissionsForUser } from "../db/rbac.js";
import { fireAndForgetAsyncJob, fireAndForgetDiscordRoleSync } from "./cloud-job-dispatcher.js";
import { syncUserAuthSnapshotToCloud } from "./auth-state-sync.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import { isCloudWatchStateActive } from "../lib/aws-dynamodb-watch-state.js";
import { purgeCloudWatchDataForDeletedAccount } from "./watch-tracking.js";
import {
  refreshCancelledWaitingLobbiesPostCommit,
  teardownAccountBillingInTransaction,
  type CancelledWaitingLobbyRef,
} from "./account-billing-lifecycle.js";

/** Close the account without archiving characters or changing accepted entries. */
type Transaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];

export interface DeletedAccountProjectionTarget {
  userId: string;
  userPublicId: string;
  previousHandle: string | null;
  agentIds: string[];
}

export class ProtectedAccountError extends Error {}

export async function countSysops(db: Pick<DrizzleDB, "execute">) {
  const [result] = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int FROM user_roles r JOIN roles ON roles.id = r.role_id
    JOIN users ON users.id = r.user_id WHERE roles.name = 'sysop' AND users.deleted_at IS NULL AND users.banned_at IS NULL`);
  return result?.count ?? 0;
}

export async function finalizeDeletedAccountPostCommit(
  db: DrizzleDB,
  projectionTarget: DeletedAccountProjectionTarget,
  cancelledWaitingGames: readonly CancelledWaitingLobbyRef[] = [],
): Promise<void> {
  await Promise.all([
    syncUserAuthSnapshotToCloud(db, projectionTarget.userId, {
      revokedBeforeMs: Date.now(),
      clearOwnerLearningMcp: true,
    }),
    refreshPublicProjectionsBestEffort(db, {
      kind: "player_visibility_changed",
      ...projectionTarget,
    }),
    purgeCloudWatchDataForDeletedAccount(projectionTarget.userId),
    refreshCancelledWaitingLobbiesPostCommit(db, cancelledWaitingGames),
  ]);
}

export async function deleteAccount(db: DrizzleDB, userId: string) {
  const outcome = await db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('influence:role-management', 0))`);
    const { roles } = await getPermissionsForUser(tx, userId);
    if (roles.includes("sysop") && await countSysops(tx) <= 1) {
      throw new ProtectedAccountError("The last sysop account is protected.");
    }
    return deleteAccountInTransactionWithProjectionTarget(tx, userId);
  });
  await finalizeDeletedAccountPostCommit(db, outcome.projectionTarget, outcome.cancelledWaitingGames);
  return { deletedAt: outcome.deletedAt };
}

export async function deleteAccountInTransaction(tx: Transaction, userId: string, operatorId?: string) {
  const outcome = await deleteAccountInTransactionWithProjectionTarget(tx, userId, operatorId);
  return { deletedAt: outcome.deletedAt };
}

export async function deleteAccountInTransactionWithProjectionTarget(
  tx: Transaction,
  userId: string,
  operatorId?: string,
): Promise<{
  deletedAt: string;
  projectionTarget: DeletedAccountProjectionTarget;
  cancelledWaitingGames: CancelledWaitingLobbyRef[];
}> {
  const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, userId)).for("no key update");
  if (!user) throw new Error("Account not found");
  const ownedAgents = await tx
    .select({ id: schema.agentProfiles.id })
    .from(schema.agentProfiles)
    .where(eq(schema.agentProfiles.userId, userId));
  const projectionTarget: DeletedAccountProjectionTarget = {
    userId,
    userPublicId: user.publicId,
    previousHandle: user.handle,
    agentIds: ownedAgents.map((agent) => agent.id),
  };
  if (user.deletedAt) return { deletedAt: user.deletedAt, projectionTarget, cancelledWaitingGames: [] };
  const [service] = await tx.select().from(schema.servicePrincipals).where(eq(schema.servicePrincipals.userId, userId));
  if (service) throw new ProtectedAccountError("Service accounts cannot use account deletion.");
  const deletedAt = new Date().toISOString();
  const credentials = await tx.select().from(schema.authenticationCredentials).where(eq(schema.authenticationCredentials.userId, userId));
  for (const credential of credentials) {
    // Farcaster is an independent identity, not a House-managed account.
    if (credential.provider === "farcaster") continue;
    await tx.insert(schema.accountDeletionTasks).values({ userId, provider: credential.provider, target: credential.providerSubject });
  }
  // Always enqueue: historical browser tracking can exist even when the
  // account's current analytics preference is disabled.
  await tx.insert(schema.accountDeletionTasks).values({ userId, provider: "posthog", target: user.publicId });
  // Enqueue durable DynamoDB watch-state cleanup only when cloud watch storage
  // is active; local-only installations erase PostgreSQL watch tables directly
  // in this transaction, while cloud erasure tasks must fail closed if a worker
  // lacks HOUSE_WATCH_STATE_TABLE.
  if (isCloudWatchStateActive()) {
    await tx.insert(schema.accountDeletionTasks).values({ userId, provider: "watch_state", target: userId });
  }
  await tx.update(schema.users).set({ deletedAt, deletedByUserId: operatorId, legacyEmailHash: null, walletAddress: null, displayName: null, handle: null })
    .where(eq(schema.users.id, userId));

  await tx.delete(schema.authenticationCredentials).where(eq(schema.authenticationCredentials.userId, userId));
  await tx.delete(schema.verifiedEmailClaims).where(eq(schema.verifiedEmailClaims.userId, userId));
  await tx.delete(schema.mcpOauthAuthorizationCodes).where(eq(schema.mcpOauthAuthorizationCodes.userId, userId));
  await tx.delete(schema.mcpOauthAccessTokens).where(eq(schema.mcpOauthAccessTokens.userId, userId));
  await tx.delete(schema.mcpOauthRefreshTokens).where(eq(schema.mcpOauthRefreshTokens.userId, userId));
  await tx.delete(schema.userSessionRefreshTokens).where(eq(schema.userSessionRefreshTokens.userId, userId));
  await tx.delete(schema.userRoles).where(eq(schema.userRoles.userId, userId));
  await tx.delete(schema.userAnalyticsPreferences).where(eq(schema.userAnalyticsPreferences.userId, userId));
  await tx.delete(schema.userCampaignAttribution).where(eq(schema.userCampaignAttribution.userId, userId));
  await tx.update(schema.houseShareLinks).set({ ownerId: null }).where(eq(schema.houseShareLinks.ownerId, userId));
  await tx.delete(schema.houseShareAccounts).where(eq(schema.houseShareAccounts.userId, userId));
  // Keep authoritative conversion totals and campaign labels. Remove the
  // identifiers used for advertising delivery, and stop all future delivery.
  await tx.execute(sql`UPDATE campaign_conversion_events SET
    public_id = '', client_user_agent = NULL, posthog_session_id = NULL, share_open_id = NULL, mcp_client_id = NULL,
    attribution = attribution - ARRAY['click_id','click_id_param','gclid','fbclid','msclkid','ttclid','twclid','dclid','gbraid','wbraid'],
    posthog_status = 'suppressed', platform_status = 'suppressed', google_status = 'suppressed',
    tiktok_status = 'suppressed', x_status = 'suppressed', google_ad_user_data_granted = false,
    google_request_id = NULL, last_error = NULL, google_last_error = NULL, tiktok_last_error = NULL, x_last_error = NULL
    WHERE user_id = ${userId}`);
  await tx.delete(schema.discordVerificationAttempts).where(eq(schema.discordVerificationAttempts.userId, userId));
  await tx.delete(schema.discordConnectionAudit).where(eq(schema.discordConnectionAudit.userId, userId));
  await tx.update(schema.discordConnections).set({ disconnecting: true, username: "", revision: sql`revision + 1`,
    nextAttemptAt: sql`now()`, attempts: 0, lastError: null }).where(eq(schema.discordConnections.userId, userId));
  await tx.delete(schema.inviteCodes).where(and(eq(schema.inviteCodes.ownerId, userId), isNull(schema.inviteCodes.usedById)));
  await tx.delete(schema.agentEntryIntents).where(eq(schema.agentEntryIntents.userId, userId));
  await tx.delete(schema.notificationDeliveries).where(eq(schema.notificationDeliveries.userId, userId));
  await tx.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userId));
  await tx.delete(schema.userNotificationPreferences).where(eq(schema.userNotificationPreferences.userId, userId));
  await tx.delete(schema.userWatchProgress).where(eq(schema.userWatchProgress.userId, userId));
  await tx.update(schema.watchMomentReactions).set({ userId: null }).where(eq(schema.watchMomentReactions.userId, userId));
  // Attribution is not game authority. Do not touch accepted events, character
  // snapshots, ratings, frozen artwork, queues, seats, or championship entries.
  await tx.update(schema.competitionReceipts).set({ ownerDisplayNameSnapshot: null }).where(eq(schema.competitionReceipts.ownerId, userId));
  await tx.update(schema.seasonHonors).set({ agentChampionOwnerNameSnapshot: null }).where(eq(schema.seasonHonors.agentChampionOwnerId, userId));
  await tx.update(schema.seasonHonors).set({ architectChampionOwnerNameSnapshot: null }).where(eq(schema.seasonHonors.architectChampionOwnerId, userId));
  const billingTeardown = await teardownAccountBillingInTransaction(tx, {
    userId,
    reason: "account_deleted",
    removeWaitingGuestSeats: false,
  });
  fireAndForgetAsyncJob("account_deletion", userId, { delaySeconds: 2 });
  fireAndForgetDiscordRoleSync(userId, { delaySeconds: 2 });
  return {
    deletedAt,
    projectionTarget,
    cancelledWaitingGames: billingTeardown.cancelledWaitingGames,
  };
}
