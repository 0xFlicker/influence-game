import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { DrizzleDB } from "../db/index.js";
import { schema } from "../db/index.js";
import type { BannedIdentityKind } from "../db/schema.js";
import { getPermissionsForUser } from "../db/rbac.js";
import {
  applyLockedWaitingGamesTeardownInTransaction,
  discoverAccountWaitingGameIds,
  lockAccountWaitingGamesInTransaction,
  refreshCancelledWaitingLobbiesPostCommit,
  restoreAccountBillingOnUnbanInTransaction,
  teardownAccountSubscriptionsAndWalletInTransaction,
  type CancelledWaitingLobbyRef,
  type LockedWaitingGameRow,
} from "./account-billing-lifecycle.js";
import { countSysops, type DeletedAccountProjectionTarget } from "./account-deletion.js";
import type { AuthenticationProviderName } from "./authentication-providers.js";
import { fireAndForgetDiscordRoleSync } from "./cloud-job-dispatcher.js";
import { syncUserAuthSnapshotToCloud } from "./auth-state-sync.js";
import { refreshPublicProjectionsBestEffort } from "./public-read-projections.js";
import {
  syncModerationPendingCountBestEffort,
  syncUserShellAfterProfileMutationBestEffort,
} from "./shell-state-sync.js";
import { sha256StableJson } from "./stable-hash.js";

type Transaction = Parameters<Parameters<DrizzleDB["transaction"]>[0]>[0];
type Reader = Pick<DrizzleDB, "select">;

const ZERO_WALLET = "0x0000000000000000000000000000000000000000";

class BanWaitingGamesRetryError extends Error {
  constructor(public readonly missedGameIds: string[]) {
    super("Additional waiting lobbies appeared before profile locks settled");
  }
}

export class AccountBanError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 403 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

export interface BanAccountResult {
  bannedAt: string;
  banReason: string;
  archivedAgentCount: number;
  bannedIdentitiesCount: number;
  cancelledSubscriptionsCount: number;
  cancelledWaitingGames: CancelledWaitingLobbyRef[];
  clerkSubjects: string[];
  projectionTarget: DeletedAccountProjectionTarget;
}

export interface UnbanAccountResult {
  unbanned: boolean;
  projectionTarget: DeletedAccountProjectionTarget;
}

export interface BanIdentityResult {
  id: string;
  kind: AuthenticationProviderName;
  value: string;
  reason: string;
  createdAt: string;
  linkedUserPublicId: string | null;
  accountBanned: boolean;
  archivedAgentCount: number;
}

export async function lockAuthenticationIdentity(
  tx: Transaction,
  input: {
    provider?: AuthenticationProviderName;
    subject?: string;
    emailHash?: string | null;
  },
): Promise<void> {
  const keys: string[] = [];
  if (input.provider && input.subject) {
    keys.push(`influence:identity:${input.provider}:${input.subject}`);
  }
  if (input.emailHash) {
    keys.push(`influence:identity:email_hash:${input.emailHash}`);
  }
  // Always lock in canonical lexicographic order to prevent deadlocks.
  for (const key of [...new Set(keys)].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}

export async function isIdentityBanned(
  db: Reader,
  input: {
    provider?: AuthenticationProviderName;
    subject?: string;
    emailHash?: string | null;
  },
): Promise<boolean> {
  const checks = [];
  if (input.provider && input.subject) {
    checks.push(and(
      eq(schema.bannedIdentities.kind, input.provider),
      eq(schema.bannedIdentities.value, input.subject),
    ));
  }
  if (input.emailHash) {
    checks.push(and(
      eq(schema.bannedIdentities.kind, "email_hash"),
      eq(schema.bannedIdentities.value, input.emailHash),
    ));
  }
  if (checks.length === 0) return false;
  const [match] = await db
    .select({ id: schema.bannedIdentities.id })
    .from(schema.bannedIdentities)
    .where(and(
      isNull(schema.bannedIdentities.revokedAt),
      checks.length === 1 ? checks[0] : or(...checks),
    ))
    .limit(1);
  return Boolean(match);
}

async function insertActiveBannedIdentity(
  tx: Transaction,
  input: {
    kind: BannedIdentityKind;
    value: string;
    userId: string | null;
    reason: string;
    bannedByUserId: string;
    createdAt: string;
  },
): Promise<{ id: string; inserted: boolean }> {
  const [existing] = await tx
    .select({ id: schema.bannedIdentities.id })
    .from(schema.bannedIdentities)
    .where(and(
      eq(schema.bannedIdentities.kind, input.kind),
      eq(schema.bannedIdentities.value, input.value),
      isNull(schema.bannedIdentities.revokedAt),
    ))
    .limit(1);
  if (existing) {
    if (input.userId) {
      await tx
        .update(schema.bannedIdentities)
        .set({ userId: input.userId })
        .where(and(eq(schema.bannedIdentities.id, existing.id), isNull(schema.bannedIdentities.userId)));
    }
    return { id: existing.id, inserted: false };
  }
  const id = randomUUID();
  await tx.insert(schema.bannedIdentities).values({
    id,
    kind: input.kind,
    value: input.value,
    userId: input.userId,
    reason: input.reason,
    bannedByUserId: input.bannedByUserId,
    createdAt: input.createdAt,
  });
  return { id, inserted: true };
}

export async function banAccountInTransaction(
  tx: Transaction,
  input: { userId: string; actorId: string; reason: string },
): Promise<BanAccountResult> {
  const reason = input.reason.trim();
  if (!reason || reason.length > 500) {
    throw new AccountBanError("invalid_reason", "Enter a ban reason (up to 500 characters).", 400);
  }
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('influence:role-management', 0))`);
  const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, input.userId)).for("no key update");
  if (!user) {
    throw new AccountBanError("account_not_found", "Account not found.", 404);
  }
  if (user.id === input.actorId) {
    throw new AccountBanError("self_ban_forbidden", "You cannot ban your own account.", 403);
  }
  const actor = await getPermissionsForUser(tx, input.actorId);
  const actorIsSysop = actor.roles.includes("sysop");
  if (!actorIsSysop && !actor.roles.includes("admin")) {
    throw new AccountBanError("insufficient_role", "Admin or sysop access is required.", 403);
  }
  if (user.deletedAt) {
    throw new AccountBanError(
      "account_closed",
      "This account is already closed. Ban its Clerk ID directly instead.",
      409,
    );
  }
  const { roles } = await getPermissionsForUser(tx, user.id);
  if (
    (!actorIsSysop && (roles.includes("sysop") || roles.includes("admin")))
    || (roles.includes("sysop") && await countSysops(tx) <= 1)
  ) {
    throw new AccountBanError("protected_account", "This operator account is protected.", 403);
  }
  const [service] = await tx
    .select({ id: schema.servicePrincipals.userId })
    .from(schema.servicePrincipals)
    .where(eq(schema.servicePrincipals.userId, user.id));
  if (service || user.walletAddress?.toLowerCase() === ZERO_WALLET) {
    throw new AccountBanError("protected_account", "Service accounts are protected.", 403);
  }

  // Acquire locks in strict global order: `games (sorted by ID) -> agent_profiles (sorted by ID)`
  // BEFORE any wallet/refund mutations (`credit_accounts`), matching paid roster admission to prevent
  // deadlocks (F-003). Re-check waiting membership after locking profiles inside a savepoint and
  // retry with the expanded game set if a concurrent join committed a new seat (F-023).
  const candidateGameIds = new Set<string>();
  let lockedGames: LockedWaitingGameRow[] = [];
  let ownedAgents: Array<typeof schema.agentProfiles.$inferSelect> = [];

  const MAX_LOCK_ATTEMPTS = 5;
  let locksConverged = false;
  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt += 1) {
    const discovered = await discoverAccountWaitingGameIds(tx, {
      userId: user.id,
      includeGuestSeats: true,
    });
    for (const id of discovered) candidateGameIds.add(id);
    const attemptIds = [...candidateGameIds].sort();
    try {
      await tx.transaction(async (sp) => {
        const spLockedGames = await lockAccountWaitingGamesInTransaction(sp, attemptIds);
        const spOwnedAgents = await sp
          .select()
          .from(schema.agentProfiles)
          .where(eq(schema.agentProfiles.userId, user.id))
          .orderBy(asc(schema.agentProfiles.id))
          .for("update");
        const afterLockIds = await discoverAccountWaitingGameIds(sp, {
          userId: user.id,
          includeGuestSeats: true,
        });
        const missed = afterLockIds.filter((id) => !candidateGameIds.has(id));
        if (missed.length > 0) {
          throw new BanWaitingGamesRetryError(missed);
        }
        lockedGames = spLockedGames;
        ownedAgents = spOwnedAgents;
      });
      locksConverged = true;
      break;
    } catch (error) {
      if (error instanceof BanWaitingGamesRetryError) {
        for (const id of error.missedGameIds) candidateGameIds.add(id);
        continue;
      }
      throw error;
    }
  }
  if (!locksConverged) {
    throw new AccountBanError(
      "concurrent_roster_change",
      "A concurrent lobby join raced this ban; retry the ban.",
      409,
    );
  }

  // Both waiting `games` and owned `agent_profiles` are now locked in canonical order;
  // execute lobby cancellations, seat removals, override stripping, and Frontier refunds now.
  const waitingGamesTeardown = await applyLockedWaitingGamesTeardownInTransaction(tx, lockedGames, {
    userId: user.id,
    reason: "account_banned",
    removeWaitingGuestSeats: true,
  });

  const projectionTarget: DeletedAccountProjectionTarget = {
    userId: user.id,
    userPublicId: user.publicId,
    previousHandle: user.handle,
    agentIds: ownedAgents.map((agent) => agent.id),
  };

  const now = new Date().toISOString();
  const credentials = await tx
    .select()
    .from(schema.authenticationCredentials)
    .where(eq(schema.authenticationCredentials.userId, user.id));
  const emailClaims = await tx
    .select()
    .from(schema.verifiedEmailClaims)
    .where(eq(schema.verifiedEmailClaims.userId, user.id));

  const clerkSubjects: string[] = [];
  let bannedIdentitiesCount = 0;

  for (const credential of credentials) {
    const res = await insertActiveBannedIdentity(tx, {
      kind: credential.provider,
      value: credential.providerSubject,
      userId: user.id,
      reason,
      bannedByUserId: input.actorId,
      createdAt: now,
    });
    if (res.inserted) bannedIdentitiesCount += 1;
    if (credential.provider === "clerk") {
      clerkSubjects.push(credential.providerSubject);
    }
  }
  const emailHashes = new Set<string>();
  for (const claim of emailClaims) {
    emailHashes.add(claim.emailHash);
  }
  if (user.legacyEmailHash) {
    emailHashes.add(user.legacyEmailHash);
  }
  for (const emailHash of emailHashes) {
    const res = await insertActiveBannedIdentity(tx, {
      kind: "email_hash",
      value: emailHash,
      userId: user.id,
      reason,
      bannedByUserId: input.actorId,
      createdAt: now,
    });
    if (res.inserted) bannedIdentitiesCount += 1;
  }

  const bannedAt = user.bannedAt ?? now;
  await tx
    .update(schema.users)
    .set({
      bannedAt,
      bannedByUserId: input.actorId,
      banReason: reason,
      handle: null,
      displayName: null,
    })
    .where(eq(schema.users.id, user.id));

  // Immediately revoke sessions, MCP tokens, roles, invites, and queue entries.
  await tx.delete(schema.userSessionRefreshTokens).where(eq(schema.userSessionRefreshTokens.userId, user.id));
  await tx.delete(schema.mcpOauthAuthorizationCodes).where(eq(schema.mcpOauthAuthorizationCodes.userId, user.id));
  await tx.delete(schema.mcpOauthAccessTokens).where(eq(schema.mcpOauthAccessTokens.userId, user.id));
  await tx.delete(schema.mcpOauthRefreshTokens).where(eq(schema.mcpOauthRefreshTokens.userId, user.id));
  await tx.delete(schema.userRoles).where(eq(schema.userRoles.userId, user.id));
  await tx.delete(schema.discordVerificationAttempts).where(eq(schema.discordVerificationAttempts.userId, user.id));
  const activeDiscord = await tx
    .update(schema.discordConnections)
    .set({
      disconnecting: true,
      username: "",
      revision: sql`revision + 1`,
      nextAttemptAt: sql`now()`,
      attempts: 0,
      lastError: null,
    })
    .where(eq(schema.discordConnections.userId, user.id))
    .returning({ discordId: schema.discordConnections.discordId });
  for (const conn of activeDiscord) {
    await tx.insert(schema.discordConnectionAudit).values({
      userId: user.id,
      discordId: conn.discordId,
      action: "disconnect",
    });
  }
  if (activeDiscord.length > 0) {
    fireAndForgetDiscordRoleSync(user.id, { delaySeconds: 2 });
  }
  await tx.delete(schema.inviteCodes).where(and(eq(schema.inviteCodes.ownerId, user.id), isNull(schema.inviteCodes.usedById)));
  await tx.delete(schema.agentEntryIntents).where(eq(schema.agentEntryIntents.userId, user.id));
  await tx.update(schema.competitionReceipts).set({ ownerDisplayNameSnapshot: null }).where(eq(schema.competitionReceipts.ownerId, user.id));
  await tx.update(schema.seasonHonors).set({ agentChampionOwnerNameSnapshot: null }).where(eq(schema.seasonHonors.agentChampionOwnerId, user.id));
  await tx.update(schema.seasonHonors).set({ architectChampionOwnerNameSnapshot: null }).where(eq(schema.seasonHonors.architectChampionOwnerId, user.id));

  let archivedAgentCount = 0;
  if (ownedAgents.length > 0) {
    const agentIds = ownedAgents.map((agent) => agent.id);
    await tx.delete(schema.freeGameQueue).where(inArray(schema.freeGameQueue.agentProfileId, agentIds));
    for (const agent of ownedAgents) {
      const nextVersion = agent.moderationVersion + 1;
      const archivingNow = agent.archivedAt === null;
      await tx
        .update(schema.agentProfiles)
        .set({
          archivedAt: agent.archivedAt ?? now,
          contentRevisionId: null,
          moderationRequired: true,
          moderationVersion: nextVersion,
          updatedAt: now,
        })
        .where(eq(schema.agentProfiles.id, agent.id));
      if (archivingNow) {
        archivedAgentCount += 1;
        await tx.insert(schema.agentProfileLifecycleActions).values({
          id: randomUUID(),
          agentProfileId: agent.id,
          actorId: input.actorId,
          kind: "archive",
          reason: `Account banned: ${reason}`.slice(0, 2000),
          profileVersion: nextVersion,
        });
      }
    }
  }

  // Resolve and reject any pending moderation reviews for this user's revisions.
  const pendingReviews = await tx
    .select({
      review: schema.agentModerationReviews,
    })
    .from(schema.agentModerationReviews)
    .innerJoin(
      schema.agentContentRevisions,
      eq(schema.agentContentRevisions.id, schema.agentModerationReviews.contentRevisionId),
    )
    .where(and(
      eq(schema.agentContentRevisions.userId, user.id),
      eq(schema.agentModerationReviews.status, "pending"),
    ));

  for (const { review } of pendingReviews) {
    const nextVersion = review.version + 1;
    await tx
      .update(schema.agentModerationReviews)
      .set({
        disposition: "rejected",
        held: false,
        status: "resolved",
        version: nextVersion,
      })
      .where(eq(schema.agentModerationReviews.id, review.id));
    await tx.delete(schema.moderationClaims).where(eq(schema.moderationClaims.reviewId, review.id));
    const actionId = randomUUID();
    const requestHash = sha256StableJson({ kind: "account_ban_reject", reviewId: review.id, userId: user.id, actionId });
    await tx.insert(schema.moderationActions).values({
      id: actionId,
      actorId: input.actorId,
      reviewId: review.id,
      kind: "reject",
      cycle: review.cycle,
      requestHash,
      reason: `Account banned: ${reason}`.slice(0, 2000),
      result: {
        reviewId: review.id,
        version: nextVersion,
        cycle: review.cycle,
        route: review.route,
        flagged: review.flagged,
        claim: null,
        beforeDisposition: review.disposition,
        disposition: "rejected",
        afterRevisionId: null,
      },
    });
  }

  const subWalletTeardown = await teardownAccountSubscriptionsAndWalletInTransaction(tx, {
    userId: user.id,
    reason: "account_banned",
  });

  if (pendingReviews.length > 0) {
    await syncModerationPendingCountBestEffort(tx);
  }
  await syncUserShellAfterProfileMutationBestEffort(tx, user.id);

  return {
    bannedAt,
    banReason: reason,
    archivedAgentCount,
    bannedIdentitiesCount,
    cancelledSubscriptionsCount: subWalletTeardown.enqueuedSubscriptionCancellations.length,
    cancelledWaitingGames: waitingGamesTeardown.cancelledWaitingGames,
    clerkSubjects,
    projectionTarget,
  };
}

export async function unbanAccountInTransaction(
  tx: Transaction,
  input: { userId: string; actorId: string },
): Promise<UnbanAccountResult> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('influence:role-management', 0))`);
  const actor = await getPermissionsForUser(tx, input.actorId);
  if (!actor.roles.includes("sysop") && !actor.roles.includes("admin")) {
    throw new AccountBanError("insufficient_role", "Admin or sysop access is required.", 403);
  }
  const [user] = await tx.select().from(schema.users).where(eq(schema.users.id, input.userId)).for("no key update");
  if (!user) {
    throw new AccountBanError("account_not_found", "Account not found.", 404);
  }
  const ownedAgents = await tx
    .select({ id: schema.agentProfiles.id })
    .from(schema.agentProfiles)
    .where(eq(schema.agentProfiles.userId, user.id));
  const projectionTarget: DeletedAccountProjectionTarget = {
    userId: user.id,
    userPublicId: user.publicId,
    previousHandle: user.handle,
    agentIds: ownedAgents.map((agent) => agent.id),
  };
  if (user.deletedAt) {
    throw new AccountBanError(
      "account_closed",
      "Deleted accounts cannot be unbanned.",
      409,
    );
  }
  if (!user.bannedAt) {
    return { unbanned: false, projectionTarget };
  }
  const now = new Date().toISOString();
  await tx
    .update(schema.users)
    .set({
      bannedAt: null,
      bannedByUserId: null,
      banReason: null,
    })
    .where(eq(schema.users.id, user.id));

  await tx
    .update(schema.bannedIdentities)
    .set({ revokedAt: now, revokedByUserId: input.actorId })
    .where(and(
      eq(schema.bannedIdentities.userId, user.id),
      isNull(schema.bannedIdentities.revokedAt),
    ));

  await restoreAccountBillingOnUnbanInTransaction(tx, user.id);

  return { unbanned: true, projectionTarget };
}

export async function banProviderIdentity(
  db: DrizzleDB,
  input: {
    provider: AuthenticationProviderName;
    subject: string;
    actorId: string;
    reason: string;
  },
): Promise<BanIdentityResult> {
  if (!["clerk", "privy", "farcaster"].includes(input.provider)) {
    throw new AccountBanError("invalid_provider", "Choose a valid sign-in provider.", 400);
  }
  const subject = input.subject.trim();
  const reason = input.reason.trim();
  if (!subject || subject.length > 255 || /\s/.test(subject)) {
    throw new AccountBanError("invalid_subject", "Enter a valid provider ID without spaces.", 400);
  }
  if (!reason || reason.length > 500) {
    throw new AccountBanError("invalid_reason", "Enter a ban reason (up to 500 characters).", 400);
  }

  let projectionTarget: DeletedAccountProjectionTarget | null = null;
  let cancelledWaitingGames: CancelledWaitingLobbyRef[] = [];
  let clerkSubjects: string[] = input.provider === "clerk" ? [subject] : [];

  const outcome = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('influence:role-management', 0))`);
    await lockAuthenticationIdentity(tx, { provider: input.provider, subject });
    const actor = await getPermissionsForUser(tx, input.actorId);
    if (!actor.roles.includes("sysop") && !actor.roles.includes("admin")) {
      throw new AccountBanError("insufficient_role", "Admin or sysop access is required.", 403);
    }

    const [credential] = await tx
      .select()
      .from(schema.authenticationCredentials)
      .where(and(
        eq(schema.authenticationCredentials.provider, input.provider),
        eq(schema.authenticationCredentials.providerSubject, subject),
      ))
      .limit(1);

    let linkedUserPublicId: string | null = null;
    let accountBanned = false;
    let archivedAgentCount = 0;

    if (credential) {
      const [user] = await tx
        .select({ id: schema.users.id, publicId: schema.users.publicId, deletedAt: schema.users.deletedAt })
        .from(schema.users)
        .where(eq(schema.users.id, credential.userId))
        .limit(1);
      if (user && !user.deletedAt) {
        const banned = await banAccountInTransaction(tx, {
          userId: user.id,
          actorId: input.actorId,
          reason,
        });
        linkedUserPublicId = user.publicId;
        accountBanned = true;
        archivedAgentCount = banned.archivedAgentCount;
        projectionTarget = banned.projectionTarget;
        cancelledWaitingGames = banned.cancelledWaitingGames;
        clerkSubjects = [...new Set([...clerkSubjects, ...banned.clerkSubjects])];
      }
    }

    const now = new Date().toISOString();
    const { id } = await insertActiveBannedIdentity(tx, {
      kind: input.provider,
      value: subject,
      userId: credential?.userId ?? null,
      reason,
      bannedByUserId: input.actorId,
      createdAt: now,
    });

    const [row] = await tx
      .select()
      .from(schema.bannedIdentities)
      .where(eq(schema.bannedIdentities.id, id));

    return {
      id: row!.id,
      kind: input.provider,
      value: row!.value,
      reason: row!.reason,
      createdAt: row!.createdAt,
      linkedUserPublicId,
      accountBanned,
      archivedAgentCount,
    };
  });

  const postCommitTasks: Promise<unknown>[] = [];
  if (projectionTarget) {
    const target = projectionTarget as DeletedAccountProjectionTarget;
    postCommitTasks.push(
      syncUserAuthSnapshotToCloud(db, target.userId, {
        revokedBeforeMs: Date.now(),
        clearOwnerLearningMcp: true,
      }),
      refreshPublicProjectionsBestEffort(db, {
        kind: "player_visibility_changed",
        ...target,
      }),
      refreshCancelledWaitingLobbiesPostCommit(db, cancelledWaitingGames),
    );
  }
  postCommitTasks.push(bestEffortRevokeClerkSessions(clerkSubjects));
  const settled = await Promise.allSettled(postCommitTasks);
  if (projectionTarget && settled[0]?.status === "rejected") {
    throw settled[0].reason;
  }

  return outcome;
}

/**
 * Best-effort revocation of active/pending Clerk sessions for banned subjects.
 *
 * House bans are enforced authoritatively in PostgreSQL across every login,
 * signup, session refresh, JWT, MCP OAuth, Discord, and asset path. We
 * intentionally never call Clerk's account-level /ban, /unban, /lock, or
 * /unlock endpoints so independent Clerk incident controls and Clerk Protect
 * lockouts stay strictly under Clerk's own authority and House unban stays
 * self-contained.
 */
export async function bestEffortRevokeClerkSessions(clerkSubjects: string[]): Promise<void> {
  const secretKey = process.env.CLERK_SECRET_KEY?.trim();
  if (!secretKey || clerkSubjects.length === 0) return;
  const headers = { Authorization: `Bearer ${secretKey}` };
  for (const subject of new Set(clerkSubjects)) {
    try {
      const sessionsRes = await fetch(
        `https://api.clerk.com/v1/sessions?user_id=${encodeURIComponent(subject)}`,
        { headers, signal: AbortSignal.timeout(5_000), redirect: "error" },
      );
      if (sessionsRes.ok) {
        const sessions = await sessionsRes.json() as unknown;
        if (Array.isArray(sessions)) {
          for (const session of sessions) {
            if (
              session
              && typeof session === "object"
              && "id" in session
              && typeof session.id === "string"
              && "status" in session
              && (session.status === "active" || session.status === "pending")
            ) {
              await fetch(
                `https://api.clerk.com/v1/sessions/${encodeURIComponent(session.id)}/revoke`,
                { method: "POST", headers, signal: AbortSignal.timeout(5_000), redirect: "error" },
              ).catch(() => {});
            }
          }
        }
      }
    } catch {
      // App-level ban is authoritative; Clerk remote session revocation is best-effort.
    }
  }
}
