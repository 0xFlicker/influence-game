import path from "node:path";
import { inspectReleaseMigrationFiles } from "../db/migrate.js";
import { hashAccountEmail } from "../lib/verified-email.js";
import { testUserIdForWallet, grantTestAuthority } from "./rbac-fixtures.js";
/**
 * Auth middleware and routes tests.
 *
 * Tests JWT session creation/verification, RBAC permission gating, and the auth routes.
 * Privy verification is NOT tested here (requires real Privy credentials).
 */

import { describe, test, expect, beforeAll, beforeEach } from "bun:test";
import { createHash } from "crypto";
import { Hono } from "hono";
import { eq, inArray } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DrizzleDB } from "../db/index.js";
import {
  createSessionToken,
  verifySessionToken,
  requireAuth,
  requireAdmin,
  requirePermission,
  requireRole,
  optionalAuth,
  type AuthEnv,
  type AuthUser,
} from "../middleware/auth.js";
import { createAuthRoutes as createProductionAuthRoutes } from "../routes/auth.js";
import { createProfileRoutes } from "../routes/profile.js";
import { createAgentProfileRoutes } from "../routes/agent-profiles.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { setupTestDB } from "./test-utils.js";
import {
  authorizeMcpOAuth,
  exchangeMcpOAuthCode,
  MCP_OAUTH_CLIENT_ID,
} from "../services/mcp-oauth.js";
import type {
  ClerkAuthenticationProviderVerifier,
  ProviderVerificationResult,
} from "../services/authentication-providers.js";
import {
  assertRuntimeDeploymentSha,
  recordCurrentLegalAcceptance,
} from "../services/legal-acceptance.js";
import { changeSignupRate, signupAvailability } from "../services/signup-admission.js";

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const TEST_ADMIN_ADDRESS = "0xadmin000000000000000000000000000000dead";
const TEST_DEPLOYMENT_SHA = "0123456789abcdef0123456789abcdef01234567";
const CURRENT_LEGAL_CONSENT = {
  acceptTerms: true,
  termsVersion: "2026-11-12",
  privacyVersion: "2026-12-11",
  deploymentSha: TEST_DEPLOYMENT_SHA,
} as const;

beforeAll(() => {
  process.env.JWT_SECRET = "test-jwt-secret-auth-tests";
  process.env.ADMIN_ADDRESS = TEST_ADMIN_ADDRESS;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function setupDB() {
  const db = await setupTestDB();
  await seedRBAC(db);
  return db;
}

// ---------------------------------------------------------------------------
// JWT session tokens
// ---------------------------------------------------------------------------

describe("JWT session tokens", () => {
  test("createSessionToken produces a valid JWT", async () => {
    const token = await createSessionToken("user-123");
    expect(token).toBeTruthy();
    expect(typeof token).toBe("string");
    expect(token.split(".")).toHaveLength(3);
  });

  test("verifySessionToken decodes a valid token", async () => {
    const token = await createSessionToken("user-456");
    const session = await verifySessionToken(token);
    expect(session).not.toBeNull();
    expect(session!.userId).toBe("user-456");
    expect(session!.roles).toEqual([]);
    expect(session!.permissions).toEqual([]);
  });

  test("verifySessionToken decodes roles and permissions", async () => {
    const token = await createSessionToken("user-789", {
      roles: ["sysop"],
      permissions: ["manage_roles", "create_game"],
    });
    const session = await verifySessionToken(token);
    expect(session).not.toBeNull();
    expect(session!.userId).toBe("user-789");
    expect(session!.roles).toEqual(["sysop"]);
    expect(session!.permissions).toContain("manage_roles");
    expect(session!.permissions).toContain("create_game");
  });

  test("verifySessionToken returns null for invalid token", async () => {
    const session = await verifySessionToken("garbage.token.here");
    expect(session).toBeNull();
  });

  test("verifySessionToken returns null for tampered token", async () => {
    const token = await createSessionToken("user-abc");
    const tampered = token.slice(0, -5) + "XXXXX";
    const session = await verifySessionToken(tampered);
    expect(session).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// requireAuth middleware
// ---------------------------------------------------------------------------

describe("requireAuth middleware", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupDB();
  });

  test("blocks request without Authorization header", async () => {
    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db));
    app.get("/test", (c) => c.json({ ok: true }));

    const res = await app.request("/test");
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("Authentication required");
  });

  test("blocks request with invalid token", async () => {
    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db));
    app.get("/test", (c) => c.json({ ok: true }));

    const res = await app.request("/test", {
      headers: { Authorization: "Bearer invalid-token" },
    });
    expect(res.status).toBe(401);
  });

  test("blocks request if user not in database", async () => {
    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db));
    app.get("/test", (c) => c.json({ ok: true }));

    const token = await createSessionToken("nonexistent-user");
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  });

  test("allows request with valid token and existing user", async () => {
    await db.insert(schema.users)
      .values({
        id: "real-user",
        walletAddress: "0xabc",
        legacyEmailHash: hashAccountEmail("test@test.com"),
        displayName: "Tester",
      });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db));
    app.get("/test", (c) => {
      const user = c.get("user");
      return c.json({ user });
    });

    const token = await createSessionToken("real-user");
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { user: AuthUser };
    expect(body.user).toEqual({
      id: "real-user",
      walletAddress: "0xabc",
      displayName: "Tester",
    });
    expect(body.user).not.toHaveProperty("email");
  });

  test("attaches current account roles and permissions to context", async () => {
    await db.insert(schema.users)
      .values({
        id: "rbac-user",
        walletAddress: "0xrbac",
        displayName: "RBAC User",
      });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db));
    app.get("/test", (c) => {
      return c.json({
        roles: c.get("userRoles"),
        permissions: c.get("userPermissions"),
      });
    });

    await grantTestAuthority(db, "rbac-user", ["create_game", "view_admin"], "admin");
    const token = await createSessionToken("rbac-user", {
      roles: ["admin"],
      permissions: ["create_game", "view_admin"],
    });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { roles: string[]; permissions: string[] };
    expect(body.roles).toEqual(["admin"]);
    expect(body.permissions).toContain("create_game");
    expect(body.permissions).toContain("view_admin");
  });

  test("denies a pending session until current legal acceptance is recorded", async () => {
    await db.insert(schema.users).values({
      id: "pending-legal-user",
      displayName: "Pending legal user",
    });
    const token = await createSessionToken("pending-legal-user", {
      legalAcceptance: null,
    });
    const protectedApp = new Hono<AuthEnv>();
    protectedApp.use("/*", requireAuth(db));
    protectedApp.get("/protected", (c) => c.json({ ok: true }));

    const denied = await protectedApp.request("/protected", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: "Current Terms and Privacy Policy acceptance is required",
      code: "LEGAL_ACCEPTANCE_REQUIRED",
    });

    const authApp = new Hono();
    authApp.route("/", createAuthRoutes(db));
    const accepted = await authApp.request("/api/auth/legal-acceptance", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(CURRENT_LEGAL_CONSENT),
    });
    expect(accepted.status).toBe(200);

    const allowed = await protectedApp.request("/protected", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(allowed.status).toBe(200);
  });

  test("a prior-version acceptance does not satisfy the current requirement", async () => {
    await db.insert(schema.users).values({
      id: "stale-legal-user",
      displayName: "Stale legal user",
    });
    await db.insert(schema.legalAcceptances).values({
      userId: "stale-legal-user",
      termsVersion: "2026-07-01",
      privacyVersion: "2026-07-01",
      deploymentSha: TEST_DEPLOYMENT_SHA,
      source: "existing_account",
    });
    const token = await createSessionToken("stale-legal-user", {
      legalAcceptance: {
        termsVersion: "2026-07-01",
        privacyVersion: "2026-07-01",
      },
    });
    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db));
    app.get("/protected", (c) => c.json({ ok: true }));

    const response = await app.request("/protected", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: "LEGAL_ACCEPTANCE_REQUIRED",
    });
  });
});

// ---------------------------------------------------------------------------
// requirePermission middleware
// ---------------------------------------------------------------------------

describe("requirePermission middleware", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupDB();
  });

  test("blocks user without required permission", async () => {
    await db.insert(schema.users)
      .values({ id: "no-perm", walletAddress: "0xnoperm", displayName: "No Perm" });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requirePermission("create_game"));
    app.get("/test", (c) => c.json({ ok: true }));

    const token = await createSessionToken("no-perm", {
      roles: ["player"],
      permissions: ["join_game"],
    });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  test("allows user with matching permission", async () => {
    await db.insert(schema.users)
      .values({ id: "has-perm", walletAddress: "0xhasperm", displayName: "Has Perm" });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requirePermission("create_game"));
    app.get("/test", (c) => c.json({ ok: true }));

    await grantTestAuthority(db, "has-perm", ["create_game", "view_admin"], "admin");
    const token = await createSessionToken("has-perm", {
      roles: ["admin"],
      permissions: ["create_game", "view_admin"],
    });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });

  test("allows if user has any of multiple required permissions", async () => {
    await db.insert(schema.users)
      .values({ id: "multi-perm", walletAddress: "0xmulti", displayName: "Multi" });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requirePermission("start_game", "stop_game"));
    app.get("/test", (c) => c.json({ ok: true }));

    await grantTestAuthority(db, "multi-perm", ["stop_game"], "admin");
    const token = await createSessionToken("multi-perm", {
      roles: ["admin"],
      permissions: ["stop_game"],
    });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Local CLI session exchange
// ---------------------------------------------------------------------------

describe("local CLI session exchange", () => {
  let db: DrizzleDB;
  let app: Hono;

  beforeEach(async () => {
    db = await setupDB();
    app = new Hono();
    app.route("/", createAuthRoutes(db));
  });

  test("does not exchange a valid producer MCP token for an app session", async () => {
    const walletAddress = "0xproducer00000000000000000000000000000001";
    await db.insert(schema.users).values({
      id: "producer-cli-user",
      walletAddress,
      displayName: "Producer CLI",
      createdAt: "2026-07-17T00:00:00.000Z",
    });
    await db.insert(schema.legalAcceptances).values({
      userId: "producer-cli-user",
      termsVersion: CURRENT_LEGAL_CONSENT.termsVersion,
      privacyVersion: CURRENT_LEGAL_CONSENT.privacyVersion,
      deploymentSha: TEST_DEPLOYMENT_SHA,
      source: "existing_account",
    });
    await assignRoles(db, walletAddress, ["producer", "gamer"]);
    const mcpToken = await issueProducerMcpToken(db, {
      userId: "producer-cli-user",
      walletAddress,
    });

    const res = await app.request("http://127.0.0.1/api/auth/local-cli-session", {
      method: "POST",
      headers: { Authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(404);
    const forged = await app.request("https://influence.example/api/auth/local-cli-session", {
      method: "POST",
      headers: { Host: "localhost:3000", Authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({}),
    });
    expect(forged.status).toBe(404);
  });

  test("rejects the exchange away from loopback hosts", async () => {
    const res = await app.request("https://influence.example/api/auth/local-cli-session", {
      method: "POST",
      headers: { Authorization: "Bearer anything" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(404);
  });
});

describe("authenticated public identity session projection", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupDB();
  });

  test("/auth/me returns the same safe identity enforcement fields as login", async () => {
    await db.insert(schema.users).values({
      id: "identity-session-user",
      walletAddress: "0x1234567890abcdef1234567890abcdef12345678",
      legacyEmailHash: hashAccountEmail("identity@example.com"),
      displayName: "0x1234...5678",
      createdAt: "2026-07-17T00:00:00.000Z",
    });
    const token = await createSessionToken("identity-session-user");
    const app = new Hono();
    app.route("/", createAuthRoutes(db));

    const res = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      publicId: string;
      handle: string | null;
      displayName: string;
      publicIdentityOnboarding: { state: string };
    };
    expect(body.publicId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.handle).toBeNull();
    expect(body.displayName).toBe("Anonymous");
    expect(body.publicIdentityOnboarding.state).toBe("required");
  });

  test("/auth/me projects login methods without exposing provider subjects", async () => {
    await db.insert(schema.users).values({
      id: "private-login-method-user",
      legacyEmailHash: hashAccountEmail("methods@example.com"),
    });
    await db.insert(schema.authenticationCredentials).values([
      {
        userId: "private-login-method-user",
        provider: "privy",
        providerSubject: "did:privy:must-stay-private",
      },
      {
        userId: "private-login-method-user",
        provider: "clerk",
        providerSubject: "user_must_stay_private",
      },
      {
        userId: "private-login-method-user",
        provider: "clerk",
        providerSubject: "user_retired_must_stay_private",
        retiredAt: "2026-07-19T00:00:00.000Z",
      },
    ]);
    const token = await createSessionToken("private-login-method-user");
    const app = new Hono();
    app.route("/", createAuthRoutes(db));

    const res = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.loginMethods).toEqual({
      privy: true,
      emailPassword: true,
      farcaster: false,
    });
    expect(body.walletOnlyConnection).toBe(false);
    expect(body.walletOnlyLoginAddress).toBeNull();
    expect(JSON.stringify(body)).not.toContain("did:privy:must-stay-private");
    expect(JSON.stringify(body)).not.toContain("user_must_stay_private");
    expect(JSON.stringify(body)).not.toContain("user_retired_must_stay_private");
  });

  test("0229 auth credential login wallet migration passes additive release migration checks", () => {
    expect(
      inspectReleaseMigrationFiles([
        path.resolve(import.meta.dir, "../../drizzle/0229_auth_credential_login_wallet.sql"),
      ]),
    ).toEqual([]);
  });

  test("GET /api/auth/me reports walletOnlyConnection true only when a verified external Privy login wallet is the sole connection", async () => {
    const app = new Hono();
    app.route("/", createAuthRoutes(db));

    const embedded = "0x1111111111111111111111111111111111111111";
    const external = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    // 1. Privy external wallet only with a distinct embedded product wallet -> true, exposes ONLY external login wallet
    await db.insert(schema.users).values({
      id: "wallet-only-privy",
      walletAddress: embedded,
      displayName: null,
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "wallet-only-privy",
      provider: "privy",
      providerSubject: "did:privy:wallet-only-privy",
      loginWalletAddress: external,
    });

    // 2. Privy credential without verified loginWalletAddress (e.g. embedded-only or unverified legacy row) -> fails closed
    await db.insert(schema.users).values({
      id: "privy-unverified-wallet",
      walletAddress: "0x2222222222222222222222222222222222222222",
      displayName: null,
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "privy-unverified-wallet",
      provider: "privy",
      providerSubject: "did:privy:privy-unverified-wallet",
      loginWalletAddress: null,
    });

    // 3. Account with stored walletAddress and NO active credentials -> fails closed
    await db.insert(schema.users).values({
      id: "no-active-credentials",
      walletAddress: "0x3333333333333333333333333333333333333333",
      displayName: null,
    });

    // 4. Privy WITH verified email claim and a verified loginWalletAddress -> active email claim independently suppresses wallet display
    await db.insert(schema.users).values({
      id: "privy-email-with-embedded",
      walletAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      displayName: null,
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "privy-email-with-embedded",
      provider: "privy",
      providerSubject: "did:privy:privy-email-with-embedded",
      loginWalletAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    await db.insert(schema.verifiedEmailClaims).values({
      emailHash: hashAccountEmail("privy-email@example.test"),
      userId: "privy-email-with-embedded",
      state: "active",
    });

    // 5. Legacy Privy email user (legacyEmailHash) with wallet -> legacyEmailHash independently suppresses wallet display
    await db.insert(schema.users).values({
      id: "legacy-email-with-wallet",
      walletAddress: "0xcccccccccccccccccccccccccccccccccccccccc",
      legacyEmailHash: hashAccountEmail("legacy-email@example.test"),
      displayName: null,
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "legacy-email-with-wallet",
      provider: "privy",
      providerSubject: "did:privy:legacy-email-with-wallet",
      loginWalletAddress: "0xcccccccccccccccccccccccccccccccccccccccc",
    });

    // 6. Privy wallet-only user who also has Farcaster linked -> Farcaster independently suppresses wallet display
    await db.insert(schema.users).values({
      id: "farcaster-with-eoa",
      walletAddress: "0xdddddddddddddddddddddddddddddddddddddddd",
      displayName: "Farcaster Player",
    });
    await db.insert(schema.authenticationCredentials).values([
      {
        userId: "farcaster-with-eoa",
        provider: "privy",
        providerSubject: "did:privy:farcaster-with-eoa",
        loginWalletAddress: "0xdddddddddddddddddddddddddddddddddddddddd",
      },
      {
        userId: "farcaster-with-eoa",
        provider: "farcaster",
        providerSubject: "424242",
      },
    ]);

    const cases: Array<[string, boolean, string | null]> = [
      ["wallet-only-privy", true, external],
      ["privy-unverified-wallet", false, null],
      ["no-active-credentials", false, null],
      ["privy-email-with-embedded", false, null],
      ["legacy-email-with-wallet", false, null],
      ["farcaster-with-eoa", false, null],
    ];

    for (const [userId, expectedFlag, expectedAddress] of cases) {
      const token = await createSessionToken(userId);
      const res = await app.request("/api/auth/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as {
        walletOnlyConnection: boolean;
        walletOnlyLoginAddress: string | null;
      };
      expect(body.walletOnlyConnection).toBe(expectedFlag);
      expect(body.walletOnlyLoginAddress).toBe(expectedAddress);
    }
  });

  test("Privy external-wallet login with a distinct embedded wallet records and exposes only the external login wallet", async () => {
    const embedded = "0x1111111111111111111111111111111111111111";
    const external = "0x2222222222222222222222222222222222222222";
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => "did:privy:distinct-external",
      isInviteRequired: async () => false,
      getPrivyUser: async () => ({
        id: "did:privy:distinct-external",
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [
          {
            type: "wallet",
            address: embedded,
            chainType: "ethereum",
            walletClientType: "privy",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
          {
            type: "wallet",
            address: external,
            chainType: "ethereum",
            walletClientType: "metamask",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
        ],
      }),
    }));

    const loginRes = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: "privy-token",
        intent: "create_account",
        turnstileToken: crypto.randomUUID(),
        ...CURRENT_LEGAL_CONSENT,
      }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json() as {
      token: string;
      user: {
        walletAddress: string | null;
        walletOnlyConnection: boolean;
        walletOnlyLoginAddress: string | null;
      };
    };
    expect(loginBody.user.walletAddress).toBe(embedded);
    expect(loginBody.user.walletOnlyConnection).toBe(true);
    expect(loginBody.user.walletOnlyLoginAddress).toBe(external);

    const meRes = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${loginBody.token}` },
    });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({
      walletAddress: embedded,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: external,
    });

    // Clearing loginWalletAddress (simulating a pre-migration credential row) fails closed until next Privy sign-in
    // re-verifies and repopulates loginWalletAddress.
    await db
      .update(schema.authenticationCredentials)
      .set({ loginWalletAddress: null })
      .where(eq(schema.authenticationCredentials.providerSubject, "did:privy:distinct-external"));
    const staleMeRes = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${loginBody.token}` },
    });
    expect(staleMeRes.status).toBe(200);
    expect(await staleMeRes.json()).toMatchObject({
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    });

    const reloginRes = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: "privy-token",
        intent: "sign_in",
      }),
    });
    expect(reloginRes.status).toBe(200);
    expect(await reloginRes.json()).toMatchObject({
      user: {
        walletAddress: embedded,
        walletOnlyConnection: true,
        walletOnlyLoginAddress: external,
      },
    });

    // F-008: A rejected duplicate create_account presenting a changed external wallet with the same
    // embedded wallet must not mutate loginWalletAddress in SQL; a subsequent sign_in updates it cleanly.
    const nextExternal = "0x5555555555555555555555555555555555555555";
    const rotatedApp = new Hono();
    rotatedApp.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => "did:privy:distinct-external",
      isInviteRequired: async () => false,
      getPrivyUser: async () => ({
        id: "did:privy:distinct-external",
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [
          {
            type: "wallet",
            address: embedded,
            chainType: "ethereum",
            walletClientType: "privy",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
          {
            type: "wallet",
            address: nextExternal,
            chainType: "ethereum",
            walletClientType: "metamask",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
        ],
      }),
    }));

    const duplicateCreateRes = await rotatedApp.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: "privy-token",
        intent: "create_account",
        turnstileToken: crypto.randomUUID(),
        ...CURRENT_LEGAL_CONSENT,
      }),
    });
    expect(duplicateCreateRes.status).toBe(409);
    expect(await duplicateCreateRes.json()).toMatchObject({
      code: "ACCOUNT_ALREADY_EXISTS",
    });

    const unchangedMeRes = await rotatedApp.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${loginBody.token}` },
    });
    expect(unchangedMeRes.status).toBe(200);
    expect(await unchangedMeRes.json()).toMatchObject({
      walletAddress: embedded,
      walletOnlyConnection: true,
      walletOnlyLoginAddress: external,
    });

    const rotatedSignInRes = await rotatedApp.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: "privy-token",
        intent: "sign_in",
      }),
    });
    expect(rotatedSignInRes.status).toBe(200);
    expect(await rotatedSignInRes.json()).toMatchObject({
      user: {
        walletAddress: embedded,
        walletOnlyConnection: true,
        walletOnlyLoginAddress: nextExternal,
      },
    });
  });

  test("login returns the updated row and retains the resolved user projection", async () => {
    await db.insert(schema.users).values({
      id: "did:privy:existing-user",
      legacyEmailHash: hashAccountEmail("identity@example.com"),
      displayName: "identity@example.com",
      createdAt: "2026-07-17T00:00:00.000Z",
    });
    const walletAddress = "0x1234567890abcdef1234567890abcdef12345678";
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => "did:privy:existing-user",
      getPrivyUser: async () => ({
        id: "did:privy:existing-user",
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [
          {
            type: "wallet",
            address: walletAddress,
            chainType: "ethereum",
            walletClientType: "privy",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
          {
            type: "email",
            address: "identity@example.com",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
        ],
      }),
      isInviteRequired: async () => false,
    }));

    const res = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "valid-test-token", intent: "sign_in" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      token: string;
      user: {
        walletAddress: string | null;
        publicId: string;
        displayName: string;
        publicIdentityOnboarding: { state: string };
      };
    };
    expect(body.token).toBeTruthy();
    expect(body.user.walletAddress).toBeNull();
    expect(body.user.publicId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.user.displayName).toBe("Anonymous");
    expect(body.user.publicIdentityOnboarding.state).toBe("required");
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(1);
    expect(await db.select().from(schema.verifiedEmailClaims)).toHaveLength(1);
  });

  test.each(["email", "embedded", "external"] as const)(
    "existing %s login preserves the stored wallet and account",
    async (kind) => {
      const id = "existing-wallet-account";
      const subject = "did:privy:retained-wallet";
      const address = "0x1111111111111111111111111111111111111111";
      await db.insert(schema.users).values({ id, walletAddress: address, legacyEmailHash: hashAccountEmail("retained@example.test") });
      await db.insert(schema.authenticationCredentials).values({
        userId: id, provider: "privy", providerSubject: subject,
      });
      if (kind !== "external") {
        await db.insert(schema.verifiedEmailClaims).values({
          emailHash: hashAccountEmail("retained@example.test"), userId: id, state: "active",
        });
      }
      const before = await db.select().from(schema.users);
      const verifiedAt = new Date();
      const email = {
        type: "email" as const, address: "retained@example.test",
        verifiedAt, firstVerifiedAt: verifiedAt, latestVerifiedAt: verifiedAt,
      };
      const wallet = {
        type: "wallet" as const, address, chainType: "ethereum" as const,
        walletClientType: kind === "external" ? "metamask" : "privy",
        verifiedAt, firstVerifiedAt: verifiedAt, latestVerifiedAt: verifiedAt,
      };
      const app = new Hono();
      app.route("/", createAuthRoutes(db, {
        verifyPrivyToken: async () => subject,
        getPrivyUser: async () => ({
          id: subject, createdAt: verifiedAt, isGuest: false, customMetadata: {},
          linkedAccounts: kind === "external" ? [wallet] : kind === "embedded" ? [email, wallet] : [email],
        }),
        isInviteRequired: async () => false,
      }));
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await app.request("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ token: "verified-token", intent: "sign_in" }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ user: { id, walletAddress: address } });
      }
      expect(await db.select().from(schema.users)).toEqual(before);
      expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(1);
    },
  );

  test("login route passes the disabled compatibility bridge to account resolution", async () => {
    const subject = "did:privy:route-bridge-disabled";
    await db.insert(schema.users).values({
      id: subject,
      legacyEmailHash: hashAccountEmail("legacy-route@example.com"),
    });
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => subject,
      getPrivyUser: async () => ({
        id: subject,
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [{
          type: "email",
          address: "legacy-route@example.com",
          verifiedAt: new Date(),
          firstVerifiedAt: new Date(),
          latestVerifiedAt: new Date(),
        }],
      }),
      isInviteRequired: async () => false,
      compatibilityBridgeEnabled: false,
    }));

    const response = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "verified-token", intent: "sign_in" }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "This account needs support before it can sign in",
      code: "ACCOUNT_SUPPORT_REQUIRED",
    });
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(0);
    expect(await db.select().from(schema.users)).toHaveLength(1);
  });

  test("Privy create intent does not adopt a legacy identity before returning account exists", async () => {
    const subject = "did:privy:legacy-create";
    await db.insert(schema.users).values({
      id: subject,
      legacyEmailHash: hashAccountEmail("legacy-create@example.com"),
    });
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => subject,
      getPrivyUser: async () => ({
        id: subject,
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [{
          type: "email",
          address: "legacy-create@example.com",
          verifiedAt: new Date(),
          firstVerifiedAt: new Date(),
          latestVerifiedAt: new Date(),
        }],
      }),
      isInviteRequired: async () => false,
      compatibilityBridgeEnabled: true,
    }));

    const response = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: "verified-token",
        intent: "create_account",
        turnstileToken: crypto.randomUUID(),
        ...CURRENT_LEGAL_CONSENT,
      }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "ACCOUNT_ALREADY_EXISTS",
    });
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(0);
    expect(await db.select().from(schema.verifiedEmailClaims)).toHaveLength(0);
    expect(await db.select().from(schema.legalAcceptances)).toHaveLength(0);
  });

  test("wallet-free Privy signup requires consent and supports re-login when signup capacity is exhausted", async () => {
    let inviteChecks = 0;
    await changeSignupRate(db, 1);
    const app = new Hono();
    app.route("/", createProfileRoutes(db, { moderatePublicIdentity: async () => ({ status: "allowed" }) }));
    app.route("/", createAgentProfileRoutes(db));
    app.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => "did:privy:new-consented-user",
      getPrivyUser: async () => ({
        id: "did:privy:new-consented-user",
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [{
          type: "email",
          address: "new-consented@example.com",
          verifiedAt: new Date(),
          firstVerifiedAt: new Date(),
          latestVerifiedAt: new Date(),
        }],
      }),
      isInviteRequired: async () => {
        inviteChecks += 1;
        return false;
      },
    }));

    const denied = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "verified-token", intent: "sign_in" }),
    });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({
      code: "ACCOUNT_CREATION_REQUIRED",
    });
    expect(inviteChecks).toBe(0);
    expect(await db.select().from(schema.users)).toHaveLength(0);
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(0);
    expect(await db.select().from(schema.verifiedEmailClaims)).toHaveLength(0);
    expect(await db.select().from(schema.legalAcceptances)).toHaveLength(0);

    const created = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: "verified-token",
        intent: "create_account",
        turnstileToken: crypto.randomUUID(),
        ...CURRENT_LEGAL_CONSENT,
      }),
    });
    expect(created.status).toBe(200);
    const createdBody = await created.json() as {
      token: string;
      user: { id: string; walletAddress: string | null };
    };
    expect(createdBody.user.walletAddress).toBeNull();
    expect(await signupAvailability(db)).toMatchObject({ rate: 1, available: false });
    const login = await app.request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ token: "verified-token", intent: "sign_in" }),
    });
    expect(login.status).toBe(200);
    expect(inviteChecks).toBe(1);
    const session = await login.json() as { token: string; user: { id: string } };
    expect(session.user.id).toBe(createdBody.user.id);
    const headers = { Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" };
    const me = await app.request("/api/auth/me", { headers });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ walletAddress: null, legal: { accepted: true } });

    const profile = await app.request("/api/profile", {
      method: "PATCH", headers,
      body: JSON.stringify({ displayName: "Email Player", handle: "email-player" }),
    });
    expect(profile.status).toBe(200);
    const agent = await app.request("/api/agent-profiles", {
      method: "POST", headers,
      body: JSON.stringify({
        name: "Email Agent", personality: "Patient and observant.",
        creationRequestId: crypto.randomUUID(),
      }),
    });
    expect(agent.status).toBe(201);
    expect((await db.select().from(schema.agentProfiles))[0]?.userId).toBe(createdBody.user.id);
    expect((await db.select().from(schema.users))[0]?.walletAddress).toBeNull();
    expect((await verifySessionToken(createdBody.token))?.legalAcceptance).toEqual({
      termsVersion: CURRENT_LEGAL_CONSENT.termsVersion,
      privacyVersion: CURRENT_LEGAL_CONSENT.privacyVersion,
    });
    expect(inviteChecks).toBe(1);
    expect(await db.select().from(schema.users)).toHaveLength(1);
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(1);
    expect(await db.select().from(schema.verifiedEmailClaims)).toHaveLength(1);
    const duplicateCreate = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: "verified-token",
        intent: "create_account",
        turnstileToken: crypto.randomUUID(),
        ...CURRENT_LEGAL_CONSENT,
      }),
    });
    expect(duplicateCreate.status).toBe(409);
    expect(await duplicateCreate.json()).toMatchObject({
      code: "ACCOUNT_ALREADY_EXISTS",
    });
    const acceptances = await db.select().from(schema.legalAcceptances);
    expect(acceptances).toHaveLength(1);
    expect(acceptances[0]).toMatchObject({
      termsVersion: CURRENT_LEGAL_CONSENT.termsVersion,
      privacyVersion: CURRENT_LEGAL_CONSENT.privacyVersion,
      deploymentSha: TEST_DEPLOYMENT_SHA,
      source: "account_creation",
    });
  });

  test("Privy login requires an explicit intent and intent-specific legal fields", async () => {
    let verificationCalls = 0;
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => {
        verificationCalls += 1;
        return "did:privy:strict-intent";
      },
    }));

    const requests = [
      { token: "verified-token" },
      {
        token: "verified-token",
        intent: "sign_in",
        ...CURRENT_LEGAL_CONSENT,
      },
      { token: "verified-token", intent: "sign_in", inviteCode: "INVITE" },
      { token: "verified-token", intent: "create_account" },
      { token: "verified-token", intent: "unknown" },
    ];
    for (const body of requests) {
      const response = await app.request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }

    expect(verificationCalls).toBe(0);
    expect(await db.select().from(schema.users)).toHaveLength(0);
  });

  test("Privy login rejects stale presented legal versions before verification", async () => {
    let verificationCalls = 0;
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => {
        verificationCalls += 1;
        return "did:privy:stale-consent";
      },
    }));

    const response = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: "verified-token",
        intent: "create_account",
        turnstileToken: crypto.randomUUID(),
        acceptTerms: true,
        termsVersion: "2026-07-01",
        privacyVersion: CURRENT_LEGAL_CONSENT.privacyVersion,
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "LEGAL_VERSION_MISMATCH",
      termsVersion: CURRENT_LEGAL_CONSENT.termsVersion,
      privacyVersion: CURRENT_LEGAL_CONSENT.privacyVersion,
    });
    expect(verificationCalls).toBe(0);
    expect(await db.select().from(schema.users)).toHaveLength(0);
  });

  test("known Privy credentials ignore profile and invite-service outages", async () => {
    await db.insert(schema.users).values({
      id: "durable-known-user",
      displayName: "Known",
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "durable-known-user",
      provider: "privy",
      providerSubject: "did:privy:known-outage",
    });
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      verifyPrivyToken: async () => "did:privy:known-outage",
      getPrivyUser: async () => {
        throw new Error("profile unavailable");
      },
      isInviteRequired: async () => {
        throw new Error("invite setting should not be read for an existing account");
      },
    }));

    const res = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "valid-test-token", intent: "sign_in" }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { token: string; user: { id: string } };
    expect(body.token).toBeTruthy();
    expect(body.user.id).toBe("durable-known-user");
    expect((await verifySessionToken(body.token))?.legalAcceptance).toBeNull();
  });

  test("stalled Privy token verification returns unavailable without mutation", async () => {
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      privyTimeoutMs: 5,
      verifyPrivyToken: async () => new Promise(() => {}),
      getPrivyUser: async () => {
        throw new Error("must not load");
      },
    }));

    const response = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "stalled-token", intent: "sign_in" }),
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      code: "AUTH_PROVIDER_UNAVAILABLE",
    });
    expect(await db.select().from(schema.users)).toHaveLength(0);
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(0);
  });
});

describe("managed authentication routes", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupDB();
    await db.delete(schema.appSettings)
      .where(eq(schema.appSettings.key, "invite_required"));
  });

  test("mode gates hide disabled routes and make existing-only mutation-free", async () => {
    let calls = 0;
    const verifier = clerkVerifier(async () => {
      calls += 1;
      return verifiedClerk("clerk-mode", "mode@example.com");
    });
    const disabled = new Hono();
    disabled.route("/", createAuthRoutes(db, {
      managedAuthMode: "disabled",
      clerkVerifier: verifier,
    }));
    expect((await disabled.request("/api/auth/managed/exchange", {
      method: "POST",
      body: JSON.stringify({ token: "token" }),
    })).status).toBe(404);

    const existingOnly = new Hono();
    existingOnly.route("/", createAuthRoutes(db, {
      managedAuthMode: "existing-only",
      clerkVerifier: verifier,
    }));
    const mutation = await existingOnly.request("/api/auth/managed/create", {
      method: "POST",
      body: JSON.stringify({ token: "token", confirm: true }),
    });
    expect(mutation.status).toBe(403);
    expect(calls).toBe(0);

    await db.insert(schema.users).values({
      id: "existing-only-user",
      legacyEmailHash: hashAccountEmail("mode@example.com"),
      displayName: "Existing password user",
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "existing-only-user",
      provider: "clerk",
      providerSubject: "clerk-mode",
    });
    await db.insert(schema.verifiedEmailClaims).values({
      emailHash: hashAccountEmail("mode@example.com"),
      userId: "existing-only-user",
      state: "active",
    });

    const exchange = await managedRequest(
      existingOnly,
      "/api/auth/managed/exchange",
      { token: "token" },
    );
    expect(exchange.status).toBe(200);
    expect(calls).toBe(1);
    const exchangeBody = await exchange.json() as {
      token: string;
      user: { id: string };
    };
    expect(exchangeBody.user.id).toBe("existing-only-user");
    expect((await verifySessionToken(exchangeBody.token))?.userId)
      .toBe("existing-only-user");
  });

  test("mutation routes reject missing or false confirmation before verification", async () => {
    await db.insert(schema.users).values({
      id: "confirmation-user",
      displayName: "Confirmation user",
    });
    const influenceToken = await createSessionToken("confirmation-user");
    let clerkCalls = 0;
    let privyCalls = 0;
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: clerkVerifier(async () => {
        clerkCalls += 1;
        return verifiedClerk("clerk-confirm", "confirm@example.com");
      }),
      verifyPrivyToken: async () => {
        privyCalls += 1;
        return "did:privy:confirm";
      },
    }));

    const routes = [
      {
        path: "/api/auth/managed/create",
        influenceToken: undefined,
        confirmationKey: "acceptTerms",
      },
      {
        path: "/api/auth/managed/link",
        influenceToken,
        confirmationKey: "confirm",
      },
      {
        path: "/api/auth/privy/link",
        influenceToken,
        confirmationKey: "confirm",
      },
    ];
    for (const route of routes) {
      for (const body of [
        { token: "provider-token" },
        { token: "provider-token", [route.confirmationKey]: false },
        { token: "provider-token", [route.confirmationKey]: "yes" },
        ...(route.confirmationKey === "acceptTerms"
          ? [{ token: "provider-token", acceptTerms: true }]
          : []),
      ]) {
        const response = await managedRequest(
          app,
          route.path,
          body,
          route.influenceToken,
        );
        expect(response.status).toBe(400);
      }
    }

    expect(clerkCalls).toBe(0);
    expect(privyCalls).toBe(0);
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(0);
    expect(await db.select().from(schema.verifiedEmailClaims)).toHaveLength(0);
  });

  test("managed creation rejects stale legal versions before verification", async () => {
    let calls = 0;
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: clerkVerifier(async () => {
        calls += 1;
        return verifiedClerk("clerk-stale-legal", "stale@example.com");
      }),
    }));

    const response = await managedRequest(app, "/api/auth/managed/create", {
      token: "completed",
      acceptTerms: true,
      termsVersion: "2026-07-01",
      privacyVersion: CURRENT_LEGAL_CONSENT.privacyVersion,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "LEGAL_VERSION_MISMATCH" });
    expect(calls).toBe(0);
    expect(await db.select().from(schema.users)).toHaveLength(0);
  });

  test.each([
    { name: "both purposes allowed", analytics: true, advertising: true, gpc: false },
    { name: "advertising only", analytics: false, advertising: true, gpc: false },
    { name: "GPC overrides advertising only", analytics: true, advertising: true, gpc: true },
  ])("managed signup records its tracking choices and attribution: $name", async ({ analytics, advertising, gpc }) => {
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: clerkVerifier(async () => verifiedClerk("clerk-tracking", "tracking@example.com")),
    }));
    const userAgent = "House signup integration test";
    const posthogSessionId = crypto.randomUUID();
    const response = await app.request("/api/auth/managed/create", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": userAgent,
        ...(gpc ? { "sec-gpc": "1" } : {}),
      },
      body: JSON.stringify({
        token: "completed",
        turnstileToken: crypto.randomUUID(),
        ...CURRENT_LEGAL_CONSENT,
        analytics,
        analyticsExplicit: analytics,
        posthogSessionId,
        advertising,
        advertisingExplicit: advertising,
        attribution: {
          source: "facebook",
          campaign: "house-signup",
          creative: "silas",
          clickId: "test-meta-click",
          clickIdParam: "fbclid",
          touchedAt: "2026-11-25T12:00:00.000Z",
          prompt: "never retained",
        },
      }),
    });
    expect(response.status).toBe(200);

    const analyticsAllowed = analytics;
    const advertisingAllowed = advertising && !gpc;
    const preferences = await db.select().from(schema.userAnalyticsPreferences);
    expect(preferences).toHaveLength(1);
    expect(preferences[0]).toMatchObject({
      analytics: analyticsAllowed,
      analyticsExplicit: analyticsAllowed,
      advertising: advertisingAllowed,
      advertisingExplicit: advertisingAllowed,
    });
    const conversions = await db.select().from(schema.campaignConversionEvents)
      .where(eq(schema.campaignConversionEvents.eventName, "signup_completed"));
    expect(conversions).toHaveLength(1);
    expect(conversions[0]).toMatchObject({
      userId: preferences[0]!.userId,
      channel: "web",
      posthogStatus: analyticsAllowed ? "pending" : "suppressed",
      posthogSessionId: analyticsAllowed ? posthogSessionId : null,
      platformStatus: advertisingAllowed ? "pending" : "suppressed",
      clientUserAgent: advertisingAllowed ? userAgent : null,
    });
    expect(conversions[0]?.attribution).toEqual(analyticsAllowed || advertisingAllowed ? {
      utm_source: "facebook",
      utm_campaign: "house-signup",
      utm_content: "silas",
      fbclid: "test-meta-click",
      touch_at: "2026-11-25T12:00:00.000Z",
    } : null);
  });

  test("unknown completed session requires explicit create and then exchanges repeatably", async () => {
    const verifier = clerkVerifier(async () => (
      verifiedClerk("clerk-create", "created@example.com")
    ));
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: verifier,
    }));

    const exchangeBefore = await managedRequest(
      app,
      "/api/auth/managed/exchange",
      { token: "completed" },
    );
    expect(exchangeBefore.status).toBe(409);
    expect(await exchangeBefore.json()).toMatchObject({
      code: "ACCOUNT_CREATION_REQUIRED",
    });

    const [first, second] = await Promise.all([
      managedRequest(app, "/api/auth/managed/create", {
        token: "completed",
        ...CURRENT_LEGAL_CONSENT,
      }),
      managedRequest(app, "/api/auth/managed/create", {
        token: "completed",
        ...CURRENT_LEGAL_CONSENT,
      }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const createdResponse = first.status === 200 ? first : second;
    const existingResponse = first.status === 409 ? first : second;
    expect(await existingResponse.json()).toMatchObject({
      code: "ACCOUNT_ALREADY_EXISTS",
    });
    const firstBody = await createdResponse.json() as {
      token: string;
      user: {
        id: string;
        loginMethods: {
          privy: boolean;
          emailPassword: boolean;
          farcaster: boolean;
        };
      };
    };
    expect(firstBody.user.loginMethods).toEqual({
      privy: false,
      emailPassword: true,
      farcaster: false,
    });
    expect((await verifySessionToken(firstBody.token))?.userId).toBe(firstBody.user.id);
    expect((await verifySessionToken(firstBody.token))?.legalAcceptance).toEqual({
      termsVersion: CURRENT_LEGAL_CONSENT.termsVersion,
      privacyVersion: CURRENT_LEGAL_CONSENT.privacyVersion,
    });
    expect(await db.select().from(schema.users)).toHaveLength(1);
    const acceptances = await db.select().from(schema.legalAcceptances);
    expect(acceptances).toHaveLength(1);
    expect(acceptances[0]).toMatchObject({
      userId: firstBody.user.id,
      termsVersion: "2026-11-12",
      privacyVersion: "2026-12-11",
      deploymentSha: TEST_DEPLOYMENT_SHA,
      source: "account_creation",
    });

    const later = await managedRequest(
      app,
      "/api/auth/managed/exchange",
      { token: "completed" },
    );
    expect(later.status).toBe(200);
  });

  test("managed creation enforces and atomically redeems the invite gate", async () => {
    await db.insert(schema.users).values({
      id: "invite-owner",
      legacyEmailHash: hashAccountEmail("owner@example.com"),
      displayName: "Invite owner",
    });
    await db.insert(schema.appSettings).values({
      key: "invite_required",
      value: "true",
    }).onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value: "true" },
    });
    await db.insert(schema.inviteCodes).values({
      id: "managed-create-invite",
      code: "VALID123",
      ownerId: "invite-owner",
    });
    const verifier = clerkVerifier(async (token) => {
      if (token === "first") {
        return verifiedClerk("clerk-invite-first", "first@example.com");
      }
      return verifiedClerk("clerk-invite-second", "second@example.com");
    });
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: verifier,
    }));

    try {
      for (const body of [
        { token: "first", ...CURRENT_LEGAL_CONSENT },
        {
          token: "first",
          inviteCode: "INVALID",
          ...CURRENT_LEGAL_CONSENT,
        },
      ]) {
        const denied = await managedRequest(
          app,
          "/api/auth/managed/create",
          body,
        );
        expect(denied.status).toBe(403);
        expect(await db.select().from(schema.users)).toHaveLength(1);
        expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(0);
        expect(await db.select().from(schema.verifiedEmailClaims)).toHaveLength(0);
        expect(await db.select().from(schema.legalAcceptances)).toHaveLength(0);
      }

      const [first, second] = await Promise.all([
        managedRequest(app, "/api/auth/managed/create", {
          token: "first",
          inviteCode: "VALID123",
          ...CURRENT_LEGAL_CONSENT,
        }),
        managedRequest(app, "/api/auth/managed/create", {
          token: "second",
          inviteCode: "VALID123",
          ...CURRENT_LEGAL_CONSENT,
        }),
      ]);
      expect([first.status, second.status].sort()).toEqual([200, 403]);
      expect(await db.select().from(schema.users)).toHaveLength(2);
      const credentials = await db.select().from(schema.authenticationCredentials);
      const claims = await db.select().from(schema.verifiedEmailClaims);
      const acceptances = await db.select().from(schema.legalAcceptances);
      expect(credentials).toHaveLength(1);
      expect(claims).toHaveLength(1);
      expect(acceptances).toHaveLength(1);
      const [invite] = await db.select().from(schema.inviteCodes);
      expect(invite?.usedById).toBe(credentials[0]?.userId);
      expect(claims[0]?.userId).toBe(credentials[0]?.userId);
      expect(acceptances[0]?.userId).toBe(credentials[0]?.userId);
      expect(invite?.usedAt).toBeTruthy();
    } finally {
      await db.delete(schema.appSettings)
        .where(eq(schema.appSettings.key, "invite_required"));
    }
  });

  test("pending legal sessions cannot mutate linked credentials", async () => {
    await db.insert(schema.users).values({
      id: "pending-link-user",
      legacyEmailHash: hashAccountEmail("pending-link@example.com"),
      displayName: "Pending link",
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "pending-link-user",
      provider: "clerk",
      providerSubject: "clerk-pending-link-owner",
    });
    await db.insert(schema.verifiedEmailClaims).values({
      emailHash: hashAccountEmail("pending-link@example.com"),
      userId: "pending-link-user",
      state: "active",
    });
    const pendingToken = await createSessionToken("pending-link-user", {
      legalAcceptance: null,
    });
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: clerkVerifier(async () => (
        verifiedClerk("clerk-pending-new", "pending-link@example.com")
      )),
      verifyPrivyToken: async () => "did:privy:pending-link",
      getPrivyUser: async () => ({
        id: "did:privy:pending-link",
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [{
          type: "email",
          address: "pending-link@example.com",
          verifiedAt: new Date(),
          firstVerifiedAt: new Date(),
          latestVerifiedAt: new Date(),
        }],
      }),
    }));

    for (const [path, body] of [
      [
        "/api/auth/managed/link",
        { token: "clerk-token", confirm: true },
      ],
      [
        "/api/auth/privy/link",
        { token: "privy-token", confirm: true },
      ],
    ] as const) {
      const response = await managedRequest(app, path, body, pendingToken);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "LEGAL_ACCEPTANCE_REQUIRED",
      });
    }
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(1);
  });

  test("existing accounts must explicitly accept the current legal terms", async () => {
    await db.insert(schema.users).values({
      id: "legal-existing-user",
      displayName: "Legal existing user",
    });
    const token = await createSessionToken("legal-existing-user", {
      legalAcceptance: null,
    });
    const app = new Hono();
    app.route("/", createAuthRoutes(db));

    const before = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({
      legal: { accepted: false, acceptedAt: null },
    });

    const rejected = await app.request("/api/auth/legal-acceptance", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ acceptTerms: false }),
    });
    expect(rejected.status).toBe(400);

    const accepted = await app.request("/api/auth/legal-acceptance", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(CURRENT_LEGAL_CONSENT),
    });
    expect(accepted.status).toBe(200);
    const acceptedBody = await accepted.json() as {
      token: string;
      user: { legal: { accepted: boolean } };
    };
    expect(acceptedBody.user.legal).toMatchObject({
      termsVersion: "2026-11-12",
      privacyVersion: "2026-12-11",
      accepted: true,
    });
    expect((await verifySessionToken(acceptedBody.token))?.legalAcceptance)
      .toEqual({
        termsVersion: CURRENT_LEGAL_CONSENT.termsVersion,
        privacyVersion: CURRENT_LEGAL_CONSENT.privacyVersion,
      });
    const repeated = await app.request("/api/auth/legal-acceptance", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(CURRENT_LEGAL_CONSENT),
    });
    expect(repeated.status).toBe(200);
    const acceptances = await db.select().from(schema.legalAcceptances);
    expect(acceptances).toHaveLength(1);
    expect(acceptances[0]).toMatchObject({
      userId: "legal-existing-user",
      deploymentSha: TEST_DEPLOYMENT_SHA,
      source: "existing_account",
    });
  });

  test("legal acceptance rejects a stale presented version without writing", async () => {
    await db.insert(schema.users).values({
      id: "stale-acceptance-user",
      displayName: "Stale acceptance user",
    });
    const token = await createSessionToken("stale-acceptance-user", {
      legalAcceptance: null,
    });
    const app = new Hono();
    app.route("/", createAuthRoutes(db));

    const response = await app.request("/api/auth/legal-acceptance", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        acceptTerms: true,
        termsVersion: CURRENT_LEGAL_CONSENT.termsVersion,
        privacyVersion: "2026-07-01",
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "LEGAL_VERSION_MISMATCH" });
    expect(await db.select().from(schema.legalAcceptances)).toHaveLength(0);
  });

  test("production requires full runtime and presentation deployment SHAs", async () => {
    await db.insert(schema.users).values({
      id: "missing-deployment-sha-user",
      displayName: "Missing deployment SHA user",
    });
    const originalNodeEnv = process.env.NODE_ENV;
    const originalGitSha = process.env.GIT_SHA;
    process.env.NODE_ENV = "production";
    try {
      for (const invalidSha of [undefined, "", "abc1234", "g".repeat(40)]) {
        if (invalidSha === undefined) {
          delete process.env.GIT_SHA;
        } else {
          process.env.GIT_SHA = invalidSha;
        }
        expect(() => assertRuntimeDeploymentSha()).toThrow(
          "GIT_SHA must be a full 40-character commit SHA",
        );
        await expect(recordCurrentLegalAcceptance(
          db,
          "missing-deployment-sha-user",
          "existing_account",
          invalidSha ?? "unknown",
        )).rejects.toThrow(
          "Legal acceptance requires a valid presentation deployment SHA",
        );
      }

      process.env.GIT_SHA = "A".repeat(40);
      expect(() => assertRuntimeDeploymentSha()).not.toThrow();
      await recordCurrentLegalAcceptance(
        db,
        "missing-deployment-sha-user",
        "existing_account",
        "A".repeat(40),
      );
    } finally {
      if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = originalNodeEnv;
      }
      if (originalGitSha === undefined) {
        delete process.env.GIT_SHA;
      } else {
        process.env.GIT_SHA = originalGitSha;
      }
    }
    const acceptances = await db.select().from(schema.legalAcceptances);
    expect(acceptances).toHaveLength(1);
    expect(acceptances[0]?.deploymentSha).toBe("a".repeat(40));
  });

  test("email collision asks for confirmation and authenticated link preserves the account", async () => {
    await db.insert(schema.users).values({
      id: "email-owner",
      legacyEmailHash: hashAccountEmail("owner@example.com"),
      displayName: "Owner",
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "email-owner",
      provider: "privy",
      providerSubject: "did:privy:email-owner",
    });
    await db.insert(schema.verifiedEmailClaims).values({
      emailHash: hashAccountEmail("owner@example.com"),
      userId: "email-owner",
      state: "active",
    });
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: clerkVerifier(async () => (
        verifiedClerk("clerk-owner", "owner@example.com")
      )),
    }));

    const collision = await managedRequest(
      app,
      "/api/auth/managed/exchange",
      { token: "completed" },
    );
    expect(collision.status).toBe(409);
    expect(await collision.json()).toMatchObject({
      code: "ACCOUNT_LINK_CONFIRMATION_REQUIRED",
    });
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(1);

    const linked = await managedRequest(
      app,
      "/api/auth/managed/link",
      { token: "completed", confirm: true },
    );
    expect(linked.status).toBe(200);
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(2);
  });

  test("reverse Privy collision requires password proof and explicit link confirmation", async () => {
    await db.insert(schema.users).values({
      id: "password-owner",
      legacyEmailHash: hashAccountEmail("reverse@example.com"),
      displayName: "Password owner",
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "password-owner",
      provider: "clerk",
      providerSubject: "clerk-reverse-owner",
    });
    await db.insert(schema.verifiedEmailClaims).values({
      emailHash: hashAccountEmail("reverse@example.com"),
      userId: "password-owner",
      state: "active",
    });

    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: clerkVerifier(async () => (
        verifiedClerk("clerk-reverse-owner", "reverse@example.com")
      )),
      verifyPrivyToken: async (token) => (
        token === "verified-privy" ? "did:privy:reverse-owner" : null
      ),
      getPrivyUser: async () => ({
        id: "did:privy:reverse-owner",
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [{
          type: "email",
          address: "reverse@example.com",
          verifiedAt: new Date(),
          firstVerifiedAt: new Date(),
          latestVerifiedAt: new Date(),
        }],
      }),
    }));

    const collision = await app.request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ token: "verified-privy", intent: "sign_in" }),
    });
    expect(collision.status).toBe(409);
    expect(await collision.json()).toMatchObject({
      code: "ACCOUNT_LINK_REQUIRED",
    });
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(1);

    const passwordSession = await managedRequest(
      app,
      "/api/auth/managed/exchange",
      { token: "verified-clerk" },
    );
    expect(passwordSession.status).toBe(200);
    const passwordSessionBody = await passwordSession.json() as {
      token: string;
      user: { id: string };
    };
    expect(passwordSessionBody.user.id).toBe("password-owner");

    const pendingLink = await app.request("/api/auth/privy/link", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${passwordSessionBody.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: "verified-privy", confirm: true }),
    });
    expect(pendingLink.status).toBe(403);
    expect(await pendingLink.json()).toMatchObject({
      code: "LEGAL_ACCEPTANCE_REQUIRED",
    });

    const acceptance = await app.request("/api/auth/legal-acceptance", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${passwordSessionBody.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(CURRENT_LEGAL_CONSENT),
    });
    expect(acceptance.status).toBe(200);
    const acceptedSession = await acceptance.json() as { token: string };

    const linked = await app.request("/api/auth/privy/link", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${acceptedSession.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: "verified-privy", confirm: true }),
    });
    expect(linked.status).toBe(200);
    expect(await linked.json()).toMatchObject({
      user: {
        id: "password-owner",
        loginMethods: { privy: true, emailPassword: true },
      },
    });
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(2);
  });

  test("wallet link survives expired Privy proof and succeeds after matching owner reauth", async () => {
    const embedded = "0x1111111111111111111111111111111111111111";
    const external = "0x2222222222222222222222222222222222222222";
    await db.insert(schema.users).values({
      id: "wallet-owner",
      walletAddress: embedded,
      displayName: "Wallet owner",
    });
    await db.insert(schema.authenticationCredentials).values({
      userId: "wallet-owner",
      provider: "privy",
      providerSubject: "did:privy:wallet-owner",
      loginWalletAddress: external,
    });
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: clerkVerifier(async () => (
        verifiedClerk("clerk-wallet-owner", "wallet-owner@example.com")
      )),
      verifyPrivyToken: async (token) => (
        token === "fresh-privy" ? "did:privy:wallet-owner" : null
      ),
      getPrivyUser: async () => ({
        id: "did:privy:wallet-owner",
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [
          {
            type: "wallet",
            address: embedded,
            chainType: "ethereum",
            walletClientType: "privy",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
          {
            type: "wallet",
            address: external,
            chainType: "ethereum",
            walletClientType: "metamask",
            verifiedAt: new Date(),
            firstVerifiedAt: new Date(),
            latestVerifiedAt: new Date(),
          },
        ],
      }),
    }));
    const influenceToken = await createSessionToken("wallet-owner");

    const beforeLinkMe = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${influenceToken}` },
    });
    expect(beforeLinkMe.status).toBe(200);
    expect(await beforeLinkMe.json()).toMatchObject({
      walletOnlyConnection: true,
      walletOnlyLoginAddress: external,
    });

    const expired = await managedRequest(
      app,
      "/api/auth/managed/link",
      { token: "clerk", privyToken: "expired", confirm: true },
      influenceToken,
    );
    expect(expired.status).toBe(401);
    expect(await expired.json()).toMatchObject({ code: "WALLET_REAUTH_REQUIRED" });
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(1);

    const linked = await managedRequest(
      app,
      "/api/auth/managed/link",
      { token: "clerk", privyToken: "fresh-privy", confirm: true },
      influenceToken,
    );
    expect(linked.status).toBe(200);
    expect(await linked.json()).toMatchObject({
      user: {
        id: "wallet-owner",
        walletOnlyConnection: false,
        walletOnlyLoginAddress: null,
      },
    });
    expect(await db.select().from(schema.authenticationCredentials)).toHaveLength(2);

    const afterLinkMe = await app.request("/api/auth/me", {
      headers: { Authorization: `Bearer ${influenceToken}` },
    });
    expect(afterLinkMe.status).toBe(200);
    expect(await afterLinkMe.json()).toMatchObject({
      walletOnlyConnection: false,
      walletOnlyLoginAddress: null,
    });
  });

  test("pending, locked, malformed, oversized, timed-out, and burst requests issue no session", async () => {
    let calls = 0;
    let result: ProviderVerificationResult = { status: "invalid" };
    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: clerkVerifier(async () => {
        calls += 1;
        return result;
      }),
      managedRateLimits: {
        preVerification: 4,
        postVerification: 4,
        windowMs: 60_000,
      },
    }));

    const malformed = await app.request("/api/auth/managed/exchange", {
      method: "POST",
      body: "{",
    });
    expect(malformed.status).toBe(400);
    const oversized = await app.request("/api/auth/managed/exchange", {
      method: "POST",
      headers: { "content-length": "20000" },
      body: JSON.stringify({ token: "tiny" }),
    });
    expect(oversized.status).toBe(413);
    expect(calls).toBe(0);

    result = { status: "setup_incomplete" };
    expect((await managedRequest(app, "/api/auth/managed/exchange", {
      token: "pending",
    })).status).toBe(409);
    result = { status: "locked" };
    expect((await managedRequest(app, "/api/auth/managed/exchange", {
      token: "locked",
    })).status).toBe(423);
    result = {
      status: "profile_unavailable",
    };
    expect((await managedRequest(app, "/api/auth/managed/exchange", {
      token: "timeout",
    })).status).toBe(503);

    result = { status: "invalid" };
    expect((await managedRequest(app, "/api/auth/managed/exchange", {
      token: "one-more",
    })).status).toBe(401);
    const limited = await managedRequest(app, "/api/auth/managed/exchange", {
      token: "limited",
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(calls).toBe(4);
    expect(await db.select().from(schema.users)).toHaveLength(0);
  });
});

async function assignRoles(db: DrizzleDB, walletAddress: string, roleNames: string[]): Promise<void> {
  const roles = await db
    .select({ id: schema.roles.id, name: schema.roles.name })
    .from(schema.roles)
    .where(inArray(schema.roles.name, roleNames));
  await db.insert(schema.userRoles).values(roles.map((role) => ({
    userId: testUserIdForWallet(walletAddress.toLowerCase()),
    roleId: role.id,
    grantedBy: "test",
  })));
}

function clerkVerifier(
  verify: (token: string) => Promise<ProviderVerificationResult>,
): ClerkAuthenticationProviderVerifier {
  return { provider: "clerk", verify };
}

function verifiedClerk(
  subject: string,
  normalizedEmail: string,
): ProviderVerificationResult {
  return {
    status: "verified",
    evidence: {
      provider: "clerk",
      subject,
      owner: { kind: "email", normalizedEmail },
      productWalletAddress: null,
    },
  };
}

function createAuthRoutes(db: DrizzleDB, options: Parameters<typeof createProductionAuthRoutes>[1] = {}) {
  return createProductionAuthRoutes(db, {
    verifySignupHuman: async token => createHash("sha256").update(token).digest("hex"),
    checkModerationAvailable: async () => true,
    ...options,
  });
}

async function managedRequest(
  app: Hono,
  path: string,
  body: Record<string, unknown>,
  influenceToken?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-forwarded-for": "203.0.113.10",
  };
  if (influenceToken) headers.authorization = `Bearer ${influenceToken}`;
  return app.request(path, {
    method: "POST",
    headers,
    body: JSON.stringify(path === "/api/auth/managed/create"
      ? { turnstileToken: crypto.randomUUID(), ...body }
      : body),
  });
}

async function issueProducerMcpToken(
  db: DrizzleDB,
  user: { userId: string; walletAddress: string },
): Promise<string> {
  const redirectUri = "http://127.0.0.1:49111/oauth/callback";
  const state = "test-state";
  const codeVerifier = "test-code-verifier";
  const codeChallenge = createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  const authorization = await authorizeMcpOAuth(db, {
    id: user.userId,
    walletAddress: user.walletAddress,
    displayName: "Producer CLI",
  }, {
    client_id: MCP_OAUTH_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "producer",
    selected_scope: "producer",
    resource: "http://127.0.0.1:3000/mcp",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    decision: "approve",
  });
  expect(authorization.status).toBe(200);
  const redirectTo = (authorization.body as { redirectTo: string }).redirectTo;
  const code = new URL(redirectTo).searchParams.get("code");
  expect(code).toBeTruthy();

  const token = await exchangeMcpOAuthCode(db, {
    grant_type: "authorization_code",
    client_id: MCP_OAUTH_CLIENT_ID,
    redirect_uri: redirectUri,
    resource: "http://127.0.0.1:3000/mcp",
    code: code!,
    code_verifier: codeVerifier,
  });
  expect(token.status).toBe(200);
  return (token.body as { access_token: string }).access_token;
}

// ---------------------------------------------------------------------------
// requireRole middleware
// ---------------------------------------------------------------------------

describe("requireRole middleware", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupDB();
  });

  test("blocks user without required role", async () => {
    await db.insert(schema.users)
      .values({ id: "no-role", walletAddress: "0xnorole", displayName: "No Role" });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requireRole("sysop"));
    app.get("/test", (c) => c.json({ ok: true }));

    const token = await createSessionToken("no-role", {
      roles: ["player"],
      permissions: ["join_game"],
    });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  test("allows user with matching role", async () => {
    await db.insert(schema.users)
      .values({ id: "sysop-user", walletAddress: "0xsysop", displayName: "Sysop" });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requireRole("sysop"));
    app.get("/test", (c) => c.json({ ok: true }));

    await grantTestAuthority(db, "sysop-user", ["manage_roles"], "sysop");
    const token = await createSessionToken("sysop-user", {
      roles: ["sysop"],
      permissions: ["manage_roles"],
    });
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// requireAdmin middleware (backward compatibility)
// ---------------------------------------------------------------------------

describe("requireAdmin middleware", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupDB();
  });

  test("blocks non-admin user without RBAC roles", async () => {
    await db.insert(schema.users)
      .values({
        id: "regular-user",
        walletAddress: "0xregularwallet",
        displayName: "Regular",
      });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requireAdmin());
    app.get("/admin", (c) => c.json({ ok: true }));

    const token = await createSessionToken("regular-user");
    const res = await app.request("/admin", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  test("allows admin user via RBAC permissions", async () => {
    await db.insert(schema.users)
      .values({
        id: "admin-user",
        walletAddress: TEST_ADMIN_ADDRESS,
        displayName: "Admin",
      });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requireAdmin());
    app.get("/admin", (c) => c.json({ ok: true }));

    await grantTestAuthority(db, "admin-user", ["manage_roles", "view_admin"], "sysop");
    const token = await createSessionToken("admin-user", {
      roles: ["sysop"],
      permissions: ["manage_roles", "view_admin"],
    });
    const res = await app.request("/admin", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });

  test("rejects environment wallet authority without an account grant", async () => {
    await db.insert(schema.users)
      .values({
        id: "legacy-admin",
        walletAddress: TEST_ADMIN_ADDRESS,
        displayName: "Legacy Admin",
      });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requireAdmin());
    app.get("/admin", (c) => c.json({ ok: true }));

    // Token without RBAC roles — falls back to ADMIN_ADDRESS check
    const token = await createSessionToken("legacy-admin");
    const res = await app.request("/admin", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  test("rejects uppercase environment wallet authority without an account grant", async () => {
    await db.insert(schema.users)
      .values({
        id: "admin-mixed",
        walletAddress: TEST_ADMIN_ADDRESS.toUpperCase(),
        displayName: "Admin",
      });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requireAdmin());
    app.get("/admin", (c) => c.json({ ok: true }));

    const token = await createSessionToken("admin-mixed");
    const res = await app.request("/admin", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });

  test("blocks user without wallet address", async () => {
    await db.insert(schema.users)
      .values({
        id: "email-only",
        legacyEmailHash: hashAccountEmail("nope@test.com"),
        displayName: "Email Only",
      });

    const app = new Hono<AuthEnv>();
    app.use("/*", requireAuth(db), requireAdmin());
    app.get("/admin", (c) => c.json({ ok: true }));

    const token = await createSessionToken("email-only");
    const res = await app.request("/admin", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// optionalAuth middleware
// ---------------------------------------------------------------------------

describe("optionalAuth middleware", () => {
  let db: DrizzleDB;

  beforeEach(async () => {
    db = await setupDB();
  });

  test("continues without auth header", async () => {
    const app = new Hono<AuthEnv>();
    app.use("/*", optionalAuth(db));
    app.get("/test", (c) => {
      const user = c.get("user");
      return c.json({ hasUser: !!user });
    });

    const res = await app.request("/test");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hasUser: boolean };
    expect(body.hasUser).toBe(false);
  });

  test("attaches user when valid token provided", async () => {
    await db.insert(schema.users)
      .values({
        id: "opt-user",
        walletAddress: "0xopt",
        legacyEmailHash: hashAccountEmail("optional@example.test"),
        displayName: "Optional",
      });

    const app = new Hono<AuthEnv>();
    app.use("/*", optionalAuth(db));
    app.get("/test", (c) => {
      const user = c.get("user");
      return c.json({ hasUser: !!user, user });
    });

    const token = await createSessionToken("opt-user");
    const res = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hasUser: boolean; user: AuthUser };
    expect(body.hasUser).toBe(true);
    expect(body.user).toEqual({
      id: "opt-user",
      walletAddress: "0xopt",
      displayName: "Optional",
    });
    expect(body.user).not.toHaveProperty("email");
  });

  test("continues without user for invalid token", async () => {
    const app = new Hono<AuthEnv>();
    app.use("/*", optionalAuth(db));
    app.get("/test", (c) => {
      const user = c.get("user");
      return c.json({ hasUser: !!user });
    });

    const res = await app.request("/test", {
      headers: { Authorization: "Bearer bad-token" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { hasUser: boolean };
    expect(body.hasUser).toBe(false);
  });

  test("treats a pending legal session as anonymous", async () => {
    await db.insert(schema.users).values({
      id: "pending-optional-user",
      displayName: "Pending optional",
    });
    const app = new Hono<AuthEnv>();
    app.use("/*", optionalAuth(db));
    app.get("/test", (c) => c.json({ hasUser: Boolean(c.get("user")) }));

    const token = await createSessionToken("pending-optional-user", {
      legalAcceptance: null,
    });
    const response = await app.request("/test", {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hasUser: false });
  });
});
