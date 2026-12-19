import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { isTransientDatabaseWakeError, schema, type DrizzleDB } from "../db/index.js";
import { setupTestDB } from "./test-utils.js";
import { seedRBAC } from "../db/rbac-seed.js";
import {
  createInMemoryCloudAuthStateTransport,
  setCloudAuthStateTransportForTests,
} from "../lib/aws-dynamodb-auth-state.js";
import {
  backfillCloudAuthStateFromDb,
  recordOwnerLearningPendingOfferInCloud,
  syncUserAuthSnapshotToCloud,
} from "../services/auth-state-sync.js";
import { createSessionToken } from "../middleware/auth.js";
import {
  createDatabaseWakeController,
  DATABASE_STATE_HEADER,
  databaseWakingResponse,
  isDeferredDatabaseWakePath,
} from "../middleware/database-wake.js";
import { createAuthRoutes } from "../routes/auth.js";
import { createMcpOAuthRoutes } from "../routes/mcp-oauth.js";
import { createMcpRoutes } from "../routes/mcp.js";
import {
  CURRENT_PRIVACY_VERSION,
  CURRENT_TERMS_VERSION,
  recordCurrentLegalAcceptance,
} from "../services/legal-acceptance.js";
import {
  issueCloudWebSessionRefreshToken,
  issueWebSessionRefreshToken,
  WEB_SESSION_REFRESH_COOKIE,
} from "../services/web-session-refresh.js";
import {
  authorizeMcpOAuth,
  exchangeMcpOAuthCode,
  MCP_OAUTH_AUDIENCE,
  MCP_OAUTH_CLIENT_ID,
  MCP_OAUTH_PURPOSE,
  registerMcpOAuthClient,
} from "../services/mcp-oauth.js";
import { banAccountInTransaction, unbanAccountInTransaction } from "../services/account-bans.js";
import { deleteAccount } from "../services/account-deletion.js";

const TEST_ORIGIN = "http://127.0.0.1:3000";
const TEST_RESOURCE = `${TEST_ORIGIN}/mcp`;
const TEST_DEPLOY_SHA = "a".repeat(40);

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function extractRefreshCookie(res: Response): string | null {
  const header = res.headers.get("set-cookie");
  if (!header) return null;
  const match = header.match(new RegExp(`${WEB_SESSION_REFRESH_COOKIE}=([^;]+)`));
  return match?.[1] ?? null;
}

function makeUnreachableDb(): DrizzleDB {
  const fail = () => {
    throw new Error("PostgreSQL must NOT be touched during zero-wake DynamoDB auth");
  };
  return new Proxy({} as DrizzleDB, {
    get(_target, prop) {
      if (prop === "then") return undefined;
      return fail;
    },
  });
}

describe("zero-wake DynamoDB auth state (unit & HTTP routes)", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [
      "JWT_SECRET",
      "PUBLIC_URL",
      "WEB_BASE_URL",
      "MCP_OAUTH_RESOURCE_URI",
      "INFLUENCE_MCP_INTROSPECTION_SECRET",
    ]) {
      savedEnv[key] = process.env[key];
    }
    process.env.JWT_SECRET = "test-cloud-auth-secret-minimum-32-chars!!";
    process.env.PUBLIC_URL = TEST_ORIGIN;
    process.env.WEB_BASE_URL = TEST_ORIGIN;
    process.env.MCP_OAUTH_RESOURCE_URI = TEST_RESOURCE;
    process.env.INFLUENCE_MCP_INTROSPECTION_SECRET = "introspect-secret-test-value";
  });

  afterEach(() => {
    setCloudAuthStateTransportForTests(null);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function buildZeroDbApp(options: {
    nowMs?: () => number;
    onEnsureReady?: () => Promise<"warm" | "woken">;
    db?: DrizzleDB;
  } = {}) {
    const db = options.db ?? makeUnreachableDb();
    let ensureReadyCalls = 0;
    const ensureReady = async (): Promise<"warm" | "woken"> => {
      ensureReadyCalls += 1;
      if (options.onEnsureReady) return options.onEnsureReady();
      return "woken";
    };

    const wakeController = createDatabaseWakeController(
      db,
      { enabled: true, now: options.nowMs },
    );

    const app = new Hono();
    app.onError((error, c) => {
      if (isTransientDatabaseWakeError(error)) {
        return databaseWakingResponse(c, error);
      }
      throw error;
    });
    app.use("*", wakeController.middleware);
    app.route("/", createAuthRoutes(db, {
      ensureDatabaseReady: ensureReady,
      now: options.nowMs,
    }));
    app.route("/", createMcpOAuthRoutes(db, () => undefined, {
      ensureDatabaseReady: ensureReady,
    }));
    app.route("/", createMcpRoutes(db, {
      auditLogger: () => undefined,
      ensureDatabaseReady: ensureReady,
    }));

    return {
      app,
      getEnsureReadyCalls: () => ensureReadyCalls,
    };
  }

  test("defers auth and MCP routes in database-wake middleware when cloud auth state is active", () => {
    const transport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(transport);

    expect(isDeferredDatabaseWakePath("/api/auth/me", null, "GET", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/auth/refresh", null, "POST", false)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/auth/logout", null, "POST", false)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/oauth/mcp/register", null, "POST", false)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/oauth/mcp/authorize", null, "POST", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/oauth/mcp/token", null, "POST", false)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/oauth/mcp/revoke", null, "POST", false)).toBe(true);
    expect(isDeferredDatabaseWakePath("/api/oauth/mcp/introspect", null, "POST", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/mcp", null, "POST", true)).toBe(true);
    expect(isDeferredDatabaseWakePath("/mcp", null, "GET", true)).toBe(true);
  });

  test("full MCP OAuth + /mcp handshake + static tools + refresh + reuse kill + revoke execute with 0 DB queries", async () => {
    let nowMs = Date.now();
    const transport = createInMemoryCloudAuthStateTransport({ nowMs: () => nowMs });
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(nowMs);

    const userId = "user-zero-wake-mcp";
    await transport.putUserSnapshot({
      userId,
      publicId: randomUUID(),
      handle: "zerowake",
      walletAddress: null,
      displayName: "Zero Wake",
      createdAt: new Date(nowMs).toISOString(),
      deletedAt: null,
      bannedAt: null,
      isServicePrincipal: false,
      servicePrincipalEnabled: false,
      roles: ["producer"],
      permissions: ["manage_game_assets"],
      legalAcceptance: {
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
        acceptedAt: new Date(nowMs).toISOString(),
      },
      loginMethods: { privy: false, emailPassword: true, farcaster: false },
      revokedBeforeMs: 0,
      updatedAtMs: nowMs,
    }, Math.floor(nowMs / 1000) + 86_400);

    const sessionJwt = await createSessionToken(userId, {
      roles: ["producer"],
      permissions: ["manage_game_assets"],
    });
    const { app, getEnsureReadyCalls } = buildZeroDbApp({ nowMs: () => nowMs });

    // 1. Dynamic client registration (0 DB)
    const regRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Zero Wake Client",
        redirect_uris: ["http://127.0.0.1:45678/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: "agents:read games:read producer",
      }),
    });
    expect(regRes.status).toBe(201);
    expect(regRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const regBody = await regRes.json() as { client_id: string };

    // 2. OAuth authorize inspect + approve (0 DB)
    const verifier = "verifier-secret-value-at-least-43-characters-long-123456";
    const challenge = pkceChallenge(verifier);
    const baseAuthReq = {
      response_type: "code",
      client_id: regBody.client_id,
      redirect_uri: "http://127.0.0.1:45678/callback",
      resource: TEST_RESOURCE,
      scope: "agents:read games:read producer",
      state: "state-abc",
      code_challenge: challenge,
      code_challenge_method: "S256",
    };

    const inspectRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionJwt}`,
      },
      body: JSON.stringify({ ...baseAuthReq, decision: "inspect" }),
    });
    expect(inspectRes.status).toBe(200);
    expect(inspectRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const inspectBody = await inspectRes.json() as { hasProducerRole: boolean };
    expect(inspectBody.hasProducerRole).toBe(true);

    const approveRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionJwt}`,
      },
      body: JSON.stringify({
        ...baseAuthReq,
        decision: "approve",
        selected_scope: "agents:read games:read producer",
      }),
    });
    expect(approveRes.status).toBe(200);
    const approveBody = await approveRes.json() as { redirectTo: string };
    const authCode = new URL(approveBody.redirectTo).searchParams.get("code");
    expect(authCode).toBeTruthy();

    // 3. Exchange authorization code (0 DB)
    const tokenRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: baseAuthReq.redirect_uri,
        resource: TEST_RESOURCE,
        client_id: regBody.client_id,
        code_verifier: verifier,
      }),
    });
    expect(tokenRes.status).toBe(200);
    expect(tokenRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const tokenBody = await tokenRes.json() as { access_token: string; refresh_token: string };
    expect(tokenBody.access_token).toBeTruthy();
    expect(tokenBody.refresh_token).toBeTruthy();

    // Replaying used auth code fails at 0 DB
    const replayCodeRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: baseAuthReq.redirect_uri,
        resource: TEST_RESOURCE,
        client_id: regBody.client_id,
        code_verifier: verifier,
      }),
    });
    expect(replayCodeRes.status).toBe(400);

    // 4. MCP initialize, tools/list, get_rules, list_agent_voices (all 0 DB!)
    const mcpCall = (body: Record<string, unknown>, bearer = tokenBody.access_token) =>
      app.request(`${TEST_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
      });

    const initRes = await mcpCall({
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const listToolsRes = await mcpCall({ method: "tools/list" });
    expect(listToolsRes.status).toBe(200);
    const listToolsBody = await listToolsRes.json() as { result: { tools: Array<{ name: string }> } };
    expect(listToolsBody.result.tools.some((t) => t.name === "get_rules")).toBe(true);
    expect(listToolsBody.result.tools.some((t) => t.name === "read_producer_game_analysis")).toBe(true);

    const rulesRes = await mcpCall({
      method: "tools/call",
      params: { name: "get_rules", arguments: { gameKind: "influence" } },
    });
    expect(rulesRes.status).toBe(200);
    expect(rulesRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const voicesRes = await mcpCall({
      method: "tools/call",
      params: { name: "list_agent_voices", arguments: {} },
    });
    expect(voicesRes.status).toBe(200);

    // 5. Introspect active token (0 DB)
    const introspectRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/introspect`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.INFLUENCE_MCP_INTROSPECTION_SECRET}`,
      },
      body: JSON.stringify({ token: tokenBody.access_token }),
    });
    expect(introspectRes.status).toBe(200);
    expect((await introspectRes.json() as { active: boolean }).active).toBe(true);

    // 6. Refresh token rotation (0 DB)
    const refreshRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: tokenBody.refresh_token,
        client_id: regBody.client_id,
      }),
    });
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const refreshedBody = await refreshRes.json() as { access_token: string; refresh_token: string };
    expect(refreshedBody.access_token).not.toBe(tokenBody.access_token);

    // 7. Replaying old refresh token revokes the entire family (including new access token!) at 0 DB
    const reuseRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: tokenBody.refresh_token,
        client_id: regBody.client_id,
      }),
    });
    expect(reuseRes.status).toBe(400);

    // New access token from the compromised family is now rejected immediately at 0 DB
    const deadAccessRes = await mcpCall({ method: "ping" }, refreshedBody.access_token);
    expect(deadAccessRes.status).toBe(401);

    // Forged scanner tokens fail closed at 0 DB
    const scannerRes = await mcpCall({ method: "ping" }, "forged-scanner-token");
    expect(scannerRes.status).toBe(401);
    const scannerRefreshRes = await app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: "forged-refresh-token",
        client_id: regBody.client_id,
      }),
    });
    expect(scannerRefreshRes.status).toBe(400);

    expect(getEnsureReadyCalls()).toBe(0);

    // 8. DB-backed MCP tool lazily calls ensureDatabaseReady() and returns 503 if Aurora is waking
    const wakingErr = Object.assign(new Error("write CONNECT_TIMEOUT"), { code: "CONNECT_TIMEOUT" });
    const wakingApp = buildZeroDbApp({
      nowMs: () => nowMs,
      onEnsureReady: async () => {
        throw wakingErr;
      },
    });
    // Issue a fresh valid access token via authorize+token on wakingApp
    const approve2 = await wakingApp.app.request(`${TEST_ORIGIN}/api/oauth/mcp/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${sessionJwt}` },
      body: JSON.stringify({ ...baseAuthReq, decision: "approve", selected_scope: "agents:read" }),
    });
    const code2 = new URL((await approve2.json() as { redirectTo: string }).redirectTo).searchParams.get("code")!;
    const tok2 = await (await wakingApp.app.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: code2,
        redirect_uri: baseAuthReq.redirect_uri,
        resource: TEST_RESOURCE,
        client_id: regBody.client_id,
        code_verifier: verifier,
      }),
    })).json() as { access_token: string };

    const dbToolRes = await wakingApp.app.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${tok2.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_agents", arguments: {} },
      }),
    });
    expect(dbToolRes.status).toBe(503);
    expect(wakingApp.getEnsureReadyCalls()).toBe(1);
  });

  test("browser /api/auth/me, /api/auth/refresh (with 30s grace & replay kill), and /api/auth/logout run with 0 DB queries", async () => {
    let nowMs = Date.now();
    const transport = createInMemoryCloudAuthStateTransport({ nowMs: () => nowMs });
    setCloudAuthStateTransportForTests(transport);
    await transport.markSeeded(nowMs);

    const userId = "user-zero-wake-web";
    await transport.putUserSnapshot({
      userId,
      publicId: randomUUID(),
      handle: "webuser",
      walletAddress: null,
      displayName: "Web User",
      createdAt: new Date(nowMs).toISOString(),
      deletedAt: null,
      bannedAt: null,
      isServicePrincipal: false,
      servicePrincipalEnabled: false,
      roles: ["player"],
      permissions: ["create_agent"],
      legalAcceptance: {
        termsVersion: CURRENT_TERMS_VERSION,
        privacyVersion: CURRENT_PRIVACY_VERSION,
        acceptedAt: new Date(nowMs).toISOString(),
      },
      loginMethods: { privy: false, emailPassword: true, farcaster: false },
      revokedBeforeMs: 0,
      updatedAtMs: nowMs,
    }, Math.floor(nowMs / 1000) + 86_400);

    const jwt = await createSessionToken(userId, { roles: ["player"], permissions: ["create_agent"] });
    const issued = await issueCloudWebSessionRefreshToken(userId, { now: new Date(nowMs) });
    const { app, getEnsureReadyCalls } = buildZeroDbApp({ nowMs: () => nowMs });

    // GET /api/auth/me -> 200, 0 DB
    const meRes = await app.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(meRes.status).toBe(200);
    expect(meRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const meBody = await meRes.json() as { id: string; handle: string; loginMethods: { emailPassword: boolean } };
    expect(meBody.id).toBe(userId);
    expect(meBody.handle).toBe("webuser");
    expect(meBody.loginMethods.emailPassword).toBe(true);

    // POST /api/auth/refresh -> rotates cookie, 0 DB
    const refresh1 = await app.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}`,
      },
    });
    expect(refresh1.status).toBe(200);
    expect(refresh1.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");
    const rotatedCookie = extractRefreshCookie(refresh1);
    expect(rotatedCookie).toBeTruthy();
    expect(rotatedCookie).not.toBe(issued.refreshToken);

    // Trailing tab within 30s grace window succeeds without rotating or revoking
    nowMs += 5_000;
    const graceRes = await app.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}`,
      },
    });
    expect(graceRes.status).toBe(200);
    expect(extractRefreshCookie(graceRes)).toBeNull();

    // Replay outside 30s grace revokes entire family
    nowMs += 40_000;
    const replayRes = await app.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${issued.refreshToken}`,
      },
    });
    expect(replayRes.status).toBe(401);
    expect((await replayRes.json() as { code: string }).code).toBe("SESSION_REFRESH_REUSED");

    // Rotated token from compromised family is now dead too
    const deadRotated = await app.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${rotatedCookie}`,
      },
    });
    expect(deadRotated.status).toBe(401);

    // Fresh family + logout revokes at 0 DB
    const fresh = await issueCloudWebSessionRefreshToken(userId, { now: new Date(nowMs) });
    const logoutRes = await app.request(`${TEST_ORIGIN}/api/auth/logout`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${fresh.refreshToken}`,
      },
    });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get(DATABASE_STATE_HEADER)).toBe("bypassed");

    const afterLogout = await app.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${fresh.refreshToken}`,
      },
    });
    expect(afterLogout.status).toBe(401);
    expect(getEnsureReadyCalls()).toBe(0);
  });
});

describe("cloud auth state Postgres sync, ban/unban/delete revocation, and backfill", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ["JWT_SECRET", "PUBLIC_URL", "WEB_BASE_URL", "MCP_OAUTH_RESOURCE_URI"]) {
      savedEnv[key] = process.env[key];
    }
    process.env.JWT_SECRET = "test-cloud-auth-pg-secret-minimum-32-chars!";
    process.env.PUBLIC_URL = TEST_ORIGIN;
    process.env.WEB_BASE_URL = TEST_ORIGIN;
    process.env.MCP_OAUTH_RESOURCE_URI = TEST_RESOURCE;
  });

  afterEach(() => {
    setCloudAuthStateTransportForTests(null);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test("backfills active Postgres MCP & web sessions into DynamoDB and enforces ban -> unban + deletion immediately", async () => {
    const db = await setupTestDB();
    await seedRBAC(db);
    const adminId = randomUUID();
    const userId = randomUUID();
    await db.insert(schema.users).values([
      { id: adminId, displayName: "Admin", handle: "adminsync" },
      { id: userId, displayName: "Player One", handle: "playersync" },
    ]);
    const [sysopRole] = await db.select().from(schema.roles).where(eq(schema.roles.name, "sysop"));
    await db.insert(schema.userRoles).values({ userId: adminId, roleId: sysopRole!.id, grantedBy: "test" });
    await recordCurrentLegalAcceptance(db, userId, "account_creation", TEST_DEPLOY_SHA);

    // Issue legacy Postgres-only client, MCP tokens, and web refresh token BEFORE enabling DynamoDB
    setCloudAuthStateTransportForTests(null);
    const reg = await registerMcpOAuthClient(db, {
      client_name: "Legacy Client",
      redirect_uris: ["http://127.0.0.1:41111/cb"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "agents:read games:read",
    });
    expect(reg.status).toBe(201);
    const clientId = reg.body.client_id as string;
    const verifier = "legacy-verifier-value-at-least-43-characters-long-99999";
    const authRes = await authorizeMcpOAuth(db, { id: userId, walletAddress: null, displayName: "Player One" }, {
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:41111/cb",
      resource: TEST_RESOURCE,
      scope: "agents:read games:read",
      selected_scope: "agents:read games:read",
      decision: "approve",
      state: "st1",
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: "S256",
    });
    const code = new URL(authRes.body.redirectTo as string).searchParams.get("code")!;
    const tokRes = await exchangeMcpOAuthCode(db, {
      grant_type: "authorization_code",
      code,
      redirect_uri: "http://127.0.0.1:41111/cb",
      resource: TEST_RESOURCE,
      client_id: clientId,
      code_verifier: verifier,
    });
    expect(tokRes.status).toBe(200);
    const legacyMcpAccess = tokRes.body.access_token as string;
    const legacyMcpRefresh = tokRes.body.refresh_token as string;
    const legacyWebRefresh = await issueWebSessionRefreshToken(db, userId);

    // Now enable DynamoDB and run backfill
    const transport = createInMemoryCloudAuthStateTransport();
    setCloudAuthStateTransportForTests(transport);
    const summary = await backfillCloudAuthStateFromDb(db);
    expect(summary.skipped).toBe(false);
    expect(summary.mcpClients).toBeGreaterThanOrEqual(1);
    expect(summary.mcpRefreshTokens).toBeGreaterThanOrEqual(1);
    expect(summary.mcpAccessTokens).toBeGreaterThanOrEqual(1);
    expect(summary.webRefreshTokens).toBeGreaterThanOrEqual(1);
    expect(await transport.isSeeded()).toBe(true);

    // Build zero-DB app (fails if Postgres is touched!) and verify backfilled tokens work at 0 DB!
    const zeroApp = new Hono();
    const deadDb = makeUnreachableDb();
    zeroApp.route("/", createAuthRoutes(deadDb));
    zeroApp.route("/", createMcpOAuthRoutes(deadDb, () => undefined));
    zeroApp.route("/", createMcpRoutes(deadDb, { auditLogger: () => undefined }));

    const preBanMcpRes = await zeroApp.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${legacyMcpAccess}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(preBanMcpRes.status).toBe(200);

    const preBanWebRes = await zeroApp.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: {
        Origin: TEST_ORIGIN,
        Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${legacyWebRefresh.refreshToken}`,
      },
    });
    expect(preBanWebRes.status).toBe(200);
    const rotatedWebCookie = extractRefreshCookie(preBanWebRes)!;
    const preBanJwt = (await preBanWebRes.json() as { token: string }).token;

    // Ban the user in Postgres and sync snapshot with revokedBeforeMs (future +2s to distinguish JWT iat)
    const banCutoffMs = Date.now() + 2_000;
    await db.transaction((tx) =>
      banAccountInTransaction(tx, { userId, actorId: adminId, reason: "abuse" }),
    );
    await syncUserAuthSnapshotToCloud(db, userId, {
      revokedBeforeMs: banCutoffMs,
      clearOwnerLearningMcp: true,
    });

    // Immediately rejected at 0 DB across JWT, web refresh, MCP access, and MCP refresh!
    expect((await zeroApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${preBanJwt}` },
    })).status).toBe(401);
    expect((await zeroApp.request(`${TEST_ORIGIN}/api/auth/refresh`, {
      method: "POST",
      headers: { Origin: TEST_ORIGIN, Cookie: `${WEB_SESSION_REFRESH_COOKIE}=${rotatedWebCookie}` },
    })).status).toBe(401);
    expect((await zeroApp.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${legacyMcpAccess}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    })).status).toBe(401);
    expect((await zeroApp.request(`${TEST_ORIGIN}/api/oauth/mcp/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        refresh_token: legacyMcpRefresh,
        client_id: clientId,
      }),
    })).status).toBe(400);

    // Unban user: pre-ban tokens MUST remain permanently dead via revokedBeforeMs!
    await db.transaction((tx) => unbanAccountInTransaction(tx, { userId, actorId: adminId }));
    await syncUserAuthSnapshotToCloud(db, userId);

    expect((await zeroApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${preBanJwt}` },
    })).status).toBe(401);
    expect((await zeroApp.request(`${TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${legacyMcpAccess}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
    })).status).toBe(401);

    // Owner-learning pending marker stays zero-DB when absent
    expect(await transport.hasOwnerLearningPendingOffer(userId)).toBe(false);
    await recordOwnerLearningPendingOfferInCloud(userId);
    expect(await transport.hasOwnerLearningPendingOffer(userId)).toBe(true);

    // Account deletion revokes snapshot immediately
    const postUnbanJwt = await createSessionToken(userId, { authenticatedAt: Math.floor(banCutoffMs / 1000) + 5 });
    await deleteAccount(db, userId);
    const snapAfterDelete = await transport.getUserSnapshot(userId);
    expect(snapAfterDelete?.deletedAt).toBeTruthy();
    expect((await zeroApp.request(`${TEST_ORIGIN}/api/auth/me`, {
      headers: { Authorization: `Bearer ${postUnbanJwt}` },
    })).status).toBe(401);
  });

  test("preserves MCP_OAUTH_AUDIENCE and MCP_OAUTH_PURPOSE constants", () => {
    expect(MCP_OAUTH_AUDIENCE).toBe("game-mcp");
    expect(MCP_OAUTH_PURPOSE).toBe("mcp_access");
    expect(MCP_OAUTH_CLIENT_ID.length).toBeGreaterThan(0);
  });
});
