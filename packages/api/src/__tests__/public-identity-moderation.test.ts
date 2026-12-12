import { createHash, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { schema } from "../db/index.js";
import { createSessionToken } from "../middleware/auth.js";
import {
  createDatabaseWakeController,
  DATABASE_WAKING_ERROR_CODE,
  isDeferredDatabaseWakePath,
} from "../middleware/database-wake.js";
import { createAuthRoutes } from "../routes/auth.js";
import { createAdminAccountRoutes } from "../routes/admin-accounts.js";
import { createProfileRoutes } from "../routes/profile.js";
import { createAdminRoutes } from "../routes/admin.js";
import { seedRBAC } from "../db/rbac-seed.js";
import { CURRENT_PRIVACY_VERSION, CURRENT_TERMS_VERSION } from "../services/legal-acceptance.js";
import {
  ACCOUNT_CREATION_MODERATION_UNAVAILABLE_MESSAGE,
  checkPublicIdentityModerationAvailable,
  moderatePublicIdentity,
  PROFILE_UPDATE_MODERATION_UNAVAILABLE_MESSAGE,
  PUBLIC_IDENTITY_MODERATION_REJECTED_MESSAGE,
  recordPublicIdentityModerationEvent,
} from "../services/public-identity-moderation.js";
import {
  mintSignedSignupProof,
  verifySignedSignupProof,
} from "../services/signup-admission.js";
import type { ScreeningProvider } from "../services/agent-screening-provider.js";
import { setupTestDB } from "./test-utils.js";

beforeAll(() => {
  process.env.JWT_SECRET = "test-jwt-secret-public-identity-moderation";
});

function moderationOkBody(flagged: boolean, hate = flagged): string {
  return JSON.stringify({
    id: "modr_test",
    model: "omni-moderation-latest",
    results: [
      {
        flagged,
        categories: {
          hate,
          harassment: false,
          sexual: false,
          violence: false,
          "self-harm": false,
        },
        category_scores: {
          hate: hate ? 0.98 : 0.001,
          harassment: 0.001,
          sexual: 0.001,
          violence: 0.001,
          "self-harm": 0.001,
        },
      },
    ],
  });
}

describe("public identity synchronous moderation service", () => {
  test("moderates both displayName and handle through omni-moderation-latest with zero local wordlist", async () => {
    const requests: Array<Record<string, unknown>> = [];
    const provider: ScreeningProvider = {
      invoke: async (stage, request) => {
        expect(stage).toBe("moderation");
        requests.push(request);
        const text = JSON.stringify(request.input);
        return {
          status: 200,
          body: moderationOkBody(text.includes("blocked-term")),
        };
      },
    };

    const allowed = await moderatePublicIdentity(
      { displayName: "Aria Vance", handle: "aria-vance", safetyIdentifier: "user-safety-123" },
      { provider },
    );
    expect(allowed).toEqual({ status: "allowed" });
    expect(requests[0]).toMatchObject({
      model: "omni-moderation-latest",
      input: [
        {
          type: "text",
          text: "Display name: Aria Vance\nHandle: @aria-vance\nHandle words: aria vance",
        },
      ],
    });

    const rejectedByHandle = await moderatePublicIdentity(
      { displayName: "Normal Name", handle: "blocked-term" },
      { provider },
    );
    expect(rejectedByHandle).toEqual({
      status: "rejected",
      flaggedCategories: ["hate"],
      maxCategoryScore: 0.98,
      failureReason: null,
    });

    const rejectedByDisplayName = await moderatePublicIdentity(
      { displayName: "blocked-term", handle: "normal-handle" },
      { provider },
    );
    expect(rejectedByDisplayName).toEqual({
      status: "rejected",
      flaggedCategories: ["hate"],
      maxCategoryScore: 0.98,
      failureReason: null,
    });
  });

  test("fails closed as unavailable when API key is missing, endpoint returns 5xx, network fails, or payload is malformed", async () => {
    const prevKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      expect(await moderatePublicIdentity({ displayName: "Aria", handle: "aria" })).toEqual({
        status: "unavailable",
        failureReason: "missing_api_key",
        httpStatus: null,
      });
      expect(await checkPublicIdentityModerationAvailable()).toBe(false);
    } finally {
      if (prevKey !== undefined) process.env.OPENAI_API_KEY = prevKey;
    }

    const downProvider: ScreeningProvider = {
      invoke: async () => ({ status: 503, body: '{"error":{"message":"overloaded"}}' }),
    };
    expect(await moderatePublicIdentity({ displayName: "Aria", handle: "aria" }, { provider: downProvider }))
      .toEqual({ status: "unavailable", failureReason: "http_503", httpStatus: 503 });
    expect(await checkPublicIdentityModerationAvailable({ provider: downProvider })).toBe(false);

    const networkErrorProvider: ScreeningProvider = {
      invoke: async () => {
        throw new Error("socket hang up");
      },
    };
    expect(await moderatePublicIdentity({ displayName: "Aria", handle: "aria" }, { provider: networkErrorProvider }))
      .toEqual({ status: "unavailable", failureReason: "network_error", httpStatus: null });

    const malformedProvider: ScreeningProvider = {
      invoke: async () => ({ status: 200, body: '{"unexpected":true}' }),
    };
    expect(await moderatePublicIdentity({ displayName: "Aria", handle: "aria" }, { provider: malformedProvider }))
      .toEqual({ status: "unavailable", failureReason: "malformed_output", httpStatus: 200 });

    const okProvider: ScreeningProvider = {
      invoke: async () => ({ status: 200, body: moderationOkBody(false) }),
    };
    expect(await checkPublicIdentityModerationAvailable({ provider: okProvider })).toBe(true);
  });
});

describe("PATCH /api/profile synchronous handle & displayName moderation", () => {
  test("rejects offensive displayName or handle with 422 'Please pick a different name.' without writing or queueing", async () => {
    const db = await setupTestDB();
    const userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "Anonymous",
      handle: null,
    });
    const token = await createSessionToken(userId);
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const seen: Array<{ displayName: string; handle: string }> = [];
    const app = new Hono().route("/", createProfileRoutes(db, {
      moderatePublicIdentity: async (input) => {
        seen.push({ displayName: input.displayName, handle: input.handle });
        if (input.handle.includes("offensive") || input.displayName.toLowerCase().includes("offensive")) {
          return { status: "rejected" };
        }
        return { status: "allowed" };
      },
    }));

    const badHandle = await app.request("/api/profile", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ displayName: "Friendly Name", handle: "offensive-handle" }),
    });
    expect(badHandle.status).toBe(422);
    expect(await badHandle.json()).toEqual({
      code: "IDENTITY_MODERATION_REJECTED",
      error: PUBLIC_IDENTITY_MODERATION_REJECTED_MESSAGE,
    });

    const badDisplay = await app.request("/api/profile", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ displayName: "Offensive Name", handle: "friendly-handle" }),
    });
    expect(badDisplay.status).toBe(422);
    expect(await badDisplay.json()).toEqual({
      code: "IDENTITY_MODERATION_REJECTED",
      error: PUBLIC_IDENTITY_MODERATION_REJECTED_MESSAGE,
    });

    const [unchanged] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
    expect(unchanged!.handle).toBeNull();
    expect(unchanged!.displayName).toBe("Anonymous");
    expect(await db.select().from(schema.agentModerationReviews)).toHaveLength(0);

    // Clean name + handle passes and saves
    const ok = await app.request("/api/profile", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ displayName: "Aria Vance", handle: "aria-vance" }),
    });
    expect(ok.status).toBe(200);
    expect(seen).toHaveLength(3);

    // Re-submitting identical unchanged displayName + handle skips moderation
    const noop = await app.request("/api/profile", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ displayName: "Aria Vance", handle: "aria-vance" }),
    });
    expect(noop.status).toBe(200);
    expect(seen).toHaveLength(3);
  });

  test("fails closed with 503 when moderation endpoint is down during onboarding and profile edits", async () => {
    const db = await setupTestDB();
    const newUserId = randomUUID();
    const existingUserId = randomUUID();
    await db.insert(schema.users).values([
      { id: newUserId, displayName: "Anonymous", handle: null },
      { id: existingUserId, displayName: "Existing Name", handle: "existing-handle" },
    ]);
    const app = new Hono().route("/", createProfileRoutes(db, {
      moderatePublicIdentity: async () => ({ status: "unavailable" }),
    }));

    const newUserToken = await createSessionToken(newUserId);
    const onboardingRes = await app.request("/api/profile", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${newUserToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "New Player", handle: "new-player" }),
    });
    expect(onboardingRes.status).toBe(503);
    expect(await onboardingRes.json()).toEqual({
      code: "MODERATION_UNAVAILABLE",
      error: ACCOUNT_CREATION_MODERATION_UNAVAILABLE_MESSAGE,
      retryable: true,
    });

    const existingToken = await createSessionToken(existingUserId);
    const editRes = await app.request("/api/profile", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${existingToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ displayName: "Renamed Player", handle: "renamed-player" }),
    });
    expect(editRes.status).toBe(503);
    expect(await editRes.json()).toEqual({
      code: "MODERATION_UNAVAILABLE",
      error: PROFILE_UPDATE_MODERATION_UNAVAILABLE_MESSAGE,
      retryable: true,
    });

    const [stillNull] = await db.select().from(schema.users).where(eq(schema.users.id, newUserId));
    expect(stillNull!.handle).toBeNull();
    const [stillOld] = await db.select().from(schema.users).where(eq(schema.users.id, existingUserId));
    expect(stillOld!.handle).toBe("existing-handle");
  });
});

describe("signup moderation availability gate & ASAP DB warming after bot check", () => {
  const legal = {
    acceptTerms: true,
    termsVersion: CURRENT_TERMS_VERSION,
    privacyVersion: CURRENT_PRIVACY_VERSION,
    deploymentSha: "b".repeat(40),
  };

  test("blocks new signups with 503 MODERATION_UNAVAILABLE across Clerk, Privy, and Farcaster when moderation is down, without burning human proof or blocking existing sign-ins", async () => {
    const db = await setupTestDB();
    let moderationUp = false;
    const app = new Hono().route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      isInviteRequired: async () => false,
      checkModerationAvailable: async () => moderationUp,
      verifySignupHuman: async (token) => createHash("sha256").update(token).digest("hex"),
      clerkVerifier: {
        provider: "clerk",
        verify: async (subject) => ({
          status: "verified",
          evidence: {
            provider: "clerk",
            subject,
            owner: { kind: "email", normalizedEmail: `${subject}@example.test` },
            productWalletAddress: null,
          },
        }),
      },
      verifyPrivyToken: async (token) => `did:privy:${token}`,
      getPrivyUser: async (id) => ({
        id,
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [{
          type: "email",
          address: `${id.replace(/[^a-z0-9]/gi, "")}@example.test`,
          verifiedAt: new Date(),
          firstVerifiedAt: new Date(),
          latestVerifiedAt: new Date(),
        }],
      }),
      farcasterAuthDomain: "thehouse.test",
      farcasterVerifier: {
        provider: "farcaster",
        verify: async (subject) => ({
          status: "verified",
          evidence: {
            provider: "farcaster",
            subject,
            owner: { kind: "farcaster", fid: Number(subject) },
            productWalletAddress: null,
          },
        }),
      },
    }));

    // Create one existing Farcaster account while moderation is up
    moderationUp = true;
    expect((await app.request("/api/auth/farcaster/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "100", turnstileToken: "initial-proof" }),
    })).status).toBe(200);

    // Take moderation endpoint down
    moderationUp = false;
    const clerkFail = await app.request("/api/auth/managed/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "clerk-blocked", turnstileToken: "reusable-proof-1", ...legal }),
    });
    expect(clerkFail.status).toBe(503);
    expect(await clerkFail.json()).toMatchObject({
      code: "MODERATION_UNAVAILABLE",
      error: ACCOUNT_CREATION_MODERATION_UNAVAILABLE_MESSAGE,
    });

    const privyFail = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "privy-blocked", intent: "create_account", turnstileToken: "reusable-proof-2", ...legal }),
    });
    expect(privyFail.status).toBe(503);
    expect(await privyFail.json()).toMatchObject({ code: "MODERATION_UNAVAILABLE" });

    const farcasterFail = await app.request("/api/auth/farcaster/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "200", turnstileToken: "reusable-proof-3" }),
    });
    expect(farcasterFail.status).toBe(503);
    expect(await farcasterFail.json()).toMatchObject({ code: "MODERATION_UNAVAILABLE" });

    // Existing Farcaster user can still sign in while moderation is down
    const existingSignIn = await app.request("/api/auth/farcaster/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "100" }),
    });
    expect(existingSignIn.status).toBe(200);

    // Once moderation returns, the unconsumed proof succeeds cleanly
    moderationUp = true;
    const clerkRetry = await app.request("/api/auth/managed/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "clerk-blocked", turnstileToken: "reusable-proof-1", ...legal }),
    });
    expect(clerkRetry.status).toBe(200);
  });

  test("POST /api/auth/signup-warm wakes DB immediately after valid Turnstile, mints single-use proof, and rejects invalid/forged tokens without waking DB", async () => {
    const db = await setupTestDB();
    let wakeCalls = 0;
    let siteverifyCalls = 0;
    const wake = createDatabaseWakeController(db, {
      enabled: true,
      waitForReady: async () => {
        wakeCalls += 1;
      },
    });
    const app = new Hono();
    app.use("*", wake.middleware);
    app.route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      isInviteRequired: async () => false,
      checkModerationAvailable: async () => true,
      ensureDatabaseReady: wake.ensureReady,
      onDatabaseWakeFailure: wake.invalidate,
      getDatabaseWakeStatus: wake.status,
      verifySignupHuman: async (token) => {
        siteverifyCalls += 1;
        if (token !== "valid-turnstile-token") {
          const { SignupAdmissionError } = await import("../services/signup-admission.js");
          throw new SignupAdmissionError("SIGNUP_VERIFICATION_REQUIRED", "Complete a fresh human verification.", 403);
        }
        return createHash("sha256").update(token).digest("hex");
      },
      clerkVerifier: {
        provider: "clerk",
        verify: async (subject) => ({
          status: "verified",
          evidence: {
            provider: "clerk",
            subject,
            owner: { kind: "email", normalizedEmail: `${subject}@example.test` },
            productWalletAddress: null,
          },
        }),
      },
    }));

    expect(isDeferredDatabaseWakePath("/api/auth/signup-warm", null, "POST")).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/auth/managed/create", null, "POST")).toBe(true);

    // Invalid Turnstile token does NOT wake Aurora
    const badWarm = await app.request("/api/auth/signup-warm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnstileToken: "bad-token" }),
    });
    expect(badWarm.status).toBe(403);
    expect(wakeCalls).toBe(0);

    // Valid Turnstile token verifies once, immediately triggers background DB wake, and mints signed proof
    const okWarm = await app.request("/api/auth/signup-warm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnstileToken: "valid-turnstile-token" }),
    });
    expect(okWarm.status).toBe(200);
    const warmBody = await okWarm.json() as { verified: boolean; signupProof: string; db: string };
    expect(warmBody.verified).toBe(true);
    expect(warmBody.db).toBe("waking");
    expect(warmBody.signupProof.startsWith("hsp1.")).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(wakeCalls).toBe(1);
    expect(siteverifyCalls).toBe(2);

    // Account creation accepts signed proof WITHOUT calling Turnstile siteverify again
    const created = await app.request("/api/auth/managed/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "warm-clerk-user-1", turnstileToken: warmBody.signupProof, ...legal }),
    });
    expect(created.status).toBe(200);
    expect(siteverifyCalls).toBe(2);

    // Replay of the same signed proof is rejected by single-use signup_human_proofs
    const replayed = await app.request("/api/auth/managed/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "warm-clerk-user-2", turnstileToken: warmBody.signupProof, ...legal }),
    });
    expect(replayed.status).toBe(403);
    expect(await replayed.json()).toMatchObject({ code: "SIGNUP_VERIFICATION_REQUIRED" });

    // Forged & expired hsp1 proofs fail closed immediately without calling siteverify
    expect(() => verifySignedSignupProof("hsp1.forged.9999999999999.bad")).toThrow();
    const expiredProof = mintSignedSignupProof(createHash("sha256").update("expired").digest("hex"), Date.now() - 10 * 60_000);
    expect(() => verifySignedSignupProof(expiredProof)).toThrow();
    expect(DATABASE_WAKING_ERROR_CODE).toBe("database_waking");
  });

  test("bounds hsp1 proof replays, skips moderation for already-bound Privy/Farcaster credentials, and rate-limits Privy and Farcaster routes", async () => {
    const db = await setupTestDB();
    let moderationChecks = 0;
    let wakeCalls = 0;
    const app = new Hono().route("/", createAuthRoutes(db, {
      managedAuthMode: "full",
      isInviteRequired: async () => false,
      checkModerationAvailable: async () => {
        moderationChecks += 1;
        return true;
      },
      ensureDatabaseReady: async () => {
        wakeCalls += 1;
        return "warm";
      },
      verifySignupHuman: async (token) => createHash("sha256").update(token).digest("hex"),
      verifyPrivyToken: async (token) => `did:privy:${token}`,
      getPrivyUser: async (id) => ({
        id,
        createdAt: new Date(),
        isGuest: false,
        customMetadata: {},
        linkedAccounts: [{
          type: "email",
          address: `${id.replace(/[^a-z0-9]/gi, "")}@example.test`,
          verifiedAt: new Date(),
          firstVerifiedAt: new Date(),
          latestVerifiedAt: new Date(),
        }],
      }),
      farcasterAuthDomain: "thehouse.test",
      farcasterVerifier: {
        provider: "farcaster",
        verify: async (subject) => ({
          status: "verified",
          evidence: {
            provider: "farcaster",
            subject,
            owner: { kind: "farcaster", fid: Number(subject) },
            productWalletAddress: null,
          },
        }),
      },
      managedRateLimits: {
        preVerification: 25,
        postVerification: 6,
        windowMs: 60_000,
      },
    }));

    // Seed one existing Privy account and one existing Farcaster account
    expect((await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.1" },
      body: JSON.stringify({ token: "existing-privy", intent: "create_account", turnstileToken: "seed-privy", ...legal }),
    })).status).toBe(200);
    expect((await app.request("/api/auth/farcaster/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.2" },
      body: JSON.stringify({ token: "777", turnstileToken: "seed-farcaster" }),
    })).status).toBe(200);
    expect(moderationChecks).toBe(2);

    // Mint one hsp1 proof via signup-warm; replaying hsp1 directly to signup-warm fails closed without DB wake
    const warmRes = await app.request("/api/auth/signup-warm", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.3" },
      body: JSON.stringify({ turnstileToken: "fresh-turnstile-token" }),
    });
    expect(warmRes.status).toBe(200);
    const { signupProof } = await warmRes.json() as { signupProof: string };

    const wakeBeforeWarmReplay = wakeCalls;
    const warmReplay = await app.request("/api/auth/signup-warm", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.3" },
      body: JSON.stringify({ turnstileToken: signupProof }),
    });
    expect(warmReplay.status).toBe(403);
    expect(wakeCalls).toBe(wakeBeforeWarmReplay);

    // Replaying hsp1 with already-bound Privy/Farcaster credentials skips checkModerationAvailable() completely
    const modChecksBeforeExisting = moderationChecks;
    const privyExisting = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.4" },
      body: JSON.stringify({ token: "existing-privy", intent: "create_account", turnstileToken: signupProof, ...legal }),
    });
    expect(privyExisting.status).toBe(409);

    const farcasterExisting = await app.request("/api/auth/farcaster/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.5" },
      body: JSON.stringify({ token: "777", turnstileToken: signupProof }),
    });
    expect(farcasterExisting.status).toBe(200);
    expect(moderationChecks).toBe(modChecksBeforeExisting);

    // Presenting the same hsp1 proof past the bounded presentation cap (6) fails closed BEFORE DB wake or moderation
    for (let i = 0; i < 4; i += 1) {
      const res = await app.request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": `10.0.1.${i}` },
        body: JSON.stringify({ token: "existing-privy", intent: "create_account", turnstileToken: signupProof, ...legal }),
      });
      expect(res.status).toBe(409);
    }
    const wakeBeforeExhausted = wakeCalls;
    const modBeforeExhausted = moderationChecks;
    const exhaustedProofRes = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.1.99" },
      body: JSON.stringify({ token: "brand-new-privy", intent: "create_account", turnstileToken: signupProof, ...legal }),
    });
    expect(exhaustedProofRes.status).toBe(403);
    expect(await exhaustedProofRes.json()).toMatchObject({ code: "SIGNUP_VERIFICATION_REQUIRED" });
    expect(wakeCalls).toBe(wakeBeforeExhausted);
    expect(moderationChecks).toBe(modBeforeExhausted);

    // Subject rate limiting applies to Farcaster and Privy routes (postVerification = 6)
    const farcasterStatuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await app.request("/api/auth/farcaster/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": `10.0.2.${i}` },
        body: JSON.stringify({ token: "777" }),
      });
      farcasterStatuses.push(res.status);
    }
    expect(farcasterStatuses).toContain(429);

    const privyLimited = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.2.99" },
      body: JSON.stringify({ token: "existing-privy", intent: "sign_in" }),
    });
    expect(privyLimited.status).toBe(429);
    expect(Number(privyLimited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(await privyLimited.json()).toMatchObject({ code: "AUTH_RATE_LIMITED" });
  });
});

describe("admin visibility (name moderation audit log) & admin handle editing", () => {
  test("persists rejected and unavailable events for admin inspection and allows admins to replace a user handle without banning", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const adminId = randomUUID();
    const sysopId = randomUUID();
    const playerId = randomUUID();
    const otherPlayerId = randomUUID();
    const [adminRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "admin"));
    const [sysopRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "sysop"));

    await db.insert(schema.users).values([
      { id: adminId, displayName: "Admin Mod", handle: "admin-mod" },
      { id: sysopId, displayName: "Sysop Boss", handle: "sysop-boss" },
      { id: playerId, displayName: "Anonymous", handle: null },
      { id: otherPlayerId, displayName: "Taken Player", handle: "taken-handle" },
    ]);
    await db.insert(schema.userRoles).values([
      { userId: adminId, roleId: adminRole!.id },
      { userId: sysopId, roleId: sysopRole!.id },
    ]);

    const [playerRow] = await db.select().from(schema.users).where(eq(schema.users.id, playerId));
    const [sysopRow] = await db.select().from(schema.users).where(eq(schema.users.id, sysopId));

    const adminToken = await createSessionToken(adminId);
    const playerToken = await createSessionToken(playerId);
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" };
    const playerHeaders = { Authorization: `Bearer ${playerToken}`, "Content-Type": "application/json" };

    const app = new Hono()
      .route("/", createProfileRoutes(db, {
        moderatePublicIdentity: async (input) => {
          if (input.handle.includes("crazy-bad")) {
            return {
              status: "rejected",
              flaggedCategories: ["hate", "harassment"],
              maxCategoryScore: 0.94,
              failureReason: null,
            };
          }
          if (input.handle.includes("outage")) {
            return { status: "unavailable", failureReason: "http_503", httpStatus: 503 };
          }
          return { status: "allowed" };
        },
      }))
      .route("/", createAdminRoutes(db))
      .route("/", createAdminAccountRoutes(db));

    // Player attempts a rejected name/handle and an outage attempt
    expect((await app.request("/api/profile", {
      method: "PATCH",
      headers: playerHeaders,
      body: JSON.stringify({ displayName: "Crazy Name", handle: "crazy-bad" }),
    })).status).toBe(422);

    expect((await app.request("/api/profile", {
      method: "PATCH",
      headers: playerHeaders,
      body: JSON.stringify({ displayName: "Outage Name", handle: "outage-test" }),
    })).status).toBe(503);

    // Non-admin cannot read admin moderation log
    expect((await app.request("/api/admin/identity-moderation-events", { headers: playerHeaders })).status).toBe(403);

    // Admin sees both events newest-first and can filter by outcome
    const allRes = await app.request("/api/admin/identity-moderation-events", { headers: adminHeaders });
    expect(allRes.status).toBe(200);
    const allBody = await allRes.json() as {
      items: Array<{
        surface: string;
        outcome: string;
        attemptedDisplayName: string | null;
        attemptedHandle: string | null;
        flaggedCategories: string[];
        maxCategoryScore: number | null;
        failureReason: string | null;
        userPublicId: string | null;
      }>;
      nextOffset: number | null;
    };
    expect(allBody.items).toHaveLength(2);
    expect(allBody.items[0]).toMatchObject({
      surface: "onboarding",
      outcome: "unavailable",
      attemptedHandle: "outage-test",
      failureReason: "http_503",
      userPublicId: playerRow!.publicId,
    });
    expect(allBody.items[1]).toMatchObject({
      surface: "onboarding",
      outcome: "rejected",
      attemptedDisplayName: "Crazy Name",
      attemptedHandle: "crazy-bad",
      flaggedCategories: ["hate", "harassment"],
      userPublicId: playerRow!.publicId,
    });

    const rejectedOnly = await app.request("/api/admin/identity-moderation-events?outcome=rejected", { headers: adminHeaders });
    expect(rejectedOnly.status).toBe(200);
    expect((await rejectedOnly.json() as { items: unknown[] }).items).toHaveLength(1);
    expect((await app.request("/api/admin/identity-moderation-events?outcome=bogus", { headers: adminHeaders })).status).toBe(400);

    // Per-account admin view includes blocked attempts and edit permission
    const detailRes = await app.request(`/api/admin/accounts/${playerRow!.publicId}`, { headers: adminHeaders });
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.json() as {
      canEditPublicIdentity: boolean;
      identityModerationEvents: Array<{ attemptedHandle: string | null }>;
    };
    expect(detail.canEditPublicIdentity).toBe(true);
    expect(detail.identityModerationEvents).toHaveLength(2);

    // Admin cannot edit a sysop's handle
    const protectedRes = await app.request(`/api/admin/accounts/${sysopRow!.publicId}/public-identity`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ displayName: "Renamed", handle: "renamed-sysop" }),
    });
    expect(protectedRes.status).toBe(403);

    // Handle collision returns 409 HANDLE_TAKEN with suggestion
    const collisionRes = await app.request(`/api/admin/accounts/${playerRow!.publicId}/public-identity`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ displayName: "House Guest", handle: "taken-handle" }),
    });
    expect(collisionRes.status).toBe(409);
    expect(await collisionRes.json()).toMatchObject({ code: "HANDLE_TAKEN", suggestion: expect.any(String) });

    // Admin replaces player's display name and handle cleanly without banning
    const updateRes = await app.request(`/api/admin/accounts/${playerRow!.publicId}/public-identity`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ displayName: "Player One", handle: "player-one" }),
    });
    expect(updateRes.status).toBe(200);
    expect(await updateRes.json()).toEqual({ displayName: "Player One", handle: "player-one" });

    const [updated] = await db.select().from(schema.users).where(eq(schema.users.id, playerId));
    expect(updated!.displayName).toBe("Player One");
    expect(updated!.handle).toBe("player-one");
    expect(updated!.bannedAt).toBeNull();
  });

  test("bounds repeated identity-moderation checks and audit writes via per-account rate limiting, coalescing, and retention caps", async () => {
    const db = await setupTestDB();
    const userId = randomUUID();
    await db.insert(schema.users).values({
      id: userId,
      displayName: "Anonymous",
      handle: null,
    });
    const token = await createSessionToken(userId);
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    let providerCalls = 0;
    const app = new Hono().route("/", createProfileRoutes(db, {
      moderationRateLimit: { limit: 2, windowMs: 60_000 },
      moderatePublicIdentity: async () => {
        providerCalls += 1;
        return {
          status: "rejected",
          flaggedCategories: ["hate"],
          maxCategoryScore: 0.95,
          failureReason: null,
        };
      },
    }));

    // Two concurrent identical rejected attempts coalesce into a single audit row
    const [first, second] = await Promise.all([
      app.request("/api/profile", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ displayName: "Blocked Name", handle: "blocked-handle" }),
      }),
      app.request("/api/profile", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ displayName: "Blocked Name", handle: "blocked-handle" }),
      }),
    ]);
    expect(first.status).toBe(422);
    expect(second.status).toBe(422);
    expect(providerCalls).toBe(2);

    const afterBurst = await db.select().from(schema.publicIdentityModerationEvents);
    expect(afterBurst).toHaveLength(1);
    expect(afterBurst[0]).toMatchObject({
      userId,
      outcome: "rejected",
      attemptedDisplayName: "Blocked Name",
      attemptedHandle: "blocked-handle",
    });

    // Third attempt within window is rejected with 429 before calling moderation or writing audit rows
    const third = await app.request("/api/profile", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ displayName: "Another Blocked", handle: "another-blocked" }),
    });
    expect(third.status).toBe(429);
    expect(Number(third.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(await third.json()).toMatchObject({ code: "PROFILE_UPDATE_RATE_LIMITED" });
    expect(providerCalls).toBe(2);
    expect(await db.select().from(schema.publicIdentityModerationEvents)).toHaveLength(1);

    // Repeated concurrent outage events for the same surface/reason coalesce into 1 row
    const baseMs = Date.now() + 120_000;
    const outageResults = await Promise.all([
      recordPublicIdentityModerationEvent(db, {
        userId: null,
        surface: "signup_gate",
        outcome: "unavailable",
        failureReason: "http_503",
        httpStatus: 503,
      }, { nowMs: baseMs }),
      recordPublicIdentityModerationEvent(db, {
        userId: null,
        surface: "signup_gate",
        outcome: "unavailable",
        failureReason: "http_503",
        httpStatus: 503,
      }, { nowMs: baseMs + 1_000 }),
    ]);
    expect(outageResults.filter((r) => r.recorded)).toHaveLength(1);

    // Retention cap trims overflow so table size stays bounded
    await recordPublicIdentityModerationEvent(db, {
      userId,
      surface: "profile_edit",
      outcome: "rejected",
      attemptedDisplayName: "Third Name",
      attemptedHandle: "third-handle",
    }, { nowMs: baseMs + 2_000, maxRetainedRows: 2 });
    await recordPublicIdentityModerationEvent(db, {
      userId,
      surface: "profile_edit",
      outcome: "rejected",
      attemptedDisplayName: "Fourth Name",
      attemptedHandle: "fourth-handle",
    }, { nowMs: baseMs + 3_000, maxRetainedRows: 2 });

    const retained = await db.select().from(schema.publicIdentityModerationEvents);
    expect(retained).toHaveLength(2);
    expect(retained.map((r) => r.attemptedHandle).sort()).toEqual(["fourth-handle", "third-handle"]);
  });
});
