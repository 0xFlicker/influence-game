import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { schema, type DrizzleDB } from "../db/index.js";
import { inspectReleaseMigrationFiles } from "../db/migrate.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { hashAccountEmail } from "../lib/verified-email.js";
import { createSessionToken, verifySessionToken } from "../middleware/auth.js";
import { createAuthRoutes } from "../routes/auth.js";
import type { ClerkAuthenticationProviderVerifier } from "../services/authentication-providers.js";
import { issueInfluenceSession } from "../services/session-issuance.js";
import {
  issueWebSessionRefreshToken,
  pruneExpiredWebRefreshTokens,
  revokeWebSessionRefreshToken,
  rotateWebSessionRefreshToken,
  WEB_SESSION_REFRESH_COOKIE,
  WEB_SESSION_REFRESH_TTL_SECONDS,
} from "../services/web-session-refresh.js";
import { setupTestDB } from "./test-utils.js";

const TEST_ADMIN_ADDRESS = "0xadmin000000000000000000000000000000dead";
const TEST_DEPLOYMENT_SHA = "0123456789abcdef0123456789abcdef01234567";

beforeAll(() => {
  process.env.JWT_SECRET = "test-jwt-secret-web-refresh";
  process.env.ADMIN_ADDRESS = TEST_ADMIN_ADDRESS;
});

function extractSetCookie(res: Response, name: string): { raw: string; value: string } | null {
  const cookies = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : [res.headers.get("set-cookie")].filter((v): v is string => Boolean(v));
  const match = cookies.find((header) => header.startsWith(`${name}=`));
  if (!match) return null;
  const firstSegment = match.split(";")[0] ?? "";
  return {
    raw: match,
    value: firstSegment.slice(name.length + 1),
  };
}

function makeClerkVerifier(subject: string): ClerkAuthenticationProviderVerifier {
  return {
    provider: "clerk",
    verify: async () => ({
      status: "verified",
      evidence: {
        provider: "clerk",
        subject,
        owner: { kind: "email", normalizedEmail: "player@example.test" },
        productWalletAddress: null,
      },
    }),
  };
}

describe("web session refresh tokens", () => {
  let db: DrizzleDB;
  let nowMs: number;

  beforeEach(async () => {
    db = await setupTestDB();
    await seedRBAC(db);
    nowMs = Date.now();
  });

  test("migration 0186 passes release expand-contract policy", () => {
    const migration = path.resolve(
      import.meta.dir,
      "../../drizzle/0186_web_session_refresh_tokens.sql",
    );
    expect(inspectReleaseMigrationFiles([migration])).toEqual([]);
  });

  test("managed sign-in sets an HttpOnly refresh cookie, stores only its SHA-256 hash, and rotates on refresh", async () => {
    await db.insert(schema.users).values({
      id: "refresh-user-1",
      legacyEmailHash: hashAccountEmail("player@example.test"),
      displayName: "Refresh Player",
    });
    await db.insert(schema.authenticationCredentials).values({
      id: randomUUID(),
      userId: "refresh-user-1",
      provider: "clerk",
      providerSubject: "clerk_refresh_1",
    });
    await db.insert(schema.verifiedEmailClaims).values({
      emailHash: hashAccountEmail("player@example.test"),
      userId: "refresh-user-1",
      state: "active",
    });
    await db.insert(schema.legalAcceptances).values({
      userId: "refresh-user-1",
      termsVersion: "2026-11-12",
      privacyVersion: "2026-12-11",
      deploymentSha: TEST_DEPLOYMENT_SHA,
      source: "existing_account",
    });

    const app = new Hono();
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      clerkVerifier: makeClerkVerifier("clerk_refresh_1"),
      now: () => nowMs,
    }));

    const loginRes = await app.request("http://localhost/api/auth/managed/exchange", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "staging.thehouse.game",
      },
      body: JSON.stringify({ token: "clerk-token-1" }),
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers.get("cache-control")).toBe("private, no-store");

    const loginCookie = extractSetCookie(loginRes, WEB_SESSION_REFRESH_COOKIE);
    expect(loginCookie).not.toBeNull();
    expect(loginCookie!.value.length).toBeGreaterThanOrEqual(32);
    expect(loginCookie!.raw).toContain("HttpOnly");
    expect(loginCookie!.raw).toContain("SameSite=Lax");
    expect(loginCookie!.raw).toContain("Secure");
    expect(loginCookie!.raw).toContain("Path=/api/auth");
    expect(loginCookie!.raw).toContain(`Max-Age=${WEB_SESSION_REFRESH_TTL_SECONDS}`);

    const loginBody = (await loginRes.json()) as { token: string; user: { id: string } };
    expect(loginBody.user.id).toBe("refresh-user-1");

    const rowsAfterLogin = await db
      .select()
      .from(schema.userSessionRefreshTokens)
      .where(eq(schema.userSessionRefreshTokens.userId, "refresh-user-1"));
    expect(rowsAfterLogin).toHaveLength(1);
    expect(rowsAfterLogin[0]!.tokenHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(rowsAfterLogin[0]!.tokenHash).not.toContain(loginCookie!.value);

    // Advance 8 days (past the 7-day access JWT lifetime, well inside 90-day refresh lifetime).
    nowMs += 8 * 24 * 60 * 60 * 1000;

    const refreshRes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: {
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${loginCookie!.value}`,
        Origin: "https://staging.thehouse.game",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "staging.thehouse.game",
        "sec-fetch-site": "same-origin",
      },
    });
    expect(refreshRes.status).toBe(200);
    const rotatedCookie = extractSetCookie(refreshRes, WEB_SESSION_REFRESH_COOKIE);
    expect(rotatedCookie).not.toBeNull();
    expect(rotatedCookie!.value).not.toBe(loginCookie!.value);

    const refreshBody = (await refreshRes.json()) as { token: string; user: { id: string } };
    expect(refreshBody.user.id).toBe("refresh-user-1");
    const verified = await verifySessionToken(refreshBody.token);
    expect(verified).not.toBeNull();
    expect(verified!.userId).toBe("refresh-user-1");
    // Original interactive auth_time is preserved across rotation.
    expect(verified!.authenticatedAt).toBe(
      Math.floor((nowMs - 8 * 24 * 60 * 60 * 1000) / 1000),
    );
  });

  test("allows concurrent multi-tab reuse within the 30s grace window without clobbering the rotated cookie, and revokes the family on late replay", async () => {
    await db.insert(schema.users).values({
      id: "race-user",
      displayName: "Race Player",
    });

    const app = new Hono();
    app.route("/", createAuthRoutes(db, { now: () => nowMs }));

    const issued = await issueWebSessionRefreshToken(db, "race-user", {
      now: new Date(nowMs),
    });

    // Tab A rotates R1 -> R2.
    const tabARes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}` },
    });
    expect(tabARes.status).toBe(200);
    const cookieR2 = extractSetCookie(tabARes, WEB_SESSION_REFRESH_COOKIE);
    expect(cookieR2).not.toBeNull();

    // Tab B sends R1 10 seconds later (inside 30s concurrency grace window):
    // succeeds with a fresh JWT, does NOT overwrite R2 cookie, does NOT revoke family.
    nowMs += 10_000;
    const tabBRes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}` },
    });
    expect(tabBRes.status).toBe(200);
    expect(extractSetCookie(tabBRes, WEB_SESSION_REFRESH_COOKIE)).toBeNull();

    // R2 is still valid and rotates cleanly to R3.
    const validR2Res = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${cookieR2!.value}` },
    });
    expect(validR2Res.status).toBe(200);
    const cookieR3 = extractSetCookie(validR2Res, WEB_SESSION_REFRESH_COOKIE);
    expect(cookieR3).not.toBeNull();

    // Replay of R1 after the 30s grace window revokes the ENTIRE family (including R3!).
    nowMs += 45_000;
    const replayRes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}` },
    });
    expect(replayRes.status).toBe(401);
    expect(await replayRes.json()).toMatchObject({ code: "SESSION_REFRESH_REUSED" });

    const r3AfterReplay = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${cookieR3!.value}` },
    });
    expect(r3AfterReplay.status).toBe(401);
    expect(await r3AfterReplay.json()).toMatchObject({ code: "SESSION_REFRESH_INVALID" });
  });

  test("refreshing an older session preserves auth_time and cannot bypass DELETE /api/account re-authentication", async () => {
    await db.insert(schema.users).values({
      id: "delete-reauth-user",
      displayName: "Delete Reauth",
    });

    const app = new Hono();
    app.route("/", createAuthRoutes(db, { now: () => nowMs }));

    const loginTime = new Date(nowMs);
    const issued = await issueWebSessionRefreshToken(db, "delete-reauth-user", {
      authenticatedAt: loginTime,
      now: loginTime,
    });

    // Advance 15 minutes (> 10 minute DELETE /api/account re-auth window), then refresh.
    nowMs += 15 * 60 * 1000;
    const refreshed = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}` },
    });
    expect(refreshed.status).toBe(200);
    const { token } = (await refreshed.json()) as { token: string };

    const deleteRes = await app.request("http://localhost/api/account", {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ confirmation: "DELETE" }),
    });
    expect(deleteRes.status).toBe(403);
    expect(await deleteRes.json()).toMatchObject({ code: "REAUTH_REQUIRED" });
  });

  test("DELETE /api/account removes all refresh tokens and clears the refresh cookie", async () => {
    await db.insert(schema.users).values({
      id: "delete-cleanup-user",
      displayName: "Delete Cleanup",
    });

    const app = new Hono();
    app.route("/", createAuthRoutes(db, { now: () => nowMs }));

    const issued = await issueWebSessionRefreshToken(db, "delete-cleanup-user", {
      authenticatedAt: new Date(nowMs),
      now: new Date(nowMs),
    });
    const freshJwt = await createSessionToken("delete-cleanup-user", {
      authenticatedAt: Math.floor(nowMs / 1000),
    });

    const deleteRes = await app.request("http://localhost/api/account", {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${freshJwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ confirmation: "DELETE" }),
    });
    expect(deleteRes.status).toBe(202);
    const cleared = extractSetCookie(deleteRes, WEB_SESSION_REFRESH_COOKIE);
    expect(cleared).not.toBeNull();
    expect(cleared!.value).toBe("");

    const remaining = await db
      .select()
      .from(schema.userSessionRefreshTokens)
      .where(eq(schema.userSessionRefreshTokens.userId, "delete-cleanup-user"));
    expect(remaining).toHaveLength(0);

    const afterDeleteRefresh = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}` },
    });
    expect(afterDeleteRefresh.status).toBe(401);
  });

  test("POST /api/auth/logout revokes the refresh token family and clears the cookie", async () => {
    await db.insert(schema.users).values({
      id: "logout-user",
      displayName: "Logout Player",
    });

    const app = new Hono();
    app.route("/", createAuthRoutes(db, { now: () => nowMs }));

    const issued = await issueWebSessionRefreshToken(db, "logout-user", {
      now: new Date(nowMs),
    });

    const logoutRes = await app.request("http://localhost/api/auth/logout", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}` },
    });
    expect(logoutRes.status).toBe(200);
    expect(await logoutRes.json()).toEqual({ ok: true });
    const cleared = extractSetCookie(logoutRes, WEB_SESSION_REFRESH_COOKIE);
    expect(cleared).not.toBeNull();
    expect(cleared!.value).toBe("");

    const refreshAfterLogout = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}` },
    });
    expect(refreshAfterLogout.status).toBe(401);
  });

  test("rejects expired refresh tokens (>90 days) and cross-site refresh/logout requests", async () => {
    await db.insert(schema.users).values({
      id: "expired-refresh-user",
      displayName: "Expired Refresh",
    });

    const app = new Hono();
    app.route("/", createAuthRoutes(db, { now: () => nowMs }));

    const issued = await issueWebSessionRefreshToken(db, "expired-refresh-user", {
      now: new Date(nowMs),
    });

    const crossSiteRefresh = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: {
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}`,
        Origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(crossSiteRefresh.status).toBe(403);
    expect(await crossSiteRefresh.json()).toMatchObject({ code: "AUTH_ORIGIN_FORBIDDEN" });

    const crossSiteLogout = await app.request("http://localhost/api/auth/logout", {
      method: "POST",
      headers: {
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}`,
        Origin: "https://evil.example",
      },
    });
    expect(crossSiteLogout.status).toBe(403);

    // Advance past 90-day refresh expiry.
    nowMs += (WEB_SESSION_REFRESH_TTL_SECONDS + 60) * 1000;
    const expiredRes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}` },
    });
    expect(expiredRes.status).toBe(401);
    expect(await expiredRes.json()).toMatchObject({ code: "SESSION_REFRESH_EXPIRED" });
  });

  test("seamlessly upgrades an active pre-refresh Bearer JWT into a refresh cookie while rejecting service accounts and missing credentials", async () => {
    await db.insert(schema.users).values([
      { id: "legacy-user", displayName: "Legacy Player" },
      { id: "service-user", displayName: "Service Bot" },
    ]);
    await db.insert(schema.servicePrincipals).values({
      userId: "service-user",
      enabled: true,
    });

    const app = new Hono();
    app.route("/", createAuthRoutes(db, { now: () => nowMs }));

    const originalAuthTime = Math.floor((nowMs - 20 * 60 * 1000) / 1000);
    const legacyJwt = await createSessionToken("legacy-user", {
      authenticatedAt: originalAuthTime,
    });

    const upgradeRes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Authorization: `Bearer ${legacyJwt}` },
    });
    expect(upgradeRes.status).toBe(200);
    const cookie = extractSetCookie(upgradeRes, WEB_SESSION_REFRESH_COOKIE);
    expect(cookie).not.toBeNull();
    const body = (await upgradeRes.json()) as { token: string; user: { id: string } };
    expect(body.user.id).toBe("legacy-user");
    const upgradedSession = await verifySessionToken(body.token);
    expect(upgradedSession!.authenticatedAt).toBe(originalAuthTime);

    const serviceJwt = await createSessionToken("service-user", {
      permissions: ["schedule_free_game"],
    });
    const serviceUpgrade = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: { Authorization: `Bearer ${serviceJwt}` },
    });
    expect(serviceUpgrade.status).toBe(401);

    const missingCreds = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
    });
    expect(missingCreds.status).toBe(401);
    expect(await missingCreds.json()).toMatchObject({ code: "SESSION_REFRESH_MISSING" });
  });

  test("prunes refresh tokens expired or revoked more than 7 days ago while retaining active tokens", async () => {
    await db.insert(schema.users).values({
      id: "prune-user",
      displayName: "Prune Player",
    });

    const oldTime = new Date(nowMs - 110 * 24 * 60 * 60 * 1000);
    await issueWebSessionRefreshToken(db, "prune-user", { now: oldTime });
    await issueWebSessionRefreshToken(db, "prune-user", { now: new Date(nowMs) });

    await pruneExpiredWebRefreshTokens(db, { now: new Date(nowMs) });

    const remaining = await db
      .select()
      .from(schema.userSessionRefreshTokens)
      .where(eq(schema.userSessionRefreshTokens.userId, "prune-user"));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.expiresAt.getTime()).toBeGreaterThan(nowMs);
  });

  test("refuses to switch accounts when refresh cookie does not match expectedUserId, and supports atomic rebind revoking the stale cookie", async () => {
    await db.insert(schema.users).values([
      { id: "account-a", displayName: "Account A" },
      { id: "account-b", displayName: "Account B" },
    ]);

    const app = new Hono();
    app.route("/", createAuthRoutes(db, { now: () => nowMs }));

    const cookieA = await issueWebSessionRefreshToken(db, "account-a", {
      now: new Date(nowMs),
    });

    // Browser holds Account B's JWT, but a stale Set-Cookie from Account A
    // overwrote the refresh cookie: /api/auth/refresh MUST refuse to switch to A.
    const mismatchRes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${cookieA.refreshToken}`,
      },
      body: JSON.stringify({ expectedUserId: "account-b" }),
    });
    expect(mismatchRes.status).toBe(401);
    expect(await mismatchRes.json()).toMatchObject({
      code: "SESSION_REFRESH_ACCOUNT_MISMATCH",
    });
    const clearedMismatch = extractSetCookie(mismatchRes, WEB_SESSION_REFRESH_COOKIE);
    expect(clearedMismatch).not.toBeNull();
    expect(clearedMismatch!.value).toBe("");

    // Explicit rebind with Account B's active Bearer JWT revokes Account A's
    // stale cookie and mints a fresh cookie bound to Account B.
    const tokenB = await createSessionToken("account-b", {
      authenticatedAt: Math.floor(nowMs / 1000),
    });
    const rebindRes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tokenB}`,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${cookieA.refreshToken}`,
      },
      body: JSON.stringify({ expectedUserId: "account-b", rebind: true }),
    });
    expect(rebindRes.status).toBe(200);
    const cookieB = extractSetCookie(rebindRes, WEB_SESSION_REFRESH_COOKIE);
    expect(cookieB).not.toBeNull();
    expect(cookieB!.value).not.toBe(cookieA.refreshToken);
    expect(((await rebindRes.json()) as { user: { id: string } }).user.id).toBe("account-b");

    // Account A's revoked cookie can no longer refresh even for Account A.
    const staleARes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${cookieA.refreshToken}`,
      },
      body: JSON.stringify({ expectedUserId: "account-a" }),
    });
    expect(staleARes.status).toBe(401);

    // Account B's rebound cookie refreshes cleanly for Account B.
    const refreshBRes = await app.request("http://localhost/api/auth/refresh", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${cookieB!.value}`,
      },
      body: JSON.stringify({ expectedUserId: "account-b" }),
    });
    expect(refreshBRes.status).toBe(200);
    expect(((await refreshBRes.json()) as { user: { id: string } }).user.id).toBe("account-b");
  });

  test("rolls back token rotation atomically if session projection fails so the presented refresh token remains usable", async () => {
    await db.insert(schema.users).values({
      id: "atomic-rotation-user",
      displayName: "Atomic Player",
    });

    const issued = await issueWebSessionRefreshToken(db, "atomic-rotation-user", {
      now: new Date(nowMs),
    });

    await expect(
      rotateWebSessionRefreshToken(db, issued.refreshToken, {
        now: new Date(nowMs),
        issueSession: async () => {
          throw new Error("Simulated transient projection failure");
        },
      }),
    ).rejects.toThrow("Simulated transient projection failure");

    // Verify no replacement row was committed and replacedAt remained null.
    const rowsAfterFailure = await db
      .select()
      .from(schema.userSessionRefreshTokens)
      .where(eq(schema.userSessionRefreshTokens.userId, "atomic-rotation-user"));
    expect(rowsAfterFailure).toHaveLength(1);
    expect(rowsAfterFailure[0]!.replacedAt).toBeNull();
    expect(rowsAfterFailure[0]!.revokedAt).toBeNull();

    // Even retrying >60s later (past the 30s grace window) succeeds cleanly!
    const retry = await rotateWebSessionRefreshToken(db, issued.refreshToken, {
      now: new Date(nowMs + 60_000),
    });
    expect(retry.status).toBe("ok");
    if (retry.status === "ok") {
      expect(retry.refreshToken).not.toBeNull();
      expect(retry.session.user.id).toBe("atomic-rotation-user");
    }
  });

  test("serializes concurrent family revocation with in-flight rotation so newly inserted replacements are revoked too", async () => {
    await db.insert(schema.users).values({
      id: "concurrent-logout-user",
      displayName: "Concurrent Logout",
    });

    const issued = await issueWebSessionRefreshToken(db, "concurrent-logout-user", {
      now: new Date(nowMs),
    });

    let markProjectionEntered!: () => void;
    const projectionEntered = new Promise<void>((resolve) => {
      markProjectionEntered = resolve;
    });
    let releaseProjection!: () => void;
    const projectionReleased = new Promise<void>((resolve) => {
      releaseProjection = resolve;
    });

    const rotationPromise = rotateWebSessionRefreshToken(db, issued.refreshToken, {
      now: new Date(nowMs + 1_000),
      issueSession: async (tx, user, options) => {
        markProjectionEntered();
        await projectionReleased;
        return issueInfluenceSession(tx, user, options);
      },
    });

    // Wait until rotation holds the family lock inside its transaction, then
    // start logout revocation concurrently before R2 is inserted.
    await projectionEntered;
    const revokePromise = revokeWebSessionRefreshToken(db, issued.refreshToken, {
      now: new Date(nowMs + 2_000),
    });
    // Give revocation a tick to reach the PostgreSQL advisory lock wait.
    await new Promise((resolve) => setTimeout(resolve, 50));

    releaseProjection();
    const [rotated, revoked] = await Promise.all([rotationPromise, revokePromise]);

    expect(rotated.status).toBe("ok");
    expect(revoked).toBe(true);
    if (rotated.status !== "ok" || !rotated.refreshToken) {
      throw new Error("Expected rotated refresh token");
    }

    // Both R1 and the concurrently inserted replacement R2 MUST be revoked.
    const familyRows = await db
      .select()
      .from(schema.userSessionRefreshTokens)
      .where(eq(schema.userSessionRefreshTokens.userId, "concurrent-logout-user"));
    expect(familyRows).toHaveLength(2);
    expect(familyRows.every((row) => row.revokedAt !== null)).toBe(true);

    // Even after pruning >7 days later, R2 cannot be resurrected.
    await pruneExpiredWebRefreshTokens(db, {
      now: new Date(nowMs + 10 * 24 * 60 * 60 * 1000),
    });
    const afterPrune = await rotateWebSessionRefreshToken(db, rotated.refreshToken, {
      now: new Date(nowMs + 10 * 24 * 60 * 60 * 1000),
    });
    expect(afterPrune.status).not.toBe("ok");
  });
});
