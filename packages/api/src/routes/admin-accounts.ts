import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { isSignupCampaignLanding } from "@influence/engine/house-share-target";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { getPermissionsForUser } from "../db/rbac.js";
import { isDynamoAuthUnavailableError } from "../lib/aws-dynamodb-auth-state.js";
import { authStateUnavailableResponse, databaseWakingResponse } from "../middleware/database-wake.js";
import { containsEmailLike, hasSafePublicDisplayName, isEmailLike } from "../lib/display-name.js";
import { parseJsonBody } from "../lib/parse-json-body.js";
import {
  isPublicPlayerHandleConflict,
  isUuidShapedPublicIdentity,
  normalizePublicPlayerHandle,
  suggestPublicPlayerHandle,
  validatePublicPlayerHandle,
} from "../lib/public-player-identity.js";
import { hashAccountEmail } from "../lib/verified-email.js";
import { requirePermission, requireRole, type AuthEnv } from "../middleware/auth.js";
import {
  refreshCancelledWaitingLobbiesPostCommit,
} from "../services/account-billing-lifecycle.js";
import {
  AccountBanError,
  banAccountInTransaction,
  banProviderIdentity,
  bestEffortRevokeClerkSessions,
  unbanAccountInTransaction,
} from "../services/account-bans.js";
import type { AuthenticationProviderName } from "../services/authentication-providers.js";
import {
  countSysops,
  deleteAccountInTransactionWithProjectionTarget,
  finalizeDeletedAccountPostCommit,
} from "../services/account-deletion.js";
import { parseHistoryCursor, readHouseParticipationPage } from "../services/house-participation.js";
import { saveSignupCampaignShareLink } from "../services/house-share-links.js";
import { refreshPublicProjectionsBestEffort } from "../services/public-read-projections.js";
import { syncUserAuthSnapshotToCloud } from "../services/auth-state-sync.js";
import { projectAuthenticatedPublicIdentity } from "../services/authenticated-public-identity.js";
import {
  changeSignupRate,
  createSignupCampaign,
  mirrorSignupCampaignClosed,
  mirrorSignupCampaignShareCode,
  signupAvailability,
} from "../services/signup-admission.js";

const operator = requireRole("admin", "sysop");
const ZERO_WALLET = "0x0000000000000000000000000000000000000000";

function accountName(
  user: { displayName: string | null; walletAddress?: string | null },
  isHuman = true,
) {
  if (isHuman && !hasSafePublicDisplayName({ displayName: user.displayName, walletAddress: user.walletAddress })) {
    return null;
  }
  return containsEmailLike(user.displayName) ? null : user.displayName?.trim() || null;
}

export function createAdminAccountRoutes(db: DrizzleDB) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (error instanceof AccountBanError) {
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    if (isTransientDatabaseWakeError(error)) {
      return databaseWakingResponse(c, error);
    }
    if (isDynamoAuthUnavailableError(error)) {
      return authStateUnavailableResponse(c, error);
    }
    console.error("[admin-accounts] Request failed");
    return c.json({ error: "Account administration is temporarily unavailable." }, 500);
  });
  app.use("/api/admin/accounts/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.use("/api/admin/bans/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });
  app.use("/api/admin/identity-moderation-events*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  app.post("/api/admin/accounts/lookup", operator, async c => {
    const body = await parseJsonBody(c, "account lookup");
    if (typeof body?.email !== "string" || body.email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(body.email.trim())) {
      return c.json({ error: "Enter a complete email address." }, 400);
    }
    const hash = hashAccountEmail(body.email);
    const matches = await db.execute<{ public_id: string | null; conflict: boolean }>(sql`
      SELECT u.public_id, false AS conflict FROM users u
      WHERE u.legacy_email_hash = ${hash} AND u.deleted_at IS NULL
      UNION
      SELECT u.public_id, c.state = 'conflict'
      FROM verified_email_claims c LEFT JOIN users u ON u.id = c.user_id
      WHERE c.email_hash = ${hash} AND (c.state = 'conflict' OR (u.id IS NOT NULL AND u.deleted_at IS NULL))
      LIMIT 2`);
    if (matches.length > 1 || matches.some(row => row.conflict)) {
      return c.json({ error: "This address matches conflicting account records." }, 409);
    }
    const match = matches[0]?.public_id;
    if (!match) return c.json({ error: "No account matches that email." }, 404);
    return c.json({ publicId: match });
  });

  app.get("/api/admin/accounts/:publicId", operator, async c => {
    const publicId = c.req.param("publicId");
    if (!isUuidShapedPublicIdentity(publicId)) return c.json({ error: "Account not found." }, 404);
    const [user] = await db.select().from(schema.users).where(eq(schema.users.publicId, publicId));
    if (!user) return c.json({ error: "Account not found." }, 404);
    const [{ roles }, credentials, agents, services, identityModerationEvents] = await Promise.all([
      getPermissionsForUser(db, user.id),
      db.select({
        provider: schema.authenticationCredentials.provider,
        subject: schema.authenticationCredentials.providerSubject,
        retiredAt: schema.authenticationCredentials.retiredAt,
      }).from(schema.authenticationCredentials)
        .where(eq(schema.authenticationCredentials.userId, user.id)),
      db.select({
        id: schema.agentProfiles.id,
        name: schema.agentProfiles.name,
        personaKey: schema.agentProfiles.personaKey,
        gamesPlayed: schema.agentProfiles.gamesPlayed,
        gamesWon: schema.agentProfiles.gamesWon,
        archivedAt: schema.agentProfiles.archivedAt,
      })
        .from(schema.agentProfiles).where(eq(schema.agentProfiles.userId, user.id)).orderBy(schema.agentProfiles.name),
      db.select({ id: schema.servicePrincipals.userId }).from(schema.servicePrincipals).where(eq(schema.servicePrincipals.userId, user.id)),
      db.select({
        id: schema.publicIdentityModerationEvents.id,
        surface: schema.publicIdentityModerationEvents.surface,
        outcome: schema.publicIdentityModerationEvents.outcome,
        attemptedDisplayName: schema.publicIdentityModerationEvents.attemptedDisplayName,
        attemptedHandle: schema.publicIdentityModerationEvents.attemptedHandle,
        flaggedCategories: schema.publicIdentityModerationEvents.flaggedCategories,
        maxCategoryScore: schema.publicIdentityModerationEvents.maxCategoryScore,
        failureReason: schema.publicIdentityModerationEvents.failureReason,
        createdAt: schema.publicIdentityModerationEvents.createdAt,
      })
        .from(schema.publicIdentityModerationEvents)
        .where(eq(schema.publicIdentityModerationEvents.userId, user.id))
        .orderBy(desc(schema.publicIdentityModerationEvents.createdAt), desc(schema.publicIdentityModerationEvents.id))
        .limit(25),
    ]);
    const providers = [...new Set(credentials.filter(item => !item.retiredAt).map(item => item.provider))];
    const privileged = roles.includes("admin") || roles.includes("sysop");
    const sysop = c.get("userRoles").includes("sysop");
    const lastSysop = roles.includes("sysop") && await countSysops(db) <= 1;
    const isHuman = !services.length && user.walletAddress?.toLowerCase() !== ZERO_WALLET;
    const name = accountName(user, isHuman);
    const activeHuman = !user.deletedAt && !user.bannedAt && isHuman;
    const publicIdentityOnboarding = isHuman
      ? projectAuthenticatedPublicIdentity(user).publicIdentityOnboarding
      : null;
    const actorId = c.get("user").id;
    return c.json({
      userId: user.id,
      publicId, name, handle: user.handle, createdAt: user.createdAt, deletedAt: user.deletedAt,
      bannedAt: user.bannedAt, banReason: user.banReason,
      roles, providers, identities: credentials, agents,
      identityModerationEvents,
      publicIdentityOnboarding,
      confirmationName: name ?? user.handle ?? publicId,
      canManageRoles: activeHuman && c.get("userPermissions").includes("manage_roles"),
      canEditPublicIdentity: activeHuman && (!privileged || sysop || user.id === actorId),
      canDelete: !user.deletedAt && isHuman && !lastSysop && (!privileged || sysop),
      canBan: activeHuman && user.id !== actorId && !lastSysop && (!privileged || sysop),
      canUnban: Boolean(user.bannedAt) && !user.deletedAt && isHuman,
    });
  });

  app.patch("/api/admin/accounts/:publicId/public-identity", operator, async c => {
    const publicId = c.req.param("publicId");
    if (!isUuidShapedPublicIdentity(publicId)) return c.json({ error: "Account not found." }, 404);
    const body = await parseJsonBody(c, "admin public identity update");
    if (!body || Array.isArray(body)) return c.json({ error: "Invalid JSON body." }, 400);
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (!displayName || displayName.length > 50) {
      return c.json({ error: "Display name must be 1–50 characters." }, 400);
    }
    if (isEmailLike(displayName)) {
      return c.json({ error: "Display name cannot be an email address." }, 400);
    }
    if (typeof body.handle !== "string") {
      return c.json({ error: "Handle is required." }, 400);
    }
    const handleValidation = validatePublicPlayerHandle(normalizePublicPlayerHandle(body.handle));
    if (!handleValidation.ok) {
      return c.json({ error: `Handle is invalid: ${handleValidation.reason}`, code: "INVALID_HANDLE" }, 400);
    }
    const actorId = c.get("user").id;
    try {
      const outcome = await db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('influence:role-management', 0))`);
        const [user] = await tx.select().from(schema.users).where(eq(schema.users.publicId, publicId)).for("no key update");
        if (!user) return { ok: false as const, response: c.json({ error: "Account not found." }, 404) };
        const actor = await getPermissionsForUser(tx, actorId);
        const actorIsSysop = actor.roles.includes("sysop");
        if (!actorIsSysop && !actor.roles.includes("admin")) {
          return { ok: false as const, response: c.json({ error: "Insufficient role." }, 403) };
        }
        if (user.deletedAt) return { ok: false as const, response: c.json({ error: "Closed accounts cannot be edited." }, 409) };
        if (user.bannedAt) return { ok: false as const, response: c.json({ error: "Banned accounts cannot be edited while banned." }, 409) };
        const { roles } = await getPermissionsForUser(tx, user.id);
        if (!actorIsSysop && user.id !== actorId && (roles.includes("sysop") || roles.includes("admin"))) {
          return { ok: false as const, response: c.json({ error: "This operator account is protected." }, 403) };
        }
        const [service] = await tx.select({ id: schema.servicePrincipals.userId }).from(schema.servicePrincipals)
          .where(eq(schema.servicePrincipals.userId, user.id));
        if (service || user.walletAddress?.toLowerCase() === ZERO_WALLET) {
          return { ok: false as const, response: c.json({ error: "Service accounts are protected." }, 403) };
        }
        if (!hasSafePublicDisplayName({ displayName, walletAddress: user.walletAddress })) {
          return { ok: false as const, response: c.json({ error: "Display name must not be an account placeholder." }, 400) };
        }
        const [updated] = await tx
          .update(schema.users)
          .set({ displayName, handle: handleValidation.handle })
          .where(eq(schema.users.id, user.id))
          .returning({
            id: schema.users.id,
            publicId: schema.users.publicId,
            displayName: schema.users.displayName,
            handle: schema.users.handle,
          });
        return {
          ok: true as const,
          updated: updated!,
          previousHandle: user.handle,
        };
      });
      if (!outcome.ok) return outcome.response;
      await syncUserAuthSnapshotToCloud(db, outcome.updated.id);
      await refreshPublicProjectionsBestEffort(db, {
        kind: "player_profile_updated",
        userId: outcome.updated.id,
        userPublicId: outcome.updated.publicId,
        previousHandle: outcome.previousHandle,
      });
      return c.json({
        displayName: outcome.updated.displayName,
        handle: outcome.updated.handle,
      });
    } catch (error) {
      if (!isPublicPlayerHandleConflict(error)) throw error;
      const [existingUser] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.publicId, publicId)).limit(1);
      const suggestion = await suggestPublicPlayerHandle(displayName, async candidate => {
        const [owner] = await db.select({ id: schema.users.id }).from(schema.users).where(sql`lower(${schema.users.handle}) = ${candidate}`).limit(1);
        return !owner || owner.id === existingUser?.id;
      });
      return c.json({
        error: "That handle is already taken.",
        code: "HANDLE_TAKEN",
        suggestion,
      }, 409);
    }
  });

  app.get("/api/admin/identity-moderation-events", operator, async c => {
    const rawOffset = c.req.query("offset");
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      return c.json({ error: "Invalid offset." }, 400);
    }
    const rawOutcome = c.req.query("outcome");
    if (rawOutcome !== undefined && rawOutcome !== "" && rawOutcome !== "rejected" && rawOutcome !== "unavailable") {
      return c.json({ error: "Invalid outcome filter." }, 400);
    }
    const outcomeFilter = rawOutcome === "rejected" || rawOutcome === "unavailable" ? rawOutcome : undefined;
    const pageSize = 50;
    const rows = await db
      .select({
        id: schema.publicIdentityModerationEvents.id,
        surface: schema.publicIdentityModerationEvents.surface,
        outcome: schema.publicIdentityModerationEvents.outcome,
        attemptedDisplayName: schema.publicIdentityModerationEvents.attemptedDisplayName,
        attemptedHandle: schema.publicIdentityModerationEvents.attemptedHandle,
        flaggedCategories: schema.publicIdentityModerationEvents.flaggedCategories,
        maxCategoryScore: schema.publicIdentityModerationEvents.maxCategoryScore,
        failureReason: schema.publicIdentityModerationEvents.failureReason,
        createdAt: schema.publicIdentityModerationEvents.createdAt,
        userPublicId: schema.users.publicId,
        currentDisplayName: schema.users.displayName,
        currentHandle: schema.users.handle,
        userBannedAt: schema.users.bannedAt,
      })
      .from(schema.publicIdentityModerationEvents)
      .leftJoin(schema.users, eq(schema.users.id, schema.publicIdentityModerationEvents.userId))
      .where(outcomeFilter ? eq(schema.publicIdentityModerationEvents.outcome, outcomeFilter) : undefined)
      .orderBy(desc(schema.publicIdentityModerationEvents.createdAt), desc(schema.publicIdentityModerationEvents.id))
      .limit(pageSize + 1)
      .offset(offset);
    return c.json({
      items: rows.slice(0, pageSize).map(row => ({
        ...row,
        currentDisplayName: accountName({ displayName: row.currentDisplayName }),
      })),
      nextOffset: rows.length > pageSize ? offset + pageSize : null,
    });
  });

  app.post("/api/admin/accounts/:publicId/ban", operator, async c => {
    const publicId = c.req.param("publicId");
    if (!isUuidShapedPublicIdentity(publicId)) return c.json({ error: "Account not found." }, 404);
    const body = await parseJsonBody(c, "account ban");
    const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
    if (!reason || reason.length > 500) {
      return c.json({ error: "Enter a ban reason (up to 500 characters)." }, 400);
    }
    const actorId = c.get("user").id;
    const [target] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.publicId, publicId));
    if (!target) return c.json({ error: "Account not found." }, 404);
    const result = await db.transaction(tx => banAccountInTransaction(tx, { userId: target.id, actorId, reason }));
    const [syncOutcome] = await Promise.allSettled([
      syncUserAuthSnapshotToCloud(db, target.id, {
        revokedBeforeMs: Date.now(),
        clearOwnerLearningMcp: true,
      }),
      refreshPublicProjectionsBestEffort(db, {
        kind: "player_visibility_changed",
        ...result.projectionTarget,
      }),
      refreshCancelledWaitingLobbiesPostCommit(db, result.cancelledWaitingGames),
      bestEffortRevokeClerkSessions(result.clerkSubjects),
    ]);
    if (syncOutcome.status === "rejected") {
      throw syncOutcome.reason;
    }
    return c.json({
      bannedAt: result.bannedAt,
      banReason: result.banReason,
      archivedAgentCount: result.archivedAgentCount,
      bannedIdentitiesCount: result.bannedIdentitiesCount,
      cancelledSubscriptionsCount: result.cancelledSubscriptionsCount,
      cancelledWaitingGamesCount: result.cancelledWaitingGames.length,
    });
  });

  app.post("/api/admin/accounts/:publicId/unban", operator, async c => {
    const publicId = c.req.param("publicId");
    if (!isUuidShapedPublicIdentity(publicId)) return c.json({ error: "Account not found." }, 404);
    const actorId = c.get("user").id;
    const [target] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.publicId, publicId));
    if (!target) return c.json({ error: "Account not found." }, 404);
    const result = await db.transaction(tx => unbanAccountInTransaction(tx, { userId: target.id, actorId }));
    const [syncOutcome] = await Promise.allSettled([
      syncUserAuthSnapshotToCloud(db, target.id),
      refreshPublicProjectionsBestEffort(db, {
        kind: "player_visibility_changed",
        ...result.projectionTarget,
      }),
    ]);
    if (syncOutcome.status === "rejected") {
      throw syncOutcome.reason;
    }
    return c.json({ unbanned: result.unbanned });
  });

  app.get("/api/admin/bans/identities", operator, async c => {
    const rawOffset = c.req.query("offset");
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      return c.json({ error: "Invalid offset." }, 400);
    }
    const query = c.req.query("q")?.trim() ?? "";
    const pageSize = 50;
    const rows = await db
      .select({
        id: schema.bannedIdentities.id,
        kind: schema.bannedIdentities.kind,
        value: schema.bannedIdentities.value,
        reason: schema.bannedIdentities.reason,
        createdAt: schema.bannedIdentities.createdAt,
        linkedUserPublicId: schema.users.publicId,
      })
      .from(schema.bannedIdentities)
      .leftJoin(schema.users, eq(schema.users.id, schema.bannedIdentities.userId))
      .where(and(
        isNull(schema.bannedIdentities.revokedAt),
        inArray(schema.bannedIdentities.kind, ["clerk", "privy", "farcaster"]),
        query ? sql`lower(${schema.bannedIdentities.value}) LIKE ${`%${query.toLowerCase().replace(/[%_\\]/g, "\\$&")}%`} ESCAPE '\\'` : undefined,
      ))
      .orderBy(desc(schema.bannedIdentities.createdAt), desc(schema.bannedIdentities.id))
      .limit(pageSize + 1)
      .offset(offset);
    return c.json({
      items: rows.slice(0, pageSize),
      nextOffset: rows.length > pageSize ? offset + pageSize : null,
    });
  });

  app.post("/api/admin/bans/identities", operator, async c => {
    const body = await parseJsonBody(c, "identity ban");
    const provider = typeof body?.provider === "string" ? body.provider.trim() : "clerk";
    const subject = typeof body?.subject === "string" ? body.subject.trim() : "";
    const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
    if (!["clerk", "privy", "farcaster"].includes(provider)) {
      return c.json({ error: "Choose a valid sign-in provider." }, 400);
    }
    const result = await banProviderIdentity(db, {
      provider: provider as AuthenticationProviderName,
      subject,
      actorId: c.get("user").id,
      reason,
    });
    return c.json(result, 201);
  });

  app.delete("/api/admin/bans/identities/:id", operator, async c => {
    const id = c.req.param("id");
    if (!isUuidShapedPublicIdentity(id)) return c.json({ error: "Ban record not found." }, 404);
    const now = new Date().toISOString();
    const [revoked] = await db
      .update(schema.bannedIdentities)
      .set({ revokedAt: now, revokedByUserId: c.get("user").id })
      .where(and(
        eq(schema.bannedIdentities.id, id),
        isNull(schema.bannedIdentities.revokedAt),
      ))
      .returning({
        id: schema.bannedIdentities.id,
      });
    if (!revoked) return c.json({ error: "Ban record not found." }, 404);
    return c.json({ revoked: true, id: revoked.id });
  });

  app.get("/api/admin/accounts/:publicId/games", operator, async c => {
    const publicId = c.req.param("publicId");
    if (!isUuidShapedPublicIdentity(publicId)) return c.json({ error: "Account not found." }, 404);
    const raw = c.req.query("cursor");
    const cursor = raw ? parseHistoryCursor(raw) : null;
    if (raw && !cursor) return c.json({ error: "Invalid games cursor." }, 400);
    const [user] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.publicId, publicId));
    if (!user) return c.json({ error: "Account not found." }, 404);
    return c.json(await readHouseParticipationPage(db, user.id, 20, cursor));
  });

  app.post("/api/admin/accounts/:publicId/deletion", operator, async c => {
    const publicId = c.req.param("publicId");
    if (!isUuidShapedPublicIdentity(publicId)) return c.json({ error: "Account not found." }, 404);
    const body = await parseJsonBody(c, "account deletion");
    if (typeof body?.confirmation !== "string") return c.json({ error: "Enter the displayed account name." }, 400);
    const actorId = c.get("user").id;
    const outcome = await db.transaction(async tx => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('influence:role-management', 0))`);
      const [user] = await tx.select().from(schema.users).where(eq(schema.users.publicId, publicId)).for("no key update");
      if (!user) return { ok: false as const, response: c.json({ error: "Account not found." }, 404) };
      const actor = await getPermissionsForUser(tx, actorId);
      const sysop = actor.roles.includes("sysop");
      if (!sysop && !actor.roles.includes("admin")) return { ok: false as const, response: c.json({ error: "Insufficient role." }, 403) };
      if (user.deletedAt) return { ok: false as const, response: c.json({ error: "This account is already closed." }, 409) };
      const { roles } = await getPermissionsForUser(tx, user.id);
      if ((!sysop && (roles.includes("sysop") || roles.includes("admin")))
        || (roles.includes("sysop") && await countSysops(tx) <= 1)) {
        return { ok: false as const, response: c.json({ error: "This operator account is protected." }, 403) };
      }
      const [service] = await tx.select({ id: schema.servicePrincipals.userId }).from(schema.servicePrincipals)
        .where(eq(schema.servicePrincipals.userId, user.id));
      if (service || user.walletAddress?.toLowerCase() === ZERO_WALLET) return { ok: false as const, response: c.json({ error: "Service accounts are protected." }, 403) };
      if (body.confirmation !== (accountName(user, true) ?? user.handle ?? publicId)) {
        return { ok: false as const, response: c.json({ error: "The confirmation does not match the current account name. Reload the page and try again." }, 409) };
      }
      const removed = await deleteAccountInTransactionWithProjectionTarget(tx, user.id, actorId);
      return { ok: true as const, removed };
    });
    if (!outcome.ok) return outcome.response;
    await finalizeDeletedAccountPostCommit(
      db,
      outcome.removed.projectionTarget,
      outcome.removed.cancelledWaitingGames,
    );
    return c.json({ deletedAt: outcome.removed.deletedAt, status: "deleted", providerCleanup: "pending" }, 202);
  });

  app.get("/api/admin/signup-settings", operator, async c => c.json(await signupAvailability(db)));
  app.patch("/api/admin/signup-settings", operator, async c => {
    const body = await parseJsonBody(c, "signup settings");
    if (!Number.isSafeInteger(body?.rate) || body.rate < 1) {
      return c.json({ error: "Enter a positive whole-number rate." }, 400);
    }
    return c.json(await changeSignupRate(db, body.rate));
  });
  app.get("/api/admin/signup-campaigns", requirePermission("manage_invites"), async c => {
    const { id, label, startsAt, endsAt, closedAt } = schema.signupCampaigns;
    return c.json(await db.select({ id, label, startsAt, endsAt, closedAt }).from(schema.signupCampaigns).orderBy(startsAt));
  });
  app.post("/api/admin/signup-campaigns", requirePermission("manage_invites"), async c => {
    const body = await parseJsonBody(c, "signup campaign");
    const label = typeof body?.label === "string" ? body.label.trim() : "";
    const start = new Date(typeof body?.startsAt === "string" ? body.startsAt : "");
    const end = new Date(typeof body?.endsAt === "string" ? body.endsAt : "");
    if (!label || label.length > 100 || containsEmailLike(label) || !(start < end) || end.getTime() <= Date.now()) {
      return c.json({ error: "Enter a campaign name and an active or future date range." }, 400);
    }
    c.header("Cache-Control", "private, no-store");
    return c.json(await createSignupCampaign(db, label, start, end), 201);
  });
  app.post("/api/admin/signup-campaigns/:id/close", requirePermission("manage_invites"), async c => {
    const id = c.req.param("id");
    if (!isUuidShapedPublicIdentity(id)) return c.json({ error: "Campaign not found." }, 404);
    try {
      const closed = await db.transaction(async tx => {
        const [campaign] = await tx.update(schema.signupCampaigns).set({ closedAt: sql`coalesce(closed_at, clock_timestamp())` })
          .where(eq(schema.signupCampaigns.id, id))
          .returning({ id: schema.signupCampaigns.id, closedAt: schema.signupCampaigns.closedAt });
        if (!campaign) return null;
        const closedAtMs = campaign.closedAt ? new Date(campaign.closedAt).getTime() : Date.now();
        await mirrorSignupCampaignClosed(campaign.id, Number.isFinite(closedAtMs) ? closedAtMs : Date.now());
        return campaign;
      });
      if (closed) return c.json({ closed: true });
      return c.json({ error: "Campaign not found." }, 404);
    } catch {
      return c.json({ error: "Could not propagate campaign closure. Please try again." }, 503);
    }
  });
  app.post("/api/admin/signup-campaigns/:id/short-link", requirePermission("manage_invites"), async c => {
    c.header("Cache-Control", "private, no-store");
    const id = c.req.param("id");
    if (!isUuidShapedPublicIdentity(id)) return c.json({ error: "Campaign not found." }, 404);
    const body = await parseJsonBody(c, "campaign short link");
    if (!isSignupCampaignLanding(body?.landing)) return c.json({ error: "Choose a campaign landing page." }, 400);
    const [campaign] = await db.select({ id: schema.signupCampaigns.id, closedAt: schema.signupCampaigns.closedAt, endsAt: schema.signupCampaigns.endsAt })
      .from(schema.signupCampaigns).where(eq(schema.signupCampaigns.id, id));
    if (!campaign) return c.json({ error: "Campaign not found." }, 404);
    if (campaign.closedAt || campaign.endsAt.getTime() <= Date.now()) {
      return c.json({ error: "This campaign has ended." }, 409);
    }
    const { code } = await saveSignupCampaignShareLink(db, campaign.id, body.landing);
    await mirrorSignupCampaignShareCode(code, campaign.id, campaign.endsAt.getTime());
    return c.json({ path: `/s/${code}` });
  });
  return app;
}
