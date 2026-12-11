import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { hashAccountEmail } from "../lib/verified-email.js";
import { createSessionToken, requireAuth } from "../middleware/auth.js";
import { createAdminRoutes } from "../routes/admin.js";
import {
  createManagedAccountAuthentication,
  exchangeExistingAccountAuthentication,
} from "../services/account-authentication.js";
import { createOwnedAgentProfile } from "../services/agent-profile-management.js";
import { resolveDiscordLinkedAccount } from "../services/discord-verification.js";
import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from "../services/legal-acceptance.js";
import { getPublicAgentPreviewsByProfileIds } from "../services/public-agent-preview.js";
import { resolvePublicPlayer } from "../services/public-player-identity.js";
import {
  issueWebSessionRefreshToken,
  loadActiveHumanAccount,
  rotateWebSessionRefreshToken,
} from "../services/web-session-refresh.js";
import { createAcceptedTestProfile, setupTestDB } from "./test-utils.js";

const originalJwtSecret = process.env.JWT_SECRET;
afterAll(() => {
  if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalJwtSecret;
});

describe("account and Clerk ID bans", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    process.env.JWT_SECRET = "account-ban-tests";
    db = await setupTestDB();
    await seedRBAC(db);
  });

  async function seedUser(options: {
    id?: string;
    role?: "admin" | "sysop" | "moderator";
    handle?: string;
    displayName?: string;
    clerkId?: string;
    email?: string;
  } = {}) {
    const id = options.id ?? randomUUID();
    const emailHash = options.email ? hashAccountEmail(options.email) : null;
    const [user] = await db.insert(schema.users).values({
      id,
      handle: options.handle ?? null,
      displayName: options.displayName ?? null,
      legacyEmailHash: emailHash,
    }).returning();
    if (options.role) {
      const [role] = await db.select().from(schema.roles).where(eq(schema.roles.name, options.role));
      await db.insert(schema.userRoles).values({ userId: id, roleId: role!.id, grantedBy: "test" });
    }
    if (options.clerkId) {
      await db.insert(schema.authenticationCredentials).values({
        userId: id,
        provider: "clerk",
        providerSubject: options.clerkId,
      });
    }
    if (emailHash) {
      await db.insert(schema.verifiedEmailClaims).values({
        emailHash,
        userId: id,
        state: "active",
      });
    }
    return user!;
  }

  async function authHeaders(userId: string) {
    const token = await createSessionToken(userId, {
      legalAcceptance: {
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
      },
    });
    return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  }

  test("banning an account blocks Clerk login/re-signup, kills active JWT/refresh tokens, hides handle, archives agents, and rejects pending reviews", async () => {
    const admin = await seedUser({ role: "admin", displayName: "Admin" });
    const offensive = await seedUser({
      handle: "bad-actor",
      displayName: "Bad Actor",
      clerkId: "user_3NBJOffensiveTest",
      email: "bad.actor@example.test",
    });

    const acceptedAgent = await createAcceptedTestProfile(
      db,
      { userId: offensive.id },
      { name: "Accepted Bad Agent", personality: "Accepted before ban" },
    );
    const pendingAgent = await createOwnedAgentProfile(
      db,
      { userId: offensive.id },
      { name: "Pending Bad Agent", personality: "Pending before ban" },
    );
    const refresh = await issueWebSessionRefreshToken(db, offensive.id);

    const app = new Hono()
      .route("/", createAdminRoutes(db))
      .get("/api/protected-check", requireAuth(db), (c) => c.json({ ok: true, userId: c.get("user").id }));

    const offensiveHeaders = await authHeaders(offensive.id);
    expect((await app.request("/api/protected-check", { headers: offensiveHeaders })).status).toBe(200);
    expect(await resolvePublicPlayer(db, "bad-actor")).not.toBeNull();
    expect((await getPublicAgentPreviewsByProfileIds(db, [acceptedAgent.profile.id])).has(acceptedAgent.profile.id)).toBe(true);

    // Inspect admin account detail includes Clerk ID without leaking email or email hash
    const adminAuth = await authHeaders(admin.id);
    const detailRes = await app.request(`/api/admin/accounts/${offensive.publicId}`, { headers: adminAuth });
    expect(detailRes.status).toBe(200);
    const detailText = await detailRes.text();
    expect(detailText).toContain("user_3NBJOffensiveTest");
    expect(detailText).not.toContain("bad.actor@example.test");
    expect(detailText).not.toContain(hashAccountEmail("bad.actor@example.test"));

    // Ban the account
    const banRes = await app.request(`/api/admin/accounts/${offensive.publicId}/ban`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({ reason: "Hate speech and offensive handle" }),
    });
    expect(banRes.status).toBe(200);
    expect(await banRes.json()).toMatchObject({
      banReason: "Hate speech and offensive handle",
      archivedAgentCount: 2,
      bannedIdentitiesCount: 2,
    });

    // Active JWT is immediately rejected
    expect((await app.request("/api/protected-check", { headers: offensiveHeaders })).status).toBe(401);
    // Refresh token is immediately revoked & loadActiveHumanAccount returns null
    expect((await rotateWebSessionRefreshToken(db, refresh.refreshToken)).status).toBe("invalid");
    expect(await loadActiveHumanAccount(db, offensive.id)).toBeNull();

    // Public profile & handle & agents are immediately gone
    expect(await resolvePublicPlayer(db, "bad-actor")).toBeNull();
    expect(await resolvePublicPlayer(db, offensive.publicId)).toBeNull();
    expect((await getPublicAgentPreviewsByProfileIds(db, [acceptedAgent.profile.id])).size).toBe(0);

    // Pending moderation review was automatically resolved as rejected
    const [pendingReview] = await db
      .select()
      .from(schema.agentModerationReviews)
      .where(eq(schema.agentModerationReviews.id, pendingAgent.receipt.moderationRecordId!));
    expect(pendingReview).toMatchObject({ status: "resolved", disposition: "rejected", held: false });

    // Existing Clerk login is blocked
    const loginAttempt = await exchangeExistingAccountAuthentication(db, {
      provider: "clerk",
      subject: "user_3NBJOffensiveTest",
      owner: { kind: "email", normalizedEmail: "bad.actor@example.test" },
      productWalletAddress: null,
    });
    expect(loginAttempt).toEqual({ status: "support_blocked" });

    // Re-signup with same Clerk ID OR new Clerk ID + same verified email is blocked
    const newClerkSameEmail = await createManagedAccountAuthentication(db, {
      provider: "clerk",
      subject: "user_3NEWClerkIdSameEmail",
      owner: { kind: "email", normalizedEmail: "bad.actor@example.test" },
      productWalletAddress: null,
    });
    expect(newClerkSameEmail).toEqual({ status: "support_blocked" });

    // Unban restores login access, while keeping agents archived and rejected
    const unbanRes = await app.request(`/api/admin/accounts/${offensive.publicId}/unban`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({}),
    });
    expect(unbanRes.status).toBe(200);
    const loginAfterUnban = await exchangeExistingAccountAuthentication(db, {
      provider: "clerk",
      subject: "user_3NBJOffensiveTest",
      owner: { kind: "email", normalizedEmail: "bad.actor@example.test" },
      productWalletAddress: null,
    });
    expect(loginAfterUnban.status).toBe("authenticated");
    const [stillArchived] = await db
      .select()
      .from(schema.agentProfiles)
      .where(eq(schema.agentProfiles.id, acceptedAgent.profile.id));
    expect(stillArchived!.archivedAt).not.toBeNull();
    expect(stillArchived!.contentRevisionId).toBeNull();
  });

  test("direct ban by Clerk ID works both for linked accounts and pre-signup Clerk IDs, and protects operators", async () => {
    const admin = await seedUser({ role: "admin", displayName: "Admin" });
    const sysop = await seedUser({ role: "sysop", displayName: "Sysop" });
    const linked = await seedUser({
      handle: "linked-bad",
      clerkId: "user_3LinkedClerkBad",
      email: "linked@example.test",
    });
    await createAcceptedTestProfile(db, { userId: linked.id }, { name: "Linked Bad Agent", personality: "Test" });

    const app = new Hono().route("/", createAdminRoutes(db));
    const adminAuth = await authHeaders(admin.id);

    // Protect self and sysop
    expect((await app.request(`/api/admin/accounts/${admin.publicId}/ban`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({ reason: "Self" }),
    })).status).toBe(403);
    expect((await app.request(`/api/admin/accounts/${sysop.publicId}/ban`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({ reason: "Sysop" }),
    })).status).toBe(403);

    // Direct ban by linked Clerk ID bans the account and archives its agents
    const linkedBanRes = await app.request("/api/admin/bans/identities", {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({
        provider: "clerk",
        subject: "user_3LinkedClerkBad",
        reason: "Banned directly by Clerk ID",
      }),
    });
    expect(linkedBanRes.status).toBe(201);
    expect(await linkedBanRes.json()).toMatchObject({
      kind: "clerk",
      value: "user_3LinkedClerkBad",
      linkedUserPublicId: linked.publicId,
      accountBanned: true,
      archivedAgentCount: 1,
    });

    // Direct ban by unknown/pre-signup Clerk ID blocks future account creation
    const standaloneRes = await app.request("/api/admin/bans/identities", {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({
        provider: "clerk",
        subject: "user_3PreBannedClerkId",
        reason: "Known abusive Clerk ID",
      }),
    });
    expect(standaloneRes.status).toBe(201);
    const standalone = await standaloneRes.json() as { id: string; accountBanned: boolean };
    expect(standalone.accountBanned).toBe(false);

    const signupBlocked = await createManagedAccountAuthentication(db, {
      provider: "clerk",
      subject: "user_3PreBannedClerkId",
      owner: { kind: "email", normalizedEmail: "brandnew@example.test" },
      productWalletAddress: null,
    });
    expect(signupBlocked).toEqual({ status: "support_blocked" });

    // List active identity bans never exposes email hashes and supports search & pagination
    const listRes = await app.request("/api/admin/bans/identities", { headers: adminAuth });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { items: { id: string; kind: string; value: string }[]; nextOffset: number | null };
    expect(listBody.items.every(item => item.kind !== "email_hash")).toBe(true);
    expect(listBody.items.map(item => item.value)).toContain("user_3PreBannedClerkId");
    expect(listBody.nextOffset).toBeNull();
    const filteredRes = await app.request("/api/admin/bans/identities?q=PreBannedClerkId", { headers: adminAuth });
    expect(filteredRes.status).toBe(200);
    expect((await filteredRes.json() as { items: { value: string }[] }).items.map(item => item.value)).toEqual(["user_3PreBannedClerkId"]);
    expect((await app.request("/api/admin/bans/identities?offset=-1", { headers: adminAuth })).status).toBe(400);

    // Revoking the standalone identity ban unblocks signup
    const revokeRes = await app.request(`/api/admin/bans/identities/${standalone.id}`, {
      method: "DELETE",
      headers: adminAuth,
    });
    expect(revokeRes.status).toBe(200);
    const signupAllowed = await createManagedAccountAuthentication(db, {
      provider: "clerk",
      subject: "user_3PreBannedClerkId",
      owner: { kind: "email", normalizedEmail: "brandnew@example.test" },
      productWalletAddress: null,
    });
    expect(signupAllowed.status).toBe("authenticated");
  });

  test("Clerk restoration only unbans transitions owned by House and preserves pre-existing Clerk bans, failed /ban calls, and Clerk locks", async () => {
    const admin = await seedUser({ role: "admin", displayName: "Admin" });
    const ownedTarget = await seedUser({
      handle: "restore-owned",
      clerkId: "user_3OwnedClerkBan",
      email: "restore.owned@example.test",
    });
    const failedBanTarget = await seedUser({
      handle: "restore-failed",
      clerkId: "user_3FailedClerkBan",
      email: "restore.failed@example.test",
    });
    const preexistingTarget = await seedUser({
      handle: "restore-preexisting",
      clerkId: "user_3PreexistingClerkBan",
      email: "restore.preexisting@example.test",
    });
    const app = new Hono().route("/", createAdminRoutes(db));
    const adminAuth = await authHeaders(admin.id);

    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    const originalClerkKey = process.env.CLERK_SECRET_KEY;
    process.env.CLERK_SECRET_KEY = "sk_test_mock";
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (url.includes("/v1/sessions")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (method === "GET" && url.includes("/v1/users/")) {
        const alreadyBanned = url.endsWith("/user_3PreexistingClerkBan") || url.endsWith("/user_3StandalonePreexisting");
        return new Response(JSON.stringify({ id: "u", banned: alreadyBanned }), { status: 200 });
      }
      if (method === "POST" && url.endsWith("/ban")) {
        if (url.includes("user_3FailedClerkBan") || url.includes("user_3StandaloneFailed")) {
          return new Response(JSON.stringify({ errors: [] }), { status: 402 });
        }
        return new Response(JSON.stringify({ id: "u", banned: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "u", banned: false }), { status: 200 });
    }, { preconnect: originalFetch.preconnect }) as typeof fetch;

    try {
      // 1. Owned transition (unbanned -> 200 banned): unban reverses Clerk ban without touching /lock or /unlock
      expect((await app.request(`/api/admin/accounts/${ownedTarget.publicId}/ban`, {
        method: "POST",
        headers: adminAuth,
        body: JSON.stringify({ reason: "Owned ban" }),
      })).status).toBe(200);
      expect(calls).toContain("GET https://api.clerk.com/v1/users/user_3OwnedClerkBan");
      expect(calls).toContain("POST https://api.clerk.com/v1/users/user_3OwnedClerkBan/ban");
      expect(calls).not.toContain("POST https://api.clerk.com/v1/users/user_3OwnedClerkBan/lock");

      calls.length = 0;
      expect((await app.request(`/api/admin/accounts/${ownedTarget.publicId}/unban`, {
        method: "POST",
        headers: adminAuth,
        body: JSON.stringify({}),
      })).status).toBe(200);
      expect(calls).toContain("POST https://api.clerk.com/v1/users/user_3OwnedClerkBan/unban");
      expect(calls).not.toContain("POST https://api.clerk.com/v1/users/user_3OwnedClerkBan/unlock");

      // 2. Failed Clerk /ban (402): unban does NOT post /unban
      calls.length = 0;
      expect((await app.request(`/api/admin/accounts/${failedBanTarget.publicId}/ban`, {
        method: "POST",
        headers: adminAuth,
        body: JSON.stringify({ reason: "Plan without Clerk ban" }),
      })).status).toBe(200);
      expect(calls).toContain("POST https://api.clerk.com/v1/users/user_3FailedClerkBan/ban");

      calls.length = 0;
      expect((await app.request(`/api/admin/accounts/${failedBanTarget.publicId}/unban`, {
        method: "POST",
        headers: adminAuth,
        body: JSON.stringify({}),
      })).status).toBe(200);
      expect(calls).not.toContain("POST https://api.clerk.com/v1/users/user_3FailedClerkBan/unban");

      // 3. Pre-existing Clerk ban (GET returns banned: true): House skips /ban and unban does NOT clear it
      calls.length = 0;
      expect((await app.request(`/api/admin/accounts/${preexistingTarget.publicId}/ban`, {
        method: "POST",
        headers: adminAuth,
        body: JSON.stringify({ reason: "Already Clerk-banned" }),
      })).status).toBe(200);
      expect(calls).toContain("GET https://api.clerk.com/v1/users/user_3PreexistingClerkBan");
      expect(calls).not.toContain("POST https://api.clerk.com/v1/users/user_3PreexistingClerkBan/ban");

      calls.length = 0;
      expect((await app.request(`/api/admin/accounts/${preexistingTarget.publicId}/unban`, {
        method: "POST",
        headers: adminAuth,
        body: JSON.stringify({}),
      })).status).toBe(200);
      expect(calls).not.toContain("POST https://api.clerk.com/v1/users/user_3PreexistingClerkBan/unban");

      // 4. Standalone Clerk ID bans: owned reverses via /unban; failed and pre-existing do not
      for (const [subject, expectUnban] of [
        ["user_3StandaloneOwned", true],
        ["user_3StandaloneFailed", false],
        ["user_3StandalonePreexisting", false],
      ] as const) {
        calls.length = 0;
        const standaloneRes = await app.request("/api/admin/bans/identities", {
          method: "POST",
          headers: adminAuth,
          body: JSON.stringify({ provider: "clerk", subject, reason: "Standalone test" }),
        });
        const standalone = await standaloneRes.json() as { id: string };
        calls.length = 0;
        expect((await app.request(`/api/admin/bans/identities/${standalone.id}`, {
          method: "DELETE",
          headers: adminAuth,
        })).status).toBe(200);
        if (expectUnban) {
          expect(calls).toContain(`POST https://api.clerk.com/v1/users/${subject}/unban`);
        } else {
          expect(calls).not.toContain(`POST https://api.clerk.com/v1/users/${subject}/unban`);
        }
        expect(calls).not.toContain(`POST https://api.clerk.com/v1/users/${subject}/unlock`);
      }
    } finally {
      globalThis.fetch = originalFetch;
      if (originalClerkKey === undefined) delete process.env.CLERK_SECRET_KEY;
      else process.env.CLERK_SECRET_KEY = originalClerkKey;
    }
  });

  test("banning a Discord-linked moderator revokes Discord connection, increments revision for role removal, and immediately disconnects Discord authority", async () => {
    const admin = await seedUser({ role: "admin", displayName: "Admin" });
    const mod = await seedUser({
      role: "moderator",
      handle: "linked-mod",
      displayName: "Linked Mod",
      clerkId: "user_3LinkedModBan",
    });

    const guildId = "123456789012345678";
    await db.insert(schema.discordConnections).values({
      userId: mod.id,
      discordId: "998877665544332211",
      username: "linkedmod",
      guildId,
      revision: 3,
      deliveredRevision: 3,
      disconnecting: false,
    });
    await db.insert(schema.discordVerificationAttempts).values({
      stateHash: "a".repeat(64),
      nonceHash: "b".repeat(64),
      userId: mod.id,
      applicationId: "223456789012345678",
      redirectUri: "https://thehouse.game/callback",
      guildId,
      status: "pending",
      expiresAt: new Date(Date.now() + 600_000),
    });

    const before = await resolveDiscordLinkedAccount(db, "998877665544332211", guildId);
    expect(before.connected).toBe(true);
    if (before.connected) {
      expect(before.communityRoles).toContain("moderator");
    }

    const app = new Hono().route("/", createAdminRoutes(db));
    const adminAuth = await authHeaders(admin.id);
    const banRes = await app.request(`/api/admin/accounts/${mod.publicId}/ban`, {
      method: "POST",
      headers: adminAuth,
      body: JSON.stringify({ reason: "Compromised moderator account" }),
    });
    expect(banRes.status).toBe(200);

    // Discord authority immediately resolves as disconnected
    const after = await resolveDiscordLinkedAccount(db, "998877665544332211", guildId);
    expect(after).toEqual({ connected: false });

    // Connection is marked disconnecting with incremented revision so the role-sync worker removes Discord roles
    const [conn] = await db
      .select()
      .from(schema.discordConnections)
      .where(eq(schema.discordConnections.userId, mod.id));
    expect(conn).toMatchObject({
      disconnecting: true,
      username: "",
      revision: 4,
      attempts: 0,
      lastError: null,
    });

    // Pending verification attempts are cleared and disconnect audit is recorded
    expect(await db.select().from(schema.discordVerificationAttempts).where(eq(schema.discordVerificationAttempts.userId, mod.id))).toHaveLength(0);
    const audits = await db
      .select()
      .from(schema.discordConnectionAudit)
      .where(eq(schema.discordConnectionAudit.userId, mod.id));
    expect(audits.some((row) => row.action === "disconnect" && row.discordId === "998877665544332211")).toBe(true);
  });
});
